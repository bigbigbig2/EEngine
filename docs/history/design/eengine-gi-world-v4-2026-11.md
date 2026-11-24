---
id: eengine-gi-world-v4-2026-11
state: history
verifies:
  files:
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiWorldSource.ts
    - engine/src/render/gi/v3/GiWorldResidency.ts
    - engine/src/render/gi/v3/GiWorldResidencyPlan.ts
    - engine/src/shaders/gi_world_residency.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/render/gi/v3/GiV3Abi.ts
    - engine/src/render/gi/v3/GiV3Settings.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/gi_world_lighting.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/render/FrameCoordinator.ts
---

# GI 世界端 V4：GPU 常驻的 brick 世界与辐射度缓存（设计，2026-11-22）

> 已停止（2026-11-23），只作历史记录：世界端改按 [GI 改造方案](../../design/eengine-gi-rework-2026-11.md) 重做（P2 起换成离线 cook 的稀疏 SDF），本文不再作为执行依据。

本文是设计依据，尚未实施。基线是 `732f650d` 加未提交的 Bistro 默认值改动。写本文时没有运行新的测试；实测数字只引用量级，原始数字在[性能基线](../../performance/README.md)的 2.2f（Sponza 走动）、2.2i（降内部分辨率）、2.2j（Bistro 开 GI）三节。执行时另开工作线，状态和验证历史写在工作线里，不回写本文。

## 1. 为什么重做

方案 S 在 Sponza 上验证过：屏幕 probe、重投影、侧缓存、时域与重建这套屏幕端是可用的（见 [GI W7](../workstreams/gi-w7.md)）。换到 Bistro 这种室外大场景后，世界端同时暴露两个问题：

| 现象 | 量级（2.2j） | 直接原因（读代码） |
| --- | --- | --- |
| 走动卡成幻灯片 | 走动出帧约 12 FPS（关 GI 约 64 FPS）；10 s 内约 40 次世界重建，每次 100–160 ms | 视野窗口一动，就在 CPU 上整份重建目录（见第 2 节） |
| 阴影又黑又红 | 同为固定曝光，阴影区亮度只有关 GI 时的 1/2 到 1/4，缺少天空光 | 射线走到"未知"区域就不算天空，改用已知射线平均值；没有远处光照缓存 |

Sponza 上同样存在，只是被室内场景掩盖了：
- 走动时每次重建 30–55 ms（2.2f）；
- 闭合测试里天空项只有参考的 0.33–0.44；
- 体素看到的天空只有网格的 0.74。

这两类问题都出在世界端"怎么组织、怎么更新、命中点的光从哪来"这一层，继续修补只能一处处绕开，所以重做世界端。屏幕端保留。

## 2. 现状：一次相机移动触发了什么

按代码路径（`GiRenderer.schedule` → `pump` → `prepareWorld` → `GiWorld.prepare`）：

1. **触发**：相机移动超过 `baseVoxelSize * 2`（0.4 m）就启动一次 pump；同一时刻只有一个 pump 在跑。
2. **CPU 求需求**：`GiWorldDemand.capture` 按 5 层 × 12³ 的窗口算出 brick 列表，窗口变了 `demand.version` 就变。
3. **重新采集场景**（`version` 一变就走这条分支）：
   - 新建 `GeometryQueryInstanceSnapshot`；
   - 每个几何产品各建一个全资产大小的空 cut，再 `GeometryQueryWorkingSet.create`；
   - 在 GPU 上跑一次几何查询，结果经 `ring.poll` **回读到 CPU**（`consumeCompleted`）。
4. **CPU 组装 cut**：逐页检查 `queryPagesAvailable`，按 cluster 拼 `readySignature`（`clusters.join(",")`）。
5. **整份重建目录**：只要满足 `currentViews !== viewRevision` 就重建，`GiBrickPoolSnapshot.create` 生成一份新的不可变 generation：目录、引用表、缺失覆盖，再上传。
6. **GPU 体素化**：`GiVoxelWorld` 的 build 系列 pass（`build_coverage`、`build_resolve`、`build_publish` 等）只建新增或变脏的 brick，每批 64 个（`pendingBrickCapacity`）。
7. **每帧**：世界光照 4 个 pass（schedule、direct、gather、publish），屏幕端 13 个 pass。

几点关键事实：

