/**
 * W5 Per-View Post-FSR3 / Post-TAA Full-Resolution GPU Precipitation Pass.
 *
 * - Runs AFTER NativeTAA / FSR3 reconstruction and BEFORE BloomPass, drawing in-place onto
 *   `reconstructedRadiance` at 1.0x output resolution (`loadOp: "load", storeOp: "store"`).
 * - Eliminates 0.7x FSR3/TAA motion-vector smear and black trails with 0 extra full-res copies.
 * - Pass 5A (`Precipitation/Simulate`): toroidal camera-following 36m x 22m x 36m GPU particle box
 *   (16k / 32k / 64k), World GlobalWindField advection + curl snow swirl, PrecipitationOcclusionMap
 *   indoor roof culling (0% indoor survival) + ground/roof splash trigger, frustum culling, and
 *   workgroup-aggregated GPU stream compaction into DrawIndirectArgs.
 * - Pass 5B (`Precipitation/Render`): 2-layer wind-slanted far rain/snow curtains + velocity-aligned
 *   rain streaks / rotating snowflakes / splashes with 2x2 conservative Reverse-Z soft depth occlusion
 *   and physical sun/moon + sky ambient + up to 4 nearest local lights.
 * - Strict Anchor A5: 0 passes and strictly 0 B VRAM allocated when precipitation is inactive.
 */
import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { PointLight } from "../../light/PointLight.js";
import { SpotLight } from "../../light/SpotLight.js";
import type { Scene } from "../../scene/Scene.js";
import {
  PRECIPITATION_ATLAS_SIZE,
  PRECIPITATION_BAKE_ATLAS_WGSL,
  PRECIPITATION_BOX_HALF_X_M,
  PRECIPITATION_BOX_HALF_Y_M,
  PRECIPITATION_BOX_HALF_Z_M,
  PRECIPITATION_COUNTERS_BYTES,
  PRECIPITATION_CURTAIN_VERTS,
  PRECIPITATION_MAX_LOCAL_LIGHTS,
  PRECIPITATION_MAX_SPLASHES,
  PRECIPITATION_QUALITY_SPECS,
  PRECIPITATION_RENDER_UNIFORM_BYTES,
  PRECIPITATION_RENDER_WGSL,
  PRECIPITATION_SIM_UNIFORM_BYTES,
  PRECIPITATION_SIMULATE_WGSL,
  PRECIPITATION_SPLASH_CTRL_BYTES,
  PRECIPITATION_SPLASH_STRIDE_BYTES,
  SURFACE_WEATHER_UNIFORM_BYTES,
  type PrecipitationQuality,
} from "../../shaders/atmosphere/precipitation.js";
import { GLOBAL_WIND_UNIFORM_BYTES } from "../../shaders/atmosphere/wind.js";
import { CLOUD_PARAMETERS_BYTES } from "../../shaders/clouds.js";
import type { GlobalWindField } from "./GlobalWindField.js";
import {
  DEFAULT_GLOBAL_WIND,
  physicalGroundSunIrradiance,
  resolveAtmosphereCelestialState,
  resolveAtmosphereOpticalProfile,
  type PhysicalEnvironmentSnapshot,
} from "./PhysicalEnvironmentState.js";
import type { PrecipitationOcclusionFrame } from "./PrecipitationOcclusionPass.js";
import type { PrecipitationType } from "./WeatherPresets.js";

const TELEPORT_RESET_DISTANCE_M = 45.0;
const MAX_LOCAL_LIGHT_DIST_M = 42.0;
const ATLAS_TEX_BYTES = PRECIPITATION_ATLAS_SIZE * PRECIPITATION_ATLAS_SIZE * 4;
const SPLASHES_BUFFER_BYTES = PRECIPITATION_MAX_SPLASHES * PRECIPITATION_SPLASH_STRIDE_BYTES;
const SPLASH_INDICES_BUFFER_BYTES = PRECIPITATION_MAX_SPLASHES * 4;

export interface PrecipitationStageInput {
  readonly enabled: boolean;
  readonly type: PrecipitationType;
  readonly intensity: number;
  readonly quality: PrecipitationQuality;
  readonly dropletSize: number;
  readonly streakLength: number;
  readonly deltaSeconds: number;
  readonly timeSeconds: number;
  readonly frameIndex: number;
  readonly reset: boolean;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly camera: PerspectiveCamera;
  readonly scene: Scene;
  readonly environmentSnapshot: Omit<PhysicalEnvironmentSnapshot, "generation"> | null;
  readonly wind: GlobalWindField | null;
  readonly occlusion: PrecipitationOcclusionFrame | null;
}

export interface PrecipitationFrame {
  readonly active: boolean;
  readonly type: PrecipitationType;
  readonly quality: PrecipitationQuality;
  readonly intensity: number;
  readonly maxParticles: number;
  readonly activeCount: number;
  readonly curtainLayers: 1 | 2;
  readonly bytes: number;
  readonly wind: GlobalWindField | null;
  readonly occlusion: PrecipitationOcclusionFrame | null;
}

