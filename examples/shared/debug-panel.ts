import "./debug-panel.css";
import {
  PANEL_DIRECTORIES,
  PANEL_DIRECTORY_META,
  sectionLocation,
  type PanelDirectory
} from "./panel-layout.ts";
import { getDevToolsController, onDevToolsControllerChange } from "./devtools-bridge.ts";
import { PanelTelemetryView, type EngineTelemetrySnapshot } from "./panel-telemetry.ts";
import {
  collectPanelSettingsSnapshot,
  formatPresetFilename,
  type BoundSettingEntry,
  type PanelSettingsSnapshot
} from "./panel-preset-export.ts";
import { downloadJson } from "./showcase-ui.ts";

export type PanelTheme = "smoked" | "alabaster";
export type SettingValue = string | number | boolean;

export type PanelOptionEntry = {
  value: string | number;
  label: string;
  desc?: string;
  group?: string;
  disabled?: boolean;
};

export type PanelControlOptions = {
  min?: number;
  max?: number;
  step?: number;
  view?: "color";
  options?: Record<string, string | number> | readonly PanelOptionEntry[];
};

export type Setting<T extends SettingValue> = {
  label: string;
  read: () => T;
  write: (value: T) => void;
  disabled?: () => boolean;
  options?: PanelControlOptions;
};

export type PanelBadgeTone = "on" | "off" | "auto" | "info";

export interface PanelFolder {
  readonly element: HTMLElement;
  readonly directory: PanelDirectory;
  readonly title: string;
  expanded: boolean;
  disabled: boolean;
  setBadge?(text: string, tone?: PanelBadgeTone): void;
  on(event: "fold", listener: (ev: { expanded: boolean }) => void): () => void;
}

export interface PanelBinding<T extends SettingValue = SettingValue> {
  readonly element: HTMLElement;
  disabled: boolean;
  refresh(): void;
  setChoiceDisabled?(value: string, disabled: boolean): void;
  readonly _type?: T;
}

const THEME_STORAGE_KEY = "eengine-panel-theme";

const DIRECTORY_ICONS: Record<PanelDirectory, string> = {
  场景: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>`,
  相机: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3.5"/></svg>`,
  环境: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 3v2M5.6 5.6l1.4 1.4M18.4 5.6L17 7"/><path d="M7 15a4 4 0 0 1 7.7-1.5A3 3 0 1 1 16 19H7a3 3 0 0 1 0-6z"/></svg>`,
  光照: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`,
  后处理: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2.2" fill="currentColor"/><circle cx="16" cy="12" r="2.2" fill="currentColor"/><circle cx="11" cy="18" r="2.2" fill="currentColor"/></svg>`,
  几何: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 2L3 7l9 5 9-5-9-5z"/><path d="M3 17l9 5 9-5"/><path d="M3 12l9 5 9-5"/></svg>`,
  性能: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/><circle cx="12" cy="14" r="1.6" fill="currentColor"/></svg>`,
  诊断: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>`
};

const ICON_SUN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2.5 12h2M19.5 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`;
const ICON_MOON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.2 14.4A8.5 8.5 0 0 1 9.6 3.8a8.5 8.5 0 1 0 10.6 10.6Z"/></svg>`;

const ICON_COLLAPSE_LEFT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="4" width="18" height="16" rx="3"/><line x1="9" y1="4" x2="9" y2="20"/></svg>`;
const ICON_SEARCH = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>`;
const ICON_CHEVRON = `<svg class="example-section-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>`;
const ICON_DD_CHEVRON = `<svg class="example-dd-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>`;
const ICON_CHECK = `<svg class="example-dd-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg>`;
const ICON_EXPORT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 19h14"/></svg>`;
const ICON_COPY = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const ICON_DONE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;

function readSavedTheme(): PanelTheme {
  try {
    const saved = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
    if (saved === "smoked" || saved === "alabaster") return saved;
  } catch {
    // Ignore storage access failures in restricted environments.
  }
  return "smoked";
}

function splitOptionLabel(raw: string, explicitDesc?: string): { title: string; desc?: string } {
  if (explicitDesc) return { title: raw, desc: explicitDesc };
  // Split parenthetical detail like "2 · Vespa 近景特写（景深 / 漆面）" or "Name (detail)"
  const match = /^(.+?)\s*[（(]([^（）()]{4,})[）)]$/.exec(raw.trim());
  if (match && match[1]!.trim().length >= 2) {
    return { title: match[1]!.trim(), desc: match[2]!.trim() };
  }
  return { title: raw };
}

function normalizeOptions(
  raw: PanelControlOptions["options"]
): PanelOptionEntry[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((entry) => ({ ...entry }));
  }
  return Object.entries(raw).map(([label, value]) => ({ label, value }));
}

function formatNumber(value: number, step?: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (step !== undefined && step > 0 && Number.isFinite(step)) {
    const text = String(step);
    const dot = text.indexOf(".");
    const decimals = dot >= 0 ? Math.min(6, text.length - dot - 1) : 0;
    const rounded = Number(value.toFixed(decimals));
    return decimals > 0 ? rounded.toFixed(decimals) : String(rounded);
  }
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 100 || Number.isInteger(value)) return String(Number(value.toFixed(2)));
  if (abs < 0.01) return String(Number(value.toPrecision(4)));
  return String(Number(value.toFixed(3)));
}

function inferStep(min?: number, max?: number, step?: number): number {
  if (step !== undefined && step > 0 && Number.isFinite(step)) return step;
  if (min !== undefined && max !== undefined && Number.isFinite(min) && Number.isFinite(max)) {
    const span = Math.abs(max - min);
    if (span <= 2) return 0.01;
    if (span <= 20) return 0.1;
    if (span <= 200) return 1;
    return Math.max(1, Math.round(span / 200));
  }
  return 0.05;
}

class NativeFolder implements PanelFolder {
  readonly element: HTMLElement;
  readonly body: HTMLElement;
  readonly directory: PanelDirectory;
  readonly title: string;
  readonly isDirectoryRoot: boolean;
  private readonly head: HTMLButtonElement | null;
  private readonly badgeEl: HTMLSpanElement | null;
  private readonly foldListeners = new Set<(ev: { expanded: boolean }) => void>();
  private _expanded: boolean;
  private _disabled = false;
  private readonly onToggle: (folder: NativeFolder, expanded: boolean) => void;

  constructor(options: {
    directory: PanelDirectory;
    title: string;
    expanded: boolean;
    isDirectoryRoot: boolean;
    isSubsection: boolean;
    onToggle: (folder: NativeFolder, expanded: boolean) => void;
  }) {
    this.directory = options.directory;
    this.title = options.title;
    this._expanded = options.expanded;
    this.isDirectoryRoot = options.isDirectoryRoot;
    this.onToggle = options.onToggle;

    if (options.isDirectoryRoot) {
      this.element = document.createElement("div");
      this.element.className = "example-panel-directory";
      this.element.dataset.directory = options.directory;
      this.body = this.element;
      this.head = null;
      this.badgeEl = null;
      return;
    }

    this.element = document.createElement("section");
    this.element.className = options.isSubsection
      ? "example-panel-subsection"
      : "example-panel-section";
    if (!options.expanded) this.element.classList.add("is-folded");

    const head = document.createElement("button");
    head.type = "button";
    head.className = "example-section-head";
    head.setAttribute("aria-expanded", String(options.expanded));
    head.innerHTML = `<span class="example-section-head-left">${ICON_CHEVRON}<span class="example-section-title"></span></span><span class="example-section-head-right"><span class="example-section-badge" hidden></span><span class="example-section-dir-tag"></span></span>`;
    head.querySelector(".example-section-title")!.textContent = options.title;
    head.querySelector(".example-section-dir-tag")!.textContent = options.directory;
    this.badgeEl = head.querySelector(".example-section-badge") as HTMLSpanElement;
    head.addEventListener("click", () => {
      this.expanded = !this._expanded;
    });
    this.head = head;

    this.body = document.createElement("div");
    this.body.className = "example-section-body";
    this.element.append(head, this.body);
  }

