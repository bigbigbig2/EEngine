import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { HeightFogSettings, LightShaftSettings } from "../../scene/Scene.js";
import {
  LIGHT_SHAFTS_OCCLUSION_WGSL,
  LIGHT_SHAFTS_RADIAL_BLUR_WGSL,
  LIGHT_SHAFTS_UNIFORM_BYTES,
} from "../../shaders/atmosphere/light_shafts.js";
import {
  physicalGroundSunIrradiance,
  resolveAtmosphereOpticalProfile,
  type PhysicalEnvironmentSnapshot,
} from "./PhysicalEnvironmentState.js";

export interface LightShaftsEncodeInput {
  readonly settings: Readonly<LightShaftSettings>;
  readonly environment: Omit<PhysicalEnvironmentSnapshot, "generation">;
  readonly viewProjection: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly cameraForward: readonly [number, number, number];
  readonly sceneDepth: GPUTextureView;
  /** Optional cloud luminance texture whose `.a` channel holds cloud transmittance (1 = open sky, 0 = opaque cloud). */
  readonly cloudLuminance?: GPUTextureView;
  readonly internalWidth: number;
  readonly internalHeight: number;
  readonly frameIndex: number;
  /** Optional active scene height fog profile used to attenuate distant sun shafts through thick fog. */
  readonly fogSettings?: Readonly<HeightFogSettings>;
}

/**
 * View-owned optional 1/4-resolution distant sun light shafts (crepuscular rays).
 * Lazily allocates resources only when enabled; strictly 0 Pass / 0 VRAM when disabled (Anchor A5).
 */
export class LightShaftsPass {
  private occlusionPipeline: PreparedComputePipeline | null = null;
  private blurPipeline: PreparedComputePipeline | null = null;
  private uniformBuffer: GPUBuffer | null = null;
  private linearSampler: GPUSampler | null = null;
  private dummyWhiteTex: GPUTexture | null = null;
  private dummyWhiteView: GPUTextureView | null = null;
  private occlusionTex: GPUTexture | null = null;
  private occlusionView: GPUTextureView | null = null;
  private shaftsTex: GPUTexture | null = null;
  private shaftsView: GPUTextureView | null = null;
  private handles: ResourceHandle[] = [];
  private allocatedWidth = 0;
  private allocatedHeight = 0;
  private pipelinesReady = false;
  private clearedWhenInactive = false;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get outputTexture(): GPUTexture | null {
    return this.shaftsTex;
  }

  get outputView(): GPUTextureView | null {
    return this.shaftsView;
  }

  ensureOutput(internalWidth: number, internalHeight: number): GPUTexture {
    const qWidth = Math.max(1, Math.ceil(internalWidth / 4));
    const qHeight = Math.max(1, Math.ceil(internalHeight / 4));
    this.ensureTextures(qWidth, qHeight);
    return this.shaftsTex!;
  }

  get allocatedBytes(): number {
    if (this.occlusionTex === null || this.shaftsTex === null) {
      return 0;
    }
    return this.allocatedWidth * this.allocatedHeight * 8 * 2 + LIGHT_SHAFTS_UNIFORM_BYTES;
  }

  async preparePipelines(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.ensurePipelines();
    await Promise.all([this.occlusionPipeline!.prepare(), this.blurPipeline!.prepare()]);
    this.pipelinesReady = true;
  }

