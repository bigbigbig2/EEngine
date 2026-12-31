import { beginNativeComputePass, beginNativeRenderPass } from "../devtools/NativeScopes.js";
import {
  imageTarget,
  checkedImageInteger,
  type ImageTexturePlane,
  type ImageTextureSemantic
} from "../assets/ImageTextureProduct.js";
import {
  assertImageTextureLease,
  type ImageTextureLease
} from "../assets/codec/ImageTexturePreparation.js";
import type { CommandSubmissionObserver } from "../framegraph/GPUCommandContext.js";
import {
  BETSY_BC4_WGSL,
  BETSY_BC5_WGSL,
  DIRECTXTEX_BC7_WGSL,
  GPU_IMAGE_MIPS_FRAGMENT_WGSL,
  GPU_IMAGE_MIPS_WGSL,
  GPU_IMAGE_RESTORE_WGSL,
  MICRO_NTC_MLP_BYTES,
  MICRO_NTC_PARAMS_BYTES,
  OPRC_PROCEDURAL_CALL_UNIFORM_BYTES,
  OPRC_PROCEDURAL_CALL_UNIFORM_STRIDE,
  OPRC_PROCEDURAL_MAX_BATCH_TILES,
  OPRC_PROCEDURAL_RING_INPUT_BYTES,
  OPRC_PROCEDURAL_RING_MAX_CALLS,
  OPRC_PROCEDURAL_RING_OUTPUT_BYTES,
  OPRC_PROCEDURAL_RING_PARAMS_BYTES,
  fusedMicroNtcGuidedBcWgsl,
  microNtcExecutionPlan,
  fusedOprcProceduralBcWgsl
} from "../shaders/gpu_bc_encoder/index.js";
import type { MicroNtcTilePayload } from "../assets/codec/MicroNtcGuidedBc.js";
import type { OprcProceduralTilePayload } from "../assets/oprc/OprcProceduralBc.js";

import { PreparedComputePipeline, PreparedRenderPipeline } from "./PreparedPipeline.js";
import { PORTABLE_BC_DECODE_WGSL } from "../shaders/gpu_bc_encoder/portable_bc_decode.js";

export type ImageEncoderVariant = "bc7-rgb" | "bc7-rgba" | "bc5-rg" | "bc4-r";
export type ImageBc7Quality = "full" | "fast";

/** Built-in MIT GPU BC encoder identity (Microsoft DirectXTex BC7 + Godot Betsy BC4/BC5). */
export interface ImageKernelSource {
  readonly revision: "mit-directxtex-betsy-v1";
  readonly scope: "builtin-mit";
}

export const BUILTIN_MIT_IMAGE_KERNELS: ImageKernelSource = Object.freeze({
  revision: "mit-directxtex-betsy-v1",
  scope: "builtin-mit"
});

export interface ImageRecordCommand {
  readonly gpu_encoder: GPUCommandEncoder;
  observeSubmission(observer: CommandSubmissionObserver): void;
}

export interface ImageEncodeDestination {
  readonly texture: GPUTexture;
  readonly mip: number;
  readonly layer: number;
  readonly x: number;
  readonly y: number;
}

export interface ImageEncodeRegion {
  readonly srcX: number;
  readonly srcY: number;
  readonly width: number;
  readonly height: number;
  readonly destination: ImageEncodeDestination;
}

export interface MicroNtcTileEncodeRequest {
  readonly payload: MicroNtcTilePayload;
  /** Physical atlas destination for Plane 0 (BC7 sRGB BaseColor). */
  readonly destPlane0: ImageEncodeDestination;
  /** Physical atlas destination for Plane 1 (BC5 Linear Normal XY). */
  readonly destPlane1: ImageEncodeDestination;
  /** Physical atlas destination for Plane 2 (BC7 Linear ORM). */
  readonly destPlane2: ImageEncodeDestination;
}

export interface OprcProceduralTileEncodeRequest {
  readonly payload: OprcProceduralTilePayload;
  readonly destPlane0: ImageEncodeDestination;
  readonly destPlane1: ImageEncodeDestination;
  readonly destPlane2: ImageEncodeDestination;
}

interface OprcProceduralRingSlot {
  readonly bindGroup: GPUBindGroup;
  readonly paramsBuffer: GPUBuffer;
  readonly inputBuffer: GPUBuffer;
  readonly outputBuffer: GPUBuffer;
  activeCommand: ImageRecordCommand | null;
  callCursor: number;
  inWordCursor: number;
  outVec4Cursor: number;
  destroyed: boolean;
}

interface OprcProceduralRingState {
  readonly pipeline: PreparedComputePipeline;
  readonly layout: GPUBindGroupLayout;
  readonly slots: readonly [OprcProceduralRingSlot, OprcProceduralRingSlot];
  readonly callParamsScratch: Uint32Array;
  readonly callParamsI32: Int32Array;
  readonly callParamsF32: Float32Array;
  readonly inputScratch: Uint32Array;
  prepared: boolean;
}

/** Card G.6b: Bounded <= 2 MiB reusable ring buffer for single-kernel FusedMicroNtcGuidedBc7Bc5CS. */
export const MICRO_NTC_RING_PARAMS_SLOTS = 16;
export const MICRO_NTC_RING_PARAMS_STRIDE = 256;
export const MICRO_NTC_RING_MLP_STRIDE = 3840; // 256-aligned >= 3,728 B
export const MICRO_NTC_RING_INPUT_BYTES = 1024 * 1024; // 1.00 MiB
export const MICRO_NTC_RING_OUTPUT_BYTES = 960 * 1024; // 960 KiB
export const MICRO_NTC_RING_TOTAL_BYTES =
  MICRO_NTC_RING_PARAMS_SLOTS * MICRO_NTC_RING_PARAMS_STRIDE +
  MICRO_NTC_RING_PARAMS_SLOTS * MICRO_NTC_RING_MLP_STRIDE +
  MICRO_NTC_RING_INPUT_BYTES +
  MICRO_NTC_RING_OUTPUT_BYTES; // 2,048 KiB = 2.00 MiB exact <= 2 MiB cap

interface MicroNtcRingState {
  readonly pipeline: PreparedComputePipeline;
  readonly pipelineMode56: PreparedComputePipeline | null;
  readonly pipelineMode6: PreparedComputePipeline | null;
  readonly layout: GPUBindGroupLayout;
  readonly bindGroup: GPUBindGroup;
  readonly paramsBuffer: GPUBuffer;
  readonly mlpBuffer: GPUBuffer;
  readonly inputBuffer: GPUBuffer;
  readonly outputBuffer: GPUBuffer;
  readonly paramsScratch: Uint32Array;
  readonly mlpScratch: Uint32Array;
  readonly inputScratch: Uint32Array;
  readonly useF16: boolean;
  readonly useSubgroups: boolean;
  readonly blocksPerWorkgroup: number;
  prepared: boolean;
  busy: boolean;
}

interface Level {
  readonly srcX: number;
  readonly srcY: number;
  readonly width: number;
  readonly height: number;
  readonly blocksX: number;
  readonly blocksY: number;
  readonly offset: number;
  readonly bytesPerRow: number;
  readonly bytes: number;
}

interface InputSlot {
  readonly key: string;
  readonly textures: GPUTexture[];
  readonly upload: GPUTexture;
  readonly blocks: GPUBuffer;
  readonly bc7ScratchA: GPUBuffer | null;
  readonly bc7ScratchB: GPUBuffer | null;
  readonly params: GPUBuffer;
  readonly rgbaBytes: number;
  readonly blockBytes: number;
  readonly levels: readonly Level[];
  busy: boolean;
}

export interface ImageTextureTranscoderOptions {
  readonly precision?: "f16" | "f32";
  readonly maxRgbaBytes?: number;
  readonly maxScratchBytes?: number;
  readonly mipProfile?: "compute" | "fragment";
  readonly bc7Quality?: ImageBc7Quality;
}

export function imageGpuFormat(semantic: ImageTextureSemantic, compressed = true): GPUTextureFormat {
  switch (semantic) {
    case "color-rgb":
    case "color-rgba":
      return compressed ? "bc7-rgba-unorm-srgb" : "rgba8unorm-srgb";
    case "data-rgb":
    case "data-rgba":
    case "moment-xyz":
      return compressed ? "bc7-rgba-unorm" : "rgba8unorm";
    case "data-rg":
    case "normal-xy":
      return compressed ? "bc5-rg-unorm" : "rg16unorm";
    case "scalar-r":
      return compressed ? "bc4-r-unorm" : "r16unorm";
    case "exact-r":
      return "r8unorm";
    case "exact-rgba":
      return "rgba8unorm";
  }
}

/**
 * Built-in MIT WebGPU BC7/BC5/BC4 runtime transcoder (Microsoft DirectXTex BC7 + Godot Betsy BC4/BC5).
 * No fetch, final texture allocation, finish, or submit rights.
 * Slots remain exclusive through submission fence, including abort/device loss.
 */
export class ImageTextureTranscoder {
  readonly #device: GPUDevice;
  readonly #bc7BindGroupLayout: GPUBindGroupLayout;
  readonly #bc7Try456: PreparedComputePipeline;
  readonly #bc7Try137: PreparedComputePipeline;
  readonly #bc7Try02: PreparedComputePipeline;
  readonly #bc7Encode: PreparedComputePipeline;
  readonly #bc5Encode: PreparedComputePipeline;
  readonly #bc4Encode: PreparedComputePipeline;
  readonly #mipCompute: PreparedComputePipeline;
  readonly #restore: PreparedComputePipeline;
  readonly #unpackPipelines = new Map<GPUTextureFormat, PreparedRenderPipeline>();
  readonly #sampler: GPUSampler;
  readonly #fragmentMips: Readonly<Record<"rgba8unorm" | "rgba8unorm-srgb", PreparedRenderPipeline>>;
  readonly #mipProfile: "compute" | "fragment";
  readonly #bc7Quality: ImageBc7Quality;
  readonly #slots: InputSlot[] = [];
  readonly #exactRetire = new Set<() => void>();
  readonly #rgbaLimit: number;
  readonly #blockLimit: number;
  readonly precision: "f16" | "f32";
  readonly sourceScope: ImageKernelSource["scope"] = "builtin-mit";
  #disposed = false;
  #rgbaBytes = 0;
  #blockBytes = 0;
  #records = 0;
  #mipDispatches = 0;
  #encodeDispatches = 0;
  #needsDrain = 0;
  #microNtcRing: MicroNtcRingState | null = null;
  #oprcRing: OprcProceduralRingState | null = null;
  #oprcDispatches = 0;
  #microNtcDispatches = 0;

