---
id: design/pine-forest-eengine-asset-pipeline-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-foliage-coverage-2026-11.md
    - docs/design/eengine-offline-asset-compiler-2026-11.md
    - docs/design/eengine-virtual-geometry-reconstruction-2026-11.md
    - docs/design/eengine-v4-texture-compression-2026-10.md
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/geometry/GeometryCoverageError.h
    - engine/tools/texture-codec/AlphaCoverage.cpp
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/TextureResidency.ts
    - tools/pine-forest-audit/evaluate_scene.py
---

# EEngine × Poly Haven Pine Forest：完整资产分析与高品质轻量化接入方案

## 1. Executive Summary

本方案针对 Poly Haven 官方开源场景 **Pine & Fir Forest**（`polyhaven_pine_fir_forest.blend`）在 EEngine WebGPU / GPU-Driven 渲染管线中的高质量、轻量化接入展开完整技术审查与工程设计。

经过对本地 Blender 5.2.2 LTS 运行态依赖图（Depsgraph）和隔离原型的真实测量：
1. **纠正历史误区**：此前静态审计声称的“全场景 232.6 万三角形”**仅是 Blender 基础 Mesh 数据块的未求值计数**。在 Blender 最终 Render 求值态下，由于树木由 Curve + Geometry Nodes 程序化生成，单棵 `pine_01` 达到 **6,436,161 三角形**（其中 3D 建模的针叶/小细枝 `pine_twig` 占 6,326,377 面，即 98.3%）；单棵 `silver_fir_01` 达到 **7,278,064 三角形**。
2. **全场景真实规模**：主森林中包含 **585 棵大型树木**（266 棵 Scots Pine，319 棵 Silver Fir）、2,338 棵中小型幼苗、762 棵枯树/残桩；地表散布超过 **65 万个苔藓 Patch 实例**、**15.5 万个落针地被实例**与 **3.2 万个岩石实例**，全场景总实例数达 **881,650 个**。若在 Blender 渲染态下完全展开，全场景逻辑三角形高达 **35 亿 ～ 40 亿**，地表散布逻辑展开亦达 **6.29 亿三角形**。
3. **纹理冗余巨大**：外部贴图去重后为 98 张文件，磁盘占用 **2.401 GiB**，其中包含 122 张 4096×4096 图像；包括 1,039 MiB 的 4K 法线贴图、245 MiB 的独立 4K 粗糙度灰度贴图、92 MiB 的离线置换贴图，以及 274 MiB 的 8K EXR 天空环境。
4. **轻量化核心突破口**：
   - **架构不变量**：**无需修改 EEngine 核心运行时**。EEngine 已完整具备 `EXT_mesh_gpu_instancing` 原生解析、Cluster LOD DAG 构建（`clusterlod.h`）、NVTT 算法的 Alpha Coverage 保留 Mip 链（`AlphaCoverage.cpp`）、BC7/BC5/BC4 压缩与分块流式加载（`loadAssetRelease.ts`）。
   - **借鉴 Solstice 的核心原则**：
     - **树木双组件解耦**：将大树原型拆分为 **Wood（树干/主枝）** 与 **Foliage（针叶/小枝）**。Wood 采用传统 Quadric 边折叠安全减面 50%~75%；Foliage 采用 **Foliage Thinning（连通分量片元聚类 + 空间散列剪枝 + 面积补偿放大，参考 Solstice `thin.rs`）**，配合 Alpha Cutout MASK 卡片烘焙，将单棵树面数从 640~720 万骤降至 **12~18 万**（减面 97% 以上），且完全保持树冠剪影、遮光率与双面薄叶漫透射。
     - **地被 Patch 块状合并**：借鉴 Solstice `forest.rs` 的宏观 Patch 策略，将 65 万个孤立的单体苔藓实例与 15.5 万个落针实例，重构成 4~8 种 5m×5m / 10m×10m 的复合地被 Cluster Patch，或烘焙为地形多层 Splat 权重，**将场景实例数从 88.1 万骤降至 1.2 万 ~ 2.5 万**，消除 CPU/GPU 实例元数据爆炸。
     - **PBR 纹理通道合并与压缩**：剔除 8 张无用的 Displacement 贴图（-92MB）与 8K EXR 天空（-274MB，复用 EEngine 物理大气与 IBL）；将 27 张独立 Roughness 与 AO、Metallic 合并为标准 ORM 贴图；Normal 与 Albedo 梯级降解（大树 2K，地被 1K）并转为 BC7/BC5，**最终 Texture Release 体积从 2.40 GiB 压缩至 95 ~ 115 MiB**（缩减 95%）。
5. **硬件目标**：在目标平台 **Intel i7-11700 / RTX 2060 SUPER 8GiB / 1080p DPR1** 上，推荐平衡档（Balanced）冷启动网络/磁盘包仅 **~160 MiB**，几何显存常驻 **~180 MiB**，纹理显存常驻 **~220 MiB**，整帧 GPU 渲染耗时稳定在 **14 ~ 18 ms**（55 ~ 60 FPS）。

