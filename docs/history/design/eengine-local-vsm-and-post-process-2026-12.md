---
id: design/local-vsm-and-post-process
state: history
verifies:
  files:
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/gpu/GpuVsmProjectionAbi.ts
    - engine/src/gpu/LightDatabase.ts
    - engine/src/render/vsm/VsmCapabilities.ts
    - engine/src/render/vsm/VsmResources.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/lighting/FinalPixelLightingPublication.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/render/lighting/BendScreenSpaceShadowsPass.ts
    - engine/src/shaders/foliage/bend_sss.ts
    - engine/src/shaders/native/native_local_lighting.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/vsm/vsm_sampling.ts
    - engine/src/shaders/vsm/vsm_receiver_demand.ts
    - engine/src/render/passes/BloomPass.ts
    - engine/src/render/surface/DisplayColorGrading.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
    - examples/integrated/bistro-texture-compression/main.ts
---

# 局部光源虚拟阴影贴图（Local Light VSM）与全栈 AAA 电影级后处理架构设计

关联入口：[工作线与执行卡](../workstreams/local-vsm-and-post-process.md) · [日志](../workstreams/local-vsm-and-post-process-log.md) · [Native Shading 不变量](../../architecture/native-shading.md) · [WebGPU 2026 能力合同](../../WEBGPU.md) · [现役着色链路](../../domains/shading.md) · [帧运行时](../../domains/frame-runtime.md) · [可见性与 VSM](../../domains/visibility.md)

---

## 1. 产品合同、核心决策与全局架构

### 1.1 目标与核心展示场（Hero Showcase）

本设计为 EEngine 补齐两条直接决定室内外写实光照层次与电影感成片质量的核心 GPU 生产链，并以 **Bistro 巴黎酒馆（`examples/integrated/bistro-texture-compression/`，支持黄昏/夜晚街灯 + 室内吊灯壁灯 + 暗门廊看亮街高反差）** 作为主验收场景：

1. **局部光源虚拟阴影贴图（Local Light VSM · 方案 A，首张执行卡 `LV1`）**：
   - 为 `PointLight`（6 面立方体透视虚拟页表）与 `SpotLight`（1 面透视虚拟页表）提供完整 UE5 级按需虚拟阴影贴图，直接复用现有 `VsmResources.atlasDepth` 物理深度图集与 `VsmGeometryRaster`（同时覆盖普通 Mesh、Virtual Geometry 簇及 Alpha-Tested 镂空栏杆/绿植）。
   - 支持**静态/动态双层物理页缓存**（静止灯光与静态建筑稳态光栅化 `0` 三角形、`0.00 ms`）、接收者屏幕足迹驱动的按需页分配与 Mip 选择、Castano-13 稳定 PCF 与 Jimenez-14 物理软阴影 PCSS，以及严格可控的溢出与逐帧 LRU 驱逐契约。
2. **全栈 AAA 电影级后处理管线（`PP1` + `PP2` + `PP3`）**：
   - 建立统一、强类型、声明式的 `PostProcessStack`（由 `Scene.postProcess` 持有，单点驱动全部 L0–L3 效果），彻底重构零散的 `BloomPass` 与 `SurfacePresentPass` 硬编码参数。
   - 严格按**光学与物理 Resolution Domain 顺序**落地 L0–L3 全套业界成熟算法，**严禁降级简化或玩具替代**：
     - **L0（Uber Present 零额外带宽融合）**：Filament 全量调色（CAT16 色温/色调、ASC CDL Slope/Offset/Power、Shadows/Midtones/Highlights、LogC 对比度、Channel Mixer、自然饱和度/饱和度、自定义 `.cube` 3D LUT 解析）+ AgX / GT7 / ACES / Neutral / Reinhard 烘焙至现有 `32³` 3D LUT；同 Pass 融合径向色散（CA）、防双锐化可控 RCAS、物理 `cos⁴` 暗角（Vignette）、亮度加权胶片颗粒（Film Grain）与蓝噪声三角分布 8-bit 去带抖动（Blue-Noise Dithering）。
     - **L1（物理泛光 + 镜头脏污 + 光学镜头光晕）**：将 `BloomPass` 升级为完整 Jimenez (SIGGRAPH 2014) / UE5 13-tap 抗闪烁降采样金字塔 + 能量守恒 Scatter / Additive 双模式上采样，补齐 `threshold / knee / cap / radius / tint / lensDirt` 全量控制，并将镜头光晕升级为干净的随相机光学散景鬼影 + 虹彩光环（默认关闭人工星芒）。
     - **L3（屏幕空间接触阴影 + 局部曝光与清晰度）**：
       - **Contact Shadows**：将现有 Apache-2.0 `BendScreenSpaceShadowsPass`（Bend Studio 波前算法）从 `render/foliage/` 提升为通用照明服务 `render/lighting/`，扩展支持 **Directional Sun（`w = 0`）+ Top 1–4 前景 Hero Local Lights（`w = 1` 透视投影）**，以单张 `rgba8unorm` 打包掩码接入 `NativeSurface`，零发散 Raymarch 循环。
       - **Local Exposure & Clarity**：完整实现 UE5 *Local Exposure*（双边拉普拉斯 / 引导滤波对数亮度金字塔分离低频基底与高频细节层），针对 Bistro 暗门廊望向亮街、室内暖灯与深影共存等高动态范围场景，独立压缩高光/提亮暗部并保留微对比度清晰度，并将最终增益表直接融进 `SurfacePresentPass`（零额外全屏 `rgba16float` 拷贝）。
     - **L2（物理光圈景深 + 速度场运动模糊）**：
       - **Depth of Field**：完整实现 UE5 *Diaphragm DoF* / Abadie (SIGGRAPH 2018) 物理薄透镜管线（焦距/光圈 F-Stop/对焦距离物理 CoC、近景扩张 TileMax/Dilate、半分辨率前/背景分离多环多边形光圈散景 Gather、防前景溢色与全分辨率锐利焦面合成）。
       - **Motion Blur**：完整实现 McGuire (2012/2014) / Guerrilla 三 Pass 架构（直接复用 `NativeTemporalSeed` 已有 `rg32uint` 速度场 → `TileMax` → `NeighborMax` → 深度感知中心对称变长采样重建），支持快门速度、最大模糊半径与前景/背景防渗色。

### 1.2 全系统关键决策与对比取舍

| 决策点 | 选定方案 | 否决方案 | 决策依据 |
| --- | --- | --- | --- |
| 局部光源阴影主路径 | **方案 A：全功能 Local Light VSM**（共享 `VsmResources.atlasDepth` + 静态/动态页缓存 + 接收者需求分配） | 方案 B：传统固定 Atlas 静态重绘 | 静态酒馆灯具缓存后稳态光栅 `0 ms`；虚拟分辨率高达 `2048²`/面且按屏幕像素足迹自动选 Mip；与现役 Sun VSM 复用全部光栅与 WGSL 基础设施，无需维护两套阴影光栅架构 |
| Local VSM 采样归属 | **在 `NativeSurface` 中直接采样 `vsm_atlas_depth`**（复用 `@binding(10)` + `lighting_directory`） | 新建全屏 `LocalShadowMask` 预计算纹理 | 支持单像素**无上限**重叠局部光源同时投影（不受 4/8 通道硬顶限制）；`0 MiB` 额外全屏中间显存；零二次 `VisibilityBuffer` 解码；`NativeTransparent` 与 `W2 Froxel` 体积雾可直接复用同一 WGSL 函数 |
| Local Contact Shadows 归属 | **BendSSS 波前计算扩展至 Top 1–4 Hero Local Lights** → 单张 `rgba8unorm` 掩码，由 `NativeSurface` 单次 `textureLoad` 消费 | 在 `NativeSurface` 重型 Uber 着色器内对每盏灯逐像素 Raymarch | BendSSS 波前利用 LDS 共享深度读取、`60` 步仅 `~0.08 ms`/灯；彻底避免在重型材质 Uber 着色器内引入分支发散循环与寄存器压力飙升；且单画面近景需要毫米级接触阴影的主灯不超过 4 盏 |
| DoF 与 Motion Blur 分辨率域 | **Post-FSR3 / Post-TAA（输出分辨率域 `reconstructedRadiance`）**，通过双边/最近深度映射读取 `sceneDepth` 与 `NativeTemporalSeed` | Pre-FSR3（内部渲染分辨率） | FSR3/TAA 时域重投影假设像素颜色随表面运动向量刚性移动；前置 DoF/Motion Blur 会导致散景圆斑与动态拖尾被历史帧错误截断或产生重影（UE5 TSR 官方规范亦强制 DoF/MotionBlur 位于 TSR 之后） |
| Local Exposure 融合方式 | **1/4–1/2 分辨率双边对数亮度金字塔**输出 `rg16float`（低频基底对数曝光 + 高频清晰度增益），直接在 `SurfacePresentPass` 中双边上采样调制 | 独立全分辨率 `rgba16float` 读取+写出 Pass | 省掉一整次全屏 1080p `rgba16float`（`16 MiB` 读写）带宽，`Local Exposure` 总耗时可控制在 `≤ 0.25 ms` |
| Uber Present 融合策略 | **单一 `SurfacePresentPass`** 融合 CA + RCAS + Global/Local Exposure + Bloom/LensDirt + Vignette + `32³` LUT（全量调色 + `.cube` + ToneMap）+ FilmGrain + BlueNoise Dither，以单一 `128 B` UBO 取代旧 `16` 槽 `paramBuffers` 缓存 | 每个效果单独一个全屏 Pass | 全屏 1080p 后处理瓶颈几乎全是显存带宽；L0 全量融合实现 1 次读写完成 8 项效果，相对当前 Present 仅增 `< 0.12 ms` |

