---
id: design/eengine-foliage-vg-vsm-refactor-2026-12
state: history
verifies:
  files:
    - engine/src/render/foliage/OctahedralImpostorAtlas.ts
    - engine/src/render/foliage/OctahedralImpostorPass.ts
    - engine/src/render/foliage/OctahedralImpostorBaker.ts
    - engine/src/shaders/foliage/octahedral_impostor.ts
    - engine/src/shaders/foliage/foliage_optics.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_route.ts
    - engine/src/gpu/ViewGeometryAbi.ts
    - engine/src/gpu/GeometryProductResidencyProfile.ts
    - engine/src/render/pipeline/RendererCore.ts
    - examples/lib/cooked-scene.ts
---

# 森林与密集场景渲染管线系统性重构设计（R4 / R3 / R2 / R1）

[执行工作线](../workstreams/foliage-vg-vsm-refactor.md) · [日志](../workstreams/foliage-vg-vsm-refactor-log.md) · [植被系统原设计](eengine-vegetation-system-2026-12.md) · [Native Shading 不变量](../../architecture/native-shading.md) · [WebGPU 能力合同](../../WEBGPU.md) · [验证入口](../../VALIDATION.md)

---

## 1. 产品合同与决策

### 1.1 实测问题边界（RTX 2060 SUPER · 1080p · FSR3 0.77×）

在 M1–M5 通用双通道植被架构闭合后，高面阔叶混交林（`examples/integrated/procedural-forest/`，1,452 宏观树/灌木实例 + 13 层程序化地被 + W1–W7 全天气 + VSM）实机 GPU 剖析暴露了 5 道底层结构性墙：

1. **Impostor 双遍光步进 + 未压缩 RGBA8 图集**：Scope 329（`fs_impostor_vis`）执行 26 步 `impostor_march_sphere` 后丢弃命中结果，Scope 331（`cs_impostor_shade`）再完整步进第二遍（`imp=360` 时达 `4.1 ms`）；12 树种 × 4 层 `rgba8unorm` 1024² 图集吃掉 **`256.36 MiB`** VRAM 与 `68 MiB` 磁盘包。
2. **VSM 遮罩叶卡脏页雪崩 + 0 脏页空转税**：仅 20 个脏页触发 965 棵灌木 + 421 棵阔叶树共 `19,111` 遮罩簇进入“三角×脏页”放大 + 无 Early-Z 的 `discard` 硬件光栅，单帧飙至 **`83.6 ms`（整帧 `116 ms / 8.6 FPS`）**；即便 0 脏页稳态，`VsmGeometryRaster.encode()` 每帧仍按 `chunkCount` 打开 `depthLoadOp:"load"` 的大页表 RenderPass，空耗 **`1.4–1.6 ms`**。
3. **VG 每帧 `256 MiB` 索引展开包 + 打包税**：`ViewGeometryExecution` 静态占用 **`379.36 MiB`**（核心为 `DEFAULT_VIEW_GEOMETRY_MAX_BYTES = 256 MiB` 的每帧展开索引 `payload`），`Geometry/packet arguments` 每帧耗时 **`2.5 ms`**；对风动植被本身已跳过 `micro_cull`，等于纯做内存拷贝。
4. **显存预算倒挂（虚胖预留 vs 128 MiB 流式挨饿）**：`ViewGeometryExecution`（`379 MiB`）+ `ImpostorAtlas`（`256 MiB`）+ `ShadowMeshletBounds`（`64 MiB`）吃掉 `699 MiB`，而几何流式页池却因 WebGPU 默认 `128 MiB` 限额未按档位协商 + `RendererConfig.geometryResidency` 未接入 `GeometryProductMultiRuntime` + `examples/lib/cooked-scene.ts` 丢弃 `_geometryCapacityBytes`，锁死在 **`45.6 MiB`** 页池并触发 `1,600` 次 `allocationFailure` / `growthDeferredPages`。
5. **断续叶卡硬件光栅 × G2 远景塌缩**：阔叶树单株高达 18 万面且为大面积镂空矩形叶卡，双面 `discard` 破坏 Early-Z 与保守 HZB；同时 `meshoptimizer-clod` 对断续薄片简化后面积塌缩（G2 未闭合），迫使近中景保持 **`146,137` 可见簇（约 1,500 万面/帧，`VG = 11.5 ms`）**。

