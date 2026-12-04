import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, readdir } from "node:fs/promises";
import { resolve, join, relative, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_ASSET_COMPILER_STORE = process.env.EENGINE_ASSET_COMPILER_STORE
  ? resolve(process.env.EENGINE_ASSET_COMPILER_STORE)
  : fileURLToPath(new URL("../../.local/asset-compiler-segments-v2", import.meta.url));

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Nonfinite action input");
    if (value === undefined) throw new Error("Undefined action input");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

export const contentHash = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const actionKey = (descriptor) => contentHash(canonicalJson(descriptor));

export async function hashFile(path, signal, onProgress) {
  const hash = createHash("sha256");
  // Large offline assets must not turn a sequential HDD scan into hundreds
  // of thousands of 64KiB reads. This is a bounded buffer, not a file cache.
  let bytes = 0;
  let reportedAt = performance.now();
  const startedAt = reportedAt;
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 ** 2, signal })) {
    signal?.throwIfAborted();
    hash.update(chunk);
    bytes += chunk.length;
    if (onProgress && performance.now() - reportedAt >= 1000) {
      reportedAt = performance.now();
      onProgress({ bytes, elapsedMs: reportedAt - startedAt, complete: false });
    }
  }
  signal?.throwIfAborted();
  onProgress?.({ bytes, elapsedMs: performance.now() - startedAt, complete: true });
  return hash.digest("hex");
}

function childPath(root, name) {
  const path = resolve(root, name),
    rel = relative(root, path);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(rel)
  ) {
    throw new Error("Asset store path escapes its owner");
  }
  return path;
}