### 1.3 跨模块架构锚点（全程不得破坏）

- **P1（物理分辨率域硬序）**：
  - `Internal Res`：`Visibility` → `Sun VSM + Local VSM` → `BendSSS Contact Shadows (Sun + Hero Local)` → `OpaqueDirectionalLightPass` → `NativeSurface (Local VSM + Local Contact Shadows)` → `SSSR` → `NativeTransparent` → `EnvironmentResolve (Sky/Clouds/Fog)`；
  - `Temporal Upscale`：`NativeTAA / FSR3` → `reconstructedRadiance (Output Res, Linear Rec.2020 Pre-Exposed)`；
  - `World Post-Upscale Particles`：`Precipitation` → `LightningBolt`；
  - `Post-Processing (Output Res)`：**`L2 DepthOfField`** → **`L2 MotionBlur`** → **`GpuRadiometry (Auto-Exposure)`** → **`L3 LocalExposure (Pyramid)`** → **`L1 Bloom (+ LensFlare)`** → **`L0 Uber SurfacePresentPass`** → `Swapchain`。
- **P2（线性 Rec.2020 预曝光能量契约）**：所有 HDR 后处理（DoF、Motion Blur、Local Exposure、Bloom、Lens Flare、CA、Vignette）均在线性 Rec.2020 预曝光空间运算，使用统一 Rec.2020 亮度权重 `vec3f(0.2627002, 0.6779981, 0.0593017)` 与 `pre_exposure[0]` 解缩放；严禁混用 Rec.709 权重或硬编码曝光常数。
- **P3（A5 严格关闭零开销）**：所有新增子系统（Local Light VSM、Local Contact Shadows、DoF、Motion Blur、Local Exposure、Lens Dirt、Lens Flare、`.cube` LUT）在关闭或场景无对应光源时，**严格 `0 Pass` 编码、`0 B` 瞬态/常驻显存分配**，且不触发现有管线 PSO 重编译。
- **P4（单帧提交、零 GPU→CPU 回读）**：Local Light VSM 的接收者需求统计、页分配、LRU 驱逐、间接光栅参数全在 GPU 侧完成；CPU 只维护确定性的视锥裁剪与光源投影表，绝不回读页需求或遮挡掩码。
- **P5（无双轨桥与零 PSO 爆炸）**：Local VSM 与 Local Contact Shadows 在 `NativeSurface` 内通过 1×1 哑纹理与 `lighting_ranges` 零计数分支门控，不引入额外 `NativeSurface` PSO 维度爆炸；`PostProcessSettings` 彻底取代旧 `BloomPass` / `SurfacePresentPass` 散落硬编码参数。

### 1.4 物理管线总览图

```mermaid
flowchart TD
  subgraph Internal["Internal Resolution (renderScale, Reverse-Z depth32float)"]
    VIS["PackedVisibilityPass\n(depth + visibility_key + HZB)"]
    VSM_SUN["Sun VSM\n(Clipmap 0..9 -> atlasDepth[0..sunSlots))"]
    VSM_LOC["LV1 Local Light VSM\n(Point 6-Face / Spot 1-Face -> atlasDepth[sunSlots..total))"]
    BEND["PP2 BendSSS Contact Shadows\n(Sun w=0 -> r8 | Hero Local 0..3 w=1 -> rgba8)"]
    DIR["OpaqueDirectionalLightPass\n(Sun VSM + BendSSS.r + Cloud BSM)"]
    SURF["NativeSurface (Fused PBR)\n(Local VSM @b10 + Local Contact @b26 + GI + AO)"]
    ENV["SSSR + Transparent + Sky/Clouds/Fog"]
    VIS --> VSM_SUN & VSM_LOC & BEND
    VSM_SUN & BEND --> DIR
    DIR & VSM_LOC & BEND --> SURF --> ENV
  end

  subgraph Upscale["Temporal Reconstruction (Output Resolution, Linear Rec.2020)"]
    TAA["FSR3 / NativeTAA\n+ Precipitation + LightningBolt"]
    ENV --> TAA
  end

  subgraph Post["Post-Processing Stack (Output Resolution, P1 Strict Order)"]
    DOF["PP3 L2 Diaphragm DoF\n(Thin-Lens CoC -> TileDilate -> Half-Res Bokeh -> Composite)"]
    MB["PP3 L2 McGuire Motion Blur\n(NativeTemporalSeed -> TileMax -> NeighborMax -> Gather)"]
    RAD["GpuRadiometryPass\n(256-Bin Log Histogram -> adaptedExposure)"]
    LEXP["PP2 L3 UE5 Local Exposure\n(Bilateral Log-Luma Pyramid -> rg16float Base+Detail Gain)"]
    BLOOM["PP1 L1 Physical Bloom & Lens Flare\n(Jimenez 13-Tap Pyramid + Scatter/Additive + Bokeh Flare)"]
    PRES["PP1 L0 Uber SurfacePresentPass\n(CA -> RCAS -> Exp*LocalExp -> Bloom+Dirt -> Vignette -> 32^3 LUT -> Grain -> BlueNoise Dither)"]
    TAA --> DOF --> MB --> RAD
    RAD --> LEXP & BLOOM & PRES
    LEXP & BLOOM --> PRES
  end
```

---

## 2. 现役基线与 GPU 能力/绑定预算账本

### 2.1 现役关键事实（已逐行核对源码）

- **VSM 基础设施**（[VsmCapabilities.ts](../../../engine/src/render/vsm/VsmCapabilities.ts)、[VsmResources.ts](../../../engine/src/render/vsm/VsmResources.ts)、[VsmAtlasRasterPass.ts](../../../engine/src/render/vsm/VsmAtlasRasterPass.ts)）：
  - 页尺寸 `VSM_PAGE_SIZE = 64`、边带 `VSM_BORDER = 4`，物理槽步长 `72 × 72 px`。
  - 物理深度图集 `atlasDepth`（`depth32float`）：`2048²`（`16 MiB`，`784` 槽）、`4096²`（`64 MiB`，**`3,136` 槽**，Desktop 默认）、`8192²`（`256 MiB`，`12,769` 槽）。
  - 已有惰性 `staticAtlasDepth` 与 `VsmGeometryRaster` 静态/动态分离光栅链（覆盖普通 Mesh、VG 簇、Alpha-Tested 材质与风场 WPO）。
- **光源与目录 ABI**（[LightDatabase.ts](../../../engine/src/gpu/LightDatabase.ts)、[FinalPixelAbi.ts](../../../engine/src/gpu/FinalPixelAbi.ts)）：
  - `PointLightRecord` 与 `SpotLightRecord` 均已具备 `flags`（`LIGHT_FLAG_CASTS_SHADOW`）与 `shadow_id` 字段；当前仅在 `GPULightCollection.build()` 第 700 行显式拒绝。
  - `FinalPixelLightingPublication` 已通过单个 `@group(1) @binding(2) lighting_directory` + `@group(1) @binding(9) lighting_ranges` 承载 `local_lookup`、`vsm_sampling_descriptors` 与 `filter_noise`，且 `lighting_ranges.segments` 尚有 `segments.x / z / w` 三个空槽。
- **接触阴影基线**（[BendScreenSpaceShadowsPass.ts](../../../engine/src/render/lighting/BendScreenSpaceShadowsPass.ts)、[bend_sss.ts](../../../engine/src/shaders/foliage/bend_sss.ts)）：
  - 已有忠实移植的 Apache-2.0 `BendSSS` 波前计算 Pass（64-lane LDS、`60` 样本、支持 `r8unorm` Tier-1 / `r32float` Core 回退），`projectLightForBendSss()` 已支持齐次 `w = 0`（方向光）与 `w = 1`（点/聚光灯），当前仅由 `GroundCoverPass` 与 `OpaqueDirectionalLightPass` 为太阳启用。
