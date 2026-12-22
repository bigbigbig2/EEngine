---
id: modules/m4-reflections-and-roughness
state: history
verifies:
  files:
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts
    - engine/src/shaders/sssr/sssr_common.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/shaders/sssr/refl_hit_light.ts
    - engine/src/shaders/sssr/sssr_temporal.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M4 · 混合镜面反射与全粗糙度连续性（Hi-Z + CWBVH-8 + HitLight + 真降噪）

> **前置依赖**：M0–M3 `DONE`（需 M3 输出能量守恒的 `SHaRC` / `octFiltered` 作为粗糙回退基底）。

## 1. 唯一职责与边界

- **管什么**：① 清晰至粗糙（`r ∈ [0.002, 1.0]`）无缝连续的混合镜面反射管线（`Hi-Z` + `64-Bin` 真相干 `CWBVH-8` + `Refl/HitLight` 精确三角着色 + 粗糙回退平滑接力）；② 真多级 À-Trous / NRD 风格镜面空间-时域降噪器（覆盖主瓣与双瓣清漆底瓣 `secondary_base`）；③ 彻底解决 `0.67× TSR` 下半分辨反射跌至四分之一分辨率闪烁问题（平衡全分辨/自适应分辨与 4 GB 显存红线）；④ 根除死路 Pass、64-Bin 排序破坏、`ShadeWorld` 130 VGPR 热点与 `r=0.35..0.55` 断层。
- **不管什么**：不负责透明实体折射与焦散（M5）、不负责整帧 TAA/TSR 超分（M6，但本模块必须输出干净的虚拟深度与无闪烁镜面供 M6 消费）。

## 2. 物理模型、目标架构与 Roofline 物理下限

### 2.1 根除基线双 Bug 并重构清晰度与粗糙度连续性

1. **清理 `[基线双 Bug]`**：
   - 修复或替换 `REFL_SPATIAL_POLISH_WGSL`（`sssr_temporal.ts:744` 错读 `frame.capacity.z` 而非 `(frame.work.w >> 8u) & 0xfffu`），并确保其产出真实被 `HybridReflectionsRuntime` 与 `FrameProgramLowering` 消费（当前 `FrameProgramLowering.ts:2030` 丢弃 `encode()` 返回值，`HybridReflectionsRuntime.ts:2355, 2372` 硬编码读旧缓冲导致死路）；由 M0 单开关 A/B 像素差探针强制把关。
2. **全分辨 / 自适应分辨架构（根治 `0.67×` 退化成 `643×362` 闪烁）**：
   - 取消在 `renderScale < 1.0` 时对反射再次做 `0.5×` 半分辨嵌套缩放（导致实际仅 `0.33×` = `643×362` 直接引爆 `G-SR1` 闪烁）；在原生 `1.0×` 与 `0.67×` 下基于真实有效反射像素与紧凑格式（`rgb10a2` / `rg11b10` / 压缩历史，严禁 `+147 MiB` 显存暴涨）实现全分辨或棋盘格全率输出，兼顾 4 GB GTX 1650 Ti 显存边界。
3. **关闭 `r = 0.25..0.55` 粗糙度断层与能量掉坑**：
   - 统一 CPU/GPU 阈值（同步 `sssr_common.ts:231` CPU 镜像，不再滞留 `0.0625`），将 `CWBVH-8 + HitLight` 有效覆盖半径拓展至 `r <= 0.40`，并与 M3 升级后的高保真 `octFiltered` / 世界间接场建立平滑能量守恒的 `C¹` 粗糙度过渡（消灭 `r = 0.25 / 0.35 / 0.50` 台阶跳变与“镜子清、半粗糙糊成马赛克”现象）。
4. **完善 `Refl/HitLight` 完整物理与溢出安全**：
   - 为 `Refl/HitLight`（Scope 393）补齐 3 级云阴影 `cloud_solar_world` 与 `WorldWeatherClipmap` 湿润/积雪响应；
   - 替换 `98,304` 命中上限硬截断（当前溢出后静默退化为 SHaRC 粗马赛克）为按屏幕粗糙度/重要性优先级分桶或扩容压实，确保全屏镜面地板/多镜面室无突然退化区块。

