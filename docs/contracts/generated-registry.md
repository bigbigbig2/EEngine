---
id: generated-registry
state: current
verifies:
  files:
    - validation/tools/generate-registry.mjs
    - validation/src/shared/registry.mjs
    - validation/registry.generated.json
---
# Browser Case Registry

`validation/registry.generated.json` is a deterministic projection of validation cases, labs, profiles and workloads. It configures the browser runner; it is not a design authority, claim registry or changed-file coverage system.

Run in `validation/`:

```sh
npm run generate:registry
npm run validate:registry
```

Generation validates YAML, duplicate identities, local case routes and the runtime registry schema. `generate-registry.mjs --check` compares canonical bytes without writing; a mismatch requires reviewing the inputs and explicitly regenerating. The shared runtime validator preserves timeout, profile/workload, error allowlist and artifact constraints. Case metadata no longer requires domain ownership or changedPaths.
