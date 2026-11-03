# Sponza Diagnostics

Run GPU jobs serially with an isolated Chrome profile. Current Surfel GI V2
integration and short 1080p full-release costs use:

```powershell
npm --prefix engine run build:test
node tools/gpu-oracle.mjs surfel-gi-scenes --json
```

This validates complete Dungeon/Sponza resource closures, not thermal stability,
full donor visual parity or a quality-equivalent R14 speedup. Actual results and
remaining work are recorded in
[the V2 execution record](../../../docs/implementation/eengine-surfel-gi-v2-execution-2026-11.md).

`smoke.mjs` operates the Sponza example on its dedicated port 5184. Its controls
now use Surfel GI and previous-cache multi-bounce, not Gather. The full combined
smoke still needs fresh qualification after the GI cutover.

The old SCGI performance/query-replay instrumentation was removed rather than
wrapping the deleted runtime. `analyze-performance.mjs` and
`compare-integrated.mjs` only read existing historical JSON; no recorded SCGI
numbers or failures are relabeled as Surfel GI measurements. To reproduce an
old measurement use its full historical checkout, never inject selected old
modules into current production.
