import type { DevToolsPort, RendererControlRequest } from "../devtools/DevToolsPort.js";
import type { FrameKey } from "../devtools/FrameIdentity.js";
import type { CaptureDocument, CapturedFrame, CapturedMetricSample } from "../devtools/CaptureSchema.js";
import { frameKeyString } from "../devtools/FrameIdentity.js";
import { validateCaptureDocument } from "../devtools/CaptureValidation.js";
import { compareCaptures, type CaptureComparison } from "../devtools/CaptureCompare.js";
import { exportCaptureTraces, type CaptureTraceFile } from "../devtools/TraceExport.js";
import { streamExport, type ExportFileSink, type ExportWriteStats } from "./ExportDownload.js";

const OFFLINE_BYTES = 32 * 1024 * 1024;

const STYLE = `
@import url("https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;700&display=swap");

:host([hidden]) { display: none !important; }

:host {
  /* 基础模式：高级浅色毛玻璃 (Apple / Linear 质感) */
  --bg-panel: rgba(255, 255, 255, 0.85);
  --bg-surface: rgba(255, 255, 255, 0.92);
  --bg-card: rgba(255, 255, 255, 0.96);
  --bg-elevated: #ffffff;
  --bg-canvas-inner: #f8fafc;
  --bg-hover: rgba(15, 23, 42, 0.04);
  --bg-active: rgba(15, 23, 42, 0.08);

  --border-glass: rgba(255, 255, 255, 0.9);
  --border-subtle: rgba(15, 23, 42, 0.08);
  --border-medium: rgba(15, 23, 42, 0.14);
  --border-focus: #059669;

  --text-main: #0f172a;
  --text-muted: #475569;
  --text-subtle: #94a3b8;

  /* 渲染管线语义色彩 */
  --color-primary: #059669;
  --color-primary-bg: rgba(5, 150, 105, 0.12);
  --color-primary-glow: rgba(5, 150, 105, 0.25);
  
  --color-geometry: #2563eb;
  --color-visibility: #0891b2;
  --color-surface: #ea580c;
  --color-shadow: #9333ea;
  --color-post: #16a34a;
  --color-danger: #e11d48;
  --color-warning: #d97706;

  --shadow-panel: 0 24px 60px -12px rgba(15, 23, 42, 0.22), 0 0 0 1px rgba(255, 255, 255, 0.9);
  --shadow-card: 0 4px 16px rgba(15, 23, 42, 0.04), 0 1px 2px rgba(15, 23, 42, 0.03);
  --shadow-inset: inset 0 1px 0 rgba(255, 255, 255, 0.95);

  --scrollbar-thumb: rgba(15, 23, 42, 0.18);
  --scrollbar-thumb-hover: rgba(15, 23, 42, 0.38);

  display: flex;
  flex-direction: column;
  color: var(--text-main);
  background: var(--bg-panel);
  backdrop-filter: blur(28px) saturate(190%);
  -webkit-backdrop-filter: blur(28px) saturate(190%);
  border: 1px solid var(--border-glass);
  border-radius: 16px;
  box-shadow: var(--shadow-panel);
  font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  width: min(1100px, calc(100vw - 32px));
  max-width: calc(100vw - 32px);
  min-width: 320px;
  height: min(780px, calc(100vh - 48px));
  max-height: calc(100vh - 48px);
  overflow: hidden;
  transition: width 0.25s ease, height 0.25s ease, background 0.3s ease;
}

:host([data-theme="dark"]) {
  --bg-panel: rgba(18, 21, 27, 0.92);
  --bg-surface: rgba(24, 29, 38, 0.85);
  --bg-card: rgba(24, 29, 38, 0.95);
  --bg-elevated: #1f2530;
  --bg-canvas-inner: #0d1015;
  --bg-hover: rgba(255, 255, 255, 0.06);
  --bg-active: rgba(255, 255, 255, 0.1);

  --border-glass: rgba(255, 255, 255, 0.12);
  --border-subtle: rgba(255, 255, 255, 0.08);
  --border-medium: rgba(255, 255, 255, 0.16);
  --border-focus: #00f2c3;

  --text-main: #f1f5f9;
  --text-muted: #94a3b8;
  --text-subtle: #64748b;

  --color-primary: #00f2c3;
  --color-primary-bg: rgba(0, 242, 195, 0.15);
  --color-primary-glow: rgba(0, 242, 195, 0.35);

  --color-geometry: #38bdf8;
  --color-visibility: #06b6d4;
  --color-surface: #fb923c;
  --color-shadow: #c084fc;
  --color-post: #4ade80;
  --color-danger: #f43f5e;
  --color-warning: #eab308;

  --shadow-panel: 0 24px 60px -12px rgba(0, 0, 0, 0.75), 0 0 0 1px rgba(255, 255, 255, 0.1);
  --shadow-card: 0 4px 16px rgba(0, 0, 0, 0.25);
  --shadow-inset: inset 0 1px 0 rgba(255, 255, 255, 0.12);

  --scrollbar-thumb: rgba(255, 255, 255, 0.18);
  --scrollbar-thumb-hover: rgba(255, 255, 255, 0.35);
}

:host([minimized]) .layout,
:host([minimized]) .macro-frame-strip,
:host([minimized]) footer {
  display: none !important;
}

/* Mini HUD 监控模式：极小占用，防遮挡画面 */
:host([data-mode="mini"]) {
  width: 320px !important;
  height: auto !important;
  max-height: 290px !important;
  border-radius: 14px;
  box-shadow: 0 16px 40px -8px rgba(0, 0, 0, 0.28);
  margin-left: auto;
}
:host([data-mode="mini"]) header .toolbar select,
:host([data-mode="mini"]) header .toolbar input,
:host([data-mode="mini"]) header .toolbar details,
:host([data-mode="mini"]) header .toolbar button[data-action="Export JSON"],
:host([data-mode="mini"]) header .toolbar button[data-action="Capture"] {
  display: none !important;
}
:host([data-mode="mini"]) .macro-frame-strip {
  height: 44px;
}
:host([data-mode="mini"]) .strip-meta {
  height: 18px;
  padding: 0 10px;
  font-size: 9.5px;
}
:host([data-mode="mini"]) .strip-meta .legend {
  display: none;
}
:host([data-mode="mini"]) .strip-canvas-wrapper {
  height: 26px;
}
:host([data-mode="mini"]) .layout main {
  display: none !important;
}
:host([data-mode="mini"]) .layout aside {
  width: 100% !important;
  border-right: none;
  padding: 8px 10px;
  gap: 6px;
}
:host([data-mode="mini"]) .layout aside .controls-group,
:host([data-mode="mini"]) .layout aside .rail-container,
:host([data-mode="mini"]) .layout aside .section-title:nth-of-type(2),
:host([data-mode="mini"]) .layout aside .section-title:nth-of-type(3) {
  display: none !important;
}
:host([data-mode="mini"]) footer {
  height: 26px;
  padding: 0 10px;
  font-size: 10px;
}
:host([data-mode="mini"]) footer .footer-right .spec-chip,
:host([data-mode="mini"]) footer .footer-left .perf-chip {
  display: none;
}

/* 全局极窄半透明药丸滚动条 */
* {
  box-sizing: border-box;
  scrollbar-width: thin;
  scrollbar-color: var(--scrollbar-thumb) transparent;
}
*::-webkit-scrollbar {
  width: 5px;
  height: 5px;
}
*::-webkit-scrollbar-track {
  background: transparent;
}
*::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb);
  border-radius: 9999px;
  transition: background 0.2s ease;
}
*::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-thumb-hover);
}

/* 顶部工具栏 */
header {
  padding: 8px 16px;
  border-bottom: 1px solid var(--border-subtle);
  background: rgba(255, 255, 255, 0.45);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
  backdrop-filter: blur(12px);
}
:host([data-theme="dark"]) header {
  background: rgba(18, 21, 27, 0.6);
}

.brand {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 700;
  font-size: 14.5px;
  letter-spacing: -0.3px;
  user-select: none;
}
.brand .accent {
  color: var(--color-primary);
}
.brand .tag {
  font-family: "JetBrains Mono", Consolas, monospace;
  font-size: 10px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--color-primary-bg);
  color: var(--color-primary);
  border: 1px solid rgba(5, 150, 105, 0.25);
  margin-left: 4px;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 按钮通用 */
button, select, input {
  font-family: "Inter", sans-serif;
  font-size: 12px;
}
button {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--text-main);
  padding: 5px 12px;
  border-radius: 8px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: var(--shadow-card);
  transition: all 0.15s cubic-bezier(0.16, 1, 0.3, 1);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
}
button:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-medium);
  transform: translateY(-1px);
}
button:active:not(:disabled) {
  transform: translateY(0);
}
button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
  box-shadow: none;
}
button.primary {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: #ffffff;
  box-shadow: 0 2px 10px var(--color-primary-glow);
}
button.primary:hover:not(:disabled) {
  filter: brightness(1.08);
}

select, input {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--text-main);
  border-radius: 8px;
  padding: 5px 8px;
  outline: none;
  font-weight: 500;
}
select:focus, input:focus {
  border-color: var(--color-primary);
}

/* 宏观帧时间直方图 (Tracy Style Frame Scrubber) */
.macro-frame-strip {
  height: 84px;
  background: rgba(255, 255, 255, 0.4);
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  position: relative;
  flex-shrink: 0;
  overflow: hidden;
}
:host([data-theme="dark"]) .macro-frame-strip {
  background: rgba(14, 17, 22, 0.75);
}

.strip-meta {
  height: 24px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-family: "JetBrains Mono", Consolas, monospace;
  color: var(--text-subtle);
  border-bottom: 1px dashed var(--border-subtle);
  flex-shrink: 0;
}
.strip-meta .legend {
  display: flex;
  gap: 12px;
}
.legend-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  margin-right: 4px;
}

.strip-canvas-wrapper {
  height: 60px;
  position: relative;
  cursor: crosshair;
  overflow: hidden;
  flex-shrink: 0;
}
.hist-canvas {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  display: block;
}

/* 主内容两栏布局 */
.layout {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* 左侧控制与检查侧栏 (320px) */
aside {
  width: 320px;
  background: rgba(255, 255, 255, 0.5);
  border-right: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  flex-shrink: 0;
  padding: 12px 14px;
  gap: 8px;
}
:host([data-theme="dark"]) aside {
  background: rgba(16, 19, 25, 0.65);
}

.section-title {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--text-subtle);
  text-transform: uppercase;
  letter-spacing: 0.6px;
  margin-bottom: 1px;
}

/* 关键指标看板卡片 (Stat Cards 2x2 Grid) */
.quick-stats-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.stat-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  padding: 6px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  box-shadow: var(--shadow-card);
  box-shadow: var(--shadow-inset);
}
.stat-card .lbl {
  font-size: 10.5px;
  font-weight: 500;
  color: var(--text-muted);
}
.stat-card .val {
  font-family: "JetBrains Mono", Consolas, monospace;
  font-size: 14px;
  font-weight: 700;
  color: var(--text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.stat-card .val.highlight {
  color: var(--color-primary);
}
.stat-card .hint {
  font-size: 9.5px;
  color: var(--text-subtle);
}

/* 胶囊开关组 (统一固定 86px 宽) */
.controls-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.control-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
}
.control-label {
  color: var(--text-muted);
  font-weight: 500;
}
.pill-switch {
  display: flex;
  width: 86px;
  height: 24px;
  background: rgba(15, 23, 42, 0.06);
  border: 1px solid var(--border-subtle);
  border-radius: 9999px;
  padding: 2px;
  cursor: pointer;
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.05);
  flex-shrink: 0;
}
:host([data-theme="dark"]) .pill-switch {
  background: rgba(0, 0, 0, 0.4);
}
.pill-opt {
  flex: 1;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-muted);
  border-radius: 9999px;
  transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
}
.pill-opt.active {
  background: var(--color-primary);
  color: #ffffff;
  box-shadow: 0 2px 8px var(--color-primary-glow);
}
.pill-opt.active.off-state {
  background: var(--bg-hover);
  color: var(--text-muted);
  box-shadow: none;
}

/* 侧栏紧凑帧列表 (Frame Attempt Rail 填满剩余高度) */
.rail-container {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.rail-nav {
  display: flex;
  flex-direction: column;
  gap: 5px;
  flex-shrink: 0;
}
.rail-nav-row1 {
  display: flex;
  gap: 6px;
  align-items: center;
}
.rail-nav-row1 .follow-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
}
.rail-nav-row1 .follow-btn .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-subtle);
  transition: all 0.2s ease;
}
.rail-nav-row1 .follow-btn.active {
  background: var(--color-primary-bg);
  border-color: var(--color-primary);
  color: var(--color-primary);
  font-weight: 700;
}
.rail-nav-row1 .follow-btn.active .dot {
  background: var(--color-primary);
  box-shadow: 0 0 6px var(--color-primary);
}
.rail-nav-row1 select {
  flex: 1;
  min-width: 0;
  padding: 4px 6px;
}
.rail-nav-row2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.rail-nav-row2 button {
  width: 100%;
  padding: 4px 6px;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: center;
}

.rail {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-height: 100px;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  padding: 4px;
  background: rgba(0, 0, 0, 0.02);
}
.rail::-webkit-scrollbar {
  width: 3px;
}
.rail::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb);
  border-radius: 9999px;
}

.rail-item {
  width: 100%;
  display: flex !important;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px !important;
  border-radius: 6px;
  background: var(--bg-card) !important;
  border: 1px solid transparent !important;
  cursor: pointer;
  box-shadow: none !important;
  transform: none !important;
  transition: all 0.15s ease;
  position: relative;
  text-align: left;
}
.rail-item:hover {
  background: var(--bg-hover) !important;
  border-color: var(--border-subtle) !important;
}
.rail-item.selected {
  background: var(--color-primary-bg) !important;
  border-color: var(--color-primary) !important;
  border-left: 3px solid var(--color-primary) !important;
}
.rail-serial-tag {
  font-family: "JetBrains Mono", monospace;
  font-size: 11px;
  font-weight: 700;
  color: var(--text-main);
  background: var(--bg-hover);
  padding: 2px 5px;
  border-radius: 4px;
  flex-shrink: 0;
}
.rail-item.selected .rail-serial-tag {
  color: var(--color-primary);
  background: rgba(255, 255, 255, 0.6);
}
.rail-metrics-col {
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-family: "JetBrains Mono", monospace;
  font-size: 10px;
  line-height: 1.2;
  flex: 1;
  padding: 0 8px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.rail-metrics-col .wall {
  color: var(--text-muted);
}
.rail-metrics-col .gpu {
  color: var(--color-geometry);
  font-weight: 600;
}
.rail-item.selected .rail-metrics-col .gpu {
  color: var(--color-primary);
}
.rail-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-primary);
  flex-shrink: 0;
}
.rail-status-dot.pending {
  background: var(--color-warning);
}
.rail-status-dot.dropped {
  background: var(--color-danger);
}

/* 右侧主工作区 */
main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: rgba(255, 255, 255, 0.25);
  overflow: hidden;
}
:host([data-theme="dark"]) main {
  background: rgba(18, 21, 27, 0.4);
}

/* 标签导航栏 */
.tabs {
  height: 42px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid var(--border-subtle);
  background: rgba(255, 255, 255, 0.4);
  flex-shrink: 0;
}
:host([data-theme="dark"]) .tabs {
  background: rgba(24, 29, 38, 0.3);
}
.tabs button {
  background: transparent;
  border: none;
  box-shadow: none;
  color: var(--text-muted);
  padding: 8px 14px;
  border-radius: 8px;
  position: relative;
  font-weight: 500;
}
.tabs button:hover {
  color: var(--text-main);
  background: var(--bg-hover);
}
.tabs button.active {
  color: var(--color-primary);
  font-weight: 600;
  background: var(--color-primary-bg);
}
.tabs button.active::after {
  content: "";
  position: absolute;
  bottom: -6px;
  left: 14px;
  right: 14px;
  height: 2px;
  background: var(--color-primary);
  border-radius: 2px;
}

.content-viewport {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  box-sizing: border-box;
}

/* 通用卡片容器 */
.card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  padding: 14px 16px;
  box-shadow: var(--shadow-card);
  box-shadow: var(--shadow-inset);
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

/* 时间线卡片 */
.timeline-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  padding: 14px;
  box-shadow: var(--shadow-card);
  box-shadow: var(--shadow-inset);
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}
.timeline-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.timeline-title {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}
.timeline-legend {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11px;
  color: var(--text-muted);
}
.canvas-wrapper {
  height: 140px;
  background: var(--bg-canvas-inner);
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  position: relative;
  overflow: hidden;
  cursor: grab;
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.03);
}
.canvas-wrapper:active {
  cursor: grabbing;
}
.flame-canvas {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  display: block;
}
.timeline-hint {
  position: absolute;
  bottom: 8px;
  right: 12px;
  font-size: 10px;
  color: var(--text-subtle);
  font-family: "JetBrains Mono", monospace;
  background: rgba(255, 255, 255, 0.85);
  padding: 3px 8px;
  border-radius: 4px;
  border: 1px solid var(--border-subtle);
  pointer-events: none;
  backdrop-filter: blur(8px);
}
:host([data-theme="dark"]) .timeline-hint {
  background: rgba(18, 21, 27, 0.85);
}

/* 耗时排行榜 */
.ranking-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ranking-item {
  display: flex;
  align-items: center;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--bg-hover);
  border: 1px solid transparent;
  gap: 10px;
  cursor: pointer;
  position: relative;
  overflow: hidden;
  transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}
.ranking-item:hover {
  background: rgba(0, 0, 0, 0.05);
  border-color: var(--border-medium);
  transform: translateX(2px);
}
:host([data-theme="dark"]) .ranking-item:hover {
  background: rgba(255, 255, 255, 0.08);
}
.ranking-bar-bg {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  opacity: 0.16;
  pointer-events: none;
  transition: width 0.3s ease;
}
.ranking-order {
  font-family: "JetBrains Mono", monospace;
  font-size: 11px;
  color: var(--text-subtle);
  width: 20px;
  font-weight: 600;
  z-index: 1;
}
.ranking-name {
  flex: 1;
  font-family: "JetBrains Mono", monospace;
  font-size: 12px;
  color: var(--text-main);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  z-index: 1;
  font-weight: 500;
}
.ranking-duration {
  font-family: "JetBrains Mono", monospace;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-main);
  z-index: 1;
}
.ranking-percent {
  font-family: "JetBrains Mono", monospace;
  font-size: 11px;
  color: var(--text-muted);
  width: 44px;
  text-align: right;
  z-index: 1;
}

/* 树状结构分层折叠卡片 (Structured Accordion Tree) */
.scope-tree-container {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
details.scope-stage-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  overflow: hidden;
  box-shadow: var(--shadow-card);
}
details.scope-stage-card > summary {
  padding: 10px 14px;
  font-weight: 600;
  font-size: 12.5px;
  cursor: pointer;
  background: rgba(0, 0, 0, 0.02);
  display: flex;
  align-items: center;
  justify-content: space-between;
  list-style: none;
  user-select: none;
}
details.scope-stage-card > summary::-webkit-details-marker {
  display: none;
}
details.scope-stage-card > summary::before {
  content: "▶";
  font-size: 9px;
  margin-right: 8px;
  color: var(--text-subtle);
  transition: transform 0.2s ease;
}
details.scope-stage-card[open] > summary::before {
  transform: rotate(90deg);
}

.scope-stage-content {
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
details.scope-pass-card {
  background: var(--bg-hover);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  overflow: hidden;
}
details.scope-pass-card > summary {
  padding: 7px 10px;
  font-weight: 600;
  font-size: 11.5px;
  font-family: "JetBrains Mono", monospace;
  cursor: pointer;
  color: var(--text-muted);
  list-style: none;
}
details.scope-pass-card > summary::-webkit-details-marker {
  display: none;
}
details.scope-pass-card > summary::before {
  content: "▸";
  margin-right: 6px;
}
details.scope-pass-card[open] > summary::before {
  content: "▾";
}

.scope-item-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 8px;
  font-size: 11px;
  font-family: "JetBrains Mono", monospace;
  border-bottom: 1px solid rgba(0, 0, 0, 0.03);
}
.scope-item-row:last-child {
  border-bottom: none;
}
.scope-name-tag {
  color: var(--text-main);
  font-weight: 500;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.scope-badge {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  color: var(--text-muted);
  margin-right: 8px;
}
.scope-time-badge {
  font-weight: 700;
  color: var(--color-primary);
}

/* 调试视口卡片网格 (Debug Views Grid) */
.debug-view-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 12px;
}
.debug-view-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: var(--shadow-card);
  transition: all 0.2s ease;
  cursor: pointer;
  position: relative;
}
.debug-view-card:hover {
  border-color: var(--border-medium);
  transform: translateY(-2px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.06);
}
.debug-view-card.active {
  border-color: var(--color-primary);
  background: var(--color-primary-bg);
  box-shadow: 0 0 0 1px var(--color-primary);
}
.debug-view-card.unsupported {
  opacity: 0.55;
  cursor: not-allowed;
  filter: grayscale(0.5);
}
.debug-view-card.unsupported:hover {
  transform: none;
  box-shadow: var(--shadow-card);
}
.debug-view-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.debug-view-title {
  font-weight: 600;
  font-size: 13px;
  color: var(--text-main);
}
.debug-view-desc {
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.4;
}
.status-pill {
  padding: 2px 7px;
  border-radius: 9999px;
  font-size: 10px;
  font-weight: 600;
  font-family: "JetBrains Mono", monospace;
  text-transform: uppercase;
}
.status-pill.supported {
  background: var(--color-primary-bg);
  color: var(--color-primary);
  border: 1px solid var(--color-primary);
}
.status-pill.unsupported {
  background: rgba(148, 163, 184, 0.15);
  color: var(--text-subtle);
}

/* 数据表格样式 (自适应并防溢出) */
table {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 11.5px;
  font-family: "JetBrains Mono", Consolas, monospace;
}
th, td {
  text-align: left;
  border-bottom: 1px solid var(--border-subtle);
  padding: 7px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
th {
  color: var(--text-subtle);
  font-weight: 600;
  font-size: 11px;
}
td button {
  font: inherit;
  padding: 2px 7px;
  font-size: 11px;
}

.notice {
  padding: 8px 12px;
  border-left: 3px solid var(--color-warning);
  background: rgba(217, 119, 6, 0.08);
  border-radius: 6px;
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.4;
}

.error {
  color: var(--color-danger);
  font-weight: 600;
  font-size: 12px;
}

/* 底部状态栏 (结构化排版，消灭堆积文字) */
footer {
  height: 36px;
  padding: 0 16px;
  border-top: 1px solid var(--border-subtle);
  font: 11px "JetBrains Mono", Consolas, monospace;
  color: var(--text-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: rgba(255, 255, 255, 0.6);
  backdrop-filter: blur(12px);
  flex-shrink: 0;
  overflow: hidden;
  user-select: none;
}
:host([data-theme="dark"]) footer {
  background: rgba(14, 17, 22, 0.85);
}

.footer-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
}
.footer-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.footer-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--bg-hover);
  border: 1px solid var(--border-subtle);
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
}
.footer-chip.live-chip {
  background: var(--color-primary-bg);
  border-color: rgba(5, 150, 105, 0.2);
  color: var(--color-primary);
  font-weight: 600;
}
.footer-chip .pulse-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-primary);
  box-shadow: 0 0 6px var(--color-primary);
}
.footer-chip .val {
  font-weight: 600;
  color: var(--text-main);
}
.footer-chip.live-chip .val {
  color: var(--color-primary);
}
.footer-chip .progress-track {
  width: 32px;
  height: 4px;
  background: rgba(0, 0, 0, 0.1);
  border-radius: 2px;
  overflow: hidden;
  display: inline-block;
  margin-left: 2px;
  vertical-align: middle;
}
:host([data-theme="dark"]) .footer-chip .progress-track {
  background: rgba(255, 255, 255, 0.15);
}
.footer-chip .progress-bar {
  height: 100%;
  background: var(--color-primary);
  transition: width 0.3s ease;
}
.footer-chip.spec-chip {
  font-size: 10px;
  color: var(--text-subtle);
  border: none;
  background: transparent;
  padding: 0;
}

/* 浮动提示 */
.tooltip {
  position: fixed;
  z-index: 1000;
  background: var(--bg-card);
  border: 1px solid var(--border-medium);
  padding: 8px 12px;
  border-radius: 8px;
  box-shadow: 0 12px 30px rgba(15, 23, 42, 0.18);
  pointer-events: none;
  font-size: 11px;
  display: none;
  flex-direction: column;
  gap: 3px;
  backdrop-filter: blur(12px);
  font-family: "JetBrains Mono", monospace;
}
`;

