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
- **Global live ships** (`AISSTREAM_API_KEY`). The key is free, but the feed is
  a persistent websocket a serverless instance cannot hold open. Keyless, the
  layer falls back to **Digitraffic** (Finnish Transport Infrastructure Agency,
  CC BY 4.0) polled over plain HTTP — real ships, no key, **Baltic and Finnish
  waters only**. Global coverage needs a long-lived host; see below.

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

**Global AIS ships need a long-lived process.** AISStream is a persistent
websocket that accumulates vessel positions in memory; a serverless instance is
frozen between invocations and discarded after idle, so the socket cannot stay
open — this is an architecture mismatch, not a missing key.

Keyless, `/api/ais-live` falls back to Digitraffic over HTTP, which a function
*can* poll: you get real ships in the Baltic and Finnish waters, labelled as
regional in the response (`regional: true`, `coverage`). Vessel *track history*
is unavailable on that path (an HTTP poll has no past) and says so rather than
returning an empty list. For global ships, run on a host with a long-lived
process (a small VM, Fly.io, Railway, Render) with `AISSTREAM_API_KEY` set.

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

**One command tells you everything.** `/api/health` probes every upstream the
app uses and reports which answered, so an empty layer is never ambiguous:

```bash
BASE=https://your-project.vercel.app
curl -s "$BASE/api/health" | jq -r '"\(.status)  (\(.summary.ok)/\(.summary.total))",
  (.services[] | "  \(if .ok then "OK " else "BAD" end)  \(.label)  \(.state)")'
```

A row reads `refused` / `throttled` when the service is up and declining us
(key, quota, rate limit — usually actionable), and `timeout` /
`upstream-down` / `unreachable` when the service itself is broken (just wait).
A `bad-payload` row means a 200 carrying an error page, which several of these
feeds do under load. Each row names the layer it stands for, and services with
an optional key report whether it is set and what it would buy.

Spot checks for individual paths:

```bash
curl -s "$BASE/api/geocode?address=Austin" | head -c 300   # keyless geocoding
curl -s "$BASE/api/tomtom/status"                          # {"hasKey":false,...}
curl -s "$BASE/api/celestrak/stations" | head -c 120        # satellite TLEs
curl -s "$BASE/api/ais-live" | head -c 200                 # keyless regional ships
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/api/nope"   # 404 from the router
```

**Satellite tracking** is keyless end to end: CelesTrak orbital elements plus
local SGP4 propagation in the browser. If the sky is empty, check the
`celestrak` row above — `throttled` there means the deployment is being rate
limited rather than broken. In the browser console,
`__godsEyeView.satelliteGroups()` reports which CelesTrak group each tier
resolved to, including the Earth-observation tier that probes candidates.

In the browser, the console logs
`[Init] No GOOGLE_MAPS_API_KEY — running keyless` when the keyless path is
active, and the **MAP STACK** tray shows **Esri Aerial** lit.
