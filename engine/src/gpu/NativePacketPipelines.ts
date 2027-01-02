import type { GraphicsContext } from "./GraphicsContext.js";
import type { GpuNativeMaterialPublication } from "./GpuNativeMaterialPublication.js";
import { activeGeometryBankCount } from "./GeometryProductBytePool.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_FORMAT
} from "./FinalPixelAbi.js";
import {
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT,
  OPAQUE_DEFERRED_RT3_AUX_FORMAT
} from "../shaders/deferred_surface_read.js";
import {
  nativePacketMrtShader,
  nativePacketUniversalVtFeedbackShader,
  nativePacketVisibilityShader,
  nativePacketVtFeedbackShader,
  nativeWindVelocityShader,
  type NativePacketVisibilityShader
} from "../shaders/native/native_packet_visibility.js";
import { detectWebGpuGeometryCapabilities } from "../shaders/subgroup_primitives.js";
import { assertFragmentShaderEarlyZCompliant } from "../primitives/PrimaryVisibilityAndFeedback.js";

function packetPipelineLayout(shader: NativePacketVisibilityShader) {
  return {
    bindGroupLayouts: shader.groups.map((entries) => ({ entries })),
    ...(shader.immediateSize !== undefined ? { immediateSize: shader.immediateSize } : {})
  };
}

