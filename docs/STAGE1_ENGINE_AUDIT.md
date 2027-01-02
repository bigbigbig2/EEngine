# EEngine 第一阶段：全引擎深度源码审计、实机取证与模块处置清单

> **审计基准**：仓库分支 `master`（基线提交 `119defc60` + 本阶段诊断收口与冗余清理），目标硬件 **NVIDIA GeForce GTX 1650 Ti 4GB**（Windows / Chrome WebGPU Core，原生 1920×1080 DPR 1）。  
> **裁决标准**：严格以 [产品目标](PRODUCT.md) 与 [WebGPU 能力约束](WEBGPU.md) 为唯一准绳；全部结论基于源码直读、Blender Cycles 5.3 Full-AOV 物理标定与 GTX 1650 Ti 实机纯生产 GPU 剖析，原始失败与负面证据完整保留。

---

## 一、GTX 1650 Ti 4GB 实机多场景剖析与画质取证

所有性能数据均在**关闭调试视图与诊断捕获**的纯生产模式下，经机器独占锁串行采集（`perf.capture`，硬件 `timestamp-query` 原始刻度 `GCD = 32 ns` 未量化）；画质数据由统一标定流水线 `tools/diagnostics/calibrate.mjs`（Cycles 5.3 Full-AOV 独立重放 + 紧凑 SHA-256 身份哈希校验 + Stage A/B/C 能量闭合）实测。

### 1.1 四大旗舰场景纯生产运行状态、耗时与显存总表

| 场景 | 原生分辨率 | 运行状态 | GPU `prodUnion` P50 / P95 | Host Wall P50 | `nvidia-smi` 实占显存（增量） | `ResourceAccounting` 记账显存 | 核心结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `sponza` (`atrium`) | 1920×1080 | 运行（有尖刺） | **15.33 ms / 27.66 ms** | 5.97 ms | 1,583 MiB（+864 MiB） | 507.11 MiB | 超出 12.4 ms 挑战线 23.6%；`ImageTextureTranscoder` P95 尖刺达 **10.46 ms**；显存驱动/未记账开销约 +357 MiB |
| `lone-monk` (`cam.001`) | 1440×1080 | 运行（时钟锁死有效） | **20.83 ms / 22.12 ms** | 9.83 ms | 1,837 MiB（+1,097 MiB） | 690.31 MiB | 仅 75% 1080p 像素即超标 68%；光传输独占 **10.17 ms（48.8%）** 与 **271.5 MiB** 记账显存，仍伴随严重漏光与画质失效 |
| `classroom` (`renderCam`) | 1920×1080 | **第 0 帧硬崩溃** | N/A | N/A | N/A | N/A | `RendererCore.ts:3200` 抛出 `EEngine transport unavailable: straight spectral transmission / participating medium visibility`；现役生产链根本无法渲染含玻璃/介质的室内旗舰场景 |
| `barcelona` (`Camera`) | 1280×720 | **第 18 帧硬崩溃** | N/A | N/A | N/A | N/A | `HddaWorldGeometry.ts:653` 抛出 `HDDAGI geometry publication failed: flags=6, actual coarse=416176/524288, actual regions=13502/16384`；固定容量哈希表在真实建筑场景直接溢出致死 |

> **PSO 编译膨胀实测**（`lone-monk` 实机 `pipelinePreparationEvidence()`）：单场景启动共入队编译 **184 个 PSO**，其中 **64 个已完成却从未被使用（34.8% 浪费）**，累计 CPU 编译服务时间 **77.73 s**（墙钟 **20.68 s**），`PipelineCompilationQueue` 编码器猴补丁拦截次数 **`encoderWrapCount = 1,072`**。

### 1.2 热点 Pass 实测分解（P50 / P95）与显存归属

