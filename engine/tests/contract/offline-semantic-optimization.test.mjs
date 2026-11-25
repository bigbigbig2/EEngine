import assert from "node:assert/strict";
import test, { after } from "node:test";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import { NativeCookerPool } from "../../tools/native-cooker-pool.mjs";
import { CookedDedicatedWorker } from "../helpers/cooked-dedicated-worker.mjs";
import { cookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
globalThis.Worker = CookedDedicatedWorker;
after(() => cookedAssetPreparation().dispose());
import { mkdtemp, readFile, writeFile, stat, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineSemanticFixture } from "../helpers/offline-semantic-fixture.mjs";
import { readOfflineCatalog, runNative } from "../../tools/offline-asset-catalog.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { readBlob } from "../../tools/asset-release-accounting.mjs";
import { AssetReleaseScene } from "../../.test-dist/loaders/loadAssetRelease.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { repackAssetRelease } from "../../tools/repack-asset-release.mjs";
import { composeAssetReleases } from "../../tools/compose-asset-releases.mjs";
import { geometryLivenessFixture } from "../helpers/geometry-liveness-fixture.mjs";
import { installGeometryZstdNodeHost } from "../helpers/geometry-zstd-node-host.mjs";
import {
  openOegPackV6,
  MemoryRangeReadablePackV6,
  decodeOegPackPageV5
} from "../../.test-dist/assets/OegPackV6.js";
import {
  decodeGroupHeaderV4,
  decodeMeshletHeaderV4,
  OEGPACK_V4_MESHLET_HEADER_BYTES
} from "../../.test-dist/assets/GeometryAbiV4.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
installGeometryZstdNodeHost();

const root = await mkdtemp(join(tmpdir(), "offline-semantic-"));
async function compile(name, options = {}) {
  const input = join(root, `${name}.glb`),
    output = join(root, name);
  await writeFile(input, offlineSemanticFixture(options).glb);
  const catalog = await readOfflineCatalog(input);
  const compiled = await compileOfflineGeometry({ input, output, catalog, cas: join(root, "cas"), ...(options?.packFormat ? { packFormat: options.packFormat } : {}) });
  return { input, output, catalog, compiled };
}

test("compatible primitive tasks publish one prototype/model and 100 exact logical placements with three slots", async () => {
  const { output, compiled, catalog } = await compile("prototype");
  assert.equal(catalog.tasks.length, 3);
  assert.equal(compiled.prototypes.length, 1);
  assert.equal(compiled.packs.length, 1);
  assert.equal(compiled.assets.length, 3, "independent query/hierarchy/culling domains survive");
  const release = await compileAssetRelease({ output, compiled, catalog, cas: join(root, "cas") });
  const sceneProduct = JSON.parse(await readBlob(output, release.rows, release.root.scene));
  assert.equal(sceneProduct.models.length, 1);
  assert.equal(sceneProduct.placements, 100);
  const model = JSON.parse(await readBlob(output, release.rows, sceneProduct.models[0]));
  assert.equal(model.schema, "eengine-model-product-v2");
  assert.deepEqual(model.materials, [0, 1, 2]);
  assert.deepEqual(
    model.domains.map((d) => d.source),
    [0, 1, 2]
  );
  assert.deepEqual(
    model.domains.map((d) => d.slot),
    [0, 1, 2]
  );
  const repacked = await repackAssetRelease(output, join(root, "repacked"), {
    cas: join(root, "cas"),
    shardBytes: 16384,
    trace: release.rows.filter((row) => row.kind === "geometry").map((row) => row.id)
  });
  assert.equal(repacked.root.scene, release.root.scene);
  assert.deepEqual(repacked.rows.map((row) => row.id).sort(), release.rows.map((row) => row.id).sort());
  await assert.rejects(
    repackAssetRelease(output, join(root, "wrong-trace"), {
      cas: join(root, "cas"),
      trace: { schema: "eengine-asset-access-trace-v1", scene: "0".repeat(64), events: [] }
    }),
    /trace schema\/scene/
  );
  const trace = {
    schema: "eengine-asset-access-trace-v1",
    scene: release.root.scene,
    events: release.rows
      .filter((row) => row.kind === "geometry")
      .map((row, index) => ({ ids: [row.id], startedMs: index, priority: 1, cacheHit: false }))
  };
  const tracedCompile = await compileAssetRelease({
    output,
    compiled,
    catalog,
    cas: join(root, "cas"),
    trace,
    layout: "trace"
  });
  assert.equal(tracedCompile.root.scene, release.root.scene);
  assert.deepEqual(tracedCompile.rows.map((row) => row.id).sort(), release.rows.map((row) => row.id).sort());
  const composed = await composeAssetReleases([output, output], join(root, "composed"));
  const combined = JSON.parse(await readBlob(join(root, "composed"), composed.rows, composed.root.scene));
  assert.equal(combined.placements, 200);
  const secondModel = JSON.parse(await readBlob(join(root, "composed"), composed.rows, combined.models[1]));
  assert.deepEqual(secondModel.materials, [3, 4, 5]);
  assert.deepEqual(
    secondModel.domains.map((domain) => domain.source),
    [0, 1, 2]
  );
  assert.equal(composed.rows.filter((row) => row.kind === "geometry-product").length, 1);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input),
      bytes = await readFile(join(output, url.pathname));
    const range = new Headers(init?.headers).get("Range");
    if (!range) return new Response(bytes);
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    return new Response(bytes.subarray(begin, end + 1), {
      status: 206,
      headers: {
        "Content-Range": `bytes ${begin}-${end}/${bytes.length}`,
        "Content-Length": String(end - begin + 1)
      }
    });
  };
  let content;
  try {
    content = await AssetReleaseScene.open("https://fixture.test/release.json");
    const scene = new Scene();
    for await (const cell of content.cells()) await content.activateCell(cell, scene);
    assert.equal(content.evidence().instances, 100);
    let rows = 0;
    for (const source of scene.sources) {
      const snapshot = source.snapshot();
      rows += snapshot.ids.length;
      for (const asset of snapshot.models) {
        assert.equal(asset.definition.primitives.length, 3);
        assert.equal(asset.definition.materials.length, 3);
        await asset.whenContentReady();
      }
    }
    assert.equal(rows, 100);
    assert.deepEqual(
      content.materials.map((material) => material.diffuse_color.toArray().slice(0, 3)),
      [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1]
      ]
    );
  } finally {
    await content?.close();
    globalThis.fetch = originalFetch;
  }
});

