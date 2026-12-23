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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.11，推进至 R2.12）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.12](design/eengine-universal-runbook.md#r212) | READY | R2.11（R0、R1 全阶段 + R2.01–R2.11，其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存） | L0 点名严格单测 18/18（0 s）+ 离线 OMM 回归 15/15（6 s）；`G:card-h2-v2-ultra-shadows` **5/5 全绿**（含顺带根修 Gate 3 MegaLightsV2 `mlPillarShadowRatio=0.009`、Gate 4 玻璃彩透 `R/G=117.5` 与 Gate 5 VSM SW-OMM `swOmmOpaqueShadowVis=0 / swOmmSkipRate=0.9414`，`errors=[] / pageErrors=[] / failedReq=[] / console=3`[1×403+2×`powerPreference`]）；`G:r107-omm-sidecar` PASS（`rayMismatches=0 / meanAbsRgb=0.3355`，`console=3`）；Atrium K12 活动运动实测（`r211-k12-abba.json`，`1280×720`，`pageErrors=0 / failedReq=0 / console=1/腿`）：① 覆盖率与零假阳性 `atrium_static 74.13%`（`TP=683,200 / FP=0`）、`atrium_k12_moving 72.85%`（`TP=671,616 / FP=0`，含动态锥内 `dynDark TP=256 / FP=0`）；② 独立插桩追踪工作量审计（6 活动帧，A→B）：`sh_trace` 调用 **`164,883 -> 135,176`（`-18.02%`）**、动态锥调用 **`52,730 -> 15,172`（`-71.23%`）**、BLAS 节点 **`1,621,133 -> 900,496`（`-44.45%`）**、三角测试 **`3,972,666 -> 2,533,716`（`-36.22%`）**、逐像素三角 P95 **`96 -> 44`（`-54.17%`）** / P99 `368 -> 101` / Max `1216 -> 316`（关闭审计后 0 B）；③ 无插桩 5 腿串行 ABBA（活动三环，非冻结对照）：`362` `1.4882 -> 1.5487 ms`（`+0.0605 ms`）、**`378` `8.5349 -> 3.1479 ms`（`-5.3871 ms / -63.12%`，`14.1×` `noiseAA=0.3829 ms`）**、`379` `2.6194 -> 2.4749 ms`（`-0.1445 ms / -5.52%`）、**`362+378+379+建图` `13.7143 -> 8.2185 ms`（`-5.4958 ms / -40.07%`）**、**整帧 `commandMs` `56.4772 -> 51.0486 ms`（`-5.4286 ms / -9.61%`，`10.6×` `noiseAA=0.5105 ms`，95% CI `±0.3320 ms`）**；直接 `sunShadowMask` 1:1 差异（`r211-mask-diff.json`，`mae=0.000943 / ssim=0.99708 / changedPxPct=0.626%`）与叶孔/窗格/贴地/移动边/玻璃 4× 裁片目视自审通过 | 按 Runbook R2.12 启动「阴影历史只处理必要区域（门 X，含 R2 阶段末集中 L2 复核）」：基于已验 `TileEvidence` 在 `379` `TemporalAccum` 中以 3×3 邻域一致有效硬影直写替代全局 `!transmissive && !hasMovingInstances` 禁令，保留 1-tile halo 与变化边，逐子 dispatch 分计 temporal/各层/合成、实测 K12 遮挡翻转与首次暴露当帧失效、以 5 腿串行 ABBA 验净胜（按门 X 诚实决策），随后执行 Runbook R2 阶段末集中 L2 复核（动态中庭 + 近缝 + 植被，分别开关 GI 保留投影）后闭合 R2 停在 `R3.01 READY` |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.11（只查不确定的太阳路径 · 门 P）已完成验收并闭合提交**：
  - **证书唯一短接权威 + 删宽动态包围域固定 4-SPP + 顺带根修 `G:card-h2-v2-ultra-shadows` Gate 3/4/5**：沿 `sun_shadow_v2.ts`、`gi_cwbvh8.ts`、`SunShadowPass.ts`、`OpaqueDeferredLightingPass.ts`、`Material.ts`、`StandardMaterial.ts`、`ResidentClusterPage.ts`：① Stage 1 以 R2.10 已验 0-FP `TileEvidence` 取代旧 8 m `all_lit`/`lit_m_raw` 启发式，Tier-1 `scan_m = min(cert_lit_m_raw, 2.75)`，利用 R2.08 当帧动态合成页在 `desc.status == VSM_QUERY_FINE` 时于移动锥内复用安全 PageHZB 证明，允许纯不透明本影 `cert_cone_dark` 对 `trans_hit_px` 像素直出（`0 * T_glass === 0`），压缩 4 项规约数组为 `vec4f[64]` 并将活动 tile 间接队列由 4 槽（64 B）瘦身为 2 槽（32 B）；② Stage 2 彻底删除空心动态 AABB 固定 4-SPP 暴力查询与 2 支 `dynamic4Spp` PSO，统一走 `<=44 VGPR` 0-spill 1-SPP STBN 分层 CWBVH-8（另附编译期门控冷审计 `traceAuditEnabled = false` 关态 0 B / 0 开销）；③ Stage 4 删除 `is_dyn_4spp` / `SIGMA_INNER_4` 与冗余全屏 `sun_ray_hits_moving_aabb`，统一走逆方差 1-SPP SIGMA；④ 顺带连根修复 `SunShadowPass` 异步编译 `useTint` 绑定组匹配与销毁期 `PipelineDeviceDestroyedError`、`OpaqueDeferredLightingPass` CWBVH 就绪瞬态复位 MegaLightsV2 历史（Gate 3）、`Material.transparent` 令 Alpha-Blended Beer-Lambert 玻璃进入 `transparentCasterBounds`（Gate 4），以及 `ResidentClusterPage.ts` 去除无 `GeometryQueryPage` 时对 `web-runtime` 重排 meshlet 伪造顺序 `assetTriCursor` 的缺陷（Gate 5 VSM SW-OMM `swOmmOpaqueShadowVis 0.503 -> 0.000`）。
  - **实测证据（全部实盘落盘 `.local/validation/R2.11/`）**：L0 点名严格单测 18/18（0 s）+ 离线 OMM 回归 15/15（6 s）；`G:card-h2-v2-ultra-shadows` **5/5 全绿**（`vsmStaticAtlasBytes=0 / sunMinContactVis=0.094 / mlPillarShadowRatio=0.009 / glassR/G=117.5 / swOmmSkipRate=0.9414 / swOmmOpaqueShadowVis=0 / swOmmTranspLitVis=1`，`errors=[] / pageErrors=[] / failedReq=[] / console=3`[1×403+2×`powerPreference`]）；`G:r107-omm-sidecar` PASS（`rayMismatches=0 / meanAbsRgb=0.3355`，`console=3`）；Atrium K12（`r211-k12-abba.json`，`1280×720`，`pageErrors=0 / failedReq=0 / console=1/腿`）：覆盖率 `static 74.13% / moving 72.85%` 跨 1.35M 像素 **0 FP**；独立插桩 6 活动帧工作量 `tiles 3,209.8->3,161.2`（`trans 16->11`）、`lanes 137,279->135,176`、`sh_trace 164,883->135,176 (-18.02%)`、`dynCone 52,730->15,172 (-71.23%)`、`tlas 6.27M->5.04M (-19.70%)`、`blas 1.62M->0.90M (-44.45%)`、`tri 3.97M->2.53M (-36.22%)`、逐像素三角 **`P50/P95/P99/Max = 16/96/368/1216 -> 16/44/101/316`**（P95 `-54.17%`，关审计 0 B）；无插桩 5 腿串行 ABBA（活动三环）：`362 1.4882->1.5487 ms (+0.0605)`、**`378 8.5349->3.1479 ms (-5.3871 ms / -63.12%, 14.1× noiseAA)`**、`379 2.6194->2.4749 ms (-0.1445 ms / -5.52%)`、**`362+378+379+VSM 13.7143->8.2185 ms (-5.4958 ms / -40.07%)`**、**整帧 `commandMs 56.4772->51.0486 ms (-5.4286 ms / -9.61%, 10.6× noiseAA=0.5105, ci95=±0.3320)`**；直接 `sunShadowMask` 差异 `mae=0.000943 / ssim=0.99708 / changedPxPct=0.626%`（99.37% 静态零差，仅移动环半影 1-SPP vs 4-SPP 边有柔和差），全图/叶孔/窗格/贴地/玻璃/移动环 4× 裁片目视自审无漏光无晕边。
- **并行文件保护**：R2.11 未触碰 4 个并行引擎文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-），全部并行 hunks 完整保留在工作树未暂存区。