- **后处理与速度场基线**（[DisplayColorGrading.ts](../../../engine/src/render/surface/DisplayColorGrading.ts)、[BloomPass.ts](../../../engine/src/render/passes/BloomPass.ts)、[SurfacePresentPass.ts](../../../engine/src/render/surface/SurfacePresentPass.ts)、[FinalPixelAbi.ts](../../../engine/src/gpu/FinalPixelAbi.ts)）：
  - `DisplayColorGrading.ts` 已忠实移植 Filament `hdrColorAt` + `GT7ToneMapper` / `ACES` / `Neutral` / `Reinhard` 并烘焙至 `32³` 3D LUT（SDR `rgba8unorm` + HDR Display-P3 `rgba16float`），但 `RendererCore` 尚未暴露调色参数与 `.cube` LUT。
  - `NativeTemporalSeed` 已输出全分辨率 `rg32uint` 打包速度场（21-bit 有符号 `motion.x / y` + 22-bit 期望深度），提供 `TEMPORAL_SEED_CODEC_WGSL::unpack_temporal_seed()`。
  - `BloomPass.ts` 硬编码 `THRESHOLD=1.0, KNEE=2.5, CAP=5.2`；`SurfacePresentPass.ts` 硬编码 `bloomWeight=0.10` 且使用 16 槽 `paramBuffers` 字符串缓存。

### 2.2 WebGPU 2026 能力与 `NativeSurface` 绑定预算表

现役设备协商（[RendererCore.ts:2378-2389](../../../engine/src/render/pipeline/RendererCore.ts)）已请求 `maxSampledTexturesPerShaderStage = min(19, adapter.limits.maxSampledTexturesPerShaderStage)`、`texture-formats-tier1`、`subgroups`、`primitive-index`、`timestamp-query`。下表核对全功能开启时最宽 `NativeSurface` 着色器（Production Final Pixel + GI + AO + Weather + Canopy + **Local VSM** + **Local Contact Shadows**）的资源占用：

| 资源类别 | Group 0 (Geo) | Group 1 (Light) | Group 2 (MatPub) | Group 3 (MatTex) | 合计 / 协商上限 | 备注 |
| --- | :---: | :---: | :---: | :---: | :---: | --- |
| Sampled Textures | 1 (`visibility`) | **10** (`env×3`, `opaque_dir`, `ao`, `gi×3`, **`@b10 vsm_atlas_depth`**, **`@b26 local_contact_mask`**) | 0 | 2–6 (VT=2, Direct≤6) | **13–17 / 19**（VT 场景 13 ≤ 16 Core） | 较现役 9 槽仅增 `+2`；严格 16 槽低配设备自动限 5 材质纹理或降级关闭 Local Contact Mask |
| Samplers | 0 | 2 (`@b15 env`, **`@b16 vsm_atlas_sampler`**) | 0 | 1–2 | **3–4 / 16** | 复用现有 `@b16` |
| Storage Buffers | 7 (`geo`, `heap`, `inst`, `bank×4`, `+sssr`) | 5 (`@b0 lights`, `@b2 lighting_dir`, `@b3 local_data`, `@b24 weather_occ`, `@b25 canopy`) | 2 (`mat_pub`, `tiles`) | 0–1 (`vt_fb`) | **14–15 / 16** | **Local VSM `+0` Storage Buffer**（完全并入 `@b2 lighting_directory`） |
| Uniform Buffers | 2 (`settings`, `temporal_view`) | 5 (`@b1 local_p`, `@b4 view`, `@b9 lighting_ranges`, `@b12 sun`, `@b23 weather`) | 2 (`route`, `inputs`) | 0 | **9 / 12** | **Local VSM `+0` Uniform Buffer**（完全并入 `@b9 lighting_ranges`） |
| Storage Textures | 4 (`hdr`, `seed`, `id`, `resp`) | 0 | 0 | 0 | **4 / 8** | 无变化 |

> **关键约束验证**：在 Desktop Core 适配器上（NVIDIA / AMD / Intel / Apple Silicon 均支持 ≥ 19 sampled textures，且 Bistro VT 场景 Group 3 仅占 2–4 槽，全开仅 13–15 ≤ 16），`NativeSurface` 严格不触碰任何 WebGPU 限制；无新增 PSO 组合维度（未启用 Local VSM / Local Contact Shadows 时分别绑定 1×1 哑深度纹理与 1×1 白色哑掩码纹理，由 `lighting_ranges` 计数快速早退）。

---

## 3. 模块 `LV1` 详细设计：方案 A · Local Light VSM + Bistro 局部灯光实装

### 3.1 架构与物理页池共享策略

忠实对标 **Unreal Engine 5 `VirtualShadowMapArray`（Local Light 透视虚拟页表 + 静态/动态物理页缓存）**，在 EEngine 现有 `VsmResources` 之上建立统一的局部光源虚拟阴影生产链：

1. **物理深度图集共享与确定性分区（`+0 MiB` 额外 Atlas 显存）**：
   - 复用 `VsmResources.atlasDepth`（`depth32float`）及惰性 `staticAtlasDepth`（`depth32float`）。
   - 当场景无开启阴影的局部光源时（`activeLocalShadowFaces === 0`）：**A5 零开销**——Directional Sun 独占 `100%` `residentSlots`，Local VSM 不创建任何缓冲、不编码任何 Pass。
   - 当存在开启阴影的局部光源时，在 `VsmCapabilities` / `VsmResources` 中按确定性配额将物理槽 `[0 .. residentSlots)` 划分为两个零竞争区间：
     - `4096²`（Desktop 默认，`3,136` 槽）：Sun `[0 .. 2,112)`（67.3%），**Local `[2,112 .. 3,136)`（`1,024` 物理槽）**；
     - `2048²`（Bounded，`784` 槽）：Sun `[0 .. 512)`，**Local `[512 .. 784)`（`272` 物理槽）**；
     - `8192²`（Large，`12,769` 槽）：Sun `[0 .. 8,192)`，**Local `[8,192 .. 12,769)`（`4,577` 物理槽）**。
   - 配额切换（`0 ↔ >0`）时通过单次递增 `VsmResources` `projectionEpoch` 安全使被回收的尾部 Sun 槽失效，下一帧自动稳定缓存，绝不产生跨槽踩踏或未定义深度。

2. **虚拟页表结构（Spot 1 面透视 + Point 6 面 Cube）**：
   - 单面虚拟分辨率固定为 **`2048 × 2048`（`32 × 32` 个 `64 px` 虚拟页）**，带 **5 级 Mip 金字塔**：
     - `mip 0`: `32 × 32 = 1,024` 页（近景毫米级锐利阴影）
     - `mip 1`: `16 × 16 = 256` 页
     - `mip 2`: `8 × 8 = 64` 页
     - `mip 3`: `4 × 4 = 16` 页
     - `mip 4`: `2 × 2 = 4` 页（远景与溢出时的低成本粗粒度保底，每面仅占 4 槽）
     - 单面总虚拟页表项数：`1,024 + 256 + 64 + 16 + 4 = 1,364` 项（步长对齐至 `1,376` 项）。
   - **最大并发阴影面容量**：默认 Desktop 配额支持 **`MAX_LOCAL_VSM_FACES = 128` 虚拟面**（例如 16 盏 PointLight × 6 面 + 32 盏 SpotLight，或 21 盏 PointLight；由相机视锥可见性与距离/半径综合排序动态准入，超出视锥的灯面自动不分配）。
   - **显存占用（极轻）**：
     - `localPageTable`：`128 × 1,376 × 8 B = 1.34 MiB`；
     - `localSamplingDescriptors`：`128 × 1,376 × 16 B = 2.69 MiB`（仅上传当前帧活跃面的紧凑段至 `lighting_directory`）；
     - `localMetaTable`：`1,024 × 32 B = 32 KiB`（记录物理槽当前归属 `(faceId, mip, pageX, pageY, lastUsedFrame, staticVersion, dynamicDirty)`）；
     - `localRequestedPages` + `localPriority` + `localAllocation`：`~0.85 MiB`；
     - **Local VSM 总常驻缓冲显存仅 `~4.9 MiB`**，共享 `0 MiB` 额外深度图集！

