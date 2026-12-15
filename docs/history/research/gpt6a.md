---
state: history
---

# EEngine 终局架构重审与前沿研究提案

## 证据边界

本报告基于当前工作树的源码与文档，读取基线为 `a3cfe99484d9ade65c28ba0537cfb812bc45cbe1`。工作树存在 22 个并行修改文件，我按当前工作树内容审查，没有覆盖这些修改，也没有创建、修改或删除仓库文件。没有启动浏览器、WebGPU、Playwright、Blender 或 GPU 验证，没有运行测试。

当前生产链已经具备统一 FrameGraph、GPU 可见性、Native Surface、世界 SDF、屏幕探针、SSSR、VSM、ReSTIR DI、物理天空、云影和时域重建。终局差距集中在几处表示层和测量层的结构性限制。

核心执行链如下。

- 可见性由 `ViewGeometryExecution` 生成，路由分为 Compute 微三角、硬件大三角和 Scheme 2B MRT。材质 G-Buffer 由 `NativeSurface` 写入，延迟光照读取 RT0–RT3。关键入口为 `engine/src/render/program/FrameProgramLowering.ts:1565`、`engine/src/render/surface/NativeSurface.ts:320`、`engine/src/shaders/view_geometry_route.ts:216`。
- GI 由世界 SDF、资产级 Mesh SDF、GiSceneQuery、Surface Cache 和 Screen Probes 共同提供。World SDF 使用 `0.1 m` fine voxel、`0.5 m` coarse voxel，单砖候选最多 256 个，未知状态通过 `PAGE_UNKNOWN` 传播。关键入口为 `engine/src/shaders/gi/gi_world_sdf.ts:53`、`engine/src/shaders/gi/gi_world_trace.ts:161`、`engine/src/shaders/gi/gi_scene_query.ts:481`。
- 反射由 Hi-Z、PrevLitHistory、世界 SDF 和 Surface Cache 组成。当前 SSSR 已具备虚拟命中点重投影，但仍对 VNDF 随机数做截尾。关键入口为 `engine/src/shaders/sssr/sssr_intersect.ts:642`、`engine/src/shaders/sssr/sssr_temporal.ts:430`。
- 局部光由 GI 光网格、Local VSM 和 ReSTIR DI 共同驱动。GI 光网格每个 coarse page 最多保留 32 盏光，全局列表最多 64 盏，超过部分按 importance 丢弃。关键入口为 `engine/src/render/gi/GiLightGrid.ts:21`、`engine/src/render/gi/GiLightGrid.ts:182`。
- 真值诊断包括 T0 解析体积和阴影、T1 Cycles、T2 冻结时间零摊销参考、T3 白炉。现役入口没有独立的 T4 产品和判定。关键入口为 `docs/VALIDATION.md:41-44`、`tools/diagnostics/oracles/t2-reference.mjs:1-66`。

---

## 1. 全景差距矩阵

