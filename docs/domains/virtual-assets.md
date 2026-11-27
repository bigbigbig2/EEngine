---
id: domains/virtual-assets
state: current
verifies:
  files:
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/OegPackV7.ts
    - engine/src/assets/geometry-product/OegPackProductAsset.ts
    - engine/src/assets/web-cook/wasm/WebGeometryCookerAbi.ts
    - engine/src/assets/codec/CookedAssetPreparation.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GpuModelResidency.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/GeometryProductBytePool.ts
    - engine/src/render/SceneRefinement.ts
---

# Virtual Assets

## 当前生产 Owner 与入口

| Owner | 核心源码入口 | 当前职责与直接消费者 |
| :--- | :--- | :--- |
| **AssetRelease V2** | `engine/src/assets/AssetRelease.ts`、`ReleaseLocator.ts`、`loaders/loadAssetRelease.ts` | 读取 `release.json` 与 OELC1 二进制 Range 定位器，共享 `CookedAssetCredit`（4 槽 / 64 MiB）与认证前缀 LRU。规格见 [Asset Release V2](../specs/offline-asset-release-v2.md)。 |
| **几何产品容器** | `engine/src/assets/geometry-product/OegPackProductAsset.ts`、`engine/src/assets/OegPackV7.ts` | 普通 Product 与 Release 元数据 worker 均使用 V7；容器版本与页、Meshlet、Web ABI 分开。[OEGPACK 7 格式](../specs/oegpack-7.md)。旧植被段能解析，但旧装配/部件不进入生产遍历；不能把解析成功当成植被上线。V6 夹具迁移的旧证据见[历史记录](../history/workstreams/p1-3-handoff.md)。 |
| **Cooked 准备链** | `CookedAssetPreparation.ts`、`AssetWorkerPool.ts` | 统一持有几何与图像 Worker 准备任务；V6 M6 U4 已重叠同一 Model 的共享几何描述符与材质准备。 |
| **Scene 发布与共享模型驻留** | `ScenePublication.ts`、`GpuModelResidency.ts` | 管理 Scene 成员增量差值与跨实例共享几何准入；设备共享 4 Bank + 元数据，单事务提交、abort 回滚、末消费者 fence 后退休。 |
| **页流送与精化** | `VirtualGeometryResidency.ts`、`GeometryPageStreamingRuntime.ts`、`SceneRefinement.ts` | 隐藏槽位写入解码页，普通帧事务原子切换页位置并向 VSM 发布局部 caster 变更域。 |

## 已知缺口与待处理项

- **IO 并发与逐页 SHA-256 阻塞**：`AssetRelease` 默认 `rangeConcurrency = 4` 且逐定位页/逐 Blob 校验 SHA-256，叠加冷发布等待 `await retirement`，拉长 Bistro 完整视角就绪时间（55–61s），见 [收敛规划](../history/design/eengine-architecture-review-and-convergence-plan-2026-11.md)。
- **离线 Cooker 源码参考**：离线构建工具位于 `engine/tools/`（`compile-asset-release.mjs`、`cook-offline-scene.mjs`、`cook-range-gltf-scene.mjs`），Nyx 算法映射见 [Geometry Porting](../porting/geometry.md)。
