// Keyless geocoding proxy (/api/geocode).
//
// The client's four geocoding call sites parse the Google Geocoding response
// shape directly, so the contract this proxy has to keep is not "returns a
// coordinate" — it is "returns something `data.status === 'OK'` /
// `results[0].geometry.location` / `geocodeNavigationMode(types)` all still
// understand", whichever backend answered.
//
// The pure mapping cases below are exercised directly; the endpoint cases
// drive the REAL middleware over a REAL loopback server with `fetch` stubbed,
// so routing, caching, coalescing and the Google/Nominatim branch are run
// rather than asserted.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import configFactory from '../../vite.config.js';
import {
  googleBoundsToNominatimViewbox,
  nominatimGoogleTypes,
  nominatimToGoogleResult,
} from '../../vite.config.js';

/** A Nominatim jsonv2 hit, shaped exactly as the upstream returns one. */
const CAPITOL_HIT = Object.freeze({
  place_id: 1,
  osm_type: 'way',
  osm_id: 1234,
  lat: '30.2747',
  lon: '-97.7404',
  class: 'building',
  type: 'civic',
  addresstype: 'building',
  name: 'Texas State Capitol',
  namedetails: { name: 'Texas State Capitol' },
  display_name: 'Texas State Capitol, 1100, Congress Avenue, Austin, Travis County, Texas, 78701, United States',
  boundingbox: ['30.2735', '30.2759', '-97.7419', '-97.7389'],
  address: {
    house_number: '1100',
    road: 'Congress Avenue',
    city: 'Austin',
    county: 'Travis County',
    state: 'Texas',
    postcode: '78701',
    country: 'United States',
  },
});

/**
 * Stand the geocode middleware up on loopback with `fetch` stubbed.
 * @param {(url: string, init: object) => Promise<Response>} fetchImpl
 * @param {string} googleKey — '' selects the keyless Nominatim backend
 */
