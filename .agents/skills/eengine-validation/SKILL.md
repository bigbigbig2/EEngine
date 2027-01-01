---
name: eengine-validation
description: Use when selecting or interpreting EEngine checks, independent references, GPU measurements or artifact freshness.
---
# EEngine 按需验证

以根 AGENTS.md、产品目标和真实生产源码为依据。先判断当前要回答的工程问题，再选最小实际检查。未完成的架构不借旧链进行自然整帧验收。具名测试、独立参考、GPU 普通计时和诊断数据按真实用途区分；不自动运行全仓或 GPU。GPU 全机独占锁，保留原始失败和真实结果，命令见根 README。
