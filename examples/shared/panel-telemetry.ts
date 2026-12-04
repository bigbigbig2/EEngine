/**
 * High-performance Telemetry Monitor view for the dedicated「性能」tab.
 * - Zero per-frame rAF overhead: updates ONLY at 2 Hz when the「性能」tab is active & visible.
 * - Zero GPU readbacks: consumes cheap JS metric readers & optional synchronous memoryEvidence().
 * - Fixed-size Float32Array ring buffer + DOM element reuse (zero innerHTML churn per tick).
 */

export type TelemetryMetricEntry = {
  label: string;
  read: () => string;
};

export type EngineMemoryBreakdown = {
  totalBytes: number;
  residentBytes: number;
  transientBytes: number;
  reclaimableBytes: number;
  segments: Array<{ label: string; bytes: number; color: string }>;
};

export type EngineTelemetrySnapshot = {
  outputWidth: number;
  outputHeight: number;
  internalWidth: number;
  internalHeight: number;
  renderScale: number;
  pixelRatio: number;
  status: string;
  memory?: EngineMemoryBreakdown;
};

const HISTORY_CAPACITY = 60; // 30s window at 2 Hz
const SUBSYSTEM_COLORS = ["#7ee2c4", "#60a5fa", "#f5b971", "#c084fc", "#f472b6", "#38bdf8", "#a3e635"];

function parseLeadingFloat(text: string): number | null {
  const m = /-?\d+(?:\.\d+)?/.exec(text);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function parseBytesFromText(text: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(GiB|GB|MiB|MB|KiB|KB|B)\b/i.exec(text);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  const unit = m[2]!.toLowerCase();
  if (unit === "gib" || unit === "gb") return val * 1024 * 1024 * 1024;
  if (unit === "mib" || unit === "mb") return val * 1024 * 1024;
  if (unit === "kib" || unit === "kb") return val * 1024;
  return val;
}

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib >= 100) return `${mib.toFixed(1)} MiB`;
  if (mib >= 1) return `${mib.toFixed(2)} MiB`;
  const kib = bytes / 1024;
  if (kib >= 1) return `${kib.toFixed(1)} KiB`;
  return `${Math.round(bytes)} B`;
}

function isFpsLabel(label: string): boolean {
  return /\bfps\b/i.test(label);
}

function isStatusLabel(label: string): boolean {
  return /^(状态|status)$/i.test(label.trim());
}

function isOutputLabel(label: string): boolean {
  return /^(输出|resolution|output)$/i.test(label.trim());
}

function isCpuOrGpuTimeLabel(label: string): boolean {
  return /^(cpu|gpu|render call|gpu command|frame)$/i.test(label.trim());
}

function isVramMetric(label: string, sampleValue: string): boolean {
  if (/vram|显存|memory|bolt/i.test(label)) {
    return parseBytesFromText(sampleValue) !== null || /vram/i.test(label);
  }
  return /\b(MiB|GiB|KiB)\b/.test(sampleValue);
}

export class PanelTelemetryView {
  readonly element = document.createElement("div");

  private readonly metrics: TelemetryMetricEntry[] = [];
  private engineReader: (() => EngineTelemetrySnapshot | null) | null = null;

  // Ring buffer for live FPS chart
  private readonly fpsHistory = new Float32Array(HISTORY_CAPACITY);
  private historyCount = 0;
  private historyHead = 0;

  // Card 1: Hero FPS & Sparkline
  private readonly fpsValEl = document.createElement("strong");
  private readonly frameMsEl = document.createElement("span");
  private readonly statusPillEl = document.createElement("span");
  private readonly chartCanvas = document.createElement("canvas");
  private readonly chartCtx: CanvasRenderingContext2D | null;
  private readonly statMinEl = document.createElement("strong");
  private readonly statAvgEl = document.createElement("strong");
  private readonly statMaxEl = document.createElement("strong");
  private readonly statP5El = document.createElement("strong");
  private readonly pipelineStripEl = document.createElement("div");
  private readonly pipelineChips = new Map<string, HTMLElement>();

