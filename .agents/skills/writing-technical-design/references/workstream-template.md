# 工作线模板

范例：[docs/workstreams/gi.md](../../../../docs/workstreams/gi.md) 与 [gi-log.md](../../../../docs/workstreams/gi-log.md)。格式以 docs/README「文档规则」的工作线一行为准。

## 主页 `docs/workstreams/<module>.md`

```markdown
---
id: <module>
state: current
verifies:
  files:
    - docs/design/eengine-<module>-<yyyy-mm>.md
    - <主要 owner 源码>
    - <本工作线依赖的 GPU oracle>
---

# <模块>工作线（<阶段范围>）

## 状态（yyyy-mm-dd）
- 进度：每个阶段 ✅ / 已提交未验证 / 未开始，带提交哈希。必须与 git log 一致。
- 没跑的检查：逐项列出（test:node、具体 oracle、闭合）。
- 下一步：一条。
- 已知代价：本阶段刻意接受的倒退。
（不超过一屏）

## 目标与验收
一句指向设计的「期望行为」；表：步骤 | 验收。

## 当前设计
只放设计链接。

## 步骤
表：步骤 | 内容 | 状态（提交哈希 / 未跑什么）。末尾一句：每步完成跑哪些检查、改状态、追加日志。

## 决策记录
一行一条：`- yyyy-mm-dd（步骤）：决定；一句理由。` 设计正文随之直接修改。

## 待验证问题
一行一个，写清要什么证据才能关闭。
```

## 日志 `docs/workstreams/<module>-log.md`

```markdown
## yyyy-mm-dd <步骤>：<一句话>
- 提交 / 实现要点
- 测试（新增或改动了哪些）
- 检查（跑了什么、结果）
- 数字：只写"见性能基线 x.y"
- 没跑 / 没做
```

只追加，每条 ≤ 10 行。旧日志迁移时不改写，整页进 `docs/history/workstreams/`，新日志第一条链接过去。

## 收尾

工作线完成：结论并入 `docs/domains/` 与性能基线，设计留在 `docs/design/`（已上线模块的设计），工作线两页移到 `docs/history/workstreams/`。
