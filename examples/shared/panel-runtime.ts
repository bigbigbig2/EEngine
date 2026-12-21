import type {
  Renderer,
  Scene,
  PerspectiveCamera,
  OrbitControls,
  FirstPersonControls,
  RenderDebugViewName,
  HeightFogSettings,
  WeatherPresetId
} from "../../engine/src/index.ts";
import { RENDER_DEBUG_VIEW_OPTIONS } from "../../engine/src/debug/RenderDebugView.ts";
import { enrichAgentBridgeIfActive } from "../../engine/src/devtools.ts";
import type { ExampleDebugPanel, PanelOptionEntry } from "./debug-panel.ts";
import type { ExampleControls } from "./example-controls.ts";
import { ALL_EFFECT_MODULES, mountEffectModules, type EffectModule } from "./panel-modules.ts";
import {
  mountPostProcessControls,
  type PostProcessPanelController
} from "./post-process-controls.ts";
import {
  mountWeatherControls,
  type WeatherPanelController
} from "./weather-controls.ts";
import type { PanelDirectory } from "./panel-layout.ts";
import { buildScenePresetExport, formatPresetFilename } from "./panel-preset-export.ts";
import { downloadJson, photograph } from "./showcase-ui.ts";
import { PhysicalSkyControls } from "./physical-sky-controls.ts";
import { panelFrameControl, connectPanelFrameControl } from "./panel-frame-control.ts";
import { PHYSICAL_LIGHTING_DIAGNOSTICS } from "../../engine/src/render/environment/PhysicalEnvironmentState.ts";

export type LibraryPanelOptions = {
  id: string;
  panel: ExampleDebugPanel;
  ui?: ExampleControls;
  renderer: () => Renderer | undefined;
  scene: () => Scene | undefined;
  camera: PerspectiveCamera;
  controls: () => OrbitControls | FirstPersonControls | undefined;
  canvas: HTMLCanvasElement;
  modules: readonly EffectModule[];
  physicalSky?: boolean;
  nativeBaseline?: boolean;
  /** Optional initial active directory override. */
  defaultDirectory?: PanelDirectory;
  /** Optional scene camera presets mounted at the top of「相机 → 导航与机位」. */
  cameraPresets?: {
    label?: string;
    choices: readonly { value: string; label: string }[];
    read: () => string;
    write: (value: string) => void;
  };
  /** Mount the full-stack L0–L3 Post-Processing module under "后处理"
   * and suppress duplicate legacy Bloom / ToneMap / EV controls. */
  postProcess?:
    | boolean
    | {
        onPostProcessChange?: () => void;
        onControllerReady?: (ctrl: PostProcessPanelController) => void;
      };
  /** Mount the full Dynamic Sky & Weather module under "环境" (replaces legacy Sun/Sky folder). */
  weather?:
    | boolean
    | {
        onWeatherChange?: () => void;
        onPresetSelect?: (preset: WeatherPresetId) => void;
        onResetPreset?: () => void;
        onDisableWeather?: () => void;
        baseFogOverrides?: () => Partial<HeightFogSettings> | undefined;
        onControllerReady?: (ctrl: WeatherPanelController) => void;
      };
  /** Suppress redundant per-module preset dropdowns and module reset buttons when host owns one Director Preset. */
  singleDirectorPreset?: boolean;
  resetCamera: () => void;
  release: () => void | Promise<void>;
  report?: () => unknown;
  framing?: () => { center: readonly number[]; radius: number } | undefined;
  toneMapping?: "engine" | "neutral" | "aces" | "reinhard";
  sky?: {
    azimuth: () => number;
    elevation: () => number;
    direction: (azimuth: number, elevation: number) => void;
  };
  dynamicSun?: PhysicalSkyControls;
  applySunDirection?: (direction: readonly [number, number, number]) => void;
};

const LIGHTING_DIAGNOSTIC_LABELS: Record<keyof typeof PHYSICAL_LIGHTING_DIAGNOSTICS, string> = {
  all: "完整光照 (All)",
  "background-only": "仅天空背景",
  "diffuse-only": "仅漫反射 (Diffuse)",
  "specular-only": "仅镜面反射 (Specular)",
  "direct-only": "仅直接光 (Direct)",
  "aerial-only": "仅空气透视 (Aerial)",
  "base-specular-only": "仅基础高光 (Base Specular)",
  "coat-only": "仅清漆层 (Clearcoat)",
  "emissive-only": "仅自发光 (Emissive)"
};

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length !== 6) return [1, 1, 1];
  const n = Number.parseInt(clean, 16);
  if (!Number.isFinite(n)) return [1, 1, 1];
  return [((n >>> 16) & 0xff) / 255, ((n >>> 8) & 0xff) / 255, (n & 0xff) / 255];
}

function debugViewCategory(view: string): string {
  if (view === "none") return "最终画面";
  if (view.startsWith("ao-") || view.startsWith("ambient-occlusion")) return "32-bit VBAO";
  if (view.startsWith("screen-space-reflection-")) return "混合反射";
  if (view.startsWith("gi-")) return "GI 全局光照";
  if (view.startsWith("vt-")) return "虚拟纹理 (VT)";
  if (
    view === "linear-hdr" ||
    view === "indirect-diffuse" ||
    view === "indirect-specular" ||
    view === "velocity" ||
    view === "history-validity" ||
    view === "reactive"
  ) {
    return "光照与时域";
  }
  return "几何与材质";
}

export function framingFromBounds(bounds: ArrayLike<number> | undefined) {
  if (!bounds || bounds.length < 6) return;
  const center = [0, 1, 2].map((axis) => (bounds[axis]! + bounds[axis + 3]!) * 0.5);
  const radius = Math.hypot(...[0, 1, 2].map((axis) => (bounds[axis + 3]! - bounds[axis]!) * 0.5));
  return radius > 0 && Number.isFinite(radius) && center.every(Number.isFinite)
    ? { center, radius }
    : undefined;
}