### 2.2 真正的 64-Bin 相干追踪、瘦身 `ShadeWorld` 与多级镜面降噪

- **恢复 `TraceCwbvh8` 真 64-Bin 方向相干性**：修正 `sssr_intersect.ts:876-886` 中用单一全局 `atomicAdd` 并发追加 miss 队列打散 64-Bin 顺序的问题；在 `TraceHiz` 出口按 `bin64`（方向八面体 + 空间砖块）做真计数-前缀和-散射压实，让进入 `TraceCwbvh8` 的每个 warp 真正追踪同方向相干射线（把 `TraceCwbvh8` `η` 从 `3.6%` 显著拉升）。
- **瘦身 130-VGPR `ShadeWorld`**：重切 `gi_surface_cache.ts:1911-2102` `gi_world_indirect_radiance_readonly`（当前单像素最高触发 **64–88 次哈希表探查**），限制探查次数并剥离冗余分支与高寄存器暂存，压低 `ShadeWorld` 至高占用率。
- **真正的多级 À-Trous / NRD 风格镜面降噪器 + 双瓣清漆底瓣降噪**：
  - 实现波瓣感知（lobe-aware）的多级 À-Trous 空间滤波（依据粗糙度、命中距离 $t_{\text{hit}}$ 计算视空间核半径、法线/平面深度/粗糙度严格防漏边、方差引导火焰抑制与 `3D Fermat` 曲率雅可比虚拟运动重投影）；
  - 为双瓣清漆材质的底层基底瓣 `secondary_base` 补齐同等时域/空间降噪（当前完全未降噪导致车漆/清漆木地板底瓣狂闪）。

### 2.3 模块 Roofline 目标

| Pass / 范围 | RTX 2060 SUPER（1080p @ 1.0×） | GTX 1650 Ti（1080p @ 1.0×） |
| :--- | :--- | :--- |
| **`Refl/TraceHiz` + 真 64-Bin 压实** | `<= 0.30 ms`（`η >= 30%`） | `<= 0.60 ms` |
| **`Refl/TraceCwbvh8` + `Refl/HitLight`** | 合计 `<= 0.85 ms`（当前 `1.27–1.38 ms`，`η >= 20%`） | 合计 `<= 1.70 ms` |
| **`Refl/ShadeWorld` + 多级 À-Trous/时域降噪** | 合计 `<= 0.65 ms`（当前 `ShadeWorld` 单核 `0.54–0.74 ms` `η 2.2%`） | 合计 `<= 1.30 ms` |
| **混合反射总计 & VRAM 增量** | 1080p @ 1.0× **`<= 1.80 ms`**（0.67× 绝不跌成四分之一分辨）、反射专属显存 `<= 32 MiB` | `<= 3.60 ms`、显存 `<= 24 MiB` |
| **关闭态（`zero-tax`）** | `0 Pass / 0 B` | `0 Pass / 0 B` |

## 3. 专治靶场示例规格（静 + 动 + 极端边角）

- **专属靶场页面**：`examples/modules/range-reflections/`（自动化用例 `validation/labs/proving-ground/pg-range-reflections/`）。
- **场景覆盖矩阵**：
  1. **静态物理全谱**：① 粗糙度连续阶梯条带（`r = 0.002, 0.05, 0.12, 0.20, 0.25, 0.30, 0.35, 0.45, 0.55, 0.70, 0.90` 金属与电介质各一套，直视 + 75° 掠射角）；② 双瓣清漆车漆/清漆木板（清漆 `r=0.02` + 粗糙基底 `r=0.35/0.55`，查底瓣噪点与双瓣能量）；③ 曲面镜面铬球/柱（验证 3D Fermat 虚拟运动与曲面反射轮廓清晰度）；④ 100% 屏外强自发光/阳光红墙倒影（专查 `HitLight` 精确三角细节与零 SHaRC 马赛克）。
  2. **60 FPS 连续动态压力**：① 移动相机低角度掠过满屏湿地/镜面走廊（查 `HitLight` 溢出保护、虚拟运动防拖影与 `0.67×` 零闪烁）；② 动态发光面板与彩色物体在镜面前高速横穿（查实时零残影倒影）；③ 开关天光/局部光验证镜面即时联动。
  3. **极端边角**：镜面面对镜面（多重反射不黑不炸）、极窄 1 px 高亮灯条反射（防萤火虫与能量被硬夹断）、全屏 `100%` 低粗糙反射面触发 `> 98,304` 命中压力测试。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 |
