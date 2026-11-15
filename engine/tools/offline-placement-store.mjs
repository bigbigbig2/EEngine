import { open, stat, writeFile, rename, copyFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalJson } from "./asset-compiler-store.mjs";

const STRIDE = 80;
const PAGE_ROWS = 4096;
const U32_INVALID = 0xffffffff;

/** One authenticated Native spool, iterated in bounded pages. No array facade. */
export class OfflinePlacementStore {
  constructor(path, descriptor, assertAlive) {
    if (descriptor.schema !== "eengine-placement-spool-v1" || descriptor.stride !== STRIDE ||
        !Number.isSafeInteger(descriptor.count) || descriptor.count < 0 || descriptor.count > U32_INVALID ||
        descriptor.bytes !== String(descriptor.count * STRIDE) || !/^[0-9a-f]{64}$/.test(descriptor.sha256) ||
        !Array.isArray(descriptor.meshCounts)) throw new Error("Invalid Catalog placement spool descriptor");
    this.path = path;
    this.descriptor = structuredClone(descriptor);
    this.length = descriptor.count;
    this.sha256 = descriptor.sha256;
    this.assertAlive = assertAlive;
    this.meshCounts = new Map();
    let count = 0;
    for (const [mesh, instances] of descriptor.meshCounts) {
      if (!Number.isInteger(mesh) || mesh < 0 || mesh >= U32_INVALID || this.meshCounts.has(mesh) ||
          !Number.isSafeInteger(instances) || instances < 1 || instances > this.length)
        throw new Error("Invalid Catalog placement mesh counts");
      this.meshCounts.set(mesh, instances);
      count += instances;
    }
    if (count !== this.length) throw new Error("Catalog placement count mismatch");
  }
  async *[Symbol.asyncIterator]() {
    this.assertAlive();
    const file = await open(this.path, "r");
    try {
      if ((await file.stat()).size !== this.length * STRIDE) throw new Error("Catalog spool size changed");
      const page = Buffer.alloc(PAGE_ROWS * STRIDE);
      const hash = createHash("sha256"), counts = new Map();
      for (let first = 0; first < this.length; first += PAGE_ROWS) {
        this.assertAlive();
        const bytes = Math.min(PAGE_ROWS, this.length - first) * STRIDE;
        for (let read = 0; read < bytes;) {
          const result = await file.read(page, read, bytes - read, first * STRIDE + read);
          if (!result.bytesRead) throw new Error("Short Catalog placement page");
          read += result.bytesRead;
        }
        hash.update(page.subarray(0, bytes));
        for (let at = 0; at < bytes; at += STRIDE) {
          this.assertAlive();
          const mesh = page.readUInt32LE(at + 4);
          if (!this.meshCounts.has(mesh)) throw new Error("Catalog spool mesh identity changed");
          counts.set(mesh, (counts.get(mesh) ?? 0) + 1);
          const transform = Array.from({ length: 16 }, (_, axis) => page.readFloatLE(at + 16 + axis * 4));
          if (!transform.every(Number.isFinite)) throw new Error("Nonfinite Catalog placement");
          yield { node: page.readUInt32LE(at), mesh: page.readUInt32LE(at + 4),
            ordinal: page.readUInt32LE(at + 8), flags: page.readUInt32LE(at + 12), transform };
        }
      }
      if (hash.digest("hex") !== this.sha256 ||
          [...this.meshCounts].some(([mesh, count]) => counts.get(mesh) !== count))
        throw new Error("Catalog spool digest or mesh counts changed");
    } finally { await file.close(); }
  }
}

/** A standalone geometry compilation owns a durable output, rather than an
 * iterator over a Catalog session that its finally block has already closed. */
export async function snapshotOfflinePlacements(output, source, signal) {
  const path = join(output, "catalog-placements.bin"), temporary = `${path}.${randomUUID()}.partial`;
  source.assertAlive();
  signal?.throwIfAborted();
  await copyFile(source.path, temporary);
  await rename(temporary, path);
  return new OfflinePlacementStore(path, source.descriptor, () => signal?.throwIfAborted());
}

