const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const { mapPool } = require('../src/pool');

test('mapPool returns results in input order, not completion order', async () => {
  const finished = [];
  const results = await mapPool([30, 1, 10], 3, async (ms, index) => {
    await sleep(ms);
    finished.push(index);
    return `item ${index}`;
  });

  assert.deepEqual(results, ['item 0', 'item 1', 'item 2']);
  assert.deepEqual(finished, [1, 2, 0]);
});

test('mapPool never runs more than the limit at once', async () => {
  for (const limit of [1, 2, 4]) {
    let running = 0;
    let peak = 0;
    await mapPool([...Array(9).keys()], limit, async () => {
      running += 1;
      peak = Math.max(peak, running);
      await sleep(2);
      running -= 1;
    });
    assert.equal(peak, limit);
  }
});

test('mapPool treats a nonsense limit as one at a time', async () => {
  for (const limit of [0, -3, Number.NaN]) {
    let running = 0;
    let peak = 0;
    const results = await mapPool(['a', 'b', 'c'], limit, async (item) => {
      running += 1;
      peak = Math.max(peak, running);
      await sleep(1);
      running -= 1;
      return item;
    });
    assert.equal(peak, 1);
    assert.deepEqual(results, ['a', 'b', 'c']);
  }
});

test('mapPool starts nothing new once told to stop and leaves the rest undefined', async () => {
  let stop = false;
  const started = [];
  const results = await mapPool(
    [0, 1, 2, 3, 4],
    2,
    async (item) => {
      started.push(item);
      await sleep(item === 0 ? 1 : 10);
      if (item === 0) stop = true;
      return item * 10;
    },
    () => stop,
  );

  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(results, [0, 10, undefined, undefined, undefined]);
});

test('mapPool rejects with the first worker error and starts nothing after it', async () => {
  const started = [];
  await assert.rejects(
    mapPool([0, 1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item);
      await sleep(item === 0 ? 1 : 5);
      if (item === 0) throw new Error('boom');
    }),
    /boom/,
  );
  await sleep(20);
  assert.deepEqual(started, [0, 1]);
});

test('mapPool resolves to an empty list for no items', async () => {
  assert.deepEqual(await mapPool([], 3, async () => 1), []);
});