**`lone-monk`（1440×1080，`timingValid = true`，总 `prodUnion P50 = 20.83 ms`）**：
- **光传输域合计 `10.17 ms`（48.8%）**：`World probes/actual directional radiance` `3.10 ms`（P95 `4.51 ms`）+ `Transport/actual closest geometry and MASK` `2.63 ms`（P95 `3.46 ms`）+ `Primary incident/geometry adaptive screen gather` `1.92 ms`（P95 `2.71 ms`）+ `Native terminal closure` `0.86 ms` + `Optical sparse demand` `0.54 ms` + `Source BRDF & light selection` `0.41 ms` + `World probes schedule` `0.17 ms` + `Selected physical light visibility` `0.11 ms`。
- **几何与可见性域合计 `6.34 ms`（30.4%）**：`2B Fast HW MRT` `3.13 ms` + `first traversal` `0.92 ms` + `2B Depth+ID prepass` `0.88 ms` + `NativeSurface/compute-3` `0.47 ms` + `HW 1/8 VT Feedback` `0.33 ms` + `SW micro-tri raster + merge` `0.34 ms` + `NativeExecutionBins` `0.20 ms` + `VT Feedback end` `0.18 ms`。
- **延迟主光照 `1.55 ms`（7.4%）**、**时域重建 `NativeTaa + TSR block` `1.22 ms`（5.9%）**、**太阳阴影 `0.24 ms`**、**后处理与呈现 `0.38 ms`**。
- **记账显存前十（`690.31 MiB`）**：`WorldSceneQuery` **131.01 MiB**（含 2× CWBVH 元数据镜像）→ `UnifiedShadowSystem` **72.07 MiB** → `ViewGeometryExecution` **66.07 MiB** → `HDDAGI surface cache` **61.06 MiB** → `GPUTextureAllocator` **57.31 MiB** → `VirtualTextureResidency` **48.50 MiB** → `NativeTaaRuntime` **47.46 MiB** → `NativeSurface` **39.75 MiB** → `HDDAGI sparse geometry` **37.58 MiB** → `TextureResidency` **34.67 MiB**。

**`sponza`（1920×1080，总 `prodUnion P50 = 15.33 ms`）**：
- **光传输域 `4.84 ms`（31.6%）**：`Screen gather` `2.76 ms` + `World probes` `1.92 ms` + `Closure/schedule` `0.16 ms`。
- **几何与可见性域 `3.98 ms`（25.9%）**：`2B Fast HW MRT` `2.73 ms` + `Depth+ID prepass` `0.57 ms` + `first traversal` `0.30 ms` + `VT feedback + HZB` `0.37 ms`。
- **延迟光照 `Opaque deferred/environment` `2.75 ms`（17.9%）**、**时域重建 `1.28 ms`**、**后处理/环境/呈现 `0.89 ms`**、**阴影 `0.29 ms`**。
- **记账显存前八（`507.11 MiB`）**：`VirtualTextureResidency` **78.88 MiB** → `UnifiedShadowSystem` **72.07 MiB** → `NativeTaaRuntime` **63.28 MiB** → `GPUTextureAllocator` **52.69 MiB** → `NativeSurface` **47.67 MiB** → `TextureResidency` **37.33 MiB** → `HDDAGI surface cache` **30.69 MiB** → `NativeTemporalSeed` **23.76 MiB**。

### 1.3 `lone-monk` Cycles 5.3 Full-AOV 物理标定与单像素因果定位

在完成 AO 诊断去污染与语义修正后（`720×540`，Cycles 自闭合误差 `maxAbs = 1.66e-3`，`identityVerification.passed = true`，相机位置偏差 `0.0 m`）：