  get expanded(): boolean {
    return this._expanded;
  }

  set expanded(value: boolean) {
    const next = Boolean(value);
    if (this.isDirectoryRoot) {
      this._expanded = next;
      this.onToggle(this, next);
      return;
    }
    if (this._expanded === next) return;
    this._expanded = next;
    this.element.classList.toggle("is-folded", !next);
    this.head?.setAttribute("aria-expanded", String(next));
    for (const listener of this.foldListeners) {
      listener({ expanded: next });
    }
    this.onToggle(this, next);
  }

  get disabled(): boolean {
    return this._disabled;
  }

  set disabled(value: boolean) {
    this._disabled = Boolean(value);
    this.element.classList.toggle("is-disabled", this._disabled);
  }

  setBadge(text: string, tone: PanelBadgeTone = "info"): void {
    if (!this.badgeEl) return;
    const trimmed = text.trim();
    if (!trimmed) {
      this.badgeEl.hidden = true;
      this.badgeEl.textContent = "";
      return;
    }
    this.badgeEl.hidden = false;
    if (this.badgeEl.textContent !== trimmed) this.badgeEl.textContent = trimmed;
    if (this.badgeEl.dataset.tone !== tone) this.badgeEl.dataset.tone = tone;
  }

  on(event: "fold", listener: (ev: { expanded: boolean }) => void): () => void {
    if (event !== "fold") return () => {};
    this.foldListeners.add(listener);
    return () => this.foldListeners.delete(listener);
  }
}

type ActiveDropdownState = {
  trigger: HTMLButtonElement;
  menu: HTMLElement;
  onKey: (event: KeyboardEvent) => void;
};

/** Optional example UI. Owns DOM/drafts only; rendering settings stay in their
 * domain owners. One visible-only 500ms timer reads only the active tab's open controls. */
export class ExampleDebugPanel {
  readonly element = document.createElement("aside");
  private readonly telemetry = new PanelTelemetryView();
  private readonly devtoolsCard = document.createElement("section");
  private readonly devtoolsSwitch = document.createElement("input");
  private readonly devtoolsSubEl = document.createElement("span");
  private readonly rail = document.createElement("nav");
  private readonly railTabsWrap = document.createElement("div");
  private readonly railButtons = new Map<PanelDirectory, HTMLButtonElement>();
  private readonly main = document.createElement("div");
  private readonly body = document.createElement("div");
  private readonly pageIntro = document.createElement("div");
  private readonly pageTitle = document.createElement("h2");
  private readonly pageSubtitle = document.createElement("span");
  private readonly emptySearch = document.createElement("div");
  private readonly error = document.createElement("p");
  private readonly footer = document.createElement("footer");
  private readonly exportBtn = document.createElement("button");
  private readonly copyBtn = document.createElement("button");
  private readonly actions = document.createElement("nav");
  private readonly searchWrap = document.createElement("div");
  private readonly searchInput = document.createElement("input");
  private readonly searchClear = document.createElement("button");
  private readonly toggle = document.createElement("button");
  private readonly themeButtons = new Map<PanelTheme, HTMLButtonElement>();
  private readonly panelTitle: string;

  private readonly searchItems: Array<{ element: HTMLElement; folder: NativeFolder; text: string }> = [];
  private readonly boundSettings: BoundSettingEntry[] = [];
  private presetExporter: (() => { filename: string; payload: unknown }) | null = null;
  private readonly feedbackTimers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();
  private readonly folderTitles = new Map<NativeFolder, string>();
  private readonly folderChildren = new Map<NativeFolder, NativeFolder[]>();
  private preSearchExpanded: Map<NativeFolder, boolean> | null = null;
  private readonly syncers = new Set<() => void>();
  private readonly parents = new WeakMap<NativeFolder, NativeFolder>();
  private readonly allFolders = new Set<NativeFolder>();
  private readonly directories = new Map<PanelDirectory, NativeFolder>();
  private readonly populatedDirectories = new Set<PanelDirectory>();
  private readonly folders = new Map<string, NativeFolder>();
  private readonly groupNames = new WeakMap<NativeFolder, string>();
  private readonly settingKeys = new Set<string>();
  private readonly cleanups: (() => void)[] = [];
  private readonly abort = new AbortController();

  private activeDirectory: PanelDirectory = "场景";
  private activeDropdown: ActiveDropdownState | null = null;
  private theme: PanelTheme = readSavedTheme();
  private timer: ReturnType<typeof setInterval> | undefined;
  private refreshFrame = 0;
  private collapsed = false;
  private stopped = false;
  private enabled = false;
  private searching = false;
  private refreshes = 0;
  private writes = 0;

  constructor(options: { title: string; subtitle: string; container?: HTMLElement }) {
    const mountParent = options.container ?? document.body;
    this.panelTitle = options.title;

    this.element.className = "example-debug-panel";
    this.element.setAttribute("aria-label", `${options.title} controls`);
    this.applyThemeDom(this.theme);

    // ── Far-left vertical icon rail ──
    this.rail.className = "example-panel-rail";
    this.rail.setAttribute("aria-label", "面板主分类导航");

    this.toggle.type = "button";
    this.toggle.className = "example-rail-toggle";
    this.toggle.innerHTML = ICON_COLLAPSE_LEFT;
    this.toggle.addEventListener("click", () => this.setCollapsed(!this.collapsed), {
      signal: this.abort.signal
    });

    this.railTabsWrap.className = "example-rail-tabs";
    for (const dir of PANEL_DIRECTORIES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "example-rail-tab";
      btn.dataset.directoryTab = dir;
      btn.hidden = true;
      btn.title = `${dir} · ${PANEL_DIRECTORY_META[dir].subtitle}`;
      btn.innerHTML = `${DIRECTORY_ICONS[dir]}<span>${dir}</span>`;
      btn.addEventListener(
        "click",
        () => {
          this.selectDirectory(dir);
          if (this.collapsed) this.setCollapsed(false);
        },
        { signal: this.abort.signal }
      );
      this.railButtons.set(dir, btn);
      this.railTabsWrap.append(btn);
    }
    this.rail.append(this.toggle, this.railTabsWrap);

    // ── Right main pane ──
    this.main.className = "example-panel-main";

    const header = document.createElement("header");
    header.className = "example-panel-header";

    const headerTop = document.createElement("div");
    headerTop.className = "example-panel-header-top";

    const titleWrap = document.createElement("div");
    titleWrap.className = "example-panel-title-wrap";
    const title = document.createElement("h1");
    title.textContent = options.title;
    const subtitle = document.createElement("span");
    subtitle.className = "example-panel-subtitle";
    subtitle.textContent = options.subtitle;
    titleWrap.append(title, subtitle);

    // Compact icon-only Sun / Moon pill switch (no text; saves header room)
    const themePill = document.createElement("div");
    themePill.className = "example-theme-pill";
    themePill.setAttribute("role", "group");
    themePill.setAttribute("aria-label", "主题切换");
    for (const [id, titleText, iconSvg] of [
      ["alabaster", "切换至暖白工作室主题", ICON_SUN],
      ["smoked", "切换至烟熏暗玻璃主题", ICON_MOON]
    ] as const) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "example-theme-opt" + (this.theme === id ? " is-active" : "");
      btn.title = titleText;
      btn.setAttribute("aria-label", titleText);
      btn.setAttribute("aria-pressed", String(this.theme === id));
      btn.dataset.theme = id;
      btn.innerHTML = iconSvg;
      btn.addEventListener("click", () => this.setTheme(id), { signal: this.abort.signal });
      this.themeButtons.set(id, btn);
      themePill.append(btn);
    }

