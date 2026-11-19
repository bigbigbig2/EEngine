---
id: eengine-architecture-review-and-convergence-plan-2026-11
state: current
verifies:
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/WorldRenderState.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/render/vsm/VsmAllocatePagesPass.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/vsm/VsmSettings.ts
    - engine/src/shaders/vsm_allocate_pages.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/GpuMaterialStore.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/render/gi/surfel/SurfelGiRenderer.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiV3Settings.ts
    - engine/src/render/gi/v3/GiV3Capacity.ts
    - engine/src/render/gi/v3/GiV3Abi.ts
    - engine/src/render/gi/v3/GiScreenGuide.ts
    - engine/src/render/gi/v3/GiScreenAbi.ts
    - engine/src/render/gi/v3/GiView.ts
    - engine/src/render/gi/v3/GiHybridQuery.ts
    - engine/src/render/gi/v3/GiRadianceSolver.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/shaders/gi_radiance.ts
---

# EEngine 全工程架构审查与最终性能收敛规划（2026-11）

> **证据口径声明**：本文档严格区分四类信息来源，禁止混用或将理论推算写为实测收益：
> - **`[已实测]`**：来自仓库性能档案（GTX 1650 Ti / RTX 2060 SUPER 硬件时间戳与采样原件）。
> - **`[源码证实]`**：直接读取当前 `master`（`6c526446`）生产代码、Shader、ABI 与调度参数得出的事实。
> - **`[理论推导]`**：基于结构体步幅、分辨率、缓冲容量、GPU 占用与渲染管线执行模型计算的上下界。
> - **`[尚待验证]`**：尚未在真实完整场景或目标硬件上运行的组合项与验收空白。

---

## 1. 当前架构与模块关系全景

### 1.1 代码库与分支现状 `[源码证实]`

- **当前分支与基线**：`master` 位于 `6c526446`（合并了 `perf/v6-architecture` 双亲 `17e47b91` 与 `59d72233`）。
- **生产渲染路径**：V6 全线已作为默认主渲染链路运行，包括 `RendererCore`、`FrameProgram` / `FrameProgramLowering`、`ViewGeometryExecution`（M3 VG 剔除）、`OpaqueDirectionalLightPass` + `NativeSurface`（M2 紧凑方向光 + 原生着色）、`Vsm*Pass`（M4 本地失效与安全深度延迟）、`VirtualTextureResidency`（M4 合并 copy）、`SssrRuntime` / `XeGTAO` / `WeatherEndpoints`（M5）以及 `NativeTaaRuntime` / `SurfacePresentPass`（M1）。
- **生产 GI 状态**：当前生产漫反射 GI 仍为 **Surfel V2**（`SurfelGiRenderer` + `WorldRayScene`）。**GI V3**（`engine/src/render/gi/v3/**`）停留在隔离的 M5 + M1~M5 性能重构预切换阶段，由 `WorldRenderState.prepareGiV3` 占位；原定 M6 生产切换已冻结，不进入主帧图。
- **未退清的历史包袱**：`GpuMaterialStore`（连同 `GpuClosureMaterialAbi`、`GpuShadingMaterialAbi`、`GpuComputeMaterialAbi`、`GpuShadingProgramAbi`）仍挂载在 `GraphicsContext.material_store` 与 `GpuRenderWorld.ts`；`gbuffer_encode.ts` 仍被 `render_debug_view.ts` 引用；`WorldRayBvh` / `WorldRayBlas` 被 Surfel V2 消费，且其构建开销在冷场景加载阶段仍不可忽略。

### 1.2 端到端数据流、资源生命周期与执行全景 `[源码证实]`

```mermaid
flowchart TD
  subgraph CPU_Prep["CPU / Worker 准备与发布 (非本帧阻塞)"]
    AR["AssetRelease (rangeConcurrency=4, SHA-256)"] -->|"Cooked/Raw 流"| CAP["CookedAssetPreparation & GpuModelResidency"]
    CAP -->|"8 models/batch (自适应)"| SP["ScenePublication & GpuRenderWorld"]
    SP -->|"CompiledAppearanceGraph"| GNMS["GpuNativeMaterialScene (4并发PSO编译)"]
    SP -->|"Surfel开启时强制等待"| SV2P["SurfelGiRenderer (WorldRayScene BLAS/TLAS)"]
  end

  subgraph Frame_Sync["帧调度边界 (RendererCore -> FrameCoordinator -> FrameGraph)"]
    RC["RendererCore.render() (Surfel V2 含 generator yield)"] --> FG["FrameProgram -> FrameProgramLowering (拓扑缓存)"]
    FG --> FGC["Single GPUCommandContext Submit + Fence Retirement"]
  end

  subgraph GPU_Exec["当前生产 GPU 执行链 (1920x1080)"]
    VIS["ViewGeometryExecution (First Traversal + Raster -> Visibility u32)"] --> HZB1["HierarchicalZBuffer (rg16float + 条件恢复参数)"]
    HZB1 -->|"0-reject 跳过"| LATE["Late Recheck + Final HZB"]
    LATE --> VSM["VSM: DepthBounds -> Demand -> Allocate(dirtyBudget=64) -> Raster -> Invalidate"]
    LATE --> AO["XeGTAO (Prep -> Main -> Filter -> Temporal)"]
    VSM --> ODL["OpaqueDirectionalLightPass (rgba16float 8B/px, 重解Visibility算平面)"]
    SV2P -->|"Surfel V2 Resolve"| SGI["Surfel GI (surfel-gi stage)"]
    LATE --> LL["LocalLightWork + Clouds/Fog Endpoints (31.64 MiB)"]
    ODL --> NS["NativeSurface (Tiles -> Bins -> Compute Evaluate: 重解Visibility + 材质 + VT + IBL + Seed rg32uint)"]
    SGI --> NS
    LL --> NS
    AO --> NS
    NS --> SSSR["SSSR (quarter-rate + 空闸门)"]
    NS --> OIT["NativeTransparency (WBOIT)"]
    NS --> TAA["NativeTaaRuntime (Scale=1.0) / FSR3 (Scale<1.0)"]
    TAA --> BLOOM["Bloom (半分辨率 up0)"]
    BLOOM --> PRES["SurfacePresentPass (融合 5-tap RCAS + Glow)"]
  end

  subgraph GI_V3_Iso["隔离态 GI V3 (未切生产)"]
    G3W["GiWorld: SourceCatalog + GiBrickPool + GiVoxelStore (Ordinary + Exact Attachments)"] --> G3R["GiRadianceSolver (Direct/LightDB + Cosine 3-ray -> Radiance Bank)"]
    G3G["GiScreenGuide (重跑 NativeExecutionBins + 全材质算 Normal/Pos/Motion/64B ID)"] --> G3V["GiView (R32 Depth 金字塔 + ScreenTrace + HybridQuery + 36-ray Probes + 补采样队列)"]
    G3R --> G3V
  end
```

### 1.3 关键子系统当前所有权矩阵 `[源码证实]`

| 阶段 / 子系统 | 当前唯一 Producer / Owner | 核心 GPU 产品 | 当前直接消费者 | 是否存在双链/冗余 |
| :--- | :--- | :--- | :--- | :--- |
| **资产传输与解码** | `AssetRelease` / `CookedAssetPreparation` | 几何页、ImageTexture 页 | `GpuModelResidency`、`VirtualTextureResidency` | 存在 `AssetRelease` 四并发 + 全包 SHA-256 串行阻塞 |
| **虚拟几何与可见性** | `ViewGeometryExecution` | `Visibility` (`r32uint/rg32uint`)、`FrameInstances` (`336B/slot`) | `HZB`、`OpaqueDirectional`、`NativeSurface`、`NativeTransparency` | **无双链**（M3 已合流共享 `FrameInstances`） |
| **层级深度** | `HierarchicalZBuffer` | `rg16float` min/max 金字塔 | `ViewGeometryExecution`、`SSSR`、`XeGTAO` | GI V3 另有 `21.33 MiB` `r32float` 深度金字塔重复生产 |
| **方向光与阴影** | `Vsm*Pass` + `OpaqueDirectionalLightPass` | `VSM Atlas` (`depth32float`)、`rgba16float` 方向辐照 | `NativeSurface`、`NativeTransparency` | `OpaqueDirectional` 与 `NativeSurface` **重复解算 Visibility 图元** |
| **材质与主着色** | `GpuNativeMaterialScene` + `NativeSurface` | `hdr` (`rgba16float`)、`TemporalSeed` (`rg32uint` `8B/px`) | `SSSR`、`NativeTaaRuntime`、`SurfacePresentPass` | `GpuMaterialStore` 旧 ABI 仍残留挂载；GI V3 `GiScreenGuide` **重复运行完整材质着色程序** |
| **全局光照 (生产)** | `SurfelGiRenderer` (`WorldRayScene`) | `surfel_gi_diffuse` | `NativeSurface` | 强制阻塞整场 Preload；`RendererCore` 含 `yield` 帧中暂停点 |
| **全局光照 (隔离)** | `GiWorld` + `GiRadianceSolver` + `GiView` + `GiScreenGuide` | `gi_diffuse`、`gi_outgoing` | 仅独立 GI V3 Oracle / 隔离视图 | **架构与 V6 高度割裂，资源膨胀严重** |
| **时域与后处理** | `NativeTaaRuntime` / `Fsr3`、`BloomPass`、`SurfacePresentPass` | 抗锯齿 HDR、Present 缓冲 | 屏幕输出 | **已干净收敛**（`scale=1.0` 与 `<1.0` 互斥并按 fence 释放历史） |

