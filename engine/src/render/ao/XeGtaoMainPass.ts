import { XE_GTAO_WORK_GUIDE_FORMAT } from "./XeGtaoDirectionalAbi.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { xeGtaoMainWgsl } from "../../shaders/xegtao/xegtao_main.js";
import type { XeGtaoPreparedFields } from "./XeGtaoPreparationPass.js";
import { buildXeGtaoHilbertLut } from "./XeGtaoNoise.js";
import { AO_MODES, AO_PROFILES, type AmbientOcclusionMode } from "./AmbientOcclusionSettings.js";

export interface XeGtaoMainInputs {
  readonly prepared: XeGtaoPreparedFields;
  readonly mode: AmbientOcclusionMode;
}

export interface XeGtaoMainProducts {
  /** Linear scalar R16F or packed bent RGB8/visibility A8. */
  readonly rawAo: ResourceId;
  /** RGBA32Uint work guide: exact full pixel, view-depth bits, packed normal, edges+valid. */
  readonly guide: ResourceId;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly mode: AmbientOcclusionMode;
}

/** Fixed V3 scalar/directional profiles sharing one device-period Hilbert LUT. */
export class XeGtaoMainPass {
  async preparePipelines(mode: AmbientOcclusionMode): Promise<void> {
    await this.pipelines[mode].prepare();
  }

  private readonly layouts: Record<AmbientOcclusionMode, GPUBindGroupLayout>;
  private readonly pipelines: Readonly<Record<AmbientOcclusionMode, PreparedComputePipeline>>;
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly hilbertLut: GPUTexture;

  constructor(private readonly device: GPUDevice) {
    if (!device.features.has("texture-formats-tier1")) {
      throw new Error("XeGTAO r8unorm storage outputs require texture-formats-tier1");
    }
    if (
      Number(device.limits.maxStorageTexturesPerShaderStage) < 2 ||
      Number(device.limits.maxSampledTexturesPerShaderStage) < 3
    ) {
      throw new RangeError("XeGTAO MainPass requires two storage and three sampled textures");
    }
    this.hilbertLut = device.createTexture({
      label: "XeGTAO/Hilbert 64x64",
      size: { width: 64, height: 64 },
      format: "r32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    device.queue.writeTexture(
      { texture: this.hilbertLut },
      buildXeGtaoHilbertLut().buffer as ArrayBuffer,
      { bytesPerRow: 64 * 4, rowsPerImage: 64 },
      { width: 64, height: 64 }
    );
    const sampled = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType }
    });
    const storage = (binding: number, format: GPUTextureFormat): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format }
    });
    this.layouts = Object.fromEntries(
      AO_MODES.map((mode) => [
        mode,
        device.createBindGroupLayout({
          label: "XeGTAO/Main directional layout",
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            sampled(1, "depth"),
            sampled(3, "unfilterable-float"),
            sampled(4, "uint"),
            storage(5, AO_PROFILES[mode].rawFormat),
            storage(6, XE_GTAO_WORK_GUIDE_FORMAT)
          ]
        })
      ])
    ) as Record<AmbientOcclusionMode, GPUBindGroupLayout>;
    const pipeline = (mode: AmbientOcclusionMode): PreparedComputePipeline =>
      new PreparedComputePipeline(device, {
        label: `XeGTAO/Main ${mode}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.layouts[mode]] }),
        compute: {
          module: device.createShaderModule({
            label: `XeGTAO/Main ${mode} WGSL`,
            code: xeGtaoMainWgsl(mode)
          }),
          entryPoint: "main"
        }
      });
    this.pipelines = Object.fromEntries(AO_MODES.map((mode) => [mode, pipeline(mode)])) as Record<
      AmbientOcclusionMode,
      PreparedComputePipeline
    >;
  }

  addToGraph(graph: FrameGraph, input: XeGtaoMainInputs): XeGtaoMainProducts {
    const { width, height, depth } = input.prepared;
    const mode = input.mode;
    const profile = AO_PROFILES[mode];
    const workWidth = Math.ceil(width / profile.rate);
    const workHeight = Math.ceil(height / profile.rate);
    if (
      !Number.isSafeInteger(width) ||
      width < 1 ||
      !Number.isSafeInteger(height) ||
      height < 1 ||
      width > Number(this.device.limits.maxTextureDimension2D) ||
      height > Number(this.device.limits.maxTextureDimension2D) ||
      Math.ceil(width / 8) > Number(this.device.limits.maxComputeWorkgroupsPerDimension) ||
      Math.ceil(height / 8) > Number(this.device.limits.maxComputeWorkgroupsPerDimension)
    ) {
      throw new RangeError("XeGTAO MainPass viewport is outside device limits");
    }
    const lut = graph.import_resource(
      "XeGTAO/Hilbert 64x64",
      { kind: "imported", label: "XeGTAO/Hilbert 64x64" },
      this.hilbertLut
    );
    const pass = graph.add(`XeGTAO/Main ${mode}`, {}, (_data, resources, context) => {
      const prepared = input.prepared;
      const group = this.bindGroups.create(this.device, {
        label: `XeGTAO/Main ${mode} bindings`,
        layout: this.layouts[mode],
        entries: [
          { binding: 0, resource: { buffer: resources.get(prepared.constants) as GPUBuffer } },
          { binding: 1, resource: resolveTextureView(resources.get(depth)) },
          { binding: 3, resource: resolveTextureView(resources.get(prepared.viewDepth)) },
          { binding: 4, resource: resolveTextureView(resources.get(lut)) },
          { binding: 5, resource: resolveTextureView(resources.get(rawAo)) },
          { binding: 6, resource: resolveTextureView(resources.get(guide)) }
        ]
      });
      const command = context.encoder as GPUCommandContext;
      const encoder = beginNativeComputePass(command, 133, { label: `XeGTAO/Main ${mode}` });
      encoder.setPipeline(this.pipelines[mode].requirePrepared());
      encoder.setBindGroup(0, group);
      encoder.dispatchWorkgroups(Math.ceil(workWidth / 8), Math.ceil(workHeight / 8));
      encoder.end();
    });
    pass.read(depth);
    pass.read(input.prepared.constants);
    pass.read(input.prepared.viewDepth);
    pass.read(lut);
    const descriptor = (format: GPUTextureFormat) => ({
      kind: "transient_texture" as const,
      width: workWidth,
      height: workHeight,
      format,
      domain: profile.rate === 1 ? ("internal-full" as const) : ("internal-half" as const),
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    const rawAo = pass.create("XeGTAO/raw AO", descriptor(profile.rawFormat));
    const guide = pass.create("XeGTAO/work guide", descriptor(XE_GTAO_WORK_GUIDE_FORMAT));
    return { rawAo, guide, workWidth, workHeight, mode };
  }

  destroy(): void {
    this.bindGroups.clear();
    this.hilbertLut.destroy();
  }
}
