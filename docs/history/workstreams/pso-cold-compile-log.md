---
id: workstreams/pso-cold-compile-log
state: history
verifies:
  files:
    - docs/workstreams/pso-cold-compile.md
    - validation/labs/pso-compile-attribution/capture.mjs
    - validation/labs/pso-compile-attribution/replay.mjs
    - validation/labs/pso-compile-attribution/analyze.mjs
    - validation/labs/pso-compile-attribution/program-diff.mjs
---

# 材质 PSO 冷编译施工日志

只追加。每完成一步（或一次有结论的实验）写一节，不超过 10 行。当前进度看[材质 PSO 冷编译](pso-cold-compile.md)的「状态」。

## 第 0 步：归因（2026-11-21 12:48–12:55，`1203a2f2`，工作树只有本工作线的文档与工具）

方法：`capture.mjs` 在页面里包装 `createShaderModule` / `createComputePipelineAsync` 等 API，只记录标签为 `Appearance/program` 的 WGSL、layout 与时间，加载一次 Bistro 到首个完整材质；`analyze.mjs` 按函数定义文件归类并沿调用图估算展开规模；`replay.mjs` 每种并发开一个全新 Chrome（关闭 GPU shader 磁盘缓存），在空白页重放同 50 个 PSO。RTX 2060 SUPER 8 GB，驱动 610.88，i7-11700，Chrome 156。原件 `.local/audit/pso-compile/2026-11-21T04-48-30.393Z-bistro-capture/`。
结果：首个完整材质 28.0 s，编译窗口 19.2 s（和 70.9 s，有效并行 3.69）。编译时间 vs 展开规模 r = 0.98、对数斜率 1.09；vs 源码大小 r = 0.76。VT helper 占展开规模 41%。重放并发 1 / 4 / 8 / 12：窗口 44.8 / 16.2 / 10.4 / 8.9 s，末尾 4 路复测 15.9 s。140 个函数中 6 个的函数体随程序变化。
遗留：编译期间帧间隔未测；编译器（DXC / FXC）未确认。

## 基线复测与帧间隔（2026-11-21 13:04–13:07）

`capture.mjs` 增加 `GPUQueue.submit` 与 rAF 时间线。第二次冷加载：首个完整材质 28.6 s，窗口 19.6 s；首次提交到首个完整材质之间 rAF > 50 ms 1 次（最大 116 ms），submit 间隔最大 354 ms。稳态基线 A1（`run.mjs`，256 帧时间戳）：union P50 8.32 / P95 9.31 ms，NativeSurface 均值 3.73 ms。原件 `.local/audit/pso-compile/{baseline-b-capture,milestone-baseline-run}/`。

## 1a：编译并发（13:08–13:12）

`pipelineCompilationConcurrency()`（逻辑处理器 / 2，夹在 [4, 8]）同时用于设备队列与材质 registry；oracle 断言改为同一函数；新增单元测试。场景内并发 8：窗口 13.2 s、首个完整材质 22.4 s、rAF > 50 ms 2 次。临时试 12（已还原）：窗口 11.6 s、首个完整材质 20.5 s、rAF > 50 ms 4 次、编译时长和 106 s（8 为 94 s）。取上界 8。

## 1b：VT helper 单调用点（13:12–13:17）

改写 `native_vt_lookup` 与快路径 data / color 采样（见工作线「施工步骤」）。`vt-equivalence.mjs` 用改写前的编译产物对照：surface / surface-fast / diagnostic / gi-material 四个变体共 786,886 次 invocation，lookup 结果、颜色、诊断值和 feedback 调用序列 0 差异（逐位一致），覆盖命中、跨层、无效与祖先回退。契约测试 `m2-surface-directional-vt.test.mjs` 通过。场景内（并发 8）：窗口 10.1 s、首个完整材质 18.3 s；VT 展开规模 3.48 → 0.81 MB（−77%），全部展开规模 8.49 → 5.30 MB。空白页重放并发 4：旧 14.9 s → 新 9.0 s；并发 8：旧 11.2 s → 新 5.8 s。

## 1c / 1d 评估（13:18）

1c：50 个程序的完整函数体集合两两不同，差异来自材质图，不合并。1d：材质程序在 `stagePublication` 之后才有输入，编译窗口前是资产元数据加载，不提前。两项不做。

## 里程碑（13:19–13:40）

冷加载第二次（final）：首个完整材质 17.5 s，窗口 8.4 s，rAF > 50 ms 3 次（最大 95 ms）。稳态 ABBA（A1 B1 B2 A2）：union P50 8.32 / 8.32 / 8.19 / 8.52 ms，NativeSurface 均值 3.73 / 3.93 / 3.45 / 3.69 ms（B1 的 P95 5.6 ms 在 B2 未复现，按噪声处理）。画面 B↔A 线性相对误差 0.36% / 0.46%，A↔A 0.48%。GPU oracle：`virtual-texture-debug`、`virtual-texture-atlas-upload`、`streaming-vt-feedback`、`image-texture-residency`、`final-pixel-solar` 通过；`m2-surface-directional-vt`、`native-surface-production`、`native-surface-frontend-production`、`asset-release-vt-gi` 失败，在 HEAD（暂存本改动、重建测试产物）上同样失败、报错相同。`check:quick`、`format --verify-wgsl` 通过；`style` 的 3964 条为全仓库既有项。
遗留：目标 −50% 未达（−37%）；新的并发断言因既有 oracle 失败未实跑。

## 回归与一次误操作（13:26–13:46）

把 `node tools/format.mjs --verify-wgsl` 当成只读检查运行，它实际按 Prettier 改写了 `engine/src`、`engine/tests`、`tools` 下 767 个文件（只读形式是 `--check --verify-wgsl`）。全部恢复为 HEAD，再把本工作线的改动重新施加到 HEAD 上（`git diff --stat` 只剩本工作线的 8 个文件）；VT 改写与测量时的内容逐字节相同，测量都在误操作之前完成，不受影响。恢复后：`check:quick` 通过；`compute-pipeline-preparation` 改用并发策略函数后通过；`vt-equivalence` 复跑 0 差异；`test:node` 1038 通过 / 117 失败（台账内 114，台账外 3 项为既有过时测试）。误操作期间 `weather-m3` 的源码哈希失败是 `tools/` 被改写造成的，恢复后通过。