---

## 2. V6 与 GI V3 真实完成度评估

### 2.1 V6 性能重构 M1–M6 真实成绩单

根据 `docs/implementation/eengine-v6-*.md` 及 GTX 1650 Ti（1920×1080, DPR 1, Scale 1.0）ABBA 同条件硬件实测记录：

| 模块 | 目标方向 | 真实落地状态 | 实测收益 `[已实测]` | 画质/能力取舍评估 | 架构评价 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **M1** | Native TAA 1.0、Seed `rg32uint`、Present 融合、晴空 6 阶段分帧 | **完全完成并收口** | Bistro 帧 GPU P50 `-16.2%`（`23.07→19.33 ms`）、显存 `-123.6 MiB`；Dungeon 突破 60 FPS（`19.43→15.60 ms`）；动态太阳 P99 从 `18.22→5.90 ms`（`-67.6%`）；消除 `14` 个 Pass | **几乎无损且更干净**：21-bit 运动量化误差 `≤0.0018 px`；`scale=1` 用 `NativeTaa`，缩放态保留 `Fsr3`；75m 晴空滞回消除抖动跳变 | **高度成功**，可正式结项 |
| **M3** | VG 法线锥、LDS 微三角形剔除、单窗直写、`FrameInstances` 共享、条件 HZB | **完全完成并收口** | VG 压力场景 GPU P50 `-6.93%`（VG `-36.67%`）、消除 `23` Pass、显存 `-174.8 MiB`；Bistro 消 `8` Pass、VG 显存 `-54.3 MiB`（`-40.5%`）、CPU `-14.85%` | **零画质损失**：Oracle 核对 `missing===0 && extra===0`；5,000 组随机非均匀缩放法线锥零误杀 | **高度成功**，可正式结项 |
| **M2** | `OpaqueDirectional` 单写+`8×8` 广播、Surface 切线/清漆 DCE + LDS 簇广播、VT 4-word 元数据与 Q1 分层采样 | **已上线，整体有效但遗留结构矛盾** | Dungeon GPU Union `-9.0%`（Scope 193 `-18.9%`, Scope 299 `-48.1%`）；Bistro GPU Union `-11.53%`（`18.19→16.09 ms`，Scope 193 `-17.4%`, Scope 299 `-35.9%`），逻辑瞬态 `-15.82 MiB` | **有界合理取舍**：VSM 5-tap 早退/远景 4-tap 允许极少细阴影偏差；非颜色与远景颜色图时域下用单 Mip IGN 随机三线性，保留精确覆盖与诊断双 Mip | **局部成功**，仍留有"重解 Visibility"与"154 个冷编大 Shader"结构瓶颈 |
| **M5** | SSSR quarter-rate+空闸门、XeGTAO Performance 8-tap、Weather 双端点合一 | **已上线，达标** | 运动配对 Bistro `-9.85%`（`17.30→15.60 ms`）、Dungeon `-17.13%`（`14.16→11.73 ms`）；Weather 端点 `63.28→31.64 MiB` | **合理画质/成本比**：采用原有 `Performance` AO 档与 `quarter-rate` SSSR（均可通过预设切回原档）；Weather 透射 max 绝对误差 `4.89e-4` | **务实成功**，不值得继续死磕 |
| **M4** | VT copy 合并、VSM 局部拓扑失效与安全深度延迟、选中页记录复用 | **部分有效，核心痛点未闭合** | VT copy 数 `-66.7%`（`1957→652`），VSM prepare `-5.31→2.23 ms`（固定发布重放 `P95 43.58→34.47 ms`） | VSM 深度延迟保守限定为单 View `point/stable-PCF`，零错画，但 Bistro 实景仅减少极少失效页（`2123→2122`） | **治标未治本**：VT 收敛 `36.7s` 未加快；VSM 自然流送仍有 **`75–109 ms`** 卡顿尖峰 |
| **M6** | `GPUTextureAllocator` 96 MiB 软水位、Cooked 准备重叠、`AssetRelease` 定向准入 | **整体未达标** | 纹理池高压可正确回收到 52 MiB；局部去重降 CPU 约 `0.15 ms` | 无画质变化；两个 PSO 调度重排方案（`B/C`）与延迟校验（`E1/E2`）均无净收益并已撤回 | **未触及核心瓶颈**：Bistro 首 GPU 仍 `20.5–24.9s`、首完整材质 `38.5–45.7s`、视角就绪 `53.9–61.0s` |

### 2.2 GI V3 真实完成度 `[已实测 + 源码证实]`

- **已实现部分**：完整的隔离世界端与屏幕端闭环已在独立 GPU Oracle 上通过数值与生命周期校验，包含 `GiBrickPool`、`GiVoxelStore`（普通平面 + Exact 局部片段）、`GiHybridQuery`（DDA + Exact 区间归约）、`GiRadianceSolver`（多光源直接光 + 3-cosine 二次弹射更新）、`GiScreenGuide` + `GiView`（`6×6` Probe + 3×3 空间滤波 + 补采样旋转 + 时域稳定 + Native Outgoing 反馈）。
- **核心问题（为何 M6 必须继续冻结）**：
  1. **性能仅在极小孤立样本可跑**：19×21（4 个 Probe）孤立测试经过 M1~M5 性能重构（Pass `809→123→28`，Indirect `560→448→65`）后仍耗时 **GPU P50/P95 = `1.365 / 2.915 ms`** `[已实测]`。
  2. **完整 1080p Sponza 实测尚未闭合**：执行记录第 19 节显示 Sponza 隔离重放刚进入基准尝试阶段，尚无完整 1080p 帧时、收敛画质和内存峰值签收 `[尚待验证]`。
  3. **资源规划与真实 GPU 预算严重背离**：默认配置 `maxOwnerBytes = 3328 MiB`、Sponza 规划 `maxOwnerBytes = 3840 MiB`（接近甚至超过 4 GiB 桌面显卡可用边界）`[源码证实]`。

---

## 3. 合流后（`6c526446`）架构一致性审查

`6c526446` 将 V6 主链路与主分支其余模块完成了物理接线合并，经源码级审查，目前主要呈现出以下一致性事实与潜在冲突：

1. **生产链内部高度自洽，无新旧 A/B 开关残留 `[源码证实]`**：
   - `RendererCore`、`FrameProgramLowering`、`NativeSurface`、`NativeTaaRuntime`、`Vsm*Pass` 之间已经彻底清除了多分支兼容 bridge。`NativeSurface` 仅在 GI 隔离变体生成时按 `profile.giGuide` / `giDiffuse` 注入检查，生产 WGSL 零额外采样或同步开销（与收敛记录描述一致）。
2. **新旧资产/材质链路尚未彻底"物理绝育" `[源码证实]`**：
   - `GraphicsContext.material_store`、`GpuRenderWorld.ts`（`mapMaterialAssociationSlots`、`GpuMaterialStore`）及 `GpuClosureMaterialAbi.ts`、`GpuShadingMaterialAbi.ts`、`GpuComputeMaterialAbi.ts`、`GpuShadingProgramAbi.ts` 依然存在于生产代码依赖图中；`render_debug_view.ts` 依然导入 `gbuffer_encode.ts` 的 `GBUFFER_ENCODE_WGSL`。这违背了 `AGENTS.md` "立即删除旧依赖" 的原则，也导致维护者容易误判材质 ABI 边界。
3. **V6 与 GI 之间的"双输割裂" `[源码证实]`**：
   - **生产 GI（Surfel V2）与 V6 异步流式启动理念冲突**：`RendererCore.ts:3426-3433` 明确规定开启 Surfel GI 时，只要 `pendingModels > 0` 就阻断/延迟渲染直到全场景预处理（包括 `WorldRayScene` BLAS 构建）完成，且 `renderViewsFrame()` 内部在 line 3860 使用生成器 `yield scenePreparation.then(...)` 进行帧中异步暂停。这直接破坏了 V6 追求的"粗层首帧秒出 + 渐进流式"模型。
   - **隔离 GI（GI V3）与 V6 的产品复用断裂**：`GiScreenGuide` 独立运行一遍 `NativeExecutionBins` 与所有 Material Compute Program 来获取 `Position + Normal + Motion + Identity`；`GiView` 自己从 `Depth` 重新构造一套 `21.33 MiB` 的 `r32float` 深度金字塔，完全绕过了 V6 已构建的 `HierarchicalZBuffer`（`rg16float`）与 `NativeTemporalSeed`（`rg32uint`）。
