import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import { FULLSCREEN_TRIANGLE_VERTEX_WGSL } from "../../shaders/fullscreen_triangle.js";
import { SSSR_COLOR_WGSL, SSSR_FRAME_WGSL } from "../../shaders/reflections/refl_common.js";
import type { SssrDiagnosticMode, SssrSignalCaptureMode } from "./SssrAbi.js";
import { RenderDebugView } from "../../debug/RenderDebugView.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { HybridReflectionsRuntime } from "./HybridReflectionsRuntime.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";

type DebugPipeline = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export function sssrDiagnosticMode(view: string | undefined): SssrDiagnosticMode | undefined {
  switch (view) {
    case RenderDebugView.ScreenSpaceReflectionHitMiss:
      return "hit-confidence";
    case RenderDebugView.ScreenSpaceReflectionHistoryConfidence:
      return "history-acceptance";
    case RenderDebugView.ScreenSpaceReflectionSampling:
      return "sampling";
    case RenderDebugView.ScreenSpaceReflectionReprojectionReason:
      return "reprojection-reason";
    case RenderDebugView.ScreenSpaceReflectionEndpoint:
      return "endpoint-length";
    default:
      return undefined;
  }
}

export function sssrSignalCaptureMode(view: string | undefined): SssrSignalCaptureMode | undefined {
  switch (view) {
    case RenderDebugView.ScreenSpaceReflectionRaw:
      return "raw";
    case RenderDebugView.ScreenSpaceReflectionReprojected:
      return "reprojected";
    default:
      return undefined;
  }
}

export function isSssrDebug(view: string | undefined): boolean {
  return view !== undefined && SSSR_DEBUG_VIEWS.has(view);
}

const SSSR_DEBUG_VIEWS = new Set<string>([
  RenderDebugView.ScreenSpaceReflectionHitMiss,
  RenderDebugView.ScreenSpaceReflectionResolve,
  RenderDebugView.ScreenSpaceReflectionTemporal,
  RenderDebugView.ScreenSpaceReflectionHistoryConfidence,
  RenderDebugView.ScreenSpaceReflectionSamples,
  RenderDebugView.ScreenSpaceReflectionVariance,
  RenderDebugView.ScreenSpaceReflectionNormal,
  RenderDebugView.ScreenSpaceReflectionRoughness,
  RenderDebugView.ScreenSpaceReflectionSampling,
  RenderDebugView.ScreenSpaceReflectionReprojectionReason,
  RenderDebugView.ScreenSpaceReflectionRaw,
  RenderDebugView.ScreenSpaceReflectionReprojected,
  RenderDebugView.ScreenSpaceReflectionEndpoint
]);

export function sssrDebugPipeline(view: string, enabled: boolean): DebugPipeline {
  if (!enabled) {
    return 0;
  }
  switch (view) {
    case RenderDebugView.ScreenSpaceReflectionHitMiss:
    case RenderDebugView.ScreenSpaceReflectionHistoryConfidence:
      return 2;
    case RenderDebugView.ScreenSpaceReflectionSamples:
      return 3;
    case RenderDebugView.ScreenSpaceReflectionVariance:
      return 4;
    case RenderDebugView.ScreenSpaceReflectionNormal:
      return 5;
    case RenderDebugView.ScreenSpaceReflectionRoughness:
      return 6;
    case RenderDebugView.ScreenSpaceReflectionSampling:
      return 7;
    case RenderDebugView.ScreenSpaceReflectionReprojectionReason:
      return 8;
    case RenderDebugView.ScreenSpaceReflectionRaw:
    case RenderDebugView.ScreenSpaceReflectionReprojected:
      return 1;
    case RenderDebugView.ScreenSpaceReflectionEndpoint:
      return 9;
    default:
      return 1;
  }
}

/** Debug borrows actual M4 compact reflection products (`r32uint` radiance + packed `u16` half-res stats). */
export class SssrDebug {
  async preparePipelines(mode: DebugPipeline): Promise<void> {
    await Promise.all([this.pipelines[0]!.prepare(), this.pipelines[mode]!.prepare()]);
  }

  private readonly pipelines: readonly PreparedRenderPipeline[];
  private readonly groups = new GpuBindGroupCache(16);
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();

