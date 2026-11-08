---
id: transparency-weather-integrated-review-2026-11-07
state: history
---

# EEngine — Transparency × Weather / Physical Environment
## GPU-Driven 透明与物理天气联合渲染主链：源码级架构、方案裁决、GPU 成本模型与实施设计

> **文档状态**：可供下一步实施前评审的 **Integrated Design v1.0 / 2026-11-07**；不是代码已实施声明，也不是 GPU 实测性能报告。  
> **关联项目**：https://github.com/bigbigbig2/EEngine （GitHub `master`；2026-11-07 审查时树 SHA `d2eea8e3b4dd78f1c2490d0d0749f413c3c08e90`；**这是 Git Tree SHA，不要当作 Commit SHA**）。  
> **决策权威**：用户上传的《EEngine — Weather-Driven Physical Environment Renderer / D-001～D-024》为已经冻结的天气高层约束；《Module A / Weather & Cloud Core v0.1》是**待细化的候选算法设计**，不能误称已经确定并验证。  
> **新内容**：针对当前未完成的 `Alpha Blend Transparency` 形成专门设计，并与原 D-021/D-024 的 `Environment Optical Transport / Final HDR / FSR3` 正式连接。原 D-021 曾允许透明实施后置；**现在用户已明确选择透明与天气联合推进，因此仅调整实施时序，不修改 D-021 的架构边界**。  
> **不包含**：代替用户修改仓库、编写完整 WGSL 代码或声称经过实机跑分；不顺手实施 Water、KHR_materials_transmission、GPU Particles、Point/Spot Shadows、SkinnedMesh 或 Surfel GI。  
> **实施哲学**：一个新的完整生产路径，删除被替换的旧成像输出，不造第二个 Renderer、第二个 Temporal 框架、不依赖旧 Inspector；大单元完成后集中验证，不以每步重测试阻塞开发。

---

## 0. 最终结论、决策级别和核心取舍

**联合主链定位：** `Opaque VB / Native Surface → SSSR → Environment Baseline → GPU-Driven Transparent Surface → Transparent Composite → EnvironmentResolvedHDR + FinalTemporalFacts → Existing FSR3 → Post`。这些是**语义生产/消费**，并不强制每个箭头成为一个独立全屏 Pass，也不要求透明渲染必须等 Opaque Baseline 合成完毕后才能编码；无数据依赖时 FrameGraph 可以提前记录透明工作。

**透明算法裁决（本设计的工程建议，尚未经过用户实测验收）**：

- **主候选：GPU-Driven Forward Transparency + Weighted Blended OIT（WBOIT）**。透明三角形经过与主链共享的 Geometry/Material Publication，在独立透明 raster route 中以**硬件深度测试、关闭深度写入、两张混合目标**进行无序累积；透明解析（resolve）合成到已经完成 Environment 的背景颜色中。它避免为大量 Meshlet/材质 Route 做难以在 WebGPU 核心 API 下实现的全局严格绘制排序。
- **它不是“严格正确 glTF BLEND”**：glTF BLEND 的语义是 Porter-Duff `source-over`，而 WBOIT 的多层颜色与深度顺序是近似；单层透明可以匹配该规则，多层交错/高不透明度彩色表面会偏离。必须保留**视觉质量闸门**；如果关键资产需要严格层次保真且 WBOIT 明显失败，则在实施前**整体改选**传统排序透明方案，不在运行时常驻两条可互换通用透明链。
- **Transmission/Refraction 不是 WBOIT 的另一个参数**：`KHR_materials_transmission` 以及折射玻璃、水面、水体吸收散射，应留给今后的专属物理界面及背景采样/传输路径。当前 `transmission_factor > 0` 的拒绝语义保留，不以 WBOIT 冒充透射已实现。
- **天气约束不改**：D-001～D-024 仍权威；BSM 仅候选；Cloud/Fog 仍是独立专业生产者；Surfel GI 永远可选；仅 Sky/Atmosphere 的旧成像终点替换，不是全部重写大气数学。

**冻结的联合架构**：①不透明/透明几何消费域不同；②世界环境的光学与灯光权威唯一；③透明像素使用“相机→透明深度”的环境传输；④最终只有一个 HDR + Temporal 交接；⑤无透明不做透明工作、无云不做云工作。**WBOIT 的具体权重和辅助缓冲格式**属于实现候选，不能因为写在本文就当作已证明的最优值。

## 1. 范围、非目标、能力验收口径

### 1.1 本次必须闭合

1. glTF `OPAQUE` / `MASK` / `BLEND` 分类清晰：前二者继续现有 VB/Surface；BLEND 进入真实透明 Raster + Shading + Composite，并从不透明赢家集合中排除。
2. 几何资源、材质编译、纹理/虚拟纹理路由、实例变换、GPU LOD/驻留身份都来自现有主链；不能给透明建立另一套 Scene Truth 或不受几何驻留控制的裸 Mesh 缓存。
3. 透明支持基础 Unlit/PBR、基色 alpha、法线/切线、Double-Sided、局部光、Sun/Sky IBL、正常 Reverse-Z 测试、合理的 Motion/Reactive；不保证复杂多层玻璃的物理透射。
4. World Weather State、Atmosphere、Cloud、Fog/Local Media/可选 Volumetric Lighting 仍按原 D-001～D-024 设计；与透明通过 `EnvironmentOpticalTransport(0,z)` 和一致的 Environment Lighting 契约连接。
5. `EnvironmentResolvedHDR` 和 `FinalTemporalFacts` 同时反映透明、云雾以及不透明内容，并进入**已有** FSR3；低成本/无透明配置不付透明附加 GPU 工作。
6. 透明与云雾组合真实可用：多云天空前的透明树脂板、晨雾中的透明物体、近处透明物体与远处云的正确前后关系、动态透明与运动相机时的稳定性。

### 1.2 明确不随本项目打包

复杂介质/固体薄厚玻璃折射、彩色 Beer-Lambert 玻璃吸收、多层精确透明 K-buffer、屏幕空间物理水、海面波浪、GPU 粒子模拟、雨雪粒子、Local Specular Probe、Skinned 动态骨骼、Point/Spot Shadows、通用 Decal 框架、完整 Weather CFD；它们未来消费本次确立的契约，不成为首个联合项目的启动前置条件。

### 1.3 状态区分

- **源码事实**：能在当前 `master` 生产代码中定位到并被调用的实现。
- **已冻结架构**：用户 D-001～D-024 的选择及本次联合边界，不是代码现状。
- **新工程建议**：本次推荐的 WBOIT、GPU Work Route 等待实施/实测，不是源码事实或已经批准的算法验收。
- **理论成本**：像素、字节、Fragments、工作数的计算；不得用其编造毫秒或 FPS。

---

## 2. 当前 EEngine 源码真值地图（直接对应修改位置）

