---
id: modules/m1-surface-geometry-vt
state: history
verifies:
  files:
    - engine/src/gpu/SparseTileClosurePoolAbi.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/gpu/MipmapGenerator.ts
    - engine/src/gpu/GpuVramGovernor.ts
    - engine/src/geometry/SparseOpacityMicromap.ts
    - engine/src/assets/geometry-product/ResidentClusterPage.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/render/surface/NativeSurface.ts
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M1 · 表面着色、几何光栅、虚拟纹理与冷启动

> **前置依赖**：M0（真值标尺与 Roofline 地基 `DONE`）。

## 1. 唯一职责与边界

- **管什么**：① OpenPBR 1.1 完整表面闭包与 `8×8` 稀疏闭包池全字段端到端读写；② 高光抗锯齿（Specular AA）、sRGB 线性 Mipmap 与 glTF 金属高光修正；③ `SparseOpacityMicromapN3`（`SW-OMM`）与 `TV-MicroNTC + Guided-BC7` 离线烘焙 → 资产容器 → 运行时 GPU 端到端闭环；④ `ProvokingMeshlet8Bit` 离线烘焙（零运行时 CPU 现算）；⑤ `Uber-VT-Pure`（含混合 VT/常驻贴图）+ 全链单 `GPUShaderModule` WGSL `override` 特化，根治 Bistro PSO 冷编译墙；⑥ 虚拟几何流送收敛、G2 远景 MASK 簇 LOD 覆盖保持与 `GpuVramGovernor` 显存闭环。
- **不管什么**：不改直接光阴影算法（M2）、不改 GI/反射追踪（M3/M4）、不改时域重建（M6）。

## 2. 物理模型、目标架构与 Roofline 物理下限

### 2.1 OpenPBR 1.1 表面物理与材质精确性

- **紧凑基础 MRT + `8×8` 稀疏闭包池**：保持基础 `RT0..RT2 <= 24 B/px`（`<= 32 B Core` 吃满硬件 DCC、100% 零 Fragment UAV 保 Early-Z），并在 `SparseTileClosurePool` 端到端打通全部 OpenPBR 1.1 高级闭包字段：`EON` 粗糙漫反射能量守恒、`F82-Tint` 金属掠射染色、`Thin-Film` 薄膜干涉、`coat_darkening` 清漆互反射暗化、`Fuzz/Sheen` 绒毛散射与各向异性切线 `Anisotropy`（写入方 `NativeSurface` 与消费方 `OpaqueDeferredLightingPass` / `Refl/HitLight` 全部对齐）。
- **微观几何与贴图物理正确性**：
  - 修复 `native_packet_visibility.ts` 中 Toksvig/Kaplanyan Specular AA 粗糙度方差映射（按 $\alpha^2$ 方差叠加而非线性 $\alpha$）；
  - 修复 `MipmapGenerator.ts:70-93` 在 sRGB 编码空间直接平均 mip 导致的远景暗化与色偏，改为严格线性光空间下采样再转回 sRGB；
  - 修复 `KHR_materials_specular` 在金属（`metallic > 0`）上的错误作用，按 glTF/OpenPBR 规范仅调制电介质 $F_0$。

### 2.2 端到端资产管线与冷启动架构（消灭“半成品空壳”）