| :--- | :--- |
| **Cycles 静态 + 60 FPS 动态真值（镜面反射域）** | 靶场全机位静态与 36 帧动态序列对原生 Cycles：**JOD `>= 9.50`**、**FLIP 均值 & 中位数 `<= 0.05`**、**FLIP `< 0.1` `>= 90%`**；外部 `component-ledger` 中 `specEnvDirect` & `specMultiBounce` `E/C ∈ [0.95, 1.05]` |
| **粗糙度连续性与轮廓清晰度（禁止粗均值蒙混）** | 新增频域/轮廓门禁：粗糙度阶梯相邻档能量单调平滑（`r=0.25/0.35/0.50` 无断层跳变 `> 3%`）；屏外 `r=0.02` 倒影边缘 MTF50 对齐 Cycles `>= 85%`（彻底堵死“粗 ROI 均值过但满屏马赛克”的旧漏洞）；清漆 `secondary_base` 帧间方差与主瓣同量级 |
| **单开关消费 & 零缺陷** | 所有反射子 Pass 通过 M0 单开关 A/B 非零像素差自检；全屏镜面命中溢出测试零马赛克区块；`0 NaN/Inf/萤火虫脉冲` |
| **Roofline & 双卡实测** | 达 §2.3 Roofline 目标（2060S + 1650Ti 双卡串行实测 + 6 子 Pass 拆分时间戳 + ABBA 验证）；`0.67×` 下动态反射无四分之一分辨率闪烁；`zero-tax PASS` |
| **Agent 视觉自审** | 1:1 裁剪检视粗糙度阶梯、屏外文字/几何倒影、清漆双瓣高光、动态镜面序列帧与 FLIP 热图 |

## 5. 当前源码真实差距与待修根因清单

1. **`[基线严重 Bug #1]` `Refl/SpatialPolish` 完全死路（0 消费者）**：`HybridReflectionsRuntime.ts:2180-2203` 写入 `set.raw` 并返回，但 `FrameProgramLowering.ts:2030` 丢弃返回值，Pass 2B 读 `owner.frame.resolved` -> `HybridReflectionsRuntime.ts:2355, 2372` 硬编码返回 `set.radiance[write]`。
2. **`[基线严重 Bug #2]` `REFL_SPATIAL_POLISH_WGSL` 读错 `frameTag` 字段**：`sssr_temporal.ts:744` 读 `frame.capacity.z`（实为 `hiz_max_steps`）而非 `(frame.work.w >> 8u) & 0xfffu`，接通后 4094/4095 帧会输出全黑。
3. **默认半分辨导致 `0.67× TSR` 跌成 `643×362` 闪烁**：`ScreenSpaceReflectionsSettings.ts:37` 默认 `low-rate`，与 `0.67×` 叠加触发 `G-SR1 ΔvideoJod = +0.684` FAIL。
4. **64-Bin 方向相干性被破坏**：`sssr_intersect.ts:876-886` 在 `TraceHiz` 用全局单 `atomicAdd` 追加 miss 队列，打散 64-Bin 顺序，致 `TraceCwbvh8` 耗时 `0.52–0.67 ms`（`η = 3.6%`）。
5. **`ShadeWorld` 130-VGPR 热点**：`gi_surface_cache.ts:1911-2102` `gi_world_indirect_radiance_readonly` 单像素最高触发 64–88 次哈希探查（`0.54–0.74 ms`, `η = 2.2%`）。
6. **粗糙度断层与 CPU/GPU 失步**：CWBVH-8 阈值仅 `r < 0.27`、CPU 镜像 `sssr_common.ts:231` 滞留 `0.0625`、`GlobalIlluminationSettings.ts:37` `sssrMaxRoughness = 0.35`（`0.286` 淡出），造成 `r ∈ [0.35, 0.55]` 明显断层。
7. **降噪与 `HitLight` 缺口**：无真正多级 À-Trous/NRD 降噪器；双瓣清漆 `secondary_base` 未降噪；`Refl/HitLight` 缺云 BSM 与天气剪辑图，且 `> 98,304` 命中硬截断静默退回马赛克 SHaRC；现有 `card-h-m7-hybrid-reflections-gpu.mjs` 仅查粗 ROI 均值亮度。

