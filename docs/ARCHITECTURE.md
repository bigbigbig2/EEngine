# EEngine v2 全引擎三层骨架、六大物理合同与施工顺序

> **文档地位**：唯一全引擎施工架构依据（取代历史实验堆叠稿；历史母稿保留在 `docs/archive/` 仅作追溯）。所有裁决均以 [产品目标](PRODUCT.md)、[WebGPU 能力约束](WEBGPU.md) 与 [第一阶段全引擎审计](STAGE1_ENGINE_AUDIT.md) 的真实源码及 GTX 1650 Ti 实测证据为准。

---

## 0. 设计宪法、物理铁律与硬件合同

### 0.1 唯一不可妥协目标
- **通用 WebGPU（Core Features & Limits）、GPU-First、现代 AAA 高品质实时渲染引擎**。
- **现实硬件挑战基准**：**NVIDIA GeForce GTX 1650 Ti 4GB**，原生 **1920×1080 DPR 1**，单逻辑 `GPUQueue`，严格遵守通用 WebGPU Core 下限（**每着色阶段 `maxStorageBuffersPerShaderStage = 8`**，无硬件 RT/RayQuery、无 Mesh/Task Shader、无 Bindless、无 GPU 指针、无通用 64 位原子）。
- **同时成立的最终挑战目标**：高密度动态几何、完整 OpenPBR 1.1 光学材质、真实物理一致光传输与动态稳定性（`sponza` 1080p 原生 `≤ 12.4 ms`、对独立物理参考静态 `FLIP ≤ 0.05`、动态 `JOD ≥ 9.5`、4 GB 显存安全可控）及极简清晰、正交可扩展的工程骨架。

### 0.2 大一统核心铁律
1. **统一物理事实，不强制单一求解器**：全引擎对几何、变换、动态变形、材质闭包、光源、参与介质和动态失效各仅保留 **1 份权威数据**；允许不同光学频率与场景复杂度采用可替换的最优专用算法，但所有算法必须共享同一事实底座与物理合同。
2. **严禁把旧上帝类拆成六个新的大 Manager 上帝类**：模块按真实数据所有权与 GPU Pass 边界划分；`Renderer` 只负责声明式组合，不囤积算法状态与缓冲。
3. **三态传输铁律（禁止“未知 = 天空 / 透明 / 固定比例补偿”）**：任何几何、遮挡或辐射查询必须明确返回三态结果：
   - `RESOLVED`：真实命中物理表面、光源或真实逃逸至边界环境；
   - `TRANSPARENT(T)`：命中经过真实透射/Alpha/介质衰减的光学界面，携带物理透射率 $T$；
   - `UNRESOLVED`：数据未驻留、越界或超出当前近似结构表达能力——必须上报未决信号以触发精确求交或按需补采，**严禁跳过当作天空、严禁乘固定 `0.3` 比例补偿、严禁在切比雪夫全部失败时强行兜底泄光**。
4. **原生 Core-8 合规，源头消除二次镜像**：场景几何、实例、材质与光源缓冲自发布起即打包为原生满足 `≤ 8` storage buffers 的紧凑只读 ABI，绝不允许为了迁就槽位上限而在发布后再做 `copyBufferToBuffer` 整包复制镜像（如旧 `GiSceneQuery` 的 `131 MiB` 双份 `CoreMeta` 镜像）。
5. **计算随有效信息与变化量付费**：静态几何与阴影按脏区增量更新，高频反射/折射与扩展材质仅对实际命中瓦片执行，关闭功能零常驻缓冲、零空 Pass、零 PSO 编译税。

---

## 1. 三层骨架与六大物理合同（Three-Layer Architecture + Six Contracts）

EEngine v2 采用**三层纵向分层 + 横向共享 GPU 基础设施**结构，由六份显式、算法无关的物理合同连接，严格避免阶段二骨架与阶段三具体算法硬耦合：

