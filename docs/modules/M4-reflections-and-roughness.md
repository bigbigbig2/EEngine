---
id: modules/m4-reflections-and-roughness
state: current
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
