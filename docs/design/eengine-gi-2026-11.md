---
id: design/eengine-gi-2026-11
state: current
verifies:
  files:
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiWorld.ts
    - engine/src/render/gi/GiSdfWorld.ts
    - engine/src/render/gi/GiSdfLayout.ts
    - engine/src/render/gi/GiSdfClipmap.ts
    - engine/src/render/gi/GiSdfClipmapPlan.ts
    - engine/src/render/gi/GiClipmapWindowPlan.ts
    - engine/src/render/gi/GiWorldLighting.ts
    - engine/src/render/gi/GiScreen.ts
    - engine/src/render/gi/GiWorldAbi.ts
    - engine/src/render/gi/GiWorldSettings.ts
    - engine/src/render/gi/GiGpuOwner.ts
    - engine/src/shaders/gi/gi_sdf_compose.ts
    - engine/src/shaders/gi/gi_trace.ts
    - engine/src/shaders/gi/gi_world_lighting.ts
    - engine/src/shaders/gi/gi_screen.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/assets/MeshSdfFormatV1.ts
    - engine/src/assets/geometry-product/GeometryMeshSdfSourceV1.ts
    - engine/src/assets/web-cook/WebCookMeshSdf.ts
    - engine/tools/asset-core/include/eengine_asset/MeshSdf.h
    - engine/tools/asset-core/include/eengine_asset/MeshSdfFormat.h
    - engine/tools/asset-core/include/eengine_asset/MeshSdfMask.h
    - engine/tools/asset-core/src/geometry/MeshSdf.cpp
    - engine/tools/asset-core/src/geometry/MeshSdfMask.cpp
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/surface/NativeSurface.ts
---

# GI 设计：网格 SDF 世界 + 屏幕 probe（2026-11）

本文是 GI 唯一的设计依据。它取代 2026-11-23 的「GI 改造方案」、「GI P2 实施设计」（已在 `docs/history/design/`），并吸收了 2026-11-25 的 GI 审评（审评稿未入库，结论并入本文与 [GI 工作线](../workstreams/gi.md)）。本文只写设计：问题、边界、数据路径、生命周期、方案取舍、成本、来源、删除边界和验证口径。进度、决策和偏离记录写在工作线；实测数字只写在[性能基线](../performance/README.md)；测试规则只写在 [VALIDATION](../VALIDATION.md)。精确 ABI 和字节布局以源码为准，本文只给入口。

范围到 P3（独立表面缓存 + 世界辐射度缓存，2026-11-25 用户拍板）为止。P2 的结构写在「当前事实」；P3 的设计写在「P3：表面缓存与世界辐射度缓存」一章，实施进度见工作线 P3-S1…S4。

## 问题

### 负载

- 场景：Sponza（约 26 万个三角形，103 个资产 / 实例）；Bistro（大场景，相机走动）；Pine Forest（实例高度重复：1,824 棵树、17 个装配、124 个部件资产）。
- 视图：1080p，performance 档 GI 以半分辨率输出；验收配置是 0.75 内部分辨率 + FSR3。相机持续平移、推拉和转身。
- 光照：太阳 + 天空（物理天空或贴图环境），加少量局部光；太阳方向和天气可以变化。
- 设备：只用 WebGPU 核心能力，没有硬件光追。验收卡是 GTX 1650 Ti，开发时同机对比用 RTX 2060 SUPER。

### 期望行为

- 漫反射间接光 D（`indirect-diffuse`）和天空可见度每帧可用，不阻塞帧。GI 没有就绪时绑定中性 D，NativeSurface 不重编材质程序。
- 世界端成本不随三角形数增长：几何距离离线 cook，运行时的工作量只取决于"进入窗口的 brick × 附近的实例数"。
- 屏幕命中直接使用上一帧真实着色（带 VSM 阴影）的辐射度。
- 世界追踪是保守的：步进不会越过表面；距离信息还没合成时，射线停下交给退路，不盲目前进。
- 容量超限时 GI 进入可观察的 inactive 状态，整帧照常渲染，不抛错。
- 预算（目标值，未实测）：1650 Ti、1080p、0.75 + FSR3 下 GI 合计 ≤ 3.5 ms，开 / 关 GI 的 FPS 比 ≥ 0.85。分配：屏幕 probe 追踪约 1.2 ms，世界续追约 0.8 ms，缓存更新约 0.5 ms，降噪与时域约 0.7 ms，世界建造接近 0。

### 非目标

- 硬件光追和三角形精确求交（浏览器 WebGPU 没有这些能力）。
- 蒙皮物体的 GI 几何：几何产品本身不支持 SkinnedMesh（`SceneGeometryCanonicalizerV1.ts` 遇到会报错）。
- 镜面间接光（由 SSSR 负责）；局部光的 GI 阴影。
- P4 的详细设计。

## 当前事实（源码，commit `8eb04322` + 审评修复批次）

"审评修复批次"指 L1 / W1 / T1 三项修复，由另一个提交落地（状态见工作线）。下面按修复后的行为描述。

### 模块边界

| Owner | 源码 | 拥有 | 不拥有 |
| --- | --- | --- | --- |
| 离线 / Web cook | `MeshSdf.cpp`、`MeshSdfMask.cpp`、`OegPackWriter.cpp`、`web-geometry-cooker`（同一份 C++ 编成的 wasm）、`WebCookMeshSdf.ts` | 每个资产的网格 SDF 段（三级 mip，每个 brick 8³ r8） | 实例、窗口、GPU 资源 |
| 几何产品源 | `GeometryMeshSdfSourceV1.ts`、修订源的 `openMeshSdf()` | 校验过的段；按页读出的解码后 brick | 常驻决策、GPU 资源 |
| `GiRenderer` | `GiRenderer.ts` | 每个 scene world / device epoch 一个实例；唯一的 `indirect-diffuse` 生产者；View 表、后台 pump、光照事件、中性纹理、inactive 原因、退役 | 算法 |
| `GiWorld` | `GiWorld.ts` + 纯函数 `GiClipmapWindowPlan.ts` | 期望窗口（clipmap 原点、环索引、滚动行：`giClipmapOrigins` / `giRingIndex` / `giScrolledRows`，**只算这些，不做 SDF 常驻**）、计划触发、合成调度（`GiComposeState`）、光照 owner 的替换 | brick 常驻与上传 |
| `GiSdfWorld` | `GiSdfWorld.ts` + 纯函数 `GiSdfLayout.ts`（`planGiSdfResidency`） | 图集、资产表、查找表、实例表、实例网格（CSR）；SDF 常驻准入、上传与发布 | 合成后的距离 |
| `GiSdfClipmap` | `GiSdfClipmap.ts` + 纯函数 `GiSdfClipmapPlan.ts`、`gi_sdf_compose.ts` | 合成后的密集距离场、行键、brick 辐射度缓存及其累加器、合成 pass | 追踪 |
| `GiWorldLighting` | `GiWorldLighting.ts`、`gi_world_lighting.ts` | 光照捕获（环境、物理天空参数）、世界 bind group、缓存解析 pass | 命中点光照 |
| `GiScreen` | `GiScreen.ts`、`gi_screen.ts`、`gi_trace.ts` | 每个 View 的 probe / ray / 降噪资源、13 个屏幕 pass、radiance history 与 capture | 世界资源 |
| 消费者 | `FrameProgramLowering.ts`、`NativeSurface.ts`、`native_surface.ts` | 读 D（binding 17）、天空可见度与通道（18）、`contactOcclusion` 系数 | GI 资源的生命周期 |