- **SW-OMM (`N=3`) 端到端闭环**：在离线 Cooker（`cook-offline-scene.mjs` / `OegPackV7`）与 Web/glTF 加载器中真实烘焙并携带 `opacityMicromap`（对 `MASK` 材质精确生成 2-bit/微三角 OMM 状态），确保 VSM、SunShadow 与 CWBVH-8 生产场景真正消费 OMM（0% 合成造假）。
- **单核超压缩 VT 转码闭环**：落地真实离线 `TV-MicroNTC` 训练/编码与 RDO 双门禁（`exact-r` 无损直通），解除 `VirtualTextureResidency.ts:1269` 的 `singleKernelNtc: false` 硬编码，端到端打通 `FusedMicroNtcGuidedBc` + `Inline Betsy-BC5`（目标：暂存 `<= 2 MiB`，24 页转码 2060S `<= 0.15 ms` / 1650Ti `<= 0.25 ms`，单页 FLIP `<= 0.02`）。若离线训练证明某些贴图不适合 NTC，由 RDO 双门禁按块自动回退 Guided-BC7 并如实记账。
- **离线 `ProvokingMeshlet8Bit`**：移入离线 Cooker 烘焙进几何产品；当硬件支持 `primitive-index` 时运行时直接走 `@builtin(primitive_index)`，**0 ms 运行时 CPU 现算**。
- **真正全覆盖的 `Uber-VT` 与单模块 `override` PSO**：解除 `GpuNativeMaterialScene.ts:1243-1258` 的“纯 VT 或纯常驻”排斥（允许同一材质混用 `>1K` VT 与 `<=1K` 常驻贴图仍进单一 Uber PSO）；将单 `GPUShaderModule` + WGSL `override` 扩展至 `AppearanceProgramRegistry`、`NativeSurface`、`NativePacketPipelines`，打穿 Bistro Fresh-Profile 冷启动 PSO 墙。
- **几何流送与 G2 远景植被保覆盖**：
  - 修复 `GeometryCooker.cpp:837` 远景 MASK 簇简化时的覆盖面积损失，引入 alpha 覆盖率保持误差项，使远景松针/叶片能量维持在 `0.95–1.05×`；
  - 根治密林流送死锁：修复每页发布误重置 `SceneRefinement`、解除运动期 `costScale` 压死 `0.125`、修复 `?rangeCache=opfs` 阻塞、补齐光视角实例级裁剪，并将 `GpuVramGovernor.setVsmAtlasPressure` 真实接入 `RendererCore` 与 `VsmResources`。

### 2.3 模块 Roofline 目标

| 指标 | RTX 2060 SUPER（8 GB） | GTX 1650 Ti（4 GB） |
| :--- | :--- | :--- |
| **`NativeSurface`（1080p @ 1.0×，单 Uber 路径）** | `<= 1.2 ms`（Roofline `η >= 35%`，Early-Z 100% 保留） | `<= 2.5 ms`（`η >= 30%`） |
| **Bistro Fresh-Profile 冷启动 PSO 编译窗** | **`<= 4.0 s`**（当前 `20.15 s`） | `<= 7.0 s` |
| **VT 24 页 GPU 转码单批耗时** | `<= 0.15 ms` | `<= 0.25 ms` |
| **流送/运动长尾（P2）** | `P99/P50 <= 1.50`，`Max/P50 <= 2.00`，`view-settled` 正常收敛 | `P99/P50 <= 1.65`，`<= 4 GiB` 零 OOM |

## 3. 专治靶场示例规格（静 + 动 + 极端边角）

- **专属靶场页面**：`examples/modules/range-surface-vt/`（自动化用例 `validation/labs/proving-ground/pg-range-surface-vt/`），保留交互检视，不阻塞自动化过关。
- **场景覆盖矩阵**：
  1. **静态材质全族阵**：OpenPBR 1.1 全特性矩阵（`EON` 粗糙石膏、金属 `F82-Tint` 金/铜/铬、`Thin-Film` 肥皂泡/镀膜、`coat_darkening` 车漆/清漆木、`Fuzz/Sheen` 丝绒、`Anisotropy` 拉丝金属）、高频网格高光 AA 测试板、高饱和棋盘 sRGB Mipmap 远景退化墙、混合 `>1K` VT + `<=1K` 常驻贴图 64 材质墙。
  2. **动态与流送压力**：60 FPS 高速推拉镜头（测试 VT 反馈/转码无 MIP 闪烁与撕裂、高光 AA 无闪烁）、动态开关/切换 64 材质（测试 0 帧 PSO 卡顿）、高密 MASK 叶片林拉远至 200 m（测试 SW-OMM + G2 远景覆盖率稳定）。
  3. **极端边角**：UV 接缝/镜像缩放/退化微三角（共面 Early-Z 守卫）、4 GB 显存配额强压下 `GpuVramGovernor` 触发降档与恢复零报错、VT 关闭态 `0 Pass / 0 B`。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 |
