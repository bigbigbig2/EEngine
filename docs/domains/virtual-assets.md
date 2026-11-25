---
id: domains/virtual-assets
state: current
verifies:
  files:
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/OegPackV6.ts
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
| **OEGPACK 6 / G5 / Q5** | `engine/src/assets/OegPackV6.ts`、`assets/geometry-product/*` | 唯一现行运行时几何包解析入口；Render (G5) 与 Exact Query (Q5) 共享 Product 身份、四 Bank 驻留基座与 `OffsetAllocator` 字节池。**当前格式版本（本页为唯一权威表述）**：运行时只接受 OEGPACK 6.0（`parseHeader` 对其他版本报 "recook source"），无 OEGPACK 5 容器解码路径（`decodeOegPackPageV5` 等 V5 名称只指页/Meshlet 布局代次）；Native cooker 与 Web cooker 现为 `OEGPACK6 G5 Query5 WebABI14`（`WEB_GEOMETRY_COOKER_ABI_VERSION` 与 C++ `kAbiVersion` 均为 14；ABI 14 起分页 plan/producePage/builder 输出 V5 页，配方字 76 为 V5 位置步长；ABI 13 增加 `eengine_web_geometry_cook_v5_pack`，输出与原生 `--pack-format 7 --canonical-input 1` 逐字节一致的 OEGPACK 7，V4 section 导出不变）。OEGPACK 7（`assets/OegPackV7.ts` + `geometry-product/VegetationSections.ts`，植被装配段）仅有 C++ `ValidateOegPackV7File` 与 TS `openOegPackV7` 及合同测试，**尚未接入运行时加载器**（植被 M2-1 之前只有植被路径写 V7，见[植被工作线](../workstreams/vegetation.md)）。 |
| **Cooked 准备链** | `CookedAssetPreparation.ts`、`AssetWorkerPool.ts` | 统一持有几何与图像 Worker 准备任务；V6 M6 U4 已重叠同一 Model 的共享几何描述符与材质准备。 |
| **Scene 发布与共享模型驻留** | `ScenePublication.ts`、`GpuModelResidency.ts` | 管理 Scene 成员增量差值与跨实例共享几何准入；设备共享 4 Bank + 元数据，单事务提交、abort 回滚、末消费者 fence 后退休。 |
| **页流送与精化** | `VirtualGeometryResidency.ts`、`GeometryPageStreamingRuntime.ts`、`SceneRefinement.ts` | 隐藏槽位写入解码页，普通帧事务原子切换页位置并向 VSM 发布局部 caster 变更域。 |

## 已知缺口与待处理项

- **IO 并发与逐页 SHA-256 阻塞**：`AssetRelease` 默认 `rangeConcurrency = 4` 且逐定位页/逐 Blob 校验 SHA-256，叠加冷发布等待 `await retirement`，拉长 Bistro 完整视角就绪时间（55–61s），见 [收敛规划](../history/design/eengine-architecture-review-and-convergence-plan-2026-11.md)。
- **离线 Cooker 源码参考**：离线构建工具位于 `engine/tools/`（`compile-asset-release.mjs`、`cook-offline-scene.mjs`、`cook-range-gltf-scene.mjs`），Nyx 算法映射见 [Geometry Porting](../porting/geometry.md)。