`GiGpuOwner` 是这些 GPU owner 的共同基类，负责：准入字节上限、`allocate`、使用 fence、未提交命令的释放（`releaseUnsubmitted`）和退役。

公开设置（`GlobalIlluminationSettings.ts`）：`globalIllumination: { enabled, profile: "performance" | "quality", contactOcclusion }`，`contactOcclusion` 取值 [0, 1]，默认 0.5。内部设置是 `GiWorldSettings` / `GI_WORLD_DEFAULTS` 和 `GI_SDF_WORLD_DEFAULTS`，不对用户公开。

### 数据路径

```text
cook（离线 asset-core / Web wasm）
  精确叶子 cut 三角形 → MASK 沿覆盖率轮廓切开 → 每个 brick 的三角形桶
  → 每个 brixel 的无符号距离 → r8 floor 量化 → 三级 mip → SDF 段（OEGPACK 头 272 / 280）
        │ 离线包：pack.meshSdf / readMeshSdfPage
        │ Release：meshSdf blob（逐页 SHA-256）
        │ Web：Worker 的 sdf_begin / sdf_step → MeshSdfReady → 主线程
        ▼
GeometryMeshSdfSourceV1（修订源 openMeshSdf）→ VirtualGeometryResidency → giSdfWorldProduct()
        ▼  后台 pump（GiRenderer.pump → GiWorld.prepare；不编码命令）
GiSdfWorld.prepare：复制 GpuScene 的 CPU 实例记录 → 按窗口算常驻需求 → 准入 → 读 brick
        ▼  主 View 的帧命令（GiWorld.encodeFrame）
GiSdfWorld.encode：应用计划 → writeTexture 上传 ≤ uploadBricksPerFrame → 重写资产 / 查找 / 实例 / 网格表
GiSdfClipmap.encode：compose（scope 309），每帧 ≤ composeRowsPerFrame 个 ring 行
GiWorldLighting.encode：cache_resolve（scope 228）
        ▼  每个 View
GiScreen：probe_reproject(305) → probe_setup(241) → screen_march(232) → hit_resolve(243)
  → world_resolve(242，调 gi_world_trace_continued) → project(233) → cache_store(306)
  → filter near / far(234/235) → reconstruct(236) → denoise near / far(239/240) → temporal(237)
        ▼  FrameGraph「global-illumination」阶段节点 "GI/world compose and screen probes"
写 D（rgba16float，rgb = E/π，a = 视深）与天空可见度 / 通道纹理
        ▼
NativeSurface Final Pixel：D（17，2×2 深度匹配双边上采样）、visibility（18）、contactOcclusion
        ▼  NativeSurface 之后的第二个节点
radiance capture（scope 315）：NativeSurface HDR + 深度 → 半分辨率 radiance history
  （下一帧的 hit_resolve / world_resolve 读取）
```

`FrameProgramLowering` 加两个节点：GI 节点读 radiance history、深度和 NearestDepth（scope 238，与 SSSR 共用），写 D 与 visibility；capture 节点写回 radiance history。调试视图或光照诊断开启时，capture 节点提前返回、不编码，下一帧 radiance 无效。没有本帧的 GPU→CPU→GPU 控制，没有 GI 私有的 submit，稳定帧不 readback。

### 世界端表示

- **网格 SDF 段**：存无符号距离，按 `floor(d / 4h × 255)` 量化，带内最大写 254，所以解码值不大于真实距离（`MeshSdf.cpp` 的量化，`MeshSdfTest` 断言"tight lower bound"）。三级 mip（h、2h、4h）各自独立计算；只存样本不全为 255 的 brick。h（资产单位）= 0.1 m ÷ 该资产所有放置中最大的线性缩放；过程化模型按缩放 1 构建。BLEND 三角形不贡献距离。MASK 三角形沿材质 `alphaCutoff` 的覆盖率等值线切开（复用植被的 `evaluateCoverage` / `CardifyDomainV5`）；无法求覆盖率的三角形被排除并计数。字节布局见 `MeshSdfFormat.h`，TS 镜像是 `MeshSdfFormatV1.ts`。
- **身份**：几何产品的 `productId` 不包含 SDF；`packContentHash` 覆盖段目录，每页用自己的 SHA-256 认证。
- **图集**：3D `r8unorm`，可过滤。默认 64 × 64 × 16 = 65,536 个 brick（512 × 512 × 128 texel，32 MiB，`GI_SDF_DEFAULT_ATLAS`），只用 `queue.writeTexture` 写入。常驻粒度是整个（资产, mip）；准入时粗 mip 优先，再按距离排序。
- **表**（布局见 `GiSdfLayout.ts`）：资产记录 64 B；每个已发布的 mip 一张稠密查找表（u32 槽号，总量上限 `maxLookupEntries` = 4M 项）；实例记录 96 B（世界→资产仿射的三行、资产号、最小奇异值、场景槽、物体空间 bounds，上限 `maxInstances` = 262,144）；按 clipmap ring 行存的 CSR 实例网格（上限 `maxGridEntries` = 1M 项），列出 SDF 盒外扩一个 brick 后与该行相交的实例。
- **clipmap**：5 层，每层 12³ 个 brick，每个 brick 8³ 个体素，最细体素 0.2 m（`GI_WORLD_DEFAULTS`：`levels`、`logicalBricksPerAxis`、`baseVoxelSize`）。距离场是 **f32 存储缓冲**（每层 96³，`GiSdfClipmap.field`），不是纹理。采用环形寻址；行键 `vec4u(coord, GI_ROW_COMPOSED)` 标记一个 brick 已合成，追踪时比较 `row.xyz == coord`，环形回绕后读到的旧行会被拒绝。
- **合成**（`gi_sdf_compose.ts`）：一个工作组处理一个 ring 行，一个 lane 负责 8 个体素；每个体素只有一个写者，不用原子。行键由 lane 0 在 `workgroupBarrier` 之后最后写入。体素值 = min(各实例下界, 8v + 到 brick 面的距离)。实例下界 = max(√(out² + (near × σmin)²), 到实例几何盒的世界距离)，其中 q 是 mip 网格盒上的最近点，near 是 q 处的图集三线性距离减半个 brixel，out 是 p 到 q 的世界距离：列正交时按轴精确换算，否则乘最小奇异值。所请求的 mip 不常驻时，先找更粗的 mip，再找更细的。√ 组合在非正交仿射下是否仍是下界，见下文「下一阶段开放问题」W3。
- **重合成**：`GiSdfClipmapPlan` 给每个 ring 行算一个 64 位内容签名（brick 坐标、列出的实例及其摆放、资产、常驻 mip），签名变了才重新合成。顺序是最粗层优先，再按离相机的距离。提交成功才 `commit`；命令中止或失败则 `revert`。
- **追踪**（`gi_trace.ts`）：每条射线一个 lane。从窗口包含起点、且三线性足迹全部已合成的最细层开始。步长 e = d − 0.866v（三线性插值最多把 1-Lipschitz 距离高估 √3/2·v），e < 0.5v 判为命中，e > 8v 时升一层（只升不降）。点出窗或所在 brick 待合成时，改问更粗一层并记 `fallback`。**最粗层的 brick 也待合成时，射线停下并返回 `GI_TRACE_EXHAUSTED`**，交给缓存 / 终点画面退路，不再推进。步数上限 `traceMaxSteps` 为 48（performance）/ 96（quality）。用完时从终点往粗两层再追一次（`gi_world_trace_continued`）。
- **命中点光照**（`world_resolve`）：沿场梯度把命中点移到表面上，用上一帧相机投影到 radiance history；线性深度校验（0.1 m + 3%）通过就读取（类别 4 `worldHit`），否则写 0（类别 8 `worldUnlit`，样本仍参与 SH 积分）。步数用完时读终点的 brick 辐射度缓存（类别 6 `worldCached`），没有缓存就读终点处的上一帧画面（类别 7 `worldNearest`）。出窗或到达 t_max 时读环境（类别 5）。
- **brick 辐射度缓存**：每个 ring 行一项 L1 SH + 天空可见度。屏幕 probe 在 `cache_store` 中写累加器（`atomicAdd` / `atomicMax`，相对定点：每个样本 |fixed| ≤ 2²²，每行 ≤ 256 个样本，累加 ≤ 2³⁰ < 2³¹，不会溢出），下一帧 `cache_resolve` 折叠。它只服务步数用完的射线，以及像素没有 probe 支撑时的退路。

