---
name: writing-technical-design
description: Review, select, or write EEngine architecture for renderer effects, GPU data and residency, asset cooking, or major owner replacements. Start from product goals, compare whole-system tradeoffs, and turn the selected route into a verifiable design and workstream. Not for isolated bugs, tuning, or routine implementation.
---

# EEngine 技术设计

**先判断什么值得做，再把选中的方案写到能开工。** 源码及直接消费者决定现役事实，不决定目标架构。以根 `AGENTS.md`、[产品边界](../../../docs/PRODUCT.md)、[Native Shading 不变量](../../../docs/architecture/native-shading.md)、[WebGPU 能力合同](../../../docs/WEBGPU.md) 和 [文档规则](../../../docs/README.md#4-文档规则) 为准。

## 按请求选择模式

| 模式 | 交付 | 不默认做 |
| --- | --- | --- |
| **只读评审** | 按影响给发现、证据、建议；区分已证实问题、待验证风险和设计取舍 | 写文件、跑测试、重做选型或否决用户已定的产品合同 |
| **架构选型** | 给产品合同、真正不同的候选、比较成本、否决条件和推荐；无胜者就保留未选定状态 | 给未选方案发生产施工卡，生成永久选型报告或实现原型 |
| **模块设计** | 把已选路线写到下一模块可开工，更新唯一设计和现有工作线 | 实现代码、预写远期 ABI、复制仓库执行规则 |

只读或讨论留在对话中。只在请求落文档时更新 `docs/design/` 的唯一设计、`docs/workstreams/` 的工作线和按规则追加的日志；已选路线明确且边界不变时，不重新组织选型。普通 bug、调参或局部重构不用本 skill。

## 决策流程

1. **定产品合同。** 从目标设备/能力、内部与输出分辨率、代表场景、内容规模、变化频率和画质要求出发。分开硬约束、目标值和未知；写明用户能看到的失败、恢复上限，以及要比较的整帧 P95、效果增量、冷启动和同时驻留峰值。沿用已授权门槛，不猜硬件达标，不把历史数据当新合同。
2. **沿路径核对现役。** 读相关 `AGENTS.md`、domain 和工作线状态；从入口沿真实选择分支、shader 生成与 ABI、写域和发布，一直追到每个受影响的直接消费者及最后使用 fence。覆盖关键相机/场景变化和失败路径。用符号或 `文件:行` 给依据；不要求无关长文件全文、不做阅读清册。区分源码事实、历史实测、推算和假设。
3. **比较结构，不只比较参数。** 重大选型至少比较现役基线与一种改变表示、更新频率或 ownership 的可行路线；适用时考虑转移到 cook、减少或取消工作。先问工作属于资产、World、View、像素还是实际需求，能否共享或跳过。找许可兼容的成熟实现，优先复用经核对的必要阶段。先算生产闭环总账，再查风险机制；写出什么证据会推翻推荐。没有足够证据时只设计可证伪的最小实验，是否执行遵守用户授权与仓库验证规则。
4. **全局写清，下一模块写透。** 全局只定产品语义、owner、主要数据流和依赖。开工模块交付 `producer → product → 全部直接 consumers`，写明写域、无效值、单位/坐标、版本、能力与准入、异常恢复、生产切换和验证判例。后续模块只写依赖、进入条件及待决问题，不锁未来类、布局与 ABI。新闭包验证后一次切换、删旧生产依赖、迁移有效断言；不留生产 A/B 桥。候选对照只在验证侧。
5. **按证据交接。** 设计解释为什么、怎么实现、要证明什么；工作线拥有验收阈值、范围、状态与停问条件；日志追加实际决策和验证结果；实测数值只记性能页。编辑后的验证按 [eengine-validation](../eengine-validation/SKILL.md) 和用户范围执行。汇报推荐、否决理由、仍会改变结论的缺证和下一步；不交填表率，不把编译通过当生产证明。

## 按需打开

- [设计模板](references/design-template.md)：选型提案与开工设计；[工作线模板](references/workstream-template.md)：执行交接和记录。
- [Cost Card](references/cost-card.md)：总账、热点成本和优化盈亏；[GPU 绑定预算](references/gpu-binding-budget.md)：真实设备与 pipeline 布局。
- [生命周期清单](references/lifecycle-checklist.md)：产品发布、失败、代际与退役；[来源研究](references/source-research.md)：成熟实现、许可、移植和采用证据。
- [示例](references/examples.md)：已闭合 SSSR；未选定的 GI 选型。

## 文档边界

沿用仓库 `id`、`state`、`verifies` 规则，只指真实存在的证据。设计不写日期化进度或实测流水；生产事实留在 domain，精确 ABI 以源码为准，来源同步账本。确实被取代的文档按仓库规则归档并修复入口，评审和候选阶段不提前归档。默认不建额外设计权威、执行目录、组件 skill 或 ADR。

改编自上游 writing-technical-design（MIT，见 `LICENSE`）；[上游原文](references/upstream/upstream-SKILL.md)仅作研究参考，不采用其文档治理体系。
