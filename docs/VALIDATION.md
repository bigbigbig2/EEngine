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

## 选择入口

| 要证明什么 | 从仓库根目录执行 | 边界 |
| --- | --- | --- |
| 文档和本仓库自有 skill 的链接/证据路径 | `npm run check:docs` | 不做 TypeScript 或浏览器验证 |
| 三处 TypeScript、文档、已发布 WASM 收据 | `npm run check:quick` | 增量编译；不构建 `.test-dist`，不跑测试 |
| 本模块 Node 单元/合同 | 先 `npm --prefix engine run build:test`，再 `node tools/test-node.mjs --strict "<测试路径或 glob>"` | 定向不按台账豁免；`npm run check:unit` 是全部 `engine/tests/unit` 的台账对照，可显式加 `-- --strict` |
| 全库 Node 欠账对照 | `npm run test:node` | **仅在用户明确下令时运行**（AGENTS.md 规则 6），不是模块验收步骤；建新鲜测试产物，再比较已知失败；零退出不代表全绿 |
| runner、registry、构建指纹或 artifact 协议 | `npm run test:infra`；只触及单一工具可用 `node --test tools/tests/<name>.test.mjs` | 使用已安装的 Node/TypeScript 依赖，不调用原生编译器、不构建发行包、不启动 GPU |
| 真实 GPU 的数值、绑定或寿命 | `npm run gpu-oracle -- --list` / `npm run gpu-oracle -- <id>` | 依据 registry 选用例。先 `npm --prefix engine run build:test`，需要 `.test-dist` 的 oracle 会校验输入与输出指纹 |
| 一个正式浏览器 Case | `node validation/src/runner/run-case.mjs <case-id> [--progress]` | Case YAML 是源；[协议](specs/validation-case.md)定义结果、新鲜度和 dispose，registry 合法不表示 Case 跑过 |
| 格式和风格 | `npm run format:check -- <path>`、`npm run style -- <path>` | `--verify-wgsl` 是只读修饰项；只有显式 `--write` 会格式化文件 |
| 渲染缺陷的自动检出与归因（真值对照） | `npm run diag:smoke`（预算 300 s，1080p）、`npm run diag:layer`（按改动文件选用例）、`npm run diag:full`（全部用例；`-- --knobs` 加旋钮同账）；单个用例 `node tools/diagnostics/run.mjs <case-id> [--poses a,b]` | 用例在 `validation/labs/proving-ground/`，主用例 `pg-seed-gi-lab`；真值 T0 解析 / T1 Cycles / T2 引擎参考 / T3 白炉；阈值为 draft，冻结需用户确认；产物在 `.local/diagnostics/`。测试矩阵与缺陷台账见 [gi-lab 全量测试工作线](workstreams/gi-lab-full-test.md) |
| 引擎画面离 Cycles 有多远（观感对标） | `node tools/diagnostics/parity.mjs [--case <id>] [--poses a,b] [--reference]`；只查环境用 `--check` | 同场景、同相机、同引擎显示变换下对 Cycles 算 FLIP / JOD 并生成 A/B 页；门槛在用例 `thresholds.json` 的 `parity` 段（JOD ≥ 9.5、FLIP ≤ 0.05、FLIP<0.1 像素 ≥ 90%、打分卡全「到位」，2026-12-10 用户批准，只许提高）。环境准备、接入新场景、导出器支持范围见 [诊断工具说明](../tools/diagnostics/README.md) |
| 每项光照离 Cycles 多远（10+ 物理子项 & 材质层对账）；改光照 / GI 时的快检 | `node tools/diagnostics/component-ledger.mjs [--poses a,b] [--engine-only]`；快检 `node tools/diagnostics/quick/run.mjs <terms\|converge\|noise\|cells\|timing\|motion>` | 引擎分项来自同一帧全光照（ECP `term_*` + `term_sun_diff` / `term_local_diff`，生产着色器不变），默认页内确定性清空缓存（`--fast-reset`）；5 主项与含透射的 Cycles 闭合应在 1 ± 0.001。何时跑哪一层见[光照与着色架构评审](design/eengine-lighting-shading-architecture-2026-12.md) §8.1，用法见[诊断工具说明](../tools/diagnostics/README.md) §4 |
| 复杂动态场景与 FSR3/TAA 连续视频时空对标 | `node tools/diagnostics/video-parity.mjs [--case <id>] [--poses a,b] [--render-scale 0.67] [--dynamics all]` | 双遍确定性回放（实时动态序列 vs 逐帧 `dt=0` T2 原生 1.0x 参考序列，可选 Cycles 关键帧锚定），用 ColorVideoVDP 真视频模式（`FHWC` @ 60 FPS）评视频 JOD、运动重投影高频闪烁与动态清晰度保持率，产出 `video-ab.html`；用法见[诊断工具说明](../tools/diagnostics/README.md) §5 |
| 硬件 Roofline（$T_{\text{floor}} / \eta$）、动态长尾、`0 Pass / 0 B` 与四腿 ABBA 硬门禁 | `node tools/diagnostics/roofline-ledger.mjs <audit\|zero-tax\|abba\|offline>` | 按显卡峰值带宽/算力自动核算逐 Scope 理论物理下限 $T_{\text{floor}}$、极限效率 $\eta$ 与可回收余量（无 `timestamp-query` 直接判 `INVALID`）、P2 甩镜长尾 `P99/Max` 尖刺比、P4 关闭态 `0 Pass / 0 B` 以及串行四腿 `A1→B1→B2→A2` ABBA（热漂移 `≤ 5%`），产出 `roofline.json` 与 `report.html`；规约见 [统一性能与画质度量账本](performance/README.md) |