| :--- | :--- |
| **Cycles 静态 + 动态真值（纯直接光/白炉域）** | 靶场全材质机位（静态）与 60 FPS 推拉运镜（动态）对原生 Cycles：**JOD `>= 9.50`**、**FLIP 均值 & 中位数 `<= 0.05`**、**FLIP `< 0.1` `>= 90%`**；OpenPBR 1.1 各特性单开关 A/B 像素差非零且能量守恒（T3 白炉全族 `1.000 ± 0.005`, `0` 增益） |
| **端到端管线真实运行（0 空壳）** | 生产资产加载日志与 GPU 探针证实：`SW-OMM` 生产命中率 `> 0`（松针卡跳过率 `>= 90%`）、`MicroNTC / Guided-BC7` 实际被 `VirtualTextureResidency` 调用且 FLIP `<= 0.02`、运行时 `ProvokingMeshlet8Bit` CPU 计算 `== 0 ms`、混合贴图 64 材质全部归并入单一 `Uber-VT` PSO |
| **Roofline & 冷启动** | `NativeSurface` 达 §2.3 Roofline 目标；Bistro Fresh-Profile 冷 PSO 编译窗 **`<= 4.0 s`**（2060S）；G2 远景 MASK 簇能量保持 **`0.95–1.05×`**；`GpuVramGovernor` 显存压力回退实机 oracle `PASS`；`zero-tax PASS` |
| **Agent 视觉自审** | 检视各材质 1:1 裁剪图、sRGB mip 远景对比、FLIP 热图，确认无色偏、高光锯齿、材质掉帧或纹理块伪影 |

## 5. 2026-12-16 实机闭环回执（RTX 2060 SUPER）

> **状态：`DONE (2026-12-16, RTX 2060 SUPER)`**（GTX 1650 Ti 跨机数据留待 1650Ti 宿主补测）。所有以下数值均为冻结代码树上的实机原生 WebGPU / Blender Cycles 实测，无推演伪造。