| 模块 | 当前成熟度 | 画质结构性障碍 | Roofline、显存与长尾障碍 |
|---|---:|---|---|
| 虚拟几何与可见性 | 3/5 | World SDF 和 GI Scene Query 排除动态/透明几何。World SDF 每页只保留面积最大的 256 个候选，小薄几何、叶片、管线会进入 UNKNOWN 或被跳过。Scheme 2B 索引三角形超预算后按比例截断，结果可能缺三角。 | Scheme 2B HW index buffer 默认最多 2,621,440 个三角形，约 31.5 MiB。可见性参考队列上限 1,048,576。当前仍有 `ref_cap`、`idx_tri_cap`、SW 集群和 HZB 多重容量上限。`engine/src/shaders/view_geometry_route.ts:421-488`、`engine/src/render/ViewGeometryExecution.ts:1232-1242` |
| Native Surface 与材质 | 3/5 | RT0/RT1/RT2 只表达 diffuse、F0、roughness、normal、flags。RT3 为扩展材质增加 16 B/px，但 GI 命中材质只支持 baseColor、metallic、emissive、normal、roughness、coat。Ior、sheen、anisotropy、volume、transmission 没有闭合到 GI 命中。`CanonicalMaterial` 对 transmission 仍要求独立 provider。 | 基础 MRT 写入 16 B/px，扩展 MRT 写入 32 B/px。1080p 单次写入分别约 31.6 MiB 和 63.3 MiB。Roofline 模型中的延迟合成读写约 46 B/px，仍没有计入寄存器、DCC、LDS 和 Pass 屏障。`engine/src/render/surface/NativeSurface.ts:326-356`、`engine/src/shaders/gi/gi_hit_material.ts:80-95` |
| VSM 与海量光源 | 3/5 | 方向光 VSM 已有静态/动态分离，局部 VSM 最高 64 盏、128 faces。GI 光网格每页 32 盏、全局 64 盏，超过容量直接丢弃。叶片冠层使用 `0.26..1.0` 经验遮蔽乘数，局部光、太阳光、GI 和透明散射没有统一的叶片辐射度模型。 | VSM 256 MiB 配置可占满 4 GiB 卡的大块工作集。局部 VSM 物理 slot 从共享 atlas 中静态切出 0、256、1024 或 4096 个。`dirtyPageBudget`、动态 WPO 256 页上限和几何发布预算共同形成 P99 尖刺。`engine/src/render/vsm/VsmCapabilities.ts:83-101`、`engine/src/gpu/GpuLocalVsmAbi.ts:135-146` |
| GI | 2/5 | 动态实例和透明实例在 World SDF 与精确查询中返回 UNSUPPORTED/UNKNOWN。fine SDF 只有约 7.35 m 的 guaranteed radius，coarse 近似到 40.25 m。每砖最多 256 个候选，细薄结构会漏光或被判 UNKNOWN。Surface Cache 删除空槽会断开线性探测链。 | Surface Cache 262,144 cells 约 14 MiB，连同 owner 约 20 MiB。Screen Probe quality 档按源码资源布局约 75 MiB。GI Scene Query 每条 ray 48 B、hit 192 B，精确 MASK 路径还会额外分配 continuation。`engine/src/shaders/gi/gi_surface_cache.ts:169-176`、`engine/src/shaders/gi/gi_scene_query.ts:13-20` |
| 混合反射 | 3/5 | SSSR 对 Heitz VNDF 的随机 `x` 乘以 `trim=0.25..0.88`，没有相应 PDF 修正。此操作改变了采样分布，直接影响镜面能量。World SDF 命中后仍依赖 PrevLitHistory 或 Surface Cache，极光滑、屏外、玻璃和复杂金属仍无法达到 Cycles。 | low-rate SSSR 约 40–44 MiB，quarter-rate 约 11 MiB，full-rate 约 165 MiB。Mode B ReSTIR 两张 `rgba32uint` reservoir 约 63.3 MiB，MegaLights diffuse/spec 两张 `rgba16float` 再增加约 31.6 MiB。`engine/src/render/reflections/SssrAbi.ts:239-254`、`engine/src/render/lighting/OpaqueDeferredLightingPass.ts:221-231` |
| 大气、云雾、天气 | 3/5 | 主表面和 Froxel 使用 `cloud_solar_world`，GI 的物理环境 miss 只调用 Hillaire Sky LUT，没有云 BSM。云影无法闭合到 GI 多跳、反射命中和透明介质。湿润材质使用经验式 `diffuse * sqrt(diffuse) * 0.52`，T0 oracle 使用孔隙率暗化、粗糙度混合和 clearcoat，两者不是同一物理模型。 | Froxel quality 档为 `160×90×96×8×3≈33.0 MiB`，云 BSM 双级联约 1 MiB。多套独立历史和体积资源没有进入统一 VRAM 仲裁。`engine/src/render/environment/FogView.ts:29-39`、`engine/src/shaders/native/native_surface_weather.ts:329-345` |
| TAA、FSR3、降噪 | 3/5 | Native TAA、FSR3、PrevLitHistory、SSSR 和 GI 各自有 Karis/soft-knee/variance clamp。Karis 逆亮度加权会压低高光均值。GI Screen Probe 还使用 8→24 的 soft knee，unknown ray 会被有效 ray 重新归一化。 | T2 使用 64 帧冻结时间累积，生产视频默认使用实时 `linear_hdr`，两者输入分辨率、摊销状态和历史状态不同。时域诊断可以观察收敛，却不能证明生产帧的 0 帧延迟。`tools/diagnostics/oracles/t2-reference.mjs:33-66`、`tools/diagnostics/video-parity.mjs:198-257` |
| VT、资产与流送 | 3/5 | VT、VG、VSM、GI、TextureResidency、GpuAssetStore 各自维护预算。`view-settled` 只要求几何、纹理和 VSM 达标，没有 GI SDF、Surface Cache、反射历史或 PSO 收敛条件。GI lease 与 products 按数组顺序配对，源码明确标注该配对未验证。 | 独立预算上界包括 TextureResidency 2 GiB、GpuAssetStore 512 MiB、Geometry Product 512 MiB 级别、VT pools 192 MiB 和小纹理 promotion 256 MiB。4 GiB 设备还要承载 VSM、GI、SSSR、ReSTIR、transient 和 staging。`engine/src/gpu/TextureResidency.ts:39`、`engine/src/gpu/GpuAssetStore.ts:263-264`、`engine/src/render/gi/GiWorldSdf.ts:479-484` |
| WebGPU、PSO、寄存器 | 3/5 | 稳定 WebGPU 没有 RayQuery、Mesh Shader、通用 Bindless 或多队列。Renderer 要求每阶段至少 16 个 storage buffers，低于该值直接拒绝初始化。Mode B 和 GI 材质路由存在同步 `createComputePipeline` 路径。 | 当前 Turing 资料给出 64K 32-bit register/SM、最多 32 warps/SM、64 KiB shared memory。当前项目已记录 `72 VGPR 溢出`、`MaterialDepth +6.54 ms`、`16×8 VRS +2.062 ms`。`engine/src/gpu/PhysicalSamplingProfile.ts:40-52`、`engine/src/render/lighting/OpaqueDeferredLightingPass.ts:872-1005` |
| 真值与 Roofline 诊断 | 2/5 | component ledger 的 `diffEnvDirect`、`diffMultiBounce`、`specEnvDirect`、`specMultiBounce`、`transDirect`、`transIndirect` 对引擎侧为空。闭合使用有效像素均值，并排除透明、边缘和未归属像素。T1 默认启用 128 samples、8 bounces、denoise 和接触 AO。T3 白炉门槛仍是 draft 的 2% 误差。 | Roofline 使用默认 `activeCacheCells=16384`、`skyPixelFraction=0.15` 和规则化字节模型。单 Scope 小于 0.25 ms 不进入 debt。未匹配 scope 进入 unattributed，20% 仍可通过。P4 memory audit 只返回 top 20 owners，超出 top 20 的残留不会进入 zero-tax。`tools/diagnostics/lib/roofline-model.mjs:48-53`、`tools/diagnostics/lib/roofline-model.mjs:479-541`、`devtools/AgentBridge.ts:2717-2725` |

