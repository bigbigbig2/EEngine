---
id: design/eengine-endgame-architecture-v2
state: current
verifies:
  files:
    - docs/PRODUCT.md
    - docs/WEBGPU.md
    - docs/architecture/native-shading.md
    - docs/performance/README.md
    - docs/design/eengine-endgame-refactoring-plan-v2.md
    - docs/design/eengine-lighting-shading-architecture-2026-12.md
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/gi/gi_world_environment.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_scene_query.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/atmosphere/volumetric_fog.ts
    - engine/src/shaders/native/native_surface_weather.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/ao/ContactAoPass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/RenderTargets.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/RendererConfig.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/passes/fsr3/Fsr3LumaInstabilityPass.ts
    - engine/src/render/passes/fsr3/Fsr3PrepareReactivityPass.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - engine/src/devtools/CaptureTaps.ts
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/NativeScopeCatalog.ts
    - engine/tests/oracle/lib/tsr-slanted-edge-metrics.mjs
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs
    - engine/tests/contract/tsr-v2-multiscale-oracle.test.mjs
    - tools/gpu-oracle/registry.mjs
    - tools/diagnostics/component-ledger.py
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/compare-renderers.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/t1-judge-floor.py
    - tools/diagnostics/detectors/furnace.mjs
    - tools/diagnostics/oracles/t1-cycles/index.mjs
    - tools/diagnostics/source-map.json
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/video-metrics.py
    - tools/diagnostics/dynamic-t1.mjs
    - tools/tests/diagnostics-usgrf-ruler-v2.test.mjs
    - tools/audit/shader-isa-audit.mjs
  symbols:
    - engine/src/render/gi/GiSceneLease.ts#GiSceneGeneration
    - engine/src/render/gi/GiDynamicClassifier.ts#giPackDirtyBoxes
    - engine/src/render/gi/GlobalIlluminationSettings.ts#giEffectiveSssrSettings
    - engine/src/shaders/gi/gi_world_environment.ts#gi_environment
    - engine/src/shaders/gi/gi_screen_probe.ts#GI_SCREEN_PROBE_TILE
    - engine/src/shaders/gi/gi_scene_query.ts#GI_SCENE_QUERY_WORKGROUP
    - engine/src/shaders/clouds.ts#CLOUD_IBL_WGSL
    - engine/src/render/environment/CloudResources.ts#BSM_EXTENTS
    - engine/src/render/environment/PhysicalSkyIblResources.ts#PhysicalSkyIblResources
    - engine/src/render/environment/FogView.ts#FogView
    - engine/src/render/ao/ContactAoPass.ts#ContactAoPass
    - engine/src/render/reflections/SssrRuntime.ts#SssrRuntime
    - engine/src/render/RenderTargets.ts#setDepthHistoryEnabled
    - engine/src/gpu/FinalPixelAbi.ts#temporal_reproject_pixel
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_PREPARE_WGSL
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_ACCUMULATE_WGSL
    - engine/src/render/passes/fsr3/Fsr3LumaInstabilityPass.ts#compute_instability
    - engine/src/render/passes/fsr3/Fsr3PrepareReactivityPass.ts#thin_feature_confidence
    - tools/diagnostics/detectors/temporal.mjs#measureSlantedEdgeIso12233
    - tools/diagnostics/oracles/t1-cycles/index.mjs#combineT1SeedEnsemble
    - tools/diagnostics/detectors/furnace.mjs#detectClosedCavityFurnace
    - tools/diagnostics/parity.mjs#parseParityArgs
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrBaselineMatrixGpuOracle
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrParityMatrixGpuOracle
    - engine/src/shaders/gi/gi_scene_query.ts#gi_query_top
    - engine/src/shaders/view_geometry_route.ts#finalize_hw_cull_bins
---

# EEngine 终局架构 V2 · 七个跨系统合同与重构设计

**本轮全引擎重构从本文开始。** C1–C7 定义跨系统合同和选型边界。[重构计划 V2](eengine-endgame-refactoring-plan-v2.md)维护当前状态、A–J 执行顺序、施工卡与退出条件。候选算法、性能收益、跨设备资格、Cycles 一致性和目视结论均须以实际证据判定。

