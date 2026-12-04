import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  BEND_SSS_LOCAL_FADE_OUT_SAMPLES,
  BEND_SSS_LOCAL_SAMPLE_COUNT,
  BEND_SSS_MAX_DISPATCHES,
  BEND_SSS_UNIFORM_STRIDE,
  BEND_SSS_WAVE_SIZE,
  DEFAULT_BEND_SSS_PARAMETERS,
  bendSssComputeWgsl,
  bendSssHalfDepthDownsampleWgsl,
  buildBendSssDispatchList,
  projectLightForBendSss,
  type BendSssParameters
} from "../../shaders/foliage/bend_sss.js";

const SCOPE_BEND_SSS = 334;
export const BEND_SSS_MAX_LOCAL_LIGHTS = 4;
const UNIFORM_SLOTS_TOTAL = BEND_SSS_MAX_DISPATCHES * (1 + BEND_SSS_MAX_LOCAL_LIGHTS);

export interface BendContactShadowSettings {
  /**
   * "auto" (default): activates automatically when procedural ground cover is
   * active with a directional sun, keeping non-vegetation scenes at 0 B / 0 ms.
   * `true`: always active for Directional Sun and up to `maxLocalLights` Hero Local Lights.
   * `false`: always disabled (A5: 0 Pass / 0 B).
   */
  enabled: "auto" | boolean;
  /** Assumed non-linear depth thickness ratio relative to far plane (default 0.005). */
  surfaceThickness: number;
  /** Depth discontinuity threshold for edge-aware filtering (default 0.06). */
  bilinearThreshold: number;
  /** Shadow contrast multiplier >= 1.0 (default 4.0). */
  shadowContrast: number;
  /** Skip edge pixels from casting shadows to suppress grazing-flat striations (default false). */
  ignoreEdgePixels: boolean;
  /** Enable wave early-out on sky pixels (default true). */
  useEarlyOut: boolean;
  /** Maximum number of foreground Hero Local Lights receiving BendSSS contact shadows (0..4, default 4). */
  maxLocalLights: number;
  /** Maximum distance (m) for local-light contact shadows before smoothly fading out to Local VSM (default 18 m). */
  localMaxDistance: number;
  /** Optional debug visualization: 0=off, 1=edgeMask, 2=threadIndex, 3=waveIndex. */
  debugMode: 0 | 1 | 2 | 3;
}

export function createDefaultBendContactShadowSettings(): BendContactShadowSettings {
  return {
    enabled: "auto",
    surfaceThickness: DEFAULT_BEND_SSS_PARAMETERS.surfaceThickness,
    bilinearThreshold: DEFAULT_BEND_SSS_PARAMETERS.bilinearThreshold,
    shadowContrast: DEFAULT_BEND_SSS_PARAMETERS.shadowContrast,
    ignoreEdgePixels: DEFAULT_BEND_SSS_PARAMETERS.ignoreEdgePixels,
    useEarlyOut: DEFAULT_BEND_SSS_PARAMETERS.useEarlyOut,
    maxLocalLights: BEND_SSS_MAX_LOCAL_LIGHTS,
    localMaxDistance: 18,
    debugMode: 0
  };
}

export interface HeroContactShadowLightCandidate {
  /** Packed NativeSurface local light tuple `(isSpot << 24) | slot`. */
  readonly tuple: number;
  readonly position: readonly [number, number, number];
  readonly intensity: number;
  readonly distance: number;
  readonly castsShadow: boolean;
}

export interface SelectedHeroContactLight {
  readonly channel: number;
  readonly tuple: number;
  readonly position: readonly [number, number, number];
  readonly maxDistance: number;
}

/**
 * Pure-CPU deterministic selection of up to `maxCount <= 4` foreground Hero Local Lights
 * ranked by `score = (intensity * shadowBoost) / max(distToCamera^2, 0.25)`.
 */
