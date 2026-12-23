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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.08，推进至 R2.09）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.09](design/eengine-universal-runbook.md#r209) | READY | R2.08（R0、R1 全阶段 + R2.01–R2.08，其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存） | L0 5 项严格单测 35/35 PASS（1 s）；`G:vsm-foliage-static-dynamic` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=3`）；`G:vsm-n3` PASS（`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=2`）；纯 VSM 逐 tap 对照 Lab（`r208-tap-parity.json`，`pageErrors=0 / console=3`）：三环贴墙/交叠与脱离全稳态 `staticDirtyPages=0 / staticTriangles=0`，42/42 活跃 VSM 页 `172,032/172,032` 深度纹素与整图统一参考逐纹素一致（`mismatchedTexels=0 / maxAbsDepthDiff=0`），贴墙交叠与脱离成图均 **`mae=0 / rmse=0 / ssim=1.0 / changedPxPct=0%`**（零旧印、脱离页立即释放 `composite_slot`）；Atrium K12 五腿串行 ABBA（`r208-k12-abba.json`，20/20 隔离、`pageErrors=0 / failedReq=0 / console=1`）：`staticDirtyPages 48->0`、`staticTriangles 71,248->0`、`incidences 71,248->15,934 (-77.6%)`、`usedCompositeSlots=50`（+0 B 显存）；`raster199_336` **`0.3034->0.0345 ms (-88.61%, 12.4× noiseAA)`**、`stream205_206` **`0.2057->0.1955 ms (-4.98%, 5.7× noiseAA)`**、`vsmBuild` **`0.7558->0.5516 ms (-27.02%, 95% CI [-0.2302,-0.1782], 5.2× noiseAA=0.0344)`**、`sun378` `8.7546->8.4950 ms`（零采样新增税）、`commandMs` `56.9123->56.4638 ms`（`-0.79%`，两对均负 `[-0.2820,-0.6149]`，95% CI `[-0.8656,-0.0313]`，如实注明 `noiseAA_max=0.7120 ms`）；Atrium 原图/热图/4× 裁片视觉自审通过 | 按 Runbook R2.09 启动局部灯面复用（门 P）：沿 `LocalVsmPass.ts:467/997`、`vsm_local_allocate.ts:333/596`、`vsm_local_raster.ts`、`LocalVsmResources.ts`，在局部光 VSM 上复用同一静态深度 + 稀疏动态 overlay 规则（同方向取最近深度后再滤波），删单面动态移动时整页逐出重绘静态 back items 与伪 `static_dirty` 计数，修复收敛静帧早退沿用上次计数；以 `C:local-vsm`、`G:vsm-local-invalidation`、五灯只动一 caster Lab 及 Atrium K12 五腿串行 ABBA 验收 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.08（动静光空间分层 · 门 P）已完成验收并闭合提交**：
  - **单池不可变静态深度 + 稀疏动态 overlay（同方向先合最近深度再滤波）**：将 `VsmAtlasRasterPass`/`VsmAllocatePagesPass`/`ShadowMeshletBounds`/`ShadowDirtyDomain`/`RendererCore` 的静动分离从 `windWpoActive` 解绑至全场景刚体/蒙皮移动 caster（`DynamicShadowCaster`），修复 5 处漏检 `DynamicShadowCaster` 导致纯动态帧静动金字塔误剔除的根因（`GpuFrameInstanceAbi.ts`、`GpuInstanceGroups.ts`、`view_geometry_cull.ts`、`view_geometry_selection.ts`）；在现有 256 B `VsmRasterStatus`（+0 B 显存）内嵌入 1024-bit `dynamic_page_mask`，由 `vsm_geometry.ts:emit_triangles` 标记真实含动态三角的页，`seed_dynamic_sw`/`flush_sw_page`/`build_page_hzb` 跳过纯静态页与脱离页，`vsm_page_commit.ts` 仅对命中 `dynamic_page_mask` 的页保留 `composite_slot`、脱离或纯静态页立即释放 `composite_slot` 并切回不可变静态 slot（零旧印）；修复 `vsm_allocate_pages.ts` 无额外动态预算时 `oldest_is_dynamic` 越界溢出（`failure=32`）并删除 `vsm_sampling_publication.ts` 对未写动态页的旧有效位放行。
  - **实测与视觉自审**：L0 5 项严格单测 **35/35 PASS（1 s）**；`G:vsm-foliage-static-dynamic` PASS（`console=3`）、`G:vsm-n3` PASS（`console=2`）；纯 VSM 逐 tap Lab（`r208-tap-parity.json`，`console=3 / pageErrors=0`）：贴墙/交叠与脱离稳态均 `staticDirtyPages=0 / staticTriangles=0`，42/42 活跃 VSM 页 `172,032/172,032` 纹素 `maxAbsDepthDiff=0 / mismatchedTexels=0`，成图 `mae=0 / ssim=1.0 / changedPxPct=0%`（零旧印）；Atrium K12 五腿串行 ABBA（`r208-k12-abba.json`，`20/20` 隔离，每腿 `console=1 / pageErrors=0 / failedReq=0`）：`staticDirtyPages 48->0`、`staticTriangles 71,248->0`、`incidences 71,248->15,934 (-77.6%)`、`usedCompositeSlots=50`（+0 B 显存），`raster199_336` **`0.3034->0.0345 ms (-88.61%, 12.4× noiseAA)`**、`stream205_206` **`0.2057->0.1955 ms (-4.98%, 5.7× noiseAA)`**、`alloc198` `0.2027->0.2763 ms`（`+0.0736 ms` 复合槽配对）、`vsmBuild` **`0.7558->0.5516 ms (-27.02%, 95% CI [-0.2302,-0.1782], 5.2× noiseAA=0.0344)`**、`sun378` `8.7546->8.4950 ms`（`-2.97%`，零采样新增税）、`buildPlusSun` `9.5105->9.0468 ms`（`-4.88%`）、`commandMs` `56.9123->56.4638 ms`（`-0.79%`，两对均负 `[-0.2820,-0.6149]`，95% CI `[-0.8656,-0.0313]`，如实注明 `noiseAA_max=0.7120 ms`）；Atrium 原图/4× 裁片确认吊环与百叶阴影一致无漏光无鬼影，8× 热图 `mae=0.010859 / ssim=0.97407` 亮块位于右夹层 GI 本底噪声区（与 `A1↔A2` 本底 `ssim=0.9752` 一致）。
- **并行文件保护**：提交 R2.08 时已对混合文件 `RendererCore.ts` 执行 hunk 级过滤，4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）全部并行 hunks 仍完整保留在工作树未暂存区。
