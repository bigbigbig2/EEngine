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
| **VSM 2.0 阴影管线** | `VsmDepthBoundsPass` → `VsmReceiverDemandPass` → `VsmAllocatePagesPass` → `VsmAtlasRasterPass` (`VsmGeometryRaster`) → `VsmInvalidationPass`、`vsm_cull_aux.ts` | `VSM_BORDER = 0` `4096²` 无边距单池（静态双池已退役）、`6` 级 HPB 与 `8×8` Min/Max PageHZB、`48` 页延迟失效预算、`vsm_foliage_wpo.ts` 簇页三角发生量预算（原 `<= 4096` 旁路已删除）与 `SW-OMM` GPU 消费入口。 |

## 当前源码真实缺口

- **`SW-OMM` 离线烘焙与加载 0% 接入**：VSM/CWBVH GPU 端已能消费 `opacityMicromap`，但离线 Cooker 与资产加载器尚不生成该数据（归 [M1](../modules/M1-surface-geometry-vt.md)）。
- **Specular AA 粗糙度方差映射 bug**：`native_packet_visibility.ts` 误将法线方差直接叠加至线性 `α` 而非 `α²`（归 [M1](../modules/M1-surface-geometry-vt.md)）。
- **Local VSM 90° 立方体面缝**：`vsm_local_sampling.ts:246, 291` 在 `BORDER = 0` 下跨页查找仍钳制在单面内，跨面未分配页返回 `horizon_vis` 漏光（归 [M2](../modules/M2-direct-lighting-shadows.md)）。
- **高密森林光视角裁剪与远景 MASK 覆盖**：光视角缺实例级裁剪；`GeometryCooker.cpp:837` 缺远景 MASK 覆盖率保持误差项（归 [M1](../modules/M1-surface-geometry-vt.md) 与 [M7](../modules/M7-full-stack-dual-gpu.md)）。
