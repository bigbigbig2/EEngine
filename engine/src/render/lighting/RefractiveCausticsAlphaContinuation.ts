import { core8AttributeWindEntries } from "./Core8GeometryProfile.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import {
  CAUSTICS_ALPHA_ARGS_BYTES,
  CAUSTICS_ALPHA_ARGS_RESET,
  CAUSTICS_ALPHA_INITIAL_MODE,
  CAUSTICS_ALPHA_JOB_BYTES,
  CAUSTICS_ALPHA_NONEMPTY_ARGS_OFFSET,
  CAUSTICS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET,
  CAUSTICS_ALPHA_WORKGROUP,
  CAUSTICS_OUTCOME_BYTES,
  causticsAlphaResolveAttributesWgsl
} from "../../shaders/lighting/caustics_alpha_resume.js";
import {
  refractiveCausticsJacobianSplatWgsl,
  refractiveCausticsTraceAlphaWgsl
} from "../../shaders/lighting/refractive_caustics.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { GiSceneMaterials } from "../gi/GiSceneMaterials.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const BATCH_CONTROL_BYTES = 16;
const SLOT_BYTES = 2 * CAUSTICS_ALPHA_JOB_BYTES + GI_SCENE_HIT_BYTES + GI_SCENE_MATERIAL_BYTES;

type Pipelines = readonly [trace: GPUComputePipeline, jacobianSplat: GPUComputePipeline];
const pipelinesByDevice = new WeakMap<GPUDevice, Map<string, Promise<Pipelines>>>();
const attributesByDevice = new WeakMap<GPUDevice, Map<number, Promise<GPUComputePipeline>>>();

export interface CausticsAlphaWaveArgs {
  readonly buffer: GPUBuffer;
  readonly offset: number;
}

export interface CausticsAlphaFrameResult {
  readonly encodedSlices: number;
  readonly wavesPerSlice: number;
  readonly totalPhotons: number;
  readonly scratchBytes: number;
}

/**
 * R0.18 Native alpha continuation owner for Refractive Caustics.
 *
 * Traces photons in bounded slices (`<= sliceCapacity` concurrent alpha jobs, zero queue overflow)
 * into a persistent `CausticPhotonOutcome` table indexed by original `(ez, iy, ix)`, then runs a
 * dedicated 2D Jacobian + Splat pass over the exact emitter grid so Jacobian neighborhoods and
 * photon energy deposition are strictly independent of alpha-wave recovery order and at-most-once.
 */
export class RefractiveCausticsAlphaContinuation extends GiGpuOwner {
  private readonly outcomes: GPUBuffer;
  private readonly jobs: GPUBuffer;
  private readonly hits: GPUBuffer;
  private readonly coverage: GPUBuffer;
  private readonly indirect: readonly [GPUBuffer, GPUBuffer];
  private readonly reset: GPUBuffer;
  private readonly settings: readonly [GPUBuffer, GPUBuffer];
  private readonly extractSettings: readonly [GPUBuffer, GPUBuffer];
  private readonly waveStride: number;
  private readonly bindGroups = new GpuBindGroupCache(64);
  private readonly traceG0Layout: GPUBindGroupLayout;
  private readonly traceG1Layout: GPUBindGroupLayout;
  private readonly attributesG0Layout: GPUBindGroupLayout;
  private readonly jacobianSplatG0Layout: GPUBindGroupLayout;