3. **Reverse-Z 透视投影与 Cube 面无缝衔接**：
   - `SpotLight`：单面透视投影，`fovY = 2 * light.angle`，`near = max(light.near_clip_distance, 0.05)`，`far = light.distance`，采用与主相机一致的 **Reverse-Z**（`near → 1.0`, `far → 0.0`），充分利用 `depth32float` 尾数精度，彻底消除远处阴影痤疮（Shadow Acne）。
   - `PointLight`：6 个标准 `+X / -X / +Y / -Y / +Z / -Z` 立方体面，**每面 `fov = 90°` + 物理页 `4 px` Border 越界光栅化**（光栅投影扩展 `border / pageSize` 边距），确保 Cube 面交缝处 Castano-13 / Jimenez-14 滤波核采样平滑无裂纹！
   - `PointLight` / `SpotLight` GPU 记录：解除 `GPULightCollection.build()` 对局部光源 `shadow_id` 的旧拒绝，由 `LocalVsmDirector` 在每帧发布前将准入的局部阴影光源映射为连续 `localShadowLightIndex` 写入 `light._gpu_shadowmap_id`（未准入或关阴影者为 `-1 / flags=0`）。

### 3.2 四阶段 GPU 执行管线（全 GPU-Driven，0 回读）

1. **Stage 1 · `VsmLocalDemandPass`（接收者需求标记，Compute）**：
   - 输入：`sceneDepth`（Reverse-Z）、`local_data`（3D Cluster 列表，与 `NativeSurface` 共用）、`localVsmLightHeaders`、`localVsmFaceProjections`。
   - 对每个 `8×8` 屏幕块：由深度重建世界坐标 `worldPos` 与像素世界足迹 `pixelFootprint`，查当前像素所在的 3D Light Cluster（仅遍历真正覆盖该像素的局部光源，而非全局 `O(N)` 暴力循环！）。
   - 对每盏带 `LIGHT_FLAG_CASTS_SHADOW` 的局部光：
     - 判面（Spot 取面 0，Point 按主轴 `abs(L)` 取 `0..5`）；
     - 投影至该面 NDC `[0, 1]²`，结合光源距离与屏幕像素偏导数计算精确虚拟 Mip 级：`mip = clamp(floor(log2(projectedTexelFootprint)), 0, 4)`；
     - 采用与 `VSM_RECEIVER_AGGREGATION_WGSL` 一致的 Workgroup 128 槽哈希聚合，原子标记 `(face, mip, pageXY)` 的需求位并累加屏幕像素优先级权重（近景大权重优先于远景）。
2. **Stage 2 · `VsmLocalAllocatePass`（静态/动态缓存命中与 LRU 物理页分配，Compute）**：
   - 结合 `ShadowDirtyDomain`（追踪本帧移动/变形的动态实例世界包围盒与移动光源的 `transformVersion`）：
     - **静态光源 + 页内无脏动态实例 + 槽已驻留**：**缓存完全命中** → `0` 清除、`0` 光栅化！
     - **静态光源 + 仅动态实例进入/离开该页 + `staticAtlasDepth` 有效**：标为 `DYNAMIC_ONLY_DIRTY` → 仅执行 `restoreStatic` 拷贝静态深度，再只光栅动态实例！
     - **首次需求 / 光源移动 / 静态几何变化**：标为 `STATIC_AND_DYNAMIC_DIRTY` → 清除静态与动态页并完整光栅化。
   - **LRU 驱逐与溢出退化契约**：当本帧需求页数超过物理配额（如 `1,024` 槽）时，按优先级降序准入，优先驱逐 `lastUsedFrame` 最旧且本帧未请求的槽；若单帧瞬时需求仍超额，采样端自动沿 Mip 链向上回退至更粗的驻留 Mip（直至 `mip 4` 粗粒度保底），绝不出现整片漏光闪烁，并在 GPU 诊断计数器记录 `overflowCount`。
3. **Stage 3 · `VsmLocalAtlasRasterPass`（透视几何裁剪 + 复用 `VsmGeometryRaster`，Compute + Render）**：
   - **透视 Frustum + 脏页 Mask 剔除**：复用 `PreparedShadowGeometry`（同时包含普通 Mesh、VG 簇、Alpha-Tested 镂空材质与风场 WPO），以脏面视锥与脏页位图精确裁剪出最小三角形/簇集合；**稳态全缓存帧直接跳过光栅 Render Pass（`dirtyPageCount == 0` 间接绘制 `vertexCount = 0`）**。
   - **零新增光栅架构**：扩展 `VsmGeometryRaster` 支持通用 `mat4x4f clipFromWorld` 透视矩阵（现役 Sun 为正交矩阵，WGSL 顶点变换完全同构，只需增加透视深度写入与边带 Scissor 裁剪）。
   - 更新 `localMetaTable` 与 `localSamplingDescriptors`（将 `(slotX, slotY, status, mip)` 写入 `FinalPixelLightingPublication` 的 `localVsm` 扩展段）。
4. **Stage 4 · 消费端采样（`NativeSurface` + `NativeTransparent` + 可选 `W2 Froxel`）**：
   - 扩展 `FinalPixelLightingRanges`（`32 B → 48 B`，新增 `local_shadow: vec4u(headerWordOffset, headerCount, descriptorWordOffset, descriptorCount)`），全部数据仍驻留于单一 `@group(1) @binding(2) lighting_directory`！
   - `LocalVsmLightHeader`（`32 B` / 阴影灯）：`firstFaceIndex`, `faceCount (1|6)`, `nearPlane`, `farPlane`, `lightRadius`, `biasParams`, `contactShadowChannel (0..3|0xff)`, `flags`。
   - `LocalVsmFaceProjection`（`80 B` / 虚拟面）：`mat4x4f lightViewProj`（64 B）+ `vec4f invResolutionAndMipInfo`（16 B）。
   - 在 [native_local_lighting.ts](../../../engine/src/shaders/native/native_local_lighting.ts) 的 `native_local_accumulate()` 中：
     - 读取 `light.flags & LIGHT_FLAG_CASTS_SHADOW` 与 `light.shadow_id`；
     - 调用 `vsm_sample_local_shadow(shadow_id, worldPos, worldNormal, viewPos, pixel)`：支持 **法线偏移（Normal Offset Bias，按当前页世界纹素尺寸自适应缩放，杜绝透视痤疮与 Peter-Panning）**、**Mip 缺失自动回退至上级驻留 Mip**，以及与 Sun VSM 同源的 **Castano-13 稳定 PCF / Jimenez-14 物理 PCSS 软阴影**（半影半径按真实光源半径 `light.radius` 与遮挡距离物理计算：`penumbra = lightRadius * (dReceiver - dBlocker) / dBlocker`）。
     - 若开启 `W2 Froxel` 体积雾，可选调用廉价 1-tap `vsm_sample_local_shadow_point()` 为街灯/聚光灯自动产生真实体积光锥阴影遮挡！

### 3.3 Bistro 巴黎酒馆局部灯光实装

在 `examples/integrated/bistro-texture-compression/` 中新增 **Bistro 光照与时段预设（日间晴朗 / 黄金黄昏 / 巴黎夜景）** 与真实物理摆放的局部灯光群（遵循建筑实景灯具坐标）：
- 沿街法式铸铁吊灯与壁灯（`PointLight`，暖琥珀 `2700 K–3200 K`，`casts_shadow = true`，`radius = 0.08–0.14 m`）；
- 酒馆门廊与橱窗重点投射灯（`SpotLight`，`casts_shadow = true`，柔和半影圆锥）；
- 室内吧台与桌灯（高反差室内外光比，为 `PP1` Bloom 与 `PP2` Local Exposure 提供绝佳实战考场）；
- 在 `panel.ts` 中新增 **局部阴影控制面板**（开关、PCF/PCSS 模式切换、实时显示活跃阴影面数 / 驻留页数 / 本帧脏页光栅数 / 缓存命中率）。

---

## 4. 模块 `PP1` 详细设计：统一 `PostProcessStack` + L0 Uber Present + L1 物理泛光与光学镜头光晕

### 4.1 统一 `PostProcessSettings` 数据模型与生命周期

在 `engine/src/render/post/` 建立清晰的模块化目录，由 `Scene.postProcess: PostProcessSettings` 单一持有，零散接口全部收拢重构：

