import type { OpaqueDeferredLightingDescriptorProfile } from "../../gpu/AppearanceProgramRegistry.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { sssrReceiverStride } from "../reflections/SssrAbi.js";
import {
  NATIVE_GI_DIFFUSE_WGSL,
  NATIVE_LOCAL_CONTACT_SHADOW_BINDING
} from "../../shaders/native/native_surface.js";
import {
  NATIVE_GI_OCT_BINDING,
  NATIVE_GI_PROBE_GEOM_BINDING,
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredLocalLightWgsl
} from "../../shaders/opaque_deferred_lighting.js";

interface DeferredPipelineSet {
  readonly localLayouts?: readonly GPUBindGroupLayout[];
  readonly envLayouts: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  localPipeline?: GPUComputePipeline;
  envPipeline?: GPUComputePipeline;
}

const COMPUTE = GPUShaderStage.COMPUTE;

function profileKey(profile: OpaqueDeferredLightingDescriptorProfile): string {
  return [
    Number(profile.physicalSun),
    Number(profile.globalIllumination),
    Number(profile.localLights),
    Number(profile.localShadows),
    Number(profile.localContactShadows),
    profile.ambientOcclusion,
    profile.reflections
  ].join("/");
}

/**
 * Owns the decoupled Pass 2A (Clustered Local Lights + Local VSM) and Pass 2B
 * (Physical Sun Direct + GI + IBL + XeGTAO + SSSR + HDR) compute pipelines for
 * NativeSurface's compact deferred path.
 */
export class OpaqueDeferredLightingPass {
  private readonly pipelines = new Map<string, DeferredPipelineSet>();
  private readonly bindGroups = new GpuBindGroupCache();
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsScratch = new Float32Array(4);
  private destroyed = false;

  constructor(private readonly device: GPUDevice) {}

  prepare(profile: OpaqueDeferredLightingDescriptorProfile): Promise<void> {
    const key = profileKey(profile);
    const existing = this.pipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    if (this.destroyed) {
      throw new Error("Opaque deferred lighting owner is destroyed");
    }
    const { localLayouts, localSource, envLayouts, envSource } = this.buildResources(profile);
    const jobs: Promise<void>[] = [];
    const entry: DeferredPipelineSet = {
      localLayouts,
      envLayouts,
      ready: Promise.resolve()
    };
    if (localLayouts !== undefined && localSource !== undefined) {
      jobs.push(
        this.device
          .createComputePipelineAsync({
            label: `Opaque deferred local/${key}`,
            layout: this.device.createPipelineLayout({ bindGroupLayouts: localLayouts }),
            compute: { module: this.device.createShaderModule({ code: localSource }), entryPoint: "main" }
          })
          .then((pipeline) => {
            entry.localPipeline = pipeline;
          })
      );
    }
    jobs.push(
      this.device
        .createComputePipelineAsync({
          label: `Opaque deferred env-gi/${key}`,
          layout: this.device.createPipelineLayout({ bindGroupLayouts: envLayouts }),
          compute: { module: this.device.createShaderModule({ code: envSource }), entryPoint: "main" }
        })
        .then((pipeline) => {
          entry.envPipeline = pipeline;
        })
    );
    const ready = Promise.all(jobs).then(() => undefined);
    const finalized: DeferredPipelineSet = {
      ...entry,
      ready
    };
    // Keep object identity consistent so async `.then` populates the stored entry.
    Object.assign(entry, { ready });
    void finalized;
    this.pipelines.set(key, entry);
    return ready;
  }

