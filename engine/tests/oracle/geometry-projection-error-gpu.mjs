import assert from "node:assert/strict";
import { HIERARCHY_LOD_WGSL } from "../../.test-dist/shaders/hierarchy_lod.js";
import {
  packHierarchyViewUniform,
  HIERARCHICAL_VIEW_OFFSETS
} from "../../.test-dist/render/GeometryViewUniform.js";
import { geometryTraversalFrustumCertificate } from "../../.test-dist/render/GeometryTraversalFrustum.js";
import {
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_OFFSETS
} from "../../.test-dist/gpu/GpuInstanceAbi.js";

/** Independent finite projective displacements, rather than a CPU copy of the
 * shader's bound. Off-axis cases fail the retired radial-distance estimate. */
export async function runGeometryProjectionErrorGpuOracle(device) {
  const resources = [];
  const buffer = (size, usage) => {
    const value = device.createBuffer({ size, usage });
    resources.push(value);
    return value;
  };
  try {
    const width = 1920,
      height = 1080,
      focal = 1 / Math.tan(Math.PI / 6);
    const projection = [(focal * height) / width, 0, 0, 0, 0, focal, 0, 0, 0, 0, 0, 1, 0, 0, 0.02, 0];
    const cases = [
      [0, 0, 10, 0.5],
      [7, 2, 10, 0.5],
      [-9, 3, 10, 1],
      [0, 0, 0.3, 0.4]
    ];
    for (let i = 0; i < 128; i++)
      cases.push([
        Math.fround(((i % 17) - 8) * 1.3),
        Math.fround(((i % 11) - 5) * 0.7),
        Math.fround(1 + i * 0.23),
        Math.fround(0.01 + (i % 7) * 0.1)
      ]);
    const uniform = packHierarchyViewUniform(
      {
        kind: "perspective",
        cameraPosition: [0, 0, 0],
        verticalFovRadians: Math.PI / 3,
        nearPlane: 0.02,
        viewportHeight: height,
        frustumPlanes: Array.from({ length: 6 }, () => [0, 0, 0, 1])
      },
      2,
      1,
      1,
      1,
      false,
      65535,
      { viewportWidth: width }
    );
    new Float32Array(uniform.buffer, HIERARCHICAL_VIEW_OFFSETS.worldToClip, 16).set(projection);
    const view = buffer(256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const input = buffer(cases.length * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const result = buffer(cases.length * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = buffer(cases.length * 4, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    device.queue.writeBuffer(view, 0, uniform);
    device.queue.writeBuffer(input, 0, new Float32Array(cases.flat()));
    const module = device.createShaderModule({
      code: `${HIERARCHY_LOD_WGSL}
      @group(0) @binding(0) var<uniform> view: EEngineHierarchyView;
      @group(0) @binding(1) var<storage, read> cases: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> result: array<f32>;
      @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
        result[id.x] = hierarchy_projected_error_pixels(0.02,
          EEngineWorldSphere(cases[id.x].xyz, cases[id.x].w), 1.0, &view);
      }`
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" }
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [view, input, result].map((value, binding) => ({ binding, resource: { buffer: value } }))
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(cases.length);
    pass.end();
    encoder.copyBufferToBuffer(result, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const bounds = [...new Float32Array(read.getMappedRange())];
    read.unmap();
    const project = (p) => [((p[0] / p[2]) * focal * height) / 2, ((p[1] / p[2]) * focal * height) / 2];
    let samples = 0,
      radialFailures = 0;
    for (let index = 0; index < 3; index++) {
      const c = cases[index],
        radial = ((0.02 / (Math.hypot(...c.slice(0, 3)) - c[3])) * focal * height) / 2;
      for (let i = 0; i < 128; i++) {
        const theta = (i * Math.PI * 2) / 128;
        const p = [c[0] + c[3] * Math.cos(theta), c[1], c[2] + c[3] * Math.sin(theta)];
        for (let j = 0; j < 64; j++) {
          const angle = (j * Math.PI * 2) / 64;
          const q = [p[0] + 0.02 * Math.cos(angle), p[1], p[2] + 0.02 * Math.sin(angle)];
          const a = project(p),
            b = project(q),
            displacement = Math.hypot(a[0] - b[0], a[1] - b[1]);
          assert.ok(
            displacement <= bounds[index],
            `projective SSE underestimated ${displacement} > ${bounds[index]}`
          );
          radialFailures += Number(displacement > radial * 1.0001);
          samples++;
        }
      }
    }
    assert.ok(radialFailures > 1000, "negative control must expose the off-axis radial underestimate");
    assert.ok(bounds[3] > 1e30, "near/w crossing must force refinement");
    const hierarchy = new DataView(new ArrayBuffer(48)),
      assets = new DataView(new ArrayBuffer(128));
    assets.setUint32(76, 1, true);
    hierarchy.setUint32(44, 1, true);
    for (let axis = 0; axis < 3; axis++) {
      hierarchy.setFloat32(16 + axis * 4, -1, true);
      hierarchy.setFloat32(28 + axis * 4, 1, true);
    }
    const affine = new DataView(new ArrayBuffer(GPU_INSTANCE_RECORD_STRIDE));
    for (const index of [0, 5, 10])
      affine.setFloat32(GPU_INSTANCE_RECORD_OFFSETS.current_affine + index * 4, 1, true);
    const descriptor = {
      hierarchyNodes: new Uint8Array(hierarchy.buffer),
      assetRecords: new Uint8Array(assets.buffer),
      rootNodeIds: new Uint32Array([0])
    };
    const asset = {
      descriptor,
      asset: 0,
      bounds: { counts: new Float64Array([1]), queueNodes: new Uint32Array([1]) }
    };
    const capacityView = {
      kind: "perspective",
      viewportHeight: height,
      nearPlane: 0.02,
      frustumPlanes: Array.from({ length: 6 }, () => [0, 0, 0, 1])
    };
    let creditChecks = 0,
      optionalProofs = 0;
    for (let index = 0; index < cases.length; index++) {
      cases[index].forEach((value, lane) => hierarchy.setFloat32(lane * 4, value, true));
      hierarchy.setFloat32(40, 0.02, true);
      for (const factor of [0.5, 0.99, 1, 1.01, 2]) {
        const sse = Math.fround(Math.min(1e30, bounds[index] * factor));
        const proof = geometryTraversalFrustumCertificate(
          asset,
          affine,
          0,
          capacityView,
          { remaining: 1 },
          { matrix: projection, width, sse }
        );
        const empty = proof?.nodes.get(0)?.[0] === 0;
        assert.ok(
          !empty || bounds[index] <= sse,
          `CPU capacity erased a live GPU node: ${bounds[index]} > ${sse}`
        );
        optionalProofs += Number(empty);
        creditChecks++;
      }
    }
    assert.ok(optionalProofs > 100, "certificate should save actual optional credit");
    return {
      samples,
      bounds,
      radialFailures,
      creditChecks,
      optionalProofs,
      viewport: [width, height],
      source: "production hierarchy_lod WGSL + independent CPU capacity producer"
    };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