```ts
export interface PostProcessSettings {
  readonly colorGrading: ColorGradingSettings;     // L0: Filament 全量调色 + ToneMapper + .cube 3D LUT
  readonly filmFinish: FilmFinishSettings;         // L0: Vignette + CA + FilmGrain + Dither + RCAS
  readonly bloom: BloomSettings;                   // L1: Jimenez 13-tap + Scatter/Additive + LensDirt
  readonly lensFlare: LensFlareSettings;           // L1: 相机追踪光学散景鬼影 + 虹彩光环（默认零星芒）
  readonly localExposure: LocalExposureSettings;   // L3 (PP2): UE5 双边局部曝光 + 清晰度
  readonly depthOfField: DepthOfFieldSettings;     // L2 (PP3): UE5 Diaphragm DoF 物理薄透镜景深
  readonly motionBlur: MotionBlurSettings;         // L2 (PP3): McGuire 速度场运动模糊
}
```

- **A5 严格门控**：每个子块具备独立 `enabled` 开关与归一化校验；`FrameProgramLowering` 仅当对应效果激活且非全屏调试视图时才把节点写入 FrameGraph，关闭时 `0 Pass / 0 B`。
- **移除技术债**：彻底删除 `SurfacePresentPass.ts` 中 16 槽字符串键 `paramBuffers` 缓存与硬编码 `bloomWeight = 0.10` / `rcasSharpness = 0.2`，改用每帧零分配 `writeBuffer` 的固定 `128 B` `PresentUniforms` UBO（含 FrameIndex、输出尺寸、防双锐化后的 `rcasStrength`、Bloom/Dirt/Vignette/CA/Grain/LocalExposure 控制参数）。

### 4.2 L0 · 全量 Filament 调色 + `.cube` 3D LUT + AgX + Uber Present

1. **升级 [DisplayColorGrading.ts](../../../engine/src/render/surface/DisplayColorGrading.ts)（离线 CPU 烘焙至 `32³` 3D LUT，运行时 `0 ms` 增量）**：
   - 保持线性 Rec.2020 输入与 LogC3 Shaper（`linearToLogC`），完整开放 Filament `ColorGrading.cpp` 全管线：
     - **白平衡**：CAT16 `temperature`（`[-1, 1]`）与 `tint`（`[-1, 1]`）；
     - **ASC CDL**：`slope`、`offset`、`power`（RGB 独立控制）；
     - **Shadows / Midtones / Highlights（三段色轮 Lift-Gamma-Gain）**：带平滑过渡范围 `shadowStart/End`、`highlightStart/End`，忠实复现 Filament `colorGradingShadowsMidtonesHighlights()`；
     - **Channel Mixer**：3×3 RGB 通道混合矩阵；
     - **LogC Contrast / Vibrance / Saturation**；
     - **Tone Mapper 家族**：在已有 `GT7 ("engine")`、`ACES`、`Neutral`、`Reinhard` 基础上，忠实新增 **AgX**（Troy Sobotka / Blender 4 / Unreal AgX：Rec.2020→AgX Inset 矩阵 → Log2 Shaper `[-12.47393, 4.026069]` → 6 阶多项式 S 曲线 → Outset 矩阵 + 可选 Punchy Look，彻底根治高饱和霓虹灯/酒馆暖光高光偏黄发塑料问题！）；
     - **标准 Adobe `.cube` 3D LUT 解析器与四面体插值叠加**：新增 `CubeLutParser.ts`（支持 `LUT_3D_SIZE` 17/32/33/64、`DOMAIN_MIN/MAX`），在烘焙 `32³` `displayLut` 时直接通过四面体插值叠加至 ToneMapping 之后（或 LogC 之前，可配置 `lutSpace: "srgb" | "logc"`），**运行时采样 `0` 额外纹理、`0` 额外开销**！
   - 通过稳定数值指纹（Grade Fingerprint）惰性缓存 `32³` LUT，仅在调色参数或 `.cube` 资产变更时重建一次（单次 `< 1.5 ms` CPU，`128 KiB` SDR / `256 KiB` HDR）。
2. **Uber `SurfacePresentPass`（单一全屏 Render Pass，严格光学次序）**：
   - **Step 1 · Chromatic Aberration（径向光学色散）**：仅当 `caIntensity > 0` 时，按距屏幕中心半径平方 `r²` 对 R/G/B 执行 3–5 抽头光谱偏移采样（含边界安全钳位，零额外内存）；`caIntensity == 0` 严格 1-tap 早退。
   - **Step 2 · 智能防双锐化 RCAS**：若 FSR3 已内置 RCAS，自动抑制 Present RCAS（`effectiveRcas = 0`）避免过锐振铃；Native TAA 模式下按 `filmFinish.rcasSharpness`（默认 `0.2`，可调 `[0, 1]`）执行现有 FsrRcas 抗振铃锐化。
   - **Step 3 · Global Exposure × Local Exposure（预留 `PP2` 绑定槽，未开启时乘 `1.0`）**。
   - **Step 4 · Physical Bloom + Lens Dirt Composite**：
     - 支持 **Energy-Conserving Scatter 模式**（UE5 / Filament / Unity URP 物理默认：`hdr = mix(hdr, bloom, scatter)`，能量严格守恒、极亮光源不把暗部洗灰）与 **Additive 模式**（`hdr += bloom * intensity`）；
     - 支持可选 `lensDirtTexture`（绑定 1×1 黑色哑纹理保零 PSO 膨胀）：`hdr += bloom * dirtMask * lensDirtIntensity`，在酒馆街灯与太阳逆光处呈现逼真光学镀膜微尘质感。
   - **Step 5 · Physical Vignette（线性空间 `cos⁴` 自然光晕渐暗）**：支持 `intensity / smoothness / roundness / tint`，在线性空间、ToneMapping 之前施加，确保边缘压暗色彩自然且不产生灰黑脏边。
   - **Step 6 · `32³` 3D LUT 硬件三线性采样（Color Grading + ToneMap + `.cube` + OETF）**。
   - **Step 7 · Photographic Film Grain**：基于屏幕像素 + `frameIndex` 的蓝噪声/高质量哈希颗粒，按显示亮度响应曲线加权（暗部与中间调有细微胶片银盐质感，纯白高光自动衰减避免脏噪点）。
   - **Step 8 · Blue-Noise Triangular-PDF Dithering**：采用三角概率分布（Triangular PDF，两路独立蓝噪声相减 `[-1, +1] / 255.0`）消除 8-bit `bgra8unorm` Swapchain 在黄昏渐变天空与酒馆暗部走廊的色带断层（HDR 10-bit/16-bit 输出按位深自适应缩放）。

### 4.3 L1 · 物理泛光升级（Jimenez 2014 13-Tap）与光学镜头光晕

重构 [BloomPass.ts](../../../engine/src/render/passes/BloomPass.ts)（保持 `rgba16float` 半分辨率起始金字塔，最多 7–8 级 Mip 覆盖全屏大光晕）：
1. **Extract + Anti-Flicker 13-Tap Downsample（Jimenez SIGGRAPH 2014 *Next Generation Post Processing in Call of Duty: Advanced Warfare*）**：
   - 将当前 4-tap 可分离盒/高斯抽取升级为精确的 **13-tap 重叠双线性采样核**（5 个 2×2 局部子块加权：`0.5` 中心块 + `4 × 0.125` 角块）；
   - **Mip 0 启用 Karis Average（亮度倒数加权 `1 / (1 + luma)`）**：彻底根治 Bistro 金属高光、铁艺栏杆与远景窗户微弱 1 px 噪点在相机微移时引发的泛光闪烁（Firefly Flickering）！
   - 开放全量物理参数：`threshold`（软阈值，默认 `1.0`，设为 `0.0` 即物理全场景能量散射）、`knee`（软膝盖平滑过渡）、`maxLuminanceCap`（太阳盘等极端高能像素平滑软顶，保持色相不变）、`tint`（泛光染色）。
2. **Tent 3×3 Filter Upsample（渐进式宽半径扩散）**：
   - 逐级自底向上采用 `3×3` Tent 滤波器（权重 `[1, 2, 1; 2, 4, 2; 1, 2, 1] / 16`，半径由 `bloom.radius` 控制，支持 `0.5–1.5` 展宽），能量稳定且彻底消除方形块状伪影（Blockiness）。
3. **光学镜头光晕升级（去除人工五角/六芒星，忠实相机透镜鬼影）**：
   - 复用 Bloom Mip 1/2/3 高光金字塔（自带深度、云层、雾遮挡，`0` 额外场景渲染）；
   - 默认 `glareIntensity = 0`（关闭人工尖刺星芒，保留可选滑杆供用户自行开启），强化**多镜片光学对称鬼影（5–7 重不同焦距缩放与镀膜色散的柔和散景圆盘/光环）**与**边缘渐隐虹彩衍射光环（Halo）**，并加入屏幕边缘平滑淡出避免镜头边缘硬跳变。

---