/** Disposable view caches only. Runtime owns frames, Capture, controls and resource observations. */
export class DevToolsPanel {
  readonly element: HTMLElement;
  public onVisibilityChange?: (visible: boolean) => void;
  private readonly root: ShadowRoot;
  private readonly rail: HTMLElement;
  private readonly content: HTMLElement;
  private readonly error: HTMLElement;
  private readonly cost: HTMLElement;
  private readonly canvas = document.createElement("canvas");
  private readonly histCanvas = document.createElement("canvas");
  private readonly tooltip = document.createElement("div");

  // 左侧看板指标卡片
  private readonly statCpuVal: HTMLElement;
  private readonly statGpuVal: HTMLElement;
  private readonly statSubmitVal: HTMLElement;
  private readonly statCoverageVal: HTMLElement;

  // 底部状态栏微元素
  private readonly footerEpochChip: HTMLElement;
  private readonly footerMemoryVal: HTMLElement;
  private readonly footerMemoryProgress: HTMLElement;
  private readonly footerUiVal: HTMLElement;
  private readonly footerDropsVal: HTMLElement;
  private readonly followBtn: HTMLButtonElement;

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
  private totalViewMs = 0;
  private expanded = new Set<string>();

  // 时间轴缩放平移
  private timelineZoom = 1.0;
  private timelinePanX = 0;
  private isDraggingTimeline = false;
  private dragStartX = 0;
  private activeHighlightScopeId: string | null = null;
  private renderedScopeBoxes: Array<{
    id: string;
    name: string;
    duration: number;
    category: string;
    x: number;
    y: number;
    w: number;
    h: number;
  }> = [];

