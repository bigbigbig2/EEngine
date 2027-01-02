# EEngine 全引擎架构总纲：唯一物理骨架与第三阶段统一自适应光传输攻坚方案

> **文档地位**：全引擎唯一现行施工架构依据（取代 `docs/archive/` 历史母稿）。一切架构、算法与代码去留裁决，均以 [AGENTS.md](../AGENTS.md)、[产品目标](PRODUCT.md)、[WebGPU 能力合同](WEBGPU.md)、[第一阶段全引擎审计](STAGE1_ENGINE_AUDIT.md) 及目标硬件真实生产实测证据为准。

---

## 0. 唯一最高目标与架构核心铁律

### 0.1 唯一不可动摇目标（最高裁决依据）
严格以 [AGENTS.md](../AGENTS.md) 与 [产品目标](PRODUCT.md) 为最高宪法，**任何具体渲染流派、现有算法、阶段性方案与历史设计均服从以下唯一目标，皆可被更优方案推翻**：
- **通用 WebGPU、GPU-First、现代 AAA 高品质实时渲染引擎**。
- **高密度真实几何、复杂大规模动态场景、完整物理材质及光学表现**。
- **极致渲染品质、真实物理一致性、真实动态稳定性**。
- **极致 GPU 执行效率，逼近实际硬件有效工作极限（Hardware Roofline，废除固定帧率封顶口径）**。
- **最大程度跨模块共享物理信息、计算、数据与资源**。
- **最少必要计算、遍历、采样、访存、存储、调度和中间数据**。
- **极致精简、清晰、正交、统一且可扩展的生产架构**。

> **挑战基准口径（非能力封顶）**：以 **GTX 1650 Ti 4GB** 等无硬件 RT 的通用 WebGPU Core 设备（`maxStorageBuffersPerShaderStage = 8` Core 下限）、原生 **1920×1080 DPR 1** 作为现实硬骨头挑战基准；历史中庭 `≤ 12.4 ms`、对独立物理参考静态 `FLIP ≤ 0.05`、动态 `JOD ≥ 9.5` 为可证伪挑战线，绝非性能上限或降质理由。设备特化共享同一物理语义，在保住通用 Core-8 原生兼容底座的同时，允许合法利用更高硬件能力逼近实际设备物理极限。

### 0.2 核心物理与工程铁律
1. **物理事实只生产一次，计算形式按负载高度专业化**：全引擎对几何、实例变换、动态形变、材质参数、光源、参与介质和动态变化各仅维护 **1 份权威事实**；不强制一个巨型 Uber-Shader、一个万能缓存、一条全局射线队列或单一求解算法。
2. **从“更快地算所有光线”转向“从源头消灭不必要的独立光线与积分”**：光学信息只在确有接收需求或物理变化时生成，并跨直接光、漫反射 GI、反射、折射与参与介质最大化复用；昂贵精确求交仅承担廉价机制无法覆盖的高频与残差信息。
3. **三态传输铁律（严禁“未知 / 截断 = 天空 / 黑 / 经验魔数”）**：一切几何、遮挡与光路查询严格区分：
   - `RESOLVED`：确认命中真实不透明几何/光源，或确认穿出场景包围域逃逸至天空；
   - `TRANSPARENT(T)`：穿越真实透射/Alpha/介质界面并完成必要的后方遮挡连续追踪验证，携带精确入射角 Fresnel 与 Beer-Lambert 物理光谱透射率 $T$（未确认透明物后方无实心遮挡并穿出场景根包围盒前，严禁提前标为天空逃逸）；
   - `UNRESOLVED`：资源未驻留、超过透明穿透步数上限、射程域内截断或近似表达不足——必须触发必要补查、驻留反馈或受控保守处理，严禁当成天空漏光，严禁硬塞 `0.3× / 0.5 / 0.72` 等经验常数。
4. **原生 Core-8 紧凑布局与 $\min T_{\mathrm{frame}}$ 净成本裁决**：数据结构自源头满足每阶段 `≤ 8` storage buffers 零镜像复制；Kernel 融合、瓦片分类、Workgroup 复用或 Wavefront 队列的取舍，一律以包含构建、维护、压紧、同步与重建在内的**同品质整帧 GPU 净时间 $\min T_{\mathrm{frame}}$** 实测裁决。

---

## 1. 总体技术架构：三层骨架、六大物理合同与完整生产帧逻辑流

第三阶段在第二阶段已正式封版的三层唯一物理骨架之上，全面推进 **GPU-Native 物理事件与需求驱动的多尺度自适应统一光传输体系（GPU-Native Adaptive Unified Light Transport）**：

