import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { INCIDENT_SCREEN_HIT_BYTES, INCIDENT_SCREEN_SETTINGS_BYTES, INCIDENT_SCREEN_TRACE_WGSL, INCIDENT_SCREEN_WORKGROUP } from "../../shaders/transport/incident_screen_trace.js";

export interface IncidentScreenTraceInput {
  readonly rays: GPUBuffer;
  /** WorldDistanceHit[48B] actual current screen candidates. Not final hits. */
  readonly hits: GPUBuffer;
  readonly count: number;
  readonly viewProjection: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly frameIndex: number;
  readonly hzb: GPUTextureView;
  readonly depth: GPUTextureView;
  readonly visibility: GPUTextureView;
  readonly rt2: GPUTextureView;
  /** Current compact dispatch [groups64,1,1,count] at byte offset. */
  readonly actualDispatch?: Readonly<{ buffer: GPUBuffer; offset: number }>;
}

const programs = new WeakMap<GPUDevice, {
  promise: Promise<GPUComputePipeline>;
  pipeline?: GPUComputePipeline;
  failure?: unknown;
}>();
function program(device: GPUDevice) {
  const old = programs.get(device); if (old) return old;
  const label = "Incident/current screen geometry candidates (FidelityFX HiZ)";
  const compute = PipelineCompilationQueue.forDevice(device).run(() => {
    const module = device.createShaderModule({ label, code: INCIDENT_SCREEN_TRACE_WGSL });
    // rg32float is unfilterable on Core WebGPU; bind explicitly, not the
    // auto-layout float filterability inference. No sampler or optional feature.
    const layout = device.createBindGroupLayout({ label, entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: INCIDENT_SCREEN_SETTINGS_BYTES } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
    ] });
    return device.createComputePipelineAsync({ label, layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module, entryPoint: "main" } });
  }, label, PipelineCompilationPriority.Material);
  const entry: {promise: Promise<GPUComputePipeline>; pipeline?: GPUComputePipeline; failure?: unknown} = { promise: compute };
  programs.set(device, entry);
  void compute.then(p => { entry.pipeline = p; }, e => { entry.failure = e; });
  return entry;
}

/** Stateless screen-candidate producer. A demand span owns its rays/hits; the
 * view owns depth/visibility/Native GBuffer + HZB. No history or display HDR. */
export class IncidentScreenTrace {
  constructor(private readonly device: GPUDevice) { }
  get ready(): boolean {
    const p = program(this.device);
    if (p.failure !== undefined) throw p.failure;
    return p.pipeline !== undefined;
  }
  prepare(): boolean { return this.ready; }
  encode(command: GPUCommandContext, input: IncidentScreenTraceInput): boolean {
    const p = program(this.device);
    if (p.failure !== undefined) throw p.failure;
    if (!p.pipeline) return false;
    const { count, rays, hits, actualDispatch } = input;
    if (!Number.isSafeInteger(count) || count < 0 || count * GI_SCENE_RAY_BYTES > rays.size || count * INCIDENT_SCREEN_HIT_BYTES > hits.size) {
      throw new RangeError("Incident screen candidates exceed compact ray/hit span");
    }
    if (count === 0) return true;
    if (input.viewProjection.length !== 16 || input.inverseViewProjection.length !== 16) throw new RangeError("Incident screen candidates require current camera matrices");
    const groups = Math.ceil(count / INCIDENT_SCREEN_WORKGROUP);
    if (groups > this.device.limits.maxComputeWorkgroupsPerDimension || count * Math.max(GI_SCENE_RAY_BYTES, INCIDENT_SCREEN_HIT_BYTES) > this.device.limits.maxStorageBufferBindingSize) {
      throw new RangeError("Incident screen candidate span exceeds device limits");
    }
    if (actualDispatch && (!Number.isInteger(actualDispatch.offset) || actualDispatch.offset < 0 || actualDispatch.offset % 4 !== 0 || actualDispatch.offset + 16 > actualDispatch.buffer.size || actualDispatch.buffer.size > this.device.limits.maxStorageBufferBindingSize)) {
      throw new RangeError("Incident screen candidates require actual 64-lane dispatch and count record");
    }
    const data = new ArrayBuffer(INCIDENT_SCREEN_SETTINGS_BYTES);
    const f = new Float32Array(data), u = new Uint32Array(data);
    f.set(input.viewProjection, 0); f.set(input.inverseViewProjection, 16);
    u.set([count, input.frameIndex >>> 0, actualDispatch ? actualDispatch.offset / 4 + 3 : 0xffffffff, 0], 32);
    const settings = command.allocateTransientBufferAndLoad(data, GPUBufferUsage.UNIFORM);
    const pass = command.beginComputePass({ label: "Incident/current screen candidates" }, 408);
    pass.setPipeline(p.pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: p.pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: settings } },
      { binding: 1, resource: { buffer: rays, size: count * GI_SCENE_RAY_BYTES } },
      { binding: 2, resource: { buffer: hits, size: count * INCIDENT_SCREEN_HIT_BYTES } },
      { binding: 3, resource: input.depth }, { binding: 4, resource: input.visibility },
      { binding: 5, resource: input.rt2 }, { binding: 6, resource: input.hzb },
      // No dedicated dummy allocation: with direct dispatch this binding is
      // read-only and never loaded (count-word sentinel).
      { binding: 7, resource: actualDispatch ? { buffer: actualDispatch.buffer } : { buffer: rays, size: count * GI_SCENE_RAY_BYTES } },
    ] }));
    if (actualDispatch) pass.dispatchWorkgroupsIndirect(actualDispatch.buffer, actualDispatch.offset);
    else pass.dispatchWorkgroups(groups);
    pass.end();
    return true;
  }
}
