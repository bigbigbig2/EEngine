import "../webgpu-test-globals.mjs";
import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUBufferUsage ??= Object.freeze({
  COPY_SRC: 4,
  COPY_DST: 8,
  UNIFORM: 64,
  STORAGE: 128
});

const entry = await import("../../.test-dist/index.js");

test("the root entry exposes authoring, loading, rendering and capture capabilities", () => {
  for (const name of [
    "loadModel",
    "loadProductModel",
    "ModelAsset",
    "ModelDefinition",
    "ModelInstance",
    "InstanceSet",
    "Geometry",
    "Mesh",
    "Node3D",
    "Renderer",
    "Scene",
    "PerspectiveCamera",
    "StandardMaterial",
    "Texture",
    "ImageTextureSource",
    "AppearanceGraphBuilder",
    "load_gltf",
    "load_gltf_web_product",
    "load_oegpack_product",
    "cookSceneGeometryProductV1",
    "mountDevTools",
    "parseCaptureJson",
    "compareCaptures"
  ]) {
    assert.equal(typeof entry[name], "function", name);
  }
});

test("GPU ownership and worker transport implementations stay outside the root API", () => {
  for (const name of [
    "GPUCommandContext",
    "ResourceAccounting",
    "GeometryPageSchedulerV1",
    "GeometryProductMultiRuntimeV1",
    "RuntimeAssetResidencyState",
    "WebCookBudgetLedger",
    "WebCookWorkerHost",
    "WebCookWorkerTransport",
    "GpuTimingRuntime",
    "GpuMetricReadback",
    "decodeGpuCounterValues"
  ]) {
    assert.equal(Object.hasOwn(entry, name), false, name);
  }
});

test("the root does not advertise unsupported skinning or retired explicit publication", () => {
  for (const name of ["Skin", "SkinnedMesh"]) {
    assert.equal(Object.hasOwn(entry, name), false, name);
  }
});

test("world preparation is public, retired upload/resync/command mutation APIs are absent", () => {
  assert.equal(typeof entry.Renderer.prototype.prepare, "function");
  for (const name of [
    "uploadScene",
    "uploadPackedScene",
    "uploadCookedSceneProduct",
    "uploadVirtualGeometryScene",
    "uploadProductScene",
    "uploadWebCookedScene",
    "uploadWebCookedMultiProductScene",
    "uploadOegPackScene",
    "resyncScene",
    "patchInstances",
    "queuePackedScenePatch"
  ]) {
    assert.equal(Object.hasOwn(entry.Renderer.prototype, name), false, name);
  }
});

test("shared geometry metadata capacity rejects invalid configuration before device allocation", () => {
  for (const metadataBytes of [NaN, Infinity, -1, 0, 3, 1.5]) {
    assert.throws(
      () => entry.validateRendererConfig({ geometryProducts: { metadataBytes } }),
      /metadataBytes/
    );
  }
  assert.doesNotThrow(() => entry.validateRendererConfig({ geometryProducts: { metadataBytes: 1024 } }));
});
