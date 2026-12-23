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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.02，推进至 R2.03）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.03](design/eengine-universal-runbook.md#r203) | READY | R2.02（R0、R1 全阶段 + R2.01–R2.02 有限栈最近命中闭合） | `engine typecheck` 0 错；L0 5 项点名严格单测 30/30 PASS（含 `U:gi-scene-query-stack` 新增 `QueryHeader` 守恒、LIFO 溢出栈与 `:3139` 契约）；真机 GTX 1650 Ti K08 Lab（`r202-finite-stack-closest-hit.json`、`7.45 s`，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`，`console=2`：1×403 + 1×`powerPreference`）：13,774 三角 / 330 簇跨 3 页（`[0..2]`）在 `stackDepth=1`（8 波、`wave0Continued=80 / spill=358`）、`stackDepth=2`（4 波、`wave0Continued=66 / spill=273`）与 `stack1-uncached`（3 波、`wave0Continued=70 / spill=188`）下每波严格守恒（`count==resolved+continued+explicitUnresolved`）且 92/92 射线与 CPU 穷举 0 错配（近面在后页胜出，0 CPU 往返同帧闭合）；`maxWaves=1` 与 `spill=0` 负控均显式报 `UNKNOWN`（0 误定远面、0 假天空）；内联 `:3139` `rfr_trace_ray(stack=1)` / Core8 / Shadow 0 误定 0 假天空；`gi-b1-exact-leaf` / `gi-b1-scene-query` / `r201-world-scene-query` 回归全过 | 按 Runbook R2.03 启动冷页解码隔离（门 X）：读 `ScenePublication.ts`、`GiSceneLease.ts`、`gi_cwbvh8.ts` 推演并按冷率做实机工作集与转换成本测量 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.02（有限栈最近命中 · 门 C）已完成源码重构、L0 严格单测与真机 K08 窄栈多页验证**：
  - **核心实现（`QueryHeader` 多波无损溢出栈 + 删 `gi_cwbvh8.ts:3139` 有候选且 `truncated` 直接定案 + 修复 4 处内联阴影消费者把未决当亮）**：
    1. **新建规范查询队列 ABI `engine/src/gpu/QueryQueueAbi.ts`**：落地 §5.1 `QueryHeader`（64 B / 16 u32：`kind / layoutEpoch / base / count / capacity / continuationBase / argsOffset / overflow` + 互斥守恒计数 `resolved / continued / explicitUnresolved` + `spillUsed / spillCapacity / waveIndex / maxWaves / flags`）、64 B `QueryContinuationItem`（保留 `requestId`、`bestT`、候选身份、待访区间 `[near, min(worldBoxY, bestT)]`、TLAS bitstack、BLAS `nodeGroup / triGroup / spillHead`）与 8 B `QuerySpillEntry` 链表池，提供 CPU 解码与严格波次守恒核验 `verifyQueryWaveConservation`。
    2. **多波有限栈溢出续算（`gi_cwbvh8.ts`、`GiSceneQuery.ts`）**：`giCwbvh8TraceWgsl` 拆分为 `gi_cwbvh8_trace`（Wave 0）与 `gi_cwbvh8_trace_continue`（Waves `1..maxWaves-1`），LDS 满栈时经 `gi_try_spill_and_yield` 按 LIFO 链入全局 `spillPool` 并原子写入下一波 ping-pong 间接派发参数（单 pass 内 `dispatchWorkgroupsIndirect` 同帧闭合、0 CPU 往返、常规 `stackDepth=16` 无溢出时后续波 0 workgroups 零成本）；`GiSceneQuery.encode` 用 `command.allocateStagingSlice` 初始化 `QueryHeader` 与双缓冲 indirect args 避免同命令多调用覆写竞争，并支持可选 `GiSceneQueryStackOptions`（K08 窄栈与负控溢出覆写）。
    3. **删除 `gi_cwbvh8.ts:3139`（现 `rfr_trace_ray`）有候选且 `truncated` 直接定案与阴影静默丢弃**：`rfr_trace_ray` 与 `rfr_trace_with_alpha_candidate` 在全部 5 处截断/满栈/步限点保守记录 `unresT = min(unresT, tMin / bBounds.x)`，仅当 `bestT < unresT` 时允许定案，否则既不误定远面也不伪造 `escaped = true`；`gi_cwbvh8_shadow_trace` 满栈与超步限全部置 `GI_CWBVH8_SHADOW_UNKNOWN`；`gi_surface_cache_cwbvh8.ts`、`gi_screen_probe.ts`、`refl_hit_light.ts` 4 处阴影分支由 `!hit.hit` 改为 `hit.escaped`，杜绝未决射线当作可见/天空。
  - **实测证据（GTX 1650 Ti，Gate C，不改变常规无溢出像素数学）**：
    - **L0 点名严格单测（5 文件 30/30 PASS，`1 s`）**：`gi-scene-query-stack`（含新增 `QueryHeader` 守恒正负控、CPU LIFO 溢出栈近面测试与 WGSL 契约）、`card-h-m5-cwbvh8-vbao`、`card-h-m7-hybrid-reflections`、`gi-scene-lease-recovery`、`card-i-m6-media-glass`。
    - **R2.02 真机 K08 Lab（`.local/validation/R2.02/r202-finite-stack-closest-hit.json`，`7.45 s`，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`，如实记录 `console=2`：1×宿主 `/favicon.ico` 403 + 1×Windows `powerPreference` 告警）**：13,774 三角 / 330 簇跨越 3 张真实 256 KiB 页（`pageIdSpan=[0,2]`、`nearHitPages=[1]`、`farHitPages=[2]`），92 条射线（含 48 条穿 6 层前伸诱饵包围盒直击后页近面、16 条远面、8 条背面、8 条 `tMin` 跳过近面、8 条天空、4 条非法射线）：
      - 正控：`stackDepth=16`（1 波、`wave0Continued=0`）、`stackDepth=2`（4 波、`wave0Continued=66 / spillUsed=273`）、`stackDepth=1`（8 波、`wave0Continued=80 / spillUsed=358`）与 `stack1-uncached`（3 波、`wave0Continued=70 / spillUsed=188`）全部 `conservationValid=true`（`resolved=88 / explicitUnresolved=4 / overflow=0`）且与 CPU 穷举 0 错配（`maxDistErr < 2e-4`）。
      - 负控：`maxWaves=1`（`explicitUnresolved=84`）与 `maxSpillCapacity=0`（`overflow=292 / explicitUnresolved=84`）均守恒成立，**0 误定远面诱饵、0 假天空**。
      - 内联 Part C：`rfr_trace_ray(stackDepth=1)`（`inlineUnresolved=48 / inlineFalseFarHits=0 / inlineFalseSky=0`）、Core8 `rfr_trace_with_alpha_candidate(stackDepth=1)`（`core8Unresolved=48 / core8FalseFarHits=0 / core8FalseSky=0`）、`gi_cwbvh8_shadow_trace(blasSteps=1)`（`shadowUnknownCount=48`）。
    - **真机回归（3/3 PASS，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`）**：`gi-b1-exact-leaf`（`7.0 s`、`console=2`）、`gi-b1-scene-query`（`5.8 s`、`console=2`）、`r201-world-scene-query`（`25.7 s`、`console=4`，均为 1×403 + N×`powerPreference`）。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）本卡未触碰，完整保留。
