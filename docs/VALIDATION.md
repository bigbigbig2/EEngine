---
id: validation
state: current
verifies:
  files:
    - package.json
    - engine/package.json
    - tools/check-quick.mjs
    - tools/check-docs.mjs
    - tools/check-artifacts.mjs
    - tools/test-build.mjs
    - tools/test-node.mjs
    - tools/test-node-known-failures.json
    - tools/gpu-oracle/registry.mjs
    - validation/src/runner/run-case.mjs
    - validation/labs/gi-visual/closure.mjs
    - validation/labs/architecture-reconstruction/run.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/oracles/t0-analytic-volume.mjs
    - tools/diagnostics/README.md
---

# 验证入口

**按要证明的合同选最小检查。** 模块内用静态快检迭代；模块闭合集中跑工作线指定的验收。不要为改文档启动 GPU，也不要把编译、结构检查或已知失败对照称作生产验证。

**测试只证伪已写下的假设。** 跑任何检查前先按 [AGENTS.md](../AGENTS.md)「诊断与修复的工作方式」 做完代码推演，写明要证伪的假设、预期结果和耗时；引用诊断工具的数字前先核对它的计算口径；不用对账或全量测试做调参循环。

## 终局对标的证据边界

全引擎按 [MASTER.md](MASTER.md) 与 [模块设计书](modules/README.md) 严格串行推进（`M0 → M7`）。[M0 真值标尺](modules/M0-truth-and-roofline.md)定义独立纯净 Cycles 静/动参考、透明后同域抓帧与 Roofline 校准，[统一账本](performance/README.md)定义全局目标与诚实现状。每个模块按自动化 Cycles（静 + 动）+ Roofline + 零已知缺陷 + 单开关消费自检独立判定通关，脚本退出码仅对实际读取和检查的字段有效。

| 要回答的问题 | 对照 | 当前限制 |
|---|---|---|
| 最终画面离 Blender 光追多远 | 同一帧或连续序列的生产最终显示与 Cycles 显示 | 静态 `parity` 校验请求集合和 14 键，R0b 已落地判定档双种子参考（1024 spp、不降噪、Filter Glossy 0、焦散开、37.84 ppd）。`dynamic-t1.mjs` 已覆盖固定相机单刚体，完整视频与独立透明另验 |
| 实时重建损失多少 | live 与独立冻结、原生超采样的 T2 | A2 复用生产速度约定。A3 的 T2 累积 `pre_taa_hdr`，只在已校准的单次到访域使用。复位与二次到访复现失败交 C |
| 引擎物理模型的上限 | 收敛 T2 与独立 T1 的同域线性 RGB，另用 T0、T3 验证不变量 | 校准前不能把 T2 当独立物理真值。缺少的环境、多跳、透射、介质信号标缺证 |
| 一项提速是否可采用 | 同输入生产 ABBA、逐 Scope 工作量与 P1–P5 | 回归筛查和 `abba.netWin` 分列。核实同机同臂标定、时钟、时间戳与采样窗口，再查实际工作量、全 owner、连续在途和画质。60 FPS 为视频时钟 |

## 选择入口