### 同时驻留的 4 GiB 压力

仅按现有 owner 的配置上限相加，4 GiB 已经没有足够安全余量。

- TextureResidency 2,048 MiB。
- GpuAssetStore 512 MiB。
- Geometry Product 约 512 MiB 级别。
- VT color、linear、scalar、metadata、upload 和小纹理 promotion 合计约 448 MiB。
- VSM 256 MiB。
- GI Screen Probe quality 约 75 MiB。
- Surface Cache 与 GI owner 约 20 MiB。
- low-rate SSSR 约 44 MiB。
- ReSTIR Mode B reservoir 与 MegaLights 约 95 MiB。
- Native RT3、FrameGraph transient、TAA、FSR3、staging、PSO 和退休资源尚未计入。

这组上界已经接近或超过 4 GiB，当前没有一个 owner 可以在其他系统需要空间时回收自己的池。`engine/src/gpu/TextureResidency.ts:39`、`engine/src/gpu/GpuAssetStore.ts:263-264`、`engine/src/render/reflections/SssrAbi.ts:239-254`、`engine/src/render/lighting/OpaqueDeferredLightingPass.ts:221-231`

---

## 2. 作者可能忽略的致命盲区

### 2.1 SDF 的候选排名会系统性丢掉薄几何

World SDF gather 先丢弃 fine 方向上小于 `0.05 m` 的轴向范围，coarse 方向上小于 `0.35 m` 的范围。随后每个 tile 只保留面积最大的 256 个 AABB。树叶、薄墙、栏杆、管线和交错室内结构可能永远没有 SDF 表示。

可证伪微测量采用同一 tile 放入 512 个薄片和 8 个大盒子，分别读取 page state、UNKNOWN 比例、T0 阴影命中率。若薄片都进入 Mesh SDF 或精确路径，候选排名不是根因。当前代码支持反例推导，`engine/src/shaders/gi/gi_world_sdf.ts:285-361`。

### 2.2 动态实例在 GI 查询中是结构性 UNKNOWN

World SDF 明确跳过 `dynamic_revision != 0` 和透明实例。GiSceneQuery 对同类实例直接调用 `gi_query_unresolved(..., GI_QUERY_UNSUPPORTED)`。这条路径会影响局部光二次反弹、镜面 SDF 命中、屏幕探针和 Surface Cache birth。

最小证伪场景是移动刚体穿过静态墙，记录 ray identity、unknown reason、hit distance 和 `diffInd/specInd`。只要移动物体的反弹贡献仍为 UNKNOWN，任何时间滤波参数都不能补足几何表示。`engine/src/shaders/gi/gi_scene_query.ts:701-709`、`engine/src/shaders/gi/gi_world_sdf.ts:324-333`

### 2.3 Surface Cache 删除空槽会断开线性探测链

Surface Cache 查找在遇到 `existing == 0u` 时停止。Decay 和 dirty invalidation 会将 `keys[i]` 与 `life[i]` 同时写零。一个被删除槽后面的合法 key 会因此不可达，重新插入时还会产生重复 cell。源码没有 tombstone 状态。

最小 CPU/WGSL 对照是构造三个相同 primary hash 的 cell，删除中间 cell，再 lookup 第三个。正确结果应保持第三个 cell 可见。`engine/src/shaders/gi/gi_surface_cache.ts:496-560`、`engine/src/shaders/gi/gi_surface_cache.ts:1550-1565`

### 2.4 Unknown ray 的重新归一化会亮化凹角

Surface Cache bounce 更新只累加 ready ray，之后使用 `bounceSum / validRays`。UNKNOWN、遮挡和未驻留状态都减少分母，unknown 与暗面相关时会产生正偏差。Screen Probe 同样把未 ready 命中替换为 coplanar neighbor 或 drop。

最小测量使用四条余弦射线，其中两条命中黑墙、两条 UNKNOWN。物理平均值应按总采样概率计算，当前路径会按有效射线数重算。`engine/src/shaders/gi/gi_surface_cache.ts:2071-2086`、`engine/src/shaders/gi/gi_screen_probe.ts:1200-1219`

### 2.5 SSSR VNDF 截尾没有 PDF 修正

当前代码对 `random.x` 乘以 `trim`，再送入 `sssr_sample_ggx_vndf`。这减少了 grazing tail，却没有把新的 PDF 传递给贡献估计。镜面能量会被方向选择和历史过滤共同改变。

最小证伪场景是白炉金属球和窄太阳条，分别使用完整 VNDF、当前 trim、带 PDF 修正的 trim。以 T0 解析积分计算方向能量。`engine/src/shaders/sssr/sssr_intersect.ts:642-650`、`engine/src/shaders/sssr/sssr_common.ts:113-144`

### 2.6 ReSTIR 直接光含有明确的有偏权重

