/**
 * Indian (ISRO) fleet identification.
 *
 * The satellite catalog is ingested from CelesTrak GROUP feeds, which are
 * organised by ORBIT and FUNCTION — `geo`, `gps-ops`, `stations` — never by
 * operator. There is no upstream feed that means "India": an INSAT arrives
 * tagged `geo`, indistinguishable from an Intelsat bird in the same belt. This
 * module is the missing dimension, so the render path, the tracked card and
 * the legend can identify the Indian fleet without a second network call.
 *
 * WHY NAMES, NOT NORAD IDS: identifying by catalog number would be the obvious
 * approach, and it is the wrong one here. A NORAD id carries no information —
 * one mistyped digit silently relabels somebody else's satellite as Indian,
 * and nothing on screen would look wrong. The mission-name prefixes below
 * cannot fail that way: "IRNSS-1C" and "RESOURCESAT-2A" are ISRO designations
 * that no other operator uses, so a miss shows up as a satellite that is
 * merely unclassified rather than as a confident lie. The same prefix also
 * yields the mission family, so a satellite launched after this file was
 * written classifies correctly with no edit at all — "GSAT-33" already reads
 * as ISRO · COMMS.
 *
 * The cost is that an Indian satellite whose catalog name does not follow the
 * mission-series convention is not identified. `NORAD_OVERRIDES` exists for
 * those; it is deliberately small and every entry has to earn its place,
 * because each one reintroduces the failure mode above.
 *
 * @module data/indiaSatellites
 */

/**
 * Mission families, used for the subtype on the tracked card ("ISRO · NAVIC"
 * rather than a bare "ISRO") and for the legend blurb.
 */
export const INDIA_MISSION_FAMILIES = Object.freeze({
  comms: Object.freeze({ label: 'COMMS', blurb: 'INSAT / GSAT communications and broadcasting' }),
  navic: Object.freeze({ label: 'NAVIC', blurb: 'NavIC / IRNSS regional navigation' }),
  eo: Object.freeze({ label: 'EO', blurb: 'Earth observation — Cartosat, Resourcesat, RISAT, Oceansat' }),
  science: Object.freeze({ label: 'SCIENCE', blurb: 'Astronomy, solar and planetary science' }),
});

/** Legend/report order for the families above. */
export const INDIA_FAMILY_ORDER = Object.freeze(['comms', 'navic', 'eo', 'science']);

/**
 * Catalog-name prefix → mission family, longest-prefix-first.
 *
 * Order matters where one prefix is a prefix of another. Every entry must be
 * unambiguous in the FULL public catalog, not merely within the Indian fleet:
 * a token that also opens another operator's satellite name would mislabel it.
 * That rules out short or generic tokens — an unanchored "EOS" collides with
 * Europe's EOS-SAR, so the Indian series is matched as "EOS-0"/"EOS-1", which
 * is how ISRO numbers it.
 * @type {ReadonlyArray<readonly [string, string]>}
 */
const NAME_FAMILY_PREFIXES = Object.freeze([
  // Navigation — NavIC, under both its historic and current series names.
  ['IRNSS-', 'navic'],
  ['NVS-', 'navic'],

  // Communications — the INSAT/GSAT geostationary fleet and the CMS series
  // that continues it.
  ['INSAT-', 'comms'],
  ['GSAT-', 'comms'],
  ['CMS-0', 'comms'],

  // Earth observation.
  ['CARTOSAT', 'eo'],
  ['RESOURCESAT', 'eo'],
  ['OCEANSAT', 'eo'],
  ['RISAT-', 'eo'],
  ['SCATSAT', 'eo'],
  ['HYSIS', 'eo'],
  ['EOS-0', 'eo'],
  ['EOS-1', 'eo'],

  // Science. ASTROSAT precedes no other catalog name; CHANDRAYAAN and
  // ADITYA are mission-unique.
  ['ASTROSAT', 'science'],
  ['CHANDRAYAAN', 'science'],
  ['ADITYA', 'science'],
  ['XPOSAT', 'science'],
  ['MEGHA-TROPIQUES', 'science'],
]);

/**
 * NORAD catalog number → mission family, for Indian satellites whose catalog
 * name does not follow a mission-series convention.
 *
 * Intentionally empty. The module is built so that identification degrades to
 * "unclassified" rather than to a false positive, and an unverified id would
 * trade that guarantee away for a handful of extra matches. Populate it only
 * with ids checked against the published catalog.
 * @type {ReadonlyMap<number, string>}
 */
export const NORAD_OVERRIDES = Object.freeze(new Map());

/** Normalize a catalog name for prefix matching. */
function normalizeName(name) {
  return String(name ?? '').trim().toUpperCase();
}

/**
 * The Indian mission for a satellite, or null when it is not part of the fleet.
 * @param {string|null|undefined} name Catalog name, as CelesTrak reports it.
 * @param {number|string|null|undefined} [noradId] NORAD number, for overrides.
 * @returns {{family: string, matchedBy: 'name'|'norad'}|null}
 */
export function indiaMissionOf(name, noradId) {
  const normalized = normalizeName(name);
  for (const [prefix, family] of NAME_FAMILY_PREFIXES) {
    if (normalized.startsWith(prefix)) return { family, matchedBy: 'name' };
  }

  const id = Number(noradId);
  const override = Number.isFinite(id) ? NORAD_OVERRIDES.get(id) : undefined;
  if (override) return { family: override, matchedBy: 'norad' };

  return null;
}

/**
 * Whether a satellite belongs to the Indian fleet.
 * @param {string|null|undefined} name Catalog name.
 * @param {number|string|null|undefined} [noradId] NORAD number.
 * @returns {boolean}
 */
export function isIndianSatellite(name, noradId) {
  return indiaMissionOf(name, noradId) !== null;
}

/**
 * Mission-family label for the tracked card ("NAVIC", "EO"), or null when the
 * satellite is not Indian.
 * @param {string|null|undefined} name Catalog name.
 * @param {number|string|null|undefined} [noradId] NORAD number.
 * @returns {string|null}
 */
export function indiaMissionLabel(name, noradId) {
  const family = indiaMissionOf(name, noradId)?.family;
  return family ? INDIA_MISSION_FAMILIES[family]?.label ?? null : null;
}

/**
 * Tally an iterable of catalog names into family → count, plus a total.
 * Used by the India section summary.
 * @param {Iterable<{name?: string, noradId?: number}|string>} entries
 * @returns {{total: number, families: Record<string, number>}}
 */
export function tallyIndiaFleet(entries) {
  const families = Object.create(null);
  let total = 0;
  for (const entry of entries || []) {
    const descriptor = entry && typeof entry === 'object' ? entry : { name: entry };
    const mission = indiaMissionOf(descriptor.name, descriptor.noradId);
    if (!mission) continue;
    total += 1;
    families[mission.family] = (families[mission.family] || 0) + 1;
  }
  return { total, families };
}
