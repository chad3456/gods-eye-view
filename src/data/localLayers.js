import { createLocalGeoJsonLayer } from './localGeojson.js';
import { createFirmsHeatmapLayer } from './firmsHeatmap.js';
import submarineCablesLayer from './telegeographySubmarineCables.js';

// Use Vite's ?url import to properly resolve these assets in dev and build
import datacentersUrl from './local_data/datacenters/datacenters.geojsonl?url';
import damsUrl from './local_data/dams/dams.geojsonl?url';
import indiaSpaceUrl from './local_data/india_space/india_space_assets.geojsonl?url';

/**
 * Registry of local GeoJSON datasets.
 * These are lazily loaded natively into Cesium when enabled.
 */
const datacenters = createLocalGeoJsonLayer({
  id: 'local-datacenters',
  url: datacentersUrl,
  name: 'Datacenters',
  color: '#00ffff', // Cyan
  icon: '▣',
  source: 'Local',
  labels: true,
  labelMax: 700,
  labelGridPx: 138,
});

const dams = createLocalGeoJsonLayer({
  id: 'local-dams',
  url: damsUrl,
  name: 'Dams',
  color: '#0088ff', // Blue
  icon: '▰',
  source: 'USACE',
  labels: true,
  labelMax: 900,
  labelGridPx: 132,
});

// Ground half of the app's India section — ISRO launch pads, space centres and
// the tracking network. Bundled, so it needs no key and no network: with the
// ISRO satellite class overhead, a keyless deployment still has both halves.
// Green matches SATELLITE_CLASSES.isro so the fleet and the sites that fly it
// read as one section across the globe.
const indiaSpaceAssets = createLocalGeoJsonLayer({
  id: 'india-space-assets',
  url: indiaSpaceUrl,
  name: 'India Space Assets',
  color: '#7dff8f',
  icon: '◆',
  source: 'ISRO',
  labels: true,
  // A 20-point set never needs decluttering — every site can carry its label.
  labelMax: 60,
  labelGridPx: 96,
});

// Live NASA FIRMS fires (VIIRS ×3 NRT via the /api/firms proxy). The id keeps
// the historical `local-` prefix for persistence + voice-tool-enum compat,
// but the data is NOT bundled anymore — it needs FIRMS_MAP_KEY server-side.
const fires = createFirmsHeatmapLayer({
  id: 'local-firms',
  name: 'FIRMS Active Fires',
  icon: '▲',
  source: 'NASA FIRMS · LIVE',
});

export default [
  datacenters,
  dams,
  indiaSpaceAssets,
  submarineCablesLayer,
  fires,
];
