---
id: sponza-integrated-performance-audit-2026-11-01
state: history
verifies:
  files:
    - examples/integrated/sponza/main.ts
    - examples/integrated/sponza/preset.ts
    - engine/src/render/gi/SurfaceCacheGiSettings.ts
    - engine/src/render/gi/ScgiEstimator.ts
    - engine/src/render/gi/ScgiQueryExecution.ts
    - engine/src/shaders/scgi_query_scene.ts
    - engine/src/shaders/scgi_filter.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/gpu/GraphicsContext.ts
    - validation/labs/sponza/performance.mjs
    - validation/labs/sponza/performance-instrument.mjs
    - validation/labs/sponza/query-replay-instrument.mjs
    - validation/labs/sponza/analyze-performance.mjs
---

# Sponza Integrated Performance Investigation

## Finding

Single-digit FPS is real GPU work, predominantly SCGI software scene queries,
not the Sponza download size, a fake FPS counter, or VSM alone. The original
full-demand 1280x720 default takes about **410 ms per submitted frame**. After
only SCGI is disabled it takes about **32 ms**. These are observations on this
machine, not a general hardware qualification or a quality-equivalent comparison.

No production renderer, shader, preset, asset, sample count or render scale was
changed in this investigation. Effect toggles and batch sizing are confined to
the independent diagnostic host. The original 1080p resize OOM is not fixed.

## Method And Conditions

- GTX 1650 Ti 4 GB, Chrome 156, D3D12/WebGPU; original scene/camera at
  `[-10.25, 4.99, 0.4]`, scale 1, 1280x720. All 262267 source triangles,
  103 primitives, 25 materials and 69 source images remain present.
- Bistro VSM/Ultra AO/SSSR/FSR3 defaults, Physical Sky, fixed exposure 5;
  SCGI Balanced, K=16384, hemisphere samples=2, batch=1024, all-active,
  R=24/C=3/voxel=0.5, fixed model-center focus; Gather/Bloom off.
- Isolated headless browser/profile and independent Vite port 5194, no HMR.
  Existing user browser and demo server are untouched. GPU runs are serial.
- Full demand first reaches view-settled at about 524.85 seconds, observed at
  frame 1314. Primary/query VT demand is complete, no missing/pending pages,
  geometry target and VSM valid. This is not a GI convergence certificate.
- Each attribution variant has 12 frames without timestamps and 8 with actual
  pass-boundary timestamps. The independent 4096-entry query set covers all
  1740 default passes, not the production profiler's bounded subset. Resolution,
  scene, camera and material settings are unchanged between variants.
- GPU span is first pass start to last pass end; pass sum excludes intervening
  copies/barriers. Host encoder wall is command creation to finish, including
  async preparation, not sampled JS CPU time. Completion latency is not called
  GPU time. Per-label medians do not add exactly to the median total.
- A separate uninstrumented continuous run submits 14 frames in 5744 ms,
  about 2.44 FPS. GPU span around 408 ms independently agrees with this result.
- Warm GPU temperature is 86-87 C and thermal slowdown is active; full-default
  graphics clocks are around 1350 MHz. Device memory used is about 3.7 GB
  globally, versus 875 MiB before this browser started. No process-specific
  residency/eviction trace or controlled-clock result is claimed.

Raw evidence is local and ignored:

- `.local/validation/sponza-perf-audit-720-query4096/result.json`
- `.local/validation/sponza-perf-audit-720-query4096/result-summary.json`
- `.local/validation/sponza-perf-frozen-query-batches-closed/result.json`

## Frame Attribution

| Diagnostic configuration                   | Unprofiled elapsed/submitted ms | GPU span P50/P95 ms | Passes |
| ------------------------------------------ | ------------------------------: | ------------------: | -----: |
| Original default, full VT demand           |                          410.16 |     407.90 / 416.28 |   1740 |
| SCGI off, other defaults retained          |                           32.32 |       30.79 / 31.75 |    122 |
| SCGI + SSSR off                            |                           23.86 |       21.68 / 22.95 |    101 |
| SCGI/SSSR/AO/VSM off; Native AA retained   |                           16.05 |       14.50 / 15.82 |     55 |
| Also AA/jitter off                         |                           14.97 |       11.45 / 13.08 |     37 |
| Defaults re-enabled, 64 warm frames        |                          289.10 |     290.66 / 294.99 |   1740 |
| Same configured K/N, batch 8192 experiment |                          116.58 |     115.12 / 116.01 |    368 |
| Batch restored to 1024                     |                          318.14 |     315.08 / 319.12 |   1740 |

