/**
 * A bounded worker pool for work that is mostly waiting on I/O.
 */

/**
 * Runs `worker` over `items`, at most `limit` at a time, and resolves to the
 * results in the order of `items` whatever order they finished in.
 *
 * Once `shouldStop` returns true no further item is started; items that never
 * ran are left as `undefined`. A worker may also return `undefined` to say it
 * has nothing to report. If a worker throws, the returned promise rejects with
 * that error and no further item is started.
 *
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R | undefined>} worker
 * @param {() => boolean} [shouldStop]
 * @returns {Promise<(R | undefined)[]>}
 */
async function mapPool(items, limit, worker, shouldStop = () => false) {
  /** @type {(R | undefined)[]} */
  const results = new Array(items.length).fill(undefined);
  let next = 0;
  let failed = false;

  const drain = async () => {
    while (next < items.length && !failed && !shouldStop()) {
      const index = next;
      next += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  const lanes = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: lanes }, drain));
  return results;
}

module.exports = { mapPool };
