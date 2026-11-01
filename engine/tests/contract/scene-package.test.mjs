import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import { planAssetRelease, verifyAssetRelease } from "../../tools/asset-package-planner.mjs";
import { publishScenePackage } from "../../tools/extreme-web-asset/scene-package.mjs";

test("Release publisher copies only authenticated runtime closure and keeps the old root on corruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-publisher-")),
    source = join(root, "source"),
    target = join(root, "target");
  const store = new AssetCompilerStore(join(root, "cas"));
  await mkdir(source);
  const put = async (value) => {
    const path = join(root, `input-${Math.random()}`);
    await writeFile(path, JSON.stringify(value));
    return store.put(path);
  };
  const material = await put({ schema: "eengine-material-product-v1", bindings: [] });
  const scene = await put({
    schema: "eengine-scene-product-v1",
    material: material.id,
    images: [],
    models: [],
    cellPages: []
  });
  await planAssetRelease({
    output: source,
    store,
    blobs: [
      { ...material, kind: "material", priority: 0 },
      { ...scene, kind: "scene", priority: 0 }
    ],
    scene: scene.id
  });
  await writeFile(join(source, "commands.json"), "private build evidence");
  const first = await publishScenePackage(source, target);
  assert.equal((await readdir(target)).includes("commands.json"), false);
  assert.deepEqual(await publishScenePackage(source, target), first);
  const original = await readFile(join(target, "release.json"));
  const closure = await verifyAssetRelease(source),
    uri = closure.rows[0].uri;
  await writeFile(join(target, uri), "conflicting immutable bytes");
  await assert.rejects(publishScenePackage(source, target), /conflict/);
  assert.deepEqual(await readFile(join(target, "release.json")), original);
  await writeFile(join(source, uri), "corrupt source");
  await assert.rejects(publishScenePackage(source, target), /extent|hash/);
  assert.deepEqual(await readFile(join(target, "release.json")), original);
});
