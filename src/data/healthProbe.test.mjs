// Upstream health probe (/api/health).
//
// Every layer in this app depends on a third-party feed, and when one goes
// quiet the symptom is an empty layer — indistinguishable from "nothing is
// happening there". This endpoint exists so that ambiguity can be resolved in
// one request.
//
// The property under test is the CLASSIFICATION, because that is the whole
// value: a refusal (key/quota/throttle — usually actionable) has to read
// differently from an outage (just wait), and a 200 carrying an error page has
// to read as broken rather than fine.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import configFactory from '../../vite.config.js';
import { HEALTH_TARGETS, classifyHealthProbe, rollUpHealth } from '../../vite.config.js';

/** Drive the health middleware in-process with `fetch` stubbed. */
async function runHealth(fetchImpl) {
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => fetchImpl(String(url), init);
  try {
    const config = await configFactory({ mode: 'production', command: 'serve' });
    const plugin = config.plugins.flat().find((entry) => entry?.name === 'health-proxy');
    assert.ok(plugin, 'health-proxy is registered');
    const mounted = [];
    plugin.configureServer({ middlewares: { use: (route, handler) => mounted.push([route, handler]) } });
    assert.equal(mounted[0][0], '/api/health');

    const chunks = [];
    let headers = null;
    let status = null;
    await mounted[0][1](
      { url: '/', method: 'GET', headers: {}, socket: {} },
      {
        headersSent: false,
        writeHead(code, head) { status = code; headers = head; this.headersSent = true; },
        end(body) { chunks.push(body); },
      },
    );
    return { status, headers, body: JSON.parse(chunks.join('')) };
  } finally {
    globalThis.fetch = priorFetch;
  }
}

const ok = (body, type = 'application/json') => new Response(body, {
  status: 200, headers: { 'Content-Type': type },
});

test('a refusal reads differently from an outage — that distinction is the point', () => {
  // Actionable: the service is up and declining us.
  assert.equal(classifyHealthProbe({ status: 403, body: '', error: null, expect: 'json' }).state, 'refused');
  assert.equal(classifyHealthProbe({ status: 401, body: '', error: null, expect: 'json' }).state, 'refused');
  assert.equal(classifyHealthProbe({ status: 429, body: '', error: null, expect: 'json' }).state, 'throttled');

  // Not actionable: the service itself is broken or gone.
  assert.equal(classifyHealthProbe({ status: 503, body: '', error: null, expect: 'json' }).state, 'upstream-down');
  assert.equal(classifyHealthProbe({ status: null, body: '', error: 'timeout', expect: 'json' }).state, 'timeout');
  assert.equal(classifyHealthProbe({ status: null, body: '', error: 'ENOTFOUND', expect: 'json' }).state, 'unreachable');

  for (const state of ['refused', 'throttled', 'upstream-down', 'timeout', 'unreachable']) {
    assert.equal(
      classifyHealthProbe({ status: state === 'refused' ? 403 : 503, body: '', error: null, expect: 'json' }).ok,
      false,
    );
  }
});

test('a 200 carrying an error page is reported broken, not healthy', () => {
  // Several of these upstreams serve an HTML error page with a 200 under load.
  // Trusting the status code alone is how a monitor reports green while the
  // layer it stands for renders nothing.
  const html = '<html><body>Service Unavailable</body></html>';
  assert.equal(classifyHealthProbe({ status: 200, body: html, error: null, expect: 'tle' }).state, 'bad-payload');
  assert.equal(classifyHealthProbe({ status: 200, body: html, error: null, expect: 'json' }).state, 'bad-payload');

  // ...and a real payload passes.
  const tle = '1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9004';
  assert.equal(classifyHealthProbe({ status: 200, body: `ISS\n${tle}\n2 25544 ...`, error: null, expect: 'tle' }).ok, true);
  assert.equal(classifyHealthProbe({ status: 200, body: '{"a":1}', error: null, expect: 'json' }).ok, true);
  // `any` skips body inspection, for HEAD probes and binary tiles.
  assert.equal(classifyHealthProbe({ status: 200, body: '', error: null, expect: 'any' }).ok, true);
});

