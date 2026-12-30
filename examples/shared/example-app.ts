import {
  FirstPersonControls,
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  Scene,
  type RendererConfig
} from "../../engine/src/index.ts";
import { createSceneHost, type SceneSample } from "./scene-host.ts";
export { resolveExampleRendererConfig } from "./example-config.ts";
import { ExampleDebugPanel } from "./debug-panel.ts";
import type { PanelDirectory } from "./panel-layout.ts";
import { mountDemoDevTools } from "./devtools-host.ts";
import { ExampleLoadingScreen } from "./loading-screen.ts";
import { allowPanelFrame } from "./panel-frame-control.ts";
import { ALL_EFFECT_MODULES, type EffectModule } from "./panel-modules.ts";
import { framingFromBounds, mountLibraryPanel, type LibraryPanelOptions } from "./panel-runtime.ts";

export type Vec3Tuple = readonly [number, number, number];

export interface ExampleCameraView {
  readonly label: string;
  readonly position: Vec3Tuple;
  readonly target: Vec3Tuple;
  readonly fovDegrees?: number;
}

export interface ExampleCameraOptions {
  readonly near?: number;
  readonly far?: number;
  readonly fovDegrees?: number;
  readonly position: Vec3Tuple;
  readonly target: Vec3Tuple;
}

export interface ExampleOrbitOptions {
  readonly kind: "orbit";
  readonly minDistance?: number;
  readonly maxDistance?: number;
  readonly maxPolarAngle?: number;
  readonly enablePan?: boolean;
  readonly dampingFactor?: number;
  readonly enableDamping?: boolean;
  readonly stopListenToKeyEvents?: boolean;
}

export interface ExampleFirstPersonOptions {
  readonly kind: "first-person";
  readonly movementSpeed?: number;
  readonly lookSpeed?: number;
  readonly dampingFactor?: number;
  readonly enableSpeedWheel?: boolean;
}

export type ExampleControlsOptions = ExampleOrbitOptions | ExampleFirstPersonOptions;

export interface ExamplePanelConfig {
  readonly title?: string;
  readonly subtitle?: string;
  readonly modules?: readonly EffectModule[];
  readonly physicalSky?: boolean;
  readonly nativeBaseline?: boolean;
  readonly defaultDirectory?: PanelDirectory;
  readonly postProcess?: LibraryPanelOptions["postProcess"];
  readonly weather?: LibraryPanelOptions["weather"];
  readonly singleDirectorPreset?: boolean;
  readonly toneMapping?: LibraryPanelOptions["toneMapping"];
  readonly cameraPresetsLabel?: string;
}

export interface ExampleAppContext {
  readonly id: string;
  readonly canvas: HTMLCanvasElement;
  readonly query: URLSearchParams;
  readonly renderer: Renderer;
  readonly getRenderer: () => Renderer | undefined;
  readonly setRenderer: (next: Renderer) => void;
  readonly scene: Scene;
  readonly getScene: () => Scene;
  readonly camera: PerspectiveCamera;
  readonly controls: OrbitControls | FirstPersonControls;
  readonly loader: ExampleLoadingScreen;
  readonly panel: ExampleDebugPanel | undefined;
  readonly setPhase: (text: string) => void;
  readonly setCamera: (position: Vec3Tuple, target: Vec3Tuple, cut?: boolean) => void;
  readonly selectView: (viewId: string) => void;
  readonly getActiveView: () => string;
  readonly resetCamera: () => void;
  readonly resize: () => void;
  readonly setRunning: (running: boolean) => void;
  readonly dispose: () => Promise<void>;
}

export interface ExampleSetupResult {
  readonly applyWorldSample?: (sample: SceneSample) => void;
  /** Optional externally-constructed Scene to replace the default empty scene. */
  readonly scene?: Scene;
  /** Optional pre-render hook executed before `renderer.render`. */
  readonly onFrame?: (dt: number, elapsedSeconds: number) => void;
  /** Optional post-render hook executed after `renderer.render`. */
  readonly onAfterRender?: (dt: number, elapsedSeconds: number) => void;
  /** Optional hook executed right after `loader.prepare` and panel mounting. */
  readonly onReady?: () => void;
  /** Optional hook invoked before camera view selection. */
  readonly onSelectView?: (viewId: string) => void;
  /** Optional custom keyboard handler (panel already handles KeyH and Digit1..9). */
  readonly onKeyDown?: (event: KeyboardEvent) => void;
  readonly onDispose?: () => void | Promise<void>;
  readonly report?: () => unknown;
  readonly framing?: () => { center: readonly number[]; radius: number } | undefined;
  readonly bounds?: ArrayLike<number>;
  /** Override panel options computed inside `setup` (e.g. weather/postProcess callbacks). */
  readonly panelOverrides?: Partial<ExamplePanelConfig>;
  /** Skip default `loader.prepare(renderer, scene)` (used by streaming cooked/asset scenes). */
  readonly skipPrepare?: boolean;
}