超过 64 盏光时，当前代码使用 32 个分层候选，并将 reservoir weight 限制为 `k_pix * 2.5`。这是一个直接的贡献截断。Reservoir 的 `p_hat` 还被打包到 f16 并 clamp 到 65000，weight 保持 f32，后续重用时 PDF 和权重口径不一致。

最小测量使用单像素 128 盏光，生成解析 `p_hat` 分布，分别比较无限权重、当前 cap 和 RTXDI normalization。`engine/src/shaders/opaque_deferred_lighting.ts:1864-1885`、`engine/src/shaders/restir_di.ts:386-410`

### 2.7 局部光与 GI 光网格存在双重截断

GI 光网格最大 1024 盏光，每页 32 盏，全局 64 盏，更新 cell 只取 4 个 RIS candidates。超过上限的光只记录 overflow 计数，生产着色不引入补偿路径。对于百盏局部光和大范围 area light，这会损失长尾重要光。

最小测量创建 1024 盏等亮度光和 65 盏无限范围光，检查 `pageOverflows`、`globalOverflows` 与 `term_local_diff/spec` 的解析闭合。`engine/src/render/gi/GiLightGrid.ts:21-27`、`engine/src/render/gi/GiLightGrid.ts:182-203`

### 2.8 OpenPBR 和 Cycles BSDF 在 GI 命中路径断裂

主材质路径可计算 IOR、clearcoat、translucency 和天气改写。GI hit material 只抽取 baseColor、metallic、emissive、normal、roughness、coat。Surface Cache 进一步把 F0 压到 RGB565，把 emission 压到两个 f16，粗糙度压到 f16。

这会让主表面和二次命中使用不同 BSDF。镜面球、玻璃、湿润材质和 clearcoat 的差异无法通过时域滤波消除。`engine/src/shaders/gi/gi_hit_material.ts:80-95`、`engine/src/shaders/gi/gi_surface_cache.ts:381-418`、`engine/src/material/CanonicalMaterial.ts:236-248`

### 2.9 Karis、soft-knee 和 clamp 同时改变物理均值

PrevLitHistory 使用 `1/(1+lum*0.02)`，GI Screen Probe 使用能量 8 到 24 的 soft knee，TAA 和 FSR3 在 YCoCg/Karis domain 过滤。每一层单独看都能降低 firefly，但多层叠加后会把高光和局部光峰值系统性压暗。

最小测量应输出每层前后的积分能量，而不是只比较最终 FLIP。`engine/src/render/PrevLitHistory.ts:94-114`、`engine/src/shaders/gi/gi_screen_probe.ts:1239-1251`、`engine/src/render/temporal/NativeTaaRuntime.ts:110-117`

### 2.10 `view-settled` 不代表辐射度收敛

`SceneRefinement` 的 settled 条件包含几何、纹理和 VSM，却没有 GI SDF backlog、Surface Cache birth/update、Screen Probe age、SSSR history 或 PSO 状态。Renderer 仅使用这个状态决定 streaming convergence。

最小测量是固定相机等待 `view-settled`，持续读取 `gi_irradiance`、`sssr_raw`、Surface Cache ready count 和 PSO pending count。只要这些量还在变化，settled 不能作为冷启动质量门。`engine/src/render/SceneRefinement.ts:103-145`、`engine/src/render/pipeline/RendererCore.ts:5276-5293`

### 2.11 60 Hz 目标仍然进入流送控制

几何发布缩放使用 `PUBLICATION_GPU_TARGET_MS = (1000 / 60) * 1.1`。这个值虽然不是显式验收门槛，却会影响发布批次增长、减半和动态流送吞吐，形成固定帧预算隐式上限。

应改成基于本机 Roofline、当前 GPU cadence 和可用 transient headroom 的控制器。`engine/src/gpu/GeometryPageStreamingRuntime.ts:50`、`engine/src/gpu/GeometryPageStreamingRuntime.ts:1623-1648`

### 2.12 诊断工具可以通过归属和摘要边界隐藏错误

component ledger 排除了透明和几何边缘，并以有效像素均值计算闭合。引擎侧多个 Cycles 子项为空。Roofline 小于 0.25 ms 的 scope 不进入 debt，unattributed 允许 20%，memory audit 只返回 top 20 owners。关闭态特性如果 owner 名称不匹配正则，也可能被误判为零税。

最小测量应构造一个只在 1% 像素出现 10 倍能量错误的图，并检查是否影响门禁。`tools/diagnostics/component-ledger.py:312-342`、`tools/diagnostics/lib/roofline-model.mjs:479-541`、`devtools/AgentBridge.ts:2717-2725`

---

## 3. 外部技术选型

### 3.1 软件光追几何表示

| 路线 | 质量 | WebGPU 可行性 | 主要代价 | 结论 |
|---|---|---|---|---|
| 当前二叉 BVH + SDF | 近场质量不足 | 已落地 | `GiSceneNode` 32 B，深层遍历和 ray divergence 高，动态几何返回 UNKNOWN | 保留作为 fallback |
| CWBVH8 | 三角精确命中 | Compute 可行 | 论文内部节点约 80 B，12 个 stack entry 约 96 B shared memory，量化误差和 divergence 需要验证 | 作为近场、镜面和薄几何主路线 |
| Brixelizer/mesh SDF | 远场成本低 | 已有 MIT 移植基础 | 薄面和镂空结构表达能力有限 | 继续做远场空域和粗 GI |
| 硬件 RayQuery | 质量高 | 当前 WebGPU 不可作为生产依赖 | wgpu 仍把 ray query 和 mesh shader 作为 experimental feature | 仅作为未来 capability specialization |

