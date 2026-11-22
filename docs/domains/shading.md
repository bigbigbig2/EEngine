---
id: domains/shading
state: current
verifies:
  files:
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/ao/XeGtaoMainPass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/WeatherEndpoints.ts
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/render/depth/NearestDepthPyramid.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_screen.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按执行顺序）

| 阶段 / Owner | 核心源码入口 | 当前实现事实 |
| :--- | :--- | :--- |
| **Opaque Directional（V6 M2）** | `OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts` | 全率单写 `rgba16float`（RGB 太阳+云辐照，A VSM 可见度）；`8×8` 平面广播、`Unlit` 零绑定早退、近景 5→9 / 远景 4-tap VSM 快路径。 |
| **Local Lights** | `LocalLightWorkGenerator.ts`、`native_local_lighting.ts` | 消费 Scene `LightDatabase` 与最终 Visibility/Depth，生产稀疏 cluster 索引（溢出回退完整同数学求值）。 |
| **XeGTAO（V6 M5）** | `engine/src/render/ao/*`、`xegtao_*.ts` | 固定率管线（`Performance` 8-tap / `Fast` 12-tap / `Directional` 18-tap Bent / `Reference`），独立低率时域稳定 + 表面感知全率 Resolve。 |
| **生产 GI · 方案 S（W5，2026-11-20）** | `engine/src/render/gi/v3/GiRenderer.ts`、`GiWorld`/`GiVoxelWorld`/`GiWorldLighting`、`GiScreen`、`shaders/gi_{trace,world_lighting,screen}.ts`、`render/depth/NearestDepthPyramid.ts` | **当前唯一的生产漫反射 GI**（`globalIllumination: { enabled, profile }`）：世界端稀疏体素 clipmap 每帧 4 pass，屏幕端 16 px probe、每帧追 1/2（W7 B4）、每帧 11 pass，输出 `indirect-diffuse` D（rgba16float，rgb = E/π，a = 视深；性能档半分辨率），由 `NativeSurface` 双边上采样读取一次，乘以 `diffuse * material_visibility`。冷世界准备是尾随事务，不阻塞帧。结构见下文「GI 方案 S」，实测见[性能基线](../performance/README.md)，正在进行的改造见 [GI W7](../workstreams/gi-w7.md)（上一条 [GI W6](../workstreams/gi-w6.md)）。 |
| **NativeSurface（V6 M2）** | `NativeSurface.ts`、`NativeExecutionTiles.ts`、`shaders/native_surface.ts` | 按 `(Program, BindingSet)` 分桶间接执行；支持编译期切线/清漆 DCE、`wg_cache_cluster` LDS 缓存广播、VT 分层单 Mip IGN 采样；输出预曝光 Rec.2020 HDR、`rg32uint` TemporalSeed 与稀疏 SSSR 接收面。 |
| **SSSR（V6 M5）** | `SssrRuntime.ts`、`sssr_*.ts` | Base/Coat 独立历史与能量替换；V6 M5 新增空工作闸门与 `quarter-rate` 档。 |
| **透明与天气合成（V6 M5）** | `NativeTransparency.ts`、`WeatherEndpoints.ts`、`EnvironmentResolvePass.ts` | 四近层 + 加权尾 WBOIT；Weather 合并为单一 `rgba32uint` 端点（`31.64 MiB @ 1080p`）；`EnvironmentResolvePass` 统一输出 FinalHDR 与时域遮罩。 |

## GI 方案 S

