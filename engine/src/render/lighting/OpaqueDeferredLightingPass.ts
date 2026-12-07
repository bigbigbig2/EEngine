import type { OpaqueDeferredLightingDescriptorProfile } from "../../gpu/AppearanceProgramRegistry.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { SssrResolvedProduct } from "../reflections/SssrRuntime.js";
import { SSSR_WORK_SURFACE_BYTES } from "../reflections/SssrAbi.js";
import { cloudLayoutEntries } from "../environment/CloudResources.js";
import {
  NATIVE_GI_DIFFUSE_WGSL,
  NATIVE_LOCAL_CONTACT_SHADOW_BINDING
} from "../../shaders/native/native_surface.js";
import {
  DEFERRED_SUN_BEND_SSS_BINDING,
  opaqueDeferredEnvGiWgsl,
  opaqueDeferredLocalLightWgsl,
  opaqueDeferredSunShadowWgsl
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

function sunShadowProfileKey(
  vsmFilter: "point" | "stable-pcf" | "soft-pcss",
  bendSss: boolean
): string {
  return `${vsmFilter}/${Number(bendSss)}`;
}

function envProfileKey(profile: OpaqueDeferredLightingDescriptorProfile): string {
  const sunShadows = profile.physicalSun && profile.sunShadows === true;
  const clouds = profile.physicalSun && profile.clouds === true;
  const bendSss = profile.physicalSun && !sunShadows && profile.bendSss === true;
  const hasCoat = profile.hasCoat !== false;
  const hasTranslucency = profile.hasTranslucency !== false;
  return [
    Number(profile.physicalSun),
    Number(sunShadows),
    Number(clouds),
    Number(bendSss),
    Number(profile.globalIllumination),
    profile.ambientOcclusion,
    profile.reflections,
    Number(hasCoat),
    Number(hasTranslucency)
  ].join("/");
}

/**
 * Owns the decoupled Pass 2A (Clustered Local Lights + Local VSM) and Pass 2B
 * (Physical Sun Direct + conditional Sun VSM/Clouds/BendSSS + GI + IBL + bilateral ContactAO
 * + SSSR + HDR) compute pipelines for NativeSurface's G-Buffer-First deferred path.
 */
export class OpaqueDeferredLightingPass {
  private readonly localPipelines = new Map<string, LocalPipelineEntry>();
  private readonly sunShadowPipelines = new Map<string, LocalPipelineEntry>();
  private readonly envPipelines = new Map<string, EnvPipelineEntry>();
  private readonly bindGroups = new GpuBindGroupCache();
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsData = new ArrayBuffer(32);
  private readonly paramsFloats = new Float32Array(this.paramsData, 0, 4);
  private readonly paramsUints = new Uint32Array(this.paramsData, 16, 4);
  private sunShadowMaskTexture: GPUTexture | null = null;
  private sunShadowMaskView: GPUTextureView | null = null;
  private sunShadowMaskSize: readonly [number, number] = [0, 0];
  private neutralLocalDirectTexture: GPUTexture | null = null;
  private neutralLocalDirectView: GPUTextureView | null = null;
  private ltcLutTexture: GPUTexture | null = null;
  private ltcLutEntries: readonly GPUBindGroupEntry[] | null = null;
  private localVsmCompareEntry: GPUBindGroupEntry | null = null;
  private solarLutSampler: GPUSampler | null = null;
  private destroyed = false;

  constructor(private readonly device: GPUDevice) {}

  get solarSampler(): GPUSampler {
    if (this.destroyed) {
      throw new Error("Opaque deferred lighting owner is destroyed");
    }
    this.solarLutSampler ??= this.device.createSampler({
      label: "Opaque deferred/solar transmittance LUT sampler",
      minFilter: "linear",
      magFilter: "linear"
    });
    return this.solarLutSampler;
  }

  prepare(profile: OpaqueDeferredLightingDescriptorProfile): Promise<void> {
    if (this.destroyed) {
      throw new Error("Opaque deferred lighting owner is destroyed");
    }
    const jobs: Promise<void>[] = [this.prepareEnv(profile)];
    if (profile.physicalSun && profile.sunShadows) {
      const filter = profile.vsmFilter ?? "stable-pcf";
      jobs.push(
        this.prepareSunShadow(filter, profile.bendSss === true),
        this.prepareEnv({ ...profile, sunShadows: false })
      );
      if (profile.bendSss) {
        jobs.push(this.prepareSunShadow(filter, false));
      }
    }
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

  private prepareSunShadow(
    vsmFilter: "point" | "stable-pcf" | "soft-pcss",
    bendSss: boolean
  ): Promise<void> {
    const key = sunShadowProfileKey(vsmFilter, bendSss);
    const existing = this.sunShadowPipelines.get(key);
    if (existing !== undefined) {
      return existing.ready;
    }
    const { layouts, source } = this.buildSunShadowResources(vsmFilter, bendSss);
    const entry: LocalPipelineEntry = {
      layouts,
      ready: Promise.resolve()
    };
    const ready = this.device
      .createComputePipelineAsync({
        label: `Opaque deferred sun-shadow/${key}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
        compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
      })
      .then((pipeline) => {
        entry.pipeline = pipeline;
      });
    Object.assign(entry, { ready });
    this.sunShadowPipelines.set(key, entry);
    return ready;
  }

  private buildSunShadowResources(
    vsmFilter: "point" | "stable-pcf" | "soft-pcss",
    bendSss: boolean
  ): { layouts: GPUBindGroupLayout[]; source: string } {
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
    const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      texture: { sampleType }
    });
    const g0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "uint"),
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } }
    ];
    const g1: GPUBindGroupLayoutEntry[] = [
      read(2),
      uniform(4),
      uniform(8),
      uniform(9),
      texture(10, "depth"),
      uniform(12),
      ...(bendSss ? [texture(DEFERRED_SUN_BEND_SSS_BINDING, "unfilterable-float")] : []),
      { binding: 16, visibility: COMPUTE, sampler: { type: "non-filtering" as const } }
    ];
    return {
      layouts: [
        this.device.createBindGroupLayout({ entries: g0 }),
        this.device.createBindGroupLayout({ entries: g1 })
      ],
      source: opaqueDeferredSunShadowWgsl(vsmFilter, bendSss)
    };
  }

  private ensureSunShadowSync(
    vsmFilter: "point" | "stable-pcf" | "soft-pcss",
    bendSss: boolean
  ): LocalPipelineEntry {
    const key = sunShadowProfileKey(vsmFilter, bendSss);
    const existing = this.sunShadowPipelines.get(key);
    if (existing !== undefined && existing.pipeline !== undefined) {
      return existing;
    }
    const { layouts, source } = this.buildSunShadowResources(vsmFilter, bendSss);
    const pipeline = this.device.createComputePipeline({
      label: `Opaque deferred sun-shadow/${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
    });
    const entry: LocalPipelineEntry = { layouts, ready: Promise.resolve(), pipeline };
    this.sunShadowPipelines.set(key, entry);
    return entry;
  }

  private ensureSunShadowMaskView(width: number, height: number): GPUTextureView {
    if (
      this.sunShadowMaskTexture !== null &&
      this.sunShadowMaskView !== null &&
      this.sunShadowMaskSize[0] === width &&
      this.sunShadowMaskSize[1] === height
    ) {
      return this.sunShadowMaskView;
    }
    this.sunShadowMaskTexture?.destroy();
    this.sunShadowMaskTexture = this.device.createTexture({
      label: "Opaque deferred/sun shadow mask",
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    this.sunShadowMaskView = createNativeTextureView(this.sunShadowMaskTexture);
    this.sunShadowMaskSize = [width, height];
    this.bindGroups.clear();
    return this.sunShadowMaskView;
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
        : [texture(11, profile.ambientOcclusion === "directional" ? "uint" : "unfilterable-float")];

    const localG0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "unfilterable-float"),
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      texture(4, "unfilterable-float"),
      texture(5, "uint"),
      texture(6, "uint")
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
    const hasAo = profile.ambientOcclusion !== "off";
    const aoEntry: GPUBindGroupLayoutEntry[] = !hasAo
      ? []
      : [texture(11, profile.ambientOcclusion === "directional" ? "uint" : "unfilterable-float")];
    const sunShadows = profile.physicalSun && profile.sunShadows === true;
    const clouds = profile.physicalSun && profile.clouds === true;
    const bendSss = profile.physicalSun && !sunShadows && profile.bendSss === true;

    const reflections = profile.reflections !== "off";
    const envG0: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      texture(1, "unfilterable-float"),
      texture(2, "depth"),
      { binding: 3, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
      ...(reflections ? [texture(5, "unfilterable-float"), uniform(6), read(11)] : []),
      texture(7, "unfilterable-float"),
      texture(8, "unfilterable-float"),
      texture(9, "uint"),
      texture(10, "uint")
    ];
    const envG1: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      texture(5, "float"),
      texture(6, "float"),
      texture(7, "float"),
      ...aoEntry,
      ...(profile.physicalSun
        ? [
            uniform(12),
            ...(clouds ? cloudLayoutEntries(21, COMPUTE, true) : []),
            ...(sunShadows || bendSss ? [texture(DEFERRED_SUN_BEND_SSS_BINDING, "unfilterable-float")] : [])
          ]
        : []),
      { binding: 15, visibility: COMPUTE, sampler: { type: "filtering" } },
      ...(profile.globalIllumination
        ? [
            texture(17, "uint"),
            texture(18, "uint"),
            texture(19, "unfilterable-float")
          ]
        : [])
    ];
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
        label: "Opaque deferred/reflection params",
        size: 32,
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
      readonly deferredGbuf: {
        readonly rt0View: GPUTextureView;
        readonly rt1View: GPUTextureView;
        readonly rt2View: GPUTextureView;
        readonly rt3View: GPUTextureView;
      };
      readonly deferredLocalDirect?: GPUTexture;
      readonly depth: GPUTexture;
      readonly depthPyramid?: GPUTexture;
      readonly bendSssMask?: GPUTexture;
      readonly hdr: GPUTexture;
      readonly reactive: GPUTexture;
      readonly lightingEntries: readonly GPUBindGroupEntry[];
      readonly hasActiveSunShadows?: boolean;
      readonly hasActiveLocalPassWork?: boolean;
      readonly hasActiveLocalShadows?: boolean;
      readonly hasActiveLocalContactShadows?: boolean;
      readonly hasCoat?: boolean;
      readonly hasTranslucency?: boolean;
      readonly reflectionResolved?: SssrResolvedProduct;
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
          { binding: 1, resource: frame.deferredGbuf.rt0View },
          { binding: 2, resource: depthView },
          { binding: 3, resource: createNativeTextureView(frame.deferredLocalDirect) },
          { binding: 4, resource: frame.deferredGbuf.rt1View },
          { binding: 5, resource: frame.deferredGbuf.rt2View },
          { binding: 6, resource: frame.deferredGbuf.rt3View }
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

    // Pass 2S (Design §4.2 Turing VGPR contingency): Zero-V5-decode thin rgba8unorm Sun Shadow Pass.
    // Runs ONLY when Sun VSM is active; 0.00 ms / 0 B when disabled.
    const sunShadows =
      frame.profile.physicalSun && (frame.hasActiveSunShadows ?? frame.profile.sunShadows === true);
    const bendSss = frame.profile.physicalSun && frame.bendSssMask !== undefined;
    const clouds =
      frame.profile.physicalSun &&
      frame.profile.clouds === true &&
      frame.lightingEntries.some((entry) => entry.binding === 21);
    let sunShadowMaskView: GPUTextureView | null = null;
    if (sunShadows) {
      const vsmFilter = frame.profile.vsmFilter ?? "stable-pcf";
      const compiledSun = this.ensureSunShadowSync(vsmFilter, bendSss);
      sunShadowMaskView = this.ensureSunShadowMaskView(frame.width, frame.height);
      const sunG0 = this.bindGroups.create(this.device, {
        layout: compiledSun.layouts[0]!,
        entries: [
          { binding: 0, resource: { buffer: frame.settings } },
          { binding: 1, resource: frame.deferredGbuf.rt2View },
          { binding: 2, resource: depthView },
          { binding: 3, resource: sunShadowMaskView }
        ]
      });
      const sunG1Wanted = new Set<number>([2, 4, 8, 9, 10, 12, 16]);
      const sunG1Entries: GPUBindGroupEntry[] = [
        ...frame.lightingEntries.filter((entry) => sunG1Wanted.has(entry.binding)),
        ...(bendSss
          ? [{ binding: DEFERRED_SUN_BEND_SSS_BINDING, resource: createNativeTextureView(frame.bendSssMask!) }]
          : [])
      ];
      const sunG1 = this.bindGroups.create(this.device, {
        layout: compiledSun.layouts[1]!,
        entries: sunG1Entries
      });
      const sunPass = beginNativeComputePass(encoder, 362, {
        label: "Opaque deferred/sun shadow mask"
      });
      sunPass.setPipeline(compiledSun.pipeline!);
      sunPass.setBindGroup(0, sunG0);
      sunPass.setBindGroup(1, sunG1);
      sunPass.dispatchWorkgroups(groupsX, groupsY);
      sunPass.end();
    } else if (this.sunShadowMaskTexture !== null) {
      this.sunShadowMaskTexture.destroy();
      this.sunShadowMaskTexture = null;
      this.sunShadowMaskView = null;
      this.sunShadowMaskSize = [0, 0];
      this.bindGroups.clear();
    }

    // Pass 2B: Physical Sun Direct (1-tap precomputed Sun Shadow Mask) + GI + IBL + bilateral ContactAO + Option A inline Reflections + HDR
    const envBendSss = !sunShadows && bendSss;
    const effectiveReflections =
      frame.profile.reflections !== "off" && frame.reflectionResolved !== undefined
        ? frame.profile.reflections
        : ("off" as const);
    const hasCoat = frame.hasCoat ?? frame.profile.hasCoat ?? true;
    const hasTranslucency = frame.hasTranslucency ?? frame.profile.hasTranslucency ?? true;
    const envProfile: OpaqueDeferredLightingDescriptorProfile =
      sunShadows === (frame.profile.sunShadows === true) &&
      envBendSss === (frame.profile.bendSss === true) &&
      clouds === (frame.profile.clouds === true) &&
      effectiveReflections === frame.profile.reflections &&
      hasCoat === (frame.profile.hasCoat !== false) &&
      hasTranslucency === (frame.profile.hasTranslucency !== false)
        ? frame.profile
        : {
            ...frame.profile,
            sunShadows,
            bendSss: envBendSss,
            clouds,
            reflections: effectiveReflections,
            hasCoat,
            hasTranslucency
          };
    const compiledEnv = this.ensureEnvSync(envProfile);
    const reflections = effectiveReflections !== "off" && frame.reflectionResolved !== undefined;
    const hasAo = envProfile.ambientOcclusion !== "off";
    const envG0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: frame.settings } },
      { binding: 1, resource: frame.deferredGbuf.rt0View },
      { binding: 2, resource: depthView },
      { binding: 3, resource: createNativeTextureView(frame.hdr) },
      { binding: 4, resource: createNativeTextureView(frame.reactive) },
      {
        binding: 7,
        resource: ranLocalPass
          ? createNativeTextureView(frame.deferredLocalDirect!)
          : this.ensureNeutralLocalDirectView()
      },
      { binding: 8, resource: frame.deferredGbuf.rt1View },
      { binding: 9, resource: frame.deferredGbuf.rt2View },
      { binding: 10, resource: frame.deferredGbuf.rt3View }
    ];
    if (reflections) {
      const refl = frame.reflectionResolved!;
      const paramsBuf = this.ensureParamsBuffer();
      this.paramsFloats[0] = refl.maxAlpha;
      this.paramsFloats[1] = refl.strength;
      this.paramsFloats[2] = refl.workWidth;
      this.paramsFloats[3] = refl.workHeight;
      this.paramsUints[0] = refl.allowCoat ? 1 : 0;
      this.paramsUints[1] = refl.rate;
      this.paramsUints[2] = refl.workWidth;
      this.paramsUints[3] = refl.workHeight;
      this.device.queue.writeBuffer(paramsBuf, 0, this.paramsData);
      envG0Entries.push(
        { binding: 5, resource: createNativeTextureView(refl.radiance) },
        { binding: 6, resource: { buffer: paramsBuf } },
        {
          binding: 11,
          resource: {
            buffer: refl.workSurface,
            size: refl.workWidth * refl.workHeight * SSSR_WORK_SURFACE_BYTES
          }
        }
      );
    }
    const envG1Wanted = new Set<number>([4, 5, 6, 7, 15]);
    if (hasAo) {
      envG1Wanted.add(11);
    }
    if (envProfile.physicalSun) {
      envG1Wanted.add(12);
      if (clouds) {
        envG1Wanted.add(21);
        envG1Wanted.add(22);
      }
    }
    if (envProfile.globalIllumination) {
      envG1Wanted.add(17);
      envG1Wanted.add(18);
      envG1Wanted.add(19);
    }
    const envG1Entries: GPUBindGroupEntry[] = [
      ...frame.lightingEntries.filter((entry) => envG1Wanted.has(entry.binding)),
      ...(sunShadowMaskView !== null
        ? [{ binding: DEFERRED_SUN_BEND_SSS_BINDING, resource: sunShadowMaskView }]
        : envBendSss
          ? [{ binding: DEFERRED_SUN_BEND_SSS_BINDING, resource: createNativeTextureView(frame.bendSssMask!) }]
          : [])
    ];
    const envG0 = this.bindGroups.create(this.device, {
      layout: compiledEnv.layouts[0]!,
      entries: envG0Entries
    });
    const envG1 = this.bindGroups.create(this.device, {
      layout: compiledEnv.layouts[1]!,
      entries: envG1Entries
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
    this.sunShadowMaskTexture?.destroy();
    this.sunShadowMaskTexture = null;
    this.sunShadowMaskView = null;
    this.sunShadowMaskSize = [0, 0];
  }

  destroy(): void {
    this.destroyed = true;
    this.localPipelines.clear();
    this.sunShadowPipelines.clear();
    this.envPipelines.clear();
    this.bindGroups.clear();
    this.sunShadowMaskTexture?.destroy();
    this.sunShadowMaskTexture = null;
    this.sunShadowMaskView = null;
    this.sunShadowMaskSize = [0, 0];
    this.paramsBuffer?.destroy();
    this.paramsBuffer = null;
    this.neutralLocalDirectTexture?.destroy();
    this.neutralLocalDirectTexture = null;
    this.neutralLocalDirectView = null;
    this.ltcLutTexture?.destroy();
    this.ltcLutTexture = null;
    this.ltcLutEntries = null;
    this.localVsmCompareEntry = null;
    this.solarLutSampler = null;
  }
}