CWBVH 论文报告压缩宽 BVH 的内存消耗为传统 BVH 的约 35–60%，非相干 ray traversal 约 1.9–2.1 倍提升。原论文路径基于 CUDA/硬件 GPU，不能把成绩直接迁移到 WebGPU。当前 EEngine 的二叉 `GiSceneNode` 和 `GI_SCENE_QUERY_WORKGROUP=1` 明确留下了改造空间。  
来源 `https://research.nvidia.com/sites/default/files/publications/ylitie2017hpg-paper.pdf`、`engine/src/shaders/gi/gi_scene_query.ts:13-20`、`engine/src/shaders/gi/gi_scene_query.ts:481-496`

### 3.2 GI 与间接镜面

| 路线 | 质量 | 代价 | WebGPU 适配 |
|---|---|---|---|
| AMD GI-1.0/1.2 双层 hash radiance cache | diffuse 与 glossy 间接光成熟 | 屏幕探针、hash cache、world-space ReSTIR 多阶段 | Capsaicin 当前 GI1 shader 使用 DXR inline query，需把 hit backend 替换为 CWBVH/SDF |
| Split Radiance Cascades | 单帧细节和多 bounce 结构好 | 论文示例在 RTX 3080 Laptop，Sponza 8.6 ms，San Miguel 11.5 ms，且排除了 G-buffer 和 shadow rays | 适合研究和低频远场，不能直接承担 4 GiB 主路径 |
| SHARC/ORCA 类哈希辐射度缓存 | 路径追踪加速和时域复用强 | 需要严格 hash 版本、更新预算、辐射度归一化 | 可用于离线预热和远场 cache，不可替代近场 exact hit |
| 当前 Surface Cache | 已接入主路径 | 256K cell、48/56 B cell、未知 ray 重新归一化 | 修复 tombstone、PDF、unknown bias 后继续保留 |

Split RC 明确指出对 sharp mirror reflections 不可用，并且存在 overblurring、空间栅格伪影和 ray quantity 随深度变化的问题。它更适合做低频 diffuse irradiance，不适合替代近场三角形命中。  
来源 `https://arxiv.org/pdf/2607.20384v2`、`https://gpuopen.com/download/publications/GPUOpen2022_GI1_0.pdf`、`https://github.com/NVIDIA-RTX/SHARC`

### 3.3 反射命中和时域重投影

Kajiya 的 reflection temporal filter 同时保存 hit position、hit normal 和 reprojection map。NVIDIA NRD 的 RELAX/REBLUR 使用 virtual motion，将反射虚拟命中点投影到上一帧。EEngine 已经有双 motion 结构，但需要把 hit position、hit distance、lobe 和 material identity 纳入同一 compatibility key。

来源 `https://raw.githubusercontent.com/EmbarkStudios/kajiya/9fdec0f074f9f822d395f9cfd041b58749e32303/assets/shaders/rtr/temporal_filter.hlsl`、`https://raw.githubusercontent.com/NVIDIA-RTX/NRD/006f37a55a557c80f69a59d883787e37b0f56a9f/Shaders/RELAX_TemporalAccumulation.cs.hlsl`、`engine/src/shaders/sssr/sssr_temporal.ts:430-464`

### 3.4 可见性与材质求值

| 路线 | 证据 | 选型 |
|---|---|---|
| 纯 MaterialDepth/Visibility Buffer | 当前实测 Bistro `+6.54 ms`、Sponza `+0.94 ms` | 生产主路径否决 |
| 当前 Hybrid SW/HW + Split MRT | Early-Z、固定功能插值和材质分桶表现稳定 | 保留 |
| Hybrid Visibility Record + Compute Material | 只让微三角和高材质复杂度像素进入 Compute | 作为下一阶段 |
| Nanite 风格 Material Depth | 适合 GPU-driven large triangle，依赖精细材质深度和软件 raster | 只在实验场景使用 |

Nanite 资料明确使用硬件深度等值测试、Material Depth 和 Compute material evaluation。当前 EEngine 已经有相似的 depth-id/Scheme 2B 结构，但纯 MaterialDepth 路线已经被本地实测否决。  
来源 `https://advances.realtimerendering.com/s2021/Karis_Nanite_SIGGRAPH_Advances_2021_final.pdf`、`docs/performance/main-chain.md:53-64`

### 3.5 海量光源与阴影

MegaLights 使用可见光列表、隐藏光补偿、光网格、时空重采样和 checkerboard。其讲义显示，VSM 逐光缓存会迅速消耗显存，演示甚至把 VSM page cache 推到 4 GiB 上限。RTXDI Reservoir 使用明确的 normalization numerator/denominator，避免把 reservoir cap 当作无偏估计。

EEngine 应引入 tile-level shadow reservoir 和 selected-light VSM pages。当前 `GI_LIGHT_GRID_K_LIGHT=32`、global=64、RIS=4 的配置可作为 fallback。  
来源 `https://advances.realtimerendering.com/s2025/content/MegaLights_Stochastic_Direct_Lighting_2025.pdf`、`https://raw.githubusercontent.com/NVIDIA-RTX/RTXDI-Library/b67f61cd0bfa6792acbf5429bb29a68ee5cdd808/Include/Rtxdi/DI/Reservoir.hlsli`、`https://diglib.eg.org/handle/10.2312/stag.20261030`