  private offline: [CaptureDocument | null, CaptureDocument | null] = [null, null];
  private comparison: CaptureComparison | null = null;
  private offlineTraces: (readonly CaptureTraceFile[])[] = [[], []];
  private comparisonOffset = 0;
  private importSequence = [0, 0];
  private exporting = false;
  private importing = false;
  private lastExport: {
    attempt: number;
    status: "running" | "succeeded" | "cancelled" | "failed";
    bytes: number;
    wallMs: number;
    sink: "file" | "blob";
    pickerMs: number | null;
    write: ExportWriteStats | null;
    error: string | null;
    observedJsHeapPeakBytes: number | null;
    totalPeakBytes: null;
  } | null = null;
  private exportAttempts = 0;

  constructor(
    container: HTMLElement,
    private readonly port: DevToolsPort
  ) {
    this.element = document.createElement("section");
    this.element.setAttribute("aria-label", "EEngine DevTools");
    this.root = this.element.attachShadow({ mode: "open" });

    // 画布与 Tooltip 初始化
    this.canvas.className = "flame-canvas";
    this.canvas.setAttribute("aria-label", "GPU native scopes timeline");
    this.histCanvas.className = "hist-canvas";
    this.histCanvas.setAttribute("aria-label", "Frame histogram scrubber");
    this.tooltip.className = "tooltip";
    this.tooltip.id = "timeline-tooltip";

    const style = document.createElement("style");
    style.textContent = STYLE;
    this.root.append(style, this.tooltip);

    // 1. 顶部 Header
    const header = this.node("header");
    const brand = this.node("div");
    brand.className = "brand";
    brand.innerHTML = `<span>EEngine</span><span class="accent">/</span><span>Tools</span><span class="tag">NEXT V4</span>`;
    header.append(brand);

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
    count.style.width = "54px";
    count.setAttribute("aria-label", "Capture frame count");

    const conditions = this.node("details");
    conditions.append(this.node("summary", "Capture conditions"));
    const fields = new Map<string, HTMLInputElement>();
    for (const id of ["device", "driver", "scene", "camera", "residency", "thermal", "warmup"] as const) {
      const input = this.node("input"),
        label = this.node("label", id + " ");
      input.setAttribute("aria-label", "Capture " + id);
      input.maxLength = 2048;
      if (id === "warmup") {
        input.type = "number";
        input.min = "0";
        input.value = "0";
      } else {
        input.placeholder = "unknown";
      }
      fields.set(id, input);
      label.append(input);
      conditions.append(label);
    }

    const captureBtn = this.button("Capture", () =>
      port.control.capture(Number(count.value), {
        warmupSuccessfulFrames: Number(fields.get("warmup")!.value),
        conditions: {
          device: fields.get("device")!.value || null,
          driver: fields.get("driver")!.value || null,
          scene: fields.get("scene")!.value || null,
          camera: fields.get("camera")!.value || null,
          residency: fields.get("residency")!.value || null,
          thermal: fields.get("thermal")!.value || null
        }
      })
    );
    captureBtn.className = "primary";

    const themeBtn = this.button("◐ Theme", () => {
      const current = this.element.getAttribute("data-theme") || "light";
      const next = current === "light" ? "dark" : "light";
      this.element.setAttribute("data-theme", next);
      this.dirty = true;
    });

    const modeBtn = this.button("🗕 Mini", () => {
      const isMini = this.getMode() === "mini";
      this.setMode(isMini ? "full" : "mini");
      modeBtn.textContent = isMini ? "🗕 Mini" : "🗖 Full";
    });
    modeBtn.title = "Toggle Mini HUD mode to prevent occluding scene";

    const hideBtn = this.button("✕", () => {
      this.setVisible(false);
    });
    hideBtn.title = "Hide DevTools (collapse to floating pill button)";

    toolbar.append(
      profile,
      count,
      conditions,
      captureBtn,
      this.button("Export JSON", () => this.download()),
      themeBtn,
      modeBtn,
      hideBtn
    );
    header.append(toolbar);
    this.root.append(header);

    // 2. 宏观帧直方图
    const histStrip = this.node("div");
    histStrip.className = "macro-frame-strip";
    const histMeta = this.node("div");
    histMeta.className = "strip-meta";
    histMeta.innerHTML = `
      <span>FRAME HISTOGRAM · CLICK TO INSPECT ATTEMPT</span>
      <div class="legend">
        <span><span class="legend-dot" style="background: var(--color-primary)"></span>&lt; 8.3ms</span>
        <span><span class="legend-dot" style="background: var(--color-geometry)"></span>8~16ms</span>
        <span><span class="legend-dot" style="background: var(--color-danger)"></span>&gt; 16.6ms (Spike)</span>
      </div>
    `;
    const histCanvasWrapper = this.node("div");
    histCanvasWrapper.className = "strip-canvas-wrapper";
    histCanvasWrapper.append(this.histCanvas);
    histStrip.append(histMeta, histCanvasWrapper);
    this.root.append(histStrip);

    this.histCanvas.onclick = (e) => this.handleHistogramClick(e);

    // 3. 主体两栏
    const layout = this.node("div");
    layout.className = "layout";

    // 3.1 左侧侧边栏 (KPI看板 + 控制开关 + 帧列表)
    const aside = this.node("aside");

    aside.append(this.node("div", "CURRENT ATTEMPT STATS"));
    const statsGrid = this.node("div");
    statsGrid.className = "quick-stats-grid";

    const createStatCard = (label: string, isHighlight = false) => {
      const card = this.node("div");
      card.className = "stat-card";
      const lbl = this.node("span", label);
      lbl.className = "lbl";
      const val = this.node("span", "—");
      val.className = isHighlight ? "val highlight" : "val";
      card.append(lbl, val);
      return { card, val };
    };

    const cpuCard = createStatCard("CPU Encode");
    const gpuCard = createStatCard("GPU Scope Sum", true);
    const subCard = createStatCard("Submission");
    const covCard = createStatCard("Coverage");

    this.statCpuVal = cpuCard.val;
    this.statGpuVal = gpuCard.val;
    this.statSubmitVal = subCard.val;
    this.statCoverageVal = covCard.val;

    statsGrid.append(cpuCard.card, gpuCard.card, subCard.card, covCard.card);
    aside.append(statsGrid);

    // 侧栏中的管线特征开关
    aside.append(this.node("div", "PIPELINE FEATURE CONTROLS"));
    const controlsContainer = this.node("div");
    controlsContainer.className = "controls-group";
    this.buildControlsList(controlsContainer);
    aside.append(controlsContainer);

    // 侧栏中的紧凑帧选择器
    aside.append(this.node("div", "FRAME ATTEMPT RAIL"));
    const railBox = this.node("div");
    railBox.className = "rail-container";

    const railNav = this.node("div");
    railNav.className = "rail-nav";

    const railNavRow1 = this.node("div");
    railNavRow1.className = "rail-nav-row1";

    this.followBtn = this.button("Follow latest", () => {
      this.follow = true;
      this.selected = null;
      this.dirty = true;
    });
    this.followBtn.className = "follow-btn active";
    this.followBtn.innerHTML = `<span class="dot"></span><span>Follow latest</span>`;
    railNavRow1.append(this.followBtn);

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
    railNavRow1.append(source);

    const railNavRow2 = this.node("div");
    railNavRow2.className = "rail-nav-row2";
    railNavRow2.append(
      this.button("Older frames", () => {
        const state = this.port.read.status();
        const capacity = this.captureOnly
          ? (state.capture?.recordedFrames ?? 0)
          : state.capacities.frameSlots;
        this.railOffset = Math.min(Math.max(0, capacity - 180), this.railOffset + 180);
        this.follow = false;
        this.dirty = true;
      }),
      this.button("Newer frames", () => {
        this.railOffset = Math.max(0, this.railOffset - 180);
        this.follow = false;
        this.dirty = true;
      })
    );

    railNav.append(railNavRow1, railNavRow2);
    this.rail = this.node("div");
    this.rail.className = "rail";
    railBox.append(railNav, this.rail);
    aside.append(railBox);

    // 3.2 右侧主内容区
    const main = this.node("main");
    const tabs = this.node("nav");
    tabs.className = "tabs";
    for (const tab of [
      "Overview",
      "Geometry",
      "Visibility",
      "Surface",
      "VSM",
      "Resources",
      "Views",
      "Compare"
    ]) {
      const btn = this.button(tab, () => {
        this.tab = tab;
        this.evidence = null;
        this.scopeOwner = null;
        this.dirty = true;
      });
      tabs.append(btn);
    }

    this.error = this.node("p");
    this.error.className = "error";
    this.error.setAttribute("role", "alert");
    this.content = this.node("div");
    this.content.className = "content-viewport";
    main.append(this.error, tabs, this.content);

    layout.append(aside, main);
    this.root.append(layout);

    // 4. 底部结构化状态栏
    this.cost = this.node("footer");

    const footerLeft = this.node("div");
    footerLeft.className = "footer-left";

    this.footerEpochChip = this.node("div");
    this.footerEpochChip.className = "footer-chip live-chip";
    this.footerEpochChip.innerHTML = `<span class="pulse-dot"></span><span>Epoch <span class="val">0</span></span>`;

    const memChip = this.node("div");
    memChip.className = "footer-chip";
    memChip.title = "TypedArray live memory reservation vs budget";
    this.footerMemoryVal = this.node("span", "0 MB / 0 MB");
    this.footerMemoryVal.className = "val";
    const progTrack = this.node("span");
    progTrack.className = "progress-track";
    this.footerMemoryProgress = this.node("span");
    this.footerMemoryProgress.className = "progress-bar";
    this.footerMemoryProgress.style.width = "0%";
    progTrack.append(this.footerMemoryProgress);
    memChip.append(this.node("span", "Store:"), this.footerMemoryVal, progTrack);

    const uiChip = this.node("div");
    uiChip.className = "footer-chip";
    uiChip.title = "Prior UI refresh query and render time (capped at 10Hz)";
    this.footerUiVal = this.node("span", "0.00 ms");
    this.footerUiVal.className = "val";
    uiChip.append(this.node("span", "UI:"), this.footerUiVal, this.node("span", "(10Hz)"));

    footerLeft.append(this.footerEpochChip, memChip, uiChip);

    const footerRight = this.node("div");
    footerRight.className = "footer-right";

    const dropChip = this.node("div");
    dropChip.className = "footer-chip";
    this.footerDropsVal = this.node("span", "0");
    this.footerDropsVal.className = "val";
    dropChip.append(this.node("span", "Drops:"), this.footerDropsVal);

    const specChip = this.node("div");
    specChip.className = "footer-chip spec-chip";
    specChip.textContent = "EEngine V4 Native";

    footerRight.append(dropChip, specChip);
    this.cost.append(footerLeft, footerRight);
    this.root.append(this.cost);
    container.append(this.element);

    // 手势事件
    this.setupTimelineGestures();

    this.unsubscribe = port.read.subscribe(() => {
      this.dirty = true;
    });
    this.timer = setInterval(() => this.refresh(), 100);
    document.addEventListener("visibilitychange", this.visibilityChanged);
    this.refresh();
  }