export function selectHeroContactShadowLights(
  candidates: readonly HeroContactShadowLightCandidate[],
  cameraPosition: readonly [number, number, number],
  maxCount: number,
  localMaxDistance: number
): readonly SelectedHeroContactLight[] {
  const limit = Math.max(0, Math.min(BEND_SSS_MAX_LOCAL_LIGHTS, Math.floor(maxCount)));
  if (limit === 0 || candidates.length === 0) {
    return [];
  }
  const scored: Array<{ candidate: HeroContactShadowLightCandidate; score: number; effectiveDist: number }> = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    if (!(c.intensity > 0)) {
      continue;
    }
    const dx = c.position[0] - cameraPosition[0];
    const dy = c.position[1] - cameraPosition[1];
    const dz = c.position[2] - cameraPosition[2];
    const distSq = dx * dx + dy * dy + dz * dz;
    const dist = Math.sqrt(distSq);
    const range = c.distance > 0 ? c.distance : localMaxDistance;
    if (dist > range + localMaxDistance) {
      continue;
    }
    const shadowBoost = c.castsShadow ? 2.0 : 1.0;
    const score = (c.intensity * shadowBoost) / Math.max(distSq, 0.25);
    scored.push({
      candidate: c,
      score,
      effectiveDist: Math.min(range, localMaxDistance)
    });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.candidate.tuple - b.candidate.tuple;
  });
  const count = Math.min(limit, scored.length);
  const selected: SelectedHeroContactLight[] = [];
  for (let channel = 0; channel < count; channel++) {
    const item = scored[channel]!;
    selected.push({
      channel,
      tuple: item.candidate.tuple,
      position: item.candidate.position,
      maxDistance: Math.max(1.0, item.effectiveDist)
    });
  }
  return selected;
}

export interface BendSssEncodeInputs {
  readonly width: number;
  readonly height: number;
  readonly viewProjection: ArrayLike<number>;
  /** Unit direction TOWARD the directional sun in world space. */
  readonly sunDirectionToLight: readonly [number, number, number];
  readonly depthTexture: GPUTexture;
  readonly outputTexture: GPUTexture;
  readonly settings?: Partial<BendSssParameters>;
}

export interface BendSssLocalEncodeInputs {
  readonly width: number;
  readonly height: number;
  readonly viewProjection: ArrayLike<number>;
  readonly cameraNear: number;
  readonly lights: readonly SelectedHeroContactLight[];
  readonly depthTexture: GPUTexture;
  /** 2D array texture with `arrayLayerCount >= lights.length` and format matching `outputFormat`. */
  readonly outputArrayTexture: GPUTexture;
  readonly settings?: Partial<BendSssParameters>;
}

/**
 * Lazy GPU owner for Bend Studio Wavefront Screen-Space Contact Shadows (Scope 334).
 * Serves both Directional Sun (`r8unorm` / `r32float` 2D mask) and up to 4 Hero Local Lights
 * (`r8unorm` / `r32float` 2D-array layers) with zero extra pack passes and A5 0 B idle release.
 */
