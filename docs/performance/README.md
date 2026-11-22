---
id: performance/readme
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - validation/labs/architecture-reconstruction/run.mjs
    - validation/labs/gi-visual/gate.mjs
    - engine/tests/oracle/gi-quality-gpu.mjs
---

# 性能基线

全部实测数字只记在本页。每组数字写明日期、设备、代码版本、测量工具和口径；比较两次计时，必须是同一个着色器哈希、同一 Chrome 和驱动（GPU 编译结果对 WGSL 写法敏感，见下文「计时注意」）。原始超大 JSON/CSV/PNG/PDF 归档已从工作树移除，需要时用 `git show 6c526446:docs/performance/<path>` 提取。

## 1. V6 主链（无 GI）硬件实测基线（GTX 1650 Ti 4 GiB，1920×1080，DPR 1，Scale 1.0）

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


## 2. GI 方案 S（GTX 1650 Ti，1920×1080，DPR 1，静止机位，128 帧 GPU 时间戳窗口）

### 2.1 W6 基线（S1 门禁 `2026-11-20T10-51-02.469Z-s1-baseline`，提交 `982ef3e8` 的工作树）

| pass | Sponza P50（ms） | Dungeon P50（ms） |
| --- | ---: | ---: |
| 世界 schedule + direct + gather + publish | 0.26 | 0.13 |
| 屏幕 trace | 3.67 | 1.64 |
| 屏幕 project + filter ×2 | 0.20 | 0.20 |
| 屏幕 reconstruct | 0.39 | 0.26 |
| 屏幕 denoise ×2 | 1.05 | 0.92 |
| 屏幕 temporal | 0.13 | 0.13 |
| **GI 合计** | **5.70** | **3.34** |
| 整帧 P95（门禁口径 `gpuCommandSpanMs`） | 24.1 | — |
| 整帧 P50 / P95（W6 设计表口径，来源不同） | 21.9 / 22.4 | 17.4 / 17.9 |

路径追踪参考（引擎 D ÷ 参考，1.0 为正确；S1 门禁，只算整体）：

| 机位 | 类型 | 比值 |
| --- | --- | ---: |
| Sponza 回廊 | 深回廊 | 1.15 |
| Sponza atrium | 露天天井 | 0.93 |
| Sponza gallery | 二层走廊 | 1.20 |
| Dungeon auto-0 | 有顶，较封闭 | **2.20** |
| Dungeon auto-1 | 半开放 | 1.15 |
| Dungeon auto-2 | 有顶，较封闭 | 1.07 |

- 分项（太阳 / 天空）没有在生产配置下测过（S1 门禁没跑 `--full`）。W6 定稿前的分项结果：太阳反弹普遍偏多（1.4–1.5×），开阔处天空偏少（0.5–0.7×），有顶封闭空间天空漏光（Dungeon auto-0 天空 2.09×）。
- 天空可见度：体素 / 网格最低 0.74；probe / 体素 1.22（同代码多次运行之间在 1.05–1.29 波动）。
- `gi-sun-bounce`：2 项失败，都在屋顶下的天空项（地面 0.81×、后墙 0.79×，限 ±15%）。
- 稳定性：静止 D 时域 CV 0.044（W6 定稿前），推移 / 摇镜闪烁 p95 17% / 17%（S1 前）。生产配置同条件的复测在 W6 闭合 A。

### 2.2 W6 闭合 A（2026-11-20，S3 之后，`closure.mjs`，一次 Sponza 加载）

同一流程下先用 S3 之前的代码（`ebd61076`）跑了一次校准，作为基线：

| 指标 | S3 之前（校准） | S3 之后（闭合 A） |
| --- | ---: | ---: |
| GI 合计 P50 | 5.05 ms | **2.56 ms** |
| 屏幕追踪（S3 前单体 trace；S3 后四个 pass 之和） | 3.15 ms | **0.66 ms** |
| 世界端 4 pass | 0.20 ms | 0.20 ms |
| 像素降噪 ×2 | 1.05 ms | 1.05 ms |
| 整帧 GPU P95（command span） | 21.4 ms | 19.1–19.5 ms |
| 参考比值 arcade / atrium / gallery | 1.09 / 0.91 / 1.20 | 1.16 / 0.92 / 1.19 |
| 太阳 / 天空分项（arcade、atrium、gallery） | 1.54/0.92、1.36/0.75、1.45/0.69 | 1.55/0.93、1.38/0.76、1.47/0.71 |
| 天空可见度 体素 / 网格；probe / 体素 | 0.73；1.26 | 0.73；1.28 |
| 静止 D CV | 0.066 | 0.060 / 0.077（同会话两次） |
| 闪烁 p95 max(推移, 摇镜) | 0.228 | 0.188 / 0.213（同会话两次） |