```mermaid
flowchart TB
  subgraph L1["第一层：唯一物理事实与资源底座（Unique Facts & Residency）"]
    W["Asset / Cook (OEGPACK 7) → GpuWorld（唯一实例/身份/材质/光源/发布代际）"]
    R["VG Meshlet Residency · VT Page Residency · Dynamic Deformation (Skin/Morph/Wind)"]
  end

  subgraph L2["第二层：算法无关共享物理查询与求值原语（Shared Physical Primitives）"]
    Q1["Geometry Intersection & Visibility\n单份 Core-8 源几何：ClosestHit / AnyHit / Alpha-Trans Coverage"]
    Q2["SurfaceInteraction & Material Evaluation\n由 VisBuffer 或射线交点一致重建几何/着色法线/UV 与唯一 OpenPBR 1.1 闭包"]
    Q3["Light Sampling & Visibility + Radiance & Medium Transport Contract\n统一光源采样/阴影可见性 · 三态传输结果 (RESOLVED / TRANSPARENT(T) / UNRESOLVED)"]
  end

  subgraph L3["第三层：按需渲染生产者（On-Demand Producers，可独立替换/演进）"]
    P1["主可见性 & VT反馈"]
    P2["直接光 & 阴影"]
    P3["漫反射 GI"]
    P4["镜面 / 清漆"]
    P5["折射 / 透明"]
    P6["介质 / 环境"]
    P7["时空重建 & 最终成像"]
  end

  H["横向共享基础设施：WebGpuDevicePlan · FrameGraph (DAG/瞬态别名) · PreparedPipeline · GpuBindGroupResourceCache · ResourceAccounting · SharedTraversalWorkspace"]

  L1 --> L2 --> L3
  H -.支撑.-> L1
  H -.支撑.-> L2
  H -.支撑.-> L3
```

### 六大物理合同（Six Orthogonal Contracts）

| 合同 | 职责边界 | 硬不变量与 WebGPU Core-8 要求 |
| --- | --- | --- |
| **1. World Contract** | `Scene` → 每帧只读增量 `WorldSnapshot` → 唯一权威 `GpuWorld`（实例变换、稳定实体身份、材质表、光源表、动态变形缓冲、发布代际 `publicationEpoch`） | Loader 零长期 GPU 资源；消灭 7+ CPU 镜像与每帧动画 GC；单一 `dirtyInstanceBounds` 与前帧位移表同时驱动速度、阴影脏区与缓存失效；删除 `GpuAssetStore`、`InternalAuthored*`、`CaptureOverrides/revert.*` 与 `RendererConfig` 隐式陷阱 |
| **2. Geometry Contract** | 单一 VG Meshlet 驻留池 + 统一 `DeformationComputePass`（Skinning/Morph/Wind 写动态顶点/簇包围盒）+ 1 套串行复用 `SharedTraversalWorkspace` + 单份原生 Core-8 只读几何 ABI | 主视图与全部阴影视图串行复用同一遍历工作区（消灭 4 套冗余阴影 `ViewGeometryExecution` 与 Spec B 空置 16 MiB `#swSurviving`）；单次高效主可见性光栅（消灭风动网格 4–7× 重复光栅）；GroundCover 与 OctahedralImpostor 纳入统一可见性/阴影契约；精确空间查询直读源几何 ABI，**0 额外场景镜像、每着色阶段 `≤ 8` storage buffers** |
| **3. Surface Contract** | 统一 `SurfaceInteraction`（由 `VisBuffer` 命中或空间射线交点以完全一致的数学重建位置、几何法线、着色法线、切线框、UV 与显式材质参数）+ 唯一能量守恒 OpenPBR 1.1 求值与多保真度投影原语 | 显式传递 `baseColor`、`metallic`、`roughness`、`ior/specular` 等真实物理参数（根除 4 处矛盾 `F0` 金属度启发式与 `oct8` / Slab 2 槽位碰撞）；**不强制预设全屏固定字节 G-Buffer**——凡能由 `VisBuffer` + 瓦片材质分类直算的字段不物化，按实际下游消费者的带宽需求反推最小必要中间纹理（若物化法线优先高精度 `rg16unorm` 2 通道 `oct16`，若物化自发光使用标准格式 `rg11b10ufloat`） |
| **4. Light Contract** | 唯一 `LightDatabase` + 唯一 3D Light Cluster Grid + 统一光源采样、PDF、阴影可见性查询接口（硬件 `textureSampleCompareLevel` 阴影图集 + 精确几何可见性射线合同） | 同一光源索引同时服务不透明、透明、参与介质与世界缓存重光照；根除 `oct8` 精确相等导致的曲面阴影归零 Bug；动/静脏瓦片分离使风动物体不再摧毁全图静态阴影；太阳阴影掩码按需使用 `r8unorm`（仅彩色透明投影存在时扩展） |
| **5. Transport Contract** | 统一辐射传输、光学反射/折射与参与介质的查询与三态返回协议（`RESOLVED` / `TRANSPARENT(T)` / `UNRESOLVED`），单份共享 `media_eval.wgsl` 介质评估内核 | 严格解耦“物理合同”与“具体近似算法”：所有 GI、高频反射、玻璃折射与参与介质模块必须共享同一几何/材质/光源/介质查询合同并实现双向耦合（云影/雾调制光传输，世界辐射馈入介质散射）；透明/玻璃禁止静默抛错拒渲，须有合法可演进的生产入口 |
| **6. Frame Contract** | 极薄 `Renderer` 组合器（`< 600 LOC`）+ `FrameGraph` 声明式 DAG + 统一 `PreparedPipeline` / `GpuBindGroupResourceCache` + 统一时空重建与最终成像合同 | 零双轨混跑、零编码器猴补丁（移除 `PipelineCompilationQueue` 拦截）、消除 `VsmCapabilities` Core-8 抛错与启动时编译死 PSO；时空重建合同支持主表面速度与反射虚拟运动向量双通路，废除 1:1 闲置 `resurrectBuffer`、`frozen_clamp` 与 24 帧陈旧复活 |

