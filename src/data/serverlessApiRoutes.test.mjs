// Serverless `/api/*` host (api/[...path].js).
//
// In production the data proxies are not mounted by Vite — this catch-all
// function mounts them. The failure mode that matters is silent: a route that
// resolves in `npm run dev` and 404s on the deployed site. So these tests walk
// the REAL route table the function builds and check it against the paths the
// client actually fetches, then drive the REAL handler over loopback.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import handler, { buildRoutes, mountMatches, strippedUrl } from '../../api/[...path].js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Every `/api/...` path literal the client source fetches. */
function clientApiPaths() {
  const found = new Set();
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        const source = fs.readFileSync(absolute, 'utf8');
        for (const match of source.matchAll(/['"`](\/api\/[a-zA-Z0-9/_-]*)/g)) {
          found.add(match[1].replace(/\/$/, ''));
        }
      }
    }
  };
  visit(path.join(REPO_ROOT, 'src'));
  return [...found].sort();
}

/** Stand the catch-all up on loopback and return a fetch helper. */
async function withApiServer(run) {
  const cwd = process.cwd();
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run(async (target, init) => {
      const response = await fetch(`http://127.0.0.1:${port}${target}`, init);
      return { response, text: await response.text() };
    });
  } finally {
    server.close();
    // Building the route table moves cwd to the writable temp dir, because the
    // proxies anchor their disk caches there.
    process.chdir(cwd);
  }
}

test('every /api path the client fetches resolves to a mounted route', async () => {
  const cwd = process.cwd();
  try {
    const routes = await buildRoutes();
    const unroutable = clientApiPaths().filter(
      (target) => !routes.some((route) => mountMatches(route.mount, target)),
    );
    assert.deepEqual(
      unroutable,
      [],
      'these endpoints exist in the client but have no serverless mount — they would 404 in production',
    );
  } finally {
    process.chdir(cwd);
  }
});

test('the route table carries the full proxy set, not a subset', async () => {
  const cwd = process.cwd();
  try {
    const mounts = new Set((await buildRoutes()).map((route) => route.mount));
    // Named explicitly: a proxy dropped from the registry in server/proxies.js
    // must fail here rather than quietly stop being deployed.
    for (const mount of [
      '/api/opensky', '/api/opensky-track', '/api/celestrak', '/api/tomtom', '/api/firms',
      '/api/launches', '/api/terrain/heights', '/api/adsbdb', '/api/overpass',
      '/api/military-installations', '/api/regional-brief', '/api/weather-effects',
      '/api/cctv', '/api/radio', '/api/gbfs', '/api/adsblol/mil', '/api/adsblol/trace',
      '/api/ais-live', '/api/realtime/token', '/api/realtime/debug-log',
      '/api/openai/hud-summary', '/api/google/nearby-places', '/api/google/text-search',
      '/api/route', '/api/geocode',
    ]) {
      assert.ok(mounts.has(mount), `${mount} is not mounted in the serverless host`);
    }
  } finally {
    process.chdir(cwd);
  }
});

test('a mount never swallows a longer sibling endpoint', () => {
  // /api/opensky and /api/opensky-track are separate endpoints; prefix matching
  // without a boundary check would route every track request to the state-vector
  // proxy, which answers 200 with the wrong payload — a silent failure.
  assert.equal(mountMatches('/api/opensky', '/api/opensky-track'), false);
  assert.equal(mountMatches('/api/opensky', '/api/opensky'), true);
  assert.equal(mountMatches('/api/opensky', '/api/opensky/anything'), true);
  assert.equal(mountMatches('/api/adsblol/mil', '/api/adsblol/trace'), false);
  assert.equal(mountMatches('/api/radio', '/api/radiofoo'), false);
});

test('the mount is stripped the way connect strips it, query intact', () => {
  // Multi-endpoint proxies route on the REMAINDER, so this is their routing input.
  assert.equal(strippedUrl('/api/cctv', '/api/cctv/sources'), '/sources');
  assert.equal(strippedUrl('/api/cctv', '/api/cctv/frame?id=cam-1'), '/frame?id=cam-1');
  assert.equal(strippedUrl('/api/celestrak', '/api/celestrak/active'), '/active');
  assert.equal(strippedUrl('/api/tomtom', '/api/tomtom/flow/12/1/2'), '/flow/12/1/2');
  // A bare mount hit still arrives rooted rather than as an empty string.
  assert.equal(strippedUrl('/api/opensky', '/api/opensky'), '/');
  assert.equal(strippedUrl('/api/opensky', '/api/opensky?lamin=1'), '/?lamin=1');
});

test('an unrouted /api path answers 404 rather than hanging', async () => {
  await withApiServer(async (get) => {
    const { response, text } = await get('/api/definitely-not-an-endpoint');
    assert.equal(response.status, 404);
    assert.match(text, /No API route/);
  });
});

test('a routed request reaches the real proxy handler', async () => {
  await withApiServer(async (get) => {
    // The geocode proxy validates before touching any upstream, so this proves
    // dispatch end to end without depending on the network.
    const { response, text } = await get('/api/geocode');
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(text).status, 'INVALID_REQUEST');

    // A sub-path request must reach the same proxy with the remainder intact.
    const bad = await get('/api/celestrak/not a group');
    assert.equal(bad.response.status, 400);
  });
});

test('a still-key-gated endpoint reports the missing key rather than failing the pipeline', async () => {
  // OpenAI is metered, so voice genuinely cannot degrade to a keyless source —
  // unlike fires, geocoding and places, which now have OSM/NASA fallbacks and
  // no longer have a no-key state at all. What must hold is that the missing
  // key produces a structured answer instead of an exception through the host.
  const priorOpenAi = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    await withApiServer(async (get) => {
      const { response, text } = await get('/api/realtime/token');
      assert.equal(response.status, 503);
      assert.match(JSON.parse(text).error, /OPENAI_API_KEY/);
    });
  } finally {
    if (priorOpenAi !== undefined) process.env.OPENAI_API_KEY = priorOpenAi;
  }
});