仓库跟踪的 WASM 必须有同目录收据并列出对应 hash；历史独立的 `avif_dec.wasm` 由分发闭包测试核对。涉及发布 WASM 输入时，收据失配应按构建脚本重建，不手补 hash。`inputs` 相对仓库，`hashes` 相对收据；`.test-dist` 另有自己的指纹。长检查按 `AGENTS.md` 后台执行，真实 GPU 工作串行。

## 验收证据

- **保持行为**：在重构前固定等价性样本和随机序列，比原始信号、分类或合同输出；不要用同一实现同时生成参考和结果。
- **改变行为**：用解析场景、独立参考或已批准的质量指标说明改变。冻结快照用来发现本不该变的行为，重冻不是质量通过。
- **生命周期与 ABI**：Node 合同抓发布、失败、容量与代际；实际 shader 绑定、提交和资源寿命补真实 GPU 生产消费者证据。Fake GPU 不能替代后者。
- **性能与场景**：候选先从路径和工作量推导，在有意义的合成 A/B 下验证归因；逐 Pass 硬件 Roofline 物理下限效率（$T_{\text{floor}}$ / $\eta$）、全生命周期长尾（动态/流送/失效 P99 与 Max、冷启动编译收敛）与代表性场景在闭合测，规约见 [统一性能与画质度量账本](performance/README.md)。记录硬件/能力、Chrome/驱动、实际资产、分辨率/档位、轨迹/预热窗口和各变体身份。复测同产物要求同哈希；A/B 分别记录哈希并固定其他条件。没有适配器时间戳时不拿 CPU 时间冒充 GPU 时间。

## 闭合与发布资格

- **模块闭合**：按当前模块卡的画质、成本和回归集做一次集中验收，尽量共享场景加载；阈值、真正缺证和停问条件由工作线拥有。历史观测数字不是默认验收标准。
- **场景与效果**：用对应 Case 或 lab，绑定到实际资产与工作线。[GI 画面与闭合工具](../validation/labs/gi-visual/README.md)只用于 GI，不是全引擎默认流程。
- **跨场景或发布资格**：按需使用 `validation/labs/architecture-reconstruction/run.mjs` 做同条件串行 ABBA。`npm run test:bundle` 构建并检查下游 Worker、模块、WASM 静态闭包；`npm --prefix engine run test:distribution` 验证实际分发包消费。单模块通过不自动获得整机、全场景或发布资格。
- **宿主**：`node validation/labs/host/host.mjs start|status|stop` 可复用支持该宿主的 lab 的 Vite/Chrome；它仍新开页面。`EENGINE_LAB_HOST=off|require` 选冷启动或要求宿主。不要同时跑宿主和冷启动 GPU 用例。

## 已知失败与证据边界

- `tools/test-node-known-failures.json` 是待清偿的例外，不是期望值来源。键为仓库相对文件与测试名；文件级用 `<file>`。对照按实际选中文件执行，`skip: true` 只作用于指定文件，`--all` 重跑台账跳过项但仍按台账判定；`--strict` 不豁免失败、不应用台账跳过。测试自身 `skip`/`todo` 不算通过；空选择或零有效结果失败。
- 对新的失败先分类：生产回归、过时测试、退休 ABI、环境缺失或不稳定。不要批量自动抄录到台账、放宽断言或吞异常；确认修好后显式删条目。已知环境项在某台机器通过不等于其他环境也修好；逐个处理，不冻结旧总数。
- `.local/validation/` 等路径保存原始 Case/lab 证据；正式实测摘要写 [统一性能与画质度量账本](performance/README.md) 及对应主题分账页，工作线与提交记录实际跑过的检查和未跑项。

## 外部依赖

原生 cooker 依赖可运行的本机编译产物和 DLL，见 [仓库开发说明](../README.md#development)；原生 C++ oracle 需 C++20 编译器（可设置 `CXX`）。Nyx 上游对照需要 `UPSTREAM_GEOMETRY_SOURCE_DIR`，视频/感知指标需要 `ffmpeg`。真实 Dedicated Worker 和 GPU 证据需要对应的浏览器宿主。缺少前置条件要报为未验证，不能折算成通过。
