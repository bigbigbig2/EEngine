import type {
  Renderer,
  Scene,
  PerspectiveCamera,
  OrbitControls,
  FirstPersonControls,
  RenderDebugViewName
} from "../../engine/src/index.ts";
import { RENDER_DEBUG_VIEW_OPTIONS } from "../../engine/src/debug/RenderDebugView.ts";
import type { ExampleDebugPanel } from "./debug-panel.ts";
import type { ExampleControls } from "./example-controls.ts";
import { mountEffectModules, type EffectModule } from "./panel-modules.ts";
import {
  mountPostProcessControls,
  type PostProcessPanelController
} from "./post-process-controls.ts";
import {
  mountWeatherControls,
  type WeatherPanelController
} from "./weather-controls.ts";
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
  /** Mount the full-stack L0–L3 Post-Processing module under "后处理"
   * and suppress duplicate legacy Bloom / ToneMap controls in "后处理 -> 输出设置". */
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
  mountEffectModules(panel, renderer, options.modules, ui, { hideModuleReset: singlePreset });
  const hasFullPostProcess = Boolean(options.postProcess);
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
  if (options.weather) {
    const wCfg = typeof options.weather === "object" ? options.weather : {};
    const wCtrl = mountWeatherControls({
      panel,
      renderer,
      scene: options.scene,
      onWeatherChange: wCfg.onWeatherChange,
      hidePresetDropdown: singlePreset
    });
    wCfg.onControllerReady?.(wCtrl);
  }
  const output = panel.group("后处理", "输出设置");
  const exposure = panel.group("后处理", "曝光");
  const navigation = panel.group("相机", "导航与机位");
  const geometry = panel.group("几何", "几何设置");
  const diagnostic = panel.group("诊断", "画面诊断");
  const resources = panel.group("诊断", "运行与资源");
  const frameControl = panelFrameControl(initialRenderer);
  panel.onDispose(connectPanelFrameControl(initialRenderer));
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
  if (options.id === "xegtao-living-room" && ui) {
    let materialMode = ui.value("view") === "material" ? "material" : "clay";
    panel.bind(panel.group("场景", "材质模式"), {
      label: "材质",
      read: () => materialMode,
      write: (value) => {
        materialMode = value;
        ui.edit("view", value);
      },
      options: { options: { 白模: "clay", 原材质: "material" } }
    });
  }
  panel.action(output, "浏览器全屏", async () => {
    await document.documentElement.requestFullscreen();
  });
  panel.action(output, "保存当前画面 PNG", () =>
    photograph(canvas, `${options.id}-${renderer()?.frame_count}.png`)
  );
  const size = panel.note(output, "");
  panel.onRefresh(
    () => {
      const e = renderer()?.resolutionEvidence();
      size.textContent = e
        ? `输出 ${e.output.join(" × ")}；内部 ${e.internal.join(" × ")}；像素比 ${renderer()?.pixel_ratio}`
        : "Renderer 未就绪";
    },
    { folder: output }
  );
  panel.bind(output, {
    label: "内部渲染比例",
    read: () => renderer()?.internal_resolution_scale ?? 1,
    write: (value) => edit("render-scale", value, () => renderer()?.setResolutionScale(value)),
    disabled: () => options.nativeBaseline || !renderer()?.fsr3_enabled,
    options: { min: 0.5, max: 1, step: 0.05 }
  });
  panel.bind(output, {
    label: "FSR3 颜色重建",
    read: () => renderer()?.fsr3_enabled ?? false,
    write: (value) => {
      if (!value) edit("render-scale", 1, () => renderer()?.setResolutionScale(1));
      edit(ui?.has("fsr3") ? "fsr3" : "temporal", value, () => {
        renderer()!.fsr3_enabled = value;
      });
    },
    disabled: () => options.nativeBaseline ?? false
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
  const outputPreset = {
    scale: initialRenderer.internal_resolution_scale,
    fsr: initialRenderer.fsr3_enabled,
    jitter: initialRenderer.temporal_jitter_enabled,
    bloom: initialRenderer.bloom_enabled,
    exposure: initialRenderer.fixedExposure
  };
  // Existing scene actions use these ports too. Single edits do not execute
  // scene-wide applySettings callbacks or reset unrelated effect histories.
  for (const key of ["exposure", "fixed-exposure"])
    if (ui?.has(key))
      ui.connect(key, {
        read: () => renderer()?.fixedExposure ?? outputPreset.exposure,
        write: (value) => renderer()?.setFixedExposure(Number(value))
      });
  panel.bind(exposure, {
    label: "固定曝光倍率",
    read: () => renderer()?.fixedExposure ?? 1,
    write: (value) =>
      edit(ui?.has("exposure") ? "exposure" : "fixed-exposure", value, () =>
        renderer()?.setFixedExposure(value)
      ),
    disabled: () => ui?.value("exposure-mode") === "auto",
    options: { min: 0.000001 }
  });
  const exposureReport = panel.note(exposure, "GPU 曝光尚未读取");
  panel.action(exposure, "读取 GPU 曝光", async () => {
    const owner = renderer();
    const scene = options.scene();
    if (!owner) return;
    const report = await owner.readExposureDiagnostics();
    if (!panel.disposed && renderer() === owner && options.scene() === scene)
      exposureReport.textContent = JSON.stringify(report, null, 2);
  });
  let presentationEv = ui?.has("display-exposure") ? ui.number("display-exposure") : 0;
  const startupEv = presentationEv;
  panel.bind(exposure, {
    label: "显示曝光补偿（EV）",
    read: () => (ui?.has("display-exposure") ? ui.number("display-exposure") : presentationEv),
    write: (value) => {
      edit("display-exposure", value, () => renderer()?.setPresentationExposure(2 ** value));
      presentationEv = value;
    },
    options: { min: -8, max: 8, step: 0.25 }
  });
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
        options: { "EEngine / GT7": "engine", Neutral: "neutral", "ACES Fitted (three.js)": "aces", Reinhard: "reinhard" }
      }
    });
  }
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
    edit(ui?.has("exposure") ? "exposure" : "fixed-exposure", outputPreset.exposure, () =>
      renderer()?.setFixedExposure(outputPreset.exposure)
    );
    edit("display-exposure", startupEv, () => renderer()?.setPresentationExposure(2 ** startupEv));
    presentationEv = startupEv;
    if (!hasFullPostProcess) {
      edit("tone-mapping", startupTone, () =>
        renderer()?.setToneMapping(startupTone as "engine" | "neutral" | "aces" | "reinhard")
      );
      tone = startupTone;
    }
  });
  if (options.nativeBaseline) panel.note(output, "保留本示例原生输出基线：FSR3、抖动与 Bloom 锁定关闭。");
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
    options: { min: 10, max: 120, step: 1 }
  });
  const controls = options.controls();
  if (controls && "target" in controls) {
    for (const [key, label] of [
      ["enableDamping", "环绕阻尼"],
      ["dampingFactor", "阻尼系数"],
      ["rotateSpeed", "旋转速度"]
    ] as const)
      panel.bind(navigation, {
        label,
        read: () => controls[key],
        write: (value) => {
          (controls as unknown as Record<string, unknown>)[key] = value;
        },
        options:
          key === "dampingFactor"
            ? { min: 0.01, max: 1 }
            : key === "rotateSpeed"
              ? { min: 0.01, max: 10 }
              : {}
      });
  } else if (controls) {
    for (const [key, label] of [
      ["movementSpeed", "移动速度（世界单位/s）"],
      ["lookSpeed", "观察灵敏度"],
      ["dampingFactor", "阻尼系数"],
      ["autoForward", "自动前进"]
    ] as const)
      panel.bind(navigation, {
        label,
        read: () => controls[key],
        write: (value) => {
          (controls as unknown as Record<string, unknown>)[key] = value;
        },
        options: key === "dampingFactor" ? { min: 0.01, max: 1 } : key === "autoForward" ? {} : { min: 0.001 }
      });
  }
  const nativeGeometry = options.id === "hello-cube" || options.id === "hello-hdr-gltf";
  panel.bind(geometry, {
    label: "LOD SSE（px）",
    read: () => renderer()?.packed_visibility_sse_threshold ?? 4,
    write: (value) =>
      edit("sse", value, () => {
        renderer()!.packed_visibility_sse_threshold = value;
      }),
    options: { min: 0.1, max: 64, step: 0.1 }
  });
  panel.bind(geometry, {
    label: "HZB 遮挡剔除",
    read: () => renderer()?.packed_visibility_hzb_enabled ?? false,
    write: (value) =>
      edit("hzb", value, () => {
        renderer()!.packed_visibility_hzb_enabled = value;
      }),
    disabled: () => nativeGeometry
  });
  if (nativeGeometry) panel.note(geometry, "HZB 保留原示例的关闭条件。");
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
        options: { min: 0 }
      });
      for (const channel of ["r", "g", "b"] as const)
        panel.bind(folder, {
          label: `颜色 ${channel.toUpperCase()}`,
          read: () => light.color[channel],
          write: (value) => {
            light.color[channel] = value;
          },
          options: { min: 0 }
        });
    });
  }
  if (options.physicalSky && !options.weather) mountSky(options);
  else if (!options.weather)
    panel.note(
      panel.directory("环境"),
      options.id === "hello-hdr-gltf"
        ? "Authored HDR 环境；背景参数不改变 IBL 辐射。"
        : "使用场景既有光照；本示例未接入物理天空调参。"
    );
  panel.action(resources, "导出参数 JSON", () =>
    downloadJson(
      {
        example: options.id,
        controls: ui?.snapshot(),
        vsm: renderer()?.vsmSettings,
        ao: renderer()?.ambientOcclusionSettings,
        sssr: renderer()?.screenSpaceReflectionsSettings,
        gi: renderer()?.globalIlluminationSettings
      },
      `${options.id}-settings.json`
    )
  );
  panel.action(resources, "导出诊断 JSON", () =>
    downloadJson(
      options.report?.() ?? { frame: renderer()?.frame_count, resolution: renderer()?.resolutionEvidence() },
      `${options.id}-diagnostics.json`
    )
  );
  const resourceReport = panel.note(resources, "资源详情尚未读取");
  panel.action(resources, "读取资源与容量", () => {
    const r = renderer()!;
    const scene = options.scene();
    resourceReport.textContent = JSON.stringify(
      {
        memory: r.memoryEvidence(),
        geometry: scene ? r.geometryStreamingEvidence(scene) : null,
        textures: r.graphics.texture_residency_if_created?.evidence(),
        gi: r.globalIlluminationEvidence(scene)
      },
      null,
      2
    );
  });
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
  panel.note(resources, "详细 GPU 采集使用本示例既有采集入口或 EEngine DevTools；缺失时间戳不视为 0 ms。");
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
  const focus = options.modules.includes("ao")
    ? "光照"
    : options.modules.includes("gi")
      ? "光照"
      : options.physicalSky
        ? "环境"
        : "场景";
  panel.directory(focus).expanded = true;
  if (focus === "场景") panel.open(panel.group("场景", "示例操作"));
  if (options.modules.length)
    panel.open(
      panel.group(
        "光照",
        options.modules.includes("gi")
          ? "GI"
          : options.modules.includes("ao")
            ? "XeGTAO"
            : options.modules.includes("sssr")
              ? "SSSR"
              : "VSM"
      )
    );
  panel.invalidate();
}

