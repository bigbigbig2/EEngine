# EEngine v2 全引擎六域大一统架构设计与迁移路径

> **文档地位**：唯一全引擎施工架构依据（取代历史实验叠加稿，历史母稿保留在 `docs/archive/` 仅作追溯）。所有判断均以 [产品目标](PRODUCT.md)、[WebGPU 能力约束](WEBGPU.md) 及 [第一阶段全引擎审计](STAGE1_ENGINE_AUDIT.md) 的源码与 GTX 1650 Ti 实测证据为裁决基准。

---

## 0. 设计宪法、物理铁律与硬件合同

### 0.1 唯一不可妥协目标
- **通用 WebGPU（Core Features & Limits）、GPU-First、现代 AAA 高品质实时渲染引擎**。
- **硬件与画质现实挑战基准**：**NVIDIA GeForce GTX 1650 Ti 4GB**，原生 **1920×1080 DPR 1**，单逻辑 `GPUQueue`，严格遵守 Core 限制（`maxStorageBuffersPerShaderStage = 8`，无硬件 RT/RayQuery、无 Mesh/Task Shader、无 Bindless、无 GPU 指针、无通用 64 位原子）。
- **同时成立的硬指标**：真实高密度动态几何与完整 OpenPBR 1.1 光学材质 + 物理一致光传输（挑战目标：`sponza` 1080p 原生 `≤ 12.4 ms`、对 Cycles 独立参考静态 `FLIP ≤ 0.05`、动态 `JOD ≥ 9.5`、总实占显存 `< 1.2 GiB` / 记账 `< 450 MiB`）+ 极简正交架构。

### 0.2 大一统核心原则（统一事实，拒绝强制单一求解器）
1. **唯一物理事实，零多份镜像**：几何拓扑、变换、动态变形、材质闭包、光源、参与介质、动态失效标记在整个引擎中各仅存在 **1 份权威数据**。
2. **绝不允许“未知 = 天空 / 透明 / 固定比例补偿”**：空间或缓存未覆盖、未驻留、命中薄壁/Alpha/未决边界时，必须显式标记为 `UNRESOLVED` 并触发精确求交或按需补采，**禁止跳过直达天空或乘固定 `0.3` 系数掩盖**。
3. **计算随有效信息与变化量付费**：静态几何与阴影按脏区域增量更新，世界辐射缓存按屏幕与高光实际需求分配和刷新，扩展材质着色仅在命中该类材质的瓦片上执行；关闭功能零常驻缓冲、零空 Pass、零 PSO 税。
4. **按光学频率匹配专用最优内核**：统一底层场景表达与查询合同，但绝不强行用 4×4 粗糙探针算镜面、也绝不强行用逐像素软光追算全屏低频漫反射。

---

## 1. 六大核心正交生产域（Six-Domain Unified Architecture）

旧架构将 48–68 个碎片 Pass、6 套几何表达、5 套反射/透明路径、5 份介质代码全部揉进 9,708 LOC 的 `RendererCore` + `SceneFrameGraph`。EEngine v2 将整个引擎收敛为 **6 个职责单一、数据流单向清晰、可独立验证与标定的生产域**，由 `< 600 LOC` 的极薄 `Renderer` 组合器通过 `FrameGraph` 串联：

```mermaid
flowchart LR
  D1["域1: GpuWorld\n唯一场景/变形/材质/光源权威"] --> D2["域2: Geometry & Visibility\n单一VG驻留 · 单次VisBuffer · 共享工作区\nVG-Direct CWBVH-8 + 级联Brick SDF"]
  D2 --> D3["域3: Material & Surface\n2级Compute材质分类 · 32B无碰撞G-Buffer\n唯一OpenPBR 1.1闭包"]
  D1 --> D3
  D1 --> D4["域4: Direct Light & Shadows\n唯一3D光簇 · 自适应阴影图集\n时空ReSTIR DI"]
  D2 --> D4
  D3 --> D4
  D2 --> D5["域5: Unified Transport & Media\n按需世界表面辐射缓存(Surfel/Card)\n屏幕终聚 · 粗糙度自适应反射/折射 · 双向介质"]
  D3 --> D5
  D4 --> D5
  D5 --> D6["域6: Temporal & Present\n统一时空重建(含虚拟运动) · 曝光 · 后处理"]
  D2 --> D6
```