test("dead UV1 and unconsumed authored tangent converge before canonical hash, weld and LOD; live UV1 does not", async () => {
  const a = await compile("dead-a", { uv1: 0, tangent: 1 });
  const b = await compile("dead-b", { uv1: 0.375, tangent: -1 });
  assert.deepEqual(
    a.compiled.jobs.map((j) => j.semanticGeometryHash),
    b.compiled.jobs.map((j) => j.semanticGeometryHash)
  );
  assert.deepEqual(a.compiled.packs, b.compiled.packs);
  assert.ok(
    b.compiled.jobs.every(
      (j) => j.reused && j.importExecutions === 1 && j.lodExecutions === 0
    )
  );
  const tangentOnly = await compile("dead-tangent-only", { uv1: 0, tangent: -1 });
  assert.deepEqual(
    tangentOnly.compiled.jobs.map((job) => job.semanticGeometryHash),
    a.compiled.jobs.map((job) => job.semanticGeometryHash)
  );
  assert.ok(tangentOnly.compiled.jobs.every((job) => !(job.cookAttributeMask & 4)));
  const liveA = await compile("live-a", { uv1: 0, liveUv1: true });
  const liveB = await compile("live-b", { uv1: 0.375, liveUv1: true });
  assert.ok(liveA.compiled.jobs.every((j, i) => j.semanticGeometryHash !== liveB.compiled.jobs[i].semanticGeometryHash));
  assert.ok(
    liveB.compiled.jobs.every(
      (j) => !j.reused && j.importExecutions === 1 && j.lodExecutions === 1
    )
  );
  const normal = await compile("normal-tangent", {
    liveUv1: true,
    edit(document) {
      for (const material of document.materials) material.normalTexture = { index: 0, texCoord: 1 };
    }
  });
  assert.ok(normal.compiled.jobs.every((job) => job.cookAttributeMask & 4));
  assert.ok(
    normal.compiled.jobs.every((job, i) => job.semanticGeometryHash !== liveA.compiled.jobs[i].semanticGeometryHash)
  );
  const normalChanged = await compile("normal-uv1-changed", {
    liveUv1: true,
    uv1: 0.25,
    edit(document) {
      for (const material of document.materials) material.normalTexture = { index: 0, texCoord: 1 };
    }
  });
  assert.ok(
    normalChanged.compiled.jobs.every(
      (job) => !job.reused && job.importExecutions === 1 && job.lodExecutions === 1
    )
  );
});

