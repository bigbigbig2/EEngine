import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  BEND_SSS_MAX_DISPATCHES,
  BEND_SSS_UNIFORM_STRIDE,
  BEND_SSS_WAVE_SIZE,
  DEFAULT_BEND_SSS_PARAMETERS,
  bendSssComputeWgsl,
  buildBendSssDispatchList,
  projectLightForBendSss,
  type BendSssParameters
} from "../../shaders/foliage/bend_sss.js";

const SCOPE_BEND_SSS = 334;

export interface BendContactShadowSettings {
  /**
   * "auto" (default): activates automatically when procedural ground cover is
   * active with a directional sun, keeping non-vegetation scenes at 0 B / 0 ms.
   * `true`: always active when a directional sun is present.
   * `false`: always disabled.
   */
  enabled: "auto" | boolean;
  /** Assumed non-linear depth thickness ratio relative to far plane (default 0.005). */
  surfaceThickness: number;
  /** Depth discontinuity threshold for edge-aware filtering (default 0.02). */
  bilinearThreshold: number;
  /** Shadow contrast multiplier >= 1.0 (default 4.0). */
  shadowContrast: number;
  /** Skip edge pixels from casting shadows to suppress grazing-flat striations (default false). */
  ignoreEdgePixels: boolean;
  /** Enable wave early-out on sky pixels (default true). */
  useEarlyOut: boolean;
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
    debugMode: 0
  };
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

/**
 * Lazy GPU owner for Bend Studio Wavefront Screen-Space Contact Shadows (Scope 334).
 * Negotiates `r8unorm` storage output when `texture-formats-tier1` is present,
 * falling back cleanly to core WebGPU `r32float`.
 */
export class BendScreenSpaceShadowsPass {
  readonly outputFormat: "r8unorm" | "r32float";
  private layout?: GPUBindGroupLayout;
  private pipeline?: GPUComputePipeline;
  private uniformBuffer?: GPUBuffer;
  private uniformHandle?: ResourceHandle;
  private readonly uniformData = new ArrayBuffer(BEND_SSS_MAX_DISPATCHES * BEND_SSS_UNIFORM_STRIDE);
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

  private ensurePipeline(): void {
    if (this.pipeline) return;
    if (this.destroyed) {
      throw new Error("BendScreenSpaceShadowsPass is destroyed");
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
    const module = this.device.createShaderModule({
      label: `BendSSS/compute-${this.outputFormat}`,
      code: bendSssComputeWgsl(this.outputFormat)
    });
    this.pipeline = this.device.createComputePipeline({
      label: `BendSSS/pipeline-${this.outputFormat}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: { module, entryPoint: "main" }
    });
    const bufferBytes = BEND_SSS_MAX_DISPATCHES * BEND_SSS_UNIFORM_STRIDE;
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
    const list = buildBendSssDispatchList(
      lightProj,
      [inputs.width, inputs.height],
      [0, 0],
      [inputs.width, inputs.height],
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
      const base = (i * BEND_SSS_UNIFORM_STRIDE) >> 2;
      this.uniformF32[base + 0] = list.lightCoordinate[0];
      this.uniformF32[base + 1] = list.lightCoordinate[1];
      this.uniformF32[base + 2] = list.lightCoordinate[2];
      this.uniformF32[base + 3] = list.lightCoordinate[3];

      this.uniformI32[base + 4] = disp.waveOffset[0];
      this.uniformI32[base + 5] = disp.waveOffset[1];
      this.uniformI32[base + 6] = inputs.width;
      this.uniformI32[base + 7] = inputs.height;

      this.uniformF32[base + 8] = Math.max(p.surfaceThickness, 1e-5);
      this.uniformF32[base + 9] = Math.max(p.bilinearThreshold, 1e-5);
      this.uniformF32[base + 10] = Math.max(p.shadowContrast, 1.0);
      this.uniformF32[base + 11] = p.farDepthValue;

      this.uniformF32[base + 12] = p.nearDepthValue;
      this.uniformF32[base + 13] = p.depthBounds[0];
      this.uniformF32[base + 14] = p.depthBounds[1];
      this.uniformF32[base + 15] = 0;

      this.uniformU32[base + 16] = flagsMask;
      this.uniformU32[base + 17] = debugMode;
      this.uniformU32[base + 18] = 0;
      this.uniformU32[base + 19] = 0;
    }

    this.device.queue.writeBuffer(
      this.uniformBuffer!,
      0,
      this.uniformData,
      0,
      dispatchCount * BEND_SSS_UNIFORM_STRIDE
    );

    const bindGroup = this.device.createBindGroup({
      label: "BendSSS/bg",
      layout: this.layout!,
      entries: [
        {
          binding: 0,
          resource: { buffer: this.uniformBuffer!, offset: 0, size: 80 }
        },
        {
          binding: 1,
          resource: inputs.depthTexture.createView({ aspect: "depth-only" })
        },
        {
          binding: 2,
          resource: inputs.outputTexture.createView()
        }
      ]
    });

    const pass = beginNativeComputePass(encoder, SCOPE_BEND_SSS, {
      label: "Foliage/bend screen-space shadows"
    });
    pass.setPipeline(this.pipeline!);
    for (let i = 0; i < dispatchCount; i++) {
      const disp = list.dispatches[i]!;
      pass.setBindGroup(0, bindGroup, [i * BEND_SSS_UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(disp.waveCount[0], disp.waveCount[1], disp.waveCount[2]);
    }
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.uniformBuffer?.destroy();
    if (this.uniformHandle !== undefined) {
      this.accounting?.destroyed(this.uniformHandle);
      this.uniformHandle = undefined;
    }
    this.uniformBuffer = undefined;
    this.pipeline = undefined;
    this.layout = undefined;
  }
}