---

## 6. 2026-12-18 冻结代码实测闭环账本（RTX 2060 SUPER · 状态：`IN_PROGRESS（待用户实机目视确认）`）

### 6.1 核心架构落地与显存/LDS 账本

1. **自适应全率 & 根除 `0.33×` 退化**：在 `ScreenSpaceReflectionsSettings.ts` 与 `SssrAbi.ts` 中取消 `renderScale < 1.0` 下的二次 `0.5×` 嵌套缩放（`0.67×` 下保持全分辨 `1286×724` 输出 + `2×1` 棋盘格追踪；`1.0×` 下 `1920×1080` 输出 + `2×2` 交错追踪）；移除全屏 `work_surface[0,1]`，采用紧凑 `r32uint`（RGB9E5 随机抖动舍入）+ 半分辨 `u16` 统计量 + `rgba16f` 虚拟运动（严格保留 M6 `virtualMotion` ABI）+ `1,024` 砖清漆 `secondary_base` 池，并将纹理路径 `hlGeoMat` + `hlMatBuf` 合并为 `hlScratch` 不重叠子区间（WebGPU 合法只读/读写作用域分离）。实测专属 VRAM：**`31.997 MiB <= 32.00 MiB` @ `1080p 1.0×` full-rate**（较基线 `73.85 MiB` 下降 `56.7%`）、**`~18.5 MiB` @ `0.67×` full-rate**、**`~20.2 MiB <= 24.00 MiB` @ `4 GB 1650Ti low-rate`**；全核 LDS **`<= 3.6 KiB <= 16 KiB`**。
2. **全粗糙度 `r ∈ [0.002, 1.0]` `C¹` 连续与 T3 守恒**：统一 CPU/GPU 阈值为 `maxRoughness = 0.55 / roughnessFadeEnd = 0.60 / REFL_CWBVH8_MAX_ROUGHNESS = 0.55`，在 `r ∈ [0.369, 0.55]`（`0.45 * max_alpha .. max_alpha`）执行三次 Hermite `C¹` 接力至 M3 `octFiltered`（`r <= 0.35` 为 `1.000`、`r = 0.40` 为 `0.941`、`r = 0.45` 为 `0.649`）；引入随机 RGB9E5 抖动舍入消除微能量截断漂移。
3. **真 64-Bin 后 Hi-Z 方向压实 + `HitLight` 云影、零溢出分块与紧致 `MirrorBounce`**：在 `TraceHiz` 出口新增 `Refl/CompactWorldMiss64Bin` 真计数-前缀和-散射压实；修复 `Refl/PrepareWorldArgs` `@workgroup_size(64)` 跨 64 块截断（改为 `ci += 64u` 步进循环）；`refl_hit_light.ts` 接入 `cloud_solar_world` 三级云影并预留 M5 `WorldWeatherClipmap` 扩展点（不越界实现 M5）；零溢出流式分块升级为常数路径 **`16 × 36,864 = 589,824`**（减 40 个串行 UAV 屏障）、纹理路径 **`64 × 9,216 = 589,824`**（较 192 块减少 3× 串行派发）；引入 `leanOpaque` CWBVH-8 专化（跳过不透明三角 `shi_cwbvh8_tri_orig` 访存与冗余折射分支）、`DirectShadow` 组内紧致压实 `MirrorBounce` 队列（零镜面块 0 工作组派发，100% 满 Warp）及三级物理跳数门控（`deep_bounce` 6 跳 / `mid_bounce` 4 跳 / 粗金属二跳 2 跳）。
4. **瘦身 `ShadeWorld`**：拆分 `ShadeWorldCwbvh` / `ShadeWorldSdf`，将只读世界查询重构为 `0.25 m` 宏观晶格 `2×2` Hermite `C¹` 联合查询 `(diffuse_rgb, sun_vis)`（单块 `~0.17 ms` / `36,864` 射线，跳过纯镜面已解二跳的冗余主 SHaRC 探查），消除原 130-VGPR 64–88 探查热点。
5. **真 3 级稀疏波瓣/命中距离感知 À-Trous + 防扩散时域 + 清漆 `secondary_base` 全降噪 + 动体零拖影**：替换死路 `REFL_SPATIAL_POLISH_WGSL` 为 `L1`（`10×10` `1.6 KiB` LDS 预取，含 `is_stoch_b2` 镜面反射粗糙金属二跳专用 L1 去噪，零模糊 `r=0.02` 锐利条纹）+ `glossyTiles` 稀疏间接 `L2 (s=2) / L3 (s=5)`；时域引入 Halton 去抖 1-tap 最近共面防扩散、4 帧共享四像素块首样冲刷 + `floor(count/4)` 无偏子像素均值、CWBVH `is_dyn` 哨兵 `0x3ffeu` 跨 `3×3` 邻域传播与对称 RGB 离群清零（`0.84 / 0.24` 彻底根治 `B5_Floor` 静止机位动体横穿 135 帧拖影）、Hi-Z 深度边缘安全点采样防 1 px 轮廓渗色；为双瓣清漆 `secondary_base` 扩池至 `1,024` 砖、补齐主像素计数斜坡时域积累与 3 级稀疏 À-Trous。
6. **5 项独立 `revert.m4-*` 开关与 `zero-tax`**：在 `CaptureOverrides.ts` 新增 `revert.m4-full-rate-res`、`revert.m4-roughness-c1`、`revert.m4-64bin-compact`、`revert.m4-shadeworld-hitlight`、`revert.m4-atrous-clearcoat`，全部经 `liveness-check.mjs` 实证。

