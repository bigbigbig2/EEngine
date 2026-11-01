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

## R13-I Complete Integration Comparison

```powershell
$env:SPONZA_R13_I = "1"
$env:SPONZA_QUERY_REPLAY = "0"
$env:SPONZA_RUN = "candidate"
$env:SPONZA_MULTI_VIEW = "1"
node validation/labs/sponza/performance.mjs
# A separate browser run loads all modified engine modules from this fixed pin.
$env:SPONZA_BASELINE = "b17b0fe5"
$env:SPONZA_RUN = "baseline"
Remove-Item Env:SPONZA_MULTI_VIEW -ErrorAction SilentlyContinue
node validation/labs/sponza/performance.mjs
Remove-Item Env:SPONZA_BASELINE -ErrorAction SilentlyContinue
node validation/labs/sponza/compare-integrated.mjs <baseline-result.json> <candidate-result.json>
```

Use interleaved A/B/B/A runs, never concurrent GPU jobs. Full original texture
demand must settle before 192 soak frames and four 32-frame measurement blocks.
The two timestamp markers bracket the complete command, including copies and
all SCGI work, using 2 queries/16 bytes rather than one interval per pass.
Eight separately detailed frames attribute tails; they are not pooled with the
coarse samples. Gather retains its exact default 64 directions/tile8/period1,
then the host moves the camera and resizes from 720 to 1080, measures the full
combination and Gather again. The optional second View is also full 720, with
its own Gather and the same scene; it verifies one world update per frame and
reads nonblack output. This readback never drives production work.

Raw failures are retained, including the first diagnostic pass-capacity failure,
the expired multi-View canvas texture and the subsequent pressured 1080 OOM.
Memory reports distinguish the legacy GraphicsContext subtotal, registered
effect-inclusive accounting, and Windows dedicated/shared/committed residency.
Thermal and system commit pressure are measured, not silently controlled.
Performance distributions retain every timed frame; no outlier filtering or
claim of isolated thermal clocks. Baseline/candidate modules never coexist in
one production browser run. A successful resize is not a universal 4GB promise.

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
