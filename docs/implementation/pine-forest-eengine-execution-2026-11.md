---
id: implementation/pine-forest-eengine-execution-2026-11
state: current
verifies:
  files:
    - tools/pine-forest-pipeline/results-2026-11-16/gpu-geometry-cost.json
    - engine/tests/oracle/view-geometry-group-extent-gpu.mjs
    - engine/src/shaders/view_geometry_selection.ts
    - engine/tests/oracle/view-geometry-coverage-gpu.mjs
    - engine/tests/oracle/view-geometry-c-gpu.mjs
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/gpu/ViewGeometryAbi.ts
    - engine/tests/oracle/view-geometry-packet-gpu.mjs
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/tests/contract/geometry-traversal-plan-pages.test.mjs
    - tools/pine-forest-pipeline/results-2026-11-16/traversal-plan-comparison.json
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/shaders/view_geometry_instances.ts
    - examples/shared/performance-capture.ts
    - tools/pine-forest-pipeline/results-2026-11-16/runtime-performance-audit.json
    - examples/lib/local-assets-plugin.mjs
    - examples/integrated/pine-forest/assets-plugin.ts
    - examples/integrated/zorah-virtual-geometry/assets-plugin.ts
    - examples/modules/sky-atmosphere/assets-plugin.ts
    - examples/tests/dev-config.test.mjs
    - examples/integrated/pine-forest/main.ts
    - examples/integrated/pine-forest/prepare.mjs
    - examples/integrated/pine-forest/cook.mjs
    - examples/integrated/pine-forest/assets-plugin.ts
    - tools/pine-forest-pipeline/validate-showcase.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - engine/tests/contract/asset-release-activation.test.mjs
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalFrustum.ts
    - engine/tests/contract/geometry-traversal-frustum.test.mjs
    - engine/src/gpu/GpuScene.ts
    - engine/tests/contract/instance-slot-domain.test.mjs
    - tools/pine-forest-pipeline/prepare-foliage-diagnostic.mjs
    - tools/pine-forest-pipeline/foliage-diagnostic.ts
    - tools/pine-forest-pipeline/run-foliage-diagnostic.mjs
    - tools/pine-forest-pipeline/summarize-foliage-diagnostic.mjs
    - tools/pine-forest-pipeline/README.md
    - tools/pine-forest-pipeline/results-2026-11-15/delivery-summary.json
    - tools/pine-forest-pipeline/results-2026-11-16/integration-summary.json
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/tests/oracle/pine-forest-material-release-gpu.mjs
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
    - tools/pine-forest-pipeline/convert-forest-materials.mjs
    - tools/pine-forest-pipeline/export-forest-geometry.py
    - tools/pine-forest-pipeline/finalize-forest-source.mjs
    - tools/pine-forest-pipeline/verify-forest-source.mjs
    - tools/pine-forest-pipeline/screen-selected-rock.py
    - tools/pine-forest-pipeline/results-2026-11-14/cook-source-v1.json
    - engine/src/render/program/FrameProgram.ts
    - engine/tests/contract/frame-program.test.mjs
    - engine/tests/contract/offline-appearance-source.test.mjs
    - engine/tests/oracle/pine-forest-material-release-gpu.mjs
    - tools/pine-forest-pipeline/bark-normal-pilot.py
    - tools/pine-forest-pipeline/finalize-bark-normal.py
    - tools/pine-forest-pipeline/verify-bark-normal.mjs
    - tools/pine-forest-pipeline/results-2026-11-14/bark-normal-selection-v1.json
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/material/AppearanceRuntimeInputs.ts
    - engine/tests/contract/material-translucency.test.mjs
    - engine/tests/oracle/pine-material-gpu.mjs
    - engine/tests/oracle/pine-needle-renderer-gpu.mjs
    - tools/pine-forest-pipeline/inspect-material-prototypes.py
    - tools/pine-forest-pipeline/material-prototype-pilot.py
    - tools/pine-forest-pipeline/needle-material.mjs
    - tools/pine-forest-pipeline/prepare-needle-native-pilot.mjs
    - tools/pine-forest-pipeline/verify-material-prototypes.mjs
    - tools/pine-forest-pipeline/results-2026-11-14/material-prototypes-v1.json
    - tools/pine-forest-pipeline/normalize_materials.py
    - tools/pine-forest-pipeline/extract-fern-material.py
    - tools/pine-forest-pipeline/pack-fern-material.mjs
    - tools/pine-forest-pipeline/assemble-gltf.mjs
    - tools/pine-forest-pipeline/compare-fern-opacity.py
    - tools/pine-forest-pipeline/verify-fern-release.mjs
    - tools/pine-forest-pipeline/material-closure.mjs
    - tools/pine-forest-pipeline/verify-offline-integration.mjs
    - engine/tests/contract/offline-placement-stream.test.mjs
    - engine/tools/offline-source-image.mjs
    - engine/tools/offline-instance-spool.mjs
    - engine/tools/offline-placement-store.mjs
    - docs/design/pine-forest-eengine-asset-pipeline-2026-11.md
    - tools/pine-forest-audit/audit_v2.py
    - tools/pine-forest-audit/run_v2.ps1
    - tools/pine-forest-audit/summarize_v2.mjs
    - tools/pine-forest-audit/inspect_solstice_manifest.mjs
    - tools/pine-forest-audit/inspect_render_semantics.py
    - tools/pine-forest-audit/summarize_semantics.mjs
    - tools/pine-forest-audit/check_exporter_fixture.py
    - tools/pine-forest-audit/inspect_importer_fixture.mjs
    - tools/pine-forest-audit/results-2026-11-14/summary.json
    - tools/pine-forest-pipeline/manifest.mjs
    - tools/pine-forest-pipeline/verify-manifest.mjs
    - tools/pine-forest-pipeline/render-reference.py
    - tools/pine-forest-pipeline/extract.py
    - tools/pine-forest-pipeline/geometry_candidates.py
    - tools/pine-forest-pipeline/run-blender.ps1
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/offline-asset-catalog.mjs
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/ScenePublication.ts
---

# Pine Forest工程执行计划

## 0. 授权、状态与事实基线

2026-11-14独立重审；本计划替换旧提交报告，不把其文字当验证。独立分析交付后，用户明确要求“现在按照这个方案和设计帮我执行”，已授权按本计划顺序实施。当前启动阶段1剩余工作，再按质量与数据闭合条件推进2～5；不以本授权绕过原型质量选择而盲目全场Cook。模块内连续接通producer→全部consumer再集中闭合，不每patch跑森林Cook。改变表示/画质范围（例如卡片替代、重铺布局）仍须单独说明并取得决定。

架构依据[设计](../design/pine-forest-eengine-asset-pipeline-2026-11.md)。证据等级为已验证/源码推断/估算/尚未验证，不把候选预算写成实测。旧报告的160MiB全包、55～60FPS和任意视角覆盖完全相同全部撤回。

| 模块 | 当前实际状态 |
|---|---|
| 1 Blender深审与规格 | source-v3身份/矩阵/材质图/成员manifest已冻结；已存八机位预览、主相机和树干近景1080p参考，以及不同合成设置的密林raw beauty；未完成所有机位采样收敛 |
| 2 转换与轻量化 | 已完成本轮“可用于Cook的无水森林源资产”，见§12；30材质、共享几何、全部根布局、纹理规格和清单已输出。全森林原生画质资格仍属Showcase |
| 3 Offline Cook闭包 | 完整无水 Cook、独立产品解码验证和本地发布已通过，详见§13 |
| 4 Showcase | 已接入现有 Renderer 与 gallery；全部 Cell 和 Model 可准备，完整带阴影 GPU 画面验证有未关闭的问题，详见§13 |
| 5 质量/资源/性能闭合 | 有本机启动与资源诊断；尚无整林带阴影画质或 FPS 资格 |

本轮本地基线fca96b1795665dfc54b461f80f31d71f861caa90；原有Sponza prepare修改、compose.log/out.log、tools/run-background-cook.mjs保留。本轮不用子agent、仓库外skill、不清理原Cook/资产、不提交代码。

## 1. Blender深度审计与最终规格

**目标/输入。** 固定437538814B源blend（SHA fdce77741081f462f11e5cefe8bf79a0bc796727dbb6e51d12fc6cf20e9c9cfb）、98纹理文件、Blender5.2.2 build d13f752e3b9c。建立原型/根放置/内部组件/材质/LOD来源，不改原文件。当前数据源在D:/data/opensourceModel/forest/audit-2026-11-14-independent，原始矩阵不塞docs。

**本轮文件与产物。** tools/pine-forest-audit/audit_v2.py、run_v2.ps1、summarize_v2.mjs、inspect_solstice_manifest.mjs、results-2026-11-14/{summary,assets,textures,material-usage,images,topology,resources,provenance,candidate-matrix,texture-cost-formulas,solstice-forest-manifest}.json及assets.csv。原inspect_scene/evaluate_scene/run_audit仅作为已读参考，未冒称重跑旧结果即可通过。

**已执行的闭合。**

1. 读取两个Scene、299对象、65集合、65节点组、53材质与128 Image；记录修改器真实输入、层排除、driver、shader链接和本机exporter源码。
2. 完整RENDER depsgraph新进程，不抑制GN；实际4,895,981,046面、243 Mesh身份51,940,661面；未计Cycles shader displacement。
3. layout明确抑制trees GN后提取881649外部根；与full原始根逐一以object/persistent ID及F32矩阵摘要核对：**881649匹配、重复0、缺失0、矩阵差0、残留0**。不能用内部geometry component矩阵代根。
4. 五种fir隔离原型、23种树/幼树的最终组件诊断；仅在存在最后Realize时旁路它。23种组件逻辑和都与主Render的单体面数一致。代表raw连通性、完整原型面/顶点/组件/材质分面见assets.json与prototypes.json。
5. 98外部图像逐文件哈希、别名与尺寸；四灰度alpha的文件A全1、mask在R；链接闭包为保守引用上界，不替最终shader数值/bake。
6. 固定Solstice revision及MIT；HTTP Range小manifest解析真Forest数据，未下载整包或GPU benchmark。

**受控复现（只读，不Cook）。** 以下命令从仓库根执行；Output总是新目录，不覆盖旧失败/成功：

```powershell
& tools/pine-forest-audit/run_v2.ps1 -Tasks @('structure','full','layout','images','topology') -Output 'D:\data\opensourceModel\forest\audit-new'
& tools/pine-forest-audit/run_v2.ps1 -Tasks @('curves') -ScriptPath tools/pine-forest-audit/check_curve_helpers.py -Output 'D:\data\opensourceModel\forest\audit-new'
& tools/pine-forest-audit/run_v2.ps1 -Tasks @('prototype:silver_fir_04','components:pine_01') -Output 'D:\data\opensourceModel\forest\audit-new-prototypes'
node tools/pine-forest-audit/inspect_solstice_manifest.mjs D:/data/opensourceModel/forest/audit-new-solstice
```

summarize_v2目前对应本轮归档布局（structure/images在根、最终full/layout/topology在census-final）。复现同布局后运行`node tools/pine-forest-audit/summarize_v2.mjs <原始目录> <新小结果目录>`，不要误指一个尚缺census-final的目录。RENDER/VIEWPORT/task/suppressed分别存档。

**剩余执行步骤（需启动本模块剩余工作）。**

1. 建八组固定相机，记录原Camera1/frame37/单位/曝光/色彩管理/太阳/天光；Cycles按原型和区域生成参考，最后完整镜头，不改变密度规避重场景。
2. 对terrain shader displacement、bump、water Scene Time和fog layer建立bake/效果转换表；不同Blender加载修复与原作者版本差异留档。
3. 逐31材质确定有效数值分支、alpha公式、transmission、UV及bake需求；97/92依赖上界收敛为最终源/发布role清单，unknown不填估计。
4. 明确140普通Mesh中哪些为陈列、哪些为保留成员；排除决定单列，不改881649根数，不计收益。
5. 冻结manifest：源hash、frame/camera/seed、原型身份、每placement根矩阵/LOD、材质/图片语义、reference相机和质量门槛。

**补充分析已执行，尚未转换。** inspect_render_semantics.py/summarize_semantics.mjs记录31森林材质的常数/绑定/组、全shader ramp/blend参数、140普通Mesh精确成员与源矩阵。全部140普通Mesh无OBJECT材质覆盖，原型内部组件计数扣除陈列普通行；最终设计不凭猜测排除它们。原始参数在独立审计目录semantics-final，摘要及SHA见[render-semantics](../../tools/pine-forest-audit/results-2026-11-14/render-semantics.json)。

原设定为1920×1080有效输出、Filmic/Medium High Contrast/Exposure+1、300 samples、seed0，simplify启用、纹理Render上限2048；Camera1源矩阵/lens/sensor/clip/DOF已固定。2张树皮height虽然只连Displacement输出，材质实际为BUMP；3张地形height为真实DISPLACEMENT输入。转换规格必须据此选择normal或形状烘焙；不能把5张都当几何位移后直接删。世界位置驱动的fir_twig染色不能通过一张共享原型UV bake宣称等价。

check_exporter_fixture.py在独立合成Scene验证：空uv_layers的CORNER FLOAT_VECTOR UVMap经过Attribute材质导出得到TEXCOORD_0；Is Viewport分支在Render为12面，而Apply Modifiers导出仍取Viewport的2面。未加载或导出森林资产。资源记录见[夹具结果](../../tools/pine-forest-audit/results-2026-11-14/exporter-fixture.json)与[开销](../../tools/pine-forest-audit/results-2026-11-14/exporter-fixture-resources.json)。这闭合了路线选择依据，不能替代真实原型的全部属性/材质验收。

**成本/风险。** 每进程32GiB/600s、外部监控private/working/wall/exit/artifact bytes；full最终71.459s/private11.634GiB只是审计，不是Cook估计。Cycles单独预算，不能同时开GPU验证。原始日志/矩阵约GiB级，源只读；不盲目Realize全林。

**验收/结束。** 当前数值口径已闭合；完整阶段1还要求reference和材质/成员规格明确。0漏/重、各原型逻辑和一致、全依赖可解析、Frame/Render/Viewport边界明确。失败按对象/节点/图像记录；求值超限则按独立原型/区域分批，用实际相同身份组合，未求值项unknown，不能用raw面补齐。

## 2. Blender资产转换与轻量化

**目标/输入。** 消费阶段1冻结manifest与高质量reference，输出标准glTF源闭包和经图像/几何验证的候选；保源布局、变体与材质。该模块是较大的连续工具闭包，先原型后全放置，不先整林GLB。

**拟文件范围。** 新建tools/pine-forest-pipeline/extract.py、normalize_materials.py、geometry_candidates.py、assemble-gltf.mjs、manifest.mjs，以及独立源/测试artifact目录。geometry_candidates按复用决定可调用固定MIT Solstice内核工具或忠实移植小native模块；不把完整Rust框架引入Runtime。源map/许可证记录进既有docs/porting/renderer.md，具体文件在开工时固定，不新增重型流程。

**实施步骤。**