/** Model expansion is a view over the same source spool, never an N-row array. */
export class OfflineModelPlacements {
  constructor(prototypes, source, selectedMesh) {
    this.source = source;
    this.byMesh = new Map();
    this.length = 0;
    for (let index = 0; index < prototypes.length; index++) {
      const mesh = prototypes[index].mesh;
      let list = this.byMesh.get(mesh);
      if (!list) this.byMesh.set(mesh, (list = []));
      list.push(index);
      this.length += source.meshCounts.get(mesh) ?? 0;
    }
    for (const mesh of source.meshCounts.keys())
      if ((selectedMesh === undefined || mesh === selectedMesh) && !this.byMesh.has(mesh))
        throw new Error("Source placement has no compiled Model");
    if (!Number.isSafeInteger(this.length) || this.length >= U32_INVALID)
      throw new Error("Expanded Model placement identity exceeds u32");
  }
  async *[Symbol.asyncIterator]() {
    for await (const placement of this.source)
      for (const prototype of this.byMesh.get(placement.mesh) ?? []) {
        this.source.assertAlive();
        yield { prototype, flags: placement.flags, transform: placement.transform,
          node: placement.node, ordinal: placement.ordinal };
      }
  }
}

export async function writeOfflineSourceMap(output, placements, signal) {
  const path = join(output, "source-map.jsonl"), temporary = `${path}.${randomUUID()}.partial`;
  const file = await open(temporary, "wx");
  const hash = createHash("sha256");
  let count = 0, bytes = 0, batch = "";
  async function flush() {
    if (!batch) return;
    const buffer = Buffer.from(batch);
    hash.update(buffer);
    bytes += buffer.length;
    for (let written = 0; written < buffer.length;) {
      signal?.throwIfAborted();
      const result = await file.write(buffer, written, buffer.length - written);
      if (!result.bytesWritten) throw new Error("Short source-map write");
      written += result.bytesWritten;
    }
    batch = "";
  }
  try {
    for await (const { prototype, node, ordinal } of placements) {
      signal?.throwIfAborted();
      batch += canonicalJson({ id: count++, prototype, node, ordinal }) + "\n";
      if (count % PAGE_ROWS === 0) await flush();
    }
    await flush();
    if (count !== placements.length) throw new Error("Source-map placement count mismatch");
    await file.sync();
  } finally { await file.close(); }
  await rename(temporary, path);
  const descriptor = { schema: "eengine-offline-source-map-v2", count, bytes, sha256: hash.digest("hex") };
  const receipt = join(output, "source-map.json"), pending = `${receipt}.${randomUUID()}.partial`;
  await writeFile(pending, canonicalJson(descriptor) + "\n");
  await rename(pending, receipt);
}

/** Exact identity reconciliation while reading at most a 64KiB input chunk. */
export async function verifyOfflineSourceMap(output, placements, descriptor, signal) {
  const path = join(output, "source-map.jsonl");
  if (descriptor.schema !== "eengine-offline-source-map-v2" || descriptor.count !== placements.length ||
      !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 0 ||
      (await stat(path)).size !== descriptor.bytes) throw new Error("Assembled placement coverage mismatch");
  const hash = createHash("sha256"), expected = placements[Symbol.asyncIterator]();
  let carry = "", count = 0;
  try {
    for await (const chunk of createReadStream(path, { highWaterMark: 65536 })) {
      signal?.throwIfAborted();
      hash.update(chunk);
      carry += chunk.toString("utf8");
      let end;
      while ((end = carry.indexOf("\n")) >= 0) {
        const line = carry.slice(0, end);
        carry = carry.slice(end + 1);
        if (line.length > 256) throw new Error("Source-map identity row exceeds capacity");
        const row = await expected.next();
        if (row.done || line !== canonicalJson({ id: count++, prototype: row.value.prototype,
          node: row.value.node, ordinal: row.value.ordinal })) throw new Error("Assembled placement coverage mismatch");
      }
      if (carry.length > 256) throw new Error("Source-map identity row exceeds capacity");
    }
    if (carry || count !== placements.length || !(await expected.next()).done || hash.digest("hex") !== descriptor.sha256)
      throw new Error("Assembled placement coverage mismatch");
  } finally { await expected.return?.(); }
}
