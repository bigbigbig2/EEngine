---
id: workstreams/vegetation-log
state: current
verifies:
  files:
    - docs/workstreams/vegetation.md
---

# 植被执行日志

只追加已完成模块的决策、变更和验证证据；当前计划在[执行工作线](vegetation.md)，实测在[性能页](../performance/vegetation.md)。

## 2026-11-22 至 2026-11-27：旧路线（已退出）

- 旧装配/切包路线（M0–M2）与多尺度 V0/V0b 验证均已闭合退出。结论与关键数字只保留在[性能页](../performance/vegetation.md)的“已否决路线”表；过程文档、候选夹具与判定脚本已删除，需要时从 Git 历史（`b166c43d` 及之前）查回。
- 保留的验证入口：`validation/labs/pine-forest/` 下的 `v0-run.mjs`、`v0-page.mjs`、`v0-capture.mjs`、`v0-protocol.mjs`、`v0-freeze.mjs`、`v0-cook.mjs`、`v0-composite-compare.mjs`、`v0-q-metric.mjs`（判定器 v2），供模块 A 的改前/改后对照和后续画质判定使用。
- 期间落地的引擎修复：光视图按本批选中页 texel 判 LOD（`58826d58`）。

## 2026-11-27：路线重选——实例层级 + 树分档 + 地被交接

- **决定**（用户确认）：瓶颈是作者实例数（树零件 1,190,538 + 地被 877,652），不是单株三角数。新设计 [归档实例层级植被设计](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md)，工作线重写为 A–E 五个大模块。
- **否决依据（均为推算，未新跑 GPU）**：每原型整网格合并存储约 24 倍（6,134 万 vs 259 万三角）；单株减面、tile 合并、卡片簇沿用 V0/V0b 证据；体素作 impostor 的后备。
- **推算**：组 256 视锥剔除后 dense-forest 快照实例约 70.6 万（逐个视锥内 54.7 万，组粒度保守）；树分档 B1 每帧零件根约 4.2 万、退路 B2 约 34 万；地被 30 m 接管后近处约 4.6 万。脚本在 `.local/validation/vegetation-redesign-20261127/`（只读）。
- **推进纪律**：每模块先按源码出成本卡与上限，实测偏差 > 15% 先查推算；不以实验探索方向。
- **清理**：删除旧植被历史文档（7 份）、V0 候选/判定专用脚本（19 个）与 `validation/labs/vegetation-platform/`；性能页精简为现役基线 + 已否决路线表 + 判定器口径。
- 检查：`check:docs`、`check:quick` 通过。未改引擎源码，未跑 GPU。

## 2026-11-27：模块 A 设计源码复核（只改设计，未开工）

- **起因**：用户要求核对 A 是否“已完成、是否核对过源码”。结论：A 只有设计、没有代码；逐行复核后修正 3 处错误、补 4 处缺口，已写入[归档设计](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md) 2.1–2.6、4.1–4.12。
- **错误 1（FrameGraph 环）**：新版本写者依赖上一版本全部读者（`FrameGraph.ts:1117-1125`）。光视图若写 `frameInstances` 而 NativeSurface 等仍读 v1，会形成 光视图 → atlas → NativeSurface → 光视图 的环。改为按“是否传递依赖光视图”逐个分类读者：`FrameProgramLowering.ts:256`、`:442` 留 v1；`:604`、`:859`、`:1281` 改 v2；`:270`、`:918`、`:1337`、`:1716` 待 A-Q5。
- **错误 2（`object_to_clip` 消费者写错）**：实际消费者是 packet 微剔除、主光栅、重心系数、Surface 补全、恢复路径 HZB；光视图不光栅、无 HZB，VSM 只读 `current_object_to_world`。结论（补写安全）不变，理由改正；补写绑主相机以保证记录逐字节一致；A-Q4 关闭。
- **错误 3（组不跨页）**：种子页按计划输入下标切（`GeometryTraversalPlanPages.ts:46-49`），计划输入跳过 `GeometryPending` 行，页边界与序号对不齐。**否决“按组区间拷贝种子”**，改为 `selectBatches` 内按槽位图逐种子过滤。
- **缺口**：正确性判据由“逐像素一致”改为“≤ 改前 A/A”（现役 wave 追加用原子）；种子压缩用工作组内前缀和 + 原子基址；实例包围体 ⊇ 根节点包围体作为 CPU 断言（A-Q6）；`GpuScene.remove` 与 `ScenePublication` 行都是交换删除 + 尾部追加，序号与块连续性在退役后不成立。
- **否决“Release 块内序号区间 + Loader 块内 Morton 排序”作为组**：序号不稳定，唯一稳定身份是物理槽（`GpuScene.ts:630-632`）。组改为按物理槽建、GpuScene 派生、随 candidate 事务提交/恢复；A 不再改 Loader 与 Release。A-Q2 关闭。
- **数字更正**（以设计为准，替代上一条中的旧值）：组大小取 64（256 时 dense-forest 组粒度 79.7 万，64 时 69.7 万）；B1 每帧零件约 3.8 万 + 树根约 1,100（原写 4.2 万）；地被 30 m 接管后近处按逐实例为 5.7 万（原写 4.6 万；组粒度 11.6 万，高估一倍）；主视图快照相关流量 A 后约 0.38 GB（计入组表、逐实例测试与过滤）。
- **开工前置（纯 CPU）**：A-Q1 批数 / maxDepth / 种子总数 S、A-Q5 读者依赖、A-Q6 包围体断言、A-Q7 建索引耗时。
- 未改引擎源码，未跑 GPU。

