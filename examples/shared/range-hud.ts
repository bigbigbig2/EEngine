import "./range-hud.css";
import type { Renderer, Scene, VsmSettings } from "../../engine/src/index.ts";
import { getDevToolsController, onDevToolsControllerChange } from "./devtools-bridge.ts";
import { mountDemoDevTools } from "./devtools-host.ts";

/**
 * Tight clip-extent VSM calibration settings used exclusively by small-room (~20 m) Proving-Ground ranges
 * so Cycles shadow-edge alignment stays unchanged while standard Showcases consume `VSM_DEFAULT_SETTINGS`.
 */
export const RANGE_CALIBRATION_VSM_SETTINGS: Readonly<Partial<VsmSettings>> = Object.freeze({
  filterMode: "stable-pcf",
  debugView: "none",
  clipExtentScale: 0.25,
  clipTransitionRatio: 0.11,
  filterRadiusTexels: 1.5,
  depthBiasTexels: 2.5,
  angularBiasTexels: 0.35,
  dirtyPageBudget: 256
});

export interface RangeHudViewItem {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
}

export interface RangeHudPresetItem {
  readonly id: string;
  readonly label: string;
}

export interface RangeHudToggleItem {
  readonly id: string;
  readonly label: string;
  readonly read: () => boolean;
  readonly write: (next: boolean) => void;
}

export interface RangeHudActionItem {
  readonly label: string;
  readonly run: () => void | Promise<void>;
}

export interface RangeHudCommandItem {
  readonly label: string;
  readonly command: string | (() => string);
}

export interface RangeHudOptions {
  /** Short badge such as "M5 靶场", "M4 靶场", "L3 专项". */
  readonly badge: string;
  /** Concise range title. */
  readonly title: string;
  /** Associated `validation/labs/proving-ground/<caseId>` identifier if any. */
  readonly caseId?: string;
  readonly renderer: () => Renderer | undefined;
  readonly scene?: () => Scene | undefined;
  /** Fixed exposure fallback value when toggling Auto-Exposure off. */
  readonly defaultFixedExposure?: number;
  /** Camera poses / exhibition zones. */
  readonly views?: readonly RangeHudViewItem[];
  readonly getCurrentView?: () => string;
  readonly onSelectView?: (id: string) => void;
  /** Lighting / weather / white-furnace presets. */
  readonly presets?: readonly RangeHudPresetItem[];
  readonly getCurrentPreset?: () => string;
  readonly onSelectPreset?: (id: string) => void;
  /** Optional dynamic motion toggle (`M` key). */
  readonly isDynamicsActive?: () => boolean;
  readonly onToggleDynamics?: (next: boolean) => void;
  /** Optional pause & single-frame step hooks (`P` and `.` keys). */
  readonly isPaused?: () => boolean;
  readonly onTogglePause?: (next: boolean) => void;
  readonly onStepFrame?: () => void;
  /** Which built-in Renderer/Scene subsystem hot-toggles to surface (defaults to GI/AO/SSSR/VSM + AE). */
  readonly builtins?: {
    readonly gi?: boolean;
    readonly ao?: boolean;
    readonly sssr?: boolean;
    readonly vsm?: boolean;
    readonly fog?: boolean;
    readonly clouds?: boolean;
    readonly autoExposure?: boolean;
  };
  /** Extra scene-specific toggles or actions (e.g. toggling Lamp or 64-material wall). */
  readonly extraToggles?: readonly RangeHudToggleItem[];
  readonly extraActions?: readonly RangeHudActionItem[];
  /** Extra milestone CLI commands beyond standard T1/Roofline commands. */
  readonly extraCommands?: readonly RangeHudCommandItem[];
}

export interface RangeHudHandle {
  sync(): void;
  dispose(): void;
}