---

## 2. 阶段三候选算法解耦清单（非阶段二硬绑定）

以下具体算法均**不写死**进第二阶段底层合同，而作为第三阶段在同一 `L1/L2` 底座与冻结诊断标定流水线（`calibrate.mjs` + `perf capture`）下通过轻量 GPU 微基准与多场景实测竞争选型的可替换实现：

| 生产域 | 第三阶段候选竞争机制（可插拔替换，共享 L2 原语） | 明确选型约束 |
| --- | --- | --- |
| **中/远场粗几何加速** | 候选 A：相机中心有界 LRU 级联 Sparse Brick SDF（类 Brixelizer / Lumen MDF）<br>候选 B：层次占空/表面簇代理树（Cluster/BVH Proxy） | 必须有界显存、增量更新、永不因 `barcelona` 类场景固定哈希溢出崩溃，且未覆盖区返回 `UNRESOLVED` 转交 L2 精确 CWBVH-8 |
| **漫反射 GI 与世界辐射复用** | 候选 A：需求驱动世界表面辐射缓存（Surfel / Mesh-Card Cache）+ 屏幕自适应终聚<br>候选 B：混合 ReSTIR GI + 稀疏世界缓存<br>候选 C：局部/角分层 Radiance Cascades 变体 | 必须由实际实机 `FLIP / JOD / ms / MiB` 裁决，彻底杜绝现役 HDDAGI 的 `10.17 ms` + `3.59×` 暗区漏光与 `bit-0` 冻结缺陷 |
| **多局部光与面光源直接积分** | 候选 A：屏幕空间时空 ReSTIR DI + L2 精确遮挡/阴影图集<br>候选 B：3D 簇化自适应阴影图集 + 随机光源重要性采样 | 必须实测对比百光源/面光源场景（`classroom`、`bistro`）的收束速度、噪点与 Core-8 缓冲槽位占用 |
| **镜面/清漆与粗糙度分流** | 粗糙度自适应 GGX VNDF 屏幕 HZB → 粗加速 → L2 精确命中；粗糙度切分阈值不硬编码为固定常数（如 `0.25`），由材质分布与实测带宽动态决定 | 必须输出真实虚拟反射运动向量；禁止用 4×4 粗糙屏幕探针或 L1 SH 替代光滑镜面 |
| **透明与折射光学** | 折射固体：基于 L2 精确几何与材质原语的原生多弹次光谱折射/反射/吸收<br>薄半透明：候选 A 稀疏按瓦片/有界 K-Buffer；候选 B 自适应深度剥离 / 分层透明 | **显存算术硬约束**：1920×1080 全屏固定 4 层（每层 8–16 B）高达 **`63.3–126.6 MiB`**（绝非 ≤ 24 MiB！），因此第三阶段必须通过稀疏分配、按需分辨率/瓦片紧凑化或分层合成在实测中严格控制透明显存，同时彻底淘汰 261 MiB 无界链表 OIT 与 39.55 MiB 独立 R5 历史 |

