# EEngine 协作规则

只使用本仓库 `.agents/skills/` 中的 skill。参考资料、工具和子 agent 可以按任务需要使用。

EEngine 追求 GPU-Driven、WebGPU Native、AAA 画质和可持续扩展。低内存设备按工作集和能力分档，4 GB 不构成复杂场景或全效果保证。**源码及其直接消费者是唯一最高事实源。**

入口：[文档导航](docs/README.md) · [Native Shading 不变量](docs/architecture/native-shading.md) · [验证体系](docs/VALIDATION.md) · 活跃工作线在 `docs/workstreams/`，先读该页顶部的「状态」。退休方案的文档在 `docs/history/`，`rg` 默认不搜（`.rgignore`）。

## 开发节奏

1. **先读代码推理。** 从当前源码、直接消费者、近目录 `AGENTS.md` 和对应 [domain 文档](docs/domains/README.md) 开始，把执行路径推演清楚（每帧流程、相机运动、异步事务），再动手。不默认通读历史文档。
2. **一次完成一个架构单元。** 连续做完 producer、产品、本阶段全部直接消费者和生命周期；一次切换全部生产 ownership，立即删除旧依赖，稳定边界只保留一套生产路径。
3. **测试只在两个时机跑**：单元或步骤完成后跑模块检查（不加载真实场景）；工作线里程碑跑一次闭合（只加载一次参考场景，在这一次加载里取完全部指标）。不要"改一点跑一次"，实验不靠浏览器场景测试，计时数字不作为设计依据。细则见 [VALIDATION](docs/VALIDATION.md)。
4. 超过 1 分钟的命令先说明预计耗时，放后台执行；GPU 任务严格串行；跑完马上汇报；出现新的回归先停下汇报。

## 命令与搜索效率

- 工作区有 `.local/`（约 11 万文件、20 GB）和多处 `node_modules`，git 跟踪的只有约 2,600 个文件。**搜索只用 `rg`（遵守 `.gitignore`）或 `git grep`，列文件用 `rg --files` / `git ls-files`。** 不要在仓库根目录用 `Get-ChildItem -Recurse`、递归 `Select-String`、`dir /s`、`find .` 这类不认 ignore 的遍历。
- `npm run check:quick`：三处 typecheck 并行、增量，外加文档检查。`npm --prefix engine run build:test` 在源码身份没变时直接跳过。
- `npm run test:node` 对照 `tools/test-node-known-failures.json` 判定：退出码 0 表示没有清单外的失败。修好一个已知失败就删掉它的条目；新失败先分类（生产回归 / 测试过时 / 环境），不要直接加进清单掩盖。

## 架构

- Full-rate native 是主路径，Material Graph 生成 native GPU code；命令随实际 Program/ExecutionBin 增长。默认 fused opaque，只有明确的跨 pass 消费和成本依据时，才分配有限的 deferred 产品。各 effect 自管历史与缓存。
- `Renderer` 只作 composition root，FrameGraph 管宏依赖、寿命和编码，Loader 不拥有长期 GPU 资源。创建前协商能力与容量，保留完整身份、写域及溢出语义；禁止本帧 GPU→CPU→GPU 控制与功能私有的 frame submit。
- 退休链不恢复（见[历史架构摘要](docs/architecture/history-summary.md)），切换不留 A/B bridge、旧 owner adapter 或兼容 fallback；随新 owner 迁移存活的语义断言。

## 来源、文档与提交

- 复杂、高风险或性能敏感的机制，先核读成熟实现；许可、平台、语义与成本匹配时，优先固定版本直接复用或忠实移植，否则记录缺口与本地做法。现役第三方来源、revision、license 与核心适配集中在[来源账本](docs/porting/README.md)。
- 文档按寿命分层，规则见[文档导航](docs/README.md)的「文档规则」。每完成一个步骤只改两处：工作线的「状态」和日志追加一条。
- 提交使用中文：标题写对象与意图，正文写动机、范围、实际验证及未运行的原因；一个提交一个连贯意图。
