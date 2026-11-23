---
id: design/eengine-gi-p2-sdf-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-gi-rework-2026-11.md
    - engine/tools/asset-core/include/eengine_asset/OegPackFormat.h
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/gi_screen.ts
    - validation/labs/gi-visual/p2-sdf-sizing.mjs
---

# GI P2 实施设计：离线 cook 的稀疏 SDF brick（草案，2026-11-23，待用户评审）

**依据**：[GI 改造方案](eengine-gi-rework-2026-11.md) 的 P2，路线按方案原文，不在这里重选：静态网格在 cook 阶段生成每个网格的稀疏 SDF brick，放进 OEGPACK；运行时只把实例变换后的 SDF 合成进 clipmap（min 合并），不再逐三角形体素化；追踪改成 sphere tracing；cook 产物、运行时合成、追踪一次切换，旧体素建造链整条删掉，不留桥。进度和决策在 [GI 改造工作线](../workstreams/gi-rework.md)，实测数字只记在[性能基线](../performance/README.md)（本文只写量级）。

本文状态：**草案**。第 3 节的两项决定按用户 2026-11-23 的要求先照推荐方案记录；第 11 节的问题定下来之前不动代码。

## 1. 要解决的问题（摘自方案第 2 节，不展开）

- 世界建造每帧 2.5–3 ms（GPU 上逐三角形体素化），走动时帧时间尖峰几乎都来自它；Bistro 换源时整份重建，卡顿 160–180 ms。
- 二值体素 DDA 加前缀 popcount 的追踪是最贵的单个 pass，射线分支发散严重。
- 盒体素挡天空、保守外壳漏光，靠覆盖率去猜。

## 2. 原理：为什么距离场可以离线算

### 2.1 SDF 是什么

距离场（distance field）在空间里每个点存一个数：这个点到最近表面的距离。表面上为 0，离表面越远越大。射线追踪时，站在某点读到距离 d，就知道以这一点为球心、半径 d 的球里没有任何表面，射线可以一次前进 d 而不会穿过东西，这就是 **sphere tracing**：

```text
t = 0
重复：
  d = 距离场(起点 + t × 方向)
  如果 d < ε：命中
  t += d
```

空旷处 d 大、步子大；靠近表面时 d 变小、步子变小。现在的二值体素只知道"这一格占没占"，只能一格一格走，每碰到占据格还要做一次前缀 popcount 查体素序号（方案第 2 节）。

**有符号还是无符号**：Brixelizer 存的是**无符号**距离（r8，`d < ε` 判命中），不要求网格封闭。Sponza 这类资产大量是开放的单面片，带符号距离（区分内外）对它们没有定义。本设计跟 Brixelizer，用无符号距离；薄墙不会被误判成实心，"厚度"由 ε 和 brixel 尺寸控制。

### 2.2 为什么可以离线

一个网格自身的形状不变，所以**在网格自己的局部坐标系里**，任意一点到这个网格表面的距离也永远不变。它只取决于网格本身，跟摆在哪里、摆几份、相机在哪都无关。这一部分可以在 cook 时算好，存进资产包：

- **cook 时**（离线，每个网格一次）：在网格局部空间里建一个稀疏网格，只在表面附近存 8³ 的 brick，每个 brixel 存一个 r8 距离。
- **运行时**（每个实例）：实例只有变换。一个世界空间点 p 到这个实例的距离 = 局部点 M⁻¹·p 处查到的距离 × 实例的缩放。多个实例的距离取最小值（min 合并），就得到整个世界的距离场。

这和 Lumen 的 Mesh Distance Field 加 Global Distance Field 是同一个思路：离线算每个网格的距离场，运行时合并成相机周围的 clipmap。Brixelizer 的不同在于它在运行时从三角形算距离（每帧有建造开销），只能参考它的数据组织（8³ brick、r8 图集、级联、按区域增量更新），不能参考它的建造方式。

### 2.3 和现在相比，运行时少做了什么

| 步骤 | 现在（V4 体素） | P2 之后 |
| --- | --- | --- |
| 找出 brick 里有哪些三角形 | GPU 上每帧做（coverage 串行遍历引用） | 离线做完 |
| 逐三角形算覆盖、子格占据、平面 | GPU 上每帧做（`scan_triangle` 三重循环） | 离线算成距离 |
| 运行时剩下的 | — | 每个 clipmap 体素查几个实例的 brick 取 min（一次纹理采样 + 一次比较） |

