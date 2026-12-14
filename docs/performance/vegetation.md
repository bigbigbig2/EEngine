---
id: performance/vegetation
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/labs/pine-forest/v0-run.mjs
    - validation/labs/pine-forest/v0-q-metric.mjs
---

# 植被实测

度量规约与 Roofline 核算口径见 [统一性能与画质度量账本](README.md)。设备：RTX 2060 SUPER 8 GB，Chrome（Headless 157/158），1920×1080，SSE 4，VSM 开。原始数据在 `.local/validation/`，不入库。逐次过程见 Git 历史（`b166c43d` 及之前）。

## 现役基线（新设计的出发点）

| 项 | 值 | 来源 |
| --- | --- | --- |
| Bistro 1080p 非植被零税基线（`ad7efeb3`，VSM 开、GI 关） | `nativeScopeSumMs` P50 **12.06 ms** / P95 **12.58 ms**；`surfaceScopeSumMs` P50 **7.60 ms**；scope 299 **0.983 ms**；0 错误 | `.local/validation/phase1-bistro-precull/summary.json` |
| **M1 实测 · Bistro 1080p 零回归（V5）** | `nativeScopeSumMs` P50 **12.19 ms**（`+0.13 ms ≤ +0.15 ms` 门槛），`surfaceScopeSumMs` P50 **7.67 ms**（`+0.07 ms`），scope 299 **0.983 ms**（完全零税），scope 328 `GlobalWindField` **0 次派发**；0 错误 | `.local/validation/m1-bistro-regression/summary.json` |
| **M1 实测 · 1080p 200 棵风动 SSS 树（VSM 开、GI 关）** | `GlobalWindField` 显存 **1.00 MiB**（`1,048,640 B`）；scope 328 P50 **0.000 ms** / P95 **0.066 ms**；scope 255 光栅 `0.131 → 0.131 ms`；scope 299 定向光 `0.655 → 0.655 ms`；scope 193 `NativeSurface`（双帧风动 + Filament 直光/IBL 次表面）`1.311 → 1.507 ms`（**`+0.196 ms ≤ 0.8 ms`**）；0 错误 | `.local/validation/m1-foliage-perf/summary.json` |
| **M1 实测 · `foliage-shading-wind` 实机 GPU Oracle（G3–G6）** | Filament 逆光增益 **2.762×**（≥1.8×）、深影 **`[0,0,0]`**、IBL 增益 **1.445×**（≥1.15×）、零透射差 **0**；GI 强风探针覆盖 **100.0% → 100.0%**（掉率 **0.00%** ≤2%）；双帧运动向量：首帧 **`0.000000 px`**，稳态解析 P95 **`0.0111 px`**（刚体基线 26.28 px），90° 突变+2×风速 P95 **`0.0313 px`**（刚体基线 100.65 px），停风回静 P95 **`0.0196 px`**；无顶点色根部偏移 **`0.000 px`**，边缘摆入树 **8,502 px**，动态 patch 归位 **`0.000 px`** | `.local/validation/m1-foliage-oracle/summary.json` |
| **M2 实测 · Bistro 1080p 零回归（M2-G7 / V5）** | `nativeScopeSumMs` P50 **12.19 ms**（相对 M1 **`+0.000 ms`**，相对 `ad7efeb3` `+0.130 ms ≤ +0.15 ms`），scope 245 `cull_instances` **0.131 ms**（零税），scope 299 **0.983 ms**（零税），scope 328/329/330/331 全部 **0 次派发**；0 错误 | `.local/validation/m2-bistro-regression/summary.json` |
| **M2 实测 · 10,000 棵树 1080p Impostor 压测（M2-G6）** | Visibility-Buffer Impostor（Scope 329 `r32uint` + Scope 331 1× Deferred Compute）：默认 48 px 混合档（近 VG + 远 Impostor）总 Impostor P50 **`0.590 ms`**（329 `0.262 ms` + 330 `0.000 ms` + 331 `0.328 ms`，优于 `≤ 1.2 ms` 硬门与 `≤ 0.8 ms` 目标，较否决的前向 MRT `3.08 ms` 提速 **5.2×**）；全 10,000 棵强制 Impostor 329 `0.459 ms` / 331 `0.786 ms`；1080p 过渡无接缝、0 错误 | `.local/validation/m2-impostor-perf/summary.json` |
| **M2 实测 · `foliage-impostor` 实机 GPU Oracle（M2-G3–G5）** | VG/Impostor 轮廓面积比 **0.964**（4,373 vs 4,536 px）；360° 8 方位 + 45° + 80° 顶视全无破洞/双尖分裂；太阳法线响应 `+X 3.199×` / `-X 3.242×`；反向 Z 视差深度遮挡前 VG 盒零泄漏（`0 px`）且完全遮挡后 VG 盒（`438 px`）；双轨分流近景 100% VG / 远景 100% Impostor，±5% 抖动 20 帧 **0 次振荡**（双轨均 0）；`TemporalSeed` 运动向量 P95 **`0.0010 px`**（≤0.25 px）、天空泄漏 **`0`**；Takram 大气透视 1.2 km B/G 蓝移 `0.329 → 0.484` | `.local/validation/m2-impostor-oracle/summary.json` |
| **M3 实测 · Bistro 1080p 零回归（M3-G7 / V5）** | `nativeScopeSumMs` P50 **12.19 ms**（相对 M1/M2 **`+0.000 ms`**，相对 `ad7efeb3` `+0.130 ms ≤ +0.15 ms`），scope 299 **0.983 ms**（`bendSss=false` 零增绑零税），scope 245 **0.131 ms**，scopes 328–335 全部 **0 次派发 / 0 B 分配**；0 错误 | `.local/validation/m3-bistro-regression/summary.json` |
| **M3 实测 · 1080p 215,000+ 程序化草叶 + Bend SSS 压测（M3-G6）** | 双层 215,282 可见弯曲草叶（`GpuScene` 实例数 = **`1`**，严守 V1）：起伏 200 m 丘陵全屏草海通道 B P50 **`1.376 ms`**（332 `0.197` + 333 `0.393` + 335 `0.786 ms`，`≤ 1.4 ms`）、Bend SSS Scope 334 P50 **`0.197 ms`**（`≤ 0.35 ms` 硬门 & `≤ 0.25 ms` 目标）；**4 km²**（`2000×2000 m`，215,145 可见草叶）通道 B P50 **`0.721 ms`**（332 `0.131` + 333 `0.328` + 335 `0.262 ms`）、Bend SSS **`0.197 ms`**、整帧 **`6.84 ms`（~146 FPS）**；0 错误 | `.local/validation/m3-ground-cover-perf/summary.json` |
| **M3 实测 · `foliage-ground-scatter` & `bend-sss-contact` 实机 GPU Oracle（M3-G3–G5）** | V1 隔离 `3 → 3`（38,578 草叶零进 `GpuScene`）；前 VG 遮挡 0 泄漏、密度=0 泥路 `0 px`、>70° 悬崖 `0 px`；Filament 逆光次表面增益 **`1.619×`**（≥1.35×）；`TemporalSeed` 运动向量 P95 **`0.0014 px`**（≤0.25 px）且风动帧产出连续运动向量；Bend SSS 细杆接触阴影 `413 px` / 最大亮度跌落 `0.41`、空旷受光面 **`1.000`** 零伪自阴影、屏边 **`1.000`** 零伪影、草海压实比 **`0.648`**、屏内/屏外太阳均无条纹 | `.local/validation/m3-ground-scatter-oracle/summary.json` · `.local/validation/m3-bend-sss-oracle/summary.json` |
| **M4 实测 · 1080p 千棵风动林 + 14 座静态高模建筑三方 A/B（M4-G6）** | 1,000 棵风动树（6 近景 `<35 m` + 994 中远景 `≥35 m`）+ 14 座石亭 + 32k 地形：① **无截断全林吹风**（`D_wpo=512, sep=false`）：脏页 `1,329`、VSM 总 **`7.406 ms`**（光栅 `6.619 ms`）、三角 `768,682`、incidences `7,706,594`、整帧 `16.424 ms`（60.9 FPS）；② **仅 WPO 截断**（`D_wpo=35, sep=false`）：脏页 `340`（**-74.4%**）、VSM 总 `5.767 ms`、静态 incidences `7,424,996`、整帧 `13.980 ms`；③ **完整 M4 静动分离**（`D_wpo=35, sep=true`）：脏页 `341`（**-74.3%**）、VSM 总 **`0.721 ms`**（**10.27× 提速**，光栅 **`0.328 ms` / 20.2× 提速**）、Scope 336 P50 **`0.000 ms`**、三角 `8,179`（**-98.9%**）、incidences `105,393`（**-98.6%**）、整帧 **`8.614 ms`（116.1 FPS，省 7.81 ms/帧）**；0 错误 | `.local/validation/m4-vsm-foliage-perf/summary.json` |
| **M4 实测 · `vsm-foliage-static-dynamic` 实机 GPU Oracle（M4-G3–G5）** | Phase A 稳态 `dirtyCount=0`、`staticAtlasBytes=64 MiB`；Phase B 连续 6 帧强风 `staticDirtyPages=0`、`staticTriangles=0`、`dynamicOnlyPages=256`、`sourceCount=1`、近树影变化 `8,362 px`（`maxDelta=0.567`），同页静态建筑影 `4,200→4,200 px`、`staticShadowMeanDelta=0.00000`；Phase C 全林退至 `≥35 m` 强风 4 帧 **`dirtyCount=0, triangles=0`**；Phase D 跨界回归 + 停风 `dirtyCount=0` + `sep false↔true` 切回降 **14×** meshlet / **13.1×** 三角；3 帧截图目视锐利零块状伪影 | `.local/validation/m4-vsm-foliage-oracle/summary.json` |
| **M4 实测 · Bistro 1080p 零税回归（M4-G7 / V5）** | 全部触及/几何/光照 Scope 零回归：Scope 299 `0.983 ms`（`+0.000`）、247 `0.918 ms`（`+0.000`）、255 `0.524 ms`（`+0.000`）、244 `0.262 ms`（`+0.000`）、245 `0.131 ms`（`+0.000`）；Scopes 328–336 全部 **`null`**（0 次派发），`staticAtlasDepth` 惰性未分配（`0 B`）；本轮后台 28% 桌面 GPU 负载下未改动 Scope 193 上浮 2 量子（`nativeScopeSumMs` P50 `12.39 ms`），0 错误 | `.local/validation/m4-bistro-regression/summary.json` |
| **M5 实测 · 原版 `polyhaven_pine_fir_forest.blend` 1080p 双通道全链路 5 档（M5-G2–G4）** | 未修改原版 `.blend` 离线整株导出（59 原型 / 910,049 唯一三角 / 48.9 MiB，46 树种实机 GPU 烘焙 Impostor `2.22 s`，**零资产特化引擎代码**）：通道 A `GpuScene` 实例 **`7,865`**（较旧 2,068,190 拆件降 **`263×`**），通道 B 实时散射 **`154,840`** 草叶且 `GpuScene` 增量 **`0`**（V1）；全部 5 档 0 错误、`failure=0`、`staticDirtyPages=0`、`staticTriangles=0`：① **`dense-forest-rigid-vsm`**（`D_wpo=0` 高帧率刚体 VSM 档，主视 M1 风/SSS + M2 + M3 154,840 草叶 & Bend SSS + VSM 全开）：P50 **`16.32 ms`（61.3 FPS，较旧 207 万拆件 5–10 s 提速 306×–613×）**（M1 `0.000`、M2 `0.655`、M3 `0.852`、Bend SSS `0.197`、VSM `1.245 ms` / `dirtyCount=0`）；② **`terrain-far`**（全景 `D_wpo=12`）：P50 **`17.10 ms`（58.5 FPS）**（M2 `1.049`、M3 `0.262`、Bend SSS `0.197`、VSM `1.835 ms` / `dirtyCount=0`）；③ **`needle-backlight`**（逆光 `D_wpo=12`）：P50 **`17.04 ms`（58.7 FPS）**（`dynamicOnlyPages=256`、VSM `8.454 ms`）；④ **`ruins-clearing`**（Montaigle 遗迹静动 VSM `D_wpo=12`，151,228 草叶）：P50 **`22.02 ms`（45.4 FPS）**；⑤ **`dense-forest`**（密林 `D_wpo=12`，154,840 草叶）：P50 **`23.99 ms`（41.7 FPS）**；4 张 1080p 截图目视审查全部无破洞、无伪影 | `.local/validation/m5-pine-forest-bench/summary.json` · `m5-*-1080p.png` |
| **M5 实测 · 终验 Bistro 1080p 零税回归（M5-G7 / V5）** | `nativeScopeSumMs` P50 **`12.19 ms`**（相对 M1/M2/M3 **`+0.000 ms`**，相对 `ad7efeb3` `+0.130 ms ≤ +0.15 ms`），`surfaceScopeSumMs` P50 **`7.73 ms`**，Scope 299 `0.983 ms`、247 `0.918 ms`、255 `0.524 ms`、245 `0.131 ms` 零回归；Scopes `328–336` 全为 **`null`**（0 次派发），0 错误 | `.local/validation/m5-bistro-regression/summary.json` |
| **R1–R4 重构实测 · `procedural-forest` 1080p 全链路（FSR3 `0.77×`）** | 3,029 树/灌木/巨岩实例 + 12 树种 BC7 Impostor + 通道 B 地被 + 天空云 + VSM + SSSR + XeGTAO：整机稳态 Live VRAM **`1,126.3 → 719.10 MiB`（-36.2%）**（`OctahedralImpostorAtlas 256.4→64.37 MiB`、`ViewGeometryExecution 379.4→173.65 MiB`、`ShadowMeshletBounds 64–96→32.00 MiB`、流式页池 **`0` 失败**）；`ridge-overlook (imp=360)` **`61.42 FPS / 16.12 ms`**（突破 60 FPS，Scope 331 `1.60→0.66 ms`、VG packet `2.5→0.72 ms`、0 脏页 VSM `1.44→0.13 ms`）；默认 `imp=260` 下 `ridge-overlook` **`55.99 FPS / 17.56 ms`**、`meadow-clearing` **`48.00 FPS / 20.38 ms`**、`trail-hero (imp=165)` 稳态 **`47.40 FPS / 20.91 ms`**（基线 `35.7 FPS / 28.0 ms`）；VSM 脏页风暴 **`83.6 → 1.38 ms`（60× 提速，稳住 `41.37 FPS`）**；9 项实机 GPU Oracle 全 PASS、0 错误 | [重构工作线日志](../history/workstreams/foliage-vg-vsm-refactor-log.md) |
| **R1–R4 重构实测 · Bistro 1080p 零税回归** | Scopes `328–336` 全为 **`null`**（0 次派发），Scope 299 **`0.983 ms`**、247 **`0.918 ms`**、255 **`0.524 ms`**、244 **`0.262 ms`** 零回归，Scope 249 **`0.328 ms`**；0 错误 | `.local/validation/refactor-bistro-regression/summary.json` |
| **Card G.5 实测 · 稀疏索引 `N=3 SW-OMM` 与零 `RT3` 植被光学** | `SparseOpacityMicromapN3`（`12 B/32 tri` 头 + 仅 `Mixed` 三角 `16 B` 块，不透明几何 `0 B`）实测松针卡 **`4.25 B/tri`**、AlphaTest 阴影跳过率 **`96.44%`**、GPU `4096/4096` 逐比特零 Alpha 误差；退役全屏 `RT3` 后八面体与 `Extended-Sparse HW MRT` 植被光学全绿：`foliage-shading-wind`（`backlitGain = 2.23`、`iblGain = 1.272`、`zeroWeightControlDiff = 0`、`windGiCoverage = 1.0`、`dynamicPatchReturnErrPx = 0`）、`foliage-impostor`、`pine-needle-renderer` 全 `PASS` | `engine/tests/oracle/card-g-surface-closure-vt-gpu.mjs` · `foliage-shading-wind` |
| Pine 全量作者实例（历史参考） | 2,068,190（树零件 1,190,538 / 4,008 棵；地被 877,652） | `forest-cook-source-v2/source-assembly.json` |
| 树原型三角 | 唯一零件 259 万；逐棵展开 6,134 万（约 24 倍） | 同上 |
| 全量密林稳态 | 600 s 内不收敛；光视图每帧访问约 1,230 万节点，单帧 5–10 s | `stream-attr-20261127/`、`shadow-lod-20261127/` |
| 光视图 LOD 修复（`58826d58`） | 15k 失效窗口 GPU 合计 613.6 → 137.4 ms，峰值帧 264 → 81.5 ms；120k 首帧到 view-settled 257 → 29 s；阴影 A/A 与改前改后 clip 级差异均为 0 | `shadow-lod-20261127/` |
| 12k 逐株裁剪稳态（`c50-takeover` 机位） | GPU 中位 7.77 ms、p95 8.1–9.0 ms；主视图访问节点 41,845、选中簇 5.6 万、三角 2.53M；截断 0 | `vegetation-v0-c50-takeover-20261127/` |
| packet 三角载荷 | 约 2.4M 三角/帧开始截断（细 SSE 下） | `vegetation-v0b-canopy-gpu-20261127/` |

