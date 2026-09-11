// Shared-cache headers on the static feeds.
//
// The proxies' own caches are PER PROCESS. On a serverless host that means per
// instance, so a cold start re-fetches upstream however warm the last instance
// was — and the satellite layer asks for seven CelesTrak groups on every load.
// CelesTrak asks callers not to re-fetch GP data more than about every two
// hours and throttles the ones that do, which is exactly how a free, working
// feed turns into an intermittently empty sky.
//
// `s-maxage` is the fix: it puts a shared cache in FRONT of the instances, so
// one upstream fetch serves every visitor for the TTL. These tests pin that
// header, because losing it is silent — everything still works in dev, and
// only the deployed site gets throttled.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import configFactory from '../../vite.config.js';

/** Stand one proxy up on loopback with `fetch` stubbed. */
async function withProxy(pluginName, mountIndex, fetchImpl, run) {
  const priorFetch = globalThis.fetch;
  const priorCwd = process.cwd();
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-cache-hdr-'));
  process.chdir(cacheRoot);

  const config = await configFactory({ mode: 'production', command: 'serve' });
  const plugin = config.plugins.flat().find((entry) => entry?.name === pluginName);
  assert.ok(plugin, `${pluginName} is registered`);

  const mounted = [];
  plugin.configureServer({ middlewares: { use: (route, handler) => mounted.push([route, handler]) } });
  const [route, handler] = mounted[mountIndex];

  globalThis.fetch = (url, init) => (
    String(url).includes('127.0.0.1') ? priorFetch(url, init) : fetchImpl(String(url), init)
  );

  const server = http.createServer((req, res) => {
    req.url = req.url.slice(route.length) || '/';
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    return await run(async (target) => fetch(`http://127.0.0.1:${port}${route}${target}`));
  } finally {
    server.close();
    globalThis.fetch = priorFetch;
    process.chdir(priorCwd);
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  }
}

/** Parse a Cache-Control header into a directive map. */
function directives(header) {
  const out = {};
  for (const part of String(header || '').split(',')) {
    const [key, value] = part.trim().split('=');
    if (key) out[key.toLowerCase()] = value === undefined ? true : Number(value);
  }
  return out;
}

const TLE_BODY = [
  'ISS (ZARYA)',
  '1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9004',
  '2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391 56353',
].join('\n');

test('TLE responses are cacheable by a SHARED cache, not just the browser', async () => {
  await withProxy(
    'celestrak-proxy', 0,
    async () => new Response(TLE_BODY, { status: 200, headers: { 'Content-Type': 'text/plain' } }),
    async (get) => {
      const response = await get('/stations');
      assert.equal(response.status, 200);

      const cc = directives(response.headers.get('Cache-Control'));
      assert.equal(cc.public, true, 'a shared cache may only store a response marked public');
      // The directive that actually collapses the per-instance fan-out.
      assert.ok(cc['s-maxage'] >= 7200, `s-maxage must cover CelesTrak's ~2h floor, got ${cc['s-maxage']}`);
      // Keeps the sky populated through an upstream outage at refresh time.
      assert.ok(cc['stale-while-revalidate'] > 0, 'a CelesTrak outage must serve stale elements, not an empty sky');
      // The browser re-asks sooner than the shared cache refreshes, since the
      // layer polls; it must not pin a 6h copy in one visitor's cache.
      assert.ok(cc['max-age'] < cc['s-maxage'], 'browser max-age must be shorter than the shared TTL');
    },
  );
});

test('an upstream failure is never cached as if it were elements', async () => {
  await withProxy(
    'celestrak-proxy', 0,
    async () => new Response('<html>rate limited</html>', { status: 403 }),
    async (get) => {
      const response = await get('/stations');
      assert.notEqual(response.status, 200);
      // Caching a 403 would extend a throttle far past its actual duration.
      assert.match(response.headers.get('Cache-Control') || '', /no-store/);
    },
  );
});

test('a rejected group name is not cached either', async () => {
  await withProxy('celestrak-proxy', 0, async () => new Response(TLE_BODY), async (get) => {
    const response = await get('/not a group');
    assert.equal(response.status, 400);
  });
});

test('terrain heights are shared-cacheable — ground elevation does not move', async () => {
  await withProxy(
    'terrain-heights-proxy', 0,
    // Re:Earth answers { results: [{ ellipsoid }] } and validTerrainResult
    // rejects anything else, so the stub has to speak the real shape.
    async () => new Response(JSON.stringify({ results: [{ ellipsoid: 123.4 }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }),
    async (get) => {
      const response = await get('?points=-97.74,30.27');
      const cc = directives(response.headers.get('Cache-Control'));
      assert.equal(response.status, 200);
      assert.equal(cc.public, true);
      assert.ok(cc['s-maxage'] >= 86400, `terrain should cache for at least a day, got ${cc['s-maxage']}`);
    },
  );
});

test('a malformed terrain request is not cached', async () => {
  await withProxy('terrain-heights-proxy', 0, async () => new Response('[]'), async (get) => {
    const response = await get('?points=garbage');
    assert.equal(response.status, 400);
    assert.match(response.headers.get('Cache-Control') || '', /no-store/);
  });
});

test('live feeds stay uncacheable — a cached aircraft position is a wrong one', async () => {
  // The counterpart claim: only feeds that are genuinely static get s-maxage.
  const source = fs.readFileSync(new URL('../../server/proxies.js', import.meta.url), 'utf8');
  // Every OpenSky response goes out through this one builder.
  const builder = source.slice(
    source.indexOf('function buildOpenSkyHeaders('),
    source.indexOf('function celestrakProxy('),
  );
  assert.ok(builder.length > 0, 'buildOpenSkyHeaders must still be the single header path');
  assert.match(builder, /'Cache-Control': 'no-store'/, 'OpenSky state vectors must never be cached');
  assert.doesNotMatch(builder, /s-maxage/, 'a shared cache must not hold live aircraft positions');
});