---

## 3. GTX 1650 Ti 4GB（原生 1920×1080 DPR 1）挑战预算（待实测验证）

> **诚实口径声明**：下表右列为面向产品目标拆解的**挑战预算（Challenge Budget），不是已实测证明的既成事实**；每一项均须在第二阶段骨架切换后与第三阶段算法攻坚中以 GTX 1650 Ti 纯生产 `timestamp-query` 与 `nvidia-smi` 实测证伪或证实。

### 3.1 整帧耗时挑战预算（1920×1080 DPR 1）

| 逻辑阶段 | 现役实测 (`sponza` 1080p) | 现役实测 (`lone-monk` 1440×1080) | v2 挑战预算（1080p 原生，待实测） | 架构性降本机制（不降物理品质） |
| --- | --- | --- | --- | --- |
| L1：`GpuWorld` 增量更新 + GPU 变形 | 0.15 ms | 0.25 ms | **0.2 – 0.4 ms** | 增量脏提交 + 统一 Compute Deformer |
| L2/L3：单次主可见性 + HZB + VT Feedback | 3.98 ms | 6.34 ms | **1.6 – 2.2 ms** | 消灭 4–7× 重复光栅、启用风动剔除、消除多余遍历工作区 |
| L2/L3：材质分类 + 主表面求值（VisBuffer 优先） | 0.60 ms | 0.70 ms | **0.6 – 0.9 ms** | 退役 2,696 LOC `SparseTileClosurePool` 原子溢出；按真实消费者反推最小物化带宽 |
| L3：阴影图集 + 直接光积分 | 3.03 ms | 1.78 ms | **1.5 – 2.1 ms** | 共享遍历工作区 + 动/静脏瓦片阴影 + 单一 `openpbr_direct` 内核 |
| L3：GI + 反射/折射/透明 + 耦合介质（阶段三攻坚主战场） | 5.12 ms | **10.17 ms** | **3.6 – 4.8 ms**（挑战目标） | 消除 3× 重复 HDDA 与线性扫描、稀疏按需派发、单份无镜像 Core-8 查询底座 |
| L3：时空重建 + 曝光 + 后处理呈现 | 1.90 ms | 1.59 ms | **1.3 – 1.7 ms** | 精简时空重建 + 融合后处理呈现 |
| **整帧合计** | **15.33 ms**（P95 27.66 ms） | **20.83 ms**（75% 像素） | **8.8 – 12.1 ms（挑战目标 ≤ 12.4 ms）** | 消除结构性重复工作与崩溃硬伤后，为阶段三算法攻坚提供干净底座 |

### 3.2 显存容量边界预算（GTX 1650 Ti 4,096 MiB）

