import assert from "node:assert/strict";
import test from "node:test";
import { GiCore8AlphaTrace } from "../../.test-dist/render/gi/GiCore8AlphaTrace.js";
import {
  GI_CORE8_ALPHA_INDIRECT_BYTES,
  GI_CORE8_ALPHA_STATE_BYTES,
} from "../../.test-dist/shaders/gi/gi_core8_alpha.js";
import { GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GI_MAX_MASK_CONTINUATION_STEPS } from "../../.test-dist/shaders/gi/gi_mask_continuation.js";

globalThis.GPUBufferUsage ??= {
  COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256,
};

test("Core8 alpha prepare and every sparse wave reuse the same two pipeline-specific core layouts", async () => {
  const layoutCalls = [];
  const device = {
    limits: {
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxBufferSize: 1 << 28,
      maxStorageBufferBindingSize: 1 << 27,
      maxComputeWorkgroupsPerDimension: 65535,
    },
    lost: new Promise(() => {}),
    queue: { writeBuffer() {} },
    createBuffer(desc) { return { ...desc, destroy() {} }; },
    createShaderModule(desc) { return desc; },
    async createComputePipelineAsync(desc) {
      const pipeline = {
        label: desc.label,
        getBindGroupLayout(index) {
          // A distinct JS wrapper on every call, as on the affected browser.
          const layout = { pipeline, index };
          layoutCalls.push(layout);
          return layout;
        },
      };
      return pipeline;
    },
    createBindGroup({layout, entries}) { return {layout, entries}; },
  };
  const count = 64;
  const tracer = await GiCore8AlphaTrace.create(device, count);
  const rays = device.createBuffer({size: count * GI_SCENE_RAY_BYTES, usage: GPUBufferUsage.STORAGE});
  const state = device.createBuffer({size: count * GI_CORE8_ALPHA_STATE_BYTES, usage: GPUBufferUsage.STORAGE});
  const firstDispatch = device.createBuffer({
    size: GI_CORE8_ALPHA_INDIRECT_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE,
  });
  const observers = [];
  const command = {device, closed: false, observeSubmission(o) { observers.push(o); }};
  const byLayout = new Map();
  const coreRequests = [];
  let attributes = 0, coverageCalls = 0, indirectCalls = 0, resetCalls = 0;
  const query = {
    encodeInlineCore8ShadowGroup(c, layout, options) {
      assert.equal(c, command);
      assert.equal(options.smoothNormals, false);
      assert.equal(layout.index, 1);
      coreRequests.push(layout);
      if (!byLayout.has(layout)) byLayout.set(layout, { layout });
      return byLayout.get(layout);
    },
    encodeHitAttributes() { attributes++; },
  };
  const materials = {
    capacity: count,
    encode() { coverageCalls++; },
    resetGatedDispatchArgs() { throw new Error("shared owner reset must not repeat"); },
  };
  const pass = {
    setPipeline(pipeline) { this.pipeline = pipeline; },
    setBindGroup(index, group) {
      if (index === 1) assert.equal(group.layout.pipeline, this.pipeline);
    },
    dispatchWorkgroupsIndirect() { indirectCalls++; },
    dispatchWorkgroups(x) { assert.equal(x, 1); resetCalls++; },
  };
  try {
    for (let i = 0; i < 8; i++) {
      assert.equal(tracer.prepare(command,query), true);
      assert.equal(tracer.encode(command,query,materials,rays,state,count,firstDispatch,undefined,undefined,
        {sharedPass:pass,skipMaterialsReset:true}), true);
    }
    assert.equal(coreRequests.length, 32);
    assert.equal(new Set(coreRequests).size, 2, "must not create a new core group per batch");
    assert.equal(layoutCalls.filter(x => x.index === 1).length, 2);
    const [first,resume] = [...byLayout.keys()];
    assert.notEqual(first.pipeline, resume.pipeline, "auto layouts must remain pipeline-specific");
    assert.equal(attributes,8 * (GI_MAX_MASK_CONTINUATION_STEPS + 1));
    assert.equal(coverageCalls,attributes, "all existing coverage waves retained");
    assert.equal(indirectCalls,8 * (GI_MAX_MASK_CONTINUATION_STEPS + 2));
    assert.equal(resetCalls,8);
  } finally {
    for (const observer of observers) observer.aborted();
    await tracer.retire();
  }
});
