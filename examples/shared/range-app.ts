import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  FirstPersonControls,
  PerspectiveCamera,
  Renderer,
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  type AmbientOcclusionMode,
  type Scene,
  type ScreenSpaceReflectionResolution
} from "../../engine/src/index.ts";
import { globalIlluminationSettings } from "../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { ExampleLoadingScreen } from "./loading-screen.ts";
import {
  mountRangeHud,
  RANGE_CALIBRATION_VSM_SETTINGS,
  type RangeHudActionItem,
  type RangeHudCommandItem,
  type RangeHudHandle,
  type RangeHudOptions,
  type RangeHudPresetItem,
  type RangeHudToggleItem
} from "./range-hud.ts";

export interface RangeViewSpec {
  readonly label: string;
  readonly position: readonly number[];
  readonly target: readonly number[];
  readonly defaultPreset?: string;
}

export interface RangeFeatureFlags {
  readonly gi: boolean;
  readonly vsm: boolean;
  readonly ao: boolean;
  readonly aoMode: AmbientOcclusionMode;
  readonly ssr: boolean;
  readonly sky: boolean;
  readonly fog: boolean;
  readonly core8Limits: boolean;
  readonly renderScale: number;
  readonly profile: "performance" | "quality";
  readonly fixedExposure: number;
  readonly autoExposure: boolean;
}

export interface RangeRuntimeContext<TViewId extends string, TDynamics extends object> {
  readonly query: URLSearchParams;
  readonly flags: RangeFeatureFlags;
  readonly getRenderer: () => Renderer | undefined;
  readonly getScene: () => Scene;
  readonly getCurrentView: () => TViewId;
  readonly getDynamics: () => TDynamics;
  readonly getMotionSeconds: () => number;
  readonly setView: (id: TViewId, applyPreset?: boolean) => void;
  readonly setCamera: (position: readonly number[], target: readonly number[], cut?: boolean) => void;
  readonly setDynamics: (patch: Partial<TDynamics>) => void;
  readonly invalidate: () => void;
  readonly syncHud: () => void;
}

export interface RangeAppOptions<TViewId extends string, TDynamics extends object> {
  readonly id: string;
  readonly hookName: string;
  readonly badge: string;
  readonly title: string;
  readonly caseId: string;
  readonly views: Readonly<Record<TViewId, RangeViewSpec>>;
  readonly defaultView: TViewId;
  readonly defaultFixedExposure: number;
  readonly defaultProfile?: "performance" | "quality";
  readonly defaultRenderScale?: number;
  readonly defaultFlags?: Partial<Pick<RangeFeatureFlags, "gi" | "vsm" | "ao" | "ssr" | "sky" | "fog">>;
  readonly cameraNear?: number;
  readonly cameraFar?: number;
  readonly cameraFovDegrees?: number;
  readonly movementSpeed?: number;
  readonly weatherContext?: boolean;
  readonly updateWeatherWhenIdle?: boolean;
  readonly advanceFirstDynamicTick?: boolean;
  readonly alwaysUpdateDynamic?: boolean;
  readonly applyDefaultViewPresetOnBoot?: boolean;
  readonly applyPresetOnDigitKey?: boolean;
  readonly respectEcpPresetGuard?: boolean;
  readonly viewShortcuts?: readonly TViewId[];
  readonly presets?: readonly RangeHudPresetItem[];
  readonly builtins?: RangeHudOptions["builtins"];
  readonly extraCommands?: readonly RangeHudCommandItem[];
  readonly createDynamics?: () => TDynamics;
  readonly hudDynamicsKeys?: readonly (keyof TDynamics)[];
  readonly build: (ctx: RangeRuntimeContext<TViewId, TDynamics>) => {
    readonly scene: Scene;
    readonly meshCount: number;
    readonly bounds: unknown;
    readonly textures?: object;
    readonly getSunDir?: () => readonly number[];
    readonly getPreset?: () => string;
    readonly setLightPreset?: (preset: string) => void;
    readonly setSun?: (elevationDeg: number, azimuthDeg: number, intensity?: number) => void;
    readonly updateDynamic?: (seconds: number, state: TDynamics) => void;
    readonly onSelectView?: (id: TViewId, applyPreset: boolean) => void;
    readonly onAfterPreset?: (preset: string) => void;
    readonly onBootPreset?: (initialView: TViewId, initialPreset: string | null) => void;
    readonly extraReport?: () => Record<string, unknown>;
    readonly extraHook?: () => Record<string, unknown>;
    readonly extraToggles?: readonly RangeHudToggleItem[];
    readonly extraActions?: readonly RangeHudActionItem[];
    readonly onKeyDown?: (event: KeyboardEvent) => void;
  };
}