test('losing one feed is degraded, not down — the app is a mosaic', () => {
  assert.equal(rollUpHealth([{ ok: true }, { ok: true }]), 'ok');
  assert.equal(rollUpHealth([{ ok: true }, { ok: false }]), 'degraded');
  assert.equal(rollUpHealth([{ ok: false }, { ok: false }]), 'down');
  assert.equal(rollUpHealth([]), 'down');
});

test('every probed target names a layer and a cheap probe URL', () => {
  assert.ok(HEALTH_TARGETS.length >= 10, 'the report must cover the real feed set');
  const ids = new Set();
  for (const target of HEALTH_TARGETS) {
    assert.ok(target.id && !ids.has(target.id), `duplicate or missing id: ${target.id}`);
    ids.add(target.id);
    assert.ok(target.label, `${target.id} needs a human label`);
    assert.ok(target.layer, `${target.id} must say which layer it stands for`);
    assert.match(target.probe, /^https:\/\//, `${target.id} must probe over https`);
    assert.ok(['tle', 'json', 'any'].includes(target.expect), `${target.id} has an unknown expect`);
  }
  // Satellites are the feed most likely to be throttled, so they must be covered.
  assert.ok(ids.has('celestrak'));
});

test('the report says whether an optional key is set and what it would buy', async () => {
  const priorFirms = process.env.FIRMS_MAP_KEY;
  delete process.env.FIRMS_MAP_KEY;
  try {
    const { body } = await runHealth(async () => ok('{}'));
    const firms = body.services.find((service) => service.id === 'firms');
    assert.equal(firms.optionalKey, 'FIRMS_MAP_KEY');
    assert.equal(firms.optionalKeySet, false);
    // Without this an operator cannot tell "needs configuring" from "works,
    // would work better configured".
    assert.ok(firms.optionalKeyBuys, 'the report must say what the key buys');

    process.env.FIRMS_MAP_KEY = 'set-for-test';
    const after = await runHealth(async () => ok('{}'));
    assert.equal(after.body.services.find((s) => s.id === 'firms').optionalKeySet, true);
  } finally {
    if (priorFirms === undefined) delete process.env.FIRMS_MAP_KEY;
    else process.env.FIRMS_MAP_KEY = priorFirms;
  }
});

test('a healthy deployment reports ok across every service', async () => {
  const { status, body } = await runHealth(async (url) => (
    url.includes('celestrak') ? ok('ISS\n1 25544U ...\n2 25544 ...', 'text/plain') : ok('{"ok":true}')
  ));
  assert.equal(status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.summary.ok, body.summary.total);
  assert.ok(body.checkedAt, 'the report must be timestamped');
  assert.ok(body.services.every((service) => typeof service.ms === 'number'));
});

test('one dead feed names itself and leaves the rest healthy', async () => {
  const { body } = await runHealth(async (url) => {
    if (url.includes('celestrak')) return new Response('nope', { status: 429 });
    return ok('{"ok":true}');
  });
  assert.equal(body.status, 'degraded');
  const sat = body.services.find((service) => service.id === 'celestrak');
  assert.equal(sat.ok, false);
  assert.equal(sat.state, 'throttled');
  assert.equal(sat.layer, 'satellites', 'the report must name the layer that will look empty');
  assert.equal(body.services.filter((service) => service.ok).length, body.services.length - 1);
});

test('the probe is shared-cached so refreshing it cannot become its own load', async () => {
  let calls = 0;
  const { headers } = await runHealth(async () => { calls += 1; return ok('{}'); });
  assert.ok(calls > 0);
  const cc = headers['Cache-Control'];
  // Thirteen upstreams per request means a mashed refresh button is a real
  // load against services that are doing us a favour.
  assert.match(cc, /s-maxage=\d+/);
  assert.match(cc, /public/);
});
