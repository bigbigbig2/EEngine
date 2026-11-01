import { scgiSupportOccupancyWgsl } from "../../.test-dist/shaders/scgi_support.js";
import assert from "node:assert/strict";
import { SCGI_RECEIVER_SNAPSHOT_WGSL } from "../../.test-dist/render/gi/ScgiReceiverSnapshot.js";
import { scgiPreviousIrradianceWgsl } from "../../.test-dist/shaders/scgi_estimator.js";
import { SCGI_SPATIAL_WGSL } from "../../.test-dist/render/gi/ScgiSpatial.js";
import { scgiCacheRequestWgsl } from "../../.test-dist/shaders/scgi_cache.js";
import { planScgiAllocation } from "../../.test-dist/render/gi/ScgiCapacity.js";

// Independent CPU address and f64 convolution, not production lookup helpers.
function octBin(n) {
  const r = [
    0.34034 * n[0] - 0.30925 * n[1] + 0.888 * n[2],
    -0.30925 * n[0] + 0.85502 * n[1] + 0.41629 * n[2],
    -0.888 * n[0] - 0.41629 * n[1] + 0.19536 * n[2]
  ];
  const d = r.reduce((sum, v) => sum + Math.abs(v), 0);
  let x = r[0] / d,
    y = r[1] / d;
  if (r[2] < 0) [x, y] = [(1 - Math.abs(y)) * (x >= 0 ? 1 : -1), (1 - Math.abs(x)) * (y >= 0 ? 1 : -1)];
  return [x, y].map((v) => Math.floor(Math.max(0, Math.min(3.99999, (v * 0.5 + 0.5) * 4))));
}

