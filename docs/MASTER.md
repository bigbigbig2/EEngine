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

**R0 已闭合（R0.01–R0.20 全部收口），等待用户授权启动 R1；工具与生产能力按下表分别核实。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.01](design/eengine-universal-runbook.md#r101) | READY | R0.20 | R0 全阶段（R0.01–R0.20 含 R0.18/R0.19 返工、三座旗舰 256 spp Cycles A/B/C 实测对账、首份无插桩中庭 A 及 K01–K07/K13/K16/E1 AVIF 阶段末复核）已正式闭合提交 | 等待用户授权启动 R1（冷启动与离线交付，首卡 R1.01） |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R0.20 与 R0 阶段已正式闭合提交（指针推进至 `R1.01 READY`，不越界启动 R1）**：
  - **独立 Cycles A/B 参考链落地与实机生成**：新增 `tools/diagnostics/oracles/t1-cycles/render_flagship_refs.py`（支持 `--mode source/canonical`、`--single-seed` 单种子显存隔离、`use_animated_seed=False` 强制独立种子与 512×512 分块）、`tools/diagnostics/build-flagship-references.mjs`、`tools/diagnostics/capture-flagship-live-c.mjs` 与 `tools/diagnostics/compare-flagship-abc.py`，并升级 `tools/diagnostics/bench.mjs`（校验 `eengine-reference-v2` 密钥/哈希/输出字节后升级 `reference: READY`，同步补 `diagnostics-gate.test.mjs` 合约断言）。
  - **三座旗舰全员 `files: READY / conversion: MATCH / reference: READY`**（`omittedInstances = 0`、`unsupported = 0`、`texturesMissing = 0`；每场 `A` 与 `B` 均为 128 spp × 2 种子 = 256 spp 无降噪无 clamp 集成，6 组种间自噪下界全部非零闭合，收据位于 `.local/validation/references/<scene>/original/manifest.json` 与 `.local/validation/R0.20/parity/<scene>/report.json`；三联图、全图热图与 4× 裁片已逐一目视自审）：
    - `classroom`（`1920×1080`）：`A` 自噪 `meanAbsLum=0.00187 (relRmse 8.3%)`、`B` 自噪 `0.1055`；`A↔B` `lumRatio=0.849 / FLIP=0.420 / JOD=5.07`（定位 `export-blend.py` 剥离 4 盏吸顶灯与门玻璃自发光）；`B↔C` `lumRatio=0.967 / FLIP=0.365 / JOD=5.32`（黑板 GI 光晕与窗边百叶闪烁 `stopWorst=109.99@(582,21)` 转 **R5.07 / R3**）；`A↔C` `lumRatio=0.820 / FLIP=0.539 / JOD=4.83`。
    - `barcelona`（`1280×720`，全量 `20,000/20,000` 石子）：`A` 自噪 `0.00759`、`B` 自噪 `0.0100`；`A↔B` `lumRatio=0.757 / FLIP=0.270 / JOD=6.70`（隔离 `DSC_8129.JPG@0.3` 晚霞天空、莲花与透光树叶）；`B↔C` `lumRatio=0.259 / FLIP=0.551 / JOD=5.24`（`C` 天空偏暗 4×、水面/玻璃反射偏暗与立柱闪烁 `stopWorst=1.243` 转 **R4.06 / R6**）；`A↔C` `lumRatio=0.196 / FLIP=0.651 / JOD=4.58`。
    - `lone-monk`（`1440×1080` 4:3）：`A` 自噪 `0.0425`、`B` 自噪 `0.184`；`A↔B` `lumRatio=4.483 / FLIP=0.758 / JOD=3.32`（隔离 `shift_y=+0.071` 镜头偏移与 `SINGLE_SCATTERING` 天空强度差，且实证原 `.blend` 合成器 `Exposure(+7)` 在 Blender 5.3 下冲白，确证应以合成器前线性 `A` 为物理真值）；`B↔C` `lumRatio=0.0093 / FLIP=0.840 / JOD=3.77`、`A↔C` `lumRatio=0.0416 / FLIP=0.510 / JOD=3.04`（无独立太阳灯时天空辐照偏暗 24× 与 `-2 EV/Filmic` 对齐转 **R6 / R7.01**）。
  - **第一份无插桩、无错误捷径中庭 A（GTX 1650 Ti，0 报错）**：`hello-standard / atrium / rings / ordinary` 12 帧实测——`scale=0.67`（内 `1280×720`→出 `1920×1080`）GPU 中位 `77.47 ms`（`.local/validation/short-bench/quick-1797966615928.json`）；`scale=1`（`1920×1080`）GPU 中位 `138.53 ms`（`.local/validation/short-bench/quick-1797966667500.json`）。
  - **R0 阶段末全套复核**：当前 HEAD 上 K01/K03/K05/K07 5 项 GPU 复验全过（`.local/validation/R0.20/`）、最新 K02/K06（R0.18 `68bd534a3`）与 K04（R0.19 `d676cf5ec`）全过；K13/K16 8 份点名单测 91/91 通过、`blender-scenes.test.mjs` 6/6 通过；本地 14 项 E1 AVIF 夹具已生成，合约 `image-texture-product.test.mjs` 9/9 通过、`image-data-decode` GPU 复验 12,288 次比对 `maxError=0`。
  - **已声明能力包络边界（R0.11 `46ccb8c82` 锁定，见 `docs/WEBGPU.md`）**：`indirect-first-instance` 可选；`texture-compression-bc` 可选到设备级、BC 目标资产在无 BC 设备分配前显式拒收；`texture-formats-tier1` 为现役 SDF/时域/透明/FSR3 必需格式能力。未来扩展无 Tier 1 或无 BC 替代资产属跨阶段能力包络扩展，不阻断 R0 收口。
- 近期已闭环提交：R0.18 返工（`68bd534a3`）、R0.19 返工（`d676cf5ec`）、R0.20 资产转换修复（`d8c4266d9`）。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