### 域 1：唯一场景物理事实与资源生命周期（`GpuWorld`）
- **单一数据源**：`Scene` → 每帧只读增量 `WorldSnapshot` → 单一 `GpuWorld`。合并当前 7+ 份 CPU 实例镜像与 `GpuScene` / `GpuAssetStore`；`Loader` 仅生产 CPU 资产，永不拥有长期 GPU 资源。
- **动态变形统一入口（补齐 Skinning & Morph）**：新增 `DeformationComputePass`，在帧首将骨骼蒙皮（Skinning）、形态目标（Morph Targets）与程序风动（Wind）统一写入 **同一份动态顶点/簇包围盒缓冲**，并输出统一的 `dirtyInstanceBounds` 与 `prevVertexOffset`（同时喂给 VisBuffer 速度、阴影脏瓦片、空间结构增量重拟合与世界缓存失效！）。
- **彻底剥离非生产污染**：删除全部 8 个 `InternalAuthored*.ts` 场景过拟合通道、27 个 `CaptureOverrides/revert.*` 开关、`GpuAssetStore` 11 个死缓冲；重构 `RendererConfig` 为显式声明式配置，消灭 `mergeRendererConfig({})` 隐式行为分叉。

### 域 2：统一 GPU 驱动几何、可见性与共享空间加速（`GeometryVisibilityDomain`）
- **单次 VisBuffer 优先光栅（消灭 4–7× 重复光栅化）**：
  - 保留 VG Meshlet 驻留与两阶段 HZB 遮挡剔除的核心优势；**废除**主视图 4 次 HW MRT 重复光栅与独立 `Depth+ID prepass` + `Fast HW MRT` 割裂。
  - **1 次 VisBuffer Pass** 输出 `visBuffer (rg32uint: instance+cluster+triId)` + `depth (depth32float)`，并在同 Pass 对风动几何保持正确背面/视锥剔除；**将 1/4 分辨率 VT Feedback 融合进带正确 Alpha-Test 的主 VisBuffer resolve**，同时修复 `fold_hw_feedback` 回退页 `used` 标记与 Halton/hold 驱逐失配。
  - **统一 GroundCover 与 Impostor**：草皮与远景八面体 Impostor 接入同一 `VisBuffer` / `Shadow` / `Material` 契约，删除各自 25 MiB 冗余全屏缓冲与 6,055 LOC 独立 PBR 拷贝，使其天然投射阴影并参与 GI。
- **单一串行复用瞬态遍历工作区（`SharedTraversalWorkspace`）**：
  - WebGPU 仅存在单一逻辑队列，Main View 与各 Shadow Views 严格串行执行。将现役 5 套独立 `ViewGeometryExecution`（主视图 + 4 套阴影视图，占 140–264 MiB）合并为 **1 套可复用瞬态工作区（~24–32 MiB）**，由 `FrameGraph` 管理瞬态生命周期，彻底消除 Spec B 无条件空置的 16 MiB `#swSurviving` 与 `productEpoch` 整包重建。
- **双层紧凑统一空间加速结构（服务直接光、GI、反射、折射与介质的唯一几何查询合同）**：
  1. **精确层 — 单份无镜像 VG-Direct CWBVH-8（~45–65 MiB，Core 8 合规）**：
     - 直接索引驻留 VG Meshlet 几何与动态变形缓冲，**彻底消灭现役 `GiSceneQuery` 2× `CoreMeta` 暴力镜像**（通过将 Node/Tri/Instance/Material 元数据合并打包进 2 个统一只读存储数组 + 1 个动态变换/偏移数组，严格控制在 **≤ 6 个 storage buffers**，直接砍掉 50% GI 显存！）。
     - 支持完整 Alpha-Test（精确采样 VT/UV）、双面法线、动态变形簇增量 Refit，供所有光路在精确裁决时调用。
  2. **中/粗场加速层 — 相机中心级联稀疏距离/占空砖场（Cascade Sparse Brick SDF，~18–24 MiB，借鉴 AMD Brixelizer / Lumen MDF）**：
     - 采用 3–4 级相机中心滑动级联（例如 10 cm / 40 cm / 1.6 m / 6.4 m 砖步长，8³ 紧凑 `unorm8` 局部 SDF + 表面哈希 ID 槽位），**仅对相机视野及近中场有效几何增量烘焙与滑动更新**。
     - **零固定全局容量崩溃**：LRU 砖池有界（如 16,384–24,576 砖），远距离或溢出砖平稳回退至外层粗级联或直接升级到精确 CWBVH-8，**彻底杜绝 `barcelona` 式 `flags=6` 哈希表溢出崩溃**，且彻底消灭所有 HDDA 射线上的 $O(N)$ `unresolvedBounds` 线性扫描！