- **公开设置**：`globalIllumination: { enabled, profile: "performance" | "quality" }`（`GlobalIlluminationSettings.ts`，`Renderer.setGlobalIlluminationSettings`），不保留 `surfelGi` 别名。Sponza / Dungeon / Bistro 示例默认开启性能档；Bistro 用 `?gi=0` 关闭、`?gi=quality` 切到对比档，Bistro 的验证脚本固定传 `gi=0`，与历史基线一致。
- **Owner 链**：`RendererCore` → `GiRenderer`（每个 World 一个）→ 世界端 `GiWorld` / `GiVoxelWorld` / `GiWorldLighting`（每帧 4 pass）+ 每个 View 一个 `GiScreen`（每帧 11 pass）→ FrameProgram `indirect-diffuse` → `NativeSurface` Final Pixel 读取一次。`NearestDepthPyramid`（r32float，mip 1..6）由 GI 屏幕追踪和 SSSR 共用。
- **每帧固定 15 个 dispatch**（世界 4 + 屏幕 11），与材质数、光源数无关（`gi-v3-screen` 断言）。DevTools scope：228–231 世界 schedule / direct / gather / publish；屏幕追踪 241 probe setup、232 screen march、242 world resolve、243 hit resolve；233–237 project / filter near / filter far / reconstruct / temporal；239–240 denoise near / far；238 NearestDepth。
- **光照事件**（W6 S6）：`GiRenderer` 每帧比较太阳方向（> 5°）、太阳亮度（> 20%）和光源 / 环境 epoch；触发后 32 帧内屏幕 probe 历史上限从 8 降到 2、D 时域混合 ≥ 0.5，60 帧内世界体素混合下限 0.5。
- **Native Surface 始终消费 D**（W6 S7）：非 bootstrap 的 Final Pixel 程序总是编译 D 和天空可见度绑定；没有 GI 生产者的帧（GI 关闭或还没就绪）绑定 1×1 中性 D，结果与不带 GI 的程序一致。运行时开关 GI 不重新编译材质程序。
- **不阻塞帧**：冷世界准备是尾随事务（`FrameCoordinator.enqueueTransaction`），跟随下一个普通帧提交；GI 没就绪时，帧绑定 1×1 的中性 D（无支撑）。相机移动超过 2 个基础体素或静止满 30 帧时，`GiRenderer.schedule` 在本帧之后异步跑一次 pump（`world.setView` + 一批有上限的冷构建）。

| 部分 | 源码入口 | 结构 |
| --- | --- | --- |
| 事务与需求 | `GiWorld`、`GiWorldDemand`、`GiBrickPool`、`gi_world_coverage` | View 并集 / toroidal key / generation / 整份容量拒绝；只有 source signature 变化算软脏（bit 4），持久槽按 assignment 摘要复用；新 capture 从同一 Product 的上一份 cut 起步 |
| 世界表示 | `GiVoxelWorld`、`gi_voxel_build` | 覆盖规则（W6 S5）：三角形与格子有正面积重叠才占用；正好落在格子边界上的平面只占表面背后（实体一侧）的格子，只沿边或顶点接触的格子不占用。5 级 clipmap，最细 0.2 m，每级 12³ 个 brick（每个 8³ 体素）；每槽 640 B（头 64 + 8³ 占用 64 + r8 距离 512）；性能档体素 36 B（3 面入射辐照度/π：单面体素存法线八分体，双面体素存主轴两侧 + 第二轴，W6 S5b），质量档 48 B（6 面）；格子里有相反朝向的面（比体素薄的几何）或实例为双面时标记为双面体素 |
| 世界追踪 | `gi_trace` | 单 pass、每条射线一个 lane、48/96 步；clipmap 只升不降、空 brick 跳过、r8 距离大步、占用 DDA；离开最粗窗口算 Miss，未知/拒绝/冲突算 Unknown；步数耗尽时降两级 clipmap 续追（W6 S1）；屏幕射线遇到 Unknown 先降一级续追（命中记 `worldCoarse`），仍未知记 `worldUnknown`，不当天空（W7 P0-1） |
| 世界光照 | `GiWorldLighting`、`gi_world_lighting` | 每帧固定 4 pass，每帧更新 8192 个体素；太阳用本帧 VSM 采样产品；最近 4 盏局部光（无阴影）；2 条 cosine gather 射线（读其他体素上一次的值 → 多次反弹；遇到未构建 brick 用体素自身的估计，W7 P0-1）；Welford / confidence / epoch |
| 屏幕端 | `GiScreen`、`gi_screen`、`NearestDepthPyramid` | 16 px probe、6×6 射线、2×2 交错，每帧追两个相位（W7 B4，1080p 4080 个 probe / 146,880 条射线），块内顺序按块哈希打乱（W7 P1-2）；probe 落在 tile 内 4 个固定候选像素中第一个不在深度边缘上的（W7 F6）。追踪分四个 pass（W6 S3）：`probe_setup` 每个 probe 算一次表面（写入 probe 缓冲的 setup 区）；`screen_march` 按本次追踪的分层 pdf 采样射线方向（W6 S4b：一半均匀、一半按上一次 probe 的“辐射度 × cos”，方向和权重写在 `rays[]` 的后半段），只做 HiZ 短追踪 1.5 m，命中的射线按工作组顺序追加进命中队列（`screen_work` binding）；`world_resolve` 让离开屏幕的射线接 `gi_world_trace`；`hit_resolve` 只处理队列里的命中。之后 SH9 投影（按重要性权重；历史按每个交错相位上次追踪时的 VP 投影回去匹配，W6 S4a；容差按 probe 在表面上的间距，没有历史时用相邻 probe 作初始值，远处历史上限到 24 次，W7）→ 两遍 3×3 滤波（按累积次数和 Karis 亮度加权，第二遍步长 3）→ 重建（按累积次数加权；权重 < 0.05 时当帧退回 `gi_world_sample_irradiance`；写半分辨率表面缓存：深度、法线、probe 置信度）→ 两遍像素降噪 → 时域（深度校验双线性历史 + 按 probe 置信度放宽的 3×3 钳制，混合权重不低于 1 / 像素历史长度；天空可见度同样有像素历史）；命中经 `gi_world_mark_visible` 喂回世界的 visible 桶 |

