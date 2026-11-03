import assert from "node:assert/strict";
import { worldRayInlineWgsl } from "../../../.test-dist/shaders/world_ray_inline.js";
import { planWorldRayBvh } from "../../../.test-dist/render/rayquery/WorldRayBvhLayout.js";
import { WORLD_RAY_ABI } from "../../../.test-dist/render/rayquery/WorldRayAbi.js";

export async function stressWorldRayStack(device, scene, material) {
  const plan = planWorldRayBvh(device.limits, 40);
  const topData = new Uint32Array(plan.hierarchy.bytes / 4 + 40 * 4),
    floats = new Float32Array(topData.buffer);
  topData.set([40, 0, 0, 0]);
  topData[WORLD_RAY_ABI.bvhHeader.nodes] = plan.hierarchy.ranges.nodes.offset / 4;
  topData[WORLD_RAY_ABI.bvhHeader.references] = plan.hierarchy.ranges.references.offset / 4;
  topData[WORLD_RAY_ABI.bvhHeader.payload] = plan.hierarchy.bytes / 4;
  const nodes = plan.hierarchy.ranges.nodes.offset / 4;
  for (let i = 0; i < 39; i++) {
    const at = nodes + i * 16;
    // Both children intersect at the same near distance. The left chain wins
    // ties and pushes 39 pending right leaves, spilling the 16-entry hot stack.
    floats.set([-1, -1, -1], at);
    floats.set([1, 1, 2], at + 4);
    floats.set([-1, -1, -1], at + 8);
    floats.set([1, 1, 2], at + 12);
    topData[at + 3] = i === 38 ? 39 : i + 1;
    topData[at + 11] = i + 40;
  }
  for (let i = 0; i < 40; i++) {
    topData[nodes + (39 + i) * 16 + 3] = i;
    topData[plan.hierarchy.ranges.references.offset / 4 + i] = i;
    // Every reference deliberately targets the same real Product instance and
    // BLAS; only the traversal topology is synthetic, not the intersection.
    topData[plan.hierarchy.bytes / 4 + i * 4] = 0;
    topData[plan.hierarchy.bytes / 4 + i * 4 + 1] = 0;
  }
  const buffers = [];
  const make = (size, usage) => {
    const b = device.createBuffer({ size, usage });
    buffers.push(b);
    return b;
  };
  const top = make(topData.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const stack = make(64 * 136 * 4, GPUBufferUsage.STORAGE);
  const output = make(64 * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const read = make(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(top, 0, topData);
  // The same tracing PSO must consume a larger publication whose references
  // and payload occupy different ranges. Keep the 40-leaf tree
  // and its expected real Product intersections identical.
  const paddedPlan = planWorldRayBvh(device.limits, 64);
  const paddedData = new Uint32Array(paddedPlan.hierarchy.bytes / 4 + 40 * 4);
  paddedData.set(topData.subarray(0, WORLD_RAY_ABI.bvhHeader.stride / 4));
  for (const name of ["nodes", "links", "references"]) {
    const from = plan.hierarchy.ranges[name];
    const to = paddedPlan.hierarchy.ranges[name];
    paddedData.set(topData.subarray(from.offset / 4, (from.offset + from.bytes) / 4), to.offset / 4);
  }
  paddedData.set(topData.subarray(plan.hierarchy.bytes / 4), paddedPlan.hierarchy.bytes / 4);
  paddedData[WORLD_RAY_ABI.bvhHeader.nodes] = paddedPlan.hierarchy.ranges.nodes.offset / 4;
  paddedData[WORLD_RAY_ABI.bvhHeader.references] = paddedPlan.hierarchy.ranges.references.offset / 4;
  paddedData[WORLD_RAY_ABI.bvhHeader.payload] = paddedPlan.hierarchy.bytes / 4;
  const paddedTop = make(paddedData.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(paddedTop, 0, paddedData);
  try {
    for (const hot of [0, 32]) {
      const code = `
fn native_material_constant(base: u32, slot: u32) -> f32 { return 0.0; }
${material.source}
${worldRayInlineWgsl(false, hot)}
@group(0) @binding(5) var<storage, read_write> output: array<vec4u>;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id: vec3u) {
  world_ray_lane = id.x; world_ray_depth = 0u;
  var valid = true;
  for (var i = 0u; i < 136u; i++) { valid = world_ray_push(id.x * 1000u + i) && valid; }
  valid = !world_ray_push(123u) && valid;
  for (var i = 136u; i > 0u; i--) { valid = world_ray_pop() == id.x * 1000u + i - 1u && valid; }
  valid = world_ray_pop() == 0xffffffffu && valid;
  let hit = worldRayClosest(WorldRay(vec3f(0.0, 0.0, 1.0), 0.0, vec3f(0.0, 0.0, -1.0), 10.0), id.x, false);
  output[id.x] = vec4u(u32(valid), hit.status, bitcast<u32>(hit.distance), world_ray_nodes_visited);
}`;
      const module = device.createShaderModule({ code });
      const info = await module.getCompilationInfo();
      assert.deepEqual(
        info.messages.filter((m) => m.type === "error").map((m) => m.message),
        []
      );
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" }
      });
      for (const [publication, hierarchyCapacity] of [
        [top, 40],
        [paddedTop, 64]
      ]) {
        const resources = new Map([
          [0, scene.arena],
          [1, publication],
          [2, scene.directory],
          [3, stack],
          [4, scene.instances],
          [5, output],
          [6, scene.coverage]
        ]);
        const group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [...resources].map(([binding, buffer]) => ({ binding, resource: { buffer } }))
        });
        const encoder = device.createCommandEncoder(),
          pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(2);
        pass.end();
        encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const values = new Uint32Array(read.getMappedRange()),
          distances = new Float32Array(values.buffer);
        for (let lane = 0; lane < 64; lane++) {
          assert.equal(values[lane * 4], 1, `hot${hot}/lane${lane}/136-entry LIFO and overflow`);
          assert.equal(
            values[lane * 4 + 1],
            0,
            `hot${hot}/capacity${hierarchyCapacity}/lane${lane}/actual skew traversal hit`
          );
          assert.equal(distances[lane * 4 + 2], 1);
          assert.ok(values[lane * 4 + 3] >= 79);
        }
        read.unmap();
      }
    }
    return {
      lanes: 64,
      capacity: 136,
      rejectedPush: 137,
      pendingTraversalDepth: 40,
      hotAndStorage: true,
      hierarchyCapacities: [40, 64],
      reusedPipelineAcrossPublications: true
    };
  } finally {
    for (const b of buffers) b.destroy();
  }
}
