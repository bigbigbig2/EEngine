# Sponza Diagnostics

These hosts use an isolated Chrome/profile and independent Vite server. They
do not attach to the user's browser, alter presets on disk or select production
work from readback. Run GPU jobs serially from the repository root.

## Integration

```powershell
node validation/labs/sponza/smoke.mjs
```

See the example README for full-demand/lifecycle scopes and original failures.

## Complete Performance Attribution

```powershell
$env:SPONZA_RUN = "my-720-audit"
$env:SPONZA_WIDTH = "1280"
$env:SPONZA_QUERY_REPLAY = "0"
node validation/labs/sponza/performance.mjs
node validation/labs/sponza/analyze-performance.mjs .local/validation/sponza-perf-my-720-audit/result.json
```

Allow about 10 minutes on the measured GTX1650Ti for full texture demand and
the effect matrix. The original complete scene/default is warmed first; 12
untimestamped frames and 8 fully timestamped frames are saved per variant.
The independent 4096-query set holds up to 2048 actual passes and rejects
overflow. SCGI/query stages are included. The production named-pass profiler
is not used for total-frame attribution.

Output under `.local/validation/sponza-perf-<run>/` contains raw per-pass and
host timings, reports, memory/thermal telemetry, release and a baseline PNG.
The analyzer produces `result-summary.json` without changing the raw evidence.

Effect ablation is diagnosis, not a quality-equivalent optimization. GI toggle
and batch changes reset/reconfigure cache history, so those cross-frame
comparisons are not an identical-input proof. Thermal/driver/desktop state is
recorded, not controlled. No 1080p/full-demand promise; earlier resize OOM stays
in the integration artifacts.

## Frozen Closest-Query Batch Comparison

```powershell
$env:SPONZA_RUN = "my-frozen-query"
$env:SPONZA_WIDTH = "1280"
$env:SPONZA_QUERY_REPLAY = "1"
node validation/labs/sponza/performance.mjs
```

After a short 130-frame warmup, capture every real hemisphere ray and its full
production closest-query/native-material output from one frame. Replay the
same dense ray prefix with batch1024 and batch8192 in alternating AB/BA order
for 8 rounds. No frames advance during replay, and an isolated feedback buffer
prevents replay from changing VT demand. Compare every result word and all 24
native-hit words for actual hits bit-for-bit with production. Failed identity,
coverage, material, result or lifecycle assertions are not tolerated.

`queryReplay.samples` records full query-chain GPU intervals, not the extra
frozen-ray/result-copy work. Ignore the first round for warm median. This is
closest-query execution only: not a shadow-query proof, all-GI numerical proof,
full-demand benchmark, renderer speedup claim or production implementation.
Temporary debug copies/readback/one-shot submits exist only in this diagnostic.

For the execution-architecture investigation, set
`$env:SPONZA_QUERY_DIAGNOSTICS = "1"` with replay enabled. It compares
1024/8192/32768 capacities and records all windows' routed-ray, node-loop,
triangle and coverage counters plus AS shard/route/bin inventory. Diagnostic
atomics are enabled equally in all variants; their timings are not interchangeable
with counter-disabled runs. Node-loop counts include parent revisits, not unique
nodes. See `sponza-perf-execution-review-rays` for the recorded run.

The dated investigation, measured numbers, source locations and remaining
optimization units are in
[`docs/performance/2026-11-01-sponza-integrated-audit.md`](../../../docs/performance/2026-11-01-sponza-integrated-audit.md).


## R13-S frozen support candidates

Use the same isolated host (GPU jobs serial):

```powershell
$env:SPONZA_RUN = "r13-s-support-replay"
$env:SPONZA_SUPPORT_REPLAY = "1"
$env:SPONZA_SUPPORT_MATRIX = "1"
node validation/labs/sponza/performance.mjs
```

`support-replay-instrument.mjs` captures actual stage inputs and compares original
ordered search, production occupancy, 96B hot layout and cooperative complete LDS
neighborhood candidates. No renderer backend/profile flag is installed. Each
candidate includes its producer; replay resets and readback are outside timing.
All field/scratch/control/world u32 outputs are compared, transport arena likewise.
The density labels mean cleared map, half of original cells cleared, original map,
and a fully populated synthetic stress map; they are not reduced production quality
or a claim that the original has 100% cell occupancy. `fullMatrix` can be omitted
for the original-input-only repeat. Native/VT immutable publications remain retained;
readback never controls production GPU work. Failed runs are not passing evidence.

Current decisions and numbers live only in the SCGI execution record section19.7.
Hot layout and cooperative candidates lose and remain diagnostic-only; production
has no alternate search backend. Default full-performance runs may set
`SPONZA_R13_Q=1` to measure only the unchanged all-effects combination (despite the
historical variable name), without running effect-off attribution experiments.