1. extract只从Render真根获取prototype/矩阵，保外层stable ID；隔离树原型保GN内部组件信息用于分类，禁止全森林Realize。记录frame和shader displacement适用边界。
2. 原型复制到临时内存/独立工作文件，规范generic UVMap→UV0/必要UV1、normal/tangent/color，检查属性采样；官方exporter的Attribute UV支持先用极小fixture验证。地形blend与UV1/UV2流向转换明确bake/native字段。
3. 每材质实现可代数等价的PBR转换或离线bake。真正灰度cutout写base A、factor1；bump高度先转所需normal，不按名字删全部disp；thin transmission独立校准。HDRI保reference，Showcase Weather/IBL方案明确。
4. A真实LOD、B分类QEM、C覆盖保持逐代表资产五档；先100%转换baseline，再单变量几何/纹理候选。C保find_pieces锁/最少8片/1/8、宽片3倍、稳定hash、平面/管分支、面积/误差/source映射、失败接受条件；不得删必要步骤仍称同算法。
5. 对pine01、fir01/fir05、中松幼树a、中冷杉、小幼树、moss、fern/grass、岩/遗迹、地形各先pilot。实际比例可能达不到预算，写actual，不“凑目标面”。同材质/近中远/8～16方向作剪影覆盖、细枝/阴影/透光比较。
6. 纹理4K/2K/1K/512候选，alpha/normal/颜色/rough分别验证。ORM先查同UV/sampler，BC4常量通道更优则不用ORM；atlas只对真实sample/IO收益成立的小图试。
7. 官方exporter导规范原型，侧车保全部placement；后处理合成共享mesh、EXT TRS、外部bin/images。matrix无法可靠TRS用普通node matrix，不把复杂GN实例强Realize成重复mesh。
8. 数学验证Blender→glTF basis/column-major/非均匀scale/normal/det sign、源/导出空间bounds；同一根只发布选定原LOD，不把LOD0/1叠放。source-map保原型/primitive/材质/placement对应及新源语义。

**必须保留。** 881649外部根计数与身份、23变体、空间布局、实际LOD来源、材质slot/UV/normal/tangent与颜色空间、cutout/双面/薄透光；优化源Exact精确对应所选canonical叶层。源删片相对Blender的变化公开，不称原始Exact不变；若要原Exact一字不变则源100%、只coarse C，另设计G5完整误差。

**成本/风险与验收。** source面、DAG/Query总量、Cook wall/private/磁盘、Release、GPU residency/每帧工作分别测。B/C的0/50/100收益与break-even先用代表资产判，不盲选6.25%；卡片/patch重铺非默认。原型单项质量失败退回较高合法候选/原源，不减少实例、不增SSE。无颜色空间/alpha/normal错误，剪影/覆盖/动态/影子通过设计门槛后才冻结Balanced。

**模块闭合测试。** 少量官方exporter→标准glTF验证→EEngine Native Catalog/primitive属性oracle；hash重复原型仅导一次，root/矩阵/变体零丢失；解析全部外部依赖、GLB小样本<4GiB、无不支持custom实例属性。测试先完整工具模块，不每小patchCook森林。

**完成条件。** manifest+选择理由+逐资产实际比例/尺寸/风险、参考和候选图、实际几何误差/alpha覆盖与可运行标准源闭包全部交付。产物大小仍未Cook的项unknown。若表示改变（卡片/全tile融合等）才可能达标，报告质量/成本差异并停在该方案边界，不暗改范围。

## 3. EEngine Offline Cook集成

**目标/输入。** 消费阶段2已冻结glTF与资源，不改变几何算法无依据重构；一次闭合两个实际断点：>524288 placement Catalog与external image；产生一个完整Scene Release V2。

**精确文件范围。**

- engine/tools/asset-core/src/import/GltfImporter.cpp、include/eengine_asset/GeometryCooker.h、cli/main.cpp：有界placement产物接口/写入。
- engine/tools/offline-asset-catalog.mjs、offline-geometry-products.mjs、compile-offline-geometry.mjs、offline-geometry-checkpoint.mjs、offline-assembled-geometry.mjs、compile-asset-release.mjs：source lease/hash、迭代映射/稳定ID、checkpoint/resume、cell spool/blocks。
- engine/tools/cook-offline-scene.mjs、cook-range-gltf-scene.mjs、拟小helper offline-source-image.mjs：共享纹理编排、URI/bufferView读域、图像source snapshot；复用现有Image6 producer，不新建Cook链。
- engine/tests中相应Offline catalog/instance/release/image contract与native targeted（开工时按现存命名选择/扩充）；不改Runtime loader/VG/VT，除非fixture发现新真实错误。

**实施步骤。**

1. 先大实例小几何fixture定位当前64MiB/128计费拒绝及stdout cap；保存原失败，不调大常数声称修好。
2. 一次source session输出task/header与每页≤4096 placement spool，count/hash/extent/source snapshot认证。读者共享有界迭代器；不累计百万JSON矩阵、全数组source-map或groups.rows。按cell/model做有界临时spool，再写已有InstanceProduct块。
3. 保primitive action几何复用、concrete material映射、source ordinal/稳定ID；Model超过8domain按已有规则切Model，Scene source count与expanded model placement count分开，不把拆Model计作新增树。
4. external bin/images统一range reader，图像也source hash/lease；拒非法URI/extent/mime/变更；多buffer/embedded GLB共用新编排，不留两套旧新生产owner。
5. 保现有Geometry G5/Q5、Image6/OEIM/BC-page与coverage产品身份；CAS action/receipt/checkpoint/发布都消费相同不可变源。single原型/少量放置跑通后恢复/增量/缓存不重导LOD。
6. 集中architecture review和相关编译/tests通过后才整森林fresh Cook，先保守2～4worker+总内存预算，记录import/LOD/encode/assembly/publication/verify各阶段与磁盘。
7. 完整Release用现有planner/shards/locators、独立verify与size accounting；全部immutable依赖成功后最后切小入口，abort不破坏旧成功release。

**语义。** 不截断身份、不漏像素/query blocker；source matrix F32正确、instance flags/cast/receive保留；64m cell仅目录，跨cell对象唯一；alpha/two-sided/cutoff/coverage/normal/derivative LOD完整；Exact叶对源，coarse不冒充Exact。无Runtime第二Scene/临时兼容桥。

**验收/闭合。** targeted覆盖超过524288、有重复mesh/多primitive/材质跨8domain、TRS/matrix、外部图/多bin/encoded URI/短读/变更、取消重试/resume/cache损坏/发布中止。内存随页/活跃spool有上界，count/hash正确，source到Model/Instance全对应。随后完整一次Cook+verify，报告Geometry/Query/Image/ExactAlpha/Instance/metadata、CAS/临时/发布各实量，qualityEvaluated只按实际证据填写。

**重审初始负夹具（历史证据，已由§8成功夹具补足）。** 当时inspect_importer_fixture.mjs核对二进制receipt/SHA及Importer/CLI/Header后，只运行Catalog：3放置正确，_ID拒绝，524289报容量超限。输入6.0MiB、wall .097s、peakWorking53.3MiB；未Cook。记录见[importer-fixture](../../tools/pine-forest-audit/results-2026-11-14/importer-fixture.json)。§8已用1,114,999放置发布成功和生命周期检查补足容量修复；旧“预期拒绝通过”只保留为修复前证据。

**失败修正。** 单domain超额先看split corner/属性/原型划分，调已有预算或无损分domain；不恢复旧ABI/源简化不告知。输入格式错误回阶段2修；Catalog内存膨胀必须修流式owner，不称“欠集成”。基础格式/分页闭包已实施（§8）；完整森林待质量源冻结，不能把别的模型/小Release当本森林通过。

## 4. Pine Forest Showcase

**目标/输入。** 使用阶段3完整Release、阶段1参考相机和阶段2质量冻结档，形成写实完整森林展示。不是复用100000实例能力demo的关闭效果配置。

**拟文件。** examples/integrated/pine-forest/{main.ts,prepare.mjs,panel.ts,index.html,README.md}；必要时扩充examples/lib/cooked-scene.ts的通用可观测加载接口；验证宿主在validation对应case。复用Renderer/Scene/ModelAsset/InstanceSet/loadAssetRelease、Weather/Transparency/VSM/GI/SSSR/Temporal/Post，不写新Runtime Scene系统。现有Sponza/Zorah和forest能力示例保各自职责。

**步骤。**

1. prepare只消费已选离线源/Release，区分下载/准备/Cook/serve，不运行页面时Cook。保存ReleaseID、产品身份、源manifest、target档，损坏资源显式报错。
2. 先完整attach已有成员、Renderer prepare、首帧有效depth/winner，验证所有source ID/位置；标记catalog/member ready、首次可渲染、光照图、G/T收敛时点，记录冷IO。
3. 对真terrain/water材质、树皮/针叶cutout、双面薄透光做中性光对照；再匹配太阳/天空/雾/曝光。Blender HDRI可不发，但保参考，不用更糊的远雾隐藏针叶丢失。
4. 复用PhysicalWeather、Lighting/VSM和后处理完成LookDev，河流用已有Transparency/折射/水材质与烘焙flow字段。风若现有变形/motion/query/阴影闭包不足，明确静态植被交付边界，不擅自新增跨owner风系统。
5. 八机位/轨迹、DPR1/1080p、固定seed/time、手动/自动曝光分别可复现。程序化布局不重随机，所有质量档同实例。
6. unload/切场景/快速返回/重复prepare，遵循detach→Renderer.releaseScene→source.close，保最后GPU fence退休。UI只提供用户可理解的档位/画质/加载状态，工程diagnostic分开。

**成本/风险。** 全Cell成员attach非全payload resident；但881K元数据首次IO/CPU/Model domain展开不可省略。测device limits/Ngpu×176及physical highWaterCount×288帧快照、G/T/alpha/instance/Query/效果峰值，不能靠8GiB名义全分配。只检查176B不够：原根一行假设已需242.15MiB帧快照，128MiB binding不足、256MiB也需核对domain展开和物理空洞。成员渐进若影响Query/VSM完整性，不作默认优化。

**验收/闭合。** 源→高精度转换→Cook全接线；ground/road/river、alpha、双面、影子、曝光一致性、相机裁剪/bounds正确；未受支持的Cycles语义逐项有替代/限制。少量真实GPU语义/生命周期后集中完整画面，不每patch跑浏览器。shader compile/WGSL错误、缺依赖/材质、失控容量必须修完，不叫“只有集成测试欠”。阶段结束产出可运行Showcase，不提前宣称帧性能。

## 5. 质量、性能和资源闭合

**目标/输入。** 完整已连通Showcase及相同source/Release/build，目标机器i7-11700/64GiB/RTX2060 SUPER 8GiB、Windows Chrome、1920×1080/DPR1。记录Chrome/驱动/WebGPU adapter/backend/limits/features、功耗/温度条件、真实render scale/SSE、effects/太阳/天气、镜头与jitter，不引用5080帧时间换算。

**拟文件/输出。** validation中的Pine Forest固定场景case、camera/trajectory JSON、质量与性能采样工具；engine/tests仅补真实新错误对应合同/数值oracle。最终原始artifact放独立validation目录，结果回填本执行计划，不新增重复progress authority。修改renderer/shader的必要修复须遵守近目录AGENTS和仓库内适用skill，另有来源核对，不能为了森林无依据改架构。

**步骤。**

1. fresh build:test并冻结源码/输出SHA、source/ReleaseID；未改build不反复重建。GPU作业串行，不同时Cycles或其他GPU benchmark。
2. 八机位分别采Cycles参考、原高精度转换、最终候选、Cook后。几何差异和Weather/tone map差异分离；看剪影/分区覆盖、法线、细枝、UV、alpha孔洞、双面透光、阴影、水岸、色彩曝光、重复感。SSIM/LPIPS/IoU只是辅助。
3. 静止、慢摇、快速转身返回、近远跨LOD、逆光，测闪烁/Pop/时域ghost/阴影稳定；参考质量或数量失败即不通过，不凭平均分盖明显缺陷。
4. 测冷/暖两种加载，HTTP Range/Content-Range/长度/hash/overfetch/request数、代码/WASM/成员元数据/bootstrap/精确alpha/G/T分账；首depth、首完整光照、纹理几何收敛分别报。回转不重复全下载，取消/重试无漏工作。
5. 采CPU同步wall、主线程/Worker、进程RAM、typed/JS/目录/IO/scratch、磁盘source/CAS/临时/Release；GPU采geometry/VT/alpha/instance/Frame/Query/VSM/GI/SSSR/AO/Weather/Post的logical/resident/allocated/pinned/pending/retiring峰值。Driver VRAM与引擎ledger分开，不能互相替代。
6. 固定镜头/轨迹scope timestamp和完整帧P50/P95/最长帧、sample count、可观察submit/completion/present分别记录。分位数不相加；无present证据不称显示60FPS。
7. 三档同完整布局、相机、SSE、effects和源版本；几何单变量/纹理单变量/组合分别归因。Optimization候选0/50/100命中及break-even检查；没有收益就撤候选，不加cache/history掩盖失败。
8. 完整生命周期：load→prepare→render→转身→scene切换→abort/retry→重新激活→卸载；device loss/recreate、并行view/共享product必要检查。late IO不能复活旧身份，fence后owner账归零/允许空池容量有明确归属。

**验收。**

- 全部authored roots/变体/材质/阴影/Query语义保留；无NaN/非法key/漏深度/overflow/默截断，Exact对选定源真实叶层。
- 画质达到经基线校准的剪影/覆盖/normal/时域与人工标准；候选比例/分辨率以通过者为最终规格，不保证Lightweight最低档可发布。
- 资源工作集/创建/峰值/退出有实证上界；8GiB不足报告真实能力档，不用漏实例、提高SSE、降DPR掩盖。
- 性能目标是高质量稳定体验，当前未冻结可保证FPS；据本机真实瓶颈选择预算。必须报告实际P50/P95/长尾和冷启动，不能只凭低GPU timestamp或Solstice数据承诺。
- 每原失败保留，按输入/实现/能力/宿主/性能/画质分类；局部修复后只重跑受影响项，最终完整组合集中闭合。

**失败策略/完成条件。** 画质不达回阶段2选择更高候选或否决C；导出错误修阶段2，格式/容量/原子发布错误修阶段3，运行期真实bug修其唯一owner，不恢复退休方案/兼容桥。资源过高先区分元数据、独立alpha、VT池、VSM/效果、geometry页，不凭感觉重构VG。最终交付逐资产选择表、完整Release/Showcase、原始质量/性能/资源报告与未覆盖项；大模块完成停在下一模块边界。

## 6. 本轮第二遍独立架构复核

同一执行者在成稿后重新从源码/数据检查，不使用子agent；这是第二遍证据复核，不冒称另一人签字或GPU验收。

| 检查 | 纠正/结论 |
|---|---|
| 原始Mesh是否冒充森林 | 已改为真实Render逻辑4.896B，源身份去重另列；排除shader displacement明确 |
| 外部根是否混内部twig/陈列 | 原始根881649逐身份/F32变换全匹配；内部Mesh1114999另列 |
| full/layout变换差 | 最初错误比较内部geometry组件得到980差；已定位wrapper局部变换，改核对原始根，881649/881649逐F32摘要一致；未放宽精度 |
| 原型完整性 | 23树/幼树逐原型/材质分面，medium pine_a=2566218而非旧估计 |
| 纹理“全都未用”与“一律删disp” | 97/92保守闭包、5张disp-only、3张Surface也用；最终图数unknown |
| UV风险是否夸大 | 本机exporter支持Attribute FLOAT_VECTOR UV，改为复杂材质识别待验证，不称必丢 |
| Solstice是否卡片算法 | 改为独立几何组件/thin完整阶段；不会保持任意方向投影完全相同 |
| Forest benchmark归属 | 真发布140.12MiB/2276实例/3.04M唯一/287.76M逻辑/9层1K；README其他场景数不转用 |
| 是否只需Blender工具 | 两个源码断点：524288 Catalog cap、外部纹理Cook；列所有直接消费者而非只增常数 |
| 新旧owner/Exact | 现有Release/Runtime唯一；源级优化与原BlenderExact差异明示，不用coarse回答Exact |
| 反向实例/patch“免费减重” | 额外GPU rows/独有tile几何税已计；不删除/重铺authored实例 |
| 2060预算是否假测 | 全部条件系数/档位/目标标估算，Cook/FPS/工作集unknown，无55～60FPS承诺 |
| Surface依赖是否漏Bump | 92仅Surface输出链；补查2张树皮height在BUMP模式参与着色，3张地形height用于真位移 |
| Blender参考设置是否凭惯例填写 | 原文件为Filmic而非AgX，启用2K纹理限制，1920×1080有效输出；已记录源相机和参数 |
| Apply Modifiers是否等于Render | 合成夹具Render12面、Apply导出2面，证实需专门Render提取；Attribute UV则成功导出 |
| 内部组件数是否掺普通陈列 | 改为(同名求值Mesh条目−普通Mesh条目)/外部根；非树原型不再出现1.1组件等错误 |
| Runtime是否需无据改造 | 从ScenePublication.sourcePlacements及part.localAssets展开到GpuScene.assertCapacity复核；预算按实际域展开行，当前不启动Runtime重构 |
| 能力是否只看176B | 补查GeometryProductWorkload与ViewGeometryExecution的288B帧快照准入/实际physical highWater；不以8GiB或GPU型号代替绑定limit实测 |

