# EEngine 全引擎架构总纲：三层唯一骨架、六大物理合同与第三阶段算法革命

> **文档地位**：全引擎唯一现行施工架构依据（取代 `docs/archive/` 下的历史实验母稿）。一切架构、算法与代码去留裁决，均以 [产品目标](PRODUCT.md)、[WebGPU 能力约束](WEBGPU.md)、[第一阶段全引擎审计](STAGE1_ENGINE_AUDIT.md) 及目标硬件（GTX 1650 Ti 4GB）真实生产实测证据为准。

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

> **挑战基准口径（非能力封顶）**：以 **GTX 1650 Ti 4GB** 等无硬件 RT 的通用 WebGPU Core 设备（`maxStorageBuffersPerShaderStage = 8` Core 下限）、原生 **1920×1080 DPR 1** 作为现实硬骨头挑战基准；历史中庭 `12.4 ms`、对独立物理参考静态 `FLIP ≤ 0.05`、动态 `JOD ≥ 9.5` 为可证伪挑战线，绝非性能上限或降质理由。设备特化共享同一物理语义，在保住通用 Core-8 原生兼容底座的同时，允许合法利用更高硬件能力逼近实际设备物理极限。

### 0.2 大一统核心铁律
1. **统一物理与数据事实，不强制同一种计算形式**：全引擎对几何、实例变换、动态形变、材质参数、光源、参与介质和动态失效各仅维护 **1 份权威事实**；不同光学频率（漫反射、粗糙反射、镜面、折射、介质）允许采用高度专业化的 GPU 内核求解，严禁塞入低效巨型 Uber-Shader，也严禁把旧上帝类拆成六个新的大 Manager。
2. **三态传输铁律（严禁“未知 / 截断 = 天空 / 黑 / 固定比例补偿”）**：所有几何、遮挡或辐射查询必须严格遵循三态物理协议：
   - `RESOLVED`：真实命中不透明表面/光源，或**确认穿出场景包围域**真实逃逸至天空环境；
   - `TRANSPARENT(T)`：穿越真实透射/Alpha/介质界面并完成必要的后方遮挡连续追踪验证，携带精确入射角 Fresnel 与 Beer-Lambert 物理光谱透射率 $T$（未确认透明物后方无不透明遮挡并穿出场景根包围盒前，严禁提前判定为天空逃逸）；
   - `UNRESOLVED`：资源未驻留、超过透明穿透步数上限、射程在场景域内截断或超出近似结构表达能力——必须如实标记未决并触发精确查询/驻留反馈或受控保守处理，**严禁当作 100% 室外天空漏光，严禁拍脑袋给 `0.3× / 0.5 / 0.72` 等经验魔数**。
3. **原生 Core-8 紧凑 ABI，源头消灭二次镜像**：场景几何、实例、材质、光源与空间加速元数据自生产源头按 `≤ 8` storage buffers 布局组织，禁止发布后再分配第二块镜像缓冲整包 `copyBufferToBuffer`。
4. **按真实需求生成工作，以实测净 GPU 成本裁决执行组织**：
   - 无透明物零透明 Pass/缓冲，无形变物零形变 Pass/缓冲，无复杂光学瓣不执行复杂闭包，局部动态变化只更新受影响区域；
   - **反教条队列原则**：不强制所有算法套用 Wavefront / Queue / Compaction；当队列创建、扫描、压紧与数据搬运开销高于直接特化计算时，一切以目标 GPU 实测整帧净毫秒数裁决融合或拆分。

---

## 1. 三层唯一生产骨架与六大物理合同（Three-Layer Skeleton + Six Contracts）