interface PrecipitationGpuPool {
  readonly quality: PrecipitationQuality;
  readonly maxParticles: number;
  readonly particlesBuffer: GPUBuffer;
  readonly visibleIndicesBuffer: GPUBuffer;
  readonly countersBuffer: GPUBuffer;
  readonly splashesBuffer: GPUBuffer;
  readonly visibleSplashIndicesBuffer: GPUBuffer;
  readonly splashCtrlBuffer: GPUBuffer;
  readonly simUniformBuffer: GPUBuffer;
  readonly renderUniformBuffer: GPUBuffer;
  readonly opticalAtlasTex: GPUTexture;
  readonly opticalAtlasView: GPUTextureView;
  readonly curtainSheetTex: GPUTexture;
  readonly curtainSheetView: GPUTextureView;
  readonly atlasSampler: GPUSampler;
  readonly curtainSampler: GPUSampler;
  readonly fallbackOcclusionTex: GPUTexture;
  readonly fallbackOcclusionView: GPUTextureView;
  readonly fallbackSurfaceWeatherBuffer: GPUBuffer;
  readonly fallbackWindBuffer: GPUBuffer;
  readonly fallbackGustTex: GPUTexture;
  readonly fallbackGustView: GPUTextureView;
  readonly fallbackWindSampler: GPUSampler;
  readonly fallbackCloudParamsBuffer: GPUBuffer;
  readonly fallbackCloudBsmTex: GPUTexture;
  readonly fallbackCloudBsmView: GPUTextureView;
  atlasBaked: boolean;
  readonly handles: ResourceHandle[];
  readonly bytes: number;
}

interface SharedPrecipitationPipelines {
  readonly bakeLayout: GPUBindGroupLayout;
  readonly simLayout: GPUBindGroupLayout;
  readonly renderLayout: GPUBindGroupLayout;
  readonly bakePipeline: PreparedComputePipeline;
  readonly simPipeline: PreparedComputePipeline;
  readonly splashUpdatePipeline: PreparedComputePipeline;
  readonly particlePipeline: PreparedRenderPipeline;
  readonly splashPipeline: PreparedRenderPipeline;
  readonly curtainPipeline: PreparedRenderPipeline;
}

const pipelineCache = new WeakMap<GPUDevice, SharedPrecipitationPipelines>();

