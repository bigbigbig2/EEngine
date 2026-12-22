---
id: domains/visibility
state: current
verifies:
  files:
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/gpu/ResidentClusterHeap.ts
    - engine/src/gpu/ResidentClusterAbi.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_route.ts
    - engine/src/shaders/view_geometry_sw_raster.ts
    - engine/src/shaders/subgroup_primitives.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/render/vsm/VsmAllocatePagesPass.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/vsm/VsmDepthBoundsPass.ts
    - engine/src/render/vsm/VsmInvalidationPass.ts
    - engine/src/shaders/vsm/vsm_allocate_pages.ts
    - engine/src/shaders/vsm/vsm_caster_invalidation.ts
    - engine/src/shaders/vsm/vsm_cull_aux.ts
    - engine/src/shaders/vsm/vsm_geometry.ts
    - engine/src/shaders/vsm/vsm_foliage_wpo.ts
---

# Visibility & VSM

## 当前生产 Owner 与入口

| Owner | 核心源码入口 | 当前职责与直接消费者 |
| :--- | :--- | :--- |
| **ResidentClusterHeap** | `ResidentClusterHeap.ts`、`ResidentClusterAbi.ts` | 三流分离常驻 80 B Cluster 描述符（`HotRasterCluster 32B` + `HotCullCluster 32B` + `ColdClusterMeta 16B`），包含 V5 量化位置原点、步长与保守法线锥。 |
| **ViewGeometryExecution（Hybrid SW+HW）** | `ViewGeometryExecution.ts`、`view_geometry_selection.ts`、`view_geometry_route.ts`、`view_geometry_sw_raster.ts`、`native_packet_visibility.ts` | 两级遍历和 HZB 重查后按簇分流（`SW_CLUSTER_MAX_EXTENT_PX = 16`，SW 路径排除 MASK、hashed 与风动簇）。具备共面 Early-Z 身份守卫与 `hwIndices` 溢出零丢面回退；支持 `primitive-index` 或 provoking vertex 身份映射。 |
| **HierarchicalZBuffer** | `HierarchicalZBuffer.ts`、`hzb_reduce.ts`、`FrameProgramLowering.ts` | `rg16float` 保守深度金字塔。late recheck 路径先构建 HZB 供恢复，再按恢复工作条件更新最终 HZB。 |
| **方向 / 局部阴影** | `VsmGeneration.ts`、`VsmDepthBoundsPass.ts`、`VsmReceiverDemandPass.ts`、`LocalVsmPass.ts` | 方向页与局部 face 分别维护；静态域复用同时受 scene/instance/caster、页投影与动态覆盖影响。 |

## 当前边界

- 按输出与间接参数核实动静更新、跨面采样、MASK 覆盖、恢复路径与失效页年龄，不能由全局版本或容量上限推断真实工作量。
- [M1](../modules/M1-surface-geometry-vt.md)、[M2](../modules/M2-direct-lighting-shadows.md)、[M7](../modules/M7-full-stack-portability.md) 仅索引回归域；详见架构书 §2、§3.1。
