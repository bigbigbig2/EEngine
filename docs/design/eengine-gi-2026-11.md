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
    - engine/src/render/gi/GiWorldResidencyPlan.ts
    - engine/src/render/gi/GiWorldLighting.ts
    - engine/src/render/gi/GiScreen.ts
    - engine/src/render/gi/GiV3Abi.ts
    - engine/src/render/gi/GiV3Settings.ts
    - engine/src/render/gi/GiGpuOwner.ts
    - engine/src/shaders/gi/gi_sdf_compose.ts
    - engine/src/shaders/gi/gi_trace.ts
    - engine/src/shaders/gi/gi_world_lighting.ts
    - engine/src/shaders/gi/gi_screen.ts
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
---

# GI 设计：网格 SDF 世界 + 屏幕 probe（2026-11）

本文是 GI 唯一的设计依据，合并并取代 2026-11-23 的「GI 改造方案」和「GI P2 实施设计」（已移入 `docs/history/design/`）。本文只写设计：问题、边界、数据路径、方案取舍、成本与来源。进度、验证历史和偏离记录在 [GI 工作线](../workstreams/gi.md)；实测数字只在[性能基线](../performance/README.md)；测试规则只在 [VALIDATION](../VALIDATION.md)。精确 ABI 和字节布局以源码为准，本文只给入口。

范围到 P2（网格 SDF 世界）为止。下一个模块边界是 P3「世界辐射度缓存」，本文只写它与 P2 的接口，不展开它的设计。

## 问题

### 负载

- 场景：Sponza（约 26 万三角形、103 个资产 / 实例）、Bistro（大场景、相机走动）、Pine Forest（高重复实例：1,824 棵树、17 个装配、124 个部件资产）。
- 视图：1080p，performance 档半分辨率输出，0.75 内部分辨率 + FSR3 是验收配置；相机持续平移 / 推拉 / 转身。
- 光照：太阳 + 天空（物理或贴图环境）、少量局部光；太阳方向和天气可变。
- 设备：WebGPU 核心能力，无硬件光追；验收卡 GTX 1650 Ti，开发同机对比用 RTX 2060 SUPER。

### 期望行为

- 漫反射间接光 D（`indirect-diffuse`）与天空可见度每帧可用，不阻塞帧：GI 没就绪时绑定中性 D，NativeSurface 不重编材质程序。
- 世界端不随三角形数增长：几何距离离线 cook，运行时只按"进入窗口的 brick × 附近实例数"工作；相机走动没有整份重建造成的卡顿。
- 屏幕命中直接使用上一帧真实着色（带 VSM 阴影）的辐射度。
- 预算（目标值，不是实测）：1650 Ti、1080p、0.75 + FSR3 下 GI 合计 ≤ 3.5 ms，开 / 关 FPS 比 ≥ 0.85。分配：屏幕 probe 追踪约 1.2 ms，世界续追约 0.8 ms，缓存更新约 0.5 ms，降噪与时域约 0.7 ms，世界建造接近 0。

### 非目标

- 硬件光追、三角形精确求交（WebGPU 浏览器端没有）。
- 蒙皮物体的 GI 几何：几何产品本身不支持 SkinnedMesh（`SceneGeometryCanonicalizerV1.ts` 直接报错）。
- 镜面间接光（SSSR 负责）；局部光的 GI 阴影。
- P3 的辐射度缓存和 P4 的屏幕端收拢的详细设计。

## 当前事实（源码，commit `8eb04322`）

### 模块边界

