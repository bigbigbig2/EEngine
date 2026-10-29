import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import { FULLSCREEN_TRIANGLE_VERTEX_WGSL } from "../../shaders/fullscreen_triangle.js";
import { SSSR_COLOR_WGSL, SSSR_FRAME_WGSL } from "../../shaders/sssr_common.js";
import { SSSR_RECEIVER_WGSL, SSSR_UNIFORM_BYTES, type SssrDiagnosticMode, type SssrSignalCaptureMode } from "./SssrAbi.js";
import { RenderDebugView } from "../../debug/RenderDebugView.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import type { ShadeGPUCommandContext } from "../../framegraph/ShadeGPUCommandContext.js";
import type { SssrRuntime } from "./SssrRuntime.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";

type DebugPipeline = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;

export function sssrDiagnosticMode(view: string | undefined): SssrDiagnosticMode | undefined {
  switch (view) {
    case RenderDebugView.ScreenSpaceReflectionHitMiss: return "hit-confidence";
    case RenderDebugView.ScreenSpaceReflectionHistoryConfidence: return "history-acceptance";
    case RenderDebugView.ScreenSpaceReflectionSampling: return "sampling";
    case RenderDebugView.ScreenSpaceReflectionReprojectionReason: return "reprojection-reason";
    case RenderDebugView.ScreenSpaceReflectionEndpoint: return "endpoint-length";
    default: return undefined;
  }
}

export function sssrSignalCaptureMode(view: string | undefined): SssrSignalCaptureMode | undefined {
  switch (view) {
    case RenderDebugView.ScreenSpaceReflectionRaw: return "raw";
    case RenderDebugView.ScreenSpaceReflectionReprojected: return "reprojected";
    default: return undefined;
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
    case RenderDebugView.ScreenSpaceReflectionHistoryConfidence: return 2;
    case RenderDebugView.ScreenSpaceReflectionSamples: return 3;
    case RenderDebugView.ScreenSpaceReflectionVariance: return 4;
    case RenderDebugView.ScreenSpaceReflectionNormal: return 5;
    case RenderDebugView.ScreenSpaceReflectionRoughness: return 6;
    case RenderDebugView.ScreenSpaceReflectionSampling: return 7;
    case RenderDebugView.ScreenSpaceReflectionReprojectionReason: return 8;
    case RenderDebugView.ScreenSpaceReflectionRaw:
    case RenderDebugView.ScreenSpaceReflectionReprojected: return 9;
    case RenderDebugView.ScreenSpaceReflectionEndpoint: return 10;
    default: return 1;
  }
}