```mermaid
flowchart TB
  subgraph L1["L1 · 唯一权威 GPU 世界（GpuWorld）"]
    W1["几何 / VG (OEGPACK 7 / loadModel GLB) · 材质 / VT · 唯一灯光库 · 动态变形 (Skin/Morph/Wind) · 参与介质 · 增量脏区/扫掠边界"]
  end

  subgraph L2["L2 · 共享物理计算原语（Shared Physical Primitives）"]
    P1["统一空间查询\nScreen (Hi-Z) / Hierarchy / CWBVH-8"]
    P2["统一表面求值\nSurfaceInteraction / 特化 BSDF·BTDF"]
    P3["统一光源求值\nSampling / PDF / Visibility"]
    P4["统一介质传输\nTransmittance / Scattering"]
  end

  subgraph L3["L3 · 统一自适应光传输（Adaptive Unified Light Transport）"]
    D0["实际光学需求与物理变化驱动（按空间、方向、材质光学瓣、光源与时域变化分配工作）"]
    M1["层次化传输 & 稀疏物理表面辐射\n减少独立物理未知量与重复着色"]
    M2["跨模块有效样本复用\n共享光源分布/出射辐射/可见性"]
    M3["廉价主体积分 + 精确自适应残差求解\n处理高频镜面/薄几何/折射与必要余项"]
    O1["直接光/阴影 · 漫反射 GI · 宽瓣反射 · 镜面/清漆 · 实体玻璃折射/稀疏焦散 · 耦合介质/稀疏透明"]
    D0 --> M1 & M2 & M3 --> O1
  end

  subgraph L4["统一重建与最终物理成像 + 全域自适应 GPU 执行"]
    R1["共享时域事实（表面身份/几何运动/反射虚拟运动/光学失效）→ 按信号专业化时空重建 → 物理合成/曝光/Present"]
    E1["横向贯穿：FrameGraph · 资源驻留 · 共享遍历池 · Kernel 融合 / 稀疏瓦片分类 / 按需 Wavefront · RuntimePipelineAudit"]
  end

  L1 --> L2 --> L3 --> L4
```

### 1.1 六大物理合同与契约演进规则

| 合同 | 权威职责边界 | 核心硬约束与第三阶段演进规则 |
| --- | --- | --- |
| **1. World Contract** | `GpuWorld` 统一驱动每帧材质准备、实例增量 Patch、光源更新、标准 `loadModel` / `ModelInstance` 动态形变自动挂载同步、空间查询与场景释放 | **已封版**：唯一数据源头，零双轨测试表、零 `GpuAssetStore` / V4 / `InternalAuthored*` 遗产，移除实例后 `0 B` 泄漏；动态变化产出精确脏区与新旧位置扫掠边界（Swept Bounds） |
| **2. Geometry Contract** | 单一 VG 驻留池 + `DeformationComputePass`（含 `UV0` 与切线）+ 串行复用 `SharedTraversalWorkspace` + 统一空间加速结构 | **已封版**：主视图与阴影串行物理复用遍历缓冲池（闲置 `#swSurviving` 严格 `0 B`），主光栅静态结构 0 Fragment UAV 保硬件 Early-Z；静态与动态几何共享唯一查询入口，禁止另建独立 GI / 反射 / 玻璃几何世界 |
| **3. Surface Contract** | 统一 `SurfaceInteraction`（`oct16` 法线、显式 IOR、Kulla-Conty 多重散射补偿、`RT1.a` 平方粗糙度规范编解码）+ 按消费者特化编译 | **核心原则**：同一材质事实（普通 VG 与动态形变几何共享一致 OpenPBR 表面编码与贴图采样），主表面求完整可见闭包、阴影仅求 Alpha/透射、二次光线命中盘活并收编现役 `GiHitMaterial` + `encodeInlineCore8ShadeGroup`（走 `texture_2d_array` 零额外 storage buffer 采样真实贴图反照率/发光/粗糙度） |
| **4. Light Contract** | 唯一 `LightDatabase` + 统一光源辐射度、采样 PDF、重要性分布与直接可见性契约 | **核心原则**：主表面、GI 命中点、反射命中点与体积介质共享同一光源事实；严格划分 0 跳直接光与 1+ 跳间接光，发光几何 BSDF 命中与显式光源采样执行正确 MIS 或互斥划分，杜绝双倍直接光计数 |
| **5. Transport Contract** | 唯一 `UnifiedTransportPass` 生产所有权 + 物理量严格正交的传输信号 + 唯一 `evaluate_medium_segment` | **契约演进裁决**：严禁维护第二套兼容光传输链；入射辐射亮度、无量纲方向可见性 `[0,1]` 与有限米制几何命中距离（`≥ 0`，无命中 `-1` 严禁参与双边距离混合或除以 `65000` 冒充可见性）严格分离；允许在第三阶段按多层材质瓣（如 Clearcoat + 各向异性基底）的真实物理需求扩展或精简内部传输信号 |
| **6. Frame Contract** | 声明式 `FrameGraph` + `RuntimePipelineAudit`（严格区分 `prepared` 与 `executedInLastFrame`）+ 共享时域事实重建 | 每阶段 `storageBuffers ≤ 8` 动态实测验证；共享相机、实例身份、真实变形速度与反射虚拟速度，不同光学信号采用各自匹配的重建核，严禁靠降内部分辨率上采样冒充原生 1080p 达标 |

