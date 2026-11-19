---
id: visibility
kind: domain
owner: visibility
state: current
verifies:
  files:
    - engine/src/render/vsm
    - engine/src/shaders/vsm_page_table.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/vsm_sampling_publication.ts
    - engine/src/shaders/vsm_depth_bounds.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/gpu/ViewGeometryAbi.ts
    - engine/src/gpu/ResidentClusterAbi.ts
    - engine/src/assets/geometry-product/ResidentClusterPage.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/assets/geometry-product/GeometryProductWorkload.ts
    - engine/src/gpu/GpuShadowBoundsAbi.ts
    - engine/src/render/ShadowMeshletBounds.ts
    - engine/src/shaders/shadow_meshlet_bounds.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/features/VisibilityFeature.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/vsm/VsmReceiverDemandPass.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/view_geometry_window.ts
    - engine/src/shaders/native_packet_visibility.ts
    - engine/src/gpu/GpuFrameGeometryAttributesAbi.ts
    - engine/src/shaders/surface_geometry_completion.ts
    - engine/src/gpu/GpuWinnerInterpolationAbi.ts
    - engine/src/assets/geometry-product/GeometryProductResidentAttributes.ts
    - engine/src/shaders/geometry_source_decode.ts
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/render/vsm/VsmSettings.ts
---
# Visibility

## 当前源码边界

VSM内容变化与projection身份分开。`VsmGeneration`观察caster/source、GPU Scene提交与scene shading revisions；变更帧`VsmDepthBoundsPass`比较完整提交快照和asset source stamps，生成old/new affine AABB损伤，全部clip/mip/coarse按原pairing gutter交测试撤销局部ready，保留allocation及完整身份。Geometry upload/retire更新全部相关asset stamp，不依赖主视图可见性；MASK未知coverage保守损伤全部MASK。稳定帧不新增delta dispatch。完整caster depth域只扩不缩，扩大先撤销全部内容ready，不能复用旧reverse-depth编码。Sun/scene/device/projection/reset仍全失效。V6 M4 起，实例拓扑变化按 GPU Scene 的稳定物理 slot 对齐旧、新紧凑快照，移除实例仍传播旧包围盒，不仅因数量变化撤销全部页；每 Scene 仅首 View 生产。abort 不提交快照，旧 buffer 成功提交后经 fence 退休。[验证范围](../implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md)。

核对日期：2026-11-18；主Visibility由 `ViewGeometryExecution`（`PackedVisibilityPass` 驱动）统一承担无帧几何副本的 GPU DAG 遍历、索引组包与可见性光栅，VSM 已按下文新 owner 切换。VisibilityKey 为 `rg32uint`（`(clusterRef, localPrimitive)`，平坦 `EEngineFrameInstanceRecord = 336B` 直接消费），CPU 不读取 visible/work 以控制本帧 GPU。

`ResidentCluster`（`20` words = `80B`）在页准入冷解码期（`prepareResidentClusterPage`）向字 `18` 写入 `s8x4` 保守法线锥 `cone`（不改离线资产格式）。`view_geometry_selection` 不再派发 `seed_tasks`，由 `tasks.header[4]` 追踪波次并在 `select_nodes` 首波直接读取 `seeds` / `rejects`（零拒绝 HZB 恢复派发 0 个工作组）；`select_groups` 先于细化驻留 Bank 查询与 HZB 采样执行基于实例余子式逆视点的局部空间锥体背面剔除。

`GeometryTraversalPlan` 过滤 `roleExcluded` 跨角色无效种子，并基于 `GeometryTraversalBounds` 静态互补 DAG 切面计算 `potentialClusters` / `potentialTriangles` 紧上界：单窗口 `refs` 切分仍严格服从 `maxPacketBytes`，而全局 `payload` 按紧上界定容；`windows === 1` 时启用 `#directRefs` 直写 `refs`（不分配 `#selected`、不编码 `246` 窗口 Pass），多窗口将 `publish_window / finish_window` 并入 `249` Pass。`view_geometry_packet::emit_indexed_packet` 使用 `2 KiB` LDS 预投影簇内唯一局部顶点（兼容 `provoking` 双路径），执行保守齐次 6 平面视锥、WebGPU Y-down 有向面积背面/零面积与 `1/128 px` 扩张像素中心区间微剔除，单簇单次全局原子预留写出索引；光栅阶段通过预录制 `GPURenderBundle` 重放 `drawIndexedIndirect`，`HierarchicalZBuffer` 条件参数生成并入 `122: HZB/compute-pyramid`。

