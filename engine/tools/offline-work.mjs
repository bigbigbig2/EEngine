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
