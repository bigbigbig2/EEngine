---
state: history
---

# V6 M1 / M3：GTX 1650 Ti 硬件记录

1080p、DPR 1、Scale 1.0，Chrome Headless，实际 NVIDIA/Turing 适配器。已记录的结论以 [M1 执行记录](../../implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md) 和 [M3 执行记录](../../implementation/eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11.md) 为准；此页保留截图与热点参考，不把单腿截图视为全画质等价证明，也不把历史结果外推到 M2。M2 尚无有效整场配对，见 [M2 执行记录](../../implementation/eengine-v6-m2-native-surface-directional-vt-execution-2026-11.md)。

| 场景 | M1 前基线 | M3 对照 A1（M1 基线） | M3 候选 B1 |
| --- | --- | --- | --- |
| Bistro | [截图](figures/bistro-initial.png) | [截图](figures/bistro-A1.png) | [截图](figures/bistro-B1.png) |
| Dungeon | [截图](figures/dungeon-initial.png) | [截图](figures/dungeon-A1.png) | [截图](figures/dungeon-B1.png) |
| VG 压力 | — | — | [截图](figures/vgstress-B1.png) |

各腿汇总 JSON 保存在 [M1 summaries](summaries/v6-m1/) 与 [M3 summaries](summaries/v6-m3/)；M1 另保留 [ABBA 合计](summaries/v6-m1/abba-report.json) 和 [Bloom / 晴空专项](summaries/v6-m1/bloom-sky-1080p-abba.json)。逐帧 `raw.json` 与资产包未纳入提交，原始观测仍在本地性能工作树的 `.local/validation/`。B 组原始记录中的 `HEAD` 可能仍是当时测量所基于的 A 组提交，因为 B 组变更在测量后才提交；原始记录用 source identity / dirty 状态区分两组。

## 2. M3 完成后（`7b84281f`）全引擎 GPU 硬件 Timestamp 完整拆解

以下数据提取自 `.local/validation/v6-m3/bistro-B2/raw.json` 与 `dungeon-B2/raw.json`（`256` 帧硬件 `timestamp-query` 窗口，排除 CPU Scopes `10..17`）：

### 2.1 Bistro（整帧 GPU Production Union P50 = `18.481 ms`）

| 排名 | Scope ID | 子系统与阶段名称 | 每帧调用数 | GPU P50 (`ms`) | GPU Mean (`ms`) | 占整帧比例 |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 1 | `193` | `NativeSurface :: encode/compute-3`（主材质恢复 + VT + 局部光/IBL） | `1` | **`7.406`** | `7.501` | **`40.6%`** |
| 2 | `299` | `OpaqueDirectionalLightPass :: position-only resolve`（全屏太阳光 + VSM 滤波） | `1` | **`2.097`** | `2.178` | **`11.8%`** |
| 3 | `131..134, 244` | **XeGTAO 合计**（`Prep 0.13` + `Main 0.33` + `Fixed 0.26` + `Resolve 0.52` + `Temporal 0.59`） | `6` | **`1.835`** | `1.914` | **`10.4%`** |
| 4 | `184, 185` | **SSSR 合计**（`dispatch 0.852` + `dispatchCommon 0.721`） | `13` | **`1.573`** | `1.633` | **`8.8%`** |
| 5 | `304` | `NativeTaaRuntime :: NativeTaa/reconstruct` | `1` | `1.180` | `1.191` | `6.4%` |
| 6 | `255` | `ViewGeometryExecution :: Geometry/indexed raster` | `2` | `1.114` | `1.178` | `6.4%` |
| 7 | `245..249` | `ViewGeometryExecution` 计算合计（`first 0.524` + `packet 0.328` + `recovery 0.197`） | `6` | `1.049` | `1.247` | `6.7%` |
| 8 | `164` | `EnvironmentResolvePass`（天空背景与大气合成） | `1` | `0.524` | `0.515` | `2.8%` |
| 9 | `186` | `NativeExecutionBins`（材质 Tile 分桶） | `2` | `0.393` | `0.390` | `2.1%` |
| 10 | `190` | `SurfacePresentPass`（融合色调映射 + 曝光） | `1` | `0.328` | `0.347` | `1.9%` |
| 11 | `122` | `HierarchicalZBuffer :: build`（含融合条件参数） | `2` | `0.328` | `0.311` | `1.7%` |

---

### 2.2 Dungeon（整帧 GPU Production Union P50 = `14.746 ms`）

| 排名 | Scope ID | 子系统与阶段名称 | 每帧调用数 | GPU P50 (`ms`) | GPU Mean (`ms`) | 占整帧比例 |
| ---: | ---: | --- | ---: | ---: | ---: | ---: |
| 1 | `184, 185` | **SSSR 合计**（`dispatchCommon 4.063` + `dispatch 0.786`，大面积光滑地面触发） | `13` | **`4.849`** | `5.111` | **`34.7%`** |
| 2 | `193` | `NativeSurface :: encode/compute-3`（主材质求值） | `1` | **`2.425`** | `2.509` | **`17.0%`** |
| 3 | `299` | `OpaqueDirectionalLightPass :: position-only resolve`（全屏太阳光 + VSM 滤波） | `1` | **`1.769`** | `1.849` | **`12.5%`** |
| 4 | `131..134, 244` | **XeGTAO 合计**（`Prep 0.13` + `Main 0.26` + `Fixed 0.26` + `Resolve 0.46` + `Temporal 0.46`） | `6` | **`1.573`** | `1.606` | **`10.9%`** |
| 5 | `304` | `NativeTaaRuntime :: NativeTaa/reconstruct` | `1` | `1.049` | `1.105` | `7.5%` |
| 6 | `245..255` | `ViewGeometryExecution` 全套合计（遍历 `0.26` + 组包 `0.26` + 光栅 `0.20` + 恢复 `0.13`） | `8` | `0.852` | `1.250` | `8.5%` |
| 7 | `164` | `EnvironmentResolvePass` | `1` | `0.459` | `0.493` | `3.3%` |
| 8 | `190` | `SurfacePresentPass` | `1` | `0.328` | `0.358` | `2.4%` |
| 9 | `186` | `NativeExecutionBins` | `2` | `0.328` | `0.360` | `2.4%` |
| 10 | `122` | `HierarchicalZBuffer :: build` | `2` | `0.328` | `0.356` | `2.4%` |
