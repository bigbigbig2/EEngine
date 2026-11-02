import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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

const root = await mkdtemp(join(tmpdir(), "offline-semantic-"));
async function compile(name, options = {}) {
  const input = join(root, `${name}.glb`),
    output = join(root, name);
  await writeFile(input, offlineSemanticFixture(options).glb);
  const catalog = await readOfflineCatalog(input);
  const compiled = await compileOfflineGeometry({ input, output, catalog, cas: join(root, "cas") });
  return { input, output, catalog, compiled };
}

test("compatible primitive tasks publish one prototype/model and 100 exact logical placements with three slots", async () => {
  const { output, compiled, catalog } = await compile("prototype");
  assert.equal(catalog.tasks.length, 3);
  assert.equal(compiled.prototypes.length, 1);
  assert.equal(compiled.scene.packs.length, 1);
  assert.equal(compiled.scene.assets.length, 3, "independent query/hierarchy/culling domains survive");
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
    a.compiled.jobs.map((j) => j.canonicalBlob),
    b.compiled.jobs.map((j) => j.canonicalBlob)
  );
  assert.deepEqual(a.compiled.scene.packs, b.compiled.scene.packs);
  assert.ok(b.compiled.jobs.every((j) => j.reused));
  const tangentOnly = await compile("dead-tangent-only", { uv1: 0, tangent: -1 });
  assert.deepEqual(
    tangentOnly.compiled.jobs.map((job) => job.canonicalBlob),
    a.compiled.jobs.map((job) => job.canonicalBlob)
  );
  assert.ok(tangentOnly.compiled.jobs.every((job) => !(job.cookAttributeMask & 4)));
  const liveA = await compile("live-a", { uv1: 0, liveUv1: true });
  const liveB = await compile("live-b", { uv1: 0.375, liveUv1: true });
  assert.ok(liveA.compiled.jobs.every((j, i) => j.canonicalBlob !== liveB.compiled.jobs[i].canonicalBlob));
  const normal = await compile("normal-tangent", {
    liveUv1: true,
    edit(document) {
      for (const material of document.materials) material.normalTexture = { index: 0, texCoord: 1 };
    }
  });
  assert.ok(normal.compiled.jobs.every((job) => job.cookAttributeMask & 4));
  assert.ok(
    normal.compiled.jobs.every((job, i) => job.canonicalBlob !== liveA.compiled.jobs[i].canonicalBlob)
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
  assert.deepEqual(a.compiled.scene.packs, b.compiled.scene.packs);
  assert.ok(b.compiled.jobs.every((job) => job.reused));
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
    bytes = await readFile(join(root, "cas", "blobs", job.lodBlob.slice(0, 2), job.lodBlob)),
    domain = join(root, "corrupt.oelod"),
    list = join(root, "corrupt-domains.txt");
  await writeFile(list, "corrupt.oelod\n");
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
    await assert.rejects(
      runNative(NATIVE_COOKER_PATH, [list, "--domain-list", "1", "--out", join(root, "rejected")]),
      /cooked domain/i
    );
  }
});