| Owner | 源码 | 拥有 | 不拥有 |
| --- | --- | --- | --- |
| 离线 / Web cook | `MeshSdf.cpp`、`MeshSdfMask.cpp`、`OegPackWriter.cpp`、`web-geometry-cooker`（同一份 C++ 的 wasm）、`WebCookMeshSdf.ts` | 每个资产的网格 SDF 段（三级 mip 的 8³ r8 brick） | 实例、窗口、GPU 资源 |
| 几何产品源 | `GeometryMeshSdfSourceV1.ts`、修订源 `openMeshSdf()` | 校验过的段 + 按页读解码后的 brick | 常驻决策 |
| `GiRenderer` | `GiRenderer.ts` | 每个 scene world / device epoch 一个；唯一的 `indirect-diffuse` 生产者；View 表、后台 pump、光照事件、中性纹理、退役 | 算法 |
| `GiWorld` | `GiWorld.ts` | 期望窗口、计划触发、合成调度（`GiComposeState`）、光照 owner 的替换 | — |
| `GiSdfWorld` | `GiSdfWorld.ts` + 纯函数 `GiSdfLayout.ts` | 图集、资产表、查找表、实例表、实例网格（CSR）；上传与发布 | 合成后的距离 |
| `GiSdfClipmap` | `GiSdfClipmap.ts` + 纯函数 `GiSdfClipmapPlan.ts`、`gi_sdf_compose.ts` | 合成后的密集距离场、行键、brick 辐射度缓存及累加器、合成 pass | 追踪 |
| `GiWorldLighting` | `GiWorldLighting.ts`、`gi_world_lighting.ts` | 光照捕获（环境、物理天空参数）、世界 bind group、缓存解析 pass | 命中点光照 |
| `GiScreen` | `GiScreen.ts`、`gi_screen.ts`、`gi_trace.ts` | 每个 View 的 probe / ray / 降噪资源、13 个屏幕 pass、radiance history 与 capture | 世界资源 |
| 消费者 | `FrameProgramLowering.ts`、`NativeSurface` | D（binding 17）、天空可见度（18）、`giContactOcclusion` | — |

`GiGpuOwner` 是这些 GPU owner 的共同基类：准入字节上限、`allocate`、使用 fence、未提交命令的释放（`releaseUnsubmitted`）和退役。

### 数据路径

```text
cook（离线 asset-core / Web wasm）
  精确叶子 cut 三角形 → MASK 沿覆盖率轮廓切开 → 每个 brick 的三角形桶
  → 每个 brixel 的无符号距离 → r8 量化 → 三级 mip → SDF 段（OEGPACK 头 272 / 280）
        │ 离线包：pack.meshSdf / readMeshSdfPage
        │ Release：meshSdf blob（逐页 SHA-256）
        │ Web：Worker 的 sdf_begin / sdf_step → MeshSdfReady → 主线程
        ▼
GeometryMeshSdfSourceV1（修订源 openMeshSdf）→ VirtualGeometryResidency → giSdfWorldProduct()
        ▼  后台 pump（GiRenderer.pump → GiWorld.prepare，不编码命令）
GiSdfWorld.prepare：复制 GpuScene CPU 实例记录 → 常驻需求（按窗口）→ 准入 → 读 brick
        ▼  主 View 的帧命令（GiWorld.encodeFrame）
GiSdfWorld.encode：应用计划 → writeTexture 上传 ≤ uploadBricksPerFrame → 重写资产 / 查找 / 实例 / 网格表
GiSdfClipmap.encode：compose（scope 309），每帧 ≤ composeRowsPerFrame 个 ring 行
GiWorldLighting.encode：cache_resolve（scope 228）
        ▼  每个 View
GiScreen：probe_reproject → probe_setup → screen_march → hit_resolve → world_resolve
  → project → cache_store → filter near / far → reconstruct → denoise near / far → temporal
        ▼  FrameGraph「GI」阶段写 D 与 sky visibility
NativeSurface Final Pixel 读 D（17）、visibility（18）
        ▼  NativeSurface 之后
radiance capture（scope 315）：NativeSurface/HDR → 半分辨率 radiance history（下一帧 hit_resolve / world_resolve 读）
```

FrameGraph 侧：`FrameProgramLowering` 在 `global-illumination` 阶段加一个节点 "GI/world compose and screen probes"，读 radiance history，写 D 与 visibility；capture 是 NativeSurface 之后的第二个节点，写回 radiance history。没有本帧 GPU→CPU→GPU 控制，也没有 GI 私有的 submit。

### 世界端表示