所以世界端的成本从"按三角形数算"变成"按新进入窗口的体素数和附近实例数算"，与网格精细度基本无关。

## 3. 两项决定（按推荐方案记录，待用户确认）

### 3.1 动态物体

- **刚体移动**：网格 SDF 不变，只有实例变换变了。实例移动时，把它前后两帧包围盒覆盖的 clipmap 区域标成脏，按新变换重新合成（对应 Brixelizer 的失效任务，但不需要从三角形重建）。
- **蒙皮**：不在 P2 范围。运行时几何产品本身不支持 SkinnedMesh（`SceneGeometryCanonicalizerV1.ts` 直接报错 "does not support SkinnedMesh yet"），现在的 GI 里也没有蒙皮物体。几何产品支持蒙皮后再定。
- 因此运行时没有任何"从三角形建距离场"的路径，旧体素建造链可以整条删掉，符合方案。

### 3.2 存储位置：OEGPACK 7 的 SDF 段

- `OegPackHeaderV5` 偏移 272、280 的 `reserved1[2]`（各 8 B，写包时要求为 0，`OegPackWriter.cpp`）改为 `sdfSectionOffset`、`sdfSectionBytes`。头部仍是 352 B，`static_assert` 和植被段（288 起）不动。规范形式同植被段：长度为 0 时偏移也为 0；非 0 时偏移 ≥ 352 且不越界。
- 植被工作线规定 OEGPACK 7 的所有段在 M1 一次定完，它的 M1-8 才真正写包。所以这个字段要在 M1-8 之前定下来，并在[植被实现设计](eengine-vegetation-implementation-2026-11.md)的文件头一节和[植被工作线](../workstreams/vegetation.md)的决策记录里各加一笔（经用户确认后改，本文不直接改植被文档）。
- SDF 段的内部布局见第 4.3 节。

## 4. cook 侧

### 4.1 在流水线里的位置

现有离线 cook（`engine/tools/cook-offline-scene.mjs` → C++ `asset-core`，`ParallelFor` 多线程）在写 OEGPACK 之前加一步"网格 SDF"：

```text
网格（cook 后的 cluster 几何，资产局部空间）
  → 表面附近的 brick 列表（每个 brick 8³ brixel，覆盖 7h，留 1 brixel 边框给三线性插值）
  → 每个 brick 的三角形桶（BVH 或网格桶）
  → 每个 brixel 的无符号点-三角形距离，量化到 r8（范围 [0, 4h]）
  → mip：h、2h、4h 三级，各自独立算（不从细级下采样，避免薄结构被抹掉）
  → 写 SDF 段（brick 表 + 压缩后的 brick 页）
```

- **按资产，不按实例**：同一个资产摆多少份都只算一次。这对 Pine Forest 这类重复度高的场景是关键（植被线里 1,824 棵组合树只有 17 个装配、124 个部件资产）。
- **体素尺寸**：最细一级 h = 0.1 m（世界 clipmap 最细一层 0.2 m 的一半），2h、4h 给粗层用；更粗的 clipmap 层（0.8–3.2 m）从 4h 级三线性采样。h 是资产局部单位下的世界尺寸，实例有缩放时运行时按缩放换算。
- **Web cooker**：运行时导入用的 Web cooker（wasm，同一份 C++）也要能产出 SDF，否则运行时导入的场景没有 GI 几何。见第 11 节。

### 4.2 MASK 材质（植物、帷幔）

只按几何算距离会把 alpha 镂空的卡片当成实心挡光（现在的体素用"几何覆盖率 × alpha"处理）。候选做法：cook 时对 MASK 三角形按 alpha 贴图在 brixel 分辨率上判定（包里已有 `exact-alpha` 数据），alpha < 0.5 的部分不贡献距离。植被的 alpha 卡片还牵涉植被线自己的体素层决定（D5，M1-9），在第 11 节一起定。

### 4.3 SDF 段布局（草案）

| 部分 | 内容 |
| --- | --- |
| 段头 | 版本、资产数、brick 总数、页数、h（m）、量化范围（4h） |
| 资产目录 | 每个资产：局部包围盒、三级 mip 的 brick 网格尺寸、brick 表起点和数量 |
| brick 表 | 每个 brick：mip 级、局部 brick 坐标（3 × u16）、所在页和页内序号 |
| brick 页 | 512 B / brick 的 r8 数据，按页 zstd 压缩，和几何页同一套页目录与流式加载 |