4. **`OpaqueDirectionalLightPass` 与 `NativeSurface` 的拆合悖论 `[源码证实 + 已实测]`**：
   - 二者在当前帧中对同一张 `Visibility` 纹理各自做了一遍 `geometry_resolve_work`、集群顶点加载与世界空间变换。按直觉应当合并；但 M2 ABBA 实测却证明拆出 `OpaqueDirectionalLightPass` 让总 GPU 时间 **降低了 9%～11.5%** `[已实测]`。原因在于 WebGPU（非 Bindless / 8 Storage Buffer 上限）下，`NativeSurface` 的单 Shader 已经背负了材质图、VT、Local Lights、IBL、SSSR 输出、Temporal Seed 等巨量逻辑，把复杂 VSM（`vsm_sampling`）与大气云投影抽离出去，大幅压低了 `NativeSurface` 的 WGSL 寄存器占用与波前溢出（Register Spilling）。**因此不能粗暴地把 VSM 再塞回巨型 `NativeSurface` 中，而应通过共享"轻量几何解包/Surface 预处理层"来消除重复解码！**

---

## 4. 当前最严重的性能与正确性问题清单

按**端到端影响面 × 性能破坏度 × 架构阻塞度**排序：

### 问题 #1（严重度 S0）：GI V3 的 `exact` 退化灾难与 1.1–3.8 GiB 显存爆炸 `[源码证实 + 理论推导]`

- **源码根因**：`engine/src/shaders/gi_voxel_build.ts:192, 254` 中，只要一个体素（Cell）内包含 `count > 1` 个三角面片，**或者**单面片投影边缘落入 Cell 内导致 `min(inside0, inside1, inside2) < 0.00001`，该 Cell 就会被永久标记为 `exact`（Kind = `2u`）。
- **性能/容量机理**：设计初衷是让 `exact` 作为少数"例外"，实际在真实三角网格（如 Sponza、Bistro 门框/斜墙/拱顶/植物）中 **94% 以上的非空 Cell 都满足 `count > 1` 或部分穿格**（`eengine-gi-v3-surface-radiance-2026-11.md` Sponza 普查已印证 161/171 退化）。结果造成系统不仅承担了一整套 Brick/Voxel 间接索引与属性内存，**同时**为几乎所有几何再分配海量逐片段精确链表、材质与 Attachment：
  - `GiV3Capacity.ts` + `GiV3Abi.ts` + `GiV3Settings.ts` 精确账本：
    - 默认配置（`brickCapacity=4096, exceptionCapacity=1M, sourceReferenceCapacity=4M`）：`surface-material` `~130 MiB` + `voxel-fragment-directory` `~65 MiB` + `fragment-material-and-surface` `~192 MiB` + `exception-attachments` (`96 B × 1M`) `96 MiB` + 双代 `exception-radiance` (`64 B × 1M`) `64 MiB` + 调度/连续/View 缓冲 → **World 上限 `1152 MiB`、View 上限 `1024 MiB`、Owner 总上限 `3328 MiB`**。
    - Sponza 规划配置（`exceptionCapacity=4M`）：仅 `exception-attachments` (`96 B × 4M = 384 MiB`) + 双代 `exception-radiance` (`256 MiB`) + View `964.84 MiB` → **Sponza 规划峰值 `2625.18 MiB`，Owner 上限 `3840 MiB`** `[已核对设计/执行记录]`。
  - 更糟的是 WebGPU 单 Binding 上限（常见桌面卡 128 MiB～1 GiB，设计按 `bankRecordCapacity = 1,048,576` 分 Bank），迫使 `GiWorld` / `GiHybridQuery` / `GiRadianceSolver` / `GiView` 在 Shader 和 Pass 间做**最多 4 个 Attachment Bank × 多个 Source Segment** 的笛卡尔乘积循环调度。

### 问题 #2（严重度 S0）：GI V3 屏幕端重跑材质、高 Dispatch 密度与 570–1140 帧补采样尾迹 `[源码证实 + 理论推导]`

- **源码根因**：
  1. `GiScreenGuide.ts:91-98, 374-395`：按 `NativeExecutionBins × Windows` 另起一组 Compute Pass 重新解包 Visibility 并执行材质节点求值（只为提取法线与基础导向），并将 `48B GiScreenGuide + 64B GiScreenIdentity` 写入全屏双缓冲 Ping-Pong：**1080p 下仅 Guide + Identity 4 张 Buffer 即占 `442.97 MiB`** `[理论推导]`。
  2. `shaders/gi_screen.ts:863-895`：另起 12 个 Compute Pass 构建 `2048×2048 r32float` 深度金字塔（**`21.33 MiB`**），功能与 `HierarchicalZBuffer` 重叠 `[已实测/源码证实]`。
  3. `GiView.ts` + `GiHybridQuery.ts`：屏幕 Probe（间距 16，1080p 下 `120 × 68 = 8,160` 个 Probe × `36` 条射线 = **`293,760` 条主射线**）加上补采样（Supplementary Receivers）在 M1~M5 重构前高达 809 Pass / 560 Indirect；在最近重构后虽把 19×21 小图压到 28 Pass / 65 Indirect，但在 1080p 下 `eengine-gi-v3-execution-2026-11.md` 第 584 行自证：**仅 `GiView.encode` 对潜补采样批循环即需编码 `1,140` 批**，而固定每帧轮转约 `1,820` 像素补采意味着当相机快速转身且局部缺少 Probe 支撑时，最坏可能需要 **`570 ~ 1,140` 帧（60 FPS 下约 9.5~19 秒）** 才能完成一轮全屏补采样，产生严重的黑斑/延迟收敛长尾 `[理论推导]`。

### 问题 #3（严重度 S1）：V6 冷启动 20–26s PSO 编译墙与 55–61s 视角就绪 `[已实测 + 源码证实]`

- **实测数据**：Bistro（154 个 PSO）在 GTX 1650 Ti 上导航到首 GPU 完成 **`20.5–24.9 s`**，首完整材质 **`38.5–45.7 s`**，完整视角就绪 **`53.9–61.0 s`**；四个完整 Appearance Compute 在首帧提交后第 19.57 s 启动，**单个 Compute PSO 编译耗时长达 `26.33 s`** `[已实测]`。
- **源码根因**：
  1. **巨型单体 WGSL 生成器**：`shaders/native_surface.ts` 为每组唯一的 `(program.key, bindingSet, unlit)` 拼接约 **~100 KiB**（`GpuNativeMaterialScene.ts:1132` 注释证实）的单体 Compute Shader，内含完整的三角形恢复、双份属性导数、局部光照、物理太阳+大气+云、IBL、SSSR、TemporalSeed 与 VT 反馈采样代码。对于 Dawn/FXC/DXIL 编译器而言，100+ 次独立编译含深层函数内联与循环的百 KB 级 Shader 是灾难性的。
  2. **低效的编译序列化与同步校验**：`PipelineCompilationQueue.ts:41` 与 `AppearanceProgramRegistry.ts:110` 均将并发锁死在 `concurrency = 4`，且 `AppearanceProgramRegistry.ts:479-498` 每次编译都强制绑定 `pushErrorScope("validation") + Promise.all([popErrorScope, module.getCompilationInfo()])`。在 M6 测试 `E1/E2` 取消前置 `getCompilationInfo` 后依然慢，证实**真正的时间黑洞是驱动/FXC 在单线程/有限后端线程上编译巨型组合 WGSL，而非 JS 校验 API 本身**。
  3. **全场景材质资源串行卡口**：`AssetRelease.ts:81, 179/293/391` 限制 `rangeConcurrency = 4` 并对每个定位页和每个 Blob 计算 `SHA-256`；在多资产、多材质并发加载时，与 `ScenePublication`（冷发布期间串行等待 `await retirement`：`RendererCore.ts:1144`）叠加，使首完整材质与视角收敛拖到 55s 以上。

### 问题 #4（严重度 S1）：VSM 在 VG 几何发布帧的 75–109 ms GPU 长尾 `[已实测 + 源码证实]`

- **实测数据**：Bistro ABBA 768 帧运动往返中，平均 P50 为 `16.1–17.3 ms`，但 P95 飙升至 **`78.1–92.4 ms`**，最慢帧达 **`106.56 ms`**（超 50ms 帧高达 `189–200/768` 帧）。跟踪证实峰值并非来自常规渲染，而是 **VG 新页发布引起 VSM 大规模重画**：在等工作 9 帧重放中产生 **`75,977,682` 个候选与 `71,316,377` 个 SAT 相交**，单个重画帧 `VsmAtlasRasterPass` 达 `73–75 ms`，`prepare` 达 `15.27 ms` `[已实测]`。
- **源码根因**：
  1. **无真正的多帧脏页预算摊销**：虽然 `VsmSettings.ts:45` 定义 `dirtyPageBudget = 64`，`vsm_allocate_pages.ts:313` 也取 `budget`，但在 VG 新页集中就绪（一次解锁数十上百 VG 页）或全场景大范围 invalidation 时，单帧被标脏页面仍可达 `30–497` 页，一旦选入高密度几何覆盖区域，单帧将强行对数百万个（Triangle × Dirty Page）偶对执行光栅化与 `@vertex` 侧裁剪。
  2. **高开销的逐偶对 Vertex 拉取与软件/硬件混合裁剪**：`vsm_geometry.ts:335-355` 虽已有 M4 增加的 meshlet 位图 broad-phase，但对真命中的 **~7.89M SAT incidences/P50** 偶对，在 `VsmGeometryRaster` 光栅阶段每个顶点依然需要通过 `drawIndirect` + `vsm_resolve_incidence` 二分定位与页坐标变换（即便 M4 优化了硬件 clip 单角点）。
  3. **深度延迟失效在实际场景几乎零过滤**：`vsm_caster_invalidation.ts:64` 设置 `let maximum_slope = 10002.0`，使 `reference_limit = receiver + offset * 10002.0 * texel + depth_margin` 在绝大部分大斜率/远景级联中宽松到形同虚设，实测 Bistro 失效页 **`2,123` vs 对照 `2,122`** `[已实测]`。

