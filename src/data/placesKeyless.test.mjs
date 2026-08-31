// Keyless Places fallback.
//
// Both Places endpoints used to 503 without GOOGLE_MAPS_API_KEY, and that cost
// more than it looks: text-search is what recovers a landmark search geocoding
// missed, and nearby-places is what tells the voice assistant what the camera
// is looking at. OSM stands in for both.
//
// The contract under test is that NO CALLER CAN TELL: the same `places[]`
// shape, the same fields, the same ordering rules.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import configFactory from '../../vite.config.js';
import { nominatimHitToPlace, osmPlaceTypes, overpassElementToPlace } from '../../vite.config.js';

/** Stand the Places middlewares up on loopback with `fetch` stubbed. */
async function withPlacesServer(fetchImpl, apiKey, run) {
  const priorKey = process.env.GOOGLE_MAPS_API_KEY;
  const priorFetch = globalThis.fetch;
  if (apiKey) process.env.GOOGLE_MAPS_API_KEY = apiKey;
  else delete process.env.GOOGLE_MAPS_API_KEY;

  const config = await configFactory({ mode: 'production', command: 'serve' });
  const plugin = config.plugins.flat().find((entry) => entry?.name === 'google-places-context-proxy');
  assert.ok(plugin, 'google-places-context-proxy is registered');

  const mounted = [];
  plugin.configureServer({ middlewares: { use: (route, handler) => mounted.push([route, handler]) } });

  const calls = [];
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target.includes('127.0.0.1')) return priorFetch(url, init);
    calls.push({ url: target, init });
    return fetchImpl(target, init);
  };

  const server = http.createServer((req, res) => {
    const route = mounted.find(([mount]) => req.url.startsWith(mount));
    if (!route) { res.writeHead(404); res.end('{}'); return; }
    req.url = req.url.slice(route[0].length) || '/';
    route[1](req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const get = async (target) => {
    const response = await fetch(`http://127.0.0.1:${port}${target}`);
    return { response, body: await response.json() };
  };

  try {
    return await run({ get, calls });
  } finally {
    server.close();
    globalThis.fetch = priorFetch;
    if (priorKey === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
    else process.env.GOOGLE_MAPS_API_KEY = priorKey;
  }
}

const json = (payload) => new Response(JSON.stringify(payload), {
  status: 200, headers: { 'Content-Type': 'application/json' },
});

test('OSM tags map to types that rank the way Google types do', () => {
  // placeContextPriority reads these tokens to decide what the assistant
  // mentions first, so a monument must outrank a bench.
  assert.ok(osmPlaceTypes({ historic: 'monument' }).includes('historical_landmark'));
  assert.ok(osmPlaceTypes({ tourism: 'museum' }).includes('tourist_attraction'));
  assert.ok(osmPlaceTypes({ aeroway: 'aerodrome' }).includes('airport'));
  assert.ok(osmPlaceTypes({ leisure: 'park' }).includes('park'));
  // The tag VALUE survives too, because it is often the specific answer.
  assert.ok(osmPlaceTypes({ tourism: 'museum' }).includes('museum'));
  // Nothing recognisable still produces a usable place.
  assert.deepEqual(osmPlaceTypes({}), ['point_of_interest']);
  assert.deepEqual(osmPlaceTypes({ building: 'no' }), ['point_of_interest']);
});

test('an Overpass element becomes a place, with ways reporting their center', () => {
  const node = overpassElementToPlace(
    { type: 'node', id: 7, lat: 30.2747, lon: -97.7404, tags: { name: 'Texas State Capitol', historic: 'monument' } },
    30.2672, -97.7431,
  );
  assert.equal(node.name, 'Texas State Capitol');
  assert.equal(node.id, 'osm:node:7');
  assert.equal(node.primaryType, 'historical_landmark');
  assert.ok(node.distanceM > 0);
  assert.equal(node.contextPriority, 100);

  // `out center` gives ways/relations a center instead of lat/lon.
  const way = overpassElementToPlace(
    { type: 'way', id: 9, center: { lat: 30.28, lon: -97.74 }, tags: { name: 'UT Tower', building: 'university' } },
    30.2672, -97.7431,
  );
  assert.equal(way.name, 'UT Tower');
  assert.equal(way.latitude, 30.28);

  // Unnamed or unpositioned elements are dropped, not emitted half-formed.
  assert.equal(overpassElementToPlace({ type: 'node', id: 1, lat: 1, lon: 2, tags: {} }, 0, 0), null);
  assert.equal(overpassElementToPlace({ type: 'way', id: 2, tags: { name: 'X' } }, 0, 0), null);
});

test('a Nominatim hit becomes a place with the viewport the caller sizes discs from', () => {
  const place = nominatimHitToPlace({
    osm_type: 'way', osm_id: 42, lat: '30.2747', lon: '-97.7404',
    class: 'historic', type: 'monument',
    namedetails: { name: 'Texas State Capitol' },
    display_name: 'Texas State Capitol, Congress Avenue, Austin',
    boundingbox: ['30.2735', '30.2759', '-97.7419', '-97.7389'],
  }, 30.2672, -97.7431);

  assert.equal(place.name, 'Texas State Capitol');
  // boundingbox is [south, north, west, east] → low/high corners.
  assert.deepEqual(place.viewport, {
    low: { latitude: 30.2735, longitude: -97.7419 },
    high: { latitude: 30.2759, longitude: -97.7389 },
  });
  assert.equal(nominatimHitToPlace({ lat: 'x', lon: 'y' }, 0, 0), null);
});

test('keyless text-search answers from Nominatim in the Places shape', async () => {
  await withPlacesServer(
    async () => json([{
      osm_type: 'way', osm_id: 42, lat: '30.2747', lon: '-97.7404',
      class: 'historic', type: 'monument',
      namedetails: { name: 'Texas State Capitol' },
      display_name: 'Texas State Capitol, Austin',
      boundingbox: ['30.2735', '30.2759', '-97.7419', '-97.7389'],
    }]),
    '',
    async ({ get, calls }) => {
      const { response, body } = await get('/api/google/text-search?q=capitol&lat=30.2672&lon=-97.7431');

      assert.equal(response.status, 200, 'keyless must not 503');
      assert.equal(body.source, 'nominatim');
      assert.equal(body.error, null);
      assert.equal(body.places.length, 1);
      const [place] = body.places;
      for (const field of ['id', 'name', 'address', 'latitude', 'longitude', 'distanceM', 'primaryType', 'types', 'viewport']) {
        assert.ok(field in place, `the Places shape requires ${field}`);
      }
      assert.match(calls[0].url, /nominatim\.openstreetmap\.org\/search/);
      // The radius is a PREFERENCE here — a hard bound would hide the only match.
      assert.equal(new URL(calls[0].url).searchParams.get('bounded'), '0');
      assert.ok(new URL(calls[0].url).searchParams.get('viewbox'));
    },
  );
});

test('keyless nearby-places answers from Overpass, nearest first and de-duped', async () => {
  await withPlacesServer(
    async () => json({
      elements: [
        { type: 'node', id: 2, lat: 30.2800, lon: -97.7431, tags: { name: 'Far Museum', tourism: 'museum' } },
        { type: 'node', id: 1, lat: 30.2675, lon: -97.7431, tags: { name: 'Near Park', leisure: 'park' } },
        // Overpass returns a feature once per matching tag; the duplicate must
        // not reach the caller twice.
        { type: 'node', id: 1, lat: 30.2675, lon: -97.7431, tags: { name: 'Near Park', amenity: 'park' } },
        { type: 'node', id: 3, lat: 30.2676, lon: -97.7432, tags: { amenity: 'bench' } },
      ],
    }),
    '',
    async ({ get, calls }) => {
      const { response, body } = await get('/api/google/nearby-places?lat=30.2672&lon=-97.7431&radiusM=2000');

      assert.equal(response.status, 200);
      assert.equal(body.source, 'overpass');
      assert.deepEqual(body.places.map((p) => p.name), ['Near Park', 'Far Museum']);
      assert.ok(body.places[0].distanceM < body.places[1].distanceM, 'nearest first');
      // Unnamed features are noise to every caller — the assistant reads these aloud.
      assert.equal(body.places.some((p) => !p.name), false);
      for (const field of ['id', 'name', 'latitude', 'longitude', 'distanceM', 'primaryType', 'types', 'contextPriority']) {
        assert.ok(field in body.places[0], `the Places shape requires ${field}`);
      }
      // Only named features are asked for upstream.
      assert.match(decodeURIComponent(calls[0].init.body), /\["name"\]/);
    },
  );
});

test('with a key both endpoints still use Google, untouched', async () => {
  await withPlacesServer(
    async () => json({ places: [{ id: 'g1', displayName: { text: 'Google Place' }, location: { latitude: 30.27, longitude: -97.74 }, types: ['museum'] }] }),
    'test-key',
    async ({ get, calls }) => {
      const near = await get('/api/google/nearby-places?lat=30.2672&lon=-97.7431');
      assert.equal(near.response.status, 200);
      assert.equal(near.body.source, undefined, 'the Google path is unlabelled, as before');
      assert.match(calls[0].url, /places\.googleapis\.com/);

      const text = await get('/api/google/text-search?q=x&lat=30.2672&lon=-97.7431');
      assert.equal(text.response.status, 200);
      assert.match(calls[1].url, /places\.googleapis\.com/);
    },
  );
});

test('a keyless upstream outage reports failure with the places[] contract intact', async () => {
  await withPlacesServer(async () => new Response('down', { status: 502 }), '', async ({ get }) => {
    const text = await get('/api/google/text-search?q=x&lat=1&lon=2');
    assert.equal(text.response.status, 502);
    assert.deepEqual(text.body.places, [], 'every error body must still carry places[]');

    const near = await get('/api/google/nearby-places?lat=1&lon=2');
    assert.equal(near.response.status, 502);
    assert.deepEqual(near.body.places, []);
  });
});

test('missing coordinates are rejected, not read as Null Island', async () => {
  // Number(null) is 0, so a missing lat used to sail through the finite check
  // and turn a malformed request into a lookup in the Gulf of Guinea.
  await withPlacesServer(async () => json([]), '', async ({ get, calls }) => {
    for (const target of [
      '/api/google/text-search?q=x',
      '/api/google/text-search?q=x&lat=30.2',
      '/api/google/text-search?q=x&lat=&lon=',
      '/api/google/nearby-places',
      '/api/google/nearby-places?lat=30.2',
    ]) {
      const { response } = await get(target);
      assert.equal(response.status, 400, `${target} must be rejected`);
    }
    assert.equal(calls.length, 0, 'a malformed request must never reach upstream');
  });
});