S2 的三种降噪配置（闭合 A 同一次加载）：两遍 2.56 ms，一遍（步长 2）2.03 ms，不降噪 1.51 ms；静止 CV 为 0.060–0.077 / 0.087 / 0.067，闪烁 p95 为 0.188–0.213 / 0.190 / 0.202。差异都在会话测量噪声以内。

### 2.2b W6 闭合 B（2026-11-21，S4–S7 之后，`2026-11-21T01-21-46.693Z-closure-b`）

| 指标 | 闭合 A | 闭合 B |
| --- | --- | --- |
| GI P50 | 2.56 ms | 2.69 ms（追踪 0.79，世界 0.20，降噪 1.05） |
| 整帧 GPU P95（command span） | 19.1 ms | 18.7 ms |
| 参考比值 arcade / atrium / gallery | 1.16 / 0.92 / 1.19 | 1.76 / 1.12 / 1.24 |
| 太阳分项 | 1.55 / 1.38 / 1.47 | 2.24 / 1.87 / 1.52 |
| 天空分项 | 0.93 / 0.76 / 0.71 | 0.77 / 0.76 / 0.66 |
| 天空 体素 / 网格；probe / 体素 | 0.73；1.28 | 0.74；2.38（审计未计重要性采样权重） |
| 静止 D CV（两次） | 0.060 / 0.077 | 0.076 / 0.078 |
| 闪烁 p95：同像素；重投影 | 0.188 / 0.213；— | 0.164 / 0.167；0.102 / 0.114 |

### 2.2c W6 闭合 C（2026-11-21，`2026-11-21T02-20-33.633Z-closure-c`）

GI P50 2.75 ms（追踪 0.79，世界 0.26，降噪 1.05），整帧 GPU P95 18.8 ms；参考 arcade / atrium / gallery 1.90 / 1.12 / 1.25，太阳 2.70 / 1.87 / 1.49，天空 0.77 / 0.78 / 0.67；天空 体素 / 网格 0.74，probe / 体素 1.19；静止 CV 0.060 / 0.060；闪烁 p95 同像素 0.160，重投影 0.088。

### 2.2d W6 闭合 D（2026-11-21，`2026-11-21T02-36-25.579Z-closure-d`，W6 最终）

GI P50 2.69 ms，整帧 GPU P95 19.5 ms；参考 arcade / atrium / gallery 1.63 / 1.02 / 1.25，太阳 2.22 / 1.61 / 1.48，天空 1.05 / 0.76 / 0.66（会话中 CPU 参考子进程内存不足退出，参考值为会话后用本次引擎导出重算）；天空 体素 / 网格 0.74，probe / 体素 1.31；静止 CV 0.071 / 0.081，闪烁 p95 同像素 0.178、重投影 0.120（机器内存紧张，稳定性按会话噪声处理）。

### 2.3 计时注意：trace 对 WGSL 写法敏感（2026-11-20，W6 S3）

同一机器、同一 Chrome 156，Sponza trace 的 mode 0（生产语义）：原写法 3.89 / 3.80 ms，只多一个诊断分支的写法 1.65 / 1.67 ms（各两次运行）。射线去向一致，其他 pass 差异 ≤ 0.03 ms，不走屏幕段的 `0:200` 两版都是 0.65 ms。所以 S0 的分段计时（"屏幕段 1.70 ms、只有世界段 0.66 ms、串起来 3.67 ms"）描述的是一次编译产物，不是算法成本。见 [GI W6 施工日志](../workstreams/gi-w6-log.md)「S3 实验」。

### 2.4 W5 切换时的整帧（不含 W6 的改动，W6 前代码）