  releaseBindings(): void {
    this.groups.clear();
  }

  constructor(device: GPUDevice) {
    this.pipelines = [
      "inactive",
      "signal",
      "diagnostic",
      "samples",
      "variance",
      "normal",
      "roughness",
      "sampling",
      "reprojection-reason",
      "endpoint"
    ].map((mode) => {
      let declarations = "@group(0) @binding(0) var signal: texture_2d<u32>;";
      let body = "let rgb = vec3f(values[u32(coordinate.y) * extent.x + u32(coordinate.x)]);";
      let coordinates = `let extent = textureDimensions(signal);
  let coordinate = vec2i(min(vec2u(uv * vec2f(extent)), extent - vec2u(1u)));`;
      switch (mode) {
        case "inactive":
          declarations = "";
          coordinates = "";
          body = "let rgb = vec3f(0.0);";
          break;
        case "signal":
          declarations += `
@group(0) @binding(1) var<storage, read> exposure: array<f32>;
${SSSR_COLOR_WGSL}`;
          body = `let unpacked = refl_unpack_rad_u32(textureLoad(signal, coordinate, 0).x);
  let radiance = max(sssr_to709(unpacked.rgb) / max(exposure[0], 1e-20), vec3f(0.0));
  let rgb = radiance / (vec3f(1.0) + radiance);`;
          break;
        case "diagnostic":
        case "sampling":
        case "reprojection-reason":
        case "endpoint":
          declarations += "\n@group(0) @binding(1) var<storage, read> values: array<f32>;";
          if (mode === "endpoint") {
            body = `let length = values[u32(coordinate.y) * extent.x + u32(coordinate.x)];
  var rgb = vec3f(0.0);
  if (length == -1.0) { rgb = vec3f(1.0, 0.0, 1.0); }
  if (length == 0.0) { rgb = vec3f(1.0, 0.4, 0.0); }
  if (length > 0.0) { rgb = vec3f(0.05, 0.2 + 0.8 * clamp(log2(1.0 + length) / 8.0, 0.0, 1.0), 0.1); }`;
          } else if (mode === "sampling") {
            body = `let reason = u32(values[u32(coordinate.y) * extent.x + u32(coordinate.x)]);
  var rgb = vec3f(0.0);
  switch (reason) {
    case 1u: { rgb = vec3f(0.05, 0.25, 1.0); }
    case 2u: { rgb = vec3f(1.0, 0.3, 0.02); }
    case 3u: { rgb = vec3f(1.0, 0.05, 0.6); }
    case 4u: { rgb = vec3f(0.05, 0.8, 0.15); }
    case 5u: { rgb = vec3f(1.0); }
    default: {}
  }`;
          } else if (mode === "reprojection-reason") {
            body = `let reason = u32(values[u32(coordinate.y) * extent.x + u32(coordinate.x)]);
  var rgb = vec3f(0.0);
  switch (reason) {
    case 1u: { rgb = vec3f(1.0, 0.0, 0.0); }
    case 2u: { rgb = vec3f(1.0, 0.3, 0.02); }
    case 3u: { rgb = vec3f(1.0, 0.05, 0.6); }
    case 4u: { rgb = vec3f(1.0, 0.8, 0.0); }
    case 5u: { rgb = vec3f(0.05, 0.25, 1.0); }
    case 6u: { rgb = vec3f(0.05, 0.8, 0.15); }
    case 7u: { rgb = vec3f(0.0, 1.0, 1.0); }
    default: {}
  }`;
          }
          break;
        case "samples":
        case "variance":
          declarations = `${SSSR_FRAME_WGSL}
@group(0) @binding(0) var<storage, read> stats_u16: array<u32>;
@group(0) @binding(1) var<uniform> frame: SssrFrame;`;
          coordinates = `let r_u = max(frame.work.z & 0xfu, 1u);
  let hdims = max(select(frame.work.xy, (frame.work.xy + vec2u(1u)) >> vec2u(1u), r_u == 1u), vec2u(1u));
  let hxy = min(vec2u(uv * vec2f(hdims)), hdims - vec2u(1u));
  let rw = (hdims.x + 1u) >> 1u;
  let packed = (stats_u16[hxy.y * rw + (hxy.x >> 1u)] >> ((hxy.x & 1u) * 16u)) & 0xffffu;`;
          body =
            mode === "samples"
              ? `let samples = f32((packed >> 5u) & 31u) * 2.0;
  let t = clamp((samples - 1.0) / 31.0, 0.0, 1.0);
  let rgb = select(vec3f(0.0), vec3f(1.0 - t, min(2.0 * t, 1.0), max(2.0 * t - 1.0, 0.0)), samples > 0.0);`
              : `let sv = f32(packed & 31u) * (1.0 / 31.0);
  let rgb = vec3f(clamp(sv, 0.0, 1.0));`;
          break;
        case "normal":
        case "roughness":
          declarations = `${SSSR_FRAME_WGSL}
@group(0) @binding(0) var signal: texture_2d<u32>;
@group(0) @binding(1) var<uniform> frame: SssrFrame;`;
          coordinates = `let extent = textureDimensions(signal);
  let coordinate = vec2i(min(vec2u(uv * vec2f(extent)), extent - vec2u(1u)));
  let valid = textureLoad(signal, coordinate, 0).x != 0u;`;
          body = "let rgb = select(vec3f(0.0), vec3f(0.5, 0.8, 1.0), valid);";
          break;
      }
      const code = `${FULLSCREEN_TRIANGLE_VERTEX_WGSL.replace("fn main(", "fn vs_main(")}
${declarations}
@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  ${coordinates}
  ${body}
  return vec4f(rgb, 1.0);
}`;
      const module = device.createShaderModule({ code, label: `SSSR/debug ${mode}` });
      return new PreparedRenderPipeline(device, {
        label: `SSSR/debug ${mode}`,
        layout: "auto",
        vertex: { module, entryPoint: "vs_main" },
        fragment: { module, entryPoint: "fs_main", targets: [{ format: "rgba16float" }] },
        primitive: { topology: "triangle-list" }
      });
    });
  }

