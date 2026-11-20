---
id: performance/readme
state: current
verifies:
  files:
    - docs/implementation/eengine-v6-overall-convergence-2026-11.md
    - docs/design/eengine-architecture-review-and-convergence-plan-2026-11.md
    - docs/VALIDATION.md
---

# 性能基线摘要

本页汇总当前 `master`（`6c526446`，含 V6 M1–M6 主链，生产 GI 为 Surfel V2）的已实测性能基线。2026-11-20 W5 起生产 GI 改为方案 S，带 GI 的新整帧基线（Sponza / Dungeon / Bistro，GTX 1650 Ti）见[最终收敛执行记录 §14](../implementation/eengine-final-convergence-execution-2026-11.md)。原始超大 JSON/CSV/PNG/PDF 诊断归档已从工作树移除以降低维护与检索开销；如需追溯历史原始数据，可通过 Git 直接提取：

```bash
git show 6c526446:docs/performance/<path>
```

---

## 1. V6 主链硬件实测基线（GTX 1650 Ti 4 GiB，1920×1080，DPR 1，Scale 1.0）

条件：Chrome Headless 156、NVIDIA Driver 581.42、i7-10750H，同资产原 Cooked Release，串行四腿 `A1→B1→B2→A2` ABBA，各腿 256 帧（自然往返 768 帧）。**注意：GTX 1650 Ti 不是目标 8 GB 显卡（RTX 2060 SUPER 正式 V6 整合复测尚待执行）。**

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

---

## 2. GI V3 隔离实测基线（RTX 2060 SUPER 8 GB，未切生产）

来源：[GI 状态摘要 §2](../implementation/eengine-gi-status-2026-11.md)，Chrome 157，隔离小视口重放（非整机 Renderer FPS）：

- **19×21 隔离视口（4 Probe）**：重构前 `809` Pass / `560` Indirect（GPU P50/P95 `7.39 / 10.90 ms`）→ 有效表面预算与轮转重构后 `28` Pass / `65` Indirect（GPU P50/P95 **`1.365 / 2.915 ms`**）。
- **512-surface Radiance 隔离段**：总计 `1.027 ms`（4× shadow `~0.12–0.14 ms`，3-ray gather `0.300 ms`）。
- **尚待验证**：1080p Sponza/Bistro 完整场景与整机 Renderer 整合基准（需在 GI V3 按 [收敛规划](../design/eengine-architecture-review-and-convergence-plan-2026-11.md) 重建架构后再正式采集）。