页目录、校验和、流式加载复用现有几何页的机制，不新增一套。

## 5. 运行时

### 5.1 GPU 资源

| 资源 | 格式 | 说明 |
| --- | --- | --- |
| 网格 SDF 图集 | 3D 纹理 `r8unorm`，可过滤 | 常驻资产的 brick，只通过 `writeTexture` 上传，不需要存储写入 |
| 资产 brick 查找表 | 存储缓冲 | 资产局部 brick 坐标 → 图集位置 |
| 世界 clipmap | 每层 96³（12³ 个 brick 的范围），5 层 | 合成后的世界距离；**密集存储，不再有 brick 间接寻址**（方案："没有间接寻址"） |
| 实例网格 | 存储缓冲 | clipmap 区域 → 与之相交的实例列表，供合成用 |

世界 clipmap 用密集存储：5 × 96³ 个体素。用 `r32float` 存储纹理约 18 MB，比现在的世界端预算小。`r32float` 在 WebGPU 核心规范里可以做存储纹理但不可过滤，追踪时手动三线性（8 次读取），或在 sphere tracing 里用最近点读取加安全系数。`r8unorm` 存储写入不在核心规范里（需要可选特性），所以图集只上传、不在着色器里写。

### 5.2 合成（替代整条建造链）

- **触发**：clipmap 原点滚动时新进入的那一片（每层每轴最多 8 个体素厚的板），以及实例移动、增删时它前后包围盒覆盖的区域。沿用现在的环形寻址和"每帧预算、跟不上就晚一点"的原则。
- **做法**：每个脏体素查实例网格得到附近实例，对每个实例做 `d = 图集采样(M⁻¹·p) × 缩放`，取 min 写回 clipmap。多个工作组写同一体素时用 32 位 `atomicMin`（距离转定点 u32），不需要 64 位原子。
- **空旷处**：网格 SDF 只在表面附近有 brick，离表面超过 4h 的地方没有值。合成后在脏区域内跑一遍有限步的距离传播（Brixelizer 的 eikonal pass、或 JFA），让空旷处也有较大的距离，sphere tracing 才能大步走。
- **不均匀缩放**：距离按最小的轴缩放取，保守（只会让步子变小，不会穿过表面）。

### 5.3 追踪

按 Brixelizer 的顺序：从射线起点所在的最细层开始，sphere tracing；走出该层窗口或距离超过该层的可靠范围时升到粗一层，只升不降；`d < ε` 判命中，ε 取 0.5 个该层体素。替换 `gi_trace.ts` 里的 `gi_world_trace_level` 和 `gi_world_voxel_index`。屏幕端（P1 的全屏 HZB 步进、读上一帧画面）不变，仍在离开屏幕或被拒时交给世界端。

### 5.4 命中点的光照（与 P3 的关系，见第 11 节第 1 条）

距离场只有几何，没有材质和光照。现在的世界命中读的是体素自己的出射辐射度（体素建造时写入反照率，世界光照 4 个 pass 给体素打光）。整条体素链删掉以后，这个来源就没有了。Brixelizer GI 的做法是：radiance cache 只由上一帧画面填充（`FfxBrixelizerGIEmitPrimaryRayRadiance` 读 `SamplePrevLitOutput`），屏幕外从未见过的表面没有光照。这一条决定 P2 能不能单独交付，必须先定。

## 6. 删除清单（切换时一次删掉）

- `gi_voxel_build.ts` 的建造链：`build_begin` → clear → coverage → allocate → resolve → publish，以及 `GiVoxelWorld` 的体素记录、物理槽、子格占据、平面体素。
- `GiWorldSource` / `GiWorldResidency` 里为体素化服务的部分：每层 cut、catalog、引用预算、跨帧续建状态机。保留"哪些实例在窗口内"的部分，改成填实例网格。
- `gi_trace.ts` 的占用 DDA、前缀 popcount、盒体素 / 平面体素判定、覆盖率透光。
- 屏幕端为体素误差加的补丁按方案 P4 逐条检查，P2 不动。
- 相关 GPU oracle（`gi-v3-voxel`、`gi-v3-trace` 等）按新表示重写；`gi-screen-equivalence` 的参考快照随追踪变化重新冻结。

