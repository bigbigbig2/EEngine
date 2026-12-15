---
id: domains/readme
state: current
verifies:
  files:
    - engine/src/index.ts
    - docs/MASTER.md
---

# 领域与 Owner 索引

每页只记录**当前 HEAD 源码实现事实**：核心 Owner、源码入口、直接消费者与真实待修缺口（缺口按模块归入 [docs/modules/](../modules/README.md)）。历史过程与旧计划不在此堆积。

| 领域 | 当前职责与范围 |
| :--- | :--- |
| [Frame Runtime](frame-runtime.md) | `RendererCore`、FrameGraph、FrameCoordinator、统一时域重建（TAA/TSR）、后处理与资源寿命 |
| [Virtual Assets](virtual-assets.md) | `AssetRelease`、`OegPackV7` 几何容器、Cooked/Web 准备、`ScenePublication` 与 `GpuModelResidency` |
| [Visibility](visibility.md) | `ViewGeometryExecution`（Hybrid SW+HW）、HZB、`VisibilityKey ABI5` 与 VSM 2.0 阴影管线 |
| [Materials & Textures](materials-textures.md) | `GpuNativeMaterialScene`、AppearanceGraph、TextureResidency、VT 流送与 GPU 转码 |
| [Shading](shading.md) | `NativeSurface`、稀疏闭包池、`SunShadowPass`、`MegaLightsV2`、`32-bit VBAO`、GI、`HybridReflectionsRuntime`、大气云雾与实心玻璃 |
| [Platform](platform.md) | WebGPU 2026 能力协商、构建/测试工具与浏览器/Cycles 验证宿主 |
