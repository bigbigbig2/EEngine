import { FrameGraph, FrameGraphBindingLayout, type CompiledFrameGraph } from "../../framegraph/FrameGraph.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import type { ViewRenderState } from "../ViewRenderState.js";
import type { PhysicalEnvironmentRuntime } from "../environment/PhysicalEnvironmentRuntime.js";
import type { EnvironmentSource } from "../environment/PhysicalEnvironmentState.js";
import type { EnvironmentResolvePass } from "../passes/EnvironmentResolvePass.js";
import type { BloomPass } from "../passes/BloomPass.js";
import type { SurfacePresentPass } from "../surface/SurfacePresentPass.js";

export interface ZeroGeometryEnvironmentBindings {
  camera: GPUBuffer;
  physical: PhysicalEnvironmentRuntime | null;
  authored: GPUTexture | null;
  output: GPUTextureView;
  settings: { source: EnvironmentSource; exposure: number; blur: number };
}

/** No geometry publication is fabricated. The same Resolve/Seed/FSR/Post owners
 * consume cleared depth/HDR, with late-bound histories, LUTs and output target. */
export function lowerZeroGeometryEnvironment(
  state: ViewRenderState,
  zeroBindings: ZeroGeometryEnvironmentBindings,
  options: {
    policy: "native" | "upscale" | "bypass";
    physical: PhysicalEnvironmentRuntime | null;
    bloom: boolean;
    toneMapping: "engine" | "neutral" | "aces" | "reinhard";
  },
  owners: { environmentResolve: EnvironmentResolvePass; bloom: BloomPass; present: SurfacePresentPass }
): CompiledFrameGraph {
  const { policy } = options;
  const source = zeroBindings.settings.source;
  const layout = new FrameGraphBindingLayout<ZeroGeometryEnvironmentBindings>();
  const bind = <T extends object>(
    name: string,
    resolve: (bindings: ZeroGeometryEnvironmentBindings) => T
  ): T => layout.slot(name, zeroBindings, resolve);
  const graph = new FrameGraph("Renderer/zero-geometry environment");
  const cameraId = graph.import_resource(
    "camera",
    { kind: "imported" },
    bind("camera", (bindings) => bindings.camera)
  );
  const target = graph.import_resource(
    "target",
    { kind: "imported" },
    bind("output", (bindings) => bindings.output)
  );
  const clear = graph.add("Environment/zero geometry inputs", {}, (_data, resources, context) => {
    const encoder = (context.encoder as GPUCommandContext).gpu_encoder;
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: resolveTextureView(resources.get(black)),
          loadOp: "clear",
          storeOp: "store",
          clearValue: [0, 0, 0, 1]
        }
      ],
      depthStencilAttachment: {
        view: resolveTextureView(resources.get(depth)),
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store"
      }
    });
    pass.end();
  });
  const black = clear.create("Environment/empty opaque", {
    kind: "transient_texture",
    width: state.width,
    height: state.height,
    format: "rgba16float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
  });
  const depth = clear.create("Environment/empty depth", {
    kind: "transient_texture",
    width: state.width,
    height: state.height,
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
  });
  clear.write(black);
  clear.write(depth);
  const bindExposure = (
    name: string,
    resolve: (owner: import("../temporal/GpuRadiometryPass.js").GpuRadiometryPass) => GPUBuffer
  ) =>
    graph.import_resource(
      name,
      { kind: "imported" },
      bind(`exposure/${name}`, () => resolve(state.exposure))
    );
  const exposure = state.exposure.importPreviousExposure(graph, bindExposure);
  const prior = state.exposure.importPriorExposure(graph, bindExposure);
  const physical = options.physical;
  const imported = <T extends object>(
    name: string,
    resolve: (bindings: ZeroGeometryEnvironmentBindings) => T
  ): number => graph.import_resource(name, { kind: "imported" }, bind(name, resolve));
  let color = owners.environmentResolve.addToGraph(graph, {
    scene: black,
    depth,
    camera: cameraId,
    preExposure: exposure,
    source: source === "authored" ? imported("authored sky", (bindings) => bindings.authored!) : undefined,
    environment: physical
      ? imported("air parameters", (bindings) => bindings.physical!.parameters)
      : undefined,
    transmittance: physical
      ? imported("air T", (bindings) => bindings.physical!.luts.views.transmittance)
      : undefined,
    scattering: physical
      ? imported("air S", (bindings) => bindings.physical!.luts.views.scattering)
      : undefined,
    higherOrder: physical
      ? imported("air H", (bindings) => bindings.physical!.luts.views.higherOrderScattering)
      : undefined,
    width: state.width,
    height: state.height,
    settings: bind("settings", (bindings) => bindings.settings)
  });
  const bindSeed = <T extends object>(
    name: string,
    resolve: (owner: import("../temporal/NativeTemporalSeed.js").NativeTemporalSeed) => T
  ): T => bind(`seed/${name}`, () => resolve(state.seed));
  const products = state.seed.importProducts(graph, bindSeed);
  state.seed.addSkyToGraph(graph, products, policy === "bypass");
  if (policy !== "bypass") {
    const mask = state.seed.addClassification(graph, products, bindSeed);
    color = state.fsr3.addToGraph(
      graph,
      {
        color,
        depth,
        motion: products.seed,
        reactiveMask: mask,
        validityMask: mask,
        transparencyMask: null,
        preExposure: exposure,
        priorExposure: prior,
        width: state.width,
        height: state.height,
        outputWidth: state.outputWidth,
        outputHeight: state.outputHeight
      },
      (name, resolve) => bind(`fsr/${name}`, () => resolve(state.fsr3))
    );
  }
  const radiometry = state.exposure.addToGraph(
    graph,
    {
      scene: color,
      width: state.outputWidth,
      height: state.outputHeight,
      previousExposure: exposure,
      priorExposure: prior
    },
    bindExposure
  );
  const bloom = owners.bloom.addToGraph(graph, {
    scene: color,
    preExposure: exposure,
    width: state.outputWidth,
    height: state.outputHeight,
    enabled: options.bloom
  });
  owners.present.addToGraph(
    graph,
    bloom,
    target,
    radiometry.adaptedExposure,
    exposure,
    state.outputWidth,
    state.outputHeight,
    false,
    options.toneMapping
  );
  return graph.compile();
}