  // Card 2: Engine GPU VRAM Breakdown
  private readonly engineVramCard = document.createElement("section");
  private readonly engineVramTotalEl = document.createElement("strong");
  private readonly engineVramSubEl = document.createElement("span");
  private readonly engineVramBarEl = document.createElement("div");
  private readonly engineVramLegendEl = document.createElement("div");

  // Card 3: Example Subsystem VRAM Breakdown (e.g. Weather Clouds/Froxel/Shafts/Precip)
  private readonly subVramCard = document.createElement("section");
  private readonly subVramTotalEl = document.createElement("strong");
  private readonly subVramBarEl = document.createElement("div");
  private readonly subVramListEl = document.createElement("div");
  private readonly subVramRows = new Map<
    string,
    { row: HTMLElement; valEl: HTMLElement; barFill: HTMLElement; pctEl: HTMLElement; barSeg: HTMLElement }
  >();

  // Card 4: Categorized Real-Time Scene & Runtime Telemetry KPI Grid
  private readonly extraCard = document.createElement("section");
  private readonly extraGridEl = document.createElement("div");
  private readonly extraCells = new Map<string, HTMLElement>();

  private lastTheme: string | null = null;

  constructor() {
    this.element.className = "example-telemetry-board";
    this.chartCtx = this.chartCanvas.getContext("2d");

    // ── Card 1: FPS Hero + Real-Time Sparkline ──
    const heroCard = document.createElement("section");
    heroCard.className = "ep-perf-card";

    const heroTop = document.createElement("div");
    heroTop.className = "ep-perf-hero-top";

    const fpsBlock = document.createElement("div");
    fpsBlock.className = "ep-perf-fps-block";
    this.fpsValEl.className = "ep-perf-fps-num";
    this.fpsValEl.textContent = "--";
    const fpsUnit = document.createElement("span");
    fpsUnit.className = "ep-perf-fps-unit";
    fpsUnit.textContent = "FPS";
    this.frameMsEl.className = "ep-perf-frame-ms";
    this.frameMsEl.textContent = "-- ms";
    fpsBlock.append(this.fpsValEl, fpsUnit, this.frameMsEl);

    this.statusPillEl.className = "ep-perf-status";
    this.statusPillEl.textContent = "运行";
    heroTop.append(fpsBlock, this.statusPillEl);

    const chartWrap = document.createElement("div");
    chartWrap.className = "ep-perf-chart-wrap";
    this.chartCanvas.className = "ep-perf-chart";
    this.chartCanvas.width = 640;
    this.chartCanvas.height = 176;
    chartWrap.append(this.chartCanvas);

    const summaryGrid = document.createElement("div");
    summaryGrid.className = "ep-perf-summary-grid";
    const makeSummary = (label: string, strong: HTMLElement) => {
      const box = document.createElement("div");
      box.className = "ep-perf-mini-stat";
      const lbl = document.createElement("span");
      lbl.textContent = label;
      strong.textContent = "--";
      box.append(lbl, strong);
      return box;
    };
    summaryGrid.append(
      makeSummary("最低", this.statMinEl),
      makeSummary("均值", this.statAvgEl),
      makeSummary("峰值", this.statMaxEl),
      makeSummary("低 5%", this.statP5El)
    );

    this.pipelineStripEl.className = "ep-perf-pipeline-strip";
    heroCard.append(heroTop, chartWrap, summaryGrid, this.pipelineStripEl);

    // ── Card 2: Full Engine GPU VRAM Breakdown ──
    this.engineVramCard.className = "ep-perf-card";
    this.engineVramCard.hidden = true;
    const evHead = document.createElement("div");
    evHead.className = "ep-perf-card-head";
    const evTitleWrap = document.createElement("div");
    evTitleWrap.innerHTML = `<h3>GPU 显存分布</h3>`;
    this.engineVramSubEl.className = "ep-perf-card-sub";
    evTitleWrap.append(this.engineVramSubEl);
    this.engineVramTotalEl.className = "ep-perf-card-total";
    evHead.append(evTitleWrap, this.engineVramTotalEl);

    this.engineVramBarEl.className = "ep-vram-stacked-bar";
    this.engineVramLegendEl.className = "ep-vram-legend";
    this.engineVramCard.append(evHead, this.engineVramBarEl, this.engineVramLegendEl);

    // ── Card 3: Example Subsystem VRAM Breakdown ──
    this.subVramCard.className = "ep-perf-card";
    this.subVramCard.hidden = true;
    const svHead = document.createElement("div");
    svHead.className = "ep-perf-card-head";
    svHead.innerHTML = `<div><h3>子系统显存（示例模块）</h3><span class="ep-perf-card-sub">按模块实时统计</span></div>`;
    this.subVramTotalEl.className = "ep-perf-card-total";
    svHead.append(this.subVramTotalEl);

    this.subVramBarEl.className = "ep-vram-stacked-bar";
    this.subVramListEl.className = "ep-vram-legend";
    this.subVramCard.append(svHead, this.subVramBarEl, this.subVramListEl);

    // ── Card 4: Categorized Real-Time Telemetry KPIs ──
    this.extraCard.className = "ep-perf-card";
    this.extraCard.hidden = true;
    const exHead = document.createElement("div");
    exHead.className = "ep-perf-card-head";
    exHead.innerHTML = `<div><h3>实时状态指标</h3><span class="ep-perf-card-sub">场景与渲染器实时状态</span></div>`;
    this.extraGridEl.className = "ep-perf-kpi-grid";
    this.extraCard.append(exHead, this.extraGridEl);

    this.element.append(heroCard, this.engineVramCard, this.subVramCard, this.extraCard);
  }