| 分量 / 诊断项 | 指标族 | 实测结果 | 来源类型 | 根因指向 |
| --- | --- | --- | --- | --- |
| `combined`（Post-TAA） | HDR-FLIP / EV | Mean **0.670**，P95 **0.974**，`darkEnergyRatio = 3.92×`，62.1% 像素偏亮 > +0.5 EV | `actual_captured` vs `independent_replay` | 间接光漏光 + 直接光阴影失配 + 法线偏差叠加 |
| `combined_pre_taa` | HDR-FLIP / EV | Mean **0.674**，`darkEnergyRatio = 4.01×`；TAA 前后 FLIP = **0.154**，静态相机 luma 漂移 **-3.20%** | `actual_captured` | 证明主误差来自渲染而非仅 TAA，但静态 TAA 本身亦有能量漂移 |
| `direct_diffuse` | HDR-FLIP / EV | Mean **0.109**，P95 **0.732**，**`darkEnergyRatio = 194.2×`** | `actual_captured` | 暗区直射漏光：阴影精度与几何/法线偏移导致本应全暗的角落收到直射光 |
| `indirect_diffuse` | HDR-FLIP / EV | Mean **0.711**，P95 **0.975**，**`darkEnergyRatio = 3.59×`**，64.6% 偏亮 > +0.5 EV | `actual_captured` | 见下方像素 `[27, 33]` 因果链与 bit-0 碰撞 / `HDDA_UNKNOWN` 穿透 |
| `indirect_specular` | HDR-FLIP / EV | Mean **0.705**，能量比 `0.765` | `actual_captured` | 所有非 delta 高光被迫共用 24×24 px 模糊的 4×4 粗糙探针 + L1 SH |
| `shading_normal` | 角度误差 | Mean **13.42°**，P95 **54.88°**，半球翻转 **1.13%（4,361 px）** | `actual_captured` | `oct8` 量化误差、双面/位移法线差异及微几何法线失真 |
| `albedo_diffuse` | CIEDE2000 | Mean **2.68**，P95 **9.61** | `actual_captured` | 表面编码/纹理过滤与参考材质存在局部色偏 |
| `transmission_total` / `volume_total` | 非同类量纲 | 标注 **`semantic_mismatch`**（Cycles 正光学辐射 vs EEngine 差分 delta）；Stage A 闭合误差 `1.10e-2`，Stage B P95 相对误差 `1.06e-3` | `semantic_mismatch` | 禁止再用 HDR-FLIP 机械对比正光学贡献与有符号合成差分 |

**单像素因果追踪实证（自动发现的 #1 Broad & #1 Peak ROI 峰值像素 `[27, 33]`，偏亮 `+9.87 EV`）**：
- `roi_pixel_pipelines.json` + `spatial_diagnostics.analysis.json` 直接抓取该像素真实 GPU 内部状态：
  - `sun = [0,0,0]`、`local = [0,0,0]`、`emit = [0,0,0]`，Stage A 闭合误差 `8e-6`，100% 误差来自 `diffInd = [0.0869, 0.0752, 0.0710]`（对应 `screenProbe.exactIrradianceNg = [0.809, 0.719, 0.698]`）。
  - 同帧空间快照：`surfaceCachePresentFaces = 6`，**`surfaceCacheCapturedFaces = 4`（2 面未捕获）**；**`worldProbeCornerCount = 8`，`positiveChebyshevCorners = 0`（全部 8 个包围世界探针均未通过切比雪夫可见性校验！）**，但 `worldProbeSampleIrradiance` 的 `fbW` 兜底分支无视切比雪夫直接泄露室外高亮天空辐射！
  - `gi-validity` 调试视图大面积亮洋红（`!local_visibility_complete || !incident_complete`）进一步印证边缘与家具缝隙处传输普遍不完整。

---

## 二、七类根因分类矩阵

严格区分问题本质，避免用局部参数修补掩盖架构缺陷：

