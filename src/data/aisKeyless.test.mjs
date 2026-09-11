// Keyless AIS fallback (Digitraffic).
//
// The live-vessels layer is fed by an AISStream websocket. The key is free, but
// a websocket has to be HELD OPEN to accumulate positions and a serverless
// instance is frozen between invocations — so on a serverless host the layer is
// empty whatever key is set. Digitraffic publishes AIS as keyless HTTP JSON,
// which a function CAN poll, at the cost of Baltic-only coverage.
//
// Two things are load-bearing in the mapping and both fail SILENTLY if wrong:
// AIS sends "unavailable" as in-band magic numbers (a ship at 102.3 knots on
// heading 511), and Digitraffic timestamps are milliseconds where the row
// contract is seconds (every position lands in 1970 and gets discarded as
// stale). Those are the cases below.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import configFactory from '../../vite.config.js';
import {
  _resetDigitrafficCacheForTest,
  aisShipTypeLabel,
  digitrafficAisRows,
} from '../../vite.config.js';

const NOW_MS = 1757592000000;

const locationFeature = (mmsi, lon, lat, props = {}) => ({
  mmsi,
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [lon, lat] },
  properties: { sog: 12.3, cog: 187.4, heading: 190, timestampExternal: NOW_MS, ...props },
});

test('AIS in-band "unavailable" sentinels become null, not absurd readings', () => {
  const [row] = digitrafficAisRows(
    { features: [locationFeature(230999999, 25.1, 60.2, { sog: 102.3, cog: 360, heading: 511 })] },
    [],
  );
  // Passed through raw these render as a ship doing 102 knots on a heading of
  // 511 degrees — values that look like data and are not.
  assert.equal(row.speed, null, 'SOG 102.3 means unavailable');
  assert.equal(row.course, null, 'COG 360 means unavailable');
  assert.equal(row.heading, null, 'heading 511 means unavailable');

  // ...and real measurements survive untouched.
  const [real] = digitrafficAisRows({ features: [locationFeature(230123456, 24.95, 60.16)] }, []);
  assert.equal(real.speed, 12.3);
  assert.equal(real.course, 187.4);
  assert.equal(real.heading, 190);
});

test('timestamps are converted from milliseconds to the seconds the row contract wants', () => {
  const [row] = digitrafficAisRows({ features: [locationFeature(230123456, 24.95, 60.16)] }, []);
  // Mixing these up puts every position in 1970, where the layer drops it as
  // impossibly stale — an empty ocean with no error anywhere.
  assert.equal(row.last_position_epoch, Math.floor(NOW_MS / 1000));
  assert.equal(row.last_position_UTC, new Date(NOW_MS).toISOString());
  assert.ok(row.last_position_epoch > 1_700_000_000, 'must be a plausible recent epoch in SECONDS');
});

test('vessel metadata joins onto positions by MMSI', () => {
  const [row] = digitrafficAisRows(
    { features: [locationFeature(230123456, 24.95, 60.16)] },
    [{ mmsi: 230123456, name: 'MS FINLANDIA', shipType: 60, destination: 'TALLINN' }],
  );
  assert.equal(row.name, 'MS FINLANDIA');
  assert.equal(row.type, 'Passenger');
  assert.equal(row.destination, 'TALLINN');
  assert.equal(row.mmsi, '230123456');
});

test('a position with no metadata is still shown — position is the point', () => {
  const [row] = digitrafficAisRows({ features: [locationFeature(230555555, 25.0, 60.1)] }, []);
  assert.equal(row.name, 'MMSI 230555555', 'falls back to the identifier rather than vanishing');
  assert.equal(row.type, '');
  assert.ok(Number.isFinite(row.lat) && Number.isFinite(row.lon));
});

test('corrupt or out-of-range coordinates are dropped', () => {
  const rows = digitrafficAisRows({
    features: [
      locationFeature(1, 24.95, 60.16),
      { mmsi: 2, geometry: { coordinates: [200, 60] }, properties: {} },
      { mmsi: 3, geometry: { coordinates: [25, 99] }, properties: {} },
      { mmsi: 4, geometry: { coordinates: ['x', 'y'] }, properties: {} },
      { mmsi: 5, properties: {} },
    ],
  }, []);
  assert.equal(rows.length, 1, 'only the valid position survives');
});

test('rows come back freshest first, so a client row cap keeps current positions', () => {
  const rows = digitrafficAisRows({
    features: [
      locationFeature(1, 24.9, 60.1, { timestampExternal: NOW_MS - 600_000 }),
      locationFeature(2, 25.0, 60.2, { timestampExternal: NOW_MS }),
      locationFeature(3, 25.1, 60.3, { timestampExternal: NOW_MS - 60_000 }),
    ],
  }, []);
  assert.deepEqual(rows.map((row) => row.mmsi), ['2', '3', '1']);
});