  private constructor(
    device: GPUDevice,
    private readonly pipelines: Pipelines,
    readonly maxPhotons: number,
    readonly sliceCapacity: number,
    readonly waveCapacity: number,
    waveStride: number,
    maximumBytes: number,
    private readonly attributes: GPUComputePipeline,
    readonly bankCount: number,
    readonly withWpo: boolean,
    readonly partial: boolean,
    readonly physicalWorld:boolean,
    accounting?: ResourceAccounting
  ) {
    super(device, "RefractiveCaustics/alpha continuation", maximumBytes, accounting);
    this.waveStride = waveStride;
    this.traceG0Layout = pipelines[0].getBindGroupLayout(0);
    this.traceG1Layout = pipelines[0].getBindGroupLayout(1);
    this.attributesG0Layout = attributes.getBindGroupLayout(0);
    this.jacobianSplatG0Layout = pipelines[1].getBindGroupLayout(0);
    const bankBytes = Math.ceil((waveCapacity + 1) / 2) * waveStride;
    try {
      this.outcomes = this.allocate("settled photon outcomes", maxPhotons * CAUSTICS_OUTCOME_BYTES, GPUBufferUsage.STORAGE);
      this.jobs = this.allocate("photon checkpoint waves", sliceCapacity * 2 * CAUSTICS_ALPHA_JOB_BYTES, GPUBufferUsage.STORAGE);
      this.hits = this.allocate("candidate hits", sliceCapacity * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE);
      this.coverage = this.allocate("coverage", sliceCapacity * GI_SCENE_MATERIAL_BYTES, GPUBufferUsage.STORAGE);
      const argsUsage =
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.UNIFORM |
        GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
      this.indirect = [
        this.allocate("work A", bankBytes, argsUsage),
        this.allocate("work B", bankBytes, argsUsage)
      ];
      this.reset = this.allocate(
        "empty wave argument slots",
        bankBytes,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      const resetWords = new Uint32Array(bankBytes / 4);
      for (let offset = 0; offset < resetWords.length; offset += waveStride / 4) {
        resetWords.set(CAUSTICS_ALPHA_ARGS_RESET, offset);
      }
      device.queue.writeBuffer(this.reset, 0, resetWords);
      const control = (label: string, values: Uint32Array<ArrayBuffer>) => {
        const buffer = this.allocate(label, BATCH_CONTROL_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(buffer, 0, values);
        return buffer;
      };
      this.settings = [
        control("resume A", new Uint32Array([0, sliceCapacity, sliceCapacity, 0])),
        control("resume B", new Uint32Array([sliceCapacity, 0, sliceCapacity, 0]))
      ];
      this.extractSettings = [
        control("extract A", new Uint32Array([0, sliceCapacity, 0, 0])),
        control("extract B", new Uint32Array([sliceCapacity, sliceCapacity, 0, 0]))
      ];
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static estimateBytes(
    device: GPUDevice,
    maxPhotons: number,
    sliceCapacity: number,
    waveCapacity: number
  ): number {
    const alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, device.limits.minStorageBufferOffsetAlignment);
    const stride = Math.ceil(CAUSTICS_ALPHA_ARGS_BYTES / alignment) * alignment;
    const bankBytes = Math.ceil((waveCapacity + 1) / 2) * stride;
    return maxPhotons * CAUSTICS_OUTCOME_BYTES + sliceCapacity * SLOT_BYTES + 3 * bankBytes + 4 * BATCH_CONTROL_BYTES;
  }

  static async create(
    device: GPUDevice,
    maxPhotons: number,
    sliceCapacity: number,
    waveCapacity: number,
    maximumBytes: number,
    bankCount: number,
    accounting?: ResourceAccounting,
    withWpo = false,
    partial = false,physicalWorld=false
  ): Promise<RefractiveCausticsAlphaContinuation> {
    const alignment = Math.max(device.limits.minUniformBufferOffsetAlignment, device.limits.minStorageBufferOffsetAlignment);
    const stride = Math.ceil(CAUSTICS_ALPHA_ARGS_BYTES / alignment) * alignment;
    const bankBytes = Math.ceil((waveCapacity + 1) / 2) * stride;
    const bytes = maxPhotons * CAUSTICS_OUTCOME_BYTES + sliceCapacity * SLOT_BYTES + 3 * bankBytes + 4 * BATCH_CONTROL_BYTES;
    const maxStorage = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
    if (
      !Number.isSafeInteger(maxPhotons) || maxPhotons <= 0 ||
      !Number.isSafeInteger(sliceCapacity) || sliceCapacity <= 0 ||
      !Number.isSafeInteger(waveCapacity) || waveCapacity < 0 ||
      !Number.isSafeInteger(bankCount) || bankCount < 1 || bankCount > 4 ||
      bytes > maximumBytes ||
      maxPhotons * CAUSTICS_OUTCOME_BYTES > maxStorage ||
      sliceCapacity * 2 * CAUSTICS_ALPHA_JOB_BYTES > maxStorage ||
      Math.ceil(sliceCapacity / CAUSTICS_ALPHA_WORKGROUP) > device.limits.maxComputeWorkgroupsPerDimension ||
      device.limits.maxStorageBuffersPerShaderStage < Math.max(8, bankCount + 4 + Number(withWpo))
    ) {
      throw new RangeError("Caustics alpha continuation exceeds the admitted slice or device limits");
    }
    const compile = (label: string, code: string, entryPoint: string,physicalOverride?:boolean) =>
      PipelineCompilationQueue.forDevice(device).run(
        () =>
          device.createComputePipelineAsync({
            label,
            layout: "auto",
            compute: { module: device.createShaderModule({ label, code }), entryPoint,...(physicalOverride!==undefined?{constants:{caustic_world_primary:Number(physicalOverride)}}:{}) }
          }),
        label
      );
    let pipelineCache = pipelinesByDevice.get(device);
    if (pipelineCache === undefined) {
      pipelineCache = new Map();
      pipelinesByDevice.set(device, pipelineCache);
    }
    const profileKey = `${withWpo}/${partial}/${physicalWorld}`;
    const cacheForProfile = pipelineCache;
    let pending = pipelineCache.get(profileKey);
    if (pending === undefined) {
      pending = Promise.all([
        compile("Caustics/trace with alpha continuation", refractiveCausticsTraceAlphaWgsl(withWpo, partial), "main",physicalWorld),
        compile("Caustics/jacobian splat", refractiveCausticsJacobianSplatWgsl(), "main")
      ]);
      pipelineCache.set(profileKey, pending);
      void pending.catch(() => cacheForProfile.delete(profileKey));
    }
    let attributeCache = attributesByDevice.get(device);
    if (attributeCache === undefined) {
      attributeCache = new Map();
      attributesByDevice.set(device, attributeCache);
    }
    const attrKey = bankCount * 2 + Number(withWpo);
    let attr = attributeCache.get(attrKey);
    if (attr === undefined) {
      attr = compile(
        "Caustics/resolve paused alpha attributes",
        causticsAlphaResolveAttributesWgsl(bankCount, withWpo),
        "gi_cwbvh8_resolve_attributes"
      );
      attributeCache.set(attrKey, attr);
      const cache = attributeCache;
      void attr.catch(() => cache.delete(attrKey));
    }
    const [pipelines, attributes] = await Promise.all([pending, attr]);
    return new RefractiveCausticsAlphaContinuation(
      device,
      pipelines,
      maxPhotons,
      sliceCapacity,
      waveCapacity,
      stride,
      bytes,
      attributes,
      bankCount,
      withWpo,
      partial,physicalWorld,
      accounting
    );
  }

  encodeFrame(
    command: GPUCommandContext,
    query: GiSceneQuery,
    materials: GiSceneMaterials,
    input: {
      readonly paramsBuf: GPUBuffer;
      readonly sceneDepthView: GPUTextureView;
      readonly worldArena:GPUBuffer;
      readonly mediumEntries:readonly GPUBindGroupEntry[];
      readonly accumBuf: GPUBuffer;
      readonly tileWordsBuf: GPUBuffer;
      readonly indirectBuf: GPUBuffer;
      readonly activeTilesView: GPUTextureView;
      readonly gridDim: number;
      readonly emitterCount: number;
      readonly waves: number;
      readonly shadow: Parameters<GiSceneQuery["encodeInlineCore8ShadowGroup"]>[2];
      readonly feedback?: GPUBuffer;
      readonly beginPass?: (label: string) => GPUComputePassEncoder;
    }
  ): CausticsAlphaFrameResult | null {
    const totalPhotons = input.gridDim * input.gridDim * input.emitterCount;
    if (
      totalPhotons <= 0 ||
      totalPhotons > this.maxPhotons ||
      this.sliceCapacity > materials.capacity ||
      !Number.isSafeInteger(input.waves) ||
      input.waves < 0 ||
      input.waves > this.waveCapacity
    ) {
      return null;
    }
    const [trace, jacobianSplat] = this.pipelines;
    const geometry = query.geometryAttributeResources;
    if (geometry === null || geometry.bankCount !== this.bankCount || query.hasWindGeometry !== this.withWpo || query.hasMissingSubtrees !== this.partial) {
      return null;
    }
    const core = query.encodeInlineCore8ShadowGroup(command, this.traceG1Layout, input.shadow);
    if (core === null) {
      return null;
    }
    const extra = core8AttributeWindEntries(query, command, geometry);
    if (extra === null) return null;
    this.observe(command);

    const lastOffset = Math.floor(input.waves / 2) * this.waveStride;
    const bankUsage = lastOffset + CAUSTICS_ALPHA_ARGS_BYTES;
    const alternateUsage =
      input.waves > 0 ? Math.floor((input.waves - 1) / 2) * this.waveStride + CAUSTICS_ALPHA_ARGS_BYTES : 0;

    const traceGroup = (settings: GPUBuffer, previous: CausticsAlphaWaveArgs, next: CausticsAlphaWaveArgs) =>
      this.bindGroups.create(this.device, {
        layout: this.traceG0Layout,
        entries: [
          { binding: 0, resource: { buffer: input.paramsBuf } },
          { binding: 1, resource: { buffer: this.outcomes } },
          { binding: 2, resource: { buffer: this.jobs } },
          { binding: 3, resource: { ...next, size: CAUSTICS_ALPHA_ARGS_BYTES } },
          { binding: 4, resource: { buffer: this.coverage } },
          { binding: 5, resource: { buffer: settings } },
          { binding: 6, resource: { ...previous, size: 16 } },...input.mediumEntries
        ]
      });

    const resolveGroup = (args: CausticsAlphaWaveArgs, index: number) =>
      this.bindGroups.create(this.device, {
        layout: this.attributesG0Layout,
        entries: [
          ...geometry.banks.map((buffer, binding) => ({ binding, resource: { buffer } })),
          { binding: 4, resource: { buffer: geometry.directories } },
          { binding: 5, resource: { buffer: geometry.transforms } },
          { binding: 6, resource: { buffer: this.jobs } },
          { binding: 7, resource: { buffer: this.hits } },
          { binding: 8, resource: { buffer: this.extractSettings[index]! } },
          { binding: 9, resource: { ...args, size: 16 } },
          ...extra
        ]
      });

    const openPass = input.beginPass ?? ((label: string) => command.gpu_encoder.beginComputePass({ label }));
    let encodedSlices = 0;

    for (let photonBase = 0; photonBase < totalPhotons; photonBase += this.sliceCapacity) {
      const sliceCount = Math.min(this.sliceCapacity, totalPhotons - photonBase);
      command.copyBufferToBuffer(this.reset, 0, this.indirect[0], 0, bankUsage);
      if (alternateUsage > 0) {
        command.copyBufferToBuffer(this.reset, 0, this.indirect[1], 0, alternateUsage);
      }
      materials.resetGatedDispatchArgs(command);
      const initialSettings = command.allocateTransientBufferAndLoad(
        new Uint32Array([CAUSTICS_ALPHA_INITIAL_MODE, 0, sliceCount, photonBase]).buffer,
        GPUBufferUsage.UNIFORM
      );
      const pass = openPass("Caustics/RefractivePhotonSplat");
      pass.setPipeline(trace);
      pass.setBindGroup(
        0,
        traceGroup(
          initialSettings,
          { buffer: this.reset, offset: 0 },
          { buffer: this.indirect[0], offset: 0 }
        )
      );
      pass.setBindGroup(1, core);
      pass.dispatchWorkgroups(Math.ceil(sliceCount / CAUSTICS_ALPHA_WORKGROUP));

      let args: CausticsAlphaWaveArgs = { buffer: this.indirect[0], offset: 0 };
      let readSlot = 0 as 0 | 1;
      for (let wave = 0; wave < input.waves; wave++) {
        pass.setPipeline(this.attributes);
        pass.setBindGroup(0, resolveGroup(args, readSlot));
        pass.dispatchWorkgroupsIndirect(args.buffer, args.offset);
        materials.encode(
          command,
          this.hits,
          this.coverage,
          true,
          input.feedback,
          this.sliceCapacity,
          undefined,
          args.buffer,
          args.offset + CAUSTICS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET,
          324,
          "Caustics alpha",
          pass,
          0,
          0,
          args.buffer,
          args.offset + CAUSTICS_ALPHA_NONEMPTY_ARGS_OFFSET
        );
        const next = (1 - readSlot) as 0 | 1;
        const nextArgs: CausticsAlphaWaveArgs = {
          buffer: this.indirect[next],
          offset: Math.floor((wave + 1) / 2) * this.waveStride
        };
        pass.setPipeline(trace);
        pass.setBindGroup(0, traceGroup(this.settings[readSlot], args, nextArgs));
        pass.setBindGroup(1, core);
        pass.dispatchWorkgroupsIndirect(args.buffer, args.offset);
        args = nextArgs;
        readSlot = next;
      }
      pass.end();
      encodedSlices++;
    }

    // Stage 2: Dedicated Jacobian + Splat pass over the exact original 2D emitter lattice after all waves settle.
    const splatGroup = this.bindGroups.create(this.device, {
      layout: this.jacobianSplatG0Layout,
      entries: [
        { binding: 0, resource: { buffer: input.paramsBuf } },
        { binding: 1, resource: input.sceneDepthView },
        { binding: 2, resource: { buffer: input.accumBuf } },
        { binding: 3, resource: { buffer: input.tileWordsBuf } },
        { binding: 4, resource: { buffer: input.indirectBuf } },
        { binding: 5, resource: input.activeTilesView },
        { binding: 6, resource: { buffer: this.outcomes } },
        { binding:7,resource:{buffer:input.worldArena} }
      ]
    });
    const splatPass = openPass("Caustics/RefractivePhotonSplat");
    splatPass.setPipeline(jacobianSplat);
    splatPass.setBindGroup(0, splatGroup);
    splatPass.dispatchWorkgroups(
      Math.ceil(input.gridDim / 8),
      Math.ceil(input.gridDim / 4),
      input.emitterCount
    );
    splatPass.end();

    return {
      encodedSlices,
      wavesPerSlice: input.waves,
      totalPhotons,
      scratchBytes: this.byteLength
    };
  }
}
