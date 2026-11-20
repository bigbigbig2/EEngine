---
id: workstreams/gi-w6-log
state: current
verifies:
  files:
    - docs/workstreams/gi-w6.md
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_screen.ts
    - validation/labs/gi-visual/gate.mjs
    - validation/labs/architecture-reconstruction/run.mjs
---

# GI W6 施工日志

只追加。每完成一步（或一次有结论的实验）写一节，不超过 10 行：做了什么、实测数字、和验收对比、遗留问题。当前进度和下一步看 [GI W6](gi-w6.md) 的「状态」。W6 定稿前的实测（效果测试首轮、第一阶段、方案验证）在[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md) §17–§19。

## S0：屏幕 trace 耗时构成（2026-11-20 18:24，按设计 §5 S0）

方法：`architecture-reconstruction/run.mjs` 新增测试开关 `--gi-trace-sweep=屏幕距离:世界距离,...`。在同一次页面加载里，依次覆盖 `GiScreen.writeFrame` 写入的屏幕段 / 世界段距离（生产策略不变），每组先跑 64 帧普通窗口，再跑 128 帧 GPU 时间戳窗口，并读回最后一帧的射线类别。GTX 1650 Ti，1080p，静止默认机位；本组测量包含尚未提交的步数耗尽修复。

| 屏幕段 : 世界段（m） | Sponza trace | Sponza GI 合计 | Dungeon trace | Dungeon GI 合计 | 说明 |
| --- | ---: | ---: | ---: | ---: | --- |
| 1.5 : 200（生产） | 3.67 | 5.70 | 1.64 | 3.28 | 基线 |
| 1.5 : 0.01 | 1.70 | 3.67 | 0.72 | 2.36 | 只有屏幕段 |
| **0 : 200** | **0.66** | **2.69** | **0.26** | **1.90** | 只有世界段，从 probe 出发 |
| 1.5 : 4 | 3.34 | 5.37 | 1.05 | 2.69 | |
| 1.5 : 8 | 3.34 | 5.37 | 1.11 | 2.75 | |
| 1.5 : 16 | 3.41 | 5.44 | 1.18 | 2.82 | |
| 1.5 : 50 | 3.47 | 5.51 | 1.38 | 3.01 | |

射线去向（生产配置，最后一帧）：Sponza 屏幕命中 9%、体素命中 89%、天空 2%；Dungeon 屏幕命中 2%、体素命中 27%、天空 71%。

结论：

1. **4 m 以外的远场只占 0.33 ms（Sponza）/ 0.59 ms（Dungeon）。** 设计 S3 的 F1 / F2（远场光照）最多只能省这么多，单靠它达不到 4.5 ms 预算。
2. **贵的是 HiZ 屏幕段，以及“屏幕段之后接世界段”的串行组合。** 单独屏幕段 1.70 ms，单独世界段 0.66 ms，两者串起来却是 3.67 ms，比单独两项之和多 1.3 ms。推测原因是同一个 workgroup 内的分支发散，以及两段串行带来的延迟叠加，尚未验证。
3. 屏幕段只贡献了 9%（Sponza）和 2%（Dungeon）的命中，其余射线即使没有屏幕段也会被世界段接住。
4. **触发 S0 的停止条件**（设计 S0 的停止条件：瓶颈不在远场）。S3 当时改为“屏幕段重构”（该结论后来作废，见下文「S3 实验」）：性能档 probe 射线去掉屏幕段，质量档屏幕命中改读上一帧颜色。
5. 开源对照：Solstice 的屏幕命中直接读上一帧画面颜色；AMD Brixelizer GI 的 probe 不追屏幕，而是把上一帧光照注入世界辐射缓存。我们的实现在屏幕命中后还要做一次短世界追踪，这可能是串接开销的来源之一（推测，未单独测量）。


## S1：步数耗尽修复回归、门禁脚本（2026-11-20 18:37–18:55）

**步数耗尽的处理**（`gi_trace.ts::gi_world_trace_continued`；世界端 gather 和屏幕端世界续追都改用它）：