test("prototype grouping respects alpha/culling, remote domains and bounded domain capacity; variants fail explicitly", async () => {
  const classes = await compile("classes", {
    edit(document) {
      document.materials[1].alphaMode = "MASK";
      document.materials[2].doubleSided = true;
    }
  });
  assert.equal(classes.compiled.prototypes.length, 3);
  const remote = await compile("remote", {
    edit(document, accessor) {
      document.meshes[0].primitives[2].attributes.POSITION = accessor(
        new Float32Array([1000, 0, 0, 1001, 0, 0, 1000, 1, 0]),
        "VEC3"
      );
    }
  });
  assert.equal(remote.compiled.prototypes.length, 2);
  const blend = await compile("blend", {
    edit(document) {
      document.materials[1].alphaMode = "BLEND";
    }
  });
  assert.equal(blend.compiled.prototypes.length, 2);
  const bounded = await compile("bounded", {
    edit(document) {
      const primitive = document.meshes[0].primitives[0];
      document.meshes[0].primitives = Array.from({ length: 17 }, () => structuredClone(primitive));
    }
  });
  assert.deepEqual(
    bounded.compiled.prototypes.map((p) => p.domains.length),
    [8, 8, 1]
  );
  await assert.rejects(
    compile("variants", {
      edit(document) {
        document.extensions = { KHR_materials_variants: { variants: [{ name: "alternate" }] } };
        document.meshes[0].primitives[0].extensions = {
          KHR_materials_variants: { mappings: [{ material: 1, variants: [0] }] }
        };
      }
    }),
    /variant consumers/
  );
});

test("concrete material changes do not recook geometry and identical domains preserve distinct source slots", async () => {
  const repeated = (document) => {
    for (const primitive of document.meshes[0].primitives)
      primitive.attributes = structuredClone(document.meshes[0].primitives[0].attributes);
  };
  const a = await compile("same-domains", { edit: repeated });
  const b = await compile("same-domains-new-bindings", {
    edit(document) {
      repeated(document);
      document.materials[1].pbrMetallicRoughness.baseColorFactor = [0.25, 0.75, 0.5, 1];
    }
  });
  assert.deepEqual(a.compiled.packs, b.compiled.packs);
  assert.ok(
    b.compiled.jobs.every(
      (job) => job.reused && job.importExecutions === 1 && job.lodExecutions === 0
    )
  );
  assert.equal(b.compiled.prototypes.length, 1);
  const domains = b.compiled.prototypes[0].domains;
  assert.equal(new Set(domains.map((domain) => domain.asset)).size, 1);
  assert.deepEqual(
    domains.map((domain) => domain.sourcePrimitive),
    [0, 1, 2]
  );
  const release = await compileAssetRelease({
    output: b.output,
    compiled: b.compiled,
    catalog: b.catalog,
    cas: join(root, "cas")
  });
  const scene = JSON.parse(await readBlob(b.output, release.rows, release.root.scene));
  const originalRelease = await compileAssetRelease({
    output: a.output,
    compiled: a.compiled,
    catalog: a.catalog,
    cas: join(root, "cas")
  });
  const originalScene = JSON.parse(
    await readBlob(a.output, originalRelease.rows, originalRelease.root.scene)
  );
  assert.notEqual(scene.material, originalScene.material, "material parameter product updates independently");
  assert.equal(
    scene.models[0],
    originalScene.models[0],
    "unchanged geometry and binding dictionary preserve Model identity"
  );
  const model = JSON.parse(await readBlob(b.output, release.rows, scene.models[0]));
  assert.deepEqual(
    model.domains.map((domain) => domain.source),
    [0, 1, 2]
  );
  assert.deepEqual(
    model.domains.map((domain) => domain.slot),
    [0, 1, 2]
  );
  assert.deepEqual(model.materials, [0, 1, 2]);
  const conflict = { ...b.compiled, prototypes: structuredClone(b.compiled.prototypes) };
  conflict.prototypes[0].domains[1].materialSlot = 0;
  await assert.rejects(
    compileAssetRelease({ output: b.output, compiled: conflict, catalog: b.catalog, cas: join(root, "cas") }),
    /slot has conflicting/
  );
});

