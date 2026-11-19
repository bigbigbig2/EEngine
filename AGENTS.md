# EEngine 协作规则

只使用本仓库 `.agents/skills/` 中的 skill。参考资料、工具和子 agent 可以按任务需要使用。

EEngine 追求 GPU-Driven、WebGPU Native、AAA 画质和可持续扩展。低内存设备按工作集和能力分档，4 GB 不构成复杂场景或全效果保证。**源码及其直接消费者是唯一最高事实源。**

- 知识入口：[文档导航](docs/README.md) · [Native Shading 不变量](docs/architecture/native-shading.md) · [当前审查与收敛规划](docs/design/eengine-architecture-review-and-convergence-plan-2026-11.md) · [四层验证入口](docs/VALIDATION.md)

## 开发节奏

1. 从当前源码、直接消费者、近目录 `AGENTS.md` 与对应 [domain 文档](docs/domains/README.md) 开始，不默认通读历史归档。
2. 连续完成一个架构单元的 producer、产品、全部当阶段直接消费者与生命周期。替换时完整构建并验证新闭包，一次切换全部生产 ownership，立即删除旧依赖；稳定边界只保留一套生产路径。
3. 按 [VALIDATION](docs/VALIDATION.md) 四层分级（L1 Quick → L2 Module → L3 Integration → L4 Qualification）选择最小充分检查；大模块完成后暂停，依据届时源码细设计下一模块。

## 架构与成本

- Full-rate native 是主路径，Material Graph 生成 native GPU code；命令随实际 Program/ExecutionBin 增长。默认 fused opaque，只有明确跨 pass 消费与成本依据时才分配有限 deferred 产品。各 effect 自管历史与缓存。
- `Renderer` 只作 composition root，FrameGraph 管宏依赖、寿命和编码，Loader 不拥有长期 GPU 资源。创建前协商能力与容量，保留完整身份、写域及溢出语义；禁止本帧 GPU→CPU→GPU 控制与功能私有 frame submit。
- 退休链不恢复（见 [历史架构摘要](docs/architecture/history-summary.md)），切换不留 A/B bridge、旧 owner adapter 或兼容 fallback；随新 owner 迁移存活语义断言。
- 关键机制先算 Cost Card（持有/读写字节、ALU/samples、随机访问、atomics/barriers、命令与峰值工作集）；先定位真实瓶颈再决定是否引入缓存、历史或执行模型变化。

## 来源、文档与提交

- 复杂、高风险或性能敏感机制先核读成熟实现；许可、平台、语义与成本匹配时优先固定版本直接复用或忠实移植，否则记录缺口与本地做法。现役第三方来源、revision、license 与核心适配集中在 [来源账本](docs/porting/README.md)。
- 保持文档精简准确：不长期堆积已失效的过程长文；`docs/**` 声明 `state: current/history`，`current` 声明 `verifies.files`，修改文档时同步核对直接链接。
- 提交使用中文：标题写对象与意图，正文写动机、范围、实际验证及未运行原因，一个提交一个连贯意图。
