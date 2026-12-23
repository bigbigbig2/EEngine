---
id: master
state: current
verifies:
  files:
    - AGENTS.md
    - docs/README.md
    - docs/performance/README.md
    - docs/modules/README.md
    - tools/check-docs.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - docs/design/eengine-universal-rendering-2026-12-22.md
    - docs/design/eengine-universal-runbook.md
---

# EEngine 总控：只在此处推进进度

**R0 阶段与 R1.01（记录真正首用 DAG）已全部实测收口并独立提交，现推进至 R1.02（按实际消费编译）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.02](design/eengine-universal-runbook.md#r102) | READY | R1.01（含 R0 全部闭合与返工） | `U:pipeline-compilation-concurrency` + K14 300-job 4 级乱序 DAG / 稳态零包裹负控 / `PreparedPipeline` 守卫（15/15 PASS）；实机 Atrium `339/339` 无截断（`edgeCount=8,034 / maxDepth=4`，`activeWallUnion=39.84 s` vs `serviceSum=185.07 s`，稳态 `steadyStateWrapDelta=0`，`unused=91`）+ 全栈 Bistro `1920×1080` GI 开 `313/313` 无截断（`edgeCount=8,299 / maxDepth=4`，`activeWallUnion=43.51 s` vs `serviceSum=184.79 s`，稳态 `steadyStateWrapDelta=0`，`unused=106`，0 错误） | 按 Runbook R1.02 & §5.2/§11.4 清理不可达后台/旧 SDF 组合与重复编译管线，做到不可达 job 数为零且首次消费无缺 PSO |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.01（记录真正首用 DAG）已按 Runbook 与 §11.4 完成重写、实测并收口**：
  - **核心实现**：① `PipelineCompilationQueue.ts` 移除 `256` 条历史截断保留全集；新增 `withScope` / `trackStage` / `captureScope` 显式异步传播 `caller` / `phase` / `dependencies`；在 `resolve/reject` 前完成微任务终态结算（`finishedAt`/`active--`/`backgroundDrainCompletedAtMs`）；自动解包注册 `{ pipeline }` / `{ pipelines }`；实现非重叠区间并集 `activeWallUnionMs`（与重叠 `serviceTimeSumMs`、`queueWaitSumMs`、`enqueuedWallSpanMs` 严格分列）、拓扑关键路径 `dag` 与分阶段 `byPhase`；纯 GPU `pass.setPipeline` 首次绑定观察器在全部绑定或静默 `FIRST_USE_IDLE_DISARM_FRAMES = 64` 帧后自动卸防，配合 `GPUCommandContext.ts` / `ProceduralMaterialBaker.ts` / `MipmapGenerator.ts` 的 `if (compileQueue.shouldObserveFirstUse)` 门控实现稳态严格零包裹/零闭包；② `GPUDescriptorCaches.ts` 绝不在 `obtain()` 记 `firstUse`；`PreparedPipeline.ts` compute/render 两条错误路径补齐 `typeof mod.getCompilationInfo === "function"` 守卫；③ 将绕过队列、缺标签或跨 `await`/`setTimeout` 丢 scope 的生产路径统一纳入 `PipelineCompilationQueue` 并连成真实多级 DAG（`NativeExecutionBins`、`NativeSurface`、`ProceduralMaterialBaker`、`RefractiveCausticsPass` `Splat->Resolve`、`VirtualTextureFeedback`、`GiRenderer` 3 级 GI DAG、`GiSceneMaterials`、`AppearanceProgramRegistry`、`GpuNativeMaterialScene`、`LocalLightWorkGenerator`、`GeometryQueryCoverage`、`GeometryQueryWorkingSet` `initialize->reduce`、`RendererCore` 全生命周期里程碑与 `firstFullOpticalCompletedAtMs` / `backgroundDrainCompletedAtMs`）；④ `profile-s0.mjs` 删除 `frame+2` 假就绪判法，改为分别等待全材质、全光学与后台排空并实测稳态零包裹；`capture.mjs` 删除硬编码 `&gi=0`、接入 `gpu-lock.mjs` 并支持显式 `--geometry-mib`/`--width`/`--height`/`--render-scale`/`--gi` 与稳态零包裹核验。
  - **实测证据（GTX 1650 Ti，0 控制台/WebGPU 报错）**：
    - `tsc -p engine/tsconfig.json --noEmit` 0 错；`node tools/test-node.mjs --strict` 运行 `pipeline-compilation-concurrency` + `compute-pipeline-preparation` + `render-pipeline-preparation` **15/15 PASS**（含 K14 300 个 4 级依赖乱序 job、延迟首次 GPU `pass.setPipeline` 绑定、稳态零包裹负控与 `PreparedPipeline` 守卫）。
    - **Lab 1（Atrium 首次 prepare，`.local/validation/R1.01/atrium-cold-start-dag.json`）**：`339/339` 全集无截断（`nullPhase=0 / unknownCaller=0 / genericLabel=0`），`dag` `8,034 edges / maxDepth=4 / criticalPathMs=17,057.68 ms`，`activeWallUnionMs=39,839.48 ms` vs `serviceTimeSumMs=185,073.31 ms`；四里程碑独立（`firstCompleted=29.85 s` / `firstFullMaterial=29.85 s` / `firstFullOptical=32.61 s` / `backgroundDrain=44.44 s`）；`firstUseObserved=248 / unused=91`；稳态 20 帧 `steadyStateWrapDelta=0`。
    - **Lab 2（全栈 Bistro `1920×1080` `--geometry-mib=512` GI 开，`.local/validation/R1.01/bistro-fullstack-dag/capture.json`）**：`313/313` 全集无截断（`nullPhase=0 / unknownCaller=0 / genericLabel=0`），`dag` `8,299 edges / maxDepth=4 / criticalPathMs=19,459.78 ms`，`activeWallUnionMs=43,506.71 ms` vs `serviceTimeSumMs=184,792.02 ms`；四里程碑独立（`firstCompleted=22.42 s` / `firstFullMaterial=22.42 s` / `firstFullOptical=43.80 s` / `backgroundDrain=52.71 s`）；`firstUseObserved=207 / unused=106`；稳态 15 帧 `steadyStateWrapDelta=0`。
- **下一步（R1.02）**：基于 R1.01 实测暴露的未用/重复 PSO（Atrium 91 条 / Bistro 106 条，如 `gi_surface_cache_update_trace`、`SolidGlassRefraction/1/1/0/0`、`HybridRefl/shadeSdfAirFogCache`、`GI/screen probe world trace`、重复 `gi_surface_cache_step_burst_*`、`traverse_deep_bvh_fallback` 等），按 Runbook R1.02 实施「按实际消费编译」。
- 近期已闭环提交：R0.18 返工（`68bd534a3`）、R0.19 一期（`d676cf5ec`）、R0.20 初版（`8d419feaf`）、R0.19 返工二期（`b6ff1e131`）、中庭 396 返工（`3c6ff710c`）、R0.20 旗舰收口（`3544521e7`），本提交为 R1.01 记录真正首用 DAG。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts` 的 2 处并行 hunk、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
