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
    - engine/src/shaders/view_geometry_packet.ts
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
| **ResidentClusterHeap** | `ResidentClusterHeap.ts`、`ResidentClusterAbi.ts` | 设备共享常驻 96 B Cluster 描述符，包含 V5 量化位置原点与步长；页准备期计算保守法线锥。 |
| **ViewGeometryExecution（V6 M3）** | `ViewGeometryExecution.ts`、`view_geometry_selection.ts`、`view_geometry_packet.ts`、`native_packet_visibility.ts` | 无 `seed_tasks` 波次遍历 + 余子式法线锥背面剔除 + `2048B` LDS 唯一顶点预投影微三角剔除 + 单窗 `#directRefs` + `GPURenderBundle` 光栅；输出 ABI5 `rg32uint` VisibilityKey（实例槽 + 24b descriptor + 8b primitive）。同 View 的主视图、透明与阴影共享 `FrameInstances`（336B/槽）。 |
| **HierarchicalZBuffer（V6 M3）** | `HierarchicalZBuffer.ts`、`hzb_reduce.ts`、`FrameProgramLowering.ts` | `rg16float` 保守深度金字塔。late recheck 路径先构建 HZB 供恢复，再按恢复工作条件更新最终 HZB；不能按图节点数推断实际 GPU 工作。 |
| **VSM 阴影管线（V6 M4）** | `VsmDepthBoundsPass` → `VsmReceiverDemandPass` → `VsmAllocatePagesPass` → `VsmAtlasRasterPass` (`VsmGeometryRaster`) → `VsmInvalidationPass` | 管理 `depth32float` Atlas、局部物理槽拓扑失效、单 View `point/stable-PCF` 安全深度延迟，以及由 `publish_dirty` 统一发布的 32B 选中页投影记录（供 broad phase/SAT/双裁剪路径共享）。 |

## 已知缺口与待处理项

- **VSM VG 发布帧长尾（75–109 ms）**：VG 批量页发布时单帧仍可能选中数十至数百脏页并产生数千万候选/SAT 偶对；且 `vsm_caster_invalidation.ts` 中 `maximum_slope = 10002.0` 使深度延迟在实景几乎零过滤（Bistro `2,123` vs `2,122`）。后续需实施真正的脏页/偶对多帧限流（停止向 PCSS/透明扩展深度延迟），见 [收敛规划](../history/design/eengine-architecture-review-and-convergence-plan-2026-11.md)。
