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
const assets = await import("../../.test-dist/assets.js");
const integration = await import("../../.test-dist/integration.js");
const devtools = await import("../../.test-dist/devtools.js");

test("the root entry exposes ordinary authoring, model loading and rendering capabilities", () => {
  for (const name of [
    "loadModel",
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
    "View"
  ]) {
    assert.equal(typeof entry[name], "function", name);
  }
});

test("advanced authoring, external sources and diagnostics have explicit subpaths", () => {
  for (const name of [
    "loadProductModel",
    "load_gltf",
    "load_oegpack_product",
    "cookSceneGeometryProductV1"
  ]) {
    assert.equal(typeof assets[name], "function", name);
    assert.equal(Object.hasOwn(entry, name), false, name);
  }
  for (const name of ["mountDevTools", "parseCaptureJson", "compareCaptures"]) {
    assert.equal(typeof devtools[name], "function", name);
    assert.equal(Object.hasOwn(entry, name), false, name);
  }
  assert.equal(integration.RENDER_SOURCE_FLAGS.Visible, 1);
  assert.equal(Object.hasOwn(integration, "captureRenderSource"), false);
  assert.equal(
    Object.hasOwn(entry, "ModelNodeHandle"),
    false,
    "part handles are obtained from their model, not constructed as independent owners"
  );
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
  for (const name of ["Skin", "SkinnedMesh", "load_gltf_web_product"]) {
    assert.equal(Object.hasOwn(entry, name), false, name);
    assert.equal(Object.hasOwn(assets, name), false, name);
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