## 2026-11-27：模块 B 设计（写透到可审批，未开工）

- **选定路线 1（待审批）**：树根成为实例行；每帧树 pass 只用主相机距离算 `err_px = E_sw·H/(2·tan(fov/2)·max(d−r,near))`，带迟滞 h；在 A 的逐实例剔除中、读 96 B 源记录前，按槽位→树查档位谓词；所有 View 读同一份档位状态；切档的树产出 VSM `CasterDamage`，脏页 pass 每帧运行。写入[归档设计](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md) §5（5.1–5.12），同步 §3、§9、§10。
- **否决路线 2（PART_REF）**：快照不省；阴影按页 texel 判档，多 View 档位不一致；会复活退休链。
- **路线 3（零件↔impostor）**：不选，保留为 B-Q5 不通过时的后备。
- **否决 EINS0002 加列**：8.3 MB，且涉及 5 处读写方。推荐场景树表 + cell-product-v2 run 段（≤ 1.6 MB），作为 B-Q1 提交审批。
- **推算（纯 CPU，未跑 GPU）**：
  - dense-forest 共 1,101 棵树、379,341 个零件。
  - B1 快照 546,767→239,363（−56.2%）；terrain-far 771,725→303,635（−60.7%）。
  - B1 展开 39 棵树、44,018 个零件、1,062 个根，替代上两条中的 4.2 万 / 3.8 万估计。
  - 退路 B2 为 −16.7% / −20.3%。
  - 预计节省 0.35–0.54 ms，低于 p95 噪声（约 0.9 ms），因此 B-Q4 定为开工门。
  - 存储 0.46–1.8 GB（现役 207.9 MB），新增显存约 8.6 MB。
  - 覆盖率代理在多数大原型上只有 lod1 通过。
