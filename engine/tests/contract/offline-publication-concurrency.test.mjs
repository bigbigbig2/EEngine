import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { AssetCompilerStore, contentHash } from '../../tools/asset-compiler-store.mjs';
import { mapOfflineWork } from '../../tools/offline-work.mjs';
import { planAssetRelease, verifyAssetRelease } from '../../tools/asset-package-planner.mjs';
import { compileOfflineGeometry, prepareOfflineGeometry } from '../../tools/compile-offline-geometry.mjs';
import { readAssembledOfflineGeometry } from '../../tools/offline-assembled-geometry.mjs';
import { readOfflineCatalog } from '../../tools/offline-asset-catalog.mjs';
import { compileAssetRelease } from '../../tools/compile-asset-release.mjs';
import { verifyOfflineScene } from '../../tools/verify-offline-scene.mjs';
import { accountAssetRelease } from '../../tools/asset-release-accounting.mjs';
import { createReleaseReader } from '../../tools/offline-release-reader.mjs';
import { offlineSemanticFixture } from '../helpers/offline-semantic-fixture.mjs';
import { AssetReleaseScene } from '../../.test-dist/loaders/loadAssetRelease.js';
import { Scene } from '../../.test-dist/scene/Scene.js';
import { readBlob } from '../../tools/asset-release-accounting.mjs';

test('bounded byte CAS snapshots input, deduplicates concurrent writes and rejects corrupt hits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'offline-byte-cas-')), store = new AssetCompilerStore(root);
  const source = Buffer.from('original bytes'), original = Buffer.from(source);
  const pending = store.putBytes(source); source.fill(0);
  const result = await pending;
  assert.equal(result.id, contentHash(original));
  assert.deepEqual(await readFile((await store.extent(result.id, result.bytes)).path), original);
  const many = await Promise.all(Array.from({ length: 13 }, () => store.putBytes(original)));
  assert.ok(many.every(value => value.id === result.id));
  const path = (await store.extent(result.id, result.bytes)).path;
  await writeFile(path, Buffer.alloc(original.length));
  await assert.rejects(store.putBytes(original), /Corrupt CAS/);
  const abort = new AbortController(); abort.abort(new Error('cancel bytes'));
  await assert.rejects(new AssetCompilerStore(root, abort.signal).putBytes(original), /cancel bytes/);
  await assert.rejects(store.putBytes(new Uint8Array(64 * 1024 ** 2 + 1)), /admission/);
});

test('bounded ordered work drains siblings and stops admission after failure', async () => {
  let active = 0, peak = 0, finished = 0;
  const values = await mapOfflineWork([3, 2, 1], 3, async value => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, value * 4)); active--; return value * 2; });
  assert.deepEqual(values, [6, 4, 2]); assert.equal(peak, 3);
  await assert.rejects(mapOfflineWork([0, 1, 2, 3], 2, async value => { if (value === 0) { await new Promise(r => setTimeout(r, 3)); throw new Error('fixture failure'); } await new Promise(r => setTimeout(r, 15)); finished++; }), /fixture failure/);
  assert.equal(finished, 1, 'the started sibling is drained; pending tasks never run');
});

async function simpleRecords(store) {
  const material = await store.putBytes(Buffer.from(JSON.stringify({ schema: 'eengine-material-product-v1', bindings: [] })));
  const scene = await store.putBytes(Buffer.from(JSON.stringify({ schema: 'eengine-scene-product-v1', material: material.id, images: [], models: [], cellPages: [] })));
  return { scene: scene.id, blobs: [{ ...material, kind: 'material', priority: 0 }, { ...scene, kind: 'scene', priority: 0 }] };
}

