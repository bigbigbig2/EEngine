---
id: domains/readme
state: current
verifies:
  files:
    - OEngine/src
---
# 实现与 Owner 边界

这些页面概述已实现的数据流与缺口，不再对应 domain routing YAML。以真实源码消费者为准；目标设计、完成标签和局部 fixture 不自动证明生产能力完整。

| 领域 | 当前代码职责 |
| --- | --- |
| [Virtual assets](virtual-assets.md) | Assets、loader、geometry、Product admission 与 residency |
| [Visibility](visibility.md) | Work generation、raster、visibility 与 sparse queues |
| [Shading](shading.md) | Material evaluation、lighting、temporal 与 post |
| [Frame runtime](frame-runtime.md) | Device、FrameGraph、Renderer 生命周期与 recovery |
| [Materials and textures](materials-textures.md) | Authored slots、texture residency 与 binding identity |
| [Platform](platform.md) | WebGPU capability 与独立验证工具 |