```mermaid
flowchart TB
  subgraph L1["第一层：唯一权威物理世界与资源底座（Authoritative GPU World）"]
    W["Asset / Cook (OEGPACK 7 / loadModel GLB) → GpuWorld（唯一实例/身份/材质/光源/动态形变/发布代际）"]
    R["VG Meshlet Residency · VT Page Residency · SharedTraversalWorkspace（串行视图物理复用）"]
  end

  subgraph L2["第二层：共享物理查询与表面求值原语（Shared Physical Primitives）"]
    Q1["SpatialQueryPrimitives\n单份 Core-8 几何与空间结构：屏幕近场查询 + 世界粗细求交 + 严格三态与多层透明穿透验证"]
    Q2["SurfaceInteraction & Consumer-Specialized OpenPBR 1.1\n同一材质事实与物理数学，按主表面 / 阴影 / GI 命中 / 镜面玻璃需求特化求值"]
    Q3["LightAndMediumPrimitives & PrimaryVisibilityAndFeedback\n统一光源采样/直接可见性 · 唯一参与介质段积分 · 静态结构无 Fragment UAV 保 Early-Z"]
  end

  subgraph L3["第三层：需求驱动的光传输求解与成像生产者（Demand-Driven Producers）"]
    P1["主可见性 & Post-Vis VT反馈"]
    P2["直接光影（CSM/VSM + 采样复用）"]
    P3["普通光传输（漫反射 GI + 宽瓣反射）"]
    P4["高频镜面 & 实体玻璃折射"]
    P5["稀疏透明层 & 耦合参与介质"]
    P6["统一运动/身份驱动的时空重建 & HDR 成像"]
  end

  H["横向共享基础设施：WebGpuDevicePlan (Core-8) · FrameGraph · PreparedPipeline · RuntimePipelineAudit · ResourceAccounting"]

  L1 --> L2 --> L3
  H -.支撑.-> L1
  H -.支撑.-> L2
  H -.支撑.-> L3
```

### 六大物理合同（现役封版基线与阶段三/四演进边界）

| 合同 | 核心职责与唯一事实边界 | 硬不变量（区分已封版基线与阶段三/四收敛指标） |
| --- | --- | --- |
| **1. World Contract** | `Scene` → `GpuWorld` 统一驱动每帧材质准备、实例增量 Patch、光源更新、标准 `loadModel` / `ModelInstance` 动态形变自动挂载同步、空间查询生命周期与场景销毁释放 | **已封版**：Loader 零长期 GPU 资源，删除测试双轨材质/光源表、`GpuAssetStore`、V4 解码链与 `InternalAuthored*` 后门；单一发布代际驱动下游增量更新，移除实例后 0 B 泄漏 |
| **2. Geometry Contract** | 单一 `OEGPACK 7` VG 驻留池 + 统一 `DeformationComputePass`（Skinning / Morph `"weights"` / Wind，64 B/48 B 顶点含 `UV0` 与切线）+ 串行复用 `SharedTraversalWorkspace` + Core-8 空间查询 | **已封版**：主视图与阴影视图串行复用遍历工作区（闲置 `#swSurviving` 严格 `0 B`），主光栅无 Fragment UAV 静态结构保障 Early-Z，原地零镜像 `CoreMeta`<br>**阶段三深化**：VG 层级簇与空间加速结构跨模块深度共享、高面数动态几何局部增量 TLAS/BLAS 更新 |
| **3. Surface Contract** | 统一 `SurfaceInteraction`（`oct16` 高精度法线、显式 IOR 电介质 `F0`、Kulla-Conty 多重散射能量守恒、Coat/Sheen 基底衰减、`RT1.a` 平方粗糙度规范编解码）+ **按消费者特化求值** | **核心原则**：同一材质事实（普通 VG 与动态形变几何共享一致 OpenPBR 表面编码与 `StandardMaterial` 贴图采样），不同消费者按需特化——主表面求值完整可见闭包，阴影仅求取必要 Alpha/透射，GI 二次命中恢复吸收/反射与出射辐射，镜面/玻璃求取高频 BRDF/BTDF |
| **4. Light Contract** | 唯一 `LightDatabase` + 统一光源辐射度、采样 PDF、几何衰减与直接光可见性契约 | **核心原则**：主表面、GI 源表面、反射与参与介质共享同一光源事实；保留高效硬件光栅阴影（CSM / Local VSM），与近场精确空间查询、透明光谱透射阴影统一于同一可见性语义（不盲目废除光栅阴影） |
| **5. Transport Contract** | 永久多通道传输契约（**漫反射入射辐照度与天光可见性、镜面入射辐射度、有限米制几何命中距离 `≥ 0` / `-1` 无命中、无量纲镜面方向可见性 `[0,1]`、三态比例严格分离**，严禁拿 `hitDistance / 65000` 充当可见性或将天空哨兵混入米制距离双边插值）+ 唯一 `evaluate_medium_segment` | **已封版**：正式 `UnifiedTransportProduct` 契约与多层透明连续穿透三态原语，Pass 2B 零额外 storage buffer 消费<br>**阶段三主战场**：在保持下游消费契约稳定的前提下，用多尺度高复用光传输求解器替换阶段二临时暴力光线基线 |
| **6. Frame Contract** | 声明式 `FrameGraph` + 真实运行时管线内省 `RuntimePipelineAudit`（严格区分 `preparedPipelineCount` 与 `executedInLastFrameCount`）+ 统一运动矢量/表面身份驱动的时空重建与成像 | **已封版**：零双轨混跑、零编码器猴补丁、运行时动态校验每阶段 `storageBuffers ≤ 8` 与主光栅静态无 Fragment UAV<br>**阶段三/四持续收敛**：随透明（`R5History` 淘汰）与时域重建模块升级，将 `RendererCore` 与 `SceneFrameGraph` 持续瘦身为极薄声明式组合层 |

