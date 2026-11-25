import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  instanceShadowFlagsFromExtras,
  INSTANCE_SHADOW_SEMANTICS
} from "../../.test-dist/core/InstanceShadowSemantics.js";
import {
  geometryCookRecipeV4Key,
  createGeometryCookRecipeV4
} from "../../.test-dist/assets/GeometryCookRecipe.js";
import { createHash } from "node:crypto";

test("Native pack and Model V2 release preserve explicit cast/receive flags", async () => {
  const root = resolve(import.meta.dirname, "../../..");
  const directory = resolve(root, ".local/validation/vsm-v4-r1/instance-cook");
  await mkdir(directory, { recursive: true });
  const source = await readFile(resolve(root, "validation/public/assets/eengine/glb-web-product-v1.glb"));
  const length = source.readUInt32LE(12);
  const document = JSON.parse(source.subarray(20, 20 + length).toString());
  const bin = source.subarray(28 + length);
  const variants = [
    undefined,
    { castShadow: false },
    { receiveShadow: false },
    { castShadow: false, receiveShadow: false },
    { nested: { castShadow: false }, text: "receiveShadow:false" }
  ];
  document.nodes = variants.map((extras) => ({ mesh: 0, extras }));
  document.scenes = [{ nodes: variants.map((_, index) => index) }];
  document.scene = 0;
  const save = async () => {
    const json = Buffer.from(JSON.stringify(document));
    const padded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 32)]);
    const header = Buffer.alloc(20),
      binHeader = Buffer.alloc(8);
    [0x46546c67, 2, 28 + padded.length + bin.length, padded.length, 0x4e4f534a].forEach((value, index) =>
      header.writeUInt32LE(value, index * 4)
    );
    binHeader.writeUInt32LE(bin.length, 0);
    binHeader.writeUInt32LE(0x004e4942, 4);
    await writeFile(resolve(directory, "source.glb"), Buffer.concat([header, padded, binHeader, bin]));
  };
  await save();
  const run = () =>
    spawnSync(
      NATIVE_COOKER_PATH,
      [resolve(directory, "source.glb"), "--out", resolve(directory, "cooked"), "--threads", "1"],
      { encoding: "utf8", windowsHide: true }
    );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(await readFile(resolve(directory, "cooked/scene.oescene")));
  assert.equal(manifest.instanceSemantics, INSTANCE_SHADOW_SEMANTICS);
  assert.deepEqual(
    manifest.instances.map((instance) => instance.flags),
    variants.map(instanceShadowFlagsFromExtras)
  );
  const recipeHash = createHash("sha256")
    .update(geometryCookRecipeV4Key(createGeometryCookRecipeV4()))
    .digest("hex");
  const pack = await readFile(resolve(directory, "cooked", manifest.packs[0].uri));
  assert.equal(pack.subarray(144, 176).toString("hex"), recipeHash);
  const { readOfflineCatalog } = await import("../../tools/offline-asset-catalog.mjs");
  const { compileOfflineGeometry } = await import("../../tools/compile-offline-geometry.mjs");
  const { compileAssetRelease } = await import("../../tools/compile-asset-release.mjs");
  const { readBlob } = await import("../../tools/asset-release-accounting.mjs");
  const { readInstanceProduct } = await import("../../.test-dist/assets/InstanceProduct.js");
  const input = resolve(directory, "source.glb"),
    output = resolve(directory, "release");
  const catalog = await readOfflineCatalog(input);
  const compiled = await compileOfflineGeometry({ input, output, catalog, cas: resolve(directory, "cas") });
  const release = await compileAssetRelease({ output, compiled, catalog, cas: resolve(directory, "cas") });
  const flags = [];
  for (const row of release.rows.filter((row) => row.kind === "instance")) {
    const block = readInstanceProduct(await readBlob(output, release.rows, row.id));
    for (const [index, id] of block.ids.entries()) flags[id] = block.flags[index];
  }
  assert.deepEqual(
    flags,
    variants.map((extras) => instanceShadowFlagsFromExtras(extras) | 1)
  );
  document.nodes[0].extras = { castShadow: 0 };
  await save();
  const invalid = run();
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /boolean/);
});