最终检查包括：两文档local markdown直接链接/frontmatter verifies存在、关键源码函数和limits重查、JSON/CSV算术一致、诊断脚本语法、git diff --check。实际执行记录与限制见下一节，不把静态检查替Renderer验证。

## 7. 本轮实际验证与明确未运行

**已执行：** 新Blender结构/full Render、layout、受限viewport、5个fir隔离原型、23种树/幼树的最终组件诊断、98图像读取、代表raw拓扑；进程wall/working/private/exit/磁盘记录；源/纹理/原始artifact哈希；原始根与矩阵交叉核对；Solstice源码固定及官方Scene Range manifest解析。结果见[小数据目录](../../tools/pine-forest-audit/results-2026-11-14/summary.json)。

独立数值与引用检查 `node tools/pine-forest-audit/verify_v2.mjs` 已通过：299资产、23原型组件和、881649根身份/F32矩阵、98图文件、31材质参数、140普通成员、16别名组、合成导出/导入诊断、源blend未变及两文档直接链接/frontmatter引用。六份Python脚本AST、五份Node诊断脚本语法、PowerShell Parser及git diff --check通过。详情[verification.json](../../tools/pine-forest-audit/results-2026-11-14/verification.json)；不等于图像/GPU资格。

补充check_curve_helpers.py已确认两条非GN控制曲线均0三角形（无modifier/bevel/extrude）。首次CLI内联Python因Windows引号传递失败，未执行诊断；改独立脚本后exit0、2.706s，原调用失败分类记录留原始审计目录，不追认为几何错误或放宽统计。

追加source RNA语义读取、合成Blender exporter与Native Catalog夹具，结果及资源记录归档小数据目录；源blend最终SHA仍为fdce77741081f462f11e5cefe8bf79a0bc796727dbb6e51d12fc6cf20e9c9cfb。实际宿主CPU/GPU匹配目标，RAM68,548,898,816B、驱动610.88、Chrome157.0.8103.51；这是配置读取，不是WebGPU能力或性能测量。

**审计交付时未运行：** 转换/候选/Cook与GPU。后续执行已生成原型、候选、主图和真实小Release并修改必要Offline生产代码；当前状态以§0/§8为准。完整森林Cook、Showcase和GPU/像素/性能资格仍未完成，不运行无关全库测试或其他场景benchmark。


## 8. Offline实例分页闭包执行结果

**范围。[已验证]** 修复原Catalog的524288总放置限制，闭合Native header→Catalog store→Model展开→source-map→恢复→Cell/Instance Product→原子Release全部消费者。外部图像沿上轮共同producer，没有变更Runtime、VG/Query/Texture ABI、SSE或森林实例。当前关闭此基础设施单元，阶段2质量选择及完整阶段3森林Cook未完成。

**文件。** asset-core的GeometryCooker.h、cli/main.cpp、GltfImporter.cpp；offline-asset-catalog/placement-store/geometry-products/assembled-geometry/instance-spool、compile-offline-geometry、compile-asset-release及对应contract/helpers。旧数组owner、source-map-v1消费者已移除，无兼容facade。CLI现在为`catalog <source> <new-spool>`，原审计脚本已迁移，历史负报告保留；重跑写独立spool报告。默认.local/bin安装了经验证的同SHA二进制，旧二进制和receipt单独留存追溯。

**成本与语义。** Native按80B/源行顺序写spool，JSON只含tasks/count/hash/meshCounts；逐矩阵发出，不分配N×64 vector，decoded instance views仍有64MiB准入，node结束释放view。JS页4096行/320KiB，完整SHA与meshCount认证；Model view只存小prototype字典。source-map-v2为身份JSONL+小receipt，读/写按页或64KiB chunk，恢复逐项核对，不把矩阵回装为数组。standalone compile复制其store再关闭内部Catalog，避免返回已失效迭代器。

Cell/model分桶为72B/展开行spill，最多16个writer各4096行≈4.5MiB缓冲、65536组metadata准入；超限拒绝，不截断。最终沿用4096行Instance Product、F32 matrix exceptions、flags与stable ID。完整spill摘要/source snapshot验证完成后才atomic切root；损坏/中止保旧root。Spool和JSONL为离线中间数据，不列为网络Release，失败目录留存。

**集中验收。** [证据JSON](../../tools/pine-forest-pipeline/results-2026-11-14/offline-integration.json)含源码/Native二进制/日志SHA、实测与限制。Native构建成功，只有既有warning；cgltf/meshoptimizer/Zstd固定来源与内核保持。按明确文件列表运行`node --test --test-concurrency=1`，没有全林Cook或无关全库测试。

| 组 | 最终结果 |
|---|---|
| Catalog/新容量/spill/publication concurrency和resume | 14/14 |
| checkpoint/source image/textured source | 12/12 |
| 几何、材质、属性liveness及缓存/发布语义 | 夹具修正后10/10 |
| 合计 | 36项不同检查最终通过，无skip |

大容量合成夹具：单EXT节点**1,114,999放置、1源三角形**，跨越旧总量和旧matrix vector上限，发布273块。逐ID/全16个F32校验，无漏/重，保shear、负scale、flags7。Catalog核对5.978s，geometry+restore19.748s，连发布与独立解码50.982s。源spool89,199,920B、Model分桶80,279,928B、identity JSONL60,217,724B；Release依赖80,386,909B。Node20ms采样heap183,583,336B、RSS356,724,736B，非正式峰值，不含Native/worker进程总量。每行有shear矩阵例外；这些数字**不是森林Cook/包体积/资源估计**。

另验9-domain分2 Models的source ordinal展开；跨20组强制evict writer保顺序；损坏spill拒绝；source-map等长篡改并更新hash仍因ID不符拒绝；取消/关闭session拒读，恢复/发布失败不改旧root；standalone结果在内部lease关闭后仍可读。

**原失败与修复。** 首次Catalog2失败为数组访问和Windows已锁源写入，迁移迭代器并验证EBUSY写拒绝。后续直接语义检查6失败：3项假图片字节、1项structuredClone整compiled遇session回调、1项旧缓存断言要求重新import、1项Windows写入。分别使用经sharp实际解码的PNG、仅克隆受测prototype字段、核对当前source-index零Native恢复与准确容量错误、验证写阻止和发布前拒绝不切root。原日志留.local/pine-forest，10项重跑全通过；没有放宽生产签名/矩阵/Exact/实例/容量校验。

**来源与复核。** 此单元是Local有界I/O glue；沿用固定cgltf的TRS/矩阵读取、meshoptimizer/Zstd及Image producer内核，不新增算法adoption。来源映射记入renderer账本。第二遍审查核对源/展开身份、完整摘要、关闭/取消、standalone生命周期及最后atomic root，无Runtime第二owner。未据此声称GPU性能提高。

**后续边界。** 森林Cook仍须先闭合阶段2的31材质、最终参考、整冠候选、纹理规格和源manifest。分页基础通过不能代替质量选择，当前不盲目Cook高精度整林；Showcase/RTX2060 SUPER视觉和性能资格尚未交付。

**已有候选归档复核。** 重新汇总已有产物（未重渲染），得到20个完成比较/21个比较记录、20个原型快照、9张参考（8预览+1主图）。pine01独立source与100%组件重建先通过八向筛查（最差IoU0.999206）；将twig thinning至50%请求档后整树从6,436,161降到3,316,408面，最差IoU0.890234、覆盖相对误差1.281%，未达到既定IoU≥0.99门槛。说明总覆盖接近不等于剪影保留；不能默认把此候选发布为Balanced。岩石11,000→5,500面八向最差IoU0.995391，是下一步阴影/近景/材质验证候选，尚非全质量资格。fir/pine twig RGB1K保4K灰度mask通过隔离筛查，整图包括mask一起降2K则未通过；不能因此把98图统一降1K。细目与原始证据归[execution.json](../../tools/pine-forest-pipeline/results-2026-11-14/execution.json)，不是最终森林档位选择。

## 9. 真实材质转换与蕨类发布试验

**入口和约束。** 读取原Render快照，不修改源blend，不重选LOD、不删任何试验原型的放置。隔离小发布使用当前同一Cook流程，不引入新Renderer、材质运行时或覆盖算法。以下数值均为实际CPU/文件核对或Cycles静态筛查，非WebGPU画质与性能资格。

**31种材质的实证状态。** [逐材质清单](../../tools/pine-forest-pipeline/results-2026-11-14/material-closure-v2.json)绑定原始图数据SHA，给出活动输出链接、图片依赖、转换路径、待验证事项和导出资源记录。6种直接PBR用现存`normalize_materials.py`导出实际枯枝、两组岩石、三类遗迹；Native读取重新确认源三角形、TANGENT/UV0、法线/基色/粗糙度绑定、双面、IOR和镜面强度。该结果仅覆盖代表原型，不表示所有对应资产或画质已过。读取Blender 5.2.2所带glTF I/O 5.2.40的`export_ior`确认无specular等扩展时可省略非默认IOR。两个岩石和枯枝因此由1.5恢复至源1.45；遗迹已有1.45及约0.6/0.6/0.4镜面因子，按官方`export_specular`的`2*Specular IOR Level`规则核对。

**范围实测。** Cycles `kernel/svm/hsv.h::svm_node_hsv`支持树根在Hue=.5、Saturation=1、Factor=1时作线性增益。源1.6倍后，`tree_roots_01`和`_02`各有5和2个4096² texel超过1，最大线性值1.169和1.205。保留两次不钳位转换失败的日志；从导出器移除未合格的转图分支。后续应以现有Material Graph数值运算表达或单独量化钳位误差后决策，不能写超范围标准glTF factor，不能偷偷钳位。其余22项按独立语义分为6项bump/normal、9项多层BRDF、5项其他植被、地形和水；无最终发布图数。

**蕨类发布闭包。** `extract-fern-material.py`核对真实`fern_02`活动图并由官方导出器输出原78面/86顶点，`pack-fern-material.mjs`验原图SHA，将16位base/mask/rough按最近UNORM8量化，原始normal文件不重编码；`assemble-gltf.mjs`改用当前分页Catalog，保3,289根和源ID。`fixed-mask`用原灰度mask与0.5阈值；`mean-opacity`用推导的`1-(1-a)*(1-0.5a)`作为候选期望覆盖。原跨lobe系数为0.5a，现有EEngine是base色染色的固定权重透光；`mean-opacity`保期望覆盖不保证随机空间图样、源反射衰减或光照等价。4K和2K运行只改基色/alpha分辨率，法线、粗糙度均保4K；降采样复用现有固定Basis滤波器。

| 蕨类试验 | 八视角最差IoU | 最大相对覆盖误差 | 完整Release | R8 alpha mip解码 |
|---|---:|---:|---:|---:|
| 4K固定MASK | 0.99465 | 0.567% | 14,788,974 B | 22,369,621 B |
| 4K期望不透明度 | 0.99676 | 0.215% | 13,142,100 B | 22,369,621 B |
| 2K固定MASK | 0.99279 | 0.547% | 11,215,790 B | 5,592,405 B |
| 2K期望不透明度 | 0.99552 | 0.217% | 10,638,398 B | 5,592,405 B |

四版均通过原八向IoU≥.99、覆盖误差≤2%的**预编码alpha**筛查。Cook后独立验证Geometry/Query、Model/Cell、Instance、Image6/BC页、Exact alpha：每版3,289条F32矩阵（52,624分量）、flags、零漏/重、exact R8首级每个texel与导入PNG alpha匹配。固定版沿NVTT profile，期望版沿mean-alpha与premultiplied-linear profile；未执行GPU样本/像素检查。R8数值是可解码的常驻平面有效字节，不是驱动分配；完整Release含所有资源也不代表冷启动流量。[4K实证](../../tools/pine-forest-pipeline/results-2026-11-14/fern-material-pilot-v2.json)与[2K实证](../../tools/pine-forest-pipeline/results-2026-11-14/fern-material-pilot-2048.json)分别记录源闭包、Cook中间图目录/载荷和生产Release分账；2K期望版法线编码载荷仍6,484,450B，后续单独比较2K/1K法线，不因alpha筛查成功同时降法线。

**参考出图。** 新树干近景保frame37、原GN Camera1、Filmic和2K纹理限制，1920×1080、64采样上限、denoise、原合成；wall 865.2s、峰值private 45,554,982,912B，PNG 4,810,286B。已确认树皮、针叶、河岸和遗迹均在画面。未做到300采样收敛；密林raw beauty无原合成、使用不同adaptive配置，不能混入同条件画质结论。路径、哈希和范围归[参考及候选汇总](../../tools/pine-forest-pipeline/results-2026-11-14/execution.json)。

**判定与下一步。** `fern_02`的2K期望不透明度为下一轮原生光照、阴影和运动比较的首选，保4K与固定MASK作对照，不写为最终材质规格。优先闭合近景树皮的height+normal和松针独立透光分支，再做冷杉世界空间染色、地形和水体；不能把蕨类公式套到其它植被。仍未进行整林Cook、Showcase或目标机GPU资格。原blend SHA复核不变；没有改Runtime。

**复验入口。** 已发布的2K试验可直接从磁盘复验，无需重新Cook。以下命令在仓库根运行；最后一个参数组指定有界单原型源目录和放置目录后缀，证据写新文件：

```powershell
$pilot = 'D:\data\opensourceModel\forest\pipeline-2026-11-14'
node tools/pine-forest-pipeline/verify-fern-release.mjs $pilot "$pilot\fern-offline-release-2048" "$pilot\fern-opacity-screen-2048" '.local/pine-forest/fern-recheck-2048.json' 'fern-material-candidates-2048' '-2048'
```

## 10. 树皮与松针材质执行结果（2026-11-14，本模块尚未整体闭合）

