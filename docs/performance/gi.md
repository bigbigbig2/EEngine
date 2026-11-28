---
id: performance/gi
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - docs/workstreams/gi.md
---

# GI 实测

口径规则见[性能基线入口](README.md)。本页只记录现行路线（[屏幕 probe + 世界表面缓存 + 稀疏 SDF](../design/eengine-gi-surface-cache-2026-11.md)）的实测。原始数据放在 `.local/validation/gi/<卡>/`。

B0/B1 体积辐照场以及更早的屏幕 probe + 稠密 SDF 链（方案 S、W6–W8、P1–P2、c5–c6）的全部实测，已归档到[旧 GI 实测](../history/implementation/eengine-gi-performance-legacy-2026-11.md)，只用于追溯和单价参照，不作为新路线的基线。新设计 §2.2 和 §4.2 引用的旧数字：

- 旧世界段追踪约 245 ns/条，P95 38 步；
- 屏幕步进约 2.5–5 ns/条；
- 精确查询 0.43–0.9 µs/条；
- 无 GI 主链 Sponza atrium P95 约 20.3 ms（[main-chain](main-chain.md)，以及旧实测"B0 端到端"一节）。

## G1 · World 光照层

硬件：GTX 1650 Ti，1080p，`performance` 档，原始报告见 `.local/validation/gi/g1/`（对应 G1 闭合与 G2 前置优化实测）。

### 集中验收硬门（全部通过）

| # | 验收项 | 实测结果 | 门槛 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | `tsc` + `build:test` + GI/NativeSurface 单测与合同测试 | `tsc` 196（基线零新增）；7 项零基线错用例 50/50 通过，另 2 项合同测试仅余既有 `stale:retired-shader-text`（0 新增失败） | 全部通过 | 通过 |
| 2a | `gi-sdf-trace`（解析盒 + 0.1/0.2 m 薄墙 + 缺砖/超限 Unknown） | 14/14：分类 100%、\|Δt\| 100%、法线 100%、Unknown 4/4（0 误判 Escape） | ≥ 95% / 0 误判 / 100% | 通过 |
| 2b | `gi-sdf-trace-sponza`（372 条射线，含非均匀缩放/镜像） | 分类 **95.97%**、\|Δt\|≤1.5 体素 **96.26%**、法线 **100%**、真实表面 100% | ≥ 95% / ≥ 95% / 100% | 通过 |
| 3 | `gi-surface-cache`（sun-gallery / emissive-panel / window-room） | ROI **8/9 (88.9%)**；封闭房漏光 **`1.12e-4`**；未就绪排除 / 换太阳 / 换材质全过 | ≥ 85% / ≤ 3% | 通过 |
| 4 | `gi-toggle` + `gi-b1-lifecycle` | `gi-toggle` 0 材质重编译；`gi-b1-lifecycle` 10/10（关闭后 0 残留） | 全部通过 | 通过 |

### Sponza World 统计 lab（`world-stats.mjs`，只记录不卡门）

| 指标 | 1650 Ti 实测 | G1 目标 / 参照 | 结论 |
| --- | ---: | ---: | --- |
| SDF 平均单价 | **19.24 ns/条**（fine-only **18.21 ns/条**） | ≤ 200 ns/条（设计假设 150） | 远优于目标（> 10× 余量） |
| 步数分布 | mean 8.39 / p50 7 / p95 17 / max 38 / `S_max=48` 为 0 | — | 无长尾超限 |
| coarse 射线占比 / GPU 占比 | **1.33%** / **5.38%** | > 50% 才触发 G4c | 暂无需 G4c 远场 probe |
| World GPU 耗时（稳态 / 漫游） | **0.33 ms** / **0.40 ms** | ≤ 1.5 ms / ≤ 2.5 ms | 远优于目标 |
| Surface Cache 就绪率 / 稳态全清 | **80.23%** / **0 次/min** | — | 稳态无误清 |
| GI 可归属显存（`ResourceAccounting` 全量） | **60.75 MiB**（4× 打包后图集+目录页表 `34.08 MiB`） | ≤ 96 MiB（performance 软目标） | **远低于目标（省 36.00 MiB，富余 35.25 MiB）** |
