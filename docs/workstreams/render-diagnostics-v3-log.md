---
id: render-diagnostics-v3-log
state: current
verifies:
  files:
    - docs/workstreams/render-diagnostics-v3.md
---

# 渲染诊断系统 v3 施工日志

规则：每完成一个模块追加一条，不超过 10 行。实测数字放在产物目录和性能页，这里只放链接。

## 2026-12-09 · 设计批准

- 用户审阅批准[设计](../design/eengine-render-diagnostics-v3-2026-12.md)，要求直接在当前分支施工，随后开工 D1。

## 2026-12-09 · D1 内核与第一组检测器闭合

- 改动：`tools/diagnostics/`，包括 Node 运行器、浏览器会话 / 适配器、T0 点太阳可见度真值（场景三角形 BVH）、numeric / shadow-edge / leak 检测器、判定和报告；`validation/labs/proving-ground/` 下 2 个用例；`examples/modules/proving-ground/sun-shadow/` 靶场页；gi-lab 诊断钩子。
- 修复：ECP `sun_shadow` AOV 之前被除以 pre-exposure，此前消费这个通道的阴影分析一律不可信；新增可见度语义守卫。
- 取舍：Node 代替 Python（无环境依赖）；运动帧实时节奏抓取，再冻结补帧复测，分出 transient / persistent；用例文件命名为 `pg.case.json`，不碰冻结的 Validation Case 协议。
- 否决：拿旧截图当基线（设计 §1.4）；全图均值指标。
- 结论：太阳直接光阴影的缺陷是运动中更新滞后，以及细遮挡物 / 掠射远景的精度不足；S1 经用户确认，S3 不在直接光，移交 D4。
- 已跑：`node --test tools/tests/diagnostics-detectors.test.mjs`（6/6）；两个用例完整运行加 smoke（111 s）；`npm --prefix validation run validate:registry`；`npm run check:docs`（新增文档无问题）；examples `tsc --noEmit`，新页零错误，7 个既有错误未变。
- 未跑：全库测试（AGENTS.md 规则 6）；阈值仍为 draft，未冻结。
