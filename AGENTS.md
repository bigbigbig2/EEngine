# EEngine 协作规则

## 全局目标（强约束，高于任何工作线、设计与模块卡）

**极致性能，逼近硬件极限；画质达到 AAA 顶级。** 两者同时成立，不以一方换另一方。

- **画质**：对真值（T0 解析、T1 Cycles、T2 引擎参考、T3 白炉）无可见缺陷。修根因，不靠调常数、加特判或换口径让指标过关。
- **性能**：每个 pass 说得清离硬件上限（带宽、算力、占用率）还有多远，不接受未解释的耗时。
- **同一本账**：修画质必须记录成本，做优化必须证明画质账不变差；需要以画质换性能（或反之）时停下来问用户。
- **通过的定义**：真值对照加用户目视确认。单项指标通过、编译通过或历史总账结论都不算通过。

只使用本仓库 `.agents/skills/` 中的 skill。参考资料、工具和子 agent 可以按任务需要使用。

EEngine 追求 GPU-Driven、WebGPU Native、AAA 画质和可持续扩展。低内存设备按工作集和能力分档，4 GB 不构成复杂场景或全效果保证。**源码及其直接消费者是唯一最高事实源。**

入口：[文档导航](docs/README.md) · [Native Shading 不变量](docs/architecture/native-shading.md) · [验证体系](docs/VALIDATION.md) · 活跃工作线在 `docs/workstreams/`，先读该页顶部的「状态」。退休方案的文档在 `docs/history/`，`rg` 默认不搜（`.rgignore`）。

## 开发节奏

1. **先读代码推理。** 从当前源码、直接消费者、近目录 `AGENTS.md` 和对应 [domain 文档](docs/domains/README.md) 开始，把执行路径推演清楚（每帧流程、相机运动、异步事务），再动手。不默认通读历史文档。
2. **按完整架构闭环划模块。** 生产模块覆盖 producer、产品、范围内全部直接消费者和生命周期；一次切换全部生产 ownership，立即删除旧依赖。验证模块覆盖做出同一个架构决策所需的端到端判例、对照和证据；不按 pass、owner 或 oracle 单独结项。
3. **开工即连续推进整张模块卡。** 已授权开工或继续后，自主完成卡内实现、集成、验证与结论，不在内部施工步骤、单项 oracle 通过或例行进度汇报后停下来等确认。检查点用于发现问题，不是交付或提交点；中断后从工作树和证据恢复整张卡。模块内按需做快检，闭合时集中验收，达到卡片退出条件后才提交（一个模块 1–3 个提交），不越界自动开启下一模块。见 [VALIDATION](docs/VALIDATION.md)。
4. **模块内自主决策。** 实测变差、方案选择、细节 bug、回滚换方案都自行处理。只在以下情况停下来问：要改模块卡范围外的核心系统或外部 ABI 契约；要改验收参数；同一问题 3 种方案仍不达标（附各方案数据）；会破坏 Native Shading 不变量。用户要求暂停则停；客观前置缺失时，先继续不受影响的工作，只在剩余工作确实无法继续时说明缺项，不把它当成完成。
5. 超过 1 分钟的命令放后台执行；GPU 任务严格串行。
6. **全库测试只在用户明确下令时运行。** 禁止自行运行 `npm test`（engine）、`npm run test:node`、`npm run check:unit`、`npm run test:infra`、`npm run test:bundle`、`test:distribution`，以及任何 `tests/**` 之类的通配测试选择。模块验证只跑与改动文件直接相关、逐个点名的测试文件（`node tools/test-node.mjs --strict <文件>`），运行前说明文件清单和预计耗时并设超时。
7. **合理使用子 agent。** 可按任务需要委派子 agent 处理独立调研、视觉素材生成或并行只读分析；涉及 GPU 的实验与验证仍须严格串行，避免争抢显卡资源。

## 命令、搜索与上下文

- **长实验注意 GPU 串行。** 预计超过几分钟、要反复「改 → 建 → 跑 → 解析」的 GPU 实验（oracle 扫参、实景计时、on/off A/B），用后台任务或串行方式执行，只汇总结论、关键数值和 `.local/validation/` 下的数据文件路径，不回传原始输出。GPU 串行：同一时刻只允许一个任务占用 GPU。
- **按需读取。** 先用 `rg -n` 定位，大文件只读相关行段；JSON 报告和日志在命令里先汇总，只打印需要的几行；搜索排除构建产物（`.test-dist`、打包文件、wasm 胶水代码）；输出过长时先收窄范围再读。
- **交接先落盘。** 会话要中断或上下文接近上限时，先把未写入的关键证据、否决方案和未修缺陷记进工作线日志，再换新会话，从工作树和工作线文档恢复，不依赖会话摘要。
- 工作区有 `.local/`（约 11 万文件、20 GB）和多处 `node_modules`，git 跟踪的只有约 2,600 个文件。**搜索只用 `rg`（遵守 `.gitignore`）或 `git grep`，列文件用 `rg --files` / `git ls-files`。** 不要在仓库根目录用 `Get-ChildItem -Recurse`、递归 `Select-String`、`dir /s`、`find .` 这类不认 ignore 的遍历。

## 架构

- Full-rate native 是主路径，Material Graph 生成 native GPU code；命令随实际 Program/ExecutionBin 增长。默认 fused opaque，只有明确的跨 pass 消费和成本依据时，才分配有限的 deferred 产品。各 effect 自管历史与缓存。
- `Renderer` 只作 composition root，FrameGraph 管宏依赖、寿命和编码，Loader 不拥有长期 GPU 资源。创建前协商能力与容量，保留完整身份、写域及溢出语义；禁止本帧 GPU→CPU→GPU 控制与功能私有的 frame submit。
- 退休链不恢复（见[历史架构摘要](docs/architecture/history-summary.md)），切换不留 A/B bridge、旧 owner adapter 或兼容 fallback；随新 owner 迁移存活的语义断言。

## 来源、文档与提交

- **AAA 画质优先的来源与移植原则**：复杂、高风险或性能敏感的机制，先核读业界最先进的成熟实现与前沿文献。① 若该领域存在真正达到 AAA 水准且许可兼容的开源实现（如 Hillaire Sky、WickedEngine Clouds、Godot Froxel、FidelityFX FSR3 等），优先固定 revision 忠实移植并登记至[来源账本](docs/porting/README.md)；② 若不存在 AAA 级开源 MIT 仓库，**严禁为了凑“单一 MIT 源码抄写”而退化为低质教学/独立玩具 Demo（如粗糙粒子示例），更不得以此限制技术上限**——应主动研读顶尖 AAA 商业引擎（UE5、Frostbite、RDR2、God of War、Driveclub、The Last of Us 等）公开技术方案与 SIGGRAPH / GDC / HPG 前沿论文，在不直接复制闭源代码的前提下，按其完整物理方程、光学模型与工程架构用原生 WebGPU WGSL/TS 严谨重写复现。
- 文档按寿命分层，规则见[文档导航](docs/README.md)的「文档规则」。每完成一个模块只改两处：工作线的「状态 / 模块表」和日志追加一条（关键决策与否决方案）。
- **不为新工作另起工作线或设计文档。** 新任务在现有工作线下开模块卡；只有跨模块的架构级改动才新建 `design/` 文档。工作线闭合后，有用结论提炼进 `domains/` / `performance/` / [历史架构摘要](docs/architecture/history-summary.md)，原文移入 `docs/history/`。
- 提交使用中文：标题写对象与意图，正文写动机、范围、实际验证及未运行的原因；一个提交一个连贯意图。