export class BendScreenSpaceShadowsPass {
  readonly outputFormat: "r8unorm" | "r32float";
  private layout?: GPUBindGroupLayout;
  private localLayout?: GPUBindGroupLayout;
  private downsampleLayout?: GPUBindGroupLayout;
  private pipeline?: GPUComputePipeline;
  private localPipeline?: GPUComputePipeline;
  private downsamplePipeline?: GPUComputePipeline;
  private preparePending: Promise<void> | null = null;
  private uniformBuffer?: GPUBuffer;
  private uniformHandle?: ResourceHandle;
  private halfDepthTexture?: GPUTexture;
  private halfDepthHandle?: ResourceHandle;
  private halfDepthWidth = 0;
  private halfDepthHeight = 0;
  private readonly uniformData = new ArrayBuffer(UNIFORM_SLOTS_TOTAL * BEND_SSS_UNIFORM_STRIDE);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly uniformI32 = new Int32Array(this.uniformData);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.outputFormat = device.features.has("texture-formats-tier1") ? "r8unorm" : "r32float";
  }

  private ensureLayoutsAndBuffers(): void {
    if (this.destroyed) {
      throw new Error("BendScreenSpaceShadowsPass is destroyed");
    }
    if (this.layout !== undefined) {
      return;
    }
    this.layout = this.device.createBindGroupLayout({
      label: "BendSSS/layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 80 }
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "depth" }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: this.outputFormat, access: "write-only" }
        }
      ]
    });
    this.localLayout = this.device.createBindGroupLayout({
      label: "BendSSS/local-layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 80 }
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "unfilterable-float" }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: this.outputFormat, access: "write-only" }
        }
      ]
    });
    this.downsampleLayout = this.device.createBindGroupLayout({
      label: "BendSSS/half-depth-layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "depth" }
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "r32float", access: "write-only" }
        }
      ]
    });
    const bufferBytes = UNIFORM_SLOTS_TOTAL * BEND_SSS_UNIFORM_STRIDE;
    this.uniformBuffer = this.device.createBuffer({
      label: "BendSSS/dispatchUniforms",
      size: bufferBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.uniformHandle = this.accounting?.created(
      {
        owner: "BendScreenSpaceShadowsPass",
        label: "BendSSS/dispatchUniforms",
        kind: "buffer",
        category: "resident",
        bytes: bufferBytes
      },
      this.uniformBuffer
    );
  }

  preparePipelines(priority = PipelineCompilationPriority.Normal): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    if (this.pipeline && this.localPipeline && this.downsamplePipeline) {
      return Promise.resolve();
    }
    if (this.preparePending !== null) {
      return this.preparePending;
    }
    this.ensureLayoutsAndBuffers();
    const compileQueue = PipelineCompilationQueue.forDevice(this.device);
    const module = this.device.createShaderModule({
      label: `BendSSS/compute-${this.outputFormat}`,
      code: bendSssComputeWgsl(this.outputFormat)
    });
    const localModule = this.device.createShaderModule({
      label: `BendSSS/local-compute-${this.outputFormat}`,
      code: bendSssComputeWgsl(
        this.outputFormat,
        BEND_SSS_LOCAL_SAMPLE_COUNT,
        BEND_SSS_LOCAL_FADE_OUT_SAMPLES,
        "r32float"
      )
    });
    const downsampleModule = this.device.createShaderModule({
      label: "BendSSS/half-depth-downsample",
      code: bendSssHalfDepthDownsampleWgsl()
    });
    const job = Promise.all([
      compileQueue.run(
        () =>
          this.device.createComputePipelineAsync({
            label: `BendSSS/pipeline-${this.outputFormat}`,
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layout!] }),
            compute: { module, entryPoint: "main" }
          }),
        `BendSSS/pipeline-${this.outputFormat}`,
        priority
      ),
      compileQueue.run(
        () =>
          this.device.createComputePipelineAsync({
            label: `BendSSS/local-pipeline-${this.outputFormat}`,
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.localLayout!] }),
            compute: { module: localModule, entryPoint: "main" }
          }),
        `BendSSS/local-pipeline-${this.outputFormat}`,
        priority
      ),
      compileQueue.run(
        () =>
          this.device.createComputePipelineAsync({
            label: "BendSSS/half-depth-pipeline",
            layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.downsampleLayout!] }),
            compute: { module: downsampleModule, entryPoint: "main" }
          }),
        "BendSSS/half-depth-pipeline",
        priority
      )
    ]).then(([pipeline, localPipeline, downsamplePipeline]) => {
      if (this.destroyed) return;
      this.pipeline ??= pipeline;
      this.localPipeline ??= localPipeline;
      this.downsamplePipeline ??= downsamplePipeline;
    });
    this.preparePending = job;
    void job.catch(() => {
      if (this.preparePending === job) {
        this.preparePending = null;
      }
    });
    return job;
  }

  private ensurePipeline(): void {
    if (this.pipeline && this.localPipeline && this.downsamplePipeline) {
      return;
    }
    this.ensureLayoutsAndBuffers();
    if (!this.pipeline) {
      const module = this.device.createShaderModule({
        label: `BendSSS/compute-${this.outputFormat}`,
        code: bendSssComputeWgsl(this.outputFormat)
      });
      this.pipeline = this.device.createComputePipeline({
        label: `BendSSS/pipeline-${this.outputFormat}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layout!] }),
        compute: { module, entryPoint: "main" }
      });
    }
    if (!this.localPipeline) {
      const localModule = this.device.createShaderModule({
        label: `BendSSS/local-compute-${this.outputFormat}`,
        code: bendSssComputeWgsl(
          this.outputFormat,
          BEND_SSS_LOCAL_SAMPLE_COUNT,
          BEND_SSS_LOCAL_FADE_OUT_SAMPLES,
          "r32float"
        )
      });
      this.localPipeline = this.device.createComputePipeline({
        label: `BendSSS/local-pipeline-${this.outputFormat}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.localLayout!] }),
        compute: { module: localModule, entryPoint: "main" }
      });
    }
    if (!this.downsamplePipeline) {
      const downsampleModule = this.device.createShaderModule({
        label: "BendSSS/half-depth-downsample",
        code: bendSssHalfDepthDownsampleWgsl()
      });
      this.downsamplePipeline = this.device.createComputePipeline({
        label: "BendSSS/half-depth-pipeline",
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.downsampleLayout!] }),
        compute: { module: downsampleModule, entryPoint: "main" }
      });
    }
  }

  private ensureHalfDepthTexture(width: number, height: number): GPUTexture {
    if (this.halfDepthTexture && this.halfDepthWidth === width && this.halfDepthHeight === height) {
      return this.halfDepthTexture;
    }
    this.releaseLocalResources();
    const tex = this.device.createTexture({
      label: "BendSSS/halfDepth",
      size: [width, height, 1],
      format: "r32float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    this.halfDepthTexture = tex;
    this.halfDepthWidth = width;
    this.halfDepthHeight = height;
    this.halfDepthHandle = this.accounting?.created(
      {
        owner: "BendScreenSpaceShadowsPass",
        label: "BendSSS/halfDepth",
        kind: "texture",
        category: "transient",
        bytes: width * height * 4
      },
      tex
    );
    return tex;
  }

  releaseLocalResources(): void {
    this.halfDepthTexture?.destroy();
    this.halfDepthTexture = undefined;
    this.halfDepthWidth = 0;
    this.halfDepthHeight = 0;
    if (this.halfDepthHandle !== undefined) {
      this.accounting?.destroyed(this.halfDepthHandle);
      this.halfDepthHandle = undefined;
    }
  }

  private encodeSingleLight(
    encoder: GPUCommandEncoder,
    label: string,
    slotBase: number,
    width: number,
    height: number,
    lightProjection: readonly [number, number, number, number],
    depthView: GPUTextureView,
    outputView: GPUTextureView,
    p: BendSssParameters
  ): void {
    const list = buildBendSssDispatchList(
      lightProjection,
      [width, height],
      [0, 0],
      [width, height],
      false,
      BEND_SSS_WAVE_SIZE
    );
    const dispatchCount = Math.min(list.dispatches.length, BEND_SSS_MAX_DISPATCHES);
    if (dispatchCount === 0) {
      return;
    }

    const flagsMask =
      (p.ignoreEdgePixels ? 1 : 0) |
      (p.usePrecisionOffset ? 2 : 0) |
      (p.bilinearSamplingOffsetMode ? 4 : 0) |
      (p.useEarlyOut ? 8 : 0);
    const debugMode = p.debugMode ?? 0;

    for (let i = 0; i < dispatchCount; i++) {
      const disp = list.dispatches[i]!;
      const slot = slotBase + i;
      const base = (slot * BEND_SSS_UNIFORM_STRIDE) >> 2;
      this.uniformF32[base + 0] = list.lightCoordinate[0];
      this.uniformF32[base + 1] = list.lightCoordinate[1];
      this.uniformF32[base + 2] = list.lightCoordinate[2];
      this.uniformF32[base + 3] = list.lightCoordinate[3];

      this.uniformI32[base + 4] = disp.waveOffset[0];
      this.uniformI32[base + 5] = disp.waveOffset[1];
      this.uniformI32[base + 6] = width;
      this.uniformI32[base + 7] = height;

      this.uniformF32[base + 8] = Math.max(p.surfaceThickness, 1e-5);
      this.uniformF32[base + 9] = Math.max(p.bilinearThreshold, 1e-5);
      this.uniformF32[base + 10] = Math.max(p.shadowContrast, 1.0);
      this.uniformF32[base + 11] = p.farDepthValue;

      this.uniformF32[base + 12] = p.nearDepthValue;
      this.uniformF32[base + 13] = p.depthBounds[0];
      this.uniformF32[base + 14] = p.depthBounds[1];
      this.uniformF32[base + 15] = Math.max(0, p.fadeBandDepth ?? 0);

      this.uniformU32[base + 16] = flagsMask;
      this.uniformU32[base + 17] = debugMode;
      this.uniformU32[base + 18] = 0;
      this.uniformU32[base + 19] = 0;
    }

    const byteOffset = slotBase * BEND_SSS_UNIFORM_STRIDE;
    const byteLength = dispatchCount * BEND_SSS_UNIFORM_STRIDE;
    this.device.queue.writeBuffer(this.uniformBuffer!, byteOffset, this.uniformData, byteOffset, byteLength);

    const bindGroup = this.device.createBindGroup({
      label: `${label}/bg`,
      layout: this.layout!,
      entries: [
        {
          binding: 0,
          resource: { buffer: this.uniformBuffer!, offset: 0, size: 80 }
        },
        { binding: 1, resource: depthView },
        { binding: 2, resource: outputView }
      ]
    });

    const pass = beginNativeComputePass(encoder, SCOPE_BEND_SSS, { label });
    pass.setPipeline(this.pipeline!);
    for (let i = 0; i < dispatchCount; i++) {
      const disp = list.dispatches[i]!;
      pass.setBindGroup(0, bindGroup, [(slotBase + i) * BEND_SSS_UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(disp.waveCount[0], disp.waveCount[1], disp.waveCount[2]);
    }
    pass.end();
  }

  encode(encoder: GPUCommandEncoder, inputs: BendSssEncodeInputs): void {
    if (this.destroyed) {
      throw new Error("BendScreenSpaceShadowsPass is destroyed");
    }
    if (inputs.outputTexture.format !== this.outputFormat) {
      throw new RangeError(
        `BendScreenSpaceShadowsPass expects output format ${this.outputFormat}, got ${inputs.outputTexture.format}`
      );
    }
    this.ensurePipeline();
    const p: BendSssParameters = {
      ...DEFAULT_BEND_SSS_PARAMETERS,
      ...inputs.settings
    };
    const lightProj = projectLightForBendSss(inputs.viewProjection, inputs.sunDirectionToLight, 0);
    this.encodeSingleLight(
      encoder,
      "Lighting/bend contact shadows (sun)",
      0,
      inputs.width,
      inputs.height,
      lightProj,
      inputs.depthTexture.createView({ aspect: "depth-only" }),
      inputs.outputTexture.createView(),
      p
    );
  }

  encodeLocalLights(encoder: GPUCommandEncoder, inputs: BendSssLocalEncodeInputs): void {
    if (this.destroyed) {
      throw new Error("BendScreenSpaceShadowsPass is destroyed");
    }
    if (inputs.lights.length === 0) {
      return;
    }
    if (inputs.outputArrayTexture.format !== this.outputFormat) {
      throw new RangeError(
        `BendScreenSpaceShadowsPass expects local output format ${this.outputFormat}, got ${inputs.outputArrayTexture.format}`
      );
    }
    this.ensurePipeline();
    const depthView = inputs.depthTexture.createView({ aspect: "depth-only" });
    const count = Math.min(inputs.lights.length, BEND_SSS_MAX_LOCAL_LIGHTS);
    const near = Math.max(inputs.cameraNear, 0.005);
    const outW = inputs.outputArrayTexture.width;
    const outH = inputs.outputArrayTexture.height;
    const halfDepthTex = this.ensureHalfDepthTexture(outW, outH);
    const halfDepthView = halfDepthTex.createView();

    const prepared: Array<{
      slotBase: number;
      bindGroup: GPUBindGroup;
      dispatches: ReturnType<typeof buildBendSssDispatchList>["dispatches"];
      dispatchCount: number;
    }> = [];
    let minByte = Number.POSITIVE_INFINITY;
    let maxByte = 0;

    for (let k = 0; k < count; k++) {
      const light = inputs.lights[k]!;
      const minReverseZ = Math.min(0.5, Math.max(0.001, near / Math.max(light.maxDistance, near * 2)));
      const fadeBand = Math.min(0.25, minReverseZ * 2.0);
      const p: BendSssParameters = {
        ...DEFAULT_BEND_SSS_PARAMETERS,
        ...inputs.settings,
        depthBounds: [minReverseZ, 1.0],
        fadeBandDepth: fadeBand
      };
      const lightProj = projectLightForBendSss(inputs.viewProjection, light.position, 1);
      const list = buildBendSssDispatchList(
        lightProj,
        [outW, outH],
        [0, 0],
        [outW, outH],
        false,
        BEND_SSS_WAVE_SIZE
      );
      const dispatchCount = Math.min(list.dispatches.length, BEND_SSS_MAX_DISPATCHES);
      if (dispatchCount === 0) {
        continue;
      }
      const slotBase = (k + 1) * BEND_SSS_MAX_DISPATCHES;
      const flagsMask =
        (p.ignoreEdgePixels ? 1 : 0) |
        (p.usePrecisionOffset ? 2 : 0) |
        (p.bilinearSamplingOffsetMode ? 4 : 0) |
        (p.useEarlyOut ? 8 : 0);
      const debugMode = p.debugMode ?? 0;

      for (let i = 0; i < dispatchCount; i++) {
        const disp = list.dispatches[i]!;
        const slot = slotBase + i;
        const base = (slot * BEND_SSS_UNIFORM_STRIDE) >> 2;
        this.uniformF32[base + 0] = list.lightCoordinate[0];
        this.uniformF32[base + 1] = list.lightCoordinate[1];
        this.uniformF32[base + 2] = list.lightCoordinate[2];
        this.uniformF32[base + 3] = list.lightCoordinate[3];
        this.uniformI32[base + 4] = disp.waveOffset[0];
        this.uniformI32[base + 5] = disp.waveOffset[1];
        this.uniformI32[base + 6] = outW;
        this.uniformI32[base + 7] = outH;
        this.uniformF32[base + 8] = Math.max(p.surfaceThickness, 1e-5);
        this.uniformF32[base + 9] = Math.max(p.bilinearThreshold, 1e-5);
        this.uniformF32[base + 10] = Math.max(p.shadowContrast, 1.0);
        this.uniformF32[base + 11] = p.farDepthValue;
        this.uniformF32[base + 12] = p.nearDepthValue;
        this.uniformF32[base + 13] = p.depthBounds[0];
        this.uniformF32[base + 14] = p.depthBounds[1];
        this.uniformF32[base + 15] = Math.max(0, p.fadeBandDepth ?? 0);
        this.uniformU32[base + 16] = flagsMask;
        this.uniformU32[base + 17] = debugMode;
        this.uniformU32[base + 18] = 0;
        this.uniformU32[base + 19] = 0;
      }

      const startByte = slotBase * BEND_SSS_UNIFORM_STRIDE;
      const endByte = (slotBase + dispatchCount) * BEND_SSS_UNIFORM_STRIDE;
      minByte = Math.min(minByte, startByte);
      maxByte = Math.max(maxByte, endByte);

      const layerView = inputs.outputArrayTexture.createView({
        dimension: "2d",
        baseArrayLayer: k,
        arrayLayerCount: 1
      });
      const bindGroup = this.device.createBindGroup({
        label: `BendSSS/local-${k}/bg`,
        layout: this.localLayout!,
        entries: [
          {
            binding: 0,
            resource: { buffer: this.uniformBuffer!, offset: 0, size: 80 }
          },
          { binding: 1, resource: halfDepthView },
          { binding: 2, resource: layerView }
        ]
      });
      prepared.push({ slotBase, bindGroup, dispatches: list.dispatches, dispatchCount });
    }

    if (prepared.length === 0) {
      return;
    }
    this.device.queue.writeBuffer(
      this.uniformBuffer!,
      minByte,
      this.uniformData,
      minByte,
      maxByte - minByte
    );

    const dsBg = this.device.createBindGroup({
      label: "BendSSS/half-depth/bg",
      layout: this.downsampleLayout!,
      entries: [
        { binding: 0, resource: depthView },
        { binding: 1, resource: halfDepthView }
      ]
    });
    const dsPass = beginNativeComputePass(encoder, SCOPE_BEND_SSS, {
      label: "Lighting/bend local half-depth"
    });
    dsPass.setPipeline(this.downsamplePipeline!);
    dsPass.setBindGroup(0, dsBg);
    dsPass.dispatchWorkgroups(Math.ceil(outW / 8), Math.ceil(outH / 8), 1);
    dsPass.end();

    // Single fused compute pass across all active Hero Local Lights reading L2-resident halfDepth.
    const pass = beginNativeComputePass(encoder, SCOPE_BEND_SSS, {
      label: "Lighting/bend local contact shadows"
    });
    pass.setPipeline(this.localPipeline!);
    for (let pIdx = 0; pIdx < prepared.length; pIdx++) {
      const item = prepared[pIdx]!;
      for (let i = 0; i < item.dispatchCount; i++) {
        const disp = item.dispatches[i]!;
        pass.setBindGroup(0, item.bindGroup, [(item.slotBase + i) * BEND_SSS_UNIFORM_STRIDE]);
        pass.dispatchWorkgroups(disp.waveCount[0], disp.waveCount[1], disp.waveCount[2]);
      }
    }
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.releaseLocalResources();
    this.uniformBuffer?.destroy();
    if (this.uniformHandle !== undefined) {
      this.accounting?.destroyed(this.uniformHandle);
      this.uniformHandle = undefined;
    }
    this.uniformBuffer = undefined;
    this.pipeline = undefined;
    this.localPipeline = undefined;
    this.downsamplePipeline = undefined;
    this.layout = undefined;
    this.localLayout = undefined;
    this.downsampleLayout = undefined;
  }
}