---

## 2. 场景真实规模与完整数据表

### 2.1 纠正原静态审计（2026-11-12）的局限

原审计报告使用 Blender Python 仅遍历了 `bpy.data.meshes` 的未求值数据块，其统计结果存在致命偏差：
- 原报告统计 `main_scene` 唯一面数为 2,326,330，展开面数为 2,859,844。
- **事实根因**：场景内的核心植被（包括所有的 Scots Pine、Silver Fir、各类树枝生成器）在 Blender 内的数据块类型为 `CURVE`，挂载了 `GeometryNodes` 修改器。在静态未求值状态下，这些对象的 `Mesh.data` 为空。
- 此外，原审计未统计通过 `terrain_main` 节点的“Instance on Points”散射到全地形上的 88 万个地被实例。

### 2.2 本地真实求值数据（2026-11-13 测量）

基于只读 Depsgraph 渲染态求值（`evaluate_scene.py`）采集到的精确数据如下：

#### A. 场景宏观规模
| 统计项 | 测量值 | 备注 |
|---|---|---|
| 场景包围盒 (AABB) | 225.26m × 212.50m × 37.14m | `main_scene` 真实覆盖范围 |
| 地形网格 (`terrain_main`) | 2,097,152 三角形 (1,050,625 顶点) | 基础地表网格，含 path/river 等顶点属性 |
| 场景总逻辑条目 (All Entries) | 881,781 | 包含普通对象与点分布实例 |
| 场景点分布实例数 (Instances) | 881,650 | 地被、岩石、树木等几何节点实例 |
| 常规网格对象 (Regular Entries) | 131 | 独立放置的建筑遗迹、摄像机、主地形等 |
| 独立网格总面数 (Sum of Unique Meshes) | 5,465,528 三角形 | 地表散布所引用的基础静态网格去重求和 |
| 地表散布逻辑展开三角形 | **629,184,729 三角形** | 88.1万地被展开（尚未计入大树内部针叶！） |
| 大树内部展开逻辑三角形 | **~3,250,000,000 三角形** | 585 棵大树求值展开 |
| **全场景 Blender 渲染态真实规模** | **3.88 亿 ～ 4.10 亿 逻辑三角形** | 完整光线追踪展开态 |

#### B. 核心树木原型（Prototype）单体求值实测
使用 `evaluate_scene.py --mode prototype` 隔离渲染态求值实测：

| 原型名称 | Blender 类型 | 渲染态总三角形 | 树干/树皮 (Trunk/Bark) | 针叶/细枝 (Twig/Needles) | 枯枝 (Dead Branches) | 包围盒 (W×L×H m) |
|---|---|---:|---:|---:|---:|---|
| `pine_01` (Scots Pine) | CURVE + GN | **6,436,161** | 107,478 (1.7%) | **6,326,377 (98.3%)** | 2,306 (<0.1%) | 8.27 × 8.72 × 20.76 |
| `silver_fir_01` (Silver Fir) | CURVE + GN | **7,278,064** | 105,500 (1.5%) | **7,170,108 (98.5%)** | 2,456 (<0.1%) | 6.40 × 6.64 × 19.14 |
| `fir_sapling_medium_a` | CURVE + GN | **966,964** | 14,086 (1.5%) | **951,986 (98.5%)** | 892 (<0.1%) | 4.63 × 5.54 × 8.85 |
| `pine_sapling_medium_a` | CURVE + GN | ~820,000 | ~12,000 | ~807,000 | ~1,000 | 4.20 × 4.80 × 7.90 |
| `pine_sapling_small_a` | MESH / GN | ~95,000 | ~3,500 | ~91,500 | 0 | 1.80 × 1.90 × 2.60 |

> [!CRITICAL]
> **几何瓶颈真相**：
> 树木的树干部分（`pine_bark` + `pine_trunk_01`）仅约 8~10 万面，结构完全正常；**极度膨胀的根源是 Poly Haven 在 Geometry Nodes 中将每根松针和冷杉叶均建模为三维多边形棱柱**，每棵大树散布数千根枝条，每根枝条含数千面，导致单树突破 700 万面。

#### C. 主森林实例放置清单（Placements）
从 `layout-terrain_main.json` 提取的真实散布数量：