---

## 2. 传统光影效果的统一物理归属（推翻效果拼接，保留高效硬件/屏幕算子）

从渲染方程出发：
$$L_o(x,\omega_o) = L_e(x,\omega_o) + \int_{\Omega} f_s(x,\omega_i,\omega_o)\,L_i(x,\omega_i)\,|\mathbf{n}\cdot\omega_i|\,\mathrm{d}\omega_i$$

EEngine 彻底取消传统延迟渲染器“各算各的遮挡和反射、最后靠经验乘子糊在一起”的独立效果系统，按真实物理贡献与 GPU 净成本重新归位：

| 传统独立效果 | EEngine 统一物理归属与执行策略 |
| --- | --- |
| **SSAO / GTAO / VBAO** | **永久取消独立全局暗化系统**（已物理切除 VBAO，杜绝与真实间接光双重压暗）。大尺度与近场几何遮挡由统一入射辐射积分自然形成；廉价屏幕空间深度遮挡仅在实测净收益成立时作为局部近场查询算子；材质 AO 仅表达几何未解析的微结构遮蔽且严禁重复计入 |
| **CSM / VSM / Contact Shadows** | **保留高效光栅阴影算法，统一直接光可见性语义**。太阳大范围阴影与局部阴影继续发挥光栅/虚拟阴影贴图的硬件吞吐优势，与近场接触精确空间查询、面光源软阴影积分、玻璃彩色透射阴影共同实现同一光源可见性契约 |
| **SSR / SSSR / SSGI** | **取消独立反射/屏幕 GI 效果体系与配置层，保留高效屏幕空间层次追踪能力**。屏幕空间 HZB 光线步进作为统一光传输体系**最廉价的第一级查询原语**：屏幕内可信命中直接复用已有表面辐射；屏幕外、背面或遮挡未决（`UNRESOLVED`）无缝移交世界空间查询 |
| **漫反射 GI / Probe GI** | **归入普通光传输求解域**。针对宽瓣低频特性最大化空间、时间、方向与表面间的光学相关性复用，绝不让普通漫反射承担镜面级逐像素独立追踪成本 |
| **光追镜面反射** | **归入高频方向性光传输**。按粗糙度与投影立体角自适应分流：宽瓣粗糙反射与 GI 共享辐射信息，窄瓣光滑镜面走屏幕首级查询 + 世界精确几何求交并输出真实反射虚拟运动向量 |
| **实体玻璃折射与焦散** | **归入统一光学界面传输**。依据真实入界/出界几何法线、IOR、精确 Fresnel、全反射（TIR）与真实介质路径长度 Beer-Lambert 吸收求解，按实际复杂光路需求稀疏触发 |
| **半透明与复杂光学层** | **稀疏按需层管理**。严格区分 Alpha Cutout 覆盖率、混合薄半透明与物理折射透射；无透明物体时 `0 B / 0 Pass`，有透明物体时仅对含透明像素区域稀疏分配有界资源（严禁全屏固定多层百兆显存膨胀） |
| **体积雾 / 云 / 大气** | **统一光源与参与介质散射积分**。共享唯一光源表、阴影遮挡与合法方向性世界辐射信息，统一积分消光透射与内散射，严禁把二维表面 GI 值直接贴作三维体积光照 |
| **Denoiser / TAA** | **统一动态事实，按信号专业化时空重建**。全域共享真实运动矢量、实例/表面几何身份与历史失效范围；时域滤波仅用于复用合法历史信号，绝不充当掩盖漏光、过期阴影或物理错误的遮羞布 |