目标是先实现height/normal与独立透光，用真实原型检查近景、逆光和阴影，通过后再确定规格。本节保留首轮结果：**松针完成原型实现、源closure静态比较及产品→真实Renderer/VSM验证；当时树皮两条转换候选明确失败**。树皮随后按用户适度简化授权选定离线规格，当前结果见§11；不改写本节失败，不冻结整林材质规格，不开始全场Cook。[设计及成本边界](../design/pine-forest-eengine-asset-pipeline-2026-11.md#16-树皮与松针材质原型验证2026-11-14)、[首轮实证](../../tools/pine-forest-pipeline/results-2026-11-14/material-prototypes-v1.json)继续留档。

### 10.1 实施范围及保留语义

| 文件 | 实际修改/职责 |
|---|---|
| `engine/src/material/CanonicalMaterial.ts` | 修复可选透光输出在DCE前的需求及宽度验证 |
| `engine/src/material/AppearanceRuntimeInputs.ts` | 显式图参数默认值不再被同名Standard字段覆盖 |
| `tools/pine-forest-pipeline/inspect-material-prototypes.py` | 读小型Render snapshot，记录活动图/UV/材料面数；导出仅允许4,312面真实松枝 |
| `tools/pine-forest-pipeline/material-prototype-pilot.py` | 树皮隔离、候选NORMAL bake、源/候选静态光照及独立接收面阴影比较；PNG展示、EXR线性测量 |
| `tools/pine-forest-pipeline/needle-material.mjs` | 用现有Appearance Graph表达独立sRGB mask及可否决的覆盖补偿，不新增runtime owner |
| `pack-material-probes.mjs`（历史实验，本地归档） | 核对原图SHA、精度、颜色空间及灰度性质，选取4,096个原texel，不缩图冒充纹理候选 |
| `tools/pine-forest-pipeline/prepare-needle-native-pilot.mjs` | 原几何+四张4K图，调用既有OfflineTextureWorker/Image6/BC路径，生成局部诊断产品 |
| `engine/tests/contract/material-translucency.test.mjs` | demand、独立Alpha、Material Product参数所有权、除法边界 |
| `engine/tests/oracle/pine-material-gpu.mjs` | 原图探针→production native evaluator/direct BRDF→独立double参考 |
| `engine/tests/oracle/pine-needle-renderer-gpu.mjs` | 真原型、真Image6产品、Material Product v1往返、普通Renderer近景/逆光/VSM及恢复 |
| `tools/pine-forest-pipeline/verify-material-prototypes.mjs` | 汇总成功及否决证据，核对原blend、原型、oracle及图像SHA，不将失败晋级 |
| `tools/gpu-oracle/registry.mjs` | 注册两个小型GPU验证入口，沿用已有宿主 |

原始blend SHA仍为`fdce77741081f462f11e5cefe8bf79a0bc796727dbb6e51d12fc6cf20e9c9cfb`。没有保存或覆盖原场景、整树Realize、整林导出、实例数量优化、SSE调整或Query语义变更。导出文件属于独立4,312面原型实验，不是最终资产转换。

### 10.2 松针验证结果及修正

原`pine_twig`的透光颜色是`0.4*linear(mask)*linear(diffuse)`，与Alpha独立。首先验证Add项代数化简，五视角接近浮点误差；再验证单纯Alpha gating，反面相对L1为2.537%，因此未采纳为源匹配方案。最后使用`0.4*m/max(a,1/255)`权重补偿，clamp与当前NativeSurface一致，保`alpha=a`。

| 实验 | 实际结果 | 可得结论 |
|---|---|---|
| Cycles，1024²/128 samples/5相机条件 | 最大相对RGB L1 `6.575e-7`；最差IoU 1；接收面阴影IoU 1 | 此静态原型的closure转换筛查通过 |
| 真GPU，4,096原图texel | 最大误差`4.818e-8`；Alpha误差0；错误地用Alpha替mask的负对照差0.212766 | 独立mask与有界补偿进入原生代码，检查能区分错误输入 |
| 普通Renderer，512²，Material Product往返后 | 透光on/off改变7,465最终像素；原4,312面和四图绑定保留 | 已消费真实恢复后的产品，不是仅测试WGSL字符串 |
| Physical Sun VSM | 接收面16,750像素响应caster；恢复差0；另保point对照 | 当前真原型coverage/caster链及恢复通过；不是全森林阴影资格 |

GPU报告为Chrome157.0.8103.51、NVIDIA/Turing硬件adapter，浏览器未披露具体device字符串；不据此新增RTX型号/FPS承诺。Renderer使用现有明确限定的pinned Spark evaluation kernels完成初始化，原图编码由既有native固定profile完成，不将evaluation rights提升为生产分发授权。

Native运行使用4K源输入，Material Product v1一个definition、四个bindings，保双面/AlphaTest。相机far=10m适用于该亚米级原型及接收面，shadow error仍1 texel；stable-PCF的world lightSize=2mm，仅为局部阴影检查条件。早期默认far=2000m的point对照暴露出过粗阴影，不能将其模糊画面当作精细针叶阴影通过；调整到原型实际范围后保留新鲜截图。最终森林相机及VSM必须按其完整约200m布局重新核算。

源全图有6个`a=0,m>0`的微弱texel；当前补偿无法在零覆盖处保留这些Add项。全部非零Alpha原texel的最大补偿权重0.404930，除法下限和最终clamp均公开；远mip/插值及BC后的残差尚无全域资格。现有Standard-only mean-alpha/hashed认证仍保留，不能为了该自定义图放松认证。这里的静态光照通过不冻结最终RGB/Alpha/Normal分辨率。

### 10.3 树皮失败及下一项修正策略

只提取`pine_01`中使用`pine_bark`的23,170面，保loop UV和法线，用源BUMP输出为reference。20张512²/64 samples画面覆盖源材质、关闭Bump correction、删除Height、显式Normal→Bump、2048源NORMAL bake五种状态及近景/掠射/逆光/阴影四种条件。后两项近景相对线性RGB L1分别41.36%和58.81%，掠射分别38.86%和80.59%；**均未通过，不能当成已完成树皮组合**。

读取固定Blender源码发现基础bump normal、Normal Map closure normal与`bump_shadowing_term`的作用不同。关闭源correction本身已使近景变化29.20%。普通NORMAL bake输出不保证保留这些作用；尚需把UV/TBN、滤波/atlas密度误差与BRDF correction分离，不能断言单一原因解释全部残差，也不能仅靠加大normal strength调像蒙混通过。

本节当时拟继续分离基础bump和closure normal。用户后续明确收敛为适度简化，不追求Cycles完全一致；完整半球拒绝／遮蔽复现和材质输入扩展不再作为此示例下一项。保原Height及完整源图，不发布本节失败候选；新离线表达与视觉选择见§11。未实施VG、Streaming、Scene或BRDF重构。

### 10.4 资源、失败记录与独立复核

树皮完整控制实验wall46.95s，峰值private1,971,314,688B；松针最终四候选五条件wall191.07s，峰值private2,003,484,672B。均CPU Cycles、16GiB限制、1200s上限，未触发上限。松针EXR/PNG/候选快照约378.8MB属于诊断磁盘开销，不能当作发布体积。树皮原型实验的几何/烘焙文件、失败日志同样保留在源数据pipeline目录。

四张4K原型图native固定编码wall总91.58s，四图目录及产品内去重packed载荷25,682,191B；这里只编码四图，没有整林geometry cook、release planner或启动包测量。Exact R8有效解码22,369,621B。本轮末帧VT内容2,363,904B、预留分配239,403,684B，R8、VT内容、atlas容量分列。对照运行期间的provider读取/worker统计见原始实证，不等同首屏网络包或全Renderer显存峰值。

有意义的失败保留：首轮检查脚本遇空material slot、隔离对象unlink API错误、Edit-mode后UV RNA引用失效，修复后分别用新目录运行；未把失败计入成功。原型Image worker初次缺mimeType被canonical action拒绝，补齐输入后新目录重跑。首个native Renderer运行因缺少显式Spark初始化输入失败，补既有evaluation输入后重跑。Material Product往返第一次使透光归零，定位到Standard参数覆盖，修复真实owner后原场景重跑通过。最初混跑的既有asset-release单项因Node无Dedicated Worker失败，未修改无关codec实现，也未冒称该项通过。

独立架构复核作为本轮末尾单独检查，未使用子agent：

- producer→Material Product→恢复→native参数→原生光照→VSM consumer闭包可追溯；往返错误由真实像素检查发现并修复。
- 源mask的sRGB与Alpha的Non-Color分开；透光不改Exact Alpha的值/身份，零Alpha、低于一个UNORM8步长和显式参数覆盖有检查。
- 不新增product版本/长期GPU owner/兼容桥；普通Standard仍使用Standard字段，显式图拥有自身默认参数。
- 原失败及当前限制留存；树皮未通过、跨引擎绝对辐亮度匹配和连续运动/全mip未运行，不标记为完成。
- 质量模块没有FPS净收益声明，也未以减实例/改SSE/缩最终森林完成验证。

复验现有证据无需再编码四张图；`verify-material-prototypes.mjs`输出要求新文件，raw GPU报告和图像路径保存在实证内。执行示例（仓库根）：

```powershell
node tools/gpu-oracle.mjs pine-material --json
node tools/gpu-oracle.mjs pine-needle-renderer --json
node tools/pine-forest-pipeline/verify-material-prototypes.mjs D:/data/opensourceModel/forest/pipeline-2026-11-14 .local/pine-needle-native-v2 .local/pine-material-recheck.json
```

前两条会生成新GPU证据到stdout，不自动更新归档实证；归档复核验证的是已保存、已认证的本轮输入/输出。原始source snapshot、四图产品或Spark引用缺失时应显式失败，不能改用合成叶片或低分辨率图顶替。

最终集中检查：新鲜`build:test`、`typecheck`通过；材质透光、native material scene、mutation、packed image及appearance graph五个直接相关文件合计38项检查通过，含abort/retry、跨world隔离和hashed query域既有语义。两份新增Python通过AST解析，五个Node实现/oracle入口通过语法检查；三份文档的295个frontmatter源码引用、两份Pine文档的52个本地链接存在性检查通过，`git diff --check`通过。两个真实GPU oracle均通过，源码/截图/SHA已归档；未运行全仓库测试、1080p完整Showcase、整林Cook或正式帧性能验收。上述通过只关闭两项材质编译/参数恢复修复及松针首轮原型实验；树皮当时开放，后续离线规格见§11，不由这些既有检查代为验证。

## 11. 树皮离线合成法线收敛结果

**目标／输入。** 用户明确改为适度简化，不继续复现Cycles完整bump correction。只处理已提取`pine_01`组件中23,170面`pine_bark`，保持几何、loop UV和自定义法线；原始森林与原型snapshot不写回。本轮没有改动`engine/src`、shader、VG或Runtime，也没有重跑松针GPU、全套38项测试、build/typecheck或整林Cook。[新独立证据](../../tools/pine-forest-pipeline/results-2026-11-14/bark-normal-selection-v1.json)不覆盖旧实证；固定规格与取舍见[设计§16.4](../design/pine-forest-eengine-asset-pipeline-2026-11.md#164-树皮收敛规格可复用2k合成法线离线原型验收)。

### 11.1 工具与实施闭包

| 文件 | 新工作 |
|---|---|
| `tools/pine-forest-pipeline/bark-normal-pilot.py` | 调用既有隔离／渲染helper，测真实UV物理尺度，调用Blender Bump与NORMAL baker生成可重复采样的2K法线；烘焙方向、正Z全图检查和真实原型三种画面 |
| `tools/pine-forest-pipeline/finalize-bark-normal.py` | 复用选中图，不重烘焙；补35cm局部近景／掠射画面，删除死Height与旧Normal节点，仅导出单原型glTF和独立blend |
| `tools/pine-forest-pipeline/verify-bark-normal.mjs` | 只读现有证据、文件SHA及图像；实际调用Native Catalog与现有材质解析，核对primitive／placement／纹理角色／UV变换／IOR，无渲染或Cook |

采样沿原Mapping `[1.2000000477,0.0999999344]`；标定平面的边长来自实际三角形UV导数的面积加权中位数`1.073680368×1.180070264m`。标定平面只参与离线烘焙，森林不增加此Mesh。Height Distance=0.2，温和混合强度比较0.125与0.25，选择0.25；该值不是20cm真实位移，也不是固定缩放Height幅度后的物理等价。保原Normal细节，将原Height的起伏适度混入；最终只沿原UV0读取一张Non-Color合成法线，不新增atlas/UV1。

这两个强度是本材质的有限艺术候选，不转授其他树皮，更不作为整树减面比例。Bump与NORMAL bake均调用固定Blender5.2.2 `d13f752e3b9c4f8c261cda552b1021f8bcc0382c`，不自行移植或省略Cycles BRDF后声称等价；来源沿[既有账本](../porting/renderer.md)。

### 11.2 原型结果与视觉选择

同一真实几何、768²／96 samples／seed0／无denoise；局部诊断统一AgX Medium High Contrast、曝光+2、Sun=3、World strength=.03。它不是原场景Filmic合成参考，也不是Blender与EEngine同光照匹配。主对照1m范围，补充近景0.35m范围。原source和候选均保持同组设置。

| 检查 | 选中0.25档实测与判定 |
|---|---|
| 2K输出全图 | 4,194,304 texel全部有限、正Z；最小Z=0.674708，支持现有BC5正Z重建表达，不用截断负Z蒙混通过 |
| 活动Bump与烘焙法线方向 | 同标定平面565,504探针，中位1.115°／P95 6.066°／P99 18.259°，大于90°为0；存在滤波／footprint差异，不宣称精确等价 |
| 1m近景与35cm局部 | 已查看源图／候选图：块面、沟槽和细纹可辨认，候选正面更明亮柔和；按本轮简化授权接受这项差异，选择比0.125档更明显的起伏 |
| 掠射光 | 已查看源图／候选图：块面随光向变化、沟槽暗部和枝条侧面的细节保留；没有用强化曝光单独补偿候选 |
| 几何／阴影 | 原型仍23,170面，剪影IoU=1；接收面源阴影166,522像素，IoU=0.998482，相对阴影能量L1=0.000867 |
| 源Cycles颜色差异 | 1m近景L1=0.518813、掠射0.665431；35cm近景0.509547、掠射0.701581，完整留档。视觉选择允许这一响应改变，不改容差冒称源等价通过 |
| 导出及Native消费 | 1 placement／1 primitive／23,170面；UV0／Normal／Tangent齐全，Normal strength=1，IOR=1.4500000477、specularFactor=0.0399999991、OPAQUE／双面保留；三种纹理使用同一变换 |

glTF的V翻转使Mapping offset为`[0,0.9000000656]`、scale仍`[1.2000000477,0.0999999344]`，已核对Native材质解析结果；没有将贴图重复缩放两次。导出Normal PNG与视觉选中PNG的SHA逐字节一致。活动图只有3张图像：合成Normal、原基色、导出器打包的粗糙度／金属度，源Height不进入导出依赖。

**产物。** 数据根`D:/data/opensourceModel/forest/pipeline-2026-11-14/`下：`bark-normal-tile-v3/`保存两档、源对照及方向检查；`bark-normal-selected-v1/{source,selected}/`保存新增局部画面；`bark-normal-selected-v2/`保存正确的`bark-prototype.gltf`、三个PNG、`selected-prototype.blend`和`selection.json`。最后一次导出修复直接复用前一次局部EXR，未重渲染。PNG用于人工查看，EXR用于线性统计；证据中记录完整路径与SHA。

### 11.3 成本、失败与关闭边界

主实验181.76s、private峰值2,333,229,056B；新增局部画面与首次导出29.53s、private峰值1,922,424,832B；导出修复复用EXR，5.21s、private峰值1,822,085,120B。主实验约308.5MB诊断文件含多档EXR／PNG／blend，不能算Release。原Normal+Height原始文件48,626,045B，新2K中间PNG23,185,902B。BC5全mip无页税公式5,592,432B；未运行Native Image编码，本轮Geometry/Image Release与GPU实际驻留均为`unknown`，不填虚构数字。

保留三次失败：tile-v1为Python模块名与带连字符文件名不符，未开始烘焙；tile-v2仅缩Distance仍出现负Z，候选拒绝；selected-v1局部渲染成功，但导出未限定active scene而带入factory Cube，被材质数量断言拒绝。补`use_active_scene`后只重做导出并读旧EXR，不重跑已通过渲染。没有裁负Z、吞断言、删真实枝条或改阴影／SSE掩盖问题。

**架构复核／完成条件。** producer为离线Blender、产物为单张普通Normal PNG＋标准glTF、消费者为既有Normal／材质／Native Catalog；没有新增Runtime owner、纹理角色或双法线BRDF。纹理的正Z、原几何语义与完整依赖已核对。视觉选择接受更柔和的正面响应，并保留显著L1差异作为已知取舍。`pine_bark`本原型的离线规格已关闭；不将其提升为全部树皮、整棵树、BC后全mip或EEngine GPU画面资格。后续材质集成只检查新增实际产品及画面，不重跑本轮已通过的烘焙／松针检查。

只读复核入口（新输出文件，约单原型导入成本）：

```powershell
node tools/pine-forest-pipeline/verify-bark-normal.mjs D:/data/opensourceModel/forest/pipeline-2026-11-14 .local/pine-bark-recheck.json
```

本轮未运行完整Renderer、重新编码纹理、全仓库测试或整林Cook，均与当前仅离线规格的修改范围相符。若后续原生光照下观感失败，修正此材质强度／分辨率或法线表示，仍不以恢复Cycles完整closure为默认方案。

## 12. 无水森林Cook输入交付

**本模块完成。** 用户授权连续处理剩余材质、适度轻量化、导出共享原型和完整布局，后追加“水体可以不要”。本节覆盖本次实际实现；阶段2的Cook输入已闭合，阶段3只做必要局部产品与Renderer检查，没有执行整林Cook。最新规格、数值口径与公开画质取舍见[设计§17](../design/pine-forest-eengine-asset-pipeline-2026-11.md#17-本轮选定的无水cook输入架构)，统一[交付实证](../../tools/pine-forest-pipeline/results-2026-11-14/cook-source-v1.json)绑定外部产品及日志SHA。

### 12.1 输入、实现和交付

不可变输入沿source-v3 manifest；源blend最终SHA与原值一致。整个森林未Realize，树木按Render组件提取、输出共享Mesh，GN外部根矩阵来自已冻审计。外部Blender只对独立原型/地形执行转换；修改源GN的行为局限独立进程内，不保存原文件。CPU Cycles作有界材质筛查，不追求原Cycles完整closure复现。

| 文件 | 本模块实际职责 |
|---|---|
| `tools/pine-forest-pipeline/extract-forest-library.py` | 复用已提取原型、补齐余下Render组件，逐对象释放，保源身份 |
| `export-forest-geometry.py`（同目录） | 真实材质slot分Primitive、UV/顶点色、BOX UV1、地形mask；官方Blender glTF exporter输出 |
| `bake-forest-material-aux.py` | 共享法线、颜色曲线和冷杉染色切片；旧pine_bark复用；XYZ负Z保留 |
| `convert-forest-materials.mjs` | 冻结图→现有Appearance IR、线性增益与独立透光、现有canonical resampler、按内容去重PNG；排除水材质 |
| `bake-forest-terrain.py` | 参数位移烘到既有2,097,152面地形，不新增细分；path/river mask保留 |
| `screen-forest-materials.py` / `screen-selected-rock.py` | 真实原型对照画面；后者新增近景、掠射、独立接收面阴影 |
| `assemble-forest-source.mjs` | 标准共享Mesh+EXT实例；F32 TRS误差检查、真实shear保matrix节点；坐标基只变换一次；排除水面 |
| `verify-forest-source.mjs` | Native Catalog遍历全部组件与16矩阵分量，根/组件身份零漏重；每材质实际编译 |
| `finalize-forest-source.mjs` | 输入依赖SHA、CSV/JSON、源blend复核、局部验证引用和Cook入口清单；不启动Cook |
| `engine/tools/offline-material-usage.mjs` / `cook-offline-scene.mjs` | 修复RGB覆盖依赖必须常驻的真实导入产品缺口；mode进入不可变任务key |
| `engine/src/render/program/FrameProgram.ts` | 修正VT资源数校验至当前格式集合，既有FrameGraph逐资源导入保持 |
| `engine/tests/contract/offline-appearance-source.test.mjs` / `frame-program.test.mjs` | Alpha-only、RGB依赖、shade-only及合法/非法VT资源数边界 |
| `engine/tests/oracle/pine-forest-material-release-gpu.mjs` | 真Cooked三原型→正常loadAssetRelease/Renderer、9条件PNG、解绑/释放 |

同目录脚本的完整路径均为 `tools/pine-forest-pipeline/`。没有实现新图像编码器、材质VM、长期GPU owner或森林Scene系统。来源账本沿[renderer porting](../porting/renderer.md)：直接调用pinned Blender及其Exporter、直接依赖pinned meshoptimizer候选、调用既有canonical filtering/BC/Zstd；本地工作为图数值转换、选择和编排，不称Solstice完整移植。

交付目录 `D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2/`：

- `forest.gltf`、`geometry.bin`、`placements.bin`、`images/`：完整Cook输入，总966,637,136B。
- `cook-input.json`：状态`cook_input_ready`、每项输入SHA/字节、最终选型、局部产品证据及下一Cook命令。
- `assets.csv` / `assets.json`：逐发布对象的原面数、求值逻辑面数、唯一组件面数、根/组件放置、材质、源贴图字节、LOD、处理选择、目标面数；未测Release字段为unknown。`texture_bytes`仍是源审计文件口径，不把它冒充优化后逐资产Release，材质间共享贴图也不能相加。
- `verification.json`：全部2,068,190放置×16分量验证，最大Native误差7.152557373046875e-7；零重复、漏根、漏组件。该文件的通用“尚非Cook资格”状态只表示几何校验不单独授予画质；最终输入选择由`cook-input.json`声明。
- `placement-expected.f32.bin`、`placement-identities.u32.bin`、`source-assembly.json`、`water-source.json`：追溯/验证sidecar，不参与Cook依赖体积；不得当网络载荷发布。

### 12.2 保留语义与选型验收

881,649外部根全部保留，其中大型树585、Sapling2,338、草Patch2,180、Fern14,518、Moss653,902；另外Ground Cover156,104、岩石43,641、枯枝7,296、枯木/树桩758、树根327。保原种子/变体/LOD选择、完整persistent ID、变换、材质slot；Render里实际被放置的LOD0/LOD1均保留，未把每个树另加备用整树LOD。最终177 Mesh、194 Primitive、6,569,461唯一三角形，逻辑展开4,894,771,306面。全布局验证不把逻辑面当每帧面数。

适度几何选择：保全部树冠与小植被组件，复用共享枝叶；只将已测岩石原型减半，8个放置不动。新岩石筛查wall21.63s、private峰值1,600,774,144B；近景/掠射IoU0.995988，阴影IoU0.9975；实际查看源/候选图后选定。原树冠50%方案失败继续保留，不因赶进度采用。既有其它档位结果不重跑、不把原提案当实际选中比例。

纹理选择：色彩/Normal最大2K、Roughness最大1K、Alpha/Mask最大4K；30无水材质、97纹理描述、87唯一PNG、474,033,422B。原98个外部文件并非简单删除11个得到87：这里包含派生合成法线、曲线和世界染色图，也消除了Height/HDRI/水体及未用依赖。按语义去重；原始源文件、Cook PNG、BC Release与GPU驻留分账。没有重新建议KTX2/Basis替代现有Image6。

28材质三光向画面在screen-v1～v4目录，v4的comparison聚合最新结果，复用旧pine_bark/pine_twig。`pine_cover`在v3发现mask读反，修复后只重渲该材质：IoU从0.22782升至0.98698；仍未达到0.99提案，明确以碎叶可见结构保留、软透明改cutoff的视觉取舍选入，不能称原阈值通过。`tree_trunk`和`dead_tree`更柔和/亮度变化显著，source L1失败数值保留；与用户“适度简化、不追Cycles”等价的本地近似规格一致，Full Showcase仍应重点检查它们。最终资产不附带Cycles完全一致、所有视角无差或完整GPU画质通过的声明。

### 12.3 局部Cook、真实GPU和失败修正

沿现有命令完成三真Primitive的局部Cook：`fir_twig`、`tree_roots_01`、`pine_bark`，共9,185面、3放置、11 Image产品。第二版物理Release24,654,013B；独立解码检查所有geometry/query页及源leaf，Exact R8有效解码22,369,621B、3实例、1 Cell。与整个森林的启动流量/显存不是同一指标。

真实GPU产品链读取该Release，完成3×3条件画面；fir逆光5,844个非黑像素，树根正面13,134，树皮正面2,449，数据归`cooked-material-pilot-gpu-summary.json`。检查仅表示真实Cook产品有画面和正确生命周期，不以非黑像素数证明最终美术质量；黑背景无环境光、相机看最小真实材质primitive，不能用该图替代完整树皮35cm近景或Showcase。已有松针VSM/接收面语义结果复用，本次不重复跑。

保留的新失败及修正：

1. 第一次GPU加载被`TextureResidency`拒绝：fir的Alpha计算引用RGB，Exact R8不能满足它。离线识别实际coverage sample readMask，仅常驻所需主平面，重做受影响局部Cook；没有放松runtime断言或改alpha。
2. 第二次GPU被FrameProgram旧“三池”上限拒绝：allocator和采样格式已有四/五类真实支持，lowering按资源数循环。修正为页表+五种现有格式的有界上限；不增池预分配、sample、dispatch或submit。
3. 第三次GPU将无Sky/IBL的opaque逆光误写成必须有亮像素而失败。保留前/掠射非黑检查，fir仍要求逆光响应；opaque逆光改为记录真实输出，避免以测试迫使不透明物产生透光。第四次通过，未吞GPU错误。
4. 首次最终组装使用了Windows绝对buffer URI，路径拼接失败；把选中岩石bin放到其独立目录并改相对URI，新目录组装成功。原失败目录保留。

局部Cook第二版wall27.78s，非整个森林耗时。图像编码仍是现有native固定high profile，未执行search、全mip动态视觉资格或整森林目标机帧时。Spark evaluation kernel的显式初始化限制保持，不将验证可用转为生产分发许可。

### 12.4 集中关闭、成本和下一边界

**集中验证已完成：** 新鲜`build:test`、`typecheck`；直接相关FrameProgram与Offline Appearance合计22项通过；一次修正后的真实Renderer GPU通过；全放置矩阵/成员与30材质编译通过；源blend最终SHA保持；选中岩石近/掠射与接收面阴影已查看。已通过树皮烘焙、松针数值/VSM及旧分页检查没有重复跑。文档直接链接、源码引用和本次差异空白检查在最后统一核对。

**独立架构复核（同一agent，无子agent）：** 提取/官方Exporter→标准glTF共享原型→Native Catalog→既有Geometry/Image/Material/Scene Compiler→普通Renderer具备实际小产品消费证据；没有把整林实例展开。RGB覆盖闭包的resident选择在离线完成，runtime原拒绝条件保留。真正的shear应保matrix节点，当前全部放置可TRS、回读误差有界。水面排除与shader排除一致，河床/河岸保留。温和normal和单PBR混合是公开资产近似，不将缺失的CyclesBRDF阶段伪称忠实移植。

**Cost Card。** 主优化是组件共享及源纹理分级，减少导出/处理重复几何，不保证可见光栅/shading同幅下降；源总输入921.857MiB、其中纹理452.073MiB属于中间源。局部固定模式Release23.512MiB不能外推整林。RGB依赖常驻是正确性ADD，占实际图块与完整mip，收益为不再依赖缺页，不能把它宣传提速。VT计数校验修正为0新增分配/ALU/sample/dispatch，实际分配仍由原allocator决定。两百万组件的元数据、完整DAG、冷启动和工作集需要下一模块实测。

**完成条件已达到：** 可解析自包含输入、完整身份/矩阵、30材质可编译、几何/纹理规格明确、局部产品及GPU接通、明示近似与unknown字段、复现命令和CSV/JSON存在。完整高品质Showcase资格不属于本轮关闭项。

**下一模块入口（本轮未启动）：** 使用`cook-input.json`中的`nextCook.command`，新目录、1纹理worker、16GiB编排预算、geometry concurrency=1执行现有整林Cook，再做完整Scene/Cell/资源验证与Showcase。先按真实DAG/工作集调整离线并发与发布cell，不改SSE或Query语义，不为运行时效果造并行旧链。若某原型Cook或容量失败，保原日志，定位单原型/材质/容量修正后只重做受影响产品；若全景材质/地形接触失败，修源转换并更新输入SHA，不减少植被密度。目标机启动、驻留、NativeSurface/Alpha/VSM/后处理和P50/P95仍为unknown。

## 13. 完整无水发布与 Showcase 接入

**[已验证] Cook 和发布闭合。** 使用冻结的 `forest-cook-source-v2/forest.gltf`（SHA-256 `8df5cbce53112182c35f4dac27da5c9ac4d7220b2ae5b7a4957189585dfc42e0`）、现有 fixed/VT Cook、1 图像 worker、1 几何任务并发，16,384 MiB 编排预算。Cook wall 725.20 s，独立监测 726.16 s；Node 主进程 peak private 1,465,454,592 B，Native 几何单任务最高工作记账 671,805,440 B。两者都不是全进程峰值。源 6,569,461 个唯一 primitive 三角形、4,894,771,306 逻辑展开面、881,649 个外部根、2,068,190 个共享组件放置；未重新改材质、减面或水体范围。

发布 ID `862b92c3189db3fcddf17945fa5872fd509352d2860709e06ccdcec6755fcd30`。完整 Release 33,106 blobs、70 shards、327 文件。分账为物理存储字节，不等于冷启动流量或显存。

| 几何 | Exact Query | 图像 | 材质 | 放置 | 元数据与封装 | 合计 |
|---:|---:|---:|---:|---:|---:|---:|
| 227,159,324 | 49,469,724 | 307,630,750 | 184,927 | 195,712,964 | 6,623,320 | **786,781,009 B（750.33 MiB）** |

独立验证逐 blob、逐几何/查询页解码：17 Geometry Product、2,435 页，解码几何 389,530,832 B / Query 79,354,880 B；图像 29,908 items、Exact R8 解码 132,894,880 B。首次验证的总和断言误把 intern 前 194 个 source jobs 当成 186 个唯一几何域资产；修正后逐 job 验证源面与叶面完全相等，再按 asset 去重验证 6,568,959 叶面。502 面差值来自相同域复用。32 个 Cell 的 2,069,874 个运行时放置包含多 primitive 域展开，源组件数不变。`prepare.mjs` 把已验 Release 发布到 `.local/assets/pine-forest/`。数据目录 `forest-full-cook-v1/` 保留 `run.log`、`run-resources.json`、`geometry-cook.json`、`size-accounting.json`、`full-verification.json`；重新启动 Showcase 无需 Cook。

**[已验证] 接线。** [Showcase](../../examples/integrated/pine-forest/README.md) 使用同一个 Scene Release V2 Loader、ScenePublication、NativeVisibility/Surface、VSM、VT、物理天空和高度雾。8 个 Blender 参考构图转轴为 `[x,z,-y]`，1920×1080 DPR1，`SSE=4`、影子 `SSE=1`，保留自由相机、环境选择、截图和性能采样入口。先等待完整模型准备，并用既有 GPU 完成反馈解除遮罩。32 个按 64 m 网格发布的 Cell 此版一次全挂载；页仍由原 streaming owner 管理。相机驱动的 Cell 窗口需要完整边界/阴影验证，不以未激活块掩盖此版全量成本。

**本地 Runtime 修正及成本。** Loader 将旧 1,048,576 活动放置上限显式化，Showcase 用 2,097,152；保留事务最终复查与设备上限。View capacity proof scratch 从每实例分配改为每 View 按几何复用，只有非空 proof 留独立快照，阻断两 View、两百万行的约 1.85 GiB 重复数值 scratch；已通过原仿射证明与 GPU coverage 检查。排障期间曾扩容 VSM scratch，首帧命令测得 1,485 compute / 207 render（原诊断 4,545 / 1,737），但仍有内存异常；该候选及其测试已在提交前撤回，数字仅保留为历史诊断，不属于当前实现。另发现新生实例首次 motion settle 将 2,069,874 次小 patch 分配并编码成独立 staging/copy；`GpuScene.patch` 合并连续逻辑、连续物理且都实际更新的记录，块上限 32,768，离散 patch 保持字段级写入。连续全量理论约 64 个拷贝，上传从约 221 MiB 至约 347 MiB（跨过同一运行记录静态字节）；这是启动时用有界带宽换掉百万对象和命令，不是 steady-state 显存节省。没有增加提交、修改 motion 计算、Query ABI 或几何/阴影精度。实际稀疏写入、来源记录和中止重试见定向测试。

**[已验证] 保留失败数据。** 目标机 RTX 2060 SUPER 8 GiB / NVIDIA 610.88、Chrome 157.0.8103.51。全量模型 `pendingModels=0`；先前大工作区单帧启动读到 261,184,051 B 资产范围（1,625 ranges），当时引擎已登记资源 2,923,335,949 B，非驱动显存测量。v13/v14 GPU 进程 private 超 20 GiB 后由测试护栏终止，Chrome 默认配置也复现。关闭阴影的诊断同样触发护栏，只是定位证据。早期 v3 只有天空，明确无效。日志保留在 `.local/pine-forest/`，首个 submit、单独 shader compile 及局部原型截图均不能代替全林带阴影的实际画面和帧性能。

### 13.1 无高级效果的植被覆盖诊断（2026-11-15）

用户随后要求关闭阴影、AO、SSR、GI，仅基础日光并固定密林相机等待收敛。`main.ts` 已设置 `enableVsm:false` 和 `shadowVisibilityEnabled:false`；Bloom、FSR、jitter 同样关闭。基线 `showcase-basic-daylight-v2` 在第206帧截图，`view-settled`、`texturesFull=true`、`geometryTarget=true`、全部2,069,874放置在场、无GPU错误。它只表示资产反馈收敛，**不代表植被画质合格**：实际树冠细碎、偏黑、地被显稀。源几何库没有采用已否决的树冠减面候选。

**局部试验。[已验证]** 从冻结源只读提取最小真实松枝1,356面、冷杉枝539面、苔藓472面、蕨类78面，总2,445面；复制原顶点属性/索引与bounds，独立小glTF，不导整树、不改源。材质与全部Image6图片通过原完整Release读取、认证、实例化；没有重新生成纹理。局部几何经现有Mesh路径编译，因此它是隔离源几何诊断，**不是对完整Cook树冠DAG的替代验收**。原着色、白色裁剪覆盖、无光照原色、不裁剪白色控制、平坦法线共40张；0.25和0.1候选阈值及原色/着色共32张。每张均等待当前视角收敛和GPU fence，512²，无阴影/AO/SSR/GI，固定SSE=4。近/远只将相机距离扩大5倍；所有对应阈值对照的实际选中三角形相同。

| 真实组件 | 近景0.5覆盖像素 | 远景0.5覆盖像素 | 远景0.25覆盖像素 | 远景选中三角形 |
|---|---:|---:|---:|---:|
| pine_twig | 13,931 | 299 | 615 | 1,356 |
| fir_twig | 14,431 | 204 | 521 | 269 |
| moss_01 | 27,639 | 481 | 1,354 | 472 |
| fern_02 | 19,281 | 825 | 1,042 | 78 |

像素数是该固定投影和遮罩下的非黑覆盖，不是全林覆盖率或性能提升。松枝和苔藓近远几何完全相同；松枝裁剪后/不裁剪控制的覆盖比由近景85.0%降为远景41.8%，苔藓由57.9%降为25.1%。冷杉远景539→269面的LOD确实发生，但三个对应远景阈值控制都为269面，因此候选之间差异不能归因于LOD。平坦法线的覆盖几乎不变，近景原色图有绿色针叶；问题不是仅仅normal错误或未导出。没有用较大SSE、减实例、恢复阴影或其它效果补画面。

**源码事实与边界。** 六个自定义植被图都使用固定MASK/0.5；现有Compiler只在Standard `texture_albedo`且显式 `eengineFoliage.preserveCoverage` 时设置相应Image coverage profile，当前森林这些自定义图不满足该条件。此前直接读各图遮罩的mip统计并不等同于实际几何UV上的覆盖；本次实际Raster控制补上了这项证据。确认的主因素是固定阈值与细叶片过滤/亚像素采样共同造成的可见覆盖损失，仍不能把所有松针缺失都归为某一个粗mip。现有Standard mean-alpha/hashed认证没有放松。

**完整场景候选。[已验证]** 当时的多模式 `validate-showcase.mjs --still --diagnostic-foliage-cutoff` 仅在诊断页面将六个植被材质cutoff改为0.25，保持原Release、SSE、相机、光照、分辨率、全部放置不变，等待 `view-settled` 后截图。该脚本版本已本地归档，当前同名入口只做正式基础光照截图，不再提供这些参数。树冠与地被明显恢复，但近景边缘也变厚，仍有细针锯齿和偏暗，**未选为正式发布规格**。固定源glTF SHA仍为 `8df5cbce53112182c35f4dac27da5c9ac4d7220b2ae5b7a4957189585dfc42e0`，没有整林Cook。下一项正式修正应按实际覆盖表达式与UV语义制定每材质mip/裁剪规格，检查近景边缘、远景覆盖与运动；不能把全局降低阈值或禁用裁剪当最终修复。

原始输出位于 `.local/pine-forest/foliage-diagnostic-v1/`、`foliage-diagnostic-threshold-v2/`；`comparison.json`逐项校验对应三角形和收敛状态；对比图是远景中心128²像素等比例3倍nearest放大，未更改相机。`showcase-foliage-cutoff-candidate-v1/`保留完整场景截图与原始报告；候选v1因带query的HTML路由未匹配而未运行，保留其日志，实际有效候选为v2。两批有效局部画面无GPU错误。渲染使用仓库既有算法和固定图像kernel，不新增来源adoption或Runtime材质分支。

## 14. 提交整理与可重复 Cook 交接（2026-11-15）

**[已验证] 当前交付账本**：[delivery-summary.json](../../tools/pine-forest-pipeline/results-2026-11-15/delivery-summary.json)。重新计算全部90项实际Cook输入的SHA与字节，对照冻结封存均一致；未重新导出或Cook。`cook-input.json` 的 `nextCook.executed:false` 是封存当时的历史状态，保留原记录；后续成功结果以本节及§13为准。

源目录 `D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2/` 的实际依赖共966,637,136B（921.857MiB），整个目录含审计sidecar共1,182,028,557B。142个发布源对象条目由131个散布根原型与11个普通对象组成；进一步拆成177个共享Mesh、194个材质Primitive，最终按域intern得到186个唯一几何资产。它们分别是不同层次的计数，不能互换。逻辑展开面数不等于每帧光栅面数。

**提交范围。** 保留正式转换管线、必要历史依据、当前植被最小复现、直接相关测试与完整示例。[工具说明](../../tools/pine-forest-pipeline/README.md)列出保留入口。未采用的树冠/纹理候选、Rust thinning实验、单次VSM排障入口和旧多模式截图器移至 `.local/pine-forest/precommit-archive-2026-11-15/`，索引记录原路径与SHA；VSM临时扩容恢复为提交前基线。日志、截图、模型、纹理和Cook包留在本地及外部数据目录，不进入Git。无关的Sponza准备改动和已有根目录日志/后台脚本保留在工作区，不混入提交。

**[已验证] 整理后的闭合检查。** 新鲜 `build:test`、`build:pine-forest` 通过；Image preparation三项语义/生命周期检查通过。收敛后的固定机位截图器在完整2,069,874条放置、1920×1080、SSE4、无阴影/AO/SSR/GI条件下运行通过，第224帧截图，`view-settled`、几何与纹理目标已到、无页面错误；实际查看截图仍有针叶覆盖与地被稀疏问题，因此 `visualAccepted:false`。本次没有重复树皮/松针旧检查，没有运行带阴影全林或正式帧时资格测试。图像加载把容量背压等待与已准入I/O的30秒超时分开，原取消语义保留；既有三项测试不单独证明超过30秒等待的计时边界。

**后续使用。** `npm --prefix examples run demo:pine-forest` 直接读取已发布目录 `.local/assets/pine-forest/`，无需Cook。需要重新Cook时可直接用冻结glTF及其全部相对依赖，不需要Blender重导出；设置 `PINE_FOREST_COOK_DIR` 为新输出目录，再执行 `cook:pine-forest` 与 `prepare:pine-forest`，命令见[示例说明](../../examples/integrated/pine-forest/README.md)。当前植被0.25阈值仍只是候选；正式修正覆盖规格时，先版本化源与受影响产品再重新发布，不能把当前Release称作修正完成。

## 15. 首轮远程 B++ 合入与现有森林包验证（2026-11-16，历史快照）

本节记录 `5fda6731` 对应实现与测量；其 Recipe／Reference／Receiver 描述不再代表当前生产架构。当前架构按下节远程恢复结果为准，原始验证不追认为恢复后新鲜画面或成本证据。

**[已验证] 范围与架构复核。** 独立分支 `codex/integrate-pine-20261116`、工作区 `D:/shu/engine-integration-pine-20261116/`，合并本地 `24c68c55` 与固定远程 `e48c812f`；原工作区四项未提交修改不动。四处文本冲突按语义合并：Loader同时保留活动放置容量与Range并发；FrameProgram两个测试分别保留；oracle按名称去重并保留两边；porting来源及历史实验记录并存。自动合并回查确认保留图片准入后超时、共享几何proof快照、VT六资源边界；本地Canonical透光/显式参数、RGB coverage依赖、GpuScene连续patch与离线磁盘编排继续有效。远程Recipe、Seed、Receiver ABI2及全部直接消费者同一生产实现，不恢复旧owner，不实施尚未落地的新Q1、代理GI或indexed startup。

**[已验证] 正式源和包复用。** 未打开Blender、未导出、未运行Cook或repack；使用原 `862b92c3189db3fcddf17945fa5872fd509352d2860709e06ccdcec6755fcd30` Release，源6569461面、逻辑4894771306面、32Cell、2069874运行时放置完整。首次挂接和resume均为完整prepare屏障；显式Reference、SSE4、原相机、1920×1080 DPR1、无水，VSM/AO/SSR/GI/Bloom/FSR/jitter全部关闭。远程统一45度默认FOV未覆盖Blender参考相机。完整记录为[integration-summary.json](../../tools/pine-forest-pipeline/results-2026-11-16/integration-summary.json)。

**[已验证] 集中检查。** 新鲜build:test、engine与Pine专用typecheck、最终Showcase生产构建通过（保留已有大chunk提示）。9个直接相关合同文件70项通过，覆盖Recipe/publication、材质roundtrip、实例容量、Image准备、FrameProgram、motion/proof与startup取消。合并后真实源30材质经当前Canonical→Surface选择→lowerNativeMaterial再次清点：30Lit、6MASK、27非中性Normal、6透光输出，Low资格0；当前Reference正确，不能宣传B++已减少森林PBR样本。

**[已验证] 串行真实GPU。** 既有三原型局部Release不重Cook，新增显式无阴影oracle入口，Reference下fir/tree_roots/pine_bark近景/掠射/逆光9张图通过，无GPU或页面错误；fir逆光9332非黑像素只证明真实产品响应，不是整树艺术质量。真实松针4096原texel数值检查最大误差4.8176e-8、Alpha误差0、负控制0.212766；新Surface前端24case/4320scalar最大误差0，窄GI864scalar一致。没有启动带阴影整林，旧有带阴影oracle未重复执行。

**[已验证] 完整场景与生命周期。** 首次完整森林第177帧保存稳定画面，`view-settled`、`texturesFull/geometryTarget=true`、bootstrapShading=false、194/194模型、2069874条放置，无页面/GPU终端错误；之后重挂最终第214帧再次达到相同完整目标。最终close后Geometry budget的allocated/metadata/total bytes和两类allocation count均0。生命周期中保留8条ERR_ABORTED网络记录（主动detach取消仍在途读取），Worker无failure、重挂最终收敛，不能笼统称所有网络请求从未中止。

**失败与修正。** 第一次运行初次收敛通过，但原resume只attach后立即render，进入新自动渐进发布，多个publication epoch反复重建，300000ms内未完成重挂收敛。没有延长timeout/减少实例/放宽收敛条件，原件 `full-forest-v1/result.json`保留。修正Pine resume在paused状态先等待完整 `renderer.prepare(scene)`，与首次进入一致；补检查全部放置。只重跑受影响生命周期：`--lifecycle --lifecycle-only`在首张真实场景帧后detach，再完整重挂、等待收敛、截图和最终close；复用首次稳定图，不重复初次细化验收。`lifecycle-v2/result.json`通过，不把首次失败覆盖为通过。

**成本与画面边界。** 新Frame实例288→336B实现在同一ViewGeometry owner；本次稳定ViewGeometry buffer745318440→844684056B，增99365616B（94.76MiB），未放大原预算。已登记总allocated约2442721508→2574733684B，含新方向光全率RGBA32F等，不是驱动显存或系统RSS。首次完整画面约173.54s、页面收敛时刻301.69s；旧截图约126.39/222.62s。本次首轮启动与CPU构建检查重叠、非控制性能配对，不能宣称启动加速或作净退化归因。SSSR关闭不分配新Receiver；Sun虽无阴影仍是实际光照consumer。

实际查看首次与重挂PNG均保原构图、树干/岩石/地形细节；与旧固定机位PNG描述性对比，98.515%像素逐值一致、99.997%像素RGB差≤2/255，平均绝对8bit差0.005419（最大孤立差93）。此处没有放宽数学阈值或仅靠单图授予艺术质量；只支持合并前后基线基本保持。原树冠偏黑/针叶覆盖稀疏和地被问题仍在，cutoff0.25未采用，完整森林艺术验收仍未通过。未测正式FPS、整林device-loss、全效果或新Q1质量，不升级相应资格。

**当前关闭边界。** 独立集成分支的无高级效果完整实例、真实材质链和释放/重挂检查通过。原master及其dirty文件保持原样，结果先交用户审阅；不自动切主分支或推送。原始日志、PNG、九张材质图及SHA绑定在集成工作区 `.local/pine-integration/`，仅小摘要进入Git。


## 16. 跟随远程稳定生产链恢复并合回主分支（2026-11-16）

**[已验证：源码核对]** 远程 `ab8350a9` 撤回 B++ 生产 Recipe／LowColor／Resolve／独立 Seed／全像素映射，并恢复稳定 NativeSurface 与直接像素 SSSR。此次以该提交为生产依据，未恢复这些已删除实现；保留 Loader 容量与 Range 并发、图片准入后计时、GpuScene patch、材质透光与参数、共享几何 proof、VT 六资源边界等森林必要修正。冲突来源账本保留森林条目、移除已删除 Recipe 的 current 文件引用；registry 保留四个森林入口，同时遵循远程移除研究 bpp-gi-query 默认入口。

**[已验证：逻辑衔接]** 森林主入口和真实产品材质 oracle 移除已删除的 `materialQuality: Reference` 配置与查询，固定截图检查同步删除该断言；不引入兼容层。Bootstrap 检查、首次／重挂完整 prepare、全部放置检查、关闭阴影和高级效果均保留。上一节小摘要及原始日志保持历史原件，不改写其版本归属。

**验证边界。** 本轮新鲜 `build:test`、Pine 专用 typecheck、Showcase 生产构建通过；10 个直接相关合同文件 79 项通过（含稳定 SSSR、Native bins、材质、实例容量、VT、图片准备与 startup 生命周期）。静态核对确认相对远程 production 差异仍仅为既有 8 个森林修正文件，未带回 B++ 生产实现；registry 名称唯一、源码入口存在。不重复完整森林运行、GPU 截图或 Cook。上一轮完整实例与生命周期结果仅属于上一轮 revision；远程自带的恢复 GPU 结果也不冒称本轮森林新鲜画质验证。合并回本地 master，保留原工作区四项未提交文件；未推送远程。


### 16.1 主工作区 gallery dev 启动依赖修正

**[已验证] 原失败与原因。** 合回 master 后用户直接 `yarn dev` 在配置打包阶段失败：`offline-release-verifier.mjs` 静态引用了原工作区尚不存在的 `.test-dist/assets/ReleaseStartup.js`。此前独立树编译、森林单独构建和合同检查均已通过，但未覆盖主工作区普通 gallery dev 的启动依赖，不能把之前的验证表述为这个入口也已通过。

**修正。** 四个资产插件（共享 localCookedAssets、Pine、Zorah、Sky）将离线 verifier/planner 的导入移动到实际静态发布 hook，并通过源文件 URL 加载，避免 Vite 配置打包阶段提前解析工具链。dev 只挂载现有已发布资产；static build 仍调用原完整校验器、验证全部文件及发布身份，未跳过认证或添加 fallback。

**闭合。** 修正后、尚未生成主工作区缺失的 ReleaseStartup.js 前，实际从 `D:/shu/engine/examples` 运行 `yarn dev` 成功（Vite ready 634ms）；首页、森林和 hello-cube HTML、森林 main.ts 与 Release JSON 均 HTTP 200，未进行 GPU 渲染。新增 config bundle 回归显式拒绝 `.test-dist` 依赖，并检查资产插件仍接入且离线 planner/verifier 未进入配置 bundle。随后为静态发布测试刷新 build:test；配置回归与既有资产范围/HEAD/缺失包/完整认证发布共5项通过，Pine typecheck通过。未整林Cook、未重新跑完整森林截图；原四项无关dirty文件未纳入修复。


## 17. 低帧率、启动与逐帧路径诊断（2026-11-16，仅分析）

### 17.1 实测范围与结论

**[已验证]** 用户截图约3.6FPS；本轮对 `90b19b3c` 主工作区的5173 gallery dev、同一默认林间小径、1920×1080 DPR1、SSE4、无水／无阴影／无AO／无SSR／无GI／无Bloom／无FSR／无jitter复现。Chrome157.0.8103.51，真实NVIDIA Turing适配器，独立无扩展headless会话；保留全部2069874运行时放置、32Cell、194Model、原Release。未修改production代码、未导出／Cook／repack。Windows其它工作负载未控制，不作正式release benchmark或前后revision退化比例。原始证据在 `.local/pine-forest/perf-audit-2026-11-16/`；[小型计时与SHA摘要](../../tools/pine-forest-pipeline/results-2026-11-16/runtime-performance-audit.json)。诊断脚本在同目录外侧 `.mjs`，仅本地保存。

| 指标 | 本轮实测 | 含义与边界 |
|---|---:|---|
| 全目录attach | 4010.615ms | CPU成员挂接，不含后续模型/材质/GPU准备 |
| ready首帧 | 291246.070ms | 页面启动观测，非冷磁盘基准；初始化尚无完整分阶段CPU/GPU拆账 |
| view-settled | 427703.820ms | 纹理与几何目标均到达；不表示CPU可选容量证明已完成 |
| 首帧读取 | 261184051B | 累计应用资产观测，不是全Release体积 |
| 收敛读取 | 368045515B／3159 ranges | 约351.0MiB；不是750.33MiB完整Release全部下载 |
| 收敛后、诊断off | 20帧／11143.78ms，1.7947FPS | 独立样本，未运行CPU Profiler或GPU逐pass计时 |
| off实际提交调用CPU时间 | mean376.424ms，P50 272.27ms，P95 865.94ms | render同步调用时间；不把未提交的0.005ms调用混进平均值 |
| off相邻提交间隔 | mean553.739ms | 19个间隔；不等同单一GPU耗时 |
| GPU command span | 12帧mean182.857ms，P50 182.352ms，P95 186.135ms | 每帧scope227完整可用；含命令跨度，不是芯片利用率 |
| 全GPU细分计时 | 12/12不完整 | `span-capacity-exceeded`；不能用被截断的子pass和伪造完整归因 |
| 收敛后GPU登记资源 | 1952132941B | 约1.82GiB逻辑登记；不等于驱动显存，Chrome HUD的0.8MB不能代替此项 |

采样前后资产观测字节保持368045515，最终pending=0、inFlightBytes=0；因此该段持续低帧率不能归因于后台尚未读完。细化期间scheduler读取P50约3.97s／P95约9.96s，包含浏览器排队、主线程阻塞、认证与后续调度，不能把它全部记为机械盘物理服务时间。用户截图D盘79%活动是真实线索，但不是稳态唯一瓶颈。无GPU/page错误。诊断后已关闭独立浏览器，未改动用户其它标签页。

### 17.2 CPU关键路径

**[已验证：CPU采样＋源码]** 收敛后一次约14.166s的CPU采样（请求12s，事件循环阻塞使结束变晚）中，自身采样时间：geometryTraversalPlan2984.45ms，configureTraversal1561.652ms，GC2263.253ms，idle4570.761ms；其余包括program/native活动。该数据来自独立采样窗口，不能与20帧off窗口逐帧相加。CDP的JSHeapUsed采样前后约2.388→3.246GB，是两个时刻快照，不证明内存泄漏。

源码定位：[configureTraversal](../../engine/src/render/ViewGeometryExecution.ts)、[geometryTraversalPlan](../../engine/src/render/GeometryTraversalPlan.ts)、[GeometryTraversalFrustum](../../engine/src/render/GeometryTraversalFrustum.ts)。`#planInputs`逐活跃组件实例建立。每次begin先全量检查bounds revision；稳定视角仍以16384节点预算推进可选proof，获得新proof就标changed，随后对完整实例集合重建plan。plan使用动态number[]累计seeds，再Uint32Array.from；configureTraversal还全量检查frontier／更新revision并上传seeds。它们按实例规模工作，不能因为原型几何只有656万面就视为便宜。

**[源码推断]** 有限proof预算限制了本帧证明节点数，却没有限制后续全表重建和临时数组的成本；这与CPU采样、GC以及长render调用吻合。可选proof尚在逐帧细化时，`view-settled`仍可为true，因为后者认证的是资产细化目标。相机／mutation变化会重新启动相应证明。需要修正该owner的增量工作和完整计划发布，不能仅把它搬到worker、增加缓存层或提高SSE掩盖问题。未在本轮实施候选，因此没有“已提速”结论。

**排除／限定。** 采样12帧FrameGraph cacheHit=1、cacheMiss=0，Scene prepare均值0.054ms、View prepare同步段0.253ms，主要CPU成本在Execute／PackedVisibility编码内部。不是每帧重新加载整套材质或FrameGraph编译。源码使用通用ExampleFramePacing interactive，无3FPS上限；admission因2个in-flight帧观察到gpu-completion deferral，属于背压，不应直接删除fence或增加in-flight掩盖。

### 17.3 GPU成本与实例颗粒度

**[已验证]** 全计时记录第一帧出现14次Geometry/first traversal、160次packet arguments、159次indexed raster及173次batch control（包括可用及dropped占位，不能把这些当GPU完整耗时）。它们是逻辑pass occurrence，不等于三角形或draw数量。[selectBatches](../../engine/src/render/ViewGeometryExecution.ts)根据CPU给出的保守batch.upperBound与packet容量生成window；每个window重复准备packet并遍历raster routes。运行时预算保持64MiB packet，未扩大。完整native surface指标21条programRoutes／21次dispatch，没有207万次材质draw的证据。

**[源码推断]** 窗口数按保守上界决定，即使实际可见输出较少也会留下控制和零／小工作命令；过细实例颗粒度放大CPU计划、GPU traversal和window调度。需要完整的选择／packet／MASK raster／NativeSurface阶段计时才可确定183ms中各自占比；当前细分采样容量不足，不声称全由alpha overdraw或NativeSurface导致。已采到的frozen instances平均约4.31ms，虽有固定成本，不能作为183ms全部解释。

[view_geometry_instances](../../engine/src/shaders/view_geometry_instances.ts)对每个活跃实例读取源记录、写入336B FrameInstance；2069874实例按大小算约695477664B输出，加176B源记录约364297824B输入，约1.06GB基础读写／View／帧，未含缓存、其它consumer或实际事务放大。这是记录布局推算，非实测显存带宽。原共享几何降低了源和Cook包，却同时生成大量独立组件实例；源三角形、实例元数据、每帧遍历与实际shading成本是不同维度。

**[已验证：源账本]** 585棵大型树、2338棵sapling；外部散布根881649，其中苔藓653902、ground cover156104。组件展开2068190、Primitive/域发布后2069874；不是207万棵树。对比本地Zorah metadata：16988原节点／19144 primitive placements、16.27亿唯一源面；本森林只有6569461唯一源面却有约108倍primitive placement数量。层次不同的节点不混比，不能据此直接断言哪个FPS更高。

### 17.4 与其它示例的加载差别

| 示例 | 成员入口 | 出首帧前的准备 | 主要差异 |
|---|---|---|---|
| Pine Forest | source.attach全部32Cell | 显式await renderer.prepare(scene)，完整模型／材质／管线准备后启动RAF | 首屏负担大；仍由真实帧feedback逐步加载目标VG／VT，不表示已下载全包；手动重挂保留完整屏障 |
| Sponza／Bistro／Dungeon | loadCookedScene→renderer.attachAssetRelease→attachForRendering | 普通render-driven模型分批、bootstrap/full升级；是否利用startup index取决于调用camera与包本身 | 不保证每个场景都有空间索引；Sponza当前调用未传camera，不能称已经按首屏裁掉全部目录 |
| Zorah | 同样source.attach完整轻量目录 | attach后启动RAF，普通render驱动后续准备 | 与Pine同为完整目录，但没有Pine这一处首帧前显式全场prepare；placement数量差异大 |
| modules/forest | 用户选择单树GLB，10×10000 InstanceSet | 单原型重复实例压力示例 | 是另一个10万实例模块，不能与完整Pine发布混为同一负载 |

Pine的32Cell是发布和成员组织，本轮全激活；不是自动距离卸载系统。其它示例也复用同一AssetRelease、Model Residency、Geometry、Image/VT与FrameCoordinator，没有森林独立渲染器。读取来自D盘本地shards，由Vite Range服务、逐文件realpath/stat/readstream及no-store应答提供；机械盘小范围读取、dev源码转换会影响启动，但稳态没新读时不能解释全部慢帧。没有证据建议重新Cook或换KTX2解决主线程规划。

### 17.5 分优先级的修正建议（未实施）

1. **先闭合现有ViewGeometryExecution／GeometryTraversalPlan成本。** 以当前proof、Exact Query、完整实例和SSE4语义为约束，将revision检查、proof推进、seeds／bounds／batch的更新做成有界增量；新plan完整后才替换消费者，不能跳必需工作或保留新旧长期双owner。对不变部分复用原有数据存储，避免每帧完整number[]→typed array和全表写入。用相同资产、相机、全部放置对照CPU profile、GC、pass/window、GPU span与画面；无收益不保留新机制。
2. **补齐受控GPU归因，再处理window／packet成本。** 使用只采必要scope的profile绕过当前计时容量不足；先分清选择、参数／index输出、MASK raster和Surface。不要单纯放大队列或恢复阴影去补视觉。可复用现有计时owner，不增GPU→CPU→GPU可见控制。
3. **统一森林首帧接线。** 在保留完整最终布局和已修复重挂生命周期前提下，评估复用既有render-driven/受认证startup入口，分离首帧与目标细化；不能直接移除prepare就宣称重挂正确。本项解决启动体验，不自动解决前两项稳态成本。
4. **最后才评估资产实例颗粒度。** 逐原型比较整树／分枝组件、苔藓地被小patch，保留所有散布变换和覆盖，不删除实例营造性能。将“降低几何重复”与“降低实例/每帧控制税”同时计入；需要重新发布的改变先做代表性局部验证，不整林盲目重Cook。

CPU15%并不说明没有CPU瓶颈：11700有16逻辑线程，单JS主线程约占总量6.25%；Worker、Chrome GPU和其它线程可使总数约15%，同时主线程仍连续阻塞。GPU总图亦不能代替WebGPU实际队列时间，间歇供给和不同引擎的图表口径会使总体占用低；本轮183ms命令跨度已证明GPU端也不便宜。此轮停在分析边界，不实施优化，不宣称已修复低FPS。


<a id="pine-traversal-plan-pages"></a>

## 18. 遍历计划分块更新与临时分配闭合（2026-11-16）

### 18.1 实施边界与来源

**[已验证]** 用户授权修复计划反复全量重建和GC，保持全部实例、画质、SSE与原Cook包。生产改动仅在 `GeometryTraversalPlan.ts`、新增 `GeometryTraversalPlanPages.ts` 和现有 `ViewGeometryExecution.ts`，不修改WGSL、Importer、Cooker、Query、SSE、纹理规格或场景布局。独立算法来源为当前仓库 `90b19b3c` 的完整 `geometryTraversalPlan`／`GeometryTraversalCertificateBuilder`，继续直接复用其全部DAG完整性、队列容量、根需求、溢出与保守proof语义；本地仅改变CPU存储、失效粒度和上传布局，没有新算法移植或外部adoption声明。

### 18.2 最终实现与Cost Card

[GeometryTraversalPlanPages](../../engine/src/render/GeometryTraversalPlanPages.ts)是View内部的唯一计划存储。每65536个输入一页，只在实例间分隔，不拆一个实例的互补DAG证明。当前森林32页。既有planner对脏页完整执行，未触及页继续复用；按共享bounds建立页订阅和版本检查，消除按207万行重复检查同一Product。页合并时检查全局u32计数与原队列上界，显式first/count排除保留槽中的空隙；相邻页只有seed连续且总容量满足时合并边界batch。

seeds由每页复用的typed-array写入器直接生成，删除动态number[]→Uint32Array.from的大型中间体。GPU seeds只上传脏页；某页最大范围增长导致全局offset迁移时，重新上传所有页，并更新frontierWord及批次设置。绑定／资源增长仍由原View owner在命令retirement边界处理，没有新submit、GPU→CPU→GPU控制或长期双实现。公共geometryTraversalPlan的默认调用仍是独立结果，production页显式拥有workspace。

proof阶段保留原节点预算、局部证明、保守误差与GPU实际可见性判断。只当proof值改变有效队列信用时才保存新Map快照、标记脏页；与基础bounds一致的证明或逐值相同的结果不创建新的长期状态。另将单帧访问实例数限制为16384，避免大量已证空实例绕过节点预算形成无界CPU扫描；只影响可选容量收紧进度，不跳过GPU实例、根种子、需求或实际细节。视角／投影／仿射／readiness变化仍失效相应完整计划；aborted命令沿既有certificateRevision=-1重新失效，不能把旧视角零信用带到重试。

| 成本维度 | 理想／预期／最坏与实际结果 |
|---|---|
| 无变化帧 | O(unique bounds + plan pages)，不再O(全部实例)反复检查与生成；无需大型临时typed array |
| 稳定视角proof推进 | 连续≤16384实例，通常最多影响2个65536实例页；原全207万输入重建变为≤131072行的页内重建，实际不变proof还可不触发 |
| 失效最坏情况 | 相机切换／广泛readiness变化仍可全页重建，完整保守信用必须恢复；本轮不承诺移动时CPU尖峰已全部解决 |
| CPU存储 | 每页typed buffer几何增长，约小于2倍该页峰值seed words（最小256words）；32页描述和少量bounds订阅，替代每帧巨型number[]和typed copy |
| GPU存储 | 沿用原seeds／frontier／settings owner；按各页最大seed槽保留空隙。全场实测登记总量1952132941→1952139421B，增6480B；不是驱动显存 |
| GPU命令 | 分页可能增加边界batch；相邻可合并时合并，不放大64MiB packet预算。对应采样首帧traversal14→20、packet160→156、raster159→155，不能仅看某一项声称GPU提速 |
| 收益0/50/100% | 0%有效proof变化时无页更新；少量变化只付脏页和小规模汇总；100%页失效保留全量正确路径。稳定小场景仅一个页；理想路径无额外全表税 |

### 18.3 对照结果

**[已验证]** 原始基线来自§17同一天同机器、Chrome157、5173 dev、同一dense-forest、1920×1080 DPR1、原Release、同一off/full采样序列。复用既有基线，不改写原始失败或数据；Windows其它负载未控制，不当正式多轮release资格或通用性能承诺。修正后再次完整加载，维持2069874实例、194Model、32Cell、SSE4及全部既定关闭效果；源资产没有重新导出／Cook／repack。[前后摘要及源码／原件SHA](../../tools/pine-forest-pipeline/results-2026-11-16/traversal-plan-comparison.json)。

| 同机位指标 | 修正前 | 修正后 | 解释 |
|---|---:|---:|---|
| 诊断off，20提交帧FPS | 1.7947 | 4.7511 | 本次观察约2.65倍，非硬件普遍承诺 |
| 提交帧CPU render均值 | 376.424ms | 27.7885ms | 同类调用，下降约92.6% |
| 提交帧CPU render P95 | 865.94ms | 33.965ms | 未提交的快速调用不混入平均 |
| full模式scope227，12帧GPU跨度均值 | 182.857ms | 179.715ms | 基本保持，未把小差异宣称GPU优化 |
| CPU profile长度 | 14.166s | 14.653s | 请求12s，事件循环等待使结束变晚，两个独立窗口 |
| GC自身采样 | 2263.253ms／15.98% | 40.716ms／0.278% | 按各自窗口归一化；没有宣称GC为0 |
| planner自身采样 | 2984.45ms | 212.344ms | 修正后期间实际运行帧更多，仍明显降低 |
| configureTraversal自身采样 | 1561.652ms | 17.074ms | 新页update另约55.624ms，不隐去新owner成本 |

两轮full计时都受大量Pass的span容量限制，不能据此给完整GPU阶段占比。修正后额外只采scope227，12/12完整，均值166.659ms；它的instrumentation不同，不与原full182.857直接配成提速百分比。原逐pass容量失败保留，本轮没有为了仪表通过而放大计时预算或删Pass。稳定GPU仍约180ms，是剩余主要上限；此轮不启动window／packet或着色优化。

**[已验证：画面]** 查看前后相同固定机位原始PNG，构图、树木／地被布局、材质与曝光保持。像素逐值相同99.9735%，所有RGB差≤2/255的像素占99.9968%，平均8bit绝对差0.0005335，存在25个差>8的离散边缘像素（最大93），不称逐bit完全一致。切换树皮近景第280帧、返回dense-forest第301帧，均实际推进帧并达到view-settled；返回画面相对修正后基线99.9918%像素逐值一致。未以单一图像数值取代人工观察，也未修复／授予原有针叶偏暗稀疏的艺术质量。

### 18.4 正确性与生命周期闭合

新鲜engine typecheck、build:test、Pine typecheck与生产构建通过（已有大chunk警告保留）。13项定向合同覆盖页内增量／未改页身份复用、原plan完整seed等价、frustum／SSE／近面与位移保护、readiness撤回与重入、空世界、workspace隔离、存储增长迁移、holes排除，以及超队列深树空间叶独立枚举无丢失／重复。

初版迁移测试错误地假设retire根页会消失seed，实际根需求seed必须保留，断言原失败保存在 `.local/pine-forest/plan-pages-layout-contracts.log`；修正测试夹具，显式模拟零队列范围以覆盖迁移／holes，未改变生产根需求语义或放松断言。最终13项通过记录 `plan-pages-final-contracts-v2.log`。没有重复未受影响的树皮／材质旧检查。

完整森林GPU无page／GPU错误、纹理／几何目标到达；切换机位并返回仍2069874放置。最终close后Geometry allocated／metadata／total与allocation count均0。原源与Release未变；未运行全效果、整林强制abort／device-loss或正式多轮性能资格。此模块关闭于CPU计划与GC修正，下一边界是GPU几何／packet／MASK／Surface归因和成本处理，不自动跨入。

<a id="pine-gpu-packet-cost"></a>

## 19. GPU几何路径归因与实际工作量循环（2026-11-16）

### 19.1 测量口径纠正

**[已验证]** `view-settled`只表明资产目标到达，不表示CPU可选容量证明完成。继续等待 `ViewGeometryExecution.#certificateRefinement === #planInputs.length`，未优化代码的同机位稳态为GPU command span约124–125ms、CPU提交调用约5–6ms、诊断off约8.1FPS。此前约180ms仍有容量证明推进，不得把自然收敛当成后续GPU优化收益。本轮同样保留全部2069874实例、dense-forest、1920×1080 DPR1、SSE4和原Release，既定昂贵效果全部关闭。

**[已验证]** 本帧工作完成头为1679538个selected cluster、128986231个emitted triangle、174139107个selected vertex。最后一项是所选cluster顶点数累加，不能当硬件vertex shader invocation数。原资产唯一源面6569461与本帧实例化后的工作量是不同指标。稳定前的单scope采样仍可能超过384 interval预算；旧失败保留，只采到的部分不称完整阶段耗时。稳定后按occurrence区间分开采集，确保不增大预算。

**[已验证]** `examples/shared/performance-capture.ts`残留旧Cloud编号，把248/249/255的几何耗时误标为Cloud；实际NativeScopeCatalog及生产调用没有编号冲突。本轮纠正到真实Cloud 288–295范围，原始失败JSON不改写。不会据此宣称关闭云能解决这部分几何成本。

### 19.2 已否决的索引预留候选

**[已验证：候选撤出]** 曾直接复用仓库 `39a51597` 的 `viewGeometryPacketWgsl::count_packet_bins` 完整64-ref tile分组、leader检测与bin计数，在同一计数阶段为每个ref保存精确bin内triangle offset，prefix后原emit读取既有分配；删除emit逐cluster对bin计数和全局triangle总数的两次原子加。原五个阶段、两种topology profile、mirror、primitive identity、generation／非法拓扑拒绝和完整零间接参数均保留。稳定完整森林只观察到packet约33.726→32.983ms、command span约124.942→121.337ms，未达到值得留下额外scratch／同步的收益；GPU span的小幅变化也包含其它阶段变化。已完整撤回ABI、View与packet WGSL的候选改动，生产不保留A/B开关、预留表或双实现。本地候选及全部原始记录保存在 `.local/pine-forest/packet-reservation-rejected/` 与 `gpu-packet-stable-ab/`。

| 成本 | 候选变化／边界 |
|---|---|
| GPU bytes | control尾部4B/ref，森林32768-ref packet增加131072B；不增加索引payload／packet refs，不挤占原64MiB payload预算；沿原View owner预算、容量检查和退休 |
| 访问 | 每个有效ref多一次4B顺序预留写与一次4B读；删除emit两次热点全局atomic；header/bin仍每packet完整清零，预留尾部仅有效ref覆盖，空／失败packet不读旧尾部 |
| shared／ALU | count增加两组64×u32共享数组、一次workgroup barrier和局部offset写；原leader／同bin循环复用；emit不新增dispatch或barrier |
| 原子竞争 | 理想同bin每64ref只留一次计数预留；50%同bin或多bin按实际不同bin数预留；最高熵64bin时仍可能每ref一次计数原子，但不再有emit的两次；不能仅据原子条数承诺提速 |
| 0／50／100%收益 | 零triangle的packet不执行count/emit，保留prepare零参；小／高熵tile可能不能摊平新增shared同步；大而同bin场景预期有收益。最终仅以稳定全场配对＋真实GPU输出裁决，收益不足则撤出 |
| 语义 | 预留offset无重叠／无洞；prefix给出完整范围，任一非法拓扑仍使整packet draw归零；Exact／Query、SSE、Alpha和材质均不变 |

真实GPU oracle已覆盖两种profile各6816条原始primitive身份、四bin、128refs跨tile、65/7/0尾部与空包、旧generation拒绝和新selection重试。同步修复旧oracle的dispatch group/48B参数接线与11 storage buffer能力协商；原两次失败保存在本地，未放宽数值断言。撤回候选后同一oracle再次通过，接线及独立身份／reset检查保留。

### 19.3 实际group长度的统一循环边界

**[已验证：保留]** 同一 `39a51597` 的 `viewGeometrySelectionWgsl::select_groups` 是本地完整语义来源。本轮不改64-lane、每组8-lane合作、group／cluster选择、LOD、HZB拒绝与恢复或fail-open算法。原四处循环固定访问每group的128-slot容量；改为使用已验证的真实 `count`，并让keep生成、mask/rank消费、recovered计数与ref输出共享同一 `cluster_count`。inactive／非法group取0，所有workgroup barrier仍由完整workgroup参与；原status错误不能转成成功空包。有效范围以外的shared尾部既不生成也不读取，不需要新增clear或history。

| Cost Card | 本轮变化 |
|---|---|
| bytes／布局 | CPU/GPU新增buffer、texture、共享数组及持久字节均0；12KiB级既有shared工作集与所有ABI不变 |
| 调度 | dispatch／pass／间接参数数量不变；不增加绑定、atomic或barrier，无回读／submit |
| 真实访问 | 四处keep/rank/ref循环由128变为count；合法cluster的几何读取、可见性测试及原子发布原样执行，只删除不存在的尾部槽位访问 |
| 理想／预期／最坏 | 小group删除多数尾部；count=64时删除一半槽位迭代但不是一半总GPU成本；count=128无循环节省，多一个有界select/min；非法count仍status拒绝且不越界 |
| 盈亏 | 不增加内存和长期维护owner，只有固定边界计算；以完整森林实际selection／command span收益裁决，不能以理论循环数宣布FPS提升 |

**[已验证：正确性]** 真实GPU原始源raster覆盖、cluster HZB恢复及单record reject压力三项oracle通过，均四次机位／背面／返回、130完整实例，missing/extra为0、原depth误差≤1e-7。它们直接运行当前生产内核；未缩源输入或放松原断言。更大group容量、完整森林配对及最终生命周期结果另见本节最终闭合。

### 19.4 最终配对、容量与生命周期闭合

**[已验证：本机一次配对系列，非正式多轮资格]** 基线为 `39a51597` 的未优化packet/selection源码，在只读Vite诊断transform中冻结；最终代码只修改selection实际长度循环。两边都等待全部2069874输入的可选证明完成，均42个batch、136个first窗口、272个first+recovery packet/raster、356个control pass。诊断不增加query预算，分段采样所有选中scope无dropped/gap。各阶段是不同的8帧窗口，不当同一帧精确waterfall。

| 同条件稳态指标 | 原代码 | 最终代码 |
|---|---:|---:|
| 诊断off，前后两个64帧合计128帧FPS | 8.0661 | 8.2991 |
| 同128提交帧CPU render均值 | 5.1212ms | 4.2963ms |
| 只采command span，前后两组32帧合计64帧GPU均值 | 124.2880ms | 120.5416ms |
| 同64帧GPU P95 | 127.5843ms | 121.4288ms |
| 首次遍历，8帧均值 | 25.3200ms | 23.8393ms |
| HZB补遍历，8帧均值 | 9.4180ms | 8.6285ms |
| frozen instances，8帧均值 | 4.4675ms | 4.4628ms |
| packet索引生成，8帧均值 | 33.7261ms | 33.3903ms |
| indexed raster，8帧均值 | 36.9883ms | 36.6114ms |

完整GPU均值本次降低3.7464ms（约3.01%），off FPS约提高2.89%。CPU没有新增优化，表中的小幅CPU差异只作为观察记录；Windows其它负载未锁定。**不把原先约180ms到本次约120ms的全部下降归因于代码，不宣称已解决低FPS或达到高帧率目标。** 未开启阴影或其它高级效果，也没有改相机、Alpha、纹理、SSE、实例或Cook包。

最终header除frame generation外逐字段完全相同，尤其selectedClusters=1679538、emittedTriangles=128986231、selectedVertices=174139107；没有漏几何换取收益。画面逐像素一致99.9852%，RGB每通道差≤2的像素99.9973%，22个离散像素最大差>8、最大90/255；人工查看同机位PNG，构图／材质／覆盖保持，不能称bit-exact，也未认证既有针叶偏暗稀疏的艺术质量。

新增独立 `view-geometry-group-extent` oracle，用当前CPU/GPU ABI与17个不同task身份，依次覆盖128→1/7/8/9/31/32/127→非法0/129→1重试；最后一个64-lane workgroup只有一个真实task，必须保留2176条最大容量身份且不能重复发布inactive尾部。全部通过。首版empty shadow binding仅16B触发真实GPU最小528B验证失败，改为直接使用现有 `SHADOW_TILE_DOMAIN_BYTES`，原失败保留。旧 `view-geometry-c` 的冻结历史shader/fixture因FrameInstance ABI漂移在原baseline失败，未为旧ABI加入production bridge；撤回本轮试探修改，新oracle直接接当前owner。

新鲜engine build:test、typecheck与Pine生产build通过，既有大chunk提示保留；5个定向真实GPU oracle通过（源覆盖、cluster恢复、reject压力、group长度、packet身份／reset）。最终完整森林close前无GPU/page错误，近树皮→返回林间机位均2069874实例、真实推进帧并达到view-settled；Geometry allocated／metadata／total与allocation count最终均0。未重复已通过的材质检查、未重新导出或Cook、未运行全效果及整场device-loss资格。

最终源码改动为 `view_geometry_selection.ts`、示例计时旧编号修正、两个定向oracle及registry接线；无新增buffer、cache、renderer owner或Runtime旧链。独立自审核对了全部keep/rank消费者范围、所有barrier参与、非法count/status、rejected mask/fail-open、最大128容量和重试。摘要、原件SHA与限制见 [GPU成本证据](../../tools/pine-forest-pipeline/results-2026-11-16/gpu-geometry-cost.json)。

**剩余主要成本／下一边界。** 原型共享解决源与发布体积，没有自动消除实例展开后的每帧工作；当前871678个group任务、4124813个node访问与1.29亿条实际索引三角形，使选择、索引和光栅均昂贵。索引＋光栅仍约70ms，NativeSurface约8ms（前轮分段样本，非同帧精确合计），不是本场景所有成本的主导。进一步显著提升应先研究保留Exact身份／完整可见性的GPU几何工作削减及微三角形执行效率，再做局部实验；不能继续靠微小原子优化、扩大SSE、减少实例或增加in-flight掩盖。本轮关闭于上述小幅、无新增内存的循环优化与完整归因，尚未声称后续算法已经实现。