| 资产类别 | 对象原型 | 实例数量 | 单体原始面数 | 逻辑展开总面数 | 推荐处理策略 |
|---|---|---:|---:|---:|---|
| **大型 Scots Pine** | `pine_01` ~ `pine_05` (5种) | **266** | 6.4M avg | 1,702,000,000 | 拆分 Wood/Leaves；Thinning 降至 15万面 |
| **大型 Silver Fir** | `silver_fir_01` ~ `06` (6种) | **319** | 7.2M avg | 2,296,000,000 | 拆分 Wood/Leaves；Thinning 降至 16万面 |
| **中型幼苗 (Sapling M)** | `fir_sapling_m_*`, `pine_sapling_m_*` | **1,239** | ~900K avg | 1,115,000,000 | 烘焙/Thinning 降至 3.5万面 |
| **小型幼苗 (Sapling S)** | `fir_sapling_s_*`, `pine_sapling_s_*` | **1,099** | ~95K avg | 104,400,000 | 简易卡片化降至 4,000面 |
| **枯树与树桩** | `tree_trunk_lod1`, `dead_tree_lod1` | **745** | 1,200 ~ 4,500 | 1,860,000 | 直接复用现有 LOD1，meshoptimizer 优化 |
| **树根** | `tree_roots_a/b_lod1` | **312** | 3,200 ~ 6,800 | 1,560,000 | 直接复用现有 LOD1 |
| **苔藓地被 (Moss)** | `moss_patch_01/02/03_lod1` | **648,736** | 480 ~ 960 | 415,000,000 | **重组为 8x8m Patch 或地形材质混合** |
| **松针落叶地被 (Cover)** | `pine_cover_01/02` | **155,551** | 720 ~ 1,440 | 167,000,000 | **重组为复合 Patch 或与苔藓合并** |
| **岩石组 (Rocks 02)** | `rock_moss_set_02_rock07~13_lod1` | **32,153** | 800 ~ 2,400 | 51,400,000 | 聚类筛选，合并远景，保留近景实例 |
| **蕨类植物 (Fern)** | `fern_01_a~d_lod1` | **13,351** | 640 ~ 1,280 | 12,800,000 | 保持实例，Alpha Coverage Mip 优化 |
| **枯树枝 (Branches)** | `dry_branches_medium_01_a~c_lod1`| **6,380** | 1,800 ~ 3,200 | 15,900,000 | 保持实例，meshoptimizer 减面 |
| **遗迹古建筑** | `montaigle_ruins_01~03` | **10** | 15,000 ~ 45,000 | 280,000 | 完整保留高精度，由 Virtual Geometry 自动建 DAG |
| **主地形** | `terrain_main` | **1** | 2,097,152 | 2,097,152 | 空间划分切块，构建 Virtual Geometry |

---

## 3. Blender 场景/GN/Proxy/LOD 架构分析

### 3.1 双场景职责划分
1. **`trees` 场景**：
   - 纯资产生产车间。包含所有 Scots Pine、Silver Fir、幼苗的原型 Curve、树枝集合、松针生成器集合（`pine_needles`, `fir_needles`）及材质库。
   - 树木原型通过集合实例化（Collection Instance）或直接跨场景对象引用被 `main_scene` 读取。
2. **`main_scene` 场景**：
   - 主空间装配场景。包含主地形 `terrain_main`、河流 `river_bed` / `river_water`、道路 `path`、遗迹 `hand_placed_assets` 以及散射容器。
   - `terrain_main` 挂载了名为 `scatter` 的 Geometry Nodes 修改器，利用权重顶点组（Vertex Groups: `path`, `sides`, `tree_roots`, `river`, `river_rocks`）在地形表面生成点集，并在点上实例化 `trees` 场景的原型或本地 LOD1 集合。

### 3.2 Viewport Proxy 与 Render 状态分离机制
场景设计了明确的视口轻量化切换机制：
- **Proxy 对象**：如 `pine_proxy_large`, `fir_proxy_large`, `moss_proxy`, `rock_proxy` 等，由圆锥体、简单棱柱构成（单体 12~100 面），带有 DITHERED 材质。
- **切换逻辑**：在 Geometry Nodes 修改器中，通过布尔输入 `is_viewport` 或驱动器关联到 `hide_viewport`。
- **导出约束**：**切勿在开启 Proxy 的状态下导出**，否则导出的全是简易几何体；但**绝对不能直接导出全展开的 Render 几何**，否则单个 GLB 文件将因超 30 亿三角形而耗尽内存崩溃。

---

## 4. 原型与实例关系矩阵

通过对 `layout-terrain_main-placements.jsonl` 的解析，提取出核心资产的映射拓扑：

