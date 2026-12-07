---
id: porting/visibility
state: current
verifies:
  files:
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_cull.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_route.ts
    - engine/src/shaders/view_geometry_sw_raster.ts
    - engine/src/shaders/subgroup_primitives.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/geometry/GeometryHierarchy.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/render/HierarchicalZBuffer.ts
---
# Visibility

当前生产 Owner 与职责以 [Visibility 领域文档](../domains/visibility.md) 为准；本页只记录来源、许可与适配边界。

## VIS-VIEW-GEOMETRY · ViewGeometryExecution（V6 M3 `86350d9b` → Wave 4 Hybrid SW+HW）

- Local owner/source: `engine/src/render/ViewGeometryExecution.ts`、`engine/src/shaders/subgroup_primitives.ts`（任意宽度 `subgroups 4..128` + Core 2/3-barrier 兜底）、`engine/src/shaders/view_geometry_cull.ts`、`engine/src/shaders/view_geometry_selection.ts`（2 级有界 LDS BVH8 遍历 / SSE / HZB / page demand）、`engine/src/shaders/view_geometry_route.ts`（SW/HW 簇直分路由 + HW MRT 紧凑裁剪索引发射）、`engine/src/shaders/view_geometry_sw_raster.ts`（主视口 Spec A 64-bit / Spec B 32-bit 2-Pass 24.8 软光栅 + 全屏 `SW Merge`）、`native_packet_visibility.ts`（非索引 `drawIndirect(384)` VisBuffer/透明 与 紧凑索引 2B HW MRT）、`engine/src/geometry/GeometryHierarchy.ts`、`HierarchicalZBuffer.ts`。
- Upstream: Bevy <https://github.com/bevyengine/bevy>；nanite-webgpu <https://github.com/Scthe/nanite-webgpu>；meshoptimizer <https://github.com/zeux/meshoptimizer>；Nyx DAGCull（见 [geometry](geometry.md) GEO-VIRTUAL-RUNTIME 与 `geometry-function-map.json`）；本地 VSM 24.8 定点光栅（`94f2f154`，`engine/src/shaders/vsm/vsm_geometry.ts`）。
- Revision: Bevy `c7627bd5f31bad130988b8643dbdf64cb1762970`（主视口 Hybrid SW+HW Meshlet 架构，更新自早期 `5f8270f2e049f90139a503d1e930070d926f9427`）；nanite-webgpu `b9cd33f65bb3cdba0464717e0fa621d330d2116f`；meshoptimizer `73583c335e541c139821d0de2bf5f12960a04941`。
- Upstream source: Bevy `crates/bevy_pbr/src/meshlet/{cull_bvh,cull_clusters,visibility_buffer_software_raster,visibility_buffer_hardware_raster,remap_1d_to_2d_dispatch}.wesl`（2D 间接派发、每簇 LDS 顶点缓存、无除法扫描线区间、SW/HW 分流与非索引硬件光栅）及 `meshlet_cull_shared.wgsl`；nanite-webgpu `src/passes/cullInstances/*`、`cullMeshlets/*`；meshoptimizer 保守法线锥；本地 `94f2f154` 24.8 整数 Top-Left 边方程。
- License: Bevy MIT OR Apache-2.0（采用 MIT）；nanite-webgpu MIT；meshoptimizer MIT。
- Adoption: traceable local reimplementation；以 Bevy `c7627bd5` 的 Meshlet SW/HW 分流与 LDS 软光栅组织结合本地 24.8 Top-Left 整数边方程和任意宽度 Subgroup 原语在原生 WebGPU WGSL 中重建。Nyx DAGCull 映射按 `geometry-function-map.json` 的 `requiredValidation` 核验。
- Retained invariants: GPU producer → GPU indirect consumer 闭合、本帧 GPU 计数不回读控制 CPU、保守 Frustum/HZB/法线锥、有界队列与显式 overflow（含 Spec B `SwSurvivingTri32B` 溢出保险丝）、Spec A ↔ Spec B Bit-Exact 等深平局一致、主视图 / 透明 / 阴影共享 `HotFrameInstance`（64 B/槽）。
- engine/WebGPU differences: 2 级有界 `wg_queue[256]`（`<= 4` 步本地 BFS + 间接 Level-2，零持久自旋死锁）；SW 软光栅双特化（Spec A `atomic_vec2u_min_max` 单趟 64-bit `atomicStoreMax` / Spec B 32-bit 2-Pass 0 二次 V5 解码）；HW VisBuffer/透明采用非索引 `drawIndirect(384)`，2B HW MRT 采用紧凑裁剪 `u32` 索引缓冲（`<= 30 MiB`，0 顶点别名、保 GPU 后变换顶点缓存）；退役 `view_geometry_packet.ts`、`128 MiB payload` 与 `28–112 MiB` 顶点别名拓扑半堆。
- Local validation: `node tools/gpu-oracle.mjs main-sw-raster-parity`、`2b-depth-equal-parity`、`m3-virtual-geometry-culling`、`engine/tests/unit/view-geometry-r2.test.mjs`、`engine/tests/contract/view-geometry-storage-limit.test.mjs`。

## VIS-KEY · Hardware VisibilityKey

- Local owner/source: `GpuVisibilityKeyAbi.ts`、`native_packet_visibility.ts`，消费者为 NativeSurface / Native Execution Bins 与 debug resolve。
- Upstream: WebGPU/WGSL specifications；Burns & Hunt Visibility Buffer；Timberdoodle <https://github.com/Sunset-Flock/Timberdoodle>。
- Revision: WebGPU/WGSL living specs reviewed 2026-08-28；Timberdoodle `aa7f35483a9e312acb458d5a32ae9e0eea13c220`。
- Upstream source: Timberdoodle `draw_visbuffer.hlsl`、`analyze_visbuffer.hlsl`、`visbuffer.hlsl`、`shade_opaque.hlsl`。
- License: specifications/paper are semantic references；Timberdoodle Apache-2.0。
- Adoption: specification/reference reimplementation plus selected lookup invariants。
- Retained invariants: compact pixel identity、reverse-Z depth、invalid sentinel、single visible-pixel shading。
- engine/WebGPU differences: ABI5 `rg32uint`：实例槽 + `24-bit descriptor slot + 8-bit local primitive`，有效 local primitive 0..127，descriptor slot ≤ `0x00fffffe`，`0xffffffff/0xfffffffe` 保留。
- Fallback/lifecycle: invalid/stale key rejects conservatively and increments diagnostics。
- Local validation: visibility-key ABI tests、debug views 和 invalid-key counter。

## 已退休条目（不恢复）

以下本地实现已于 V6 M3（`86350d9b`，2026-11-08）随 owner 切换删除，原账本见 Git `7241c20a:docs/porting/visibility.md`：

- **VIS-WORK**（`GpuWorkGenerationAbi` 层级 work generator）与 **VIS-MESHLET-WORK-V2**（`GpuMeshletRasterWorkAbi` / `MeshletWorkCandidate` / `MeshletBucketRaster` 32+32 bucket raster）→ 由 VIS-VIEW-GEOMETRY 取代。
- **VIS-LARGE-SETUP-V2**（大三角形 setup cache）与 **VIS-SHADING-BIN-V1**（Sparse Shading Bin）→ 由 NativeSurface / Native Execution Bins 取代；WickedEngine 的现役引用见 `NativeExecutionBins.ts` 与 [shading](shading.md)。
- **来源禁令保留**：Kooch `976eab6038f55edc477c42c57e49ed8918190bfe` 为 All Rights Reserved，状态 `reject-adoption`，禁止复制、翻译或派生其 WGSL。
