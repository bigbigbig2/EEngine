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

test("the root does not advertise unsupported skinning or U2-only model publication", () => {
  for (const name of ["Skin", "SkinnedMesh", "loadModel", "ModelAsset", "ModelInstance"]) {
    assert.equal(Object.hasOwn(entry, name), false, name);
  }
});
