---
id: domains/readme
state: current
verifies:
  files:
    - engine/src/index.ts
    - docs/MASTER.md
---

# 领域与 Owner 索引

本目录只作现有 Owner/源码导航，内容须以实际当前源码与直接消费者复核，不产生现役任务或准出资格。当前问题和依赖见 [机器问题索引](../core-reset/issues.json)，旧 [M 域索引](../modules/README.md) 仅保留历史场景与原件定位。

| 领域 | 当前职责与范围 |
| :--- | :--- |
| [Frame Runtime](frame-runtime.md) | `RendererCore`、FrameGraph、FrameCoordinator、统一时域重建（TAA/TSR）、后处理与资源寿命 |
| [Virtual Assets](virtual-assets.md) | `AssetRelease`、`OegPackV7` 几何容器、Cooked/Web 准备、`ScenePublication` 与 `GpuModelResidency` |
| [Visibility](visibility.md) | `ViewGeometryExecution`（Hybrid SW+HW）、HZB、`VisibilityKey ABI5` 与 VSM 2.0 阴影管线 |
| [Materials & Textures](materials-textures.md) | `GpuNativeMaterialScene`、AppearanceGraph、TextureResidency、VT 流送与 GPU 转码 |
| [Shading](shading.md) | `NativeSurface`、稀疏闭包池、`SunShadowPass`、`MegaLightsV2`、`32-bit VBAO`、GI、`HybridReflectionsRuntime`、大气云雾与实心玻璃 |
| [Platform](platform.md) | WebGPU 2026 能力协商、构建/测试工具与浏览器/Cycles 验证宿主 |