### 屏幕端

- 每 16 px 一个 probe，每个 probe 6 × 6 条射线，2 × 2 交错，每帧追两个相位；13 个固定 pass（`GI_SCREEN_STAGES`），scope 见 `GI_SCREEN_SCOPES`。
- `screen_march` 在 NearestDepth 金字塔上做层级 reverse-Z 追踪，覆盖全屏（`screenDistance` = `worldDistance` = 200 m，步数上限 `GI_SCREEN_MARCH_STEPS` = 64）。厚度阈值是 `0.15 m + 2% × depth`，目前硬编码在 `gi_screen.ts` 里（S4）。命中按工作组追加到命中队列。
- `hit_resolve` 用上一帧相机重投影，读 radiance history（类别 1 `screenRadiance`）。读取方式是取最近的**单个**半分辨率 texel，不做法线检查（源码注释写的"nearest of 2x2"与实现不符，S2）。被拒的命中改为从 probe 原点（t = 0）出发的世界射线。重投影只用相机，不用运动矢量，因为表面像素的运动种子由 NativeSurface 写，而它在 GI pass 之后。
- radiance history：半分辨率 `rgba16float`。rgb = 辐射度 / 曝光 P，再按 `giRadianceClampLuminance` = 2 × 太阳辐照度亮度 / π 截断（没有太阳时不截断）；a = 线性视深。
- 光照事件：太阳方向变化 > 5°、亮度变化 > 20%，或光源 / 环境 epoch 变化之后，32 帧内缩短屏幕历史。
- 屏幕端为体素误差加的补丁（W1、R3、W8 侧缓存、V1 / V2、V4 `FRESH_WEIGHT`）仍在，留给 P4 逐条复评。其中 R3、W8 在 SDF 世界下仍然需要；V4 可能在补偿 S1 带来的偏暗。

### 生命周期

| # | 事件 | 处理（源码） |
| --- | --- | --- |
| 1 | binding | 合成 bind group 按图集和 5 张表的身份缓存，表缓冲换了才重建。世界 bind group 由 `GiWorldLighting` 持有，换捕获资源时替换整个 owner。屏幕端 8 个 bind group 变体按 parity × 4 预建，capture bind group 按 key 缓存；稳定帧不重建 |
| 2 | reset | `resetHistory`、提交失败、调试视图会让下一帧没有 radiance history。profile 变化时 `resetWorld` 退役世界和全部 View（`lightingReference` / `responseUntil` 不复位，L3） |
| 3 | 容量 / 溢出 | 图集满：整个（资产, mip）不准入，合成退到其他 mip。查找表超上限：整个 mip 不发布并计数。网格超上限、实例超过 `maxInstances`：本次计划失败，**GI 置为 inactive 并在证据里暴露原因，帧照常绑定中性 D，不抛错**（L1），下次 pump 重试。owner 准入字节超限（`GiGpuOwner`）同样按 inactive 处理。cook 侧：单资产 > 2^20 个 brick，或一级 mip 的三角形-brick 对 > 2^26，直接报错 |
| 4 | commit | 上传：一个 mip 的 brick 全部上传后才进表。合成：`observeSubmission` 报告 `submitted` 才记签名；行键在工作组内最后写。屏幕：`submitted` 才翻 parity、记录上一帧相机 |
| 5 | abort / retry | 合成行 `aborted` / `failed` 时回退，下一帧再取。计划所基于的图集状态在应用前变了，就丢弃重来。未提交命令里新建的缓冲由 `releaseUnsubmitted` 释放。屏幕端 `failed` 时清空两个 history 有效位，`aborted` 时保持上一已提交帧的状态 |
| 6 | 异步交错 | pump 跨 `await` 时帧继续编码。pump 只做 CPU 计划（复制实例、准入、读页），由主 View 的帧命令应用。需要帧边界的断言先用非抛出谓词判断，不满足就留给下次 pump。调度频率：世界未就绪时每 4 帧一次（`WARMUP_REFRESH_FRAMES`），就绪后每 30 帧一次（`IDLE_REFRESH_FRAMES`） |
| 7 | 设备丢失 | `GiRenderer` 监听 `device.lost` 后 `retire`；`GiGpuOwner` 自行 destroy；owner 的 `valid` 变为 false，帧绑定中性 D。`RendererCore` 按新的 device epoch 重建 |
| 8 | 退役 | 被驱逐的 mip 在其槽被复用的同一帧离开表。View 与世界资源在使用 fence 之后释放；`releaseWorld` 等待全部退役完成。resize 或 policy 变化时，按 `command.gpuDone` 退役该 View 的 screen |
| 9 | 一次性切换 | P2-3（`8eb04322`）一次切换全部世界端生产 ownership，见「删除边界」 |

- **就绪**：`active` = 世界 ready（最粗层没有脏行）且光照 owner 与捕获匹配、屏幕管线就绪，并且不处于容量 inactive。未就绪时绑定 1×1 中性 D：`native_surface.ts` 中 `size.x <= 1` 的分支让天空可见度为 1、irradiance 的 a 为 0，结果与不带 GI 一致。
- **多 View**：世界（图集、表、clipmap、缓存、光照）按 World 一份，由 View 表里第一个 View 驱动（`setCamera`）；释放它之后由下一个 View 接管，clipmap 窗口会跳过去并重新合成（L4）。屏幕资源按 View 一份。
- **环境租约**：`capture.retain` 目前返回空租约，环境贴图是否有效只靠 `environmentEpoch` 判断（L2）。这依赖"替换环境贴图必然改变 epoch"，见开放问题。
- **禁止项**：没有本帧 GPU→CPU→GPU 控制，没有功能私有的 submit，稳定帧不 readback。

