# SCGI Cornell Diagnostics

These independent browser hosts use the real example and renderer. Instrumentation
is injected by the host, not installed as a production renderer path. Keep GPU
jobs serial. Reports and images live under `.local/validation/` and are not
quality or performance qualification by themselves.

## Fixed Points And Motion

```powershell
$env:SCGI_RUN = "fixed-run"
$env:SCGI_FIXED = "1"
node validation/labs/scgi-cornell/convergence.mjs
```

This warms 128 frames, then records 256 frames of the same representatives in
single- and multi-bounce modes. `SCGI_FIXED_MOVE=1` additionally moves the camera
while retaining the fixed world identities. Without `SCGI_FIXED`, the host runs
cold/warm, 16 static frames, 30 moving poses and 128 stopped frames; use
`SCGI_MULTI_ONLY=1` for only the multi-bounce sequence. Do not compare different
poses as fixed-world measurements.

## Independent Single-Bounce Reference

```powershell
node validation/labs/scgi-cornell/reference-input.mjs .local/validation/scgi-convergence-fixed-run/single-fixed.json .local/fixed-input
g++ -O3 -std=c++17 -static validation/labs/scgi-cornell/single-bounce-reference.cpp -o .local/scgi-reference.exe
.local/scgi-reference.exe .local/fixed-input.txt .local/fixed-truth.csv 262144
node validation/labs/scgi-cornell/analyze-fixed.mjs .local/fixed-truth.csv .local/validation/scgi-convergence-fixed-run
```

The reference integrates the original Cornell triangles in f64, with the authored
100 cd point light, Unlit outgoing radiance, range window and CastsShadow mask.
Its increased offline integration count is not a production sampling change.
This is a single-bounce L1 reference, not a full multi-bounce path tracer. The
analysis requires all fixed identities and valid raw cohorts, without skipping
retired or failed points. Reference points must match the compared runs exactly.

## Same-Input Search Cost

```powershell
$env:SCGI_RUN = "search-run"
$env:SCGI_SEARCH = "1"
Remove-Item Env:SCGI_FIXED -ErrorAction SilentlyContinue
node validation/labs/scgi-cornell/convergence.mjs
```

The host freezes real production topology, previous A0, material-hit paths and
snapshots. It alternates identity-first and production geometry-first execution
on those same inputs, requiring bit-identical outputs. `search.json` contains all
24 pairs, including cold observations; report warm-up exclusions explicitly.
These diagnostic dispatches never control a production frame.

`analyze-convergence.mjs <directory> ...` reports same-pose stop deltas, stationary
variation and pass timestamps. `zoom.mjs` checks the full far/return path;
`QUALITY_TAG` prevents overwriting old evidence. `smoke.mjs` checks UI/lifecycle;
`SCGI_ORIGIN` selects its dedicated server and `SCGI_TAG` preserves previous runs.