  private ensurePipelines(): void {
    if (this.occlusionPipeline !== null) {
      return;
    }
    this.occlusionPipeline = new PreparedComputePipeline(this.device, {
      label: "LightShafts/Occlusion",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: LIGHT_SHAFTS_OCCLUSION_WGSL }),
        entryPoint: "main",
      },
    });
    this.blurPipeline = new PreparedComputePipeline(this.device, {
      label: "LightShafts/RadialBlur",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: LIGHT_SHAFTS_RADIAL_BLUR_WGSL }),
        entryPoint: "main",
      },
    });
    this.linearSampler = this.device.createSampler({
      label: "LightShafts/linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
    this.uniformBuffer = this.device.createBuffer({
      label: "LightShafts/parameters",
      size: LIGHT_SHAFTS_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.dummyWhiteTex = this.device.createTexture({
      label: "LightShafts/default open sky transmittance",
      size: [1, 1, 1],
      dimension: "2d",
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    // Float16 (1.0, 1.0, 1.0, 1.0) so cloud_trans = 1.0 when volumetric clouds are inactive.
    const whiteHalf = new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0x3c00]);
    this.device.queue.writeTexture(
      { texture: this.dummyWhiteTex },
      whiteHalf,
      { bytesPerRow: 8, rowsPerImage: 1 },
      [1, 1, 1]
    );
    this.dummyWhiteView = this.dummyWhiteTex.createView({ dimension: "2d" });
  }

  private ensureTextures(quarterWidth: number, quarterHeight: number): void {
    if (
      this.occlusionTex !== null &&
      this.allocatedWidth === quarterWidth &&
      this.allocatedHeight === quarterHeight
    ) {
      return;
    }
    this.releaseTextures();
    const bytes = quarterWidth * quarterHeight * 8;
    this.occlusionTex = this.device.createTexture({
      label: "LightShafts/occlusion",
      size: [quarterWidth, quarterHeight, 1],
      dimension: "2d",
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.shaftsTex = this.device.createTexture({
      label: "LightShafts/output",
      size: [quarterWidth, quarterHeight, 1],
      dimension: "2d",
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.occlusionView = this.occlusionTex.createView({ dimension: "2d" });
    this.shaftsView = this.shaftsTex.createView({ dimension: "2d" });
    this.allocatedWidth = quarterWidth;
    this.allocatedHeight = quarterHeight;
    if (this.accounting) {
      this.handles.push(
        this.accounting.created(
          { kind: "texture", category: "resident", owner: "LightShaftsPass", bytes, label: "LightShafts/occlusion" },
          this.occlusionTex
        ),
        this.accounting.created(
          { kind: "texture", category: "resident", owner: "LightShaftsPass", bytes, label: "LightShafts/output" },
          this.shaftsTex
        )
      );
    }
  }

  /**
   * Encodes 1/4-res occlusion extraction + radial blur when active.
   * Returns `outputView` if active and encoded, or `null` when disabled or facing away from the sun.
   */
  encode(command: GPUCommandContext, input: LightShaftsEncodeInput): GPUTextureView | null {
    if (this.destroyed || !input.settings.enabled || !this.pipelinesReady) {
      return null;
    }
    this.ensurePipelines();
    const occPipe = this.occlusionPipeline!.requirePrepared();
    const blurPipe = this.blurPipeline!.requirePrepared();
    const qWidth = Math.max(1, Math.ceil(input.internalWidth / 4));
    const qHeight = Math.max(1, Math.ceil(input.internalHeight / 4));
    this.ensureTextures(qWidth, qHeight);

    const sunDir = input.environment.sunDirectionWorld;
    // Smoothly fade to zero when sun is disabled, below horizon, or behind the camera.
    const sunElevFade = input.environment.solarEnabled ? smoothstep(-0.02, 0.12, sunDir[1]) : 0;
    const forwardDot =
      input.cameraForward[0] * sunDir[0] +
      input.cameraForward[1] * sunDir[1] +
      input.cameraForward[2] * sunDir[2];
    const alignFade = smoothstep(0.08, 0.65, forwardDot);
    const totalFade = sunElevFade * alignFade * alignFade;

    const farDist = Math.max(input.settings.maxDistance, 1000.0);
    const sx = input.cameraPosition[0] + sunDir[0] * farDist;
    const sy = input.cameraPosition[1] + sunDir[1] * farDist;
    const sz = input.cameraPosition[2] + sunDir[2] * farDist;
    const m = input.viewProjection;
    const cx = m[0]! * sx + m[4]! * sy + m[8]! * sz + m[12]!;
    const cy = m[1]! * sx + m[5]! * sy + m[9]! * sz + m[13]!;
    const cw = m[3]! * sx + m[7]! * sy + m[11]! * sz + m[15]!;

    if (totalFade <= 1e-4 || cw <= 1e-4) {
      if (!this.clearedWhenInactive) {
        const zeroUniform = new Float32Array(12);
        command.writeBuffer(this.uniformBuffer!, 0, zeroUniform.buffer, 0, zeroUniform.byteLength);
        const clearGroup = this.device.createBindGroup({
          layout: blurPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: this.uniformBuffer! } },
            { binding: 1, resource: this.occlusionView! },
            { binding: 2, resource: this.linearSampler! },
            { binding: 3, resource: this.shaftsView! },
          ],
        });
        const clearPass = beginNativeComputePass(command.gpu_encoder, 350, { label: "LightShafts/Clear" });
        clearPass.setPipeline(blurPipe);
        clearPass.setBindGroup(0, clearGroup);
        clearPass.dispatchWorkgroups(Math.ceil(qWidth / 8), Math.ceil(qHeight / 8), 1);
        clearPass.end();
        this.clearedWhenInactive = true;
      }
      return this.shaftsView;
    }
    this.clearedWhenInactive = false;

    const sunUvX = (cx / cw) * 0.5 + 0.5;
    const sunUvY = 0.5 - (cy / cw) * 0.5;

    const optical = resolveAtmosphereOpticalProfile(input.environment);
    const groundSun = physicalGroundSunIrradiance(input.environment.sunIrradiance, sunDir[1], optical);
    const tint = input.settings.tint;
    // Physically extinguish distant crepuscular shafts through thick height fog so 0.4 km pea-soup fog
    // blocks the solar shaft source instead of stamping a bright white sun orb over opaque fog.
    const sunFogTrans = computeSunFogTransmittance(
      input.cameraPosition[1],
      sunDir[1],
      input.fogSettings
    );

    const uniformData = new Float32Array(12);
    uniformData[0] = sunUvX;
    uniformData[1] = sunUvY;
    uniformData[2] = totalFade * sunFogTrans;
    uniformData[3] = input.settings.intensity;
    uniformData[4] = input.settings.decay;
    uniformData[5] = input.settings.density;
    uniformData[6] = input.settings.weight;
    uniformData[7] = input.frameIndex & 1023;
    uniformData[8] = groundSun[0] * tint[0] * 0.04;
    uniformData[9] = groundSun[1] * tint[1] * 0.04;
    uniformData[10] = groundSun[2] * tint[2] * 0.04;
    uniformData[11] = 1.0;

    command.writeBuffer(this.uniformBuffer!, 0, uniformData.buffer, 0, uniformData.byteLength);

    const occGroup = this.device.createBindGroup({
      layout: occPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer! } },
        { binding: 1, resource: input.sceneDepth },
        { binding: 2, resource: input.cloudLuminance ?? this.dummyWhiteView! },
        { binding: 3, resource: this.linearSampler! },
        { binding: 4, resource: this.occlusionView! },
      ],
    });
    const occPass = beginNativeComputePass(command.gpu_encoder, 351, { label: "LightShafts/Occlusion" });
    occPass.setPipeline(occPipe);
    occPass.setBindGroup(0, occGroup);
    occPass.dispatchWorkgroups(Math.ceil(qWidth / 8), Math.ceil(qHeight / 8), 1);
    occPass.end();

    const blurGroup = this.device.createBindGroup({
      layout: blurPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer! } },
        { binding: 1, resource: this.occlusionView! },
        { binding: 2, resource: this.linearSampler! },
        { binding: 3, resource: this.shaftsView! },
      ],
    });
    const blurPass = beginNativeComputePass(command.gpu_encoder, 352, { label: "LightShafts/RadialBlur" });
    blurPass.setPipeline(blurPipe);
    blurPass.setBindGroup(0, blurGroup);
    blurPass.dispatchWorkgroups(Math.ceil(qWidth / 8), Math.ceil(qHeight / 8), 1);
    blurPass.end();

    return this.shaftsView;
  }

  /** Releases 1/4-res textures immediately when light shafts are turned off (0 VRAM idle guarantee). */
  releaseTextures(): void {
    this.occlusionTex?.destroy();
    this.shaftsTex?.destroy();
    this.occlusionTex = null;
    this.occlusionView = null;
    this.shaftsTex = null;
    this.shaftsView = null;
    this.allocatedWidth = 0;
    this.allocatedHeight = 0;
    this.clearedWhenInactive = false;
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles = [];
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.releaseTextures();
    this.dummyWhiteTex?.destroy();
    this.dummyWhiteTex = null;
    this.dummyWhiteView = null;
    this.uniformBuffer?.destroy();
    this.uniformBuffer = null;
  }
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(edge1 - edge0, 1e-6)));
  return t * t * (3 - 2 * t);
}