| 根因类别 | 代表性实证与源码锚点 | 致命后果 |
| --- | --- | --- |
| **1. 算法设计错误** | ① **固定 20 cm / 1.6 m 全局哈希体素场（HDDAGI）**（`HddaWorldGeometry.ts:653`）；② **4×4 半八面体 + L1 SH 承担全粗糙度高光与清漆**（`screen_probe_gather.ts`）；③ **1-spp 无状态 RIS `PrimaryVisibilityPass`** 零时空复用与去噪；④ **24 帧陈旧 `History Resurrection` 与 `frozen_clamp`**（`NativeTaaRuntime.ts:1298,1588`）；⑤ **无界全屏 261 MiB 链表 OIT**。 | `barcelona` 直接容量溢出崩溃；高频反射发糊；动态光响应滞后 ~50 帧；多局部光噪点不可用；显存失控。 |
| **2. 物理语义错误** | ① **`HDDA_UNKNOWN` 当作透明/天空**：`relight_hdda_visible`（`hdda_surface_cache.ts:349-364`）连续穿透 3 次 `UNKNOWN` 后返回 `1.0`；`world_probe_field.ts:622-691,737` 跳过 `UNKNOWN` 直达天空并从 `sumW` 剔除未决像素；② **无物理依据固定比例兜底**：`screen_probe_gather.ts:225` 给未捕获墙面乘固定 `0.3 * INV_PI`、SSS 背面伪造 `0.35 * front`、`worldProbeSampleIrradiance`（`world_probe_field.ts:314`）`fbW` 兜底无视切比雪夫遮挡；③ **媒体/透明/地面草皮/Impostor 对 GI、云影、局部阴影盲视**；④ **G-Buffer 缺失 `metallic`/`ior` 引发 4 处矛盾的 `F0` 反推启发式**（`lighting_brdf.ts:620,658,1031`、`opaque_deferred_lighting.ts:4844,5066`）。 | 室内暗区 3.6×–194× 漏光；高 IOR 电介质误判金属、暗金属误判电介质；云影与雾无法进入 GI 与反射；草地/远景树零阴影。 |
| **3. 生产实现错误** | ① **致命位域碰撞（Smoking Gun）**：`HDDA_SURFACE_STORE_WGSL`（`hdda_surface_cache.ts:139`）把 `flags` 写入 bits `28..31`、量化坐标 `q.x` 写入 bits `0..3`，但 `sweep_faces`（`hdda_surface_cache.ts:294`）检测 `(cached.z & 1u) != 0u`——**永久冻结约 50%（所有偶 `q.x`）世界表面缓存的二次反弹与动态重光照**！② **曲面阴影灾难**：`native_sample_half_local_shadow_mask`（`native_local_lighting.ts:325-367`）对 2×2 邻域执行**按位精确 `oct8` 法线相等**且 `254.0` vs `255.0` 分母不匹配，在约 75% 曲面像素上直接失效；③ **WebGPU Core 8 崩溃**：`VsmCapabilities.ts:183`（被 `RendererCore.ts:3329` 强调用）在 `maxStorageBuffersPerShaderStage < 15` 时直接抛 `RangeError`（仅为已删除的 11 个 VSM 缓冲算尺寸！）；`PrimaryVisibilityPass` 与 `SharedShadowVolumePass` 分别需 `9+` 与 `11–14` 个存储缓冲；④ **配置语义串台**：`OpaqueDeferredLightingPass.ts:214,509,2610` 读原始 `profile.ambientOcclusion === "off"` 而非实际生效状态，导致 `standard` 预设误关内联大气透视与解析雾；⑤ **VT Feedback 三重 Bug**：`native_packet_visibility.ts:1954` 1/8 HW VT Feedback 零 Alpha-Test 导致镂空树叶擦除背景反馈；`fold_hw_feedback`（`virtual_texture.ts:1323`）缺页回退时不标记粗页 `used` 致回退页被误驱逐；⑥ **缺失需求闭环**：`PrimaryIncidentGather.ts` 未绑定 `demandMarks`，屏幕探针无法请求补采缺失世界面；⑦ **GPU 竞争与编号偏差**：`hdda_geometry_raster.ts:791,815` 三角形索引 `atomicMax` 偏差与 bucket-7 数据竞争；⑧ `StandardMaterial.hash()` 漏掉全部 13 个 OpenPBR 1.1 属性；⑨ `ModelInstance.ts:297` 动画每节点每帧 `new Float32Array(16)` 产生 GC 抖动。 | 50% 世界缓存永不更新；曲面局部阴影大面积黑死；标准 Core 8 设备启动即报错；树叶/远景模糊抖动；动画 GC 卡顿。 |
| **4. 信息表达能力不足** | ① `oct8` 法线精度仅 `0.4–0.9°`；② `RT1.a` 用 `sqrt(roughness)` UNORM8 浪费码位 `1..11` 且劫持 `0` 为 `F90==0` 哨兵；③ Slab 2 中 `subsurface` 与 `thinFilm` 碰撞、`RT3_AUX` 中 `anisoTangent` 覆盖 `coatNormal`；④ **Skinning 与 Morph Targets 完整度 0%**（`load_gltf.ts:300`、`gltfAnimations.ts:48` 直接抛错，`deformationRevisions` 为空壳）；⑤ `hasOpticalVirtualMotion: false` 硬编码（`RendererCore.ts:5227`）；⑥ `glassOptical` 仅限凸面 1-spp 且强制写 `reactive=1.0` 杀死 TAA。 | 法线与高光精度天花板过低；材质特性互斥丢数据；无角色/骨骼动态变形能力；光滑反射严重拖影。 |
| **5. GPU 执行与工作组织低效** | ① **风动几何单帧高达 7× HW 光栅化**（Phase 1 四次 + Phase 3 恢复三次），且对风动网格彻底关闭 HW 三角形剔除（`view_geometry_route.ts:747`）；② **1080p 下 `SparseTileClosurePoolAbi`（2,696 LOC）的讽刺**：`fullSingleWaveEligible`（`NativeSurface.ts:660-683`）直接分配 100% 稠密池（32.7–64.3 MiB），绕过了 8-Wave 溢出却仍支付双重预分配原子与异步 `mapAsync`；③ **所有 HDDA 射线线性扫描 `unresolvedBounds` AABB**（`hdda_sparse_geometry.ts:411`），叠加 5 处全表线性扫描；④ **Spec B 无条件浪费 16 MiB `#swSurviving`**（`ViewGeometryExecution.ts:1341-1359`），`productEpoch` 一变便整套重建 130 MiB 工作区；⑤ **无条件浪费 5.93 MiB `resurrectBuffer`**（1:1 原生分辨率从不绑定）；⑥ **184 PSO 启动编译 + 64 个零使用 + `PipelineCompilationQueue` 猴补丁 1,072 次**；⑦ **Active Pass 绕过全部 3 层 BindGroup 缓存每帧新建**（`GroundCover`、`IncidentTransport`、`GiSceneQuery`、`HddaSurfaceCache`、`OctahedralImpostor`）；⑧ `sunShadowMask` 用 `rgba8unorm` 仅写 `.r` 浪费 75% 带宽。 | 几何光栅占帧时 30%+；光传输每帧 10 ms 仍低质；动态场景复杂度退化为 $O(N)$；冷启动 20+ 秒；显存与带宽双重浪费。 |
| **6. 跨模块重复计算与数据镜像** | ① **6 套并行几何表达（未含 HDR/TAA/GI/后处理已占 ~1.0–1.8 GiB 峰值潜力）**：VG 驻留池 + 4 套独立 Shadow `ViewGeometryExecution`（140–264 MiB）+ `GiSceneQuery` CWBVH-8（且 **2× `CoreMeta` 镜像** 复制整份数据仅为了迁就缓冲槽位，`GiSceneQuery.ts:1383,3195-3328` 吞掉 50% 预算！）+ 第 4 套 `HddaWorldGeometry` 体素化 + 孤立 `GroundCoverPass`（1,852 LOC）与 `OctahedralImpostorPass`（4,203 LOC，+25 MiB 额外全屏纹理）；② **5 套割裂反射/玻璃/透明路径**：Screen-Probe 4×4 + `exactOptical` + `glassOptical` + Layered/LinkedList OIT（261 MiB）+ Separate Translucency（39.55 MiB 独立 R5 历史）；③ **5 份重复大气/雾求值代码**；④ **5 份 OpenPBR 直接光 BRDF 与 8 份局部光循环**；⑤ **3 套重复 HDDA 步进器**；⑥ **7+ 份 CPU 场景/实例镜像**。 | 显存被同一场景几何吃掉 3–5 遍；同一光照/雾/BRDF 逻辑多处漂移且无法共享结果；任何修复必须改 N 处，改一处坏三处。 |
| **7. 工程组织、API 与历史包袱** | ① **超级上帝类**：`RendererCore.ts`（**6,352 LOC**，10 种职责混杂、42 段 PSO 键、1,400 LOC `renderFrame()`）、`SceneFrameGraph.ts`（**3,356 LOC**，48 处 Pass 拼装、可变节流状态锁死在缓存闭包内）、`NativeTaaRuntime.ts`（**5,999 LOC**）、`OpaqueDeferredLightingPass.ts` + `opaque_deferred_lighting.ts`（**8,638 LOC**，其中 Pass 2A ~2,900 LOC 在任意局部投影光开启时 100% 死代码）；② **约 1,000+ LOC Blender 场景过拟合硬编码**（`InternalAuthored*` 8 文件 1,026 LOC）穿透核心 PSO 键；③ **33 个 `CaptureOverrides`（含 27 个 `revert.*` 历史开关）污染 17 个生产文件**；④ **~2,500+ LOC 已退役 VSM/SIGMA 与 1,514 LOC 死代码 `GpuAssetStore`**（在 `GraphicsContext.ts:251-253` 无条件实例化分配 11 个死 GPU 缓冲）；⑤ **`mergeRendererConfig({})` 隐式陷阱**（空对象默认开 `standard`，传 `{ bloom: true }` 反而不开）；⑥ **OEngine 混淆遗留类**（`iu/zu/hu/xu/bu`）与启动时即编译死 Compute PSO 的 `GPUIndexedRecordTable` / `GPUCollectionLimits`。 | 认知与维护复杂度指数爆炸；重构阻力极大；大量死代码持续占内存、占编译时间、引入隐蔽回退与 API 语义陷阱。 |