test('durable CAS slices and standalone blobs produce identical release bytes; mutation cannot publish', async () => {
  const root = await mkdtemp(join(tmpdir(), 'offline-slices-')), store = new AssetCompilerStore(join(root, 'cas'));
  const values = [Buffer.alloc(4 * 1024 ** 2 + 17, 31), Buffer.alloc(131, 73)];
  values[0].set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 4 * 1024 ** 2 - 3);
  const parent = await store.putBytes(Buffer.concat([Buffer.alloc(19), ...values]));
  const admitted = await store.admitPackedSource(parent);
  assert.throws(() => store.registerSlice({ ...admitted }, contentHash(values[0]), values[0].length, 19n), /Invalid/);
  assert.throws(() => store.registerSlice(admitted, contentHash(values[0]), values[0].length, BigInt(parent.bytes)), /Invalid/);
  const records = await simpleRecords(store); let offset = 19n;
  for (const value of values) { records.blobs.push({ ...store.registerSlice(admitted, contentHash(value), value.length, offset), kind: 'geometry', priority: 1 }); offset += BigInt(value.length); }
  const a = await planAssetRelease({ output: join(root, 'sliced'), store, ...records, shardBytes: 8 * 1024 ** 2, ioConcurrency: 4 });
  const other = new AssetCompilerStore(join(root, 'physical-cas')), physical = await simpleRecords(other);
  for (const value of values) physical.blobs.push({ ...await other.putBytes(value), kind: 'geometry', priority: 1 });
  const b = await planAssetRelease({ output: join(root, 'physical'), store: other, ...physical, shardBytes: 8 * 1024 ** 2, ioConcurrency: 1 });
  assert.equal(a.root.releaseId, b.root.releaseId);
  const closure = await verifyAssetRelease(join(root, 'sliced'));
  const reader = createReleaseReader(join(root, 'sliced'), closure.rows, { maxCachedBytes: 4 * 1024 ** 2 });
  assert.deepEqual(await reader(contentHash(values[0]), 8 * 1024 ** 2), new Uint8Array(values[0]));
  assert.deepEqual(await reader(contentHash(values[0]), 8 * 1024 ** 2, 4 * 1024 ** 2 - 3, 12), new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
  for (const [uri, file] of closure.files) assert.deepEqual(await readFile(join(root, 'sliced', uri)), await readFile(join(root, 'physical', uri)));
  assert.deepEqual(await readFile(join(root, 'sliced', 'release.json')), await readFile(join(root, 'physical', 'release.json')));
  const before = await readFile(join(root, 'sliced', 'release.json'));
  const pack = (await store.extent(parent.id, parent.bytes)).path, corrupt = await readFile(pack); corrupt[20] ^= 1; await writeFile(pack, corrupt);
  await assert.rejects(planAssetRelease({ output: join(root, 'sliced'), store, ...records, shardBytes: 8 * 1024 ** 2, ioConcurrency: 4 }), /CAS changed/);
  assert.deepEqual(await readFile(join(root, 'sliced', 'release.json')), before, 'root remains the previous complete release');
});

let scenePromise;
async function geometryScene() {
  return scenePromise ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), 'offline-publish-workers-')), input = join(root, 'scene.glb'), cas = join(root, 'cas'), output = join(root, 'serial');
    await writeFile(input, offlineSemanticFixture({
      edit(document, accessor) {
        const template = document.meshes[0].primitives[0];
        document.meshes[0].primitives = Array.from({ length: 13 }, (_, i) => ({
          ...template, material: i % 3,
          attributes: { ...template.attributes, POSITION: accessor(new Float32Array([0, 0, i, 1, 0, i, 0, 1, i]), 'VEC3') }
        }));
      }
    }).glb);
    const catalog = await readOfflineCatalog(input);
    const checkpoint = await prepareOfflineGeometry({ input, catalog, cas, output, prototypeTargetBytes: 1 });
    const compiled = await compileOfflineGeometry({ input, catalog, cas, output, prototypeTargetBytes: 1 });
    const serial = await compileAssetRelease({ output, compiled, catalog, cas, publicationConcurrency: 1 });
    const parallelOutput = join(root, 'parallel');
    const parallel = await compileAssetRelease({ output: parallelOutput, compiled, catalog, cas, publicationConcurrency: 4 });
    assert.equal(serial.root.releaseId, parallel.root.releaseId);
    const closure = await verifyAssetRelease(output);
    for (const [uri] of closure.files) assert.deepEqual(await readFile(join(output, uri)), await readFile(join(parallelOutput, uri)));
    return { root, input, cas, output, catalog, compiled, parallelOutput, closure, checkpoint, serial };
  })();
}

