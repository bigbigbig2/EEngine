---
name: writing-technical-design
description: Use when designing, re-designing, or merging the design of an EEngine module (renderer effect, GPU world/cache, asset cook path, FrameGraph stage, residency system, or any multi-step architecture unit), or when creating/repairing its workstream. Produces one design in docs/design/ plus one workstream page and append-only log in docs/workstreams/, traced from producer to every direct GPU consumer, with lifecycle, Cost Cards, rejected alternatives and pinned source provenance.
---

# EEngine module design

一个大模块 = **一份设计 + 一份工作线 + 一份只追加日志**。设计回答"为什么是这个结构、它花多少"，工作线回答"做到哪了、证据是什么"。两者不重复。源码及其直接消费者是唯一最高事实源；文档与源码冲突时改文档。

仓库规则优先于本 skill：[docs/README](../../../docs/README.md) 的「文档规则」、根 `AGENTS.md`、[native-shading 不变量](../../../docs/architecture/native-shading.md)、[VALIDATION](../../../docs/VALIDATION.md)。发现冲突时按仓库规则做，并在汇报里指出。

## 什么时候用

- 新的大模块（参照 GI P0–P4、植被、VSM、XeGTAO、SSSR 这种量级），或替换一个现役 owner。
- 现有模块的设计散成多份、和源码对不上，需要合并重写。
- 普通重构、单个 bug、参数调整**不用**：直接改代码，必要时在现有工作线记一行决策。

## 产物与位置

| 文件 | 内容 | 不放 |
| --- | --- | --- |
| `docs/design/eengine-<module>-<yyyy-mm>.md` | 问题、边界、数据路径、生命周期、方案比较、Cost Card、来源、删除边界、最小验证证据 | 进度、状态、日期化的实施段落、实测数字表、精确字节布局 |
| `docs/workstreams/<module>.md` | 状态（顶部，≤ 一屏）、目标与验收、当前设计（只放链接）、步骤、决策记录（一行一条）、待验证问题 | 设计正文 |
| `docs/workstreams/<module>-log.md` | 每步一条，≤ 10 行：提交、实现要点、测试、检查、没跑什么 | 改写旧条目 |
| `docs/performance/README.md` | 实测数字（日期、设备、提交、工具、口径） | — |
| `docs/porting/renderer.md` | 每个来源一行：revision、license、本地 owner→产品→消费者、采用状态 | 逐阶段映射（放设计「来源」一节） |
| 源码头文件 / ABI 模块 | 精确 stride、偏移、位含义 | — |

frontmatter 用仓库格式：`id`、`state: current | history`、`verifies.files`（设计列出它描述的全部源码与直接消费者）。不用上游的 `title/status/prd`。不默认创建 `docs/adr/`、`docs/specs/` 或新 skill，除非决策跨模块且长期有效。

## 流程

1. **读**：近目录 `AGENTS.md` → 对应 `docs/domains/` → 现有设计与工作线（只看结论）→ 源码与**每个直接消费者**（`RendererCore`、`FrameProgramLowering`、读产品的 pass）。`docs/history/` 只作背景，不作依据。
2. **推演执行路径**：每帧顺序、相机运动、异步事务（后台 pump / Worker / 上传）、提交成败、设备丢失。写下来再写设计。
3. **研究来源**：复杂或性能敏感的机制先找许可兼容的完整实现，读源码再读论文，见 [source-research.md](references/source-research.md)。
4. **按模板写设计**：[design-template.md](references/design-template.md)。生命周期逐项过 [lifecycle-checklist.md](references/lifecycle-checklist.md)，每个重要机制一张 [Cost Card](references/cost-card.md)。
5. **建或修工作线**：[workstream-template.md](references/workstream-template.md)。状态必须与 `git log` 一致：写清哪些提交已落地、哪些检查没跑。
6. **清理**：被取代的设计 / 工作线 `git mv` 到 `docs/history/{design,workstreams}/`，frontmatter 改 `state: history` 并删掉 `verifies`；全仓库（排除 `docs/history/`）搜旧文件名、旧路径、`§x.y` 引用并改指新文档的标题锚点；修正来源账本里过期的行。
7. **核实**：设计里每条事实能在源码找到出处；不一致处以源码为准并列进汇报。跑 `npm run check:quick`。

## 设计必须满足（自查清单）

- [ ] 问题、负载（具体场景与规模）、期望行为、非目标分开写。
- [ ] 「当前事实」与「目标架构」分开；替换已完成时目标 = 当前 + 下一模块边界的接口。
- [ ] Owner 边界表：每个 owner 拥有什么、**不拥有什么**。
- [ ] 数据路径从生产者（离线 cook / Web wasm / CPU 规划）到**每个**直接 GPU 消费者，标出在后台还是在帧命令里、哪个 FrameGraph 节点。
- [ ] 生命周期表全部 9 项都有答案（见 checklist），没有的写"无"并说明为什么。
- [ ] 方案比较：选定、放弃（含实施中试过又放弃的）各写理由；理由引用数据或源码约束。
- [ ] 每个重要机制一张 Cost Card；数字来自源码推算（写出算式）或性能基线（写节号），其余标"待测"。
- [ ] 来源钉 revision + license，逐阶段映射到本地，标 直接依赖 / 忠实移植 / 参考架构 / 本地集成；证据不齐不写"已采用"。
- [ ] 删除边界：切换时一次删掉什么；不留 A/B bridge、adapter、fallback VM。
- [ ] 最小验证证据：模块检查、具体 GPU oracle、闭合口径。
- [ ] WebGPU 约束：原子、存储格式、可过滤性、绑定数、可选特性都按核心规范核对（见 `.agents/skills/webgpu`）。
- [ ] 只写到下一个模块边界；不写进度；ABI 指向源码；跨文档链接到文档或标题，不写章节号。

## 硬规则

- 一个模块同一时间只有一份 current 设计。合并时旧文档整体进 history，不在新文档里留"勘误""实施（日期）"段。
- 设计变了直接改正文对应一节，再在工作线决策记录加一行。设计没有修订历史段。
- 不编数字。没跑的检查在工作线状态和汇报里明说"没跑"。
- 只为需要的东西写文档：不预先设计未来模块的类和缓冲布局。
- 替换：先建好并验证新闭包，一次切换全部生产 ownership，立即删除旧依赖。

## 出处

改编自上游 writing-technical-design（MIT，见 `LICENSE`）。上游原文保留在 [upstream-SKILL.md](references/upstream-SKILL.md) 与 [DEEP-RESEARCH.md](references/DEEP-RESEARCH.md)，只作来源评估方法的背景；其 `specs/design-*`、`skills/tech-*`、`.claude/rules/` 产物在 EEngine 不适用。