test("changing one primitive rebuilds assembly but reuses sibling LOD domains", async () => {
  const a = await compile("incremental-a");
  const b = await compile("incremental-b", {
    edit(document, accessor) {
      document.meshes[0].primitives[1].attributes.POSITION = accessor(
        new Float32Array([0, 0, 1, 1.125, 0, 1, 0, 1, 1]),
        "VEC3"
      );
    }
  });
  assert.deepEqual(
    b.compiled.jobs.map((job) => job.reused),
    [true, false, true]
  );
  assert.equal(b.compiled.jobs[0].lodBlob, a.compiled.jobs[0].lodBlob);
  assert.equal(b.compiled.jobs[2].lodBlob, a.compiled.jobs[2].lodBlob);
  assert.notEqual(b.compiled.jobs[0].actionKey, a.compiled.jobs[0].actionKey);
  const job = a.compiled.jobs[0],
    bytes = await new AssetCompilerStore(join(root, "cas")).readBlob(job.lodBlob, job.lodBytes),
    domain = join(root, "corrupt.oelod"),
    list = join(root, "corrupt-domains.txt");

  const invalidMagic = Buffer.from(bytes);
  invalidMagic[0] ^= 1;
  const invalidFormat = Buffer.from(bytes);
  const roots = bytes.readUInt32LE(124),
    hierarchyAt = 128 + roots * 4,
    formatsAt = hierarchyAt + 4 + bytes.readUInt32LE(hierarchyAt) * 48;
  assert.ok(bytes.readUInt32LE(formatsAt) > 0);
  invalidFormat[formatsAt + 4 + 12] = 1;
  const invalidCount = Buffer.from(bytes);
  invalidCount.writeUInt32LE(bytes.readUInt32LE(120) + 1, 120);
  for (const corrupt of [bytes.subarray(0, bytes.length - 1), invalidMagic, invalidFormat, invalidCount]) {
    await writeFile(domain, corrupt);
    await writeFile(list, `0\t${corrupt.length}\t1\t-\t${domain}\n`);
    await assert.rejects(
      runNative(NATIVE_COOKER_PATH, [list, "--domain-list", "1", "--out", join(root, "rejected"), "--pack-format", "6"]),
      /cooked domain/i
    );
  }
});

