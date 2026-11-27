---
id: domains/shading
state: current
verifies:
  files:
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/ao/XeGtaoMainPass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/WeatherEndpoints.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiScreen.ts
    - engine/src/render/depth/NearestDepthPyramid.ts
    - engine/src/render/gi/GiWorld.ts
    - engine/src/render/gi/GiSdfWorld.ts
    - engine/src/render/gi/GiSdfClipmap.ts
    - engine/src/render/gi/GiSdfClipmapPlan.ts
    - engine/src/render/gi/GiWorldLighting.ts
    - engine/src/render/gi/GiClipmapWindowPlan.ts
    - engine/src/render/gi/GiCardCapture.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/shaders/gi/gi_sdf_compose.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/shaders/gi/gi_trace.ts
    - engine/src/shaders/gi/gi_screen.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按执行顺序）

| 阶段 / Owner | 核心源码入口 | 当前实现事实 |
| :--- | :--- | :--- |
| **Opaque Directional（V6 M2）** | `OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts` | 全率单写 `rgba16float`（RGB 太阳+云辐照，A VSM 可见度）；`8×8` 平面广播、`Unlit` 零绑定早退、近景 5→9 / 远景 4-tap VSM 快路径。 |
| **Local Lights** | `LocalLightWorkGenerator.ts`、`native_local_lighting.ts` | 消费 Scene `LightDatabase` 与最终 Visibility/Depth，生产稀疏 cluster 索引（溢出回退完整同数学求值）。 |
| **XeGTAO（V6 M5）** | `engine/src/render/ao/*`、`xegtao_*.ts` | 固定率管线（`Performance` 8-tap / `Fast` 12-tap / `Directional` 18-tap Bent / `Reference`），独立低率时域稳定 + 表面感知全率 Resolve。 |
| **生产 GI** | `engine/src/render/gi/GiRenderer.ts`、`GiWorld`、`GiScreen`、`shaders/gi/gi_{trace,world_lighting,screen}.ts` | **现役是屏幕探针 + 网格 SDF clipmap**。前置 GI 输出 `indirect-diffuse` D 与 visibility；`NativeSurface` 消费后、SSSR 前捕获不透明 HDR，供下一帧的屏幕与世界命中重投影。下文描述已提交（`dbc6e34e`）的现役链路；未提交工作树中 `GiRenderer` 已改接 B1 候选 owner，但未验收、旧文件未删，状态以[工作线](../workstreams/gi.md)为准，[新设计](../design/eengine-gi-world-gather-2026-11.md)未上线。 |
| **NativeSurface（V6 M2）** | `NativeSurface.ts`、`NativeExecutionTiles.ts`、`shaders/native/native_surface.ts` | 按 `(Program, BindingSet)` 分桶间接执行；支持编译期切线/清漆 DCE、`wg_cache_cluster` LDS 缓存广播、VT 分层单 Mip IGN 采样；输出预曝光 Rec.2020 HDR、`rg32uint` TemporalSeed 与稀疏 SSSR 接收面。 |
| **SSSR（V6 M5）** | `SssrRuntime.ts`、`sssr_*.ts` | Base/Coat 独立历史与能量替换；V6 M5 新增空工作闸门与 `quarter-rate` 档。 |
| **透明与天气合成（V6 M5）** | `NativeTransparency.ts`、`WeatherEndpoints.ts`、`EnvironmentResolvePass.ts` | 四近层 + 加权尾 WBOIT；Weather 合并为单一 `rgba32uint` 端点（`31.64 MiB @ 1080p`）；`EnvironmentResolvePass` 统一输出 FinalHDR 与时域遮罩。 |
| **体积云视图（`CloudView`）** | `CloudView.ts`、`CloudTemporal.ts`、`PhysicalWeather.ts`、`shaders/clouds.ts` | 引擎默认（2026-11-24）1/2 内部分辨率网格 + 4×4 交错、march jitter 开、Catmull-Rom 合成；1/4 网格只允许 smooth（sharp 被夹到 2×2 texel 会出 4×4 像素阶梯）。全分辨率网格必须配 8×8 交错（2×2 时积分约 15.7 ms）。已知缺口：相机运动时细节约减半。数字见[性能基线](../performance/README.md)「体积云视图网格与时域」。 |

## 现役 GI：屏幕探针与网格 SDF

