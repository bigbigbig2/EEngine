---
id: gi-world-v4-log
state: current
verifies:
  files:
    - docs/workstreams/gi-world-v4.md
---

# GI 世界端 V4 施工日志

只追加，每步不超过 10 行。

## 2026-11-22 阶段 0 开始

- 设计提交 `3da30a3a`；Bistro 默认值（0.75、GI 开、自动曝光、太阳第 100 天）提交 `5d1315e7`。
- 新增 `validation/labs/gi-visual/bistro-walk.mjs`：GI 开 / 关各冷加载一次，固定曝光 5、0.75 + FSR3；三个静止机位截图、出帧、世界构成与射线分类，10 s 走动的 rAF / 出帧间隔与 GI 重建；最后比较阴影亮度。
- `page.mjs` 新增 `worldAudit()`。
- Bistro 源 GLB 不在本机，CPU 参考图暂缺。

## 2026-11-22 阶段 0 测量

- `bistro-walk.mjs` 跑了 3 次。GI 开的数据两次完整，见性能基线 2.2k；GI 关都因可用内存低于 3 GB 停止。脚本已改成每个配置单独起一个浏览器，第 3 次又在 GI 开走动结束时停在 2995 MB。
- 物理池需求 2609–2752 / 4096，容量拒绝 0，ring 冲突 0。
- 射线：打中体素 57–90%、天空 0.8–36%，静止时"未知"约 0；体素辐射度偏红。主因是过度遮挡，设计加第 6.6 节，提前到阶段 2。
- `meshCompare` 在水平机位里每个机位只有 0–4 条天空射线，量不出过度遮挡，改到阶段 2 用仰视机位。

## 2026-11-22 阶段 1 拆分

- 读了 `GiWorld`、`GiWorldDemand`、`GiBrickPool`、`gi_world_coverage.ts`、`GiVoxelWorld`、`gi_voxel_build.ts` 的目录消费部分和 `GiRenderer` 的 schedule / pump。
- 来源 cut 的查询域是全部 brick 包围盒的并集，等于 L4 窗口；细层窗口移动本不需要重新采集。阶段 1 因此改成"来源按 L4 窗口采集"，不做每批 GPU 几何查询（决策记录、设计第 6.2 节加注）。
- 拆成 1.1–1.6，见状态页施工步骤。本次只改文档，没有改代码、没有跑测试。

## 2026-11-22 计划调整

- 撤掉 1.1–1.6 的小步拆分：阶段 1 一个改动完成并切换，只做模块级检查。
- 删掉阶段 1 末尾的浏览器验收（Bistro / Sponza 走动），浏览器验收改为阶段 1、2 都完成后做一次；设计第 9、11 节同步改。没有跑测试。

## 2026-11-22 阶段 1 实施

- 新增 `GiWorldResidencyPlan.ts`（原点滞回、ring 映射、滚动行、槽预留、淘汰顺序、来源变化判定、cluster 哈希）、`gi_world_residency.ts`（scroll / select / count / scan / mark_used / collect_free / assign / scatter / publish）、`GiWorldResidency.ts`、`GiWorldSource.ts`；重写 `GiWorld.ts`，改 `GiVoxelWorld`（按来源 generation 绑定、同步 `encodeUpdate`）、`gi_voxel_build.ts`（lookup 直接读行）、`gi_trace.ts`、`GiRenderer.ts`（主 View 帧内编码，去掉 0.4 m 触发）。
- 删除 `GiWorldDemand.ts`、`GiBrickPool.ts`、`gi_world_coverage.ts`、`gi-v3-world-demand.test.mjs`；迁移 `gi-v3-world` / `gi-v3-voxel` / `gi-v3-sponza` oracle、`page.mjs` 的 `worldAudit()`、`bistro-walk.mjs`。
- 检查：check:quick 通过；test:node 1024 通过、164 已知失败、0 新增；新合同测试 7 条全过。
- 没跑：GPU oracle（可用内存 2.58 GB < 4 GB）；浏览器验收按计划推迟到阶段 2 完成后。

## 2026-11-23 阶段 1 GPU oracle

