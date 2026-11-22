/** Bounded ordered work. Failure cancels admission and drains every started task. */
export async function mapOfflineWork(items, concurrency, build, signal) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 13)
    throw new Error('Invalid offline work concurrency');
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const results = new Array(items.length);
  let next = 0, failure;
  const worker = async () => {
    try {
      for (; ;) {
        combined.throwIfAborted();
        const index = next++;
        if (index >= items.length) return;
        results[index] = await build(items[index], index, combined);
      }
    } catch (error) {
      failure ??= error;
      controller.abort(error);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failure) throw failure;
  combined.throwIfAborted();
  return results;
}

/**
 * FIFO admission for one shared resource (for example source-file reads),
 * independent of compute and memory admission. run(work, signal) waits for a
 * slot, runs work and always releases the slot; a waiter whose signal aborts
 * leaves the queue without taking one.
 */
export function createOfflineGate(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Invalid offline gate limit");
  let active = 0;
  const waiting = [];
  const release = () => {
    active--;
    const next = waiting.shift();
    if (next) next();
  };
  return {
    async run(work, signal) {
      signal?.throwIfAborted();
      if (active >= limit) {
        await new Promise((resolve, reject) => {
          const admit = () => {
            signal?.removeEventListener("abort", cancel);
            resolve();
          };
          const cancel = () => {
            const index = waiting.indexOf(admit);
            if (index >= 0) waiting.splice(index, 1);
            reject(signal.reason);
          };
          waiting.push(admit);
          signal?.addEventListener("abort", cancel, { once: true });
        });
      }
      active++;
      try {
        return await work();
      } finally {
        release();
      }
    }
  };
}

/**
 * Threads for one task of a pool sharing `cores` logical processors: the
 * cores divided by the tasks running when it starts, rounded up. Many small
 * tasks get one or two threads each; a long tail of a few large tasks gets
 * most of the machine. Execution only, never part of an action identity.
 */
export function sharedTaskThreads(cores, activeTasks) {
  if (!Number.isInteger(cores) || cores < 1 || !Number.isInteger(activeTasks) || activeTasks < 1)
    throw new Error("Invalid shared thread request");
  return Math.max(1, Math.ceil(cores / activeTasks));
}