### 1.2 完整生产帧的八步逻辑依赖流（逻辑顺序，非强制独立 Pass 数）
1. **发布世界变化**：`GpuWorld` 仅增量发布真实发生变化的几何、材质、实例、灯光、介质与动态变形。
2. **生成实际主表面**：虚拟几何簇选择、主可见性光栅（Early-Z）、HZB 构建、Post-Vis VT 反馈与必要表面材质信息。
3. **发现真实光学需求**：依据光源分布、材质光学瓣（漫反射/宽瓣/窄瓣镜面/多层清漆/透射）、明暗边界、新显露区与历史方差分类实际工作。
4. **生产共享源侧光学信息**：增量维护真实受光表面的稀疏辐射、必要方向分布、光源重要性候选与多尺度空间遮挡支持。
5. **普通低成本传输**：高复用求解直接光、普通多次反弹漫反射 GI 与宽瓣粗糙反射。
6. **必要的精确自适应求解**：按真实光学事件稀疏求解高频光滑镜面、近场接触遮挡、实体玻璃双界面折射与廉价近似未覆盖的残差项。
7. **介质及稀疏透明光学合成**：按真实路径、有效瓦片层序与光谱透射率完成参与介质与半透明层物理合成。
8. **时空重建与最终成像**：基于严格有效性验证累积历史，完成物理合成、曝光与显示输出。

---

## 2. 全模块技术采用战略与传统光影效果物理归属

### 2.1 三级技术采用战略（成熟移植 · 融合重构 · 原创攻坚）
遵循 [docs/porting/README.md](porting/README.md) 纪律：凡有成熟高水准公开算法（涵盖 MIT / Apache-2.0 / BSD / MPL / GPLv3 等全部合法开源许可，登记版本与许可证，不闭门重造基础算子，亦不退化搬运粗糙教学玩具），优先忠实核移植；局部机制成熟但需适配统一世界的进行融合重构；现有方案无法满足通用 WebGPU 软件查询极限效率的开展原创攻坚（若研究发现成熟实现即可达标则直接采用，不把“为了原创而原创”当成额外负担）：