- 可用内存 6.4 GB，串行跑了 4 个：`gi-v3-screen-shaders` 通过（8 个变体编译，含改过的 trace lookup）；`gi-v3-trace` 通过。
- `gi-v3-world` 第一次失败：`publish()` 用 `invalidate(MAX_SAFE_INTEGER)`，状态永远"过期"，世界永远不就绪；另外 blocked 行（无效材质 / 缺页）算进 pending，最粗层含 blocked 时永远不就绪。改为下一帧失效、blocked 单独计数后通过。
- `gi-v3-voxel` 只有 VT 缺页一项失败；临时 HEAD worktree 上同样失败，判定为既有问题；临时放过该项后其余全部通过，已还原 oracle（失败信息加了行 / lookup / 槽状态诊断）。
- `gi-v3-sponza` 没跑（完整场景，留到验收）。

## 2026-11-23 VT 缺页识别失效

- 根因：材质命名空间把 `hit.generation` 改成 `hit.world_ray_gi_0_generation`，体素构建的文本替换不再命中；从 `cc7a6a02` 起失效（它加了局部 `var generation`），与 `a1b6a45f` 无关。
- 修复：`gi_voxel_build.ts` 新增 `giVtMissHook`（任意前缀；VT 材质没挂上就报错），合同测试 1 条。
- 检查：check:quick 通过；test:node 1025 通过、164 已知、0 新增；`gi-v3-voxel`、`gi-v3-world` 通过。

## 2026-11-23 阶段 2：追踪语义、brick 缓存、合成混合、过度遮挡

- 追踪：`GI_TRACE_UNKNOWN` → `GI_TRACE_EXHAUSTED`（只有步数用完）；`pending` brick 在 `gi_world_trace_level` 内退到粗一层（`fallback` 位），最粗层当空；`lookupStatus.unknown` → `pending`，`control.unknownSamples` → `exhaustedSamples`。屏幕射线类别删掉 `environmentUnknown` / `worldUnknown` / `worldCoarse`，新增 `worldCached`（w = 6 + 0.25 × 天空可见度）；project 删掉"已知射线平均值顶替"。
- brick 缓存：`GiVoxelWorld.cache` / `cacheAccumulate`（5 × 12³ 行时 270 KiB + 540 KiB）；`GI_WORLD_CACHE_WGSL`、`GI_WORLD_CACHE_ACCUMULATE_WGSL`；世界光照 publish 把每个体素更新的射线写成一个 L1 SH 样本，project 把每个 probe 的本帧追踪写成一个样本；`schedule` 合并上一帧样本；gather 和 world_resolve 步数用完时读缓存，没有缓存时退到附近表面、再到天空。
- 过度遮挡：构建时每格累加三角形面积（scratch 每格 3 字）；体素记录加 `shape` 字（性能档每体素 36 → 40 B）；`gi_world_voxel_enter` 做平面判定。
- 合成：`native_environment` 按置信度混合 D 与遮挡后的 IBL。
- 测试：`gi-v3-trace` 参考改为 pending 退粗层并加 5 条平面射线；`gi-v3-voxel` 按独立 CPU 参考（`geometricCoverage`）检查几何覆盖率和平面偏移，MASK 覆盖率 = alpha × 几何；合同测试 `native-surface-lighting`、`gi-v3-planning` 跟着改；屏幕参考 fixture 重冻结为 `V4-2`；lab 跟着改名。
- 检查：check:quick 通过；test:node 1025 通过、164 已知、0 新增（`native-surface-lighting` 合同测试随合成改动更新）；GPU oracle `gi-v3-trace`（4092/4093 与解析参考一致，128 条射线走了 pending 退粗层）、`gi-v3-voxel`（164 个体素全为平面，93 个部分覆盖）、`gi-v3-world`、`gi-v3-screen-shaders`、`gi-v3-lighting`（furnace 1.92 / 2）、`gi-screen-equivalence`（生产与 `V4-2` 参考逐射线一致）通过。
- 没跑：`gi-v3-sponza`、浏览器验收（按计划在阶段 1、2 都完成后一次做）。

## 2026-11-23 阶段 2 返工：brick 缓存在物理辐射度下读成黑

- 问题：缓存累加用绝对定点（1/1024）、存储用 f16；Sponza 的 D 约 1e-4–5e-3，样本会量化为 0。合成 oracle 用的辐射度约 1，没有暴露。
- 修复：按行相对定点（刻度 = 上一采样帧峰值 × 2，±4 截断，2^20）；存储改 f32，每行 64 B；`GI_WORLD_STORE_ABI.cacheWords` 8 → 16。
- 测试：`gi-v3-lighting` 新增 1e-4 辐射度的开放地面缓存检查（c00 3.5455e-4，解析 3.5455e-4；天空可见度 1）；屏幕参考 fixture 按新代码重冻结（标签仍为 `V4-2`）。
- 检查：check:quick 通过；test:node 1025 通过、164 已知、0 新增；`gi-v3-lighting`（furnace 1.922，与历史一致）、`gi-v3-screen-shaders`、`gi-screen-equivalence`（逐射线一致）通过。等价 oracle 的房间里没有步数用完的射线，`worldCached` 路径只由 `gi-v3-lighting` 覆盖。