## 5. 模块 `PP2` 详细设计：L3 屏幕空间接触阴影（多光源 BendSSS）+ L3 UE5 局部曝光与清晰度

### 5.1 L3 · 屏幕空间接触阴影（BendSSS 推广至 Directional + Hero Local Lights）

1. **架构提升与重定位**：
   - 将 [BendScreenSpaceShadowsPass.ts](../../../engine/src/render/lighting/BendScreenSpaceShadowsPass.ts) 与 [bend_sss.ts](../../../engine/src/shaders/foliage/bend_sss.ts) 提权为通用照明资产（置于 `engine/src/render/lighting/`，`foliage/` 仅做向后兼容导出或直接迁移消费者），彻底打破“只有植被草地才开接触阴影”的局限。
   - 调整 `Scene.contactShadows`（`ContactShadowSettings`）：
     - `enabled`: `"auto" | boolean`（默认 `"auto"`，在 Bistro 等室内外场景可显式设为 `true`）；
     - `maxLocalLights`: `0..4`（默认 `4`，设为 `0` 则仅跑太阳）；
     - `localMaxDistance`: 局部光接触阴影最大距离（默认 `18 m`，远距离平滑淡出交由 Local VSM 接管）；
     - `surfaceThickness`、`worldSpaceThickness`（可选物理米制厚度，避免近景桌面酒杯与远景柱子共用固定 NDC 厚度导致脱离伪影）、`shadowContrast`、`bilinearThreshold`。
2. **Hero Local Light 确定性筛选（纯 CPU，0 回读）**：
   - 每帧从通过视锥裁剪的活跃 `PointLight` / `SpotLight`（优先 `casts_shadow = true` 或显式开启 `contactShadow`）中，按评分 `score = (intensity * radiusAttenuation) / max(distToCamera², 0.25)` 选出最多 `N <= 4` 盏前景主灯，分配通道 `0..3` 并写入 `LocalVsmLightHeader.contactShadowChannel`（未开启 Local VSM 的灯亦可分配独立的轻量接触阴影头）。
3. **多通道波前计算（1 张 `rgba8unorm` 掩码，极速 LDS 复用）**：
   - **Sun 通道**：保持现有单通道 `r8unorm`（或 `r32float`）输出至 `OpaqueDirectionalLightPass` 与 `GroundCoverPass`（`~0.08–0.12 ms` @ 1080p）。
   - **Local 通道（`0..3` 盏主灯）**：复用同一 `BendSSS` 波前核，对每盏选中的 Hero Local Light 以 `projectLightForBendSss(vp, lightWorldPos, 1.0)` 生成透视极点波前列表（自带近裁剪面防翻转保护与光源到相机背向判定），输出合并至单张瞬态 `rgba8unorm` 纹理 `local_contact_shadow_mask`（1080p 仅 `1.98 MiB`；关闭或 `N = 0` 时 `0 Pass / 0 B`）。
   - **新增距离与物理厚度修正**：在波前核心中增加基于像素距光源屏幕/世界距离的平滑淡出（超出 `light.distance` 或超过 `localMaxDistance` 平滑归 `1.0`），并支持按深度线性导数自适应缩放 `surfaceThickness`，根治细椅子腿、铁艺栏杆、高脚杯的假浮空阴影。
   - **消费端零开销接入**：`NativeSurface` Group 1 `@binding(26)` 绑定 `local_contact_shadow_mask`（关闭时绑定 1×1 白色哑纹理），`native_local_accumulate()` 只需一次 `textureLoad(local_contact_shadow_mask, vec2i(pixel), 0)[channel]` 与 Local VSM 阴影取 `min(vsm_shadow, contact_shadow)`！

### 5.2 L3 · UE5 局部曝光与清晰度（Local Exposure / Clarity）

忠实复现 **Unreal Engine 5 `PostProcessLocalExposure.usf`（基于双边格网 / 局部拉普拉斯引导滤波的局部色调映射）**，彻底解决 Bistro 室内暗门廊看室外强阳光街道、或夜间亮街灯下阴影区细节丢失的难题，**绝不使用廉价全局 Gamma 提亮**：

1. **核心数学模型（Log2 亮度分解）**：
   - 输入：`reconstructedRadiance`（Linear Rec.2020，已乘 `adaptedExposure / preExposure` 得到当前全局曝光后线性亮度 $L(x, y)$）。
   - 转换至对数亮度域：$B(x, y) = \log_2(\max(L(x, y), 10^{-5}))$，相对于中性灰基准（`middleGrey = 0.18`，$\log_2(0.18) \approx -2.474$）得到相对曝光偏移 $\Delta E = B - \log_2(0.18)$。
   - **双边局部基底估计（Bilateral Grid / Guided Pyramid）**：
     - **Pass 1 · 构造 3D 双边格网（UE5 `LocalExposureBilateralGrid`）**：
       - 将全屏下采样并溅射（Splat）至一个极轻的 **3D 双边格网 `texture_3d<rg16float>`（典型尺寸 `64 × 36 × 32`：`XY` 空间 30 px/格 × `Z` 32 级对数亮度桶，显存仅 `288 KiB`！）**。
       - 每个体素存储 `(∑ logLum * weight, ∑ weight)`，采用 2×2×2 三线性溅射权重，单次 Compute Pass（`8×8` tile workgroup 共享原子/局部归约）仅 `~0.06 ms`。
     - **Pass 2 · 3D 可分离高斯模糊（X → Y → Z）**：
       - 在 `64 × 36 × 32` 3D 格网上执行极快的可分离平滑（`σ_spatial` 控制局部适应尺度、`σ_range` 控制边缘保持阈值防止光晕反转 Haloing！），三次 Compute 合计 `< 0.05 ms`。
     - **Pass 3 · 局部曝光与清晰度合成（直接融进 `SurfacePresentPass` 零额外全屏拷贝！）**：
       - 在 `SurfacePresentPass` 内，以 `(uv.x, uv.y, logLumBucket)` 对 3D 双边格网做 **1 次硬件三线性采样**，即可 O(1) 无迭代获得该像素**严格保边的局部基底对数亮度** $B_{\text{base}}(x, y)$！
       - **局部细节层**：$D(x, y) = B(x, y) - B_{\text{base}}(x, y)$；
       - **非对称基底压缩**（分别压高光与提暗部，严格保持中性灰不动）：
         $$B'_{\text{base}} = \begin{cases} B_{\text{base}} \cdot \text{highlightContrast} & \text{if } B_{\text{base}} > 0 \\ B_{\text{base}} \cdot \text{shadowContrast} & \text{if } B_{\text{base}} \le 0 \end{cases}$$
       - **清晰度微对比度增强（Clarity / Detail Strength）**：
         $$B_{\text{target}} = B'_{\text{base}} + D(x, y) \cdot \text{detailStrength}$$
       - **最终物理线性增益**（限幅防噪声放大）：
         $$g = 2^{\text{clamp}(B_{\text{target}} - B,\; \text{minGainEV},\; \text{maxGainEV})}, \quad \text{HDR}' = \text{HDR} \cdot g$$
       - **保色相细节**：对 RGB 统一乘标量增益 $g$（可选结合软高光去饱和护栏），完全不偏色、彻底零光晕反转（Zero Haloing around Bistro archway edges）！
2. **性能与显存优势**：
   - 相比传统 6 级全屏双边金字塔，**UE5 原生 3D Bilateral Grid** 仅需 **`288 KiB × 2 = 576 KiB`** 瞬态显存、1080p 全程 **`≤ 0.16 ms`**，且直接融入 `SurfacePresentPass`（仅占 1 个 `texture_3d<f32>` 绑定，0 额外全屏颜色拷贝），是当今实时渲染业界速度与防光晕画质的最优解！

---

## 6. 模块 `PP3` 详细设计：L2 物理光圈景深（Diaphragm DoF）+ L2 速度场运动模糊（McGuire）

### 6.1 L2 · 物理光圈景深（UE5 Diaphragm DoF / Abadie SIGGRAPH 2018）

严禁使用廉价全屏高斯模糊或单层散景。忠实复现 **UE5 *Diaphragm DoF*（Guillaume Abadie, SIGGRAPH 2018 *A Life of a Bokeh*）+ Jimenez (2014)** 的完整物理薄透镜分离散景管线：