/** Mounted after the scene's startup preset. Reads never initialize effects. */
export function mountLibraryPanel(options: LibraryPanelOptions): void {
  const { panel, ui, renderer, camera, canvas } = options;
  if (panel.disposed) return;
  const initialRenderer = renderer();
  if (!initialRenderer) throw new Error("共享面板必须在 Renderer 就绪后挂载");
  panel.element.dataset.example = options.id;
  const singlePreset = Boolean(options.singleDirectorPreset);

  // Unified A5-aware lighting modules: non-baseline scenes expose all 4 effects + BendSSS
  // (disabled effects stay collapsed at 0 Pass / 0 B until toggled on).
  const mountedModules: readonly EffectModule[] = options.nativeBaseline
    ? options.modules
    : ALL_EFFECT_MODULES;
  mountEffectModules(panel, renderer, mountedModules, ui, {
    hideModuleReset: singlePreset,
    scene: options.nativeBaseline ? undefined : options.scene
  });

  let weatherCtrl: WeatherPanelController | undefined;
  if (options.weather) {
    const wCfg = typeof options.weather === "object" ? options.weather : {};
    weatherCtrl = mountWeatherControls({
      panel,
      renderer,
      scene: options.scene,
      onWeatherChange: wCfg.onWeatherChange,
      onPresetSelect: wCfg.onPresetSelect,
      onResetPreset: wCfg.onResetPreset,
      onDisableWeather: wCfg.onDisableWeather,
      baseFogOverrides: wCfg.baseFogOverrides,
      hidePresetDropdown: singlePreset
    });
    wCfg.onControllerReady?.(weatherCtrl);
  }

  const hasFullPostProcess = !options.nativeBaseline && Boolean(options.scene());
  const output = panel.group("后处理", "输出与重建", !hasFullPostProcess);
  const exposure = panel.group("后处理", "曝光与测光", false);

  if (hasFullPostProcess) {
    const ppCfg = typeof options.postProcess === "object" ? options.postProcess : {};
    const ppCtrl = mountPostProcessControls({
      panel,
      renderer,
      scene: options.scene,
      onPostProcessChange: ppCfg.onPostProcessChange,
      hidePresetDropdown: singlePreset
    });
    ppCfg.onControllerReady?.(ppCtrl);
  }

  const navigation = panel.group("相机", "导航与机位", true);
  const geometry = panel.group("几何", "虚拟几何与剔除", true);
  const diagnostic = panel.group("诊断", "画面诊断", true);
  const resources = panel.group("诊断", "帧控与生命周期", false);

  const frameControl = panelFrameControl(initialRenderer);
  panel.onDispose(connectPanelFrameControl(initialRenderer));
  panel.onDispose(
    enrichAgentBridgeIfActive({
      exampleId: options.id,
      controls: options.controls,
      cameraPresets: options.cameraPresets,
      setUiVisible: (visible) => {
        panel.setVisible(visible);
      },
      frameControl: {
        isPaused: () => frameControl.paused,
        setPaused: (paused) => {
          frameControl.paused = paused;
          frameControl.stepFrom = null;
          frameControl.awaiting = false;
        },
        stepFrame: () => {
          frameControl.stepFrom = initialRenderer.frame_count;
          frameControl.awaiting = false;
        }
      }
    })
  );
  panel.bind(resources, {
    label: "暂停渲染",
    read: () => frameControl.paused,
    write: (value) => {
      frameControl.paused = value;
      frameControl.stepFrom = null;
      frameControl.awaiting = false;
    }
  });
  panel.action(
    resources,
    "单步提交一帧",
    () => {
      frameControl.stepFrom = initialRenderer.frame_count;
      frameControl.awaiting = false;
    },
    () => !frameControl.paused
  );

  for (const key of ["fsr3", "temporal", "render-scale", "jitter", "bloom", "tone-mapping"])
    ui?.place(key, output);
  for (const key of ["exposure", "fixed-exposure", "display-exposure"]) ui?.place(key, exposure);
  const edit = (key: string, value: string | number | boolean, apply: () => void) => {
    if (ui?.has(key)) ui.edit(key, value);
    apply();
  };

  // ── 后处理 → 输出与重建 ──
  const postDir = panel.directory("后处理");
  const syncOutputBadge = () => {
    const r = renderer();
    if (!r) return;
    if (options.nativeBaseline) {
      output.setBadge?.("基线", "info");
    } else if (r.fsr3_enabled) {
      const pct = Math.round(r.internal_resolution_scale * 100);
      output.setBadge?.(pct >= 100 ? "TAA 100%" : `TSR ${pct}%`, "on");
    } else {
      output.setBadge?.("原生", "off");
    }
  };
  syncOutputBadge();
  panel.onRefresh(syncOutputBadge, { folder: postDir });

  if (!options.nativeBaseline) {
    panel.bind(output, {
      label: "画质与超分档位",
      read: () => {
        const r = renderer();
        if (!r) return "balanced";
        if (r.quality_preset) return r.quality_preset;
        const s = r.internal_resolution_scale;
        return s >= 0.95 ? "quality" : s <= 0.62 ? "performance" : "balanced";
      },
      write: (value) => {
        const r = renderer();
        if (!r) return;
        const q = value as "quality" | "balanced" | "performance";
        r.setQualityPreset(q);
        const scale = r.internal_resolution_scale;
        if (ui?.has("render-scale")) ui.set("render-scale", scale);
        syncOutputBadge();
        panel.invalidate();
      },
      options: {
        options: {
          "Balanced · 0.67× Native TSR v2（推荐）": "balanced",
          "Quality · 1.00× Native TAA": "quality",
          "Performance · 0.58× Native TSR v2": "performance"
        }
      }
    });
  }

  panel.bind(output, {
    label: "Native TSR v2 时域重建",
    read: () => renderer()?.fsr3_enabled ?? false,
    write: (value) => {
      if (!value) edit("render-scale", 1, () => renderer()?.setResolutionScale(1));
      edit(ui?.has("fsr3") ? "fsr3" : "temporal", value, () => {
        renderer()!.fsr3_enabled = value;
      });
      syncOutputBadge();
    },
    disabled: () => options.nativeBaseline ?? false
  });
  panel.bind(output, {
    label: "内部渲染比例",
    read: () => renderer()?.internal_resolution_scale ?? 1,
    write: (value) => {
      edit("render-scale", value, () => renderer()?.setResolutionScale(value));
      syncOutputBadge();
    },
    disabled: () => options.nativeBaseline || !renderer()?.fsr3_enabled,
    options: { min: 0.5, max: 1, step: 0.05 }
  });
  panel.bind(output, {
    label: "相机抖动（诊断）",
    read: () => renderer()?.temporal_jitter_enabled ?? false,
    write: (value) =>
      edit("jitter", value, () => {
        renderer()!.temporal_jitter_enabled = value;
      }),
    disabled: () => options.nativeBaseline || !renderer()?.fsr3_enabled
  });
  if (!hasFullPostProcess) {
    panel.bind(output, {
      label: "Bloom",
      read: () => renderer()?.bloom_enabled ?? false,
      write: (value) =>
        edit("bloom", value, () => {
          renderer()!.bloom_enabled = value;
        }),
      disabled: () => options.nativeBaseline ?? false
    });
  }

  let tone = options.toneMapping ?? (ui?.value("tone-mapping") || "engine");
  const startupTone = tone;
  if (!hasFullPostProcess) {
    panel.bind(output, {
      label: "色调映射",
      read: () => tone,
      write: (value) => {
        edit("tone-mapping", value, () =>
          renderer()?.setToneMapping(value as "engine" | "neutral" | "aces" | "reinhard")
        );
        tone = value;
      },
      options: {
        options: {
          "EEngine / GT7": "engine",
          Neutral: "neutral",
          "ACES Fitted (three.js)": "aces",
          Reinhard: "reinhard"
        }
      }
    });
  }

  panel.action(output, "浏览器全屏", async () => {
    await document.documentElement.requestFullscreen();
  });
  panel.action(output, "保存当前画面 PNG", () =>
    photograph(canvas, `${options.id}-${renderer()?.frame_count}.png`)
  );

  const outputPreset = {
    scale: initialRenderer.internal_resolution_scale,
    fsr: initialRenderer.fsr3_enabled,
    jitter: initialRenderer.temporal_jitter_enabled,
    bloom: initialRenderer.bloom_enabled,
    autoExposure: initialRenderer.autoExposureEnabled,
    exposure: initialRenderer.fixedExposure,
    exposureSettings: { ...initialRenderer.exposureSettings }
  };

  // Existing scene actions use these ports too.
  for (const key of ["exposure", "fixed-exposure"])
    if (ui?.has(key))
      ui.connect(key, {
        read: () => renderer()?.fixedExposure ?? outputPreset.exposure,
        write: (value) => {
          const r = renderer();
          if (!r) return;
          if (r.autoExposureEnabled) r.setAutoExposure(false, Number(value));
          else r.setFixedExposure(Number(value));
        }
      });

  // ── 后处理 → 曝光与测光（支持零重载运行时热切换自动 / 固定曝光） ──
  const isAutoExposureNow = () => renderer()?.autoExposureEnabled ?? true;
  const syncExposureBadge = () => {
    const r = renderer();
    if (!r) return;
    if (r.autoExposureEnabled) {
      exposure.setBadge?.("自动", "auto");
    } else {
      exposure.setBadge?.(`固定 ×${r.fixedExposure.toFixed(2)}`, "info");
    }
  };
  syncExposureBadge();
  panel.onRefresh(syncExposureBadge, { folder: postDir });

  panel.bind(exposure, {
    label: "启用 GPU 自动曝光",
    read: () => isAutoExposureNow(),
    write: (value) => {
      renderer()?.setAutoExposure(value);
      syncExposureBadge();
      panel.invalidate();
    }
  });

  panel.bind(exposure, {
    label: "固定曝光倍率",
    read: () => renderer()?.fixedExposure ?? 1,
    write: (value) => {
      edit(ui?.has("exposure") ? "exposure" : "fixed-exposure", value, () => {
        const r = renderer();
        if (!r) return;
        if (r.autoExposureEnabled) r.setAutoExposure(false, value);
        else r.setFixedExposure(value);
      });
      syncExposureBadge();
    },
    disabled: () => isAutoExposureNow(),
    options: { min: 0.05, max: 16, step: 0.05 }
  });

  const aeDisabled = () => !isAutoExposureNow();
  panel.bind(exposure, {
    label: "目标中灰 KeyValue",
    read: () => renderer()?.exposureSettings.keyValue ?? 0.18,
    write: (v) => {
      renderer()?.setExposureSettings({ keyValue: v });
    },
    disabled: aeDisabled,
    options: { min: 0.04, max: 0.5, step: 0.01 }
  });
  panel.bind(exposure, {
    label: "亮部适应速度 (speedUp)",
    read: () => renderer()?.exposureSettings.speedUp ?? 3,
    write: (v) => {
      renderer()?.setExposureSettings({ speedUp: v });
    },
    disabled: aeDisabled,
    options: { min: 0.1, max: 16, step: 0.2 }
  });
  panel.bind(exposure, {
    label: "暗部适应速度 (speedDown)",
    read: () => renderer()?.exposureSettings.speedDown ?? 1,
    write: (v) => {
      renderer()?.setExposureSettings({ speedDown: v });
    },
    disabled: aeDisabled,
    options: { min: 0.1, max: 16, step: 0.2 }
  });
  panel.bind(exposure, {
    label: "中央加权测光",
    read: () => renderer()?.exposureSettings.meteringCenterWeight ?? 0,
    write: (v) => {
      renderer()?.setExposureSettings({ meteringCenterWeight: v });
    },
    disabled: aeDisabled,
    options: { min: 0, max: 1, step: 0.05 }
  });

  const aeAdv = panel.folder("测光分位与高光保护", false, exposure);
  panel.bind(aeAdv, {
    label: "暗部分位点 (low)",
    read: () => renderer()?.exposureSettings.lowPercentile ?? 0.6,
    write: (v) => {
      renderer()?.setExposureSettings({ lowPercentile: v });
    },
    disabled: aeDisabled,
    options: { min: 0.05, max: 0.9, step: 0.02 }
  });
  panel.bind(aeAdv, {
    label: "亮部分位点 (high)",
    read: () => renderer()?.exposureSettings.highPercentile ?? 0.95,
    write: (v) => {
      renderer()?.setExposureSettings({ highPercentile: v });
    },
    disabled: aeDisabled,
    options: { min: 0.5, max: 0.99, step: 0.01 }
  });
  panel.bind(aeAdv, {
    label: "高光保护分位点",
    read: () => renderer()?.exposureSettings.highlightPercentile ?? 0.98,
    write: (v) => {
      renderer()?.setExposureSettings({ highlightPercentile: v });
    },
    disabled: aeDisabled,
    options: { min: 0.8, max: 1.0, step: 0.005 }
  });
  panel.bind(aeAdv, {
    label: "高光保护裕度 (stops)",
    read: () => renderer()?.exposureSettings.highlightHeadroom ?? 2,
    write: (v) => {
      renderer()?.setExposureSettings({ highlightHeadroom: v });
    },
    disabled: aeDisabled,
    options: { min: 0, max: 8, step: 0.25 }
  });
  panel.bind(aeAdv, {
    label: "高光统计带宽",
    read: () => renderer()?.exposureSettings.highlightBand ?? 0,
    write: (v) => {
      renderer()?.setExposureSettings({ highlightBand: v });
    },
    disabled: aeDisabled,
    options: { min: 0, max: 0.25, step: 0.01 }
  });
  panel.bind(aeAdv, {
    label: "最低适应亮度 (EV)",
    read: () => renderer()?.exposureSettings.minAdaptedLogLuminance ?? -12,
    write: (v) => {
      renderer()?.setExposureSettings({ minAdaptedLogLuminance: v });
    },
    disabled: aeDisabled,
    options: { min: -12, max: 6, step: 0.5 }
  });
  panel.bind(aeAdv, {
    label: "最高适应亮度 (EV)",
    read: () => renderer()?.exposureSettings.maxAdaptedLogLuminance ?? 16,
    write: (v) => {
      renderer()?.setExposureSettings({ maxAdaptedLogLuminance: v });
    },
    disabled: aeDisabled,
    options: { min: -2, max: 16, step: 0.5 }
  });

  panel.action(
    exposure,
    "重置自动曝光适应",
    () => {
      renderer()?.resetExposure();
    },
    aeDisabled
  );

  let presentationEv = ui?.has("display-exposure") ? ui.number("display-exposure") : 0;
  const startupEv = presentationEv;
  if (!hasFullPostProcess) {
    panel.bind(exposure, {
      label: "显示曝光补偿（EV）",
      read: () => (ui?.has("display-exposure") ? ui.number("display-exposure") : presentationEv),
      write: (value) => {
        edit("display-exposure", value, () => renderer()?.setPresentationExposure(2 ** value));
        presentationEv = value;
      },
      options: { min: -8, max: 8, step: 0.25 }
    });
  } else {
    panel.note(exposure, "手动 EV 偏移已收口至「色调映射、调色与 3D LUT → 曝光补偿 (EV)」，避免双重叠加。");
  }

  const exposureReport = panel.note(exposure, "点击下方按钮采样一次 GPU 测光读数");
  panel.action(exposure, "采样 GPU 曝光读数", async () => {
    const owner = renderer();
    const s = options.scene();
    if (!owner) return;
    const d = await owner.readExposureDiagnostics();
    if (!panel.disposed && renderer() === owner && options.scene() === s) {
      const evSign = d.compensationEv >= 0 ? "+" : "";
      exposureReport.textContent = `当前曝光 ×${d.exposure.toFixed(3)} · 适应亮度 ${d.adaptedLuminance.toFixed(3)} · 测光 ${d.meteredLuminance.toFixed(3)} · 补偿 ${evSign}${d.compensationEv.toFixed(2)} EV`;
    }
  });

  panel.action(output, "恢复本示例输出预设", () => {
    edit(ui?.has("fsr3") ? "fsr3" : "temporal", outputPreset.fsr, () => {
      renderer()!.fsr3_enabled = outputPreset.fsr;
    });
    edit("render-scale", outputPreset.scale, () => renderer()?.setResolutionScale(outputPreset.scale));
    edit("jitter", outputPreset.jitter, () => {
      renderer()!.temporal_jitter_enabled = outputPreset.jitter;
    });
    if (!hasFullPostProcess) {
      edit("bloom", outputPreset.bloom, () => {
        renderer()!.bloom_enabled = outputPreset.bloom;
      });
    }
    renderer()?.setAutoExposure(outputPreset.autoExposure, outputPreset.exposure);
    if (outputPreset.autoExposure) {
      renderer()?.setExposureSettings(outputPreset.exposureSettings);
      renderer()?.resetExposure();
    } else if (ui?.has("exposure") || ui?.has("fixed-exposure")) {
      ui.set(ui.has("exposure") ? "exposure" : "fixed-exposure", outputPreset.exposure);
    }
    syncExposureBadge();
    if (!hasFullPostProcess) {
      edit("display-exposure", startupEv, () => renderer()?.setPresentationExposure(2 ** startupEv));
      presentationEv = startupEv;
      edit("tone-mapping", startupTone, () =>
        renderer()?.setToneMapping(startupTone as "engine" | "neutral" | "aces" | "reinhard")
      );
      tone = startupTone;
    }
    syncOutputBadge();
  });
  if (options.nativeBaseline) {
    panel.note(output, "保留本示例极简原生基线：时域重建、抖动与 Bloom 锁定关闭。");
  }

  // ── 相机 → 导航与机位 ──
  if (options.cameraPresets) {
    const presets = options.cameraPresets;
    panel.bind(navigation, {
      label: presets.label ?? "精选机位",
      read: presets.read,
      write: presets.write,
      options: {
        options: presets.choices.map((c) => ({ value: c.value, label: c.label }))
      }
    });
  }
  panel.action(navigation, "恢复初始视角", options.resetCamera);
  panel.action(
    navigation,
    "框选完整场景",
    () => {
      const framing = options.framing?.();
      if (!framing || !Number.isFinite(framing.radius) || framing.radius <= 0)
        throw new Error("完整场景边界尚不可用");
      const [x, y, z] = framing.center;
      const halfFov = Math.atan(Math.tan((camera.fovDegrees * Math.PI) / 360) * Math.min(1, camera.aspect));
      const distance = (framing.radius / Math.sin(halfFov)) * 1.15;
      const length = Math.hypot(0.6, 0.4, 0.7);
      camera.position.set(
        x! + (distance * 0.6) / length,
        y! + (distance * 0.4) / length,
        z! + (distance * 0.7) / length
      );
      const controls = options.controls();
      if (controls && "target" in controls) {
        controls.maxDistance = Math.max(controls.maxDistance, distance);
        controls.target.set(x!, y!, z!);
        camera.lookAt(controls.target);
        controls.reset();
      } else if (controls) {
        controls.lookAt(x!, y!, z!);
        controls.stop();
      }
      camera.far = Math.max(camera.far, distance + framing.radius * 2);
      camera.update();
      renderer()?.invalidateTemporalHistory();
    },
    () => !options.framing?.()
  );
  panel.bind(navigation, {
    label: "视野角（°）",
    read: () => camera.fovDegrees,
    write: (value) =>
      edit("fov", value, () => {
        camera.fovDegrees = value;
        camera.update();
        renderer()?.invalidateTemporalHistory();
      }),
    options: { min: 15, max: 110, step: 1 }
  });
  const controls = options.controls();
  if (controls && "target" in controls) {
    for (const [key, label, ctrlOpts] of [
      ["enableDamping", "环绕阻尼", {}],
      ["dampingFactor", "阻尼系数", { min: 0.01, max: 0.5, step: 0.01 }],
      ["rotateSpeed", "旋转速度", { min: 0.1, max: 4.0, step: 0.1 }]
    ] as const) {
      panel.bind(navigation, {
        label,
        read: () => controls[key],
        write: (value) => {
          (controls as unknown as Record<string, unknown>)[key] = value;
        },
        options: ctrlOpts
      });
    }
  } else if (controls) {
    for (const [key, label, ctrlOpts] of [
      ["movementSpeed", "移动速度（m/s）", { min: 0.5, max: 80, step: 0.5 }],
      ["lookSpeed", "观察灵敏度", { min: 0.05, max: 2.0, step: 0.05 }],
      ["dampingFactor", "阻尼系数", { min: 0.01, max: 0.5, step: 0.01 }],
      ["autoForward", "自动前进", {}]
    ] as const) {
      panel.bind(navigation, {
        label,
        read: () => controls[key],
        write: (value) => {
          (controls as unknown as Record<string, unknown>)[key] = value;
        },
        options: ctrlOpts
      });
    }
  }

  // ── 几何 → 虚拟几何与剔除 + 远景替身与实例剔除 ──
  const nativeGeometry = options.id === "hello-cube" || options.id === "hello-hdr-gltf";
  panel.bind(geometry, {
    label: "LOD SSE 阈值（px）",
    read: () => renderer()?.packed_visibility_sse_threshold ?? 4,
    write: (value) =>
      edit("sse", value, () => {
        renderer()!.packed_visibility_sse_threshold = value;
      }),
    options: { min: 0.1, max: 64, step: 0.1 }
  });
  panel.bind(geometry, {
    label: "HZB 上帧遮挡剔除",
    read: () => renderer()?.packed_visibility_hzb_enabled ?? false,
    write: (value) =>
      edit("hzb", value, () => {
        renderer()!.packed_visibility_hzb_enabled = value;
      }),
    disabled: () => nativeGeometry
  });
  panel.bind(geometry, {
    label: "当帧 HZB 二次复检",
    read: () => renderer()?.packed_visibility_current_hzb_late_recheck_enabled ?? false,
    write: (value) => {
      const r = renderer();
      if (r) r.packed_visibility_current_hzb_late_recheck_enabled = value;
    },
    disabled: () => nativeGeometry
  });
  panel.bind(geometry, {
    label: "运动态 LOD 放宽倍率",
    read: () => renderer()?.packed_visibility_motion_sse_scale ?? 2,
    write: (value) => {
      const r = renderer();
      if (r) r.packed_visibility_motion_sse_scale = value;
    },
    options: { min: 1.0, max: 6.0, step: 0.25 }
  });
  if (nativeGeometry) panel.note(geometry, "当前最小基线示例锁定关闭 HZB 遮挡剔除。");

  if (options.scene()) {
    const impostorSub = panel.folder("远景替身与实例剔除", false, geometry);
    panel.bind(impostorSub, {
      label: "八面体替身切换像素",
      read: () => options.scene()?.impostorSwitchPixels ?? 0,
      write: (v) => {
        const s = options.scene();
        if (s) s.impostorSwitchPixels = v;
      },
      options: { min: 0, max: 480, step: 4 }
    });
    panel.bind(impostorSub, {
      label: "替身切换迟滞系数",
      read: () => options.scene()?.impostorHysteresis ?? 0.15,
      write: (v) => {
        const s = options.scene();
        if (s) s.impostorHysteresis = v;
      },
      options: { min: 0, max: 0.5, step: 0.02 }
    });
    panel.bind(impostorSub, {
      label: "最小实例剔除像素",
      read: () => options.scene()?.minInstancePixels ?? 0,
      write: (v) => {
        const s = options.scene();
        if (s) s.minInstancePixels = v;
      },
      options: { min: 0, max: 32, step: 0.5 }
    });
  }

  mountDiagnostics(options, diagnostic);

  const directionalLights =
    options
      .scene()
      ?.lights.elements.filter(
        (light) => (light as typeof light & { isDirectionalLight?: boolean }).isDirectionalLight
      ) ?? [];
  if (directionalLights.length) {
    const lightFolder = panel.group("光照", "普通方向光");
    directionalLights.forEach((light, index) => {
      const folder = panel.folder(light.name || `方向光 ${index + 1}`, false, lightFolder);
      panel.bind(folder, {
        label: "强度",
        read: () => light.intensity,
        write: (value) => {
          light.intensity = value;
        },
        options: { min: 0, max: 20, step: 0.1 }
      });
      panel.bind(folder, {
        label: "光源颜色",
        read: () => rgbToHex(light.color.r, light.color.g, light.color.b),
        write: (hex) => {
          const [r, g, b] = hexToRgb(hex);
          light.color.r = r;
          light.color.g = g;
          light.color.b = b;
        },
        options: { view: "color" }
      });
    });
  }

  if (options.physicalSky && !options.weather) mountSky(options);
  else if (!options.weather) {
    panel.note(
      panel.directory("环境"),
      options.id === "hello-hdr-gltf"
        ? "Authored HDR 环境；背景参数不改变 IBL 辐射。"
        : "使用场景既有光照；本示例未接入动态天空与天气系统。"
    );
  }

  // ── 全量预设导出（左下角常驻导出栏 + 诊断折叠栏共用同一真源） ──
  const createPresetExport = () => {
    const now = new Date();
    const payload = buildScenePresetExport({
      example: options.id,
      title: document.title || options.id,
      url: `${location.pathname}${location.search}`,
      now,
      camera,
      controls: options.controls(),
      renderer: renderer(),
      scene: options.scene(),
      toneMapping: hasFullPostProcess ? options.scene()?.postProcess.colorGrading.toneMapping : tone,
      presentationExposureEv: hasFullPostProcess
        ? options.scene()?.postProcess.colorGrading.exposureOffsetEv
        : presentationEv,
      weatherOverrides: weatherCtrl?.snapshotOverrides(),
      uiControls: ui?.snapshot(),
      panelSnapshot: panel.snapshotSettings()
    });
    return { filename: formatPresetFilename(options.id, now), payload };
  };
  panel.setPresetExporter(createPresetExport);

  // ── 诊断 → 帧控与生命周期 ──
  panel.action(resources, "导出参数 JSON", () => {
    const { filename, payload } = createPresetExport();
    downloadJson(payload, filename);
  });
  panel.action(resources, "导出诊断 JSON", () =>
    downloadJson(
      options.report?.() ?? {
        frame: renderer()?.frame_count,
        resolution: renderer()?.resolutionEvidence(),
        memory: renderer()?.memoryEvidence()
      },
      `${options.id}-diagnostics.json`
    )
  );
  panel.action(resources, "重新加载示例", () => location.reload());
  panel.action(resources, "释放场景资源", async () => {
    await options.release();
    panel.dispose();
    const terminal = document.createElement("aside");
    terminal.className = "example-release-status";
    const text = document.createElement("p");
    text.textContent = "场景资源已释放";
    const reload = document.createElement("button");
    reload.textContent = "重新加载示例";
    reload.onclick = () => location.reload();
    terminal.append(text, reload);
    document.body.append(terminal);
  });
  panel.note(resources, "显存与帧率曲线位于「性能」页；Pass 级 GPU 时间轴请展开上方 EEngine DevTools。");

  // ── 性能遥测数据源 ──
  panel.setEngineTelemetry(() => {
    const r = renderer();
    if (!r) return null;
    const res = r.resolutionEvidence();
    const mem = r.memoryEvidence();
    const owners = mem.owners;
    const vtBytes = owners.virtualTextures?.allocatedBytes ?? 0;
    const matBytes = owners.materials?.allocatedBytes ?? 0;
    const geoBytes = (owners.geometryProducts?.allocatedBytes ?? 0) + (owners.assets?.allocatedBytes ?? 0);
    const sceneBytes =
      (owners.scene?.allocatedBytes ?? 0) +
      (owners.appearance?.allocatedBytes ?? 0) +
      (owners.staticAppearance?.allocatedBytes ?? 0);
    const workBytes =
      (owners.nativeSurfaceScratch?.allocatedBytes ?? 0) +
      (owners.localLightWork?.allocatedBytes ?? 0) +
      (owners.finalPixelLighting?.allocatedBytes ?? 0) +
      (owners.imageEncoding?.allocatedBytes ?? 0);
    const transientBytes = mem.transientPoolBytes ?? 0;
    return {
      outputWidth: res.output[0] ?? canvas.width,
      outputHeight: res.output[1] ?? canvas.height,
      internalWidth: res.internal[0] ?? canvas.width,
      internalHeight: res.internal[1] ?? canvas.height,
      renderScale: res.renderScale ?? r.internal_resolution_scale,
      pixelRatio: r.pixel_ratio,
      status: r.deviceLost ? "设备丢失" : frameControl.paused ? "渲染暂停" : "运行",
      memory: {
        totalBytes: mem.allocatedBytes,
        residentBytes: mem.residentLogicalBytes,
        transientBytes,
        reclaimableBytes: mem.reclaimableBytes,
        segments: [
          { label: "虚拟纹理 (VT)", bytes: vtBytes, color: "#7ee2c4" },
          { label: "材质与常驻纹理", bytes: matBytes, color: "#60a5fa" },
          { label: "几何与资产缓冲", bytes: geoBytes, color: "#a78bfa" },
          { label: "场景与外观缓存", bytes: sceneBytes, color: "#f5b971" },
          { label: "表面与光影工作区", bytes: workBytes, color: "#f472b6" },
          { label: "帧瞬态池", bytes: transientBytes, color: "#94a3b8" }
        ]
      }
    };
  });
  panel.metric("输出", () => `${canvas.width} × ${canvas.height}`);
  panel.metric("状态", () =>
    renderer()?.deviceLost ? "设备丢失" : frameControl.paused ? "渲染暂停" : "运行"
  );

  const focus: PanelDirectory =
    options.defaultDirectory ??
    (options.weather
      ? "环境"
      : options.modules.includes("ao") || options.modules.includes("gi")
        ? "光照"
        : options.physicalSky
          ? "环境"
          : "场景");
  panel.directory(focus).expanded = true;
  if (focus === "场景") panel.open(panel.group("场景", "示例操作"));
  if (options.modules.length && focus === "光照") {
    panel.open(
      panel.group(
        "光照",
        options.modules.includes("gi")
          ? "GI"
          : options.modules.includes("ao")
            ? "32-bit VBAO"
            : options.modules.includes("sssr")
              ? "SSSR"
              : "VSM"
      )
    );
  }
  panel.captureBaseline();
  panel.invalidate();
}