test('cell ranges preserve full stable coverage, reject overlap and escaped ranges, and retire independently', async () => {
  const f = await geometryScene(), originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const bytes = await readFile(join(f.output, new URL(input).pathname));
    const range = new Headers(init?.headers).get('Range');
    if (!range) return new Response(bytes);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match);
    const begin = Number(match[1]), end = Number(match[2]);
    return new Response(bytes.subarray(begin, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${begin}-${end}/${bytes.length}`, 'Content-Length': String(end - begin + 1) }
    });
  };
  let source;
  try {
    source = await AssetReleaseScene.open('https://fixture.test/release.json');
    const scene = new Scene(), ids = new Set(), attached = [];
    for await (const cell of source.cells()) {
      const product = JSON.parse(await readBlob(f.output, f.serial.rows, cell.blob));
      await assert.rejects(source.activateCellRange(cell, product.blocks.length, 1, scene), /escapes/);
      await assert.rejects(source.activateCellRange(cell, 0, 0, scene), /1\.\.32/);
      for (let block = 0; block < product.blocks.length; block++) {
        const key = await source.activateCellRange(cell, block, 1, scene);
        attached.push(key);
        for (const placement of source.placements(key)) {
          assert.ok(!ids.has(placement.sourceId));
          ids.add(placement.sourceId);
        }
      }
      const before = source.evidence().instances;
      await assert.rejects(source.activateCellRange(cell, 0, Math.min(2, product.blocks.length), scene), /collision|already/);
      assert.equal(source.evidence().instances, before);
    }
    assert.equal(ids.size, f.compiled.modelPlacements.length);
    assert.equal(source.evidence().instances, ids.size);
    const first = attached.shift(), retired = source.placements(first).length;
    source.deactivateCell(first);
    assert.equal(source.evidence().instances, ids.size - retired);
    assert.equal(source.placements(first).length, 0);
    for (const key of attached) source.deactivateCell(key);
    assert.equal(source.evidence().instances, 0);
    const cell = (await source.cells().next()).value;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(source.activateCellRange(cell, 0, 1, scene, controller.signal));
    const key = await source.activateCellRange(cell, 0, 1, scene);
    assert.ok(source.placements(key).length > 0);
    source.deactivateCell(key);
    const directory = JSON.parse(await readBlob(f.output, f.serial.rows, cell.blob));
    const selection = Array.from({ length: Math.min(2, directory.blocks.length) }, (_, i) => i);
    const batch = await source.activateCellBlocks(cell, [...selection].reverse(), scene);
    const count = selection.reduce((sum, index) => sum + directory.blocks[index].count, 0);
    assert.equal(source.placements(batch).length, count);
    assert.throws(() => source.deactivateCellBlocks(batch, [directory.blocks.length]), /undeclared/);
    source.deactivateCellBlocks(batch, [0]);
    assert.equal(source.placements(batch).length, count - directory.blocks[0].count);
    const replacement = await source.activateCellBlocks(cell, [0], scene);
    assert.equal(source.evidence().instances, count);
    source.deactivateCell(replacement);
    source.deactivateCell(batch);
    assert.equal(source.evidence().instances, 0);
  } finally {
    await source?.close();
    globalThis.fetch = originalFetch;
  }
});

test('publication concurrency preserves all runtime bytes; real CPU workers match original full verifier', async () => {
  const f = await geometryScene(), threads = new Set();
  const one = await verifyOfflineScene(f.output, { workers: 1 });
  const many = await verifyOfflineScene(f.parallelOutput, { workers: 13, onProgress: event => { if (event.worker) threads.add(event.worker); } });
  assert.deepEqual(many, one); assert.equal(many.leafTriangles, f.compiled.sourceTriangles);
  assert.equal(threads.size, 13, 'the declared 13-worker profile runs on 13 distinct real threads');
  const reference = fileURLToPath(new URL('../helpers/offline-verifier-oracle.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [reference, f.output], { windowsHide: true, maxBuffer: 8 * 1024 ** 2 });
  assert.deepEqual(many, JSON.parse(stdout));
});

test('parallel complete size accounting matches serial; cancelled worker pool permits full retry', async () => {
  const f = await geometryScene();
  const one = await accountAssetRelease(f.output, { workers: 1, producerEvidence: f.compiled });
  const many = await accountAssetRelease(f.output, { workers: 13, producerEvidence: f.compiled });
  assert.deepEqual(many, one); assert.equal(many.geometry.sourceTriangles, f.compiled.sourceTriangles);
  const controller = new AbortController();
  await assert.rejects(verifyOfflineScene(f.output, { workers: 13, signal: controller.signal, onProgress: event => { if (event.phase === 'verify-geometry' && event.productsCompleted > 0) controller.abort(new Error('cancel worker fixture')); } }), /cancel worker fixture/);
  assert.equal((await verifyOfflineScene(f.output, { workers: 13 })).leafTriangles, f.compiled.sourceTriangles);
});

test('assembled publication restore reproduces the full compiler dictionary without Native rebuild', async () => {
  const f = await geometryScene();
  const options = {
    output: f.output, cas: f.cas, catalog: { ...f.catalog, semanticInput() { assert.fail('publication restore cannot reimport geometry'); } },
    checkpoint: f.checkpoint, cookerHash: f.checkpoint.cookerHash, prototypeTargetBytes: 1
  };
  assert.deepEqual(await readAssembledOfflineGeometry(options), f.compiled);
  const path = join(f.output, 'geometry-cook.json'), original = await readFile(path);
  const bad = JSON.parse(original); bad.jobs[0].lodBlob = '0'.repeat(64); await writeFile(path, JSON.stringify(bad));
  try { await assert.rejects(readAssembledOfflineGeometry(options), /mismatch/); }
  finally { await writeFile(path, original); }
  const sourceMap = join(f.output, 'source-map.json'), saved = await readFile(sourceMap), wrong = JSON.parse(saved); wrong.placements.pop(); await writeFile(sourceMap, JSON.stringify(wrong));
  try { await assert.rejects(readAssembledOfflineGeometry(options), /placement coverage/); }
  finally { await writeFile(sourceMap, saved); }
});