- **公开设置**：`globalIllumination: { enabled, profile: "performance" | "quality", contactOcclusion }`（`contactOcclusion` ∈ [0, 1]，默认 0.5；`GlobalIlluminationSettings.ts`，`Renderer.setGlobalIlluminationSettings`），不保留 `surfelGi` 别名。Sponza / Dungeon / Bistro 示例默认开启性能档；Bistro 用 `?gi=0` 关闭、`?gi=quality` 切到对比档，Bistro 的验证脚本固定传 `gi=0`，与历史基线一致。
- **Owner 链**：`RendererCore` → `GiRenderer`（每个 World 一个）→ 世界端 `GiWorld`（网格 SDF 图集与常驻 `GiSdfWorld`、clipmap 窗口 `GiClipmapWindowPlan`（只算原点与环索引）、clipmap `GiSdfClipmap` / `GiSdfClipmapPlan`）/ `GiWorldLighting` + 每个 View 一个 `GiScreen`（每帧 13 pass，NativeSurface 之后 1 个 radiance capture）→ FrameProgram `indirect-diffuse` → `NativeSurface` Final Pixel 读取一次。`NearestDepthPyramid`（r32float，mip 1..6）由 GI 屏幕追踪和 SSSR 共用。
- **帧编码**：primary View 按 serial 推进世界更新（有脏行才合成）；各 active View 执行光照解析、13 个 screen stages 与后置 radiance capture。`GiRenderer` 报告的 `frameDispatches` 是公式，不涵盖卡片捕获、多 View 或条件跳过，不能当 GPU dispatch 实测。主要 scope：309 合成、228 缓存解析、232 screen march、243 hit resolve、242 world resolve、233 project、306 thin-probe cache store、315 radiance capture；238 是共享的 NearestDepth。
- **射线类别**（`GI_SCREEN_RAY_CLASS`，存在 `rays[].w`）：1 `screenRadiance`、4 `worldHit`（SDF 命中读上一帧辐射度）、5 `environmentMiss`、6 `worldCached`（步数用完读 brick 缓存）、7 `worldNearest`（步数用完读终点处上一帧画面）、8 `worldUnlit`（SDF 命中但重投影被拒，为 0）。2 / 3 在 P1 删除。
- **光照事件**（W6 S6）：`GiRenderer` 每帧比较太阳方向（> 5°）、太阳亮度（> 20%）和光源 / 环境 epoch；触发后 32 帧内屏幕 probe 历史上限从 8 降到 2、D 时域混合 ≥ 0.5，brick 缓存跟得更快。
- **直接消费者**：非 bootstrap 的 Final Pixel 编译 D 和天空可见度绑定；无 GI 生产者时绑定 1×1 中性资源，运行时开关不重编译材质程序。D 为 `rgba16float`（RGB = E/π，A = 视深；性能档半宽高），按深度与置信度替换/混合 diffuse IBL。base/coat 环境近似与 SSSR 可扣除的 baseline 同用 GI；visibility 也供 TemporalSeed reactivity 与诊断。
- **不阻塞帧**：后台 pump 做 SDF 世界规划（复制实例记录、常驻准入、读 brick，不编码命令），世界未就绪期间每 4 帧、就绪后每 30 帧检查一次；主 View 的帧命令应用计划、上传 ≤ 2048 个 brick、合成 ≤ 192 个 ring 行（最粗层优先）。最粗层全部合成且光照 owner 与屏幕管线就绪前，帧绑定 1×1 中性 D。

