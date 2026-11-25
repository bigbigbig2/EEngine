---
id: workstreams/vegetation-log
state: current
verifies:
  files:
    - docs/workstreams/vegetation.md
---

# 多尺度植被执行日志

只追加已完成模块的决策、变更和验证证据；当前计划在[执行工作线](vegetation.md)，实测在[性能页](../performance/vegetation.md)。

## 2026-11-25：架构重新选型

- 从 `fc80ce20` 的生产路径重新审查，独立写设计和执行页，旧装配路线封存。
- 选定按空间准入与视觉尺度选择，首测共享整株几何与保覆盖树冠；不继续旧部件展开或两遍代理深度方案。
- 原生几何/V7 与共享卡片切割继续保留；旧专属 ABI、Cook 和绑定按新闭包的切换线删除。
- 现有样本是历史证据；本次只做文档与源码追踪，未构建、未重烘、未跑 Node/GPU 或生产验收。
