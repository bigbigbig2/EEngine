---
id: validation
state: history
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

**按假设选最小验证。** 文档只跑文档检查，不启动 GPU。点名测试不能替代生产消费；阶段集中复验不在每次编辑时重复。

**测试只证伪已写下的假设。** 跑任何检查前先按 [AGENTS.md](../AGENTS.md)「诊断与修复的工作方式」 做完代码推演，写明要证伪的假设、预期结果和耗时；引用诊断工具的数字前先核对它的计算口径；不用对账或全量测试做调参循环。

## 终局对标的证据边界

[MASTER](MASTER.md) 是唯一进度指针；[Runbook](design/eengine-universal-runbook.md) 定义五张大卡的施工范围、依赖和验收。脚本退出码与[产品裁决](performance/README.md)分列，未迁移的脚本只作为原始诊断。旧失败保留，不以旧总分自动拦截新架构，也不把分数降级当作缺证豁免。

| 要回答的问题 | 对照 | 当前限制 |
|---|---|---|
| 最终画面离 Blender 光追多远 | 同帧同曝光的生产画面与独立原生 Cycles | 记录实际种子、采样、反弹、自噪声与 14 项现象矩阵。`dynamic-t1.mjs` 的用例范围不等于所有动态；不得把锚帧当逐帧真值 |
| 实时重建损失多少 | live 与冻结 T2 | 同一时间、像素与采集域对齐；二次到访不一致先查重置与证据身份。T2 不认证物理真值 |
| 引擎物理模型的上限 | 收敛 T2 与独立 T1 的同域线性 RGB，另用 T0、T3 验证不变量 | 校准前不能把 T2 当独立物理真值。缺少的环境、多跳、透射、介质信号标缺证 |
| 一项提速是否可采用 | 同输入生产 ABBA、逐 Scope 工作量与 P1–P5 | 回归筛查和 `abba.netWin` 分列。核实同机同臂标定、时钟、时间戳与采样窗口，再查实际工作量、全 owner、连续在途和画质。60 FPS 为视频时钟 |

## 先定位，再决定是否重采

