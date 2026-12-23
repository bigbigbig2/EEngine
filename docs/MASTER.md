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
| [R0.20](design/eengine-universal-runbook.md#r020) | IN_PROGRESS | R0.19（含稳态吞吐与清漆 SSSR 返工） | R0.19 返工已通过 K04/Card-G/中庭实测（`364+193#1+344+345` 由 `16.264 -> 7.797 ms`，`-8.467 ms/帧`，视觉自审通过） | 1) 修复中庭 `396 Refl/HitLightOverflow` 33 空分块并重采中庭 A；2) 修复三旗舰 `A↔B` 导出/加载缺陷并补 §14.2 32 帧原分辨率短轨迹；3) 收口 R0 后再重做 R1.01 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R0.19 返工二期已完成并验收收口（消除 `+11.04 ms` 稳态回归与清漆 SSSR 不可见缺陷）**：
  - **架构与算法根修**：① `pre_alloc_extended_tiles` 增加 3 档 Wave-0 优先级分区（`COAT` 占满 `s1_cap`、`SLAB2` 占 `75%`、普通 EON 软上限 `6.25%`），保证清漆 tile 100% 驻留 Wave 0、供 `HybridReflectionsRuntime` 与 Wave-0 VBAO/Half-GI 直接消费（Atrium 波次 VBAO/Half-GI 降为 `0`），同时维持 `maxWaves <= 9` 数学有界；② `plan_spill_wave` 将 1 万线程全局 CAS 自旋锁替换为工作组 `lane 0` LDS 二分前缀预留（每 64 tile 最多 1 次 CAS）+ 64-tile 批量队列追加，并拆分紧凑 `full_route_tiles[]` 与 `coat_tiles[]` 间接槽；③ 新增零纹理零顶点设置的 `fill_wave_const_eon_tiles`（`CONST_EON` 常量 EON 走 `raster_directory.w` 位精确直写 Slab 1，免去 11,285 tile 的 Compute 纹理重算，并将 Atrium 92.8% EON 剥离留待 R3.03）；④ `closure_pool_write_fragment` 用 `PREALLOC_COMPLETE` 单次加载快退，`env/local` Wave 0 跳过 `SPILL_PENDING` 像素免除重复光照，Wave Spill 跳过重复写 `RT0..RT2`。
  - **实测与视觉自审**：L0 单测 `card-g-surface-closure-vt.test.mjs` + `material-closure-v2.test.mjs` 10/10 通过；GPU `sparse-closure-k04`（`.local/validation/R0.19/sparse-closure-k04-final.json`）与 `card-g-surface-closure-vt`（`.local/validation/R0.19/card-g-surface-closure-vt-final.json`）全部 0 错配通过（保持 12.5% 稀疏显存、4K `<= 128 MiB`、首帧与次帧 `maxDiffF1F2 = 0`、关闭态 `0 B`、零 `bit31==0` 回退）；真实中庭 `0.67×` 12 帧实测（`.local/validation/short-bench/quick-1797993040486.json` vs 基线 `quick-1797966615928.json`）：`193#1` 由 `11.038 -> 4.393 ms`（`-6.645 ms / -60.2%`）、`345#0` 由 `2.153 -> 0.748 ms`、`344#0` 由 `1.366 -> 1.041 ms`、`364#0` 由 `1.707 -> 1.616 ms`，`364+193#1+344+345` 合计 **`16.264 -> 7.797 ms`（净省 `-8.467 ms/帧`）**，0 WebGPU 报错；稳态原图与 4× 裁片（青铜横梁、吊环、混凝土 EON 墙面、K04 热图）目视自审通过，同时查清早先第 6 帧截图的暗块为 `SSSR` 管线编译未就绪瞬态而非闭包池缺陷。
- **待续接的剩余 R0 回修项（完成后再重做 R1.01）**：
  1. 修复中庭 `396 Refl/HitLightOverflow`（`11.42 ms` / 33 个空分块直接派发），跑通反射队列/排序/命中材质 GPU 判例与中庭 ABBA，重采干净归因的中庭 A（`0.67×` & `1.0×`）。
  2. 修复 R0.20 三座旗舰已定位 `A↔B` 导出/加载缺陷（`classroom` 4 盏吸顶灯与磨砂门自发光、`lone-monk` `shift_y=+0.071` 与 `SINGLE_SCATTERING` 天空强度、`barcelona` `DSC_8129.JPG@0.3` 晚霞/莲花/透光树叶），重烘焙并仅重建受影响 `B` 参考，复核三联图/热图/4× 裁片，补齐三座旗舰原分辨率 32 帧 §14.2 短轨迹并关联 `READY` 参考。
  3. 上述 R0 全部收口提交后，按纯零稳态开销、真实异步阶段归属、真实 DAG 依赖边、统一 7 处绕过管线与 Atrium + 全栈 Bistro 验证重写 R1.01。
- 近期已闭环提交：R0.18 返工（`68bd534a3`）、R0.19 一期（`d676cf5ec`）、R0.20 初版（`8d419feaf`），本提交为 R0.19 稳态吞吐与清漆 SSSR 返工。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
