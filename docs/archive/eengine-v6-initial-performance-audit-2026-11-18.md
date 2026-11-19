---
state: history
---

# EEngine 全引擎极致性能优化专项 — 全局架构审计与分模块重构战略

> 历史审计快照：基线、编号、候选和性能推演均保留当时口径；不可作为当前源码、可复现成绩或已交付方案。原本指向主线的绝对链接已改为本分支可导航的位置或历史路径。当前编号、接手与执行入口见 [文档导航](../README.md#v6-接手入口)。

**审计基准源码身份**：`master` @ `afde158a666f3a88a00dbbfdb415df8fd37e76df`（`2026-11-18 01:00:19 +0800`）
**第一优先级优化目标**：`1920×1080`、`DPR 1`、`Render Scale 1.0` 原生整帧 GPU/CPU 成本、帧时间稳定性（P50/P95/P99）、显存/内存效率、冷启动就绪速度与超大规模场景承载力。

---

## 0. 工作区、Git Worktree 隔离现状与外部并行边界核查

在展开架构结论前，必须首先报告当前工作树的真实物理状态与并行开发冲突风险：

> [!WARNING]
> **当前活动目录不是独立的性能重构 Git Worktree，而是主工作树本身。**
> 当前工作目录 `d:/code/EEngine - 副本` 的 `.git` 为主仓库目录，检出分支为 `master`（与 `origin/master` 同处于 `afde158a6`）。仓库虽存在 5 个历史 worktree（位于 `.local/worktrees/` 与外部兄弟目录），但本会话挂载在主工作树上，且存在 5 个未提交的用户侧示例修改（`examples/modules/hello-cube/{main,panel,scene}.ts` 与 `examples/shared/{debug-panel,panel-runtime}.ts`）。本阶段（第一阶段只读审计）**未修改仓库内任何文件**。

同时，对并行开发中的 **GI V3** 进行了精确边界摸底：
1. **GI V3 提交现状**：另一个 Agent 已将 GI V3 的 M0～M5 直接提交至 `master`（`8d016a4d..afde158a`），当前生产路径仍默认走 `SurfelGiRenderer`（GI V2），待 M6 原子切换生产所有权。
2. **已触碰的共享接缝**：M5 已在 [NativeSurface.ts](../../engine/src/render/surface/NativeSurface.ts)、[NativeExecutionBins.ts](../../engine/src/render/surface/NativeExecutionBins.ts)、[native_material.ts](../../engine/src/shaders/native_material.ts) 与 [native_surface.ts](../../engine/src/shaders/native_surface.ts) 中接入了 `giGuide`、`giDiffuse` 与 `giOutgoing` 接口。
3. **进入代码实施前的强制隔离动作**：在启动首个重构模块前，必须基于当前基线创建独立分支与独立目录 Worktree（例如 `git worktree add "../EEngine-perf" -b perf/v6-architecture`），严禁触碰 `engine/src/render/gi/**`，并优先选择与 GI V3 M6 零冲突的模块先行推进。

---

## 1. 当前引擎全链路生产架构与真实数据流梳理

以当前工作树生产源码为唯一依据（摒弃已退役的 R3/R4 Surface C、General VM、六信号缓存等历史概念），EEngine 从离线资产进入至屏幕呈现的完整执行链路如下：

```mermaid
flowchart TD
  subgraph AssetCPU["1. 离线资产、Worker 解码与世界发布 (CPU / Worker / WASM)"]
    Cook["离线资产包 OegPackV6 + OEIM v6 (RDO-BCn + Zstd)"] --> Prep["CookedAssetPreparation (Worker 池 + Zstd/KTX WASM + IO/Byte Credit)"]
    Prep --> ModRes["GpuModelResidency + GeometryProductBytePool (4x Storage Banks)"]
    Prep --> TexRes["VirtualTextureResidency (2304px BC Atlas + Feedback) / TextureResidency"]
    Scene["Scene Nodes + RenderSource (Columnar)"] --> Pub["ScenePublication (当前主线程展开 Placement/Row 对象再回填 Columnar)"]
    Pub --> GpuScene["GpuScene (持久 176B GpuInstanceRecord + Dirty Patch 上传)"]
    Pub --> MatPub["GpuNativeMaterialPublication (S1 直线标量 WGSL IR + ExecutionBins)"]
  end

  subgraph VGVis["2. 视图几何、剔除与 Visibility 光栅 (GPU Pre-Surface)"]
    GpuScene --> VGEBegin["ViewGeometryExecution.begin (全量 N 实例 176B -> 336B FrameInstance 重投影)"]
    ModRes --> Pass0["DAG First Traversal (按 CPU Batch 分批遍历 + Cluster 视锥/SSE 选择)"]
    Pass0 --> Pkt0["Packet Windows (CPU 最坏窗口循环: clear/prepare/emit_indexed/finalize)"]
    Pkt0 --> Rast0["Visibility Pass 0 (硬件 Indexed Raster -> rg32uint Visibility + depth32float)"]
    Rast0 --> HZB["HierarchicalZBuffer (全屏 Reverse-Z Mip 链构建)"]
    HZB --> Recov["HZB Recovery Traversal + 第二轮最坏窗口 Packet + Visibility Pass 1"]
  end

  subgraph PreSurf["3. 屏幕空间前置与方向光阴影 (GPU Pre-Surface Lighting/AO)"]
    Recov --> Bins["NativeExecutionBins (8x8 Tile 分类: 单 Bin 广播 bit31 + 64-bit 掩码 + Indirect Args)"]
    Recov --> VSM["VSM (Demand 每2帧复用 -> Allocate -> 3段 Chunk Stream -> RenderBundle Atlas Raster)"]
    VSM --> DirSun["OpaqueDirectionalLightPass (重跑全屏 Winner 几何恢复 + VSM 9-tap Castano -> 31.6MiB RGBA32F)"]
    Recov --> GTAO["XeGTAO (独立 5-mip Depth -> 半分辨率 Main -> Temporal[读336B实例!] -> 3x3 Filter -> 全屏 Resolve)"]
  end

  subgraph SurfFX["4. NativeSurface、反射、天气与半透明 (GPU Shading & Volumetrics)"]
    Bins --> Surf["NativeSurface (按 ExecutionBin Indirect Dispatch: 流式 CXY 恢复 + 原生材质 + Local/IBL + 写 HDR/Seed/Identity/47.5MiB SSSR Receivers)"]
    DirSun --> Surf
    GTAO --> Surf
    SkyIBL["PhysicalSkyIblResources (Clear Sky 当前按相机 float32 逐 bit 失效全量重算!)"] --> Surf
    Surf --> SSSR["SssrRuntime (独立 10-mip Depth + BlueNoise + WorkPrepare + Indirect Intersect + 全量 Temporal/Spatial/1080p Finish)"]
    Recov --> CloudFog["FogView (Froxel + Camera Prefix) + CloudView (1/16 4相位队列 + 32节点前缀) + WeatherEndpoints (66.4MiB FP32)"]
    CloudFog --> OIT["NativeTransparency (独立 336B 实例表 + Insert/Shade/Temporal 三遍重复解包光栅 + >110MiB OIT 附件)"]
    SSSR --> EnvRes["EnvironmentResolvePass (全屏天空/大气透视/云雾端点/OIT 合成 -> 新 HDR 纹理)"]
    OIT --> EnvRes
  end

  subgraph PostTemporal["5. 测光、时域重建与上屏 (GPU Post & Temporal)"]
    EnvRes --> Rad["GpuRadiometry (直方图自动曝光 -> GPU 物理预曝光标量 P_t)"]
    Surf --> SeedClass["NativeTemporalSeed.classify (读 102.8MiB Seed/Response/Identity -> 分类掩码)"]
    SeedClass --> FSR3["Fsr3UpscalerRuntime (1:1 Native 仍跑满 9 Pass: Ratio/Prepare/LumaPyr/ShadingPyr/ShadingChange/Reactivity/Instability/Accumulate/RCAS)"]
    EnvRes --> FSR3
    Rad --> FSR3
    FSR3 --> Bloom["BloomPass (Extract + 4 Down + 4 Up + 1080p 全屏 Composite)"]
    Bloom --> Present["SurfacePresentPass (色调映射与输出呈现)"]
  end
```

### 核心子系统物理所有权与资源特征（源码级核实）

| 子系统 | 核心源码入口 | 当前工作模型与关键物理开销特征 |
| :--- | :--- | :--- |
| **资产加载与世界发布** | [CookedAssetPreparation.ts](../../engine/src/assets/codec/CookedAssetPreparation.ts)、[ScenePublication.ts](../../engine/src/gpu/ScenePublication.ts) | Worker 池负责 Zstd 几何页与 OEIM v6 纹理解码（400 MiB 临时配额）；但 `ScenePublication.sourcePlacements()` 在主线程把已列式化的 `RenderSource` 拆成数百万个 JS 对象/`Map`/`Float32Array(16)`，再重新打包回列式缓冲区。 |
| **GPU 场景与实例表** | [GpuScene.ts](../../engine/src/gpu/GpuScene.ts)、[GpuFrameInstanceAbi.ts](../../engine/src/gpu/GpuFrameInstanceAbi.ts) | `GpuScene` 维护持久 `176B` 实例记录；但每个 `ViewGeometryExecution` 每帧对全部 `N` 个实例重算并写出 `336B` `EEngineFrameInstanceRecord`（不透明、半透明、阴影各自独立拥有该表）。 |
| **Virtual Geometry 与 Visibility** | [ViewGeometryExecution.ts](../../engine/src/render/ViewGeometryExecution.ts)、[view_geometry_packet.ts](../../engine/src/shaders/view_geometry_packet.ts) | 2-Pass DAG + HZB 遮挡恢复；但按 CPU 静态最坏窗口 `ceil(batch.upperBound / capacity.refs)` 循环提交 Compute+Render Pass，且 `emit_indexed_packet` 每个 Cluster 固定启动整个 64 线程组、**三角形级背面/视锥/微三角形剔除数为 0**。 |
| **NativeSurface 与材质/VT** | [NativeSurface.ts](../../engine/src/render/surface/NativeSurface.ts)、[native_surface.ts](../../engine/src/shaders/native_surface.ts)、[native_material.ts](../../engine/src/shaders/native_material.ts) | 8×8 Tile `NativeExecutionBins` 分类后按唯一编译材质 Bin 间接派发；流式 CXY 恢复（`128B` Setup，仅对坐标祖先求 X/Y 差分）；支持单材质/单图元广播（`wg_tile_broadcast`）。但无条件拉取切线（`kind 6`），无条件清空并全屏写出 `47.5~63.3 MiB` SSSR Receiver。 |
| **VSM 与方向光** | [VsmGeometryRaster.ts](../../engine/src/render/vsm/VsmGeometryRaster.ts)、[opaque_directional_light.ts](../../engine/src/shaders/opaque_directional_light.ts)、[vsm_sampling.ts](../../engine/src/shaders/vsm_sampling.ts) | VSM Demand 每 2 帧相位复用，几何光栅压缩为 3 个 Chunk × `GPURenderBundle`。但 `OpaqueDirectionalLightPass` 为避免材质着色器膨胀，独立跑一遍全屏 Winner 几何恢复 + 9-tap Castano `textureGather`，写出 `31.64 MiB` `rgba32float` 全屏纹理。 |
| **XeGTAO** | [XeGtaoTemporal.ts](../../engine/src/render/ao/XeGtaoTemporal.ts)、[xegtao_main.ts](../../engine/src/shaders/xegtao_main.ts)、[xegtao_temporal.ts](../../engine/src/shaders/xegtao_temporal.ts) | Fast 档 `Main` 仅跑半分辨率 1×2 步（`0.33 ms`），却自建 5-mip 深度链、在 `Temporal` 中绕过 `NativeTemporalSeed` 重新随机读取 `336B` 实例表重算运动与法线、维护 `80 B/半像素`（`39.55 MiB`）历史，并额外执行 `fixedFilter` + 全屏 `fullResolve`（后处理链耗时为核本身的 **4.6 倍**）。 |
| **SSSR** | [SssrRuntime.ts](../../engine/src/render/reflections/SssrRuntime.ts)、[sssr_work_prepare.ts](../../engine/src/shaders/sssr_work_prepare.ts)、[sssr_composite.ts](../../engine/src/shaders/sssr_composite.ts) | 每帧固定开 **17～22 个独立 ComputePass**：自建 10-mip 深度链、每帧重算 `128×128` 蓝噪、跑 `workPrepare`（含 4×4 嵌套邻域核验）；即使 `counts[0] == 0`（0 条光线），仍固定跑满 `Temporal`、`Spatial` 与 1080p 全屏 `Finish`（读写 `80.6 MiB` 只为原样拷贝 HDR）。 |
| **Temporal Seed 与 FSR3** | [NativeTemporalSeed.ts](../../engine/src/render/temporal/NativeTemporalSeed.ts)、[Fsr3UpscalerRuntime.ts](../../engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts)、`engine/src/shaders/passes` | `NativeTemporalSeed` 驻留 `102.8 MiB`（含 `31.64 MiB` `rgba32float` `seed`）并跑全屏 `Classify`；随后在 **`Render Scale 1.0`（无超分）** 下仍完整执行 FSR3 SDK 全部 9 个超分 Pass（含双金字塔、16-tap `sin` Lanczos2 历史采样与 3×3 空间 Lanczos 超分核），占整帧 GPU **23%～26%**。 |
| **环境、天气与半透明** | [PhysicalSkyIblResources.ts](../../engine/src/render/environment/PhysicalSkyIblResources.ts)、[CloudView.ts](../../engine/src/render/environment/CloudView.ts)、[NativeTransparency.ts](../../engine/src/render/surface/NativeTransparency.ts) | Clear Sky IBL 将 `cameraPosition` 的原始 float32 bit 拼入缓存键，镜头微动即全量同步重算整套辐射/漫反射/8级 GGX 预过滤（`+2.6~2.9 ms`）；云步进每步采样 ≥7 次大气 LUT；`WeatherEndpoints` 分配 `66.36 MiB` FP32 全屏端点纹理；OIT 对同一透明几何重复执行 3 遍 Packet 解包与光栅。 |
| **FrameGraph 与底层分配** | [FrameGraph.ts](../../engine/src/framegraph/FrameGraph.ts)、[GPUCommandContext.ts](../../engine/src/framegraph/GPUCommandContext.ts)、[FrameProgramLowering.ts](../../engine/src/render/program/FrameProgramLowering.ts) | `allocateTransientBufferAndLoad` / `writeBuffer` 每次调用均分配“目标 Buffer + Staging Buffer”并编码 `copyBufferToBuffer`；多处 Pass 每帧无缓存直接调用 `device.createBindGroup`；`FrameProgramLowering` 对复用的瞬态 `directionalSettings` 直接调用 `queue.writeBuffer` 存在潜在别名覆写隐患。 |

---

## 2. 历史性能优化工作复盘与证据账本

系统梳理 `docs/design/`、`docs/implementation/`、`docs/performance/` 与 `git log`（特别是 2026-11-08 至 2026-11-18 状态跃迁）后，建立如下证据账本。**严格区分已进入当前源码的实测净收益、局部改善但整帧回退/终止项、以及未验证推算**：

| 专项 / 阶段 | 代表提交 / 记录 | 硬件与场景条件 | 实测结果（整帧 / 局部） | 当前状态 | 关键架构启示（防止重蹈覆辙） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **V4 Native Shading + ExecutionBins** | 早期 V4 主线 | RTX 2060S / GTX 1650Ti, Bistro | 彻底淘汰 General VM / Surface C 六信号全局缓存，确立每唯一材质编译直线 WGSL + 8×8 Tile 间接分箱 | **生产存活** | 编译期标量直线 IR + Tile 单材质广播是正确地基；不要退回解释器或全屏胖 G-Buffer。 |
| **Native Scale 1.0 — N1.1~N1.4 流式 CXY 与 Unlit/单赢家广播** | `eengine-native-scale1-...-execution-2026-11.md` | GTX 1650Ti, Bistro 1080p Scale 1.0 | 整帧 GPU Span `32.45 ms → 27.64 ms`（**-4.81 ms**），`NativeSurface` `15.48 → 9.31 ms`（**-6.17 ms**） | **生产存活** | 寄存器存活集压缩（按需流式拉取顶点属性而非一次性构造全角点大结构体）对 Occupancy 的提升远大于省几条 ALU。 |
| **Native Scale 1.0 — N2 SSSR 低率化 + Q1 粗糙度路由** | 同上（N2.1/N2.2/N2.4） | GTX 1650Ti, Dungeon & Bistro 1080p | Dungeon 整帧 `29.36 → 18.81 ms`（**-10.55 ms**），Bistro 整帧 `27.64 → 23.22 ms`（**-4.42 ms**，`roughnessFadeEnd=0.55`） | **生产存活** | 降低粗糙表面的无效光线追踪率收益极高；但 Bistro 在 **0 条活跃光线** 下仍残留 `1.57 ms` 固定税，暴露了后段固定全屏 Pass 未做空工作旁路。 |
| **Native Scale 1.0 — N2.3 SSSR 稀疏降噪队列 + 几何 Halo** | 同上（N2.3 否决记录） | GTX 1650Ti, 0%/25%/100% 覆盖 | 100% 覆盖 `1.63 → 1.94 ms`（回退），25% 覆盖 `0.47 → 0.55 ms`（回退），仅 0% 空场景微降 `0.07 ms` | **已否决淘汰** | **小核（Denoise）引入逐像素队列重排与 Halo 重建的调度/LDS 税高于规则网格扫描**；稀疏化应以 **Tile 级间接跳过 / 整链 0 光线旁路** 实现，而非逐像素队列。 |
| **Surface 混合图元共享内存几何缓存（4 种变体）** | Bistro 瓶颈分析 & Scale 1 Step 2 | RTX 2060S & GTX 1650Ti, Bistro | 16槽线性扫描 `35.75 → 39.65 ms`；原子哈希 `→ 50.25 ms`；8×8 双调排序+`126 MiB` Setup 产物 `25.71 → 27.55 ms`；Sun 8×8 广播 `2.10 → 2.29 ms` | **全部失败否决** | **铁律：绝不在胖着色器（NativeSurface/Sun）内做混合三角形 LDS 缓存、双调排序或大容量全屏 Setup 中间缓冲**——LDS 容量、Barrier 与 VGPR 暴涨导致的 Occupancy 崩塌远超省下的顶点变换。 |
| **常驻 48B 三角形基 + 80B 逆投影变换** | Scale 1 Step 2 | GTX 1650Ti, Bistro | 掠射角/镜像实例 CXY 有限差分数值精度越界，且无法删除世界角点加载 | **已否决淘汰** | 齐次裁剪空间 `winner_build_coefficients` 在近裁剪面与掠射角下的数值稳定性不可用低精度逆矩阵替代。 |
| **Visibility Route B 硬件直接重放静态拒绝** | Scale 1 Step 2 | 架构成本核查 | 破坏 Cluster 页面打包与双面/Alpha 路由，零净收益 | **静态否决** | 优化 VG 必须在现有 GPU Packet 管线上消除空窗口并增加三角形剔除，而非退回逐实例 CPU Draw。 |
| **Scale 1 Step 3（轻量 AO / 共享 Camera）与 Step 4（VSM 相位复用 + 3段合并）** | Scale 1 Step 3 & 4 | GTX 1650Ti, Bistro & VSM Lab | VSM 静态 Demand 减半，动态重绘从 35 段压缩至 3 个 Chunk × RenderBundle，静态 VSM 压至 `~0.4~0.5 ms` | **生产存活** | 合并提交段数（35→3）和 `GPURenderBundle` 对降低 WebGPU 编码与 Pass 切换税非常有效——**同一思想尚未应用到 `ViewGeometryExecution` 的 272 个窗口上！** |
| **B++（M0~M3：Unlit VRS 队列 + 28P 索引化 SSSR Receiver + 低率 Sun 深度证明 + 半率屏幕 GI）** | `ceb18015` vs `f6a0ba9d`，`ab8350a9` 恢复 | GTX 1650Ti, Bistro 配对审计（2026-11-16） | Bistro 整帧 **`22.27 → 23.65 ms`（净回退 +1.38 ms）**；Sun 低率证明使 Sun `2.10 → 3.08 ms`（**+0.98 ms**）；SSSR 28P 索引间接寻址增加 `+7.91 MiB` 与额外 Seed Pass | **已终止并完整回退** | **核心教训**：① 仅对 Unlit 生效的 VRS 在真实 PBR 场景收益为 0，却让全屏承担队列与重建税；② 低率阴影若需要复杂的 8×8 跨像素深度/平面证明，证明税比省下的采样还贵；③ 索引缓冲区二次寻址若未真正减少写出与下游全屏读取，必亏。 |
| **World/View Instance Phase 1 + 128B Hot Row 拆分** | `cb5cc5a0` 终止并恢复生产链（2026-11-17） | GTX 1650Ti, Bistro ABBA 对照 | Bistro 实例准备仅占 `0.013 ms`，引入逐像素 World/View 二次间接寻址后整帧回退 `~+0.26 ms`，128B Hot Row 差异（`-0.088 ms`）落入热漂移噪声（`0.14~0.32 ms`）且恶化 CPU P95 | **已终止并完整回退** | **极其关键的洞察**：在 `1.5K` 实例的 Bistro 上，逐实例成本为 0，逐像素多一次指针跳转必亏；而在 `2.07M` 实例的 Pine Forest 上，逐帧全量重算 `336B` 耗费 `4.46 ms` + `844 MiB`！因此 **实例优化绝不能给逐像素着色器加间接寻址，而应在实例生产侧做“GPU 持久增量更新 + 活跃视锥拷贝/去重”**。 |
| **Virtual Geometry 大场景流式重构（Zorah 16.27 亿三角）** | `eengine-virtual-geometry-reconstruction-execution-2026-11.md` | GTX 1650Ti 4GB, Zorah | 打通 1.627B 源三角形在 4GB 卡上的有界流式驻留与 DAG 裁剪闭包 | **生产存活** | 证明了 `GeometryProductBytePool` 四 Bank 流式架构的容量上限，但尚未解决百万级**实例**场景（Pine Forest）的窗口爆炸与零三角形剔除瓶颈。 |
| **Weather N4（相机联合前缀 + 端点队列）** | Scale 1 N4 | 1080p Weather | 新增 `66.36 MiB` FP32 全屏端点纹理 + `8.29 MiB` 队列，存在局部雾盒时自动失效，整链净提速尚未完成闭环证明 | **半程驻留 / 待重构** | 用 `66.36 MiB` FP32 全屏纹理修补全屏大气/云雾解析属于高显存带宽补丁，需从光学采样率与双边上采样根源重构。 |
| **GI V3（M0~M5：世界辐射缓存 + 屏幕探针）** | `8d016a4d..afde158a`（2026-11-18） | Sponza / Bistro（M6 切换前） | 规划单 1080p 视图显存高达 **`~964.8 MiB`**（Sponza 总计 `~2.63 GiB`），且新增前置 `GiScreenGuide` 重复跑一遍全屏几何与法线贴图求值 | **外部开发中（禁改）** | 本轮不触碰 GI 代码，但必须在路线图中记录其 **显存重压** 与 **重复全屏材质前端求值** 两大未来协同点。 |

---

## 3. 全引擎真实性能画像与多负载成本模型

### 3.1 指标口径严格区分

在所有后续分析与验收中，严格区分以下 5 个物理量，严禁混用单指标下结论：
1. **GPU Command Span（`gpuSpanMs`）**：同一帧首个 Pass 开始至末个 Pass 结束的硬件时间戳跨度（含队列内气泡/屏障开销，最接近单帧真实 GPU 占用周期）。
2. **Production Interval Union（`unionMs`）**：所有活跃 Pass 时间区间的并集（剥离编码间隙后的纯硬件繁忙时间）。
3. **CPU Render / Encode Time（`cpuRenderMs`）**：主线程 `render()` 准备、FrameGraph 构建、BindGroup 查找/创建、Command 编码至 `queue.submit` 的耗时。
4. **GPU Completion Latency**：`submit` 至 `onSubmittedWorkDone` 延迟（受在途帧队列深度影响，不等同于单帧成本）。
5. **Display Frame Rate / P95 / P99**：实际交换链呈现间隔，受 GPU Span、CPU 阻塞、GC 卡顿及相机运动触发的缓存重算（如 Sky IBL）共同决定。

### 3.2 四类代表性负载实测画像（1920×1080, DPR 1, Render Scale 1.0, GTX 1650 Ti 4GB）

#### 画像 A：复杂几何与原生材质着色密集型 — Bistro Tavern-Front
*数据来源：Phase 0 基线 `.local/validation/reconstruction/phase0/2026-11-16T07-04-53.200Z-bistro/summary.json`（1,591 实例，2.83M 源三角，屏幕不透明覆盖率 98.6%，VSM=stable-pcf，AO=Fast，SSSR=low-rate，FSR3=1:1 Native AA，GI=off，Weather=off，Bloom=off）及 RTX 2060S Slice A-G 解剖。*

- **整帧核心指标**：`GPU Span P50 = 23.069 ms`（P95 `24.773 ms`，约 `43.3 FPS`）｜`Production Union P50 = 22.086 ms`｜`CPU Render P50 = 2.225 ms`（P95 `3.455 ms`）｜**活跃 GPU 显存 = `904.03 MiB`**（峰值 `969.17 MiB`）。
- **逐子系统 GPU 耗时与显存拆解（win0 稳态，Span `22.938 ms`）**：

| 排序 | 子系统 / Pass 组 | GPU P50 (ms) | 占整帧比 | 归属显存 (MiB) | 真实物理瓶颈判定 |
| :--- | :--- | ---: | ---: | ---: | :--- |
| **1** | **NativeSurface + ExecutionBins** (`193` + `186`) | **7.602** (`7.209 + 0.393`) | **33.1%** | `~36` + 借用 VT `180.1` / Tex `64.0` | **已证实**：材质纹理采样 + 流式顶点/切线拉取 + PBR/IBL/Local BRDF + 无条件写 `31.6 MiB` Seed + `31.6 MiB` Identity + 清空/写出 `47.5 MiB` SSSR Receiver。 |
| **2** | **FSR3 1:1 Native AA + Seed Classify** (`196` + `172~181`) | **5.047** (`0.655 + 4.392`) | **22.0%** | **177.9** (`Seed 102.8 + FSR3 75.1`) + 瞬态 `>60` | **头号架构异常（已证实）**：在 `Scale 1.0` 无超分条件下，仅做 1:1 TAA 却运行 9 个重型超分 Pass（`Accumulate 1.376`、`PrepareInputs 0.852`、`Reactivity 0.721`、`ShadingPyr 0.721`、`Classify 0.655`、`Instability 0.328`、`RCAS 0.197`、`LumaPyr 0.131`）。 |
| **3** | **Virtual Geometry & Visibility** (`247~255` + `122`) | **2.687** | **11.7%** | **134.0** (`ViewGeometryExecution`) | **已证实**：`indexed raster 1.114` + `first traversal 0.852` + `HZB 0.262` + `packet args 0.262` + `HZB recovery 0.197`（缺少簇背向锥与三角形级剔除）。 |
| **4** | **OpaqueDirectionalLight + VSM** (`299` + VSM 静态) | **~2.52** (`2.097 + ~0.42`) | **11.0%** | `31.64` (`RGBA32F` 方向光产物) + VSM Atlas | **已证实**：`OpaqueDirectionalLight` 全屏重跑一遍三角形顶点拉取与重心恢复，且写出 `16 B/px` `rgba32float` 全屏纹理。 |
| **5** | **XeGTAO Fast** (`134/133/244/131/132`) | **1.835** | **8.0%** | **39.55** (`XeGtaoTemporal`) + 瞬态 | **已证实**：真正算 AO 的 `Main` 仅 **`0.328 ms`**，而 `Temporal (0.590) + fullResolve (0.524) + fixedFilter (0.262) + Prep (0.131)` 高达 **`1.507 ms`（4.6倍税）**！ |
| **6** | **SSSR Low-Rate（0 光线空跑！）** (`184` + `185`) | **1.573** (`0.852 + 0.721`) | **6.9%** | **56.8** (`SSSR`) + `47.5` (`Receivers`) | **极端浪费（已证实）**：该视角下 `Base rays = 0, Coat rays = 0`，100% 光线已被粗糙度阈值剔除，却白跑 17 个 Pass 消耗 `1.57 ms` + `>175 MiB/帧` 显存流量！ |
| **7** | **EnvironmentResolve + Present + Radiometry** | **~0.85** (`0.524 + 0.262 + ~0.06`) | **3.7%** | 共享瞬态池 (`173.0` `GPUTextureAllocator`) | 末端多次全屏 `rgba16float` 读写接力。 |

#### 画像 B：高光泽室内反射与镜头交互型 — Dungeon
*数据来源：Phase 0 基线 `2026-11-16T07-13-50.406Z-dungeon/summary.json` 及 `2026-11-09-dungeon-full/REPORT.md`（842 实例，大量低粗糙度石砖/金属反射面）。*

- **静态稳态指标**：`GPU Span P50 = 19.268 ms`（P95 `20.972 ms`），`Production Union P50 = 18.285 ms`，`CPU Render P50 = 1.987 ms`。
- **结构性倒挂（已证实）**：
  - `FSR3 + TemporalClassification` = **`~4.92 ms`（25.5%）**；
  - `SSSR`（`185: 4.063 ms` + `184: 0.786 ms`）= **`4.849 ms`（25.2%）**；
  - 而整个场景真正的几何材质着色 `NativeSurface`（`193`）仅 **`2.425 ms`（12.6%）**！即 **TAA 与 SSR 各自耗时都是材质着色的 2 倍**。
- **镜头运动交互尖峰（已从源码定位根因）**：在环绕/漫游镜头下，60% 的运动帧触发 `PhysicalSkyIblResources` 全量同步重算（**单帧暴涨 `+2.58 ~ +2.86 ms`**），根因是 [PhysicalSkyIblResources.ts](../../engine/src/render/environment/PhysicalSkyIblResources.ts) 将 `cameraPosition` 的 96-bit 原始浮点数拼入 Clear-Sky 缓存 Key，无任何空间死区且 `stage = -1` 不做分帧切片。

#### 画像 C：超大规模实例化与广域流式型 — Pine Forest（207 万实例）与 Zorah（16.27 亿三角）
*数据来源：`tools/pine-forest-pipeline/results-2026-11-16/{runtime-performance-audit,gpu-geometry-cost}.json`（2,069,874 实例，32 Cells，1080p Scale 1.0，**VSM/AO/GI/SSSR/FSR3 全部关闭**）。*

- **冷启动灾难（已证实）**：`firstFrameMs = 291,245 ms`（**4.85 分钟才出第一帧**），`settledAtMs = 427,699 ms`（**7.13 分钟**）；JS Heap 飙升至 **`2.39 ~ 3.25 GB`**；GPU 注册显存 **`1.95 GB`**（其中仅 `ViewGeometryExecution` 就占 **`844.68 MiB`**，`GpuScene` 占 `405.80 MiB`）。
- **稳态纯几何帧耗时灾难（全部特效关闭仍需 `120.53 ms` / `8.3 FPS`！）**：
  1. `indexed raster`（**272 个 Render Pass**）：**`36.61 ms`**（硬件光栅被迫吞咽 **128,986,231 个未剔除三角形** = `2.06 GB/帧` 索引与图元载荷！`culledTriangles = 0`！）。
  2. `packet arguments`（**272 个窗口 × 5 个 Compute 阶段**）：**`33.39 ms`**（`1.68M` 个 Cluster 每个独占一个 64 线程 Workgroup，且按 CPU 最坏窗口数跑满 272 轮！）。
  3. `first traversal`（42 Batches）：**`23.84 ms`**。
  4. `HZB recovery`（42 Batches，**实际仅恢复 1 个节点却跑满 `8.63 ms` + 136 个空恢复窗口！**）：**`8.63 ms`**。
  5. `frozen instances`（每帧全量重投影 207 万个实例 `176B → 336B`，`>1 GB/帧` 带宽）：**`4.46 ms`**。
  6. `batch control`（356 Passes）：**`3.50 ms`**。

#### 画像 D：重度体积天气与多层半透明型 — Weather / Clouds / Fog / OIT
*数据来源：`weather-transparency-diagnostics-2026-11-08.md`、`m4-startup-audit` 与当前 `CloudView.ts` / `FogView.ts` / `NativeTransparency.ts` 源码。*

- **云层积分成本**：重云视角 8 阶段共 **`36.4 ms`**，`cloud_update_air` 每步执行 ≥7 次大气 LUT `textureSampleLevel`（单帧 `17M~61M` 次采样），边界修复光线平均步进高达 `40.5 步/ray`。
- **雾 + 云全屏端点开销**：历史 M4 1080p 曾达 `388 ms`；当前 N4 引入 `WeatherEndpoints` 分配 **`66.36 MiB` FP32 全屏纹理** + `8.29 MiB` 队列，且有局部雾盒时相机前缀路径直接退化。
- **半透明三重几何重放**：[NativeTransparency.ts](../../engine/src/render/surface/NativeTransparency.ts) 在开启时域时按 `insert → shade → temporal` 三阶段循环调用 `execution.encodePackets`，将透明几何的 Compute 解包与硬件光栅**重复执行 3 遍**，并占用 `>110 MiB` 全屏 FP32/OIT 附件；同时透明通道的 `ViewGeometryExecution` 还完整复制了一份与不透明通道同相机的 `frame336B` 实例表。

### 3.3 代表性验证测试矩阵设计（兼顾低测量开销与高覆盖度）

避免每次改动跑昂贵全量回归，建立两级验证矩阵（固定 `1920×1080, DPR 1, Scale 1.0`，记录源码 SHA、GPU 型号、驱动与温度稳态）：

| 门禁级别 | 触发时机 | 场景与镜头配置 | 必测核心指标（含 P50/P95/P99） | 单次耗时控制 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 快速手术台门禁** | 模块内部关键闭合点 | 最小 GPU Oracle + 单场景短窗口（120 帧预热 + 180 帧采样，根据被改模块选 Bistro 或 Dungeon 或 Pine Forest 子集） | 目标 Scope GPU P50/P95、整帧 `gpuSpanMs` / `unionMs`、资源记账峰值、数值/图像差分 | `< 30 ~ 60 s` |
| **L2 模块生产闭包验收（ABBA 配对）** | 每个大模块完成切换与旧代码清理后 | ① **Bistro Tavern-Front**（静态 + 平移环绕，检视材质/阴影/AO/0-ray SSR/TAA）<br>② **Dungeon**（静态 + 环绕运动，检视高光泽 SSR/SkyIBL/TAA）<br>③ **Pine Forest**（冷启动计时 + 稳态全景，检视 CPU 发布/VG/实例扩展）<br>④ **Weather + OIT 专项场景**（云雾/半透明模块改动时必跑） | ABBA 交替采样消除热漂移：`gpuSpanMs` P50/P95/P99、`unionMs`、`cpuRenderMs` P50/P95、Active/Peak GPU MiB、JS Heap MiB、`firstFrameMs`、Q0/Q1 视觉对比图 | `3 ~ 6 min` |

---

## 4. 跨模块的九大根本性架构问题

综合全链路源码审计与历史失败复盘，当前 EEngine 的性能瓶颈绝非“某个 Shader 多了几条算术指令”，而是以下 **9 个系统性工作模型失配**：

### 根因 1：1:1 原生分辨率（Scale 1.0）误用重型空间超分管线（FSR3 Upscaler Tax）
在第一优先级 `Render Scale 1.0` 下，输入像素与输出像素严格 `1:1` 对齐，根本不存在低分辨率网格向高分辨率网格的空间插值重建问题。然而当前架构无条件运行完整的 FSR3 空间-时域超分管线（9 个 Pass）+ 独立的 `TemporalClassification` Pass：
- `NativeTemporalSeed` 用 `rgba32float`（`31.64 MiB`）存储仅需 `rg16float + r16/r32` 即可表达的运动与期望深度，并单独跑一遍全屏 `110.7 MiB` 流量的分类 Pass；
- `Fsr3Accumulate` 每像素执行 **16 次历史纹理加载 + 8 次超越函数 `sin()`（Lanczos2）**，以及 **9 次输入颜色加载 + 9 次 `exp()` + 9 次近似 Lanczos2 的空间超分循环**；
- 加上 `PrepareInputs`、`LumaPyramid`（与引擎已有的 `GpuRadiometry` 功能重叠）、`ShadingChangePyramid`、`PrepareReactivity`、`LumaInstability` 与独立 `RCAS` Pass，仅 1:1 抗锯齿就吃掉 **`5.05 ms`（整帧 22%~26%）和 `~178 MiB` 常驻显存**。

### 根因 2：CPU 静态最坏上界驱动的窗口爆炸与零三角形微剔除（VG 扩展性崩塌）
- [ViewGeometryExecution.ts](../../engine/src/render/ViewGeometryExecution.ts) 因坚持“无 GPU→CPU 回读”，用 CPU 静态最坏上界 `ceil(batch.upperBound / capacity.refs)` 展开内层窗口循环（Pine Forest 高达 `136 × 2 = 272` 个窗口 Pass），即使 GPU 实际只选中 0 个或少量 Cluster（如 HZB 恢复仅命中 1 个节点），仍提交上百个 Compute + Render Pass；
- [view_geometry_packet.ts](../../engine/src/shaders/view_geometry_packet.ts) 没有任何预计算的 Cluster 法线锥背向剔除，也没有逐三角形背面、视锥、零面积/亚像素微三角形剔除，且无论 Cluster 含多少三角形均固定派发整个 64 线程组，导致 1.29 亿个三角形（其中约 50% 背向、大量屏外或亚像素退化）全量写入 `2.06 GB/帧` 索引缓冲并涌入光栅器；
- 每个 `ViewGeometryExecution`（不透明、半透明、阴影）每帧对全部 `N` 个实例无条件重算 `336B` 帧实例表，既不区分静态/动态，也在同相机的不透明与半透明之间重复分配和计算。

### 根因 3：屏幕空间效果的“零收益固定税”（无 GPU 价值门控旁路）
- **SSSR**：`NativeSurface` 先用 `clearBuffer` 清零 `47.5 MiB` Receiver，再为全屏所有粗糙哑光像素写出 Receiver；`SssrRuntime` 每帧开 17～22 个独立 ComputePass，即使 `workPrepare` 算出的活跃光线数 `counts[0] == 0`，后续 `Temporal`、`Spatial` 与 1080p 全屏 `Finish` 仍按 CPU 固定尺寸满负荷执行（Bistro 白白损失 `1.57 ms`）。
- **XeGTAO**：`Main` 核心仅 `0.33 ms`，但 `XeGtaoTemporal` 抛弃现成的 `NativeTemporalSeed`，自己去随机读取 `336B` `frame_instances` 重算世界运动和法线逆转置，维护 `39.55 MiB` 历史，再叠加上 `fixedFilter` 与全屏 `fullResolve`，使外围税达到核心计算的 **4.6 倍**。

### 根因 4：跨 Pass 重复几何恢复、重复深度金字塔与过宽中间产物
- **同一帧构建 3～4 套深度金字塔**：`HZB`（`122`）、`XeGTAO Prep`（`134`）、`SSSR depthReduce`（10 个独立 Pass！）以及即将切入的 `GI V3` 各自独立从同一张 `depth32float` 降采样构建 Mip 链！
- **过宽且重复的太阳光产物**：`OpaqueDirectionalLightPass`（`2.10 ms`）全屏重跑一遍 `native_geometry_setup`（拉取索引、顶点位置、变换至世界空间、求平面法线），并将结果存入 **`31.64 MiB` `rgba32float`** 全屏纹理；实际上它昂贵的原因只是 VSM 9-tap 采样代码不便内联进每个材质 Bin，而太阳大气透射率与 BRDF 完全可以在 `NativeSurface` 已有寄存器几何上零带宽完成，只需一张 **`2.07 MiB` `r8unorm`（或半透明/接触软化双通道 `rg8unorm`）阴影可见性掩码**！
- **末端 HDR 全屏乒乓拷贝**：`NativeSurface HDR → SSSR Finish HDR → EnvironmentResolve HDR → FSR3 Accumulate HDR → FSR3 RCAS HDR → Bloom Composite HDR → Present Swapchain`，多达 5～6 次全屏 `16 MiB` 级纹理读写接力。

### 根因 5：NativeSurface 编译期特化不足与非对齐 BC 纹理软件过滤放大
- [native_surface.ts](../../engine/src/shaders/native_surface.ts) 对所有受光材质强制开启切线属性（`kind 6`），在 [native_surface_frontend.ts](../../engine/src/shaders/native_surface_frontend.ts) 中拉取 3 个顶点切线、乘矩阵并做 Gram-Schmidt 正交化，即便材质根本未绑定法线贴图；
- [image_texture_sampling.ts](../../engine/src/shaders/image_texture_sampling.ts) 对非 4×4 对齐的填充 BC 纹理回退至最多 **8 各向异性 Tap × 2 Mip × 4 `textureLoad` = 64 次纹理加载** 的软件过滤分支。

### 根因 6：Clear-Sky 动态探针“1-ULP 移动全量重算”缺陷
- [PhysicalSkyIblResources.ts](../../engine/src/render/environment/PhysicalSkyIblResources.ts) 对有云天气做了 `0.1s` 节流与 6 阶段分帧切片，却对最常见的 **无云晴空（Clear Sky）** 将相机 `(x, y, z)` 原始 float32 比特拼入缓存键且以 `stage = -1` 单帧全量执行——而晴空大气 LUT 仅依赖行星径向海拔高度，水平移动完全不改变天空辐射！这直接导致镜头一动就每帧多烧 **`2.6 ~ 2.9 ms`**。

### 根因 7：主线程 `Columnar → AoS JS 对象海 → Columnar` 往返折腾
- [ScenePublication.ts](../../engine/src/gpu/ScenePublication.ts) 未给已列式化的静态大批量 `RenderSource` 提供直通列式通道，导致 207 万实例产生近两千万个短命/长命 JS 对象、字符串键与 `Float32Array(16)`，甚至对同一模型的固定局部矩阵乘积重复计算 207 万次，直接造成 **4.85 分钟首屏卡死** 与 **`3.25 GB` V8 堆膨胀**。

### 根因 8：底层 Transient Uniform 双缓冲分配、未缓存 BindGroup 与细碎 Pass 切分
- `GPUCommandContext` 每次写小常量都分配 Staging + Target 两个 Buffer 并编码拷贝；`BloomPass`、`XeGtaoTemporal`、`FogView`、`WeatherEndpoints`、`PhysicalSkyIblResources` 每帧裸调 `device.createBindGroup`；`SssrRuntime` 与 `BloomPass` 为每个 Mip 单独开关 `GPUComputePassEncoder`（WebGPU 在同一 Pass 内不同存储纹理/Mip 子视图间无需拆 Pass 即可自动插入精确作用域屏障，或仅对有读写转换的阶段分 Pass）；[FrameProgramLowering.ts](../../engine/src/render/program/FrameProgramLowering.ts) 直接对瞬态池复用的 `directionalSettings` 调 `queue.writeBuffer`，违背队列顺序安全。

### 根因 9：体积云每步高频 LUT 采样、OIT 三遍重放与 GI V3 外部显存/前端重算压力
- 云光线步进在 `cloud_update_air` 内部每步高频读取 2D/3D 大气 LUT；`WeatherEndpoints` 用 `66.4 MiB` FP32 存全屏光学端点；OIT 三遍重跑 Packet 解包；外部开发中的 GI V3 预计单视图消耗 `~965 MiB` 且在前置 `GiScreenGuide` 重复执行全屏几何与材质求值。

---

## 5. 质量与性能分级准则及六大候选架构深度比较（含 Cost Cards）

### 5.1 质量换性能分级契约（严守正确性底线）

所有优化方案严格按以下三级标注，**绝不允许以漏绘、缺页、错误实例、截断历史身份或非法资源别名伪造提速**：
- **Q0（语义与可观察画质保持）**：纯数据流重组、冗余 Pass/拷贝消除、空工作 GPU 间接旁路、同源深度金字塔复用、编译期死代码消除、列式零拷贝发布。
- **Q1（受控、可量化的视觉近似）**：1:1 原生专用轻量 TAA（替代 9-Pass 超分核）、Clear-Sky IBL 海拔死区与分帧更新、VSM 远距/中距 4-tap PCF 分档、XeGTAO 滤波与上采样合并、非核心粗糙像素跳过反射 Receiver 写出、云步进大气 LUT 解耦。每项均具备明确数学上界与开关/参数控制。
- **Aggressive（激进性能档，显式可选配置）**：半分辨率阴影掩码 + 边缘全率修补、XeGTAO 单 Pass 无时域超快档、远景阴影 Clip 级数裁剪、云/雾四分之一率激进帧率优先档。

---

### 5.2 六大架构重构方向与候选方案对比（`DELETE / ADD / WORST` 成本卡）

#### 方向一（对应模块 M1）：1:1 原生时域抗锯齿与末端后处理管线重构

- **对比候选**：
  - *候选 1A（保守微调 FSR3 9-Pass）*：保留全部 9 个 FSR3 Pass，仅改部分纹理为 f16 或合并常量。**否决原因**：9 个全屏 Pass 的带宽与调度底噪仍在 `3.5+ ms`，治标不治本。
  - *候选 1B（**推荐**：`Render Scale == 1.0` 专用 **Native Fast TAA** + `Seed` 紧凑化 + 末端 `RCAS/Bloom/Present` 融合；`Render Scale < 1.0` 完整保留现有 `Fsr3UpscalerRuntime`）*：
    1. **Q0 `Seed` 紧凑化与分类内联**：将 `NativeTemporalSeed.seed` 从 `rgba32float`（`31.64 MiB`）压缩为 `rgba16float`（或 `rg16float` 像素级高精度 UV 偏移 / `rg32float` + 半精度深度，`15.82 MiB`），并将 `TemporalClassification`（`0.655 ms`，`110.7 MiB` 流量）直接内联进 TAA 主核（当关闭 AA 且开启 SSSR 时仅由 SSSR 低率消费 `previousIdentity`），**彻底删除独立全屏分类 Pass**！
    2. **Q1 Native 1.0 Fast TAA 单核（替代 8 个 FSR3 超分前置与累积 Pass）**：在 `1:1` 原生分辨率下，直接利用 `GpuRadiometry` 已算出的物理曝光比 `P_t / P_{t-1}`、3×3 深度膨胀最近运动向量、5-tap Catmull-Rom（或硬件双线性 5-tap，无 `sin` 超越函数、无 3×3 空间超分循环）历史重投影、YCoCg 3×3 方差裁剪（结合 `NativeTemporalSeed` 精确的 128-bit 实例身份拒绝遮挡鬼影与植被保护标志），**1 个全屏 Compute Pass 直接完成高质量原生 TAA**！
    3. **Q0 末端后处理融合**：将 `RCAS` 锐化与 `Bloom` 最终上采样叠加直接融合进 `SurfacePresentPass`（色调映射写 Swapchain），消除 `RCAS`（`0.197 ms`）与 `Bloom/composite HDR` 两道全屏 `31.6 MiB` 读写纹理。

| 成本卡项（1080p Scale 1.0） | 数值与物理明细 |
| :--- | :--- |
| **DELETE（删除成本）** | 删除 `TemporalClassification` + 7~8 个 FSR3 全屏/金字塔 Pass；每帧减少 **`>380 MiB` 全屏显存读写流量**、每像素删除 8 次 `sin` + 9 次 `exp` + 25 次邻域纹理加载；释放 **`~75 ~ 105 MiB` 常驻历史与瞬态显存**。 |
| **ADD（新增成本）** | 1 个紧凑的 `NativeFastTaaPass`（8×8 Compute，3×3 邻域 LDS 预取 `input_color` + `depth`，5-tap Catmull-Rom 历史采样 + 身份门控方差盒裁剪 + 可选内联 RCAS/Present），约 `~70 MB` 显存流量。 |
| **WORST（最坏上界）** | 100% 屏幕高速运动/切镜时退化为单帧 3×3 邻域抗锯齿直通，耗时恒定 `~0.9 ~ 1.3 ms`，无分支发散爆炸。 |
| **预期整帧净收益** | **Bistro / Dungeon 等所有 1080p 原生场景立减 `2.8 ~ 3.8 ms`（整帧提速 `13% ~ 19%`），常驻+瞬态显存减少 `~80 ~ 110 MiB`**。画质等级：**Q1**（原生 1:1 边缘锐度甚至优于经过双重 Lanczos 重采样的超分核）。 |

---

#### 方向二（对应模块 M2）：Virtual Geometry V2 — 零窗口间接流、簇/三角形微剔除、实例增量去重与列式发布

- **对比候选**：
  - *候选 2A（历史上失败的逐像素 World/View 间接寻址）*：**拒绝**，已在 Bistro 实测导致逐像素消费者回退 `+0.26 ms`。
  - *候选 2B（**推荐**：纯生产侧 GPU-Driven 单趟间接 Packet 流 + 簇锥/三角形微剔除 + 实例持久增量更新/同相机共享 + 主线程列式直通发布）*：
    1. **Q0 消除 CPU 最坏窗口循环（272 Pass → 1~2 Pass）**：将 `ViewGeometryExecution` 基于 CPU `batches × upperBound` 的多窗口循环改为 **单一大容量有界 Ref 队列 + 1 次 `prepare_indirect_packet` + 1 次 `emit_indexed_packet`（2D 间接派发）+ 1 次 `Visibility RenderPass`**；若极端巨型场景超出单帧安全上限则走已有明确溢出状态，而非常态跑几百个空窗口！同时 `HZB recovery` 通过 `dispatchWorkgroupsIndirect` 在 `recoveredNodes == 0` 时实现硬件零工作跳过（Pine Forest 立省 `~8+ ms`）。
    2. **Q0/Q1 Cluster 背向锥 + 逐三角形微剔除与 Warp/Workgroup 紧凑打包**：
       - 在离线/加载几何分析或常驻 Cluster 头中启用预计算法线锥（Normal Cone），在 DAG/Cluster 选择阶段直接剔除整簇背面（单面网格立减 ~40% 簇）；
       - 重写 `emit_indexed_packet`：不再“1 个 Cluster 独占 64 线程”，而是按三角形紧凑调度，在写出索引前对每个三角形执行 **精确齐次背面剔除、6 平面视锥剔除、零面积与未命中任何像素中心的微三角形剔除（Small-Primitive Culling，精确对齐光栅顶左规则为 Q0，可配置亚像素阈值为 Q1）**，用 Workgroup/Subgroup 前缀和紧凑写出存活索引（预计砍掉 Pine Forest **75%～90%** 的无效光栅三角形！）。
    3. **Q0 实例表持久增量维护 + 同相机视图共享（零逐像素间接税！）**：
       - 保留平铺的 `EEngineFrameInstanceRecord` 布局使 `NativeSurface` 逐像素读取**零改动、零二次寻址**；
       - 同帧同相机的 `opaque` 与 `transparent` **直接共享同一份 `frame_instances` 缓冲**（立省 50% 内存与计算）；
       - 静态帧仅对 `dirty` 实例更新世界矩阵/法线余子式，仅对**视锥内活跃实例**更新 `object_to_clip`（避免每帧盲目变换视锥外 180 万棵树）。
    4. **Q0 `ScenePublication` 列式直通快车道（根治 291 秒冷启动与 3.25 GB 内存）**：为 `RenderSource` 建立 **TypedArray 列式直通表（Columnar Source Table）**：按模型预计算一次 `defaultWorld * localMatrix`，直接在扁平 `Float32Array` / `Uint32Array` 上完成视锥准入与 `GeometryPublicationColumns` 填充，**彻底消灭数百万个 `Placement` / `Primitive` / 字符串 Key / `Map` JS 对象分配**！

| 成本卡项 | 数值与物理明细 |
| :--- | :--- |
| **DELETE（删除成本）** | Pine Forest 删除 `~270` 个冗余 Compute/Render 窗口 Pass、删除 75%~90% 无效三角形索引写出（省 `~1.5+ GB/帧` 带宽）与硬件光栅压顶、删除静态帧全量 207 万实例重算、删除主线程 `~1500万+` JS 对象分配与 `>2 GB` V8 堆开销。 |
| **ADD（新增成本）** | `emit_indexed_packet` 内每存活簇顶点预变换至 LDS + 每三角形视锥/背面/微图元测试与前缀和紧凑（纯寄存器+LDS ALU，远低于原先写 DRAM 再进光栅器的代价）。 |
| **WORST（最坏上界）** | 100% 三角形正对镜头且全大于 1 像素时，仅多几十条寄存器比较指令（`< 0.15 ms` @ Bistro），无任何窗口爆炸或逐像素回退。 |
| **预期整帧净收益** | **Pine Forest 稳态 GPU 从 `120.5 ms` 降至 `~8 ~ 16 ms`（提速 `7.5× ~ 15×`），冷启动首帧从 `291s` 降至 `< 8 ~ 15s`，JS 堆立降 `>1.8 GB`；Bistro VG 净省 `0.5 ~ 0.9 ms` + 显存省 `~40 ~ 60 MiB`**。 |

---

#### 方向三（对应模块 M3）：零浪费屏幕空间效果（SSSR 价值门控 + 共享深度金字塔 + XeGTAO 精简链 + 晴空 IBL 防抖分帧）

- **核心设计（吸取 N2.3 与 B++ 教训：不做逐像素稀疏队列，做整链/Tile 间接门控与同源复用）**：
  1. **Q0/Q1 晴空 IBL 空间死区与 6 阶段分帧更新**：修复 [PhysicalSkyIblResources.ts](../../engine/src/render/environment/PhysicalSkyIblResources.ts)，Clear Sky 仅对太阳方向、大气参数与**行星海拔高度变化超过阈值（如 `Δh > 10m`）**触发更新，并复用已有的 6 阶段分帧管线，**彻底消灭镜头旋转/水平移动时的 `+2.6 ~ 2.9 ms` 尖峰**！
  2. **Q0 全帧统一 Reverse-Z 深度金字塔复用**：将 `HierarchicalZBuffer` 升级或输出标准双通道/单通道可采样 Reverse-Z Mip 链，直接供 **VG 遮挡剔除、XeGTAO、SSSR（及未来 GI V3）共享读取**，删除 `SssrRuntime` 每帧 10 个 `depthReduce` Pass 与 `XeGtaoPreparation` 的重复降采样，同时将 `SSSR/noise` 改为预烘焙 `64` 相位静态蓝噪纹理数组/Tile 索引（删除每帧 `noise` Pass），并将 SSSR 同源阶段合并进共享 `GPUComputePassEncoder`。
  3. **Q0/Q1 SSSR 零光线整链旁路 + 条件写 Receiver + 紧凑 16B/24B Receiver**：
     - 在 `NativeSurface` 中：仅当像素满足 `alpha < maxAlpha && any(reflection_response > 1e-4)` 时才向 `reflection_receivers` 写出记录（Bistro 98%+ 粗糙像素直接跳过全局内存写，省 `~47 MiB` 写带宽！清零也改为仅清 1 bit/byte Tile 或 4B 标志位）；
     - 在 `SssrRuntime` 中：当 `counts[0] == 0` 且上一帧无残余活跃反射历史时，`args` 将 `Temporal`、`Spatial` 与 `Finish` 的 **Indirect Dispatch 组数全部设为 `(0, 0, 0)`**，并让 `Finish` 采用 **In-Place 读写或 Active-Tile 间接修正**（仅修改含反射候选的 8×8 Tile，不再为 0 光线拷贝整张 `16.6 MiB` HDR 纹理！）；同时优化 `workPrepare` 消除冗余 4×4 双重循环。
  4. **Q0/Q1 XeGTAO 复用 `NativeTemporalSeed` + 历史瘦身 + 滤波/上采样合并**：
     - `XeGtaoTemporal` 直接读取半采样对应的 `NativeTemporalSeed` 运动向量与 `previousIdentity`，**彻底删除对 `336B` `frame_instances` 的跨界随机读取与矩阵重算**，并将历史从 `80 B/半像素`（`39.55 MiB`）压缩至 `16~24 B/半像素`（`~8 ~ 12 MiB`，立省 `~28 MiB` 显存）；
     - **Q1 合并 `fixedFilter` 与 `fullResolve`**：在全屏双边上采样（或直接由 `NativeSurface` 内联 2×2 平面感知双线性读取半率滤波后 AO）中一次性输出，砍掉一趟全屏/半屏 Pass。

| 成本卡项（1080p Scale 1.0） | 数值与物理明细 |
| :--- | :--- |
| **DELETE（删除成本）** | 删除每帧 11~15 个重复深度 Mip / 蓝噪 ComputePass；Bistro 消除 `~1.4 ms` SSSR 0 光线空转与 `~120 MiB/帧` 无效流量；XeGTAO 删除 `336B` 实例随机读与 1 个滤波/解析 Pass；镜头移动帧删除 `2.6~2.9 ms` Sky IBL 重算。 |
| **ADD（新增成本）** | 8×8 Tile 活跃反射位掩码记录（`< 40 KB` 缓冲区，1 次 Workgroup `atomicOr`）与 Indirect 参数生成（已在 `args` Pass 内，0 新增 Pass）。 |
| **WORST（最坏上界）** | 100% 镜面地板场景（全屏活跃反射）仅执行真实需要的 Tile，因省去 10-mip 深度重算、蓝噪 Pass 与 `workPrepare` 内层冗余循环，依然净赚 `0.8 ~ 1.5 ms`。 |
| **预期整帧净收益** | **Bistro 静态立省 `1.8 ~ 2.4 ms`；Dungeon 静态立省 `1.5 ~ 2.3 ms`；任意晴空场景镜头移动帧立省 `4.2 ~ 5.2 ms`；常驻显存减少 `~55 ~ 75 MiB`**。 |

---

#### 方向四（对应模块 M4）：NativeSurface 编译特化、紧凑太阳阴影掩码与纹理采样收口

- **对比候选**：
  - *候选 4A（将完整 VSM 采样重新内联回所有 `NativeSurface` 材质 Bin）*：**谨慎拒绝**——历史测试表明 VSM 跨页查询树内联进所有材质着色器会拉高材质 PSO 编译体积与 VGPR 压力。
  - *候选 4B（历史 B++ 的 8×8 低率深度证明 Sun）*：**拒绝**——实测 `2.10 → 3.08 ms` 严重倒挂。
  - *候选 4C（**推荐**：**紧凑 `r8unorm` Tile 分级阴影掩码 + 太阳透射率内联回 Surface** + 材质切线编译期 DCE + Q1 VSM 4-tap PCF 分档 + 小纹理硬件采样对齐）*：
    1. **Q0 消除 `31.64 MiB` `RGBA32F` 方向光纹理与重复顶点拉取**：将 `OpaqueDirectionalLightPass` 瘦身为纯粹的 **`DirectionalShadowMaskPass`（输出 `r8unorm` `2.07 MiB` 标量可见性，带宽暴降 `16×`！）**——甚至无需拉取 `source_heap` 3 个顶点变换求精确重心：直接用 **`depth32float` + `inverseViewProjection` 重建世界坐标**（法线偏移用 `world_plane` 或屏幕深度导数重构，或对 `VSM_QUERY_EMPTY` 空白阴影页 Tile 在 8×8 粗测后整块写出 `1.0` 直接早退！）；而在 `NativeSurface` 中，利用寄存器里现成的 `resolved_position` 计算廉价解析/LUT 太阳大气透射率 × `textureLoad(shadow_mask)` × BRDF！
    2. **Q1 VSM 距离分档过滤**：近景 Clip 0~1 保留高质 9-tap Castano（或可选 4-tap 旋转 Poisson/Tent），中远景 Clip 2+ 自动切换为 **4-tap 重建双线性 PCF**（采样量立减 55%，远景肉眼无差别）。
    3. **Q0 `NativeSurface` 切线与冗余指令编译期 DCE**：仅当材质真正读取 `normalTS` / `coatNormalTS` 或显式请求几何切线输入时，才在 `centerGeometryKinds` 中置位 `kind 6`，为无凹凸贴图材质省去 3 次切线缓冲读取、矩阵变换与正交化；清理无用的 `_ = surface_source_load(work)` 死负载。
    4. **Q0/Q1 非 4×4 对齐 BC 纹理采样优化**：对离线/加载阶段的小尺寸非 4 倍数贴图采用边缘纹素复制填充（Clamp 模式）或对远距离高 Mip 自动走硬件 `textureSampleGrad`（Q1），避免高频落入 64 次 `textureLoad` 的软件各向异性循环。

| 成本卡项（1080p Scale 1.0） | 数值与物理明细 |
| :--- | :--- |
| **DELETE（删除成本）** | 删除 `OpaqueDirectionalLight` 全屏 Winner 三角形顶点拉取与变换、删除 `31.64 MiB` `RGBA32F` 读写（改为 `2.07 MiB` `R8Unorm`，省 **`~59 MiB/帧` 流量 + `29.6 MiB` 常驻显存**）、空白阴影页 Tile 早退、删除非凹凸材质切线恢复与远景 VSM 5/9 冗余采样。 |
| **ADD（新增成本）** | `NativeSurface` 内读取 1 字节 `shadow_mask` 并乘太阳透射率（仅 1 次 2D LUT 采样，原本非 Product 路径即已具备）。 |
| **WORST（最坏上界）** | 全屏近景复杂半影覆盖时，仅省去全屏三角形顶点二次拉取与 `29.6 MiB` 纹理读写，依然稳定净赚 `0.7 ~ 1.1 ms`。 |
| **预期整帧净收益** | **Bistro 净省 `1.4 ~ 2.4 ms`，显存减少 `~29.6 MiB`**。 |

---

#### 方向五（对应模块 M5）：CPU 命令编码、环形 Uniform 分配器、全引擎 BindGroup 缓存与冷启动 PSO 加速

1. **Q0 单帧环形 Uniform 缓冲（Ring Sub-Allocator）**：在 `GPUCommandContext` 中建立 `256B` 对齐的持久化环形 Uniform 大缓冲（每在途帧槽 1 个 Buffer，单次 `queue.writeBuffer` 批量提交偏移），**彻底消灭 `allocateTransientBufferAndLoad` 每调用创建 2 个 Buffer + 编码 `copyBufferToBuffer` 的开销**，并一举修复 `FrameProgramLowering` 中 `directionalSettings` 的瞬态别名安全漏洞。
2. **Q0 全覆盖 `GpuBindGroupCache` 与多 Dispatch 单 Pass 合并**：为 `BloomPass`、`XeGtaoTemporal`、`FogView`、`WeatherEndpoints`、`PhysicalSkyIblResources` 全部接入缓存；将无读写冲突的连续 Compute 阶段合并进单个 `GPUComputePassEncoder`。
3. **Q0 冷启动 PSO 变体裁剪与并发度自适应**：按实际激活特性延迟编译未使用的调试/光学变体，根据 CPU 核心数动态设置 `PipelineCompilationQueue` 并发度（`4 → min(8, cores - 2)`）。
- **预期净收益**：**CPU 每帧编码耗时下降 `0.5 ~ 1.1 ms`（消除 GC/驱动对象抖动），GPU 细碎 Pass 启动开销下降 `0.3 ~ 0.6 ms`，冷启动着色器编译墙钟时间缩短 `30% ~ 50%`**。

---

#### 方向六（对应模块 M6）：体积云雾光学传输、OIT 单流复用与 GI V3 未来接口协同

1. **Q1 云步进大气与密度采样解耦**：在 `cloud_update_air` 中，大气透射与散射随距离变化极其平滑，无需每个云密度微步都采样 7 次大气 LUT——改为沿射线区间端点/粗节点插值大气光学量，微步仅采样 3D 云密度与局部消光（采样指令锐减 **60%+**）。
2. **Q1 半率双边深度引导端点上采样（淘汰 `66.36 MiB` FP32 `WeatherEndpoints`）**：利用低率/半率云雾前缀与深度边缘感知双边重建直接在 `EnvironmentResolve` 中合成，仅对深度不连续边缘像素执行精确窄带修补，释放 **`66.36 MiB` 瞬态显存**。
3. **Q0 半透明单次 Packet 生成、多阶段复用**：修改 `NativeTransparency`，使透明几何在一帧内**只运行 1 次 `emit_indexed_packet`**，后续 `insert` / `shade`（及可选简化重投影）直接复用已解包的索引与图元流（透明几何光栅前计算立减 **66%**）。
4. **外部观察记录 — 待 GI V3 M6 落地后的协同计划（本轮不动）**：
   - **问题 A（重复全屏材质前端）**：GI V3 的 `GiScreenGuide` 在 `NativeSurface` 之前把全屏 Winner 几何恢复、CXY 插值与材质法线/反照率又完整算了一遍。未来协同方向：让 GI V3 消费上一帧重投影材质缓冲或与主着色共享紧凑表面引导，避免每帧双倍 NativeSurface 前端成本。
   - **问题 B（`~964.8 MiB/视图` 显存压力）**：`Reservoirs (99.5 MiB) + Screen Probes + World Atlas` 极重，需在 GI V3 稳定后协同引入半精度/RGB9E5 辐射压缩与共享深度金字塔（省去其自建的 12-dispatch R32 深度链）。

---

## 6. 全局重构优先级排序与分模块路线图

遵循“**按能形成真实生产闭包、大幅削减整帧成本的大模块组织，不拆碎成几十个形式化小阶段**”的原则，结合预期整帧收益、风险、GI V3 避让关系与前后置依赖，制定 **6 大生产闭包批次路线图**：

```mermaid
flowchart LR
  Gate0["前置隔离: 建立独立 Git Worktree (perf/v6-architecture)"] --> M1
  M1["Batch 1 (M1): Native 1.0 Fast TAA + Seed 紧凑化 + 末端 Post/Present 融合"] --> M3
  M3["Batch 2 (M3): 零浪费屏幕效果 (SSSR 0光线旁路 + 共享深度Mip + XeGTAO 瘦身 + 晴空IBL防抖)"] --> M4
  M4["Batch 3 (M4): 紧凑 R8 太阳阴影掩码 + VSM 分档 + NativeSurface 编译期瘦身"] --> M2
  M2["Batch 4 (M2): Virtual Geometry V2 (零窗口间接流 + 簇锥/三角形微剔除 + 实例去重 + 列式秒级发布)"] --> M5
  M5["Batch 5 (M5): Ring Uniform 分配器 + 全量 BindGroup 缓存 + PSO 冷启动加速"] --> M6
  M6["Batch 6 (M6): 云雾 LUT 解耦 + 淘汰 66MiB 端点纹理 + OIT 单流复用 (+ GI V3 后续汇合)"]
```

### 6.1 分模块优先级、收益范围与成败判定总表

| 优先级批次 | 模块名称（生产闭包单元） | 质量分级 | 预期整帧收益范围（1080p Scale 1.0, GTX 1650 Ti） | 实现复杂度 / 风险 | 为什么排在此顺位 | 成功 / 止损回退判据 |
| :---: | :--- | :---: | :--- | :---: | :--- | :--- |
| **Batch 1** | **M1：Native 1.0 轻量时域抗锯齿、Seed 瘦身与末端后处理融合** | Q0 + Q1 | **通用立减 `2.8 ~ 3.8 ms`**（Bistro `23.1 → ~19.6 ms`，Dungeon `19.3 → ~15.8 ms`）；显存 **`-80 ~ -110 MiB`** | 中 / 低风险（Scale `<1.0` 原封保留 FSR3） | 直击第一优先级 `Scale 1.0` 下占比高达 22%~26% 的最大单一架构税；与 GI V3 零代码冲突；为 M3 定型紧凑 `Seed` 接口。 | **成功**：ABBA 整帧净省 `≥ 2.5 ms`，显存降 `≥ 70 MiB`，静止/运动边缘无闪烁鬼影。<br>**回退/调整**：若硬件双线性历史采样清晰度不足，切 5-tap Catmull-Rom（仅 +4 次加载，耗时增加 `<0.15 ms`）。 |
| **Batch 2** | **M3：零浪费屏幕空间效果（SSSR 价值门控 + 共享深度金字塔 + XeGTAO 瘦身 + 晴空 IBL 防抖）** | Q0 + Q1 | Bistro 静态 **`-1.8 ~ -2.4 ms`**；Dungeon 静态 **`-1.5 ~ -2.3 ms`**；**镜头运动帧 `-4.2 ~ -5.2 ms`**；显存 **`-55 ~ -75 MiB`** | 中 / 低-中风险 | 一次性打掉 SSSR 0 光线 `1.57 ms` 白跑、XeGTAO 4.6 倍后处理税、3 套重复深度金字塔与晴空镜头移动卡顿；仍不触碰 GI V3 敏感区。 | **成功**：Bistro 0-ray SSSR 降至 `< 0.25 ms`；运动帧无 Sky IBL 尖峰；AO 视觉与历史保持稳定。<br>**止损**：若 AO 滤波+解析单趟合并在薄几何边缘有噪点，保留半率 3×3 滤波仅做 `Seed` 复用与历史瘦身。 |
| **Batch 3** | **M4：紧凑太阳阴影掩码、VSM 距离分档与 NativeSurface 特化收口** | Q0 + Q1 | Bistro **`-1.4 ~ -2.4 ms`**；显存 **`-29.6 MiB`** | 中 / 中风险（需核对 GI V3 M6 是否已合入 `NativeSurface`） | 在 M1+M3 砍掉外围 `~5 ms` 后，`NativeSurface + Sun`（`9.3 ms`）占比升至 >50%，此时精简 `31.6 MiB RGBA32F` 方向光产物与切线死负载收益最纯粹。 | **成功**：`OpaqueDirectionalLight` 替换为紧凑阴影掩码后 `Sun + Surface` 合计净降 `≥ 1.3 ms`，掠射角阴影偏置无痤疮/漏光。 |
| **Batch 4** | **M2：Virtual Geometry V2（零窗口间接流 + 簇锥/三角微剔除 + 实例共享增量 + 列式发布）** | Q0 + Q1 | **Pine Forest `120.5 → ~8~16 ms`（`7.5×~15×`）**，首屏 **`291s → <15s`**，JS 堆 **`-1.8+ GB`**；Bistro **`-0.5 ~ -0.9 ms`** | 高 / 中风险（GPU-Driven 核心管线手术） | 彻底解锁百万实例与十亿三角大场景承载力！（注：若你希望优先攻克大场景卡死，M2 与 M1 完全正交，也可直接提至第 2 顺位执行）。 | **成功**：Pine Forest 窗口数从 272 降至 `≤ 2`，光栅三角形降 `≥ 70%`，Bistro/Zorah 零漏绘、零整帧回退。 |
| **Batch 5** | **M5：环形 Uniform 分配器、全引擎 BindGroup 缓存与冷启动 PSO 优化** | Q0 | CPU 编码 **`-0.5 ~ -1.1 ms`**，GPU 细碎开销 **`-0.3 ~ -0.6 ms`**，冷编译 **`-30% ~ -50%`** | 低-中 / 低风险 | 收口全引擎 CPU 提交抖动、修复瞬态 Uniform 别名隐患并提速首屏管线就绪。 | **成功**：稳态帧 `GPUBufferAllocator` 新建与瞬态 Staging 分配降为 0，每帧未缓存 `createBindGroup` 降为 0。 |
| **Batch 6** | **M6：体积天气光学解耦、端点纹理瘦身、OIT 单流复用（及 GI V3 汇合优化）** | Q0 + Q1 | 重云场景 **`36.4 → ~10~15 ms`**；雾+云瞬态显存 **`-66 MiB`**；OIT 几何阶段 **`-60%+`** | 中-高 / 中风险 | 针对开启重度天气与多层透明的专项突破，并在 GI V3 稳定后统一收口屏幕引导与显存预算。 | **成功**：云雾整链 GPU Span 降幅 `≥ 50%`，天际线与近景遮挡无亮边/断层。 |

### 6.2 核心基准场景累计整帧收益推演（考虑重叠消除后的保守净模型，1080p DPR 1 Scale 1.0, GTX 1650 Ti）

> [!NOTE]
> 下表严格扣除跨模块重叠项（例如深度金字塔合并只计一次、末端带宽节省不重复计入），不把不同历史版本的局部差值做机械相加：

- **Bistro Tavern-Front（当前稳态 P50 `23.07 ms` / 运动含 SkyIBL `~25.7 ms`，显存 `904 MiB`）**：
  - 完成 **M1 + M3 + M4 + M2/M5** 后：稳态 GPU Span 预计收敛至 **`13.5 ~ 15.8 ms`**（**原生 1080p 提升至 `63 ~ 74 FPS`，整帧耗时削减 `32% ~ 41%`**；镜头运动帧从 `~25.7 ms` 降至 `~14.0 ~ 16.0 ms`，**削减 `~40%+`**）；活跃显存从 `904 MiB` 降至 **`~690 ~ 740 MiB`（节省 `160 ~ 210 MiB`）**。
- **Dungeon（当前稳态 P50 `19.27 ms` / 环绕运动 `~21.9 ms`）**：
  - 完成 **M1 + M3 + M5** 后：稳态与环绕运动 GPU Span 均预计收敛至 **`10.8 ~ 12.8 ms`**（**原生 1080p 稳定 `78 ~ 92 FPS`，整帧耗时削减 `35% ~ 48%`**）。
- **Pine Forest 207 万实例（当前无特效稳态 `120.53 ms`，首帧 `291.25 s`）**：
  - 完成 **M2 + M5** 后：无特效稳态预计 **`8 ~ 16 ms`**（从幻灯片 `8.3 FPS` 跃升至实时 **`60 ~ 120 FPS`**），开启全套优化后特效亦可流畅运行；首屏就绪时间缩短 **20 倍以上**。

---

## 7. 首轮启动模块明确推荐与实施前确认项

### 我最推荐优先动手的第一个大模块：**Batch 1（M1）— Native 1.0 轻量时域抗锯齿、`Seed` 紧凑化与末端后处理融合**

**推荐 M1 作为首战的四大硬核理由**：
1. **最高确定性的全局普惠收益**：无论什么几何复杂度、什么材质数量、是否开启反射或天气，只要运行在第一优先级 **`1920×1080, DPR 1, Render Scale 1.0`** 下，当前每帧都在白交 **`5.05 ms`（近四分之一帧预算！）+ `~178 MiB` 显存** 的“1:1 超分税”。先拔掉这颗最大的钉子，所有场景立刻获得 **`2.8 ~ 3.8 ms`** 的真金白银整帧加速。
2. **完全避开 GI V3 正在修改的代码域**：M1 的改动集中在 `NativeTemporalSeed`、新增的 `NativeFastTaa`（与 `Fsr3UpscalerRuntime` 在 `renderScale === 1.0` 分流，保留 `renderScale < 1.0` 原有超分能力）、`BloomPass` 与呈现合成路径，不触碰 `engine/src/render/gi/**`，即使 GI V3 随时提交 M6 也不会产生合并冲突。
3. **为紧随其后的 M3（XeGTAO / SSSR 瘦身）奠定干净的时域底座**：先把 `NativeTemporalSeed` 的数据格式紧凑化并理清分类契约，下一轮 M3 让 `XeGtaoTemporal` 直接复用它时无需二次返工。
4. **可顺手附带一个零风险“秒杀级”修复**：若你同意，我们可以在 M1 同一批次（或紧接 M3 第一步）顺手修掉 [PhysicalSkyIblResources.ts](../../engine/src/render/environment/PhysicalSkyIblResources.ts) 晴空探针逐 bit 失效的缺陷，瞬间额外消除镜头移动时的 **`+2.7 ms`** 周期性卡顿！

*(备选说明：如果你当前最迫切的痛点是 **Pine Forest / Zorah 级别的大场景加载慢与帧率崩塌**，我们也可以将 **M2：Virtual Geometry V2 + 列式发布** 提至第一顺位，它同样与 GI V3 正交独立。)*

### 待你确认的启动决策
1. **Worktree 隔离位置**：进入实施阶段前，我将在仓库外创建独立 Git Worktree（例如 `d:/code/EEngine-perf` 分支 `perf/v6-m1-native-taa`），完全不动当前 `d:/code/EEngine - 副本` 主工作树及你未提交的 `examples/` 修改——该隔离方式是否符合你的预期？
2. **首轮模块授权**：是否同意按 **Batch 1（M1：Native 1.0 Fast TAA + Seed 紧凑化 + 末端 Post/Present 融合，含 Clear-Sky IBL 移动帧防抖修复）** 启动第一轮完整生产闭包重构？
3. **质量策略确认**：M1 中在 `Render Scale == 1.0` 时启用专用轻量 5-tap Catmull-Rom + 128-bit 身份门控 YCoCg 方差裁剪 TAA（**Q1**，保留 `Scale < 1.0` 走完整 FSR3 超分）是否符合你对画质/性能取舍的预期？