test('ship-type codes map to the labels the vessel card shows', () => {
  assert.equal(aisShipTypeLabel(70), 'Cargo');
  assert.equal(aisShipTypeLabel(80), 'Tanker');
  assert.equal(aisShipTypeLabel(60), 'Passenger');
  assert.equal(aisShipTypeLabel(52), 'Tug');
  assert.equal(aisShipTypeLabel(30), 'Fishing');
  assert.equal(aisShipTypeLabel(99), 'Other', 'an unrecognised code is still a ship');
  assert.equal(aisShipTypeLabel(0), '', 'code 0 means not available');
  assert.equal(aisShipTypeLabel(undefined), '');
});

test('metadata in the {vessels:[…]} envelope is accepted too', () => {
  const [row] = digitrafficAisRows(
    { features: [locationFeature(230123456, 24.95, 60.16)] },
    { vessels: [{ mmsi: 230123456, name: 'MS WRAPPED', shipType: 70 }] },
  );
  assert.equal(row.name, 'MS WRAPPED');
});

// ── endpoint behaviour ──────────────────────────────────────────────────────

/** Stand the AIS middleware up on loopback with `fetch` stubbed. */
async function withAisServer(fetchImpl, key, run) {
  const priorKey = process.env.AISSTREAM_API_KEY;
  const priorFetch = globalThis.fetch;
  if (key) process.env.AISSTREAM_API_KEY = key;
  else delete process.env.AISSTREAM_API_KEY;
  // The snapshot cache is process-wide, so one case's ships would otherwise
  // answer the next case's outage.
  _resetDigitrafficCacheForTest();

  const config = await configFactory({ mode: 'production', command: 'serve' });
  const plugin = config.plugins.flat().find((entry) => entry?.name === 'ais-live-proxy');
  const mounted = [];
  plugin.configureServer({
    middlewares: { use: (route, handler) => mounted.push([route, handler]) },
    httpServer: null,
  });
  const [route, handler] = mounted[0];

  const calls = [];
  globalThis.fetch = (url, init) => {
    const target = String(url);
    if (target.includes('127.0.0.1')) return priorFetch(url, init);
    calls.push(target);
    return fetchImpl(target, init);
  };

  const server = http.createServer((req, res) => {
    req.url = req.url.slice(route.length) || '/';
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    return await run({
      get: async (target) => {
        const response = await fetch(`http://127.0.0.1:${port}${route}${target}`);
        return { response, body: await response.json() };
      },
      calls,
    });
  } finally {
    server.close();
    globalThis.fetch = priorFetch;
    if (priorKey === undefined) delete process.env.AISSTREAM_API_KEY;
    else process.env.AISSTREAM_API_KEY = priorKey;
  }
}

const json = (payload) => new Response(JSON.stringify(payload), {
  status: 200, headers: { 'Content-Type': 'application/json' },
});

test('keyless, the endpoint serves live ships instead of reporting a missing key', async () => {
  await withAisServer(
    async (url) => (
      url.includes('/locations')
        ? json({ features: [locationFeature(230123456, 24.95, 60.16)] })
        : json([{ mmsi: 230123456, name: 'MS FINLANDIA', shipType: 60 }])
    ),
    '',
    async ({ get, calls }) => {
      const { response, body } = await get('');

      // Previously a 503 with status 'missing-key' — the layer drew nothing.
      assert.equal(response.status, 200);
      assert.equal(body.status, 'live', 'the layer only renders for a healthy status');
      assert.equal(body.error, null);
      assert.equal(body.rows.length, 1);
      assert.equal(body.rows[0].name, 'MS FINLANDIA');

      // Coverage must be stated, never implied to be global.
      assert.equal(body.regional, true);
      assert.match(body.coverage, /Finnish|Baltic/);
      assert.match(body.source, /Digitraffic/);

      // Digitraffic asks callers to identify themselves.
      assert.ok(calls.every((url) => url.includes('digitraffic')));
    },
  );
});

test('keyless track history is answered explicitly, not as an empty past', async () => {
  await withAisServer(async () => json({ features: [] }), '', async ({ get }) => {
    const { response, body } = await get('/track?mmsi=230123456');
    assert.equal(response.status, 200);
    assert.deepEqual(body.samples, []);
    // An empty list alone would read as "this vessel has not moved".
    assert.match(body.source, /no accumulated track/i);
  });
});

test('a keyless upstream outage reports failure with rows[] intact', async () => {
  await withAisServer(async () => new Response('down', { status: 502 }), '', async ({ get }) => {
    const { response, body } = await get('');
    assert.equal(response.status, 502);
    assert.deepEqual(body.rows, []);
  });
});

test('missing vessel metadata degrades to MMSI labels rather than failing', async () => {
  await withAisServer(
    async (url) => (
      url.includes('/locations')
        ? json({ features: [locationFeature(230123456, 24.95, 60.16)] })
        : new Response('down', { status: 500 })
    ),
    '',
    async ({ get }) => {
      const { response, body } = await get('');
      assert.equal(response.status, 200, 'positions must survive a metadata outage');
      assert.equal(body.rows[0].name, 'MMSI 230123456');
    },
  );
});