async function claimCompilerLock(root, key, signal) {
  const lock = childPath(root, `locks/${key}`);
  await mkdir(dirname(lock), { recursive: true });
  let incompleteOwnerReads = 0;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Cross-process owners are explicit. An incomplete lock is never stolen.
      const owner = Number(
        await readFile(join(lock, "owner"), "utf8").catch((error) => {
          if (error.code === "ENOENT") return "0";
          throw error;
        })
      );
      if (!owner && ++incompleteOwnerReads > 100)
        throw new Error(
          `Action ${key} has an incomplete lock owner; inspect the failed process before retry`
        );
      if (owner > 0) {
        try {
          process.kill(owner, 0);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
          const recovery = childPath(lock, "recovery");
          try {
            await mkdir(recovery);
          } catch (error) {
            if (error.code === "ENOENT" || error.code === "EEXIST") continue;
            throw error;
          }
          // Recheck under the recovery marker: another waiter may already
          // have replaced the dead owner's directory with a live lock.
          const current = Number(
            await readFile(join(lock, "owner"), "utf8").catch((error) => {
              if (error.code === "ENOENT") return "0";
              throw error;
            })
          );
          let abandoned = false;
          if (current === owner) {
            try {
              process.kill(current, 0);
            } catch (error) {
              if (error.code !== "ESRCH") throw error;
              abandoned = true;
            }
          }
          if (abandoned) await rm(lock, { recursive: true });
          else await rm(recovery, { recursive: true, force: true });
          continue;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    const owner = await open(join(lock, "owner"), "wx");
    try {
      await owner.writeFile(String(process.pid));
    } finally {
      await owner.close();
    }
  } catch (error) {
    await rm(lock, { recursive: true, force: true });
    throw error;
  }
  return () => rm(lock, { force: true, recursive: true });
}

// One process-local writer per root. Only committed manifests define cache hits.
const writers = new Map();
const geometryProducers = new WeakMap();
class SegmentWriter {
  blobs = new Map();
  actions = new Map();
  seen = new Set();
  pending = new Map();
  computed = new Map();
  actionManifests = new Map();
  manifestStats = new Map();
  tail = Promise.resolve();
  batch;
  failure;
  constructor(root) {
    this.root = root;
  }
  serialize(run) {
    const next = this.tail.then(() => {
      if (this.failure) throw this.failure;
      return run();
    });
    this.tail = next.catch((error) => {
      this.failure = error;
    });
    return next;
  }
  async refresh() {
    try {
      await stat(join(this.root, "actions"));
      throw new Error("Legacy loose-file cache is read-only; select a new segment-store directory");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const directory = join(this.root, "commits");
    await mkdir(directory, { recursive: true });
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".json") || this.seen.has(name)) continue;
      const path = childPath(directory, name);
      if ((await stat(path)).size > 32 * 1024 ** 2) throw new Error("Segment manifest exceeds capacity");
      const { digest, ...record } = JSON.parse(await readFile(path, "utf8"));
      if (record.schema !== "eengine-cas-segment-v2" || digest !== contentHash(canonicalJson(record)))
        throw new Error("Corrupt committed segment manifest");
      const segment = childPath(this.root, "segments/" + record.segment);
      if ((await stat(segment)).size !== record.bytes) throw new Error("Committed segment extent mismatch");
      for (const blob of record.blobs) {
        if (
          !/^[a-f0-9]{64}$/.test(blob.id) ||
          !Number.isSafeInteger(blob.offset) ||
          !Number.isSafeInteger(blob.bytes) ||
          blob.offset < 0 ||
          blob.bytes < 0 ||
          blob.offset + blob.bytes > record.bytes
        )
          throw new Error("Invalid segment blob extent");
        this.blobs.set(blob.id, { ...blob, path: segment, offset: BigInt(blob.offset) });
      }
      for (const receipt of record.actions) {
        validateReceipt(receipt);
        this.actions.set(receipt.key, receipt);
        this.actionManifests.set(receipt.key, path);
      }
      const info = await stat(path);
      this.manifestStats.set(path, { bytes: info.size, modified: info.mtimeMs });
      this.seen.add(name);
    }
  }
  async begin() {
    if (this.batch) return this.batch;
    const id = randomUUID();
    await mkdir(join(this.root, "segments"), { recursive: true });
    const path = childPath(this.root, "segments/" + id + ".partial");
    const file = await open(path, "wx");
    this.batch = { id, path, file, bytes: 0, blobs: [], actions: [], unlocks: [] };
    this.timer = setTimeout(() => {
      void this.serialize(() => this.commit()).catch(() => {});
    }, 1000);
    this.timer.unref();
    return this.batch;
  }
  async append(input) {
    const batch = await this.begin();
    const offset = batch.bytes,
      hash = createHash("sha256");
    const chunks =
      typeof input === "string" ? createReadStream(input, { highWaterMark: 4 * 1024 ** 2 }) : [input];
    for await (const bytes of chunks) {
      hash.update(bytes);
      let used = 0;
      while (used < bytes.length) {
        const result = await batch.file.write(bytes, used, bytes.length - used, batch.bytes);
        if (!result.bytesWritten) throw new Error("Short segment write");
        used += result.bytesWritten;
        batch.bytes += result.bytesWritten;
      }
    }
    const blob = { id: hash.digest("hex"), bytes: batch.bytes - offset, offset };
    batch.blobs.push(blob);
    this.blobs.set(blob.id, { ...blob, path: batch.path, offset: BigInt(offset) });
    return { id: blob.id, bytes: blob.bytes };
  }
  /** A complete large file already belongs to this Store's work directory.
   * Authenticate once, then seal it in place instead of writing B bytes again.
   * The action receipt is still appended before the ordinary commit protocol. */
  async adopt(path) {
    await this.commit();
    const before = await stat(path);
    const id = await hashFile(path);
    const after = await stat(path);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs)
      throw new Error("Owned output changed during handoff");
    const segmentId = randomUUID();
    await mkdir(join(this.root, "segments"), { recursive: true });
    const target = childPath(this.root, "segments/" + segmentId + ".partial");
    await rename(path, target);
    const file = await open(target, "r+");
    const blob = { id, bytes: after.size, offset: 0 };
    this.batch = {
      id: segmentId,
      path: target,
      file,
      bytes: after.size,
      blobs: [blob],
      actions: [],
      unlocks: []
    };
    this.blobs.set(id, { ...blob, path: target, offset: 0n });
    return { id, bytes: after.size };
  }
  async commit() {
    const batch = this.batch;
    if (!batch) return;
    clearTimeout(this.timer);
    await batch.file.sync();
    await batch.file.close();
    const segment = batch.id + ".bin",
      path = childPath(this.root, "segments/" + segment);
    await rename(batch.path, path);
    const record = {
      schema: "eengine-cas-segment-v2",
      segment,
      bytes: batch.bytes,
      blobs: batch.blobs,
      actions: batch.actions
    };
    const manifest = childPath(this.root, "commits/" + batch.id + ".json"),
      pending = manifest + ".partial";
    await mkdir(dirname(manifest), { recursive: true });
    const file = await open(pending, "wx");
    try {
      await file.writeFile(canonicalJson({ ...record, digest: contentHash(canonicalJson(record)) }) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, manifest);
    for (const blob of batch.blobs) this.blobs.set(blob.id, { ...blob, path, offset: BigInt(blob.offset) });
    for (const receipt of batch.actions) {
      this.actions.set(receipt.key, receipt);
      this.actionManifests.set(receipt.key, manifest);
    }
    const info = await stat(manifest);
    this.manifestStats.set(manifest, { bytes: info.size, modified: info.mtimeMs });
    this.seen.add(batch.id + ".json");
    this.batch = undefined;
    for (const receipt of batch.actions) this.computed.delete(receipt.key);
    for (const unlock of batch.unlocks) await unlock();
  }
}
function validateReceipt(value) {
  const { receiptHash, reused, ...record } = value;
  if (
    receiptHash !== contentHash(canonicalJson(record)) ||
    actionKey({ schema: "eengine-action-v1", ...value.descriptor }) !== value.key ||
    !Array.isArray(value.outputs)
  )
    throw new Error("Action receipt identity mismatch");
  const names = new Set();
  for (const output of value.outputs) {
    if (
      names.has(output.name) ||
      !/^[a-f0-9]{64}$/.test(output.id) ||
      !Number.isSafeInteger(output.bytes) ||
      output.bytes < 0
    )
      throw new Error("Invalid action output");
    childPath(process.cwd(), output.name);
    names.add(output.name);
  }
}