async function withGeocodeServer(fetchImpl, googleKey, run) {
  const priorKey = process.env.GOOGLE_MAPS_API_KEY;
  const priorFetch = globalThis.fetch;
  if (googleKey) process.env.GOOGLE_MAPS_API_KEY = googleKey;
  else delete process.env.GOOGLE_MAPS_API_KEY;

  const config = await configFactory({ mode: 'production', command: 'serve' });
  const plugin = config.plugins.flat().find((entry) => entry?.name === 'geocode-proxy');
  assert.ok(plugin, 'geocode-proxy plugin is registered');

  const mounted = [];
  plugin.configureServer({ middlewares: { use: (route, handler) => mounted.push([route, handler]) } });
  const [route, handler] = mounted[0];
  assert.equal(route, '/api/geocode');

  const calls = [];
  // The harness reaches the middleware over loopback with the same global
  // `fetch` the middleware uses upstream, so loopback traffic is passed
  // through to the real implementation and only upstream calls are stubbed.
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target.includes('127.0.0.1')) return priorFetch(url, init);
    calls.push(target);
    return fetchImpl(target, init);
  };

  // connect strips the mount path before handing the request on; the handler
  // re-parses `req.url`, so the harness has to strip it the same way.
  const server = http.createServer((req, res) => {
    req.url = req.url.slice(route.length) || '/';
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const get = async (query) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/geocode?${query}`);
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

const jsonResponse = (payload) => new Response(JSON.stringify(payload), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
});

test('a Nominatim hit becomes a result the Google-shaped call sites can parse', () => {
  const result = nominatimToGoogleResult(CAPITOL_HIT);

  assert.deepEqual(result.geometry.location, { lat: 30.2747, lng: -97.7404 });
  // boundingbox is [south, north, west, east] — a transposed mapping would
  // frame the camera on an inverted box.
  assert.deepEqual(result.geometry.viewport, {
    southwest: { lat: 30.2735, lng: -97.7419 },
    northeast: { lat: 30.2759, lng: -97.7389 },
  });
  assert.equal(result.formatted_address, CAPITOL_HIT.display_name);
  // The feature's own name leads the components so `extractPrimaryName` in
  // annotationResolver recovers "Texas State Capitol", not "1100".
  assert.equal(result.address_components[0].long_name, 'Texas State Capitol');
  assert.ok(result.address_components.some((c) => c.types.includes('locality') && c.long_name === 'Austin'));
  assert.ok(result.address_components.some((c) => c.types.includes('country') && c.long_name === 'United States'));
});

test('a hit without a usable coordinate is dropped rather than mapped to NaN', () => {
  assert.equal(nominatimToGoogleResult({ ...CAPITOL_HIT, lat: 'not-a-number' }), null);
  assert.equal(nominatimToGoogleResult({}), null);
  assert.equal(nominatimToGoogleResult(null), null);
});

test('a hit without a boundingbox still resolves, just without a viewport', () => {
  const { boundingbox, ...noBox } = CAPITOL_HIT;
  const result = nominatimToGoogleResult(noBox);
  assert.deepEqual(result.geometry.location, { lat: 30.2747, lng: -97.7404 });
  assert.equal(result.geometry.viewport, undefined);
});

test('OSM classifications map to the Google types that drive navigation scale', () => {
  // These pairs are the contract with geocodeNavigationMode()/scopeFromTypes():
  // the mapped type is what decides whether the camera frames a country or a street.
  assert.ok(nominatimGoogleTypes({ addresstype: 'country' }).includes('country'));
  assert.ok(nominatimGoogleTypes({ addresstype: 'state' }).includes('administrative_area_level_1'));
  assert.ok(nominatimGoogleTypes({ addresstype: 'city' }).includes('locality'));
  assert.ok(nominatimGoogleTypes({ addresstype: 'suburb' }).includes('sublocality'));
  assert.ok(nominatimGoogleTypes({ addresstype: 'park' }).includes('park'));
  assert.ok(nominatimGoogleTypes({ addresstype: 'aerodrome' }).includes('airport'));
  // An unmapped `type` falls through to the raw class before giving up.
  assert.deepEqual(nominatimGoogleTypes({ class: 'highway', type: 'unclassified' }), ['route']);
  assert.deepEqual(nominatimGoogleTypes({ class: 'natural', type: 'ridge' }), ['natural_feature']);
  // Nothing recognizable still navigates — at precise-place scale.
  assert.deepEqual(nominatimGoogleTypes({ class: 'shop', type: 'florist' }), ['point_of_interest', 'establishment']);
});

test('a Google viewport bias becomes a Nominatim viewbox in west,north,east,south order', () => {
  assert.equal(googleBoundsToNominatimViewbox('30.1,-97.9|30.4,-97.6'), '-97.9,30.4,-97.6,30.1');
  // An unparseable bias is dropped, not forwarded as NaN — the search still runs
  // unbiased instead of failing.
  assert.equal(googleBoundsToNominatimViewbox('garbage'), '');
  assert.equal(googleBoundsToNominatimViewbox(''), '');
  assert.equal(googleBoundsToNominatimViewbox(undefined), '');
});

test('without a key the endpoint answers from Nominatim in the Google response shape', async () => {
  await withGeocodeServer(async () => jsonResponse([CAPITOL_HIT]), '', async ({ get, calls }) => {
    const { response, body } = await get(`address=${encodeURIComponent('Texas State Capitol')}`);

    assert.equal(response.status, 200);
    assert.equal(body.status, 'OK');
    assert.equal(body.gev_source, 'nominatim');
    assert.deepEqual(body.results[0].geometry.location, { lat: 30.2747, lng: -97.7404 });
    assert.match(calls[0], /^https:\/\/nominatim\.openstreetmap\.org\/search\?/);
    // The browser key is never involved on this path, so nothing may leak into
    // the upstream URL.
    assert.doesNotMatch(calls[0], /key=/);
  });
});

test('a viewport bias reaches Nominatim as a SOFT preference, not a hard filter', async () => {
  await withGeocodeServer(async () => jsonResponse([CAPITOL_HIT]), '', async ({ get, calls }) => {
    await get(`address=${encodeURIComponent('sixth street')}&bounds=30.1,-97.9|30.4,-97.6`);
    const url = new URL(calls[0]);
    assert.equal(url.searchParams.get('viewbox'), '-97.9,30.4,-97.6,30.1');
    // bounded=1 would hide a place the operator deliberately searched for
    // outside the current view.
    assert.equal(url.searchParams.get('bounded'), '0');
  });
});

test('an empty Nominatim answer is ZERO_RESULTS, which the client reads as not-found', async () => {
  await withGeocodeServer(async () => jsonResponse([]), '', async ({ get }) => {
    const { response, body } = await get('address=zzzznowhere');
    assert.equal(response.status, 200);
    assert.equal(body.status, 'ZERO_RESULTS');
    assert.deepEqual(body.results, []);
  });
});

test('reverse geocoding goes to the reverse endpoint and returns one result', async () => {
  await withGeocodeServer(async () => jsonResponse(CAPITOL_HIT), '', async ({ get, calls }) => {
    const { body } = await get('latlng=30.2747,-97.7404');
    assert.equal(body.status, 'OK');
    assert.equal(body.results.length, 1);
    assert.match(calls[0], /^https:\/\/nominatim\.openstreetmap\.org\/reverse\?/);
    const url = new URL(calls[0]);
    assert.equal(url.searchParams.get('lat'), '30.2747');
    assert.equal(url.searchParams.get('lon'), '-97.7404');
  });
});

test('a repeated geocode is served from cache instead of hitting Nominatim again', async () => {
  await withGeocodeServer(async () => jsonResponse([CAPITOL_HIT]), '', async ({ get, calls }) => {
    const first = await get('address=austin');
    const second = await get('address=austin');

    assert.equal(first.response.headers.get('x-gev-cache'), 'MISS');
    assert.equal(second.response.headers.get('x-gev-cache'), 'HIT');
    assert.equal(calls.length, 1, 'the second request must not reach upstream');
    assert.deepEqual(second.body.results, first.body.results);
  });
});

test('Nominatim requests identify themselves, as its usage policy requires', async () => {
  let seenHeaders = null;
  await withGeocodeServer(async (_url, init) => {
    seenHeaders = init?.headers || {};
    return jsonResponse([CAPITOL_HIT]);
  }, '', async ({ get }) => {
    await get('address=austin');
    assert.match(String(seenHeaders['User-Agent']), /GodsEyeView/);
  });
});

test('with a server key the endpoint brokers Google and keeps the key off the client', async () => {
  const googlePayload = {
    status: 'OK',
    results: [{
      formatted_address: 'Austin, TX, USA',
      geometry: { location: { lat: 30.2672, lng: -97.7431 } },
      types: ['locality', 'political'],
      address_components: [],
    }],
  };
  await withGeocodeServer(async () => jsonResponse(googlePayload), 'test-server-key', async ({ get, calls }) => {
    const { body } = await get('address=austin');

    assert.equal(body.status, 'OK');
    assert.equal(body.gev_source, undefined, 'a Google answer passes through untouched');
    assert.deepEqual(body.results[0].geometry.location, { lat: 30.2672, lng: -97.7431 });
    assert.match(calls[0], /^https:\/\/maps\.googleapis\.com\/maps\/api\/geocode\/json\?/);
    assert.equal(new URL(calls[0]).searchParams.get('key'), 'test-server-key');
  });
});

test('a request naming neither an address nor a coordinate is rejected without an upstream call', async () => {
  await withGeocodeServer(async () => jsonResponse([]), '', async ({ get, calls }) => {
    const { response, body } = await get('');
    assert.equal(response.status, 400);
    assert.equal(body.status, 'INVALID_REQUEST');
    assert.equal(calls.length, 0);
  });
});

test('an upstream failure degrades search instead of breaking the app', async () => {
  await withGeocodeServer(async () => new Response('gateway down', { status: 502 }), '', async ({ get }) => {
    const { response, body } = await get('address=austin');
    // Non-OK status is exactly what every call site already treats as
    // not-found, so a dead upstream costs the search and nothing else.
    assert.equal(response.status, 502);
    assert.equal(body.status, 'UNKNOWN_ERROR');
    assert.deepEqual(body.results, []);
  });
});

test('one failed geocode does not wedge the rate gate for every later one', async () => {
  let attempt = 0;
  await withGeocodeServer(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('upstream exploded');
    return jsonResponse([CAPITOL_HIT]);
  }, '', async ({ get }) => {
    const failed = await get('address=first');
    assert.equal(failed.body.status, 'UNKNOWN_ERROR');

    // The Nominatim serializer chains every call onto one promise; if a
    // rejection were left on that chain, this second request would hang.
    const recovered = await get('address=second');
    assert.equal(recovered.body.status, 'OK');
  });
});