  private buildControlsList(container: HTMLElement): void {
    const features = [
      { id: "ao", label: "AO pipeline" },
      { id: "sssr", label: "SSSR pipeline" },
      { id: "temporal", label: "TEMPORAL pipeline" },
      { id: "hzb", label: "HZB pipeline" }
    ] as const;

    for (const feat of features) {
      const row = this.node("div");
      row.className = "control-row";
      row.append(this.node("span", feat.label));

      const pill = this.node("div");
      pill.className = "pill-switch";

      const onBtn = this.node("button", "ON");
      onBtn.className = "pill-opt active";
      onBtn.dataset.action = `${feat.label} ON`;
      onBtn.onclick = () => {
        onBtn.classList.add("active");
        onBtn.classList.remove("off-state");
        offBtn.classList.remove("active", "off-state");
        this.request({ id: feat.id, value: true });
      };

      const offBtn = this.node("button", "OFF");
      offBtn.className = "pill-opt";
      offBtn.dataset.action = `${feat.label} OFF`;
      offBtn.onclick = () => {
        offBtn.classList.add("active", "off-state");
        onBtn.classList.remove("active");
        this.request({ id: feat.id, value: false });
      };

      pill.append(onBtn, offBtn);
      row.append(pill);
      container.append(row);
    }

    const scaleRow = this.node("div");
    scaleRow.className = "control-row";
    const scaleLabel = this.node("span", "Render Scale");
    scaleLabel.className = "control-label";
    scaleRow.append(scaleLabel);

    const scalePill = this.node("div");
    scalePill.className = "pill-switch";
    const s1 = this.node("button", "1.0×");
    s1.className = "pill-opt active";
    s1.dataset.action = "Scale 1×";
    s1.onclick = () => {
      s1.classList.add("active");
      s2.classList.remove("active");
      this.request({ id: "renderScale", value: 1 });
    };
    const s2 = this.node("button", "0.75×");
    s2.className = "pill-opt";
    s2.dataset.action = "Scale 0.75×";
    s2.onclick = () => {
      s2.classList.add("active");
      s1.classList.remove("active");
      this.request({ id: "renderScale", value: 0.75 });
    };
    scalePill.append(s1, s2);
    scaleRow.append(scalePill);
    container.append(scaleRow);

    const extraRow = this.node("div");
    extraRow.style.display = "grid";
    extraRow.style.gridTemplateColumns = "1fr 1fr 1fr";
    extraRow.style.gap = "4px";
    extraRow.style.marginTop = "3px";
    const b1 = this.button("VSM 64 pages", () => this.request({ id: "vsmBudget", value: 64 }));
    b1.style.padding = "3px 2px";
    b1.style.fontSize = "10px";
    const b2 = this.button("Latency", () => this.request({ id: "admission", value: "latency" }));
    b2.style.padding = "3px 2px";
    b2.style.fontSize = "10px";
    const b3 = this.button("Throughput", () => this.request({ id: "admission", value: "throughput" }));
    b3.style.padding = "3px 2px";
    b3.style.fontSize = "10px";
    extraRow.append(b1, b2, b3);
    container.append(extraRow);
  }