| 技术模块 | 采用策略 | 首选与对照研究来源（跨语言：WGSL / HLSL / GLSL / Rust / C++ / CUDA） |
| --- | --- | --- |
| **虚拟几何、Meshlet、LOD** | 成熟移植（现役深化） | 现役 Nyx / `OEGPACK 7`、`meshoptimizer`、`NVIDIA vk_lod_clusters`、`Bevy Meshlet` |
| **材质基础数学与闭包** | 成熟移植（现役深化） | `OpenPBR 1.1`、`Google Filament`、`PBRT-v4`、`MaterialX` |
| **纹理压缩与虚拟纹理流送** | 成熟移植（现役深化） | 现役 `TextureResidency`、`Basis Universal` |
| **屏幕空间高频射线查询** | **成熟移植（优先迁入）** | **`AMD FidelityFX SSSR`**（Hi-Z 层次遍历、瓦片分类、可信命中判定）、McGuire 透视正确 DDA |
| **软件 BVH 内核与相干遍历** | 融合重构 | 现役 `CWBVH-8` 对照 `TinyBVH`、`pmndrs/bvh`、`AMD HIPRT`（光线分桶相干排序、栈压缩、局部 Refit） |
| **直接光照与阴影可见性** | 融合重构 | 现役 `LightDatabase` / Clustered / LTC / CSM / Local VSM，对照 `Filament`、`NVIDIA RTXDI`、`Stochastic Lightcuts`、`Timberdoodle` |
| **动态世界与加速结构增量更新** | 融合重构 | 现役 `GpuWorld` + `DeformationComputePass`，融合 `pmndrs/bvh` / `HIPRT` 动态 BLAS Refit 与 TLAS 增量维护 |
| **几何与光学联合多尺度空间表示** | **原创攻坚** | 融合现役 `VG Cluster Hierarchy` + `CWBVH-8` 内节点 + `AMD Brixelizer` 稀疏距离/占空跳空思想 |
| **普通间接光传输（未知量降维）** | **原创攻坚（头号战役）** | 融合竞争 **`Frostbite GIBS`**、`Webgiya`、`Embark Kajiya`、`pmndrs/gi`、**`Chandra`（Split Radiance Cascades）** |
| **自适应稀疏空间与方向辐射表达** | **原创攻坚** | **`NVIDIA SHaRC`**（多尺度空间哈希）、`Split Radiance Cascades`（近场密空间/远场高角分辨率） |
| **跨模块物理样本与辐射复用** | **原创攻坚** | **`World-Space Persistent Reservoirs`（WSR）**、`GRIS`、`ReSTIR DI/GI`、层次化光交换（Hierarchical Radiosity） |
| **廉价近似主体 + 精确残差求解** | **原创攻坚（核心数学）** | **`Two-Level Monte Carlo`（`Mishok43/IVD_NIRC` 控制变量残差积分思想，以非神经物理缓存作廉价基态 $g$）** |
| **高频镜面反射与实体玻璃折射** | 融合重构 | `AMD SSSR` + `PBRT-v4` / `Mitsuba 3`（精确双界面 Snell / Fresnel / TIR / GGX VNDF & BTDF / Beer-Lambert 吸收） |
| **稀疏事件驱动光学焦散** | 原创攻坚（受控预算） | `Specular Manifold Sampling (SMS)`、`SMS Spatiotemporal Path Reuse`（仅限高能会聚事件稀疏触发，禁全屏暴力迭代） |
| **稀疏按瓦片透明分层** | 融合重构 | `NVIDIA vk_order_independent_transparency`、按活跃瓦片稀疏有界分层光学积分（淘汰独立 `R5History`） |
| **大气与参与介质散射** | 融合重构 | `Bruneton Atmospheric Scattering`、`Frostbite Physically Based Volumetric Rendering`、`Mitsuba 3` |
| **共享事实时空重建与降噪** | 融合重构 | `NVIDIA NRD`（REBLUR/RELAX 命中距离与虚拟运动引导数学）、`SVGF`、`AMD FSR2`、`Bevy Solari` |
| **GPU 自适应工作分类与执行** | 原创攻坚 | `AMD FidelityFX Classifier` / `SPD` / `Parallel Sort`、`PBRT-v4 Wavefront`（严格适配单队列 Core-8） |

### 2.2 传统独立光影效果的统一归宿
彻底废除传统引擎各效果维护独立世界、独立历史与经验暗化乘子的拼接模式，保留其中高效的数学与硬件算子：
- **SSAO / GTAO / VBAO**：永久取消独立全屏暗化系统（已切除 VBAO，防止双重压暗）；宏观与近场几何遮挡由真实间接光积分承担；材质微结构 AO 仅补偿几何未解析微腔且严禁与已解析几何遮挡重复叠加。
- **SSSR / SSR / SSGI**：取消独立反射/屏幕 GI 效果体系与平行材质历史，**移植 `AMD SSSR` 核心 Hi-Z 遍历算子作为全引擎共享的第一级低成本屏幕空间交点查询原语**。
- **CSM / VSM / Contact Shadow**：保留高效硬件光栅/虚拟阴影贴图作为直接光大尺度可见性加速器，与近场精确空间查询、透明光谱透射阴影统一于 `Light Contract`。

---

## 3. 第三阶段核心技术突破域与极限 GPU 执行设计

### 3.1 核心算术起点：为什么必须是数量级计算规模突破？
阶段二封版 GTX 1650 Ti 实测基线（`f83563962`）揭示了两个必须同时正视的硬事实：
1. **临时暴力软件光追成本占比高达 85%–95%**：在修复 `RT1.a` 平方粗糙度解码（真实触发光滑/中等粗糙表面镜面追踪）与透明多层连续穿透验证后，`UnifiedTransportPass` 仅算 0 弹可见性就在 `sponza` 1080p 耗时 **`110.22 ms`**、`lone-monk` 1440×1080 耗时 **`157.17 ms`**、`barcelona` 720p 耗时 **`124.92 ms`**、`classroom` 1080p 耗时 **`49.46 ms`**！单靠优化 10%–20% 的 BVH 遍历杯水车薪，必须实现 **25–35× 的有效射线与独立未知量削减**，同时补齐真实多弹次间接光回弹。
2. **其余渲染骨架必须同步瘦身提效**：当前除光传输外的其余骨架在 `sponza` 1080p 为 **`9.36 ms`**、`classroom` 1080p 为 **`9.02 ms`**、`lone-monk` 为 **`8.40 ms`**、`barcelona` 720p 为 **`10.65 ms`**。面对 `sponza` 1080p **`≤ 12.4 ms`** 的整帧挑战目标，若其余骨架停在 `9.36 ms`，留给全部新增光传输的余量仅剩 **`3.04 ms`**！因此**光传输算法突破（目标 `3.5–4.5 ms`）与全帧其余骨架联合优化（目标压至 `6.0–7.5 ms`）必须同步贯穿第三阶段**。

