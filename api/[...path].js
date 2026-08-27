/**
 * Serverless host for every `/api/*` endpoint.
 *
 * God's Eye View' data proxies were written as connect middlewares mounted on
 * the Vite dev server. They are the app's whole backend: CORS bypass, upstream
 * caching, and — critically — the brokering that keeps OpenAI / AISStream /
 * FIRMS / TomTom keys server-side. A static `vite build` deploy ships none of
 * that, so on a platform like Vercel every live layer would 404.
 *
 * Rather than reimplement twenty-odd endpoints (and let the two copies drift),
 * this catch-all function mounts the SAME middlewares from `server/proxies.js`.
 * A plugin's `configureServer` only ever wants somewhere to hang
 * `middlewares.use(route, handler)`, so a minimal stand-in server collects the
 * routes and this handler dispatches to them using connect's own matching and
 * path-stripping rules.
 *
 * Consequences worth knowing about:
 *   - Instances are per-process and short-lived, so each proxy's in-memory
 *     cache warms per instance rather than once. Correctness is unaffected;
 *     upstream hit rates are simply lower than on a long-lived dev server.
 *   - `/api/ais-live` is backed by a persistent websocket to AISStream. A
 *     serverless instance is frozen between invocations, so that feed cannot
 *     stay live here — the endpoint answers from whatever the instance has and
 *     is effectively unavailable in this deployment. Everything else is
 *     request/response and behaves normally.
 *
 * @module api/[...path]
 */

import os from 'node:os';
import { Readable } from 'node:stream';
import { createGevProxyPlugins } from '../server/proxies.js';

// The platform's bundled request helpers would consume the request stream and
// hand it back as `req.body`; several proxies (Overpass, the OpenAI endpoints)
// read the raw stream themselves. Opting out keeps the body intact for them —
// and `bufferedRequestBody` below re-materializes it if a host parses anyway.
export const config = { api: { bodyParser: false } };

/** Lazily built route table, reused across invocations on a warm instance. */
let routesPromise = null;

/**
 * Mount every proxy plugin against a stand-in server and collect its routes.
 *
 * The proxies write caches under `process.cwd()`, which is read-only on a
 * serverless filesystem, so the working directory moves to the one writable
 * location first — the factories capture their cache paths when called.
 * Exported so a unit test can assert the mounted set against the paths the
 * client actually fetches — an endpoint that exists in dev but not here would
 * otherwise only surface as a 404 in production.
 * @returns {Promise<Array<{mount: string, handler: Function}>>}
 */
export async function buildRoutes() {
  try {
    process.chdir(os.tmpdir());
  } catch {
    // Read-only cwd is survivable: every proxy treats its disk cache as
    // optional and falls back to memory-only.
  }

  const routes = [];
  const stubServer = {
    middlewares: {
      use(mount, handler) {
        // connect's `use` also accepts a bare handler, meaning mount at '/'.
        if (typeof mount === 'function') routes.push({ mount: '/', handler: mount });
        else routes.push({ mount, handler });
      },
    },
    // Every proxy reaches for this optionally (`server.httpServer?.on(...)`)
    // to register teardown. There is no long-lived server to tear down here.
    httpServer: null,
    config: {},
  };

  for (const plugin of createGevProxyPlugins()) {
    await plugin.configureServer?.(stubServer);
  }

  // Longest mount first. connect matches in registration order, and no two
  // mounts here are ambiguous under its rules, but ordering by specificity
  // makes the dispatch independent of registration order.
  routes.sort((a, b) => b.mount.length - a.mount.length);
  return routes;
}

function getRoutes() {
  if (!routesPromise) {
    routesPromise = buildRoutes().catch((error) => {
      // Don't cache a failed build — the next invocation gets a clean attempt.
      routesPromise = null;
      throw error;
    });
  }
  return routesPromise;
}

/**
 * connect's mount matching: a mount matches when the path continues with a
 * separator, a query, or nothing at all.
 *
 * The boundary check is what keeps `/api/opensky` from swallowing
 * `/api/opensky-track` — both are real, separately mounted endpoints.
 * @param {string} mount
 * @param {string} pathname — request path, without query
 * @returns {boolean}
 */
export function mountMatches(mount, pathname) {
  if (mount === '/') return true;
  if (!pathname.startsWith(mount)) return false;
  const rest = pathname.slice(mount.length);
  return rest === '' || rest.startsWith('/');
}

/**
 * The `req.url` a mounted handler expects: the remainder after the mount,
 * always rooted, with the query string preserved.
 *
 * Handlers parse this remainder to route their sub-paths (`/sources`,
 * `/active`, `/flow/{z}/{x}/{y}`), so getting the strip wrong misroutes every
 * multi-endpoint proxy.
 * @param {string} mount
 * @param {string} url — full request url including query
 * @returns {string}
 */
export function strippedUrl(mount, url) {
  const queryAt = url.indexOf('?');
  const pathname = queryAt === -1 ? url : url.slice(0, queryAt);
  const query = queryAt === -1 ? '' : url.slice(queryAt);
  if (mount === '/') return `${pathname}${query}`;
  const rest = pathname.slice(mount.length);
  return `${rest || '/'}${query}`;
}

/**
 * A request object the middlewares can read as a stream.
 *
 * If the host already parsed the body, the stream is spent and a proxy that
 * reads it would hang until its timeout. Replaying the parsed body through a
 * fresh Readable restores the contract; when nothing was parsed the original
 * request is passed through untouched.
 * @param {import('http').IncomingMessage} req
 * @param {string} url — the mount-stripped url to expose
 * @returns {import('http').IncomingMessage}
 */
function requestForHandler(req, url) {
  const parsed = req.body;
  if (parsed === undefined || parsed === null) {
    req.url = url;
    return req;
  }

  const raw = Buffer.isBuffer(parsed)
    ? parsed
    : Buffer.from(typeof parsed === 'string' ? parsed : JSON.stringify(parsed));

  const replay = Readable.from([raw]);
  // Carry over exactly what the middlewares read off a request: url, method,
  // headers, and the socket they derive a rate-limit key from.
  replay.url = url;
  replay.method = req.method;
  replay.headers = req.headers;
  replay.socket = req.socket;
  return replay;
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 */
export default async function handler(req, res) {
  try {
    const routes = await getRoutes();
    const url = req.url || '/';
    const pathname = url.split('?')[0];

    const route = routes.find((entry) => mountMatches(entry.mount, pathname));
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `No API route for ${pathname}` }));
      return;
    }

    await route.handler(requestForHandler(req, strippedUrl(route.mount, url)), res);
  } catch (error) {
    console.error('[api] handler failed:', error);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `API handler error: ${error?.message || error}` }));
  }
}
