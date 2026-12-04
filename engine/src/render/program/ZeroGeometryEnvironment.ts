import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { CloudView } from "../environment/CloudView.js";
import type { CloudSelection } from "../environment/CloudResources.js";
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
  fog?: import("../environment/FogView.js").FogFrame | null;
  localLights?: import("../lighting/LocalLightWorkGenerator.js").LocalLightWorkFrame | null;
  fogOwner?: import("../environment/FogView.js").FogView;
  cloudView: CloudView;
  cloudSelection: CloudSelection | null;
  camera: GPUBuffer;
  physical: PhysicalEnvironmentRuntime | null;
  authored: GPUTexture | null;
  output: GPUTextureView;
  settings: { source: EnvironmentSource; exposure: number; blur: number; timeSeconds?: number };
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
    lensFlare?: boolean;
    toneMapping: import("../post/PostProcessSettings.js").ToneMappingMode;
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
    const pass = beginNativeRenderPass(encoder, 264, {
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
  let fogResources:
    | {
        parameters: number;
        integrated: number;
        skyIrradiance: number;
      }
    | undefined;
  if (zeroBindings.fog?.enabled && physical) {
    const fogParamsId = imported("zero fog params", (b) => b.fog!.parametersBuffer);
    let fogIntegratedId = imported("zero fog integrated", (b) => b.fog!.integratedView);
    const fogSkyIrrId = imported("zero fog sky irr", (b) => b.physical!.luts.views.irradiance);
    const fogNode = graph.add(
      "Fog/zero geometry integration",
      bind("zero-fog-frame", (b) => b),
      (data, _r, c) => {
        if (data.fog && data.physical) {
          data.fogOwner!.encode(
            c.encoder as GPUCommandContext,
            data.fog,
            {
              parameters: data.physical.parameters,
              luts: data.physical.luts,
              wind: data.physical.wind,
              atmosphereView: state.atmosphereView,
              ibl: null,
              clouds: data.cloudSelection
            },
            data.localLights ?? null
          );
        }
      }
    );
    fogNode.read(fogParamsId);
    fogNode.read(fogSkyIrrId);
    fogIntegratedId = fogNode.write(fogIntegratedId);
    fogResources = {
      parameters: fogParamsId,
      integrated: fogIntegratedId,
      skyIrradiance: fogSkyIrrId
    };
  }
  let clouds:
    | {
        luminance: number;
        transmission: number;
        parameters: number;
        selection: CloudSelection;
      }
    | undefined;
  if (zeroBindings.cloudSelection) {
    const divisor = zeroBindings.cloudSelection.viewDivisor;
    const stride = zeroBindings.cloudSelection.viewPhaseStride;
    const cloudTargetW = Math.max(state.width, state.outputWidth);
    const cloudTargetH = Math.max(state.height, state.outputHeight);
    const products = zeroBindings.cloudView.allocate(cloudTargetW, cloudTargetH, divisor, stride);
    const resource = (name: string, key: keyof typeof products) =>
      imported(name, (b) =>
        b.cloudView.allocate(
          cloudTargetW,
          cloudTargetH,
          b.cloudSelection!.viewDivisor,
          b.cloudSelection!.viewPhaseStride
        )[key]
      );
    clouds = {
      luminance: imported("cloud L", (b) => {
        b.cloudView.allocate(
          cloudTargetW,
          cloudTargetH,
          b.cloudSelection!.viewDivisor,
          b.cloudSelection!.viewPhaseStride
        );
        return b.cloudView.output[0];
      }),
      transmission: imported("cloud T", (b) => {
        b.cloudView.allocate(
          cloudTargetW,
          cloudTargetH,
          b.cloudSelection!.viewDivisor,
          b.cloudSelection!.viewPhaseStride
        );
        return b.cloudView.output[1];
      }),
      parameters: resource("cloud params", "parameters"),
      selection: bind("cloud selection", (b) => b.cloudSelection!)
    };
    const node = graph.add(
      "Cloud/zero geometry integration",
      bind("cloud-frame", (b) => b),
      (data, r, c) => {
        const d = r.get(depth) as GPUTexture & { gpu_texture?: GPUTexture };
        data.cloudView.encode(
          c.encoder as GPUCommandContext,
          data.cloudSelection!,
          r.get(cameraId) as GPUBuffer,
          data.physical!.parameters,
          d.gpu_texture ?? d,
          data.physical!.luts.views.transmittance,
          state.atmosphereView.aerialPerspective,
          data.physical!.luts.sampler,
          data.cloudSelection!.sampledTime,
          `${data.cloudSelection!.revision}`,
          state.resetPending
        );
      }
    );
    node.read(depth);
    node.read(cameraId);
    clouds.luminance = node.write(clouds.luminance);
    clouds.transmission = node.write(clouds.transmission);
  }
  const bindSeed = <T extends object>(
    name: string,
    resolve: (owner: import("../temporal/NativeTemporalSeed.js").NativeTemporalSeed) => T
  ): T => bind(`seed/${name}`, () => resolve(state.seed));
  const inlineClassify = policy === "native" && !clouds;
  const products = state.seed.importProducts(graph, bindSeed);
  state.seed.addSkyToGraph(graph, products, policy === "bypass");
  const mask =
    policy !== "bypass" && !inlineClassify
      ? state.seed.addClassification(graph, products, bindSeed)
      : null;
  const temporal = clouds && mask !== null ? { opaque: mask, output: -1, transparency: -1 } : undefined;
  let color = owners.environmentResolve.addToGraph(graph, {
    clouds,
    fog: fogResources,
    temporal,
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
    skyView: physical ? imported("air SkyView", () => state.atmosphereView.skyView) : undefined,
    aerialPerspective: physical
      ? imported("air Aerial", () => state.atmosphereView.aerialPerspective)
      : undefined,
    multiScattering: physical
      ? imported("air MS", (bindings) => bindings.physical!.luts.views.multiScattering)
      : undefined,
    width: state.width,
    height: state.height,
    settings: bind("settings", (bindings) => bindings.settings)
  });
  if (policy === "native") {
    color = state.nativeTaa.addToGraph(
      graph,
      {
        color,
        depth,
        seed: products.seed,
        response: inlineClassify ? products.response : undefined,
        identity: inlineClassify ? products.identity : undefined,
        reactiveMask: inlineClassify ? null : (temporal?.output ?? mask!),
        transparencyMask: temporal?.transparency ?? null,
        preExposure: exposure,
        priorExposure: prior,
        width: state.width,
        height: state.height,
        inlineClassify,
        temporalSeed: state.seed,
        bindSeed
      },
      (name, resolve) => bind(`native-taa/${name}`, () => resolve(state.nativeTaa))
    );
  } else if (policy === "upscale") {
    color = state.fsr3.addToGraph(
      graph,
      {
        color,
        depth,
        motion: products.seed,
        reactiveMask: temporal?.output ?? mask!,
        validityMask: temporal?.output ?? mask!,
        transparencyMask: temporal?.transparency ?? null,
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
  const bloomGlow = owners.bloom.addToGraph(graph, {
    scene: color,
    preExposure: exposure,
    width: state.outputWidth,
    height: state.outputHeight,
    enabled: options.bloom,
    lensFlareEnabled: options.lensFlare === true
  });
  owners.present.addToGraph(
    graph,
    color,
    target,
    radiometry.adaptedExposure,
    exposure,
    state.outputWidth,
    state.outputHeight,
    false,
    options.toneMapping,
    undefined,
    {
      bloomGlow,
      rcasSharpness: policy === "native" ? 0.2 : null
    }
  );
  return graph.compile();
}