test("domain capacity admits oversized singletons without changing LOD bytes and rejects cached oversize inputs", async () => {
  const a = await compile("domain-capacity", { packFormat: 6 });
  const smallest = Math.min(...a.compiled.jobs.map((job) => job.lodBytes));
  const largest = Math.max(...a.compiled.jobs.map((job) => job.lodBytes));
  const common = { input: a.input, catalog: a.catalog, cas: join(root, "cas"), packFormat: 6 };
  const b = await compileOfflineGeometry({
    ...common,
    output: join(root, "domain-singletons"),
    domainCapacityBytes: largest,
    prototypeTargetBytes: 1
  });
  assert.equal(b.prototypes.length, 3, "domains above the grouping target remain complete singleton prototypes");
  assert.equal(b.sourceTriangles, a.compiled.sourceTriangles);
  assert.deepEqual(b.jobs.map((job) => job.lodBlob), a.compiled.jobs.map((job) => job.lodBlob));
  assert.ok(b.jobs.every((job) => job.importExecutions === 0 && job.lodExecutions === 0),
    "identical immutable source restores authenticated import indexes without Native work");
  for (const pack of b.packs) {
    await openOegPackV6(new MemoryRangeReadablePackV6(await new AssetCompilerStore(join(root, "cas")).readBlob(pack.blob.id, pack.blob.bytes)));
  }
  await assert.rejects(
    compileOfflineGeometry({ ...common, output: join(root, "capacity-cache-reject"), domainCapacityBytes: smallest - 1 }),
    /Indexed LOD output exceeds its declared domain/
  );
  const exact = join(root, "domain-exact.oelod"), rejected = join(root, "domain-writer-rejected.oelod");
  const sourceArgs = [a.input, "--mesh", "0", "--primitive", "0", "--prototype", "1"];
  const writeDomain = async (target, capacity) => {
    const budget = 256 * 1024 ** 2, pool = new NativeCookerPool(NATIVE_COOKER_PATH, 1, undefined, budget);
    const worker = await pool.acquire(budget);
    try {
      await worker.run([...sourceArgs, "--prepare-only", "1", "--memory-limit", String(budget)]);
      return await worker.run([a.input, "--prepared", "1", "--domain-output", target, "--pack-format", "6",
        ...(capacity === undefined ? [] : ["--domain-bytes", String(capacity)]), "--memory-limit", String(budget)]);
    } finally { worker.release(); await pool.close(); }
  };
  await writeDomain(exact);
  const bytes = (await stat(exact)).size;
  for (const capacity of ["0"]) {
    await assert.rejects(writeDomain(rejected, capacity), /Cooked domain capacity must fit/);
  }
  const large = join(root, "domain-large-capacity.oelod");
  await writeDomain(large, 2147483649);
  assert.deepEqual(await readFile(large), await readFile(exact), "host-sized capacity does not alter serialized geometry");
  await assert.rejects(writeDomain(rejected, bytes - 1), /Cooked domain exceeds capacity/);
  await assert.rejects(stat(rejected), { code: "ENOENT" });
  // Columns: offset, bytes, largest instance scale (mesh SDF resolution), MASK coverage, absolute path.
  const list = join(root, "domain-capacity-list.txt"), extent = "0\t" + bytes + "\t1\t-\t" + exact + "\n";
  await writeFile(list, extent);
  await assert.rejects(runNative(NATIVE_COOKER_PATH, [list, "--domain-list", "1", "--out", join(root, "domain-reader-rejected"), "--pack-format", "6", "--domain-bytes", String(bytes - 1)]), /Prototype cooked input exceeds domain capacity/);
  await writeFile(list, extent + extent);
  await assert.rejects(runNative(NATIVE_COOKER_PATH, [list, "--domain-list", "1", "--out", join(root, "domain-sum-rejected"), "--pack-format", "6", "--domain-bytes", String(bytes)]), /Prototype cooked input exceeds domain capacity/);

});