### 3.2 五大核心算法突破方向

#### 方向一：统一多尺度空间查询 + 动态几何并入 `CWBVH-8`（释放 Core-8 槽位）
- **三级按需查询阶梯**：
  1. **视图内首查（Screen / Hi-Z）**：利用移植的 `AMD SSSR` HZB 遍历低成本拦截屏幕内可信近场交点与遮挡；
  2. **多尺度保守空间跳空与粗查询**：探索直接复用现役 VG（`Canonical Geometry ID`、Cluster 包围盒/法线锥、驻留页状态）与 `CWBVH-8` 上层节点（对照 `Brixelizer` 稀疏距离块净收益），快速跳过确定空域或完成远场宽瓣查询（严格区分“几何 LOD”与“光照变化率”，薄壁与信息不足区一律返回 `UNRESOLVED` 升级精确查询）；
  3. **精确三角形与界面求交（`CWBVH-8`）**：仅服务局部薄几何遮挡、光滑镜面首交点、实体玻璃折射界面及残差光线。
- **动态几何局部增量更新（生死级 Core-8 槽位清理）**：阶段二临时采用 `3-buffer` 动态三角形叠层（`DeformedTransportOverlay`），连同 `CWBVH-8` 的 `4` 个基础 buffer 已占满 `7/8` 槽位（仅剩 1 槽）且高面数蒙皮无法线性扩展。`3.1` 必须优先实现**动态变形簇/BLAS 的局部 Refit 与实例级 TLAS 增量更新**，让静态与动态几何共享同一 `4-buffer` 查询入口，**彻底淘汰 `3-buffer` 动态叠层，为第三阶段光传输腾出完整的 `4/8` 可用 storage buffer 槽位**，并用新旧位置 `Swept Bounds` 驱动局部光学失效。

#### 方向二：普通间接光传输突破 —— 减少场景独立物理未知量
- **稀疏表面辐射 × 多尺度方向表达（开放竞争，严禁预设强制绑定答案）**：重点竞争融合 **真实表面锚定表达（`GIBS / Webgiya / Kajiya` 稀疏 Surfel + `SHaRC` 多尺度空间哈希，计算只分配在真实存在且有光学需求的表面）** 与 **空间-角度级联思想（`Chandra / Split Radiance Cascades`，近场高空间密度保遮挡、远场粗空间高方向精度）**。
- **按消费者频率自适应表达**：缓存字段严禁无消费者空转；普通漫反射消费低频/半球辐射，宽瓣粗糙反射消费方向辐射分布，绝不为迁就镜面把全场景缓存拔高至极高角分辨率，也绝不强迫光滑镜面吞咽糊成一片的低频漫反射照度。
- **光学支持域驱动的自适应接收（Adaptive Final Gather）**：摒弃固定均匀网格追踪；同时依据**几何/法线突变、BRDF 角频率、明暗阴影边界与间接亮事件、新显露区、历史估计方差**分配采样密度（绝不仅凭深度+法线相同就盲目跨阴影边界插值）。

#### 方向三：两层蒙特卡洛 —— 廉价主体积分 + 精确残差求解（Two-Level Monte Carlo）
将真实光传输积分 $I = \int f(x)\,\mathrm{d}x$ 分解为低成本近似表达的解析/确定性积分 $G = \int g(x)\,\mathrm{d}x$ 与蒙特卡洛残差修正：
$$I = G + \mathbb{E}_{x \sim p}\left[\frac{f(x) - g(x)}{p(x)}\right]$$
- **工程硬准则**：① 廉价近似 $g$（来自稀疏表面/簇辐射、多尺度方向基或合格屏幕信息）本身构建与读取必须极度轻量，且真正大幅压低残差 $|f - g|$ 方差；② 精确采样分布 $p(x)$ 必须覆盖近场遮挡、窄瓣镜面与近似失准区；③ **严禁截断负残差（$f - g < 0$）伪造无噪假象**（截断负残差必然导致系统性能量偏亮漏光！）；④ 若普通表面仍大面积触发昂贵精确补查，直接判定近似基态 $g$ 失败并更换机制，禁止靠堆缓存容量打补丁。

