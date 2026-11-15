import type { FolderApi } from "@tweakpane/core";
import { ExampleDebugPanel } from "./debug-panel.ts";
import { controlLocation } from "./panel-layout.ts";
import { isSharedModuleField } from "./panel-modules.ts";

export type ControlValue = string | number | boolean;
export type ControlChoice = { value: string; label: string; disabled?: boolean };
export type ControlDefinition = {
  key: string;
  label: string;
  kind: "boolean" | "number" | "select" | "color" | "action" | "file";
  value?: ControlValue;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  choices?: ControlChoice[];
};
export type ControlSection = { title: string; expanded?: boolean; controls: ControlDefinition[] };

/** Declarative example controls. Values are editing drafts; an owner binding
 * reads actual engine settings and applies only its changed field. No hidden
 * native form, synthetic DOM events or second renderer state is retained. */
export class ExampleControls {
  readonly panel: ExampleDebugPanel;
  private readonly fields = new Map<string, ControlDefinition>();
  private readonly values = new Map<string, ControlValue>();
  private readonly folders = new Map<string, FolderApi>();
  private readonly changes = new Map<string, Set<() => void>>();
  private readonly actions = new Map<string, () => void | Promise<void>>();
  private readonly owners = new Map<
    string,
    { read: () => ControlValue; write: (value: ControlValue) => void }
  >();
  private readonly writing = new Set<string>();
  private batchDepth = 0;
  private readonly pendingWrites = new Map<string, ControlValue>();
  private readonly outputs = new Map<string, HTMLElement>();
  private readonly outputFolders = new Map<string, FolderApi>();
  private readonly texts = new Map<string, string>();
  private readonly renderedTexts = new Set<string>();
  private readonly metricReaders = new Map<string, () => string>();
  private readonly fileInputs = new Map<string, HTMLInputElement>();
  private readonly lifetime = new AbortController();
  private terminalError: HTMLOutputElement | undefined;

  constructor(options: { title: string; subtitle?: string; sections: ControlSection[] }) {
    this.panel = new ExampleDebugPanel({
      title: options.title,
      subtitle: options.subtitle ?? "EEngine / Native WebGPU"
    });
    for (const section of options.sections) {
      for (const definition of section.controls) {
        const field = { ...definition, choices: definition.choices?.map((choice) => ({ ...choice })) };
        this.fields.set(field.key, field);
        this.values.set(field.key, field.value ?? "");
        const location = controlLocation(field.key, section.title);
        if (/^vsm/.test(field.key) && !field.key.includes("debug"))
          Object.assign(location, { directory: "渲染效果", title: "VSM" });
        if (/^(ao-|xegtao)/.test(field.key))
          Object.assign(location, { directory: "渲染效果", title: "XeGTAO" });
        if (/^ssr/.test(field.key) && !field.key.includes("debug"))
          Object.assign(location, { directory: "渲染效果", title: "SSSR" });
        if (/^gi/.test(field.key) && !field.key.includes("debug"))
          Object.assign(location, { directory: "渲染效果", title: "Surfel GI" });
        // Scene callbacks keep their typed semantic keys; shared modules own UI.
        if (isSharedModuleField(field.key)) continue;
        const folder = this.panel.group(location.directory, location.title);
        this.folders.set(field.key, folder);
        if (field.kind === "action") {
          this.panel.action(
            folder,
            field.label,
            () => this.run(field.key),
            () => field.disabled ?? false
          );
        } else if (field.kind === "file") {
          const input = document.createElement("input");
          input.type = "file";
          input.accept = ".glb";
          input.setAttribute("aria-label", field.label);
          input.className = "example-file-input";
          input.addEventListener(
            "change",
            () => {
              try {
                this.emit(field.key);
              } catch (error) {
                this.panel.showError(error);
              }
            },
            { signal: this.lifetime.signal }
          );
          this.fileInputs.set(field.key, input);
          this.panel.content(folder, input);
        } else {
          const binding = this.panel.bind(folder, {
            label: field.label,
            read: () => this.read(field.key),
            write: (value) => {
              const previous = this.read(field.key);
              try {
                if (field.choices?.some((choice) => choice.value === String(value) && choice.disabled))
                  throw new Error(`${field.label}: choice unavailable`);
                this.set(field.key, value);
                if (!this.owners.has(field.key)) this.emit(field.key);
              } catch (error) {
                this.values.set(field.key, previous);
                throw error;
              }
            },
            disabled: () => field.disabled ?? false,
            options: {
              ...(field.min !== undefined ? { min: field.min } : {}),
              ...(field.max !== undefined ? { max: field.max } : {}),
              ...(field.step !== undefined ? { step: field.step } : {}),
              ...(field.kind === "color" ? { view: "color" } : {}),
              ...(field.kind === "select"
                ? {
                    options: Object.fromEntries(
                      (field.choices ?? []).map((choice) => [choice.label, choice.value])
                    )
                  }
                : {})
            }
          });
          if (field.kind === "select") {
            // Tweakpane owns the select; only option availability is adjusted.
            // The pinned public binding element is the boundary, not its model.
            const select = binding.element.querySelector("select");
            const choices = new Map(field.choices?.map((choice) => [choice.label, choice]));
            this.panel.onRefresh(
              () => {
                if (!select) return;
                for (const option of select.options) {
                  const disabled = choices.get(option.textContent ?? "")?.disabled ?? false;
                  if (option.disabled !== disabled) option.disabled = disabled;
                }
              },
              { folder }
            );
          }
        }
      }
    }
    this.panel.onDispose(() => this.lifetime.abort());
    this.panel.onRefresh(() =>
      queueMicrotask(() => {
        if (this.panel.active) this.flushText();
      })
    );
    this.panel.setEnabled(true);
  }

