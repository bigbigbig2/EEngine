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
| [R0.20](design/eengine-universal-runbook.md#r020) | READY | R0.19 | R0.19（无等待 Direct-64 首帧全覆盖稀疏闭包池、2D indirect、全消费者同步、K04 与视觉自审）已收口提交 | 执行 R0.20 三座旗舰首机位交付与基线复核及 R0 阶段末复核（含存量能力缺口与无插桩中庭 A 基线） |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.19 已闭合提交。在 `SparseTileClosurePoolAbi.ts`、`NativeSurface.ts`、`deferred_surface_read.ts`、`opaque_deferred_lighting.ts`（`half_gi_read_coat_roughness`）与 `inline_vbao.ts`（`vbao_read_coat_roughness`）实施无等待 Direct-64（`CLOSURE_TILE_FLAG_DIRECT_64 = 0x80000000`）稀疏闭包池与 2D indirect 压缩（`dispatch_x <= 256`、`dispatch_y = ceil(ceil(N/64)/256)`，从 `ctrl[8..10]` 偏移 32 拷贝）：
  - 关闭态（`!hasExtended`）严格 `0 B` 池与控制缓冲、0 压缩 pass；无 Slab 2 材质时 Slab 2 严格 `0 B`；删除 `37.5%` 初始截断、`1%` mixed 链表（`mixedNodesCap = 0`）、`65,535` tile 截断与 `NativeSurface.ts` 下帧异步水位扩容，创建前检查 `min(maxBufferSize, maxStorageBufferBindingSize)`，并在 `closure_pool_load_slab1` 与 `deferred_surface_read.ts` 显式守卫 `pflags != 0u` 保持动态中性像素回退水膜语义；同时保留 bit31=0 兼容旧 POPC 读路径。
  - R0.19 最终实机收据（GTX 1650 Ti，0 WebGPU 报错）：
    - L0 点名单测：`card-g-surface-closure-vt`、`material-closure-v2`、`m2-direct-lighting-shadows`、`diagnostics-usgrf-ruler-v2` 4 文件 25/25 通过。
    - L1 K04 实机 GPU 收据 `.local/validation/R0.19/sparse-closure-k04.json`：6 组 K04 临界点（`768×512 = 393,216 px` 上 `37.5%±1`、`1%±1` mixed、`100%` uniform/mixed）全零错配；4 区全链路（Uniform SW + 3-bin Mixed SW + 预分配合并/动态中性 + Fragment 快/退路）380,928 Slab 1 + 285,696 Slab 2 + 12,288 中性像素与 dense 对照 `0` 错配（含直接清漆粗糙度读取）且 `auditSparseTileClosurePool = PASS`；`2560×1664 = 66,560 > 65,535` 全 mixed tile 列表 `indirectArgs = [256, 5, 1]`、`slab1Cursor = 133,120`、`0` 错配；生产 `Renderer`（启用 `InlineVbao`）`1024×512 = 524,288 px` 关闭态 `0 B`、仅 Slab 1 时 Slab 2 `0 B` 首帧覆盖 `524,288/524,288`、四材质网格首帧覆盖 `524,288` Slab 1 + `265,886` Slab 2，首帧与次帧逐像素完全一致（`maxDiffF1F2 = 0`、`diffPixelsF1F2 = 0`），相对 fast 对照 `meanDiff = 99.49`。
    - 回归与视觉自审：`.local/validation/R0.19/card-g-surface-closure-vt.json` 全过（0 错误）；`.local/validation/R0.19/k04-images/` 原图、4× 裁片、32× 帧差热图（纯黑）与扩展差值热图目视核验通过。
- R0.18 收据见 `.local/validation/R0.18/{glass-hit-identity,core8-alpha-trace,glass-main-frame-alpha,caustics-fog-alpha,card-i-m6-media-glass}.json` 与视觉裁片（已于 `f3a137f61` 提交）；R0.17 见 `.local/validation/R0.17/glass-interface-sources.json`；R0.16 见 `.local/validation/R0.16/glass-hit-identity.json`；R0.15 见 `.local/validation/R0.15/reflection-hit-material-smoke.json`（棋盘 5/52 混色留 R4）。
- 存量能力缺口（待 R0.20 阶段末复核）：R0.11 仍缺 BC-only 替代与 Tier 1 等价格式；三旗舰独立源参考待 R0.20。
- 设计目标见架构书 §13–14；不得混入并行修改（4 个并行改动文件与用户文件均已保留未暂存）。
