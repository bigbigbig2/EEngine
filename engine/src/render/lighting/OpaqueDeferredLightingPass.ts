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
import {
  createLtcGgxLutData,
  LTC_GGX_TEX_DIM,
  LTC_GGX_TEX_LAYERS,
  NATIVE_LTC_LUT_BINDING,
  NATIVE_LTC_LUT_SAMPLER_BINDING
} from "../../shaders/ltc_ggx.js";
import { NATIVE_LOCAL_VSM_SAMPLER_BINDING } from "../../shaders/vsm/vsm_local_sampling.js";

interface LocalPipelineEntry {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

interface EnvPipelineEntry {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

const COMPUTE = GPUShaderStage.COMPUTE;

function localProfileKey(profile: OpaqueDeferredLightingDescriptorProfile): string {
  return [
    Number(profile.localShadows),
    Number(profile.localContactShadows),
    profile.ambientOcclusion
  ].join("/");
}

function envProfileKey(profile: OpaqueDeferredLightingDescriptorProfile): string {
  return [
    Number(profile.physicalSun),
    Number(profile.globalIllumination),
    profile.ambientOcclusion,
    profile.reflections
  ].join("/");
}

/**
 * Owns the decoupled Pass 2A (Clustered Local Lights + Local VSM) and Pass 2B
 * (Physical Sun Direct + GI + IBL + XeGTAO + SSSR + HDR) compute pipelines for
 * NativeSurface's compact deferred path.
 *
 * Pass 2A and Pass 2B maintain independent pipeline caches so dynamically omitting
 * unused Local VSM PCSS (when no local light casts shadows) or local contact shadows
 * reduces Pass 2A VGPR pressure without touching Pass 2B.
 */
export class OpaqueDeferredLightingPass {
  private readonly localPipelines = new Map<string, LocalPipelineEntry>();
  private readonly envPipelines = new Map<string, EnvPipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache();
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsScratch = new Float32Array(4);
  private neutralLocalDirectTexture: GPUTexture | null = null;
  private neutralLocalDirectView: GPUTextureView | null = null;
  private ltcLutTexture: GPUTexture | null = null;
  private ltcLutEntries: readonly GPUBindGroupEntry[] | null = null;
  private localVsmCompareEntry: GPUBindGroupEntry | null = null;
  private destroyed = false;

  constructor(private readonly device: GPUDevice) {}

  prepare(profile: OpaqueDeferredLightingDescriptorProfile): Promise<void> {
    if (this.destroyed) {
      throw new Error("Opaque deferred lighting owner is destroyed");
    }
    const jobs: Promise<void>[] = [this.prepareEnv(profile)];
    if (profile.localLights) {
      jobs.push(this.prepareLocal(profile));
      if (profile.localShadows) {
        jobs.push(this.prepareLocal({ ...profile, localShadows: false }));
      }
    }
    return Promise.all(jobs).then(() => undefined);
  }

  private prepareLocal(profile: OpaqueDeferredLightingDescriptorProfile): Promise<void> {
    const key = localProfileKey(profile);
    const existing = this.localPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildLocalResources(profile);
    const entry: LocalPipelineEntry = {
      layouts,
      ready: Promise.resolve()
    };
    const ready = this.device
      .createComputePipelineAsync({
        label: `Opaque deferred local/${key}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
        compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
      })
      .then((pipeline) => {
        entry.pipeline = pipeline;
      });
    Object.assign(entry, { ready });
    this.localPipelines.set(key, entry);
    return ready;
  }

  private prepareEnv(profile: OpaqueDeferredLightingDescriptorProfile): Promise<void> {
    const key = envProfileKey(profile);
    const existing = this.envPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildEnvResources(profile);
    const entry: EnvPipelineEntry = {
      layouts,
      ready: Promise.resolve()
    };
    const ready = this.device
      .createComputePipelineAsync({
        label: `Opaque deferred env-gi/${key}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
        compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
      })
      .then((pipeline) => {
        entry.pipeline = pipeline;
      });
    Object.assign(entry, { ready });
    this.envPipelines.set(key, entry);
    return ready;
  }

  private buildLocalResources(profile: OpaqueDeferredLightingDescriptorProfile): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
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