#### 方向四：跨模块物理计算复用与全域变化驱动传播
- **跨模块共享高价值中间物理量**：在主表面直接光、GI 二次命中、镜面反射命中与参与介质之间，在严格满足各自接收可见性与 BRDF 权重的前提下，最大化共享**真实光源重要性分布、有效光源样本及 PDF（`World-Space Persistent Reservoirs / Lightcuts`）、已验证几何交点与 `SurfaceInteraction`、真实方向出射辐射、以及光谱透射衰减**。
- **变化驱动的全域增量传播**：摒弃固定轮转盲刷；当光源变化或物体发生位移变形时，立即高优先级重算受影响源表面的出射辐射，并沿多次反弹光交换关系向远端受影响区域继续传播（绝不用固定短半径硬截断真实远距离间接光变化）。

#### 方向五：复杂光学（多层反射、实体玻璃、事件焦散、稀疏透明、耦合介质）
- **多瓣镜面与清漆**：融合 GGX VNDF、`AMD SSSR` 与世界精确查询；针对 Clearcoat、各向异性、薄膜等材质按各自真实波瓣法线与粗糙度分别求值或按需分派，不拿单一基础粗糙度一刀切。
- **实体玻璃与多界面折射**：基于 `PBRT-v4 / Mitsuba 3` 精确实现双界面进出 Snell 折射、精确电介质 Fresnel、全内反射（TIR）、粗糙 GGX BTDF 与真实传播距离 Beer-Lambert 吸收，复用同一世界几何查询，仅对含折射像素稀疏触发。
- **稀疏事件驱动焦散**：参考 `SMS` 及其时空路径复用思想，仅由真实高能反射/折射会聚事件稀疏驱动（在核心帧预算内量力而行，严禁全屏执行高成本牛顿流形迭代）。
- **按瓦片稀疏透明分层**：拒绝 1080p 全屏固定 4 层（`63.3–126.6 MiB`）与无界链表；仅对存在透明几何的活跃瓦片按真实层数分配与排序合成，区分薄混合透明与实体折射，层数超限时受控有序透射合成不静默丢光，彻底淘汰独立 `R5History`。
- **参与介质双向耦合**：保留高效 Froxel / LUT 积分（`Bruneton` + `Frostbite`），直接消费统一光源表、阴影与方向性世界辐射（禁止将表面漫反射辐照度直接冒充各向异性体积入射光）。

### 3.3 自适应 GPU 执行体系、Core-8 布局纪律与时域重建
- **自适应混合执行模型**：相干连续计算采用 **Kernel Fusion**（寄存器内直传，省显存往返）；稀疏高复杂度材质/光学事件采用 **Tile / Work Classification**（`AMD Classifier` 思路，空瓦片 0 派发）；局部邻域查询采用 **Workgroup Shared Memory 协同复用**；仅对高分歧长路径使用紧凑 **Wavefront** 阶段划分（严禁照搬依赖跨工作组全局同步、裸指针或 64 位原子的非标实现）。
- **Core-8 槽位纪律**：通过消除 `3-buffer` 动态叠层、源头结构体紧凑打包、优先使用采样/存储纹理承载光学场产物、以及合理切分“纯几何求交阶段”与“表面着色/缓存更新阶段”，确保所有最终 WGSL 管线经 `RuntimePipelineAudit` 实测严格 `≤ 8` storage buffers。
- **共享事实时空重建**：演进 `NativeTaaRuntime`（吸收 `NRD` 命中距离与虚拟运动引导滤波、`SVGF` 方差引导、`FSR2` 显露与活性掩码、`Bevy Solari` 净收益取舍），所有信号共享相机、实例身份与运动事实，但漫反射 GI、镜面反射（虚拟命中重投影）、折射背景、光源水塘与体积介质各自采用适配自身有效性的重建逻辑，绝不靠过度历史模糊掩盖物理错误。

---

## 4. 第三阶段连续攻坚工作线（`3.0 → 3.5`）与硬性验收标准

不拆碎为僵化形式主义小卡，按 6 条连续工作线推进（**`3.4 GPU 全域联合优化` 从 `3.1` 起全程同步并行**）：

