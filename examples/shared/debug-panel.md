# Shared example parameter panels

Use `ExampleDebugPanel` with `panel.folder`, `panel.bind`, `panel.action` and
`panel.metric`; compose `mountLibraryPanel` after scene initialization.
The host/theme/binding is independent of scene choice. Engine DevTools
remains a separate diagnostics/Views UI; this module adds no effect controls to it.

All 16 runtime pages use this zero-dependency native DOM host. `panel-layout.ts`
owns the eight ordered orthogonal categories: 场景 / 相机 / 环境 / 光照 / 后处理 /
几何 / 性能 / 诊断 (rendered as a left-side vertical icon rail, auto-hiding empty categories).
Local `panel.ts` declarations retain scene operations and startup editing values;
imperative labs compose the same directories. Mount `mountLibraryPanel` **after**
applying the scene's startup preset. It does not write settings while mounting or
reading back values. `panel-modules.ts` owns the complete shared VSM (directional + local light + foliage/WPO + paging diagnostics), BendSSS Contact Shadows (`auto | on | off` + tuning), XeGTAO, SSSR and GI editors, live header status badges, validators and per-mount preset restore. On non-baseline examples, all lighting effects are mounted uniformly in collapsed A5-compliant sections (0 Pass / 0 B when disabled, hot-toggleable at runtime without recreating a second editor state store). `weather-controls.ts` and `post-process-controls.ts` own the layered core + collapsed-advanced controls for `环境` (including astronomy ephemeris) and `后处理` (with automatic `autoExposureEnabled` detection, runtime AE metering policy controls, single EV offset, and FSR3-aware RCAS gating). `panel-runtime.ts` also owns camera preset bookmarks under `相机`, two-phase HZB & impostor thresholds under `几何`, and live categorized debug views under `诊断`. `modules/sky-weather-showcase` serves as the reference baseline example.
`example-control-definitions.ts` shares scalar metadata,
`example-control-choices.ts` installs supported debug choices, and the AO/SSSR/VSM
helpers connect changed fields to their real owners. Page-specific scene actions,
assets and rendering policy stay in each example. There is no hidden HTML form
or synthetic DOM-event compatibility layer.

Module membership (default enablement remains authored by each scene):

| Examples | Shared effect modules |
| --- | --- |
| Hello Cube, Hello HDR, Forest, Zorah | none; existing baseline retained |
| Sky, Virtual Texture, VT Terrain, VSM Lab | VSM |
| Living Room | XeGTAO, SSSR (initially off) |
| XeGTAO Dungeon | XeGTAO |
| SSSR Kitchen | SSSR |
| Weather, Transparency | VSM, SSSR (Weather initially off) |
| Bistro | VSM, XeGTAO, SSSR |
| Dungeon, Sponza | VSM, XeGTAO, SSSR, GI |

Physical sky controls preserve scene angle conventions via explicit scene ports.
Renderer/VSM/GI observations share the diagnostics directory. The actual engine
view registry filters unsupported choices; native-baseline locks and absent
modules are described explicitly. Both VT examples use
`virtual-texture-inspector.ts`; its preview is optional, and Terrain preserves
its existing initially visible preview. `panel-frame-control.ts` gates ordinary
host rendering: one-step admission is consumed by a submitted frame, not RAF.
No extra submit or effect owner is introduced.

Verification for the seven-directory migration (2026-11-15): library TypeScript
check, the Hello Cube production build, 18 targeted owner/layout/preset tests,
representative real-browser module and integrated-page mounting, PCSS field
editing, GI pause/single-submit/release, and the VT Terrain mode/atlas/two-size
browser regression passed. Mounting is not an all-pixel quality assertion.
The all-library release build bundled source but failed copying the absent local
Zorah `release.json`; its browser asset path also reported a metadata
status/encoding mismatch before shared-module mounting. Forest's initial file
selection and seven roots were inspected without loading a new 100k model.
These asset/run limitations are not passing renderer or performance evidence.