### 1.2 硬不变量（不可妥协）

1. **严格遵守 [Native Shading 不变量](../../architecture/native-shading.md)**：保留 Full-rate native、`source 176B / identity 16B / frame 336B`、`VisibilityKey + Depth` 契约；禁止本帧 GPU→CPU→GPU 回读与私有 `queue.submit`；不恢复已退役的百万拆件 `AssemblyDag` 与 B++。
2. **严格遵守 [WebGPU 2026 Desktop 能力合同](../../WEBGPU.md)**：不依赖 64-bit 原子、Mesh/Task Shader 或 MDI；所有可选能力（`texture-compression-bc`、`subgroups`、`primitive-index`、`maxStorageBufferBindingSize` 等）必须先向 `adapter` 探测并按需协商，缺失时走语义等价的便携路径，不静默越界。
3. **严格遵守非植被零税（V5，`p = 0%`）**：Bistro 等非植被场景不得因本次重构新增任何可测 GPU 耗时回归、额外绑定或无效显存分配。
4. **严格遵守 M1–M5 跨模块锚点（V1–V6）**：保持通道 A/B 分离、双帧风场一致位移与运动向量精度、`v0-q-metric` 画质下界。

### 1.3 架构选型决策

**决策：选定 4 柱 WebGPU-Native 系统性重构（R4 → R3 → R2 → R1）。**

| 路线 | 核心机制 | 优点 | 否决/采用理由 |
| :--- | :--- | :--- | :--- |
| 局部调参微修 | 强拉 `impostorSwitchPixels` + 关风影 | 改动小 | 不解 `379 MiB` 展开包、`256 MiB` 未压缩图集、`83.6 ms` 脏页卡顿、45.6 MiB 流式锁死与 G2 发秃，治标不治本 |
| **选定：R4 + R3 + R2 + R1 系统重构** | 单遍深度重建 BC7 Impostor + 3D 纹理冠层体；VSM 分层代理 + 32-bit `atomicMax` Compute 深度软光栅与真 0 脏页跳过；VG 紧凑直拉/按需容量 + 自适应限额协商与统一显存治理；Cook 紧贴 Cutout 裁剪 + 覆盖保持 LOD + 灌木代理 | 全部基于 WebGPU 2026 Core 能力，端到端闭环，覆盖全引擎几何/阴影/显存/植被 | **采用**；收益直达根源，与 M1–M5 正交叠加 |
| 全主视 UE5.7 体素软光栅 | 主视 VisBuffer 全面改 64-bit 原子体素软光栅 | 远景覆盖极稳 | WebGPU 无 64-bit 原子，主视两遍模拟带宽翻倍且重写全套烘培/着色链，已在 [植被原设计](eengine-vegetation-system-2026-12.md) 否决 |

---

## 2. 目标总架构与四柱闭环边界

```mermaid
flowchart TB
  subgraph R4["R4：单遍 BC7 Impostor + 3D 冠层体"]
    S329["Scope 329 fs_impostor_vis\n光线步进命中 -> 写 Depth + 打包命中载荷"]
    S331["Scope 331 cs_impostor_shade\n零二次步进 -> 直接解码 UV/Depth 着色"]
    BC7["OctahedralImpostorAtlas\nGPU Spark BC7 (rgba8 -> bc7-rgba-unorm)\n256 -> 64 MiB (4x)"]
    VOL3D["CanopyVolume 16^3\ntexture_3d<f32> 硬件三线性滤波"]
    S329 --> S331
    BC7 --> S329
    BC7 --> S331
    VOL3D --> NS["NativeSurface"]
  end

  subgraph R3["R3：VSM 阴影分层 + 32-bit Compute 深度光栅"]
    TIER["三级阴影契约\n近树 M4 静动分离 · 远树/Clip>=2 阴影代理 · 灌木走 Bend SSS"]
    ZERO["VSM 真 0 脏页短路\nCompute 间接派发 (0,0,0) / 零空 RenderPass"]
    CSW["32-bit atomicMax(u32) Compute 深度光栅\n消除不透明阴影 2x2 Quad Overdraw 与页放大"]
    TIER --> ZERO --> CSW
  end

  subgraph R2["R2：VG 去展开直拉 + 自适应显存治理"]
    PULL["Cluster-Instanced 直拉 / 紧凑包\n废除 256 MiB 索引展开 payload"]
    BUDGET["Adapter 限额按档协商 + EngineMemoryBudget\n打通 geometryResidency -> GeometryProductMultiRuntime\n流式页池 45.6 -> 256-384 MiB"]
    PULL --> BUDGET
  end

  subgraph R1["R1：Cook 紧贴裁剪 + G2 覆盖保持 + 灌木代理"]
    TRIM["Alpha 紧贴多边形裁剪\n砍掉 50-70% 透明 discard 像素"]
    CLOD["覆盖率保持粗化 + 中景饱满度保护\n灌木群接入 Impostor/距离代理"]
    TRIM --> CLOD
  end
```

