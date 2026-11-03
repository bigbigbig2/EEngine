# Shared example parameter panels

Use `ExampleDebugPanel` with `panel.folder`, `panel.bind`, `panel.action` and
`panel.metric`; compose `addSurfelGiControls` / `addPhysicalSkyControls` where
needed. The host/theme/binding is independent of scene choice. Engine DevTools
remains a separate diagnostics/Views UI; this module adds no effect controls to it.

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
- Use `setCollapsed`, `setVisible`, and `dispose` rather than CSS-only hiding.
  Background visibility stops the scheduler. Detach is noticed at the next tick
  without reading settings; reattach through `setVisible(true)` or remount.
  A removed panel must still be disposed to release DOM/event ownership.
- `action` prevents duplicate in-flight clicks. Async work must check current
  scene/renderer identity before publishing its result. Already submitted GPU
  work still completes normally; hidden/disposed UI does not control GPU drains.
- `metric` is only for cheap current scalars. Detailed GPU counters, exposure,
  resource snapshots, JSON and capture are explicit actions. Capture missing
  timestamps are unavailable samples, not zero milliseconds.

Source: direct dependency Tweakpane 4.0.5 / type dependency @tweakpane/core 2.0.5,
MIT. Fixed upstream revision/source mapping lives in
[`docs/porting/renderer.md`](../../docs/porting/renderer.md); full notice is
[`TWEAKPANE-LICENSE.txt`](./TWEAKPANE-LICENSE.txt) and the theme's retained legal
comment. No fork or renderer algorithm is introduced. Passive UI adds no GPU
queries/readbacks/submits; DOM/layout/JS still have a cost, and no FPS improvement
is claimed without a controlled measurement.