function evalLayerIntegralCpu(
  y0: number,
  dy: number,
  tEnd: number,
  baseH: number,
  falloff: number
): number {
  if (tEnd <= 1e-4) {
    return 0;
  }
  if (falloff <= 1e-6) {
    return tEnd;
  }
  const h0 = y0 - baseH;
  const h1 = y0 + dy * tEnd - baseH;
  if (h0 <= 0 && h1 <= 0) {
    return tEnd;
  }
  let a = 0;
  let clampedPart = 0;
  if (h0 < 0 && h1 > 0) {
    const tCross = (baseH - y0) / Math.max(dy, 1e-6);
    clampedPart = Math.max(0, Math.min(tCross, tEnd));
    a = clampedPart;
  }
  const expLen = Math.max(0, tEnd - a);
  if (expLen <= 1e-4) {
    return clampedPart;
  }
  const ha = Math.max(y0 + dy * a - baseH, 0);
  const k = falloff * dy;
  const baseExp = Math.exp(-Math.min(falloff * ha, 80));
  let expPart = 0;
  if (Math.abs(k * expLen) < 1e-3) {
    const x = k * expLen;
    expPart = baseExp * expLen * (1 - 0.5 * x + (x * x) / 6);
  } else {
    const decay = Math.exp(-Math.max(-80, Math.min(80, k * expLen)));
    expPart = (baseExp * (1 - decay)) / k;
  }
  return clampedPart + Math.max(expPart, 0);
}

