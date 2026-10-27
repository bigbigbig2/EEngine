import type { DevToolsPort, RendererControlRequest } from "../devtools/DevToolsPort.js";
import type { FrameKey } from "../devtools/FrameIdentity.js";
import type { CapturedFrame, CapturedMetricSample } from "../devtools/CaptureSchema.js";
import { frameKeyString } from "../devtools/FrameIdentity.js";

const STYLE = `
:host([hidden]) { display: none; }
:host {
  --paper: #f5f1e8;
  --ink: #253a3d;
  --muted: #657374;
  --line: #cbd1c8;
  --accent: #057a72;
  --warn: #a44c30;
  display: block;
  color: var(--ink);
  background:
    radial-gradient(ellipse at 100% 0, #d8e9dd, transparent 50%), var(--paper);
  font:
    13px Bahnschrift,
    "Segoe UI",
    sans-serif;
  box-shadow: 0 8px 32px #18323826;
  min-width: 280px;
}
* {
  box-sizing: border-box;
}
button,
select,
input {
  font: inherit;
  color: inherit;
  background: #fffaf0;
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 6px;
}
button {
  cursor: pointer;
}
button:hover,
button[aria-pressed="true"] {
  background: var(--accent);
  color: white;
}
button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
header {
  padding: 16px;
  border-bottom: 2px solid var(--ink);
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
h1 {
  font:
    24px Georgia,
    serif;
  margin: 0 12px 0 0;
}
h2 {
  font:
    20px Georgia,
    serif;
  margin: 12px 0;
}
h3 {
  font-size: 14px;
}
small,
.muted {
  color: var(--muted);
}
.toolbar,
.tabs,
.controls {
  display: flex;
  gap: 7px;
  align-items: center;
  flex-wrap: wrap;
}
.layout {
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  height: min(740px, calc(100dvh - 210px));
  min-height: 320px;
}
aside {
  min-height: 0;
  border-right: 1px solid var(--line);
  overflow: auto;
  padding: 12px;
}
main {
  min-height: 0;
  overflow: auto;
  padding: 16px;
  min-width: 0;
}
.rail {
  display: grid;
  gap: 4px;
}
.rail button {
  text-align: left;
  font:
    12px Consolas,
    monospace;
}
.rail .selected {
  outline: 2px solid var(--accent);
}
.summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 10px;
}
.card {
  padding: 10px;
  background: #ffffff80;
  border-top: 3px solid var(--accent);
}
.card strong {
  display: block;
  font:
    22px Georgia,
    serif;
  margin: 6px 0;
}
.notice {
  padding: 8px;
  border-left: 3px solid var(--warn);
  background: #f1e3ce;
  margin: 10px 0;
}
.tabs {
  margin: 16px 0;
  border-bottom: 1px solid var(--line);
  padding-bottom: 8px;
}
canvas {
  width: 100%;
  height: 110px;
  background: #e5e9df;
}
details {
  padding: 5px 0;
}
summary {
  cursor: pointer;
}
table {
  border-collapse: collapse;
  width: 100%;
  font:
    12px Consolas,
    monospace;
}
td,
th {
  text-align: left;
  border-bottom: 1px solid var(--line);
  padding: 7px;
  overflow-wrap: anywhere;
}
td button {
  font: inherit;
  text-align: left;
}
.status {
  color: var(--warn);
}
.drawer {
  padding: 12px;
  background: #e0e8dd;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.error {
  color: #982d18;
}
label {
  display: flex;
  gap: 5px;
  align-items: center;
}
.controls {
  margin: 12px 0;
}
footer {
  padding: 10px 16px;
  border-top: 1px solid var(--line);
}
@media (max-width: 640px) {
  .layout {
    grid-template-columns: 1fr;
    height: auto;
  }
  aside {
    max-height: 155px;
    border-right: 0;
    border-bottom: 1px solid var(--line);
  }
  .rail {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  header {
    padding: 10px;
  }
  main {
    max-height: 65dvh;
    padding: 10px;
  }
  table {
    font-size: 11px;
  }
}
`;