FrameProgramLowering 将写入后的 winner/depth/frame products 交给 NativeSurface；Surface 依据实际 winner 从驻留页直接解码恢复 Geometry 并 native shading。Temporal 仍使用 authoritative scene instance identity/motion。同相机视图下 `PackedVisibilityPass` 产出唯一 `FrameInstances`（`main.instances`），`main.transparent` 与 `ShadowGeometryWork` 只读共享该缓冲（不重复分配 `336B/槽` 或重复派发 `245` Pass，非 HZB 域 `#rejects` 仅留 `16B` 占位）；单窗口透明视图按 `(encoder, generation)` 同帧复用遍历与组包结果。

`VisibilityFeature`拥有独立`ShadowGeometryWork`：共享Scene/Product residency与主视图已展开的 `FrameInstances`，不使用主相机HZB/cone。
现在从本帧selected dirty fine/coarse金字塔拒绝无关refine，ordinary/Product coarse handoff按相交页实际world texel及`shadowLodErrorTexels`共同选级；不再常规SSE0或coarse requested全域驱动。
SHADOW missing-page demand沿已有延迟ring进入scheduler，不新增本帧CPU反馈控制或persistent geometry cache。

`VsmGeometryRaster`独立消费Shadow source/bounds，页外source在decode前拒绝，唯一顶点/活性alpha属性跨页复用；triangle/page SAT→无损CSR位集/前缀→有限native bins→实际命中indirect raster。
feature使用四gutter clip distances；baseline显式polygon clip并保留barycentric lineage，MASK从原triangle plane恢复CXY/梯度；opaque无FS，不页外discard或丢弃巨triangle。
source容量按32/64MiB分chunk同frame清一次/全量累积，完成status合法才commit，空几何可clear发布；旧显式/隐式pair及主Visibility的VSM专属分支已删除。
`GpuShadowBoundsAbi`属于Geometry，`GpuVsmGeometryAbi`属于VSM；页表/atlas/depth/descriptor生命周期仍由VSM持有。

receiver与sampling共享distance selector与fine两端，64texel×64page、最多16clip，仅mip0/5管理；所有有效正reverse-depth需求完整发布。
raw/admitted分开，优先相邻fine后coarse兜底，不混coarse过渡。资源档显式16/64/256MiB，不以设备上限自动开启最高档。
alloc/evict/roll/damage/commit mutation维护persistent sampling descriptor，首次/reset完整初始化，final lighting scratch始终完整copy。
alpha view依赖来自实际lowered coverage；source/influence仅写变化runs，提交baseline不在abort推进。兼容publication/queue重绑复用大scratch，旧绑定按末读fence退休。

## 验证与目标

VSM atlas/page完成后发布fine/coarse采样descriptor，完整world/mip/generation/epoch/namespace与flags由producer校验，Native同次几何恢复执行Sun查询/滤波。
当前仍是disk4/1.5texel、point/gather诊断；本步不改filter。选级、geometry/raster/status、descriptor与生命周期的小型GPU出口及未运行的完整Renderer/VT/HDR/streaming组合，
只读[当前执行记录](../implementation/eengine-vsm-quality-execution-2026-10.md)。旧性能结果不自动证明新CSR/裁剪路径净收益。

VSM、Geometry/Surface 的日期化实施和原验证范围分别见 [VSM历史执行记录](../implementation/eengine-v4-vsm-execution-2026-10.md)、[Geometry/Surface历史执行记录](../implementation/eengine-v4-native-shading-execution-2026-10.md)。当前模块和延期责任由 [文档导航](../README.md) 导航；这些旧记录不继续原施工顺序，也不自动证明最新源码所有 corner cases、画质或性能。

目标见[V4 母稿](../architecture/native-shading.md)；历史 cache/proof 身份不约束 winner contract。来源记录见[porting ledger](../porting/renderer.md)，旧结果通过历史与 Git 追溯。


2026-11-05 VSM：receiver输出完整raw demand并标记活动word，排序list同时服务下一帧sparse reset
和实际数量indirect admission；touch融合miss计数，miss scatter只遍历准入请求。
resident request/miss/scan存储有界且保coarse plane，dirty位图由allocation/caster写、完整commit/roll清，
publish保原tier/oldest/budget，commit以selected数量间接派发。Native filter mode进入既有shader
publication身份；bias/lightSize继续uniform，不减少filter samples。结果只读既有VSM执行记录。