### 域 3：多保真度材质闭包与 2 级 Compute 主表面着色（`SurfaceMaterialDomain`）
- **退役 `SparseTileClosurePoolAbi`（2,696 LOC）与 8-Wave POPC 溢出**：
  - 1080p 下仅 16,200 个 `16×8` 瓦片。直接由 `VisBuffer` 运行一次轻量 **Tile Material Classify**（1 个 Compute Pass，约 `0.15 ms`），把屏幕瓦片按材质特征位分桶为两级工作列表：
    - **Standard Tier（普通不透明粗糙/金属/电介质，占典型场景 85–95% 瓦片）**：写入 **32 B/px 紧凑无碰撞 G-Buffer**（4× `rgba8/rg16` 布局，1080p 仅 `63 MiB` 瞬态可复用，实际可压缩至 `24 B/px ≈ 47 MiB`）：
      - `RT0 (rgba8unorm_srgb / rgba16f)`：`baseColor.rgb` + `materialFlags`（显式双面/植被/扩展层标记）
      - `RT1 (rg16unorm / rgba16unorm)`：**`oct16` 16-bit 高精度世界着色法线**（误差 `< 0.01°`，根治 `oct8` 0.9° 误差与曲面阴影断裂！）+ `linear roughness`（全 8-bit 线性无码位浪费！）+ **`explicit metallic`**（彻底删除全部 4 处矛盾的 `F0` 启发式反推！）
      - `RT2 (rgba8unorm)`：`specularIORLevel / dielectricF0`、`materialAO`、`entityDynamicBits`、`closureTierId`
      - `RT3 (r11g11b10ufloat, 可选按需)`：`emissive`（仅在场景存在自发光材质时激活）
    - **Extended Tier（Clearcoat / Anisotropy / ThinFilm / Subsurface / Sheen / Hair，仅占 5–15% 瓦片）**：**零全屏扩展缓冲！** Extended 瓦片直接根据 `VisBuffer` 的 `(instance, triId, barycentrics)` 现场读取完整材质记录与纹理，评估完整 OpenPBR 1.1 闭包，彻底消除 Slab 2 `subsurface`/`thinFilm` 碰撞与 `anisoTangent`/`coatNormal` 覆写！
- **多保真度光学与查询分流规则（核心物理纪律）**：

| 表面 / 光路类型 | 判别条件 | 精确查询链 | 光照/辐射来源 | 严禁捷径 |
| --- | --- | --- | --- | --- |
| **直接光与软影** | 全部受光表面 | 自适应阴影图集（太阳/主局部光）+ 时空 ReSTIR DI + CWBVH-8 精确阴影射线（面光源/复杂遮挡） | 唯一 `openpbr_direct.wgsl` | 禁 `oct8` 按位相等阴影过滤、禁 1-spp 无复用噪点 |
| **低频漫反射与粗糙高光** | $\alpha_{\text{eff}} \ge 0.25$ | 屏幕空间 HZB 近场（`≤ 1.5 m`）→ 级联 Brick SDF 中场 → 遇 `UNRESOLVED`/Alpha/薄壁升级 CWBVH-8 | 需求驱动世界表面辐射缓存（Surfel/Card）+ 真实天空/雾 | 禁 `UNKNOWN=SKY`、禁 `0.3*INV_PI` 兜底、禁无视切比雪夫兜底 |
| **中/高频镜面与清漆** | $0 < \alpha_{\text{eff}} < 0.25$ | GGX VNDF 重要性采样：Screen HZB 追踪 → 未命中落入级联 Brick SDF + CWBVH-8 精确命中 | 命中点直采世界表面辐射缓存 + 精确实时直接光（极光滑 $\alpha < 0.05$ 直接重着色命中表面）；输出**真实虚拟反射运动向量** | 禁用 4×4 粗糙屏幕探针或 L1 SH 替代高频镜面 |
| **透射 / 折射固体（玻璃/水/宝石）** | `transmission > 0` | 原生多弹次 CWBVH-8 追踪（支持凹凸多界面、菲涅尔反射/折射分裂、全内反射、Beer-Lambert 光谱吸收）+ 实时光照与世界缓存 | 统一进入主 HDR 链路并保留可控时空去噪，**不强制 `reactive=1.0`** | 禁仅限凸面、禁输出洋红、禁直接抛出 `assertRequestedTransport` 拒渲 |
| **薄半透明与体积粒子** | 树叶/烟雾/贴花/水汽 | **有界 4 层深度有序合成（K-Buffer / Per-Pixel Fixed 4-Layer + 尾部加权融合，≤ 24 MiB）** | 接入统一 3D 光簇、太阳/局部阴影、世界辐射缓存与参与介质 | 禁 261 MiB 无界链表 OIT、禁 39.55 MiB 独立 R5 历史、禁零 GI 裸 IBL |