    const localG0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint", viewDimension: "2d-array" } },
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
    ];
    const localG1: GPUBindGroupLayoutEntry[] = [
      read(0),
      uniform(1),
      rw(2),
      read(3),
      uniform(4),
      uniform(9),
      {
        binding: NATIVE_LTC_LUT_BINDING,
        visibility: COMPUTE,
        texture: { sampleType: "float", viewDimension: "2d-array" }
      },
      {
        binding: NATIVE_LTC_LUT_SAMPLER_BINDING,
        visibility: COMPUTE,
        sampler: { type: "filtering" }
      },
      ...(profile.localShadows
        ? [
            texture(10, "depth"),
            {
              binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING,
              visibility: COMPUTE,
              sampler: { type: "comparison" as const }
            }
          ]
        : []),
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
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: localG0 }),
        this.device.createBindGroupLayout({ entries: localG1 })
      ],
      source: opaqueDeferredLocalLightWgsl(profile)
    };
  }

  private buildEnvResources(profile: OpaqueDeferredLightingDescriptorProfile): {
    readonly layouts: GPUBindGroupLayout[];
    readonly source: string;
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

    const reflections = profile.reflections !== "off";
    const envG0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "uint", viewDimension: "2d-array" } },
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
      ...(reflections ? [rw(5), uniform(6)] : []),
      texture(7, "unfilterable-float")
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
    // Keep SH-L1 accumulation and Geomerics/Sloan evaluation in f32: un-exposed physical
    // indirect irradiance in dark interiors (e.g. Sponza arcades ~1e-4..5e-4) underflows
    // f16 dot(l1, l1) (~1e-8) and sh*weight FTZ, and hits f16(1e-4) channel clipping.
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: envG0 }),
        this.device.createBindGroupLayout({ entries: envG1 })
      ],
      source: opaqueDeferredEnvGiWgsl(profile, NATIVE_GI_DIFFUSE_WGSL, false)
    };
  }

  private ensureLocalSync(profile: OpaqueDeferredLightingDescriptorProfile): LocalPipelineEntry {
    const key = localProfileKey(profile);
    const existing = this.localPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    const { layouts, source } = this.buildLocalResources(profile);
    const pipeline = this.device.createComputePipeline({
      label: `Opaque deferred local/${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
    });
    const entry: LocalPipelineEntry = {
      layouts,
      ready: Promise.resolve(),
      pipeline
    };
    this.localPipelines.set(key, entry);
    return entry;
  }

  private ensureEnvSync(profile: OpaqueDeferredLightingDescriptorProfile): EnvPipelineEntry {
    const key = envProfileKey(profile);
    const existing = this.envPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    const { layouts, source } = this.buildEnvResources(profile);
    const pipeline = this.device.createComputePipeline({
      label: `Opaque deferred env-gi/${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
    });
    const entry: EnvPipelineEntry = {
      layouts,
      ready: Promise.resolve(),
      pipeline
    };
    this.envPipelines.set(key, entry);
    return entry;
  }

  private ensureNeutralLocalDirectView(): GPUTextureView {
    if (this.neutralLocalDirectView !== null) {
      return this.neutralLocalDirectView;
    }
    const tex = this.device.createTexture({
      label: "Opaque deferred/neutral local direct",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.neutralLocalDirectTexture = tex;
    this.neutralLocalDirectView = createNativeTextureView(tex);
    return this.neutralLocalDirectView;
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

  private ensureLtcLutEntries(): readonly GPUBindGroupEntry[] {
    if (this.ltcLutEntries !== null) {
      return this.ltcLutEntries;
    }
    const lutTex = this.device.createTexture({
      label: "Opaque deferred/LTC GGX LUT 2d-array",
      size: [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.device.queue.writeTexture(
      { texture: lutTex },
      createLtcGgxLutData(),
      { bytesPerRow: LTC_GGX_TEX_DIM * 8, rowsPerImage: LTC_GGX_TEX_DIM },
      [LTC_GGX_TEX_DIM, LTC_GGX_TEX_DIM, LTC_GGX_TEX_LAYERS]
    );
    const sampler = this.device.createSampler({
      label: "Opaque deferred/LTC GGX LUT sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.ltcLutTexture = lutTex;
    this.ltcLutEntries = [
      {
        binding: NATIVE_LTC_LUT_BINDING,
        resource: lutTex.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: LTC_GGX_TEX_LAYERS })
      },
      { binding: NATIVE_LTC_LUT_SAMPLER_BINDING, resource: sampler }
    ];
    return this.ltcLutEntries;
  }

  private ensureLocalVsmCompareEntry(): GPUBindGroupEntry {
    if (this.localVsmCompareEntry !== null) {
      return this.localVsmCompareEntry;
    }
    const sampler = this.device.createSampler({
      label: "Opaque deferred/Local VSM compare sampler",
      minFilter: "linear",
      magFilter: "linear",
      compare: "greater-equal",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.localVsmCompareEntry = { binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING, resource: sampler };
    return this.localVsmCompareEntry;
  }

  encode(
    encoder: GPUCommandEncoder,
    frame: {
      readonly profile: OpaqueDeferredLightingDescriptorProfile;
      readonly width: number;
      readonly height: number;
      readonly settings: GPUBuffer;
      readonly deferredGbufView: GPUTextureView;
      readonly deferredLocalDirect?: GPUTexture;
      readonly depth: GPUTexture;
      readonly hdr: GPUTexture;
      readonly reactive: GPUTexture;
      readonly lightingEntries: readonly GPUBindGroupEntry[];
      readonly hasActiveLocalPassWork?: boolean;
      readonly hasActiveLocalShadows?: boolean;
      readonly hasActiveLocalContactShadows?: boolean;
      readonly reflectionReceivers?: GPUBuffer;
      readonly reflectionLobeCount?: 1 | 2;
      readonly reflectionMaxAlpha?: number;
    }
  ): void {
    const groupsX = Math.ceil(frame.width / 8);
    const groupsY = Math.ceil(frame.height / 8);
    const depthView = createNativeTextureView(frame.depth);
    let ranLocalPass = false;

    // Pass 2A: Clustered Local Lights + Hardware LTC Texture LUT + Hardware Local VSM Compare
    if (
      frame.profile.localLights &&
      frame.hasActiveLocalPassWork !== false &&
      frame.deferredLocalDirect !== undefined
    ) {
      ranLocalPass = true;
      const localShadows = frame.profile.localShadows && frame.hasActiveLocalShadows !== false;
      const localContactShadows =
        frame.profile.localContactShadows && frame.hasActiveLocalContactShadows !== false;
      const localProfile: OpaqueDeferredLightingDescriptorProfile =
        localShadows === frame.profile.localShadows &&
        localContactShadows === frame.profile.localContactShadows
          ? frame.profile
          : { ...frame.profile, localShadows, localContactShadows };
      const compiledLocal = this.ensureLocalSync(localProfile);
      const localG1Wanted = new Set<number>([0, 1, 2, 3, 4, 9]);
      if (localProfile.localShadows) {
        localG1Wanted.add(10);
      }
      if (localProfile.ambientOcclusion !== "off") {
        localG1Wanted.add(11);
      }
      if (localProfile.localContactShadows) {
        localG1Wanted.add(NATIVE_LOCAL_CONTACT_SHADOW_BINDING);
      }
      const g0 = this.bindGroups.create(this.device, {
        layout: compiledLocal.layouts[0]!,
        entries: [
          { binding: 0, resource: { buffer: frame.settings } },
          { binding: 1, resource: frame.deferredGbufView },
          { binding: 2, resource: depthView },
          { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) }
        ]
      });
      const g1Entries: GPUBindGroupEntry[] = [
        ...frame.lightingEntries.filter((entry) => localG1Wanted.has(entry.binding)),
        ...this.ensureLtcLutEntries(),
        ...(localProfile.localShadows ? [this.ensureLocalVsmCompareEntry()] : [])
      ];
      const g1 = this.bindGroups.create(this.device, {
        layout: compiledLocal.layouts[1]!,
        entries: g1Entries
      });
      const pass = beginNativeComputePass(encoder, 344, {
        label: "Opaque deferred/local lights & VSM"
      });
      pass.setPipeline(compiledLocal.pipeline!);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroups(groupsX, groupsY);
      pass.end();
    }

    // Pass 2B: Physical Sun Direct + GI + IBL + XeGTAO + SSSR + HDR & Temporal response write
    const compiledEnv = this.ensureEnvSync(frame.profile);
    const reflections = frame.profile.reflections !== "off" && frame.reflectionReceivers !== undefined;
    const envG0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: frame.settings } },
      { binding: 1, resource: frame.deferredGbufView },
      { binding: 2, resource: depthView },
      { binding: 3, resource: createNativeTextureView(frame.hdr) },
      { binding: 4, resource: createNativeTextureView(frame.reactive) },
      {
        binding: 7,
        resource: ranLocalPass
          ? createNativeTextureView(frame.deferredLocalDirect!)
          : this.ensureNeutralLocalDirectView()
      }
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
      layout: compiledEnv.layouts[0]!,
      entries: envG0Entries
    });
    const envG1 = this.bindGroups.create(this.device, {
      layout: compiledEnv.layouts[1]!,
      entries: frame.lightingEntries.filter((entry) => envG1Wanted.has(entry.binding))
    });
    const pass = beginNativeComputePass(encoder, 345, {
      label: "Opaque deferred/GI & environment"
    });
    pass.setPipeline(compiledEnv.pipeline!);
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
    this.localPipelines.clear();
    this.envPipelines.clear();
    this.bindGroups.clear();
    this.paramsBuffer?.destroy();
    this.paramsBuffer = null;
    this.neutralLocalDirectTexture?.destroy();
    this.neutralLocalDirectTexture = null;
    this.neutralLocalDirectView = null;
    this.ltcLutTexture?.destroy();
    this.ltcLutTexture = null;
    this.ltcLutEntries = null;
    this.localVsmCompareEntry = null;
  }
}
