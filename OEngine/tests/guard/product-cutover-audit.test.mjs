import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// The public entry imports GPU ABI modules, so provide the constants needed by
// Node for this source/compiled topology audit.
globalThis.GPUBufferUsage ??= Object.freeze({ COPY_DST: 8, COPY_SRC: 4, STORAGE: 128, UNIFORM: 64 });
globalThis.GPUTextureUsage ??= Object.freeze({
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
});
globalThis.GPUShaderStage ??= Object.freeze({ VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });

const root = fileURLToPath(new URL("../..", import.meta.url));

test("public entry is Product-first and has no V2 production symbols", async () => {
  const entry = await import("../../.test-dist/index.js");
  for (const symbol of [
    "load_gltf_packed",
    "cookGeometryAssetPackage",
    "openGeometryAssetPackage",
    "createPackedSceneSourceFromScene",
    "createInstanceSourceFromScene",
    "AssetHandle",
    "PackedSceneSource",
    "SceneGeometryAssetBinding",
    "OrbitalCameraController",
    "create_frame_loop",
    "deserialize_scene",
    "load_scene_from_url",
    "ShadeMaterial",
    "StandardShadeMaterial",
    "ShadeTexture",
    "ShadeGPUCommandContext",
    "GPUCommandContext",
    "STATIC_GRAPHICS_ENGINE_ASSETS",
    "GeometryPageSchedulerV1",
    "GeometryProductMultiRuntimeV1",
  ]) {
    assert.equal(symbol in entry, false, `${symbol} must not be a public production export`);
  }
  for (const symbol of [
    "load_gltf",
    "load_gltf_web_product",
    "cookSceneGeometryProductV1",
    "createDefaultWebGeometryCookerModule",
    "Material",
    "StandardMaterial",
    "Texture",
    "TextureImage",
    "AnimationClip",
    "AnimationChannel",
  ]) {
    assert.equal(symbol in entry, true, `${symbol} must remain a Product entry`);
  }
});

test("authored consumer topology has no legacy V2 call sites", async () => {
  // validation/ 在迁移后把 case、lab 与共享 harness 分到三个目录；只扫 validation/src
  // 会让这条 topology 审计静默少查大部分验证代码。
  const roots = [
    resolve(root, "../examples/integrated"),
    resolve(root, "../validation/cases"),
    resolve(root, "../validation/labs"),
    resolve(root, "../validation/harness"),
    resolve(root, "../validation/src"),
  ];
  const files = [];
  async function visit(directory) {
    for (const name of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, name.name);
      // Bundles embed Renderer method definitions and its ordinary-scene
      // recovery calls. They are not authored Product consumer call sites;
      // compiled public exports are checked separately above.
      if (name.isDirectory() && !["dist", "node_modules", ".test-dist"].includes(name.name)) await visit(path);
      else if (/\.(?:ts|tsx|mjs|js)$/.test(name.name)) files.push(path);
    }
  }
  for (const directory of roots) await visit(directory);
  const source = (await Promise.all(files.map((path) => readFile(path, "utf8")))).join("\n");
  for (const pattern of [
    /uploadScene\s*\(/u,
    /uploadPackedScene\s*\(/u,
    /cookGeometryAssetPackage/u,
    /load_gltf_packed/u,
    /GeometryPackagePipeline/u,
  ]) {
    assert.equal(pattern.test(source), false, `legacy consumer pattern remains: ${pattern}`);
  }
});