### 问题 #5（严重度 S1）：VT 流送冷到细 Mip 收敛延迟（36–37 s）与 8-Batch 跨源分片锁 `[已实测 + 源码证实]`

- **实测数据**：Bistro `50/32/16 MiB` 压力测试中，M4 将 Atlas Copy 数量压缩 `66.7%`（`1,957 → 652` copies），但冷启动达到目标 Mip 的 Wall-Time 反而是 `35.98 → 36.71 s`；全过程有 **337–352 帧处于 `ready P95 = 0` 但 8 个接收批全部占满** `[已实测]`。
- **源码根因**：`VirtualTextureResidency.ts:1416, 1478-1492` 在 `pump()` 中限制总并发 `this.batches.size >= 8`，但分批条件 `group.pages.length === 16 || group.pages[0]!.source !== page.source || group.pages[0]!.level !== page.level` 却强制**不同贴图来源、不同 Mip 层级不得合批**！在 Bistro 这种拥有上百张独立材质贴图的场景中，首屏同时缺页几十张不同纹理的不同 Mip，瞬间把 `8` 个 Batch 槽塞成 8 个"仅含 1～2 页的微型散批"；每个微型批下发到 `AssetRelease` 又受 `rangeConcurrency = 4` 与逐块 SHA-256 限制，加上 `VirtualTextureResidency.ts:1297` 的 4 帧迟滞过滤与 `Math.min(64, copies*0.75)` 页限，导致前端拷贝优化完全无法转化为端到端流送速度。

### 问题 #6（严重度 S2）：`NativeSurface` 占单帧 GPU 时间 40.6%，且与方向光 Pass 重复解算几何 `[已实测 + 源码证实]`

- **实测数据**：Bistro（`18.481 ms` 稳态帧）中，`Scope 193 NativeSurface` 占 **`7.406 ms`（`40.6%`）**，`Scope 299 OpaqueDirectionalLightPass` 占 **`2.097 ms`（`11.8%`）**，两者合计吞掉 **`52.4%`** 的整帧时间 `[已实测]`。
- **架构矛盾**：如第 3 章所述，两个 Compute Pass 对同一个像素各自解算一遍 Visibility → Triangle → World Transform，只因在无 Bindless 的 WGSL 下，把所有 Shading 数学揉进单一巨型材质程序已经触及寄存器溢出极限。

---

## 5. V6 剩余问题的技术裁决与优先级

对照您提出的 10 个 V6 核心审视问题，给出明确工程裁决：

1. **V6 现在到底完成了什么？** `[已实测 + 源码证实]`
   - **已完成且达标**：V6 实质性重构了 EEngine 的核心帧主干——1.0 Native TAA 时域链（M1）、VG 法线锥/LDS 微剔除与共享实例快照（M3）、`rgba16float` 紧凑方向光 + Surface 切线/清漆 DCE 与 LDS 簇缓存（M2）、SSSR 空门控/quarter-rate 与 Weather 双端点合一（M5），以及 96 MiB 瞬态纹理软水位（M6 U1）。
2. **哪些架构优化是真正成功的？**
   - **M1（全部）**：单 Pass TAA、8B `rg32uint` Seed、RCAS+Glow 融合、6 阶段晴空 IBL 分帧，是全工程收益最稳定、最干净的重构。
   - **M3（全部）**：LDS 微三角剔除 + 单窗 `#directRefs` + 跨视图共享 `FrameInstances` + 条件 HZB，直接消灭 8–23 个 Pass 和 54–175 MiB 缓冲。
   - **M2（方向光拆出 + LDS 簇缓存 + 编译期 DCE）与 M5（SSSR 空门控 + Weather 单端点）**。
3. **哪些仅仅改善了局部指标，没有改善整帧或端到端成本？**
   - **M4 VT Atlas Copy 合并**：copy 次数降 67%，但端到端流送收敛 `36s` 零改善（瓶颈在 8-Batch 跨源分片 + IO/SHA-256 管道）。
   - **M4 VSM 接收深度延迟**：代码正确性完整，但在 Bistro 实景只少失效 1 页（`2123 → 2122`），端到端零提速。
   - **M6 E1/E2 编译校验重排与 B/C PSO 预热顺序调换**：排队时间戳前移，实际首完整材质 `38–42s` 不降反微升。
4. **哪些优化通过牺牲画质换取性能？牺牲是否合理？**
   - M1 `NativeTaaRuntime`（非缩放态替代 FSR3）：画质更锐更稳定，属于**正收益升级**。
   - M2 方向光 `level >= 2` 4-tap VSM 与 `level < 2` 5-tap 极值早退、远景/非色图随机三线性单 Mip：极轻微理论偏差换取 `-11.5%` 整帧耗时，**在游戏级实时目标下完全合理**（且保留独立精确覆写与诊断入口）。
   - M5 XeGTAO `Performance` 8-tap 与 SSSR `quarter-rate`：**属于合理的预设档位下探**，且未删除原高画质预设。
5. **哪些代码虽然已经重构，但仍然存在明显的性能浪费？**
   - `NativeSurface` 与 `OpaqueDirectionalLightPass` 双重 Visibility/几何解算；`NativeSurface` 生成上百个 ~100 KiB 巨型冷编译 Shader；`VSM` 无多帧时间片限流导致的 VG 发布期百毫秒卡顿；`VT` 8 槽按 `(source, mip)` 死锁微小 Batch；`AssetRelease` 全量页级 SHA-256 阻塞流式到达。
6. **哪些模块的实现已经相当合理，不值得继续投入？**
   - **`NativeTaaRuntime` / `BloomPass` / `SurfacePresentPass`（M1）**
   - **`PhysicalEnvironmentRuntime` / `PhysicalSkyIblResources`（M1 U4）**
   - **`ViewGeometryExecution` / `HierarchicalZBuffer`（M3）**
   - **`SssrRuntime` / `XeGTAO` / `WeatherEndpoints`（M5）**
   - **`VSM 接收深度延迟`（M4）**：**停止继续往 PCSS/透明扩展该复杂机制**，投资回报率极低。
7. **有没有跨模块重复工作、资源冗余、无谓的 GPU Dispatch、CPU 扫描或资源生命周期问题？**
   - 有：① `OpaqueDirectional` vs `NativeSurface` 双解几何；② `GiScreenGuide` vs `NativeSurface` 双解几何+双跑材质；③ `GI_SCREEN_DEPTH` vs `HierarchicalZBuffer` 双建深度金字塔；④ `GpuMaterialStore` 旧 ABI 死而不僵；⑤ `ScenePublication` 冷发布等待上一批 `await retirement` 造成 GPU 上传与下一批提交的隐形串行等待；⑥ `Surfel V2` 开启时的整场阻塞 Preload 与 `RendererCore` 生成器 `yield`。
8. **合并进入 master 后，是否产生新的接口、ABI、依赖或行为冲突？**
   - 没有破坏主生产链稳定性，但造成**物理孤岛共存**：`WorldRenderState` 中 `surfelGi`（生产）与 `prepareGiV3`（隔离）并存；`GpuNativeMaterialScene` 需要同时维护主光照材质与 GI 专用的 `giMaterials` / `surfaceGiMaterials`（`GpuNativeMaterialScene.ts:94`），增加了状态刷新复杂度（`canPrepareFrame` 判断逻辑臃肿）。
9. **哪些未完成的内容属于真正的架构缺陷，哪些只是测试或工程收尾？**
   - **真正架构缺陷**：① 巨型 Uber-Shader 导致 154 PSO 编 20–26 秒；② VSM 缺真正的"脏页多帧分摊上限 + 低开销图元分配"；③ VT `pump` 分批与 `AssetRelease` IO 并发卡死；④ 缺少轻量级 Shared Surface Geometry Resolve 层。
   - **仅测试/工程收尾**：`pine` / `zorah` / `large.glb` 缺失原 Cook 资产包带来的测试空缺、部分老旧未迁移单测（`geometry-budgeted-residency` 等引用退休模块）、以及未跑 RTX 2060 SUPER 正式机基准。