    headerTop.append(titleWrap, themePill);

    this.actions.className = "example-panel-actions";

    this.searchWrap.className = "example-panel-search";
    this.searchWrap.innerHTML = ICON_SEARCH;
    this.searchInput.type = "text";
    this.searchInput.placeholder = "搜索参数（太阳 / Bloom / 曝光 / VSM / 云）";
    this.searchInput.setAttribute("aria-label", "搜索面板控件");
    this.searchClear.type = "button";
    this.searchClear.className = "example-panel-search-clear";
    this.searchClear.textContent = "×";
    this.searchClear.title = "清除搜索";
    this.searchClear.hidden = true;
    this.searchInput.addEventListener("input", () => this.applySearchFilter(this.searchInput.value), {
      signal: this.abort.signal
    });
    this.searchInput.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") {
          this.searchInput.value = "";
          this.applySearchFilter("");
        }
      },
      { signal: this.abort.signal }
    );
    this.searchClear.addEventListener(
      "click",
      () => {
        this.searchInput.value = "";
        this.applySearchFilter("");
        this.searchInput.focus();
      },
      { signal: this.abort.signal }
    );
    this.searchWrap.append(this.searchInput, this.searchClear);

    header.append(headerTop, this.actions, this.searchWrap);

    this.body.className = "example-panel-body";
    this.pageIntro.className = "example-page-intro";
    this.pageIntro.append(this.pageTitle, this.pageSubtitle);
    this.emptySearch.className = "example-empty-search";
    this.emptySearch.hidden = true;
    this.body.append(this.pageIntro, this.emptySearch);

    for (const dir of PANEL_DIRECTORIES) {
      const rootFolder = new NativeFolder({
        directory: dir,
        title: dir,
        expanded: dir === this.activeDirectory,
        isDirectoryRoot: true,
        isSubsection: false,
        onToggle: (folder, expanded) => {
          if (expanded) {
            this.selectDirectory(folder.directory);
          }
        }
      });
      this.directories.set(dir, rootFolder);
      this.allFolders.add(rootFolder);
      this.folderTitles.set(rootFolder, dir.toLowerCase());
      this.groupNames.set(rootFolder, dir);
      this.body.append(rootFolder.element);
    }

    // Mount dedicated high-performance Telemetry dashboard inside「性能」
    const perfDir = this.directories.get("性能")!;
    perfDir.body.append(this.telemetry.element);
    this.syncers.add(() => {
      if (this.activeDirectory === "性能" && !this.searching) {
        this.telemetry.refresh(this.theme);
      }
    });

    // Mount integrated EEngine DevTools switch card at the top of「诊断」
    const diagDir = this.directories.get("诊断")!;
    this.devtoolsCard.className = "example-devtools-card";
    this.devtoolsCard.hidden = true;
    const dtLeft = document.createElement("div");
    dtLeft.className = "example-devtools-card-text";
    const dtTitle = document.createElement("strong");
    dtTitle.textContent = "EEngine DevTools";
    this.devtoolsSubEl.textContent = "帧时间轴与 GPU 抓取分析（快捷键 `）";
    dtLeft.append(dtTitle, this.devtoolsSubEl);

    const dtToggleLabel = document.createElement("label");
    dtToggleLabel.className = "example-toggle";
    this.devtoolsSwitch.type = "checkbox";
    this.devtoolsSwitch.setAttribute("aria-label", "EEngine DevTools");
    const dtTrack = document.createElement("span");
    dtTrack.className = "example-toggle-track";
    dtToggleLabel.append(this.devtoolsSwitch, dtTrack);

    this.devtoolsSwitch.addEventListener(
      "change",
      () => {
        const ctrl = getDevToolsController();
        if (!ctrl) return;
        void Promise.resolve(ctrl.setVisible(this.devtoolsSwitch.checked)).catch((err) => {
          this.showError(err);
        });
      },
      { signal: this.abort.signal }
    );
    this.devtoolsCard.append(dtLeft, dtToggleLabel);
    diagDir.body.prepend(this.devtoolsCard);

    const syncDevToolsCard = () => {
      const ctrl = getDevToolsController();
      this.devtoolsCard.hidden = !ctrl;
      if (ctrl) {
        this.markDirectoryPopulated("诊断");
        const open = ctrl.isVisible();
        this.devtoolsSwitch.checked = open;
        this.devtoolsCard.classList.toggle("is-open", open);
        this.devtoolsSubEl.textContent = open
          ? "已展开 · 点击开关或按 ` 收起"
          : "帧时间轴与 GPU 抓取分析（快捷键 `）";
      }
    };
    const unsubscribeDevTools = onDevToolsControllerChange(syncDevToolsCard);
    this.cleanups.push(unsubscribeDevTools);
    syncDevToolsCard();

    this.error.className = "example-panel-error";
    this.error.setAttribute("role", "alert");

    this.footer.className = "example-panel-footer";
    this.exportBtn.type = "button";
    this.exportBtn.className = "example-footer-btn example-footer-btn-primary";
    this.exportBtn.dataset.action = "export-preset";
    this.exportBtn.title = "导出当前场景全部调试参数、相机视角与修改摘要为 JSON 文件";
    this.exportBtn.innerHTML = `${ICON_EXPORT}<span>导出调试参数</span>`;
    this.exportBtn.addEventListener(
      "click",
      () => this.runPresetExport("download"),
      { signal: this.abort.signal }
    );

    this.copyBtn.type = "button";
    this.copyBtn.className = "example-footer-btn";
    this.copyBtn.dataset.action = "copy-preset";
    this.copyBtn.title = "复制完整调试参数 JSON 到剪贴板";
    this.copyBtn.innerHTML = `${ICON_COPY}<span>复制 JSON</span>`;
    this.copyBtn.addEventListener(
      "click",
      () => this.runPresetExport("copy"),
      { signal: this.abort.signal }
    );

    this.footer.append(this.exportBtn, this.copyBtn);

    this.main.append(header, this.body, this.error, this.footer);
    this.element.append(this.rail, this.main);

    mountParent.append(this.element);

    // Stop camera controls outside the panel from reacting to panel input.
    for (const name of ["keydown", "keyup"] as const) {
      this.element.addEventListener(
        name,
        (event) => {
          if (this.activeDropdown && name === "keydown") {
            this.activeDropdown.onKey(event);
          }
          event.stopPropagation();
        },
        { signal: this.abort.signal }
      );
    }
    this.element.addEventListener("wheel", (event) => event.stopPropagation(), {
      passive: true,
      signal: this.abort.signal
    });
    this.body.addEventListener("scroll", () => this.closeDropdown(), {
      passive: true,
      signal: this.abort.signal
    });
    this.element.addEventListener("focusout", () => this.invalidate(), { signal: this.abort.signal });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!this.activeDropdown) return;
        const target = event.target as Node | null;
        if (
          target &&
          (this.activeDropdown.menu.contains(target) || this.activeDropdown.trigger.contains(target))
        ) {
          return;
        }
        this.closeDropdown();
      },
      { signal: this.abort.signal }
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (this.activeDropdown) {
          this.activeDropdown.onKey(event);
        }
      },
      { signal: this.abort.signal }
    );
    window.addEventListener("resize", () => this.closeDropdown(), { signal: this.abort.signal });
    document.addEventListener("visibilitychange", () => this.updateScheduler(), {
      signal: this.abort.signal
    });

    this.syncDirectoryVisibility();
    this.setCollapsed(false);
  }

  get active(): boolean {
    return (
      !this.stopped &&
      !this.collapsed &&
      !this.element.hidden &&
      !document.hidden &&
      this.element.isConnected
    );
  }

  get disposed(): boolean {
    return this.stopped;
  }

  get errorMessage(): string {
    return this.error.textContent ?? "";
  }

  get stats() {
    return { refreshes: this.refreshes, writes: this.writes, scheduled: this.timer !== undefined };
  }

  get currentTheme(): PanelTheme {
    return this.theme;
  }

  setTheme(theme: PanelTheme): void {
    this.theme = theme;
    this.applyThemeDom(theme);
    for (const [id, btn] of this.themeButtons) {
      btn.classList.toggle("is-active", id === theme);
      btn.setAttribute("aria-pressed", String(id === theme));
    }
    this.telemetry.syncTheme(theme);
    window.dispatchEvent(new CustomEvent("eengine-panel-theme-change", { detail: { theme } }));
    try {
      globalThis.localStorage?.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage write errors.
    }
  }

  private applyThemeDom(theme: PanelTheme): void {
    document.documentElement.dataset.eenginePanelTheme = theme;
    this.element.dataset.theme = theme;
  }

  selectDirectory(directory: PanelDirectory): void {
    this.closeDropdown();
    if (this.searching) {
      this.searchInput.value = "";
      this.applySearchFilter("");
    }
    this.activeDirectory = directory;
    this.body.scrollTop = 0;
    this.syncDirectoryVisibility();
    this.invalidate();
  }

  private markDirectoryPopulated(directory: PanelDirectory): void {
    const hadAny = this.populatedDirectories.size > 0;
    if (!this.populatedDirectories.has(directory)) {
      this.populatedDirectories.add(directory);
      const btn = this.railButtons.get(directory);
      if (btn) btn.hidden = false;
      if (!hadAny || !this.populatedDirectories.has(this.activeDirectory)) {
        this.activeDirectory = directory;
      }
      this.syncDirectoryVisibility();
    }
  }

  private syncDirectoryVisibility(): void {
    for (const dir of PANEL_DIRECTORIES) {
      const folder = this.directories.get(dir)!;
      const btn = this.railButtons.get(dir)!;
      const isSelected = dir === this.activeDirectory;
      btn.classList.toggle("is-active", !this.searching && isSelected);
      btn.setAttribute("aria-pressed", String(!this.searching && isSelected));
      const show = this.searching ? this.populatedDirectories.has(dir) : isSelected;
      folder.element.classList.toggle("is-inactive", !show);
    }
    if (!this.searching) {
      this.pageTitle.textContent = this.activeDirectory;
      this.pageSubtitle.textContent = PANEL_DIRECTORY_META[this.activeDirectory].subtitle;
      this.emptySearch.hidden = true;
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.stopped) return;
    this.enabled = enabled;
    for (const folder of this.allFolders) {
      folder.disabled = !enabled;
    }
    this.invalidate();
  }

  setCollapsed(collapsed: boolean): void {
    this.closeDropdown();
    this.collapsed = collapsed;
    this.element.classList.toggle("is-collapsed", collapsed);
    const label = collapsed ? "展开调试面板" : "收起调试面板";
    this.toggle.title = label;
    this.toggle.setAttribute("aria-label", label);
    this.toggle.setAttribute("aria-expanded", String(!collapsed));
    this.updateScheduler();
  }

  toggleCollapsed(): boolean {
    this.setCollapsed(!this.collapsed);
    return this.collapsed;
  }

  setVisible(visible: boolean): void {
    this.closeDropdown();
    this.element.hidden = !visible;
    this.updateScheduler();
  }

  onRefresh(sync: () => void, options: { folder?: PanelFolder; intervalMs?: number } = {}): () => void {
    if (this.disposed) return () => {};
    let next = 0;
    const target = options.folder as NativeFolder | undefined;
    const refresh = () => {
      if (target && !this.isFolderVisible(target)) return;
      const now = performance.now();
      if (now < next) return;
      next = now + (options.intervalMs ?? 0);
      sync();
    };
    this.syncers.add(refresh);
    return () => this.syncers.delete(refresh);
  }

  onDispose(cleanup: () => void): void {
    if (this.disposed) {
      cleanup();
      return;
    }
    this.cleanups.push(cleanup);
  }

  invalidate(): void {
    if (!this.active || this.refreshFrame) return;
    this.refreshFrame = requestAnimationFrame(() => {
      this.refreshFrame = 0;
      this.refresh();
    });
  }

  private updateScheduler(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    if (this.active) {
      this.timer = setInterval(() => this.refresh(), 500);
      this.invalidate();
    } else {
      cancelAnimationFrame(this.refreshFrame);
      this.refreshFrame = 0;
    }
  }

  private refresh(): void {
    if (!this.active) {
      this.updateScheduler();
      return;
    }
    this.refreshes++;
    for (const sync of this.syncers) {
      try {
        sync();
      } catch (error) {
        this.showError(error);
      }
    }
  }

  showError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.error.textContent !== message) this.error.textContent = message;
  }

  folder(title: string, expanded = true, parent?: PanelFolder): PanelFolder {
    if (!parent) {
      const location = sectionLocation(title);
      return this.group(location.directory, location.title, expanded);
    }
    const parentFolder = parent as NativeFolder;
    return this.createSection(title, expanded, parentFolder);
  }

  directory(title: PanelDirectory): PanelFolder {
    return this.directories.get(title)!;
  }

  group(directory: PanelDirectory, title: string, expanded = false): PanelFolder {
    const parent = this.directories.get(directory)!;
    this.markDirectoryPopulated(directory);
    if (title === directory) return parent;
    const key = `${directory}/${title}`;
    let folder = this.folders.get(key);
    if (!folder) {
      folder = this.createSection(title, expanded, parent);
      this.folders.set(key, folder);
      this.groupNames.set(folder, `${directory}/${title}`);
    }
    return folder;
  }

  isOpen(folder: PanelFolder): boolean {
    return this.active && this.isFolderVisible(folder as NativeFolder);
  }

  open(folder: PanelFolder): void {
    const target = folder as NativeFolder;
    this.markDirectoryPopulated(target.directory);
    this.selectDirectory(target.directory);
    let current: NativeFolder | undefined = target;
    while (current && !current.isDirectoryRoot) {
      current.expanded = true;
      current = this.parents.get(current);
    }
    this.invalidate();
  }

  private createSection(title: string, expanded: boolean, parent: NativeFolder): NativeFolder {
    this.markDirectoryPopulated(parent.directory);
    const section = new NativeFolder({
      directory: parent.directory,
      title,
      expanded,
      isDirectoryRoot: false,
      isSubsection: !parent.isDirectoryRoot,
      onToggle: () => {
        this.closeDropdown();
        this.invalidate();
      }
    });
    parent.body.append(section.element);
    this.allFolders.add(section);
    this.folderTitles.set(section, title.toLowerCase());
    this.groupNames.set(section, `${this.groupNames.get(parent) ?? parent.directory}/${title}`);
    const siblings = this.folderChildren.get(parent) ?? [];
    siblings.push(section);
    this.folderChildren.set(parent, siblings);
    this.parents.set(section, parent);
    return section;
  }

  private isFolderVisible(folder: NativeFolder): boolean {
    if (!this.searching && folder.directory !== this.activeDirectory) return false;
    let current: NativeFolder | undefined = folder;
    while (current && !current.isDirectoryRoot) {
      if (!current.expanded) return false;
      current = this.parents.get(current);
    }
    return true;
  }

  private applySearchFilter(rawQuery: string): void {
    this.closeDropdown();
    const query = rawQuery.trim().toLowerCase();
    this.searchClear.hidden = query.length === 0;
    this.searching = query.length > 0;
    this.element.classList.toggle("is-searching", this.searching);

    if (!this.searching) {
      for (const item of this.searchItems) {
        item.element.classList.remove("example-search-hidden");
      }
      for (const folder of this.allFolders) {
        folder.element.classList.remove("example-search-hidden");
      }
      if (this.preSearchExpanded) {
        for (const [folder, wasExpanded] of this.preSearchExpanded) {
          if (!folder.isDirectoryRoot) folder.expanded = wasExpanded;
        }
        this.preSearchExpanded = null;
      }
      this.syncDirectoryVisibility();
      this.invalidate();
      return;
    }

    if (!this.preSearchExpanded) {
      this.preSearchExpanded = new Map();
      for (const folder of this.allFolders) {
        if (!folder.isDirectoryRoot) {
          this.preSearchExpanded.set(folder, folder.expanded);
        }
      }
    }

    const tokens = query.split(/\s+/).filter(Boolean);
    const matchesText = (haystack: string): boolean => tokens.every((tok) => haystack.includes(tok));

    const folderTitleMatched = new Set<NativeFolder>();
    for (const [folder, title] of this.folderTitles) {
      if (matchesText(title)) folderTitleMatched.add(folder);
    }
    const ancestorTitleMatched = (folder: NativeFolder): boolean => {
      let cur: NativeFolder | undefined = folder;
      while (cur) {
        if (folderTitleMatched.has(cur)) return true;
        cur = this.parents.get(cur);
      }
      return false;
    };

    const visibleFolders = new Set<NativeFolder>();
    let hitCount = 0;
    for (const item of this.searchItems) {
      const hit = matchesText(item.text) || ancestorTitleMatched(item.folder);
      item.element.classList.toggle("example-search-hidden", !hit);
      if (hit) {
        hitCount++;
        let cur: NativeFolder | undefined = item.folder;
        while (cur) {
          visibleFolders.add(cur);
          cur = this.parents.get(cur);
        }
      }
    }
    for (const folder of folderTitleMatched) {
      if (!this.populatedDirectories.has(folder.directory)) continue;
      let cur: NativeFolder | undefined = folder;
      while (cur) {
        visibleFolders.add(cur);
        cur = this.parents.get(cur);
      }
      const stack = [...(this.folderChildren.get(folder) ?? [])];
      while (stack.length > 0) {
        const child = stack.pop()!;
        visibleFolders.add(child);
        for (const grand of this.folderChildren.get(child) ?? []) stack.push(grand);
      }
    }

    for (const folder of this.allFolders) {
      const show = visibleFolders.has(folder);
      folder.element.classList.toggle("example-search-hidden", !show);
      if (folder.isDirectoryRoot) {
        folder.element.classList.toggle("is-inactive", !show);
      } else if (show) {
        folder.expanded = true;
      }
    }

    for (const btn of this.railButtons.values()) {
      btn.classList.remove("is-active");
    }
    this.pageTitle.textContent = "跨分类搜索";
    this.pageSubtitle.textContent = `命中 ${hitCount} 项控件`;
    this.emptySearch.hidden = hitCount > 0;
    this.emptySearch.textContent = `未找到匹配「${rawQuery.trim()}」的参数`;
    this.invalidate();
  }

  private closeDropdown(): void {
    if (!this.activeDropdown) return;
    this.activeDropdown.menu.remove();
    this.activeDropdown.trigger.classList.remove("is-open");
    this.activeDropdown.trigger.setAttribute("aria-expanded", "false");
    this.activeDropdown = null;
  }

  private openDropdown(
    trigger: HTMLButtonElement,
    entries: PanelOptionEntry[],
    currentValue: string,
    onSelect: (entry: PanelOptionEntry) => void
  ): void {
    if (this.activeDropdown && this.activeDropdown.trigger === trigger) {
      this.closeDropdown();
      return;
    }
    this.closeDropdown();

    const menu = document.createElement("div");
    menu.className = "example-dropdown-menu";
    menu.setAttribute("role", "listbox");

    let focusIdx = Math.max(
      0,
      entries.findIndex((entry) => String(entry.value) === currentValue && !entry.disabled)
    );

    let lastGroup: string | undefined;
    const optButtons = entries.map((entry, idx) => {
      if (entry.group && entry.group !== lastGroup) {
        lastGroup = entry.group;
        const groupEl = document.createElement("div");
        groupEl.className = "example-dropdown-group";
        groupEl.textContent = entry.group;
        menu.append(groupEl);
      }
      const selected = String(entry.value) === currentValue;
      const parts = splitOptionLabel(entry.label, entry.desc);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "example-dropdown-opt" + (selected ? " is-selected" : "");
      btn.disabled = Boolean(entry.disabled);
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(selected));
      if (entry.disabled) btn.setAttribute("aria-disabled", "true");

      const textWrap = document.createElement("div");
      textWrap.className = "example-dd-opt-text";
      const titleEl = document.createElement("span");
      titleEl.className = "example-dd-opt-title";
      titleEl.textContent = parts.title;
      textWrap.append(titleEl);
      if (parts.desc) {
        const descEl = document.createElement("span");
        descEl.className = "example-dd-opt-desc";
        descEl.textContent = parts.desc;
        textWrap.append(descEl);
      }

      btn.append(textWrap);
      btn.insertAdjacentHTML("beforeend", ICON_CHECK);

      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (entry.disabled) return;
        this.closeDropdown();
        onSelect(entry);
      });
      btn.addEventListener("mouseenter", () => {
        focusIdx = idx;
        syncFocus();
      });
      menu.append(btn);
      return btn;
    });

    const syncFocus = () => {
      optButtons.forEach((b, i) => b.classList.toggle("is-focused", i === focusIdx));
    };

    document.body.append(menu);

    const rect = trigger.getBoundingClientRect();
    menu.style.width = `${Math.max(180, rect.width)}px`;
    const menuH = Math.min(296, menu.scrollHeight + 4);
    const spaceBelow = window.innerHeight - rect.bottom - 14;
    const openUp = spaceBelow < menuH && rect.top > menuH + 14;
    menu.style.left = `${Math.min(window.innerWidth - rect.width - 12, Math.max(8, rect.left))}px`;
    menu.style.top = openUp ? `${Math.max(8, rect.top - menuH - 6)}px` : `${rect.bottom + 6}px`;

    trigger.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");

    this.activeDropdown = {
      trigger,
      menu,
      onKey: (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          this.closeDropdown();
          trigger.focus();
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          focusIdx = (focusIdx + 1) % optButtons.length;
          syncFocus();
          optButtons[focusIdx]?.scrollIntoView({ block: "nearest" });
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          focusIdx = (focusIdx - 1 + optButtons.length) % optButtons.length;
          syncFocus();
          optButtons[focusIdx]?.scrollIntoView({ block: "nearest" });
        } else if (event.key === "Enter") {
          event.preventDefault();
          optButtons[focusIdx]?.click();
        }
      }
    };
  }

  /** A mutable editing draft is never bound directly to Renderer settings.
   * All edits commit at gesture end; polling never calls a setter. */
  bind<T extends SettingValue>(folderRef: PanelFolder, setting: Setting<T>): PanelBinding<T> {
    const folder = folderRef as NativeFolder;
    this.markDirectoryPopulated(folder.directory);

    const key = `${this.groupNames.get(folder) ?? ""}/${setting.label}`;
    if (this.groupNames.has(folder) && this.settingKeys.has(key)) {
      throw new Error(`Duplicate panel setting: ${key}`);
    }
    if (this.groupNames.has(folder)) this.settingKeys.add(key);

    const initialValue = setting.read();
    this.boundSettings.push({
      directory: folder.directory,
      groupPath: this.groupNames.get(folder) ?? folder.directory,
      label: setting.label,
      initialValue,
      read: setting.read
    });
    let lastRead: T = initialValue;
    let needsRead = false;
    let editing = false;

    const commitValue = (nextValue: T) => {
      if (this.stopped || !this.enabled || setting.disabled?.()) return;
      try {
        if (!Object.is(nextValue, setting.read())) {
          setting.write(nextValue);
          this.writes++;
        }
        this.error.textContent = "";
      } catch (error) {
        this.showError(error);
      }
      needsRead = true;
      this.invalidate();
    };

    const row = document.createElement("div");
    row.className = "example-setting";

    let applyDisabled = (_disabled: boolean) => {};
    let renderValue = (_value: T) => {};
    let setChoiceDisabled: ((value: string, disabled: boolean) => void) | undefined;

    const opts = setting.options;
    const optionEntries = opts?.options ? normalizeOptions(opts.options) : null;

    if (optionEntries) {
      // ── Custom Frosted-Glass Dropdown ──
      row.classList.add("example-setting-select");
      const top = document.createElement("div");
      top.className = "example-ctrl-top";
      const labelEl = document.createElement("span");
      labelEl.className = "example-ctrl-label";
      labelEl.textContent = setting.label;
      top.append(labelEl);

      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "example-dropdown-trigger";
      trigger.setAttribute("role", "combobox");
      trigger.setAttribute("aria-label", setting.label);
      trigger.setAttribute("aria-haspopup", "listbox");
      trigger.setAttribute("aria-expanded", "false");

      const leftWrap = document.createElement("span");
      leftWrap.className = "example-dd-left";
      const dot = document.createElement("span");
      dot.className = "example-dd-dot";
      const textWrap = document.createElement("span");
      textWrap.className = "example-dd-text";
      const mainLabel = document.createElement("span");
      mainLabel.className = "example-dd-label";
      const subLabel = document.createElement("span");
      subLabel.className = "example-dd-sub";
      textWrap.append(mainLabel, subLabel);
      leftWrap.append(dot, textWrap);
      trigger.append(leftWrap);
      trigger.insertAdjacentHTML("beforeend", ICON_DD_CHEVRON);

      renderValue = (value: T) => {
        const strVal = String(value);
        const found = optionEntries.find((entry) => String(entry.value) === strVal);
        const parts = splitOptionLabel(found?.label ?? strVal, found?.desc);
        mainLabel.textContent = parts.title;
        subLabel.textContent = parts.desc ?? "";
        subLabel.hidden = !parts.desc;
        trigger.dataset.value = strVal;
      };

      applyDisabled = (disabled: boolean) => {
        trigger.disabled = disabled;
        row.classList.toggle("is-disabled", disabled);
        if (disabled && this.activeDropdown?.trigger === trigger) {
          this.closeDropdown();
        }
      };

      setChoiceDisabled = (choiceValue: string, disabled: boolean) => {
        const entry = optionEntries.find((item) => String(item.value) === choiceValue);
        if (entry) entry.disabled = disabled;
      };

      trigger.addEventListener("click", (event) => {
        event.stopPropagation();
        if (trigger.disabled) return;
        this.openDropdown(trigger, optionEntries, String(lastRead), (chosen) => {
          const typed = (typeof initialValue === "number" ? Number(chosen.value) : chosen.value) as T;
          commitValue(typed);
        });
      });

      row.append(top, trigger);
    } else if (typeof initialValue === "boolean") {
      // ── Accessible Pill Switch ──
      row.classList.add("example-setting-boolean", "is-inline");
      const labelEl = document.createElement("span");
      labelEl.className = "example-ctrl-label";
      labelEl.textContent = setting.label;

      const toggleWrap = document.createElement("label");
      toggleWrap.className = "example-toggle";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.setAttribute("aria-label", setting.label);
      const track = document.createElement("span");
      track.className = "example-toggle-track";
      toggleWrap.append(checkbox, track);

      renderValue = (value: T) => {
        checkbox.checked = Boolean(value);
      };
      applyDisabled = (disabled: boolean) => {
        checkbox.disabled = disabled;
        row.classList.toggle("is-disabled", disabled);
      };
      checkbox.addEventListener("change", () => {
        commitValue(checkbox.checked as T);
      });

      row.append(labelEl, toggleWrap);
    } else if (opts?.view === "color") {
      // ── Color Swatch + Hex Editor ──
      row.classList.add("example-setting-color", "is-inline");
      const labelEl = document.createElement("span");
      labelEl.className = "example-ctrl-label";
      labelEl.textContent = setting.label;

      const wrap = document.createElement("div");
      wrap.className = "example-color-wrap";
      const swatch = document.createElement("div");
      swatch.className = "example-color-swatch";
      const colorInput = document.createElement("input");
      colorInput.type = "color";
      colorInput.setAttribute("aria-label", setting.label);
      swatch.append(colorInput);
      const hexInput = document.createElement("input");
      hexInput.type = "text";
      hexInput.className = "example-color-hex";
      hexInput.setAttribute("aria-label", `${setting.label} hex`);
      wrap.append(swatch, hexInput);

      renderValue = (value: T) => {
        const hex = String(value);
        if (/^#[0-9a-fA-F]{6}$/.test(hex)) colorInput.value = hex;
        hexInput.value = hex;
      };
      applyDisabled = (disabled: boolean) => {
        colorInput.disabled = disabled;
        hexInput.disabled = disabled;
        row.classList.toggle("is-disabled", disabled);
      };
      colorInput.addEventListener("change", () => {
        hexInput.value = colorInput.value;
        commitValue(colorInput.value as T);
      });
      hexInput.addEventListener("change", () => {
        commitValue(hexInput.value.trim() as T);
      });

      row.append(labelEl, wrap);
    } else if (typeof initialValue === "number") {
      // ── Slider (bounded) or Precision Number Input (unbounded) ──
      row.classList.add("example-setting-number");
      const min = opts?.min;
      const max = opts?.max;
      const hasSlider = min !== undefined && max !== undefined && Number.isFinite(min) && Number.isFinite(max) && max > min;
      const step = inferStep(min, max, opts?.step);
      const defaultNum = initialValue;

      const top = document.createElement("div");
      top.className = "example-ctrl-top";
      const labelEl = document.createElement("span");
      labelEl.className = "example-ctrl-label is-scrubbable";
      labelEl.textContent = setting.label;
      labelEl.title = "左右拖拽标签可精细调值";

      const numWrap = document.createElement("div");
      numWrap.className = "example-num-wrap";

      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "example-num-reset";
      resetBtn.textContent = "↺";
      resetBtn.title = `恢复初始值 (${formatNumber(defaultNum, opts?.step)})`;

      const numInput = document.createElement("input");
      numInput.type = "text";
      numInput.inputMode = "decimal";
      numInput.className = "example-num-input";
      numInput.setAttribute("role", "spinbutton");
      numInput.setAttribute("aria-label", setting.label);
      if (min !== undefined) numInput.setAttribute("aria-valuemin", String(min));
      if (max !== undefined) numInput.setAttribute("aria-valuemax", String(max));

      numWrap.append(resetBtn, numInput);
      top.append(labelEl, numWrap);
      row.append(top);

      let fillEl: HTMLElement | null = null;
      let thumbEl: HTMLElement | null = null;
      let trackEl: HTMLElement | null = null;

      const updateVisualNumber = (val: number) => {
        const outside =
          (min !== undefined && val < min) || (max !== undefined && val > max);
        numInput.value = outside ? String(val) : formatNumber(val, opts?.step);
        numInput.setAttribute("aria-valuenow", String(val));
        numInput.classList.toggle("is-outside", outside);
        numInput.title = outside ? `Current value ${val} is outside this editor's range` : "";
        row.classList.toggle("is-dirty", Math.abs(val - defaultNum) > 1e-6);
        if (hasSlider && fillEl && thumbEl) {
          const pct = Math.max(0, Math.min(100, ((val - min!) / (max! - min!)) * 100));
          fillEl.style.width = `${pct}%`;
          thumbEl.style.left = `${pct}%`;
        }
      };

      const snapValue = (raw: number): number => {
        let v = raw;
        if (opts?.step !== undefined && opts.step > 0) {
          const base = min !== undefined && Number.isFinite(min) ? min : 0;
          v = Math.round((v - base) / opts.step) * opts.step + base;
          v = Number(v.toFixed(6));
        }
        if (min !== undefined) v = Math.max(min, v);
        if (max !== undefined) v = Math.min(max, v);
        return v;
      };

      if (hasSlider) {
        trackEl = document.createElement("div");
        trackEl.className = "example-slider-track";
        const rail = document.createElement("div");
        rail.className = "example-slider-rail";
        fillEl = document.createElement("div");
        fillEl.className = "example-slider-fill";
        thumbEl = document.createElement("div");
        thumbEl.className = "example-slider-thumb";
        rail.append(fillEl);
        trackEl.append(rail, thumbEl);
        row.append(trackEl);

        trackEl.addEventListener("pointerdown", (event) => {
          if (numInput.disabled) return;
          event.preventDefault();
          editing = true;
          trackEl!.classList.add("is-dragging");
          trackEl!.setPointerCapture(event.pointerId);
          const rect = trackEl!.getBoundingClientRect();
          let draftVal = Number(lastRead);
          const applyClientX = (clientX: number) => {
            const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
            draftVal = snapValue(min! + ratio * (max! - min!));
            updateVisualNumber(draftVal);
          };
          applyClientX(event.clientX);
          const onMove = (ev: PointerEvent) => applyClientX(ev.clientX);
          const onUp = () => {
            trackEl!.classList.remove("is-dragging");
            trackEl!.removeEventListener("pointermove", onMove);
            trackEl!.removeEventListener("pointerup", onUp);
            trackEl!.removeEventListener("pointercancel", onUp);
            editing = false;
            commitValue(draftVal as T);
          };
          trackEl!.addEventListener("pointermove", onMove);
          trackEl!.addEventListener("pointerup", onUp);
          trackEl!.addEventListener("pointercancel", onUp);
        });
      }

      // Label horizontal drag scrubbing (works for both bounded and unbounded numbers)
      labelEl.addEventListener("pointerdown", (event) => {
        if (numInput.disabled) return;
        event.preventDefault();
        editing = true;
        labelEl.setPointerCapture(event.pointerId);
        const startX = event.clientX;
        const startVal = Number(lastRead);
        let draftVal = startVal;
        const span = hasSlider ? max! - min! : step * 100;
        const onMove = (ev: PointerEvent) => {
          const delta = ((ev.clientX - startX) / 200) * span;
          draftVal = snapValue(startVal + delta);
          updateVisualNumber(draftVal);
        };
        const onUp = () => {
          labelEl.removeEventListener("pointermove", onMove);
          labelEl.removeEventListener("pointerup", onUp);
          labelEl.removeEventListener("pointercancel", onUp);
          editing = false;
          if (!Object.is(draftVal, startVal)) {
            commitValue(draftVal as T);
          }
        };
        labelEl.addEventListener("pointermove", onMove);
        labelEl.addEventListener("pointerup", onUp);
        labelEl.addEventListener("pointercancel", onUp);
      });

      const commitText = () => {
        editing = false;
        const parsed = Number(numInput.value.trim());
        if (!Number.isFinite(parsed)) {
          updateVisualNumber(Number(lastRead));
          return;
        }
        commitValue(parsed as T);
      };

      numInput.addEventListener("focus", () => {
        editing = true;
        numInput.select();
      });
      numInput.addEventListener("blur", commitText);
      numInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          numInput.blur();
        } else if (event.key === "Escape") {
          editing = false;
          updateVisualNumber(Number(lastRead));
          numInput.blur();
        } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          const dir = event.key === "ArrowUp" ? 1 : -1;
          const mult = event.shiftKey ? 10 : 1;
          const next = snapValue(Number(numInput.value || lastRead) + dir * step * mult);
          updateVisualNumber(next);
          commitValue(next as T);
        }
      });

      resetBtn.addEventListener("click", () => {
        if (numInput.disabled) return;
        commitValue(defaultNum as T);
      });

      renderValue = (value: T) => updateVisualNumber(Number(value));
      applyDisabled = (disabled: boolean) => {
        numInput.disabled = disabled;
        resetBtn.disabled = disabled;
        row.classList.toggle("is-disabled", disabled);
      };
    } else {
      // ── Plain Text Setting ──
      row.classList.add("example-setting-text");
      const top = document.createElement("div");
      top.className = "example-ctrl-top";
      const labelEl = document.createElement("span");
      labelEl.className = "example-ctrl-label";
      labelEl.textContent = setting.label;
      top.append(labelEl);

      const input = document.createElement("input");
      input.type = "text";
      input.className = "example-text-input";
      input.setAttribute("aria-label", setting.label);

      renderValue = (value: T) => {
        input.value = String(value);
      };
      applyDisabled = (disabled: boolean) => {
        input.disabled = disabled;
        row.classList.toggle("is-disabled", disabled);
      };
      input.addEventListener("focus", () => {
        editing = true;
      });
      input.addEventListener("blur", () => {
        editing = false;
        commitValue(input.value as T);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") input.blur();
      });

      row.append(top, input);
    }

    renderValue(initialValue);
    applyDisabled(!this.enabled || (setting.disabled?.() ?? false));
    folder.body.append(row);

    const sync = () => {
      if (!this.isFolderVisible(folder)) return;
      const disabled = !this.enabled || (setting.disabled?.() ?? false);
      applyDisabled(disabled);
      if (editing || row.contains(document.activeElement)) return;
      const value = setting.read();
      if (!needsRead && Object.is(value, lastRead)) return;
      lastRead = value;
      needsRead = false;
      renderValue(value);
    };

    this.syncers.add(sync);
    this.searchItems.push({
      element: row,
      folder,
      text: `${this.groupNames.get(folder) ?? ""} ${setting.label}`.toLowerCase()
    });

    const binding: PanelBinding<T> = {
      element: row,
      get disabled() {
        return row.classList.contains("is-disabled");
      },
      set disabled(val: boolean) {
        applyDisabled(Boolean(val));
      },
      refresh: () => {
        needsRead = true;
        sync();
      },
      setChoiceDisabled
    };
    return binding;
  }

  note(folderRef: PanelFolder, text: string): HTMLElement {
    const note = document.createElement("p");
    note.className = "example-panel-note";
    note.textContent = text;
    this.content(folderRef, note);
    return note;
  }

  content(folderRef: PanelFolder, element: HTMLElement): void {
    const folder = folderRef as NativeFolder;
    this.markDirectoryPopulated(folder.directory);
    folder.body.append(element);
  }

  metric(label: string, read: () => string): void {
    this.telemetry.addMetric(label, read);
    this.markDirectoryPopulated("性能");
  }

  setEngineTelemetry(reader: () => EngineTelemetrySnapshot | null): void {
    this.telemetry.setEngineTelemetry(reader);
    this.markDirectoryPopulated("性能");
  }

  action(
    folderRef: PanelFolder,
    title: string,
    run: () => void | Promise<void>,
    disabled: () => boolean = () => false
  ): void {
    const folder = folderRef as NativeFolder;
    this.markDirectoryPopulated(folder.directory);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "example-action-btn";
    button.textContent = title;
    button.disabled = !this.enabled || disabled();
    folder.body.append(button);

    this.searchItems.push({
      element: button,
      folder,
      text: `${this.groupNames.get(folder) ?? ""} ${title}`.toLowerCase()
    });

    let pending = false;
    button.addEventListener("click", () => {
      if (!this.enabled || !this.active || !this.isFolderVisible(folder) || disabled() || pending) {
        return;
      }
      pending = true;
      button.disabled = true;
      Promise.resolve()
        .then(() => {
          if (this.active && this.isFolderVisible(folder)) return run();
        })
        .catch((error) => {
          if (!this.stopped) this.showError(error);
        })
        .finally(() => {
          pending = false;
          if (!this.stopped) button.disabled = !this.enabled || disabled();
        });
    });

    this.onRefresh(
      () => {
        const unavailable = !this.enabled || pending || disabled();
        if (button.disabled !== unavailable) button.disabled = unavailable;
      },
      { folder }
    );
  }

  headerAction(label: string, run: () => void | Promise<void>): void {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    this.actions.append(button);
    let pending = false;
    button.addEventListener(
      "click",
      () => {
        if (this.stopped || pending) return;
        pending = true;
        button.disabled = true;
        Promise.resolve()
          .then(() => {
            if (!this.stopped) return run();
          })
          .catch((error) => {
            if (!this.stopped) this.showError(error);
          })
          .finally(() => {
            pending = false;
            if (!this.stopped) button.disabled = false;
          });
      },
      { signal: this.abort.signal }
    );
  }

  snapshotSettings(): PanelSettingsSnapshot {
    return collectPanelSettingsSnapshot(this.boundSettings);
  }

  /** Re-snapshot initial values after startup presets finish mounting so `changed` only lists user edits. */
  captureBaseline(): void {
    for (const entry of this.boundSettings) {
      try {
        entry.initialValue = entry.read();
      } catch {
        // Keep prior initial value if owner is temporarily unavailable.
      }
    }
  }

  setPresetExporter(exporter: (() => { filename: string; payload: unknown }) | null): void {
    this.presetExporter = exporter;
  }

  exportPresetData(): { filename: string; payload: unknown } {
    if (this.presetExporter) return this.presetExporter();
    const snap = this.snapshotSettings();
    return {
      filename: formatPresetFilename(this.element.dataset.example ?? this.panelTitle),
      payload: {
        schema: "eengine-scene-preset-v1",
        example: this.element.dataset.example ?? this.panelTitle,
        title: this.panelTitle,
        exportedAt: new Date().toISOString(),
        changedCount: snap.changedCount,
        changed: snap.changed,
        panel: snap.panel
      }
    };
  }

  private flashButtonFeedback(
    button: HTMLButtonElement,
    doneLabel: string,
    restoreHtml: string
  ): void {
    const prior = this.feedbackTimers.get(button);
    if (prior !== undefined) clearTimeout(prior);
    button.classList.add("is-done");
    button.innerHTML = `${ICON_DONE}<span>${doneLabel}</span>`;
    const timer = setTimeout(() => {
      this.feedbackTimers.delete(button);
      if (this.stopped) return;
      button.classList.remove("is-done");
      button.innerHTML = restoreHtml;
    }, 1800);
    this.feedbackTimers.set(button, timer);
  }

  private async runPresetExport(mode: "download" | "copy"): Promise<void> {
    if (this.stopped) return;
    try {
      const { filename, payload } = this.exportPresetData();
      this.error.textContent = "";
      if (mode === "download") {
        downloadJson(payload, filename);
        const changedCount =
          typeof payload === "object" && payload !== null && "changedCount" in payload
            ? Number((payload as { changedCount?: unknown }).changedCount ?? 0)
            : 0;
        this.flashButtonFeedback(
          this.exportBtn,
          changedCount > 0 ? `已导出 (${changedCount} 项修改)` : "已导出 JSON",
          `${ICON_EXPORT}<span>导出调试参数</span>`
        );
        return;
      }
      const text = JSON.stringify(payload, null, 2);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        area.style.pointerEvents = "none";
        document.body.append(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      this.flashButtonFeedback(
        this.copyBtn,
        "已复制",
        `${ICON_COPY}<span>复制 JSON</span>`
      );
    } catch (error) {
      this.showError(error);
    }
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.closeDropdown();
    this.abort.abort();
    for (const timer of this.feedbackTimers.values()) clearTimeout(timer);
    this.feedbackTimers.clear();
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    cancelAnimationFrame(this.refreshFrame);
    this.refreshFrame = 0;
    const failures: unknown[] = [];
    for (const cleanup of this.cleanups) {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    this.cleanups.length = 0;
    this.boundSettings.length = 0;
    this.presetExporter = null;
    this.syncers.clear();
    this.settingKeys.clear();
    this.folders.clear();
    this.allFolders.clear();
    this.directories.clear();
    this.populatedDirectories.clear();
    this.element.remove();
    if (failures.length) throw new AggregateError(failures, "Example panel cleanup failed");
  }
}
