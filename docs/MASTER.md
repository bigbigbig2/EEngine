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

**R0 阶段与 R1 全阶段（R1.01–R1.10 及 R1 阶段末集中 L2 复核）已全部实测收口并独立提交，现推进至 R2.01（待用户新授权后启动，暂不进入 R2）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.01](design/eengine-universal-runbook.md#r201) | READY | R1.10（R0、R1.01–R1.10 全阶段闭合，含 R1 阶段末集中 L2 复核） | `engine typecheck` 0 错；`engine/src/render/` 裸 `.queue.submit(` 归零；L0 5 项点名测试 28/28 PASS（`C:renderer-submission-count`、`U:frame-scratch-retirement`、`C:submission-fence`、`U:gpu-queue-evidence`、`U:r110-runtime-submissions`）；真机 GTX 1650 Ti Lab（`r110-runtime-submissions.json`）：同帧扩容 `4->8` + 8 层不同颜色真实 `bc7-rgba-unorm` 图集严格 1 coordinator submit/帧、延迟 fence 7 份旧资源（`415,120 B`）不早退后归零、8 层 mip 0 / mip 2 最大误差 `0.0000`、曝光诊断关闭 0 copy/map、帧尾环 0 额外 submit、独立 4 层 BC7 工具 1 次 `tool` 提交；`sky-radiometry` / `r108-foliage-coverage` 全绿；R1 阶段末 L2 中庭（`276/276` 无截断、`baker=0 / transcoder=0`、cooked `4.42 MiB`、66/66 单提交、8 热切换全收敛、`consoleErrors=[]`）与 Bistro 流送包（`255/255` 无截断、`baker=0 / transcoder=0`、流送 `137.62 MiB`、516/516 单提交、如实记 16 条动态流送取消 `.oepack` `net::ERR_ABORTED`，0 `pageerror`/`console error`/`GPU error`） | R1 已全部闭合并止步于此；待用户明确授权后按 Runbook R2.01 启动 R2 阶段施工 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R0 闭合与 R1 逐卡施工及本地提交，已全部完成；不推送、不跑全库、不自动进入 R2。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.10（运行时提交归一）与 R1 阶段末集中 L2 复核已按 Runbook 与 §11.2 完成实测并正式闭合 R1**：
  - **R1.10 核心实现（`engine/src/render/` 下所有裸 `.queue.submit(` 全部清零，帧内 copy 走独立 staging slice，工具/诊断独立事务显式分类）**：
    1. **独立 Staging Slice、延迟 Fence 退役与分类归账（`GPUCommandContext.ts`、`GpuQueueEvidence.ts`、`GraphicsContext.ts`、`GpuRenderWorld.ts`、`EmptySceneFrame.ts`）**：新增 `GPUCommandContext.allocateStagingSlice(data, alignment, hintTotalBytes)` 基于 `GPUStagingBufferAllocator` 分配互不重叠的对齐子切片（随提交 fence 保留、中止即回收）与 `retireAfterGpuDone`；在 `GpuQueueEvidence.ts` 注册 6 项 Impostor/Radiometry `tool` 与 `debug-readback` 所有者标签并新增 `submitsByKind` 分账；在 `GraphicsContext.encodeFrameMaintenance(command)` 中排水 `pendingFrameUploads`（中止自动恢复）并执行 `impostorAtlas.prepareFrame(command)`；`GpuRenderWorld.ts:323` 与 `EmptySceneFrame.ts:104` 透传帧 `command`。
    2. **Impostor 图集事务化扩容与批量独立切片上传（`OctahedralImpostorAtlas.ts`、`OctahedralImpostorBaker.ts`、`RendererCore.ts`、`index.ts`）**：`ensureLayerCapacity`/`growArrays`/`registerLayer`/`updateLayerMeta`/`syncGeometryLayerMapping`/`rebuildCanopyVolumeBuffer` 全部支持 `GPUCommandContext`（帧内零私交、按 `chainFence` 同时等待前序在途帧 fence 与当前提交 fence 才销毁旧纹理/缓冲并同步扣减 `ResourceAccounting` 句柄、中止自动回滚至旧活代而不破坏旧引用）；`uploadPrebakedOctahedralImpostors` 删除 BC7 逐层私交，所有平面与体素/UBO 经独立 staging slice + `copyBufferToTexture`/`copyBufferToBuffer` 在单一编码器顺序执行，支持 `{ command }`、`{ deferToFrame: true }`（帧内 1 coordinator submit）与独立 `tool` 分块提交（≤64 MiB 封顶，常规批严格 1 次 `tool` 提交）；`bakeOctahedralImpostor` 与 `readbackOctahedralImpostorMip0` 统一走 `submitGpuCommands` 分类。
    3. **曝光诊断关闭态零开销与帧尾异步环（`GpuRadiometryPass.ts`、`RendererCore.ts`）**：默认关闭态零 `MAP_READ` 缓冲分配、零 `copyBufferToBuffer`、零 `mapAsync`、零 `readbackBytes`；新增 `requestFrameDiagnostics()`、`setDiagnosticsRingEnabled(enabled)` 与 `readDiagnostics(command)` 挂接 `command.onBeforeFinish` 复写至 coordinator 单次提交（零额外 submit、计入帧诊断与 `recordGpuReadback`）；独立 one-shot `readDiagnostics()` 归类 `"GpuRadiometryPass/read-diagnostics"`（`debug-readback`）。
  - **R1.10 实测证据（GTX 1650 Ti）**：
    - **L0 严格单测**：`npm --prefix engine run typecheck` 0 错；5 项点名测试 **28/28 PASS**（`C:renderer-submission-count` 同步修齐陈旧夹具并从 `tools/test-node-known-failures.json` 移除 2 条已修复项、`U:frame-scratch-retirement`、`C:submission-fence`、`U:gpu-queue-evidence`、`U:r110-runtime-submissions`）。
    - **R1.10 真机 Lab（`.local/validation/R1.10/r110-runtime-submissions.json`，`9.34 s`，`gpuErrors=[] / scopedGpuErrors=[] / pageErrors=[] / failedRequests=[]`；`console` 含 1×静态宿主 `/favicon.ico` 403 与 3×Windows `powerPreference` 告警）**：同帧扩容 `4->8` + 分两帧上传 8 层不同颜色真实 `bc7-rgba-unorm` 图集严格 `1` submit/帧（`tool=0`），延迟 2 枚 fence 下 7 份旧资源（`415,120 B`）保持存活、释放后归零，8 层 mip 0/mip 2 硬件解压最大通道误差 **`0.0000`**；曝光诊断关闭 3 帧 `0` Radiometry copy/map（另见正常几何需求环 `"Geometry Page Demand readback 0/1/2"`），帧尾 `next-frame` 与异步环均 `0` 额外 submit（每帧 `32 B`），关环后恢复 0 copy/map，独立 one-shot 归类 `debug-readback +1`；独立 4 层 BC7 工具批量仅 `1` 次 `tool` 提交（`maxErr=0`）。
    - **真机回归 Oracle**：`sky-radiometry`（`2.97 s`，`gpuErrors=0 / pageErrors=0 / failedRequests=0`，`console` 1×403+1×`powerPreference`）与 `r108-foliage-coverage`（`21.6 s`，`gpuErrors=0 / pageErrors=0 / failedRequests=0`，`console` 1×403+5×`powerPreference`）全绿。
  - **R1 阶段末集中 L2 复核（GTX 1650 Ti，同机单腿未做串行 ABBA）**：
    - **中庭冷首屏与热切换（`.local/validation/R1.10/l2-atrium-full.json`、`.local/validation/R1.10/l2-atrium.png`）**：job DAG `276/276` 无截断（`failed=0 / nullPhase=0 / unknownCaller=0 / genericLabel=0 / edges=5,990 / depth=4 / criticalPath=9,713.1 ms`）、首可见 = 首材质 `23,588.2 ms`、首完整帧 `25,403.6 ms`、后台清空 `25,950.1 ms`、编译窗 `activeWallUnionMs=20,559.1 ms / serviceTimeSumMs=101,392.3 ms`、在线 bake **`bakerJobs=0 / transcoderJobs=0`**、帧提交 `66/66`（1.00 submit/帧，staging `uploadBytes=286,480 B / retiringBytes=0`）、cooked 离线网络 **`4,634,235 B`**（`36` 请求含 `31` 次 `206 Range`，0 失败；Vite 总 HTTP `1,288` 请求 `71,104,274 B`）、稳态 `steadyStateWrapDelta=0`、8 项热切换全收敛（`pacingP50=13.88 ms`，`gpu067=49.81 ms / gpu100=93.80 ms`，`scaleSavingsPct=46.9%`）、`consoleErrors={scale067:[], scale100:[]}`，原图目视自审通过。
    - **真实流送包 Bistro（`.local/validation/R1.10/l2-bistro-dag/{capture,analysis}.json`，`--geometry-mib=512`，GI 开）**：job DAG `255/255` 无截断（`failed=0 / nullPhase=0 / unknownCaller=0 / genericLabel=0 / edges=6,141 / depth=4 / criticalPath=12,082.2 ms`）、首可见 = 首材质 `22,225.6 ms`（4 材质程序编译窗 `2,524 ms`）、首完整帧 `36,150.2 ms`、后台清空 `40,780.2 ms`、编译窗 `activeWallUnionMs=29,195.8 ms / serviceTimeSumMs=114,946.3 ms`、在线 bake **`bakerJobs=0 / transcoderJobs=0`**、帧提交 `516/516`（staging `uploadBytes=97,176 B / retiringBytes=0`）、流送资产网络 **`144,305,349 B`**（`6,479` 请求含 `6,220` 次 `206 Range`，Vite 总 HTTP `8,022` 请求 `222,064,273 B`，`failedStatus=[]`）、稳态 `steadyStateWrapDelta=0`；**如实记录 `capture.errors = 16`**，全为动态流送主动取消 `.oepack` 分片的 `requestfailed: net::ERR_ABORTED`（0 `pageerror` / `console error` / `crash` / `GPU error`）。
- **R1 全阶段已闭合提交清单**：R0.20 旗舰收口（`3544521e7`）、R1.01（`9919cd8e5`）、R1.02（`6636e72eb`）、R1.03（`a17784314` + `691c55776`）、R1.04（`cbe3bab70`）、R1.05（`f7822aba2`）、R1.06（`f4ea50f63`）、R1.07（`c86975cde`）、R1.08（`45ecf55ed`）、R1.09（`d5af81fd1`），本提交闭合 R1.10 与 R1 阶段（全部 10 卡收据 `.local/validation/R1.01`–`R1.10` 齐全）。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts` 2 处、`ViewGeometryExecution.ts`、`RendererCore.ts` 2 处并行 hunks —— 本卡仅精确暂存 `RendererCore.ts` 4 处独立 R1.10 hunks、`FrameProgramLowering.ts` 4 处并行 hunks）与全部未追踪用户文件均完整保留未污染。