/** Disposable view caches only. Runtime owns frames, Capture, controls and resource observations. */
export class DevToolsPanel {
  readonly element: HTMLElement;
  private readonly root: ShadowRoot;
  private readonly rail: HTMLElement;
  private readonly content: HTMLElement;
  private readonly status: HTMLElement;
  private readonly error: HTMLElement;
  private readonly cost: HTMLElement;
  private readonly canvas = document.createElement("canvas");
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private dirty = true;
  private visible = true;
  private disposed = false;
  private follow = true;
  private captureOnly = false;
  private railOffset = 0;
  private selected: FrameKey | null = null;
  private tab = "Overview";
  private evidence: string | null = null;
  private scopeOwner: string | null = null;
  private lastViewMs = 0;
  private refreshes = 0;
  private expanded = new Set<string>();

  constructor(
    container: HTMLElement,
    private readonly port: DevToolsPort
  ) {
    this.element = document.createElement("section");
    this.element.setAttribute("aria-label", "EEngine DevTools");
    this.root = this.element.attachShadow({ mode: "open" });
    this.canvas.width = 900;
    this.canvas.height = 110;
    this.canvas.setAttribute("aria-label", "GPU native scopes; independent clock domains");
    const style = document.createElement("style");
    style.textContent = STYLE;
    this.root.append(style);
    const header = this.node("header"),
      title = this.node("h1", "EEngine / Tools");
    header.append(title);
    const toolbar = this.node("div");
    toolbar.className = "toolbar";
    toolbar.append(
      this.button("Off", () => port.control.mode("off")),
      this.button("Live", () => port.control.mode("live"))
    );
    const profile = document.createElement("select");
    profile.setAttribute("aria-label", "Sampling profile");
    for (const name of ["daily", "work", "visibility"] as const) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name === "visibility" ? "visibility (Capture only)" : name;
      profile.append(option);
    }
    profile.onchange = () =>
      this.act(() => port.control.profile(profile.value as "daily" | "work" | "visibility"));
    const count = document.createElement("input");
    count.type = "number";
    count.min = "1";
    const captureSlots = port.read.status().capacities.captureFrameSlots;
    count.max = String(captureSlots);
    count.value = String(Math.min(16, captureSlots));
    count.style.width = "64px";
    count.setAttribute("aria-label", "Capture frame count");
    toolbar.append(
      profile,
      count,
      this.button("Capture", () => port.control.capture(Number(count.value))),
      this.button("Stop", () => port.control.stop()),
      this.button("Export JSON", () => this.download()),
      this.button("Release", () => port.control.release())
    );
    this.status = this.node("small");
    header.append(toolbar, this.status);
    this.root.append(header);
    const layout = this.node("div");
    layout.className = "layout";
    const aside = this.node("aside");
    aside.append(
      this.button("Follow latest", () => {
        this.follow = true;
        this.railOffset = 0;
      })
    );
    const source = document.createElement("select");
    source.setAttribute("aria-label", "Frame source");
    for (const [value, text] of [
      ["all", "Latest + Live"],
      ["capture", "Retained Capture"]
    ]) {
      const option = document.createElement("option");
      option.value = value!;
      option.textContent = text!;
      source.append(option);
    }
    source.onchange = () =>
      this.act(() => {
        this.captureOnly = source.value === "capture";
        this.railOffset = 0;
        this.follow = true;
      });
    aside.append(
      source,
      this.button("Older frames", () => {
        const state = this.port.read.status();
        const capacity = this.captureOnly
          ? (state.capture?.recordedFrames ?? 0)
          : state.capacities.frameSlots;
        this.railOffset = Math.min(Math.max(0, capacity - 180), this.railOffset + 180);
        this.follow = false;
      }),
      this.button("Newer frames", () => {
        this.railOffset = Math.max(0, this.railOffset - 180);
        this.follow = false;
      })
    );
    aside.append(this.node("p", "Bounded frame rail · CPU encode / native GPU sum"));
    this.rail = this.node("div");
    this.rail.className = "rail";
    aside.append(this.rail);
    const main = this.node("main"),
      tabs = this.node("nav");
    tabs.className = "tabs";
    for (const tab of ["Overview", "Geometry", "Visibility", "Surface", "VSM", "Resources", "Views"]) {
      tabs.append(
        this.button(tab, () => {
          this.tab = tab;
          this.evidence = null;
          this.scopeOwner = null;
        })
      );
    }
    this.error = this.node("p");
    this.error.className = "error";
    this.error.setAttribute("role", "alert");
    this.content = this.node("div");
    main.append(this.error, tabs, this.content);
    layout.append(aside, main);
    this.root.append(layout);
    this.cost = this.node("footer");
    this.root.append(this.cost);
    container.append(this.element);
    this.unsubscribe = port.read.subscribe(() => {
      this.dirty = true;
    });
    this.timer = setInterval(() => this.refresh(), 100);
    document.addEventListener("visibilitychange", this.visibilityChanged);
    this.refresh();
  }
  private readonly visibilityChanged = () => {
    this.dirty = true;
  };
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.element.hidden = !visible;
    this.dirty = true;
  }
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    clearInterval(this.timer);
    this.unsubscribe();
    document.removeEventListener("visibilitychange", this.visibilityChanged);
    this.element.remove();
  }
  /** UI-only counters, not a diagnostic history or renderer timing claim. */
  get viewStats() {
    return { refreshes: this.refreshes, lastViewMs: this.lastViewMs };
  }
  private node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }
  private button(label: string, action: () => void | Promise<void>): HTMLButtonElement {
    const button = this.node("button", label);
    button.type = "button";
    button.dataset.action = label;
    button.onclick = () => this.act(action);
    return button;
  }
  private act(action: () => void | Promise<void>): void {
    try {
      this.error.textContent = "";
      const result = action();
      if (result) {
        void result.then(
          () => {
            this.dirty = true;
          },
          (error: unknown) => {
            this.error.textContent = error instanceof Error ? error.message : String(error);
            this.dirty = true;
          }
        );
      }
    } catch (error) {
      this.error.textContent = error instanceof Error ? error.message : String(error);
    }
    this.dirty = true;
  }
  private refresh(): void {
    if (
      this.disposed ||
      !this.visible ||
      document.hidden ||
      !this.element.isConnected ||
      this.element.hidden ||
      this.element.getClientRects().length === 0 ||
      !this.dirty
    ) {
      return;
    }
    const start = performance.now(),
      state = this.port.read.status();
    const focused = this.root.activeElement;
    const focusedAction = focused instanceof HTMLElement ? focused.dataset.action : undefined;
    for (const button of this.root.querySelectorAll(".tabs button")) {
      button.setAttribute("aria-pressed", String(button.textContent === this.tab));
    }
    this.dirty = false;
    this.refreshes++;
    this.status.textContent =
      state.mode +
      " · r" +
      state.revision +
      " · " +
      (state.capture
        ? state.capture.state +
          " " +
          state.capture.recordedFrames +
          " frames / " +
          state.capture.pendingFrames +
          " pending / " +
          state.capture.limits.maxFrames +
          " max · " +
          state.capture.reasons.join(", ")
        : "no capture") +
      (state.deviceLost ? " · DEVICE LOST — reconnect replacement Renderer" : "");
    const rows = this.port.read.frames(180, this.captureOnly, this.railOffset);
    if (this.follow && rows.length) {
      this.selected = rows[rows.length - 1]!.key;
    }
    this.rail.replaceChildren();
    for (const row of [...rows].reverse()) {
      const button = this.button(
        "#" +
          row.key.attemptSerial +
          " · " +
          this.ms(row.cpuMs) +
          " / " +
          this.ms(row.gpuScopeSumMs) +
          (row.pending ? " pending" : "") +
          (row.dropped ? " dropped" : ""),
        () => {
          this.selected = row.key;
          this.follow = false;
        }
      );
      if (this.selected && frameKeyString(this.selected) === frameKeyString(row.key)) {
        button.className = "selected";
      }
      this.rail.append(button);
    }
    this.content.replaceChildren();
    const frame = this.selected ? this.port.read.snapshot(this.selected) : null;
    if (this.selected && !frame) {
      this.content.append(
        this.notice(
          "Selected frame expired from bounded Live storage. Selection is unchanged; use Capture to retain frames."
        )
      );
    }
    if (this.tab === "Views") {
      this.views();
    } else if (this.tab === "Resources") {
      this.resources();
    } else if (frame) {
      const row = rows.find((row) => frameKeyString(row.key) === frameKeyString(frame.key));
      this.content.append(
        this.node("h2", "Attempt " + frame.key.attemptSerial + " / epoch " + frame.key.deviceEpoch)
      );
      const config = this.port.read.configuration(frame.context.configRevision);
      const summary = this.node("div");
      summary.className = "summary";
      for (const [label, value] of [
        ["CPU attempt encode", this.ms(row?.cpuMs ?? null)],
        ["Native GPU scope sum¹", this.ms(row?.gpuScopeSumMs ?? null)],
        ["Submission", String(frame.context.submissionSerial ?? "not submitted")],
        ["Coverage", frame.finalization + " / " + frame.outcome]
      ]) {
        const card = this.node("div", label);
        card.className = "card";
        card.append(this.node("strong", value));
        summary.append(card);
      }
      this.content.append(
        summary,
        this.notice(
          "¹ Not elapsed GPU frame time. Copies, gaps and uncovered work are excluded. Parent/child scopes are never added together. CPU/GPU clocks are not aligned."
        )
      );
      this.content.append(
        this.node(
          "p",
          "Profile " +
            frame.samplingProfileId +
            " · config " +
            frame.context.configRevision +
            " · " +
            (config
              ? config.internalWidth +
                "×" +
                config.internalHeight +
                " / debug " +
                config.debugViewId +
                (config.alteredWorkload ? " · ALTERED WORKLOAD: " + config.alteredReasons.join(", ") : "")
              : "configuration unavailable")
        )
      );
      if (frame.incompleteReasons.length) {
        this.content.append(this.notice(frame.incompleteReasons.join("; ")));
      }
      if (this.tab === "Overview") {
        this.timeline(frame);
        this.rendererControls();
      }
      const groups: Record<string, string[]> = {
        Geometry: ["geometry"],
        Visibility: ["visibility"],
        Surface: ["surface", "lighting", "gi", "temporal"],
        VSM: ["vsm"]
      };
      this.metrics(frame, groups[this.tab] ?? null);
      if (this.tab === "Surface") {
        this.content.append(
          this.notice(
            "No per-material shader sub-times, active-lane or cache-hit producer. Not instrumented; encoded facts are not proof of a bottleneck."
          )
        );
      }
    } else {
      this.content.append(
        this.notice("No selected frame. Enable Live or record a Capture; missing timing never means zero.")
      );
    }
    this.cost.textContent =
      "Store reserved typed arrays " +
      state.capacities.reservedTypedArrayBytes +
      " B / budget " +
      state.capacities.budgetBytes +
      " B · auxiliary drops " +
      state.dropped +
      " · prior UI query+render " +
      this.lastViewMs.toFixed(2) +
      " ms · max 10 Hz; hidden/detached: no queries/draw. Export peak/total and Off/Live costs: not qualified (E).";
    if (focusedAction && focused && !focused.isConnected) {
      const replacement = [...this.root.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.dataset.action === focusedAction
      );
      replacement?.focus({ preventScroll: true });
    }
    this.lastViewMs = performance.now() - start;
  }
  private ms(value: number | null): string {
    return value === null ? "unavailable" : value.toFixed(3) + " ms";
  }
  private notice(text: string): HTMLElement {
    const node = this.node("div", text);
    node.className = "notice";
    return node;
  }
  private timeline(frame: CapturedFrame): void {
    this.content.append(this.node("h2", "Physical work / Stage → Pass → Native Scope"));
    const canvas = this.canvas;
    this.content.append(canvas);
    const ctx = canvas.getContext("2d");
    const gpu = frame.timings.filter(
      (timing) => this.port.read.catalog.scope(timing.scopeId).domain === "gpu"
    );
    this.content.append(this.node("p", "Largest measured GPU scopes (inclusive; not additive):"));
    for (const timing of [...gpu].sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1)).slice(0, 5)) {
      const scope = this.port.read.catalog.scope(timing.scopeId);
      this.content.append(
        this.button(
          scope.name + " · " + (timing.status === "available" ? this.ms(timing.durationMs) : timing.status),
          () => {
            this.scopeOwner = scope.owner;
          }
        )
      );
    }
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const clocks = [...new Set(gpu.map((timing) => timing.clockDomain))];
      let drawn = 0;
      ctx.font = "12px Consolas";
      clocks.forEach((clock, lane) => {
        const timings = gpu.filter(
          (timing) =>
            timing.clockDomain === clock &&
            timing.status === "available" &&
            timing.rawStartNs !== null &&
            timing.rawEndNs !== null
        );
        if (!timings.length) {
          return;
        }
        // Subtract in integer nanoseconds before converting: never align GPU ticks to CPU time.
        let begin = BigInt(timings[0]!.rawStartNs!),
          end = begin;
        for (const timing of timings) {
          const a = BigInt(timing.rawStartNs!),
            b = BigInt(timing.rawEndNs!);
          if (a < begin) {
            begin = a;
          }
          if (b > end) {
            end = b;
          }
        }
        const extent = Math.max(1, Number(end - begin));
        ctx.fillStyle = "#253a3d";
        ctx.fillText(clock + " (independent / relative ns origin)", 8, lane * 32 + 15);
        for (const timing of timings) {
          const offset = Number(BigInt(timing.rawStartNs!) - begin);
          const duration = Number(BigInt(timing.rawEndNs!) - BigInt(timing.rawStartNs!));
          ctx.fillStyle = "#057a72";
          ctx.fillRect(
            10 + (880 * offset) / extent,
            lane * 32 + 20,
            Math.max(1, (880 * duration) / extent),
            8
          );
          drawn++;
        }
      });
      if (!drawn) {
        ctx.fillStyle = "#657374";
        ctx.fillText("No available raw GPU intervals. Inspect sampling/status in the scope tree.", 10, 30);
      }
    }

    const stages = new Map<string, Map<string, number[]>>();
    frame.timings.forEach((timing, index) => {
      const topology = timing.topologyId === null ? null : this.port.read.topology(timing.topologyId);
      const pass = topology?.passes.find((pass) => pass.id === timing.passId);
      const stage = pass?.stage ?? this.port.read.catalog.scope(timing.scopeId).domain + " / unassociated";
      const passes = stages.get(stage) ?? new Map<string, number[]>();
      const name = pass ? pass.logicalId + " [" + pass.id + "]" : "No FrameGraph pass";
      const indices = passes.get(name) ?? [];
      indices.push(index);
      passes.set(name, indices);
      stages.set(stage, passes);
    });
    for (const [stage, passes] of stages) {
      const section = this.node("details");
      const key = "stage:" + stage;
      section.open = this.expanded.has(key);
      section.ontoggle = () => this.rememberExpansion(key, section.open);
      section.append(this.node("summary", stage));
      for (const [pass, indices] of passes) {
        const inner = this.node("details");
        const closedKey = "closed-pass:" + stage + ":" + pass;
        inner.open = !this.expanded.has(closedKey);
        inner.ontoggle = () => this.rememberExpansion(closedKey, !inner.open);
        inner.append(this.node("summary", pass));
        indices.sort((a, b) => (frame.timings[b]!.durationMs ?? -1) - (frame.timings[a]!.durationMs ?? -1));
        for (const index of indices) {
          const timing = frame.timings[index]!,
            scope = this.port.read.catalog.scope(timing.scopeId);
          inner.append(
            this.node(
              "p",
              scope.name +
                " #" +
                timing.occurrence +
                " · " +
                scope.domain +
                " / " +
                scope.role +
                " · " +
                (timing.status === "available" ? this.ms(timing.durationMs) : timing.status) +
                (timing.parentTimingIndex !== null
                  ? " · included in parent #" + timing.parentTimingIndex
                  : " · root/inclusive") +
                (timing.reason ? " · " + timing.reason : "")
            )
          );
        }
        section.append(inner);
      }
      this.content.append(section);
    }
  }
  private rememberExpansion(key: string, enabled: boolean): void {
    this.expanded.delete(key);
    if (enabled) {
      if (this.expanded.size >= 256) {
        this.expanded.delete(this.expanded.values().next().value!);
      }
      this.expanded.add(key);
    }
  }
  private metrics(frame: CapturedFrame, groups: string[] | null): void {
    this.content.append(this.node("h2", "Work evidence / source inspection"));
    if (this.scopeOwner) {
      this.content.append(
        this.notice(
          "Owner-related work: " +
            this.scopeOwner +
            ". Exact owner association only, not a time partition or causal proof."
        ),
        this.button("Show all evidence", () => {
          this.scopeOwner = null;
        })
      );
    }
    const table = this.node("table"),
      head = this.node("tr");
    for (const title of ["Metric", "Value / unit", "Status"]) {
      head.append(this.node("th", title));
    }
    table.append(head);
    for (const sample of frame.metrics) {
      const descriptor = this.port.read.catalog.metrics.find((metric) => metric.id === sample.metricId)!;
      if (this.scopeOwner && descriptor.owner !== this.scopeOwner) {
        continue;
      }
      if (groups && !groups.some((group) => sample.metricId.startsWith(group + "."))) {
        continue;
      }
      const row = this.node("tr"),
        name = this.node("td");
      name.append(
        this.button(sample.metricId, () => {
          this.evidence = sample.metricId;
        })
      );
      row.append(
        name,
        this.node(
          "td",
          sample.value === null ? "— / " + descriptor.unit : String(sample.value) + " " + descriptor.unit
        ),
        this.node("td", sample.status)
      );
      table.append(row);
    }
    this.content.append(table);
    if (this.evidence) {
      const sample = frame.metrics.find((m) => m.metricId === this.evidence);
      if (sample) {
        this.drawer(sample);
      }
    }
  }
  private drawer(sample: CapturedMetricSample): void {
    const metric = this.port.read.catalog.metrics.find((metric) => metric.id === sample.metricId)!;
    const drawer = this.node(
      "div",
      [
        metric.id + " · " + metric.origin + " / " + metric.owner,
        metric.definition,
        "Source: " + metric.source,
        "Coverage: " + metric.coverage,
        "Status: " + sample.status + " / " + (sample.reason ?? "no failure reason"),
        "Observed host ms: " + sample.observedAtHostMs + " (observation age, not producer latency)",
        "Source identity: " + JSON.stringify(sample.source)
      ].join("\n")
    );
    drawer.className = "drawer";
    this.content.append(drawer);
  }
  private resources(): void {
    this.content.append(
      this.node("h2", "Resources / explicit checkpoint"),
      this.button("Request checkpoint", () => this.port.control.checkpoint()),
      this.notice(
        "Canonical observations, not historical memory for selected frame. Logical/estimated bytes are not physical VRAM; unregistered/borrowed/driver storage remains unknown."
      )
    );
    for (const observation of this.port.read
      .observations()
      .filter((row) => row.kind === "resources")
      .slice(-4)) {
      this.content.append(
        this.node(
          "h3",
          "Observation " +
            observation.id +
            " · revision " +
            observation.sourceRevision +
            " · observed " +
            observation.observedAtHostMs.toFixed(2) +
            " ms · " +
            (observation.complete ? "complete" : "partial")
        ),
        this.node("p", observation.coverageGaps.join("; "))
      );
      for (const metric of observation.metrics) {
        this.content.append(
          this.node("p", metric.metricId + " = " + (metric.value ?? "unknown") + " · " + metric.status)
        );
      }
      const table = this.node("table");
      for (const row of observation.resources) {
        const tr = this.node("tr");
        for (const value of [
          row.owner + "/" + row.category + "/" + row.kind,
          "live " + row.liveCount + " / retired " + row.retiredCount,
          row.knownLogicalBytes +
            " logical B / " +
            row.estimatedFootprintBytes +
            " estimated B / " +
            row.unknownSizeCount +
            " unknown"
        ]) {
          tr.append(this.node("td", value));
        }
        table.append(tr);
      }
      this.content.append(table);
    }
  }
  private rendererControls(): void {
    const controls = this.node("div");
    controls.className = "controls";
    for (const id of ["ao", "sssr", "temporal", "bloom", "shadows", "hzb", "lateHzb"] as const) {
      controls.append(
        this.button(id + " on", () => this.request({ id, value: true })),
        this.button(id + " off", () => this.request({ id, value: false }))
      );
    }
    controls.append(
      this.button("VSM 64 pages", () => this.request({ id: "vsmBudget", value: 64 })),
      this.button("Scale 1×", () => this.request({ id: "renderScale", value: 1 })),
      this.button("Scale 0.75×", () => this.request({ id: "renderScale", value: 0.75 })),
      this.button("Latency", () => this.request({ id: "admission", value: "latency" })),
      this.button("Throughput", () => this.request({ id: "admission", value: "throughput" }))
    );
    this.content.append(
      controls,
      this.notice(
        "Controls change next submitted workload and may reset history / rebuild graph. Accepted is not applied; abort retries preserve pending request."
      )
    );
    this.controlLog();
  }
  private request(request: RendererControlRequest): void {
    const receipt = this.port.control.request(request);
    if (receipt.phase === "rejected") {
      throw new Error(receipt.reason ?? "Rejected");
    }
  }
  private controlLog(): void {
    for (const event of this.port.read.controls().slice(-8)) {
      this.content.append(
        this.node(
          "small",
          "#" +
            event.requestId +
            " " +
            event.controlId +
            "=" +
            event.value +
            " " +
            event.phase +
            " " +
            (event.reason ?? "") +
            (event.appliedFrame ? " @" + event.appliedFrame.attemptSerial : "") +
            " · "
        )
      );
    }
  }
  private views(): void {
    this.content.append(
      this.node("h2", "Debug views / capabilities"),
      this.notice(
        "Supported views add real consumers/pass/resources and alter workload. Selecting none restores normal graph; history resets. Unsupported products are not fabricated."
      )
    );
    for (const view of this.port.read.debugViews()) {
      const row = this.node("p"),
        button = this.button(view.label, () => this.request({ id: "debugView", value: view.view }));
      button.disabled = view.status === "unsupported";
      row.append(button, this.node("small", " " + view.status + " · " + view.reason));
      this.content.append(row);
    }
    this.controlLog();
  }
  private async download(): Promise<void> {
    const start = performance.now();
    const capture = this.port.read.status().capture;
    if (!capture || (capture.state !== "finalized" && capture.state !== "partial")) {
      throw new Error("Capture has not finalized");
    }
    const picker = (
      window as Window & {
        showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
          createWritable(): Promise<{
            write(chunk: string): Promise<void>;
            close(): Promise<void>;
            abort(reason: unknown): Promise<void>;
          }>;
        }>;
      }
    ).showSaveFilePicker;
    if (picker && navigator.userActivation?.isActive) {
      const file = await picker.call(window, { suggestedName: "eengine-capture.json" });
      const sink = await file.createWritable();
      let bytes = 0;
      const encoder = new TextEncoder();
      try {
        for (const chunk of this.port.control.exportJson()) {
          bytes += encoder.encode(chunk).byteLength;
          await sink.write(chunk);
        }
        await sink.close();
      } catch (error) {
        try {
          await sink.abort(error);
        } catch (abortError) {
          throw new AggregateError([error, abortError], "Export and file abort failed");
        }
        throw error;
      }
      this.error.textContent =
        "Export streamed " +
        bytes +
        " B / " +
        (performance.now() - start).toFixed(2) +
        " ms; file sink peak not qualified (E).";
      return;
    }
    // Runtime streams one metadata/frame chunk; Blob is a bounded browser download sink, not history.
    const blob = new Blob([...this.port.control.exportJson()], { type: "application/json" });
    const url = URL.createObjectURL(blob),
      link = this.node("a");
    link.href = url;
    link.download = "eengine-capture.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.error.textContent =
      "Export Blob " +
      blob.size +
      " B / " +
      (performance.now() - start).toFixed(2) +
      " ms; browser sink may allocate full file. Browser sink peak qualification: E.";
  }
}

export function mountDevTools(container: HTMLElement, port: DevToolsPort): DevToolsPanel {
  return new DevToolsPanel(container, port);
}