## 目标架构

P2 的目标结构就是上面的当前结构。P2-3 已经一次性切换了生产 ownership。剩下的工作是证据（模块检查、GPU oracle、P2 闭合）和审评待修项（工作线「步骤」），都不是结构性工作。

P2 在 P3 边界交出的接口：

- **几何**：`GiSdfClipmap` 的距离场、行键，以及 `gi_world_trace*` 函数库。
- **命中点**：`world_resolve` 里"命中 → 重投影读上一帧，否则 `worldUnlit`"这一步是唯一的替换点。P3 接上后直接替换它，不留中间产物。
- **退路**：`worldCached` / `cache_store` / `cache_resolve` 保留，P3 把 brick 辐射度缓存改为卡片喂料的世界辐射度缓存（见「P3」一章）。

P3 的目标结构：`GiSurfaceCache` owner 挂在 `GiWorld` 旁（图集、实例卡片表、捕获 / 光照 pass）；`world_resolve` 的 HIT 分支改为 命中点 → 实例 → 卡片 → 卡片辐射度，无覆盖时回退世界辐射度缓存；删除 worldHit 屏幕重投影（D4）。开放问题 S1（离屏写 0）与 P1（无符号场无表面数据）由 P3 解决。

P4（屏幕端从 13 + 1 个 pass 收拢到 6–7 个；复评 W1 / R3 / W8 / V1 / V2 / V4）在 P3 之后另行设计。审评给出的合并候选：reproject + setup、hit + world resolve（改按射线 dispatch，或用 indirect）、project + cache_store、reconstruct + denoise。约束：`screen_work[0]` 和 claims 的两次清零必须排在 `screen_march` 之前；capture 不能并到屏幕 pass 前面（radiance history 是单张纹理，读写只靠 pass 边界隔开）。

### 下一阶段开放问题

| ID | 问题 | 现状（源码） | 候选 | 决定前需要的证据 |
| --- | --- | --- | --- | --- |
| S1 | 离屏世界命中写 0（**由 P3 解决**：卡片辐射度 + 世界缓存回退，2026-11-25 拍板） | `gi_screen.ts` 中 `previous.w == 0` 时写 `vec3f(0)` + `worldUnlit`，仍计入 SH；被拒的屏幕命中也走这条路 → 系统性偏暗，转身和屏幕边缘最明显 | 甲：保持现状，等 P3；乙：剔除这类样本后重新归一化（偏差小、方差大，且需要复评 V4 `FRESH_WEIGHT`） | 类别直方图中 `worldUnlit` 的占比；对比路径追踪参考的平均辐照度 |
| P1 | 场只有无符号距离，撑不起 P3（**已决：乙，独立表面缓存**，2026-11-25） | 无反照率、无法线；`gi_world_normal` 用中心差分，双面薄片处梯度为 0，无法区分内外，也定不了 VSM bias 方向 | 甲：扩展 brick 格式（有符号距离或法线 + 反照率）；乙：另建命中点表面缓存（Lumen surface cache / 卡片式），与几何 brick 的分辨率解耦 | P3 设计时比较字节、cook 成本和 Sponza 开放面片 |
| W3 | 非正交仿射下 √(out² + (near·σmin)²) 是否高估 | 盒外最近点 q 在资产空间求得；钝角不等式只在正交时成立 | 甲：证明它是下界并补测试；乙：改为 max(out, near·σmin) | 构造"表面在盒面上、剪切摆放"的单实例 oracle，比较合成值与精确距离 |
| N1 | `GiV3*` 命名 | `GiWorldAbi.ts` / `GiClipmapMath.ts` / `GiWorldSettings.ts`，`GI_WORLD_DEFAULTS`、`giWorldSettings`、`giClipmapBrickOrigin` 等，owner 标签 "GI/screen probes"，5 个测试文件名 | 一次改为 `GiWorld*` / `GiClipmap*`（同时把 `GiClipmapWindowPlan` 改名为 clipmap 窗口类名），不留别名 | ✅ 2026-11-25 完成（纯重命名；check:quick + gi oracle 全套通过） |
| L2 | 环境租约是空实现 | `GiRenderer.capture` 中 `retain: () => ({ valid: true, release() {} })` | 取环境 owner 的真实租约；或者证明 epoch 必然随纹理变化，然后删掉 `retain` | 替换 authored IBL 的单元测试 |

## P3：表面缓存与世界辐射度缓存（2026-11-25 用户拍板）

### 问题

世界命中点只有几何（无符号 SDF），着色只能重投影上一帧 HDR，视野外写 0（Sponza `worldUnlit` 0.365–0.367）；没有多次反弹。c5j 证明"重复相乘"不是主因（direct-only 捕获反而变差），缺的是**离屏表面数据 + 反弹**。

### 方案

1. **表面缓存**（Lumen 式卡片）：每个几何产品若干张轴向卡片（OBB、朝向、texel 密度），运行时用材质程序的捕获变体在 GPU 上正交光栅进物理图集，存 albedo / normal / depth / emissive / opacity。
2. **卡片光照**：每帧预算内重算卡片 texel 的直接光（太阳 + VSM / SDF 阴影兜底、局部光、天空、自发光）＋ 间接光（读上一帧世界缓存，β 阻尼），写卡片辐射度图集。
3. **世界辐射度缓存**：复用 brick 辐射度缓存（`cache_resolve`，scope 228）的位置与生命周期，喂料改为卡片辐射度；它是多次反弹的源和无卡片覆盖时的退路。
4. **命中点着色替换**：`world_resolve` 的 HIT 分支改为 命中点 → 实例（SDF 实例网格）→ 卡片 → UV → 卡片辐射度；无覆盖回退世界缓存；不再读上一帧 HDR（D4）。屏幕段（`hit_resolve`、capture）不变。

### 决策（D1–D4 与调整）

- **D1**：离线卡片描述 + 运行时 GPU 材质捕获。S1 先在运行时从 SDF bounds / brick 推导卡片，S4 离线化（ABI 13 同伴段，离线与 Web 字节一致）。丙（离线烘焙纹理）拒绝：材质参数 / 动画、ABI 体积、Web cook 时间不划算。
- **簇切分提前到 S1**：大合并网格按 SDF brick 簇切分（每簇 ≤ 4 m 立方，每产品上限 64 卡），每簇轴向 ≤ 6 卡，覆盖 < 5% 的方向不生成；运行时从 SDF 推导，**不改 cooker**。
- **D2**：卡片太阳阴影 VSM 优先；页不常驻（`VsmPageQuery` 无效）时 SDF 阴影射线兜底（16 步、粗层起步）。
- **D3**：世界射线截短读缓存（近程追踪 + 远程缓存）放到 S4。
- **D4**：删除 worldHit 屏幕重投影。
- cooker 源码（S1 不改）：`engine/tools/asset-core/src/geometry/MeshSdf.cpp`、`MeshSdfMask.cpp`；写包 `engine/tools/asset-core/src/package/OegPackWriter.cpp`（`BuildMeshSdfSection`）、`OegPackWriterV7.cpp`；Web `engine/tools/web-geometry-cooker/src/WebGeometryCookerAbi.cpp`；头文件 `engine/tools/asset-core/include/eengine_asset/MeshSdf*.h`；测试 `engine/tools/asset-core/tests/MeshSdfTest.cpp`、`MeshSdfMaskTest.cpp`。

