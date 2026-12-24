// What a visual diff counts. These pin the behaviour of the comparison
// library at the threshold the engine uses, so an upgrade that changes what
// gets flagged fails here instead of in someone's pull request.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');

const { compareToBaseline } = require('../src/qa');

const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];

/**
 * @param {number} width
 * @param {number} height
 * @param {number[]} colour
 */
function solid(width, height, colour) {
  const png = new PNG({ width, height });
  fill(png, 0, 0, width, height, colour);
  return png;
}

/**
 * @param {PNG} png
 * @param {number} left
 * @param {number} top
 * @param {number} width
 * @param {number} height
 * @param {number[]} colour
 */
function fill(png, left, top, width, height, [r, g, b]) {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      png.data.set([r, g, b, 255], (y * png.width + x) * 4);
    }
  }
  return png;
}

/**
 * A 100x100 pair that differs in one 10x10 block: 1% of the image.
 *
 * @param {number[]} background
 * @param {number[]} before
 * @param {number[]} after
 */
const block = (background, before, after) => ({
  baseline: fill(solid(100, 100, background), 10, 10, 10, 10, before),
  shot: fill(solid(100, 100, background), 10, 10, 10, 10, after),
});

test('identical screenshots have no mismatch', async () => {
  const { mismatch, diff } = await compareToBaseline({ baseline: solid(40, 30, WHITE), shot: solid(40, 30, WHITE) });
  assert.equal(mismatch, 0);
  assert.deepEqual([diff.width, diff.height], [40, 30]);
});

test('a changed region is reported as its share of the image and marked in the diff', async () => {
  const { mismatch, diff } = await compareToBaseline(block(WHITE, WHITE, BLACK));
  assert.equal(mismatch, 0.01);

  const pixel = (x, y) => [...diff.data.subarray((y * diff.width + x) * 4, (y * diff.width + x) * 4 + 3)];
  assert.deepEqual(pixel(15, 15), [255, 0, 0], 'changed pixels are drawn in red');
  assert.notDeepEqual(pixel(50, 50), [255, 0, 0]);
});

test('changes a reader would see are flagged', async () => {
  const cases = {
    'a light grey panel on white': block(WHITE, WHITE, [220, 220, 220]),
    'a visited link colour': block(WHITE, [0, 0, 238], [85, 26, 139]),
    'a lighter panel in a dark theme': block([30, 30, 30], [30, 30, 30], [60, 60, 60]),
  };
  for (const [name, images] of Object.entries(cases)) {
    assert.equal((await compareToBaseline(images)).mismatch, 0.01, name);
  }
});

test('rendering noise below the threshold is not flagged', async () => {
  const cases = {
    'an off-white a few levels from white': block(WHITE, WHITE, [245, 245, 245]),
    'a faint tint': block(WHITE, WHITE, [255, 255, 225]),
    'two near-identical dark greys': block([30, 30, 30], [30, 30, 30], [36, 36, 36]),
  };
  for (const [name, images] of Object.entries(cases)) {
    assert.equal((await compareToBaseline(images)).mismatch, 0, name);
  }
});

test('screenshots of different sizes are compared over the area they share', async () => {
  const baseline = solid(100, 100, WHITE);
  const shot = fill(solid(100, 140, WHITE), 0, 110, 100, 10, BLACK); // the page grew; the change is below the old fold
  const grown = await compareToBaseline({ baseline, shot });
  assert.deepEqual([grown.diff.width, grown.diff.height], [100, 100]);
  assert.equal(grown.mismatch, 0, 'a change outside the shared area is not seen');

  const inside = await compareToBaseline({ baseline, shot: fill(solid(100, 140, WHITE), 0, 50, 100, 10, BLACK) });
  assert.equal(inside.mismatch, 0.1);
});