---

## 三、全引擎四域源码审计摘要

### 3.1 几何、VG、VT、动态变形与可见性域
- **可保留核心资产**：`OEGPACK 7` 资产格式与离线/Web 烘焙器、`VirtualGeometry` 网格簇（meshlet）与流式驻留核心算法、HW/SW 混合光栅分流与两阶段 HZB 遮挡剔除思想、`VirtualTexture` 物理页池框架。
- **结构性顽疾**：
  1. `ViewGeometryExecution` 在主视图与 4 套阴影视图间重复实例化（每套含独立剔除/存活/间接缓冲），且 Spec B 固定分配 16 MiB 空置 `#swSurviving`；`productEpoch` 变化即触发 130 MiB 整套销毁重建（`PackedVisibilityPass.ts:242-261`）。
  2. `GroundCoverPass` 与 `OctahedralImpostorPass` 脱离主可见性/阴影/GI 管线，自建全屏 depth/vis 目标且 `encodeVsmShadows` 零调用者（零投射阴影）。
  3. `GiSceneQuery` 为兼容 Core 8 存储缓冲上限采用暴力整包 `copyBufferToBuffer` 2× 镜像（`lone-monk` 单此项吃掉 `131.01 MiB`）。
  4. VT Feedback 存在漏 Alpha-Test、回退页不标 `used` 致驱逐抖动、Halton 64 帧周期与 `holdWindow` 不匹配三大硬伤；`GeometryProductMultiRuntime.ts:360-380` 含 $O(N)$ 线性扫描。
  5. Skinning/Morph 为零实现，动态变形只支持刚体矩阵与程序风动。