### 已知陷阱（不要重复）

- 多次失败来自 **fixture 自身**（stride 没随 ABI 迁移、assert shim 缺 `rejects`、共享 Scene 导致正确的 stale 拒绝、跨 device readback）。修 fixture，不放宽生产断言。
- WGSL 保留字（`self`、`meta`、`target`、`filter`、`layout`、`active`）只在真实编译时暴露，必须真实编译，不能只做字符串检查。
- **GI 材质目录不能只按 revision 缓存**：native 材质场景因 profile 变化重建时，revision 会从 1 重新计数，旧目录让全部新材质槽失效，世界整体变成 Unknown 并静默退回环境光，而 `worldReady` 仍为 true。判断 GI 是否生效要看 `lookup.unknown`，不能只看 live。
- **异步 pump 与帧交错**：pump 在帧之间运行并跨 `await`，期间普通帧继续编码。凡是在 pump 里调用"要求帧边界"的断言 API（`sealGeometry`、`retainGi`、query snapshot 的 currentness），都必须先用对应的非抛出谓词（`GiWorld.sealable`、`GpuNativeMaterialScene.giQueryAvailable`、`GpuScene.queryBindingsReadable`）判断，不满足就留给下一次 pump；把这类竞态当作致命错误，会让示例在 22–65 s 崩溃。只有带完整场景精化的真实整帧运行能暴露它们，隔离 oracle 不会。
- **追踪 kernel 的计时对 WGSL 写法敏感**：语义相同的单体 trace kernel 换一种写法可以差一倍（W6 S3），所以拆成了四个小 kernel；比较计时仍必须是同一个着色器哈希。改追踪代码后跑 `gi-screen-equivalence` 确认射线不变。
- **未提交命令里新建的 GPU 资源**：命令被中止（aborted）时，回调必须释放本命令新建的绑定缓冲（`GiGpuOwner.releaseUnsubmitted`），否则会累积到超出准入字节数，GI 报 "world store segment parameters exceeds the admitted owner bytes" 后失效（W7 修复）。
- 端口 1723 会触发 `ERR_UNSAFE_PORT`，属于环境失败，重跑即可。

### 已知缺口

- 局部光没有 GI 阴影（墙后漏光未量化）；3 面性能档的薄墙背面偏暗；MASK 只按 winner 片元估计覆盖率，植被透光低估明显，而且随网格对齐变化；墙根过暗；闭合盒能量略低于 Le/(1−ρ)。量化见[性能基线](../performance/README.md)「GI 画质定量」。
- 屏幕端几何只来自深度（重建几何法线，没有法线贴图）；4 B oct 法线产品未实现。
- 冷构建 pass 数随材质 bin × 段增长，只在 dirty 期间编码；Bistro 冷启动的"视角就绪"因此推迟数秒。
- 相机运动时的 probe 噪声由 [GI W7](../workstreams/gi-w7.md) 处理；剩余：alpha 镂空植被上的闪点，arcade 走动时比静止偏亮 10–20%（世界端）。
- 未运行：RTX 2060 SUPER；浏览器内生产 Device Loss；多 View 实景比例；相机连续移动下的构建吞吐；真实资产中的植被画面对比。

## 已退役

- **Surfel GI V2 与 WorldRay BVH/BLAS**（W5 删除）；**GI V3 M2–M5 的 exact/fragment 表示、多轮查询、逐光源阴影、`GiView`/`GiScreenGuide` 与 `giGuide` profile 轴**（W4a/W5 删除）。退役过程见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md)（W4a–W5）。

## 已知缺口与待处理项

- **单帧最大热点与冷编译耦合**：Bistro `NativeSurface` 约 6.0 ms（整帧约 40%），首个完整材质 31–44 s（50 个材质 PSO 编译）。2026-11-20 W3 原型把它拆成材质前端 + 固定光照合成：GPU 只少 0.27 ms，编译墙不变（成本在含多次纹理/VT 采样的材质前端本身，不在共享光照代码），原型已撤回，见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md) §10。冷编译的下一步需要按 PSO 的 source 构成逐项归因。与 `OpaqueDirectional` 之间重复的 Visibility 解算仍然存在（约 1.3 ms）。