| 要证明什么 | 从仓库根目录执行 | 边界 |
| --- | --- | --- |
| 文档和本仓库自有 skill 的链接/证据路径 | `npm run check:docs` | 不做 TypeScript 或浏览器验证 |
| 三处 TypeScript、文档、已发布 WASM 收据 | `npm run check:quick` | 增量编译；不构建 `.test-dist`，不跑测试 |
| 本模块 Node 单元/合同 | 需要引擎构建时先 `npm --prefix engine run build:test`，再 `node tools/test-node.mjs --strict "<具体测试文件>"` | 逐文件点名，定向不按台账豁免；全库检查仅在用户明确下令时运行 |
| 全库 Node 欠账对照 | `npm run test:node` | **仅在用户明确下令时运行**（AGENTS.md 规则 6），不是模块验收步骤；建新鲜测试产物，再比较已知失败；零退出不代表全绿 |
| runner、registry、构建指纹或 artifact 协议 | `npm run test:infra`；只触及单一工具可用 `node --test tools/tests/<name>.test.mjs` | 使用已安装的 Node/TypeScript 依赖，不调用原生编译器、不构建发行包、不启动 GPU |
| 真实 GPU 的数值、绑定或寿命 | `npm run gpu-oracle -- --list` / `npm run gpu-oracle -- <id>` | 依据 registry 选用例。先 `npm --prefix engine run build:test`，需要 `.test-dist` 的 oracle 会校验输入与输出指纹 |
| 一个正式浏览器 Case | `node validation/src/runner/run-case.mjs <case-id> [--progress]` | Case YAML 是源；[协议](specs/validation-case.md)定义结果、新鲜度和 dispose，registry 合法不表示 Case 跑过 |
| 格式和风格 | `npm run format:check -- <path>`、`npm run style -- <path>` | `--verify-wgsl` 是只读修饰项；只有显式 `--write` 会格式化文件 |
| 渲染缺陷与归因 | `npm run diag:plan` 查当前映射；`node tools/diagnostics/run.mjs <case-id> --poses a,b` 选定向位姿；`diag:smoke`、`diag:layer`、`diag:full` 见 [source-map](../tools/diagnostics/source-map.json) | `layer` 对全仓变更取规则并集：引擎源码选用例，诊断工具选点名单测并要求 metrics-only 复算，用例目录选该用例，文档走 `check-docs`；无规则覆盖的文件和空选择记 UNCOVERED（退出码 4）。`full` 目前配置白炉、运行时、阴影边界和 gi-lab 四个用例。静态 parity、component ledger、视频和 Roofline 各有独立入口。全量只在明确下令后运行 |
| 对照页启动与首帧 | `node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity --poses hall --ready-only` | 实机独占，使用原页面与渲染路径。仅检查加载、首帧和清理，跳过 Blender。失败时先查阶段与控制台错误 |
| 静态 Cycles | `node tools/diagnostics/parity.mjs --poses hall,floor --reference --seed 0`，多子样本按[工具说明](../tools/diagnostics/README.md)合并与检验 | `--check` 会查询 CUDA，`--metrics-only` 可能使用 CUDA。复算沿用原参考身份。核对[阈值](../validation/labs/proving-ground/pg-lighting-parity/thresholds.json)、请求与实际结果；人工打分卡为可选附加记录（M0 解除其阻塞退出码） |
| 光照分项与材质 | `node tools/diagnostics/component-ledger.mjs --poses hall,floor`；`--engine-only` 仅引擎侧；`node tools/diagnostics/quick/run.mjs terms` 快检 | 五主项的内部闭合与 Cycles 逐项差距分列。子项中六项引擎侧为空，多灯漫射通道缺失会污染高光归属。默认快速重置与参考质量都需独立核验 |
| Native TAA / TSR 动态对照 | `node tools/diagnostics/video-parity.mjs --case pg-seed-gi-lab --render-scale 0.67 --dynamics all` | `FHWC` 按视频时钟评价 live/T2。`--cycles-every N` 仅增加锚帧 FLIP。`linear_hdr` 早于独立透明和部分后处理 |
| Roofline、长尾、关闭态与 ABBA | `node tools/diagnostics/roofline-ledger.mjs <audit\|zero-tax\|abba\|offline>` | 无 `timestamp-query` 的计时不可用。检查 GPU 型号、模型覆盖、逐帧等待与 Top 20 截断。现有 ABBA 回归容差不能证明优化净胜，详见[统一账本](performance/README.md) |

仓库跟踪的 WASM 必须有同目录收据并列出对应 hash；历史独立的 `avif_dec.wasm` 由分发闭包测试核对。涉及发布 WASM 输入时，收据失配应按构建脚本重建，不手补 hash。`inputs` 相对仓库，`hashes` 相对收据；`.test-dist` 另有自己的指纹。长检查按 `AGENTS.md` 后台执行，真实 GPU 工作串行。