  private constructor(
    device: GPUDevice,
    bc7BindGroupLayout: GPUBindGroupLayout,
    bc7Try456: PreparedComputePipeline,
    bc7Try137: PreparedComputePipeline,
    bc7Try02: PreparedComputePipeline,
    bc7Encode: PreparedComputePipeline,
    bc5Encode: PreparedComputePipeline,
    bc4Encode: PreparedComputePipeline,
    mipCompute: PreparedComputePipeline,
    restore: PreparedComputePipeline,
    precision: "f16" | "f32",
    rgbaLimit: number,
    blockLimit: number,
    fragmentMips: Record<"rgba8unorm" | "rgba8unorm-srgb", PreparedRenderPipeline>,
    mipProfile: "compute" | "fragment",
    bc7Quality: ImageBc7Quality
  ) {
    this.#device = device;
    this.#bc7BindGroupLayout = bc7BindGroupLayout;
    this.#bc7Try456 = bc7Try456;
    this.#bc7Try137 = bc7Try137;
    this.#bc7Try02 = bc7Try02;
    this.#bc7Encode = bc7Encode;
    this.#bc5Encode = bc5Encode;
    this.#bc4Encode = bc4Encode;
    this.#mipCompute = mipCompute;
    this.#restore = restore;
    this.precision = precision;
    this.#rgbaLimit = rgbaLimit;
    this.#blockLimit = blockLimit;
    this.#fragmentMips = fragmentMips;
    this.#mipProfile = mipProfile;
    this.#bc7Quality = bc7Quality;
    this.#sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    void device.lost.then(() => {
      this.#disposed = true;
      for (const slot of [...this.#slots]) {
        this.#retire(slot);
      }
      for (const retire of this.#exactRetire) {
        retire();
      }
    });
  }

  static async create(
    device: GPUDevice,
    sourceOrOptions?: ImageKernelSource | ImageTextureTranscoderOptions,
    maybeOptions?: ImageTextureTranscoderOptions
  ): Promise<ImageTextureTranscoder> {
    const isSource =
      sourceOrOptions !== undefined &&
      "revision" in sourceOrOptions &&
      "scope" in sourceOrOptions;
    const options: ImageTextureTranscoderOptions = isSource
      ? (maybeOptions ?? {})
      : ((sourceOrOptions as ImageTextureTranscoderOptions | undefined) ?? {});

    if (
      device.limits.maxComputeInvocationsPerWorkgroup < 64 ||
      device.limits.maxComputeWorkgroupSizeX < 64 ||
      device.limits.maxComputeWorkgroupStorageSize < 8192
    ) {
      throw new Error("Image transcoder workgroup profile unsupported");
    }
    if (!device.features.has("core-features-and-limits")) {
      throw new Error("Image transcoder requires the renderer core profile");
    }
    const precision = options.precision ?? "f32";
    const rgbaLimit = checkedImageInteger(options.maxRgbaBytes ?? 48 * 1024 * 1024, 1, 512 * 1024 * 1024);
    const blockLimit = checkedImageInteger(options.maxScratchBytes ?? 24 * 1024 * 1024, 1, 128 * 1024 * 1024);
    const mipProfile =
      options.mipProfile ??
      (/Firefox\//.test(globalThis.navigator?.userAgent ?? "") ? "fragment" : "compute");
    const bc7Quality: ImageBc7Quality = options.bc7Quality ?? "fast";

    const bc7BindGroupLayout = device.createBindGroupLayout({
      label: "DirectXTex BC7 bind group layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 48 }
        }
      ]
    });
    const bc7PipelineLayout = device.createPipelineLayout({
      label: "DirectXTex BC7 pipeline layout",
      bindGroupLayouts: [bc7BindGroupLayout]
    });
    const bc7Module = device.createShaderModule({
      code: DIRECTXTEX_BC7_WGSL,
      label: "DirectXTex BC7 (MIT)"
    });
    const bc7Try456 = new PreparedComputePipeline(device, {
      label: "DirectXTex BC7 TryMode456CS",
      layout: bc7PipelineLayout,
      compute: { module: bc7Module, entryPoint: "TryMode456CS" }
    });
    const bc7Try137 = new PreparedComputePipeline(device, {
      label: "DirectXTex BC7 TryMode137CS",
      layout: bc7PipelineLayout,
      compute: { module: bc7Module, entryPoint: "TryMode137CS" }
    });
    const bc7Try02 = new PreparedComputePipeline(device, {
      label: "DirectXTex BC7 TryMode02CS",
      layout: bc7PipelineLayout,
      compute: { module: bc7Module, entryPoint: "TryMode02CS" }
    });
    const bc7Encode = new PreparedComputePipeline(device, {
      label: "DirectXTex BC7 EncodeBlockCS",
      layout: bc7PipelineLayout,
      compute: { module: bc7Module, entryPoint: "EncodeBlockCS" }
    });

    const compileAuto = (code: string, entryPoint: string, label: string) => {
      const module = device.createShaderModule({ code, label });
      return new PreparedComputePipeline(device, {
        label,
        layout: "auto",
        compute: { module, entryPoint }
      });
    };
    const bc5Encode = compileAuto(BETSY_BC5_WGSL, "encode_bc5", "Betsy BC5 (MIT)");
    const bc4Encode = compileAuto(BETSY_BC4_WGSL, "encode_bc4", "Betsy BC4 (MIT)");
    const mipCompute = compileAuto(GPU_IMAGE_MIPS_WGSL, "mipmap_compute", "MIT GPU mipmap compute");
    const restore = compileAuto(GPU_IMAGE_RESTORE_WGSL, "main", "Canonical channel restore");

    const fragmentModule = device.createShaderModule({
      code: GPU_IMAGE_MIPS_FRAGMENT_WGSL,
      label: "MIT GPU fragment mip"
    });
    const fragmentMips = {} as Record<"rgba8unorm" | "rgba8unorm-srgb", PreparedRenderPipeline>;
    for (const format of ["rgba8unorm", "rgba8unorm-srgb"] as const) {
      fragmentMips[format] = new PreparedRenderPipeline(device, {
        label: `MIT fragment mip ${format}`,
        layout: "auto",
        vertex: { module: fragmentModule, entryPoint: "fullscreen_vs" },
        fragment: { module: fragmentModule, entryPoint: "mipmap_fs", targets: [{ format }] },
        primitive: { topology: "triangle-strip" }
      });
    }

    return new ImageTextureTranscoder(
      device,
      bc7BindGroupLayout,
      bc7Try456,
      bc7Try137,
      bc7Try02,
      bc7Encode,
      bc5Encode,
      bc4Encode,
      mipCompute,
      restore,
      precision,
      rgbaLimit,
      blockLimit,
      fragmentMips,
      mipProfile,
      bc7Quality
    );
  }

  /** Prepare declared product demand before recording; no compiler work in encode. */
  async prepare(planes: readonly ImageTexturePlane[]): Promise<void> {
    const jobs = new Set<PreparedComputePipeline | PreparedRenderPipeline>();
    for (const plane of planes) {
      if (plane.target !== "r8" && plane.target !== "rgba8") {
        jobs.add(this.#restore);
        this.#addEncoderJobs(plane.target, jobs);
        if (!this.#device.features.has("texture-compression-bc")) {
          jobs.add(this.#unpackPipeline(plane.semantic));
        }
      }
      if (plane.mips === "runtime") {
        if (this.#mipProfile === "fragment") {
          jobs.add(
            this.#fragmentMips[plane.semantic.startsWith("color-") ? "rgba8unorm-srgb" : "rgba8unorm"]
          );
        } else {
          jobs.add(this.#mipCompute);
        }
      }
    }
    await Promise.all([...jobs].map((pipeline) => pipeline.prepare()));
    if (this.#disposed) {
      throw new Error("Image pipeline preparation outlived its device/owner");
    }
  }

  #unpackPipeline(semantic: ImageTextureSemantic): PreparedRenderPipeline {
    const format = imageGpuFormat(semantic, false);
    const previous = this.#unpackPipelines.get(format);
    if (previous) {
      return previous;
    }
    const color = format === "rgba8unorm-srgb";
    const scalar = format === "r16unorm";
    const dual = format === "rg16unorm";
    const decoder = scalar ? "vec4f(bc4_decode(block.xy, texel), 0.0, 0.0, 1.0)" : dual
      ? "vec4f(bc4_decode(block.xy, texel), bc4_decode(block.zw, texel), 0.0, 1.0)" : "bc7_decode(block, texel)";
    const module = this.#device.createShaderModule({ code: /* wgsl */ `
${PORTABLE_BC_DECODE_WGSL}
@group(0) @binding(0) var<storage, read> blocks: array<vec${scalar ? 2 : 4}u>;
@group(0) @binding(1) var<uniform> params: vec4u; // blocks per row, destination x/y, padding
@vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[index], 0.0, 1.0);
}
@fragment fn fragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let xy = vec2u(pixel.xy) - params.yz;
  let index = (xy.y >> 2u) * params.x + (xy.x >> 2u);
  let block = blocks[index];
  let texel = (xy.x & 3u) + (xy.y & 3u) * 4u;
  let rgba = ${decoder};
  ${color ? `// The sRGB render target re-encodes these linear values for the unchanged sampler.
  let linear_rgb = select(rgba.rgb / 12.92, pow((rgba.rgb + 0.055) / 1.055, vec3f(2.4)), rgba.rgb > vec3f(0.04045));
  return vec4f(linear_rgb, rgba.a);` : "return rgba;"}
}` });
    const pipeline = new PreparedRenderPipeline(this.#device, {
      label: `Decode BC to ${format}`,
      layout: "auto",
      vertex: { module, entryPoint: "vertex" },
      fragment: { module, entryPoint: "fragment", targets: [{ format }] }
    });
    this.#unpackPipelines.set(format, pipeline);
    return pipeline;
  }

  /** Prepare a specific set of BC variants (e.g., for VT residency bootstrap). */
  async prepareVariants(variants: readonly ImageEncoderVariant[]): Promise<void> {
    if (!this.#device.features.has("texture-compression-bc")) throw new Error("BC image encoding requires texture-compression-bc");
    const jobs = new Set<PreparedComputePipeline | PreparedRenderPipeline>([this.#restore]);
    for (const variant of variants) {
      this.#addEncoderJobs(variant, jobs);
    }
    await Promise.all([...jobs].map((pipeline) => pipeline.prepare()));
    if (this.#disposed) {
      throw new Error("Image pipeline preparation outlived its device/owner");
    }
  }

  /**
   * Explicit offline authoring helper: encodes a batch of RGBA8 pages (e.g. 144x144 VT pages)
   * into tightly packed BC4/BC5/BC7 block payloads using the exact same MIT GPU kernels.
   * Never invoked on normal runtime startup.
   */
  async encodeRgbaPagesToBc(
    pages: readonly Uint8Array[],
    width: number,
    height: number,
    target: ImageEncoderVariant,
    constants: readonly (number | null)[] = [null, null, null, null]
  ): Promise<Uint8Array[]> {
    if (this.#disposed) {
      throw new Error("Image transcoder is disposed/device lost");
    }
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 4 || height < 4 || width % 4 !== 0 || height % 4 !== 0) {
      throw new RangeError("BC page dimensions must be positive multiples of 4");
    }
    const expectedRgba = width * height * 4;
    for (const page of pages) {
      if (page.byteLength !== expectedRgba) {
        throw new RangeError("RGBA page byte length mismatch");
      }
    }
    if (pages.length === 0) {
      return [];
    }
    await this.prepareVariants([target]);
    const blockBytes = target === "bc4-r" ? 8 : 16;
    const levels = layoutMipLevels(
      width,
      height,
      1,
      blockBytes,
      this.#device.limits.minStorageBufferOffsetAlignment
    );
    const layout = levels[0]!;
    const isBc7 = target === "bc7-rgb" || target === "bc7-rgba";
    const stride = Math.max(256, this.#device.limits.minUniformBufferOffsetAlignment);
    const totalUniformSlots = 1 + (isBc7 ? 5 : 1);
    const slot = this.#acquireSlot(
      `offline/${width}/${height}/${target}`,
      width,
      height,
      levels,
      totalUniformSlots,
      isBc7
    );
    if (!slot) {
      throw new Error("Offline BC encoder slot budget exceeded");
    }
    const paramBuffer = new ArrayBuffer(slot.params.size);
    const view = new DataView(paramBuffer);
    for (let channel = 0; channel < 4; channel++) {
      view.setInt32(channel * 4, constants[channel] ?? -1, true);
    }
    if (isBc7) {
      this.#writeBc7Params(view, stride, stride, layout, target === "bc7-rgba" ? 1.0 : 0.0);
    } else {
      this.#writeBc45Params(view, stride, layout, 0);
    }
    this.#device.queue.writeBuffer(slot.params, 0, paramBuffer);

    const tightRgbaRow = width * 4;
    const paddedRgbaRow = Math.ceil(tightRgbaRow / 256) * 256;
    const paddedRgbaPage = paddedRgbaRow * height;
    const tightBcRow = layout.blocksX * blockBytes;
    const tightBcPage = tightBcRow * layout.blocksY;

    const uploadBuf = this.#device.createBuffer({
      label: "ImageTranscoder/offline-rgba-batch",
      size: Math.max(256, paddedRgbaPage * pages.length),
      usage: GPUBufferUsage.COPY_SRC,
      mappedAtCreation: true
    });
    const uploadDst = new Uint8Array(uploadBuf.getMappedRange());
    for (let p = 0; p < pages.length; p++) {
      const src = pages[p]!;
      const base = p * paddedRgbaPage;
      for (let y = 0; y < height; y++) {
        uploadDst.set(src.subarray(y * tightRgbaRow, (y + 1) * tightRgbaRow), base + y * paddedRgbaRow);
      }
    }
    uploadBuf.unmap();

    const readback = this.#device.createBuffer({
      label: "ImageTranscoder/offline-bc-batch",
      size: Math.max(256, layout.bytes * pages.length),
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
      const sourceView = slot.textures[0]!.createView({ usage: GPUTextureUsage.TEXTURE_BINDING });
      const encoder = this.#device.createCommandEncoder({ label: "ImageTranscoder/offline-bc-batch" });
      for (let p = 0; p < pages.length; p++) {
        encoder.copyBufferToTexture(
          {
            buffer: uploadBuf,
            offset: p * paddedRgbaPage,
            bytesPerRow: paddedRgbaRow,
            rowsPerImage: height
          },
          { texture: slot.upload },
          { width, height }
        );
        this.#encodeRestorePass(encoder, slot, width, height);
        const pass = encoder.beginComputePass({ label: `Offline MIT ${target} #${p}` });
        if (isBc7) {
          this.#dispatchBc7(pass, slot, sourceView, layout, target === "bc7-rgba", stride, stride);
        } else {
          this.#dispatchBc45(pass, slot, sourceView, layout, target, stride);
        }
        pass.end();
        encoder.copyBufferToBuffer(slot.blocks, layout.offset, readback, p * layout.bytes, layout.bytes);
      }
      this.#device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const mapped = new Uint8Array(readback.getMappedRange());
      const out: Uint8Array[] = [];
      for (let p = 0; p < pages.length; p++) {
        const packed = new Uint8Array(tightBcPage);
        const pageBase = p * layout.bytes;
        for (let r = 0; r < layout.blocksY; r++) {
          const srcAt = pageBase + r * layout.bytesPerRow;
          packed.set(mapped.subarray(srcAt, srcAt + tightBcRow), r * tightBcRow);
        }
        out.push(packed);
      }
      readback.unmap();
      return out;
    } finally {
      uploadBuf.destroy();
      readback.destroy();
    }
  }

  #addEncoderJobs(
    variant: ImageEncoderVariant,
    jobs: Set<PreparedComputePipeline | PreparedRenderPipeline>
  ): void {
    if (variant === "bc4-r") {
      jobs.add(this.#bc4Encode);
    } else if (variant === "bc5-rg") {
      jobs.add(this.#bc5Encode);
    } else {
      jobs.add(this.#bc7Try456);
      jobs.add(this.#bc7Try137);
      if (this.#bc7Quality === "full") {
        jobs.add(this.#bc7Try02);
      }
      jobs.add(this.#bc7Encode);
    }
  }

  /**
   * Encode an admitted decoded image (and optional runtime mip chain) into caller-owned
   * BC destinations. One destination per generated logical mip (or one for a provided item).
   */
  record(
    command: ImageRecordCommand,
    lease: ImageTextureLease,
    destinations: readonly ImageEncodeDestination[],
    inspect?: (encoder: GPUCommandEncoder, upload: GPUTexture, logicalMips: readonly GPUTexture[]) => void
  ): "recorded" | "needs-drain" {
    assertImageTextureLease(lease);
    if (this.#disposed) {
      throw new Error("Image transcoder is disposed/device lost");
    }
    const { item, directory, result } = lease;
    const plane = directory.planes[item.plane]!;
    if (result.representation !== "decoded-image" || plane.target === "r8" || plane.target === "rgba8") {
      throw new Error("BC recorder requires a decoded image receipt");
    }
    const mipCount = plane.mips === "runtime" ? directory.mipCount : 1;
    if (
      this.#mipProfile === "fragment" &&
      mipCount > 1 &&
      (plane.semantic === "color-rgba" || plane.alphaScales.length > 0)
    ) {
      throw new Error(
        "Fragment mip does not preserve alpha weighting/scale; use canonical provided mips"
      );
    }
    if (destinations.length !== mipCount) {
      throw new Error("Image encode destinations must cover the complete admitted domain");
    }
    const target = plane.target as ImageEncoderVariant;
    const compressed = this.#device.features.has("texture-compression-bc");
    const blockBytesPerBlock = target === "bc4-r" ? 8 : 16;
    const levels = layoutMipLevels(
      item.width,
      item.height,
      mipCount,
      blockBytesPerBlock,
      this.#device.limits.minStorageBufferOffsetAlignment
    );
    for (let mip = 0; mip < levels.length; mip++) {
      this.#validateDestination(destinations[mip]!, levels[mip]!, plane);
    }
    const width = levels[0]!.width;
    const height = levels[0]!.height;
    const isBc7 = target === "bc7-rgb" || target === "bc7-rgba";
    const paramsPerLevel = isBc7 ? 5 : 1;
    const unpackBase = mipCount + mipCount * paramsPerLevel;
    const totalUniformSlots = unpackBase + (compressed ? 0 : mipCount);
    const key = `mip/${width}/${height}/${mipCount}/${target}`;
    const slot = this.#acquireSlot(key, width, height, levels, totalUniformSlots, isBc7);
    if (!slot) {
      return "needs-drain";
    }
    this.#bindSlotLifecycle(command, slot);
    try {
      this.#device.queue.copyExternalImageToTexture(
        { source: result.image, flipY: false },
        { texture: slot.upload, colorSpace: "srgb", premultipliedAlpha: false },
        { width: item.width, height: item.height }
      );
      lease.close();

      const stride = Math.max(256, this.#device.limits.minUniformBufferOffsetAlignment);
      const paramBuffer = new ArrayBuffer(slot.params.size);
      const view = new DataView(paramBuffer);
      // Slot 0: RestoreParams
      for (let channel = 0; channel < 4; channel++) {
        view.setInt32(channel * 4, plane.constants[channel] ?? -1, true);
      }
      // Slots 1..mipCount-1: MipParams
      const mode =
        plane.semantic === "normal-xy"
          ? 4
          : (plane.semantic.startsWith("color-") ? 1 : 0) | (plane.semantic === "color-rgba" ? 2 : 0);
      for (let level = 1; level < mipCount; level++) {
        const at = level * stride;
        view.setUint32(at, mode, true);
        view.setFloat32(
          at + 4,
          plane.alphaScales[Math.min(level - 1, plane.alphaScales.length - 1)] ?? 1,
          true
        );
      }
      // Slots mipCount..: Encode params for each level
      const encodeSlotBase = mipCount;
      const alphaWeight = target === "bc7-rgba" ? 1.0 : 0.0;
      for (let level = 0; level < mipCount; level++) {
        const layout = levels[level]!;
        if (isBc7) {
          this.#writeBc7Params(view, (encodeSlotBase + level * 5) * stride, stride, layout, alphaWeight);
        } else {
          this.#writeBc45Params(view, (encodeSlotBase + level) * stride, layout, 0);
        }
        if (!compressed) {
          const destination = destinations[level]!;
          const at = (unpackBase + level) * stride;
          view.setUint32(at, layout.bytesPerRow / blockBytesPerBlock, true);
          view.setUint32(at + 4, destination.x, true);
          view.setUint32(at + 8, destination.y, true);
        }
      }
      this.#device.queue.writeBuffer(slot.params, 0, paramBuffer);

      const encoder = command.gpu_encoder;
      this.#encodeRestorePass(encoder, slot, item.width, item.height);
      this.#encodeMipPasses(encoder, slot, levels, mipCount, mode, stride);

      const pass = beginNativeComputePass(encoder, 108, {
        label: `MIT ${target}`
      });
      for (let level = 0; level < mipCount; level++) {
        const layout = levels[level]!;
        const sourceView = slot.textures[level]!.createView({ usage: GPUTextureUsage.TEXTURE_BINDING });
        if (isBc7) {
          this.#dispatchBc7(
            pass,
            slot,
            sourceView,
            layout,
            target === "bc7-rgba",
            (encodeSlotBase + level * 5) * stride,
            stride
          );
        } else {
          this.#dispatchBc45(pass, slot, sourceView, layout, target, (encodeSlotBase + level) * stride);
        }
      }
      pass.end();

      for (let level = 0; level < mipCount; level++) {
        const layout = levels[level]!;
        const destination = destinations[level]!;
        if (!compressed) {
          this.#recordUnpack(encoder, plane.semantic, slot.blocks, layout, destination, slot.params, (unpackBase + level) * stride);
          continue;
        }
        encoder.copyBufferToTexture(
          { buffer: slot.blocks, offset: layout.offset, bytesPerRow: layout.bytesPerRow },
          {
            texture: destination.texture,
            mipLevel: destination.mip,
            origin: { x: destination.x, y: destination.y, z: destination.layer }
          },
          { width: layout.blocksX * 4, height: layout.blocksY * 4 }
        );
      }
      inspect?.(encoder, slot.upload, slot.textures);
      this.#records++;
      return "recorded";
    } catch (error) {
      lease.close();
      throw error;
    }
  }

  #recordUnpack(
    encoder: GPUCommandEncoder,
    semantic: ImageTextureSemantic,
    blocks: GPUBuffer,
    level: Pick<Level, "offset" | "bytes" | "width" | "height">,
    destination: ImageEncodeDestination,
    params: GPUBuffer,
    paramOffset: number
  ): void {
    const pipeline = this.#unpackPipeline(semantic).requirePrepared();
    const view = destination.texture.createView({ dimension: "2d", baseMipLevel: destination.mip, mipLevelCount: 1,
      baseArrayLayer: destination.layer, arrayLayerCount: 1 });
    const group = this.#device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: blocks, offset: level.offset, size: level.bytes } },
      { binding: 1, resource: { buffer: params, offset: paramOffset, size: 16 } }
    ] });
    const pass = beginNativeRenderPass(encoder, 108, { label: "Portable BC mip decode", colorAttachments: [
      { view, loadOp: "load", storeOp: "store" }
    ] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setScissorRect(destination.x, destination.y, level.width, level.height);
    pass.draw(3);
    pass.end();
  }

  preparePortableBc(semantics: readonly ImageTextureSemantic[]): Promise<void[]> {
    return Promise.all(
      semantics
        .filter((semantic) => semantic !== "exact-r" && semantic !== "exact-rgba")
        .map((semantic) => this.#unpackPipeline(semantic).prepare())
    );
  }

  recordPortableBc(
    command: ImageRecordCommand,
    entries: readonly {
      semantic: ImageTextureSemantic;
      blocks: GPUBuffer;
      offset: number;
      pitch: number;
      width: number;
      height: number;
      destination: ImageEncodeDestination;
    }[]
  ): void {
    if (entries.length === 0) {
      return;
    }
    const stride = Math.max(16, this.#device.limits.minUniformBufferOffsetAlignment);
    const size = (entries.length - 1) * stride + 16;
    if (this.#blockBytes + size > this.#blockLimit || size > this.#device.limits.maxBufferSize) {
      throw new RangeError("Portable BC upload parameters exceed image scratch capacity");
    }
    for (const { semantic, blocks, offset, pitch, width, height, destination } of entries) {
      const blockBytes = imageTarget(semantic) === "bc4-r" ? 8 : 16;
      const span = pitch * Math.ceil(height / 4);
      this.#unpackPipeline(semantic).requirePrepared();
      if (semantic === "exact-r" || semantic === "exact-rgba" || destination.texture.format !== imageGpuFormat(semantic, false) ||
          !(destination.texture.usage & GPUTextureUsage.RENDER_ATTACHMENT) || !(blocks.usage & GPUBufferUsage.STORAGE) ||
          offset % this.#device.limits.minStorageBufferOffsetAlignment !== 0 || pitch % blockBytes !== 0 ||
          Math.ceil(width / 4) * blockBytes > pitch || span > this.#device.limits.maxStorageBufferBindingSize ||
          offset + span > blocks.size || width < 1 || height < 1 || destination.x < 0 || destination.y < 0 ||
          destination.x + width > Math.max(1, destination.texture.width >> destination.mip) ||
          destination.y + height > Math.max(1, destination.texture.height >> destination.mip)) {
        throw new RangeError("Portable BC upload exceeds its block or destination extent");
      }
    }
    const params = this.#device.createBuffer({ label: "Portable BC upload params", size,
      usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true });
    const words = new Uint32Array(params.getMappedRange());
    for (const [i, entry] of entries.entries()) {
      const blockBytes = imageTarget(entry.semantic) === "bc4-r" ? 8 : 16;
      words.set([entry.pitch / blockBytes, entry.destination.x, entry.destination.y, 0], i * stride / 4);
    }
    params.unmap();
    this.#blockBytes += size;
    const retire = () => {
      if (this.#exactRetire.delete(retire)) {
        params.destroy();
        this.#blockBytes -= size;
      }
    };
    this.#exactRetire.add(retire);
    try {
      command.observeSubmission({ submitted: (fence) => { void fence.then(retire, retire); }, aborted: retire, failed: retire });
    } catch (error) {
      retire();
      throw error;
    }
    for (const [i, { semantic, blocks, offset, pitch, width, height, destination }] of entries.entries()) {
      this.#recordUnpack(command.gpu_encoder, semantic, blocks, { offset, bytes: pitch * Math.ceil(height / 4), width, height },
        destination, params, i * stride);
    }
  }

  /**
   * Encode one or more sub-rectangles of a single decoded Super-Tile (e.g. 528x528 AVIF/WebP)
   * directly into caller-owned BC atlas destinations in one upload + one compute pass.
   */
  recordRegions(
    command: ImageRecordCommand,
    lease: ImageTextureLease,
    regions: readonly ImageEncodeRegion[]
  ): "recorded" | "needs-drain" {
    assertImageTextureLease(lease);
    if (this.#disposed) {
      throw new Error("Image transcoder is disposed/device lost");
    }
    const { item, directory, result } = lease;
    const plane = directory.planes[item.plane]!;
    if (result.representation !== "decoded-image" || plane.target === "r8" || plane.target === "rgba8") {
      throw new Error("BC region recorder requires a decoded image receipt");
    }
    if (regions.length < 1 || regions.length > 64) {
      throw new RangeError("BC region batch must contain 1..64 regions");
    }
    const target = plane.target as ImageEncoderVariant;
    const blockBytesPerBlock = target === "bc4-r" ? 8 : 16;
    // Validate regions against full image bounds, then upload only their tight bounding box
    // so requesting 1 tile out of a 528x528 / 1024x1024 AVIF Super-Tile copies 82 KiB instead of 1-4 MiB.
    let minX = item.width;
    let minY = item.height;
    let maxX = 0;
    let maxY = 0;
    for (const region of regions) {
      checkedImageInteger(region.width, 1, item.width);
      checkedImageInteger(region.height, 1, item.height);
      checkedImageInteger(region.srcX, 0, item.width - region.width);
      checkedImageInteger(region.srcY, 0, item.height - region.height);
      if (region.srcX < minX) minX = region.srcX;
      if (region.srcY < minY) minY = region.srcY;
      if (region.srcX + region.width > maxX) maxX = region.srcX + region.width;
      if (region.srcY + region.height > maxY) maxY = region.srcY + region.height;
    }
    const bboxW = maxX - minX;
    const bboxH = maxY - minY;
    const localRegions: readonly ImageEncodeRegion[] =
      minX === 0 && minY === 0
        ? regions
        : regions.map((r) => ({
            srcX: r.srcX - minX,
            srcY: r.srcY - minY,
            width: r.width,
            height: r.height,
            destination: r.destination
          }));
    const levels = layoutRegions(
      localRegions,
      bboxW,
      bboxH,
      blockBytesPerBlock,
      this.#device.limits.minStorageBufferOffsetAlignment
    );
    for (let i = 0; i < localRegions.length; i++) {
      this.#validateDestination(localRegions[i]!.destination, levels[i]!, plane);
    }
    const isBc7 = target === "bc7-rgb" || target === "bc7-rgba";
    const paramsPerRegion = isBc7 ? 5 : 1;
    const compressed = this.#device.features.has("texture-compression-bc");
    const unpackBase = 1 + localRegions.length * paramsPerRegion;
    const totalUniformSlots = unpackBase + (compressed ? 0 : localRegions.length);
    const key = `reg/${bboxW}/${bboxH}/${isBc7 ? "bc7" : "bc45"}`;
    const slot = this.#acquireSlot(
      key,
      bboxW,
      bboxH,
      levels,
      totalUniformSlots,
      isBc7,
      true,
      paramsPerRegion
    );
    if (!slot) {
      return "needs-drain";
    }
    this.#bindSlotLifecycle(command, slot);
    try {
      this.#device.queue.copyExternalImageToTexture(
        minX > 0 || minY > 0
          ? { source: result.image, origin: [minX, minY], flipY: false }
          : { source: result.image, flipY: false },
        { texture: slot.upload, colorSpace: "srgb", premultipliedAlpha: false },
        { width: bboxW, height: bboxH }
      );
      lease.close();

      const stride = Math.max(256, this.#device.limits.minUniformBufferOffsetAlignment);
      const activeParamBytes = totalUniformSlots * stride;
      const paramBuffer = new ArrayBuffer(activeParamBytes);
      const view = new DataView(paramBuffer);
      for (let channel = 0; channel < 4; channel++) {
        view.setInt32(channel * 4, plane.constants[channel] ?? -1, true);
      }
      const alphaWeight = target === "bc7-rgba" ? 1.0 : 0.0;
      for (let i = 0; i < levels.length; i++) {
        const layout = levels[i]!;
        if (isBc7) {
          this.#writeBc7Params(view, (1 + i * 5) * stride, stride, layout, alphaWeight);
        } else {
          this.#writeBc45Params(view, (1 + i) * stride, layout, 0);
        }
        if (!compressed) {
          const at = (unpackBase + i) * stride;
          view.setUint32(at, layout.bytesPerRow / blockBytesPerBlock, true);
          view.setUint32(at + 4, regions[i]!.destination.x, true);
          view.setUint32(at + 8, regions[i]!.destination.y, true);
        }
      }
      this.#device.queue.writeBuffer(slot.params, 0, paramBuffer);

      const encoder = command.gpu_encoder;
      this.#encodeRestorePass(encoder, slot, bboxW, bboxH);
      const sourceView = slot.textures[0]!.createView({ usage: GPUTextureUsage.TEXTURE_BINDING });

      const pass = beginNativeComputePass(encoder, 108, {
        label: `MIT VT ${target} (${levels.length} regions)`
      });
      for (let i = 0; i < levels.length; i++) {
        const layout = levels[i]!;
        if (isBc7) {
          this.#dispatchBc7(
            pass,
            slot,
            sourceView,
            layout,
            target === "bc7-rgba",
            (1 + i * 5) * stride,
            stride
          );
        } else {
          this.#dispatchBc45(pass, slot, sourceView, layout, target, (1 + i) * stride);
        }
      }
      pass.end();

      for (let i = 0; i < regions.length; i++) {
        const layout = levels[i]!;
        const destination = regions[i]!.destination;
        if (!compressed) {
          this.#recordUnpack(encoder, plane.semantic, slot.blocks, layout, destination, slot.params, (unpackBase + i) * stride);
          continue;
        }
        encoder.copyBufferToTexture(
          { buffer: slot.blocks, offset: layout.offset, bytesPerRow: layout.bytesPerRow },
          {
            texture: destination.texture,
            mipLevel: destination.mip,
            origin: { x: destination.x, y: destination.y, z: destination.layer }
          },
          { width: layout.blocksX * 4, height: layout.blocksY * 4 }
        );
      }
      this.#records++;
      return "recorded";
    } catch (error) {
      lease.close();
      throw error;
    }
  }

  recordExact(
    command: ImageRecordCommand,
    lease: ImageTextureLease,
    destination: ImageEncodeDestination
  ): "recorded" | "needs-drain" {
    assertImageTextureLease(lease);
    const { item, result, directory } = lease;
    const plane = directory.planes[item.plane]!;
    const texture = destination.texture;
    const isRgba8 = plane.target === "rgba8";
    const expectedFormat: GPUTextureFormat = isRgba8 ? "rgba8unorm" : "r8unorm";
    const bytesPerPixel = isRgba8 ? 4 : 1;
    if (
      this.#disposed ||
      result.representation !== "exact-bytes" ||
      (plane.target !== "r8" && !isRgba8) ||
      texture.format !== expectedFormat ||
      !(texture.usage & GPUTextureUsage.COPY_DST)
    ) {
      throw new Error("Exact image recorder requires a live exact R8/RGBA8 receipt/target");
    }
    checkedImageInteger(destination.mip, 0, texture.mipLevelCount - 1);
    checkedImageInteger(destination.layer, 0, texture.depthOrArrayLayers - 1);
    checkedImageInteger(
      destination.x,
      0,
      Math.max(1, Math.floor(texture.width / 2 ** destination.mip)) - item.width
    );
    checkedImageInteger(
      destination.y,
      0,
      Math.max(1, Math.floor(texture.height / 2 ** destination.mip)) - item.height
    );
    const rowBytes = item.width * bytesPerPixel;
    const pitch = Math.ceil(rowBytes / 256) * 256;
    const size = pitch * item.height;
    if (size > this.#blockLimit || size > this.#device.limits.maxBufferSize) {
      throw new RangeError("Exact plane staging exceeds negotiated capacity");
    }
    for (const slot of [...this.#slots]) {
      if (this.#blockBytes + size <= this.#blockLimit) {
        break;
      }
      if (!slot.busy) {
        this.#retire(slot);
      }
    }
    if (this.#blockBytes + size > this.#blockLimit) {
      return "needs-drain";
    }
    const buffer = this.#device.createBuffer({
      label: isRgba8 ? "Exact RGBA8 hidden staging" : "Exact R8 hidden staging",
      size,
      usage: GPUBufferUsage.COPY_SRC,
      mappedAtCreation: true
    });
    const bytes = new Uint8Array(buffer.getMappedRange());
    for (let row = 0; row < item.height; row++) {
      bytes.set(new Uint8Array(result.bytes, row * rowBytes, rowBytes), row * pitch);
    }
    buffer.unmap();
    this.#blockBytes += size;
    let released = false;
    const retire = () => {
      if (!released) {
        released = true;
        buffer.destroy();
        this.#blockBytes -= size;
        this.#exactRetire.delete(retire);
      }
    };
    this.#exactRetire.add(retire);
    try {
      command.observeSubmission({
        submitted: (fence) => {
          void fence.then(retire, retire);
        },
        aborted: retire,
        failed: retire
      });
    } catch (error) {
      retire();
      throw error;
    }
    command.gpu_encoder.copyBufferToTexture(
      { buffer, bytesPerRow: pitch },
      {
        texture,
        mipLevel: destination.mip,
        origin: { x: destination.x, y: destination.y, z: destination.layer }
      },
      { width: item.width, height: item.height }
    );
    lease.close();
    this.#records++;
    return "recorded";
  }

  #writeBc7Params(
    view: DataView,
    baseOffset: number,
    stride: number,
    layout: Level,
    alphaWeight: number
  ): void {
    const modeIds = [1, 3, 7, 0, 2];
    const rowStrideVec4 = layout.bytesPerRow / 16;
    for (let i = 0; i < modeIds.length; i++) {
      const at = baseOffset + i * stride;
      view.setUint32(at + 0, layout.srcX, true);
      view.setUint32(at + 4, layout.srcY, true);
      view.setUint32(at + 8, layout.width, true);
      view.setUint32(at + 12, layout.height, true);
      view.setUint32(at + 16, layout.blocksX, true);
      view.setUint32(at + 20, layout.blocksY, true);
      view.setUint32(at + 24, modeIds[i]!, true);
      view.setUint32(at + 28, rowStrideVec4, true);
      view.setFloat32(at + 32, alphaWeight, true);
      view.setUint32(at + 36, 0, true);
      view.setUint32(at + 40, 0, true);
      view.setUint32(at + 44, 0, true);
    }
  }

  #writeBc45Params(
    view: DataView,
    offset: number,
    layout: Level,
    channelIndex: number
  ): void {
    view.setUint32(offset + 0, layout.srcX, true);
    view.setUint32(offset + 4, layout.srcY, true);
    view.setUint32(offset + 8, layout.width, true);
    view.setUint32(offset + 12, layout.height, true);
    view.setUint32(offset + 16, layout.blocksX, true);
    view.setUint32(offset + 20, layout.blocksY, true);
    view.setUint32(offset + 24, layout.bytesPerRow / 4, true);
    view.setUint32(offset + 28, channelIndex, true);
  }

  #encodeRestorePass(
    encoder: GPUCommandEncoder,
    slot: InputSlot,
    width: number,
    height: number
  ): void {
    const restore = beginNativeComputePass(encoder, 105, { label: "Image canonical restore" });
    const restorePipeline = this.#restore.requirePrepared();
    restore.setPipeline(restorePipeline);
    restore.setBindGroup(
      0,
      this.#device.createBindGroup({
        layout: restorePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: slot.upload.createView() },
          {
            binding: 1,
            resource: slot.textures[0]!.createView({ usage: GPUTextureUsage.STORAGE_BINDING })
          },
          { binding: 2, resource: { buffer: slot.params, offset: 0, size: 16 } }
        ]
      })
    );
    restore.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    restore.end();
  }

  #encodeMipPasses(
    encoder: GPUCommandEncoder,
    slot: InputSlot,
    levels: readonly Level[],
    mipCount: number,
    mode: number,
    stride: number
  ): void {
    for (let level = 1; level < mipCount; level++) {
      const layout = levels[level]!;
      if (this.#mipProfile === "fragment") {
        const format = mode & 1 ? "rgba8unorm-srgb" : "rgba8unorm";
        const pipeline = this.#fragmentMips[format].requirePrepared();
        const pass = beginNativeRenderPass(encoder, 106, {
          label: "MIT fragment logical mip",
          colorAttachments: [
            {
              view: slot.textures[level]!.createView({ format, usage: GPUTextureUsage.RENDER_ATTACHMENT }),
              loadOp: "clear",
              storeOp: "store",
              clearValue: [0, 0, 0, 0]
            }
          ]
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(
          0,
          this.#device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              {
                binding: 0,
                resource: slot.textures[level - 1]!.createView({
                  format,
                  usage: GPUTextureUsage.TEXTURE_BINDING
                })
              },
              { binding: 2, resource: this.#sampler },
              { binding: 3, resource: { buffer: slot.params, offset: level * stride, size: 8 } }
            ]
          })
        );
        pass.draw(4);
        pass.end();
        this.#mipDispatches++;
        continue;
      }
      const pipeline = this.#mipCompute.requirePrepared();
      const pass = beginNativeComputePass(encoder, 107, { label: "MIT compute logical mip" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        this.#device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            {
              binding: 0,
              resource: slot.textures[level - 1]!.createView({
                format: mode & 1 ? "rgba8unorm-srgb" : "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING
              })
            },
            {
              binding: 1,
              resource: slot.textures[level]!.createView({ usage: GPUTextureUsage.STORAGE_BINDING })
            },
            { binding: 2, resource: { buffer: slot.params, offset: level * stride, size: 8 } }
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(layout.width / 8), Math.ceil(layout.height / 8));
      pass.end();
      this.#mipDispatches++;
    }
  }

  #dispatchBc7(
    pass: GPUComputePassEncoder,
    slot: InputSlot,
    sourceView: GPUTextureView,
    layout: Level,
    hasAlpha: boolean,
    paramBaseOffset: number,
    stride: number
  ): void {
    const scratchA = slot.bc7ScratchA!;
    const scratchB = slot.bc7ScratchB!;
    const scratchSize = Math.max(16, layout.blocksX * layout.blocksY * 16);
    const paramResource = { buffer: slot.params, offset: 0, size: 48 };

    const bgBtoA = this.#device.createBindGroup({
      layout: this.#bc7BindGroupLayout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: scratchB, offset: 0, size: scratchSize } },
        { binding: 2, resource: { buffer: scratchA, offset: 0, size: scratchSize } },
        { binding: 3, resource: paramResource }
      ]
    });
    const bgAtoB = this.#device.createBindGroup({
      layout: this.#bc7BindGroupLayout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: scratchA, offset: 0, size: scratchSize } },
        { binding: 2, resource: { buffer: scratchB, offset: 0, size: scratchSize } },
        { binding: 3, resource: paramResource }
      ]
    });

    const wg4x = Math.ceil(layout.blocksX / 4);
    const wgY = layout.blocksY;

    // Slot offsets within the 5-slot block: 0=mode1, 1=mode3, 2=mode7, 3=mode0, 4=mode2
    const offM1 = paramBaseOffset + 0 * stride;
    const offM3 = paramBaseOffset + 1 * stride;
    const offM7 = paramBaseOffset + 2 * stride;
    const offM0 = paramBaseOffset + 3 * stride;
    const offM2 = paramBaseOffset + 4 * stride;

    // Pass 1: Modes 4, 5, 6 -> writes scratchA
    pass.setPipeline(this.#bc7Try456.requirePrepared());
    pass.setBindGroup(0, bgBtoA, [offM1]);
    pass.dispatchWorkgroups(wg4x, wgY);
    this.#encodeDispatches++;

    let resultInA = true;
    const try137 = this.#bc7Try137.requirePrepared();
    const runTry137 = (paramOff: number) => {
      pass.setPipeline(try137);
      pass.setBindGroup(0, resultInA ? bgAtoB : bgBtoA, [paramOff]);
      pass.dispatchWorkgroups(layout.blocksX, wgY);
      resultInA = !resultInA;
      this.#encodeDispatches++;
    };

    // Pass 2: 2-subset modes 1, 3, (7 for RGBA)
    runTry137(offM1);
    runTry137(offM3);
    if (hasAlpha) {
      runTry137(offM7);
    }

    // Pass 3: 3-subset modes 0, 2 (full DirectXTex mode set)
    if (this.#bc7Quality === "full") {
      const try02 = this.#bc7Try02.requirePrepared();
      pass.setPipeline(try02);
      pass.setBindGroup(0, resultInA ? bgAtoB : bgBtoA, [offM0]);
      pass.dispatchWorkgroups(layout.blocksX, wgY);
      resultInA = !resultInA;
      this.#encodeDispatches++;

      pass.setBindGroup(0, resultInA ? bgAtoB : bgBtoA, [offM2]);
      pass.dispatchWorkgroups(layout.blocksX, wgY);
      resultInA = !resultInA;
      this.#encodeDispatches++;
    }

    // Pass 4: Pack winning 128-bit BC7 block into row-padded output buffer
    const finalScratch = resultInA ? scratchA : scratchB;
    const bgEncode = this.#device.createBindGroup({
      layout: this.#bc7BindGroupLayout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: finalScratch, offset: 0, size: scratchSize } },
        { binding: 2, resource: { buffer: slot.blocks, offset: layout.offset, size: layout.bytes } },
        { binding: 3, resource: paramResource }
      ]
    });
    pass.setPipeline(this.#bc7Encode.requirePrepared());
    pass.setBindGroup(0, bgEncode, [offM1]);
    pass.dispatchWorkgroups(wg4x, wgY);
    this.#encodeDispatches++;
  }

  #dispatchBc45(
    pass: GPUComputePassEncoder,
    slot: InputSlot,
    sourceView: GPUTextureView,
    layout: Level,
    target: "bc4-r" | "bc5-rg",
    paramOffset: number
  ): void {
    const pipeline = (target === "bc4-r" ? this.#bc4Encode : this.#bc5Encode).requirePrepared();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      this.#device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: sourceView },
          { binding: 1, resource: { buffer: slot.blocks, offset: layout.offset, size: layout.bytes } },
          { binding: 2, resource: { buffer: slot.params, offset: paramOffset, size: 32 } }
        ]
      })
    );
    // Betsy @workgroup_size(4, 4, 4): 4 threads per block along X, 4x4 blocks in Y/Z
    pass.dispatchWorkgroups(1, Math.ceil(layout.blocksX / 4), Math.ceil(layout.blocksY / 4));
    this.#encodeDispatches++;
  }

  #acquireSlot(
    key: string,
    baseWidth: number,
    baseHeight: number,
    levels: readonly Level[],
    totalUniformSlots: number,
    isBc7: boolean,
    singleSourceTexture = false,
    paramsPerRegion = 1
  ): InputSlot | null {
    const stride = Math.max(256, this.#device.limits.minUniformBufferOffsetAlignment);
    const requiredUniformBytes = stride * totalUniformSlots;
    const last = levels.at(-1)!;
    const requiredOutputBlockBytes = last.offset + last.bytes;
    const maxBlocks = levels.reduce((max, level) => Math.max(max, level.blocksX * level.blocksY), 1);
    const bc7ScratchOneBytes = isBc7 ? Math.max(256, Math.ceil((maxBlocks * 16) / 256) * 256) : 0;

    if (singleSourceTexture) {
      let undersized: InputSlot | undefined;
      for (const candidate of this.#slots) {
        if (candidate.busy || candidate.key !== key) {
          continue;
        }
        const fits =
          candidate.blocks.size >= requiredOutputBlockBytes &&
          candidate.params.size >= requiredUniformBytes &&
          (!isBc7 || (candidate.bc7ScratchA !== null && candidate.bc7ScratchA.size >= bc7ScratchOneBytes));
        if (fits) {
          return candidate;
        }
        undersized ??= candidate;
      }
      if (undersized) {
        this.#retire(undersized);
      }
    } else {
      const existing = this.#slots.find((candidate) => !candidate.busy && candidate.key === key);
      if (existing) {
        return existing;
      }
    }

    const mipTextureBytes = singleSourceTexture
      ? baseWidth * baseHeight
      : levels.reduce((sum, level) => sum + level.width * level.height, 0);
    const rgbaBytes = 4 * (baseWidth * baseHeight + mipTextureBytes);

    let outputBlockBytes = requiredOutputBlockBytes;
    let uniformBytes = requiredUniformBytes;
    if (singleSourceTexture && (baseWidth > 144 || baseHeight > 144)) {
      const storageAlign = this.#device.limits.minStorageBufferOffsetAlignment;
      const maxRegionAlignedBytes = levels.reduce(
        (max, level) => Math.max(max, Math.ceil(level.bytes / storageAlign) * storageAlign),
        0
      );
      const capRegions = Math.min(64, Math.max(16, levels.length));
      const bucketOutputBytes = Math.max(requiredOutputBlockBytes, maxRegionAlignedBytes * capRegions);
      const bucketUniformBytes = Math.max(requiredUniformBytes, stride * (1 + capRegions * paramsPerRegion));
      const bucketScratchBytes = bucketOutputBytes + bc7ScratchOneBytes * 2 + bucketUniformBytes;
      if (
        bucketScratchBytes <= this.#blockLimit &&
        bucketOutputBytes <= this.#device.limits.maxBufferSize
      ) {
        outputBlockBytes = bucketOutputBytes;
        uniformBytes = bucketUniformBytes;
      }
    }

    const totalScratchBytes = outputBlockBytes + bc7ScratchOneBytes * 2 + uniformBytes;

    if (
      rgbaBytes > this.#rgbaLimit ||
      totalScratchBytes > this.#blockLimit ||
      baseWidth > this.#device.limits.maxTextureDimension2D ||
      baseHeight > this.#device.limits.maxTextureDimension2D ||
      outputBlockBytes > this.#device.limits.maxBufferSize ||
      bc7ScratchOneBytes > this.#device.limits.maxStorageBufferBindingSize ||
      levels.some((level) => level.bytes > this.#device.limits.maxStorageBufferBindingSize)
    ) {
      throw new RangeError("Complete image encode exceeds negotiated scratch capacity");
    }
    for (const candidate of [...this.#slots]) {
      if (
        this.#rgbaBytes + rgbaBytes <= this.#rgbaLimit &&
        this.#blockBytes + totalScratchBytes <= this.#blockLimit
      ) {
        break;
      }
      if (!candidate.busy) {
        this.#retire(candidate);
      }
    }
    if (
      this.#rgbaBytes + rgbaBytes > this.#rgbaLimit ||
      this.#blockBytes + totalScratchBytes > this.#blockLimit
    ) {
      this.#needsDrain++;
      return null;
    }
    return this.#createSlot(
      key,
      baseWidth,
      baseHeight,
      levels,
      rgbaBytes,
      totalScratchBytes,
      outputBlockBytes,
      bc7ScratchOneBytes,
      uniformBytes,
      singleSourceTexture
    );
  }

  #bindSlotLifecycle(command: ImageRecordCommand, slot: InputSlot): void {
    slot.busy = true;
    let settled = false;
    const retire = () => {
      if (settled) {
        return;
      }
      settled = true;
      slot.busy = false;
      if (this.#disposed) {
        this.#retire(slot);
      }
    };
    try {
      command.observeSubmission({
        submitted: (fence) => {
          void fence.then(retire, () => {
            this.dispose();
            retire();
          });
        },
        aborted: retire,
        failed: () => {
          this.dispose();
          retire();
        }
      });
    } catch (error) {
      retire();
      throw error;
    }
  }

  #validateDestination(destination: ImageEncodeDestination, level: Level, plane: ImageTexturePlane): void {
    const texture = destination.texture;
    checkedImageInteger(destination.mip, 0, texture.mipLevelCount - 1);
    checkedImageInteger(destination.layer, 0, texture.depthOrArrayLayers - 1);
    const width = Math.max(1, Math.floor(texture.width / 2 ** destination.mip));
    const height = Math.max(1, Math.floor(texture.height / 2 ** destination.mip));
    const compressed = this.#device.features.has("texture-compression-bc");
    const block = plane.target === "r8" || plane.target === "rgba8" || !compressed ? 1 : 4;
    checkedImageInteger(
      destination.x,
      0,
      Math.ceil(width / block) * block - Math.ceil(level.width / block) * block
    );
    checkedImageInteger(
      destination.y,
      0,
      Math.ceil(height / block) * block - Math.ceil(level.height / block) * block
    );
    if (
      (block === 4 && (destination.x % 4 || destination.y % 4)) ||
      texture.format !== imageGpuFormat(plane.semantic, compressed) ||
      (!compressed && (texture.usage & GPUTextureUsage.RENDER_ATTACHMENT) === 0) ||
      !(texture.usage & GPUTextureUsage.COPY_DST) ||
      texture.dimension !== "2d" ||
      texture.sampleCount !== 1 ||
      imageTarget(plane.semantic) !== plane.target
    ) {
      throw new Error("Image destination format/usage/block domain mismatch");
    }
  }

  #createSlot(
    key: string,
    baseWidth: number,
    baseHeight: number,
    levels: readonly Level[],
    rgbaBytes: number,
    blockBytes: number,
    outputBlockBytes: number,
    bc7ScratchOneBytes: number,
    uniformBytes: number,
    singleSourceTexture: boolean
  ): InputSlot {
    const textures: GPUTexture[] = [];
    let upload: GPUTexture | undefined;
    let blocks: GPUBuffer | undefined;
    let bc7ScratchA: GPUBuffer | null = null;
    let bc7ScratchB: GPUBuffer | null = null;
    let params: GPUBuffer | undefined;
    try {
      const textureDims = singleSourceTexture
        ? [{ width: baseWidth, height: baseHeight }]
        : levels;
      for (const dim of textureDims) {
        textures.push(
          this.#device.createTexture({
            label: "Image exact logical mip",
            size: [dim.width, dim.height],
            format: "rgba8unorm",
            viewFormats: ["rgba8unorm-srgb"],
            usage:
              GPUTextureUsage.TEXTURE_BINDING |
              GPUTextureUsage.STORAGE_BINDING |
              GPUTextureUsage.COPY_SRC |
              GPUTextureUsage.RENDER_ATTACHMENT
          })
        );
      }
      upload = this.#device.createTexture({
        label: "Image external upload",
        size: [baseWidth, baseHeight],
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING
      });
      blocks = this.#device.createBuffer({
        label: "Image padded blocks",
        size: outputBlockBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      if (bc7ScratchOneBytes > 0) {
        bc7ScratchA = this.#device.createBuffer({
          label: "DirectXTex BC7 scratch A",
          size: bc7ScratchOneBytes,
          usage: GPUBufferUsage.STORAGE
        });
        bc7ScratchB = this.#device.createBuffer({
          label: "DirectXTex BC7 scratch B",
          size: bc7ScratchOneBytes,
          usage: GPUBufferUsage.STORAGE
        });
      }
      params = this.#device.createBuffer({
        label: "Image exclusive recipe params",
        size: uniformBytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const slot: InputSlot = {
        key,
        textures,
        upload,
        blocks,
        bc7ScratchA,
        bc7ScratchB,
        params,
        rgbaBytes,
        blockBytes,
        levels,
        busy: false
      };
      this.#slots.push(slot);
      this.#rgbaBytes += rgbaBytes;
      this.#blockBytes += blockBytes;
      return slot;
    } catch (error) {
      for (const texture of textures) {
        texture.destroy();
      }
      if (upload && !textures.includes(upload)) {
        upload.destroy();
      }
      blocks?.destroy();
      bc7ScratchA?.destroy();
      bc7ScratchB?.destroy();
      params?.destroy();
      throw error;
    }
  }

  #retire(slot: InputSlot): void {
    const index = this.#slots.indexOf(slot);
    if (index < 0) {
      return;
    }
    this.#slots.splice(index, 1);
    for (const texture of slot.textures) {
      texture.destroy();
    }
    if (!slot.textures.includes(slot.upload)) {
      slot.upload.destroy();
    }
    slot.blocks.destroy();
    slot.bc7ScratchA?.destroy();
    slot.bc7ScratchB?.destroy();
    slot.params.destroy();
    this.#rgbaBytes -= slot.rgbaBytes;
    this.#blockBytes -= slot.blockBytes;
  }

  evidence() {
    return {
      rgbaBytes: this.#rgbaBytes,
      scratchBytes: this.#blockBytes,
      slots: this.#slots.length,
      busySlots: this.#slots.filter((slot) => slot.busy).length,
      records: this.#records,
      mipDispatches: this.#mipDispatches,
      encodeDispatches: this.#encodeDispatches,
      needsDrain: this.#needsDrain,
      microNtcRingBytes: this.#microNtcRing ? MICRO_NTC_RING_TOTAL_BYTES : 0,
      microNtcDispatches: this.#microNtcDispatches,
      microNtcUseF16: this.#microNtcRing?.useF16 ?? false,
      microNtcUseSubgroups: this.#microNtcRing?.useSubgroups ?? false,
      oprcDispatches: this.#oprcDispatches
    };
  }

  /**
   * Card G.6b: Lazily prepares the single-kernel `FusedMicroNtcGuidedBc7Bc5CS` pipeline
   * (`f16` when device supports `shader-f16`, else `f32`) and its `<= 2 MiB` ring buffer.
   * Zero bytes allocated when uncalled.
   */
  async prepareMicroNtcGuidedBc(): Promise<void> {
    if (this.#disposed) {
      throw new Error("Image transcoder is disposed/device lost");
    }
    const ring = this.#ensureMicroNtcRing();
    await Promise.all([
      ring.pipeline.prepare(),
      ring.pipelineMode56 ? ring.pipelineMode56.prepare() : Promise.resolve(),
      ring.pipelineMode6 ? ring.pipelineMode6.prepare() : Promise.resolve()
    ]);
    if (!this.#device.features.has("texture-compression-bc")) {
      await this.preparePortableBc(["color-rgba", "normal-xy", "data-rgb"]);
    }
    if (this.#disposed) {
      throw new Error("MicroNTC pipeline preparation outlived its device/owner");
    }
    ring.prepared = true;
  }

  #ensureMicroNtcRing(): MicroNtcRingState {
    if (this.#microNtcRing !== null) {
      return this.#microNtcRing;
    }
    const useF16 = this.#device.features.has("shader-f16");
    const adapter = (this.#device as GPUDevice & { adapterInfo?: { subgroupMinSize?: number; subgroupMaxSize?: number } }).adapterInfo;
    const { useSubgroups, blocksPerWorkgroup } = microNtcExecutionPlan(this.#device.features.has("subgroups"),
      globalThis.navigator?.gpu?.wgslLanguageFeatures.has("subgroup_id") === true, adapter?.subgroupMinSize, adapter?.subgroupMaxSize);
    const batchParamsBytes = MICRO_NTC_RING_PARAMS_SLOTS * MICRO_NTC_PARAMS_BYTES;
    const batchMlpBytes = MICRO_NTC_RING_PARAMS_SLOTS * MICRO_NTC_RING_MLP_STRIDE;
    const layout = this.#device.createBindGroupLayout({
      label: "FusedMicroNtcGuidedBc7Bc5CS layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", minBindingSize: batchParamsBytes }
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", minBindingSize: batchMlpBytes }
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const pipelineLayout = this.#device.createPipelineLayout({
      label: "FusedMicroNtcGuidedBc7Bc5CS pipeline layout",
      bindGroupLayouts: [layout]
    });
    const variantTag = `${useF16 ? "f16" : "f32"}${useSubgroups ? "+sg" : ""}`;
    const module = this.#device.createShaderModule({
      label: `FusedMicroNtcGuidedBc7Bc5CS (${variantTag})`,
      code: fusedMicroNtcGuidedBcWgsl(useF16, useSubgroups)
    });
    const pipeline = new PreparedComputePipeline(this.#device, {
      label: `FusedMicroNtcGuidedBc7Bc5CS (${variantTag})`,
      layout: pipelineLayout,
      compute: {
        module,
        entryPoint: "FusedMicroNtcGuidedBc7Bc5CS",
        ...(useSubgroups ? { constants: { MICRO_NTC_MODE_TIER: 2 } } : {})
      }
    });
    const pipelineMode56 = useSubgroups
      ? new PreparedComputePipeline(this.#device, {
          label: `FusedMicroNtcGuidedBc7Bc5CS (${variantTag}+m56)`,
          layout: pipelineLayout,
          compute: {
            module,
            entryPoint: "FusedMicroNtcGuidedBc7Bc5CS",
            constants: { MICRO_NTC_MODE_TIER: 1 }
          }
        })
      : null;
    const pipelineMode6 = useSubgroups
      ? new PreparedComputePipeline(this.#device, {
          label: `FusedMicroNtcGuidedBc7Bc5CS (${variantTag}+m6)`,
          layout: pipelineLayout,
          compute: {
            module,
            entryPoint: "FusedMicroNtcGuidedBc7Bc5CS",
            constants: { MICRO_NTC_MODE_TIER: 0 }
          }
        })
      : null;
    const paramsBuffer = this.#device.createBuffer({
      label: "ImageTranscoder/MicroNTC params ring",
      size: MICRO_NTC_RING_PARAMS_SLOTS * MICRO_NTC_RING_PARAMS_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const mlpBuffer = this.#device.createBuffer({
      label: "ImageTranscoder/MicroNTC MLP uniform ring",
      size: batchMlpBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const inputBuffer = this.#device.createBuffer({
      label: "ImageTranscoder/MicroNTC latent+guidance ring (1 MiB)",
      size: MICRO_NTC_RING_INPUT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    const outputBuffer = this.#device.createBuffer({
      label: "ImageTranscoder/MicroNTC BC7+BC5+BC7 output ring (960 KiB)",
      size: MICRO_NTC_RING_OUTPUT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const bindGroup = this.#device.createBindGroup({
      label: "FusedMicroNtcGuidedBc7Bc5CS batch bindGroup",
      layout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuffer, offset: 0, size: batchParamsBytes } },
        { binding: 1, resource: { buffer: mlpBuffer, offset: 0, size: batchMlpBytes } },
        { binding: 2, resource: { buffer: inputBuffer } },
        { binding: 3, resource: { buffer: outputBuffer } }
      ]
    });
    this.#microNtcRing = {
      pipeline,
      pipelineMode56,
      pipelineMode6,
      layout,
      bindGroup,
      paramsBuffer,
      mlpBuffer,
      inputBuffer,
      outputBuffer,
      paramsScratch: new Uint32Array(batchParamsBytes / 4),
      mlpScratch: new Uint32Array(batchMlpBytes / 4),
      inputScratch: new Uint32Array(MICRO_NTC_RING_INPUT_BYTES / 4),
      useF16,
      useSubgroups,
      blocksPerWorkgroup,
      prepared: false,
      busy: false
    };
    void this.#device.lost.then(() => {
      this.dispose();
    });
    return this.#microNtcRing;
  }

  /**
   * Card G.6b: Single-kernel fused transcode of 1..8 3-plane 8-channel `ntc-guided-bc` tiles
   * (`<= 24` physical BC7/BC5/BC7 pages) directly into caller-owned physical atlas textures using
   * the bounded `<= 2 MiB` ring buffer (0 intermediate RGBA8 textures, 1 compute pass + copies).
   */
  recordMicroNtcGuidedBc(
    command: ImageRecordCommand,
    requests: readonly MicroNtcTileEncodeRequest[]
  ): "recorded" | "needs-drain" {
    if (this.#disposed) {
      throw new Error("Image transcoder is disposed/device lost");
    }
    if (requests.length === 0) {
      return "recorded";
    }
    const ring = this.#ensureMicroNtcRing();
    if (!ring.prepared || ring.busy) {
      this.#needsDrain++;
      return "needs-drain";
    }
    if (requests.length > MICRO_NTC_RING_PARAMS_SLOTS) {
      throw new RangeError(`MicroNTC batch exceeds ring slot capacity (${MICRO_NTC_RING_PARAMS_SLOTS})`);
    }
    let inWordCursor = 0;
    let outVec4Cursor = 0;
    const plan: Array<{
      readonly req: MicroNtcTileEncodeRequest;
      readonly slot: number;
      readonly blocksX: number;
      readonly blocksY: number;
      readonly rowStrideBytes: number;
      readonly rowStrideVec4: number;
      readonly p0ByteOff: number;
      readonly p1ByteOff: number;
      readonly p2ByteOff: number;
      readonly ghiOff: number;
      readonly l0Off: number;
      readonly l1Off: number;
      readonly g0Off: number;
      readonly g2Off: number;
    }> = [];

    for (let s = 0; s < requests.length; s++) {
      const req = requests[s]!;
      const p = req.payload;
      const blocksX = Math.ceil(p.width / 4);
      const blocksY = Math.ceil(p.height / 4);
      const copyW = blocksX * 4;
      const copyH = blocksY * 4;
      const validateDest = (dest: ImageEncodeDestination, expectedKind: "bc7" | "bc5") => {
        const fmt = dest.texture.format;
        const okFmt = this.#groupedBcDestinationKind(fmt, expectedKind);
        if (!okFmt) {
          throw new Error(`MicroNTC destination format mismatch: expected ${expectedKind}, got ${fmt}`);
        }
        const mipW = Math.max(1, dest.texture.width >>> dest.mip);
        const mipH = Math.max(1, dest.texture.height >>> dest.mip);
        if (
          dest.x < 0 ||
          dest.y < 0 ||
          (dest.x & 3) !== 0 ||
          (dest.y & 3) !== 0 ||
          dest.layer < 0 ||
          dest.layer >= dest.texture.depthOrArrayLayers ||
          dest.mip < 0 ||
          dest.mip >= dest.texture.mipLevelCount ||
          dest.x + copyW > mipW ||
          dest.y + copyH > mipH
        ) {
          throw new RangeError("MicroNTC destination region exceeds physical atlas texture bounds");
        }
      };
      validateDest(req.destPlane0, "bc7");
      validateDest(req.destPlane1, "bc5");
      validateDest(req.destPlane2, "bc7");
      const rowStrideBytes = Math.ceil((blocksX * 16) / 256) * 256;
      const rowStrideVec4 = rowStrideBytes / 16;
      const outputAlignment = this.#device.features.has("texture-compression-bc") ? 1 :
        Math.max(1, this.#device.limits.minStorageBufferOffsetAlignment / 16);
      const planeVec4 = Math.ceil(rowStrideVec4 * blocksY / outputAlignment) * outputAlignment;
      const needInputWords =
        p.ghiWords.length + p.l0Words.length + p.l1Words.length + p.guideP0Words.length + p.guideP2Words.length;
      if (
        (inWordCursor + needInputWords) * 4 > MICRO_NTC_RING_INPUT_BYTES ||
        (outVec4Cursor + planeVec4 * 3) * 16 > MICRO_NTC_RING_OUTPUT_BYTES
      ) {
        this.#needsDrain++;
        return "needs-drain";
      }
      const ghiOff = inWordCursor;
      inWordCursor += p.ghiWords.length;
      const l0Off = inWordCursor;
      inWordCursor += p.l0Words.length;
      const l1Off = inWordCursor;
      inWordCursor += p.l1Words.length;
      const g0Off = inWordCursor;
      inWordCursor += p.guideP0Words.length;
      const g2Off = inWordCursor;
      inWordCursor += p.guideP2Words.length;

      const p0Vec4 = outVec4Cursor;
      const p1Vec4 = p0Vec4 + planeVec4;
      const p2Vec4 = p1Vec4 + planeVec4;
      outVec4Cursor += planeVec4 * 3;
      plan.push({
        req,
        slot: s,
        blocksX,
        blocksY,
        rowStrideBytes,
        rowStrideVec4,
        p0ByteOff: p0Vec4 * 16,
        p1ByteOff: p1Vec4 * 16,
        p2ByteOff: p2Vec4 * 16,
        ghiOff,
        l0Off,
        l1Off,
        g0Off,
        g2Off
      });
    }

    ring.busy = true;
    const release = () => {
      ring.busy = false;
      if (this.#disposed && this.#microNtcRing === ring) {
        ring.paramsBuffer.destroy();
        ring.mlpBuffer.destroy();
        ring.inputBuffer.destroy();
        ring.outputBuffer.destroy();
        this.#microNtcRing = null;
      }
    };
    command.observeSubmission({
      submitted: (done) => {
        void done.then(release, release);
      },
      aborted: release,
      failed: release
    });

    // Coalesce all tile params, MLPs, and latent/guidance inputs into 3 contiguous writeBuffer uploads
    // and launch ALL tiles in ONE single 3D compute dispatch (groupID.z = tile slot -> 0 UAV barriers!).
    const paramsScratch = ring.paramsScratch;
    const mlpScratch = ring.mlpScratch;
    const inputScratch = ring.inputScratch;
    const mlpSlotWords = MICRO_NTC_RING_MLP_STRIDE / 4;
    const blocksPerWgX = ring.blocksPerWorkgroup;
    let maxWgX = 1;
    let maxWgY = 1;
    let batchModeTier: 0 | 1 | 2 = 0; // 0 = pure Mode 6, 1 = 1-subset Mode 5/6, 2 = full all-8-mode
    const classifyGuidePlane = (words: Uint32Array, blockCount: number) => {
      let maxSub = 1;
      let pureM6 = true;
      let mode56Only = true;
      for (let b = 0; b < blockCount; b++) {
        const w = words[b >>> 1] ?? 0;
        const g = (b & 1) === 0 ? w & 0xffff : w >>> 16;
        const mode = g & 7;
        if (mode !== 6) pureM6 = false;
        if (mode !== 5 && mode !== 6) mode56Only = false;
        if (mode === 0 || mode === 2) {
          maxSub = 3;
          break;
        }
        if ((mode === 1 || mode === 3 || mode === 7) && maxSub < 2) {
          maxSub = 2;
        }
      }
      return { maxSub, pureM6, mode56Only };
    };
    for (const entry of plan) {
      const p = entry.req.payload;
      const wgX = Math.ceil(entry.blocksX / blocksPerWgX);
      if (wgX > maxWgX) maxWgX = wgX;
      if (entry.blocksY > maxWgY) maxWgY = entry.blocksY;
      const blockCount = entry.blocksX * entry.blocksY;
      const g0Info = classifyGuidePlane(p.guideP0Words, blockCount);
      const g2Info = classifyGuidePlane(p.guideP2Words, blockCount);
      if (!g0Info.mode56Only || !g2Info.mode56Only) {
        batchModeTier = 2;
      } else if ((!g0Info.pureM6 || !g2Info.pureM6) && batchModeTier < 1) {
        batchModeTier = 1;
      }
      const tileFlags =
        ((p.p0HasAlpha ? 1 : 0) |
          (p.enablePbitRefit ? 2 : 0) |
          ((g0Info.maxSub & 3) << 2) |
          ((g2Info.maxSub & 3) << 4) |
          (g0Info.pureM6 ? 64 : 0) |
          (g2Info.pureM6 ? 128 : 0)) >>>
        0;
      paramsScratch.set(
        [
          p.width >>> 0,
          p.height >>> 0,
          entry.blocksX >>> 0,
          entry.blocksY >>> 0,
          entry.ghiOff >>> 0,
          entry.l0Off >>> 0,
          entry.l1Off >>> 0,
          ((p.l0Width & 0xffff) | ((p.l0Height & 0xffff) << 16)) >>> 0,
          ((p.l1Width & 0xffff) | ((p.l1Height & 0xffff) << 16)) >>> 0,
          entry.g0Off >>> 0,
          entry.g2Off >>> 0,
          (entry.p0ByteOff >>> 4) >>> 0,
          (entry.p1ByteOff >>> 4) >>> 0,
          (entry.p2ByteOff >>> 4) >>> 0,
          entry.rowStrideVec4 >>> 0,
          tileFlags
        ],
        entry.slot * 16
      );
      mlpScratch.set(p.mlpWords, entry.slot * mlpSlotWords);
      inputScratch.set(p.ghiWords, entry.ghiOff);
      inputScratch.set(p.l0Words, entry.l0Off);
      inputScratch.set(p.l1Words, entry.l1Off);
      inputScratch.set(p.guideP0Words, entry.g0Off);
      inputScratch.set(p.guideP2Words, entry.g2Off);
    }
    this.#device.queue.writeBuffer(ring.paramsBuffer, 0, paramsScratch.buffer, 0, plan.length * MICRO_NTC_PARAMS_BYTES);
    this.#device.queue.writeBuffer(ring.mlpBuffer, 0, mlpScratch.buffer, 0, plan.length * MICRO_NTC_RING_MLP_STRIDE);
    if (inWordCursor > 0) {
      this.#device.queue.writeBuffer(ring.inputBuffer, 0, inputScratch.buffer, 0, inWordCursor * 4);
    }

    const pass = beginNativeComputePass(command.gpu_encoder, 248, {
      label: "ImageTranscoder/FusedMicroNtcGuidedBc7Bc5CS"
    });
    const activePipeline =
      batchModeTier === 0 && ring.pipelineMode6 !== null
        ? ring.pipelineMode6.requirePrepared()
        : batchModeTier === 1 && ring.pipelineMode56 !== null
          ? ring.pipelineMode56.requirePrepared()
          : ring.pipeline.requirePrepared();
    pass.setPipeline(activePipeline);
    pass.setBindGroup(0, ring.bindGroup);
    pass.dispatchWorkgroups(maxWgX, maxWgY, plan.length);
    this.#microNtcDispatches += plan.length;
    pass.end();

    const portable: Parameters<ImageTextureTranscoder["recordPortableBc"]>[1][number][] = [];
    for (const entry of plan) {
      const copyW = entry.blocksX * 4;
      const copyH = entry.blocksY * 4;
      const copies: readonly [number, ImageEncodeDestination][] = [
        [entry.p0ByteOff, entry.req.destPlane0],
        [entry.p1ByteOff, entry.req.destPlane1],
        [entry.p2ByteOff, entry.req.destPlane2]
      ];
      for (const [byteOff, dest] of copies) {
        if (!this.#device.features.has("texture-compression-bc")) {
          portable.push({ semantic: this.#groupedBcSemantic(dest.texture.format), blocks: ring.outputBuffer,
            offset: byteOff, pitch: entry.rowStrideBytes, width: copyW, height: copyH, destination: dest });
          continue;
        }
        command.gpu_encoder.copyBufferToTexture(
          {
            buffer: ring.outputBuffer,
            offset: byteOff,
            bytesPerRow: entry.rowStrideBytes,
            rowsPerImage: entry.blocksY
          },
          {
            texture: dest.texture,
            mipLevel: dest.mip,
            origin: [dest.x, dest.y, dest.layer]
          },
          [copyW, copyH, 1]
        );
      }
    }
    this.recordPortableBc(command, portable);
    this.#records += plan.length;
    return "recorded";
  }

  dispose(): void {
    this.#disposed = true;
    for (const slot of [...this.#slots]) {
      if (!slot.busy) {
        this.#retire(slot);
      }
    }
    if (this.#microNtcRing !== null && !this.#microNtcRing.busy) {
      this.#microNtcRing.paramsBuffer.destroy();
      this.#microNtcRing.mlpBuffer.destroy();
      this.#microNtcRing.inputBuffer.destroy();
      this.#microNtcRing.outputBuffer.destroy();
      this.#microNtcRing = null;
    }
    if (this.#oprcRing !== null) {
      let allDestroyed = true;
      for (const s of this.#oprcRing.slots) {
        if (!s.destroyed && s.activeCommand === null) {
          s.paramsBuffer.destroy();
          s.inputBuffer.destroy();
          s.outputBuffer.destroy();
          s.destroyed = true;
        }
        if (!s.destroyed) allDestroyed = false;
      }
      if (allDestroyed) {
        this.#oprcRing = null;
      }
    }
  }

  async prepareOprcProceduralBc(): Promise<void> {
    if (this.#disposed) {
      throw new Error("Image transcoder is disposed/device lost");
    }
    const ring = this.#ensureOprcProceduralRing();
    await ring.pipeline.prepare();
    if (!this.#device.features.has("texture-compression-bc")) {
      await this.preparePortableBc(["color-rgba", "normal-xy", "data-rgb"]);
    }
    if (this.#disposed) {
      throw new Error("OPRC procedural pipeline preparation outlived its device/owner");
    }
    ring.prepared = true;
  }

  #groupedBcDestinationKind(format: GPUTextureFormat, kind: "bc7" | "bc5"): boolean {
    if (this.#device.features.has("texture-compression-bc")) {
      return kind === "bc5" ? format === "bc5-rg-unorm" || format === "bc5-rg-snorm" :
        format === "bc7-rgba-unorm" || format === "bc7-rgba-unorm-srgb";
    }
    return kind === "bc5" ? format === "rg16unorm" : format === "rgba8unorm" || format === "rgba8unorm-srgb";
  }

  #groupedBcSemantic(format: GPUTextureFormat): ImageTextureSemantic {
    return format === "rg16unorm" ? "normal-xy" : format === "rgba8unorm-srgb" ? "color-rgba" : "data-rgb";
  }

  #ensureOprcProceduralRing(): OprcProceduralRingState {
    if (this.#oprcRing !== null) {
      return this.#oprcRing;
    }
    const layout = this.#device.createBindGroupLayout({
      label: "FusedOprcProceduralBc7Bc5CS layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: {
            type: "uniform",
            hasDynamicOffset: true,
            minBindingSize: OPRC_PROCEDURAL_CALL_UNIFORM_BYTES
          }
        },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const pipelineLayout = this.#device.createPipelineLayout({
      label: "FusedOprcProceduralBc7Bc5CS pipeline layout",
      bindGroupLayouts: [layout]
    });
    const module = this.#device.createShaderModule({
      label: "FusedOprcProceduralBc7Bc5CS",
      code: fusedOprcProceduralBcWgsl()
    });
    const pipeline = new PreparedComputePipeline(this.#device, {
      label: "FusedOprcProceduralBc7Bc5CS",
      layout: pipelineLayout,
      compute: {
        module,
        entryPoint: "FusedOprcProceduralBc7Bc5CS"
      }
    });
    const makeSlot = (idx: number): OprcProceduralRingSlot => {
      const paramsBuffer = this.#device.createBuffer({
        label: `ImageTranscoder/OPRC params ring[${idx}] (24 KiB)`,
        size: OPRC_PROCEDURAL_RING_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const inputBuffer = this.#device.createBuffer({
        label: `ImageTranscoder/OPRC procedural input ring[${idx}] (768 KiB)`,
        size: OPRC_PROCEDURAL_RING_INPUT_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const outputBuffer = this.#device.createBuffer({
        label: `ImageTranscoder/OPRC BC7+BC5+BC7 output ring[${idx}] (2.625 MiB)`,
        size: OPRC_PROCEDURAL_RING_OUTPUT_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      const bindGroup = this.#device.createBindGroup({
        label: `FusedOprcProceduralBc7Bc5CS dynamic bindGroup[${idx}]`,
        layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: paramsBuffer,
              offset: 0,
              size: OPRC_PROCEDURAL_CALL_UNIFORM_BYTES
            }
          },
          { binding: 1, resource: { buffer: inputBuffer } },
          { binding: 2, resource: { buffer: outputBuffer } }
        ]
      });
      return {
        bindGroup,
        paramsBuffer,
        inputBuffer,
        outputBuffer,
        activeCommand: null,
        callCursor: 0,
        inWordCursor: 0,
        outVec4Cursor: 0,
        destroyed: false
      };
    };
    const callBuf = new ArrayBuffer(OPRC_PROCEDURAL_CALL_UNIFORM_BYTES);
    this.#oprcRing = {
      pipeline,
      layout,
      slots: [makeSlot(0), makeSlot(1)],
      callParamsScratch: new Uint32Array(callBuf),
      callParamsI32: new Int32Array(callBuf),
      callParamsF32: new Float32Array(callBuf),
      inputScratch: new Uint32Array(OPRC_PROCEDURAL_RING_INPUT_BYTES / 4),
      prepared: false
    };
    return this.#oprcRing;
  }

  /**
   * Single-kernel fused synthesis + BC7/BC5/BC7 transcode of 1..8 3-plane `oprc-procedural-bc`
   * tiles (`<= 24` physical pages per dispatch; up to 32 dispatches = 96+ pages coalesced per
   * GPUCommandEncoder submission) with `0 B` intermediate RGBA8 textures.
   */
  recordOprcProceduralBc(
    command: ImageRecordCommand,
    requests: readonly OprcProceduralTileEncodeRequest[]
  ): "recorded" | "needs-drain" {
    if (this.#disposed) {
      throw new Error("Image transcoder is disposed/device lost");
    }
    if (requests.length === 0) {
      return "recorded";
    }
    const ring = this.#ensureOprcProceduralRing();
    if (!ring.prepared) {
      this.#needsDrain++;
      return "needs-drain";
    }
    if (requests.length > OPRC_PROCEDURAL_MAX_BATCH_TILES) {
      throw new RangeError(`OPRC procedural batch exceeds slot capacity (${OPRC_PROCEDURAL_MAX_BATCH_TILES})`);
    }
    // Double-buffered ring slots match WebGPU's 2-frame in-flight cadence so Frame N+1 does not stall
    // waiting for Frame N's `onSubmittedWorkDone()` fence.
    const slot =
      ring.slots.find((s) => !s.destroyed && s.activeCommand === command) ??
      ring.slots.find((s) => !s.destroyed && s.activeCommand === null);
    if (!slot) {
      this.#needsDrain++;
      return "needs-drain";
    }
    if (slot.callCursor >= OPRC_PROCEDURAL_RING_MAX_CALLS) {
      this.#needsDrain++;
      return "needs-drain";
    }

    const startInWords = slot.inWordCursor;
    const startOutVec4 = slot.outVec4Cursor;
    let inCursor = startInWords;
    let outCursor = startOutVec4;

    const plan: Array<{
      readonly req: OprcProceduralTileEncodeRequest;
      readonly slot: number;
      readonly blocksX: number;
      readonly blocksY: number;
      readonly rowStrideBytes: number;
      readonly rowStrideVec4: number;
      readonly baseOff: number;
      readonly splatOff: number;
      readonly sdfOff: number;
      readonly p0Vec4: number;
      readonly p1Vec4: number;
      readonly p2Vec4: number;
    }> = [];

    for (let s = 0; s < requests.length; s++) {
      const req = requests[s]!;
      const p = req.payload;
      const blocksX = Math.ceil(p.width / 4);
      const blocksY = Math.ceil(p.height / 4);
      const copyW = blocksX * 4;
      const copyH = blocksY * 4;
      for (const [dest, kind] of [
        [req.destPlane0, "bc7"],
        [req.destPlane1, "bc5"],
        [req.destPlane2, "bc7"]
      ] as const) {
        const fmt = dest.texture.format;
        const okFmt = this.#groupedBcDestinationKind(fmt, kind);
        if (!okFmt) {
          throw new Error(`OPRC destination format mismatch: expected ${kind}, got ${fmt}`);
        }
        const mipW = Math.max(1, dest.texture.width >>> dest.mip);
        const mipH = Math.max(1, dest.texture.height >>> dest.mip);
        if (
          dest.x < 0 ||
          dest.y < 0 ||
          (dest.x & 3) !== 0 ||
          (dest.y & 3) !== 0 ||
          dest.layer < 0 ||
          dest.layer >= dest.texture.depthOrArrayLayers ||
          dest.mip < 0 ||
          dest.mip >= dest.texture.mipLevelCount ||
          dest.x + copyW > mipW ||
          dest.y + copyH > mipH
        ) {
          throw new RangeError("OPRC destination region exceeds physical atlas texture bounds");
        }
      }

      const rowStrideBytes = Math.ceil((blocksX * 16) / 256) * 256;
      const rowStrideVec4 = rowStrideBytes / 16;
      const outputAlignment = this.#device.features.has("texture-compression-bc") ? 1 :
        Math.max(1, this.#device.limits.minStorageBufferOffsetAlignment / 16);
      const planeVec4 = Math.ceil(rowStrideVec4 * blocksY / outputAlignment) * outputAlignment;
      const needWords =
        p.baseGridWords.length + p.splatWords.length + p.sdfWords.length;
      if (
        (inCursor + needWords) * 4 > OPRC_PROCEDURAL_RING_INPUT_BYTES ||
        (outCursor + planeVec4 * 3) * 16 > OPRC_PROCEDURAL_RING_OUTPUT_BYTES
      ) {
        this.#needsDrain++;
        return "needs-drain";
      }

      const baseOff = inCursor;
      inCursor += p.baseGridWords.length;
      const splatOff = inCursor;
      inCursor += p.splatWords.length;
      const sdfOff = inCursor;
      inCursor += p.sdfWords.length;

      const p0Vec4 = outCursor;
      const p1Vec4 = p0Vec4 + planeVec4;
      const p2Vec4 = p1Vec4 + planeVec4;
      outCursor += planeVec4 * 3;

      plan.push({
        req,
        slot: s,
        blocksX,
        blocksY,
        rowStrideBytes,
        rowStrideVec4,
        baseOff,
        splatOff,
        sdfOff,
        p0Vec4,
        p1Vec4,
        p2Vec4
      });
    }

    if (slot.activeCommand === null) {
      slot.activeCommand = command;
      const release = () => {
        slot.activeCommand = null;
        slot.callCursor = 0;
        slot.inWordCursor = 0;
        slot.outVec4Cursor = 0;
        if (this.#disposed && !slot.destroyed) {
          slot.paramsBuffer.destroy();
          slot.inputBuffer.destroy();
          slot.outputBuffer.destroy();
          slot.destroyed = true;
          if (this.#oprcRing === ring && ring.slots.every((s) => s.destroyed)) {
            this.#oprcRing = null;
          }
        }
      };
      command.observeSubmission({
        submitted: (done) => {
          void done.then(release, release);
        },
        aborted: release,
        failed: release
      });
    }

    const callIdx = slot.callCursor++;
    slot.inWordCursor = inCursor;
    slot.outVec4Cursor = outCursor;

    const uScratch = ring.callParamsScratch;
    const iScratch = ring.callParamsI32;
    const fScratch = ring.callParamsF32;
    uScratch.fill(0);
    const originsBaseWord = OPRC_PROCEDURAL_MAX_BATCH_TILES * 16;

    let maxWgX = 1;
    let maxWgY = 1;
    for (const entry of plan) {
      const p = entry.req.payload;
      const wgX = Math.ceil(entry.blocksX / 8);
      const wgY = Math.ceil(entry.blocksY / 8);
      if (wgX > maxWgX) maxWgX = wgX;
      if (wgY > maxWgY) maxWgY = wgY;

      const tOff = entry.slot * 16;
      uScratch[tOff] = entry.blocksX;
      uScratch[tOff + 1] = entry.blocksY;
      uScratch[tOff + 2] = entry.rowStrideVec4;
      uScratch[tOff + 3] = p.flags;
      uScratch[tOff + 4] = entry.baseOff;
      uScratch[tOff + 5] = entry.splatOff;
      uScratch[tOff + 6] = p.splatCount;
      uScratch[tOff + 7] = entry.sdfOff;
      uScratch[tOff + 8] = entry.p0Vec4;
      uScratch[tOff + 9] = entry.p1Vec4;
      uScratch[tOff + 10] = entry.p2Vec4;
      uScratch[tOff + 11] = ((p.mipLevel & 0xff) | ((p.materialSeed & 0xffffff) << 8)) >>> 0;
      fScratch[tOff + 12] = p.gritDiffuse;
      fScratch[tOff + 13] = p.gritNormal;
      fScratch[tOff + 14] = p.woodAmp;
      fScratch[tOff + 15] = p.normalGain;

      const oOff = originsBaseWord + entry.slot * 4;
      iScratch[oOff] = p.tileOriginX;
      iScratch[oOff + 1] = p.tileOriginY;
      iScratch[oOff + 2] = p.mipLevel;
      iScratch[oOff + 3] = 0;

      ring.inputScratch.set(p.baseGridWords, entry.baseOff);
      if (p.splatWords.length > 0) {
        ring.inputScratch.set(p.splatWords, entry.splatOff);
      }
      if (p.sdfWords.length > 0) {
        ring.inputScratch.set(p.sdfWords, entry.sdfOff);
      }
    }

    const dynByteOffset = callIdx * OPRC_PROCEDURAL_CALL_UNIFORM_STRIDE;
    this.#device.queue.writeBuffer(
      slot.paramsBuffer,
      dynByteOffset,
      uScratch.buffer,
      0,
      OPRC_PROCEDURAL_CALL_UNIFORM_BYTES
    );
    if (inCursor > startInWords) {
      this.#device.queue.writeBuffer(
        slot.inputBuffer,
        startInWords * 4,
        ring.inputScratch.buffer,
        startInWords * 4,
        (inCursor - startInWords) * 4
      );
    }

    const pass = beginNativeComputePass(command.gpu_encoder, 395, {
      label: "ImageTranscoder/FusedOprcProceduralBc7Bc5CS"
    });
    pass.setPipeline(ring.pipeline.requirePrepared());
    pass.setBindGroup(0, slot.bindGroup, [dynByteOffset]);
    pass.dispatchWorkgroups(maxWgX, maxWgY, plan.length);
    this.#oprcDispatches += plan.length;
    pass.end();

    const portable: Parameters<ImageTextureTranscoder["recordPortableBc"]>[1][number][] = [];
    for (const entry of plan) {
      const copyW = entry.blocksX * 4;
      const copyH = entry.blocksY * 4;
      const copies: readonly [number, ImageEncodeDestination][] = [
        [entry.p0Vec4 * 16, entry.req.destPlane0],
        [entry.p1Vec4 * 16, entry.req.destPlane1],
        [entry.p2Vec4 * 16, entry.req.destPlane2]
      ];
      for (const [byteOff, dest] of copies) {
        if (!this.#device.features.has("texture-compression-bc")) {
          portable.push({ semantic: this.#groupedBcSemantic(dest.texture.format), blocks: slot.outputBuffer,
            offset: byteOff, pitch: entry.rowStrideBytes, width: copyW, height: copyH, destination: dest });
          continue;
        }
        command.gpu_encoder.copyBufferToTexture(
          {
            buffer: slot.outputBuffer,
            offset: byteOff,
            bytesPerRow: entry.rowStrideBytes,
            rowsPerImage: entry.blocksY
          },
          {
            texture: dest.texture,
            mipLevel: dest.mip,
            origin: [dest.x, dest.y, dest.layer]
          },
          [copyW, copyH, 1]
        );
      }
    }
    this.recordPortableBc(command, portable);
    this.#records += plan.length;
    return "recorded";
  }
}