---

## 3. 第三阶段总纲：核心渲染算法突破与全局计算效率革命

### 3.1 核心算术矛盾：光传输数量级降本 + 全帧骨架协同攻坚
阶段二封版实机基线已经彻底暴露出第三阶段必须同时打赢的两场硬仗：
1. **光传输计算复杂度的数量级突破（头号主战场）**：在修复 `RT1.a = sqrt(roughness)` 线性粗糙度还原与透明多层连续穿透验证后，阶段二无缓存、无粗加速的诚实软件光线追踪基线在 `lone-monk`（1440×1080）上耗时 **`157.17 ms`**、`sponza`（1920×1080）耗时 **`110.22 ms`**（占整帧 92%–95%）。第三阶段必须从根本上把“每像素大量独立昂贵软件光线查询”转化为**“源侧出射辐射跨模块共享 + 自适应多尺度空间查询 + 屏幕/世界残差互补 + 时空有效样本复用”**，在计入全部缓存构建、更新、查询与重建总成本且真实多弹次物理画质达标的前提下，将光传输整体压入 **`3.6 – 4.8 ms`** 挑战区间（~25–35× 净效率跨越）。
2. **非 GI 渲染骨架同步提效（不可忽视的硬约束）**：当前除光传输外的其余主骨架耗时稳定在 **`8.40 – 10.65 ms`**（1080p `sponza` `9.36 ms`、`classroom` `9.02 ms`、1440×1080 `lone-monk` `8.40 ms`、720p `barcelona` `10.65 ms`），距离原生 1080p **`≤ 12.4 ms`** 历史挑战预算仅剩 **`1.7 – 4.0 ms`** 余量。因此第三阶段绝不能只做 GI，必须同步对主可见性、材质求值、直接光采样、透明与时域重建进行全帧访存、带宽、分歧与 Pass 屏障瘦身。

#### GTX 1650 Ti 4GB（原生 1920×1080 DPR 1）全帧挑战预算（待实测证伪/证实）