### 域 4：统一直接光、阴影与时空 ReSTIR DI（`DirectLightingDomain`）
- **唯一 `LightDatabase` + 唯一 3D Light Cluster Grid**：一套数据结构同时供给不透明表面、半透明表面、Froxel 参与介质和世界表面缓存重光照。
- **自适应阴影图集（`UnifiedShadowAtlas`）**：
  - 保留 `4096²`（或按显存档位 `2048²–4096²`）阴影图集，采用 **共享 `SharedTraversalWorkspace` + 按脏区域静态/动态叠加瓦片**：风动物体仅标记其占用的少数瓦片走动态叠层，**绝不再拖垮全场景静态阴影缓存**！
  - 采用标准硬件 `textureSampleCompareLevel` + 法线偏移与 PCSS 软影核，彻底删除导致 75% 曲面失效的 `oct8` 精确相等逻辑与 `254/255` 错配；`sunShadowMask` 压缩为 `r8unorm`（仅彩色透明投影存在时才升级 `rgba8unorm`，立省 75% 带宽）。
- **时空复用 ReSTIR DI（取代 1-spp `PrimaryVisibilityPass` 与 2,900 LOC 死代码 Pass 2A）**：
  - 当场景仅含少量主光（`≤ 4` 且无面光源）时走紧凑直接光合并 Pass；当存在大量局部光、投影局部光或 `RectAreaLight` 时，执行标准 **Screen-Space ReSTIR DI**（1-ray/px 初采样 + 1 次时域复用 + 1 次空间复用 + 最终 CWBVH-8/图集可见性校验），在 `~1.0–1.4 ms` 内实现百光源物理软影，完全取代现役无状态噪点链与 6-Pass 死代码。
- **唯一直接光着色核 `openpbr_direct.wgsl`**：收敛 5 份重复 OpenPBR BRDF 与 8 份局部光循环为单一模块。

### 域 5：统一两级世界光传输与双向耦合参与介质（`TransportAndMediaDomain`）

#### 5.1 核心光传输范式对比与最终裁决
针对 GTX 1650 Ti 4GB + WebGPU Core 8 约束，对业界 4 大主流实时 GI 路线进行定量评审：

