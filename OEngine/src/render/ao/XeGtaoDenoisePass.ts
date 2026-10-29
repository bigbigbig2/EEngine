import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { ShadeGPUCommandContext } from "../../framegraph/ShadeGPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { xeGtaoDenoiseWgsl } from "../../shaders/xegtao_denoise.js";
import type { XeGtaoPreparedFields } from "./XeGtaoPreparationPass.js";
import type { XeGtaoMainProducts } from "./XeGtaoMainPass.js";
import { XE_GTAO_DIRECTIONAL_FORMAT } from "./XeGtaoDirectionalAbi.js";

export interface XeGtaoDenoiseInputs {
  readonly prepared: XeGtaoPreparedFields;
  readonly main: XeGtaoMainProducts;
  readonly denoisePasses?: 0 | 1 | 2 | 3;
}

export interface XeGtaoDirectionalVisibility {
  /** One packed RGB8 bent direction + A8 final visibility per r32uint texel. */
  readonly directionalTexture: ResourceId;
  readonly width: number;
  readonly height: number;
}

/** Donor edge-aware filtering of visibility and direction in one packed product. */
export class XeGtaoDenoisePass {
  async preparePipelines(passes: 0 | 1 | 2 | 3): Promise<void> {
    await Promise.all([
      (passes === 0 ? this.disabledPipeline : this.finalPipeline).prepare(),
      ...(passes > 1 ? [this.intermediatePipeline.prepare()] : [])
    ]);
  }

  private readonly denoiseLayout: GPUBindGroupLayout;
  private readonly pointClamp: GPUSampler;
  private readonly intermediatePipeline: PreparedComputePipeline;
  private readonly finalPipeline: PreparedComputePipeline;
  private readonly disabledPipeline: PreparedComputePipeline;

  constructor(private readonly device: GPUDevice) {
    if (!device.features.has("texture-formats-tier1")) {
      throw new Error("XeGTAO r8unorm edges require texture-formats-tier1");
    }
    if (
      Number(device.limits.maxSampledTexturesPerShaderStage) < 3 ||
      Number(device.limits.maxStorageTexturesPerShaderStage) < 1
    ) {
      throw new RangeError("XeGTAO denoise requires three sampled textures and one storage texture");
    }
    this.pointClamp = device.createSampler({
      label: "XeGTAO/point clamp",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      minFilter: "nearest",
      magFilter: "nearest",
      mipmapFilter: "nearest"
    });
    this.denoiseLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: XE_GTAO_DIRECTIONAL_FORMAT }
        },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "non-filtering" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } }
      ]
    });
    const denoiseLayout = device.createPipelineLayout({ bindGroupLayouts: [this.denoiseLayout] });
    const pipeline = (finalApply: boolean, beta: number): PreparedComputePipeline =>
      new PreparedComputePipeline(device, {
        label: `XeGTAO/Denoise ${finalApply ? "final" : "intermediate"}`,
        layout: denoiseLayout,
        compute: {
          module: device.createShaderModule({
            code: xeGtaoDenoiseWgsl(finalApply, beta)
          }),
          entryPoint: "denoise"
        }
      });
    this.intermediatePipeline = pipeline(false, 1.2);
    this.finalPipeline = pipeline(true, 1.2);
    this.disabledPipeline = pipeline(true, 1e4);
  }

  addToGraph(graph: FrameGraph, input: XeGtaoDenoiseInputs): XeGtaoDirectionalVisibility {
    const denoisePasses = input.denoisePasses ?? 1;
    if (!Number.isInteger(denoisePasses) || denoisePasses < 0 || denoisePasses > 3) {
      throw new RangeError("XeGTAO DenoisePasses must be 0..3");
    }
    const { width, height, constants } = input.prepared;
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > Number(this.device.limits.maxTextureDimension2D) ||
      height > Number(this.device.limits.maxTextureDimension2D) ||
      Math.ceil(width / 16) > Number(this.device.limits.maxComputeWorkgroupsPerDimension) ||
      Math.ceil(height / 8) > Number(this.device.limits.maxComputeWorkgroupsPerDimension)
    ) {
      throw new RangeError("XeGTAO directional viewport exceeds texture/dispatch limits");
    }
    let source = input.main.rawAo;
    for (let index = 0; index < Math.max(1, denoisePasses); index++) {
      const final = index === Math.max(1, denoisePasses) - 1;
      const sourceId = source;
      const pipeline = final
        ? denoisePasses === 0
          ? this.disabledPipeline
          : this.finalPipeline
        : this.intermediatePipeline;
      const denoise = graph.add(
        `XeGTAO/denoise ${index + 1}${final ? " final" : ""}`,
        {},
        (_data, resources, context) => {
          const group = this.device.createBindGroup({
            layout: this.denoiseLayout,
            entries: [
              { binding: 0, resource: { buffer: resources.get(constants) as GPUBuffer } },
              { binding: 1, resource: resolveTextureView(resources.get(sourceId)) },
              { binding: 2, resource: resolveTextureView(resources.get(input.main.edges)) },
              { binding: 3, resource: resolveTextureView(resources.get(output)) },
              { binding: 4, resource: this.pointClamp },
              { binding: 5, resource: resolveTextureView(resources.get(input.prepared.normal)) }
            ]
          });
          const pass = beginNativeComputePass(context.encoder as ShadeGPUCommandContext, 131, {
            label: `XeGTAO/denoise ${index + 1}`
          });
          pass.setPipeline(pipeline.requirePrepared());
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 8));
          pass.end();
        }
      );
      denoise.read(constants);
      denoise.read(sourceId);
      denoise.read(input.main.edges);
      denoise.read(input.prepared.normal);
      const output = denoise.create(`XeGTAO/denoised directional ${index + 1}`, {
        kind: "transient_texture",
        width,
        height,
        format: XE_GTAO_DIRECTIONAL_FORMAT,
        domain: "internal-full",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      source = output;
    }
    return { directionalTexture: source, width, height };
  }
}
