import {
  SURFACE_AUDIT_FIELDS,
  SURFACE_AUDIT_BIN_CAPACITY,
  BPP_CENSUS_FIELDS,
  BPP_CENSUS_WORD_OFFSET
} from "../../../engine/src/devtools/SurfaceAuditMetrics.ts";
import { GpuMetricReadback } from "../../../engine/src/devtools/GpuMetricReadback.ts";
import { beginNativeComputePass } from "../../../engine/src/devtools/NativeScopes.ts";
import { GPU_VISIBILITY_KEY_WGSL } from "../../../engine/src/gpu/GpuVisibilityKeyAbi.ts";
import { GPU_INSTANCE_RECORD_WGSL } from "../../../engine/src/gpu/GpuInstanceAbi.ts";
import { GPU_FRAME_INSTANCE_WGSL } from "../../../engine/src/gpu/GpuFrameInstanceAbi.ts";
import { FINAL_PIXEL_DIRECTORY_WGSL } from "../../../engine/src/gpu/FinalPixelAbi.ts";
import { nativePublicationAccessors } from "../../../engine/src/gpu/NativePublicationAbi.ts";
import { BPP_QUAD_CENSUS_WGSL, bppMaterialFlags } from "./bpp-census.mjs";

// Attached only by the explicit workload host. Shares the production command,
// FrameHandle and bounded GpuMetricReadback; never creates an encoder or submit.
export async function prepareSurfaceAudit(renderer) {
  const device = renderer.device,
    runtime = renderer.devtools;
  const bytes = SURFACE_AUDIT_FIELDS.length * 4;
  if (SURFACE_AUDIT_FIELDS[BPP_CENSUS_WORD_OFFSET] !== BPP_CENSUS_FIELDS[0]) {
    throw Error("B++ census offset disagrees with the metric ABI");
  }
  const recipes = new Map();
  const neutral = device.createBuffer({
    label: "Surface audit absent receiver",
    size: 4,
    usage: GPUBufferUsage.STORAGE
  });
  const buffer = device.createBuffer({
    label: "Surface audit census",
    size: bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  });
  const accounting = renderer.graphics.resource_accounting;
  const handle = accounting.created(
    { kind: "buffer", category: "profiler", owner: "SurfaceAudit", bytes, label: "Surface audit census" },
    buffer
  );
  const destroyBuffer = () => {
    buffer.destroy();
    accounting.destroyed(handle);
    neutral.destroy();
    for (const { buffer, handle } of recipes.values()) {
      buffer.destroy();
      accounting.destroyed(handle);
    }
    recipes.clear();
  };
  const readback = new GpuMetricReadback(device, runtime, {
    byteLength: bytes,
    slotCount: 3,
    fields: SURFACE_AUDIT_FIELDS.map((name, index) => ({
      metric: runtime.catalog.metricIndex(`surface.audit.${name}`),
      byteOffset: index * 4,
      encoding: "u32"
    })),
    label: "Surface audit",
    accounting: renderer.graphics.resource_accounting
  });
  const module = device.createShaderModule({
    label: "Surface audit exact tile census",
    code: `
${GPU_VISIBILITY_KEY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}
@group(0) @binding(0) var visibility: texture_2d<u32>;
@group(0) @binding(1) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> materials: array<u32>;
${nativePublicationAccessors("materials")}
@group(0) @binding(3) var<storage, read_write> stats: array<atomic<u32>>;
var<workgroup> keys: array<vec2u, 64>;
var<workgroup> bins: array<u32, 64>;
${BPP_QUAD_CENSUS_WGSL}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  var key = vec2u(0xffffffffu); var bin = 0xffffffffu;
  if all(id.xy < textureDimensions(visibility)) {
    key = textureLoad(visibility, vec2i(id.xy), 0).xy;
    let decoded = eengine_visibility_key_decode(key);
    if decoded.valid != 0u && decoded.empty == 0u && decoded.instance_slot < arrayLength(&instances) {
      let material = instances[decoded.instance_slot].source.material_handle;
      if material < native_material_count() {
        let entry = native_material_entry(material);
        if entry.program_index != 0xffffffffu && entry.execution_bin < ${SURFACE_AUDIT_BIN_CAPACITY}u {
          bin = entry.execution_bin;
        }
      }
    }
  }
  keys[lane] = key; bins[lane] = bin;
  workgroupBarrier();
  bpp_quad_census(id.xy, lane);
  // One lane per tile performs a bounded exact census; global atomics are per
  // tile/bin, never per pixel. This deliberately slow census is timed separately.
  if lane == 0u {
    var active_pixels = 0u; var unique = 0u; var invalid = 0u;
    for(var i=0u; i<64u; i++) {
      if bins[i] == 0xffffffffu {
        if any(keys[i] != vec2u(0xffffffffu)) { invalid++; }
        continue;
      }
      active_pixels++;
      var first = true;
      for(var j=0u;j<i;j++) { if all(keys[i] == keys[j]) { first=false; break; } }
      if first { unique++; }
      var first_bin=true;
      for(var j=0u;j<i;j++) { if bins[i] == bins[j] { first_bin=false; break; } }
      if first_bin {
        var n=0u; var same=true;
        for(var j=i;j<64u;j++) { if bins[j] == bins[i] { n++; same = same && all(keys[j] == keys[i]); } }
        atomicAdd(&stats[16u+bins[i]],n);
        atomicAdd(&stats[${16 + SURFACE_AUDIT_BIN_CAPACITY}u+bins[i]],1u);
        atomicAdd(&stats[15],1u);
        if same { atomicAdd(&stats[12],1u); atomicAdd(&stats[14],1u); }
        else { atomicAdd(&stats[13],1u); atomicAdd(&stats[14],n); }
      }
    }
    atomicAdd(&stats[3],active_pixels); atomicAdd(&stats[4],invalid);
    atomicAdd(&stats[282u + active_pixels],1u);
    atomicAdd(&stats[11],unique);
    if active_pixels == 0u { atomicAdd(&stats[0],1u); }
    else {
      if active_pixels == 64u { atomicAdd(&stats[1],1u); } else { atomicAdd(&stats[2],1u); }
      var h=10u;
      if unique == 1u { h=5u; } else if unique == 2u { h=6u; }
      else if unique <= 4u { h=7u; } else if unique <= 8u { h=8u; }
      else if unique <= 16u { h=9u; }
      atomicAdd(&stats[h],1u);
    }
  }
}`
  });
  const info = await module.getCompilationInfo();
  if (info.messages.some((message) => message.type === "error")) {
    readback.destroy();
    destroyBuffer();
    throw Error(
      JSON.stringify(
        info.messages.map((m) => ({ message: m.message, line: m.lineNum, column: m.linePos, type: m.type }))
      )
    );
  }
  let pipeline;
  try {
    pipeline = await device.createComputePipelineAsync({
      label: "Surface audit",
      // Seed is RGBA32F. Auto layout can require filterability even though the
      // census only textureLoads; this device need not enable float32-filterable.
      layout: device.createPipelineLayout({
        bindGroupLayouts: [
          device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
              ...[1, 2, 8, 9].map((binding) => ({
                binding,
                visibility: GPUShaderStage.COMPUTE,
                buffer: { type: "read-only-storage" }
              })),
              { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
              { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
              ...[5, 6, 7].map((binding) => ({
                binding,
                visibility: GPUShaderStage.COMPUTE,
                texture: { sampleType: "unfilterable-float" }
              }))
            ]
          })
        ]
      }),
      compute: { module, entryPoint: "main" }
    });
  } catch (error) {
    readback.destroy();
    destroyBuffer();
    throw error;
  }
  return {
    bytes,
    encode(command, input) {
      if (input.publication.bins.length > SURFACE_AUDIT_BIN_CAPACITY)
        throw Error("Surface audit bin capacity exceeded");
      const frame = command.diagnostics?.frame;
      if (!frame || !runtime.frameProfile(frame)?.groups.includes("surface-audit")) return;
      const encoder = command.gpu_encoder;
      let recipe = recipes.get(input.publication);
      if (!recipe) {
        const values = bppMaterialFlags(input.publication);
        const recipeBuffer = device.createBuffer({
          label: "Surface audit immutable material flags",
          size: values.byteLength,
          usage: GPUBufferUsage.STORAGE,
          mappedAtCreation: true
        });
        new Uint32Array(recipeBuffer.getMappedRange()).set(values);
        recipeBuffer.unmap();
        recipe = {
          buffer: recipeBuffer,
          handle: accounting.created(
            {
              kind: "buffer",
              category: "profiler",
              owner: "SurfaceAudit",
              bytes: values.byteLength,
              label: recipeBuffer.label
            },
            recipeBuffer
          )
        };
        recipes.set(input.publication, recipe);
      }
      encoder.clearBuffer(buffer);
      encoder.copyBufferToBuffer(input.geometry.completion, 0, buffer, 347 * 4, 80);
      const group = device.createBindGroup({
        label: "Surface audit snapshot",
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: input.visibility.createView() },
          { binding: 1, resource: { buffer: input.geometry.instances } },
          { binding: 2, resource: { buffer: input.publication.data } },
          { binding: 3, resource: { buffer } },
          { binding: 4, resource: input.temporal.identity.createView() },
          { binding: 5, resource: input.temporal.seed.createView() },
          { binding: 6, resource: input.reactive.createView() },
          { binding: 7, resource: input.output.createView() },
          { binding: 8, resource: { buffer: input.reflections?.receivers ?? neutral } },
          { binding: 9, resource: { buffer: recipe.buffer } }
        ]
      });
      const pass = beginNativeComputePass(encoder, 296, { label: "Surface audit" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(input.width / 8), Math.ceil(input.height / 8));
      pass.end();
      command.onBeforeFinish.addOne(() => {
        const ticket = readback.encode(encoder, buffer, frame);
        if (!ticket) return;
        const diagnostics = command.diagnostics,
          issued = diagnostics.issued;
        diagnostics.issued = function (receipt) {
          issued.call(this, receipt);
          readback.markIssued(ticket, { ...receipt, deviceEpoch: frame.deviceEpoch });
        };
        command.observeSubmission({
          submitted() {},
          aborted(cause) {
            readback.abort(ticket, cause);
          },
          failed() {}
        });
      });
    },
    copySssr(encoder, counts, args, lobe) {
      if (!Number.isInteger(lobe) || lobe < 0 || lobe > 1) {
        throw Error("Surface audit lobe must address one of the two reserved counter slots");
      }
      encoder.copyBufferToBuffer(counts, 0, buffer, (272 + lobe * 2) * 4, 8);
      encoder.copyBufferToBuffer(args, 0, buffer, (276 + lobe * 3) * 4, 12);
    },
    async destroy() {
      await device.queue.onSubmittedWorkDone();
      readback.destroy();
      destroyBuffer();
    }
  };
}