export async function runScgiContinuationGpu(device) {
  const plan = planScgiAllocation(device.limits, {
    width: 1,
    height: 1,
    resolution: 8,
    cascades: 1,
    patches: 4,
    updates: 4,
    requests: 4,
    bounceRequests: 4,
    rayBatch: 8
  });
  const patchBase = plan.world.ranges.patches.offset / 4,
    cacheBase = plan.world.ranges.cacheState.offset / 4;
  const mapBase = plan.world.ranges.map.offset / 4,
    numericBase = plan.numeric.ranges.irradiance.offset / 4;
  const resources = [];
  const buffer = (size, usage) => {
    const b = device.createBuffer({ size, usage });
    resources.push(b);
    return b;
  };
  const world = buffer(plan.world.bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const previous = buffer(plan.numeric.bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const scratch = buffer(plan.scratch.bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const estimate = buffer(1024, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
  const output = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const params = buffer(32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const read = buffer(16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const receivers = buffer(136, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(receivers, 0, new Uint32Array([1, 32, 1, 33]));
  const occupancy = buffer(plan.support.bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const build = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      entryPoint: "main",
      module: device.createShaderModule({ code: scgiSupportOccupancyWgsl(plan) })
    }
  });
  const buildGroup = device.createBindGroup({
    layout: build.getBindGroupLayout(0),
    entries: [world, occupancy].map((buffer, binding) => ({ binding, resource: { buffer } }))
  });
  const code = `
${SCGI_RECEIVER_SNAPSHOT_WGSL}
${SCGI_SPATIAL_WGSL}
struct Settings {previous_valid:u32,lighting_epoch:u32,material_epoch:u32,environment_epoch:u32,
 view_dependent:u32,view_epoch:u32,normal_cosine:f32,plane_scale:f32,}
@group(0) @binding(0) var<storage,read_write> world:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read_write> scratch:array<atomic<u32>>;
@group(0) @binding(2) var<storage,read> previous:array<u32>;
@group(0) @binding(3) var<storage,read_write> estimate:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> output:vec4f;
@group(0) @binding(5) var<uniform> settings:Settings;
@group(0) @binding(6) var<storage,read> receivers:ScgiReceiverPublication;
@group(0) @binding(7) var<storage,read> support_occupancy:array<u32>;
const PATCH:u32=${patchBase}u; const CACHE:u32=${cacheBase}u; const MAP:u32=${mapBase}u;
const COHORTS:u32=64u; const Y0:f32=0.28209479177387814; const Y1:f32=0.4886025119029199;
fn wf(at:u32)->f32{return bitcast<f32>(atomicLoad(&world[at]));}
fn wv(at:u32)->vec3f{return vec3f(wf(at),wf(at+1u),wf(at+2u));}
fn ef(at:u32)->f32{return bitcast<f32>(atomicLoad(&estimate[at]));}
fn ev(at:u32)->vec3f{return vec3f(ef(at),ef(at+1u),ef(at+2u));}
fn hitv(path:u32,word:u32)->vec3f{return ev(path+word);}
fn hitf(path:u32,word:u32)->f32{return ef(path+word);}
fn path_identity(path:u32)->array<u32,16>{
 var identity:array<u32,16>;
 for(var i=0u;i<16u;i++){identity[i]=atomicLoad(&estimate[path+32u+i]);}
 return identity;
}
fn pv(at:u32)->vec3f{return bitcast<vec3f>(vec3u(previous[at],previous[at+1u],previous[at+2u]));}
${scgiCacheRequestWgsl(plan)}
${scgiPreviousIrradianceWgsl(plan)}
@compute @workgroup_size(1) fn main(){
 let value=previous_irradiance(128u,0u);
 output=vec4f(value,f32(atomicLoad(&estimate[17u])));
}`;
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { entryPoint: "main", module: device.createShaderModule({ code }) }
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [world, scratch, previous, estimate, output, params, receivers, occupancy].map((b, binding) => ({
      binding,
      resource: { buffer: b }
    }))
  });
  const identity = [
    0xffffffff, 0xfffffffe, 41, 97, 0xfffffffd, 73, 19, 23, 0xfffffffc, 29, 31, 37, 43, 0, 0, 0
  ];
  const normal = [0, 0, 1];
  const cases = [
    "neighbor",
    "negative",
    "boundary",
    "large",
    "tilted",
    "plane",
    "normal",
    "lifetime",
    "transport",
    "invalid",
    "epoch",
    "zero",
    "HDR",
    ...[0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11].map((i) => "identity" + i)
  ];
  let maximumError = 0;
  try {
    for (const name of cases) {
      const w = new Uint32Array(plan.world.bytes / 4),
        wf = new Float32Array(w.buffer);
      const n = new Uint32Array(plan.numeric.bytes / 4),
        nf = new Float32Array(n.buffer);
      const e = new Uint32Array(256),
        ef = new Float32Array(e.buffer);
      const s = new Uint32Array(plan.scratch.bytes / 4);
      w.set([1, 7, 1, 0, 3, 4, 5, 0]);
      n.set(w.slice(0, 8));
      w.fill(0xffffffff, mapBase, mapBase + plan.world.ranges.map.bytes / 4);
      wf[27] = 1;
      w[19] = 1;
      w[cacheBase + 3] = 1;
      w[cacheBase + 2] = 1;
      const x = name === "negative" ? -1.01 : name === "large" ? 10001 : name === "boundary" ? 1 : 1.01;
      const receiverNormal = name === "tilted" ? [0, 0.6, 0.8] : normal;
      w.set(new Uint32Array(new Int32Array([Math.floor(x) - 4, -4, -4]).buffer), 40);
      ef.set([x, 0, 0], 140);
      ef.set(receiverNormal, 148);
      ef.set([0, 0.6, 0.8], 136);
      e.set(identity, 160);
      const points = [
        [x - 0.35, 0, 0],
        [x + 0.45, 0, 0]
      ];
      const magnitude = name === "HDR" ? 1e30 : 1;
      const coefficients = points.map((_, i) =>
        [1 + i * 3, 2 + i, 3 + i * 2, 0.2, 0.3, 0.4, 0.1, 0.1, 0.2, 0.4, 0.2, 0.1].map((v) =>
          name === "zero" ? 0 : Math.fround(v * magnitude)
        )
      );
      const expected = [0, 0, 0];
      let total = 0;
      for (let i = 0; i < 2; i++) {
        const slot = i + 1,
          at = patchBase + slot * 76,
          old = numericBase + slot * 16;
        const point = points[i].map(Math.fround);
        if (name === "plane") point[2] = 0.03;
        const pn = name === "normal" ? [1, 0, 0] : receiverNormal;
        wf.set(point, at);
        wf.set(pn, at + 4);
        w.set(identity.slice(0, 12), at + 8);
        w[at + 23] = 11 + i;
        w[at + 31] = 21 + i;
        w[cacheBase + slot * 4 + 3] = 1;
        // Poison current A0: only previous immutable numeric is allowed.
        wf.fill(1e30, at + 40, at + 52);
        n.set([11 + i, 21 + i, 80, 1], old);
        nf.set(coefficients[i], old + 4);
        const bin = octBin(pn),
          coord = point.map((v) => Math.floor(v)),
          wrap = (v) => ((v % 8) + 8) % 8;
        const cell = ((wrap(coord[0]) * 8 + wrap(coord[1])) * 8 + wrap(coord[2])) * 16 + bin[1] * 4 + bin[0];
        w.set([slot, 11 + i], mapBase + cell * 2);
        if (name === "lifetime") n[old]--;
        if (name === "transport") n[old + 1]--;
        if (name === "invalid") n[old + 3] = 0;
        if (name.startsWith("identity")) w[at + 8 + Number(name.slice(8))]--;
        const d2 = (point[0] - x) ** 2;
        const weight = (1 - d2) ** 2;
        for (let c = 0; c < 3; c++)
          expected[c] +=
            weight *
            (0.28209479177387814 * coefficients[i][c] +
              0.4886025119029199 * (0.6 * coefficients[i][6 + c] + 0.8 * coefficients[i][9 + c]));
        total += weight;
      }
      if (name === "epoch") n[4]--;
      const accepted = ["neighbor", "negative", "boundary", "large", "tilted", "zero", "HDR"].includes(name);
      for (let c = 0; c < 3; c++) expected[c] = accepted ? expected[c] / total : 0;
      const settings = new Uint32Array([1, 3, 4, 5, 0, 0, 0, 0]);
      new Float32Array(settings.buffer).set([0.9, 0.02], 6);
      for (const [b, bytes] of [
        [world, w],
        [previous, n],
        [scratch, s],
        [estimate, e],
        [params, settings]
      ])
        device.queue.writeBuffer(b, 0, bytes);
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(build);
      pass.setBindGroup(0, buildGroup);
      pass.dispatchWorkgroups(Math.ceil(plan.cells / 1024));
      pass.end();
      const queryPass = encoder.beginComputePass();
      queryPass.setPipeline(pipeline);
      queryPass.setBindGroup(0, group);
      queryPass.dispatchWorkgroups(1);
      queryPass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, 16);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const actual = new Float32Array(read.getMappedRange());
      assert.equal(actual[3], Number(accepted), `${name}: acceptance`);
      for (let c = 0; c < 3; c++) {
        const error = Math.abs(actual[c] - expected[c]) / magnitude;
        maximumError = Math.max(maximumError, error);
        assert.ok(error < 2e-6, `${name}/${c}: ${actual[c]} vs ${expected[c]}`);
      }
      read.unmap();
    }
    return {
      cases: cases.length,
      maximumError,
      scope:
        "actual production continuation kernel, independent f64 nonconstant SH, exact identity, previous-only and conservative support"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const b of resources) b.destroy();
  }
}