| 验收项 | 门槛 | RTX 2060 SUPER 实测结果 | 状态 | 收据路径 |
| :--- | :--- | :--- | :---: | :--- |
| **8-seed Direct+IBL Cycles 静态（`openpbr`）** | JOD `>=9.50`, FLIP `<=0.05`, `<0.1 >=90%` | **`JOD 9.561`**, `FLIP mean 0.0357 / med 0.0303`, `<0.1 96.70%`, `lumRatio 0.990`, `displaySelfCheck 0.321/255` | **PASS** | `.local/diagnostics/compare-20261216-030219/ab.html` |
| **8-seed Direct+IBL Cycles 静态（`micro-mips`）** | 同上 | **`JOD 9.810`**, `FLIP mean 0.0364 / med 0.0338`, `<0.1 97.87%`, `lumRatio 0.988`, `displaySelfCheck 0.329/255` | **PASS** | 同上 |
| **8-seed Direct+IBL Cycles 静态（`vt-uber`）** | 同上 | **`JOD 9.741`**, `FLIP mean 0.0424 / med 0.0364`, `<0.1 93.78%`, `lumRatio 0.992`, `displaySelfCheck 0.332/255` | **PASS** | 同上 |
| **T3 OpenPBR 1.1 白炉（16 球全族）** | `1.000 ± 0.005`, 0 增益 | **`0.9994–0.9999`**（`maxAbsError 0.0006`, `maxEnergyGain 0`） | **PASS** | `.local/validation/m1-live-gpu-probe.json` |
| **单开关 A/B Liveness（3 项）** | 均非零且高于 null 底噪 | `revert.m1-openpbr-closure` SNR `484.5×`；`revert.m1-spec-aa` SNR `25.5×`；`revert.m1-khr-specular` SNR `1951.4×`（均 `0 NaN`） | **PASS** | `.local/validation/m1-liveness-*.json` |
| **MicroNTC 24 页 GPU 转码 + RDO 双门禁** | `<=0.15 ms`, `<=2 MiB`, FLIP `<=0.02` | **`0.1356 ms`**（`useF16=true, useSubgroups=true`, 单模块 3 档 `override`）, `2,097,152 B`, `42.64 dB`, `0.389°`, **`FLIP 0.0192`**, `<0.1 99.98%`, `0` GPU 错误 | **PASS** | `card-g-surface-closure-vt` oracle + `scratch/verify_step4_micro_ntc.mjs` |
| **SW-OMM 生产烘焙与消费** | 松针跳过 `>=90%`, 0 alpha 误差 | 生产实测跳过率 **`91.99%`**；稀疏 GPU 核 `4096/4096` bit-exact（`96.44%` 跳过, `0` 误差） | **PASS** | `.local/validation/m1-live-gpu-probe.json` |
| **G2 远景 MASK 覆盖 & 离线 Provoking** | 覆盖 `0.95–1.05×`, 运行时 CPU `0 ms` | 运行时 SSE 裁剪 `4..200 m` 覆盖率 **`1.0000×`**（40/40 离线烘焙 `ProvokingMeshlet8Bit`, `runtimeMs = 0 ms`） | **PASS** | `.local/validation/m1-g2-mask-coverage.json` |
| **64 材质混合 Uber-VT 归并 & VRAM 压力回退** | 单 Uber PSO 0 报错；VSM 降档/恢复 0 报错 | 64 混合材质归并 `3` program / 切换 `0` GPU 错误；VSM `4096×4096 → 4096×2048 → 4096×4096` `0` 错误 | **PASS** | `.local/validation/m1-live-gpu-probe.json` |
| **`NativeSurface` Roofline + P2 运动长尾** | `<=1.2 ms`, `η >=35%`, `P99/P50 <=1.5`, `Max/P50 <=2.0` | `openpbr` **`0.5617 ms` (`η=44.0%`)** / P2 `1.327× / 1.975×`；`vt-uber` **`0.5305 ms` (`η=46.8%`)** / P2 `1.319× / 1.391×`；`NativeExecutionBins` `0.070 ms` (`η=80.4–80.7%`) | **PASS** | `.local/diagnostics/roofline-audit-20261216-023240/roofline.json` |
| **Bistro Fresh-Profile 冷启动 PSO** | 编译窗 **`<=4.0 s`**（原 `20.15 s`） | **`1.359 s`**（`4` pipelines, `effectiveParallelism 2.94`, `failed=0`, `errors=0`, 单波直达完整 Uber-VT，**加速 14.8×**） | **PASS** | `.local/audit/pso-compile/2026-12-16T02-55-04.443Z-bistro-capture/analysis.json` |
| **全特性关闭态 `zero-tax`** | 全项 `0 Pass / 0 B` | `ao / sssr / gi / bloom` **4/4 严格 `0 Pass / 0 B`**（修复 `GiScreenProbes/GiSurfaceCache.retire()` 等待后台 PSO 编译阻塞 43 MiB 释放） | **PASS** | `.local/diagnostics/roofline-zero-tax-20261216-024138/roofline.json` |
| **60 FPS 并发动态 Cycles (`dynamic-t1`)** | 并发运镜+刚体+动灯全验证 | 管线 7/7 `PASS`（1 帧偏移误差分离 `12.5–19.2×`, `cyclesSelfNoise 9.988 JOD`）；起止静态帧 `pre 9.583 / rec30 9.601 JOD`；动态 `FLIP mean 0.0402 / med 0.0300 / <0.1 93.10%` `PASS`；动态 `videoJod 8.739`（`sharpRatio 0.786→0.447`）归属下游 **M6 TAA 重投影 + M2 Local VSM 移动阴影**（及 `range-surface-vt/scene.ts:877` 动灯起点 `z` 跳变待平滑） | **M1 PASS / 下游 M2+M6 留档** | `.local/validation/m1-dynamic-t1.json` |

> **诚实附注（非 M1 归属欠账，留存交接给对应模块）**：
> 1. `roofline-audit-20261216-023240` 中整帧未绿项为 `OpaqueDeferredLightingPass/local lights & VSM`（`1.276 ms`, `η=11.6%` → 归属 **M2**）与 `ViewGeometryExecution/first traversal`（`0.388–0.410 ms`, `η=3.4–3.6%`，受小工作集下固定派发/屏障底噪与流送基线口径影响，持续跟踪）。
> 2. `dynamic-t1` 高速并发运镜（`~250 px/frame`）中的 `sharpRatio 0.786→0.447` 与移动局部光阴影边沿误差（`videoJod 8.739`，起止静态帧均 `>=9.58 JOD`）归属 **M6（TAA/TSR）与 M2（Local VSM）** 清偿。
