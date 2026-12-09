---
id: workstreams/gi-lab-full-test-log
state: current
verifies:
  files:
    - docs/workstreams/gi-lab-full-test.md
---

# gi-lab 全量测试与修复日志

[工作线](gi-lab-full-test.md)

## 2026-12-09 · 工作线立项与文档重构

- 起因：用户截图显示 gi-lab specular 区地面反射成块马赛克、金属球斑驳噪点，与旧验收总账「零马赛克」矛盾；用户判断问题不止 SSSR。
- 用户决定：
  - 不建单独效果靶场（靶场库设计与工作线未提交，直接删除）；
  - 把 gi-lab 一个示例测透，其他示例以后复用同一用例模板；
  - 「极致性能（逼近硬件极限）+ AAA 顶级画质」写入 `AGENTS.md` 作为全局强约束，`PRODUCT.md` 同步。
- 文档重构：
  - 归档到 `docs/history/`（`state: history`）：V2 极致性能、渲染架构大重构、局部光 VSM 与后处理、植被、动态天空天气、森林密集场景重构、View Geometry 容量、PSO 冷编译、GI、渲染诊断 v3 的工作线与日志；对应的 6 份设计；`docs/audits/` 两份总账。
  - 结论提炼：V2 终版实测与否决方案写入 `performance/main-chain.md`；各已结项工作线的结论与遗留项写入 `architecture/history-summary.md`。
  - 保留现役：GI 表面缓存、诊断 v3、SSSR v4、XeGTAO v3 等设计；`geometry-streaming-convergence`、`geometry-lod-coverage` 两条未闭合工作线。
- 诊断 v3 设计中的 L0–L7 专用靶场矩阵与 `tools/audit/` 退役规划撤销，工具本身继续使用。
- 否决：继续建分层效果靶场。理由：用户判断逐个靶场建设效率太低；gi-lab 已覆盖五个验证区与 S1–S5，缺陷互相耦合的问题改用逐模块 Capture-only 反事实拆分。
- 已跑：`node tools/check-docs.mjs`。未跑：GPU 与任何测试（本次只改文档和源码注释中的文档路径）。