function obtainPipelines(device: GPUDevice): SharedPrecipitationPipelines {
  const cached = pipelineCache.get(device);
  if (cached) {
    return cached;
  }

  const bakeLayout = device.createBindGroupLayout({
    label: "Precipitation/BakeAtlas layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: "write-only", format: "rgba8unorm", viewDimension: "2d" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: "write-only", format: "rgba8unorm", viewDimension: "2d" },
      },
    ],
  });

  const simLayout = device.createBindGroupLayout({
    label: "Precipitation/Simulate layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", minBindingSize: PRECIPITATION_SIM_UNIFORM_BYTES },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", minBindingSize: SURFACE_WEATHER_UNIFORM_BYTES },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", minBindingSize: GLOBAL_WIND_UNIFORM_BYTES },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float", viewDimension: "2d" },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        sampler: { type: "filtering" },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "depth", viewDimension: "2d" },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
      {
        binding: 7,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
      {
        binding: 8,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
      {
        binding: 9,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
      {
        binding: 10,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
      {
        binding: 11,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" },
      },
    ],
  });

  const renderLayout = device.createBindGroupLayout({
    label: "Precipitation/Render layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", minBindingSize: PRECIPITATION_RENDER_UNIFORM_BYTES },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", minBindingSize: SURFACE_WEATHER_UNIFORM_BYTES },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "depth", viewDimension: "2d" },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        texture: { sampleType: "depth", viewDimension: "2d" },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 7,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 8,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 9,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "float", viewDimension: "2d" },
      },
      {
        binding: 10,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "float", viewDimension: "2d" },
      },
      {
        binding: 11,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: "filtering" },
      },
      {
        binding: 12,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: "filtering" },
      },
      {
        binding: 13,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "uniform", minBindingSize: CLOUD_PARAMETERS_BYTES },
      },
      {
        binding: 14,
        visibility: GPUShaderStage.VERTEX,
        texture: { sampleType: "unfilterable-float", viewDimension: "2d-array" },
      },
    ],
  });

  const bakeModule = device.createShaderModule({
    label: "Precipitation/BakeAtlas",
    code: PRECIPITATION_BAKE_ATLAS_WGSL,
  });
  const bakePipeline = new PreparedComputePipeline(device, {
    label: "Precipitation/BakeAtlas",
    layout: device.createPipelineLayout({ bindGroupLayouts: [bakeLayout] }),
    compute: { module: bakeModule, entryPoint: "main" },
  });

  const simModule = device.createShaderModule({
    label: "Precipitation/Simulate",
    code: PRECIPITATION_SIMULATE_WGSL,
  });
  const simPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [simLayout] });
  const simPipeline = new PreparedComputePipeline(device, {
    label: "Precipitation/Simulate",
    layout: simPipelineLayout,
    compute: { module: simModule, entryPoint: "main" },
  });
  const splashUpdatePipeline = new PreparedComputePipeline(device, {
    label: "Precipitation/UpdateSplashes",
    layout: simPipelineLayout,
    compute: { module: simModule, entryPoint: "cs_update_splashes" },
  });

  const renderModule = device.createShaderModule({
    label: "Precipitation/Render",
    code: PRECIPITATION_RENDER_WGSL,
  });
  const renderPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [renderLayout] });
  const premultipliedBlend: GPUBlendState = {
    color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
  };

  const particlePipeline = new PreparedRenderPipeline(device, {
    label: "Precipitation/Particles",
    layout: renderPipelineLayout,
    vertex: { module: renderModule, entryPoint: "vs_particle" },
    fragment: {
      module: renderModule,
      entryPoint: "fs_particle",
      targets: [{ format: "rgba16float", blend: premultipliedBlend }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
  });

  const splashPipeline = new PreparedRenderPipeline(device, {
    label: "Precipitation/Splashes",
    layout: renderPipelineLayout,
    vertex: { module: renderModule, entryPoint: "vs_splash" },
    fragment: {
      module: renderModule,
      entryPoint: "fs_splash",
      targets: [{ format: "rgba16float", blend: premultipliedBlend }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
  });

  const curtainPipeline = new PreparedRenderPipeline(device, {
    label: "Precipitation/FarCurtains",
    layout: renderPipelineLayout,
    vertex: { module: renderModule, entryPoint: "vs_curtain" },
    fragment: {
      module: renderModule,
      entryPoint: "fs_curtain",
      targets: [{ format: "rgba16float", blend: premultipliedBlend }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
  });

  const created: SharedPrecipitationPipelines = {
    bakeLayout,
    simLayout,
    renderLayout,
    bakePipeline,
    simPipeline,
    splashUpdatePipeline,
    particlePipeline,
    splashPipeline,
    curtainPipeline,
  };
  pipelineCache.set(device, created);
  return created;
}

function multiplyMat4(a: ArrayLike<number>, b: ArrayLike<number>, out: Float32Array): void {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v) || v < lo) {
    return lo;
  }
  if (v > hi) {
    return hi;
  }
  return v;
}

export class PrecipitationPass {
  private pipelines: SharedPrecipitationPipelines | null = null;
  private pool: PrecipitationGpuPool | null = null;

  private readonly simScratch = new ArrayBuffer(PRECIPITATION_SIM_UNIFORM_BYTES);
  private readonly simF32 = new Float32Array(this.simScratch);
  private readonly simU32 = new Uint32Array(this.simScratch);

  private readonly renderScratch = new ArrayBuffer(PRECIPITATION_RENDER_UNIFORM_BYTES);
  private readonly renderF32 = new Float32Array(this.renderScratch);
  private readonly unjitteredViewProj = new Float32Array(16);

  // Reusable nearest-4 local light scratch (zero steady-state allocations)
  private readonly lightDist2 = new Float32Array(PRECIPITATION_MAX_LOCAL_LIGHTS);
  private readonly lightPos = new Float32Array(PRECIPITATION_MAX_LOCAL_LIGHTS * 4);
  private readonly lightCol = new Float32Array(PRECIPITATION_MAX_LOCAL_LIGHTS * 4);

  private committedInitialized = false;
  private committedType: PrecipitationType = "none";
  private committedCamPosM: [number, number, number] = [0, 0, 0];
  private stagedType: PrecipitationType = "none";
  private stagedCamPosM: [number, number, number] = [0, 0, 0];
  private stagedActive = false;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return this.pool?.bytes ?? 0;
  }

  get quality(): PrecipitationQuality | null {
    return this.pool?.quality ?? null;
  }

  /** Exposed for GPU oracles to verify 0% indoor survival and continuous particle counts. */
  get countersBuffer(): GPUBuffer | null {
    return this.pool?.countersBuffer ?? null;
  }

  get particlesBuffer(): GPUBuffer | null {
    return this.pool?.particlesBuffer ?? null;
  }

  get visibleIndicesBuffer(): GPUBuffer | null {
    return this.pool?.visibleIndicesBuffer ?? null;
  }

  async preparePipelines(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.pipelines = obtainPipelines(this.device);
    await Promise.all([
      this.pipelines.bakePipeline.prepare(),
      this.pipelines.simPipeline.prepare(),
      this.pipelines.splashUpdatePipeline.prepare(),
      this.pipelines.particlePipeline.prepare(),
      this.pipelines.splashPipeline.prepare(),
      this.pipelines.curtainPipeline.prepare(),
    ]);
  }

  stage(command: GPUCommandContext, input: PrecipitationStageInput): PrecipitationFrame | null {
    const active =
      !this.destroyed &&
      input.enabled &&
      input.type !== "none" &&
      Number.isFinite(input.intensity) &&
      input.intensity > 1e-4;

    if (!active) {
      this.stagedActive = false;
      return null;
    }

    const poolReallocated = this.ensurePool(command, input.quality);
    const pool = this.pool!;
    const spec = PRECIPITATION_QUALITY_SPECS[pool.quality];
    const intensity = clamp(input.intensity, 0, 1);
    const dropletSize = clamp(input.dropletSize, 0.4, 2.5);
    const streakLength = clamp(input.streakLength, 0.4, 2.5);
    const dt = clamp(input.deltaSeconds, 0, 0.1);

    const worldToUnit = input.environmentSnapshot?.worldToUnit ?? 0.001;
    const metersPerWorld = Math.max(1e-4, worldToUnit * 1000.0);
    const worldPerMeter = 1.0 / metersPerWorld;

    const wm = input.camera.worldMatrix;
    const camX = wm[12]! * metersPerWorld;
    const camY = wm[13]! * metersPerWorld;
    const camZ = wm[14]! * metersPerWorld;
    const rightX = wm[0]!;
    const rightY = wm[1]!;
    const rightZ = wm[2]!;
    const upX = wm[4]!;
    const upY = wm[5]!;
    const upZ = wm[6]!;
    const fwdX = -wm[8]!;
    const fwdY = -wm[9]!;
    const fwdZ = -wm[10]!;

    const distMoved = this.committedInitialized
      ? Math.hypot(
          camX - this.committedCamPosM[0],
          camY - this.committedCamPosM[1],
          camZ - this.committedCamPosM[2]
        )
      : TELEPORT_RESET_DISTANCE_M + 1;

    const needsReset =
      !this.committedInitialized ||
      poolReallocated ||
      input.reset ||
      this.committedType !== input.type ||
      distMoved > TELEPORT_RESET_DISTANCE_M;

    let velX = 0;
    let velY = 0;
    let velZ = 0;
    if (!needsReset && dt > 1e-4) {
      velX = (camX - this.committedCamPosM[0]) / dt;
      velY = (camY - this.committedCamPosM[1]) / dt;
      velZ = (camZ - this.committedCamPosM[2]) / dt;
      const speed = Math.hypot(velX, velY, velZ);
      if (speed > 25.0) {
        const inv = 25.0 / speed;
        velX *= inv;
        velY *= inv;
        velZ *= inv;
      }
    }

    // Build unjittered world-meters -> clip matrix so Post-FSR3 precipitation aligns pixel-perfectly
    // with reconstructedRadiance (no subpixel TAA jitter wobble) and matches scene_depth view-Z.
    multiplyMat4(input.camera.projectionMatrix, input.camera.viewMatrix, this.unjitteredViewProj);
    for (let col = 0; col < 3; col++) {
      const base = col * 4;
      this.unjitteredViewProj[base] = this.unjitteredViewProj[base]! * worldPerMeter;
      this.unjitteredViewProj[base + 1] = this.unjitteredViewProj[base + 1]! * worldPerMeter;
      this.unjitteredViewProj[base + 2] = this.unjitteredViewProj[base + 2]! * worldPerMeter;
      this.unjitteredViewProj[base + 3] = this.unjitteredViewProj[base + 3]! * worldPerMeter;
    }

    const activeCount = Math.max(
      1,
      Math.min(pool.maxParticles, Math.round(pool.maxParticles * (0.18 + 0.82 * intensity)))
    );
    const modeNum = input.type === "snow" ? 2.0 : 1.0;

    // Pack Pass 5A Simulation Uniform (192 B)
    const sf = this.simF32;
    const su = this.simU32;
    sf[0] = camX;
    sf[1] = camY;
    sf[2] = camZ;
    sf[3] = dt;

    sf[4] = velX;
    sf[5] = velY;
    sf[6] = velZ;
    sf[7] = input.timeSeconds;

    sf[8] = PRECIPITATION_BOX_HALF_X_M;
    sf[9] = PRECIPITATION_BOX_HALF_Y_M;
    sf[10] = PRECIPITATION_BOX_HALF_Z_M;
    sf[11] = modeNum;

    sf[12] = intensity;
    sf[13] = dropletSize;
    sf[14] = streakLength;
    sf[15] = metersPerWorld;

    su[16] = pool.maxParticles >>> 0;
    su[17] = activeCount >>> 0;
    su[18] = needsReset ? 1 : 0;
    su[19] = input.frameIndex >>> 0;

    sf.set(this.unjitteredViewProj, 20);

    sf[36] = rightX;
    sf[37] = rightY;
    sf[38] = rightZ;
    sf[39] = 0.55;

    sf[40] = upX;
    sf[41] = upY;
    sf[42] = upZ;
    sf[43] = 1.85;

    sf[44] = fwdX;
    sf[45] = fwdY;
    sf[46] = fwdZ;
    sf[47] = input.type === "rain" ? 1.0 : 0.0;

    // Compute physical primary light + sky ambient (linear Rec.709 physical luminance)
    const { lightDir, lightColor, skyAmbient, windVelXZ } = this.computeLightingAndWind(
      input.environmentSnapshot
    );
    const localCount = this.collectNearestLocalLights(
      input.scene,
      camX,
      camY,
      camZ,
      metersPerWorld
    );

    const near = Math.min(input.camera.near, input.camera.far);
    const far = Math.max(input.camera.near, input.camera.far);
    const d2v0 = input.camera.isInfiniteFar ? 0 : near / Math.max(far - near, 1e-6);
    const d2v1 = input.camera.isInfiniteFar ? near : (far * near) / Math.max(far - near, 1e-6);

    // Pack Pass 5B Render Uniform (336 B)
    const rf = this.renderF32;
    rf.set(this.unjitteredViewProj, 0);

    rf[16] = camX;
    rf[17] = camY;
    rf[18] = camZ;
    rf[19] = modeNum;

    rf[20] = rightX;
    rf[21] = rightY;
    rf[22] = rightZ;
    rf[23] = Math.max(1, input.outputWidth);

    rf[24] = upX;
    rf[25] = upY;
    rf[26] = upZ;
    rf[27] = Math.max(1, input.outputHeight);

    rf[28] = velX;
    rf[29] = velY;
    rf[30] = velZ;
    rf[31] = intensity;

    rf[32] = d2v0;
    rf[33] = d2v1;
    rf[34] = dropletSize;
    rf[35] = streakLength;

    rf[36] = lightDir[0];
    rf[37] = lightDir[1];
    rf[38] = lightDir[2];
    rf[39] = input.timeSeconds;

    rf[40] = lightColor[0];
    rf[41] = lightColor[1];
    rf[42] = lightColor[2];
    rf[43] = spec.curtainLayers;

    rf[44] = skyAmbient[0];
    rf[45] = skyAmbient[1];
    rf[46] = skyAmbient[2];
    rf[47] = windVelXZ[0];

    rf[48] = windVelXZ[1];
    rf[49] = metersPerWorld;
    rf[50] = input.occlusion?.active ? 1.0 : 0.0;
    rf[51] = localCount;

    // 4 local light positions + invR2 (offsets 52..67) and colors + cutoff (offsets 68..83)
    rf.set(this.lightPos, 52);
    rf.set(this.lightCol, 68);

    this.stagedActive = true;
    this.stagedType = input.type;
    this.stagedCamPosM[0] = camX;
    this.stagedCamPosM[1] = camY;
    this.stagedCamPosM[2] = camZ;

    return {
      active: true,
      type: input.type,
      quality: pool.quality,
      intensity,
      maxParticles: pool.maxParticles,
      activeCount,
      curtainLayers: spec.curtainLayers,
      bytes: pool.bytes,
      wind: input.wind,
      occlusion: input.occlusion,
    };
  }

  encode(
    command: GPUCommandContext,
    frame: PrecipitationFrame,
    targets: Readonly<{
      colorTargetView: GPUTextureView;
      sceneDepthView: GPUTextureView;
      preExposureBuffer: GPUBuffer;
      cloudParametersBuffer?: GPUBuffer;
      cloudBsmView?: GPUTextureView;
    }>
  ): void {
    const pool = this.pool;
    if (this.destroyed || pool === null || !frame.active) {
      return;
    }

    const pipelines = this.pipelines ?? obtainPipelines(this.device);
    const bakePipe = pipelines.bakePipeline.requirePrepared();
    const simPipe = pipelines.simPipeline.requirePrepared();
    const splashUpdatePipe = pipelines.splashUpdatePipeline.requirePrepared();
    const particlePipe = pipelines.particlePipeline.requirePrepared();
    const splashPipe = pipelines.splashPipeline.requirePrepared();
    const curtainPipe = pipelines.curtainPipeline.requirePrepared();

    // Pass 5.0 (one-time lazy bake on pool allocation; 0.00 ms steady-state)
    if (!pool.atlasBaked) {
      const bakeGroup = this.device.createBindGroup({
        label: "Precipitation/BakeAtlas group",
        layout: pipelines.bakeLayout,
        entries: [
          { binding: 0, resource: pool.opticalAtlasView },
          { binding: 1, resource: pool.curtainSheetView },
        ],
      });
      const bakePass = beginNativeComputePass(command, 338, { label: "Precipitation/BakeAtlas" });
      bakePass.setPipeline(bakePipe);
      bakePass.setBindGroup(0, bakeGroup);
      bakePass.dispatchWorkgroups(
        Math.ceil(PRECIPITATION_ATLAS_SIZE / 8),
        Math.ceil(PRECIPITATION_ATLAS_SIZE / 8),
        1
      );
      bakePass.end();
      pool.atlasBaked = true;
    }

    command.writeBuffer(pool.simUniformBuffer, 0, this.simScratch, 0, PRECIPITATION_SIM_UNIFORM_BYTES);
    command.writeBuffer(
      pool.renderUniformBuffer,
      0,
      this.renderScratch,
      0,
      PRECIPITATION_RENDER_UNIFORM_BYTES
    );

    const surfaceWeatherBuf =
      frame.occlusion?.surfaceWeatherBuffer ?? pool.fallbackSurfaceWeatherBuffer;
    const occlusionView = frame.occlusion?.depthView ?? pool.fallbackOcclusionView;
    const windUniform = frame.wind?.uniform ?? pool.fallbackWindBuffer;
    const windGustView = frame.wind?.gustView ?? pool.fallbackGustView;
    const windSampler = frame.wind?.sampler ?? pool.fallbackWindSampler;
    const cloudParamsBuf = targets.cloudParametersBuffer ?? pool.fallbackCloudParamsBuffer;
    const cloudBsmView = targets.cloudBsmView ?? pool.fallbackCloudBsmView;

    // Reset DrawIndirectArgs + telemetry counters in encoder order (preserve splash write_cursor at byte 16!)
    command.gpu_encoder.clearBuffer(pool.countersBuffer, 0, PRECIPITATION_COUNTERS_BYTES);
    command.gpu_encoder.clearBuffer(pool.splashCtrlBuffer, 0, 16);

    // Pass 5A: 3-tier particle simulation + roof culling + persistent splash spawn & compaction
    const simGroup = this.device.createBindGroup({
      label: "Precipitation/Simulate group",
      layout: pipelines.simLayout,
      entries: [
        { binding: 0, resource: { buffer: pool.simUniformBuffer } },
        { binding: 1, resource: { buffer: surfaceWeatherBuf } },
        { binding: 2, resource: { buffer: windUniform } },
        { binding: 3, resource: windGustView },
        { binding: 4, resource: windSampler },
        { binding: 5, resource: occlusionView },
        { binding: 6, resource: { buffer: pool.particlesBuffer } },
        { binding: 7, resource: { buffer: pool.visibleIndicesBuffer } },
        { binding: 8, resource: { buffer: pool.countersBuffer } },
        { binding: 9, resource: { buffer: pool.splashesBuffer } },
        { binding: 10, resource: { buffer: pool.visibleSplashIndicesBuffer } },
        { binding: 11, resource: { buffer: pool.splashCtrlBuffer } },
      ],
    });

    const simPass = beginNativeComputePass(command, 338, { label: "Precipitation/Simulate" });
    simPass.setPipeline(simPipe);
    simPass.setBindGroup(0, simGroup);
    simPass.dispatchWorkgroups(Math.ceil(frame.maxParticles / 64), 1, 1);
    simPass.setPipeline(splashUpdatePipe);
    simPass.setBindGroup(0, simGroup);
    simPass.dispatchWorkgroups(Math.ceil(PRECIPITATION_MAX_SPLASHES / 64), 1, 1);
    simPass.end();

    // Pass 5B: Post-FSR3 1.0x full-res in-place render onto reconstructedRadiance
    const renderGroup = this.device.createBindGroup({
      label: "Precipitation/Render group",
      layout: pipelines.renderLayout,
      entries: [
        { binding: 0, resource: { buffer: pool.renderUniformBuffer } },
        { binding: 1, resource: { buffer: surfaceWeatherBuf } },
        { binding: 2, resource: { buffer: pool.particlesBuffer } },
        { binding: 3, resource: { buffer: pool.visibleIndicesBuffer } },
        { binding: 4, resource: targets.sceneDepthView },
        { binding: 5, resource: occlusionView },
        { binding: 6, resource: { buffer: targets.preExposureBuffer } },
        { binding: 7, resource: { buffer: pool.splashesBuffer } },
        { binding: 8, resource: { buffer: pool.visibleSplashIndicesBuffer } },
        { binding: 9, resource: pool.opticalAtlasView },
        { binding: 10, resource: pool.curtainSheetView },
        { binding: 11, resource: pool.atlasSampler },
        { binding: 12, resource: pool.curtainSampler },
        { binding: 13, resource: { buffer: cloudParamsBuf } },
        { binding: 14, resource: cloudBsmView },
      ],
    });

    const renderPass = beginNativeRenderPass(command, 339, {
      label: "Precipitation/Render",
      colorAttachments: [
        {
          view: targets.colorTargetView,
          loadOp: "load",
          storeOp: "store",
        },
      ],
    });

    // Draw 1: High-tessellation (64x4) wind-sheared far rain/snow curtains
    renderPass.setPipeline(curtainPipe);
    renderPass.setBindGroup(0, renderGroup);
    renderPass.draw(PRECIPITATION_CURTAIN_VERTS, 1, 0, 0);

    // Draw 2: Wide-quad analytical AA Garg-Nayar rain streaks & organic bokeh snowflakes
    renderPass.setPipeline(particlePipe);
    renderPass.setBindGroup(0, renderGroup);
    renderPass.drawIndirect(pool.countersBuffer, 0);

    // Draw 3: Decoupled persistent Edgerton water-crown ground & roof splashes
    renderPass.setPipeline(splashPipe);
    renderPass.setBindGroup(0, renderGroup);
    renderPass.drawIndirect(pool.splashCtrlBuffer, 0);
    renderPass.end();
  }

  commit(): void {
    if (this.stagedActive) {
      this.committedInitialized = true;
      this.committedType = this.stagedType;
      this.committedCamPosM[0] = this.stagedCamPosM[0];
      this.committedCamPosM[1] = this.stagedCamPosM[1];
      this.committedCamPosM[2] = this.stagedCamPosM[2];
    }
    this.stagedActive = false;
  }

  abort(): void {
    this.stagedActive = false;
  }

  invalidate(): void {
    this.committedInitialized = false;
  }

  /** Strict Anchor A5: retires all precipitation GPU buffers to 0 B when disabled. */
  release(fence: Promise<void>): void {
    const oldPool = this.pool;
    this.pool = null;
    this.committedInitialized = false;
    this.committedType = "none";
    this.stagedActive = false;
    if (oldPool === null) {
      return;
    }
    const dispose = (): void => this.destroyPool(oldPool);
    void fence.then(dispose, dispose);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.pool !== null) {
      this.destroyPool(this.pool);
      this.pool = null;
    }
    this.committedInitialized = false;
    this.stagedActive = false;
  }

  private ensurePool(command: GPUCommandContext, quality: PrecipitationQuality): boolean {
    if (this.pool !== null && this.pool.quality === quality) {
      return false;
    }
    const oldPool = this.pool;
    const spec = PRECIPITATION_QUALITY_SPECS[quality];

    const particlesBuffer = this.device.createBuffer({
      label: `Precipitation/Particles ${quality} (${spec.maxParticles})`,
      size: spec.particleBufferBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const visibleIndicesBuffer = this.device.createBuffer({
      label: `Precipitation/VisibleIndices ${quality}`,
      size: spec.indexBufferBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const countersBuffer = this.device.createBuffer({
      label: "Precipitation/IndirectAndCounters",
      size: PRECIPITATION_COUNTERS_BYTES,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.INDIRECT |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    const splashesBuffer = this.device.createBuffer({
      label: `Precipitation/PersistentSplashes (${PRECIPITATION_MAX_SPLASHES})`,
      size: SPLASHES_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const visibleSplashIndicesBuffer = this.device.createBuffer({
      label: "Precipitation/VisibleSplashIndices",
      size: SPLASH_INDICES_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const splashCtrlBuffer = this.device.createBuffer({
      label: "Precipitation/SplashIndirectAndCursor",
      size: PRECIPITATION_SPLASH_CTRL_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
    });
    const simUniformBuffer = this.device.createBuffer({
      label: "Precipitation/SimUniform",
      size: PRECIPITATION_SIM_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const renderUniformBuffer = this.device.createBuffer({
      label: "Precipitation/RenderUniform",
      size: PRECIPITATION_RENDER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const opticalAtlasTex = this.device.createTexture({
      label: "Precipitation/OpticalAtlas 256x256",
      size: [PRECIPITATION_ATLAS_SIZE, PRECIPITATION_ATLAS_SIZE, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const opticalAtlasView = opticalAtlasTex.createView({ dimension: "2d" });
    const curtainSheetTex = this.device.createTexture({
      label: "Precipitation/CurtainSheet 256x256",
      size: [PRECIPITATION_ATLAS_SIZE, PRECIPITATION_ATLAS_SIZE, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const curtainSheetView = curtainSheetTex.createView({ dimension: "2d" });
    const atlasSampler = this.device.createSampler({
      label: "Precipitation/AtlasSampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
    const curtainSampler = this.device.createSampler({
      label: "Precipitation/CurtainSampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
    });

    const fallbackOcclusionTex = this.device.createTexture({
      label: "Precipitation/FallbackOcclusion 1x1",
      size: [1, 1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const fallbackOcclusionView = fallbackOcclusionTex.createView({ dimension: "2d" });
    const fallbackSurfaceWeatherBuffer = this.device.createBuffer({
      label: "Precipitation/FallbackSurfaceWeather",
      size: SURFACE_WEATHER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const fallbackWindBuffer = this.device.createBuffer({
      label: "Precipitation/FallbackWind",
      size: GLOBAL_WIND_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const fallbackGustTex = this.device.createTexture({
      label: "Precipitation/FallbackGust 1x1",
      size: [1, 1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const fallbackGustView = fallbackGustTex.createView({ dimension: "2d" });
    const fallbackWindSampler = this.device.createSampler({
      label: "Precipitation/FallbackWindSampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
    });
    const fallbackCloudParamsBuffer = this.device.createBuffer({
      label: "Precipitation/FallbackCloudParams",
      size: CLOUD_PARAMETERS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const fallbackCloudBsmTex = this.device.createTexture({
      label: "Precipitation/FallbackCloudBsm 1x1x2",
      size: [1, 1, 2],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const fallbackCloudBsmView = fallbackCloudBsmTex.createView({ dimension: "2d-array" });

    const bytes =
      spec.particleBufferBytes +
      spec.indexBufferBytes +
      PRECIPITATION_COUNTERS_BYTES +
      SPLASHES_BUFFER_BYTES +
      SPLASH_INDICES_BUFFER_BYTES +
      PRECIPITATION_SPLASH_CTRL_BYTES +
      PRECIPITATION_SIM_UNIFORM_BYTES +
      PRECIPITATION_RENDER_UNIFORM_BYTES +
      ATLAS_TEX_BYTES * 2;

    const handles: ResourceHandle[] = [];
    if (this.accounting) {
      handles.push(
        this.accounting.created(
          {
            owner: "Precipitation/particles",
            kind: "buffer",
            category: "work-cache",
            bytes: spec.particleBufferBytes + SPLASHES_BUFFER_BYTES,
          },
          particlesBuffer
        ),
        this.accounting.created(
          {
            owner: "Precipitation/visibleIndices",
            kind: "buffer",
            category: "work-cache",
            bytes:
              spec.indexBufferBytes +
              PRECIPITATION_COUNTERS_BYTES +
              SPLASH_INDICES_BUFFER_BYTES +
              PRECIPITATION_SPLASH_CTRL_BYTES,
          },
          visibleIndicesBuffer
        ),
        this.accounting.created(
          {
            owner: "Precipitation/opticalAtlases",
            kind: "texture",
            category: "work-cache",
            bytes: ATLAS_TEX_BYTES * 2,
          },
          opticalAtlasTex
        )
      );
    }

    this.pool = {
      quality,
      maxParticles: spec.maxParticles,
      particlesBuffer,
      visibleIndicesBuffer,
      countersBuffer,
      splashesBuffer,
      visibleSplashIndicesBuffer,
      splashCtrlBuffer,
      simUniformBuffer,
      renderUniformBuffer,
      opticalAtlasTex,
      opticalAtlasView,
      curtainSheetTex,
      curtainSheetView,
      atlasSampler,
      curtainSampler,
      fallbackOcclusionTex,
      fallbackOcclusionView,
      fallbackSurfaceWeatherBuffer,
      fallbackWindBuffer,
      fallbackGustTex,
      fallbackGustView,
      fallbackWindSampler,
      fallbackCloudParamsBuffer,
      fallbackCloudBsmTex,
      fallbackCloudBsmView,
      atlasBaked: false,
      handles,
      bytes,
    };

    if (oldPool !== null) {
      command.destroyAfterGpuDone({ destroy: () => this.destroyPool(oldPool) });
    }
    return true;
  }

  private destroyPool(pool: PrecipitationGpuPool): void {
    pool.particlesBuffer.destroy();
    pool.visibleIndicesBuffer.destroy();
    pool.countersBuffer.destroy();
    pool.splashesBuffer.destroy();
    pool.visibleSplashIndicesBuffer.destroy();
    pool.splashCtrlBuffer.destroy();
    pool.simUniformBuffer.destroy();
    pool.renderUniformBuffer.destroy();
    pool.opticalAtlasTex.destroy();
    pool.curtainSheetTex.destroy();
    pool.fallbackOcclusionTex.destroy();
    pool.fallbackSurfaceWeatherBuffer.destroy();
    pool.fallbackWindBuffer.destroy();
    pool.fallbackGustTex.destroy();
    pool.fallbackCloudParamsBuffer.destroy();
    pool.fallbackCloudBsmTex.destroy();
    if (this.accounting) {
      for (const handle of pool.handles) {
        this.accounting.destroyed(handle);
      }
    }
  }

  private computeLightingAndWind(
    env: Omit<PhysicalEnvironmentSnapshot, "generation"> | null
  ): {
    lightDir: [number, number, number];
    lightColor: [number, number, number];
    skyAmbient: [number, number, number];
    windVelXZ: [number, number];
  } {
    if (!env) {
      return {
        lightDir: [0.3, 0.9, 0.3],
        lightColor: [1.0, 1.0, 1.0],
        skyAmbient: [0.35, 0.42, 0.52],
        windVelXZ: [4.0, 1.0],
      };
    }

    const skyScale = env.skyLuminanceScale;
    const sunDir = env.sunDirectionWorld;
    const sunEl = sunDir[1];
    const profile = resolveAtmosphereOpticalProfile(env);
    const windSnap = env.wind ?? DEFAULT_GLOBAL_WIND;
    const windVelXZ: [number, number] = [
      windSnap.direction[0] * windSnap.speedMetersPerSecond,
      windSnap.direction[1] * windSnap.speedMetersPerSecond,
    ];

    if (env.solarEnabled && sunEl > -0.02) {
      const groundSun = physicalGroundSunIrradiance(env.sunIrradiance, sunEl, profile);
      // Reduce direct beam slightly under heavy overcast/storm cloud decks while preserving sky scatter
      const cloudAtten = env.weather?.enabled
        ? 1.0 - clamp(env.weather.coverage, 0, 1) * 0.55
        : 1.0;
      const dayFactor = clamp((sunEl + 0.02) / 0.25, 0.08, 1.0);
      const ambBase = (0.36 + 0.64 * dayFactor) * skyScale * 0.42;
      return {
        lightDir: [sunDir[0], sunDir[1], sunDir[2]],
        lightColor: [
          groundSun[0] * 0.32 * cloudAtten,
          groundSun[1] * 0.32 * cloudAtten,
          groundSun[2] * 0.32 * cloudAtten,
        ],
        skyAmbient: [ambBase * 0.88, ambBase * 0.95, ambBase * 1.08],
        windVelXZ,
      };
    }

    // Moonlit night fallback aligned with W1 lunar scale
    const celestial = resolveAtmosphereCelestialState(env);
    const moonDir = celestial.moonDirectionWorld;
    const moonVis = celestial.moonIntensity * clamp((moonDir[1] + 0.04) / 0.2, 0, 1);
    const nightAmb = (0.014 + 0.038 * moonVis) * skyScale;
    return {
      lightDir: [moonDir[0], Math.max(moonDir[1], 0.1), moonDir[2]],
      lightColor: [0.055 * moonVis, 0.068 * moonVis, 0.088 * moonVis],
      skyAmbient: [nightAmb * 0.72, nightAmb * 0.84, nightAmb * 1.08],
      windVelXZ,
    };
  }

  private collectNearestLocalLights(
    scene: Scene,
    camX: number,
    camY: number,
    camZ: number,
    metersPerWorld: number
  ): number {
    this.lightDist2.fill(Infinity);
    this.lightPos.fill(0);
    this.lightCol.fill(0);
    const maxDist2 = MAX_LOCAL_LIGHT_DIST_M * MAX_LOCAL_LIGHT_DIST_M;
    let count = 0;

    for (const light of scene.lights.elements) {
      if (!(light instanceof PointLight || light instanceof SpotLight)) {
        continue;
      }
      if (light.intensity <= 1e-4) {
        continue;
      }
      const lm = light.worldMatrix;
      const lx = lm[12]! * metersPerWorld;
      const ly = lm[13]! * metersPerWorld;
      const lz = lm[14]! * metersPerWorld;
      const dx = lx - camX;
      const dy = ly - camY;
      const dz = lz - camZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      const rangeM = Math.max(light.distance * metersPerWorld, 2.0);
      if (d2 > maxDist2 + rangeM * rangeM) {
        continue;
      }

      let slot = -1;
      if (count < PRECIPITATION_MAX_LOCAL_LIGHTS) {
        slot = count;
        count++;
      } else {
        let farthestSlot = 0;
        for (let i = 1; i < PRECIPITATION_MAX_LOCAL_LIGHTS; i++) {
          if (this.lightDist2[i]! > this.lightDist2[farthestSlot]!) {
            farthestSlot = i;
          }
        }
        if (d2 < this.lightDist2[farthestSlot]!) {
          slot = farthestSlot;
        }
      }

      if (slot >= 0) {
        this.lightDist2[slot] = d2;
        const base = slot * 4;
        this.lightPos[base] = lx;
        this.lightPos[base + 1] = ly;
        this.lightPos[base + 2] = lz;
        this.lightPos[base + 3] = 1.0 / Math.max(rangeM * rangeM, 0.25);
        this.lightCol[base] = light.color.r * light.intensity;
        this.lightCol[base + 1] = light.color.g * light.intensity;
        this.lightCol[base + 2] = light.color.b * light.intensity;
        this.lightCol[base + 3] = rangeM;
      }
    }

    return count;
  }
}