- **网格 SDF 段**：无符号距离，`floor(d / 4h × 255)` 量化（解码值不大于真距离），三级 mip（h、2h、4h，各自独立算），只存样本不全为 255 的 brick。h（资产单位）= 0.1 m ÷ 该资产所有放置中最大的线性缩放；过程化模型按缩放 1 构建。BLEND 三角形不贡献距离；MASK 三角形沿材质 `alphaCutoff` 的覆盖率等值线切开（复用植被的 `evaluateCoverage` / `CardifyDomainV5`），无法求覆盖率时排除并计数。字节布局：`MeshSdfFormat.h`，TS 镜像 `MeshSdfFormatV1.ts`。
- **身份**：几何产品 `productId` 不含 SDF；`packContentHash` 覆盖段目录，每页由自己的 SHA-256 认证。
- **图集**：3D `r8unorm`，可过滤，默认 64 × 64 × 16 = 65,536 个 brick（512 × 512 × 128 texel，32 MiB，`GI_SDF_DEFAULT_ATLAS`），只用 `queue.writeTexture` 写。常驻粒度是整个（资产, mip）；准入粗 mip 优先、再按距离。
- **表**（布局见 `GiSdfLayout.ts`）：资产记录 64 B；每个已发布 mip 一张稠密查找表（u32 槽号，总量上限 `maxLookupEntries` = 4M 项）；实例记录 96 B（世界→资产仿射三行、资产号、最小奇异值、场景槽、物体空间 bounds）；按 clipmap ring 行存 CSR 实例网格（上限 `maxGridEntries` = 1M 项），列出 SDF 盒外扩一个 brick 后与该行相交的实例。
- **clipmap**：5 层、每层 12³ 个 brick、每 brick 8³ 体素，最细体素 0.2 m（`GI_V3_DEFAULTS`）。距离场是 **f32 存储缓冲**（每层 96³，`GiSdfClipmap.field`），不是纹理；环形寻址，行键 `vec4u(coord, GI_ROW_COMPOSED)` 标记一个 brick 已合成。
- **合成**（`gi_sdf_compose.ts`）：一个工作组一个 ring 行，一个 lane 负责 8 个体素，一个体素只有一个写者，不用原子；行键在 `workgroupBarrier` 之后由 lane 0 最后写。体素值 = min(各实例下界, 8v + 到 brick 面的距离)。实例下界 = max(√(out² + (near × σmin)²), 到实例几何盒的世界距离)：q 为 mip 网格盒上最近点，near 为 q 处图集三线性距离减半个 brixel；列正交时盒距离按轴精确换算，否则乘最小奇异值。所请求 mip 不常驻时先找更粗、再找更细的 mip。
- **重合成**：`GiSdfClipmapPlan` 给每个 ring 行算 64 位内容签名（brick 坐标、列出的实例及其摆放、资产、常驻 mip），签名变了才重合成；顺序最粗层优先、再按离相机距离。提交成功才 `commit`，中止或失败 `revert`。
- **追踪**（`gi_trace.ts`）：每条射线一个 lane；从窗口包含起点且三线性足迹全部已合成的最细层开始；步长 e = d − 0.5v，e < 0.5v 判命中，e > 8v 升一层（只升不降）；点出窗或所在 brick 待合成时改问粗一层并记 `fallback`；最粗层待合成的 brick 按半个 brick 步长穿过。步数上限 48（performance）/ 96（quality），用完时从终点往粗两层再追一次（`gi_world_trace_continued`）。
- **命中点光照**（`world_resolve`）：沿场梯度把命中点移到表面上，用上一帧相机投影到 radiance history，线性深度校验（0.1 m + 3%）通过就读（类别 4 `worldHit`），否则为 0（类别 8 `worldUnlit`）。步数用完读终点的 brick 辐射度缓存（类别 6 `worldCached`），没有缓存时读终点处上一帧画面（类别 7 `worldNearest`）。出窗或到 t_max 读环境（类别 5）。
- **brick 辐射度缓存**：每个 ring 行一项 L1 SH + 天空可见度；屏幕 probe 在 `cache_store` 写累加器（`atomicAdd` / `atomicMax`，相对定点），下一帧 `cache_resolve` 折叠。它只服务步数用完的射线和像素无 probe 支撑时的退路。

### 屏幕端