- **持久世界存储本身是对的**，问题不在这里。`GI_WORLD_STORE_ABI` 已经是：
  - 环形寻址的查找表（每个 ring 下标一个 vec4u）；
  - 每个物理槽 160 个 u32：头 16、8³ 占据位 16、r8 距离 128；
  - 紧凑的体素记录：反照率、自发光、法线、样本统计，以及 3 或 6 个朝向的入射辐照度。
  
  体素化也已经在 GPU 上做。
- **慢在第 2–5 步**：这几步全在主线程，而且规模随场景和窗口大小增长，与"这次新进入了多少 brick"无关。2.2j 里 view 和 source 两种重建原因的计数完全相等，说明场景本身没变，只是窗口动了。
- **"未知"有四个来源**，追踪时都返回 `GI_LOOKUP_UNKNOWN`：
  - 还没建好的行（row state 0）；
  - 物理池放不下被拒绝的行（row state 4）；
  - 两个 View 窗口在同一个 ring 槽位冲突（`GI_LOOKUP_COLLISION`）；
  - 追踪步数用完。
  
  其中"池子放不下"和"窗口冲突"不是暂时状态。物理池固定 4096 个 brick，而 5 层逻辑格合计 8640 个。Bistro 能不能装下还没测（第 9 节阶段 0 要测）。
- **命中点的光**：只来自体素自身的 3 个朝向辐照度。射线状态为"未知"时，`world_resolve` 记为 `worldUnknown`，project 阶段把它替换成本 probe 已知射线的平均值，而且不计入天空可见度。
- **合成**：`native_environment` 里 GI 有效就整个替换漫反射 IBL，没有中间状态。

## 3. 参考实现怎么做