| 候选方案 | 物理覆盖与动态性 | 1080p GTX 1650 Ti 耗时估算 | 显存开销 | WebGPU Core 8 适配与裁决 |
| --- | --- | --- | --- | --- |
| **A. 现役 HDDAGI（固定体素哈希 + World/Screen Probe）** | `barcelona` 溢出崩溃；`lone-monk` 漏光 +3.6×、50% 缓存冻结、高频反射缺失 | **实测 10.17 ms**（仅 1440×1080） | 实测 **271.5 MiB**（含 CWBVH 镜像） | **淘汰**：已获实机性能、画质、崩溃三重证伪 |
| **B. 3D Radiance Cascades / Split RC (2025–2026)** | 2D/轻 3D 无噪点；但复杂室内薄墙漏光与全 3D 视锥角度/空间级联在 1080p 下易触发高显存与穿透走样 | ~4.5–7.0 ms（需高带宽 3D 级联插值） | 80–160+ MiB 3D 级联纹理 | **暂不作为唯一主方案**：3D 级联在薄壁建筑（`lone-monk`/`classroom`）防漏光与 4GB 显存边界风险偏高，仅保留其角/空间分层思想用于远场参考 |
| **C. 纯逐像素软件 Path Tracing + 重型 SVGF/ReSTIR PT** | 物理最纯 | **实测 92–105 ms**（历史原件已证伪） | 低（~80 MiB） | **淘汰**：无硬件 RT 核心下算力差距达 8–10×，无法逼近实时帧预算 |
| **D. 推荐方案：需求驱动世界表面辐射缓存（Surfel / Mesh-Card Cache）+ 级联 Brick SDF + VG-Direct CWBVH-8 精确兜底 + 屏幕自适应终聚 + 粗糙度自适应反射/折射** | **100% 真实材质/Alpha/薄壁/玻璃覆盖；天然支持无限多弹次与快速动态重光照；与高频反射/折射/介质共享同一辐射源** | **总计 3.4–4.4 ms @ 1080p**（缓存增量更新 `0.7 ms` + 屏幕终聚 `1.3 ms` + 粗糙度自适应反射/折射 `1.1 ms` + 去噪融合 `0.6 ms`） | **~75–95 MiB**（含单一无镜像 CWBVH-8 `50 MiB` + 级联 SDF `20 MiB` + Surfel/Card 缓存 `16 MiB` + 屏幕终聚/反射缓冲 `12 MiB`） | **胜出并采用**：借鉴 AMD GI-1.1 / EA SEED GIBS / Epic Lumen Surface Cache 成熟工业实践，完全契合 WebGPU Core 8 与 4GB 显存，工作量随屏幕需求与场景变化量线性伸缩 |

#### 5.2 推荐方案关键机制设计
1. **需求驱动世界表面辐射缓存（World Surfel/Card Cache，`~16 MiB`，定额 128k–256k 活跃面元）**：
   - **按需生成与 LRU 回收**：由主屏幕瓦片、屏幕终聚射线命中点、以及镜面/折射射线命中点**直接写回需求队列**（彻底修复现役 `PrimaryIncidentGather` 无法写回 `demandMarks` 的断链！）。
   - **真实材质绑定（零 bit-0 碰撞）**：每个面元存储紧凑 `(worldPos, oct16Normal, radius, materialAlbedo_bc, irradiance_rgb16f, radiance_rgb16f, lastUsedFrame, validFlags)`，采用明确分离的 `u32` 字段布局，彻底杜绝位域重叠；通过空间哈希格（Cell Grid，随相机多级缩放，无固定 20cm 全局上限）实现 $O(1)$ 查询。
   - **增量多弹次重光照（每帧仅更新高优先级 / 脏区预算 `4k–8k` 面元）**：每个面元采样统一 3D 光簇 + 太阳阴影（含云影 BSM！）+ 4–8 条余弦半球射线查询上级面元辐射实现真实无限多弹次，**动态光源/移动遮挡物进入时按脏包围盒即时提升更新优先级**，数帧内完成全场景动态响应。
2. **屏幕自适应终聚（Adaptive Screen-Space Final Gather，`~1.3 ms`）**：
   - 在 `1/2 × 1/2`（或 8×8 自适应加密）分辨率执行每像素/探针 2–4 条短距 Screen HZB + 中距级联 Brick SDF 射线（命中未决/薄壁边界走 CWBVH-8），终点直采世界表面辐射缓存；采用带法线/深度/方差门控的轻量空间复用 + 时域累积，**彻底取消 World Probe 切比雪夫兜底与固定 `0.3` 补偿**。
3. **粗糙度自适应反射与统一玻璃折射（`~1.1 ms`）**：
   - 由 Tile Classify 仅对 `roughness < 0.25` 或 `transmission > 0` 像素派发稀疏射线队列（零浪费于全粗糙漫反射像素！）：Screen HZB → 级联 Brick SDF → CWBVH-8 精确命中，复用同一世界表面辐射缓存并输出**真实虚拟反射运动向量**（供域 6 稳定时域重建）。
