---
id: workstreams/gi-lab-full-test
state: current
verifies:
  files:
    - AGENTS.md
    - examples/modules/gi-lab/main.ts
    - examples/modules/gi-lab/scene.ts
    - validation/labs/proving-ground/pg-seed-gi-lab/pg.case.json
    - validation/labs/proving-ground/pg-seed-gi-lab/thresholds.json
    - tools/diagnostics/run.mjs
    - tools/diagnostics/gate.mjs
    - tools/diagnostics/source-map.json
    - tools/diagnostics/knobs/registry.json
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/CaptureOverrides.ts
---

# gi-lab 全量测试与修复工作线

[日志](gi-lab-full-test-log.md) · [诊断系统设计](../design/eengine-render-diagnostics-v3-2026-12.md) · [gi-lab 示例](../../examples/modules/gi-lab/README.md) · [种子用例](../../validation/labs/proving-ground/pg-seed-gi-lab/pg.case.json) · [验证入口](../VALIDATION.md) · [诊断 v3 原工作线（历史）](../history/workstreams/render-diagnostics-v3.md)

**全局目标**：极致性能（逼近硬件极限）+ AAA 顶级画质，口径见 [AGENTS.md](../../AGENTS.md)「全局目标」。本工作线是它在 gi-lab 上的落地。

## 状态（2026-12-09）

- **唯一活跃的渲染画质 / 性能工作线。** 2026-12-09 用户决定：不建单独的效果靶场，把 gi-lab 一个示例测透，修掉其中暴露的引擎问题；之后换其他示例时，复制同一用例模板再跑一遍。
- 接手渲染诊断 v3：D1（内核与检测器）、D2（探针与归因）、D3（时域）已闭合；D4（物理真值、性能同账与门禁）部分完成。诊断工具链继续作为本工作线的测试手段，原工作线已归档。
- **当前卡：T1 全量覆盖与基线台账（待用户授权开工）。**
- **旧总账不作为证据**：`docs/history/audits/` 中「gi-lab specular 4×4 马赛克已消除、M11 反射 PASS」的结论，被 2026-12-09 用户截图（specular 区地面成块马赛克、金属球斑驳噪点）推翻。
- 已知缺陷（诊断 v3 结论，阈值均为 draft，未经全量复跑）：

| 编号 | 现象 | 当前归因（owner） | 证据状态 |
| --- | --- | --- | --- |
| S1 | 阴影边缘锯齿、梳齿 | 运动：`vsm/coarse-fallback`（冻结补帧修好 93.5%）；静止细遮挡物：`vsm/depth-content`（偏置置 0 只修好 15–20%） | 用户已确认 |
| S2 | 光滑地面反射成块马赛克，金属球黑斑和噪点 | `reflections/specular`：HiZ 未命中后的 Mirror SDF → Surface Cache 回退（约 0.25 m 网格）在 `r < 0.08` 无空间滤波，且以 alpha = 1 覆盖 GI 探针混合结果 | 新判据未在 GPU 复跑，偏弱 |
| S3 | 墙根亮线漏光、地面孤立亮斑 | `gi/diffuse`（直接光阴影零漏光） | 草稿 |
| S4 | 暗部发死、接触处纯黑块 | `gi/diffuse` 为主（约 261 万 px），其次 `reflections/specular`；总亮度 / Cycles 0.86–0.90 | 草稿 |
| S5 | 转身经过红墙的颜色涂抹和拖影 | `gi/diffuse-lag`（占运动误差 99%），不是 TAA 历史 | 待用户目视确认 |
| — | 静止闪烁：cornell 8 帧中约 6% 像素 log 亮度标准差 > 0.15 | 未归因 | 待复跑 |
| — | 切镜后 48 帧误差面积仍约 6% | 未归因 | 待复跑 |
| — | 引擎太阳直射 / 解析 0.95–0.97（Cycles 1.01） | 未归因 | 草稿 |
| — | 显存浸泡增长 9.21 MiB（> 8 MiB draft） | L0 | 两位姿 verdict INVALID，未复跑 |

## 做法：一个示例测透

1. **覆盖矩阵**：空间 × 效果 × 状态，全部落在 `pg-seed-gi-lab` 一个用例内。
   - 空间：5 个验证区（Cornell 主厅、动态遮挡区、暗室与局部光、粗糙镜面阶梯、柱列与薄墙），各取远 / 近 / 特写，加上用户报告的机位。
   - 效果：L0 运行时与错误、L2 材质 BRDF、L3 太阳直射 / VSM、L3b 局部光、L4 AO、L5 GI、L6 反射、L7 时域 / 曝光 / 后处理。
   - 状态：静止收敛、运动（平移、甩镜、绕柱去遮挡、跨区扫掠）、切镜收敛、静止闪烁、光照预设、动态开关、质量档 `performance` / `quality`。
2. **真值**：T0 解析太阳可见度（每个位姿）；T1 Cycles（全部静态位姿，内容哈希缓存）；T2 引擎参考 / 冻结收敛帧（时域）；T3 白炉（材质能量）；以及逐模块 Capture-only 开关的反事实。
3. **性能同账**：每个位姿同时记录逐 pass GPU 时间；Top pass 在本机（GTX 1650 Ti）估算硬件上限效率。画质修复和性能优化共用这本账。
4. **缺陷台账**：按 owner 汇总、按严重度排序；每条都有复现位姿、裁切、真值对照、反事实一致率和该 owner 的耗时。
5. **修复顺序**：按渲染链从上游到下游，上游错误会污染下游：L3 阴影 → L4 AO → L5 GI → L6 反射 → L7 时域。每修一项跑 `diag:layer` 加该 owner 的位姿，确认目标缺陷消失、其他缺陷不变差、耗时不回退。
6. **完成标准**：台账清零或只剩用户认可的残差；阈值经用户确认冻结；性能账无未解释回退；用户目视确认。
7. **换示例**：复制 `pg-seed-gi-lab`，改 `page`、`adapter` 和位姿，沿用同一套检测器、真值和门禁。