export function nativePacketPipelineDescriptor(shader: NativePacketVisibilityShader, cullMode: GPUCullMode) {
  const label = `NativePacket/Visibility/${cullMode}`;
  assertFragmentShaderEarlyZCompliant(label, shader.source);
  const module = { code: shader.source };
  return {
    label,
    layout: packetPipelineLayout(shader),
    vertex: { module, entryPoint: shader.vertexEntryPoint },
    fragment: {
      module,
      entryPoint: shader.fragmentEntryPoint,
      targets: [
        { format: "rg32uint" as GPUTextureFormat },
        { format: NATIVE_TEMPORAL_IDENTITY_FORMAT as GPUTextureFormat }
      ]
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

export function nativePacketDepthIdPipelineDescriptor(
  shader: NativePacketVisibilityShader,
  cullMode: GPUCullMode
) {
  const label = `NativePacket/DepthId/${cullMode}`;
  assertFragmentShaderEarlyZCompliant(label, shader.source);
  const module = { code: shader.source };
  return {
    label,
    layout: packetPipelineLayout(shader),
    vertex: { module, entryPoint: shader.vertexEntryPoint },
    fragment: {
      module,
      entryPoint: shader.fragmentEntryPoint,
      targets: [
        { format: "rg32uint" as GPUTextureFormat },
        { format: NATIVE_TEMPORAL_IDENTITY_FORMAT as GPUTextureFormat }
      ]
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

export function nativePacketMrtPipelineDescriptor(
  shader: NativePacketVisibilityShader,
  cullMode: GPUCullMode,
  withRt3Aux = false
) {
  const label = `NativePacket/MRT/${cullMode}${withRt3Aux ? "/rt3" : ""}`;
  const module = { code: shader.source };
  const targets: GPUColorTargetState[] = [
    { format: OPAQUE_DEFERRED_RT0_FORMAT as GPUTextureFormat },
    { format: OPAQUE_DEFERRED_RT1_FORMAT as GPUTextureFormat },
    { format: OPAQUE_DEFERRED_RT2_FORMAT as GPUTextureFormat },
    ...(withRt3Aux
      ? [
          {
            format: OPAQUE_DEFERRED_RT3_AUX_FORMAT as GPUTextureFormat,
            ...(shader.hasRt3Aux ? {} : { writeMask: 0 })
          }
        ]
      : [])
  ];
  return {
    label,
    layout: packetPipelineLayout(shader),
    vertex: { module, entryPoint: shader.vertexEntryPoint },
    fragment: {
      module,
      entryPoint: shader.fragmentEntryPoint,
      ...(shader.fragmentConstants ? { constants: { ...shader.fragmentConstants } } : {}),
      // 3 MRT targets (`RT0..RT2`, 16 B) or 4 MRT targets (`+RT3_AUX r32uint`, 20 B <= 32 B WebGPU Core, 0 UAV).
      targets
    },
    primitive: {
      topology: "triangle-list" as GPUPrimitiveTopology,
      cullMode,
      frontFace: "ccw" as GPUFrontFace
    },
    depthStencil: {
      format: "depth32float" as GPUTextureFormat,
      depthWriteEnabled: false,
      depthCompare: "equal" as GPUCompareFunction
    }
  };
}

export function nativePacketVtFeedbackPipelineDescriptor(
  shader: NativePacketVisibilityShader,
  cullMode: GPUCullMode,
  masked = false
) {
  const label = `NativePacket/VtFeedback/${masked ? "masked" : "opaque"}/${cullMode}`;
  assertFragmentShaderEarlyZCompliant(label, shader.source);
  const module = { code: shader.source };
  return {
    label,
    layout: packetPipelineLayout(shader),
    vertex: { module, entryPoint: shader.vertexEntryPoint },
    fragment: {
      module,
      entryPoint: shader.fragmentEntryPoint,
      targets: [{ format: "rgba32uint" as GPUTextureFormat }]
    },
    primitive: {
      topology: "triangle-list" as GPUPrimitiveTopology,
      cullMode,
      frontFace: "ccw" as GPUFrontFace
    },
    depthStencil: {
      format: "depth32float" as GPUTextureFormat,
      depthWriteEnabled: !masked,
      depthCompare: "greater" as GPUCompareFunction
    }
  };
}

export function nativeWindVelocityPipelineDescriptor(
  shader: NativePacketVisibilityShader,
  cullMode: GPUCullMode
) {
  const label = `NativePacket/WindVelocity/${cullMode}`;
  assertFragmentShaderEarlyZCompliant(label, shader.source);
  const module = { code: shader.source };
  return {
    label,
    layout: packetPipelineLayout(shader),
    vertex: { module, entryPoint: shader.vertexEntryPoint },
    fragment: {
      module,
      entryPoint: shader.fragmentEntryPoint,
      targets: [{ format: NATIVE_TEMPORAL_SEED_FORMAT as GPUTextureFormat }]
    },
    primitive: {
      topology: "triangle-list" as GPUPrimitiveTopology,
      cullMode,
      frontFace: "ccw" as GPUFrontFace
    },
    depthStencil: {
      format: "depth32float" as GPUTextureFormat,
      depthWriteEnabled: false,
      depthCompare: "equal" as GPUCompareFunction
    }
  };
}

export async function prepareNativePacketPipelines(
  graphics: GraphicsContext,
  publication: GpuNativeMaterialPublication,
  banks = activeGeometryBankCount(graphics.device)
): Promise<void> {
  const jobs: Promise<unknown>[] = [];
  const rasterCaps = detectWebGpuGeometryCapabilities(graphics.device);
  const mrtRasterCaps = { ...rasterCaps, indexedMrt: true };
  if (graphics.foliage.sampling === "fast" && publication.rasterClasses.some((route) => route.hashed)) {
    await graphics.foliageNoise.prepare();
  }
  let windVisSides = 0;
  let windMrtSides = 0;
  const mrtDepthRasterSides = new Map<number, number>();
  let hasVtOpaque = false;
  let hasVtMasked = false;
  for (const mrtClass of publication.mrtClasses) {
    mrtDepthRasterSides.set(
      mrtClass.rasterClass,
      (mrtDepthRasterSides.get(mrtClass.rasterClass) ?? 0) | mrtClass.sides
    );
    if (mrtClass.wind) {
      windMrtSides |= mrtClass.sides;
    }
    const mrtShader = nativePacketMrtShader(mrtClass, banks, mrtRasterCaps);
    const hasVtFeedback = (mrtClass.program.vtFeedbackSlots?.length ?? 0) > 0;
    if (hasVtFeedback) {
      if (mrtClass.masked) hasVtMasked = true;
      else hasVtOpaque = true;
    }
    for (const side of [0, 1] as const) {
      if ((mrtClass.sides & (1 << side)) === 0) continue;
      jobs.push(
        graphics.render_pipelines.prepare(
          nativePacketMrtPipelineDescriptor(mrtShader, side ? "none" : "back", publication.hasConstExtMrt)
        )
      );
    }
  }
  // Card D3: Universal 2-PSO data-driven 1/8 HW VT Feedback (Opaque + Masked, cullMode: "none").
  if (hasVtOpaque || hasVtMasked) {
    const universalVtFbShader = nativePacketUniversalVtFeedbackShader(banks, mrtRasterCaps);
    if (hasVtOpaque) {
      jobs.push(
        graphics.render_pipelines.prepare(
          nativePacketVtFeedbackPipelineDescriptor(universalVtFbShader, "none", false)
        )
      );
    }
    if (hasVtMasked) {
      jobs.push(
        graphics.render_pipelines.prepare(
          nativePacketVtFeedbackPipelineDescriptor(universalVtFbShader, "none", true)
        )
      );
    }
  }
  for (let rasterIndex = 0; rasterIndex < publication.rasterClasses.length; rasterIndex++) {
    const route = publication.rasterClasses[rasterIndex]!;
    if (route.wind) {
      windVisSides |= route.sides;
    }
    const shader = nativePacketVisibilityShader(
      route.program,
      route.layoutEntries,
      banks,
      rasterCaps,
      undefined,
      route.hashed,
      graphics.foliage.sampling,
      "instance",
      !!route.wind
    );
    for (const side of [0, 1] as const) {
      if ((route.sides & (1 << side)) === 0) continue;
      jobs.push(
        graphics.render_pipelines.prepare(
          nativePacketPipelineDescriptor(shader, side ? "none" : "back")
        )
      );
    }
    const depthSides = mrtDepthRasterSides.get(rasterIndex) ?? 0;
    if (depthSides !== 0) {
      const depthIdShader = nativePacketVisibilityShader(
        route.program,
        route.layoutEntries,
        banks,
        mrtRasterCaps,
        undefined,
        false,
        graphics.foliage.sampling,
        "instance",
        !!route.wind,
        "depth-id"
      );
      for (const side of [0, 1] as const) {
        if ((depthSides & (1 << side)) === 0) continue;
        jobs.push(
          graphics.render_pipelines.prepare(
            nativePacketDepthIdPipelineDescriptor(depthIdShader, side ? "none" : "back")
          )
        );
      }
    }
  }
  if (windVisSides !== 0) {
    const windShader = nativeWindVelocityShader(banks, rasterCaps);
    for (const side of [0, 1] as const) {
      if ((windVisSides & (1 << side)) === 0) continue;
      jobs.push(
        graphics.render_pipelines.prepare(
          nativeWindVelocityPipelineDescriptor(windShader, side ? "none" : "back")
        )
      );
    }
  }
  if (windMrtSides !== 0) {
    const windMrtShader = nativeWindVelocityShader(banks, mrtRasterCaps);
    for (const side of [0, 1] as const) {
      if ((windMrtSides & (1 << side)) === 0) continue;
      jobs.push(
        graphics.render_pipelines.prepare(
          nativeWindVelocityPipelineDescriptor(windMrtShader, side ? "none" : "back")
        )
      );
    }
  }
  await Promise.all(jobs);
}