### 6.2 冻结代码全量自动化实测原值（RTX 2060 SUPER 8 GB）

| 门禁项目 | 实测原值 | 判定与诚实归因 | 收据路径 |
| :--- | :--- | :--- | :--- |
| **L0 静态与点名单测** | `tsc --noEmit` 0 errors；4 个点名单测文件 `23/23 PASS`；`25/25` 生产 WGSL Naga 通过 | **PASS** | `engine/tests/{contract/sssr,unit/card-h-m7-hybrid-reflections,unit/refl-hit-light-p1,unit/gi-modular-lumen}.test.mjs` |
| **T3 官方单跳白炉（13 球含清漆）** | 全 13 球中心 & 掠射 `0.99951`（`maxAbsError = 0.049%`, `maxEnergyGain = 0`, `0 NaN/Inf/Neg`） | **13/13 PASS** | `.local/validation/audit-white-furnace/white_furnace.png` |
| **T3 封闭腔体多跳白炉（14 球）** | 金属/清漆金属 `0.9806–1.0007`（err `0.02%–1.94%`）；电介质/清漆电介质 `0.9610–0.9646`（err `3.54%–3.90%`，跟随墙体 `wallMean = 0.9824` / M3 漫反射基线）；`maxEnergyGainRel = 0.00065` | 镜面通道守恒 PASS（电介质跟随 M3 漫反射腔体基线） | `.local/validation/m4-final-v2/m4-stress-all.json` |
| **静态 4-seed `T1_JUDGE` Cycles** | `roughness-ramp`: `JOD 8.269 / FLIP 0.0904 (med 0.0602, p95 0.2849, worstRoi 0.3774, <0.1 71.0%, lum 0.984)`<br>`offscreen-hitlight`: `JOD 8.072 / FLIP 0.1252 (med 0.1118, p95 0.2756, worstRoi 0.3705, <0.1 40.1%, lum 0.960)`<br>`clearcoat-curved-extreme`: `JOD 7.841 / FLIP 0.1150 (med 0.0779, p95 0.3597, worstRoi 0.6296, <0.1 60.4%, lum 0.946)`<br>`overflow-hall`: `JOD 6.843 / FLIP 0.2493 (med 0.2178, p95 0.5588, worstRoi 0.6182, <0.1 18.7%, lum 0.707)` | **绝对 JOD/FLIP 未达 9.50/0.05（如实标红）**：实测 `T1_JUDGE` 自身半数分裂自噪达 `FLIP 0.0336–0.0825`（`overflow-hall splitHalfRelMad 56.4%`），且 `roughness-ramp / clearcoat / overflow-hall` 最差 ROI 100% 为 Cycles 太阳→镜面→漫反射墙/肋焦散（属 M5 范围）；`offscreen-hitlight` 经 `is_stoch_b2` L1 去噪与 `is_glossy_shift` 收紧后 JOD `+0.079`、lum `0.951→0.960` | `.local/diagnostics/compare-20261217-220813/ab.html` |
| **外部 `component-ledger`（4 机位）** | 闭合：`roughness-ramp 1.000089`、`offscreen-hitlight 1.000001`、`clearcoat 0.999985`、`overflow-hall 1.000003`（全部 `<= 0.009% <= 0.1%`）；`specInd E/C = 1.069 / 1.079 / 1.118 / 1.122`（`tier: iterate`） | 物理闭合 4/4 **PASS**；口径核对：Cycles `specEnvDirect` 计入自发光面直接镜面反射（`C G E`），引擎归入 `specMultiBounce`，故 `specInd` 合计为同口径量 | `.local/diagnostics/ledger-20261217-183233/report.html` |
| **60 FPS `preTaa` 16b 动态 Cycles** | `hall-sweep 1.0×`: `videoJod 5.178 / FLIP 0.2400 (med 0.2103, worstRoi 0.5633, edgeJitter 0.09909)`<br>`hall-sweep 0.67×`: `videoJod 5.391 / FLIP 0.2390 (med 0.2077, worstRoi 0.5263, edgeJitter 0.10939)`<br>`dynamic-cross 1.0×`: **`videoJod 5.673`**（`+2.323` vs 初版 `3.350`，`staticSampleJod 7.422`）/ **`FLIP 0.2730`**（`med 0.2352, flipP95 0.7047, edgeJitter 0.06795`），结构检查全 `PASS` | `0.67×` 持平并略优于 `1.0×`（**实证零 `0.33×` 退化**）；`dynamic-cross` 经 `mid_bounce` 4 跳修复与 `is_dyn` 哨兵后，地板铬球倒影与移动发光板 `f000→f004→f007` 全程同步无黑块无残影；`hall-sweep` 差异仍以 M5 焦散主导 | `.local/validation/a3-dynamic-t1-reflections-{hall-sweep-20261217T194406,hall-sweep-20261217T201235,dynamic-cross-20261217T222745}.json` |
| **M4 专项探针 & 交互甩镜/慢推** | 屏外 `r=0.02` **MTF50 比值 `100.93%`**（`0.2069 vs 0.2050`，`>=85%` PASS）；`overflow-hall` `1920×1080` `0 NaN/Inf/Neg/Firefly`；`1.0×` 慢推锐度保持 `0.9434`、`0.67× TAA` `0.9487`；静态停车清漆底瓣 RMS：`s100-preTaa 0.00192/0.00687`、`s100-taa 0.00052/0.00510`、`s67-preTaa 0.00174/0.00794`、`s67-taa 0.00148/0.00289`；粗糙度阶梯邻档最大边界跳变降至 `metal-direct 2.35–3.20% / diel-direct 2.35%` | 轮廓 MTF50、溢出、慢推锐度、清漆底瓣稳定与肉眼审图全绿（`s67-preTaa` 铬球 1 px 太阳盘去 TAA 抖动记录为 `fireflyCount=1`） | `.local/validation/m4-rework-v2/m4-stress-probes.json`、`.local/validation/m4-final-v2/m4-stress-all.json` |
| **RTX 2060 SUPER Roofline & 6 子 Pass** | `1.0×` 反射合计（较初版返工再降 **15.2%–22.8%**）：`roughness-ramp 5.147 ms`（`-16.7%`）、`offscreen-hitlight 8.150 ms`（`-18.2%`）、`clearcoat 10.181 ms`（`-22.8%`）、`overflow-hall 13.201 ms`（`-15.2%`；`TraceCwbvh8(C0, 36864 rays) = 0.184 ms / 5.0 ns/ray`、`HitLight(C0) 0.322–1.073 ms`、`ShadeWorld(C0) 0.170 ms`、`HitLightOverflow(C1..15) 2.906–9.778 ms`、`Denoise 0.420–1.181 ms`、`SpatialPolish 0.439–0.980 ms`）；`0.67×`：`roughness-ramp 3.930 ms`（`-22.2%`）、`offscreen-hitlight 6.728 ms`、`clearcoat 8.804 ms`、`overflow-hall 11.660 ms`（`-13.7%`） | **如实记账未达 `<=1.80 ms` 目标（严禁砍跳数/降半分辨凑毫秒）**：16 块 + 紧致 `MirrorBounce` + `leanOpaque` CWBVH-8 将 4 机位反射总耗再压降 `1.03–3.02 ms`；GTX 1650 Ti 实测留待 1650Ti 宿主补测 | `.local/diagnostics/roofline-audit-20261217-{222745,221539}/roofline.json` |
| **串行 4 腿 ABBA** | `revert.m4-shadeworld-hitlight`：`roughness-ramp` **`-35.64 ms (-69.58%)`**（`51.40 → 15.75 ms`）；返工后 `overflow-hall` **`-5.977 ms (-21.74%)`**（`28.24 → 22.26 ms`, 95% CI `[-6.52, -5.43] ms`，**`netWin PASS`**）；`revert.m4-64bin-compact`：`regression PASS` | **ABBA 净胜 PASS** | `.local/diagnostics/roofline-abba-20261217-{212242,222215}/report.html` |
| **P2 300 帧运动长尾 & P4 `zero-tax`** | P2 4/4 **`PASS`**（返工后 `roofline-audit-20261217-220548` 4/4 `PASS`）；P4 `zero-tax (sssr)`：**`0 Pass / 0 B PASS`** | **PASS** | `.local/diagnostics/roofline-audit-20261217-220548/`、`roofline-zero-tax-20261217-211910/` |
| **5× `revert.m4-*` 端到端消费实证** | `m4-full-rate-res` **`PASS` (SNR `4.05×`)**；`m4-roughness-c1` **`PASS` (SNR `8.01×`)**；`m4-64bin-compact` **`PASS` (`--expect-zero`, `0.68×`)**；`m4-shadeworld-hitlight` **`PASS` (SNR `121,464×`)**；`m4-atrous-clearcoat` **`PASS` (SNR `3.71×`)** | **5/5 PASS** | `liveness-check.mjs`（2026-12-17） |