  encode(
    command: GPUCommandContext,
    output: unknown,
    view: string,
    _lobe: 0 | 1,
    runtime: HybridReflectionsRuntime | null,
    diagnostic?: GPUBuffer
  ): void {
    const index = sssrDebugPipeline(view, runtime !== null);
    if (
      (view === RenderDebugView.ScreenSpaceReflectionRaw ||
        view === RenderDebugView.ScreenSpaceReflectionReprojected) &&
      runtime &&
      !runtime.frame.capturedSignal
    ) {
      throw new Error("SSSR selected signal view lacks its producer capture");
    }
    const pipeline = this.pipelines[index]!.requirePrepared();
    const pass = beginNativeRenderPass(command.gpu_encoder, 183, {
      label: "SSSR/debug selected lobe",
      colorAttachments: [{ view: resolveTextureView(output), loadOp: "clear", storeOp: "store" }]
    });
    pass.setPipeline(pipeline);
    if (runtime !== null) {
      const frame = runtime.frame;
      let entries: GPUBindGroupEntry[];
      if (index === 3 || index === 4) {
        entries = [
          { binding: 0, resource: { buffer: frame.statistics } },
          { binding: 1, resource: { buffer: frame.uniform } }
        ];
      } else {
        const signal =
          view === RenderDebugView.ScreenSpaceReflectionRaw ||
          view === RenderDebugView.ScreenSpaceReflectionReprojected
            ? frame.capturedSignal!
            : frame.resolved.radiance;
        let signalView = this.views.get(signal);
        if (!signalView) {
          signalView = signal.createView();
          this.views.set(signal, signalView);
        }
        entries = [{ binding: 0, resource: signalView }];
        if (index === 2 || index === 7 || index === 8 || index === 9) {
          if (!diagnostic) {
            throw new Error("SSSR diagnostic view lacks its producer buffer");
          }
          entries.push({ binding: 1, resource: { buffer: diagnostic } });
        } else if (index === 1) {
          entries.push({ binding: 1, resource: { buffer: frame.currentExposure, size: 4 } });
        } else if (index === 5 || index === 6) {
          entries.push({ binding: 1, resource: { buffer: frame.uniform } });
        }
      }
      pass.setBindGroup(
        0,
        this.groups.create(command.device, { layout: pipeline.getBindGroupLayout(0), entries })
      );
    }
    pass.draw(3);
    pass.end();
  }
}