| 源码入口 | 已确认的事实 | 联合项目中的处理 |
|---|---|---|
| [`engine/src/gpu/GpuRenderWorld.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GpuRenderWorld.ts) | `transparentInstanceCount`、`transparentLitReceiverCount`、`materialClassificationFlags()`；BLEND 会变成 `GPU_INSTANCE_FLAGS.Transparent` | 保留 Scene 唯一实例/材质身份；用已分类信息作为是否需要透明产品的静态事实，不产生 CPU 可见 Draw List |
| [`engine/src/shaders/native_raster_partitions.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/shaders/native_raster_partitions.ts) | 当前 `if (record.packed_raster_flags & Transparent) return 0xffffffffu` | 核心断点：明确把透明 Work 路由到透明消费者，不再直接丢弃；Opaque 队列不得混入 BLEND |
| [`engine/src/render/surface/NativeRasterWorkPartitions.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/surface/NativeRasterWorkPartitions.ts) | O(W) RasterWork 分桶、GPU index/indirect、按 Raster Class 的 Draw；其模型不需要 CPU 逐实例 Draw | 将透明路由纳入**同一次或可复用的 Work 分类**；不复制整个 Hierarchy Traversal；尽量共享基础 Queues/Meta |
| [`engine/src/render/HierarchicalWorkGenerator.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/HierarchicalWorkGenerator.ts) + [`MeshletWorkCandidate.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/MeshletWorkCandidate.ts) | GPU Hierarchy/LOD、MeshletWork 生成及间接准备 | 透明继续依附同一 Product、Residency、Work Generation；核对透明是否应使用独立 HZB Receiver 策略，防止半透明错误地当作不透明遮挡者 |
| [`engine/src/render/MeshletBucketRaster.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/MeshletBucketRaster.ts) + [`NativeVisibilityPass.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/surface/NativeVisibilityPass.ts) | Opaque/MASK 硬件光栅写 `r32uint` VisibilityKey 和 Reverse-Z Depth；可直接解码三角形与实例属性 | **只复用几何解码与顶点 Work 生成源码**，透明不生成赢家 VisibilityKey，不做二次 Dense Surface 重建 |
| [`engine/src/shaders/native_material.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/shaders/native_material.ts) | `lowerNativeMaterial` 输出 WGSL material evaluation；依赖外部提供 `native_material_sample_N` 的 UV/梯度及材质常量 | 同一个 AppearanceGraph lowering 生成透明 **fragment** evaluator；导数在 Fragment 中显式计算，避免复制材质 DSL 或临时替代纹理路由 |
| [`engine/src/shaders/native_surface.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/shaders/native_surface.ts) | NativeSurface 是 Compute Winner Shading；Material/BRDF、环境采样、PBR、AO/VSM 有成熟表达 | 复用着色**函数与 BRDF/光照语义**，不直接复用依赖 `r32uint visibility` 的 Dense Shader 主体 |
| [`engine/src/gpu/GpuNativeMaterialScene.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GpuNativeMaterialScene.ts) + [`GpuNativeMaterialPublication.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GpuNativeMaterialPublication.ts) | Pipeline/Graph、BindingSet、材质常量和资源拥有独立出版生命周期 | 扩展一个透明 Raster Material 变体/route，依附现有不可变 Publication；不得另建贴图/Material Registry |
| [`engine/src/material/CanonicalMaterial.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/material/CanonicalMaterial.ts) | 可区分 `coverage='transparent'`；`transmission_factor > 0` 明确拒绝 | 不改写 BLEND 为 OPAQUE；也不删除 Transmission 拒绝冒充支持玻璃 |
| [`engine/src/loaders/gltf/gltfMaterials.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/loaders/gltf/gltfMaterials.ts) | `BLEND` 已转换为 Transparent，`MASK` Alpha Cutoff 与 `KHR_materials_transmission` 拒绝均可定位 | 资产入口语义基本可复用；真正缺的是 GPU consumer |
| [`engine/src/render/lighting/LocalLightWorkGenerator.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/lighting/LocalLightWorkGenerator.ts) | 光源 bounds → 屏幕占用 → work list → opaque Surface；`LocalLightWork`依赖当前赢家 Visibility/Depth | **透明不能直接复用由 Opaque 深度决定的局部受光点列表**。需共享 LightDatabase 与前段候选生成，透明基于自身 fragment depth 查询有效灯光 |
| [`engine/src/gpu/LightDatabase.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/LightDatabase.ts) | Point/Spot 光源数据存在；Authored Shadow Reference 仍被主动拒绝，Physical Sun VSM 为现有正式阴影 | 透明直接光可用；不得承诺已有 Point/Spot 阴影；Sun VSM 采样要确认页对透明 Receiver 的有效覆盖 |
| [`engine/src/render/program/FrameProgram.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgram.ts) | 当前 stage `visibility → surface → sssr → physical-sky/aerial → temporal/fsr3`，没有透明产品 | 新增少数按需 Products / Stages，不做通用插件节点图；透明/云雾禁用时拓扑裁剪 |
| [`engine/src/render/program/FrameProgramLowering.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgramLowering.ts) | 已接 Opaque、SSSR、PhysicalSky/Aerial、AuthoredSky、FSR3 | **一次重定最终 HDR 成像权威**；先保证 Opaque+Weather/Cloud/Fog Baseline，再合成透明；替换旧 Sky+Aerial 的最终双重着色路径 |
| [`engine/src/render/environment/PhysicalEnvironmentRuntime.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/environment/PhysicalEnvironmentRuntime.ts) | Atmosphere LUT / Sky IBL 与 World 的 staging/commit；探针位置参与 IBL 更新键 | 保留 LUT 数值与生命周期；按 D-023 选择正确 View Scope，而非 First View 一把写全 World |
| [`engine/src/gpu/GPUVolumetrics.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GPUVolumetrics.ts) | 只有局部参与介质记录打包/上传，而非完整 Fog 成像 | 归 Physical Environment；不把 WBOIT 当作体积 Fog，也不让粒子渲染与光学介质重复计贡献 |
| [`engine/src/render/temporal/NativeTemporalSeed.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/temporal/NativeTemporalSeed.ts) + [`Fsr3UpscalerRuntime.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts) | 早期 Surface Motion/Identity 与最终 FSR3 已接；当前透明合成信息不在最终输入中；FSR3 有默认 Transparency Mask | 给最终合成添加实际 Reactive/Transparency/Validity 证据，**复用** FSR3/History 而非新建 TAA |

**关键限制**：此次只读 GitHub 生产源码；没有编译、运行、采集 GPU Timestamp。上面“成熟表达/可复用”只表示源码结构与所有权可复用，真正迁移需要 WGSL Layout、采样、资源数/限制审查，不能当作“一行 import 即可”。

---

## 3. 成熟开源方案对比与本项目裁决

| 方案与来源 | 对 EEngine 的优势 | 风险和固定成本 | 本设计处理 |
|---|---|---|---|
| **传统排序 Alpha Over**：Filament / Khronos glTF | 单层以及可排序的多物体 `source-over` 直观、色彩可控；无需额外 OIT MRT | GPU Meshlet/多 Program 的严格深度绘制顺序难以在 WebGPU 核心 API 里维持；透明相交、自相交仍无全局正确排序；固定 draw 路由与排序层可能爆炸 | **对照基准**；若 WBOIT 画质不达标，实施时整体改选，不做永远常驻双通用算法 |
| **Weighted Blended OIT**：McGuire/Bavoil；Diligent Engine Tutorial29 | 不依赖 Draw 顺序、流式写 Blend MRT、显存有界；与现有 GPU Work 分类匹配 | 近似颜色深度排序，高 alpha 彩色玻璃不理想；多 MRT、Fragment Overdraw/Blend 带宽上涨 | **首选候选**，以实景质量和 GPU 账本通过为最终选型闸门 |
| **A-buffer / Per-Pixel Linked List**：WebGPU Samples | 保存每像素片元和深度，精确合成更有潜力 | Atomic 和随机链表访问，片元容量不可预测/溢出，节点显存与同步增加，复杂透明可极贵 | **不作为本次正式实现** |
| **Layered OIT**：Diligent Engine 教程 | 可能改进多层透射和顺序问题 | 更多层级/缓存/过滤路径，成本高于首个通用透明域需要 | 保留研究参考，不预建层级结构 |
| **Stochastic Alpha + TAA** | 可让几何呈现一定随机覆盖 | 噪声、时域拖影/振烁、与云雾历史和 FSR3 耦合 | 不作为普通 BLEND 主算法 |

**非常重要的标准区别**：`alphaMode=BLEND` 是覆盖率式 alpha 混合；`KHR_materials_transmission` 是实体表面的物理透射，规范明确二者正交。在本项目里可获得“半透明 Alpha Blend”，但**不能宣称已实现真实折射玻璃**。

**来源与可复用范围**：

- glTF 2.0 Alpha / Double-Sided：<https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html>。
- glTF KHR_materials_transmission：<https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_materials_transmission/README.md>。
- McGuire & Bavoil *Weighted Blended Order-Independent Transparency*：<https://jcgt.org/published/0002/02/09/>。
- Diligent Engine Tutorial29 对比不同 OIT：<https://diligentgraphics.github.io/docs/d0/d40/DiligentSamples_Tutorials_Tutorial29_OIT_readme.html>。
- Filament 排序透明与双面处理参考：<https://google.github.io/filament/main/materials.html>。
- WebGPU A-Buffer 样例：<https://webgpu.github.io/webgpu-samples/?sample=a-buffer>。
- WebGPU blending / texture formats：<https://www.w3.org/TR/webgpu/>。
- AMD FSR3 Reactive 和 Transparency & Composition 指南：<https://gpuopen.com/manuals/fsr_sdk/techniques/super-resolution-upscaler/>。

**移植规则**：借鉴算法和生产消费边界，而不是把 OpenGL 的 FBO/`glBlendFunci`、Diligent 的 RHI 层或 WebGPU 示例样例引擎整体照搬进 EEngine。逐份核对第三方许可证，必要时在 NOTICE 中标注。

---

## 4. 联合 GPU 渲染主链：明确两个颜色产品的关系

```mermaid
flowchart TD
    S["Scene Material / Geometry / Weather State"] --> P["World Publications"]
    P --> M["Shared GPU Hierarchy/LOD/Meshlet Work"]
    M --> W["One GPU Classification → Opaque + Transparent Work"]
    W --> O["Opaque VB/Depth + Native Surface"]
    W --> TR["Transparent Forward Raster + WBOIT MRT"]
    O --> SSR["SSSR Opaque HDR"]
    P --> L["Physical/Authored Sky Lighting + Cloud Solar Transport"]
    L --> O
    L --> TR
    P --> OPT["Atmosphere/Cloud/Fog Optical Transport"]
    OPT --> BG["Environment Baseline (Opaque/Sky/Media HDR)"]
    SSR --> BG
    OPT --> TR
    TR --> CO["Transparent Resolve / Weighted Composite"]
    BG --> CO
    CO --> HDR["EnvironmentResolvedHDR + FinalTemporalFacts"]
    HDR --> F["Existing FSR3 / Exposure / Bloom / Present"]
```

**图中连接注意**：`Transparent Forward` 不必依赖 `Environment Baseline` 已写好的颜色图，它只需要 **Fragment Shading + MediaToDepth**；因此在 GPU 图中透明片元累积工作可以在 Background 完成之前录制。**但是最终 Transparent Resolve 必须拿到已包含天空云雾的 Background HDR**。`CloudSolarTransport`、`CloudSkyLighting` 的存在不应依赖本帧最终 HDR，避免循环。

### 4.1 以精确语义冻结的逻辑产品

| 产品 | 数据语义 / 域 | 生产者 | 消费者 | 物理资源义务 |
|---|---|---|---|---|
| `OpaqueSurfaceRadiance` | 内部分辨率 Working Linear、Pre-Exposed | Native Surface / SSSR | Environment Baseline | 复用现有 |
| `OpaqueGeometryDepth` | Reverse-Z 不透明深度，**只由 Opaque/MASK 写入** | Visibility | Cloud/Fog/Transparent/SSSR | 复用现有 |
| `TransparentMeshletWork` | GPU Work 记录索引与关联 Source/Material 身份，不是 CPU Draw List | Work Partition | Transparent Raster | 空时无工作/无有效队列 |
| `TransparentMaterialRoutes` | 不可变 Program + BindingSet + 双面状态 +资源版本 | Native Material Publication | Transparent Raster | 不复制纹理银行/材质表 |
| `EnvironmentLighting` | 太阳直射 + 明确来源 Sky/IBL | Atmosphere/Cloud/LightDatabase | Surface / Transparent / SSSR | 各模块不重复生成同一太阳/天空 |
| `MediaToDepth(ray,z)` | 到片元深度的 `(L(0,z),T(0,z))`，包含正确重叠介质 | Environment Optical Transport | Transparent Raster | 逻辑查询；可为函数/小缓存，不强制整套 Froxel |
| `EnvironmentBaselineHDR` | 完成天空、Cloud、Fog 及不透明 HDR 的背景光学成像 | Unified Environment Resolve 的 Baseline 部分 | Transparent Composite / Final HDR | 可与最终输出别名/合并，不能和旧 Aerial 重复 |
| `TransparentAccum` | Σ 透明片元加权预乘辐射 / Σ 权重 | Transparent Forward | Transparent Resolve | 默认 `RGBA16Float` 临时目标候选 |
| `TransparentRevealage` | Π(1−α)，**无量纲** | Transparent Forward | Transparent Resolve | 默认 `R16Float` 临时目标候选 |
| `TransparentTemporalEvidence` | 覆盖、响应、运动近似/有效性 | Transparent Raster/Resolve | Final Temporal Facts | 优先复用现有响应图；仅按需附加证据 |
| `EnvironmentResolvedHDR` | **唯一最终内部 HDR**，含透明、Atmosphere、Cloud、Fog | Environment/Transparency Final Composition | FSR3 / Post | 每 View 一份最终语义 |
| `FinalTemporalFacts` | 与最终 HDR 对应的运动、身份有效性、Reactive/Transparency | Surface + Environment + Transparency | FSR3 | 不重复建场景级 TAA |

### 4.2 需要遵守的三个“不重复”

- **不重复几何**：透明不再独立造 CPU Mesh、全量顶点缓存、另一套 Geometry Page Streaming；MeshletWork 从同一个当前 Frame Geometry 发布中消费。
- **不重复天气**：Transparent 不再实现第二份云/雾，而调用统一 `MediaToDepth` 的同源光学信息。
- **不重复 HDR/FSR3**：旧 `PhysicalSkyPass → AerialPerspectivePass` 的**最终成像职责**被新的统一 Environment Resolve 接管；可以复用 LUT、散射计算函数，不让两个 HDR 都继续在生产帧作用。

---

## 5. Transparent Geometry / Work：保持真正 GPU-Driven

### 5.1 从源模型到透明工作

```text
Model / Scene / Material
  └─ CanonicalMaterial.coverage = transparent
      └─ GPU_INSTANCE_FLAGS.Transparent
          └─ GPU Hierarchy / LOD / Meshlet Work (same source, same residency)
              └─ GPU classification / compact
                    ├─ Opaque/MASK raster queues → Visibility Key / Depth
                    └─ Transparent raster queues → Forward + OIT MRT
```

**首选改法**：在生成 `MeshletWork` 后，重整当前 `NativeRasterWorkPartitions` 的分类写出，让其同源处理 Opaque 与 Transparent **两个消费者目录**。不能先丢掉透明 Work，再跑一遍完整 Hierarchy 去找透明物体。数据可共享 GeometryArena、metadata、frameInstances 与 Vertex Payload；透明工作仅保留对原 Work 的索引和必要的间接计数。

**是否能对所有透明 Geometry 使用原来的 Virtual Geometry LOD/Cluster**，必须按现有 cook 实际属性和运行时 work 选择核实。特别是透明细薄片与连续半透明表面，LOD 聚合可能改变叠层片元数量或覆盖率；不能仅由于 meshlet 顶点位置相同就认为所有 alpha 分布都被保持。

### 5.2 GPU 分桶原则

- 将 `GPU_INSTANCE_FLAGS.Transparent` 作为**GPU 路由条件**，避免所有透明对象被 `native_raster_partitions.ts` 丢掉。
- 透明对 GPU Depth 作 **read/test only**：EEngine Reverse-Z 标准下，片元在 Opaque 前方才能通过；**禁止透明写主 Depth，也禁止进入 Opaque Visibility winner**。Depth Compare 需和当前 Reverse-Z 精度、边界规则一致。
- 不把透明表面放进 Opaque HZB 作为后续其他物体的几何遮挡者；可以利用 Opaque HZB 保守剔除完全处于不透明几何后方的透明物体，但必须确认覆盖/版本和近裁面语义。
- WBOIT 的正确应用不要求透明之间相互排序；因此分桶最重要的 Key 是 `(Program, BindingSet, Cull/DoubleSide, GeometrySource/ABI)`，不是“深度分段 × Material”组合。
- 保持当前 `drawIndirect`/GPU 计数资源风格和有界队列。`drawIndirect` 的 CPU 编码数量应与**实际发布的路由数**相关，而非所有场景实例数，也不引入 `route × depthSlice` 的乘法炸裂。
- 如果一个 route 没有 work，则其 indirect draw count 必须为 0；当整个 Scene 没有透明实例，**整个 Transparent Program 应从 FrameProgram 裁剪**，不要分配 OIT MRT 并跑 Resolve。

### 5.3 不建议的架构

1. `GPU→CPU readback→ sort→ CPU draw`：每帧同步破坏原 GPU-Driven 优势。
2. 全透明 Meshlet 逐三角排序：工作/同步/PSO 动态排序复杂，WebGPU 没有免费的任意材质多路由重排执行。
3. 透明物体也写 `r32uint` winner、再用 Native Surface Compute：只保留最近一层，丢失 Alpha Blend 的多片元语义。
4. 为追求“完全 OIT”直接上 PPLL/A-buffer：会把显存与 Atomic 故障模式带入首版。

### 5.4 超限/驻留的处理

保留原有 GeometryWork bounded queue、Residency Generation、GPU Work Status/延迟读回诊断等**真实约束**。透明队列容量必须由同一个 Selected Work 上界核算，并记录分类后透明数量与溢出；不允许无声截掉透明物体再把画面称为完成。若颜色生产所需的材质/Geometry Page 未驻留，遵守既有完整/失败/发布规则；不得透明单独从 CPU 下载粗糙 fallback Mesh 来掩盖缺页。

---

## 6. 透明材质与着色：与 Native Surface 同源但不同执行域

### 6.1 Material / Coverage 语义

| 模式 | 主管线 | 颜色、深度与 Alpha |
|---|---|---|
| `OPAQUE` | Native Visibility + Native Surface | 忽略覆盖 alpha，写 Opaque Depth / Visibility |
| `MASK` | Native Visibility + Native Surface | 使用已存在的精确 Alpha 子图+Cutoff，保留 Main/VSM 一致覆盖 |
| `BLEND` | **Transparent Forward Fragment** | 片元 `alpha` 来自最终 base-color / 顶点 / Graph 合法 alpha 语义，计算受光颜色后正确混合；不写主 Depth |
| `transmissionFactor > 0` | **另一个未来 Provider** | 本轮不取消现有错误提示；不把 WBOIT 当物理折射 |

目前 `native_material.ts` 生成的 Material Program 不是只允许 Compute：它依赖注入源输入、显式梯度、纹理/实例参数绑定。**可以**让透明 Fragment 复用 lowered Graph，但需要真实 Fragment 侧 callback、texture/virtual texture 引用及 Layout 适配。

### 6.2 透明着色最重要的性能与正确性设计

- 使用现有 `surface_source_load` 与 GPU Frame Geometry 统一顶点解码；Vertex 将当前和必要的上一帧世界坐标、UV/Normal/Tangent、Material Slot 等以合理插值输出；Fragment 使用真实硬件插值，不在全屏 compute 重建透明的多层几何。
- 正常 PBR/Unlit 复用 `lighting_brdf.ts`、`native_material.ts`、`native_environment_*` 的物理语义。对透明 Fragment，重编 Shader 结构与 Bind Layout，不复制两套 BRDF 常数、材质规则与世界单位系统。
- **显式 Fragment Derivatives**：`native_material_evaluate` 依赖 `dx/dy`，需在合法的非发散控制流位置取得输入梯度；Alpha 零值 `discard` 等分支不能先于本片元所需梯度导致非法/不稳定的 implicit derivatives。
- Textures/VT：复用 `TextureResidency`、`VirtualTextureResidency` 的物理资源与内容身份；透明使用自身梯度产生 VT Feedback，与 Opaque 共用反馈/调度 owner，不另建一个透明 VT Pool。若 Alpha / Material 的实际数据源未驻留，遵守已有 Coverage/Texture 完整性约束。
- DoubleSided：遵守 glTF `doubleSided` 的 Cull 和背面法线翻转；避免为了凑近透明“前后层”把所有面片强制渲染两遍。复杂凹形双面几何仍可能有 WBOIT 近似误差。
- `alpha` 作用于完整片元的可见表面贡献，使用 **预乘 alpha（premultiplied）** 语义严格计数一次；不要把 Alpha 重复乘进 diffuse/specular 再在 WBOIT 累积时再乘一遍。Alpha=0 不能贡献颜色，也不能无故写深度/Reactive。
- **Alpha 便宜剔除**：若可以通过材质 Alpha 依赖子图先判断近零覆盖、且不破坏 Fragment Gradient/Shader 导数的合法性，应在昂贵 PBR/Light/MediaToDepth 前丢弃；但不应为了这一优化无条件把所有纹理取样和 Graph 求值执行两次。
- 透明 Lighting 不应默认走 XeGTAO 的 Opaque Screen AO：它只描述不透明 Winner 的空间信息。必要时使用适当环境遮挡语义，不把 Opaque 像素 AO 错套到多个透明表面。

### 6.3 Lighting：最大的不应偷懒处

当前 `LocalLightWorkGenerator` 用 **Opaque Visibility + Depth** 构造最终局部工作列表。一个透明片元可能在 Opaque Surface 前几十米、数十层雾中，直接复用 Opaque 接收点的局部光列表会漏灯或用错深度。因此：

1. **唯一光源数据库**保持 `LightDatabase`。方向光、Point、Spot、环境 IBL 的能量和颜色来源一致。
2. 优先考虑将现有 LocalLightWork 的**Light Bounds / Space Candidate** 结果适当抽出为可复用候选域：透明 Fragment 按自身屏幕 tile + view depth 检索，保留原 Opaque Consumer 的精细分配；该共享部分的真实收益/复杂度必须从源码细核，而非直接复制一套完全集群构建。
3. 某些只有几个局部光的配置可采用编译结构明确的轻路径，但不能把“遍历所有灯”作为大量灯场景下的默认无界 fallback；多灯场景应有有界工作和溢出记录。
4. 透明的 Physical Sun 使用同一 Atmosphere、CloudSolarTransport 和光度规范；VSM 目前按不透明 Receiver 提交页需求，因此**不能无证据宣称透明接入后能稳定获得 VSM 阴影**：若透明只读 VSM，必须检查页有效性；若要求透明额外 Receiver Demand，应明确新增成本，不改变原有 VSM 当前目标。
5. Point/Spot Shadows 当前尚未实现生产 Provider，透明可以按现有无影直射模型工作，不得把这个缺口隐藏在透明系统中。
6. Surfel GI 非必需；透明关闭 GI 仍完整工作。透明不默认触发世界查询或 GI 更新。

---

## 7. Weighted Blended OIT：一次设计清楚 Shader、Blend 与局限

### 7.1 核心累积

对通过 Opaque Depth Test 的透明片元 `i`：未曝光片元表面辐射 `C_i`，覆盖率 `α_i∈[0,1]`，选择有限非负权重 `w(z_i,α_i)`：

\[
A_{rgb}=\sum_i C_i\alpha_i w_i,\qquad
A_a=\sum_i\alpha_i w_i,\qquad
R=\prod_i(1-\alpha_i).
\]

\[
C_{transparent}\approx A_{rgb}/\max(A_a,\varepsilon),\quad
C_{final}\approx (1-R)C_{transparent}+R\,C_{background}.
\]

这里 `C_i` 对于与天气系统一起工作的版本，必须是**沿相机→该片元深度正确传输过的片元着色**，详见 §8。`R` 是未被透明覆盖的背景可见比例，不是光学大气透射率 `T_media`，名称和绑定上必须区分。

**WBOIT 不等于多层严格 Source Over**。权重越强调靠近相机的片元，越有可能接近排序合成，但无法解决所有相交和内部层次色彩；高 alpha 表面易出现颜色混合偏差。不能用“调大权重”冒充已证明物理正确。

### 7.2 Render Target 和固定功能 Blend 候选

| 物理资源候选 | 格式 | 目的 | Blend 规则 |
|---|---|---|---|
| Accum | `RGBA16Float` | RGB=Σ`C·α·w`，A=Σ`α·w` | 附件 Additive `one+one` |
| Revealage | `R16Float` | 单通道 Π`(1−α)` | 每片元输出 `α`，Dst 因子 `one-minus-src`；以具体 WebGPU Target/Layout 验证 |
| Depth | 借用现有 `depth32float` | 剔除 Opaque 后的透明片元 | Reverse-Z compare、`depthWriteEnabled=false` |
| Temporal Evidence | 优先从现有时域纹理/合成输出派生；必要时新增小量 MRT | 有效覆盖、运动近似、Reactive | 不常驻无消费者的附加纹理 |

**WebGPU 约束**：虽然 WebGPU 允许各 ColorTarget 独立 Blend 配置，实际 Device Limit、颜色附件每样本字节预算、RenderPass `load/store`、资源 Usage 和多视图预算必须进入创建前的合法性检查。`RGBA16Float + R16Float` 是候选而非未经验证的所有平台保证。对 `R16Float` revealage 的低 alpha 精度、接近零时的下溢和 HDR 累积溢出做健壮性验证；不能静默将 NaN 写入最终 HDR。

**不使用** PPLL head buffer、每像素 fragment 链表或 N 层全分辨率 K-buffer。WBOIT 屏幕显存与透明层数无关，但实际片元着色量**仍随透明层数增长**。

### 7.3 分辨率与质量策略

首版默认 **使用当前 Native 内部分辨率**，不盲目对透明做半分辨率。半分辨率对高亮细边、文字透明、栅栏、远处叶片和 Depth Edge 容易形成明显瑕疵；它可作为未来独立质量选项，但不是此设计的自适应依赖。

无透明对象时，**不执行 Clear、透明顶点/片元 Raster、OIT Resolve，不创建永久透明 RenderTarget**；Framebuffer/临时纹理可按当前 View FrameGraph 的实际需求分配、别名和按 Fence 退休。

### 7.4 视觉失败场景与后续裁决

在代表性场景中以 **真实 CPU 严格排序的离线参考或稳定片元排序离屏参考**作质量对照（仅用于验证，不在生产主图中保留第二套透明链）。重点比较：两层高 alpha 彩色板叠加、三层透明面相交、双面凹网格、自交织面片、快速旋转薄板、透明背景从亮天空变成暗建筑。

如果 WBOIT 无法满足关键资产的色彩排序与覆盖率，就应该在实施评审阶段明确改选排序 Alpha Over 并重新核算 `DepthSorting × MaterialRoute × DrawIndirect` 的代价。**不能无依据承诺 WBOIT 是绝对正确，也不能为了容错同时造两套全功能生产代码。**

---

## 8. 天气云雾与透明的真实光学关系（联合项目的核心）

### 8.1 两个不同的“透明”概念

- **Alpha Coverage**：几何表面覆盖率 `α`，本次由 BLEND/WBOIT 处理。
- **Participating Media Transmission**：大气、雾、云沿路径的 `T_media`，本次由原 D-015/D-020 Environment Optical Transport 处理。

它们不是同一项：把 `T_media` 乘进 `α` 再走 WBOIT 会混淆表面覆盖与介质吸收；把 Fog 直接作为一张 OIT 透明四边形叠加，则不能正确表达积分与重叠介质。

### 8.2 正确的单层透明 + 前方介质关系

设相机到深度 `d` 的参与介质 Optical Prefix：

\[
\mathcal{O}(0,d)=\left(L(0,d),T(0,d)\right).
\]

`L` 为沿视线朝向相机的介质散射辐射（进入 HDR 时采用相同 Working Color / Pre-Exposure），`T` 为无量纲透射率。设不透明背景深度 `D`，已经正确环境合成的背景是：

\[
B=L(0,D)+T(0,D)\,C_{opaque}(D)
\]

对于位于 `z<D` 的**单一**透明表面，其表面自身的“到相机后”辐射为：

\[
F_z=L(0,z)+T(0,z)C_{surface}(z).
\]

然后执行 Cover 混合：

\[
C=\alpha F_z+(1-\alpha)B.
\]

在背景和透明界面共享同一空间介质分布、没有额外表面改变介质等假设下，这个形式能够让前方雾与透明覆盖有正确的一次贡献，不会把全段 Fog 强行加到近处的透明片元上。它也解释了为什么**对单层透明，先用真实 `MediaToDepth(0,z)` 求 F_z，再与全雾背景 B 做混合可以闭合**。

**对两层以上的 WBOIT，仍然存在与排序相关的近似误差**。不要把这个单层数学正确性错误扩展为“所有透明、云雾任意交错全物理精确”。

### 8.3 结合 WBOIT 的实际接口

透明 Shader 不需要采样最终背景 HDR 才能输出 WBOIT；它调用 `EnvironmentOpticalTransport(0,z)`，得到 `L/T`，将 `F_z` 作为累积用的 `C_i`；之后 Transparent Resolve 与 `EnvironmentBaselineHDR` 合成。

```text
Transparent Fragment(position z, material, light)
  1. Test against Opaque Reverse-Z (no depth write)
  2. Evaluate shared Native Material Graph and Lighting → C_surface(z)
  3. Query MediaToDepth(cameraRay, z) → L(0,z), T(0,z)
  4. F_z = L(0,z) + T(0,z) * C_surface(z)
  5. Weighted-blend F_z and alpha into Accum/Revealage

Opaque / Sky / Cloud / Fog → EnvironmentBaselineHDR B
TransparentComposite(B, Accum, Revealage) → EnvironmentResolvedHDR
```

**优化重点**：`MediaToDepth` 是同一个物理接口，不强制每个透明 Fragment 都独立跑一遍完整 Cloud/Fog Ray March。如果每片元重新做几十步云密度积分，这套方案性能上很可能失败。

### 8.4 MediaToDepth 如何避免变成大成本

按物理路径的实际消费者来分层：

- **大气 Atmosphere**：复用已有 LUT 的相机→空间点段传输函数；不要重新生成 Atmosphere LUT。
- **无雾/无云**：单一 Identity Transport `L=0, T=1`，Shader/FrameProgram 结构可直接裁剪该分支。
- **Global Fog**：优先低成本可按距离求值的传输形式，真实距离取透明片元深度，而非 Opaque Depth。
- **Local Media / Volumetric Lighting**：只有局部体积实际参与可见视线且被透明消费者使用时才产生必要的可查询 Segment/Prefix 数据；避免每透明片元独立跑完整三维注入。
- **Cloud**：常见情况透明物体位于地面、云层位于远空，透明片元的 `z` 未进入云层，云光学贡献应为零；Sky/Cloud 已正确存在于 `B` 中。**只有当透明物体与云层相交或处于云后，才需要“到透明深度”的局部 Cloud Prefix**。此时 Cloud Module A 必须提供有效段查询或等价前缀信息，不能仅给一张积分到 Opaque Depth 的最终 `Cloud HDR`。
- **重叠 Atmosphere + Cloud + Fog**：沿同一个空间段正确联合消光和散射，不把三份已完整积分的天空/雾/云色简单相加；遵守原 D-015 的 `sigma_t_total` 约束。

**算法尚未冻结的接口定义**：`MediaToDepth(ray,z,sceneView,weatherSnapshot)->OpticalPrefix` 只是**逻辑 ABI**，不是要求每个片元发出一次通用函数回调或拥有全分辨率 3D Froxel Texture。实现时优先选择便宜的分段数学、按需求的低频 Prefix Cache 或现有云积分顺手发布的前缀证据；只有 GPU 成本/画质证明必要时才新增中间资源。

### 8.5 所有者边界

| 角色 | 所有者 | 与透明关系 |
|---|---|---|
| Scene Weather / Timeline / Solar Input | Scene / World | 透明只读一致环境快照；不推进时间 |
| Atmosphere LUT / Weather Field / Cloud Solar / Sky Cache | World | 透明消费同一来源的太阳、方向环境与传输，不得自建另一份缓存 |
| Opaque Depth、Transparent Fragment Work、Cloud View History | 当前 View / FrameGraph / 效果 Owner | 多 View 独立工作与历史；World 资源按作用域共享 |
| Optical Transport | Environment 专业生产者 | 为 Transparent / Resolve 暴露路径传输，不由 Transparency 管理 Cloud/Fog 生命周期 |
| Final HDR / Temporal Facts | FrameGraph / View 的既有 Temporal Owner | 唯一送往 FSR3 的最终结果 |

---

## 9. Final HDR / FSR3 / Motion：不要靠默认 Mask 混过去

### 9.1 双层时域产品，保持 SSSR 无环

```text
Opaque Visibility + Surface
  ├─ Opaque Temporal Facts ───> SSSR
  └─ Opaque HDR ──────────────> SSSR Radiance

Cloud / Fog ───────┐
Transparent Raster ├──> Final Environment / Transparent Composition
Opaque + SSSR ────┘              │
                              Final HDR
                              Final Temporal Facts
                                  │
                              Existing FSR3 / Temporal
```

`TemporalSeed` 的 Opaque Motion/Identity 不能移动到 SSSR 之后，否则产生依赖环；但是 FSR3 最终消费的 Motion/Validity/Reactive/Transparency 必须对应**合成后的颜色**。D-024 由此得到完整实施边界。

### 9.2 透明响应的实际生产

- 通过 `Revealage` 可得到透明总覆盖 `1-R`；用于生成 **Reactive/Transparency** 的主要依据，比仅根据前后帧亮度猜测可靠。还要考虑材质 alpha、亮度剧变、UV 动画和世界运动有效性。
- 对透明运动，**不能用不透明深度的 Motion 冒充透明 Fragment Motion**；可通过上一帧实例变换、可见透明覆盖和按权重获得的代表性速度/深度近似进行贡献，必要时新增仅在真实有运动透明消费者时存在的 `TransparentMotionEvidence` 目标。
- 多层 WBOIT 无法给出每个像素唯一正确的物体速度或身份，因此重要的遮挡/前后层变化应提高 Reactive/Transparency 而不是伪造一个精确 Motion Vector。
- FSR3 当前有默认 Transparency Mask 的绑定路径，必须将真实 `FinalTemporalFacts` 连接进去；避免只添加一张写完但无人读取的纹理。遵守 AMD FSR3 Reactive 与 Transparency & Composition 两种不同语义。
- Cloud 使用风相位/云层移动证据；Fog 可能无唯一几何深度；不得将云代表距离覆盖 Opaque Reverse-Z Depth。
- 云内部低率积分可以拥有自己的局部历史，但不允许在 FSR3 之后再对整张 HDR 做另一套独立 TAA；主历史归 FSR3。

### 9.3 曝光与颜色域

- `EnvironmentResolvedHDR`：Current Internal Full Resolution、**Working Linear Rec.2020、Pre-Exposed**，与现有 Native Surface/SSSR/FSR3 的实际颜色契约对齐；部分大气 LUT 原始色域不同，转换一次且验证一致。
- OIT Accum RGB 与 `B` 必须处于相同工作域、相同当前 View Pre-Exposure。`Revealage`、`α`、`T_media` 无量纲、绝不乘曝光。
- 如果多 View 曝光不同，World Sky/Cloud Cache 持有未曝光的真实辐射语义；到各 View 时才应用各自的 P。绝不可把 View A 的预曝光 Sky Cache 直接绑定 View B。
- 不让最终 Bloom、Radiometry 从透明合成前的旧 HDR 做 Metering。

---

## 10. FrameProgram / FrameGraph：落地语义产品而不是滥加 Pass

### 10.1 结构需求的候选变化

```ts
// 示意类型，不是冻结的 TypeScript ABI
interface SceneFrameProgramFeatures {
  environmentSource: "physical-weather" | "authored-hdr" | "none";
  cloud: boolean;
  fog: boolean;
  localVolumetricLighting: boolean;
  alphaBlendTransparency: boolean; // based on real active scene demand
  // Existing AO / SSR / VSM / SurfelGI optional flags remain independent
}

interface TransparentFrameProducts {
  transparentWork: "gpu-index-list-and-indirect";
  transparentAccum: "rgba16float";
  transparentRevealage: "r16float";
  // optional final temporal evidence only when needed
}
```

**普通 Alpha 强度、风速、天气湿度、透明物体变换**不能直接变成新的 FrameProgram Structural Key，避免每次数值修改都重编 Pipeline / FrameGraph。结构变化来自本帧是否真的需要 Transparent/Cloud/Fog 等消费者，场景首次发布/撤回时按已有几何/material 生命周期选择合法图形。

### 10.2 两种合法的拓扑形态

**没有 BLEND**：

```text
Opaque → SSSR → Environment Baseline/Resolve → Final HDR + FinalTemporalFacts
       → FSR3 → Post
```

**有 BLEND**：

```text
World/Scene → MeshletWork → Opaque + Transparent Work
Opaque → SSSR ──────────────────────────┐
Cloud/Fog/Atmosphere → Environment Baseline B ─────┐
TransparentWork + Material + Light + MediaToDepth ─> OIT Accum/Revealage
                                     B + OIT ──────> Final HDR + FinalTemporalFacts
                                                     → FSR3 → Post
```

这不是“先旧环境输出一次完整 Aerial，再新环境输出一次 Aerial”；`Environment Baseline` 和 `Transparent Composite` 是统一成像权威的**前景和背景逻辑阶段**，当 no-Transparency 时可以直接复用/别名最终 HDR。

### 10.3 工作执行顺序不应被误读成时序依赖

Transparent Raster 只依赖 Opaque Depth + Geometry Work + Material + Light + MediaToDepth；它不一定依赖 SSSR 纠正后的 HDR。如果内存/附件冲突允许，FrameGraph 可在适当时间编组计算，减少等待；但 GPU 实际提交仍遵守现有单 Command Encoder/单次有效提交生命周期。

### 10.4 关闭功能的真实裁剪

| 场景 | 必须存在的工作 | 必须删除的额外工作 |
|---|---|---|
| 无 BLEND | Opaque/SSSR/环境背景/FSR3 | Transparency Work 分类的有效输出、OIT Clear、Blend MRT、Transparent Resolve |
| BLEND + 无 Cloud/Fog | Transparent Work、Forward、OIT、Final HDR/Temporal | Cloud/Fog 全部无用资源/积分；MediaToDepth 为 Identity 或仅启用物理 Atmosphere |
| 有 Cloud/Fog 无 BLEND | Environment Resolve 与必要光学工作 | OIT 全部资源与 Pass |
| BLEND + Cloud/Fog | 前景透明光学查询 + OIT + Background + 合成 | 未消费的高级 GI、任意第二套天空阴影、未使用的透明排序系统 |
| No Environment | 透明可在无雾背景上绘制 | Atmosphere/Cloud/BSM/IBL 全部按需裁剪 |
| 多 View | 各自 OIT HDR/Depth/Temporal，按作用域共享 World 资源 | 不从 View A 拿 View B 的曝光/时域历史 |

---

## 11. 资源预算与性能模型：必须一起算 Weather + Transparency

### 11.1 透明 MRT 基础显存（数学值，非实测）

默认 `Accum RGBA16F = 8 Bytes/pixel`，`Revealage R16F = 2 Bytes/pixel`。总共 `10 Bytes/pixel`；**不包含**最终 HDR、已有 Depth、Motion/Mask、GPU Work Queue、图编译与新旧资源并存。

| Internal 分辨率 | 像素数 | Accum | Revealage | 两目标常驻物理容量候选 |
|---|---:|---:|---:|---:|
| 1280×720 | 921,600 | 7.03 MiB | 1.76 MiB | **8.79 MiB** |
| 1920×1080 | 2,073,600 | 15.82 MiB | 3.96 MiB | **19.78 MiB** |
| 2560×1440 | 3,686,400 | 28.13 MiB | 7.03 MiB | **35.16 MiB** |
| 3840×2160 | 8,294,400 | 63.28 MiB | 15.82 MiB | **79.10 MiB** |

**透明临时资源必须可按需分配或合法复用**。如果因为 FrameGraph 借用的纹理无法被 Opaque/HDR 同时读写而必须创建新的 `RGBA16F` Final HDR，1080p 还需另外 **15.82 MiB**；最坏的多 View、resize、GPU fence-retired 资源在途峰值还要另算，不能仅报上表单份大小。

### 11.2 透明工作成本

定义：`W` 透明可见 RasterWork 数，`R` 实际透明 Material/Binding Route 数，`F` 通过不透明深度且执行透明 Shader 的片元数（包括屏幕多重覆盖），`P=W_internal×H_internal`，`q` 需要真实 MediaToDepth 的片元比例。

\[
T_{transparent}\sim T_{classify}(W_{all})+T_{draw}(R,W)+F\cdot(C_{material}+C_{lighting}+q C_{media})+T_{blend}(F)+T_{resolve}(P_{active})+T_{temporal}\,.
\]

- `F` **不是**透明屏幕像素数；一像素十层透明至少约十次片元工作，还没算背面、重叠和 Early-Z/Shader Discard。
- WBOIT 避免 **GPU 排序**，但**没有降低几何数量或屏幕 Overdraw**。如果透明物体是整屏十层薄膜，Texture Fetch/Lighting/Blend ROP 通常才是主要消耗，不是“少了排序就一定极快”。
- 透明 Fragment Forward 使用硬件三角形插值可避开 Native Surface 的 per-layer 重建与全屏 Dense Surface 计算，但也可能比 Compute Surface 更受高端 Material/Lighting 的 Fragment Overdraw 限制。两者不能直接通过单 Pass 的 dispatch 数做性能优劣结论。
- 分类与 Draw 路由若随材质多样性 `R` 增大，应记录每一类 route/work/PSO 的真实分布。单 Shader Uber Program、完全随机材质索引和密集所有材质绑定不一定比合理分桶快。
- 若发现 `q·F·C_media` 非常高，**优先重构共享光学 Prefix 的消费位置**，不能直接把 `MediaToDepth` 又实现成每透明片元完整 Ray March。

### 11.3 透明/天气联合总账

\[
T_{joint,extra}\approx T_{weather}+T_{cloudView}+T_{cloudSolar}+T_{cloudSkyIBL}+T_{fog}+T_{envBaseline}+T_{transparent}+T_{finalTemporalExtra}.
\]

各 GPU Timestamp **可能不严格加法**，还受 Queue、Tile ROP、Bandwidth、Resource Barrier 和其它效果交互影响。需要同时看 `T_totalFrame`，不能只拿 “透明 Pass 1ms” 或 “Cloud March 1ms” 声称整套天气+透明很便宜。

**关键比较场景**：

1. `Opaque Only`：基础 GPU 时间与显存。
2. `Opaque + Transparency`：透明自身边际成本。
3. `Opaque + Weather/Cloud/Fog`：环境自身边际成本。
4. `Opaque + Transparency + Weather/Cloud/Fog`：联合成本与画质；如果联合增量明显大于两模块单独成本之和，应查 `MediaToDepth` 重复积分、PSO/Resource Barrier、带宽放大、FrameGraph 多中间颜色等。

### 11.4 数学例子：片元倍数与最坏增长

假设 1920×1080，真实透明覆盖面积为画面的 25%（约 518,400 Pixels），平均有 4 层片元，则 `F≈207 万 Fragment`，**不是** `52 万`。若平均 12 层则 `F≈622 万`。这仅是一个工作量示例，不意味着这些 Fragment 每个在你的 RTX 2060 上消耗固定毫秒。多材料纹理、复杂 PBR、局部灯光、雾采样、硬件 Early-Z 都会改变实际成本。

对比原 Module A：1920×1080 下 1/4 宽高 Cloud View 是 480×270 / 129,600 条 Rays；48 次密度求值约 622 万次。**一个厚云场 + 多层透明场景**可能同时具有数百万密度访问和数百万着色片元，所以必须用全链预算，而不是只优化一个模块。

### 11.5 工作量与 GPU 埋点（只在诊断模式启用）

| 分类 | 诊断指标 |
|---|---|
| Work | `transparentSelectedWork`、`transparentDrawWork`、`transparentWorkOverflow`、`transparentMaterialRoutes`、`transparentActiveBindings` |
| Raster | `transparentDepthRejected`（采样/辅助统计）、`transparentFragmentsShaded`（诊断估算）、`transparentCoveredPixels`、`transparentLayerHistogram`（有限抽样） |
| OIT | `oitAccumGpuMs`、`oitResolveGpuMs`、`oitRevealMin/Max`、`oitAlphaWeightedDistribution`、`oitMrtBytesReserved` |
| Lighting | `transparentLocalLightCandidates`、`transparentLightSamples`、`transparentVsmValidSamples`、`transparentLightGpuMs` |
| Media | `transparentMediaQueries`、`transparentMediaCacheHits`、`transparentCloudOverlapQueries`、`transparentMediaGpuMs` |
| Temporal | `transparentReactiveCoverage`、`transparentMotionValid`、`transparentDisocclusion`、`fsr3Reactive/TransparencyUsage` |
| Joint | `environmentBaselineGpuMs`、`cloudViewGpuMs`、`cloudSolarGpuMs`、`skyIblUpdateGpuMs`、`fogGpuMs`、`frameTotalGpuMs` |
| Memory | World/View/FrameGraph peak, transient+retiring, 4GB-class GPU budget, cache/buffer lifetime |

不能让诊断计数器引入大量每 Fragment Atomics 的常驻开销；优先按旧工具链可选 Timestamp、统计直方图/隔帧抽样、Pipeline 分区测量。

---

## 12. 核心架构风险与必要修正

| 风险 | 错误做法 | 设计要求 |
|---|---|---|
| **Alpha/Transmission 混淆** | 打开 BLEND 同时取消 `transmissionFactor` 拒绝 | 明确独立物理透射 Provider；BLEND 不冒充玻璃折射 |
| **所有 BLEND 写 Opaque Depth** | 让透明成为 Visibility Winner | Opaque Depth 永远只代表真实非透明几何 |
| **Fragment/Compute Material 分叉** | 新建与当前 Native 完全无关的 StandardMaterial Shader | 同一个 AppearanceGraph/参数/纹理源，分别编译执行后端 |
| **GPU-Driven 退化** | `GPU→CPU sort→Draw per instance` | GPU work 生产后分流，在设备内完成分类与 DrawIndirect |
| **局部灯光漏算** | 透明直接读 Opaque Receiver Cluster | 共享 Light Bounds/候选，按透明自己的深度过滤 |
| **Opaque VSM 页误用** | 把所有透明的 Sun Shadow 看成有效 | 明确透明 Receiver 覆盖；不为本模块重构 VSM |
| **WBOIT 被过度宣传** | 声称精确排序和物理折射 | 单层契约正确；多层属于明确近似并过画质闸门 |
| **云雾双重计入** | 原 Aerial 成像后再做一次全段 Fog | 统一 Optical Transport，不叠旧/new 完整天空 |
| **透明 Fog 前后颠倒** | 雾一律叠完整背景后再画透明 | 每 Fragment 查询 `MediaToDepth(0,z)`，Background 单独正确成像 |
| **MediaToDepth 变成 N×RayMarch** | 每层透明独立重复全部云/雾积分 | 低成本分段/Prefix，云体交叉时才按真实需求付费 |
| **FSR3 只有 Opaque Motion** | 只把新 HDR 传给已有 FSR3 | 最终 Motion/Reactive/Transparency 对应最终 HDR |
| **IBL 与透明曝光不同** | 多 View 共享 pre-exposed Sky Cache | 世界缓存未曝光，View 消费时应用 P |
| **无透明也常驻 WBOIT** | 总是清两个全屏 RT | FrameProgram 结构按真实 BLEND 消费者裁剪 |
| **OIT/Cloud 同时过度开发** | 首版就做 K-buffer + BSM + Froxel + 云队列 + 水面 | 各具体算法由数据支持才存在，优先闭合完整主链 |

---

## 13. 分阶段实施设计：大单元推进、整链集中闭合

这里不是“每个修改跑一次场景”的细碎 Phase 管理，**是 Codex 可以顺着做完的少数连贯 architecture units**。新旧生产链不长期共存；必要时开发分支可出现中间不完整态，直到对应逻辑单元完成才运行综合验证。

### Unit 0 — 统一资源/产品契约（联合架构收口）

**主要文件**：`FrameProgram.ts`、`FrameProgramBindings.ts`、`FrameProgramLowering.ts`、`RendererCore.ts`、`WorldRenderState.ts`、`ViewRenderState.ts`。

工作：把 `Environment Source` 显式化；冻结 `Opaque HDR → Environment Baseline → Optional Transparent Composite → Final HDR + Temporal Facts`；声明 `TransparencyDemand`、`TransparentWork`、`OIT accum/revealage` 和 `MediaToDepth` 的**逻辑**位置。检查 World/View 缓存/提交、颜色域与产品无环性。不要实现空白的未来功能注册器。

**闭合条件**：无透明、无云、无雾时仍有一条与当前 Opaque/Temporal 等价的合法最短主链；Cloud 与 Transparent 互不作为强制前置。

### Unit 1 — Transparent Work / Material / Raster 独立生产路径

**主要文件**：`GpuRenderWorld.ts`、`GpuNativeMaterialScene.ts`、`GpuNativeMaterialPublication.ts`、`NativeRasterWorkPartitions.ts`、`native_raster_partitions.ts`、`MeshletBucketRaster.ts`、`native_visibility.ts`（抽取共用 vertex decoding）、`native_material.ts`；新增最小的 `TransparentWork`、`NativeTransparentRaster` / WGSL helper。

工作：同源 Geometry Work 分类进入 Transparent；不可变 material publication 编译 Fragment 变体；按 Route 借用物理银行；Reverse-Z 深度只读；MRT Weighted Blend；Unlit/PBR/DoubleSided/动态材质；独立 GPU indirect 路由与生命周期；无透明结构裁剪。

**闭合条件**：不启动 Cloud/Fog 时，带 BLEND 的 glTF 在独立透明 Raster 中可以被画出；Opaque/MASK 的 Visibility 和 VSM 不退化；透明不写主 Depth、不吃主 Surface winner。

### Unit 2 — Environment 世界数据与 Cloud/Weather/Fog 主体

直接沿用用户上传的 D-001～D-024 及 Module A v0.1。按原 Module A/B/C 设计 Weather/Cloud、Solar/SkyLighting、Global/Local Fog/按需体积光照，确保一套 World Environment Snapshot；**只冻结 CloudSolarTransport、Optical Transport、SkyLighting 的语义**，BSM/噪声体积/MaxMip/云积分步数进入真正成本比较后再定。此单元不能让 Transparency 反过来决定 Cloud 的内部容器。

**闭合条件**：没有透明时物理云雾、太阳、SSSR、IBL 和 HDR 成像自洽；透明所需 `MediaToDepth` 查询能在正确的 World/Scene/View Version 上获得结果。

### Unit 3 — 透明/介质深度语义 + Final HDR/Temporal 一次性联合接通

**主要文件**：`FrameProgramLowering.ts`、`AerialPerspectivePass.ts`（数学保留/成像替换）、`PhysicalSkyPass.ts`（同）、`GpuRadiometryPass.ts`、`NativeTemporalSeed.ts`、`Fsr3UpscalerRuntime.ts`、`TemporalHistoryRegistry.ts` 及新 Resolve。

工作：将透明片元在自身深度消费光学 Prefix；Environment Baseline 只正确成像一次；把 WBOIT 和其 Reactive/Transparency/近似 Motion 合成到 Final HDR/Temporal；旧 `PhysicalSky + Aerial` 作为最终颜色输出的旧职责删除/替换；旧 `Authored Background` 的来源选择按 D-023 正式互斥；最终曝光从最终 HDR 得到结果。

**闭合条件**：透明位于雾前/雾内/云前时不会因不透明几何深度错误而过度雾化；多 View 不窜环境缓存与曝光；FSR3 不使用旧的全空 Transparency mask。

### Unit 4 — 集中质量、负载、回归和代码收口

在前面大单元**源码逻辑可连通**以后再做集中场景验证，必要的早期 TypeScript/Shader 编译与基础 ABI 合法性校验允许，但不为小步骤引入复杂自动化治理桩。测试项见 §14；根据真实结果在 Unit 1/3 内修正算法，一次删除无用旧路径和未被消费的中间资源。

**闭合条件**：全量类型与 WebGPU Validation、主路径场景功能、失效/卸载/Resize/多 View/Device Epoch、GPU Timestamp、显存峰值、画质基线以及 Feature Off 的最小成本都完成记录。整链未实测前不下“性能达标/提升百分比”结论。

---

## 14. 必须覆盖的实景与质量验证矩阵

| 场景 | 必须观察的正确性 | 成本/时域重点 |
|---|---|---|
| 无 BLEND 旧场景 | Opaque/Mask/SSSR/VSM/FSR3 与原功能等价 | 禁用透明无 GPU 额外工作 |
| 单层 BLEND 彩板（半透明、Unlit、PBR） | 基色/纹理 alpha、单层 Source-Over 等价；深度只读 | Fragment PSO、Blend、Opaque Depth |
| 两/三层不同颜色透明板交叠 | 明确与排序参考的偏差，不假称完美 | WBOIT 颜色误差、不同权重函数 |
| 高 Alpha 双面凹模型 | 片元层、背面法线、交叠误差 | Overdraw、Double-Side、Light |
| 100/1000 透明实例 + 多材质 | LOD/Streaming/GPU Indirect 不同步回读 | Work 分类、Material Route、Draw 数 |
| 大屏覆盖的透明材质叠层 | 应力测试材质纹理 + MRT | Blend 带宽与 Fragment 次数 |
| 晨雾前玻璃板样例（Alpha-only） | 近前层不被远处整段 Fog 错误雾化 | `MediaToDepth` 比例、采样开销 |
| 雾中 / 雾后半透明面 | 正确前后遮挡、平均散射，重叠边界一致 | Optical Prefix 命中与重建 |
| 近透明/远云 | 云在背景、不把云雾额外乘到近处透明片元上 | 常见几何场景应走低成本分支 |
| 透明物体与云相交 | 允许 Cloud Prefix 复杂语义；不得穿帮 | 云局部前缀额外成本，是否值得首版实施 |
| 透明前方建筑/建筑前透明 | Reverse-Z Opaque Test 正确 | Early-Z、近裁面 |
| 静止/移动透明 + 相机旋转 | FSR3 响应、运动失效、透明残影 | Reactive/Transparency Mask |
| Physical vs Authored HDR | Sky/IBL/SSSR 权威来源一致 | LUT、Probe Scope、资源裁剪 |
| 双 View + 不同曝光 | GPU 缓存跨 View 有效，曝光绝不串场 | World/ View 资源与 Fence |
| Render Scale 切换 / Device Loss / Streaming 缺页 | 不读已回收 GPU 对象；透明无陈旧资源身份 | Peak + Retiring Memory、Rollback |

质量验收要区分：**严格产品语义错误**（例如 BLEND 根本不可见、Fog 深度明显颠倒、VSM 页错误读取、FSR3 拖影严重）和 **WBOIT 已知近似限制**（高 alpha 多层色差）；后者需要明确视觉阈值与选型闸门，不能混淆为实现 bug。

---

## 15. 方案优劣总结与禁止事项

**为什么首推 WBOIT**：EEngine 已经拥有 GPU 层级/LOD/MeshletWork 和材质路由；如果为了 BLEND 严格排序把每个 Meshlet 变成独立 CPU Draw，或引入 `DepthBucket × Material` 的爆炸式 Draw List，可能直接破坏最重要的 GPU-Driven 目标。WBOIT 将 Draw 顺序的任务从主路由中移除，换成固定有界的两目标 Blend，并允许和天气在相机到片元的真实深度共享光学语义。

**为什么不默认全部采用 OIT**：Opaque 和 MASK 本来就由 VB/Native Surface 更高效地处理，决不能因为新系统存在就一股脑改走 WBOIT；物理折射玻璃、水面和粒子都有不同需求，也不应该因此被强行统一。

**为什么 Environment 必须一起设计**：如果先做一个不了解雾深度的 OIT，再把云雾作为最后一层全屏 Post，透明物体会被当作 Opaque 深度或最后背景处理，后期必须大改。两者联合确定 `MediaToDepth` 和 Final Temporal Facts，一次改清真实执行关系。

**禁止的过度架构**：新 `TransparencyRendererV2` 与旧 Renderer 并排、通用 `NonOpaqueRenderOS`、2 套 Material DSL、2 套 Geometry Page Streamer、GPU→CPU 当前帧可见列表回读、全功能 PPLL+WBOIT 双引擎、常驻全分辨率 Froxel、把 BSM 当强制实现、把所有透明误当物理玻璃、以 2D Fog Overlay 替代所有参与介质、为 Surfel GI 建必需光照链。

---

## 16. 与 D-001～D-024 的完整兼容性清单

| 冻结决策 | 联合方案如何遵守 |
|---|---|
| D-001 大型户外与体积云 | 透明独立于云内部 Ray March；云层与近处透明可按空间路径合成 |
| D-002～D-008 云密度/加速候选 | 不重新冻结 Noise/MaxMip/分辨率；Transparent 只消费光学接口 |
| D-009～D-011, D-022 BSM 候选 | Transparent 不依赖 BSM 物理纹理格式，仅消费 CloudSolarTransport |
| D-012 专业 Atmosphere/Cloud/Fog | 透明是独立 Consumer，非新 Weather 模块 |
| D-013 World/View/FrameGraph | 长寿命共享资源在 World、透明 MRT/历史归 View、瞬态归 FrameGraph |
| D-014 高融合 GPU 图 | 同源 Meshlet/材质路由与无冗余 HDR，专业 Pass 不硬合并万能 Shader |
| D-015 光学统一 | MediaToDepth 的辐射/透射分段正确，防 Atmosphere/Cloud/Fog 重复积分 |
| D-016 Cloud-Aware Sky Lighting | Surface/SSSR/Transparent 共享 Sky/Sun 光照真值 |
| D-017 消费者裁剪 | 无 BLEND 无 OIT、无 Cloud/Fog 不跑环境计算 |
| D-018 天气驱动环境 | 雨雪粒子/水面仍是外部消费者，不进入首版透明范围 |
| D-019 时间权威 | 透明与天气读同一 Scene/World snapshot，Render Frame 不推进天气 |
| D-020 按需体积光照 | 普通 Fog 不强制高成本 Froxel；透明只请求需要的视线 Prefix |
| D-021 深度感知透明域 | **本次正式落地为 GPU-Driven Forward + OIT + Optical Prefix 合成** |
| D-023 Physical/Authored 来源 | Sky/IBL 权威唯一，多个 View 按 Scope 共享缓存 |
| D-024 HDR+Temporal | 透明贡献与云雾一起构成唯一最终 HDR 和匹配 FinalTemporalFacts |

---

## 17. 最终设计审查结论

1. **建议把 Transparency + Physical Environment 作为同一综合项目进行完整架构/实施接线设计，但作为两个专业 GPU 模块独立开发。** 共享的不是一个 Shader，而是源数据、光照、光学传输、Final HDR 与时域事实。
2. **默认 Alpha Blend 首选 WBOIT**，是基于 WebGPU/GPU-Driven/多材质 Meshlet 结构的工程选择；它**有真实质量误差与 10 Bytes/pixel 的附加 MRT 资源成本**，并非“免费透明”。要在实施选型闸门通过视觉和 GPU 数据，而不是把其当成先验真理。
3. **天气高层 24 个决策不重新投票**；追加本次透明深度消费和 OIT 产品后，Cloud Module A2 必须保证必要时能提供到透明片元深度的 Optical Prefix 或有界近似，而不是只有积到 Opaque Depth 的 Cloud HDR。
4. **Material/Light/Geometry 都复用现有真值**，不能复制完整引擎主链；`LocalLightWork` 对透明深度不适用这一点必须正面解决，不能凭“复用 Cluster”四个字跳过。
5. **不要在整链代码打通之前反复做复杂验收**。大单元可做必要 ABI/编译逻辑检查；等完整场景链闭合后统一跑云雾、透明、物理天空、FSR3 与性能 Profiling，报告真实的帧时、片元、内存、带宽及失败样本。

**最终一句话**：为 EEngine 建一个高性能、GPU-Driven、与天气光学一致的 **Alpha Blend 独立透明域**；它取代“BLEND 被丢弃”的现状，与 D-001～D-024 共用同一套环境权威和最终成像出口，而不是发展成第三套 Renderer。

---

## 附录 A：用户上传的《D-001～D-024 天气高层架构》全文原样保留

> 下文是用户提供的已冻结原文件的完整正文，作为本联合文件的设计权威。保留原始版本含义；若前文的工程候选与之冲突，以这里 D-012～D-024 的冻结架构为准；透明实现候选的 WBOIT 不改写 D-021 的职责边界。


# EEngine — Weather-Driven Physical Environment Renderer
## D-001～D-024 最终高层架构决策与详细设计基线

> **状态：高层架构 Grill 已正式结束；本文件为后续模块详细设计的权威基线。**  
> 版本：Architecture Baseline v1.0 · 2026-11-07  
> 目标仓库：[bigbigbig2/EEngine](https://github.com/bigbigbig2/EEngine)  
> 本次源码审查参考：`master`，Git Tree SHA `d2eea8e3b4dd78f1c2490d0d0749f413c3c08e90`。该 SHA 是树标识，不应被误写为可直接检出的 Git commit。  
> 适用范围：EEngine WebGPU Native / GPU-Driven / Visibility Buffer 主链；大型户外天气与物理环境渲染。  
> **边界：这是设计基线，不是“上述模块已实现”的声明，也不是 GPU 性能验收报告。**

---

## 0. 执行摘要

EEngine 下一代环境系统的正式定位是 **Weather-Driven Environment Renderer**。它不是外挂的 Cloud Post Effect，也不是一套独立于渲染器的复杂天气插件框架，更不是全量气象模拟器。它利用既有场景/World/View/FrameProgram 架构，以世界天气状态为权威输入，面向大尺度户外画质和合理的 GPU 工作量，完成以下闭环：

- **Environment State**：Scene 权威天气、外部世界时间、太阳/物理大气与显式环境来源；统一发布一致的帧快照。
- **Environment Lighting**：物理太阳与云透射率、Cloud-Aware Sky Lighting；同源服务 Surface 和 SSSR；VSM 负责几何阴影而不是云密度。
- **Environment Optical Transport**：Atmosphere LUT 及 Cloud/Fog 的辐射和透射，共同满足空间分段、重叠介质与遮挡约束。
- **Environment Resolve**：围绕原生不透明 HDR 和深度，统一最终成像；与可选透明、水面、粒子消费域协作；向现有 FSR3 输出一致的 HDR 与 Temporal Facts。
- **按需生产与资源裁剪**：只让有真实消费者的资源产生 GPU 工作；资源可以空间复用、时间复用或融合，但不可成为无谓固定 Pass。

**架构底线**：

1. 保留现有现代 GPU-Driven、VB/Native Surface、SSSR、VSM、FSR3 主链；环境整合通过真实数据依赖完成。
2. 不保留旧 Sky/Aerial 与新 Environment Resolve 双重生效的成像链；一次替换、一个有效路径。
3. **Surfel GI 完全可选**：不将其作为环境系统前置、完成条件或组织中心；未来可删除。
4. World/Scene 共享物理数据，View 管理观察相关历史，FrameGraph 管理一次提交的产品、阶段和依赖；不要重建 Project OS 或新通用 Environment Subsystem Registry。
5. “高度融合”意味着**统一生产消费与少冗余读写**，不等于强制所有算法共用一个 Dispatch 或一个 Ray March 循环。
6. 性能提升必须经实际 GPU 时间、缓存命中、像素工作量和内存带宽证据验证；本文件不承诺毫秒数或倍数。

---

## 1. 决策记录 D-001～D-024（完整归档）

下表的“执行强度”分为 **冻结架构**、**候选实现**、**后置接口**。早期对算法和资源形态的选择仍如实保留，但以后续更高层决策优先，不再把过早确定的参数解释为不可修改条件。

| ID | 最终选择及设计内容 | 执行强度 / 后续解释 |
|---|---|---|
| **D-001 A** | **大型户外天气、物理可信云**；优先远/中景户外观感，贴身飞进云体不是首要优化目标 | **冻结目标**；不以复杂穿云特例主导总体成本 |
| **D-002 B** | Weather Map + 轻量空区域加速；不建设完整 3D SDF | **候选实现**；避免全域体素拓扑和内存负担 |
| **D-003 A** | 每云层使用保守 2D Coverage MaxMip；固定层高范围 | **候选实现**；必须保证保守性、更新正确及失效边界 |
| **D-004 C** | CPU authored 与 GPU procedural Weather 走统一输入语义；实际内容改变时才重建层级；风可通过采样坐标位移 | **冻结输入语义**；层级是否生成取决于最终模块成本论证 |
| **D-005 A** | 多通道 Weather Map + Shape/Detail 3D Noise；风驱动采样域移动 | **候选实现**；保留创作与可动画化能力，不锁死纹理形态 |
| **D-006 B** | 两个体积主云层共享一次相机视线积分；高层薄卷云走廉价光学贡献 | **优先候选**；逻辑云层独立，允许单一主积分器 |
| **D-007 A** | Shape 128³ R8、Detail 32³ R8、分层密度采样 | **仅为初始资源假设**，并非已验证最佳规格 |
| **D-008 B** | 单一 Compute Cloud Ray March，基于层段/MaxMip 跳空，前向累积、早停；无独立 Indirect Work Queue | **优先候选**；若 GPU 数据证明工作量问题突出可修改 |
| **D-009 B** | 2D 太阳方向光学厚度缓存（BSM 候选），服务云自阴影/地表/可选消费者，并允许少量局部太阳查询 | **受 D-022 限定**；`Cloud Solar Transport` 为必需契约，BSM 非必需 |
| **D-010 B** | Near/Far 两级 Sun-Space BSM，不采用虚拟页表 | **可比较的缓存候选**，不再强制实施 |
| **D-011 A** | BSM 输入实际变化时重建，未变化复用；不默认做逐帧增量/时域更新 | **条件性候选**；持续风平流可能使光学结果每帧变化，不能承诺免费缓存 |
| **D-012 B** | 统一 Physical Environment + 专业 Atmosphere/Cloud/Fog 模块 + 光学统一合成 | **冻结架构**；专业算法独立，不等于独立最终全屏成像链 |
| **D-013 B** | World 共享物理/长寿命资源；View 持有观察相关时域历史；FrameGraph 组织当前帧瞬态产品 | **冻结架构**；空间覆盖相关的缓存按作用域复用，不盲目全 World 唯一 |
| **D-014 C** | 高度融合的 Environment / Lighting GPU 主链 | **冻结目标**；融合针对执行成本，绝不强制万能单 Shader |
| **D-015 B** | 单一 Environment Resolve + 分段光学传输契约，复用 Atmosphere LUT | **冻结物理语义**；对重叠介质统一消光与散射，不把多张完整 HDR 生硬相加 |
| **D-016 B** | Cloud-Aware Sky Lighting 共享给 Surface、SSSR；物理太阳直射单独计算 | **冻结架构**；环境 IBL 不能来自最终帧屏幕图，也不能重复计入太阳圆盘 |
| **D-017 B** | 有限结构变体 + 基于真实消费者的 FrameProgram 产品裁剪 | **冻结架构**；关闭模块时移除执行与资源工作，普通天气数值不爆炸式编译 |
| **D-018 B** | Weather-Driven Environment Renderer；Weather State 内置，Rain/Snow/Wetness/Lightning 等独立扩展 | **冻结能力边界**；不要求第一版实现外部效果 |
| **D-019 B** | Scene Weather State + 确定性 Timeline；外部时间驱动、统一快照发布 | **冻结控制权**；渲染帧/多 View 不推进天气 |
| **D-020 B** | Atmosphere LUT + 分层 Global/Local Fog + 按需 Volumetric Lighting + 统一光学合成 | **冻结职责**；不让普通雾始终支付完整三维灯光成本 |
| **D-021 B** | 深度感知独立透明消费域，Water/Particles 按需共享环境光学传输 | **冻结接口、实施可后置**；现有 VB 仍偏向 Opaque/MASK |
| **D-022 B** | 固定 Cloud Solar Transport 消费契约；BSM 是优先候选，详细设计比较成本后**只选一个最终生产方案** | **覆盖 D-009～D-011 的强制性**，禁止双实现常驻 |
| **D-023 B** | Physical Weather / Authored HDR 明确环境来源；空间作用域及版本感知的 World 级缓存和 View 级选择 | **冻结架构**；不是互斥掉所有太阳灯光，而是天空辐射权威唯一 |
| **D-024 B** | 统一 `EnvironmentResolvedHDR` + `FinalTemporalFacts`；复用现有 FSR3/Temporal，先合成再最终重建 | **冻结最终交付契约**；允许效果内部局部时域去噪，但不重复全画面 TAA |

### 决策优先级与覆盖关系

- **D-012～D-024** 是最终架构基线；**D-001** 是最终产品目标。
- **D-002～D-011** 是云模块优先技术方案，尤其 D-007 的尺寸与 D-009～D-011 的 BSM 形态须在模块级性能审查中重新论证。
- **D-022 优先于 D-009～D-011 的缓存强制性**；原方案保留在参考库中，不形成永久 GPU 工作义务。
- **D-023 优先于现有源码的 Physical/Authored 隐式并行逻辑**；新实现必须选一个权威天空来源。
- **D-024 优先于现有“Surface Temporal Facts 早于 Sky/Aerial”的最终消费顺序**；可保留 SSSR 所需的早期事实，但最后 FSR3 消费的元数据必须是合成后有效的。

---

## 2. 产品目标、非目标与质量原则

**产品目标**：大场景户外物理太阳、大气、晴/阴/多云变化、两层主云/高层卷云、动态云影、云参与材质 IBL 和 SSSR、全局低空雾、局部体积与按需光束、天气时间可控、最终 HDR 和时域成像一致。

**非目标**：完整气象 CFD、全球实时天气模拟、水文积雪物理、大范围粒子天气一体化框架、可任意混合多个环境来源的编辑器系统、为 Surfel GI 构建必需云产品、立即完成复杂折射玻璃/水面/透明 OIT。

**设计原则**：

1. 性能和物理一致性同等重要；不追求“越复杂越 AAA”。
2. 分离**物理语义、数据所有权、GPU 计算形态**，禁止同名概念在不同域含义不同。
3. 倾向单路径重构和删除不必要的旧模块，不保留两套都工作的环境合成。
4. 不为开发阶段制造繁重的治理层、重复接口包装或频繁整链重测试。
5. 实现技术可迭代，性能假设必须能被真实计数与 GPU 时间证伪。

---

## 3. 总体系统架构

```mermaid
flowchart TD
    UI["Application / Editor / Simulation Time"] --> WS["Scene Weather State + Deterministic Timeline"]
    PE["Scene Physical Environment / Solar Authority"] --> PUB["World Environment Snapshot"]
    WS --> PUB
    EM["Explicit Environment Source: Physical / Authored / None"] --> PUB

    PUB --> ATM["Atmosphere LUT / Sky Base"]
    PUB --> WE["Weather Field / Cloud Layers"]
    PUB --> FG["Global Fog / Local Media"]
    ATM --> LIT["Environment Lighting"]
    WE --> LIT
    WE --> CST["Cloud Solar Transport"]
    PE --> CST

    LIT --> SURF["Native Surface / IBL"]
    CST --> SURF
    VSM["Existing Geometry VSM"] --> SURF
    SURF --> SSR["SSSR / Opaque HDR"]
    LIT --> SSR

    ATM --> OT["Environment Optical Transport"]
    WE --> OT
    FG --> OT
    SSR --> RES["Unified Environment Resolve"]
    OT --> RES
    TRANS["Optional Transparent / Water / Particles"] --> RES
    OT --> TRANS
    RES --> HDR["EnvironmentResolvedHDR"]
    RES --> TF["Environment Temporal Contribution"]
    SURF --> TF
    TF --> FINAL["Final Temporal Facts"]
    HDR --> FSR["Existing FSR3 / Temporal"]
    FINAL --> FSR
    FSR --> POST["Radiometry / Bloom / Present"]
```

图为**逻辑产品依赖**，非每一个框对应独立的 full-screen pass。虚线或可选消费者在 FrameProgram 的编译需求阶段裁剪；Cloud Solar Transport 的内部生产者可以是 BSM，也可以是其他经过性能论证的方法。Surfel GI 有意不在必需链路中。

### 3.1 最小的三条公共契约

1. **Environment State**：`{ sourceMode, sceneGeneration, weatherRevision, evaluationTime, sunRevision, atmosphereRevision, localMediaRevision, deviceEpoch, ... }`，字段是**语义示意**而非冻结的 TypeScript ABI。快照由 World 统一确定，View 不变更物理时间。
2. **Environment Lighting**：未曝光的太阳辐照与云透射语义、未曝光的方向性环境辐射与粗糙度/漫反射过滤产品，消费端不知晓 BSM 或天空缓存内部组织。
3. **Environment Optical Transport**：某路径或有效空间段的介质透射、入射散射、距离和覆盖/有效性规则；供 Environment Resolve 及未来透明消费者使用。

**这三个契约是架构，不是要求建立三个“大经理类”。** 实际代码应复用现有 `Scene`、`WorldRenderState`、`ViewRenderState`、`FrameProgram`、`PhysicalEnvironmentRuntime` 及 GPU 资源发布生命周期。

---

## 4. World / View / FrameGraph：资源所有权和一致性

| 对象 | 所有者 | 版本/失效依据 | 消费者 | 约束 |
|---|---|---|---|---|
| Weather authored/procedural 输入 | Scene / World | 天气配置、天气内容及求值时刻 | Cloud/Fog/外部天气效果 | 不随 Renderer.render 自动 Tick |
| Atmosphere LUT | World Physical Environment | 真实大气配置、Device Epoch | 太阳光、Sky、Media | 不因纯风场相位变化重建 |
| Weather Field、静态 Noise | World | 纹理内容/程序化规则与变更版本 | 各 View 云计算、光照 | 风场平流优先改变采样坐标 |
| Cloud Solar Transport 缓存（若使用） | World 长寿命资源，可按范围建立实例 | 光空间覆盖、天气相位、太阳方向、有效性 | Surface/云/雾等 | 跨 View 复用条件必须显式 |
| Sky Lighting / IBL 缓存 | World 管理缓存集合 | 环境来源、物理/天气状态、探针位置作用域 | Surface、SSSR | View 绑定合适 Probe，不盲取当前 Active |
| View Camera、Depth、Opaque HDR | View/FrameGraph | 当前观察与当前提交 | Cloud、Fog、Resolve、SSSR | 几何 Depth 保持原始语义 |
| Cloud/Fog 的观察历史 | View 对应效果所有者 | 相机、环境输入、作用域、设备、提交状态 | 各自时域降噪 | 不跨 View 共享 |
| Final HDR、Final Temporal Facts | FrameGraph 本帧产品；历史由 View 管理 | 一次 FrameProgram | FSR3 | 消费时语义必须一致 |
| FSR3、Exposure、SSSR History | View 现有所有者 | 现有 TemporalFabric / 各效果版本 | 本 View | 保留提交和回退边界 |

**多 View 协议**：同一 Scene、同一世界时间发布一份物理快照；两个相机可以共享 Atmosphere LUT、天气纹理，并按位置和更新版本复用/分叉天空 IBL 或云太阳光缓存。各 View 的 Cloud View、Fog View、时域 History、曝光不得混合。若要求不同世界时间，视为不同环境快照，不复用未经验证的动态光照缓存。

**GPU 提交协议**：所有长寿命资源按照 prepare/stage → encode → submit/commit 或 abort → fence retire 的现有规则发布；不得在未完成的 GPU 读取中就地覆盖；旧资源回收由已有 Renderer/GPU 会话负责编排。

---

## 5. 物理/创作环境来源及太阳光照唯一性

正式天空来源模式：

- `PhysicalWeather`：Atmosphere + 动态云 + Cloud-Aware Sky Lighting；太阳物理输入属于 Scene Physical Environment。
- `AuthoredHDR`：创作 HDR 为天空/IBL 权威来源；太阳若启用必须显式配置，不能隐式补进第二套 Physical Sky。
- `None`：环境辐射和无需的 LUT/Cloud 生产工作被裁剪，诊断场景可用。

权威唯一性：同一 View 的背景、Surface IBL、SSSR Miss 必须使用同一环境来源语义。Sun Direct 单独计算，不能将太阳圆盘光强既当直射光又原样融入 IBL，造成高光重复。任何 Art-Directed 混合必须作为未来显式功能重新评估，非本基线默认能力。

```text
Direct Solar = Atmospheric Sun Irradiance × Cloud Solar Transmission × Geometric Visibility
Sky Environment = Atmosphere/Cloud directional radiance (without double-counted solar direct)
Final View = Opaque + sorted/overlapping participating media + optional transparent contributions
```

第一行只是**结构关系**，不声明所有可见性都是同一个标量、处处适用同一个过滤核，或没有相位/角度依赖；实现应据受光点和光照方向选择合适采样语义。

---

## 6. Weather State 和 Time：唯一权威模型

- **Scene Weather State** 管理天气 authored 与 procedural 参数及 Weather Timeline；Application/Editor/Simulation 提供绝对世界时间。
- Weather Timeline **确定性求值**。相同输入与时间应产生等价状态，不依赖上次渲染了多少 View 或 GPU 帧。
- 太阳方向及物理辐照仍来自 `Scene.physical_environment`；Time-of-Day 控制器可以同时影响太阳和天气，但它不隐式改写 Cloud/Fog 内部的另一份太阳状态。
- 为避免无谓失效，区分：**authored内容变更**、**程序化规则变更**、**风相位/求值时间变化**、**太阳变化**、**相机观察变化**、**分辨率变化**。各生产者只订阅真正影响自身的子集。
- 连续风位移不是 Weather Map 内容变化，也不应令 Atmosphere LUT 反复重建；但对“采样相位敏感”的光学缓存仍可能是**每帧变化**，必须在成本模型中计费。
- Weather/Sun/Cloud/Fog GPU 输入的发布必须引用同一次一致快照或显式兼容版本；绝不能一张图使用新风而另一张使用旧云光照后仍假称“本帧一致”。

**外部效果边界**：Rain、Snow、Wetness、Lightning、植被风动/水体可以只读天气快照或事件，不得反向控制 Atmosphere/Cloud 的资源所有权。不预建巨型 Weather Event Bus。

---

## 7. Cloud：能力、逻辑层级、候选数据路径

### 7.1 云场语义

- 主目标：至少两组体积云层及薄卷云表达，支持独立高度范围、天气调制、风场运动和创作控制。
- Weather Field 是统一物理/程序化的天气分布输入；Shape、Detail 噪声提供空间密度结构；Coverage Hierarchy 可用于空区域跳过。
- 层表示、密度求值、空域加速、视线积分应分离为**概念和可复用的算法单元**；物理执行可以融合成一个 Cloud View Compute 路径。
- D-002/D-003/D-005/D-006/D-007/D-008 是优先候选，而非全部必须使用的资源形态。特别注意 MaxMip 的保守性：负载可变、坐标平流和层间叠加时不能漏掉有效密度。
- Thin Cirrus 可以作为更廉价的方向性光学贡献，不必被迫支付完整体积密度采样成本。

### 7.2 相机云渲染产品（逻辑）

| 逻辑产品 | 含义 | 典型消费者 | 是否必须独立纹理 |
|---|---|---|---|
| `CloudViewOptics` | 观察方向云辐射、透射及其有效段/遮挡关系 | Environment Resolve | 否 |
| `CloudTemporalEvidence` | 云体重投影可用性、变化/遮挡响应、可选代表性距离 | Cloud 内部重建、Final Temporal Facts | 否 |
| `CloudSolarTransport` | 太阳方向从云体到受光点/区域的传输语义 | Surface、云自身、可选 Fog | 否；可由 BSM 或其他实现生产 |
| `CloudSkyRadiance` | 提供给世界方向反射/天空 IBL 的云环境辐射 | Environment Lighting → Surface / SSSR | 否；共享方式留待模块审查 |

### 7.3 云影/BSM：必须纠正的早期假设

原 D-009～D-011 优先候选：Sun-Space 光学厚度缓存、Near/Far 双范围、无虚拟页、实际输入变化重建。**如今只作为可测方案**，不成为云模块必须输出的特定纹理布局。

最重要的物理陷阱：**地面累计光学厚度不等价于云内部某点到太阳的光学厚度**。云内自阴影必须允许从该点到太阳的局部光程，或使用含前沿/截断等足够语义的缓存近似。不能直接拿“到地面总光学厚度”乘到每个云体素上。

与 VSM 的边界：VSM 是几何体的可见性；CloudSolarTransport 是参与介质的太阳透射。两者可在消费端组合，但不合并进 VSM 虚拟页表，也不为其增加伪几何投影。

---

## 8. Environment Lighting：Surface / SSSR / Cloud 的共享规则

1. `DirectSolar`：依赖 Atmosphere Sun、Cloud Solar Transport、已有 VSM；不能再由 IBL 重算相同直射太阳能量。
2. `SkyLighting`：来自明确的 Physical 或 Authored 权威环境，供 Surface Diffuse IBL、Specular IBL 和 SSSR 环境 Miss 共享。
3. 当前 SSSR Hit 从不透明 HDR 获取，Miss 从环境辐射获取；**Sky Lighting 不能依赖本帧最终 Environment Resolve 图像**，否则造成 `SSSR ↔ Resolve` 循环。
4. 不将全局/局部 Fog 简单烘焙进环境 IBL：雾有局部空间位置、观察路径和可见深度；其光学行为属于环境传输。
5. 相同物理辐射可以以不同过滤/近似形式提供给不同消费者，但不能各模块都维护一套不知彼此状态的动态云计算。
6. Dynamic Cloud IBL 更新机制必须单独建模。**“天空基底重用 + 动态云变化”不等于“每帧全套 GGX 卷积免费”**。

---

## 9. Atmosphere、Fog、Cloud 的统一光学传输

### 9.1 光学片段契约

对沿同一视线、空间顺序确定且不重叠的光学段，定义：

\[
\mathcal{O}_i=(L_i,T_i),\qquad L_{a\oplus b}=L_a+T_aL_b,\quad T_{a\oplus b}=T_aT_b
\]

其中 `L_i` 是该段朝向相机贡献的辐射，`T_i` 是通过该段的透射率。`L_i` 应在统一色彩工作域表达，进入最终图像时正确应用 Pre-Exposure；`T_i` 不参与曝光。

**重要限制**：Cloud/Fog/Atmosphere 可能同时占据同一段空间，不能把重叠介质误作顺序互不相交的三个透明层。对于重叠段至少需满足：

\[
\sigma_t^{total}=\sigma_t^{atmosphere}+\sigma_t^{added\ fog}+\sigma_t^{cloud}
\]

并对散射源项和最终透射作一致的近似/联合求值。Weather Fog 只能代表 Atmosphere 基底**额外新增**的介质，避免重复定义同一空气气溶胶。

### 9.2 模块职责

- **Atmosphere**：物理天空、太阳光穿大气、地平线/Aerial 大尺度散射，优先 LUT。
- **Global Fog**：低空大范围湿雾/高度雾/能见度变化，成本不应固定等同完整 Froxel Lighting。
- **Local Media**：局部雾、烟、体积参与介质，与世界实体或变换关联。
- **Volumetric Lighting**：只在需要局部光束、太阳阴影雾和空间灯光散射时参与。复用 LightDatabase 语义，必要时读取 VSM，但独立判断对体积空间的覆盖有效性；不假定 Surface 光源工作列表可直接用于雾采样点。
- **Cloud**：天气驱动的云体辐射、透射、太阳遮挡；与全局雾按正确空间关系合成。
- **Environment Resolve**：对准不透明 HDR、相机深度以及所有有效光学段做最终颜色解释，不重新运行另一遍已处理的大气成像。

### 9.3 替换旧 Sky/Aerial 的规则

当前 `PhysicalSkyPass` 为背景像素绘制物理天空，`AerialPerspectivePass` 再处理几何深度上的场景 HDR。新链必须使旧成像职责被统一 `Environment Resolve` 替代；可**复用**其 LUT 查询/数值函数，但不能让旧 `Aerial HDR` 继续作为“原始无大气背景”供新 Resolve 再加工。

---

## 10. FrameGraph：最小有效主链、产品与消费者

### 10.1 目标 DAG

```mermaid
flowchart LR
  SNAP["Published Environment Snapshot"] --> BASE["Atmosphere / Weather / Media Inputs"]
  BASE --> SOL["Solar Transport"]
  BASE --> SKY["Sky Lighting"]
  SOL --> SURF["Surface"]
  SKY --> SURF
  SURF --> SSR["SSSR"]
  SKY --> SSR
  BASE --> OPT["View Optical Transport"]
  SSR --> RES["Unified Resolve"]
  OPT --> RES
  RES --> F["Final Scene HDR + Temporal Facts"]
  F --> T["FSR3"]
  T --> P["Post / Present"]
```

逻辑 DAG 必须无环；Camera Depth 可以由 Visibility 阶段提供并被 Cloud/Fog/Resolve 读取；云太阳遮挡**不依赖**已经计算的 Surface HDR。

### 10.2 需要明确表达的逻辑产品

| 产品（候选名字） | 源 | 消费 | 数据域 | 备注 |
|---|---|---|---|---|
| `EnvironmentSnapshot` | Scene / World | 全部环境生产者 | world state / CPU+GPU | 不作为 per-pixel 纹理 |
| `CloudSolarTransport` | Cloud Lighting | Surface / 可选体积光照 | light-space / coverage | BSM 形态待定 |
| `SkyLighting` | Atmosphere + Clouds / Authored | Surface、SSSR | directional/world-space | 位置相关 Probe 需作用域 |
| `CloudViewOptics` | Cloud Renderer | Resolve | view-space | 可与 Fog/Resolve 融合 |
| `FogViewOptics` | Fog/Volumetric Lighting | Resolve | view-space | 普通雾不得强制大网格 |
| `EnvironmentOpticalTransport` | 组合光学契约 | Resolve / optional transparency | path/segment | 可能是程序接口+可选 GPU Product |
| `EnvironmentResolvedHDR` | Resolve | FSR3、曝光/后处理 | `internal-full`; working-linear pre-exposed | 最终 HDR 权威出口 |
| `FinalTemporalFacts` | Surface facts + Environment contributions | FSR3 | internal-full semantic | 不一定新增全屏资源 |

现有 `FrameProductFact.domain` 主要是 `internal-full/internal-half/output-full/gpu-work`，**光空间和方向环境产品应拥有明确作用域或 Product Contract**。实现可将长寿命环境数据作为 import resource + binding roles，而不强迫把它们全部当成屏幕纹理或扩充完整的全图格式枚举。

### 10.3 运行时裁剪/降级规则

| 配置 | 必需逻辑 GPU 工作 | 不需要的工作 |
|---|---|---|
| Physical only | Atmosphere + Sky/Surface + Resolve | Cloud、Weather 云采样、Fog Volumetric Lighting |
| Physical + Clouds | Cloud View、云自身光照；有消费者时 Solar/IBL | 无 Fog 工作，若无受光消费者不强制 IBL |
| Physical + Fog | Atmosphere + Fog + Resolve | 无 Cloud Map/Cloud Shadow |
| Clouds + Fog | 复用 Sun、Weather、Atmosphere 物理输入，在 Resolve 统一成像 | 不重复 Sky/Aerial 叠加 |
| Authored HDR | HDR 天空和对应 IBL，显式灯光/可选介质消费 | 不隐式生成第二套物理天空 |
| No environment | 最小 Surface / Debug | 无环境 LUT、Cloud/Fog 主链 |
| FSR3 bypass | HDR 直接交给 Post，仍保留需要的历史正确性 | 不执行无用的重建工作 |

编译变体只包含**功能拓扑变化**；风速、覆盖率、湿度等普通数值留在数据绑定。禁止为每个天气滑块生成 FrameProgram 新 Key。

---

## 11. Final HDR 与 Temporal/FSR3 契约（D-024 冻结）

### 11.1 最终输出

- `EnvironmentResolvedHDR`：**全内部分辨率**、working-linear、pre-exposed，包含最终相机视线上的 Surface/SSSR、天空、云、雾与可选透明贡献。
- `FinalTemporalFacts`：针对**该份最终 HDR 内容**的有效 Motion、Validity、Reactive/Transparency、必要的局部遮挡/变化事实；不能只复用尚未添加云雾之前的 Surface 写入结果。
- Geometric Depth：仍是 Visibility/Surface 的真正 Reverse-Z 不透明深度；不要让云有效光学深度覆盖几何深度。
- Cloud Optical Depth / Representative Distance：若需要独立描述，使用单独语义；雾未必有唯一深度。
- FSR3：现有最终 Temporal Reconstruction 的唯一消费点。允许 Cloud 内部有为低采样积分而设计的局部重建，但不建设与 FSR3 同级的整帧独立 TAA。

### 11.2 两阶段时域事实，避免依赖环

当前 SSSR 需要在 Surface 之后使用早期的 Motion/Identity；所以新的合理结构是：

1. **Surface Temporal Facts**：Native Surface 发布本征几何运动、身份和响应；SSSR 可读。
2. **Environment Resolve**：Cloud/Fog/Transparent 根据观察路径补充 Temporal Evidence，同时输出最终 HDR。
3. **Final Temporal Facts**：在最终 HDR 生产后完成必要的合并/修正，交 FSR3 使用。

**不能**把早期事实完全推迟到 Resolve 之后，否则 SSSR 会形成依赖环；也不能继续让 FSR3 永远消费不透明阶段的事实。

### 11.3 历史失效和曝光

- 云随风连续运动 ≠ 每帧全局 TAA History Reset；使用局部运动/反应性/有效性证据。
- 突发天气变化、相机切换、环境来源改变、Device Epoch 等才可能导致对应范围历史失效。
- View 所属 Cloud/Fog History 与 `TemporalFabric` 的有效性、回滚/提交边界一致，但不强制每种效果独占 Ping-Pong 纹理。
- 未曝光的世界天空缓存与每个 View 的预曝光系数分开；`T` 无量纲，辐射 `L` 与 Surface 的 HDR/Pre-Exposure 约定一致。
- 曝光 Metering 对重建后最终 HDR 负责；Debug 预览的 unit exposure 特例不得偷偷改变生产环境中的计量语义。

---

## 12. 透明、水面、粒子接口（D-021）

当前 Native Visibility Buffer 的语义是 Opaque + Alpha-Masked 的单层可见表面。`BLEND` 在 glTF Loader 被解析，但并不代表已有完整透明混合链；正数 `transmissionFactor` 目前由 Loader/CanonicalMaterial 拒绝并提示缺少独立 Transmission Provider。

基线规定：

- MASK 继续属于现有 Visibility/Surface，不必引入排序。
- Transparent Alpha Blend 采用独立可选消费域，在正确深度读取介质传输。
- 水面/折射允许专用阶段消费不透明 HDR、Depth、Sky Lighting 和 Media Transport；其透明度和折射不等同普通 Alpha Blend。
- 面片烟雾粒子与真正参与介质的体积烟雾不得无条件重复贡献散射。
- 没有透明对象时，这些阶段**不进入 FrameGraph**；不为未知未来场景建设常驻的 K-buffer、Depth Peeling 或 OIT 平台。

实现独立但光学语义统一；真正复杂透明排序算法的选择留待未来相应模块详细设计。

---

## 13. 工程冲突清单与必须删除的设计负担

### 13.1 已知源码冲突

1. **旧 Sky → Aerial → FSR3 链**与目标统一 Resolve 重复：替换旧图像合成职责，复用数值函数，不让两条链同时生效。
2. **Physical / Authored 隐式共存**：Renderer 目前可能让二者同时为真，Surface/SSSR 优先 Authored IBL，但 Physical Sky/Aerial/太阳仍启用。必须改为显式单一天空环境来源。
3. **World IBL 绑定 First View Probe**：同一 World 一次 View Batch 里只有首个 View 调用 PhysicalEnvironmentRuntime.record，所选相机探针不保证适合所有 View。应按空间覆盖/版本选择 Probe。
4. **时域元数据早于环境成像**：Native Temporal Seed / Classification 先于 Sky/Aerial，当前 FSR3 输入不能直接保证动态云雾响应正确。必须补充 FinalTemporalFacts。
5. **SceneVolumetrics 变更通知不完整**：目前加 volume 递增 version；修改已有 volume 的字段可能没有统一脏记录，后续 Local Media 接入应设计显式修改语义。
6. **天空 IBL 动态更新成本**：物理 IBL 会随太阳/相机 Probe 变化重录，需要避免直接被每帧天气相位牵引到全套天空卷积。
7. **Surfel GI 是可选**：当前 FrameProgram 存在 `indirect-diffuse` 等 GI 产品，环境主链不能依赖这些产品才能存在。

### 13.2 不应引入

- `WeatherGpuCoordinator`、新一代 `EnvironmentSubsystemRegistry`、独立全局 `TemporalFabricV2`；
- 同时保留两套完整 Cloud Solar Shadow 生产者；
- 将 Local Fog、Global Fog、Cloud、Atmosphere 全部强制放入一个昂贵的 per-step 密度循环；
- 为每个环境模块强制创建同分辨率的中间 HDR；
- 每次天气变化全量重建 LUT/IBL/BSM/Cloud Field；
- 在旧 Sky/Aerial 链后再叠加一套“新云雾 Final Composite”；
- 在全部模块设计前进行重型跨场景性能测试、因测试桩阻塞整体重构。

---

## 14. 模块详细设计顺序：审查优先 vs 实施依赖

### 14.1 先审查的顺序

1. **Module A · Weather / Cloud Core**：Scene Weather、Timeline、Weather Field、云层表示、空域加速、相机 View Optics、候选密度/积分性能模型。
2. **Module B · Environment Lighting**：Cloud Solar Transport 的唯一最终实现、BSM 与替代方案成本比较、Cloud-Aware Sky Lighting、SSSR/Surface 共享。
3. **Module C · Fog / Local Media / Volumetric Lighting**：介质语义、照明影响范围、Atmosphere 重叠约定、是否需要三维计算域及裁剪。
4. **Module D · Environment Resolve / Temporal**：最终光学段、一次性替换旧 Sky/Aerial 成像职责、Final HDR + Final Temporal Facts 接入 FSR3。
5. **Module E · Integration & Evidence**：最终源码修改计划、移除旧链、资源生命周期、真实 GPU 时间/带宽/质量闭环。

这是**详细设计审查顺序，不是严格的代码开发顺序**。关键依赖契约可提前固定；实际重构按大模块一次替换和整体连接，避免为每个小步骤追加过度验证。

### 14.2 建议的实施连接顺序

- 先落世界状态/快照与明确的 FrameProgram 产品语义，避免后面重写时间与所有权；
- Cloud Core 提供独立的 View Optical Contribution，不先强行实现完整天空 IBL/云阴影缓存；
- Environment Lighting 的共享产品闭合 Surface/SSSR 和 Cloud 自光照；
- Fog 按统一光学段接入；
- 统一 Environment Resolve 和 Final Temporal Facts **一次性取代**旧 Sky/Aerial 路径；
- 最后场景集成、可观察计数、GPU profiler 和视觉验收。

不需要长期保留旧/新路径兼容层；必要时以开发分支逐步修改，在整条逻辑链路完成后再集中执行整场景重测。

---

## 15. 首个详细设计模块的准入清单：Weather / Cloud

首模块必须完成以下设计项，才能进入真正 GPU 重构：

1. **源码地图**：Scene Physical Environment / SceneVolumetrics / GPUSceneEnvironmentContext / WorldRenderState / RendererCore / FrameProgram / FrameProgramLowering；逐文件确定新增/复用/删除职责。
2. **Weather Authoring ABI**：明确纯参数、区域 Weather Field、Procedural Field、外部 Timeline 与 Scene 修改版本；强制 World 统一单位系统。
3. **Cloud Layer Contract**：逻辑层、时间、太阳方向、局部密度、空段界定与 View Optical Contribution；主积分实现后选，不引入专用全局模块注册器。
4. **Coverage 保守性**：高度层边界、风相位、MaxMip 更新语义、无云场景短路与云层重叠。
5. **无光照闭环的候选成本**：先估算云视线积分密度查询与显存/带宽，再补 Sun Transport 和 IBL 的成本；避免一次模型估计把不同生产者混合在一起。
6. **时域证据契约**：天气相位与 Motion、代表性深度、局部 Reactive 对应关系；先设计语义，后决定历史格式。
7. **明确不做**：VSM 重构、Surfel GI 接入、OIT、通用天气插件系统和完整 CFD。

推荐可观测项：候选 Cloud View Ray 数、活跃/跳过/终止步数、密度函数分层命中、Weather/Noise 纹理采样数、Cloud/Lighting/Resolve GPU 时间、云环境图更新次数、云太阳光产品的复用命中与覆盖面积、FrameGraph 临时/长寿命显存、移动相机/风时的时域伪影。**先定必要的计数事实，主链完成后集中用真实场景验证**。

---

## 16. 性能建模原则与示例（仅理论，不是跑分）

总体 GPU 时间按生产者拆解：

\[
T_{environment}\approx T_{weather}+T_{cloud\ view}+T_{solar\ transport}+T_{sky\ lighting}+T_{fog}+T_{resolve}+T_{temporal\ increment}
\]

上式只是一阶工作量归因，**不保证 GPU 时间严格相加**：设备调度、带宽争用、缓存、异步队列、已有 Pass 融合等都可能改变实际总时间。Atmosphere LUT 等不随帧变化的成本应按真正更新频率统计，而不是无条件计入每帧。

若内部分辨率为 `W×H`，云渲染横/纵各缩小 `s` 倍：

\[
N_{rays}=\lceil W/s\rceil\cdot\lceil H/s\rceil,\qquad
N_{density}\approx N_{rays}\cdot \overline{S}_{active}
\]

其中 `S_active` 是剔除、跳空与早停后的有效密度求值次数。不能将循环迭代数直接当成所有像素实际纹理读取数。

**说明性算例（非最终选择）**：1920×1080 的 1/4 宽 × 1/4 高是 480×270 = 129,600 条云视线。如果平均每条有效 24、48、96 次密度求值，分别约为 311 万、622 万、1244 万次密度求值；每次密度求值还可能读取多个 3D Noise、Weather Map 和太阳光数据。这只是工作量数量级，**不能直接换算毫秒**。提高分辨率、增加高频细节和二次太阳采样的乘法效应必须单独计价。

D-007 假设的 `128³ R8` Noise 约 2 MiB、`32³ R8` 约 32 KiB（未含 Mip/对齐），这意味着简单形状纹理的常驻显存并不必然是主要瓶颈；3D 随机采样与多个太阳光查询更可能带来带宽/纹理吞吐压力，但仍需测量确认。

太阳方向缓存的一阶成本：

\[
T_{solar}\sim N_{light\ texels}\cdot\overline{S}_{sun}\cdot C_{density}+T_{filter}+T_{publish}
\]

其收益主要来自**替代了多少消费端的重复太阳查询**，而不是仅仅“用了缓存”。如果只有少量消费者、视线分辨率已低、云天气变化频繁，BSM 的全域重建不一定合算。

天空环境光的一阶成本：

\[
T_{sky\ lighting}=T_{source\ update}+T_{directional\ filter}+T_{publication}
\]

对于动态云，应分别记录基础 Atmosphere 变化率和云辐射变化率；不要将现有 `PhysicalSkyIblResources` 全套滤波每帧视作无成本工作。

**最低限度性能证据**：云主积分 GPU ms、Solar Transport GPU ms、Sky Lighting Update GPU ms、Resolve GPU ms、Temporal Increment GPU ms；各模块启停对比；近景/远景、多云/晴天、风动/静态、主 View/双 View 场景；以及 GPU显存峰值与瞬态写入带宽。没有这些数据不承诺“性能提升多少”。

---

## 17. 代码证据索引（本次 GitHub 源码检查）

- [Scene.ts：Physical Environment 与 SceneVolumetrics](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/scene/Scene.ts)
- [PhysicalEnvironmentState.ts：物理输入、Snapshot 和版本](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/environment/PhysicalEnvironmentState.ts)
- [PhysicalEnvironmentRuntime.ts：Atmosphere/IBL stage、commit、abort](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/environment/PhysicalEnvironmentRuntime.ts)
- [PhysicalSkyIblResources.ts：探针位置参与缓存和卷积资源](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/environment/PhysicalSkyIblResources.ts)
- [WorldRenderState.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/WorldRenderState.ts)
- [ViewRenderState.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/ViewRenderState.ts)
- [RendererCore.ts：First World View、程序构建、多 View 共享及提交](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/pipeline/RendererCore.ts)
- [FrameProgram.ts：产品与依赖、拓扑剪枝](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgram.ts)
- [FrameProgramLowering.ts：Native Surface、SSSR、Sky、Aerial、FSR3 真实顺序](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgramLowering.ts)
- [FrameProgramBindings.ts：发布时有效性校验](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgramBindings.ts)
- [GPUSceneEnvironmentContext.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GPUSceneEnvironmentContext.ts)
- [GPUVolumetrics.ts：局部体积记录上传](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GPUVolumetrics.ts)
- [PhysicalSkyPass.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/passes/PhysicalSkyPass.ts)
- [AerialPerspectivePass.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/passes/AerialPerspectivePass.ts)
- [TemporalFabric.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/TemporalFabric.ts)
- [NativeTemporalSeed.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/temporal/NativeTemporalSeed.ts)
- [native_temporal_seed.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/shaders/native_temporal_seed.ts)
- [Fsr3UpscalerRuntime.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts)
- [TemporalHistoryRegistry.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/TemporalHistoryRegistry.ts)
- [gltfMaterials.ts：OPAQUE/MASK/BLEND 与 Transmission](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/loaders/gltf/gltfMaterials.ts)
- [CanonicalMaterial.ts：独立 Transmission Provider 前提](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/material/CanonicalMaterial.ts)

### 外部设计参考（仅作设计比对，不等于逐行移植）

- [Takram three-geospatial / Clouds README](https://github.com/takram-design-engineering/three-geospatial/blob/main/packages/clouds/README.md)：Cloud、BSM/temporal resolve、Aerial 与大气光学传输；其 API/后端与 WebGPU EEngine 不同，须适配。
- [Takram Clouds shader](https://github.com/takram-design-engineering/three-geospatial/blob/main/packages/clouds/src/shaders/clouds.frag)：BSM 对云内光学厚度采用更细致的局部距离关系，不能直接用地面累计光学厚度替代。
- [Unreal Engine Volumetric Cloud](https://dev.epicgames.com/documentation/unreal-engine/volumetric-cloud-component-in-unreal-engine)：云层、天空物理光、动态昼夜和 Sky Light 的工程集成。
- [AMD FidelityFX FSR3](https://gpuopen.com/fidelityfx-super-resolution-3/)：最终上采样、运动矢量和反应性输入；EEngine 应以自身已移植的 FSR3 实际 ABI 为准。

---

## 18. 从这份文档继续工作的方式

1. 这份文件是**总体架构冻结基线**；后续不再开启 D-025 的总体架构投票，也不扩大首版能力边界。
2. 下一份产物应是 `Module A — Weather/Cloud 详细设计与性能模型`，首先对实际代码的所有权和缺口进行定位，其次比较 Cloud 密度、空段跳过、太阳光与环境光候选路径的 GPU 成本。
3. 模块级可以提出新的**算法/实现选择**；若确有证据与本基线冲突，应说明证据并修正文档相应章节，而非被原决策束缚，也不要同时保留两个正式生产路径。
4. 待所有关键大模块的生产/消费/生命周期可连成完整主链，再集中实施和实景性能验收；不以无意义的重复重测试阻塞开发。

**最终判定**：D-001～D-024 已足以结束 EEngine 天气环境系统的总体设计；接下来必须转为源码级的算法组织和可证伪的性能论证。


---

## 附录 B：用户上传的《Weather & Cloud Module A v0.1》全文原样保留

> 本附录属于候选实现与性能建模的启动稿。BSM、动态 IBL、Noise/MaxMip/Ray March 等算法参数仍需实际成本审查。

# EEngine — Module A / Weather & Cloud Core
## 源码级详细设计启动稿与 GPU 成本模型 v0.1

> 2026-11-07 · **状态：模块详细设计启动稿，非最终算法选型、非实测性能报告。**  
> 主约束：[`EEngine_Environment_D001-D024_High_Level_Architecture.md`](./EEngine_Environment_D001-D024_High_Level_Architecture.md)  
> 源码目标：[bigbigbig2/EEngine](https://github.com/bigbigbig2/EEngine) `master`（审查时 Git Tree SHA `d2eea8e3b4dd78f1c2490d0d0749f413c3c08e90`）。  
> 本模块只为 Weather / Cloud 确定源码边界、数据流与量化模型。**BSM、动态云 IBL 的最终实现选择属于 Module B，不能在这里先承诺。**

---

## 1. 模块目标与验收边界

构建大型户外、Weather-Driven 的物理云场和相机云光学计算：统一 authored/procedural 天气输入，确定性的世界时间求值，双主云层和廉价高层卷云逻辑，天气/风平流，空区域加速及高性能 Cloud View Integrator。向后续 Lighting / Resolve/Temporal 模块发布**明确语义的契约**，但不越界建设第二套光照或时域框架。

当前模块阶段**不宣称已经具备**：正式 GPU Cloud Renderer、BSM、动态云 IBL、Fog/Volumetric Lighting、Final Cloud-Fog Resolve。首轮设计需明确这些边界，为后续一条主链相连做准备。

成功条件不是单张截图好看，而是：

1. 天气在同一世界时间下确定性、跨 View 物理输入一致；
2. 无云时没有云主积分工作；云在几何后不穿透 Geometry Depth；
3. 能正确表达多云层的空间前后关系和相机在层内情况（后者正确性必要、非首要性能特例）；
4. 云 View 输出的辐射与透射含义不依赖旧 `PhysicalSkyPass` 或旧 `AerialPerspectivePass` 最终颜色；
5. 云太阳光、云环境光可以从当前天气分布得到真实需求数据，但不在本模块就强制 BSM 形态；
6. 所有显存和 GPU 工作成本均可根据产品、像素工作量和更新频率独立归因。

---

## 2. 真实代码地图：从哪里改、哪里不能乱改

| 文件 | 本次已确认的实现 | Module A 设计动作 |
|---|---|---|
| [`engine/src/scene/Scene.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/scene/Scene.ts) | `Scene.physical_environment`；`Scene.volumetrics`；后者只有基本 volumes/add/version | 增加 Scene 权威 Weather 状态/Timeline 的最小入口；**不**让 View 持有天气 |
| [`engine/src/render/environment/PhysicalEnvironmentState.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/environment/PhysicalEnvironmentState.ts) | `PhysicalEnvironmentInput` 的 Sun、`worldToUnit`、天空亮度，及 Snapshot/发布状态 | 复用太阳权威与世界坐标单位；不在天气里创建第二份 Sun Direction |
| [`engine/src/render/environment/PhysicalEnvironmentRuntime.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/environment/PhysicalEnvironmentRuntime.ts) | Atmosphere LUT + IBL 的 `record/commit/abort`；Probe Position 参与缓存 Key | 延续提交/回滚的资源生命周期，不把风位移错误连到 Atmosphere LUT 全量更新 |
| [`engine/src/render/WorldRenderState.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/WorldRenderState.ts) | 按 Scene 持有 VSM / PhysicalEnvironment / 可选 GI | 放置 Weather/Cloud 长寿命 GPU 资源所有权（可拆小 owner，但不重复大框架） |
| [`engine/src/render/ViewRenderState.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/ViewRenderState.ts) | 每 View 的 Temporal、FSR3、SSSR、RenderTargets、曝光等 | 只添加真正 View 依赖的 Cloud Renderer 和可选 History |
| [`engine/src/render/pipeline/RendererCore.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/pipeline/RendererCore.ts) | First World View 每帧记录物理 Environment；Frame Batch 复用 World 环境 generation | 在一个 Batch 中发布一致 Weather Snapshot；各 View 可独立绑定合适空间范围产品 |
| [`engine/src/render/program/FrameProgram.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgram.ts) | 有限 `FrameProduct`、事实域/生产者、依赖检查与裁剪；目前尚无 Cloud/Fog 产品 | 增加少数真实可消费的 Cloud 产品和结构能力；普通天气参数不进入结构 Key |
| [`engine/src/render/program/FrameProgramLowering.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgramLowering.ts) | Surface、SSSR、Sky、Aerial、FSR3 当前 DAG | 预留 Cloud View 生产阶段、Depth 依赖与后续 Resolve 消费；不原样追加第二套天空后处理 |
| [`engine/src/gpu/GPUSceneEnvironmentContext.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GPUSceneEnvironmentContext.ts) | 灯光与 Local Volumetrics 数据按需准备，带 Frame 级幂等判断 | Weather GPU 输入可利用现有 Scene 环境准备与提交约定，不强制装进 `GPUVolumetrics` 的局部介质表 |
| [`engine/src/gpu/GPUVolumetrics.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/gpu/GPUVolumetrics.ts) | 仅为局部 Participating Media 打包/上传；`update(timeDeltaSeconds)` 的 delta 参数当前未使用 | **不**拿局部体积表去实现全球云层；Cloud 使用符合云场的资源表达 |
| [`engine/src/render/TemporalFabric.ts`](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/TemporalFabric.ts) | 当前 color/identity 及提交一致的 History 管理 | 云历史如有必要，应只注册语义和有效性，不开发第二套全局时域平台 |

### 源码事实与设计假设的界线

- **事实**：当前仓库的 `FrameProgramStage` 尚无 `cloud` / `weather`；`FrameProgramLowering` 的当前环境主链为 `Surface → SSSR → PhysicalSky → Aerial → FSR3`。
- **事实**：`PhysicalEnvironmentInput.worldToUnit = 0.001` 是已有世界与大气坐标比例，不应引入另一组未协调的“km/m”的默认换算。
- **事实**：`RendererCore.render()` 仍有 `timeDeltaSeconds` 参数；Weather Timeline **不应该**自行依赖这个渲染增量来推进权威时间。
- **事实**：物理 IBL 的 Probe 与相机位置有关；动态云可能使缓存共享更复杂。
- **设计假设**：Weather Map、Noise、Coverage MaxMip、Compute Ray March 尚未在当前主链落地；必须按候选技术设计、实施和验证。

---

## 3. 最小可持续的软件边界（不是额外的引擎治理框架）

### 3.1 Scene 侧：天气真值

`Scene.weather`（名称暂定）包含**天气描述和求值能力**，不是 GPU Renderer。每个世界时间 `t` 对应同一个 `WeatherSnapshot`。允许 authored Weather Map 与 procedural Weather Source，但两者最终向 GPU 提供同一语义的天气场描述。

绝不能让用户直接通过更改一个 `WeatherMapTexture` 隐式触发大气 LUT 重算；内容/来源/求值时间分别有稳定的 revision / epoch。

建议先实现以下最小状态含义，而不是巨型参数类：

- 天气来源（authored/procedural）与可变天气分布；
- 云层有效启用掩码和天气调制；
- 风场/运动相位与确定性世界时间；
- 供雾与外部 Rain/Snow 消费的天气状态摘要（在 Module C/扩展中具体化）；
- 同一次发布与 `PhysicalEnvironmentInput` 的太阳/世界单位绑定。

**与物理太阳的关系**：Weather 不拥有第二份太阳方向。上层 Time-of-Day 可以共同更新 `scene.physical_environment` 和 `scene.weather`，但一帧编码前应冻结同一 World Environment Snapshot。

### 3.2 World 侧：天气场 GPU 资源

长寿命资源：Weather Field/Noise/必要的 Coverage Hierarchy，以及以后可能存在的云太阳光和方向性 Sky Lighting 缓存。仅在真实资源输入变化时更新。资源共享必须附带 world/environment/space coverage 的版本事实。

Weather Map 在内存中可以来自 CPU authored 或 GPU procedural，但最终 Cloud View/Lighting 应读取一套统一的数据契约，避免两套 Shader 样例长期并存。

**区分**：

- `WeatherContentRevision`：内容/程序更改；
- `WeatherTime`/采样相位：风平流与时间求值；
- `CloudLayerDefinitionRevision`：云层范围或模型修改；
- `SunRevision`：太阳位置/光照变化；
- `ViewRevision`：视角、分辨率、可见深度、相机切换。

不是要求实现五个全局计数器类，而是必须确保缓存 Key 准确表达对应变化源。

### 3.3 View 侧：云成像而非世界模拟

Cloud View Integrator 读取 World Cloud 的只读快照、当前 Camera/Depth，并输出 `CloudViewOptics`（以及按需 `CloudTemporalEvidence`）。独立 View History 只在采用内部分辨率或时间重建方案时存在；关闭云时立即从 FrameProgram 排除相关 GPU 工作。

### 3.4 FrameGraph 侧：真依赖

```mermaid
flowchart TD
    T["External World Time"] --> W["Scene Weather Snapshot"]
    S["Scene Physical Sun / Scale"] --> E["World Environment Snapshot"]
    W --> E
    E --> FIELD["World Weather Field / Cloud Data"]
    E --> CLOUD["View Cloud Integrator"]
    FIELD --> CLOUD
    D["Visibility / Geometry Depth"] --> CLOUD
    CLOUD --> OPT["CloudViewOptics + Temporal Evidence"]
    OPT --> RES["Later Unified Environment Resolve"]
    FIELD --> SOL["Module B CloudSolarTransport"]
    FIELD --> IBL["Module B CloudAwareSkyLighting"]
```

**禁止**：`CloudSolarTransport` 依赖当前 Surface HDR；`CloudViewOptics` 直接修改某个旧 `AerialPerspectivePass` 结果；无消费者仍强制生成 Dynamic Cloud IBL。

---

## 4. Cloud Layer、密度场与空区域加速的候选设计

### 4.1 逻辑层与单一主积分

保留两层独立体积云 + 薄卷云的 D-006 候选。它们共享太阳、天气和时间语义，但可以拥有不同层高范围、天气分布、密度形态与风偏移。对每个像素按其与云层相交的**有效空间段排序**，主 Compute Integrator 可在一条光线上消费多个层段；无需为了“两层云”创建两张完整 Cloud HDR 再做加法。

卷云不强制走完整 3D 高采样积分，可采用低成本薄层辐射/透射模型，但必须参与最终天空前后遮挡及光照契约；具体是否影响 SolarTransport 属于 Module B 的成本与美术需求选择。

### 4.2 保守 Coverage MaxMip 的边界

- 加速器描述的是**不会漏云的密度上界**，不是平均密度或当前屏幕可见性。
- 层高范围、天气场平流、形状噪声调制都必须满足一个保守的空域上界；若某区域由 Procedural 细节生成小云，粗层不能宣称“绝对为空”。
- 如果风只平移天气纹理，MaxMip 的坐标域必须相同地平移，不应因此每帧重建静态层级。
- 如果 authored 内容真正改变，MaxMip 或等价加速结构必须重新建立；若只改变对密度整体幅度的参数，能否继续使用原上界需要重新证明。
- 跳过空段可能节约最多密度读取，但若 MaxMip 查询、分支发散或过度保守太贵，也可能不如简化主循环；应该能用计数/Profiler 比较。

### 4.3 不提前冻结纹理规格

此前 Shape 128³ R8 + Detail 32³ R8 是轻量候选。其**理论主纹理容量**为 2 MiB + 32 KiB（无 Mip/对齐），并不决定 GPU 访问成本。

候选需要比较两类模式：

1. 单次密度函数读 Weather + Shape，必要时才读取 Detail（分层/分支条件）；
2. 每次有效步均读 Shape + Detail + Weather（简单，但在大量低密度样本中开销可能高）。

不能根据“R8 显存很小”推断三维随机采样访问便宜；贴图命中率、三线性采样、Mip/LOD、纹理驻留与主光线长度才是主要成本变量。

### 4.4 主积分候选

保留 D-008 的优先候选：**单个 Compute Cloud View Ray March、层段和深度截断、Coverage 空段跳跃、前向光学累积、透射率早停**。暂时不增加 GPU Work Queue/Indirect Dispatch；等实际分布证明射线大规模空跑、不同区域分支发散严重、屏幕占空极低，再比较任务压缩成本。

云主积分结果必须提供**未与最终不透明 HDR 直接混合的光学贡献**，防止最后 Resolve 又重复大气、重复云。Cloud View 可有供内部稳定用的代表性距离和运动证据，但它们不能覆盖几何 Depth。

---

## 5. 设计上的光学正确性检查

1. **Ray Depth Clamp**：相机光线必须被已知不透明表面深度截断；建筑背后的云不能透过建筑。
2. **层顺序**：从近到远合成不重叠云段辐射透射，而不是两个 `CloudColor` 无序相加。
3. **相机在层内部**：积分有效起点可以处于体积内部，不依赖“云表面”几何。
4. **Atmosphere 重叠**：本阶段不要在云像素上先应用完整 Aerial，再让最终 Resolve 对云重新施加 Aerial；与 D-015 光学分段约定一致。
5. **太阳光**：云内部自阴影查询是“当前位置到太阳”的光学传输，不能把地面总光学厚度作为每个点的真实自阴影。
6. **天空颜色与太阳圆盘**：CloudViewOptics 可以遮挡最终 Sun Disk；直射材质 Sun 的能量另在 Lighting 处理；不要双算。
7. **分辨率和稳定性**：低分辨率 Cloud View 具有边缘与时域重建风险，必须提供足够的响应/有效性证据，而不是只输出漂亮的 RGBA 颜色。

---

## 6. GPU 成本模型：先算工作，不虚构毫秒

### 6.1 Cloud View 的像素工作量

设内部屏幕 `W×H`，云低采样宽/高缩小因子 `s`，则：

\[
P_{cloud}=\lceil W/s\rceil\cdot\lceil H/s\rceil
\]

云总工作大致：

\[
C_{view}=P_{cloud}\left(S_{skip}C_{skip}+S_{density}C_{density}+S_{sun}C_{sun}+C_{integrate}\right)+C_{temporal}+C_{output}
\]

- `S_skip`：每光线的轻量空段检查数；
- `S_density`：空段裁剪后真正执行的密度函数次数；
- `S_sun`：主光积分中真实太阳光查询次数（不一定等于密度样本数）；
- `C_density`：Weather/Shape/Detail 访问、数学运算与缓存开销；
- `C_sun`：太阳透射相关工作，可能依赖 Module B 的缓存；
- `C_temporal`：云内部可选时间重建/稳定工作；
- `C_output`：写入有效辐射/透射/时域证据的带宽成本。

**注意**：上述 `C` 是成本单位（可用时间/采样吞吐代理拟合），不是可直接相加的 GPU FLOPs。应该把 Pass GPU Timestamp 与 shader instrumentation 的工作量结合拟合。

### 6.2 1080p 纯数学例子（不是实施参数）

| Cloud View 尺度 | 云射线数 | 24 次有效密度求值 | 48 次 | 96 次 | 每张 RGBA16F 光学纹理大小 |
|---|---:|---:|---:|---:|---:|
| Full 1920×1080 | 2,073,600 | 4,977 万 | 9,953 万 | 1.99 亿 | 15.82 MiB |
| Half Width/Height 960×540 | 518,400 | 1,244 万 | 2,488 万 | 4,977 万 | 3.96 MiB |
| Quarter Width/Height 480×270 | 129,600 | 311 万 | 622 万 | 1,244 万 | 0.99 MiB |

这些数字仅代表 `P_cloud × S_density`，没有计入跳空查询、二次光照、Noise 多次采样、写入临时纹理、时域重建或合成成本。**像素数降 16 倍不等于 GPU 时间降 16 倍**，更不能将 622 万次密度查询换算成某个毫秒数。

如果低采样结果额外需要一张 RGBA16F History，容量还要加上历史的 Read/Write 角色（视实现与资源别名而定）；若存在光学距离/速度等附加输出，还要额外计算显存与带宽。生产端尽量同时输出必要证据，而不是反复重走昂贵的密度函数。

### 6.3 Cloud Solar Transport 的盈亏平衡

分模块计费，不在 Cloud View 时间里隐藏它：

\[
C_{solar\ cache}=P_{solar}\cdot S_{solar}\cdot C_{density}+C_{publish}+C_{filter}
\]

引入可复用缓存后，总体划算的前提：

\[
C_{solar\ cache}+\sum_j N_jC_{cacheRead,j} < \sum_j N_jC_{directSun,j}
\]

`j` 可以表示云自身、地表受光点、Volumetric Lighting 等真正存在的消费者。Surfel GI **不参与必需收益假设**。

还必须考虑：

- 云层在风场中平流，太阳方向空间光学厚度可能每帧真的变化；即便 Weather Map 纹理本体未改动，缓存也不能自动长期有效。
- BSM 所需覆盖范围可能远超主视角的实际云像素；扩大覆盖范围与双视角共用不一定划算。
- 云内点到太阳的遮挡不是地面光学厚度；缓存必须能提供局部光程可用的正确或有界近似。
- 直接少量 Sun Sample 虽有重复计算，但若光线本身很稀疏，缓存生产成本可能更高。

**Module A 只声明 `CloudSolarTransport` 的需求；Module B 需要比较至少两条实用路线的 GPU 总成本，再只选择一条。**

### 6.4 Cloud-Aware Sky IBL 的独立预算

`PhysicalSkyIblResources` 当前会构造基础天空及用于 Diffuse/Specular 的环境滤波资源。动态云进入后，应分别估算：

\[
C_{IBL}=C_{sky\ source\ update}+C_{diffuse\ filter}+C_{specular\ filter}+C_{probe\ switching}
\]

不要把“风只平移 Noise 采样坐标”误判为“云环境反射不用更新”。正确的光学方向分布会变；其更新与共享策略是 Module B 的重点性能瓶颈候选。

### 6.5 完整环境的统一预算

`Weather/Cloud` 不应孤立地争取漂亮的单 Pass 时间，必须把额外的 IBL、太阳缓存、Resolve 和 FSR3 响应增量算入整链：

\[
T_{total\ env}=T_{weather}+T_{view}+T_{solar}+T_{skyLighting}+T_{fog}+T_{resolve}+T_{temporalIncrement}
\]

真实 GPU Pass 时间可能存在重叠、队列等待或带宽争用，公式只用于**拆分归因**，不能在未测量时直接当作最终帧时间。

---

## 7. 按性能风险优先级审查候选路线

| 优先级 | 候选风险 | 如果做错会怎样 | 设计阶段的决定 |
|---|---|---|---|
| **P0** | 云光线有效密度样本与多次 Noise Fetch | 大量随机 3D 访问、远景过采样、GPU 时间失控 | 优先优化跳空、分层采样、早停和单主积分器；必须测有效样本分布 |
| **P0** | Sun 自阴影重复查询 / BSM 全域重算 | 云本身便宜但太阳光路径反超 Cloud View | Cloud View 与 Sun Transport 分开预算；不提前锁 BSM |
| **P0** | 动态 Sky IBL 反复捕获/卷积 | 云动一点就使天空环境光每帧高成本刷新 | 与基础 Atmosphere IBL 分清更新域；Module B 重点设计 |
| **P1** | 低分辨率云历史重投影不稳定 | 云边拖影、几何边缘漏光和双重时间模糊 | 用真实 cloud motion/validity，不把无限远 sky motion 强塞给云 |
| **P1** | Weather/Coverage 加速过于复杂 | 生成/更新消耗超过节约的密度采样 | Conservative MaxMip 为候选，设计可测降级路径，不添运行时泛化插件 |
| **P1** | 双 View 缓存互相覆盖 | 同一世界不同相机天空/云影不一致 | World 资源 keyed by scope，View 独立选择与 History |
| **P2** | 低空雾与云光学重叠 | 云边重复消光或大气加雾重复着色 | D-015 统一光学契约；Module C/D 完成数值实现 |

---

## 8. 设计与实施分阶段：不要过度治理，不频繁跑重型测试

### 设计阶段 A1 · 源码与契约（本稿所处）

产物：权威 Scene Weather 输入、Weather Snapshot、World/View 所有权、Cloud Layer 数据流、Cloud View 产品定义，以及每个候选方案的可测成本变量。可以检查 TypeScript 类型、Shader ABI 理论可行性和资源边界，但不重复运行整套渲染实验。

### 设计阶段 A2 · 候选算法深入比较

重点：Weather Map 生产与内容版本、Shape/Detail 密度函数、Coverage Upper Bound、双层云单 Ray March、深度截断、Cloud View 的辐射/透射输出和内部时域证据。分析方案成本后**只保留最终选定的实现**。

### 设计阶段 B/C/D · 消费链闭合

Module B 选择 Cloud Solar Transport 和 Cloud-Aware Sky Lighting 的最终路径；Module C 提供 Fog；Module D 统一 Resolve 与 FSR3。完成后检查整个主链是否存在多份 HDR、多份太阳光、重复 LUT 以及未消费的 GPU 产品。

### 最终集中验证 · 实景与 GPU 时间

至少采用：晴空无云、局部多云、厚云近景、远景地平线、相机平移、风/天气过渡、双 View、云后建筑、云前建筑、地面云影、物理 HDR/SSSR 镜面、普通雾/局部雾/无雾的组合。

应输出每个产品的真实 GPU ms 和对应工作量；结果与“无云版原有 Native Surface + Atmosphere”对比，以判断**新增环境功能的边际成本**。不要根据 GPU 利用率、理论 FLOPs 或某张截图编造提升百分比。

---

## 9. 最小诊断数据建议（仅诊断模式开启）

- `cloudRaysGenerated`、`cloudRaysNoIntersection`、`cloudRaysDepthClamped`；
- `cloudLayerIntervalsVisited`、`cloudEmptySegmentsSkipped`、`cloudDensityEvaluations`、`cloudSunQueries`；
- `cloudEarlyTerminations`、`cloudTransmittanceDistribution`（按桶统计）；
- `cloudNoiseShapeReads` / `cloudNoiseDetailReads` 的估算或抽样；
- `weatherFieldUpdateCount`、`coverageRebuildCount`、`skyProbeUpdateCount`；
- `cloudViewGpuMs`、`cloudSolarGpuMs`、`cloudSkyLightingGpuMs`、`cloudResolveGpuMs`、`cloudTemporalIncrementGpuMs`；
- World/View 资源峰值、临时纹理数量、帧间内容 revision、缓存 scope 命中/失配。

计数器不能反过来破坏生产性能。优先使用 FrameGraph GPU timestamps、已有诊断通道与可按需编译的调试统计；不要每个 Ray Step 常驻大量 Atomic 争用。

---

## 10. 本稿形成的具体实施约束（但尚未冻结算法参数）

1. Weather 是 Scene 状态，不是 Renderer Tick，也不是 Local Volumetrics 表。
2. 太阳方向权威仍是 PhysicalEnvironmentInput；云密度使用相同的世界坐标/单位约定。
3. Atmosphere LUT 与天气/风的更新域分开；同一世界时间发布一致快照。
4. Cloud View Compute 面向同一射线的多层有序光学段；相机/Depth/Cloud Layer 输入明确。
5. Coverage 只能在保守性成立时用于跳空；其生成和查询成本计入预算。
6. 输出 `CloudViewOptics` 而不是已叠入整张 Atmosphere HDR 的云颜色。
7. Cloud Solar Transport、Dynamic Sky IBL 暂时只定义接口，后续模块独立比较总成本。
8. Cloud Motion/Temporal Evidence 的语义先于具体 History 纹理选择；最终 FSR3 是唯一场景级重建器。
9. 不加 Surfel GI 前置依赖，不加 VSM 重构，不加通用 Weather Plugin Registry。
10. 继续 Module A2 的**算法组织与 GPU 成本比较**，不再返回 D-001～D-024 总体架构投票。

---

## 11. 外部参考与代码证据

- [EEngine Scene.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/scene/Scene.ts)
- [EEngine PhysicalEnvironmentState.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/environment/PhysicalEnvironmentState.ts)
- [EEngine RendererCore.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/pipeline/RendererCore.ts)
- [EEngine FrameProgram.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgram.ts)
- [EEngine FrameProgramLowering.ts](https://github.com/bigbigbig2/EEngine/blob/master/engine/src/render/program/FrameProgramLowering.ts)
- [Takram three-geospatial clouds README](https://github.com/takram-design-engineering/three-geospatial/blob/main/packages/clouds/README.md)
- [Takram clouds.frag](https://github.com/takram-design-engineering/three-geospatial/blob/main/packages/clouds/src/shaders/clouds.frag)
- [Takram shadow.frag](https://github.com/takram-design-engineering/three-geospatial/blob/main/packages/clouds/src/shaders/shadow.frag)
- [Unreal Volumetric Cloud Component](https://dev.epicgames.com/documentation/unreal-engine/volumetric-cloud-component-in-unreal-engine)

**外部实现仅作算法、结构与成本参考。** Takram 的 WebGL/Postprocessing 项目不能直接当成 EEngine WebGPU Native ABI；移植代码前须独立核对许可证/第三方 NOTICE、坐标单位和 FrameGraph 数据模型。

---

### 后续继续点

**下一步进入 Module A2：对 Weather Field、Cloud Density、Coverage Hierarchy 与 Cloud View Ray March 做实际算法源码/论文比对和同一工作量模型下的成本分析。** 这属于大模块详细设计，不再新建高层 D-025。若需要修改本文候选假设，直接修改 A 模块设计稿并记录依据。