4. **双向耦合参与介质（1 份 `media_eval.wgsl` 消灭 5 份重复代码，`~0.4–0.7 ms`）**：
   - 统一 Froxel 体积雾、解析高度雾、大气透视与体积云为单一介质评估合同；Cloud BSM 与雾衰减直接接入域 4 直接光与域 5 世界面元重光照；Froxel 散射直接读取世界辐射缓存实现真实环境多散射；按需导出独立 `media_transmittance` 与 `media_inscatter` 浮点诊断产物。

### 域 6：统一时空重建、曝光与极简执行壳（`TemporalAndPresentDomain`）
- **精简自适应时空重建（目标 `< 1,500 LOC`，替换 5,999 LOC `NativeTaaRuntime`）**：
  - 废除 1:1 下空耗 5.93 MiB 的 `resurrectBuffer`、废除致 50 帧滞后的 `frozen_clamp`、废除 24 帧陈旧 `History Resurrection`。
  - 使用主表面速度 + 反射虚拟运动向量双通路重投影，结合光照变化率（来自域 4/5 的光照差分提示）动态调节混合权重：静止时收敛平滑，动态光/阴影/物体变化时 3–5 帧内快速响应无残影。
- **极简执行壳与编译纪律**：
  - 拆解 `RendererCore.ts`（6,352 LOC）与 `SceneFrameGraph.ts`（3,356 LOC）为 6 个声明式域模块 + `< 600 LOC` `Renderer` 组合器。
  - 全引擎唯一 PSO 原语 `PreparedPipeline`、唯一绑定缓存 `GpuBindGroupResourceCache`；删除 `PipelineCompilationQueue` 编码器猴补丁与全部 64 个冗余预编译变体，将单场景活跃 PSO 压降至 **`< 55` 个**、冷启动编译时间压降 **`> 70%`**。

---

## 2. GTX 1650 Ti 4GB（原生 1920×1080 DPR 1）可行性精确核算

以实机测得的 `sponza (1080p: 15.33 ms)` 与 `lone-monk (1440×1080: 20.83 ms)` 为锚点，按 GTX 1650 Ti 实测有效带宽（~140–160 GB/s）与算力（~2.6 TFLOPS FP32）核算 v2 架构的硬预算：

### 2.1 帧耗时预算对比（1920×1080 DPR 1 原生分辨率）

| 生产域 | 现役实测 (`sponza` 1080p) | 现役实测 (`lone-monk` 1440×1080) | EEngine v2 目标预算 (1080p 常规/复杂场景) | 核心降本来源（非降质！） |
| --- | --- | --- | --- | --- |
| **域 1：World / Deform / Upload** | 0.15 ms | 0.25 ms | **0.20 – 0.35 ms** | 增量脏更新 + 统一 Compute Deformer |
| **域 2：VG VisBuffer + HZB + VT Feedback** | 3.98 ms | 6.34 ms | **1.60 – 2.20 ms** | 消灭 4–7× 重复光栅（1 次 VisBuffer 融合 VT Feedback）、启用风动剔除、零重复执行区 |
| **域 3：Tile Classify + 2 级 Material Resolve** | 0.60 ms（含在表面内） | 0.70 ms | **0.65 – 0.90 ms** | 退役 `SparseTileClosurePool` 双原子预分配，Standard 瓦片紧凑写出、Extended 仅命中瓦片直算 |
| **域 4：Shadows + Direct / ReSTIR DI** | 3.03 ms | 1.78 ms | **1.50 – 2.00 ms** | 静态/动态脏瓦片阴影叠层 + 合并 Pass + 1-ray ReSTIR DI 替代 2.75 ms 延迟臃肿核与 1-spp 噪点链 |
| **域 5：World Cache + Screen Gather + Spec/Glass + Media** | 5.12 ms | **10.17 ms** | **3.60 – 4.70 ms** | 消灭 3× HDDA 重复步进与 $O(N)$ 线性扫描；Surfel 预算增量更新 + 仅对光滑/玻璃瓦片派发稀疏射线 + 统一介质核 |
| **域 6：Temporal Reconstruct + Radiometry + Bloom + Present** | 1.90 ms | 1.59 ms | **1.35 – 1.65 ms** | 精简时空重建（去 Resurrection/冗长核）+ 融合后处理呈现 |
| **合计 GPU 帧耗时（Pass 数量）** | **15.33 ms**（P95 27.66 ms，~20–48 Pass） | **20.83 ms**（仅 75% 像素） | **8.90 – 11.80 ms**（**22–26 融合 Pass**） | **1080p 原生稳落 `12.4 ms` 挑战目标以内，且 `classroom` / `barcelona` 全场景完整渲染零崩溃** |

