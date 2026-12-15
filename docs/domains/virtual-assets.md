---
id: domains/virtual-assets
state: current
verifies:
  files:
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/OegPackV7.ts
    - engine/src/assets/geometry-product/OegPackProductAsset.ts
    - engine/src/assets/geometry-product/ResidentClusterPage.ts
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
| **AssetRelease V2** | `engine/src/assets/AssetRelease.ts`、`ReleaseLocator.ts`、`loaders/loadAssetRelease.ts` | 读取 `release.json` 与 OELC1 定位器；场景入口缺省 24 路 Range、编码数据限额 64 MiB、定位器 16 路信用与认证前缀 LRU。规格见 [Asset Release V2](../specs/offline-asset-release-v2.md)。 |
| **几何产品容器（OEGPACK 7）** | `OegPackProductAsset.ts`、`OegPackV7.ts`、`OegPackRange.ts` | 普通 Product 与 Release 元数据 Worker 均已使用现役 **`OegPackV7`**（`OegPackV6.ts` 仅保留 Range 辅助重导出以兼容导入名）；格式见 [OEGPACK 7 格式](../specs/oegpack-7.md)。 |
| **Cooked 准备链** | `CookedAssetPreparation.ts`、`AssetWorkerPool.ts` | 统一持有几何与图像 Worker 准备任务；重叠同一 Model 的共享几何描述符与材质准备。 |
| **Scene 发布与共享模型驻留** | `ScenePublication.ts`、`GpuModelResidency.ts` | 管理 Scene 成员增量差值与跨实例共享几何准入；设备共享 4 Bank + 元数据，单事务提交、abort 回滚、末消费者 fence 后退休。 |
| **页流送与精化** | `VirtualGeometryResidency.ts`、`GeometryPageStreamingRuntime.ts`、`SceneRefinement.ts` | 隐藏槽位写入解码页，静默 EMA 边际预算控制每帧发布（已替换原 `18.33 ms` 固定常数），普通帧事务原子切换页位置并向 VSM 发布局部 caster 变更域。 |

## 当前源码真实缺口（归 [M1](../modules/M1-surface-geometry-vt.md) 与 [M7](../modules/M7-full-stack-dual-gpu.md)）

- **`ProvokingMeshlet8Bit` 运行时 CPU 现算**：`ResidentClusterPage.ts:214` 对每个加载页的每个簇在 CPU 现算，未离线烘焙进几何产品且未在支持 `primitive-index` 的设备上跳过（归 M1）。
- **`SW-OMM` 与 `TV-MicroNTC` 离线烘焙未接入**：`engine/tools/` 离线 Cooker 尚未生成 `SparseOpacityMicromapN3` 与真实 `TV-MicroNTC` 载荷（归 M1）。
- **2.07M 高密森林流送收敛与 G2 远景植被保覆盖**：每页发布误重置 `SceneRefinement` 阻塞 `view-settled`、运动期 `costScale` 压死 `0.125`、`?rangeCache=opfs` 阻塞与 `GeometryCooker.cpp:837` 远景 MASK 覆盖能量掉至 `0.747` 待闭环（归 M1 / M7）。
- **离线 Cooker 源码参考**：`engine/tools/`（`compile-asset-release.mjs`、`cook-offline-scene.mjs`、`cook-range-gltf-scene.mjs`），Nyx 算法映射见 [Geometry Porting](../porting/geometry.md)。