- 每 16 px 一个 probe，6 × 6 射线，2 × 2 交错，每帧追两个相位；13 个固定 pass（`GI_SCREEN_STAGES`），scope 见 `GI_SCREEN_SCOPES`。
- `screen_march` 在 NearestDepth 金字塔上做层级 reverse-Z 追踪，走全屏（`screenDistance` = `worldDistance` = 200 m，步数上限 `GI_SCREEN_MARCH_STEPS` = 64），命中按工作组追加到命中队列。
- `hit_resolve` 用上一帧相机重投影读 radiance history（类别 1 `screenRadiance`）；被拒的命中改成从 probe 原点出发的世界射线。重投影只用相机，不用运动矢量：表面像素的运动种子由 NativeSurface 写，在 GI pass 之后。
- radiance history：半分辨率 `rgba16float`，rgb = 辐射度 / 曝光 P 后按 `giRadianceClampLuminance` = 2 × 太阳辐照度亮度 / π 截断（无太阳不截断），a = 线性视深。
- 光照事件：太阳方向变化 > 5°、亮度变化 > 20% 或光源 / 环境 epoch 变化后 32 帧内缩短屏幕历史。

### 生命周期

| 事件 | 处理（源码） |
| --- | --- |
| 绑定 | 合成 bind group 按图集与 5 张表的身份缓存，表缓冲换了才重建；世界 bind group 由 `GiWorldLighting` 持有，换捕获资源时整个 owner 替换 |
| reset | `resetHistory`、提交失败、调试视图让下一帧没有 radiance history；profile 变化时 `resetWorld` 退役世界与全部 View |
| 容量 / 溢出 | 图集满：整个（资产, mip）不准入，合成退到其他 mip；查找表超上限：整个 mip 不发布并计数；网格超上限：计划失败并计数；单资产 > 2^20 brick 或一级 mip 三角形-brick 对 > 2^26：cook 报错 |
| commit | 上传：一个 mip 的 brick 全部上传后才进表；合成：`observeSubmission` 的 `submitted` 才记签名 |
| abort / retry | 合成行 `aborted` / `failed` 时回退，下一帧再取；计划基于的图集状态在应用前变了就丢弃重来；未提交命令里新建的缓冲由 `releaseUnsubmitted` 释放 |
| 设备丢失 | `GiRenderer` 监听 `device.lost` 后 `retire`；owner 的 `valid` 变 false，帧绑定中性 D |
| 退役 | 被驱逐的 mip 在其槽被复用的同一帧离开表；View 与世界资源在使用 fence 之后释放；`releaseWorld` 等待全部退役完成 |
| 就绪 | 最粗层所有 brick 都已合成、光照 owner 与屏幕管线就绪后 `active` 才为 true |

## 目标架构

P2 的目标结构就是上面的当前结构；P2-3 已经一次切换了生产 ownership（体素建造链、材质投影、`GiWorldSource` / `GiWorldResidency` 已删除）。剩下的是证据（模块检查、GPU oracle、P2 闭合），不是结构工作，状态见工作线。

到 P3 边界时 P2 交出的接口：

- **几何**：`GiSdfClipmap` 的距离场、行键与 `gi_world_trace*` 库，P3 不改它们。
- **命中点**：`world_resolve` 里"命中 → 重投影读上一帧，否则 `worldUnlit`"这一步是唯一的替换点。P3 的辐射度缓存接上后直接替换它，不留中间产物。
- **待 P3 决定**：brick 辐射度缓存（`worldCached` 路径和 `cache_store` / `cache_resolve`）是否由 P3 的缓存取代；命中点直接光照采样 VSM 的精度。

P4（屏幕端从 13 + 1 个 pass 收拢到 6–7 个、清理 W1 / R3 / W8 侧缓存 / V1 / V2 补丁）在 P3 之后另行设计。

## 方案比较

### 世界几何表示

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 运行时 GPU 逐三角形体素化（0.2 m 二值体素，旧方案 S） | 已删除 | 每帧建造 2.5–3 ms 且与三角形数成正比；DDA + 前缀 popcount 发散；盒体素挡天空、保守外壳漏光（数字见性能基线 2.2–2.2k） |
| 运行时从三角形建 SDF（Brixelizer 的建造方式） | 不采用 | 建造开销仍在运行时，不解决根因 |
| **离线 cook 网格 SDF + 运行时 min 合成进 clipmap**（Lumen Mesh DF + Global DF 的思路，Brixelizer 的数据组织） | **选定** | 网格局部距离与摆放无关，可按资产 cook 一次；运行时只按窗口和实例数工作 |
| 有符号距离 | 不采用 | Sponza 大量开放单面片，内外无定义；跟 Brixelizer 用无符号 |