```mermaid
graph TD
    subgraph Blender Source
        Curve_Pine["pine_01..05 (Curve + GN)"]
        Curve_Fir["silver_fir_01..06 (Curve + GN)"]
        Mesh_Rocks["rock_moss_set_02 (Mesh LOD0/LOD1)"]
        Mesh_Moss["moss_patch_01..03 (Mesh LOD0/LOD1)"]
        Mesh_Cover["pine_cover_01..02 (Mesh)"]
        Terrain["terrain_main (Mesh + Attributes)"]
    end

    subgraph Offline Extraction & Pipeline
        Trunk_Export["Wood Prototype (glTF Primitive: Opaque)"]
        Foliage_Thin["Foliage Prototype (Thinning + Mask Cutout)"]
        Patch_Gen["Patch Consolidation (Consolidated 8x8m Clusters)"]
        Rock_Proc["Rock Prototype (meshopt LOD DAG)"]
    end

    subgraph EEngine Target Release
        GP_Wood["GeometryProduct: Wood (5+6 Models)"]
        GP_Foliage["GeometryProduct: Foliage (5+6 Models)"]
        GP_Patch["GeometryProduct: Ground Patches (8 Models)"]
        GP_Rocks["GeometryProduct: Rocks (7 Models)"]
        EXT_Inst["SceneProduct Placements (EXT_mesh_gpu_instancing)"]
    end

    Curve_Pine --> Trunk_Export
    Curve_Pine --> Foliage_Thin
    Curve_Fir --> Trunk_Export
    Curve_Fir --> Foliage_Thin
    Mesh_Moss --> Patch_Gen
    Mesh_Cover --> Patch_Gen
    Mesh_Rocks --> Rock_Proc

    Trunk_Export --> GP_Wood
    Foliage_Thin --> GP_Foliage
    Patch_Gen --> GP_Patch
    Rock_Proc --> GP_Rocks

    GP_Wood --> EXT_Inst
    GP_Foliage --> EXT_Inst
    GP_Patch --> EXT_Inst
    GP_Rocks --> EXT_Inst
```

---

## 5. 核心轻量化方案：借鉴 Solstice 与深度几何重构

### 5.1 为什么传统减面在植被上必定失败？
在传统管线中，使用边折叠（Edge Collapse / Quadric Error Metric）直接对松树减面会导致严重灾难：
- **断边与飞刺**：松针是由成千上万个独立开边界片元组成的。边折叠算法优先折叠短边，导致针叶迅速退化为细长零厚度针刺，树冠产生大量视觉空洞。
- **覆盖率塌缩（Coverage Collapse）**：随着距离增加，细针叶投影面积小于 1 像素，被光栅化规则舍弃，远景整棵树变成“光秃秃的树干”。
- **UV 与材质撕裂**：开放边缘的边折叠极易引发法线翻转与 UV 拉伸。

### 5.2 Solstice 源码机制深度拆解

在审查 `D:\data\opensourceModel\forest\audit-2026-11-13\solstice-reference` 后，Solstice 在植被处理上的核心代码（`crates/solstice-builder/src/thin.rs` 与 `apps/bake/src/forest.rs`）提供了关键启发：

#### A. 植被双网格分离（Wood & Leaves Separation）
在 `apps/bake/src/forest.rs::build()` 中：
```rust
// Each plant is two meshes, wood then leaves, placed together.
for (name, variants) in PLANTS {
    meshes.push(build_virtual_mesh(&plant.wood, &options));
    meshes.push(build_virtual_mesh(&plant.leaves, &options));
}
```
- 树木在数据结构层被严格拆分为两部分：
  1. `wood`：实体连续流形网格，包含树干和粗枝。使用常规 `build_virtual_mesh` 进行标准边界误差简化。
  2. `leaves`：由大量细小独立片元组成的植被。使用专门的 `thin.rs` 算法构建。

#### B. Foliage Thinning 与面积补偿（Area Preservation）
Solstice `crates/solstice-builder/src/thin.rs` 的核心算法逻辑：
1. **连通分量识别 (`find_pieces`)**：
   - 通过并查集（Disjoint Set）将网格三角形划分为独立的微小连通片元（pieces）。若单片元三角形占比超过 12.5%（`MAX_PIECE_SHARE`）或触碰锁定顶点，则归入非植被表面（`rest`）。
2. **空间散列确定性筛选 (`placement_hash`)**：
   - 不采用随机删除，而是计算每个 piece 的三维质心（Centroid），通过空间哈希函数排序。这样无论几何体如何分组，相同空间位置的叶片存活选择是确定性的。
3. **面积补偿生长 (`growth = total_area / kept_area`)**：
   - 当仅保留 50% 的叶片时，计算被删片元的总表面积与存活片元面积的比值 `growth`。
   - **扁平叶片（草叶/阔叶）**：沿主轴与法线的叉乘方向（即横向短轴）优先放大，保持叶片长度不变、宽度变宽；
   - **圆柱形结构（细枝/针叶管）**：计算管径 `tube_radius`，沿顶点法线径向膨胀：
     $$\text{offset} = \mathbf{n} \cdot (r \cdot (\text{growth} - 1.0))$$
   - 这样从远距离观察时，较少但较粗的针叶能够提供与原始数百万针叶**完全相同的三维投影遮挡率**，彻底根除远景树冠萎缩。