  private read(key: string): ControlValue {
    const value = this.writing.has(key)
      ? (this.values.get(key) ?? "")
      : (this.owners.get(key)?.read() ?? this.values.get(key) ?? "");
    const kind = this.fields.get(key)?.kind;
    const normalized = kind === "select" ? String(value) : kind === "number" ? Number(value) : value;
    if (!this.writing.has(key)) this.values.set(key, normalized);
    return normalized;
  }
  value(key: string): string {
    return String(this.read(key));
  }
  number(key: string): number {
    return Number(this.read(key));
  }
  flag(key: string): boolean {
    return Boolean(this.read(key));
  }
  draft(key: string): ControlValue {
    return this.values.get(key) ?? "";
  }
  keys(): IterableIterator<string> {
    return this.fields.keys();
  }
  has(key: string): boolean {
    return this.fields.has(key);
  }
  section(title: string): FolderApi {
    let folder = this.folders.get(title);
    if (!folder) {
      folder = this.panel.folder(title, false);
      this.folders.set(title, folder);
    }
    return folder;
  }
  isOpen(title: string): boolean {
    const folder = this.folders.get(title);
    return folder ? this.panel.isOpen(folder) : false;
  }
  edit(key: string, value: ControlValue): void {
    this.set(key, value);
    if (!this.owners.has(key)) this.emit(key);
  }
  definition(key: string): ControlDefinition | undefined {
    return this.fields.get(key);
  }
  place(key: string, folder: FolderApi): void {
    this.folders.set(key, folder);
  }
  snapshot(): Record<string, ControlValue> {
    return Object.fromEntries([...this.fields.keys()].map((key) => [key, this.read(key)]));
  }
  status(key: string, control: string, read: () => string): void {
    const folder = this.folders.get(control) ?? this.section("Diagnostics");
    const output = document.createElement("p");
    output.className = "example-panel-note";
    this.panel.content(folder, output);
    this.outputs.set(key, output);
    this.outputFolders.set(key, folder);
    this.panel.onRefresh(() => this.text(key, read()), { folder, intervalMs: 1000 });
  }
  watch(control: string, read: () => void): void {
    this.panel.onRefresh(read, { folder: this.folders.get(control) });
  }

