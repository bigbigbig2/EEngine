---
id: porting/readme
state: current
verifies:
  files:
    - engine/src
    - tools
---
# EEngine 移植与来源

按改动查一条来源记录。模块设计链接所选 profile，执行记录链接验证，实际来源映射集中在账本。

| 领域 | 账本 |
| --- | --- |
| Renderer 与各效果 | [Renderer](renderer.md) |
| Cooker、Meshlet、层次和资产 | [Geometry](geometry.md) |
| GPU work、VisibilityKey 与材质分类 | [Visibility](visibility.md) |
| WebGPU、资源、readback 与 FrameGraph | [Platform](platform.md) |
| 早期 shading 来源 | [Shading 历史](shading.md) |

记录固定 revision、许可证、源文件/函数、所选 profile、本地 owner 与直接消费者、保留语义、适配差异、未覆盖项和对应证据。归类为直接依赖、可追溯移植、独立参考实现或未采用。通知文件随对应依赖、代码或本地资产保留。

## 算法移植

开工、优先复用与采用证据遵循 [根协作规则](../../AGENTS.md)。先看完整实现，按许可、平台、语义和成本选择来源。用必要阶段、接受/拒绝条件、历史失效、边界、缺页和溢出逐项核对选定 profile。WebGPU 的语言、布局、绑定和调度适配写明依据，行为变化按用户授权处理。简单工程胶水按本地集成记录。

## Nyx 算法忠实移植（ADR-0016）

Web Cooker、Offline Cooker、GPU consumer 分别映射源函数和 shader entry point。核对 topology、bounds/error、refinement、合法 cut、Page 独立性、缺页与需求/驻留、Visibility identity。布局、ID 或编码可因平台适配不同，以结构和语义的 differential/negative 对照、真实下游和生命周期验证判定。核心语义受平台限制时，记录缺口并确认调整后的 profile。

局部算法与正式生产验证的时机见 [验证入口](../VALIDATION.md)。
