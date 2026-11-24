---
id: adr/0020-clean-cut-renderer
state: current
verifies:
  files:
    - docs/architecture/native-shading.md
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/framegraph/GPUCommandContext.ts
---
# ADR-0020 单生产路径与切换原则

## Context

旧迁移路线要求同时保住即将退休的 owner。适配层因此重复持有资源、消费关系和提交语义。[Native Shading](../architecture/native-shading.md) 是现行架构依据。

## Decision

- Renderer 作为 composition root 连接各生产 owner。FrameGraph 管产品依赖、寿命和编码，普通帧只有一条提交路径。
- 替换按完整闭包实施，先接通并验证新 producer 和直接 consumers，再一次切换生产 owner、绑定和生命周期。同单元退休旧实现，稳定边界只留一套生产路径。
- 工作量由当前帧 GPU 数据驱动。Product 围绕直接消费声明身份、有效域、容量和失效语义，各效果管理自己的物理资源和历史。

## Consequences

旧结构的取舍及替代关系仍可从 [ADR-0003](../history/adr/0003-unified-render-pipeline.md)、[ADR-0013](../history/adr/0013-sparse-shading-bin-pipeline.md)、[ADR-0015](../history/adr/0015-visibility-native-pbr-receiver.md) 和 [ADR-0019](../history/adr/0019-eengine-next-renderer.md) 回看。原 ADR 的 Surface 频率、统一虚拟资源和阶段顺序保存在 `afde158a6ade1a89eea6ba47189e974f1859eb4d:docs/adr/0020-clean-cut-renderer.md`。当前模块入口由 [文档导航](../README.md) 维护。

## Verification

核对直接生产消费者、命令提交、abort/retry 与旧资源的最后读 fence。检查时机和可报告的结论见 [验证入口](../VALIDATION.md)。