function queryFlag(query: URLSearchParams, key: string, fallback: boolean): boolean {
  const raw = query.get(key);
  return raw === null ? fallback : raw !== "0" && raw.toLowerCase() !== "false";
}

/**
 * Unified Proving-Ground host shared by M0–M6 calibration ranges and Lighting Parity.
 * Owns WebGPU bootstrap, URL bisection flags, FirstPersonControls, Resize, RangeHUD,
 * keyboard shortcuts, T1 Cycles texture registration, and deterministic `window[hookName]` automation.
 */
export function runRangeApp<
  TViewId extends string,
  TDynamics extends object = Record<string, boolean>
>(options: RangeAppOptions<TViewId, TDynamics>): void {
  const query = new URLSearchParams(location.search);
  const initialPaused = query.has("paused");
  const fixedExposure = Math.max(
    0.1,
    Math.min(64, Number(query.get("fixedExposure") ?? options.defaultFixedExposure))
  );
  const autoExposure = (query.get("exposure") ?? "fixed") === "auto";
  const defaultProfile = options.defaultProfile ?? "performance";
  const profile =
    query.get("profile") === "quality"
      ? "quality"
      : query.get("profile") === "performance"
        ? "performance"
        : defaultProfile;
  const df = options.defaultFlags ?? {};
  const flags: RangeFeatureFlags = {
    gi: queryFlag(query, "gi", df.gi ?? true),
    vsm: queryFlag(query, "vsm", df.vsm ?? true),
    ao: queryFlag(query, "ao", df.ao ?? true),
    aoMode: (query.get("aoMode") ?? AMBIENT_OCCLUSION_DEFAULT_SETTINGS.mode) as AmbientOcclusionMode,
    ssr: queryFlag(query, "ssr", df.ssr ?? true),
    sky: queryFlag(query, "sky", df.sky ?? true),
    fog: queryFlag(query, "fog", df.fog ?? false),
    core8Limits: queryFlag(query, "core8", false),
    renderScale: Math.max(
      0.5,
      Math.min(1.0, Number(query.get("renderScale") ?? options.defaultRenderScale ?? 1.0))
    ),
    profile,
    fixedExposure,
    autoExposure
  };
  const reflResParam = query.get("reflRes") as ScreenSpaceReflectionResolution | null;
  const viewIds = Object.keys(options.views) as TViewId[];
  const requestedView = query.get("view") as TViewId | null;
  const initialView: TViewId =
    requestedView && requestedView in options.views ? requestedView : options.defaultView;
  const initialPreset = query.get("preset");

  const canvas = document.getElementById("viewport") as HTMLCanvasElement;
  const phaseEl = document.getElementById("phase")!;

  let renderer: Renderer | undefined;
  let hud: RangeHudHandle | undefined;
  let ready = false;
  let paused = initialPaused;
  let disposed = false;
  let failure: string | null = null;
  let currentView: TViewId = initialView;
  let lastTime = performance.now();
  let rafId = 0;
  let motionSeconds = 0;
  const gpuErrors: string[] = [];
  const dynamics: TDynamics = options.createDynamics ? options.createDynamics() : ({} as TDynamics);
  const toggleKeys = (options.hudDynamicsKeys ?? (Object.keys(dynamics) as (keyof TDynamics)[])) as readonly (keyof TDynamics)[];

  const camera = new PerspectiveCamera();
  camera.near = options.cameraNear ?? 0.05;
  camera.far = options.cameraFar ?? 250;
  camera.fovDegrees = options.cameraFovDegrees ?? 50;
  const controls = new FirstPersonControls(camera, canvas);
  controls.movementSpeed = options.movementSpeed ?? 4.5;
  controls.lookSpeed = 0.16;
  controls.dampingFactor = 1;

  const invalidate = () => renderer?.invalidateTemporalHistory();
  const syncHud = () => hud?.sync();

  let built!: ReturnType<RangeAppOptions<TViewId, TDynamics>["build"]>;

  const anyDynamicActive = () => Object.values(dynamics).some(Boolean);
  const hudDynamicsActive = () => toggleKeys.some((k) => Boolean(dynamics[k]));

  const setCamera = (position: readonly number[], target: readonly number[], cut = true): void => {
    controls.stop();
    camera.position.set(position[0]!, position[1]!, position[2]!);
    camera.lookAt({ x: target[0]!, y: target[1]!, z: target[2]! });
    controls.setOrientation();
    camera.update();
    if (options.weatherContext && built) {
      built.scene.weather.setCameraContext(
        [position[0]!, position[1]!, position[2]!],
        [target[0]! - position[0]!, target[1]! - position[1]!, target[2]! - position[2]!]
      );
    }
    if (cut) invalidate();
  };

  const setView = (id: TViewId, applyPreset = false): void => {
    const pose = options.views[id];
    if (!pose) return;
    currentView = id;
    if (built.onSelectView) {
      built.onSelectView(id, applyPreset);
    } else if (applyPreset && pose.defaultPreset && built.setLightPreset) {
      built.setLightPreset(pose.defaultPreset);
      built.onAfterPreset?.(pose.defaultPreset);
    }
    setCamera(pose.position, pose.target, true);
    syncHud();
  };

  const setDynamics = (patch: Partial<TDynamics>): void => {
    const wasActive = anyDynamicActive();
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) (dynamics as Record<string, boolean>)[k] = Boolean(v);
    }
    const nowActive = anyDynamicActive();
    if (!nowActive) {
      motionSeconds = 0;
    } else if (options.advanceFirstDynamicTick && !wasActive && motionSeconds === 0) {
      motionSeconds = 1 / 60;
    }
    built.updateDynamic?.(motionSeconds, dynamics);
    syncHud();
  };

  built = options.build({
    query,
    flags,
    getRenderer: () => renderer,
    getScene: () => built.scene,
    getCurrentView: () => currentView,
    getDynamics: () => dynamics,
    getMotionSeconds: () => motionSeconds,
    setView,
    setCamera,
    setDynamics,
    invalidate,
    syncHud
  });

  if (built.textures) {
    const list = (Array.isArray(built.textures) ? built.textures : Object.values(built.textures)) as readonly {
      readonly label?: string;
    }[];
    (globalThis as { __EENGINE_T1_TEXTURE_SOURCES__?: Map<string, unknown> }).__EENGINE_T1_TEXTURE_SOURCES__ =
      new Map(list.filter((t) => typeof t?.label === "string").map((t) => [t.label!, t]));
  }

  const loader = new ExampleLoadingScreen({
    name: document.title,
    mode: "procedural",
    scene: () => built.scene
  });

  const resize = (): void => {
    if (!renderer || disposed) return;
    const width = Math.max(320, Math.floor(canvas.clientWidth || window.innerWidth));
    const height = Math.max(240, Math.floor(canvas.clientHeight || window.innerHeight));
    canvas.width = width;
    canvas.height = height;
    renderer.resize(width, height);
    camera.aspect = width / height;
    camera.update();
  };

  const stepOneFrame = (dt: number): void => {
    if (!renderer || disposed) return;
    const active = anyDynamicActive();
    if (dt > 0 && built.updateDynamic && (active || options.alwaysUpdateDynamic)) {
      motionSeconds += dt;
      built.updateDynamic(motionSeconds, dynamics);
    } else if (dt > 0 && options.updateWeatherWhenIdle && built.scene.weather.enabled && !paused) {
      built.scene.weather.update(dt);
    }
    controls.update(dt);
    camera.update();
    renderer.render(built.scene, camera, dt);
  };

  const loop = (now: number): void => {
    rafId = requestAnimationFrame(loop);
    if (disposed || !renderer || !ready) return;
    const dt = Math.min(Math.max((now - lastTime) / 1000, 0), 0.1);
    lastTime = now;
    if (!paused) stepOneFrame(dt);
  };

  const report = () => {
    const audit = renderer?.inspectAuditProducts();
    return {
      ready,
      paused,
      disposed,
      failure,
      gpuErrors: [...gpuErrors],
      frame: renderer?.frame_count ?? audit?.frameIndex ?? 0,
      view: currentView,
      ...(built.getPreset ? { preset: built.getPreset() } : {}),
      renderScale: audit ? +(audit.internalWidth / Math.max(1, audit.outputWidth)).toFixed(3) : flags.renderScale,
      meshCount: built.meshCount,
      ...(built.getSunDir ? { sunDirection: built.getSunDir() } : {}),
      ...(options.createDynamics ? { dynamics: { ...dynamics }, motionSeconds } : {}),
      gi: renderer?.globalIlluminationEvidence(built.scene) ?? null,
      resolution: renderer?.resolutionEvidence() ?? null,
      ...(built.extraReport ? built.extraReport() : {})
    };
  };

  const fail = (err: unknown): void => {
    const msg = err instanceof Error ? err.message : String(err);
    failure = msg;
    loader.fail(err);
    phaseEl.textContent = `Error: ${msg}`;
    console.error(`[${options.id}]`, err);
  };

  const release = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    ready = false;
    cancelAnimationFrame(rafId);
    hud?.dispose();
    hud = undefined;
    renderer?.destroy();
    renderer = undefined;
    phaseEl.textContent = "Released";
  };

  const start = async (): Promise<void> => {
    const context = canvas.getContext("webgpu");
    if (!navigator.gpu || !context) throw new Error("当前浏览器不支持 WebGPU");
    const ssrSettings = {
      ...SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
      enabled: flags.ssr,
      ...(reflResParam ? { reflectionResolution: reflResParam } : {})
    };
    renderer = new Renderer({
      quality: flags.profile,
      requiredLimits: { maxStorageBuffersPerShaderStage: flags.core8Limits ? 8 : 16 },
      enableVsm: flags.vsm,
      enablePhysicalEnvironment: flags.sky,
      ambientOcclusion: { ...AMBIENT_OCCLUSION_DEFAULT_SETTINGS, enabled: flags.ao, mode: flags.aoMode },
      screenSpaceReflections: ssrSettings,
      globalIllumination: globalIlluminationSettings({ enabled: flags.gi, profile: flags.profile }),
      autoExposure: flags.autoExposure,
      fixedExposure: flags.fixedExposure,
      renderScale: flags.renderScale
    });
    await loader.initialize(renderer, {
      context,
      ...(flags.core8Limits ? { requiredLimits: { maxStorageBuffersPerShaderStage: 8 } } : {})
    });
    renderer.device.addEventListener("uncapturederror", (event) => {
      gpuErrors.push(event.error.message);
      fail(event.error);
    });
    if (flags.vsm) {
      renderer.setVsmSettings(RANGE_CALIBRATION_VSM_SETTINGS);
    }
    renderer.bloom_enabled = false;
    renderer.devtools.setMode("off");
    if (!flags.autoExposure) renderer.setFixedExposure(flags.fixedExposure);
    resize();

    const applyBootPresets = (): void => {
      if (built.onBootPreset) {
        built.onBootPreset(initialView, initialPreset);
        return;
      }
      if (options.applyDefaultViewPresetOnBoot) {
        setView(initialView, true);
      }
      const skipForEcp = options.respectEcpPresetGuard && query.get("ecp") === "1";
      if (initialPreset && !skipForEcp && built.setLightPreset) {
        built.setLightPreset(initialPreset);
        built.onAfterPreset?.(initialPreset);
      }
    };

    applyBootPresets();
    await loader.prepare(renderer, built.scene);
    setView(initialView, false);

    const hasDynamics = toggleKeys.length > 0 && Boolean(built.updateDynamic);
    const shortcutIds = options.viewShortcuts ?? viewIds;
    hud = mountRangeHud({
      badge: options.badge,
      title: options.title,
      caseId: options.caseId,
      renderer: () => renderer,
      scene: () => built.scene,
      defaultFixedExposure: flags.fixedExposure,
      builtins: options.builtins,
      views: viewIds.map((id) => {
        const idx = shortcutIds.indexOf(id);
        return {
          id,
          label: options.views[id].label,
          shortcut: idx >= 0 && idx < 9 ? String(idx + 1) : undefined
        };
      }),
      getCurrentView: () => currentView,
      onSelectView: (id) => {
        setView(id as TViewId, true);
        invalidate();
      },
      ...(options.presets && built.getPreset && built.setLightPreset
        ? {
            presets: options.presets,
            getCurrentPreset: () => built.getPreset!(),
            onSelectPreset: (id: string) => {
              built.setLightPreset!(id);
              built.onAfterPreset?.(id);
              invalidate();
            }
          }
        : {}),
      ...(hasDynamics
        ? {
            isDynamicsActive: hudDynamicsActive,
            onToggleDynamics: (next: boolean) => {
              const all = Object.fromEntries(toggleKeys.map((k) => [k, next])) as Partial<TDynamics>;
              setDynamics(all);
            }
          }
        : {}),
      extraToggles: built.extraToggles,
      extraActions: built.extraActions,
      extraCommands: options.extraCommands,
      isPaused: () => paused,
      onTogglePause: (next) => {
        paused = next;
      },
      onStepFrame: () => stepOneFrame(1 / 60)
    });

    ready = true;
    phaseEl.textContent = "Ready";
    lastTime = performance.now();
    rafId = requestAnimationFrame(loop);
  };

  Object.assign(window, {
    [options.hookName]: {
      report,
      scene: built.scene,
      getRenderer: () => renderer,
      setView: (id: TViewId) => setView(id, false),
      setCamera,
      ...(built.setLightPreset
        ? {
            setLightPreset: (preset: string) => {
              built.setLightPreset!(preset);
              built.onAfterPreset?.(preset);
              invalidate();
              syncHud();
            }
          }
        : {}),
      ...(built.setSun
        ? {
            setSun: (elevationDeg: number, azimuthDeg: number, intensity?: number) => {
              built.setSun!(elevationDeg, azimuthDeg, intensity);
              invalidate();
            }
          }
        : {}),
      setDynamics,
      views: options.views,
      bounds: built.bounds,
      frames: (count = 1, dt = 1 / 60) => {
        if (!ready || !paused) throw new Error(`frames requires a ready paused ${options.hookName}`);
        for (let i = 0; i < count; i++) stepOneFrame(dt);
      },
      release,
      ...(built.extraHook ? built.extraHook() : {})
    }
  });

  canvas.addEventListener(
    "pointerdown",
    () => {
      controls.enabled = true;
      canvas.focus();
    },
    { capture: true }
  );
  window.addEventListener("resize", resize);
  window.addEventListener("keydown", (event) => {
    if ((event.target as HTMLElement)?.matches("input, select, textarea")) return;
    const shortcutIds = options.viewShortcuts ?? viewIds;
    const k = Number(event.key);
    if (Number.isInteger(k) && k >= 1 && k <= shortcutIds.length && !event.repeat) {
      setView(shortcutIds[k - 1]!, options.applyPresetOnDigitKey ?? true);
    }
    if (event.code === "KeyP" && !event.repeat) paused = !paused;
    if (event.code === "KeyM" && !event.repeat && toggleKeys.length > 0 && built.updateDynamic) {
      const next = !hudDynamicsActive();
      const all = Object.fromEntries(toggleKeys.map((key) => [key, next])) as Partial<TDynamics>;
      setDynamics(all);
    }
    built.onKeyDown?.(event);
  });
  window.addEventListener("pagehide", () => void release().catch(console.error), { once: true });

  void start().catch(fail);
}
