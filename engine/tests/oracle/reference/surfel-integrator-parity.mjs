import assert from "node:assert/strict";
import { GPUCommandContext } from "../../../.test-dist/framegraph/GPUCommandContext.js";
import { worldRayInlineWgsl } from "../../../.test-dist/shaders/world_ray_inline.js";
import { pinnedSurfelWgsl } from "./surfel-pinned-facade.mjs";

// Real production WorldRay is the explicit adaptation in both versions. The
// estimator/sampling/learning/transport body in the reference is pinned donor
// WGSL, not local SURFEL_* helpers. Existing inline tests independently check
// actual hits against CPU triangle intersections and texture/MASK/VT semantics.
export async function comparePinnedIntegrator({
  device,
  graphics,
  scene,
  material,
  pool,
  grid,
  integrate,
  noise
}) {
  const k = pool.layout.capacity;
  assert.equal(k, 64);
  const owned = [],
    textures = [];
  const buffer = (
    label,
    size,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  ) => {
    const b = device.createBuffer({ label, size, usage });
    owned.push(b);
    return b;
  };
  const resources = [
    buffer("Pinned/spatial", k * 32),
    buffer("Pinned/moments", k * 160),
    buffer("Pinned/guiding", k * 288),
    buffer("Pinned/radial previous-next", k * 512),
    buffer("Pinned/importance", k * 4),
    grid.buffer
  ];
  const stack = buffer("Pinned/checked query stack", k * 544);
  const frameBuffer = buffer("Pinned/frame", 112, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const readSize = Math.max(pool.buffer.size, k * (160 + 288 + 512 + 4));
  const read = buffer(
    "Pinned/full state readback",
    readSize,
    GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  );
  const albedo = device.createTexture({
    size: [1, 1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  const environment = device.createTexture({
    size: [1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  textures.push(albedo, environment);
  device.queue.writeTexture(
    { texture: albedo },
    new Uint8Array([51, 102, 153, 255]),
    { bytesPerRow: 4 },
    [1, 1]
  );
  device.queue.writeTexture(
    { texture: environment },
    new Uint8Array([255, 255, 255, 255]),
    { bytesPerRow: 4 },
    [1, 1]
  );
  const declarations = /* wgsl */ `
struct Frame {
  camera: vec4f, origin: vec4f, sun_direction: vec4f, sun_irradiance: vec4f,
  occlusion: vec4f, scales: vec4f, previous_parity: u32, parity: u32, frame: u32, base_samples: u32,
}
@group(2) @binding(0) var<uniform> parameters: Frame;
@group(2) @binding(1) var diffuseTex: texture_2d_array<f32>;
@group(2) @binding(2) var environmentTex: texture_2d<f32>;
@group(2) @binding(3) var noiseTex: texture_2d<f32>;
@group(2) @binding(4) var imageSampler: sampler;
var<private> instanceIndex: u32;
struct Ray { origin: vec3f, direction: vec3f, }
struct DonorHit { dist: f32, didHit: bool, normal: vec3f, barycoord: vec3f, indices: vec3u, }
fn native_material_constant(base: u32, slot: u32) -> f32 {
  return bitcast<f32>(world_ray_directory[world_ray_directory[4] + base + slot]);
}
${material.source}
${worldRayInlineWgsl(scene.plan, true)}
fn bvhIntersectFirstHit(ray: Ray) -> DonorHit {
  let wr = WorldRay(ray.origin, 0.0, ray.direction, 3.402823466e38);
  let hit = worldRayClosest(wr, instanceIndex, false);
  var result: DonorHit;
  result.didHit = hit.status == 0u;
  result.dist = hit.distance;
  if (result.didHit) { result.normal = worldRayMaterialHit(wr, hit).normal; }
  return result;
}
fn getVertexAttribute(bary: vec3f, indices: vec3u) -> vec3f { return vec3f(0.0); }
`;
  const code = `${declarations}
${pinnedSurfelWgsl(k, true)}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id: vec3u) {
  instanceIndex = id.x;
  compute(diffuseTex, imageSampler, environmentTex, imageSampler, parameters.scales.x,
    parameters.scales.w, parameters.frame, parameters.sun_direction.xyz, parameters.sun_irradiance.xyz,
    parameters.camera.xyz, parameters.origin.xyz, noiseTex, 0u, ${k}u,
    parameters.occlusion, parameters.base_samples, parameters.sun_irradiance.w, parameters.scales.y, parameters.scales.z);
}`;
  try {
    const storage = (binding, write = false) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: write ? "storage" : "read-only-storage" }
    });
    const traceBindings = [0, 1, 2, 3, 4, 6, 9, 10, 11, 12];
    const layouts = [
      device.createBindGroupLayout({ entries: traceBindings.map((b) => storage(b, b === 3)) }),
      device.createBindGroupLayout({ entries: resources.map((_, b) => storage(b, b !== 0 && b !== 5)) }),
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          ...[1, 2, 3].map((b) => ({
            binding: b,
            visibility: GPUShaderStage.COMPUTE,
            texture: { viewDimension: b === 1 ? "2d-array" : "2d" }
          })),
          { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
        ]
      }),
      device.createBindGroupLayout({ entries: material.layoutEntries })
    ];
    const module = device.createShaderModule({ label: "Pinned donor complete integrator", code });
    const info = await module.getCompilationInfo();
    assert.deepEqual(
      info.messages.filter((m) => m.type === "error").map((m) => m.message),
      []
    );
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module, entryPoint: "main" }
    });
    const traceResources = [
      scene.arena,
      scene.top,
      scene.directory,
      stack,
      scene.instances,
      scene.coverage,
      ...scene.banks
    ];
    const groups = [
      device.createBindGroup({
        layout: layouts[0],
        entries: traceResources.map((b, i) => ({ binding: traceBindings[i], resource: { buffer: b } }))
      }),
      device.createBindGroup({
        layout: layouts[1],
        entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } }))
      }),
      device.createBindGroup({
        layout: layouts[2],
        entries: [
          { binding: 0, resource: { buffer: frameBuffer } },
          { binding: 1, resource: albedo.createView({ dimension: "2d-array" }) },
          { binding: 2, resource: environment.createView() },
          { binding: 3, resource: noise.createView() },
          { binding: 4, resource: device.createSampler({ minFilter: "linear", magFilter: "linear" }) }
        ]
      }),
      device.createBindGroup({ layout: layouts[3], entries: material.entries })
    ];
    const results = [];
    for (const fixture of [
      { name: "newborn-32", age: 1, guiding: false, inconsistency: 1 },
      { name: "temporal-light-step-recovery", age: 80, guiding: true, inconsistency: 0, steps: 96 },
      { name: "stable-4-guided", age: 80, guiding: true, inconsistency: 0 },
      { name: "unstable-16-guided", age: 80, guiding: true, inconsistency: 1 },
      { name: "guide-ramp-8", age: 8, guiding: true, inconsistency: 0.5 },
      { name: "previous-only-64lanes", age: 80, guiding: true, inconsistency: 0, multi: true },
      { name: "sun-jump", age: 80, guiding: true, inconsistency: 0, sun: 12 },
      { name: "sun-ramp-low", age: 80, guiding: true, inconsistency: 0, sun: 0.25 },
      { name: "sun-direction-change", age: 80, guiding: true, inconsistency: 0, direction: [0, 1, 0] },
      { name: "rigid-receiver-shift", age: 80, guiding: true, inconsistency: 0, shift: 0.18 },
      { name: "donor-room-boost-1.2", age: 80, guiding: true, inconsistency: 0, boost: 1.2 }
    ]) {
      const local = new Uint32Array(pool.layout.words),
        f = new Float32Array(local.buffer);
      const spatial = new Float32Array(k * 8),
        moments = new Float32Array(k * 40);
      const guiding = new Float32Array(k * 72),
        radial = new Float32Array(k * 128);
      for (let s = 0; s < k; s++) {
        const receiver = s < 32;
        const p = [(s % 4) * 0.025 - 0.0375 + (fixture.shift ?? 0), 0, receiver ? 0.2 : 0];
        const n = [0, 0, receiver ? -1 : 1];
        spatial.set([...p, 100 - fixture.age, ...n, 0], s * 8);
        f.set([...p, 0, ...n, 0], pool.layout.spatial + s * 8);
        local[pool.layout.spatial + s * 8 + 3] = 100 - fixture.age;
        const state = [
          receiver ? 0.2 : 2,
          receiver ? 0.3 : 3,
          receiver ? 0.4 : 4,
          40,
          0.15,
          0.25,
          0.35,
          0.5,
          0.7,
          0.8,
          0.9,
          fixture.inconsistency
        ];
        moments.set(state, s * 20);
        f.set(state, pool.layout.moments[0] + s * 12);
        if (fixture.guiding) {
          for (let i = 0; i < 64; i++) guiding[s * 72 + i] = (i + 1) * 0.0001;
          for (let row = 0; row < 8; row++) {
            let sum = 0;
            for (let x = 0; x < 8; x++) sum = Math.fround(sum + guiding[s * 72 + row * 8 + x]);
            guiding[s * 72 + 64 + row] = sum;
          }
        }
        f.set(guiding.subarray(s * 72, (s + 1) * 72), pool.layout.guiding + s * 72);
        // Previous moments are immutable readers in both invocations/WGs;
        // seeded radial next starts at the exact same previous publication.
        for (let i = 0; i < 16; i++) {
          const d = 0.48;
          const m = [d, d * d, d ** 3, d ** 4];
          radial.set(m, s * 64 + i * 4);
          radial.set(m, (k + s) * 64 + i * 4);
          f.set(m, pool.layout.radial[0] + s * 64 + i * 4);
        }
        local[pool.layout.active[1] + s] = s;
      }
      const trajectory = [];
      for (let step = 0; step < (fixture.steps ?? 1); step++) {
        const intensity = fixture.steps ? (step < 16 || step >= 64 ? 1 : 8) : (fixture.sun ?? 1);
        const input = {
          camera: [0, 0, 0],
          sunDirection: fixture.direction ?? [0, 0, 1],
          sunIrradiance: [intensity, intensity, intensity],
          environmentScale: 1,
          directScale: 1,
          indirectScale: fixture.multi ? 1 : 0,
          environmentLod: 0,
          frame: 100 + step,
          previousParity: 0,
          parity: 1,
          baseSamples: 4,
          albedoBoost: fixture.boost ?? 1
        };
        device.queue.writeBuffer(pool.buffer, 0, local);
        device.queue.writeBuffer(pool.control, 0, new Uint32Array([0, k]));
        device.queue.writeBuffer(pool.indirect, 0, new Uint32Array([1, 1, 1, 0, 2, 1, 1, 0]));
        device.queue.writeBuffer(resources[0], 0, spatial);
        device.queue.writeBuffer(resources[1], 0, moments);
        device.queue.writeBuffer(resources[2], 0, guiding);
        device.queue.writeBuffer(resources[3], 0, radial);
        device.queue.writeBuffer(resources[4], 0, new Uint32Array(k));
        const bytes = new ArrayBuffer(112),
          ff = new Float32Array(bytes),
          uu = new Uint32Array(bytes);
        ff.set(input.camera, 0);
        ff.set([0.001, 0.001, 0.001], 4);
        ff.set(input.sunDirection, 8);
        ff.set(input.sunIrradiance, 12);
        ff[15] = input.albedoBoost;
        ff.set([1.2, 0.2, 0.25, 0.15], 16);
        ff.set([1, 1, input.indirectScale, 0], 20);
        uu.set([0, 1, input.frame, 4], 24);
        device.queue.writeBuffer(frameBuffer, 0, bytes);
        let command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        if (step === 0) grid.encode(command, input.camera, 1);
        integrate.encode(command, input);
        command.copyBufferToBuffer(pool.buffer, 0, read, 0, pool.buffer.size);
        command.finish();
        await command.gpuDone;
        await read.mapAsync(GPUMapMode.READ);
        const localBytes = read.getMappedRange().slice(0, pool.buffer.size);
        read.unmap();
        const lf = new Float32Array(localBytes),
          lu = new Uint32Array(localBytes);
        command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        const pass = command.gpu_encoder.beginComputePass();
        pass.setPipeline(pipeline);
        groups.forEach((g, i) => pass.setBindGroup(i, g));
        pass.dispatchWorkgroups(2);
        pass.end();
        let at = 0;
        for (const b of resources.slice(1, 5)) {
          command.copyBufferToBuffer(b, 0, read, at, b.size);
          at += b.size;
        }
        command.finish();
        await command.gpuDone;
        await read.mapAsync(GPUMapMode.READ);
        const reference = read.getMappedRange().slice(0, at);
        read.unmap();
        const rf = new Float32Array(reference),
          ru = new Uint32Array(reference);
        const guidingAt = k * 40,
          radialAt = guidingAt + k * 72,
          touchAt = radialAt + k * 128;
        let maxError = 0;
        const near = (actual, expected, label) => {
          const error = Math.abs(actual - expected);
          maxError = Math.max(maxError, error);
          assert.ok(
            Number.isFinite(actual) && error <= 2e-5 + 2e-4 * Math.abs(expected),
            `${fixture.name}/${label}: ${actual} != pinned ${expected}`
          );
        };
        for (let s = 0; s < k; s++) {
          for (let i = 0; i < 12; i++)
            near(lf[pool.layout.moments[1] + s * 12 + i], rf[(k + s) * 20 + i], `moments/${s}/${i}`);
          for (let i = 0; i < 72; i++)
            near(lf[pool.layout.guiding + s * 72 + i], rf[guidingAt + s * 72 + i], `guiding/${s}/${i}`);
          for (let i = 0; i < 64; i++)
            near(lf[pool.layout.radial[1] + s * 64 + i], rf[radialAt + (k + s) * 64 + i], `radial/${s}/${i}`);
          assert.equal(lu[pool.layout.touched + s], ru[touchAt + s], `${fixture.name}/importance/${s}`);
        }
        trajectory.push({
          step,
          intensity,
          maxError,
          mean: lf[pool.layout.moments[1]],
          inconsistency: lf[pool.layout.moments[1] + 11]
        });
        for (let s = 0; s < k; s++) {
          f.set(
            lf.subarray(pool.layout.moments[1] + s * 12, pool.layout.moments[1] + s * 12 + 12),
            pool.layout.moments[0] + s * 12
          );
          f.set(
            lf.subarray(pool.layout.radial[1] + s * 64, pool.layout.radial[1] + s * 64 + 64),
            pool.layout.radial[0] + s * 64
          );
          f.set(
            lf.subarray(pool.layout.guiding + s * 72, pool.layout.guiding + (s + 1) * 72),
            pool.layout.guiding + s * 72
          );
          moments.set(rf.subarray((k + s) * 20, (k + s + 1) * 20), s * 20);
          radial.set(rf.subarray(radialAt + (k + s) * 64, radialAt + (k + s + 1) * 64), s * 64);
          radial.set(radial.subarray(s * 64, (s + 1) * 64), (k + s) * 64);
        }
        guiding.set(rf.subarray(guidingAt, guidingAt + k * 72));
        local.fill(0, pool.layout.touched, pool.layout.touched + k);
      }
      results.push({
        name: fixture.name,
        surfels: k,
        workgroups: 2,
        comparedScalars: k * 148 * trajectory.length,
        maxError: Math.max(...trajectory.map((t) => t.maxError)),
        ...(fixture.steps ? { trajectory } : {})
      });
    }
    return results;
  } finally {
    for (const b of owned) b.destroy();
    for (const t of textures) t.destroy();
  }
}