test("semantic import keys ignore placements while full snapshots detect dead data and reject publication races", async () => {
  const a = await compile("transform-a");
  const b = await compile("transform-b", {
    edit(document) {
      document.nodes[0].translation[0] = 17;
    }
  });
  assert.notEqual(a.catalog.sourceSnapshot, b.catalog.sourceSnapshot);
  assert.ok(
    b.compiled.jobs.every(
      (job) => job.reused && job.importExecutions === 1 && job.lodExecutions === 0
    )
  );
  assert.notDeepEqual((await Array.fromAsync(a.compiled.modelPlacements))[0].transform,
    (await Array.fromAsync(b.compiled.modelPlacements))[0].transform);
  const release = await compileAssetRelease({
    output: a.output,
    compiled: a.compiled,
    catalog: a.catalog,
    cas: join(root, "cas")
  });
  const transformed = await compileAssetRelease({
    output: b.output,
    compiled: b.compiled,
    catalog: b.catalog,
    cas: join(root, "cas")
  });
  const sceneA = JSON.parse(await readBlob(a.output, release.rows, release.root.scene)),
    sceneB = JSON.parse(await readBlob(b.output, transformed.rows, transformed.root.scene));
  assert.deepEqual(sceneA.models, sceneB.models, "placement changes preserve Model identity");
  assert.notDeepEqual(sceneA.cellPages, sceneB.cellPages, "placement changes update Instance/Cell products");
  const original = await readFile(a.input),
    mutated = Buffer.from(original);
  mutated[mutated.length - 1] ^= 1;
  if (process.platform === "win32") {
    await assert.rejects(writeFile(a.input, mutated), { code: "EBUSY" });
    await a.catalog.assertSnapshot();
    let checks = 0;
    const race = { ...a.catalog, assertSnapshot: async () => {
      if (++checks === 2) {
        await assert.rejects(open(a.input, "r+"), { code: "EBUSY" });
        throw new Error("source writer denied before root publication");
      }
      await a.catalog.assertSnapshot();
    } };
    await assert.rejects(compileAssetRelease({ output: a.output, compiled: a.compiled,
      catalog: race, cas: join(root, "cas") }), /source writer denied/);
    assert.equal(checks, 2);
    assert.equal(JSON.parse(await readFile(join(a.output, "release.json"))).releaseId, release.root.releaseId);
    return;
  }
  await writeFile(a.input, mutated);
  await assert.rejects(a.catalog.assertSnapshot(), /dependency changed/);
  await assert.rejects(
    compileAssetRelease({
      output: a.output,
      compiled: a.compiled,
      catalog: a.catalog,
      cas: join(root, "cas")
    }),
    /dependency changed/
  );
  assert.equal(JSON.parse(await readFile(join(a.output, "release.json"))).releaseId, release.root.releaseId);
  await writeFile(a.input, original);
  const fresh = await readOfflineCatalog(a.input);
  let checks = 0;
  const race = {
    ...fresh,
    assertSnapshot: async () => {
      if (++checks === 2) await writeFile(a.input, mutated);
      await fresh.assertSnapshot();
    }
  };
  await assert.rejects(
    compileAssetRelease({ output: a.output, compiled: a.compiled, catalog: race, cas: join(root, "cas") }),
    /dependency changed/
  );
  assert.equal(checks, 2, "snapshot is rechecked after packaging and before root publication");
  assert.equal(JSON.parse(await readFile(join(a.output, "release.json"))).releaseId, release.root.releaseId);
  assert.equal(
    await stat(join(a.output, "scene.oescene")).then(
      () => true,
      (error) => (error.code === "ENOENT" ? false : Promise.reject(error))
    ),
    false
  );
});

test("semantic accessor hashes exclude dead interleaved fields and padding, not the complete source snapshot", async () => {
  const make = (dead) => ({
    edit(document, accessor) {
      const rows = new Float32Array([0, 0, 0, dead, dead, 1, 0, 0, dead, dead, 0, 1, 0, dead, dead]);
      const storage = accessor(rows, "SCALAR");
      const view = document.accessors[storage].bufferView;
      document.accessors[storage].count = 3;
      document.bufferViews[view].byteStride = 20;
      const position =
        document.accessors.push({
          bufferView: view,
          byteOffset: 0,
          componentType: 5126,
          count: 3,
          type: "VEC3"
        }) - 1;
      const uv1 =
        document.accessors.push({
          bufferView: view,
          byteOffset: 12,
          componentType: 5126,
          count: 3,
          type: "VEC2"
        }) - 1;
      for (const primitive of document.meshes[0].primitives)
        primitive.attributes = { POSITION: position, TEXCOORD_1: uv1 };
    }
  });
  const a = await compile("stride-dead-a", make(0.125)),
    b = await compile("stride-dead-b", make(0.875));
  assert.notEqual(a.catalog.sourceSnapshot, b.catalog.sourceSnapshot);
  assert.ok(
    b.compiled.jobs.every(
      (job) => job.reused && job.importExecutions === 1 && job.lodExecutions === 0
    )
  );
  assert.equal(
    b.catalog.metrics.semanticAccessorHashes,
    0,
    "Native computes canonical identity without a duplicate JS accessor scan"
  );
});