function mountDiagnostics(options: LibraryPanelOptions, folder: ReturnType<ExampleDebugPanel["folder"]>) {
  const { panel, renderer, ui } = options;
  const eligible = RENDER_DEBUG_VIEW_OPTIONS.filter(
    (view) =>
      view.status === "supported" &&
      ((!view.view.startsWith("ao-") && !view.view.startsWith("ambient-occlusion")) ||
        options.modules.includes("ao")) &&
      (!view.view.startsWith("screen-space-reflection-") || options.modules.includes("sssr")) &&
      (!view.view.startsWith("vt-") || options.id.startsWith("virtual-texture")) &&
      (!view.view.startsWith("gi-") || options.modules.includes("gi"))
  );
  const final = () => {
    const r = renderer()!;
    if (r.vsmSettings.debugView !== "none") r.setVsmSettings({ debugView: "none" });
    const env = options.scene()?.physical_environment;
    if (env && env.lightingDiagnostic !== "all")
      env.setLightingDiagnostic("all", env.aerialPerspectiveEnabled);
  };
  const environment = () => options.scene()?.physical_environment;
  const lightingKey = ui?.has("lighting-contribution") ? "lighting-contribution" : "lighting";
  if (!ui?.has(lightingKey))
    panel.bind(folder, {
      label: "光照分量",
      read: () => environment()?.lightingDiagnostic ?? "all",
      write: (value) => {
        final();
        renderer()!.render_debug_view = "none";
        environment()?.setLightingDiagnostic(
          value as keyof typeof PHYSICAL_LIGHTING_DIAGNOSTICS,
          environment()!.aerialPerspectiveEnabled
        );
      },
      options: {
        options: Object.fromEntries(Object.keys(PHYSICAL_LIGHTING_DIAGNOSTICS).map((key) => [key, key]))
      }
    });
  panel.bind(folder, {
    label: "Renderer 画面",
    read: () => renderer()?.render_debug_view ?? "none",
    write: (value) => {
      const r = renderer()!;
      if (
        (value.startsWith("ao-") || value === "ambient-occlusion-temporal") &&
        (!r.ambientOcclusionSettings.enabled || r.ambientOcclusionSettings.strength === 0)
      )
        throw new Error("该 AO 中间视图需要启用 XeGTAO 且强度大于 0");
      if (value === "ambient-occlusion-temporal" && !r.fsr3_enabled)
        throw new Error("该视图需要启用 FSR3 颜色重建；独立 AO 历史请选择 AO Temporal");
      if (
        value.startsWith("screen-space-reflection-") &&
        (!r.screenSpaceReflectionsSettings.enabled || r.screenSpaceReflectionsSettings.strength === 0)
      )
        throw new Error("该视图需要启用 SSSR 且强度大于 0");
      final();
      if (ui?.has("vt-view")) ui.edit("vt-view", value);
      const key = ui?.has("view") ? "view" : "debug-view";
      if (ui?.has(key)) ui.edit(key, value);
      renderer()!.render_debug_view = value as RenderDebugViewName;
    },
    options: {
      options: Object.fromEntries([["最终着色", "none"], ...eligible.map((view) => [view.label, view.view])])
    }
  });
  if (options.modules.includes("vsm"))
    panel.bind(folder, {
      label: "VSM 视图",
      read: () => renderer()?.vsmSettings.debugView ?? "none",
      write: (value) => {
        final();
        renderer()!.render_debug_view = "none";
        if (ui?.has("vsm-debug-view")) ui.edit("vsm-debug-view", value);
        renderer()!.setVsmSettings({
          debugView: value as "none" | "visibility" | "clip-level" | "page-state"
        });
      },
      options: {
        options: { 关闭: "none", 阴影可见性: "visibility", "Clip 层级": "clip-level", 页状态: "page-state" }
      }
    });
  if (options.modules.includes("sssr"))
    panel.bind(folder, {
      label: "反射 Lobe",
      read: () => String(renderer()?.screenSpaceReflectionDebugLobe ?? 0),
      write: (value) => {
        renderer()!.screenSpaceReflectionDebugLobe = Number(value) as 0 | 1;
      },
      options: { options: { "Base specular": "0", Clearcoat: "1" } }
    });
  panel.action(folder, "恢复最终着色", () => {
    final();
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
  const folder = panel.group("环境", "太阳与天空");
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
  // A scene-local setter updates its canonical preset state as well as the owner.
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
    options: { min: 0, max: 360 }
  });
  panel.bind(folder, {
    label: "太阳高度（°）",
    read: () => (options.ui?.has("sun-elevation") ? options.ui.number("sun-elevation") : elevation()),
    write: (value) => direction("sun-elevation", value),
    disabled: disabledDirection,
    options: { min: -90, max: 90 }
  });
  panel.bind(folder, {
    label: "太阳辐照倍率",
    read: () => (options.ui?.has("sun") ? options.ui.number("sun") : sky.sunScale),
    write: (value) => {
      if (options.ui?.has("sun")) options.ui.edit("sun", value);
      else sky.setSunScale(value);
    },
    options: { min: 0 }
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
    options: { min: 0 }
  });
  // Only the baked sky IBL (diffuse + specular) used to light surfaces; the
  // visible sky, aerial perspective and GI sky misses keep 天空亮度 alone.
  panel.bind(folder, {
    label: "天空 IBL 强度",
    read: () => env().skyIblScale,
    write: (value) => {
      env().setSkyIblScale(value);
      renderer()?.invalidateTemporalHistory();
    },
    options: { min: 0, max: 4, step: 0.05 }
  });
  panel.note(folder, "天空 IBL 强度缩放表面受到的全部天空光：烘焙天空 IBL（漫反射 + 镜面）与 GI 光线射空时取的天空，两者保持同一能量；可见天空背景不受影响。改动会触发 GI 重新照明，需几帧收敛。");
  panel.bind(folder, {
    label: "空气透视",
    read: () => env().aerialPerspectiveEnabled,
    write: (value) => {
      if (options.ui?.has("aerial-perspective")) options.ui.edit("aerial-perspective", value);
      else env().setLightingDiagnostic(env().lightingDiagnostic, value);
    }
  });
  if (options.dynamicSun)
    panel.bind(folder, {
      label: "太阳自动运动",
      read: () => sky.dynamic,
      write: (value) => sky.setDynamic(value)
    });
  panel.bind(folder, {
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
  ] as const)
    panel.bind(folder, {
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
      options: { min: index === 0 ? 100 : 5, max: index === 0 ? 2000 : 200 }
    });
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
