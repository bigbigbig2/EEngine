import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { ShadeGPUCommandContext } from "../../framegraph/ShadeGPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { xeGtaoMainWgsl, type XeGtaoQuality } from "../../shaders/xegtao_main.js";
import type { XeGtaoPreparedFields } from "./XeGtaoPreparationPass.js";
import { buildXeGtaoHilbertLut } from "./XeGtaoNoise.js";
import { XE_GTAO_DIRECTIONAL_FORMAT } from "./XeGtaoDirectionalAbi.js";

export interface XeGtaoMainInputs {
  readonly prepared: XeGtaoPreparedFields;
  readonly quality?: XeGtaoQuality;
}

export interface XeGtaoMainProducts {
  /** Packed RGB8 bent direction + A8 working visibility / 1.5. */
  readonly rawAo: ResourceId;
  /** L/R/T/B 2-bit edge strengths packed in an r8unorm texel.
   * Denoise recovers the source byte with round(textureLoad(...).x * 255). */
  readonly edges: ResourceId;
}

/** Complete directional source profiles sharing one device-period Hilbert LUT. */
export class XeGtaoMainPass {
  async preparePipelines(quality: XeGtaoQuality): Promise<void> {
    await this.pipelines[quality].prepare();
  }

  private readonly layout: GPUBindGroupLayout;
  private readonly pipelines: Readonly<Record<XeGtaoQuality, PreparedComputePipeline>>;
  private readonly hilbertLut: GPUTexture;
  private readonly pointClamp: GPUSampler;

  constructor(private readonly device: GPUDevice) {
    if (!device.features.has("texture-formats-tier1")) {
      throw new Error("XeGTAO r8unorm storage outputs require texture-formats-tier1");
    }
    if (
      Number(device.limits.maxStorageTexturesPerShaderStage) < 2 ||
      Number(device.limits.maxSampledTexturesPerShaderStage) < 4
    ) {
      throw new RangeError("XeGTAO MainPass requires two storage and four sampled textures");
    }
    this.pointClamp = device.createSampler({
      label: "XeGTAO/Main depth point clamp",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      minFilter: "nearest",
      magFilter: "nearest",
      mipmapFilter: "nearest"
    });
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
    this.layout = device.createBindGroupLayout({
      label: "XeGTAO/Main directional layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        sampled(1, "depth"),
        sampled(2, "uint"),
        sampled(3, "unfilterable-float"),
        sampled(4, "uint"),
        storage(5, XE_GTAO_DIRECTIONAL_FORMAT),
        storage(6, "r8unorm"),
        { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "non-filtering" } }
      ]
    });
    const pipeline = (quality: XeGtaoQuality): PreparedComputePipeline =>
      new PreparedComputePipeline(device, {
        label: `XeGTAO/Main directional ${quality}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
        compute: {
          module: device.createShaderModule({
            label: `XeGTAO/Main directional ${quality} WGSL`,
            code: xeGtaoMainWgsl(quality)
          }),
          entryPoint: "main"
        }
      });
    this.pipelines = { medium: pipeline("medium"), high: pipeline("high"), ultra: pipeline("ultra") };
  }

  addToGraph(graph: FrameGraph, input: XeGtaoMainInputs): XeGtaoMainProducts {
    const { width, height, depth } = input.prepared;
    const quality = input.quality ?? "high";
    if (quality !== "medium" && quality !== "high" && quality !== "ultra") {
      throw new RangeError("XeGTAO directional quality must be medium, high or ultra");
    }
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
    const pass = graph.add(`XeGTAO/Main directional ${quality}`, {}, (_data, resources, context) => {
      const prepared = input.prepared;
      const group = this.device.createBindGroup({
        label: `XeGTAO/Main ${quality} bindings`,
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: resources.get(prepared.constants) as GPUBuffer } },
          { binding: 1, resource: resolveTextureView(resources.get(depth)) },
          { binding: 2, resource: resolveTextureView(resources.get(prepared.normal)) },
          { binding: 3, resource: resolveTextureView(resources.get(prepared.viewDepth)) },
          { binding: 4, resource: resolveTextureView(resources.get(lut)) },
          { binding: 5, resource: resolveTextureView(resources.get(rawAo)) },
          { binding: 6, resource: resolveTextureView(resources.get(edges)) },
          { binding: 7, resource: this.pointClamp }
        ]
      });
      const command = context.encoder as ShadeGPUCommandContext;
      const encoder = beginNativeComputePass(command, 133, { label: `XeGTAO/Main directional ${quality}` });
      encoder.setPipeline(this.pipelines[quality].requirePrepared());
      encoder.setBindGroup(0, group);
      encoder.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      encoder.end();
    });
    pass.read(depth);
    pass.read(input.prepared.constants);
    pass.read(input.prepared.normal);
    pass.read(input.prepared.viewDepth);
    pass.read(lut);
    const descriptor = (format: GPUTextureFormat) => ({
      kind: "transient_texture" as const,
      width,
      height,
      format,
      domain: "internal-full" as const,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    const rawAo = pass.create("XeGTAO/raw directional AO", descriptor(XE_GTAO_DIRECTIONAL_FORMAT));
    const edges = pass.create("XeGTAO/packed edges", descriptor("r8unorm"));
    return { rawAo, edges };
  }

  destroy(): void {
    this.hilbertLut.destroy();
  }
}
