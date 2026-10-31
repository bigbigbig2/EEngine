/** Browser sink only; no diagnostic ownership or retained Capture data. */
export interface ExportFileSink {
  write(chunk: string): Promise<void>;
  close(): Promise<void>;
  abort(reason: unknown): Promise<void>;
}

export interface ExportWriteStats {
  bytes: number;
  chunks: number;
  produceMs: number;
  writeMs: number;
  closeMs: number;
}

/** Await each real write. On failure/disposal abort, never publish a partial success. */
export async function streamExport(
  chunks: Iterable<string>,
  sink: ExportFileSink,
  isDisposed: () => boolean,
  observeHeap: () => void
): Promise<ExportWriteStats> {
  const stats: ExportWriteStats = { bytes: 0, chunks: 0, produceMs: 0, writeMs: 0, closeMs: 0 };
  const encoder = new TextEncoder();
  let iterator: Iterator<string> | undefined;
  try {
    iterator = chunks[Symbol.iterator]();
    for (;;) {
      if (isDisposed()) {
        throw new Error("DevTools disposed during export");
      }
      const produceStart = performance.now();
      const next = iterator.next();
      if (next.done) {
        stats.produceMs += performance.now() - produceStart;
        break;
      }
      if (isDisposed()) {
        throw new Error("DevTools disposed during export");
      }
      stats.bytes += encoder.encode(next.value).byteLength;
      stats.chunks++;
      stats.produceMs += performance.now() - produceStart;
      const writeStart = performance.now();
      await sink.write(next.value);
      stats.writeMs += performance.now() - writeStart;
      observeHeap();
    }
    if (isDisposed()) {
      throw new Error("DevTools disposed during export");
    }
    const closeStart = performance.now();
    await sink.close();
    stats.closeMs = performance.now() - closeStart;
    observeHeap();
    return stats;
  } catch (error) {
    const failures: unknown[] = [error];
    try {
      iterator?.return?.();
    } catch (returnError) {
      failures.push(returnError);
    }
    try {
      await sink.abort(error);
    } catch (abortError) {
      failures.push(abortError);
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Export failed during cleanup");
    }
    throw error;
  }
}
