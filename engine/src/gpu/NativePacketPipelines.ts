import type { GraphicsContext } from "./GraphicsContext.js";
import type { GpuNativeMaterialPublication } from "./GpuNativeMaterialPublication.js";
import {
  nativePacketVisibilityShader,
  type NativePacketVisibilityShader
} from "../shaders/native/native_packet_visibility.js";

export function nativePacketPipelineDescriptor(shader: NativePacketVisibilityShader, cullMode: GPUCullMode) {
  const module = { code: shader.source };
  return {
    layout: { bindGroupLayouts: shader.groups.map((entries) => ({ entries })) },
    vertex: { module, entryPoint: shader.vertexEntryPoint },
    fragment: {
      module,
      entryPoint: shader.fragmentEntryPoint,
      targets: [{ format: "rg32uint" as GPUTextureFormat }]
    },
    primitive: {
      topology: "triangle-list" as GPUPrimitiveTopology,
      cullMode,
      frontFace: "ccw" as GPUFrontFace
    },
    depthStencil: {
      format: "depth32float" as GPUTextureFormat,
      depthWriteEnabled: true,
      depthCompare: "greater" as GPUCompareFunction
    }
  };
}
/** GI P3-S1 card capture: three rgba8unorm card atlases (albedo, normal+depth, emissive),
 * reverse-Z depth32float like the main packet raster, no blending. */
export const GI_CARD_CAPTURE_COLOR_FORMATS = Object.freeze([
  "rgba8unorm",
  "rgba8unorm",
  "rgba8unorm"
] as const satisfies readonly GPUTextureFormat[]);

/** Card capture depth: same reverse-Z depth32float as the packet raster pipelines. */
export const GI_CARD_CAPTURE_DEPTH_FORMAT = "depth32float" satisfies GPUTextureFormat;

export function nativeCapturePipelineDescriptor(shader: NativePacketVisibilityShader, cullMode: GPUCullMode) {
  const base = nativePacketPipelineDescriptor(shader, cullMode);
  return {
    ...base,
    fragment: {
      ...base.fragment,
      targets: GI_CARD_CAPTURE_COLOR_FORMATS.map((format) => ({ format: format as GPUTextureFormat }))
    }
  };
}

export async function prepareNativePacketPipelines(
  graphics: GraphicsContext,
  publication: GpuNativeMaterialPublication
): Promise<void> {
  const jobs: Promise<unknown>[] = [];
  if (graphics.foliage.sampling === "fast" && publication.rasterClasses.some((route) => route.hashed)) {
    await graphics.foliageNoise.prepare();
  }
  for (const route of publication.rasterClasses) {
    const shader = nativePacketVisibilityShader(
      route.program,
      route.layoutEntries,
      4,
      !graphics.device.features.has("primitive-index" as GPUFeatureName),
      undefined,
      route.hashed,
      graphics.foliage.sampling
    );
    for (const side of [0, 1] as const) {
      if ((route.sides & (1 << side)) === 0) continue;
      jobs.push(
        graphics.render_pipelines.prepare(
          nativePacketPipelineDescriptor(shader, side ? "none" : "back")
        )
      );
    }
  }
  await Promise.all(jobs);
}