## 工具速查

- 单用例：`node tools/diagnostics/run.mjs pg-seed-gi-lab [--poses a,b] [--smoke]`；门禁：`npm run diag:smoke`（≤ 120 s）/ `diag:layer`（按改动文件选用例）/ `diag:full`（`-- --knobs` 加旋钮同账）/ `diag:plan`。
- 产物：`.local/diagnostics/<run-id>/`（`ledger.json`、`report.html`、裁切），身份含 HEAD、设备、视口与用例哈希。
- 检测器：`numeric`、`shadow-edge`、`leak`、`temporal-error`、`sharpness`、`flicker`、`convergence`、`blockiness`、`dark-hole`、`energy-roi`；白炉 T3 用例 `pg-t3-white-furnace`，运行时 L0 用例 `pg-l0-runtime`。
- 归因：太阳阴影分解探针 `sun_shadow_probe`；时域 pre / post-TAA 分解；物理分量 owner（sun-direct / diffuse-other / specular-other / emission）。
- 旋钮：`tools/diagnostics/knobs/registry.json`（18 项摊销 / 节流点）；Capture-only 覆盖开关 `engine/src/devtools/CaptureOverrides.ts`，默认不武装。

## 模块表

| 模块 | 目标 | 验收口径 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **T1 全量覆盖与基线台账** | 覆盖矩阵铺满、全部静态位姿 T1、逐 pass 计时、全量基线台账 | [T1 卡](#t1-全量覆盖与基线台账) | 未测 | — |
| F1 太阳阴影（VSM） | 修 S1 两个 owner | 未开卡 | — | — |
| F2 AO | 按台账 | 未开卡 | — | — |
| F3 GI 漫反射 | 修 S3 / S4 / S5 的 `gi/*` owner | 未开卡 | — | — |
| F4 反射（SSSR / Mirror SDF / IBL） | 修 S2 | 未开卡 | — | — |
| F5 时域、曝光与后处理 | 静止闪烁、切镜收敛 | 未开卡 | — | — |
| F6 闭合 | 阈值冻结、全量复跑、性能同账无回退 | 未开卡 | — | — |

F 卡的顺序和内容由 T1 台账决定，开卡前经用户确认。

## 模块卡

### T1 全量覆盖与基线台账

- **整卡交付**：
  1. **用户机位**：把 2026-12-09 截图的 specular 视角加入用例。内置 `specular` 机位在红墙体内，T1 往返判 INVALID，保留它做 T0 / 时域 / 反事实检测，另加一个移出红墙、构图等价的 T1 有效机位。
  2. **矩阵补齐**：按「做法」第 1 条补位姿；全部静态位姿开 T1；每个静态位姿加 `gi` / `ssr` / `ao` / `vsm` 关闭反事实；光照预设与质量档各至少覆盖 Cornell 与 specular 两区。
  3. **复跑欠账**：S2 新 `blockiness` 判据在 GPU 上复跑；静止闪烁与切镜收敛做归因；L0 两个位姿按位姿作用域复跑。
  4. **性能同账**：每个位姿记录逐 pass GPU 时间并写入台账；Top 5 pass 给出工作量和本机硬件上限估算。
  5. **提效（按需）**：全量运行超过 30 min 时，再做 GPU 侧统计归约、自适应收敛和 T1 低分辨率；不超过则不做。
  6. **全量基线**：在当前 HEAD 跑一次全量，产出台账与报告，记录实测时长。
- **范围**：可改 `tools/diagnostics/**`、`tools/tests/**`、`validation/labs/proving-ground/**`、`examples/modules/gi-lab/**`（只加 automation 钩子与机位）、`engine/src/devtools/**`（只新增 Capture-only 动作）。引擎生产渲染路径只读；非目标：修复渲染缺陷、冻结阈值。
- **集中验收**：
  1. 全量运行在当前 HEAD 完成，每个位姿都有 verdict；T1 位姿 VALID，或 INVALID 且写明原因；
  2. 台账中每个缺陷都有 owner、裁切、真值对照、反事实一致率和耗时；
  3. 用户对 S2–S5 及新报缺陷做一次集中目视确认；
  4. 给出阈值冻结建议（冻结本身需用户确认）；
  5. 点名的诊断单元测试全部通过，smoke 仍 ≤ 120 s。
- **停问**：遵守根 AGENTS.md；冻结阈值、修改生产 ABI、需要改动生产渲染路径时停下来问。

## 待验证问题

- **T0 点太阳 vs 引擎 PCF 半影**：细遮挡物阴影尖端在 PCF 下被抹掉会记为偏移和锯齿；冻结前决定改用带太阳角半径的软阴影真值，还是保留为缺陷。
- **像素口径**：远处掠射地面 10 px 偏移约对应 5 cm 世界误差（VSM 远级 texel 量级）；冻结时决定是否按像素足迹或 texel 归一化。
- **`vsm/filter` 反事实**：gi-lab 上一致率 0.63（合成场景 0.96）；修 VSM 滤波前先比对探针 y 分量与真实 point 渲染的逐像素差。
- **运动中精细页跟不上的根因**：demand 摊销（VSM 2×2 轮转）、`dirtyPageBudget` 还是光栅预算，待旋钮扫描或 F1 确认。
- **T1 太阳一致率**：8 个 T1 位姿已全部 VALID（`minSunAgreement` 0.97）；远处庭院墙与天窗内侧的 4.5% 不一致待复核。
