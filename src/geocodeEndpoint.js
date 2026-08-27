/**
 * Geocoding endpoint selection.
 *
 * God's Eye View was built around the Google Geocoding REST API, and four call
 * sites (place search, voice place resolution, annotation anchoring, radio
 * location lookup) all parse its response shape directly. A deployment without
 * a `GOOGLE_MAPS_API_KEY` still needs those to work, so this module decides
 * WHERE a geocode request goes without changing WHAT comes back:
 *
 *   - Browser key present  → Google directly, exactly as before.
 *   - No browser key       → the same-origin `/api/geocode` proxy, which either
 *                            brokers a server-side Google key or falls back to
 *                            OSM Nominatim, re-shaped into the Google response
 *                            format the call sites already parse.
 *
 * Callers therefore keep their existing `data.status === 'OK'` /
 * `results[0].geometry.location` parsing regardless of which backend served
 * the request.
 *
 * @module geocodeEndpoint
 */

/** Same-origin keyless/brokered geocoding proxy. */
export const GEOCODE_PROXY_PATH = '/api/geocode';

const GOOGLE_GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';

/**
 * The Google Maps key exposed to the browser, if any.
 *
 * `window.__GOOGLE_MAPS_API_KEY__` is set by main.js at boot and is the value
 * every call site already prefers; the build-time define is the fallback for
 * modules loaded before bootstrap (and for unit tests).
 * @returns {string} the key, or '' when running keyless
 */
export function browserGoogleMapsKey() {
  const runtimeKey = typeof window === 'undefined' ? null : window.__GOOGLE_MAPS_API_KEY__;
  const buildKey = typeof import.meta === 'undefined' ? null : import.meta.env?.GOOGLE_MAPS_API_KEY;
  return String(runtimeKey || buildKey || '').trim();
}

/**
 * Build a geocoding request URL that works with or without a browser key.
 *
 * @param {object} params — Google Geocoding query params. Pass `address` for a
 *   forward geocode or `latlng` for a reverse one; `bounds` biases results to
 *   a viewport. Empty/nullish values are dropped. Never pass `key` — it is
 *   added here for the direct path and must never be sent to the proxy.
 * @returns {string} absolute Google URL when keyed, same-origin proxy URL otherwise
 */
export function geocodingRequestUrl(params = {}) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    query.set(name, String(value));
  }

  const key = browserGoogleMapsKey();
  if (!key) return `${GEOCODE_PROXY_PATH}?${query}`;

  query.set('key', key);
  return `${GOOGLE_GEOCODE_URL}?${query}`;
}