10. **如果从今天的整个架构重新决策，V6 后续最值得优化的部分究竟是什么？**
    - **立刻对 M1、M3、M5 宣布正式收敛封板；彻底放弃在无实际收益的"VT Copy 压榨"和"盲目 PSO 排队顺序微调"上耗费时间。**
    - V6 真正值得继续重投的只有两件事：**（1）拆分巨型 `NativeSurface` 编译边界（配合薄 Surface Resolve 层消除冷编 26 秒与双解几何）**；**（2）解决 VSM VG-Publish 百毫秒卡顿与 VT 跨源流送吞吐阻塞**。

---

## 6. GI V3 性能架构深度批判与根本问题拆解

**总判定：当前 GI V3 的不可接受成本，80% 来自错误的数据表示（Voxel + 94% Exact Attachments 叠床架屋）与冗余 GPU 工作组织（重跑材质 Guide + 重复深度金字塔 + 全量扫描/碎片 Dispatch），仅约 20% 来自高成本算法选择（全量 Screen-Space Probe + 光线数）本身。**

逐层拆解其根本结构性失败：

| 层级 | 当前源码实现 (`engine/src/render/gi/v3/*` & `shaders/gi_*`) | 致命架构问题与物理量化证据 |
| :--- | :--- | :--- |
| **1. 世界空间几何表示** | `gi_voxel_build.ts:192,254`：`Ordinary Plane`（单面片完全覆盖 Cell）+ `Exact`（`count>1` 或未覆盖满格即升级，保留完整局部片段数组与材质/几何属性）。 | **设计假设在真实网格上彻底崩溃** `[源码证实 + 已实测]`：Sponza 中 **>94% Cell 退化为 `exact`**。引擎等于为同一个场景维护了 **100% 体素拓扑（~200 MiB）+ 100% 原始三角片段重组表（`sourceReference * 48B = 192 MiB`）+ 100% `96B` 表面 Attachment（`96~384 MiB`）**。更致命的是，`Exact` 链表长度不可控，Ray Walk 遇到一个 `exact` Cell 就要动态迭代其中的多片三角形与 `MASK` 材质程序，导致严重的 **SIMT Warp 发散与寄存器爆炸**。 |
| **2. 世界空间存储与 Bank 分裂** | `GiV3Abi.ts:13-14`：`bankRecordCapacity = 1,048,576`，最多 4 Banks；`GiV3Capacity.ts` 默认 World 上限 `1152 MiB`，Sponza 规划 `1792 MiB`。 | **非对称分 Bank 导致 Dispatch 乘数级放大** `[源码证实]`：`resolve` 与 `world_hits` / `gather_hits` 必须跨 `attachmentBank` × `sourceSegment` 循环调起，不仅白白消耗 `1.1–1.8 GiB` 显存，更让后续每轮 Query 不得不遍历多段/多 Bank。 |
| **3. 世界辐照度求解器** | `GiRadianceSolver.ts` + `gi_radiance.ts:264-320`：按固定 chunk/budget 从 `priority` 扫描并推进全容量域；每 Surface 固定追踪 `4 shadow/light + 3 cosine` 光线，光照查询直接遍历 `LightDatabase` 全场景点/聚光/方向光列表。 | **无空间局部性裁剪且更新吞吐低** `[源码证实]`：① 即使 `eengine-gi-v3-execution` 第 18 节改了分桶，游标推进仍受 `domain.capacity` 制约且没有按屏幕可见度/视角距离加权淘汰；② 光线追踪对点/聚光源未接入屏幕或世界体素聚类（Clustered Light），任何阴影测试均直接穿透全场景；③ 保留双份全容量 `GiRadianceRecord`（`32B × 2`）在 Sponza 下仅 Radiance 缓存就达 `256 MiB`！ |
| **4. 屏幕导向层 (`GiScreenGuide`)** | `GiScreenGuide.ts:91-98, 374-395`：重跑 `NativeExecutionBins` 与各材质图，输出 `48B` Guide + `64B` Identity（Ping-Pong）。 | **纯粹的跨模块重复劳动** `[源码证实 + 理论推导]`：V6 `NativeSurface` 本帧**已经**解算了 `Visibility`、法线、世界坐标和 `NativeTemporalSeed`（含 64-bit 实体身份与运动向量）！`GiScreenGuide` 为了做一次前置引导，竟又把全套几何恢复与所有材质节点重算一遍，额外吃掉 **`442.97 MiB`** 显存（1080p）并消耗独立的多 Bin Compute Pass。 |
| **5. 屏幕深度金字塔** | `gi_screen.ts:863-895`：新建 `2048×2048 r32float` 深度金字塔，12 Pass 构建。 | **100% 功能重复** `[已实测]`：`HierarchicalZBuffer` 每帧已经生成全套保守最深/最浅 `rg16float` Mip 链（只需 `0.33 ms`）。`GiView` 自建 `21.33 MiB` + 12 个 Dispatch 纯属架构孤岛产物。 |
| **6. 屏幕 Probe 队列与补采样尾** | `gi_screen.ts:424-746`：`16×16` 稀疏 Probe（`36 rays`）→ 仅当 `4+12` 邻域空间权重大于阈值 `0.05` 时接收；失败像素压入 Receiver 旋转补采队列。 | **编码冗余与慢速收敛的矛盾** `[源码证实 + 理论推导]`：虽然最近重构将小视口 Dispatch 压到 65 次，但 1080p 下：① 仍须为潜在补采样编码 up to `1,140` 批；② 在几何细节丰富（草丛、镂空、细栏杆、墙角）处大量像素权重 `< 0.05`，掉入 **1,820 px/帧的轮转黑洞**，相机大幅旋转时出现长达 **10~19 秒（570–1140 帧）** 的部分区域 GI 滞后或暗斑，与 AAA 实时目标背道而驰。 |

> **关键结论**：如果在现有 `Brick + Exact Attachment + 重跑材质 GiScreenGuide` 骨架上继续打"减少 Batch 数"或"调小预算"的微调补丁，**永远不可能把 1080p GI 压入 2–3 ms / < 250 MiB 的桌面预算内**。必须动外科手术级的结构重建。

---

## 7. 推荐的 GI V3 目标性能架构与主要备选方案

在 WebGPU Native（无 Hardware Ray Tracing、无真正 Bindless、最大 8~16 Storage Buffers/Stage）约束下，我们真正需要的不是"在 Compute Shader 里用暴力双层体素模拟精确多边形求交"，而是借鉴 **Unreal Lumen (Surface Cache + Screen Probes) 与 EA/Frostbite/Radiance Cascades/DDGI 的工程精华**：**世界空间轻量化持久化缓存 + 屏幕空间自适应滤波引导 + V6 统一几何底座**。

### 7.1 三大架构候选方案对比

| 维度 | 方案 A（强烈推荐）：无体素 Hash-Surface-Patch / Surfel 持久化世界缓存 + 共享薄 Guide + Screen Probe Radiance Cache | 方案 B（中改）：保留稀疏 Brick-Plane 拓扑但彻底废除 `Exact Attachment` 与 `GiScreenGuide` | 方案 C（保守备选）：V6 化的 Surfel V2 Next |
| :--- | :--- | :--- | :--- |
| **世界空间表示** | **紧凑 GPU Spatial Hash Cell → 定容 World Surfel / Surface Patch（64B/Surfel，无需体素化和 Exact 链表）**；几何追踪仅在粗层级走 **共享 `WorldRayBvh` 或屏幕 HZB + 稀疏 SDF/Mip-Grid 加速**。 | 仅保留 Brick 占用位图 + 每 Cell 1 个拟合代表平面 + 1 个主材质均值（**彻底删除 `fragments`、`attachments` 与 `exact` 分支**）。 | 沿用现有 `Surfel V2` 圆盘，将 CPU 场景阻塞与老材质替换为 GI V3 已验证的异步增量准入和 Native 材质求值。 |
| **显存预算（1080p Sponza 级）** | **~160 – 260 MiB**（较当前 `2.6–3.8 GiB` **下降 > 85%～90%**）`[理论推导]` | **~240 – 380 MiB** `[理论推导]` | **~120 – 200 MiB** |
| **画面质量与漏光** | **极高**：Surfel/Patch 贴合真实表面法线与材质，无体素离散化阶梯和薄墙渗光；Screen Probes 保高频接触阴影与角隅 AO。 | **中等偏下**：强制单平面简化会在多薄片、窗棂、植被处出现较大几何走样与漏光。 | **良好但高频细节弱**：缺少 Screen-Space Probe 近距追踪，细微几何间接遮蔽不足、近景易模糊/闪。 |
| **对现有 GI V3 资产复用率** | 保留并复用 **`GiRadianceSolver` 直接/间接数学核、物理天光/云整合、`gi_screen` SH/Screen-Trace 与时域滤波器、以及 M2 Native GI 材质求值器**；废除 `GiVoxelStore`、`GiHybridQuery`、`GiScreenGuide`。 | 废除 Exact/Fragment 相关代码，重构量约 50%。 | 废除 GI V3 M1~M5 大部分工作，回退保守方案。 |
| **综合推荐度** | **首选（唯一同时满足 <3 ms GPU、~200 MiB 显存与 AAA 画面目标的方案）** | 次选（体素简化带来的画质退化与 AAA 目标冲突） | 仅作应急兜底，不代表下一代目标 |