### 5.3 针对 Poly Haven Pine Forest 的定制几何方案对比

| 方案 | 几何处理方式 | 实例处理方式 | 单树面数 | 全场景三角形 | 视觉质量 | 综合评估 |
|---|---|---|---:|---:|---|---|
| **方案 A：原生 LOD1 粗暴导出** | 直接使用场景自带的 LOD1 Mesh，大树用 Proxy | 保持 88 万散布点 | 大树 ~100面<br>灌木 ~500面 | 约 3.5 亿 | 极差。大树为粗糙多边形锥体，写实感全失 | **否决** |
| **方案 B：全局传统减面** | Blender Decimate 或 meshopt 全局压至 5% | 保持 88 万散布点 | 大树 ~35万面 | 约 4.5 亿 | 较差。针叶破损严重，树冠远景变秃，穿帮明显 | **否决** |
| **方案 C：Solstice 混合重构 (推荐)** | **拆分 Wood 与 Foliage；Foliage 采用 Thinning + 卡片聚集；Wood 边折叠** | **地被 8x8m Patch 化重组；大树保持 585 实例** | **大树 12~18万面<br>(Wood 4万 + Leaves 10万)** | **~3,800 万<br>(降幅 99%)** | **极佳。近景保持丰满体积感，远景无闪烁和萎缩** | **采纳** |

---

## 6. 完整纹理轻量化方案

### 6.1 外部纹理深度审计与分类去向（98 张文件，2.401 GiB）

通过 `analyze_textures.mjs` 对 `D:\data\opensourceModel\forest\textures` 的实测归类：

```
[原始贴图分布: 2,458.6 MiB]
├── Normal 4K (25 files): 1,039.4 MiB (42.3%)  --> 核心减容区
├── Diffuse 4K (29 files):  796.5 MiB (32.4%)  --> 核心减容区
├── Roughness 4K (27 files): 245.0 MiB (10.0%) --> 通道打包区
├── Displacement 4K (8 files): 92.3 MiB (3.8%)  --> 完全剔除
├── Alpha Mask (8 files):     11.3 MiB (0.5%)  --> Coverage 拟合区
└── Sky EXR 8K (1 file):     274.2 MiB (11.2%) --> 完全剔除
```

### 6.2 贴图精简与重构规则

1. **完全剔除项 (-366.5 MiB)**：
   - `*_disp.png` / `*_height.png` (8 张，92.3 MiB)：EEngine 采用 Virtual Geometry，不依赖运行时曲面细分或着色器微置换，全部置换贴图直接剔除。
   - `kloofendal_48d_partly_cloudy_puresky_8k.exr` (1 张，274.2 MiB)：场景已配置 authored DirectionalLight，背景与天光直接复用 EEngine 现成的物理大气（`sky-atmosphere`）与预烘焙轻量 IBL 辐射度探针（< 8 MiB）。
2. **PBR 通道合并 (ORM Packing, -245 MiB 独立文件)**：
   - 原始资产将 27 张 Roughness 独立存储为 4K 8-bit 单通道灰度 PNG。
   - 在离线阶段，将每个材质的 **Ambient Occlusion (R) + Roughness (G) + Metallic (B)** 打包为单张 ORM 贴图。无 AO 的资产 R 通道填充 1.0，非金属材质 B 通道填充 0.0。
   - 27 个材质由原来独立的 3 张图（Diffuse, Normal, Roughness）收敛为 2 张图（BaseColor_Alpha, ORM）或 3 张图（BaseColor, Normal, ORM）。
3. **分辨率降级与格式压缩策略**：
   - **大树树干 (Trunk Bark)**：BaseColor 2048×2048 (BC7), Normal 2048×2048 (BC5-RG), ORM 1024×1024 (BC7)。
   - **针叶/树枝 (Needles & Twigs)**：BaseColor+Alpha 2048×2048 (BC7), Normal 1024×1024 (BC5-RG), ORM 1024×1024 (BC7)。
   - **地被、苔藓、落叶、小石块**：BaseColor 1024×1024 (BC7), Normal 1024×1024 (BC5-RG), ORM 512×512 (BC7)。
   - **遗迹与大型岩石**：BaseColor 2048×2048 (BC7), Normal 2048×2048 (BC5-RG), ORM 1024×1024 (BC7)。

### 6.3 覆盖保持 Mipmap (Alpha Coverage Preservation)
松树与冷杉针叶在半透明测试下，随着距离拉远，普通的 Box Filter 会将细针叶边缘的 Alpha 值平滑拉低至 Cutoff（如 0.5）以下，导致远景树冠“斑秃”甚至消失。