  set<T extends ControlValue>(key: string, value: T): T {
    if (this.panel.disposed) return value;
    const field = this.fields.get(key);
    const next = field?.kind === "number" ? Number(value) : value;
    const owner = this.owners.get(key);
    this.values.set(key, next);
    if (this.writing.has(key)) {
      if (this.pendingWrites.has(key)) this.pendingWrites.set(key, next);
      return value;
    }
    if (owner && !Object.is(owner.read(), next)) {
      if (this.batchDepth) {
        this.pendingWrites.set(key, next);
        this.writing.add(key);
        return value;
      }
      this.writing.add(key);
      try {
        owner.write(next);
      } finally {
        this.writing.delete(key);
      }
    }
    this.panel.invalidate();
    return value;
  }

  connect(key: string, owner: { read: () => ControlValue; write: (value: ControlValue) => void }): void {
    if (this.panel.disposed) return;
    if (!this.fields.has(key)) throw new Error(`Unknown example control ${key}`);
    this.owners.set(key, owner);
    this.panel.invalidate();
  }
  /** Reuse a scene's semantic edit callback while observing its real owner.
   * The draft is visible only during that synchronous edit; refresh never emits. */
  observe(key: string, read: () => ControlValue): void {
    if (!this.fields.has(key) || this.owners.has(key)) return;
    this.connect(key, { read, write: () => this.emit(key) });
  }

  onChange(key: string, run: () => void): void {
    if (this.panel.disposed) return;
    let callbacks = this.changes.get(key);
    if (!callbacks) this.changes.set(key, (callbacks = new Set()));
    callbacks.add(run);
  }
  onAction(key: string, run: () => void | Promise<void>): void {
    if (this.panel.disposed) return;
    this.actions.set(key, run);
  }
  run(key: string): void | Promise<void> {
    return this.batch(() => this.actions.get(key)?.());
  }
  private batch<T>(run: () => T): T {
    this.batchDepth++;
    let successful = false;
    try {
      const result = run();
      successful = true;
      return result;
    } finally {
      this.batchDepth--;
      if (!this.batchDepth) {
        if (!successful) {
          for (const key of this.pendingWrites.keys()) this.writing.delete(key);
          this.pendingWrites.clear();
        } else {
          while (this.pendingWrites.size) {
            const [key, value] = this.pendingWrites.entries().next().value!;
            this.pendingWrites.delete(key);
            try {
              const owner = this.owners.get(key);
              if (owner && !Object.is(owner.read(), value)) owner.write(value);
            } catch (error) {
              for (const pending of this.pendingWrites.keys()) this.writing.delete(pending);
              this.pendingWrites.clear();
              throw error;
            } finally {
              this.writing.delete(key);
            }
          }
        }
      }
    }
  }
  private emit(key: string): void {
    if (this.panel.disposed) return;
    this.batch(() => {
      for (const callback of this.changes.get(key) ?? []) callback();
    });
    this.panel.invalidate();
  }
  disable(key: string, disabled: boolean): boolean {
    if (this.panel.disposed) return disabled;
    const field = this.fields.get(key);
    if (!field) {
      if (key === "settings") this.panel.setEnabled(!disabled);
      return disabled;
    }
    if (field.disabled === disabled) return disabled;
    field.disabled = disabled;
    const file = this.fileInputs.get(key);
    if (file) file.disabled = disabled;
    this.panel.invalidate();
    return disabled;
  }
  isDisabled(key: string): boolean {
    return this.fields.get(key)?.disabled ?? false;
  }
  files(key: string): FileList | null {
    return this.fileInputs.get(key)?.files ?? null;
  }
  chooseFile(key: string): void {
    const input = this.fileInputs.get(key);
    if (!this.panel.disposed && input && !input.disabled) input.click();
  }
  options(key: string): ControlChoice[] {
    return this.fields.get(key)?.choices ?? [];
  }
  validate(key: string): boolean {
    const field = this.fields.get(key);
    if (!field)
      return (
        key !== "settings" ||
        [...this.fields.values()]
          .filter((entry) => entry.kind === "number")
          .every((entry) => this.validate(entry.key))
      );
    if (field.kind !== "number") return true;
    const value = this.number(key);
    // Shared editors validate through their actual domain setters. Legacy
    // scene metadata must not reject a valid owner value outside its old slider.
    if (isSharedModuleField(key)) return Number.isFinite(value);
    const valid =
      Number.isFinite(value) &&
      (field.min === undefined || value >= field.min) &&
      (field.max === undefined || value <= field.max);
    if (!valid) this.panel.showError(`${field.label}: invalid value`);
    return valid;
  }

