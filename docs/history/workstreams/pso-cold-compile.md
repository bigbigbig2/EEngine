---
id: workstreams/pso-cold-compile
state: history
verifies:
  files:
    - docs/workstreams/pso-cold-compile-log.md
    - docs/design/eengine-architecture-review-2026-11-21.md
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/tests/unit/pipeline-compilation-concurrency.test.mjs
    - engine/tests/contract/compute-pipeline-preparation.test.mjs
    - engine/tests/oracle/native-surface-production-gpu.mjs
    - validation/labs/pso-compile-attribution/capture.mjs
    - validation/labs/pso-compile-attribution/replay.mjs
    - validation/labs/pso-compile-attribution/analyze.mjs
    - validation/labs/pso-compile-attribution/vt-equivalence.mjs
---

# 材质 PSO 冷编译

设计依据：[现状审查与下一模块选择](../../design/eengine-architecture-review-2026-11-21.md)「推荐模块：材质 PSO 冷编译」。逐步过程记在[施工日志](pso-cold-compile-log.md)，实测数字在[性能基线](../../performance/README.md)「材质 PSO 冷编译」，测试节奏以 [VALIDATION](../../VALIDATION.md) 为准。

## 状态（2026-11-21）

**进度**：第 0 步 ✅ → 1a ✅ → 1b ✅ → 1c / 1d 评估后不做 → 里程碑 ✅。**工作线收尾，未全部达标**（首个完整材质 −37%，目标 −50%），代码未提交。

| 指标（RTX 2060 SUPER，Bistro） | 基线（两次） | 收尾（两次） | 目标 | 结果 |
| --- | --- | --- | --- | --- |
| 首个完整材质 | 28.0 / 28.6 s | 18.3 / 17.5 s | ≤ 14 s（−50%） | −37% ❌ |
| 材质 PSO 编译窗口 | 19.2 / 19.6 s | 10.1 / 8.4 s | — | −52% |
| 示例「全质量」时间（`load.fullQualityMs`） | 26.7 s | 15.6 s | — | −42% |
| 编译期间帧间隔（首次提交 → 首个完整材质） | rAF > 50 ms 1 次，最大 116 ms | 3 次，最大 95–106 ms | 无新的 > 50 ms 长尾 | 边界：多 2 次 50–110 ms |
| 稳态整帧（ABBA，256 帧时间戳） | union P50 8.32 / 8.52 ms | 8.32 / 8.19 ms | 不劣于噪声 | ✅ |
| 稳态 NativeSurface 均值（ABBA） | 3.73 / 3.69 ms | 3.93 / 3.45 ms | 不劣于噪声 | ✅ |
| 画面（线性相对误差） | A↔A 0.48% | B↔A 0.36% / 0.46% | 在基线噪声内 | ✅ |
| VT 改写前后逐 invocation 比较 | — | 4 个变体 78.7 万次，0 差异（逐位一致） | 0 差异 | ✅ |
| Node 测试（`test:node`） | — | 通过 1038，失败 117（台账内 114，台账外 3） | 无新失败 | ✅（台账外 3 项是既有过时测试，见「待验证问题」） |

**交接**：
1. 剩余的编译时间分散在几何恢复、Surface 读取、Temporal Seed、环境采样等每个程序各调用一次的代码上（各占展开规模 8–10%），没有再出现某个 helper 被大量重复展开的情况。下一步不能靠改写调用形态，只能减少每个材质 PSO 都要带的代码，例如把与材质无关的几何恢复移出材质 PSO。W3 原型（共享表面前端）证明了这条路的 GPU 代价可接受（−4%），当时没过门是因为编译墙的根因在 VT 展开；1b 之后应以新的展开规模重新评估。
2. 4 个现存 GPU oracle 失败与本工作线无关、在 HEAD 上同样失败（见「待验证问题」），其中 `native-surface-production` 挡住了新的并发断言的实跑验证。

## 目标与验收