### 2.1 R4：单遍深度重建 Impostor + GPU BC7 压缩图集 + 3D 纹理冠层体

1. **Scope 329 → Scope 331 零二次光步进**：
   - `OctahedralImpostorPass` 现役 Scope 329 写出 `r32uint`（当前仅存 `instanceSlot + 1`，实际 `instanceSlot` 上界 `< 2^20`）与主 `depth32float`。
   - 保持 `r32uint` 单通道 VisBuffer 零额外显存增量，或者直接由 Scope 331 读取主 Depth Buffer 的 Reverse-Z `depth` 反投影得到精确世界命中点 `p_world`，再经 `world_to_object` 还原局部命中点 `hit_local` 与归一化八面体坐标，直接查 dominant cell 的 Albedo/Normal/ORM/CanopyVis（与 Scope 329 使用同一 `dom_frame` + `parallax_uv` 计算，**完全删除 Scope 331 的 `impostor_march_sphere` 26 步循环**）。
   - 验证关键点：若单像素深度反投影重构的 `(uv, hit_depth)` 与 Scope 329 命中完全一致（浮点误差 `< 1e-4`），则画质像素级等价、零新 GBuffer、零显存增幅，Scope 331 耗时直降 60%+。
2. **GPU Spark BC7 压缩 `OctahedralImpostorAtlas`**：
   - 复用现役 `ImageTextureTranscoder`（Spark `bc7-rgba` WGSL kernel）：当 `device.features.has("texture-compression-bc")` 且提供了 `imageTextureKernels` 时，`OctahedralImpostorAtlas` 在写入 mip0 + 生成完整 mip 链后，通过 GPU Spark Compute 将 4 张 2D-Array（`albedoAlpha`、`normalDepth`、`ormSss`、`canopyVis`）逐层逐 mip 编码为 `bc7-rgba-unorm`（16 B / 4×4 block = 1 B/texel），随即销毁临时 `rgba8unorm` 源纹理。
   - 严格保持便携回退：当无 `texture-compression-bc` 或无 Spark kernels（如极简单测/无 kernel Oracle）时自动保留 `rgba8unorm`，渲染语义与采样代码完全一致（WGSL 均通过 `texture_2d_array<f32>` 采样）。
   - 显存收益：12 树种 4×1024² mip 链由 **`256.36 MiB` → `64.09 MiB`**（立省 `192.3 MiB`，4× 压缩）。
3. **16³ 冠层体与叶微变化优化（严守 `+0` 采样纹理不变量）**：
   - 保持 `NativeSurface` Group 1 `@binding(25)` 为 `read-only-storage`（不消耗 `≤ 16` 采样纹理硬顶），将 `native_sample_canopy_volume` 升级为单次边界提升 + 相邻 X 体素双半字融合查表（`native_canopy_read_x_lerp`，减少约 40% 存储读取与 7/8 越界分支）；同时将 `foliage_leaf_micro_tint` 的双次 3D 晶格噪声合并为单次双通道晶格噪声（`foliage_value_noise_3d_pair`，ALU 降 4×）。

