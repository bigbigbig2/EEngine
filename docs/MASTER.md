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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.06，推进至 R2.07）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.07](design/eengine-universal-runbook.md#r207) | READY | R2.06（R0、R1 全阶段 + R2.01–R2.06，其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存） | L0 `U:vsm-sampling-publication` + `C:local-vsm` 10/10 PASS（0 s）；`G:vsm-n3` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=2`）；`r206-local-cases.json` 7/7 PASS（K12 旋转、移除首/末重叠物并标记 `descriptorMutations`、物理槽 remap、abort 0 差、clip remap 全重建，`console=2 / pageErrors=0`）；Atrium K12 五腿串行 ABBA（`r206-k12-abba.json`，11/11 基线隔离，每腿 `pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]）：对照基线全重建 **`spatialDiffWords=0 / spatialMissedBits=0 / demandTotal=1957 vs 1957 / demandDiffWords=0 / demandMissedPages=0`**，静帧反例 `occ202=0 / occ209=0`；**`202` `0.3631 -> 0.0476 ms`（`-86.89%`，95% CI `[-0.3174, -0.3137]`，`17.5×` `noiseAA=0.0180 ms`）**、**`209` `0.7863 -> 0.4258 ms`（`-45.85%`，95% CI `[-0.3912, -0.3300]`，`22.4×` `noiseAA=0.0161 ms`）**、**`210` `0.0450 -> 0.0135 ms`（`-70.08%`，`26.3×` `noiseAA=0.0012 ms`）**、**VSM 更新总和 `202+209+210` `1.1945 -> 0.4869 ms`（`-59.24%`，95% CI `[-0.7391, -0.6761]`，`31.2×` `noiseAA=0.0227 ms`）**、**整帧 `commandMs` `57.8835 -> 56.9631 ms`（`-0.9205 ms / -1.59%`，95% CI `[-1.3728, -0.4683]`，上界 `4.3×` 低于 `-noiseAA=-0.1094 ms`）**；视觉自审原图/8×热图/4×裁片确认阴影边缘零漏光无漂移（`meanAbsRgb=2.63 / p95=8.67 / ssim=0.9771`，处于 Atrium 跨启 GI 随机辐射度缓存本底 `3.48 / 0.9752` 内） | 按 Runbook R2.07 启动受限页与真实欠账（门 C）：沿 `VsmResources.ts:389`、`VsmAllocatePagesPass.ts`、`vsm_allocate_pages.ts:534`、`VsmSamplingPublicationPass.ts`、`vsm_sampling_publication.ts`、`vsm_page_commit.ts` 实现按页承诺与 generation 发布，删除未写页沿用旧有效位（`retain_committed_dirty`），建立按 `frameSerial` 重置的真实欠账计数（`demand / issued / aged / sampledMissing / continuation / peak`）并做 `U:vsm-settings` 与超单波真机 Lab 验证 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.06（方向页的局部失效 · 门 P）已完成验收并闭合提交**：
  - **三代分离与逐页引用计数增量更新**：在 `VsmGeneration.ts` 显式拆分 `projectionEpoch` / `coverageEpoch` / `contentEpoch`；在 `VsmResources.ts` 新增 `spatialCoverageCounts`（`virtualEntryCount × 8 B` 深度+滤波逐页计数）及 `noteSpatialDelta` / `spatialDelta`，同步修复 `spatialCoverage` 未初始化全零导致独立 `G:vsm-n3` 失败的根因（初始化保守 `0xffffffff`，首帧 `fullSpatialRebuild` 清空并发布精确位图）；在 `VsmDepthBoundsPass.ts` 与 `vsm_spatial_coverage.ts` 拆分 `fullSpatialRebuild`（仅投影/clip/lightSize/deferral/WPO 配置变化）与 `incrementalSpatialDelta`（局部运动/增删/remap），通过 2D `(damage_idx × clip_level)` 并行 WG×64 + 精确对称差 `(old \ new) ∪ (new \ old)` 无竞争两阶段更新（`prepare_delta -> delta_counts -> delta_sync_bits -> indirect publish`）仅对翻转页写入 `descriptorMutations`，消除局部运动致全域清空与 1,542 WG 全表刷新；从 `FrameProgramLowering.ts` `vsm-receiver-job` key 剥离 `casterRevision`/`windGeneration`/`contentRevision`；在 `VsmSamplingPublicationPass.ts` 删除 3 个冗余 `VSM legacy dirty` PSO 与分支；在 `vsm_receiver_demand.ts` / `VsmReceiverDemandPass.ts` 升级 `expand_support` 为每活跃字 32 lane 并行扩张（2 active words/WG indirect）并按太阳盘包络跳过冗余 8-tap，同时合并计算 pass。
  - **实测与视觉自审**：L0 `U:vsm-sampling-publication` + `C:local-vsm` 10/10 PASS（0 s）；`G:vsm-n3` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=2`）；`r206-local-cases.json` 7/7 PASS（K12 6 步旋转、移除重叠首/末物、remap、abort 0 差、clip remap 全重建均与 CPU 全重建 0 字差，`console=2 / pageErrors=0`）；Atrium K12 五腿串行 ABBA（`r206-k12-abba.json`，`11/11` 基线隔离，每腿 `pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]）：`spatialCoverage` 与 `requestedPages`（`1957` 页）均与基线全重建 **0 字差异（漏页 0）**，静帧反例 `occ202=0 / occ209=0`；**`202` `0.3631 -> 0.0476 ms`（`-86.89%`）**、**`209` `0.7863 -> 0.4258 ms`（`-45.85%`）**、**`210` `0.0450 -> 0.0135 ms`（`-70.08%`）**、**`202+209+210` `1.1945 -> 0.4869 ms`（`-59.24%`，95% CI `[-0.7391, -0.6761]`，`31.2×` `noiseAA=0.0227 ms`）**、**整帧 `commandMs` `57.8835 -> 56.9631 ms`（`-0.9205 ms / -1.59%`，95% CI `[-1.3728, -0.4683]`，`noiseAA=0.1094 ms`）**；目视自审原图/8×热图/4×裁片确认阴影边界与三环轮廓零漏光零偏移（`meanAbsRgb=2.63 / p95=8.67 / p99=18 / ssim=0.9771`，右夹层暗区低频暖斑与 Atrium 跨启 GI 随机缓存本底一致，如实记录不宣称静态零差）。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）已通过分 hunk 精确暂存完整保留在工作树未暂存区。
