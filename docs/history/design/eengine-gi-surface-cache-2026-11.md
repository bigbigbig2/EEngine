---
id: design/eengine-gi-surface-cache-2026-11
state: history
verifies:
  files:
    - docs/PRODUCT.md
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiSceneQuery.ts
    - engine/src/render/gi/GiSceneLease.ts
    - engine/src/render/gi/GiSceneMaterials.ts
    - engine/src/render/gi/GiAssetDistance.ts
    - engine/src/assets/MeshSdfFormatV1.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

# GI 设计：屏幕 probe 最终收集 + 世界表面辐亮度缓存 + 稀疏 SDF 追踪

[工作线](../history/workstreams/gi.md) · [日志](../history/workstreams/gi-log.md) · [实测](../performance/gi.md) · [现役链路](../domains/shading.md) · [来源账本](../porting/renderer.md)

本文是 GI 的唯一现行设计。B0/B1 的体积辐照场设计已归档，见[旧设计](../history/design/eengine-gi-world-gather-2026-11.md)和[旧工作线](../history/workstreams/gi-b0-b1.md)，只作追溯与反例来源。本文所有毫秒、字节数字，凡未标"实测"的都是源码推算，由工作线的验收实测校准；门槛只在工作线维护。

## 1. 产品合同与决策

### 1.1 合同

| 约束 | 来源 | 对 GI 的含义 |
| --- | --- | --- |
| 桌面 WebGPU 2026 core，无硬件 RT；不默认依赖 64 位原子、bindless、mesh shader | [PRODUCT](../PRODUCT.md)、[WEBGPU](../WEBGPU.md) | 所有求交都是 compute 软件实现；只用 32 位原子 |
| 高几何密度、大量实例、以静态为主 | PRODUCT | 世界侧成本不能随三角形数或实例数增长；静态内容稳态应几乎零更新 |
| 基准视口 `1920×1080 / DPR 1`，废除 `60 FPS` 固定帧预算封顶口径；开发基准卡 GTX 1650 Ti（4 GB），桌面对照卡 RTX 2060 SUPER（8 GB） | [PRODUCT](../PRODUCT.md)、[统一性能与画质度量账本](../performance/README.md) | 4 GB 与 8 GB+ 设备按物理工作集准入，在各自工作集内执行同等逐 Pass 硬件 Roofline 下限效率（$T_{\text{floor}}$ / $\eta$）与现代光追 AAA 真值门禁 |
| full-rate fused NativeSurface，不建通用 G-buffer，NativeSurface 是唯一 opaque HDR 写者 | [Native Shading 不变量](../architecture/native-shading.md) §1、§3 | GI 只产出低分辨率产品，由 NativeSurface 用自己的材质法线求值；GI 与 diffuse IBL 是替换/混合关系，不叠加（现役受光不透明表面已演进为紧凑 Split MRT + `OpaqueDeferredLightingPass`，见[光照架构评审](eengine-lighting-shading-architecture-2026-12.md)） |
| 自由相机、实时太阳与天空、少量 transform/material patch | 原 GI 合同（沿用） | 相机移动不能让已收敛的光照失效；换光有快路径；patch 有明确失效语义 |

**G1–G5 初始建设期画质边界（注：现役全局硬门已升级为 [AGENTS.md](../../AGENTS.md) 与 [统一性能与画质度量账本](../performance/README.md) P5 光追 AAA 真值同账）：** 多次反弹的漫反射 GI；屏幕内接触级细节（来自屏幕追踪）；离屏颜色正确（来自真实材质）；≥ 10 cm 的墙体不漏光；粗糙镜面使用 GI 的天空可见度做遮蔽。**本初始设计尚未覆盖、已转入后续架构演进的欠账：** 极光滑屏外锐利镜面反射（M4 / 稀疏精确三角形 Hit Lighting）、厚度 < 10 cm 薄几何近场精细遮蔽（逐实例近场 Mesh SDF）、全动态场景 0 帧延迟 GI 闭环（M3b）与多局部光源间接光。

### 1.2 决策：选 "屏幕 probe + 世界表面缓存" 流派

GI 方案按四个问题分类：最终收集在哪做、射线与什么几何求交、命中点亮度从哪来、实时算还是预计算。本设计的回答是：

| 层 | 选择 | 主要参照 |
| --- | --- | --- |
| 最终收集 | 屏幕 probe：每 16/32 px 一个，放在真实可见表面上，按 probe 发射线 | Lumen Screen Probe Gather；AMD GI-1.0 |
| 求交 | 先屏幕 HiZ（复用 NearestDepth），未命中再走世界稀疏 SDF（由已 cook 的资产 SDF 合成） | Lumen 软件路径；FidelityFX Brixelizer |
| 命中点亮度 | 世界空间哈希表面辐亮度缓存（cell 贴在表面，按位置 + 法线分格） | AMD GI-1.0 Hash Grid Cache；Bevy Solari World Cache |
| cell 的材质 | cell 诞生时发一次 EEngine 现有的精确三角形查询，用 Native 材质（含 VT）求 albedo / 自发光 | EEngine 本地（B1 资产复用） |

**为什么不用其他流派：**