### 2.2 显存预算对比（1920×1080 DPR 1，GTX 1650 Ti 4,096 MiB 上限）

| 显存大类 | 现役实测 (`sponza` / `lone-monk`) | EEngine v2 预算上限 | 削减原因 |
| --- | --- | --- | --- |
| 几何与共享遍历工作区（VG + Traversal） | 85 – 105 MiB（多阴影场景飙至 200+） | **65 – 85 MiB** | 5 套 `ViewGeometryExecution` 合为 1 套共享工作区；砍 16 MiB 空 `#swSurviving` 与 11 死缓冲 |
| 纹理与虚拟纹理驻留（VT + Texture） | 83 – 116 MiB | **90 – 120 MiB** | 保留高画质 VT 池并修复回退页误驱逐 |
| 统一阴影图集 | 72 MiB（动/静双图集 128 MiB） | **48 – 64 MiB** | 单图集 + 局部动态脏瓦片叠加池，不整张复制 64 MiB 静态图集 |
| 主表面 G-Buffer + VisBuffer + 瞬态帧目标 | 90 – 105 MiB（含 OIT 可飙至 **+261 MiB**） | **65 – 85 MiB** | 24–32 B/px 无碰撞 G-Buffer + 帧内瞬态显存别名 + 有界透明 ≤ 24 MiB（消灭 261 MiB OIT 爆炸） |
| 空间加速与统一光传输（CWBVH + SDF + Surfel + Gather） | **107 – 272 MiB**（`lone-monk`） | **75 – 95 MiB** | 消灭 2× `CoreMeta` 镜像立省 ~65 MiB；有界级联 SDF（20 MiB）+ Surfel 缓存（16 MiB）替代固定体素哈希 |
| 时域历史（TAA + Motion） | 62 – 87 MiB（含分离透明再 +40 MiB） | **38 – 48 MiB** | 删除 1:1 闲置 5.93 MiB `resurrectBuffer` 与 39.55 MiB 分离透明独立 R5 历史 |
| **引擎记账总计 / 系统实占（含驱动与桌面）** | **507 – 690 MiB** / **1.58 – 1.84 GiB**（含 OIT/复杂场易触 3.5+ GiB 失控） | **381 – 497 MiB** / **~1.1 – 1.35 GiB** | **在 4 GB 显存上留出 > 2.5 GiB 安全余量，彻底杜绝 OOM 与设备丢失** |

---

## 3. 第二阶段整体生产骨架重构迁移路径与施工顺序

> **施工纪律**：禁止在已判死刑的旧生产链上继续打补丁，禁止长期保留新旧双轨混跑。先搭起极简干净的六域新骨架并闭合编译与基础出图，再按物理依赖逐域点亮完整算法；每完成一里程碑用已冻结的 `calibrate.mjs` 与纯生产 `perf capture` 留存单变量归因证据。

