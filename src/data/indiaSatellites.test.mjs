// Indian (ISRO) fleet identification.
//
// This module's whole value is that it must not produce FALSE POSITIVES: the
// catalog has ~11,000 objects in it, and mislabelling somebody else's
// satellite as Indian is a confident lie that nothing on screen would reveal.
// So the collision cases below matter more than the happy path — they are the
// reason identification is by mission-name prefix rather than by NORAD id.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INDIA_FAMILY_ORDER,
  INDIA_MISSION_FAMILIES,
  indiaMissionLabel,
  indiaMissionOf,
  isIndianSatellite,
  tallyIndiaFleet,
} from './indiaSatellites.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('each mission series resolves to its family', () => {
  const expected = [
    ['IRNSS-1C', 'navic'],
    ['NVS-01', 'navic'],
    ['INSAT-3DR', 'comms'],
    ['GSAT-30', 'comms'],
    ['CMS-01', 'comms'],
    ['CARTOSAT-2F', 'eo'],
    ['RESOURCESAT-2A', 'eo'],
    ['OCEANSAT-3', 'eo'],
    ['RISAT-2BR1', 'eo'],
    ['SCATSAT-1', 'eo'],
    ['EOS-04', 'eo'],
    ['ASTROSAT', 'science'],
    ['CHANDRAYAAN-3', 'science'],
    ['ADITYA-L1', 'science'],
    ['XPOSAT', 'science'],
  ];
  for (const [name, family] of expected) {
    assert.equal(indiaMissionOf(name)?.family, family, `${name} should classify as ${family}`);
  }
});

test('a satellite launched after this file was written still classifies', () => {
  // The point of matching on the mission series rather than a fixed id list:
  // a name that did not exist when this was written resolves anyway.
  assert.equal(indiaMissionOf('GSAT-33')?.family, 'comms');
  assert.equal(indiaMissionOf('CARTOSAT-4')?.family, 'eo');
  assert.equal(indiaMissionOf('NVS-05')?.family, 'navic');
});

test('foreign satellites are never claimed as Indian', () => {
  // Every one of these shares a token or a shape with an Indian series and is
  // the kind of near-miss a loose matcher would swallow.
  const foreign = [
    'ISS (ZARYA)',
    'STARLINK-1234',
    'GPS BIIR-2  (PRN 13)',
    'INTELSAT 901',
    'SES-17',
    'COSMOS 2251',
    'LANDSAT 9',
    'SENTINEL-2B',
    'GOES 18',
    'ONEWEB-0012',
    'IRIDIUM 33',
    // The specific collision the EOS-0/EOS-1 anchoring exists for: an
    // unanchored "EOS" prefix would take this one.
    'EOS-SAR',
    // Leading tokens that merely start the same way as an Indian series.
    'GSATCOM-1',
    'INSATELLITE ONE',
  ];
  for (const name of foreign) {
    assert.equal(isIndianSatellite(name), false, `${name} must not be claimed as Indian`);
  }
});

test('missing, empty and malformed names are not Indian', () => {
  for (const name of [undefined, null, '', '   ', 0, {}, []]) {
    assert.equal(isIndianSatellite(name), false);
  }
  assert.equal(indiaMissionOf(undefined), null);
});

test('matching ignores surrounding whitespace and case, as catalog names carry both', () => {
  assert.equal(indiaMissionOf('  gsat-30  ')?.family, 'comms');
  assert.equal(indiaMissionOf('Cartosat-2F')?.family, 'eo');
});

test('the mission label is the family token shown on the tracked card', () => {
  assert.equal(indiaMissionLabel('IRNSS-1C'), 'NAVIC');
  assert.equal(indiaMissionLabel('GSAT-30'), 'COMMS');
  assert.equal(indiaMissionLabel('CARTOSAT-2F'), 'EO');
  assert.equal(indiaMissionLabel('ASTROSAT'), 'SCIENCE');
  assert.equal(indiaMissionLabel('STARLINK-1234'), null);
});

test('every family in the order list is defined, and vice versa', () => {
  assert.deepEqual([...INDIA_FAMILY_ORDER].sort(), Object.keys(INDIA_MISSION_FAMILIES).sort());
  for (const family of INDIA_FAMILY_ORDER) {
    assert.ok(INDIA_MISSION_FAMILIES[family].label, `${family} needs a label`);
    assert.ok(INDIA_MISSION_FAMILIES[family].blurb, `${family} needs a blurb`);
  }
});

test('a fleet tally counts only Indian satellites, split by family', () => {
  const catalog = [
    { name: 'GSAT-30' }, { name: 'INSAT-3DR' },
    { name: 'IRNSS-1C' },
    { name: 'CARTOSAT-2F' }, { name: 'EOS-04' }, { name: 'RISAT-2BR1' },
    { name: 'ASTROSAT' },
    { name: 'STARLINK-1234' }, { name: 'ISS (ZARYA)' }, { name: 'LANDSAT 9' },
  ];
  const tally = tallyIndiaFleet(catalog);
  assert.equal(tally.total, 7);
  // Spread before comparing: the counter is a null-prototype object (the same
  // convention tallySatelliteClasses uses, so a family name can never collide
  // with something off Object.prototype), which deepEqual will not match
  // against a plain literal.
  assert.deepEqual({ ...tally.families }, { comms: 2, navic: 1, eo: 3, science: 1 });

  for (const empty of [[], null, undefined]) {
    const result = tallyIndiaFleet(empty);
    assert.equal(result.total, 0);
    assert.deepEqual({ ...result.families }, {});
  }
});

test('the bundled ISRO facility set is well formed and lands inside India', () => {
  const file = path.join(REPO_ROOT, 'src/data/local_data/india_space/india_space_assets.geojsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim());
  assert.ok(lines.length >= 15, 'the facility set should not have been gutted');

  const names = new Set();
  for (const line of lines) {
    const feature = JSON.parse(line);
    assert.equal(feature.type, 'Feature');
    assert.equal(feature.geometry.type, 'Point');

    const [lon, lat] = feature.geometry.coordinates;
    // GeoJSON is [lon, lat]. Transposing it is the classic silent bug here —
    // every one of these would land in the ocean off Somalia and still render.
    assert.ok(lon > 68 && lon < 98, `${feature.properties.name}: longitude ${lon} is outside India`);
    assert.ok(lat > 6 && lat < 37, `${feature.properties.name}: latitude ${lat} is outside India`);

    assert.ok(feature.properties.name, 'every facility needs a label');
    assert.equal(feature.properties.operator, 'ISRO');
    assert.ok(['launch', 'centre', 'tracking'].includes(feature.properties.kind));
    assert.ok(feature.properties.role, `${feature.properties.name} needs a role line`);

    assert.equal(names.has(feature.properties.name), false, `duplicate facility: ${feature.properties.name}`);
    names.add(feature.properties.name);
  }

  // The pads are the one thing an operator flies the camera down to.
  assert.ok([...names].some((name) => name.includes('First Launch Pad')));
  assert.ok([...names].some((name) => name.includes('Second Launch Pad')));
});