function layoutMipLevels(
  width: number,
  height: number,
  count: number,
  blockBytes: number,
  storageAlignment: number
): Level[] {
  const result: Level[] = [];
  let offset = 0;
  for (let mip = 0; mip < count; mip++) {
    offset = Math.ceil(offset / storageAlignment) * storageAlignment;
    const blocksX = Math.ceil(width / 4);
    const blocksY = Math.ceil(height / 4);
    const bytesPerRow = Math.ceil((blocksX * blockBytes) / 256) * 256;
    const bytes = bytesPerRow * blocksY;
    result.push({ srcX: 0, srcY: 0, width, height, blocksX, blocksY, offset, bytesPerRow, bytes });
    offset += bytes;
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
  }
  return result;
}

function layoutRegions(
  regions: readonly ImageEncodeRegion[],
  imageWidth: number,
  imageHeight: number,
  blockBytes: number,
  storageAlignment: number
): Level[] {
  const result: Level[] = [];
  let offset = 0;
  for (const region of regions) {
    checkedImageInteger(region.width, 1, imageWidth);
    checkedImageInteger(region.height, 1, imageHeight);
    checkedImageInteger(region.srcX, 0, imageWidth - region.width);
    checkedImageInteger(region.srcY, 0, imageHeight - region.height);
    offset = Math.ceil(offset / storageAlignment) * storageAlignment;
    const blocksX = Math.ceil(region.width / 4);
    const blocksY = Math.ceil(region.height / 4);
    const bytesPerRow = Math.ceil((blocksX * blockBytes) / 256) * 256;
    const bytes = bytesPerRow * blocksY;
    result.push({
      srcX: region.srcX,
      srcY: region.srcY,
      width: region.width,
      height: region.height,
      blocksX,
      blocksY,
      offset,
      bytesPerRow,
      bytes
    });
    offset += bytes;
  }
  return result;
}