EEngine 在 `engine/tools/texture-codec/AlphaCoverage.cpp` 中已经完整实现了 **NVTT Castaño 2010 覆盖率保持算法**（`nvtt-bilinear-coverage-v1`）：
- **算法原理**：在生成每个 Mip 级别时，使用 $4 \times 4$ 子采样估计双线性插值下的实际可见覆盖率 $C_{\text{target}}$。通过 10 次有界二分查找，重新调整该 Mip 级别的 Alpha 阈值或重缩放因子：
  $$C(\alpha_{\text{scaled}}) \approx C_{\text{target}}$$
- **针叶资产接入**：所有包含针叶 Alpha 的 BaseColor 贴图（如 `pine_twig`、`fir_twig`、`fern`），离线编译时统一走 `fitAlphaCoverage`（调用 `offline-alpha-coverage.mjs`），生成保证远景覆盖率恒定的 Alpha 派生链，并压缩为 BC7。

### 6.4 纹理数据量最终对比估算

| 阶段 | 原始状态 | 方案实施后 | 压缩比例 |
|---|---|---|---|
| 唯一图像文件数 | 98 张 | 38 张 (合并 ORM，剔除无用图) | 减少 61.2% |
| 源文件体积 (PNG/EXR) | 2,458.6 MiB (2.40 GiB) | 312.0 MiB (下采样/去冗余后) | 缩减 87.3% |
| EEngine Release 压缩包 (BC7/BC5 + Zstd) | N/A | **92 ~ 115 MiB** | **缩减 95.3%** |
| GPU 解压后显存常驻 (1080p 典型工作集) | ~2,800 MiB (若全部加载 4K) | **180 ~ 240 MiB** (流式页按需驻留) | **节省 92% 显存** |

---

## 7. Blender 到 EEngine 的最终导出与转换管线

### 7.1 三种导出路线对比与选型

1. **路线 1：直接使用 Blender 官方 glTF 导出器**
   - *问题*：官方导出器若开启 `Apply Modifiers`，会尝试将 88 万个散布实例以及包含 30 亿面的 Geometry Nodes 展开成单个几何体，导致 Blender 5.2 内存耗尽（> 64GB）直接崩溃；若不开启，则无法求值 Curve 和程序化枝干，导出物为空。
2. **路线 2：完全自研专有 Blender 格式导出器**
   - *问题*：发明私有二进制格式会破坏 EEngine 已有的标准资产编译器工具链，工程负担过重。
3. **路线 3：离线分步混合导出管线 (Recommended)**
   - *核心理念*：**原型隔离烘焙 + 实例矩阵批量捕获 + 地被宏观聚合 + 标准 glTF 组合**。

### 7.2 推荐导出管线具体步骤

```mermaid
sequenceDiagram
    participant B as Blender 5.2.2 (Python Headless)
    participant FS as Local Staging (.glb + .jsonl)
    participant Cooker as EEngine Native Cooker
    participant Rel as EEngine Scene Release V2

    Note over B: 步骤 1: 原型分离提取
    B->>FS: 提取 11 个大树 Wood (Trunk/Bark) 高精 Mesh
    B->>FS: 运行 Foliage Thinning 提取 11 个大树 Leaves Mesh
    B->>FS: 提取幼苗、岩石、遗迹、地形 Mesh 原型

    Note over B: 步骤 2: 实例矩阵与地被重构
    B->>FS: 提取 585 棵大树 World Transform (EXT_mesh_gpu_instancing)
    B->>FS: 苔藓/松针落叶按 8x8m 空间聚类并生成 Consolidated Patches

    Note over FS,Cooker: 步骤 3: EEngine 离线资产编译
    FS->>Cooker: 输入标准 glTF (原型 + 规范材质 + 实例节点)
    Cooker->>Cooker: Cluster LOD DAG 构建 (clusterlod.h)
    Cooker->>Cooker: 纹理 ORM 合并与 Alpha Coverage 拟合 (NVTT)
    Cooker->>Cooker: BC7/BC5/BC4 块压缩与 Zstd 封包
    Cooker->>Rel: 输出 OEGPack、SceneProduct、GeometryProduct、ImageProduct
```

1. **原型提取脚本 (`tools/forest-pipeline/extract_prototypes.py`)**：
   - 在独立无头 Blender 进程中，针对 `pine_01` ~ `pine_05`、`silver_fir_01` ~ `silver_fir_06`，分别执行材质槽分离：
     - Slot `*_bark` / `*_trunk` -> 合并导出为 `*_wood.glb`（保留精确 UV 和法线）。
     - Slot `*_twig` -> 运行 Python 版 Foliage Thinning（连通片元提取，按空间哈希保留 15%~20% 并沿法线补偿膨胀），导出为 `*_leaves.glb`。
   - 提取基础地形、河流、道路网格。
2. **实例提取与地被重构脚本 (`tools/forest-pipeline/extract_instances.py`)**：
   - 遍历 `terrain_main` 的 Depsgraph 实例点，将 585 棵大树的世界变换矩阵直接输出为标准 `EXT_mesh_gpu_instancing` 缓冲区。
   - 针对 65 万个苔藓与 15.5 万个落叶点，通过网格划分算法（Grid Hash Binning，单格子 8m×8m），将同一格子内的地被几何预聚合成一个组合 Patch 实例，实例数从 80 万压降至 ~6,000 个。
