import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, open, stat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { readAssembledOfflineGeometry } from "../../tools/offline-assembled-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { hashFile } from "../../tools/asset-compiler-store.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";
import { verifyAssetRelease } from "../../tools/offline-release-verifier.mjs";
import { createReleaseReader } from "../../tools/offline-release-reader.mjs";
import { readInstanceProduct } from "../../.test-dist/assets/InstanceProduct.js";
import { OfflineInstanceSpool } from "../../tools/offline-instance-spool.mjs";

async function fixture(count, primitives = 1) {
  const root = await mkdtemp(join(tmpdir(), "offline-placement-stream-"));
  const input = join(root, "scene.gltf"), output = join(root, "out"), cas = join(root, "cas");
  const bin = Buffer.alloc(36 + count * 12);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((n, i) => bin.writeFloatLE(n, i * 4));
  for (let i = 0; i < count; i++) {
    bin.writeFloatLE((i % 128) * .25, 36 + i * 12);
    bin.writeFloatLE((Math.floor(i / 128) % 128) * .25, 40 + i * 12);
  }
  await writeFile(join(root, "mesh.bin"), bin);
  const document = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, matrix: [1, 0, 0, 0, .25, 1, 0, 0, 0, 0, -2, 0, 10, 20, 30, 1],
      extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } } }],
    extensionsUsed: ["EXT_mesh_gpu_instancing"],
    buffers: [{ uri: "mesh.bin", byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: count * 12 }],
    accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3,
      min: [0, 0, 0], max: [1, 1, 0] }, { bufferView: 1, type: "VEC3", componentType: 5126, count }],
    meshes: [{ primitives: Array.from({ length: primitives }, () => ({ attributes: { POSITION: 0 } })) }] };
  await writeFile(input, JSON.stringify(document));
  return { root, input, output, cas };
}

function checkMatrix(matrix, offset, ordinal) {
  const x = (ordinal % 128) * .25, y = (Math.floor(ordinal / 128) % 128) * .25;
  assert.deepEqual(Array.from(matrix.slice(offset, offset + 16)),
    [1, 0, 0, 0, .25, 1, 0, 0, 0, 0, -2, 0, 10 + x + .25 * y, 20 + y, 30, 1]);
}

test("1114999 placements cross both former caps and publish exact paged instances without source arrays", async (t) => {
  const count = 1114999, f = await fixture(count), started = performance.now();
  const metrics = { schema: "offline-placement-capacity-v1", fixture: f.root, count, stages: {} };
  let peakHeap = 0, peakRss = 0;
  const sample = () => { const m = process.memoryUsage(); peakHeap = Math.max(peakHeap, m.heapUsed);
    peakRss = Math.max(peakRss, m.rss); };
  const timer = setInterval(sample, 20);
  t.after(() => clearInterval(timer));
  const catalog = await readOfflineCatalog(f.input);
  t.after(() => catalog.close());
  assert.equal(catalog.placements.length, count);
  assert.equal(Array.isArray(catalog.placements), false);
  let seen = 0;
  for await (const p of catalog.placements) {
    assert.equal(p.node, 0); assert.equal(p.mesh, 0); assert.equal(p.ordinal, seen);
    checkMatrix(p.transform, 0, seen++);
  }
  assert.equal(seen, count);
  metrics.stages.catalogAndReconcileMs = performance.now() - started;
  const options = { ...f, catalog, workers: 1, memoryLimit: 1024 ** 3, assemblyMemoryBudget: 1024 ** 3 };
  const compiled = await compileOfflineGeometry(options);
  assert.equal(compiled.jobs.length, 1);
  assert.equal(compiled.sourceTriangles, 1);
  assert.equal(compiled.modelPlacements.length, count);
  assert.equal(Array.isArray(compiled.modelPlacements), false);
  const restore = { ...options, cookerHash: await hashFile(NATIVE_COOKER_PATH) };
  const restored = await readAssembledOfflineGeometry(restore);
  assert.equal(restored.modelPlacements.length, count);
  metrics.stages.geometryAndRestoreMs = performance.now() - started - metrics.stages.catalogAndReconcileMs;
  const result = await compileAssetRelease({ ...options, compiled: restored });
  const closure = await verifyAssetRelease(f.output);
  const read = createReleaseReader(f.output, closure.rows, { maxCachedBytes: 4 * 1024 ** 2 });
  const json = async id => JSON.parse(new TextDecoder().decode(await read(id, 8 * 1024 ** 2)));
  const scene = await json(closure.root.scene);
  assert.equal(scene.sourcePlacements, count); assert.equal(scene.placements, count);
  const identities = new Uint8Array(count);
  let published = 0, blocks = 0;
  for (const page of scene.cellPages) for (const cell of await json(page)) {
    for (const block of (await json(cell.blob)).blocks) {
      assert(block.count > 0 && block.count <= 4096);
      const rows = readInstanceProduct(await read(block.blob, 4 * 1024 ** 2));
      for (let row = 0; row < rows.ids.length; row++) {
        const id = rows.ids[row];
        assert(id < count); assert.equal(identities[id], 0); identities[id] = 1;
        assert.equal(rows.flags[row], 7);
        checkMatrix(rows.matrices, row * 16, id);
        published++;
      }
      blocks++;
    }
  }
  assert.equal(published, count); assert(identities.every(n => n === 1));
  // Equal-length identity tampering cannot be hidden by updating the JSONL hash.
  const map = join(f.output, "source-map.jsonl"), handle = await open(map, "r+");
  const first = Buffer.alloc(128); await handle.read(first, 0, first.length, 0);
  const at = first.indexOf(Buffer.from('"id":0')) + 5;
  assert(at >= 5); await handle.write(Buffer.from("1"), 0, 1, at); await handle.close();
  const receiptPath = join(f.output, "source-map.json"), receipt = JSON.parse(await readFile(receiptPath));
  receipt.sha256 = await hashFile(map); await writeFile(receiptPath, JSON.stringify(receipt));
  await assert.rejects(readAssembledOfflineGeometry(restore), /placement coverage/);
  assert.equal(JSON.parse(await readFile(join(f.output, "release.json"))).releaseId, result.root.releaseId);
  sample();
  Object.assign(metrics, { status: "passed", published, blocks, sourceSpoolBytes: count * 80,
    modelSpoolBytes: count * 72, sourceMapBytes: (await stat(map)).size,
    releaseBytes: [...closure.files.values()].reduce((sum, file) => sum + file.bytes, 0),
    releaseId: result.root.releaseId, wallMs: performance.now() - started,
    nodePeakSampledHeapBytes: peakHeap, nodePeakSampledRssBytes: peakRss,
    nativeProcessPeak: "not sampled by this Node test; not a forest Cook or GPU measurement" });
  const report = resolve(".local/pine-forest/placement-capacity-result.json");
  await mkdir(resolve(".local/pine-forest"), { recursive: true });
  await writeFile(report, JSON.stringify(metrics, null, 2) + "\n");
  console.log(JSON.stringify(metrics));
});