export interface ExampleAppOptions {
  readonly id: string;
  readonly title?: string;
  readonly mode?: "procedural" | "cooked";
  readonly canvasId?: string;
  readonly phaseId?: string;
  /**
   * Base RendererConfig (or async factory receiving `query` & `loader` for loading image kernels).
   * Defaults to `{ preset: "standard" }` (0.67× Native TSR v2 + all modern subsystems).
   */
  readonly renderer?:
    | RendererConfig
    | ((query: URLSearchParams, loader: ExampleLoadingScreen) => Promise<RendererConfig> | RendererConfig);
  readonly camera: ExampleCameraOptions;
  readonly controls?: ExampleControlsOptions;
  readonly views?: Readonly<Record<string, ExampleCameraView>>;
  readonly defaultView?: string;
  readonly panel?: boolean | ExamplePanelConfig;
  /** Set `true` if `setup` attaches its own custom `createDevToolsHost`. */
  readonly customDevTools?: boolean;
  readonly onUncapturedError?: (event: GPUUncapturedErrorEvent) => void;
  readonly setup: (ctx: ExampleAppContext) => Promise<ExampleSetupResult | void> | ExampleSetupResult | void;
}

export interface ExampleAppHandle {
  readonly dispose: () => Promise<void>;
}

/**
 * Standard lifecycle runner for EEngine examples.
 * Eliminates duplicated WebGPU bootstrap, URL parsing, ResizeObserver, camera wiring,
 * DevTools/ECP attachment, shared panel mounting, hotkeys, and disposal boilerplate.
 */