- **体积 probe 场（DDGI，即 B1 现状）：** 光存在空气格点上，接收点靠 8 角插值，跨墙漏光是这种结构固有的。B1 日志已归因：封闭房间漏光 100% 来自粗级 probe 的反弹（[旧日志](../history/workstreams/gi-b0-b1-log.md)"漏光归因"一节）。高频细节被格距锁死；View 端 8 角插值约 5 ms 却换不来高频。它的画质天花板等于 Lumen 的低档。
- **Lumen 原版（卡片 Surface Cache）：** 卡片需要逐网格布卡和捕获光栅化；复杂整网格有覆盖空洞；实例或 kitbash 一多成本就高（[Lumen 技术说明](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)）。EEngine 的 `GiCardCapture` 只做到写入，从没有读取者，已在 B1 删除。
- **ReSTIR GI / Solari / GIBS 等逐像素路径采样：** 依赖硬件 RT。1080p 逐像素约 200 万条射线；按 EEngine 精确软件射线 0.43–0.9 µs/条（[旧实测](../history/implementation/eengine-gi-performance-legacy-2026-11.md)"工作树复测"一节，4,096 条主查询 1.76–3.68 ms）算，不可行。
- **体素锥追踪：** 每帧体素化，分辨率低、漏光重，相比 SDF + 表面缓存没有优势。
- **预计算传输（Enlighten 式）：** 静态性能最好，但需要场景级 cook 管线，摆放一变就要重烘。列为远期可选档，可复用本设计的 cell 作为传输节点。
- **Radiance Cascades 3D（[Split RC](https://arxiv.org/abs/2607.20384)）：** 研究阶段，只跟踪。

**会推翻本决策的证据：** 世界 SDF 的单条射线成本降不到精确查询的约 1/3（即 1650 Ti 上 ≥ 300 ns/条），而且限制追踪距离和缩减射线数后，`performance` 档 GI 增量仍远超工作线目标。出现这种情况时只替换追踪后端（见 §5），缓存和屏幕 probe 两层不变。

## 2. 现役与目标边界

### 2.1 现役（过渡，G1 删除）

- `GiRenderer`（`GiRenderer.ts:274` `prepareFrame`）由本帧第一个 View 驱动 World（`:292-296`）。每个 serial 只编码一次 World（`:454`），过程是：租约 → `GiWorldField.update`（`:503`）；每个 View 各自执行 `GiViewGather.encode`（`:522`）。
- 体积场：4 级 × 8³ probe，L0 格距 0.5 m（`GiRenderer.ts:70`，`gi_world_field.ts:14-17`）；每 probe 128 条射线，6×6 方向 bin（`:23`、`:48-49`）；每帧 32 个 probe（`GiWorldField.ts:19`）。View 端是半宽高 tile，产出 `rgba16float` D / 可见性 + `rg32uint` identity（`GiViewGather.ts:56-58`）。
- 消费：FrameProgram 节点 `GI/world compose and screen probes`（`FrameProgramLowering.ts:1051-1089`）→ NativeSurface 绑定 17/18/19（`FrameProgramLowering.ts:1170-1175`、`NativeSurface.ts:305-307`、`native_surface.ts:215-217`）。漫反射混合在 `native_surface.ts:841-845`，镜面遮蔽在 `:299-305`，TemporalSeed reactivity 在 `:285-294`。

### 2.2 B1 之前两条路线的教训与本设计的对策

| 历史事实（证据） | 本设计的对策 |
| --- | --- |
| 旧屏幕 probe 链的世界段 `world_resolve`：每帧约 7.6 万条世界射线，平均 10.87 步、P95 38 步，单项 13–32 ms，约 245 ns/条；主因是每步 8 角存储读取，加上 warp 长尾（[旧实测](../history/implementation/eengine-gi-performance-legacy-2026-11.md) c5a / c5d-1 / c6） | 世界 SDF 存进 `r8unorm` 3D 纹理图集，每步一次硬件三线性采样；砖级空区 DDA 跳跃；步数和距离都有预算，超限记 Unknown |
| 同一条链里 `worldUnlit` 占 37%：SDF 命中了，却拿不到光（命中点光照来自读上一帧 HDR，重投影失败就是 0） | 命中点光照一律查表面缓存，不读相机 HDR |
| 稠密 SDF clipmap 每次窗口移动按行重合成，走动中反复重建、出现长帧 | 世界 SDF 改为稀疏砖 + 环形页表，相机滚动只合成新进入的砖，每帧有合成预算 |
| B1 体积场：漏光、L0 近 0、support 语义混乱（[旧工作线](../history/workstreams/gi-b0-b1.md)） | 光存在表面 cell 上；法线进入 cell 键，墙两侧天然分开；有效 / 未知 / 未就绪分别编码 |
| B1 精确射线 0.43–0.9 µs/条，每帧只负担得起约 8k 条 | 精确查询只在 cell 诞生时用一次，用来取材；静态场景稳态下接近 0 条 |
| 卡片写入链从没有读取者 | 不做卡片，用哈希 cell 按需生成 |

### 2.3 保留、改造与删除

| 部件 | 处理 | 新用途 |
| --- | --- | --- |
| `GiSceneLease`、`GiSceneQuery`（精确叶查询、多 Product、MASK 续追、Unknown 语义），`gi_scene_query`、`gi_exact_leaf`、`gi_watertight`、`GiSceneIndex` | **保留** | cell 诞生取材；SDF 合成的实例索引（`gi_query_top`） |
| `GiSceneMaterials`、`gi_scene_material`、`GiHitMaterial`、`gi_hit_material`（足迹 / LOD），VT 查询反馈（`GiRenderer.ts:530-538`） | **保留**；其中 GPU 表 `emissionBounds` **删除（G1）**：它唯一的读者是 `gi_world_field` 的发光体列表（`GiSceneMaterials.ts:26-28`），留着就是只写不读。CPU 侧的发光上界校验（`:99-102`）保留，G3e 需要时再恢复成 GPU 表 | cell 的 albedo / 自发光 / 覆盖 |
| `gi_world_environment`、`gi_probe_transport` 的八面体编码与 `gi_hit_radiance` | **保留** | cell 更新时的环境光；probe 方向编码 |
| `GiAssetDistance`、`gi_asset_distance`、OEGPACK 7 SDF 段 | **改造** | 资产 SDF 页池加世界 SDF 合成的输入；从只读 mip 2 扩展到 mip 0 + mip 2 |
| `gi_view_receiver`（winner → 位置与几何法线） | **保留** | 放置屏幕 probe |
| `NearestDepthPyramid`；SSSR 的层级步进 `sssr_march`（`sssr_intersect.ts:142-197`） | **复用** | 屏幕追踪；`sssr_march` 抽成共享 WGSL，SSSR 与 GI 共用一份 |
| `GiGpuOwner`（`releaseUnsubmitted` / `retire`）、`GiRenderer` 的生命周期（abort 回滚、device lost、按 fence 释放） | **保留** | 所有新 owner |
| `GiWorldField`、`gi_world_field`、`gi_clearance`、`GiProbePublication`、`GiViewGather`、`gi_view_gather`，以及 `GiSceneQuery` 中的空区证书（`certifyProbeSpace`、`gi_certify_probe_space`；`GiSceneQuery.create` 里的两条 certify 管线 `GiSceneQuery.ts:146-150`、`:168-171`，和它们引入的 `GI_WORLD_FIELD_SETTINGS_WGSL`） | **删除（G1）** | — |
| NativeSurface 的旧 GI 分支（屏幕纹理宽化、`source_payload.x & 2u` 的 World 候选分支、identity 匹配） | **替换（G2）** | probe 插值与 SH 求值 |

## 3. 目标架构

```text
┌ World（每 World、每 serial 一次；由本帧第一个 View 的命令编码）──────────────────────┐
│ A 世界 SDF：资产 SDF 页池 ──合成──▶ 2 级环形页表 + r8unorm 3D 砖图集                    │
│ B 表面辐亮度缓存（哈希表，world-stable 键）                                              │
│    衰减/选队 → 诞生：精确查询 + Native 材质 → 更新：SDF 太阳射线 + SDF 反弹射线 → 应用   │
└───────────────────────────────────────────────────────────────────────────────────────┘
          ▲ cell 查询 / 创建 / 续命（View 写入，World 下一帧消费）
┌ View（每个 View）──────────────────────────────────────────────────────────────────────┐
│ C 屏幕 probe：VisibilityKey + Depth → 每 tile 一个真实表面 probe                        │
│ D 追踪：屏幕 HiZ → SDF（≤ R_max）→ 命中查 cell；逃逸取环境；其余记 Unknown              │
│ E 时域 + 空间滤波 → 每 probe SH-L1 辐照度 + 天空可见度 + 置信度 + 响应                  │
└───────────────────────────────────────────────────────────────────────────────────────┘
          ▼ 绑定 17/18/19（低分辨率 probe 纹理）
NativeSurface：2×2 probe 平面加权插值 → 用材质法线求 SH → 替换 diffuse IBL；
               天空可见度同时用于 IBL 兜底、镜面遮蔽和 SSSR baseline；reactivity → TemporalSeed
```

| 阶段 | 频率 | 有界工作 | 读 | 写 |
| --- | --- | --- | --- | --- |
| A 合成 | 租约换代或相机跨砖时；稳态为 0 | ≤ `B_compose` 砖/帧 | 资产页池、实例变换 | 页表、图集 |
| B 衰减/选队 | 每 serial | 全表一次线性扫描 | cell 状态 | 诞生队列、更新队列 |
| B 诞生 | 每 serial | ≤ `N_birth` 条精确射线 | 精确查询、材质 | cell 材质 |
| B 更新 + 应用 | 每 serial | ≤ `U_cells` 个 cell，每个 ≤ 2 条 SDF 射线 | SDF、cell 光照（上一应用值） | 暂存槽 → cell 光照 |
| C–E | 每 View 每帧 | `probes × R_probe` 条射线 | Depth、VisibilityKey、NearestDepth、SDF、cell | probe 产品；cell 创建与续命 |

World 不读 View 的产物；它只读 View 写入的 cell 需求（创建、续命），并延迟一帧消费。这在 GPU 上闭环，没有 CPU 回读，符合 Native Shading §1 "GPU 反馈可以延迟消费"。

### 3.1 世界 SDF

**输入。** 资产空间的无符号距离：每个资产 3 个 mip，砖为 8³ 样本、跨 7 个体素，每砖 512 B；量化到 4 个体素宽的带内；mip 0 体素 0.1 m（`MeshSdfFormatV1.ts:10-20`）。`maskExcluded` / `blendExcluded` 的资产不参与；`maskCoverage` 的资产只在 alpha 达到 cutoff 的位置参与（`MeshSdfFormatV1.ts:23-30`，`GiAssetDistance.ts:28-31`）。现有读取只取 mip 2（`GiAssetDistance.ts:73`），G1 扩展为 mip 0 + mip 2。Sponza 实测：mip 0/1/2 约 22.15 / 9.89 / 5.61 MiB；89 个资产可用 opaque SDF，14 个 MASK/BLEND 资产被排除（旧实测 `gi-b1-product-budget` 一节）。

**结构。** 两级、以相机为中心、坐标与世界对齐的环形 clipmap：

| 级 | 体素 | 资产源 mip | 砖跨度 | 半径（performance / quality） | 页表 |
| --- | --- | --- | --- | --- | --- |
| fine | 0.1 m | 0 | 0.7 m | 8 m / 12 m | 23³ / 35³ 个条目 |
| coarse | 0.4 m | 2 | 2.8 m | 32 m / 40 m | 23³ / 29³ 个条目 |

- **页表条目**（u32，存在同一个 storage buffer 中）：图集砖槽，或者 `EMPTY`（已证明在带外，无表面）、`UNKNOWN`（未合成、溢出或缺页）。
- **图集**：`r8unorm` 3D 纹理，砖槽排成 32×32×N；performance 档 16k 砖（8 MiB），quality 档 32k 砖（16 MiB）。
- **采样**：只在砖内 `[0.5, 7.5]` 纹素范围采样，硬件三线性不会跨砖。

**合成（compose）。**
1. 相机跨过砖边界时，把新进入的砖坐标写进请求列表；租约换代时整级重排。每帧最多合成 `B_compose` 块砖。
2. 每块世界砖：用现有实例顶层索引（`gi_query_top`，上限 `GI_SCENE_INSTANCE_LIMIT = 512`，`gi_scene_query.ts:14`）找出包围盒（按带宽外扩）与砖相交的实例，每砖上限 `K_compose` 个；超过上限则整块砖记 `UNKNOWN`。
3. 每个体素：变换到各候选实例的资产空间，对资产砖做三线性采样，按保守最小缩放换算成世界距离，取所有候选的最小值。全部体素都在带外的砖记 `EMPTY`，不占槽。
4. 资产 SDF 页池在租约范围内常驻，按资产和 mip 分配，有总字节上限。超出上限的资产，其 fine 级退回 coarse，原因可在诊断中看到。

**追踪。** 参照 Brixelizer 的 `FfxBrixelizerTraverseRaw` 思路做本地实现：

- 先在 fine 级沿砖格做 DDA。`EMPTY` 砖整砖跳过；有槽的砖在砖内 sphere tracing（距离 = 采样值 × 带宽）。距离小于 0.5 体素判为命中；命中法线取命中点向射线起点方向偏移后的距离梯度，所以法线总是朝向射线一侧，适配无符号场。
- 离开 fine 范围，或遇到 `UNKNOWN` 的 fine 砖时，从当前 t 切到 coarse 级继续追。
- 离开 coarse 范围都没命中，记 `Escape`。语义是"GI 场景范围以外视为没有几何"，与 Lumen 的场景距离上限同类。
- 总步数（页步 + 样本步）上限 `S_max`。超限、遇到 coarse `UNKNOWN`、遇到非有限值，都记 `Unknown`，**不当 Escape**。
- 输出：`t`、世界位置、朝向射线的法线、结果类型。不输出实例或材质身份；身份只在 cell 诞生时由精确查询提供。

### 3.2 表面辐亮度缓存

**键。** cell 尺寸 `s = s0 × 2^clamp(floor(log2(max(d, d0) / d0)), 0, 4)`，其中 d 是到 World 参考相机（本 serial 的驱动 View）的距离；`s0` 在 performance 档为 0.25 m、quality 档为 0.125 m，`d0 = 4 m`。键 = hash(量化位置, 主轴法线 6 选 1, LOD)，另用一个独立 hash 作校验值；冲突时线性再探测 ≤ 8 次。墙两侧法线相反，键必然不同，所以薄墙不会通过 cell 混光。查询位置加 ±0.5 cell 的确定性抖动，减轻块状感。

**cell 布局。** 结构数组，每 cell 约 48 B。

| 数组 | 内容 | 字节 |
| --- | --- | --- |
| `keys` | 校验值，`atomic<u32>` | 4 |
| `life` | 剩余寿命（u16）\| 状态（`new` / `pending` / `ready` / `void`）\| 最近被查询，`atomic<u32>` | 4 |
| `geometry` | 诞生位置 f32×3 + 法线八面体 snorm16×2 | 16 |
| `material` | albedo rgba8unorm（a = 有效位）+ 自发光 f16×3 + 1 位预留 | 12 |
| `indirect` | 间接辐照度 E_ind f16×3 + 样本计数 f16 | 8 |
| `sun` | 太阳可见度 V_sun f16 + 太阳方向 epoch u16 | 4 |

容量：performance 档 2¹⁸ 个 cell（约 12 MiB），quality 档 2¹⁹ 个（约 24 MiB）。

**读取。** 查询方得到 `L_o = Le + ρ/π · (E_sun · V_sun · max(n·l, 0) + E_ind)`，单位是场景线性 Rec.709、不含曝光。太阳强度和颜色在读取时代入，所以只改强度和颜色不需要重新收敛。`new`、`pending`、`void` 状态返回"未就绪"，查询方把该样本记为 Unknown，不当 0。

**生命周期。**
1. **创建**：View 或 World 的查询未命中时，用 CAS 插入 cell，状态 `new`，写入几何，寿命设为满值。
2. **衰减**：每 serial 扫描全表；寿命减 1；寿命归 0 则清键。寿命满值 `L_life`（约 120 帧）。
3. **诞生**：`new` 状态的 cell 进入有界诞生队列，每帧 ≤ `N_birth` 个。为每个 cell 构造一条精确射线：起点 `p + n·2s`，方向 `−n`，区间 `[0, 4s]`。交给 `GiSceneQuery.encode` 求交，再由 `GiSceneMaterials.encode` 求材质；纹理足迹半径取 cell 尺寸，相当于对 cell 区域取平均颜色。精确查询未命中、MASK 覆盖被拒、身份 Unknown，cell 都转为 `void`，不再参与。溢出部分下一帧重试。
4. **更新**：衰减扫描同时选出更新队列，每帧 ≤ `U_cells` 个。优先级依次为：刚就绪的 cell、本帧被查询过的 cell、轮转。每个 cell 最多发 2 条 SDF 射线：
   - 太阳射线：仅当 `n·l > 0` 且 albedo > 0 时发，对 V_sun 做滑动平均。
   - 余弦反弹射线：命中时取对方 cell 上一次应用后的 `L_o`；逃逸时取 `gi_environment`，不含解析太阳盘；Unknown 或对方未就绪时丢弃这个样本，不当 0。估计 `E_ind = π · L_in`，按 `1 / min(n+1, N_max)` 累积。
   - 由此得到无限次反弹，每过一帧多积累一次反弹。
5. **应用**：更新结果先写进按队列序号排列的暂存槽，再由一个小 pass 写回 cell。同一 dispatch 内没有读写竞争，View 读到的是应用后的值。

**失效。**
- 相机移动、租约**窗口**换代：**不失效**，键是世界稳定的；已合成的砖也不重合成（窗口换代只换实例顶层索引，几何内容没变）。
- 太阳方向变化：V_sun 的 epoch 失配，计数压到很小值后快速重采样。
- 环境或天空变化：E_ind 计数压到 ≤ 2，旧值只作起点。
- 材质 identity 或 revision 变化（沿用 `GiRenderer.ts:477-479` 的判定）、几何内容 revision 变化：清空整个缓存（`clearBuffer` 清键数组），同时让对应 SDF 重合成。G1 只做全清这一种保守语义，细粒度失效属于 G3a。
- **变化源必须分开判定**（锚点 A1，§6.3）。今天 `GiRenderer.ts:477-479` 把光、环境、物理开关、材质放进同一个 epoch 键，任何一项变化都重启整个 epoch（`:476` 注释）；新 owner 按上面各条分别处理，不再共用一个键。几何内容以快照的 `contentRevision`（`GeometryQueryInstanceSnapshot.ts:14`）为准，而不是租约 generation 的 serial：任何 `GpuScene` 补丁或结构变更都会让 `contentRevision++`（`GpuScene.ts:1391`，以及 `:443`、`:601`、`:998`、`:1527`、`:1588`），而 generation 还会因为相机离开窗口内框而更换（`GiSceneLease.ts:106-115`），后者不能清缓存。

### 3.3 屏幕 probe

1. **放置。** 内部分辨率按 `P = 16 px`（performance / quality 统一 16 px；G2 前实验 A 实测证实 `120×68` 在消费端比 `60×34` 还略快且总帧时稳压 `≤ 3 ms`）划分 tile。每个 tile 在有效 winner 像素中按每帧旋转的确定性序列选一个，用 `gi_view_read_winner`（`gi_view_receiver.ts:59`）得到世界位置和几何法线；没有 winner（天空）的 tile 记为无效 probe。1080p 下两档均为 `120×68 = 8,160` 个 probe。
2. **射线。** 每 probe 每帧 `R_probe` 条（performance `4` 条，2×2 半球分层，共 `32,640` 条；quality `8` 条，2×4 半球分层，共 `65,280` 条），按蓝噪声逐帧旋转。蓝噪声复用 SSSR 的 `blue-noise.bin`，起点沿法线偏移 1 个 fine 体素。
3. **追踪链（三段式 Compact Indirect，实验 A/B 已验证快 2.55×–2.62× 且 0 背面假命中）。**
   - **Pass A（Screen Trace + Compact）**：独立专用 `gi_screen_trace`（基于共享 `NearestDepthPyramid`，不改 `sssr_intersect.ts`），显式处理 Reverse-Z 下 `direction.z > 0` 朝相机射线；对未命中射线用 `subgroupExclusiveAdd` 紧缩写入 Miss Queue。
   - **Prepare（1 workgroup，实测 0.003 ms）**：将 Miss 计数转为 `dispatchWorkgroupsIndirect` 参数。
   - **Pass B（Indirect SDF + Cache）**：仅对 Miss 射线执行 `gi_world_trace` + `gi_world_radiance`，与 Pass A 隔离寄存器压力。
   - 屏幕命中时，由命中像素的深度重建位置，由 4 邻域深度差分出法线，然后查 cell；出屏、命中前景背面或厚度判定失败时，从最后安全点 `t_last_clear`（而非盲目 `t_hit - 0.1 m`）交给 SDF 继续追（实验 B1 实测前景背面假命中 `0`、0.10–0.15 m 薄墙漏穿 `0`）。
   - SDF 命中则查 cell；逃逸则取环境辐亮度，并计入天空可见度；Unknown 或 cell 未就绪则不计入这个样本。
   - 不读相机 HDR（见 §7 决策点）。
4. **累积。**
   - `R_probe` 个样本按 SH-L1（RGB，12 个系数）投影，有效样本数单独记录。
   - 时域：在上一帧 probe 网格中按世界位置重投影，用双线性加平面权重取 history，`α = 1/8`（4 spp 档可配更长 history 窗口）；history 失配时重置，reactivity 置 1。
   - 空间：取 3×3 邻居 probe，以平面距离和法线夹角加权，并在此 Pass 对无效/边缘 probe 做空洞填充（避免 full-rate `NativeSurface` 内做 4×4 回退）。
   - 置信度 = 有效样本占比 × history 充分度。它表示"估计充分"，不同于 B1 的"有效样本占比"。
5. **输出。** 产品分辨率为 probe 网格（1080p 下 `120×68`），格式见 §3.4。

### 3.4 NativeSurface 与其他直接消费者

| 绑定 | 格式 | 内容 |
| --- | --- | --- |
| 17 | `rgba32uint` | SH-L1 前 8 个系数（f16 打包） |
| 18 | `rgba32uint` | SH-L1 后 4 个系数，加天空可见度、置信度、reactivity（f16 打包） |
| 19 | `rgba16float` | probe 法线（八面体）、视深、有效位 |

- **漫反射与单次采样。** `NativeSurface` 通过单次 `native_gi_sample` 完成 2×2 probe 插值并按像素缓存供 `seed_surface` 与 `native_environment` 共享（零重复查询）：先读 binding 19（8 B）做深度/法线权重剪枝，被拒绝的 probe 跳过 binding 17/18（32 B）读取；边缘空洞填充前置到低分辨率 probe 空间滤波 Pass，不在 full-rate `NativeSurface` 内做 4×4 回退。SH-L1 采用 Geomerics/Sloan 非负能量守恒重构（消除强反弹负瓣振铃并保持法线贴图对比度），得到 `D = E/π`。
  `diffuse = mix(IBL · AO · sky, D · albedo · materialVisibility · contact, confidence)`：`sky` 是 probe 的真实天空可见度，`contact` 沿用 `contactOcclusion` 设置的屏幕 AO 调制。
- **镜面与 SSSR。** `native_gi_specular` 改用真实的 `sky`，仅在被遮蔽（`occlusion < 0.999`）时沿反射方向 `R` 用同一组 SH-L1 求值（开阔区直接跳过 3 通道 SH 求值）；SH-L1 幂次项用 `exp2(p * log2(max(q, 1e-6)))` 降低 Turing SFU 压力。base/coat 的环境近似与传给 SSSR 的 baseline 保持同源、同权重。绑定 19 与 VT `vtResources` / `vtFeedback` 均纳入 FrameGraph 显式读写依赖。
- **TemporalSeed。** 每个表面读 probe 的 reactivity，不再用全局 reset 标志。
- **中性与关闭。** 没有 GI 产品时绑定 1×1 中性纹理（`sky = 1`、`confidence = 0`）。运行时开关不重编译材质程序，沿用现有中性路径。

### 3.5 生命周期、失效与多 View

| 事件 | 行为 |
| --- | --- |
| 冷启动 | 租约和 SDF 合成就绪之前，GI 输出中性，View 不做 GI 工作。合成按预算推进，先 coarse 后 fine。cell 创建后要等诞生、更新完成才有值；期间置信度低，按比例退回 IBL |
| 相机滚动、租约换代 | SDF 只补新砖；缓存保留；屏幕 probe 正常重投影 |
| cut、resize | 只重置 View 的 probe history，World 不受影响 |
| 第二个 View | 每 serial 只有一次 World 工作；多个 View 共享缓存和 SDF，各自承担自己的 probe 成本；LOD 统一以驱动 View 的相机为准 |
| 换光、材质、几何变化 | 见 §3.2 失效 |
| 超限 | 合成、诞生、更新、哈希插入的溢出都推迟到后续帧，并分别计数；从不把溢出写成 0 或 Escape |
| abort、device lost、关闭 | 沿用 `GiGpuOwner` 与 `GiRenderer` 现有的 abort 回滚、按 fence 释放和 device lost 重建。关闭后不编码任何 GI 工作，不保留 pin 请求，资源在 fence 之后释放 |

### 3.6 档位

公开设置不变：`globalIllumination: { enabled, profile: "performance" | "quality", contactOcclusion }`（`GlobalIlluminationSettings.ts`）。两档是同一个 owner 的参数集，不复制管线。

| 参数 | performance（1650 Ti） | quality（2060S 目标） |
| --- | --- | --- |
| probe 间距 `P` / 每帧射线 `R_probe` | **16 px / 4**（G2 前实验 A 校准，原 32 px / 8） | 16 px / 8 |
| SDF 半径 fine / coarse；`S_max` | 8 m / 32 m；48 | 12 m / 40 m；64 |
| 图集砖数 / 资产页池上限 | 16k / 24 MiB | 32k / 32 MiB |
| cell 容量 / `s0` | 2¹⁸ / 0.25 m | 2¹⁹ / 0.125 m |
| `U_cells` / `N_birth`（冷启动） | 4,096 / 1,024（2,048） | 8,192 / 2,048（4,096） |
| `B_compose` / `K_compose` | 256 / **64**（G1 实测校准，原 16） | 512 / **64** |

G1 首次实测校准（1650 Ti，2026-11-28，见[实测](../performance/gi.md)）：`K_compose` 由 16 校准为 64（避免 Sponza coarse 砖候选溢出）；世界 SDF 命中阈值校准为 `0.6 × voxel`（补偿资产→世界双网格无符号 SDF 三线性重采样的 Jensen 下限），表面缓存更新射线偏移校准为 `0.15 m`；因核心 WebGPU 不支持 `r8uint` 可写存储纹理，图集采用 X 维 4× 位打包的 `r32uint`（`64×256×96`，每 texel 存 4 个 8-bit 体素；非空砖钳位 `0..254`，全空砖写 `0xffffffffu` 作为整砖跳过标记），细/粗两级图集总计 `12.00 MiB`（较未打包 `48.00 MiB` 省 `36.00 MiB`，G1 全量显存回落至约 `60.75 MiB`）；Surface Cache 哈希查找在命中点切平面内施加 `±0.5 cell` 确定性抖动（法线方向 0 偏移）。G2 开工前联合实验校准（1650 Ti 1080p Sponza，2026-11-28，见[实测](../performance/gi.md)）：三段式 Compact Indirect 在三档上均比单 Dispatch Inline 快 **2.54×–2.64×**；`performance` 档探针由 `32 px / 8 spp` 校准为 **`16 px / 4 spp`（`120×68`，32,640 射线）**，Compact 追踪实测 `0.82 ms`（P95 `1.02 ms`），消费端（含 `exp2/log2` 与开阔区跳过）`120×68` 增量 `+1.28 ms`（`60×34` 为 `+1.25 ms`），叠加 World `0.33 ms` 与放置/滤波估算 `~0.25 ms` 后中位约 **`2.68 ms`**（相对 `4 ms` 目标保留 `> 1.3 ms` 余量）；`gi_screen_trace` 策略 2（`direction.z > 0` + `t_last_clear`）将前景背面假命中与薄墙漏穿均清零；VT `beginQueryFeedback` 203/203 零抛错并补齐 FrameGraph 显式读写边。

## 4. 成本与能力

### 4.1 内存（推算）

| 项 | performance（G1 实测校准） | quality（推算） |
| --- | ---: | ---: |
| SDF 图集 + 页表（core WebGPU `r32uint` X 维 4× 打包双级独立图集） | **12.00 MiB（实测，原未打包 48.00）** | 24 MiB（X 维 4× 打包） |
| 资产 SDF 页池与目录（同源页去重，上限 48 MiB；Sponza 实测 `worldSdfDirectoryAndTablesMiB`） | **22.08 MiB（实测）** | ≤ 32 MiB |
| 缓存 + 诞生/更新队列与暂存（`GI/surface cache` + `GI/exact trace`；G3b 追加 `local` 8 B/cell = +2.00 MiB，单 cell 56 B） | **15.21 MiB**（G1 实测 13.21 + G3b 2.00） | ≈ 30 MiB |
| 精确查询租约（`GI/query candidate`，Sponza 实测；G3c 上限 64 / 128 MiB） | **13.43 MiB（实测）** | ≈ 18 MiB |
| G3a/G3b/G3c 辅助缓冲（脏盒 2 KiB + 动态掩码 8 KiB + World 灯格 1.5 MiB + LBVH 临时排序 ≤ 1 MiB） | **≈ 2.5 MiB** | ≈ 3.0 MiB |
| 屏幕 probe（`120×68` 双缓冲 3 纹理 + Miss Queue）× View（G2 实测） | **5.17 MiB（实测）** | ≈ 5.5 MiB |
| **合计（G1/G2 实测 + G3a/b/c 推算）** | **≈ 70.4 MiB** | **≈ 112 MiB** |

### 4.2 每帧 GPU 工作（推算，1080p，Sponza 量级）

单价依据：

- 屏幕步进：旧链 146,880 条屏幕射线耗时 0.35–0.71 ms，约 2.5–5 ns/条（旧实测 2.2f / P2）。
- SDF：旧实现约 245 ns/条；原假设 1650 Ti 约 150 ns/条，**实测 1650 Ti 为 `19.24 ns/条`**（fine-only `18.21 ns/条`，mean 8.39 步、p95 17 步、0 例超限；World 整层稳态 `0.33 ms` / 漫游 `0.40 ms`，`coarseRayShare = 1.33%`，见[实测](../performance/gi.md)）。
- 精确射线：约 0.5 µs/条。
- 屏幕未命中率：实验 A Sponza 实测约 **81.5%**（`screenHitRate ≈ 18.5%`）；采用 Compact Indirect 后 Pass B（SDF + Surface Cache 读）实测约 `26.1 ns/条`。

| 项 | performance @1650 Ti（实测校准） | quality @1650 Ti 参照 / 2060S 目标 |
| --- | ---: | ---: |
| 屏幕 probe 追踪（Compact 三段式）：`120×68×4`（32,640 条） / `120×68×8`（65,280 条） | **0.82 ms**（P95 1.07 ms，实测） | **1.53 ms**（1650 Ti 实测）/ ≈ 0.9 ms @2060S |
| World 层合计（cell 更新 4,096 / 衰减 / 诞生 / 合成，稳态 / 漫游） | **0.33 / 0.40 ms**（实测） | ≈ 0.5–0.8 ms @2060S |
| probe 放置 + 3×3 空间滤波与空洞填充 + 时域重投影（`120×68`） | ≈ 0.25 ms（推算，待 G2 实测） | ≈ 0.25 ms |
| NativeSurface 1080p 消费端增量（`120×68` SH-L1，含 `exp2/log2` 与开阔区镜面跳过） | **+1.28 ms**（P95 +1.41 ms，含优化实测） | ≈ 0.7 ms @2060S |
| **稳态 / 移动合计** | **≈ 2.68 / 2.75 ms**（目标 ≤ 4 ms，硬门 ≤ 6 ms） | **≈ 2.4 / 2.7 ms @2060S** |

**调节杠杆，按收益排序：**
1. `R_probe` 从 8 降到 4，配合更长的时域累积：View 侧 SDF 成本减半。
2. 缩小 fine 半径和 `S_max`。
3. 降低 `U_cells`：收敛变慢，但稳态画质基本不变。
4. 加大 probe 间距。

**条件优化：远场辐亮度 probe**（Lumen 的 World Radiance Cache 类）——SDF 射线在 `R_near` 处终止，远段改读方向辐亮度 probe。只有实测显示 coarse 段占 SDF 成本的一半以上时才做：它新增一套 probe 更新成本，如果 coarse 段的耗时省不下来就不赚钱。

### 4.3 能力与绑定

- **原子：** 哈希插入和续命只用 32 位 `atomicCompareExchangeWeak` / `atomicStore`，队列用 `atomicAdd`，不需要 64 位原子。
- **纹理：** 图集为 `texture_3d<u32>`（core 可写 `r32uint` X 维 4× 位打包，`64×256×96`，`textureLoad` 砖内手动三线性，85.7% 命中同字仅 4 次加载），3D 尺寸 ≤ 256，远小于 core 上限 2048；页表放在 storage buffer。
- **storage buffer 数量：**
  - 现有精确查询需要每阶段 14 个，三角形缓存再加 1 个，共 15 个（`GiSceneQuery.ts:128-131`、`:156-157`）。
  - 追踪 kernel 估计：页表 1、cell 5（keys / life / geometry / material / 光照）、队列与输出 2–3，共 ≤ 10 个。
  - 两者都低于 RendererCore 协商的数量；按实际 layout 逐 pass 核对，超限就拆 pass，不截断身份。
- **可选能力：** subgroups 和 shader-f16 只是优化项，不是正确性前提；f16 只用于打包存储（`pack2x16float`），不参与身份、计数或深度比较。

## 5. 风险与层内退路

| 风险 | 早期信号 | 处理（只动出问题的那一层） |
| --- | --- | --- |
| SDF 单价不达预期 | G1 首测平均 > 300 ns/条（1650 Ti） | 先查长尾：步数直方图、空砖跳跃率。再收紧 `S_max` 和半径。仍不达标时，cell 更新改用精确查询（降低 `U_cells`），View 侧只在 fine 半径内走 SDF |
| 合成成本或资产页池内存过大 | 滚动时帧尖峰；页池超限 | 降低 `B_compose`；fine 级改用 mip 1（0.2 m）；资产页按砖需求流式加载 |
| 无符号 SDF 的误命中或薄物漏光 | SDF 与精确首交的一致率低；薄墙夹具漏光 | 调整命中阈值和起点偏移；内容规范：墙 ≥ 10 cm（与 Lumen 同） |
| MASK / 植被被排除在 SDF 外，射线直接穿过 | 植被区天空可见度偏高 | 屏幕追踪能覆盖屏内植被；屏外植被在 G3 处理（覆盖 SDF 或精确 any-hit） |
| 屏幕 probe 时域不稳 | 静止 CV、摇镜闪烁超出目标 | 提高空间滤波强度；放置改为按 tile 稳定选点；调整 history α。缓存本身稳定，不受影响 |
| 哈希冲突或容量不足 | 插入失败率 > 1% | 提高容量，或调大 `s0` / LOD |
| 实例数 > 512 | `GI_SCENE_INSTANCE_LIMIT` 报错 | G3c：实例分箱取代单工作组顶层索引（§6.4.1） |
| 每帧都有 patch 的场景（运动物体） | 缓存反复全清，GI 长时间中性 | G1 只记录；G3a 局部失效解决（§6.3 "G1 已知局限"、§6.4.2） |

## 6. 模块闭环

执行范围、门槛和状态在[工作线](../history/workstreams/gi.md)维护，这里只写每个模块的端到端闭环。

### 6.1 G1 · World 光照层

**闭环：** 资产 SDF 页 → 世界 SDF（合成 + 追踪）→ 表面缓存（创建 → 诞生取材 → 更新 → 应用）→ 验证消费者。

验证消费者有两个：
- 新 GPU oracle：SDF 与精确首交对照；缓存能量与 `[single, multi]` 参考区间对照，夹具复用现有的单反弹 / 多反弹 CPU 参考；漏光夹具。
- Sponza World 统计 lab：各阶段耗时，cell 占用 / 就绪 / 冲突率，合成进度。

同卡先删除旧体积场和 View gather（§2.3）。删除后到 G2 接通之前，GI 打开时输出中性产品，NativeSurface 走 IBL；公开 API、开关和中性绑定都不变。不留旧路线的运行时残留。

**能证明合同的证据：**
1. SDF 判例：命中 / 逃逸 / Unknown 分类正确，t 误差在体素级，命中点法线朝向射线一侧；超限与缺砖必须是 Unknown，不能是 Escape。
2. 缓存判例：太阳单反弹能量正确，天空项正确，多反弹落在参考区间内；墙两侧 cell 分离，所以封闭房间漏光极低；未就绪的样本不当 0。
3. 失效判例：换太阳方向时 V_sun 重采样；换材质时缓存全清。
4. 成本：Sponza 固定机位下，SDF ns/条、步数分布，以及缓存每个阶段的耗时，用于校准 §4.2 的假设。

### 6.2 G2 · View 收集与生产接入

**闭环：** 屏幕 probe（放置 → 追踪 → 滤波 → SH）→ NativeSurface（绑定 17/18/19 换语义）→ 镜面遮蔽、SSSR baseline、TemporalSeed → FrameProgram 节点与 DevTools scope → 档位、开关、多 View、resize、生命周期 → 示例。

同卡：把 `sssr_march` 抽成共享 WGSL（SSSR 输出逐位不变），删除 NativeSurface 的旧 GI 分支，迁移或删除旧 GI oracle 与 lab，同步 domain、性能页和来源账本。

**能证明合同的证据：**
1. 真实 Renderer 的 Sponza 固定机位：有效覆盖、没有黑块、阴影区不比 GI-off 更暗。这里的"更暗"按 IBL 已乘天空可见度的口径判断。
2. 时域：静止与摇镜。
3. 换光、冷启动。
4. 同一构建的 on/off 整帧配对。
5. SSSR 与 TemporalSeed 回归。

### 6.3 跨模块锚点（G1 定下，后续模块不得改）

后续模块写得再粗，只要遵守下面这些锚点，就不会让架构漂移。任何模块想改锚点，先停问，并在本节记一行。

| # | 锚点 | 定于 | 后续模块的义务 |
| --- | --- | --- | --- |
| A1 | **变化源分开判定**：太阳方向、太阳强度/颜色、环境、局部灯、材质、几何内容、相机/租约窗口各有自己的键和处理（§3.2"失效"）；不再共用一个 epoch 键 | G1 | 新增变化源（局部灯 G3b、发光体 G3e、植被 G3d）必须带自己的键和局部处理，不能挂到别的键上 |
| A2 | **World 只有两个对外入口**（共享 WGSL）：`gi_world_trace(o, d, t_max) → {kind, t, p, n}` 与 `gi_world_radiance(p, n) → {L_o, ready}` | G1 | View（G2）、SSSR 兜底（G4a）只经这两个入口读 World；不得直接读页表、图集或 cell 数组 |
| A3 | **三态语义**：Hit / Escape / Unknown，ready / 未就绪。Unknown 与未就绪不计入样本，从不当 0，也从不当 Escape | G1 | 所有新追踪后端、新数据源（植被体积、远场 probe）都必须能产出 Unknown |
| A4 | **cell 键不变，字段只追加**：键 = hash(量化位置, 主轴法线, LOD)。新数据（局部灯、发光体标记）只能作为新数组追加，不改已有数组的布局 | G1 | G3b 追加 `local` 数组；G3e 追加标记位；cell 字节数随之更新进 §4.1 |
| A5 | **每 serial 一次 World 工作**；View 只写"创建 / 续命"请求，World 延迟一帧消费；稳态没有 CPU 回读 | G1 | G3a 的变更日志从 CPU 上传，不从 GPU 回读 |
| A6 | **NativeSurface 绑定 17/18/19 的布局**（§3.4）在 G2 定稿 | G2 | 后续模块只改写入内容，不加绑定、不改格式；镜面兜底（G4a）走 SSSR 自己的路径 |
| A7 | **每个阶段有界**：每帧工作量有上限，溢出推迟并计数（§3.5"超限"） | G1 | 每个新阶段都要给出上限常量、溢出计数器和诊断名 |
| A8 | **实例三类**：静态刚体 / 被 patch 的刚体 / 形变体。类别决定该实例是否参与 SDF 合成和 cell 诞生 | G1 定义，G3a 启用分类 | G1 把形变体排除（见下）；"频繁 patch → 视为动态"的判定只在 G3a 加 |

**G1 已知局限（明确接受，不在 G1 修）：**

- **任何 patch 都全清缓存。** `GpuScene` 的任何 transform / 材质 / 可见性 patch 或结构变更都会 `contentRevision++`（§3.2），G1 的保守语义是全清缓存并重合成 SDF。每帧都有 patch 的场景，GI 会一直停在冷启动状态。G1 的 lab 必须记录"全清次数 / 分钟"，作为 G3a 的输入。
- **租约随 patch 换代（G3a-Q1 已核实）。** `GiSceneLease.ts:106-108` 检测到 `!this.current.source.isCurrent(command)`（`stale = true`）即触发 `this.begin()` 重建新一代租约；且 `GeometryQueryTransforms.ts:109-112` 存在一次性 `if (this.encoded) return;` 门锁，每代只编码一次变换、不做就地刷新。G3a 实施局部失效时需在 G3a 内补齐就地刷新与 refit。
- **实例上限 512 的行为要显式化。** 顶层索引在工作组内存里排序（`gi_order: array<vec2u, 512>`，`gi_scene_query.ts:118`）；分配处只做截断（`GiSceneQuery.ts:93` 的 `Math.min(GI_SCENE_INSTANCE_LIMIT, source.count)`）。G1 要把"超过 512"改成显式诊断：GI 输出中性并报告原因，**不允许静默丢掉多出的实例**。
- **形变体（skin / morph / Product 形变）不参与。** 判据是实例的 `deformationRevisions`（`GpuScene.ts:58-61`；记录字段见 `GpuInstanceAbi.ts:95`），具体位在 G1 核对。形变体不参与 SDF 合成；它们表面的 cell 诞生时记 `void`。形变体照常接收 GI（屏幕 probe 放在它们的可见像素上），屏内遮挡由屏幕追踪负责；屏外的遮挡与反弹缺失属于产品非目标（§1.1）。

### 6.4 G3 · 动态与扩展（详细设计）

**前提与范围：** G2 已在 `8dd1236d` 闭合（1650 Ti `performance` P95 增量 `+1.62 ms`，距 4 ms 目标余量 `2.38 ms`）。G3 子模块依赖顺序为 **G3a → G3b → G3c → G3d**（G3e 可选）。经核实[植被工作线](../history/workstreams/vegetation.md)，植被模块 A/B 尚无生产代码，**G3d 客观前置未就绪（顺延）**；本轮完整细化并交付 **G3a + G3b + G3c**，总增量预算控制在 **≤ 0.8 ms @1650 Ti**（不突破 §6.6 的 4 ms 目标线）。

| 子模块 | 解决什么 | 帧增量上限（1650 Ti） | 依赖 | 状态 / 契约说明 |
| --- | --- | --- | --- | --- |
| **G3a 局部失效与动态分类** | patch 不再全清；频繁运动的实例退出 World | ≤ +0.15 ms | G2 | 本轮交付；`GpuScene` 新增只读有界变更日志 `changesSince(revision)`（纯增不破旧接口） |
| **G3b 局部灯注入** | 点光 / 聚光 / 非太阳平行光的间接光与多次反弹 | ≤ +0.35 ms | G3a | 本轮交付；只读 `GPULightCollection`，cell 追加 `local` 8 B（锚点 A4） |
| **G3c 实例规模** | 解除 512 实例上限至 `2¹⁶`（65,536） | ≤ +0.30 ms（构建/分箱均摊） | G2 | 本轮交付；GI 内部索引升级，保持 `GiTopNode` 遍历 ABI 不变 |
| **G3d MASK 与植被** | 植被 / MASK 的遮挡与天空可见度 | 待植被 B 提交后定 | G3c + 植被模块 B | **前置阻塞**：植被模块 A/B 未开工无生产代码 |
| **G3e 发光体采样** | 小面积强自发光面重要性采样 | 可选 | G3b | 延后，视 G3b 后实际场景决定 |

#### 6.4.1 G3a · 局部失效与动态分类（详细设计）

1. **`GpuScene` 只读有界变更日志（`engine/src/gpu/GpuScene.ts`）**：
   - 在 `patch()`（`GpuScene.ts:1037`）与结构变更路径（`:1484`）上，复用已有的 `dirtyIndices` / `previousRecords` / `changedIndices`，于命令提交成功时（与 `contentRevision++` 同原子回调，abort 时不写入）向环形日志（容量 `GPU_SCENE_CHANGE_LOG_CAPACITY = 2048` 条）追加 `GpuSceneChangeEntry`：
     - `{ revision, physicalSlot, kind: "transform" | "material" | "visibility" | "structural", oldWorldAabb, newWorldAabb }`。
     - `oldWorldAabb` / `newWorldAabb` 由记录内置 `bounds_min` / `bounds_max` 经 4×4 `world_matrix` 变换求得（6 元 `[minX, minY, minZ, maxX, maxY, maxZ]`，结构删除时 `newWorldAabb = null`，新建时 `oldWorldAabb = null`）。
   - 暴露 `changesSince(revision: number): GpuSceneChangesResult`：若请求区间 `(revision, contentRevision]` 完整留在环形日志内，返回 `{ kind: "ok", entries }`；若溢出则返回 `{ kind: "overflow" }`，GI 退回 G1 全清。严格 CPU 侧维护，零 GPU 回读（锚点 A5）。
2. **动态分类器与脏盒合并（`engine/src/render/gi/GiDynamicClassifier.ts`，锚点 A7/A8）**：
   - 常数定稿：`GI_DYNAMIC_WINDOW_SERIALS = 60`（`W`）、`GI_DYNAMIC_PATCH_THRESHOLD = 4`（`N_dyn`）、`GI_DIRTY_BOX_LIMIT = 64`（`N_box`）、`GI_CACHE_INFLUENCE_RADIUS_M = 2.8`（`R_infl`，1 个 coarse 砖跨度）。
   - 对每个 `physicalSlot` 维护最近 `W` 个 serial 的 `transform` patch 时间戳窗口：
     - 窗口内次数 `≥ N_dyn` 时升级为 **dynamic**，仅在状态翻转当帧发出 1 次 `transform` 脏盒（将其从 SDF 剔除并清表面缓存），后续持续运动不再产出脏盒、**缓存全清次数恒为 0**；
     - 连续 `W` 个 serial 无 `transform` patch 后自动恢复为 **static**，发出 1 次 `transform` 脏盒重新进入 SDF。
   - `visibility` patch 按 `transform` 盒处理（隐藏/显示直接改变遮挡拓扑）；`material` patch 仅发 `material` 脏盒。
   - 单 serial 脏盒超过 `N_box = 64` 时，贪心合并中心距离最近且同类的盒对直至 `≤ 64`，递增 `dirtyBoxMerges` 溢出计数器（锚点 A7）。
   - 维护位图 `dynamicMask: Uint32Array`（2048 u32 = 8 KiB，覆盖 65,536 实例）上传至 GPU：`gi_world_sdf_compose` 跳过 `dynamic` 实例，`gi_surface_cache_birth` 命中 `dynamic` 实例时记 `void`。
3. **租约就地刷新与顶层索引重建（闭合 G3a-Q1）**：
   - `GeometryQueryTransforms` 新增 `refresh(command)` 解除一次性 `encoded` 门锁，在非结构 patch（同 `resourceEpoch`、`activeCount` 不变）时于当前代就地重编码变换与世界包围盒；
   - `GiSceneLease` 区分结构变更（换代重建）与非结构 patch（保留现役 `generation`，仅调用 `transforms.refresh(command)` 与 `query.invalidateTopLevel()` 重建顶层索引）；
   - `GiChangeSources` 新增 `geometryLocal` 事件（`clear` 仅在结构变更、材质体系切换或日志溢出时置位）。
4. **SDF 与缓存局部失效**：
   - **`GiWorldSdf.invalidateBoxes(boxes)`**：计算与每个 `old ∪ new` 盒（外扩 1 个体素带宽）相交的 fine（0.7 m）与 coarse（2.8 m）页坐标，将其页表槽立即写为 `GI_WORLD_SDF_PAGE_UNKNOWN`（`0xffffffffu`，锚点 A3），并插到合成队列最前端优先重合成。
   - **`GiSurfaceCache`（零新增 pass，合并入 `gi_surface_cache_decay`）**：上传脏盒表（`≤ 64` 项，每项 32 B = `min.xyz + kind`、`max.xyz + rInfl`）。扫描占用 cell 时：
     - 落入 `transform` / `visibility` 盒内 → 清键（`atomicStore(&keys[i], 0u)`）；
     - 落入 `material` 盒内 → 仅将状态改回 `NEW` 重新诞生取材，保留既有 `E_ind`；
     - 盒外 `R_infl`（2.8 m）内 → 将 `E_ind` 样本计数压到 `≤ 2`（与环境变化同处理）；
     - 盒外 `> R_infl` → **完全不触碰（逐位保持）**。

#### 6.4.2 G3b · 局部灯注入（详细设计）

1. **World 粗页灯格（`engine/src/render/gi/GiLightGrid.ts`，锚点 A1/A7）**：
   - 仅当 `lights.publicationRevision` 变化或 coarse 窗口原点移动时在 CPU 重建（静态灯场景 0 帧开销）。
   - 与 `GiWorldSdf` coarse 环形页表同构（`23³ = 12,167` 页，跨度 `2.8 m`），每页最多 `GI_LIGHT_GRID_K_LIGHT = 32` 个候选灯索引（编码为 `(type << 24) | lightIndex`），超限时按 `luminance(color) * intensity * max(range, 1)` 保留前 32 并递增 `lightGridOverflows` 计数器；`distance <= 0` 的无限范围点/聚光与非太阳平行光放入有界全局列表（上限 `GI_LIGHT_GRID_GLOBAL_MAX = 64`）。
   - CPU 对比前后灯快照，计算受影响灯的 `old ∪ new` 影响包围盒（上限 `N_box = 64`），用于局部灯精准失效；无法增量比对时退回全表重置 `E_loc`（不影响太阳与环境，锚点 A1）。
2. **表面缓存 `local` 数组与 RIS 第 3 射线（`gi_surface_cache.ts` / `GiSurfaceCache.ts`，锚点 A3/A4）**：
   - 追加只增不改的 storage buffer `gi_surface_cache_local: array<vec2u>`（`2¹⁸ × 8 B = 2.00 MiB`：`x = pack2x16float(E_loc.rg)`，`y = pack2x16float(E_loc.b, count)`；单 cell 总计 56 B，既有数组布局 0 改动）。
   - `gi_surface_cache_update_trace` 当存在局部灯时，为每个更新 cell 增加第 3 条 SDF 阴影射线（无局部灯时短路跳过，0 开销）：
     - 从当前 cell 所在 coarse 页候选列表 + 全局列表中均匀抽取 `M = 4` 个候选，复用 `LightDatabase.ts:444-514` 的 `path_light_importance_point` / `spot` / `directional` 做单样本 RIS；
     - 复用 `LightDatabase.ts:377-432` 的 `sample_point_light_record` / `sample_spot_light_record` 求入射辐照度与方向，调用 `gi_world_trace(origin, toLight, dist)`；
     - 仅在 `Escape`（无遮挡到达光源）时计入 `E_loc`，`Hit` 计 0，**`Unknown` 整样本丢弃（锚点 A3）**。
   - `gi_world_radiance(p, n)` 读取公式追加 `(albedo / PI) * E_loc`，多次反弹通过既有余弦反弹射线读对方 cell 的 `L_o` 自动完成。
   - 局部灯失效：灯变更盒内重置 `E_loc` 计数并把 `E_ind` 计数压至 `≤ 2`（复用 `gi_surface_cache_decay` 的局部失效通道或专用 `invalidateLocalLights` 扫描）。

#### 6.4.3 G3c · 实例规模（详细设计，支持至 2¹⁶ = 65,536）

1. **多 Dispatch 32 位 LBVH 顶层索引（`gi_scene_query.ts` / `GiSceneQuery.ts`）**：
   - 将 `GI_SCENE_INSTANCE_LIMIT` 从 `512` 提升至 **`65536`（`2¹⁶`）**，仍输出完全兼容的 `GiTopNode` 完全二叉树堆布局（节点 `1` 为根，叶节点在 `[leafCount, 2*leafCount)`），`gi_scene_trace`、`gi_exact_leaf` 与 `gi_watertight` 零改动。
   - 当 `leafCount ≤ 512` 时走既有单工作组 `gi_build_top` 快路径（Sponza 103 实例 0 额外开销）；当 `512 < leafCount ≤ 65536` 时走 4 阶段多 dispatch LBVH 构建：
     1. `gi_top_morton`：每实例算 30 位 Morton 码（无效/动态外实例标 `0xffffffffu`）写入 `keysA / valsA`；
     2. 4 遍 8 位基数排序（`gi_radix_histogram` → `gi_radix_prefix` → `gi_radix_scatter`，每遍 256 桶，reduce-then-scan，乒乓 `keysA/valsA ↔ keysB/valsB`）；
     3. `gi_top_write_leaves`：将排序后实例写入 `gi_top[leafCount .. 2*leafCount-1]`；
     4. `gi_top_refit_level`：自底向上逐层（最多 16 层）归并 `gi_top[i] = merge(gi_top[2i], gi_top[2i+1])`。
   - 租约显存硬上限：`performance` 档 `GI_LEASE_MAX_BYTES_PERFORMANCE = 64 MiB`，`quality` 档 `128 MiB`；超过实例上限（> 65,536）或显存上限时显式诊断并退回中性，不静默截断（锚点 A7）。
2. **World SDF 粗页实例分箱（`GiWorldSdf.ts` / `gi_world_sdf.ts`）**：
   - 解除 `GiWorldSdf.compose()` 的 512 限制：保留 `≤ 512` 时的直接顶层遍历快路径，并在 `> 512` 时启用按 coarse 页（`23³`）分箱（计数 → 前缀和 → 散射，每页上限 `K_compose = 64`）；若某页候选数超限，该页对应的砖全部标 `UNKNOWN`（锚点 A3）并递增 `coarseBinOverflows` 计数器（锚点 A7）。

#### 6.4.4 G3d · MASK 与植被（前置阻塞）

**客观前置未就绪：** 经核对[植被工作线](../history/workstreams/vegetation.md)（状态：模块 A/B 仅完成设计，尚未开工无生产代码），方案甲（植被遮挡体积）依赖的树冠包络与原型密度数据尚不存在；方案乙（coverage SDF）涉及修改 cooker / OEGPACK（触发停问条件）。本轮不强行伪造占位数据，G3d 在植被模块 B 提交后另行开卡推进。

#### 6.4.5 G3e · 发光体采样（可选，延后）

问题：小而亮的自发光面只能靠余弦反弹射线碰到，噪声大。方向：衰减扫描时，把 `luminance(Le) × cell 面积` 超过阈值的 cell 压进一个有界的发光 cell 列表（`atomicAdd`）；G3b 的 RIS 候选里混入 `M_e` 个发光 cell，与局部灯统一采样。G1 删除的 `emissionBounds` GPU 表，在这里作为诞生阶段的预筛选恢复。**是否做，取决于 G2 / G3b 之后的画面**：自发光面积大的场景，余弦射线已经足够。

### 6.5 G4 · 镜面与资格（方向级设计）

**前提：** G2 闭合；G4a 还需要 G3a（否则动态物体会出现在镜面兜底里却不在 World 中，口径不一）。

| 子模块 | 方向 | 确定的部分 | 待定 |
| --- | --- | --- | --- |
| **G4a 粗糙镜面兜底** | **已定稿实现**：在 `SssrRuntime.encode()` 的 `intersect` 与 `temporal` 之间插入可选 `giFallback`（不改 `sssr_intersect.ts` 与 NativeSurface 绑定 17/18/19），按 `r_lo = 0.25` / `r_hi = 0.60` 分三段：`r < 0.25` 保留 Native baseline；`0.25 ≤ r < 0.60` 走 Compact Indirect（`4096` perf / `8192` quality，~0.75 MiB 队列，12 存储缓冲 ≤ 16）调用 `gi_world_trace` + `gi_world_radiance`；`r ≥ 0.60` 直接在反射方向求值 Screen Probe SH-L1 写回 `set.raw`，复用 SSSR 时空降噪与 `sssr_composite` | 锚点 A2/A3/A6/A7 全守恒；`Unknown` / 未就绪保留 `raw.a = 0`（无黑洞）；未启用 GI 或未就绪时零开销 | 真机 1650 Ti 帧耗时与画质验收 |
| **G4b 2060S 资格** | `quality` 档整机实测：静止、移动、冷启动、换光；同构建 on/off 配对 | 门槛结构沿用 G2 #4–#7 | 门槛数值要等拿到 2060S 整机 |
| **G4c 远场辐亮度 probe（条件）** | SDF 射线在 `R_near` 处截断，远段改读世界空间方向辐亮度 probe（§4.2） | 进入条件：实测 coarse 段超过 SDF 成本的一半 | 是否需要做 |
| **G4d 场景级预计算档（远期）** | 把 cell 当传输节点做离线传输（Enlighten 式），作为静态场景的可选档 | 复用 cell 键（锚点 A4） | 是否立项 |
| **G4e 更多场景** | Bistro 资产重新获取；植被场景 | 每个场景跑同一套 G2 验收 | 资产来源 |

### 6.6 能力与分档总览（目标态）

用户的目标是"极致高性能 + 高效果"。按 EEngine 的定位，这个目标分两档兑现，而不是一套参数通吃：

| 能力 | `performance` 档（G1–G4 建设期定义） | `quality` 档（G1–G4 建设期定义） | 引入模块 |
| --- | --- | --- | --- |
| 太阳 + 天空多次反弹、离屏颜色 | ✓ | ✓ | G1 + G2 |
| 屏内接触细节 | 16 px probe（4 spp） | 16 px probe（8 spp） | G2 |
| 不漏光（≥ 10 cm 墙） | ✓ | ✓ | G1 |
| 局部灯间接光 | 只取最近的若干盏（待定） | ✓ | G3b |
| 运动物体不打断 GI | ✓（运动物体只作为接收者） | ✓ | G3a |
| 大实例数 / 植被遮挡 | ✓（体积近似） | ✓ | G3c / G3d |
| 粗糙镜面兜底 | probe SH 段 | 加射线段 | G4a |
| 建设期阶段性增量上限（现役已被 Roofline 账本取代） | G2 历史上限 ≤ 6 ms 硬门 / ≤ 4 ms 目标 | 2060S 实测校准 | — |

> 注：上表毫秒数为 2026-11 G2–G4 首次连通阶段的准入护栏；现役生产性能考核已废除固定毫秒配额封顶，统一按 [统一性能与画质度量账本](../performance/README.md) 逐 Pass 硬件 Roofline 物理下限（$T_{\text{floor}}$ / $\eta$）与动态长尾同账执行。

### 6.7 G5 · C-WebGPU 动态稳态架构升级（详细设计）

**动因与架构诊断：** G2–G4a 闭合后，在 RTX 2060 SUPER 上对 `integrated/sponza` 做连续帧动态归因（`gi-diffuse` 开关 FSR3/TAA 对比：`0.198%` vs `0.095%`）并与 [AMD GI-1.0 / Capsaicin](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin/)、[FidelityFX Brixelizer GI](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK) 及 [UE5 Lumen](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) 横向对表后，确认剩余动态边缘微闪与低频爬行源于 4 项架构天花板，而非局部调参可解：
1. **无像素级 GI 时域降噪 Pass**：16×16 粗探针单帧双边插值直出给 `NativeSurface`，运动时 16 px 格网边界逐像素跳变，被迫由后置 FSR3/TAA 硬扛；
2. **固定 16×16 网格无加密与抖动**：细柱子、栏杆与拱门折角频繁跨前后景深度，单 tile 代表权逐帧切换引发边缘爬行；
3. **`4 spp` 无引导均匀半球采样**：原始信噪比偏低，迫使粗探针端叠超大半径滤波，移动时形成低频蠕动；
4. **`GiSurfaceCache` 已有世界空间 `E_ind / E_loc` 却未用于主表面去遮挡兜底**：快速绕柱露出新墙面时只能跨 tile 借邻居或等历史重聚。

**目标架构（C-WebGPU 版：三层分工，完全遵守锚点 A1–A8）：**

```text
World（GiWorldSdf + GiSurfaceCache，零新增显存，零改 cell 键）
  ├─ gi_world_trace(o, d, t_max)
  ├─ gi_world_radiance(p, n)         -> 二次射线命中点出射光 L_o
  └─ gi_world_irradiance(p, n) [新增] -> 只读查询已收敛 E_ind/E_loc，供主表面去遮挡 O(1) 兜底
        ▼
View · 探针层（GiScreenProbes，8×8 帧间抖动网格 + 1/2 棋盘格分帧更新 + SH-L1 Ray Guiding）
  ├─ Pass 1   Place (8×8 抖动放置 + 同面多数投票)
  ├─ Pass 2A  Screen Trace + Compact（仅活跃棋盘格探针发射 4/8 spp，SH-L1 MIS 引导采样）
  ├─ Pass 2B  Indirect World SDF Trace + Screen-Hit Resolve（沿用三段式 Compact Indirect）
  ├─ Pass 3A  SH-L1 投影（含 MIS 1/pdf 权重与 firefly 钳位）
  ├─ Pass 3B  3×3 预滤波（同时为本帧未追踪的半数棋盘格探针从 4 个活跃正交邻居重建首帧信号）
  └─ Pass 3C  8×8 探针级时域重投影（轻历史融合，供下一帧 Ray Guiding 与像素层输入）
        ▼
View · 像素级时空降噪层（GiScreenProbes Pass 5A / 5B，输出分辨率 div=4 perf / div=2 quality）
  ├─ Pass 5A  Pixel Resolve + Temporal Reprojection + 3×3 方差钳位 + gi_world_irradiance 去遮挡兜底
  └─ Pass 5B  1-Pass 紧凑保边空域滤波（radius=1，直接写入 outSh0 / outSh1 / outMeta）
        ▼ 绑定 17/18/19（格式与位打包 100% 不变，锚点 A6 守恒）
NativeSurface + GiRoughSpecular（自动按 textureDimensions 自适应 div=4 / div=2，零重编译）
```

#### 6.7.1 关键算法与开源移植映射

1. **8×8 帧间抖动屏幕探针 + 1/2 棋盘格分帧更新（参照 [AMD GI-1.0](https://gpuopen.com/download/GPUOpen2022_GI1_0.pdf) `screen_probes.hlsl`）**：
   - 将 `GI_SCREEN_PROBE_TILE` 由 `16` 升级为 **`8`**（1080p 下 `240×135 = 32,400` 探针，空间密度 4×；720p 下 `160×90 = 14,400` 探针）。
   - 每帧按 R2 准随机序列在 `8×8` tile 内抖动选点，若命中 1 px 深度离群点再触发同面多数投票回退。
   - 采用 `((probeCoord.x + probeCoord.y + frameIndex) & 1u) == 0u` 的 **1/2 棋盘格分帧更新**：活跃半数探针每帧发射 `4 spp`（`performance`）或 `8 spp`（`quality`），**每帧总射线数与 G2 几乎完全持平**（1080p `performance` `64,800` 槽位中活跃 `32,400` 条，`quality` 活跃 `64,800` 条；Compact Indirect 队列仅承载活跃射线）。非活跃探针的 4 个正交邻居保证全部为本帧活跃探针，经 Pass 3B 与时域累积无缝衔接。
2. **SH-L1 辐亮度引导重要采样（Ray Guiding + MIS）**：
   - Pass 2A 读取上一帧 `tempSh0[prev] / tempSh1[prev]`（按 `prevViewProjection` 重投影后的探针坐标），提取 Rec.709 亮度加权的主入射方向 `L_dom` 与方向集中度 `kappa = clamp(|L_vec| / max(L_dc, 1e-6), 0, 0.85)`。
   - 当 `kappa > 0.15` 且 `dot(L_dom, n) > 0.1` 时，采用 **50% 均匀半球 + 50% 围绕 `L_dom` 的余弦幂瓣（Phong/vMF 近似）混合分布**，并在 `rayDirs[idx].w` 写入 MIS 权重 `w = clamp(1 / (2π · pdf_mix), 0.25, 4.0)`（单样本 firefly 硬钳位）。Pass 3A 按权重归一化投影至 SH-L1，无偏压低高对比走廊方差。
3. **世界空间接收辐照度兜底 `gi_world_irradiance(p, n)`（锚点 A2 / A4 零新增显存）**：
   - 在 `gi_surface_cache.ts` 新增只读入口 `gi_world_irradiance(p, n) -> GiWorldIrradiance { diffuse: vec3f, ready: bool }`，复用既有 `keys/life/indirect/local`（含 `±1` 跨 LOD 只读回退，零原子写入），当 `state == READY && indirect.w >= 1.0` 时直接返回世界稳定的 `D_world = (E_ind + E_loc) / π`。
   - Pass 5A 在像素遭遇**无匹配屏幕探针**或**快速去遮挡（`prevHist < 1.5 && probeConf < 0.35`）**时 O(1) 查表并以各向同性 SH-L1 注入，彻底消除柱缘黑条与转镜去遮挡暗闪。
4. **独立像素级时空降噪（Pass 5A + 5B，参照 SVGF / ReBLUR 与 [Brixelizer GI](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)）**：
   - 分辨率按档位自动缩放：`GI_PIXEL_DENOISE_DIV = 4`（`performance`，1080p `480×270`，空间精度已是 G2 的 16×）与 `2`（`quality`，1080p `960×540` / 720p `640×360`，空间精度为 G2 的 64×）。
   - **Pass 5A（Pixel Resolve + Temporal）**：从 `depth` + `visibility` 精确重建当前像素的世界位置与几何法线；从 `8×8` 探针网格做 2×2 双边插值（失败或去遮挡时混合 `gi_world_irradiance`）；按 `prevViewProjection` 重投影读取上一帧 `pixelSh0[prev]/pixelSh1[prev]/pixelMeta[prev]`，执行严格平面距离 + 法线门控与 **3×3 邻域亮度方差钳位（clip-to-AABB）**，写回 `pixelSh0[cur]/pixelSh1[cur]/pixelMeta[cur]`。
   - **Pass 5B（1-Pass 紧凑保边空域滤波）**：3×3 双边保边滤波（depth + normal + luminance stopping），直接写入输出 `outSh0 / outSh1 / outMeta`（绑定 17/18/19）。同步移除 `NativeSurface` 中为 16×16 粗网格打补丁的 2-tile 外环跳跃代码，恢复轻快干净的 2×2 + 内 8 邻域采样。

#### 6.7.2 Cost Card（G5 显存与帧耗时预算，1080p Sponza）

| 资源 / 阶段 | performance（`8×8` 1/2 棋盘格 + `div=4` `480×270`） | quality（`8×8` 1/2 棋盘格 + `div=2` `960×540`） |
| --- | ---: | ---: |
| 8×8 探针纹理与缓冲（较 G2 增幅） | +2.8 MiB（探针纹理 4×，射线队列因 1/2 棋盘格不变） | +3.2 MiB |
| 像素级降噪双缓冲 + 输出（`pixelSh0/1/Meta[2]` + `outSh0/1/Meta`） | **+14.8 MiB**（`480×270 × 120 B`） | **+59.3 MiB**（1080p）/ **+26.4 MiB**（720p） |
| `gi_world_irradiance` 世界缓存新增显存 | **0 MiB**（复用 `GiSurfaceCache`） | **0 MiB** |
| **GI 总显存估算（1080p）** | **≈ 93.4 MiB**（`GiScreenProbes` 实算 `28.21 MiB`，满足 `≤ 96 MiB` 目标） | ≈ 174 MiB（720p ≈ 141 MiB） |
| 探针追踪（活跃射线数与 G2 持平） | ≈ 0.85 ms @1650 Ti | ≈ 0.95 ms @2060S |
| 像素级 Resolve + 时空降噪（Pass 5A + 5B） | ≈ 0.45–0.65 ms @1650 Ti | ≈ 0.80–1.10 ms @2060S |
| 省下的粗探针 3-pass à-trous 与 NativeSurface 2-ring 回退 | −0.25 ms | −0.25 ms |
| **GI 总增量目标** | **≤ 4.0 ms @1650 Ti**（硬门 ≤ 6.0 ms） | **≤ 3.8 ms @2060S** |

#### 6.7.3 跨模块锚点守恒核对

| 锚点 | G5 遵守情况 |
| --- | --- |
| A1 变化源分开判定 | 保持不变，`lightingResponse` 同步驱动探针层与像素层历史上限 |
| A2 World 入口 | 仅在 `gi_surface_cache.ts` 新增同源只读入口 `gi_world_irradiance(p, n)`，不暴露内部数组给 View 业务 |
| A3 三态语义 | `gi_world_irradiance` 严格返回 `ready: bool`，未就绪绝不当 0 |
| A4 cell 键与字段 | 零改键、零新增字节（56 B/cell 不变） |
| A5 每 serial 一次 World | 保持不变，无 CPU 回读 |
| A6 绑定 17/18/19 | 格式与打包布局 100% 不变，仅分辨率升级为 `div=4 / div=2` |
| A7 每阶段有界 | 8×8 网格、1/2 棋盘格射线池、像素降噪网格全部静态有界 |
| A8 实例三类 | 保持不变 |

### 6.8 G6 · 8×8 八面体方向域屏幕探针与稀疏世界辐亮度缓存（路线 A，2026-11-30 用户批准）

在 `gi-lab` 自由漫游实景压测中，G5-C（`8×8` 棋盘格 2 spp 盲追 + SH-L1 单瓣 MIS + 64 px 标量 À-Trous 模糊）暴露了结构性天花板：暗墙存在 150–250 px 云团与慢收敛。2026-11-30 用户批准按**路线 A**分两阶段重构（`G6-P` 验证原型 → `G6-W` 稀疏世界辐亮度缓存），100% 复用 `GiWorldSdf` / `GiSurfaceCache` / `GiLightGrid` 并严格守恒锚点 A1–A8 与绑定 17/18/19 ABI：

#### 6.8.1 G6-P（阶段 1 · 8×8 八面体方向域屏幕探针与表面缓存降噪）

1. **屏幕探针 8×8 半球八面体方向缓存（`GiScreenProbes` + `gi_screen_probe.ts`）**：
   - 探针网格回归 `16×16 px`（1080p `120×68 = 8,160` 探针，**取消 1/2 棋盘格空洞**），每探针配备 `8×8 = 64` 方向半球八面体图集 `octHistory[0..1]`（`rgba16float`，`.rgb = radiance * 1024`，`.a = encodedHitDist`：`<0` Unknown、`0..2048` 真实命中距离、`≥4096` Sky/Escape），1080p 乒乓两张合计 `7.97 MiB`；
   - **双向共享紧缩队列（`rayQueue`）**：`miss` 自 `0` 向上、`screenHit` 自 `qLen - 1` 向下写入同一 `maxRays × 32 B` 缓冲（数学上 `miss + hit ≤ maxRays` 永不碰撞），配合 `8 B` `raySamples` 与 `4 B` `rayDirs`，1080p `performance` 档 `GiScreenProbes` 总显存压至 **`29.02 MiB ≤ 30 MiB`**（全量 GI `≤ 96 MiB`）；
   - **零萤火虫八面体优先刷新（Pass 2A）**：`performance` `16 spp` / `quality` `32 spp`，通过 5-tap 共面平均读取上一帧 `4×4` 粗块亮度，将最亮 2 块共 8 个精细方向格每帧全刷（4× 采样率），其余 14 粗块无碰撞轮询覆盖，**无 `1/pdf` 权重故数学上杜绝萤火虫**；
   - **等时间常数方向格时域（Pass 3A）**：`1 WG (8×8) = 1 探针`，按方向格刷新周期匹配墙钟 EMA 时间常数消除非对称刷新偏差，保留连续缺样历史退出（锚点 A3）；
   - **共享内存 25-tap 视差感知方向域复用直接积分 SH-L1（Pass 3B）**：`1 WG (8×8) = 1 探针`，内环 `3×3` + 外环 `16` 远场（`t ≥ 2 m`）共面邻探针经平面距离、中点遮挡、命中点视差重投影与背面剔除门控后，按单离群点截尾均值去孤立亮斑，在共享内存做 6 步树归约并按精确半球立体角雅可比 $\mathrm{d}\Omega = 0.5\,\mathrm{d}e_x\,\mathrm{d}e_y / \|\mathbf{v}\|^3$ 直接积分出 UnifSH-L1；**彻底删除 G5-C 的 3 遍 64 px 标量 À-Trous 模糊**；
   - **轻量像素保边输出（Pass 5A + 5B）**：`maxPixelHist = 8` + 紧凑 `3×3` 保边滤波输出至绑定 17/18/19（锚点 A6 不变）。
2. **世界表面缓存方差治本（`gi_surface_cache.ts`）**：
   - `G6-P` 证伪诊断发现 `GiSurfaceCache` 在 7 万 cell 下 `U_CELLS = 4096` + 单条未分层反弹射线导致暗墙 cell 中位样本数仅 `3`、`E_ind` 变异系数高达 `382%–670%`；
   - 升级为 `U_CELLS = 8192`、`N_MAX = 32`、每 cell 更新追踪 **2 条对偶分层余弦反弹射线**，并在 `gi_world_radiance(p, n)` 中对 `E_ind` 叠加同轴同 LOD 的 `2×2` 切平面只读滤波（直射太阳 `V_sun` 与 `albedo` 保持单 cell 锐利不渗色）。

#### 6.8.2 G6-W（阶段 2 · 稀疏世界辐亮度缓存 WRC 与 1080p 6 ms 性能收口，2026-12-01 实机闭合）

1. **稀疏世界辐亮度缓存（`GiWorldRadianceCache` + `gi_world_radiance_cache.ts`，DevTools scope `228`）**：
   - 2 级相机中心环形 Clipmap（`12×6×12 × 2 = 1,728` 世界探针，格距 `L0 = 2.0 m` / `L1 = 4.0 m`，`576×192 rgba16float` 全向 `8×8` 八面体图集，实测显存 **`1,018,704 B = 0.972 MiB ≤ 1.10 MiB`**）；
   - 单 WG 256 线程 5 层严格优先级调度器（`gi_wrc_select`）：按需屏幕标记（Tier 0）→ 近场 360° 主动预热（Tier 1/2）→ 换光可见探针急刷（Tier 3）→ 稳态刷新（Tier 4，稳态上限 `STEADY_UPDATES = 16`、冷启动/换光上限 `MAX_UPDATES = 128`），实心/未就绪槽施加 16/64 帧冷却防饥饿；
   - `gi_wrc_update` 结合 SDF 表面推离偏移与全向 64 射线（首次/换光）或 32 射线棋盘格交替（稳态刷新），`gi_wrc_sample` 采用确定性 4 角加权三线性插值 + 穿墙距离门控（`visDist < distPQ - 0.18`）+ `UNKNOWN` 语义守恒（锚点 A3）。WRC 严格位于 `GiSurfaceCache` 下游（表面缓存反弹射线直追 SDF，杜绝冷启动暗锁）。
2. **短程截断与 1080p 6.0 ms 全链路收口**：
   - 屏幕探针 `performance` 档校准为 **`8 spp`**（`120×68×8 = 65,280` 射线，`@workgroup_size(64)` 每 WG 8 探针，`screenBytes = 27.04 MiB`；`quality` 保持 `32 spp`）；Pass 1 探针放置收口为 4 正交邻域平滑判定与 4 象限共面多数投票（`scope 241` 降 45%）；Pass 2A 采用 3-tap 交替十字亮度采样 + `top-1` 块每帧 2 条对角射线（2 帧全刷）+ 6 条轮转（10 帧周期）；Pass 3A 将 `8 spp` `maxHistory` 升至 `96` 消除 `cellHits` 截断导致的高方差，Pass 3B 收口为共享内存预载切空间基的紧凑 `3×3` 视差方向复用并修正 `1024×` 内部尺度的火萤截尾阈值，Pass 5A 将 `bilin <= 1e-4` 早退前置到 `meta` 纹理读取之前，Pass 5B 升级为 `10×10` 共享内存 `5-tap` 十字滤波；
   - `NativeSurface`（`native_gi_sample`）升级为最近角 **3-tap 重心三角线性插值**（半分辨率权重 `0.50 / 0.25 / 0.25`，完全各向同性且 $C^0$ 线性精确，省 25% 1080p SH 带宽，`scope 193` 降 `-0.19 ms`），并保留 8 邻域深度/法线兜底与 `raw_nd >= -0.05` 折痕防穿墙；
   - Pass 2B1 将近场 SDF 截断半径定标为 **`R_near = 8.5 m`**（兼顾拱廊柱洞零视差误差与减少失败回退，较 `3.5 m` 更快更准），远场 `> 8.5 m` O(1) 查 `gi_wrc_sample`（未就绪优雅续追 SDF）；
   - `GiSurfaceCache` 采用 `U_CELLS = 4096` + 单条由 `frameIndex` 驱动的 **R2 准随机低差异（QMC）**余弦半球反弹射线（`N_MAX = 32`，避免 `unready/UNKNOWN` 命中锁死方向），零额外开销压低暗墙偏色方差并消除热传导式写时扩散拖尾；`GiWorldSdf` 在冷启动首轮合成完成后将稳态漫游每帧合成预算限幅至 `128` 砖（`scope 317` P95 由 `0.787 ms` 降至 `0.356 ms`）；`GiWorldRadianceCache` / `GiScreenProbes` / `GiSurfaceCache` 全面缓存静态 `GPUBindGroup`、`GPUTextureView` 与 `ArrayBuffer` 复用缓冲，并将 dummy 环境纹理改为实例级所有权随 `retire()` 销毁；
   - **实机终测（NVIDIA Turing，1920×1080 Sponza，0 GPU 错）**：9/9 GI+MultiView 硬件 oracle 全绿——`gi-g2-sponza` 全门通过（3 机位均 **`0` 黑块**、覆盖 `99.90%–100.00%`、静态 64 帧 CV **`0.0376`**（中位数 `0.0208`）、Dolly **`0.0315`** / Pan **`0.0447`**、冷启动 `0.139 s`、换光 **`0.174 s / 0.642 s`**、240 对 ABBA 性能 **`P50 = 4.77 ms / P95 = 5.48 ms ≤ 6.0 ms`**、`scope 242 = 1.09 ms`、全量 GI 显存 `63.99 MiB ≤ 96 MiB`），`gi-screen-probe`、`gi-surface-cache`（8/9，漏光 `0.115%`）、`gi-g3a/g3b/g3c`、`gi-g4a-rough-specular`、`gi-toggle`、`multi-view` 全过。

### 6.9 G7 · 细长折角孤岛与移动态漏光根治架构重构（详细设计）

#### 6.9.1 根因证伪与 GI-off 对照结论（基于基线 `c3cc350e`）

在 `examples/integrated/sponza/index.html`（`performance` 档，1920×945，60 FPS）实机漫游录屏中，走廊暗部的石墙牛腿（corbel）、门框立边与拱肋立面在相机移动时反复出现局部刺眼亮斑（例如连续帧 `41.3s -> 41.5s -> 41.7s` 同一前景牛腿先爆亮再熄灭、随后上方拱肋突然暖黄爆亮，帧间局部跳变 `max_diff = 255`）。**同场景关闭 GI 后实测录屏确认：上述全部亮斑 100% 消失**，彻底排除 VSM 缺页、模型几何裂缝与纯 SSSR 导致的假阳干扰，证实问题 100% 位于 GI 及其消费链路内部。

逐行审计 `c3cc350e` 全链路（World SDF → Surface Cache → WRC → Screen Probes → Rough Specular → NativeSurface）后，确认此前仅调采样率/滤波权重无效的根本原因在于 **三条相互放大的结构性缺陷**：

1. **结构性孤岛（细长折角绕过全部稳压层）**：
   - **Pass 1 (`gi_screen_probe.ts:338-401`)**：固定 `16×16` 屏幕网格滑过宽仅 `10~30 px`、法线与身侧平墙正交（`dot ≈ 0`）的牛腿与门框时，Pass 3A 时域重投影每 1~2 帧因 `nd < 0.72` 失效（`hist = 1` 零历史）；
   - **Pass 3B / 3C / 3D (`gi_screen_probe.ts:1589, 1737, 1837, 1963`)**：共面复用与离群火焰点裁剪均要求 `nDot >= 0.78~0.90` 且 `tapCount >= 4`，牛腿/门框宽度仅 1~2 探针导致 `tapCount = 1`，离群裁剪从未触发；
   - **Pass 3E `GiBrickSh` (`gi_screen_probe.ts:27-30, 2024-2194, 2412`)**：现役 `32×16×32` 单法线世界砖每砖仅存 1 个平均法线 `outN`。同一 `0.75 m` 砖内平墙（`+X`）探针数量远多于牛腿（`-Z`），平墙法线彻底覆盖砖法线；Pass 5A 查询牛腿像素时 `dot(brickN, geoN) = 0 < 0.35` 直接拒绝（`hasBrick = false`），导致世界空间稳压层在所有折角上 **100% 失效**；
   - **Pass 5B SVGF À-Trous (`gi_screen_probe.ts:2796`)**：要求 `relD <= 0.10 && nDot >= 0.80`，在细折角上同样零滤波。
2. **物理漏光源头 × 走廊 `262×` 自动曝光放大**：
   - `examples/integrated/sponza/preset.ts` 在暗走廊的实测自动曝光为 `131×` 叠加 `+1 EV`（总增益 `~262×`）。暗走廊真实间接光仅 `~0.001–0.003` linear，室外天空与阳光墙面达 `2.0–10.0` linear（高 `1000–3000×`），只要 1 根射线逃逸或穿墙即直接爆白；
   - **漏口 A（固定 `0.1 m` 法线外推）**：`gi_screen_probe.ts:819` 写死 `origin = pos + n * 0.1`，在牛腿拐角与门框内侧会把起点推出薄石块/接缝；而 `gi_world_sdf.ts` 为无符号 SDF，射线穿出后直接命中室外天空或中庭阳光墙；
   - **漏口 B（移动时 Fine SDF 滚动断供）**：`GiWorldSdf.ts:366` 稳态合成预算仅 `128` 砖/帧且按无方向距离排序，相机每前进 `0.7 m` 需清空 `23×23 = 529` 块 Fine 砖（滞后 4+ 帧），`gi_world_trace.ts:359` 遇到 Fine `UNKNOWN` 直接降级到 `0.4 m` Coarse SDF，无法遮挡薄拱肋/牛腿；
   - **漏口 C（静态锁被 FSR3/TAA 抖动击穿 + WRC 跨墙边界）**：`GiScreenProbes.ts:964-976` 用含子像素抖动的 `viewProjectionMatrix` 判定 `cameraStatic`，导致开启 FSR3/TAA 时静止态也长期误判为移动态；`gi_world_radiance_cache.ts` 的 `8×8` 深度可见性门控（`45°/格`）在 `2 m` 间距下跨薄墙偏松。
3. **镜面反射天空放大器**：
   - **`gi_rough_specular.ts:262`**：`let indoorOccluded = probeValid && bSkyVis < 0.06`——当薄边/牛腿缝隙处 `probeValid == false` 时，竟然被判为**非室内遮蔽**，允许 Tier 2 粗 SDF 逃逸射线把全亮天空直接写入 SSSR；
   - **`native_surface.ts:444-456` (`native_gi_specular`)**：未按探针置信度 `probe.visibility.a` 门控 `raw_vis`，孤立低历史探针只要 `skyVis > 0.06` 即向牛腿/门框混入未遮蔽天空 IBL。

**明确否决的死胡同（施工中禁止复辟）：**
- ❌ 仅靠提高 `spp`、改 `4×4`/`8×8` 或调 Pass 3A/5A/5B 滤波权重（无法解决单法线砖失效与物理漏光）；
- ❌ 将 `GI_WRC_NEAR_RADIUS` 从 `8.5 m` 回调至 `3.0–3.5 m`（`G6-W` 实机日志已证伪：4 m 拱廊内提前截断会加重柱洞视差与跨墙漏光）；
- ❌ 保留每砖单平均法线的 `GiBrickSh`（必然在墙-牛腿/门框正交接缝处被平墙法线覆盖失效）。

---

#### 6.9.2 目标架构总览（三层防线与完整数据流）

本重构参照 [AMD FidelityFX Brixelizer GI](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/) 的方向分面世界砖缓存（6-Face Oriented Irradiance Cache）与 [UE5 Lumen (SIGGRAPH 2022)](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) 的近远场边界隔离思路，**100% 遵守跨模块锚点 A1–A8 与绑定 17/18/19 ABI**，形成三层闭环防线：

```text
[层 2 · 物理漏光封堵]
  ├─ GiWorldSdf.ts: 视锥前方加权滚动排序 + Fine 滚动稳态预算 256 砖/帧（消除前方 Fine UNKNOWN 掉粗级）
  ├─ gi_screen_probe.ts (Pass 1 / 2A):
  │    ├─ 非抖动相机位姿判静态（修复 FSR3/TAA 击穿 Pass 1 静止锁定）
  │    └─ 双阶段安全起点：屏幕 HiZ 用近距微偏 0.025..0.04 m；SDF 交接用 0.075 m 法线偏移（> 0.06 m 命中阈且防穿薄壁）
  └─ gi_world_radiance_cache.ts: 锁定 R_near = 8.5 m + 收紧跨墙可见性门控（vMin < distPQ - 0.35 / visDist < distPQ - 0.20）
        ▼
[层 1 · 6 轴分面世界砖缓存 GiBrickSh6 + 孤立折角探针治理]
  ├─ Pass 3B (gi_screen_probe_oct_spatial_sh):
  │    └─ 对共面邻居不足的孤立探针（tapCount < 3u）施加保守亮度/skyVis 门控并标记低支撑置信度
  ├─ Pass 3E1 (gi_brick_sh_inject):
  │    └─ 24×12×24 × 6 轴分面环形砖（0.75 m 格距，18×9×18 m，41,472 面槽）；
  │       按主轴 gi_brick_axis(n) ∈ [0..5] 独立原子注入（14×i32/槽，安全定标 scale=4*wF，零溢出），高历史探针权重最高 16:1
  ├─ Pass 3E2 (gi_brick_sh_resolve):
  │    └─ 每面槽独立 EMA 稳压（steady α=0.16 / lightingResponse α=0.70），±X/±Y/±Z 永不互相覆盖
  └─ Pass 5A (gi_pixel_temporal_resolve):
       └─ Ambient-Cube 6 面基查询（按 geoN.x²/y²/z² 最多采 3 个同号朝向面，轴对齐墙仅 1 面，45° 牛腿斜面平滑混合）；
          对新露/孤立探针执行砖基亮度钳位（≤ max(2.2×brickLum, 1e-4×1024)）与 skyVis 钳位 + Brixelizer 主基底交接（85% → 10%）
        ▼ 绑定 17/18/19（ABI 零改动，锚点 A6）
[层 3 · 镜面反射天空泄漏封堵]
  ├─ gi_rough_specular.ts: probeValid == false 时默认保守遮蔽（indoorOccluded = !probeValid || bSkyVis < 0.08），禁粗 SDF 天空逃逸
  └─ native_surface.ts (native_gi_specular): 按探针置信度 probe.visibility.a 门控 skyVis（smoothstep(0.25, 0.70, conf)）
```

---

#### 6.9.3 第一层详细规格：6 轴分面世界砖（`GiBrickSh6`）与孤立探针防脉冲

1. **网格与寻址（`engine/src/shaders/gi/gi_screen_probe.ts`、`engine/src/render/gi/GiScreenProbes.ts`）**：
   - 常量定稿：`GI_BRICK_SH_DIM_X = 24`、`GI_BRICK_SH_DIM_Y = 12`、`GI_BRICK_SH_DIM_Z = 24`、`GI_BRICK_SH_FACES = 6`、`GI_BRICK_SH_SPACING = 0.75`（覆盖 `18 × 9 × 18 m`，相机前方 `9 m`，与 `R_near = 8.5 m` 精准对齐）；
   - 总面槽数：`GI_BRICK_SH_CELLS = 24 × 12 × 24 = 6,912` 砖，`GI_BRICK_SH_SLOTS = 6,912 × 6 = 41,472` 面槽；
   - 主轴映射 `gi_brick_axis(n: vec3f) -> u32` 与 `gi_surface_cache_axis(n)` 保持 100% 同构（`0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z`）；
   - 环形槽索引：`gi_brick_face_slot(c: vec3i, axis: u32) -> u32 = ((rz * DIM_Y + ry) * DIM_X + rx) * 6u + axis`。
2. **缓冲布局与定点数防溢出证明（零新增存储缓冲槽位）**：
   - `brickMeta`：`array<vec4i>`，`41,472 × 16 B = 0.633 MiB`（`.xyz = bCoord`，`.w = age ∈ [0..64]`）；
   - `brickSh0`：`array<vec4u>`，`41,472 × 16 B = 0.633 MiB`（`pack2x16float` 存 `sh_r`、`sh_g`，1024× 内部尺度）；
   - `brickSh1`：`array<vec4u>`，`41,472 × 16 B = 0.633 MiB`（`.xy` 存 `sh_b`，`.z` 存 `pack2x16float(skyVis, 1.0)`，`.w` 预留 `0u`）；
   - `brickAccum`：`array<atomic<i32>>`，因每槽已绑定唯一主轴，**省去原 3 个法线累加字**，从 `17` 字缩至 **`GI_BRICK_SH_ACCUM_WORDS = 14`**（12 个 SH-L1 + 1 个 `skyVis` + 1 个 `weightSum`）：`41,472 × 14 × 4 B = 2.215 MiB`；
   - **合计显存**：`4.11 MiB`（较 `c3cc350e` 单法线砖 `1.81 MiB` 仅增 **`+2.30 MiB`**）；
   - **防 `i32` 溢出证明**：注入前将 `sh_r/g/b` 钳至 `[-16000.0, 16000.0]`，权重 `wInt = clamp(i32(round(sc.y * saturate(rh.y * 16.0) * 16.0)), 1, 16)`，定标 `scale = 4.0 * f32(wInt)`；单探针最大原子增量 `16000 × 64 = 1,024,000`，单面槽可安全容纳 `> 2,000` 个满权探针并发累加而永不溢出 `2,147,483,647`。
3. **Pass 3E1 注入过滤（防脏探针污染世界砖）**：
   - 仅当 `sc.y >= 0.45 && rh.y >= 0.03`（至少具备多帧历史与有效覆盖）时才允许高权注入；若为新露低历史探针（`rh.y < 0.03`），仅在目标面槽尚未建立历史时以最小权重 `wInt = 1` 参与初始化，绝不让单帧漏光孤岛探针污染已收敛砖面；
   - 注入位置 `worldPos = geom.positionDepth.xyz + geom.normalValid.xyz * 0.12`，写入 `gi_brick_face_slot(bCoord, gi_brick_axis(gn))`。
4. **Pass 3E2 稳压解析（`gi_brick_sh_resolve`）**：
   - `dispatchWorkgroups(ceil(41472 / 64))`（`648` WG，耗时 `< 0.03 ms`）；
   - 直接按 `slot / 6u` 还原环形砖坐标 `bCoord`；当 `prevMeta.w > 0 && all(prevMeta.xyz == bCoord) && resetHistory == 0u` 时直接做同面 EMA（`alpha = select(0.16, 0.70, lightingResponse != 0u)`，`outAge = min(prevMeta.w + 1, 64)`），无需再做法线点积覆盖判定。
5. **Pass 5A Ambient-Cube 6 面基三线性查询 + 孤立探针钳位**：
   - 查询权重 `axisW = geoN * geoN`（满足 `axisW.x + axisW.y + axisW.z == 1.0`），对应 3 个同号面 `ax = select(1u, 0u, geoN.x >= 0.0)`、`ay = select(3u, 2u, geoN.y >= 0.0)`、`az = select(5u, 4u, geoN.z >= 0.0)`；
   - 仅遍历 `axisW[k] >= 0.02` 的有效轴（轴对齐墙面/天花板/地面与直立牛腿面只查 **1 个轴 = 8 角**，45° 雕花/倒角平滑混合 2 个轴，彻底消除法线越过 45° 的跳变与平墙法线覆盖）；
   - 位置偏移与注入对齐：`bPosF = (worldPos + geoN * 0.12) / GI_BRICK_SPACING - vec3f(0.5)`；
   - **孤立/新露探针脉冲钳位与主基底交接**（当 `hasBrick && hasCur` 且 `lightingResponse == 0u`）：
     - 亮度上限：`spikeCap = max(brickLum * 2.2, 1e-4 * GI_PROBE_INTERNAL_SCALE)`，超出时按 `spikeCap / curLum` 缩放 `cur_r/g/b`；
     - 天空可见度上限：当 `curHistNorm < 0.15` 或 `curConf < 0.55` 时，`curSky = min(curSky, brickSky + 0.08)`，彻底封死单帧逃逸射线把孤立牛腿 `skyVis` 抬高；
     - 交接权重：`probeConv = saturate(curHistNorm * 10.0) * saturate((curConf - 0.20) / 0.65)`，`brickW = mix(0.85, 0.10, probeConv)`（换光期降为 `0.15` 保持 `< 0.7 s` 响应）。
6. **Pass 3B 孤立探针防脉冲（`gi_screen_probe.ts:1638-1796`）**：
   - 统计有效共面邻探针数 `coplanarCnt`（不含中心自身）；
   - 当 `coplanarCnt < 2u`（典型牛腿/门框/拱肋孤岛）且当前探针历史较短（`wg_center_hist < 4.0`）时：
     - 降低输出 `confidence` 乘以 `0.55`（明确向 Pass 5A 发出“该探针缺乏共面支撑，优先信任 `GiBrickSh6`”的信号）；
     - 在 `gi_screen_probe_oct_temporal` 的 3×3 方向邻域方差钳位中，对 `wg_out_hist < 4.0` 且无历史的孤立探针启用更紧的方向离群阈值 `max(meanL + 1.8 * stdL, meanL * 2.2 + 1e-4 * 1024)`，防止单根漏光射线主导整个 `4×4` 半球积分。

---

#### 6.9.4 第二层详细规格：物理漏光源头封堵

1. **双阶段安全射线起点（`engine/src/shaders/gi/gi_screen_probe.ts:819-860`）**：
   - **关键数值约束**：`gi_world_trace.ts:377` 的 Fine SDF 命中阈值为 `0.6 * voxel = 0.06 m`。若直接把 SDF 起点压到 `0.025 m`，会在 `t = 0` 立即自相交发黑；而若把屏幕追踪与 SDF 都死推 `0.10 m`，又会推出薄牛腿/门框外侧。
   - **精确解法**：
     - 屏幕 HiZ 追踪起点（深度缓冲几何精确）：`screenOrigin = geom.positionDepth.xyz + n * clamp(0.02 + 0.005 * geom.positionDepth.w, 0.02, 0.045)`；
     - 未命中交接 SDF 起点：若 `gi_screen_trace` 的 `lastClearScreenT > 0.0`，沿用其已验证空旷的 `hit.safeWorldOrigin`；若 `lastClearScreenT == 0.0`（近距即 miss / 厚度失败），则将 `sdfOrigin = geom.positionDepth.xyz + n * 0.072 + rayDir * 0.015`（严格大于 `0.06 m` Fine 命中阈避免自交，同时比原 `0.10 m` 缩紧 28% 且配合射线前移避免在薄角背侧穿出）。
2. **Fine SDF 视锥前方优先滚动排序 + 稳态预算（`engine/src/render/gi/GiWorldSdf.ts:36-61, 326-375`、`GiRenderer.ts:536`）**：
   - `GiWorldSdf.compose(...)` 增加可选参数 `cameraForward?: readonly [number, number, number]`（由 `GiRenderer.ts:536` 传入 `view?.forward`）；
   - `giWorldSdfScrollRequests(previous, next, dim, forward?)` 排序权重改为视锥前方优先：对页中心偏移 `d = coord - next`，若 `dot(d, forward) > 0` 则有效距离平方乘以 `0.25`，保证相机前进方向的新增 Fine 页在第 0~1 帧最先合成；
   - 稳态预算区分级内待合成队列：当 `backlog` 含 Fine 级页时，单帧预算由 `128` 提升至 **`256` 砖/帧**（冷启动仍保持 `512`，无 Fine 页滚动时仍为 `0`），将步行穿过 `0.7 m` 页边界时的前方 Fine `UNKNOWN` 窗口从 `4+` 帧压至 **`≤ 1~2` 帧**，避免前方牛腿/拱肋大片落入 `0.4 m` Coarse SDF。
3. **非抖动相机位姿判静态（`engine/src/render/gi/GiRenderer.ts:640`、`GiScreenProbes.ts:60, 964-976`）**：
   - `GiScreenProbeEncodeInput` 已传入 `cameraPosition`，补充 `cameraForward?: readonly [number, number, number]`；
   - `cameraStatic` 改为比较 `cameraPosition`（阈值 `1e-4 m`）与 `cameraForward`（阈值 `1e-4`），不再直接比较受 FSR3/TAA 子像素抖动影响的 `viewProjectionMatrix`——确保开启 FSR3/TAA 时静止相机真正锁定 Pass 1 瓦片中心。
4. **WRC 远场边界锁定与跨墙深度门控收紧（`engine/src/shaders/gi/gi_world_radiance_cache.ts:34, 276-309`）**：
   - 永久锁定 `GI_WRC_NEAR_RADIUS = 8.5`（单测硬锁，禁止回归 `3.0 / 3.5 m`）；
   - 收紧 `gi_wrc_try_corner` 跨墙剔除：`vMin < distPQ - 0.35`（原 `-0.55`）且 `visDist < distPQ - 0.20`（原 `-0.35`），平滑过渡带 `smoothstep(distPQ - 0.20, distPQ - 0.03, visDist)`，显著削减 `2 m` 粗网格 WRC 探针跨 Sponza 拱柱/薄墙向走廊泄光。

---

#### 6.9.5 第三层详细规格：镜面反射天空泄漏封堵

1. **`engine/src/shaders/gi/gi_rough_specular.ts:262`**：
   - 将 `let indoorOccluded = probeValid && bSkyVis < 0.06;` 改为 **`let indoorOccluded = !probeValid || bSkyVis < 0.08;`**；
   - 语义：仅当 2×2 双边屏幕探针**明确有效且证明天空可见度 `>= 0.08`**（即室外/中庭开放区域）时，才允许 Tier 2 粗 SDF 逃逸射线写入天空环境光；在门框/牛腿薄缝 `probeValid == false` 时默认保守遮蔽，避免粗 SDF 逃逸向 SSSR 注入纯蓝白天空噪斑。
2. **`engine/src/shaders/native/native_surface.ts:444-456` (`native_gi_specular`)**：
   - 现役绑定 18（`native_gi_sh1`）已在 `result.visibility.a` 携带 `sky_conf.y`（探针置信度，见 `native_surface.ts:356, 427`），**零 ABI 改动**；
   - 将 `native_gi_specular` 中的 `raw_vis` 乘以置信度门控：`let conf_gate = smoothstep(0.25, 0.70, saturate(probe.visibility.a)); let raw_vis = saturate(probe.visibility.r) * conf_gate;`；
   - 效果：在已收敛的室外/中庭（`conf >= 0.70`）`conf_gate == 1.0` 完全无损；在刚重投影或孤立折角低置信度像素上压制天空 IBL 镜面闪爆，平滑回落到局部 `local_radiance`。

---

#### 6.9.6 WebGPU 绑定预算、Cost Card 与跨模块锚点核对

| 检查项 | 现状（`c3cc350e`） | G7 重构后 | 约束上限 / 状态 |
| --- | --- | --- | --- |
| Pass 5A 存储缓冲 / 存储纹理数 | 16 / 4 | **16 / 4**（复用 `@group(2) @binding(13..15)`） | ≤ 16 / ≤ 4（WebGPU 2026 core 合规） |
| Pass 3E1 / 3E2 存储缓冲数 | 2 / 4 | **2 / 4** | ≤ 16 |
| `GiRoughSpecular` trace 存储缓冲数 | 12 | **12** | ≤ 16 |
| 禁用存储纹理格式（如 `rg16float`） | 0 处 | **0 处** | 严禁 |
| `GiBrickSh6` 显存占用 | 1.81 MiB（单法线 `32×16×32`） | **4.11 MiB**（6 轴 `24×12×24×6`） | 净增 `+2.30 MiB`，全量 GI `~66.3 MiB ≤ 96 MiB` |
| Pass 3E1/3E2 + 5A 额外耗时（1650 Ti 推算） | `~0.12 ms` | `~0.20 ms`（轴对齐墙仍只读 1 面） | 净增 `≤ +0.10 ms` |
| `GiWorldSdf` 稳态移动滚动耗时（1650 Ti 推算） | `0.356 ms`（128 砖） | `~0.55 ms`（仅 Fine 滚动帧 256 砖；静止 `0 ms`） | 总 GI P95 仍守 `≤ 6.0 ms` 硬门 |
| 跨模块锚点 A1–A8 | 全守 | **全守**（绑定 17/18/19 格式、槽位与公开 API 零变动） | 100% 守恒 |

## 7. 待决与已定的设计取舍

- **屏幕命中点的光照来源：** 首版只查缓存，与"World 不读相机 HDR"一致。如果 G2 的实测显示屏内高频不足（例如小窗光斑不明显），再评估加入"上一帧 HDR 去曝光"作为屏幕命中点的光源（Lumen 和 GI-1.0 都这样做）。启用前需要用户确认。
- **先删后建：** G1 起旧 GI 输出中性，直到 G2 接通。旧路线本来就没过闸门；按 ADR-0020 也不保留 A/B 桥。
- **墙厚规范 ≥ 10 cm：** 作为内容约束写入 domain，不作为算法保证。

## 8. 来源

| 来源 | 许可 | 采用方式 | 本地映射 |
| --- | --- | --- | --- |
| [FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55) v1.1.4 `c6efa6bf…`：Brixelizer `ffx_brixelizer_trace_ops.h::FfxBrixelizerTraverseRaw`、cascade 更新；[GDC 2023 稀疏距离场](https://gpuopen.com/download/GDC-2023-Sparse-Distance-Fields-For-Games.pdf) | MIT | 择核移植：砖格 DDA + 砖内 sphere tracing、增量更新组织 | 世界 SDF 追踪与合成 |
| FidelityFX SDK 同 revision：`ffx_sssr_intersect.h::FFX_SSSR_HierarchicalRaymarch` | MIT | 已采用（SSSR）；G2 抽成共享 WGSL | 屏幕追踪 |
| [Capsaicin](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin) GI-1.0：`gi1/hash_grid_cache.hlsl`、`screen_probes.hlsl` | MIT | 择核移植：哈希格键与衰减、屏幕 probe 放置、滤波与插值；G1/G2 开工时固定 commit | 缓存、屏幕 probe |
| [Bevy Solari](https://jms55.github.io/posts/2025-09-20-solari-bevy-0-17/) `bevy_solari` world cache WGSL | MIT OR Apache-2.0 | 择核移植：CAS 插入、寿命衰减、压缩更新（同为 WGSL）；开工时固定 commit | 缓存 |
| UE5 Lumen：[技术说明](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)、[SIGGRAPH 2022](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) | 公开资料 | 架构参考，不移植源码 | 追踪链顺序、屏幕 probe、内容规范 |
| [pmndrs/gi](https://github.com/pmndrs/gi/tree/14d16556473324d6817da48d411a2dd5a2f85674) `14d16556…` | MIT | 只保留八面体编码（`gi_probe_transport`）；距离矩随 G1 删除 | — |
| [pmndrs/bvh](https://github.com/pmndrs/bvh/tree/6163232053d200ab0655293e3144cec1d3eccc30) `61632320…` | MIT | 已移植 watertight 三角形求交（`gi_watertight`），随精确查询在用 | 精确查询 |

实际采用的 revision、文件与本地映射，在移植发生时写入[来源账本](../porting/renderer.md)；账本里写"拟择核"的条目，在完成独立验证和生产消费之前不算已采用。