test("nine domains expand stable identities into multiple Models; canceled and closed sessions reject", async (t) => {
  const f = await fixture(5, 9), catalog = await readOfflineCatalog(f.input);
  t.after(() => catalog.close());
  const compiled = await compileOfflineGeometry({ ...f, catalog, workers: 1 });
  assert.equal(compiled.prototypes.length, 2);
  const rows = await Array.fromAsync(compiled.modelPlacements);
  assert.equal(rows.length, 10);
  assert.deepEqual(rows.map(p => [p.ordinal, p.prototype]),
    Array.from({ length: 5 }, (_, ordinal) => [[ordinal, 0], [ordinal, 1]]).flat());
  const abort = new AbortController(); abort.abort(new Error("cancel catalog"));
  await assert.rejects(readOfflineCatalog(f.input, { signal: abort.signal }), /cancel catalog/);
  const reading = compiled.modelPlacements[Symbol.asyncIterator]();
  assert.equal((await reading.next()).done, false);
  await catalog.close();
  await assert.rejects(reading.next(), /closed/);
  await assert.rejects(Array.fromAsync(catalog.placements), /closed/);
  const midway = new AbortController(), cancelable = await readOfflineCatalog(f.input, { signal: midway.signal });
  try {
    const reader = cancelable.placements[Symbol.asyncIterator]();
    assert.equal((await reader.next()).done, false);
    midway.abort(new Error("cancel mid-page"));
    await assert.rejects(reader.next(), /cancel mid-page/);
  } finally { await cancelable.close(); }
  const standalone = await compileOfflineGeometry({ ...f, output: join(f.root, "standalone"), workers: 1 });
  assert.equal((await Array.fromAsync(standalone.modelPlacements)).length, 10,
    "standalone output outlives its internal Catalog lease");
});

test("cell spool evicts bounded writers, preserves F32 rows and rejects changed or incomplete spills", async () => {
  const root = await mkdtemp(join(tmpdir(), "offline-spool-eviction-")), spool = new OfflineInstanceSpool(root);
  const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let id = 0; id < 60; id++) {
    const key = String(id % 20);
    await spool.append(key, key, 0, { id, flags: 7, matrix }, [0, 0, 0, 1, 1, 1]);
    assert(spool.active.size <= 16);
  }
  await spool.finish();
  for (const [key, group] of spool.groups) {
    const pages = await Array.fromAsync(spool.pages(group));
    assert.deepEqual(Array.from(pages[0].ids), [Number(key), Number(key) + 20, Number(key) + 40]);
  }
  const group = spool.groups.values().next().value, file = await open(group.path, "r+");
  await file.write(Buffer.from([9]), 0, 1, 0); await file.close();
  await assert.rejects(Array.fromAsync(spool.pages(group)), /digest changed/);
  const aborted = new AbortController(), other = new OfflineInstanceSpool(join(root, "canceled"), aborted.signal);
  await other.append("a", "a", 0, { id: 0, flags: 7, matrix }, [0, 0, 0, 1, 1, 1]);
  aborted.abort(new Error("cancel spill"));
  await assert.rejects(other.finish(), /cancel spill/);
  await other.close();
  await assert.rejects(Array.fromAsync(other.pages(other.groups.get("a"))), /not sealed/);
});