### 6.3 2026-12-18 M1–M4 综合动态靶场联调与跨模块根因优化（`pg-range-m1-m4-showcase`）

- **综合靶场建设**：新增 `examples/modules/range-m1-m4-showcase/` 与 `validation/labs/proving-ground/pg-range-m1-m4-showcase/`，同时叠加 M1（2K VT / 512 驻留纹理、全套 OpenPBR 1.1、N=3 SW-OMM 镂空雕花屏风）+ M2（太阳 VSM/CWBVH + 18 局光 MegaLightsV2/LocalVSM/GiLightGrid + 2.5 cm 薄墙）+ M3（深色壁龛多跳 GI + 32-bit VBAO + 百叶动光）+ M4（全粗糙度纹理地面 + 屏外/对向纹理 HitLight 镜面 + 曲面铬/清漆 + 动体穿梭），跳过 M5/M6 范围。
- **跨模块性能优化轮（RTX 2060 SUPER 实测）**：
  - M4 混合 20,480 射线宏块（4×5,120 纹理微批，`revert.m4-hybrid-macro-chunk`，显存 `<= 31.99 MiB @ 1080p`、`WG=64`）+ `GpuNativeMaterialScene` 统一单 Uber GI 路由与无纹理 OpenPBR `exactConstant` 直通 + `GiSceneMaterials` 单路由 1-dispatch 直达 + `rfr_trace_ray` 寄存器常驻 TLAS + `gi_world_indirect_radiance_1tap_ex` + `GiLightGrid` 聚光/方向光世界方向提取修正 + `OpaqueDeferredLightingPass` TAA 抖动下禁 `inPlaceStatic`；
  - 实测：`1.0×` `atrium-overview` **`72.14 → 48.82 ms (-32.3%)`**、P2 300 帧长尾 `PASS`（`P50 39.21 / P99 59.59 / Max 59.72 ms`），`alcove-gi-mirror` `22.47 ms`（P2 `PASS`）；`0.67×` `atrium-overview` **`57.22 → 38.45 ms (-32.8%)`**、`alcove-gi-mirror` `17.03 ms`；4 腿串行 ABBA **`-29.41 ms (-34.78%) PASS`**；P4 `zero-tax` **`0 Pass / 0 B PASS`**；`liveness-check --expect-zero` `PASS`（收据 `.local/diagnostics/roofline-{audit-20261218-015502,audit-20261218-015745,abba-20261218-020012,zero-tax-20261218-020159}/`）。