## 2026-11-23 阶段 1、2 验收（第一次）与建造批返工（进行中）

- Sponza 闭合 `2026-11-22T17-14-58.835Z-v4-stage2`（基线 `mipbias`）：走动 GI 重建 0–1 次；出帧 29.3 / 29.4 FPS、长帧 75 / 10 s（失败）；静止 GI 3.83 ms；参考 1.18 / 0.95 / 1.12（arcade、gallery 回归项失败）；太阳 / 天空 1.61/0.43、1.40/0.70、1.31/0.54；体素 / 网格天空 0.74；probe / 体素 1.45；静止 CV 0.103、闪烁 0.210（回归通过）。闭合前把 `closure.mjs` / `report.mjs` 里遗留的 `lookup.unknown` 改成 `pending`。
- 走动卡顿定位：新增建造 pass 的计时 scope 307–314 与 `walk-timing.mjs`；一个 64-brick 建造批 17–20 ms GPU（coverage ≤ 14、resolve ≈ 4、residency ≈ 2）。
- 返工：每帧引用预算 `buildReferenceBudget` = 512（`residency_scan` 推迟超出的 brick，`BATCH_DEFERRED`），覆盖率 p95 12.6 → 8.8 ms；residency 控制字新增本帧引用数 / 最密 brick 引用数与层级（诊断）。其余并行化尝试都更慢，已撤回（见工作线决策记录）。
- 检查：check:quick 通过；test:node 1025 通过、164 已知、0 新增；`gi-v3-voxel`（内容检查不设预算）、`gi-v3-world`、`gi-v3-trace` 通过。
- 未完成：跨帧续建；太阳项偏亮、天空项偏低的排查；Bistro 走动；`gi-v3-sponza` 本次运行报 "GI material demand is not published"，未查（加了每批计时，但没跑通）。

## 2026-11-23 验收返工（二）：跨帧建造、VT feedback 换源 bug、天空审计

- 跨帧建造：`build_begin` 状态机 + residency `buildBusy`；窗口 16 个引用 / brick / 帧，批预算 2048；滚出的行标 `BUILD_STALE`。
- bug：VT feedback 缓冲每帧轮换被当成换源（每 10 s 73–90 次"initial"重采集、全部行重建）。feedback 组改为按帧选取，删 `needsRebind`。
- 天空审计按平面 / 覆盖率判定；`walk-timing.mjs --realtime`。
- Sponza 闭合 `2026-11-23T00-32-21.370Z-v4-feedback`：长帧 9 / 8（通过）；出帧 37.7 / 36.0（失败，基线 41 / 38）；静止 GI 3.85 ms（目标内，比基线慢 0.44 ms）；参考 1.19 / 0.95 / 1.11；太阳 / 天空 1.63/0.48、1.39/0.70、1.32/0.55；体素 / 网格 0.78；probe / 体素 1.27（回归通过）；静止 CV 0.074；闪烁 0.213。同页 GI 关 53.5 / 52.4 FPS，开 / 关 0.70 / 0.69。
- 检查：check:quick 通过；test:node 1025 通过、164 已知、0 新增；`gi-v3-voxel`（含窗口 1 的跨帧等价测试）、`gi-v3-world`（含 feedback 轮换）、`gi-v3-trace`、`gi-v3-lighting` 通过。
- 没跑：`gi-v3-sponza`（上次报 "GI material demand is not published"，未查）、Bistro 走动。

## 2026-11-23 原因定位（M1–M6、K1）与 Product revision guard 修复