| 场景 | GI | GPU union P50 / P95 / max（ms） | GI scope P50（世界 + 屏幕 + NearestDepth） | GI 显存（世界 + 屏幕） | 首完成帧 / 视角就绪 |
| --- | --- | --- | --- | --- | --- |
| Sponza | 方案 S | 18.02 / 18.48 / 18.68 | 0.20 + 2.69 + 0.13 | 25.1 + 17.9 MB | GI live 29.5 s |
| Dungeon | 方案 S | 15.14 / 17.17 / 17.56 | 0.13 + 1.64 + 0.13 | 24.6 + 17.9 MB | 4.7 s / 9.3 s |
| Dungeon | 关 | 13.30 / 15.14 / 15.66 | — | — | 4.8 s / 9.1 s |
| Bistro（`?gi=1`） | 方案 S | 19.60 / 21.36 / 22.15 | 0.26 + 3.67 + 0.13 | 41.2 + 17.9 MB | 4.7 s / 68.8–74.4 s |
| Bistro | 关 | 15.07 / 17.04 / 17.76 | — | — | 4.8 s / 66.4 s |

对照：Surfel V2（W0 基线）Sponza 40.57 / 42.53 ms，GI 自身约 25.6 ms，显存 148.2 MB。Bistro 冷启动的世界构建（140–157 个事务）与 VT / 几何精化争用，"视角就绪"推迟 2.4–8 s。

### 2.5 GI 画质定量（`gi-quality` oracle：均匀天空 L = 1、太阳关、CPU 路径追踪参考）

| 项 | 结果 |
| --- | --- |
| 开阔地面能量 | E/π 0.949（参考 1） |
| 薄墙墙根 0–0.4 m（墙厚 5–40 cm） | 过暗 9–14%；1.6 m 外误差 ≤ 1.6%；两侧对称 |
| 封闭房间漏光（墙厚 5–40 cm） | 平均 ≤ 0.13%，P99 ≤ 2% |
| MASK 顶棚（覆盖率 25 / 50 / 75%） | 透光低估 34 / 50 / 49%；对网格对齐敏感（50% 覆盖移到体素层中间后 −14%） |
| 不透明薄顶棚 | 在体素边界时 −32%，在层中间时 +20% |
| 刚体移动恢复 | 到达处 2 帧、离开处 13 帧；收敛误差 1–2% |
| live → 世界完整 | 16–96 帧（brick 按材质 / 纹理批次从 Unknown 变为 Surface） |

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

## 2.7 Pine Forest 实例下限诊断（2026-11-22，本机 RTX 2060 级 Turing，1920×1080，Chrome Headless）

条件：对照工作树 `65460e1c`（植被工作线开工前的代码），`PINE_FOREST_RELEASE_DIR` 指向现有发布包；脚本 `.local/wt-base-65460e1c/validation/labs/pine-forest/forest-diag-sse.mjs`（未提交）。口径：切到视角后等待（SSE 4 等 20 s，SSE 10 万等 8 s），再间隔 0.5 s 读 4 次 work header，取最后一次。用途见[植被工作线](../workstreams/vegetation.md)。

| 视角 | SSE | 选中 cluster | 输出三角形 | 访问节点 |
| --- | ---: | ---: | ---: | ---: |
| terrain-far | 4 | 2,246,115 | 44,638,841 | 5,563,554 |
| terrain-far | 100,000 | 1,333,430 | 22,524,321 | 5,513,619 |
| dense-forest | 4 | 1,679,538 | 45,958,630 | 4,124,818 |
| dense-forest | 100,000 | 673,788 | 16,840,194 | 4,037,628 |

结论：访问节点数与 SSE 无关，LOD 拉满后 cluster 只少 40–60%，下限由 207 万个顶层实例决定。同一代码下 GPU 命令区间：dense-forest 约 230 ms/帧，terrain-far 约 357 ms/帧（`validation/labs/pine-forest/forest-measure.mjs`，60 个区间均值）。

## 3. 历史数据

Surfel GI V2 与 GI V3（M0–M5）的隔离实测已随方案退役，见 [GI V3 M0–M5 设计](../history/design/eengine-gi-v3-surface-radiance-2026-11.md) 与 Git `7241c20a` 及之前版本。V6 各阶段的完整过程见 [V6 全引擎收敛记录](../history/implementation/eengine-v6-overall-convergence-2026-11.md)。