### 3.2 材质、G-Buffer、直接光与阴影域
- **结构性顽疾**：
  1. `SparseTileClosurePoolAbi.ts`（2,696 LOC）在 1080p 4GB GPU 上实际退化为全稠密缓冲，失去设计初衷却保留了最复杂的双阶段预分配与异步回读成本。
  2. G-Buffer 丢弃 `metallic`/`ior`、压缩 `oct8` 法线、复用/碰撞 `subsurface`/`thinFilm`/`anisoTangent`/`coatNormal` 槽位；`StandardMaterial.hash()` 遗漏全部 OpenPBR 1.1 字段。
  3. Pass 2A（6-Pass 拆分，~2,900 LOC）在任何局部投影光启用或局部光数 > 24 时 100% 死路径；`prepareEnv()` 预先编译未使用的 monolithic 与 wave 变体。
  4. `native_sample_half_local_shadow_mask` 因 `oct8` 按位相等检测导致曲面局部阴影大面积失效；`PrimaryVisibilityPass`（31.6 MiB @ 1080p）为 1-spp 无状态 RIS 且超 Core 8 缓冲限制；`UnifiedShadowSystem` 在风动场景完全关闭静/动拆分且排斥 `RectAreaLight`；`VsmCapabilities.ts` 残留导致 Core 8 设备硬报错。

