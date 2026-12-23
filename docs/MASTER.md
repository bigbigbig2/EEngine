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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01，推进至 R2.02）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.02](design/eengine-universal-runbook.md#r202) | READY | R2.01（R0、R1 全阶段 + R2.01 查询所有权与场景发布闭合） | `engine typecheck` 0 错；`ShadowAccelerationOwner.ts` 已删除、`engine/src` 零残留双所有权；L0 6 项点名严格单测 36/36 PASS；真机 GTX 1650 Ti Lab（`r201-world-scene-query.json`、`22.3 s`，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`，`console=4`：1×`/favicon.ico` 403 + 3×`powerPreference`）：无消费者零分配（`0 B`）、GI 开→关同代复用（`serial=2`、`64` 射线 `0` 差）、关 GI 时玻璃折射（`glassRoiOn=(236.06,125.22,108.31)` vs `Off=(236.22,125.27,108.29)`）与反射均直连唯一 `WorldSceneQuery`、换几何立即升代并迁命中（`6.8->2.35`）、未就绪实例 Core8/inline 返 `UNRESOLVED` 与 Shadow 设 `UNKNOWN`（不伪造 escape）；回归 5 项 Oracle（`gi-b1-scene-query` / `core8-frozen-meta` / `r107-omm-sidecar` / `glass-main-frame-alpha` / `caustics-fog-alpha`）全过；视觉原图/热图/4× 裁片自审通过 | 按 Runbook R2.02 启动有限栈最近命中（门 C）：读 `gi_cwbvh8.ts` 与 `QueryHeader` 推演后再实施 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.01（查询所有权与场景发布 · 门 C）已完成源码重构、L0/真机 Lab/回归验证与视觉自审**：
  - **核心实现（单所有权 `WorldSceneQuery` + 帧初一次性发布冻结快照 + 未就绪不伪造 escape）**：
    1. **新建唯一世界查询所有者 `engine/src/render/WorldSceneQuery.ts` 并删除 `ShadowAccelerationOwner.ts`**：统一持有唯一 `GiSceneLease`（`accountingOwner = "WorldSceneQuery"`）、`GiSceneMaterials`（按需求从 `"none" -> "coverage" -> "full"` 升档复用不重建）、按序 `SW-OMM` 表与 `opticsEpoch / ommEpoch`；每帧在全部 FrameGraph Pass 之前经 `encodeFrame(command, input)` 发布一次冻结 `WorldSceneQuerySnapshot`（同帧多视图共享），消除原 `SharedShadowVolume` 先于 `GI/world` 读取旧变换的帧内代分裂；无消费者时严格退役至 `null`（`0 B`）；发现 `!leasesValid` 或 Core8 元缓冲超预算时拒绝放行而非降级假绑定。
    2. **扩展 `GiSceneLease.ts` / `GiSceneQuery.ts` 精确预算与代追踪**：用类型化 `GiSceneLeaseOptions` 替换 `"ShadowAccel"` 魔数字符串，新增 `setNeedStandaloneTrace(need)` 支持 GI 关→开热升档而不重建 BVH/Lease；`estimateCutBudgetBytes` / `selectCut` 纳入 inline triangle cache（`52 B/tri`）与 Core8 元数据拷贝预算；新增 `leasesValid`、`addressEpoch`、`canEncodeCoreMeta` 与 `opticsEpoch / ommEpoch` 增量脏检测。
    3. **全部消费者改读冻结快照、彻底解耦 GI ready（`GiRenderer.ts`、`WorldRenderState.ts`、`FrameProgramBindings.ts`、`FrameProgramLowering.ts`、`RendererCore.ts`、`HybridReflectionsRuntime.ts`、`FogView.ts`、`SolidGlassRefractionPass.ts`、`RefractiveCausticsPass.ts`）**：`GiRenderer` 退为 `WorldSceneQuery` 消费者；`FrameProgramLowering` 删除双 `resolveShadowQuery` 与 7 处分散 `syncShadowOptics`；`HybridReflectionsRuntime` 脱离 `frame.gi && frame.gi.active` 门控并保留 `expectSurfaceCache: Boolean(frame.gi)` 避免热编译废 PSO；`set shadow_visibility_enabled(false)` 不再误杀玻璃/雾/反射所需查询结构。
    4. **着色器未就绪不伪造 escape（`engine/src/shaders/gi/gi_cwbvh8.ts`）**：`rfr_trace_with_alpha_candidate`、`rfr_trace_ray` 与 `gi_cwbvh8_shadow_trace` 对 `leafLimit == 0u`、缺失 `rootNode == 0xffffffffu` 或无效变换跟踪 `unresT`，不再静默跳过伪造 `RFR_QUERY_MISS / escaped = true`（Core8/inline 返 `RFR_QUERY_UNRESOLVED`、阴影设 `GI_CWBVH8_SHADOW_UNKNOWN`）。
  - **实测证据（GTX 1650 Ti，Gate C）**：
    - **L0 点名严格单测（36/36 PASS，`1 s`）**：`gi-scene-lease-recovery`（含新增 3 项 R2.01 零消费/错代拒绝/GI 切换复用单测）、`m2-direct-lighting-shadows`、`gi-scene-materials-routes`、`sssr`、`refl-hit-light-p1`、`card-i-m6-media-glass`。
    - **R2.01 真机 Lab（`.local/validation/R2.01/r201-world-scene-query.json`，`22.3 s`，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`；如实记录 `console=4`：1×宿主 `/favicon.ico` 403 + 3×Windows `powerPreference` 告警）**：Part A 无消费者 `hasWorldQuery=false / worldQueryBytes=0`；Part B 唯一 `WorldSceneQuery` 下 GI 开→关不重建 Lease（`serialOn=2` 保持一致、`64` 射线 `giToggleDiffs=0`）、关 GI 时玻璃折射（`glassRoiOn=(236.06,125.22,108.31)` vs `Off=(236.22,125.27,108.29)`）与反射均正常直连、场景几何替换立即升代（`serial 2->3`、`addressEpoch 4114926449->3332806352`、`swapHit 6.8->2.35`）；Part C 未就绪近面在 Core8（`unresolved`）、inline（`unresolved`）与 Shadow（`UNKNOWN` 位为真）均不伪造 escape，驻留远面仍命中 `ordinal 0`，空向正常 `escaped`。
    - **视觉自审（`.local/validation/R2.01/r201-glass-gi-{on,off,on-vs-off-heat4x,off-crop4x}.png`）**：原图与 4× 玻璃裁片确认关 GI 玻璃折射清晰无破面/无伪造逃逸；4× 差值热图背景墙与天空纯蓝零差，玻璃下方地面投影区因关闭 GI 移除红墙间接漫反射弹跳而呈合理橙色差值（未宣称全图零差）。
    - **真机回归（5/5 PASS，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`）**：`gi-b1-scene-query`（`console=2`）、`core8-frozen-meta`（`console=2`）、`r107-omm-sidecar`（`console=3`，`rayMismatches=0 / wrongGenFastResolved=0`）、`glass-main-frame-alpha`（`console=6`）、`caustics-fog-alpha`（`console=18`，均为 1×403 + N×`powerPreference`）。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts` 2 处、`ViewGeometryExecution.ts` 4 处、`RendererCore.ts` 2 处并行 hunks、`FrameProgramLowering.ts` 4 处并行 hunks）与全部未追踪用户文件均完整保留未污染（混合文件通过补丁过滤仅暂存本卡 hunks）。
