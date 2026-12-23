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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.07，推进至 R2.08）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.08](design/eengine-universal-runbook.md#r208) | READY | R2.07（R0、R1 全阶段 + R2.01–R2.07，其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存） | L0 `U:vsm-settings` + `U:vsm-sampling-publication` + `C:local-vsm` 21/21 PASS（0 s）；`G:vsm-n3` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=2`）；`G:vsm-foliage-static-dynamic` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=3`）；R2.07 真机欠账 Lab（`r207-debt-lab.json`，`pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]）：强制候选超单波（`demand=85 > 32`）实测 Wave 0 `issued=32 / pending=53 / sampledMissing=53 / sampledUnresolved=0 / staleDirtyValidLeaks=0 / uncommittedValidLeaks=0 / gpuVsCpuSampledMissingDiff=0`，Wave 1–3 续波依次排空（`aged=53/53/21`, `maxAge=1/2/3`, `continuation=24/32/21`, `pending=53->21->0`），静止帧 `s58–s60` 严格全零（`demand=0 / issued=0 / pending=0 / aged=0 / maxAge=0 / continuation=0 / sampledMissing=0 / sampledUnresolved=0`）且 `frameSerial` 递增，代峰值单调保留（`peakDemand=1963 / peakPending=1915 / peakAge=48 / peakSampledMissing=1912`）；关/开阴影旧 `VsmResources`（`ns 1 -> 2`）等待 `lastFence` 后安全销毁并收敛至 0 欠账；视觉自审确认 Wave 0（53 脏页未写）三环背墙阴影位置与收敛静帧一致、无旧影鬼影与漏光 | 按 Runbook R2.08 启动动静光空间分层（门 P）：沿 `VsmInvalidationPass.ts`、`VsmAtlasRasterPass.ts`、`vsm_depth_bounds.ts`、`vsm_caster_invalidation.ts` 与 VSM 采样，将单池静动分层推广至刚体移动 caster（如中庭三环），保证静态深度不可变 + 稀疏动态 overlay 同方向取最近深度后再滤波（严禁相乘两张已滤可见度），删移动物牵连的静态重画，以 `G:vsm-foliage-static-dynamic`、三环贴墙/交叠/脱离逐 tap 对照与串行 ABBA 验收 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.07（受限页与真实欠账 · 门 C）已完成验收并闭合提交**：
  - **按页承诺发布与删除未写页沿用旧有效位**：从 `vsm_sampling_publication.ts` 彻底删除 `override retain_committed_dirty`，任何未提交（`reserved_0 == 0`）或未写入的脏页（`(flags & 6u) != 0` 且非分离静态已缓存页）严格发布 `VSM_QUERY_DIRTY`；在 `vsm_allocate_pages.ts:publish_dirty` 对未选中与 `max_tris` 截断回退的脏页重新标记 `descriptor_mutations`，确保下游 `vsm_query_directional` 走有效相邻/粗页回退、`SunShadow` 走同帧精确 CWBVH-8 保守复查。
  - **按 `frameSerial` 重置的真实欠账计数与旧页 fence 安全**：复用现有 256 B `overflowCounters`（0 额外显存），在 `VsmResources.ts` 显式定义 `VSM_DEBT_TELEMETRY_WORDS`（`0..16` 共 68 B 每 `frameSerial` 重置：`pending/frameSerial/demand/issued/aged/maxAge/continuation/sampledMissing/sampledUnresolved/generation`；`17..20` 代内单调峰值，仅 `fullInvalidate`/epoch 重置清除）及 `diagnostics().debt` 与 `retireAfterFence(fence)`；在 `VsmSamplingPublicationPass.ts` pass `210` 末尾合批运行 `audit_sampled_debt` 核对屏幕需求页与实际发布描述符。
  - **实测与视觉自审**：L0 `U:vsm-settings` + `U:vsm-sampling-publication` + `C:local-vsm` 21/21 PASS（0 s）；`G:vsm-n3` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=2`）；`G:vsm-foliage-static-dynamic` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=3`）；真机 Lab（`r207-debt-lab.json`，`pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]）：强制 `demand=85 > 32` 单波预算时 Wave 0 `issued=32 / pending=53 / sampledMissing=53 / sampledUnresolved=0 / staleDirtyValidLeaks=0 / uncommittedValidLeaks=0 / gpuVsCpuSampledMissingDiff=0`，随后 3 个续波按 `32/32/21` 排空（`aged=53/53/21`, `maxAge=1/2/3`, `continuation=24/32/21`），静止帧 `s58–s60` 全部欠账严格归零且 `frameSerial` 递增，关/开阴影旧 `VsmResources` 等待 fence 后销毁且重开收敛 0 欠账；视觉自审确认 Wave 0（53 脏页未写）三环背墙阴影位置与收敛静帧完全一致（无旧影鬼影/漏光；全图 `meanAbsRgb=5.48 / ssim=0.8975` 来自 Wave 0 刚跳变后 TSR/GI 历史未积累完 6 帧的颗粒差与右夹层 GI 波动，如实记录）。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）本卡未触碰，仍完整保留在工作树未暂存区。