for (const smooth of [false, true]) test(`all six live streams preserve leaf attributes and ${smooth ? "simplified parents" : "legal terminal cuts with authored seams"}`, async () => {
  const input = join(root, `all-live-${smooth}.glb`),
    output = join(root, `all-live-${smooth}`);
  await writeFile(input, geometryLivenessFixture(0, true, true, (document, accessor) => {
    // Continuous color avoids authored face seams pinning every candidate in
    // this particular simplification fixture. Leaf values still come directly
    // from these independently read source accessors below.
    if (!smooth) return;
    const colors = [];
    for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) {
      for (const [dx, dy] of [[0, 0], [1, 0], [1, 1], [0, 1]]) colors.push((x + dx) / 40, (y + dy) / 40, 0, 1);
    }
    document.meshes[0].primitives[0].attributes.COLOR_0 = accessor(new Float32Array(colors), "VEC4");
  }).glb);
  const catalog = await readOfflineCatalog(input),
    compiled = await compileOfflineGeometry({ input, output, catalog, cas: join(root, "cas"), packFormat: 6 });
  assert.equal(compiled.jobs[0].cookAttributeMask, 63);
  // Independent source GLB accessor oracle, not a retired canonical CAS file.
  const source = await readFile(input), jsonBytes = source.readUInt32LE(12);
  const document = JSON.parse(source.subarray(20, 20 + jsonBytes).toString());
  const binary = 20 + jsonBytes + 8, primitive = document.meshes[0].primitives[0];
  const attributes = ["POSITION", "NORMAL", "TANGENT", "TEXCOORD_0", "TEXCOORD_1", "COLOR_0"];
  const widths = [3, 3, 4, 2, 2, 4];
  const authored = new Map();
  const vertices = document.accessors[primitive.attributes.POSITION].count;
  for (let vertex = 0; vertex < vertices; vertex++) {
    const values = attributes.flatMap((name, index) => {
      const accessor = document.accessors[primitive.attributes[name]], view = document.bufferViews[accessor.bufferView];
      return Array.from({length: widths[index]}, (_, word) => source.readFloatLE(binary + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0) + vertex * (view.byteStride ?? widths[index] * 4) + word * 4));
    });
    const key = values.slice(0, 3).join(",");
    let list = authored.get(key); if (!list) authored.set(key, list = []);
    list.push(values);
  }
  const blob = compiled.packs[0].blob;
  const packBytes = await new AssetCompilerStore(join(root, "cas")).readBlob(blob.id, blob.bytes),
    pack = await openOegPackV6(new MemoryRangeReadablePackV6(packBytes));
  const oct = (view, at) => {
    let x = view.getInt16(at, true) / 32767,
      y = view.getInt16(at + 2, true) / 32767,
      z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) {
      const old = x;
      x = (1 - Math.abs(y)) * (old >= 0 ? 1 : -1);
      y = (1 - Math.abs(old)) * (y >= 0 ? 1 : -1);
    }
    const length = Math.hypot(x, y, z);
    return [x / length, y / length, z / length];
  };
  let leafTriangles = 0,
    parentTriangles = 0;
  for (const [pageId, page] of pack.pages.entries()) {
    const slice = (span) => packBytes.subarray(Number(span.offset), Number(span.offset) + span.encodedBytes);
    const decoded = await decodeOegPackPageV5(
      pageId,
      slice(page.geometry),
      slice(page.query),
      page,
      pack.groups,
      pack.vertexFormats,
      true
    );
    const view = new DataView(decoded.bytes.buffer, decoded.bytes.byteOffset, decoded.bytes.byteLength);
    for (let group = page.firstGroup; group < page.firstGroup + page.groupCount; group++) {
      const begin = pack.groups[group].offsetInDecodedPage,
        header = decodeGroupHeaderV4(view, begin),
        format = pack.vertexFormats[header.vertexFormatId];
      assert.equal(format.attributeMask, 63);
      assert.ok(Number.isFinite(header.parentError) && header.parentError >= 0);
      for (let cluster = 0; cluster < header.meshletCount; cluster++) {
        const meshlet = decodeMeshletHeaderV4(
            view,
            begin + header.meshletHeaderOffset + cluster * OEGPACK_V4_MESHLET_HEADER_BYTES
          ),
          leaf = meshlet.refineGroupId === 0xffffffff;
        if (leaf) leafTriangles += meshlet.triangleCount;
        else parentTriangles += meshlet.triangleCount;
        const base = begin + meshlet.vertexByteOffset,
          count = meshlet.vertexCount;
        for (let vertex = 0; vertex < count; vertex++) {
          const p = [0, 1, 2].map((axis) => view.getFloat32(base + axis * count * 4 + vertex * 4, true));
          const normal = oct(view, base + format.normalOffset * count + vertex * 4),
            tangent = oct(view, base + format.tangentOffset * count + vertex * 4);
          const uv = [format.uv0Offset, format.uv1Offset].flatMap((offset) =>
            [0, 2].map((axis) =>
              decodeFloat16(view.getUint16(base + offset * count + vertex * 4 + axis, true))
            )
          );
          const color = [0, 1, 2, 3].map(
            (axis) => view.getUint8(base + format.colorOffset * count + vertex * 4 + axis) / 255
          );
          const signBase =
            base + count * (format.streamBytesPerVertex - (format.tangentSignEncoding === 2 ? 2 : 0));
          const sign =
            format.tangentSignEncoding === 1
              ? (view.getUint8(signBase + (vertex >> 3)) >> (vertex & 7)) & 1
                ? -1
                : 1
              : view.getInt16(signBase + vertex * 2, true) / 32767;
          assert.ok([...p, ...normal, ...tangent, ...uv, ...color, sign].every(Number.isFinite));
          assert.equal(Math.abs(sign), 1);
          if (!leaf) {
            assert.equal(p[2], 0, "planar parent stays in the source plane");
            assert.ok(
              Math.abs(normal[0]) < 1e-4 && Math.abs(normal[1]) < 1e-4 && Math.abs(normal[2] - 1) < 1e-4,
              "parent normal preserves the oriented source plane"
            );
            assert.ok(
              Math.abs(tangent[0] + 1) < 1e-4 &&
                Math.abs(tangent[1]) < 1e-4 &&
                Math.abs(tangent[2]) < 1e-4 &&
                sign === -1,
              "parent tangent basis preserves mirrored UV1 handedness"
            );
            // The selected simplifier preserves the live attribute objective. The
            // invariant is the two live UV maps' mirrored relationship, not
            // bit-exact UV == new position / 40 after lossy simplification.
            assert.ok(
              Math.abs(uv[0] + uv[2]) <= 0.0005 && Math.abs(uv[1] - uv[3]) <= 0.0005,
              "parent UV maps preserve their analytic mirror relationship within existing half precision"
            );
          }
          if (leaf) {
            const candidates = authored.get(p.join(","));
            assert.ok(candidates, "F32 leaf position must be authored");
            assert.ok(
              candidates.some(
                (a) =>
                  normal.every((v, i) => Math.abs(v - a[3 + i]) <= 1e-4) &&
                  tangent.every((v, i) => Math.abs(v - a[6 + i]) <= 1e-4) &&
                  sign === a[9] &&
                  uv.every(
                    (v, i) => Math.abs(v - a[10 + i]) <= Math.max(0.0005, Math.abs(a[10 + i]) * 0.0005)
                  ) &&
                  color.every((v, i) => Math.abs(v - a[14 + i]) <= 0.5 / 255 + 1e-7)
              ),
              "live leaf values obey only existing oct/half/UNORM8 encoding error"
            );
          }
        }
      }
    }
  }
  assert.equal(leafTriangles, 3200);
  if (smooth) assert.ok(parentTriangles > 0, "continuous attributes must exercise the coarse encoding path");
  else assert.ok(pack.assets.every(asset => asset.rootNodeCount > 0 && asset.bootstrapPageCount > 0), "terminal cuts retain complete bootstrap coverage");
});