| 逻辑阶段 | 阶段一旧链 (`sponza` / `lone-monk`) | 阶段二唯一骨架封版基线 (`sponza` / `lone-monk`) | 阶段三/四挑战预算（1080p 原生） | 核心降本杠杆（不降物理品质） |
| --- | --- | --- | --- | --- |
| L1：`GpuWorld` 增量更新 + 动态形变 | 0.15 / 0.25 ms | 已纳入主骨架（静态 0 形变开销） | **0.2 – 0.4 ms** | 仅脏实例增量上传与局部空间结构更新 |
| L2/L3：主可见性 + HZB + Post-Vis VT 反馈 | 3.98 / 6.34 ms | 主骨架合计 **9.36 ms** (`sponza`) / **8.40 ms** (`lone-monk`) / **9.02 ms** (`classroom`) | **1.6 – 2.2 ms** | 保持 0 Fragment UAV Early-Z、压减冗余裁剪/路由屏障 |
| L2/L3：表面材质特化求值 | 0.60 / 0.70 ms | 见上（含 Split-MRT + 稀疏闭包） | **0.5 – 0.8 ms** | 按实际消费者与可见光学瓣特化，消除无效闭包读写 |
| L3：直接光与统一阴影可见性 | 3.03 / 1.78 ms | 见上（含共享遍历池 VSM/CSM） | **1.4 – 2.0 ms** | 静态阴影瓦片缓存 + 多光源按场景复杂度自适应采样/聚类 |
| L3：统一光传输（GI + 反射 + 折射 + 透明 + 介质） | 5.12 / 10.17 ms（严重漏光/物理错误） | 临时暴力基线 `110.22 / 157.17 ms`（0 弹诚实基线） | **3.6 – 4.8 ms** | **阶段三核心突破**：多尺度表示 + 源辐射跨域复用 + 屏幕首级查询 + 按需精确求交 |
| L3：专业化时空重建 + HDR 成像 | 1.90 / 1.59 ms | 已纳入主骨架 | **1.2 – 1.6 ms** | 共享运动/身份有效性，消除多套滤波器重复全屏读写 |
| **整帧 GPU P50 合计 / 显存控制线** | 15.33 / 20.83 ms · 507–690 MiB | 主骨架 `8.40–10.65 ms` · **440–611 MiB**（系统 `1.14–1.46 GiB`） | **8.5 – 11.8 ms（挑战 ≤ 12.4 ms）** · **记账 ≤ 540 MiB** | 在 4 GB 显卡上保住 > 2.4 GiB 系统安全余量并达成高品质实时帧率 |

### 3.2 开放算法竞争方向（不预设强制绑定答案，以实测物理品质与净成本决胜）

> **明确声明**：**Sparse Brick SDF、Surfel、Mesh Card、ReSTIR、K-Buffer 等一切具体空间加速结构、辐射缓存或重采样机制，均为第三阶段开放竞争的候选方案，而非预设强制绑定答案**。所有候选方案均在 `L1/L2` 统一底座与 `UnifiedTransportProduct` 契约之上自由竞争、组合或淘汰；严禁在未经最小独立原型与目标硬件微基准证伪前，将某一种缓存或场结构写死为永久包袱。

| 核心攻坚域 | 开放竞争的技术假设与候选路线（非预设绑定答案） | 物理与硬件裁决红线 |
| --- | --- | --- |
| **1. 高密度几何与多尺度空间查询** | • 复用现有 VG 多级 Cluster / LOD 层次直接加速粗细级光学遮挡与表面表达<br>• 有界 LRU 稀疏距离场 / 体素块空域跳过（候选如 Sparse Brick SDF / 层次占空网格）<br>• CWBVH-8 遍历布局、栈压缩、线程方向一致性排序与动态几何局部增量更新<br>• 屏幕空间 HZB 层次步进作为第一级低成本近场查询 | 显存严格有界（永不重演固定哈希表溢出崩溃）；粗级未知或薄壁欠采样区必须诚实返回 `UNRESOLVED` 移交精确级；由每秒有效光线查询净吞吐与带宽裁决 |
| **2. 漫反射 GI 与源侧辐射共享** | • 稀疏表面辐射缓存（候选如 Sparse Surfel / Mesh Card / Surface Radiance Cache）：一次求值受光表面出射辐射，跨漫反射 GI、宽瓣反射与参与介质共享<br>• 自适应空间辐射场 / 层次化光交换：按空间梯度分配表达粒度，合并相似远场光学作用<br>• 自适应 Final Gather / 残差积分 / ReSTIR-GRIS 路径重采样复用：仅对廉价近似未覆盖的残差投入精确射线 | 严禁退回“效果不好就盲目堆探针密度、扩固定大缓存、乘经验常数”的老路；必须天然具备真实多弹次能量回弹、接触遮挡与动态光源/移动物体及时响应 |
| **3. 直接光照扩展采样** | • 少灯场景：零额外开销的确定性精确积分<br>• 多局部光 / 复杂面光源场景：竞争 3D Clustered/Tiled 重要性采样 vs. 时空 ReSTIR DI + 阴影可见性验证 | 绝不允许因为相邻像素选了同一盏灯就跳过真实几何遮挡验证；所有光源事实与 GI 二次表面照明完全共享 |
| **4. 镜面反射、实体玻璃与稀疏透明** | • 粗糙度与立体角自适应分流（屏幕 HZB 首查 → 共享世界辐射场 → 精确几何光线）<br>• 实体玻璃双界面折射/全反射/真实距离吸收按活跃光学瓦片稀疏派发<br>• 薄半透明：竞争按瓦片稀疏有界层排序 / 稀疏 K-Buffer vs. 自适应深度分层（彻底淘汰 `R5History`） | 1080p 全屏固定 4 层（`63–127 MiB`）严禁采用，透明缓冲必须随实际透明覆盖率稀疏分配（无透明 `0 B`，常规场景 `≤ 32–48 MiB`） |

