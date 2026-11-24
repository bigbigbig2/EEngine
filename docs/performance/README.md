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

全部实测数字只记在本页。每组数字写明日期、设备、代码版本、测量工具和口径；比较两次计时，必须是同一个着色器哈希、同一 Chrome 和驱动（GPU 编译结果对 WGSL 写法敏感，见下文「计时注意」）。原始超大 JSON/CSV/PNG/PDF 归档已从工作树移除，需要时用 `git show 6c526446:docs/performance/<path>` 提取。


| 主题 | 页面 |
| --- | --- |
| V6 主链（无 GI） | [main-chain.md](main-chain.md) |
| GI（含计时注意、画质定量） | [gi.md](gi.md) |
| 材质 PSO 冷编译 | [pso.md](pso.md) |
| 植被（Pine、OEGPACK 7） | [vegetation.md](vegetation.md) |
| 体积云 | [clouds.md](clouds.md) |

## 3. 历史数据

Surfel GI V2 与 GI V3（M0–M5）的隔离实测已随方案退役，见 [GI V3 M0–M5 设计](../history/design/eengine-gi-v3-surface-radiance-2026-11.md) 与 Git `7241c20a` 及之前版本。V6 各阶段的完整过程见 [V6 全引擎收敛记录](../history/implementation/eengine-v6-overall-convergence-2026-11.md)。
