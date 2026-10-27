import { counterByteOffset } from "../../debug/GpuFrameCounters.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ShadeGPUCommandContext } from "../../framegraph/ShadeGPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { CachedComputePipelineDescriptor } from "../../gpu/GPUDescriptorCaches.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { resolveTextureView } from "../RenderTargetViews.js";

export const VISIBILITY_COUNTER_WORKGROUP_SIZE = 8;
const WORKGROUP_ELEMENT_COUNT = VISIBILITY_COUNTER_WORKGROUP_SIZE * VISIBILITY_COUNTER_WORKGROUP_SIZE;
const EMPTY_PIXEL_INDEX = counterByteOffset("emptyVisibilityPixels") / 4;
const INVALID_KEY_INDEX = counterByteOffset("invalidVisibilityKeys") / 4;
const GEOMETRY_VISIBLE_PIXEL_INDEX = counterByteOffset("geometryVisiblePixels") / 4;

export const VISIBILITY_COUNTER_WGSL = /* wgsl */ `
${GPU_VISIBILITY_KEY_WGSL}

@group(0) @binding(0) var visibility_values: texture_2d<u32>;
@group(0) @binding(1) var<storage, read_write>
  frame_counters: array<atomic<u32>>;

var<workgroup> local_counts: array<vec3u, ${WORKGROUP_ELEMENT_COUNT}>;

fn classify_visibility(value: u32) -> vec3u {
  if (oengine_visibility_key_is_empty(value)) {
    return vec3u(0u, 1u, 0u);
  }
  if (!oengine_visibility_key_is_valid(value)) {
    return vec3u(0u, 0u, 1u);
  }
  return vec3u(1u, 0u, 0u);
}

fn count_visibility(
  global_id: vec3u,
  local_index: u32
) {
  let dimensions = textureDimensions(visibility_values);
  var pixel_counts = vec3u(0u);
  if (global_id.x < dimensions.x && global_id.y < dimensions.y) {
    let value = textureLoad(visibility_values, vec2i(global_id.xy), 0).r;
    pixel_counts = classify_visibility(value);
  }
  local_counts[local_index] = pixel_counts;
  workgroupBarrier();

  var stride = ${WORKGROUP_ELEMENT_COUNT / 2}u;
  loop {
    if (stride == 0u) { break; }
    if (local_index < stride) {
      local_counts[local_index] += local_counts[local_index + stride];
    }
    workgroupBarrier();
    stride = stride >> 1u;
  }

  if (local_index == 0u) {
    atomicAdd(&frame_counters[${GEOMETRY_VISIBLE_PIXEL_INDEX}u], local_counts[0].x);
    atomicAdd(&frame_counters[${EMPTY_PIXEL_INDEX}u], local_counts[0].y);
    atomicAdd(&frame_counters[${INVALID_KEY_INDEX}u], local_counts[0].z);
  }
}

@compute @workgroup_size(${VISIBILITY_COUNTER_WORKGROUP_SIZE}, ${VISIBILITY_COUNTER_WORKGROUP_SIZE})
fn count_visibility_keys(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(local_invocation_index) local_index: u32
) {
  count_visibility(global_id, local_index);
}
`;

const VISIBILITY_COUNTER_LAYOUT: GPUBindGroupLayoutDescriptor = {
  label: "R0 visibility counters/group0",
  entries: [
    {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: "uint", viewDimension: "2d" }
    },
    {
      binding: 1,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage" }
    }
  ]
};

const VISIBILITY_COUNTER_PIPELINE: CachedComputePipelineDescriptor = {
  label: "DevTools/VisibilityKey shape reduction",
  layout: {
    label: "DevTools/VisibilityKey shape reduction/layout",
    bindGroupLayouts: [VISIBILITY_COUNTER_LAYOUT]
  },
  compute: {
    module: {
      label: "DevTools/VisibilityKey shape reduction",
      code: VISIBILITY_COUNTER_WGSL
    },
    entryPoint: "count_visibility_keys"
  }
};

