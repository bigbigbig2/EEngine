# Sponza Integrated

Complete original Khronos Sponza on the production EEngine Renderer. Bistro
defaults are reused: Stable PCF VSM, Ultra XeGTAO/3 denoise, Kitchen Balanced
SSSR, Physical Sky, fixed exposure 5, FSR3 Native AA/jitter at scale 1. Bloom is
off. Production GI (scheme S, `globalIllumination: { enabled: true, profile:
"performance" }`) is on: a sparse voxel world (radiance cache, built in the
background, never blocking frames) plus 16 px screen probes with 36 rays,
updated 1/4 per frame, producing half-resolution irradiance D that Native
Surface reads once (bilateral upsample). Surfel GI V2 and its controls were
retired in W5. Startup controls and Restore Integrated both use the same preset
instead of overriding it with HTML defaults.
No material overrides, substitute meshes, baked light probes or extra lights.
The integrated display preset adds +1 EV after HDR reconstruction; physical
lights, GI transport and the fixed exposure 5 remain the same. The live display
exposure slider does not reload assets, reset GI or compile another pipeline.

## Run And Prepare

From `examples/`:

```powershell
yarn demo:sponza        # http://127.0.0.1:5184/integrated/sponza/index.html
yarn typecheck:sponza
yarn build:sponza
```

The already prepared source/cooked files stay local, outside Git. To reproduce:

```powershell
$env:UPSTREAM_GEOMETRY_SOURCE_DIR = "D:/Nyx-main" # your pinned Nyx checkout
# Set CXX to a usable C++20 compiler if it is not on PATH.
# If the compiler cannot use Windows TEMP, set TMP/TEMP/TMPDIR to a writable directory.
yarn cook:sponza
```

Preparation downloads ONLY the pinned model's glTF/bin/69 images and its upstream
license records. It validates every SHA256, embeds GLB losslessly, builds the
current TS/native tools, cooks fixed High + VT and publishes a hash-verified
immutable Release V2 package with `release.json` last. It requires the existing
canonical resampler, Sharp and pinned AVIF tools; it never repairs the retired
`scgi-sponza-cooked` package by relabeling its schema. `prepare.mjs --download-only`
only downloads/verifies/embeds the source. Provenance is in [SOURCE](assets/SOURCE.md),
the lock and generated `assets/scene-info.json`.

After merging the unified offline compiler, runtime and static packaging consume
Release V2 / Image Product 5. Existing local schema4 cooked files must be recooked
from the pinned source; do not relabel them. The merge does not recook assets or
renew the earlier browser, image, lifecycle or performance results.

Static builds include the complete cooked closure, not the source GLB. Local
evaluation Spark shaders are deliberately not emitted by the existing kernel
plugin. A standalone deployment must supply authorized kernel files/scope; a
successful Vite build alone is not a runnable redistribution license.

## Controls And Ownership

- Starts at 0.75 internal resolution with FSR3 and jitter (output stays at the
  canvas size; textures pick the mip of the output pixel). `?renderScale=1` starts
  native with TAA; any value in (0, 1] is accepted. The validation labs load
  `?renderScale=1` so their baselines stay at native resolution.
- WASD/arrows, drag to look, Shift sprint, Space up, F/Q down; wheel changes speed.
- Atrium starts from the reference camera; side arcade/upper gallery/full view
  are selectable. Model transforms and source scale are unchanged.
- Restore Bistro disables GI; Restore Integrated restores performance GI.
  Both use the same Renderer and shared effect settings/controllers.
  Bistro restores display compensation to 0 EV; Integrated restores +1 EV.
  Startup exposure remains the renderer-lifetime choice; restore does not
  silently replace an explicitly selected auto/fixed exposure configuration.
- Pause/step uses real submit notifications; GI world preparation rides on normal frames.
  Ready wakeups retry the last input state and do not advance controls twice.
- Release aborts IO/preparation, withdraws the Scene, joins raster/query fences,
  closes source leases, releases model handles and destroys the device owners.
- `window.sponzaDemo` exposes report/release/paused stepping/camera actions for
  independent validation; it does not select GPU work from readback.
- The GI section compares direct-only, complete lighting and resolved indirect
  light at the same display exposure. Turning GI off instead restores diffuse
  environment IBL, so that toggle is not an indirect-light subtraction test.
- Startup status distinguishes pipeline preparation, a displayed refining scene
  and a settled view. The displayed first-frame duration stops increasing after
  the first completed frame; it is separate from later texture refinement.

## Startup Pipeline Reuse