- 修复：GI 源 generation 的 guard 把虚拟几何的页提交（`contentRevision`）当成 Product 变化，帧内抛 "GI Product coverage changed before consumer submission"；改为只看发布状态、`productGeneration` 与租约有效性，`giSourceChange` 不再因 revision 单独重建；`needsSource` / `encodeFrame` 处理 Product 身份变化。合同测试补一条。
- 工具：`validation/labs/gi-visual/ref-ab.mjs`（缓存参考上的逐像素对比与光路回归）、`sky-trace-audit.mjs` + `sky-trace-page.mjs`（probe 射线逐条对源网格、天空能量逐阶段）、`sponza-reference.mjs --rays`（给定射线的网格可见度）。参考数据备份在 `.local/audit/sponza-ref-v4-feedback/`。
- 结果见工作线"原因定位"一节。
- 检查：check:quick 通过；test:node 1025 通过、164 已知、0 新增；`gi-v3-world` 通过。

## 2026-11-23 返工单元 A：每层按体素尺寸取 LOD

- `GeometryQueryCut` 新增细化模式 `coverage-error`：cluster 只在它替换的细 group 的误差（query group +28，认证配方下是累积的覆盖误差上界）超过需求时才细化；默认 `exact` 不变（射线查询仍用原始叶子）。`GeometryQueryWorkingSet` 可以传入自己的选 cut 函数。
- GI 源：工作集的误差比例改为 `levelErrorFraction`（新设置，默认 0.5，范围 [0, 1]）；`giLevelCut` 由一份延迟需求为每层生成一个 cut（第 k 层误差 × 2^k），合并后一次钉页、一次分段；catalog 每行记录层号（word 7），按 (产品, 代, 资产, 层, cluster) 排序；residency 的 count / scatter 只遍历 brick 所在层的 cluster；部分页就绪时按层过滤，readyHash 按层计算。
- 诊断：`page.mjs sourceAudit()`（每层 cluster 数、需求误差），`walk-timing.mjs` 启动时打印。
- 测试：`geometry-query-cut` 加覆盖误差 cut；新增 `gi-v3-source-catalog`（3 条：每层误差翻倍、共享 cluster 每层一行、设置范围）。
- 检查：check:quick 通过；test:node 1029 通过、164 已知、0 新增；`gi-v3-voxel`、`gi-v3-world` 通过。
- 验收：Sponza 闭合 `2026-11-23T04-40-10.088Z-v4-unitA`，A 的验收（开 / 关 ≥ 0.80、建造 ≤ 1.5 ms）未达到，天空项不变，详见工作线状态。

## 2026-11-23 返工单元 B（第一步 B2）：盒体素 2×2×2 子格占据

- 审计：`sky-trace-audit.mjs` 加挡光归因（新 `sky-trace-fields.mjs` 字段表；`sky-trace-page.mjs blockers()` 在 CPU 上按 `gi_world_trace_level` 的查找、DDA、平面和覆盖率重放每条射线，按层、体素类型、朝向、距离、双面、经 pending 退层、背面进入统计被挡天空能量）。B2 前：被挡 58 / 42 / 56%，盒体素占 > 99%，重放一致性 0.89 / 0.18–0.23。
- 实现：`voxel_fragment` 返回裁剪多边形的包围盒；扫描按包围盒保守标记子格（cover flags 8–15 位）；resolve 给盒体素写空子格掩码（shape 低 8 位，0 = 全占，`GI_WORLD_STORE_ABI.shape.subcellEmpty`）；`gi_world_voxel_enter` 对盒体素调用 `gi_world_subcell_enter`（最多穿过 4 个子格）。不加体素字。
- 测试：`gi-v3-trace` 加 3 条子格射线；`gi-v3-coverage` 参考加 `requiredSubcells`，扫描子格必须包含三角形明显穿过的所有子格（1462 / 2186 个覆盖格有空子格）；`gi-v3-voxel` 对盒体素做同样检查；合成世界 fixture 支持 `emptySubcells`。
- 检查：check:quick 通过；test:node 1029 通过、164 已知、0 新增；GPU oracle `gi-v3-screen-shaders`、`gi-v3-trace`、`gi-v3-voxel`、`gi-v3-world`、`gi-v3-lighting` 通过。
- 验收：天空审计被挡 33 / 22 / 40%，闭合 `2026-11-23T05-20-14.119Z-v4-unitB` 天空项 0.63 / 0.87 / 0.77，详见工作线状态。

## 2026-11-23 GI U1：屏幕命中改读上一帧表面辐射度