Disabling/reconfiguring GI changes cache history. The first baseline has about
13298 selected patches, the re-enabled baseline 8502-8652, batch8192 9074-9186,
and restored1024 9432-9513. Thus the last three rows are **not** identical-input
speedup evidence, even though configured quality is unchanged. Default cost
grows as the live cache fills; a brief cold run materially understates it.

Original fully warmed default, GPU pass sum P50 about 403.77 ms:

| Actual work                                          | GPU P50 ms | Interpretation                                                         |
| ---------------------------------------------------- | ---------: | ---------------------------------------------------------------------- |
| SCGI complete scene queries, 288 passes              |     289.28 | About 72% of pass sum; closest + shadows + accepted native materials   |
| SCGI hemisphere hits, 32 passes                      |      38.16 | Hit processing and previous-world continuation, not just ray traversal |
| Native winner shading, one pass/3 program dispatches |      18.42 | GI consumption included; without GI about 11.74 ms                     |
| SCGI spatial A1                                      |      12.38 | Full live-patch spatial reconstruction                                 |
| SCGI half-resolution lookup                          |      10.37 | Receiver-to-world reconstruction                                       |
| SSSR complete chain                                  | about 8.17 | Two lobe chains; reproject is largest at 3.71 ms                       |
| XeGTAO complete chain                                | about 3.30 | Ultra main about 2.58 ms; 3 denoise retained                           |
| FSR3 stages                                          | about 2.25 | Native AA is not the dominant cost                                     |
| VSM named stages                                     | about 1.52 | Excludes shadow sampling inside Native shading                         |

SCGI-prefixed work alone is about 366 ms. Original query split, aggregating
within each frame before taking medians: hemisphere traversal about 134.36 ms,
accepted materials 6.88 ms, shadow traversals 147.17 ms. No BVH build passes
occur in these steady samples: this is traversal, not repeated full AS builds.

### P1: The 1024-ray physical batch is severely inefficient here

`ScgiEstimator.encode` always encodes the admitted maximum number of windows:
32768 hemisphere candidates / 1024 = 32 closest batches; Physical Sky plus the
punctual candidate lane yields 64 shadow batches. GPU counts correctly prevent
inactive rays from executing, but cannot remove host encoding, count/finalize
dispatches and copies for empty windows. Two coverage routes participate in
each scene query. The whole frame has 1813 dispatches, 939 indirect dispatches,
845 unprofiled copies and 301 clears, compared with 195 dispatches without GI.

This is not simply a CPU-bound command problem. Original command encoder wall
P50 is 8.22 ms, estimator encoding 4.45 ms, finish 0.18 ms, versus 408 ms GPU.
The software traversal receives at most 16 groups of 64 rays per full batch;
after route compaction often fewer remain. Its long, divergent parent-return
TLAS/BLAS loop repeatedly gathers node/child bounds and follows serial loads.
The exact occupancy/register/cache-stall split needs native GPU tooling; no
specific register-spill or hardware occupancy percentage is asserted.

**Independent identical-input result:** capture one real production frame's
21486 hemisphere rays, native scene/VT mapping, coverage and native hit output.
Replay the same flattened dense ray prefix in batches of 1024 (21 windows) and
8192 (3 windows), alternating AB/BA for 8 rounds, excluding the first round.
VT feedback writes go to an isolated diagnostic buffer, not a production demand
queue. There is no frame advancement or material/geometry change during replay.

| Frozen full closest-query chain                 | Batch1024 | Batch8192 |
| ----------------------------------------------- | --------: | --------: |
| Median GPU time, same 21486 rays                | 113.87 ms |  27.05 ms |
| Median host encoding                            |  0.905 ms |  0.230 ms |
| Complete result words different from production |         0 |         0 |
| Native hit words different, 18819 hit rays      |         0 |         0 |

This supports roughly 76% lower time for **this frozen closest-query chain**,
not a 4.2x renderer claim, shadow proof, or fully warmed 8192 quality acceptance.
The integrated 8192 experiment still costs about 115 ms GPU: batch sizing alone
does not establish real-time performance for the requested complete effects.

Candidate cost card, not a production change: estimator private storage grows
2099600 -> 5310864 B (+3211264 B), runtime workset +802816 B; about +3.83 MiB
combined, excluding transition overlap/driver allocations. Same configured
patch/sample/coverage work; windows 32/64 -> 4/8; whole-frame dispatches
1813 -> 441, copies 845 -> 173, passes 1740 -> 368. It is the first optimization
unit to validate, before speculative cache, megakernel or quality reduction.