  addMetric(label: string, read: () => string): void {
    this.metrics.push({ label, read });
  }

  setEngineTelemetry(reader: () => EngineTelemetrySnapshot | null): void {
    this.engineReader = reader;
  }

  hasMetrics(): boolean {
    return this.metrics.length > 0 || this.engineReader !== null;
  }

  /** Called ONLY when「性能」tab is active & visible (at 2 Hz). */
  refresh(theme: string): void {
    const engineSnap = this.engineReader?.() ?? null;

    let fpsNumeric: number | null = null;
    let statusText = engineSnap?.status ?? "";
    let outputText = engineSnap ? `${engineSnap.outputWidth}×${engineSnap.outputHeight}` : "";

    const vramSamples: Array<{ label: string; text: string; bytes: number }> = [];
    const pipelineSamples: Array<{ label: string; value: string }> = [];
    const extraSamples: Array<{ label: string; value: string }> = [];

    if (engineSnap) {
      const scalePct = `${Math.round(engineSnap.renderScale * 100)}%`;
      pipelineSamples.push({
        label: "输出分辨率",
        value: `${engineSnap.outputWidth}×${engineSnap.outputHeight}`
      });
      pipelineSamples.push({
        label: "内部渲染",
        value: `${engineSnap.internalWidth}×${engineSnap.internalHeight} (${scalePct})`
      });
      pipelineSamples.push({ label: "DPR", value: engineSnap.pixelRatio.toFixed(2) });
    }

    for (const entry of this.metrics) {
      let value = "--";
      try {
        value = entry.read();
      } catch {
        value = "err";
      }

      if (isFpsLabel(entry.label)) {
        const parsed = parseLeadingFloat(value);
        // Prefer Submitted FPS or first valid positive FPS reading
        if (parsed !== null && (fpsNumeric === null || /submitted/i.test(entry.label))) {
          fpsNumeric = parsed;
        }
        if (/submitted/i.test(entry.label)) {
          pipelineSamples.push({ label: "Submitted FPS", value });
        }
        continue;
      }
      if (isStatusLabel(entry.label)) {
        statusText = value;
        continue;
      }
      if (isOutputLabel(entry.label)) {
        if (!outputText) outputText = value.replace(/\s+/g, "");
        continue;
      }
      if (isCpuOrGpuTimeLabel(entry.label)) {
        pipelineSamples.push({ label: entry.label, value });
        continue;
      }
      if (isVramMetric(entry.label, value)) {
        const bytes = parseBytesFromText(value) ?? 0;
        vramSamples.push({ label: entry.label, text: value, bytes });
        continue;
      }
      extraSamples.push({ label: entry.label, value });
    }

    // 1. Update Hero FPS & Sparkline
    if (fpsNumeric !== null && fpsNumeric > 0) {
      this.fpsHistory[this.historyHead] = fpsNumeric;
      this.historyHead = (this.historyHead + 1) % HISTORY_CAPACITY;
      if (this.historyCount < HISTORY_CAPACITY) this.historyCount++;

      const fpsStr = fpsNumeric >= 100 ? fpsNumeric.toFixed(0) : fpsNumeric.toFixed(1);
      if (this.fpsValEl.textContent !== fpsStr) this.fpsValEl.textContent = fpsStr;
      const msStr = `${(1000 / Math.max(1, fpsNumeric)).toFixed(1)} ms`;
      if (this.frameMsEl.textContent !== msStr) this.frameMsEl.textContent = msStr;

      const health = fpsNumeric >= 55 ? "good" : fpsNumeric >= 30 ? "warn" : "bad";
      if (this.fpsValEl.dataset.health !== health) this.fpsValEl.dataset.health = health;

      let minV = Infinity;
      let maxV = -Infinity;
      let sumV = 0;
      const sorted: number[] = [];
      for (let i = 0; i < this.historyCount; i++) {
        const v = this.fpsHistory[i]!;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
        sumV += v;
        sorted.push(v);
      }
      sorted.sort((a, b) => a - b);
      const p5Val = sorted[Math.max(0, Math.floor(sorted.length * 0.05))]!;
      this.statMinEl.textContent = minV.toFixed(1);
      this.statAvgEl.textContent = (sumV / this.historyCount).toFixed(1);
      this.statMaxEl.textContent = maxV.toFixed(1);
      this.statP5El.textContent = p5Val.toFixed(1);
    }

    if (outputText && !engineSnap) {
      pipelineSamples.unshift({ label: "输出分辨率", value: outputText });
    }

    const finalStatus = statusText || "运行";
    if (this.statusPillEl.textContent !== finalStatus) {
      this.statusPillEl.textContent = finalStatus;
    }
    const statusKind = /丢失|lost|err|失败/i.test(finalStatus)
      ? "bad"
      : /暂停|pause/i.test(finalStatus)
        ? "warn"
        : "good";
    if (this.statusPillEl.dataset.kind !== statusKind) {
      this.statusPillEl.dataset.kind = statusKind;
    }

    this.drawFpsChart(theme);
    this.syncPipelineChips(pipelineSamples);

    // 2. Update Engine GPU VRAM Breakdown
    if (engineSnap?.memory && engineSnap.memory.totalBytes > 0) {
      this.engineVramCard.hidden = false;
      this.renderEngineMemory(engineSnap.memory);
    } else {
      this.engineVramCard.hidden = true;
    }

    // 3. Update Example Subsystem VRAM Breakdown
    if (vramSamples.length > 0) {
      this.subVramCard.hidden = false;
      this.renderSubsystemVram(vramSamples);
    } else {
      this.subVramCard.hidden = true;
    }

    // 4. Update Extra Telemetry KPI Grid
    if (extraSamples.length > 0) {
      this.extraCard.hidden = false;
      this.syncExtraGrid(extraSamples);
    } else {
      this.extraCard.hidden = true;
    }

    this.lastTheme = theme;
  }

