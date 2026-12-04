import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { AO_MODES, AO_PROFILES, type AmbientOcclusionMode } from "./AmbientOcclusionSettings.js";
import type { XeGtaoPreparedFields } from "./XeGtaoPreparationPass.js";
import type { XeGtaoMainProducts } from "./XeGtaoMainPass.js";
import type { XeGtaoTemporal, XeGtaoTemporalBinder } from "./XeGtaoTemporal.js";
import { xeGtaoFilterWgsl } from "../../shaders/xegtao/xegtao_filter.js";

/** Fixed geometry filters and full-resolution reconstruction; scalar temporal
 * ownership is supplied by the current View, never kept by this device pass. */
export class XeGtaoFilterPass {
  private readonly layouts = new Map<string, GPUBindGroupLayout>();
  private readonly pipelines = new Map<string, PreparedComputePipeline>();
  private readonly bindGroups = new GpuBindGroupCache();
  constructor(private readonly device: GPUDevice) {
    if (device.limits.maxComputeWorkgroupStorageSize < 3200) {
      throw new RangeError("XeGTAO V3 filter needs 3200 bytes of shared workgroup storage");
    }
    for (const mode of AO_MODES) {
      for (const resolve of [false, true]) {
        const profile = AO_PROFILES[mode];
        if (!resolve && profile.filters === 0) {
          continue;
        }
        const key = `${mode}/${resolve}`;
        const layout = device.createBindGroupLayout({
          label: `XeGTAO/${key}`,
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
            {
              binding: 1,
              visibility: GPUShaderStage.COMPUTE,
              texture: { sampleType: profile.directional ? "uint" : "float" }
            },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
            {
              binding: 3,
              visibility: GPUShaderStage.COMPUTE,
              storageTexture: { access: "write-only", format: resolve ? profile.format : profile.rawFormat }
            },
            ...(resolve
              ? [
                  {
                    binding: 4,
                    visibility: GPUShaderStage.COMPUTE,
                    texture: { sampleType: "depth" as const }
                  }
                ]
              : [])
          ]
        });
        this.layouts.set(key, layout);
        this.pipelines.set(
          key,
          new PreparedComputePipeline(device, {
            label: `XeGTAO/${resolve ? "Resolve" : "Filter"}/${mode}`,
            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: {
              module: device.createShaderModule({ code: xeGtaoFilterWgsl(mode, resolve) }),
              entryPoint: "main"
            }
          })
        );
      }
    }
  }
  async preparePipelines(mode: AmbientOcclusionMode): Promise<void> {
    await Promise.all([
      this.pipelines.get(`${mode}/true`)!.prepare(),
      ...(AO_PROFILES[mode].filters > 0 ? [this.pipelines.get(`${mode}/false`)!.prepare()] : [])
    ]);
  }
  addToGraph(
    graph: FrameGraph,
    input: {
      prepared: XeGtaoPreparedFields;
      main: XeGtaoMainProducts;
      temporal?: {
        owner: XeGtaoTemporal;
        bind: XeGtaoTemporalBinder;
        visibility: ResourceId;
        instances: ResourceId;
        work: ResourceId;
        seedView: ResourceId;
      };
    }
  ): {
    texture: ResourceId;
    width: number;
    height: number;
    spatial: ResourceId;
    temporal: ResourceId;
  } {
    const { prepared, main } = input;
    for (const extent of [prepared.width, prepared.height, main.workWidth, main.workHeight]) {
      if (
        !Number.isSafeInteger(extent) ||
        extent < 1 ||
        extent > this.device.limits.maxTextureDimension2D ||
        Math.ceil(extent / 8) > this.device.limits.maxComputeWorkgroupsPerDimension
      ) {
        throw new RangeError("XeGTAO V3 filter/resolve extent exceeds texture or dispatch capacity");
      }
    }
    const profile = AO_PROFILES[main.mode];
    let source = main.rawAo;
    let temporal = source;
    if (!profile.directional && input.temporal) {
      const history = input.temporal;
      temporal = history.owner.addToGraph(
        graph,
        {
          prepared,
          main,
          signal: source,
          visibility: history.visibility,
          instances: history.instances,
          work: history.work,
          seedView: history.seedView
        },
        history.bind
      );
      source = temporal;
    }
    let spatial = source;
    for (let stage = 0; stage <= profile.filters; stage++) {
      const resolve = stage === profile.filters;
      if (resolve) {
        spatial = source;
      }
      const sourceId = source;
      const key = `${main.mode}/${resolve}`;
      const width = resolve ? prepared.width : main.workWidth;
      const height = resolve ? prepared.height : main.workHeight;
      const pass = graph.add(
        `XeGTAO/${resolve ? "Resolve" : `Filter ${stage + 1}`}/${main.mode}`,
        {},
        (_data, resources, context) => {
          const group = this.bindGroups.create(this.device, {
            layout: this.layouts.get(key)!,
            entries: [
              { binding: 0, resource: { buffer: resources.get(prepared.constants) as GPUBuffer } },
              { binding: 1, resource: resolveTextureView(resources.get(sourceId)) },
              { binding: 2, resource: resolveTextureView(resources.get(main.guide)) },
              { binding: 3, resource: resolveTextureView(resources.get(output)) },
              ...(resolve
                ? [{ binding: 4, resource: resolveTextureView(resources.get(prepared.depth)) }]
                : [])
            ]
          });
          const encoder = beginNativeComputePass(context.encoder as GPUCommandContext, resolve ? 132 : 131, {
            label: `XeGTAO/${resolve ? "Resolve" : "Filter"}/${main.mode}`
          });
          encoder.setPipeline(this.pipelines.get(key)!.requirePrepared());
          encoder.setBindGroup(0, group);
          encoder.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
          encoder.end();
        }
      );
      pass.read(prepared.constants);
      pass.read(sourceId);
      pass.read(main.guide);
      if (resolve) {
        pass.read(prepared.depth);
      }
      const output = pass.create(`XeGTAO/${resolve ? "final AO" : "filtered AO"}`, {
        kind: "transient_texture",
        width,
        height,
        format: resolve ? profile.format : profile.rawFormat,
        domain: resolve || profile.rate === 1 ? "internal-full" : "internal-half",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      source = output;
    }
    return { texture: source, width: prepared.width, height: prepared.height, spatial, temporal };
  }
}
