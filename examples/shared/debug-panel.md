# Shared example parameter panels

Use `ExampleDebugPanel` with `panel.folder`, `panel.bind`, `panel.action` and
`panel.metric`; compose `mountLibraryPanel` after scene initialization.
The host/theme/binding is independent of scene choice. Engine DevTools
remains a separate diagnostics/Views UI; this module adds no effect controls to it.

All 17 runtime pages use this host. `panel-layout.ts` owns the seven ordered
directories: 场景 / 相机 / 画面输出 / 光照与环境 / 渲染效果 / 几何与可见性 /
诊断与资源. Local `panel.ts` declarations retain scene operations and startup
editing values; imperative labs compose the same directories. Mount
`mountLibraryPanel` **after** applying the scene's startup preset. It does not
write settings while mounting or reading back values. `panel-modules.ts` owns
the complete shared VSM / XeGTAO / SSSR / Surfel GI editors, validators and
per-mount preset restore. GI allocation drafts require explicit application.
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
| Surfel GI | VSM, Surfel GI |
| Weather, Transparency | VSM, SSSR (Weather initially off) |
| Bistro | VSM, XeGTAO, SSSR |
| Dungeon, Sponza | VSM, XeGTAO, SSSR, Surfel GI |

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

The shared light glass theme uses a 312px host, 13px parameter text and 24px
control rows, with smaller switches and separate widths for numeric inputs and
selects. Translucency and an 8px backdrop blur are scoped to the panel; filters
are not animated. Browser compositing cost has not been benchmarked.

`bind` supports scalar string/number/boolean drafts. `read` returns an actual
domain value; `write` validates/applies one changed field through its existing
setter. Do not bind engine objects directly, import Renderer internals, copy
an entire settings object back on every edit, or call a full report in `read`.
Use real domain defaults/validators, not another UI-owned settings store.

```ts
const panel = new ExampleDebugPanel({ title: "Example", subtitle: "Native shading" });
const gi = panel.folder("Surfel GI");
panel.bind(gi, {
  label: "Multi-bounce",
  read: () => renderer.surfelGiSettings.multiBounce,
  write: (multiBounce) => renderer.setSurfelGiSettings({ multiBounce })
});
panel.setEnabled(true); // after actual owner initialization
```

- Edits commit on Tweakpane's `change.last`; a drag sends one final value.
  Heavy grouped edits should use an explicit action and an atomic domain patch.
- Programmatic `binding.refresh()` can emit `change`. The binder guards its
  origin and never calls the setter for readback or equal values.
- One visible-only 500ms timer checks bounded scalar reads because the current
  engine does not publish all settings changes. Focused/in-progress edits are
  protected; folded groups are skipped; reopening invalidates once. There is no
  per-control monitor/listen loop or second canonical history.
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

Source: direct dependency Tweakpane 4.0.5 / type dependency @tweakpane/core 2.0.5,
MIT. Fixed upstream revision/source mapping lives in
[`docs/porting/renderer.md`](../../docs/porting/renderer.md); full notice is
[`TWEAKPANE-LICENSE.txt`](./TWEAKPANE-LICENSE.txt) and the theme's retained legal
comment. No fork or renderer algorithm is introduced. Passive UI adds no GPU
queries/readbacks/submits; DOM/layout/JS still have a cost, and no FPS improvement
is claimed without a controlled measurement.