/** Debug borrows actual products. No history, readback or private submit. */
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
    this.pipelines = ["inactive", "signal", "diagnostic", "samples", "variance", "normal", "roughness", "sampling", "reprojection-reason", "qualified-signal", "endpoint"].map((mode) => {
      let declarations = "@group(0) @binding(0) var signal: texture_2d<f32>;";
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
          body = `let radiance = max(sssr_to709(textureLoad(signal, coordinate, 0).rgb) / max(exposure[0], 1e-20), vec3f(0.0));
  let rgb = radiance / (vec3f(1.0) + radiance);`;
          break;
        case "qualified-signal":
          declarations += `
@group(0) @binding(1) var<storage, read> exposure: array<f32>;
${SSSR_FRAME_WGSL}
@group(0) @binding(2) var<storage, read> receivers: array<u32>;
@group(0) @binding(3) var<uniform> frame: SssrFrame;
@group(0) @binding(4) var depth: texture_2d<f32>;
${SSSR_RECEIVER_WGSL}
${SSSR_COLOR_WGSL}`;
          body = `let index = u32(coordinate.y) * extent.x + u32(coordinate.x);
  let guide = sssr_receiver_guide(index, frame.dimensions.w);
  let flags = sssr_receiver_flags(index);
  let valid = (flags & 1u) != 0u && (flags & (2u << frame.dimensions.w)) != 0u &&
    guide.w < frame.settings.x && textureLoad(depth, coordinate, 0).x > 0.0;
  var rgb = vec3f(0.0);
  if (valid) {
    let radiance = max(sssr_to709(textureLoad(signal, coordinate, 0).rgb) / max(exposure[0], 1e-20), vec3f(0.0));
    rgb = radiance / (vec3f(1.0) + radiance);
  }`;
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
          body = `let samples = textureLoad(signal, coordinate, 0).y;
  let t = clamp((samples - 1.0) / 31.0, 0.0, 1.0);
  let rgb = select(vec3f(0.0), vec3f(1.0 - t, min(2.0 * t, 1.0), max(2.0 * t - 1.0, 0.0)), samples > 0.0);`;
          break;
        case "variance":
          body = "let rgb = vec3f(sqrt(clamp(textureLoad(signal, coordinate, 0).x, 0.0, 1.0)));";
          break;
        case "normal":
        case "roughness":
          declarations = `${SSSR_FRAME_WGSL}
@group(0) @binding(0) var<storage, read> receivers: array<u32>;
@group(0) @binding(1) var<uniform> frame: SssrFrame;
${SSSR_RECEIVER_WGSL}`;
          coordinates = `let extent = frame.dimensions.xy;
  let coordinate = vec2u(min(vec2u(uv * vec2f(extent)), extent - vec2u(1u)));
  let receiver = sssr_receiver(coordinate.y * extent.x + coordinate.x);
  let lobe = select(receiver.base, receiver.coat, frame.dimensions.w == 1u);
  let valid = (u32(receiver.baseline.w) & 1u) != 0u;`;
          body = mode === "normal"
            ? "let rgb = select(vec3f(0.0), lobe.xyz * inverseSqrt(max(dot(lobe.xyz, lobe.xyz), 1e-20)) * 0.5 + vec3f(0.5), valid);"
            : "let rgb = select(vec3f(0.0), vec3f(sqrt(max(lobe.w, 0.0))), valid);";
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
      let layout: GPUPipelineLayout | "auto" = "auto";
      if (mode === "qualified-signal") {
        const products = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform", minBindingSize: SSSR_UNIFORM_BYTES } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } }
          ]
        });
        layout = device.createPipelineLayout({ bindGroupLayouts: [products] });
      }
      return new PreparedRenderPipeline(device, {
        label: `SSSR/debug ${mode}`,
        layout,
        vertex: { module, entryPoint: "vs_main" },
        fragment: { module, entryPoint: "fs_main", targets: [{ format: "rgba16float" }] },
        primitive: { topology: "triangle-list" }
      });
    });
  }

  encode(command: ShadeGPUCommandContext, output: unknown, view: string, lobe: 0 | 1,
    runtime: SssrRuntime | null, diagnostic?: GPUBuffer): void {
    if (runtime !== null && lobe >= runtime.frame.capacity.lobeCount) {
      runtime = null;
    }
    const index = sssrDebugPipeline(view, runtime !== null);
    if (index === 9 && !runtime?.frame.capturedSignal) {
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
      if (index === 5 || index === 6) {
        entries = [
          { binding: 0, resource: { buffer: frame.receivers, size: frame.capacity.receiverBytes } },
          { binding: 1, resource: { buffer: frame.uniforms[lobe]! } }
        ];
      } else {
        const signal = index === 9 ? frame.capturedSignal! : index === 3 || index === 4
          ? lobe === 0 ? frame.baseStatistics : frame.coatStatistics!
          : view === RenderDebugView.ScreenSpaceReflectionResolve
            ? lobe === 0 ? frame.basePrefilter : frame.coatPrefilter!
            : lobe === 0 ? frame.base : frame.coat!;
        let signalView = this.views.get(signal);
        if (!signalView) {
          signalView = signal.createView();
          this.views.set(signal, signalView);
        }
        entries = [{ binding: 0, resource: signalView }];
        if (index === 2 || index === 7 || index === 8 || index === 10) {
          if (!diagnostic) {
            throw new Error("SSSR diagnostic view lacks its producer buffer");
          }
          entries.push({ binding: 1, resource: { buffer: diagnostic } });
        } else if (index === 1 || index === 9) {
          entries.push({ binding: 1, resource: { buffer: frame.currentExposure, size: 4 } });
          if (index === 9) {
            let depthView = this.views.get(frame.depth);
            if (!depthView) {
              depthView = frame.depth.createView({ baseMipLevel: 0, mipLevelCount: 1 });
              this.views.set(frame.depth, depthView);
            }
            entries.push(
              { binding: 2, resource: { buffer: frame.receivers, size: frame.capacity.receiverBytes } },
              { binding: 3, resource: { buffer: frame.uniforms[lobe]! } },
              { binding: 4, resource: depthView }
            );
          }
        }
      }
      pass.setBindGroup(0, this.groups.create(command.device, { layout: pipeline.getBindGroupLayout(0), entries }));
    }
    pass.draw(3);
    pass.end();
  }
}
