---
id: performance/main-chain
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/labs/architecture-reconstruction/run.mjs
---

# V6 主链基线

度量规约与 Roofline 核算口径见 [统一性能与画质度量账本](README.md)。

## 1. V6 主链（无 GI）硬件实测基线（GTX 1650 Ti 4 GiB，1920×1080，DPR 1，Scale 1.0）

条件：Chrome Headless 156、NVIDIA Driver 581.42、i7-10750H，同资产原 Cooked Release，串行四腿 `A1→B1→B2→A2` ABBA，各腿 256 帧（自然往返 768 帧）。**注：本组数据采集于 4 GB 开发基准卡 GTX 1650 Ti（`192.0 GB/s`）；8 GB 桌面对照卡 RTX 2060 SUPER（`448.0 GB/s`）按账本双卡物理规格独立核算 Roofline 效率。**

### 1.1 各模块累计收益摘要

| 阶段 | 测试场景与条件 | 核心实测变化（GPU Production Union / Span） | 显存 / Pass 变化 |
| :--- | :--- | :--- | :--- |
| **M1**（Native TAA + `rg32uint` Seed + Present 融合 + 6 阶段晴空） | Bistro / Dungeon 静态（256 帧 ABBA） | Bistro P50 `23.07 → 19.33 ms`（`-16.2%`）；Dungeon `19.43 → 15.60 ms`（`-19.7%`）；动态太阳 P99 `18.22 → 5.90 ms`（`-67.6%`） | 活跃资源 `-123.6 MiB`，每帧 `-14` Pass |
| **M3**（VG 法线锥 + LDS 微剔除 + 共享 `FrameInstances`） | VG 压力（4096+96 实例）/ Bistro / Dungeon | VG 压力整帧 `-6.93%`（VG 子系统 `-36.67%`）；Bistro CPU `-14.85%`、Dungeon CPU `-29.04%` | VG 缓冲 Bistro `-54.3 MiB`、压力 `-174.8 MiB`，`-8~23` Pass |
| **M2**（`rgba16float` 方向光 + Surface DCE/LDS + VT 4-word） | Bistro / Dungeon 静态（256 帧 ABBA） | Bistro Union P50 `18.19 → 16.09 ms`（`-11.5%`，Scope 193 `-17.4%` / 299 `-35.9%`）；Dungeon `14.58 → 13.27 ms`（`-9.0%`） | FrameGraph 瞬态峰值 `-15.82 MiB` |
| **M5**（SSSR quarter-rate + Performance AO + Weather 单端点） | Bistro / Dungeon 运动（192 帧 ABBA） | Bistro P50 `17.30 → 15.60 ms`（`-9.85%`）；Dungeon `14.16 → 11.73 ms`（`-17.1%`） | Weather 端点 `63.28 → 31.64 MiB` |
| **M4 + M6 收敛** | Bistro 768 帧自然往返 + 冷启动 | 固定 VG 发布重放 VSM prepare `5.31 → 1.84 ms`、raster `12.52 → 11.73 ms`；自然流送 P95 仍有 **`78.1–92.4 ms`**（峰值 `106.56 ms`）；冷启动首 GPU `20.5–24.9 s`、首完整材质 `38.5–45.7 s`、视角就绪 `53.9–61.0 s` | VT copy `-66.7%`（但冷收敛仍 `36–37 s`）；Bistro 账本峰值 `~794 MB`、Dungeon `~388 MB`，释放归零 |

### 1.2 稳态逐 Scope 硬件耗时分布（GTX 1650 Ti，1080p，M3/M6 短程实测参考）

- **Bistro（最终短程 `range-bistro-B2` 各 Scope 独立 P95，不直接相加）**：
  - `NativeSurface (193)`: **`6.42 ms`**（M3 阶段 P50 `7.41 ms`，占整帧 `~40.6%`）
  - `OpaqueDirectionalLightPass (299)`: **`1.57 ms`**（M3 P50 `2.10 ms`）
  - `NativeExecutionBins (186)`: `1.44 ms` · `VG Indexed Raster (255)`: `1.38 ms` · `VG First Traversal`: `0.92 ms`
  - `NativeTaaRuntime (304)`: `1.18 ms` · `XeGTAO Resolve + Temporal`: `0.72 + 0.72 ms` · `EnvironmentResolve (164)`: `0.52 ms`
  - `SurfacePresentPass (190)`: `0.39 ms` · `HZB Recovery`: `0.33 ms` · `SSSR (quarter-rate)`: `0.20 + 0.26 ms`
