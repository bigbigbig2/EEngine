---
id: eengine-geometry-cook-runtime-reconstruction-2026-11
state: history
verifies:
  files:
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/asset-core/src/geometry/CanonicalGeometry.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/geometry/CookedGeometryDomain.cpp
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/tools/asset-core/include/eengine_asset/GeometryCookRecipe.h
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/offline-geometry-checkpoint.mjs
    - engine/tools/offline-assembly-scheduler.mjs
    - engine/tools/asset-compiler-store.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-package-planner.mjs
    - engine/src/assets/geometry-product
    - engine/src/assets/OegPackV5.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu
    - engine/src/render
    - engine/src/shaders
    - engine/src/material/StandardMaterial.ts
    - examples/integrated/zorah-virtual-geometry
---

# Geometry 统一重构：从源输入到 GPU 消费与退休的详细设计

> 2026-11-07：本文转为历史，保留既有决定、源码时点与实测。未来目标由[虚拟几何新设计](eengine-virtual-geometry-reconstruction-2026-11.md)及[新执行计划](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)完整替代，尤其撤回本文的 40B candidate/final、部分顶点缓存及常规实例 root-overflow 回退。下文的“本轮/当前/最新”均属于原记录，不代表新设计已实施。

## 1. 决定、基线与交付范围

### 2026-11-07 GPU成本审查后的生产切换

本轮用户授权连续完成下列三个闭包，替换全部直接消费者后集中验证。基线为现有11GB包
五机位：建筑7.23FPS，GPU command均值140.625ms，其中绘制pass99.181ms、Product展开
20.503ms、主顶点准备11.147ms。绘制pass包含VS/图元/光栅/深度，不冒称纯光栅单元时间。

1. **驻留几何到绘制描述符**：group展开从已驻留G4一次读取counts、vertex/triangle地址与
   format，直接嵌入唯一MeshletWork，内部ABI由24B升级40B。保留Product/group/meshlet身份；
   不另分配全资产最大meshlet目录，也不在每个角点重复解析asset/page/group header。原包不变。
   main/recovery、MASK、Surface、透明、VSM共用解码入口；exact Query仍保自己的完整源域。
2. **可见性与顶点准备**：group展开增加保守meshlet AABB视锥测试；不以屏幕面积阈值删几何。
   group公用asset/transform共享；输出前缀并行。group申请以atomicAdd ticket和atomicMax
   发布连续成功前缀，取消全局CAS重试；admission证明visible capacity×128不超过u32。溢出
   group及其同实例候选仍全部由root替换，不把ticket未写区间交给consumer。顶点准备先以64线程批量建立实际准备队列，
   只向成功获得clip/triangle配额的meshlet派发128线程变换；直接路径从相同descriptor解码。
   triangle桶从work真实counts读取，与clip命中解耦。保留同帧HZB恢复、缺页粗层和完整root回退。
3. **需求与物理寿命**：场景成员保留Product缓存资格，View demand仅拥有asset pins；最后View
   退出不立即撤销共享Product。缓存受已有metadata/page总账约束；压力淘汰无引用Product；
   场景成员真正退出或device loss仍关闭source、取消任务并在最后fence后退休，不建第二owner。

Cost Card：每份work新增16B，candidate/final两份各按实际认证capacity计账；4M双队列额外
128MiB，不能漏计。新增meshlet bounds读取24B及保守测试；共享加载减少重复目录访问。
准备索引每个可容纳meshlet4B，另一个有界indirect阶段，换掉大量失败WG和原子申请。
收益取决于实际early/cull/cache计数，不承诺FPS。64/128/group16、normal权重和locks本轮
不凭猜测修改；只有独立证据要求recipe改变才在新目录recook同一358M子场景。

来源：沿用固定meshoptimizer MIT内核；NVIDIA Apache-2.0 revision
`20352f04a5bce46938ca63871c1389b0fac921fa`的`traversal_run_groups.comp.glsl`逐cluster
visibility/互补LOD及`render_raster_clusters.mesh.glsl`唯一顶点思想作为参考。40B WGSL工作
描述符、可移植prefix/有限准备队列是本地集成，不冒称mesh shader移植；不移植u64 atomic、
设备地址或persistent polling。software raster草稿不接生产；ErrorClamped已启用，不再列旧缺陷。

本闭包已按上述唯一owner切换并集中验证；实际结果以执行计划最新节为准。建筑同条件
7.23→27.22FPS、GPU command P50 139.94→37.13ms，不代表60FPS或源画质全部达标。
不再把小顶点缓存未命中当冷路径：建筑实测early650443份，仅16143份得到准备配额，
其余始终消费廉价descriptor。新增AABB测试使建筑selected work减少约4.3%、植被约33.9%；
主要收益来自消除每角点目录解释、失败WG和全局CAS竞争，不能全归于剔除。
原三个机位depth/coverage逐像素保持，故本轮没有更改recipe重cook。历史物理页缓存会增加
显存，root pins、work descriptor和growth overlap仍按真实总账处理，不能用分配量宣称利用率。

### 2026-11-07 全链审查纠正：本节优先于下文旧阶段选择

用户授权连续实现三个完整闭包，全部直接消费者接通后集中验证。审查起点为
`04e32ee9018f100df8c7360e13f81e453af5f56f` 加176项已有工作区改动。此前小资产接通与
局部验证只证明对应样本；3.58亿源面新包在807个活动实例配685旧high-water快照处失败，
退出也未闭合，不能继续称全链完成。43m43.58s包含发布/统计/独立验证：LOD准备229.07s、
全部组装464.54s完成；源覆盖ID双射不是独立源glTF数值/画面比较。

统一决定：保留固定原版clod、完整terminal roots、physical/effective区分、互补predicate、
最终cut后遮挡恢复与成功fence后复用；纠正产品与控制边界，不再换简化器或新增软件光栅。

1. **离线与产品闭包**：Native持有拒绝写入/替换的源文件lease；初始SHA256和后续统计检查
   绑定同一lease，恢复另开会话认证。逻辑import索引以真实源闭包/选择/工具/profile为键，
   canonical hash保跨输入去重。Native准入区分当前retained commit、任务增量和输出信用；
   进程历史PeakWorkingSet仅供观察。确定分组依赖提交即可组装，不因无关domain长尾阻塞。
   HDD只有一个顺序物理writer；读取按extent合并，NVMe可显式有限并行。统计消费同一次
   完整发布验证会话，独立verifier仍重读发布物，不保存未经认证的持久通过标签。
2. **持久世界与生命周期闭包**：全场authored identity/transform/bounds属于稳定世界，
   asset metadata/root readiness仅patch绑定与ready字段，不按View demand删除世界成员。
   frame消费者捕获同一instance buffer/active slots/count/high-water、Product/map、material
   incarnation和已提交motion快照；容量内只rebind当前快照，不重建工作资源。撤场先取消
   准备和未提交事务，再drain及等待已提交reader fence；停止RAF也必须能终止等待。
3. **cut与最终消费闭包**：root最低工作量在admission前认证；所有候选失败传播到实例，
   不能归属的错误才升级context。root恢复按group/meshlet分块并行，正常最终cut保持唯一
   VisibilityKey/Depth/material/motion消费者。F=M+R、全部下游容量和重叠峰值统一认证。

**Render/Query产品合同**：同一Product身份下有渲染控制目录、Render payload、exact Query
对应表。渲染读取不强制读取/解码/保留Query页，Query请求独立准入；G的hash、布局、数值、
bounds与refine图检查保留，完整G/Q交叉认证由Query准备与完整verifier完成。旧OEGPACK5/
Query4由同一reader解析成同一内部表示，不保第二条runtime。页位置可读、render-effective、
Query-ready是独立状态，query pin不伪造render依赖就绪。

**覆盖策略**：现有two-sided→boundary-area是显式legacy proxy profile，不能作为通用foliage
语义。保源exact leaf与全部必要locks；覆盖策略、锁或误差若改变，更新真实recipe并recook
相应domain。禁止截terminal roots、提高SSE或缩场景通过容量验收。

**成本卡**：删除无Query消费者时的Q encoded/decoded/derived常驻税，保G检查和少量控制
目录；实例稳定表固定O(I)列存，编辑O(Δ)，模型准备patch受影响引用；root恢复保R上界但
删除每实例长串行循环；正常candidate→final仍约48W B读写。writer会话减少重复扫描，
源lease增加少量句柄与一个有界Native进程；不承诺OS物理I/O或特定FPS/cook时间。

本轮落地的表示与接线补充：

- authored 全目录保持完整；GPU child-asset 行在首次 metadata 可知时建立，此后暂离驻留保留
  同一逻辑/物理 lineage。`GeometryPending` 是显式就绪字段，所有 main/shadow/Query 的
  active predicate 都排除此位；不把其帧率当完整质量达标。未知/未准备的 demand 继续计入
  `pendingModels`，exact Query 的全需求不得借此跳过。
- GPU asset-reference 可回收，不能继续同时当 appearance profile 身份。CPU列单列
  `geometryProfileIndices`（新增4 B/行），按六个属性位组成最多64种持久profile；就绪变化
  和引用复用不强制重建全部材质program。Native material仍按真实材质/属性决定消费。
- `ModelInstance` 和 packed `RenderSource` 均按 primitive 的 geometry scope 请求 roots；同
  Model兄弟asset共享源、Product和material准备，独立保留 asset activation lease。
  一个不可分的巨大 asset 仍需完整 terminal cut；不能声称 geometry scope 等于空间再分片。
- Native源/工具lease与当次release认证lease均由调用栈finally关闭；没有长期服务或持久
  “已验证”免检标签。确定cohort最多64任务/约32 MiB canonical估算，内部按实际domain
  bytes/bounds分组；就绪即可组装，Native进程跨阶段共享commit账本。计算、提交输出和
  设备读者fence属于不同信用。assembly不再累加cook进程历史RSS后截到task上限。
- Geometry构建持有一个跨进程producer租约，内部计算/输出借用有限的复用工作目录；
  不再为每个primitive创建、删除目录和锁。源import索引只发布已由真实LOD action认证的
  事实，不创建无payload事务目录。通用/image action保留各自协调。所有输出drain且
  Store flush完成后才释放producer租约；失败保留本轮诊断工作目录。
  消费已封存extent只完整认证该extent，不强制flush无关的活动batch；待提交extent
  仍必须先封存再消费。此处优化事务颗粒度，不省略SHA256或独立发布验证。
- 普通文件、release locator、Worker和OPFS均支持只取G。OPFS保留同一G/Q envelope，
  render只验证G片段；exact Query读取仍认证Q。已驻留G的Query升级不复制第二份GPU G。
  provider-neutral调度包络仍按可能返回的完整G/Q预留；Worker内部按实际purpose收费。
- root恢复每实例一个64-lane工作组，lane枚举互不重叠的root group，各组一次全局区间
  reserve；不使用subgroup宽度或跨工作组轮询。最终队列及FrameGeometry容量在世界提交
  前预检，正常candidate→final复制仍保留，当前hierarchy全局故障仍需context完整回退。

成本边界：geometry行编辑与贡献引用采用稀疏undo；模型demand集合及低频lease版本核对仍有
与当前模型数相关的CPU工作，不冒称所有冷发布都是O(Δ)。未知child资产首次展开、GPU表
扩容、出现新材质/新profile仍有必要创建工作。固定池与增长重叠都进入真实分配账本。

验证顺序：小模型语义/生命周期与实际渲染→现有11,011,057,413B包运行时→仅cook语义需要
改变时在全新目录重算同一358,189,766源面/2,826,094,368实例展开子场景。完整Zorah、旧包、
旧缓存不动。三个闭包施工期间不逐patch跑benchmark；全部接通后原子切换删除旧依赖并
集中验证。实际状态只在执行计划记录；下文此前阶段结果不追认为本轮通过。

2026-11-06，Asia/Shanghai。本次实际核对 HEAD：`04e32ee9018f100df8c7360e13f81e453af5f56f`，开始时工作区干净。替换本文之前的设计记录过 `57d8543 + dirty`，该记录不再作为当前实现基线。实施时仍须重新检查 HEAD/status，不能覆盖后来出现的改动。

**本文记录目标设计；2026-11-06设计轮仅修改文档，随后用户已授权连续实施。2026-11-07新链与消费者已在未提交工作区切换，实际构建、小资产、失败修复和资格边界以唯一执行计划为准。** 不使用设计 skill，不使用子 agent。`G:/我的云端硬盘/其他模型分析.md` 是已阅读的参考意见，不具有项目规则效力。

决定：**同时替换离线几何构建主链和运行时几何控制主链，保留有价值的格式、库内核、原生光栅与事务退休语义。** 单独修 scheduler、readPages 或 publication 不足以关闭已发现的误差、边界、任意驻留 cut、Query 和失效范围问题。也不重写 meshoptimizer 简化算法，不移植整个 Vulkan 框架，不为此次重构另造软件光栅。

