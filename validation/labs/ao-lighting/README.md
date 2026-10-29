# AO lighting observations

Run GPU jobs serially from the repository root, with the full local cooked assets:

```powershell
node validation/labs/ao-lighting/scenes.mjs --scene=dungeon
node validation/labs/ao-lighting/scenes.mjs --before --scene=dungeon
node validation/labs/ao-lighting/scenes.mjs --scene=living-room
node validation/labs/ao-lighting/scenes.mjs --before --scene=living-room
```

Artifacts live in `.local/validation/ao-lighting/scenes/{before,after}`. Preserve
failed reports before rerunning the same scene. The execution authority is
`docs/next-execution/eengine-ao-lighting-consumption-execution-2026-10.md`.

The lab launches its own Vite server and isolated Chrome profile. It reads actual
Surface/SSSR HDR, checks component sums and AO isolation, and captures the final
FSR3 combination. Diagnostic transitions wait for GPU completion, not just
submitted-frame notifications. Camera, material publication and pre-exposure
are recorded and must match across each lobe sum. The full-scene material probe
is explicitly authored before publication and defaults to zero; normal cost
runs reload without that authoring. No geometry or texture work is removed.

Equal-depth overlapping triangles can exchange raster winners across frames.
The lab therefore reads the real VisibilityKey, depth and complete MeshletWork
queue. Component sums and direct/emissive isolation compare only the same
primitive/instance/geometry/meshlet/material/profile and depth; queue slots are
decoded, never treated as stable identity or hashed. Changed winners are counted
explicitly. Raw full-frame/region differences still include every pixel. A
same-winner numerical failure remains a failure with the original precision
bound; no rendering work or asset is removed to make the comparison pass.

`--before` is cost-only: the validation server substitutes the two native shader
generator modules from `3b4c1822`. It does not edit the worktree or add a renderer
backend. Everything else uses the current host and scene. This isolates the
shader-consumption change, not an entire historical renderer build. The baseline
also predates the no-local-light emissive fix, so do not attribute every timing
difference to AO ALU alone.

`costs.mjs` sums actual timestamps per frame and separates SSSR dispatch
occurrences according to `SssrRuntime.encode`. It rejects incomplete mappings.
Raw clocks/temperatures are retained; these unlocked observations are not a
formal performance qualification or a speedup claim.

Missing assets, shader errors, HTTP errors, failed assertions and failed disposal
fail the run. An absent living-room package is not a passed or unsupported case;
restore the genuine source/package, never substitute a smaller scene.