1. **物理薄透镜弥散圆（Circle of Confusion, CoC）方程**：
   - 相机物理参数：`focalLengthMm`（如 `50 mm`）、`apertureFStop`（如 `f/2.0`）、`focusDistanceM`（支持手动对焦或自动对焦屏幕中心点）、`sensorHeightMm`（全画幅 `24 mm`）、`maxBokehRadiusPx`（限幅如 `24 px` @ 1080p）、`bladeCount`（光圈叶片数 `5..9` 或圆形 `0`）与 `bladeCurvature`。
   - 对每个像素线性视图深度 $Z$（由 Reverse-Z `sceneDepth` 精确反算）：
     $$\text{CoC}_{\text{signed}}(Z) = \frac{f^2}{N \cdot (S - f)} \cdot \frac{Z - S}{Z} \cdot \frac{\text{OutputHeight}}{H_{\text{sensor}}}$$
     其中 $f$ 为焦距（m）、$N$ 为光圈 F-Number、$S$ 为对焦距离（m）、$H_{\text{sensor}}$ 为画幅高度（m）。
     - $\text{CoC} < 0$：**前景（Near Field）**，虚化时必须向背景上层自然半透明外溢（Bleeding Over Sharp Focus）；
     - $\text{CoC} \approx 0$：**焦平面（In-Focus）**，必须保持 100% 全分辨率锐利无损耗；
     - $\text{CoC} > 0$：**背景（Far Field）**，虚化时绝不允许越过锐利前景边缘渗出（Zero Background Bleeding）。

2. **五阶段 Compute 管线（全 GPU，零伪影）**：
   - **Pass 1 · `DoF_SetupAndPrefilter`（输出半分辨率 `W/2 × H/2`）**：
     - 全分辨率读取 `reconstructedRadiance` 与对应 `sceneDepth`，计算每像素有符号 `CoC`；
     - 输出：
       - 全分辨率 `fullResCoC`（`r16float`，`3.96 MiB` @ 1080p，供精确焦面合成与防渗色使用）；
       - 半分辨率 `halfColor`（`rgba16float`，Karis 亮度倒数防闪烁加权 4-tap 降采样，彻底消除亮散景圆盘边缘闪烁）；
       - 半分辨率 `halfCoC`（`rg16float`：`.x = minNearCoC`, `.y = maxFarCoC`）。
   - **Pass 2 · `DoF_TileMax` & `DoF_TileDilate`（`16×16` 半分辨率 Tile）**：
     - `TileMax` 归约每个 Tile 的 `(minNearCoC, maxFarCoC, minDepth, maxDepth)`；
     - `TileDilate` 按最大前景散景半径将相邻 Tile 的最小前景 CoC 扩张传播（Dilate），使焦平面边界外的背景像素也能正确获知“有前景散景圆盘覆盖到这里”，并识别 **Fast-Path Tile 分类**：
       - **纯锐利 Tile（`abs(minNear) < 0.5 && maxFar < 0.5`）**：直接跳过散景 Gather，零开销直通！
       - **纯背景 Tile（`minNear >= -0.5`）**：仅跑背景 Gather，省一半计算！
   - **Pass 3 · `DoF_ScatterGather`（半分辨率分离近/远景多环多边形光圈 Gather）**：
     - 采用 **同心映射（Concentric Disk Mapping）+ 多边形光圈变形（Polygonal Diaphragm Distortion，支持 5–9 叶片与圆角曲率）** 的多环螺旋采样（`balanced`: 4 环 49-tap / `quality`: 5 环 73-tap，按 Tile 实际最大 CoC 动态选环数避免近焦浪费！）。
     - **背景层（Far Layer）**：对每个采样点 $i$ 施加严格深度比较权重 $w_{\text{far}, i} = \text{clamp}(\text{CoC}_i, 0, R) \cdot \text{step}(Z_{\text{center}} - \epsilon, Z_i)$（仅允许同深或更远背景贡献，**彻底消除锐利前景边缘光晕漏色**）；输出 `farBokeh`（`rgba16float`）。
     - **前景层（Near Layer）**：基于 Dilated Tile 的最大前景半径采样，按前景色 CoC 覆盖度累积半透明前景散景与覆盖 Alpha `nearAlpha`，输出 `nearBokeh`（`rgba16float`，RGB 预乘 + A 覆盖度）。
   - **Pass 4 · `DoF_PostFilter`（3×3 Tent 轻平滑，半分辨率）**：
     - 对 `farBokeh` 与 `nearBokeh` 施加极轻 `3×3` 盒/Tent 滤波，消除大半径下采样环的离散空隙（Under-sampling Gaps），让酒馆远处街灯散景呈现丝滑如真实玻璃镜头的光学圆斑（Cat's Eye / Polygonal Bokeh）。
   - **Pass 5 · `DoF_Recombine`（全分辨率输出至下一张 `rgba16float` HDR 目标）**：
     - 双线性采 `farBokeh`、`nearBokeh`，结合全分辨率 `fullResCoC`：
       1. 先按 `farBlend = smoothstep(0.5, 2.0, fullCoC)` 将锐利全分辨率像素与 `farBokeh` 融合；
       2. 再按前景半透明覆盖 `nearAlpha` 将 `nearBokeh` 覆盖于焦平面之上（实现真实镜头前景虚化自然越界遮挡锐利主体的电影效果）。

### 6.2 L2 · 速度场运动模糊（McGuire 2012/2014 完整三 Pass 管线）

忠实复现 **Morgan McGuire et al., HPG 2012 (*A Reconstruction Filter for Plausible Motion Blur*) + Guerrilla / McGuire 2014 (*Next Generation Post Processing* 变长中心对称扩展)**，零妥协完整实现：

1. **零额外几何开销的速度场复用**：
   - 直接消费 `NativeTemporalSeed` 现役输出的 `rg32uint` 纹理，调用 `TEMPORAL_SEED_CODEC_WGSL::unpack_temporal_seed()` 获取高精度（21-bit 有符号）每像素屏幕 UV 速度 $\vec{v}(x, y)$（同时覆盖相机旋转/平移与所有动态移动物体！）。
   - 物理快门换算：$\vec{v}_{\text{shutter}} = \vec{v}_{\text{frame}} \cdot \text{shutterAngleRatio} \cdot (\text{targetFps} / \max(\text{actualFps}, 1))$，并钳位至最大模糊半径 $K = \text{maxBlurRadiusPx}$（默认 `24 px` @ 1080p，按分辨率等比缩放）。
2. **三阶段 Compute 管线**：
   - **Pass 1 · `MotionBlur_TileMax`**：
     - 将屏幕划分为 $K \times K$（默认 `20 × 20 px`，1080p 仅 `96 × 54` 个 Tile）网格，采用两阶段可分离归约（先横向 `K×1` → 再纵向 `1×K`），输出每个 Tile 内的最大模长速度向量 `tileMax`（`rg16float`，`20 KiB`！）。
   - **Pass 2 · `MotionBlur_NeighborMax`**：
     - 对 `tileMax` 执行 `3×3` 邻域归约（按方向一致性与速度模长选取主控速度 $\vec{v}_N$），输出 `neighborMax`（`rg16float`，`20 KiB`），确保高速运动物体边缘向外自然延展模糊轨迹而不被 Tile 边界硬截断。
   - **Pass 3 · `MotionBlur_Gather`（深度感知中心对称变长采样重建）**：
     - **极速静态早退**：若当前 Tile 的 $\|\vec{v}_N\| < 0.5\text{ px}$，直接 1-tap 拷贝原色退出（静止画面或慢镜头耗时趋近 `0.05 ms`！）。
     - **对称双端采样（`S` 对，默认 `15` 抽头 = 中心 + 7 对对称样本；`quality` 23 抽头）**：
       - 结合 Interleaved Gradient Noise (IGN) 对采样偏移 $t \in [-1, +1]$ 施加时间/空间抖动（消除离散重影 Ghosting）；
       - 采用 **McGuire 2014 软深度比较函数** `softDepthCompare(zA, zB)`（基于 Reverse-Z 转换线性深度与柔和过渡带宽 `SOFT_Z_EXTENT = 0.1 m`）与 **Cone 覆盖核** `cone(dist, speed)` + `cylinder(dist, speed)`，显式区分三类物理贡献：
         1. **前景扫过背景**（$z_Y < z_X$ 且采样点 $Y$ 速度足以覆盖中心 $X$）；
         2. **背景位于前景后方被扫过**（$z_X < z_Y$ 且中心 $X$ 自身运动覆盖 $Y$）；
         3. **同深度相近运动表面相互融合**（`cylinder` 核）。
       - **中心权重补偿**：未命中移动物体的剩余权重自动归还中心锐利像素，彻底消除传统运动模糊中“静止建筑边缘被移动前景拉出黑/亮光晕”的经典伪影！

---

## 7. 全局 Cost Card（1920×1080 预算）与 Bistro 验收场景矩阵

### 7.1 1920×1080 GPU 耗时与显存总账（目标硬件口径：Desktop WebGPU 2026 / NVIDIA Turing+）