function mountDiagnostics(
  options: LibraryPanelOptions,
  folder: ReturnType<ExampleDebugPanel["folder"]>
) {
  const { panel, renderer, ui } = options;
  const includeVt = options.id.startsWith("virtual-texture");
  const eligible = RENDER_DEBUG_VIEW_OPTIONS.filter(
    (view) =>
      view.status === "supported" &&
      (!view.view.startsWith("vt-") || includeVt) &&
      (!options.nativeBaseline ||
        (!view.view.startsWith("ao-") &&
          !view.view.startsWith("ambient-occlusion") &&
          !view.view.startsWith("screen-space-reflection-") &&
          !view.view.startsWith("gi-")))
  );

  const GROUP_ORDER = [
    "最终画面",
    "几何与材质",
    "光照与时域",
    "32-bit VBAO",
    "SSSR 反射",
    "GI 全局光照",
    "虚拟纹理 (VT)"
  ];

  const viewEntries: PanelOptionEntry[] = [
    { value: "none", label: "最终着色", group: "最终画面" },
    ...eligible
      .map((view) => ({
        value: view.view,
        label: view.label,
        group: debugViewCategory(view.view)
      }))
      .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group))
  ];

  const resetOverlays = () => {
    const r = renderer()!;
    if (r.vsmSettings.debugView !== "none") r.setVsmSettings({ debugView: "none" });
    const env = options.scene()?.physical_environment;
    if (env && env.lightingDiagnostic !== "all") {
      env.setLightingDiagnostic("all", env.aerialPerspectiveEnabled);
    }
    const cs = options.scene()?.contactShadows;
    if (cs && cs.debugMode !== 0) {
      cs.debugMode = 0;
    }
  };

  const environment = () => options.scene()?.physical_environment;
  const lightingKey = ui?.has("lighting-contribution") ? "lighting-contribution" : "lighting";
  if (!ui?.has(lightingKey)) {
    panel.bind(folder, {
      label: "光照分量",
      read: () => environment()?.lightingDiagnostic ?? "all",
      write: (value) => {
        resetOverlays();
        renderer()!.render_debug_view = "none";
        environment()?.setLightingDiagnostic(
          value as keyof typeof PHYSICAL_LIGHTING_DIAGNOSTICS,
          environment()!.aerialPerspectiveEnabled
        );
      },
      options: {
        options: (Object.keys(PHYSICAL_LIGHTING_DIAGNOSTICS) as (keyof typeof PHYSICAL_LIGHTING_DIAGNOSTICS)[]).map(
          (key) => ({ value: key, label: LIGHTING_DIAGNOSTIC_LABELS[key] })
        )
      }
    });
  }

  const debugBinding = panel.bind(folder, {
    label: "Renderer 画面",
    read: () => renderer()?.render_debug_view ?? "none",
    write: (value) => {
      const r = renderer()!;
      if (
        (value.startsWith("ao-") || value === "ambient-occlusion-temporal") &&
        (!r.ambientOcclusionSettings.enabled || r.ambientOcclusionSettings.strength === 0)
      )
        throw new Error("该 AO 中间视图需要开启 32-bit VBAO 且强度大于 0");
      if (value === "ambient-occlusion-temporal" && !r.fsr3_enabled)
        throw new Error("该视图需要开启 Native TSR v2 时域重建；独立 AO 历史请选择 AO Temporal");
      if (
        value.startsWith("screen-space-reflection-") &&
        (!r.screenSpaceReflectionsSettings.enabled || r.screenSpaceReflectionsSettings.strength === 0)
      )
        throw new Error("该视图需要开启 SSSR 且强度大于 0");
      if (value.startsWith("gi-") && !r.globalIlluminationSettings.enabled)
        throw new Error("该 GI 视图需要先在「光照 → GI」中启用 GI");
      resetOverlays();
      if (ui?.has("vt-view")) ui.edit("vt-view", value);
      const key = ui?.has("view") ? "view" : "debug-view";
      if (ui?.has(key)) ui.edit(key, value);
      renderer()!.render_debug_view = value as RenderDebugViewName;
    },
    options: { options: viewEntries }
  });

  // Live-sync option disabled state against active effect switches (only when folder is open)
  panel.onRefresh(
    () => {
      const r = renderer();
      if (!r || !debugBinding.setChoiceDisabled) return;
      const aoOn = r.ambientOcclusionSettings.enabled && r.ambientOcclusionSettings.strength > 0;
      const sssrOn =
        r.screenSpaceReflectionsSettings.enabled && r.screenSpaceReflectionsSettings.strength > 0;
      const giOn = r.globalIlluminationSettings.enabled;
      for (const entry of viewEntries) {
        const v = String(entry.value);
        if (v === "ambient-occlusion-temporal") {
          debugBinding.setChoiceDisabled(v, !aoOn || !r.fsr3_enabled);
        } else if (v.startsWith("ao-") || v === "ambient-occlusion") {
          debugBinding.setChoiceDisabled(v, !aoOn);
        } else if (v.startsWith("screen-space-reflection-")) {
          debugBinding.setChoiceDisabled(v, !sssrOn);
        } else if (v.startsWith("gi-")) {
          debugBinding.setChoiceDisabled(v, !giOn);
        }
      }
    },
    { folder }
  );

  if (!options.nativeBaseline || options.modules.includes("vsm")) {
    panel.bind(folder, {
      label: "VSM 阴影视图",
      read: () => renderer()?.vsmSettings.debugView ?? "none",
      write: (value) => {
        resetOverlays();
        renderer()!.render_debug_view = "none";
        if (ui?.has("vsm-debug-view")) ui.edit("vsm-debug-view", value);
        renderer()!.setVsmSettings({
          debugView: value as "none" | "visibility" | "clip-level" | "page-state"
        });
      },
      disabled: () => {
        const r = renderer();
        return !r || !r.shadowVisibilityEnabled || r.vsmCapabilities === null;
      },
      options: {
        options: { 关闭: "none", 阴影可见性: "visibility", "Clip 层级": "clip-level", 页状态: "page-state" }
      }
    });
  }

  if (!options.nativeBaseline || options.modules.includes("sssr")) {
    panel.bind(folder, {
      label: "SSSR 反射 Lobe",
      read: () => String(renderer()?.screenSpaceReflectionDebugLobe ?? 0),
      write: (value) => {
        renderer()!.screenSpaceReflectionDebugLobe = Number(value) as 0 | 1;
      },
      disabled: () => !renderer()?.screenSpaceReflectionsSettings.enabled,
      options: { options: { "Base specular": "0", Clearcoat: "1" } }
    });
  }

  if (!options.nativeBaseline && options.scene()) {
    panel.bind(folder, {
      label: "接触阴影调试 (BendSSS)",
      read: () => String(options.scene()?.contactShadows.debugMode ?? 0),
      write: (value) => {
        const cs = options.scene()?.contactShadows;
        if (cs) cs.debugMode = Number(value) as 0 | 1 | 2 | 3;
      },
      disabled: () => options.scene()?.contactShadows.enabled === false,
      options: {
        options: {
          关闭: "0",
          "边缘遮罩 (Edge Mask)": "1",
          "线程索引 (Thread Index)": "2",
          "Wave 索引 (Wave Index)": "3"
        }
      }
    });
  }

  panel.action(folder, "恢复最终着色", () => {
    resetOverlays();
    if (ui?.has("view")) ui.edit("view", options.id === "xegtao-living-room" ? "material" : "none");
    if (ui?.has("debug-view")) ui.edit("debug-view", "none");
    if (ui?.has("vt-view")) ui.edit("vt-view", "none");
    renderer()!.render_debug_view = "none";
  });
}