  /** Read-only status nodes are created once. They are independent of controls. */
  output(key: string, title = "Diagnostics"): HTMLElement {
    let output = this.outputs.get(key);
    if (!output) {
      const folder = this.folders.get(title) ?? this.panel.folder(title, false);
      this.folders.set(title, folder);
      output = document.createElement("div");
      output.className = "example-panel-output";
      this.panel.content(folder, output);
      this.outputs.set(key, output);
      this.outputFolders.set(key, folder);
    }
    return output;
  }
  text(key: string, value?: string | null): string {
    if (key === "fps") key = "quick-fps";
    if (value !== undefined) {
      const next = value ?? "";
      if (key === "status") {
        const phase = document.getElementById("phase");
        if (phase && phase.textContent !== next) phase.textContent = next;
      }
      if (this.texts.get(key) !== next) {
        this.texts.set(key, next);
        if (!this.panel.disposed && !this.renderedTexts.has(key) && !key.endsWith("-value")) {
          this.renderedTexts.add(key);
          if (["quick-fps", "fps", "quick-cpu", "quick-gpu"].includes(key)) {
            const metric = key;
            this.panel.metric(
              key.replace("quick-", "").toUpperCase(),
              () => this.metricReaders.get(metric)?.() ?? this.texts.get(metric) ?? "--"
            );
          } else {
            this.output(key);
          }
        }
      }
      if (key === "error" && this.panel.disposed && next) this.showTerminalError(next);
    }
    return this.texts.get(key) ?? "";
  }
  flushText(): void {
    for (const [key, value] of this.texts) {
      const output = this.outputs.get(key);
      const folder = this.outputFolders.get(key);
      if (!folder || !this.panel.isOpen(folder)) continue;
      if (output && output.textContent !== value) output.textContent = value;
    }
  }
  metric(key: string, label: string, read: () => string): void {
    if (this.panel.disposed) return;
    this.metricReaders.set(key, read);
    if (this.renderedTexts.has(key)) return;
    this.renderedTexts.add(key);
    this.panel.metric(label, read);
  }
  private showTerminalError(message: string): void {
    if (!this.terminalError) {
      this.terminalError = document.createElement("output");
      this.terminalError.className = "example-page-error";
      this.terminalError.setAttribute("role", "alert");
      document.body.append(this.terminalError);
    }
    this.terminalError.textContent = message;
  }
  dispose(): void {
    const error = this.texts.get("error") || this.panel.errorMessage;
    try {
      this.panel.dispose();
    } finally {
      this.owners.clear();
      this.changes.clear();
      this.actions.clear();
      this.pendingWrites.clear();
      this.writing.clear();
      this.fileInputs.clear();
      this.metricReaders.clear();
      this.outputs.clear();
      this.outputFolders.clear();
      this.renderedTexts.clear();
      this.folders.clear();
      if (error) this.showTerminalError(error);
    }
  }
  link(title: string, href: string): void {
    const folder = this.folders.get("Scene") ?? this.panel.folder("Scene", false);
    this.folders.set("Scene", folder);
    this.panel.action(folder, title, () => {
      location.assign(href);
    });
  }
}