### 3.3 光传输、光学反射/玻璃、介质与时域重建域
- **结构性顽疾**：
  1. **HDDAGI + World Probe + Screen Probe 三层叠床架屋**：实测在 `lone-monk` 耗费 `10.17 ms` + `271.5 MiB` 记账显存，在 `barcelona` 直接哈希溢出崩溃，在 `classroom` 被准入拦截崩溃。叠加 bit-0 冻结 50% 缓存、`HDDA_UNKNOWN` 穿透 3 层返回 `1.0`、Chebyshev `fbW` 兜底泄光、屏幕探针无法写入 `demandMarks`、以及固定 `0.3 * INV_PI` 兜底五重硬伤，已在算法与工程双重层面彻底证伪。
  2. **光学与透明五分天下**：低频 4×4 高光、`exactOptical`（仅 delta 镜面）、`glassOptical`（1-spp 凸面 + 杀 TAA）、OIT（261 MiB 链表池 + 零 GI/零局部影）、Separate Translucency（39.55 MiB 独立 R5 历史 + 零 GI/零局部影）。
  3. **参与介质 5 份代码重复且双向失明**：雾/云影未接入世界光传输，世界 GI 未馈入 Froxel 雾散射；默认 heightFog 开启 `skyContribution > 0` 甚至触发 `transportAvailability()` 拒绝。
  4. **时域重建 `NativeTaaRuntime.ts`（5,999 LOC）**：1:1 空耗 5.93 MiB `resurrectBuffer`，`frozen_clamp` 与 `History Resurrection` 引发长达 24–50 帧的动态光照滞后与错误复活，且缺少反射虚拟运动向量支持。

### 3.4 中央编排、GPU 基建、公开 API 与工具/治理域
- **可保留优良基建**：`FrameGraph` 核心 DAG 编译器（清理 ~300 LOC 死 DOT/OkLab 代码后非常干净）、`PreparedPipeline`、`WebGpuDevicePlan`、`ResourceAccounting`、`OffsetAllocator`、`GpuBindGroupResourceCache`、`tools/ecp.mjs` 与 `AgentBridge` + `EcpAuditReadback` + `calibrate.mjs` 统一诊断栈。
- **结构性顽疾**：
  1. `RendererCore.ts` 与 `SceneFrameGraph.ts` 合计 9,708 LOC，承担了从资源管理、图拼装、PSO 编译、热更新、诊断钩子到相机/曝光的所有职责。
  2. 211 处 `createBindGroup` 分散在 3 套并存缓存与多处每帧无缓存裸建之间；`GPUDescriptorCaches` / `GPUBufferWrapper`（含 OEngine 混淆类）、`GPUCollectionLimits`、`GPUIndexedRecordTable`、`PipelineCompilationQueue`（1,019 LOC 猴补丁）纯属负资产。
  3. 本阶段已直接删除 27 个失效/重复的诊断、旧审计、退役 V4/M0/T1 脚本与测试，并将 `eengine-mcp.mjs` 与 `tools/diagnostics/README.md` 收敛至唯一统一诊断入口 `calibrate.mjs` + `calibrate-aov.py` + `rerun-bridge.py` + `webgpu-inspector-client.mjs`。

---

## 四、全工程 Keep / Merge / Refactor / Replace / Delete 处置总表

> **说明**：本表为第二阶段整体骨架重构的直接执行清单；阶段一仅执行诊断收口与工具/文档减法，生产模块替换统一在第二阶段按 [ARCHITECTURE.md](ARCHITECTURE.md) 迁移顺序施工。

