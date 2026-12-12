---
id: docs/readme
state: current
researchSources:
  carbon.md: { state: current }
  gpt6a.md: { state: current }
  gpt6av2.md: { state: current }
verifies:
  files:
    - tools/check-docs.mjs
    - docs/design/eengine-endgame-architecture-v2.md
    - docs/design/eengine-endgame-refactoring-plan-v2.md
    - docs/workstreams/gi-lab-full-test.md
---

# EEngine 工程知识入口

从问题找 owner，不从历史版本号找实现。**现役行为以源码及直接消费者为准；设计不是上线证明，验证结果也不是产品承诺。**

**本轮全引擎重构从[终局架构 V2](design/eengine-endgame-architecture-v2.md)开始。** 架构定义 C1–C7，配套[重构计划 V2](design/eengine-endgame-refactoring-plan-v2.md)维护 A–J 的状态、依赖和退出条件。首项是[计划 §2 · A 可信对照与证据身份](design/eengine-endgame-refactoring-plan-v2.md#2-a-可信对照与证据身份)。验收口径查[验证入口](VALIDATION.md)和[统一账本](performance/README.md)。

## 1. 从哪里开始

| 如果你要…… | 打开 |
| --- | --- |
| 确认产品负载、能力档和长期约束 | [产品边界](PRODUCT.md) · [WebGPU 能力合同](WEBGPU.md) · [Native Shading 不变量](architecture/native-shading.md) |
| 追当前帧、资产或效果的执行路径 | [领域与 Owner 索引](domains/README.md) → 相关源码与直接消费者 |
| 继续全引擎重构或准备交接 | [重构计划 V2 的当前状态与执行顺序](design/eengine-endgame-refactoring-plan-v2.md#1-当前状态与执行顺序) |
| 找稳定 ABI、协议或上游出处 | [规范](specs/README.md) · [ADR](adr/README.md) · [来源账本](porting/README.md) |
| 选检查、定位失败、复现结果 | [验证入口](VALIDATION.md) · [统一性能与画质度量账本](performance/README.md) |
| 看专题测评结论（日期快照） | `reports/`，最新：[引擎 vs Cycles 观感对标基线（2026-12-10）](reports/2026-12-10-cycles-parity-baseline/README.md) |
| 看面向全局目标的研究提案（问题诊断 + 方向，非计划） | [研究提案](research/README.md) |

## 2. 工作线

全局目标：**极致性能（逼近硬件物理极限 Hardware Roofline）+ 媲美顶级现代化光线追踪 AAA 游戏引擎画质**（废除 `1080p 60 FPS` 等固定帧预算封顶口径），定义与核算规约见 [AGENTS.md](../AGENTS.md)「全局目标」与 [统一性能与画质度量账本](performance/README.md)。

| 工作线 | 状态 |
| --- | --- |
| [终局架构 V2](design/eengine-endgame-architecture-v2.md) · [重构计划 V2](design/eengine-endgame-refactoring-plan-v2.md) | **全引擎主线**。七个跨系统合同与 A–J 执行计划。原 M 编号的依赖映射见计划 §1.1。 |
| [gi-lab 场景记录](workstreams/gi-lab-full-test.md) · [日志](workstreams/gi-lab-full-test-log.md) · [原光照路线](design/eengine-lighting-shading-architecture-2026-12.md) · [诊断 v3](design/eengine-render-diagnostics-v3-2026-12.md) | 复现原有缺陷、回查旧测量与用例。 |
| [虚拟几何流送](workstreams/geometry-streaming-convergence.md) · [设计](design/eengine-geometry-streaming-convergence-2026-11.md) | 未闭合，暂停 |
| [簇 LOD 远景覆盖保持](workstreams/geometry-lod-coverage.md) | 未闭合，暂停 |

早期「V2 极致性能」、渲染架构大重构、GI、植被、天空天气、局部光与后处理、森林密集场景、View Geometry 容量、PSO 冷编译、渲染诊断 v3 的原记录及两份体检 / 验收总账在 `docs/history/`。结论摘要见[历史架构摘要](architecture/history-summary.md)，实测与待清偿架构欠账见[统一性能与画质度量账本](performance/README.md)。

## 3. 历史与参考

[历史架构摘要](architecture/history-summary.md)是退休路线入口；旧设计和验证记录按需从 `docs/history/` 或 Git 查，不作为开工清单。效果设计从对应 [domain](domains/README.md) 进入。

遇到分歧时回查[诊断专题](research/2026-12-12-diagnostics-truth-and-roofline.md)、[时域专题](research/2026-12-12-temporal-upscaling.md)、[天气专题](research/2026-12-12-weather-and-environment.md)、[终局总审](research/2026-12-12-endgame-architecture-review.md)、[Carbon](research/carbon.md)、[GPT6A](research/gpt6a.md)及[交叉审查原文](research/gpt6av2.md)。先对齐各自代码基线，再从当前 producer 追到消费者。采用与否及依据见 V2 设计和现役工作线。

## 4. 文档规则

| 信息 | 唯一维护处 |
| --- | --- |
| 产品目标、能力、不变量和稳定跨模块契约 | `PRODUCT.md`、`WEBGPU.md`、`architecture/` 与 `specs/`；跨模块决策留 `adr/`，来源留 `porting/` |
| 现役 owner、生产/消费路径与已知缺口 | `domains/`；精确布局、默认值和可执行行为仍以源码为准 |
| 目标结构、取舍和下一模块实现边界 | `design/`，**只用于跨模块的架构级改动**；不写日期化进度，不复制现役全链，不把未来方案当事实 |
| 本轮改什么、验收什么、推进到哪 | 全引擎重构由[计划 V2](design/eengine-endgame-refactoring-plan-v2.md)统一维护当前状态、模块卡与证据链接。专项在对应 `workstreams/` 主页和日志记录，日志只追加 |
| 如何验证与怎样解读证据 | `VALIDATION.md`；测试入口与断言以 runner、manifest 和测试代码为准 |
| 实测结果 | `performance/` 对应主题页；原始数据放 `.local/`，链接到测量证据，不把报告复制到设计或日志 |
| 专题测评报告（用户要求留存） | `reports/<日期>-<主题>/`：报告正文 + 入库的关键图与指标 JSON；日期快照，复测写新报告，不改旧数字 |
| 研究提案（用户要求留存） | `research/<日期>-<主题>.md`：问题诊断、方向与取舍、待决策与开放问题；日期快照，不是现役事实、设计或计划，进入实施前须重新详细分析并转为 `design/` 或模块卡 |

- 普通修复只更新被改变的事实；不为单次讨论新建文档。模块完成更新状态与日志，设计变化改原节。工作线结束后把有用结论提炼进 `domains/`、`performance/` 或[历史架构摘要](architecture/history-summary.md)，原记录移入 `history/` 并改为 `state: history`；不为统一格式批量改历史。
- `docs/history/` 冻结：不再维护其中的链接与数字，也不作为验收证据。
- `docs/` 声明 `state: current | history`。`verifies.files` / `verifies.symbols` 只引用真实存在的关键证据，允许省略；新文档优先用映射形式，旧的平铺文件列表仍可读。
- 为保留外部研究原件，本页 `researchSources` 按 `docs/research/` 直属文件名登记原件的 `state`。仅缺少内嵌头的已登记原件读取此元数据。检查器仍检查引用，原文中的 Windows 工作树链接按 `docs/`、`engine/src/` 等仓库相对路径查对应文件，原快照行号仅供定位。新撰写的提案照常使用内嵌头。
- `npm run check:docs` 只验证状态、相对路径和证据引用。不猜正文的版本或语义，不校验标题锚点，也不把符号文本命中当成定义。精确版本由源码、产物收据和对应合同验证；引用不要写易漂移的章节号。