- 动机：`gi_screen_hit_radiance` 在屏幕已经命中真实表面后，还要在命中点附近重追一次世界体素取反照率和辐射度（W6 R1 / S5 / S5b 的补丁都在这条路径上），上一帧已经算好、带 VSM 阴影的画面没被用到。屏幕命中改读上一帧画面颜色，做法与 Lumen Screen Probe Gather、AMD GI-1.0 一致，没有移植代码。另外，工作区之前未提交的 U1 半成品删掉了三个射线类别，但源码还在引用，模板生成 `undefined.0`，GI 着色器编译不过；这一步把 U1 做完，一并修好。
- 实现：
  - 新 pass `GI/radiance capture`（scope 315），在 Native Surface 之后执行。读 `NativeSurface/HDR`（SSSR 之前的不透明辐射度，Rec2020 × P，没有反射、透明和雾）、最终深度和本帧 GPU 曝光 P，写 `GiScreen` 自己持有的 radiance history（rgba16float，内部分辨率的一半，每个 texel 取 2×2 里最近的像素）：rgb 为 Rec709 辐射度除以 P，曝光后亮度截断到 `GI_RADIANCE_CLAMP`（4），a 为线性视深。
  - `hit_resolve` 先用上一帧相机重投影命中像素的世界位置（静态世界假设），按线性深度（0.1 m + 3%）校验后读这个 texel，类别 `screenRadiance`；不在上一帧屏幕内、没有捕获帧或深度对不上时，退回原来的体素路径（改名 `gi_screen_hit_fallback`，类别 `screenFallback` / `screenUnresolved`）。
  - 有效性：`frame.reserved.y` 标记上一个提交帧是否捕获过。`resetHistory`、提交失败、Native 调试视图或光照诊断（会改写 HDR）都让下一帧没有 history。FrameGraph 用同一个导入资源排序：GI pass 读旧版本，capture 写新版本。
  - 射线类别：1–3 是屏幕命中（radiance / fallback / unresolved），4–6 不变；`world_resolve` 步数用完后取附近表面原来记成 `screenSampled`，它不是屏幕命中，单独成类 `worldNearest`（7）。
  - 没用运动矢量：本帧的 temporal seed 由 Native Surface 写，GI pass 在它之前执行。运动物体会被深度校验拒绝，走体素退路。
- 测试：屏幕参考 fixture 按新代码重新冻结为 `U1`；`gi-screen-equivalence` 绑定同一个 radiance history，屏幕命中按三类合计，新增"静止相机下读上一帧的屏幕命中 ≥ 80%"；`ref-page.mjs` 改为 import `GI_SCREEN_RAY_CLASS`，`sky-trace-audit.mjs` 的类别表跟着更新；GI 成本证据的每帧 dispatch 改为 18（4 + 13 + 1），`gi-v3-screen` 里过时的 15 一起改掉。
- 检查：check:quick 通过；改动后的 4 个 WGSL 模块（3 个环境变体 + capture）naga 离线校验通过；test:node 1104 通过、118 已知、0 新增；GPU oracle（RTX 2060 SUPER）：`gi-v3-screen-shaders`；`gi-screen-equivalence`：与 `U1` 参考逐射线完全一致，117.5 万条射线 0 条不同，屏幕命中 8.7%，其中 99.8% 读上一帧；`gi-toggle`：重新点亮 2.0 s，切换时 0 次编译；`gi-screen-motion`：平移 / 推拉 history 重置 0.0076 / 0.0035，闪烁均值 0.036 / 0.006；`gi-light-change`：20 帧恢复，目标 30。都通过。
- 没跑：`gi-v3-screen`（完整 Sponza，15 min 级）、`gi-sun-bounce` / `gi-arcade`（能量对 CPU 路径追踪），留给 U1 之后的 Sponza 闭合；`gi-screen-motion` 没有和旧代码同页对比。
- 同机前后对比（RTX 2060 SUPER，Sponza 1080p performance，`walk-timing.mjs --realtime --gi-off`，U1 前 `d33cc582` 在临时 worktree 里跑同一份脚本）：`hit_resolve` p50 0.19 → 0.12 ms，新增 capture 0.05–0.06 ms，GI 合计 p50 5.15 / 5.49 → 5.13 / 5.48 ms（arcade / atrium），性能上基本持平。按 GPU 帧时间算，GI 关 / 开 = 0.63 / 0.61（U1 前 0.64 / 0.62）；实时走动的开 / 关 0.94 / 0.87 被 60 Hz 刷新上限抬高了，不能当成真实比值。`walk-timing.mjs` 加了 `--gi-off`（GI 关时同一路径的 GPU 帧时间），summary 里也存全部 scope。