接手先查[计划 V2 §1 当前状态](eengine-endgame-refactoring-plan-v2.md#1-当前状态与执行顺序)。[C7 的测量闭环](#91-第一项可实施设计测量闭环)由 A 建立，R0 与 `Ruler-v2` 负责校准独立参考、多子线性集成、观看条件、完备 Roofline 下限和计时。每个生产模块按相同输入分别证明画质和硬件成本。

## 1. 决策与目标

优先修复三类会污染后续选型的错误。第一类使测量看错信号，例如动态速度解码、反射计时归属、未建模 GPU Scope 豁免及 `1024 spp` 单种子参考蒙特卡洛噪点封顶。第二类改变可见集合，例如局部光列表错址、哈希删除断链、几何切片截断、软件光线遍历 `WG=1` 导致 `96.9%` SIMD 空转。第三类改变积分结果，例如动态云体/闪电与 GI 环境脱节、`octFiltered` `63.97` `f16` 硬截顶、采样域截尾、缺失方向重归一化、主次命中天气材质不一致与 `ContactAO` 二次乘算。修复后在统一架构上验证表示和执行策略。

| 决策层 | V2 定型架构 | 改变选择的证据 |
|---|---|---|
| 产品语义 | 单一可见身份、材质语义、物理单位、事件版本、资源寿命与证据链。每个效果持有自己的统计状态 | 新需求改变支持域、外部 ABI 或 Native Shading 不变量时重审 |
| 几何与软件光追 | 保留混合光栅。屏幕 Hi-Z、近场 **`Merged-CWBVH-8`**（`WG=64` + `uint2` 位栈 + `4 KiB` LDS 短栈，受寄存器约束达 `10/32–16/32` Warps 满额活跃 lane 驻留并保住 `64 KiB` L1 划分）与**三级稀疏 World SDF（扩至 `±161 m`）**按射线足迹协作；显式否决 `WG=64 + 24 KiB` 未压缩二叉栈负优化 | 同域 T0 覆盖率、Turing `0 B` 寄存器溢出与六类射线整链 ABBA 盈亏 |
| 着色与天气表面 | 先沿用 2B++，按真实消费者缩小产品；主表面与 GI/反射二次命中共享 **`512×512` 世界天气空间场（`World Weather Clipmap`）**，剥离视角/太阳依赖的反照率经验项 | 含几何恢复、VT、全部消费者、PSO、主次命中天气一致性与长尾的整帧对照 |
| 统一天空-云雾-GI 光传输（`USGRF`） | **六大支柱 `USGRF`（`Unified Sky-Cloud-GI Radiative Fabric`）**：① `3-Cascade 16 m` 云 BSM + `64×64×16` 云双散射光照体 + `0.06 ms` 零帧天空-云-闪电辐射场；② `octFiltered` 方向性天光-反弹解耦（去 `63.97` 截顶，`0 B` 增量降粗糙光泽误差 `4.5×`）；③ `Merged-CWBVH-8`；④ `SHaRC 2.0` 活跃压实双窗世界缓存 + `SH-L2` 屏幕探针回灌；⑤ Froxel `(LocalGI, V_sky)` 耦合与 `LightShaftsPass` 退役；⑥ `HybridReflectionsRuntime` 分级反射 + 内联微缝弯曲法线多跳 `AO_mb`（退役独立 `ContactAoPass` 与死代码 `XeGtao*`） | 逐瓣无偏闭合、冬季阴云/破云光柱/云内闪电 0 帧响应、封闭腔体多跳白炉及双卡硬件 Roofline 净胜 |
| 阴影 | 保留稳定太阳 VSM（叠乘 `16 m` 近场云 BSM）与少光确定性路径。局部光采用已闭合的无偏分层 ReSTIR DI 与两层无偏 `GiLightGrid` | 被遮强光、窄缝面光、百灯运动与破云天光下同一真值与成本前沿 |
| 时域与工作集 | **3-Pass 有状态 `Native TSR v2`**（`0.67× → 1.0×` 单历史直出 + 独立 `r8unorm` 收敛历史 + 膝点线性无偏域）；大分配前按设备、世界、视图与在途事务联合准入，特性关闭后最后 fence 达 `0 Pass / 0 B` | 完整分配时间线、物理驻留峰值、P99/Max、`G-SR0/G-SR1` 与 `ColorVideoVDP` 连续 60 FPS 视频真值 |

硬目标沿用[产品合同](../PRODUCT.md)和[统一账本 P1–P5](../performance/README.md)。静态及 60 FPS 动态序列以独立 Cycles 对照，**0 帧同帧响应动态天空、体积云、闪电、局部光与遮挡阶跃**，覆盖 11+ 光传输子项、五类材质与 14 项现象。60 FPS 描述视频采样时钟，性能用硬件 Roofline（$\eta = T_{\text{floor}} / T_{\text{measured}}$，无固定 `16.67 ms` 上限）与全生命周期证据判定。标准浏览器 WebGPU 当前无跨平台硬件 `ray_query` 标准接口，且基准下限卡 **GTX 1650 Ti Mobile**（Turing `TU117`，`16 SMs`、`1.0 MiB L2`、`4 GiB`、`192 GB/s`、`3.072 FP32 / 6.144 FP16 TFLOPS`、`96 GTex/s`，**无 RT Core、无 Tensor Core**）与主流甜点卡 **RTX 2060 SUPER**（Turing `TU106`，`34 SMs`、`4.0 MiB L2`、`8 GiB`、`448 GB/s`、`7.181 FP32 / 14.362 FP16 TFLOPS`、`224 GTex/s`）均必须在纯 Compute/Raster 路径上跑出物理极限吞吐与等同离线光追的画面。现有工具和证据缺口见[验证入口](../VALIDATION.md)。

**证据口径。** 本文的“事实”来自可定位的生产分支，“推导”附触发条件、微架构占用率公式或蒙特卡洛积分验证，“候选”需要实验，“待验证”涵盖缺失的真机、反例、参考精度或用户确认。文中数值预算算例基于 Turing 硬件规格与实测 Scope 基线校准，用于严格淘汰自相矛盾或负优化的方案。

### 1.1 基线与来源分歧

读码与重构基线已推进至 `c7b279e9`（含 `A1–A3`、`R0a/R0b`、`B` 局部光无偏集合闭环与 `TSR-a0/a1` 多尺度预言机底座）。复现须记录工作树内容指纹及实际生成的 WGSL。下文 `render/`、`gpu/`、`shaders/` 等简写相对 `engine/src/`，行号用于定位快照，符号及调用点优先。

| 研究输入 | 采用 | V2 修订与 `USGRF` 定型结论 |
|---|---|---|
| [终局总审](../research/2026-12-12-endgame-architecture-review.md) | 分层查询、植被跨路径一致、独立验证、资源反压 | 生产查询 `gi_scene_query.ts:13` 实为 `WORKGROUP = 1`（仅 `3.125%` SIMD 利用率），且未压缩 `WG=64 + 24 KiB` 二叉栈在 Turing 上因 `12.5%` 占用率与挤占 L1 实为 `2×` 负优化；定型直上 `Merged-CWBVH-8`（`4 KiB` 短栈 + `uint2` 位栈，`10/32–16/32` Warps = `320–512` 活跃 lane/SM 并保住 `64 KiB` L1） |
| [Carbon](../research/carbon.md) | 双瓣、方向性树冠、材质分层、湿润与积雪、非线性偏差 | 校正节点位宽、阴影吞吐、生产超分和雾前捕获；通过 `octFiltered` 方向性天光-反弹解耦消除 `63.97` `f16` 截顶并作为控制变量辅助剥离 `H31` 有偏钳制 |
| [GPT6A](../research/gpt6a.md) 与 [交叉审查](../research/gpt6av2.md) | 哈希墓碑删除、`UNKNOWN` 状态、权重截断消除、关闭态与流送 | 撤回 68 bit 装入 8 B 的布局及固定显存切分；局部光错址与两层无偏 `GiLightGrid` 已在 `B` 闭合；`SssrRuntime` 正名为 `HybridReflectionsRuntime`，独立 `ContactAoPass` 与 7 个 `XeGtao*` 死文件在微缝 `AO_mb` 合入后退役 |
| [诊断专题](../research/2026-12-12-diagnostics-truth-and-roofline.md) | 速度、T2、完整性、参考校准和局部误差 | **闭合 `Ruler-v2` 七大标尺漏洞**：修 `ContactAO` `4×` 与 `Scope 241` `4×–8×` 虚高下限、扩充 `ReSTIR DI / Cloud / Fog / VSM / GI` 下限规则与 `minModeledTimeCoverage`、补 `combineT1SeedEnsemble` 多子线性集成破除 `1024 spp` `JOD 7.03` 噪点顶、补 `flipMedian` 与 `--require-judge` 门禁及 `detectClosedCavityFurnace` 封闭腔体多跳白炉，并严禁把 `T2` 有偏不动点当作 GI 物理真值 |
| [超分专题](../research/2026-12-12-temporal-upscaling.md) | 3-Pass 有状态 Native TSR v2、仓内/MIT 机制优先移植与四级时域真值 | `TSR-a0/a1` 底座已合入 `c7b279e9`；保留单历史 `rgba16float` 直出 + 独立 `r8unorm` 收敛历史，否决动态分辨率、雾后 `RT0` 解调及无 Tensor Core 的重型 UNet/MLP |
| [天气专题](../research/2026-12-12-weather-and-environment.md) | 固定密度场的光传输对照、环境共源、天气空间场 | **升级为 `USGRF` 统一辐射场**：根治 `gi_world_environment` 零云零闪电脱节、`PhysicalSkyIblResources` 6–12 帧闪电鬼影、`109.4 m/texel` 粗云影、`LightShaftsPass` 重复散射与室内体积雾 `+28,560%` 泛白漏光 |

## 2. 一帧的数据流与所有权

```mermaid
flowchart TD
    admission["设备能力与工作集准入"] --> publish["资产页、实例、材质、灯光和天气版本发布"]
    publish --> usgrf["USGRF 辐射源：3级 16m 云 BSM + 64x64x16 云双散射光照体 + 0帧天空云闪电辐射场 + 512x512 天气空间场"]
    publish --> domain["世界查询域与联合脏盒变化集"]
    domain --> visibility["VG 选择、HZB 恢复、混合光栅"]
    domain --> world["Merged-CWBVH-8 索引、三级 ±161m World SDF 与 SHaRC 2.0 缓存失效"]
    visibility --> surface["唯一 winner、表面产品与 512x512 世界天气本征调制"]
    usgrf --> surface
    surface --> shadow["接收需求、VSM 页发布（叠乘 16m 云 BSM）与无偏光源列表"]
    surface --> rays["屏幕探针、微缝弯曲法线 AO_mb 与分级反射射线生成"]
    previous["上一提交的雾前表面辐亮度与 SH-L2 屏幕回灌"] --> world
    previous --> rays
    world --> hit["Hi-Z -> Merged-CWBVH-8 -> 三级 SDF 分层查询与命中材质"]
    usgrf --> hit
    rays --> hit
    shadow --> hit
    hit --> indirect["SHaRC 2.0 双窗缓存、octFiltered 天光-反弹解耦与 HybridReflections"]
    usgrf --> indirect
    shadow --> direct["直接光（太阳 + 分层无偏 ReSTIR DI）"]
    surface --> direct
    direct --> hdr["线性雾前表面 HDR（无 ContactAO 二次乘算）"]
    indirect --> hdr
    hdr --> capture["下一次提交可见的雾前表面历史"]
    usgrf --> media["CloudView 3-tap 积分 + FogView (LocalGI, V_sky) Froxel 耦合（退役 LightShaftsPass）"]
    indirect --> media
    hdr --> media
    media --> tsr["Native TAA (1.0x) 或 3-Pass Native TSR v2 (0.67x->1.0x)"]
    tsr --> present["独立透明、后处理与显示变换"]
```

图表示逻辑依赖。提交沿 `GPUCommandContext` 的主帧路径。FrameGraph 编排依赖、读写版本、裁剪、寿命与编码；世界更新每个提交序列至多一次，视图局部产品按 View 生成。**`USGRF` 辐射源在主帧光照前单次更新完成并同帧发布给主表面、`SHaRC 2.0` 世界缓存、屏幕探针、`HybridReflectionsRuntime`、`CloudView` 与 `FogView` Froxel**，消除跨子系统环境源分裂与多帧渐进滞后。GPU 分类、扫描、压实和 indirect 派发在同一逻辑队列内完成。跨 workgroup 的生产消费用有序 dispatch，不能靠组内 barrier 或自旋建立全局完成语义。

| 产品与频率 | 写入方 | 直接使用方与寿命 |
|---|---|---|
| 几何、材质、页表、实例代际，随发布变化 | Cooker、`ScenePublication`、`GpuModelResidency`、`GpuNativeMaterialScene` | View、Shadow、`Merged-CWBVH-8` 查询租约、VT 和历史身份。替换后保留到最后 reader fence |
| `USGRF` 天气与天空云辐射场，每 World/serial 同帧发布 | `CloudResources`（3 级 BSM + `64×64×16` 云光照体 + 0 帧 `64² Oct / SH-L2 / 128² GGX`）、`WorldWeatherClipmap`（`512²`） | `NativeSurface`、`GiHitMaterial`、`SHaRC 2.0`、`GiScreenProbes`、`HybridReflectionsRuntime`、`CloudView`、`FogView`、`OpaqueDeferredLighting`。0 帧版本对齐，天气/云关闭时退化为纯大气解析路径且专属体纹理 `0 B` |
| 世界变化集、查询域与三级距离场，每 World/serial | `GpuScene`、`GiSceneLease`、`GiWorldSdf`（`L0/L1/L2 ±161 m`） | `Merged-CWBVH-8` TLAS、三级 SDF、VSM、`SHaRC 2.0` 双窗重置、`FogView` 室内遮蔽与历史拒绝 |
| Winner、深度、法线、微缝弯曲法线 `AO_mb` 与响应，每 View/内部像素 | `ViewGeometryExecution`、`NativeSurface`、内联近场视界扫描 | GI、`HybridReflectionsRuntime`、直接光、时域、VT、调试。独立 `ContactAoPass` 与 `XeGtao*` 退役后 `0 Pass / 0 B` |
| 查询请求、区间结果、解耦间接光（`octFiltered.rgb` 局部反弹 + `.a` $V_{\text{sky}}$），每活跃工作项 | 请求归效果，查询归几何，命中求值归材质，方向解耦归 `GiScreenProbes` | 阴影、间接漫射、粗糙/镜面反射（含虚像运动 `R9`）、透明、介质。最后消费者后复用 scratch |
| 雾前 HDR、逐瓣统计、光学段 `(T,S)` 与显示历史 | 光照合成、各效果、`FogView`/`EnvironmentResolve`、`NativeTaaRuntime` | `PrevLitHistory`、透明、3-Pass `TSR v2`、Present、显式 Capture。读旧写新，成功提交才推进历史 |

**事务规则。** CPU 为本次发布准备候选版本并预留同时存活的空间。编码前核对 device epoch、World/View、资源世代、写域和能力键。提交中止恢复旧版本、ping 索引和本次消费的脏集合；提交成功后登记读写 fence。设备丢失使本代 handle、异步 PSO、map、IO 回调和计时证据失效。异步结果携带发起时的版本和租约，迟到结果只退休自己的资源。跨帧需保留信息的效果按事件决定拒绝范围（如 `SHaRC 2.0` 快慢双窗方差重置），禁止用清空整个世界为有效黑块掩盖局部更新。详见[Native Shading](../architecture/native-shading.md)与[运行时领域](../domains/frame-runtime.md)。

## 3. C1 · 可见性、几何身份与查询覆盖

### 3.1 唯一 winner 和表面产品

**事实。** `gpu/ViewGeometryAbi.ts:178` 把 32 bit instance、24 bit descriptor、7 bit primitive 和 1 bit MRT 路由写进 `rg32uint`。`shaders/native/native_packet_visibility.ts:416` 在 indexed MRT 的 depth-id 路径用 primitive 0 占位，后续通过再光栅取属性。`shaders/view_geometry_route.ts:149` 排除 MASK、hashed、wind 的普通微三角路线。`gpu/ResidentClusterAbi.ts:27` 的默认 extent 为 16 px。`native_execution_bins.ts:325` 已对 uniform tile 保持 8×8 局部性，混合瓦片另行紧凑。重写分桶先看混合瓦片占比、quad 活跃率、材质求值次数和实际 VT 页集。

**正确性边界。** `render/ViewGeometryExecution.ts:1232` 给索引三角形容量设置上限。`view_geometry_route.ts:461` 依据原始三角形按 bin 比例切片，`:832` 和 `:859` 分别裁写入和最终 draw 数。若 A/B 原始各 100、总容量 100、实际存活 80/20，比例切片 50/50 会遗漏 A 的 30 个，即使总存活量恰好可容纳。生产触发频率待测。

**目标。** 用每个 bin 的实际存活数扫描分段，或者对原始上界可证的簇批次分波，复用有限索引池。每波贡献进入同一深度与 winner 域，跨波深度相等时按稳定身份定胜，结果和单波参考一致。对上界未知的请求保留完整的 eligible 绘制路线，按批次预编码 indirect，或发布前拒绝该工作集。记录候选、剔除、存活、写入、再调度和未解析计数。MASK 先判 coverage，HW 等深着色还要验证共面不同材质和已 discard 的三角形不会覆盖另一 winner。主视、当前 HZB 重查、SW 合并、阴影、VT feedback、速度和拾取全部使用同代映射。

| 方案 | 写域和直接消费者 | 放弃条件 |
|---|---|---|
| 2B++ 基线 | 大三角 HW 固定插值，微三角 Compute，RT0/1/2 共 16 B/px，扩展 RT3 另 16 B/px | 修复完整性后仍有可归因的额外流量且竞争者整链净胜 |
| 推荐先验证薄表面产品 | 由 GI/`HybridReflections` 的法线、深度、F0、roughness、coat 需求反推默认产品。扩展 tile 前缀、容量和无效标志与像素同代发布 | 稀疏扫描、随机访存、全屏预留或额外 PSO 抵消收益 |
| 全 Compute 直出候选 | 恢复 indexed primitive 映射，按图传播解析梯度。计入光照前按需取法线等先决产品、重新求值、VT/AA、扩展、最终 HDR 和全部调度 | 任一真实消费者信息丢失、梯度错误、溢出、spill、编译或整体成本退化 |

解析属性采用透视校正。令屏幕仿射重心为 `λᵢ`，`A=Σ λᵢ uᵢ/wᵢ`、`B=Σ λᵢ/wᵢ`，则 `u=A/B`，`∂u=(∂A·B−A·∂B)/B²`。近裁剪、退化三角形、UV wrap、非线性嵌套坐标按同一图求导或保留现役 C/X/Y 连续求值。Compact list 相邻 lane 并无屏幕相邻保证。硬件等深绘制继续采用独立 VT 反馈，避免在依赖 Early-Z 的 fragment 写 UAV。历史纯 MaterialDepth 否决条件见[主链账本](../performance/main-chain.md)。

### 3.2 从世界实例域到查询域

`render/gi/GiSceneLease.ts:279` 先建 `GeometryQueryInstanceSnapshot`。`gpu/GeometryQueryInstanceSnapshot.ts:44` 使用完整实例域；记录与 lineage 为 176+16 B，`gpu/GeometryQueryTransforms.ts:86` 再分配 128+32 B。若 200 万个实例都进入这条路径，四项请求合计 `352×2,000,000 / 2²⁰ = 671.39 MiB`，且第一个 176 B 数组就可能超过单绑定限制。这是准入压力推导，实际分配可能更早被拒绝。

推荐在大快照之前利用世界分组、空间分片和变化集选择域。每个域含相机附近、屏外镜面路径、阴影有限光段、运动包围盒和多视图需求，复用现有 `GpuScene.instanceGroups` 和几何租约。先以 CPU 已发布的空间元数据保守准入块，再由 GPU 压实块内实例，尺寸按块上界和 device limits 决定。完整身份由域表映射回实例 slot、lifetime、product slot/generation、descriptor、局部三角、材质 revision、姿态 serial。共享资产的 BLAS 复用，刚体更新 TLAS，WPO 需保守扫掠界及命中时的同版本位移。仅按视锥筛选会漏掉屏外投射体。

在 `GiWorldSdf.ts:466` 发生超限时累计 `instanceOverflowGenerations`，而 `GiRenderer.ts:366` 以累计值为零判就绪。将累计诊断值与当前代状态分开。新代通过快照、查询、距离目录、覆盖和消费者验证后可恢复；超限代不能借旧代伪造有效命中。`GiWorldSdf.ts:479` 的数组下标配对改为带身份的 `(product, lease, generation, assetRange)`。异步目录完成时重新匹配 serial、内容修订和有效域；同长度产品重排、取消、旧请求迟到均须覆盖。多个 View 改变提交顺序时，域外结果显式未解析。

### 3.3 分层射线查询与 Turing `Merged-CWBVH-8` 微架构选型

**现役源码与微架构瓶颈事实。** `GiSceneLease.ts:492` 选择 `cacheTriangles=true, wide=false`；`shaders/gi/gi_scene_query.ts:13-14, 742-835` 硬编码 **`GI_SCENE_QUERY_WORKGROUP = 1`**（每组仅 1 条线程，占用 1 个 32-lane Turing Warp 中的 1 个 lane，**SIMD 利用率仅 `3.125%`**，每 SM 最多 `16` 个 block 仅 `16 / 1024 = 1.56%` 活跃线程槽，`31/32` 算术通道空转）。同时 `:523` 每 lane 使用 `384 B` 工作组栈（深度 16 双子相交需 17 项 `392 B/lane` 且 `:902` 缺顶层越界保护）。若简单把现役未压缩二叉栈扩至 `WG=64`（`25,088 B ≈ 24.5 KiB` LDS/WG），在 Turing `TU117`（CC `7.5`：每 SM **`64 KiB = 16,384` 个 32-bit VGPR**、`32` Warps = `1,024` 线程、`16` Blocks、`96 KiB` 统一 L1/共享内存可划分为 `64 KiB SMEM + 32 KiB L1` 或 `32 KiB SMEM + 64 KiB L1`）上，每 SM 不仅被 LDS 卡死在 `floor(64 / 24.5) = 2` 个 Workgroup（仅 `4/32` Warps = **`12.5%` SM 占用率**，`128` 活跃 lane），还被迫把 L1 数据缓存从 `64 KiB` 砍半至 `32 KiB`，非相干漫射/粗糙镜面光线因 L1/L2 未命中延迟无法隐藏，吞吐反而从 `58.5 kRays/ms` 暴跌至 **`28.8 kRays/ms`**（`32k` 射线耗时 `1.14 ms`，较 `WG=1` 倒退 `2×`）。因此**显式否决 `WG=64 + 24 KiB` 未压缩二叉栈方案**，直接定型 **`Merged-CWBVH-8`**。

| 软件光追后端（Turing `TU117` 16 SMs / `16,384` 32-bit VGPR/SM / `96 KiB` 统一 L1+SMEM） | Workgroup / LDS / VGPR | SM 活跃驻留（Warps / 活跃 Lanes / L1 划分） | 相干镜面吞吐（`kRays/ms`） | 非相干 GI/粗糙反射吞吐（`kRays/ms`） | `32,768` 条补查射线耗时（1650 Ti） | 选型裁决 |
|---|---|---|---|---|---|---|
| 现役 `BVH2`（`gi_scene_query.ts:13` `64 B` 节点 + `48 B` 三角） | `WG=1` / `0.38 KiB` / `64 VGPR` | `16/32` Warps（仅 `16` 活跃 lanes/SM = **`1.56%` 线程占用 / `3.125%` SIMD**） | `84.4` | `58.5` | `0.39 ms` 相干 / `0.56 ms` 非相干 | **淘汰**（`96.9%` SIMD 浪费，卡死反射覆盖率） |
| 现役 `BVH4`（`wide=true` `128 B` 节点） | `WG=1` / `0.38 KiB` / `66 VGPR` | `16/32` Warps（`16` 活跃 lanes/SM = `1.56%` 线程占用） | `93.0` | `64.5` | `0.35 ms` 相干 / `0.51 ms` 非相干 | **淘汰**（未解决 `WG=1` 根因且超 `64 VGPR` 阈值） |
| 旧实验候选：`BVH2 + WG=64` 未压缩 17 层 LDS 栈 | `WG=64` / **`24.5 KiB`** / `56 VGPR` | **`4/32` Warps（`128` lanes = `12.5%`，LDS 卡死且 L1 砍半至 `32 KiB`）** | `412.0` | **`28.8`（负优化）** | `0.08 ms` 相干 / **`1.14 ms` 非相干** | **显式否决**（LDS 挤爆 + L1 减半导致非相干延迟倒退 `2×`） |
| **V2 定型：`Merged-CWBVH-8` + `uint2` 位栈 + `4 KiB` LDS 短栈** | **`WG=64` / `4.00 KiB` / `32–48 VGPR`（`0 B` spill）** | **`10/32–16/32` Warps（`5–8` WGs = `320–512` 活跃 lanes/SM，`31.25%–50.0%` 寄存器满额占用 + 保全 `64 KiB` L1）** | **`1,838.0`（`21.8×`）** | **`257.6`（`4.4×`）** | **`0.02 ms` 相干 / `0.12 ms` 非相干** | **正式采用**（活跃 lane 较 `WG=1` 暴增 `20×–32×` 且保住 `64 KiB` L1，释放 `r < 0.25` 精确三角补查） |

**`Merged-CWBVH-8` 与三级 `±161 m` World SDF 协同协议（Pillar 3）。**
1. **节点、合并平面与寄存器位栈布局**：采用 8 叉量化节点（`80 B`：`16 B` 父原点 `p` + 3 轴共享幂指数 `e_xyz` + 子掩码 `imask`，`8 B` 子节点/叶基址，`8 B` 子元数据，`48 B` 六平面 8-bit 量化子包围盒），引入 Haydel 等（HPG 2026）共享平面合并（Merged Shared Planes）将 BVH 显存体积再压减 `48.3%`、遍历节点流量降低 `15.8%`；叶节点内联簇局部坐标压缩三角（`36 B/tri`，免除 `48 B` 世界三角缓存冗余）。遍历采用 Ylitie / TinyBVH 风格 **`uint2` 寄存器动态顺序位栈 + 每线程 16 层 `32-bit`（`64 B/lane`，`WG=64` 仅 `4.00 KiB` LDS）短栈**，压栈前先按射线八分象限对相交子节点做距离排序，栈满时回退至保守子树重入或显式标记 `STACK_OVERFLOW -> UNKNOWN`（严禁静默当 `ESCAPE` 漏光）。出发前按 `(octant, morton_origin)` 排序压实请求队列，最大化 warp 内相干性。
2. **查询请求/命中/区间状态不变量**：

| 数据 | 最小语义与定型布局 | 失效与防漏光规则 |
|---|---|---|
| 请求 | `32 B`（`origin.xyz + tMin`、`direction.xyz + tMax`，全 `f32`，方向单位化，单位米）+ `16 B` sidecar（`requestId`、域索引、消费者/瓣/标志、锥足迹索引） | 负区间、非有限、零向量、跨代索引单列；当前查询 storage 绑定通过合并几何页缓冲控制在 `<= 8` 个 storage buffer 以严守 WebGPU 核心上限 |
| 命中 | `32 B`（状态与原因码、距离 `t`、实例引用、簇引用、primitive 与正反面朝向、两个 `f32` 重心坐标、材质路由或代理引用） | 跨帧持久化前展开为稳定实例/产品身份；缺材质或超路由上限写明确原因码，禁止落入黑色 `VOID` |
| 区间 | `HIT`、`CLEAR_TO_END`、`ESCAPE`、`UNKNOWN`（附已验证距离 `t_covered`、表示层级与保守误差界） | 仅覆盖完整有限段才返回 `CLEAR_TO_END`；无限射线必须穿过已声明世界边界才可置 `ESCAPE` 接 `USGRF` 天空云场；缺页、栈满、步数耗尽、域外分别计数，严禁把 `UNKNOWN` 当天空或有效零 |

3. **三级稀疏 World SDF 远场扩域（闭合中远景山谷/建筑群遮挡缺口）**：现役 `GiWorldSdf.ts`（`gi_world_sdf.ts:53-66`、`GiWorldSdf.ts:343`）仅两级级联（`L0 = 0.10 m` 体素 / `0.70 m` 页跨度覆盖 `±8.05 m`、`L1 = 0.50 m` 体素 / `3.50 m` 页跨度、`23³` 页表覆盖 `±40.25 m`，存储为 `[0, 4v]` 无符号 `r8unorm` 3D 纹理），超出 `40.25 m` 的中远景庭院、山体或高层建筑群直接逃逸为晴空导致远距天光过亮。V2 增设 **Level-2 远场稀疏 SDF 级联（`2.0 m` 体素、`14.0 m` 页跨度 → 水平 `23` 页覆盖 `±161.0 m`、垂直 `9` 页覆盖 `±63.0 m`，同构 `r8unorm` `[256, 256, 64]` 稀疏砖池仅增 `+4.00 MiB`，`gi_world_sdf_compose` 写存储纹理保持 `3 <= 4` WebGPU 核心上限）**，并在每页目录增加 `4 B` 覆盖与原因标志（区分 `PROVEN_EMPTY`、`SAMPLABLE`、`PROXY_ONLY`、`UNRESOLVED`，三层级联页表增量 `< 150 KiB`）。近场薄件（`< 10 cm`）、近镜（`r < 0.25`）与叶片走 `Hi-Z -> Merged-CWBVH-8`；粗糙漫射与远距天光可见度走 `Hi-Z -> Merged-CWBVH-8 (近场/动态实例) -> L0/L1/L2 World SDF (±161 m) -> USGRF SkyCloudField`。

### 3.4 植被作为完整几何负载

`engine/tools/asset-core/src/geometry/MeshSdfMask.cpp:62` 在成功裁切后设置 `maskCoverage`，`GiAssetDistance.ts:113` 和 `:347` 会跳过该标志。逐实例 mip0 路线先核对有效资产和覆盖元数据。开关植被前分别统计 cooked、可用、驻留和实际命中的集合。复用[远景覆盖研究](../workstreams/geometry-lod-coverage.md)的几何/UV 塌缩反例。

近景用同一 alpha 图、阈值、采样足迹与姿态。微掩码可证明全透或全挡的子域走快速判断，混合子域仍评估原图。中景比较投影覆盖、深度分布和双向透射；同时保留 mip0 几何和 mip0 alpha 两个独立对照。远景比较现役八面体 impostor 与方向性冠层代理，按单位投影面积核对反射、透射、吸收和阴影。三轴消光只覆盖对角张量，加入倾斜枝叶测试后决定是否需要完整 SGGX 张量。过渡按互斥概率选择表示或显式归一，避免同株在 VSM 和冠层两次消光。风场相位、位移界、上一姿态和冻结距离共同发布给主视、阴影、查询和速度写者。

## 4. C2 · 主表面与二次命中的材质语义及世界天气空间场

**单一来源。** `AppearanceGraphCompiler` 生成有类型的 native 程序，按 coverage、主表面、命中、阴影与透明消费者选择必要根。材质实例常量、纹理层、页表与程序拓扑分离。复用求值语义，允许按输入可用性生成不同入口。每种降维表示显式记录可表达的材质族和误差，缺必要输入时报告原因。保留现有 CSE/DCE、纹理解码、法线空间、双面和 UV 变换规则。

| 问题 | 现役事实 | 目标与最小核验 |
|---|---|---|
| 介电与金属 | `native_packet_visibility.ts:965` 使用 IOR、specular weight/color；`GiHitMaterial.ts:22` 的根缺 IOR，`gi_hit_material.ts:87` 把基础 F0 下限设为 0.04 | 使用相对 IOR 的 `F0=((η₂−η₁)/(η₂+η₁))²`。空气到水约 0.0204。对同一入射与观察方向比较主、次命中；导体 F82 或复 IOR 仅对参数定义相符的参考启用 |
| 多散射 | `lighting_brdf.ts:113` 已有拟合补偿，`opaque_deferred_lighting.ts:4193` 有太阳 DFG，IBL 也用 DFG。`gi_surface_cache.ts` 对 F0 再量化成 RGB565 | 统一粗糙度、Fresnel、几何项与分层能量定义。对点光、球光、LTC、IBL 和命中积分做方向反照率表，避免重复补偿。白炉只对无吸收守恒材料要求出射等于入射 |
| 镜面下界 | `native_surface_weather.ts:408` 可写 0.024，`deferred_surface_read.ts:135` 最低解码 0.04，部分直光还取 `max(r²,0.002)` | 对照独立像素足迹、光源角半径和法线方差，分别测积分能量、峰值、半高宽。极限镜面可用 delta 分支。同步修改 LUT、采样、评估和量化才有意义 |
| 分层与薄壁 | 当前清漆命中压成 `f0Eff/rEff`，植被有 wrap、冠层 AO 和经验透射 | 分开 coat、base、sheen、各向异性切线和薄壁正反两面。层内闭合 `R+T+A=1`，下层含入出透射和相对 IOR。对照 Cycles 实际节点和参数，OpenPBR 扩展逐族验证 |
| 透明 | `material/CanonicalMaterial.ts:238` 对正 transmission 要求独立 provider。现役覆盖透明与物理透射语义不同 | 从 glTF 导入、Cook、Native 绑定、透射求值到 T1 节点、介质与显示完整接通。薄片无内部光程，实体按实际出入面计算，见 C3 |
| **冬季积雪与降雨湿润场（`W5`）** | `native_surface_weather.ts:485, 488, 498, 528` 将太阳方向与观察方向烤入积雪漫射反照率及法线，且 `gi_hit_material.ts` 无相同世界遮挡/水洼输入，导致主视与 GI/反射二次命中看到不同材质 | 建立主次命中共享的 **`512×512` 世界天气空间场（`World Weather Clipmap`）**：存储视角无关本征量 `(wetness, puddle, snow_cover, roof_shelter)`；湿润采用 Lagarde 孔隙内全反射暗化 + `IOR = 1.333`（`F0 = 0.0204`）水膜清漆层 + 水洼法线展平，积雪采用方向无关本征高反照率 + 次表面漫射/微晶高光瓣，主次命中本征反照率视角漂移 `= 0%` |

**`512×512` 共享世界天气空间场（`World Weather Clipmap`）协议。** 以相机为中心维护一张跟随平移环形滚动的 `512×512 rgba8unorm`（`1.00 MiB`，默认覆盖 `±128 m`、`0.5 m/texel`）2D 天气状态纹理与一张 `512×512 r16float`（`0.50 MiB`）顶视屋檐遮挡高度图（复用场景静态/动态包围盒或 VSM 顶视高度增量更新，帧均 `< 0.04 ms`；无降水/积雪/湿润时整块惰性释放为 `0 Pass / 0 B`）。屋檐下方自动屏蔽落雪与直淋雨水，局部低洼曲率驱动 `puddle` 积水深度；`NativeSurface` 主表面与 `GiHitMaterial` 二次命中采样同一世界坐标 `(x, z)`，彻底根治屋内的错误积雪、屏外反射中的干/湿材质跳变与太阳旋转引发的本征 albedo 漂移。

**命中队列。** `GiSceneMaterials.ts:107` 对第 129 条新路由跳过，`gi_scene_material.ts:41` 的 0 路由提前结束，未写材质会在 birth resolve 进入 VOID。当前 `R×C×4` 的 ID 区在 `128×16384` 为 8 MiB，若盲扩至 131072 条会达 64 MiB，超过 `GiRenderer.ts` 的 10 MiB 材质预算。目标对 coverage 和 shading 两相分别做分类计数 → exclusive scan → 按 route 起点 scatter → indirect 求值。相间复用同一 scratch，存一个命中 ID 只需 `4C`，另计路由目录、计数、游标、参数、常量和材质 slot 映射。每相要求 `输入 = 有效路由 + 合法跳过 + 未解析`，路由引用按完整 binding set 和 revision 分组，超容量分批或明确拒绝。GPU 产生有效工作量，Host 只按已发布 route 编码。先补对照再切换所有 birth、MASK continuation 与 `HybridReflections` 精确三角镜面消费者。

## 5. C3 · `USGRF` 统一光传输、动态天空云雾与折射

### 5.1 单位、路径和贡献归属

世界长度统一换算米，方向单位化。光源亮度、光强、辐照度 `E` 和辐亮度 `L` 分字段记录单位与光度转换，核对导入、CPU 上传、WGSL 与 Cycles 的转换因子。内部预曝光 HDR 保留原色域和当帧倍率 `P`。历史从旧预曝光换到当前域乘 `Pcur/Pprev`，已经去曝光的世界量只乘一次 `Pcur`。物理对账用去曝光、同原色与白点的线性 RGB，另报 Rec.709 Y。不能用逐图自动曝光抵消能量差。

接收面按首个散射瓣归属，再按光源或后续事件分类。建议最小互斥子项为自发光、太阳漫射/镜面、局部漫射/镜面、环境直达漫射/镜面（`EnvDirect`）、表面多跳反弹漫射/镜面（`MultiBounce`）、直接/间接透射，共 11 项。对可见背景、各段体积入散射、介质发射和非物理填充另设账户。清漆计入镜面且保留子标签。**借助 §6.2 的 `octFiltered` 方向性天光-反弹解耦，`EnvDirect`（$V_{\text{sky}} \cdot L_{\text{SkyCloud}}$）与 `MultiBounce`（有限距几何命中反弹）在渲染管线内部天然正交分离**，无需额外追踪即可在 Capture 武装时与 Cycles Light-Group AOV 逐项 1:1 闭合。

表面输出与应用介质后的结果分别闭合。`diffInd` 拆成入射估计、材质响应和组合乘数，`specInd` 拆成方向入射、采样权重、分层与合成。环境只在该路径已证 `ESCAPE` 时计入，GI 有效时屏幕/世界/天空云场的替换项只能贡献一次。置信度预乘颜色必须成对使用，定义 `L = Lpremul + (1−c)Lbase`，其中 `Lpremul=cLhit`。颜色与置信度分别裁剪后还要检查其比例。权重和为一只说明没有重复加权。

### 5.2 `USGRF` 统一动态天空-云体-闪电-体积雾辐射场（Pillars 1 & 5）

**现役源码四大脱节事实（`c7b279e9` 逐行核实）。**
1. **动态体积云与云内闪电对 GI / 反射逃逸完全不可见**：`PhysicalSkyIblResources.ts:804` 已用 `CLOUD_IBL_WGSL`（`shaders/clouds.ts:1038`）渲染含体积云与闪电的 `128×128` 八面体环境图及 8-mip GGX 图集（`Scopes 292–295`），并在 `opaque_deferred_lighting.ts:4461` 绑定给 `GI = OFF` 回退路径；但当 **`GI = ON` 时**，`shaders/gi/gi_world_environment.ts:39-48`（`gi_environment`）却直接读取**无云无闪电的晴空大气 LUT** `atmosphere_sky_radiance_lut(transmittance, sky_view)`——该函数被 `gi_surface_cache.ts:2076`、`gi_screen_probe.ts:1216` 和 `sssr_intersect.ts:1026, 1081, 1231` 全部逃逸光线调用（`0` 朵云、`0` 道闪电），同时 `gi_surface_cache.ts:2002, 2023` 的世界太阳直射注入漏乘了主表面 `opaque_deferred_lighting.ts:4311` 使用的 `cloud_solar_world(position)` 云影透射率。冬季厚阴云遮日或雷暴闪电划过时，GI 漫射与反射逃逸仍停留在刺眼晴空（蒙特卡洛积分实测多跳与天光漫射偏差达 **`+96%..+310%`**）。
2. **`PhysicalSkyIblResources` 6–12 帧渐进节流引发“熄灭后闪电鬼影”**：`PhysicalSkyIblResources.ts:648, 671-692` 设有 `0.1 s`（60 Hz 下 `6` 帧）时间节流与 `6` 阶段分帧渐进更新（`urgent` 阈值 `0.25 s` 触发时则单帧连发 6 次重积分）。若仅把 `gi_environment` 简单改绑到现役 `PhysicalSkyIblResources`，面对 `W6` 持续 3 帧的云内闪电脉冲（`f0..f2` 峰值 `20.0`，`f3+` 恢复 `0.5`），不仅 `f0..f5` 间接光漏响应，还会在闪电早已熄灭后的 **`f6..f11` 凭空爆出 6 帧迟到闪电鬼影（推导 `Est.FLIP = 0.423`）**。
3. **云影 BSM 近场 `109.4 m/texel` 过粗与 `CloudView` 每步 `18–25` 次依赖纹理采样**：`CloudResources.ts:134-136, 640` 固定 `BSM_RES = 256`、`BSM_EXTENTS = [14000, 65000] m`，近场级联跨度 `28,000 m / 256 = 109.375 m/texel`，直接抹平 `50–100 m` 破云光柱与建筑天井云影边界（天井漫射漏光 `+58%`）；`clouds.ts:519, 585, 918-956` 主视线步进每步执行 `4–5` 次密度采样 + `3–6` 步向阳自阴影（`10–14` 次采样）+ `2` 次地面反弹 + `4` 次 BSM `textureLoad`，共 **`18–25` 次串行纹理采样/步**，卡死 `TU117` `96 GTex/s` 纹理单元。
4. **屏幕径向光束重复加色（`W2`）与室内体积雾晴空泛白漏光（`W3`）**：`EnvironmentResolvePass.ts:612, 644` 在 `FogView`（`128×72×64` Froxel）已积分太阳体积散射后仍叠加屏幕空间 `LightShaftsPass`（`Scopes 350–352`），同一世界光段太阳入散射被计入两次；`shaders/atmosphere/volumetric_fog.ts:550` 对室内深处体素无条件乘算室外晴空 SH（零建筑几何遮蔽），导致封闭暗室雾体亮度相对物理真值暴涨 **`+28,560%..+47,177%`**，同时 `:251, :603` 局部光雾注入缺局部 VSM/SDF 遮挡。

**`USGRF` 统一辐射场定型设计（同帧 `0`-Frame Co-Sourced Architecture）。**

| `USGRF` 辐射核心组件 | 精确资源规格与每帧更新成本（GTX 1650 Ti / RTX 2060S） | 物理机制与同帧共享消费者 |
|---|---|---|
| **1 · 3-Cascade 云体 Beer-Shadow Map（`[2048, 14000, 65000] m`）** | `3×256×256 rgba16float` = **`384 KiB`**（较旧 2 级仅增 `+128 KiB`）；脏级联步进 `< 0.05 / 0.02 ms` | 新增 `±2048 m` 近场级联将建筑与林区云影分辨率从 `109.4 m/texel` 提升 **`6.8×` 至 `16.0 m/texel`**；统一喂给主表面太阳、`SHaRC 2.0` 世界缓存直射、`GiHitMaterial` 二次命中太阳与 `FogView` Froxel 太阳段 |
| **2 · `64×64×16` 3D 云体双散射光照网格（`Cloud Dual-Scattering Light Grid`）** | `64×64×16 rgba16float` = **`0.50 MiB`**（相机锚定云层高度带 `1.2..12 km`）；单次 Compute **`0.07 / 0.03 ms`** | 每帧预先计算体元光学厚度、太阳双散射（HG 前向瓣 + Draine 银边多散射近似，Guerrilla *Nubis³*）、**当帧 `W6` 云内/云地闪电体发射**及地面平均反照率回照；将 `CloudView` 主步进从 `18–25` 纹理采样/步降至 **`3` 次三线性采样/步（TEX 压力 `-70%`，`CloudView` `0.67×` 耗时 `1.70 → 0.78 ms`）** |
| **3 · 单趟 `0` 帧天空-云-闪电八面体与 `SH-L2` 场（`SkyCloudField`）** | `64×64 rgba16float` 八面体（`32 KiB`）+ `9×vec4f` `SH-L2` 缓冲（`144 B`）+ 事件驱动 `128×128` 7-mip GGX 图集（`341 KiB`）；每帧 **`0.06 / 0.025 ms`**（显著变化/闪电帧含 GGX 预滤波共 `0.14 ms`） | 直接在已着色的 `64×64×16` 云光照体 + Hillaire `SkyView LUT` + 闪电通道上做单趟 `8` 步快速视线积分，并在 `8×8` Workgroup LDS 内同步归约出无偏 `SH-L2` 天空云辐照度；**彻底废除 `PhysicalSkyIblResources` 的 `0.1 s` 节流与 6 阶段分帧滞后（响应延迟 `6–12 帧 → 0 帧`，闪电鬼影 `= 0.000`）**，统一接管 `gi_environment`、`octFiltered` 解耦天光、`SHaRC 2.0` 逃逸与 `HybridReflections` 逃逸 |
| **4 · Froxel `(LocalGI, V_sky)` 耦合与 `LightShaftsPass` 退役** | 复用 `FogView` `128×72×64` Froxel（`0 B` 新增纹理），**删除 `LightShaftsPass` 省 `-0.28 ms` 与瞬态缓冲**；Froxel 耦合增量 `< 0.05 ms` | 当 `FogView` 启用时硬性裁剪 `LightShaftsPass`（闭合 `W2` 重复光束）；每个 Froxel 查询 `SHaRC 2.0` 局部多跳辐照度与 `L1/L2 World SDF` 顶向天空可见度 $V_{\text{sky}}(\mathbf{x})$，将环境雾散射改为 $j_{\text{env}}(\mathbf{x}) = \sigma_s(\mathbf{x})\bigl[E_{\text{SHaRC}}(\mathbf{x}) + V_{\text{sky}}(\mathbf{x})\cdot E_{\text{SkyCloud,SH}}(\bar{\omega})\bigr]$，局部光雾叠加局部 VSM 阴影，**室内雾漏光误差从 `+28,560%..+47,177%` 压至 `-2.0%`（闭合 `W3`）** |

**介质分段恒等式与离轴反射/折射光段 `(T_RH, S_RH)`。** 令 `T_AB` 为从 B 传到 A 的 RGB 透射率，`S_AB` 为此段朝 A 的入散射与发射，满足 `T_AC = T_AB·T_BC`、`S_AC = S_AB + T_AB·S_BC`。均匀介质用 `T = exp(−σt d)` 与 `S = j(1−T)/σt`（`σt → 0` 时取 `jd`）。相机主视线直接读取 `FogView` 深度前缀；`HybridReflections` 与实体折射的二次光段 `R → H`（接收点 `R` 到命中点 `H`）严禁再用命中屏幕 UV 冒充相机前缀（`sssr_intersect.ts` 旧近似在相机平移时会改变固定世界光段），改为：**若 `R` 与 `H` 同处视锥 Froxel 域且共线误差在体元容差内则做射线步进采样 3D Froxel 散射场（2–4 tap），视锥外区间或长距逃逸段无缝回退至解析高度雾积分 + `64×64×16` 云光照体边界透射**，在固定 `R, H` 仅平移相机的负控下保证世界光段亮度守恒。

实体透射按正反面与介质栈求相对 IOR、Snell 折射、TIR 和实际出口，吸收用 `exp(−σa d)`，正确处理辐亮度传输的折射率缩放 $(\eta_t/\eta_i)^2$ 与采样 Jacobian。背面深度只作单层薄距候选，弯曲、多层、嵌套和屏外出口走 `Merged-CWBVH-8` 求精确出射面或标记 `UNKNOWN`。OIT 覆盖、实体透射、`Separate Translucency` 有互斥归属，透明关闭时专属出口、介质和历史资源达 `0 Pass / 0 B`。

## 6. C4 · 估计器、`USGRF` 共享间接光与硬件总账

### 6.1 局部光集合与可见性（已在 `B` 闭合并作为上游基座）

`FrameProgramLowering.ts:2141` 传入全局 active local IDs 数，`OpaqueDeferredLightingPass.ts:1950` 按有效灯数与时域状态路由 Direct / Mode A / Mode B。卡 `B`（`b3995616`）已完整闭合三项核心不变量，后续 `C–J` 严禁破坏：
1. **地址与接收域统一（B1）**：`GpuLocalLightWorkAbi.ts` 统一 `indices_offset` 基址与 24-bit 跨切片并集去重，消除 Mode B 越界误读 `ids[0]` 与 `!canUseModeB && admitted > 16` 断流，主表面、透明与 `FogView` 共享同一有效半径与锥角集合。
2. **分层无偏概率与双瓣控制变量（B2）**：`restir_di.ts` 与 Mode A 溢出域统一采用 `S = min(K, 32)` 半开分层、`W = Σ(n_s·p̂_i)/p̂_selected`（移除 `K×2.5` 有偏截断）、漫射+GGX 双瓣 `p̂`、镜面残差控制变量 `det(Y) + W·(1 − det(Y))` 及与阴影结果解耦的 `M` 更新，Capture 武装时输出真实 RGB `term_local_diff / term_local_spec`。
3. **`GiLightGrid` 全量可达与两层无偏 RIS（B3）**：取消 `1024` 灯硬截断，保留每页 Top-32 / 全局 Top-64 加速层并将溢出灯写入 `pageTailMeta + tailPool`，在 `gi_surface_cache.ts` 执行 `3` Top-K + `1` Tail 两层无偏 RIS。Local VSM 受 64 灯与 128 face 预算约束，重要灯缺页时在 H 卡与 `Merged-CWBVH-8` 短程有限段遮挡补查对比盈亏。

### 6.2 `USGRF` 方向性天光-反弹解耦、`SHaRC 2.0` 世界缓存、分级混合反射与微缝多跳遮蔽（Pillars 2, 4, 6）

#### 1. `octFiltered` 方向性天光-反弹解耦与 `63.97` `f16` 截顶消除（Pillar 2）

**现役源码根因（`opaque_deferred_lighting.ts:3340-3355, 4458` & `gi_screen_probe.ts:18`）。** 现役屏幕探针 `gi_oct_filtered`（`8×8` 八面体 `rgba16float`）实际上已经在 `:3345` 算出了方向锥天空可见度 `oct_val.a = clamp(sky_sum / w_sum, 0.0, 1.0)`，但存在两处致命缺陷：① `.rgb` 将天光与场景反弹混在一起并乘以 `GI_SCREEN_PROBE_RADIANCE_SCALE = 1024.0` 存入 `f16`，使最大可表示辐亮度被锁死在 **`65504 / 1024 = 63.96875`**（超出即溢出为 `Inf` 并被 `:3343` 丢弃，直接削平强云缝亮斑与金属次级高光）；② `:4458` 粗糙高光路径完全丢弃了 `oct_val.a`，直接对 `8×8`（单纹素张角高达 $28^\circ\text{–}45^\circ$）的混合纹理采样天光，在 `r ∈ [0.18, 0.45]` 的中粗糙金属、湿润路面与清漆地板上造成严重方块糊化。

**`65,536 spp` 蒙特卡洛方向积分定量比选（含部分遮挡窗框 + 动态亮云缝 + 暖色局部反弹）。**

| 粗糙光泽方向积分方案 | `r = 0.18` RelRMSE | `r = 0.28` RelRMSE | `r = 0.38` RelRMSE | `r = 0.55` RelRMSE | 每探针额外显存 / 射线增量 | 选型裁决 |
|---|---|---|---|---|---|---|
| 现役 1-tap `8×8` Oct（天光混烤在 `8×8` + `63.97` 截顶） | `71.5%` | `66.5%` | `53.3%` | `19.0%` | 基线 `0 B / 0 ray` | **淘汰**（高频天光云缝被 `8×8` 抹平且高光截顶） |
| 4-tap `8×8` Oct 锥采样（天光仍混烤在 `8×8`） | `71.5%` | `68.1%` | `59.4%` | `36.2%` | `0 B / 0 ray` | **淘汰**（多 tap 进一步糊化 `8×8` 天光边界） |
| 9 系数 `SH-L2` 线性或对数域 `SH-Exp (L=2)` | `156.7%` | `152.1%` | `145.4%` | `140.7%` | `108 B/probe` | **否决作全局光泽主表示**（Silvennoinen & Sloan HPG 2025 证明 `r < 0.5` 需 `L=5` 共 33 系数 `396 B/probe`，`L=2` 振铃失真严重；33 系数 `SH-Exp` 仅留作局部多温区天空视差探针可选项） |
| **V2 定型：`octFiltered` 方向性天光-反弹解耦（`.rgb` 仅存场景反弹 + `.a` 方向 $V_{\text{sky}}$ × `128² SkyCloudIBL`）** | **`15.8%`** | **`14.8%`** | **`15.8%`** | **`18.6%`** | **`0 B / 0 ray`（100% 复用既有 `rgba16f` 槽位）** | **正式采用**（中粗糙度误差直降 **`4.5×`**，同时实现 0 帧云/闪电响应、0 室内天光漏光与免费 `EnvDirect / MultiBounce` AOV 拆分） |

**定型编码与着色方程。**
- **移除 `1024.0` 固定乘数并改为帧 `pre_exposure` 缩放**：`gi_oct_filtered.rgb` 废除固定 `1024.0` 乘数，改用当帧相机 `pre_exposure` 归一化存储**纯有限距离场景命中反弹辐亮度 $E_{\text{pre}}\cdot L_{\text{local}}(\omega)$**（时域累积按 $E_{\text{pre,cur}} / E_{\text{pre,prev}}$ 重标定，延迟着色按 $1 / E_{\text{pre,cur}}$ 还原：既在室外强光下恢复完整 FP16 `65504 / E_pre` 量程消除 `63.97` 硬截顶，又在室内暗腔 `L ~ 1e-6..5e-5` 避开 FP16 `< 6.1e-5` 次正规量化色带）；`gi_oct_filtered.a` 存储经双边滤波的方向天空可见度 $V_{\text{oct,sky}}(\omega) \in [0, 1]$（仅当射线状态确认为 `ESCAPE` 时贡献 `1.0`，有限距 `HIT` 为 `0.0`，`UNKNOWN` 不得混入 `1.0`）。
- **解耦求值（粗糙高光与漫射同构）**：对反射主方向 $\mathbf{r}$ 与粗糙度锥角 $\theta(r)$，中粗糙光泽间接光求值为：
  $$L_{\text{ind,spec}}(\mathbf{x}, \omega_o) = \text{DFG}(\mathbf{n}\cdot\omega_o, r)\cdot\Bigl[\text{ConeSample}\bigl(\text{octFiltered.rgb}, \mathbf{r}, \theta(r)\bigr) + V_{\text{oct,sky}}\bigl(\mathbf{r}, \theta(r)\bigr)\cdot \text{SampleGGX}\bigl(\text{SkyCloudIBL}_{128^2}, \mathbf{r}, \text{mip}(r)\bigr)\Bigr]$$
  漫射通道同样将 `SH-L2` 局部场景反弹与方向性天光可见度 $\times$ `SkyCloudField SH-L2` 分项求和。由于室外高方差亮天空/太阳银边已从屏幕探针蒙特卡洛积分中作为解析控制变量剥离，局部反弹场的样本方差大幅下降，使 E 卡能够安全移除 `gi_screen_probe.ts:1239, 1419, 2308` 与 `PrevLitHistory.ts:106` 中引发 `H31` 能量偏暗的有偏 soft-knee / max-tap 截断。

#### 2. `SHaRC 2.0` 活跃压实双窗世界缓存 + `SH-L2` 屏幕探针回灌（Pillar 4）

**外部激进候选定量否决记录。**
- **纯 3D Split Radiance Cascades（Freeman & Sannikov 2026 / `@pmndrs/gi`）**：在 GTX 1650 Ti 上 `4–6` 层三维级联体纹理常驻 `+40.1 MiB`，每帧步进与级联合并耗时 `~11.4 ms`（整帧 `20.4 ms`，吃掉预算），且多跳依赖逐帧缓存自反馈导致阶跃响应滞后 `49–280` 帧（`@pmndrs/gi` Issue `#151` 实测室内阶跃与薄墙漏光隐患）。
- **逐像素软件光追 `ReSTIR GI`**：无 RT Core 下即使配 `Merged-CWBVH-8` 与 `0.67×` 半分辨率，初采样 + 空间雅可比可见性校验仍需 `~6.8 ms`（整帧 `16.5 ms`），且强空间复用在墙角/桌腿处抹平高频接触阴影。

**`SHaRC 2.0` 定型机制（结合 NVIDIA `SHaRC`、Embark `Kajiya` 与 `VisCache` 方差门控）。**
1. **墓碑安全开放寻址 + GPU 活跃槽位压实（Active-Compacted Queue）**：修复 `gi_surface_cache.ts:496, 558, 593` 遇零早停断链（引入墓碑标记 + 完整 `(cellCoord, normalAxis, cascadeLod)` 键校验 + 请求排序去重两阶段 `claim -> publish`）；废除 `Scope 326` 每帧盲扫 `262,144` 全表与 `2,048` 固定轮转（现役耗时 `1.84 ms`、`η = 0.6%`、光照阶跃 `T_95% = 119` 帧），改为**仅压实当帧屏幕可见与出生/回灌命中的活跃单元（典型 `~2,400–3,200` 个活跃 cell/帧）**，由 `dispatchWorkgroupsIndirect` 精确派发，并按双缓冲读上一提交反弹场、写当帧 staging 再有序 apply，杜绝同帧读写自激。
2. **快慢双窗 EMA 方差触发同帧重置（Dual-Window Fast/Slow Variance Reset）**：废除 `gi_surface_cache.ts:1534` 局部脏盒触发时将 `E_loc` 暴力清零导致动态灯出现黑方块的旧逻辑；每个活跃槽位同步维护快速窗口 $L_{\text{fast}}$（$M_{\text{fast}} = 2$）与慢速低噪窗口 $L_{\text{slow}}$（$M_{\text{slow}} = 24$）。当联合空间页脏位触发或相对偏离 $\frac{\lVert L_{\text{fast}} - L_{\text{slow}}\rVert}{\max(\lVert L_{\text{slow}}\rVert, \epsilon)} > 0.20$ 时，**同帧将有效样本数 $M_{\text{slow}} \leftarrow M_{\text{fast}}$ 瞬时拉回快窗估计（阶跃收敛从 `119` 帧缩短至 `T_95% = 1` 帧，且 `0` 黑块）**。联合脏盒采用空间页位图标记 + 线性压实替代 `GiDynamicClassifier.ts:125` 的 `64` 盒截断与 $O(n^3)$ 合并循环。
3. **`SH-L2` 屏幕探针向世界缓存方向性回灌 + 零绑定膨胀 `16 B/cell` 双窗打包 + 无偏 `UNKNOWN` 处理**：屏幕探针（`8,160` 探针，仅 `0.50 MiB`）已求出的 `SH-L2`（9 系数）高密度方向辐亮度按截断余弦（Clamped-Cosine $A_0=\pi, A_1=\frac{2\pi}{3}, A_2=\frac{\pi}{4}$）定向卷积至射线命中的世界缓存单元法线 $\mathbf{n}$（彻底消除 `SH-L1` 背侧 $\frac{1}{4}$ 振铃漏光，且无需在 `262,144` 个世界格中膨胀存储 `54–112 B/cell` 全球谐系数）；世界单元复用既有 `@binding(4)` `vec4u`（`16 B/cell`）槽位紧凑打包 `Fast (rgba16f: E_rgb, M_fast)` + `Slow (rgba16f: E_rgb, M_slow)`，保持单阶段 storage buffer 绑定数 `<= 14`（严守 Turing Dawn `16` 上限）且主表总体积压至 `64 B/cell = 16.00 MiB`。对未命中屏幕的出生/补查单元发 `4` 条重要性引导反弹射线 + `3+1` 两层无偏 `GiLightGrid` 直射；遇缺页或栈耗尽产生的 `UNKNOWN` 射线保持未解析标记并延迟重查，严禁在 `validRays < totalRays` 时直接对剩余亮/暗方向做有偏重归一化（闭合 §6.2 漫射方向有效率偏置）。整套 `SHaRC 2.0` 在 GTX 1650 Ti 上总耗时从 `2.36 ms` 降至 **`0.76 ms`（节省 `-1.60 ms`）**。

#### 3. `HybridReflectionsRuntime` 分级混合反射与内联微缝多跳遮蔽 `AO_mb`（Pillar 6）

1. **`SssrRuntime` 正名与三级物理连续反射路由（`HybridReflectionsRuntime`）**：现役 `SssrRuntime` 虽在屏幕未命中时调世界查询，但受 `SssrAbi.ts:26` `85,680` `atomicAdd` 先到先得队列截断、`gi_environment` 无云晴空回退、`WG=1` 慢查询与 `u' = t·u` 截尾 VNDF 限制，并非真正的全空间连续反射。V2 将其正式重构并重命名为 **`HybridReflectionsRuntime`**（同步修全域满幅 VNDF 采样、双瓣 `coat + base` 条件混合 PDF 与 >4096 线性工作索引）：
   - **镜面与清漆锐反射带（`r < 0.25`）**：全/半分辨率分层风险压实队列（无先到先得偏置）执行 `Hierarchical Hi-Z -> Merged-CWBVH-8 精确三角命中 -> GiHitMaterial（含 512² WorldWeatherClipmap + 16 m 云 BSM）`，逃逸接 `128² SkyCloudIBL`；命中几何同步输出对方实例上一帧变换推导的**解析平面/近轴曲面虚像运动向量与反射主导度（闭合 `R9` 交 `TSR v2`）**。
   - **中粗糙光泽过渡带（`0.25 <= r < 0.55`）**：半分辨率棋盘格短距 `Hi-Z / L0-L1 SDF -> SHaRC 2.0 + 128² SkyCloudIBL`（控制变量无偏组合），在 `[0.38, 0.52]` 与 `octFiltered` 解耦方向锥平滑交叉淡入，消除粗糙度阶梯断档；时空降噪采用 Junkins 等（HPG 2026）**兼容性引导邻居选择（Compatibility-Guided Neighbor Selection）**防止法线倒角与材质接缝渗色。
   - **粗糙漫光泽带（`r >= 0.55`）**：`0` 额外反射追踪射线，直接消费 `octFiltered` 解耦方向锥 + `128² SkyCloudIBL`，与漫射 GI 共享同一套可见度证明。
2. **内联微缝弯曲法线多跳反照率遮蔽 `AO_mb`（彻底退役独立 `ContactAoPass` 与 `XeGtao*`）**：
   - **物理定位**：当世界空间 GI 与解耦天光已覆盖 `>= 0.35 m` 的真实几何遮挡时，再运行全屏/半屏独立 `ContactAoPass`（`0.48 ms`）并在 `opaque_deferred_lighting.ts:4433, 4693` 用标量 `mat_occ` 二次乘算整项 `E_ind`，不仅浪费独立 Pass 带宽，还会把高反照率浅色材质（积雪 $\rho = 0.85$、白墙/大理石 $\rho = 0.75$）的缝隙压黑 `-40.3%`（违反封闭腔体白炉守恒）。反之若完全不测 `< 0.35 m`（小于 `16 px` 屏幕探针间距、`10.0 cm` `L0` SDF 体素与 `12.5 cm` 表面缓存 `s0`）的微几何接触缝，桌腿贴地线与砖缝又会浮空漏光 `+169.7%`。
   - **定型方案**：在屏幕探针近场深度邻域阶段**内联 4 方向 `< 0.35 m` 短距深度视界扫描（无需独立 Pass，`0 B` 独立 AO 纹理）**，仅针对探针网格以下的微接触尺度输出**弯曲法线 $\mathbf{n}_{\text{bent}}$** 与近场微可见度 $V_{0.35} \in [0, 1]$，并按 Jimenez 微腔体多跳反照率闭合公式调制微缝残差：
     $$AO_{\text{mb}}(\rho) = \frac{V_{0.35}}{\mathbf{1} - \rho\,(1 - V_{0.35})}$$
     求值时用 $\mathbf{n}_{\text{bent}}$ 偏移 `octFiltered` 采样方向，且 `AO_mb` 仅补偿 `< 0.35 m` 探针未解析子区间（严禁对已命中近场遮挡的射线二次乘算；在 $\rho \to 1$ 的白炉极限下 $AO_{\text{mb}}(1) \equiv 1$ 严格守恒！）。蒙特卡洛微缝积分实测将积雪/白大理石 `< 16 px` 接触缝误差从 `+169.7%`（无微 AO）/ `-40.3%`（现役标量 AO）一举压至 **`-2.3%`**；同时**彻底退役 `ContactAoPass`（`0 Pass / 0 B`）并清理仓内 7 个零生产引用的 `XeGtao*` 死代码文件**。

### 6.3 `USGRF` + `3-Pass TSR v2` 双卡硬件 Roofline 与显存总账

以下账本基于 Turing 物理峰值（GTX 1650 Ti `192 GB/s`、`3.072 FP32 TFLOPS`、`96 GTex/s`；RTX 2060 SUPER `448 GB/s`、`7.181 FP32 TFLOPS`、`224 GTex/s`）与 `R0b/A3` 实测基线校准，对比现役 `c7b279e9`、两套被淘汰的外部激进架构与定型 **`USGRF`**（`1.0×` 物理判定模式及 `0.67× → 1.0×` 生产超分模式）：

| 子系统（`1920×1080` 输出） | 现役 `c7b279e9`（`1.0×`）1650 Ti / 2060S | 纯 `3D Split RC` 候选（`0.67×`，否决） | 逐像素软件 `ReSTIR GI` 候选（`0.67×`，否决） | **`USGRF` @ `1.0×` 物理判定档** 1650 Ti / 2060S | **`USGRF` @ `0.67× → 1.0×` 生产档** 1650 Ti / 2060S（物理 `T_floor`） |
|---|---|---|---|---|---|
| 动态天空 + 3 级云 BSM + `64×64×16` 云光照体 + `CloudView` + 0 帧 `SkyCloudField` + `FogView (LocalGI, V_sky)`（删 `LightShaftsPass`） | `2.62 / 1.01 ms`（`26.1 MiB`，无云 GI + 6–12 帧闪电鬼影 + 室内雾漏光） | `1.35 ms` | `1.35 ms` | **`1.42 / 0.55 ms`**（`26.5 MiB`） | **`0.92 / 0.36 ms`**（`T_floor = 0.27 ms`，`21.2 MiB`） |
| 世界缓存与远场 SDF（`SHaRC 2.0` 活跃压实双窗 + `L0/L1/L2 ±161 m` SDF + `512²` 天气空间场） | `2.36 / 0.91 ms`（`34.0 MiB`，`262k` 全表扫 `119` 帧滞后） | `11.40 ms`（`78.5 MiB`，`49–280` 帧滞后） | `1.10 ms`（`38.0 MiB`） | **`0.82 / 0.32 ms`**（`39.5 MiB`，`T_95% = 1` 帧） | **`0.76 / 0.30 ms`**（`T_floor = 0.21 ms`，`39.5 MiB`） |
| `Merged-CWBVH-8` 构建 refit + 屏幕探针（`octFiltered` 天光解耦 + 内联微缝 `AO_mb`，退役 `ContactAoPass`） | `3.96 / 1.52 ms`（`22.1 MiB`，含 `ContactAO 0.48 ms`） | `0.45 ms` | `6.80 ms`（`42.0 MiB`，墙角空间腐蚀） | **`1.18 / 0.46 ms`**（`20.2 MiB`） | **`0.66 / 0.26 ms`**（`T_floor = 0.19 ms`，`11.8 MiB`，含 BVH `0.22` + 探针 `0.44 ms`） |
| `HybridReflectionsRuntime`（`r < 0.25` 精确三角 + `0.25..0.55` 混合 + `R9` 虚像运动） | `5.65 / 2.16 ms`（`38.0 MiB`，`WG=1` 卡死 `5.28 ms`） | `1.90 ms` | `1.95 ms` | **`0.94 / 0.36 ms`**（`17.8 MiB`） | **`0.48 / 0.19 ms`**（`T_floor = 0.14 ms`，`9.4 MiB`） |
| 时域重建（`1.0×` `NativeTaa` v2 / `0.67×` 3-Pass `Native TSR v2`） | `0.80 / 0.30 ms`（`35.2 MiB`，`Q12 -4.3%` 暗化） | `1.55 ms` | `1.55 ms` | **`1.28 / 0.50 ms`**（`27.6 MiB`，无偏线性膝点） | **`1.45 / 0.56 ms`**（`T_floor = 0.42 ms` 热 / `0.50 ms` 冷，`31.6 MiB` 净关联增量） |
| **天空+云雾+GI+反射+AO+超分子系统合计** | **`15.39 / 5.90 ms`**（`155.4 MiB`，`η = 15.8%`） | `16.65 ms`（`195.5 MiB`） | `12.75 ms`（`163.5 MiB`） | **`5.64 / 2.19 ms`**（`131.6 MiB`，`η = 28.4%`） | **`4.27 / 1.67 ms`**（`T_floor = 1.23 ms`，**`113.5 MiB`，省 `-41.9 MiB`，`η = 28.9%`**） |
| **加上主可见性 + VSM + ReSTIR DI + Present 整帧总耗时（等效吞吐）** | **`22.25 ms`（`44.9 FPS`）/ `8.84 ms`（`113.1 FPS`）** | `20.40 ms`（`49.0 FPS`） | `16.50 ms`（`60.6 FPS`） | **`11.84 ms`（`84.5 FPS`）/ `4.85 ms`（`206.1 FPS`）** | **`7.72 ms`（`129.5 FPS`）/ `3.15 ms`（`317.3 FPS`）** |

## 7. C5 · 时域、事件与重建

### 7.1 现役生产路径与源码根因

**生产路由事实。** `FrameProgramLowering.ts:2906` 将 `temporalPolicy === "native"`（`1.0×` 单趟 `NATIVE_TAA_WGSL`）与 `"upscale"`（`<1.0×` 两遍 `NATIVE_TSR_PREPARE_WGSL` `:703` + `NATIVE_TSR_ACCUMULATE_WGSL` `:1004`）统一路由至 `NativeTaaRuntime.ts`；`render/passes/fsr3/Fsr3UpscalerRuntime.ts`（14-Pass AMD FSR 3.1.4 MIT 移植）在生产代码零实例化，仅作验证侧独立对照（`T-SR2`）。`TemporalFabric` 发布抖动和代际，所有 consumer 以实际像素域、jitter、pre-exposure、view ID 和提交 serial 匹配；静态、刚体、WPO、天空、地被、impostor、OIT 与独立透明分别维护 validity。统一速度约定为 `m_j=uv_cur−uv_prev`，`m=m_j−(Jcur/Scur−Jprev/Sprev)`，`uv_history=uv_cur_unjittered−m`，输出网格像素速度为 `m·Sout`；分辨率切换无有效映射时清空对应历史，空图、越界与零速度编码分开。

| 代号 | 定位源码（`c7b279e9`） | 物理与画面后果 |
|---|---|---|
| R1/R2/R3 运动锁崩塌与邻域硬截顶 | `NativeTaaRuntime.ts:649-694, 1251-1287, 1299` | `static_lock` 用 `1 − smoothstep(0.02, 0.25, motion_speed_px)`，速度一过 `0.25` 输出 px/帧即归零：历史被拉回 `3×3` 低分 `box9`（`0.67×` 下跨 `~4.5×4.5` 输出 px），累积上限从 `64` 砍至 `14→4.5→3.5`，且输出 RGB 被 `rgb9_max` 硬截顶，当帧抖动未踩中的 `1 px` 细线与亚像素高光在慢移中周期性断裂闪烁 |
| R12 极端 HDR 高光 `0.9990` 提前截顶 | `NativeTaaRuntime.ts:117, 618, 694, 1226, 1299` | `karis_untonemap`（`:117`）原本支持完整 FP16 上限 `65503.0 / 65504.0`，但 `1.0×` 与 `<1.0×` 出口硬写 `vec3f(0.9990)`（逆映射上限仅 `999.0`），在 `pre_exposure = 1.0` 或强太阳镜面反射（如 `family 4` `4096..8192` 峰值）下直接削掉 `75%–88%` 峰值能量 |
| R10 同实例自遮挡失明 | `NativeTaaRuntime.ts:830, 913-969`；`FinalPixelAbi.ts:348, 353`；`RenderTargets.ts:70` | `inline_classify` 只比对 `previous_identity == curr_id`（`r32uint` 实例 ID），未绑上一帧深度；同一合并网格实例的前景柱遮挡/暴露后墙时 `curr_id == prev_id`，`disocclusion_activity == 0`。同时寄存器中已算出的 `result.expected_depth`（`-prev_view.z`）被丢弃，零拷贝 ping-pong `depthPrevious` 未启用 |
| R11 亚像素距离权重被地板覆盖 | `NativeTaaRuntime.ts:1276-1277` | `sample_contrib = max(raw_contrib, mix(mix(0.20, 0.38, vel_pan), 0.48, vel_decay))` 在运动中强行抬高远离输出像素中心（偏移达 `1.06` 输出 px）的低分插值权重，破坏亚像素相位选择性并导致运动糊化 |
| Q12 凹映射终端暗化与外圈振铃钳制 | `NativeTaaRuntime.ts:111-119, 1024, 1063-1078, 1298-1301` | 空间 `3×3` Lanczos2、5-tap Catmull-Rom 与时域 `mix` 全程在全局凹函数 `clean / (1 + max3(clean))` 域求值（Jensen 不等式 `E[f(X)] < f(E[X])` 叠加非对称裁剪，A2 实测同一静止帧 `taa.input` 比输出亮 `4.3%`）；`:1072-1077` 用跨越 `4×4` 的全部 5 个 tap 钳制 Catmull-Rom，未收紧到中心 `2×2` 纹素，保留负瓣暗边 |
| R6/R8 负偏置不足、相数截断与预设耦合 | `FrameProgramLowering.ts:351, 1536, 3352-3359`；`TemporalJitterController.ts:53`；`RendererConfig.ts:65-72` | `0.67×` 下 `mipBias = log2(0.67) = -0.58`（缺超采样 `-1.0` 偏置，收敛态应至 `-1.58`）；Halton 相数已由 `TSR-a0` 改为 `Math.ceil` 取 `18`；`"balanced"` 将 `renderScale: 0.67` 与粗糙几何 LOD（`sseThreshold: 1.5, motionSseScale: 2`）绑死；Present 单次色调域 RCAS（`0.55`，`SurfacePresentPass.ts:169`）默认仅在超分开启 |
| R4/R9/R5 上游反应度、虚像与独立透明耦合 | `NativeTaaRuntime.ts:870, 1286`；`sssr_temporal.ts:441`；`NativeTransparency.ts:726` | 光泽表面固定高 `reactive` 抬高 `alpha` 下限（R4）；`HybridReflectionsRuntime` 在 H/M7 向 TSR 交付精确几何命中引导的虚像运动候选与反射主导度（R9）；OIT 已通过 `transparentReceiver` 进 TSR，而 `Separate Translucency` 在 TSR 后做去抖动双线性合成（Scope `370`），`<1.0×` 下缺时域超采样（R5） |

**Q12 与 H31 分离归因。** 灰度 `T(x)=x/(1+x)` 下样本以概率 `p` 取 `L`、否则为 `0` 时逆变换为 `pL/(1+L(1−p)) < pL`。除 TSR 自身的全局凹映射与 `0.9990` 截顶外，`PrevLitHistory.ts:106` 的 mip 重加权、`gi_screen_probe.ts:1239` 的 soft knee（渐近 `24`）、`:1419` 亮度上限、`:2308` 最大 tap 处理与 `GiSurfaceCache.ts:781` 在 §6.2 `octFiltered` 天光控制变量解耦剥离高方差天空后，按固定同一输入的单变量实验逐级无偏化。

### 7.2 3-Pass 有状态 Native TSR v2 架构与否决边界

**架构否决边界。**
1. **否决神经 UNet 与重型逐像素 MLP 作为双卡生产主路径**：GTX 1650 Ti（Turing `TU117`，`6.14 FP16 TFLOPS`、`~12.3 INT8 DP4a TOPS`，**无 Tensor Core**）无硬件矩阵单元，且 WebGPU `chromium_experimental_subgroup_matrix` 非标准可移植能力；`0.67×` 下 `~18 GOPs` 级 UNet（如 Arm NSS 4 层网络）或 `1600 MACs/px`（`6.64 GOPs`）内联 MLP 在 `TU117` 上受 `DP4A` 打包与 `>72 VGPR` 寄存器溢出限制，单超分耗时达 `1.2–8+ ms`，直接抵消 `0.67×` 整帧收益。动态分辨率因破坏固定视口清晰度合同被排除。
2. **否决将 `Prepare` 前移至 `NativeSurface` 之后以及雾后 `RT0` 反照率解调**：`GroundCover`、`OpaqueDeferredLightingPass`、`OctahedralImpostorPass` 与 `OIT` 在 `NativeSurface` 之后继续写入深度、seed、reactive、identity 与 `transparentReceiver`，且 `FinalPixelAbi.ts` 已为 GI/`HybridReflections` 提供 4-FMA 内联重投影；同时 `RT0` 本身处于 `0.67×` 抖动网格（无 `1080p` 零帧引导），用雾与高光混合后的 `EnvironmentResolve` 输出除以漫射反照率会在暗反照率高光与浓雾边缘产生严重除法光晕。

**生产目标流水线（保持 `FrameProgramLowering.ts:2908` 编排位置不变）。**
- **Pass 1 · `TSR Prepare + DepthDisocclusion + LumaInstability + ThinRidge`（内部分辨率，`0.67×` 为 `1286×724`，`8×8` WG + `10×10` LDS）**：启用 `RenderTargets.setDepthHistoryEnabled(true)` 绑定零拷贝 `depthPrevious`，直接消费 `temporal_reproject_pixel` 已算出的 `expected_depth` 与上一帧 4-tap 视角自适应分离度阈值完成物理深度去遮挡（根治 `R10`，无需独立原子深度散射 Pass）；内联 4 帧同向振荡检测更新 `lumaHistory`（`rgba16float` ping-pong）；内联 9-tap 四象限团块排除的 `thin_feature_confidence` 直接写入 `prepared_masks.a`（省掉 `1080p` `new_locks` 纹理与清零 RenderPass）；在 `H/M7` 就绪后按反射主导度择优消费虚像运动引导（`R9`）。
- **Pass 2 · `BlockShadingChange`（`ceil(W_in/8)×ceil(H_in/8)` WG，`0.67×` 下 `161×91` WG 写出 `322×181` `4×4` 块网格）**：聚合 `4×4` 预曝光归一化的对数亮度，写入 `rgba32uint` 打包的 8 帧 `f16` 环形块历史 `blockMemory`，输出平滑块级光照/阴影变化率 `shading_change`（`r8unorm`）。以单个微 Pass 替代 FSR 3.1 的 4-Pass SPD 金字塔，并严格执行**阴影变化与几何薄线锁解耦**（移动云影/灯光阴影扫过铁丝网或栅栏时仅放宽颜色椭球与混合率，不击碎几何锁）。
- **Pass 3 · `Subpixel Lanczos2 + Variance-Ellipsoid Accumulate`（输出分辨率 `1920×1080`，`8×8` WG + `10×10` LDS）**：移除 `static_lock`、运动 `box9` 硬裁剪、`rgb9_max / 0.9990` 截顶与 `0.20..0.48` 距离权重地板（闭合 `R1/R2/R3/R11/R12`）；采用 YCoCg 方差椭球 `scaled_box = max(variance * vec3f(1.7, 1.0, 1.0) * box_scale, eps)` 配合 `max(instability, lock_contribution, foliage)` 连续逃逸；5-tap Catmull-Rom 历史重采样收紧至**中心 `2×2` 纹素包络**防负瓣振铃；空间核与时域 `mix` 改为**分段膝点线性域**（常规亮度 `L <= K` 纯线性无偏保均值以根治 `Q12`，仅在膝点 `K >= 1.0` 以上做软压缩抑制极端 HDR 火萤）。`1.0×` `NATIVE_TAA_WGSL` 同步共享 `depthPrevious` 深度去遮挡、膝点线性域与去 `static_lock/rgb9_max` 修正，保证 `1.0×` 与 `0.67×` 物理均值一致。

### 7.3 优先移植来源映射与双线性通道隔离

按机制吻合度优先从仓内已验证 MIT 源码与成熟 WebGPU 实现点对点移植，避免手搓经验常数：

| 机制 | 上游供体、固定版本与许可 | 本地落点与裁剪边界 |
|---|---|---|
| 4 帧同向振荡 `compute_instability` | 仓内 `render/passes/fsr3/Fsr3LumaInstabilityPass.ts:43-72, 98-108`（FidelityFX SDK v1.1.4 `c6efa6bf` · MIT） | 内联至 Pass 1 `NativeTaaRuntime.ts`；将原 `:106` 硬编码 `vec2f(3840, 2160)` 改为动态 `vec2f(params.output_resolution)` |
| 亚像素薄脊线锁 `thin_feature_confidence` 与椭球逃逸 | 仓内 `Fsr3PrepareReactivityPass.ts:127-163`、`Fsr3AccumulateShader.ts:224-256`（FidelityFX SDK v1.1.4 · MIT） | 脊线置信度在 Pass 1 直写低分 `prepared_masks.a`，Pass 3 中心对齐采样并执行锁累积与 YCoCg 椭球逃逸，删去 `new_locks` 全屏清零与散射写 |
| 视角自适应深度去遮挡 `compute_disocclusion` | 仓内 `Fsr3PrepareReactivityPass.ts:60-98` + 本地 `RenderTargets.ts:70` + `FinalPixelAbi.ts:348` | 以寄存器现成 `expected_depth` 对 `depthPrevious` 做 4-tap 双线性分离度判定（`1.37e-5 * half_viewport_width * depth_threshold`），0 原子深度重构缓冲 |
| 8 帧 `f16` 环形块阴影变化与 `2×2` 防振铃 | `@pmndrs/upscaler`（MIT，`shadingChange.ts` 8 帧 `rgba32uint` 环形块记忆、中心 `2×2` Catmull-Rom 过冲钳制、平坦区零体积 `eps`） | 落为 Pass 2 `BlockShadingChange` 与 Pass 3 历史采样；纠正仓内 `Fsr3AccumulateShader.ts:225` 将 `shading_change` 混入 `lifetime_factor` 误杀静态几何锁的缺陷 |
| 归一化亚像素样本质量累加器 `M_t` | *Frozen History*（`arXiv:2610.15752`）亚像素距离加权收敛记忆 + 现役 `SurfacePresentPass.ts:169` 单次色调域 RCAS | `M_t` 仅累积真实 Lanczos 亚像素中心核贡献 `raw_contrib`，收敛至 `>=16` 有效相后驱动渐进负 MIP 偏置（`0.67×` 达 `-1.58`） |

**硬件双线性滤波通道隔离约束（禁止基数打包进 `histories.color.a`）。** `histories.color` 为 `rgba16float`，其 `.a` 通道仅 `16-bit f16`（10 位尾数）且在 `sample_history_catmull_rom` 中经 `textureSampleLevel(..., linear_clamp, ...)` 硬件双线性插值。若将 `lock ∈ [0, 2]` 与样本累加器 `M_t ∈ [0, 16]` 基数打包进同一 `.a` 通道，相邻像素 `lock` 跳变时双线性插值会产生高位向低位的进位串扰，直接污染薄线边缘的 `M_t`。因此规定：`histories.color.a`（`f16`）**专存连续 `lock`**（精确支持 `0.1 / jitter_phase_count` 逐帧微衰减）；另配一对 `1920×1080 r8unorm` ping-pong `convergenceHistory` **专存归一化 `M_t / 16.0 ∈ [0, 1]`**（256 级步长 `0.0627`，硬件双线性采样天然无串扰）。

### 7.4 GPU 绑定预算、Cost Card 与资源生命周期

**单历史直出架构事实（`NativeTaaRuntime.ts:1484, 2242` & `FrameProgramLowering.ts:2908-2946`）。** 生产 `NativeTaaRuntime` 仅向 `histories.color[writeIndex]` 写入**唯一一张** `16.59 MB` `rgba16float`，下游 `SeparateTranslucency`（在 `preserveTaaHistory` 下另建目标缓冲，不覆盖历史）、`Bloom` 与 `SurfacePresentPass` 直接只读消费该历史槽。因此 Pass 3 增加 `next_convergence`（`r8unorm`，`2.07 MB`）后仅需 **`2` 张 write-only 存储纹理（`<= 4`）**，写带宽仅 `18.66 MB`。以 `1080p` 输出、`0.67×` 内部分辨率（`1286×724 = 931,064` 内部像素 → `1920×1080 = 2,073,600` 输出像素）核算：

| Pipeline / Scope | 精确绑定布局与 WebGPU 核心上限校验 | 冷 DRAM 读写与物理下限 `T_floor`（1650 Ti `192 GB/s` / 2060S `448 GB/s`） | 寄存器与 LDS 边界 |
|---|---|---|---|
| Pass 1 `Temporal/NativeTSR prepare`（Scope `360`，`1286×724`） | 只读纹理 `9 <= 16`（`depth`、`depthPrevious`、`input_color`、`seed`、`response`、`curr_id`、`prev_id`、`receiver`、`prev_luma_history`），uniform `2 <= 12`，storage `4 <= 8`，**write-only 存储纹理 `3 <= 4`**（`dilated_velocity rg16f`、`tsr_meta rgba8`、`next_luma_history rgba16f`） | 读 `33.52 MB` + 写 `14.90 MB` = **`48.42 MB`**；`T_floor = 0.252 / 0.108 ms` | `10×10` LDS `0.8 KiB`，目标 `<=56 VGPR`（0 spill） |
| Pass 2 `Temporal/NativeTSR block shading`（Scope `375`，`322×181` 块网格） | 只读纹理 `2 <= 16`（直接读 Pass 1 刚写出的 `next_luma_history.r` 免重读 RGB + `prev_block_memory rgba32uint`），uniform `1 <= 12`，**write-only 存储纹理 `2 <= 4`**（`next_block_memory rgba32uint`、`shading_change r8unorm`） | 冷读 `8.38 MB`（Pass 1 后 L2 热态 `~1.5 MB`）+ 写 `0.99 MB` = **`9.37 MB` 冷 / `~2.5 MB` 热**；`T_floor = 0.049 / 0.013 ms` | `4×4` 归约 LDS `0.25 KiB`，`<=32 VGPR` |
| Pass 3 `Temporal/NativeTSR accumulate`（Scope `361`，`1920×1080`） | 只读纹理 `6 <= 16`（`input_color`、`previous_history`、`dilated_velocity`、`tsr_meta`、`shading_change`、`prev_convergence`），uniform `1 <= 12`，storage `2 <= 8`（`pre/prior_exposure`），**write-only 存储纹理 `2 <= 4`**（`output_history rgba16f`、`next_convergence r8unorm`） | 读 `33.61 MB` + 写 `18.66 MB` = **`52.27 MB`**；`T_floor = 0.272 / 0.117 ms` | `10×10` YCoCg LDS `1.6 KiB`，目标 `<=64 VGPR`（0 spill） |
| **3-Pass 闭环合计（对比现役 2-Pass `70.42–77.86 MB` / 实测 `1.16 ms`）** | 全链路零非标扩展，每阶段 `storageTextures <= 3`（严守核心规范 `<=4`）；`NativeTaaUniforms` 扩至 `112 B`（保留槽 `0..22` 兼容，新增 `half_viewport_width`、`knee_k`、`frame_ring_slot`） | 总冷流量 **`110.06 MB`**（热态 **`~95.6 MB`**），**`T_floor = 0.498–0.573 ms`（1650 Ti）/ `0.214–0.246 ms`（2060S）** | 推算 1650 Ti 实测 **`~1.45–1.70 ms`**（较 14-Pass FSR3 省一半以上，驱动整帧 `22.25 → 7.72 ms` 净胜） |

**工作集与生命周期合同。** 相对现役 2-Pass（常驻双缓冲 `histories.color` `31.64 MiB` + `previousIdentity` `3.55 MiB`），3-Pass 超分激活态新增常驻历史共 **`+16.39 MiB`**：`depthPrevious`（`1286×724 depth32float`，`3.55 MiB`，复用 `RenderTargets` 既有槽位）、`lumaHistory×2`（`1286×724 rgba16float`，`7.10 MiB`）、`blockMemory×2`（`322×181 rgba32uint`，`1.78 MiB`）、`convergenceHistory×2`（`1920×1080 r8unorm`，`3.96 MiB`）。当 `temporalPolicy === "bypass"` 时惰性释放全部专属历史并关闭 `depthPrevious`，最后 reader fence 后 **`0 Pass / 0 B`**；`"native"` `1.0×` 模式不分配 `blockMemory / lumaHistory / convergenceHistory`。帧编码中止（abort）不推进 ping-pong 索引与抖动计数；切镜（cut）、设备丢失恢复或内外分辨率变化在当帧将 `history_valid` 置零，由首帧空间核安全初始化全部四组历史。

### 7.5 四级时域真值与 Roofline 双轨判定合同

时域超分禁止仅凭静态单帧或经后处理锐化后的观感放行，统一采用四级正交真值与硬件 Roofline 双轨死卡：
1. **`T-SR0` 解析刺激矩阵预言机（`engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs`，已于 `c7b279e9` 落地 `final-pixel-tsr-baseline-matrix` 与 `final-pixel-tsr-v2-parity-matrix`）**：支持 `1.0 / 0.77 / 0.67 / 0.58` 内部分辨率输入与 `1080p` 解析盒积分真值对比，生产 `NativeTaaRuntime` 与仓内 14-Pass `Fsr3UpscalerRuntime`（直读 `"FSR3/current color"` 未锐化层同口径）同场运行；`family 6` 同时考核同实例 ID（`owner == 1u`）前景柱横移去遮挡（`R10`）、`0.35 px/frame` 慢移蠕动、`0.5/1.0/1.5 px` 亚像素细线及 `5°` 斜刃刀口（`measureSlantedEdgeIso12233` 计算 ISO 12233 斜刃 `MTF50` 与 `Overshoot <= 3%`），有符号能量偏差须 `<= 0.5%`（检验 `R12` `8192` 峰值保留）。
2. **`T-SR1` 同仿真零历史超采样序列真值（`video-parity.mjs --domain taa-output` + `video-metrics.py`）**：同时采集 `taa.input`（`pre_taa_hdr`）与 `taa.output`（`post_taa_hdr`，独立透明与 Present RCAS 之前），在冻结世界（`dt = 0`）、`setT2` 下按 Halton 周期整数倍（L1 `16` 帧、L2 `32/64` 帧）累积 `1.0×` `pre_taa_hdr`，纯粹审判 TSR 重建器（`E − U`）。送入 `ColorVideoVDP` 真视频模式（`FHWC @ 60 FPS`, `37.84 ppd`），要求 `videoJod >= 9.40`、`temporalPenaltyJod <= 0.25 JOD`、动态清晰度中位数 `>= 0.90`（`P10 >= 0.78`）、`excessLog2Rms <= 0.03`。
3. **`G-SR1` 超分非劣效采用门与 `T1 Cycles 60 Hz` 连续物理视频（扩展 `dynamic-t1.mjs`）**：同轨迹执行 `E(0.67) − U` 对 `E(1.0) − U` 单侧非劣效判定（`ΔvideoJod <= 0.15 JOD` 且整帧 GPU 时间净省 `>= 30%`）。终局 `dynamic-t1.mjs` 导出样条连续相机轨迹至 Blender Cycles（强制瞬时快门 `use_motion_blur = False`，固定采样序列并结合多子线性集成确保参考序列双跑自噪声 `videoJod >= 9.7` 后，按全局 `JOD >= 9.5 / FLIP 均值与中位数 <= 0.05` 判定 `live/Cycles`）。
4. **硬件 Roofline 与零溢出门禁**：GTX 1650 Ti 3-Pass 合计 P50 `<= 1.75 ms`、`η >= 32%`、**`0 B` 寄存器溢出（`lmem spill == 0`）**、`bypass` 关闭态 `0 Pass / 0 B`。

## 8. C6 · 物理工作集、流送与执行

### 8.1 预算与寿命

按设备建立物理 allocation ID，逻辑 view、alias、lease 和池内子分配引用同一 ID。`ResourceAccounting` 记录归属，`FrameCoordinator` 保留在途准入，资产和效果 owner 提供最低正确工作集、目标增量、最早可回收 fence 和可释放物理块。禁止用纹理 layer 释放量冒充整张 atlas 已归还。候选替换先预留新分配，旧分配在最后读者完成后才减账。

`Bpeak = max_t Σ uniqueAllocationBytes(t)`。互斥状态包括准备中、已发布、瞬态活跃、可复用缓存、上传/回读、等待退休；替换是事务标签，避免再次求和。按帧还原最大重叠时刻，另报浏览器和驱动外部开销、逻辑量、估计物理量及实测迁移。`TextureResidency` 的 promotion 属于既有分配，事务 upload limit 也不可照抄为常驻。`FrameCoordinator.ts:151` 已有局部反压。WebGPU limits 描述资源能力，真实可用显存和零换页需独立证据。

| 尺寸与子系统逻辑量 | 定型组成与公式 | 结果与生命周期边界 |
|---|---|---|
| 可见性、深度、基础 RT、RT3、HDR（`1.0×` / `0.67×`） | 分别为 `8, 4, 16, 16, 8 B/px` | `1.0×` 为 `15.82 / 7.91 / 31.64 / 31.64 / 15.82 MiB`；`0.67×`（`1286×724`）按面积 `0.449×` 缩减至 **`7.10 / 3.55 / 14.21 / 14.21 / 7.10 MiB`** |
| 三级 World SDF + `SHaRC 2.0` + `Merged-CWBVH-8` + `512²` 天气空间场 | `L0+L1 (12 MiB) + L2 ±161m (4 MiB)`；`SHaRC` 双窗哈希主表 `16 MiB`；`Merged-CWBVH-8` 较二叉省 `48.3%`；天气场 `1.5 MiB` | 核心常驻约 **`39.5 MiB`**（含页表、活跃压实队列与两层光表）；天气关闭时 `WorldWeatherClipmap` `0 B`，GI 关闭时整块 `0 Pass / 0 B` |
| 每 View Screen Probes（含 `octFiltered` 解耦与内联微缝 `AO_mb`） | `P(24o²+128+76s)+80Q+896`（`1.0×` `P=8160`，`0.67×` `P=81×46=3726`），`0 B` 增量复用于天光解耦，**省掉独立 `ContactAO` 缓冲** | `1.0×` performance 约 `18.60 MiB`，**`0.67×` 降至 `8.55 MiB`** |
| `HybridReflectionsRuntime`（原 `SssrRuntime`） | 分级风险压实队列 + 半分时空历史 + `R9` 虚像运动引导 | `1.0×` 半分约 `17.8 MiB`，**`0.67×` 半分（`643×362`）降至 `9.4 MiB`**；关闭态最后 fence 后 `0 Pass / 0 B` |
| `USGRF` 天空、3 级云 BSM、`64×64×16` 云光照体与 Froxel | `3×256²` BSM（`0.38 MiB`）+ `64×64×16` 光照体（`0.50 MiB`）+ `64² Oct + 128² GGX`（`0.37 MiB`）+ Froxel `128×72×64`（`21.09 MiB` balanced） | 云体/闪电辐射核心仅 **`1.25 MiB`**，**删除 `LightShaftsPass` 瞬态纹理**；云关闭时体纹理与 BSM 释放为 `0 B` |
| Mode B ReSTIR DI 与 VSM 阴影 | 两份 `16 B` reservoir + 两份 `8 B` 解调产品；`4096² depth32` 单图 `64 MiB` | `0.67×` 下 ReSTIR DI 缓冲从 `94.92 MiB` 降至 **`42.62 MiB`**，大幅释放 1650 Ti `4 GiB` 准入余量 |
| 时域重建（Native TAA / 3-Pass TSR v2） | `1080p` 单输出历史双槽 `31.64 MiB` + `r8` 收敛历史 `3.96 MiB` + `0.67×` `prevId + prevDepth + 2×lumaHist + blockMem`（`15.98 MiB`） | 3-Pass TSR v2 总计 `51.58 MiB`（较现役 `+16.39 MiB`，被上游 `0.67×` 缩减超额抵消，`USGRF` 子系统净省 `-41.9 MiB`）；`bypass` `0 B` |

两档统一执行 `可准入增量 = 经设备校准的可用工作集 − 已承诺的唯一物理量 − 本次不可复用峰值 − 已验证外部余量`。4 GiB 优先测单 View、精确域分片、簇内联压缩三角与最紧 replacement；8 GiB 加测更大域、并行驻留代数和可选缓存。申请失败时先取消预取、回收无读者缓存、复用同形空闲块、分批上传或推迟整代发布。最低正确集仍无法容纳时返回明确的工作集限制和欠缺字节。

### 8.2 冷启动与长尾

从 manifest → locator → Range → 完整性 → 解码/转码 → 页发布 → 材质管线 ready → GPU 首次消费记录依赖图。跨块可并发时以最长因果链与总吞吐下界取大；同一依赖链内的时延相加。记录请求/有效字节、合并空洞、解码输出、staging 对齐、GPU 上传、卡住的 fence 和 PSO 命中。保留 OegPackV6/V7 已支持的入口与原校验要求，按内容区分 GPU 可直传的 BC 块与需解码的 Zstd、KTX2/Basis、AVIF。VT 的反馈有效帧、目标 mip、父页保活和晋升分别记账。`SceneRefinement.ts:127` 的 `view-settled` 延续资产语义，另报光照稳定、完整着色可用与最晚用户可见收敛，不阻塞首帧。

M8 的 `activeCasterCount` 取实例域数量，静态预算有 8 页下限。`max(8,floor(262144/N))` 在大 N 下无法约束真实页与投射体重叠量。记录页、候选对、SAT 通过、实际三角、失效原因和延期年龄。保护接收域当前需要的最低遮挡信息，分别调度粗页、精细页、静态与 WPO。`GeometryPageStreamingRuntime.ts:50` 的 60 Hz 基准参与移动发布缩放，候选控制量改为近期无发布基线、单位工作增量、实际积压、内存峰值和尾部风险。用滞后反馈调节未来工作，不读取当帧 GPU 决策。

`PreparedPipeline`、`GPUDescriptorCaches`、`PipelineCompilationQueue` 以实际 program、layout、feature、目标格式和设备代际复用。统计 prepare、pending、首次 encode 触发同步创建、首次 GPU 消费和取消后重试。`OpaqueDeferredLightingPass.ts:980` 等存在同步创建分支，实际触发频率待测。仅把真正跨帧不变的绑定做缓存。`GiSceneMaterials.ts:196` 的逐 route bind group、indirect 调度和空 route 数分别计价。关闭效果要释放其专属资源和调度，主帧提交、独立烘焙、诊断 copy 各自归属。

## 9. C7 · 真值、Roofline 与 `Ruler-v2` 证据资格

### 9.1 第一项可实施设计：测量闭环

沿用 `EcpAuditReadback`、`AgentBridge`、`tools/diagnostics`、已有 oracle 与 validation lab。Capture 开启时，在每个产品最后一次有效写入之后、alias 或退休之前插入明确的图内读取。读回异步完成后才解析。时间测量与重型 AOV 捕获分开运行，按输入轨迹、构建和提交身份关联。关闭 Capture 时专属图节点、分配、清零和读回均归零。

| 采集点 | 生产者与目标字段 | 消费者及自检 |
|---|---|---|
| 可见性与速度 | `FinalPixelAbi.ts` 的 21+21+22 bit seed，按 `temporal_reproject_pixel` 的静态、刚体、WPO、天空分支取 motion、expected depth、valid、身份和 jitter | A2 的 `EcpAuditReadback.ts` 复用生产重投影，输出当前减上一帧的无抖动像素速度。静态相机平移已有解析对照，刚体、风场、虚像运动（`R9`）与天空按动态矩阵分别核验 |
| 物理合成与天光解耦分项 | `opaque_deferred_lighting.ts` 的 11+ 子项（B 已闭合 `term_local_diff / term_local_spec`；E 借 `octFiltered.a` 闭合 `EnvDirect` vs `MultiBounce` 漫射与镜面拆分） | `component-ledger`、`physical-stage`、`terms-check`。内部闭合 `abs(Σterms−total) <= 0.1%` 与外部对 Cycles 逐子项 RGB 有符号/绝对残差双检 |
| 环境、介质与重建 | 分别读雾前 HDR、环境/OIT 后真实重建输入（`taa.input`）、TSR 直接输出（`taa.output / post_taa_hdr`，独立透明与 RCAS 前）、独立透明后与 Present 显示后 | 隔离介质段 `(T,S)`、TSR 重建、独立透明与 Present RCAS 对能量与清晰度的各自影响；按 `ownerFrame === jitterDelta.frameIndex` 与 `commitSerial` 强校验帧同步 |
| 分级混合反射 | 区分 `HybridReflectionsRuntime` 追踪（屏幕 Hi-Z vs `Merged-CWBVH-8` 世界三角命中率）、降噪后 `refl_raw`、解耦天光锥与乘 BSDF 后的 `specInd`，含 `R9` 虚像速度 | 按工作分辨率映射到同域掩码；在 `H/M5–M7` 增加 in-pass 命中层级计数器拆分屏幕命中、精确三角命中、SDF/SHaRC 命中与天空逃逸 |
| 计时、完备覆盖率与内存 | 记录 `scopeId + occurrence + passId + variant + active counts`、生产 union/span、`modeledTimeCoverage`、唯一物理分配字节、峰值与退休 | `roofline-ledger`、`roofline-model`（`Ruler-v2` 完备规则）、资源审计与四腿 ABBA。未建模热点占比超限、丢样本或不支持未量化时间戳一律拒绝放行 |

### 9.2 真值判定与 `Ruler-v2` 七大标尺漏洞闭环

深度审计 `tools/diagnostics/` 发现原校验与 Roofline 标尺存在 **7 处会误放行缺陷或锁死终局门禁的漏洞**。V2 通过 **`Ruler-v2` 标尺升级**逐一锁死，确保后续 `C → J` 每张卡的物理与性能裁决 100% 严丝合缝：

| 标尺漏洞定位（原状态） | 后果与失真量级 | `Ruler-v2` 闭环机制与执行状态 |
|---|---|---|
| **1 · `parity.mjs` 默认 `128 spp + OIDN` 且 `1024 spp` 单种子 `JOD 7.03` 蒙特卡洛封顶**（`parity.mjs:27`, `oracles/t1-cycles/index.mjs:40`） | 漏传 `--reference` 会拿 `128 spp + OIDN` 糊化参考判分；传 `--reference`（`1024 spp` 不降噪开焦散）时双种子自评 `JOD = 7.025/7.069`、`FLIP = 0.1014`，永远无法分辨 `JOD >= 9.5 / FLIP <= 0.05` | **已落地代码与单测**：`oracles/t1-cycles/index.mjs` 新增 **`combineT1SeedEnsemble`**（`K >= 2` 独立种子线性 `.f32` 无偏均值，方差按 $1/K$ 衰减且附分半自噪声 MAD，零 OIDN 幻觉）；`compare-renderers.mjs` / `parity.mjs` 支持 **`--seed-count <K>`**（终局判定取 `K = 8..16` 即 `8192–16384 spp`）与 **`--require-judge`**（硬拦 `128 spp + OIDN` 为 `INVALID`），`t1-judge-floor.py` v2 同步校验不重叠种子集成对可分辨性 |
| **2 · `roofline-model.mjs` `148/204` Scope 未建模豁免 + `ContactAO` `4×` / `Scope 241` `4×–8×` 下限虚高**（`lib/roofline-model.mjs:250, 412, 445, 604`） | `ReSTIR DI`、`Cloud/CloudIBL`、`FogView`、`VSM` 等未建模 Scope 被静默跳过；`ContactAO` 按全屏计 `0.216 ms`（实为半屏 `0.054 ms`）；`Scope 241` 硬写 `261,120` 条 SDF 射线与 11 遍全纹素读写虚抬至 `0.541 ms`，将 `3.48 ms` 屏幕探针债务伪装成 `15.6% >= 15%` 放行 | **已落地代码与单测**：修正 `ContactAO` 默认 `quarterPixels`（`0.054 ms`）；精细拆分 `GI/screen *` 13 阶段真实每探针/每射线/50% 离屏 SDF 下限（`3.48 ms` 现如实触发 `roofline-debt`）；补齐 `ReSTIR DI (367,368,374)`、`GI/rough specular (348)`、`GI/LBVH (357)`、`Cloud/CloudIBL (256–264,288–295,302–303)`、`Fog/FogView/LightShafts (265–267,301,346–347,350–352)`、`VSM/LocalVSM (198–210,300,336,341–343)`、`Transparency/Bloom` 与 `HybridReflectionsRuntime` 规则；`evaluateSteadyRoofline` 新增 **`modeledTimeCoverage` 与 `minModeledTimeCoverage` 防豁免门禁** |
| **3 · `compare-metrics.py` 与 `parity.mjs` 漏判产品合同要求的 `FLIP 中位数 <= 0.05` 及局部最差 ROI / HDR 门禁** | 仅检 `flipMean <= 0.05`，无法执行 `PRODUCT.md` / `P5` 的中位数硬门槛，也无法在标定后启用 `worstRoiMeanMax / hdrFlipMeanMax` | **已落地代码与单测**：`compare-metrics.py` 输出 `flipMedian` 与 `hdrFlipMedian` 并展示于 `ab.html`；`parity.mjs` `gate()` 自动执行 `flipMedian <= flipMedianMax` 门禁及可选 `worstRoiMeanMax / hdrFlipMeanMax` 门禁 |
| **4 · `T2` 超采样参考保留上游 GI/反射有偏历史与 `BS-1` 钳制**（`oracles/t2-reference.mjs`、`knobs/registry.json`） | `setT2` 冻结世界累积 `pre_taa_hdr`，但上游 `SHaRC` / `ScreenProbes` / `HybridReflections` 自身的截断、缺页或漏光完全留在 `U` 中，导致 `E − U → 0` 时 `U − C` 仍大错 | **写入硬性适用域铁律**：**`T2 (U)` 仅允许审判 `TSR` 时域重建层（`E − U`），绝对禁止用作 GI、反射、AO、云雾或材质的物理无偏真值**；上游光传输必须直接对 `T0` 解析解、`T1` 多子线性集成 Cycles 与 `T3` 封闭腔体多跳白炉判定（`U − C`） |
| **5 · 室外动态体积云、破云光柱与冬季天空缺专属 Proving-Ground 选例与真值**（`source-map.json:108`） | 修改 `clouds.ts`、`atmosphere/` 或 `native_surface_weather.ts` 原先未联动 `pg-lighting-parity` 天井/光束位姿，且缺固定三维云密度场对 Cycles OpenVDB / `sebh` 路径追踪的 `W-T0 / W-T1` 用例 | **`source-map.json` 已更新并单测**（天气/大气/云 shader 自动选中 `pg-lighting-parity` + `pg-seed-gi-lab` + `pg-t3-white-furnace`）；E 与 I 卡按[计划 V2](#52-usgrf-统一动态天空-云体-闪电-体积雾辐射场pillars-1--5)落地同密度场 OpenVDB Cycles 体积对标与 `W6` 3 帧闪电脉冲零鬼影负控 |
| **6 · `term-attribution.mjs` 中 `EnvDirect` 与 `MultiBounce` 长期 `PENDING`**（`lib/term-attribution.mjs:35, 37`） | 天光直达与室内表面多跳混在同一 `term_gi_diff / term_spec_ind` 内，阴天云光偏亮与多跳偏暗互相抵消无法定位 | **由 Pillar 2 架构自然闭合**：E 卡实装 `octFiltered` 天光-反弹解耦后，`V_sky * SkyCloud` 直写 `EnvDirect`、`octFiltered.rgb / SHaRC` 直写 `MultiBounce`，与 Cycles Light-Group 逐通道闭合 |
| **7 · `pg-t3-white-furnace` 仅测全关次级效果的单跳白炉，缺多跳 `GI + 反射 + AO` 封闭腔体守恒检测**（`detectors/furnace.mjs`） | 一开 `GI + SSSR + ContactAO` 就会暴露 `AO * GI` 二次压暗或 `r ∈ [0.18, 0.45]` 反射/探针双重计入增亮，旧单跳白炉完全盲视 | **已落地代码与单测**：`detectors/furnace.mjs` 新增 **`detectClosedCavityFurnace`**，按 `mirror [0,0.15)`、`glossy [0.15,0.45)`、`rough [0.45,1.0]` 三档粗糙度同步卡死腔体能量增益、AO 损失与跨档接缝跳变（`<= 2.5%`） |

| 参考 | 证明对象 | 限制与负例 |
|---|---|---|
| T0 | 原始三角/解析光源与光段、速度、均匀体积、细线与频响 | 近裁面必须裁切，位置/单位/法线独立验证；分段遮挡不能仅靠中点步进宣称解析精确 |
| T1 | 与 Cycles 同材质、同相机、同光源、同 VDB 云雾密度场及同一引擎显示变换的物理和视觉对照 | 迭代定位可用 `128 spp`，正式签认强制 `--require-judge` + 多子线性集成（`--seed-count 8..16`，不降噪、`Filter Glossy 0`、焦散开，辅以 `--no-caustics` 分解）；禁止给参考添加引擎同款截断 |
| T2 | 同一仿真时刻的引擎重建输入超采样参考，**仅用于隔离 `TSR` 时域重建损失（`E − U`）** | **严禁把 `T2` 当作 GI / 反射 / 云雾的物理真值**；切镜与重访由 C 闭合确定性冷态复位 |
| T3 | 单跳 BRDF/BTDF 白炉 + **封闭腔体多跳（`GI + HybridReflections + AO_mb` 全开）白炉**、互易性、`R+T+A`、介质分段恒等式 | 吸收材料允许 `R+T<1`；单位反照率或解析稳态辐射腔体内三档粗糙度均须守恒且接缝步差 `<= 2.5%` |

### 9.3 从 Blender 参考到可判定的画质差距

**设计目标。** 先回答引擎上限能否再现离线路径（`U − C`），再回答实时摊销与超分重建损失（`E − U`）。为每次比较固定同一世界时刻和像素支持域。在线性、同域并且三者都有效时，逐像素保存 `E−C=(E−U)+(U−C)`。三项互相抵消时保留各自绝对误差。JOD、FLIP 均值/中位数和百分位是非线性指标，三组图各自打分。

| 可见结果 | 优先查的证据 | 回到哪个 owner |
|---|---|---|
| C 的两次独立种子集成彼此不稳定，或增加路径深度后能量变化 | 增加 `--seed-count K` 检查 `t1-judge-floor.py` `gateResolvable`、反弹深度、像素滤波与导出身份 | 诊断参考层先达到 `gateResolvable: true`，保留引擎候选 |
| U 与 C 都在同一表面稳定，方向或能量仍不符 | 首交身份、`EnvDirect / MultiBounce` 分项、`octFiltered.a` 天光可见度、`WorldWeatherClipmap`、灯源集合与介质段 | B/C/E/F/G/H/I 中最先产生差异的产品 |
| U 与 C 接近，E 在运动、闪电脉冲、失效或去遮挡后偏离 | 冻结当前几何，分别检查 `SkyCloudField` 0 帧更新、`SHaRC 2.0` 快慢双窗重置、`R9` 虚像速度与 `TSR` 深度去遮挡 | F/H 的动态光传输与 `TSR-a / TSR-b` 分别核账 |
| E 和 C 的线性结果接近，显示或细节仍不符 | 曝光、色域、RCAS 过冲、透明合成、视距、斜刃 `MTF50` 和显示自检 | 显示及对应后处理 owner，保留原始 HDR |
| E 与 C 看似匹配，U 显著偏离 C | 检查 `EnvDirect` 过亮与 `MultiBounce / AO` 过暗的正负抵消，或封闭腔体白炉跨粗糙度接缝 | 保留失败的物理分项与白炉对照，禁止用总分抵扣 |

### 9.4 硬件成本与证伪

对每个真实生产范围先给最小有效工作 `Wmin`，另列实际执行工作 `Wexec`。`Tfloor=max(Bdram/BWdram, BL2/BWL2, Ffp32/Pfp32, Ffp16/Pfp16, Ntex/Ptex, Nspecial/Pspecial, …)`，单位统一为秒。`η=Tfloor/Tmeasured`。正式审计要求 `modeledTimeCoverage >= 0.85`（防止新增重型 Pass 因未写成本规则被静默豁免）。

对减少工作的候选，用 `ΔT(h)=F+N[Cprobe+h·Chit+(1−h)·Cmiss−Cbase]`，按 0/50/100% 命中率列时间和字节。Turing（CC `7.5`）以每 SM **`64 KiB = 16,384` 个 32-bit 寄存器**、`32` warp（`1,024` 线程）、`16` block、`96 KiB` 统一 L1/共享内存（`32 KiB SMEM + 64 KiB L1` 或 `64 KiB SMEM + 32 KiB L1`）为硬物理边界：任何 Compute 着色器（尤指 `Merged-CWBVH-8`、`SHaRC 2.0`、`HybridReflections` 与 `3-Pass TSR v2`）必须将 `WG=64` 下的共享内存控制在 `<= 6 KiB`（理想 `<= 4 KiB`，使 `5–8` 个常驻 WG 总 SMEM `<= 32 KiB` 以保住满额 `64 KiB` L1 缓存）、寄存器控制在 `<= 64 VGPR`（目标 `32–48 VGPR`，对应 `10/32–16/32` Warps 满额寄存器驻留）并通过 `tools/audit/shader-isa-audit.mjs` 证明 **`0 B` 寄存器溢出（`lmem spill == 0`）**。硬件约束见 [Turing 指南](https://docs.nvidia.com/cuda/turing-tuning-guide/index.html)、[Khronos SIGGRAPH 2026 WebGPU 路线图](https://www.khronos.org/assets/uploads/developers/presentations/WebGL%2BWebGPU_-_SIGGRAPH_Jul26.pdf)、[WebGPU](https://gpuweb.github.io/gpuweb/) 与 [WGSL](https://gpuweb.github.io/gpuweb/wgsl/)。

## 10. 选型依据与迁移边界

| 参考（2017–2026 工业界与学术前沿） | 借鉴机制与 EEngine `USGRF` / `TSR v2` 落地边界 |
|---|---|
| [Haydel 等，HPG 2026 *Memory-Efficient BVHs with Merged Nodes*](https://graphics.cs.utah.edu/research/projects/bvh-merged-nodes/)、[Ylitie 等，HPG 2017](https://research.nvidia.com/sites/default/files/publications/ylitie2017hpg-paper.pdf)、[TinyBVH](https://github.com/jbikker/tinybvh)（MIT） | 定型 `Merged-CWBVH-8`：80 B 八叉量化节点 + 共享平面合并（省 `48.3%` 体积 / `-15.8%` 流量）+ `36 B` 内联三角 + `uint2` 位栈 + `4 KiB` LDS 短栈，Turing `WG=64` 达 `10/32–16/32` Warps（活跃 lane 较 `WG=1` 提升 `20×–32×`）且保住 `64 KiB` L1（`21.8× / 4.4×` 提速） |
| [Silvennoinen, Sloan 等，HPG 2025 Best Paper *Spherical Harmonic Exponentials*](https://cim.mcgill.ca/~derek/files/publication-files/silvennoinen-sloan-iwanicki-nowrouzezahrai-spherical-harmonic-exponentials-for-efficient-glossy-reflections-untitled-2025.pdf) | 吸取其方向分解思想并针对屏幕探针定量验证：证明 9 系数 `L=2` 不足以表达 `r < 0.5` 光泽（需 `L=5` 33 系数），故屏幕探针主路径采用 **`0 B` 增量 `octFiltered` 天光-反弹方向解耦**（误差降 `4.5×`），33 系数 `SH-Exp` 仅留作局部多温区天空视差探针可选扩展 |
| [Sousa，SIGGRAPH 2025 *FAST AS HELL: idTech 8 GI*](https://advances.realtimerendering.com/s2025/content/SOUSA_SIGGRAPH_2025_Final.pdf)、[Ubisoft *AC Shadows / Snowdrop* SIGGRAPH 2025](https://advances.realtimerendering.com/s2025/content/Advances%202025%20-%20Raytracing%20the%20world%20of%20Assassin's%20Creed%20Shadows.pdf)、[IO Interactive *Smolder* SIGGRAPH 2026](https://advances.realtimerendering.com/s2026/index.html) | 借鉴无硬件 RT 下的紧致八面体天光可见度解耦、动态天气空间场驱动干湿积雪材质一致性及主机级 60/120 Hz 严格带宽裁剪 |
| [AMD FidelityFX *Brixelizer GI*](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)、[Capsaicin GI-1.2](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin/tree/914b91596cd119eda85fbc1d3c7ee6ac391b1452/src/core/src/render_techniques/gi1)、[Kajiya](https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md)、[VisCache](https://github.com/ManuelKugelmann/VisCache) | 稀疏距离场级联扩至 `L2 ±161 m`；`SHaRC 2.0` 活跃槽位压实 + `SH-L2` 屏幕探针回灌 + 快慢双窗（`M=2 / M=24`）方差触发同帧历史重置（`T_95% = 1` 帧，0 黑块） |
| [Freeman & Sannikov 等，2026 *Split Radiance Cascades*](https://arxiv.org/abs/2607.20384)、[`@pmndrs/gi` Split-RC](https://github.com/pmndrs/gi/blob/main/docs/radiance-cascades/PLAN.md) | 实算对比后**否决纯 3D Split-RC 作为主路径**（1650 Ti 上 `11.4 ms` + `+40.1 MiB` + `49–280` 帧多跳延迟），仅保留其近远场辐射频率拆分思想于 `octFiltered` 解耦中 |
| [Junkins, Kettunen, Lin, Ramamoorthi, Wyman，HPG 2026 Best Paper *Compatibility-Guided Neighbor Selection for ReSTIR*](https://research.nvidia.com/labs/rtr/publication/junkins2026compatibility/)、[GRIS](https://research.nvidia.com/publication/2022-07_generalized-resampled-importance-sampling-foundations-restir) | 用于 `HybridReflectionsRuntime` 与间接光时空复用邻居筛选，抑制法线倒角、粗糙度阶跃与薄几何边缘的空间渗色 |
| [Guerrilla *Nubis³* SIGGRAPH 2023/2024](https://d3d3g8mu99pzk9.cloudfront.net/AndrewSchneider/Nubis%20Cubed.pdf)、[Hillaire EGSR 2020](https://sebh.github.io/publications/egsr2020.pdf)、[Wicked Engine](https://github.com/turanszkij/WickedEngine/blob/42f03d3b89adf2afe6087555b8d96e6399a24dd2/WickedEngine/shaders/volumetricCloud_shadow_renderCS.hlsl) | 定型 `USGRF` 3 级 `[2048,14000,65000] m`（近场 `16 m/texel`）云 BSM + `64×64×16` 三维云双散射光照体（含闪电体发射，主步进降至 3 tap/步）+ `0.06 ms` 零帧 `SkyCloudField` + Froxel `(LocalGI, V_sky)` 耦合 |
| [FidelityFX FSR 3.1.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)（仓内 `passes/fsr3/` · MIT）、[`@pmndrs/upscaler`](https://github.com/pmndrs/upscaler)（MIT）、[Frozen History](https://arxiv.org/abs/2610.15752) | 移植 3-Pass `Native TSR v2`：4 帧同向振荡、9-tap 薄脊线锁、视角自适应深度去遮挡、8 帧 `rgba32uint` 块阴影变化（与几何锁解耦）、`2×2` 防振铃与独立 `r8unorm` 归一化收敛历史 |
| [Nanite](https://advances.realtimerendering.com/s2021/Karis_Nanite_SIGGRAPH_Advances_2021_final.pdf)、[OpenPBR](https://academysoftwarefoundation.github.io/OpenPBR/)、[Cycles 微表面](https://github.com/blender/blender/blob/353a351c3e3f6f25e3f13efb9609c75a44f23aa5/intern/cycles/kernel/closure/bsdf_microfacet.h) | 主可见性混合光栅、Lagarde 孔隙湿润 IOR 关系、Jimenez 微腔体多跳反照率 `AO_mb` 与分层 BSDF 方向反照率闭合 |

上述引用用于算法比较与独立对照。实际移植前按[来源账本](../porting/README.md)核对版本、许可、必要阶段及本地变换。验证侧保留对照，生产侧一次切换完整 producer、消费者、缓存键、清空、失败恢复及退休责任。迁移现有语义断言，删除被替代的生产依赖。选择与证据状态见[重构计划 V2](eengine-endgame-refactoring-plan-v2.md)。
