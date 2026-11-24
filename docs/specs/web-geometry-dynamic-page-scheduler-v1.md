---
id: specs/web-geometry-dynamic-page-scheduler-v1
state: current
verifies:
  - engine/src/gpu/GeometryPageScheduler.ts
  - engine/src/gpu/GeometryPageStreamingRuntime.ts
  - engine/src/gpu/VirtualGeometryResidency.ts
---
# Web Geometry Dynamic Page Scheduler V1

Status: candidate

Owners: `GeometryPageSchedulerV1`, `GeometryPageStreamingRuntimeV1`,
`VirtualGeometryResidency`

## Version/Compatibility

Phase J changes scheduling policy only. ProductID, generation, PageID, decoded
page bytes, demand ABI, delayed readback ring, and residency ownership remain
unchanged. Existing `maxConcurrentReads`, `maxInFlightBytes`, and
`maxUploadBytesPerFrame` are hard caps for every adaptive profile.

## Contract

`setPressure()` consumes delayed, caller-owned observations:

- camera state: `stable`, `moving`, or `cut`;
- IO throughput in bytes/second;
- normalized GPU pressure;
- frame time and target frame time.

The scheduler maps these values to a bounded budget. `cut` selects the declared
caps for a temporary burst. Stable views use a lower baseline and high GPU,
frame, or IO pressure further throttles the budget. The selected budget is
never below the configured minimums or the decoded page size.

The scheduler still consumes delayed GPU demand only on the CPU scheduling
side; it never rebuilds a visible list or waits for the current GPU submission.
Priority, generation checks, retries, cancellation, and hash verification are
unchanged. `drainStageBudget()` moves verified pages to `submitted` without
publishing address mappings; bounded candidates are selected per frame via
`selectPublicationCandidates()` and committed on submission success via
`commitPublication()`.

Residency owns the exact frame candidate and commits its mappings and revisions
before the streaming runtime advances scheduler states. Retirement is request-only
until the ordinary frame encodes revocation and matching VSM damage; only that
frame's successful fence releases physical slots. Rejected fences retain retiring
state and report an error. Completion polling reports `stagedPages`; actual frame
mapping copies feed `geometry.streaming.pagesPublished`. Scheduled and direct
staging share one global publication page cap. Spatial/time grouping and
damage-cost feedback in the initialization design are still pending.

## Capacity and overflow

Read concurrency, source bytes in flight, and upload bytes per frame are each
bounded independently. Existing demand/readback overflow, malformed readback,
retry, cancellation, and upload-budget counters remain authoritative. Adaptive
evidence additionally records pressure samples, budget changes, camera-cut
bursts, throttled frames, last pressure, and the active budget.

## Lifecycle and failure

`GeometryPageStreamingRuntimeV1.updatePressure()` fails when the runtime is
destroyed. Invalid pressure values fail before changing the budget. Product
unregister aborts non-resident operations and recomputes the page-size floor;
late results cannot publish against a removed generation. Device-loss/recovery
continues to use the existing Product generation and residency owner.

## Validation

`engine/tests/unit/geometry-page-scheduler-adaptive.test.mjs` covers bounded
throttling, camera-cut bursts, and invalid pressure. Existing scheduler tests
continue to cover identity/hash failure, retry, read concurrency, upload budget,
delayed readback, generation cancellation, and demand overflow.

This is implementation/unit evidence. Camera-cut recovery and IO/GPU pressure
curves still require independent browser evidence on the frozen workload; no
formal PERF claim is made here.