const ALL_TARGET_RANGES: readonly { route: string; label: string }[] = [
  { route: "/modules/range-m0-calibration/index.html", label: "M0 · 真值标尺与动态校准靶场" },
  { route: "/modules/range-surface-vt/index.html", label: "M1 · 表面着色与虚拟纹理靶场" },
  { route: "/modules/range-direct-shadows/index.html", label: "M2 · 直接光照与阴影靶场" },
  { route: "/modules/range-gi-ao/index.html", label: "M3 · 近场 AO 与多跳漫反射 GI 靶场" },
  { route: "/modules/range-reflections/index.html", label: "M4 · 混合镜面反射与粗糙度连续性靶场" },
  { route: "/modules/range-m1-m4-showcase/index.html", label: "M1–M4 · 全材质光照与动态反射联调靶场" },
  { route: "/modules/range-weather-glass/index.html", label: "M5 · 大气、云雾、天气与折射焦散靶场" },
  { route: "/modules/range-temporal-tsr/index.html", label: "M6 · 统一时域超分、光学视差与独立透明靶场" },
  { route: "/modules/lighting-parity/index.html", label: "T1 · Lighting Parity (Cycles 观感对标厅)" },
  { route: "/modules/proving-ground/sun-shadow/index.html", label: "L3 · Proving Ground 太阳 VSM 阴影边缘" },
  { route: "/modules/proving-ground/white-furnace/index.html", label: "T3 · Proving Ground 白炉能量守恒" },
  { route: "/modules/gi-lab/index.html", label: "L0/L3 · GI Lab 种子与显存浸泡实验台" }
];

const THEME_KEY = "eengine-panel-theme";