| 部分 | 源码入口 | 结构 |
| --- | --- | --- |
| 常驻 | `GiSdfWorld`、`GiSdfLayout.planGiSdfResidency` | 资产网格 SDF（离线 cooker / Web cooker 产出，过程化模型按缩放 1 构建）按 mip 上传到 brick 图集；一个 mip 的 brick 全部上传后才进表，被驱逐的 mip 在槽被复用的同一帧离开表 |
| 世界表示 | `GiSdfClipmap`、`GiSdfClipmapPlan`、`gi_sdf_compose` | CPU 按环形行建 CSR 实例网格，GPU 合成稠密距离（scope 309）；合并结果没有几何/材质命中身份。资产砖准入和已合成世界砖是两套存储。 |
| 世界追踪 | `gi_trace`、`gi_screen::world_resolve` | sphere tracing 支持粗层续追及近面确认；世界 hit 重投影上一帧，读不到写 `worldUnlit`。耗尽读 brick 缓存或终点历史，不当作天空；`MISS` 采环境。 |
| 世界光照 | `GiWorldLighting`、`gi_world_lighting` | `gi_screen::project` 把当前 probe 样本累加到 world brick；`cache_resolve` 折叠世界 L1 SH 与天空可见度。离屏命中没有独立取材/光照。 |
| 屏幕端 | `GiScreen`、`gi_screen`、`NearestDepthPyramid` | 16 px probe、6×6 射线、2×2 交错而每次两个相位；全尺寸 1080p 容量为 146,880 rays/frame。`probe_setup` → HiZ `screen_march` → 压缩 hit/miss 队列与 indirect resolve → SH9 投影 → 空间滤波 → 重建 → 屏幕降噪与时域。`cache_store` 只写薄表面 probe 的旁路缓存。NativeSurface 后的捕获把预曝光 HDR 转回场景线性历史。 |
| 卡片（仅写入） | `GpuNativeMaterialPublication`、`ViewGeometryExecution`、`GiCardCapture` / `GiSurfaceCache` | 生成 capture routes，按卡片重放几何并写属性图集；可在 World 准备阶段执行，**没有生产命中消费者**，不解决现役 `worldUnlit`。 |

### 已知陷阱（不要重复）

- 多次失败来自 **fixture 自身**（stride 没随 ABI 迁移、assert shim 缺 `rejects`、共享 Scene 导致正确的 stale 拒绝、跨 device readback）。修 fixture，不放宽生产断言。
- WGSL 保留字（`self`、`meta`、`target`、`filter`、`layout`、`active`）只在真实编译时暴露，必须真实编译，不能只做字符串检查。
- **判断 GI 是否生效看是否消费非中性的 D，不看 `enabled`**：世界未就绪、容量超限或光照 owner 未匹配可使 `GiRendererFrame.active` 为 false；`globalIlluminationEvidence` 仅提供 `worldReady`、容量等 owner 账目，不含 GPU 执行或输出证明。中性不代表 warmup 与卡片没有 GPU 成本。
- **异步 pump 与帧交错**：后台计划跨 `await`，帧可继续编码；异步读回后不得沿用已失效的 Product/World/view 假设。隔离 oracle 不替代带场景精化的整帧回归。
- **追踪 kernel 的计时对 WGSL 写法敏感**：语义相同的单体 trace kernel 换一种写法可以差一倍（W6 S3），所以拆成了四个小 kernel；比较计时仍必须是同一个着色器哈希。改追踪代码后跑 `gi-screen-equivalence` 确认射线不变。
- **未提交命令里新建的 GPU 资源**：命令被中止（aborted）时，回调必须释放本命令新建的绑定缓冲（`GiGpuOwner.releaseUnsubmitted`），否则会累积到超出准入字节数，GI 报 "world store segment parameters exceeds the admitted owner bytes" 后失效（W7 修复）。
- 端口 1723 会触发 `ERR_UNSAFE_PORT`，属于环境失败，重跑即可。

### 已知缺口

- 历史记录的薄墙、植被透过率、能量偏差与运动噪声见 [GI 性能与画质证据](../performance/gi.md)；不自动当成当前构建的测量结果。
- 屏幕端几何只来自深度（重建几何法线，没有法线贴图）；4 B oct 法线产品未实现。
- 写入侧卡片额外要求 capture route/材质管线和 raster 工作；光照收益不能算入现役。离屏照明、薄墙、MASK、移动/换光及冷启动的替换判例见 [新 GI 工作线](../workstreams/gi.md)。

## 已退役

- **Surfel GI V2 与 WorldRay BVH/BLAS**（W5 删除）；**GI V3 M2–M5 的 exact/fragment 表示、多轮查询、逐光源阴影、`GiView`/`GiScreenGuide` 与 `giGuide` profile 轴**（W4a/W5 删除）。退役过程见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md)（W4a–W5）。

## 已知缺口与待处理项

- **单帧最大热点与冷编译耦合**：Bistro `NativeSurface` 约 6.0 ms（整帧约 40%），首个完整材质 31–44 s（50 个材质 PSO 编译）。2026-11-20 W3 原型把它拆成材质前端 + 固定光照合成：GPU 只少 0.27 ms，编译墙不变（成本在含多次纹理/VT 采样的材质前端本身，不在共享光照代码），原型已撤回，见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md) §10。冷编译的下一步需要按 PSO 的 source 构成逐项归因。与 `OpaqueDirectional` 之间重复的 Visibility 解算仍然存在（约 1.3 ms）。