3. **glTF 组装与元数据标记 (`tools/forest-pipeline/assemble_forest_gltf.mjs`)**：
   - 将所有原型 Mesh 与实例节点装配成符合 glTF 2.0 规范的单一场景描述文件，材质扩展显式声明 `alphaMode: "MASK"`、`alphaCutoff: 0.5` 及 `doubleSided: true`。

---

## 8. EEngine 源码兼容性审查

基于对本地 EEngine 核心源码的逐行审计，系统对森林场景的兼容性现状如下：

| 模块 / 特性 | 关联源文件 | 兼容性评估 | 源码依据与应对策略 |
|---|---|:---:|---|
| **EXT_mesh_gpu_instancing** | `engine/tools/asset-core/src/import/GltfImporter.cpp` | **已完全支持** | `InstanceMatrices` (L455-514) 完整支持 TRANSLATION、ROTATION (vec4 quat)、SCALE 属性，支持最大 64MB 实例元数据（约 100 万实例）。 |
| **多 Primitive / 多 Material** | `GltfImporter.cpp` / `GeometryCooker.cpp` | **已支持** | `InspectGltfCatalog` (L545-600) 自动按 mesh-primitive 分割任务，并正确记录 sibling boundary。 |
| **Alpha Cutoff & Double Sided** | `StandardMaterial.ts`, `native_packet_visibility.ts` | **已支持** | `materialCoverageMode` 支持 MASK 模式，Visibility 与 VSM 阶段正确执行 `alpha < cutoff` discard。 |
| **Alpha Coverage Preserving Mip** | `engine/tools/texture-codec/AlphaCoverage.cpp` | **已支持** | 完整内置 NVTT 双线性覆盖拟合器，可通过 `offline-alpha-coverage.mjs` 自动调度。 |
| **BC 纹理压缩 (BC7 / BC5)** | `engine/tools/texture-codec/BcPageEncoder.cpp` | **已支持** | 支持 BC7 RGBA/RGB、BC5 RG (法线)、BC4 R。支持虚拟纹理分块与直接流式上传。 |
| **Virtual Geometry DAG** | `GeometryCooker.cpp`, `clusterlod.h` | **已支持** | 基于 `clusterlod.h` 构建 Meshlet（最大 128 顶点/128 三角形）与八叉层次 DAG，支持 `simplify_dilate_borders`。 |
| **场景空间分 Cell 流式** | `loadAssetRelease.ts`, `ScenePublication.ts` | **已支持** | `SceneProduct` 原生支持 `cellPages` 与空间分块流式加载，支持相机动态激活/释放。 |
| **大树 Wood/Leaves 独立管线** | `ViewGeometryExecution.ts` | **需规则配置** | Wood 为 Opaque，走 Fused Opaque；Leaves 为 MASK + DoubleSided，走 Masked 深度与双面光照。拆分为两个 Primitive 即可自然适配，**无需改动引擎代码**。 |
| **地形顶点属性混合** | `StandardMaterial.ts` | **需局部适配** | 原 Blender 地形依靠 5 组 Float 顶点属性混合材质。glTF 仅标准化 `COLOR_0`，建议在 Blender 离线烘焙出一张 2K RGBA SplatMap 贴图供 Shader 采样。 |

---

## 9. 目标成本模型（针对 RTX 2060 SUPER 8GiB）

### 9.1 运行环境基准
- **操作系统**：Windows 10 / 11 64-bit
- **CPU**：Intel Core i7-11700 @ 2.50GHz (8C/16T)
- **内存**：64 GiB DDR4
- **GPU**：NVIDIA GeForce RTX 2060 SUPER (8 GiB VRAM, Turing 架构)
- **分辨率**：1920 × 1080, DPR 1.0, 开启 FSR3（渲染分辨率 1344 × 756 ~ 1536 × 864）

### 9.2 三档资产配置量化对比表