function computeSunFogTransmittance(
  cameraY: number,
  sunY: number,
  fog?: Readonly<HeightFogSettings>
): number {
  if (!fog || !fog.enabled) {
    return 1;
  }
  const sigmaT =
    ((fog.extinction?.[0] ?? 0) + (fog.extinction?.[1] ?? 0) + (fog.extinction?.[2] ?? 0)) / 3;
  if (sigmaT <= 1e-8) {
    return 1;
  }
  const dy = Math.max(sunY, 0.02);
  const maxDist = (fog.maxDistance ?? 0) > 0 ? Math.min(fog.maxDistance, 30000) : 30000;
  const p1 = evalLayerIntegralCpu(cameraY, dy, maxDist, fog.baseHeight, fog.heightFalloff);
  const secondDensity = fog.secondDensity ?? 0;
  const p2 =
    secondDensity > 1e-6
      ? secondDensity *
        evalLayerIntegralCpu(
          cameraY,
          dy,
          maxDist,
          fog.secondBaseHeight ?? 0,
          fog.secondHeightFalloff ?? 0.05
        )
      : 0;
  const rawTrans = Math.exp(-Math.min(sigmaT * (p1 + p2), 40));
  const maxOp = Math.max(0, Math.min(1, fog.maxOpacity ?? 1));
  return Math.max(0, Math.min(1, 1 - Math.min(1 - rawTrans, maxOp)));
}
