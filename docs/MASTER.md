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
| [R0.20](design/eengine-universal-runbook.md#r020) | BLOCKED | R0.19 | R0.20 导出/转换修复（三场 `conversion: MATCH`）、三旗舰原机位与短轨迹、首份无插桩中庭 A 及 K01–K07/K13/K16 阶段复核均已落地；缺离线独立 Cycles 参考与 R0.11 存量能力缺口，按止损保持 BLOCKED、不关闭 R0 | 待用户另行授权三座旗舰离线 Blender Cycles A/B 参考生成，并明确 R0.11 存量能力缺口处置方案后，复核关闭 R0 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.20 导出/转换修复与 R0 阶段末复核已提交，**按 Runbook 止损保持 `R0.20 BLOCKED`，不关闭 R0、不进入 R1**：
  - **资产导出与转换闭合（`examples/blender-scenes/tools/export-blend.py`、`prepare.mjs`）**：取消 `pebbles_scatter` 4,000 实例截断并修复 `classroom` 3 处 `legacy-fallback`，补齐 `pixelAspect`、`unitScale`、`sourceIssues`、`materialCensus` 及 `.local/validation/references/<scene>/original/source-snapshot.json`。`bench doctor` 三座旗舰全部转为 `conversion: MATCH`（`omittedInstances = 0`、`issues = []`、`texturesMissing = 0`、`unsupported = 0`），不提交大资产：
    - `classroom`（`releaseId=092b7071...`）：`renderCam`、`1920×1080`、836 实例 / 606,134 三角形、0 `legacy-fallback`、`world=black(0)`、`sun=15` + 3 局部灯；`sourceIssues` 诚实登记合成器与 4 处灯光节点调制。
    - `barcelona`（`releaseId=20bdb4c0...`）：`Camera`、`1280×720`、20,726 实例（`pebbles_scatter 20,000/20,000`）/ 54.9M 三角形、`world=PREETHAM` + `Lamp.001(5)`；`sourceIssues` 诚实登记 `world-mix-image-sky:DSC_8129.JPG@0.3`。
    - `lone-monk`（`releaseId=6202951c...`）：`cam.001`、`1440×1080`（4:3）、7,531 实例 / 5.6M 三角形、`world=SINGLE_SCATTERING` 无额外太阳、`-2 EV / Filmic Medium Contrast`。
  - **第一份无插桩、无错误捷径中庭 A（GTX 1650 Ti，0 报错）**：`hello-standard / atrium / rings / ordinary` 12 帧实测——`scale=0.67`（内 `1280×720`→出 `1920×1080`）GPU 中位 `77.47 ms`（`76.66–79.76 ms`，`.local/validation/short-bench/quick-1797966615928.json`）；`scale=1`（`1920×1080`）GPU 中位 `138.53 ms`（`135.95–140.44 ms`，`.local/validation/short-bench/quick-1797966667500.json`）。
  - **三座旗舰原机位 + 慢移急停短轨迹与视觉自审（均 `reference: MISSING`，不签画质通过）**：
    - `classroom`（`.local/validation/short-bench/quick-1797966729047.json` / `classroom-1797966729047/`）：`cmdMedian=49.43 ms`，窗边百叶闪烁与黑板周边亮斑（`shimmerLog2Rms=0.1664`、`stopWorst=109.99@(582,21)`）→ 转交 **R5.07 / R3**。
    - `barcelona`（`.local/validation/short-bench/quick-1797966782149.json` / `barcelona-1797966782149/`）：`cmdMedian=60.39 ms`，金属/玻璃立柱窄高光闪烁（`shimmerLog2Rms=0.0865`、`stopWorst=1.243@(451,146)`）→ 转交 **R4.06**；天空代理色温待 Cycles A/B 对账。
    - `lone-monk`（`.local/validation/short-bench/quick-1797966831834.json` / `lone-monk-1797966831834/`）：`cmdMedian=32.90 ms`，精确 4:3 门框，拱廊暗部边缘闪烁（`shimmerLog2Rms=0.0682`、`stopWorst=0.301@(461,206)`）与源 `-2 EV/Filmic` 曝光对齐 → 转交 **R7.01**。
  - **R0 阶段末 K01–K07 / K13 / K16 复核**：当前 HEAD 上已重放并全过 K01（`reflection-queue-addresses`）、K03（`core8-frozen-meta`）、K05（`glass-interface-sources`）、K07（`reflection-hit-rank`、`reflection-hit-material-smoke`），收据位于 `.local/validation/R0.20/`；最新 K02/K06（R0.18 `68bd534a3`）与 K04（R0.19 `d676cf5ec`）全过；K13/K16 8 份点名诊断单测 91/91 通过、`blender-scenes.test.mjs` 6/6 通过。
  - **阻断项 1（R0.20 独立 Cycles 参考缺失与最小生成方案，需用户另行授权）**：三场均缺 `.local/validation/references/<scene>/original/` 下的 `A / T1-source`（冻结源 `.blend` 直出 Cycles 线性 HDR `.exr`/`.f32` + 源 OCIO 显示 PNG）、`B / T1-canonical`（由发布 GLB/元数据独立重建 Cycles 线性 HDR）与 `manifest.json`（`protocol: eengine-reference-v2`，含 `sourceKey` / `canonicalKey`）。最小生成计划（串行 GPU 独占 `acquireGpuLock`，Blender 5.3.0 Cycles CUDA，2 种子 128–256 spp 无降噪无 clamp，不含动态序列）：
    1. `classroom`（`classroom.blend`，`renderCam`，`1920×1080`，`Standard/0 EV`）：A+B 各 2 种子；预计 GPU 墙时 ~12–20 分钟，写入 ~120 MiB。
    2. `barcelona`（`pavillon_barcelone_v1.2.blend`，`Camera`，`1280×720`，`Standard/0 EV`）：A+B 各 2 种子；预计 GPU 墙时 ~8–15 分钟，写入 ~55 MiB。
    3. `lone-monk`（`lone-monk_cycles_and_exposure-node_demo.blend`，`cam.001`，`1440×1080`，`Filmic Medium Contrast/-2 EV`）：A+B 各 2 种子；预计 GPU 墙时 ~15–25 分钟，写入 ~95 MiB。
    - 另须在跑局部光 B 参考前先运行一次 `tools/diagnostics/oracles/t1-cycles/calibrate.py` 生成 `.local/diagnostics/t1-calibration.json`。
  - **阻断项 2（R0.11 存量能力缺口，见提交 `46ccb8c82`）**：① `texture-formats-tier1` 缺失时的等价格式路径未实现；② BC-only 资产在无 `texture-compression-bc` 设备上的替代发布未实现；③ 本地缺少 E1 AVIF 夹具，未能实机验证替代压缩资产链。
- 近期已闭环提交：R0.18 返工（`68bd534a3`，雾单 pass 按需溢出、玻璃提上限去空片与账本清理）、R0.19 返工（`d676cf5ec`，真稀疏纯 POPC + 计数前缀同帧分波 spill，1080p `4.94/8.90 MiB`、4K `35.60 MiB <= 128 MiB` 8 波无损、删旧 `bit31` 回退）。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
