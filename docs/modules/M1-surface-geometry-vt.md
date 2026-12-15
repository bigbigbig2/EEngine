---
id: modules/m1-surface-geometry-vt
state: current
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

## 5. 当前源码真实差距与待修根因清单

1. **`MicroNtcGuidedBc` / `FusedMicroNtcGuidedBc` 双端 0% 接入**：`ImageTextureTranscoder.ts:1386, 1472` 全仓 0 调用者；`VirtualTextureResidency.ts:1269` 硬编码 `singleKernelNtc: false`（遇到 `"ntc-guided-bc"` 页在 `:1218` 抛异常）；离线 `ImageTextureCook.ts` / `cook-offline-scene.mjs` 无真实 MLP 训练器与 RDO 双门禁。
2. **`SparseOpacityMicromapN3` 离线烘焙与加载 0% 接入**：`SparseOpacityMicromap.ts:229` `buildSparseOpacityMicromapN3()` 在 `engine/src` 与 `engine/tools` 中 0 生产调用者，仅单测手动构造。
3. **`ProvokingMeshlet8Bit` 运行时无条件 CPU 现算**：`ResidentClusterPage.ts:214` 对每个加载页的每个簇在 CPU 现算，未离线烘焙也未在 `primitive-index` 设备跳过。
4. **`Uber-VT-Pure` 漏掉混合贴图材质 & 单模块 `override` 不完整**：`GpuNativeMaterialScene.ts:1243-1258` 排斥同时含 VT 与常驻贴图的材质；`AppearanceProgramRegistry` / `NativeSurface` / `NativePacketPipelines` 仍按变体拼接独立 `GPUShaderModule`；Bistro 冷 PSO 仍为 `20.15 s`（Card G 后未复测）。
5. **OpenPBR 1.1 闭包池 6 项核心材质空壳**：`SparseTileClosurePoolAbi.ts` 中 `EON`、`Thin-Film`、`coat_darkening`、`F82-Tint`、`Fuzz/Sheen`、`Anisotropy` 均为 0 写入、0 消费；`native_packet_visibility.ts` Specular AA 误用线性 `α`；`MipmapGenerator.ts:70-93` 在 sRGB 空间直接做 mip 平均；`KHR_materials_specular` 错作用于金属。
6. **`GpuVramGovernor` VSM 降档死接口**：`GpuVramGovernor.ts:49, 193` 定义的 `setVsmAtlasPressure` 从未被 `RendererCore.ts` 接入。
7. **两条暂停的几何债务未闭环**：`GeometryCooker.cpp:837` 缺远景 MASK 覆盖保持项（能量塌至 `0.747`）；密林流送缺光视角实例裁剪、`SceneRefinement` 每次发布误重置、运动 `costScale=0.125` 饿死、`?rangeCache=opfs` 损坏。
