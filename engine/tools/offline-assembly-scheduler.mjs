import os from "node:os";

/**
 * Free memory left to the system and other programs after admission. Fixed, not a
 * share of total memory: freemem() already excludes what other processes use, so a
 * share of the total counted it twice and grew with the machine (18 % of 16 GiB asked
 * for 2.9 GiB free before any job, so a 256 MiB small-model worker was refused on a
 * desktop with 1.2 GiB free).
 */
export const OFFLINE_SYSTEM_RESERVE_BYTES = 512 * 1024 ** 2;

/** Total commit allowance, sampled before the job owns Native allocations. */
export function offlineMemoryBudget(requested, memory = os, systemReserveBytes = OFFLINE_SYSTEM_RESERVE_BYTES) {
  if (!Number.isSafeInteger(systemReserveBytes) || systemReserveBytes < 0) throw new Error("Invalid assembly system memory reserve");
  return Math.max(0, Math.min(requested, Math.floor(memory.freemem() - systemReserveBytes)));
}

/** Ordered results; compute credits may return before bounded output settlement. */
export async function scheduleOfflineAssembly(items, options, build) {
  const { concurrency, memoryBudget, signal, weight, onWait } = options;
  const outputBudget = options.outputBudget ?? Number.MAX_SAFE_INTEGER;
  const outputTasks = options.outputTasks ?? concurrency;
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 13 ||
    !Number.isSafeInteger(memoryBudget) ||
    memoryBudget < 1 ||
    !Number.isSafeInteger(outputBudget) ||
    outputBudget < 1 ||
    !Number.isInteger(outputTasks) ||
    outputTasks < concurrency
  )
    throw new Error("Invalid assembly concurrency/memory budget");
  const memory = options.memory ?? os;
  const reserve = options.systemReserveBytes ?? OFFLINE_SYSTEM_RESERVE_BYTES;
  const commitBudget = offlineMemoryBudget(memoryBudget, memory, reserve);
  const queue = items.map((item, index) => ({
    item,
    index,
    bytes: weight(item),
    outputBytes: options.outputWeight?.(item) ?? 0
  }));
  if (
    queue.some(
      (job) =>
        !Number.isSafeInteger(job.bytes) ||
        job.bytes < 1 ||
        job.bytes > memoryBudget ||
        !Number.isSafeInteger(job.outputBytes) ||
        job.outputBytes < 0 ||
        job.outputBytes > outputBudget
    )
  )
    throw new Error("Assembly job exceeds the declared commit budget");
  queue.sort(
    (a, b) => (options.order?.(b.item) ?? b.bytes) - (options.order?.(a.item) ?? a.bytes) || a.index - b.index
  );
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const results = new Array(items.length),
    active = new Set();
  let reserved = 0,
    outputReserved = 0,
    computing = 0,
    failure,
    idleSince,
    wake;
  const changed = () => {
    wake?.();
    wake = undefined;
  };
  combined.addEventListener("abort", changed);
  try {
    while (queue.length || active.size) {
      if (combined.aborted) {
        await Promise.allSettled(active);
        throw failure ?? combined.reason;
      }
      const notification = new Promise((resolve) => {
        wake = resolve;
      });
      let admitted = false;
      while (
        computing < concurrency &&
        active.size < outputTasks &&
        queue.length &&
        memory.freemem() >= reserve
      ) {
        // Real-time free already includes active resident pages. Charge complete
        // reservations against the initial total allowance, never against it twice.
        const index = queue.findIndex(
          (job) => reserved + job.bytes <= commitBudget && outputReserved + job.outputBytes <= outputBudget
        );
        if (index < 0) break;
        const job = queue.splice(index, 1)[0];
        reserved += job.bytes;
        outputReserved += job.outputBytes;
        computing++;
        admitted = true;
        let promise,
          released = false;
        const releaseCompute = () => {
          if (released) return;
          released = true;
          reserved -= job.bytes;
          computing--;
          changed();
        };
        promise = Promise.resolve()
          .then(() => build(job.item, job.index, combined, job.bytes, releaseCompute))
          .then((result) => {
            results[job.index] = result;
          })
          .catch((error) => {
            failure ??= error;
            controller.abort(error);
          })
          .finally(() => {
            releaseCompute();
            outputReserved -= job.outputBytes;
            active.delete(promise);
            changed();
          });
        active.add(promise);
      }
      if (active.size) {
        idleSince = undefined;
        await Promise.race([...active, notification]);
        if (failure || combined.aborted) {
          await Promise.allSettled(active);
          throw failure ?? combined.reason;
        }
      } else if (queue.length && !admitted) {
        idleSince ??= Date.now();
        onWait?.({
          stage: "waiting-memory",
          requiredBytes: Math.min(...queue.map((job) => job.bytes)),
          freeBytes: memory.freemem(),
          reservedBytes: reserved,
          commitBudget
        });
        if (Date.now() - idleSince > 120000)
          throw new Error("Assembly memory admission unavailable for 120 seconds");
        await Promise.race([notification, new Promise((resolve) => setTimeout(resolve, 500))]);
      }
    }
    return results;
  } finally {
    combined.removeEventListener("abort", changed);
  }
}

export function offlineAssemblyCommit(group, limit, compressionConcurrency = 1, baseBytes = 512 * 1024 ** 2) {
  const MiB = 1024 ** 2;
  // Assembly never runs canonical import, source locks or clod scratch. Its
  // live domain arrays, Query builder, encoded pages and codec scratch derive
  // from the serialized result, not summed lifetime RSS peaks of cook workers.
  const bytes = group.reduce((sum, domain) => sum + domain.lodBlob.bytes, 0);
  const meshlets = group.reduce(
    (sum, domain) => sum + (domain.lod.value.leafMeshlets ?? 0) + (domain.lod.value.parentMeshlets ?? 0),
    0
  );
  const required =
    Math.ceil((baseBytes + bytes * 4 + meshlets * 128 + compressionConcurrency * 16 * MiB) / (256 * MiB)) *
    256 *
    MiB;
  if (!Number.isSafeInteger(required) || required > limit)
    throw new RangeError(
      `Assembly working-set estimate ${required} exceeds task commit limit ${limit}; split its input group`
    );
  return required;
}

/** Ready dependencies enter once, while upstream Native work keeps running.
 * NativeCookerMemory owns byte admission; this queue bounds stage concurrency
 * and never owns canonical/LOD payloads in RAM. */
export class OfflineDependencyAssembly {
  #queue = [];
  #active = new Set();
  #failure;
  constructor(concurrency, build, fail) {
    this.concurrency = concurrency;
    this.build = build;
    this.fail = fail;
  }
  push(item) {
    if (this.#failure) throw this.#failure;
    this.#queue.push(item);
    this.#pump();
  }
  #pump() {
    while (!this.#failure && this.#queue.length && this.#active.size < this.concurrency) {
      const item = this.#queue.shift();
      const task = Promise.resolve()
        .then(() => this.build(item))
        .catch((error) => {
          this.#failure ??= error;
          this.fail(error);
        })
        .finally(() => {
          this.#active.delete(task);
          this.#pump();
        });
      this.#active.add(task);
    }
  }
  async drain() {
    while (this.#active.size) await Promise.all(this.#active);
    if (this.#failure) throw this.#failure;
    if (this.#queue.length) throw new Error("Offline dependency assembly lost pending work");
  }
}
