# Deploying God's Eye View to Vercel

This app was written to run from the Vite dev server, where every `/api/*`
endpoint is a connect middleware. Vercel serves a static build, so those
middlewares are mounted by a single catch-all serverless function instead —
`api/[...path].js` imports the exact same proxy set from `server/proxies.js`.
There is no second implementation to keep in sync.

**You do not need a Google Maps API key.** See [Running keyless](#running-keyless).

---

## 1. Import the repo

In Vercel: **Add New → Project → Import** your fork. The settings in
`vercel.json` are picked up automatically:

| Setting | Value | Source |
|---|---|---|
| Framework preset | Vite | `vercel.json` |
| Build command | `npm run build` | `vercel.json` |
| Output directory | `dist` | `vercel.json` |
| Node version | 24.x | `engines.node` in `package.json` |

If the build fails on the Node version, set it explicitly:
**Project → Settings → Build & Deployment → Node.js Version → 24.x.**

## 2. Deploy

Nothing else is required. With zero environment variables the app builds and
runs — keyless. Add keys later to light up more of the globe; each one is
independent, and a missing key degrades one layer rather than breaking the app.

---

## Running keyless

The upstream project treats `GOOGLE_MAPS_API_KEY` as required. On this branch
it is optional, and a keyless deployment gets:

| | Keyed | Keyless fallback |
|---|---|---|
| Basemap | Google Photorealistic 3D Tiles | **Esri World Imagery** aerial, draped on keyless Re:Earth terrain |
| Labelled basemap | Bing Labels (Cesium ion) | **Esri Labels** — the same aerial with the Esri reference overlay |
| Terrain | Cesium World Terrain (ion) | Re:Earth global ellipsoidal terrain |
| Place search | Google Geocoding | **OSM Nominatim** via `/api/geocode` |
| Landmark recovery | Google Places Text Search | **Nominatim**, same `places[]` shape |
| Nearby places | Google Places Nearby | **Overpass**, same `places[]` shape |
| Active fires | NASA FIRMS API (`FIRMS_MAP_KEY`) | **FIRMS public archive** — the same VIIRS detections, real FRP |
| HUD summary | OpenAI | **Composed locally** from the same labels |
| Everything else | — | Unchanged |

What you actually lose keyless is the photogrammetric 3D mesh (buildings are
imagery on terrain rather than a photoreal model), Google's geocoding quality,
and a slower fire refresh. Every data layer — flights, satellites, earthquakes,
CCTV, radio, traffic, cables, installations, fires — runs.

Two things have **no keyless equivalent** and are genuinely off without a key:

- **Voice control** (`OPENAI_API_KEY`). The mic maps free-form speech onto the
  app's tool calls, which needs a model. There is no free stand-in that does
  that job, so voice is unavailable rather than degraded.
- **Live ships** (`AISSTREAM_API_KEY`). The key is free, but the feed is a
  persistent websocket that a serverless instance cannot hold open anyway —
  see the limitations below.

The basemap is switchable at runtime from the **MAP STACK** chips — the keyless
build boots on **Esri Aerial** and can move to **OSM** without a reload.

### Adding the Google key later

Set `GOOGLE_MAPS_API_KEY` in **Project → Settings → Environment Variables** and
redeploy. Photoreal tiles become the default stack and geocoding switches back
to Google automatically.

⚠️ **This key is exposed to the browser by design** — Cesium requests Google 3D
tiles directly from the client. Restrict it in Google Cloud Console to your
Vercel domain (HTTP referrer restriction) and to the Map Tiles API, and set a
billing budget. See [SECURITY.md](../SECURITY.md).

---

## Environment variables

All optional. Set them under **Project → Settings → Environment Variables**.

| Variable | Exposure | Effect if unset |
|---|---|---|
| `GOOGLE_MAPS_API_KEY` | **Browser** | Keyless mode (above) |
| `CESIUM_ION_TOKEN` | **Browser** | Bing Aerial / Bing Labels stacks stay disabled |
| `OPENAI_API_KEY` | Server | Voice control is unavailable; the HUD summary is composed locally instead |
| `AISSTREAM_API_KEY` | Server | Live ships layer is empty — **see the caveat below** |
| `FIRMS_MAP_KEY` | Server | Fires still run from NASA's public archive; the key buys a faster refresh and the quota readout |
| `TOMTOM_API_KEY` | Server | Traffic layer runs its built-in simulation |
| `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` | Server | Flights poll anonymously (rate-limited) |
| `LL2_API_TOKEN` | Server | Lower space-missions request allowance |

Set `OPENSKY_AUTH_MODE=anon` unless you have OpenSky credentials — the default
is `oauth`, which logs a failed token exchange on every poll without them.

`.env.example` documents the full set, including the optional
`GEV_RATELIMIT_OPENAI_PER_MIN` / `GEV_RATELIMIT_GOOGLE_PER_MIN` per-IP throttles.
**Set those** on a public deployment: your keys are brokered for anyone who can
load the page.

---

## Known limitations on serverless

These are properties of the platform, not bugs in the port.

**Live AIS ships (`/api/ais-live`) will not work.** The layer is fed by a
persistent websocket to AISStream that accumulates vessel positions in memory.
A serverless instance is frozen between invocations and discarded after idle,
so the socket cannot stay open. The endpoint answers with an empty/stale
result. Every other layer is request/response and works normally. To get live
ships, run the app on a host with a long-lived process (a small VM, Fly.io,
Railway, Render) using `npm run dev` or `vite preview`.

**Caches warm per instance.** Each proxy's in-memory and on-disk caches
(`/tmp`) belong to one instance and are lost when it recycles, so upstream hit
rates are lower than on a long-running server. Correctness is unaffected — the
TomTom daily tile budget in particular is per-instance, so it is a soft guard
rather than a hard cap. Set a provider-side budget for real protection.

**`/api/realtime/debug-log` is a no-op.** It appends to a file under the repo
root, which is read-only on Vercel. It is a debugging aid, not a runtime
dependency, and returns 400 instead of writing.

**Function duration is capped at 30s** (`vercel.json`). Overpass and terrain
queries are the slowest endpoints; raise `maxDuration` if you see timeouts and
your plan allows it.

---

## Verifying a deployment

```bash
BASE=https://your-project.vercel.app

curl -s "$BASE/api/geocode?address=Austin" | head -c 300   # keyless geocoding
curl -s "$BASE/api/tomtom/status"                          # {"hasKey":false,...}
curl -s "$BASE/api/celestrak/active" | head -c 120          # satellite TLEs
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/api/nope"   # 404 from the router
```

In the browser, the console logs
`[Init] No GOOGLE_MAPS_API_KEY — running keyless` when the keyless path is
active, and the **MAP STACK** tray shows **Esri Aerial** lit.