### 2.2 R3：VSM 阴影分层契约 + 0 脏页真跳过 + 32-bit Compute 深度软光栅

1. **三级阴影投射契约**：
   - **实例级最大阴影距离 / 阴影裁剪标志**：在 `GpuScene` / `VsmSettings` 中为小尺度或远景植被提供清晰的阴影投射距离与 Clipmap 上限控制：
     - 超过 `impostorSwitchPixels` 已切 Impostor 的远景宏观树，在 VSM 远 Clipmap 中不再遍历 18 万面遮罩叶簇，改由 **低开销阴影代理/截断策略** 接管（`cull_instances` 在 `is_shadow` 路径按实例尺寸与 Clipmap 像素密度跳过次像素遮罩叶群，或走简化阴影代理）；
     - 矮灌木（`< 2.5 m`）在场景侧默认关闭 VSM 投射（`castShadow = false`），由 Bend SSS 接触阴影 + 64-ray Canopy AO + `16³` 冠层体提供更自然无锯齿的微阴影。
2. **真·0 脏页零 RenderPass 空转（消除 `1.4–1.6 ms` 稳态税）**：
   - 定位现役根因：`VsmAtlasRasterPass` 无条件调用 `execution.selectBatches` → `ShadowMeshletBounds.encode` → `VsmGeometryRaster.encode`（内含 `chunkCount` 轮 Compute + `loadOp:"load"` 大页表 RenderPass），即便 `dirtyCount == 0` 也会触发全套 Pass 切换与深度附件加载/回写。
   - **架构改造**：
     - (a) **不透明/代理阴影走 WebGPU Core 32-bit `atomicMax(u32)` Compute 深度软光栅**：在 `VsmGeometryRaster` 内对非 Alpha-Test 几何（`route.program === null`）增加基于 `atomicMax(u32)` 的 Compute 软件光栅路径，将小三角（包围盒 `≤ 32×32` 影纹素）直接光栅化至页深度存储缓冲并间接回写 Atlas——零 2×2 Quad Overdraw、零多页索引复制放大，且 0 脏页时通过 `dispatchWorkgroupsIndirect(0,0,0)` 达 **0.0 ms** 硬件开销；
     - (b) **合并并抑制空硬件 RenderPass**：通过 VSM 紧凑单 chunk / 异步滞后 1 帧空页状态（或 GPU 间接零绘制合并）消除稳态 0 脏页时的冗余 Pass 切换与 `ShadowMeshletBounds` 全量扫描，将稳态 0 脏页 VSM 总耗时压至 **`< 0.45 ms`**。

### 2.3 R2：VG 去 `256 MiB` 索引展开包 + 设备限额自适应协商与统一显存治理

1. **Cluster-Instanced 直拉绘制（消除 `256 MiB` `payload` 与 `2.5 ms` 打包税）**：
   - 现役 `view_geometry_packet.ts` 为每个可见三角形写出 3 个 32-bit 顶点索引 + 1 个 primitive word（16 B/三角），按 `DEFAULT_VIEW_GEOMETRY_MAX_BYTES = 256 MiB` 预留巨型缓冲，且对风动植被完全不做三角剔除却照样全量展开拷贝。
   - **重构为紧凑 Cluster-Bin 直拉（Zero-Expansion Cluster Pull）**：
     - `view_geometry_packet` 不再展开百万三角形的 32-bit 索引，仅做两件轻量事：① 按 `(raster_class, double_sided)` 对可见簇计桶、前缀和排序，写出紧凑的 **`bin_cluster_refs`（8 B/簇）** 与每个 Bin 的 `drawIndirect(maxClusterTris * 3, binClusterCount, 0, firstCluster)` 参数；② 可选地对静态非风动簇写出 **128-bit 存活掩码（16 B/簇）**（131,072 簇仅占 **`2.0 MiB`**，较 `256 MiB` 缩小 **128×**！）。
     - `native_packet_visibility` 顶点着色器通过 `instance_index` 查 `bin_cluster_refs`、`vertex_index / 3` 取局部三角编号、`vertex_index % 3` 直接从常驻几何页拉取 8-bit 局部索引与顶点（超出 `tri_count` 或掩码为 0 的槽位直接输出 `NaN` 由硬件零开销丢弃），完整保持 `VisibilityKey`、`primitive-index`、双帧风场位移与 `NativeSurface` 100% 字节级一致！
     - 显存直降 **`240+ MiB`**，同时彻底消除 2.4M 三角载荷截断上限。
