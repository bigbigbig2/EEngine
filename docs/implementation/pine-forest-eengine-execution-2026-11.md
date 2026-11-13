---
id: implementation/pine-forest-eengine-execution-2026-11
state: current
verifies:
  files:
    - docs/design/pine-forest-eengine-asset-pipeline-2026-11.md
    - tools/pine-forest-audit/evaluate_scene.py
    - tools/pine-forest-audit/inspect_scene.py
    - tools/pine-forest-audit/run_audit.ps1
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/texture-codec/AlphaCoverage.cpp
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - examples/modules/forest/main.ts
---

# EEngine × Poly Haven Pine Forest 工程执行计划

本执行计划依据 [Pine Forest 资产管线设计方案](../design/pine-forest-eengine-asset-pipeline-2026-11.md) 制定，严格遵循 EEngine V4 架构不变量与生产节奏。按 5 个大型连续工程阶段组织实施，每个阶段设置明确的输入、修改范围、数据语义、闭合测试与完成条件。

---

## 阶段 1：Blender 深度审计与不可变源资产规格

### 1.1 目标与输入
- **目标**：完成对本地原始场景 `D:\data\opensourceModel\forest\polyhaven_pine_fir_forest.blend` 的只读深度审计，冻结全部树木原型、地表散布、材质依赖与 98 张贴图的使用图谱，产出不可变基线数据库（Immutable Baseline Registry）。
- **输入**：
  - Blender 文件：`D:\data\opensourceModel\forest\polyhaven_pine_fir_forest.blend`
  - 纹理目录：`D:\data\opensourceModel\forest\textures`
  - 现有审计脚本：`tools/pine-forest-audit/evaluate_scene.py`

