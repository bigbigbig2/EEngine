// Zero-geometry (empty scene) view frame: environment, temporal and present only.
// Moved from Renderer (RendererCore.ts); Renderer owns all state and builds the context per call.
import { GeometryProductBytePool } from "../../gpu/GeometryProductBytePool.js";
import { frameTemporalPolicy } from "../program/FrameProgram.js";
import { localLightPublication } from "../lighting/LocalLightWorkGenerator.js";
import { lowerZeroGeometryEnvironment } from "../program/ZeroGeometryEnvironment.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GPUSceneEnvironmentManager } from "../../gpu/GPUSceneEnvironmentManager.js";
import type { ViewManager } from "../ViewManager.js";
import type { CompiledFrameGraphCache } from "../../framegraph/CompiledFrameGraphCache.js";
import type { EnvironmentResolvePass } from "../passes/EnvironmentResolvePass.js";
import type { BloomPass } from "../passes/BloomPass.js";
import type { SurfacePresentPass } from "../surface/SurfacePresentPass.js";
import type { ViewRenderState } from "../ViewRenderState.js";
import type { ViewFrameBatch, ViewObservation } from "./RendererCore.js";

export interface EmptySceneFrameContext {
  readonly device: GPUDevice;
  readonly graphics: GraphicsContext;
  readonly environments: GPUSceneEnvironmentManager;
  readonly views: ViewManager;
  readonly graphCache: CompiledFrameGraphCache;
  readonly environmentResolve: EnvironmentResolvePass;
  readonly bloom: BloomPass;
  readonly fsr3Enabled: boolean;
  readonly bloomEnabled: boolean;
  readonly lensFlareEnabled: boolean;
  readonly frameCount: number;
  readonly deviceEpoch: number;
  readonly authoredBackgroundExposure: number;
  readonly authoredBackgroundBlur: number;
  readonly displayToneMapping: import("../post/PostProcessSettings.js").ToneMappingMode;
  observationOutput(observation: ViewObservation, batch: ViewFrameBatch): GPUTexture;
  presentFor(format: GPUTextureFormat): SurfacePresentPass;
  retireReflections(fence: Promise<void>, state: ViewRenderState): void;
}