2. **自适应 WebGPU 限额协商 + 统一显存预算接线**：
   - `RendererCore` 在 `requestDevice` 阶段按目标档位向 `adapter.limits` 有界协商 `maxBufferSize` 与 `maxStorageBufferBindingSize`（桌面独显在 adapter 允许时从 128 MiB 协商至 256–512 MiB，严守 [WEBGPU.md](file:///d:/shu/engine/docs/WEBGPU.md) 不盲目拉满适配器最大值）。
   - 重构 `GeometryProductResidencyProfile` 的自动档位推导：依据实际协商后的 `device.limits` 与可选的 `RendererConfig.geometryResidency` 显式预算推导桌面档（如 `256–384 MiB` 页池），并彻底打通 `RendererConfig.geometryResidency → GeometryProductMultiRuntime` 与 `examples/lib/cooked-scene.ts`（删除死参 `_geometryCapacityBytes`）。
   - 将 `ShadowMeshletBounds` 由固定 `64 MiB` 改为按实际影簇上限动态缩放（默认 `16–24 MiB`），把释放的显存全部反哺给几何流式页池。

### 2.4 R1：Cook 期紧贴 Cutout 裁剪 + 覆盖率保持 LOD（闭合 G2）+ 灌木代理

1. **离线紧贴 Alpha Cutout 网格裁剪**：
   - 在阔叶/灌木叶片预处理管线（通用纹理透明边界分析器，不绑定特定资产）中，分析 `ALPHA_MODE=MASK` 贴图的不透明像素掩码，生成紧贴轮廓的 6–8 顶点裁剪多边形（或按 UV 子岛贴合裁剪），替换松散矩形卡片，直接砍掉 50%–70% 透明 `discard` 像素与过绘制。
2. **覆盖率保持 LOD（推进并闭合 G2 核心诉求）**：
   - 针对断续叶卡在 `meshoptimizer-clod` 粗层面积骤降的问题：在离线预处理/Cook 阶段对 MASK 叶片生成覆盖率保持的粗层（面积补偿微膨 + 禁止累计投影面积比跌破阈值继续塌缩），确保中远景树冠在降面 **3–5×** 的同时投影能量与亮度保持饱满。
3. **灌木群 Impostor / 中远景代理统一接管**：
   - 将 `procedural-forest` 中 965 棵下层灌木纳入 Impostor / 距离代理与阴影分层体系，重烘焙资产并端到端实机验证。

---

## 3. 整帧成本卡（Cost Card，RTX 2060 SUPER · 1080p · FSR3 0.77×）

| 指标 | 基线实测（`trail-hero` / 20 脏页） | **重构目标（稳态 / 20 脏页）** |
| :--- | :---: | :---: |
| VG 遍历 + 打包 + 光栅 | `11.5 ms` | **`≤ 5.0 ms`** |
| VSM（需求 + 分配 + 光栅） | `1.5 ms` / **`83.6 ms`** | **`≤ 0.45 ms`** / **`≤ 5.0 ms`** |
| Octahedral Impostor（329 + 331） | `1.8 ms`（`imp=360` 为 `4.1 ms`） | **`≤ 1.5 ms`**（即使拉近接管） |
| NativeSurface 着色 | `3.8 ms` | **`≤ 2.8 ms`** |
| 整帧耗时 / FPS | `28.0 ms (35.7 FPS)` / **`116 ms (8.6 FPS)`** | **`≤ 16.6 ms (≥ 60 FPS)`** / **`≤ 22 ms (≥ 45 FPS)`** |
| Live 总显存 / 流式页池 | `1,126 MiB` / `45.6 MiB`（`1,600` 次失败） | **`≤ 880 MiB`** / **`256–320 MiB`（`0` 次失败）** |
| Bistro 1080p 回归（V5） | `12.19 ms` | **`≤ +0.15 ms`（零回归）** |