  private setupTimelineGestures(): void {
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const zoomFactor = e.deltaY < 0 ? 1.15 : 0.85;
      const newZoom = Math.min(15.0, Math.max(0.5, this.timelineZoom * zoomFactor));

      this.timelinePanX = mouseX - (mouseX - this.timelinePanX) * (newZoom / this.timelineZoom);
      this.timelineZoom = newZoom;
      this.dirty = true;
    });

    this.canvas.addEventListener("mousedown", (e) => {
      this.isDraggingTimeline = true;
      this.dragStartX = e.clientX - this.timelinePanX;
    });

    window.addEventListener("mousemove", (e) => {
      if (this.isDraggingTimeline) {
        this.timelinePanX = e.clientX - this.dragStartX;
        this.dirty = true;
      }
      this.handleTimelineHover(e);
    });

    window.addEventListener("mouseup", () => {
      this.isDraggingTimeline = false;
    });
  }

  private handleTimelineHover(e: MouseEvent): void {
    if (!this.canvas.isConnected) return;
    const rect = this.canvas.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) {
      if (!this.activeHighlightScopeId) this.tooltip.style.display = "none";
      return;
    }
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let matched: (typeof this.renderedScopeBoxes)[number] | null = null;
    for (const box of this.renderedScopeBoxes) {
      if (mx >= box.x && mx <= box.x + box.w && my >= box.y && my <= box.y + box.h) {
        matched = box;
        break;
      }
    }
    if (matched) {
      this.tooltip.style.display = "flex";
      this.tooltip.style.left = e.clientX + 14 + "px";
      this.tooltip.style.top = e.clientY + 14 + "px";
      this.tooltip.innerHTML = `
        <div style="font-weight: 700; color: var(--text-main);">${matched.name}</div>
        <div style="display: flex; justify-content: space-between; gap: 12px; color: var(--text-muted);">
          <span>Duration:</span><strong style="color: var(--color-primary);">${matched.duration.toFixed(3)} ms</strong>
        </div>
        <div style="display: flex; justify-content: space-between; gap: 12px; color: var(--text-muted);">
          <span>Category:</span><span>${matched.category}</span>
        </div>
      `;
      this.activeHighlightScopeId = matched.id;
    } else {
      this.tooltip.style.display = "none";
      this.activeHighlightScopeId = null;
    }
  }

  private handleHistogramClick(e: MouseEvent): void {
    const rect = this.histCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const rows = this.port.read.frames(180, this.captureOnly, this.railOffset);
    if (!rows.length) return;
    const index = Math.min(rows.length - 1, Math.max(0, Math.floor((x / rect.width) * rows.length)));
    const chosen = rows[index];
    if (chosen) {
      this.selected = chosen.key;
      this.follow = false;
      this.dirty = true;
    }
  }

  private readonly visibilityChanged = () => {
    this.dirty = true;
  };

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.element.hidden = !visible;
    this.onVisibilityChange?.(visible);
    this.dirty = true;
  }

  setMode(mode: "full" | "mini"): void {
    if (mode === "mini") {
      this.element.setAttribute("data-mode", "mini");
    } else {
      this.element.removeAttribute("data-mode");
    }
    this.dirty = true;
  }

  getMode(): "full" | "mini" {
    return this.element.getAttribute("data-mode") === "mini" ? "mini" : "full";
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.offline = [null, null];
    this.offlineTraces = [[], []];
    this.comparison = null;
    clearInterval(this.timer);
    this.unsubscribe();
    document.removeEventListener("visibilitychange", this.visibilityChanged);
    this.element.remove();
  }

  get viewStats() {
    return {
      refreshes: this.refreshes,
      lastViewMs: this.lastViewMs,
      totalViewMs: this.totalViewMs,
      lastExport: this.lastExport
        ? { ...this.lastExport, write: this.lastExport.write ? { ...this.lastExport.write } : null }
        : null
    };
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

  private request(request: RendererControlRequest): void {
    const receipt = this.port.control.request(request);
    if (receipt.phase === "rejected") {
      throw new Error(receipt.reason ?? "Rejected");
    }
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
    this.dirty = false;
    this.refreshes++;
    const start = performance.now();

    // 更新激活 Tab 视觉
    const tabButtons = this.root.querySelectorAll(".tabs button");
    tabButtons.forEach((btn) => {
      if (btn.textContent === this.tab) btn.classList.add("active");
      else btn.classList.remove("active");
    });

    const state = this.port.read.status();
    const rows = this.port.read.frames(180, this.captureOnly, this.railOffset);

    // 绘制直方图
    this.drawHistogram(rows);

    if (this.follow && rows.length > 0) {
      this.selected = rows[rows.length - 1]!.key;
    }

    // 更新 Follow 按钮视觉
    if (this.follow) {
      this.followBtn.classList.add("active");
    } else {
      this.followBtn.classList.remove("active");
    }

    // 填充左侧微型 Rail 卡片
    this.rail.replaceChildren();
    for (const row of rows.slice().reverse()) {
      const isSelected = this.selected && frameKeyString(this.selected) === frameKeyString(row.key);
      const button = this.node("button");
      button.type = "button";
      button.className = "rail-item" + (isSelected ? " selected" : "");
      button.dataset.action = "#" + row.key.attemptSerial;
      button.onclick = () => {
        this.selected = row.key;
        this.follow = false;
        this.dirty = true;
      };

      const dotClass = row.dropped
        ? "rail-status-dot dropped"
        : row.pending
        ? "rail-status-dot pending"
        : "rail-status-dot";

      button.innerHTML = `
        <span class="rail-serial-tag">#${row.key.attemptSerial}</span>
        <div class="rail-metrics-col">
          <span class="wall">wall ${this.ms(row.attemptWallMs)}</span>
          <span class="gpu">gpu ${this.ms(row.gpuScopeSumMs)}</span>
        </div>
        <span class="${dotClass}" title="${row.dropped ? 'dropped' : row.pending ? 'pending' : 'ok'}"></span>
      `;
      this.rail.append(button);
    }

    this.content.replaceChildren();
    const needsFrame = !["Compare", "Resources", "Views"].includes(this.tab);
    const frame = needsFrame && this.selected ? this.port.read.snapshot(this.selected) : null;

    if (needsFrame && this.selected && !frame) {
      this.content.append(
        this.notice(
          "Selected frame expired from bounded Live storage. Selection is unchanged; use Capture to retain frames."
        )
      );
    }

    // 更新侧栏 KPI 看板卡片
    const selectedRow = rows.find((r) => frame && frameKeyString(r.key) === frameKeyString(frame.key));
    this.statCpuVal.textContent = this.ms(selectedRow?.attemptWallMs ?? null);
    this.statGpuVal.textContent = this.ms(selectedRow?.gpuScopeSumMs ?? null);
    this.statSubmitVal.textContent = frame ? String(frame.context.submissionSerial ?? "n/a") : "—";
    this.statCoverageVal.textContent = frame ? frame.finalization + " / " + frame.outcome : "—";

    if (this.tab === "Compare") {
      this.compareView();
    } else if (this.tab === "Views") {
      this.views();
    } else if (this.tab === "Resources") {
      this.resources();
    } else if (frame) {
      const headerTitle = this.node("h2", "Attempt " + frame.key.attemptSerial + " / epoch " + frame.key.deviceEpoch);
      headerTitle.style.margin = "0 0 4px 0";
      headerTitle.style.fontSize = "15px";
      headerTitle.style.fontWeight = "700";
      this.content.append(headerTitle);

      const config = this.port.read.configuration(frame.context.configRevision);
      const metaLine = this.node(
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
      );
      metaLine.style.fontSize = "11px";
      metaLine.style.color = "var(--text-subtle)";
      metaLine.style.margin = "0 0 10px 0";
      this.content.append(metaLine);

      if (frame.incompleteReasons.length) {
        this.content.append(this.notice(frame.incompleteReasons.join("; ")));
      }

      if (this.tab === "Overview") {
        this.timeline(frame);
      }

      const groups: Record<string, string[]> = {
        Geometry: ["geometry"],
        Visibility: ["visibility"],
        Surface: ["surface", "lighting", "gi", "temporal"],
        VSM: ["vsm"]
      };
      if (groups[this.tab]) {
        this.metrics(frame, groups[this.tab]!);
      }
    }

    // 格式化更新底部状态栏
    const reservedMb = (state.capacities.reservedTypedArrayBytes / 1048576).toFixed(1);
    const budgetMb = (state.capacities.budgetBytes / 1048576).toFixed(1);
    const pct = state.capacities.budgetBytes > 0
      ? Math.min(100, (state.capacities.reservedTypedArrayBytes / state.capacities.budgetBytes) * 100).toFixed(0)
      : "0";
    const epoch = frame ? frame.key.deviceEpoch : 0;

    this.footerEpochChip.innerHTML = `<span class="pulse-dot"></span><span>Epoch <span class="val">${epoch}</span></span>`;
    this.footerMemoryVal.textContent = `${reservedMb} MB / ${budgetMb} MB`;
    this.footerMemoryProgress.style.width = `${pct}%`;
    this.footerUiVal.textContent = `${this.lastViewMs.toFixed(2)} ms`;
    this.footerDropsVal.textContent = String(state.dropped);

    const fullCostTitle =
      "Store reserved typed arrays " +
      state.capacities.reservedTypedArrayBytes +
      " B / budget " +
      state.capacities.budgetBytes +
      " B · auxiliary drops " +
      state.dropped +
      " · prior UI query+render " +
      this.lastViewMs.toFixed(2) +
      " ms · max 10 Hz; hidden/detached: no queries/draw. Cost observations are not a performance qualification; total browser/GPU export peak unavailable.";
    this.cost.setAttribute("title", fullCostTitle);

    this.lastViewMs = performance.now() - start;
    this.totalViewMs += this.lastViewMs;
  }

  private drawHistogram(rows: ReturnType<DevToolsPort["read"]["frames"]>): void {
    const ctx = this.histCanvas.getContext("2d");
    if (!ctx) return;
    const rect = this.histCanvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (this.histCanvas.width !== targetW || this.histCanvas.height !== targetH) {
      this.histCanvas.width = targetW;
      this.histCanvas.height = targetH;
    }
    ctx.resetTransform?.();
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    if (!rows.length) return;
    const count = rows.length;
    const barWidth = w / count;

    const isDark = this.element.getAttribute("data-theme") === "dark";
    const green = isDark ? "#00f2c3" : "#059669";
    const blue = isDark ? "#38bdf8" : "#2563eb";
    const red = isDark ? "#f43f5e" : "#e11d48";

    rows.forEach((row, idx) => {
      const x0 = Math.floor(idx * barWidth);
      const x1 = Math.floor((idx + 1) * barWidth);
      const bw = Math.max(1, x1 - x0);
      const gpuMs = row.gpuScopeSumMs ?? 0;
      const barH = Math.min(h - 4, Math.max(2, (gpuMs / 16.6) * (h - 8)));
      const y = h - barH;

      let color = green;
      if (gpuMs > 16.6) color = red;
      else if (gpuMs > 8.3) color = blue;

      ctx.fillStyle = color;
      ctx.fillRect(x0, y, bw, barH);

      if (this.selected && frameKeyString(this.selected) === frameKeyString(row.key)) {
        // 柔和光柱
        ctx.fillStyle = isDark ? "rgba(56, 189, 248, 0.2)" : "rgba(37, 99, 235, 0.16)";
        ctx.fillRect(x0, 0, bw, h);

        ctx.strokeStyle = isDark ? "#38bdf8" : "#2563eb";
        ctx.lineWidth = 1.5;
        const strokeX = Math.max(0.5, Math.min(w - bw - 0.5, x0));
        ctx.strokeRect(strokeX, 1, Math.max(2, bw), h - 2);
      }
    });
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
    // 1. 时间轴卡片
    const timelineCard = this.node("div");
    timelineCard.className = "timeline-card";

    const titleRow = this.node("div");
    titleRow.className = "timeline-header";
    titleRow.innerHTML = `
      <div class="timeline-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline></svg>
        Physical GPU Work / Execution Timeline
      </div>
      <div class="timeline-legend">
        <span><span class="legend-dot" style="background: var(--color-geometry)"></span>Geometry</span>
        <span><span class="legend-dot" style="background: var(--color-visibility)"></span>Visibility</span>
        <span><span class="legend-dot" style="background: var(--color-surface)"></span>Surface</span>
        <span><span class="legend-dot" style="background: var(--color-post)"></span>Present</span>
      </div>
    `;

    const viewport = this.node("div");
    viewport.className = "canvas-wrapper";
    viewport.append(this.canvas);

    const hint = this.node("div", "Scroll: Zoom · Drag: Pan");
    hint.className = "timeline-hint";
    viewport.append(hint);

    timelineCard.append(titleRow, viewport);
    this.content.append(timelineCard);

    // 绘制 Canvas
    this.drawFlameCanvas(frame);

    // 2. 耗时排行榜 (带微进度条)
    this.renderRankings(frame);

    // 3. 详细分层树状结构
    this.renderScopeTree(frame);

    // 4. 精巧的注释
    this.content.append(
      this.notice(
        "¹ Not elapsed GPU frame time. Copies, gaps and uncovered work are excluded. Parent/child scopes are never added together. CPU/GPU clocks are not aligned. ² Includes asynchronous suspension; not CPU busy."
      )
    );
  }

  private drawFlameCanvas(frame: CapturedFrame): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    this.canvas.width = rect.width * window.devicePixelRatio;
    this.canvas.height = rect.height * window.devicePixelRatio;
    ctx.scale(window.devicePixelRatio, window.devicePixelRatio);

    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const isDark = this.element.getAttribute("data-theme") === "dark";
    const gpu = frame.timings.filter(
      (timing) => this.port.read.catalog.scope(timing.scopeId).domain === "gpu"
    );

    // 背景微网格
    ctx.strokeStyle = isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.05)";
    ctx.lineWidth = 1;
    const gridInterval = (w / 10) * this.timelineZoom;
    for (let x = this.timelinePanX % gridInterval; x < w; x += gridInterval) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    if (!gpu.length) {
      ctx.fillStyle = isDark ? "#64748b" : "#94a3b8";
      ctx.font = "12px 'JetBrains Mono', monospace";
      ctx.fillText("No available raw GPU intervals. Inspect sampling/status in the scope tree.", 20, h / 2);
      return;
    }

    const totalDuration = gpu.reduce((acc, cur) => acc + (cur.durationMs ?? 0), 0) || 1;
    let currentX = this.timelinePanX + 16;
    const availableW = (w - 32) * this.timelineZoom;
    const trackY = 28;
    const trackH = 44;

    this.renderedScopeBoxes = [];

    // 时间标尺标线
    ctx.fillStyle = isDark ? "#64748b" : "#94a3b8";
    ctx.font = "10px 'JetBrains Mono', monospace";
    ctx.fillText("0.00 ms", this.timelinePanX + 16, 16);
    ctx.fillText(totalDuration.toFixed(3) + " ms (Total)", this.timelinePanX + availableW - 70, 16);

    for (const timing of gpu) {
      const scope = this.port.read.catalog.scope(timing.scopeId);
      const boxW = Math.max(3, ((timing.durationMs ?? 0) / totalDuration) * availableW);
      const isHighlighted = this.activeHighlightScopeId === scope.name;

      let color = isDark ? "#38bdf8" : "#2563eb";
      if (scope.name.includes("Surface") || scope.name.includes("surface")) color = isDark ? "#fb923c" : "#ea580c";
      else if (scope.name.includes("Visibility") || scope.name.includes("visibility")) color = isDark ? "#06b6d4" : "#0891b2";
      else if (scope.name.includes("Present") || scope.name.includes("Background")) color = isDark ? "#4ade80" : "#16a34a";

      ctx.fillStyle = color;
      if (this.activeHighlightScopeId && !isHighlighted) ctx.globalAlpha = 0.25;
      else ctx.globalAlpha = 0.92;

      ctx.beginPath();
      ctx.roundRect(currentX, trackY, Math.max(2, boxW - 2), trackH, 4);
      ctx.fill();

      if (isHighlighted) {
        ctx.strokeStyle = isDark ? "#ffffff" : "#0f172a";
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      if (boxW > 45) {
        ctx.fillStyle = "#ffffff";
        ctx.font = "600 11px Inter, sans-serif";
        ctx.fillText(scope.name.split("/")[0] ?? scope.name, currentX + 6, trackY + 26);
      }

      this.renderedScopeBoxes.push({
        id: scope.name,
        name: scope.name,
        duration: timing.durationMs ?? 0,
        category: scope.domain + " / " + scope.role,
        x: currentX,
        y: trackY,
        w: boxW,
        h: trackH
      });

      currentX += boxW;
    }

    ctx.globalAlpha = 1.0;
  }

  private renderRankings(frame: CapturedFrame): void {
    const gpu = frame.timings.filter(
      (timing) => this.port.read.catalog.scope(timing.scopeId).domain === "gpu" && timing.status === "available"
    );
    const totalDuration = gpu.reduce((acc, cur) => acc + (cur.durationMs ?? 0), 0);
    const sorted = [...gpu].sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1)).slice(0, 5);

    const rankingCard = this.node("div");
    rankingCard.className = "card";
    rankingCard.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center;">
        <span class="section-title">Largest Measured GPU Scopes (Inclusive)</span>
        <span style="font-size: 11px; font-family: 'JetBrains Mono', monospace; color: var(--text-muted);">
          GPU SUM: ${totalDuration.toFixed(3)} ms
        </span>
      </div>
    `;

    const list = this.node("div");
    list.className = "ranking-list";

    sorted.forEach((timing, idx) => {
      const scope = this.port.read.catalog.scope(timing.scopeId);
      const percent = totalDuration > 0 ? (((timing.durationMs ?? 0) / totalDuration) * 100).toFixed(1) : "0.0";
      const item = this.node("div");
      item.className = "ranking-item";

      let color = "var(--color-geometry)";
      if (scope.name.includes("Surface") || scope.name.includes("surface")) color = "var(--color-surface)";
      else if (scope.name.includes("Visibility") || scope.name.includes("visibility")) color = "var(--color-visibility)";
      else if (scope.name.includes("Present") || scope.name.includes("Background")) color = "var(--color-post)";

      item.innerHTML = `
        <div class="ranking-bar-bg" style="width: ${percent}%; background: ${color};"></div>
        <span class="ranking-order">0${idx + 1}</span>
        <span class="ranking-name" title="${scope.name}">${scope.name}</span>
        <span class="ranking-duration">${this.ms(timing.durationMs)}</span>
        <span class="ranking-percent">${percent}%</span>
      `;

      item.onclick = () => {
        this.scopeOwner = scope.owner;
        this.dirty = true;
      };
      item.onmouseenter = () => {
        this.activeHighlightScopeId = scope.name;
        this.drawFlameCanvas(frame);
      };
      item.onmouseleave = () => {
        this.activeHighlightScopeId = null;
        this.drawFlameCanvas(frame);
      };

      list.append(item);
    });

    rankingCard.append(list);
    this.content.append(rankingCard);
  }

  private renderScopeTree(frame: CapturedFrame): void {
    const treeCard = this.node("div");
    treeCard.className = "card";
    treeCard.append(this.node("div", "DETAILED SCOPES HIERARCHY"));

    const container = this.node("div");
    container.className = "scope-tree-container";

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
      const stageCard = this.node("details");
      stageCard.className = "scope-stage-card";
      const key = "stage:" + stage;
      stageCard.open = this.expanded.has(key);
      stageCard.ontoggle = () => this.rememberExpansion(key, stageCard.open);

      const stageSummary = this.node("summary");
      stageSummary.innerHTML = `<span>${stage}</span><span style="font-size: 11px; color: var(--text-subtle);">${passes.size} passes</span>`;
      stageCard.append(stageSummary);

      const stageContent = this.node("div");
      stageContent.className = "scope-stage-content";

      for (const [pass, indices] of passes) {
        const passCard = this.node("details");
        passCard.className = "scope-pass-card";
        const closedKey = "closed-pass:" + stage + ":" + pass;
        passCard.open = !this.expanded.has(closedKey);
        passCard.ontoggle = () => this.rememberExpansion(closedKey, !passCard.open);

        const passSummary = this.node("summary");
        passSummary.innerHTML = `<span>${pass}</span><span style="font-size: 10px; color: var(--text-subtle); margin-left: 8px;">(${indices.length} scopes)</span>`;
        passCard.append(passSummary);

        indices.sort((a, b) => (frame.timings[b]!.durationMs ?? -1) - (frame.timings[a]!.durationMs ?? -1));

        for (const index of indices) {
          const timing = frame.timings[index]!,
            scope = this.port.read.catalog.scope(timing.scopeId);

          const row = this.node("div");
          row.className = "scope-item-row";

          const isGpu = scope.domain === "gpu";
          const badgeColor = isGpu ? "var(--color-primary-bg)" : "rgba(15, 23, 42, 0.05)";
          const badgeTextColor = isGpu ? "var(--color-primary)" : "var(--text-muted)";

          row.innerHTML = `
            <span class="scope-badge" style="background: ${badgeColor}; color: ${badgeTextColor}">${scope.domain}</span>
            <span class="scope-name-tag" title="${scope.name}">${scope.name} #${timing.occurrence}</span>
            <span style="color: var(--text-subtle); font-size: 10px; margin: 0 8px;">${scope.role}</span>
            <span class="scope-time-badge">${timing.status === "available" ? this.ms(timing.durationMs) : timing.status}</span>
          `;
          passCard.append(row);
        }
        stageContent.append(passCard);
      }
      stageCard.append(stageContent);
      container.append(stageCard);
    }

    treeCard.append(container);
    this.content.append(treeCard);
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
    const card = this.node("div");
    card.className = "card";
    card.append(this.node("h3", "Work evidence / source inspection"));

    if (this.scopeOwner) {
      card.append(
        this.notice(
          "Owner-related work: " +
            this.scopeOwner +
            ". Exact owner association only, not a time partition or causal proof."
        ),
        this.button("Show all evidence", () => {
          this.scopeOwner = null;
          this.dirty = true;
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
          this.dirty = true;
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
    card.append(table);
    this.content.append(card);

    if (this.evidence) {
      const sample = frame.metrics.find((sample) => sample.metricId === this.evidence);
      if (sample) {
        this.drawer(sample);
      }
    }
  }

  private drawer(sample: CapturedMetricSample): void {
    const metric = this.port.read.catalog.metrics.find((metric) => metric.id === sample.metricId)!;
    const card = this.node("div");
    card.className = "card";
    const head = this.node("div");
    head.style.display = "flex";
    head.style.justifyContent = "space-between";
    head.style.alignItems = "center";
    head.append(
      this.node("strong", metric.id + " · " + metric.origin + " / " + metric.owner),
      this.button("Close detail", () => {
        this.evidence = null;
        this.dirty = true;
      })
    );
    const pre = this.node("pre");
    pre.style.margin = "0";
    pre.style.fontSize = "11px";
    pre.style.lineHeight = "1.5";
    pre.style.color = "var(--text-muted)";
    pre.textContent = [
      metric.definition,
      "Source: " + metric.source,
      "Coverage: " + metric.coverage,
      "Status: " + sample.status + " / " + (sample.reason ?? "no failure reason"),
      "Observed host ms: " + sample.observedAtHostMs + " (observation age, not producer latency)",
      "Source identity: " + JSON.stringify(sample.source)
    ].join("\n");
    card.append(head, pre);
    this.content.append(card);
  }

  private resources(): void {
    const card = this.node("div");
    card.className = "card";
    card.append(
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
      card.append(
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
        card.append(
          this.node("p", metric.metricId + " = " + (metric.value ?? "unknown") + " · " + metric.status)
        );
      }
      if (observation.resources && observation.resources.length > 0) {
        const table = this.node("table"),
          head = this.node("tr");
        for (const title of ["Category", "Live / retired", "Bytes"]) {
          head.append(this.node("th", title));
        }
        table.append(head);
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
        card.append(table);
      }
    }
    this.content.append(card);
  }

  private views(): void {
    this.content.append(
      this.node("h2", "Debug views / capabilities"),
      this.notice(
        "Supported views add real consumers/pass/resources and alter workload. Selecting none restores normal graph; history resets. Unsupported products are not fabricated."
      )
    );

    const grid = this.node("div");
    grid.className = "debug-view-grid";

    for (const view of this.port.read.debugViews()) {
      const card = this.node("div");
      card.className = "debug-view-card";
      if (view.status === "unsupported") card.classList.add("unsupported");

      const head = this.node("div");
      head.className = "debug-view-header";

      const title = this.node("span", view.label);
      title.className = "debug-view-title";

      const pill = this.node("span", view.status);
      pill.className = "status-pill " + view.status;
      head.append(title, pill);

      const desc = this.node("div", view.reason);
      desc.className = "debug-view-desc";

      const actionBtn = this.button(view.label, () => this.request({ id: "debugView", value: view.view }));
      actionBtn.disabled = view.status === "unsupported";
      actionBtn.style.marginTop = "auto";

      card.append(head, desc, actionBtn);
      grid.append(card);
    }
    this.content.append(grid);
  }

  private async download(): Promise<void> {
    const capture = this.port.read.status().capture;
    if (!capture || (capture.state !== "finalized" && capture.state !== "partial")) {
      throw new Error("Capture has not finalized");
    }
    await this.downloadChunks("eengine-capture.json", this.port.control.exportJson());
  }

  private compareView(): void {
    this.content.append(
      this.node("h2", "Offline Compare / Trace"),
      this.notice(
        "Two explicit artifacts, at most 32 MiB JSON each; not Live history. Import/validation allocates text + parsed objects. Conditions are host attestations, not inferred. Unknown/different conditions disable deltas. Clear releases artifacts."
      )
    );
    const controls = this.node("div");
    controls.className = "toolbar";
    controls.style.margin = "10px 0";

    for (let index = 0; index < 2; index++) {
      const name = index === 0 ? "A" : "B";
      const input = this.node("input");
      input.type = "file";
      input.accept = ".json,application/json";
      input.setAttribute("aria-label", "Import Capture " + name);
      input.onchange = () =>
        this.act(async () => {
          const file = input.files?.[0];
          if (!file) {
            return;
          }
          if (file.size > OFFLINE_BYTES) {
            throw new RangeError("Offline Capture exceeds 32 MiB import capacity");
          }
          if (this.importing) {
            throw new Error("A Capture import is already running");
          }
          this.importing = true;
          try {
            const sequence = ++this.importSequence[index]!;
            const json = await file.text();
            if (this.disposed || sequence !== this.importSequence[index]) {
              return;
            }
            this.setOffline(index, validateCaptureDocument(JSON.parse(json), { maxBytes: OFFLINE_BYTES }));
          } finally {
            this.importing = false;
          }
        });
      controls.append(
        this.node("label", "Import " + name),
        input,
        this.button("Retained Capture → " + name, () => {
          ++this.importSequence[index]!;
          this.setOffline(
            index,
            validateCaptureDocument(this.port.read.capture(OFFLINE_BYTES), { maxBytes: OFFLINE_BYTES })
          );
        })
      );
      const artifact = this.offline[index];
      if (artifact) {
        controls.append(
          this.node("small", name + ": " + artifact.frames.length + " frames / " + artifact.capture.state)
        );
        const files = this.offlineTraces[index]!;
        const select = this.node("select");
        select.setAttribute("aria-label", "Trace clock " + name);
        for (const [i, file] of files.entries()) {
          const option = this.node("option", file.fileName + " / " + file.clockDomain);
          option.value = String(i);
          select.append(option);
        }
        controls.append(
          select,
          this.button("Export trace " + name, async () => {
            const file = files[Number(select.value)]!;
            await this.downloadChunks(file.fileName, file.chunks());
          })
        );
      }
    }
    controls.append(
      this.button("Compare A → B", () => {
        const [baseline, candidate] = this.offline;
        if (!baseline || !candidate) {
          throw new Error("Select or import two terminal Captures first");
        }
        this.comparison = compareCaptures(baseline, candidate, { maxBytes: OFFLINE_BYTES });
        this.comparisonOffset = 0;
      }),
      this.button("Clear offline artifacts", () => {
        this.importSequence = this.importSequence.map((value) => value + 1);
        this.offline = [null, null];
        this.offlineTraces = [[], []];
        this.comparison = null;
      })
    );
    this.content.append(controls);

    const comparison = this.comparison;
    if (!comparison) {
      return;
    }
    this.content.append(this.notice(comparison.note));
    for (const condition of comparison.conditions) {
      const detail = this.node("details");
      detail.append(
        this.node("summary", condition.name + ": " + condition.status),
        this.node("p", "A " + condition.baseline),
        this.node("p", "B " + condition.candidate)
      );
      this.content.append(detail);
    }
    this.content.append(
      this.button("Previous comparison rows", () => {
        this.comparisonOffset = Math.max(0, this.comparisonOffset - 60);
      }),
      this.button("Next comparison rows", () => {
        this.comparisonOffset = Math.min(
          Math.max(0, comparison.rows.length - 60),
          this.comparisonOffset + 60
        );
      }),
      this.button("Export comparison", () =>
        this.downloadChunks("eengine-compare.json", [JSON.stringify(comparison)])
      )
    );
    for (const row of comparison.rows.slice(this.comparisonOffset, this.comparisonOffset + 60)) {
      const detail = this.node("details");
      const base = row.baseline.distribution,
        next = row.candidate.distribution;
      detail.append(
        this.node(
          "summary",
          row.label +
            " / " +
            row.unit +
            " · p95 " +
            (base?.p95 ?? "missing") +
            " → " +
            (next?.p95 ?? "missing") +
            " · delta " +
            (row.delta?.p95 ?? "unavailable")
        ),
        this.node("pre", JSON.stringify(row, null, 2))
      );
      this.content.append(detail);
    }
  }

  private setOffline(index: number, artifact: CaptureDocument): void {
    const traces = exportCaptureTraces(artifact, { maxBytes: OFFLINE_BYTES });
    this.offline[index] = artifact;
    this.offlineTraces[index] = traces;
    this.comparison = null;
  }

  private async downloadChunks(fileName: string, chunks: Iterable<string>): Promise<void> {
    if (this.exporting) {
      throw new Error("An export is already running");
    }
    this.exporting = true;
    try {
      await this.writeDownload(fileName, chunks);
    } finally {
      this.exporting = false;
    }
  }

  private async writeDownload(fileName: string, chunks: Iterable<string>): Promise<void> {
    const start = performance.now();
    let heapPeak: number | null = null;
    const observeHeap = () => {
      const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      if (memory && Number.isFinite(memory.usedJSHeapSize)) {
        heapPeak = Math.max(heapPeak ?? 0, memory.usedJSHeapSize);
      }
    };
    observeHeap();
    const picker = (
      window as Window & {
        showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
          createWritable(): Promise<ExportFileSink>;
        }>;
      }
    ).showSaveFilePicker;
    const useFile = Boolean(picker && navigator.userActivation?.isActive);
    const attempt = {
      attempt: ++this.exportAttempts,
      status: "running" as "running" | "succeeded" | "cancelled" | "failed",
      bytes: 0,
      wallMs: 0,
      sink: useFile ? ("file" as const) : ("blob" as const),
      pickerMs: null as number | null,
      write: null as ExportWriteStats | null,
      error: null as string | null,
      observedJsHeapPeakBytes: heapPeak,
      totalPeakBytes: null
    };
    this.lastExport = attempt;
    try {
      if (useFile) {
        const file = await picker!.call(window, { suggestedName: fileName });
        attempt.pickerMs = performance.now() - start;
        if (this.disposed) {
          throw new Error("DevTools disposed during file selection");
        }
        const sink = await file.createWritable();
        attempt.write = await streamExport(chunks, sink, () => this.disposed, observeHeap);
        attempt.bytes = attempt.write.bytes;
      } else {
        const parts: string[] = [];
        for (const chunk of chunks) {
          parts.push(chunk);
          observeHeap();
        }
        const blob = new Blob(parts, { type: "application/json" });
        observeHeap();
        const url = URL.createObjectURL(blob),
          link = this.node("a");
        link.href = url;
        link.download = fileName;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        attempt.bytes = blob.size;
      }
      attempt.status = "succeeded";
      attempt.wallMs = performance.now() - start;
      this.error.textContent =
        "Export " +
        attempt.sink +
        " " +
        attempt.bytes +
        " B / " +
        attempt.wallMs.toFixed(2) +
        " ms; picker " +
        (attempt.pickerMs?.toFixed(2) ?? "n/a") +
        " ms. Observed JS heap is whole-page sampling, not total browser/GPU peak.";
    } catch (error) {
      attempt.status =
        error instanceof DOMException && error.name === "AbortError" && attempt.pickerMs === null
          ? "cancelled"
          : "failed";
      attempt.error = error instanceof Error ? error.name + ": " + error.message : String(error);
      if (attempt.status === "cancelled") {
        this.error.textContent = "Export cancelled; no Blob fallback or successful result.";
        return;
      }
      throw error;
    } finally {
      attempt.wallMs = performance.now() - start;
      attempt.observedJsHeapPeakBytes = heapPeak;
    }
  }
}

export function mountDevTools(container: HTMLElement, port: DevToolsPort): DevToolsPanel {
  return new DevToolsPanel(container, port);
}