| 显存大类 | 现役实测 (`sponza` / `lone-monk`) | v2 显存控制目标（待实测） | 核心节流来源 |
| --- | --- | --- | --- |
| 几何驻留 + 共享遍历工作区 | 85 – 105 MiB（多阴影飙至 200+） | **60 – 85 MiB** | 5 套 `ViewGeometryExecution` 合并为 1 套串行复用 `SharedTraversalWorkspace`；砍 16 MiB 空 `#swSurviving` |
| 纹理与 VT 物理页池 | 83 – 116 MiB | **90 – 120 MiB** | 保障高画质 VT 池并修复回退页误驱逐 |
| 阴影图集（单图集 + 动态脏瓦片池） | 72 MiB（动/静双图集 128 MiB） | **48 – 64 MiB** | 禁止整张复制 64 MiB 静态图集 |
| VisBuffer + 最小必要表面瞬态 + 帧目标 | 90 – 105 MiB | **55 – 80 MiB** | VisBuffer 优先按需物化 + FrameGraph 瞬态别名 |
| 透明 / 折射缓冲（阶段三稀疏实测选型） | **最高 +261 MiB**（OIT 链表）+ **39.55 MiB**（分离 R5） | **≤ 32 – 48 MiB**（稀疏/按需，严禁全屏无界或全屏固定 4 层 `63–127 MiB` 膨胀） | 仅对实际含透明像素瓦片分配稀疏缓冲并彻底淘汰 261 MiB OIT 与独立 R5 历史 |
| 空间查询 ABI + 光传输缓存（单份无镜像） | **107 – 272 MiB**（`lone-monk`） | **70 – 95 MiB** | 源头 Core-8 ABI 消除 `131 MiB` 2× `CoreMeta` 镜像立省一半，严格有界 LRU |
| 时域历史 | 62 – 87 MiB | **38 – 48 MiB** | 消除 1:1 闲置 5.93 MiB `resurrectBuffer` |
| **记账总计 / 系统实占（含驱动与桌面）** | **507 – 690 MiB** / **1.58 – 1.84 GiB** | **393 – 540 MiB** / **~1.1 – 1.45 GiB** | 在 4 GB 显存上保持 > 2.4 GiB 充裕安全余量 |

---

## 4. 第二阶段完工状态与 GTX 1650 Ti Core-8 四场景实机基线（S0 → S4 已闭环）

> **阶段二状态（已完成并实机验收）**：唯一生产骨架已全面切换至 **通用 WebGPU Core-8（`maxStorageBuffersPerShaderStage = 8`）** 单一生产主链，彻底切除历史双轨、HDDAGI / WorldProbe / ScreenProbe、261 MiB 静态 OIT、独立 VBAO、残留 SSR、7 个 `InternalAuthored*` 后门、`GpuAssetStore`、V4 解码链与 `VsmCapabilities` Core-8 抛错。较阶段一基线 `f41b5b1aa` 净削减 **~19,800 LOC**（166 文件变更，+5,792 / -25,601 LOC）。

### 4.1 已落地的唯一生产骨架（L1 / L2 / L3 实际源码主链）

