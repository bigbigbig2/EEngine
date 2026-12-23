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

**R0 阶段与 R1.01–R1.02（记录真正首用 DAG、按实际消费编译）已全部实测收口并独立提交，现推进至 R1.03（削掉遍历入口的无关展开）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.03](design/eengine-universal-runbook.md#r103) | READY | R1.02（含 R0 全部闭合与返工） | `C:compute-pipeline-preparation` + `C:render-pipeline-preparation` + 7 项 GI/反射/队列单测（59/59 PASS）；实机 Atrium `1920×1080`：`339->286` PSO、`unused 91->43`、`serviceTimeSumMs 185.07->125.09 s (-32.4%)`、`activeWallUnionMs 39.84->23.93 s (-39.9%)`、`backgroundDrain 44.44->28.38 s (-36.1%)`、8 项热切换全通（0 错）；全栈 Bistro `--geometry-mib=512` GI 开：`313->257` PSO、`unused 106->57`、`unusedServiceMs 68.03->17.58 s (-74.2%)`、`serviceTimeSumMs 184.79->122.09 s (-33.9%)`、`activeWallUnionMs 43.51->31.24 s (-28.2%)`、`backgroundDrain 52.71->39.23 s (-25.6%)`（0 错） | 按 Runbook R1.03 & §11.4 裁剪 `ViewGeometryExecution.ts` 与 `view_geometry_selection.ts` 中 `traverse_level1_bvh` 的无关 root 与投影特化，删重复 WGSL 生成树（注意保留 `ViewGeometryExecution.ts` 已有并行改动） |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.02（按实际消费编译）已按 Runbook 与 §5.2/§11.4 完成实现、实测并收口**：
  - **核心实现**：① **GI 世界追踪按实际查询容量收敛**：`GiSceneQuery.ts` 拆分 `refit` / `fastTop` / `lbvh` / `cachedTrace` / `sortedTrace` 与分 bank 编译，`create` 按实际 `canCache` 与 `useLbvh` 仅编当场消费的管线，移除预热阶段的盲编 `sort`/`traceCachedSorted`/对立路径；`GiSceneLease.ts` 提供基于 `GiSceneQuery` 精确字节上限的 `estimateProductsFitGiInlineCache` 与 `predictedInlineCache`；`GiSurfaceCache.ts` 删除 `compileLegacyUpdate` 中 2 份重复 `step_burst_*` 并改为首次离散步按需编译，删除 `:996`/`:1097` 无条件后台 `ensureLegacyVariant` 孪生编译；`GiScreenProbes.ts` 删除 `:599` 无条件后台 `sdf-fallback` 孪生编译，`isReadyFor` 校验实际选中的 `cwbvh8`/`sdf` 世界追踪路径防止热切换缺 PSO；`GiRenderer.ts` 按真实几何 bank 数、太阳阴影状态与查询容量推导 `worldMode`（巨型场景 `deferred` 等精切确认后再仅编实达路径）。② **反射、玻璃、延迟光照、表面与 Bloom 门控**：`HybridReflectionsRuntime.ts` 修正 `:1808` 不再因 HitLight 自身编译中而误触 `shadeSdf*`，按真实 `bankCount`/`hasSurfaceCache`/`hasCoat`/阴影类型准备；`SolidGlassRefractionPass.ts` 在 GI 预热期复用已就绪或在编的 `1/1/0/1`（绑定中性 SHaRC 缓冲 + `hasSharc=false`）消除 `6.2 s` 抛弃式 `1/1/0/0`，`RendererCore.ts` 移除玻璃与 `SharedShadowVolume` 对立后台预编；`OpaqueDeferredLightingPass.ts` 删除 3 组对立后台 `env-gi`、后台未阴影 `DetDirect`、禁用态 `localContactShadows`（`local/1/1/0/0`）与阴影开时的 `local/0/0/0/0` 预编，按真实 `aoMode`（如 `directional` `3:4:0`）一次编准 VBAO，按 `LightDatabase.ts` 一致的活跃光/折叠 `ambientFill` 口径精确门控 `MegaLightsV2 DetDirect`/`ShadeLitStoch`/`LocalVSM`/`LocalLightWork`；`NativeSurface.ts` 透传 `hasDeferredExtended`/`hasDeferredCoat`/`hasDeferredTranslucency` 并按实际风动/MicroVis 门控 `MicroVisAttrInterpolate (4:1)`；`BloomPass.ts` 在关闭态跳过 `lens feature`/`lens flare` 并在热开时异步自愈；`FrameProgram.ts` 导出 `deriveFrameProgramPipelineDemand` 统一声明消费面。
  - **实测证据（GTX 1650 Ti，0 控制台/WebGPU 报错）**：
    - `tsc -p engine/tsconfig.json --noEmit` 0 错；`node tools/test-node.mjs --strict` 运行 `compute-pipeline-preparation`（含 5 条新增 R1.02 契约）、`render-pipeline-preparation`、`pipeline-compilation-concurrency` 及 6 项 GI/反射单测共 **59/59 PASS（1 s）**。
    - **Lab 1（Atrium `1920×1080` 冷启动 DAG + 8 项热切换 + 视觉自审，`.local/validation/R1.02/atrium-r102-full.json` & `atrium-r102{,-glass-4x}.png`）**：较 R1.01 基线 `totalEnqueued` `339 -> 286`（`-53`），`unused` `91 -> 43`（`-48 / -52.7%`），`serviceTimeSumMs` `185.07 -> 125.09 s`（**-60.0 s / -32.4%**），`activeWallUnionMs` `39.84 -> 23.93 s`（**-15.9 s / -39.9%**），`firstCompleted` `29.85 -> 26.66 s`（`-3.2 s`），`firstFullOptical` `32.61 -> 27.97 s`（`-4.6 s`），`backgroundDrain` `44.44 -> 28.38 s`（**-16.1 s / -36.1%**），稳态 20 帧 `steadyStateWrapDelta=0`；8 项热切换（`renderScale 0.67↔1.0`、`heightFog`、`sssr`、`clouds`）全通（0 错，`pacingP50=13.89 ms`）；原图与 4× 玻璃折射裁片目视自审通过。
    - **Lab 2（全栈 Bistro `1920×1080` `--geometry-mib=512` GI 开，`.local/validation/R1.02/bistro-r102-dag/{capture,analysis}.json`）**：较 R1.01 基线 `errors` `19 -> 0`，`totalEnqueued` `313 -> 257`（`-56`），`unused` `106 -> 57`（`-49 / -46.2%`），`unusedServiceMs` `68.03 -> 17.58 s`（**-50.5 s / -74.2%**），`serviceTimeSumMs` `184.79 -> 122.09 s`（**-62.7 s / -33.9%**），`activeWallUnionMs` `43.51 -> 31.24 s`（**-12.3 s / -28.2%**），`firstCompleted` `22.42 -> 20.58 s`（`-1.8 s`），`firstFullOptical` `43.80 -> 39.44 s`（`-4.4 s`），`backgroundDrain` `52.71 -> 39.23 s`（**-13.5 s / -25.6%**），`criticalPathMs` `19.46 -> 15.59 s`（`-3.9 s`），`steadyStateWrapDelta=0`。两场景剩余头号未用项均为 `Geometry/traverse_deep_bvh_fallback`（`2.57–3.14 s`），直交 **R1.03** 处理。
- **下一步（R1.03）**：按 Runbook R1.03 & §11.4 削掉 `ViewGeometryExecution.ts` 与 `view_geometry_selection.ts` 遍历入口的无关展开与重复 WGSL 生成树（注意保留 `ViewGeometryExecution.ts` 现有并行改动）。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01 记录真正首用 DAG（`9919cd8e5`），本提交为 R1.02 按实际消费编译。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts` 的 2 处并行 hunk、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