export class VisibilityCounterPass {
  async preparePipelines(graphics: GraphicsContext): Promise<void> {
    await graphics.compute_pipelines.prepare(VISIBILITY_COUNTER_PIPELINE);
  }
  addToGraph(
    graph: FrameGraph,
    size: { width: number; height: number },
    inputs: { visibility: ResourceId; counters: ResourceId }
  ): ResourceId {
    const dispatch = visibilityCounterDispatchSize(size.width, size.height);
    const builder = graph.add(
      "DevTools/VisibilityKey shape reduction",
      { dispatch, width: size.width, height: size.height },
      (data, resources, context) => {
        const command = requireCommandContext(context.encoder);
        if (!command.diagnostics?.visibilityCountersEnabled) {
          return;
        }
        visibilityCounterDispatchSize(
          data.width,
          data.height,
          command.device.limits.maxComputeWorkgroupsPerDimension
        );
        const texture = requireFullVisibilityTexture(
          resources.get(inputs.visibility),
          data.width,
          data.height
        );
        const counters = resolveBuffer(resources.get(inputs.counters));
        if (counters !== command.diagnostics.owner.counterBuffer) {
          throw new Error("Visibility diagnostics must write the attempt-owned counter buffer");
        }
        const pass = command.constructComputePass(
          {
            prepared: true,
            label: "DevTools/VisibilityKey shape reduction",
            pipeline: VISIBILITY_COUNTER_PIPELINE,
            bindings: [[resolveTextureView(texture), { buffer: counters }]]
          },
          225
        );
        pass.dispatchWorkgroups(data.dispatch[0], data.dispatch[1], 1);
        pass.end();
        command.diagnostics.visibilityProduced();
      }
    );
    builder.read(inputs.visibility);
    const nextCounters = builder.write(inputs.counters);
    builder.make_side_effect();
    return nextCounters;
  }
}

export function visibilityCounterDispatchSize(
  width: number,
  height: number,
  maxWorkgroupsPerDimension = 65535
): [number, number] {
  assertPositiveInteger(width, "width");
  assertPositiveInteger(height, "height");
  assertPositiveInteger(maxWorkgroupsPerDimension, "maxWorkgroupsPerDimension");
  if (!Number.isSafeInteger(width * height) || width * height > 0xffffffff) {
    throw new RangeError("Visibility pixel count exceeds the u32 counter capacity");
  }
  const dispatch: [number, number] = [
    Math.ceil(width / VISIBILITY_COUNTER_WORKGROUP_SIZE),
    Math.ceil(height / VISIBILITY_COUNTER_WORKGROUP_SIZE)
  ];
  if (dispatch[0] > maxWorkgroupsPerDimension || dispatch[1] > maxWorkgroupsPerDimension) {
    throw new RangeError("Visibility reduction exceeds the device dispatch dimensions");
  }
  return dispatch;
}

function requireCommandContext(value: unknown): ShadeGPUCommandContext {
  if (
    value &&
    typeof value === "object" &&
    "isGPUCommandContext" in value &&
    (value as { isGPUCommandContext?: unknown }).isGPUCommandContext === true
  ) {
    return value as ShadeGPUCommandContext;
  }
  throw new Error("VisibilityCounterPass requires ShadeGPUCommandContext");
}

function resolveBuffer(value: unknown): GPUBuffer {
  if (value && typeof value === "object" && "size" in value && "usage" in value) {
    return value as GPUBuffer;
  }
  throw new Error("VisibilityCounterPass expected a GPUBuffer");
}

function requireFullVisibilityTexture(value: unknown, width: number, height: number): GPUTexture {
  const context = value as { isGPUTextureContext?: boolean; gpu_texture?: GPUTexture } | null;
  const texture = (context?.isGPUTextureContext ? context.gpu_texture : value) as GPUTexture | null;
  if (
    !texture ||
    texture.width !== width ||
    texture.height !== height ||
    texture.format !== "r32uint" ||
    texture.dimension !== "2d" ||
    texture.depthOrArrayLayers !== 1 ||
    texture.mipLevelCount !== 1 ||
    texture.sampleCount !== 1 ||
    (texture.usage & GPUTextureUsage.TEXTURE_BINDING) === 0
  ) {
    throw new Error("Visibility reduction requires the complete internal-resolution R32Uint texture");
  }
  return texture;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}