### 3.6 材质与叶片

Filament 使用 DFG 多散射补偿。Cycles 对 GGX dielectric、glass 和 IOR 使用三维能量 LUT。OpenPBR/Substrate 把材质表达为可分层 slab，并按实际启用 feature 分配 G-Buffer 字节。EEngine 当前主路径有部分多散射补偿，但 GI hit material 与 weather provider 仍是简化闭包。

2026 叶片研究使用 PROSPECT 类生物光学模型，同时计算反射和透射。它支持能量守恒的叶片 BSDF，比固定 canopy attenuation 更适合作为 foliage optics provider。  
来源 `https://github.com/google/filament/blob/0b7ed2431b55684822cc4e7686aa57604a57e8c1/shaders/src/surface_shading_lit.fs`、`https://academysoftwarefoundation.github.io/OpenPBR/`、`https://diglib.eg.org/handle/10.2312/sr.20261005`

### 3.7 诊断与统计

ColorVideoVDP 应继续用于真正视频序列。FLIP 应使用 LDR 画面和固定显示变换。ReSTIR 邻居选择可以参考 2026 Compatibility-Guided Neighbor Selection，它报告 SMAPE 下降 6–29%、时域 covariance 下降 22–49%，增量成本 2–5%。

来源 `https://www.cl.cam.ac.uk/research/rainbow/projects/colorvideovdp/`、`https://diglib.eg.org/handle/10.1145/3820024`、`https://github.com/NVlabs/flip`

---

## 4. 无禁区架构重设计

### 4.1 近场 CWBVH8 与远场 SDF 混合查询

#### 新 ABI

```text
CwbvhNode80
  childBoundsQuantized  48 B
  childMeta             16 B
  parentOrLeaf          16 B

CwbvhLeaf64
  clusterHandle          4 B
  triangleBase           4 B
  triangleCount          2 B
  materialBase           4 B
  quantization           16 B
  flags                  2 B
  padding                32 B

RayWork32
  origin                 12 B
  direction              12 B
  tMin/tMax               4 B
  pixel/lobe/flags        4 B

HitRecord32
  t/primitive/material    16 B
  barycentrics            8 B
  normal/identity         8 B
```

#### 数据流

```text
visible smooth tiles
  → roughness/Fresnel classification
  → compact RayWork32
  → CWBVH8 traversal
  → triangle hit and alpha coverage
  → GIHitMaterial / reflection resolve

SDF miss or distant ray
  → page-table DDA
  → world SDF hit / escape / unknown
  → radiance cache or environment
```

#### 预算

- CWBVH 内部节点按 80 B 估算。
- 12-entry traversal stack 约 96 B/thread，32 lanes 时为 3 KiB/workgroup。
- 近场 exact queue 先限制为 131,072 rays，RayWork32 约 4 MiB，HitRecord32 约 4 MiB。
- 4 GiB profile 近场 geometry CWBVH 上限建议 256 MiB，8 GiB profile 建议 768 MiB。
- 使用 `@workgroup_size(32)` 或 `64` 的 specialization，避免当前 `GI_SCENE_QUERY_WORKGROUP=1` 带来的 SM occupancy 浪费。

#### 取代边界

World SDF 继续承担空域、粗糙 diffuse 和远场。CWBVH 只处理 `r < 0.08`、高 Fresnel、thin geometry、alpha-tested foliage 和 dynamic instances。三角形路径连续两次 ABBA 不满足时保留当前 SDF 路径。

### 4.2 GI 与镜面间接光统一缓存

#### 产品

```text
ScreenProbeReceiver16
  world position       12 B
  packed normal         2 B
  visibility/material   2 B

RadianceHit32
  hit position          12 B
  packed normal          4 B
  hit distance           4 B
  material identity      4 B
  radiance              8 B
```

Radiance cache key 需要保存完整 cell coordinate、axis、LOD、generation 和 tombstone。WGSL 没有通用 u64 时使用双 u32 key 加 checksum，并保留 tombstone sentinel。

#### 数据流

```text
one screen Hi-Z trace
  → screen hit / world hit / miss
  → unified RadianceHit
  → diffuse cosine estimator
  → glossy VNDF estimator
  → one shared temporal compatibility pass
  → GI diffuse + specular reflection products
```

#### 关键决策

- 删除 SSSR 和 GI 的重复屏幕追踪。
- 当前 GI Screen Probe one-pass 中的 14 个逻辑阶段继续融合。`engine/src/render/gi/GiScreenProbes.ts:1318-1392`
- 生产路径禁止 soft-knee 参与辐射度估计。firefly 抑制放到 display-only 或带 PDF 的 unbiased estimator。
- unknown ray 保留原始 sampling probability，不能按 valid ray 数重新归一化。
- roughness `r < 0.08` 使用 CWBVH exact，`0.08..0.35` 使用 hit-aware cache，粗糙面使用 probe irradiance。

#### 预估

- quality Screen Probe 当前约 75 MiB，统一 history 后可删除一份重复 SSSR history，目标减少 25–40 MiB。
- unified hit record 约 32 B/active ray。
- 目标是让 GI+SSSR 的 screen trace、history 和 denoise 读写减少至少 20%，并保持 `diffInd/specInd` 物理闭合误差不超过 0.1%。