/** Immutable logical blobs backed by durable sequential segments. */
export class AssetCompilerStore {
  #packedSources = new WeakSet();
  #slices = new Map();
  constructor(root, signal) {
    this.root = resolve(root);
    this.signal = signal;
    let writer = writers.get(this.root);
    if (!writer) {
      writer = new SegmentWriter(this.root);
      writers.set(this.root, writer);
      writer.initial = writer.serialize(() => writer.refresh());
    }
    this.writer = writer;
  }
  /** One build-scoped geometry producer, many Native compute/output leases.
   * Geometry action namespaces are exclusive across processes; image actions
   * keep their independent per-action coordination. No per-primitive lock or
   * workspace directory is needed inside this verified producer boundary. */
  async acquireGeometryProducer(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 128)
      throw new RangeError("Geometry workspace capacity must be in 1..128");
    await this.writer.initial;
    const unlock = await claimCompilerLock(this.root, "producer-geometry", this.signal);
    const work = childPath(this.root, "work/geometry-" + randomUUID());
    const available = [],
      waiters = [];
    let active = 0;
    const state = {
      writer: this.writer,
      closed: false,
      acquire: async (signal) => {
        signal?.throwIfAborted();
        if (state.closed) throw new Error("Geometry producer is closed");
        const path = available.length
          ? available.pop()
          : await new Promise((resolve, reject) => {
              const waiter = { resolve, reject, signal, abort: undefined };
              waiter.abort = () => {
                const index = waiters.indexOf(waiter);
                if (index >= 0) waiters.splice(index, 1);
                reject(signal.reason);
              };
              waiters.push(waiter);
              signal?.addEventListener("abort", waiter.abort, { once: true });
            });
        active++;
        let released = false;
        return {
          path,
          release() {
            if (released) return;
            released = true;
            active--;
            const waiter = waiters.shift();
            if (waiter) {
              waiter.signal?.removeEventListener("abort", waiter.abort);
              waiter.resolve(path);
            } else available.push(path);
          }
        };
      }
    };
    try {
      await this.writer.refresh();
      for (let index = 0; index < capacity; index++) {
        const path = childPath(work, String(index));
        await mkdir(path, { recursive: true });
        available.push(path);
      }
    } catch (error) {
      await unlock();
      throw error;
    }
    const producer = Object.freeze({
      close: async (preserve = false) => {
        if (state.closed) return;
        state.closed = true;
        for (const waiter of waiters.splice(0)) {
          waiter.signal?.removeEventListener("abort", waiter.abort);
          waiter.reject(new Error("Geometry producer was closed"));
        }
        try {
          if (active !== 0) throw new Error("Geometry producer closed before output leases drained");
          await this.flush();
          if (!preserve) await rm(work, { recursive: true, force: true });
        } finally {
          await unlock();
        }
      }
    });
    geometryProducers.set(producer, state);
    return producer;
  }
  /** A source index publishes facts already authenticated by its semantic LOD
   * action. It has no independent payload, Native computation or work files. */
  async geometryIndex(descriptor, value, producer) {
    const scope = geometryProducers.get(producer);
    if (
      !scope ||
      scope.writer !== this.writer ||
      scope.closed ||
      descriptor.stage !== "geometry-source-import-index-v1"
    )
      throw new Error("Geometry source index requires its live producer lease");
    const key = actionKey({ schema: "eengine-action-v1", ...descriptor });
    const content = { key, descriptor, outputs: [], value };
    const receipt = { ...content, receiptHash: contentHash(canonicalJson(content)) };
    validateReceipt(receipt);
    return this.writer.serialize(async () => {
      const lod = this.writer.computed.get(value.lodKey) ?? this.writer.actions.get(value.lodKey);
      if (
        !lod ||
        lod.descriptor.stage !== "geometry-clod-domain-v3" ||
        canonicalJson(lod.value?.imported) !== canonicalJson(value.imported)
      )
        throw new Error("Geometry source index has no authenticated semantic import result");
      const previous = this.writer.computed.get(key) ?? this.writer.actions.get(key);
      if (previous) {
        if (previous.receiptHash !== receipt.receiptHash)
          throw new Error("Conflicting geometry import identity");
        return { ...previous, reused: true };
      }
      const batch = await this.writer.begin();
      batch.actions.push(receipt);
      this.writer.computed.set(key, receipt);
      if (batch.actions.length >= 256) await this.writer.commit();
      return { ...receipt, reused: false };
    });
  }
  async flush() {
    await this.writer.serialize(() => this.writer.commit());
    if (this.writer.failure) throw this.writer.failure;
    this.signal?.throwIfAborted();
  }
  async hasAction(key) {
    await this.writer.initial;
    try {
      await this.actionMetadata(key);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }
  async blobSource(id, bytes) {
    this.signal?.throwIfAborted();
    await this.writer.initial;
    const source = this.#slices.get(id) ?? this.writer.blobs.get(id);
    if (!source) {
      const error = new Error("Missing CAS blob " + id);
      error.code = "ENOENT";
      throw error;
    }
    if (source.bytes !== bytes) throw new Error("CAS source extent mismatch");
    return source;
  }
  async extent(id, bytes, onProgress) {
    let source = await this.blobSource(id, bytes);
    // A dependency already in a sealed segment must not flush unrelated live
    // outputs. Ready-cohort assembly otherwise turns every domain hash into a
    // separate upstream durable transaction. Pending extents still seal first.
    if (source.path.endsWith(".partial")) {
      await this.flush();
      source = await this.blobSource(id, bytes);
    }
    const hash = createHash("sha256");
    let used = 0;
    if (bytes)
      for await (const chunk of createReadStream(source.path, {
        start: Number(source.offset),
        end: Number(source.offset) + bytes - 1,
        highWaterMark: 4 * 1024 ** 2,
        signal: this.signal
      })) {
        hash.update(chunk);
        used += chunk.length;
        onProgress?.({ bytes: used, complete: used === bytes });
      }
    if (used !== bytes || hash.digest("hex") !== id) throw new Error("Corrupt CAS blob " + id);
    return source;
  }
  async readBlob(id, bytes, { maxBytes = 64 * 1024 ** 2 } = {}) {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > 1024 ** 3 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > maxBytes
    )
      throw new RangeError("CAS read exceeds bounded buffer capacity");
    // Serialize reads with segment sealing, so rename cannot invalidate a path
    // between capture and open (notably on Windows).
    return this.writer.serialize(async () => {
      const source = await this.blobSource(id, bytes),
        output = Buffer.alloc(bytes);
      const file = await open(source.path, "r");
      try {
        let used = 0;
        while (used < bytes) {
          this.signal?.throwIfAborted();
          const part = await file.read(output, used, bytes - used, Number(source.offset) + used);
          if (!part.bytesRead) throw new Error("Short CAS extent read");
          used += part.bytesRead;
        }
      } finally {
        await file.close();
      }
      if (contentHash(output) !== id) throw new Error("Corrupt CAS blob " + id);
      return output;
    });
  }
  async admitPackedSource(blob, onProgress) {
    const source = Object.freeze(await this.extent(blob.id, blob.bytes, onProgress));
    this.#packedSources.add(source);
    return source;
  }
  async openFileSlices(path, bytes) {
    this.signal?.throwIfAborted();
    path = resolve(path);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || (await stat(path)).size !== bytes)
      throw new Error("External slice source extent mismatch");
    const source = Object.freeze({ path, bytes, offset: 0n });
    this.#packedSources.add(source);
    return source;
  }
  registerSlice(source, id, bytes, offset) {
    this.signal?.throwIfAborted();
    if (
      !this.#packedSources.has(source) ||
      !/^[a-f0-9]{64}$/.test(id) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      typeof offset !== "bigint" ||
      offset < 0n ||
      offset + BigInt(bytes) > BigInt(source.bytes)
    )
      throw new Error("Invalid immutable CAS slice");
    const prior = this.#slices.get(id);
    if (prior && prior.bytes !== bytes) throw new Error("Conflicting CAS slice extent");
    this.#slices.set(id, { id, bytes, path: source.path, offset: source.offset + offset });
    return { id, bytes };
  }
  async actionMetadata(key) {
    this.signal?.throwIfAborted();
    await this.writer.initial;
    const value = this.writer.actions.get(key);
    if (!value) {
      const error = new Error("Missing committed action " + key);
      error.code = "ENOENT";
      throw error;
    }
    const path = this.writer.actionManifests.get(key),
      expected = this.writer.manifestStats.get(path);
    const info = await stat(path);
    if (info.size !== expected.bytes || info.mtimeMs !== expected.modified)
      throw new Error("Immutable segment manifest changed after authentication");
    validateReceipt(value);
    return { ...value, reused: true };
  }
  async put(path) {
    this.signal?.throwIfAborted();
    const result = await this.writer.serialize(() => this.writer.append(path));
    await this.flush();
    return result;
  }
  async putBytes(input) {
    this.signal?.throwIfAborted();
    if (!(input instanceof Uint8Array) || input.byteLength > 64 * 1024 ** 2)
      throw new RangeError("CAS byte input exceeds 64MiB admission");
    const bytes = Buffer.from(input),
      id = contentHash(bytes);
    await this.writer.initial;
    const existing = this.writer.blobs.get(id);
    if (existing) {
      await this.readBlob(id, bytes.length);
      return { id, bytes: bytes.length };
    }
    const result = await this.writer.serialize(() => this.writer.append(bytes));
    await this.flush();
    return result;
  }
  async action(descriptor, build, options = {}) {
    if (options.producer !== undefined) {
      const scope = geometryProducers.get(options.producer);
      if (!scope || scope.writer !== this.writer || scope.closed || !descriptor.stage.startsWith("geometry-"))
        throw new Error("Geometry action requires its live exclusive producer lease");
    }
    const key = actionKey({ schema: "eengine-action-v1", ...descriptor });
    const prior = this.writer.pending.get(key);
    if (prior) {
      const result = await prior;
      await options.onCacheHit?.();
      return { ...result, reused: true };
    }
    const computed = this.writer.computed.get(key);
    if (computed) {
      await options.onCacheHit?.();
      if (!options.deferCommit) await this.flush();
      return { ...computed, reused: true };
    }
    const pending = this.runAction(key, descriptor, build, options);
    this.writer.pending.set(key, pending);
    try {
      return await pending;
    } finally {
      this.writer.pending.delete(key);
    }
  }
  async runAction(key, descriptor, build, { deferCommit = false, onCacheHit, producer } = {}) {
    this.signal?.throwIfAborted();
    await this.writer.initial;
    const load = async () => {
      const receipt = await this.actionMetadata(key);
      await onCacheHit?.();
      for (const output of receipt.outputs) {
        try {
          await this.extent(output.id, output.bytes);
        } catch (error) {
          throw new Error("Committed action has a missing or corrupt output", { cause: error });
        }
      }
      return receipt;
    };
    try {
      return await load();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const scope = producer === undefined ? undefined : geometryProducers.get(producer);
    if (
      producer !== undefined &&
      (!scope || scope.writer !== this.writer || scope.closed || !descriptor.stage.startsWith("geometry-"))
    )
      throw new Error("Geometry action requires its live exclusive producer lease");
    const workspace = scope ? await scope.acquire(this.signal) : undefined;
    const unlock = scope ? undefined : await claimCompilerLock(this.root, key, this.signal);
    const work = workspace?.path ?? childPath(this.root, "work/" + key + "-" + randomUUID());
    let completed = false;
    let lockTransferred = false;
    try {
      if (!scope) {
        await this.writer.refresh();
        try {
          return await load();
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        await mkdir(work, { recursive: true });
      }
      const result = await build(work);
      this.signal?.throwIfAborted();
      const receipt = await this.writer.serialize(async () => {
        const outputs = [];
        for (const name of [...result.files].sort()) {
          const path = childPath(work, name);
          const adopt = (await stat(path)).size >= 128 * 1024 ** 2;
          outputs.push({ name, ...(await (adopt ? this.writer.adopt(path) : this.writer.append(path))) });
        }
        for (const output of result.references ?? []) {
          const source = this.writer.blobs.get(output.id);
          if (!source || source.bytes !== output.bytes) throw new Error("Unknown referenced CAS output");
          outputs.push(output);
        }
        const value = { key, descriptor, outputs, value: result.value ?? null };
        const receipt = { ...value, receiptHash: contentHash(canonicalJson(value)) };
        validateReceipt(receipt);
        const batch = await this.writer.begin();
        batch.actions.push(receipt);
        this.writer.computed.set(key, receipt);
        if (unlock) {
          batch.unlocks.push(unlock);
          lockTransferred = true;
        }
        if (batch.bytes >= 128 * 1024 ** 2 || batch.actions.length >= 256) await this.writer.commit();
        return { ...receipt, reused: false };
      });
      if (!deferCommit) await this.flush();
      if (scope && descriptor.stage === "geometry-prototype-assembly-v4")
        for (const name of result.files)
          if (name.endsWith(".oegpack")) await rm(childPath(work, name), { force: true });
      completed = true;
      return receipt;
    } finally {
      // Both absolute paths were checked under this store before removal.
      if (workspace) workspace.release();
      else if (completed) await rm(work, { force: true, recursive: true });
      if (unlock && !lockTransferred) await unlock();
    }
  }

  /**
   * LRU capacity enforcement for the persistent CAS store (commits + segments).
   * Removes oldest commit/segment pairs until total segment size fits `maxBytes`,
   * never touching active locks or in-progress work directories.
   */
  async prune(maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("CAS prune maxBytes must be a non-negative integer");
    }
    const commitsDir = childPath(this.root, "commits");
    const segmentsDir = childPath(this.root, "segments");
    let names;
    try {
      names = await readdir(commitsDir);
    } catch (error) {
      if (error.code === "ENOENT") return { keptBytes: 0, prunedCommits: 0, prunedBytes: 0 };
      throw error;
    }
    const records = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const commitPath = join(commitsDir, name);
      try {
        const meta = JSON.parse(await readFile(commitPath, "utf8"));
        const segName = meta.segment ?? name.replace(/\.json$/u, ".seg");
        const segPath = join(segmentsDir, segName);
        const segInfo = await stat(segPath).catch(() => null);
        const commitInfo = await stat(commitPath);
        records.push({
          commitPath,
          segPath,
          bytes: segInfo?.size ?? 0,
          mtimeMs: Math.max(commitInfo.mtimeMs, segInfo?.mtimeMs ?? 0)
        });
      } catch {
        // Ignore malformed or concurrently removed commits during best-effort prune.
      }
    }
    records.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let keptBytes = 0;
    let prunedCommits = 0;
    let prunedBytes = 0;
    for (const record of records) {
      if (keptBytes + record.bytes <= maxBytes) {
        keptBytes += record.bytes;
        continue;
      }
      await rm(record.commitPath, { force: true });
      await rm(record.segPath, { force: true });
      prunedCommits++;
      prunedBytes += record.bytes;
    }
    return { keptBytes, prunedCommits, prunedBytes };
  }
}