### 7.2 推荐目标架构详细设计（方案 A：World Radiance Surface Cache + Unified Thin-Guide Screen Probes）

#### 核心架构四大支柱

1. **废除"全场景预先体素化 + 94% Exact Attachment"，改用"屏幕需求驱动的动态 World Surfel / Surface Cache（空间哈希池）" `[理论推导]`**
   - **怎么生成**：不再把整个场景切成 8³ Brick 还要为每个三角面建几十字节链表。每帧由 Screen Probes 的未命中/低置信发射射线，或屏幕表面稀疏采样（每 `16×16` Tile 若世界缓存中在半径 `R(depth)` 内无共面 Surfels，则异步发射 Spawn 分配请求）按需在 **GPU 3D 多尺度 Clipmap Spatial Hash Table** 中分配一个 **64B 持久化 Surfel/Patch 记录**（位置+半径、八面体几何/着色法线、Packed RGB111110F Diffuse Albedo + Emissive、当前稳定 Radiance 均值 + 方差/年龄）。
   - **怎么查光线（彻底消除 `GiHybridQuery` 100+ Pass 多轮接力）**：
     - **近距（Screen-Space First）**：70%+ 的漫反射光线在 `1.5m–3m` 内即可命中屏幕几何！**直接复用 V6 现有的 `HierarchicalZBuffer`（扩展为标准 Depth-Pyramid Trace）** 一步完成屏幕空间步进，**0 次新深度金字塔构建，0 次世界几何访问**。
     - **中远距（World Fallback）**：屏幕追踪逃逸或遮挡（Behind Surface）的少数光线，直接走 **已有的单一共享 `WorldRayScene` TLAS/BLAS（或紧凑 GPU BVH）** 一次性算出 Hit `(Position, GeometricNormal, Instance, Primitive)`，然后直接向 **World Surfel Spatial Hash** 查询命中点附近的已收敛 Radiance（或从 Screen History 重投影取样，未命中再回落 Surfel 现算）。**彻底消灭 Brick DDA Walk + Multi-Bank Exact Interval Reduction 的数百次间接 Dispatch！**
   - **WebGPU 合规性**：所有 Surfel 数据装入 2~3 张紧凑定长 Buffer（远低于 `128 MiB` 单绑定限制，零 Bank 切分逻辑），100% 适配 `maxStorageBuffersPerShaderStage >= 8`。

2. **废除 `GiScreenGuide` 全材质重跑，改用 V6 统一前置的 `ThinSurfaceResolve`（16–20 B/px）**
   - 详见第 8 章：将当前分散在 `OpaqueDirectionalLightPass`、`NativeSurface` 和 `GiScreenGuide` 中的"Visibility 解码"收口。由前置轻量 Compute Pass 一次性产出所有后段消费者急需的基础表面数据（或由 `NativeSurface` 在非 GI 消费或双端拆分下共享），GI 直接读取紧凑 **8B/16B `ScreenGuide`（1080p 仅 16–32 MiB，而非当前的 443 MiB！）**，零次执行材质节点图。

3. **重构 Screen Probe 调度：固定网格降采样 + Checkerboard / 瓦片自愈，消灭 570 帧补采样尾**
   - 取消复杂的动态 Receiver 旋转补采排队与 1,140-batch 编码：
     - 将主 Probe 网格设定为 **`8×8` 或 `12×12` 像素一个 Probe（如 `8×8` 分散在 2×2 时间棋盘上，每帧仅追踪 `1/4` 屏幕探针，即 `1080p` 下每帧仅 `8,160` 个 Probe × `16` 或 `25` 射线 = `130k–204k` 光线，搭配 Spatial Reuse）**，或保持 `16×16` 主网并在 Reconstruct 权重 `< 0.05` 的孤立像素处**直接降级采样平滑后的 World Surfel Cache / 3D Hash Probe 插值**（而不是把像素挂进异步补采样队列里黑屏等 10 秒！）。
     - **架构优势**：首帧及相机大幅甩动帧 **100% 像素当帧立刻有合法稳定的物理漫反射值**（几何边缘退化为世界缓存高精度 Fallback，下一帧即时空间+时域细化），完全消除 `570–1140` 帧收敛黑尾，且屏幕端 Pass 数可固定收敛至 **6～8 个常量 Compute Pass**（彻底取消百轮 Indirect Loop）。

4. **World Surfel 增量光照：接入 Clustered Local Lights + VSM Direct Sampling**
   - 复用 `VsmSampling`（只对太阳做 1-tap Fast VSM Atlas Lookup，不再从 World Surfel 去 Trace 太阳长射线！）+ `LocalLightWork` 的屏幕/空间裁剪灯表，使 Surfel 直接光更新代价下降一个数量级。

### 7.3 方案 A Cost Card（1920×1080, Scale 1.0, Sponza/Bistro 级别场景 `[理论推导]`）

> 注：以下均为基于结构体步幅、像素量、Pass 数与已知硬件吞吐的**理论边界估算**，实施后需在 RTX 2060 SUPER 上实测核验（标为 `[尚待验证]`）。

| 成本项 | 当前 GI V3（源码现状） | 方案 A（推荐目标架构） | 降幅/变化机制 |
| :--- | :--- | :--- | :--- |
| **常驻/视图显存总额** | World `1152–1792 MiB` + View `965–1024 MiB`（总规划 **`2.6–3.8 GiB`**） | World Hash+Surfel Pool（`256k–512k × 64B` + Hash）**`~64–96 MiB`** + View（Reuse HZB/Thin-Guide + 1/2 Res Irradiance Ping-Pong + Probe Atlas）**`~48–72 MiB`** → 合计 **`~112–168 MiB`** | **下降 > 90%**（彻底删去 Fragment/Attachment 链表、`443 MiB` Guide、重复 `21.3 MiB` Depth） |
| **每帧 GPU Pass / Dispatch 数** | 19×21 小图经重构仍 `28` Pass / `65` Indirect；1080p 预估仍含大量多 Bank/队列循环与潜在 `1140` 批 | **固定 ~10–14 Pass**（Spawn/Evict 2 + World Update 2 + Screen Trace/BVH Fallback 2 + SH/Spatial 2 + Reconstruct/Denoise 2），**零多轮 Indirect Walk Loop** | Dispatch 稳定常量级，CPU encode `< 0.4 ms` |
| **单帧带宽读/写（Screen 侧）** | Guide 读写 `112 B/px` × 多轮过滤 + 21 MiB R32 Depth + SH 全缓冲 | Thin-Guide 读 `16 B/px` + HZB 复用 + 半/全率空间时域合成 **`rgba16float`** (`8 B/px`) | Screen 侧显存带宽下降 **> 75%** |
| **预期 GPU 耗时（RTX 2060S, 1080p）** | 19×21 已达 `1.37–2.92 ms`；1080p 尚未跑通预估 `> 10 ms` | Target **`2.2 – 3.5 ms`**（其中 Screen Trace + FallbackBVH `~1.4 ms`，World Surfel Update `~0.6 ms`，Probe Filter & Denoise `~0.8 ms`）`[尚待验证]` | 与 V6 `13–15 ms` 主帧叠加后仍稳守 `~16.6 ms`（60 FPS）红线内 |
| **WebGPU 限制风险** | 单 Buffer 破 128 MiB 迫使强分 4 Bank；Workgroup 共享内存吃紧 | 单 Buffer 最大 `≤ 32–48 MiB`；阶段 Binding `≤ 8` Storage Buffers | 原生契合 WebGPU Core 2026 基准硬件上限 |

---

## 8. V6 与 GI 统一后的未来目标渲染架构

要让 V6 与新 GI 真正协同达到 AAA + 60 FPS，**不能再让 GI 作为"外挂旁路"去重算材质或自建金字塔，也不能让 `NativeSurface` 继续当一个 100 KiB 级孤岛 Uber-Shader 承担全部责任**。

### 8.1 核心枢纽建议：引入极薄共享层 `CompactSurfaceFront`（消除三处重复并解开冷编译锁）

当前 V6 面临三大痛点均源于 **"Visibility 之后直接跳进巨型定制化 Compute Shading"**：
1. `OpaqueDirectionalLightPass` 和 `NativeSurface` 重解一次 Visibility。
2. `GiScreenGuide` 为取几何位置、法线和身份重解并重跑全部材质程序。
3. 154 个包含太阳/局部光/IBL/SSSR/VT/Seed 全套逻辑的 ~100 KiB 材质 Shader 导致冷编译卡死 `26.33 s`。

**统一架构调整方案**：将目前的 `OpaqueDirectional → NativeSurface` 重构为职责极度清晰的流线型管道：