### clipmap 存储与合成

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 稀疏 brick + 间接寻址 | 不采用 | 追踪多一次间接；方案目标是"没有间接寻址" |
| 合成用 32 位 `atomicMin` 写存储纹理 | 不采用 | WebGPU 不能对存储纹理做原子 |
| **密集 f32 存储缓冲，一体素一写者** | **选定** | 无原子；5 × 96³ × 4 B 约 17 MB |
| 空旷处 JFA / eikonal 距离传播 | 未实现 | 实际做法是实例网格外扩一个 brick，未列出的表面都在外扩盒外，体素取 `8v + 到 brick 面的距离` 作为上界；是否仍需传播待 P2 闭合的步数数据 |

### 非均匀缩放的距离下界

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 资产距离 × 最小轴缩放 / 最小列长 | 不采用 | 剪切时列长不保守 |
| 资产距离 × 最小奇异值（单独） | 不够 | 拉伸单位盒做的地板 / 墙在长轴方向严重低估（3 m 外读成 5 cm），射线大量误命中 |
| 梯度支撑平面 | 放弃 | 在实体内部高估（最近的局部面不是最近的世界面） |
| **max(√(out² + (near·σmin)²), 到实例几何盒的世界距离)** | **选定** | 两项都是下界；列正交时盒距离按轴精确换算 |

### 世界命中点的光照（P2 范围内）

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 提前做 VSM 命中光照 | 不采用 | 按 P0–P4 顺序属 P3 |
| 保留体素光照 | 不可行 | 体素链整条删除 |
| 砖缓存沿射线的入射辐射度作回退 | 放弃（试过） | 读到的是表面背后的光，树冠会透出天空 |
| 砖缓存辐照度当白色漫反射 | 放弃（试过） | 距离场没有反照率，深色遮挡物被打亮：反照率 0.3 的屏幕外树冠漏光 0.67，参考 0.35 |
| **重投影读上一帧 radiance history，失败为 0** | **选定** | 与 Brixelizer GI 一致（只由上一帧画面填充）；P3 直接替换 |

已知代价：屏幕外从未见过的表面没有间接光，P2 的太阳项比 P1 低，不算回归。

### 屏幕命中

| 方案 | 结论 | 理由 |
| --- | --- | --- |
| 命中后在附近重追世界体素取体素光照（旧 `gi_screen_hit_radiance`） | 已删除 | 没用上带 VSM 的真实着色，且派生一串修补逻辑 |
| **重投影读上一帧 HDR** | **选定** | Lumen Screen Probe Gather、GI-1.0 的做法 |
| 用运动矢量重投影 | 暂不 | GI pass 读不到本帧表面像素的运动种子；运动物体按深度被拒后走世界追踪 |

### SDF 段的位置与 MASK

- 段放在包元数据内，头部偏移 272 / 280（`sdfSectionOffset` / `sdfSectionBytes`），由现役 OEGPACK 6.0 写包器写；OEGPACK 7 写包器（非植被资产）写同一段：段目录紧跟块目录、在植被段前，页在全部几何页之后，内容与 V6 逐字节一致（植被工作线决定 (28)，[格式](../specs/oegpack-7.md)）。
- MASK 不在 brixel 上逐点判 alpha，而是先切开三角形：复用已有合同测试的植被代码，覆盖率来自材质自己的外观程序，得到精确几何。阈值是材质 `alphaCutoff`，不是固定 0.5。
- Web cooker 在 P2 同步产出 SDF，不留"运行时导入没有世界几何"的第二条路径；SDF 是描述符之后的单独阶段（单线程 wasm 下 Sponza 的 SDF 要 31.6 s，是几何的 4 倍）。

## Cost Card

只列 P2 引入的机制。字节由源码默认值推算；ALU 与计时没有可归因的硬件计数时标"待测"。

### 网格 SDF 图集与表（`GiSdfWorld`）