| 阶段 | 已完工的核心生产模块与物理变更 | 实机验证结论 |
| --- | --- | --- |
| **S0 全域清理与所有权重置** | 物理删除 `GpuAssetStore`、V4 解码链、`VsmCapabilities`、全部 7 个 `InternalAuthored*.ts`、`CaptureOverrides/revert.*`、OEngine 混淆缓存、`PipelineCompilationQueue` 编码器猴补丁及 `InternalLightRadiometry` 历史拒绝陷阱；收敛 `RendererConfig` 消灭 `{}` 隐式分支；`WebGpuDevicePlan` 与 `VirtualGeometryResidency` 全域默认协商严格 Core-8（`maxStorageBuffersPerShaderStage = 8`）与单 bank 统一几何池 | `tsc --noEmit` 0 错误；全引擎 4 大旗舰场景均在 `device.limits.maxStorageBuffersPerShaderStage === 8` 下 0 `GPUPipelineError`、0 WebGPU Validation Error 启动 |
| **S1 唯一底座与零拷贝 ABI** | 落地唯一权威 `GpuWorld`（`engine/src/world/GpuWorld.ts`）、原生 Core-8 紧凑 ABI（`Core8WorldAbi.ts`）、串行复用 `SharedTraversalWorkspace`（接入 `ViewGeometryExecution`，4 套阴影/非光栅视图物理复用同一 `serial-nonraster` 缓冲池，闲置 `#swSurviving` 严格 `0 B`）、`GiSceneQuery` 零拷贝原地 `CoreMeta`（消除 65 MiB 镜像 `copyBufferToBuffer`）、打通 `load_gltf.ts` 蒙皮/Morph 加载与 `DeformationComputePass`（0 变形实例时 `0 Pass / 0 B`） | `stage2-s1-s2-core8` 真实 GPU Oracle 全通（`postDestroyLiveBytes = 0`）；`SharedTraversalWorkspace` 在四场景实机复用 139–231 次、`swQueueAllocated = false` |
| **S2 第二层共享物理原语** | 落地无 Fragment UAV 的 100% Early-Z 主可见性契约（`PrimaryVisibilityAndFeedback.ts`）与修复后的 Post-VisBuffer VT Feedback（Alpha-Test、回退页 `used` 保护、16 帧 Halton 对齐）；统一 `SurfaceInteraction`（含 VT 纹素重建、`oct16` `0.00082°` 精度、能量守恒 OpenPBR 1.1、`StandardMaterial.hash()` 全 13 属性）；统一 `SpatialQueryPrimitives`（直读实盘 `CWBVH-8` 三态 `RESOLVED / TRANSPARENT(T) / UNRESOLVED`）与 `LightAndMediumPrimitives` | 25 项单元/面板/工具测试全通；GPU 实测 `oct16` 误差 `0.00082°`、金属漫反射严格 `0.0`、介质 Beer-Lambert 与三态映射精确一致 |
| **S3 + S4 唯一帧主链切换与遗产切除** | 物理删除 26 个旧光传输/AO/SSR 源码与 WGSL 文件（HDDAGI / WorldProbe / ScreenProbe / ExactOptical / inline VBAO）及 261 MiB 静态全屏 OIT 池；新建并接入 Core-8 `UnifiedTransportPass`（1/4 分辨率 `1.48 MiB` @ 1080p，仅 `4` storage buffers，短距 12 m CWBVH-8 遮挡与光滑镜面可见性，严格三态且 `UNRESOLVED != sky`，零 `0.3×` 假常数）；所有透明/玻璃统一路由至按需 `SeparateTranslucency`（无透明物 `0 B / 0 Pass`）；`CaptureTaps` 按 owner 隔离、`TransportPixelDiagnostic` 与 `RenderDebugView` 全面改接新主链并诚实标注退役视图 | 四大旗舰场景全部连续稳定渲染（含阶段一 Frame 0 崩溃的 `classroom` 590 帧与 Frame 18 溢出崩溃的 `barcelona` 290 帧），0 崩溃、0 GPU 错误、0 NaN/Inf |

### 4.2 GTX 1650 Ti 4GB 严格 Core-8 四场景实机对账单（对比阶段一基线 `f41b5b1aa`）

> 全部数据采集自 NVIDIA GeForce GTX 1650 Ti 4GB、Chrome Headless WebGPU、`device.limits.maxStorageBuffersPerShaderStage = 8`、`renderScale = 1` 原生分辨率、GPU 独占锁串行执行。