WorldRay BVH finalization publishes node/reference/payload offsets in the
existing hierarchy header. Inline tracing reads that captured publication
instead of specializing its shader for each TLAS capacity. Geometry refinement
therefore rebinds the current scene without recompiling the 160 kB GI integrator
for two changed offsets. Find and resolve pipelines also prepare concurrently.
Sampling, guiding, radial visibility, material evaluation and full-resolution
resolve retain the Balanced preset.

On the local desktop development page at 929×861, one instrumented comparison
recorded 10 integrator compilations before this fix and 1 after it. The initial
view settled at about 93 s before; afterward it first settled at about 35 s,
with subsequent texture demand settling at about 45 s. First output still took
about 19 s, including the remaining roughly 7 s integrator compilation. These
are local startup observations, not cold-cache, thermal, FPS or 1080p acceptance.
The +1 EV display adjustment is separate from the pipeline reuse optimization.

## Cost And Limits

| Item | Bound / necessary work |
| --- | --- |
| Original source | 52686624 B, 262267 triangles / 103 primitives / 25 materials / 69 images |
| Offline deployment | 1194 files / 51355199 B, fixed High; not exhaustive quality acceptance |
| Geometry capacity | 512 MiB page ceiling, 32 MiB metadata ceiling; actual committed allocation grows with demand |
| GI world | Sparse voxel radiance cache, about 24 MiB on Sponza; 4 fixed lighting passes per frame |
| GI screen | 16 px probes x 36 rays, 1/4 per frame, half-resolution D; about 17 MiB at 1080p; 6 fixed passes |
| Multi-bounce | Voxel cache feedback (previous-frame world radiance), never recursive ray bounce |
| Upload fix | Ready page credit is returned after durable artifact storage, including failure/cancellation; no added GPU work |
| Staging cache | Power-of-two classes (<2x requested bytes); at most 64 completed buffers / 32 MiB cached, active/pending work is never discarded |

The staging change bounds a previously unbounded native heap count during growing
uploads. It does not claim to resolve every D3D12 OOM, reduce actual shader time,
or guarantee 4 GB hardware. Scene withdrawal discards a queued patch only when
withdrawal submits, preserving retry on abort. No shader/algorithm simplification,
new frame submit, material quality reduction or current-frame readback control.

GI still has finite voxel resolution (light leaks on thin walls), probe noise and temporal lag.
SSSR still lacks screen-hidden information. Local-light shadows and full BLEND
are not added. Formal thermal-stable performance, full-scene path-traced truth
and cross-device/4 GB qualification remain outside this example.

## Validation

Run GPU jobs serially with the dedicated dev server:

```powershell
node validation/labs/sponza/smoke.mjs # from repository root
# Independent lifecycle rerun without repeating the already recorded full-demand warmup:
$env:SPONZA_SCOPE = "lifecycle"
$env:SPONZA_RUN = "my-lifecycle-run"
node validation/labs/sponza/smoke.mjs
```

The host records full-scene defaults, real canvas diagnostics, GI off/on,
VSM/AO/SSSR/AA/Bloom toggles, motion, 1080p/mobile resize, release/reload and cold
cancellation. Artifacts/failures remain under `.local/validation/sponza-*`.
### Historical SCGI Results (2026-11-01; Not V2 Evidence)

The following retained observations describe the retired implementation. They do
not validate the current GI. Current results and unresolved costs are in
[the GI W6 workstream](../../../docs/history/workstreams/gi-w6.md) and [performance baseline](../../../docs/performance/README.md).

- Download lock: 75 files (71 model dependencies + 4 notices), all SHA256 checked.
  Current package closure validated: 69 products / 1194 files / 51355199 B.
  Native geometry validator: one pack, 103 unique assets/instances, 493 pages,
  all 262267 source triangles. Original source and derived GLB are retained.
- `sponza-complete-demand`: original 1280x720 all-effects scene reached
  `view-settled` at about 532.1 seconds, frame 1312 observed; texturesFull,
  geometryTarget and vsmValid all true; VT missing/pending zero and 5096 resident
  pages. This slow full query/material refinement is a real limitation, not
  first-frame latency or a claim of instant SCGI convergence. First completed
  frame was about 18.9 seconds in this non-isolated run.
- Same run recorded GI on/off, availability/confidence/world, VSM visibility,
  spatial AO, SSSR raw, Gather and motion. Visual inspection finds the Bistro
  fixed exposure/lighting combination quite dark in shaded galleries, with
  visible SCGI patch/noise artifacts. No exposure, materials or light intensity
  were secretly altered to improve the screenshots. Not three.js GI parity.
