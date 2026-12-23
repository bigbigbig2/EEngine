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

**R0 阶段与 R1.01–R1.03（记录真正首用 DAG、按实际消费编译、削掉遍历入口的无关展开）已全部实测收口并独立提交，现推进至 R1.04（压缩 SHaRC 调用树）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.04](design/eengine-universal-runbook.md#r104) | READY | R1.03（含 R0、R1.01–R1.03 及 R1.03 补充） | `U:view-geometry-r2` + 3 项几何/管线契约（23/23 PASS，含 `ViewGeometryExecution`/`PrecipitationOcclusionPass`/`LocalVsmPass` 深树 `>12` 按需懒编译正负控）；K14 单模块 fresh DXC：`traverse_level1_bvh` `4,531.5 -> 997.6 ms (-78.0%)`；`G:view-geometry-precull` 5 项全绿（含不规则 3-root `visited=5/groups=4/clusters=4`、HZB 单帧恢复 0 空帧与 14 层深树实机 `visited=29/groups=15/clusters=15`）；Atrium `1920×1080`：`traverse_level1_bvh 10,586.8 -> 1,588.5 ms (-85.0%)`、`firstFullMaterial 26.66 -> 21.58 s (-5.08 s)`、`activeWallUnion 23.93 -> 18.86 s (-21.2%)`、`serviceTimeSum 125.09 -> 96.41 s (-22.9%)`、`Geometry/first traversal` 单腿对照未见回退（`1.045 -> 1.001 ms` @ `0.67×` / `1.070 -> 1.012 ms` @ `1.0×`，未做串行 ABBA）；全栈 Bistro `--geometry-mib=512`：`traverse_level1_bvh 9,783.7 -> 1,350.8 ms (-86.2%)`、`material-upgrade activeWall 10.17 -> 4.22 s (-58.5%)`、`firstFullMaterial 20.58 -> 16.20 s (-4.38 s)`、`firstFullOptical 39.44 -> 31.74 s (-7.70 s)`（注：`capture.json` 含 `errors: 10`，均为 `.oepack` 分片 `requestfailed: net::ERR_ABORTED`，`failed=0`） | 按 Runbook R1.04 & §11.4 压缩 `gi_surface_cache.ts`、`gi_surface_cache_cwbvh8.ts`、`gi_screen_probe.ts` 的 world shade 与 split shade 中 SHaRC 调用树（抽取共享 key/有效域查找，删同一着色点重复 hash 展开） |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.03（削掉遍历入口的无关展开）及补充加固已按 Runbook 与 §11.4 完成实现、实测并收口**：
  - **核心实现（不增遍历轮次、候选集与顺序约束逐位等价）**：① **`view_geometry_selection.ts` 遍历入口瘦身与独立准备模块**：合并 `traverse_level1_bvh` 中双份 `evaluate_bvh_node_resolved`/`evaluate_bvh_node` 调用点与双份 `eengine_geometry_product_resolve_asset_v1` 调用为单一调用树，移除跨 4 步/屏障存活的 15-word `r0_asset` 寄存器负载，将 `children` 与 `extra_root` 推入合并为单一循环；合并 `evaluate_bvh_node_resolved` 中双份 `selection_demand` 原子 CAS 循环为单一调用；将 `selection_occluded_clip` 56 分支短路 `||` CFG 压平为无分支 8 角循环；导出轻量独立 `viewGeometrySelectionPrepareWgsl()` 承载 5 个 `@workgroup_size(1)` 间接派发准备/收尾核，仅保留生产实际消费的 `includeDeepFallback`/`includePrepareEntries` 选项（清理未消费的 `shadowDomain`/`hzbOcclusion` 死分支）。② **`shadow_tile_domain.ts` + `ShadowDirtyDomain.ts` + `virtual_geometry_product.ts`**：`shadow_pyramid_offset(mip)` 改为闭式位算式 `select(5461u, 5461u - (5461u >> (mip * 2u)), mip < 7u)`（消除三层嵌套循环），外提 `shadow_domain_hit_layer` 内循环不变量，合并 fine/coarse 单一 `shadow_domain_hit_layer` 调用，按 `ShadowDirtyDomain.encode` 写入的真实活跃 clip 数 `shadow_tiles.control.x` 运行时限界全部 4 个 clip 循环（0 兼容回退 16）；`eengine_virtual_hierarchy_node_v1` 有限性校验折叠为无短路 `&`。③ **全量调用点按需 `deepFallback`**：`ViewGeometryExecution.ts`、`PackedVisibilityPass.ts`、`ShadowGeometryWork.ts`、`PrecipitationOcclusionPass.ts`、`LocalVsmPass.ts` 及 `RendererCore.ts` 全部透传 `runtime.hierarchyMaxDepth > 12` 与 `banks`，常规树深（`<=12`）清零未用 `deepFallback`，深树（`>12`）按需延迟编译不崩溃。
  - **实测证据（GTX 1650 Ti）**：
    - **L0 单测/契约**：`tsc --noEmit` 0 错；`node tools/test-node.mjs --strict` 运行 `view-geometry-r2`（含 R1.03 结构断言、闭式偏移、独立准备模块，以及 `ViewGeometryExecution` / `PrecipitationOcclusionPass` / `LocalVsmPass` 的 `<=12` 跳过与 `>12` 按需懒编译正负控）、`view-geometry-storage-limit`、`view-geometry-products`、`compute-pipeline-preparation` 共 **23/23 PASS（1 s）**。
    - **K14 单模块 fresh DXC 隔离**（`.local/validation/R1.03/k14-selection-isolation{,-2}.json`，`--disable-gpu-shader-disk-cache`，含尾端重复盐校验零缓存污染，0 uncaptured errors）：`traverse_level1_bvh` 孤立冷编译由 `4,531.5 -> 997.6 ms`（**-78.0% / 4.54×**；Core `5,216.9 -> 1,614.7 ms / -69.0%`）；并实测证伪了在 VSM 开启时将选簇核拆成 Main+Shadow 6 PSO 的方案（统一瘦身 3 PSO 合计 `~2.82 s` 净胜拆 6 PSO `~4.10 s` 约 `-31%` 总 CPU 编译）。
    - **`G:view-geometry-precull`（`.local/validation/R1.03/view-geometry-precull.json`，12.6 s，`gpuErrors: []`）**：5 项全绿——离屏阴影补丁 + 0 脏页 VSM 跳过（`visitedNodes=0, litToShadowRatio=8.45`）；16,384 实例预剔除（`99.75%`）+ 增量 patch（`41->42`）；小树 + 不规则 3-root `extra_root_count=2`（`visitedNodes=5, groupTasks=4, selectedClusters=4, traversalDropped=0`）；小树 HZB 遮挡预测（`predictedNodes=1`，中点 `[0.15,0.15,0.15]`）+ 同帧恢复（`recoveredNodes=1`，中点 `[0.363,0.835,0.17]`，0 空帧）；**14 层深树正控**（`depth=14 > 12`，`Renderer.prepare` 按需延迟编译并执行 `traverse_deep_bvh_fallback`，`visitedNodes=29, groupTasks=15, selectedClusters=15, traversalDropped=0`）。
    - **Lab 1（Atrium `1920×1080` 全流程 + 视觉自审，`.local/validation/R1.03/atrium-r103{,-full.json,.png,-diff-heat.png,-crop4x.png}`，`consoleErrors: {scale067:[], scale100:[]}`）**：较 R1.02 基线 `Geometry/traverse_level1_bvh` `10,586.8 -> 1,588.5 ms`（**-85.0% / 6.66×**，从全引擎 #1 退至 #9），`traverse_level2_bvh` `3,541.1 -> 1,579.8 ms`（`-55.4%`），`traverse_deep_bvh_fallback` `3,244.8 -> 0 ms`，`firstFullMaterial` `26,659 -> 21,581 ms`（**-5.08 s / -19.0%**），`firstFullOptical` `27,967 -> 22,778 ms`（`-5.19 s`），`backgroundDrain` `28,382 -> 23,133 ms`（`-5.25 s`），`activeWallUnionMs` `23,930 -> 18,857 ms`（**-21.2%**），`serviceTimeSumMs` `125,093 -> 96,411 ms`（**-28.68 s / -22.9%**），`dagCriticalPathMs` `16,697 -> 13,596 ms`（`-3.10 s`），`steadyStateWrapDelta=0`，8 项热切换全通。**运行时 GPU 单腿对照（未做串行 ABBA，不宣称运行时净降）**：`Geometry/first traversal` `1.045 -> 1.001 ms`（`0.67×`）/ `1.070 -> 1.012 ms`（`1.0×`），`Geometry/HZB recovery traversal` `0.168 -> 0.162 ms` / `0.130 -> 0.129 ms`，`gpuSumP50Ms` `50.02 -> 48.51 ms` / `92.76 -> 90.20 ms`，单腿未见回退。**视觉自审**：原图与 4× 裁片几何/阴影/玻璃轮廓完整无缺失；与 R1.02 独立冷启动截帧的差值热图（`meanMaxCh=3.776/255, maxDiff=212/255, pctGt10=7.279%`）在右侧柱墙、吊顶、水面反射与旋转浑天仪存在可见亮橙差值块，源于两次独立运行未锁帧（R1.03 早约 5.1 s 完成导致动效相位与 GI 时域累积不一致），不宣称静态区零差。
    - **Lab 2（全栈 Bistro `1920×1080` `--geometry-mib=512` GI 开，`.local/validation/R1.03/bistro-r103-dag/{capture,analysis}.json`）**：较 R1.02 基线 `Geometry/traverse_level1_bvh` `9,783.7 -> 1,350.8 ms`（**-86.2% / 7.24×**），`traverse_level2_bvh` `2,878.4 -> 1,363.0 ms`（`-52.6%`），`traverse_deep_bvh_fallback` `2,570.2 -> 0 ms`，`select_groups` `1,968.1 -> 1,034.8 ms`（`-47.4%`），`material-upgrade activeWallUnionMs` `10,168 -> 4,222 ms`（**-58.5% / -5.95 s**），`firstFullMaterial` `20,584 -> 16,200 ms`（**-4.38 s / -21.3%**），`firstFullOptical` `39,440 -> 31,741 ms`（**-7.70 s / -19.5%**），`backgroundDrain` `39,228 -> 31,540 ms`（`-7.69 s`），`activeWallUnionMs` `31,243 -> 24,021 ms`（**-23.1%**），`serviceTimeSumMs` `122,086 -> 94,983 ms`（**-27.10 s / -22.2%**），`criticalPathMs` `15,592 -> 13,491 ms`（`-2.10 s`），`steadyStateWrapDelta=0`。**异常字段如实记录**：`capture.json` 中 `errors.length = 10`（R1.02 同命令为 `0`），全部 10 条均为 `.oepack` 分片 HTTP GET 的 `requestfailed: net::ERR_ABORTED`（流送在途 Range 取消），`failed = 0`、无 WebGPU/JS/控制台错误。
- **下一步（R1.04）**：按 Runbook R1.04 & §11.4 压缩 `gi_surface_cache.ts`、`gi_surface_cache_cwbvh8.ts`、`gi_screen_probe.ts` 的 SHaRC 调用树（Atrium 当前 #1 最慢 PSO 为 `GI/surface cache gi_sc_split_shade 7,648.6 ms`、#3 为 `GI/screen probe world shade CWBVH-8 4,359.4 ms`；Bistro 当前 #1 为 `gi_surface_cache_update_trace 10,586.9 ms`）。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01 记录真正首用 DAG（`9919cd8e5`）、R1.02 按实际消费编译（`6636e72eb`）、R1.03 削掉遍历入口无关展开（`a17784314`），本提交为 R1.03 补充加固与收据更正。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts` 的 5 处并行 hunk、`RendererCore.ts` 的 2 处并行 hunk、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
