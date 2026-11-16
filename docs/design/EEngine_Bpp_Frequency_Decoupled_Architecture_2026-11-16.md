---
id: design/eengine-bpp-frequency-decoupled-renderer-2026-11
state: history
verifies:
  files:
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/shaders/sssr_composite.ts
baseline: ceb180152bdc6383c0134577dc64fd27e26266a4
companion: ../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md
---

# EEngine B++ — Frequency-Decoupled GPU-Driven Rendering & Unified Light Transport（历史研究）

**2026-11-16恢复决定**：用户停止B++ M1～M5生产施工；恢复分支以`ceb180152bdc6383c0134577dc64fd27e26266a4`为生产真值，完整成果由`backup/bpp-e48c812f`保存。本文件保留原设计与失败依据，不再是当前生产路线，也不授权继续Software VRS。恢复结果见[执行记录末尾](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#production-recovery)。当前架构继续由[Native Shading](../architecture/native-shading.md)定义。

**架构设计定稿候选 · 2026-11-16 · v3.0**  
**适用范围**：EEngine WebGPU Native / GPU-Driven / Virtual Geometry / Visibility Buffer / Native Material / VSM / SSSR / Surfel GI / Weather / Transparency / FSR3 / Radiometry / Post。  
**对应执行文档**：[`EEngine_Bpp_Implementation_Plan_2026-11-16.md`](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md)。  
**审查源码冻结点**：[`ceb180152bdc6383c0134577dc64fd27e26266a4`](https://github.com/bigbigbig2/EEngine/tree/ceb180152bdc6383c0134577dc64fd27e26266a4)（2026-11-15）。如本地 Codex 工作区已产生更新，以本地工作区当前代码为事实源，先做差异审计，不能直接把本文件行号当作仍然有效。  
**状态说明**：这是**确认的架构方向 + 实施设计**，不是已经运行的新系统。任何预测的毫秒数字、兼容性和画质门槛必须在真实 GPU 上闭合后才可报告为结果。

## 0. 设计依据、正式裁决与优先级

### 0.1 决策来源与优先级

1. **本次对话用户最终确认的方向为第一优先级**：大胆改动 NativeSurface 和跨系统执行模型，允许合理牺牲空间采样精度、光照精度和时域收敛速度以争取数毫秒级整帧收益；反对再围绕此前步骤二失败的局部缓存方案反复调参。
2. 用户上传的《对话记录(1).md》提供 B++ 从“局部光影优化”升级为**性能、画质、天气、后处理、运行时全局治理**的讨论过程；当前对话后续明确确定 **Full-Rate Visibility + Software VRS + Low-Rate Lighting + Temporal Reconstruction**、统一 Lighting 物理量与 GI 分级查询。
3. 仓库当前源码和 `AGENTS.md` 是**实际能力和实施约束**；它们不是禁止经用户授权修改旧 Q0 视觉精度的理由。新设计的显式 Q1 是本轮授权范围；引擎安全、身份、缺页、事务、完整场景仍严格正确。
4. 上传的旧《EEngine B++ v2.0》只提取可用部分：按需 Tangent / UV 梯度整理、紧凑 Sun 产品、无高成本临时产品、GI Query 独立、Bloom/Present 安全融合、物理光能合同；**不沿用其固定 Two-Decode、1/64 VT 反馈必然更快、16B 全能 Receiver Fact、零漏光 Proxy、寄存器数直接按字节推算、无依据 GPU 时间保证**。

### 0.2 一句话架构

> 保留 Native Visibility 的真实可见性与 Geometry Residency 正确性；将“每个可见像素执行完整材质+光照”重构为“**按材质与视觉误差组织的稀疏采样 → 必要的低率光照 → 准确的全率引导与时域稳定 → 全率 HDR 重建**”；让 GI/反射/雾共享可信的世界查询与能量定义，但不强制共享错误的辐射数据格式。

### 0.3 定稿的架构决定

| ID | 已决定的方向 | 不能误解为 |
|---|---|---|
| B-01 | 保留 GPU Scene、VG Streaming、GPU-Driven Visibility、Native Material Graph | 重建传统 Full G-Buffer / Forward Replay |
| B-02 | NativeSurface 第二代主模型是 Material Recipe + Software VRS / Sparse Shading | 仅在原 Kernel 里缓存相同 Primitive |
| B-03 | 原生 1920×1080 Visibility 是默认基准；允许 Q1 降率，Performance Profile 可降内部 Render Scale | 偷偷缩场景、调高 SSE 或掩盖比较口径 |
| B-04 | 每像素身份与内容来源正确，但可降低颜色/法线/反射/阴影样本频率、部分 Motion 精度 | 可以省略有效像素、错误读取页、丢失实例 |
| B-05 | SSSR 从“全率昂贵 Receiver → 低率选点”改为“先选低率点 → 按需计算 Material Response” | 简单缩小已有 Buffer 而不改消费者 |
| B-06 | Sun 可低率 + 异常全率补算；VSM Page/Caster/Residency 正确性不变 | 将 VSM 世界遮挡查询随意改成单次深度比较 |
| B-07 | 保留当前 GGX / Lambert / Clearcoat PBR 核心，统一 Direct/Indirect/Specular/Weather 的能量与频率 | 为“新架构”强行重写所有 BRDF |
| B-08 | Surfel GI 保留已成体系的 Pool/Grid/MSME/Guiding，优先替换昂贵的 Exact WorldRay Light Query，低率 Screen Resolve | 立即无证据换成 ReSTIR 或无条件粗 Proxy |
| B-09 | Directional World Radiance 为下一阶段增量能力；不能直接把 Diffuse Irradiance 当 Specular/Fog Radiance | 本次必须建 4096 Probe 并承诺 0.8ms |
| B-10 | 复用 FrameProgram / FrameGraph、FSR3、Radiometry、Bloom、LUT；扩展多频率语义和安全融合 | 再造 EffectComposer 或全局万能 SurfaceRecord |
| B-11 | 以大模块闭包、一轮集中测量、清晰退出机制推进；旧链退休，不长期保留新旧双 Owner | 每个小 Patch 都重测、卡在同一方案反复微调 |

### 0.4 明确退休或暂缓的路线

**不重启**：16 槽 Workgroup Hash/扫描缓存、8×8 Bitonic 全屏 Setup 表、未经证实的 48B Resident 基+逆矩阵、原硬件 Opaque Forward Replay、跨材质大规模 Sort；不构建常驻完整 Position/Normal/Material 全屏 G-Buffer；不承诺“删一个 Pass=省若干 ms”；不借降低 SSE / 漏实例获得指标。  
**暂缓**：所有局部灯默认 VSM、完整 ReSTIR GI 替换、低粗糙度精确世界镜面、额外全屏 Neural/Film Post 链、整套 FrameGraph 重写。只有直接消费者、成本和性能证据成立才启动。

---

## 1. 最新源码现状：真正要被替换的生产链

### 1.1 已有能力，不可重复造轮子

| 生产/消费关系 | 现有直接源码 | 真实行为与设计影响 |
|---|---|---|
| FrameProgram 宏观产品 | [`FrameProgram.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/program/FrameProgram.ts) | 已有有限语义产品、stage、format、extent、coverage、version；应扩充而非另设图 |
| FrameProgram 接线 | [`FrameProgramLowering.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/program/FrameProgramLowering.ts) | Visibility→VSM→GI/AO/Sun/Surface→SSSR→Transparency/Weather→FSR3→Radiometry/Bloom→Present |
| Native Material Routes | [`NativeSurface.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/surface/NativeSurface.ts) | **同一个 Compute Pass** 内按 `(programIndex,bindingSet)` 遍历 Pipeline，逐 Route indirect dispatch；不是“一材质一 Render Pass” |
| Native Shading Shader | [`native_surface.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/native_surface.ts) | 由 Visibility Winner 恢复 Geometry、Material Inputs、VT/BRDF/IBL/Sun/Local Lights、写 HDR、Seed 和 SSSR Receiver |
| Geometry Setup | [`native_surface_frontend.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/native_surface_frontend.ts) / [`resident_surface_reader.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/resident_surface_reader.ts) | 有 128B `NativeGeometrySetup` 和 private ResidentCluster；优化本身不保证 36 VGPR 节省 |
| 工作分类 | [`NativeExecutionBins.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/surface/NativeExecutionBins.ts) / [`NativeExecutionTiles.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/surface/NativeExecutionTiles.ts) | GPU 分类/Finalize、8×8 Tile、按 Route 的容量有界队列、空像素 Seed 处理；不能在其后再叠一套常驻完整分类 |
| SSSR | [`SssrAbi.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/reflections/SssrAbi.ts) / [`sssr_work_prepare.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/sssr_work_prepare.ts) | 双 Lobe Receiver 当前 `16+8*2=32B/全率像素`；Work Prepare 对 2×2 候选读 Receiver/Depth/Identity 再择点；Trace 默认 Low-Rate |
| Temporal | [`native_temporal_seed.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/native_temporal_seed.ts) | 已有 GPU motion、reactive、coverage、128-bit identity；FSR3 需要完整合法输入但不要求所有颜色像素独立执行材质 |
| Sun | [`OpaqueDirectionalLightPass.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/lighting/OpaqueDirectionalLightPass.ts) / [`opaque_directional_light.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/opaque_directional_light.ts) | 8×8 全率重建 Position、VSM Sample、太阳辐照度，当前产品 `rgba32float` |
| GI | [`SurfelGiRenderer.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/gi/surfel/SurfelGiRenderer.ts) / [`surfel_integrate.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/surfel_integrate.ts) | 仍使用昂贵 WorldRayScene、Material Hit、二次 Sun Shadow Ray、Surfel 更新；`surfel_visibility.ts` 全率重建几何 |
| 既有画质/后处理 | `SssrRuntime.ts`, `XeGtaoTemporal.ts`, `Fsr3UpscalerRuntime.ts`, `GpuRadiometryPass.ts`, `BloomPass.ts`, `DisplayColorGrading.ts`, `SurfacePresentPass.ts` | 低率 SSR/AO、FSR3、1024-bin 自动曝光、Bloom、3D LUT 都**已经存在**；目标是接口与带宽收敛 |

### 1.2 实测账本：不得相加/混用

| 场景/硬件/版本 | 已报告事实 | 作为何种证据 |
|---|---|---|
| GTX 1650 Ti · Bistro 静止 · 1080p scale1 · 最新步骤四 | GPU mean **23.081ms**，Surface193 **7.237ms**，OpaqueDirectional299 **2.099ms**，VSM 分类/工作随情形变化 | 最新附近性能基准；不是全效果、不是 RTX 2060S |
| GTX 1650 Ti · Bistro 移动 · 同一批 | GPU mean **25.674ms** | 移动/Streaming/VSM 成本不能由静止外推 |
| GTX 1650 Ti · AO/共享 Depth/Seed 早一批 | 25.143→24.719ms，−0.424ms；CPU 提交未同步改善 | 共享事实可行但不能天然当“大收益” |
| RTX 2060 SUPER · 较早 Bistro 近景 | Surface ≈9.008ms；完整 FSR3 / SSR / VSM 为当时旧配置 | 归因线索，不能与最新 1650 Ti 账本合计 |
| Sponza Surfel GI · 历史负载 | Integrate 30.42ms、FindMissing 5.68ms、Resolve 8.21ms；三者和为 44.31ms，Owner 总和另有阶段 | Query 是大收益候选；不当作新 HEAD 测量 |
| 历史 Sponza Frozen Integrate Replay | Exact WorldRay 21.99→Hit Replay 1.845ms | 只说明 WorldRay Query/Hit 路径的诊断上界；不代表 Proxy 可以免费达到 Replay |
| Weather Valley · 不同天气档 | Fog/Cloud initial/repair 显著昂贵 | 应单独选择同一预设做基线，不能混合 Golden/Valley Fog 得到“新统一帧时” |

来源：[实际步骤三/四执行记录](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/docs/implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md) 和上传的审计文档中已记录的历史诊断。**本次未在用户 GTX 1650 Ti/2060S 运行新的 benchmark**。

### 1.3 首要问题不是 Pass 数，而是有效样本数

当前 Surface ≈7.2ms（所述 GTX 1650 Ti 场景），而现有 Bin/Indirect 已经抑制空像素和不必要的材质路由。继续建 16-slot cache、全屏 Setup 表或排序会增加 LDS/Barrier/DRAM 税。**本次只有删掉实际 Geometry/Material/VT/BRDF/IBL 调用，才算击中主瓶颈**。全屏 Receiver/Seed/Sun/SSSR 的消费合同必须同步重新设计，否则会将昂贵工作悄悄补回来。

---

## 2. 完整目标拓扑：按数据、频率与世界/视图生命周期组织

```text
GPU SCENE / PUBLICATION (world, content-epoch, scene-generation)
  VirtualGeometry + GeometryPage/Material/VT + LightDatabase + Query coverage
      |
      v
FINAL VISIBILITY (view, per internal pixel; native1.0 by default)
  VisibilityKey + Reverse-Z Depth + HZB + Current/Previous versions
      |
      +--> Cheap Pixel Facts / Seed / Identity / Motion / Validity (full-domain)
      |
      +--> Native Surface Work Classification (one authoritative Route Queue)
      |       rate 2x2, exceptions 1x1, selected representative, material recipe
      |       |                                     |
      |       v                                     v
      |    Sparse Material Evaluation           VT Demand/Feedback
      |       |       +-------------------------------+ no duplicate full material
      |       +--> Low-rate SSSR material receivers (chosen work pixels)
      |       +--> Low-rate Sun/Light Inputs (separate, edge exceptions)
      |       +--> Direct BRDF / IBL / GI sampling at selected shade points
      |       v
      +--> Surface Resolve: complete internal HDR, valid confidence/reactivity
      |       |
      |       +--> SSSR Low-rate Trace / History / Composite
      |       +--> Transparency K=4 / Media Environment Resolve
      |
      +--> AO Fast / GI Screen (their own consumer rates)
                   |
WORLD LIGHTING QUERY (world, committed snapshots, independent refresh)
  Exact Query preserved for picking/oracle; GI Lighting Proxy/Visibility Query
      +--> Surfel Pool/Grid/Guiding/MSME/Radial Diffuse (world cache)
      +--> optional Directional Radiance (later, only quality/cost justified)
      +--> World Light Incidence to relevant views / future Fog
                   |
SCENE-LINEAR HDR (Rec2020 working color, pre-exposure GPU P_t)
      -> FSR3 native-AA or selected upscaling -> reconstructed HDR
      -> [Radiometry histogram/adaptation] and [Bloom pyramid] as graph branches
      -> fused final Present (safe local effects / Grade / ToneMap / SDR/HDR)
```

**这是一张职责和 Producer/Consumer DAG，不是每条箭头都单独开 Pass。** 首要规则是每个产品**声明实际采样域**、有效覆盖、物理单位、质量置信度、版本和 Owner，而非给所有模块分配一个全率 `SurfaceRecord`。现有 FrameProgram 的 `FrameProductFact` 可扩展，FrameGraph 保留其宏依赖和生命周期职责。

### 2.1 Work Domains

| Domain | 依赖时钟 | 物理计算内容 | 主要产品/服务 |
|---|---|---|---|
| World | Geometry/Light/Weather/Residency 发布版本 | GI Query、Surfel Refresh、IBL、未来 Directional Radiance | 世界缓存、查询、Confidence |
| View | 每 View 的 Visibility/Depth 与材质 Route | Full Pixel Facts、Sparse Material、Sun、SSSR、AO、GI Screen、Weather、OIT | HDR、Motion、反射、雾光学 |
| Output | 输出尺寸和曝光/历史提交角色 | FSR3、Metering、Bloom、Grading、Present | Reconstructed HDR、Exposure、Swapchain |

### 2.2 最小语义产品合同

所有新增或重大改造产品至少声明：

```ts
// 设计接口示意，不是直接复制到 FrameProgram.ts 的完整 TS 定义。
type BppPublishedProduct = {
  value: 'visibility' | 'depth' | 'radiance' | 'irradiance' | 'transmittance' |
         'motion' | 'identity' | 'material-response' | 'work-queue';
  workingColor?: 'linear-rec709' | 'linear-rec2020' | 'none';
  exposure?: 'unexposed' | 'pre-exposed-Pt' | 'display-adapted';
  domain: 'internal-full' | 'internal-half' | 'internal-sparse' |
          'output-full' | 'world' | 'froxel' | 'gpu-work';
  coverage: 'complete' | 'selected-samples' | 'bounded-exceptions' | 'valid-regions';
  invalidSemantics: 'unassigned' | 'unknown' | 'stale' | 'explicit-zero';
  generation: number;                 // 每 View 和世界内容版本，不仅帧号
  quality: 'reference' | 'balanced' | 'performance';
  confidenceSource?: 'none' | 'surface-mask' | 'history' | 'world-query';
  owner: string;                      // 只允许一个生产 Ownership
  lastConsumer: string;              // GPU Fence 生命周期
};
```

现有 `FrameProgram.ts` 仍应使用有限 Product 枚举/能力 Profile 和精确依赖；`internal-sparse` 可以在内部 Work Scheduler 中实现，不强制 FrameGraph 引入“稀疏纹理”复杂度。Quality 是**用户选择的固定 Profile**，不是根据 FPS 自动动态调整 Render Scale；内容驱动的 2×2/1×1 例外是该 Profile 的质量规则。

---

## 3. Arch-01：NativeSurface 2.0 核心 — Material Recipe + Software VRS

### 3.1 三个必须分开的概念

1. **Visibility frequency**：可见性及最终 Coverage；Balanced 为 1×1 Native 1080p。场景每个真实实例参与 Visibility/Streaming，既有 Winner/Generation 检查保留。
2. **Shading frequency**：真正评估材质图、属性纹理、BRDF、IBL 的频率；对合格像素使用 2×2（1/4 个昂贵样本），边缘/高频/动态返回 1×1。
3. **Output frequency**：最终内部 HDR 每像素有合法值；全率 Seed/Identity/Motion/Reactive 输出语义独立于材质采样密度。Q1 空间重建值必须标记为重建而非真实采样。

**当前 NativeSurface 的新目标不是“在每个线程中少做若干寄存器操作”，而是让大量线程根本不执行这段昂贵的 Material/Lighting 逻辑。** 在实现形式上，必须把稀疏工作压缩成实际更短的间接工作队列，否则仍派发 64 个线程但只做分支，可能无法获得预计的大收益。

### 3.2 Material Shading Recipe — 利用已有 Native Graph 编译器

由现有 `AppearanceGraphCompiler` / `GpuNativeMaterialPublication` / `AppearanceProgramRegistry` 的静态分析拓展**紧凑、不可变、版本化 Recipe 元数据**，不构建按材质实例执行的 VM。

```ts
// 概念 ABI，字段可以压缩到 2~4 u32/Route，不能直接按对象布局上 GPU。
type MaterialShadingRecipe = {
  programIndex: number; bindingSet: number; publicationGeneration: number;
  geometryNeeds: number;             // position/normal/tangent/UV/derivatives
  samplingClass: 'constant' | 'low-frequency' | 'vt-textured' | 'high-frequency';
  lobeMask: number;                   // unlit/base/coat/thin-transmission
  receiverMask: number;               // SSSR Base/Coat and GI consumers
  ratePermission: 'native-only' | 'conservative-2x2' | 'quality-2x2';
  reactiveReasonMask: number;         // MASK/hashed/emission/animated etc.
  materialRevision: number;
};
```

**编译期已知事实**：是否读取 Normal Map、Tangent、UV 导数、动态 View/Time/Instance 输入、Alpha、Coat、Transmission、虚拟纹理、反射响应、SSSR 最大粗糙度；对于常量材质可知道稳定 Roughness 范围。  
**编译期不知道**：贴图实际空间高频、当前屏幕足迹、阴影边界、动态纹理实际帧内容。不能仅因“同一个 Material”就授权 Quad 复用。应使用已存在的精细 Texture/VT footprint 信息、当前 Depth/Visibility、上一帧颜色亮度局部变化和可靠 History Confidence 做有限资格判断；无可靠资料则 Q0。  
**编译优化**：Material Roots 的 Dead Code Elimination、已存在采样去重继续保留；增加按需切线/Coat、无需 ViewPosition 的输入剥离、共用 UV `lambda/footprint`、保留原 C/X/Y 在**真实代表样本**上的正确导数。不承诺所有材质都可省 Tangent；实际 `native_surface.ts` 的 Lit 默认 `centerGeometryKinds([5,6])`，目前 Tangent 仍有无条件热路径，需要逐个 Route 验证必要性。

<a id="q1-pbr-profile"></a>

### 3.3 Q1 PBR Software VRS：受控近似，不要求逐像素等值（2026-11-16重新裁决）

用户本轮要求暂停新增B++效果与精确共享缓存实验，先比较`ceb18015`与`f6a0ba9d`。**Q1必须减少Lit/纹理PBR的Material/BRDF/IBL实际调用；Uniform Unlit、相同VisibilityKey或逐像素数值相等均不是完成条件。** 本节替代先前实现的过严资格，Reference继续完整Exact，生产实现尚未切换。实测与施工门见[执行配对诊断](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#q1-pbr-redesign)。

每quad保留完整4点可见性；允许同一实例、同一material slot/revision（首版比仅同route更窄）、同binding publication的**相邻不同primitive**共享一个真实winner的完整native材质与光照求值。跨实例/材质、未驻留、非法generation仍拒绝，近共面几何与外观的差异按明确Q1误差预算验收，不能继续要求解析常量证明。

| 输入/边界 | Q1首版固定规则 | Exact例外与可接受变化 |
| --- | --- | --- |
| 当前可见性 | 四个有效winner，完整实例/材质/版本一致；primitive可以不同 | 背景/轮廓/NPOT尾部完整Exact，绝不改覆盖率 |
| 几何层 | 当前full depth与相邻三角形几何法线；normal dot≥.98、相对view-depth跨度≤1%为起始候选 | 薄墙/反向/折角拒绝；允许平滑曲面2×2法线变化，不把这些起始值称数学证明 |
| PBR/纹理 | Opaque Lit、普通贴图与VT都可候选；roughness静态下界或上一有效sample的roughness指导高光例外 | 不因Texture/NormalMap/VT标志全拒绝；允许2×2内纹理/法线细节变软；低粗糙度、强coat/高亮反射优先Exact |
| 变化引导 | 上一已提交pre-exposed HDR按P比率重标、motion重投影、完整identity/depth验证；局部luma梯度+邻域保守扩张 | 这是质量启发，不是当前帧无误差证明；无history/CameraCut先Exact一帧，动态材质版本变化Exact；不使用当前完整材质结果反推免费资格 |
| 运动 | 普通相机移动可低率；检测的是disocclusion/几何层不连续和历史可用性 | 不用“motion>1px就全Exact”阻断移动覆盖；不照搬高速运动放宽为必须策略 |
| 阴影/AO | 当前full Sun/AO仍由原owner完整生产，代表着色照常消费；分类用历史luma保护其高对比边缘 | Bins含VSM demand且先于Sun，禁止为读取当前Sun形成环或重复分类；允许小范围光照平滑，接触与强对比边缘须独立ROI验收 |
| Alpha/透明 | 首版MASK/Hashed/OIT保持Exact | 不更改原alpha coverage/VT双mip需求、透明writer |

代表固定quad中的一个实际full像素（不旋转、不创建新history）；C/X/Y导数仍在该位置以原full-pixel步长求出，首版不冒称全2×2足迹精确等价。代表的texture/normal/roughness/BRDF/IBL求值只一次，low-owned像素用受限层内复制；边界由分类Exact，不能通过最后再算三次完整PBR补数值一致。允许Q1图像与Reference不同，但保存画质损失、闪烁/高光ROI和时序对照。

**调度与历史可用性必须先闭合**：分类不能读取尚未生成的本帧Seed/Motion；从当前depth/winner及实例current/previous变换恢复重投影所需的便宜量，并读Temporal实际已提交的历史产品。当前仓库尚未证明存在可直接借用的同分辨率HDR/depth/完整identity读接口，不能把设计上的借用当0B已交付。Q1施工先确认实际owner的可借用范围、分辨率/曝光与abort交换；确实缺产品时先给出最小历史所需bytes与producer/consumer成本再选方案，不能静默新增全率Surface历史。若history不可得导致Bistro常态全Exact，判资格机制未交付，不能以安全退出认领Q1完成。

### 3.3.1 成熟来源与本地适配界限

复核AMD FidelityFX SDK MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` `sdk/include/FidelityFX/gpu/vrs/ffx_variable_shading.h::VrsGetLuminance/VrsGenerateVrsImage`，非AdditionalShadingRates profile的motion重投影、2×2 luma差值、邻域min/max扩张、tile reduction、rate写入；源码SHA256 `828f44e24846849b108222d4fc5d90a0f5690db9ccb8820c3adc6726f1e45cb3`。这是**Reference**，非已port：上游输出硬件VRS tile且支持1×2/2×1，本地输出软件quad work；保留历史重投影/邻域保护思想，新增完整identity/depth/material例外，不宣称同算法逐阶段等价或将上游MotionFactor放宽当作安全证明。Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091`既有visibility shade/resolve的tile/native shader组织继续Reference，不新建exact字段共享缓存。

### 3.4 单一 Surface Work Queue 的 GPU 布局

应**重构/替换**现有 `NativeExecutionBins` 的分类/Finalize/消费模型，而不是在旧 Bins 后面新叠一整套等价的 Material Queue。

```text
Final Visibility/Depth
  -> Classify 8x8 Tiles, each contains 16 native 2x2 quads
       for each quad:
         validate 4 winners + material recipe + depth/normal/quality hints
         if eligible:
            emit ONE representative sample into route.lowRate range
            record quad selector/mask/representative pixel
         else:
            emit each valid 1x1 pixel into route.exact range
            record full-rate coverage and exception flags
  -> Prefix/compact/finalize route counters (GPU-only, bounded)
  -> DispatchIndirect per (program, BindingSet, rate-class)
       lowRate (real quarter sample count) -> LowRateColor / LowRateReceiver
       exact 1x1 (only exceptions)        -> native HDR per exact pixel
  -> SurfaceResolve on missing pixels ONLY
       reads lowRateColor + full Visibility/Depth/cheap guide
       writes ALL low-rate-owned HDR pixels, including the representative;
       never overwrites exact output
```

**2026-11-16物理调度重设计**：沿用已有route-tile mask形式并替换其执行组织，不叠加u32/P全屏队列。每8×8 tile最多16个2×2代表；low bank每条tile+quadMask为8B，四tile压入64lane工作组，保证wave内真正执行较少昂贵样本。Exact仍12B tile+64bit mask，空队列dispatch=0。预留全屏最坏容量必须显式计费：当前25route、32400tile的全Exact queue=9.27MiB；low-enabled双bank方案为15.45MiB，增加6.18MiB，并非节省内存。先算ADD/0-50-100%收益再选固定分区或bounded分窗，不能凭压组名字说高效。

**Reference零覆盖成本约束**：直接编译Exact kernel/直接Receiver寻址；无low route不创建low bank/color/resolve、无全屏sample map、无单独full Seed遍历。Exact writer融合已有重建的Seed，背景由已有classification写；真正low quad的其余3个Seed从同一轻量Facts边界补齐，不能因为出现1个low route就在全屏再次恢复几何。是否共享cheap guide按已有真实consumer决定，不启动精确共享缓存试验。

需要一套可审计的 `SurfaceWork` 紧凑逻辑：`repPixel`, `quad`, `route`, `rate/exception`, `generation`。Work Entry 应尽量是紧凑 `u32`/`u64` 编码和 Route 元数据，不应每像素写 32～64B 的新全屏对象。现有 Bins 8×8 Tile Capacity 已有完整设备 Limits 管理；新算法必须在同等容量约束下**有界、不丢可见像素、不用 CPU readback 决定工作**，处理 193×129 NPOT、超长 Route List、多 BindingSet、全帧几乎 100% Exact 的最坏情况。

**两个可用的物理输出手段**：

- 推荐第一版：`lowRateColor`（960×540 `rgba16float`，1080p ≈3.96MiB）+ 最终 `hdr`（已有全率 `rgba16float`）；Q0 像素直接写最终 HDR；低率代表写 half 缓冲；Resolve 写该低率 Quad 的全部有效像素（包括代表点；代表只写 half 缓冲时，否则最终 HDR 漏写），**不在同一 Pass 读取并写入同一 HDR 子资源**。相同 2×2 Quad 的材质/几何资格必须在分类期证明，禁止跨不连续边界随便 Bilinear。
- 若编译期材料输出组织要求改变，可将紧凑 `SampleId -> SampleData` 放在有界 GPU Queue，但**必须同时列出全率 Exact 最坏内存**；不能再新增一个等同全屏大小的 `highRateColor` 长期临时产品。HDR 最终仍由唯一 pixel-writer 规则覆盖。

一个像素可能属于 Exact Lane 或 Low-Rate Resolve Lane，二者在工作图中互斥；初始 Background 单次设置。随机的 Per-Pixel Scatter、Indirect Dispatch、Pipeline 切换可能让低率减法收益被吞噬，必须测提交时间、GPU Occupancy 间接征兆与内存访问形态。**不要只把 64 个线程里的 48 个设为 inactive，然后称已经减少 75% Shader 成本。**

### 3.4.1 SSSR Receiver与Surface采样对应，删除全率映射常规税

`f6a0ba9d`在全部Exact时仍分配4P映射+P条payload，1080p Base从47.46MiB增到55.37MiB，已实测读取税。新方案的Reference和Q1都不能把全屏u32映射当免费默认。

首版候选采用**分离角色、直接像素地址**：完整几何guide继续保证SSSR hit取向；response/baseline由最终像素的Surface代表与相同权重写成直接可索引产品（Exact写自己，low Resolve从同一材质样本展开其4点）。这只增加便宜packed展开，不再运行完整材质，也无需sample指针追踪。SSSR固定full/low Trace率独立，选择的workpoint可以是重建像素，但所用response/baseline必须与该HDR一致；采样近似是显式Q1，不能算完再用另一点的baseline替换。几何guide存法线精度/双lobe需求按实际consumer定义，不无依据缩小高光能力。

此候选不承诺PBR Receiver物理quarter allocation：直接全率Base payload仍47.46MiB，只删除4P=7.91MiB映射及dependent load；low trace WorkSurface保留24Q。若后续改为纯workpoint Receiver，需另闭合全率Finish响应与hit guide，不能本轮空口认领。VT代表需求保留双mip/Used/Wanted，纹理过渡检查可来自现resident/fallback状态，不能按tile跨64帧漏报。

VT需求不能只保留代表点：四个原full像素足迹所需的双mip Wanted须由有界需求路径覆盖，实际代表采样的ancestor仍记Used。优先复用Recipe可独立求出的UV/足迹与现反馈owner，不为反馈重跑完整BRDF/IBL；无法在有界成本内覆盖的动态UV/非局部依赖按该Recipe Exact。此局部例外不能退化为全部Texture/VT都Exact；双mip跨页/ancestor/返回域必须用新Low路径独立验证和计费。

### 3.5 重建策略与历史

**V1 推荐**：同材质/相容几何 Quad 内按Q1误差预算复制/受限过滤代表 Radiance；对合法重建区域输出 Coverage/Confidence；边界/高频完整 Exact。先验证没有低率 2×2 块状边缘、贴图闪烁和不正常暗斑，再考虑更复杂时域分布。
**V2 可选**：代表点按固定相位轮换，借用经 Identity/Depth/Motion 校验的历史积累；**不能直接假定 FSR3 自带稀疏材质重建**。如果需要新 Surface History，必须证明它有独立收益且不是建立第二套常驻 Temporal Owner。NVIDIA NRD 指出真实低率 Trace 和低率 Denoise 是两个独立维度，低率重建依赖合法几何 Guide 与信号表示。  
**Exact/Reference**：在**同一新 Renderer、同一材质 Shader**下把 Rate 全设 1×1 作为 Q0 对照。不保留旧 NativeSurface 生产 Owner 作为 Runtime A/B 桥。旧 Commit 只用于冻结对照与故障追溯。

### 3.6 量化的前置资格门槛

记可见像素为 `P`，合格 2×2 覆盖比例 `f`，且忽略边界额外异常时：

`P_material ≈ P * (1 - 0.75*f)`。

| 有资格覆盖 `f` | Material 样本减少 | 对 2,073,600 全部像素的概念样本数 |
|---:|---:|---:|
| 25% | 18.75% | 1,684,800 |
| 50% | 37.50% | 1,296,000 |
| 75% | 56.25% | 907,200 |
| 100% | 75.00% | 518,400 |

实际可见数、Program Cost、阴影和各类例外改变真实收益。需要报告 **cost-weighted eligibility**：`Σ eligible_program_cost / Σ all_program_cost`，而不只是 Tile 占比。  

**本轮完成硬门**：原生1080p完整Bistro静止与相同移动轨迹，分别统计Lit（另列textured PBR）的Exact数`E`、Low代表数`L`、覆盖像素`P_expensive`，验证`E+4L=P_expensive`（可按合法尾部/例外域精确扩展），真实昂贵样本为`E+L`、删除为`3L`。以两种轨迹都删除至少**30% Lit昂贵调用**作为“大量”的首轮明确交付门，约需≥40%昂贵像素覆盖；这是新的验收目标，不是已测能力或FPS承诺。还须非Unlit主route实际执行Low shader，保留完整VT需求/Seed/反射响应和Q1质量验收。若只有Unlit下降、复制了已经算过的全率结果、或为了通过把Bistro主route判回Exact，均判**未完成**，不得用其他模块受限退出替代该结论。

每次只报一张可复算的同条件表：`Lit Exact/Low、textured Exact/Low、Classify+Finalize、Material、Resolve、SSSR WorkPrepare/Receiver/Finish、Seed、总GPU span P50/P95`。有条件取得每route GPU时间时再算weighted成本；没有则报告计数和时间原值。画质门：完整静止/移动/停止回放、thin-edge/纹理/normal/specular/coat/contact-shadow独立ROI，色彩空间与曝光一致的Reference对照；允许软化但不允许遗漏像素、块边/闪烁/漏光。数值不要求逐pixel一致，具体误差阈值在首次Q1 Reference画面和人工ROI审阅后冻结，不能边失败边放宽。
`T_reducible` 不等于 scope193 整核时间：M1 必需的全率 Seed/Identity、背景、清空与共享恢复不得全部认领为删除；分类/队列按相对旧工作增量计费。未取得每 Route GPU 成本时，纹理查询数/源码行数只是结构代理，不称 cost-weighted GPU 时间。未来 Kernel 未实现时不能伪造新增税实测。

净收益模型：`ΔT_surface ≈ T_reducible * 0.75*f_weighted - (T_newClassify + T_queue + T_resolve + T_extraFacts + T_worstExceptions)`。  
示例仅为成本逻辑测试：若 `T_reducible = 5ms`, `f_weighted = 60%`, 新固定税 `0.8ms`，理论净省 **1.45ms**；并非工程成功证明。大改造期望 2ms+ 整帧收益空间，**但不能把 2ms 设为反复 Patch 直到达到的死循环**。若 Cost Census 表明理想上界都不足以支付税，直接选择同一新后端的 Exact Material/VT 改造，避免耗费另一轮大工程。

### 3.7 与旧 v2.0 中真正有用项的关系

**可以采用，但必须属于本次稀疏主链**：按需 Tangent、直接 UV 差分点积、拆分长 Live Range、减少真正重复 Vertex Pull、软件 Padded BC 极端慢路径优化、可证明安全的 Sampler/BC 资源校正。  
**不直接采用**：固定强制 Two-Decode、128B→64B 推算 16VGPR、所有 Material 的 VT Feedback 1/64、全率 16B万能 Receiver、无云 R8 Shadow 的无条件 Storage Write。具体物理 Pass 切分由 Instrumented Cost Card 决定：若合并更快就合并，若分离能实质删除工作就分离。

---

## 4. Arch-02：低成本 Pixel Facts / Motion / VT — 不让辅助数据夺回材质收益

### 4.1 Pixel Facts 是逻辑语义，不是强制全屏 Position G-Buffer

仍需完整的有效性、Depth、必要 Motion、Temporal Identity、Response/Reactive 信号；**这些产品不需要所有像素的完整 Material Graph、Normal Map、BRDF 和 UV 导数**。既有 `seed_surface()` 需要世界位置和前帧变换，但可以研究按刚体/静态/形变分支的轻量求值：

- **Static Camera Geometry**：用 Depth + 逆 VP 恢复当前 World Position，使用相机矩阵预测历史位置；验证 reversed-Z、jitter、near clip、远景精度。
- **Rigid Instance**：Depth 恢复当前世界点，已发布的当前→前帧实例变换把同一个局部点投影到历史位置；非均匀缩放/镜像/剪切需要正确逆矩阵或与现有精确路径保持 Q0 例外。**有逆矩阵成本或误差时不应重新引入已经失败的全对象逆矩阵方案**。
- **Deform / MASK / Hashed / Changed Topology**：保留真实 Winner/Instance 及严格 Invalid/Reactive，必要时选择昂贵 Exact；不将不可复投影的点伪装成稳定历史。

可保留全率 Seed Texture 接口以复用 FSR3 和所有消费者，但实现的生产者不应由 Material Rate 决定。最重要的是比较 `Cheap Facts + Sparse Material` 与原先 `Material Fused Seed` 的**整帧净成本**；若分离后总重复 Geometry 大于节省，应让 Exact 样本融合 Seed，低率无样本像素由轻量 Facts 生成，而不是强制全屏重复几何完成。

### 4.2 Temporal Identity、Reactive 与 FSR3 正确性

目前 `native_temporal_seed.ts` 生产 `rgba32float` Seed + `rgba8unorm` Response + `rgba32uint` Identity，之前按 Generation/Material Revision 建立身份签名。**不允许无证据截断 Geometry/Instance Identity、读上一帧未提交内容或漏掉背景像素**；允许减少色彩、法线、Motion 的计算精度，但有明确误差/有效性规则。  
`reconstructionConfidence`（真实 1×1 / 2×2 代表 / 空间 Resolve / 历史成功 / 历史拒绝）不一定是新纹理，可打入现有 Response/Temporal Mask 未占用位，但必须检查现行 ABI/消费者位语义和动态寿命。不能假设“FSR3 自动知道哪几个像素没有真实着色”。新增新鲜 History 的效益必须逐步证明。

### 4.3 VT Residency 与 Shading Rate 解耦

当前 `native_surface.ts` 的 VT Feedback 约每 2×2 采一个，`virtual_texture.ts` 同时维护 Wanted/Used 与重要性。Material 着色降率后仍要满足 **当前画面所需页**和移动前的预取需求。  
**新接口**：`VT Demand Producer` 可以从已选 Material Sample 的 UV Footprint 精确记录页需求，再结合 Visibility + Material Metadata/已有 Residency 邻域做保守预测；对于重建像素不额外完整采样四次纹理，但必须保证缺页可检测且不会被“等 64 帧扫完”掩盖。颜色所需的第二级 Mip/Aniso 页不应无条件停止报告；可以分 Wanted/Used、可见优先级、未来 Mip/边界扩张。

**重要反例**：2×2 中存在相同材质但不同 UV 岛、快速横向扫过 UV 尺寸小的瓦片、临时显现的 MASK 树叶、1 像素细纹理，在这些区域应触发更密集 VT Demand 或 Exact。以“页集到达延迟 P95、缺页像素比例、视角归返恢复时间”验证，而不仅仅统计 Feedback 原子调用减少数。

### 4.4 Material Baking 是可选后续能力

离线仅 Bake **纯 Material/UV 依赖、不随 View/Time/Instance 改变**的子图与静态 Channel 组合；仍保留动态材质求值和原 VT 压缩/驻留体系。收益来自减少真实 Texture Fetch、数学和 Route Code；代价是离线 Cook、Package 体积、纹理失真/动态失效。仅在真实热 Program 的 Cost Census 证明有效后加入，不纳入第一批强制交付。

---

## 5. Arch-03：SSSR Receiver 从全率生产改为真实低率需求

### 5.1 当前错误的生产频率

`SssrAbi.ts` 目前 `receiverBytes = W*H*(16+8*lobes)`；双 Lobe 下 1920×1080 **63.28MiB**，Base 单 Lobe 为 **47.46MiB**。`sssr_work_prepare.ts::prepare_surface` 在低率 960×540 每个工作点读所在 2×2 四个**全率材质 Receiver**，再选最合适候选。若 NativeSurface 再做低率材质，这会强迫额外全率 Roughness/Coat/Normal 求值，抵消主收益。

### 5.2 正确的新 Producer/Consumer 合同

1. **几何优先的 Work Point Selection**：从真实最终 Visibility/Depth/Identity、Material Recipe 静态 Lobe 资格和轻量 geometric normal/depth 选择 2×2 中的有效样本；明确当前 Profile 的 Selection Quality，不能因缺少真实 Roughness 把材质永远略过。
2. **与 Material Sample 对齐**：SSSR 需要真实 Base/Coat 评价时优先复用 Sparse Material Work 的代表样本；若候选点不同/高频 Lobe/材料需要细节，再生成有界的 Receiver Exact Exception。避免生成全率 Receiver 后丢弃。
3. **按 Low-Rate Work 组织**：`SSSRReceiver` 改按低率 `workWidth × workHeight` 编址，数据与一个真实 `(fullPixel, identity, depth, valid, lobeFlags)` 索引关联；维持原 GGX/VNDF、Base/Coat Response、Reflection Baseline 与混合能量合同。
4. **Trace/Temporal/Spatial/Finish**：保留现有 SSSR Low-Rate Trace、Prefilter、Reproject、Spatial 及 Composite 的关键阶段；按新的 Receiver 映射迁移真实当前和历史 Identity，不用旧 Full-Rate 地址索引隐式推断。
5. **质量例外**：强镜面、微小高光、薄几何、错误历史、Coat 强边界，返回精确真实样本或用经过验证的 fallback；必要时 SSSR 本身可直接退回 IBL Baseline，而不是采不存在的 Receiver。

双 Lobe 仅主体 Buffer 的理论逻辑分配从 **63.28→15.82MiB**，净少 **47.46MiB**；新增的代表索引/异常、Geometry Guide、History 另计，不能将 47.46MiB 宣称为驱动显存峰值下降，也不能把 SSSR Trace 时间当作全部可省。

**M0 源码核对补充**：`sssr_composite.ts::main/reconstruct` 当前逐全率像素读取 Normal/Alpha、Response 和已计入 HDR 的 combined Baseline。M1 必须同时替换此消费者：低率 Quad 使用与 SurfaceResolve 同一代表/权重的 response 与 baseline；Exact 像素使用其真实材质结果，未获支持时保持原 HDR。不能从 Exact HDR 扣除另一代表点的 baseline。接收点异常只修复接收/合成需求，不能暗改 fixed-rate Trace 域；Reference 须保留全率材质响应的精确合成。

异常容量必须覆盖全率最坏域：`Q` 个低率点和 `E` 个额外 Exact Receiver 的主体为 `(Q+E)*(16+8*lobes)`，另计映射。若始终保留 half 主体且 `E=P`，双 Lobe 主体可达 **79.10MiB**，比旧 63.28MiB 更大。优先统一有界池、Exact/low 共享容量；失配完整 GPU 重分类，不能截断或将缺记录读作黑色。M1 决定物理调度，M0 不预分配该池。

### 5.3 更深的协同：Reflection Baseline 和 IBL

当前 `native_environment` 会计算预过滤 Specular IBL 与 DFG，SSSR 再通过 Replacement 纠正；稀疏材质下必须使**Base 和 Coat 的被替换基线**与最终 HDR 使用同一代表/混合权重和曝光。不能 SSR 色彩低率了，但 Baseline 仍全率或反之，导致画面亮度随反射开关变化。  
低 Roughness Screen Miss 不可直接拿 Surfel Diffuse 充当 Radiance；保留天空/Authored IBL Fallback，方向性世界 Radiance 成熟后再增加分层查询。

---

## 6. Arch-04：Low-Rate Physical Sun + VSM Receiver；不是重建 VSM

### 6.1 与已有 VSM 成果的边界

保留最近 `source/page` 3-segment、相位支持域复用、Page/Caster/Clipmap 及已通过的正确性；未解决的动态 Fog、透明、多 View、全 Dirty 和候选膨胀作为**专门压力项**。本次真正主攻**屏幕接收点采样频率**，不把页的生产率、Geometry Raster 缩成原来的四分之一。

### 6.2 低率 Sun 的数据与误差

`SunIncident` 是物理太阳光源入射 RGB 辐照度（包含大气/云透射），`ShadowVisibility` 是 VSM 几何遮挡因子 `[0,1]`；Material BRDF 应用在真正着色样本上。可先在半分辨率 Work Point 上查询 VSM，再由 Depth/World-Plane/Normal/Material/ShadowEdge Guide 做有界重建，重要接触边界 Q0。  
质量交换：允许非关键区域半影更软、动态阴影短暂时域收敛；**不允许**把无效 VSM 页误判成 lit、跨 2cm 薄墙直接继承相反表面 Shadow、让薄叶片的阴影冻结。提供低率 Shadow History 需携带 `vsmContentVersion`、Camera/Light Revision、Receiver Surface Signature；移动光源或 Dirty Page 必须失效。

### 6.3 物理资源格式是候选，不是硬性设计

现有 `opaque-directional` 为全率 `rgba32float`（31.64MiB）；如拆分实际消费者只需 Shadow，Q1 可用 `r8unorm` / `r16float` / `rg16float` 或 Byte Buffer；HDR Sun 只读取已有 Atmosphere LUT。**不能假设任意 GPU 都支持 R8 Storage Write**，应由 `GPUDevice.limits` 和 Format Feature/Usage 在资源创建前协商。Debug Color 不能混入同一纯阴影数值通道，使用显式 Debug Product。  
同理 `rgba16float` 受高 HDR 光度影响，使用**统一 Pre-exposure/P_t** 与动态范围实际 Max 监控，不能宣称 Pre-exposure 天然阻止 Inf/Overflow。

### 6.4 先测试 Sun 与 Sparse Material 是否共享采样域

- **候选 A**：Sun 以独立 half-rate receiver 生成，适合跨多个材质和 GI/透明消费者；低率阴影异常额外补算。
- **候选 B**：Sun 在 Sparse Material 的选中样本内融合求值，直接省去中间 Sun 纹理；如果还需要 Fog/SSR/Debug 的 Sun 数据就单独为其提供小工作域。

裁决依据为 `ΔT_sun` 的**整帧**值、寄存器活跃、VSM 采样数、额外重建/输出/Texture Traffic、Debug/Material 质量，而非“Pass 少就更快”。不要在同时开发两套长期生产 Sun Owner 的条件下结束模块。

---

## 7. Arch-05：统一 Lighting Model，但不强行更换 BRDF 数学

### 7.1 保留的现有物理底座

[`lighting_brdf.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/lighting_brdf.ts) 已有 GGX NDF、Smith Correlated Visibility、Schlick Fresnel、Lambert Diffuse、Clearcoat F0 等合理的现代 PBR 核心；StandardMaterial 有 Metallic/Roughness、Specular、Coat、薄叶片透射。先不以更换 BRDF 公式为重构重点，优先减少其实际执行的像素数与重复的光源入射计算。

### 7.2 场景能量分工

在**场景线性**空间，规定：

```
Lo_surface = L_emission + L_direct_sun + L_direct_local
             + L_indirect_diffuse + L_indirect_specular
L_camera  = T_media * Lo_surface + L_media_inscattering
L_preexp  = P_t * ConvertToWorkingRec2020(L_camera)
L_display = DisplayTransform( AdaptExposure(E_t / P_t) * Reconstruct(L_preexp) )
```

上式为职责分离的概念表达，不是可以在任意位置交换乘法/Filter 的逐步可交换公式；Bloom/FSR3 的顺序、Pre-exposure、Transparency 和 SSSR Base Replacement 仍需保持现有实际消费合同。

- `DirectIncidentLighting`：单位为入射辐照度/辐射度的正确表示，太阳/局部光及 Visibility/Cloud Shadow **先于 Material BRDF**。
- `DiffuseIndirect`：Surfel 中必须明确到底是 Irradiance `E` 还是已除 `π` 的 `D=E/π`；EEngine 当前 GI V2 Donor 的说明为 `D`，不能在 Surface 中再乘一次 `1/π`。
- `DirectionalIncidentRadiance`：以方向为条件的 Radiance `L_i(ω)`，粗糙镜面与雾可以借助相应角度积；**绝不直接用漫反射 `D/E` 当成低粗糙度镜面 Radiance**。
- `Visibility/AO`：VSM、Geometry/World Query、GTAO 是不同尺度的遮挡证据；避免 AO 在已具有相同遮挡效应的 GI 上再无界相乘造成黑角。允许有界 Contact AO 补偿。
- `SSSR`：采用物理上“替换已经计入的 Specular Baseline”，保持 Base/Coat 的能量一致。不要每个 Reflection Hit 再重复加一套天空/IBL 能量。

这些是**语义接口，不强制增加三张全屏 Texture**。若 Consumer 内部就地可算更快，应保留 Kernel 内函数形式。

### 7.3 局部灯和未来阴影

当前 `native_local_lighting.ts` 使用 GPU Light Database / Cluster、与物理太阳的 VSM 分离。B++ 不必在本轮把每个局部光也升级为 VSM；保留可扩展 `LightVisibilityProvider`：`physicalSun=VSM`、`importantLocal=budgeted shadow`、`regularLocal=unshadowed/low-cost`、`GI lighting=approximate query`。  
需要将不同灯的材质照明、Emissive、AO、ShadowMask 的数据合同统一，后续添加夜景/地牢高质量局部阴影不用再次推翻 Surface Owner；具体多光源 Shadow 方案属于后续单元，不当作本轮交付。

---

## 8. Arch-06：Surfel GI — 保留核心算法，替换昂贵世界光线查询

### 8.1 分级 Lighting Query，而非不合理的“任意场景零漏光 3% Triangle Proxy”

当前 `SurfelGiRenderer.ts` 发布 `WorldRayScene`，`surfel_integrate.ts` 内联 `worldRayClosest` 并在 Hit 后物理材料/太阳遮挡求值。Sponza 历史 Integrate 30.42ms，Frozen Ray Hit Replay 显示 Query 代价巨大。**GISceneQuery 的优化收益方向明确，但不能把 Replay 时间当 Proxy BVH 时间。**

设计独立 `LightingSceneQuery`（不是替代用于拾取、碰撞、Oracle 的 `ExactWorldRayScene`）提供：

```ts
// 概念返回 ABI，可压缩为 GPU Struct。
type LightingHit =
  | { status: 'hit'; t: number; normal: number[]; materialId: number; color: number[];
      opacity: number; emission: number[]; confidence: number; publication: number }
  | { status: 'miss'; confidence: number; publication: number }
  | { status: 'unknown'; reason: 'unresident'|'truncated'|'invalid-version'|'out-of-domain';
      publication: number };
```

**近场/边界**：动态 Mesh、高曲率、小孔、门洞、薄墙/双面、带 Mask 的叶片使用结构保护、局部细化或必要 Exact Any-Hit；近似模型有真正的 Orientation/Opacity/Distance Error 预算。  
**远场/漫反射**：允许 Cluster Proxy Cut、聚合非视角动态 Diffuse/Opacity/Emission，先比较候选 BVH 的 Traversal 成本、内存/Streaming、画质。可参考 meshoptimizer 的 Cluster-LOD RT 配置，但不能简单将屏幕 SSE Root 直接充当 RT Occluder。  
**Unknown ≠ Miss**：页未驻留、版本不符、覆盖范围外不得被解释成天空无遮挡；优先拒绝更新并保留**经过版本验证的上一有效辐射**或使用有界保守退化，同时暴露 Coverage/Unknown Counter。若历史同样无效，使用明示的质量降级，不能因未加载造成无法解释的白光漏天。

### 8.2 Surfel Integrator：物理一致与预算驱动

保留目前忠实移植的 WebGIYA/EA SEED 的 Pool、Grid、Guiding、逐样本依赖、MSME 和 Radial MSM4 关键阶段，**不能暗改每 surfel 一次随机/太阳 query 而仍声称结果与 Donor 等价**。  
可引入：优先级预算（Newborn/Dynamic/Visible/Historical）→ 顶层有界 Query Work → 合格的 Proxy Traversal、较便宜 Material Hit Shading、World Sun Visibility；世界更新间隔依赖 Scene/Light/Weather/Query Revision，而不是每帧盲目刷新所有 Surfel。  
**VSM World Sun 快路径仅是后续可选**：Page 有效不自动保证完整 Caster Coverage；必须验证符合 GI World Point 的 Clip/Atlas/深度和 ContentVersion，无法证明则 Proxy Any-Hit。首先交付不依赖 VSM 的 Proxy GI 正确性和成本，后面再决定加速是否有正净收益。

### 8.3 GI Screen：低率 Receiver 与结果，减少全率 Geometry Complete

当前 `surfel_find_missing.ts` / `surfel_resolve.ts` 依赖 `surfel_visibility.ts::surfel_receiver()` 的 `geometry_complete_resolved`，为全率 Position/Normal 付费。目标：

- 按 Producer 需求设计 Geo Guide（Depth→WorldPosition + 压缩 Normal + Identity）；**不强制生成一张全屏 16B“万能 Receiver”**。
- `FindMissing` 的“新增 Surfel 候选判定”未必能与 GI Screen Resolve 使用同频率；分别测量。保持 Donor 必须的 coverage/keepalive/alloc 语义，不能无证据把 FindMissing 直接 Quarter Rate。
- `Resolve` Q1 可在 half（1/4像素）计算 MSM4/64-candidate，使用正确的全率 Depth/Normal/Identity Guide 双边重建；若薄墙/折角不合格则高率例外。 
- `SurfelTouch` 原子消重不能用会漏 Slot 的固定哈希；必须有显式冲突/溢出回退，且 Cost Card 比较额外 LDS/Barrier 对近乎满屏的收益。

### 8.4 方向性 World Radiance：**接口预留，默认不强制建 Probe**

`DiffuseIrradiance` 与 `DirectionalRadiance` 可以共用：世界位置、空间变换、Publication Epoch、有效性/置信度、GI Proxy/Hit Shading 资源。但数据不等同。  
可在 GI 真实提速后，为**中粗糙度反射**按需建有限方向探针、Octahedral/SG/SH 近似；低粗糙度镜面 Screen Miss 继续维持合理的局部环境/天空 Fallback，不能用 6×6 Octa Probe 冒充高质量平面镜。  
方向性探针具体分辨率、Update Rays、Distance Moments/Parallax、内存和 0.xms 预算必须先完成设计资格；当前**不固定** 4096 Probe / 18,432 Rays / 0.4–0.8ms。

---

## 9. Arch-07：Weather / Transparency / VSM — 正确的物理边界和低率预算

### 9.1 天气是 Light Transport，镜头光晕是 Post

`Cloud`, `Fog`, `AerialPerspective`, `Sun/Moon` 在场景 HDR 中执行介质传输：`L_camera = T*L_surface + L_inscattering`。物理体积光柱由密度、光照/Shadow、相函数和深度积分形成。Bloom/Glare/Lens Flare/Vignette 是相机效果，在重建后和显示层处理，**不得把 Lens Bloom 称作 Fog Sun Shafts**。

### 9.2 优先改变真正昂贵的计算频率，不仅压纹理

- 保留已经实现的 Cloud/Fog Joint Prefix、低率 Initial + Repair、16×16×48 Incident、Depth Prefix 等；对“远场、低对比区域、低透射变化”收紧 Repair 工作域，并给 Cloud/Fog 各自独立的 Raymarch Count 和 P95 限额。
- `WeatherEndpoints` 当前有两张大纹理 L/T 的传输。可比较 `rgba16float`、有界编码和“低率共享 + 稀疏 Repair + EnvironmentResolve 直接读”的产品变体；同时量测 shader 额外分支和读写，不能为省纹理在 Resolve 端重跑昂贵 `cloud_to_depth`。
- 有 Surfel GI 时**暂不**把 Diffuse Irradiance 乘 `1/(4π)` 直接塞进 Fog Sky；GI `D=E/π` 与体积散射的 `∫phase(ω)L_i(ω)dω` 不是同一物理量。只有来源正确的 Directional Radiance/低阶 SH 生产后才可加入体积间接散射。
- Cloud Shadow、Solar Incident、VSM Shadow 必须注明各自贡献和 Query 资格；太阳可见性仅计算一次的前提是下游有真实复用关系。

### 9.3 Transparency

保留现行 K=4 Layered OIT + Weighted Tail、折射和 Weather Segment 接线；透明几何可能不在 Opaque Visibility 内，不应被“Opaque Quad 低率”错误吞并。透明的 Reactive/Motion/Depth、低率天气前缀插入顺序与 FSR3 输入必须继续正确。后续透明低率可独立研究，但不强制与 Opaque VRS 一同切换。

### 9.4 VSM 剩余工作

已有 32-phase 支持与 3-segment Source/Page 成果保留。主要验收是：动态 Fog/透明/多 View 加入后是否破坏保守支持；最坏 Dirty/Candidate Expansion、MASK、极薄 Caster、Page 版本、阴影接触质量和性能是否稳定。**不要以“VSM 曾有 2～3ms”继续重做虚拟阴影生产架构**，而应优先看是否能降低 Sun Screen Receiver 的采样数。

---

## 10. Arch-08：统一 Radiometry / FSR3 / Post / Color 的高性能产品

### 10.1 现有功能的原位升级

`GpuRadiometryPass` 当前已有 1024-bin Histogram、百分位、适应历史、Pre-exposure；`BloomPass` 已有半率 Extract/Down/Up；`DisplayColorGrading` 和 `SurfacePresentPass` 已有白平衡/CDL/GT7/LUT、SDR/HDR；`Fsr3UpscalerRuntime` 已有时域重建。新系统**不再生成第二套 Auto Exposure、ColorGrade、ToneMapper**。

```text
Scene HDR (pre-exposed, Rec2020)
  -> FSR3 Native AA or Upscale (provided valid full-domain Motion/Depth/Reactive)
  -> Reconstructed HDR
       ├── GPU Radiometry Histogram -> Exposure E_t
       ├── Bloom Extract / Down / Up -> Half Glow
       └── Present: Scene + Glow [when enabled], exposure E_t/P_t,
            Display Transform/LUT + optional cheap local camera effects
```

曝光与 Bloom 在 DAG 中为并行消费者，不误称两个都顺序处理同一中间纹理。

### 10.2 值得当场删除的物理中间产品

`BloomPass.ts` 当前有 `composite_main` 全率 `rgba16float` 输出 `bloom-hdr`，`Present` 再读。可将 Bloom 的半率 Glow 直接绑定 `SurfacePresentPass`，在最后一次 Fragment Shader 中合成，**前提**：无其他 Consumer 必须拿到已经合成 Bloom 的 HDR，且 Debug/Overlay/SDR/HDR 路径完全闭合。  
1080p 的全率 RGBA16F 资源名义大小 **15.82MiB**；删除一次全率输出与其后一次读取约 **31.64MiB 的逻辑纹理流量**，实际 DRAM 与整帧 ms 需实测。  
可在 Present 安全融合：Bloom 末级加法、Vignette、轻量 Film Grain、Dither、低成本颜色参数。Chromatic Aberration 若多加邻域 Scene HDR 采样，必须独立 Cost Card；DOF/Motion Blur 因多像素邻域/景深排序不能承诺在 Present 零代价完成。

### 10.3 动态曝光与天气：可控相机，不强制艺术特效

- 保留现有 `GpuRadiometryPass` 正确曝光状态和重建/显示的 `P_t`, `E_t/P_t` 数值合同。可扩展用户显式控制 `autoExposure`, `evCompensation`, `percentiles`, `adaptation rates`, `centerWeight` 等 API；修改必须按 View 的 `prepare/commit/abort` 时序安全。
- 天气太阳高度、云层、雾的变化通过**真实场景 Radiance**自然影响 Histogram；天气美术 Profile 可作为可选明确的镜头预设，不能在 Shader 中默默同时增大 Sun 亮度又调曝光造成双重补偿。
- 保持 SDR/HDR Display LUT 与色域、Gamma、动态调色参数的边界；静态 LUT 重建可能导致 CPU 写入，不称“整帧 GPU 0 成本”即无任何性能影响。

### 10.4 预留扩展但不强制交付所有高级镜头效果

`Post Domain` 定义：输出 Domain、HDR/SDR 位置、是否需要 Depth/Motion/History、Scratch 容量、Runtime Profile/Version、Owner。Vignette/Grain/CA 是本轮轻量交付候选；真正 DOF/Motion Blur/Lens Flare 单独以后建立算法单元，并以成熟上游算法与正确透明/时域输入验收。用户的高画质目标是**长期可扩展**，不是本轮必须全部实现、拖慢主要渲染主线。

---

## 11. Arch-09：FrameProgram / GPU Runtime / Streaming / Ownership

### 11.1 不重写 FrameGraph

保留 `FrameGraph`, `CompiledFrameGraphCache`, `FrameProgramLowering` 的宏调度和资源复用。新增的是**多频率 Semantic Product** 与实际 Cost Counter：`sampleCountExact`, `sampleCountLow`, `quadCoverage`, `exceptionReason`, `receiverWork`, `shadowWork`, `GI Unknown`, `material VT Wanted/Used`, `queueOverflow`, `versionReject` 等。GPU Counter 只有 Debug/Profiler 异步读取，**不参与当前帧 Work 控制**。

### 11.2 完整事务边界

对于所有新增 Owner：

`prepare → graph resource dependencies → encode in current command submission → commit on successful submission → abort/retry does not promote history → fence retire → device loss/reset/resize/multi-view cleanup`。

每个 Product 有唯一生产 Owner，所有实际消费者及 Debug 读取都注册依赖；不能用同一 Storage Texture 在一个 Pass 的冲突资源视图中读写；不可越过未提交世界 GI Snapshot 把当前帧生产的内容错误标成上一已提交有效缓存。  
**这与 `AGENTS.md` 一致**，同时本轮经用户明确授权修改“Q0 是默认完整精度”的历史画质偏好：默认可以是新的 Balanced Q1，但必要执行安全与真实性不变。

### 11.3 CPU/Startup 同样进入最终报告

Renderer CPU 构建 Material Route、Pipeline/BindGroup Generation、Streaming/Worker、Geometry Query Publication、VSM Dirty/Submission 和启动首次可交互必须一起计费。但不把启动和全帧 NativeSurface 改造揉进一个不可交付的巨大单元。  
Stage 改造不能依赖本帧 GPU→CPU→GPU 控制；不可新增额外提交；动态 Geometry/VT 缺页不是允许漏显示的“优化参数”。保留原启动预算/Asset Streaming 成果，必要时在最终集成捕获 P95/首次画面和资源归零。

---

## 12. 明确的 Quality Profiles 和“允许牺牲什么”

| 配置 | **Reference (Q0)** | **Balanced (默认目标 Q1)** | **Performance (可选 Q1)** |
|---|---|---|---|
| Internal Render Scale | 1.0 | **1.0** | 固定 0.80 / 0.77 测试档 |
| Final Visibility | 全率 | 全率 | 内部 Render Scale 对应像素率，**不漏实例/场景** |
| Material | 1×1 | 合格 Quad 2×2 + 1×1 例外 | 更宽松但有物理界限的 2×2 + 例外 |
| Seed/Motion/Identity | 全率 Q0 | 全域合法输出，允许合格近似 Motion | 全域合法输出，低成本 + 历史质量标签 |
| Sun/VSM Receiver | 全率 | 半率主路径 + 接触/动态全率补算 | 半率 / 1/4 率候选，质量异常补算 |
| SSSR | 低率 Trace；Q0 Receiver 参考 | **低率 Receiver + 已有 Low-Rate Trace** | 同上，允许较多 IBL/History fallback |
| AO | 现有真实参考 | Fast/低率默认 | Fast/低率默认，若需进一步改变需单独验收 |
| GI | Exact Query 对照 | GI Proxy + Surfel + Half Screen Resolve | 更少 Probe/Ray Budget + 历史复用 |
| FSR3 | Native AA/按需 | Native AA/按需 | 以实际 Render Scale upscale 到输出 1080p |
| 允许损失 | 非 Q1 的数值目标 | 低频材质轻微柔化，反射/半影局部模糊，部分时域收敛延迟 | 更明显细节、次像素覆盖/反射细节损失 |
| 永不允许 | 漏实例、错 Identity/Generation、未定义资源、遮挡缺页伪 Miss | 同左 | 同左 |

**默认仍需由实测批准**：Balanced 是推荐的目标配置，不代表现在仓库已经这么工作。参考 Q0 和 Balanced 由**同一个新生产后端**配置控制，不可保留两个不同生产所有权。  
Performance 的 scale0.77 内部像素仅为原生的 `0.77² ≈59.29%`；“减少 40.71% 像素”不能外推到整帧，因为 VSM/CPU/Streaming/Output 后处理不一定随之缩放，FSR3 Upscaling 可能自身更昂贵。不许用它冒充 Native 1.0 性能优化。

---

## 13. 预算模型：从“理论少算”到完整帧净收益

### 13.1 重点 Cost Card

| 子系统 | 必须先删除的真实工作 | 新增或扩大成本 | 是否以 ms 保证 |
|---|---|---|---|
| Sparse Material | 代表外 75% 合格 Material/VT/BRDF/IBL/相关 Geometry | Classify、Compaction、Indirect、Half Color、Resolve、异常 | **不保证**；重点关注 2ms+ 空间 |
| Low-rate SSSR Receiver | 全率 24/32B Receiver 生产与昂贵 Material Response | 代表选择、Mapping/Guide、Receiver 例外 | **不保证**；约 47.46MiB 是双 Lobe 逻辑分配差 |
| Low-rate Sun | 全率 VSM Query + World Position/Normal 恢复 | Shadow Guide、Edge Exceptions、History/Invalidation | **不保证**；需要单独验证负收益风险 |
| Cheap Pixel Facts | 从昂贵 Material 核分离 Seed/Motion/Identity 的依赖 | 全率合法输出和可能的 Geometry 重读 | 如果“Facts一次 + Material一次”比旧共享更贵，应拒绝该切分 |
| GI Proxy | 精细 BVH Traversal、真实 Hit VT/Materials、过度二次 Ray | Proxy BLAS/TLAS、驻留、版本、近场细化 | 目前 Query 大空间明确，落地收益未知 |
| GI Half Screen | 全率 MSM4/Surfel Lookup + 可能多次 Geometry Complete | 低率 Guide、双边 Upsampling、边界例外 | 不将旧 8.21ms 全部认领 |
| Weather | Cloud/Fog Raymarch、Repair 与 L/T 资源交通 | 更多直接 Resolve 分支/半精度误差和历史 | 不将峰值“MiB 节约”直接称 ms |
| Bloom Present | 一次 full `bloom-hdr` Write + Read | Present 的 Glow Sample/绑定及效果分支 | 较确定的流量删除，真实 GPU 可能只节省小量 |

### 13.2 设备与场景目标（方向性预算，不是硬测试阈值）

- **Bistro / Dungeon**：首要关注 `Surface+Sun+SSSR Receiver` 的**合计整帧净节省**是否值得大型重构；探索目标 2～4ms 或更高，但不通过质量无限下降追数；另报告低率覆盖和实际材质样本数。
- **Sponza Surfel GI**：优先减少 `WorldRay/Hit Material` 与全率 GI Screen 的几十 ms 结构性工作。当前历史高耗不表示任何场景天然享有 20ms 收益；Query Replay 仅为上界线索。
- **Weather Valley**：比较同一光柱/浓雾预设的 Cloud Initial/Repair、Fog Prefix、Weather Endpoints + Scene HDR，在有效画质下争取量级显著下降；不在不同预设间计算虚假“before/after”。
- **GPU 代际**：GTX1650Ti 和 RTX2060SUPER 分开报告，不做跨卡推算；4GB 显卡不能无理由承诺大型 Zorah/完整高画质全效运行。

### 13.3 Fail-Fast，不陷在旧步骤二

1. 每个**大模块开头一次**做必要的 Cost Census 和 Source/Consumer 映射，列 `DELETE / ADD / WORST`。理想上界不足以支付新增税的分支在开工前停止。
2. 每大模块只选择**一条生产架构主候选**，一次贯通 Producer→Product→Consumers→生命周期；不积累 5 套微架构测不同常量。
3. 模块结束集中做一次针对性 GPU + 实际 Renderer 配对。若净收益小或负，允许**一次有根据的修正**；仍失败则记录负结论：恢复上一稳定 Production Commit，或选择更简单的同一新架构 Exact Profile，**推进下一个独立模块**。
4. 不把某个不达 FPS 的预测写成“必须继续改到达标”；不同 Unit 之间仍要有能运行的稳定主链；最终整帧集成独立完成。

---

## 14. 验证矩阵：工程正确、画质误差、性能收益三本账

### 14.1 工程正确性（不可牺牲）

`VisibilityKey` 与 Generation、Page Residency/Bound、Source/Material Signature、实例总数、没有遗漏像素、无越界和 Work Queue Overflow、Background Write、所有 Output/Reactive/Seed/SSSR Receiver 合法值；本帧 GPU→CPU→GPU 不存在；`submit/abort/retry`、resize NPOT、multi-view、device loss、fence retire、无持久资源泄漏。

### 14.2 Q1 视觉合同（允许有量化差异）

1. **几何/材质**：Bistro、Dungeon 近镜面、纹理墙/地面、法线贴图、镜像/剪切、细格栅、强高光、薄边、UV 岛、Alpha MASK/Hashed。
2. **动态**：固定机位收敛、横向移动、快速旋转、镜头拉近/拉远、物体/太阳/云变化、障碍显现、Camera Cut、帧率跌落后的历史恢复。
3. **光照**：阴影接触/半影、VSM Dirty、SSSR Base+Coat、GI 薄墙和孔洞、室内外 Sky Leak、Bloom/Exposure 日夜场景、雾光柱。
4. **无异常**：黑洞、NaN/Inf、材质串色、跨物体颜色泄漏、厚阴影错误和连续强 Ghosting 必须修复；细纹理或微高光轻微变软可以在 Balanced 的明确预算内接受。
5. **Metric**：按 ROI 对比 PSNR/SSIM/LPIPS（如环境可用）+ Edge/Specular/Temporal ROI；结果同时提供图像对照和数值。不能只看平均 PSNR 掩盖小面积严重错误。

### 14.3 性能/内存/Streaming 口径

1080p / DPR1 / Native Render Scale1 / 固定 Profile / 固定 Scene Release / 相机姿态及输入时间；warmup、稳定窗口、GPU 总 Frame P50/P95、Owner/Slice（排除嵌套双算）、CPU RenderSync/Submit P50/P95、VRAM logical/physical peak、Buffer Capacity/Queue Overflow、VT Wanted/Used/缺页率、VSM Dirty Pages、Surfel Ray Count、首次可交互/完整材质加载、动态 Camera 恢复。  
每次提交：冻结 Before/After 文件哈希、设备/驱动/Chrome 版本、场景与光照设置；做单次有统计窗口的配对，异步 GPU 观测不作为同帧 CPU 控制。严禁把之前 AO/VSM 已得收益再次累计为新方案效果。

---

## 15. 参考实现、源码映射与采纳边界

### 15.1 可参考的成熟实现

| 上游（参考路径） | 实际有价值的部分 | EEngine 映射和边界 |
|---|---|---|
| [John Hable — Software VRS With Visibility Buffer Rendering](https://filmicworlds.com/blog/software-vrs-with-visibility-buffer-rendering/) | Full Visibility + Sparse Shading / temporal convergence，真实样本减少不等于 GPU 时间等比例下降 | `NativeExecutionBins`, `NativeSurface`, `SurfaceResolve`；**参考**，WebGPU 工作队列重设计 |
| [Unreal Nanite Compute Materials / UE 技术文档](https://dev.epicgames.com/documentation/en-us/unreal-engine/nanite-virtualized-geometry-in-unreal-engine) | Material Bins、Software VRS、按材质拒绝低率的质量策略 | Material Recipe / Rate Eligibility；不复制其硬件 RT/ExecuteIndirect 模式 |
| [AMD FidelityFX Variable Shading](https://gpuopen.com/fidelityfx-variable-shading/) | 上一帧 Luminance Variance + Motion 帮助选 Rate | 仅作为质量资格/变化率启发；**硬件 VRS ≠ WebGPU Software VRS** |
| [NVIDIA NRD README](https://github.com/NVIDIA-RTX/NRD/blob/master/README.md) | Trace/Denoise 分频、Checkerboard、SH/SG Full-Rate Guide 重建与历史语义 | SSSR/GI 质量恢复设计参考；不是直接移植整个 NRD 到 WebGPU |
| [Timberdoodle — Gen GBuffer](https://github.com/Sunset-Flock/Timberdoodle/blob/main/src/rendering/tasks/gen_gbuffer.hlsl) / [PGI Screen](https://github.com/Sunset-Flock/Timberdoodle/blob/main/src/rendering/pgi/pgi_eval_screen_irradiance.hlsl) | Full Visibility 提取必要 Guide、半率 GI 与全率引导重建 | GI/SSSR Receiver Guide；不照搬常驻完整 GBuffer/假称最多两次解码 |
| [Wicked Engine — Visibility](https://github.com/turanszkij/WickedEngine/blob/master/WickedEngine/shaders/visibility_surfaceCS.hlsl) | Visibility 基本数据提取、Shading Consumer 分层 | 条件性复用已有行为，不恢复已失败字典缓存 |
| [WebGIYA Surfel GI](https://github.com/jure/webgiya) / [EA SEED GIBS](https://advances.realtimerendering.com/s2021/SIGGRAPH%20Advances%202021%20-%20Surfel%20GI.pdf) | Persistent Surfels、Guiding、MSME、MSM4；保持必要数学 | 已有 Surfel Owner，换 Query 而非重新移植另一套 GI |
| [meshoptimizer / clusterlod.h](https://github.com/zeux/meshoptimizer/blob/master/demo/clusterlod.h) | 面向 RT 的 Cluster Cut / Proxy 层候选 | Offline cook → Proxy BLAS；必须有薄墙/孔洞/Mask 实测资格 |
| [Unreal Lumen 技术详情](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine) | World Query / Hit Shading / Radiance Cache / Reflection 的分层 | 方向性 Radiance 中长期；不把 Surfel Diffuse 当 Mirror Radiance |
| [AMD FidelityFX SDK FSR3](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-upscaler/) | Motion/Depth/Reactive/Pre-exposure、时域重建和 Profile | 保留当前生产 FSR3，新增 Sparse Validity 的正确接线 |
| [Filament](https://github.com/google/filament) | PBR/IBL、CAT16/LUT/Bloom 与显示色彩 | 保留已有实现，安全取消冗余终端 Composite |

**移植纪律**：这些上游在当前文档中均只是 `Reference`，不冒称已经移植/采纳。实施时按 `AGENTS.md` 在**实际启动的模块**固定 revision、license、函数/阶段→本地 Owner 映射、必须保留的算法分支、WebGPU 差异和验证凭据；不因“名字一样”省略其必要阶段。当前已有 Surfel donor 的来源和许可按仓库现有账本继承。

### 15.2 关键源码定位（固定 Commit）

- [`engine/src/render/program/FrameProgram.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/program/FrameProgram.ts) — 语义产品与版本。
- [`engine/src/render/program/FrameProgramLowering.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/program/FrameProgramLowering.ts) — DAG 与所有消费者。
- [`engine/src/render/surface/NativeSurface.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/surface/NativeSurface.ts), [`engine/src/shaders/native_surface.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/native_surface.ts) — Material/PBR/Seed/SSSR/VT 热核。
- [`engine/src/render/surface/NativeExecutionBins.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/surface/NativeExecutionBins.ts), [`engine/src/shaders/native_execution_bins.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/native_execution_bins.ts) — Work Classify/Finalize。
- [`engine/src/shaders/native_temporal_seed.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/native_temporal_seed.ts) — 完整 Seed/Identity。
- [`engine/src/render/reflections/SssrAbi.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/reflections/SssrAbi.ts), [`engine/src/shaders/sssr_work_prepare.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/sssr_work_prepare.ts) — 全率 Receiver/低率 Trace 脱节。
- [`engine/src/shaders/lighting_brdf.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/lighting_brdf.ts), [`engine/src/shaders/native_surface_lighting.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/native_surface_lighting.ts) — PBR/直接光语义。
- [`engine/src/render/gi/surfel/SurfelGiRenderer.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/gi/surfel/SurfelGiRenderer.ts), [`engine/src/shaders/surfel_integrate.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/shaders/surfel_integrate.ts) — WorldRay Query 与世界更新。
- [`engine/src/render/temporal/GpuRadiometryPass.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/temporal/GpuRadiometryPass.ts), [`engine/src/render/passes/BloomPass.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/passes/BloomPass.ts), [`engine/src/render/surface/SurfacePresentPass.ts`](https://github.com/bigbigbig2/EEngine/blob/ceb180152bdc6383c0134577dc64fd27e26266a4/engine/src/render/surface/SurfacePresentPass.ts) — 曝光/Bloom/Display。

---

## 16. 施工与交付接口

**按对应执行文档划分 6 个大模块（含最终集成），不再拆成几十次微型 Step：**

- M0 — 源码与 Cost Census；冻结 Profiles、工作集 ABI 和失效口径。
- M1 — NativeSurface Sparse Backend + Material Recipe + 低率 SSSR Receiver 一次完整替换。
- M2 — Sun/VSM Receiver + 轻量 Pixel Facts / Temporal/VT 频率收敛。
- M3 — GI Query Proxy + Surfel Integrate/Screen 独立闭包。
- M4 — Unified Lighting 物理量、Weather/Reflection/VSM 剩余质量与实际显著瓶颈。
- M5 — Post/Radiometry/Bloom 端点融合 + FrameGraph/Runtime + 全场景最终综合验收。

每大模块完成后在真实实现边界停止评审、报告 `DEL/ADD/WORST` 和收益；必要时区分 M1 的临时完整 Seed 成本与 M2 可删除的已证明成本。**不在某个单元持续改缓存、反复推翻执行组织直至数字达标**；由本地用户明确授权启动下一个模块。详见 [`执行文档`](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md)。

**定稿原则**：EEngine B++ 的成功不是“Setup 变小了、Pass 少了、纹理压成 FP16”，而是能够证明：在保留完整场景和合法图像的前提下，**真实 Material Evaluations、WorldRay Traversals、Sun Queries、Full-Rate Receiver 工作与昂贵 Weather Steps 显著减少**，并且收益反映为整帧 GPU/CPU/P95/内存指标和可接受的 Q1 画质。
