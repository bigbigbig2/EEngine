import { open, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { hashFile } from "./asset-compiler-store.mjs";
import { mapOfflineWork } from "./offline-work.mjs";

const READ_BYTES = 4 * 1024 ** 2;
const COMMIT_BYTES = 64 * 1024 ** 2;
const COMMIT_FILES = 8;
const SOURCE_HANDLES = 16;

/** Local publication I/O, independent of cook workers. Two prepared shards,
 * one sequential writer, and at most two bounded durability cohorts. No
 * published locator can refer to a file until its sync/rename has completed.
 * This is local integration, not a port of NVIDIA's cache format. */
export class OfflinePackageIO {
  #sources = new Map();
  #scratch = Buffer.allocUnsafe(READ_BYTES);
  constructor(signal) {
    this.signal = signal;
    this.metrics = {
      sourceOpens: 0,
      sourceReadCalls: 0,
      sourceReadBytes: 0,
      blobs: 0,
      writeCalls: 0,
      writtenBytes: 0,
      syncCalls: 0,
      commitCohorts: 0,
      readMs: 0,
      hashMs: 0,
      writeMs: 0,
      syncMs: 0,
      renameMs: 0,
      peakPreparedBytes: 0,
      peakUncommittedBytes: 0
    };
  }
  async #source(path) {
    let file = this.#sources.get(path);
    if (file) this.#sources.delete(path);
    else {
      if (this.#sources.size === SOURCE_HANDLES) {
        const [oldPath, oldFile] = this.#sources.entries().next().value;
        await oldFile.close();
        this.#sources.delete(oldPath);
      }
      file = await open(path, "r");
      this.metrics.sourceOpens++;
    }
    this.#sources.set(path, file);
    return file;
  }
  async #read(file, target, offset, bytes, position) {
    let used = 0;
    while (used < bytes) {
      this.signal?.throwIfAborted();
      const started = performance.now();
      const result = await file.read(
        target,
        offset + used,
        Math.min(READ_BYTES, bytes - used),
        position + used
      );
      this.metrics.readMs += performance.now() - started;
      this.metrics.sourceReadCalls++;
      this.metrics.sourceReadBytes += result.bytesRead;
      if (!result.bytesRead) throw new Error("Short package source read");
      used += result.bytesRead;
    }
  }
  async prepare(batch, store) {
    this.signal?.throwIfAborted();
    const bytes = batch.reduce((sum, blob) => sum + blob.bytes, 0);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > COMMIT_BYTES)
      throw new RangeError("Package staging exceeds 64 MiB shard capacity");
    const buffer = Buffer.allocUnsafe(bytes),
      extents = [];
    let destination = 0;
    for (const blob of batch) {
      const source = await store.blobSource(blob.id, blob.bytes);
      const position = Number(source.offset);
      if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(position + blob.bytes))
        throw new RangeError("Package source offset exceeds safe IO domain");
      extents.push({ path: source.path, position, bytes: blob.bytes, destination });
      destination += blob.bytes;
    }
    // Physical read order is independent of deployment order. Adjacent G/Q
    // extents can be read once even when their destinations were reordered.
    extents.sort((a, b) => a.path.localeCompare(b.path) || a.position - b.position);
    for (let first = 0; first < extents.length; ) {
      const initial = extents[first];
      let end = first + 1,
        length = initial.bytes,
        contiguousDestination = true;
      while (end < extents.length) {
        const next = extents[end],
          previous = extents[end - 1];
        if (
          next.path !== initial.path ||
          next.position !== initial.position + length ||
          length + next.bytes > READ_BYTES
        )
          break;
        contiguousDestination &&= next.destination === previous.destination + previous.bytes;
        length += next.bytes;
        end++;
      }
      const file = await this.#source(initial.path);
      if (contiguousDestination)
        await this.#read(file, buffer, initial.destination, length, initial.position);
      else {
        await this.#read(file, this.#scratch, 0, length, initial.position);
        let at = 0;
        for (let index = first; index < end; index++) {
          const extent = extents[index];
          this.#scratch.copy(buffer, extent.destination, at, at + extent.bytes);
          at += extent.bytes;
        }
      }
      first = end;
    }
    const started = performance.now(),
      digest = createHash("sha256");
    let offset = 0;
    for (const blob of batch) {
      this.signal?.throwIfAborted();
      const data = buffer.subarray(offset, offset + blob.bytes);
      if (createHash("sha256").update(data).digest("hex") !== blob.id)
        throw new Error("CAS changed during package copy");
      digest.update(data);
      offset += blob.bytes;
      this.metrics.blobs++;
    }
    this.metrics.hashMs += performance.now() - started;
    return { buffer, id: digest.digest("hex") };
  }
  /** prepare is serialized (shared read scratch/handle LRU); it runs one shard
   * ahead of the writer. Durability overlaps later writes, with byte/file
   * backpressure rather than retaining all shards or all open output files. */
  async write(jobs, prepare, completed) {
    let next = 0,
      preparedBytes = 0,
      uncommittedBytes = 0;
    let tail = Promise.resolve(),
      pending = [],
      pendingBytes = 0,
      committing;
    const controller = new AbortController();
    const fail = (error) => {
      controller.abort(error);
      return { error };
    };
    const check = () => {
      controller.signal.throwIfAborted();
      this.signal?.throwIfAborted();
    };
    const schedule = () => {
      const job = jobs[next++];
      const task = tail
        .then(async () => {
          check();
          const value = await prepare(job);
          preparedBytes += value.buffer.length;
          this.metrics.peakPreparedBytes = Math.max(this.metrics.peakPreparedBytes, preparedBytes);
          return { job, ...value };
        })
        .catch(fail);
      tail = task.then(() => {});
      return task;
    };
    const queue = [];
    const commit = async (cohort) => {
      this.metrics.commitCohorts++;
      let failure;
      try {
        await mapOfflineWork(cohort, 2, async (item) => {
          check();
          const started = performance.now();
          await item.file.sync();
          this.metrics.syncMs += performance.now() - started;
          this.metrics.syncCalls++;
          await item.file.close();
          item.closed = true;
          check();
          const renamed = performance.now();
          await publishImmutable(item.pending, item.target, item.id);
          this.metrics.renameMs += performance.now() - renamed;
          uncommittedBytes -= item.bytes;
          await completed?.(item.job, item.id, item.bytes);
        });
      } catch (error) {
        failure = error;
        controller.abort(error);
      }
      // mapOfflineWork stops admission on failure: unstarted siblings still
      // own handles and must also be closed before retry may acquire the lock.
      const cleanup = await Promise.allSettled(
        cohort.map(async (item) => {
          if (!item.closed) await item.file.close();
          await rm(item.pending, { force: true });
        })
      );
      const cleanupFailure = cleanup.find((result) => result.status === "rejected");
      if (cleanupFailure)
        throw new AggregateError(
          [...(failure ? [failure] : []), cleanupFailure.reason],
          "Package commit cleanup failed"
        );
      if (failure) throw failure;
    };
    const seal = async () => {
      if (committing) {
        const result = await committing;
        if (result?.error) throw result.error;
      }
      check();
      const cohort = pending;
      pending = [];
      pendingBytes = 0;
      committing = commit(cohort).catch(fail);
    };
    try {
      while (next < Math.min(2, jobs.length)) queue.push(schedule());
      while (queue.length) {
        const item = await queue.shift();
        if (item.error) throw item.error;
        check();
        if (pending.length && pendingBytes + item.buffer.length > COMMIT_BYTES) await seal();
        const path = item.job.target(item.id);
        const temporary = join(item.job.directory, `${randomUUID()}.partial`);
        const file = await open(temporary, "wx");
        const record = {
          job: item.job,
          pending: temporary,
          target: path,
          file,
          id: item.id,
          bytes: item.buffer.length
        };
        pending.push(record);
        pendingBytes += record.bytes;
        uncommittedBytes += record.bytes;
        this.metrics.peakUncommittedBytes = Math.max(this.metrics.peakUncommittedBytes, uncommittedBytes);
        const started = performance.now();
        let used = 0;
        while (used < item.buffer.length) {
          check();
          const { bytesWritten } = await file.write(item.buffer, used, item.buffer.length - used);
          if (!bytesWritten) throw new Error("Short package write");
          used += bytesWritten;
          this.metrics.writeCalls++;
          this.metrics.writtenBytes += bytesWritten;
        }
        this.metrics.writeMs += performance.now() - started;
        preparedBytes -= item.buffer.length;
        // Release staged bytes before admission of the next shard.
        item.buffer = undefined;
        if (next < jobs.length) queue.push(schedule());
        if (pendingBytes >= COMMIT_BYTES || pending.length >= COMMIT_FILES) await seal();
      }
      if (pending.length) await seal();
      if (committing) {
        const result = await committing;
        if (result?.error) throw result.error;
      }
      check();
    } catch (error) {
      controller.abort(error);
      await Promise.all(queue);
      await committing;
      // Started output work is drained before the release lock is released.
      const cleanup = await Promise.allSettled(
        pending.map(async (item) => {
          await item.file.close();
          await rm(item.pending, { force: true });
        })
      );
      const cleanupFailure = cleanup.find((result) => result.status === "rejected");
      if (cleanupFailure)
        throw new AggregateError([error, cleanupFailure.reason], "Package write and cleanup failed");
      throw error;
    }
  }
  async close() {
    const results = await Promise.allSettled([...this.#sources.values()].map((file) => file.close()));
    this.#sources.clear();
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }
}

export async function publishImmutable(pending, target, hash) {
  try {
    if ((await hashFile(target)) !== hash) throw new Error("Immutable package conflict");
    await rm(pending);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await rename(pending, target);
  }
}