- `sponza-lifecycle-closed`: 1280x720 full scene, defaults, all effect toggles,
  Gather on/off, corrected arcade/upper cameras, continuous motion, selected
  GPU pass profiling, 390x844 resize, release, fresh-page reload, and cancelling
  an actively loading manifest all passed. Errors/page/GPU arrays are empty.
  Each release returned texture ownership, geometry total bytes and resource
  accounting to zero, SCGI scene owner null. This rerun deliberately does not
  repeat or replace the separate full-demand result.
- GI on/off mean display-byte difference in that lifecycle run is 25.56/255;
  this proves visible effect consumption, not radiometric truth or a matched
  converged GI quality comparison. At the profiled 720p point accounting was
  789627729 B, cumulative peak 930468237 B; includes registered owners only,
  not driver/OS VRAM. 12 selected non-SCGI/non-query pass sums P50/P95 were
  38.59/39.14 ms in the final lifecycle run. These are not whole GPU frame time/FPS.
- Original profiling attempted full named SCGI scopes, exceeded the 512-span /
  384-query budget, and correctly returned no aggregate. The example now uses
  an explicit bounded named-pass subset excluding SCGI/query owners. Dropped
  records are not silently summed. Readback remains diagnostic only.
- **1080p resize failed** in `sponza-complete-demand`, at frame 1520, with D3D12
  `CreateCommittedResource` OOM for a transient texture. Logical accounting had
  reached 1367079745 B / cumulative peak 1415023809 B. This GTX1650Ti 4 GB desktop
  is not an admitted 1080p/full-effects guarantee; the failure remains visible,
  no renderScale/effect/model reduction was used to pass it. Cold-1080p check is
  recorded separately, not used to relabel this resize failure as fixed.
- `sponza-1080p-cold`: a fresh 1920x1080 device completed 76 all-effects frames,
  real SCGI query/transport and valid VSM/geometry, no page/GPU errors, then
  released all accounting to zero. VT was still refining, so this is NOT full
  texture-demand acceptance. Logical accounting was 1233462765 B, cumulative
  peak 1259413373 B. Named non-query pass subset P50/P95 78.75/81.52 ms (12
  samples), explicitly not the complete frame or stable performance. The
  earlier resize failure is consistent with additional transition pressure;
  exact driver allocation/root cause is not established or declared fixed.
- Initial failures are retained: missing upstream/compiler TEMP configuration;
  old reusable-content producer ready-credit leak (fixed); D3D12 native heap
  OOM during growing uploads (bounded completed staging cache, not a proof that
  all OOM is solved); queued-patch withdrawal rejection (fixed); two wrong
  gallery poses (corrected from original triangle intersections); original
  profiling-capacity failures and a dev-HMR-interrupted run (not a GPU result).
- Fresh test build; real Worker ready-credit/storage-failure/identity/abort and
  model-content contracts 20/20; staging lifetime/limit tests 3/3; targeted
  withdrawal/patch-abort contracts 2/2; shared effect/clock/calendar and pinned
  Sponza source tests 18/18 passed. Engine/all-example typechecks and final
  Sponza production build passed. Vite retains existing
  `node:module` WASM externalization and large-chunk warnings.
- One additional legacy `native-surface-perspective` oracle was attempted and
  failed: its `S1/VSM constants` fixture binds 256 B against the current 432 B
  minimum, with a separate harness HTTP 403 diagnostic. The exact report is
  `.local/sponza-native-perspective.json`. This run is NOT passed; the old
  fixture/ABI is not repaired or reintroduced as part of this example. The
  independently run full production Sponza host is the real integration result.

Machine context: NVIDIA GTX1650Ti 4 GB, Chrome156, existing user desktop/browser
left untouched; observed 81-88 C and memory pressure, no isolated clocks or
thermal-stable P50/P95 qualification. Artifacts and original failures remain
under `.local/validation/sponza-*`, compile/cook logs under `.local/sponza-*`.
The deliverable is the complete integrated example and asset closure, not
final SCGI quality, fast startup, or a passed 1080p/full-effects acceptance.

### Performance Investigation

The separate 2026-11-01 audit（原文已精简删除，见 Git `7241c20a^:docs/performance/2026-11-01-sponza-integrated-audit.md`）
measures the complete GPU frame, including SCGI/query work omitted by the
example's named-pass subset. At full demand, original 720p defaults take about
410 ms/frame on this machine, versus about 32 ms with only GI disabled. A
frozen identical-ray experiment confirms inefficient 1024-ray query batching;
it is not yet a production repair or a quality-equivalent renderer benchmark.
See [diagnostic reproduction](../../../validation/labs/sponza/README.md) for
the preserved results, failures, thermal/memory caveats and next units.
