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
    - engine/src/shaders/vsm/vsm_geometry.ts
---

# Visibility & VSM

## 当前生产 Owner 与入口

| Owner | 核心源码入口 | 当前职责与直接消费者 |
| :--- | :--- | :--- |
| **ResidentClusterHeap** | `ResidentClusterHeap.ts`、`ResidentClusterAbi.ts` | Wave 2 三流分离常驻 80 B Cluster 描述符（`HotRasterCluster 32B` + `HotCullCluster 32B` + `ColdClusterMeta 16B`，0 顶点别名拓扑半堆），包含 V5 量化位置原点、步长与保守法线锥。 |
| **ViewGeometryExecution（Hybrid SW+HW）** | `ViewGeometryExecution.ts`、`ResidentClusterAbi.ts`、`view_geometry_selection.ts`、`view_geometry_route.ts`、`view_geometry_sw_raster.ts`、`native_packet_visibility.ts` | 两级遍历和 HZB 重查后按簇分流。默认 `SW_CLUSTER_MAX_EXTENT_PX = 16`，普通 SW 路径排除 MASK、hashed 和风动簇。Spec A/B 输出合并，2B HW MRT 用裁剪索引，VisBuffer/透明使用非索引绘制。`rg32uint` 的 indexed MRT 标记路径将 primitive 置 0，属性由后续硬件插值恢复。 |
| **HierarchicalZBuffer（V6 M3）** | `HierarchicalZBuffer.ts`、`hzb_reduce.ts`、`FrameProgramLowering.ts` | `rg16float` 保守深度金字塔。late recheck 路径先构建 HZB 供恢复，再按恢复工作条件更新最终 HZB；不能按图节点数推断实际 GPU 工作。 |
| **VSM 阴影管线（V6 M4）** | `VsmDepthBoundsPass` → `VsmReceiverDemandPass` → `VsmAllocatePagesPass` → `VsmAtlasRasterPass` (`VsmGeometryRaster`) → `VsmInvalidationPass` | 管理 `depth32float` Atlas、局部物理槽拓扑失效、单 View `point/stable-PCF` 安全深度延迟，以及由 `publish_dirty` 统一发布的 32B 选中页投影记录（供 broad phase/SAT/双裁剪路径共享）。 |

## 已知缺口与待处理项

- **VG 发布与 VSM 长尾**：`vsm_caster_invalidation.ts` 的 `maximum_slope` 现为 64；`vsm_foliage_wpo.ts:33` 仍有 `activeCasterCount <= 4096` 旁路导致建筑场景批量流送时 VSM 单帧长尾尖刺，且 `GeometryPageStreamingRuntime.ts:50` 仍使用 `18.33 ms` 固定常数。V2 [重构计划 D](../design/eengine-endgame-refactoring-plan-v2.md) 排入删除 `<= 4096` 旁路改为簇页三角发生量预算与静默帧 EMA 边际流送控制器。