  private drawFpsChart(theme: string): void {
    const ctx = this.chartCtx;
    if (!ctx) return;
    const w = this.chartCanvas.width;
    const h = this.chartCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const isLight = theme === "alabaster";
    const accent = isLight ? "#3a5d46" : "#7ee2c4";
    const fillTop = isLight ? "rgba(58, 93, 70, 0.24)" : "rgba(126, 226, 196, 0.28)";
    const fillBottom = isLight ? "rgba(58, 93, 70, 0.01)" : "rgba(126, 226, 196, 0.01)";
    const gridColor = isLight ? "rgba(30, 38, 32, 0.11)" : "rgba(255, 255, 255, 0.10)";
    const labelColor = isLight ? "rgba(30, 38, 32, 0.48)" : "rgba(226, 234, 238, 0.44)";

    let peak = 68;
    for (let i = 0; i < this.historyCount; i++) {
      if (this.fpsHistory[i]! > peak) peak = this.fpsHistory[i]!;
    }
    const maxScale = Math.max(72, Math.ceil(peak / 15) * 15);
    const padTop = 14;
    const padBottom = 10;
    const plotH = h - padTop - padBottom;
    const yFor = (fps: number) => padTop + plotH * (1 - Math.max(0, Math.min(1, fps / maxScale)));

    // Reference dashed lines (60 FPS & 30 FPS)
    ctx.save();
    ctx.setLineDash([5, 5]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = gridColor;
    ctx.font = '600 18px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillStyle = labelColor;
    for (const ref of [60, 30]) {
      if (ref > maxScale) continue;
      const y = Math.round(yFor(ref)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      ctx.fillText(`${ref}`, 6, y - 5);
    }
    ctx.restore();

    if (this.historyCount === 0) return;

    if (this.historyCount === 1) {
      const y = yFor(this.fpsHistory[0]!);
      ctx.beginPath();
      ctx.arc(w - 8, y, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = accent;
      ctx.fill();
      return;
    }

    const count = this.historyCount;
    const startIdx = this.historyCount === HISTORY_CAPACITY ? this.historyHead : 0;
    const stepX = w / (HISTORY_CAPACITY - 1);
    const offsetX = (HISTORY_CAPACITY - count) * stepX;

    ctx.beginPath();
    let lastX = 0;
    let lastY = 0;
    for (let i = 0; i < count; i++) {
      const val = this.fpsHistory[(startIdx + i) % HISTORY_CAPACITY]!;
      const x = offsetX + i * stepX;
      const y = yFor(val);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      lastX = x;
      lastY = y;
    }

    // Area gradient fill
    ctx.save();
    ctx.lineTo(lastX, h - padBottom);
    ctx.lineTo(offsetX, h - padBottom);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, padTop, 0, h - padBottom);
    grad.addColorStop(0, fillTop);
    grad.addColorStop(1, fillBottom);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();

    // Crisp stroke
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const val = this.fpsHistory[(startIdx + i) % HISTORY_CAPACITY]!;
      const x = offsetX + i * stepX;
      const y = yFor(val);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();

    // Active endpoint dot
    ctx.beginPath();
    ctx.arc(lastX, lastY, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();
  }

  private syncPipelineChips(samples: Array<{ label: string; value: string }>): void {
    this.pipelineStripEl.hidden = samples.length === 0;
    for (const s of samples) {
      let valEl = this.pipelineChips.get(s.label);
      if (!valEl) {
        const chip = document.createElement("div");
        chip.className = "ep-perf-chip";
        const k = document.createElement("span");
        k.textContent = s.label;
        valEl = document.createElement("strong");
        chip.append(k, valEl);
        this.pipelineStripEl.append(chip);
        this.pipelineChips.set(s.label, valEl);
      }
      if (valEl.textContent !== s.value) valEl.textContent = s.value;
    }
  }

  private renderEngineMemory(mem: EngineMemoryBreakdown): void {
    const totalStr = formatMiB(mem.totalBytes);
    if (this.engineVramTotalEl.textContent !== totalStr) {
      this.engineVramTotalEl.textContent = totalStr;
    }
    const subStr = `常驻 ${formatMiB(mem.residentBytes)} · 瞬态 ${formatMiB(mem.transientBytes)}`;
    if (this.engineVramSubEl.textContent !== subStr) {
      this.engineVramSubEl.textContent = subStr;
    }

    const activeSegments = mem.segments
      .filter((s) => s.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes);
    const sumSeg = Math.max(1, activeSegments.reduce((acc, s) => acc + s.bytes, 0));

    this.engineVramBarEl.replaceChildren();
    this.engineVramLegendEl.replaceChildren();

    for (const seg of activeSegments) {
      const pct = (seg.bytes / sumSeg) * 100;
      const barSeg = document.createElement("div");
      barSeg.className = "ep-vram-seg";
      barSeg.style.width = `${Math.max(1.5, pct)}%`;
      barSeg.style.background = seg.color;
      barSeg.title = `${seg.label}: ${formatMiB(seg.bytes)} (${pct.toFixed(1)}%)`;
      this.engineVramBarEl.append(barSeg);

      const row = document.createElement("div");
      row.className = "ep-vram-row";
      row.innerHTML = `<span class="ep-vram-dot" style="background:${seg.color}"></span><span class="ep-vram-name"></span><span class="ep-vram-pct"></span><strong class="ep-vram-val"></strong>`;
      row.querySelector(".ep-vram-name")!.textContent = seg.label;
      row.querySelector(".ep-vram-pct")!.textContent = `${pct.toFixed(0)}%`;
      row.querySelector(".ep-vram-val")!.textContent = formatMiB(seg.bytes);
      this.engineVramLegendEl.append(row);
    }
  }

  private renderSubsystemVram(samples: Array<{ label: string; text: string; bytes: number }>): void {
    const totalBytes = samples.reduce((acc, s) => acc + s.bytes, 0);
    const totalStr = formatMiB(totalBytes);
    if (this.subVramTotalEl.textContent !== totalStr) {
      this.subVramTotalEl.textContent = totalStr;
    }
    const denom = Math.max(1, totalBytes);

    samples.forEach((s, idx) => {
      let entry = this.subVramRows.get(s.label);
      const color = SUBSYSTEM_COLORS[idx % SUBSYSTEM_COLORS.length]!;
      if (!entry) {
        const barSeg = document.createElement("div");
        barSeg.className = "ep-vram-seg";
        barSeg.style.background = color;
        this.subVramBarEl.append(barSeg);

        const row = document.createElement("div");
        row.className = "ep-vram-row is-with-mini";
        const dot = document.createElement("span");
        dot.className = "ep-vram-dot";
        dot.style.background = color;
        const name = document.createElement("span");
        name.className = "ep-vram-name";
        name.textContent = s.label;
        const pctEl = document.createElement("span");
        pctEl.className = "ep-vram-pct";
        const valEl = document.createElement("strong");
        valEl.className = "ep-vram-val";
        const miniTrack = document.createElement("div");
        miniTrack.className = "ep-vram-mini-track";
        const barFill = document.createElement("div");
        barFill.className = "ep-vram-mini-fill";
        barFill.style.background = color;
        miniTrack.append(barFill);
        row.append(dot, name, pctEl, valEl, miniTrack);
        this.subVramListEl.append(row);

        entry = { row, valEl, barFill, pctEl, barSeg };
        this.subVramRows.set(s.label, entry);
      }

      const pct = totalBytes > 0 ? (s.bytes / denom) * 100 : 0;
      entry.barSeg.style.width = s.bytes > 0 ? `${Math.max(2, pct)}%` : "0%";
      entry.barSeg.hidden = s.bytes <= 0;
      entry.barFill.style.width = `${Math.min(100, pct)}%`;
      const pctText = totalBytes > 0 ? `${pct.toFixed(0)}%` : "0%";
      if (entry.pctEl.textContent !== pctText) entry.pctEl.textContent = pctText;
      if (entry.valEl.textContent !== s.text) entry.valEl.textContent = s.text;
    });
  }

  private syncExtraGrid(samples: Array<{ label: string; value: string }>): void {
    for (const s of samples) {
      let valEl = this.extraCells.get(s.label);
      if (!valEl) {
        const cell = document.createElement("div");
        cell.className = "ep-perf-kpi";
        const k = document.createElement("span");
        k.textContent = s.label;
        valEl = document.createElement("strong");
        cell.append(k, valEl);
        this.extraGridEl.append(cell);
        this.extraCells.set(s.label, valEl);
      }
      if (valEl.textContent !== s.value) valEl.textContent = s.value;
    }
  }

  /** Force chart repaint on theme switch if currently visible. */
  syncTheme(theme: string): void {
    if (this.lastTheme !== theme && this.historyCount > 0) {
      this.lastTheme = theme;
      this.drawFpsChart(theme);
    }
  }
}