### 1.2 精确文件范围
- `tools/pine-forest-audit/evaluate_scene.py`（补充全原型自动化循环）
- `tools/pine-forest-audit/audit_textures.py`（新增纹理引用溯源脚本）
- `tools/pine-forest-audit/run_full_audit.ps1`（新增全自动一键审计入口）
- 产出归档：`D:\data\opensourceModel\forest\audit-baseline\`

### 1.3 具体执行步骤
1. **树木原型批量深度扫描**：
   - 运行无头 Blender，对 `pine_01` ~ `pine_05`、`silver_fir_01` ~ `silver_fir_06`、各幼苗原型逐一执行 `prototype` 模式渲染态求值。
   - 提取每个原型的准确三角形数、顶点数、材质槽分配（Trunk vs Twig vs Dead Branches）、局部包围盒。
2. **实例散布拓扑与矩阵冻结**：
   - 求值 `main_scene` 中 `terrain_main` 的完整散布结果。
   - 导出全部 881,650 个实例的 `[object, prototype, instance_id, matrix_world]` 到 `placements.jsonl`，作为全局不可变空间基线。
3. **材质与纹理依赖闭合核查**：
   - 扫描 53 个 Blender 材质节点图，确定哪些贴图真正被主森林渲染使用，标记 27 张 Roughness 贴图与其对应 Diffuse/Normal 的绑定关系；确认 8 张 Displacement 贴图和 1 张 8K EXR 天空为可剔除项。

### 1.4 必须保留的数据语义
- 严禁修改原始 `.blend` 源文件；
- 必须保留完整的世界坐标系、缩放与朝向（Z-up 转 Y-up 变换矩阵在导出时明确定义）；
- 585 棵大树的空间位置与个体变体（Variation）映射严格保持 1:1，不减少树木总数。

### 1.5 验收标准与阶段闭合测试
- **测试 1.1**：全原型 JSON 报告齐备（11 种大树、6 种幼苗、7 种岩石、地被）。
- **测试 1.2**：`placements.jsonl` 记录数精确等于 881,650 条，无非有限浮点数（NaN/Inf）。
- **测试 1.3**：98 张纹理完成 100% 材质关联归类，输出 `texture_manifest.json`。
- **完成条件**：生成 `baseline_spec.json` 并计算 SHA-256 校验和，冻结作为后续阶段的唯一验证准据。

---

## 阶段 2：Blender 资产转换与轻量化（离线工具链）

### 2.1 目标与输入
- **目标**：实现专用的 Blender 离线资产提取器，完成树木 Wood/Foliage 拆分、Foliage Thinning、地被 Patch 化聚合、贴图 ORM 合并与下采样，产出符合规范的中间 glTF 场景与压缩贴图源文件。
- **输入**：
  - 阶段 1 冻结的 `baseline_spec.json` 与 `placements.jsonl`。
  - 本地 Blender 5.2.2 LTS。

### 2.2 精确文件范围
- `tools/forest-pipeline/extract_tree_prototypes.py`（树木分离与 Thinning 算法）
- `tools/forest-pipeline/consolidate_ground_patches.py`（地被 8x8m 空间聚类与 Patch 生成）
- `tools/forest-pipeline/pack_pbr_textures.py`（ORM 通道打包与分辨率重缩放）
- `tools/forest-pipeline/bake_terrain_splat.py`（地形 4 层权重烘焙为 2K SplatMap）
- `tools/forest-pipeline/build_forest_gltf.mjs`（装配生成包含 `EXT_mesh_gpu_instancing` 的标准 glTF）

### 2.3 具体执行步骤
1. **大树双网格解耦与 Thinning（参考 Solstice `thin.rs`）**：
   - 提取 `wood` 网格：合并树干与主枝材质槽，运行基于角度与边界保护的 Quadric 边折叠，将单树木质部控制在 3.5 ~ 4.5 万面。
   - 提取 `leaves` 网格：
     - 并查集识别微小片元（Piece）；
     - 空间散列筛选存活片元（保留率设为 15%）；
     - 计算面积比率 $G = \text{Area}_{\text{total}} / \text{Area}_{\text{kept}}$，沿法线径向膨胀针叶管径；
     - 材质显式配置 `alphaMode: "MASK"`, `alphaCutoff: 0.5`, `doubleSided: true`。
     - 单树针叶控制在 9 ~ 12 万面。
2. **地被 Patch 化宏观聚合**：
   - 针对 65 万个苔藓和 15.5 万个落针实例，以 8m×8m 为空间单元建立网格分区桶（Spatial Hash Grid）；
   - 在每个桶内，将落在此区域的地被网格进行局部顶点合批，生成固定规格的 Ground Patch 实例；
   - 场景总实例数从 88.1 万骤降至 1.2 万 ~ 1.6 万个。
3. **PBR 纹理重构与烘焙**：
   - 执行 `pack_pbr_textures.py`：
     - 读取 Diffuse、Normal、Roughness 贴图；
     - 打包生成 ORM (R=1.0, G=Roughness, B=0.0)；
     - 树干贴图缩放至 2048×2048；针叶贴图缩放至 2048×2048；地被贴图缩放至 1024×1024。
   - 执行 `bake_terrain_splat.py`：将地形的 `path`, `sides`, `tree_roots`, `river` 顶点属性烘焙为单张 2048×2048 RGBA 贴图。
4. **生成标准 glTF 2.0 场景**：
   - 装配全部原型 Mesh 与实例节点（使用 `EXT_mesh_gpu_instancing`），输出 `pine_forest_canonical.gltf` 及配套二进制 `.bin`。

### 2.4 必须保留的数据语义
- 导出的 glTF 必须为纯标准格式，不包含私有扩展；
- 实例矩阵必须为严格刚体变换（正交旋转、均匀/非均匀正缩放，无非有限浮点数）；
- 双面薄叶必须显式携带 `doubleSided: true`，UV 坐标不得超出 [0, 1] 有效图幅。

### 2.5 验收标准与阶段闭合测试
- **测试 2.1**：生成的 glTF 通过 `cgltf_parse` / `GltfImporter` 语法验证，无报错。
- **测试 2.2**：大树原型单体面数实测控制在 12 ~ 18 万三角形以内。
- **测试 2.3**：全场景总三角形数（展开前唯一网格）控制在 350 ~ 450 万面以内；总实例数控制在 20,000 以内。
- **测试 2.4**：纹理源目录去重后文件数 ≤ 38 张，总体积 ≤ 320 MiB。
- **完成条件**：无头 glTF 校验器通过，输出完整的资产清单哈希，就绪进入 Cook 流程。

---

## 3. 阶段 3：EEngine Offline Cook 集成与资产发布

### 3.1 目标与输入
- **目标**：接入 EEngine 原生离线编译器，完成 Virtual Geometry Cluster LOD DAG 构建、Alpha Coverage 拟合 Mip 链、BC7/BC5/BC4 块压缩，构建出完整的 Scene Release V2 产品包。
- **输入**：
  - 阶段 2 产出的 `pine_forest_canonical.gltf` 及规范贴图。
  - EEngine Native Cooker：`.local/bin/eengine-asset-cooker.exe`。
  - EEngine 离线工具链：`engine/tools/cook-range-gltf-scene.mjs`。

### 3.2 精确文件范围
- `examples/integrated/pine-forest/cook.mjs`（新增森林场景专用 Cook 驱动）
- `engine/tools/offline-asset-catalog.mjs`（审查并确保多实例任务正确分类）
- `engine/tools/texture-codec/AlphaCoverage.cpp`（执行针叶 Coverage Mip 拟合）
- `engine/tools/texture-codec/BcPageEncoder.cpp`（执行 BC7/BC5 纹理编码）
- 产出目录：`examples/integrated/pine-forest/assets/cooked/`

### 3.3 具体执行步骤
1. **环境与存储预算检查**：
   - 检查 D 盘工作区剩余空间（保证 ≥ 40 GiB 用于 CAS 缓存与发布目录）。
   - 校验 Native Cooker 二进制哈希与源码一致性。
2. **调度 `cookRangeScene` 编译**：
   - 执行 `node examples/integrated/pine-forest/cook.mjs`：
     - `prepareConcurrency: 4`, `assemblyConcurrency: 2`, `compressionConcurrency: 4`；
     - 几何进入 `GeometryCooker`：自动划分 128 顶点/128 三角形 Meshlet，构建八叉层次 DAG；对 `doubleSided` 材质自动启用边界扩张（`simplify_dilate_borders`）；
     - 针叶 Alpha 纹理进入 `AlphaCoverage.cpp`：以 `cutoff=0.5` 拟合 10 级覆盖率保持 Mip 链，随后进入 `BcPageEncoder` 压缩为 BC7；
     - 法线贴图压缩为 BC5-RG；ORM 贴图压缩为 BC7；
     - 实例数据序列化为 `SceneProduct` 的空间 Cell 分页结构。
3. **独立验证与账本闭合**：
   - 调用 `verifyOfflineScene`：
     - 验证所有 Geometry Page 的校验和、Query Cut 单调性；
     - 校验 Image Product 页面完整性；
     - 输出 `release.json` 与 `scene-info.json`。

### 3.4 必须保留的数据语义
- 严禁修改 EEngine `GeometryCooker.cpp` 的数学不变量与误差边界；
- 树木原型只编译一次，所有 585 棵树通过轻量 `Instance` 引用同一 `GeometryProduct`；
- 所有临时 CAS 产物与最终发布物分离，发布物必须为不可变内容寻址（CAS）。

### 3.5 验收标准与阶段闭合测试
- **测试 3.1**：`cook.mjs` 正常退出（退出码 0），耗时 ≤ 10 分钟。
- **测试 3.2**：`verifyOfflineScene` 报告 100% 通过，无缺失页面或损坏块。
- **测试 3.3**：最终发布包总体积（Geometry + Image + Scene）在 **120 ~ 150 MiB** 以内（远低于 2.4 GiB 原图体积）。
- **完成条件**：生成有效的 `ReleaseId`，所有访问单元准备完毕，无并行旧链残留。

---

## 4. 阶段 4：Pine Forest Showcase 场景呈现与渲染集成

### 4.1 目标与输入
- **目标**：在 `examples/integrated/pine-forest/` 下构建完整的生产级演示模块，集成天空、大气、主方向光、VSM 阴影、水体材质与电影级相机巡游轨迹。
- **输入**：
  - 阶段 3 发布的 `release.json`。
  - EEngine 运行时引擎核心。

### 4.2 精确文件范围
- `examples/integrated/pine-forest/index.html`（HTML 宿主）
- `examples/integrated/pine-forest/main.ts`（主渲染循环与交互控制）
- `examples/integrated/pine-forest/panel.ts`（UI 参数调节面板）
- `examples/integrated/pine-forest/camera-tour.ts`（8 组特征视角相机路径插值）
- `examples/integrated/pine-forest/water-material.ts`（河流透明水体材质定义）

### 4.3 具体执行步骤
1. **渲染器与场景初始化**：
   - 实例化 `Renderer`，启用核心特性：
     - `enableVsm: true`（16K 虚拟阴影贴图，PCSS 软阴影）；
     - `enablePhysicalEnvironment: false`（使用极低开销的定向光 + IBL 探针配置）；
     - `ambientOcclusion: { enabled: true }`（XeGTAO 环境光遮蔽）；
     - `temporal: { upscaler: "fsr3" }`（FSR3 超分辨率与抗锯齿）。
2. **光照与大气配置**：
   - 创建 `DirectionalLight`（主太阳光）：
     - `intensity: 4.5`, `color: [1.0, 0.95, 0.88]`, `casts_shadow: true`；
     - 模拟原 Blender 下午斜射光影，斜照穿透松树树冠。
   - 创建辅光（天空散射填充）：
     - `intensity: 1.2`, `color: [0.75, 0.85, 1.0]`, `casts_shadow: false`。
3. **资产加载与空间 Cell 激活**：
   - 调用 `loadAssetRelease("examples/integrated/pine-forest/assets/cooked/release.json")`；
   - 绑定场景视口相机，根据视锥体与距离自动激活空间 Cell。
4. **水体与特效装配**：
   - 为河道网格配置专用水体材质（高光微动、折射透视、菲涅尔反射）。
5. **巡游相机与特征视角绑定**：
   - 实现 8 个固定评测视角的一键切换与平滑漫游轨迹。

### 4.4 必须保留的数据语义
- 必须严格走 EEngine 标准 `loadAssetRelease` 接口，不得绕过资产系统直接 hack 显存；
- 渲染管线必须保持 Single Ownership，不引入第二套定制 Renderer。

### 4.5 验收标准与阶段闭合测试
- **测试 4.1**：在 Chrome / WebGPU 中无控制台报错、无 WebGPU Validation Error。
- **测试 4.2**：场景从发起加载到首屏可见（First Frame Visible）耗时 ≤ 1.5 秒。
- **测试 4.3**：8 个相机机位均能正确呈现饱满树林、地面树影、水流与远山。
- **完成条件**：Showcase 可完整流畅交互，提供标准 UI 调试开关。

---

## 5. 阶段 5：质量、性能与资源闭合验证

### 5.1 目标与输入
- **目标**：在目标硬件（i7-11700 / RTX 2060 SUPER 8GB）上执行严谨的量化测试，记录 CPU/GPU 耗时、显存常驻、网络开销，对照 8 组画质基准，产出最终闭合报告。
- **输入**：
  - 阶段 4 运行中的 Showcase。
  - 真实物理硬件监控工具与 WebGPU Timestamp 查询。

### 5.2 精确文件范围
- `validation/labs/pine-forest-acceptance/`
- `validation/labs/pine-forest-acceptance/run_benchmark.mjs`
- `validation/labs/pine-forest-acceptance/analyze_report.mjs`
- 产出归档：`docs/implementation/pine-forest-acceptance-report-2026-11.md`

### 5.3 具体执行步骤
1. **自动化基准测试巡航**：
   - 运行 120 秒自动化相机巡游脚本，覆盖近景林下、密林狂奔、高空总览、树冠特写各场景；
   - 采集每秒帧率（FPS）、GPU Command P50/P95 耗时、CPU 提交耗时。
2. **显存与流式驻留审计**：
   - 监控 `VirtualGeometryResidency` 与 `TextureResidency`：
     - 记录静止状态与高速移动状态下的页替换（Page Eviction/Stage）吞吐；
     - 验证几何常驻池 ≤ 256 MiB，纹理常驻池 ≤ 384 MiB，无内存泄漏（Lease Leak）。
3. **多视角画质对比评估**：
   - 抓取 8 个机位的 1080p HDR 帧与截图；
   - 检查树冠边缘抗锯齿、透光度、树影软阴影过渡、LOD 跳变情况。

### 5.4 验收标准与阶段闭合指标

| 指标类别 | 测量项目 | 验收硬性指标 (Pass Threshold) |
|---|---|---|
| **性能指标** | 1080p FSR3 全场景平均 FPS | **≥ 55 FPS** (RTX 2060 SUPER) |
| | GPU Command 耗时 (P50 / P95) | **≤ 16.5 ms / ≤ 20.0 ms** |
| | CPU 帧提交 Wall Time (P50) | **≤ 2.5 ms** |
| **内存与存储** | 最终 Release 磁盘体积 (全包) | **≤ 150 MiB** (对比原版 2.4GB+ 压缩 >93%) |
| | 冷启动初始下载流量 (首屏) | **≤ 45 MiB** |
| | GPU 总显存占用 (Geometry + Texture) | **≤ 450 MiB** |
| **画质与稳定性** | 远景树冠覆盖率保持误差 | 面积偏差 ≤ 5%，无远景秃顶穿帮 |
| | WebGPU 错误与警告 | 0 Errors, 0 Warnings, 0 Pipeline Compilation Fails |
| | 页面长时间运行（5分钟） | 内存与显存完全稳定，账目清零正常 |

### 5.5 失败时的修正策略
- **若 GPU 耗时超出 18 ms**：
  - 定位瓶颈是光栅化还是 VSM 阴影。若为 VSM，收紧树叶在远距离级联中的投射细分（调整阴影 LOD 偏差）；若为主视口光栅，轻微提高树叶 Foliage Thinning 的聚合度。
- **若近景树叶显得轻微稀疏**：
  - 微调 `extract_tree_prototypes.py` 中的 `growth` 面积补偿系数（从 1.0 提高至 1.15），适度加宽单根针叶宽度，不增加三角形数量即可迅速弥补视觉密度。

---

## 6. 执行进度与工期预估

```
[Phase 1: 资产规格冻结] ────────► [Phase 2: 离线轻量化工具] ────────► [Phase 3: EEngine Cook]
       (已具备基础)                    (核心实现: 2~3天)                   (流水线编译: 1天)
                                                                                  │
                                                                                  ▼
[Phase 5: 验收与闭合] ◄───────────────────────────────────────────── [Phase 4: Showcase 集成]
   (测量分析: 1天)                                                          (场景调优: 1~2天)
```

本工程无需对 EEngine 核心运行时执行侵入式改造，全部核心机制均在离线预处理阶段与资产编译器阶段消化闭合，风险完全可控。
