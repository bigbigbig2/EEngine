---
id: master
state: current
verifies:
  files:
    - AGENTS.md
    - docs/README.md
    - docs/performance/README.md
    - docs/modules/README.md
    - tools/check-docs.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - docs/design/eengine-universal-rendering-2026-12-22.md
    - docs/design/eengine-universal-runbook.md
---

# EEngine 总控：只在此处推进进度

**R0 自主施工中，工具与生产能力按下表分别核实。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)；工具与规约尚待 R0 后续卡接通。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R0.19](design/eengine-universal-runbook.md#r019) | READY | R0.18 | R0.18（Core8/SW-OMM、玻璃主帧、焦散、雾三条生产光路 + K06 + 视觉自审）已收口提交 | 执行 R0.19 首帧稀疏闭包不丢项（`SparseTileClosurePoolAbi.ts` / `NativeSurface.ts` / `deferred_surface_read.ts`），验证 K04 与 dense 对照 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.18 已闭合提交。Core8 与玻璃主帧、焦散、体积雾三条生产光路共用同代几何、Core8 元数据与 Native coverage 材质（GI 开经 `GiRenderer.resolveActiveCoverageMaterials`，GI 关经 `ShadowAccelerationOwner` 懒分配 coverage-only `GiSceneMaterials`，无 mask 时均退役为 `0 B`）。并顺手修复三处真实生产缺陷：① `gi_attr_tri_indices`（`gi_cwbvh8.ts:1384`）缺失 V5 provoking-vertex 三角旋转导致 ~66% 三角形 UV/法线 120°/240° 错位；② `rfr_trace_any_shadow_blocker`（`gi_cwbvh8.ts:3994`）把未决 `0xfffffffeu` 判为可见；③ `FogView` 全冠层透明遮挡时单次队列溢出丢列及 `volumetric_fog.ts` 天空方位角 1D 哈希竖直暗纹（改为有界 Y/Z 分片与 3D 混合哈希）。
- R0.18 最终构建实机 GPU 收据（GTX 1650 Ti，0 WebGPU 报错）：
  - 求交与批次：`.local/validation/R0.18/glass-hit-identity.json`（56 例含同深度续查、两类 Unknown、缺图、`mask=4`）与 `.local/validation/R0.18/core8-alpha-trace.json`（实纹理五层孔洞、镜像/旋转、耗尽未决、直派与间接派发逐字一致）全部通过；离线覆盖 `foliage-coverage` 7/7 及 5 个点名单测 23/23 通过。
  - 玻璃主帧：`.local/validation/R0.18/glass-main-frame-alpha.json`（冷编译 `1354.3 ms`，`coverageOnlyRoutes=[0,1]`，`capacity+1` 延迟分片溢出 0 覆盖、耗尽保留 `64` 未决、无候选逐字一致；1 vs 4 切片 6 波 ABBA 空片 GPU 差值 `[+0.79, +1.81, +1.31] ms` / CPU 编码 `[+0.95, +0.70, +0.60] ms`，5 层活跃片 `[+3.46, +3.06, +1.78] ms` / CPU `[+0.25, +0.50, +0.35] ms`；真实 `Renderer` 18° 棱镜折射标准/镜像/旋转两层孔洞，GI 关与 GI 开逐像素一致、热切材质 6 个 ROI 全翻转、退役归 `0 B`）。
  - 焦散与雾：`.local/validation/R0.18/caustics-fog-alpha.json`（焦散两阶段 `CausticPhotonOutcome` + 2D `JacobianSplat`：上游单/双层旋转镜像孔洞与无遮挡总辐照度差 `0.002%`，双层与单层及 GI 开/关逐字一致 `mismatchWords=0`，上游实心 `0` 光子泄漏，玻璃后孔洞峰值逐字一致、实心红屏截停，退役 `0 B`；雾 GI 关局部光实心 `0.063` vs 双层镜像孔洞 `9215.4` vs 8 层耗尽真未决 `meanLuma=0.0006`、天空光实心 `0.001` vs 双层镜像天窗 `meanLuma=0.6041, minLuma=0.3537` 无丢列、退役 `0 B`）；回归 `.local/validation/R0.18/card-i-m6-media-glass.json` 5 门全过。
  - 视觉自审：`.local/validation/R0.18/glass-main-frame/` 与 `.local/validation/R0.18/caustics-fog/` 原图、4× 裁片与差值热图全部目视核验通过。
- R0.17 五项玻璃单测及 `.local/validation/R0.17/glass-interface-sources.json` 通过；R0.16 见 `.local/validation/R0.16/glass-hit-identity.json`；R0.15 见 `.local/validation/R0.15/reflection-hit-material-smoke.json`（棋盘 5/52 混色留 R4）。
- 存量能力缺口（待 R0.20 阶段末复核）：R0.11 仍缺 BC-only 替代与 Tier 1 等价格式；三旗舰独立源参考待 R0.20。
- 设计目标见架构书 §13–14；不得混入并行修改（4 个并行改动文件与用户文件均已保留未暂存）。