## 验收证据

- **保持行为**：在重构前固定等价性样本和随机序列，比原始信号、分类或合同输出；不要用同一实现同时生成参考和结果。
- **改变行为**：用解析场景、独立参考或已批准的质量指标说明改变。冻结快照用来发现本不该变的行为，重冻不是质量通过。
- **生命周期与 ABI**：Node 合同抓发布、失败、容量与代际；实际 shader 绑定、提交和资源寿命补真实 GPU 生产消费者证据。Fake GPU 不能替代后者。
- **性能与场景**：候选先从路径和工作量推导，在有意义的合成 A/B 下验证归因；逐 Pass 硬件 Roofline 物理下限效率（$T_{\text{floor}}$ / $\eta$）、全生命周期长尾（动态/流送/失效 P99 与 Max、冷启动编译收敛）与代表性场景在闭合测，规约见 [统一性能与画质度量账本](performance/README.md)。记录硬件/能力、Chrome/驱动、实际资产、分辨率/档位、轨迹/预热窗口和各变体身份。复测同产物要求同哈希；A/B 分别记录哈希并固定其他条件。没有适配器时间戳时不拿 CPU 时间冒充 GPU 时间。

## 闭合与发布资格

- **模块闭合**：按对应[模块设计书](modules/README.md)的自动化画质、Roofline 和回归硬门禁做一次集中验收，尽量共享场景加载；阈值、真正缺证和停问条件由 [MASTER.md](MASTER.md) 与该模块书拥有。历史观测数字或相对提升不是通过标准。
- **场景与效果**：用对应 Case 或 lab，绑定到实际资产与工作线。[GI 画面与闭合工具](../validation/labs/gi-visual/README.md)只用于 GI，不是全引擎默认流程。
- **跨场景或发布资格**：按需使用 `validation/labs/architecture-reconstruction/run.mjs` 做同条件串行 ABBA。`npm run test:bundle` 构建并检查下游 Worker、模块、WASM 静态闭包；`npm --prefix engine run test:distribution` 验证实际分发包消费。单模块通过不自动获得整机、全场景或发布资格。
- **宿主**：`node validation/labs/host/host.mjs start|status|stop` 可复用支持该宿主的 lab 的 Vite/Chrome；它仍新开页面。`EENGINE_LAB_HOST=off|require` 选冷启动或要求宿主。不要同时跑宿主和冷启动 GPU 用例。

## 已知失败与证据边界

- `tools/test-node-known-failures.json` 是待清偿的例外，不是期望值来源。键为仓库相对文件与测试名；文件级用 `<file>`。对照按实际选中文件执行，`skip: true` 只作用于指定文件，`--all` 重跑台账跳过项但仍按台账判定；`--strict` 不豁免失败、不应用台账跳过。测试自身 `skip`/`todo` 不算通过；空选择或零有效结果失败。
- 对新的失败先分类：生产回归、过时测试、退休 ABI、环境缺失或不稳定。不要批量自动抄录到台账、放宽断言或吞异常；确认修好后显式删条目。已知环境项在某台机器通过不等于其他环境也修好；逐个处理，不冻结旧总数。
- `.local/validation/` 等路径保存原始 Case/lab 证据；正式实测摘要写 [统一性能与画质度量账本](performance/README.md) 及对应主题分账页，工作线与提交记录实际跑过的检查和未跑项。

## 外部依赖

原生 cooker 依赖可运行的本机编译产物和 DLL，见 [仓库开发说明](../README.md#development)；原生 C++ oracle 需 C++20 编译器（可设置 `CXX`）。Nyx 上游对照需要 `UPSTREAM_GEOMETRY_SOURCE_DIR`，视频/感知指标需要 `ffmpeg`。真实 Dedicated Worker 和 GPU 证据需要对应的浏览器宿主。缺少前置条件要报为未验证，不能折算成通过。
