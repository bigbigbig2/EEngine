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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.10，推进至 R2.11）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.11](design/eengine-universal-runbook.md#r211) | READY | R2.10（R0、R1 全阶段 + R2.01–R2.10，其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存） | L0 3 项严格单测 17/17 PASS（0 s）；6 场景合成混淆矩阵 Lab（`r210-cert-confusion-lab.json`，全 6 场景实跑 CWBVH-8 `ind=[979, 813+96, 880, 880, 836+44, 898]`，`gpuErrors=[] / pageErrors=0 / failedReq=0 / console=2`）：`static` 覆盖 `71.20%`（`allLit TP=44,224 / FP=0`、`allDark TP=384 / FP=0`）、`rotating` `54.35%`（`TP=31,488+128 / FP=0`、`dynamicCaster=96`）、`thin_foliage_no_omm` & `thin_foliage_with_omm` `FP=0 / unknownMaterial=880`、`transmissive_glass` `65.00%`（`allLit TP=36,608 / FP=0 / unknownMaterial=44`）、`neg_missing_page_cut` `FP=0 / missingPage=925`，全部 `blkInvalid=0`；Atrium K12（`r210-atrium-cert-lab.json`，`1280×720`，`pageErrors=0 / failedReq=0 / console=1/腿`）：覆盖率与生成开销分列——`atrium_static` `tileCov=65.88%`（`allLit TP=40,000 / FP=0`、`allDark TP=567,104 / FP=0`、`blkInv=0`）、`atrium_k12_moving` `tileCov=64.67%`（`allLit TP=39,936 / FP=0`、`allDark TP=556,096 / FP=0`、`blkInv=0`、`dynamicCaster=503`、`unknownMaterial=1313`、`missingPage=629`），5 腿串行 ABBA（`disableTileEvidence true vs false`，门 E 不跳过新查询）：`362` `+0.4030 ms`（`1.0769->1.4799 ms`, CI `[+0.3847,+0.4213]`, `noiseAA=0.0150`）、`378` `-0.0852 ms`（`noiseAA=0.1311` 内）、`commandMs` `+0.1120 ms`（`noiseAA=0.4836` 内）；另连根修复两项 R1.07 遗留——`G:r107-omm-sidecar` PASS（无 OMM 混合边缘浅绿晕边完全消除，`meanAbsRgb=0.3247`）、`G:card-h2-v2-ultra-shadows` Gate 1+2（`microCube` `minContactVis<0.35`）通过（预存 Gate 3 MegaLightsV2 留待 R2.11 查修） | 按 Runbook R2.11 启动「只查不确定的太阳路径（门 P）」：先查修 `G:card-h2-v2-ultra-shadows` Gate 3（MegaLightsV2 柱后镜面遮挡 `ratio=1.037`）令整支 oracle 全绿；再用 R2.10 已验 `TileEvidence` 直出确定亮/暗项并利用 R2.08 同期动态 VSM PageHZB 消除空心动态包围盒固定 4-SPP 暴力查询，保留真实遮挡与彩透，以活动 K12 序列串行 ABBA 验证 `362+378+379+建图` 与 `commandMs` 净降及视觉自审 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.10（先验证太阳证书 · 门 E）已完成验收并闭合提交**：
  - **16 B/tile 显式 `SunShadowTileEvidence` 证书 + 保守双层 45 m 光锥证明 + R1.07 两项阴影遗留根修**：沿 `GpuVsmProjectionAbi.ts`、`vsm_cull_aux.ts`、`sun_shadow_v2.ts`、`SunShadowPass.ts`、`GpuScene.ts`、`GeometryQueryInstanceSnapshot.ts`、`GiSceneQuery.ts`、`WorldSceneQuery.ts`、`gi_cwbvh8.ts`：① 将 `VSM_PAGE_HZB_BUILD_WGSL` 改为严格保守 `floor(min_rz) / ceil(max_rz)` 量化并在第 64 字增加整页 `page_slot_minmax`（+4 B/slot = +16 KiB，0 额外 pass）；② Stage 1（`@binding(10)`，总存储绑定 `7 <= 8` Core，关态 0 B）经无锁 64 线程树规约输出 16 B/tile `SunShadowTileEvidence`（`certState ∈ {UNKNOWN, ALL_LIT, ALL_DARK}`、`[minBlockerM, maxBlockerM]`、`receiverSpanM`、`min/maxClipLevel` 及 7 项显式 `unknownReasons`：`missingPage / crossLayer / unknownMaterial / dynamicCaster / thinContact / mixedVis / blockersAmbiguous`），用「Tier 1 近环 8×8 HZB + Tier 2 外环整页 `slot_minmax`（覆盖完整 45 m 太阳光锥）+ 延迟精确 `depth32float` 3×3 纹素自平面复核」严密证明 `ALL_LIT`、以 `mm.y` 保守本影锥距证明 `ALL_DARK`，**严格遵守门 E 暂不跳过新查询**；③ 连根修复 R1.07 遗留 #1（`sun_shadow_v2.ts` 16-bit unorm 下界 `2e-4/1.5e-4` 在 4096 m 深度跨度下高达 `81.9/61.4 cm` 误将 30 cm `microCube` 判为 `all_lit`，修正为 `depth32float` 下界 `4e-6/2e-6` 后 `G:card-h2-v2-ultra-shadows` Gate 1+2 通过）与 R1.07 遗留 #2（无 OMM 时 `gi_cwbvh8.ts` 不再把 `AlphaTested` 伪造为实心 `OPAQUE` 方片，由 `WorldSceneQuery` 透传 `hasAlphaTestedCasters`/`hasUnbackedAlphaTestedCasters` 交 VSM SMRT 做原生纹理镂空，`r107-omm-sidecar` 混合边缘浅绿晕边 100% 消除）。
  - **实测（覆盖率与生成开销分列，全集 0 假阳性）**：L0 3 项点名严格单测（`card-h2-v2-ultra-shadows`、`m2-direct-lighting-shadows`、`gi-scene-query-stack`）**17/17 PASS（0 s）**；6 场景合成混淆矩阵 Lab（`r210-cert-confusion-lab.json`，全部实跑 CWBVH-8 `ind=[979, 813+96, 880, 880, 836+44, 898]`，`gpuErrors=[] / pageErrors=0 / failedReq=0 / console=2`）：`static` 覆盖 `71.20%`（`allLit TP=44,224/FP=0`、`allDark TP=384/FP=0`）、`rotating` `54.35%`（`TP=31,488+128/FP=0`、`dynamicCaster=96`）、`thin_foliage_no_omm` & `thin_foliage_with_omm` `FP=0 / unknownMaterial=880`、`transmissive_glass` `65.00%`（`allLit TP=36,608/FP=0 / unknownMaterial=44`）、`neg_missing_page_cut` `FP=0 / missingPage=925`，`blkInvalid=0`；Atrium K12（`r210-atrium-cert-lab.json`，`1280×720`）：`atrium_static` `tileCov=65.88%`（`allLit TP=40,000/FP=0`、`allDark TP=567,104/FP=0`、`blkInv=0`）、`atrium_k12_moving` `tileCov=64.67%`（`allLit TP=39,936/FP=0`、`allDark TP=556,096/FP=0`、`blkInv=0`、`dynamicCaster=503`、`unknownMaterial=1313`、`missingPage=629`），5 腿串行 ABBA（`disableTileEvidence true vs false`，`pageErrors=0 / failedReq=0 / console=1/腿`）：`362` 生成开销 `+0.4030 ms`（`1.0769->1.4799 ms`, CI `[+0.3847,+0.4213]`, `noiseAA=0.0150`）、`378` `-0.0852 ms`（`noiseAA=0.1311` 内，0 新跳过）、`379` `+0.0194 ms`（`noiseAA=0.0300` 内）、`commandMs` `+0.1120 ms`（`noiseAA=0.4836` 内）；`G:r107-omm-sidecar` PASS（`meanAbsRgb=0.3247`）；目视自审 `r107-new-without-sidecar.png`、`foliage-no-omm/with-omm.png` 与 `atrium-cert-on.png` 通过；另如实记录 `G:card-h2-v2-ultra-shadows` Gate 3（MegaLightsV2 柱后 `ratio=1.037`）预存失败留待 R2.11 查修。
- **并行文件保护**：R2.10 未触碰 4 个并行引擎文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-），全部并行 hunks 完整保留在工作树未暂存区。