export function runExampleApp(options: ExampleAppOptions): ExampleAppHandle {
  const query = new URLSearchParams(location.search);
  const canvas = document.getElementById(options.canvasId ?? "viewport") as HTMLCanvasElement | null;
  if (!canvas) {
    throw new Error(`Missing canvas element #${options.canvasId ?? "viewport"}`);
  }
  const phaseEl = document.getElementById(options.phaseId ?? "phase");
  const setPhase = (text: string) => {
    if (phaseEl) phaseEl.textContent = text;
  };

  let scene = new Scene();
  const loader = new ExampleLoadingScreen({
    name: options.title ?? document.title,
    mode: options.mode ?? "procedural",
    scene: () => scene
  });

  const camera = new PerspectiveCamera();
  camera.near = options.camera.near ?? 0.05;
  camera.far = options.camera.far ?? 1000;
  camera.fovDegrees = options.camera.fovDegrees ?? 45;

  const ctrlSpec = options.controls ?? { kind: "orbit" };
  let controls: OrbitControls | FirstPersonControls;
  if (ctrlSpec.kind === "first-person") {
    const fps = new FirstPersonControls(camera, canvas);
    fps.movementSpeed = ctrlSpec.movementSpeed ?? 6;
    fps.lookSpeed = ctrlSpec.lookSpeed ?? 0.18;
    fps.dampingFactor = ctrlSpec.dampingFactor ?? 0.35;
    if (ctrlSpec.enableSpeedWheel !== undefined) fps.enableSpeedWheel = ctrlSpec.enableSpeedWheel;
    controls = fps;
  } else {
    const orbit = new OrbitControls(camera, canvas);
    orbit.enableDamping = ctrlSpec.enableDamping ?? true;
    orbit.dampingFactor = ctrlSpec.dampingFactor ?? 0.08;
    if (ctrlSpec.minDistance !== undefined) orbit.minDistance = ctrlSpec.minDistance;
    if (ctrlSpec.maxDistance !== undefined) orbit.maxDistance = ctrlSpec.maxDistance;
    if (ctrlSpec.maxPolarAngle !== undefined) orbit.maxPolarAngle = ctrlSpec.maxPolarAngle;
    if (ctrlSpec.enablePan !== undefined) orbit.enablePan = ctrlSpec.enablePan;
    if (ctrlSpec.stopListenToKeyEvents) orbit.stopListenToKeyEvents();
    controls = orbit;
  }

  let renderer: Renderer | undefined;
  let panel: ExampleDebugPanel | undefined;
  let setupResult: ExampleSetupResult | void;
  let disposeDevTools: (() => void) | undefined;
  let resizeObserver: ResizeObserver | undefined;
  let rafId = 0;
  let running = false;
  let disposed = false;
  let lastTime = performance.now();
  let elapsedSeconds = 0;
  const events = new AbortController();

  const views = options.views;
  const viewIds = views ? Object.keys(views) : [];
  const requestedView = query.get("view");
  let activeViewId =
    requestedView && views && requestedView in views
      ? requestedView
      : options.defaultView && views && options.defaultView in views
        ? options.defaultView
        : viewIds[0] ?? "";

  const setCamera = (position: Vec3Tuple, target: Vec3Tuple, cut = true): void => {
    camera.position.set(position[0], position[1], position[2]);
    camera.lookAt({ x: target[0], y: target[1], z: target[2] });
    if (controls instanceof OrbitControls) {
      controls.target.set(target[0], target[1], target[2]);
      controls.reset();
    } else {
      controls.stop();
      controls.setOrientation();
    }
    camera.update();
    if (cut) renderer?.invalidateTemporalHistory();
  };

  const host = createSceneHost(options.id, query, camera, () => scene, () => renderer, setCamera, (sample) => {
    if (!setupResult?.applyWorldSample) throw new Error("unsupported scene event: " + options.id);
    setupResult.applyWorldSample(sample);
  });
  let detachHost: (() => void) | undefined;

  const selectView = (viewId: string): void => {
    const v = views?.[viewId];
    if (!v) return;
    activeViewId = viewId;
    if (v.fovDegrees !== undefined) camera.fovDegrees = v.fovDegrees;
    setCamera(v.position, v.target, true);
    setupResult?.onSelectView?.(viewId);
    panel?.invalidate();
  };

  const resetCamera = (): void => {
    if (activeViewId && views?.[activeViewId]) {
      selectView(activeViewId);
      return;
    }
    setCamera(options.camera.position, options.camera.target, true);
  };

  if (activeViewId && views?.[activeViewId]) {
    const v = views[activeViewId]!;
    if (v.fovDegrees !== undefined) camera.fovDegrees = v.fovDegrees;
    setCamera(v.position, v.target, false);
  } else {
    setCamera(options.camera.position, options.camera.target, false);
  }

  const resize = (): void => {
    if (!renderer || disposed) return;
    const width = Math.max(320, Math.floor(canvas.clientWidth || window.innerWidth));
    const height = Math.max(240, Math.floor(canvas.clientHeight || window.innerHeight));
    renderer.resize(width, height);
    camera.aspect = width / height;
    camera.update();
    if (controls instanceof OrbitControls) controls.updateViewportSize();
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    running = false;
    detachHost?.();
    events.abort();
    if (rafId) cancelAnimationFrame(rafId);
    resizeObserver?.disconnect();
    disposeDevTools?.();
    panel?.dispose();
    controls.dispose();
    try {
      await setupResult?.onDispose?.();
    } finally {
      if (renderer) {
        await renderer.releaseScene(scene).catch(() => {});
        renderer.destroy();
        renderer = undefined;
      }
      loader.dispose();
    }
  };

  const frame = (now: number): void => {
    if (disposed) return;
    rafId = requestAnimationFrame(frame);
    if (!running || !renderer) return;
    const dt = Math.min(Math.max((now - lastTime) / 1000, 0), 0.1);
    lastTime = now;
    elapsedSeconds += dt;
    if (allowPanelFrame(renderer)) {
      controls.update(dt);
      setupResult?.onFrame?.(dt, elapsedSeconds);
      renderer.render(scene, camera, dt);
      setupResult?.onAfterRender?.(dt, elapsedSeconds);
    }
  };

  const start = async (): Promise<void> => {
    if (!navigator.gpu) {
      throw new Error("当前浏览器不支持 WebGPU，请使用支持 WebGPU 的 Chrome / Edge 浏览器。");
    }
    const context = canvas.getContext("webgpu");
    if (!context) {
      throw new Error("无法创建 WebGPU canvas context。");
    }

    const baseConfig =
      typeof options.renderer === "function" ? await options.renderer(query, loader) : options.renderer;
    const rendererConfig = host.configure(baseConfig);
    setPhase("初始化 WebGPU 与标准管线");
    renderer = new Renderer(rendererConfig);
    await loader.initialize(renderer, { context });
    if (disposed) return;

    renderer.device.addEventListener("uncapturederror", (event) => {
      options.onUncapturedError?.(event);
      console.error(`[${options.id}] WebGPU error: ${event.error?.message ?? event.error}`);
    });

    resize();
    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(canvas);
    window.addEventListener("resize", resize, { signal: events.signal });

    const hideUi = query.get("ecp") === "1" || query.get("hud") === "0";
    const wantPanel = options.panel !== false && !hideUi;
    const basePanelCfg: ExamplePanelConfig = typeof options.panel === "object" ? options.panel : {};
    if (wantPanel) {
      panel = new ExampleDebugPanel({
        title: basePanelCfg.title ?? options.title ?? document.title,
        subtitle:
          basePanelCfg.subtitle ??
          (rendererConfig.preset === "minimal"
            ? "Minimal OpenPBR Baseline"
            : `Standard · ${rendererConfig.quality ?? "balanced"} (${Math.round((rendererConfig.renderScale ?? 1) * 100)}% TSR)`)
      });
    }

    setPhase("构建场景");
    setupResult = await options.setup({
      id: options.id,
      canvas,
      query,
      renderer,
      getRenderer: () => renderer,
      setRenderer: (next) => {
        renderer = next;
      },
      scene,
      getScene: () => scene,
      camera,
      controls,
      loader,
      panel,
      setPhase,
      setCamera,
      selectView,
      getActiveView: () => activeViewId,
      resetCamera,
      resize,
      setRunning: (next) => {
        running = next;
      },
      dispose
    });
    if (disposed) return;
    if (setupResult?.scene) {
      scene = setupResult.scene;
    }

    if (!setupResult?.skipPrepare) {
      setPhase("准备 GPU 资源");
      await loader.prepare(renderer, scene);
      if (disposed) return;
    }

    if (panel) {
      const panelCfg: ExamplePanelConfig = { ...basePanelCfg, ...setupResult?.panelOverrides };
      const nativeBaseline = panelCfg.nativeBaseline ?? rendererConfig.preset === "minimal";
      const framingFn =
        setupResult?.framing ?? (setupResult?.bounds ? () => framingFromBounds(setupResult?.bounds) : undefined);
      mountLibraryPanel({
        id: options.id,
        panel,
        renderer: () => renderer,
        scene: () => scene,
        camera,
        controls: () => controls,
        canvas,
        modules: panelCfg.modules ?? (nativeBaseline ? [] : ALL_EFFECT_MODULES),
        physicalSky: panelCfg.physicalSky ?? Boolean(rendererConfig.enablePhysicalEnvironment),
        nativeBaseline,
        defaultDirectory: panelCfg.defaultDirectory,
        postProcess: panelCfg.postProcess,
        weather: panelCfg.weather,
        singleDirectorPreset: panelCfg.singleDirectorPreset,
        toneMapping: panelCfg.toneMapping,
        ...(views && viewIds.length > 0
          ? {
              cameraPresets: {
                label: panelCfg.cameraPresetsLabel ?? "预设机位",
                choices: viewIds.map((id) => ({ value: id, label: views[id]!.label })),
                read: () => activeViewId,
                write: (id) => selectView(id)
              }
            }
          : {}),
        resetCamera,
        release: dispose,
        report: setupResult?.report,
        framing: framingFn
      });
      panel.setEnabled(true);
    }

    if (!options.customDevTools && !hideUi && query.get("devtools") !== "0") {
      disposeDevTools = await mountDemoDevTools(renderer);
    }

    window.addEventListener(
      "keydown",
      (event) => {
        if ((event.target as HTMLElement)?.matches("input, select, textarea")) return;
        if (event.code === "KeyH" && !event.repeat) panel?.toggleCollapsed();
        const k = Number(event.key);
        if (Number.isInteger(k) && k >= 1 && k <= viewIds.length && !event.repeat) {
          selectView(viewIds[k - 1]!);
        }
        setupResult?.onKeyDown?.(event);
      },
      { signal: events.signal }
    );

    detachHost = host.attach();
    setupResult?.onReady?.();
    setPhase("就绪");
    running = true;
    lastTime = performance.now();
    rafId = requestAnimationFrame(frame);
  };

  window.addEventListener(
    "pagehide",
    () => {
      void dispose();
    },
    { once: true }
  );

  void start().catch((error) => {
    loader.fail(error);
    setPhase("初始化失败");
    console.error(error);
  });

  return { dispose };
}
