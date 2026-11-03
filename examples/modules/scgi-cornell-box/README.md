# Historical Cornell Asset Cooker

This directory no longer contains a runtime SCGI example. The new production
example is [Surfel GI V2](../surfel-gi/README.md).

`prepare.mjs`, `verify-assets.mjs` and the Three.js license remain only to
reproduce the pinned Cornell release used by independent GPU validation. The
existing asset key `scgi-cornell-box` is an offline content identifier, not a
runtime compatibility API. No old Cache/Estimator/Gather owner is retained.

From `examples`, run `npm run cook:scgi-cornell` to rebuild that local release.
The original source/asset licensing and generated provenance must remain with
it. New Surfel GI demos use procedural scenes and redistribute no donor model.
