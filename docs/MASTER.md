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

**R0 返工收口中（暂停 R1.01，先清偿回审发现的 R0.19 吞吐/清漆 SSSR 回归、中庭 `396 Refl/HitLightOverflow` 空分块与 R0.20 旗舰 `A↔B` 导出及 §14.2 短轨迹缺口，全部实测收口后再重做 R1.01）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R0.20](design/eengine-universal-runbook.md#r020) | IN_PROGRESS | R0.19（含吞吐/清漆 SSSR 返工）+ 中庭 `396 Refl/HitLightOverflow` 返工 | `396` `0.67×` `11.975 -> 1.067 ms`、`1.0×` `28.819 -> 9.087 ms`；干净归因中庭 A：`0.67×` **`64.487 ms`**、`1.0×` **`104.137 ms`**（双阶段合计 `-34.4 ms` @ 1080p） | 1) 修复三旗舰 `A↔B` 导出/加载缺陷并补 §14.2 32 帧原分辨率短轨迹；2) 收口 R0 后再重做 R1.01 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **Phase 2 中庭 `396 Refl/HitLightOverflow` 返工与干净归因中庭 A 已完成并验收收口**：
  - **根因与架构修复**：① `SssrAbi.ts` 将 `REFL_HITLIGHT_CHUNK_SIZE` 从 `8192` 提升至 `24576`（`3×`），使溢出分块数减为 1/3（`0.67×` `36 -> 12`、`1.0×` `72 -> 24`、4K 全率 `262 -> 88 > 72`），中庭 `0.67×` 合并为 1 活跃分块、`1.0×` 合并为 2 活跃分块，同时消除小分块长尾与 2/3 空分块 `ExecuteIndirect` 屏障（1080p 仅 `+1.13 MiB`，4K `hitWorkBuf` `+0 B`）；② `gi_scene_material.ts` 给 `gi_clear_material_counters`、`gi_clear_material_indirect` 与 `gi_finalize_material` 增加 workgroup-uniform 守卫 `if (wg.x != 0u || wg.y != 0u || wg.z != 0u) return;`；③ `HybridReflectionsRuntime.ts` 在 `cwbvhPass` 前调用 `materials.resetGatedDispatchArgs(command)` 并在分块循环向 `materials.encode` 传入 `set.args, off64` 作为 `sharedNonEmptyIndirect`，消除多路由场景下每个空分块的无条件 `dispatchWorkgroups(1)` 停顿。
  - **实测与视觉自审**：`tsc --noEmit` 0 错，`sssr.test.mjs` + `gi-scene-materials-routes.test.mjs` 12/12 通过；GPU 判例 `reflection-queue-addresses`、`reflection-hit-rank`、`reflection-hit-material-smoke`（`counts=[49152,49152]`、`samples=13104`）全过；3 路由实卡核对（`.local/validation/R0.20/refl396-multiroute-gated.json`，`routeCounts=[3,0]`、`44,144` 射线 = 2 活跃 + 2 空分块）门控 vs 非门控 `rawAndAux` 严格 `0 bit` 差异（`33,041` 非零像素 `diffPx=0`、0 WebGPU 报错）；中庭 `0.67×` 12 帧实测（`.local/validation/short-bench/quick-1797997084668.json` vs `quick-1797993040486.json`）：`396` **`11.975 -> 1.067 ms`（`-91.1%`）**、`390+393+392+396` **`17.492 -> 8.167 ms`（`-9.325 ms / -53.3%`）**、整帧 `commandMs` 中位 **`74.281 -> 64.487 ms`（`-9.794 ms`）**；中庭 `1.0×` 12 帧实测（`.local/validation/short-bench/quick-1797997222099.json` vs `quick-1797966667500.json`）：`396` **`28.819 -> 9.087 ms`（`-68.5%`）**、`390+393+392+396` **`33.969 -> 16.740 ms`（`-17.229 ms / -50.7%`）**、叠加 Phase 1 整帧 `commandMs` 中位 **`138.531 -> 104.137 ms`（`-34.394 ms / -24.8%`）**；稳态 Atrium 原图、对比 `b6ff1e131` 的 8× 热图及反射水池/青铜/金属环 4× 裁片（`.local/validation/R0.20/visual-refl396/`）目视自审通过。
- **待续接的剩余 R0 回修项（完成后再重做 R1.01）**：
  1. 修复 R0.20 三座旗舰已定位 `A↔B` 导出/加载缺陷（`classroom` 4 盏吸顶灯与磨砂门自发光、`lone-monk` `shift_y=+0.071` 与 `SINGLE_SCATTERING` 天空强度、`barcelona` `DSC_8129.JPG@0.3` 晚霞/莲花/透光树叶），重烘焙并仅重建受影响 `B` 参考，复核三联图/热图/4× 裁片，补齐三座旗舰原分辨率 32 帧 §14.2 短轨迹并关联 `READY` 参考。
  2. 上述 R0 全部收口提交后，按纯零稳态开销、真实异步阶段归属、真实 DAG 依赖边、统一 7 处绕过管线与 Atrium + 全栈 Bistro 验证重写 R1.01。
- 近期已闭环提交：R0.18 返工（`68bd534a3`）、R0.19 一期（`d676cf5ec`）、R0.20 初版（`8d419feaf`）、R0.19 返工二期（`b6ff1e131`），本提交为中庭 `396 Refl/HitLightOverflow` 返工与干净归因中庭 A 收口。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