| 指标 | 基线（2060S） | 目标 |
| --- | --- | --- |
| Bistro 首个完整材质 | 28.0–28.6 s | 下降 ≥ 50%（≤ 14 s） |
| 编译期间帧间隔 | rAF > 50 ms 1 次 | 不出现新的 > 50 ms 长尾 |
| 稳态 NativeSurface GPU | 3.7 ms 均值 | 不劣于会话噪声 |
| 画面 | — | 与基线的线性相对误差在基线噪声内 |

## 施工步骤

1. ✅ **第 0 步：归因**。外部采集与重放工具 `validation/labs/pso-compile-attribution/`，不改 engine/src。
2. ✅ **1a 编译并发**：`pipelineCompilationConcurrency()` = 逻辑处理器数的一半，夹在 [4, 8]；`PipelineCompilationQueue` 与 `AppearanceProgramRegistry` 默认预算共用。`native-surface-production` 的断言从字面量 16 改为同一函数；`compute-pipeline-preparation.test.mjs` 的 4 个字面量改为同一函数（优先级用例的普通任务数改为 credits + 2，保证仍有排队）。
3. ✅ **1b VT helper 单调用点**：`native_vt_lookup` 先在一个循环里解出常驻层，再各调用一次 `native_vt_page_at` / `native_vt_build_lookup`，feedback 记录在快路径保留三个调用点；快路径的 data / color 采样先选层，再各调用一次 lookup 与 physical。每条路径记录的页、种类和顺序不变。
4. ⛔ **1c Program 数量**：50 个程序的函数体集合两两不同（`main` 26 种、`native_material_evaluate` 25 种），差异来自材质图拓扑与采样语义，按不变量不能合并。
5. ⛔ **1d 提前开始编译**：材质程序需要场景发布阶段的 binding / 纹理目录（`stagePublication`），编译窗口开始前的时间是资产元数据加载，无法在不改发布边界的前提下提前。
6. ✅ 里程碑：一次冷加载取首个完整材质与帧间隔（两次），稳态 ABBA 四次，画面对比，GPU oracle，Node 测试。

## 决策记录

- 2026-11-21：选定本模块作为下一架构单元（依据见设计文档）。
- 2026-11-21：第 0 步用页面外部包装 WebGPU API 采集，不在 engine/src 加插桩；变量实验在空白页重放，不靠场景测试。
- 2026-11-21：并发上界取 8 而不是 12。场景内 12 比 8 编译窗口再少 12%，但 rAF > 50 ms 间隔从 2 次增至 4 次、编译时长和 +13%；收益递减，保留 CPU 余量。
- 2026-11-21：1b 不把 `native_vt_record` 与 `native_vt_record_hit` 合并成一个调用点（还能少约 5% 展开），因为要改 feedback 函数本身的 mailbox 语义，风险与收益不匹配。
- 2026-11-21：1c、1d 不做，理由见「施工步骤」。

## 待验证问题

- 4 个 GPU oracle 在 HEAD 上同样失败：`m2-surface-directional-vt`、`native-surface-production`、`native-surface-frontend-production` 报 `unresolved call target 'native_gi_reactive'`（`native_surface.ts` 在某个 profile 下生成了调用却没有生成函数，来自 GI W6 的提交），`asset-release-vt-gi` 报 `Release metadata status/encoding mismatch`（fixture / 环境）。修好之前，新的并发断言没有实跑。
- `test:node` 台账外的 3 项失败与本工作线无关：`geometry-product-workload`、`native-material-bindings`、`native-visibility` 导入了源码里已经不存在的导出或模块（`geometryProductMeshletWorkCapacity`、`createNativeDiffuseBindings`、`shaders/native/native_visibility`），属于测试过时，需要按 AGENTS 迁移或删除。另有 47 条台账项在本机通过，台账需要按本机复核。
- 低核数 CPU 上 [4, 8] 的并发是否合适，需要一台非本机设备的数据。
- Chrome 在本机用 DXC 还是 FXC 未确认；展开规模与编译时间的关系在另一种编译器上是否相同未测。
- 编译期间多出的 2 次 50–110 ms 帧间隔是否稳定复现（两次加载各 3 次），来源未拆分。
