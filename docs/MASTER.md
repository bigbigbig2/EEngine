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

**R0、R1 与 R2 全阶段已闭合提交，下一阶段为 R3（指针停在 `R3.01 READY`，待用户复核确认后启动 R3）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R3.01](design/eengine-universal-runbook.md#r301) | READY | R2 全阶段（R0、R1、R2.01–R2.12 + R2 阶段末集中 L2 复核；其中 R2.03 整卡否决、R2.05 落地短树剪枝并诚实否决静态胜者 G-Buffer 缓存、R2.12 门 X 通过落地） | **R2.12（门 X 通过）**：L0 点名严格单测 19/19 PASS（0 s）；`G:card-h2-v2-ultra-shadows` **5/5 全绿**（`pageErrors=[] / failedReq=[] / console=3`[1×403+2×`powerPreference`]）；Atrium K12（`r212-k12-lab.json`，`1280×720`，`pageErrors=0 / failedReq=0 / console=1/腿`）：① 独立 5 分段 GPU 计时（三层金字塔 `pyr0/pyr1/pyr2` 完整保留、`sigmaTiles 2454===2454`）：**`TemporalAccum 2.2124 -> 0.3072 ms`（`-86.11%` / `7.20×`）**、`DilateAndPyr0 0.1937 -> 0.1871`、`PyrDown1 0.0167 -> 0.0166`、`PyrDown2 0.0056 -> 0.0064`、`SigmaResolve 0.0879 -> 0.0786`，合计 `2.5163 -> 0.5959 ms`（`-76.32%`），`73.86%` tile 走硬影直写（`fastLit 629 / fastDark3x3 7979 / fastDarkHalo 2028 / slowUncertain 3764`）；② 直接 `sunShadowMask` 1:1 差异 `mae=0.000001 / psnr=62.58 dB / ssim=0.99992 / changedPxPct=0.001%`，tile 接缝梯度 `0.0110===0.0110`、半影空间/时域噪声 RMS `0.0896===0.0896` & `0.0392===0.0392`，K12 遮挡翻转与首次暴露当帧失效；③ 无插桩 5 腿串行 ABBA（活动三环）：**`379 2.4766 -> 0.6147 ms`（`-1.8619 ms / -75.18%`，`51.3×` `noiseAA=0.0363`）**、**`362+378+379 7.1406 -> 5.2908 ms`（`-25.91%`）**、**整帧 `commandMs 51.0065 -> 49.2484 ms`（`-1.7581 ms / -3.45%`，`16.6×` `noiseAA=0.1058`，CI `±0.3366`）**。**R2 阶段末集中 L2 复核（`r2-l2-review.json`，`1920×1080 @ 0.67×`，7 场景均 `pageErrors=0 / failedReq=0 / console=1`）**：动态中庭 GI 开 `r2=7.4882 / cmd=49.0466 ms`、GI 关保投影 `r2=7.5340 / cmd=32.2324 ms`、静态反例 `r2=5.7513 / cmd=46.5487 ms`（不代活动帧）；近缝 `sun-contact` GI 开 `r2=5.5339 / cmd=20.4940 ms`、GI 关 `r2=5.4351 / cmd=12.7154 ms`；植被 `N=3 SW-OMM` 画廊 GI 开 `r2=5.2668 / cmd=52.8168 ms`、GI 关 `r2=5.1527 / cmd=36.7213 ms`；另 `G:r107-omm-sidecar` 与 `G:vsm-foliage-static-dynamic` 全绿（`pageErr=0 / failedReq=0 / console=3`）；全套原图与 4× 裁片目视自审通过 | R2 全阶段已闭合提交，停在 `R3.01 READY` 等待用户复盘拍板（含 R1/R2 遗留回顾清理清单）后再授权进入 R3 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。R2 授权施工已全部完成；未经新授权禁止推送、跑全库或进入 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.12（阴影历史只处理必要区域 · 门 X 通过落地）+ R2 阶段末集中 L2 复核已完成验收并闭合 R2**：
  - **R2.12 实现（0 新增绑定、`<= 8` WebGPU Core、0 新增显存、保留完整 3 层金字塔）**：沿 `sun_shadow_v2.ts` 与 `SunShadowPass.ts`：① Stage 1 将已验 0-FP `TileEvidence` 的 `cert_state`、`any_surf`、`any_dyn_cone`、`any_trans_dispatched`、`any_needs_cwbvh` 与 `sun_encode_d14(min_blk)` 紧凑打入现役 `tile_flags` Slice 0（零新增存储绑定），并将 `moving_hit` 扩展至贴地接触遮挡像素以消除近接触移动漏检；② Stage 3A `TemporalAccum` 删除 `!transmissive && !hasMovingInstances` 全局快路禁令，改由证书驱动硬影直写——`fast_mode=1`（`ALL_LIT`/纯天，0 读）、`fast_mode=2`（3×3 内部 `ALL_DARK`，0 读直写 `minBlockerM`）、`fast_mode=3`（邻接半影的 1-tile `ALL_DARK` halo，仅 1 次合并读 `raw_vis_dist` 保留精确逐像素 `blocker_dist`），静态收敛 halo 保留 `max_n`、动态锥/遮挡翻转（`prev_tf != expect_tf`）瞬时置 `n_eff=1.0` 确保当帧失效；其余不确定 tile 以 `tile_any_dyn` 门控 `sun_ray_hits_moving_aabb` 并以 `tile_flags` bit 2（`4u`）/ `sigma_active_tiles` bit 31 实现稀疏 `curr_tint` 读写（99.8% 非彩透 tile 零 `raw_tint`/`prev_tint`/`curr_tint` 访存并省去正常帧 3.7 MB `clearBuffer(rawTint)`）；③ 新增默认 `false` 冷诊断开关 `splitSigmaPassForTiming` 分计 5 个子 dispatch。
  - **R2.12 实测（`.local/validation/R2.12/`）**：L0 19/19 PASS（0 s）；`G:card-h2-v2-ultra-shadows` **5/5 全绿**（`pageErrors=[] / failedReq=[] / console=3`[1×403+2×`powerPreference`]）；Atrium K12（`r212-k12-lab.json`，`1280×720`，基线 `A=d5ca0bc49`，每腿 `pageErrors=0 / failedReq=0 / console=1`）：分计 `TemporalAccum 2.2124 -> 0.3072 ms (-86.11%)`、`DilateAndPyr0 0.1937 -> 0.1871`、`PyrDown1 0.0167 -> 0.0166`、`PyrDown2 0.0056 -> 0.0064`、`SigmaResolve 0.0879 -> 0.0786`（`splitSum 2.5163 -> 0.5959 ms / -76.32%`，`sigmaTiles 2454===2454`，硬影直写覆盖 `73.86%`）；直接 `sunShadowMask` 1:1 差异 `mae=0.000001 / psnr=62.58 dB / ssim=0.99992 / changedPxPct=0.001%`（仅旋转铜球底边 ~9 px 细微差异），tile 接缝梯度 `0.0110===0.0110`、半影空间/时域噪声 RMS `0.0896===0.0896` & `0.0392===0.0392`、K12 遮挡翻转与首次暴露当帧失效；无插桩 5 腿串行 ABBA：**`379 2.4766 -> 0.6147 ms (-1.8619 ms / -75.18%, 51.3× noiseAA=0.0363)`**、**`362+378+379 7.1406 -> 5.2908 ms (-25.91%)`**、**`commandMs 51.0065 -> 49.2484 ms (-1.7581 ms / -3.45%, 16.6× noiseAA=0.1058, ci95=±0.3366)`**。
  - **R2 阶段末集中 L2 复核（`.local/validation/R2.L2/r2-l2-review.json`，`1920×1080 @ 0.67×`，全 7 例 `pageErrors=0 / failedReq=0 / console=1`[Windows `powerPreference`]）**：① 动态中庭 GI 开 `245+247=0.8643 / dirVsm=1.0423 / localVsm=0.4033 / 362+378+379=5.1783 / r2=7.4882 / cmd=49.0466 ms`；② 动态中庭 GI 关保投影 `245+247=0.8629 / dirVsm=1.0321 / localVsm=0.4001 / 362+378+379=5.2389 / r2=7.5340 / cmd=32.2324 ms`；③ 静态中庭反例（不代活动帧）`245+247=0.5435 / dirVsm=0.2051 / localVsm=0.0104 / 362+378+379=4.9923 / r2=5.7513 / cmd=46.5487 ms`；④ 近缝 `sun-contact` GI 开 `r2=5.5339 / cmd=20.4940 ms`、GI 关 `r2=5.4351 / cmd=12.7154 ms`；⑤ 植被 `N=3 SW-OMM` 画廊 GI 开 `r2=5.2668 / cmd=52.8168 ms`、GI 关 `r2=5.1527 / cmd=36.7213 ms`；⑥ 植被真机回归 `G:r107-omm-sidecar` 与 `G:vsm-foliage-static-dynamic` 全绿（`pageErr=0 / failedReq=0 / console=3`）；全套原图与 4× 裁片目视自审通过（并如实记录 `foliage_showcase_gi_off` 侧壁镜面反光属 R4 反射域依赖 GI 缓存而非阴影问题）。
- **并行文件保护**：R2.12 未触碰 4 个并行引擎文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-），全部并行 hunks 完整保留在工作树未暂存区。
