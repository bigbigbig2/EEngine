---
id: design/pine-forest-eengine-asset-pipeline-2026-11
state: current
verifies:
  files:
    - examples/integrated/pine-forest/main.ts
    - examples/integrated/pine-forest/prepare.mjs
    - examples/integrated/pine-forest/cook.mjs
    - examples/integrated/pine-forest/assets-plugin.ts
    - tools/pine-forest-pipeline/validate-showcase.mjs
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
    - tools/pine-forest-pipeline/convert-forest-materials.mjs
    - tools/pine-forest-pipeline/finalize-forest-source.mjs
    - tools/pine-forest-pipeline/results-2026-11-14/cook-source-v1.json
    - engine/src/render/program/FrameProgram.ts
    - engine/tests/oracle/pine-forest-material-release-gpu.mjs
    - tools/pine-forest-pipeline/bark-normal-pilot.py
    - tools/pine-forest-pipeline/finalize-bark-normal.py
    - tools/pine-forest-pipeline/verify-bark-normal.mjs
    - tools/pine-forest-pipeline/results-2026-11-14/bark-normal-selection-v1.json
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/material/AppearanceRuntimeInputs.ts
    - tools/pine-forest-pipeline/needle-material.mjs
    - tools/pine-forest-pipeline/material-prototype-pilot.py
    - engine/tests/oracle/pine-needle-renderer-gpu.mjs
    - tools/pine-forest-pipeline/results-2026-11-14/material-prototypes-v1.json
    - tools/pine-forest-pipeline/verify-offline-integration.mjs
    - tools/pine-forest-pipeline/material-closure.mjs
    - tools/pine-forest-pipeline/verify-fern-release.mjs
    - tools/pine-forest-pipeline/normalize_materials.py
    - engine/tools/offline-source-image.mjs
    - engine/tools/offline-instance-spool.mjs
    - engine/tools/offline-placement-store.mjs
    - tools/pine-forest-audit/audit_v2.py
    - tools/pine-forest-audit/inspect_render_semantics.py
    - tools/pine-forest-audit/check_exporter_fixture.py
    - tools/pine-forest-audit/inspect_importer_fixture.mjs
    - tools/pine-forest-audit/results-2026-11-14/render-semantics.json
    - tools/pine-forest-audit/results-2026-11-14/summary.json
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/offline-asset-catalog.mjs
    - engine/tools/offline-material-usage.mjs
    - engine/tools/offline-alpha-coverage.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/assets/geometry-product/GeometryProductWorkload.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/native_coverage.ts
    - engine/src/shaders/native_packet_visibility.ts
    - engine/src/render/surface/NativeSurface.ts
---

# Pine Forest：独立资产审计与接入设计