  private buildResources(profile: OpaqueDeferredLightingDescriptorProfile): {
    readonly localLayouts?: GPUBindGroupLayout[];
    readonly localSource?: string;
    readonly envLayouts: GPUBindGroupLayout[];
    readonly envSource: string;
  } {
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "uniform" }
    });
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const rw = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "storage" }
    });
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });

    const aoEntry: GPUBindGroupLayoutEntry[] =
      profile.ambientOcclusion === "off"
        ? []
        : [texture(11, profile.ambientOcclusion === "directional" ? "uint" : "float")];

    let localLayouts: GPUBindGroupLayout[] | undefined;
    let localSource: string | undefined;
    if (profile.localLights) {
      const localG0: GPUBindGroupLayoutEntry[] = [uniform(0), rw(1), texture(2, "depth")];
      const localG1: GPUBindGroupLayoutEntry[] = [
        read(0),
        uniform(1),
        rw(2),
        read(3),
        uniform(4),
        uniform(9),
        ...(profile.localShadows ? [texture(10, "depth")] : []),
        ...aoEntry,
        ...(profile.localContactShadows
          ? [
              {
                binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING,
                visibility: COMPUTE,
                texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const }
              }
            ]
          : [])
      ];
      localLayouts = [
        this.device.createBindGroupLayout({ entries: localG0 }),
        this.device.createBindGroupLayout({ entries: localG1 })
      ];
      localSource = opaqueDeferredLocalLightWgsl(profile);
    }

    const reflections = profile.reflections !== "off";
    const envG0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      read(1),
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
      ...(reflections ? [rw(5), uniform(6)] : [])
    ];
    const envG1: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      texture(5, "float"),
      texture(6, "float"),
      texture(7, "float"),
      ...aoEntry,
      ...(profile.physicalSun ? [uniform(12), texture(13, "unfilterable-float")] : []),
      { binding: 15, visibility: COMPUTE, sampler: { type: "filtering" } },
      ...(profile.globalIllumination
        ? [
            texture(17, "uint"),
            texture(18, "uint"),
            texture(19, "unfilterable-float"),
            texture(NATIVE_GI_OCT_BINDING, "float"),
            read(NATIVE_GI_PROBE_GEOM_BINDING)
          ]
        : [])
    ];
    const envLayouts = [
      this.device.createBindGroupLayout({ entries: envG0 }),
      this.device.createBindGroupLayout({ entries: envG1 })
    ];
    // Keep SH-L1 accumulation and Geomerics/Sloan evaluation in f32: un-exposed physical
    // indirect irradiance in dark interiors (e.g. Sponza arcades ~1e-4..5e-4) underflows
    // f16 dot(l1, l1) (~1e-8) and sh*weight FTZ, and hits f16(1e-4) channel clipping.
    const envSource = opaqueDeferredEnvGiWgsl(profile, NATIVE_GI_DIFFUSE_WGSL, false);
    return { localLayouts, localSource, envLayouts, envSource };
  }

  private ensureSync(profile: OpaqueDeferredLightingDescriptorProfile): DeferredPipelineSet {
    const key = profileKey(profile);
    const existing = this.pipelines.get(key);
    if (existing !== undefined && existing.envPipeline !== undefined && (!profile.localLights || existing.localPipeline !== undefined)) {
      return existing;
    }
    const { localLayouts, localSource, envLayouts, envSource } = this.buildResources(profile);
    const localPipeline =
      localLayouts !== undefined && localSource !== undefined
        ? this.device.createComputePipeline({
            label: `Opaque deferred local/${key}`,
            layout: this.device.createPipelineLayout({ bindGroupLayouts: localLayouts }),
            compute: { module: this.device.createShaderModule({ code: localSource }), entryPoint: "main" }
          })
        : undefined;
    const envPipeline = this.device.createComputePipeline({
      label: `Opaque deferred env-gi/${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: envLayouts }),
      compute: { module: this.device.createShaderModule({ code: envSource }), entryPoint: "main" }
    });
    const entry: DeferredPipelineSet = {
      localLayouts,
      envLayouts,
      ready: Promise.resolve(),
      localPipeline,
      envPipeline
    };
    this.pipelines.set(key, entry);
    return entry;
  }

  private ensureParamsBuffer(): GPUBuffer {
    if (this.paramsBuffer === null) {
      this.paramsBuffer = this.device.createBuffer({
        label: "Opaque deferred/params",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }
    return this.paramsBuffer;
  }

  encode(
    encoder: GPUCommandEncoder,
    frame: {
      readonly profile: OpaqueDeferredLightingDescriptorProfile;
      readonly width: number;
      readonly height: number;
      readonly settings: GPUBuffer;
      readonly deferredSurface: GPUBuffer;
      readonly depth: GPUTexture;
      readonly hdr: GPUTexture;
      readonly reactive: GPUTexture;
      readonly lightingEntries: readonly GPUBindGroupEntry[];
      readonly reflectionReceivers?: GPUBuffer;
      readonly reflectionLobeCount?: 1 | 2;
      readonly reflectionMaxAlpha?: number;
    }
  ): void {
    const compiled = this.ensureSync(frame.profile);
    const groupsX = Math.ceil(frame.width / 8);
    const groupsY = Math.ceil(frame.height / 8);
    const depthView = createNativeTextureView(frame.depth);

    // Pass 2A: Clustered Local Lights + Local VSM + Local Contact Shadows
    if (frame.profile.localLights && compiled.localPipeline !== undefined && compiled.localLayouts !== undefined) {
      const localG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
      if (frame.profile.localShadows) {
        localG1Wanted.add(10);
      }
      if (frame.profile.ambientOcclusion !== "off") {
        localG1Wanted.add(11);
      }
      if (frame.profile.localContactShadows) {
        localG1Wanted.add(NATIVE_LOCAL_CONTACT_SHADOW_BINDING);
      }
      const g0 = this.bindGroups.create(this.device, {
        layout: compiled.localLayouts[0]!,
        entries: [
          { binding: 0, resource: { buffer: frame.settings } },
          { binding: 1, resource: { buffer: frame.deferredSurface } },
          { binding: 2, resource: depthView }
        ]
      });
      const g1 = this.bindGroups.create(this.device, {
        layout: compiled.localLayouts[1]!,
        entries: frame.lightingEntries.filter((entry) => localG1Wanted.has(entry.binding))
      });
      const pass = beginNativeComputePass(encoder, 344, {
        label: "Opaque deferred/local lights & VSM"
      });
      pass.setPipeline(compiled.localPipeline);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroups(groupsX, groupsY);
      pass.end();
    }

    // Pass 2B: Physical Sun Direct + GI + IBL + XeGTAO + SSSR + HDR & Temporal response write
    const reflections = frame.profile.reflections !== "off" && frame.reflectionReceivers !== undefined;
    const envG0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: frame.settings } },
      { binding: 1, resource: { buffer: frame.deferredSurface } },
      { binding: 2, resource: depthView },
      { binding: 3, resource: createNativeTextureView(frame.hdr) },
      { binding: 4, resource: createNativeTextureView(frame.reactive) }
    ];
    if (reflections) {
      const paramsBuf = this.ensureParamsBuffer();
      this.paramsScratch[0] = frame.reflectionMaxAlpha ?? 0;
      this.paramsScratch[1] = 0;
      this.paramsScratch[2] = 0;
      this.paramsScratch[3] = 0;
      this.device.queue.writeBuffer(paramsBuf, 0, this.paramsScratch);
      const lobeCount = frame.reflectionLobeCount ?? (frame.profile.reflections === "base-coat" ? 2 : 1);
      envG0Entries.push(
        {
          binding: 5,
          resource: {
            buffer: frame.reflectionReceivers!,
            size: frame.width * frame.height * sssrReceiverStride(lobeCount)
          }
        },
        { binding: 6, resource: { buffer: paramsBuf } }
      );
    }
    const envG1Wanted = new Set<number>([4, 5, 6, 7, 15]);
    if (frame.profile.ambientOcclusion !== "off") {
      envG1Wanted.add(11);
    }
    if (frame.profile.physicalSun) {
      envG1Wanted.add(12);
      envG1Wanted.add(13);
    }
    if (frame.profile.globalIllumination) {
      envG1Wanted.add(17);
      envG1Wanted.add(18);
      envG1Wanted.add(19);
      envG1Wanted.add(NATIVE_GI_OCT_BINDING);
      envG1Wanted.add(NATIVE_GI_PROBE_GEOM_BINDING);
    }
    const envG0 = this.bindGroups.create(this.device, {
      layout: compiled.envLayouts[0]!,
      entries: envG0Entries
    });
    const envG1 = this.bindGroups.create(this.device, {
      layout: compiled.envLayouts[1]!,
      entries: frame.lightingEntries.filter((entry) => envG1Wanted.has(entry.binding))
    });
    const pass = beginNativeComputePass(encoder, 345, {
      label: "Opaque deferred/GI & environment"
    });
    pass.setPipeline(compiled.envPipeline!);
    pass.setBindGroup(0, envG0);
    pass.setBindGroup(1, envG1);
    pass.dispatchWorkgroups(groupsX, groupsY);
    pass.end();
  }

  releaseFrameResources(): void {
    this.bindGroups.clear();
  }

  destroy(): void {
    this.destroyed = true;
    this.pipelines.clear();
    this.bindGroups.clear();
    this.paramsBuffer?.destroy();
    this.paramsBuffer = null;
  }
}
