---
id: docs/readme
state: current
verifies:
  files:
    - AGENTS.md
    - docs/PRODUCT.md
    - docs/ARCHITECTURE.md
    - docs/MASTER.md
    - docs/VALIDATION.md
    - tools/core-reset.mjs
---

# EEngine 文档入口 · 唯一现役核心架构

从当前实际源码重新组织物理产品与执行方式。源码及直接消费者是最高事实源；设计与治理准备通过不代表运行时、画质或性能通过。

| 现役人工文档 | 唯一职责 |
|---|---|
| [AGENTS](../AGENTS.md) | 工程纪律、授权及协作 |
| [产品合同](PRODUCT.md) | AAA、通用 WebGPU、有效工作与硬边界 |
| [全局架构](ARCHITECTURE.md) | 核心产品、共享资格、实际执行设计与阶段迁移 |
| [MASTER](MASTER.md) | 当前阶段、授权和唯一下一步 |
| [验证合同](VALIDATION.md) | 可执行的证据判据、真实产品净胜和发布 |

## 机器计划与证据

- [计划](core-reset/plan.json)、[未决问题](core-reset/issues.json)、[历史证据索引](core-reset/prior-evidence.json)；`npm run core:check` / `core:status` / `core:plan` 只核/列明确范围，不启动构建或 GPU。
- 当前唯一施工细则：[Transport × Execution/Temporal 联合生产迁移](core-reset/transport-replan-v2.md)。[v1.3 设计书](EEngine_Core_Architecture_Redesign_v1.3_zh-CN.md) 保留产品、物理和设计依据；施工次序/切换纪律以当前细则为准，不再并行执行旧 W/Slice/CMU 清单。 原上一轮 [MASTER](history/core-reset-2026-12-28/MASTER-before-joint.md) 与 [Transport v2 原文](history/core-reset-2026-12-28/transport-before-joint.md) 已按 `state: history` 归档，不参与施工。
- 实测原件在 `.local/validation`，借助现有生产诊断工具归档，机器索引注明源身份、范围、原始结果；旧数据不自动通过新产品。旧性能页仅查原件，不能授予当前阈值或准出。
- [历史冻结文档](history/core-reset-2026-12-25/README.md) 保留旧 Runbook、架构书、进度和验证合同，所有原 R 标号仅用于追溯；不再拆成施工任务。

## 按需技术参考（不另排工作线）

- [Native Shading 不变量](architecture/native-shading.md)、[WebGPU 能力合同](WEBGPU.md)；[稳定 ABI](specs/README.md)、[ADR](adr/README.md)、[上游来源](porting/README.md)。这些协议及许可继续有效，未获得授权不更改公共 ABI。
- [领域源码导航](domains/README.md)、[旧 M0–M7 回归域索引](modules/README.md)、[诊断工具](../tools/diagnostics/README.md)。源码/真实调用优先于这些旧索引的描述。
- [旧性能账本](performance/README.md)保留历史现状和他人工作；不是现役管理台账。其原红、参考原件和范围依承诺保留。

## 文档规则

不要在核心文档再复制过程日志、长单行 JSON、旧测试清单或第二套阶段状态。现役五份文档由 `core:check` 检查上限和状态；长期规范仅记录稳定合同，原件/否决/待修用机器记录。修改后 `npm run check:docs`，不自动启动 GPU 或全库验证。
