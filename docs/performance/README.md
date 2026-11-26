---
id: performance/readme
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/labs/architecture-reconstruction/run.mjs
    - validation/labs/gi-visual/gate.mjs
    - engine/tests/oracle/gi-quality-gpu.mjs
---

# 性能基线

实测摘要写入下方对应主题页，证据口径见 [验证入口](../VALIDATION.md#验收证据)。原始产物留 `.local/`；从工作树移出的旧大文件按需用 `git show 6c526446:docs/performance/<path>` 查阅。


| 主题 | 页面 |
| --- | --- |
| V6 主链（无 GI） | [main-chain.md](main-chain.md) |
| GI（含计时注意、画质定量） | [gi.md](gi.md) |
| 材质 PSO 冷编译 | [pso.md](pso.md) |
| 植被（Pine、OEGPACK 7） | [vegetation.md](vegetation.md) |
| View Geometry 遍历容量 | [view-geometry.md](view-geometry.md) |
| 体积云 | [clouds.md](clouds.md) |

## 3. 历史数据

Surfel GI V2 与 GI V3（M0–M5）的隔离实测已随方案退役，见 [GI V3 M0–M5 设计](../history/design/eengine-gi-v3-surface-radiance-2026-11.md) 与 Git `7241c20a` 及之前版本。V6 各阶段的完整过程见 [V6 全引擎收敛记录](../history/implementation/eengine-v6-overall-convergence-2026-11.md)。
