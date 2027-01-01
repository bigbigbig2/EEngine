import assert from "node:assert/strict";
import test from "node:test";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { BloomPass } from "../../.test-dist/render/passes/BloomPass.js";
import { HzbHistoryState } from "../../.test-dist/render/HzbHistory.js";

test("Bloom upsamples each mip at its high input extent", () => {
  const previousUsage = globalThis.GPUTextureUsage;
  const previousStage = globalThis.GPUShaderStage;
  globalThis.GPUTextureUsage = { STORAGE_BINDING: 1, TEXTURE_BINDING: 2 };
  globalThis.GPUShaderStage = { COMPUTE: 4 };
  try {
    const device = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createComputePipeline: () => ({}),
    };
    const graph = new FrameGraph("Bloom extents");
    const sceneColor = graph.create_resource("test/scene", {
      kind: "transient_texture",
      width: 640,
      height: 360,
      format: "rgba16float",
      domain: "output-full",
      usage: 3,
    });
    const preExposure = graph.import_resource("test/pre-exposure", { kind: "imported" }, {});
    const bloomResult = new BloomPass(device).addToGraph(graph, { scene: sceneColor, preExposure, width: 640, height: 360 });
    assert.ok(bloomResult !== null);
    const pyrNode = Array.from({ length: graph.resourceNodeCount }, (_, id) => graph.getResourceNode(id)).find(
      (node) => node.name === "Bloom/pyramid",
    );
    const upNode = Array.from({ length: graph.resourceNodeCount }, (_, id) => graph.getResourceNode(id)).find(
      (node) => node.name === "Bloom/up0",
    );
    assert.ok(pyrNode && upNode);
    const pyrDesc = graph.getDescriptor(pyrNode.id);
    const upDesc = graph.getDescriptor(upNode.id);
    assert.equal(pyrDesc.width, 640 >> 1);
    assert.equal(pyrDesc.height, 360 >> 1);
    assert.equal(pyrDesc.mipLevelCount, 6);
    assert.equal(upDesc.width, 640 >> 1);
    assert.equal(upDesc.height, 360 >> 1);
    assert.equal(upDesc.mipLevelCount, 5);
    assert.equal(
      Array.from({ length: graph.resourceNodeCount }, (_, id) => graph.getResourceNode(id)).some(
        (node) => node.name === "Bloom/bloom HDR",
      ),
      false,
    );
    assert.equal(new BloomPass(device).addToGraph(graph, { scene: sceneColor, preExposure, width: 640, height: 360, enabled: false }), null);
  } finally {
    globalThis.GPUTextureUsage = previousUsage;
    globalThis.GPUShaderStage = previousStage;
  }
});

test("HZB history publishes only a built submitted frame and invalidates on abort or cut", () => {
  const history = new HzbHistoryState();
  const revision = { width: 320, height: 180, camera: 1, renderScale: 1, feature: 1, format: 2 };
  history.beginFrame(0, revision);
  history.markBuilt();
  assert.equal(history.commit(0), true);
  assert.equal(history.valid, true);
  const submitted = history.committedTextureIndex;
  history.beginFrame(1, revision);
  history.markBuilt();
  history.invalidate("explicit"); // FrameCoordinator abort leaves the old index unpublished.
  assert.equal(history.valid, false);
  assert.equal(history.committedTextureIndex, submitted);
  history.beginFrame(2, revision);
  history.markBuilt();
  history.commit(2);
  assert.equal(history.valid, true);
  history.beginFrame(3, { ...revision, camera: 2 });
  assert.equal(history.valid, false);
  assert.equal(history.lastInvalidationReason, "camera-cut");
  const recovered = new HzbHistoryState();
  assert.equal(recovered.valid, false);
});