### 3.3 算法研发与移植纪律
1. **成熟算法移植改造为主，针对 EEngine 自主创新为辅**：深入研究公开成熟渲染内核及兼容许可源码，结合 EEngine 的 VG 层级几何、Core-8 限制与单队列特征深度改造；不重复闭门造车发明已知基础算子，也不照搬上游缺陷或引入无许可代码。
2. **最小独立原型先行证伪**：重大算法假设（如新的表面辐射表达或粗加速结构）必须先用最小独立 GPU 实验验证物理收敛性与毫秒级净收益潜能；失败方案果断淘汰，胜出方案正式合入唯一生产链并同步彻底删除被替换的旧基线代码。

### 3.4 第三阶段六步施工顺序与完成准出标准

1. **步骤一：物理基础闭合与可信参考标定** —— 第二阶段唯一生产骨架与 4 项终极契约微收口已正式封版；建立四大代表场景独立 Cycles 全分量 AOV 可信对标基线。
2. **步骤二：普通光传输核心算法突破（最核心战役）** —— 攻坚漫反射 GI 与宽瓣粗糙反射的多尺度表示、源辐射共享、采样复用与时空滤波，实现相对 `110–157 ms` 暴力基线的数量级降本与真实多弹次间接光回弹。
3. **步骤三：高频几何与复杂光路协同** —— 打通光滑镜面精确反射（屏幕 HZB + 世界精确接力 + 反射虚拟运动向量）、动态高密度几何局部增量空间更新与实体玻璃双界面折射/吸收。
4. **步骤四：完整光学功能统一接入** —— 完成稀疏有界半透明层（淘汰独立 `R5History`）、复杂多层 OpenPBR 材质闭包及参与介质/大气与世界方向辐射的双向耦合。
5. **步骤五：时空复用与全帧 GPU 极限效率攻坚** —— 基于硬件时间戳与 GPU Profiling（访存带宽、寄存器/占用率、线程分歧、Pass 屏障），联合压降主可见性、材质、直接光、光传输与时域重建全帧净成本。
6. **步骤六：唯一生产链集中替换与真实验收** —— 彻底删除临时暴力光线基线及一切过渡代码，在 GTX 1650 Ti 原生分辨率下对静态与复杂动态场景完成独立物理参考（`FLIP / JOD`）、显存峰值与 P50/P95 帧耗总验收（随后移交第四阶段跨设备大规模极限打磨）。

---

## 4. 第二阶段正式封版状态与 GTX 1650 Ti Core-8 实机基线（S0 → S4 已准出）

> **封版状态**：第二阶段唯一生产骨架（`S0 → S4` 深度统一收口 + 4 项终极物理/生产契约微收口）已全部闭环并通过 GTX 1650 Ti 4GB 严格 Core-8 实机复验（较阶段一 `f41b5b1aa` 净削减 **> 18,000 LOC**），现正式封版作为第三阶段核心算法攻坚的唯一干净底座。

### 4.1 已封版的唯一生产骨架（L1 / L2 / L3 真实源码接线）

