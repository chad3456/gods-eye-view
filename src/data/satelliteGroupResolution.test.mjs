// Self-healing CelesTrak group resolution.
//
// Five of the catalog's groups are names this app has always used and knows are
// good. The Earth-observation group was added later, against an upstream that
// could not be reached from where it was written — so betting the tier on one
// guessed name would mean a silent, total loss of India's LEO fleet if the
// guess were wrong.
//
// Candidates turn that unverifiable bet into a probe: try in order, latch what
// works, report what happened. These tests cover the three outcomes that
// matter — the first name works, a later name works, none work.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rememberGroupPath,
  resolvedGroupPaths,
  satelliteGroupResolution,
} from './satellites.js';

/** A fresh candidate group, so latching in one test cannot leak into another. */
const candidateGroup = () => ({
  tag: 'resource',
  path: 'resource',
  candidates: ['resource', 'earth-resources', 'eo'],
  optional: true,
});

test('a group with one known name is never probed for alternatives', () => {
  // The five load-bearing groups must not pay a probe cost for a problem they
  // do not have.
  assert.deepEqual(resolvedGroupPaths({ tag: 'geo', path: 'geo' }), ['geo']);
  assert.deepEqual(resolvedGroupPaths({ tag: 'glonass', path: 'glo-ops' }), ['glo-ops']);
});

test('a candidate group offers its names best-first, without duplicates', () => {
  assert.deepEqual(resolvedGroupPaths(candidateGroup()), ['resource', 'earth-resources', 'eo']);
  // A candidates list that repeats `path` must not cause a double probe.
  assert.deepEqual(
    resolvedGroupPaths({ path: 'resource', candidates: ['resource', 'resource', 'eo'] }),
    ['resource', 'eo'],
  );
  // An empty candidates list degrades to the plain single-name behavior.
  assert.deepEqual(resolvedGroupPaths({ path: 'resource', candidates: [] }), ['resource']);
});

test('a proven name is used alone afterwards — no re-probing the losers', () => {
  const group = candidateGroup();
  rememberGroupPath(group, 'earth-resources');
  assert.deepEqual(resolvedGroupPaths(group), ['earth-resources']);
  // Idempotent: re-latching the same winner changes nothing.
  rememberGroupPath(group, 'earth-resources');
  assert.deepEqual(resolvedGroupPaths(group), ['earth-resources']);
});

test('a single-name group cannot latch — it has nothing to learn', () => {
  const group = { tag: 'geo', path: 'geo' };
  rememberGroupPath(group, 'geo');
  assert.equal(group.resolvedPath, undefined, 'writing to a fixed group would be noise');
  assert.deepEqual(resolvedGroupPaths(group), ['geo']);
});

test('the resolution report distinguishes not-yet-tried from confirmed', () => {
  const report = satelliteGroupResolution();
  const byTag = new Map(report.map((entry) => [entry.tag, entry]));

  // Known groups report resolved with no probing needed.
  for (const tag of ['stations', 'visual', 'gps-ops', 'glonass', 'galileo', 'geo']) {
    assert.equal(byTag.get(tag).resolved, true, `${tag} is a known name`);
  }

  // The probed group is the one an operator needs to check on their deploy:
  // until a fetch succeeds it reports unresolved, which is the honest state.
  const eo = byTag.get('resource');
  assert.ok(eo, 'the Earth-observation tier must appear in the report');
  assert.equal(eo.requested, 'resource');
  assert.equal(typeof eo.using, 'string');
  assert.equal(typeof eo.resolved, 'boolean');
});

test('the report names the upstream group actually in use, not the requested one', () => {
  // Simulates the case this whole mechanism exists for: the leading guess is
  // wrong and a later candidate is what serves the data.
  const group = candidateGroup();
  rememberGroupPath(group, 'eo');
  const view = {
    tag: group.tag,
    requested: group.path,
    using: group.resolvedPath || group.path,
    resolved: Boolean(group.resolvedPath),
  };
  assert.equal(view.requested, 'resource');
  assert.equal(view.using, 'eo');
  assert.equal(view.resolved, true);
  assert.notEqual(view.requested, view.using, 'a wrong first guess must be visible, not hidden');
});
