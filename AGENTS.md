# EEngine 协作规则

只使用本仓库 `.agents/skills/` 中的 skill，不使用子 agent。参考资料和工具可以按任务需要使用。

EEngine 追求 GPU-Driven、WebGPU Native、AAA 画质和可持续扩展。低内存设备按工作集和能力分档，4 GB 不构成复杂场景或全效果保证。全局不变量见 [Native Shading](docs/architecture/native-shading.md)，模块入口见 [文档导航](docs/README.md)，检查与证据口径见 [VALIDATION](docs/VALIDATION.md)。源码及其直接消费者决定当前实现事实。

## 开发节奏

1. 从当前源码、直接消费者、近目录 AGENTS.md 和目标模块入口开始。先完善功能，再集中优化完整组合。V5 等历史性能资格按各自阶段安排，新增功能接受满足画质和能力要求的有界成本。
2. 连续完成一个架构单元的 producer、产品、全部当阶段直接消费者和生命周期。阶段内可临时断链。替换时完整构建和验证新闭包，一次切换全部生产 ownership，立即删除旧依赖。稳定边界只有一套生产路径。
3. 开发中按需要做编译、shader 检查或极小 targeted/oracle。单元完成后一次复查架构、相关编译与关键正确性、容量、提交、abort/retry、fence 和 loss。实际模块接通后，再集中验证真实消费、画面和组合成本。正式整机画质、同条件性能与证据留给集成阶段。检查范围和失败处理见 [VALIDATION](docs/VALIDATION.md)。
4. 按用户授权推进至下一单元边界。大模块完成后暂停，用届时源码细设计下一模块。范围外的故障归类记录，已发现的实现错误、漏工作或失控容量在所属单元处理。

## 架构与成本

- Full-rate native 是正确路径，Material Graph 生成 native GPU code。命令随实际 Program/ExecutionBin 增长。默认 fused opaque，只有明确跨 pass 消费与成本依据才分配有限 deferred 产品。各 effect 拥有自己的历史与缓存。
- Renderer 只作 composition root，FrameGraph 管宏依赖、寿命和编码，Loader 不拥有长期 GPU 资源。创建前协商能力与容量，保留完整身份、写域及溢出语义。禁止本帧 GPU→CPU→GPU 控制和功能私有 frame submit。
- 退休链不恢复，包括旧 Surface C、General VM、六 signal 和统一 closure cache/history。切换不留 A/B bridge、旧 owner adapter 或兼容 fallback。验证保留存活的语义，随新 owner 迁移旧 ABI 表示断言。
- 关键机制先算 Cost Card。列出持有和读写字节、ALU/samples、随机访问、atomics/barriers、命令与峰值工作集。功能给出必要成本与上界，优化另算 0/50/100% 收益和 break-even。先定位性能瓶颈，再决定是否引入缓存、历史或执行模型变化。

## 来源与记录

- 复杂、高风险或性能敏感机制先核读成熟实现。许可、平台、语义和成本匹配时优先固定版本直接复用或忠实移植。否则记录具体缺口和本地做法。简单绑定、数据转换和工程胶水直接实现。
- 保留选定 profile 的必要阶段、分支、精度、数据依赖、历史和失效条件。语言、布局、绑定与调度可按 WebGPU 适配，质量或能力变化先获授权。已启动模块在设计/执行入口链接 [来源账本](docs/porting/README.md) 的 revision、license、源函数→本地 owner 及差异。来源核对、独立语义验证和真实生产 GPU 消费齐备后，才提高采用声明。
- 既有模块设计与执行记录各一份。设计定目标，执行存实施、原失败和证据。`domains` 写已实现事实，`specs`/`contracts` 写稳定 ABI 或跨 owner 合同。`docs/**` 声明 `state: current/history/generated`，current 声明 `verifies.files`。更新时核对直接链接，不设额外文档门禁。
- 提交使用中文。标题写对象与意图，正文写动机、范围、实际验证及未运行原因，一个提交一个连贯意图。