| 层面 | 已落地的真实生产模块与唯一接线事实 | 实机与运行时内省证据 |
| --- | --- | --- |
| **L1 唯一权威世界底座** | `GpuWorld`（`engine/src/world/GpuWorld.ts`）通过 `prepareSceneFrame()` / `releaseScene()` 统一持有并驱动每场景 `WorldSceneQuery`、`UnifiedTransportPass`、GPU 动态形变及 `GpuRenderWorld` / `LightDatabase` / `SharedTraversalWorkspace` 帧发布；已物理删除 `GpuAssetStore`、V4 解码链、`VsmCapabilities`、7 个 `InternalAuthored*`、双轨测试表 `publishMaterialAndLightTables`、`PrimaryVisibilityPass`（`>= 9` 死链）及 11-binding `encodeInlineShadowGroup` | 全库 `git grep` 0 处双轨表、0 处 `>= 9` 绕行门禁、0 处额外回退 `CoreMeta` 镜像分配；四大旗舰场景均在严格 `maxStorageBuffersPerShaderStage === 8` 下 0 报错运行 |
| **L2 共享物理原语生产接管** | `engine/src/primitives/*` 四大模块均已真实接管生产 Shader/Pass：<br>• `SurfaceInteraction` → `deferred_surface_read.ts`、`lighting_brdf.ts`、`opaque_deferred_lighting.ts`、`DeformedGeometryPass.ts`<br>• `LightAndMediumPrimitives` → `light_attenuation.ts`、`height_fog.ts`、`native_transparency.ts`、`native_local_lighting.ts`、`opaque_deferred_lighting.ts`、`EnvironmentResolvePass.ts`<br>• `SpatialQueryPrimitives` → `UnifiedTransportPass.ts`、`SharedShadowVolumePass.ts`、`GiCore8AlphaTrace.ts`（含命中三角精确世界法线 `abs(dot(n, dir))` Fresnel 与最多 3 层透明连续穿透遮挡验证，彻底杜绝玻璃后方实心墙漏天光）<br>• `PrimaryVisibilityAndFeedback` → `NativePacketPipelines.ts`、`DeformedGeometryPass.ts`（主光栅 0 Fragment UAV 强校验） | 真实 GTX 1650 Ti GPU Oracle 全通（`postDestroyLiveBytes = 0`）；`oct16` 法线误差 `< 0.01°`；掠射角 `cos_theta` Fresnel 透射单调衰减已实机验证 |
| **L2→L3 永久光传输契约** | `UnifiedTransportPass` 确立 3 纹理 `UnifiedTransportProduct` 契约（Pass 2B 占 `0` 个额外 storage buffer）；统一调用 `deferred_decode_base_roughness` / `deferred_decode_specular_f0` 解码 `RT1`，将**镜面入射辐射度（`specularIncident.rgb`）、有限米制几何命中距离（`specularIncident.a >= 0`，无命中 `-1` 绝不参与双边距离混合）、镜面方向可见性 `[0, 1]`（`status.a`）**三个物理量严格分离（废除 `hitDistance / 65000` 充当可见性）；以 `cwbvh8_ray_aabb_exit_distance` 严格区分真实天空逃逸与场景域内截断 `UNRESOLVED` | `lone-monk` 拱顶 12 m 截断漏天光彻底消除（`vault-ceiling-left` `skyVisibility = 0.0, specularVisibility = 0.0`，命中 `2.877 m`）；`classroom` 门楣玻璃窗后方走廊实心墙零穿墙漏光 |
| **L1→L3 标准 `loadModel` 动态贴图闭环与管线执行内省** | 打通标准 `await loadModel(glb)` → `new ModelInstance(asset)` → `scene.add(instance)` → `instance.updateAnimation(dt)` 自动形变挂载、同步与卸载释放闭环；`DeformedGeometryPass` 支持 64 B/48 B 顶点 `UV0` + 切线空间 + `StandardMaterial` 贴图（Albedo/AlphaCutoff、Normal、ORM、Occlusion、Emissive，静态场景 `0 B / 0 Pass`）；`RuntimePipelineAudit.ts` 严格区分 `preparedPipelineCount`（已编译登记）与 `executedInLastFrameCount`（当帧实际绑定执行） | Early-Z 合规注明为**静态结构保障**（主光栅布局 `0` 可写 storage binding 且 WGSL `0` `var<storage, read_write>` UAV；硬件计数器实测需外部 Nsight Graphics）；`scene.remove(instance)` 后形变缓冲与贴图 `0` 泄漏 |

