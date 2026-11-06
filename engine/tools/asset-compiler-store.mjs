import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, copyFile, rm, stat } from "node:fs/promises";
import { resolve, join, relative, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_ASSET_COMPILER_STORE = fileURLToPath(
  new URL("../../.local/asset-compiler", import.meta.url)
);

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

/** Local immutable blobs and one action cache. No daemon or runtime resources. */
export class AssetCompilerStore {
  #pending = new Map();
  #pendingBytes = new Map();
  #packedSources = new WeakSet();
  #slices = new Map();
  constructor(root, signal) {
    this.root = resolve(root);
    this.signal = signal;
  }

  async blob(id, bytes, onProgress) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid blob identity");
    const path = childPath(this.root, `blobs/${id.slice(0, 2)}/${id}`);
    const info = await stat(path);
    if (info.size !== bytes || (await hashFile(path, this.signal, onProgress)) !== id)
      throw new Error(`Corrupt CAS blob ${id}`);
    return path;
  }

  /** A build-scoped view of an already durable, fully authenticated CAS pack. */
  async admitPackedSource(blob, onProgress) {
    const path = await this.blob(blob.id, blob.bytes, onProgress);
    const source = Object.freeze({ id: blob.id, bytes: blob.bytes, path });
    this.#packedSources.add(source);
    return source;
  }

  registerSlice(source, id, bytes, offset) {
    this.signal?.throwIfAborted();
    if (!this.#packedSources.has(source) || !/^[a-f0-9]{64}$/.test(id) ||
      !Number.isSafeInteger(bytes) || bytes < 1 || typeof offset !== 'bigint' ||
      offset < 0n || offset + BigInt(bytes) > BigInt(source.bytes) ||
      offset > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error('Invalid immutable CAS slice');
    const prior = this.#slices.get(id);
    if (prior && prior.bytes !== bytes) throw new Error('Conflicting CAS slice extent');
    if (!prior) {
      if (this.#slices.size >= 1_000_000) throw new Error('CAS slice capacity exceeded');
      this.#slices.set(id, { id, bytes, path: source.path, offset });
    }
    return { id, bytes };
  }

  /** Content must be checked by the consuming stream before publication. */
  async blobSource(id, bytes) {
    this.signal?.throwIfAborted();
    const slice = this.#slices.get(id);
    if (slice) {
      if (slice.bytes !== bytes) throw new Error('CAS slice extent mismatch');
      return slice;
    }
    if (!/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(bytes) || bytes < 0)
      throw new Error('Invalid CAS source identity/extent');
    const path = childPath(this.root, `blobs/${id.slice(0, 2)}/${id}`);
    if ((await stat(path)).size !== bytes) throw new Error(`Corrupt CAS blob ${id}`);
    return { id, bytes, path, offset: 0n };
  }

  /** Authenticated action metadata only. Consumers must verify consumed blobs. */
  async actionMetadata(key) {
    this.signal?.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid action identity");
    const path = childPath(this.root, `actions/${key}.json`);
    if ((await stat(path)).size > 32 * 1024 ** 2)
      throw new Error("Action record exceeds metadata capacity");
    const value = JSON.parse(await readFile(path, "utf8"));
    const { receiptHash, reused, ...record } = value;
    if (receiptHash !== contentHash(canonicalJson(record)))
      throw new Error("Action receipt content hash mismatch");
    if (value.key !== key || actionKey({ schema: "eengine-action-v1", ...value.descriptor }) !== key)
      throw new Error("Action identity mismatch");
    if (!Array.isArray(value.outputs)) throw new Error("Invalid action outputs");
    const names = new Set();
    for (const output of value.outputs) {
      childPath(this.root, output.name);
      if (names.has(output.name) || !/^[a-f0-9]{64}$/.test(output.id) ||
        !Number.isSafeInteger(output.bytes) || output.bytes < 0)
        throw new Error("Invalid action output identity/extent");
      names.add(output.name);
    }
    return { ...value, reused: true };
  }

  async put(path) {
    this.signal?.throwIfAborted();
    const id = await hashFile(path, this.signal),
      bytes = (await stat(path)).size;
    const target = childPath(this.root, `blobs/${id.slice(0, 2)}/${id}`);
    await mkdir(dirname(target), { recursive: true });
    try {
      await this.blob(id, bytes);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const pending = target + `.${randomUUID()}.partial`;
      try {
        await copyFile(path, pending);
        if ((await hashFile(pending, this.signal)) !== id) throw new Error("CAS source changed during copy");
        const file = await open(pending, "r+");
        try {
          await file.sync();
        } finally {
          await file.close();
        }
        this.signal?.throwIfAborted();
        await rename(pending, target);
      } finally {
        await rm(pending, { force: true });
      }
    }
    return { id, bytes };
  }

  async action(descriptor, build) {
    this.signal?.throwIfAborted();
    const key = actionKey({ schema: "eengine-action-v1", ...descriptor });
    const existing = this.#pending.get(key);
    if (existing) return existing;
    const pending = this.#action(key, descriptor, build);
    this.#pending.set(key, pending);
    try {
      return await pending;
    } finally {
      this.#pending.delete(key);
    }
  }

  /** Bounded in-memory producer input; the published blob keeps normal CAS validation/durability. */
  async putBytes(input) {
    this.signal?.throwIfAborted();
    if (!(input instanceof Uint8Array) || input.byteLength > 64 * 1024 ** 2)
      throw new RangeError('CAS byte input exceeds 64MiB admission');
    // Capture ownership before the first await; callers may reuse their buffer.
    const bytes = Buffer.from(input), id = contentHash(bytes);
    if (this.#pendingBytes.has(id)) return this.#pendingBytes.get(id);
    const pending = this.#putBytes(id, bytes);
    this.#pendingBytes.set(id, pending);
    try { return await pending; }
    finally { this.#pendingBytes.delete(id); }
  }

  async #putBytes(id, bytes) {
    const target = childPath(this.root, `blobs/${id.slice(0, 2)}/${id}`);
    await mkdir(dirname(target), { recursive: true });
    try { await this.blob(id, bytes.length); return { id, bytes: bytes.length }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const pending = target + `.${randomUUID()}.partial`;
    try {
      const file = await open(pending, 'wx');
      try {
        await file.writeFile(bytes);
        if (await hashFile(pending, this.signal) !== id) throw new Error('CAS byte source changed during write');
        await file.sync();
      } finally { await file.close(); }
      this.signal?.throwIfAborted();
      try { await rename(pending, target); }
      catch (error) {
        // Another immutable writer may already have published this same blob.
        try { await this.blob(id, bytes.length); }
        catch { throw error; }
      }
      return { id, bytes: bytes.length };
    } finally { await rm(pending, { force: true }); }
  }

  async #action(key, descriptor, build) {
    const path = childPath(this.root, `actions/${key}.json`);
    const load = async () => {
      const value = await this.actionMetadata(key);
      if (canonicalJson(value.descriptor) !== canonicalJson(descriptor))
        throw new Error("Action identity mismatch");
      for (const output of value.outputs) {
        try {
          await this.blob(output.id, output.bytes);
        } catch (error) {
          throw new Error(`Action ${key} has a missing or corrupt output`, { cause: error });
        }
      }
      return { ...value, reused: true };
    };
    await mkdir(dirname(path), { recursive: true });
    try {
      return await load();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const lock = childPath(this.root, `locks/${key}`);
    await mkdir(dirname(lock), { recursive: true });
    let incompleteOwnerReads = 0;
    for (; ;) {
      this.signal?.throwIfAborted();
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
    const work = childPath(this.root, `work/${key}-${randomUUID()}`);
    let completed = false;
    try {
      const owner = await open(join(lock, "owner"), "wx");
      try {
        await owner.writeFile(String(process.pid));
        await owner.sync();
      } finally {
        await owner.close();
      }
      try {
        const value = await load();
        completed = true;
        return value;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await mkdir(work, { recursive: true });
      const result = await build(work);
      const outputs = [];
      for (const name of [...result.files].sort()) {
        const file = childPath(work, name);
        outputs.push({ name, ...(await this.put(file)) });
      }
      const value = { key, descriptor, outputs, value: result.value ?? null };
      const receipt = { ...value, receiptHash: contentHash(canonicalJson(value)) };
      const pending = join(work, "action.json");
      const file = await open(pending, "wx");
      try {
        await file.writeFile(canonicalJson(receipt) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      this.signal?.throwIfAborted();
      await rename(pending, path);
      completed = true;
      return { ...receipt, reused: false };
    } finally {
      // Both absolute paths were checked against this store before recursive removal.
      if (completed) await rm(work, { force: true, recursive: true });
      await rm(lock, { force: true, recursive: true });
    }
  }

  async materialize(action, directory) {
    const root = resolve(directory);
    for (const output of action.outputs) {
      const source = await this.blob(output.id, output.bytes);
      const target = childPath(root, output.name);
      await mkdir(dirname(target), { recursive: true });
      try {
        if (
          (await stat(target)).size !== output.bytes ||
          (await hashFile(target, this.signal)) !== output.id
        ) {
          throw new Error("Immutable materialized output checksum mismatch");
        }
        continue;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const pending = target + `.${randomUUID()}.partial`;
      try {
        await copyFile(source, pending);
        this.signal?.throwIfAborted();
        await rename(pending, target);
      } finally {
        await rm(pending, { force: true });
      }
    }
  }
}