| 场景（原生分辨率） | 阶段一基线 (`f41b5b1aa`) | 阶段二实测 GPU P50 / P95 | 其中 `UnifiedTransportPass` P50 / 主骨架其余 P50 | 引擎记账显存（对比基线） | 系统峰值显存（对比基线） | 实机状态 / 连续帧 / 异常 |
| --- | --- | --- | --- | --- | --- | --- |
| **`sponza`** (`1920×1080`) | 15.33 / 27.66 ms · 507 MiB / 1618 MiB | **14.03 / 21.07 ms** | 6.24 ms / **7.79 ms** | **426.25 MiB** (`-80.7 MiB`) | **1346 MiB** (`-272 MiB`) | **PASS** · 754 帧 · 0 错 · 0 NaN/Inf · 10/10 视图 |
| **`lone-monk`** (`1440×1080`) | 20.83 ms · 690 MiB / 1884 MiB | **37.45 / 39.55 ms** | 28.81 ms / **8.64 ms** | **477.14 MiB** (`-212.9 MiB`) | **1297 MiB** (`-587 MiB`) | **PASS** · 320 帧 · 0 错 · 0 NaN/Inf · 10/10 视图 |
| **`classroom`** (`1920×1080`) | **Frame 0 崩溃**（传输拒绝 + OIT 风险） | **16.84 / 19.42 ms** | 7.85 ms / **8.98 ms** | **567.38 MiB** | **1320 MiB** | **PASS** · 590 帧 · 0 错 · 0 NaN/Inf · 5/5 视图 |
| **`barcelona`** (`1280×720`) | **Frame 18 崩溃**（HDDAGI 哈希溢出） | **21.02 / 24.14 ms** | 9.85 ms / **11.17 ms** | **434.89 MiB** | **1180 MiB** | **PASS** · 290 帧 · 0 错 · 0 NaN/Inf · 5/5 视图 |

### 4.3 诚实遗留项与阶段三专项攻坚入口

阶段二已完成唯一 Core-8 骨架建立、显存黑洞清零与四场景零崩溃打通；以下明确标注为**尚未完成、正式移交阶段三的专项攻坚项**（绝不伪报完成）：
1. **高级多弹次 GI 与光滑反射/折射算法（替换 `UnifiedTransportPass` 短距 CWBVH-8 基线核）**：当前 `UnifiedTransportPass` 为诚实最小物理基线，无粗加速场与世界辐射缓存，因此在高密度全室内 `lone-monk` 上纯软件 CWBVH-8 追踪耗时达 `28.81 ms` 且缺少二次反弹暖色回弹。阶段三将在该标准插槽中引入有界 LRU 粗加速（Sparse Brick SDF / 簇代理）+ 需求驱动 Surfel/Mesh-Card 辐射缓存 + 粗糙度自适应反射，将光传输控制在 `3.6–4.8 ms` 挑战预算内并完成 Cycles `FLIP / JOD` 物理闭环。
2. **稀疏按瓦片透明与 `R5History` 淘汰**：261 MiB 静态 OIT 已物理删除，但含透明场景目前仍通过按需 `SeparateTranslucency` 保留 `17.6–39.6 MiB` `NativeTransparency/R5History`（无透明物体的 `sponza` 为 `0 MiB`），且折射玻璃尚未实现多弹次光谱折射；阶段三将替换为稀疏有界透明与 L2 多弹次玻璃折射。
3. **编排层与时域重建继续瘦身**：`RendererCore.ts`（`6,353 → 6,249 LOC`）与 `SceneFrameGraph.ts`（`3,347 → 2,994 LOC`）已剥离全部退役光传输/VBAO/OIT/SSR 路径，后续结合阶段三透明/时域（`NativeTaaRuntime`）重写进一步收敛至极薄声明式组合器。

---

## 5. 稳定规范与审计索引

- 产品目标与口径：[PRODUCT.md](PRODUCT.md)
- 第一阶段全引擎深度审计与模块处置总表：[STAGE1_ENGINE_AUDIT.md](STAGE1_ENGINE_AUDIT.md)
- WebGPU 能力边界与可移植合同：[WEBGPU.md](WEBGPU.md)
- 稳定资产与 ABI 规范：[specs/README.md](specs/README.md)
- 成熟算法移植来源记录：[porting/README.md](porting/README.md)
- 按需诊断与物理标定工具链：[tools/diagnostics/README.md](../tools/diagnostics/README.md)
