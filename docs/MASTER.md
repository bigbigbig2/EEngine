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

**R0 自主施工中，工具与生产能力按下表分别核实。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)；工具与规约尚待 R0 后续卡接通。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R0.20](design/eengine-universal-runbook.md#r020) | READY | R0.19 | R0.18 返工与 R0.19 返工（真稀疏纯 POPC + 计数前缀分波 spill + 4K `<=128 MiB`）均已收口提交 | 恢复 R0.20：重导重烹三旗舰场景，核实原位配对与独立源参考缺口，随后执行 R0 阶段末复核 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.19 返工已闭合提交。彻底删除全屏 Direct-64（`CLOSURE_TILE_FLAG_DIRECT_64`、`tileCount×64`，原 1080p 64.3 MiB / 4K 253 MiB 超 `128 MiB` 上限）及全部 `bit31==0` 旧 POPC 兼容回退分支，在 `SparseTileClosurePoolAbi.ts`、`GpuNativeMaterialPublication.ts`、`GpuNativeMaterialScene.ts`、`NativeSurface.ts`、`OpaqueDeferredLightingPass.ts`、`native_surface.ts`、`micro_vis_attr.ts`、`opaque_deferred_lighting.ts`（`OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING = 18`）与 `inline_vbao.ts` 实施单一纯 POPC 格式 + 无锁有界 CAS 计数前缀同帧分波 spill（无下帧水位扩容）：
  - 关闭态（`!hasExtended`）严格 `0 B`、无 Slab 2 时 Slab 2 严格 `0 B`；默认按需稀疏分配 `12.5%` Slab 1 + `12.5%` Slab 2（动态服从设备 `min(maxBufferSize, maxStorageBufferBindingSize)`），结合 `TileClosurePreAlloc`、64-tile 工作组协同 Hillis-Steele 计数前缀 `plan_spill_wave`（无 `INDIRECT|STORAGE` 别名冲突）、`TILE_CLOSURE_WAVE_MICRO_QUEUE_WGSL` 与 `CLOSURE_WAVE_SPILL` override 特化管线（Pass 2A/2G/2B + InlineVBAO），在单 `GPUComputePassEncoder` 中完成同帧无损分波；所有波次 2D indirect 均满足 `dx <= 256`、`dy <= 65535`。
  - R0.19 终版实机收据（GTX 1650 Ti，0 WebGPU 报错）：
    - L0 点名单测：`card-g-surface-closure-vt`、`material-closure-v2`、`m2-direct-lighting-shadows`、`diagnostics-usgrf-ruler-v2` 4 文件 25/25 通过。
    - L1 K04 + 1080p/4K 稀疏显存实机收据 `.local/validation/R0.19/sparse-closure-k04.json`：1080p `1%` Slab 1-only `4.94 MiB`（较旧 RT3 `31.64 MiB` 省 `84.4%`）、`1%/5%` Slab 1+2 `8.90 MiB`（省 `71.9%` vs RT3 / `86.2%` vs Direct-64），1 波零溢出；**4K（`3840×2160`）100% 全扩展 Slab 1+2 仅 `35.60 MiB << 128 MiB`**（`ctrl = 4.45 MiB`，8 波 `8,294,400/8,294,400` 像素 `0` 错配）；4K 紧缩 `16 MiB` 上限 `15.998 MiB`（22 波 `8,294,400/8,294,400` `0` 错配）；K04 `768×512` 6 组悬崖、`2560×1664`（`66,560 > 65,535` tiles）3-bin mixed 与 4 区稠密对照全 `0` 错配且 `auditSparseTileClosurePool = PASS`；生产 `Renderer`（含 `InlineVbao`）关闭态 `0 B`、1080p 低覆盖 `8.90 MiB` 1 波、`1024×512` Slab 1-only `slab2Cap=0` 8 波 `524,288/524,288`、16×8 四材质全屏网格（`2.25 MiB`）8 波覆盖 `524,288` Slab 1 + `265,886` Slab 2，首帧与次帧逐像素零差异（`maxDiffF1F2 = 0`、`diffPixelsF1F2 = 0`），相对 fast 对照 `meanDiff = 99.49`。
    - 回归与视觉自审：`.local/validation/R0.19/card-g-surface-closure-vt.json` 全过（`errors = 0`，`g3ExtendedScene` 稀疏池 `665,664 B`、较旧 RT3 省 `68.7%`，`g4aCoplanar` 0 错配）；`.local/validation/R0.19/k04-images/` 原图、4× 裁片、32× 帧差热图（纯黑）与扩展差值热图目视核验通过。
- R0.18 返工已闭合提交（`68bd534a3`，收据 `.local/validation/R0.18/{glass-hit-identity,core8-alpha-trace,glass-main-frame-alpha,caustics-fog-alpha,card-i-m6-media-glass}.json` 与视觉裁片，GTX 1650 Ti，0 WebGPU 报错）：
  - 体积雾与 `GiCore8AlphaTrace` 取消 64-slab 静态分片及每片 3 MiB `clearBuffer(state)`，融合为单 `InjectAndScatter + Core8AlphaTrace + ResolveAlphaFroxels` pass + 4×4×4 砖块按需溢出重入；同时修复 GI 关 + `withSharedShadowVolume=true` 时 `v_sky` 走精确 Core8+Native coverage（实心 `0.0010` vs 天窗 `0.6018`、`minLuma=0.3888`）。`160×90×64` balanced + 4 局部光 ABBA：`noMask` vs `maskedZeroPending` 均为 2 compute pass / `0 B` `clearBuffer`（GPU `+0.18 ms` / CPU `+0.07 ms`，`encodedOverflowPasses=0`），全冠层 `560,032` 待决射线 7 轮按需溢出保持 2 pass / `0 B` clear、`lastRemainingOverflowBricks=0`。
  - 玻璃主帧完成空片归因并缓存 bind group、单 pass 融合 deferred slice、合并 `GiSceneMaterials` counters/indirect 清零、提单切片上限 `256 -> 1024` tiles 且取消 `DEFAULT_MAX_DEFERRED_SLICES=3`（3.2% 1080p 天花板）改为按需扩缩：`320×256` 高覆盖 `1,280` tiles 自动扩至 5 片，`0` `GLASS_DEFERRED`、`81,920/81,920` 命中 backing；`640×360` 生产 `Renderer` ABBA 中 `maskedZeroCand` 严格 `deferredSlices=0`，GI 关/开增量 `+0.36 / +0.31 ms`，活跃多片融合于 3 compute pass，GI 关/开 `maxAbs=0`。账本 6 个不存在历史收据名已清理。
- 下一动作：恢复 R0.20（保留在工作树的 `examples/blender-scenes/tools/export-blend.py` 与 `prepare.mjs`），重导重烹 `classroom` / `barcelona` / `lone-monk` 并核对原位配对、记录每场独立源参考缺项与最小生成方案，随后执行 R0 阶段末复核。
- 存量能力缺口（待 R0.20 阶段末复核）：R0.11 仍缺 BC-only 替代与 Tier 1 等价格式；三旗舰独立源参考待 R0.20。
- 设计目标见架构书 §13–14；不得混入并行修改（4 个并行改动文件与用户文件均已保留未暂存）。
