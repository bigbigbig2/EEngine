// Imported only by the diagnostic browser host. Runs both kernels against the
// same frozen production inputs; never installs a second renderer path.
import { scgiPreviousIrradianceWgsl } from "/@fs/__ROOT__/engine/src/shaders/scgi_estimator.ts";
import { SCGI_SPATIAL_WGSL } from "/@fs/__ROOT__/engine/src/render/gi/ScgiSpatial.ts";
import { SCGI_RECEIVER_SNAPSHOT_WGSL } from "/@fs/__ROOT__/engine/src/render/gi/ScgiReceiverSnapshot.ts";
import { scgiCacheRequestWgsl } from "/@fs/__ROOT__/engine/src/shaders/scgi_cache.ts";

window.__replaySearch = async function () {
  const frozen = window.__convergence.searchInputs(),
    device = renderer.device;
  const { plan, arena, profile } = frozen;
  const words = new Uint32Array(8),
    floats = new Float32Array(words.buffer);
  words.set([
    1,
    frozen.settings.lighting_epoch,
    frozen.settings.material_epoch,
    frozen.settings.environment_epoch,
    frozen.settings.view_dependent,
    frozen.settings.view_epoch
  ]);
  floats.set([frozen.settings.normal_cosine, frozen.settings.plane_scale], 6);
  const params = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(params, 0, words);
  const outputs = [0, 1].map(() =>
    device.createBuffer({
      size: profile.batchRays * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    })
  );
  const read = device.createBuffer({
    size: outputs[0].size * 2,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const base = scgiPreviousIrradianceWgsl(plan);
  const identity = `          var compatible = true;
          for (var i = 0u; i < 12u; i++) {
            compatible = compatible && (!scgi_support_identity_lane(i) ||
              atomicLoad(&world[patch_at + 8u + i]) == atomicLoad(&estimate[path + 32u + i]));
          }
`;
  const gate = "          if (!compatible) { continue; }\n";
  const geometryFirst = base;
  const identityFirst = base
    .replace(identity, "")
    .replace(gate, "")
    .replace(
      "          let delta = position - wv(patch_at);",
      identity + "          let delta = position - wv(patch_at);"
    )
    .replace("if (dot(n, normal)", "if (!compatible || dot(n, normal)");
  if (identityFirst === geometryFirst || !base.includes(identity))
    throw new Error("Replay no longer matches production search");
  const pipelines = [];
  const resources = [...frozen.buffers];
  const constants = `const PATCH:u32=${plan.world.ranges.patches.offset / 4}u;
const CACHE:u32=${plan.world.ranges.cacheState.offset / 4}u;
const MAP:u32=${plan.world.ranges.map.offset / 4}u;
const COHORTS:u32=${arena.ranges.cohorts.offset / 4}u;
const Y0:f32=0.28209479177387814; const Y1:f32=0.4886025119029199;`;
  for (const kernel of [identityFirst, geometryFirst]) {
    const code = `${SCGI_RECEIVER_SNAPSHOT_WGSL}
${SCGI_SPATIAL_WGSL}
struct Settings {previous_valid:u32,lighting_epoch:u32,material_epoch:u32,environment_epoch:u32,
view_dependent:u32,view_epoch:u32,normal_cosine:f32,plane_scale:f32,}
@group(0) @binding(0) var<storage,read_write> world:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> previous:array<u32>;
@group(0) @binding(2) var<storage,read_write> estimate:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> scratch:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read> receivers:ScgiReceiverPublication;
@group(0) @binding(5) var<uniform> settings:Settings;
@group(0) @binding(6) var<storage,read_write> output:array<vec4f>;
${constants}
fn wf(at:u32)->f32{return bitcast<f32>(atomicLoad(&world[at]));}
fn wv(at:u32)->vec3f{return vec3f(wf(at),wf(at+1u),wf(at+2u));}
fn ef(at:u32)->f32{return bitcast<f32>(atomicLoad(&estimate[at]));}
fn ev(at:u32)->vec3f{return vec3f(ef(at),ef(at+1u),ef(at+2u));}
fn pv(at:u32)->vec3f{return bitcast<vec3f>(vec3u(previous[at],previous[at+1u],previous[at+2u]));}
${scgiCacheRequestWgsl(plan)}
${kernel}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=atomicLoad(&estimate[7u])){return;}
 let path=${arena.ranges.paths.offset / 4}u+id.x*60u;
 output[id.x]=vec4f(0.0);
 if(atomicLoad(&estimate[path+53u])!=0u){return;}
 output[id.x]=vec4f(previous_irradiance(path,0xffffffffu),1.0);
}`;
    pipelines.push(
      await device.createComputePipelineAsync({
        layout: "auto",
        compute: { entryPoint: "main", module: device.createShaderModule({ code }) }
      })
    );
  }
  const groups = pipelines.map((pipeline, i) =>
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [...resources, params, outputs[i]].map((buffer, binding) => ({
        binding,
        resource: { buffer }
      }))
    })
  );
  const times = [[], []];
  try {
    for (let iteration = 0; iteration < 24; iteration++) {
      const order = iteration % 2 ? [1, 0] : [0, 1],
        query = device.createQuerySet({ type: "timestamp", count: 4 });
      const resolve = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      });
      const timing = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      });
      const encoder = device.createCommandEncoder();
      for (let j = 0; j < 2; j++) {
        const variant = order[j],
          pass = encoder.beginComputePass({
            timestampWrites: {
              querySet: query,
              beginningOfPassWriteIndex: j * 2,
              endOfPassWriteIndex: j * 2 + 1
            }
          });
        pass.setPipeline(pipelines[variant]);
        pass.setBindGroup(0, groups[variant]);
        pass.dispatchWorkgroups(Math.ceil(profile.batchRays / 64));
        pass.end();
      }
      encoder.resolveQuerySet(query, 0, 4, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, timing, 0, 32);
      outputs.forEach((buffer, i) =>
        encoder.copyBufferToBuffer(buffer, 0, read, i * buffer.size, buffer.size)
      );
      device.queue.submit([encoder.finish()]);
      await timing.mapAsync(GPUMapMode.READ);
      const ticks = new BigUint64Array(timing.getMappedRange());
      order.forEach((variant, j) => times[variant].push(Number(ticks[j * 2 + 1] - ticks[j * 2]) / 1e6));
      timing.unmap();
      timing.destroy();
      resolve.destroy();
      query.destroy();
      await read.mapAsync(GPUMapMode.READ);
      const result = new Uint32Array(read.getMappedRange()),
        count = outputs[0].size / 4;
      for (let i = 0; i < count; i++)
        if (result[i] !== result[count + i]) throw new Error(`Search replay mismatch ${iteration}/${i}`);
      read.unmap();
    }
    return {
      times,
      rays: profile.batchRays,
      exact: true,
      comparison: "same frozen topology/numeric/material paths; geometry-first candidate vs production"
    };
  } finally {
    for (const buffer of [...resources, params, ...outputs, read]) buffer.destroy();
  }
};