| 版本 | 做法 | Sponza 回廊 / atrium / gallery（D ÷ 参考） | `gi-sun-bounce` |
| --- | --- | --- | --- |
| W6 前 | 步数耗尽当作 Unknown，返回天空 | 4.46 / 1.05 / 1.41 | 2 项失败（屋顶下天空） |
| 执行记录 §19 实验版 | 取终点附近的表面出射光，附近没有表面时返回 0 | 0.96 / 0.83 / 1.20 | **9 项失败**：开阔处天空 −16~−38% |
| 中间版 | 附近有表面才取表面，否则返回天空 | 3.54 / 1.03 / 1.37 | 2 项失败 |
| **采用版** | 从终点起降两级 clipmap 继续追踪（步长更大），仍耗尽且附近有表面时取表面，否则返回天空 | **1.06 / 0.93 / 1.19** | 2 项失败（0.81 / 0.79，W6 前为 0.83 / 0.84） |

采用版的 Sponza GI 合计 5.70 ms，trace 3.67 ms，与修复前相同；整帧 P95 22.5 ms。§19 实验版跑出的 Dungeon 参考比值要在门禁里重新测量。

**门禁脚本** `validation/labs/gi-visual/gate.mjs`：
- 默认运行 GI oracle（着色器编译、太阳反弹、屏幕端）、`sky-check`、两个场景的参考比值（只算整体），以及两个场景的性能；
- `--full` 另外加上太阳 / 天空分项比值和 Sponza 快速档；
- 结果写入 `.local/audit/gi-gate/<run>/summary.json`，`--compare=<runA>,<runB>` 可以逐项对比两次运行。
- 阈值取自 W6 完成条件。

S0 的耗时扫描开关 `--gi-trace-sweep`（`architecture-reconstruction/run.mjs`）和本节改动一起提交。


## S3 实验：trace 计时对 WGSL 写法敏感（2026-11-20 19:00–21:30，未提交）

- 去掉屏幕段（`0:200`）：GI 2.69 ms，但 atrium 比值 0.75、`gi-sun-bounce` 失败 4 项、闪烁 39%，没有采用。8×8 射线：+0.33 ms，CV 0.063 → 0.066，保留 6×6。
- 诊断 mode：1 = 命中后不做短世界追踪，2 = 命中直接返回黑色。原写法 mode 0 / 1 / 2 的 trace 为 3.89 / 3.57 / 2.28 ms。
- 加一个临时诊断分支 mode 3（命中后退回 1.5 个体素并入世界追踪）后，**mode 0 的语义没变**，trace 却从 3.80–3.89 降到 1.65–1.67 ms（快、慢两种写法各复现两次）。四次运行的射线去向一致（屏幕命中约 9%、世界体素约 88%、天空约 2.5%），其他 pass 差异 ≤ 0.03 ms，`0:200` 两版都是 0.65 ms。
- 结论：差异来自 trace 这个超大 kernel 的编译结果，不是算法成本。S0 的"屏幕段 1.7 ms、串行多 1.3 ms"和"0.3 m 也要 2.5 ms"作废，S3 改为拆分 kernel（见 [GI W6](gi-w6.md)「S3 拆分 trace kernel」）。
- mode 3 只能用于诊断：它的射线去向和 `0:200` 完全一样，等于不走屏幕段。代码已撤回，备份在 `.local/audit/gi_screen.mode3.ts`。
- 流程教训：这一轮多次"改一点跑一次"，用计时结果推导设计，测试节奏随之改为"模块检查 + 两次闭合"（见 [VALIDATION](../VALIDATION.md)）。

## S3：拆分 trace kernel（2026-11-20 22:40）

- `trace` 拆成四个 pass：`probe_setup`（每个 probe 一次表面，写 probe 缓冲的 setup 区，并清零命中计数）→ `screen_march`（只做 HiZ；`rays[]` 暂存 t、命中像素和待解析标记，命中按工作组顺序追加进新 binding `screen_work`）→ `world_resolve`（离开屏幕的射线接世界追踪）→ `hit_resolve`（只处理命中队列）。屏幕组存储缓冲 2 → 3，屏幕追踪阶段合计 8 个，在默认上限内。
- 每帧 dispatch 12 → 15；scope 241 / 232 / 242 / 243；步数耗尽分支只采样一次 `gi_world_sample_outgoing`。
- 新增 `gi-screen-equivalence`：参考是 `982ef3e8` 的屏幕模块快照，在同一命令缓冲里对同一帧输入派发，逐条对比。自检（拆分前）与拆分后均为 8 帧 587,520 条射线、0 差异；覆盖屏幕命中 10.5%、世界体素 72%、天空 17%。
- 模块检查：`check:quick`、`gi-v3-screen-shaders`、`gi-screen-equivalence`、`test:node`（无清单外失败）全部通过。S3 的诊断代码已删除，补丁备份在 `.local/audit/s3-diagnostics.patch`。未测：Sponza 耗时（闭合 A）。