| 处置 | 模块 / 路径范围 | 现役规模（估算） | 处置理由与去向 |
| --- | --- | --- | --- |
| **KEEP（保留核心）** | `engine/src/framegraph/FrameGraph.ts`（去死辅助）、`gpu/PreparedPipeline.ts`、`gpu/WebGpuDevicePlan.ts`、`gpu/ResourceAccounting.ts`、`gpu/OffsetAllocator.ts`、`gpu/GpuBindGroupResourceCache.ts`、`OEGPACK 7` 烘焙与解码链、核心 `VirtualGeometry` 驻留池与 `VirtualTexture` 物理页管理器、`tools/diagnostics/calibrate.mjs` / `calibrate-aov.py` / `rerun-bridge.py` / `render_aov_bundle.py` / `webgpu-inspector-client.mjs`、`tools/ecp.mjs`、`tools/audit/{arch-audit,nsight-bridge,shader-isa-audit,perfetto-trace-audit}` | ~12k LOC | 架构干净、直接服务产品目标或已建立可信实证能力，继续作为 v2 核心底座 |
| **REFACTOR（定向重构）** | `Scene` / `GpuScene` / `ModelInstance` / `InstanceSet`（消灭 7+ CPU 镜像与每帧 GC）、`VirtualTexture` 反馈与驱逐（修复 Alpha-Test、回退页标记、Halton/hold 周期）、`StandardMaterial`（补全 OpenPBR 1.1 hash 与显式参数）、`RendererConfig`（消除 `{}` 隐式分支与四向漂移）、`AgentBridge` / `EcpAuditReadback`（对齐 v2 六域新产物） | ~14k LOC | 职责合理但存在明确实现缺陷、状态冗余或语义漂移，原地收口 |
| **MERGE（合并收敛）** | ① 4 套 Shadow + 1 套 Main `ViewGeometryExecution` → **1 套串行复用 `TraversalWorkspace`**；② `GroundCoverPass` + `OctahedralImpostorPass` → 并入统一几何可见性/阴影/材质通道；③ 5 份 `aerial/fog` 求值代码 → **1 份 `media_eval.wgsl`**；④ 5 份 OpenPBR 直接光 BRDF + 8 份局部光循环 → **1 份 `openpbr_direct.wgsl`**；⑤ 3 套 BindGroup 缓存 + 无缓存裸建 → 统一 `GpuBindGroupResourceCache`；⑥ 2 份延迟/环境管线拼装与 68 Pass 碎片 → **6 个声明式 Domain Feature Modules** | 合并后净减 ~18k LOC，VRAM 降 ~250–350 MiB | 消除多套重复表达、重复缓存与行为漂移 |
| **REPLACE（彻底替换）** | ① `RendererCore.ts`（6,352 LOC）+ `SceneFrameGraph.ts`（3,356 LOC）→ **极薄 `Renderer` 组合器 + 6 域模块**；② `SparseTileClosurePoolAbi.ts`（2,696 LOC）+ 8-Wave POPC → **VisBuffer 优先 + 2 级 Compute 材质分类与无碰撞 32 B/px G-Buffer**；③ `GiSceneQuery` 2× `CoreMeta` 镜像 + `HddaWorldGeometry` + `HddaSurfaceCache` + `WorldProbeField` + `ScreenProbeGather` + `PrimaryIncidentGather` → **单份无镜像 VG-Direct CWBVH-8 + 级联 Sparse Brick SDF + 需求驱动世界表面辐射缓存（Surfel/Card）+ 屏幕自适应终聚**；④ 5 套反射/玻璃/OIT/分离透明 → **粗糙度自适应 GGX VNDF 混合反射 + 统一多弹次折射光学 + 有界深度有序透明**；⑤ `PrimaryVisibilityPass` + 死 Pass 2A → **统一阴影图集 + 时空复用 ReSTIR DI**；⑥ `NativeTaaRuntime.ts`（5,999 LOC）→ **精简自适应时空重建（支持虚拟反射运动、废除 `frozen_clamp` 与 24 帧复活）** | 替换后净减 ~30k+ LOC，VRAM 降 ~400–600 MiB | 根治 10.17 ms 低质光传输、`classroom`/`barcelona` 崩溃、261 MiB OIT 爆炸与 50 帧动态拖影 |
| **DELETE（彻底删除）** | ① **本阶段已删**：27 个失效/重复诊断、审计、退役 V4/M0/T1 脚本与测试；② **阶段二 M0 立即删除**：`GpuAssetStore.ts`（1,514 LOC，分配 11 死缓冲）、`GeometryAssetPackage.ts`（2,321 LOC）+ `GeometryHierarchy.ts`（885 LOC）+ `oegpack_v4_decode.ts`、全部退役 VSM/SIGMA 与 `VsmCapabilities.ts`（~2,500 LOC）、`InternalAuthored*.ts` 8 文件（1,026 LOC）、`CaptureOverrides` 27 个 `revert.*` 开关、`GPUDescriptorCaches` / `GPUBufferWrapper`（OEngine 混淆类）、`GPUCollectionLimits`、`GPUIndexedRecordTable`、`PipelineCompilationQueue` 猴补丁（1,019 LOC）、死 Pass 2A 6-Pass 代码（~2,900 LOC）、死配置 `screenSpaceReflections` / `VsmSettings` / `fsr3_enabled` 别名、`validation/` 退役 V4/旧门禁资产 | 阶段二额外删除 > 15k LOC | 纯历史包袱、死代码、场景过拟合补丁与负价值防御层，删后零产品能力损失 |