这次“一次重构”的含义是：设计覆盖所有存活语义、唯一生产 owner、所有直接消费者和失败路径；连续施工期间允许暂时断链，结束只保留一条新生产链。它不意味着一次编译无错误、静态设计能保证帧率，或小模型能证明十亿级独特几何性能。

文档职责：本文是本模块唯一目标设计；[执行计划](../implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)记录三步施工和真实结果；[来源账本](../porting/renderer.md#geometry-reconstruction-20261106)登记来源。既有 [Offline Compiler](eengine-offline-asset-compiler-2026-11.md) 和 [用户世界边界](eengine-user-world-runtime-boundaries-2026-10.md)的非 Geometry 职责继续有效。全局约束见 [Native Shading](../architecture/native-shading.md)，验证规则见 [VALIDATION](../VALIDATION.md)。

范围包括：静态 Mesh/GLB/native 与 web-cook 的几何生产；Geometry/Query 产品；包与缓存；多模型/实例；主视角、shadow、exact Query、GI、native material、depth/VisibilityKey/motion 的几何接线；abort/retry/device loss/退休。排除新增骨骼形变算法、世界分区框架、硬件光追、软件光栅、impostor、新透明合成算法和新效果。既有不支持的能力必须显式诊断，不能静默丢弃；既有支持的能力必须迁移。

## 2. 审查结论与源码证据

### 2026-11-07 Zorah 三样本后的计算、存储与植被修订

本节覆盖下文同范围选择。固定完整 mesh861（374507 源三角形、叶片）、mesh29（3275712、楼梯）、mesh114（2441467、树冠与树干），先保存新缓存完整基线，再连续实施和集中同条件复测。保留全部 primitive、属性、原始放置和 exact Query；不执行完整 Zorah，不修改旧包或旧缓存。

已确认原因：Native lease 与 scheduler reservation 原先覆盖整个 CAS action，包括磁盘等待；scheduler 的实时 free 再减全部 active reservations 重复扣除了实际驻留；完整 Native 临时域又被读回、哈希和复制到 segment。SourceLocks 把自然开放边界也冻结，叶片难以简化。只解锁不接面积补偿会换成远景叶片消失，不构成修复。

- 计算和输出使用分离信用。调度器支持 Native release receipt 后归还计算信用，继续跟踪存储 promise 至结束。生产前按不可分割 domainCapacity 准入磁盘输出，任务与字节均有上界，默认最多两波。取消停止新准入并 fail-and-drain，未提交不进入 checkpoint。进度使用真实完成计数，不使用源任务 ordinal。
- 内存总额在作业开始按配置预算和系统安全余量取小值，只记一次完整活动承诺；实时 free 用作安全水位，不再减完整活动承诺。Native 池继续计活动承诺和 idle retained commit，退休等真实进程退出。进程生命周期 high-water 不冒充本任务峰值。
- 小输出顺序批提交。超过128MiB批目标的每个独立输出在 Store 同卷 work 中完成真实 SHA256 后原位 rename 封存成 segment，再走同一 payload sync→commit manifest sync/rename。减少第二次 payload 写入，不引入第二种 blob/consumer/owner。消费者继续认证 hash/offset/length；完整独立验证保留。
- 单面实体保留轮廓保护；双面几何沿上游 proxy 启用 boundary-area profile，自然开放轮廓允许简化，真实跨 primitive/material 接触、非流形/定向异常和 authored hard seam 仍锁定，group 边界保持上游 lockBoundary。接触按 sibling referenced POSITION 认证；未引用顶点不算接触。Native catalog 包含 sibling 解码跨度和额外工作集。
- 完整采用固定 clod 的 simplify_dilate_borders：boundaryArea、收缩接受区间、perimeter/miter、locked endpoint 拒绝、位置传播与 bounds 扩张均保留。回调时保存本层 meshlet 位置，避免后续层覆盖。源 canonical 不变，exact leaf 保留原始位置/身份；移动的 coarse vertex 使用 Query4 已有 invalid correspondence，不伪造 exact source。asset bounds 包含实际粗层，属性不在误差计算后重写。
- Web ABI10 显式传入每vertex接触约束，约束按完整 authoring mesh 认证，不依赖 cook window。独立空间分片保留切边硬约束，不能把切边当自然轮廓膨胀。Native prototype为OECAN002；recipe/producer身份更新为attrs-area-v2。旧运行包仍用唯一OEGPACK5/Query4 reader；旧LOD不冒充新profile。

成本卡：大输出删除B字节额外写入，保留B字节SHA256顺读；小输出不加逐文件sync。输出上界为outputTaskLimit×domainCapacity，不预分配同量RAM。双面输入增加12V B可变位置、12×实际meshlet顶点数B层快照及上游16V B dilation scratch。Web ABI增加V B接触数组，窗口/分片容量估算同步更新；接触认证使用目标排序索引与有界 sibling 读取。不能进一步简化的完整terminal roots仍保留，不能截掉以满足预算。

集中条件：1920×1080/DPR1/SSE2、原生材质和简单固定光照，VSM/AO/GI/SSR/Bloom/FSR/jitter/自动曝光关闭。可见浏览器固定机位，记录cook墙钟/累计阶段、真实提交FPS和间隔、CPU同步render、进程CPU与GPU timestamp；初始化、近景30s、中远景、转向/返回、页请求/驱逐和卸载。headless旧结果仅诊断，不混入性能比较。cook期间不重建.test-dist。验证实际结果见唯一执行计划。

### 2026-11-07 实测后的完善决定（本节覆盖下文同范围旧实现选择）

用户已授权连续完成以下三个闭包，随后集中使用仓库小资产验证。基线为独立目录`.local/dungeon-diagnosis-20261107-01/`：完整新缓存cook及独立验证293.99s，其中几何89.42s、图像184.63s；几何2450次sync的等待并集85.20s；798个LOD内核累计0.17s。总览/近景持续约56.9FPS，空闲rAF约56.9Hz；GPU命令P50约5.44/5.42ms，总览最终cut压实P50约1.97ms。以上不同口径不相加、不外推Zorah。24个唯一图像均为2048²、provided=false，mips输出与decode blob相同，仍重复写384MiB RGBA。

1. **最终cut闭包**：合法零选中不标记失败；容量失败才标记实例并恢复完整roots；非法metadata/payload保持错误。正常无失败帧按原索引写唯一final queue，不做逐work全局CAS；容量失败帧使用64线程workgroup prefix、每个非空组一次有界reserve，然后独立roots恢复。沿用R/M/F、现有final queue/VisibilityKey ABI、main/shadow/Query边界、质量未达标与abort/reset；不增加双队列消费者选择。移除原逐work CAS压实。额外scratch只需64个u32及一个workgroup base，候选/final bytes不增加；常态保留48W B读写，删除W次争用分配；失败路径保留完整实例过滤和root上界。
2. **离线构建闭包**：逻辑action仍独立内容寻址，物理输出按有界顺序segment批提交，payload耐久先于commit manifest；未提交segment不能成为checkpoint/cache hit。computed与committed明确分开，Native完成计算及交接后释放worker，不占着worker等存储flush；待提交bytes/任务有背压及最长等待。唯一AssetCompilerStore拥有segment/索引/lease，consumer统一读取认证extent，Native DomainReader直接读取offset/length；删除逐domain小文件CAS、逐action durable owner/receipt与为旧consumer物化临时domain的依赖。崩溃只恢复完整提交，损坏明确失败，abort停止准入并drain。图像同一任务复用有界canonical buffer，无操作mips使用真实输入blob引用，保留阶段/工具/recipe身份；批量提交接通decode/mips/AVIF、checkpoint、组装、publication及verifier。固定profile/颜色/法线/alpha语义不降低。直接RGBA→libavif可复用既有固定内核，但只有完整参数/转换对齐后才能切换，不能以新glue冒称相同输出。
3. **目录和asset激活闭包**：结构目录稳定slot/容量，普通增删只写delta与对应反向索引；真扩容才复制，receipt仍校验directory/view generation。material/profile引用及association只处理真实改变，旧publication incarnation与Query fence保持。Worker每product派生一次profile和asset roots/pages；metadata admission与asset activation分离，GpuModelResidency按product共享唯一residency，Model仅持有自己asset子集的激活lease，main/shadow/exact Query合并必要pins，撤回不能影响兄弟lease。未知旧bounds继续fail-open；完整Model不能由第一个shard冒充。普通Mesh/GLB/web-cook采用同一合同，旧包由同一reader派生asset目录，不保留旧runtime桥。

巨型primitive不能由“每pack最多64domain/32MiB”假定已解决。Native单任务仍需完整clod/source occurrence排序的真实memory/domain准入；超限在生产者执行前明确报告，不伪称out-of-core。独立asset准备先按已有产品目录实现；需要跨DAG段metadata的输入必须保留依赖和exact source、显式版本化，不任意预切mesh锁边降质量。来源继续固定meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`（MIT）；workgroup prefix复用本仓库`meshlet_work_compaction.ts::PORTABLE_COMPACT`，段存储/lease/delta为Local工程集成。保留libavif `1aadfad932c98c069a1204261b1856f81f3bc199`（BSD-2-Clause）`examples/avif_example_encode.c`/`apps/avifenc.c`的配置与RGB→YUV/AddImage/Finish阶段，尚不宣称新native encoder已采用。

三闭包全部接通后集中检查：合法零粗层+非零细层、overflow完整实例恢复、cache segment commit/损坏/abort/resume、同profile图像数值、容量内目录增删、单asset激活/撤回与共享、多Scene/Query/fence/device loss，再在独立新目录运行小资产cook和持续帧率。旧包/缓存/失败证据不覆盖，完整Zorah不自动执行。施工允许必要编译，不每patch跑全套。

#### 本轮落地合同与成本边界

- **Store 唯一表示**：`AssetCompilerStore`以同进程同root的`SegmentWriter`共享提交队列。逻辑action key仍为真实descriptor hash；物理segment记录每个blob的SHA256、offset、length。按128MiB输出、256个action或约1s最长批等待封闭；并发生产仍受现有任务数/内存信用约束。单个不可分割大输出可以超过批目标，流式写入，不把整个pack放进JS堆。segment sync/封闭先于带hash的commit manifest sync/rename，之后释放跨进程action锁。未提交tail、work和partial manifest均不参与恢复；computed receipt不能交给checkpoint，prepare结束显式flush。文件系统/设备不保证的断电原子性不冒称已证明：丢失或损坏的已提交依赖必须报错，不能重建伪hit。
- **extent端到端**：退休`.blob()->path`及`.materialize()`；组装manifest逐行`offset\tlength\tabsolutePath`，`DomainReader`严格限定读取范围，不能读入相邻blob。发布器加segment base offset，slice继续按真实blob hash验证。组装不再建立domain硬链接，不再在输出目录复制CAS pack；pack由release writer流式消费。完整独立verifier继续检查发布包，不用store回执替代验证。新默认缓存`.local/asset-compiler-segments-v2`；显式传入带旧`actions/`目录的root拒绝写入，不迁移或清理旧cache。
- **图像闭包**：每个构建worker进程串行处理image任务，父进程限制并发；任务返回前全部action已提交。相同decode buffer供mips判断与实际处理使用；provided=false的mips action引用既有输出，不再落第二份RGBA。AVIF仍使用完整既有PNG→libavif/AOM路径和q80/speed4/10bit444，没有偷偷改profile或采用未闭合raw encoder。source/canonical/encode及PNG/native encoder分别计时。metadata默认64MiB读取与canonical image显式最大1GiB读取分开；不是给每张图预分配1GiB。没有新增跨image decoded buffer cache。
- **目录与外观**：`ScenePublication`按Scene/source journal保留稀疏undo，提交后丢弃undo，中止恢复CPU游标；轻量目录有独立节点/source键反向索引，防止已入目录但未提交GPU候选的节点迟到复活。`WorldModelDirectory.patch`稳定model slot、dense row尾搬移，正常仅上传32B×改变/搬移行；真扩容复制CPU行并上传新buffer，旧buffer与内容等最后fence。容量预检按事务后的引用数计算，满65536个model时合法替换不需要第65537个临时slot。receipt同时匹配目录revision/view revision，旧反馈不能指向复用slot。
- **外观增量的适用范围**：实例成员变化但material/profile incarnation不变时，保留原material数组、索引和profile数组，以内部`appearanceUnchanged`且匹配previous source的receipt让`GpuRenderWorld`复用native appearance。字段更新继续用现有稀疏路径。真实material字典、profile集合或texture结构变化仍由现有Appearance owner重新准备；并不声称所有外观变更都是O(1)，也不新增第二个材质owner。CPU build仍有prepared-content/part/depth摘要处理，不声称所有结构操作严格只有O(Δ)。
- **asset root lease**：共享Product先只准入metadata；`GpuModelResidency`以definition geometry索引映射实际localAssets，所有实例/profile消费者只遍历这个子集。每Product串行根页准入避免重复分配，跨Product仍受8个Model准备信用约束。每asset bootstrap列表从同一descriptor派生；相同页按引用计pin，shared source活到最后兄弟lease。payload、ready/location批量提交后Model才complete；等待目录可写期间payload隐藏，scheduler不能同时分配相同页，取消归还隐藏槽位。已开始发布的queue错误不得回收可能曝光槽位。
- **撤回/Query/恢复**：main/shadow经Model lease共享root pin；exact Query保留独立source域、请求与snapshot pin。最后asset lease在publication fence后撤回；无asset消费者页可以撤销root及其后代effective位，物理payload仍待正常帧映射撤销fence与Query lease。重新激活等retiring fence后重新读入，不覆盖退休槽。最后Product释放及device loss仍走唯一residency/store owner。首帧前后需要bank增长都由既有容量事务服务，不再要求预知全场root窗口，不新增提交路径。

新增机制的固定税：segment index/commit清单与单顺序writer；目录CPU行32B/placement、双向键索引和model引用；asset/page引用计数及短期retirement waiter。常态cut仍有候选读/最终写约48B/work和一个copy dispatch，失败帧增加64-lane prefix/barrier与每非空WG一次reserve。它们消除对应旧事务/CAS与全量重建，不消除LOD内核内存、native光栅、真实材质着色、Query身份和必要持久写入。实测和失败边界只在[执行计划](../implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)记录。

### 2.1 事实、反例与未证明项

下表行号针对上述 HEAD。完整路径相对仓库根；省略目录的 C++ 文件位于 `engine/tools/asset-core/src/import/` 或 `src/geometry/`，`SurfaceMetadata.h` 位于同项目 `include/eengine_asset/`；运行时文件位于 `engine/src/` 下对应职责目录。文件重构后以函数/职责追踪，不能继续引用陈旧行号作为实现证明。

| 源码/证据 | 已核实的行为或缺口 | 设计处置 |
| --- | --- | --- |
| `engine/tools/compile-offline-geometry.mjs:75`；`offline-asset-catalog.mjs:8` | 正常 prepare 按 task 串行，canonical/LOD 分别启动 native，传 threads=1 | 持久 Native 池，融合任务，内存与磁盘准入 |
| `GltfImporter.cpp:120,322`；`offline-asset-catalog.mjs:111,151,203,259` | native 每任务重新解析；JS catalog 又有 source hash、snapshot hash、语义解码/哈希 | 源快照一次认证、native 统一语义导入、有界解码复用；独立验收另算 |
| `CanonicalGeometry.cpp:30`；`asset-compiler-store.mjs:146,227` | 固定 canonical 为 72 B/vertex，CAS put/hash/copy/hash 与消费认证叠加 | 默认不物化完整 canonical；顺写/流式 hash/原子登记，保留真实缓存认证 |
| `GeometryCooker.cpp:222,239,255,361` | 跨组位置使用 Protect；普通共享边界没有同等 Lock 保证；未用 ErrorClamped | 原版 clod 的 position remap + lockBoundary 真 Lock；显式新误差 profile |
| `GeometryCooker.cpp:346,386,418,446,450,458` | 两种简化候选；结果还强改 normal/tangent；最终误差不包含全部后处理变化 | 默认单 WithAttributes、原始顶点属性继承；不在返回误差后强改属性 |
| `SurfaceMetadata.h:25,85`；`GeometryCooker.cpp:113,429,681`；`CookedGeometryDomain.cpp:118` | 六域/lineage/树容器成本大；六域本身未输出到最终几何/LOD 产品 | 删除退休六域计算；保留实际生产 ID、属性、Query 所需数据 |
| `OegPackWriter.cpp:42,263,274,301,329` | 多种压缩等级试算、逐页串行；workerCount 未用；整 pack vector；写后整 pack 验证 | bounded page jobs、单顺序 writer、明确压缩策略，独立 verifier 保留 |
| `ScenePublication.ts:183,742,826,990`；`GpuScene.ts:655`；`GpuRenderWorld.ts:261` | 稳态轮询和结构全量准备；稀疏 GPU 上传之前仍全量 CPU pack/compare/association | journal + 稳定槽位 + delta publication |
| `VisibilityWorkSet.ts:9,44`；`PackedVisibilityPass.ts:632,687`；`RendererCore.ts:2796` | runtime 对象/逻辑计数导致资源与 history 大范围失效 | device/buffer/layout/capacity 才变物理 binding epoch；内容变化局部更新 |
| `loadAssetRelease.ts:417`；`ReusableGeometryProducts.ts:83,116` | Loader 有 readPages/priority/signal，共享 ModelAsset 包装层丢失批量接口 | 唯一读合同端到端贯通。既有 Worker prepareBatch 仍会合并部分任务，不能说完全无批量 |
| `GeometryPageScheduler.ts:442,489,496,586,632,736` | demand 只增强；历史 resident operations 参与扫描；readsServed 先于 urgency；循环排序 | epoch demand、活跃队列、resident ledger、优先级内公平、有界 batch |
| `VirtualGeometryResidency.ts:1827`；`GeometryPageStreamingRuntime.ts:478,513` | 页到达扫组、多处扫全部 residency | page→groups 范围、dirty product 队列 |
| `hierarchical_work_generation.ts:820`；`virtual_geometry_work.ts:210`；`VirtualGeometryResidency.ts:1147,1217,1266` | 空间 forest 独立入选驻留组；coarse 只看直接 refine；map/evict 无完整祖先闭包约束 | 第 7 节定义有效驻留闭包，空间树仅作加速 |
| `virtual_geometry_work.ts:265` | invalid/overflow 可把整 cut written 清零，无完整 root 恢复 | 第 8 节实例事务候选 + 独立 root baseline |
| `GeometryQueryCut.ts:74`；`SurfelGiRenderer.ts:252,265`；`GeometryQueryCoverage.ts:125` | exact 相关叶必须保留；GI 可请求整产品 exactCut；missing 应为 unknown；WorkingSet 尚无生产调用 | 接通真实空间域 exact 工作集，不用粗 LOD 冒充 exact |
| 示例 `streaming.ts:199,225,263,285` | 先 deactivate/publish，再 activate/publish；粗块影响大量实例准备 | 稳定全场轻实例目录，view 只改变需求 |
| `VirtualGeometryResidency.ts:1266,1357,1424,1467` | 已有隐藏 payload、提交后 commit、abort 和 fence 退休 | 保留并集中到唯一 GPU store/提交 owner，不能全盘丢弃 |

任意驻留集风险的静态反例：三层 A→B→C，A 与 C 驻留、B 缺页且 SSE 要求 C；当前 A 因 B 缺失保留，C 又可能从另一层空间树被选中。此为需关闭的算法反例，**尚无针对该状态的新 GPU 复现**，不据此断言所有历史画面噪点均由它造成。旧 handoff oracle 只覆盖局部预选组，不能排除此反例。

既有修复应保留：`offline-geometry-checkpoint.mjs:34–77` 已能认证 metadata 后跳过 canonical/LOD producer；`compile-asset-release.mjs:55–148` 已使用 pack slices，不能重述为仍默认逐页 CAS；`GeometryProductV1.ts:109` 对 preverified 页已有不复制路径，不能把自定义 provider 的 slice 当所有页必然复制；已有 native raster 存在 32/128 等 bucket 机制，不能把固定 128 的额外工作当已证明的唯一光栅瓶颈。

### 2.2 现有数据能证明什么

本地旧 release：`.local/zorah-capacity-fix-20261104/release`，ID `4040a784928c4ae97acd3cf53510cf69510ec19f6595f0c032c57d97474999a0`，42,681,354,305 B；3152 产品、254235 页、19055 放置、141 cell、2828 运行文件。源三角形 1,627,207,159，无贴图。`qualityEvaluated=false`。

已有 decoded Geometry 合计约 55.43 GB；分页 Query 约 12.52 GB；所有 G bootstrap decoded 134,753,328 B，最大单产品 root 约 25.90 MB。release bootstrap 767,999,691 B 是更宽启动集合，不能与 root G 混算。约 11.22 GB page padding 统计也不是实际上传字节。locator encoded 47,599,944 B，旧默认 8 MiB 缓存容不下全目录。

已有 canonical 95,188,880,132 B、LOD 79,423,979,724 B。最大 32,054,609 三角形任务记录 LOD wall 1,220,080 ms、峰值约 16.47 GB；与另一次约18.9分钟记录计时范围不同。publication/统计/验证恢复约3h38m，并不全是串行 LOD；该次后段已有13 workers 并行。不能相加或线性外推成一个算法基准。

`.local/zorah-streaming-validation-20261106/`：1080p/DPR1/SSE2/基础双光、列明效果关闭；292.69s 收敛，稳定15.42FPS，P50/P95 64.87/67.44ms；转向返回15.71s仅10帧；最大主线程 task 2427ms。GPU 几何池+metadata 当前约819MiB；没有 pass timestamp。Range 累计约4.61GB，不是唯一内容字节或物理读盘量。CPU profile 可支持 captureFields 显著，不能包办65ms整帧归因。

根因是多种成本和正确性缺口叠加：离线表示与认证放大、默认串行/长尾、CPU世界重建、过期需求和历史扫描、驻留/选择闭包不足。低 GPU 利用率、卡转向、激活多数实例是症状；激活多数实例不等于 GPU 绘制全部三角形。黑线、碎点、高频噪点及稳定帧 GPU 成本仍待独立测量。

## 3. 固定来源与采用决定

### 3.1 文章的正确解释

已阅读全文：[Billions of triangles redux](https://zeux.io/2026/09/30/billions-of-triangles-redux/)。源 glTF 的约10GB压缩输入、解码后的几何、clustered LOD、多层 parent 几何和运行时驻留量是不同集合。重新生成 LOD 后包变大不能只靠源文件大小判断 codec 错误，但本地额外 Query、重复表示、padding 和 compression trials 必须分别核账。

文章中属性既影响形状/外观，也影响返回误差；过保守属性误差会让运行时停留细层、驻留更多页。ErrorClamped 改变属性误差与位置尺度的关系，不等于忽略 normal/UV。高频植被的面积缩减与缺页造成的几何缺块不同；border dilation 会改变几何，不能全局自动打开。meshlet 无损 codec、属性有损量化、几何简化是三个独立质量决策。

作者约3m45s 是 Ryzen 7950X 16物理核上的特定离线实现，文中 native Vulkan 与显卡条件也不同于本机 i7-11700/RTX2060 SUPER/浏览器 WebGPU。该数值不是包含本地 Query/身份/CAS/发布/独立验证的 SLA；更不是 HDD 加载时间。Vulkan 设备地址、mesh shader/CLAS、subgroup、RAM→VRAM 路径的能力与效率不能直接继承。

### 3.2 来源映射

| 固定 revision / license | 文件/函数 | 决定、保留和适配 |
| --- | --- | --- |
| [meshoptimizer 9e1f07b159d3cb777f1c67ed31fc11fd117986f4](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)，MIT | `demo/clusterlod.h::clodBuild`、内部 `clusterize/partition/lockBoundary/simplify/outputGroup/boundsMerge`；`clodBuildHierarchy/clodLocalIndices` | 直接复用固定原版内核；保完整构建阶段、锁、失败终止、空输出、误差和回调。输入/产品/ID/线程是本地集成；不冒称整个本地流水线是上游实现 |
| 同 pin / MIT | `src/simplifier.cpp` 的 WithAttributes/ErrorClamped；`src/meshletcodec.cpp` meshlet encode/decode；`src/allocator.cpp` | 简化内核直接依赖。此次现有 G4 页面继续用现有无损 block codec；meshlet codec 仅研究，不新增生产格式。allocator 回调全局安装一次，任务 scratch 用线程本地 scope，不运行中竞态 setAllocator |
| [vk_lod_clusters 20352f04a5bce46938ca63871c1389b0fac921fa](https://github.com/nvpro-samples/vk_lod_clusters/tree/20352f04a5bce46938ca63871c1389b0fac921fa)，Apache-2.0，衍生 clod 保 MIT | `src/scene_cluster_lod.cpp::buildGeometryLod/storeGroup`；`src/scene_cluster_compression.cpp::compressGroup/decompressGroup` | 参考回调复制、scratch与解码→staging 的组织；不移植位置/UV有损量化。其 clod 副本源自另一 revision，并在末端加人工 group；不照搬该副本 |
| 同 NVIDIA pin | `docs/streaming.md`；`src/scene_streaming.cpp::cmdBeginFrame/handleCompletedRequest/cmdPreTraversal/cmdEndFrame`；`scene_streaming_utils.cpp` | 参考装卸事务、active compact 和 age 管理。它主要解决 RAM→VRAM，本地磁盘/HTTP/Worker背压仍须本地实现；持久粗层纳入我们的总账 |
| 同 NVIDIA pin | `shaders/traversal_init.comp.glsl`、`traversal_run.comp.glsl`、`traversal_run_groups.comp.glsl::main`、`stream_update_scene.comp.glsl`、`streaming.glsl`、`stream_agefilter_groups.comp.glsl` | 采用 group predicate 与生成组反向 predicate 的互补语义，WGSL 用分轮 wavefront；不用u64地址atomic、persistent polling、固定wave宽度。任意驻留闭包和候选恢复是本地算法，不能归为 donor 已证明 |
| [nanite-webgpu b9cd33f65bb3cdba0464717e0fa621d330d2116f](https://github.com/Scthe/nanite-webgpu/tree/b9cd33f65bb3cdba0464717e0fa621d330d2116f)，MIT | `src/scene/naniteBuffers/drawnMeshletsBuffer.ts`、`src/passes/cullMeshlets/cullMeshletsPass.wgsl.ts`、`src/passes/rasterizeSw/rasterizeSwPass.wgsl.ts` | 仅作平台对照。重复实例的十亿三角形不代表本包独特几何；没有同等大资产页流式。拒绝leaf×instance容量、u16深度/压缩normal替代完整winner和billboard质量变化 |
| [Zstd f8745da6ff1ad1e7bab384bd1f9d742439278e99](https://github.com/facebook/zstd/tree/f8745da6ff1ad1e7bab384bd1f9d742439278e99)（1.5.7），BSD-3-Clause；[OffsetAllocator 3610a7377088b1e8c8f1525f458c96038a4e6fc0](https://github.com/sebbbi/OffsetAllocator/tree/3610a7377088b1e8c8f1525f458c96038a4e6fc0)，MIT | Zstd `lib/compress/zstd_compress.c` / `lib/decompress/zstd_decompress.c` block encode/decode；`offsetAllocator.cpp::Allocator::allocate/free`及SmallFloat既有移植 | 保留既有依赖/移植和 notice。它们不提供场景、cut、调度或浏览器磁盘语义 |

研究状态不提升为 adoption。实施后需真实新生产 producer→consumer、数值/生命周期证据才改采用状态。不引入新候选项目堆名；本次没有发现能整套替代上述本地闭包且满足 WebGPU/exact Query/发布语义的成熟 donor。

## 4. 新数据流、唯一 owner 与身份

```mermaid
flowchart TD
  S[源快照与导入配置] --> C[Native 编译会话 / ParsedSource]
  C --> W[有界任务池 / clod / 产品编码]
  W --> I[不可变 Geometry + Query 及认证清单]
  I --> P[顺序 pack/shard writer]
  P --> V[独立完整 verifier]
  V --> R[Release root 最后提交]
  R --> A[CPU AssetRepository / 读合同与共享元数据]
  A --> D[DeviceGeometryStore / 物理 payload 与页映射]
  J[Application World journal] --> G[GpuRenderWorld / 持久实例与材质表]
  A --> G
  G --> X[ViewGeometryWork / GPU 剔除与互补 cut]
  D --> X
  X --> F[延迟需求 / usage]
  F --> T[GeometryStreamingController]
  T --> A
  T --> D
  X --> O[候选事务 / root 恢复 / native visibility]
  O --> N[Depth + VisibilityKey + native material + motion]
  G --> Q[QueryDomain / exact 工作集]
  Q --> T
  D --> Q
  G --> H[Shadow View / 独立工作与需求]
  D --> H
  D --> E[统一提交序号 / last-use fence / 退休]
```

名称是拟重构职责，可保留合适旧文件名，不要求机械新增同名类。原类如果保留必须收窄为以下单一职责，不能新旧两个 controller/store 并存。

| Owner | 拥有 | 不拥有 / 生命周期 |
| --- | --- | --- |
| Native 编译会话 | 源快照、解析树、只读 decoded view cache、任务与scratch | 不长期保留全部 canonical/LOD；会话退出 drain 后释放 |
| AssetCompilerStore / release writer | action/CAS 身份、不可变 segments、receipt、root commit | 不反复重新 cook；发布失败不改变旧 root |
| AssetRepository（CPU） | descriptor、共享拓扑/locator、Range reader、编码/解码缓存、CPU lease | Loader 创建/取得其 lease；没有 GPUBuffer；release lease=0 后取消和drain |
| Scene / InstanceSet | 应用成员、稳定应用 ID、字段、journal | 不按视角增删应用实例；无 GPU residency |
| GpuRenderWorld | device 内该世界的 instance/material/source 表及槽位，delta publication | 不调页、不跑每模型 CPU LOD；材质程序 registry 独立复用 |
| DeviceGeometryStore | `(device, product revision)` 的共享GPU几何、页location、有效group、allocator、fence退休 | 多Scene共享同一产品；跨device不共享GPU资源；无private submit |
| GeometryStreamingController | 所有consumer demand、活跃操作、credit、retry、取消与优先级 | resident ledger 在 store；不把完成操作永远留在调度集合 |
| ViewGeometryWork | 每View工作队列、失败位、root baseline、cut参数、occlusion历史与反馈ring | 不拥有应用成员或产品CPU读取器；shadow独立context |
| QueryDomain / QueryWorkingSet | ray空间域、exact计划、page/query pins、snapshot与unknown状态 | 不采用主视角SSE cut；不请求全产品exact作为默认GI准备 |
| FrameCoordinator/GraphicsContext | 唯一submit、事务commit/discard、完成序号与退休泵 | Renderer只组合这些owner；FrameGraph管宏依赖，不管shader内部调度 |

身份分层：

- SourceSnapshot = 源 JSON/GLB/外部 buffer 的内容身份 + 导入子集/配置。运行时 session source 不能冒充持久 SHA 身份。
- GeometryLogicalKey = canonical 语义 + donor revision + 全部 recipe/profile + tool语义版本。Material 只改颜色/实例变换不重算几何；改变活跃属性、UV尺度或几何材质域必须失效相关 cook。
- Product = 不可变 descriptor/payload 身份与 revision；PageKey = Product + pageID + decoded语义身份。encoded digest/CRC是transport完整性，不冒充decoded语义身份。
- ReleaseID 绑定 manifest/物理locator/所有依赖；repack可改变ReleaseID而保持GeometryLogicalKey。派生目录还绑定其schema和原ReleaseID。
- GPU handle = slot + 完整u32 generation + device epoch；实例ID不等于GPU槽位。generation回绕前退休整slot namespace，不能截断复用。
- MapEpoch、InstanceStructureEpoch、InstanceFieldEpoch、MaterialResourceEpoch、ProgramLayoutEpoch、ViewHistoryEpoch分开。普通页映射变化不使全部实例、PSO、workset或temporal reset。

## 5. 离线：单次语义导入、固定内核与有界发布

### 5.1 源读取与任务组织

JS supervisor 负责 CLI、store、调度、日志和 root commit；Native 是 Geometry 语义的唯一生产者。停止 JS 为每任务先解码全几何求semanticInput再交Native重解码的生产结构。Native 用已有cgltf导入规则输出紧凑catalog/placement/语义摘要，独立验证器仍可使用不同读取路径。

每次独立运行全源内容认证一次，锁定源快照；读取时核对长度/validator，commit前核对快照未变化。哈希可以与必要顺序读合并；不能仅靠mtime假装内容认证。输入可被外部修改时，快照需不可变句柄/已认证副本或再次内容认证，不靠一次stat解决TOCTOU。

持久Native池采用源码会话 + 任务消息；每进程缓存已解析metadata，任务反复复用，不每primitive启动两个进程。源buffer保持只读；EXT_meshopt解码以 `(snapshot, view, decode params)` 为key做有界cache，引用计数/共享future保证同一view在该worker内不重复并发解码。不要并发写cgltf的 `view.data`。跨进程cache不宣称自动共享，预算计算实际重复；先不新增复杂跨进程共享堆。

任务优先大模型以减长尾；同等任务按source/view邻近批处理。默认并发受8物理核、内存、scratch、待写输出和HDD in-flight bytes共同限制，不能由16逻辑线程直接决定。单个超大primitive无法安全按任意空间切块来省内存；保其边界和DAG。每个任务融合 decode→normalize→clod→group/page编码；不默认写全量72B canonical再读回。canonical缓存只在明确重复消费/显式缓存策略下顺写；可复用旧canonical需导入语义身份匹配。

2026-11-07小资产接线修订：**物理Geometry Product不得以源mesh身份强制隔离**。兼容profile的独立domain在32MiB工作几何与prototype字节上限内聚合，每包最多64 domain；这只是产品打包上界，不改变clod partition target或连接不同几何的简化。Model仍最多8个独立domain，单个Model与实例矩阵、材质/source primitive映射不变。同mesh可用其共同坐标域检查空间分离；不同mesh的object-space数值不能推导world邻近。持久Native会话覆盖LOD与组装两段。导入/LOD工具身份和组装工具身份分别固定：显式使用新assembler消费旧checkpoint时，旧producer/hash必须继续验证，不能把旧结果冒充新producer。

小型Model、Instance、Cell、Material和页面payload可在构建期写入顺序spool，不逐产品创建CAS小文件和执行fsync。每Blob SHA/extent独立，spool不成为CAS验证回执；布局读取再次核SHA，最终shard writer复制时逐Blob核SHA，shard/root持久化与独立完整verifier保留。失败spool只是未发布编译中间件，不能作为运行时fallback。该本地glue针对HDD小文件同步成本；不是新增几何压缩算法。

工作内存信用包括：源decoded views、输入顶点/索引、remap/locks、当前和下一LOD frontier、clod scratch、ID索引、页面与编码输出、writer backlog，不能只拿源文件长度估计。未知任务从保守静态上界准入，并把历史相同语义任务峰值作为估计依据；最大任务超过总额度必须在开始前拒绝，不能先OOM再重试。只允许一个HDD顺序writer，读取合并限流；CPU压缩workers不并行随机落盘。默认不把scratch迁C盘或启动新服务。

上游 `clodBuild` 自身的group loop是串行，直接引入它不保证最大模型提速。首版以跨任务并行为主。若集中测量显示单最大任务仍不可接受，才扩展为“每层partition/lock屏障→独立group结果→稳定group顺序合并”，并保原算法全部结果/终止语义；此扩展不是默认声称已获得的性能，也不在全场重跑时临时加入。

### 5.2 选定 clod profile 与属性语义

固定原版 `demo/clusterlod.h`，薄集成层通过 `clodOutput` 立即复制必要结果；回调指针不能跨调用保留。直接复用clodBuild、clodBuildHierarchy、clodLocalIndices。不保留第二套本地DAG main loop。

首版命名profile `static-raster-clod-attrs-v1`：

| 参数 | 决定与依据 |
| --- | --- |
| meshlet | max vertices64，min triangles32，max triangles128，Flex、split2、optimize level1；沿用本地可消费上界，不声称最优 |
| partition / hierarchy | spatial partition target16；fanout8；保留各LOD空间forest，不能把forest边当refine边 |
| simplify | ratio0.5，stuck threshold0.85，Permissive、ErrorAbsolute、Sparse、ErrorClamped、PreserveFolds；merge_previous1，additive0 |
| fallback | Sloppy关闭；WithUpdate不做默认第二候选；保上游无进展终止和空输出分支。相对上游默认是显式profile差异，可能增加terminal roots |
| geometry | 位置不额外有损量化；不在简化后强改normal/tangent；边界dilation默认关闭，不做edge-limit误差下调 |
| storage | 现有G4/Query4，256KiB decoded Geometry页；实际group整块装一页；下面给硬容量公式 |

属性流仅物化真实需要的字段，缺失normal在canonical阶段按现有合法导入规则生成一次，缺失UV/tangent不伪造源属性。默认normal各分量权重0.5；UV0/1沿用已明确的 `uvWeights`（材质texture transform尺度参与）；color0.05。实际消费tangent时把tangent方向加入误差属性流，初值权重0.5，handedness断点作为硬属性边界；这些数值都是首版可复现profile，需在小资产外观比较中资格确认，不以“上游也这么做”证明所有材质质量。

Permissive前，对被消费的normal/UV/tangent/color断点显式填写protect mask；不同材质域不合并。跨材质独立域共享位置边、显式source hard boundary和非流形危险边以 `mesh.vertex_lock` 真Lock，位置相同的wedge一致锁定。普通group边界依上游lockBoundary；Protect与Lock不可互换。source hard edge与光滑normal随顶点变化区分，不能为省事把所有smooth vertex锁死。

WithAttributes只返回原索引顶点，顶点位置和消费属性继承原输入，避免本地强改normal/tangent后误差失真；coarse triangle的插值变化仍属于近似，属性误差不是逐像素法线/UV保证。需要修改顶点的WithUpdate或foliage dilation今后必须独立命名profile，补误差/属性/边界/身份论证；不能悄悄启用。

误差是object-space长度尺度的LOD选择量。使用上游boundsMerge的包含关系与误差传播，不把precise meshlet sphere代替累计metric sphere。terminal用明确终止标志或兼容FLT_MAX，不对大值运算产生NaN；不继续乘1.5。ErrorClamped并非严格Hausdorff/图像误差证明，目标SSE还需要独立exact参考比较。

### 5.3 身份、Query、退化与退休元数据

删除六Surface域、每vertex六std::set、每级lineage重建、无消费者risk/error计算，以及依赖这些字段的本地简化后处理。当前最终G/LOD未输出它们，native material不消费它们；因此**不要求先扩展clod collapse回调来重造退休架构**。

保留源primitive/domain、leaf有向triangle occurrence、原始vertex/accessor身份、material/flags、refine关系、所有terminal roots。leaf按 `(domain, cyclic-canonical ordered vertex triplet, occurrence ordinal)` 与原始三角形一一对应；重复三角形不能去重，逆绕序不合并。使用连续键数组+排序/批量merge，复杂度O(T log T)且无每triangle树节点；可在后续证据支持下换flat hash，不把新哈希算法作为此次必要依赖。

meshlet优化可改变triangle顺序和循环起点，leaf ID与三个source vertex ID按最终corner顺序同步排列；不能排序三个vertex而丢方向。父层三角形是新组合，不冒充源triangle；其stable ID只在父层命名空间有效。Query4保留source correspondence所需字段，但只有refine=-1的exact leaf可声明源覆盖，coarse stable ID不授权exact hit。若当前编码某字段名具有误导，在同一producer/reader/consumer中明确校验用途，不能复用旧“所有三角形皆源primitive”假设。

不能继续简化则保留该组为terminal；所有terminal组成完整root cut，不造一三角形假root。合法非空输入经上游empty branch不产空group，但首三角形可能退化：结构非空不等于有非零覆盖。输入全退化的product明确标记零面积内容且保source ID/计数，不能把零面积当不需验证；混合退化不丢源leaf。非有限值/索引越界在导入拒绝；非流形按保守locks/terminal处理，记录原因，不无声clean/weld/delete triangles。

植被面积/alpha覆盖损失、DAG缺页缺口、错误剔除、raster精度分别诊断。dilation会外扩几何且改变精度/身份，只允许用户显式选择的新profile，本轮默认不启用。不能用其覆盖错误缺块。

### 5.4 产品、页、压缩与发布

本次保留OEGPACK5容器、Geometry4布局、Query4语义。新算法通过新recipe/tool/product ID表达；不为调度重构强升格式。Geometry与Query逻辑上独立需求，旧物理access unit仍是完整G/Q pair：**首版按整对读取/验证，不能宣称已经省去Query I/O**。Query不活跃时不额外建GPU query directory/精确leaf工作，不把两者生命周期强绑。若未来分离transport需另版产品/reader，不混入本轮。

现有packed属性已经有损：position f32、normal/tangent oct snorm16、UV half、color unorm8。此次“不加有损量化”指保留该明确profile，不意味着现包所有属性与源float逐bit相同。UV超half有限范围等不可表示输入必须拒绝或另版高精度profile，不能转Inf；position不改，exact Query几何精度与属性表示精度分别验。

每group bytes硬检查：`align(64 + K*meshletHeader,16) + Σalign(3*triangles,4) + ΣGeometryVertexPayloadBytes(vertices,format)`，再按页对齐。partition target16实际可约多1/3，不能当硬16；以donor该revision的真实partition上界、64v/128t和最大vertex格式计算保守group上界，编码时复核≤256KiB及Query≤512KiB。超过时停止该product，记录实际要求，不能丢meshlet或拆坏同组原子语义；不在完整Zorah运行到半程才首次做此检查。根总量单独计，不以单group能装页证明bootstrap便宜。

page可装多个完整group；page ready是payload完整性，group有效选择还须第7节依赖。bootstrap必须包含所有terminal几何页、必要descriptor/material依赖；Query exact leaf不属于普通render bootstrap。所有root都计GPU预算，旧包全场约128.51MiB root G不等于所有新profile也如此。

压缩采用现有Raw/meshopt vertex block/Zstd decoder。默认新cook每block仅试Raw与Zstd level9，选择更小合法结果；停止9/15/19及多个预滤波组合默认全试。压缩策略进入transport身份，decoded内容不变；需要更高压缩的交付可独立repack，不能为压缩试算重新LOD。现有stride4 vertex codec不是meshlet codec，本文不以换名字宣称已采用meshlet压缩。

独立group/page编码jobs占有输出credit，writer按确定顺序消费：product稳定排序→bootstrap→层/空间顺序→数值pageID；不按`page10/page2`字符串排序。writer优先给下一个待写job预留完成credit，允许其后乱序ready的数量/bytes有硬窗口；不能让后续job耗尽credit、阻塞队首job而死锁。跨product空间邻近hint只作为稳定布局权重，共享模型不强行复制为每cell资产。G/Q pair不跨shard，紧凑binary locator按hash键检索但offset按消费邻近布局；保过读上界和紧急请求例外。

writer输出顺序segments/shards，随写hash/length并fsync到明确提交边界，原子rename后登记CAS/slice。已经认证且仍由同一不可变句柄持有的数据不立即再读hash；恢复读取外部可变文件时必须真实认证。默认不逐页CAS小文件，不整40GB pack放vector，不把统计做成每product重读全shard。

checkpoint只记录已提交action、schema/tool/recipe/source身份、不可变slice/extent/hash和阶段receipt；resume从未提交节点继续，已提交LOD不回到完整prepare入口。失败停止准入、取消/drain、记录未提交项；部分shard/root从不成为有效release。新root最后提交，新旧release并存，不覆盖用户旧包。

独立完整verifier保留：顺序shard窗口读取、有界Worker解码、descriptor/graph/bounds/page/hash、所有leaf源occurrence双射、位置和属性对声明profile、placement变换/flags数值、Query exact source；不是只复用writer统计。对源的认证与source reference生成单独顺序一次，不每product重解码全源。已验证同一不可变文件extent可共享该次会话认证receipt，不能共享未经内容核对的持久“已通过”标签。验证成本与cook分开报告。

## 6. 运行时：持久实例与可观察增量

### 6.1 初始化、稳定帧、编辑与转向

加载release先读紧凑场景目录：全场instance的transform/bounds/product/material/flags轻记录，GPU可检查bounds与model readiness。无需为每放置创建重型JS对象或复制descriptor；可用InstanceSet。大模型未准备也保持目录身份，GPU可从bounds发model demand；不能把“未就绪”当永久不可见。

model admission认证全部root G、metadata、实例root-work最低容量和材料可消费性后才标drawable。异步启动期间明示`coveragePending`；没有粗几何时不能声称完整覆盖。已经admitted的活跃模型root保持pins；无consumer时可完整退休模型并变not-ready，下一次视角重新需求，应用成员不变化。对可负担的场景允许先准备全场root以缩短转向空窗，仍须先算总预算，不能无条件把所有root常驻。

稳定帧CPU只消费journal、dirty产品/页事务和活跃调度，空journal不扫material/source/lease。实例变更写稳定槽位的dirty ranges；材质注册/关联只按真实新增组合更新。source替换是局部rebind及旧lease退休，不重新构造全世界。logical count变化只写参数，容量内不重建workset/FrameGraph。

补齐所有可变字段通知再删除轮询：transform/parent传播、material scalar、texture引用、UV transform/数组、alpha/double-sided、source lease与revision。公开可变array提供受控setter或versioned view；保留旧API时由mutation入口标dirty，不能继续允许任意裸数组修改却声称事件完整。非本地外部source提供version/journal；无法提供时明确一次snapshot或显式refresh合同，不每帧暗扫。

journal具序号、ack和有界retention。慢consumer越界只对该consumer做一次声明的完整resync；其他View不受影响。一个delta事务包含alloc/write/remove与新组合readiness，失败不ack，retry幂等；不先删旧实例再发现新资源未就绪。删除槽位等待最后提交消费者后复用。

转向只更新View参数/consumer epoch；保留仍合法的旧resident内容，优先新区域粗覆盖，再细化，cold内容按budget退休。不调用scene activate/deactivate/publish循环；不为了新视角先全卸旧页。预算不足以同时保全部旧细节与新root时，按细层叶端退让，并保当前依赖闭包。

motion以当前/上一已提交transform与camera为准；页面到达不全场camera cut。真实几何cut变化是否可重投影由当前winner身份/位置检验，不能无条件沿用上一LOD表面history。实例新增、source替换、材质程序变化的invalid范围按实际消费者定义。

### 6.2 共享、准备与所有消费者

CPU descriptor/拓扑按product revision只解析/验证一次，多Scene/View共享lease；device内payload按product共享，instance和View历史分开。一个lease取消不abort其他引用者IO。Loader只返回CPU asset/lease；GPU store由GraphicsContext建立。相同产品不得因ModelAsset多次包装就复制metadata×Scene数。

直接消费者闭包：

| 消费者 | 必须接入的新产品/边界 |
| --- | --- |
| 普通Mesh、GLB、native cook、web-cook、ModelAsset/InstanceSet | 同一Geometry产品合同与稳定实例表；web-cook使用同pin clod的WASM导出/Worker任务，不保留旧TS DAG长期owner |
| PackedVisibility / NativeVisibility / FrameGeometryArena | 同一有效map快照、最终work与decode ABI；所有bank/slot/generation一致 |
| native material/geometry completion | winner、depth、primitive/corner、normal/UV/tangent、alpha/double-sided读同一提交版本；保C/X/Y/导数/LOD |
| motion/temporal/FSR等 | 上一已提交transform、真实几何变更检测、局部history失效；不按runtime对象身份全局reset |
| VSM/ShadowGeometryWork | 独立shadow context/frustum/SSE/demand，离主视锥仍可投影；同一map epoch和完整cut容量合同 |
| GeometryQueryDirectory/Cut/WorkingSet、WorldRayScene、Surfel GI | exact空间域、unknown与pins、snapshot和device epoch；不等待主相机feedback |
| AO/SSR/GI/lighting等表面消费者 | 通过既有native depth/normal/material产品消费，不新造Universal SurfaceRecord；若直接引用geometry则纳入last-use |
| 透明/双面 | 双面和mask必须完整保留。当前主/影子packed与native分区排除Transparent，不能宣称已有完整blend pass；新链遇blend显式unsupported诊断、保产品语义，不静默丢几何。实现新透明合成是另项范围，不能用本次删除路径追认为已支持 |
| resize、reset、dispose、device loss、DevTools、exports、示例 | 状态/账本准确，所有borrowed buffer版本一致；示例只配置和观察，不拥有第二个调度器 |

GPU map publication不等于world publication；材质程序PSO只随program/layout变化，数字参数/resource association按自己的dirty域更新。普通几何仍可用其既有native输入表示，但同一世界同步、work容量和提交事务；不留下旧VG runtime作普通Mesh兼容桥。

材质资源以不可变publication incarnation持有：`TextureResidency.stage`返回精确的materials列表及surfacePublications；`GpuRenderWorld`保留该列表供upload/readiness/release，Query通过slot/generation保留精确旧分配。可变StandardMaterial只是作者身份，不能用它查“最新tuple”来释放旧world。资源变化允许新旧隐藏/已提交版本在有界事务期间共存，abort恢复旧索引，最后consumer fence后释放旧tuple/set；这属于同一owner的版本生命周期，不是第二条生产链。冷纹理准备没有实际binding变化时不替换Appearance定义，防止准备过程自身永久使候选过期。

Native材质同样捕获结构profile（unlit、masked、emissive资源存在性）。旧world不能因作者structural signal提前生成新profile配旧graph/route；其numeric输入仍可按既有提交协议更新。新结构只由新的world/native owner承担，完整ready后事务切换，失败继续用旧profile。资源publication改变可使绑定刷新，但不得借此穿透作者结构版本。

device恢复只重建CPU事实：保存此前已准备Model的CPU内容身份与显式preload意图，重新捕获当前成员并过滤已删除身份；不重放旧slot、generation、location或readback。自动场景仅以此前准备域作短期恢复需求种子，新View反馈到达后撤回；不为恢复强制打开全世界。恢复是显式cold事务，提交方式与preload范围独立；旧device的异步feedback不能修改新epoch状态。命令abort释放候选与源真正superseded必须分开判断；同一未变源的真实失败必须返回，不能无限重建。

## 7. 驻留与 LOD：先定义合法可选集合

### 7.1 物理驻留与有效组分离

这是相对旧提案必须补齐的正确性决定。定义coarse owner `p` 含cluster，其 `refined=g`；`Parents(g)` 是所有这样的coarse owner group，去重后的反向边。它不是空间BVH parent。新cook直接产生；旧包可从Query4 incoming CSR派生并绑定原product身份，无须重算LOD。

`physical(page)` 只说明payload在当前map快照可读；`effective(g)` 才授权render选择。规则：

```text
terminal root g: effective(g) = drawable(model) && physical(page(g))
other g:        effective(g) = physical(page(g)) && all(effective(p), p in Parents(g))
```

同一页可能混不同层group。发布该页payload后，只激活依赖已齐的组；其他组虽物理驻留仍不可选。组准备依赖是产品级，不随instance复制。Query exact leaf可只持物理页和Query pins，不要求render有效闭包，不能由Query的大量leaf读入自动激活所有render层。

首版采用**有效组祖先pins + 叶端退休**：激活g前确认所有父有效，给每个distinct父加一个active-dependent引用；g及其祖先页不可被直接evict。退役g仅在activeDependents=0且无root/使用/query pin时执行，提交有效位清除后才减父引用。page有多个group时全部符合才可释放payload。Query pin可阻止payload释放，但不必阻止render有效位撤销。物理冷页不能因为预算不足就跳过依赖激活。

想回收某coarse页时，先把其依赖的冷fine组从叶端分批deactivate；在完成前父页保持，credit不足就停止新upload。不得为了方便在一帧递归清掉巨大子图。调度只处理dirty边，拓扑更新O(变化边)，最坏需退休整个product，时间/credit按有界batch推进；未完成期间仍是合法旧闭包。

这条基线会额外保留coarse祖先payload、读依赖页，最坏接近该产品所有LOD驻留；不是免费。总预算同时计祖先pins；目标SSE装不下时报告quality-target-unmet，不提高SSE。若未来数据证明该税不可接受，可另设计保留refine代理/更紧凑cohort，但本次不引入未证明的跳层虚拟ready算法。

### 7.2 互补 predicate 与证明义务

对view/instance/group在固定map快照定义：

```text
T(g) = effective(g) && (terminal(g) || projectedError(metric(g)) > SSE)
selected(cluster c owned by g) = T(g) && (c.refined == none || !T(c.refined))
```

所有引用同一refine组的coarse clusters用同一个T，不按各自meshlet sphere、独立LOD anchor或滞回改变替换条件。空间forest只找可能T为真的组，node metric必须包含其后代metric；meshlet精准sphere/cone仅做选中后的保守剔除。root enumeration从独立完整root directory，不通过可能溢出的forest。

若fine T=true，则祖先effective且metric单调使所有相关coarse owner T=true；coarse对应cluster必被!T(fine)排除。若fine缺页则T=false，所有相关coarse保留。以root为基归纳得到全图cut互补；这依赖累计metric containment、same predicate与闭包，不能只验证相邻一条边。多父、多terminal、跨层终止、同页多组和任意到页顺序必须在集中oracle中覆盖。

SSE：透视 `errorObject * conservativeScale * abs(projY) * height/2 / max(distance(camera, sphereWorld.center)-sphereWorld.radius, nearPositive)`；orthographic用线性像素尺度。transform sphere用保守谱范数上界（如Frobenius界，后续可用有证明的更紧界），不能对shear只取最大列长；负/非均匀scale一致。累计sphere扩张与f32存储误差向外舍入，不用固定epsilon假装包含。near crossing、camera inside sphere用near clamp，所有双方同式。

旧instance anchor导致互补条件不清时直接退休；首版用一致group metric/sphere公式，不引入新滞回。改善稳定性的滞回必须以共享group T状态实现并保上层单调，不分别给父子阈值；本轮不依赖它。ErrorClamped+新profile改变旧包所需驻留量只能由recook获得，新运行时不能篡改旧error。

### 7.3 遮挡与原生光栅

保留既有native reverse-Z/depth32float/winner精度与32/128分区能力，计入bucket分类税。主层次目前主动不启用camera HZB early reject，不能描述为已有完整previous-HZB层次恢复。首版不向forest新增previous-HZB拒绝；既有Native temporal seed/current-HZB late recheck若保留，必须连同reject列表、完整recovery和camera cut/resize/history-invalid fail-open迁移。

本轮固定pass依赖为：无camera-HZB的完整LOD候选→容量恢复/最终cut→native prediction/occlusion→main raster→current-HZB recheck→recovered raster。不得在最终cut前先画可能失败的fine实例。最终cut之后的reject/recovery仅保存work索引，每条最终work最多进入一次reject，列表容量均为F，因此不再产生新的几何选择或容量扩张；可用按workID的拒绝位与compact直接保证范围。不能“恢复列表满就放弃恢复”。若这些已认证容量仍写越界，是实现错误并使该帧无效，不在已写fine depth后叠root掩盖。cone对于two-sided/不可靠bounds禁用；对合法单面保守计算。遮挡错误与LOD错误验证分离，oracle可关闭occlusion/cone以定位，生产支持恢复后再开，不以关闭检查冒充通过。

原生硬件raster可能受微三角形前端、vertex shader重复decode、binning、overdraw和material成本限制；CPU重构不会自动修复。没有GPU时间不能断言它已是主瓶颈，也不能保证60FPS。新软件光栅需要完整depth/identity/coverage/material/motion设计，本轮不做。

## 8. GPU工作容量与完整溢出恢复

### 8.1 容量来源与队列布局

保持WebGPU分轮wavefront、显式dispatch屏障/间接计数，不用跨workgroup持久polling。每instance根输入、node ping/pong、group候选、meshlet候选、reject/recovery、最终work、native partitions和indirect都有独立capacity与完整写域。每次reserve先检查所需范围，原子计数不能wrap；消费上界只读已实际写入条目，attempted和written分开。

设所有已admitted drawable实例完整root meshlet数之和为R（包括本帧可能不可见者，是安全容量上界），细化候选上限M，最终work容量F=M+R。R是CPU按产品root count与实例成员增量维护的上界，无需本帧readback。GPU instance cull本身只需按实例容量；group/node队列按可负担的显式容量，不按全场leaf×instance预分配。

CPU admission在接纳新实例/模型前验证R与所有下游array/binding/dispatch可表示，并预留root baseline、失败状态、最终work和partition索引；实际limits不够就拒绝该事务，保留上一有效世界、清楚报告新内容尚未覆盖。不能默默漏实例。如果给定全场root本身超能力，需提高合法capacity profile或明确资产/设备不支持；不隐降画质、不截断ID。

R随logical membership增量变化；仅相机转向不得反复扩缩GPU容量。M是可分配细化预算，不是leaf总数承诺。减少M只影响资源压力时的细节完成状态，quality-target-unmet必须可见；不允许据此宣称达到SSE/性能目标。

### 8.2 实例事务而非全局清零

每个work record保instance/context标识（可复用现有字段）；每帧每context有u32 failed[instanceCapacity]。F之外还需认证root枚举输入：不展开全量R条永久CPU记录，保存每实例rootCount前缀/descriptor引用，GPU按实例或分块root range枚举，单workgroup循环上限与间接dispatch必须覆盖最大root。流程：

1. 清活动范围计数/失败位；独立instance pass保守剔除，产生root traversal输入与drawable实例标记。该队列容量至少实例容量，不能在第一步漏掉实例。
2. node/group/meshlet阶段正常产生候选，所有reserve失败、深度上界不足、不可写下游等都`atomicOr(failed[instance], CAPACITY_REASON)`；继续处理其他合法work。候选可暂时包含后来失败实例，最终阶段统一过滤。
3. 禁止在候选确定之前把可能失败实例的细化raster写进最终depth。temporal/HZB预测移到最终cut之后；不能让失败实例已画fine再叠root。重构需调整pass依赖，不能只在末端追加fallback。
4. 候选count/scan/compact只保failed=0的完整实例，最多M条。然后独立遍历drawable+failed实例的完整root目录，忽略LOD细化，追加全部root meshlet，最多R条。root路径不经过失败node/group队列、不读fine页、不做会漏工作的一阶occlusion；允许保守frustum/完全不剔除。
5. 最终列表≤M+R，native分类/indices/indirect按F认证，才进入depth/VisibilityKey/material消费。fallback标明quality-target-unmet与原因；队列损坏、非法ID/NaN、source不一致是错误，不用root回退吞掉。

原子标记在dispatch结束后对后续compaction可见；不靠同dispatch全局同步。被截掉的某个parent record必须仍能取得其instanceID来置失败；workgroup批量reserve失败时对该批所有受影响instance标记。无法归属实例的共享队列错误是context失败，使用独立root baseline给整个context完整覆盖，同时报告错误，不能保留部分成功fine并伪报完成。

同一机制用于shadow context；Query不走coarse root fallback。多个View按顺序可复用scratch，但每个context的work/last-use在其最后consumer后才释放；并行View则预算相加。

这项机制新增candidate写/读、失败位、prefix/compaction、可能root追加；最坏浪费M次候选写再回退R。它是本地容量算法，不是NVIDIA原样移植。常态overflow必须为0；频繁fallback是capacity未达目标，不能当正常省预算优化。

## 9. 需求、读取、背压与生命周期

### 9.1 Consumer demand与反馈

统一Page demand key，但保留consumer用途：当前view/bootstrap、shadow、Query、prediction各有consumerID/epoch/优先级/lastSeen。一个consumer withdrawal只移除其贡献，shared operation取所有当前贡献的最高urgency与合计pins。Query还绑定domain plan/snapshot。相机cut换epoch，queued旧view请求立即撤回/降级；in-flight无其他引用时可abort，迟到结果不得以旧epoch发布可见状态。

GPU miss与resident usage分开：miss输出page key/consumer/context与优先级，usage采用page bits/年龄。GPU去重保留更强需求，不让“第一个低priority线程赢”压住后续紧急请求。miss queue满保留pending bit/dirty segment，按游标分窗导出；成功复制至readback ring后才消费相应snapshot，当前帧再次miss重新置位。ring无空槽则不丢需求，推迟导出；不能每帧清零后忘记overflow。usage晚读影响eviction年龄，不能当硬last-use fence。

producer pending与导出snapshot不能共用一块会被CPU延迟确认后清零的位图。采用有界active/frozen segment所有权：冻结后新请求写active；frozen分窗导出并保留至CPU确认该窗口，才回收其位/priority记录。没有空snapshot/ring时不冻结、不清active；重复请求可以合并，不能丢失。双份pending/priority和snapshot池的bytes、freeze/compact/ack dispatch计入总账。consumer撤回epoch使旧frozen记录到CPU时被拒绝，但不影响新epoch active请求。

采用有限consumer slots与独立epoch：复用slot前等feedback旧generation全部失效/退休，epoch回绕清该consumer完整状态后重开。数据布局仍只用u32 atomic；反馈sequence wrap和frame age比较用明确有界差值域，不用隐含无限单调帧号。

正常渲染不await本帧readback；完成回调只把已完成batch放controller输入队列，下一CPU tick有界处理。GPU usage不能驱动当前帧CPU可见列表再传回GPU。模型metadata demand也有独立去重和cold/ready状态，不靠主线程逐模型轮询。

### 9.2 调度和credit

操作集合拆为queued priority queues、inflight、verified-ready、staged、retiring；resident仅store ledger。heap操作O(log A)或有限优先级deque；priority update可惰性version但旧entry有硬回收上界，不能换一种历史堆积。dirty product/page直接索引firstGroup/count，禁止每页扫所有group。

调度顺序：必需root/当前覆盖→当前view fine→明确shadow/Query工作→prediction→后台。必需类各有最低服务credit以防饿死；同urgency内按deadline/age、product公平和物理邻近，不能先看历史readsServed再比urgency。Query长任务按domain窗口推进，不占满全部ready/GPU credit。

credit包含：encoded in-flight bytes、decode输入+scratch+输出、verified bytes、upload bytes/time、GPU payload/metadata/work峰值、retiring overlap。预验证OEG reader与自定义未验证provider使用不同准确内存模型；后者必要的防别名snapshot算入预算，不统一拍一个2×系数。下游ready满停止新读，GPU无可回收空间停止upload和decode准入；不能只有限IO任务数却无限堆ready。

完整读取合同：`readPages(keys, {signal, priority, consumerEpoch, components})` 到Repository→ModelAsset共享包装→pack/Worker；首版components只承诺G/Q pair。单页读取也是同一路径的batch size1，不留另一调度owner。输入输出保持请求顺序、身份、长度、完整性与独占buffer所有权；外部provider不受信任，必须snapshot或验证其ownership合同。共享batch取消一项不影响仍有lease的项；底层不能精细abort时结果可丢弃并计浪费bytes。

同shard相邻ranges在有限gap/总bytes/等待时间内合并；紧急页不为凑大batch无限等待。Worker以transfer交接独占ArrayBuffer，主线程不重新解码/深拷贝同一preverified payload；已有预验证语义保留，不能把所有hash验证删掉。

反馈控制读延迟CPU/frame和delayed GPU/queue压力，bootstrap也受主线程预算，不在camera cut重置成满速。timestamp不可用时只记录估计/queue wall，不能标GPU duration。默认Worker/IO数量是启动配置候选，不是性能结论；本机可从4 decode workers、HDD 2个合并读batch起，credit优先于线程数。

### 9.3 页与映射状态机

```mermaid
stateDiagram-v2
  [*] --> Absent
  Absent --> Queued: 有当前需求且取得信用
  Queued --> Reading: 合并Range / 取得IO与decode信用
  Reading --> Verified: Worker解码与身份验证
  Verified --> Staged: 分配隐藏payload / 取得upload信用
  Staged --> Mapped: 正常submit后CPU commit
  Mapped --> UnmapStaged: 可退休 / 无必要pins
  UnmapStaged --> Retiring: unmap事务提交
  Retiring --> Absent: 最后GPU消费者fence完成后free
  Queued --> Absent: 全部需求撤回
  Reading --> Absent: 取消或迟到丢弃并释放信用
  Verified --> Absent: 已过期且不保留缓存
  Staged --> Verified: 未提交abort / 可重试
  UnmapStaged --> Mapped: 未提交abort
```

CPU prepared、GPU encoded、submitted、completed是四个不同阶段。payload先写隐藏range，map/effective位更新在同一command owner中排于consumer之前；CPU只在submit成功后commit residency账本。abort不能提前宣称resident，已encoded资源不能被另一个事务复用。map本身与effective激活需同一snapshot，不能payload到达立即让部分fine替换coarse。

unmap/effective撤销先提交，last-use包括main、shadow、query、native recovery、motion所有可能引用者；其最后submit完成才free range。队列的onSubmittedWorkDone可按提交serial聚合，不每页一个promise。usage只是热度，不能代替fence。提交失败/验证错误不commit；device loss丢弃全部device资源与未提交事务，不把丢失device的GPU句柄转给新device，CPU不可变产品可保留重建。

retry区分：取消不计失败；可恢复IO有限退避和上限；digest/metadata错误是内容损坏终态，不无限retry；capacity等待明确阻塞原因，不忙轮询。迟到完成核对product revision、operation generation、consumer贡献、device epoch，至多进有界CPU缓存，不写新owner。

最后asset/world/view lease归零：停止新需求→withdraw→取消/drain→提交撤销→fence→释放/destroy，idempotent。应用退出/Renderer销毁可await drain；正常帧不await。共享产品还有其他Scene/View引用则仅撤销该consumer，不能销毁共享GPU页。

## 10. GPU内存与WebGPU能力

撤回旧提案“2GiB/3GiB固定预分配为默认”的决定。浏览器不能可靠报告剩余VRAM，8GiB专用显存还需targets/materials/effects/桌面；共享GPU内存不是等速扩容。总账：payload含root与祖先pins + metadata + query GPU页/目录 + work/partitions/recovery + targets/effects + upload + retired overlap + 系统余量。

保留4-bank显式寻址，但每bank按实际limits协商独立容量；未满足maxStorageBufferBindingSize/maxBufferSize不创建。默认portable可能只有128MiB storage binding，4×128MiB只是512MiB寻址上限，不能在该profile承诺2GiB。需要更高limits在requestDevice前声明并验证；shader实际storage bindings（banks+heap+instances+queues等）逐pass核算，不能只查buffer size。

采用有上限的按需增长：小场景只分所需bank容量；新页无空间时先用已有空余、叶端evict，再在总账允许时扩**一个bank**。新旧该bank同时计费，copy该bank已有有效range，统一事务切binding，fence后销毁旧bank。没有growth credit就等待/拒绝，不破峰值上限；不四bank一起盲目翻倍。正常稳定交互不自动shrink/compact全池；手动profile变更是冷准备事务，不每frame改容量。

新产品优先在model admission前核对root与工作容量，但不为尚未请求的全部细页预留物理VRAM。元数据与work buffer增长也必须计旧新重叠；同一CPU帧不能独立增长多个owner后才发现总账超额。ResourceLedger集中预留信用，各owner仍唯一创建/销毁自己的buffer。

bank对齐、range碎片、free总量与最大连续块分别计数；allocator不能用空闲总bytes保证page可装。无空间时明确fragmentation/pins/fence阻塞原因。不为消碎片常态搬移全场页；可选冷maintenance以后再有成本依据。

WebGPU仅依赖u32原子、storage、indirect、分dispatch同步和原生raster；subgroup/timestamp是可选加速/观测。每队列按binding上限分配，dispatch二维/多dispatch计算覆盖完整范围，不能截断为maxComputeWorkgroupsPerDimension。native sampler/texture、vertex、bind group等额外limits仍依其原owner协商。

## 11. 成本模型、固定税与拒绝条件

记N=注册实例，Mdl=产品数，P=页数，G=组数，E=distinct父依赖边，Δ=本次应用变化，A=活跃请求，W=最终meshlet work，R/M/F依第8节，D=最大遍历轮数。T/V为单任务三角形/顶点数。下面是设计上界与待测项，不是测得的加速倍数。

### 11.1 离线与CPU

| 项目 | 新必要成本 | 删除的重复成本 / 最坏情况 |
| --- | --- | --- |
| 源认证/解码 | 独立运行一次源内容认证；每worker每缓存未命中view解码；任务规范化O(V+T) | 去每primitive重新parse/JS+Native双重语义解码；共享view跨worker仍可能重复，不能宣称全局严格一次 |
| LOD | 原版clod多层cluster/partition/simplify；无统一线性时间保证，受拓扑/锁/属性影响 | 删默认双候选、六域/lineage、强改法线和重复position remap；终止多root可能让包/驻留增大 |
| ID | leaf连续key排序O(T log T)、稳定occurrence匹配，连续数组O(T)空间 | 删每triangle多std::map/std::set节点；大T仍有排序和双数组，必须计入最大任务credit |
| 中间表示 | frontier与callback segment，默认不持久化canonical；crash恢复最多重算未提交任务 | 省约全量canonical写/读与CAS搬运；不保证现有95GB都消失，query/parent仍必要 |
| 压缩/发布 | 每block Raw+Zstd9；并行编码、单顺写；writer hash；完整独立验证解码/源核对 | 去多高等级候选、整pack vector、逐页fsync/CAS和重复全shard统计；独立验收不是可删重复工作 |
| 稳态CPU | 空journal近O(1)世界同步；调度O(活跃项更新×log A)，少量完成batch | 无O(N/Mdl) shape/source扫描、无历史resident选任务；有真实usage窗口/退休泵固定税 |
| 编辑 | O(Δ+新program/material组合+dirty ranges) | 真扩容需O旧容量copy，journal缺口一次resync O(N)，均为明确冷路径 |
| 页到达 | O(page内组 + 更新的依赖边)，一次拥有权transfer、必要校验 | 不扫G/所有residency；祖先闭包最坏O(G+E)逐批激活/退休，不在一帧做完 |
| Query | 域变化时空间索引遍历+exact候选pages，稳定域保留已认证计划 | 删默认整产品exactCut；大ray domain仍可能需要全部leaf，不承诺小预算全世界exact随时ready |

主线程每tick同时有任务数、bytes和时间信用；不可中断的单条任务也必须有小上界。仅在外层slice数组后仍执行大JSON parse/全product验证，不算有界。重型descriptor解析/拓扑派生/页验证在Worker，主线程只接受紧凑结果与小事务。必要WASM/Worker build是未来实施工作，不是假定当前已有。

CPU内存按所有owner同时峰值核算：descriptor原字节 + 派生CSR/Parents去重 + decoder输入/输出/scratch + caches + ready + Query plans + journals + native任务。不能把“metadata×6”估计当RSS事实。Parents去重索引额外约`4*(G+1)+4*E`，active refs/flags约每组若干u32；已有Query4 incoming CSR若复用不再复制一份cluster级边。

### 11.2 I/O与缓存收益

必要I/O：源快照认证/实际导入读取、不可变产品输出、shard发布写、独立全页与source验证读；恢复时已提交内容的真实认证。能够同遍流处理的hash、accounting、decode校验合并，必要独立decoder仍保留。

重复I/O要计数证明删除：canonical producer写→CAS copy→hash→LOD读；LOD写→CAS搬运→assembly读；每product反复扫catalog/整shard；resume重跑已完成producer。新流程由slice/receipt减少物化，不把Range返回字节当物理磁盘读盘量。

若encoded缓存命中率0/50/100%，理想传输字节为B/0.5B/0；decode、解压后验证、upload仍在。decoded缓存可再省decode但占更大RAM，且要绑定product身份和独占/不可变读取合同。邻近合并无局部性时收益可能0并产生gap过读；记录有效字节/返回字节/请求数/等待时间，过读比上限不等于物理I/O。

发布布局重排仅在HDD减少寻道/HTTP减少request的收益超过repack读写与发布体积时值得。此次新写顺序layout本就必需，旧包不自动repack。47.6MB locator可采用64MiB encoded缓存候选，但decoded索引和对象也计费；小包按实际大小，不分配64MiB空数组。

### 11.3 GPU数据、访存与dispatch

| 产品/阶段 | bytes / ALU / 访问 / 同步成本 |
| --- | --- |
| persistent instance/model tables | O(N+Mdl)；GPU每context先扫实例bounds/readiness是顺序读，不能宣称全场完全O(可见量)；复杂场景可以后研究instance BVH，不在本次新增未证明世界结构 |
| topology/effective | heap/bank随机读；每组effective位/字或紧凑表，CPU dirty更新；同predicate两次LOD比较换取互补，不增本帧CPU控制 |
| node wavefront | 两个8B/record（按现ABI）ping/pong容量 + group候选当前约20B/record；D轮读写/atomic reserve/indirect dispatch和轮间barrier。空轮仍有有限dispatch税 |
| meshlet候选 | 24B/record可复用现ABI；最多24M B写，compact至少读24M、写最多24M，另失败位约4N；实际保留字段变化需重算，不能拿公式冒充最终ABI |
| root恢复与最终work | 最终最多24F B，root最坏追加24R B；candidate和final在compaction同时存在，另count/scan scratch；不能只算一个work buffer |
| native partitions/recovery | classification两遍O(W)，indices/indirect/均匀参数；每个reject/recovery index列表最多4F B，bitmap另算；可复用互斥scratch但须真实生命周期不重叠 |
| demand/usage | page bits O(P/8)每consumer或有限slot，缺页写记录/atomic merge；usage窗口顺序扫描，miss/usage不都CPU排序；高争用页atomic仍有成本 |
| payload | G/Q pair CPU解码，GPU通常只上传G及活跃Query需要的数据；root+active祖先+fine+allocator slack+retiring+growth同时计账；位置/属性decode ALU不因压缩输入减少 |
| raster/material | VS读取tri/vertex、native深度/VisibilityKey与HDR带宽、材质samples/derivatives保持；微三角形、重叠、bucket padding可能主导，需时间证据 |

例如M=2^22时仅候选约96MiB，最终还需96MiB+24R，ping/pong、visible、indices、recovery另加。这不是建议默认把M设这么大；应从实际limits和R算M，预留所有下游，不能把旧4194304默认直接复制到新多列表方案。默认128MiB binding下某单个final buffer很快到上限；能力profile必须在分配前给出可表示的F，不能只查总VRAM。

不把normal/UV精度降低、提高SSE、隐藏实例或去掉必要validation当优化。工作集合大时“GPU利用率低”不等于增加worker/prefetch有益；可能CPU提交、decode、shader occupancy、memory访问、raster前端或量测口径不同。

### 11.4 场景阶段与最坏成本

- 初始化：一次轻目录上传O(N)，首次产品metadata解析和topology派生O(G+E)，root IO/解码/上传；大工作可在Worker/事务预算中分批，首次完整覆盖前明确pending。
- 稳态：CPU按Δ/A；GPU按N+实际forest遍历+选中meshlets+像素/material工作，不保证无实际开销。
- 加载/转向：新epoch撤回旧需求、新root优先、祖先依赖可能多读；旧细节叶端退让与fence阻塞会增加收敛时间，但不阻塞主线程等fence。
- 扩容：单bank旧+新共存、旧有效rangecopy、binding更新和retire；没有峰值信用时不执行。
- 溢出：最多M条候选白写、一次compact和完整root R；画质状态失败但覆盖保留。根本身不可准入则显式拒绝事务，无法保证该设备可显示该资产。
- 退出/device loss：所有提交消费者可能仍在途，需drain/fence或device丢失清理；不能为了DevTools立刻显示0而提前free。

拒绝加入常态hot path的机制：全场closure proof重算、每页全模型扫描、每帧CPU反馈全排序、常态bank压缩搬移、全局持久GPU队列轮询、无消费者SurfaceRecord、默认多简化候选。新增候选compact与祖先pins的固定税有正确性用途，但仍需测量占比；如果常态税压倒收益，应重审该机制，不能仅称“有界”。

## 12. Query与可表示能力的特别约束

当前Query4不是“任意低error LOD都可替源”。新QueryDomain按真实world ray范围/距离/consumer计划，把世界实例BVH与产品group bounds用于收集相关exact leaves；边界使用保守相交，不能因为主视锥外就省略。已有GeometryQueryWorkingSet必须成为生产owner而非只在DevTools出现。

一个计划分requesting/partially-ready/ready/invalid；页未齐返回unknown或延迟该domain结果，不当hit或miss。GI不能因exact页尚未齐就把遮挡当空气。多个ray窗口/Query consumer可独立推进，shared页pins合并；超预算缩小单次**调度窗口**并保未完成任务，不擅自缩小用户查询域或距离。全部域确实超容量时明确unsupported/pending，不能永远报告ready。

QueryGPU directory只为活跃exact工作集构建，读取同一product revision/实例snapshot；map更新采用共同transaction。G/Q页物理到达不使整个asset exact ready。query output携snapshot/device epoch，scene修改后旧输出不发布。主view粗cut、shadow cut和exact query是三个consumer计划，共享同一payload账本，互不冒充。

对于普通非VG Mesh和透明等目前coverage=unknown的输入，保持显式能力报告；此次迁移应接通已支持的普通Mesh exact producer。没有合法exact producer的类别不得返回“空=无遮挡”；实现新几何语义超出当前范围则交付限制中列明，不用测试专用fallback补洞。

## 13. 旧包、缓存与切换策略

| 操作 | 可以改变 | 保留 / 必须失效 |
| --- | --- | --- |
| 原位保留 | 无 | 旧release、所有运行文件、ID/receipt、源和原失败证据不动；不重算、不清理 |
| 派生目录 | source/product绑定的Parents CSR、root count、紧凑locator缓存/启动hint | 不改G/Q和旧error；派生schema/hash必须与原release绑定，可删后重建但本轮不清理 |
| 新运行时直接消费旧包 | CPU控制、GPU map/effective、队列、所有权、cache/credit | 同OEGPACK5 reader只读；新store不是旧runtime adapter。旧属性/边界/LOD error问题继续存在，不能声明画质已修 |
| repack | shard物理顺序、编码策略、locator、manifest/ReleaseID | decoded Geometry/Query逻辑身份可保；原包不覆盖；不需重新简化，但全包读取/重新发布/独立完整验收仍有成本 |
| recook | clod/locks/error/属性/normal/tangent/foliage profile、group/page产品内容 | 必须新GeometryLogicalKey/recipe/action/product和release；旧LOD action不得伪命中；不自动清旧cache |
| 复用缓存 | 认证后的不变source和语义匹配canonical、material/image/instance产物 | 新clod与删后处理使旧LOD不匹配；normal/属性canonical生成规则若变，也不能复用旧canonical |

旧包直接消费的前提：原完整descriptor/Query graph通过结构认证、有效根覆盖可枚举、累计metric能满足新predicate的单调条件、root/capacity在device limits内。如果旧metric不满足不能靠放宽断言称兼容：可从不变拓扑派生**明确标识且保守**的运行时metric（只扩大bounds/error，可能更贵），或明确拒绝该产品；不悄悄减error。无法建立这些条件才需要离线派生/repack/recook，分别报告，不宣称静态读取过目录就证明全包GPU兼容。

旧包大规模性能和质量仍未在新runtime验证。未来用户可选择它做全场验证，本文计划不自动启动。小模型验证优先用新产品、少量已有同格式产品；不为兼容测试重新跑旧Zorah全包decoder。

新输出放新目录、root最后提交；示例/用户入口通过明确新URL切换，不向旧root写派生缓存。不创建生产runtimeMode=old/new开关，旧代码仅由Git追溯；若需对照旧实现使用独立冻结构建/独立进程，不接回新链。发布前算旧包+新包+scratch+验证峰值空间，不删旧包腾空间；本轮只写文档。

## 14. 连续施工、原子切换与集中验证

只安排三个执行步骤，详细操作/状态见[执行计划](../implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)。步骤内是依赖顺序，不是每项一个验收阶段或每函数一个测试。实施授权到来后连续完成整条链，允许typecheck/编译用于排错；不先建benchmark平台，不把旧测试宿主当新架构驱动力，不每patch跑browser/oracle/全库。

### 第一步：一次连续完成新的离线与运行时闭包

先固定来源/recipe/产品与容量合同，替换Native clod及web-cook共用内核，完成持久任务/发布/恢复；随后实现journal world、共享CPU repository、device store、有效闭包、scheduler、view work与最终cut。新产品仍用同格式，runtime work可对单个静态旧产品开发，不等全场新cook。

在这一施工步骤内部尽早做**静态/编译级契约核对**：callback可表达实际存活字段、group/root上界、Parents图、F与binding预算、全部consumer清单。不能先写完半个renderer才发现Query还是exact或root太大。若发现确实不可能，立即修设计/同一实现闭包，不能继续挂上旧owner回避。此处不强制逐项跑模型/性能。

### 第二步：全部生产消费者一次切换并删除旧依赖

接通第6.2节全部消费者、normal/material/motion/depth版本、shadow/query、普通Mesh/GLB/web-cook、resize/reset/device loss与销毁；统一FrameCoordinator提交/完成泵。所有新owner接线齐全后一次删除旧VG producer/控制链、旧全量publication依赖和旧TS DAG，不留长期新旧兼容桥。开发中可直接删除断链代码，稳定边界只有一个writer/reader/control链。

删除对象包括：GeometryCooker本地简化/DAG/六域、web端旧DAG、逐primitive进程编排与重复JS几何semantic decode、旧VG视角activate/deactivate世界循环、materialShape常态扫描、runtime对象身份失效、历史operation集合调度、旧全量per-page publish扫描、冗余Geometry private submit/capacity准备入口。保留不可变格式reader和必要decode/allocator来源，不按文件名盲删有效生命周期代码。

### 第三步：一次集中闭合验证、修真实失败并交付

新链连通和旧依赖删除后集中：新鲜Native/WASM/TS/shader/build:test→关键独立算法/容量/生命周期检查→少量仓库真实资产生产加载/画面/成本。发现真实失败，保存原例并修复受影响项后重跑该项，不每次重跑整个矩阵。没有修改且已有证据仍有效的测试不重跑。GPU作业串行。

此次设计交付后**不自动实施这三步**。未来实施先用下表资产，明确不跑约10GB Zorah，也不从该资产抽样/偷偷启动其cook；Zorah完整规模由用户后续授权并验证。缺GPU timestamp、植被资产或32M三角形长尾证据，就列明未证明，不用增加大量小测试假装覆盖规模。

| 仓库已存在源文件 | 只读GLB JSON核对结果 | 集中验证用途 |
| --- | --- | --- |
| `examples/modules/scgi-cornell-box/assets/source/three-ssgi-cornell.glb` | 21,104 B，mesh定义286三角形，6 primitives | 极小完整链、材质/identity/Query、开关与释放 |
| `examples/modules/hello-hdr-gltf/assets/venice_mask.glb` | 13,289,560 B，mesh定义295600三角形，5 primitives | 连续曲面、normal/UV/tangent、近景LOD/精确leaf参考 |
| `examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb` | 7,990,584 B，mesh定义72137三角形，798 primitives | 多模型/材质、小任务、实例编辑、转向、批量读与共享 |
| `examples/assets/neighbourhood_city_modular_lowpoly.glb` | 84,382,524 B，mesh定义415293三角形，1321 primitives | 第二种实例/空间分布，验证稳定世界和调度扩展；仅Dungeon未覆盖多模型行为时补跑 |

以上三角形由JSON accessor count统计mesh定义，未解码BIN、未运行模型，不是去重几何量或场景实例展开总量；很多文件bytes含其他资产，不能当几何压缩率。默认集中跑前三个，城市作有明确覆盖缺口时的补充，避免所有模型×所有开关矩阵。已有prepare脚本可能同时启动其他流程，执行时用新统一编译器明确输入/输出，不盲跑会下载/改写源的prepare。

### 集中检查覆盖与停止边界

只保留与新机制直接相关的四组检查：

1. **内容/算法**：固定pin clod对照、完整source leaf/重复occurrence/placement、normal/UV/tangent/材质/边界、退化/非流形、空输出/多terminal、G/Q独立decoder、resume/损坏/部分shard；新链同输入确定性。基础合成反例与真实资产互补，不建立庞大新测试框架。
2. **GPU cut/容量**：三层A/C驻留B缺、小图的全部部分到页状态/顺序、多父/多root；SSE/near/shear；node/group/meshlet压力和root恢复；最后cut先于depth、recovery范围F；depth/ID/normal与exact leaf reference。黑线/碎点按关occlusion→leaf参考→LOD切换→material分层定位，不能靠AO/AA掩盖。
3. **生命周期/接线**：readPages真实batch、共享取消、late completion、map abort/retry、fence后free、slot generation、device loss、全部消费者、material通知、journal重放、Scene/View共享；一次完整加载/转向/返回/销毁证据包含资源账本。
4. **成本/画质**：同1080p/SSE2基础光条件，首覆盖/收敛/steady与turn分开；CPU阶段与主线程long task、GPU timestamps、Range/unique/overread/IO缓存条件、root/ancestor/work/retired峰值。效果消费者做必要接线检查，不再把所有效果组合全矩阵作为此次Geometry前置。

目标：稳定frame没有世界全量snapshot/repack，容量内delta无workset重建，normal/material/coverage无未解释缺口；常态无overflow与quality-target-unmet；主线程不出现由大同步准备造成的秒级停顿，队列不被过期工作长期占用。它们是待测目标，不预填通过。FPS/cook时间只报告真实数值和条件，不预承诺60FPS/3分钟。

若验证发现算法/覆盖/生命周期/能力错误，必须修复，不能写“欠集成”。若小资产正确而GPU raster/ancestor税/最大单模型长尾仍无大规模证据，交付明确限制与最小后续测量，停在本模块边界；不擅自启动Zorah或新软件raster/透明工程。用户后续完整Zorah若失败，保留原包和证据，按根因分类而非继续调低参数。

## 15. 相对旧提案与参考分析的明确变化

同意并保留：固定meshoptimizer内核、全terminal roots、Geometry/Query/身份不删、稳定实例目录、readPages贯通、延迟feedback、有界背压、payload→map→fence、全部consumer原子切换。

修改：直接复用clod的前提从“可能需要Surface collapse回调”收窄为真实存活字段；退休六域直接删除。物理resident与effective组分离，祖先pins/叶端退休保证cut。root fallback明确R/M/F、实例失败位、独立root枚举、先最终cut后raster，不能只在队列满时补一段root draw。Query由默认整asset exact切换到真实domain工作集，仍保exact/unknown。

撤回：2–3GiB固定几何池默认、默认全部bootstrap常驻假设、上游/硬件数字可直接推本机性能、固定128工作路径尚未分桶的过时判断、“旧包必然完全直接兼容”的无条件承诺、执行计划中自动完整Zorah重跑。此次不引入meshlet codec新格式、位置/UV额外量化、foliage dilation、软件光栅或impostor。

参考附件中采纳：持久Native会话、decoded view cache竞态提醒、内存准入/长尾、CAS可信边界、resident与pending分离、IO/decode/ready/upload信用、growth overlap。不同意其最终“总体无需替换、只重构scheduler/residency、先建benchmark”的范围；这会保留当前锁/误差/世界publication/cut依赖/Query缺口。Provider零拷贝与现有raster buckets按实际源码修正，不能照抄它的推断。

上一轮已审完整链路；本次把其方向补成有明确状态/容量/失败传播的设计，不能把上一轮长审查当已完成实现规格。最容易再次遗漏的是web-cook双内核、普通Mesh/GLB、材质可变array通知、GI exact Query生产接线、shadow独立需求、透明能力真实边界、final cut之前的temporal raster、device/lease/generation/fence，以及最终work下游派生容量。本设计把它们写进同一生产切换闭包。

仍需未来实测的最小问题：小资产新链是否正确；祖先pins与多roots实际税；最大模型clod/ID glue长尾；HDD物理局部性与首次覆盖；真正GPU遍历/raster/shading占比；旧包完整兼容和全场质量；Zorah转向与稳定性能。前三个小资产不能回答后四项，缺证据就保持未证明。旧包能保留使用和对照，但只有recook才会修新简化/边界/属性profile；只修一两个CPU热点有价值，无法完成此次完整重构目标。