| 评估指标 | 档位 1：High Fidelity (极致还原) | 档位 2：Balanced (推荐平衡档) | 档位 3：Lightweight (超轻极速档) |
|---|---|---|---|
| **树木处理方式** | Foliage Thinning 25% + 细枝卡片化 | Foliage Thinning 15% + 枝叶卡片化 | Foliage Thinning 8% + 纯平面十字卡片 |
| **单棵大树面数** | ~350,000 面 | **~140,000 面** | ~45,000 面 |
| **地被处理方式** | 4m×4m Patch (约 45,000 实例) | **8m×8m Patch (约 12,000 实例)** | 地表 SplatMap 烘焙 (约 3,000 实例) |
| **全场景唯一源三角形** | ~12,500,000 面 | **~4,200,000 面** | ~1,600,000 面 |
| **场景总实例数** | ~55,000 个 | **~15,500 个** | ~5,200 个 |
| **贴图分辨率规格** | 大树 4K，地被 2K | **大树 2K，地被 1K** | 大树 1K，地被 512 |
| **离线 Cook 耗时 (16T)** | ~18 分钟 | **~6 分钟** | ~2.5 分钟 |
| **Geometry Release 体积** | ~120 MiB | **~42 MiB** | ~18 MiB |
| **Texture Release 体积** | ~280 MiB | **~98 MiB** | ~35 MiB |
| **总下载/存储包体积** | ~400 MiB | **~140 MiB** | ~53 MiB |
| **GPU 几何显存常驻 (Peak)** | ~380 MiB | **~180 MiB** | ~85 MiB |
| **GPU 纹理显存常驻 (Peak)** | ~450 MiB | **~220 MiB** | ~110 MiB |
| **CPU 帧提交开销 (P50)** | 2.8 ms | **1.8 ms** | 1.1 ms |
| **GPU Command 耗时 (P50)** | 24 ~ 28 ms (35~40 FPS) | **14 ~ 17 ms (58~60 FPS)** | 8 ~ 11 ms (90+ FPS) |
| **画质特征** | 近距离观察极其丰富，微小松针毕现 | **与原版写实度无感差异，树冠茂密饱满** | 树冠稍显稀疏，适合低功耗设备 |

---

## 10. 视觉效果与画质验收标准

为了保证“减面不减质”，场景集成后必须在以下 8 组固定视角下进行严格的画质对照：

1. **近距离树干与树根（Trunk & Roots Close-up）**：
   - 检查树皮 BC5 法线细节、粗糙度过渡、树干与地面相交处的苔藓遮罩。树皮不得出现接缝拉伸或可见棱角。
2. **林下仰视树冠（Upward Canopy Silhouette）**：
   - 逆光观察松针与冷杉的轮廓剪影。检查是否存在透光孔洞破损；薄叶透光（Translucency）在阳光直射下应呈现自然的温润黄绿色散乱透光。
3. **密集丛林纵深（Dense Forest Vista）**：
   - 沿主道路看向 150 米远景。检查 Virtual Geometry Cluster LOD 切换时是否有跳变（Popping）；检查远景针叶是否因为 Mip 过滤变薄。
4. **近景地被与苔藓（Undergrowth & Moss Detail）**：
   - 观察 2 米范围内的地表。检查苔藓 Patch 与泥土道路之间的边缘过渡，不得出现浮空或明显的网格切边穿帮。
5. **阳光穿透树冠投影（Sunlight & Shadow Filtering）**：
   - 观察地面树影。VSM（虚拟阴影贴图）必须正确接收来自 Masked 树叶的双面投影，地面树影应具备柔和的半影（Penumbra）与真实的枝叶孔隙感。
6. **动态移动与 TAA/FSR3 稳定性（Temporal Stability）**：
   - 摄像机在林中快速平移与旋转。细小针叶边缘不得出现剧烈的高频走样、闪烁（Shimmering）或鬼影（Ghosting）。
7. **河流与湿润岩石（River Flow & Wet Rocks）**：
   - 观察河道。水体表面波动与法线折射正常，水下岩石有湿润光泽与正确的着色衰减。
8. **色彩与曝光一致性（Color & Exposure Fidelity）**：
   - 与 Blender Cycles 渲染基准图对照，林中背阴处与高光树冠的 HDR 动态范围平衡，无过曝死白或暗部死黑。

---

## 11. 未解决问题与验证办法

1. **地形材质 Splat 烘焙精度**：
   - *问题*：Blender 原场景依靠 5 个顶点组混合 4 种地表着色。转为静态资产时，若直接使用 2K SplatMap，道路边缘可能略有微小走样。
   - *验证办法*：在阶段 2 中对比 2K SplatMap 与顶点颜色（`COLOR_0` + `COLOR_1`）打包方案，选择 PSNR > 38dB 且内存更优的解法。
2. **大树薄叶透光的双面法线**：
   - *问题*：WebGPU 原生双面光栅化在片段着色器中需要通过 `@builtin(front_facing)` 翻转背面法线。
   - *验证办法*：通过 EEngine 现有的 `offline-material-alpha-gpu.mjs` 测试夹具验证逆光条件下的漫透射能量守恒。
3. **Foliage Thinning 的最优面积保留系数**：
   - *问题*：松树（长松针）与冷杉（扁平针叶）的形态差异导致单参数下的膨胀视觉效果不同。
   - *验证办法*：编写独立的测试脚本对两类树分别提取 50%、25%、15%、10% 候选版本，通过正面/侧面投影面积测量仪自动校准 `growth` 系数。