| 项 | 值 |
| --- | --- |
| 增加字节 | 图集 32 MiB（固定）；查找表 ≤ 16 MiB（4M × 4 B）；实例网格 ≤ 4 MiB（1M × 4 B）+ 偏移 (5 × 1728 + 1) × 4 B；资产 64 B / 资产；实例 96 B / 实例 |
| 删除字节 | 体素记录、物理槽、子格占据、平面体素、材质目录（P2-3 删除，具体量见性能基线 2.2 的世界端） |
| 上传 | ≤ 2048 brick × 512 B = 1 MiB / 帧（`writeTexture`，同一 brick 行 x 连续的槽合成一次写） |
| CPU | 计划在后台 pump：Sponza 每次 5–15 ms（性能基线 2.2s）；网格窗口移动或实例变化时整份重建 |
| 访问 | GPU 端无着色器写；表顺序写 |
| dispatch / pipeline | 0（只有 copy） |
| 工作集 | 理想：常驻全部资产（Sponza 51,291 brick 全部装得下）；预期：按窗口常驻；最坏：图集满，远处细 mip 被挤掉，合成退到粗 mip |

### 合成（`gi_sdf_compose`，scope 309）

| 项 | 值 |
| --- | --- |
| 增加字节 | 距离场 5 × 96³ × 4 B = 17,694,720 B；行键 5 × 1728 × 16 B = 138,240 B；合成列表 192 × 16 B |
| 每体素 | 每个列出实例：6 次 vec4 实例读、约 8 次资产 u32 读、1 次查找表读、1 次图集三线性采样（`textureSampleLevel`）；1 次距离场写 |
| ALU | 每实例一次仿射、盒夹取、两次长度、一次 sqrt；条数待测 |
| 访问 | 图集与查找表随机读；距离场按 brick 内顺序写（环形） |
| 原子 / barrier | 0 原子；每行 1 次 `workgroupBarrier` |
| dispatch | 有脏行时 1 个，工作组数 = 行数（≤ 192） |
| 工作集 | 每帧 ≤ 192 × 512 = 98,304 体素 × 每行实例数 |
| 理想 / 预期 / 最坏 | 理想：静止且签名不变，0 dispatch；预期：窗口滚动时每层每轴新进入一片；最坏：初始或实例大量变化，全部 8,640 行按 192 / 帧分 45 帧合完，期间未合成的细层改问粗层。GPU 时间待测（验收目标 ≤ 0.5 ms） |

### 世界追踪（`gi_trace`，在 `world_resolve` 内）

| 项 | 值 |
| --- | --- |
| 每步 | 8 次距离场读（三线性）+ 足迹内每个不同 brick 1 次行键读（≤ 8）；出窗 / 待合成时每升一层重复一次 |
| 步数 | ≤ 48（performance）/ 96（quality）；用完再从粗两层追一次，最坏 2 × 上限 |
| 命中额外 | 梯度 6 次采样 + 1 次采样 = 56 次距离场读；1 次 radiance history 读 |
| 访问 | 每 lane 一条射线，方向不相干，随机读；无间接寻址（对比旧 DDA 的前缀 popcount + chunk 表） |
| 原子 / barrier | 0 |
| dispatch | 不新增（复用 `world_resolve`） |
| 理想 / 预期 / 最坏 | 理想：空旷处每步升层，十几步出窗；预期：待测；最坏：贴着薄结构走满两次预算后读缓存。GPU 时间待测（预算约 0.8 ms） |

### 缓存解析（`cache_resolve`，scope 228）

| 项 | 值 |
| --- | --- |
| 字节 | 缓存 8,640 × 64 B = 552,960 B；累加器同大小 |
| 访问 | 每行一个 lane，顺序；写入侧 `cache_store` 用 `atomicAdd` / `atomicMax`，每行每帧 ≤ 256 个样本 |
| dispatch | 每帧 1 个 |

### 屏幕端与 capture（P1，不在 P2 内改）

每帧 13 个屏幕 pass + 1 个 capture，与材质数、光源数无关；radiance history 为内部分辨率一半的 `rgba16float`。计时见性能基线 2.2l / 2.2m。

### cook

Sponza：离线 16 线程装配 SDF 约 23.5 s、段压缩后 2.22 MiB（性能基线 2.2p / 2.2q）；单线程 wasm 31.6 s、解码态 25.5 MiB（2.2r）。Pine 待测。

### 每帧 dispatch 合计

合成 1（有脏行时）+ 缓存解析 1 + 屏幕 13 + capture 1 = 16，与 `GiRenderer.cost.frameDispatches` 一致。

## 来源

