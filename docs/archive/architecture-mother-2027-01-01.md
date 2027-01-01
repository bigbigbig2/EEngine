# EEngine 全引擎架构重构总设计书

**版本：全局架构重置 v1.0（提案）｜2027-01-01**  
**性质：全引擎总设计与源码施工指令，不是完成报告，不是新增永久治理制度。**  
**源码快照：** [bigbigbig2/EEngine @ d9d4296deebdb423c191448a9f32fee5360ea743](https://github.com/bigbigbig2/EEngine/tree/d9d4296deebdb423c191448a9f32fee5360ea743)，编写时远程最新可见提交。  
**施工目录：** 用户指定的 `D:\code\EEngine - 副本`；开工时确认实际路径、HEAD、当前 master 工作树。  
**替代关系：** 本书替代此前局限于第二阶段的核心光传输重构设计，作为 整个 EEngine 的施工蓝图。旧阶段、大卡、DART、v1.3 等可作研究资料，不再作为要求继续保留的生产架构。经用户批准后，现行生产设计归并到唯一 ARCHITECTURE，本文在施工结束后归档；不创建第二套永久架构和门禁。

---

## 0. 给本地 Agent 的总命令

本次是**全引擎结构性重构**，不是第二阶段局部优化。以用户产品目标反推整个引擎的职责、数据流、计算组织及算法。全面审视从真实资产进入引擎到最终像素出现的每一层，果断删除错误架构、重复生产者、过度抽象、历史兼容链和不必要的治理工具；保留已有实现中真正具有物理价值和净性能价值的部分。不限制具体算法、目录名、内部 ABI 或研究路线。

**先完成整体架构重构，形成一条唯一的新生产链，再按真实依赖逐项实现具体算法。** 本轮首个审查点是全引擎结构切换，不是旧版自然场景回归通过。施工期间允许完整功能暂时不可用；不允许通过接回旧 GI、旧反射、旧玻璃、旧材质发布、旧调度等方式维持混合生产链。必要的正确数学、资产解码、查询内核等已存在基础实现可以直接迁入新所有权，并不要求无意义重写。未实现的新算法必须明确未就绪、不予生产资格；不能返回零光、天空、虚假通过或临时伪造结果冒充完整功能。新旧算法的独立研究可在生产链外进行，不允许以永久双链承载临时施工。

不把设计书当教条：若全量本地源码、成熟研究或实际硬件证据推翻其中的内部实现建议，直接修改设计并给出简洁理由。只要不损害下列产品目标、物理语义、外部稳定合同、单链与诚实证据，不需要反复请求细节批准。**不为了减少行数砍掉真实贡献，不为了同名统一建立万能缓存，不为了文档和测试反过来限制核心架构。**

优先连续完成本书第 10 节的结构施工，提交一个可恢复、清晰、全域覆盖的源码版本供用户复审；算法篇是随后逐项攻坚的设计依据，不要求在此结构检查点把所有算法做完。阶段间不新造任务卡、自动授权机、通过证书或复杂审计协议。

## 1. 产品目标与边界

### 1.1 唯一产品目标

EEngine 是一个**通用 WebGPU、现代 AAA 高品质、面向复杂动态真实场景和高密度几何、尽可能逼近实际硬件有效工作极限的 GPU-first 实时渲染引擎**。

不可妥协：
- 对源几何、材质、灯光、环境、相机及介质保持真实物理一致性；动态移动、显露、变形、光照突变真实响应。允许经证明支持域和误差的近似，不允许用少画、漏光、历史涂抹或色调映射掩盖错误。
- 按真实需求生产工作；最大化实际跨模块复用，最小化访问、遍历、着色、显存流量、内存、同步与调度开销。目标是**同等质量下整帧净成本尽可能低**，不是某个 pass 的计数或固定 GPU 利用率。
- 统一场景事实和光传输语义，允许多种空间表示、算法和 GPU specialization。不是大而全的万能求解器，不为共享而共享。
- 功能不存在或不被消费时，不生成无用的重核、资源、history、readback、提交和常驻开销；组件间不存在重复所有权。
- 标准渲染器面向真实通用场景，不为几个靶场或 Benchmark 编写特例；高质量不等于固定成本、任意复杂度均有可实时的精确解。
- 可移植：以实际 WebGPU feature/limit 与 WGSL 支持为依据，主路径不硬依赖硬件 RayQuery、mesh/task shader、device address、通用 bindless、64 位原子或 multi-draw-indirect。不提供无证据的兼容承诺。
- 极简清晰：只保留有实质职责的模块与数据/生命周期边界，优先移除重复层、协议和复杂状态管理。

**现实挑战口径：** GTX 1650 Ti 实际 WebGPU（软件几何查询为重要挑战），1920×1080、DPR 1 原生分辨率；既有 12.4 ms 是历史挑战预算，不是现有成绩、固定 FPS 保证或质量降级理由。维持此前 FLIP ≤ 0.05、JOD ≥ 9.5 等独立高品质挑战方向；必须统一场景、曝光、参考采样与评价口径才可使用这些数字。真实产品还需考察首完整光学帧、流送、P95/P99/Max、动态、显存峰值、其他符合目标能力的 GPU。不存在仅凭设计可保证任意复杂场景同时达成这些指标的结论。

### 1.2 明确保留什么、不建设什么

EEngine 是渲染引擎，不是完整 Gameplay/ECS/网络/编辑器生态。无需借此新建通用任务系统、分布式资源框架、插件平台或超大无界世界架构。已有场景 API、用户可用材质/变形/光效不因范围收缩被静默删除。稳定公共 API、正式 OegPackV7 数据合同、原始资产与证据默认保持；内部 GPU ABI 可以全量重设，但所有生产者/消费者必须一起迁移。若需破坏已发布接口或存储格式，先得到用户明确裁决并提供可理解迁移方式。

公开 `new Renderer()` 默认为标准生产语义；minimal 或参考模式明确 opt-in，不能凭设备型号自动变成不完整渲染器。新架构的初始化和 render 返回应诚实呈现支持状态。

### 1.3 三件事不能混为一谈

| 交付 | 含义 |
|---|---|
| 全引擎结构完成 | 生产所有权、依赖、数据语义、资源寿命与执行路径完成切换；已迁入的算法是真实实现；未实现部分明确不可用；旧冲突链已退役 |
| 算法完成 | 某项功能在唯一新链中实现正确物理语义、支持域、实际消费者及合理工作量 |
| 产品完成 | 完整生产链有代表性真实画质、动态、设备、资源、冷启动及同质量性能证据并经用户复审 |

第一项不是后两项，结构施工的低测试负担不降低最终产品要求。

## 2. 最新源码审视：为何不能只重构 GI

### 2.1 审查事实和范围

已读取最新 Git tree（非 diff），`engine/src/` 有 782 个受 Git 跟踪的文件条目（其中 695 个 TypeScript；含第三方数据、二进制与许可文件，不等同于纯手写代码），总计约 20.21 MB；另有 docs 267、tools 215 个文件条目。这些计数仅用于定位工程规模，不作为删减 KPI。此次在当前快照下累计获取并核对了约 105 个核心 engine/src 源文件的全文/关键区段、工程入口与核心文档，涵盖各主要生产域；非宣称逐行审计全部 782 个文件。未访问未推送的 Windows 工作树，未执行本地 GPU，实测引用来自已提交资料。实施必须以本地实际 import、调用、构建入口和资源消费者复核，不能按文件名机械删除。

当前主要事实链（表示职责而非保证每帧所有节点执行）：

```text
GLB/glTF/发布资产/程序化/OPRC等入口
  -> canonical assets + cook + OegPack + streaming
  -> Scene / RenderSource / SceneChangeSet
  -> ScenePublication + GpuRenderWorld + GpuScene + assets/materials/residency
      -> ViewGeometryExecution / HZB / visibility / NativeSurface
      -> LocalVSM / CSM / LightDatabase
      -> WorldSceneQuery / GiSceneQuery / Core8 / Alpha / hit-material
  -> RendererCore / FrameProgram / Lowering / FrameGraph / Coordinator
      -> 直接光、主表面入射、WRF、ScreenProbeGi、HybridReflections
      -> opaque resolve / SolidGlass / fog / sky / transparency
      -> TemporalFabric / NativeTaa / Exposure / Present
  -> readback / devtools / validation
```

它不是传统简单 deferred，也不是已完成的统一路径追踪器，而是拥有 GPU-driven、虚拟化、可见性缓冲、混合光栅、软件光线查询、缓存/探针、多光效等先进构件的混合引擎。根本短板是**这些构件未形成最少必要工作、统一事实、完整物理和清晰所有权的生产系统**。

### 2.2 已有真实测量提供的约束

| 场景 / 指标 | 阶段一 GPU 动态 P50 | B→C FLIP / JOD | C/B 平均线性亮度 |
|---|---:|---:|---:|
| 动态中庭 1920×1080 | 19.40 ms | — | — |
| Classroom 1920×1080 | 23.29 ms | 0.379 / 5.67 | 1.42× |
| Barcelona 1280×720 | 15.28 ms | 0.248 / 5.88 | 1.09× |
| Lone Monk 1440×1080 | 12.86 ms | 0.755 / 3.95 | 4.81× |

来源：`docs/MASTER.md` 与阶段一证据索引。分辨率不同，不可直接横比 GPU 时间。真实动态遗漏修复前中庭 13.67ms；完整修正 25.44ms；区域更新降低到约 19ms，几何刷新 8.21→2.24ms（列数 32768→822）。说明消除工作量确有价值，却不是相对错误原版的同品质净胜。另有后来被撤回的精确候选 92.49ms 中庭动态 P50（`11bf18491`，`2e25c5122` 撤回；历史失败证据，不是最新 HEAD 性能）。不得把这些历史成绩宣传为当前新版本实测。

A（源作者场景）→B（规范化资产独立渲染）的 FLIP：Classroom .261、Barcelona .156、Lone Monk .172。此组 128 spp 参考仍有严重亮事件噪声，不能作正式误差下界，但说明资产表达/参考语义需要另行解决。B→C 的误差可能还涉及几何、材质、直接光、传输、重建等，不能全部归因 GI。另有运动亮度错像素 18.09%、急转 F+8 暗错 16.89% 的 Classroom 诊断，并非仅 TAA 的独立归因。首完整材质帧约 21.0s，首完整光学帧未确认；239 PSO 完成、136 在该观察窗口未使用，编译活动 24.34s。说明启动与执行是独立挑战，不证明这些 PSO 在任何场景永远无效。

没有当前统一的 PMU 数据，不能从 GPU 时间或代码规模硬判定究竟是 ALU、带宽、占用率、分歧、CPU 提交或编译瓶颈。结构设计将使后续能针对真实因果测量，而不是再次大规模无方向调参。

### 2.3 核心源码地图与处置依据

以下路径除另注均相对 `engine/src/`。标注的保留、合并或退役均是**职责裁决**，不是要求按名字删除文件。具体源码定位可在上述固定 commit 的 GitHub tree 浏览。跳转点是行号快照，后续重构无需保留行号。

| 域 | 当前生产源码/可核事实 | 设计裁决 |
|---|---|---|
| 公共 API、场景 | `index.ts` 394 行；`scene/Scene.ts`；`SceneChangeSet.ts:4-28` 明确多消费者独立 revision cursor | 保留外部语义与合理变更日志；合并帧内重复事件解释与无效广播，CPU Scene 和 GPU 发布职责分离 |
| 资产 cook | `assets/AssetRelease.ts`、`OegPackV7.ts`、`loaders/loadAssetRelease.ts`、`load_gltf.ts`、`assets/web-cook/WebCookCoordinator.ts`、`gltf/GlbPrimitiveCanonicalizer.ts:43+` | 保留稳定包格式与 worker/offline cook，统一 canonical 产品与资产身份，不为各渲染效应重复解析纹理/几何 |
| GPU 场景 | `gpu/GpuRenderWorld.ts`（1862 行）、`GpuScene.ts`（3830）、`ScenePublication.ts`（2188）、`GpuAssetStore.ts`、`GpuModelResidency.ts` | 识别并收敛业务协调/实例列/资产驻留/发布的真实职责；禁止两个 owner 管同一物理表或 generation |
| VG/IO | `gpu/VirtualGeometryResidency.ts`、`GeometryPageScheduler.ts`、`GeometryPageStreamingRuntime.ts`、`GeometryQueryDirectory.ts`、`GeometryQueryWorkingSet.ts`、`GeometryProductMultiRuntime.ts` | 保留高密分块/有界流送与 query pages；按共同源事实、同页共享、真实需求协调增长，淘汰各自的伪一致副本 |
| 可见性 | `gpu/ResidentClusterAbi.ts:16-33`：32+32+16B 描述符、SW 阈值 16px；`render/ViewGeometryExecution.ts`、`shaders/view_geometry_route.ts:139-147` 排除 MASK/hashed 等复杂路径；HZB/精确 winner | 保留 GPU-driven、冷热、HW/SW、保守剔除设计；统一几何身份、动静变形、实际 cut 与 Alpha，GPU 适应性路由需证实净收益 |
| 世界查询 | `render/WorldSceneQuery.ts`；`render/gi/GiSceneQuery.ts:761,1939,2708,2790`；`GiSceneMaterials.ts`、`GiCore8AlphaTrace.ts` | 提升为全局空间查询基础，而非 GI 私有；复用 CWBVH8/Core8 等真实加速实现；减少重复场景、遍历、解码和候选产品 |
| 材质编译 | `material/AppearanceGraphCompiler.ts`、`CanonicalMaterial.ts`；`gpu/GpuNativeMaterialScene.ts`（3734 行；:722+ 内容身份）、`GpuNativeMaterialPublication.ts`、`NativeMaterialBindings.ts`、`NativeMaterialProducts.ts` | 保留 canonical 与编译机制；一次发布、按需闭包；核对并合并重复程序、绑定、coverage、二次命中和资源就绪状态 |
| 旧材质边界 | `gpu/GpuMaterialStore.ts:116+` 仍存在 buffer、slot、publication 实现；`GpuRenderWorld.ts` 仍 type import 其 association/stage；域文档却称已移除 | 不据文档宣称生产链已清理，不据文件存在断言每帧执行。以 `rg` 追实际 construct/import/call；若实现无活消费者，退役类及残余类型；若仍需，迁移责任后删除重复 owner |
| 纹理/材质页 | `gpu/TextureResidency.ts`、`VirtualTextureResidency.ts`、`VirtualTextureFeedback.ts`、`ImageTextureTranscoder.ts`、`TextureBindingSetPolicy.ts` | 保留明确资源产物，统一内部引用、sampler、mip 语义和预算；避免热路径为不存在的纹理/材质编译或采样 |
| 表面执行 | `render/surface/NativeSurface.ts`、`NativeExecutionBins.ts`、`gpu/SparseTileClosurePoolAbi.ts`、`FinalPixelAbi.ts`、`shaders/native/native_material.ts` | 保留 winner 直接求值及稀疏复杂闭包；量化 GBuffer/闭包/目录/重放成本，取消没有真实消费或重复恢复的产品 |
| 灯光、阴影 | `gpu/LightDatabase.ts`、`render/lighting/LocalLightWorkGenerator.ts`、`SunShadowPass.ts`、`render/shadows/UnifiedShadowSystem.ts`、`render/vsm/LocalVsmDirector.ts` | 保留实际有价值 CSM/local VSM、光源分配；统一几何覆盖/灯身份/可见性语义，不把光栅阴影误作任意二次连接 |
| 光传输 | `render/gi/GiRenderer.ts`、`WorldRadianceField.ts:148,228-252+`、`shaders/gi/world_radiance_field.ts:61-70`、`ScreenProbeGi.ts`、`primary_surface_incident.ts` | 重新设计普通光传输求解；消除强制体素、源高水位、固定连接与固定接收器造成的全域工作，不能把最新实验简单当完成 |
| 反射/玻璃 | `render/reflections/HybridReflectionsRuntime.ts`、`shaders/reflections/refl_intersect.ts`、`render/lighting/SolidGlassRefractionPass.ts`、`render/surface/NativeTransparency.ts` | 合并入共同传输/查询语义；必要高频和界面求解保留特化，不保留读取旧 WRF 的尾段或假玻璃物理 |
| 环境/介质 | `render/environment/PhysicalEnvironmentRuntime.ts`、`PhysicalSkyIblResources.ts`、`FogView.ts:1278,1297,1471-1478` 仍有 GI 旧耦合接口 | 保留物理天空、云、介质、天气能力；共享真实入射源；移除 retired coupling，禁止光学重复和焦散空实现 |
| 组合/调度 | `render/pipeline/RendererCore.ts:4083,5120,6039,6081,7562`；`FrameProgram.ts`、`FrameProgramBindings.ts`、`FrameProgramLowering.ts` | 重构重点；缩小 composition root、消除无独立价值的声明/降低层及重复 feature state，不保留旧调度的桥 |
| 物理执行与寿命 | `framegraph/FrameGraph.ts`、`GPUCommandContext.ts:620,697`、`render/FrameCoordinator.ts`，已有事务、提交、回滚、fence | 保留真正需要的依赖编排与 GPU lifetime，取消功能私有提交；同帧无 round trip；不建立另一个调度引擎 |
| 时域 | `render/TemporalFabric.ts:18-62`、`TemporalHistoryRegistry.ts:29-47,143-174`、`temporal/NativeTaaRuntime.ts`（6397 行）、`NativeTemporalSeed.ts` | 保留可重用重投影/重建数学；统一帧事实与历史有效信息，不统造所有 history 的大纹理缓存；消除重复、错误失效和过期掩盖 |
| 启动、资源 | `gpu/PipelineCompilationQueue.ts`、`GpuVramGovernor.ts`、`ResourceAccounting.ts`、`GPUTextureAllocator.ts`、`GPUBufferAllocator.ts`、`GraphicsContext.ts` | 保留 GPU allocator、PSO cache、记账和准入，按真实需求与峰值统筹，不重复维护预算/ready/retirement |
| 平台 | `gpu/WebGpuDevicePlan.ts:4-5,22-23,34-51` 当前需 core、tier1、WGSL unrestricted_pointer_parameters；按可用能力声明 BC/subgroups 等 | 审视强能力是否真正必要；库有多个能力分支不等于同语义全兼容；设备计划只在一个边界选择 |
| 诊断/治理 | `devtools/GpuTimingRuntime.ts`、`RendererInstrumentation.ts`、`EcpAuditReadback.ts`、`WorkFacts.ts`；根 AGENTS、`tools/check-docs.mjs:158-161` 调 core-reset gate | 可选观测与生产解耦；保留真正诊断、独立参考、GPU 互斥和历史原件，删无用途的状态/任务治理、重复入口与生产记账热污染 |

实际 `FrameProgramLowering.ts:1645` 有单独的主表面入射积分，:1831 的 fog GI coupling 为 undefined，:2186 与 :3224 的反射/玻璃绑定 WRF read resources，:3156 玻璃节点，:3397 TAA，:3473/:3595 独立透明与合成。这些是当前必须一起改接的真实消费面，不可实现新 GI 后继续悄悄读取旧 WRF。透明在时域后的合成不天然错误，但必须以真实层/速度/透射、重建语义证明。

`WorldRadianceField` 最新并非简单三层体素：又引入 source arena、source event、Native Birth、持久连接；shader 声明 131072 source 容量、72 words/source，纯 record 容量 36 MiB（不含 hash、free list、occupancy、临时缓冲）；source highwater 参与 dispatch。这是确定的数据容量，不是实际占用、每帧字节流量或耗时。固定 probe 16×16 网格及其方向历史也需要按真实消费反思。历史失败的全局继续路径压紧和接收端精确 spill 提示：不能用新名字继续构造更贵的全域缓存或让普通工作进入精确重核。详细旧失败以 ARCHITECTURE/阶段证据为准。

## 3. 目标架构：一条生产链、唯一事实、不同算法

### 3.1 总体结构

```mermaid
flowchart TD
    API[Public Scene / Renderer / Camera] --> W[Render World: facts and publication]
    A[Load / Cook / immutable Assets] --> R[Residency: resource pages and leases]
    A --> W
    R --> W
    W --> Q[Geometry and Surface Queries]
    W --> V[View visibility & visible surfaces]
    Q --> V
    W --> T[Light Transport]
    Q --> T
    V --> T
    T --> I[Reconstruction and Imaging]
    V --> I
    I --> O[Present / Output]
    D[Device / FrameGraph / Command lifetime] -. execution resources .-> Q
    D -. execution resources .-> V
    D -. execution resources .-> T
    D -. execution resources .-> I
    R -. actual resources .-> Q
    R -. actual resources .-> T
    O -. asynchronous observation .-> P[Devtools / Reference outside production]
```

这里的盒子是**逻辑职责**而非必须新建的 package、类、接口或目录。可复用现有合适 owner。禁止把图变成八个空 façade，再将原来全部代码原封不动包进去。

关键改变：
1. 原始资产仅 cook 一次形成稳定事实。场景发布对应用→GPU 的真实变更负责；不同表示可共享源事实而不用共享所有字节。
2. 世界查询从 GI 内部抽离，成为可被任何物理消费者使用的真实空间/材质语义；可专门硬件光栅、软件 BVH、影图、屏幕等实现，不能出现多个权威世界。
3. 主可见性生产真实受光表面，不为每像素物化所有闭包和中间结果。光照从接收端真实需求出发，同时源侧使用稀疏可复用信息。
4. 直接、间接、镜面、折射、透明、介质只共享可复用信息和同一物理方程，不再按照旧模块各自组合、重复照亮、各自猜测。
5. FrameGraph 管宏依赖和寿命，GPU 决定复杂场景的细粒度工作；不用一个通用 scheduler 管全部算法。
6. 时域重建和最终成像消费明确的当帧信号和有效历史。它不能弥补一开始就不存在的光学贡献。
7. 资源、能力、诊断在基础设施边界保持单一语义；渲染没有资格状态机，更不依赖文档状态进行执行。

### 3.2 最小所有权矩阵

| 逻辑责任 | 权威拥有 | 直接持有/借用 | 绝不承担 |
|---|---|---|---|
| CPU Scene | 实例、变换、材质/光源引用、相机/动态源、真实修改 | 应用可持对象，发布读取变更 | GPU buffer、各效应运行态、PSO |
| Assets / Cook | 不可变模型/几何/材质/纹理产品，源语义与稳定 ID | Loader、worker 只交付产品 | 长期 GPU owner、渲染帧准备 |
| Residency / Device storage | 每一物理 buffer/texture/page 的唯一拥有者或明确所属池、预算与 retire | 以 page/handle 借用；独立按几何/纹理优化 | 场景业务事实、光学选择 |
| RenderWorld | 发布后的实例/灯/材质引用、可消费 scene snapshot、真实增量 | 借用驻留/材质 GPU 产物；持世界级查询和共享运输状态的生命周期（分 owner） | 每视图历史与输出、私有 GPU submit |
| Geometry / Material query | 查询支持、加速数据及求值的语义 | 借世界事实和源数据，拥有必要局部派生结构 | GI 特定缓存、独立源资产转换 |
| View | 相机、主可见性/深度、motion、当前帧表面与该视图 history 的生命周期 | 借 RenderWorld；不同视图共享真实世界产物 | 重建新的世界/材质驻留、私有资源全局预算 |
| Light transport | 必要的光学派生数据、采样与估计、光学消费者相关 cache/history | 借场景/查询/表面/环境产品 | 独占另一个几何世界、替代 Scene 发布 |
| Reconstruction / Imaging | 每种实际需要的信号历史与最终线性/显示合成 | 借 view/transport 信号与曝光事实 | 更改光学方程、伪造缺失结果 |
| FrameGraph / Coordinator / Device | 执行图、瞬态 alias、command/queue 提交、fence、abort 和能力 | 所有 GPU 参与者遵守 | 业务层重复判定物理支持、治理门禁 |
| Observation | 用户请求的捕获与异步诊断数据 | 只读图/工作/资源结果 | 控制正常同帧任务、自动签发产品资格 |

RenderWorld、View 和 Device 是三类天然不同的寿命，而不是三个万能 manager。世界产生的数据只要可共享则由世界级 owner 管理；视图相关入射和历史归视图；GPU pool 的物理寿命归设备。所有权和资源的权限不混：同一个 buffer 可以多个消费者持借用 handle，但只能有一个创建/更新/退休的责任主体。

### 3.3 数据、时间与物理语义契约（最少必要，不规定新的固定 ABI）

设计时优先复用现有紧凑 ABI；只有消费者需要时才增加字段。以下是概念契约，**不要求引入同名类、全局版本链或巨型统一 Surface struct**。

- **Asset identity**：不可变 asset/product 及其源物理语义；纹理颜色空间、材质参数、单位、材质/primitive 对应关系、默认值的定义明确。
- **Scene instance identity**：稳定 instance + geometry primitive/surface reference（必要时 barycentric、side、lod/cut、source generation）。不要把 GPU slot 当永久身份；迁移/复用 slot 不得让旧历史误命中。真实 geometry 版本与 residency 版本不是同义。
- **Scene publication**：一帧借用逻辑一致的已发布事实与资源集合；更新只替换变动对象或必要派生区。不同子域允许不同物理近似与刷新频率，但必须明确继承的事实、失效范围和所缺支持，不能全局 revision 一变就更新所有东西。
- **Surface context**：位置、几何法线/着色法线、背正面/手性、材质引用、UV/导数或有理由的 ray footprint、必要 motion 与 closure；仅存共享且成本有利的字段，其余现场恢复。主像素、阴影覆盖、二次 hit 对同一物理点遵守共同定义。
- **Query result**：至少区分确定命中、确定未命中（满足请求的距离区间和几何支持，只有真正逃逸才可查询环境）、近似且有支持域的结果、未知/未驻留/溢出/超预算。遮挡结果应是可定义的区间可见性或透射，不是粗占用 false 就天空。状态使用尽量紧凑局部表示，禁止为它建通用证书平台。
- **Lighting/transport signal**：定义是否为 incident/outgoing radiance、irradiance、积分后的 lobe contribution、单位、方向域、包含的反弹/光源/可见性、pre-exposure、支持域。共享缓存前必须知道对某个消费者能否真正回答问题。
- **History**：真实 source identity/位置/方向/材质/几何/光照有效性、置信信息与实际时间龄；只维护用来重投影、统计或避免无效复用的最少状态。曝光变化定义统一线性或预曝光的转换。
- **Capability**：每个必要特性实际 WebGPU 支持与资源限制；可用实现由 device plan 决定。未支持明确返回，不能伪造 feature true。

几何查询需要的表示与 raster LOD 可以不同；OMM、BVH、屏幕、阴影都只是派生消费者。廉价近似不是权威数据，查询准备完成或 lease valid 也不等于请求真实物理覆盖完成。

### 3.4 一个逻辑帧的依赖和执行

```text
1. CPU 接收真实变化/视图意图，引用已准备的不可变素材
2. 预算准入、消费异步流送/编译已完成产物；原子发布可用场景事实
3. GPU 按实际增量更新共同几何/灯光/必要加速数据
4. 可见性、HZB、主表面（必要 motion/材质），为可消费 demand 建最少工作
5. 需要的可见性、光源采样及辐射求解；必要精确查询/复杂界面特化
6. 物理贡献合成、信号时空复用；透明/介质等按正确路径归属合成
7. 曝光/摄影/输出；提交完成后推进 history、发布与 fence 退休
8. 可选异步 readback/诊断、下一帧流送，不回读控制本帧
```

这不是写死 8 个 pass。3 和 4、阴影与 light sampling、世界准备或多视图更新等可按实际依赖重叠；有些工作只在变化时、只消费时或 only indirect 非零时执行。FrameGraph 表达必要的宏依赖和资源寿命，GPU 通过稀疏 tile、dispatch/draw indirect、局部压紧等处理已知需求。若一个算法核融合更快可融合，若分核显著降低分歧和 register pressure 可拆，禁止规定“越少 pass 越好”或“所有路径都 wavefront”。不存在特性时从图去掉需求；GPU 才能知道的空需求用最低开销有界间接域，测固定管理成本。

### 3.5 组织设计（概念映射，不强迫机械迁移目录）

现有目录都可以继续存在，但依赖应收敛成以下方向：

```text
public / scene / asset API     -> scene and immutable asset products
assets / loaders / cook        -> asset representation, no long-term GPU
gpu / resources                -> device/storage/upload/physical lifetime
world / scene publication     -> assets + GPU facts + scoped derived ownership
geometry / visibility / query -> world facts, GPU execution; not GI
materials / surface            -> material facts, texture products, queries
lighting / transport           -> geometry+material queries, lights, surfaces
temporal / imaging             -> light signals, motion, view history
renderer / framegraph          -> composition and actual dependency execution
devtools / tests               -> consume observation, never core dependency
```

如使用现有 `gpu/`、`render/`、`assets/` 实现同样职责，就无需新顶层目录。核心依赖不得形成环；不能把大文件切成大量无独立价值的小 wrapper，也不能通过抽象基类、泛型 service locator、依赖注入容器掩盖实际调用关系。必要 compiled kernels 可高度特化；模块边界不妨碍 GPU 融合。

---

## 4. 真实资产、统一世界与空间查询设计

### 4.1 Asset / Cook：做一次有真实意义的工作

**目标：** 资产来源不同，但物理产物相同；不是每种光学效果一个资产流水线。

应保留 `AssetRelease.ts`、`OegPackV7.ts`、几何产品、range IO、`WebCookCoordinator` 与 offline cook 等成熟工作。让 GLB/glTF、预发布资产、程序化几何以及 OPRC 等合法输入经过同一语义的 canonical 产品进入 RenderWorld。共享真正同源的 geometry/material/texture product，资源身份独立于当前视图和 GPU slot。若有兼容旧 OegPack 版本的对外读取合同，保留真实解码，不把旧运行时永远接回生产。

- 几何：明确单位、手性、变换、法线/tangent、UV、primitive 与材质槽映射、双面、形变、透明/覆盖语义；离线量化/cluster/LOD 的误差与原始含义可解释。禁止从单个视图可见信息回填唯一世界几何。
- 材质：规范化真实 channel routing、色彩空间（颜色、标量、法线按实际语义）、alpha cutoff、roughness/metallic、IOR/transmission、材质扩展、纹理变换、环境与发光。不要用 asset format 的临时限制替代物理参数。必要作者扩展不支持应清楚说明。
- IO/编译：按需 page/chunk、合并 Range request、限制在途/内存队列、worker/WASM 减少主线程成本；真实受消费的 decode/transcode/mip 在适当阶段复用，不为已退役消费者生成 OMM/SDF/其他产品。如果几何查询确实需要独立布局，可以派生索引或压缩结构，不复制源事实。
- 源→canonical→GPU：保持可关联身份，方便独立 A/B/C 比对；不要把参考渲染器参数差异误作资产错误，要用固定场景和分项定位。不引入新专用场景清单作为生产逻辑。

**后续算法重点：** 从 A→B 的可重现重大差异入手，一次解决实际转换责任，优先物理意义明确的精度与格式问题。研究几何/纹理资产预处理共同优化、低频常量与压缩，不引入另一个材质压缩科研项目替代渲染目标。OegPackV7 需要确实改格式时另给迁移依据；不能在结构施工把所有场景重新 cook 当必要验收。

### 4.2 RenderWorld：一个世界事实发布，不是一个大对象

当前 `ScenePublication` 已有真实变更与发布/回滚语义，`GpuRenderWorld`、`GpuScene`、`GpuAssetStore`、`GpuModelResidency` 有各自职责。先画出**实际资源所有权**再修改：
- SceneChangeSet 保留能支持增量的真实信息，旧/新 AABB、instance/material/light 变化、geometry deformation、需要的 material coverage 变化；不要单纯用 global dirty 开关。消费者要在独立变更时得到正确更新，不用每个模块创建一套 Scene 镜像。
- GPU world 维持紧凑稳定 instance/asset/material/light 索引，发布只更新受影响的列和必要派生结构。实例拓扑变化、变换、材质结构变化、纹理驻留、光源变更对不同产品影响不同。
- 事务统一 commit/abort 与 fence：未提交 candidate 不能污染已发布状态；当前帧借用 snapshot，GPU 在途旧资源按 fence 退休；发生超预算或编译失败，要保留明确未就绪的事实，不把旧快照冒充当前完整世界。
- 共享源的几何、材质、灯表与大部分世界加速数据只建一次。多视图可有合理不同 cut、视角/分辨率和历史，不复制世界级驻留或无视点的光学产品。
- 减少图层：如果 `GpuRenderWorld` 和 `ScenePublication` 都协调同一发布、ready/lease、退休等流程，合并真正重复的职责；如果一个是场景翻译另一个是并发 GPU 发布，保留有意义的分离。不要重命名 3 个 owner 到 6 个 owner。

**推荐更新形态：** 用现有变更列、局部影响范围和 GPU work list。运动物体保守地使用 swept area 和真实旧/新几何，跨空间/影页/历史复用按真实依赖处理。发生删除、变形、透明变化时也必须正确，让动态成本随真实变化而增长。对完全静止、未引用的场景不产生重型无条件更新。对更新不可完整的近似域标明影响，不能伪造旧历史仍是当前事实。

### 4.3 Virtual Geometry / View：沿用先进骨架，重审全局工作

保留 GPU-driven 实例/cluster 选择、层次裁剪、HZB recheck、冷热数据、量化位置、支持实际 VG 页、自动硬软光栅分流。优化方向：
1. 选择与遮挡只生产真实候选。两阶段 HZB 必须对 dynamic objects、camera change、新显露、WPO、Alpha 保守，不可为降低 work list 静默丢面。保留必要 late recovery，核对更新 HZB 的实际需求。
2. 屏幕几何 cut 不是整个世界唯一物理几何；共享 canonical ID、bounds、页、实例变换与变形。主视图、阴影、二次查询允许不同合理 LOD 支持。各 cut 差异需有误差定义，不对缺页把未查到说成确定 miss。
3. SW/HW 的选择根据真实 projected work、覆盖、复杂材质与设备特征，16px 阈值仅当前参数不是产品原则。不一定要将所有 MASK、hashed、WPO 强制 SW；已存在的 HW 路径应继续真实工作。软件光栅应有证明的净成本降低，若 HW 更快不强制 SW。
4. Winner key / barycentric / attributes：优先由最终胜者恢复少量真实属性，避免先对全部可见三角形展开大量 intermediate。使用 geometry/material identity 对齐 shading、motion、coverage 和可追踪命中。
5. VG page demand：主视角、shadow、secondary ray 对同一源页的有效请求尽可能共享 locality 与请求去重；优先满足真实需求，跨视图和光学 domain 公平；异步回读可以消费下一帧请求，禁止同帧 CPU blocking。严重缺页不能谎称已拥有完整物理数据。
6. 大网格、薄面、植被、WPO、非均匀 transform、双面及 alpha 边缘对实际帧的几何贡献不丢失；共享 WPO 求值逻辑，必要上下文中特化，不把旧粗世界当事实。

结构阶段只建立共同世界发布、几何事实和 query/visibility 的归属，复用既有正常几何实现；具体 threshold、tile 策略、page prefetch/compression 等在后续几何攻坚中根据实际工作量选择。不再由历史“GEOMETRY_VISIBILITY COMPLETE”锁定内部设计。

### 4.4 World Query：把有价值软件查询提升为公共基础能力

现有 `WorldSceneQuery`、`GiSceneQuery`、Core8 与 exact Alpha 并非无价值，应当拆掉 GI 私有语义，把真实世界查询变成共享能力。不必凭空重写 CWBVH8、压缩 micro-leaf、实例层次和命中解码。本地 agent 可以评估更优 data layout、build/refit、traversal、压缩形式，最终只保留实际产生净收益的实现。

**最小语义接口（概念）：**
- `traceFirst(segment, flags, scene)` — 在明确区间/支持内的首个交点；带几何/表面身份，不默认恢复完整材质。
- `traceVisibility(segment, transportContext)` — 遮挡或透射语义、必要 alpha/coverage，能在确定遮挡后早退；不能拿 any-hit 作透射。
- `evaluateSurface(hit, needs, footprint)` — 只执行消费需要的覆盖/法线/材质闭包。
- 廉价 screen/影图/粗代理可由实际需求使用并提供确定支持判断；必要精确补查由算法调用，未决定创建 global trace service、全局异步队列或宏大 query DSL。

实际实现可内联 WGSL、同一 kernel 使用 fast path，或选择按真实成本紧凑的分组/队列。没有强制所有查询调用跨 pass 的 runtime service；GPU shader 的内联与融合是允许且重要的优化。共享事实、共同参考语义、相同查询可共享结果才是重点。

**高频问题必须具备必要精确解：** Alpha/薄几何、透明透射、镜面、玻璃边界、近处遮挡，需要同真实三角形/属性吻合的信息。粗代理可做保守跳空、候选筛选或低频积分支持，但粗查失败必须返回不确定而非黑/天光。对光路需要真实表面时，查询不能把源 ID/材质和当前屏幕混用。容量溢出或未知区域保留必要补查或者明确不完整，既不能无限补所有像素，也不能靠截断伪造正确；若补查量过大，说明普通表示尚未把足够工作转为低成本路径，应改变算法而非降低标准。

**研究候选：** 现有 CWBVH、coherent packet/ray order、变更局部 refit、compressed quantized bounds 与 occupancy 加速的组合。对于屏幕不可见、镜面、玻璃等高频，适当局部重核可以是最优净成本。不要把所有普通 diffuse 路径都送到精确软件 BVH，以 92ms 候选代价证明“物理必须慢”；它仅否定该工作组织。

### 4.5 光源、阴影也属于统一事实

`LightDatabase` 应提供共同 lights/env/emission 源语义与必要空间组织。主表面灯光分配、source radiance、二次连接与介质使用同一物理灯源身份、单位、衰减与形状。不同消费者的可见性可以由 CSM、local VSM、screen、真实 segment 查询等实现，**相同光源 ID 不等于相同可见性查询**。需要相同位置、方向或积分域、时间和 Alpha/透射约定才可复用。

阴影的实质是光源可见性和滤波支持，不单独发明暗化模型。继续保留方向 CSM/local VSM 中有价值的页与失效、filter、光源投影，按真实光源、受光区、运动变化和预算请求。不要按当前文档假定已退休方向 VSM 仍存在，或为了命名统一建立另一个全局阴影缓存。高密真实区域灯应研究 hierarchy/importance/reservoir 或 tiled/clustered light lists 的实际净成本；少灯场景优先轻量直接求积。

## 5. 材质、纹理、主表面和稀疏着色

### 5.1 Canonical Material 成为公共物理求值语义

保留 AppearanceGraphCompiler 的依赖裁剪、canonical 常量、TextureSource/Product、实际闭包语义与 GPU material program 编译。重新审视 `GpuNativeMaterialScene`、publication、bindings、NativeMaterialProducts、可能残留的旧 `GpuMaterialStore`，将权威材质身份、program identity、GPU 内容和使用需求归属清晰，**一个材质事实可以有多个特化求值器，而不是多个互不相等的材质事实。**

编译输入应区分：
- 材质结构变化（改变真实 program/依赖）
- 参数/纹理内容变化（更新必要数据，不默认重编译）
- 消费需求（coverage-only、surface closure、ray hit closure 等）
- 平台特化（binding/layout、format、subgroups 等）

真实消费者控制依赖；例如 shadow/visibility 对纯 opaque 不需要 Alpha 纹理，MASK/透射则需一致覆盖。材质求值对主表面与二次命中采用同一 BRDF/BTDF 参数与纹理语义，允许不同 footprint/LOD 精度有可解释支持域。半透明需要实际 coverage/transmission；不能把 alpha-blend 语义偷换成体吸收，不能为反射重新编译一套不一致的 PBR。

材质闭包应支持已有目标域：漫反射、多类金属/介质镜瓣、合法 layered/coating/rough transmission/发光等按真实需求执行。不存在的 lobe 不执行/分配复杂闭包。主表面 ID 和必要 motion 可共享；仅对复杂闭包使用稀疏池或临时专核。避免每像素大通用 struct、每个消费者另存完整数据或无实际使用的 shader variant。

### 5.2 纹理：按源统一、按真实消费特化

保留普通 bank、VT atlas、tail pages、feedback、GPU BC 相关有效产物；各物理格式可以分 bank/atlas，不强制 bindless。统一 sampler、mip、normal filter 与色彩语义，真正同纹理数据共享；必要的不同格式/coverage 精度明确原因。软/硬件采样路径必须同语义，不因为选用低码率或缺页让材质看起来平坦、错误透光或假镜面。异步细化保留明确 pending，不将 coarse mip 的不确定高频冒充完整精度。

材质编译/图缓存只覆盖真实就绪需求与可证明的预热集合。不要为多个物理未启用消费者预备 PSO 和 binding；Pipeline 编译队列与程序缓存审查完整冷启动，不以“预编所有 variants”掩盖运行时峰值。复用 identical code/layout；避免开辟每个 scene 的无意义全套 program。

### 5.3 主表面生产与着色组织

Visibility buffer / deferred 的优势是**只对真实可见表面求值**，而不是开辟新的数据搬运洪流。
- 直接消费 winner 与紧凑表面产物，保留共享给光照/反射/时域的必要信息；短生命周期或独有信息现场重建是否更便宜，由实际消耗决定。
- 无复杂材质不生成巨大 closure queue、unused tile directory/lighting publication。复杂材质通过实际 bins/tiles，避免全屏执行最贵 shader。GPU 只根据实际 work list 调度；GPU 分箱必须计入读取、原子、scatter、间接 args 与分歧收益。
- 统一世界查询和 primary context 对真实材质语义的解释；不要因为已存在 `GiSceneMaterials` 就复制所有 native closures 到单独不完整的材料世界。
- 模型化流量：1080p 2,073,600 像素，一套 16B/px 逻辑表面 payload 已约 31.64 MiB；若整套一次写一次读，60Hz 仅理想裸 payload 流量约 3.98 GB/s，不含 depth、历史、实际格式、压缩、cache 命中和重复读写。不是硬件 PMU 结论。先减少不必要完整 surface products，再众核优化。

保留 `NativeSurface`、Native execution bins/sparse closure pool 中实际有净收益部分；把 `OpaqueDeferredLightingPass` 等本身重复的 light resolve/closure 重放并入新物理产品。不要一次实现新的 giant shader，把复杂材质全部融合进每像素普通路径；统一语义可以 **分 lobe、分需求、按实际 material complexity 特化**。

---

## 6. 核心光传输：统一语义而非统一昂贵算法

本节是全引擎中最难的算法研究，不是预先锁定的 WRF 改名计划。新结构先明确传输需求、源/接收侧、真实查询/表面、直接消费与最终合成；在此之内允许完全不同算法竞争。此前 DART 可作为候选思路，不作为类、缓存、tile、direction count 或设计门禁的必选。重点是减少真正每帧要算的独立未知量，并保持物理正确。

### 6.1 为什么必须改变普通计算尺度

目前已有 WRF 三层粗空间、source record/连接、固定 probe、独立主表面入射、reflection/Glass 绑定等。将粗世界变得越来越精细会推高内存与更新；普通接收器大量走精确补查会推高软件遍历；全局 wavefront 紧凑、全局表面缓存或全局可见性并不保证复用比例足够。把 GI 近似和镜面、玻璃强制塞进一种低频表示也会损失高频信息。

我们真正要让所有光学功能共享的是**可验证的入射辐射、真实表面/局部可见性和有效样本**，不是一个覆盖整个世界、所有方向、所有光学功能的巨大固定缓存。

普通传输的参考语义（简化表面反射形式）：

```text
L_o(x, ω_o) = L_e(x, ω_o) + ∫_Ω f_s(x, ω_i, ω_o) L_i(x, ω_i) |n·ω_i| dω_i
```

透射另按 BTDF 支持域、折射 Jacobian/介质传输约定处理；介质有 extinction/emission/in-scattering。直接、间接、发光/环境应有明确路径或项划分。如果用 NEE 与 BSDF sampling 同时命中同一光路，需概率一致的 MIS 或无重叠划分；如果共享 cache 存的是已积分照度，不能当完整方向辐射再次积分，也不能叠加已含有的直接项。离散光源、delta BSDF 等用相应测度，不与普通连续 PDF 草率混用。

### 6.2 建立最少的传输职责

**接收需求**：从实际主可见表面、必要二次接收、玻璃界面和介质样本得出真正所需：位置/支持、lobe/方向、光源域、变化程度、需要准确的高频与有效历史。以真实空间/时间/角度变化决定局部工作，普通光照尽可能 sparse/adaptive，而不是固定全屏精确 ray 或固定 16×16 探针。没有该 lobe 不产生该类型工作；不能把复杂效果按 GPU 型号偷偷禁用。

**源侧信息**：从真实光源、环境、几何命中和求值材质产生源出射信息；尽可能与源身份和变更关联。可计算少量可复用源辐射、层次积分、方向基、粗辐照度、局部可见性或样本历史。只维护现实可消费、有效支撑、净收益成立的区域；不把普通每帧接收成本转化为隐蔽的全世界更新。如果一个消费者必须查询精确向量，而源产品仅低频，不是共享命中。

**必要几何连接**：cheap qualified screen、光图、空间层次/源连接，至必要精确表面命中和 Alpha/透射；不要先按缺少信息的 coarse hit 填一个错误光照，再以 TAA 修补。低频适用可证近似；高频、拓扑突变、近距离遮挡、薄几何/玻璃边界必须能恢复。未知不是逃逸、零或 valid history。普通未决比例若过高，应替换首选表示或采样策略，不用全域第二条重核吞掉收益。

**最终估计**：按 lobe/信号用一致积分与真实权重合成，记录消费者真正所需的结果/有效信息。无效历史不得无限传播，特殊复杂路径只对真实事件产生。目标是输出线性物理 signal 给重建，不是把方向不明混合 HDR 当 radiance ground truth。

示意（不是强制全局队列或计算图）：

```text
actual receivers + light/source events
         -> choose relevant spatial/angular work
         -> candidate reusable information
            | qualified -> correct estimator/integral
            | unresolved/high frequency -> necessary query + material/BSDF
         -> combine non-overlapping physical contributions
         -> retain only useful next-frame information
         -> reconstruction
```

### 6.3 普通 GI 与宽瓣反射：主要数量级研究面

**优先探索的设计假设：** 绝大部分经有限带宽 BRDF 积分的间接光，在相邻真实表面、方向与时间局部具有可复用的低频/中频成分。高频方向、遮挡变化、间接亮事件和不同近场表面并不必然可共享。由真实需求自适应分配空间、方向和更新粒度，把计算主要用于新的信息，而不是重复求出相同积分。

候选 A：真实表面的稀疏辐射/源事件表示，消费端做按需方向积分。不是保留 WRF 大固定 record/connectivity 的承诺；要有真实源身份、实际时间更新、方向适用域、邻域遮挡判断和合理误差。研究压缩基、稀疏 surfel/cluster radiance、局部多层结构，必要近场精确余项。不可从摄像机不可见推断世界不重要。

候选 B：接收端稀疏布局、自适应 final gather，屏幕/世界合格信息配合少量真实 sample。研究利用空间/时域相似性和共享样本的收益，而非强制 probe 每 tile/每帧固定数量。对材质边界、屏幕新显露、动态、法线/深度突变及宽镜瓣角频率调整工作，避免漏光和跨物体混色。

候选 C：层次化光交换或可证伪的低成本积分近似 + 残差采样。仅当便宜近似能稳定减少必要样本时采用。数学示例：若目标 I=∫f(ω)dω，G=∫g(ω)dω 已可正确获得/估计，且 p 支持真实 residual，则 G + E_p[(f-g)/p] 可表达残差估计。不能把未付价的 G 当免费、不检查 support 或把负残差截正冒充无偏。带偏算法允许明确误差与净收益，不能标签上“物理”就视为正确。

可研究少灯直接估计、ReSTIR/GRIS 类概率复用、路径/光源重要采样、层次近似、方向缓存或其他创新。不要求全部实现；以真实同质量效果与净成本竞争，胜者成为足够简单的普通路径。缓存容量、样本数与时域权重不是第一性突破，先证明表达和求解有数量级改善空间。适用条件不同的必要 specialization 可以保留，避免平行生产引擎/叠加三套 GI。

**普通广瓣与 diffuse 的复用边界：** 在局部信号可表达方向性时，可以复用 incident，而消费者各自 BRDF 积分；纯 irradiance 不能恢复镜面方向。方向基的分辨率应按 lobe/support 自适应，不为镜面把所有 diffuse 数据变成超高角分辨率。只少量真实镜面/不确定域需要精确光路时，特化才有意义；若普通域精确补查占多数，候选表达失败，应改变尺度而非调大缓存。测试和研究计入源建表、查询、插值、update、残差、历史、内存，不以 ray 数下降单独称胜。

### 6.4 Direct lighting / visibility：统一输入与贡献

直接求解按实际灯光与受光点需求组织。少灯/规则灯走廉价确定性/重要采样；复杂多灯按空间、受光影响及分布选择 tiled、clustered、hierarchy、reservoir 等。避免强制每像素全部灯，也不能固定灯数上限静默丢亮事件。重要采样需要实际 p 与权重，局部近似可评估但不当真值。

影图对符合视角/分辨率/遮挡语义的接收点有效；反射命中、介质位置或同一区域另一表面未必可复用其 visibility。共享可以包括光源层次、先验候选、同一个有效连接，或透射结果，不要为共享全场建几何连接表。接收端直接光与源出射的间接贡献不能双计。若源侧缓存需要对命中点重新做灯积分，应计价；主表面已有同身份/同条件可复用的入射信号才可注入源侧。

### 6.5 窄瓣反射、镜面、折射与透明

- **镜面/窄瓣**：高频几何和方向性需要真实可见性，先使用有支持的屏幕信息，off-screen、遮挡或未知时使用真实世界几何；镜面方向与材质是真实的。粗方向缓存只可承担适当宽瓣/远处低频，禁止用天空逃逸或近似法线掩盖缺查询。采样粗糙瓣若修改方向分布需用匹配 PDF/MIS 或明确偏差；不能直接缩小采样角而保留旧权重。
- **实体玻璃**：区分 thin-walled 与 solid dielectric，真实入界/出界、侧别、内外 IOR、法线、全反射、实际路径长度及吸收 Beer-Lambert；粗糙透射按 BTDF 处理。需要支持嵌套介质时定义最少必要边界状态，不能以任意方向混合替代界面。屏幕可见 opaque 背景只在实际出射光路匹配时复用。反射与透射能量归属正确。
- **透明**：coverage、alpha blending、物理透射、体吸收不同。OIT/层式 composite 是实际支持域内的可选实现，需要背景/层序、透明度，必要速度/历史和遮挡；不能将后处理的 blend 称为完整光传输。玻璃与透明不应维护另一套独立材质、查询和灯集合。先定义 layer/medium composition 的语义，实际选择前后时域合成或分信号重建。
- **焦散**：镜面链/折射到漫反射或介质的传输需要明确生产者；目前无完整生产证据，未支持须诚实。不能以假 caustics 参数、直接阴影修色或全画面极贵路径代替。研究源侧事件、有限真实界面/光源发射、双向采样/局部光路径、可见性复用等可行策略。高效的特殊贡献可以只在真实会聚/散射事件计算；一般复杂多次镜面链仍是独立高难问题，不保证低端软件设备任意场景实时精确。

保留现有有价值的 screen tracing math、Core8、真实 exact hit/alpha、Glass interface 数学等，仅当正确和有益；主动退役 `HybridReflections`/Glass 中和旧 WRF 绑定的低频/伪方向路径、重复 opaque resolve 与过度候选准备。必要镜面和真实玻璃求解核仍可是不同函数甚至 pass，只要来自新 geometry/material contract 并使用新 transport contribution，不成为另一个渲染器。

### 6.6 介质、大气、天空、天气与植被

保留引擎已有物理天空 LUT、云、雾、天气、风动/植被、发光环境等能力。统一光学定义：
- 天空 radiance 与太阳直接源的责任划分，不重复计太阳/IBL；环境 radiance 只有确定逃逸或相应合法近似时才消费。
- 体积段 extinction、transmittance、emission、in-scattering，按实际相机和光路积分；可复用同一真实 incident/source light、阴影或方向低频信息，但不能把表面积分后的 irradiance 生搬成各向异性体积入射。
- 介质 sampling/temporal froxel 等可按需求适应；没有介质/云/雨就不生成相应重型 work 和 history。天空/环境 light 数据确有其他消费者时保留唯一共享产物。
- WPO/植被变化须进入共同几何事实以及影响的光学/阴影更新；不能让风动叶片画面正确而二次光照静止。天气/环境更改影响真实辐射、遮挡、透射和时域有效性。

`FogView` 当前旧 coupling 输入（包括旧 coarse/SHaRC 等）与 `FrameProgramLowering:1831` undefined 不能被当作已兑现功能；切换时删除无用接口和准备/纹理/readback，后续在新 transport 下独立实现介质求解。不要为满足“统一”把整个介质体积分转换为逐像素软件 path tracing，承认不适合的复用域。

### 6.7 研究来源与证伪（非强制移植清单）

以下是此前研究中已有明确来源的方向，供本地重新核对论文/实现和许可，不是本次已完成移植或最新论文调查：
- [Epic Lumen 技术细节](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)：分离昂贵光传输表示和真实最终收集；不要整体移植 Cards/SDF，也不继承硬件/几何支持限制。
- [AMD Brixelizer GI](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)：compute-friendly 多尺度空间信息与查询选择。已有 VG/CWBVH 的 EEngine 要比证新表示是否值得再维护。
- [Frostbite surfel GI](https://www.ea.com/seed/amp/news/siggraph21-global-illumination-surfels)、[DDGI](https://research.nvidia.com/publication/2019-05_dynamic-diffuse-global-illumination-ray-traced-irradiance-fields)、[SHaRC](https://github.com/NVIDIA-RTX/SHARC)：适应真实表面/空间的辐射复用、可见性和终止；不假设低频 cache 可完整表达高频或硬件数据。
- [ReSTIR DI](https://research.nvidia.com/publication/2020-07_spatiotemporal-reservoir-resampling-real-time-ray-tracing-dynamic-direct)、[ReSTIR GI](https://research.nvidia.com/publication/2021-06_restir-gi-path-resampling-real-time-path-tracing)、[GRIS](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/index.html)：概率复用和积分，必须检查真实支持与资源净成本。
- [Compressed Wide BVH](https://research.nvidia.com/publication/2017-07_efficient-incoherent-ray-traversal-gpus-through-compressed-wide-bvhs)：软件遍历价值，重点评估已有引擎实现而非重复造轮子。
- [Hierarchical Radiosity](https://www.graphics.stanford.edu/papers/rad/)、[Lightcuts](https://doi.org/10.1145/1186822.1073318)：层次化近似、误差驱动的光交换与光源分组。

算法可大胆原创、组合思想或移植许可允许的成熟部件，固定来源/revision，保留许可证。不复制闭源实现，不搬来重复 GPU/World/Renderer 框架。最有价值的问题是“哪一部分信息只需算一次、能被哪些真实消费者使用、动态时哪一部分失效”和“普通路径能否真正避免多数软件重核”。不能预设某表示一定胜，不因论文数字宣称 GTX 1650 Ti 等效成绩。

---

## 7. 全局 GPU 执行、资源与平台设计

### 7.1 Renderer / FrameGraph 大幅减法

现有 `RendererCore.ts` 8292 行、`FrameProgram.ts` 1460、`FrameProgramLowering.ts` 4253、`FrameGraph.ts` 2071。行数不是 GPU 成本的证据；但是 renderer 里出现 device plan、场景准入、世界/视图状态、特性选择、各模块 prepare、pipeline 编译就绪、VRAM、graph 降低等广泛职责，跨多个模块重复状态值得结构性清理。

**目标 Renderer**：只组合 device/platform、world/view、资产和对外 API，进行一帧事务，向真实业务 owner 请求发布/节点/资源依赖并提交。不负责 GI 遍历、材质编译具体机制、阴影 page policy、各效果内部参数状态机。尽可能消除持有所有模块细节的 central owners bundle。

```text
Renderer.render(scene, view):
    acquire common published world / frame context
    encode actual world changes once
    construct or bind graph from real view/feature demand
    execute graph with single logical frame transaction
    publish completion and retire on correct fence
```

这段是依赖边界示意，不要求新增虚假 render wrapper 或统一异步 Promise 层。

先审查 FrameProgram 逻辑产品表达、Lowering 的大量 graph 节点、FrameGraph 拓扑缓存/late bind 的各自真实价值：如果产品层仅重复所有 owner 的状态和图节点、还需 Lowering 二次翻译，就直接用精简 graph builder / declarative dependencies 替换；若独立拓扑编译对成本或跨 view 缓存有证据保留则收敛为少量必要产品描述，禁止为历史 enum/节点名称维护兼容。统一 feature demand 来源（世界内容、应用意图、支持与实际消费者），一次选择，不能在 renderer/program/lowering/pass 反复判定。我不指定必须删除整个 FrameProgram 类，而要求没有独立实质价值的两级转换消失。

**FrameGraph** 保留宏依赖、transient lifetime/alias、真实资源 hazard、拓扑缓存、GPU command 形成；不能兼任物理正确性验收、全局枚举所有算法任务、内核细粒度 ray scheduler、旧 receipt 恢复。图 key 与真实 topology/layout 变化绑定，不能所有 scene revision 都强制 graph/PSO rebuild；同 topology 仅 late-bind 实际资源/尺寸。关闭态真正没有 pass 和独占 history；world work 多视图只编码一次。必要拓扑变化简洁可解释。

**执行事务** 保留 `FrameCoordinator` 与 `GPUCommandContext` 有价值的 abort/commit/fence；GPU frame 正常一条 command 提交组织（独立必要上传/异步资源准备如果存在也必须有清楚依赖和计价，不强制物理上所有 WebGPU 操作只有一次 submit）。功能独立私有 submit、等待 `onSubmittedWorkDone` 控制本帧、同帧 readback→CPU→GPU 治理必须移除。保留异步反馈和设备丢失正确恢复，避免无限防御分支。

### 7.2 GPU 工作设计：根据实际需求选择组织

目标不是 GPU 占用率数字最高，而是真实图像/物理工作最低时间。基本判断：

```text
NetGPU = useful shading & traversal + update/prepare + queue/bin/scan
       + cache lookup/fill + memory transfers + sync/idle + reconstruction
```

这不是可严格相加的硬件时间模型（可能重叠），是成本归因的范围。每次比较都要计入整个受影响生产链、常驻/瞬态/长尾与品质，不能只让一个 pass 变快而把成本搬到另一个。

- 按真实消费者产生 tile、instance/cut、light、surface/closure 与 query 需求。CPU 只看必要逻辑特性和实际输入变化；GPU 细粒度工作量由真实候选/间接 args 决定。
- 保留能在单 kernel 局部复用寄存器/shared memory、coherent transform、ray/texture访问的策略；有大量不同复杂度时用实际 sparse bins/queues。每个 compaction 要计入 scan、scatter、barrier、cache miss、间接参数与容量。无工作就不 dispatch 重核，不为了“统一”对所有像素写公共队列。
- 将普通 diffuse/宽瓣路径、必要复杂精确余项做合适分工；普通材质/少灯/无复杂光学不承担复杂路径 scratch/prepare。
- 对多模块同一物理事实只搬运必要数据；优先减少 full-screen 中间 HDR/GBuf/closure 历史的无意义往返。不同消费若需要异质布局，保留合理数据局部性，禁止一张超大“统一表”强迫所有线程跨宽度读取。
- 不按 GPU 型号选择物理删减，按测得的 lane/coherence/寄存器/支持能力做 equivalent kernel specialization。可用 subgroup/f16 未必更快；精度/算法支持须真实一致。GPU 未满要追命令间隙、短 dispatch、CPU 提交、等待、着色分歧/occupancy/带宽，不能用人为多算来填满设备。

**例：** 结构先行时取消旧主表面 incident/refl/WRF 并行绑定，定义哪些真实 direct/source signals 可复用。算法时若验证 reuse 净节省，再加入最小产品；若缓存写入和读取超过重算，直接局部求值。这比先规定必须所有 direct 与 reflection 用一个全局 shadow/result table 更符合目标。

### 7.3 设备资源与 residency：一套真实预算，不是一套新的资源平台

保留 `GraphicsContext`、allocator、queue/fence、`ResourceAccounting`、`GpuVramGovernor` 的有效实现。审视 governor tick 与 growth 的先后（RendererCore:5120 等）、VT/VG/ordinary textures/geometry query/history/shadows/transport 的争用。估算/准入发生在分配峰值之前，包含：
- 世界级及 device 级常驻资源。
- 每 view 独占历史/output。
- transient graph 的实际最大重叠，而非 sum of all declared resources。
- 在途 upload、替换 old/new 同时存活、fence 退休前的重叠。
- 资源容量、实际有效范围、真实流送与涨落。GPU allocation API 记账不是物理驻留测量或显存总线字节数。

预算不足时优先释放无消费者资产、可重建的过期历史、投机 prefetch/unused PSO 等真正非必要工作。必要精度/工作缺口需显式支持状态、正确补查或可恢复资源调度；不能静默改变物理质量。资源治理不能让每个 effect 同时维护多个预算、lease receipt、ready/not-ready 主观状态。一个 buffer/texture 一个 owner+generation+fence，保留必要 allocator/handle，不重复在多个类层记录同义字节。按真实 demand 优先级分配，不为光传输开辟固定容量巨大 arena（除非证明确有必要和适应性优势）。

**关闭态与共享态**：单 effect 关闭后独占 work/history/storage 为零增量；其他 effect 仍用的共享世界/光源/geometry data 不能误销毁，也不能因“可能将来有人要用”保持大片空 cache。资源记账和捕获默认轻量，对每帧 PMU/readback 只在明示研究运行打开。

### 7.4 冷启动、PSO、流送是实际产品能力

重新审查 `PipelineCompilationQueue.ts`、`RendererCore.canPreparePipelines`、material variants、各 owner prepare、asset streaming：
- 编译只针对实际内容和 capability 的可消费 kernel，以及合理、有明确收益的预热核心。材质结构相同复用 PSO，参数变动不应重复编译；过多兼容变体删减。
- 可安全并行 CPU/worker 和 WebGPU async pipeline creation；对冷 F0/首完整材质帧/首完整光学帧分开测量。绘出 sky 或已就绪部分画面并非完整产品；若受流送暂不能完整，明示 requested/available，不用“计帧增加”冒充完整。
- 流送、上传、编译与正常帧 GPU compute/render 竞争的成本要计入长尾。限额策略跟实际处理与硬件能力适配，不无限扩队列、保持巨大生存期或让 GPU 饥饿。
- 设备丢失重建有真实 scene/assets 可重播源，过期 GPU handle 无效，回收按必要 fence；不要在每个模块重复实现 device recovery manager。

### 7.5 WebGPU 能力计划

`WebGpuDevicePlan.ts` 的实际 requirements（core-features-and-limits、texture-formats-tier1、WGSL unrestricted_pointer_parameters 等）与用户“通用 WebGPU”的边界要重新审视：先以真实 native surface/geometry/material/transport 需求推导最小硬约束，必要项准确声明，非必要项不要硬依赖；仅基于标准且实际暴露能力，optional features/limits 按 device plan 统一选择。

未支持某格式、binding、WGSL 或能力时：有等价证明的特化则使用，否则诚实报告无法满足当前产品路径；不动态删镜面、玻璃、高密几何或时域贡献以“能跑”。BC/f16/subgroups/primitive-index/时间戳等可能带价值，但应依真实支持和成本验证；不得为了兼容构造第二套 Renderer。初期只用用户 1650 Ti 进行核心验证，后续用实际独显/集显/统一内存且满足 contract 的设备补齐，无设备实测不宣称已覆盖。

---

## 8. 时域、最终成像和观测

### 8.1 时域不是物理错误修复器

当帧 signal 的真实语义、历史有效性、当前 motion 一致是重建前置。不能把慢更新/粗代理漏光当成纯出噪，不能通过增加 history weight 把动态错误涂抹。

`TemporalFabric`+`TemporalHistoryRegistry` 已有 revision、曝光与 feature/resolution 等语义，`NativeTaaRuntime` 已有深度、reactive、reprojection、upscale 等逻辑；先梳理真实消费者：
- 全局统一相机矩阵、jitter、motion/geometry identity、pre-exposure 与提交帧事实；每种信号只持其必须历史，而不是再创建每模块重复 registry/revision manager。
- 反射估计、GI 辐射、光源 reservoir、shadow 过滤、透明层、体积等不都适合同一种历史。应共享有效上下文和算法中实际可复用信息，避免级联多次累积导致延迟/能量偏差。
- 源/材质/几何/光源真实变化、显露、光照突变、容量缺失、view cut、device change 精确传播必要失效；能局部处理就不全局清空，必须失效不能继续重用。屏幕相邻不等于表面相同。对高频镜面、玻璃前后层要以真实对应运动/位置/方向判断，不能依赖 opaque motion 单独证明正确。
- 正确 physical history 不等于固定帧数。历史可用于减少真实采样方差/复用有效样本；失效策略要有真实新鲜样本更新通道，突变时不能等待很多帧才修复。
- native 1080p 与可选 upscale 分开；允许明确用户选择的渲染意图/分辨率，禁止用低内部分辨率的性能宣称原生目标完成。
- 由真实生产 signal 决定采用 per-lobe 或合成后重建。若实际数据与有效性足以在一次重建获得相同品质，删除重复 filter；若高频/体积需要不同支持域，保留有价值的专用 filter，不建立所有信号统一的多层时域框架。

### 8.2 最终成像和线性物理真值

主光照/透明/体积必须按物理 contribution 与层语义合成后，再执行必要曝光、tonemap、显示、bloom、色彩管理等。真实独立参考比较固定摄影和线性 signal；自然摄影仅是展示域，不用修改 exposure/white balance 伪造物理能量正确。环境光/灯、材质、后处理之间不重复计光/随意暗化补偿。

保证已有必须的透明/玻璃/介质光学贡献参与合成或作明确不完整状态，不能为了简化 renderer 把这些能力退化为不真实后处理。

### 8.3 Devtools：可选真实观测，不是产品运行的控制平面

保留 `GpuTimingRuntime` 真实 timestamp 流、`ResourceAccounting`、`RendererInstrumentation`、必要的 capture/linear terms/scene identity 和现有 NVIDIA/浏览器诊断入口；统一普通 vs diagnostic。默认生产不建立重读回、全时审计 buffers、GPU work receipts 或重复计数器；诊断按真实实验指定开启，观测结果不会驱动本帧渲染。缺 timestamp-query 明示 unavailable，而不是 CPU 假装 GPU duration。GPU vendor PMU 或浏览器 trace 只在实际工具可获时归因，分别保留 ordinary timed run 与插桩诊断运行。

诊断只回答决定下一步的少数问题：真正耗时在哪里？工作量何时重复/无消费？真实表面/光路误差在哪里？特定算法额外流量/更新/方差有无净收益？首次准备和长尾是否被转移？不继续建立覆盖每个内部函数的合规 instrumentation。

---

## 9. 具体源码迁移账：保留什么、合并什么、退役什么

本章用于本地施工时沿真实消费者逐项关闭旧责任；不需要长期保存机器账本。对应文件的任何暂时缺功能都只允许在结构施工中明确标注，不构造新旧双链。这里“保留”指有效实现而不是所有现有实现和内部 ABI 一字不改；“退役”指存在真实替代或已证无消费者后删除生产职责（历史版本仍可从 Git 恢复）。

| 当前代码面 | 结构阶段要实际改变的关系 | 算法阶段再做 |
|---|---|---|
| `index.ts`、`assets.ts`、`scene/*`、Renderer public/config | 保留必要外部接口，产物和场景变更的入边清晰；删除不必要内部参数暴露；公共合同变化须裁决 | 动态场景体验、额外来源兼容 |
| `assets/`、`loaders/`、`assets/web-cook/`、asset compiler | 只交付共同不可变产品；不拥有 Renderer GPU lifetime；清退退役渲染产品的生产准备，稳定格式仍能读取 | A→B 源转换差异、共享 cook、编码/流送效率 |
| `ScenePublication`、`GpuRenderWorld`、`GpuScene`、`GpuAssetStore`、`GpuModelResidency` | 实例/材质/灯/资产各自确定唯一权威、实际发布与 fence；去重的 ready/version/lease；统一 world snapshot 与变更消费 | 增量列、局部更新、压缩与实际更新成本 |
| `GeometryPageScheduler`、`GeometryPageStreamingRuntime`、`VirtualGeometryResidency`、`GeometryQueryDirectory/WorkingSet` | 各种 cut/查询共享 canonical identity 和实际源页；关掉无消费者的查询/流送产品；统一 device residency 协作 | 局部请求去重、动态可见性、实际 page 争用和长尾 |
| `ViewGeometryExecution`、`VisibilityFeature`、`HZB`、`NativePacket`、winner ABI | 主表面只生产可消费结果、唯一几何身份；motion、coverage 与 query contract 连接到真实 world | 剔除/软件光栅/恢复/运动/Alpha 的同品质性能 |
| `WorldSceneQuery`、`GiSceneQuery`、`GiSceneLease`、Core8/Alpha/HitMaterial | 合入共同查询域，去 GI 私有的另一个准备/数据流；使用真实源/材质；不要为新域复制 CWBVH | 精确薄面、WPO、Alpha/透明及 query fast paths |
| `CanonicalMaterial`、graph compiler、Native Scene/Publications/Bindings、`GpuMaterialStore` | 主 surface/coverage/secondary material 同源，移除无活 consumer 的旧实现与类型；唯一材质发布和真正需要的 specialization | 真实程序/纹理成本，覆盖/BRDF/BTDF，冷编译 |
| `TextureResidency`、`VirtualTextureResidency`、transcoder、feedback | 设备物理 storage 所有权、canonical texture routing、budget/admission 一致 | 页反馈、格式/缓存/精度、实际 mip & 资源效率 |
| `NativeSurface`、`NativeExecutionBins/Tiles`、Sparse closure、FinalPixel ABI | 清除为旧光照 resolve、旧 GI 输入、无实际消费者建立的产品；共同主表面/闭包消费与成像信号 | 真实 surface payload 需求、bins 与重放成本 |
| `LightDatabase`、`LocalLightWorkGenerator`、`UnifiedShadowSystem`、VSM/CSM | 统一 light facts 与 query support，分离各具体可见性数据，移除旧无价值准备 | 少灯/多灯、空间/采样算法、动态阴影/覆盖 |
| `GiRenderer`、WRF、ScreenProbeGi、primary_surface_incident 与全部相应 shader/bindings | 拆掉固定旧运输生产者、旧 source arena/连接、强制旧 probe 数据流的权威位置；新 transmission boundary 只有一条；若复用一段数学需直接迁入，不保留旧 owner | 新普通辐射表示/采样/方向积分、时域/动态收敛突破 |
| `HybridReflectionsRuntime`、`SolidGlassRefractionPass`、`NativeTransparency` | 删除对 WRF 的直接产品依赖、平行 material/trace/incident 组织、旧 fallback bridge；所有保留的真实专用核指向新 query/material/transport | 高频镜面、rough reflection、exit interfaces、透明/焦散 |
| `FogView`、sky/cloud/weather `PhysicalEnvironmentRuntime` | 删除无消费旧 SDF/GI coupling 与伪准备；现有正确 sky/env 独立产物迁入共同 light/medium contract；不为关闭态造资源 | 大气/介质真实入射与透射、动态天气物理 |
| `RendererCore`、`FrameProgram/Bindings/Lowering`、`ViewRenderState`、`WorldRenderState` | 最重要的全域切换面：world once、view own history、owners register actual graph；移除重复特性判定、旧图节点、老准备/资格；不套一层 façade | GPU whole-frame co-design、graph and queue work |
| `FrameGraph`、`GPUCommandContext`、`FrameCoordinator` | 复用提交/事务/fence/abort，减少重复 wrapper，同时建立真实宏依赖和 transient lifetime；禁止私有提交/同帧同步回读 | 资源重叠、cache graph、命令间隙 |
| TemporalFabric/Registry、NativeTaa、Exposure、Present、Bloom | 合并真实相机/运动/曝光事实，明确每 signal history owner，删无消费者 history 与旧状态；保留必要正确成像 | 局部动态失效、时空估计、显示与透明合成 |
| `GraphicsContext`、VRAM Governor、allocator、PSO queue、DevicePlan | 一个 device capability/physical lifetime/budget 边界；准入提前；清除重复管理器和不相关 variant/receipt | 真实 PMU/长尾/内存和跨设备 |
| `devtools`、tools、docs、AGENTS | 生产路径与观测独立、历史原件可追溯；撤销旧计划门禁与被退役依赖的入口；只保留当前实际可用的简单工具 | 必要参考和采样验证，真实产品复审 |

建议本地使用 `git ls-files`、`rg`、TypeScript import/call/construct/exports 跟踪实际直接消费者，并特别核查 shader 字符串 generator、GPU bind group/ABI、资源创建、prepare/encode、device loss 与 retirement。不要全文搜索用户 `.local`、node_modules、私有资产或历史非生产记录来制造任务。

**关键禁止项：**
- 退役旧 owner 却仍保留其 readResources、prepare、lease、pipeline 或隐藏的 fallback；旧模块无渲染函数调用仍有初始化分配，照样必须清理。
- 将旧 `GiRenderer` 整体包进 `UnifiedTransport`，将 `FrameProgram/Lowering` 包进 `RenderKernelScheduler`，等价于改名而非重构。
- 新建通用 DataBus/EventBus/PassRegistry/CapabilityCertificate/SupportMatrix/IntegratorManager 组装全部旧代码，增加一层所有权。
- 同时保留资产新旧真实发布，用桥接维持老 shader/layout 回归；为原来快照固定 ABI 而放弃新的数据语义。
- 用初始化分配完、GPU 骨架 dispatch 了、工具 exit code 0、空信号黑图等标记 complete；不完整要明确报告。

## 10. 施工方法：先真正重构结构，再逐一实现算法

本节是一次性施工顺序与用户审查边界，不是永久的第三套编号卡片。所有内部任务自由细化或合并；用户授权的合规范围内连续推进，不要每改一点就停下请示或开一个新测试项目。结构完成之前不要求闭合真实场景 GPU 测试；结构后可按依赖独立实现、提交、审查，完成的算法必须在唯一新链中工作。

### 10.1 开工准备（规模要小，禁止又进行一次无限审计）

1. 确认用户指定目录、master、当前 HEAD/工作树、近目录 AGENTS 与真实工程入口。若有未提交他人改动不得覆盖/回退，需用户选择冲突处理。保存可恢复源码检查点，记录历史原始证据位置，不重跑全部旧测试、不变更已有结论。只经明确用户授权提交，不自动 push、不另开分支。
2. 以本书目标与本地最新源码核对全部生产域，列出最小的一份临时 producer→data→consumer→lifetime 映射（可在任务说明/临时笔记，不新建永久机器计划）。对于每个类判定：真实职责需要保持、合并重复、替代、或退役；对有疑问的消费者从 import 与 shader bind/encode 实证。
3. 收敛根 AGENTS 与现役 docs 执行入口（第 11 节），使旧阶段授权和 check-docs lock 不再迫使维护错误组织。如实际仓库已有用户明示审批制度，用户启动本书结构任务即覆盖该结构范围；不能自认未授权的公共 ABI 或其他冲突工作已批准。只保留可恢复证据与实际开发规范。
4. 不为证明新架构开始前旧结构全绿而跑 GPU。使用最新可用历史数据辨别问题，独立机制只有会影响不可逆架构选择且源码推理不足时做最小研究。不要把这一步拖成新的十几天“阶段零”。

### 10.2 第一份交付：全引擎结构一次性切换

**本轮立即完成的首要工作。** 可以按下列依赖顺序在同一施工中同时修改多处，一次整合，不要求每小步可渲染或旧测试闭合。

**A. 场景与数据的权威重新落位**
- 完成 Scene/asset/cook、GPU World/publish、device/storage、view/history 的 owner 合并/重新分工。去除重复 ownership 和旧 manager adapters，明确 canonical identity 与共享 source。
- 公共 Renderer/Scene 连接新所有权；稳定外部资产格式可照常读取。所有内部 GPU ABI 修改以真实 producer + 全部真实 consumer 原子迁移。

**B. 几何/材质/灯源基础接线**
- 现有 VG、主可见性、material compiler/residency、world query 的真正有价值内核直接接入新的共同事实。让 query 提升为全域能力而不是 GI 专用，主 surface、secondary surface/alpha、shadow 用共同几何/材质语义。
- 不需要为整个新架构重写一份空 BVH、新 glTF loader、新纹理 cache；保持真实有效的基础功能，移除不必要/重复的事实转换和物理 owner。
- 明确尚不能支持的源表面/查询类型。未支持时整个需要此能力的标准 frame 不得冒充完整；允许明示独立 diagnostic/ref 模式。

**C. 整体执行和光学接线切换**
- 重写 RendererCore 组合关系、FrameProgram/Lowering 执行组织、光学需求产生/直接消费者。一个真正的新执行链；实现 graph 构建/资源寿命/真实条件/submit transaction 的核心，而不是一组写满 TODO 的新 façade。
- 取消现役 WRF、固定 probes/世界连接、重复 incident、独立 reflection/Glass 读取旧产品、fog 旧耦合等被替代责任。保留真实源数学、shadow、query、sky 等可迁入的新链部件；新的 transport 算法未实现，明确 unsupported/pending，拒绝完整 production。可以保留作为独立研究资料的旧代码版本（Git 或独立研究目录无生产 import、无资源初始化、默认构建不参与），不保留运行时回桥。
- 新物理 signal、透明/介质归属、曝光和 history 语义、诊断边界全部完成新结构连接。屏幕诊断与最小 smoke 不能伪造真实完整 GI。

**D. 全工程减法与 cleanup**
- 所有已替代旧引用、旧 graph nodes、settings、无用 pipeline、buffer/texture/history、queue、receipt、ABI、prepare/encode、legacy fallback、tools/docs/test bindings 一起退出。无实际独立消费者的 helper/class/file 删除；有效测试与原始证据留存并分类。
- 收敛 package/exports、近目录规则、重复配置/注释、source attribution / third-party license；不误删许可证、原资产、已有测试真值或发布合同。清理无消费者 obsolete feature configuration；不为保持原测试接口新增 wrapper。
- 做一次全域静态源审查：从 public entry 到真实新链，找残留 import、construct、shader resource bindings、创建/释放、device recovery。不是把旧全链隐藏在 helper 中。

**第一份交付需要达到的实际标准**（人审，不安装新 gate）：
1. 整个工程而非仅 GI 更换了全局结构、所有权和依赖；有清晰从资产到输出的唯一调用链，保留子系统已真实接入，未实现在调用处明确不可用。
2. 无已替代旧生产 owner、无旧→新临时 bridge、无默认回退旧 renderer；独立研究代码不参与任何默认生产或 prepare。缺功能不靠黑/天光/常量/旧结果冒充。
3. FrameGraph 与 Device/World/View 生命周期有真实创建、借用、提交/abort、retirement 责任，实际资源/ABI producer→consumer 关系已改变。架构完成不是光学接口定义完成。
4. 材质/几何/查询/光源、新传输与时域的实际边界明确；何种机制迁移、何种机制尚未实现、为何保留，源码能解释。未完成的功能不是标记为已完成。
5. 无无价值依赖/旧治理；保留必要兼容和许可。以一次必要 TS typecheck/build/import 静态检查收尾；若结构存在编译错误，诚实说明并优先修到可构建，禁止添加空实现/旧依赖使 build 绿。可构建但标准 production 不完整完全允许。无需跑全量 GPU/reference/regression。
6. 提交可恢复的、结构已经实际完成的版本（用户授权后当前 master），提供简短范围/保留/删除/尚待算法/静态检查/未测试。停在用户独立源码复审点；用户确认后继续第 10.3。不要自行把结构完成签为全产品完成。

**不接受“第一步只改文件夹，第二步再接新链”的架构交付。** 目录改名、生成接口、未删除旧调度或只完成 GI 不叫全引擎重构。也不接受为了追求每个 commit 都能渲染真实自然场景而接回旧路径。施工的可恢复性由 checkpoint/commit 保证，不由新旧双链保证。

### 10.3 结构完成之后：按实际依赖逐块攻坚算法

以下是研究与实现顺序建议，每块完成后给实际源码版本与短结果供用户审查。它们可以合理交叉；不需要给每块再造 R0/R1/R2/C/P/X 子卡或预先锁死算法。第一份结构提交中已经正确迁移的基础能力不必重做。

| 实现方向 | 核心研究和真实实现 | 审查的决定性问题 |
|---|---|---|
| **物理事实基础** | A→B 资产修正；正确 geometry/hit/mat/coverage、变形/实例/LOD/residency 统一；真实 light/env、surface/closure 仍保持高效率 | 真实同一点在各消费者语义一致吗？动态变更有正确信息吗？ |
| **普通光传输的可信基本解** | 建立可解释且尽量简单的 direct、可见性、普通 diffuse/broad lobe、真实源与接收处理；必要精确的独立小参考，不把昂贵参考当标准生产 | 普通结果是真实、可计量的，还是又在粗场误差上叠补丁？ |
| **普通核心算法突破** | 实测整体瓶颈，竞争第 6 节或原创候选，力争用数量级少的独立昂贵工作获得相同品质；评估 cache 更新、精确补查比例、动态与带宽净成本 | 是否真正减少 required work，真实品质更接近目标？还是把成本从查询搬往缓存/重建？ |
| **完整高频和复杂光学** | 在同一 query/transport 上实现真实窄瓣、玻璃退出与吸收、透明、焦散/介质、环境/天气变化；只按真实贡献触发必要工作 | 物理贡献有实际生产且不重复吗？普通帧没有承担不用的重核吗？ |
| **全帧性能与时域/资源收敛** | 联合 VG/VT、query、surface/transport、history、graph、PSO、resource peak，按 GPU trace/PMU 与真实帧优化；纠正闪烁、动态响应、冷启动和长尾 | 同品质净胜是整帧还是局部？启动/内存/尾部有无转移成本？ |
| **真实生产集成** | 代表性 native scenes、动态、多视图如已支持、真实资产路径、目标设备与其他能力合同设备、完整产品体验 | 能否用同一生产引擎满足全部用户目标？有哪些仍未解决？ |

直接光、真实世界查询与初始运输应作为早期开工因果基础；整帧效率/动态/内存/平台不是最后才考虑的附加项，结构与每个算法阶段均要满足其基本机制。只有最终完整的同品质整帧净成本能判断目标。已证超贵/低质方案应立即放弃当前机制，不用固定扫参数、加码本、扩大 cache、增加测试数凑成果。允许探索真正不同的表达/采样/求解路线，拒绝一个失败后给旧结构再叠另一种算法。

### 10.4 有效研究节奏（不是考核制度）

在实现一个难以逆转的算法前，先给自己写清：
- 要替代什么真实工作？为什么该工作具有共享结构？目前实际成本/误差从哪里来？
- 该候选在哪些条件下会失效？是否支持动态、新显露、高频、真实材质？必要补查如何计价？
- 用哪个最小独立机制和普通整帧测量能否定假设？
- 如果确证没有净收益，直接换机制；不通过门禁/阈值转绿来维持失败实现。

允许在 tiny 独立真实实验中比较不同候选，不从生产会话构建新旧混链自然场景测试。候选成为生产后删除被替代实现；独立参考可保留且明确不参与默认渲染。对本地发现的任何更优架构，自主改内部设计，不锁死本书建议算法。

---

## 11. 工程治理与全域减法：制度为产品服务

### 11.1 当前实际的治理风险

当前根 AGENTS 已明确要求源先行、完整 cutover 前禁止混合新旧生产 GPU 验收、不默认跑整个 test suite，这些原则正确，应保留。但同时存在强制历史计划、合同、证据结构、授权与 gate 等依赖，`docs/core-reset/plan.json` 1581 行，`tools/core-reset.mjs` 547 行，`tools/check-docs.mjs:158-161` 调用 core governance；docs 历史、modules、reports、performance、ADR、specs、workstreams 大量共存。它们是历史与工程工具，不是生产计算。不能让更改核心架构先来满足每一个旧 ID、路径、行数、状态和旧冻结结构。

实际治理问题不是“文档太多所以 GPU 慢”，而是旧规范使 Agent 容易为了兼容和闭环保留错误生产设计或重复构建证据，而与产品目标失去主次。删除文档测试本身**不是**性能优化，真正收益来自消除被旧约束迫使保留的实现、准备、资源与维护负担。

### 11.2 收敛至最小现役文档

| 现役入口 | 唯一职责 |
|---|---|
| `docs/PRODUCT.md` | 用户最终目标、真实支持域、外部合同、诚实边界 |
| `docs/ARCHITECTURE.md` | 唯一现役全引擎物理/执行/资源/模块设计，与源码同步 |
| `docs/ROADMAP.md` 或现有 `MASTER.md`（二选一） | 极简当前施工/未实现能力/完成边界/最新提交与少量证据链接 |
| `docs/VALIDATION.md` | 轻量、实际品质/性能/物理验证的方法与使用方式 |
| 根 `AGENTS.md` | 简洁工程纪律、授权、实际任务目标与禁止行为 |

根 README 保留使用说明和现役入口链接；稳定的资产/ABI/平台规范、必要用户/API 文档、许可证/来源/有效工具使用说明不算多套施工制度，确实需要就保留（WEBGPU 具体 capabilities 可保留技术规范或并入架构附录）。不要把所有 specs、source attribution、文档一刀切删除。其他旧 v1.3、DART、五大卡、历史 plan/issue/prior evidence/旧 reports 等集中作为历史或选择归档，不是 current；保留历史真实文件及证据链接，不改判旧红，不删除用户原始资料。工程 Git 中只保留这个对研发有价值的真实结构，不为“历史也需活代码”维护旧模块。

**具体治理减法：** 从 `tools/check-docs.mjs` 去掉对旧 `checkCoreGovernance`、固定 gate ID、过时 freeze/plan 的执行绑定；保留简单有用的 link/source path 检查（必要时少量规范检查）。移除失去消费者的 `core:plan/status`、旧授权/合同检查脚本及 package task 入口，归档相关计划/历史原件；若另有真实必要工具消费者则处理后再删。不要编写新的 gate runner/checker 来替换旧复杂工具。保留基础 TS build、format、lint、必要独立参考工具、实际 GPU lock/诊断/原始证据方式。不应为了简化拆掉 GPU 互斥导致用户机器同时跑多个重任务或失去资源安全。

工具内使用旧接口的真实测试，只按产品有价值语义移植到新生产；与被替换内部机制绑定且失去意义的旧验证入口归档。不对未支持的测试用 skip/pass 伪装全绿；也不为旧测试强制保留旧实现。不要求把全部 107 个 tools/diagnostics 目录下文件迁移成 新判定体系。真实物理、回归、参考必要机制要保留，长期只维护影响决策的校验。

### 11.3 建议根 AGENTS 的最少规则（可以直接按其精神改写）

> 用户唯一目标是通用 WebGPU、现代 AAA 高品质、复杂真实动态、物理自洽与逼近实际硬件有效工作极限；统一事实、真实计算复用、最少必要数据和架构。源码及真实直接消费者决定现状。  
> 以现行 PRODUCT、ARCHITECTURE 和用户当前任务为准，历史计划/证据不约束新实现。内部架构与算法可大胆重设，外部稳定合同变化须明确裁决。现有 master、指定工作目录；不覆盖他人修改/历史原件，不自动 push。  
> 结构替换一次性完成，先生产结构，后算法；禁止新旧混链自然场景闭合、假完成、旧 owner bridge、静默降物理贡献、无用工作。没有真实消费者便移除；有价值实现直接复用，不为代码量指标砍功能。  
> 普通开发以局部源码审查、必要 typecheck/build 与具名小验证为主。不默认整仓测试、重复全量 GPU 验收；GPU 锁与实际命令回收必须可靠。真实完成的生产链再集中品质/性能测量，普通时间不含诊断。需独立机制研究时最小化且与生产隔离。  
> 使用相关现有工作技能；依法依许可参考成熟实现，保护原始资产与证据。阶段提交写清真实改动、判断依据、未实现、已测/未测；由用户独立判断产品是否达标，不用复杂内部 gate 替代。

---

## 12. 最小而有效的验证：何时才算达到最终引擎目标

这不是新的签收矩阵、证书或 CI 义务；是整个工程最终必须面对的事实。用户强调的“先架构后算法、少测试”是施工策略，不意味着可以少验证真实物理或最终性能。

### 12.1 结构施工期：源码为主

- 审查实际 producer/data/consumer/lifetime、imports 与 shader bindings、资源清理；一次必要 typecheck/build（及确实需要的小 unit validation）检查结构可构建。
- 不为了局部修改跑相同整场、强制旧 path 或全库历史 GPU oracle，不重生成数百个证据报告，不 chase 文档 checker。
- 仅当不验证一个真实硬件特性/界面或关键机制就可能导致巨大返工时，做小型独立验证。保持 GPU 独占、合理 timeout、明确回收。无大型运行授权或用户机资源不适合时不冒险跑。
- 结构阶段未实现任何必要物理能力，通过公开 error/incomplete／明确诊断即可，不跑自然场景伪验收；提交后用户源码复审。

### 12.2 算法实现期：高信息密度实测

每个完成部分只选能判定假设的独立参考/靶场/真实场景与动态事件，尽量一轮回答真假和主要原因；不靠扩大试验次数使统计结果绿。当关键机制正确但其他功能未完成，测其独立品质/成本并声明上下文。 只有完整的同生产路径可称真实整帧性能。

- 物理小靶场：直射/遮挡、漏光/薄几何/Alpha/WPO、光源/材质能量、镜面 offscreen、粗糙度方向、玻璃出界/吸收/全反射、透明/介质、实际动态变化。按当轮问题选择，不要求每次全跑。
- 概率估计器：先分析定义、概率、支持、期望、偏差；如需取 fixed seeds/statistics 比对选择性最小机制。性能方案不能依靠静默截 PDF/采样域或漏重要项。
- A→B→C 真实资产分离；用足够参考采样与固定相机/曝光、线性分项、最差 ROI，分清参考噪声、转换、几何、照明和后处理。不要把图看起来漂亮或平均亮度合格当全品质。
- 观察普通 GPU 真实 P50/P95/P99/Max、CPU 提交与 wall frame、工作量与 VRAM peak、真实资源准备/编译。利用可获得的 NVIDIA 工具（例如有权限且能捕获 WebGPU backend 的 GPU profiler/NSight、GPU trace）、浏览器 trace 和实际 WebGPU timestamps；不同工具是否支持当前设备/后端以事实为准，不编造 PMU。无可用 PMU 不假装确定利用率原因。
- 计入所有新候选的 prepare/update/cache、memory, dispatch、query、reconstruction 和 cleanup，而不是局部 pass 省时。诊断运行与普通生产时间分开，实际 native 分辨率/真实图像身份固定。必要正确性修复增加成本诚实记，绝非相对缺陷版本的同品质胜利。

### 12.3 最终看产品，不看旧卡片

| 必要最终事实 | 真实判断方式 |
|---|---|
| 源场景保真 | A→B 固定源与 canonical 独立参考，高频材质/几何/灯光参数实际语义；未解决差异单独定位 |
| 物理线性与现代 AAA 品质 | B→C 和 A→C，独立充分参考；既有 FLIP/JOD 挑战、实际最坏 ROI/能量/镜面/玻璃/介质，不能只比平均 |
| 动态真实 | 摄像机慢移/急转、首帧显露、动几何/风动、动态灯和光影、突然资源细化；关注 lag、ghost、flicker、亮暗误差 |
| 高频及复杂贡献 | 镜面 off-screen、真实玻璃退出/长度/阴影、薄几何/Alpha、真实介质/焦散，不省略必要贡献换帧率 |
| 同品质高性能 | GTX 1650 Ti 原生 1080p；动态中庭、Classroom 等及真实复杂场景，观察普通 GPU 时间、长尾、CPU/IO、内存，诚实挑战历史 12.4ms |
| 跨设备与资源 | 满足实际 WebGPU 合同的测试设备、不同 limit/feature、真实冷启动/首完整光学帧、VG/VT streaming、场景切换、资源压力 |
| 极简工程和零增量 | 源码单 production、职责唯一、实际功能未启用无无谓重核/独占资源、无新旧桥、治理是最小有效入口 |

不把这些条目转化为二十种自动 gate ID。验收由用户依据最新源码与真实证据判断；历史 12.4ms、历史参考阈值和既有合同不能偷偷改目标，更不能为了把结果变绿而修改测量定义。若任意复杂度的目标在给定硬件上确实难以达成，应给出实际工作量/质量/成本证据与未达差距、继续研究路线；不能用理论承诺或更昂贵硬件代替基线现实。

## 13. 交付给用户的简洁说明

每次用户审查的完整节点只需提供：
1. 当前 master 的确切提交、清洁工作区状态（若不是，应说明）。不自动 push。
2. 从资产到输出唯一实际生产链的简图及源码入口，哪些 owner 已删除/合并/保留，直接依赖有什么实质变化。
3. 当前哪些真实能力在新链中实现，哪些明确未实现或未获证实。不要仅以接口、编译或测试数量称完成。
4. 哪些实际进行了验证（具体命令/真实 GPU 或 source）、未验证什么，发现的核心风险和下一步关键假设。
5. 实际删除/减少了哪些重复计算或复杂职责；行数仅辅佐，不作目标。

没有必要重新输出几十份日志、审计和 gate receipt。已有研究原件保留，可按需查看。首个提交只证明全引擎结构重构完成；之后交付物理与算法的完整部分，用户持续复审。

## 14. 最终设计裁决

当前 EEngine 之所以反复重构仍难达标，不是完全没有先进底层技术，而是缺少贯穿全链的真实物理语义、全局需求驱动的 GPU 工作组织、可信的光传输普通求解与最小架构复杂性。保留已有 VG/Native Material/真实查询/资源与执行基础设施中的成熟部分；把统一世界事实、查询、材质、光源、传输、时域和资源协作组织为新的最简生产主线。

这是一份**全引擎**设计，而不只是第二阶段光传输；DART、WRF、Lumen、ReSTIR、BVH、虚拟几何等名称都不是产品目标。可以在具体设计上大胆修改，不能在产品目标和真实物理结果上妥协。

**本地 Agent 开工时先做整体现役架构的 clean cut，不要先发起新一轮 WRF/探针调参，不要为了闭合中间测试接回旧生产链。完成结构后，逐块攻坚真正算法和全帧性能。让架构与源码服务产品，而不是让产品被历史设计、测试和文档牵着走。**

---

### 附：源码与证据索引

- [固定源码快照](https://github.com/bigbigbig2/EEngine/tree/d9d4296deebdb423c191448a9f32fee5360ea743)
- [当前 PRODUCT](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/docs/PRODUCT.md)
- [当前 ARCHITECTURE](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/docs/ARCHITECTURE.md)
- [当前 MASTER 与阶段一观察](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/docs/MASTER.md)、`docs/core-reset/stage1-observation-2027-01-01.json`
- [RendererCore](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/engine/src/render/pipeline/RendererCore.ts)
- [FrameProgramLowering](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/engine/src/render/program/FrameProgramLowering.ts)
- [WorldRadianceField shader](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/engine/src/shaders/gi/world_radiance_field.ts)
- [ScenePublication](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/engine/src/gpu/ScenePublication.ts)
- [GpuRenderWorld](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/engine/src/gpu/GpuRenderWorld.ts)
- [WorldSceneQuery](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/engine/src/render/WorldSceneQuery.ts)
- [WebGpuDevicePlan](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/engine/src/gpu/WebGpuDevicePlan.ts)
- [check-docs](https://github.com/bigbigbig2/EEngine/blob/d9d4296deebdb423c191448a9f32fee5360ea743/tools/check-docs.mjs)
- 其余核心文件的精确路径、用途与切换关系见第 2.3、9 节；算法研究入口见第 6.7 节。引用已提交的历史数据而非最新现场性能，不对未读本地证据做额外承诺。本设计无实际源码修改或 GPU 验收，算法仍是待证伪的方案。