## 7. 成本估算（Sponza，量级；数字见性能基线 2.2o）

用 `validation/labs/gi-visual/p2-sdf-sizing.mjs` 在 Sponza 源网格（26 万三角形、约 8,100 m² 表面）上数 brick、抽样真算距离：

| 项 | 量级 | 对比 |
| --- | --- | --- |
| brick 数（h = 0.1 / 0.2 / 0.4 m） | 约 1.3 万 / 2,500 / 560 | — |
| 未压缩 | 约 8 MiB | — |
| 压缩后（zstd 约 6.5×） | **约 1.2 MiB** | 现在几何 6.6 MB + 查询 1.4 MB；整个 Sponza 发布包约 75 MB（图像占 66 MB） |
| cook 时间（单线程 JS 原型，只算距离） | 约 30 s | 现在 Sponza 发布包编译约 44 s（metadata 26.5 s + payload 17.3 s） |
| cook 时间（C++、16 线程，推算） | 几秒 | 原型没用 BVH，也没并行 |

## 8. WebGPU 约束

- 没有 64 位原子：合成用 32 位 `atomicMin`（距离定点化），够用。
- `r8unorm` 存储写入、`r32float` 过滤都是可选特性：图集只上传不写，clipmap 用 `r32float` 存储加手动三线性。
- 每个阶段的存储缓冲上限（GI 的 GPU oracle 现在要求 16）：追踪不再需要体素记录、槽目录等缓冲，绑定数会下降。

## 9. 验收（按方案）

- 世界建造接近 0：走动时世界端 GPU 时间只剩合成和距离传播，目标在 0.5 ms 以内（方案预算表的"世界建造 接近 0"）。
- 世界续追（SDF）约 0.8 ms（方案预算表）。
- 旧体素建造链整条删掉，代码里不留桥。
- 跑一次 Sponza 闭合（同机、同一份 CPU 参考），和 P1 闭合对比；Bistro 走动的整份重建卡顿消失。

## 10. 施工步骤（草案）

| 步骤 | 内容 | 检查 |
| --- | --- | --- |
| P2-1 | C++ 网格 SDF 生成（BVH、多线程、三级 mip、MASK 处理）；SDF 段写包读包；合同测试（距离精度、往返） | 模块检查；Sponza、Pine 的 cook 时间和 SDF 段大小记进性能基线 |
| P2-2 | TS 读 SDF 段、上传图集、查找表；实例网格 | 合同测试 |
| P2-3 | 合成、距离传播、sphere tracing、命中光照（按第 11 节第 1 条的决定）；一次切换生产路径，删除旧体素链 | 模块检查、GPU oracle 重写 |
| P2 闭合 | Sponza 一次加载 + Bistro 走动 | 对比 P1 闭合 |

## 11. 待用户确认

1. **命中点光照从哪里来**（第 5.4 节）。方案的顺序是 P2 之后才做 P3（哈希网格辐射度缓存、命中点直接光照采样 VSM），但 P2 删掉体素链就没有了命中点的光照来源。候选：
   - 甲：P2 照 Brixelizer GI，命中点读 radiance cache，cache 只由上一帧画面填充；屏幕外没见过的表面暂时没有间接光，到 P3 补上。P2 闭合的画质会暂时变差。
   - 乙：把 P3 的"命中点直接光照采样 VSM"提前到 P2：cook 时每个 brick 多存一份粗反照率（约 2³ × RGB8），命中点 = 反照率 × VSM 太阳光 + cache。P2 交付时画质不倒退，但 P3 的一部分被挪进 P2。
   - 丙：P2 期间保留现有体素光照，与方案"不留桥"冲突，不推荐。
2. **世界 clipmap 用密集存储**（第 5.1 节）：方案写"合成进 clipmap，或者在全局 SDF 里做 min 合并"，两种都可以；密集存储去掉了间接寻址、约 18 MB。是否同意。
3. **MASK 材质和植被**（第 4.2 节）：cook 时按 alpha 判定的做法是否可行，植被卡片是否跟植被线的 D5 一起定。
4. **Web cooker** 是否在 P2 一起支持 SDF（运行时导入的场景否则没有世界端几何）。
5. **h = 0.1 m 和三级 mip** 是否合适；更细（0.05 m）brick 数约多 4 倍。