| 来源 / revision / license | 源阶段 → 本地阶段 | 性质 |
| --- | --- | --- |
| AMD FidelityFX SDK v1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` · MIT：Brixelizer、Brixelizer GI（`.local/ref/FidelityFX-SDK` 稀疏 checkout） | 8³ brick、r8 无符号距离、级联 → `GiSdfWorld` 图集与 clipmap；按区域失效重建 → `GiSdfClipmapPlan` 行签名；逐级联 sphere tracing、只升不降 → `gi_world_trace_level`；GI 缓存只由上一帧画面填充（`EmitPrimaryRayRadiance` 读 `SamplePrevLitOutput`）→ `world_resolve` 命中光照。**不同**：Brixelizer 运行时从三角形建 brick，本地离线 cook；Brixelizer 用稀疏 brick + 间接，本地密集存储；无对应的距离传播 pass | 参考架构 · 本地集成（未移植代码） |
| UE5 Lumen 公开文档（Mesh Distance Field、Global Distance Field、Screen Probe Gather） | 网格 DF 离线、全局 DF 合成 → cook + compose；屏幕追踪读上一帧场景颜色 → `hit_resolve` | 参考（仅文档） |
| SamG-Coder/solstice `7f12a9e7e22088c67099092ba39b46b3bca509d1` · MIT（`engine/src/shaders/gi/gi_voxel-LICENSE.txt`） | `screen_trace.wgsl` → `gi_screen_trace`；`probe_common` / `probe_project` / `probe_integrate` → probe SH9 投影与积分；`math.wgsl` PCG → `GiV3Abi::gi_pcg`。`voxelize.wgsl` / `voxel_light.wgsl` 的移植随体素链在 P2-3 删除 | 忠实移植（屏幕端数学） |
| AMD GI-1.0（Boisse et al., 2022，论文） | 重投影 probe 网格与 probe 侧缓存 → `probe_reproject`、W8 侧缓存 | 参考（无代码移植） |
| Godot SDFGI（MIT）、NVIDIA SHaRC、Capsaicin 哈希网格 | P3 候选参考，本文不展开 | — |

来源账本行见 [Renderer 来源账本](../porting/renderer.md)。采用声明需要 GPU oracle 与真实生产 GPU 生产者到消费者的证据；P2-3 的这两项都还没跑，所以 Brixelizer 一行只标参考架构。

## 删除边界

P2-3 一次删除（`8eb04322`）：`gi_voxel_build.ts`、`gi_world_residency.ts`、`GiVoxelWorld`、`GiWorldSource`、`GiWorldResidency`、`GiSourceCatalog`、`GiV3Capacity`、`NativeGiMaterial`、`WorldRayMaterial`，`GpuNativeMaterialScene` 的 GI 材质目录与事务，世界光照的 schedule / direct / gather / publish，`gi_trace` 的占用 DDA 与前缀 popcount，以及 oracle `gi-v3-voxel`、`gi-v3-lighting`、`gi-v3-sponza`。没有 A/B bridge 或 fallback。保留并按新表示重写的 oracle：`gi-v3-world`、`gi-v3-trace`、`gi-screen-equivalence`（参考快照重新冻结）、`gi-sdf-world`。

屏幕端为体素误差加的补丁（W1、R3、W8 侧缓存、V1 / V2）P2 不动，留给 P4。

## 最小验证证据

- 模块检查：`npm run check:quick`、`npm run test:node`（对照已知失败清单）。
- GPU oracle：`gi-sdf-world`（图集逐 texel、表逐字节）、`gi-v3-world`（合成距离无高估，含各向异性摆放；空旷处至少读到一半距离）、`gi-v3-trace`、`gi-screen-equivalence`（世界端射线合计 ≥ 0.1、其中重投影命中 ≥ 0.02）。
- P2 闭合：同机同会话先跑 `cc0186c4` 作基线再跑 P2，Sponza 一次加载 + Bistro 走动。口径：世界端 GPU 时间 ≤ 0.5 ms、世界续追约 0.8 ms、天空项不比 P1 差、Bistro 无整份重建卡顿；太阳项下降不算回归。

## WebGPU 约束

- 不对存储纹理做原子，也没有 64 位原子：合成一体素一写者；缓存累加用 32 位原子加相对定点。
- `r8unorm` 存储写入不在核心规范：图集只上传。`r32float` 不可过滤：距离场用存储缓冲 + 手动三线性。
- 合成 pass 8 个存储缓冲（WebGPU 默认上限）；图集尺寸受 `maxTextureDimension3D` 检查。
