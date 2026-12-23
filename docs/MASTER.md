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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.05，推进至 R2.06）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.06](design/eengine-universal-runbook.md#r206) | READY | R2.05（R0、R1 全阶段 + R2.01–R2.05，其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存） | L0 `C:native-execution-bins` + `U:view-geometry-r2` 13/13 PASS（0 s）；`G:view-geometry-precull` PASS（`gpuErrors=0 / pageErrors=0 / failedRequests=0 / console=7`）；Atrium K12 五腿串行 ABBA（`r205-short-tree-abba.json`，每腿 `pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]，6/6 基线隔离）：① **短树每批 L2 剪枝（落地）**：Transparent `247`（`count=11 / maxDepth=3 / visitBound=22<=64`）`0.1143 -> 0.0941 ms`（`-17.7%`），全帧 `staticRings 247` **`0.8532 -> 0.8323 ms`（`-2.44%`，95% CI `[-0.0352, -0.0064]`，`noiseAA=0.0095 ms`）**，`fastPan 247` `0.8720 -> 0.8325 ms`（`-4.52%`）、`fastPan commandMs` `27.7759 -> 27.5922 ms`（`-0.66%`，零倒退），突露（+1.2 m 侧移，`53.87%` tile 变）HZB 恢复与基线逐位一致（`visited=208 / groups=285 / selected=221 / recovered=2`）；② **静态胜者 G-Buffer 复用（门 X 诚实否决）**：`r205-probe.json` + `r205-winner-stability.json` 实证生产 Halton 抖动下 `34.87%` tile 逐帧翻转且同 winner 像素 `86.42%` 法线 / `11.52%` 反照率（max `57/255`）漂移，裸 `24 B/px` 缓存写回+8×8 比较即需 `+0.356 ms / +21.31 MiB`（`0.67×`）与 `+0.772 ms / +47.46 MiB`（`1.0×`），超 `186+193#0` 总和（`0.240 ms`，仅 71 非 MRT 像素）且伤及快速运镜（`0%` 命中） | 按 Runbook R2.06 启动方向页的局部失效（门 P）：沿 `VsmGeneration.ts`、`VsmDepthBoundsPass.ts:417`、`vsm_spatial_coverage.ts`、`VsmReceiverDemandPass.ts:505`、`FrameProgramLowering.ts:677–698`（注意保护并行 hunks）拆分 receiver/coverage/content 三代并删局部运动致全域清空 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.05（短树与静态胜者复用 · 门 X）已完成双支柱实机评估：短树每批 L2 剪枝落地提交，静态胜者 G-Buffer 缓存依门 X 止损规则诚实否决**：
  - **支柱 A · 短树每批 Level-2 零溢出剪枝（落地）**：
    - 在 `GeometryTraversalPlan.ts` / `GeometryTraversalPlanPages.ts` 记录每批离线元数据 `visitBound` 与 `maxRoots`，新增 `geometryTraversalBatchNeedsLevel2` 证明 L1 4 步 LDS 遍历绝对不溢出（纯单根叶 `maxDepth<=1 && maxRoots<=1`，或 `maxDepth + (maxRoots>1?1:0) <= 4 && visitBound <= 64`），在 `ViewGeometryExecution.ts` 按批跳过空 `prepareLevel2 + traverseLevel2` 并按 `batch.maxDepth` 门控第二轮 L2 与深树回退；零新 PSO、0 B 显存、不删 HZB 恢复、不改 SW 阈值。
    - 实测：`C:native-execution-bins` + `U:view-geometry-r2` 13/13 PASS（0 s）；`G:view-geometry-precull` PASS（`gpuErrors=0 / pageErrors=0 / failedRequests=0 / console=7`）；Atrium K12 五腿串行 ABBA（`r205-short-tree-abba.json`，每腿 `pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]）：Transparent `247` `0.1143 -> 0.0941 ms`（`-17.7%`），`staticRings 247` **`0.8532 -> 0.8323 ms`（`-2.44%`，95% CI `[-0.0352, -0.0064]`，`noiseAA=0.0095 ms`）**，`fastPan 247` `0.8720 -> 0.8325 ms`（`-4.52%`）、`fastPan commandMs` `27.7759 -> 27.5922 ms`（`-0.66%`），突露侧移 `+1.2 m` HZB 恢复与基线逐位一致（`visited=208 / groups=285 / selected=221 / recovered=2`）。
  - **支柱 B · 静态胜者 G-Buffer 复用（门 X 诚实否决，保留 `NativeExecutionBins.ts` 与 `NativeSurface.ts` 既有正确路径）**：
    - 全 5 场景真机实测（`r205-probe.json`、`r205-winner-stability.json`、`r205-short-tree-abba.json`）：① 静相机含生产 Halton 抖动时 `34.87%` 非空 8×8 tile 逐帧翻转，且余下 `65.13%` 同 winner tile 上 `86.15–86.42%` 法线（`RT2`）、`11.52%` 反照率（`RT0` max `57/255`）与 `11.48%` 粗糙度（`RT1`）受亚像素抖动变化（仅 `6.29%` tile 匹配），复用破坏 TSR 超分且违反边缘/ID 一致，锁抖动相则 16 相命中率 `0%`（全存需 `341–759 MiB`）；② 关抖动上限 `sameVisNonSkyTilesPct=99.15% / rt0Gt2=0%`（仅 ±1 LSB 时域抖动）；③ 裸 `24 B/px` 写回 + 8×8 比较硬件地板即需 `+0.3561 ms / +21.31 MiB`（`0.67×`）与 `+0.7716 ms / +47.46 MiB`（`1.0×`），已超过 `186`（`0.160 ms`）+ `193#0`（`0.080 ms`，全帧仅 71 非 MRT 像素）总和，而 `193#1`（`4.14 ms`）是动态光照波次溢出不可缓存、`364`（`1.47–1.58 ms` `depth32float` HW MRT）跳 tile 需改 stencil 或 `discard` 必然伤及快速运镜（`0%` 精确命中，`rt0Gt2=77.54%`，`rt2NormDiff=97.85%`）与突露（`53.87%` tile 变）。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）已通过分 hunk 精确暂存完整保留在工作树未暂存区。
