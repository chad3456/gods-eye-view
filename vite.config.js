/**
 * Vite configuration for God's Eye View — a cinematic geospatial app.
 *
 * Registers the Cesium plugin and the `/api/*` proxy middlewares that back the
 * app's live data layers. Those proxies live in `server/proxies.js` so they can
 * also be mounted by a non-Vite host (see `api/[...path].js`, which serves them
 * as serverless functions in production); this file is the dev-server wiring
 * plus the build config.
 *
 * Also exposes Cesium and Google 3D Tiles API keys to the client via
 * `import.meta.env.*` defines. Both are optional: without a Google key the
 * client boots keyless (aerial-imagery basemap, /api/geocode search).
 *
 * Every proxy helper is re-exported below, because the unit tests import them
 * from this module.
 *
 * @module vite.config
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import cesium from 'vite-plugin-cesium';
import { createGevProxyPlugins } from './server/proxies.js';

export * from './server/proxies.js';

/** Resolve __dirname for ESM context. */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Main Vite configuration factory.
 *
 * Loads .env files via Vite's loadEnv, registers Cesium + local proxy
 * plugins, configures the dev server host/port, and exposes selected
 * API keys to the client as import.meta.env defines.
 */
export default defineConfig(({ mode }) => {
  // Load only this checkout's dotenv files. Shell/Keychain values still win,
  // and no sibling workspace is consulted implicitly.
  const loaded = loadEnv(mode, __dirname, '');
  for (const [key, val] of Object.entries(loaded)) {
    if (process.env[key] === undefined) process.env[key] = val;
  }
  const env = { ...process.env };
  return {
    plugins: [
      cesium(),
      // The proxy set is owned by server/proxies.js — the dev server and the
      // serverless host mount the SAME middlewares, so an endpoint can never
      // exist in one and not the other.
      ...createGevProxyPlugins(),
    ],
    server: {
      host: env.HOST || 'localhost',
      port: parseInt(env.PORT, 10) || 5173,
      // When binding to all interfaces, allow any host; otherwise restrict to local names
      allowedHosts: (env.HOST === '0.0.0.0' || env.HOST === '::')
        ? true
        : ['localhost', '127.0.0.1', '.local'],
    },
    // Expose selected API keys to the browser via import.meta.env.*
    define: {
      'import.meta.env.GOOGLE_MAPS_API_KEY': JSON.stringify(env.GOOGLE_MAPS_API_KEY),
      'import.meta.env.CESIUM_ION_TOKEN': JSON.stringify(env.CESIUM_ION_TOKEN),
    },
    build: {
      // The Cesium engine bundle is inherently large; raise the warning ceiling
      // so the build log isn't dominated by an expected chunk-size notice.
      chunkSizeWarningLimit: 1500,
    },
  };
});
