# Sponza Diagnostics

Run GPU jobs serially with an isolated Chrome profile. Production GI (scheme S)
on the complete Sponza release (D support, memory, fixed dispatches, 180-degree
turn) and full-frame 1080p costs use:

```powershell
npm --prefix engine run build:test
node tools/gpu-oracle.mjs gi-v3-screen --json
node validation/labs/architecture-reconstruction/run.mjs --scene=sponza --target="GTX 1650 Ti" --frames=128 --warmup=60
```

This is not thermal-stability or cross-device qualification. Actual results and
remaining work are recorded in
[the GI W6 workstream](../../../docs/history/workstreams/gi-w6.md) and [performance baseline](../../../docs/performance/README.md).

`smoke.mjs` operates the Sponza example on its dedicated port 5184. Its controls
use the production GI enable/profile settings (Surfel GI V2 retired in W5). The
full combined smoke still needs fresh qualification after the GI cutover.

The old SCGI performance/query-replay instrumentation was removed rather than
wrapping the deleted runtime. `analyze-performance.mjs` and
`compare-integrated.mjs` only read existing historical JSON; no recorded SCGI
numbers or failures are relabeled as current GI measurements. To reproduce an
old measurement use its full historical checkout, never inject selected old
modules into current production.
