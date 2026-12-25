---
id: modules/m7-full-stack-portability
state: history
verifies:
  files:
    - docs/MASTER.md
    - docs/performance/README.md
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - validation/labs/architecture-reconstruction/run.mjs
---

# M7 · 全栈能力覆盖与发布

**历史回归域索引，不是现役任务或通关记录。** Core Reset 的现役状态见 [MASTER](../MASTER.md)，真实产品和验收见 [机器计划](../core-reset/plan.json)、[VALIDATION](../VALIDATION.md)。历史 R/M 仅用于定位原始场景和证据。

- 关联：R8；[架构书](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §4–7。
- 直接合同：联合已实现的生产消费者，按能力元组、场景和事件取证；不能从孤立模块通过推出整机通过。
- 对照入口：pg-lighting-parity / pg-range-m1-m4-showcase / 真实场景。先按当前卡选一个切片，不默认全跑。
- 覆盖：见下方联合矩阵。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在`docs/history/pre-universal-2026-12-22/modules/` 的冻结原件，不得据此恢复旧流程。

## 联合矩阵

- 能力：实际 device 限制与启用特性、subgroup 可用/未知及尾组、无 f16 或特定纹理编码、低绑定数、不同附件和时间戳能力、DPR/内存压力、恢复。模拟与实际设备分别标注，不能由品牌推断覆盖。
- 工作负载：Classroom、Barcelona、Lone Monk 的源场景/规范化/实时配对与短轨迹（[架构书 §13](../history/core-reset-2026-12-25/universal-rendering-before-reset.md)），全材质六机位、独立全栈组合、默认中庭、Sponza、Bistro 日夜与雨天、密林风场与 200 m LOD、暴风雪与雾中玻璃、盲留机位。缺少完整融合用例必须创建或标缺，不把展示页当裁判。
- 时间：静止、慢移、甩镜、动体/动灯、暴露、WPO、光源突变、流送与页切换、冷启动与持续漫游。保留完整帧集、连续热点和最坏 ROI。强制核对闪、糊、抖、拖影、帧节奏及归因掩码覆盖；未触发不能报通过。
- 五维逐格出具身份、结果、缺证与否决项。禁止取跨设备和跨场景平均掩盖失败；缺必要组合不签发总通过。机器专属数据仅是样本。
