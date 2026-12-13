---
id: performance/pso
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/labs/architecture-reconstruction/run.mjs
---

# 材质 PSO 冷编译

度量规约与 Roofline 核算口径见 [统一性能与画质度量账本](README.md)。

## 2.6 材质 PSO 冷编译（2026-11-21，RTX 2060 SUPER 8 GB，驱动 610.88，i7-11700 8C/16T，Chrome 156，`1203a2f2`）

工具 `validation/labs/pso-compile-attribution/`（页面外部采集，不改 engine/src）；原件 `.local/audit/pso-compile/2026-11-21T04-48-30.393Z-bistro-capture/`。时间为 `performance.now`，从页面导航起算。这是本仓库第一组 RTX 2060 SUPER 冷启动数字，不能直接与上文 1650 Ti 的冷启动比较。

| Bistro 一次冷加载 | 值 |
| --- | ---: |
| 初始化完成 / 首次提交 / 首个完成帧 | 2.3 / 15.2 / 15.5 s |
| 材质 PSO 编译窗口（第一个 shader module 创建到最后一个 PSO 完成） | 7.4 → 26.6 s（19.2 s） |
| **首个完整材质** | **28.0 s** |
| 材质 PSO 数 / 编译时长和 / 有效并行 | 50 / 70.9 s / 3.69（并发上限 4） |
| 单 PSO 中位 / 最大 | 1.25 / 4.41 s |
| WGSL 合计 / 中位（去注释） | 3.58 MB / 70.0 KB |

| 编译时间与… 的相关（50 个 PSO） | r | 对数斜率 |
| --- | ---: | ---: |
| 展开（内联）后的规模 | 0.98 | 1.09 |
| 展开后的纹理采样数 | 0.98 | — |
| 去注释的源码大小 | 0.76 | 2.13 |

展开规模按函数定义文件归类：`virtual_texture` 41%、材质常量读取等多处同名函数 10%、`resident_geometry` 6%、`resident_surface_reader` 5.5%、`native_temporal_seed` 5.4%、`native_environment_sample` 5.0%，其余各 < 5%。

| 空白页重放（同 50 个 PSO，每种并发一个全新 Chrome，关闭 shader 磁盘缓存） | 并发 4 | 1 | 8 | 12 | 4（复测） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 编译窗口（s） | 16.2 | 44.8 | 10.4 | 8.9 | 15.9 |
| 编译时长和（s） | 62.6 | 44.1 | 79.8 | 93.7 | 62.1 |
| 单 PSO 中位 / 最大（s） | 1.21 / 3.76 | 0.83 / 2.54 | 1.55 / 4.32 | 1.85 / 5.02 | 1.23 / 3.55 |

重放的 4 路窗口（16 s）比场景内（19 s）短约 15%，差值是场景加载同时占用的 CPU。编译期间的帧间隔与稳态 GPU 时间本次未测。

**收尾（1a 编译并发 8 + 1b VT helper 单调用点，同机同 Chrome，工作树未提交）**。原件 `.local/audit/pso-compile/{baseline-b-capture,1a-c8-capture,1a-c12-capture,1b-c8-capture,final-capture,milestone-*}/`。

| Bistro 冷加载 | 基线 ×2 | 1a（并发 8） | 1a 试 12（未采用） | 1a + 1b ×2 |
| --- | ---: | ---: | ---: | ---: |
| 首个完整材质（s） | 28.0 / 28.6 | 22.4 | 20.5 | **18.3 / 17.5** |
| 编译窗口（s） | 19.2 / 19.6 | 13.2 | 11.6 | 10.1 / 8.4 |
| 编译时长和（s） | 70.9 / 72.3 | 93.8 | 106.3 | 71.9 / 58.0 |
| 首次提交 → 首个完整材质：rAF > 50 ms 次数 / 最大（ms） | — / 1, 116 | 2, 100 | 4, 117 | 3, 106 / 3, 95 |
| 展开规模合计 / 其中 VT（MB） | 8.49 / 3.48 | 同左 | 同左 | 5.30 / 0.81 |

| 空白页重放（同一批 50 个 PSO） | 并发 4 | 并发 8 |
| --- | ---: | ---: |
| 改写前源码（s） | 14.9 | 11.2 |
| 改写后源码（s） | 9.0 | 5.8 |

