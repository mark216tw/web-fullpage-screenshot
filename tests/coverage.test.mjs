import { test } from 'node:test';
import assert from 'node:assert/strict';
import { covers, frameRows, sameGeometry, scrollPositions, snapBottom } from '../src/background/coverage.js';

test('single viewport, overlapping tail and fractional DPR cover all output rows', () => {
  assert.deepEqual(scrollPositions(720, 720), [0]);
  const page = 2490;
  const viewport = 720;
  const positions = scrollPositions(page, viewport);
  assert.equal(positions.at(-1), page - viewport + 1);
  // Chrome may quantize the actual scroll position to device pixels.
  const dpr = 1.25;
  const scale = 0.83;
  const spans = positions.map(y => frameRows(Math.round(Math.min(y, page - viewport) * dpr) / dpr, 900, dpr, scale));
  assert.equal(covers(spans, Math.round(page * scale)), true);
});

test('uses the real viewport bitmap height when CSS metrics round down', () => {
  assert.deepEqual(frameRows(3543.2, 823, 1.25, 1.25), [4429, 5252]);
});

test('rejects gaps at the start, between frames, or at the bottom (including stalled scroll)', () => {
  assert.equal(covers([[1, 100]], 100), false);
  assert.equal(covers([[0, 50], [51, 100]], 100), false);
  assert.equal(covers([[0, 50], [0, 50]], 100), false);
  assert.equal(covers([[0, 50], [40, 99]], 100), false);
  assert.equal(covers([[40, 110], [0, 50]], 100), true);
});

test('tolerates a rounding shortfall at the bottom but not a real gap', () => {
  assert.equal(snapBottom(9406, 9407, 1.5), 9407);
  assert.equal(snapBottom(9400, 9407, 1.5), 9400);
});

test('frames inside a scroll container overlap by the trimmed edges', () => {
  const positions = scrollPositions(3000, 800, 600, 16);
  assert.deepEqual(positions.slice(0, 3), [0, 584, 1168]);
  assert.equal(positions.at(-1), 2201);
});

test('detects changed page height, viewport, scrollbars or DPR', () => {
  const initial = { viewportW: 900, viewportH: 700, clientW: 885, clientH: 700, pageH: 2300, pixelRatio: 1.25 };
  assert.equal(sameGeometry(initial, { ...initial }), true);
  for (const key of Object.keys(initial)) {
    assert.equal(sameGeometry(initial, { ...initial, [key]: initial[key] - 1 }), false, key);
  }
});