### 4.3 Hybrid Visibility Buffer 与材质求值

#### 保留内容

- 继续使用硬件大三角固定功能插值。
- 继续使用 Compute 微三角 SW raster。
- 继续保留 Scheme 2B RT0/RT1/RT2/RT3。
- 保持 Fragment 阶段零 UAV，保证 `depthCompare: "equal"` 的 Early-Z。

#### 新增内容

```text
VisibilityRecord8
  instanceSlot       20 bits
  descriptorSlot     20 bits
  primitive          24 bits
  validity            4 bits

BarycentricRecord8
  u/v/coverage       16 bits
  depth/flags        16 bits
```

只在以下条件写入 BarycentricRecord。

- 微三角 SW raster。
- VT 反馈需要解析梯度。
- 材质需要显式 `dpdu/dpdv`。
- Alpha-tested foliage 需要 coverage differential。

大三角和简单 resident material 继续直接写 MRT。高阶材质按 closure family 分箱，而不是每个 Material Program 建立一套全局 deferred scan。

#### 预算

- 当前 RT0+RT1+RT2 16 B/px。
- Extended RT3 增加 16 B/px。
- Micro visibility record 8–16 B/active pixel。
- HW index buffer 继续限制 31.5 MiB，但超预算时切换到 SW queue，并输出 `overflow` 计数。当前按比例截断的行为只保留为诊断 specialization。

### 4.4 海量光源和 VSM Demand Reservoir

#### ABI

```text
LightReservoir16
  lightId              4 B
  weightSum            4 B
  targetPdf            2 B
  M/visibility         2 B
  tileCompatibility    4 B

VsmDemand16
  lightId/pageId       4 B
  receiverTile         4 B
  importance            4 B
  generation/flags     4 B
```

#### 数据流

```text
8x8 receiver tile
  → visible-light list
  → hidden-light list up to 20 percent
  → tile reservoir
  → selected VSM page demand
  → static/dynamic page allocation
  → one page raster budget
  → PCF/PCSS/SMRT resolve
```

#### 关键修正

- 删除 `k_pix * 2.5` 的 hard cap，采用 RTXDI normalization。
- 允许 area light 保存 2×2 visibility mask，避免二值 visibility 破坏大面积光。
- GI light grid 的 32/page 和 64/global 变成 cache hint。selected-light reservoir 可以保留未进入 page grid 的重要光。
- VSM dirty budget 改成 `availablePageBytes / physicalPageBytes` 驱动，而不是固定 64/256 页。
- VSM 失效、VG 发布、VT upload 共用 governor 的 per-frame byte budget。

### 4.5 Unified VRAM Governor

#### 4 GiB profile

| 预算域 | 上限 |
|---|---:|
| Geometry product、CWBVH、query pages | 768 MiB |
| Texture residency 与 VT | 1024 MiB |
| VSM、cloud BSM | 256 MiB |
| GI、CWBVH ray queue、SSSR、ReSTIR | 384 MiB |
| FrameGraph transient、HDR、history | 512 MiB |
| Upload、decode、readback staging | 256 MiB |
| PSO、small persistent、debug | 256 MiB |
| Safety reserve | 512 MiB |

总计 3968 MiB。实际工作集必须低于该上限，退休资源和 fence 未完成资源占用 safety reserve。

#### 8 GiB profile

| 预算域 | 上限 |
|---|---:|
| Geometry、CWBVH、query pages | 1536 MiB |
| Texture residency 与 VT | 2304 MiB |
| VSM、cloud BSM | 512 MiB |
| GI、CWBVH ray queue、SSSR、ReSTIR | 768 MiB |
| FrameGraph transient、HDR、history | 1024 MiB |
| Upload、decode、readback staging | 512 MiB |
| PSO、small persistent、debug | 512 MiB |
| Safety reserve | 1024 MiB |

#### Ownership

```text
GpuResidencyGovernor
  → reserve(owner, class, bytes, priority)
  → publish(request, fence)
  → evict(owner, bytes, reason)
  → retire(owner, fence)
  → snapshot(all owners, live, pending, retiring)
```

所有 owner 必须提供 eviction callback。`TextureResidency`、`VirtualGeometryResidency`、`VsmResidency`、`GiRenderer`、`SssrRuntime` 和 FrameGraph transient 进入同一 ledger。`audit_memory` 返回完整 owner 集合，不再只返回 top 20。

---

## 5. 分阶段路线图与 Kill-Criteria Micro-Benchmarks

### 阶段 0 诊断闭合

范围包括以下修正。

- component ledger 输出引擎侧 diffuse/specular environment、multi-bounce、transmission 子项。
- Roofline 输出完整 scope 集合、register/LDS 估算、所有 owner memory。
- T1 增加 no-denoise/no-AO reference。
- T3 白炉阈值从 draft 2% 收敛到用户批准的 0.1% 物理门。
- `view-settled` 增加 GI SDF backlog、probe age、Surface Cache ready 和 PSO pending。

退出条件如下。

- 已知解析输入的 11 项闭合在工具自测中误差小于 `1e-5`。
- 1% 高亮错误、1% 黑洞错误、1% 透明错误都能被局部指标检出。
- top-20 owner 截断消失。
- 未运行 GPU，工具闭合只使用静态自测和已知数据。