| 工作线 | 核心攻坚任务与交付目标 |
| --- | --- |
| **`3.0` 第二阶段交接与基线冻结** | 确认阶段二封版提交（`f83563962`）与可复核基线；复核六大物理合同真实生产消费者；基于固化诊断工具剖析当前临时光传输的射线工作量、BVH 遍历节点/访存成本及独立 Cycles 全分量参考对齐状态（不重复无意义全仓审计） |
| **`3.1` 公共空间查询与光学原语攻坚** | **成熟移植与底座提效优先**：① 迁入 `AMD FidelityFX SSSR` 核心 Hi-Z 屏幕空间遍历与可信命中分类原语；② 盘活并统一 `GiHitMaterial` + `encodeInlineCore8ShadeGroup` 为 L2 二次命中真实贴图材质求值、采样与 PDF 原语（0 额外 storage buffer）；③ 完成动态几何局部 BLAS Refit / TLAS 增量更新并入统一 4-buffer `CWBVH-8`（淘汰 `3-buffer` 动态叠层，释放 Core-8 槽位）及光线相干性优化；④ 实测验证基于 VG 簇层次的多尺度保守空间跳空净收益 |
| **`3.2` 核心统一光传输算法突破** | **最高优先级数量级攻坚**：围绕“稀疏表面辐射复用（`GIBS/Webgiya/Kajiya/SHaRC`）”、“多尺度空间-方向级联（`Chandra`）”、“两层蒙特卡洛残差积分（`Two-Level MC`）”与“跨模块样本复用（`Persistent Reservoirs`）”开展最小原型实机证伪竞争（硬门槛：证伪无净收益方案即刻淘汰，禁止叠加双套大缓存）；胜出机制正式替换临时零弹次暴力核，达成真实多次反弹间接光与数量级耗时下降 |
| **`3.3` 完整光学效果全域融合** | 在统一核心光传输之上闭合：直接光与阴影采样共享（按场景复杂度自适应确定性积分 / Clustered / Lightcuts / Reservoir）、多层宽瓣与高频镜面反射（Coat/各向异性）、实体玻璃双界面折射与吸收、按瓦片稀疏透明分层（淘汰 `R5History`）、受控事件焦散、以及大气/体积雾与世界辐射的双向耦合；彻底删除一切临时零弹次基线代码 |
| **`3.4` GPU 全域联合极限优化** | **全程贯穿 `3.1–3.3`**：基于硬件 Timestamp、Nsight 硬件性能计数器（DRAM 带宽、SM 占用率、寄存器压力、Warp Stall/分歧）与 Perfetto `gpu.dawn` 提交间隙追踪，联合削减非 GI 主骨架（从 `8.40–10.65 ms` 下压）与光传输 Pass 数量、中间纹理物化、冷启动 PSO 编译及流送动态长尾 |
| **`3.5` 完整产品真实验收** | 以唯一生产链在真实复杂静态+动态场景集上完成同品质物理参考、P50/P95/P99 整帧 GPU 耗时、显存峰值与首个完整光学帧总验收 |

### 第三阶段硬性验收挑战标准
- **整帧性能挑战**：GTX 1650 Ti 4GB 原生 `1920×1080 DPR 1`（严禁降分辨率上采样冒充），`sponza` 完整多弹次统一光传输整帧 GPU 耗时挑战 **`≤ 12.4 ms`**，同时完整汇报 `lone-monk`、`classroom`、`barcelona` 及动态场景的 P50 / P95 / P99 与硬件瓶颈剖析。
- **物理与动态品质挑战**：严格同场景、同相机、同曝光独立 Cycles 全分量参考下，静态挑战 **`FLIP ≤ 0.05`**，动态序列挑战 **`JOD ≥ 9.5`**（响应相机急转、新显露、物体变形运动与光源突变，零穿墙漏光、零双倍直接光、零陈旧残影）。
- **光学与几何完备度**：必须同时覆盖复杂室内多次反弹 GI、动态光源/动态遮挡、高密度流式 VG 与缺页处理、光滑镜面/清漆/各向异性、Alpha 薄几何与动态风吹植被、实体玻璃粗糙/光滑双界面折射与稀疏透明层、参与介质散射耦合。
- **通用能力与架构精简度**：通用基础主路径严格满足 WebGPU Core **`≤ 8`** storage buffers/stage（`RuntimePipelineAudit` 当帧执行实测），零平行世界、零无界固定巨型缓存。

---

## 5. 第二阶段正式封版状态与 GTX 1650 Ti Core-8 实机基线（`S0 → S4` 已准出）