function readInitialTheme(): "dark" | "light" {
  try {
    return localStorage.getItem(THEME_KEY) === "alabaster" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function writeUrlParam(key: string, value: string | null): void {
  const url = new URL(location.href);
  if (value === null || value === "") {
    url.searchParams.delete(key);
  } else {
    url.searchParams.set(key, value);
  }
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Mounts the interactive Proving-Ground Workbench HUD.
 * Automatically disabled under headless automation (`?ecp=1` or `?hud=0`) so diagnostic runners
 * incur zero DOM, DevTools, or timer overhead.
 */
export function mountRangeHud(options: RangeHudOptions): RangeHudHandle {
  const query = new URLSearchParams(location.search);
  if (query.get("ecp") === "1" || query.get("hud") === "0") {
    return { sync() {}, dispose() {} };
  }

  let disposeDevTools: (() => void) | null = null;
  let devToolsUnsub: (() => void) | null = null;
  const r0 = options.renderer();
  if (r0 && query.get("devtools") !== "0") {
    void mountDemoDevTools(r0).then((fn) => {
      disposeDevTools = fn;
      sync();
    });
  }

  const root = document.createElement("aside");
  root.className = "pg-hud-root";
  let theme = readInitialTheme();
  root.dataset.theme = theme;
  document.documentElement.dataset.eenginePanelTheme = theme === "light" ? "alabaster" : "obsidian";

  const toast = document.createElement("div");
  toast.className = "pg-toast";
  let toastTimer = 0;
  const showToast = (text: string) => {
    toast.textContent = text;
    toast.classList.add("is-visible");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 2000);
  };

  const flushIfPaused = () => {
    if (options.isPaused?.()) {
      options.onStepFrame?.();
    }
  };

  // --- Header ---
  const header = document.createElement("div");
  header.className = "pg-hud-header";

  const titleWrap = document.createElement("div");
  titleWrap.className = "pg-hud-title-wrap";
  const badgeEl = document.createElement("span");
  badgeEl.className = "pg-hud-badge";
  badgeEl.textContent = options.badge;
  const titleEl = document.createElement("span");
  titleEl.className = "pg-hud-title";
  titleEl.textContent = options.title;
  titleWrap.append(badgeEl, titleEl);

  const headerActions = document.createElement("div");
  headerActions.className = "pg-hud-header-actions";

  const themeBtn = document.createElement("button");
  themeBtn.type = "button";
  themeBtn.className = "pg-icon-btn";
  themeBtn.title = "切换暗色 / 亮色工作台主题";
  const updateThemeIcon = () => {
    themeBtn.textContent = theme === "dark" ? "☀" : "☾";
  };
  updateThemeIcon();
  themeBtn.addEventListener("click", () => {
    theme = theme === "dark" ? "light" : "dark";
    root.dataset.theme = theme;
    const mapped = theme === "light" ? "alabaster" : "obsidian";
    document.documentElement.dataset.eenginePanelTheme = mapped;
    try {
      localStorage.setItem(THEME_KEY, mapped);
    } catch {
      // Ignore storage quota / privacy mode errors.
    }
    window.dispatchEvent(new CustomEvent("eengine-panel-theme-change"));
    updateThemeIcon();
  });

  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "pg-icon-btn";
  collapseBtn.title = "折叠 / 展开靶场控制台 (快捷键 H)";
  collapseBtn.textContent = "收起";
  const toggleCollapse = () => {
    const collapsed = root.classList.toggle("is-collapsed");
    collapseBtn.textContent = collapsed ? "展开" : "收起";
  };
  collapseBtn.addEventListener("click", toggleCollapse);

  headerActions.append(themeBtn, collapseBtn);
  header.append(titleWrap, headerActions);

  // --- Navigation Row (Back to #ranges + Target-Range Switcher) ---
  const navRow = document.createElement("div");
  navRow.className = "pg-hud-nav-row";

  const backLink = document.createElement("a");
  backLink.href = "/index.html#ranges";
  backLink.className = "pg-icon-btn pg-back-link";
  backLink.textContent = "← 靶场库";
  backLink.title = "返回示例库靶场视图";

  const rangeSelect = document.createElement("select");
  rangeSelect.className = "pg-range-select";
  rangeSelect.title = "一键切换到其他靶场";
  const normPath = location.pathname.endsWith("/")
    ? `${location.pathname}index.html`
    : location.pathname;
  for (const item of ALL_TARGET_RANGES) {
    const opt = document.createElement("option");
    opt.value = item.route;
    opt.textContent = item.label;
    if (normPath.endsWith(item.route)) {
      opt.selected = true;
    }
    rangeSelect.append(opt);
  }
  rangeSelect.addEventListener("change", () => {
    if (rangeSelect.value) {
      location.href = rangeSelect.value;
    }
  });

  navRow.append(backLink, rangeSelect);

  // --- Body ---
  const body = document.createElement("div");
  body.className = "pg-hud-body";

  const syncCallbacks: (() => void)[] = [];

  // 1. Camera Views / Exhibition Zones
  if (options.views && options.views.length > 0 && options.onSelectView) {
    const sec = document.createElement("section");
    sec.className = "pg-section";
    const head = document.createElement("div");
    head.className = "pg-section-head";
    head.innerHTML = `<span>机位与照妖镜展区 (${options.views.length})</span><span class="pg-section-hint">点击瞬切 · 免填 URL</span>`;
    const list = document.createElement("div");
    list.className = "pg-view-list";

    const viewBtns = new Map<string, HTMLButtonElement>();
    options.views.forEach((v, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pg-view-btn";
      btn.title = `${v.label} (?view=${v.id})`;
      const labelSpan = document.createElement("span");
      labelSpan.className = "pg-view-label";
      labelSpan.textContent = v.label;
      const keySpan = document.createElement("span");
      keySpan.className = "pg-view-key";
      keySpan.textContent = v.shortcut ?? (idx < 9 ? String(idx + 1) : v.id);
      btn.append(labelSpan, keySpan);
      btn.addEventListener("click", () => {
        options.onSelectView!(v.id);
        writeUrlParam("view", v.id);
        flushIfPaused();
        sync();
      });
      viewBtns.set(v.id, btn);
      list.append(btn);
    });

    syncCallbacks.push(() => {
      const cur = options.getCurrentView?.() ?? "";
      for (const [id, btn] of viewBtns) {
        btn.classList.toggle("is-active", id === cur);
      }
    });

    sec.append(head, list);
    body.append(sec);
  }

  // 2. Lighting / Weather / Furnace Presets
  if (options.presets && options.presets.length > 0 && options.onSelectPreset) {
    const sec = document.createElement("section");
    sec.className = "pg-section";
    const head = document.createElement("div");
    head.className = "pg-section-head";
    head.innerHTML = `<span>光照 / 气象 / 白炉预设</span><span class="pg-section-hint">实时热切</span>`;
    const grid = document.createElement("div");
    grid.className = "pg-chip-grid";

    const presetBtns = new Map<string, HTMLButtonElement>();
    for (const p of options.presets) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pg-chip-btn";
      btn.textContent = p.label;
      btn.title = `切换预设: ${p.id}`;
      btn.addEventListener("click", () => {
        options.onSelectPreset!(p.id);
        writeUrlParam("preset", p.id);
        flushIfPaused();
        sync();
      });
      presetBtns.set(p.id, btn);
      grid.append(btn);
    }

    syncCallbacks.push(() => {
      const cur = options.getCurrentPreset?.() ?? "";
      for (const [id, btn] of presetBtns) {
        btn.classList.toggle("is-active", id === cur);
      }
    });

    sec.append(head, grid);
    body.append(sec);
  }

  // 3. Runtime Subsystem Bisect & Motion Controls
  const builtins = {
    gi: true,
    ao: true,
    sssr: true,
    vsm: true,
    fog: false,
    clouds: false,
    autoExposure: true,
    ...options.builtins
  };

  const toggles: RangeHudToggleItem[] = [];
  if (builtins.gi) {
    toggles.push({
      id: "gi",
      label: "GI 全局光",
      read: () => Boolean(options.renderer()?.globalIlluminationSettings?.enabled),
      write: (enabled) => {
        const r = options.renderer();
        if (!r) return;
        r.setGlobalIlluminationSettings({ enabled });
        r.invalidateTemporalHistory();
      }
    });
  }
  if (builtins.ao) {
    toggles.push({
      id: "ao",
      label: "VBAO 遮蔽",
      read: () => Boolean(options.renderer()?.ambientOcclusionSettings?.enabled),
      write: (enabled) => {
        const r = options.renderer();
        if (!r) return;
        r.setAmbientOcclusionSettings({ enabled });
        r.invalidateTemporalHistory();
      }
    });
  }
  if (builtins.sssr) {
    toggles.push({
      id: "sssr",
      label: "SSSR 反射",
      read: () => Boolean(options.renderer()?.screenSpaceReflectionsSettings?.enabled),
      write: (enabled) => {
        const r = options.renderer();
        if (!r) return;
        r.setScreenSpaceReflectionsSettings({ enabled });
        r.invalidateTemporalHistory();
      }
    });
  }
  if (builtins.vsm) {
    toggles.push({
      id: "vsm",
      label: "VSM 阴影",
      read: () => Boolean(options.renderer()?.shadowVisibilityEnabled),
      write: (enabled) => {
        const r = options.renderer();
        if (!r) return;
        r.shadowVisibilityEnabled = enabled;
        r.invalidateTemporalHistory();
      }
    });
  }
  if (builtins.fog && options.scene) {
    toggles.push({
      id: "fog",
      label: "Froxel 雾",
      read: () => {
        const snap = options.scene?.()?.volumetrics?.snapshot?.() as { height?: { enabled?: boolean } } | undefined;
        return Boolean(snap?.height?.enabled);
      },
      write: (enabled) => {
        options.scene?.()?.volumetrics.configureHeight({
          enabled,
          froxelEnabled: enabled,
          shadows: true,
          localLighting: true
        });
        options.renderer()?.invalidateTemporalHistory();
      }
    });
  }
  if (builtins.clouds && options.scene) {
    toggles.push({
      id: "clouds",
      label: "体积云",
      read: () => Boolean(options.scene?.()?.physical_environment?.weather?.snapshot().enabled),
      write: (enabled) => {
        options.scene?.()?.physical_environment.weather.configure({ enabled });
        options.renderer()?.invalidateTemporalHistory();
      }
    });
  }
  if (builtins.autoExposure) {
    toggles.push({
      id: "ae",
      label: "自动曝光",
      read: () => Boolean(options.renderer()?.autoExposureEnabled),
      write: (enabled) => {
        const r = options.renderer();
        if (!r) return;
        r.setAutoExposure(enabled, options.defaultFixedExposure ?? 1.2);
      }
    });
  }
  if (options.extraToggles) {
    toggles.push(...options.extraToggles);
  }

  if (toggles.length > 0) {
    const sec = document.createElement("section");
    sec.className = "pg-section";
    const head = document.createElement("div");
    head.className = "pg-section-head";
    head.innerHTML = `<span>子系统二分开关</span><span class="pg-section-hint">零刷新热切</span>`;
    const grid = document.createElement("div");
    grid.className = "pg-chip-grid";

    for (const t of toggles) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pg-chip-btn";
      const dot = document.createElement("span");
      dot.className = "pg-dot";
      const txt = document.createElement("span");
      txt.textContent = t.label;
      btn.append(dot, txt);
      btn.addEventListener("click", () => {
        try {
          t.write(!t.read());
          flushIfPaused();
          sync();
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err));
        }
      });
      syncCallbacks.push(() => {
        btn.classList.toggle("is-toggle-on", Boolean(t.read()));
      });
      grid.append(btn);
    }

    sec.append(head, grid);
    body.append(sec);
  }

  // 4. Playback / Dynamics / DevTools Row
  const runSec = document.createElement("section");
  runSec.className = "pg-section";
  const runHead = document.createElement("div");
  runHead.className = "pg-section-head";
  runHead.innerHTML = `<span>运行与引擎诊断</span><span class="pg-section-hint">WASD + 鼠标漫游</span>`;
  const runGrid = document.createElement("div");
  runGrid.className = "pg-chip-grid";

  if (options.onToggleDynamics && options.isDynamicsActive) {
    const dynBtn = document.createElement("button");
    dynBtn.type = "button";
    dynBtn.className = "pg-chip-btn";
    dynBtn.title = "开关场景动态运动/动灯 (快捷键 M)";
    dynBtn.addEventListener("click", () => {
      options.onToggleDynamics!(!options.isDynamicsActive!());
      flushIfPaused();
      sync();
    });
    syncCallbacks.push(() => {
      const on = options.isDynamicsActive!();
      dynBtn.textContent = on ? "● 动态运动: 开 (M)" : "○ 动态运动: 关 (M)";
      dynBtn.classList.toggle("is-toggle-on", on);
    });
    runGrid.append(dynBtn);
  }

  if (options.onTogglePause && options.isPaused) {
    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "pg-chip-btn";
    pauseBtn.title = "暂停 / 恢复渲染循环 (快捷键 P)";
    pauseBtn.addEventListener("click", () => {
      options.onTogglePause!(!options.isPaused!());
      sync();
    });
    syncCallbacks.push(() => {
      const p = options.isPaused!();
      pauseBtn.textContent = p ? "▶ 继续渲染 (P)" : "⏸ 暂停帧 (P)";
      pauseBtn.classList.toggle("is-active", p);
    });
    runGrid.append(pauseBtn);
  }

  if (options.onStepFrame && options.isPaused) {
    const stepBtn = document.createElement("button");
    stepBtn.type = "button";
    stepBtn.className = "pg-chip-btn";
    stepBtn.textContent = "⏭ 单步 1 帧 (.)";
    stepBtn.title = "自动暂停并精确推进 1 帧 (dt = 1/60s)";
    stepBtn.addEventListener("click", () => {
      if (!options.isPaused!()) {
        options.onTogglePause?.(true);
      }
      options.onStepFrame!();
      sync();
    });
    runGrid.append(stepBtn);
  }

  // DevTools button
  const dtBtn = document.createElement("button");
  dtBtn.type = "button";
  dtBtn.className = "pg-chip-btn";
  dtBtn.title = "打开 / 关闭 EEngine DevTools GPU Pass 耗时与缓冲视图 (快捷键 `)";
  dtBtn.addEventListener("click", () => {
    const ctrl = getDevToolsController();
    if (ctrl) {
      void ctrl.setVisible(!ctrl.isVisible());
      sync();
    } else {
      showToast("DevTools 正在挂载或已被 ?devtools=0 禁用");
    }
  });
  syncCallbacks.push(() => {
    const visible = Boolean(getDevToolsController()?.isVisible());
    dtBtn.textContent = visible ? "🛠 DevTools: 开 (`)" : "🛠 DevTools (`)";
    dtBtn.classList.toggle("is-toggle-on", visible);
  });
  devToolsUnsub = onDevToolsControllerChange(() => sync());
  runGrid.append(dtBtn);

  if (options.extraActions) {
    for (const act of options.extraActions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pg-chip-btn";
      btn.textContent = act.label;
      btn.addEventListener("click", () => {
        void Promise.resolve(act.run()).then(() => {
          flushIfPaused();
          sync();
        });
      });
      runGrid.append(btn);
    }
  }

  runSec.append(runHead, runGrid);
  body.append(runSec);

  // 5. Associated Automated Diagnostic CLI Commands
  const commands: RangeHudCommandItem[] = [];
  if (options.caseId) {
    if (options.getCurrentView) {
      commands.push({
        label: "复制「当前机位」Cycles 真值对账命令",
        command: () =>
          `node tools/diagnostics/compare-renderers.mjs --case ${options.caseId} --poses ${options.getCurrentView!()}`
      });
    }
    commands.push(
      {
        label: `运行全量静态真值门禁 (${options.caseId})`,
        command: `node tools/diagnostics/parity.mjs --lab ${options.caseId}`
      },
      {
        label: `采集 GPU Pass 硬件耗时账本 (Roofline)`,
        command: () =>
          `node tools/diagnostics/roofline-ledger.mjs --case ${options.caseId}${
            options.getCurrentView ? ` --pose ${options.getCurrentView()}` : ""
          }`
      }
    );
  }
  if (options.extraCommands) {
    commands.push(...options.extraCommands);
  }

  if (commands.length > 0) {
    const details = document.createElement("details");
    details.className = "pg-cli-details";
    const summary = document.createElement("summary");
    summary.className = "pg-cli-summary";
    summary.innerHTML = `<span>关联自动化诊断命令 (${options.caseId ?? "CLI"})</span><span>点击复制 ▾</span>`;
    const cliList = document.createElement("div");
    cliList.className = "pg-cli-list";

    const codeEls: { el: HTMLElement; getCmd: () => string }[] = [];
    for (const c of commands) {
      const getCmd = typeof c.command === "function" ? c.command : () => c.command as string;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pg-cli-btn";
      const tRow = document.createElement("div");
      tRow.className = "pg-cli-btn-title";
      tRow.innerHTML = `<span>${c.label}</span><span>复制</span>`;
      const codeRow = document.createElement("div");
      codeRow.className = "pg-cli-btn-code";
      codeRow.textContent = getCmd();
      codeEls.push({ el: codeRow, getCmd });
      btn.append(tRow, codeRow);
      btn.addEventListener("click", () => {
        const text = getCmd();
        navigator.clipboard?.writeText(text).then(
          () => showToast(`已复制命令: ${text}`),
          () => showToast(text)
        );
      });
      cliList.append(btn);
    }

    syncCallbacks.push(() => {
      for (const item of codeEls) {
        item.el.textContent = item.getCmd();
      }
    });

    details.append(summary, cliList);
    body.append(details);
  }

  root.append(header, navRow, body);
  document.body.append(root, toast);

  const onKeyDown = (event: KeyboardEvent) => {
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (event.code === "KeyH" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
      toggleCollapse();
    } else if (event.key === "." && !event.repeat && options.onStepFrame && options.isPaused) {
      if (!options.isPaused()) options.onTogglePause?.(true);
      options.onStepFrame();
      sync();
    } else {
      // Refresh HUD highlights after page's own 1..9 / P / M / L shortcuts run.
      window.setTimeout(sync, 0);
    }
  };
  window.addEventListener("keydown", onKeyDown);

  function sync(): void {
    for (const fn of syncCallbacks) {
      fn();
    }
  }

  sync();

  return {
    sync,
    dispose() {
      window.removeEventListener("keydown", onKeyDown);
      window.clearTimeout(toastTimer);
      devToolsUnsub?.();
      disposeDevTools?.();
      root.remove();
      toast.remove();
    }
  };
}
