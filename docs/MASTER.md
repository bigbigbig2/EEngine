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

**R0 阶段与 R1.01–R1.04（记录真正首用 DAG、按实际消费编译、削掉遍历入口的无关展开、压缩 SHaRC 调用树）已全部实测收口并独立提交，现推进至 R1.05（玻璃共用段积分入口）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.05](design/eengine-universal-runbook.md#r105) | READY | R1.04（含 R0、R1.01–R1.04） | `U:gi-surface-cache-key` + 3 项 GI 单测（28/28 PASS）；K14 单模块 fresh DXC：`gi_sc_split_shade 4,982.8 -> 1,265.7 ms (-74.6%)`、`gi_surface_cache_update_trace 6,253.9 -> 3,342.7 ms (-46.6%)`、`worldTrace 2,671.3 -> 2,359.4 ms (-11.7%)`、5 核合计 `18,133.8 -> 11,288.1 ms (-37.8%)`；真机 48 组位级等价对账（含三路碰撞+Tombstone、CLAIMING 让步、±1 跨 LOD、miss 诞生与动态分支）`stagingDiffs=0 / keyDiffs=0 / lifeDiffs=0 / gpuErrors=0`；Atrium `1920×1080`：`gi_sc_split_shade 7,648.6 -> 3,218.6 ms (-57.9%)`、`dagCriticalPathMs 13,595.9 -> 9,014.2 ms (-33.7%)`、`firstFullMaterial 21.58 -> 20.80 s`、`activeWallUnion 18.86 -> 18.20 s`、`serviceTimeSum 96.41 -> 93.82 s`、`241/326/372` 单腿未见回退（未做串行 ABBA）、GI scratch `0 B` 增量；全栈 Bistro `--geometry-mib=512`：`gi_surface_cache_update_trace 10,586.9 -> 8,483.1 ms (-19.9%)`、`dag.criticalPathMs 13,490.9 -> 11,451.4 ms (-15.1%)`、`gi-world serviceTimeSum 49,922 -> 48,427 ms`（注：`capture.json` 含 `errors: 4`，均为 `.oepack` 分片 `requestfailed: net::ERR_ABORTED`，`failed=0`） | 按 Runbook R1.05 & §11.4 压缩 `SolidGlassRefractionPass.ts` 与 `solid_glass_refraction.ts` 的玻璃介质 helper（当前 Atrium #1 最慢 PSO 为 `SolidGlassRefraction/1/1/0/1 7,255.5 ms`），复用同一段积分调用树、删重复 Fog×缓存调用且不关雾 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.04（压缩 SHaRC 调用树）已按 Runbook 与 §11.4 完成实现、实测并收口**：
  - **核心实现（`0 B` 新增中间流量/scratch，逐 key/权重/generation 位级等价）**：① **`gi_surface_cache.ts`**：抽取无中心重复查询、无 `sunSpec` 的共享 2×2 共面双线性辅助函数 `gi_world_radiance_bilinear_only`；将 `gi_surface_cache_update_trace` 中 5 处 SHaRC 反弹查询（`bilinear_lookup`、`bounce`×2、`ex`、`lookup`）合并为单次循环 `gi_world_radiance_core` + 1× `gi_world_radiance_bilinear_only`；拆分 `gi_surface_cache_pick_local_light_ray`（供 `eval_local_light_cell` 与 `update_trace` 共用，无重复 RIS 代码），使 `update_trace` 的太阳阴影与局部光阴影共享单一 `gi_world_trace_occluded` 调用点。② **`gi_surface_cache_cwbvh8.ts`**：将 `gi_sc_split_shade` 中 6 处 SHaRC 查询（`bounce`、`ex`、3× `bilinear_lookup`、冗余 `ex(indP, indN, 0u)`）、2 处 `gi_world_irradiance` 与 2 处 `gi_environment` 合并为每条反弹射线唯一共享调度位（1× `core`、1× `bilinear_only`、1× `irradiance`、1× `gi_environment`）。③ **K14 止损与编译器实证**：实测证伪了 4 项负优化方案并全部剔除——动态 `probeLimit` 守卫（`+44~217 ms`）、`eval_slot_sun_spec` 内嵌套循环（`+647~936 ms`）、多早退 `resolve_ready_slot`（`screenResolve +1.5~2.4 s`）、`gi_world_irradiance` 外套循环引起 4 层嵌套（`worldTrace +1.80 s`），以及 `gi_screen_probe_world_shade_cwbvh8` 删动态 `probe_ex(..., 0, 0u)` / 合并 `wantIrr` 触发 LLVM/DXC 单调用点强制内联（`worldShade 2.81 -> 4.27~5.37 s`），故 `gi_screen_probe.ts` 保留干净基线 CFG。
  - **实测证据（GTX 1650 Ti）**：
    - **L0 单测/契约**：`tsc --noEmit` 0 错；`node tools/test-node.mjs --strict` 运行 `gi-surface-cache-key`（含 R1.04 调用树单调度位结构契约）、`gi-g5-architecture`、`gi-rigorous-overhaul`、`gi-screen-probe` 共 **28/28 PASS（0 s）**。
    - **K14 单模块 fresh DXC 隔离**（`.local/validation/R1.04/{k14-sharc-final,k14-sharc-prod}.json`，`--disable-gpu-shader-disk-cache`，含预热与重复验证，0 compile / uncaptured errors）：`gi_sc_split_shade` `4,982.8 -> 1,265.7 ms`（**-74.6% / -3.72 s**，重测 `1,247.8 ms`）、`gi_surface_cache_update_trace` `6,253.9 -> 3,342.7 ms`（**-46.6% / -2.91 s**）、`gi_screen_probe_world_trace` `2,671.3 -> 2,359.4 ms`（**-11.7%**）、`worldShade` `2,808.6 -> 2,881.4 ms`（`+2.6%` 噪声内，重测 `2,850.9 ms`）、`screenResolve` `1,417.2 -> 1,438.9 ms`（`+1.5%`）；5 核合计 `18,133.8 -> 11,288.1 ms`（**-37.8% / -6.85 s**）。
    - **真机位级等价与 SHaRC Oracle**：① 专测 `.local/validation/R1.04/sharc-bit-exact-equiv.json` 在真机同构 262,144-slot SHaRC 表上运行 R1.03 基线与 R1.04 生产 `gi_sc_split_shade`，覆盖 12 场景（直命中、三路碰撞+中段 Tombstone、CLAIMING 让步、±1 跨 LOD、miss 诞生 `STATE_NEW`、`wallShifted`、动态 bilinear/irradiance/sky/revertDynShading、天空命中）× 4 组标志 = 48 组子例，逐字比对 `staging`、`keys`（含 active bitset）与 `life`（含 state/generation/QUERIED/DIRECT）：**`stagingDiffs = 0 / keyDiffs = 0 / lifeDiffs = 0 / gpuErrors = 0`**（`default_prod`/`no_queue_fix`/`revert_dyn_shading` `10/12` 有效、`revert_energy` `9/12` 有效）。② 如实记录辅助现有 Oracle 预存状态：`gi-card-c-cache-recovery.json` 中 C1（SHaRC 4 族查找/碰撞/Tombstone/CLAIMING/128-bit 身份）、C4、C5 全过（`gpuErrors: []`），在非本卡范围的预存 C6 断言（`C6: MASK coverage route evaluated emission.w == 2.0: 0 !== 2`）失败；`gi-surface-cache.json` 为 G1 World-SDF 夹具，在 CWBVH-8 默认态未烘焙 SDF 导致 `gi_world_trace` 全返回 `unknowns=1024`（未进入 `gi_world_radiance`）。
    - **Lab 1（Atrium `1920×1080` + 视觉自审，`.local/validation/R1.04/atrium-r104{,-full.json,.png,-diff-heat.png,-crop4x.png}`，`consoleErrors: {scale067:[], scale100:[]}`）**：较 R1.03 基线 `GI/surface cache gi_sc_split_shade` `7,648.6 -> 3,218.6 ms`（**-57.9% / -4.43 s / 2.38×**）、`GI/screen probe world shade CWBVH-8` `4,359.4 -> 4,281.8 ms`、`dagCriticalPathMs` `13,595.9 -> 9,014.2 ms`（**-4.58 s / -33.7%**）、`firstFullMaterial` `21,581.2 -> 20,797.7 ms`（`-783.5 ms`）、`firstFullOptical` `22,778.1 -> 22,094.8 ms`（`-683.3 ms`）、`backgroundDrain` `23,133.2 -> 22,437.7 ms`（`-695.5 ms`）、`activeWallUnionMs` `18,856.9 -> 18,204.6 ms`（`-652.3 ms`）、`serviceTimeSumMs` `96,411.4 -> 93,822.2 ms`（`-2.59 s`）、`steadyStateWrapDelta=0`、8 项热切换全通（`pacingP50=13.88 ms`）；GI scratch 增量 `0 B`。**运行时 GPU 单腿对照（未做串行 ABBA，不宣称运行时净降）**：`241`（`GI/screen probes fused`）`4.764 -> 4.770 ms`（`0.67×`）/ `8.095 -> 8.096 ms`（`1.0×`）、`326`（`GI/world cache update`）`0.000 -> 0.000 ms` / `3.818 -> 3.847 ms`、`372`（`Opaque deferred/GI half-res resolve`）`0.909 -> 0.910 ms` / `2.107 -> 2.109 ms`、`gpuSumP50Ms` `48.514 -> 48.318 ms` / `90.196 -> 89.790 ms`，单腿未见回退。**视觉自审**：原图与 4× 中心浑天仪/混凝土墙裁片无破面/漏光/色块；与 R1.03 独立冷启截帧的 8× 放大差值热图（`meanMaxCh=2.898/255, maxDiff=215/255, pctGt5=11.482%, pctGt10=3.988%, pctGt25=0.840%`）在旋转浑天仪、水面倒影/波纹及右侧阴影柱墙/吊顶/左上木格栅存在可见亮橙/黄差值带，源于两次独立未锁帧冷启（相差 ~0.78 s）导致的动效相位与 GI 多帧随机采样相位差异，不宣称静态零差。
    - **Lab 2（全栈 Bistro `1920×1080` `--geometry-mib=512` GI 开，`.local/validation/R1.04/bistro-r104-dag/{capture,analysis}.json`）**：较 R1.03 基线 `GI/surface cache gi_surface_cache_update_trace` `10,586.9 -> 8,483.1 ms`（**-19.9% / -2.10 s**）、`GI/screen probe world trace` `4,486.2 -> 4,341.8 ms`、`dag.criticalPathMs` `13,490.9 -> 11,451.4 ms`（**-2.04 s / -15.1%**）、`gi-world` 阶段 `serviceTimeSumMs 49,922.3 -> 48,426.8 ms`（`-1.50 s`）、`activeWallUnionMs 16,135.4 -> 15,852.2 ms`、`steadyStateWrapDelta=0`；全表 `activeWallUnionMs 24,021.5 -> 24,072.3 ms`、`serviceTimeSumMs 94,982.7 -> 95,479.2 ms`、`firstFullMaterial 16,200.3 -> 16,757.1 ms` 受独立冷启 `initialize` 阶段流送/调度波动（`4,595 -> 5,744 ms`）影响。**异常字段如实记录**：`capture.json` 含 `errors: 4`（R1.03 为 `10`），全部 4 条均为 `.oepack` 分片 `requestfailed: net::ERR_ABORTED`，`failed = 0`、无 WebGPU/JS 报错。
- **下一步（R1.05）**：按 Runbook R1.05 & §11.4 压缩 `SolidGlassRefractionPass.ts`、`solid_glass_refraction.ts` 的玻璃介质 helper（Atrium 当前 #1 最慢 PSO 为 `SolidGlassRefraction/1/1/0/1 7,255.5 ms`，#4 为 `SolidGlassRefraction/trace 2,213.8 ms`），复用同一段积分调用树、删重复 Fog×缓存调用，固定真实雾做 K14/K05 验证。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01 记录真正首用 DAG（`9919cd8e5`）、R1.02 按实际消费编译（`6636e72eb`）、R1.03 削掉遍历入口无关展开（`a17784314`）及 R1.03 补充（`691c55776`），本提交为 R1.04。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts` 的 5 处并行 hunk、`RendererCore.ts` 的 2 处并行 hunk、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
