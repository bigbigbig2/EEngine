import { open, readFile, mkdir, writeFile, rename, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readInstanceProduct } from "../../../engine/.test-dist/assets/InstanceProduct.js";

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const releaseDirectory = resolve(process.env.ZORAH_RELEASE_DIR ?? join(repo, ".local/zorah-capacity-fix-20261104/release"));
export const indexDirectory = join(repo, ".local/demo/zorah-virtual-geometry");
export const indexPath = join(indexDirectory, "stream-index.json");
const schema = "zorah-stream-index-v1";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

/** Generates bounds/admission hints only. Runtime products remain authenticated
 * by the production loader; this directory neither cooks nor copies payloads. */
export async function prepareIndex() {
  const root = JSON.parse(await readFile(join(releaseDirectory, "release.json"), "utf8"));
  try {
    const prior = JSON.parse(await readFile(indexPath, "utf8"));
    if (prior.schema === schema && prior.releaseId === root.releaseId) {
      console.log(`Zorah spatial index ready (${prior.parts.length} blocks, existing release).`);
      return prior;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  console.log("Preparing Zorah bounds from existing product tables; no geometry cook.");
  const compiler = JSON.parse(await readFile(join(releaseDirectory, "compiler-release.json"), "utf8"));
  if (compiler.root.releaseId !== root.releaseId) throw new Error("Compiler receipt does not match release");
  const rows = new Map(compiler.rows.map(row => [row.id, row]));
  const handles = new Map(), windows = new Map();
  let cached = 0, readBytes = 0;
  const windowBytes = 1024 * 1024;
  async function range(row, at = 0, size = row.bytes) {
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(size) || at < 0 || size < 1 || at + size > row.bytes) {
      throw new Error("Index range exceeds release blob");
    }
    const result = Buffer.alloc(size);
    let copied = 0;
    while (copied < size) {
      const absolute = Number(BigInt(row.offset)) + at + copied;
      const start = Math.floor(absolute / windowBytes) * windowBytes;
      const key = `${row.uri}/${start}`;
      let bytes = windows.get(key);
      if (!bytes) {
        while (cached + windowBytes > 64 * 1024 ** 2 && windows.size) {
          const first = windows.keys().next().value;
          cached -= windows.get(first).length;
          windows.delete(first);
        }
        let file = handles.get(row.uri);
        if (!file) {
          if (handles.size >= 32) {
            const first = handles.keys().next().value;
            await handles.get(first).close();
            handles.delete(first);
          }
          file = await open(join(releaseDirectory, row.uri), "r");
          handles.set(row.uri, file);
        }
        bytes = Buffer.alloc(Math.min(windowBytes, Number(BigInt(row.objectBytes)) - start));
        let used = 0;
        while (used < bytes.length) {
          const next = await file.read(bytes, used, bytes.length - used, start + used);
          if (!next.bytesRead) throw new Error("Truncated release shard");
          used += next.bytesRead;
        }
        readBytes += bytes.length;
        windows.set(key, bytes);
        cached += bytes.length;
      }
      const offset = absolute - start, take = Math.min(size - copied, bytes.length - offset);
      bytes.copy(result, copied, offset, offset + take);
      copied += take;
    }
    return result;
  }
  async function blob(id) {
    const row = rows.get(id);
    if (!row || row.bytes > 8 * 1024 ** 2) throw new Error("Index product exceeds bounds");
    const bytes = await range(row);
    if (hash(bytes) !== id) throw new Error("Index input hash mismatch");
    return bytes;
  }
  const json = async id => JSON.parse(await blob(id));
  const models = [], parts = [];
  try {
    for (const [modelIndex, id] of compiler.sceneProduct.models.entries()) {
      const model = await json(id), geometry = await json(model.geometry);
      const row = rows.get(geometry.metadata), header = await range(row, 0, 256);
      if (header.readUInt32LE(8) !== 5 || header.readBigUInt64LE(128) !== BigInt(row.bytes)) {
        throw new Error("Unexpected geometry metadata header");
      }
      const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      let triangles = 0;
      for (const domain of model.domains) {
        const record = await range(row, Number(header.readBigUInt64LE(72)) + domain.asset * 128, 128);
        for (let axis = 0; axis < 3; axis++) {
          bounds[axis] = Math.min(bounds[axis], record.readFloatLE(48 + axis * 4));
          bounds[axis + 3] = Math.max(bounds[axis + 3], record.readFloatLE(60 + axis * 4));
        }
        triangles += record.readUInt32LE(104);
      }
      models.push({ geometry: model.geometry, metadataBytes: row.bytes, bounds, triangles });
      if (modelIndex % 128 === 0) console.log(`Bounds ${modelIndex + 1}/${compiler.sceneProduct.models.length}; read ${(readBytes / 1024 ** 2).toFixed(0)} MiB`);
    }
    const cells = [];
    for (const page of compiler.sceneProduct.cellPages) cells.push(...await json(page));
    for (const [cellIndex, entry] of cells.entries()) {
      const cell = await json(entry.blob);
      for (const [block, item] of cell.blocks.entries()) {
        const input = readInstanceProduct(await blob(item.blob));
        const local = models[item.model].bounds;
        const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        for (let row = 0; row < input.ids.length; row++) {
          for (let corner = 0; corner < 8; corner++) {
            const xyz = [0, 1, 2].map(axis => local[axis + ((corner & (1 << axis)) ? 3 : 0)]);
            for (let axis = 0; axis < 3; axis++) {
              const at = row * 16;
              const v = input.matrices[at + axis] * xyz[0] + input.matrices[at + 4 + axis] * xyz[1] + input.matrices[at + 8 + axis] * xyz[2] + input.matrices[at + 12 + axis];
              bounds[axis] = Math.min(bounds[axis], v);
              bounds[axis + 3] = Math.max(bounds[axis + 3], v);
            }
          }
        }
        if (input.ids.length !== item.count || !bounds.every(Number.isFinite)) throw new Error("Invalid block coverage/bounds");
        parts.push({ cell: cellIndex, block, model: item.model, count: item.count, bounds });
      }
    }
    if (parts.reduce((n, part) => n + part.count, 0) !== compiler.sceneProduct.placements) {
      throw new Error("Spatial index omits placements");
    }
    const value = {
      schema, releaseId: root.releaseId,
      packageBytes: compiler.uniqueBytes + Object.values(root.locatorPages).reduce((n, p) => n + p.bytes, 0) + (await stat(join(releaseDirectory, "release.json"))).size,
      sourceTriangles: compiler.sceneProduct.sourceTriangles, placements: compiler.sceneProduct.placements,
      cells, models, parts
    };
    await mkdir(indexDirectory, { recursive: true });
    await writeFile(indexPath + ".partial", JSON.stringify(value));
    await rename(indexPath + ".partial", indexPath);
    console.log(`Spatial index ready: ${models.length} models, ${parts.length} blocks, ${value.placements} complete placements.`);
    return value;
  } finally {
    await Promise.all([...handles.values()].map(file => file.close()));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareIndex();
}
