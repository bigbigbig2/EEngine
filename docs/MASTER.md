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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.04，推进至 R2.05）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.05](design/eengine-universal-runbook.md#r205) | READY | R2.04（R0、R1 全阶段 + R2.01–R2.04，其中 R2.03 门 X 诚实否决） | L0 点名 5 文件 38/38 PASS；6 项真机 GPU 正确性 Oracle 全过（`view-geometry-precull`、`view-geometry-coverage`、`view-geometry-cluster-recovery`、`native-execution-bins`、`separate-translucency-vsm`、`native-temporal-identity`，全部 `gpuErrors=0 / pageErrors=0 / failedRequests=0`）；Atrium K12 三环运动 `1920×1080` `scale=0.67` 五腿串行 ABBA（`r204-k12-abba.json`，`A0->A1->B1->B2->A2`，每腿 `pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]，21/21 基线文件隔离验证）：`slotUpdatesPerFrame=3.0000`（3 个旋转环每帧全视图只更新 1 次、`384 B/f`），非光栅视图死 `transparent` 子执行清零（`245` 次数 `6 -> 4`），`245` 均值 **`0.4136 -> 0.1692 ms`（`-0.2444 ms / -59.10%`，95% CI `[-0.2568, -0.2321]`，`20.4×` A/A 噪声 `0.0114 ms`）**，`245+247+248` 均值 **`1.4249 -> 1.2039 ms`（`-0.2210 ms / -15.51%`，95% CI `[-0.2676, -0.1745]`，`25.3×` A/A 噪声 `0.0069 ms`）**，整帧 `commandMs` `57.7248 -> 57.3942 ms`（`-0.3305 ms / -0.57%`，两对均负 `-0.2712 / -0.3898 ms`，A/A 噪声 `0.2889 ms`，帧级 95% CI `[-0.8135, +0.1525]`）；视觉自审三环/阴影/玻璃轮廓无偏，热图低频块与基线 A1↔A2 GI 随机噪声（`meanAbsRgb=3.48 / ssim=0.9752`）同量级（A↔B `meanAbsRgb=3.76 / ssim=0.9740`） | 按 Runbook R2.05 启动短树与静态胜者复用（门 X）：读 `ViewGeometryExecution.ts:1171`（注意保护并行 hunks）、`NativeExecutionBins.ts`、`NativeSurface.ts` 与 `C:native-execution-bins`，完成源码推演后再做实测评估 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.04（一次世界变化发布 · 门 P）已完成实现、全套 L0/GPU 正确性验证、Atrium K12 串行 ABBA 与视觉自审**：
  - **架构收口**：
    1. 在 `GpuFrameInstanceAbi.ts` 新增 64 B `EEngineWorldInstanceBounds` 与无分配单遍 `packWorldDerivedInstanceSlot`（严格 WGSL 守卫：`2^-19` AABB、`2^-20` 球/Gershgorin 半径），并在 `GpuScene.ts` 惰性发布世界级 `hotInstances`（64 B）与 `worldBounds`（64 B）；每次 `InstanceDelta` 仅按变更/移除物理槽位增量写一次，同帧其余视角 `O(1)` 复用（`flushedSlots = 0`），支持 `aborted` CPU 镜像回滚与 `grow()`/`destroy()` 锁步管理，零视角消费时 `0 B` 分配。
    2. 在 `view_geometry_cull.ts` 彻底删除每视图 160 B `EEngineInstanceRecord` 读取、mat4 世界 AABB 变换、`hierarchy_transform_sphere` 双球变换与 `prepare_snapshot_dispatch`/`patchMode`；在 `view_geometry_instances.ts` 改为仅在主视图不透明链增量刷新变更槽位的 `rev_table`（静止帧 0 dispatch）；在 `ViewGeometryExecution.ts` 修复非光栅视图（方向/局部 VSM 与降水）错误构建并每帧执行 `this.transparent` 的缺陷（消除每帧 2–3 次无效 `245` pass），并以 `changesSince` 在纯变换更新时跳过 CPU `O(N)` `#planInputs` 扫描。
    3. 保持每 view 独立的 frustum、SSE、写域与每帧 `refs.control.generation`，同时通过 `worldHotInstanceGeneration` 为全部 7 处消费者（`view_geometry_selection`、`view_geometry_route`、`native_execution_bins`、`native_surface`、`micro_vis_attr`、`local_light_work`、`render_debug_view`、`vsm_geometry`）校验世界实例代，零破坏独立单测夹具。
  - **实测证据（GTX 1650 Ti，`.local/validation/R2.04/`）**：
    - L0 5 项点名严格测试 38/38 PASS（`1 s`）；6 项真机正确性 Oracle（`view-geometry-precull`、`view-geometry-coverage`、`view-geometry-cluster-recovery`、`native-execution-bins`、`separate-translucency-vsm`、`native-temporal-identity`）全部 PASS（`gpuErrors=0 / pageErrors=0 / failedRequests=0`）；另如实记录 `local-vsm` Gate 2 预存 1 页 Halton 边界抖动与 `vsm-local-invalidation` gutter 失败（转 R2.06/R2.09 排查）、`geometry-shadow-view` 预存旧 forward 钩子不适配默认 deferred opaque。
    - Atrium K12 三环运动五腿串行 ABBA（`r204-k12-abba.json`，`1920×1080 scale=0.67 fixedExposure=1`，每腿 `pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]）：`slotUpdatesPerFrame = 3.0000`（`384 B/f`）；`245` 次数 `6 -> 4`，均值 **`0.4136 -> 0.1692 ms`（`-59.10%`，95% CI `[-0.2568, -0.2321]`，`noiseAA=0.0114 ms`）**；`245+247+248` **`1.4249 -> 1.2039 ms`（`-15.51%`，95% CI `[-0.2676, -0.1745]`，`noiseAA=0.0069 ms`）**；`247` `0.8462 -> 0.8711 ms`（95% CI `[-0.0172, +0.0669]`，噪声内）；整帧 `commandMs` `57.7248 -> 57.3942 ms`（`-0.3305 ms / -0.57%`，两对均负 `-0.2712 / -0.3898 ms`，`noiseAA=0.2889 ms`，帧级 95% CI `[-0.8135, +0.1525]`）。
    - 视觉自审（`atrium-r204-{baseline,new,diff-heat8x,worst-crop4x,rings-crop4x}.png` 与 A1↔A2 对照 `atrium-r204-gi-aa-heat8x.png`）：三环轮廓、背墙/吊环阴影与透明玻璃块无偏差；热图在右下方夹层墙面、柱面与水面倒影出现低频亮块（A↔B `meanAbsRgb=3.7584 / p95=14 / p99=41 / ssim=0.9740`），实测证实与基线 `73ac6318f` 自身 A1↔A2 跨启 GI 随机辐射度缓存噪声完全同构同量级（`meanAbsRgb=3.4811 / p95=14 / p99=28 / ssim=0.9752`，因异步冷启暂停帧号 `51` vs `39` 不同），如实记录不宣称静态零差。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）已通过分 hunk 精确暂存完整保留在工作树未暂存区。
