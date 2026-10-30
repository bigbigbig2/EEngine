---
id: platform
state: current
verifies:
  files:
    - OEngine/src/gpu/GraphicsContext.ts
    - tools/gpu-oracle.mjs
    - tools/test-build.mjs
    - validation/tools/generate-registry.mjs
    - validation/src/runner/run-case.mjs
---
# Platform

Platform owns capability negotiation and independent validation tooling, not renderer algorithms. Production capability negotiation remains in `GraphicsContext`.

- `tools/test-build.mjs` produces a fresh `.test-dist` tree and fingerprints source inputs and emitted output. Deleted sources cannot survive as stale test modules.
- `tools/gpu-oracle.mjs` runs explicitly selected numerical oracles in a real browser/GPU and checks test-build identity.
- Case-local YAML, profiles and workloads generate the browser registry through `validation/tools/generate-registry.mjs`. Generation and read-only comparison are explicit; no domain/workstream/check model is involved.
- `validation/src/runner/run-case.mjs` checks identity, page freshness, browser errors, assertions, disposal and artifact ownership. Artifacts remain diagnostic; hashes and schema checks do not certify rendering algorithms or performance.

Project OS, changed coverage, claim promotion and document governance are retired. Use ordinary package build commands and targeted tests as described in [VALIDATION](../VALIDATION.md). An environment probe proves GPU reachability only; production correctness, quality and performance require their actual scenarios.