| 里程碑 | 核心目标 | 实际源码迁移与删除范围 | 完成标志（硬验收） |
| --- | --- | --- | --- |
| **M0：骨架清零与 `GpuWorld`** | 建立极薄 `Renderer` + 6 域模块接口、清除全部死代码与历史污染 | 删除 `GpuAssetStore`、`VsmCapabilities`/退役 VSM、`InternalAuthored*`、`CaptureOverrides/revert.*`、OEngine 混淆缓存、`PipelineCompilationQueue` 猴补丁、死 Pass 2A；收敛 `RendererConfig`；落地单一 `GpuWorld` 与 `FrameGraph` 六域注册协议 | `tsc --noEmit` 零错，单场景 PSO 数量与冷启动时间显著下降，0 兼容桥 |
| **M1：统一几何、VisBuffer 与共享工作区** | 消灭 4–7× 重复光栅与 5 套遍历工作区，补齐变形入口 | 实现单次 `VisBuffer` 光栅 + 融合 Alpha-Tested VT Feedback（修复回退页 LRU）；将 5 套 `ViewGeometryExecution` 合并为 1 套 `SharedTraversalWorkspace`；并入 GroundCover/Impostor；落地 `DeformationComputePass`（Skinning/Morph/Wind） | `sponza` / `lone-monk` 几何阶段压降至 `≤ 2.2 ms`，`shading_normal` & `depth_euclidean` 标定误差收敛 |
| **M2：2 级材质分类 + 统一直接光与 ReSTIR DI** | 消灭 `SparseTileClosurePool`、G-Buffer 语义碰撞与曲面阴影失效 | 落地 Tile Material Classify + 无碰撞 32 B/px G-Buffer（显式 `metallic`/`oct16`/线性 `roughness`）+ Extended 瓦片直算；收敛唯一 `openpbr_direct.wgsl`；修复阴影图集硬件比较与动/静脏瓦片；落地时空 ReSTIR DI | `albedo` / `normal` / `direct_diffuse` / `direct_specular` 对 Cycles 误差收敛，`darkEnergyRatio` 消除 194× 直射漏光，White Furnace 能量守恒 `< 2%` |
| **M3：无镜像 CWBVH-8 + 级联 Sparse Brick SDF** | 建立永不溢出、Core 8 合规的唯一空间查询底座 | 落地无 2× 镜像的 VG-Direct CWBVH-8（≤ 6 storage buffers）；落地有界 LRU 级联 Brick SDF 替代 `HddaWorldGeometry`；删除全部 $O(N)$ `unresolvedBounds` 扫描 | **`barcelona` 零溢出崩溃完整运行**；空间查询显存较 `lone-monk` 基准下降 `≥ 50%` |
| **M4：需求驱动世界辐射缓存 + 终聚 + 统一反射/折射/透明** | 一次性闭合全光学域（GI + 反射 + 玻璃 + 透明） | 落地 Surfel/Card 世界表面辐射缓存（零 bit-0 碰撞、支持屏幕/反射需求回填与脏区动态重光照）+ 屏幕自适应终聚；落地粗糙度自适应 GGX VNDF 反射（写虚拟运动向量）+ 原生多弹次 CWBVH-8 玻璃折射 + 有界深度有序透明（删除 261 MiB OIT 与独立 R5 历史） | **`classroom` 零拒绝完整渲染玻璃与室内多弹次 GI**；`lone-monk` `indirect_diffuse` / `indirect_specular` 漏光消除、能量比贴近 `1.0` |
| **M5：双向耦合参与介质 + 精简时空重建** | 闭合雾/云/大气与光传输双向耦合，消除 50 帧动态拖影 | 合并 5 份大气/雾代码为唯一 `media_eval.wgsl`；接通 Cloud BSM → 世界缓存与世界缓存 → Froxel 散射；恢复真实按需 `media-transmittance` / `media-inscatter` 诊断产物；以精简自适应时空重建替换 5,999 LOC `NativeTaaRuntime` | 动态相机与光照轨迹无拖影/闪烁，`ColorVideoVDP` JOD 显著跃升，静态 TAA 能量漂移 `< 0.5%` |
| **M6：全旗舰同品质整帧验收** | 在原生 1080p GTX 1650 Ti 4GB 上集中验收产品目标 | 在 `sponza`、`lone-monk`、`classroom`、`barcelona` 全开物理特性执行 `calibrate.mjs`（静态 + 动态）与纯生产 `perf capture` | 完整交付实机画质、动态 JOD、整帧耗时与显存证据，严格区分已达标项与未达标项 |

---

## 4. 稳定技术规范索引

- 产品目标与口径：[PRODUCT.md](PRODUCT.md)
- 第一阶段全引擎审计与模块处置清单：[STAGE1_ENGINE_AUDIT.md](STAGE1_ENGINE_AUDIT.md)
- WebGPU 能力边界与可移植合同：[WEBGPU.md](WEBGPU.md)
- 稳定资产与 ABI 规范：[specs/README.md](specs/README.md)
- 成熟算法移植来源记录：[porting/README.md](porting/README.md)
- 按需诊断与物理标定工具链：[tools/diagnostics/README.md](../tools/diagnostics/README.md)