### 4.2 GTX 1650 Ti 4GB 严格 Core-8 封版实机基线账本

> 可复核验收脚本与精简结构化基线摘要已固化入仓（不含截图二进制）：
> - 四大旗舰场景验收：[tools/diagnostics/verify-stage2-flagship-scenes.mjs](../tools/diagnostics/verify-stage2-flagship-scenes.mjs)
> - 标准 `loadModel` 动态贴图 GLB 验收：[tools/diagnostics/verify-stage2-dynamic-loadmodel.mjs](../tools/diagnostics/verify-stage2-dynamic-loadmodel.mjs)
> - Core-8 原语 GPU Oracle：[engine/tests/oracle/stage2-s1-s2-core8-gpu.mjs](../engine/tests/oracle/stage2-s1-s2-core8-gpu.mjs)
> - 实机基线摘要 JSON：[tools/diagnostics/baselines/stage2-gtx1650ti-core8-baseline.json](../tools/diagnostics/baselines/stage2-gtx1650ti-core8-baseline.json)

| 场景（原生分辨率） | 已准备 / 当帧执行管线 (`prepared / executed`) · 峰值 Storage (`obs / exec`) · 静态无 Fragment UAV | 整帧 GPU P50 / P95 | **其余主骨架 P50（不含临时暴力追踪）** | 临时 `UnifiedTransportPass` P50（阶段三替换靶心） | 引擎记账显存 / 系统峰值显存 | 实机状态 |
| --- | --- | --- | --- | --- | --- | --- |
| **`sponza`** (`1920×1080`) | `31 / 14` · **`6 / 5 ≤ 8`** · `true` | 119.57 / 127.22 ms | **9.36 ms** | 110.22 ms（修复 `RT1.a` 平方粗糙度后真实追踪镜面射线） | **439.56 MiB** / **1406 MiB** | **PASS** · 222 帧 · 0 错 · 0 NaN/Inf |
| **`lone-monk`** (`1440×1080`) | `27 / 10` · **`6 / 5 ≤ 8`** · `true` | 165.57 / 172.18 ms | **8.40 ms** | 157.17 ms | **610.95 MiB** / **1457 MiB** | **PASS** · 180 帧 · 0 错 · 拱顶假天光清零 |
| **`classroom`** (`1920×1080`) | `57 / 20` · **`8 / 8 ≤ 8`** · `true` | 58.47 / 72.59 ms | **9.02 ms** | 49.46 ms | **581.65 MiB** / **1328 MiB** | **PASS** · 238 帧 · 0 错 · 玻璃窗连续穿透无漏光 |
| **`barcelona`** (`1280×720`) | `46 / 14` · **`6 / 5 ≤ 8`** · `true` | 135.57 / 140.56 ms | **10.65 ms** | 124.92 ms | **440.90 MiB** / **1139 MiB** | **PASS** · 181 帧 · 0 错 · 命中距离与可见性分离 |
| **`loadModel` 动态贴图 GLB** (`640×480`) | `30 / 13` · **`7 / 7 ≤ 8`** · `true` | 16 帧骨骼 + Morph `"weights"` 连续动画 | — | 含动态三角叠层命中 | 移除实例后 **0 B 泄漏** | **PASS（13/13 项）** · Albedo/Normal/ORM/阴影/速度全闭环 |

---

## 5. 稳定规范与审计索引

- 产品目标与口径：[PRODUCT.md](PRODUCT.md)
- 第一阶段全引擎深度审计与模块处置总表：[STAGE1_ENGINE_AUDIT.md](STAGE1_ENGINE_AUDIT.md)
- WebGPU 能力边界与可移植合同：[WEBGPU.md](WEBGPU.md)
- 稳定资产与 ABI 规范：[specs/README.md](specs/README.md)
- 成熟算法移植来源记录：[porting/README.md](porting/README.md)
- 按需诊断与物理标定工具链：[tools/diagnostics/README.md](../tools/diagnostics/README.md)
