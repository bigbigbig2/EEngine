---
id: docs/readme
state: current
verifies:
  files:
    - tools/check-docs.mjs
    - docs/MASTER.md
    - docs/modules/README.md
    - docs/domains/README.md
    - docs/performance/README.md
    - docs/VALIDATION.md
---

# EEngine 工程知识入口

**现役行为以源码及直接消费者为准；设计不是上线证明，相对改进也不是通过。**

1. [MASTER](MASTER.md) 只维护当前大卡、活动 Task、授权边界和交接。
2. [Runbook](design/eengine-universal-runbook.md) 维护五张大卡的依赖、交付、验收条款与集中复核；[通用架构书](design/eengine-universal-rendering-2026-12-22.md) 是唯一目标设计与证据详解。
3. [模块索引](modules/README.md) 只按回归域查 owner 和靶场；[领域事实](domains/README.md)、[测量](performance/README.md)、[验证](VALIDATION.md) 不各排一份工作线。

> 新会话先读 MASTER、Runbook 公共协议、分层快检及当前大卡，按活动 Task 定点查条款、设计 § 和直接消费者。不从旧报告的“下一步”开工。

---

## 1. 按需求直达

| 如果你要…… | 打开 |
| :--- | :--- |
| 当前任务与交接 | [MASTER.md](MASTER.md) → [施工清单](design/eengine-universal-runbook.md) |
| 查架构、ABI、实测、旗舰默认体验（§13）和动态缺陷（§14） | [通用架构书](design/eengine-universal-rendering-2026-12-22.md) |
| 查看实时诚实的画质与 Roofline 差距总账 | [统一性能与画质度量账本](performance/README.md) |
| 追当前帧、资产、阴影、GI 或反射的源码入口 | [领域与 Owner 索引](domains/README.md) → 源码与直接消费者 |
| 确认产品边界、WebGPU 能力线与不变量 | [产品边界](PRODUCT.md) · [WebGPU 能力合同](WEBGPU.md) · [Native Shading 不变量](architecture/native-shading.md) |
| 查稳定格式 ABI、ADR 与上游移植出处 | [规范](specs/README.md) · [ADR](adr/README.md) · [来源账本](porting/README.md) |
| 选验证命令、理解诊断脚本与门禁退出码 | [验证入口](VALIDATION.md) · [诊断工具说明](../tools/diagnostics/README.md) |
| 查专题测评历史快照 | [2026-12-10 Cycles 观感对标基线](reports/2026-12-10-cycles-parity-baseline/README.md) |
| 回查已归档的旧方案与历史教训（不作现役依据） | [历史架构摘要](architecture/history-summary.md) · `docs/history/` |

---

## 2. 文档纪律（防止再次臃肿走偏）

| 信息类型 | 唯一维护处 | 硬约束 |
| :--- | :--- | :--- |
| 单一状态与授权 | `docs/MASTER.md` | ≤150 行，只允许一个 IN_PROGRESS |
| 设计与任务 | `docs/design/` | 唯一架构书 + Runbook；按任务和章节定点加载 |
| 回归域 | `docs/modules/` | M 编号不是阶段，不登记进度、交接和门槛副本 |
| 现役源码 Owner 与真实缺口 | `docs/domains/` | 只写当前 HEAD 已落地事实与实缺口，不写未来时计划 |
| 实测数值、Roofline 账与诚实差距看板 | `docs/performance/README.md` 及分账页 | 原始 JSON 放 `.local/`；严禁用历史单卡数字充当现役全栈通过 |
| 跨模块稳定协议 / 长期架构决策 / 上游许可 | `specs/`、`adr/`、`porting/` | 只记录已确认边界，不堆施工日志 |
| 专题测评快照 | `reports/<日期>-<主题>/` | 不可变快照，复测新建目录，不改旧数字 |
| 已淘汰设计、旧研究原件与历史工作线 | `docs/history/` | 必须声明 `state: history`；永久冻结，不维护内部链接，不作验收依据 |

- **严禁超长单行与巨型 Frontmatter**：正文正常换行，禁止单行塞入数千字符日志，禁止百行级 `verifies` 列表。
- **严禁未证先宣**：任何文档不得将“相对改进”“单卡测过”“有代码但 0 生产调用者”写成“已闭合 / 已上线”。
- **检查入口**：`npm run check:docs`（`tools/check-docs.mjs`）校验所有现役文档的 `state: current`、相对链接与 `verifies` 文件/符号存在性，改动文档后必跑并要求 0 错误通过。