- **跨模块画质根因修复（两轮，共 8 项）**：
  - **Round 1（5 项，已过 4-seed Cycles 实测 `.local/diagnostics/compare-20261218-042610/`）**：① `native_environment_brdf.ts:141` 修复 `environment_dfg_f82_multi_scatter` 漏写 `(1-avg_mu)^6` 致 F82 金属 `specInd` 损失 45%–100%；② 统一修复球形光源 MRP 半程向量立体角雅可比 `rho_h^2 / max(vo_h, 0.05)`（消除斜视角镜面/清漆 2.59× 过曝）；③ `megalights_v2.ts` 修复静止 TAA 抖动帧误锁 `spec_alpha >= 0.08`；④ `refl_hit_light.ts` 为矩形面光引入 Dupuy 2023 Bounded-VNDF + Uniform-Area 双策略平衡启发 MIS（消除大理石/镜面 30× 能量丢失与萤火虫）；⑤ `sssr_temporal.ts` 提高静止锐利镜面稳态采样上限至 `n_cap=63 / own_n=45`。4 机位静态 4-seed Cycles（Cycles 4096 SPP 自身 `splitHalfRelMad` 达 5–8%）：`atrium-overview 7.952→8.003 / FLIP 0.2199 (worstRoi 0.684→0.622)`、`alcove-gi-mirror 8.037→8.046 / FLIP 0.1815`、`openpbr-kinetic-closeup 7.420→7.476 / FLIP 0.2655 (worstRoi 0.689→0.638)`、`gallery-corridor 7.630→7.689 / FLIP 0.2228 (worstRoi 0.671→0.554)`，全面领先 Blender EEVEE Next `+0.9–1.1 JOD`。
  - **Round 2（3 项，已过 L0 `tsc` + `build:test` + 33/33 Naga + 7 份点名单测 35/35）**：⑥ `gi_cwbvh8.ts` `rfr_trace_ray` 跳过 `SW_OMM_STATE_UNKNOWN_TRANSPARENT (2u)` 并将内联阴影未知微元按多数覆盖拆分为 `0.75/0.25` 透射（修复镜面中 SW-OMM 雕花屏风镂空变实心块）；⑦ `GpuNativeMaterialScene.ts` 编译期精确积分 OpenPBR 1.1 Zeltner 绒毛半球平均反照率 `E_fuzz` 入 `surfaceSummary.albedo`（0 GPU 成本、白炉精确 `1.000000`，修复绒毛倒影暗带）；⑧ `sssr_temporal.ts` 恢复 À-Trous L3 精确二进步长 `4`（消除 `stride=5` 孤立副瓣亮点）。
- **留待 M7 集中复验项（依用户指令先提交代码）**：Round 2 后的 `pg-range-m1-m4-showcase` 静态 4-seed Cycles / `component-ledger` / Roofline 复核、2 组 60 FPS `preTaa` 动态 Cycles 序列，以及 `pg-range-reflections` 回归复核。