```mermaid
flowchart LR
  VIS["1. ViewGeometryExecution (VG 剔除+光栅 -> Visibility u32)"] --> HZB["2. HierarchicalZBuffer (唯一 rg16float 金字塔)"]
  HZB -->|"共消费"| FRONT["3. Thin Geometry/Material Frontend (按 Bin 运行极简材质前端，仅编几十行着色图！)"]
  FRONT -->|"产出紧凑 Shared Surface Data"| PROD["共享产物: BaseColor+Metallic(rgba8/rgba16f) + PackNormal+Roughness(rg32u/rgba16f) + TemporalSeed(rg32u)"]
  PROD --> VSM_DIR["4a. VSM + Directional + LocalLights Resolve (纯标准计算Pass, 仅1份PSO!)"]
  PROD --> AO_PASS["4b. XeGTAO (复用唯一 Normal + Depth)"]
  PROD --> GI_PASS["4c. 统一 GI (Screen Probe + World Surfel Hash, 零重算材质!)"]
  VSM_DIR --> COMBINE["5. Unified Lighting & Shading Combine Pass (纯统一 BRDF/IBL/Coat/AO/GI/SSSR Write! 仅1~2份PSO!)"]
  AO_PASS --> COMBINE
  GI_PASS --> COMBINE
  COMBINE --> SSSR["6. SSSR (直接读 Shared Normal/Roughness) & OIT"]
  SSSR --> TAA["7. NativeTaaRuntime -> Bloom -> SurfacePresentPass"]
```

> **等等——这难道不会变成传统的 Deferred G-Buffer 从而违背 `AGENTS.md` 中的 "默认 fused opaque，只有明确跨 pass 消费与成本依据才分配有限 deferred 产品" 吗？**
> 让我们用严格的工程账本直接正面回答这个关键设计审查点：
> - **跨 Pass 消费的铁证已存在**：目前生产 V6 已经分配了 `OpaqueDirectional` (`8 B/px`) + `NativeTemporalSeed` (`8 B/px`) + `SSSR Receivers` (`32+ B/px` 仅写粗糙过滤后像素) + 隔离 GI 的 `GiScreenGuide` (`112 B/px`)。**这些加起来早已超过一套紧凑 Thin-G-Surface（如 `BaseColor/Metallic 4B` + `Normal/Roughness/Coat/Flags 8B` + 原有 `TemporalSeed 8B` = 合计仅 `12B/px` 新增、`~23.7 MiB @ 1080p`）！**
> - **两全其美的折中（按需极简表面产品 + Fused Shader 瘦身）**：
>   - 即使我们**仍保留 Fused Opaque `NativeSurface` 架构而不存 BaseColor**，只要在 `Visibility` 之后加一个 **仅做一次三角面恢复 + 几何法线 + 切线空间变换 + 可选轻量法线贴图（或仅几何法线供 Directional/AO/GI 共用）** 的极薄 Pass（或让 `NativeSurface` **只评估材质图输出局部表面封包，把占 ~80% WGSL 代码量的 Atmosphere + Clouds + VSM + LocalLight 循环 + IBL + BRDF + SSSR 全部剥离到单一通用 `UnifiedDeferredLighting` Pass**）：
>   - **惊人收益 1（直接砍断冷启动 26 秒编译墙）**：当所有 `Material Graph` Shader 只需要输出材质参数（~50 行纯纹理采样与数学），而不再每个材质实例复制粘贴 `Atmosphere / Clouds / VSM / IBL / PBR BRDF / SSSR` 几千行代码时，**单个 Material Shader 体积从 ~100 KiB 暴跌至 ~5–10 KiB，FXC/Tint 冷编译时间预计呈现数量级下降（20–45s → 数秒级）** `[理论推导，需实测证实]`！
>   - **惊人收益 2（同时解决 V6、SSSR、XeGTAO 与 GI 协同）**：GI、XeGTAO、OpaqueDirectional、SSSR 全部直接消费这组唯一合法的 `Normal + Roughness + TemporalSeed + Depth/HZB`，**`GiScreenGuide` 彻底归零（省 `443 MiB`）**，**`OpaqueDirectional` 省去重复几何解算**，**`NativeSurface` 与 `OpaqueDirectional` 合并回同一光照阶段，Scope 193 + 299 的双重 Visibility 访存彻底消失！**
>   - **代价核账**：1080p 下额外增加 `MaterialPayload`（例如 `16 B/px` = `31.64 MiB`，可利用 FrameGraph 瞬态生命周期在 Combine Pass 后立即回收复用，甚至在部分材质下用 `rgba16float` + `rg32uint` 精确压缩至 `16 B/px`），**完全换取 `443 MiB` GI Guide 归零 + `16 MiB` `OpaqueDirectional` 归零 + 154 个 Shader 编译加速 5~10x + GI 零材质重跑**！这正是 `AGENTS.md` 所说的"明确跨 pass 消费与成本依据才分配有限 deferred 产品"的最佳典范。

### 8.2 共享组件调整与唯一生产路径约束

1. **共享组件调整清单**：
   - `HierarchicalZBuffer`：统一作为唯一场景深度金字塔，向 VG、SSSR、XeGTAO 与新 GI Screen-Trace 提供只读视图。
   - `WorldRayScene`（TLAS/BLAS）：保留且精简为通用世界光追查询底层——生产初期同时服务尚未下线的 `Surfel V2`，平滑过渡给重构后的 `GI V3 Fallback Ray Query`，最终 `Surfel V2` 删除后直接由新 `GI V3` 独占，**杜绝两套 BVH/Voxel 空间结构并存**。
   - `RendererCore` & `GpuRenderWorld`：**立即设定时间表彻底移除 `GpuMaterialStore` / `GpuClosureMaterialAbi`**，不再让旧 ABI 污染资产与场景发布。
   - **严防双 GI 生产链**：绝不保留 `surfel ↔ giV3` 的运行时公共开关。重设计的新 GI 在隔离分支通过等价规模（Sponza + Bistro 1080p）全功能与性能门槛后，在一个原子提交（M6 Cutover）中切换 `RendererCore` 与 `FrameProgramLowering` 的 `gi` 消费，**同一提交内删除 `engine/src/render/gi/surfel/**` 与 `RendererCore` 中的 `yield scenePreparation` 阻塞逻辑**。

---

## 9. 分阶段实施顺序、依赖关系与验收标准

按照"**先止损清理 → 再破 V6 两项真卡口 → 再立 V6+GI 共享底座 → 再按新骨架重写并切换 GI → 最终整机签收**"的最短收敛路线排序：

