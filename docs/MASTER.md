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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.09，推进至 R2.10）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.10](design/eengine-universal-runbook.md#r210) | READY | R2.09（R0、R1 全阶段 + R2.01–R2.09，其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存） | L0 3 项严格单测 29/29 PASS（0 s）；五灯 1 移动 caster Lab（`r209-five-lights-lab.json`，`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=2`）：19 个未受影响面 `untouchedFaceDirtyMax=0`（0 写），稳态 `staticDirty 20.125->0`、`dynamicOnly 0->20.125`、`emittedDrawItems/opaqueBackItems 226.375->20.125 (-91.11%)`、`realVertexSlots 86,928->7,728 (-91.11%)`，`+X/+Z` 45° 跨面接缝+静态柱交叠与脱离复原均 `mae=0 / ssim=1.0 / psnrDb=93.1–95.1 dB / changedPxPct=0%`，24 静帧收敛早退严格清零 `diagnostics`/`dirtyPages`（对照基线残留 `requestedPages=142`）；Atrium K12 五腿串行 ABBA（`r209-k12-abba.json`，9/9 隔离、`pageErrors=0 / failedReq=0 / console=1`）：`staticDirty 46->0`、`dynamicOnly 0->46`、`emittedDrawItems/opaqueBackItems 5,265->1,082 (-79.45%)`、`realVertexSlots 2,021,760->415,488 (-79.45%)`、`activeCompositeSlots=95`（统一单池，+0 B 图集显存、`scratchDepth +2.12 MiB` 关态 0 B），`341+342` `0.1467->0.1546 ms`（`noiseAA=0.0235` 内）、**`343 LocalVSM/raster` `0.8922->0.2498 ms (-72.00%, 95% CI [-0.6779,-0.6069], 57.4× noiseAA)`**、**`341+342+343` `1.0389->0.4044 ms (-61.07%, 32.4× noiseAA)`**、**`344` 消费 `1.0382->1.0317 ms`（`-0.63%`，0 新增采样税）**、**`341..344` 合计 `2.0771->1.4362 ms (-30.86%, 19.9× noiseAA)`**、**整帧 `commandMs` `56.7409->55.9093 ms (-0.8316 ms / -1.47%, 95% CI [-1.2855,-0.3777], 1.26× noiseAA=0.6580)`**；另如实记录 `G:local-vsm` Gate 2 与 `f295f20c4` 逐帧位级一致（均 `hits=739/740, dirty=1`，预存 4×4 16 相 vs 4 预热帧差异）及 `G:vsm-local-invalidation` 为方向 VSM 预存 `VSM_BORDER=0` gutter 断言；视觉自审通过 | 按 Runbook R2.10 启动太阳阴影证书验证（门 E）：沿 `SunShadowPass.ts`、`sun_shadow_v2.ts` 生成显式 `TileEvidence` blocker 深度区间与 `unknown` 标志（暂不跳过真实查询），并顺带查清 R1.07 预警的 `G:card-h2-v2-ultra-shadows` `microCube` 接触阴影与无 OMM 混合边缘 tile 浅绿晕边根因；以 `U:card-h2-v2-ultra-shadows` 与 Lab `378` 静态/旋转/薄叶/透玻璃逐像素混淆矩阵验收（宣称全亮/全暗假阳性严格 0） |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.09（局部灯面复用 · 门 P）已完成验收并闭合提交**：
  - **统一单池不可变静态深度 + 按需稀疏动态 overlay（同方向先合最近深度再滤波）**：沿 `GpuLocalVsmAbi.ts`、`LocalVsmResources.ts`、`vsm_local_allocate.ts`、`vsm_local_raster.ts`、`LocalVsmPass.ts`，在现有 `localSlotCount` 统一物理池内按需配对 `LOCAL_VSM_FLAG_COMPOSITE_SLOT`（纯静场景 0 槽损耗，+0 B 图集显存，惰性 `scratchDepth` 仅 `2.0 MiB` 且 A5 关态 0 B），将 overlay 状态尾拼于 `dirtyFaceMask`（保持 `cull_and_bin` 严格 `<=10` storage 绑定）。`collect_caster_damages` 区分静态拓扑/身份转换与稳态动态位移；`invalidate_stale_slots` 对稳态动态命中保留不可变静态槽并标 `DIRTY|DYNAMIC_ONLY`；`allocate_and_emit_dirty` 删除伪 `static_dirty` 计数并设空静态清页间接实例为 `0`；`cull_and_bin` 拆 6 桶并在 `static_dirty_count==0` 时早退静态 caster；`prepare_dynamic_overlay` 跳过已配对稳态的 `meta_table` 扫描，经 `16×16×4` 并行 `copy_static_to_scratch` + `flush_scratch` (`depthCompare:"always"`) + 动态光栅 (`depthCompare:"greater"`) 在单次深度合并后采样（0 采样税），`finalize_dynamic_overlay` 立即释放脱离/纯静页复合槽回退静态槽（零旧印）；收敛静帧早退增加 `clearBuffer(diagnostics/dirtyPages)` 彻底消除静止计数沿用上次。
  - **实测与视觉自审**：L0 3 项严格单测 **29/29 PASS（0 s）**；五灯（4 点光+1 聚光 = 25 面）仅动 1 caster Lab（`r209-five-lights-lab.json`，`gpuErrors=0 / pageErrors=0 / failedReq=0 / console=2`）：19 个未受影响面 `untouchedFaceDirtyMax=0`，稳态 `staticDirty 20.125->0`、`dynamicOnly 0->20.125`、`emittedDrawItems/opaqueBackItems 226.375->20.125 (-91.11%)`、`realVertexSlots 86,928->7,728 (-91.11%)`，`+X/+Z` 45° 跨面接缝+静态柱交叠与脱离复原均 **`mae=0 / ssim=1.0 / psnrDb=93.1–95.1 dB / changedPxPct=0%`**，24 静帧收敛早退清零 `diagnostics`/`dirtyPages`（对照基线残留 `142`）；Atrium K12 五腿串行 ABBA（`r209-k12-abba.json`，`9/9` 隔离，每腿 `console=1 / pageErrors=0 / failedReq=0`）：`staticDirty 46->0`、`dynamicOnly 0->46`、`emittedDrawItems/opaqueBackItems 5,265->1,082 (-79.45%)`、`realVertexSlots 2,021,760->415,488 (-79.45%)`、`activeCompositeSlots=95`，`341+342` `0.1467->0.1546 ms`（`noiseAA=0.0235` 内）、**`343 LocalVSM/raster` `0.8922->0.2498 ms (-72.00%, 95% CI [-0.6779,-0.6069], 57.4× noiseAA=0.0112)`**、**`341+342+343` `1.0389->0.4044 ms (-61.07%, 32.4× noiseAA=0.0196)`**、**`344` 消费 `1.0382->1.0317 ms`（`-0.63%`，`noiseAA=0.0126` 内，0 消费税）**、**`341..344` 合计 `2.0771->1.4362 ms (-30.86%, 95% CI [-0.6798,-0.6021], 19.9× noiseAA=0.0322)`**、**整帧 `commandMs` `56.7409->55.9093 ms (-0.8316 ms / -1.47%, 两对均负 [-1.1340,-0.5292], 95% CI [-1.2855,-0.3777], 1.26× noiseAA=0.6580)`**；另如实记录 `G:local-vsm` Gate 2 与 `f295f20c4` 逐帧位级一致（均 `hits=739/740, dirty=1`，预存 4×4 16 相 vs 4 预热帧差异）及 `G:vsm-local-invalidation` 为方向 VSM 预存 `VSM_BORDER=0` gutter 断言；Atrium 右上聚光灯与吊环阴影热图近黑（`ssim=0.9837`，亮块位于右夹层 GI 辐射度缓存本底区）。
- **并行文件保护**：R2.09 未触碰 4 个并行引擎文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-），全部并行 hunks 完整保留在工作树未暂存区。
