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

**R0 阶段与 R1.01–R1.08（记录真正首用 DAG、按实际消费编译、削掉遍历入口的无关展开、压缩 SHaRC 调用树、玻璃共用段积分入口、示例离线首屏包、交付可验证 OMM、远景覆盖与遮挡同源）已全部实测收口并独立提交，现推进至 R1.09（减少到页重打包）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.09](design/eengine-universal-runbook.md#r109) | READY | R1.08（含 R0、R1.01–R1.08） | `engine typecheck` 0 错；L0 6 项点名测试 33/33 PASS（`U:foliage-impostor-math`、`C:foliage-coverage` 含标准 glTF MASK 自动 `nvtt-bilinear-coverage-v1`、`C:offline-omm-sidecar`、`foliage-optics`、`foliage-subsurface-brdf`、`foliage-wind-abi`）；真机 GPU（GTX 1650 Ti）：`r108-foliage-coverage` PASS（`bc7-rgba-unorm` 预烘单叶 `1/0/0/0` mip 1 与稀疏枝条 mip 1..2 与 CPU 对齐误差 `<=0.0044`，实时烘 `rgba8unorm` 16 视角格 mip 1..3 均值误差 `0.00005 / 0.00011 / 0.00047` 较无标定降 223–414× 且 `0` 塌陷；渐远 6 档 `mip_lod 0.4..3.25` 覆盖率 `0.3839->0.3095`，跨原 `2.5` 跳变仅 `1.88%`，背光高/低透射 `0.1645 vs 0.0648` 对标 3D VG `0.1212 vs 0.0636` 且洞穴遮挡 `0.0702` 零自亮；主视图 `1774>1468>810` 与新接通的 Impostor VSM `1140>982>550` 同步响应 `0.25/0.45/0.65`）、`G:foliage-impostor` PASS（`areaRatio=0.993`、`0` 切轨、`motionP95=0.0003 px`）、`foliage-shading-wind` PASS（`backlitGain=17.99×`、`deepShadow=[0,0,0]`、稳态/90° 转向风场重投影解析 `P95 0.0113/0.0316 px`），3 项均 `gpuErrors=0 / pageErrors=0 / failedRequests=0`（如实记录各含 1 条 harness `/favicon.ico` 403 与 Windows `powerPreference` 告警）；原图/热图/4× 裁片自审通过 | 按 Runbook R1.09 & §11.3 #6 核查 `OegPackV7.ts:701`、`ResidentClusterPage.ts:436` 与 `GeometryPageStreamingRuntime.ts` 上传（严保并行 hunks），在保留线上紧凑索引前提下于转换阶段一次生成上传布局，以 `C:geometry-page-layout`、`U:geometry-forwarded-indices` 及冷 Range Lab 串行 ABBA 验收 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.08（远景覆盖与遮挡同源）已按 Runbook 与 §11.3 #5 完成实现、实测并收口**：
  - **核心实现（以物种×视角×mip 积分覆盖与穿冠透射标定替代局部 boost，统一主图/VSM/自阴影 cutoff，并修补 4 处真机查出的生产链路缺陷）**：
    1. **离线与 Impostor 覆盖率同源（`cook-offline-scene.mjs`、`octahedral_impostor.ts`、`OctahedralImpostorBaker.ts`）**：`cook-offline-scene.mjs` 为全部标准 glTF `alphaMode: "MASK"`（`diffuse_color.a===1`、`alpha_cutoff∈(0,1]`、无自定义 graph 且未显式关闭 `preserveCoverage: false`）自动启用 `nvtt-bilinear-coverage-v1` 覆盖率拟合；`IMPOSTOR_MIP_WGSL` 移除未经证明的局部 boost（`pass_count*0.25`、`avg_alpha*1.15`）改用物理线性面积平均，`IMPOSTOR_SSAA_RESOLVE_WGSL` 移除 `mix(1.0, a.a, 0.25)` 改为精确几何覆盖；新增 `IMPOSTOR_CELL_COVERAGE_TARGET_WGSL` 与 12 步 uniform-control-flow 量化二分 `IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL`（以及 bit-exact CPU 镜像 `measureImpostorCellCoverageCpu`/`calibrateImpostorCellMipCpu`），接入 `bakeOctahedralImpostor` 与 `uploadPrebakedOctahedralImpostors`（RGBA8 与 BC7 双路径），且保持物理 `rawAlb` 链独立降采样避免跨 mip 累乘偏置，零常驻 VRAM 增量。
    2. **统一物种 cutoff、连续 LOD 过渡与穿冠背光透射标定（`octahedral_impostor.ts`）**：主可见光栅（删硬编码 `0.44` 底线）、VSM 阴影光栅（删 `0.42` 底线）、树冠自阴影（删 `0.22`）及射线 AO 共享 `impostor_effective_cutoff(meta_cutoff)`；用连续 `impostor_parallax_fade` + 最大分量归一化 `impostor_sharpen_weights`（修复 `mip_lod=2.35` 对称权重下溢 discard 缺陷）消除 `mip_lod=2.5` 硬跳变；新增物种厚度/AO 标定的 Beer-Lambert 穿冠背光透射 `impostor_canopy_transmission`，并沿像素自身太阳射线投影至树冠向阳入平面（`canopy_entry_pos`）采样外部 VSM 遮挡 `entry_vis`（避免自身 VSM 自熄同时保持外部山体/墙体/洞穴零自亮），远距边缘光泽按 `(0.35 + 0.65 * normal_spread)` 抑制防闪白。
    3. **接通 Impostor VSM 阴影消费链并修补矩形图集与物理槽位缺陷（`VsmAtlasRasterPass.ts`、`OctahedralImpostorPass.ts`、`octahedral_impostor.ts`、`FrameProgramLowering.ts` 精确 1 行传参）**：将此前未调用的 `OctahedralImpostorPass.encodeVsmShadows` 正式接入 `VsmAtlasRasterPass`（无 impostor 时严格 0 pass/0 B），修复 `IMPOSTOR_VSM_SHADOW_RASTER_WGSL` 与视口在矩形 VSM 图集下误用 `atlasWidth` 代替 `atlasHeight`（`constants.control.z`）的问题，并将 `IMPOSTOR_VSM_SHADOW_CULL_WGSL` 从假设连续 `slot = gid.x < instanceCount`（曾导致 1-based/稀疏 `GpuScene` 末槽被截断丢影）改为遍历当前世界的 `runtime.activeSlots`。
  - **实测证据（GTX 1650 Ti）**：
    - **L0 类型与点名测试**：`npm --prefix engine run typecheck` 0 错；6 项点名测试 **33/33 PASS**（`U:foliage-impostor-math`、`C:foliage-coverage` 含无 `extras.eengineFoliage` 标准 glTF MASK 自动触发 `nvtt-bilinear-coverage-v1`、`C:offline-omm-sidecar`、`foliage-optics`、`foliage-subsurface-brdf`、`foliage-wind-abi`）。
    - **真机 GPU `r108-foliage-coverage`（`.local/validation/R1.08/r108-foliage-coverage.json`，`20.3 s`，`gpuErrors=[] / pageErrors=[] / failedRequests=[]`，`console` 含 1 条 harness `/favicon.ico` 403 与 5 条 Windows `powerPreference` 告警）**：
      - Part 1A（`uploadPrebakedOctahedralImpostors`，实机 `bc7-rgba-unorm`）：`single-leaf-1000` mip 1 `raw=0 -> gpu=0.00104 vs target=0.00076`（`gpuVsCpuDiff=0`）、`sparse-twig-1000` mip 1..2 `raw=0 -> 0.02497/0.02333 vs 0.02639`、`lacy-birch` mip 1..3 `0.2358/0.2347/0.2168 vs 0.2368`、`dense-pine` mip 1..3 `0.4466/0.4503/0.4528 vs 0.4474`。
      - Part 1B（`bakeOctahedralImpostor`，`rgba8unorm`，16 有效视角格）：mip 1..3 均值覆盖误差由无标定 `0.01526 / 0.04554 / 0.10471` 降至 **`0.00005 / 0.00011 / 0.00047`**（降幅 **223–414×**，`collapsedCells=0`）。
      - Part 2（`mip_lod 0.4..3.25` 6 档渐远 + 背光透射对标 3D VG + 洞穴遮挡）：覆盖比 `0.3839 -> 0.3761 -> 0.3593 -> 0.3474 -> 0.3398 -> 0.3095`，跨原 `mip_lod=2.5` 跳变（`2.35 -> 2.65`）亮度相对差 **`1.88%`**（`0.4142 -> 0.4220`），远距无黑化（`0.3592 -> 0.4155`）无闪白（`p99 <= 0.5954`）；同帧背光 `trans=0.65` vs `0.05` 为 **`0.1645 vs 0.0648`（2.54×）**（对标同视角 3D VG `0.1212 vs 0.0636`），外墙遮挡降至 `0.0702`（降 2.34×，零洞穴自亮）。
      - Part 3（主图与 Impostor VSM 阴影 cutoff 同步 `0.25 / 0.45 / 0.65`）：主图轮廓 **`1774 > 1468 > 810 px`**，Impostor VSM 阴影 **`1140 > 982 > 550 px`**（三树全部生效且单调），对标 3D VG VSM `1975 > 1729 > 1578 px`。
    - **真机回归（`.local/validation/R1.08/{foliage-impostor,foliage-shading-wind}.json`）**：`G:foliage-impostor` PASS（`18.0 s`，`areaRatio=0.993`、`0` 切轨、`motionP95=0.0003 px`、`skyLeak=0`）；`foliage-shading-wind` PASS（`19.3 s`，`backlitGain=17.99×`、`deepShadowRgb=[0,0,0]`、稳态/90° 转向风场重投影解析 `P95 0.0113/0.0316 px`、`giCoverageDrop=0`）；两项均 `gpuErrors=[] / pageErrors=[] / failedRequests=[]`（各含 1 条 harness `/favicon.ico` 403 与 3 条 Windows `powerPreference` 告警）。
    - **视觉自审（`.local/validation/R1.08/{r108-receding-strip,r108-backlit-strip,r108-mip25-boundary-crop4x,r108-cutoff-sync-impostor-vsm,r108-cutoff-sync-3d-vsm,r108-cutoff-sync-diff-heat,r108-cutoff-025-vs-075-crop4x,m2-vg-vs-impostor,m2-angles-8way,m2-occlusion,m2-aerial-perspective}.png`）**：渐远 6 档与 `mip 2.35 vs 2.65` 4× 裁片平滑无跳变无闪白无发黑；背光对照四图与 3D VG 一致且墙后零自亮；三档 cutoff 主图与阴影同步缩小；`r108-cutoff-sync-diff-heat.png` 如实显示本影核心与空地零差，半影外环存在可见黄橙差值（`meanAbsRgb=2.8621 / maxAbsRgb=171 / diffPixelsOver4=6209`，源于 Impostor 阴影单深度面 `+0.12*R` 较 3D 树冠高度 PCSS 半影更收紧及强制重建 3D VSM 施加的 `0.01 rad` 太阳微扰），不宣称全图零差。
- **下一步（R1.09）**：按 Runbook R1.09 & §11.3 #6 推进减少到页重打包（`OegPackV7.ts:701`、`ResidentClusterPage.ts:436`、`GeometryPageStreamingRuntime.ts` 上传；严保并行 hunks），在转换阶段一次生成上传布局，以 `C:geometry-page-layout`、`U:geometry-forwarded-indices` 及冷 Range Lab 串行 ABBA 验收。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01（`9919cd8e5`）、R1.02（`6636e72eb`）、R1.03（`a17784314` + `691c55776`）、R1.04（`cbe3bab70`）、R1.05（`f7822aba2`）、R1.06（`f4ea50f63`）、R1.07（`c86975cde`），本提交为 R1.08。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts` 的 4 处并行 hunks；R1.08 仅精确暂存 `FrameProgramLowering.ts` 中 `vsmAtlasRaster` 传参 `impostors` 的 1 处独立 hunk）与全部用户文件均完整保留。