| 阶段 | 核心目标与关键改动范围 | 前置依赖 | 严格 Hard Exit Gates (验收通过标准) |
| :--- | :--- | :--- | :--- |
| **Phase 0：止损封板与死码清场**（约 2–3 天） | 1. 正式关闭 V6 M1、M3、M5 与 M4 接收深度分支，冻结无效探索。<br>2. 删除 `GpuMaterialStore`、`GpuClosureMaterialAbi`、`GpuShadingMaterialAbi`、`GpuComputeMaterialAbi`、`GpuShadingProgramAbi`、`gbuffer_encode.ts` 及其在 `GraphicsContext` / `GpuRenderWorld` / `render_debug_view` 中的死线。<br>3. 归档并停止向当前膨胀型 `GiVoxelStore / GiScreenGuide` 代码继续追加补丁。 | 无 | `npm run build` / `build:test` / 全 `typecheck` 零错；全工程无 `GpuMaterialStore` 引用；生产渲染行为与 `6c526446` 逐帧等价。 |
| **Phase 1：V6 遗留核心痛点攻坚（VSM 长尾 + VT 流送 + 资产去串行）**（约 1–2 周） | 1. **VSM 真分帧限流**：在 `VsmAllocatePagesPass` / `VsmAtlasRasterPass` 按本帧实际已估算的候选三角偶对/页预算（如单帧上限 ≤ 32–48 个复杂脏页或按 triangle incidence 截断），将 VG 大批量发布引起的多余脏页安全留待后续帧递增光栅（优先保证紧邻视野高优先页与最老页不饿死）；合并重复重建 `VsmGeometryRaster` 逻辑。<br>2. **VT `pump()` 解耦**：拆分 `AssetRelease` 高并发队列与按需批处理，允许不同小纹理共享 Range/Transfer Batch（打破 8 个微型按源分批锁），把非关键哈希校验从阻塞渲染关键链异步/打包校验（目录级/chunk 校验替代每页 SHA-256）。<br>3. **ScenePublication 流水线化**：取消无谓跨代强制阻塞等待与串行材质/图片循环卡口。 | Phase 0 | 1. Bistro 768 帧运动往返 GPU Union **P95 `< 25 ms`**，**消除 `> 50 ms` / `> 100 ms` VG 发布卡顿尖峰**（最慢帧 `< 35 ms`）。<br>2. Bistro VT 冷启动至目标 mip 收敛时间 **从 36s 降至 `< 10s`**（目标 `< 6s`），`ready=0 且 8 batch 阻塞帧` 比例降至 `< 10%`。<br>3. 零阴影漏画/闪页（VSM oracle 全绿）。 |
| **Phase 2：V6 + GI 共享底座重构（Material Frontend/Lighting 解耦 & 冷编加速）**（约 1.5–2 周） | 1. 拆离 `NativeSurface` 中的材质评估与公共着色：`Material Bins` 仅运行轻量材质图生成紧凑 `SurfacePayload`（含 `Normal + Roughness + Albedo/Metal + Flags + Seed`），而 `Directional + VSM + LocalLights + Clouds + IBL + BRDF + SSSR` 收拢至仅 **1～2 个固定通用 Compute PSO**。<br>2. 彻底消除 `OpaqueDirectionalLightPass` 与 `NativeSurface` 的双重 Visibility 解算。<br>3. 增加 `PipelineCompilationQueue` 对独立轻量 Material PSO 的并行编译与缓存命中分析。 | Phase 1 | 1. Bistro 冷启动 154 PSO 编译时间与 **首完整材质壁钟时间（当前 39–45s）缩短 `> 60%`（目标 `< 12–15s`）**。<br>2. Bistro 稳态 `Surface+Directional` 总 GPU 时间（当前 `7.41 + 2.10 = 9.51 ms`）**持平或优于原值（目标 `≤ 8.5 ms`）**。<br>3. 对外暴露的共享 `SurfacePayload + HZB + Seed` 通过所有 V6 Oracle（`missing=0, extra=0`）。 |
| **Phase 3：GI V3 性能架构重建（隔离验证达标）**（约 2–3 周） | 1. 废除 `GiVoxelStore`、`GiHybridQuery` 的 94% Exact 链表与 `GiScreenGuide` 独立 Pass。<br>2. 落地 **方案 A**：消费 Phase 2 的共享 `SurfacePayload + HZB`，实现基于 `WorldRayScene`（或轻量 Compact Spatial Hash Surfel Cache）的世界持久化表面辐射度 + `Screen HZB Trace` + 自适应 Screen Probe（带 World Fallback，**零异步补采样黑尾**）。<br>3. 保留 GI V3 已验证的高价值数学与材质核（Direct/Cosine Solver、SH 投影、时域夹紧、Rec709→Rec2020 消费契约）。 | Phase 2 | 1. 1080p Sponza 与 Bistro 隔离基准：**总 GI 显存 `≤ 200 MiB`**，**1080p GPU P50 `≤ 3.5 ms` / P95 `≤ 4.5 ms`**。<br>2. 相机 180° 甩转首帧 **无不可接受黑斑/补采延迟（`< 5` 帧完成时域收敛）**。<br>3. 多 View、Abort/Retry、Device Loss、ResourceAccounting 归零 100% 通过。 |
| **Phase 4：GI M6 原子生产切换与 Surfel V2 退休**（约 3–5 天） | 1. 将 Phase 3 新 GI 接管生产 `FrameProgramLowering` / `NativeSurface`。<br>2. **同提交彻底删除 `SurfelGiRenderer` 及强制场景 Preload / `RendererCore` 中断 `yield`**。<br>3. 检查粗层首帧（不再被 Surfel 阻塞）立即可用性与流式渐进切换。 | Phase 3 | 无双 GI 开关残留；Bistro 首 GPU 启动不再被 Surfel 全场景准备卡住；全渲染器 Oracles 全通过。 |
| **Phase 5：全工程整机集成资格验收**（约 1 周） | 在目标桌面设备（**RTX 2060 SUPER 8GB** 及 **GTX 1650 Ti 4GB 分级档**）运行完整场景矩阵（Bistro + Weather + OIT、Dungeon、Sponza、流式大场景）1080p Scale 1.0 真实 ABBA 对比与长序列画质检查。 | Phase 4 | RTX 2060 SUPER 8GB 上全效果（含 VSM + 统一 GI + SSSR + XeGTAO + NativeTAA）**1080p 稳定 60 FPS（GPU Union P95 `< 16.6 ms`）**；零内存泄漏、零 WebGPU Validation Error。 |

---

## 10. 最终工程建议与技术负责人四问裁决

### Q1：V6 还需要做多少工作，才能合理宣布整体架构收敛？
- **裁决**：V6 核心渲染管线（M1/M2/M3/M5）**已经完成约 80%–85%，不需要再大拆重构渲染算法**；距离可合理宣布"架构收敛"仅差 **两项根问题修复 + 一项结构解耦**（对应第 9 章 Phase 1 与 Phase 2 的前端剥离）：
  1. **VSM VG 发布帧的多帧预算限流与光栅分摊**（消灭 `75–109 ms` 尖峰，压平 P95）；
  2. **VT `pump()` 跨源合并批次 + 去除 `AssetRelease` 串行 SHA-256 阻塞**（打通 `36s` 流送卡口）；
  3. **将 `NativeSurface` 的百 KB 巨型光照着色拆分为"轻量材质前端 + 统一标准光照后端"**（解决 `26.3s` 冷编译与重复解算 Visibility）。
- 除此之外的所有 V6 细枝末节（如深度延迟向 PCSS 扩展、追求脱离实景 IO 底座的虚拟 8–16x VT 倍率、无因果的 PSO 队列换序），**应立刻停止投入并正式封板**。

### Q2：GI V3 是否值得保留现有大部分实现，还是应该进行一次较大的性能架构重建？
- **裁决**：**必须进行一次果断的性能架构重建（推倒核心数据表示与屏幕调度，但资产化保留核心数学与 Native 材质求值模块），绝对不可按现状切入 M6。**
- **精确的保留 vs 推倒清单**：
  - **坚决推倒删除**：
    - `GiVoxelStore` / `gi_voxel_build.ts` 中引发 94% 退化与 1–1.8 GiB 膨胀的 **Voxel + Per-Fragment Exact Attachment 机制**；
    - `GiHybridQuery` 的 **多轮 Walk × Multi-Bank Exact 级联队列**；
    - `GiScreenGuide` 的 **全屏 NativeExecutionBins 重跑与 `443 MiB` 导引缓冲**；
    - `GI_SCREEN_DEPTH_WGSL` 的 **`21.33 MiB` 自建 R32 深度金字塔**；
    - `GiView` 中会导致 570–1140 帧滞后的 **低权像素旋转补采队列**。
  - **坚决保留并复用**：
    - `GiRadianceSolver` 经过验证的 **直接光/余弦抽样/Welford 方差/多光源环境积分数学与 `gi_radiance` 更新合同**；
    - **`world_ray_material` 系列已打通的 Native Material + VT + MASK/AlphaHash 离线求值能力**（GI V3 M2 最宝贵的工程资产！）；
    - `gi_screen.ts` 中的 **Screen-Space Trace 算法、3-order SH 投影、双边空间滤波与时域重投影框架**；
    - `NativeSurface` 中 `giDiffuse` / `giOutgoing` 的 **物理单位对齐与 Rec709→Rec2020 消费契约**。

### Q3：V6 收尾与 GI 重构之间准确的先后顺序和依赖关系是什么？
- **裁决**：**严禁平行各自闭门造车，必须严格执行 `Phase 0（止损清旧）→ Phase 1（VSM/VT 稳定性）→ Phase 2（V6 拆出轻量 SurfaceFrontend 共享底座）→ Phase 3（GI 基于新底座重建）→ Phase 4（GI M6 切入生产并删除 Surfel V2）` 的单向依赖链。**
- 原因极简单：**如果不在 Phase 2 先让 V6 吐出紧凑的 `Normal + Roughness + MaterialPayload` 并把 `NativeSurface` 百 KB 单体 Shader 拆薄，GI V3 就要么被迫像今天一样重跑一遍全材质（浪费 443 MiB + 重解 Visibility），要么在合入生产后继续让 Bistro 的 Shader 编到 30 秒以上！** 先在 Phase 2 统一表面数据层，同时解决了 V6 冷启动慢、V6 双解几何、以及 GI 缺输入三大根因，一举三得。

### Q4：如果今天只做 3 件最关键的事情，应该做哪 3 件？
1. **将 `NativeSurface` 拆解为"极薄 Native 材质前端产出紧凑 SurfacePayload" + "唯一共享标准光影后端"** `[收益最大且同时服务 V6 与 GI]`：一举打掉 **154 PSO 20–26s 冷编译墙**、消除 **`OpaqueDirectional` 与 `NativeSurface` 的双重几何解算**，并为后续新 GI、XeGTAO、SSSR 提供零重算材质的统一表面接口。
2. **用基于 `WorldRayScene + Spatial-Hash World Surfel Pool + HZB Screen-Trace` 的无体素/无重跑新骨架重写 GI 隔离链，废除 94% 退化的 Exact Attachment 与 `GiScreenGuide` 重跑** `[拯救 GI 生命线]`：直接将 GI 显存从 **`2.6–3.8 GiB` 砍至 `~150 MiB` 量级**，消除原多轮 Query/1,140 批补采调度与 570 帧收敛尾，使 1080p 60 FPS 带全套 GI 在 8 GB 桌面显卡上具备物理可行性。
3. **完成 VSM 脏页真实预算限流与 VT 跨源批量调度解耦** `[消除 V6 最后两处卡顿体验恶化]`：把 VG 流送期的 **`75–109 ms` 卡顿长尾**与 **`36s` 纹理迟滞**彻底压平，令 V6 生产主线拥有稳定、可控的端到端流式帧时间分布，再以干净基线迎接 Phase 4 的 GI 生产合流。
