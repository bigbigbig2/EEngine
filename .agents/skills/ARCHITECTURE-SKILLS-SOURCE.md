# Project skill sources

`.agents/skills/` currently holds four project skills. `webgpu` and
`webgpu-review` are recorded in `WEBGPU-SKILLS-SOURCE.md`; that licensed
package was not overwritten by `cazala/webgpu-skill`, whose repository had no
license file at inspection time. The remaining two are recorded here.

| Project skill | Source | Pinned source | Local treatment | License |
| --- | --- | --- | --- | --- |
| `writing-technical-design` | `mazrean/agent-skills/skills/writing-technical-design` | `7af14d020210ae97aacefaf8f830b248ec131e62` | EEngine entrypoint uses existing document ownership; original `SKILL.md` and all four references are preserved | MIT, copied to `LICENSE` |
| `eengine-code-style` | Project-authored, no upstream (added in `0e24d3b7`) | — | TypeScript, WGSL and performance references plus bad/good examples drawn from current EEngine Surface, FieldStore, SignalStore and shader-generator sources | Repository license |

## Retired

`repo-architecture` (`objectivlabs/reposkillopt`, Apache-2.0) and
`skill-creator` (Codex system bundle, Apache-2.0) were installed in `36d903bb`
and removed in `8638e716`. Recover them from git history if needed; do not
reinstall them by default.

The adaptations change only skill instructions, not engine code. Repository
`AGENTS.md` and explicit user instructions take precedence over these skills.
