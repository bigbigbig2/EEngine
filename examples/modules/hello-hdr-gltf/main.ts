import {
  load_environment_map,
  OrbitControls,
  ProjectionMappingType
} from "../../../engine/src/index.ts";
import { loadCookedScene } from "../../lib/cooked-scene.ts";
import { createDevToolsHost, DEMO_CAPTURE_BUDGET } from "../../shared/devtools-host.ts";
import { runExampleApp } from "../../shared/example-app.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";

const startupMarks: Record<string, number> = {};
function markStartup(name: string): void {
  startupMarks[name] = performance.now();
  performance.mark(`hello-hdr-gltf/${name}`);
}

const gpuErrors: string[] = [];
const devtoolsEnabled = new URLSearchParams(location.search).get("devtools") !== "0";

runExampleApp({
  id: "hello-hdr-gltf",
  title: "Hello HDR + glTF",
  mode: "cooked",
  customDevTools: true,
  onUncapturedError: (event) => {
    if (gpuErrors.length < 64) gpuErrors.push(event.error.message);
  },
  renderer: async (_query, loader) => {
    markStartup("start");
    const kernels = await loader.task("environment", "读取并校验本地图像处理内核", () => exampleImageKernels());
    markStartup("kernels-ready");
    return {
      preset: "minimal",
      imageTextureKernels: kernels,
      fixedExposure: 1,
      ...(devtoolsEnabled ? { devtoolsBudget: DEMO_CAPTURE_BUDGET } : {})
    };
  },
  camera: {
    near: 0.001,
    far: 10,
    fovDegrees: 45,
    position: [-0.06, 0.06, 0.085],
    target: [0, 0.033, 0]
  },
  controls: {
    kind: "orbit",
    enableDamping: true,
    dampingFactor: 0.08,
    enablePan: false,
    minDistance: 0.025,
    maxDistance: 0.2
  },
  panel: {
    subtitle: "Minimal HDR + Cooked glTF Baseline",
    nativeBaseline: true,
    physicalSky: false,
    modules: [],
    toneMapping: "engine"
  },
  async setup(ctx) {
    const { canvas, scene, camera, controls, loader, panel, setPhase, getRenderer, setRenderer, resize, setRunning, dispose } = ctx;
    const orbit = controls as OrbitControls;
    scene.physical_environment.source = "authored";

    const r = ctx.renderer;
    r.packed_visibility_hzb_enabled = false;
    r.packed_visibility_current_hzb_late_recheck_enabled = false;
    markStartup("renderer-ready");

    const loadAbort = new AbortController();
    const environmentReady = loader.task("assets", "读取 HDR 环境资源", () =>
      load_environment_map(
        "/modules/hello-hdr-gltf/assets/venice_sunset_1k.hdr",
        ProjectionMappingType.Equirectangular,
        loadAbort.signal
      )
    );

    setPhase("加载离线烘焙场景 (Offline Cooked AssetRelease)");
    markStartup("scene-load-started");
    let cookedScene: Awaited<ReturnType<typeof loadCookedScene>> | undefined = await loadCookedScene(
      r,
      scene,
      new URL("/modules/hello-hdr-gltf/assets/cooked/", window.location.origin).href,
      loadAbort.signal,
      setPhase
    );
    scene.lights.environment = await environmentReady;

    const sourceEvidence = {
      schema: cookedScene.manifest.schema,
      bounds: cookedScene.manifest.bounds,
      placements: cookedScene.manifest.placements,
      images: cookedScene.manifest.images.length
    };

    const { center, radius } = cookedScene.framing;
    const defaultTarget: readonly [number, number, number] = [center[0], center[1], center[2]];
    const defaultPos: readonly [number, number, number] = [center[0] - 0.06, center[1] + 0.027, center[2] + 0.085];
    orbit.minDistance = Math.max(radius * 0.4, 0.02);
    orbit.maxDistance = Math.max(radius * 5, 0.3);
    ctx.setCamera(defaultPos, defaultTarget, false);

    markStartup("scene-attached");
    void cookedScene.settled().catch((err) => loader.fail(err));

    let bgExposure = 1;
    let bgBlur = 0;
    let teardown: unknown = null;
    let lastReport: ReturnType<typeof diagnosticReport> | undefined;
    let disposed = false;

    const applyBackground = (): void => {
      getRenderer()?.setAuthoredBackgroundSettings({ exposure: bgExposure, blur: bgBlur });
    };

    if (panel) {
      const folder = panel.group("场景", "HDR 背景与场景", true);
      panel.note(folder, "Venice Mask (Cooked) · Venice Sunset HDR");
      panel.bind(folder, {
        label: "背景亮度",
        read: () => bgExposure,
        write: (v) => {
          bgExposure = v;
          applyBackground();
        },
        options: { min: 0, max: 2, step: 0.01 }
      });
      panel.bind(folder, {
        label: "背景模糊",
        read: () => bgBlur,
        write: (v) => {
          bgBlur = v;
          applyBackground();
        },
        options: { min: 0, max: 1, step: 0.01 }
      });
    }

    const diagnosticReport = () => {
      const owner = getRenderer();
      return {
        source: sourceEvidence,
        failure: null,
        gpuErrors: [...gpuErrors],
        running: !disposed,
        disposed,
        marks: { ...startupMarks },
        frame: owner?.frame_count ?? 0,
        refinement: owner?.sceneRefinementEvidence(scene) ?? null,
        initialization: owner?.device ? owner.initializationEvidence(scene) : null,
        memory: owner?.graphics ? owner.memoryEvidence() : null,
        accounting: owner?.graphics?.resource_accounting.snapshot() ?? null,
        geometry: owner?.sourcePublicationEvidence() ?? null,
        texture: owner?.graphics?.texture_residency_if_created?.evidence() ?? null,
        camera: {
          position: [camera.position.x, camera.position.y, camera.position.z],
          target: [orbit.target.x, orbit.target.y, orbit.target.z]
        },
        renderState: owner
          ? {
              vsm: owner.shadowVisibilityEnabled,
              environmentSource: scene.physical_environment.source,
              ao: owner.ambientOcclusionSettings,
              ssr: owner.screenSpaceReflectionsSettings,
              temporal: owner.fsr3_enabled,
              bloom: owner.bloom_enabled,
              resolution: owner.resolutionEvidence(),
              stages: owner.mainFrameGraphEvidence()?.program.stages ?? []
            }
          : null,
        teardown
      };
    };

    let devtoolsHost: ReturnType<typeof createDevToolsHost> | undefined;

    const releaseDiagnostic = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      loadAbort.abort();
      devtoolsHost?.disposeUi();
      const owner = getRenderer();
      if (owner?.device && cookedScene) {
        await cookedScene.dispose();
        cookedScene = undefined;
        await owner.device.queue.onSubmittedWorkDone();
        await Promise.resolve();
        const texture = owner.graphics.texture_residency_if_created?.evidence();
        teardown = {
          texture,
          textureOwnerZero:
            !texture ||
            (texture.allocatedBytes === 0 &&
              texture.residentTextureCount === 0 &&
              texture.retiringTextureCount === 0 &&
              texture.pendingTextureCount === 0 &&
              texture.quarantinedTextureCount === 0 &&
              (!texture.virtual ||
                (texture.virtual.sources === 0 &&
                  texture.virtual.resident === 0 &&
                  texture.virtual.stagingBytes === 0))),
          geometry: owner.sourcePublicationEvidence()
        };
      }
      lastReport = diagnosticReport();
      await dispose();
    };

    const recoverDiagnostic = async (): Promise<{ previousSession: string; session: string }> => {
      const previous = getRenderer();
      if (!previous || disposed) throw new Error("HDR Renderer is not active");
      setRunning(false);
      devtoolsHost?.disposeUi();
      const session = previous.devtoolsPort.read.sessionId;
      previous.device.destroy();
      await previous.device.lost;
      const recovered = await previous.recoverAfterDeviceLoss();
      setRenderer(recovered);
      loader.recovered(recovered);
      recovered.device.addEventListener("uncapturederror", (event) => {
        if (gpuErrors.length < 64) gpuErrors.push(event.error.message);
      });
      recovered.packed_visibility_hzb_enabled = false;
      recovered.packed_visibility_current_hzb_late_recheck_enabled = false;
      recovered.fsr3_enabled = false;
      recovered.temporal_jitter_enabled = false;
      recovered.bloom_enabled = false;
      applyBackground();
      resize();
      setRunning(true);
      return { previousSession: session, session: recovered.devtoolsPort.read.sessionId };
    };

    if (devtoolsEnabled) {
      devtoolsHost = createDevToolsHost({
        renderer: getRenderer,
        report: () => (lastReport ? { ...lastReport, disposed, teardown } : diagnosticReport()),
        release: releaseDiagnostic,
        setCamera(position, target, cut) {
          ctx.setCamera(position, target, cut);
        },
        closeView() {
          ctx.setCamera([-0.024, 0.043, 0.034], [0, 0.033, 0], true);
        }
      });
      Object.assign(window, { rendererDevTools: { ...devtoolsHost, recoverDevice: recoverDiagnostic } });
    }

    r.onFrameFinished.addOne(() => {
      void r.device.queue.onSubmittedWorkDone().then(() => {
        if (disposed || getRenderer() !== r) return;
        markStartup("first-completed-frame");
        canvas.dataset.initialization = JSON.stringify({
          marks: startupMarks,
          renderer: r.initializationEvidence(scene),
          texture: r.graphics.texture_residency.evidence(),
          preparation: r.texturePreparationEvidence(),
          geometry: r.sourcePublicationEvidence(),
          memory: r.memoryEvidence()
        });
      });
    });

    return {
      skipPrepare: true,
      report: diagnosticReport,
      framing: () => cookedScene?.framing,
      onAfterRender() {
        const owner = getRenderer();
        if (!owner || canvas.dataset.refinement) return;
        const refinement = owner.sceneRefinementEvidence(scene);
        if (refinement?.phase === "view-settled") {
          markStartup("view-settled");
          setPhase("就绪 · 拖动旋转，滚轮缩放");
          canvas.dataset.refinement = JSON.stringify({
            marks: startupMarks,
            refinement,
            renderer: owner.initializationEvidence(scene),
            geometry: owner.sourcePublicationEvidence(),
            memory: owner.memoryEvidence()
          });
        }
      },
      async onDispose() {
        disposed = true;
        loadAbort.abort();
        devtoolsHost?.disposeUi();
        if (cookedScene) {
          await cookedScene.dispose().catch(() => {});
          cookedScene = undefined;
        }
      }
    };
  }
});