## 已否决路线的关键证据（不再重开）

| 路线 | 结论 | 关键数字 |
| --- | --- | --- |
| 单株离线减面（Pine C50） | 画质合格（前光 112–320 px，背/顶光 160–320 px），**不净赚** | 0/50/100% 接管 GPU 中位 7.77/7.75/7.77 ms；100% 只少 0.6% 三角（生产簇 LOD 已选粗切割）；画外阴影投影少 20%、IoU 0.664 |
| 合成阔叶各简化档 | 可证否决 | 三光向全部失败，B50 背光亮度 0.872–0.882 |
| 远景 tile 合并（冻结配方） | 可证否决 | near 档能量 0.891、亮度 0.879；S 线 15k `E/N 15.3`，约为删 1/4 株负例的 2 倍 |
| 卡片簇 C1 | 结构性否决 | 64 张/tile 只承接 69.6% 源面积；针叶不透明面积只占投影 8–13%，阈值 MASK 后卡片为空 |
| 生产簇 LOD 远景覆盖（G2 现状） | 远景丢覆盖，随距离加重 | 生产 SSE4 相对细端：near 0.972/0.954，mid 0.880/0.814，far 0.747/0.646（能量/亮度）；单株 112/80/48 px 能量 0.953/0.928/0.825 |

## 画质判定器（保留）

`v0-q-metric.mjs` v2：能量、亮度冻结 `0.95–1.05`；形状门 `E_σ ≤ max(3N_σ, E_lod,σ)`，σ ∈ {1, 2, 4} px 全部满足；判定器适用 = A/A 过、生产 LOD 锚点（A@SSE4 对细端，256 相位）在带内、删除负例（B25）与保能量负例（1 px 平移、绕竖轴 15°）都判失败。模块 C（impostor）与 G2 沿用。