The shared panel uses a 416px left-docked floating smoked-glass host (collapsible
to its 68px vertical icon rail) with an icon-only Sun/Moon dual-theme toggle
(`烟熏暗玻璃` / `暖白工作室`, persisted in `localStorage` and synced live with
`DevToolsPanel`), custom body-portaled frosted-glass dropdown popovers with
auto-flip & keyboard navigation, precision sliders with label-drag scrubbing and
dirty-value reset, a dedicated zero-rAF `性能` telemetry monitor (2 Hz FPS area
sparkline, GPU/subsystem VRAM stacked charts and categorized status KPIs), and an
integrated `EEngine DevTools` toggle inside `诊断` (no floating corner button).
`contain: layout style` and `blur(22px)` keep compositing bounded.

`bind` supports scalar string/number/boolean drafts. `read` returns an actual
domain value; `write` validates/applies one changed field through its existing
setter. Do not bind engine objects directly, import Renderer internals, copy
an entire settings object back on every edit, or call a full report in `read`.
Use real domain defaults/validators, not another UI-owned settings store.

```ts
const panel = new ExampleDebugPanel({ title: "Example", subtitle: "Native shading" });
const gi = panel.folder("GI");
panel.bind(gi, {
  label: "启用",
  read: () => renderer.globalIlluminationSettings.enabled,
  write: (enabled) => renderer.setGlobalIlluminationSettings({ enabled })
});
panel.setEnabled(true); // after actual owner initialization
```

- Edits commit at gesture end (slider pointerup / text blur or Enter / dropdown
  selection); a drag sends one final value. Heavy grouped edits should use an
  explicit action and an atomic domain patch.
- Programmatic `binding.refresh()` never triggers a write-back setter for readback
  or equal values (`Object.is`).
- One visible-only 500ms timer checks bounded scalar reads because the current
  engine does not publish all settings changes. Focused/in-progress edits are
  protected; inactive category tabs and folded sections are skipped; switching
  tabs or reopening invalidates once. There is no per-control monitor/listen loop
  or second canonical history.
- A rejected setter keeps its actual value and displays the reason. Deferred
  engine application is not presented as GPU completion. Controls that require
  submission receipts must use the existing typed control port.
- Authoritative numeric values outside an editor's bounds are displayed as-is,
  with a tooltip. The editor does not silently claim its clipped bound is the
  engine's actual value. Per-mount metadata/choice copies isolate availability.
- Use `setCollapsed`, `setVisible`, and `dispose` rather than CSS-only hiding.
  Background visibility stops the scheduler. Detach is noticed at the next tick
  without reading settings; reattach through `setVisible(true)` or remount.
  A removed panel must still be disposed to release DOM/event ownership.
- `action` prevents duplicate in-flight clicks. Async work must check current
  scene/renderer identity before publishing its result. Already submitted GPU
  work still completes normally; hidden/disposed UI does not control GPU drains.
- `metric` is only for cheap current scalars. Detailed GPU counters, exposure,
  resource snapshots, JSON and capture must stay out of scalar readback. Integrated
  pages refresh full CPU reports only inside the expanded Diagnostics group,
  at most once per two seconds; smaller labs use one second. GPU readbacks/capture
  remain explicit actions. Missing timestamps are unavailable samples, not zero
  milliseconds. Submitted FPS uses `Renderer.frame_count`, never RAF ticks.

For declarative pages, `connect(key, {read, write})` binds one field;
`observe(key, read)` can reuse an existing semantic `onChange` callback. Install
`observeRendererControls` after the page has applied its startup preset, so
intermediate Renderer defaults cannot overwrite the authored configuration.
`set` is a programmatic update, not a synthetic DOM event. Synchronous preset
actions batch secondary writes, expose editing drafts only while applying them,
and skip setters already applied by the preset. Reset/validation and temporal
history policy remain with the domain setters. Do not retain a batch across an
`await`; async actions must validate their owner identity after awaiting.

`watch` and `status` follow their control's folder visibility. `text` caches
scalars without invalidating on each frame; the shared refresh flushes only
changed visible outputs. Availability such as capture readiness needs a cheap
watch in its own control group, not a side effect of opening Diagnostics.
Dispose removes all refresh/event ownership and pending UI registries, including
when one cleanup fails. Scalar report data may remain for terminal export;
renderer callbacks and detached output nodes are released.

Implementation: zero-dependency native TypeScript DOM + CSS in `debug-panel.ts` /
`debug-panel.css` (Tweakpane and Lucide removed). Passive UI adds no GPU
queries/readbacks/submits; DOM/layout/compositing still have a cost, and no FPS
improvement is claimed without a controlled measurement.