> **封版状态（`f83563962`）**：第二阶段唯一生产骨架（`S0 → S4` 深度统一收口 + 4 项终极物理/生产契约微收口）已全部闭环并通过 GTX 1650 Ti 4GB 严格 Core-8 实机复验（较阶段一 `f41b5b1aa` 净削减 **> 18,000 LOC**），正式作为第三阶段 `3.0` 的唯一干净起点。
>
> **仓库内可复核验收脚本与实机基线摘要**：
> - 四大旗舰场景验收：[tools/diagnostics/verify-stage2-flagship-scenes.mjs](../tools/diagnostics/verify-stage2-flagship-scenes.mjs)
> - 标准 `loadModel` 动态贴图 GLB 验收：[tools/diagnostics/verify-stage2-dynamic-loadmodel.mjs](../tools/diagnostics/verify-stage2-dynamic-loadmodel.mjs)
> - Core-8 原语 GPU Oracle：[engine/tests/oracle/stage2-s1-s2-core8-gpu.mjs](../engine/tests/oracle/stage2-s1-s2-core8-gpu.mjs)
> - 实机基线摘要 JSON：[tools/diagnostics/baselines/stage2-gtx1650ti-core8-baseline.json](../tools/diagnostics/baselines/stage2-gtx1650ti-core8-baseline.json)

| 场景（原生分辨率，GTX 1650 Ti Core-8） | 已准备 / 当帧执行管线 (`prepared / executed`) · 峰值 Storage (`obs / exec`) · 静态无 Fragment UAV | 阶段二整帧 GPU P50 / P95 | **其余主骨架 P50（`3.4` 协同压降起点）** | **临时暴力 0 弹追踪 P50（`3.2` 数量级替换靶心）** | 引擎记账显存 / 系统峰值显存 | 实机状态 |
| --- | --- | --- | --- | --- | --- | --- |
| **`sponza`** (`1920×1080`) | `31 / 14` · **`6 / 5 ≤ 8`** · `true` | 119.57 / 127.22 ms | **9.36 ms** | 110.22 ms（修复 `RT1.a` 平方粗糙度后真实追踪镜面射线） | **439.56 MiB** / **1406 MiB** | **PASS** · 222 帧 · 0 错 · 0 NaN/Inf |
| **`lone-monk`** (`1440×1080`) | `27 / 10` · **`6 / 5 ≤ 8`** · `true` | 165.57 / 172.18 ms | **8.40 ms** | 157.17 ms | **610.95 MiB** / **1457 MiB** | **PASS** · 180 帧 · 0 错 · 拱顶假天光清零 |
| **`classroom`** (`1920×1080`) | `57 / 20` · **`8 / 8 ≤ 8`** · `true` | 58.47 / 72.59 ms | **9.02 ms** | 49.46 ms | **581.65 MiB** / **1328 MiB** | **PASS** · 238 帧 · 0 错 · 玻璃窗连续穿透无漏光 |
| **`barcelona`** (`1280×720`) | `46 / 14` · **`6 / 5 ≤ 8`** · `true` | 135.57 / 140.56 ms | **10.65 ms** | 124.92 ms | **440.90 MiB** / **1139 MiB** | **PASS** · 181 帧 · 0 错 · 命中距离与可见性分离 |
| **`loadModel` 动态贴图 GLB** (`640×480`) | `30 / 13` · **`7 / 7 ≤ 8`** · `true` | 16 帧骨骼 + Morph `"weights"` 连续动画 | — | 含动态三角叠层命中 | 移除实例后 **0 B 泄漏** | **PASS（13/13 项）** · Albedo/Normal/ORM/阴影/速度全闭环 |

> *注：Early-Z 合规在 `RuntimePipelineAudit` 中明确标注为静态结构保障（深度写入主光栅布局 `0` 可写 storage binding 且 WGSL `0` `var<storage, read_write>` UAV）；硬件级 Early-Z 剔除效率计数器验证在 `3.4` 借助外部 Nsight Graphics 执行。*

---

## 6. 稳定规范与审计索引

- 最高工程纪律与产品目标：[AGENTS.md](../AGENTS.md) · [PRODUCT.md](PRODUCT.md)
- 第一阶段全引擎深度审计总表：[STAGE1_ENGINE_AUDIT.md](STAGE1_ENGINE_AUDIT.md)
- WebGPU 能力边界与可移植合同：[WEBGPU.md](WEBGPU.md)
- 稳定资产与 ABI 规范：[specs/README.md](specs/README.md)
- 成熟算法移植与来源账本：[porting/README.md](porting/README.md)
- 按需诊断与物理标定工具链：[tools/diagnostics/README.md](../tools/diagnostics/README.md)
