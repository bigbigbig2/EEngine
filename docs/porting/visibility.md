---
id: porting/visibility
state: current
verifies:
  files:
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/geometry/GeometryHierarchy.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/render/HierarchicalZBuffer.ts
---
# Visibility

当前生产 Owner 与职责以 [Visibility 领域文档](../domains/visibility.md) 为准；本页只记录来源、许可与适配边界。

## VIS-VIEW-GEOMETRY · ViewGeometryExecution（V6 M3，`86350d9b` 起）

- Local owner/source: `engine/src/render/ViewGeometryExecution.ts`、`engine/src/shaders/view_geometry_selection.ts`（wave 遍历 / SSE / HZB / page demand）、`view_geometry_packet.ts`（LDS 微三角剔除与 packet 生成）、`native_packet_visibility.ts`（光栅写 VisibilityKey）、`engine/src/geometry/GeometryHierarchy.ts`（层级与 SSE 常量）、`HierarchicalZBuffer.ts`。
- Upstream: Bevy <https://github.com/bevyengine/bevy>；nanite-webgpu <https://github.com/Scthe/nanite-webgpu>；meshoptimizer <https://github.com/zeux/meshoptimizer>；Nyx DAGCull（见 [geometry](geometry.md) GEO-VIRTUAL-RUNTIME 与 `geometry-function-map.json`）。
- Revision: Bevy `5f8270f2e049f90139a503d1e930070d926f9427`；nanite-webgpu `b9cd33f65bb3cdba0464717e0fa621d330d2116f`；meshoptimizer `73583c335e541c139821d0de2bf5f12960a04941`。
- Upstream source: Bevy `meshlet_cull_shared.wgsl`（scale / nearest-distance，引用见 `GeometryHierarchy.ts`）、`cull_instances.wgsl`、`cull_bvh.wgsl`、`cull_clusters.wgsl` 仅作语义参考；nanite-webgpu `src/passes/cullInstances/*`、`cullMeshlets/*`；meshoptimizer 保守法线锥。
- License: Bevy MIT OR Apache-2.0（采用 MIT）；nanite-webgpu MIT；meshoptimizer MIT。
- Adoption: traceable local reimplementation；没有复制上游表达性 Shader。Nyx DAGCull 映射在本次 owner 切换后状态为 `pending-native-adoption`，需按 `geometry-function-map.json` 的 `requiredValidation` 重新核验。
- Retained invariants: GPU producer → GPU indirect consumer 闭合、本帧 GPU 计数不回读控制 CPU、保守 Frustum/HZB/法线锥、有界队列与显式 overflow、主视图 / 透明 / 阴影共享 `FrameInstances`（336 B/槽）。
- engine/WebGPU differences: 无 `seed_tasks` 的 wave 遍历、2048 B LDS 唯一顶点预投影、单窗 `#directRefs` + `GPURenderBundle`；不使用 MDI、mesh shader、bindless 或 64-bit atomic。
- Local validation: `node tools/gpu-oracle.mjs m3-virtual-geometry-culling`、`engine/tests/contract/m3-virtual-geometry-culling.test.mjs`、`view-geometry-products.test.mjs`。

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