### 表面缓存

- **图集**：物理 4096² 分 32 × 32 个 128² 页；卡片 8²–128²（2 的幂），页内伙伴分配，>128² 截到 128²。默认档只启用 2048²（256 页）以适配 4 GB 卡，quality 档 4096²。

| 纹理 | 格式 | 内容 | 2048² / 4096² |
| --- | --- | --- | --- |
| `cardAlbedo` | rgba8unorm | rgb 反照率，a = opacity | 16 / 64 MiB |
| `cardNormal` | rgba8unorm | 八面体法线 + 深度 | 16 / 64 MiB |
| `cardEmissive` | rgba16float | 自发光 | 32 / 128 MiB |
| `cardRadiance`（S2） | rgba16float | 直接 + 间接 | 32 / 128 MiB |

- 字节进 `GiGpuOwner` 准入上限，超限按 L1 同口径 GI inactive（证据带原因，帧照常绑定中性 D）。
- **实例卡片表**：卡片属于实例（世界空间捕获），描述属于资产。实例记录加 `cardBase` 或旁表；`GiCardInstance { instance, cardDesc, atlasRect, mipSize, lastLitFrame, flags }`，上限 16k。
- **分辨率**：按相机距离 4 档（≤ 8 m 128²，≤ 16 m 64²，≤ 32 m 32²，其余 16² / 8²），换档重新分配并重捕获。
- **流送**：`GiWorld.prepare` 后台 pump 里与 SDF 计划同批算卡片需求、准入（按距离）和驱逐（按距离 LRU，禁止 readback）；每帧捕获 ≤ 256k texel；未捕获卡片标 `pending`。
- **命中点 → 卡片**：推到表面 → 查 CSR 实例网格行内最近实例 → 实例卡片里按 `dot(-n_card, n_hit)` 取 1–3 张，|深度差| < 2 texel 视为覆盖并按法线权重混合；opacity < 0.5 不计权；全部失配回退世界缓存（`worldCacheFallback`，灰体 0.3 × 缓存辐照度 / π），冷启动空缓存才写 0。S4 可加每 brick 主导实例。

### 卡片光照

- 直接光：位置由 OBB + 深度重建；太阳按 D2；局部光复用 `shade_standard_material_direct` 光表（不阴影）；天空 = brick 缓存 sky 可见度 × 环境漫反射；加自发光。
- 间接光：读**上一帧**世界缓存 SH 在卡片法线方向的 E_ind；L = albedo/π × (E_direct + β·E_ind) + emissive，β 默认 0.6（Godot 0.5，> 1 发散），入 `GiWorldSettings`。
- 时域：新捕获 α = 1，否则 0.25；光照事件 0.5。
- 调度：每帧 ≤ 256k texel，优先级 新捕获 > 光照事件 > 近 > 最久未更新；CPU 排序，GPU indirect 一卡一组；静止时远卡每 64 帧一次。

### 世界辐射度缓存

沿用 clipmap brick 缓存（每 brick L1 SH + sky）。新 pass `card_to_cache`：每 brick 中心沿 6–12 方向追 ≤ 1 brick 的短射线，命中读卡片（每帧 ≤ 2048 brick × 8 射线）；屏幕射线的 `cache_store` 保留为附加样本；`cache_resolve` 与 α 地板 0.0625 不变。卡片读缓存 + 缓存读卡片 = 每帧一次反弹的迭代，β 控制收敛。

### 命中点着色替换

HIT 分支：推到表面 → 卡片读取 → `worldCard`；回退 → `worldCacheFallback`；冷启动 → `worldUnlit`（目标 < 1%）。删除 `gi_screen_previous_radiance` 调用与 `worldHit` 类；EXHAUSTED 分支不变，`worldNearest` 可删。屏幕段仍读完整 HDR，这是正确的多次反弹。核心假设：地面 R/B 偏红源于离屏能量缺口，卡片补齐后应回落（S2 实证）。

### 外部对比