- **对 A 的新需求**：N1–N5（N5 只需确认），列在设计 §5 和卡 B，按规则不擅自改 A 的设计。
- **自检**：逐条复读 §5 的 76 处 `文件:行`，发现 7 处错误（E1–E7），均已修正，见[卡 B 设计复核结论](vegetation.md#b-设计复核结论)。
- **待审批**：B-Q1 schema；B-Q2 (a)/(b)/(c)；B-Q9。**纯 CPU 开工前置**：B-Q5–B-Q8；B-Q4 等 A 落地后再做。
- **未核对**：默认 VSM atlas 尺寸、`MotionInvalid` 初值、Pine 材质数、`asset-package-planner.mjs` 是否间接消费 cell。
- **二轮复核**（提交前）：抽读 `FrameGraph.ts:1117-1126`、`GpuScene.ts:630-632`、`VsmDepthBoundsPass.ts:379-385`、`:520-539`、`NativeTaaRuntime.ts:407-410`、`RendererCore.ts:3772-3785`、`xegtao_temporal.ts:113-116`，均与正文一致；修正 7 处文内不一致：5.12 B-Q2(b) 写成 N1–N4（应为 N1–N5）；5.11 开工前置漏 B-Q7/B-Q8、误把依赖 A 的 B-Q4 归为纯 CPU；B-Q5 停问条件与卡 B 不一致；材质数“约 2–4”无依据，改为未核对的 1–8 假设区间；树根数标明按每树 1 根计；EINS 加列的 8.3 MB 写明是盘上差别（GPU 侧两种放法相同）；TAA 软 disocclusion 条件补上“邻域无实例匹配”。
- 未改引擎源码，未跑 GPU。

## 2026-12-02 至 2026-12-03：模块 A——引擎底层实例组前置剔除 + GPU 直接 $O(N_{\text{visible}})$ 种子发射 + VSM 加固（含开源对标复核）

- **范围明确**：本轮仅落地引擎通用的底层核心升级（不预埋植被业务代码或 Phase 2–4 路线，植被系统另行单独设计）。
- **核心实现**：
  - `engine/src/gpu/GpuInstanceGroups.ts` + `GpuScene.ts`：新增物理槽 64-slot 空间组索引（32 B/组：`aabb_min`、`packed_meta` 含 `count / flags_and / unbounded`、`aabb_max`、`flags_union`），按 `(transparent, geometry_record_index, floor(worldXZ / 64m))` 分桶、0.25 m XZ Morton 排序；采用按需懒建 + `patch()` 脏组增量刷新，支持 `candidateDomain` 事务提交/回滚与 fence 退役，不干扰既有 `GpuScene` patch 写入字节合同。
  - `engine/src/shaders/view_geometry_cull.ts` + `shadow_tile_domain.ts` + `view_geometry_instances.ts` + `view_geometry_selection.ts` + `ViewGeometryExecution.ts` + `ShadowGeometryWork.ts`：
    - 完整移除全实例 `ceil(N/64)` 静态快照路径与 `O(S)` 全种子扫描（不留开关与退路），改为 `cull_groups → prepare_cull_instances_dispatch → cull_instances → prepare_snapshot_dispatch → indirect_snapshot`；
    - 对标 NVIDIA `vk_lod_clusters/traversal_init` 与 UE5 `Nanite/InstanceCull`，将 Wave 0 改为 **`emit_visible_seeds`**：仅按 `ceil(visible_slots.count / 64)` 间接派发，直接从 `metadata` 解析每个可见实例已重定位的根节点并写入 `tasks.records[0..nodeCapacity-1]`（单批 `batch.x = 0xffffffff` 零额外查询；多批查 `slot_batch[slot]` 仍为 $O(N_{\text{visible}})$），完全移除 GPU 侧 CPU 种子表存储与上传（`#frontierWord = #nodeCapacity * 12`），`viewGeometryStorageBuffersPerStage(banks)` 仍保持 `banks + 10`；
    - 光视图通过 `cull_groups` 单 lane 工作组统一检查 `shadow_domain_any_selected()` 在 0 脏页时直接退出（0 可见组 / 0 快照 / 0 种子发射 / 0 Wave 0），非 0 脏页时对比 `main.visibleBitmap` 仅对画外阴影 caster 补写共享 `main.instances`（断言 `main.camera === shadow.camera`）；
    - `begin_packet_selection` 对 Wave 0 根节点超容量计入 `output.control.traversal_dropped`，不再静默截断；`view_geometry_instances.ts` 与 `view_geometry_cull.ts` 补齐数组越界防御检查。
  - `VisibilityFeature.ts` + `FrameProgramLowering.ts`：光视图节点将 `frameInstances` 改为 `write` 产出 v2；拆分 `transparentGeometryResourcesAfterShadow` 并把所有 VSM 之后/传递依赖光视图的消费者（`localLightWork`、`clouds`、`xeGtaoFilter`、`OpaqueDirectionalLightPass`、`NativeSurface`、`NativeTransparency`）改读 v2，FrameGraph 0 环。
  - `engine/src/shaders/vsm/vsm_caster_invalidation.ts`：将过时的 `maximum_slope = 10002.0` 收紧为 `64.0`（与 `vsm_sampling.ts` `clamp(slope, -8, 8)` 的 L1 ≤ 16 保持 4× 保守余量，将 `reference_limit` 收缩 156×）。
- **开源对标复核发现并当场修复的缺陷**：
  1. **修复 `GpuInstanceGroups.ts` 仿射矩阵转置 bug（高危）**：`readWorldCenterXZ` 与 `recomputeInstanceGroupRecord` 初版按行读取了列主序 `current_affine`（`GpuInstanceAbi.ts:336-349`），旋转/切变/非均匀缩放物体会产生错误组 AABB；已改为与 `GpuScene.ts:197-208` 严格一致的列主序读取，并补充 `1e19 / f32` 上限 fail-open 与旋转切变单测。
  2. **彻底消除 `filter_batch_seeds` $O(S)$ 尾巴**：用 GPU 直接 `emit_visible_seeds` 替代按位图扫描全量 CPU 种子表，单批/多批统一 $O(N_{\text{visible}})$，同步省去 GPU 种子表显存与上传。
  3. **修复 `cull_groups` 跨实现 WGSL uniformity 与冗余读**：将 `shadow_domain_any_selected()` 移至 `lane == 0` + `workgroupUniformLoad`，单工作组减少 64× 存储读。
  4. **补齐 Wave 0 根种子溢出记账**：`begin_packet_selection` 超过 `selection.tasks.x` 时累加 `traversal_dropped`。
- **否决方案**：
  - 否决在 `GpuScene.patch/remove` 中立即向 `command` 追加组索引 `writeBuffer`（会污染既有实例表写跨度合同并在无渲染消费者时做无用功）→ 改为按需懒建 + `instanceGroups(handle, command)` 增量提交 + abort 备份回滚。
  - 否决在 `cull_instances` 中前置 PrevHZB 剔除（会跳过被上一帧遮挡实例的 `frameInstances` 快照，迫使同帧 `currentHzb` 恢复额外做二次快照；保持视锥/阴影域前置剔除 + 既有两阶段 HZB 在 `select_nodes`/`select_groups` 中执行，兼顾零额外快照与完整遮挡恢复）。
  - 否决在 `filter_batch_seeds` 中继续保留旧 CPU 种子表 GPU 拷贝 → 一次性切换为 `emit_visible_seeds` 并删除旧过滤路径。
- **验证证据（RTX 2060 SUPER，Headless Chrome 158，严格串行，2026-12-03 审计升级后全量复跑）**：
  - 编译与文档：`tsc --noEmit` + `npm --prefix engine run build:test` + `node tools/check-docs.mjs` 0 错误。
  - 点名 Node 单测（8 个文件）：`gpu-instance-groups`（含列主序旋转/切变 AABB 8 角点真值对照与 `1e19` fail-open 回归测试）、`instance-slot-domain`、`runtime-geometry-instance-residency-v2`、`view-geometry-storage-limit`、`view-geometry-products`、`geometry-traversal-plan-pages`、`frame-program`、`vsm-settings` **70/70 PASS**。
  - 真实 GPU Oracle（8 项严格串行全绿）：
    - `view-geometry-precull`（单批直发 `emit_visible_seeds`）：`mainVisitedNodes=1`、`shadowSteadyStateVisitedNodes=0`、`shadowSteadyStateSelectedClusters=0`、画外阴影 `litToShadowRatio=26.04×`、16,384 实例角视 pre-cull **99.75%**（`41/16384`）、增量 `patch()` `41→42`；
    - `view-geometry-coverage`（130 实例 / 128 refs 多批 `slot_batch` 路径）、`view-geometry-cluster-recovery`、`view-geometry-reject-pressure`：全部 `missing=0, extra=0, maximumDepthError=0`；
    - `m3-virtual-geometry-culling`、`vsm-local-invalidation`（4,580 断言含 `receiverDepthDebt`）、`vsm-resident-raster`（`clipDistances` 开/关）、`vsm-n3`：全部 PASS。
  - Bistro 1080p 基线参考（首轮采集 `.local/validation/phase1-bistro-precull/summary.json`、`bistro-1080p.png`）：VSM 开、GI 关，0 console/page/GPU 错误，`nativeScopeSumMs` P50 **12.06 ms** / P95 **12.58 ms**，scope 245 P50 **0.131 ms**。
  - 未运行项：按协作规则未运行全库 `npm test`；旧 oracle `vsm-bias` 因既有的 `vsm_sample_page` 符号移除失败，与本次改动无关。
  - **提交**：`ad7efeb3`（16 个文件）。

## 2026-12-03：按 `writing-technical-design` 规范重构通用植被设计与执行工作线

- **改动与取舍**：退役旧百万零件 `AssemblyDag` 设计（归档至 [历史设计](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md)），新建严格对齐仓库设计/工作线模板的 [植被系统设计](../design/eengine-vegetation-system-2026-12.md) 与 [植被工作线](vegetation.md)（共享底座 M1/M4 + 通道 A 非程序化宏观树 M2 + 通道 B 程序化地被 M3 + M5 原版松林标杆验收），引擎与场景彻底解耦；否决 UE 5.7 风格软件体素光栅（WebGPU 缺 64-bit 原子与 Mesh Shader）。
- **源码级审计补齐的 M1 关键缝合**：逐行核读 Filament `41f996de8f` + WickedEngine `0c97cfcd` 及本仓全 5 处几何消费者，在设计与 M1 卡锁死：① `gi_view_receiver.ts:84`（`0.0001` 深度校验）与 `opaque_directional_light.ts` 同步风位移；② 每实例 `(windStrength, windFlutter)` 打包进全仓闲置 `bounds_max.w`（零新增 buffer）；③ `apply_direct_physical_visible` 独立传 `visibility` 还原着色半影且深影归零；④ `(format.mask & 32u) == 0u` 无顶点色高度退化保根钉地；⑤ `GpuNativeMaterialScene:806` 自动扣槽守住 16 纹理下限 + `view_geometry_packet:248`/`select_groups:353` 保守防闪烁。
- **来源账本同步**：[docs/porting/renderer.md](../porting/renderer.md) 与 [docs/porting/shading.md](../porting/shading.md) 明确区分「M1 源码已核 · 拟忠实移植」与「M2–M4 候选 · 待核读」。
- **检查与未跑项**：`node tools/check-docs.mjs` 通过；本轮仅文档重构，未改 `engine/src/`，未跑 Node/GPU 测试（待用户审批后进入 M1 施工）。

## 2026-12-03：M1 完成——植被物理次表面着色与全局双帧风场（共享底座）

- **交付闭环**：落地 `WindState` + `GlobalWindField`（scope `328`、`256×256 rgba16float` `1.00 MiB` 不可变消费视图 + `copyTextureToTexture` 前帧快照，支持 `observeSubmission` 回滚安全与 `CLEAR_TO_REST` 停风过渡）、`bounds_max.w` f16 风参打包（bit 15 承载显式 `wind_vertex_color_weights` 防止破坏普通 RGB 顶点色）、剔除保守外扩（`view_geometry_cull/selection/packet`，占 `selection.tasks.y` 保留 `tasks.w = maxGroupsPerDim`）、全 4 几何消费者同步（`native_packet_visibility` / `opaque_directional_light` / `gi_view_receiver` / `native_surface_frontend` + `native_temporal_seed`），并一次性切换为 Filament `41f996de8f` 直光+IBL 次表面散射（随包许可 `WickedEngine-LICENSE.txt` / `Filament-LICENSE.txt`）。
- **实机验证捕获并当场修复的关键缺陷**：① `NativeSurface.validateProfiles` 放行完整 `[5,6,7]` 风绑定；② 否决 3D 球面归一化弯曲（会横向压缩树干/树冠宽厚并把前表面拉进静姿 VSM 阴影）与法向驱动叶颤（会在 UV 缝/硬法线处撕裂网格）→ 改用 2D `(wind_dir, Y)` 刚体保宽弧长旋转（UE Pivot Painter `RotateAboutAxis` 等价）与位置连续水密叶颤 + 实例级相干相位；③ 对 `OpaqueDirectionalLightPass` 按 `windEnabled` 特化管线，消除非风场景（Bistro）多余风分支与 Group 2 绑定，严格守住 V5 零税。
- **验收证据（RTX 2060 SUPER，严格串行，G1–G7 全 PASS）**：`tsc --noEmit` + `build:test` + `check-docs.mjs` 0 错误；8 个点名 Node 单测 **58/58 PASS (0 s)**；5 项实机 GPU Oracle（`foliage-shading-wind`、`view-geometry-precull`、`view-geometry-coverage`、`m3-virtual-geometry-culling`、`pine-material`）全绿（逆光 `2.762×`、深影 `[0,0,0]`、IBL `1.445×`、GI 探针覆盖 `100%→100%`、90°+2×突变运动向量 P95 `0.0313 px` vs 刚体 `100.65 px`、无顶点色钉地 `0.000 px`）；Bistro 1080p `+0.131 ms ≤ +0.15 ms`（scope 299 `0.983 ms` 零回归、scope 328 0 次派发）；200 棵 1080p 风动 SSS 树 scope 328 P50 `0.000 ms` / P95 `0.066 ms`、`NativeSurface` 增量 `+0.196 ms ≤ 0.8 ms`。未运行全库 `npm test`（遵守仓库验证纪律）。

## 2026-12-03：M2 完成——通道 A 宏观树远景 Octahedral Impostor（Visibility-Buffer + 1× Deferred Shade）

- **交付闭环**：忠实移植 `Godot-Octahedral-Impostors`（`706e9a55` MIT）、`SmartImposter`（`fe2ac7cc` MIT）与 `WickedEngine`（`0c97cfcd` MIT），落地 `octahedral_impostor.ts`、`OctahedralImpostorAtlas`（懒建 3×2D-array + 动态扩容 + `geometryToLayer` 表）、`OctahedralImpostorBaker`（单命令缓冲 64 视角正交 3-MRT 烘焙 + 10 轮格内膨胀 + 保覆 AlphaCoverage Mip 链）、`view_geometry_cull` 零增绑（维持 8/8 Storage Buffer）主视图 `HasImpostor` 双轨分流与 `observeSubmission` 回滚安全 1-bit 滞回，以及 `OctahedralImpostorPass`（Scope `330` 间接准备 + Scope `329` `r32uint` 4 B/px 可见性光栅 + Scope `331` 1× 全屏零过绘 Compute 延迟着色直写 `HDR/seed/response/identity`，4/4 Storage Textures、5/8 Storage Buffers），随包写入两份 MIT 许可。
- **实机验证捕获与否决方案**：① 否决初版单遍前向 20 B/sample MRT（10,000 棵树 1080p 实测因 `frag_depth`+`discard` 禁用 Early-Z 产生 15–25× VSM/IBL 过绘，P50 `3.08 ms > 1.2 ms`）→ 升级为 Visibility-Buffer + 1× Deferred Compute 并修复 WGSL `select()` 非短路纹理采样为 `if (w > 0.01)`，48 px 混合总 Impostor 耗时降至 **`0.590 ms`**（5.2× 提速）；② 目视截图捕获并修复 VSM 8-bit 深度自阴影斑点（沿 `normalize(world_normal + sun_dir)` 外推 `0.14·R`）与 45° 对角双尖分裂（10 轮格内膨胀 + `depthScale = 0.90`）。
- **验收证据（RTX 2060 SUPER，严格串行，M2-G1–G7 全 PASS）**：`tsc --noEmit` + `build:test` + `check-docs.mjs` 0 错误；7 个点名 Node 单测 **39/39 PASS (0 s)**（含 `view-geometry-storage-limit` 与 `foliage-impostor-math`）；4 项实机 GPU Oracle 全绿（`foliage-impostor`：`areaRatio=0.964`、360°+80°顶视无分裂、太阳响应 `3.199×/3.242×`、前后 VG 遮挡 0 泄漏、±5% 抖动 20 帧 0 振荡、运动向量 P95 `0.0010 px`、天空泄漏 `0`、Takram 1.2 km 大气雾 B/G `0.329→0.484`；`foliage-shading-wind`、`view-geometry-precull`、`view-geometry-coverage` 零回归）；10,000 棵树 1080p 混合 P50 `0.590 ms`（329 `0.262` + 330 `0.000` + 331 `0.328 ms`）；Bistro 1080p `12.19 ms`（相对 M1 `+0.000 ms`，scope 245 `0.131 ms`，scope 328–331 0 次派发）。未运行全库 `npm test`。

## 2026-12-03：M3 完成——通道 B 程序化 GPU 地被散射 + Bend SSS 波前屏幕接触阴影

- **交付闭环**：忠实移植 Sony/Bend Studio `bend_sss_cpu.h`/`bend_sss_gpu.h`（`81d04dcd` Apache-2.0）、WickedEngine `hairparticle_simulateCS.hlsl`（`0c97cfcd` MIT）、Quick_Grass（`6b561642` MIT）与 `bevy_feronia`（`f3ab133f` MIT/Apache-2.0），落地通用地表契约 `GroundCoverSurface` + `GroundCoverLayer`（严格 V1 隔离不进 `GpuScene`）、`GroundCoverPass`（Scope `332` 世界晶格滑窗散射+Voronoi 丛聚+双 LOD 24 B/实例原子压缩、Scope `333` 复制 `vgDepth→groundCoverDepth` 保留 VG HZB/XeGTAO/GI 零污染 + 硬件 Early-Z `r32uint` 光栅、Scope `335` 1× 零过绘 Filament PBR/SSS + 双帧风运动向量 + `identity=0xfffffffdu`）与 `BendScreenSpaceShadowsPass`（Scope `334`，能力协商 `r8unorm`/`r32float`，接入 `OpaqueDirectionalLight` `bendSss` 特化变体与通道 B），随包写入三份开源许可。
- **实机验证与目视截图捕获的修复**：① 修正 `ground_cover.ts` 将 `mat.translucency` 误乘 `albedo` 导致的 5× 逆光衰减（改直传 `subsurface_color`，逆光增益 `1.09× → 1.619×`）；② 目视 `m3-bend-sss-onscreen-sun.png` 捕获远地平掠射平面的 2% 阈值误判边缘条纹，将默认 `bilinearThreshold` 调至 `0.06` + `usePrecisionOffset=true` + `depthBounds=[0.002,1.0]` 后彻底清零；③ Scope `335` 增加 `if (bend_shadow > 0.01)` 早退并改草叶 VSM 采样为 `point`（由 60 步 Bend SSS 承担近场锐利接触影），起伏 215k 草海由 `1.507 ms` 降至 **`1.376 ms`**（4 km² 滑窗 **`0.721 ms`**）。
- **验收证据（RTX 2060 SUPER，严格串行，M3-G1–G7 全 PASS）**：`tsc --noEmit` + `build:test` + `check-docs.mjs` 0 错误；9 个点名 Node 单测 **48/48 PASS (0 s)**（含 Bend SSS 全 6 太阳方位 100% 像素覆盖仿真与 24 B ABI 互逆）；5 项实机 GPU Oracle 全绿（`foliage-ground-scatter`：V1 `3→3`、38.6k 叶片、前 VG 遮挡 0 泄漏、密度=0 路与 >70° 崖 `0 px`、逆光 `1.619×`、运动向量 P95 `0.0014 px`；`bend-sss-contact`：细杆影 `413 px` / 压降 `0.41`、空地 `1.000`、屏边 `1.000`、草海接地 `0.648`；`foliage-impostor`/`foliage-shading-wind`/`view-geometry-precull` 零回归）；1080p 215k 草叶起伏丘陵 `1.376 ms` / 4 km² `0.721 ms` / Bend SSS `0.197 ms`；Bistro 1080p `12.19 ms`（相对 M1/M2 `+0.000 ms`，Scopes `328–335` 0 次派发）。未运行全库 `npm test`。

## 2026-12-03：M4 完成——VSM 静动分离页缓存 + WPO Disable Distance

- **交付闭环**：核读 `Sunset-Flock/Timberdoodle`（`4ab9446c` Apache-2.0，更新 `engine/src/render/assets/vsm/NOTICE.txt`）并结合 UE 5.3+ WPO Disable Distance 公开设计思路，落地单源真值 `vsm_foliage_wpo.ts`（`D_wpo = 35 m`、`[0.8·D_wpo, D_wpo]` 平滑淡出、`1 m` 死区滞回事务提交）、两比特反向页状态机（`DYNAMIC_ONLY = 32u`、`STATIC_CACHED = 64u`，保持旧场景 `flags == 11u/9u` 逐比特兼容）、`ShadowDirtyDomain` 双金字塔（22.5 KiB，静态层查 Pyramid 1、近景动态树查 Pyramid 0）、`VsmResources` 惰性 `staticAtlasDepth`（非风场景 `0 B`）、Scope `336` 静态层光栅 + `restore_static_page` 多 Chunk 结合律深度恢复 + 动态 WPO Bin（精确 M1 `foliage_wind_displace` 及 MASK 重心同步）。
- **实机验证捕获与否决方案**：① 否决正向 `STATIC_DIRTY = 32u` 编码（会破坏 `vsm-local-invalidation` 对非分离模式 `flags == 11` 的逐比特断言）→ 改为反向 `DYNAMIC_ONLY = 32u` 实现零回归且 `vsm_allocate_pages` 零改动；② 目视 `m4-vsm-wind-sway.png` 捕获单帧 `64` 脏页预算溢出导致近树阴影回退 Mip 5 块状伪影 → 将分离模式动态预算提至 `256`（静态层 0 开销）并在 `vsm_sampling_publication` 对溢出 `DYNAMIC_ONLY | STATIC_CACHED` 页保留上帧精页，三张 Oracle 截图全部锐利且 `staticShadowMeanDelta = 0.00000`；③ 优化 `view_geometry_selection.ts` 两处 `select()` 为 `if (shadow_mode)` 短路消除主视图多余求值。
- **验收证据（RTX 2060 SUPER，严格串行，M4-G1–G7 全 PASS）**：`tsc --noEmit` + `build:test` + `check-docs.mjs` 0 错误；7 个点名 Node 单测 **35/35 PASS (0 s)**；7 项实机 GPU Oracle 全绿（`vsm-foliage-static-dynamic`：近树风摆 `8,362 px` 且同页静态建筑 `staticDirtyPages=0` / `staticTriangles=0` / `staticShadowMeanDelta=0.00000`，远林 `≥35 m` 强风 4 帧 `dirtyCount=0, triangles=0`，跨界/停风/`sep` 切换降 14× meshlet；以及 `vsm-local-invalidation`、`vsm-n3`、`foliage-shading-wind`、`foliage-impostor`、`foliage-ground-scatter`、`bend-sss-contact` 6/6 全绿）；1080p 千棵风动林三方 A/B 实测：无截断 VSM **`7.406 ms`**（脏页 `1,329`、三角 `768,682`、整帧 `16.42 ms`）→ 仅 `D_wpo=35` **`5.767 ms`**（脏页 `340` `-74.4%`）→ 完整 M4 **`0.721 ms`**（**10.27× 提速**、光栅 **`0.328 ms` / 20.2×**、Scope `336` `0.000 ms`、三角 `8,179`、整帧 **`8.61 ms` / 116 FPS**）；Bistro 1080p 全部触及 Scope `+0.000 ms`、Scopes `328–336` 全 `null`、`staticAtlasBytes = 0 B`、0 错误。未运行全库 `npm test`。


## 2026-12-03：M5 完成——原版 PolyHaven 森林 1080p 全链路 AAA 综合标杆验收与退役死链清理（全工作线闭合）

- **交付闭环**：① 基于未修改原版 `D:/data/opensourceModel/forest/polyhaven_pine_fir_forest.blend`（通过外部离线脚本 + Blender 5.2.2 LTS C++ 水密保 UV `DECIMATE` 组装 59 个整株/遗迹/巨岩原型、`910,049` 唯一三角、`48.9 MiB` 与 `terrain_main` `256×256` 真实高度场/河道坡度密度图，**零资产特化引擎代码**）完成 1920×1080 双通道全链路 5 档实机验收；② 修复 4,008 棵林压测与全回归捕获的 2 项通用引擎缺陷（`packVsmDirtyPageBudgets` 静动分页预算拆分与 `vsm_allocate_pages` tier 3 `DYNAMIC_ONLY` 分流防冷启动溢出及防新页饿死；`StandardAppearanceGraph.ts` 非风材质 `vertexColor` 恢复 3 通道）；③ 将 42 行松针材质测试辅助迁至 `engine/tests/fixtures/pine-needle-material.mjs`，彻底删除 62 个退役脚本目录 `tools/pine-forest-pipeline/` 与无消费方的 `engine/tools/vegetation/{cells.mjs, quantization-report.mjs}`、`vegetation-cells.test.mjs`，同步更新 `registry.mjs`、`oegpack-7.md` 与 `examples/integrated/pine-forest/README.md`。
- **实测与目视审查捕获的修复与否决方案**：① 否决自写网格顶点网格量化减面（目视 `m5-ruins-clearing-1080p.png` 发现 `montaigle_ruins_01` 出现局部破洞）→ 改用 Blender 5.2.2 LTS C++ 保拓扑/保 UV `DECIMATE (ratio=0.08)` 后遗迹水密锐利；② 4,008 棵全林冷启动暴露 M4 将 `dirtyPageBudget` 整体抬到 `256` 触发 1.08B incidences 溢出 → 改为 `identity.w` 16+16 位拆分 `static_budget | (total_budget << 16)` 并令 `tier 0/1/2` 静态脏页优先于 `tier 3` 动态页，同时修复 `dirty_tier` 无效槽位返回 `4u`，并在 `vsm-foliage-static-dynamic` 以两轮风扫严格验证首轮零饿死 + 二轮复扫逐帧 `staticDirtyPages === 0, staticTriangles === 0`；③ `offline-cook-semantics.test.mjs` 捕获 GI P2-1b `offline-mask-coverage.mjs` 相对依赖 `./vegetation/coverage-descriptor.mjs` → 保留该 5 个现役/冻结工具脚本，零破坏 GI 与 WASM 校验。
- **验收证据（RTX 2060 SUPER，严格串行，M5-G1–G7 全 PASS）**：
  - 编译与文档：`tsc --noEmit` + `build:test` + `check-docs.mjs` 0 错误，`rg` 零悬空引用；
  - 点名 Node 单测：13 个显式点名文件 **64/64 `--strict` PASS (1 s)**（另 `offline-cook-semantics.test.mjs` 验证 GI P2-1b MASK 烘焙导入正常、`known 1 / new 0`）；
  - 原版森林 1080p 5 档实机（`.local/validation/m5-pine-forest-bench/summary.json`）：通道 A `7,865` 实例（较旧 `2,068,190` 拆件降 **`263×`**）、通道 B `154,840` 草叶零进 `GpuScene`（V1）、46 树种实机烘焙 Impostor（`2.22 s`）、全部 5 档 0 错误、`failure=0`、`staticDirtyPages=0`、`staticTriangles=0`；`dense-forest-rigid-vsm` **`16.32 ms`（61.3 FPS，提速 306×–613×）**、`terrain-far` **`17.10 ms`（58.5 FPS）**、`needle-backlight` **`17.04 ms`（58.7 FPS）**、`ruins-clearing` **`22.02 ms`（45.4 FPS）**、`dense-forest` **`23.99 ms`（41.7 FPS）**，4 张 1080p PNG 目视审查全部通过；
  - 终验 GPU 回归：7/7 串行 GPU Oracle（`pine-material`、`foliage-shading-wind`、`foliage-impostor`、`foliage-ground-scatter`、`bend-sss-contact`、`vsm-foliage-static-dynamic`、`vsm-local-invalidation`）全部 PASS；Bistro 1080p `nativeScopeSumMs` P50 **`12.19 ms`**（相对 M1/M2/M3 `+0.000 ms`）、Scopes `328–336` 全 `null`、0 错误。未运行全库 `npm test`。