### 阶段 1 资源与身份修复

范围包括以下项目。

- Surface Cache tombstone。
- GI hit material 完整 identity。
- ReSTIR reservoir full-PDF、normalization 和 HDR p_hat 分离。
- 统一 4/8 GiB Governor。
- 移除 `1000/60` 对流送发布的隐式控制依赖。

Kill criteria 如下。

- 4 GiB 10 分钟漫游，live + pending + retiring + staging 不超过 profile 上限。
- `retiredBytes` 在稳定漫游后不单调增长。
- 所有特性关闭后严格 `0 Pass / 0 B`。
- P99/Max 由真实 timestamp-query 统计，未使用 CPU wall time 代替。

### 阶段 2 Unified Screen Probe 与反射

最小实验使用 1080p、Sponza thin walls、metal sphere、roughness `0.04/0.15/0.35/0.6`、快速甩镜和 disocclusion。

通过条件如下。

- GI screen trace + SSSR trace 的 GPU union P50 减少至少 20%。
- `diffInd`、`specInd` 与独立 T0/T1 参考的分项误差不超过 0.1%。
- FLIP median 增量不超过 0.005。
- 原始镜面能量与无 trim VNDF 参考的相对误差小于 0.5%。
- 任何一项失败，保留当前双路径，不进入生产 owner 切换。

### 阶段 3 CWBVH8 近场精确命中

最小实验内容如下。

- 100 万条 incoherent rays。
- 0.05 m、0.1 m、0.2 m、0.3 m 薄墙和 alpha leaf。
- 32、64、128、256、512 层重叠 BVH。
- 静态、刚体动态、WPO 动态三类输入。

通过条件如下。

- 三角形 hit/miss 与独立 CPU/T0 oracle 一致率大于 99.9%。
- 4 GiB profile 零 spill，CWBVH working set 不超过 256 MiB。
- traversal GPU P50 不高于当前 binary BVH 的 70%。
- 12-entry stack 溢出率为零。溢出必须显式进入 SDF/unknown fallback。
- thin wall shadow、mirror hit 和 alpha coverage 的 FLIP 误差小于 0.02。

### 阶段 4 Visibility 与材质 ABI

最小实验包含以下负载。

- 200 万微三角。
- 10,000 个材质 program。
- 50% masked foliage。
- VT resident、VT missing、BC7 padded 三种采样。
- 解析 UV gradient 与 mip oracle。

通过条件如下。

- 当前 Native Surface 的 GPU union P50 不增加超过 5%。
- material PSO cold compile 总时长下降至少 30%。
- 解析 gradient、mip 和 alpha coverage 与 oracle 一致率大于 99.5%。
- 任何 `ref_cap`、`idx_tri_cap` overflow 都有可见 invalid/overflow 诊断，不允许静默减少三角形。

### 阶段 5 VSM、MegaLights 与局部光

最小实验包含以下负载。

- 128、256、512、1024 盏局部光。
- 25% 动态光、25% 动态遮挡体、10% WPO foliage。
- 1000 个可见 receiver tiles。
- 方向光静态缓存和动态缓存同时开启。

通过条件如下。

- 直接光解析贡献的有符号误差小于 0.1%。
- selected-light VSM pages 比逐光 VSM 少 50% 以上。
- 动态页失效 P99 不高于基线，Max 不超过 1.25 倍基线。
- 128 盏光的 shadow edge FLIP median 不增加超过 0.01。
- 任何 page、light、reservoir overflow 都进入分项账本。

### 阶段 6 物理材质、大气与发布闭合

最小实验包含以下材质和天气。

- IOR `1.0/1.33/1.5/2.4`。
- dielectric、metal、clearcoat、sheen、thin transmission、volume transmission。
- 湿润度 `0/0.25/0.5/1`。
- 云层直射、云影 GI、体积雾、雨雪和积水。

通过条件如下。

- 主表面、GI hit、reflection hit、Cycles 使用同一材质闭包。
- white furnace 误差不超过 0.1%。
- transmission 和 volume closure 不超过 0.1%。
- cloud shadow、GI sky miss、Froxel in-scattering 的能量误差不超过 0.1%。
- JOD、FLIP、14 项现象卡和动态视频门禁全部来自同一显示变换与同一分辨率。

---

## 终局判断

EEngine 当前已经跨过教学渲染器阶段，具备 GPU-driven visibility、Native Surface、FrameGraph、SDF GI、Screen Probes、VSM、ReSTIR、FSR3 和完整诊断骨架。当前距离 Cycles 95% 和 Roofline 终局的主要差距来自表示与归属。

- World SDF 需要 CWBVH8 近场精确几何。
- GI、SSSR、PrevLitHistory 需要一套无偏的命中、辐射度和时域 identity ABI。
- ReSTIR 和 VNDF 需要移除无 PDF 修正的硬截断。
- Material ABI 需要完成 OpenPBR/OpenGLTF transmission、IOR、sheen、anisotropy 和 volume。
- VT、VG、VSM、GI、SSSR、FrameGraph 必须服从一个统一的物理工作集 governor。
- Roofline 和 Cycles 诊断必须先修正归属、top-owner 截断、默认 denoise、局部均值闭合和缺失 T4。

在这些结构性问题完成前，继续调节 roughness 阈值、Karis 权重、SDF 步长、page budget 或历史窗口，只会改变缺陷的外观和统计分布。