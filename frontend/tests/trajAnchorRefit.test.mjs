import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRefitPayload,
  buildRefitPolyline,
  framesInRange,
  keepPinsForRange,
  normalizeRefitRange,
  refitSetupProblem,
  toggleFrame,
} from '../src/utils/trajAnchorRefit.js';

test('normalizeRefitRange sorts the ends and waits for both', () => {
  assert.equal(normalizeRefitRange(120, null), null);
  assert.deepEqual(normalizeRefitRange(150, 100), { startFrame: 100, endFrame: 150 });
});

test('toggleFrame keeps a sorted unique list', () => {
  let frames = toggleFrame([], 30);
  frames = toggleFrame(frames, 10);
  frames = toggleFrame(frames, 20);
  assert.deepEqual(frames, [10, 20, 30]);
  assert.deepEqual(toggleFrame(frames, 20), [10, 30]);
});

test('refitSetupProblem only needs a long enough range', () => {
  assert.match(refitSetupProblem(null), /起點/);
  assert.match(refitSetupProblem({ startFrame: 100, endFrame: 102 }), /至少/);
  assert.equal(refitSetupProblem({ startFrame: 100, endFrame: 103 }), null);
  assert.equal(refitSetupProblem({ startFrame: 100, endFrame: 160 }), null);
});

test('buildRefitPayload drops exclusions outside the range', () => {
  const payload = buildRefitPayload({
    range: { startFrame: 100, endFrame: 160 },
    excludedFrames: [105, 170],
    source: 'corrected',
    mode: 'preview',
  });
  assert.deepEqual(payload, {
    start_frame: 100,
    end_frame: 160,
    excluded_frames: [105],
    pin_start: null,
    pin_end: null,
    source: 'corrected',
    mode: 'preview',
  });
  assert.deepEqual(framesInRange([1, 2], null), []);
});

test('buildRefitPolyline draws the fitted flight as one line in frame order', () => {
  const points = [
    { frame: 11, x: 0, y: 0, z: 1, segment_index: 0 },
    { frame: 10, x: 0, y: 0, z: 0, segment_index: 0 },
    { frame: 12, x: 0, y: 0, z: Number.NaN, segment_index: 0 },
    { frame: 13, x: 0, y: 0, z: 2, segment_index: 0 },
  ];
  assert.deepEqual(buildRefitPolyline(points).map(line => line.map(p => p.frame)), [[10, 11, 13]]);
  assert.deepEqual(buildRefitPolyline([points[0]]), []);
});

test('buildRefitPayload sends only known pin sources', () => {
  const payload = buildRefitPayload({
    range: { startFrame: 100, endFrame: 160 },
    excludedFrames: [],
    pinStart: 'pairwise',
    pinEnd: 'bogus',
    interiorPins: {100: 'traj', 115: 'pairwise', 130: 'traj', 140: 'bogus'},
    source: 'original',
    mode: 'apply',
  });
  assert.equal(payload.pin_start, 'pairwise');
  assert.equal(payload.pin_end, null);
  assert.deepEqual(payload.interior_pins, [{frame: 115, source: 'pairwise'}, {frame: 130, source: 'traj'}]);
});

test('keepPinsForRange drops a pin when its end moves to another frame', () => {
  const previous = { startFrame: 100, endFrame: 160, pinStart: 'pairwise', pinEnd: 'traj' };
  assert.deepEqual(keepPinsForRange(previous, { startFrame: 100, endFrame: 170 }), { pinStart: 'pairwise', pinEnd: null });
  assert.deepEqual(keepPinsForRange(previous, { startFrame: 101, endFrame: 160 }), { pinStart: null, pinEnd: 'traj' });
  // Swapping the clicks keeps the same normalised range.
  assert.deepEqual(keepPinsForRange(previous, { startFrame: 160, endFrame: 100 }), { pinStart: 'pairwise', pinEnd: 'traj' });
  assert.deepEqual(keepPinsForRange(previous, { startFrame: null, endFrame: 160 }), { pinStart: null, pinEnd: null });
});
