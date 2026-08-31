// Local HUD summary composition.
//
// /api/openai/hud-summary 503'd without a metered OpenAI key. The model's job
// on this endpoint is narrow — pick the clearest of the labels the client
// already sent and say it in five words, explicitly forbidden from inferring
// from coordinates or inventing a place. That is a SELECTION from the input,
// not generation, so it can be done without the API.
//
// Run with: npm test   (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeLocalHudSummary } from '../../vite.config.js';

const wordCount = (text) => (text ? text.split(' ').length : 0);

test('the summary is at most five words, always', () => {
  const long = composeLocalHudSummary({
    placeLabels: ['Kuala Lumpur Federal Territory Malaysia Extra Words Here'],
    streetLabels: ['Jalan Ampang'],
    enabledLayerLabels: ['Live Flights'],
  });
  assert.ok(wordCount(long) <= 5, `got ${wordCount(long)} words: ${long}`);
});

test('the clearest place wins, and the street locates it', () => {
  // The basemap returns both "SF" and "San Francisco"; the longer label is the
  // one that actually locates the view.
  assert.equal(
    composeLocalHudSummary({ placeLabels: ['SF', 'San Francisco'], streetLabels: ['Market Street'] }),
    'San Francisco Market Street',
  );
  assert.equal(
    composeLocalHudSummary({ placeLabels: ['Austin'], streetLabels: ['Congress Avenue'], enabledLayerLabels: ['Satellites'] }),
    'Austin Congress Avenue Satellites',
  );
});

test('a nearby place stands in when the basemap named nothing', () => {
  assert.equal(
    composeLocalHudSummary({ nearbyPlaceLabels: ['Texas State Capitol'], enabledLayerLabels: ['Satellites'] }),
    'Texas State Capitol Satellites',
  );
});

test('a phrase is taken whole or not at all', () => {
  // "Live Flights" clipped to "Live" reads as a broken word, not a shorter one.
  const summary = composeLocalHudSummary({
    placeLabels: ['San Francisco'],
    streetLabels: ['Market Street'],
    enabledLayerLabels: ['Live Flights'],
  });
  assert.equal(summary, 'San Francisco Market Street');
  assert.equal(summary.endsWith('Live'), false);

  // With room, the whole layer name lands.
  assert.equal(
    composeLocalHudSummary({ placeLabels: ['Bengaluru'], enabledLayerLabels: ['India Space Assets'] }),
    'Bengaluru India Space Assets',
  );
});

test('nothing to say produces an empty string, not an invented place', () => {
  // The endpoint answers 422 on empty, and the HUD keeps its own local line.
  // Inventing a place here would be the one thing the instructions forbid.
  assert.equal(composeLocalHudSummary({}), '');
  assert.equal(composeLocalHudSummary(), '');
  assert.equal(composeLocalHudSummary({ placeLabels: [], streetLabels: [] }), '');
  assert.equal(composeLocalHudSummary({ placeLabels: ['   ', ''] }), '');
});

test('punctuation and junk are stripped, as the HUD renders raw text', () => {
  assert.equal(
    composeLocalHudSummary({ placeLabels: ['Washington, D.C.!'] }),
    'Washington D C',
  );
  // Non-array and non-string inputs must not throw.
  assert.equal(composeLocalHudSummary({ placeLabels: 'not-an-array' }), '');
  assert.equal(composeLocalHudSummary({ placeLabels: [null, undefined, 42] }), '42');
});