| | 世界更新 | 射线没打到东西 | 命中点的光 |
| --- | --- | --- | --- |
| [AMD GI-1.0](https://ar5iv.labs.arxiv.org/html/2310.19855) | 世界缓存是空间哈希，遍历到哪建到哪 | 当作打到天空，取环境光 | 哈希单元里的出射辐射度 |
| [Brixelizer](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer/) / [Brixelizer GI](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/) | 中心移动只改偏移，只重建新进入的区域；按任务先粗剔除再按三角形派发；静态和动态 cascade 分开 | 读环境贴图 | 每个 brick 一个辐射度缓存；屏幕 probe 投到二阶球谐，存进 brick |
| [Lumen（软件光追）](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine) | 所有更新限流，跟不上就晚一点出现，不卡帧 | 超出追踪距离当作天空，接受封闭空间漏光 | 表面缓存（离线 card）；远处另有世界辐射度缓存 |
| [Godot SDFGI → HDDAGI](https://github.com/godotengine/godot/pull/86267) | SDFGI 每动一点就整个 cascade 重算，帧率大跌；HDDAGI 改成局部更新，不再受相机运动影响 | 当作天空 | 体素 |

共同点有三条，本设计全部照做：
- 世界表示**永远完整**，至少粗层完整；
- 更新**只做新增部分，在 GPU 上按预算进行**；
- 没打到东西**就是天空**。

## 4. 目标、预算与非目标

**目标**（设备 GTX 1650 Ti，0.75 内部分辨率，输出 1080p）：

| 项 | 目标 |
| --- | --- |
| 走动（Sponza 回廊 1.4 m/s、Bistro 街道 3 m/s） | 出帧 ≥ 关 GI 时的 85%；10 s 内主线程间隔超过 50 ms 的次数为 0 |
| GI 每帧 GPU（静止） | ≤ 3.0 ms（屏幕端约 1.8 + 世界端约 1.2）；走动时世界更新均摊 ≤ 0.5 ms |
| 主线程 | 每帧只写 uniform 和改动实例列表，≤ 0.3 ms；不 await，不回读 |
| 天空项（Sponza 三个参考机位，CPU 路径追踪参考） | ≥ 参考的 0.8 |
| Bistro 阴影亮度 | 和 Bistro 参考图相差 ±30% 以内 |
| 显存 | 世界端合计 ≤ 160 MiB（现在 `maxWorldBytes` 上限 256 MiB） |

**非目标**：
- 镜面级的屏幕外反射；
- 命中点的精确材质；
- 20 cm 以下的细节（交给屏幕追踪和 XeGTAO）；
- 硬件光追（WebGPU 目前没有接口）。

这些留给第 10 节的可选升级。

## 5. 保留、删除与新增

**保留**：
- 屏幕端全部：`GiScreen` 的 13 个 pass、`NearestDepthPyramid`、FrameProgram 的 `indirect-diffuse` 接入；
- 世界存储的槽位布局和体素记录（`GI_WORLD_STORE_ABI`）；
- 体素化 kernel（`gi_voxel_build.ts` 的 coverage 和 resolve）；
- 世界光照 4 个 pass 的框架（`GiWorldLighting`）。

**删除**（按 AGENTS 规则一次性切换，不保留旧 owner 适配层）：
- `GiWorldDemand` 的 CPU brick 列表；
- `GiBrickPoolSnapshot` 的不可变 generation，以及每次视野变化时重新采集场景的整条路径（`GiWorld.prepare` 的新采集分支、`readySignature`、CPU 逐页检查）；
- 几何查询结果回读到 CPU（`consumeCompleted` 路径）；
- 追踪结果里的"未知"状态和 project 阶段的"已知射线平均值顶替"；
- 多 View 共用一个 ring 时的冲突状态。

**新增**：第 6 节的 5 个部件。

## 6. 目标架构

### 6.1 GPU 常驻表（替代 M1 目录）

- **每层一个 clipmap 原点**（brick 坐标），放在 uniform 里，CPU 只写这个值。窗口仍是 12³，环形寻址，沿用现在的 `gi_world_wrap` 和 `gi_world_lookup`。
- **brick 状态**只有 4 种：`outside`（窗口外）、`empty`（确认为空）、`surface`（已建好）、`pending`（已在窗口内但还没建好）。
- **滚动**：原点变化时，`residency_scroll` pass 把新进入的那一片（每层每轴最多 12² 个）标成 `pending`，同时释放离开窗口的槽位。其余 brick 的槽位和内容原样保留。
- **最粗一层**（level 4，体素 3.2 m，窗口约 307 m）**常驻**：它的物理槽在启动时预留，一层建完才允许追踪用它（初次加载时可以接受一段等待）。由此任何射线最后都会落在 `surface`、`empty` 或 `outside` 三种之一。
- **多个 View**：每个世界只有一组 clipmap，跟随主 View；其他 View 只读不驱动。冲突状态随之消失（`GiRenderer` 里现在是一个 View 一个 `ViewState`）。

### 6.2 GPU 上的几何来源绑定

> 阶段 1 的做法与下面不同（2026-11-22，读代码后定）：现在的查询域是所有 brick 包围盒的并集，而 L4 窗口包含所有细层窗口，来源 cut 实际只取决于 L4 窗口和场景内容。所以阶段 1 改为来源按 L4 窗口采集（只在 L4 原点、实例、Product 内容、材质或就绪页变化时重建，CPU 页检查随之只做一次），M1 的 count / scatter 只对 `pending` 行分批运行，不做每批 GPU 几何查询，也不在 GPU 上读页表。下面的原方案在来源 cut 撑不住更大场景时再启用。拆分见[工作线](../workstreams/gi-world-v4.md)。

- **`pending` brick 进入建造队列**，按"层级从粗到细、再按到相机的距离"排序，排序用计数排序，在 GPU 上做。
- **粗剔除**：建造队列里的 brick 和实例包围盒求交，再和常驻 cluster 的包围盒求交。直接复用 `GeometryQueryWorkingSet` 已有的 GPU 查询，查询范围从"整个窗口"改成"本批 brick"，结果直接写成每个 brick 的 cluster 引用列表（间接派发参数），**不回读**。
- **页不在内存**：cluster 所在页还没常驻时，这个 brick 保持 `pending`，等下一批再试。这个检查在 GPU 上读虚拟几何的页表完成，不在 CPU 上逐页查。
- **静态和动态分开**：Bistro、Sponza 全是静态几何，只会因为窗口移动而失效。动态实例每帧单独提交一个小列表，只标记它前后两帧包围盒覆盖的 brick 为 `pending`，对应 Brixelizer 的失效任务。
- **每帧建造预算**：固定 64 个 brick，沿用 `pendingBrickCapacity`，走动时可以升到 128。跟不上时就让光照晚一点出现，不阻塞出帧。
  > 验收后改（2026-11-23）：Sponza 上一个 L0 brick 有 75–300 个 cluster 引用，一批 64 个 brick 在一帧里要 17–20 ms GPU。现在一批跨帧建造：每帧每个 brick 只覆盖 16 个引用（`buildWindowReferences`），一批的引用总数不超过 2048（`buildReferenceBudget`），最后一帧再分配、取材质、发布；在途期间 residency 不选新批，这些 brick 按 `pending` 退到粗一层。

### 6.3 物理池与淘汰

- **按层预留**：level 4 和 level 3 预留固定槽数，其余各层按需从公共池分配。
- **池满时**按"细层优先淘汰、同层按距离"把最远的 `surface` brick 降回 `pending`。降回 `pending` 的 brick 在追踪时会退到粗一层，所以池子装不下只影响细节，不会让射线变成"不知道"。
- **池大小**：阶段 0 实测 Bistro 静止时需要 2609–2752 个物理槽，没有容量拒绝（性能基线 2.2k），4096 够用，暂不扩大。物理槽按层预留时，L4 约 90、L3 约 320，其余三层共用。

### 6.4 brick 辐射度缓存

> 阶段 2 实施（2026-11-23）：缓存项按 ring 行存（5 × 12³ = 8640 项，空 brick 也有），不按物理槽；两路写入都写当帧的累加区（按行的相对定点：刻度为上一采样帧峰值的 2 倍，物理单位下的小辐射度也不丢精度；每行每帧至多 256 个样本），存储为 f32，下一帧的 `schedule` 合并成时域平均（按已合并帧数，下限 1/16，光照事件时至少 0.5），行换 brick 时清零。

- **每个 `surface` 和 `empty` brick 各存一个缓存项**，格式为 RGB 的 L1 球谐（12 个 f16）加天空可见度（1 个 f16），共 32 B。8192 个 brick 合计 256 KiB。
- **写入**：
  - 世界光照的 gather pass 把每个被调度体素收集到的入射光，累加到它所在 brick；
  - 屏幕端 `project` 把 probe 的辐照度和天空可见度回写到 probe 所在的 brick，按 Brixelizer GI 的做法把屏幕 probe 投到 brick 上的球谐；
  - 两路写入做时域指数平均，权重按样本数。
- **读取**：
  - 射线打中体素时，仍读体素朝向辐照度（近处细节）；
  - 射线步数用完时，读终点所在 brick 的缓存（替代现在"取最近表面颜色"）；
  - 粗层退化和远处光照都从这里取。
- **天空可见度**同时给合成用（第 6.5 节）。

### 6.5 追踪语义与合成

射线结果只剩 4 类，不再有"未知"：

| 结果 | 条件 | 返回 |
| --- | --- | --- |
| hit | 打中体素 | 体素出射辐射度（现在的 `gi_world_voxel_outgoing`） |
| sky | 走出最粗层窗口，或在 `empty` / `outside` 里走到最大距离 | `gi_environment`（天空） |
| cached | 步数用完 | 终点 brick 的辐射度缓存；天空部分按缓存里的天空可见度计入天空可见度 |
| coarse | 当前层的 brick 是 `pending` | 退到粗一层继续追；最粗一层常驻，所以最终一定落到前三类之一 |

- **project 阶段**删除"已知射线平均值顶替"，天空可见度按所有射线统计。
- **合成**（`native_environment`）：GI 结果和"漫反射 IBL × brick 天空可见度"之间，按 probe 置信度（GI 可见度纹理的 a 通道）混合，不再二选一。
- **Sponza 走廊漏光**：W7 P0-1 当时把"未知"改成不当天空，是为了解决建造期间 Sponza 走廊漏天空光的问题。新语义下，没建好的 brick 走"coarse"这一类，退到粗一层仍能挡住天空，所以那个问题不会回来。验收时专门检查这一点。

### 6.6 体素过度遮挡（阶段 2，阶段 0 后加入）

> 阶段 2 实施（2026-11-23）：现有 r8 距离已是精确的欧氏盒距离，细结构变胖来自"进入占据格子即命中"，所以"brick 内真距离场"改为**平面体素**：格子里的三角形只有一个主朝向时，存赢家三角形的平面（8 位偏移），射线只在穿过平面时命中，覆盖率 = 格子内三角形面积 / 平面截面积；其余格子仍是盒子，覆盖率 = 2 × 面积。覆盖率再乘 MASK 的 alpha 比例。每层独立体素化，粗层直接按自己的几何算，不从细层汇总。

阶段 0 在 Bistro 上测到：静止时"未知"射线已经接近 0，但打中世界体素的射线占 57–90%，看到天空的只有 0.8–36%，而且体素自身的辐射度明显偏红（街道机位 R/B 约 3.6），说明体素自己的入射光里也缺天空（性能基线 2.2k）。所以天空光丢失的主因是体素挡住了本该看到天空的射线，"未知"是次因。阶段 2 因此同时做：

- **按覆盖率透光**：体素记录里已经有 8 位覆盖率（`gi_albedo_pack` 的 a 通道），追踪时按覆盖率随机判定是否挡住（接到现有的 `gi_world_voxel_blocks(voxel, seed)`），粗层体素由细层覆盖率汇总，不再当成实心。
- **brick 内真距离场**：槽位里的 r8 距离改成到最近表面的距离，减少步数，也让细结构不再变胖。
- **世界光照的 gather 同样适用**：体素自身收集入射光时用同一套追踪，天空项因此一起恢复。
- **验收补充**：Bistro 用仰视机位（参照 `sky-check.mjs` 的做法）比较体素与深度缓冲的天空可见度，目标 ≥ 0.9；阶段 0 的水平机位里天空像素太少（每个机位 0–4 条），量不出来。

### 6.7 反射（阶段 3）

SSSR 没打中时，退到世界追踪读 brick 缓存，得到模糊的屏幕外反射。只对粗糙度超过阈值的表面开启，SSSR 开销不增加。

## 7. 每帧流程与 GPU 预算（0.75 档，推算）

| 阶段 | pass | 说明 | 预算 ms |
| --- | --- | --- | ---: |
| 世界：常驻 | `residency_scroll`、`build_queue` | 只在原点变化时有工作 | 0.05 |
| 世界：来源绑定 | 几何查询（每批 brick）、引用压缩 | 只在有 `pending` 时运行 | 0.15（均摊） |
| 世界：体素化 | 现有 build 系列 | 每帧 ≤ 64–128 个 brick | 0.3（均摊）；实测 Sponza 走动约 3 ms/帧（覆盖率 1.7、材质 0.9、residency 0.5，p50），见工作线 |
| 世界：光照 | schedule、direct、gather、publish | 现有 4 个 pass，gather 顺带写 brick 缓存 | 0.4 |
| 世界：缓存 | `cache_resolve` | 时域平均和球谐归一化 | 0.1 |
| 屏幕端 | 现有 13 个 pass | 不变；0.75 档实测 GI 合计约 2.4 ms（2.2i，含世界光照） | 1.8 |
| **合计** | | | **≈ 2.8** |

CPU 每帧只做三件事：写各层原点、主 View 的相机参数，以及动态实例列表。GI 的 GPU 命令并进当帧的命令编码，不再单独提交一个准备事务（`FrameCoordinator.enqueueTransaction`），也就不会再占掉出帧。

## 8. 数据与显存（推算）

| 资源 | 大小 |
| --- | --- |
| 查找表（5 层 × 1728 个 ring × 16 B） | 135 KiB |
| 物理槽（8192 × 640 B） | 5 MiB |
| 体素记录（262144 × 9 个 u32，3 个朝向） | 9 MiB |
| brick 辐射度缓存（8640 行 × 64 B，f32）和当帧累加区（× 64 B） | 540 KiB + 540 KiB |
| 建造队列和引用列表（`sourceReferenceCapacity` 524288 × 16 B） | 8 MiB |
| 屏幕端（现状不变） | 现状 |

世界端合计约 25 MiB，远低于现在的 `maxWorldBytes`。

## 9. 分阶段实施与验收

浏览器验收只在世界端重构（阶段 1、2）全部完成后按 [VALIDATION](../../VALIDATION.md) 做一次：中途世界端还不是最终形态，测出来的走动帧率和阴影亮度没有参考价值。阶段 1、2 各自只做模块级检查（check:quick、test:node、合同测试、WGSL 离线校验，GPU oracle 只确认着色器能编译）。阶段 1 一个改动完成，同时切换生产 ownership、删除旧路径。

| 阶段 | 内容 | 检查 |
| --- | --- | --- |
| 0 | **指标和诊断**：Bistro 的 CPU 路径追踪参考图（复用 `sponza-reference.mjs` 的做法）；各层 `surface` 数、池拒绝数、四类"未知"各自的占比（现有 `gi-unknown-rays` 计数加分类）；Bistro 走动脚本固化成 lab | 指标脚本能跑；得到 Bistro 的池需求，据此定第 6.3 节的池大小 |
| 1 | **GPU 常驻和局部更新**：第 6.1–6.3 节；删除 M1 目录、CPU 采集和回读 | 模块级检查 |
| 2 | **追踪语义、brick 缓存、合成混合、过度遮挡**：第 6.4–6.6 节 | 模块级检查 |
| 验收（1、2 完成后一次） | 浏览器实测 | Bistro、Sponza 走动达到第 4 节的出帧和主线程目标；Sponza 天空项 ≥ 0.8；Bistro 阴影亮度 ±30%；Sponza 走廊没有漏天空光（闭合的静态 D、闪烁指标不倒退） |
| 3 | **SSSR 退到世界追踪**：第 6.7 节 | 光滑地面能看到屏幕外的模糊反射，SSSR 开销不增加 |

工作量估算（推算）：阶段 0 约 1 天，阶段 1 约 1.5–2 周，阶段 2 约 1–1.5 周，阶段 3 约 1 周。

## 9b. 第一次验收后的返工：世界端几何表示（2026-11-23，待评审）

### 9b.1 验收结果和已证实的原因

阶段 1、2 后 Sponza 的第三次闭合（`2026-11-23T00-32-21.370Z-v4-feedback`）：

| 项 | 结果 | 目标 |
| --- | --- | --- |
| 走动长帧（每 10 s） | 9 / 8 | 达标（V4 前 14 / 25） |
| 走动出帧，GI 开 / 关 | 0.70 / 0.69 | ≥ 0.85 |
| 静止 GI | 3.85 ms | ≤ 4.5，但比阶段 2 前慢 0.44 ms |
| 参考亮度（总） | 1.19 / 0.95 / 1.11 | 0.8–1.25 |
| 太阳项 / 天空项 | 1.3–1.6 / 0.48–0.70 | 0.6–1.6 / ≥ 0.8 |

原因由 M1–M6、K1 证实（工作线"原因定位"一节）：

1. **走动慢**：世界体素按最细几何建造。GI 源采集写的是 `errorFraction: 0`，而 `GeometryQueryCut` 不论误差多大都强制细化到最细层（代码注释："没有粗层覆盖证明，误差不允许替代精确表面"），调参数无效。5 层都用这套几何，每层各建一遍；Sponza 最密的 L0 brick 引用约 300 个 cluster。走动时世界端建造约 3 ms/帧，按出帧换算，要到 0.85 需要压到 1 ms 左右。
2. **直接天空只有 0.5–0.7**：真实网格上能看到天空的 probe 射线里，32–52% 被网格上不存在的世界体素挡住（丢失的天空能量 92–99% 是"打中了体素"），主要是朝上的射线，不是近地平线。之后的历史、滤波、重建只再丢 5–10%。
3. **太阳项偏高、天空反弹偏低**：体素"变亮要连续两次确认"压低了体素能量，去掉后天空反弹 0.59 → 1.14、太阳多次反弹 0.69 → 4.10；屏幕 probe 滤波的 Karis 权重压着太阳一次反弹（1.66 → 1.98）。两处补偿互相抵消，才让总亮度"看起来"在范围内。体素的太阳阴影取粗页有少量漏光（天花板太阳 1.57 → 1.21），不是主因。

**推断（未单独验证，用 9b.5 的验收判定）**：太阳偏高和天空偏低是同一个原因的两面。闭合盒能量测试（`gi-v3-lighting`）是 1.92 / 2.0，体素传输本身不偏亮。但在 Sponza，挡住天空的体素多半是被太阳照亮的屋顶、檐口和栏杆上表面：本该看到天空的射线读到的是这些体素的出射辐射度，天空能量就换成了太阳反弹；体素自己收集入射光时也被同样多挡，多次反弹因此累积偏高。所以先修几何，再拿掉两处补偿，顺序不能反。

### 9b.2 单元 A：每层按体素尺寸取 LOD（性能为主，也减少粗层的挡光）

**现状**：每个 Product 只采一次 cut（L4 窗口、误差 0），5 层共用一个 catalog。虚拟几何的 cook 产物本来就有 LOD DAG：每个 group 都有 LOD 级别、误差（`groups + 28`）和包围盒，recipe 里有 `certifiedCoverage`（meshoptimizer clod 的覆盖误差界）。只是查询 cut 不使用这些信息。

**改动**：
- **查询 cut 支持按误差取粗 cluster**：`GeometryQueryCut` 增加一种 profile。cluster 的误差上界（cook 时的 certified coverage error）不超过需求的 `maximumError` 时，允许用粗 cluster 代替细 cluster。现有"无覆盖证明，一律最细"的 profile 保留给要精确表面的消费者（ray query 的精确命中）。certified coverage error 是 cook 时算出的保守上界（简化面到原表面的 Hausdorff 距离上界），这就是查询 cut 缺的那份"覆盖证明"。
- **GI 每层一个 cut**：每层 `maximumError = α·h_k`，α 初值 0.5（半个体素，体素化本身的量化误差也是这个量级）。每个 cut 的查询域仍是 L4 窗口，所以采集触发条件不变，仍然只在 L4 原点、实例、Product、材质变化时重采，阶段 1 的性质保持不变。
- **catalog 和 residency 按层**：catalog 改成 5 段（每层一段），`residency_count` / `scatter` 只扫自己那层的段；体素构建按 brick 的层取 cluster。
- **分配对象**：现在 count 和 scatter 都由一个 lane 串行扫完所有实例的所有 cluster。粗层 cut 小了以后这部分自然变少，这次不改算法；如果实测仍是瓶颈，再改成按 cluster 分配到 brick（一次 GPU pass），作为 A 的后续。

**预估（推算）**：L0（h = 0.2 m，误差 0.1 m）比现在略省；L1–L4 每升一层误差翻倍，按 clod 每级三角形减半、每级误差约翻倍估算，引用和三角形量依次约为细层的 1/2、1/4、1/8、1/16。走动时建造总量从"约 5 × L0"降到"约 2 × L0"，世界端建造 3 → 约 1.2 ms/帧；粗层由大三角形构成，平面体素比例上升，挡光同时减少。

**风险**：
- certified coverage error 是否足够保守：简化开洞会漏光。clod 锁定开放边界，闭合墙不会被简化出洞；验收时专门看走廊漏光。
- MASK 材质（植物、帷幔）在粗层的覆盖率：简化后 UV 与原来不同，覆盖率按粗三角形采样。
- 每层 cut 的页常驻：粗 cut 的页更少，但要和 L0 cut 同时常驻，显存略增，按 8 节的预算记录。

### 9b.3 单元 B：命中判定与粗层体素的透光

A 做完后用 9b.5 的同一套审计看剩下的过度遮挡，再决定 B 做到哪一步。这里先定候选，按优先级排：

- **B1 步数用完后只退一层**：`gi_world_trace_continued` 现在一次退两层（体素放大 4 倍）。被误挡的射线绝大多数是"打中体素"，不是"步数用完"，但退两层后可能马上在更粗的层打中。改成退一层的代价是步数稍多，在 A 之后评估。
- **B2 盒体素的覆盖率**：现在多朝向的格子按"2 × 面积"算，覆盖率很快到 1，粗层的檐口、栏杆、柱头因此近乎实心。改为子格占据：每个体素多存 8 位，记录 2×2×2 子格是否被三角形覆盖；射线按经过的子格判定，覆盖率只在被占的子格里生效。体素记录增加 1 个字（性能档 40 → 44 B）。
- **B3 体素出射只取前半球**：被误挡的射线读到体素的出射辐射度。对挡光体素，按"射线从体素背面进入还是从正面进入"区分，是现有规则的延伸，验收时一并看。

### 9b.4 单元 C：拿掉补偿，恢复能量

在 A、B 之后做，不提前：
- 去掉体素"变亮要连续两次确认"（W7 W1），改成对称的变化检测（只保留 3σ 噪声带）。W7 当时的问题是每次更新只有 2 条射线，向上的长尾使它偏亮；如果多次反弹偏高的根因确实是遮挡，这个长尾也会随之变小。
- 去掉屏幕 probe 空间滤波的 Karis 权重（W7 F1），或者把它限制在只对"单帧亮度超过邻域 8 倍"的 probe 生效，作为萤火虫保护。
- 合成场景检查：`gi-v3-lighting` 的闭合盒仍应在 2.0 ±5%；`gi-arcade`（arcade 合成场景对路径追踪参考）不倒退。

### 9b.5 验收（A、B、C 各做一次，单元完成时）

- **每个单元**：check:quick、test:node、相关 GPU oracle、一次 Sponza 闭合，以及一次 `sky-trace-audit.mjs`（输出逐阶段天空能量和被误挡射线的比例，加上挡住它们的层级和体素类型，这一项在 A 实施时加进审计）。中途不单独跑测量。
- **A 完成时**：走动 GI 开 / 关 ≥ 0.80，世界端建造 ≤ 1.5 ms/帧（p50）；画质不倒退（天空项不低于现在，走廊不漏光）。
- **B 完成时**：被误挡的天空能量 ≤ 15%（现在 32–52%），天空项 ≥ 0.75。
- **C 完成时**：天空项 ≥ 0.8，太阳项 0.8–1.3，参考亮度 0.8–1.25；走动 GI 开 / 关 ≥ 0.85，静止 GI ≤ 3.4 ms。
- 三个单元都完成后跑 Bistro 走动和阴影对比（原阶段 1、2 验收里的 Bistro 部分）。

**工作量（推算）**：A 约 3–4 天（VG 查询 cut 的新 profile 和每层 catalog 是主体），B 约 2–3 天，C 约 1 天。

## 10. 以后的升级（不在本次范围）

- （brick 内真距离场已按阶段 0 的结果提前到阶段 2，见第 6.6 节。）
- **表面缓存**：按虚拟几何的 cluster 生成 card 或 surfel，在命中点读带材质的表面光照。这一层是 Lumen 软件光追画质的主要来源，可以叠加在第 6 节之上，世界端不用推倒。

## 11. 风险与待验证

- **GPU 体素化在 Dawn 上的实际开销**：大量间接派发和原子操作，第 7 节的均摊值可能偏乐观，在阶段 1、2 完成后的验收里一并实测。
- **GPU 上的页常驻检查**：需要确认虚拟几何的页表能在 GI 的 bind group 里直接读，否则要在 `VirtualGeometryResidency` 上加一个只读视图。
- **最粗层常驻对冷启动的影响**：Bistro 冷加载到 GI ready 现在约 113 s（2.2j）。最粗层在什么时间点建完、要不要先用天空兜底，验收时测完再定。
- **多 View 只跟随主 View**：分屏或画中画场景下，次 View 的细节会变差，可以接受；如果以后需要，再给每个 View 一组 clipmap。
- **brick 缓存的时域响应**：光照突变（关灯、太阳快速移动）时，按样本数加权的平均可能偏慢，需要加光照事件触发的重置，复用 W8 的 `shadow.y` 光照事件。

## 12. 决策记录

- 2026-11-22：保留屏幕端，重做世界端的目录、更新和命中点光照；不改走离线距离场加表面缓存（在 1650 Ti 上开销超预算，而且要多一套离线生成管线），留作第 10 节的升级。
- 2026-11-22：追踪结果取消"未知"状态，最粗一层常驻，没打到东西就是天空，与 GI-1.0、Brixelizer、Lumen 一致。
- 2026-11-22：每个世界只有一组 clipmap，跟随主 View。
- 2026-11-22（阶段 0 后）：Bistro 物理池 4096 够用；天空光丢失的主因是体素过度遮挡，按覆盖率透光和 brick 内真距离场从第 10 节提前到阶段 2（第 6.6 节）。
- 2026-11-22（阶段 1 实施）：实例内容变化暂时让所有行重建，没有做 6.2 的按实例失效（静态场景只在加载时变化）；池满淘汰放在 GPU `residency_select`，每帧至多一批；世界就绪改为"最粗层没有 pending 行"，靠每 8 个批次帧一次的延迟状态回读判断，不做当帧控制。细节见[工作线](../workstreams/gi-world-v4.md)决策记录。
- 2026-11-23（第一次验收后）：原因定位证实走动慢是体素按最细几何建造（查询 cut 强制最细层），天空光少是世界体素过度遮挡，太阳偏高被两处补偿掩盖；返工按"几何表示"统一处理，分 A（每层 LOD）、B（命中与透光）、C（拿掉补偿）三个单元，见 9b 节（待评审）。
- 2026-11-23（阶段 2 实施）：brick 缓存按 ring 行存、定点累加、下一帧 `schedule` 合并；"真距离场"改为平面体素加几何覆盖率；合成按 probe 置信度混合（置信度 0 时 GI 占 0.5）。细节见[工作线](../workstreams/gi-world-v4.md)决策记录。