| 稳态 ABBA（256 帧时间戳，1080p） | A1 | B1 | B2 | A2 |
| --- | ---: | ---: | ---: | ---: |
| GPU union P50 / P95（ms） | 8.32 / 9.31 | 8.32 / 10.42 | 8.19 / 8.59 | 8.52 / 8.91 |
| NativeSurface（193）均值 / P95（ms） | 3.73 / 4.33 | 3.93 / 5.64 | 3.45 / 3.67 | 3.69 / 3.93 |

画面（`scene-0.png`，线性相对误差）：A1↔A2 0.48%，A1↔B1 0.36%，A2↔B2 0.46%。时间戳以约 0.066 ms 为量化步长，P50 相同是量化造成的。

## 2.7 Card D 收口复测：Fresh-Profile Bistro 冷启动（2026-12-13，RTX 2060 SUPER 8 GB，Card D + TSR-a 收口）

原件 `.local/audit/pso-compile/2026-12-13T16-50-21.596Z-bistro-capture/`（独立全新 Chrome Profile，关闭 shader 磁盘缓存，并发上限 8）。本轮验证 Card D 清零主循环同步管线编译（`syncPipelineCreations = 0`）、单 `GPUShaderModule` + WGSL `override` 特化及数据驱动 2-PSO `1/8 HW VT Feedback` 后的 Bistro 冷启动实际收益与剩余瓶颈。

| Bistro Fresh-Profile 冷加载指标 | 2026-11-21 基线（并发 4） | 2026-12-13 Card D（并发 8） | 变化 |
| --- | ---: | ---: | ---: |
| 材质 Program / PSO 数（失败数） | 50 / 50（0） | **19 / 19（0）** | **-62.0%** |
| 材质 PSO 编译总时长（sum） | 70.9 s | **40.97 s** | **-42.2%** |
| 单 PSO 中位 / 最大编译时长 | 1.25 / 4.41 s | 2.10 / 5.76 s | +68% / +31%（单片展开含新光追/VT 路径） |
| 去注释 WGSL 总规模 / 中位 | 3.58 MB / 70.0 KB | **1.78 MB / 96.2 KB** | **-50.3%** |
| 初始化完成 / 首次提交 / 首个完成帧 | 2.3 / 15.2 / 15.5 s | 4.58 / 16.30 / 16.40 s | — |
| `nativeMaterialsMs`（着色器源码生成与调度） | — | **3.87 s** | — |
| 材质 PSO 编译窗口（首个模块至末个 PSO） | 7.4 → 26.6 s（19.2 s） | 10.92 → 31.07 s（**20.15 s**） | 有效并行度 2.03 |
| 首个完整材质完成时间 | 28.0 s | **24.68 s** | **-11.9%** |
| 首次提交 → 首个完整材质：`rAF > 50 ms` / p95 / max | — / — / 116 ms | **4 次 / 14.1 ms / 104.1 ms** | `syncPipelineCreations = 0` |

**诚实差距与下一步归属（Card G）：** 尽管材质管线总数（`-62%`）、WGSL 体积（`-50.3%`）与编译总和（`-42.2%`）显著下降且主线程同步编译已彻底清零，但总编译窗口 `20.15 s`（及 `firstFullMaterialCompletedAtMs = 24.68 s`）距离终局 `<= 4.0 s` 仍有明显差距。相关性分析显示瓶颈未转移：编译耗时与展开后内联体积（`inlinedBytes r = 0.88`，对数斜率 `1.74`）、内联纹理采样数（`r = 0.86`）及 `virtual_texture`（`r = 0.86`）强相关，原因在于现役 `GpuNativeMaterialScene.ts` 仍对 19 个 `!usesVt` / 变体材质各自生成完整计算着色器核。该瓶颈按 [重构计划 V2](../design/eengine-endgame-refactoring-plan-v2.md) 正式挂账至 **Card G**（解除 `!usesVt` 封锁落地零 `switch` `Uber-VT-Pure` + 拆出 `MicroVisAttrInterpolate` 微三角前端），届时再行 Fresh-Profile 复测验证 `<= 4.0 s`。