1. 先读[施工手册的分层快检](design/eengine-universal-runbook.md#只测本次决策需要的证据)。先报依赖、缓存、预计墙时和字节，先 CPU，必要时一条短轨迹。现役 bench 的 doctor / affected 只供选例。按条款选择具名检查与已实现的短探针，Lab 输入需核对实际支持。不要用默认视频、2400 帧稳定、全机位或重烘 Blender 验证一个局部假设。
2. [架构书 §13.3–14](design/eengine-universal-rendering-2026-12-22.md) 的 A/B 分别是原始与规范化 Cycles；只在对应输入变化时重建。C/D 是生产与引擎参考。明确参考类型、缓存键和实际机位，旧缓存不能证明新版本通过。
3. 动态问题必须保存可重放事件、最坏连续段、原速对照和异常首层，分别查稳动、揭露、反射/透明和暗部。没有量到、没有有效像素、掩码错误和未加载消费者一律不能当成零误差。既有缺陷先复现、单变量修复、同片和邻近反例再验；发现新缺陷即阻断。

## 选择入口

| 要证明什么 | 从仓库根目录执行 | 边界 |
| --- | --- | --- |
| 文档和本仓库自有 skill 的链接/证据路径 | `npm run check:docs` | 不做 TypeScript 或浏览器验证 |
| 三处 TypeScript、文档、已发布 WASM 收据 | `npm run check:quick` | 增量编译；不构建 `.test-dist`，不跑测试 |
| 本模块 Node 单元/合同 | 需要引擎构建时先 `npm --prefix engine run build:test`，再 `node tools/test-node.mjs --strict "<具体测试文件>"` | 逐文件点名，定向不按台账豁免；全库检查仅在用户明确下令时运行 |
| 全库 Node 欠账对照 | `npm run test:node` | **仅在用户明确下令时运行**（AGENTS.md 规则 6），不是模块验收步骤；建新鲜测试产物，再比较已知失败；零退出不代表全绿 |
| 工具本身 | 只选 Runbook 指定的 `tools/tests/` 具名文件 | 不跑整套 infra；工具冷起与 GPU 测试另授权 |
| 真实 GPU 的数值、绑定或寿命 | `npm run gpu-oracle -- --list` / `npm run gpu-oracle -- <id>` | 依据 registry 选用例。先 `npm --prefix engine run build:test`，需要 `.test-dist` 的 oracle 会校验输入与输出指纹 |
| 一个正式浏览器 Case | `node validation/src/runner/run-case.mjs <case-id> [--progress]` | Case YAML 是源；[协议](specs/validation-case.md)定义结果、新鲜度和 dispose，registry 合法不表示 Case 跑过 |
| 格式和风格 | `npm run format:check -- <path>`、`npm run style -- <path>` | `--verify-wgsl` 是只读修饰项；只有显式 `--write` 会格式化文件 |
| 渲染缺陷与归因 | `npm run diag:plan` 查当前映射；`node tools/diagnostics/run.mjs <case-id> --poses a,b` 选定向位姿；`diag:smoke`、`diag:layer`、`diag:full` 见 [source-map](../tools/diagnostics/source-map.json) | `layer` 对全仓变更取规则并集：引擎源码选用例，诊断工具选点名单测并要求 metrics-only 复算，用例目录选该用例，文档走 `check-docs`；无规则覆盖的文件和空选择记 UNCOVERED（退出码 4）。`full` 目前配置白炉、运行时、阴影边界和 gi-lab 四个用例。静态 parity、component ledger、视频和 Roofline 各有独立入口。全量只在明确下令后运行 |
| 对照页启动与首帧 | `node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity --poses hall --ready-only` | 实机独占，使用原页面与渲染路径。仅检查加载、首帧和清理，跳过 Blender。失败时先查阶段与控制台错误 |
| 静态 Cycles | `node tools/diagnostics/parity.mjs --poses hall,floor --reference --seed 0`，多子样本按[工具说明](../tools/diagnostics/README.md)合并与检验 | `--check` 会查询 CUDA，`--metrics-only` 可能使用 CUDA。复算沿用原参考身份。核对[阈值](../validation/labs/proving-ground/pg-lighting-parity/thresholds.json)、请求与实际结果；人工打分卡为可选附加记录（M0 解除其阻塞退出码） |
| 光照分项与材质 | `node tools/diagnostics/component-ledger.mjs --poses hall,floor`；`--engine-only` 仅引擎侧；`node tools/diagnostics/quick/run.mjs terms` 快检 | 五主项的内部闭合与 Cycles 逐项差距分列。漫反射/镜面各两项可读独立 RGB；透射直接与间接仍无独立拆分。缺通道与真实零值分列。默认快速重置与参考质量都需独立核验 |
| Native TAA / TSR 动态对照 | `node tools/diagnostics/video-parity.mjs --case pg-seed-gi-lab --render-scale 0.67 --dynamics all` | `FHWC` 按视频时钟评价 live/T2。`--cycles-every N` 仅增加锚帧 FLIP。`linear_hdr` 早于独立透明和部分后处理 |
| Roofline、尾帧、关闭与 ABBA | `node tools/diagnostics/roofline-ledger.mjs` 后接 `audit`、`zero-tax`、`abba` 或 `offline` | 先核设备、时钟、完整 scope 与分母；无时间戳不宣称 GPU 净胜。逐步等待不代表自然在途；旧回归容差不等于净胜 |

仓库跟踪的 WASM 必须有同目录收据并列出对应 hash；历史独立的 `avif_dec.wasm` 由分发闭包测试核对。涉及发布 WASM 输入时，收据失配应按构建脚本重建，不手补 hash。`inputs` 相对仓库，`hashes` 相对收据；`.test-dist` 另有自己的指纹。长检查按 `AGENTS.md` 后台执行，真实 GPU 工作串行。

## 验收证据

- **保持行为**：在重构前固定等价性样本和随机序列，比原始信号、分类或合同输出；不要用同一实现同时生成参考和结果。
- **改变行为**：用解析场景、独立参考或已批准的质量指标说明改变。冻结快照用来发现本不该变的行为，重冻不是质量通过。
- **生命周期与 ABI**：Node 合同抓发布、失败、容量与代际；实际 shader 绑定、提交和资源寿命补真实 GPU 生产消费者证据。Fake GPU 不能替代后者。
- **性能与场景**：候选先从路径和工作量推导，在有意义的合成 A/B 下验证归因；逐 Pass 硬件 Roofline 物理下限效率（$T_{\text{floor}}$ / $\eta$）、全生命周期长尾（动态/流送/失效 P99 与 Max、冷启动编译收敛）与代表性场景在闭合测，规约见 [统一性能与画质度量账本](performance/README.md)。记录硬件/能力、Chrome/驱动、实际资产、分辨率/档位、轨迹/预热窗口和各变体身份。复测同产物要求同哈希；A/B 分别记录哈希并固定其他条件。没有适配器时间戳时不拿 CPU 时间冒充 GPU 时间。

## 闭合与发布资格

- **Task / 大卡**。一个因果问题用 L0/L1 验证。L2 按大卡组织，保留各 R 阶段的判据与基础依赖。跨条款引用同次采集的有效子记录，跨提交仅复用身份一致且未受影响的输入。普通计时与诊断分开。第五张大卡的 L3 和发布各按授权范围执行。
- **场景与效果**：用对应 Case 或 lab，绑定到实际资产与当前 Task。[GI 画面与闭合工具](../validation/labs/gi-visual/README.md)只用于 GI，不是全引擎默认流程。
- **发布资格**：全栈场景、声明能力覆盖与实际分发包分列。`test:bundle`、`test:distribution` 等只在用户明确要求时跑，不属于单卡或常规阶段验收。
- **宿主**：`node validation/labs/host/host.mjs start|status|stop` 可复用支持该宿主的 lab 的 Vite/Chrome；它仍新开页面。`EENGINE_LAB_HOST=off|require` 选冷启动或要求宿主。不要同时跑宿主和冷启动 GPU 用例。

## 已知失败与证据边界

- `tools/test-node-known-failures.json` 是待清偿的例外，不是期望值来源。键为仓库相对文件与测试名；文件级用 `<file>`。对照按实际选中文件执行，`skip: true` 只作用于指定文件，`--all` 重跑台账跳过项但仍按台账判定；`--strict` 不豁免失败、不应用台账跳过。测试自身 `skip`/`todo` 不算通过；空选择或零有效结果失败。
- 对新的失败先分类：生产回归、过时测试、退休 ABI、环境缺失或不稳定。不要批量自动抄录到台账、放宽断言或吞异常；确认修好后显式删条目。已知环境项在某台机器通过不等于其他环境也修好；逐个处理，不冻结旧总数。
- `.local/validation/` 等路径保存原始 Case/lab 证据；正式实测摘要写 [统一性能与画质度量账本](performance/README.md) 及对应主题分账页，MASTER 与提交记录实际跑过的检查和未跑项。

## 外部依赖

原生 cooker 依赖可运行的本机编译产物和 DLL，见 [仓库开发说明](../README.md#development)；原生 C++ oracle 需 C++20 编译器（可设置 `CXX`）。Nyx 上游对照需要 `UPSTREAM_GEOMETRY_SOURCE_DIR`，视频/感知指标需要 `ffmpeg`。真实 Dedicated Worker 和 GPU 证据需要对应的浏览器宿主。缺少前置条件要报为未验证，不能折算成通过。
