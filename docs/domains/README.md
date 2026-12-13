---
id: domains/readme
state: current
verifies:
  files:
    - engine/src/index.ts
---

# 领域与 Owner 索引

每页只记录**当前源码实现事实**：核心 Owner、源码入口、直接消费者、已知缺口与对应测试。历史过程不在此堆积。

| 领域 | 当前职责与范围 |
| :--- | :--- |
| [Frame Runtime](frame-runtime.md) | `RendererCore`、FrameGraph、FrameCoordinator、时域重建、后处理与资源寿命 |
| [Virtual Assets](virtual-assets.md) | AssetRelease、几何容器与 Cooked/Web 准备、`ScenePublication` 与 `GpuModelResidency` |
| [Visibility](visibility.md) | `ViewGeometryExecution`、HZB、VisibilityKey ABI5 与 VSM 阴影管线 |
| [Materials & Textures](materials-textures.md) | `GpuNativeMaterialScene`、AppearanceGraph、TextureResidency、VT 流送与图像编解码 |
| [Shading](shading.md) | `NativeSurface`、`OpaqueDeferredLightingPass`、LocalLights、`ContactAoPass`（退役 `XeGtao*` 待 H/M5 清理）、SSSR、透明/天气与 GI |
| [Platform](platform.md) | WebGPU 2026 能力协商、构建/测试工具与浏览器验证宿主 |
