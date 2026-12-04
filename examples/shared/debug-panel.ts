import { Pane } from "tweakpane";
import type { BindingApi, BindingParams, FolderApi } from "@tweakpane/core";
import { createElement, PanelRightClose, PanelRightOpen } from "lucide";
import "./debug-panel.css";
import { PANEL_DIRECTORIES, sectionLocation, type PanelDirectory } from "./panel-layout.ts";

type SettingValue = string | number | boolean;
type Setting<T extends SettingValue> = {
  label: string;
  read: () => T;
  write: (value: T) => void;
  disabled?: () => boolean;
  options?: BindingParams;
};

/** Optional example UI. Owns DOM/drafts only; rendering settings stay in their
 * domain owners. One visible-only timer reads small current-state slices. */
export class ExampleDebugPanel {
  readonly element = document.createElement("aside");
  readonly pane: Pane;
  private readonly body = document.createElement("div");
  private readonly error = document.createElement("p");
  private readonly actions = document.createElement("nav");
  private readonly metrics = document.createElement("div");
  private readonly searchWrap = document.createElement("div");
  private readonly searchInput = document.createElement("input");
  private readonly searchClear = document.createElement("button");
  private readonly searchItems: Array<{ element: HTMLElement; folder: FolderApi; text: string }> = [];
  private readonly folderTitles = new Map<FolderApi, string>();
  private readonly folderChildren = new Map<FolderApi, FolderApi[]>();
  private preSearchExpanded: Map<FolderApi, boolean> | null = null;
  private readonly syncers = new Set<() => void>();
  private readonly parents = new WeakMap<FolderApi, FolderApi>();
  private readonly allFolders = new Set<FolderApi>();
  private readonly directories = new Map<PanelDirectory, FolderApi>();
  private readonly folders = new Map<string, FolderApi>();
  private readonly groupNames = new WeakMap<FolderApi, string>();
  private readonly settingKeys = new Set<string>();
  private readonly cleanups: (() => void)[] = [];
  private readonly abort = new AbortController();
  private readonly toggle = document.createElement("button");
  private timer: ReturnType<typeof setInterval> | undefined;
  private refreshFrame = 0;
  private collapsed = false;
  private stopped = false;
  private enabled = false;
  private refreshes = 0;
  private writes = 0;

  constructor(options: { title: string; subtitle: string; container?: HTMLElement }) {
    this.element.className = "example-debug-panel";
    this.element.setAttribute("aria-label", `${options.title} controls`);
    const header = document.createElement("header");
    header.className = "example-panel-header";
    const heading = document.createElement("div");
    const title = document.createElement("h1");
    title.textContent = options.title;
    const subtitle = document.createElement("span");
    subtitle.textContent = options.subtitle;
    heading.append(title, subtitle);
    this.toggle.type = "button";
    this.toggle.className = "example-icon-button";
    this.toggle.addEventListener("click", () => this.setCollapsed(!this.collapsed), {
      signal: this.abort.signal
    });
    header.append(heading, this.toggle);
    this.actions.className = "example-panel-actions";
    this.metrics.className = "example-panel-metrics";
    this.searchWrap.className = "example-panel-search";
    this.searchInput.type = "text";
    this.searchInput.placeholder = "搜索控件（如：雾、云、雨、景深、LUT）";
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
    this.body.className = "example-panel-body";
    const controls = document.createElement("div");
    controls.className = "example-pane";
    this.error.className = "example-panel-error";
    this.error.setAttribute("role", "alert");
    this.body.append(this.actions, this.metrics, this.searchWrap, controls, this.error);
    this.element.append(header, this.body);
    (options.container ?? document.body).append(this.element);
    this.pane = new Pane({ container: controls });
    this.pane.element.classList.add("example-pane-root");
    this.pane.disabled = true;
    for (const title of PANEL_DIRECTORIES) {
      const folder = this.createFolder(title, false, this.pane);
      folder.element.dataset.directory = title;
      if (title === "后处理与摄影机") {
        folder.element.hidden = true;
      }
      this.directories.set(title, folder);
      this.groupNames.set(folder, title);
    }
    // Camera controls listen outside the panel. Stop keyboard bubbling without
    // preventing Tweakpane's own editing, focus or pointer handling.
    for (const name of ["keydown", "keyup"] as const) {
      this.element.addEventListener(name, (event) => event.stopPropagation(), {
        signal: this.abort.signal
      });
    }
    this.element.addEventListener("wheel", (event) => event.stopPropagation(), {
      passive: true,
      signal: this.abort.signal
    });
    this.element.addEventListener("focusout", () => this.invalidate(), { signal: this.abort.signal });
    document.addEventListener("visibilitychange", () => this.updateScheduler(), {
      signal: this.abort.signal
    });
    this.setCollapsed(false);
  }