### P1: Balanced is all-active, not a 64-patch frame budget

`SurfaceCacheGiSettings.ts` declares both `updates: 64` and
`updateMode: "all-active"`; `surfaceCacheGiUpdateCapacity` explicitly returns
`patches` for this mode. All-active is intentional semantics, not an ignored
numeric field bug. The original steady frame selects about 13300 patches,
roughly 26600 real hemisphere rays plus valid shadow queries, every frame.

Switching to bounded64 or freezing stable GI would change update response,
transport/history behavior and quality, so neither is silently applied as a
performance fix. A genuinely cost-qualified Balanced profile is still needed.

### P2: Reconstruction remains material even after query batching

`scgi_filter::reconstruct_cascade` does up to 125 cells x 9 orientation bins
per spatial patch, and up to 27 x 9 x 3 cascades per qualified half-resolution
receiver. At 230400 half pixels the latter upper bound is about 168 million
map probes, not an assertion all probes execute. It checks lifetime, versions,
all eleven identity lanes, normal, both planes, radius and valid support.
The filter currently reads exact identity ahead of cheap geometry rejection;
the estimator continuation already has a measured geometry-first ordering.

Next candidates must preserve candidate order, arithmetic and all acceptance
conditions, with frozen-input output equality. Removing bins/cells/identity,
blurring or shortening necessary history is not a same-quality optimization.
Native GI upsampling also adds about 6.7 ms here; its four normal taps and
zero-support recovery are not captured by timing only `ScgiRenderer` stages.

### P2: Offline cook does not eliminate runtime VT encoding/refinement

The cooked deployment uses AVIF image-owner products. Runtime still decodes,
uploads owners, assembles 144x144 bordered logical pages and produces BC7/BC5/
BC4 or exact R8. It is not a fully pretranscoded GPU-native BC page package.

`VirtualTextureResidency.pump` permits four concurrent batches and places just
one logical page in each batch. Batches stay retained until frame upload is
recorded/submitted, so observed progress is roughly four logical pages per
rendered frame, even when IO workers are idle. About 5000 resident pages imply
roughly 1250 upload-bearing frames; at hundreds of milliseconds per frame this
couples texture refinement to an eight-minute GPU workload.

The final recorded decoded-owner input upload is 9810826580 B for only
104977328 B of final tight page copies, about **93x**. These are cumulative
recorded counters (aborts may count), not retained VRAM. No evictions/reloads
occur in this run. Source code uploads each logical page's complete owners,
even if neighboring pages use the same decoded image; CPU decoded-cache hits
do not eliminate repeat GPU owner upload/assembly/BC work. Receipt bytes and
provider encoded-byte counters are different layers, not additive VRAM.

Prioritize bounded multi-page admission and owner-local page batching under
the existing staging/IO/fence budgets, or explicitly design a native-BC offline
product. Raising concurrency alone without byte/lease bounds is not a fix.
This chiefly explains startup/refinement, not the settled 408 ms GPU frame.

### P2: Memory pressure and accounting are not fully represented by the panel

At the original default, registered resource accounting is about 790 MB;
`GraphicsContext.memoryEvidence().allocatedBytes` reports about 588 MB.
The latter explicitly enumerates GraphicsContext owners and omits renderer-
owned SCGI/SSSR/VSM resources, so it is not a complete GPU memory total despite
being displayed as the example memory metric. Neither is driver residency.

Largest observed working sets include VT atlas/table about 242 MB, query AS
about 106 MB, SCGI runtime banks/scratch about 63 MB, pooled buffers/textures
about 200 MB, and runtime image encoding about 51 MB. The full-resolution SSSR,
AA, field/history and resize replacement allocations are additional relevant
owners. Globally used VRAM reaches about 3.7 GB; 1080p resize has already failed
with D3D12 texture allocation OOM in the separate integration run.

No steady release leak is demonstrated: both successful performance runs
release textures, geometry and all accounted bytes to zero. Driver committed
memory, compiler/descriptor/native heap overhead, transition peaks and paging
still require process-specific allocation tracing before their fraction can
be blamed for this frame time. Thermal slowdown is a real confound, not an
explanation for a 13x effect-toggle gap under adjacent measurements.

### P2: Existing timing coverage is insufficient for diagnosis

