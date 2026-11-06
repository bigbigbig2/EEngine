import { VSM_RECEIVER_GUIDE_WGSL } from "../../gpu/GpuVsmReceiverAbi.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { vsmSamplingWgsl } from "../../shaders/vsm_sampling.js";

export const VSM_LOW_RATE_SHADOW_WGSL = /* wgsl */ `
requires texture_formats_tier1;
struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
}
${vsmSamplingWgsl()}
${VSM_RECEIVER_GUIDE_WGSL}
@group(0) @binding(0) var guide: texture_2d<f32>;
@group(0) @binding(1) var spatial: texture_2d<u32>;
@group(0) @binding(2) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(3) var<storage, read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(0) @binding(4) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(5) var vsm_atlas_sampler: sampler_comparison;
@group(0) @binding(6) var output_visibility: texture_storage_2d<r8unorm, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(output_visibility))) { return; }
  let receiver = textureLoad(spatial, vec2i(id.xy), 0);
  var visibility = 1.0;
  if (receiver.z != VSM_INVALID_SLOT) {
    let position = textureLoad(guide, vec2i(id.xy), 0).xyz;
    let normal = vsm_unpack_normal(receiver.y);
    // Light view third row is light travel; incident Sun direction is its negative.
    let direction = -normalize(vec3f(vsm_constants.light_view[0].z,
      vsm_constants.light_view[1].z, vsm_constants.light_view[2].z));
    let incident = GpuPrimitiveTypeTable(direction, vec3f(1.0));
    visibility = vsm_sample_directional(position, normal, incident,
      vec2f(f32(receiver.w & 65535u), f32(receiver.w >> 16u)));
  }
  textureStore(output_visibility, vec2i(id.xy), vec4f(visibility));
}
`;

/** Frame-local fixed 2x2 resolve. Pool/fence ownership belongs to FrameGraph. */
export class VsmLowRateShadowPass {
  private readonly pipeline: PreparedComputePipeline;
  private readonly groups = new GpuBindGroupCache();
  private readonly sampler: GPUSampler;

  constructor(private readonly device: GPUDevice) {
    if (!device.features.has("texture-formats-tier1")) {
      throw new Error("VSM R8 storage requires texture-formats-tier1");
    }
    this.sampler = device.createSampler({
      label: "VSM/reverse-Z hardware PCF",
      compare: "greater-equal",
      minFilter: "linear",
      magFilter: "linear",
    });
    this.pipeline = new PreparedComputePipeline(device, {
      label: "VSM/fixed low-rate shadow resolve",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: VSM_LOW_RATE_SHADOW_WGSL }),
        entryPoint: "main",
      },
    });
  }

  preparePipelines(): Promise<void> {
    return this.pipeline.prepare();
  }

  addToGraph(
    graph: FrameGraph,
    input: {
      width: number;
      height: number;
      guide: ResourceId;
      spatial: ResourceId;
      constants: ResourceId;
      descriptors: ResourceId;
      atlas: ResourceId;
      contentVersion: ResourceId;
      descriptorBytes: number;
    },
  ): ResourceId {
    const pass = graph.add("VSM/fixed low-rate shadow resolve", input, (data, resources, context) => {
      const pipeline = this.pipeline.requirePrepared();
      const group = this.groups.create(this.device, {
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: resolveTextureView(resources.get(data.guide)) },
          { binding: 1, resource: resolveTextureView(resources.get(data.spatial)) },
          { binding: 2, resource: { buffer: resources.get(data.constants) as GPUBuffer } },
          {
            binding: 3,
            resource: {
              buffer: resources.get(data.descriptors) as GPUBuffer,
              offset: 0,
              size: data.descriptorBytes,
            },
          },
          { binding: 4, resource: resolveTextureView(resources.get(data.atlas)) },
          { binding: 5, resource: this.sampler },
          { binding: 6, resource: resolveTextureView(resources.get(output)) },
        ],
      });
      const compute = beginNativeComputePass(context.encoder as GPUCommandContext, 211, {
        label: "VSM/fixed low-rate shadow resolve",
      });
      compute.setPipeline(pipeline);
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(
        Math.ceil(Math.ceil(data.width / 2) / 8),
        Math.ceil(Math.ceil(data.height / 2) / 8),
      );
      compute.end();
    });
    for (const id of [
      input.guide,
      input.spatial,
      input.constants,
      input.descriptors,
      input.atlas,
      input.contentVersion,
    ]) {
      pass.read(id);
    }
    const output = pass.create("VSM/low-rate visibility", {
      kind: "transient_texture",
      width: Math.ceil(input.width / 2),
      height: Math.ceil(input.height / 2),
      format: "r8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    return output;
  }

  destroy(): void {
    this.groups.clear();
  }
}