> 当前落点：完整无水森林已 Cook、验证并发布；Showcase 已接入，目标机的完整带阴影画面尚未验收。[当前执行数据与阻塞](../implementation/pine-forest-eengine-execution-2026-11.md#13-完整无水发布与-showcase-接入)。

## 1. Executive Summary

**最新交付边界（2026-11-15）：完整无水源已 Cook；本地 Release 为 786,781,009 B（750.33 MiB）。** 881,649 个外部根放置全部保留；源为 2,068,190 个共享组件放置、177 个 Mesh、6,569,461 个源唯一三角形、30 个材质、87 个唯一图片文件。Cook 后按几何域展开为 2,069,874 条运行时放置、32 个 Cell。966,637,136 B 是源输入大小。材质与几何规格见 §17；实测 Cook、发布及 GPU 障碍见[执行 §13](../implementation/pine-forest-eengine-execution-2026-11.md#13-完整无水发布与-showcase-接入)。后文早期预测和未验收状态保留为阶段背景。

**2026-11-14独立重审，替换提交 `1c8fce3691c810c999f83f799551c8e9a59bac13` 的报告结论，不以该报告为证据。** 本地EEngine基线 `fca96b1795665dfc54b461f80f31d71f861caa90`。起始Sponza prepare修改、日志和后台工具保留。先落地原型候选、参考图和真实资产小 Release，随后经授权 Cook 完整无水森林，沿现有 Scene Release V2 接入；Runtime 只修改现有路径上的容量缺口。

标签：**[已验证]** 本轮实际读取/执行/算术核对；**[源码推断]** 函数推导而未做本森林集成；**[估算]** 条件模型；**[尚未验证]** 不可填写实际产物或性能。节/表标题标签覆盖其内容，所有候选、计划和目标不表示通过。

- **[已验证] `main_scene` / frame37 / Render depsgraph实际逻辑展开4,895,981,046三角形，约48.96亿。** 243个求值Mesh身份去重51,940,661面、50,179,131顶点；不是导出后全部属性内容去重数。含GN求值，排除Cycles shader displacement、光追BVH和体积。232.6万只是未求值raw Mesh。
- **[已验证] 881,649个外部地形散布放置**：585大树、2338幼树、2180草丛、653902苔藓patch、156104地被、14518蕨类、43641岩石、7296枯枝、758枯树/残桩、327树根。内部GN展开后1,114,999个Mesh条目，不等于外部实例。另有水面GN条目和140普通Mesh条目，包含资产陈列与手放对象。
- **[已验证] 大树单体873,671～7,758,811面，不是统一700万。** pine_sapling_medium_a为2,566,218面，旧报告约82万不成立。23种完整树/幼树相加60,981,806面，加其余Mesh身份4,634,695面，得65,616,501面的**静态原型导出算术基线**，不是已导出的文件统计。
- **[已验证] 98外部文件共2,578,063,187 B（2.401GiB），128 Image不等于128文件。** 31森林材质的保守链接闭包涉及97文件，Surface输出链闭包92。另5张height只连Displacement输出链，其中2张树皮在BUMP模式参与着色、3张地形用于真实位移，不能直接删除。原文件已启用2048渲染纹理上限。最终发布图数unknown，待材质数值规范化。
- **[已验证，针对性范围] 两个Offline断点已接通。** Native Catalog v2以80B/行磁盘spool、4096行分页取代全量矩阵JSON；1,114,999放置实际发布273块并逐F32/ID核对。外部图像/多bufferView复用共同Image producer，MASK小Release通过。完整森林质量源仍待冻结，Runtime继续复用。
- **推荐[设计]：混合导出、原型处理、保留全部authored placements、单一Scene Release V2。** Blender负责Render求值/属性材质规范化，官方exporter导隔离原型，专用工具保完整放置身份，glTF后处理共享Mesh/EXT实例。采用真LOD+分类属性减面+受验证约束的覆盖保持候选，不默认卡片化、重铺地被、删实例或重构Runtime。

**撤回旧报告12～18万面/树、95～115MiB贴图、160MiB总包、14～18ms/55～60FPS、任意视角覆盖完全相同等承诺。** 本轮不足以冻结最终比例、纹理规格或2060 SUPER帧时间；本方案规定取得这些证据的方法。

## 2. 可复核数据、范围与真实规模

- [summary](../../tools/pine-forest-audit/results-2026-11-14/summary.json)
- [299对象JSON](../../tools/pine-forest-audit/results-2026-11-14/assets.json) / [CSV](../../tools/pine-forest-audit/results-2026-11-14/assets.csv)：全部要求字段；未测目标面数/产物大小unknown；补充普通放置、求值身份、材质分面、bounds。
- [23原型独立核对](../../tools/pine-forest-audit/results-2026-11-14/prototypes.json)：单体面/顶点、组件数、材质分面、纹理源字节和bounds；23种隔离组件逻辑和均与主Render场景单体一致。
- [98文件/哈希/别名/颜色空间](../../tools/pine-forest-audit/results-2026-11-14/textures.json)、[材质链接闭包](../../tools/pine-forest-audit/results-2026-11-14/material-usage.json)、[尺寸/alpha读数](../../tools/pine-forest-audit/results-2026-11-14/images.json)
- [组件连通性](../../tools/pine-forest-audit/results-2026-11-14/topology.json)、[五档矩阵](../../tools/pine-forest-audit/results-2026-11-14/candidate-matrix.json)、[纹理字节公式](../../tools/pine-forest-audit/results-2026-11-14/texture-cost-formulas.json)
- [资源记录](../../tools/pine-forest-audit/results-2026-11-14/resources.json)、[源与artifact哈希](../../tools/pine-forest-audit/results-2026-11-14/provenance.json)
- [完整材质参数与140普通成员摘要](../../tools/pine-forest-audit/results-2026-11-14/render-semantics.json)、[Blender导出器夹具](../../tools/pine-forest-audit/results-2026-11-14/exporter-fixture.json)、[Native导入容量夹具](../../tools/pine-forest-audit/results-2026-11-14/importer-fixture.json)、[实际宿主配置](../../tools/pine-forest-audit/results-2026-11-14/hardware.json)

完整节点图/实际modifier输入/矩阵JSONL/stdout/stderr：`D:/data/opensourceModel/forest/audit-2026-11-14-independent/`；最终full/layout用其census-final子目录。源blend SHA/大小见provenance；未保存源文件。11-12 JSON/log/summary和11-13脚本/结果已读取，新数字来自新进程。

[已验证] Blender5.2.2 LTS，build d13f752e3b9c。custom RenderEngine回调确为RENDER；保留GN、Render modifier、frame/simplify，只关闭compositor、选第一layer和1×1输出，不做Cycles着色或额外整林Realize。layout明确关闭trees GN仅作外部census，不能把其629,185,061面叫最终森林；根身份/矩阵与full交叉核对。

最终full71.459s、private峰值12,491,689,984B（11.634GiB）、working约11.148GiB、exit0；首轮79.354s，面数一致。layout-final50.447s/private5.692GiB；图片29.354s；原型/组件各独立进程串行。每进程32GiB/600s上限。单份full矩阵约489MiB、layout约392MiB；初次/最终原始输出均保留，磁盘实量见provenance，不是Cook临时量。

原始根身份及F32矩阵交叉核对881649/881649一致，重复/缺失/差异/残留均0；最终验证摘要见[verification](../../tools/pine-forest-audit/results-2026-11-14/verification.json)。它是数据与链接校验，不是GPU或画质资格。

加载时修复两条旧节点链接：Group Input:Input_4→Clamp:Value、Input_3→Clamp.001:Value。当前5.2.2结果不自动等同原作者旧版像素。第二fog合成层、shader位移后微几何与Cycles完整参考未测，不计为零。

补充RNA读取[已验证]：原文件3840×2160/50%，实际1920×1080，Cycles300 samples/adaptive .01/seed0，Filmic、Medium High Contrast、曝光+1、gamma1。use_simplify=true，texture_limit_render=2048。Camera1为25mm、36mm传感器、near .1m/far465.7m、无DOF；精确matrix及sensor_fit在render-semantics.json。场景开启Cycles camera cull，但140普通Mesh自身均未启用camera cull；仍不能将本报告的依赖图规模称为实际可见/光追提交量。独立诊断仅读参数，3.173s/private峰值5.643GiB、exit0，未生成森林参考像素。

| 口径[已验证] | 值 | 含义 |
|---|---:|---|
| 历史main raw unique | 2,326,330 | 未求值 |
| Render Mesh身份去重 | 51,940,661 | 243 Mesh，非跨内容去重证明 |
| Render逻辑面 | **4,895,981,046** | 逐实际placement求和，非单树平均外推 |
| Render Mesh放置 | 1,114,999 | 含内部枝叶 |
| 其中is_instance | 1,114,859 | 另140普通Mesh |
| 外部scatter根 | **881,649** | 每authored放置一次 |
| 大树逻辑面 | 2,764,555,239 | 585棵，均值约4.726M/树 |
| 幼树逻辑面 | 1,657,361,812 | 2338棵，均值约708880/树 |
| 其他逻辑面 | 474,063,995 | 地被、陈列、水/地形/遗迹等 |
| 保守变换AABB | **229.451×211.106×39.827m** | 局部box变换，含陈列区，非世界顶点tight AABB |

51.94M内部共享身份、60.98M完整树原型相加、未来canonical内容去重数不同。未来canonical数unknown，不择最小数给另一导出结构作预算。

### 2.1 全部外部放置[已验证]

| 类别 | 数量 | 说明 |
|---|---:|---|
| Scots Pine大树 | 266 | 5变体 |
| Silver Fir大树 | 319 | 6变体 |
| 中幼树 | 1239 | 松491、冷杉748 |
| 小幼树 | 1099 | 松243、冷杉856 |
| Moss patch | 653902 | 多patch和真LOD0/1 |
| Cover | 156104 | pine155549、其他555 |
| Grass clump | 2180 | 非每根内部叶片 |
| Fern | 14518 | 两套及真实LOD |
| Rock | 43641 | 河石/林地石/混合集合 |
| Dead branch | 7296 | 两套 |
| Dead tree/stump | 758 | 真LOD0/1 |
| Roots | 327 | 两变体 |
| 合计 | **881649** | 不含普通陈列、地形、水、手放 |

CSV instances可独立求和；非树instanced_triangles可能含普通陈列，不能直接除scatter数推单体。树单体由外部根与真实组件闭包得出。

### 2.2 每种树[已验证]

木质=bark/trunk材质面相加；twig含细枝和针叶，不能冒称已按材质精确分开二者。顶点/属性/纹理/bounds见JSON与原始报告。

| 原型 | 外部根 | 总面 | 木质材质面 | Twig材质面 | 枯枝材质面 |
|---|---:|---:|---:|---:|---:|
| fir_sapling_medium_a | 257 | 966,964 | 14,086 | 951,986 | 892 |
| fir_sapling_medium_b | 228 | 594,144 | 7,166 | 586,086 | 892 |
| fir_sapling_medium_c | 263 | 603,791 | 7,308 | 595,591 | 892 |
| fir_sapling_small_01 | 268 | 157,402 | 546 | 156,856 | 0 |
| fir_sapling_small_02 | 292 | 150,876 | 510 | 150,366 | 0 |
| fir_sapling_small_03 | 296 | 124,743 | 384 | 124,359 | 0 |
| pine_01 | 51 | 6,436,161 | 107,478 | 6,326,377 | 2,306 |
| pine_02 | 52 | 4,112,440 | 93,014 | 4,017,120 | 2,306 |
| pine_03 | 52 | 5,698,270 | 66,658 | 5,629,306 | 2,306 |
| pine_04 | 59 | 6,689,675 | 106,552 | 6,580,817 | 2,306 |
| pine_05 | 52 | 7,758,811 | 106,414 | 7,650,091 | 2,306 |
| pine_sapling_medium_a | 158 | 2,566,218 | 11,390 | 2,552,441 | 2,387 |
| pine_sapling_medium_b | 178 | 1,822,953 | 8,678 | 1,811,888 | 2,387 |
| pine_sapling_medium_c | 155 | 1,480,781 | 6,882 | 1,472,720 | 1,179 |
| pine_sapling_small_a | 71 | 142,506 | 540 | 141,966 | 0 |
| pine_sapling_small_b | 99 | 122,235 | 486 | 121,749 | 0 |
| pine_sapling_small_c | 73 | 133,403 | 528 | 132,875 | 0 |
| silver_fir_01 | 45 | 7,278,064 | 105,500 | 7,170,108 | 2,456 |
| silver_fir_02 | 54 | 3,920,129 | 88,202 | 3,829,471 | 2,456 |
| silver_fir_03 | 53 | 4,349,198 | 56,784 | 4,289,958 | 2,456 |
| silver_fir_04 | 66 | 3,985,750 | 93,172 | 3,891,004 | 1,574 |
| silver_fir_05 | 50 | 1,013,621 | 92,438 | 919,395 | 1,788 |
| silver_fir_06 | 51 | 873,671 | 55,876 | 816,007 | 1,788 |

原始pine_needle为4～18面、fir_needle为6面；重复生成/层级才重，含开放多折面薄片，不一概叫封闭棱柱。

## 3. Blender职责、GN、Proxy与LOD

[已验证] trees152对象是树/枝/针原型生产区；main_scene147对象是地形、控制曲线、散布、灯光相机、自然资产陈列、手放遗迹。跨Scene Object/Collection Info引用真树，不简单相加两个Scene原始Mesh。

terrain_main实际修改器 **path→river→terrain→Subdivision**，无旧报告所谓scatter修改器。SIMPLE subdivision viewport0/render2，GN另有细分/位移和散布。地形1050625顶点/2097152面；path、river_bed是控制曲线，不必各导一份地面。river_water是Curve+river_flow，245505顶点/483328面，POINT FLOAT UV1/UV2，无标准uv_layers。

补充只读检查确认path/river_bed均无modifier、bevel=0、extrude=0，to_mesh为0三角形，没有被Mesh统计漏掉的可见带厚度道路/河床。结果见[curve-helpers](../../tools/pine-forest-audit/results-2026-11-14/curve-helpers.json)。

main_terrain依赖path/sides/tree_roots/river/river_rocks属性、多扫描材质混合；GN变形与shader displacement不同。静态转换保最终形状与blend/bake，不能UV0加一张diffuse声称等价。河流有Scene Time和frame/100 driver，静态导出冻结形状/相位；流向、波纹、折射交现有Transparency/材质。

节点图[已验证]：terrain调用多层NodeGroup后Join Geometry；.001引用pine_cover，Separate/Reset Children=true；.002在岩石真LOD0/1与rock_proxy间Is Viewport选择；.006引用fir_trees_l与fir_proxy_large；.021/.022/.023服务残桩/枯树/混合自然。距离辅助.010..020显式引用 **Camera1**。Render仍按Camera1距离选择真LOD0/1/密度，不全是LOD0。

[设计] 固定frame/Camera1/seed/密度冻结881649放置及源LOD；自由漫游不按新相机重散布。LOD1映射LOD0须确认pivot/UV/形态，不同时放两者。大树无等价named LOD1，Proxy不可替写实树；草石LOD1是真资产。

受限VIEWPORT诊断34680 Mesh/8191507面，但明确抑制树GN，**不是原始未经修改Viewport统计**，不作同质量对比。

silver_fir_04的66根产生68442 Mesh，即1037组件/树。persistent_id inner-to-outer，外部根一项，curve mesh wrapper再加层，枝叶更多层。**整树矩阵取原始根，不能取首个内部木质组件。** 诊断仅旁路Group Output前最后Realize，不改上游：pine_01有1773组件（1740 twig+33其他）且仍6436161面；pine_sapling_medium_a有691且仍2566218；fir01为1726组件、fir中幼苗a为281。不是正式转换。

140普通Mesh含原型陈列，Render仍show_self=true，不能凭“备用”删字面Render条目。发布明确引用定义/真场景成员，保排除理由；陈列区是否Showcase成员需基线确认，不记作几何优化收益。

## 4. 实际瓶颈与几何机会

[已验证/源码推断] 树类贡献约90.3%逻辑面，pine01 twig占98.29%。Blender还算GN属性、地形/河面、实例，Cycles另有BVH/纹理/着色/位移。**48.96亿逻辑面不等于全部复制常驻**；审计private也非Cycles显存。

| Raw topology代表[已验证] | 面 | exact-position组件 | 最大组件面 | 含义 |
|---|---:|---:|---:|---|
| pine_twig_02 | 4312 | 266 | 986 | 大枝/小针混合，不能统一thin |
| fir_twig_main_a | 6596 | 720 | 205 | 712个8面组件 |
| grass_large_b_lod1 | 2447 | 87 | 74 | 叶/簇分别处理 |
| moss_patch_01_lod1 | 560 | 560 | 1 | 独立三角形，折叠易停滞/损覆盖 |

这是raw，候选须对求值/live属性再查。Wood适合属性QEM，细枝保连接/枝尖；针草先比较G5面积保持与完整thin。遗迹单体262K～534K，非旧报告15K～45K，可交VG。地形保道路河岸边界，不与针叶共享比例。

## 5. Solstice源码、真实森林文件与复用边界

### 5.1 固定来源和文件[已验证]

本轮从官方读取固定 **cf9b382e90d7da65563841f4b75203c228c2a499 / MIT**；旧本地c2a081b不混作同revision：

- [thin.rs](https://github.com/SamG-Coder/solstice/blob/cf9b382e90d7da65563841f4b75203c228c2a499/crates/solstice-builder/src/thin.rs)、[dag.rs](https://github.com/SamG-Coder/solstice/blob/cf9b382e90d7da65563841f4b75203c228c2a499/crates/solstice-builder/src/dag.rs)、[texture.rs](https://github.com/SamG-Coder/solstice/blob/cf9b382e90d7da65563841f4b75203c228c2a499/crates/solstice-builder/src/texture.rs)
- [forest.rs](https://github.com/SamG-Coder/solstice/blob/cf9b382e90d7da65563841f4b75203c228c2a499/apps/bake/src/forest.rs)、[procgen foliage](https://github.com/SamG-Coder/solstice/tree/cf9b382e90d7da65563841f4b75203c228c2a499/crates/solstice-procgen/src/foliage)
- [file.rs](https://github.com/SamG-Coder/solstice/blob/cf9b382e90d7da65563841f4b75203c228c2a499/crates/solstice-asset/src/file.rs)、[paged.rs](https://github.com/SamG-Coder/solstice/blob/cf9b382e90d7da65563841f4b75203c228c2a499/crates/solstice-asset/src/paged.rs)、[streaming](https://github.com/SamG-Coder/solstice/blob/cf9b382e90d7da65563841f4b75203c228c2a499/crates/solstice-render/src/streaming/mod.rs)

官方Forest scene.txt指向[2026-11-12-2047](https://github.com/SamG-Coder/solstice-scene-forest/releases/tag/2026-11-12-2047)。文件146927225B（140.12MiB），官方SHA256 `225b4a8027870b9be6ec93a658a9ace52020f4e54ffb7e182b6e101a3861228b`。本轮只Range读取32B header+2299347B manifest，解压4789960B，**未整包独立核验SHA**。按源码v4/u64 slice/Pod布局解析[manifest前缀](../../tools/pine-forest-audit/results-2026-11-14/solstice-forest-manifest.json)：

| 字段 | 读数 |
|---|---:|
| Mesh / Instance / Material | 21 / 2276 / 10 |
| 唯一源面 / 逻辑源面 | 3041306 / 287763636 |
| Cluster / Node / Set | 58098 / 14027 / 10525 |
| Geometry pages / pinned | 1427 / 1 |
| pinned raw bytes | 63380 |
| 纹理 | 9层，1024，Block |
| hierarchy depth | 6 |

格式源码revision不证明场景恰由此commit构建；release无完整receipt，二者不冒称相同。

### 5.2 完整算法闭包[源码核对，本地映射为设计]

| 上游函数/阶段 | 必须保留的语义 | EEngine本地去向 |
|---|---|---|
| find_pieces | position连接并查集；锁点排除；组件≤1/8；不足8片回rest | 候选离线工具，未移植 |
| set_aside_wide_pieces | 中位宽度×3；宽枝回rest；不足8片再回退 | 不只抄随机删片 |
| thin/placement_hash | 质心float bits稳定hash排序；累计到目标面后停止；source对应 | recipe/piece ID，比例不保证恰好达到 |
| shape/enlargement | 平面主轴16次迭代；先增短轴、再均匀增大 | 位置/法线/误差oracle |
| tube_radius | 法向抵消0.3判断、主轴/半径、corner normal径向放大 | 管/薄片分支不可省 |
| DAG group reduction | 共享点锁，rest属性简化，0.9/0.75/target接受，收益拒绝，误差累加+量化步长，单调bounds，新位置属性对应 | 不整套替换G5，先独立源候选 |
| masked_mip_chain | alpha加权色、透明颜色填充、每tile覆盖、最多4×4/min8、Bayer tie rank、小mip合并 | 参考，不与本项目fixed/mean暗中混用 |
| texture compress | 色BC7、normal RG与material RG分别BC5、小mip块padding | 用现有Image6 BC7/5/4，不移植文件Runtime |
| forest build/Layers | 4 grass patch、wood/leaves同根、species atlas共享 | 分类共享参照，不重铺Poly Haven |
| file/paged/streaming | 128KiB页、manifest/pinned粗层、按mip读取、缺页完整父替代 | 复用Release/Residency，不加.solstice loader |

官方Forest**每叶/针/草有几何，不是统一透明卡片**。草patch默认2m/四变体/70m草甸，160m地面；oak/birch/fir/bush八植物变体、wood/leaves各mesh。它从源头复用，不等于把本场景88万放置重掷为四种8m patch。

表面积补偿不保证任意方向投影/遮挡相同，alpha/方向/遮挡/透光会改变。donor thin error主要计存活顶点位移，**不自动证明EEngine source→coarse双向coverage误差**；若接入G5须保删片距离/完整误差和Query对应，不照搬一个float通过合同。

独立设计时为Reference；后续执行在独立离线实验工具直接复用thin.rs，MIT notice与函数映射已记入docs/porting/renderer.md；未移植完整Solstice DAG或Runtime profile。EEngine已有meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4` / MIT的clod/codec，不把已有面积保持算森林新增。

### 5.3 性能归属[来源已核对，未本机复测]

固定README的26945实例/8.76B/179MB、RTX5080 native Vulkan 1600×900 High 5.9ms不能绑定当前Forest文件；cove flyover 3.8ms、cove streaming首图6MB也不是森林。forest storm0.5ms仅1280×720/RTX5080天气增量；1080p云是scope非整帧。当前Forest完整帧时间、相机/quality/浏览器/构建成套数据**尚未验证**。不按纸面比例换算2060 SUPER，不移植可见性竞态或降低EEngine正确性追数字。

## 6. 三条几何方案与推荐

### 6.1 A：原有LOD

[已验证/设计] 岩石/草/moss/fern/枯枝/树根/残桩有真LOD0/1，作者当前Render选择作零改形基线。大树Proxy不能替写实树。选一个源交VG建DAG，不把LOD0/1同时发布重叠，不套另一Runtime距离链。优点低工程成本；风险为Camera1远处LOD1被自由相机近看、pair的UV/pivot/形状不保证相同，映射LOD0必须验证。

### 6.2 B：分类传统减面[设计]

| 部位 | 规则 |
|---|---|
| 树干/粗枝 | 属性QEM，保冠形/根部、UV seam、硬法线、材质界；先看50/25候选 |
| 细枝 | 分组保连接/尖端，不与干共享参数或当needle删除 |
| 针叶 | 单片已很少面，折叠易停滞/损轮廓；100%作近景基线 |
| 草/fern/moss | 连通性+alpha判断，不让单三角形全部消失 |
| 岩石/枯木/遗迹 | 先A再B，保接地/洞口/接缝；隐藏细节仍须保Query |
| 地形/道路/水岸 | 形状误差/blend/边界优先，不凭比例验收 |

Decimate可作候选，最终优先已有meshoptimizer属性简化；检查非流形、开放边缘、退化、split normals、tangent handedness、half UV范围。weld包含live属性，不仅position。

### 6.3 C：覆盖保持piece thinning[设计]

在求值后needle/grass/moss上按组件分类、木枝与薄片分开，保§5完整分支，做100/50/25/12.5/6.25%实验。多方向剪影/分区覆盖/孔洞/逆光/阴影选版本，不只总面积。放大会膨出树冠、变粗枝尖、损近景光照，稳定hash不解决这些。

**Exact精确对应最终选定canonical源的完整叶层，不用coarse LOD回答，不改SSE/容差。** 源删片会改变相对Blender的Exact几何，必须在source/recipe ID及质量/Query差异报告明示，不能声称与原三角形相同。要求原几何一字不变则100%源保留、C仅coarse LOD；那不会减少导入/Exact存储，须另闭合G5 group误差。不建两套不对应Render/Exact owner。

### 6.4 量化实验点[算术已验证，算法/质量未验证]

| 原型 | 100% | 50% | 25% | 12.5% | 6.25% |
|---|---:|---:|---:|---:|---:|
| pine_01 | 6436161 | 3218081 | 1609041 | 804521 | 402261 |
| pine_sapling_medium_a | 2566218 | 1283109 | 641555 | 320778 | 160389 |
| fir_sapling_medium_a | 966964 | 483482 | 241741 | 120871 | 60436 |
| moss_patch_01_lod1 | 560 | 280 | 140 | 70 | 35 |
| grass_large_b_lod1 | 2447 | 1224 | 612 | 306 | 153 |

这是ceil(T×ratio)预算，**不是实际合法结果**；JSON完整矩阵覆盖散布原型，actual/error/coverage/Cook字段unknown。不为填表偷做最终转换。

推荐 **A+分类B+有条件C**：先极少原型确认已有G5面积保持效果；只有实际停滞/质量差和对照收益支持才复用/忠实移植C。卡片/针叶atlas聚合是另一种表示/光照取舍，不冒称Solstice原算法或默认97%减面。

| 目标 | 不可混淆的关系 |
|---|---|
| Source面 | 仅coarse LOD小不减source |
| Cook时间/峰值 | C增加离线阶段，分import/LOD/encode/IO测 |
| DAG/Query包 | coarse可小，Exact叶/Query由source决定 |
| Residency | 取view/shadow/query工作集，非总包 |
| 每帧成本 | tri少不必winner少，alpha/Surface/VSM分别测 |

### 6.5 不默认twig全实例或patch重铺[设计/Cost Card]

pine01可从6.44M展开面识别为约133568独立组件面，但每树约1773组件显著扩增flat Runtime实例/cull/Query元数据；现有Scene无廉价GPU两级模板实例，不为示例新建。离线保层级供分类，Runtime用树/有限domain。

重铺moss/cover为4～8大patch改变布局/密度/重复感，否决。完整保留放置的tile静态融合也可能将数亿逻辑地表面复制成独有tile，膨胀Cook/Release；须同时算source复制/Query身份/streaming粒度，不能只报实例下降。Atlas算padding/过取税。

优化0/50/100%收益：0%有效减面只有分类/烘焙税，不进普通hot path；50%要节省覆盖元数据/误差/放大成本；100%也不能删实例/漏Query。ideal不赚钱否决。质量必要工作与优化收益分别记账。

## 7. 纹理真实依赖与轻量化

### 7.1 实测[链接闭包为保守上界]

| 项 | 值 |
|---|---|
| 外部源 | 98文件，2578063187B |
| world EXR | 287480666B，8192×4096 |
| 尺寸 | 94张4096²、3张3854×4096、1张8192×4096 |
| 字面Render材质 | 46种，链接97文件 |
| 森林材质 | 31种，链接97文件 |
| Surface | 92文件，2204945380B |
| Displacement-only | 5文件，85637141B |

5张为fir_bark_disp、forest_ground_04_disp、forest_leaves_04_disp、pine_bark_disp、rocky_trail_disp。这里的“Displacement-only”仅指**图输出链**，不是最终渲染用途：fir/pine bark及dead/sapling branches的材质displacement_method=BUMP；main_terrain为DISPLACEMENT。2张树皮height需参与法线转换，3张地形height需保留实际位移结果，完成后才考虑剔Runtime，仍保离线源。dead_tree_disp、dead_tree_tiled_disp、tree_trunk_disp在Surface链参与bump。dead_tree虽设置BOTH，但输出Displacement未连接，不能因此虚增微几何。EXR保参考，Weather/IBL替代可不发布，但匹配曝光/太阳/天光，不称零视觉变化。

16个文件被多个Image数据块引用，具体别名与颜色空间见textures.json/render-semantics.json。原森林材质仍引用97个独立源文件，不能仅靠去除陈列材质声称删掉大量源图。92是Surface输出socket闭包，不包含BUMP模式读取的2张树皮height；它不能直接用作完整着色输入计数或最终产品数。

闭包按真实output/socket/group追踪，对一般节点保守遍历输入，未证明每分支数值非零；**97/92不是最终Cook张数**。材质规范化后出typed清单。产品key除了源SHA还含color space、role/channel、normal basis、UV/sampler、cutoff/factor、coverage/mip/producer，不把同源sRGB/linear错误同产品。

四张*_alpha文件A全1，mask在R/RGB；R≥0.5全图覆盖fern02=15.335%、fir_twig=47.809%、grass=16.118%、pine_twig=77.674%，不是冠层投影/最终shader覆盖。pine_cover_diffuse和rock_moss_set_02_diff有非1 A，当前可达输出Color非Alpha；不能有A就MASK，也不能漏独立mask/tint。

### 7.2 材质规范化与规格[设计]

1. 31材质逐一列可代数转换/原型bake/地形多层native路径。twig有额外mask/tint及translucent组合，不假装三张PBR图等价。
2. 将最终cutout标量（mask/factor/组合）写标准base A、factor1，已有Image生成独立exact R8。不能复制灰度图全1文件A。薄透光用显式foliage参数，不用BLEND代轮廓MASK。
3. ORM须同UV/transform/wrap/分辨率/语义；M0/AO1常量时**已有BC4 rough比空通道BC7 ORM可小一倍**。27rough不必27ORM，算samples/IO/bytes后选。
4. bark/大石/遗迹/地面4K/2K，twig2K/1K，小草/fern/moss1K/512。近皮/低UV密度地面不统一1K；normal看角误差/掠射高光/roughness、确认BC5正Z重建。
5. Atlas只合相容语义/过滤/密度小资源，保gutter/区域coverage/streaming；扫描叶图常已atlas，先不全局重排。source图数、bake图数、typed产品数分报。

31项逐材质输入绑定、Principled常数、Mix/Add/Transparent/Translucent关系、Bump/Displacement模式、组参数和处理建议已列入render-semantics.json；完整ramp/Math/Mix blend_type等保存在其raw_diagnostic及哈希。不能仅用PBR默认IOR代替源中.01～.5不等的Specular IOR Level。pine_twig为P(alpha来自RGB)+额外translucent，fir_twig还在外层透明Mix再次使用alpha；moss/pine_cover的Add位置也不同。把所有这些整体改成单一MASK gate不是已经证明的代数等价转换。fir_twig还从Geometry Position驱动Noise/Ramp，逐原型烘一张UV颜色不能保持各放置的世界位置变化；优先复用现有native Material Graph表达，选择bake近似时须记录差异并验收。地形多BSDF/水体体积同理。

源参考已经限制2K：应先比较“原设定2K参考→2K规范源”，4K为解除原texture limit的单独增强实验，不能把该增强基线冒称原图实际质量。所有档位的近景要求仍按像素检查，原设定本身不是自动允许全图降到1K的证据。

### 7.3 复用当前编译[源码推断]

textureTask→prepareOfflineImage→fitAlphaCoverage(可选)→nativeCook/optimizeImage→compileAssetRelease。--vt是 **Image6/OEIM+RDO-BC7/BC5/BC4/R8+Zstd bc-page**，144²物理页含128²内区、tail/fallback/Range；resident仍AVIF+Spark，exact alpha resident R8。不另起KTX2/Basis主线。

fixed MASK用NVTT nvtt-bilinear-coverage-v1（0<cutoff≤1/factor1）；hashed用mean-alpha-v1与premultiplied-linear-v1，保持main/VSM/point-query/temporal合同，不叠加两种mip。见[植被专项](eengine-foliage-coverage-2026-11.md)。Island Tree maxLod6/hash非松针默认，现有two-sided border dilation不等于piece thinning。

### 7.4 体积分口径[公式，未Cook]

全mip BC7/BC5约4S²/3 B，BC4约2S²/3，R8约4S²/3，RGBA8 canonical约16S²/3；小mipceil到4²块。

| 单图全mip | 4K | 2K | 1K | 512 |
|---|---:|---:|---:|---:|
| BC7/5或R8 | 21.333MiB | 5.333MiB | 1.333MiB | .333MiB |
| BC4 | 10.667MiB | 2.667MiB | .667MiB | .167MiB |
| RGBA8 | 85.333MiB | 21.333MiB | 5.333MiB | 1.333MiB |

**[估算/低可信预算例]** 92源暂按29色/25normal/27rough/11mask-height编primary，即73个BC7等效图，最终bake数会变；独立alpha先Nα=4～8做敏感性。全4K primary1557MiB，页税144²/128²=1.265625后1971MiB，加alpha85～171MiB+tail/fallback/目录。不能源2.4GiB直接推出95MiB Release。

Balanced例：12色2K+17色1K、12normal2K+13normal1K、27rough1K、11辅助512，primary187.8MiB、页税后237.7MiB，加4～8张1K/2K alpha5.3～42.7MiB，即全逻辑图243～281MiB+尾/回退。Lightweight色/normal1K、scalar/辅助512约99MiB paged primary，加alpha1～11MiB。High全4K约2.0～2.1GiB。**预算分配不证明哪些图能无损降级。**

Release=Σencoded page/tail/exact blob+OEIM/locator；仅假设Zstd/raw=.6～1，Balanced146～281MiB+目录，不是实测/保证。Cook中间含源/RGBA mips/候选/CAS/spool，92图全链RGBA约7.7GiB（非同时RAM）。GPU allocated取pool/bank spare/对齐/pending-retiring峰值，resident工作集取view/light/query页；R8整图resident不随RGB VT省掉。冷启动另含全成员目录/active alpha/bootstrap/代码，不能等同总包。

## 8. Blender到glTF三路线与格式

[已核对本机源码] exporter在D:/blender/5.2/scripts/addons_core/io_scene_gltf2。blender/exp/tree.py用bpy.context.evaluated_depsgraph_get采GN（viewport）；gltf_renderable查hide_render，不创建RENDER graph。export_gpu_instances说明限同父子节点且警告多材质遗漏；manage_gpu_instancing组合无子节点的同mesh兄弟，不能保证任意嵌套GN。

[夹具已验证] 本机5.2.2标准exporter：仅有CORNER FLOAT_VECTOR属性UVMap、无uv_layers的quad，材质Attribute→Image Vector，导出产生TEXCOORD_0。另一微型GN用Is Viewport在2面quad/12面cube间选择，custom RenderEngine确实得到RENDER/12面，但Apply Modifiers导出仍是2面。结果证明直接export不能替代本森林的Render提取；这是合成夹具，尚未证明每个复杂源材质都能被exporter识别，也未导出森林资产。

primitive_extract::manage_material_info **已支持**Attribute引用的CORNER FLOAT_VECTOR UV取XY/POINT属性，uv_layers空不等于必丢UV；复杂shader group是否被材质识别器追到仍须样本验证。推荐显式UV0/必要UV1/tangent/color规范化，不把风险误报确认Importer bug。

| 路线 | 工作量/可靠性/体积 | 决策 |
|---|---|---|
| 官方直接整场 | 工具少，但viewport选择、嵌套、shader、超大JSON/GLB未闭合；Apply Modifiers不保Render状态 | 仅极小样本oracle |
| 全自写exporter | 可控Render，但自担triangulation、normal/tangent、PBR/UV/索引维护 | 不复制完整exporter |
| **混合** | Render审计定原型/矩阵，官方导规范原型，侧车+glTF后处理共享mesh/EXT；中等工作量 | **推荐** |

[设计] 小主Scene glTF JSON+分原型/placement外部bin+相对图像URI；GLB仅小样本且length<2³²B，发布用现有shards/u64 locator。EXT只TRANSLATION/ROTATION/SCALE，stable source ID独立source-map，不塞_ID（当前Importer拒custom）。不能可靠TRS则普通node matrix共享mesh，不近似shear；matrix/TRS互斥，quat unit±1e-4。

Blender Z-up→glTF Y-up basis B：顶点/normal/tangent同basis，placement M'=BMB^-1（或官方根轴节点等价方法，只选一个）；Python row-major转column-major，米保持1。验证非均匀scale/旋转/det sign/normal世界位置，不把prototype含world后再套一次。

去重含全部live属性/索引、slot与alpha/two-sided兼容性；几何跨具体材质复用不等于材质身份合并。保23变体、源LOD、每placement ID；不把百万内部twig作为默认Runtime表示。所有URI进入不可变source snapshot/lease，不边导边Cook。

## 9. EEngine源码兼容性

已支持表示源码合同存在，**不是本森林集成通过**。

| 检查 | 状态 | 证据/动作 |
|---|---|---|
| EXT实例 | 已支持 | InstanceMatrices校验TRS/count/finite/quat；小夹具验证3放置及父scale/translation合成，_ID拒绝实证 |
| Node/matrix/TRS | 已支持 | ParseSource互斥/finite，cgltf world合成，InstanceProduct精确matrix例外 |
| Mesh/Primitive/Material | 已支持 | Catalog tasks及node/mesh/ordinal/primitive映射，不按循环顺序拼 |
| Material/Domain | 部分支持 | mergeOfflineGeometryPrototype每8domain切Model，release slot<8；树2～4材质容纳，地形待规范化 |
| 一原型只Cook一次 | 已支持 | primitive actions/CAS、offlineGeometryPlacements，不按placement复制输入 |
| MASK/two-sided/cutoff | 已支持 | PrimitiveFlags/offlineMaterialInputs/MaterialProduct；Blender材质转换仍需做 |
| 松针coverage | 需要验证 | fixed/mean/hash、resident R8、premultiplied色、main/VSM/query闭包 |
| UV/Normal/Tangent/Color | 部分支持 | DecodePrimitive normal/tangent/UV0/1/COLOR0、缺normal生成；Blender特殊属性需验证 |
| 地形/水shader等价 | 不支持自动转换 | bake或现有native材质表达 |
| 200m Cells | 已支持，待分布验证 | translation floor(x/64)三维cell，完整bounds，跨cell仍唯一placement；非可见性切块 |
| G/Image分离 | 已支持 | 独立Geometry/Query、Image6/OEIM，model/image按需读取 |
| Scene Release V2 | 已支持 | AssetRelease v2/loadAssetRelease；root旧profile名不证明图像仍v5 |
| 示例全Cell激活 | 确认如此 | Sponza examples/lib/cooked-scene循环activateCell；Zorah source.attach遍历全成员；非全payload驻留 |
| 881K单Catalog | **已支持分页，森林源待集成** | v2 spool/4096行页/JSONL source-map/Cell spill；1,114,999夹具发布273块并逐项核对；stdout仍只准入64MiB header |
| 外部glTF+纹理整链 | **已支持已测格式，森林材质待转换** | URI/GLB/multi-bufferView/inline共用描述/hash/lease；Range入口调用同一纹理producer；MASK/exact-alpha小Release通过 |
| 组合效果/画质 | 需要验证 | NativeSurface/coverage/VSM/Weather/NativeTransparency/Post有owner，非Cycles等价证明 |

examples/modules/forest当前是选择单GLB造100000实例的能力示例，关闭VSM/physical environment/AO/SSR，不是Poly Haven Showcase，也不能其FPS作森林验收。

### 9.1 离线闭包设计与实施映射[基础修复已实施，完整森林待集成]

**P1 placement容量。** GltfImporter.cpp::InspectGltfCatalog、asset-core/include/eengine_asset/GeometryCooker.h、asset-core/cli/main.cpp、offline-asset-catalog.mjs、offline-geometry-products.mjs、compile-offline-geometry.mjs、offline-assembled-geometry.mjs、compile-asset-release.mjs及checkpoint/source-map消费者。Native一次source session出有界tasks/header+placement spool，JS每页≤4096、核对总count/hash/source snapshot；有界迭代映射Model/ID写Instance blocks。保stdout上限，不百万矩阵JSON化。旧groups.rows已替换为cell/model spool；resume/receipt/count消费者已一起切换，结果见§15。

验收>524288大实例小几何：零漏/重、稳定ID、内存上界、abort/resume，不先Cook森林。增加常数只转移stdout/JS膨胀，不闭合。区域多Release可避部分cap，但全景身份/发布维护复杂，不是推荐单Scene方案。

[已验证，历史基线] 重审初始.local二进制及receipt与当时源码一致；524289负夹具仅6292236B输入、0.097s、peakWorking55,885,824B，未Cook任何几何。此失败是可重复的输入容量边界，不是猜测百万实例必然超显存。小正夹具661B Catalog输出保ordinal/material/primitive，外部bin被接受；这是修复前证据；当前1,114,999成功夹具和外部image小Release已补足基础链路验证，不能把旧负例继续当作当前限制。

**P2 external image接线。** cook-offline-scene.mjs、offline-asset-catalog.mjs、新增offline-source-image.mjs与Range入口已共享编排。统一解析relative buffer/image URI或bufferView range，图像纳入snapshot/hash/lease，复用prepareOfflineImage/textureTask/nativeCook/compileAssetRelease。拒非法URI/短读/变更/unsupported mime，按有界图像span读取，避免为嵌图读取整个超大GLB。外部图、多bin、转义、截断、MASK typed与嵌入GLB针对性检查已通过，不新建森林Cooker、不改算法/Runtime ABI。

其余由Blender工具先解：UV规范化、材质转换、terrain blend/river bake、cutout薄透光、LOD源。无证据要求重构VG/VT/Renderer/Exact。

## 10. Offline到Runtime数据流[设计]

```text
只读blend+textures / frame、Camera1固定
 → manifest：原型、全部外部ID/矩阵、LOD、材质、源hash
 → 隔离Render求值 / 属性材质规范化 / 原型候选
 → 官方原型glTF+placement侧车 → 共享mesh/EXT、外部bin/images
 → Native Catalog v2 header+80B源行spool/4096行分页（已接通针对性验证）
 → canonical live属性 → 现有clod/G5/Q5/CAS
 → Image6/OEIM/coverage+Material/Model
 → 有界Instance blocks/64m Cells/Scene
 → 现有planner/shards/locators / 原子Release V2
 → loadAssetRelease/ModelAsset/InstanceSet（CPU）
 → ScenePublication/geometry+texture+VT Residency
 → native_packet_visibility coverage/NativeSurface/VSM/Exact Query
 → Weather/Transparency水/Lighting/Temporal/Post
```

Runtime不做GN/Decimate/thin/atlas bake；Loader无长期GPU owner，无额外frame submit/当帧GPU→CPU→GPU可见性控制。先保完整成员attach，内容由model/page demand；若首屏成员IO重，只在现有publication合同内做有界调度，不用相机邻近激活漏阴影/Query blocker。

## 11. RTX2060 SUPER三档成本

目标i7-11700/64GiB/RTX2060 SUPER 8GiB/Windows Chrome/1920×1080/DPR1。[已验证] 本机CPU/GPU符合目标，RAM68,548,898,816B、驱动610.88、Chrome157.0.8103.51；见hardware.json。**本森林无GPU测量**；以下低可信度条件估算/预算例不是最终规格。

Tp=60981806完整树源，To=4634695其他Mesh身份；先仅变Tp、保布局：

| 项 | High Fidelity | Balanced推荐实验区间 | Lightweight仅画质通过才发布 |
|---|---|---|---|
| Tp比例 | 100% | 25～50% | 6.25～25% |
| source算术基线 | 65.62M | 19.88～35.13M | 8.45～19.88M |
| 外部scatter | 881649 | 相同 | 相同 |
| 全逻辑面算例 | 4.896B | 1.580～2.685B | .750～1.580B |
| DAG面 | T×d，d未知 | 同公式 | 同公式 |
| G+Q Release实量 | unknown | unknown | unknown |
| 条件24～80B/source面例 | 1.47～4.89GiB | 455MiB～2.62GiB | 193MiB～1.48GiB |
| Texture全逻辑图例 | 2.0～2.1GiB | 243～281MiB | 100～110MiB |
| Texture Release条件例 | raw×.6～1+目录 | 146～281MiB+目录 | 60～110MiB+目录 |
| 总下载 | G+Q+Image+Model+Instance+目录+程序，unknown | 同左 | 同左 |
| Cook时间/峰值 | unknown | unknown | unknown |

24～80B/source面非实测，是G=T×d×b_lod+T×b_query+metadata的合并敏感性；先pilot标定d/b_lod/b_query。小组件/高属性重复可能越范围。逻辑例为4421917051树逻辑面同比缩放+其他474063995，不称已降到全场3800万。按质量选，不按最低数字。

Cook内存=canonical V/indices/live attrs/topology/locks/DAG/compression scratch；工具cohort用96V+12T估价。exporter split corner会增V，不用Blender V直接推native峰值。大twig primitive可能超默认512MiB domain，先pilot，再调既有memory/domain或不改形按枝条/空间分domain。2～4worker起步、系统保留≥16GiB，按峰值准入，不起满线程。

### 11.1 元数据、驻留、首屏[源码公式/设计]

- GPU instance176B+identity16B；frame另288B/row，Query snapshot可能再192B/row。每外部根仅一GPU row时192B已161.4MiB，frame242.2MiB，Query161.4MiB。**实际按primitive/domain/asset展开**，Ngpu=Σplacements×实际域数，不能根数当GPU row；old/new/slot/view/light另计。
- GpuScene约束Ngpu×176≤min(device maxBufferSize,maxStorageBufferBindingSize)，RendererCore已请求adapter对应limits；8GiB不证明limit够，不假装只常驻2万实例。
- 还有更紧的帧快照约束：GeometryProductWorkload::validateGeometryProductSceneWorkLimits用N×288准入，ViewGeometryExecution按physical highWaterCount×288分配，不能只检查176B。128MiB binding最多466033行、256MiB最多932067行；881649根即需242.15MiB，尚未计domain展开/物理空洞。实际adapter/device limits仍需Chrome实测；若不能完整准入，必须报告真实能力缺口，不能截断根或将它归类成纹理Streaming问题。
- InstanceProduct≤4096/块；TRS不逐F32位重建另68B/row例外。全成员首次attach可能几十至约百MiB，不搬Solstice6MB首图。CPU typed列、JS对象、geometry metadata默认64MiB、image metadata分账。
- G工作池先试512MiB～1GiB、Texture/VT先试256～512MiB，加resident alpha/尾/pending-retiring，**实验预算而非最小需求/保证**。另计VSM/GI/SSSR/AO/Weather/透明/HDR/Temporal/FrameGraph/驱动浏览器，不能8GiB全给资产。
- 首屏分metadata ready、有效depth、完整光照、G/T收敛。Bcold=成员/metadata+实际bootstrap+active images/alpha+code/WASM。needed首屏与典型可见集unknown，固定路径实测，不用全Release/capacity代替。

### 11.2 各档均测的工作[设计]

| Scope | 模型/观测 |
|---|---|
| CPU工作集 | 成员列/JS扩展charge/Worker/IO信用/退休峰值；CAS盘非RAM |
| Visibility/Raster | nodes/groups/meshlets/tri/unique VS、packet/window、HZB恢复；SSE/镜头固定 |
| NativeSurface | winner pixels/program/bin/VT与材质samples/P50/P95；减面不必减winner |
| Alpha | 候选fragment、R8/hash ALU、accept/discard/overdraw/时域残差；被裁非免费 |
| VSM | 独立light-view LOD/casters/pages、冷暖/转身峰值，不默认关影掩成本 |
| Weather/透明水 | 天空太阳/雾/LUT/体积、折射/OIT，不假设glTF继承Cycles |
| AO/GI/SSSR/Temporal/Post | 各scope与整帧、history/资源峰值、运动稳定；分位数不相加 |

纹理小但pool固定allocated未必小，source少但视图原已粗LOD时未必快。必要功能无净提速可保留，不能虚报优化收益。

### 11.3 关键机制Cost Card[设计，未实测]

| 机制 | Bytes/工作/访问方式 | GPU ALU/samples/atomics/barriers/dispatch/pipeline | Ideal / Expected / Worst及取舍 |
|---|---|---|---|
| P1 placement分页 | 实现80B/源行，881649约67.26MiB临时spool；Model展开另72B/行，identity JSONL另计；输入页320KiB，16个writer各4096行共4.5MiB缓冲，最多65536组；删除全量矩阵JSON/JS行对象，新增顺序磁盘IO | 全部新增0，发布同现有Runtime | 全顺序IO / 按cell分桶有界IO / 多cell交错须背压，禁止无界open files和全量rows回存RAM；完整保数不是可选优化 |
| P2 external图像 | 去掉为格式接线必须制作的超大嵌图GLB复制；复用range/hash，仍读取全部真实依赖，当前原图总2.4GiB不能假装零IO | 新增0，不更换codec或采样profile | 已有文件零多余封装 / 有界编码图输入 / URI散布和慢盘增加wall，hash/snapshot不能省 |
| B/C源候选 | 增加离线连通/分类/误差/图像验证与候选磁盘；删除多少源/DAG字节必须实测，不能按ratio等比推Query和attributes | 无新增Runtime阶段；现有clod/coverage及shader仍执行，最终tri/overdraw实际测 | 有效减少 / 部分组件回rest / 全回rest只有离线税，否决此优化候选 |
| Texture降分辨率/可选ORM | 源/中间/网络/物理池分账；linear/normal/coverage多profile不可误dedup；ORM有sample节省与BC4→BC7双倍scalar字节风险 | 可能省sampler读但无保证；BC-page保持既有上传、反馈及pool，不额外submit | 同语义合并有收益 / alpha整图仍resident / pool固定或atlas过取使显存/流量反而增加，先pilot |

所有成本还包含source原型/材质分domain引起的Model与GPU row展开。大森林metadata下限是实现事实，不能为追Solstice包体删除实例；无画面/能力必要性的零收益税不进入hot path。

## 12. 视觉验收与风险

[设计/未运行] 八机位：近树干、仰冠、密林、草近景、道路岩石、地形远景、逆光针叶、LOD往返。保存pose/projection/FOV/near/far、1080p/DPR、frame/time、曝光/色彩/太阳/天光/jitter。

每组原Cycles高采样→高精度规范导出→几何五档（纹理固定）→纹理四档（几何固定）→Cook后EEngine。先中性光/深度/normal/常色coverage隔离转换，再Weather/Lighting/Transparency/Post LookDev；源Filmic与EEngine tone map不同不直接整图SSIM定论。

查剪影/分区覆盖/孔洞、细枝尖端、normal/tangent/UV、双面透光、地形blend/接地、冠影/水岸、清晰度/曝光色彩/重复感；原型8～16方向正交和近中远，静止/慢摇/快速转身返回/跨LOD，winner/depth/motion/VSM/Temporal一并查。

初始阈值**提案**：高精度转换身份/count/variant/transform零漏，normal无NaN/翻转、属性齐；候选近景silhouette IoU≥.99、分区覆盖相对差≤2%筛选，明显断枝/孔洞/Pop硬失败。SSIM/LPIPS/normal角/Hausdorff辅助，先合法基线/人工校准，不为低档放宽。运动/影子单判，不用静态均值替时域。

坐标/漏材质/缺UV是当阶段实现错误；thin画质失败否决候选，不延期集成。shader/生命周期由新owner修，不恢复旧ABI桥。未知Cook/FPS/driver VRAM后续测，不冒称通过。

## 13. 文件范围、authority与待验证项

当前已落地独立诊断、原型候选、参考图及必要Offline修复；当前与后续文件范围包括tools/pine-forest-pipeline/{extract.py,normalize_materials.py,geometry_candidates.py,assemble-gltf.mjs,manifest.mjs}；Showcase examples/integrated/pine-forest/{main.ts,prepare.mjs,panel.ts,index.html,README.md}；engine/tests与独立validation宿主。确认生产离线范围见§9.1，其他从阶段最新代码再冻结。

已交叉阅读[Offline设计](eengine-offline-asset-compiler-2026-11.md)/[执行](../implementation/eengine-offline-asset-compiler-execution-2026-11.md)、[VG设计](eengine-virtual-geometry-reconstruction-2026-11.md)/[执行](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)、[Texture设计](eengine-v4-texture-compression-2026-10.md)/[执行](../implementation/eengine-v4-texture-compression-execution-2026-10.md)、[最新VT设计](eengine-v5-vt-rdo-bc-streaming-2026-11.md)/[执行](../implementation/eengine-v5-vt-rdo-bc-streaming-execution-2026-11.md)。旧Streaming VT是history，不盖bc-page；其他模型通过/欠项不转授森林。[Native母稿](../architecture/native-shading.md)继续约束owner。

Poly Haven[collection](https://polyhaven.com/collections/pine_forest)/[CC0](https://polyhaven.com/license)留来源；本地SHA不证明下载链/全部嵌入依赖许可，发布前归档。Blender本机build与exporter源码参考，不复制GPL实现入引擎，调用标准接口。既有meshoptimizer/NVTT沿账本；Solstice离线实验已带MIT notice，严格限定thin.rs直接复用，不称完整DAG或Runtime Adopt。

| 未解决[尚未验证] | 具体验证/归属 |
|---|---|
| Cycles位移/雾/完整参考 | 阶段1/5八镜头原文件，按原型/区域受控，不缩场景伪基线 |
| canonical内容去重/导出体积 | 阶段2单原型→集合hash；65.62M仅算术 |
| 最佳比例/影子/透光 | 阶段2五档几何/覆盖/图像，不合格不全Cook |
| 最终图数/规格/alpha组合 | 阶段2逐材质numeric/bake表与typed产品清单 |
| Catalog容量/external image | 阶段3先大实例小几何/多bin图targeted，再全Release |
| GPU rows/8GiB能力/首屏成员IO | 阶段3/4 limits/attach/prepare/demand，阶段5组合 |
| 质量/帧时间/工作集/冷加载 | 阶段5本机固定Chrome P50/P95/冷暖，不换算5080 |

执行设计不以预填最终面数/体积/FPS代替尚未实施的实验。


## 15. 执行更新：已接通的Offline闭包

[已验证] [Offline集成证据](../../tools/pine-forest-pipeline/results-2026-11-14/offline-integration.json)记录36项直接相关最终检查、源码/二进制/原失败日志SHA，以及大容量夹具逐F32/ID核对。实施、成本与未覆盖项见[执行记录§8](../implementation/pine-forest-eengine-execution-2026-11.md#8-offline实例分页闭包执行结果)。§9.1描述的P1/P2基础修复已落地，不再是当前阻断；完整森林材质、质量选择、源冻结、Cook与Showcase仍未完成。

Native逐矩阵发出，instance accessor decoded views仍有64MiB准入。Catalog页完整SHA/meshCount认证；Model按源ordinal稳定展开；source-map-v2为小receipt+JSONL，恢复逐身份比对，更新hash不能掩盖ID篡改。Cell/model spill最多16个活跃writer、4096行/页和65536组准入，超限显式拒绝；最终沿用现有Instance Product与原子Release，不变更Runtime、Exact、SSE、布局或纹理编码内核。

1,114,999放置/1源三角形合成场景发布273块，完整编译/恢复/发布/独立核对50.982s；依赖文件80,386,909B。此夹具每行含shear矩阵例外，不能套作森林体积。Node采样heap183,583,336B、RSS356,724,736B，未采Native/worker进程总峰值，不能当作整森林资源上界或GPU性能。

[已验证，代表原型范围] [材质闭合表](../../tools/pine-forest-pipeline/results-2026-11-14/material-closure-v2.json)记录6种直接PBR的导出和Native导入证据，以及树根2种在源线性增益后存在大于1的texel，因此标准glTF base color还不能无裁剪表达。岩石和枯枝的导出补回被官方导出器省略的非默认IOR；该局部修复在源转换端完成。

[已验证，静态透明度与文件范围] 同一个78面蕨类原型、3,289个真实放置发布了固定MASK和期望不透明度两个profile的4K/2K变体。2K期望不透明度版八视角最差剪影IoU0.99552、覆盖误差0.217%，完整Release 10,638,398B、解码R8 mip 5,592,405B。4K同profile分别为0.99676、0.215%、13,142,100B、22,369,621B。只改base/alpha分辨率，法线/粗糙度不变。指标支持带2K候选进入下一项Native验证，尚不足以确定最终画质、运行时闪烁或首屏工作集；不能推广到松针或其它植被。详细条件见[工程执行记录§9](../implementation/pine-forest-eengine-execution-2026-11.md#9-真实材质转换与蕨类发布试验)。

## 16. 树皮与松针材质原型验证（2026-11-14）

本节更新材质阶段的实现事实，未冻结整林材质规格。[完整证据](../../tools/pine-forest-pipeline/results-2026-11-14/material-prototypes-v1.json)区分真实原型 Cycles 对照、原生 GPU 数值检查、普通 Renderer 产品链验证。三者不能互相替代；当前没有 EEngine 与 Blender 在同投影、同光照、同曝光下的逐像素匹配结论。

### 16.1 松针：独立透光及覆盖补偿候选

**已验证。** `pine_twig_02`保原4,312面，官方 exporter 输出4,507顶点、UV0、Normal和Tangent。活动图不是固定透光0.5：`Mix`为MULTIPLY、B为黑色、factor为`1-0.8*mask`，其结果为`0.8*mask*D`，外层Mix Shader再乘0.5并Add到Principled。源mask是**sRGB**，Alpha是**Non-Color**；五张源图均为4K/8-bit，不能沿用蕨类16-bit输入假设。

定义`D`为解码后的基色，`m`为解码后的灰度mask，`a`为原Alpha。源独立项为`0.4*m*D`。先把它错误地再乘一次`a`，实测反面相对线性RGB L1误差达2.537%。当前实验候选保Alpha输出不变，使用：

```text
translucencyColor = D
translucencyWeight = clamp(0.4*m / max(a, 1/255), 0, 1)
alpha = a
```

这是针对源Add项的覆盖能量补偿候选，不是把透光mask替换为Alpha。`1/255`仅作为此8-bit源的有界除法下限，**不是新Alpha阈值**。全图检查发现6个零Alpha texel仍有微弱mask，最大线性mask为0.000303527；这些源Add残差不能在零覆盖片元上严格重现。所有Alpha非零的原texel中，补偿权重最大0.404930；边缘过滤、压缩和远处mip仍需独立检查。

**已验证，限定静态相机。** 1024²、CPU Cycles、128 samples、seed0、无denoise，真实原型的近景/逆光/反面/掠射/接收面阴影五组比较：补偿候选最大相对线性RGB L1为`6.575e-7`，最差剪影IoU为1，接收面阴影IoU为1。原生GPU对4,096个真实图像texel探针的独立double参考误差最大`4.818e-8`，Alpha逐值不变。此GPU数值检查使用实际native evaluator和直射BRDF，但不把稀疏texel采样冒称完整纹理过滤测试。

**已验证，实际产品及Renderer。** 候选通过现有Material Product v1序列化/恢复，四个独立Image6产品进入原NativeVisibility→NativeSurface；512²近景和逆光画面可见真实松枝。启用/关闭透光影响7,465个最终像素。Physical Sun VSM在原型轮廓以外的接收面影响16,750像素，关闭caster再恢复后阴影逐像素恢复；另保point采样对照图。这个亚米级原型的相机far=10m、stable-PCF的world lightSize=0.002m，`shadowLodErrorTexels=1`，均在证据中显式记录；不是将整林视距缩成10m，也没有提高SSE或删实例。VSM投影受cameraFar影响，默认2000m远裁距会给该小原型不合适的近景阴影精度，不能靠模糊后的caster存在性认定松针阴影画质通过。

该实现使用[原型材质图](../../tools/pine-forest-pipeline/needle-material.mjs)，没有新增`StandardMaterial`纹理角色、Material Product版本或另一套植被Runtime。Alpha仍由原coverage/query路径消费；自定义图尚未获得Standard-only mean-alpha/hashed profile支持，**不得放宽现有认证检查直接启用**。完整mip、连续运动、HDR/色彩和与源图匹配的Native视觉验收仍未完成，故不能推广为全部植被的最终规格。

### 16.2 树皮：首轮失败记录（当前收敛规格见§16.4）

**已验证。** 隔离真实`pine_01`组件中23,170个`pine_bark`三角形，保源loop UV/法线。Normal strength=1、OpenGL；Height经Object-space Displacement输出，scale=0.2、midlevel=0.5，材质方式BUMP；源Mapping为约`[1.2,0.1,1]`。没有展开整树6,436,161面，也没有把此子集当作完整树干/整树规模。

512²、64 samples、seed0、无denoise，对源材质和四种候选/对照做近景、掠射、逆光及接收面阴影比较：

| 候选/对照 | 近景相对线性RGB L1 | 掠射相对L1 | 当前判定 |
|---|---:|---:|---|
| 关闭源Bump correction，仅用于定位 | 29.20% | 22.39% | 改变源语义，不能采用 |
| 删除Height，仅留Normal对照 | 52.20% | 64.23% | 否决 |
| Normal→显式Bump，distance=0.2 | 41.36% | 38.86% | 否决 |
| 源材质NORMAL bake，2048独立UV atlas | 58.81% | 80.59% | 本次烘焙候选否决 |

比值按原型有效图像support统计，不是SSIM、百分比画质损失或性能指标。逆光源能量较低，其相对误差还会放大；近景/掠射已有明确不匹配，不用阴影背景的大面积相同像素稀释失败。剪影不变仅说明几何未改，不能证明凹凸正确。

**源码推断，有实测支持。** 固定Blender `d13f752e3b9c4f8c261cda552b1021f8bcc0382c`的`ShaderGraph::bump_from_displacement`会用三点差分生成基础normal；`svm_node_normal_map`产生closure normal；`bump_shadowing_term`还按基础normal、closure normal和光向做半球拒绝及diffuse GGX遮蔽。普通单张Normal输出未必保留两种法线的完整作用。上述对照支持这个缺口，但没有将全部残差都归因于单一项；UV/TBN、atlas密度与过滤误差仍须分离。**本次失败不证明所有离线烘焙方案都不可能。**

本轮之后用户明确收敛为适度简化，以近景凹凸、掠射和阴影的观感选择离线表达，不要求与Cycles完全一致。原拟基础normal/closure normal/遮蔽修正的完整复现不再作为此示例的实施目标；不据此增加BRDF输入或Runtime分支。首轮失败仍保留，不把其结果改写为通过。当前新规格与适用边界见§16.4，Height继续保留制作源。

### 16.3 已确认的两项引擎修复与成本

1. [CanonicalMaterial](../../engine/src/material/CanonicalMaterial.ts)的输出demand曾遗漏`translucencyColor/Weight`，DCE会静默删除该分支。现在只对实际声明的可选透光输出验证宽度并保留；unlit和未声明该分支的显式图保原语义。
2. [AppearanceRuntimeInputs](../../engine/src/material/AppearanceRuntimeInputs.ts)曾将Standard字段强加给所有同名图参数。Material Product恢复显式图时，默认Standard透光0会覆盖图中保存的0.4。现在显式图拥有自身参数默认值，`appearance_inputs`仍是显式运行时覆盖；Standard图和graph=null的既有product继续由Standard字段驱动。该失败先由真实Renderer往返抓到，再修复并重跑通过。

**成本卡（源码推断，非提速声明）。** lit Standard新增保留四个f32透光参数，原始常量槽约+16B/材质；没有新全屏产品、GBuffer、dispatch、history或逐帧readback。默认材质没有新增纹理样本；动态零透光参数仍保留可变分支的必要ALU，不能冒称零GPU开销。松针候选相对无独立透光多一个mask逻辑样本，补偿还使shading消费原Exact Alpha，可能增加一次R8读取，并有max/divide/乘法。实际ALU和采样成本由native编译及设备决定；未测GPU毫秒或FPS收益。

**已测资源分账，仅此单原型。** 四张4K产品为base RGBA/BC7+resident Exact R8、Normal/BC5、ORM/BC7、sRGB mask/BC7。目录加各产品内去重packed载荷合计25,682,191B，尚非打包后的Scene Release；原源文件、canonical中间体、诊断loose副本另计，不能混为最终网络体积。4K Exact Alpha有效解码字节22,369,621B；本次末帧VT有效驻留2,363,904B、VT预留分配239,403,684B，后者不能当作实际可见贴图内容。详情及完整provider统计见证据；不是整林8GiB显存保证。降分辨率、mask线性scalar/BC4重编码须另作过滤/量化比较，本轮没有指定最终规格。

### 16.4 树皮收敛规格：可复用2K合成法线，离线原型验收

**已验证／视觉选择。** 按用户后续授权，以保留写实观感和适度简化为标准，选定`pine_01`中`pine_bark`的离线规格。[本轮独立证据](../../tools/pine-forest-pipeline/results-2026-11-14/bark-normal-selection-v1.json)与[执行记录§11](../implementation/pine-forest-eengine-execution-2026-11.md#11-树皮离线合成法线收敛结果)为入口。此处不是整棵树的全部材质资格，尤其不覆盖`pine_trunk_01`等分层材质。

**设计已定。** 保原Normal的微细节，使用Blender现成显式Bump→tangent NORMAL bake生成一张可重复采样的合成法线；不用整树atlas，不新增UV，不烘焙灯光/阴影到纹理。标定平面的两个物理边长取真实23,170面经原Mapping变换后UV导数长度的面积加权中位数，为1.073680m与1.180070m。不同枝条物理尺度存在分布，这张共享纹理接受该近似；不能宣称各枝条仍有统一精确的20cm高度。

| 固定项 | 当前规格与依据 |
|---|---|
| 合成输入 | 原4K OpenGL Normal与Non-Color Height；源Scale=0.2、Midlevel=0.5留档。显式Bump Distance沿0.2，Strength选0.25；这是混合法线强度，不等于把真实位移改为5cm |
| 输出 | 2048²、Non-Color、OpenGL切线+X/+Y/+Z；数据PNG为16-bit RGB中间图，运行时Normal strength=1，沿原UV0与Mapping `[1.2,0.1]`采样 |
| 发布活动图 | 基色、粗糙度／金属度、单张合成Normal；删除活动Height、旧Normal采样和Displacement分支，Height留在不可变制作源 |
| 正确性 | 4,194,304个输出texel全部正Z，最小Z=0.674708；烘焙前后565,504个平面法线探针无超过90°翻向，角误差中位1.115°／P95 6.066°／P99 18.259°，含2K滤波与Bump footprint差异，不能称数值等价 |
| 视觉 | 768²、96 samples、seed0；1m与35cm两种近景范围、同向与掠射光。肉眼检查保块面、沟槽、细纹和掠射起伏；接受正面沟槽阴影更柔和，不以Cycles逐像素匹配作门槛 |
| 轮廓／投影 | 三角形与几何不变，剪影IoU=1；接收面源阴影166,522像素，选中版阴影IoU=0.998482，阴影能量相对L1=0.000867。法线不制造真实轮廓位移或细缝几何投影 |
| 接口 | 官方exporter输出单原型glTF；Native Catalog核对1 placement／1 primitive／23,170面，Normal/Tangent/UV0、OPAQUE／双面、IOR与specular及各角色Mapping均保留 |

**有意识的画面取舍。** 相对原Cycles的线性RGB L1在1m近景约51.88%、掠射约66.54%，35cm近景约50.95%、掠射约70.16%。这些较大差值明确保留；它们主要反映画面亮暗响应的改变，但本轮没有将全部残差归因于某一机制。新图不是源closure等价转换。通过的是用户授权后的适度简化视觉选择与独立接口核对；若后续最终光照下出现塑料感或细纹丢失，局部修正此材质，不追补整套Cycles着色。

**成本卡（已测文件／公式估算分开）。** 原Height+Normal源文件48,626,045B，新2K中间PNG23,185,902B；这不是网络Release体积。BC5全mip、无VT页税时按block公式为5,592,432B（约5.33MiB），同格式4K约21.33MiB；未运行本轮Native纹理编码，不将公式值当作实测Release或GPU驻留。复用现有Normal/BC5/VT消费，不新增纹理角色、dispatch、BRDF、history或长期GPU资源。与需要同时读Normal和Height的设想相比可少一个逻辑Height采样及凹凸运算；不能宣称比当前已有单Normal路径更快。

**闭合范围。** 离线合成规格、真实原型静态视觉和Native导入已闭合。BC编码后全mip、EEngine实际光照／阴影和运动检查仍归后续材质集成，不能由本轮Cycles图转授通过。本轮不改引擎，不重跑已通过松针／基础检查，不整林Cook；其它树皮、树干、地形与水体仍按各自材料实施。

## 17. 本轮选定的无水Cook输入架构

本节为用户后续“完成可用于Cook的森林资产”“水体可以不要”授权下的实际选择。[交付实证](../../tools/pine-forest-pipeline/results-2026-11-14/cook-source-v1.json)包含manifest、输入SHA、局部产品、全部矩阵检查及成本；不把输入就绪提升为完整Showcase画质或性能资格。

### 17.1 几何和发布规格

**[已验证]** 发布入口 `D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2/forest.gltf`，同目录 `cook-input.json` 固定输入依赖的路径、字节数和SHA。标准glTF外部二进制、共享Mesh、`EXT_mesh_gpu_instancing`，材质数值图由已有离线Appearance入口读取。没有整林GLB或Realize；原blend最终SHA不变。

| 口径 | 当前发布源实测 |
|---|---:|
| 外部GN根放置 | 881,649 |
| 普通发布对象 | 11 |
| 含内部枝叶的组件放置 | 2,068,190 |
| 共享Mesh / Primitive | 177 / 194 |
| Native唯一三角形 | 6,569,461 |
| 逻辑展开三角形 | 4,894,771,306 |
| 材质 / 唯一图片文件 | 30 / 87 |
| Geometry二进制 | 409,141,452 B |
| 放置TRS二进制 | 82,727,600 B |
| glTF元数据 | 734,662 B |
| 图片PNG中间源 | 474,033,422 B |
| Cook依赖合计 | 966,637,136 B（921.857 MiB） |

**[已验证]** 水面 `river_water` 的483,328面及 `river_flow` 已排除。原不可变审计总数4,895,981,046包括未发布的工作台展示成员；完整发布成员原先为4,895,298,634面，本轮再减水面483,328及所选岩石8次放置×5,500面，得到表中数字。不能将这些不同成员集合的差直接称为几何优化收益。大树585、Sapling 2,338、草Patch 2,180、蕨类Patch 14,518、Moss Patch 653,902、Ground Cover 156,104均是外部原型放置口径，不是每根叶片数。所有根放置保持；逻辑约48.95亿面不等于每帧光栅工作。

**[已验证]** `pine_01` 原型逻辑6,436,161面保留，但内部共享原型只需133,568面、1,773组件。它是组件复用，不能描述成把树冠删至2%。源唯一Mesh身份统计51,940,661与当前Native唯一三角形的身份/成员/组件边界不同，不作为同拓扑减面百分比。

**选定的适度几何处理。** 树冠50% thinning已有失败结果，当前不采用。树干、细枝、针叶、草地、蕨类、地形与遗迹保Render源，Cooker继续拥有Cluster DAG；没有改SSE或Exact Query。仅 `rock_moss_set_01_a_lod0` 用已测meshoptimizer属性感知50%候选，11,000→5,500面、8个外部放置不变。新增近景/掠射IoU0.995988、覆盖差−0.157%，阴影IoU0.9975、阴影能量相对L1 0.491%；已查看图像，轮廓和苔藓细节保留。其它岩石不自动继承此比例。该版本是保守画质输入，尚无依据承诺整个森林每帧显著提速。

### 17.2 材质和纹理选择

**[已验证]** 全部30种无水材质数值图可由实际Canonical compiler消费；树根1.6线性增益保在图内，不把超1值钳进标准factor。`pine_bark`复用已选2K合成法线；其它6类有Bump的材质用同一外部Blender节点/baker生成共享normal，并保每项显式近似记录。正Z图沿BC5；有负Z的合法细节走线性XYZ/BC7，不丢弃Z冒充BC5。普通PBR、顶点染色、原UV0、BOX辅助UV1、地形path/river mask分开保留；同一法线基不因采样UV不同而自动变更。

**选定输入规格。** RGB和Normal最大2K、Roughness最大1K、覆盖/Mask最大4K。97个带采样语义的纹理描述映射到87个唯一PNG文件；这是颜色空间/用途有区别的绑定与内容去重，不等于87个最终Image Product。61项2K、28项1K、8项4K是转换请求记录口径，含内容复用，不可再次相加计算文件数。Height不再单独作为Runtime纹理；地形Height已在既有1024网格上烘成位移，细节走Normal；无HDRI或水体依赖。当前PNG共452.073 MiB，属于Cook输入；BC/Zstd Release、GPU压缩块、Exact R8、池容量和首屏流量仍分开测量。

**[已验证但有取舍]** 28种新增材质完成384²/32 samples的真实组件三光向筛查，原pine_bark/pine_twig结果复用。已查看高风险材质源/候选图，接受温和凹凸、PBR参数混合和冷杉2D世界染色切片。`tree_trunk`正面明显更亮；`dead_tree`的平滑BOX过渡被有限UV图近似，枝干细节变柔和。二者与原Cycles的颜色L1很大，不能记为源等价通过。`pine_cover`修复反向Mask后IoU0.98698，仍未达到原通用0.99筛查提案；可见碎叶/枝条保留，当前作为明确固定cutoff视觉取舍纳入输入，不把原阈值改低后称通过。后续Showcase须重点看地面软边、枯木、树桩近景与地形接触；失败时修材质或单资产规格，不删场景放置。

### 17.3 必要兼容修复和成本

| 实测问题 | 当前修改 | 语义/成本 |
|---|---|---|
| 冷杉Alpha闭包读取RGB，虚拟主平面被TextureResidency正确拒绝 | `offline-material-usage.mjs`用真实alpha程序readMask找RGB依赖；`cook-offline-scene.mjs`仅将其主平面设常驻，并把mode纳入任务身份 | Exact R8只负责alpha通道，不能代替RGB计算。增加必要常驻图块，减少其VT请求；无Runtime新owner或近似覆盖 |
| VT已支持BC7 sRGB/BC7 linear/BC5/BC4/R8，但FrameProgram只许三个格式池 | `FrameProgram.ts::normalizeRequest`允许一张页表+五个现有格式池；既有lowering按真实资源列表循环 | 不预建额外池、不增shader sample/dispatch/新submit。各池仍由现有allocator和预算控制；五格式不是五池必然常驻 |

**[已验证]** 9,185面、3个真Primitive、11个Image6产品局部Cook物理Release24,654,013B，几何438,252B、Query78,964B、Image23,821,115B、材质22,551B、实例420B、元数据291,743B、包装968B。该样本不能线性外推整林包体。Renderer实际加载Scene Release与Material Product，消费BC/VT/常驻覆盖输入，取得三材质×近景/掠射/逆光9张画面；无GPU validation error。黑背景、无Sky/IBL的opaque逆光允许无照明，不能拿“必须亮”断言迫使树皮产生透光。该检查只关闭产品接通，不代替1080pShowcase画质、接收面VSM或帧性能。

**[源码推断]** 两百万组件仍有明显实例元数据成本。小发布420B/3实例的线性量级约276MiB，只可作诊断估算，完整Scene封装/压缩/去重与GPU布局未测。Geometry与Texture常驻、首屏下载、CPU峰值和Cook总时间仍为unknown。后续使用现有产品/Streaming按完整工作集测，不新增森林专用Runtime系统。

### 17.4 完成边界

本轮输出是可直接交给既有Compiler的完整源，带 `assets.csv`、`assets.json`、依赖SHA和完整实例验证；debug矩阵/身份sidecar不属于Cook依赖合计。保留源材料和失败产物作追溯。下一模块从此入口执行完整Cook，再接Showcase和统一画质/驻留/启动验证；这轮没有启动它。图像间差异是公开资产规格取舍，不给出未知FPS、DAG总体积或压缩率保证。