| 引擎 | 做法 | 采纳 |
| --- | --- | --- |
| UE5 Lumen（[技术细节](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)、[CTU 论文](https://dcgi.fel.cvut.cz/wp-content/wpallimport-dist/theses/pdf/theses-2025-macesond-thesis.pdf)） | Mesh Card、4096² 图集 128² 页、捕获与光照分预算、读上一帧缓存 = 多次反弹 | 图集布局、轴向卡、预算、反弹方式 |
| Bloom Engine（[013-lumen-surface-cache](https://github.com/Bloom-Engine/engine/blob/main/docs/perf/013-lumen-surface-cache.md)） | 64² 定长卡片 4096² 图集 | 定长分配的备选 |
| AMD Brixelizer GI（[GPUOpen](https://gpuopen.com/fidelityfx-brixelizer/)、[手册](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)） | 无卡片，brick SH 缓存 | 证明 brick 缓存可做世界缓存；c5i 实测缺反照率（红墙 E 0.377）⇒ 必须配卡片 |
| Godot SDFGI（[文档](https://docs.godotengine.org/en/latest/tutorials/3d/global_illumination/using_sdfgi.html)） | 级联 SDF + 体素反照率，Bounce Feedback 0.5 | β 阻尼参数 |
| DDGI | probe 网格 + Chebyshev 可见性 | 不采用（已有 brick 缓存） |
| EA GIBS（[Advances 2024](https://advances.realtimerendering.com/s2024/content/EA-GIBS2/Apers_Advances-s2024_Shipping-Dynamic-GI.pdf)） | 屏幕生成 surfel | 不采用（依赖屏幕发现，正是 worldUnlit 病根）；借鉴更新调度 |

### 验收口径

| 项 | 门槛 | P2 现值 |
| --- | --- | --- |
| worldUnlit（Sponza、equivalence） | ≤ 0.01，worldHit 类消失 | 0.365–0.367 / 0.361 |
| gi-sun-bounce | 20 项全过（红墙 E ≥ 0.8、R/B ≤ 1.8、地面 R/B 参考 21.0 ±25%） | E 0.348、R/B 3.89、地面 31.0 |
| gi-screen 转身 | 8 帧内收敛 | f8 0.55–0.58 |
| gi-toggle / gi-light-change | 通过；光照事件后卡片 ≤ 16 帧更新完 | 过 |
| gi-screen-equivalence | 类别直方图变化按流程重冻，classMismatch 只看屏幕类 | 门槛内 |
| gi-world / gi-world-trace / gi-sdf-world | 不退化 | 过 |
| 性能 | GI 合计不明显差于 c6（arcade ~16 / atrium ~36 ms），非硬指标 | 16.2 / 36 |

新 oracle：`gi-surface-cache`（S1，捕获 albedo 对 GBuffer / 材质值、覆盖率、卡片数、字节）；`gi-card-lookup`、`gi-offscreen-wall`（S2）；`gi-bounce-convergence`（S3）；`gi-card-shadow`（S2）。

### 分步（S1–S4）

| 步 | 内容 | 验收 |
| --- | --- | --- |
| S1 表面缓存数据通路 | `GiSurfaceCache` owner（图集分配器纯函数 + 单测、默认档、字节上限 / inactive）；实例卡片表；运行时从 SDF bounds / brick 推导轴向卡片并按 brick 簇切分；pump 内准入 / 驱逐；卡片材质捕获 pass（复用材质程序生成器，正交光栅 albedo / normal / depth / emissive / opacity，含 MASK）；类别加 `worldCard` / `worldCacheFallback`（暂不产出）。不接入着色 | 分配器单测；`gi-surface-cache`；check:quick；equivalence / toggle / light-change / world / world-trace 不变；Sponza 卡片数 / 覆盖率 / 字节与 GI P50 增量入证据 |
| S2 卡片直接光 + 命中替换 | `card_light_direct`（D2）；`world_resolve` HIT 走卡片查找与回退；删 worldHit（D4） | worldUnlit ≤ 0.01；`gi-offscreen-wall`、`gi-card-lookup`；红墙 E 上升、R/B 回落 |
| S3 多次反弹 + 调度 | `card_to_cache`；β 阻尼；优先级、texel 预算、indirect；光照事件失效；换档重捕获 | sun-bounce 20 项；`gi-bounce-convergence`；转身 8 帧收敛 |
| S4 离线化 + 性能 + 闭合 | 卡片描述离线化（ABI 13 同伴段，离线 / Web 字节一致，簇切分移入 cook）；D3 截短；brick 主导实例；dispatch 合并；Sponza 闭合、equivalence 重冻 | MeshSdfTest 同类测试；242 降 ≥ 2×；本节全表 |

### 性能粗估（1650 Ti，2048² 默认档）

| pass | 估算 |
| --- | --- |
| 卡片捕获（摊销，≤ 256k texel / 帧） | 走动 0.2–0.5 ms，稳定 ~0 |
| 卡片直接 + 间接光 | 0.45–0.95 ms（SDF 兜底多时 ≤ 1.5） |
| card_to_cache（≤ 16k 短射线） | 0.2–0.4 ms |
| world_resolve 卡片查找增量 | +0.5–1.0 ms |
| 删 worldHit | −0.05 ms |
| **合计新增** | **1.4–2.8 ms，上限约 4 ms** |

S3 结束预计 arcade 17.5–19、atrium 37.5–39 ms；S4 截短后预期 242 降 2–4×。

### 风险

1. 核心假设（R/B 回落）不成立 → 复查屏幕段读完整 HDR 的反馈。
2. 离屏 VSM 页缺失，SDF 阴影兜底在薄结构漏光；无符号场的射线起点偏移靠卡片法线。
3. 运行时簇切分的覆盖率不足（S4 离线化可改进）。
4. 显存：4 GB 卡上卡片 + SDF 图集 + VSM，靠 `GiGpuOwner` 上限与 inactive。
5. β 反馈闪烁 / 发散；缓存 α 地板 + 卡片 α 双重时域导致光照事件后拖尾 > 16 帧。
6. 材质生成器耦合、MASK 正确性、图集碎片。

## 方案比较

### 世界几何表示

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| Surfel GI V2 + WorldRay BVH / BLAS | 已退休（W5） | 运行时 BVH 与 surfel 维护的成本和复杂度高，W5 原子切换到方案 S 时整体删除 |
| GI V3 exact / fragment 表示、多轮查询、辐射度 solver、Guide 链 | 已退休（W4a / W5） | 查询轮数与材质数耦合；被方案 S 的屏幕 probe + 世界体素取代 |
| 运行时 GPU 逐三角形体素化（0.2 m 二值体素，旧方案 S） | 已删除（P2-3） | 每帧建造 2.5–3 ms，且与三角形数成正比；DDA + 前缀 popcount 发散；盒体素挡天空、保守外壳漏光（数字见性能基线 2.2–2.2k） |
| 运行时从三角形建 SDF（Brixelizer 的建造方式） | 不采用 | 建造开销仍在运行时，没有解决根因 |
| **离线 cook 网格 SDF + 运行时 min 合成进 clipmap**（Lumen Mesh DF + Global DF 的思路，Brixelizer 的数据组织） | **选定** | 网格局部距离与摆放无关，每个资产 cook 一次；运行时只按窗口和实例数工作 |
| 有符号距离 | 不采用（P2） | Sponza 有大量开放的单面片，内外没有定义；与 Brixelizer 一样用无符号。P3 是否需要，见开放问题 P1 |

### clipmap 存储与合成

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 稀疏 brick + 间接寻址 | 不采用 | 追踪时多一次间接寻址 |
| 合成时用 32 位 `atomicMin` 写存储纹理 | 不采用 | WebGPU 不能对存储纹理做原子操作 |
| **密集 f32 存储缓冲，一个体素一个写者** | **选定** | 不需要原子；5 × 96³ × 4 B ≈ 17.7 MB |
| 空旷处做 JFA / eikonal 距离传播 | 未实现 | 实例网格外扩一个 brick，未列出的表面都在外扩盒之外，体素取 `8v + 到 brick 面的距离` 作为上界。是否仍需传播，等 P2 闭合的步数数据 |

### 追踪的保守量

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| e = d − 0.5v | 放弃（审评 W1） | 三线性插值最多高估 √3/2·v ≈ 0.866v，比真实厚度薄于约 0.37v 的墙会被跨过 |
| **e = d − 0.866v** | **选定** | 对 1-Lipschitz 距离严格保守；代价是步数略增（待测） |
| 用 8 个角的最小值作步长 | 备选 | 更紧，但每步多一次比较；留待步数数据 |
| 最粗层待合成时以半个 brick 盲步前进 | 放弃（审评 T1） | 没有距离信息，冷启动时会穿墙漏光 |
| **最粗层待合成时终止，返回 EXHAUSTED** | **选定** | 交给缓存 / 终点画面退路，不漏光 |

### 非均匀缩放的距离下界

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 资产距离 × 最小轴缩放 / 最小列长 | 不采用 | 剪切时列长不保守 |
| 只用资产距离 × 最小奇异值 | 不够 | 拉伸单位盒做成的地板 / 墙在长轴方向严重低估（3 m 外读成 5 cm），射线大量误命中 |
| 梯度支撑平面 | 放弃（试过） | 在实体内部会高估（最近的局部面不一定是最近的世界面） |
| **max(√(out² + (near·σmin)²), 到实例几何盒的世界距离)** | **选定（待证，W3）** | 两项各自是下界；√ 组合在非正交仿射下的保守性待 oracle 证明 |

### 世界命中点的光照（P2 范围内）

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 提前做 VSM 命中光照 | 不采用 | 按 P0–P4 的顺序属于 P3；而且需要法线（开放问题 P1） |
| 保留体素光照 | 不可行 | 体素链已整条删除 |
| 用砖缓存沿射线的入射辐射度作退路 | 放弃（试过） | 读到的是表面背后的光，树冠会透出天空 |
| 把砖缓存辐照度当白色漫反射 | 放弃（试过） | 距离场没有反照率，深色遮挡物被打亮：反照率 0.3 的屏幕外树冠漏光 0.67，参考值 0.35 |
| **重投影读上一帧 radiance history，失败写 0** | **选定** | 与 Brixelizer GI 一致（缓存只由上一帧画面填充）；P3 直接替换。偏暗的代价见开放问题 S1 |

### 屏幕命中

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 命中后在附近重追世界体素、取体素光照（旧 `gi_screen_hit_radiance`） | 已删除（P1） | 没有用上带 VSM 的真实着色，还派生出一串修补逻辑 |
| **重投影读上一帧 HDR** | **选定** | Lumen Screen Probe Gather、GI-1.0 的做法 |
| 用运动矢量重投影 | 暂不做 | GI pass 读不到本帧表面像素的运动种子；运动物体按深度被拒后走世界追踪 |

### 容量超限

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| pump 失败后在下一帧 `prepareFrame` 重新抛出 | 放弃（审评 L1） | 确定性的容量问题会让整帧周期性失败 |
| **容量错误 → GI inactive + 证据中记录原因，其余错误照旧上抛** | **选定** | 帧照常渲染、绑定中性 D；可以观察，而不是静默 |

### SDF 段的位置与 MASK

- 段放在包元数据内，头部偏移 272 / 280（`sdfSectionOffset` / `sdfSectionBytes`）。OEGPACK 7 非植被资产的 SDF 段目录紧跟块目录、在植被段前；SDF 页排在几何页和 PartInstance 块之后。除页块文件偏移外，段与解码页保持 V6 的字节语义；植被装配域和斑块域暂不写 SDF。见 [OEGPACK 7 格式](../specs/oegpack-7.md)。
- MASK 不在 brixel 上逐点判 alpha，而是先把三角形切开：复用已有合同测试的植被代码，覆盖率来自材质自己的外观程序，得到精确几何。阈值是材质的 `alphaCutoff`，不是固定的 0.5。
- Web cooker 在 P2 同步产出 SDF，不留"运行时导入后没有世界几何"的第二条路径。SDF 是描述符之后的单独阶段（单线程 wasm 下 Sponza 的 SDF 要 31.6 s，是几何的 4 倍，见性能基线 2.2r）。

## Cost Card

只列 P2 引入的机制。字节由源码默认值推算；ALU 和计时在没有可归因的硬件计数时标"待测"。

### 网格 SDF 图集与表（`GiSdfWorld`）

| 项 | 值 |
| --- | --- |
| 增加字节 | 图集 512 × 512 × 128 × 1 B = 32 MiB（固定）；查找表 ≤ 4M × 4 B = 16 MiB；实例网格 ≤ 1M × 4 B = 4 MiB，另加偏移 (5 × 1728 + 1) × 4 B = 34,564 B；资产 64 B / 个；实例 96 B / 个（≤ 262,144 × 96 B = 24 MiB）；缓冲合计上限 `maxBufferBytes` = 96 MiB |
| 删除字节 | 体素记录、物理槽、子格占据、平面体素、材质目录（P2-3 删除，具体量见性能基线 2.2 的世界端） |
| 上传 | ≤ `uploadBricksPerFrame` 2048 × 512 B = 1 MiB / 帧（`writeTexture`，同一 brick 行中 x 连续的槽合并成一次写入） |
| CPU | 计划在后台 pump 中做：Sponza 每次 5–15 ms（性能基线 2.2s）；网格窗口移动或实例变化时整份重建 |
| 访问 | GPU 端没有着色器写入；表按顺序写 |
| dispatch / pipeline | 0（只有 copy） |
| 工作集 | 理想：全部资产常驻（Sponza 的 51,291 个 brick 全部放得下）；预期：按窗口常驻；最坏：图集满，远处的细 mip 被挤掉，合成退到粗 mip |

### 合成（`gi_sdf_compose`，scope 309）

| 项 | 值 |
| --- | --- |
| 增加字节 | 距离场 5 × 96³ × 4 B = 17,694,720 B；行键 5 × 12³ × 16 B = 138,240 B；合成列表 `composeRowsPerFrame` 192 × 16 B = 3,072 B |
| 每体素 | 每个列出的实例：6 次 vec4 实例读、约 8 次资产 u32 读、1 次查找表读、1 次图集三线性采样（`textureSampleLevel`）；1 次距离场写 |
| ALU | 每个实例：一次仿射、一次盒夹取、两次求长度、一次 sqrt；指令条数待测 |
| 访问 | 图集与查找表随机读；距离场按 brick 内顺序写（环形） |
| 原子 / barrier | 0 个原子；每行 1 次 `workgroupBarrier`（保证行键最后写） |
| dispatch | 有脏行时 1 个，工作组数 = 脏行数（≤ 192） |
| 工作集 | 每帧 ≤ 192 × 512 = 98,304 个体素 × 每行实例数 |
| 理想 / 预期 / 最坏 | 理想：静止且签名不变，0 个 dispatch。预期：窗口滚动时每层每轴新进入一片。最坏：初次加载或实例大量变化，全部 8,640 行按每帧 192 行分 45 帧合完；期间未合成的细层改问粗层，最粗层未合成的射线直接 EXHAUSTED。GPU 时间：Sponza 静止 scope 228 P50 0.026 ms；走动只有 window 增量重建、fullRebuilds 0（性能基线「P2 闭合第二轮」）（验收目标 ≤ 0.5 ms） |

### 世界追踪（`gi_trace`，在 `world_resolve` 内）

| 项 | 值 |
| --- | --- |
| 每步 | 8 次距离场读（三线性）+ 足迹内每个不同 brick 1 次行键读（≤ 8 次）；出窗或待合成时，每升一层重复一次 |
| 步数 | ≤ 48（performance）/ 96（quality）；用完后从粗两层再追一次，最坏 2 × 上限。保守量 0.866v 会让步数增加，增幅待测 |
| 命中额外 | 梯度 6 次采样 + 1 次采样 = 7 × 8 = 56 次距离场读；1 次 radiance history 读 |
| 访问 | 每个 lane 一条射线，方向不相干，随机读；没有间接寻址 |
| 原子 / barrier | 0 |
| dispatch | 不新增（复用 `world_resolve`）；工作量 = 未命中射线数 + 被拒命中数（被拒的从 t = 0 重新追） |
| 理想 / 预期 / 最坏 | 理想：空旷处每步都升层，十几步出窗。预期：待测。最坏：贴着薄结构走满两次预算后读缓存。GPU 时间：Sponza world_resolve（scope 242）P50 4.36 ms，超预算，见性能基线「scope 242 是谁」（预算约 0.8 ms） |

### 缓存解析（`cache_resolve`，scope 228）

| 项 | 值 |
| --- | --- |
| 字节 | 缓存 5 × 12³ = 8,640 行 × 64 B = 552,960 B；累加器同样大小 |
| 访问 | 每行一个 lane，顺序访问，每行 14 次 `atomicExchange`；写入侧 `cache_store` 用 `atomicAdd` / `atomicMax`，每行每帧 ≤ 256 个样本（`cacheMaxSamples`） |
| dispatch | 每帧 1 个 |

### 屏幕端与 capture（P1，不在 P2 内改）

每帧 13 个屏幕 pass + 1 个 capture，与材质数、光源数无关；radiance history 是内部分辨率一半的 `rgba16float`（1440 × 810 内部分辨率时为 720 × 405 × 8 B = 2,332,800 B）。CPU 侧每帧有两处小分配：`writeFrame` 的 `Float32Array` 视图和 capture 的 key 数组（S6）。计时见性能基线 2.2l / 2.2m。

### cook

Sponza：离线 16 线程装配 SDF 约 23.5 s，段压缩后 2.22 MiB（性能基线 2.2p / 2.2q）；单线程 wasm 31.6 s，解码后 25.5 MiB（2.2r）。Pine 待测。

### 每帧 dispatch 合计

合成 1（有脏行时）+ 缓存解析 1 + 屏幕 13 + capture 1 = 16，与 `GiRenderer.cost.frameDispatches` 一致。

## 来源

| 来源 / revision / license | 源阶段 → 本地阶段 | 性质 |
| --- | --- | --- |
| AMD FidelityFX SDK v1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · MIT：Brixelizer、Brixelizer GI（`.local/ref/FidelityFX-SDK` 稀疏 checkout） | 8³ brick、r8 无符号距离、级联 → `GiSdfWorld` 图集与 clipmap；按区域失效重建 → `GiSdfClipmapPlan` 行签名；逐级联 sphere tracing、只升不降 → `gi_world_trace_level`；GI 缓存只由上一帧画面填充（`EmitPrimaryRayRadiance` 读 `SamplePrevLitOutput`）→ `world_resolve` 命中光照。**不同之处**：Brixelizer 在运行时从三角形建 brick，本地离线 cook；Brixelizer 用稀疏 brick + 间接寻址，本地用密集存储；本地没有对应的距离传播 pass | 参考架构 · 本地集成（未移植代码） |
| UE5 Lumen 公开文档（Mesh Distance Field、Global Distance Field、Screen Probe Gather、Surface Cache） | 网格 DF 离线、全局 DF 合成 → cook + compose；屏幕追踪读上一帧场景颜色 → `hit_resolve`；Surface Cache 是开放问题 P1 的候选乙 | 参考（仅文档） |
| SamG-Coder/solstice `7f12a9e7e22088c67099092ba39b46b3bca509d1` · MIT（`engine/src/shaders/gi/gi_voxel-LICENSE.txt`） | `screen_trace.wgsl` → `gi_screen_trace`；`probe_common` / `probe_project` / `probe_integrate` → probe SH9 投影与积分；`math.wgsl` 的 PCG → `GiWorldAbi::gi_pcg`。`voxelize.wgsl` / `voxel_light.wgsl` 的移植随体素链在 P2-3 删除 | 忠实移植（屏幕端数学） |
| AMD GI-1.0（Boisse et al., 2022，论文） | 重投影 probe 网格与 probe 侧缓存 → `probe_reproject`、W8 侧缓存 | 参考（未移植代码） |
| Godot SDFGI（MIT）、NVIDIA SHaRC、Capsaicin 哈希网格 | P3 候选参考，本文不展开 | — |

来源账本中的对应行见 [Renderer 来源账本](../porting/renderer.md)。采用声明需要 GPU oracle 证据，以及真实生产 GPU 从生产者到消费者的证据；P2-3 的这两项都还没跑，所以 Brixelizer 一行只标参考架构。

## 删除边界

P2-3 一次删除（`8eb04322`）：`gi_voxel_build.ts`、`gi_world_residency.ts`、`GiVoxelWorld`、`GiWorldSource`、`GiWorldResidency`、`GiSourceCatalog`、`GiV3Capacity`、`NativeGiMaterial`、`WorldRayMaterial`；`GpuNativeMaterialScene` 的 GI 材质目录与事务；世界光照的 schedule / direct / gather / publish；`gi_trace` 的占用 DDA 与前缀 popcount；oracle `gi-v3-voxel`、`gi-v3-lighting`、`gi-v3-sponza`。没有 A/B bridge，也没有 fallback。保留并按新表示重写的 oracle：`gi-world`、`gi-world-trace`、`gi-screen-equivalence`（参考快照重新冻结）、`gi-sdf-world`。

退休链残留（审评发现，待在审评修复批次中删除，不保留）：

- 无导入者的孤儿文件：`shaders/world_ray_geometry.ts`、`render/rayquery/WorldRayBindings.ts`。
- `render/rayquery/WorldRayAbi.ts` 仍被 `GeometryQueryTransforms` 使用：改名，或迁到 GeometryQuery 名下。
- `GpuNativeMaterialScene.ts` 中自己注明"自 P2-3 起未使用"的字段。
- 过时注释：`RendererCore.ts`（"GI world/AS"）、`GiScreen.ts`（"voxel fallback"）、`native_geometry_inputs.ts`（"GI voxel source projection"）、`tools/asset-size-accounting.mjs`（"SCGI"）。
- `engine/tests/oracle/sssr-production-gpu.mjs` 调用已删除的 `renderer.surfelGiEvidence`（O1）。

`GiV3*` 改名（N1）是纯重命名，一次做完，不留别名。屏幕端补丁（W1、R3、W8、V1 / V2、V4）留给 P4。

## 最小验证证据

- 模块检查：`npm run check:quick`；`npm run test:node`（对照已知失败清单）。
- GPU oracle：`gi-sdf-world`（图集逐 texel、表逐字节）；`gi-world`（合成距离不高估，包括各向异性和剪切摆放，W3；空旷处至少读到一半距离）；`gi-world-trace`（0.866v 下薄板厚 0.3v 不穿透；最粗层未合成时返回 EXHAUSTED，封闭房间冷启动时天空可见度为 0）；`gi-screen-equivalence`（世界端射线合计 ≥ 0.1，其中重投影命中 ≥ 0.02）；`gi-screen`；修复 O1 后的 `sssr-production-gpu`。
- 生命周期：一个超过 `maxInstances` 的场景，`render` 不抛错、`gi.active` 为 false，证据中有原因（L1）。
- P2 闭合：同机同会话，先跑 `cc0186c4` 作基线，再跑 P2；Sponza 一次加载 + Bistro 走动。口径：世界端 GPU 时间 ≤ 0.5 ms，世界续追约 0.8 ms，天空项不比 P1 差，Bistro 没有整份重建造成的卡顿，记录 `worldUnlit` 占比（S1 的输入）；太阳项下降不算回归。

## WebGPU 约束

- 不对存储纹理做原子，也没有 64 位原子：合成采用一个体素一个写者；缓存累加用 32 位原子加相对定点。
- `r8unorm` 的存储写入不在核心规范里：图集只做上传。`r32float` 不可过滤：距离场用存储缓冲 + 手动三线性。
- 合成 pass 用 8 个存储缓冲（WebGPU 的默认上限）；图集尺寸受 `maxTextureDimension3D` 检查。
- 屏幕命中队列的容量依赖 `screen_work` ≥ 1 + 射线数 + 缓存槽数；`screen_march` 的两次 `workgroupBarrier` 位于统一控制流中。