| 模块 / 效果 | A5 关闭状态 | 常驻显存 | 瞬态显存（1080p） | 稳态 GPU 耗时（1080p） | 最坏/全动态 GPU 耗时（1080p） |
| --- | :---: | :---: | :---: | :---: | :---: |
| **LV1 · Local Light VSM**（16 Point + 16 Spot 场景） | `0 Pass / 0 B` | `~4.9 MiB`（共享 `0 MiB` 深度 Atlas） | `~0.8 MiB` | **`≤ 0.35 ms`**（全缓存 `0` 脏页光栅） | **`≤ 1.40 ms`**（首帧/大规模动态移动重绘） |
| **PP1 · L0 Uber Present**（全量调色+`.cube`+CA+Vignette+Grain+Dither+RCAS） | 基础 Present 常驻 | `128–256 KiB` (`32³` LUT) + 可选 Dirt | `0 B` | **`≤ 0.28 ms`**（较现役增量 `≤ +0.10 ms`） | **`≤ 0.35 ms`**（CA + RCAS 全开） |
| **PP1 · L1 Physical Bloom + Lens Flare** | `0 Pass / 0 B` | `0 B` | `~5.4 MiB`（半分辨率 Mip 链） | **`≤ 0.32 ms`**（仅 Bloom） | **`≤ 0.48 ms`**（Bloom + 光学 Lens Flare） |
| **PP2 · L3 BendSSS Contact Shadows**（Sun + 4 Hero Local） | `0 Pass / 0 B` | `4 KiB` UBO | `1.98 MiB` (`rgba8`) + `1.98 MiB` (Sun `r8`) | **`≤ 0.42 ms`**（Sun 0.10 + 4 Local 0.32） | **`≤ 0.50 ms`** |
| **PP2 · L3 UE5 Local Exposure & Clarity**（3D Bilateral Grid） | `0 Pass / 0 B` | `0 B` | **`0.58 MiB`**（`64×36×32×2` `rg16float`） | **`≤ 0.18 ms`** | **`≤ 0.22 ms`** |
| **PP3 · L2 Diaphragm DoF**（Balanced 4 环 49-tap） | `0 Pass / 0 B` | `0 B` | `~14.2 MiB`（全 CoC + 半色/半散景×2 + 输出） | **`≤ 0.65 ms`**（部分 Tile 焦内早退） | **`≤ 1.10 ms`**（全屏大光圈 `f/1.4`） |
| **PP3 · L2 McGuire Motion Blur**（15-tap） | `0 Pass / 0 B` | `0 B` | `~8.0 MiB`（输出 HDR + `40 KiB` Tile） | **`≤ 0.08 ms`**（静止镜头 Tile 早退） | **`≤ 0.42 ms`**（高速甩镜全屏运动） |
| **全栈联合总计（Bistro 夜景全效果稳态）** | — | **`~5.2 MiB`** | **`~33 MiB`**（FrameGraph 别名复用后 **`≤ 22 MiB`**） | **`≤ 2.28 ms`**（占 60 FPS 仅 13.7%） | **`≤ 4.47 ms`** |

> **显存别名说明**：FrameGraph 按生命周期回收瞬态纹理——`DoF` 完成后其半分辨率散景缓冲立即释放并供后续 `Motion Blur` / `Bloom` / `Local Exposure` 物理别名复用，因此 1080p 峰值并发瞬态显存增量远低于各阶段求和。

### 7.2 Bistro 酒馆验收机位矩阵

所有四张卡在闭合验收时均在 `examples/integrated/bistro-texture-compression/`（1920×1080，含 `renderScale = 0.75` FSR3 与 `renderScale = 1.0` Native TAA 两种模式）导出以下对照实景并做真 GPU Timestamp 采证：

1. **机位 B1（夜晚主街街灯全景）**：验证 `LV1` 多盏 `PointLight` 6 面无缝阴影 + 静态页缓存命中率 `100%` + `PP1` Jimenez 13-tap 抗闪烁泛光与 AgX 暖灯不发黄塑料 + 光学散景鬼影。
2. **机位 B2（露天餐桌近景特写）**：验证 `LV1` PCSS 物理软阴影半影渐变 + `PP2` Hero Local Light BendSSS 桌面高脚杯/椅腿接触阴影 + `PP3` Diaphragm DoF 前景虚化自然覆盖焦面与远处街灯多边形光圈散景圆斑。
3. **机位 B3（暗门廊望向明亮阳光街道）**：验证 `PP2` UE5 3D Bilateral Grid Local Exposure 同时保住门廊暗部木纹与室外高光建筑细节、门框边缘**零光晕反转（Zero Haloing）**。
4. **机位 B4（高速绕柱/沿街甩镜动态帧）**：验证 `LV1` 移动光源/动态物体的局部脏页增量重绘 + `PP3` McGuire 运动模糊沿正确速度方向平滑拖尾、静止前景柱体无背景渗色伪影。

---

## 8. 业界 AAA 权威参考与完整算法方程映射

本工作线遵循个人学习引擎「极致效能 × AAA 画质、拒绝玩具简化」原则，核心算法均严格对照以下业界顶会论文与 AAA 商业/开源引擎生产实现，用原生 WebGPU WGSL + TypeScript 严谨重写实现：

| 模块 | 算法子系统 | 对标 AAA 权威来源 | 必须完整保留的核心算法机制（严禁简化） |
| --- | --- | --- | --- |
| **LV1** | Local Light VSM | Unreal Engine 5 *Virtual Shadow Maps*（SIGGRAPH 2021 *Advances in Real-Time Rendering* — Andrew Lauritzen / Matt Pettineo / Wright） | 6-face Cube + 1-face Perspective 虚拟页表（`32×32` + 5 级 Mip）、接收者屏幕足迹选 Mip、物理页静态/动态双层缓存、LRU 驱逐与粗 Mip 保底、透视自适应 Normal Offset Bias、Castano-13 PCF / Jimenez-14 PCSS |
| **PP1** | Color Grading & AgX | Google Filament `ColorGrading.cpp` + Troy Sobotka / Blender 4 / UE5 *AgX* + Adobe `.cube` 规范 | CAT16 白平衡、ASC CDL、三段 Shadows/Midtones/Highlights、Channel Mixer、LogC3 Contrast、AgX Inset/Outset 6 阶多项式、`.cube` 四面体插值烘焙至 `32³` 3D LUT |
| **PP1** | Physical Bloom & Flare | Jorge Jimenez, SIGGRAPH 2014 *Next Generation Post Processing in Call of Duty: Advanced Warfare* + UE5 Bloom/LensFlare | 13-tap 重叠抗闪烁降采样、Mip 0 Karis Average、3×3 Tent 上采样、能量守恒 Scatter / Additive 双模式、Lens Dirt 调制、无人工星芒多镜片色散鬼影与光环 |
| **PP2** | Screen-Space Contact Shadows | Bend Studio *BendSSS*（`bend_sss_cpu.h` / `bend_sss_gpu.h`，Apache-2.0，仓内已迁）+ UE5 Local Contact Shadows | 极点波前分发（64-lane LDS 深度复用）、同时支持方向光（`w = 0`）与透视点/聚光灯（`w = 1`）、距离平滑淡出与深度线性自适应厚度 |
| **PP2** | Local Exposure & Clarity | Unreal Engine 5 `PostProcessLocalExposure.usf`（Chen et al. SIGGRAPH 2007 *Real-Time Edge-Aware Image Processing with the Bilateral Grid*） | `64×36×32` 3D 双边格网对数亮度溅射、3D 可分离高斯滤波、O(1) 三线性保边基底估计、非对称高光/暗部压缩与高频细节 Clarity 增益、零光晕反转 |
| **PP3** | Diaphragm Depth of Field | Guillaume Abadie, SIGGRAPH 2018 *A Life of a Bokeh*（UE5 Diaphragm DoF）+ Jimenez 2014 | 物理薄透镜有符号 CoC 方程、Karis 预滤波、TileMax + 前景半径 TileDilate、纯锐利 Tile 早退、多边形光圈同心多环 Gather、前/背景严格分离防渗色、全分辨率焦面无损合成 |
| **PP3** | Velocity Motion Blur | Morgan McGuire et al., HPG 2012 *A Reconstruction Filter for Plausible Motion Blur* + Guerrilla/McGuire 2014 | 复用 `NativeTemporalSeed` 速度场、可分离 `TileMax` + 3×3 `NeighborMax`、静态 Tile 早退、IGN 抖动对称变长采样、软深度比较 + Cone/Cylinder 三分类加权 + 中心权重补偿 |
