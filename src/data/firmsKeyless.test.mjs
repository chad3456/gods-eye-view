// Keyless FIRMS fallback.
//
// Without FIRMS_MAP_KEY the proxy used to answer 503 {error:'no_key'} and the
// Active Fires layer rendered "KEY REQUIRED" — a whole layer gated behind a
// signup. It now falls back to NASA's PUBLIC active-fire archive, which is the
// same VIIRS detections in the same CSV format.
//
// That sameness is the property under test: the records must arrive with a real
// `frp` on them, because FRP drives sprite size, color and a label that reads
// "FRP nn MW". A fallback that had to invent that number would be putting a
// fabricated measurement on screen.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import configFactory from '../../vite.config.js';

/** A VIIRS CSV page, shaped exactly as FIRMS publishes one. */
function firmsCsv(rows) {
  const header = 'latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,'
    + 'instrument,confidence,version,bright_ti5,frp,daynight';
  const now = new Date();
  const acqDate = now.toISOString().slice(0, 10);
  const acqTime = `${String(now.getUTCHours()).padStart(2, '0')}${String(now.getUTCMinutes()).padStart(2, '0')}`;
  const lines = rows.map((row, index) => [
    (10 + index).toFixed(4), (20 + index).toFixed(4), '330.1', '0.4', '0.36',
    acqDate, acqTime, 'N', 'VIIRS', row.confidence ?? 'n', '2.0NRT', '295.2',
    String(row.frp), 'D',
  ].join(','));
  return [header, ...lines].join('\n');
}

/** Stand the FIRMS middleware up on loopback with `fetch` stubbed. */
async function withFirmsServer(fetchImpl, mapKey, run) {
  const priorKey = process.env.FIRMS_MAP_KEY;
  const priorFetch = globalThis.fetch;
  const priorCwd = process.cwd();
  if (mapKey) process.env.FIRMS_MAP_KEY = mapKey;
  else delete process.env.FIRMS_MAP_KEY;

  // The proxy anchors its disk cache to process.cwd() AT FACTORY TIME, so each
  // case gets its own temp root. Without this, one case's cached fires are
  // still on disk for the next one and every outage case reads as a success.
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-firms-'));
  process.chdir(cacheRoot);

  const config = await configFactory({ mode: 'production', command: 'serve' });
  const plugin = config.plugins.flat().find((entry) => entry?.name === 'firms-proxy');
  assert.ok(plugin, 'firms-proxy plugin is registered');

  const mounted = [];
  plugin.configureServer({ middlewares: { use: (route, handler) => mounted.push([route, handler]) } });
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

  const get = async (target) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/firms${target}`);
    return { response, body: await response.json() };
  };

  try {
    return await run({ get, calls });
  } finally {
    server.close();
    globalThis.fetch = priorFetch;
    process.chdir(priorCwd);
    fs.rmSync(cacheRoot, { recursive: true, force: true });
    if (priorKey === undefined) delete process.env.FIRMS_MAP_KEY;
    else process.env.FIRMS_MAP_KEY = priorKey;
  }
}

const csvResponse = (body) => new Response(body, { status: 200, headers: { 'Content-Type': 'text/csv' } });

test('without a key the proxy serves real fires from the public archive', async () => {
  // One distinct FRP per satellite file, so the merge is observable rather
  // than assumed.
  const perSource = [
    [/J1_VIIRS/, 12.5],
    [/J2_VIIRS/, 40.25],
    [/SUOMI_VIIRS/, 7.75],
  ];
  await withFirmsServer(
    async (url) => {
      const match = perSource.find(([pattern]) => pattern.test(url));
      assert.ok(match, `unexpected archive file: ${url}`);
      return csvResponse(firmsCsv([{ frp: match[1] }]));
    },
    '',
    async ({ get, calls }) => {
      const { response, body } = await get('');

      assert.equal(response.status, 200, 'a keyless deployment must not be gated');
      assert.ok(body.count > 0, 'fires must actually come back');

      // The whole point: real FRP, not a placeholder.
      for (const fire of body.fires) {
        assert.ok(Number.isFinite(fire.frp), 'every detection needs a real FRP');
        assert.ok(fire.frp > 0);
        assert.ok(Number.isFinite(fire.lat) && Number.isFinite(fire.lon));
      }
      // All three satellite files are fetched and merged, not just the first.
      assert.deepEqual(body.fires.map((f) => f.frp).sort((a, b) => a - b), [7.75, 12.5, 40.25]);
      assert.equal(body.sources.length, 3);
      assert.ok(body.sources.every((source) => source.ok));

      // Public archive, and no key smuggled into the URL.
      assert.equal(calls.length, 3);
      for (const url of calls) {
        assert.match(url, /firms\.modaps\.eosdis\.nasa\.gov\/data\/active_fire\//);
        assert.doesNotMatch(url, /\/api\/area\/csv\//);
      }
    },
  );
});

test('a configured key still uses the keyed API, unchanged', async () => {
  await withFirmsServer(
    async () => csvResponse(firmsCsv([{ frp: 7 }])),
    'test-map-key',
    async ({ get, calls }) => {
      const { response, body } = await get('');
      assert.equal(response.status, 200);
      assert.ok(body.count > 0);
      for (const url of calls.filter((u) => !u.includes('mapkey_status'))) {
        assert.match(url, /\/api\/area\/csv\/test-map-key\//);
      }
    },
  );
});

test('status reports which source is live rather than claiming no key means no data', async () => {
  await withFirmsServer(async () => csvResponse(firmsCsv([{ frp: 3 }])), '', async ({ get }) => {
    const { response, body } = await get('/status');
    assert.equal(response.status, 200);
    assert.equal(body.hasKey, false);
    // The new signal: no key, but the layer is still live.
    assert.equal(body.keyless, true);
    assert.equal(body.transactions, null, 'quota readout needs a key and must not be invented');
  });
});

test('one dead archive file still yields fires from the others', async () => {
  let attempt = 0;
  await withFirmsServer(
    async () => {
      attempt += 1;
      if (attempt === 1) return new Response('not found', { status: 404 });
      return csvResponse(firmsCsv([{ frp: 9 }]));
    },
    '',
    async ({ get }) => {
      const { response, body } = await get('');
      assert.equal(response.status, 200);
      assert.ok(body.count > 0, 'a partial outage must not empty the layer');
      const failed = body.sources.filter((s) => !s.ok);
      const ok = body.sources.filter((s) => s.ok);
      assert.equal(failed.length, 1);
      assert.ok(ok.length >= 1);
    },
  );
});

test('a total archive outage reports failure instead of a healthy empty layer', async () => {
  await withFirmsServer(
    async () => new Response('gateway down', { status: 502 }),
    '',
    async ({ get }) => {
      const { response, body } = await get('');
      // A dead feed must never look like "no fires burning today".
      assert.equal(response.status, 502);
      assert.match(body.error, /keyless FIRMS archive unavailable/);
    },
  );
});

test('an HTML error page is rejected rather than parsed as fires', async () => {
  await withFirmsServer(
    async () => new Response('<html><body>Service Unavailable</body></html>', { status: 200 }),
    '',
    async ({ get }) => {
      const { response } = await get('');
      assert.equal(response.status, 502, 'a non-CSV body is an outage, not zero fires');
    },
  );
});
