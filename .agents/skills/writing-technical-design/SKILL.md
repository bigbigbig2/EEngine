---
name: writing-technical-design
description: Write evidence-backed EEngine architecture, renderer, feature, and refactor designs with explicit ownership, GPU data flow, WebGPU constraints, source provenance, implementation decisions, and Cost Cards.
---

# Technical design for EEngine

This project adaptation retains the upstream
[writing-technical-design instructions](references/upstream-SKILL.md) and its
[research method](references/DEEP-RESEARCH.md). Use them for source evaluation
and decision quality, while following EEngine's established document system.
The upstream references are research guidance only. Their `.claude/rules/`
mechanics do not apply here: follow the current repository owners below, and
use subagents as needed when tasks benefit from parallel or isolated research.
Component-Skill creation remains opt-in under the EEngine rule below.

1. Read the requested source path, nearby AGENTS.md, `docs/README.md`, and
   `docs/architecture/native-shading.md`. Inspect code and `docs/domains/` for
   current behavior; use `docs/adr/`, module design/execution records, and
   `docs/porting/` or `docs/sources/` for decisions and external provenance.
   Keep target architecture separate from current facts.
2. Frame the concrete problem, workload, desired behavior, and non-goals.
   Show owner boundaries and the data path from producer to GPU consumer.
3. Compare viable designs against GPU work, bandwidth, memory, quality,
   WebGPU capabilities, lifecycle, and source portability. State assumptions
   and unresolved risks. Before a complete algorithm or effect, inspect full
   GitHub source, then papers and detailed technical articles. Pin revision,
   license, concrete source entries, and map source stages, branches, inputs,
   outputs and fallbacks to the proposed local stages in `docs/porting/renderer.md`.
   Distinguish reference architecture and local integration from a source port.
   Do not mark a port adopted before source review, WGSL/CPU oracle, and real
   production GPU producer-to-consumer evidence exist.
4. Describe the chosen design, discarded alternatives, deletion/cutover
   boundary, and the smallest meaningful validation evidence. Match the
   detail to the decision; avoid speculative class and buffer layouts.
5. Place only durable cross-module decisions in `docs/adr/`, current
   implementation facts in `docs/domains/`, precise ABI/state contracts in
   `docs/contracts/` or `docs/specs/`, and upstream records in
   `docs/porting/renderer.md` or `docs/sources/`. Add documents only when the
   user's task needs them; ordinary refactors do not require one.

## EEngine design gates

- Keep one active module: one design authority in `docs/design/` and one
  execution record in `docs/implementation/`. The execution record owns
  implementation status, failures, and validation history; do not duplicate a
  `status` or progress log in the design. Use the repository's current
  `state` and `verifies` frontmatter, not the upstream `title/status/prd`
  template.
- Trace producer to product to every direct consumer, including binding,
  reset, capacity/overflow, commit, abort/retry, device loss, retirement, and
  the one-owner cutover. Do not pre-build detailed plans for future modules;
  stop at the next module boundary.
- For a replacement, build and verify the new closure before cutover, switch
  all production ownership in one atomic unit, then delete the old dependency.
  Do not add A/B bridges, adapters, or fallback VMs.
- For an important mechanism, write a Cost Card before committing to it:
  added/removed bytes, ALU, samples, random/sequential access,
  atomics/barriers, dispatch/pipeline changes, working set, and
  ideal/expected/worst behavior. A feature records the added cost and bounds;
  an optimization candidate also states 0/50/100% benefit and break-even.
- For a mature algorithm or effect, search for a license-compatible complete
  implementation first. Pin revision and license, map concrete source stages
  to the local owner/product/consumer, and label direct dependency, faithful
  port, reference, or local integration honestly. Do not silently simplify the
  selected profile.

The upstream workflow proposes creating a new component Skill for every
researched technology. In EEngine, create or change component Skills only
when explicitly requested or when a recurring implementation workflow has
proved it needs one. Treat that as a separate task. Do not create
`specs/design-*`, `skills/tech-*`, or `.claude/rules/` by default.
