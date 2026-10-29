import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { XeGtaoDenoisePass } from "../../.test-dist/render/ao/XeGtaoDenoisePass.js";
import { XE_GTAO_NEUTRAL_DIRECTIONAL } from "../../.test-dist/render/ao/XeGtaoDirectionalAbi.js";

globalThis.GPUBufferUsage ??= { STORAGE: 128 };

test("neutral directional product carries exact visibility one", () => {
  assert.equal(XE_GTAO_NEUTRAL_DIRECTIONAL >>> 24, 255);
});

function build(denoisePasses = 1, width = 3, height = 5) {
  const device = {
    features: new Set(["texture-formats-tier1"]),
    limits: {
      maxSampledTexturesPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 4,
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 1e8,
      maxBufferSize: 1e8,
      maxComputeWorkgroupsPerDimension: 65535,
      maxTextureDimension2D: 8192
    },
    createBindGroupLayout: (descriptor) => descriptor,
    createPipelineLayout: (descriptor) => descriptor,
    createComputePipeline: (descriptor) => descriptor,
    createShaderModule: (descriptor) => descriptor,
    createSampler: (descriptor) => descriptor
  };
  const graph = new FrameGraph("XeGTAO directional consumer contract");
  const imported = (name) => graph.import_resource(name, { kind: "imported" }, {});
  const owner = new XeGtaoDenoisePass(device);
  const result = owner.addToGraph(graph, {
    denoisePasses,
    prepared: { width, height, constants: imported("constants"), normal: imported("normals") },
    main: { rawAo: imported("raw AO"), edges: imported("edges") }
  });
  const consume = graph.add("actual directional consumer", {}, () => {});
  consume.read(result.directionalTexture);
  consume.make_side_effect();
  return { graph, result };
}

test("XeGTAO exposes one final directional texture, with no scalar pack bridge", () => {
  const { graph, result } = build();
  assert.equal(result.width, 3);
  assert.equal(result.height, 5);
  assert.equal(result.packed, undefined);
  assert.equal(result.scalarTexture, undefined);
  const descriptor = graph.getDescriptor(result.directionalTexture);
  assert.equal(descriptor.kind, "transient_texture");
  assert.equal(descriptor.format, "r32uint");
  assert.equal(descriptor.width, 3);
  assert.equal(descriptor.height, 5);
  graph.compile();
  assert.equal(
    graph.listExecutablePasses().some((pass) => pass.name.includes("pack indirect")),
    false
  );
});

test("all finite denoise counts retain one final restore without any pack pass", () => {
  for (const count of [0, 1, 2, 3]) {
    const { graph } = build(count);
    graph.compile();
    const live = graph.listExecutablePasses().filter((pass) => !pass.culled);
    const denoise = live.filter((pass) => pass.name.startsWith("XeGTAO/denoise"));
    assert.equal(denoise.length, Math.max(1, count));
    assert.equal(denoise.filter((pass) => pass.name.endsWith("final")).length, 1);
    assert.equal(
      live.some((pass) => pass.name.includes("pack indirect")),
      false
    );
  }
  assert.throws(() => build(4), /DenoisePasses/);
});

test("directional product validates viewport capacity before allocating scratch", () => {
  assert.throws(() => build(1, 8193, 5), /viewport/);
  assert.throws(() => build(1, 0, 5), /viewport/);
  const { graph } = build();
  graph.compile();
  const passes = graph.listExecutablePasses();
  assert.equal(passes.find((pass) => pass.name === "XeGTAO/denoise 1 final").culled, false);
  assert.equal(
    passes.some((pass) => pass.name === "XeGTAO/pack indirect visibility"),
    false
  );
});