- **Dungeon（最终短程 `range-dungeon-B2` 各 Scope 独立 P95）**：
  - `SSSR`: `1.25 + 2.36 ms`（大面积光滑地面）· `NativeSurface`: `2.29 ms` · `NativeExecutionBins`: `1.31 ms`
  - `OpaqueDirectional`: `1.05 ms` · `NativeTaa`: `1.05 ms` · `XeGTAO Resolve + Temporal`: `0.46 + 0.59 ms`

## 2. V2 主线终版（`V2-W4A` `c58f9064`，2026-12-08）

条件：GTX 1650 Ti 4 GB、Chrome 158，1080p 输出，三场景全特效，0 报错，12/12 现役 GPU Oracle PASS。原始数据：`.local/validation/v2-w4a-2026-12-08/v2-w4a-results.json`。工作线原文见[历史](../history/workstreams/v2-extreme-performance.md)。

| 场景 / 档位 | 帧时间 | 相对渲染架构大重构 Wave 5（`f472d90a`） |
| --- | --- | --- |
| Warehouse `0.67×`（720p 内部 + TSR） | **16.089 ms / 60.85 FPS** | — （W3 → W4A `-1.178 ms`；TSR 全屏闪烁 `-43.7%`） |
| Warehouse `1.00×` | **25.790 ms / 38.59 FPS** | `30.425 → 25.790 ms`（`-4.635 ms`） |
| Bistro `1.00×` / `0.67×` | **14.367 / 9.377 ms** | `-3.055 / -2.774 ms` |
| Sponza `1.00×` / `0.67×` | **10.896 / 6.656 ms** | `-4.039 ms` / FPS `2.23×` |

主要收益来源：混合 Scheme 2B++（`SW_CLUSTER_MAX_EXTENT_PX = 16`、保留硬件索引光栅与插值器、`NativeExecutionBins` 4 B 空 / 一致瓦片头、`deferred_pack_mrt_fast`、VT 组缓存）、半分辨率 GI 与 SSSR（6×6 LDS）、GI 4×4 探针 LDS、几何遍历与路由融合、SW 光栅 21 VGPR 瘦身、`0.67× TSR` 平衡预设。

实机否决（不要再试，除非前提改变）：

| 方案 | 实测 | 原因 |
| --- | --- | --- |
| 纯 `MaterialDepth` 统一 VisBuffer | Bistro `+6.54 ms`、Sponza `+0.94 ms` | 大三角软件顶点拉取与重心插值慢于固定功能插值器 1.7–2.4×；`emit` 全局 `atomicLoad` 撞单 L2 缓存行；去索引丢失 80% 顶点缓存 |
| 单趟 `16×8` VRS | `+2.062 ms` | 寄存器溢出 |
| 独立 `AmbientFill` RenderPass | `+0.065 ms` | DRAM 读改写 |
| 全局 Mode A `wg_lights[32]` | `+0.436 ms` | — |
| 单线程 `2×1` SSSR | 72 VGPR 溢出 | 镜面 SDF 无上限膨胀 |
| `sw_raster_64` `wg_dirty_mask` / ContactAO 6×6 LDS / TAA `pack4x8unorm` | `+0.225` / `+0.036–0.090` / `+0.065–0.240 ms` | — |
| Spec A `128w`、Pass 2A 循环 `energyCompensation`、内联深层 BVH | `+0.21` / `+0.785` / `+0.51 ms` | — |
| `512 MiB` VT 池 | 4 GB 设备换页 | — |

未做：`V2-W4B`（材质生态扩展、FogView 局部阴影、GPU 蒙皮）未开卡。