export function renderEmptySceneFrame(
  ctx: EmptySceneFrameContext,
  observation: ViewObservation,
  batch: ViewFrameBatch,
  deltaSeconds: number
): boolean {
  const command = batch.frame.command;
  if (!batch.devicePrepared.has(ctx.device)) {
    GeometryProductBytePool.prepareDeviceFrame(ctx.device, command);
    ctx.graphics.encodeFrameMaintenance(command);
    batch.devicePrepared.add(ctx.device);
  }
  const { state, scene, world, view: descriptor } = observation;
  const source =
    scene.physical_environment.source === "physical" && world.physical === null
      ? "none"
      : scene.physical_environment.source;
  if (source === "authored" && !scene.lights.environment) {
    throw new Error("Authored environment source requires Scene.lights.environment");
  }
  const first = !batch.worlds.has(scene);
  batch.worlds.add(scene);
  const snapshot = batch.environmentSnapshots.get(scene)!;
  if (first) {
    const generation = world.physical?.record(command.gpu_encoder, snapshot, (buffer, data) =>
      command.writeBuffer(buffer, 0, data, 0, data.byteLength)
    );
    batch.worldEnvironment.set(scene, generation);
    batch.aborts.push(() => {
      world.physical?.abortViews();
      if (generation != null) {
        world.physical?.abort(generation);
      }
    });
    batch.commits.push((fence) => {
      world.physical?.commitViews(fence);
      if (generation != null) {
        world.physical?.commit(generation, fence);
      }
    });
  }
  const environment = ctx.environments.obtain(scene);
  if (first && (source === "authored" || scene.volumetrics.enabled)) {
    environment.lights.update(command, false, true);
  }
  const gpuView = ctx.views.obtain(descriptor, environment, state.camera);
  const policy = frameTemporalPolicy({
    internalWidth: state.width,
    internalHeight: state.height,
    outputWidth: state.outputWidth,
    outputHeight: state.outputHeight,
    fsr3Enabled: ctx.fsr3Enabled && descriptor.options.temporal !== false
  });
  const cloudsEnabled = scene.physical_environment.weather.snapshot().enabled;
  const fogEnabled = scene.volumetrics.enabled;
  const sourceKey = `${cloudsEnabled}/${fogEnabled}/${source}/${scene.lights.version}/${scene.physical_environment.solarEnabled}/${scene.physical_environment.aerialPerspectiveEnabled}`;
  if (state.historyRuntime !== null || state.environmentSourceKey !== sourceKey) {
    state.invalidate();
  }
  const weatherSnap = scene.weather.snapshot();
  const exposureHold =
    weatherSnap.enabled &&
    weatherSnap.controls.lightningEnabled &&
    weatherSnap.controls.exposureHoldEnabled &&
    weatherSnap.lightning.exposureHold;
  state.radiometry.beginFrame(scene.physical_environment.revision);
  state.exposure.prepareFrame(deltaSeconds, exposureHold);
  gpuView.setViewportSize(state.width, state.height, state.lastFence);
  gpuView.setJitter(0, 0);
  gpuView.update(command);
  const camera = gpuView.gpu_camera_state;
  batch.aborts.push(() => {
    state.atmosphereView.abort();
    state.fog.abort();
    state.nativeTaa.abort();
    state.fsr3.abort();
    state.seed.abort();
    state.exposure.abort();
  });
  const zeroClouds = cloudsEnabled;
  const zeroInlineClassify = policy === "native" && !zeroClouds;
  state.seed.prepare(
    state.width,
    state.height,
    policy === "upscale" ? "upscale" : "native",
    {
      view: state.camera.viewMatrix,
      projection: camera.projectionMatrix,
      inverseView: camera.view_matrix_inverse,
      inverseProjection: camera.projection_matrix_inverse,
      jitter: [0, 0],
      preExposure: 1
    },
    state.resetPending
  );
  state.seed.attach(
    command,
    policy === "bypass" ? "surface-writer" : zeroInlineClassify ? "inline-taa" : "classification"
  );
  if (policy === "native") {
    state.nativeTaa.prepareFrame(command, {
      width: state.width,
      height: state.height,
      jitter: [0, 0],
      reset: state.resetPending || !state.seed.frame.previousValid,
      inlineClassify: zeroInlineClassify,
      hasTransparencyMask: zeroClouds,
      historyReadIndex: state.seed.frame.historyReadIndex
    });
  } else if (policy === "upscale") {
    state.fsr3.prepareFrame(command, {
      renderWidth: state.width,
      renderHeight: state.height,
      outputWidth: state.outputWidth,
      outputHeight: state.outputHeight,
      jitter: [0, 0],
      cameraNear: state.camera.near,
      cameraFar: state.camera.far,
      cameraFovY: state.camera.fovRadians,
      cameraInfiniteFar: state.camera.isInfiniteFar,
      frameTimeMs: deltaSeconds * 1000,
      reset: state.resetPending || !state.seed.frame.previousValid,
      historyReadIndex: state.seed.frame.historyReadIndex
    });
  }
  const zeroPublication =
    scene.volumetrics.enabled && scene.volumetrics.heightFog.localLighting
      ? localLightPublication(environment.lights)
      : null;
  const zeroLocal = zeroPublication
    ? state.localLights.prepare({
        publication: zeroPublication,
        view: {
          width: state.width,
          height: state.height,
          near: state.camera.near,
          far: state.camera.far,
          depthConversion: [0, state.camera.near],
          projection: [camera.projectionMatrix[0]!, camera.projectionMatrix[5]!, 0, 0],
          view: state.camera.viewMatrix
        },
        frameIndex: ctx.frameCount,
        deviceEpoch: ctx.deviceEpoch,
        mode: zeroPublication.ids.length ? 1 : 0
      })
    : null;
  if (zeroLocal) {
    state.localLights.encode(command, zeroLocal);
  }
  const zeroFog = state.fog.stage(
    command,
    scene,
    state.camera,
    zeroLocal,
    batch.mediaSnapshots.get(scene)!,
    {
      viewProjection: camera.viewProjectionMatrix,
      inverseViewProjection: camera.view_projection_matrix_inverse,
      frameIndex: ctx.frameCount,
      lightningFlash: weatherSnap.enabled ? weatherSnap.lightning.fogFlashRgb : undefined,
      resetHistory: state.resetPending
    }
  );
  const zeroSelection =
    world.physical?.selectView(
      command,
      snapshot,
      [state.camera.worldMatrix[12]!, state.camera.worldMatrix[13]!, state.camera.worldMatrix[14]!],
      false,
      undefined,
      false,
      state.atmosphereView,
      camera.view_projection_matrix_inverse
    ).clouds ?? null;
  const zeroBindings = {
    fog: zeroFog,
    fogOwner: state.fog,
    localLights: zeroLocal,
    camera: camera.buffer,
    physical: world.physical,
    cloudView: state.clouds,
    cloudSelection: cloudsEnabled ? zeroSelection : null,
    authored: source === "authored" ? environment.lights.authoredIbl.backgroundTexture : null,
    output: ctx.observationOutput(observation, batch).createView(),
    settings: {
      source,
      exposure: ctx.authoredBackgroundExposure,
      blur: ctx.authoredBackgroundBlur,
      timeSeconds: snapshot.timeSeconds
    }
  };
  const graphKey = `zero/${cloudsEnabled}/${fogEnabled}/${descriptor.id}/${state.identity}/${world.identity}/${state.width}/${state.height}/${state.outputWidth}/${state.outputHeight}/${state.format}/${source}/${policy}/${ctx.bloomEnabled}/${ctx.lensFlareEnabled}`;
  const compiled = ctx.graphCache.getOrCreate(
    graphKey,
    () => {
      return lowerZeroGeometryEnvironment(
        state,
        zeroBindings,
        {
          policy,
          physical: world.physical,
          bloom: ctx.bloomEnabled,
          lensFlare: ctx.lensFlareEnabled,
          toneMapping: ctx.displayToneMapping
        },
        {
          environmentResolve: ctx.environmentResolve,
          bloom: ctx.bloom,
          present: ctx.presentFor(state.format)
        }
      );
    },
    { hit: () => {}, miss: () => {}, evict: () => {} }
  );
  command.encodeCompiledGraph(compiled, zeroBindings);
  batch.commits.push((fence) => {
    state.atmosphereView.commit();
    if (policy === "native") {
      state.nativeTaa.commit(fence);
      state.fsr3.releaseHistory();
    } else if (policy === "upscale") {
      state.fsr3.commit(fence);
      state.nativeTaa.releaseHistory();
    } else {
      state.nativeTaa.releaseHistory();
      state.fsr3.releaseHistory();
    }
    state.exposure.commit(fence);
    state.historyRuntime = null;
    state.environmentSourceKey = sourceKey;
    state.resetPending = false;
    state.temporalPolicy = policy;
    state.aoKey = null;
    state.reflectionColorKey = null;
    state.bootstrapShading = false;
    state.ao.releaseHistory();
    state.surface.releaseFrameResources();
    state.transparency.releaseFrameResources(fence);
    if (!cloudsEnabled) {
      state.clouds.release(fence);
      world.physical?.clouds.releaseIdle(fence);
    }
    if (fogEnabled) {
      state.fog.commit(fence);
    } else {
      state.fog.release(fence);
    }
    state.lightShafts.releaseTextures();
    state.precipitationOcclusion.release(fence);
    state.precipitation.release(fence);
    state.lightningBolt.release(fence);
    state.localLights.releaseFrameResources();
    state.lighting.releaseFrameResources();
    ctx.retireReflections(fence, state);
    state.lastFence = fence;
    world.lastFence = fence;
    state.frameCount++;
  });
  return true;
}
