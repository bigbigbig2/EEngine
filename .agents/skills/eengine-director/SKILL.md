---
name: eengine-director
description: Observe and debug live EEngine rendering, scene authoring and asset cooking using ECP.
---

# EEngine Director

Use ECP only when live observation or an explicitly requested visual task is useful.
Do not start it automatically during architecture construction.

- `npm run ecp -- --help` is the CLI; `npm run ecp:mcp` is the MCP entry.
- The daemon holds the machine-wide GPU lock; never run another GPU task in
  parallel or terminate another owner's processes. Close your session and
  release your lock when done.
- Open an actual scene, capture the relevant signal, pick a pixel/geometry,
  compare images or inspect measured GPU time and resource budgets as needed.
  An ordinary frame and an instrumented frame are different measurements.
- Asset cook/mount, camera and lighting inspection, capture, logs, perf and
  memory tools are optional tools, not a gate or a compulsory workflow.
- Use the actual product goal and production source; avoid visual compensation
  for incorrect transport, geometry or material data.

References: [ECP commands](references/ecp-recipes.md),
[asset authoring](references/blender-pipeline.md),
[lookdev](references/cinematic-lookdev.md).