function mountSky(options: LibraryPanelOptions) {
  const { panel, renderer } = options;
  const env = () => options.scene()!.physical_environment;
  const sky = options.dynamicSun ?? new PhysicalSkyControls(env, () => renderer()!);
  const folder = panel.group("环境", "太阳与天空", true);
  const azimuth = () => options.sky?.azimuth() ?? sky.azimuth;
  const elevation = () => options.sky?.elevation() ?? sky.elevation;
  const initial = {
    azimuth: azimuth(),
    elevation: elevation(),
    irradiance: [...env().sunIrradiance] as [number, number, number],
    scale: env().skyLuminanceScale,
    iblScale: env().skyIblScale,
    aerial: env().aerialPerspectiveEnabled
  };

  const direction = (key: "sun-azimuth" | "sun-elevation", value: number) => {
    if (options.ui?.has(key)) options.ui.edit(key, value);
    else if (options.sky)
      options.sky.direction(
        key === "sun-azimuth" ? value : azimuth(),
        key === "sun-elevation" ? value : elevation()
      );
    else {
      sky.setDirection(
        key === "sun-azimuth" ? value : sky.azimuth,
        key === "sun-elevation" ? value : sky.elevation
      );
      options.applySunDirection?.(env().sunDirectionWorld);
    }
  };
  const disabledDirection = () => sky.dynamic || options.ui?.flag("sun-calendar") === true;
  panel.bind(folder, {
    label: "太阳方位（°）",
    read: () => (options.ui?.has("sun-azimuth") ? options.ui.number("sun-azimuth") : azimuth()),
    write: (value) => direction("sun-azimuth", value),
    disabled: disabledDirection,
    options: { min: 0, max: 360, step: 1 }
  });
  panel.bind(folder, {
    label: "太阳高度（°）",
    read: () => (options.ui?.has("sun-elevation") ? options.ui.number("sun-elevation") : elevation()),
    write: (value) => direction("sun-elevation", value),
    disabled: disabledDirection,
    options: { min: -90, max: 90, step: 1 }
  });
  panel.bind(folder, {
    label: "太阳辐照倍率",
    read: () => (options.ui?.has("sun") ? options.ui.number("sun") : sky.sunScale),
    write: (value) => {
      if (options.ui?.has("sun")) options.ui.edit("sun", value);
      else sky.setSunScale(value);
    },
    options: { min: 0, max: 5, step: 0.05 }
  });
  panel.bind(folder, {
    label: "启用物理太阳",
    read: () => env().solarEnabled,
    write: (value) => env().setSolarEnabled(value)
  });
  panel.bind(folder, {
    label: "天空亮度",
    read: () => env().skyLuminanceScale,
    write: (value) => {
      if (options.ui?.has("sky")) options.ui.edit("sky", value);
      else env().setSkyLuminanceScale(value);
    },
    options: { min: 0, max: 5, step: 0.05 }
  });
  panel.bind(folder, {
    label: "天空 IBL 强度",
    read: () => env().skyIblScale,
    write: (value) => {
      env().setSkyIblScale(value);
      renderer()?.invalidateTemporalHistory();
    },
    options: { min: 0, max: 4, step: 0.05 }
  });
  panel.bind(folder, {
    label: "空气透视",
    read: () => env().aerialPerspectiveEnabled,
    write: (value) => {
      if (options.ui?.has("aerial-perspective")) options.ui.edit("aerial-perspective", value);
      else env().setLightingDiagnostic(env().lightingDiagnostic, value);
    }
  });
  if (options.dynamicSun) {
    panel.bind(folder, {
      label: "太阳自动运动",
      read: () => sky.dynamic,
      write: (value) => sky.setDynamic(value)
    });
  }
  const skyAdv = panel.folder("晴空动态 IBL 探针", false, folder);
  panel.bind(skyAdv, {
    label: "动态晴空 IBL",
    read: () => renderer()!.physical_clear_sky_ibl_updates_enabled,
    write: (value) => {
      if (options.ui?.has("ibl-updates")) options.ui.edit("ibl-updates", value);
      else renderer()!.physical_clear_sky_ibl_updates_enabled = value;
    }
  });
  for (const [index, label] of [
    [0, "水平探针步距（m）"],
    [1, "垂直探针步距（m）"]
  ] as const) {
    panel.bind(skyAdv, {
      label,
      read: () => renderer()!.physical_clear_sky_probe_spacing_meters[index],
      write: (value) => {
        const key = index === 0 ? "ibl-horizontal-step" : "ibl-vertical-step";
        if (options.ui?.has(key)) options.ui.edit(key, value);
        else {
          const spacing = [...renderer()!.physical_clear_sky_probe_spacing_meters];
          spacing[index] = value;
          renderer()!.setPhysicalClearSkyProbeSpacingMeters(spacing[0]!, spacing[1]!);
        }
      },
      options: { min: index === 0 ? 100 : 5, max: index === 0 ? 2000 : 200, step: index === 0 ? 50 : 5 }
    });
  }
  panel.action(folder, "恢复本示例天空预设", () => {
    direction("sun-azimuth", initial.azimuth);
    direction("sun-elevation", initial.elevation);
    env().setSun(env().sunDirectionWorld, initial.irradiance);
    if (options.ui?.has("sky")) options.ui.edit("sky", initial.scale);
    else env().setSkyLuminanceScale(initial.scale);
    env().setSkyIblScale(initial.iblScale);
    if (options.ui?.has("aerial-perspective")) options.ui.edit("aerial-perspective", initial.aerial);
    else env().setLightingDiagnostic("all", initial.aerial);
  });
  panel.onDispose(() => sky.dispose());
}