The example samples only immediate `renderer.render()` calls. SCGI preparation
yields and the generator later resumes encoding, so the displayed 0.005 ms
render-call P50 excludes actual async work. Independent command/estimator
timing observes several milliseconds, not 0.005 ms total CPU cost.

The production example's named GPU subset explicitly excludes Scgi and
GeometryQuery owners because its profiler cannot hold 1740 pass intervals.
Its approximately 39 ms earlier subset result was never total frame time.
Keep subset labeling; add complete bounded coarse stage intervals rather than
quietly dropping queries or calling the subset GPU frame time. All independent
diagnostic readback is outside production work control.

### P3: Other effects are secondary, not free

SSSR is about 8 ms, AO about 3.3 ms, AA about 2.3 ms; VSM named scheduling is
about 1.5 ms plus in-shader sampling. Basic Native shading remains about 9.5 ms
with these effects off. Only three program dispatches are used for 25 authored
materials, so no per-material full-screen dispatch explosion is seen here.
Optimizing VSM first cannot recover hundreds of milliseconds spent in GI.

## Reference Example Is Not An Equivalent Steady Workload

The linked three.js example uses a 10x7x7 light-probe grid, bakes up to four
probes per frame at cubemapSize32, and stops baking when `bakePass > bounces`.
Normal steady rendering then samples the completed probe data. EEngine SCGI
currently continues software ray transport for its all-active cache every
frame. It is appropriate to compare scene/appearance, but not call this an
equal-work WebGL-versus-WebGPU benchmark.

Inspected source, last change revision
[`ea074ee9d4118fd31d3ab3ec6bfecf1d39e6ed98`](https://github.com/mrdoob/three.js/blob/ea074ee9d4118fd31d3ab3ec6bfecf1d39e6ed98/examples/webgl_lightprobes_sponza.html),
MIT, `createProbes/updateProbes/animate`; comparison only, no algorithm port
or adoption. Snapshot is `.local/sponza-three-reference.html`. Sponza assets
remain pinned separately by the example source lock.

## Recommended Order And Remaining Acceptance

1. Query execution/batching unit: preserve all rays, exact MASK/material/native
   hits, stable identities, finite shadows, feedback, abort/retry, retirement
   and negotiated bounds. Validate same-input closest **and shadow** workloads,
   cold/full-cache/empty work, then full-demand picture and lifecycle. Current
   frozen closest replay is strong evidence for this unit, not its closure.
2. Reconstruct/continuation/Native memory and rejection ordering: independent
   frozen-input equality/cost, no sample/footprint reduction. These remain
   tens of milliseconds after larger batches.
3. VT startup and ownership: multi-page/owner-local work with explicit byte,
   staging, IO, cancellation and publication bounds; preserve all demand.
4. Complete coarse timing and owner memory reporting, then allocation/resize
   peak tracing and cost qualification of the combined default profile.

No production performance repair, 60 FPS promise, 1080p full-demand acceptance,
controlled-clock benchmark, all-view performance matrix or multi-device result
is claimed. Existing image bias/noise/convergence issues remain separate.

## Failures And Verification

- First full warm run succeeded, then the diagnostic incorrectly requested
  8192 queries in one query set; WebGPU rejected the 4096-query maximum. The
  failure and subsequent teardown remain in `sponza-perf-audit-720`. Corrected
  diagnostic uses 4096 queries/2048 passes and fails rather than truncating.
- First frozen replay was rejected by queue-owner label classification; next
  replay used a missing explicit `writeBuffer` size and was rejected before
  execution. Both artifacts are retained, not relabeled as production failures.
  Corrected replay uses existing one-shot diagnostic ownership and five-arg
  writes, not a production submit path change.
- Complete ablation run and frozen query replay have empty page/GPU errors;
  release returns texture ownership, geometry bytes and accounting to zero.
  Raw timing/results and failures remain local; no output tolerances relaxed.
- Diagnostics are syntax-checked and formatted. No production code changed,
  so production shader/engine build and unrelated old oracles are not rerun.
  There is no claim that this investigation fixes the previously failed resize.

Reproduction commands and exact scope are in
[`validation/labs/sponza/README.md`](../../validation/labs/sponza/README.md).


后续R13-Q的实际实现、探索成本与保留失败见[执行§19.6](../implementation/eengine-scgi-reconstruction-execution-2026-10.md#196-r13-q-实施收口2026-11-02)。本历史基线不追认新实现验证，不以不同冻结ray集合当同输入A/B。
