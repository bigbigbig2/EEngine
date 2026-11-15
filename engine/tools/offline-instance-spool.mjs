import { mkdir, open, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

const ROW_BYTES = 72, PAGE_ROWS = 4096, OPEN_WRITERS = 16, MAX_GROUPS = 65536;

/** Cell/model grouping with bounded active writers and bounded per-group metadata.
 * No source-count-sized arrays; spilled rows retain exact F32 matrices and IDs.
 */
export class OfflineInstanceSpool {
  constructor(directory, signal) {
    this.directory = directory;
    this.signal = signal;
    this.groups = new Map();
    this.active = new Map();
    this.closed = false;
  }
  async append(key, cell, model, row, bounds) {
    this.signal?.throwIfAborted();
    if (this.closed) throw new Error("Instance spool is closed");
    let group = this.groups.get(key);
    if (!group) {
      if (this.groups.size >= MAX_GROUPS) throw new Error("Instance cell/model metadata exceeds offline capacity");
      group = { key: cell, model, count: 0, bounds: [...bounds],
        path: join(this.directory, `${this.groups.size}.bin`), hash: createHash("sha256") };
      this.groups.set(key, group);
    } else for (let axis = 0; axis < 3; axis++) {
      group.bounds[axis] = Math.min(group.bounds[axis], bounds[axis]);
      group.bounds[axis + 3] = Math.max(group.bounds[axis + 3], bounds[axis + 3]);
    }
    let writer = this.active.get(key);
    if (writer) this.active.delete(key);
    else {
      if (this.active.size === OPEN_WRITERS) {
        const [oldKey, oldWriter] = this.active.entries().next().value;
        await this.flush(oldWriter);
        await oldWriter.file.close();
        this.active.delete(oldKey);
      }
      await mkdir(this.directory, { recursive: true });
      writer = { file: await open(group.path, group.count ? "a" : "wx"),
        buffer: Buffer.alloc(ROW_BYTES * PAGE_ROWS), used: 0 };
    }
    this.active.set(key, writer);
    const bytes = Buffer.allocUnsafe(ROW_BYTES);
    bytes.writeUInt32LE(row.id, 0); bytes.writeUInt32LE(row.flags, 4);
    if (row.matrix.length !== 16 || !row.matrix.every(Number.isFinite)) throw new Error("Invalid instance matrix");
    row.matrix.forEach((value, axis) => bytes.writeFloatLE(value, 8 + axis * 4));
    group.hash.update(bytes);
    bytes.copy(writer.buffer, writer.used);
    writer.used += ROW_BYTES;
    group.count++;
    if (writer.used === writer.buffer.length) await this.flush(writer);
  }
  async flush(writer) {
    for (let written = 0; written < writer.used;) {
      this.signal?.throwIfAborted();
      const result = await writer.file.write(writer.buffer, written, writer.used - written);
      if (!result.bytesWritten) throw new Error("Short instance-spool write");
      written += result.bytesWritten;
    }
    writer.used = 0;
  }
  async finish() {
    for (const writer of this.active.values()) await this.flush(writer);
    for (const group of this.groups.values()) group.sha256 = group.hash.digest("hex");
    await this.close();
  }
  async close() {
    this.closed = true;
    const results = await Promise.allSettled([...this.active.values()].map(writer => writer.file.close()));
    this.active.clear();
    const failed = results.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  async *pages(group) {
    if (!this.closed || !group.sha256 || (await stat(group.path)).size !== group.count * ROW_BYTES)
      throw new Error("Instance spool not sealed or extent changed");
    const file = await open(group.path, "r"), hash = createHash("sha256");
    try {
      const buffer = Buffer.alloc(PAGE_ROWS * ROW_BYTES);
      for (let first = 0; first < group.count; first += PAGE_ROWS) {
        this.signal?.throwIfAborted();
        const count = Math.min(PAGE_ROWS, group.count - first), bytes = count * ROW_BYTES;
        for (let read = 0; read < bytes;) {
          const result = await file.read(buffer, read, bytes - read, first * ROW_BYTES + read);
          if (!result.bytesRead) throw new Error("Short instance spool");
          read += result.bytesRead;
        }
        hash.update(buffer.subarray(0, bytes));
        const ids = new Uint32Array(count), flags = new Uint32Array(count), matrices = new Float32Array(count * 16);
        for (let row = 0; row < count; row++) {
          const at = row * ROW_BYTES;
          ids[row] = buffer.readUInt32LE(at); flags[row] = buffer.readUInt32LE(at + 4);
          for (let axis = 0; axis < 16; axis++) matrices[row * 16 + axis] = buffer.readFloatLE(at + 8 + axis * 4);
        }
        yield { ids, flags, matrices, count };
      }
      if (hash.digest("hex") !== group.sha256) throw new Error("Instance spool digest changed");
    } finally { await file.close(); }
  }
}