  get active(): boolean {
    return (
      !this.stopped && !this.collapsed && !this.element.hidden && !document.hidden && this.element.isConnected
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

  setEnabled(enabled: boolean): void {
    if (this.stopped) return;
    this.enabled = enabled;
    this.pane.disabled = !enabled;
    for (const folder of this.allFolders) {
      folder.disabled = !enabled;
    }
    this.invalidate();
  }

  setCollapsed(collapsed: boolean): void {
    this.collapsed = collapsed;
    this.body.hidden = collapsed;
    const label = collapsed ? "Expand panel" : "Collapse panel";
    this.toggle.title = label;
    this.toggle.setAttribute("aria-label", label);
    this.toggle.setAttribute("aria-expanded", String(!collapsed));
    this.toggle.replaceChildren(createElement(collapsed ? PanelRightOpen : PanelRightClose));
    this.updateScheduler();
  }

  toggleCollapsed(): boolean {
    this.setCollapsed(!this.collapsed);
    return this.collapsed;
  }

  setVisible(visible: boolean): void {
    this.element.hidden = !visible;
    this.updateScheduler();
  }

  onRefresh(sync: () => void, options: { folder?: FolderApi; intervalMs?: number } = {}): () => void {
    if (this.disposed) return () => {};
    let next = 0;
    const refresh = () => {
      if (options.folder && !this.expanded(options.folder)) return;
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

  folder(title: string, expanded = true, parent: FolderApi = this.pane): FolderApi {
    if (parent === this.pane) {
      const location = sectionLocation(title);
      return this.group(location.directory, location.title, expanded);
    }
    return this.createFolder(title, expanded, parent);
  }

  directory(title: PanelDirectory): FolderApi {
    return this.directories.get(title)!;
  }

  group(directory: PanelDirectory, title: string, expanded = false): FolderApi {
    const parent = this.directory(directory);
    parent.element.hidden = false;
    if (title === directory) return parent;
    const key = `${directory}/${title}`;
    let folder = this.folders.get(key);
    if (!folder) {
      folder = this.createFolder(title, expanded, parent);
      this.folders.set(key, folder);
      this.groupNames.set(folder, `${directory}/${title}`);
    }
    return folder;
  }

  private applySearchFilter(rawQuery: string): void {
    const query = rawQuery.trim().toLowerCase();
    this.searchClear.hidden = query.length === 0;
    if (query.length === 0) {
      for (const item of this.searchItems) {
        item.element.classList.remove("example-search-hidden");
      }
      for (const folder of this.allFolders) {
        folder.element.classList.remove("example-search-hidden");
      }
      if (this.preSearchExpanded) {
        for (const [folder, wasExpanded] of this.preSearchExpanded) {
          folder.expanded = wasExpanded;
        }
        this.preSearchExpanded = null;
      }
      this.invalidate();
      return;
    }
    if (!this.preSearchExpanded) {
      this.preSearchExpanded = new Map();
      for (const folder of this.allFolders) {
        this.preSearchExpanded.set(folder, folder.expanded);
      }
    }
    const tokens = query.split(/\s+/).filter(Boolean);
    const matchesText = (haystack: string): boolean => tokens.every((tok) => haystack.includes(tok));
    const folderTitleMatched = new Set<FolderApi>();
    for (const [folder, title] of this.folderTitles) {
      if (matchesText(title)) {
        folderTitleMatched.add(folder);
      }
    }
    const ancestorTitleMatched = (folder: FolderApi): boolean => {
      let cur: FolderApi | undefined = folder;
      while (cur && cur !== this.pane) {
        if (folderTitleMatched.has(cur)) return true;
        cur = this.parents.get(cur);
      }
      return false;
    };
    const visibleFolders = new Set<FolderApi>();
    for (const item of this.searchItems) {
      const hit = matchesText(item.text) || ancestorTitleMatched(item.folder);
      item.element.classList.toggle("example-search-hidden", !hit);
      if (hit) {
        let cur: FolderApi | undefined = item.folder;
        while (cur && cur !== this.pane) {
          visibleFolders.add(cur);
          cur = this.parents.get(cur);
        }
      }
    }
    for (const folder of folderTitleMatched) {
      if (folder.element.hidden) continue;
      let cur: FolderApi | undefined = folder;
      while (cur && cur !== this.pane) {
        visibleFolders.add(cur);
        cur = this.parents.get(cur);
      }
      const stack = [...(this.folderChildren.get(folder) ?? [])];
      while (stack.length > 0) {
        const child = stack.pop()!;
        visibleFolders.add(child);
        for (const grand of this.folderChildren.get(child) ?? []) {
          stack.push(grand);
        }
      }
    }
    for (const folder of this.allFolders) {
      const show = visibleFolders.has(folder);
      folder.element.classList.toggle("example-search-hidden", !show);
      if (show) {
        folder.expanded = true;
      }
    }
    this.invalidate();
  }

  isOpen(folder: FolderApi): boolean {
    return this.active && this.expanded(folder);
  }

  open(folder: FolderApi): void {
    let current: FolderApi | undefined = folder;
    while (current) {
      current.expanded = true;
      current = this.parents.get(current);
    }
    this.invalidate();
  }

  private createFolder(title: string, expanded: boolean, parent: FolderApi): FolderApi {
    const folder = parent.addFolder({ title, expanded });
    this.allFolders.add(folder);
    this.folderTitles.set(folder, title.toLowerCase());
    if (parent !== this.pane) {
      const list = this.folderChildren.get(parent) ?? [];
      list.push(folder);
      this.folderChildren.set(parent, list);
    }
    folder.element.classList.add(parent === this.pane ? "example-panel-section" : "example-panel-subsection");
    this.parents.set(folder, parent);
    folder.on("fold", () => this.invalidate());
    return folder;
  }

  private expanded(folder: FolderApi): boolean {
    let current: FolderApi | undefined = folder;
    while (current) {
      if (current === this.pane) return true;
      if (!current.expanded) return false;
      current = this.parents.get(current);
    }
    return true;
  }

  /** A mutable editing draft is never bound directly to Renderer settings.
   * refresh() can emit change in Tweakpane: syncing prevents a write-back loop.
   * All edits commit at gesture end; polling never calls a setter. */
  bind<T extends SettingValue>(folder: FolderApi, setting: Setting<T>): BindingApi<unknown, T> {
    const key = `${this.groupNames.get(folder) ?? ""}/${setting.label}`;
    if (this.groupNames.has(folder) && this.settingKeys.has(key))
      throw new Error(`Duplicate panel setting: ${key}`);
    if (this.groupNames.has(folder)) this.settingKeys.add(key);
    const draft = { value: setting.read() };
    let lastRead = draft.value;
    let needsRead = false;
    const binding = folder.addBinding(draft, "value", { ...setting.options, label: setting.label });
    const numericInput = binding.element.querySelector<HTMLInputElement>('input[type="text"]');
    const step = setting.options?.step;
    if (typeof step === "number" && step > 0 && step < 0.01) {
      numericInput?.parentElement?.classList.add("example-number-precision");
    }
    const showOutsideRange = (value: T) => {
      if (typeof value !== "number") return;
      const bounds = setting.options as { min?: number; max?: number } | undefined;
      const outside =
        (bounds?.min !== undefined && value < bounds.min) ||
        (bounds?.max !== undefined && value > bounds.max);
      if (!numericInput) return;
      if (outside) numericInput.value = String(value);
      numericInput.title = outside ? `Current value ${value} is outside this editor's range` : "";
    };
    showOutsideRange(lastRead);
    binding.element.classList.add("example-setting");
    binding.disabled = !this.enabled || (setting.disabled?.() ?? false);
    for (const input of binding.element.querySelectorAll("input, select")) {
      input.setAttribute("aria-label", setting.label);
      if (input instanceof HTMLInputElement && input.type === "checkbox") {
        binding.element.classList.add("example-setting-boolean");
        input.parentElement?.classList.add("example-toggle");
        input.nextElementSibling?.classList.add("example-toggle-track");
      } else if (input instanceof HTMLSelectElement) {
        binding.element.classList.add("example-setting-select");
      }
    }
    let syncing = false;
    let editing = false;
    const sync = () => {
      if (!this.expanded(folder)) return;
      const disabled = !this.enabled || (setting.disabled?.() ?? false);
      // Folder/pane refresh propagates disabled state to descendants, even
      // when their own model did not change. Reassert the field's condition.
      binding.disabled = disabled;
      if (editing || binding.element.contains(document.activeElement)) return;
      const value = setting.read();
      if (!needsRead && Object.is(value, lastRead)) return;
      syncing = true;
      try {
        lastRead = value;
        needsRead = false;
        draft.value = value;
        binding.refresh();
        showOutsideRange(value);
      } finally {
        syncing = false;
      }
    };
    binding.on("change", (event) => {
      if (syncing || this.stopped) return;
      editing = !event.last;
      if (!event.last) return;
      if (!this.enabled || setting.disabled?.()) return;
      try {
        if (!Object.is(event.value, setting.read())) {
          setting.write(event.value);
          this.writes++;
        }
        this.error.textContent = "";
      } catch (error) {
        this.showError(error);
      }
      needsRead = true;
      this.invalidate();
    });
    // A cancelled drag/focus loss cannot leave external synchronization latched.
    binding.element.addEventListener(
      "focusout",
      () => {
        editing = false;
      },
      {
        signal: this.abort.signal
      }
    );
    this.syncers.add(sync);
    this.searchItems.push({
      element: binding.element,
      folder,
      text: `${this.groupNames.get(folder) ?? ""} ${setting.label}`.toLowerCase()
    });
    return binding;
  }

  note(folder: FolderApi, text: string): HTMLElement {
    const note = document.createElement("p");
    note.className = "example-panel-note";
    note.textContent = text;
    this.content(folder, note);
    return note;
  }

  /** Custom notes/results use public folder events, never internal CSS classes. */
  content(folder: FolderApi, element: HTMLElement): void {
    element.hidden = !folder.expanded;
    folder.on("fold", (event) => {
      element.hidden = !event.expanded;
    });
    folder.element.append(element);
  }

  metric(label: string, read: () => string): void {
    const cell = document.createElement("div");
    const name = document.createElement("span");
    name.textContent = label;
    const value = document.createElement("strong");
    cell.append(name, value);
    this.metrics.append(cell);
    this.syncers.add(() => {
      const next = read();
      if (value.textContent !== next) value.textContent = next;
    });
  }

  action(
    folder: FolderApi,
    title: string,
    run: () => void | Promise<void>,
    disabled: () => boolean = () => false
  ): void {
    const button = folder.addButton({ title });
    this.searchItems.push({
      element: button.element,
      folder,
      text: `${this.groupNames.get(folder) ?? ""} ${title}`.toLowerCase()
    });
    let pending = false;
    button.on("click", () => {
      if (!this.enabled || !this.active || !this.expanded(folder) || disabled() || pending) return;
      pending = true;
      button.disabled = true;
      Promise.resolve()
        .then(() => {
          if (this.active && this.expanded(folder)) return run();
        })
        .catch((error) => {
          if (!this.stopped) this.showError(error);
        })
        .finally(() => {
          pending = false;
          if (!this.stopped) button.disabled = disabled();
        });
    });
    this.onRefresh(
      () => {
        const unavailable = pending || disabled();
        button.disabled = unavailable;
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

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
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
    this.syncers.clear();
    this.settingKeys.clear();
    this.folders.clear();
    this.allFolders.clear();
    this.directories.clear();
    this.pane.dispose();
    this.element.remove();
    if (failures.length) throw new AggregateError(failures, "Example panel cleanup failed");
  }
}
