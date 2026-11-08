---
id: eengine-geometry-cook-runtime-reconstruction-execution-2026-11
state: history
verifies:
  files:
    - docs/design/eengine-geometry-cook-runtime-reconstruction-2026-11.md
    - engine/tools/asset-core
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/src/assets/geometry-product
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu
    - engine/src/render
    - engine/src/shaders
    - engine/src/material/StandardMaterial.ts
    - engine/tests
    - validation
---

# Geometry 统一重构执行计划：连续实现、一次切换、集中闭合

> 2026-11-07：本文转为历史，原有通过、失败、性能窗口和未完成资格原样保留。未来实施只见[新设计](../design/eengine-virtual-geometry-reconstruction-2026-11.md)与[新执行计划](eengine-virtual-geometry-reconstruction-execution-2026-11.md)。本文所说“已切换/完成”只描述原闭包，不能用来证明新 G5/Q5、层次恢复、ABI5 或 packet 已实施。

## 当前状态和授权

### 2026-11-07 GPU执行成本三个闭包（最新结果）

按当前设计新增GPU成本审查节连续实施，不使用子agent或设计skill。旧包/cache不改写，
不跑完整Zorah；小模型与现有11GB包集中同条件验证，所有原失败保留。

|闭包|完整切换范围|状态|
|---|---|---|
|工作描述符|40B MeshletWork producer/CPU ABI/candidate/final/root、解码、main/recovery/MASK/Surface/透明/VSM/Query接线、capacity/reset/退休|已切换唯一生产链；原逐角点Product目录解析依赖已删除|
|剔除及准备|meshlet保守视锥、共享group状态/并行prefix、成功配额的紧凑顶点准备队列、真实triangle分桶、两阶段恢复|已接通；GPU边界、完整cut与准备命中/miss相同HDR通过|
|需求与物理寿命|成员缓存资格/asset pins分离、无引用有界缓存/压力驱逐、真正退出/fence/abort/device loss|已接通；CPU压力驱逐/多World、真实取消/重试/设备恢复/退出通过|

三个闭包全部接通后集中build及必要语义/真实GPU；先小模型，后同一11GB包1080p/DPR1/
SSE2/双方向光/列明效果关闭，五机位FPS与GPU各阶段分开窗口，对照保存的源depth/覆盖。
需要cook语义变更时才独立新目录重算相同358M输入。本轮不改G4/Query4/OEGPACK5或recipe，
因此不重新cook；旧包保持只读。没有使用子agent或设计skill，没有跑完整Zorah或全库测试。

最终证据：[本轮报告](../../.local/geometry-gpu-execution-20261107-01/report.md)、
[完整对比JSON](../../.local/geometry-gpu-execution-20261107-01/comparison-final.json)。
最终source SHA256为`a079aa8de39e5e902c1145cbe7c36cc64ce96fbfec4d1e57ecca751e461461eb`，
新鲜build:test、production typecheck/Vite/声明构建通过。38项明确选择的CPU合同通过；
不将它们与此前不同快照或重叠检查相加。真实GPU Product生产材质/阴影、完整cut、65个
handoff边界、source生命周期、exact Query/GI通过。准备命中与强制miss HDR最大差异0，
近裁面两路径最大差异0；材质数值仍使用原0.002阈值。

|机位|旧→新持续FPS|旧→新GPU command P50(ms)|新帧间隔P50/P95(ms)|旧→新view-settled观察(s)|
|---|---|---|---|---|
|建筑|7.23 → 27.22|139.94 → 37.13|35.40 / 52.40|86.95 → 79.64|
|庭院|7.56 → 28.96|133.15 → 35.33|35.20 / 36.50|42.51 → 39.85|
|植被|54.81 → 56.76|17.74 → 6.10|17.60 / 18.30|6.03 → 4.02|
|反向|10.53 → 38.42|95.26 → 26.30|18.50 / 35.90|131.23 → 44.71|
|返回建筑|7.27 → 26.59|138.56 → 37.05|35.50 / 52.90|94.97 → 4.03|

每站持续FPS/CPU为30秒窗口，GPU为之后独立32帧timestamp窗口。建筑GPU均值
140.625→37.536ms：绘制pass99.181→25.734ms，Product展开20.503→1.433ms，
主顶点准备全部阶段11.157→0.794ms，Surface2.818→2.292ms。绘制pass包含VS/图元/
裁剪/光栅/深度，不冒称纯光栅单元。稳定同步render CPU P50 0.90→0.80ms，不是总进程CPU。

第一轮五站在`runtime-11gb/`：描述符/剔除/紧凑准备改善建筑到18.69FPS，但展开仍20ms。
据此本闭包内进一步删除全局CAS重试，admission证明visible capacity×128不溢出u32；
atomicAdd ticket与atomicMax发布连续成功前缀，溢出仍整实例root恢复。最终五站在
`runtime-11gb-final/`，不混拼两轮更快样本。小模型最终56.75FPS（旧56.91，约56Hz rAF
限制），GPU command P50/P95 3.121/6.655ms（旧3.424/6.825）；不宣称显示FPS增加。

**覆盖和画质边界**：复用同一原始glTF独立source-depth，显式核对相同输入、包、near及
viewProjection。建筑/庭院/植被各2,073,600像素与旧runtime逐点比较：深度变化0、新增缺
覆盖0、新增覆盖0，非法VisibilityKey 0；已查看最终建筑和植被截图。原源对照缺覆盖比例
0.2302%/1.3670%/1.7950%原样保留。没有因新剔除丢几何，也没有证明原薄边、庭院缺口、
BLEND及平滑法线/材质光度全部正确；qualityEvaluated保持false。

**成本与退出**：返回建筑时累计Range返回1.502→1.013GiB，admission421→205；Range不是
物理HDD读取，未认证冷盘状态。历史缓存增加显存：几何池+metadata约851.15→1276.17MiB，
实际Product候选/final owner约141.94→240.25MiB，准备索引另约4MiB。legacy
`memory.allocatedBytes`只是GraphicsContext小计，不能当整renderer。相同快照的互不
重复ResourceAccounting与Geometry账本合计约1.253→1.769GiB，纹理为估算且不含驱动/
外部资源，不是GPU利用率。11GB退出contents/cachedContents/leases/sharedProducts和
metadata usedRecords均零，205 admissions对应205 retirements；Product真实GPU oracle
仍要求Renderer.destroy后实际GPU API登记分配0B。

**原失败保留**：初次取消断言为旧错误文案；GPU修复旧56B最小绑定、recovery pipeline
布局与LOD/format位提取。旧handoff夹具补齐effective位/active domain/当前final queue和
保守缩放等值条件；6-word/24B消费和计账表示迁移至统一40B ABI。旧Product oracle的
“空场景销毁设备池”表示断言迁移为全部内容/缓存资格/metadata引用归零，Renderer.destroy
后的真实分配归零断言仍保留。全部原失败JSON未覆盖或删除。

**停止边界与剩余目标**：三个授权闭包已完成接线及集中验证，取得上述同条件性能改善；
不宣称大场景60FPS或整体画质达标。建筑仍27.22FPS，绘制pass占GPU均值约68.6%；
首次收敛仍79.64s，转向最坏间隔847ms，加载/转向尚未全部达标。后续应分清顶点拉取/
变换、图元吞吐与微三角形成本，再决定indexed/唯一顶点分批或完整hybrid profile；
不能直接启用未闭合的软件光栅草稿，也不能通过提高SSE或删属性掩盖。

### 上一轮全链审查后的连续实施与基线（保留记录）

用户授权先纠正本设计/执行计划，再连续完成以下三个闭包；全部消费者接通后集中验证。
开始HEAD为`04e32ee9018f100df8c7360e13f81e453af5f56f`，176项既有改动原地续作，不重置。
下文“闭包已完成”只指此前小样本阶段，不代表本轮大场景、性能或画质资格。

|闭包|完整交付与应删除依赖|本轮状态|
|---|---|---|
|离线与产品|源不可变lease、import身份索引、真实内存承诺、依赖就绪组装、顺序发布与共享当次验证；Render/Query读取及驻留解耦，迁移所有producer/reader/verifier|生产接通；小模型完整新cook/独立验证及最终glue几何产物等价通过，未重新测358M cook|
|持久世界与生命周期|authored实例不随View demand删增；readiness字段更新，同帧一致快照；撤场先取消未提交工作再drain/fence；main/shadow/Query/material/motion/device loss全部接线|小模型与11GB包实际运行/转向/卸载完成；GPU取消/共享/恢复通过；转向与返回性能未达标|
|cut与最终消费|完整root最低容量、失败传播、分块并行root恢复、唯一final queue及全部下游容量/版本/退休；删除被替换消费者|独立GPU边界及main/shadow/Query通过；11GB五机位无overflow/invalid，独立源深度对照存在差异，画质未认证|

本轮工作证据使用全新`.local/geometry-audit-closures-20261107-01/`，Native工具在其`bin/`
中生成，未覆盖旧工具、包或缓存。已接线包含源/工具与release会话lease、语义import索引、
依赖cohort流水线、跨阶段Native commit账本、G-only/Query升级（含OPFS）、Model/RenderSource
geometry scope、持久待驻留行与独立appearance profile列、同帧hierarchy快照、可取消frame事务、
并行root恢复和提交前容量预检。GPU Instance内部ABI升至10；OEGPACK5/Query4不变。

首轮`targeted-tests.log`保留110项中的8个失败；不追认为通过。新增的源lease/缓存索引、
实例行稳定与取消事务已运行；测试表示已按新设备池寿命、Worker宿主和mock就绪接口迁移。
最后结果见下节；编译、CPU检查和成功退出不代表大场景性能或画质达标。

#### 集中验证与最后一轮Store纠正（2026-11-07）

`closure-tests-03.log`中147项明确选择的CPU合同/单元检查通过；未运行全库测试。
`gpu-cut.json`通过正常、空输出、失败/overflow、完整root恢复与reset；
`gpu-lifecycle-final.json`通过publication/frame abort、准备中释放、late withdrawal、
跨Scene Query隔离、同facade device恢复与GLB Worker生产链。
首次lifecycle失败保留在`gpu-lifecycle.json`：旧oracle要求空内容时设备池必须销毁；
现改为检查contents/leases/metadata引用和全部metadata usedRecords归零，设备epoch池
容量由device owner保留。没有放宽内容退休或fence要求。

`gpu-shadow-closed.json`通过实际main/shadow分离、主视锥外caster、alpha、transform、
abort/retry与dirty tile消费。此前shadow失败完整保留：诊断fixture未跟随rebind更换
采样buffer，误读disabled sink；fixture默认far生成16km外层clip，合法包含5km控制
caster。已使采样覆盖prepare/rebind，并固定fixture far=64；原物体/宽范围控制保留，
未修改生产视距、阴影质量或断言容差。
`gpu-query.json`通过真实Cornell exact Query/GI、转向/返回和卸载重载。

完整Dungeon输入7,990,584B、72,137源三角形、798 primitives/实例、25源图。
全新目录完整cook及独立验证260.972s，包ID
`36f7534966be9f0b35fa4522df7955facf99744aeca33e1b16834339826eeda2`，
14 Geometry Products/77页/798实例/6,318,781B，`qualityEvaluated=false`。
原始`cook-timing.json`的初始textures-ready标记存在undefined相等的计时脚本错误，
不使用该字段计算阶段：按原始进度完整纹理阶段约188.15s，发布6.46s、accounting
0.215s、独立验证1.090s；完整几何阶段约63.77s，包含反复小事务等待。

最后一轮纠正采用build期geometry producer租约、复用有限工作目录与无payload import
索引；已sealed extent不再flush无关batch。`producer-closure-final.log`25项通过，
含跨进程/崩溃恢复、依赖提交、取消drain、缓存身份与源lease。
同一完整Dungeon在第二个全新CAS中重新执行798次真实import/LOD和14个pack组装，
`geometry-after-02-timing.json`记录7.0595s、父Node mkdir71/rm16/fsync56、9个工作路径。
此口径为geometry-only，含catalog建立，不含未受影响的纹理、发布、整包独立验证；
不能冒称新的完整cook时间，也不与先前各段简单拼接。
`geometry-after-product-equivalence.json`证明798个LOD blob和14个完整Native pack的
SHA256逐一相同，已实际运行和独立验证的完整包仍代表最后glue的几何结果。

同一小包实际1920×1080/DPR1/SSE2持续30s为56.91FPS，帧间隔P50/P95
17.60/18.30ms，CPU同步render P50/P95 1.00/1.50ms；转向与返回约56.97/56.87FPS。
另一个10s CPU-profile窗口为56.14FPS，不能替代无profile窗口。独立64帧GPU
command span P50/P95 3.424/6.825ms，scope sum 3.288/6.543ms。
约56Hz rAF限制、browser进程CPU与GPU时间分开保存，不能相减推算未采样阶段。
截图已经检查、无GPU错误且卸载引用归零；没有独立源图像质量资格，不能据此宣称
Zorah的全部黑线、碎点与覆盖已修复。

#### 现有11GB包实际运行结果与未达标项

固定子场景仍为358,189,766源三角形、2,826,094,368按原放置展开，现有11,011,057,413B
包及ID`6b898073dfee054fdd5a3631895b8aa54b497a92eff49cf19da89b45e5994fb4`只读。
原目录3347 nodes、3728 primitive placements，release合并为3692 placements；没有
通过减少输入或隐式提高SSE得到数据。1920×1080/DPR1/SSE2、两方向光，VSM/SSSR/AO/
GI/Bloom/FSR3/jitter关闭。使用原配置4GiB可增长G池上限，实际分配远小于上限。

`runtime-11gb-comparison.json`和`runtime-11gb/`记录五站实际测量，墙钟579.02s。
初始化到首个已完成GPU帧3636.60ms，目录attach1143.70ms；这些不是全部几何已准备。
authored世界目录3728行始终完整，已展开GPU行是已知child资产的持久行，不把未首次
展开的metadata冒充已准备；每站最后pendingModels=0且达到view-settled。

|机位|机位停止后到view-settled观察结束(s)|30s持续提交FPS|帧间隔P50/P95(ms)|同步render CPU P50/P95(ms)|另32帧GPU command P50/P95(ms)|最终meshlet work|
|---|---:|---:|---:|---:|---:|---:|
|建筑|86.95|7.23|141.10/143.10|0.90/1.20|139.94/150.37|923200|
|庭院|42.51|7.56|139.30/142.50|0.90/1.30|133.15/136.62|966605|
|植被|6.03|54.81|17.60/18.60|0.90/1.20|17.74/20.68|81938|
|反向|131.23|10.53|89.10/106.60|0.90/1.20|95.26/100.56|632192|
|返回建筑|94.97|7.27|140.90/143.30|0.90/1.30|138.56/142.29|923013|

GPU窗口和FPS/CPU窗口独立，不相减、不把同步render冒称总进程CPU。建筑30.087s窗口
主线程CPU0.879s、页面renderer进程CPU1.950s；browser GPU进程CPU1.327s是CPU调度
时间，不是GPU执行时长。建筑GPU scope均值：NativeVisibility光栅99.186ms、Product
展开20.680ms、主阶段FrameGeometry准备11.157ms、Surface2.818ms。最终cut复制只有
约0.164ms的单帧示例，不是20ms展开的主要来源。硬件光栅/巨大微三角形工作量已成为
有timestamp支持的瓶颈；不能继续以“CPU高/GPU低”猜测并盲加prefetch或线程。

转向10s窗口实际5.14/15.88/7.60/8.09FPS，最差提交间隔2.119s，仍有long task；
不能将稳定render0.9ms解释为转向CPU开销已全部解决。五机位完成后累计Range返回
约1.502GiB，17737次取消，3条过期反馈；HTTP返回字节不等于物理盘读取。
返回仍需94.97s与源码中的“最后Model demand退出后释放Product”一致：持久实例行
保住了身份，但没有保住已不被引用Product的物理页/metadata。最终421次admission/
retirement说明存在重开成本，不能宣称页面预算没有满就会自动保留历史视角。

几何分配含metadata当前峰值观测约851.15MiB（上限4GiB），已记录总场景资源约
1032.37MiB；两者范围不同，均不是GPU利用率或驱动实际专用显存总量。
`runtime-unload.json`中content/model/instance/locator/inflight全部归零；publication
contents/leases/sharedProducts=0，所有metadata usedRecords=0。设备epoch池留到
renderer.destroy，由同一owner销毁；无挂起、GPU错误或内容泄漏。

性能判断：**本轮修好了实际加载失败和退出不闭合，没有达到大场景实时性能目标。**
当前GPU分配有界、五站settled、无overflow/invalid只证明对应合同；不代表合理的最终
几何工作量、转向延迟、画质或完整Zorah资格。原失败没有被这批结果覆盖。

#### 独立原始glTF深度/覆盖对照

运行时所有owner退出后，新独立device每次只上传一个原primitive，直接解码原始
压缩glTF POSITION/index和全部原matrix，不读cooked叶片。所有原nodes已显式matrix，
输入只有POSITION、triangle-list，无纹理；逐primitive conservative frustum拒绝，
保原double-sided/mirrored winding及常量alpha-mask。三个视角合计处理567 primitives、
277,491,078独特源三角形，按放置光栅2,257,559,344三角形，53.94s；不计入运行性能。
原始source-depth、实际depth/VisibilityKey、差分图与描述性数值保存在`source-reference/`。

|机位|源覆盖而运行时无覆盖像素/源覆盖|其中源内部缺覆盖像素|reverse-depth相对误差P95|线性view-depth误差P95(场景单位)|
|---|---:|---:|---:|---:|
|建筑|3416 / 1483818 = 0.2302%|601|0.000708|0.00762|
|庭院|18052 / 1320509 = 1.3670%|4740|0.004357|0.04030|
|植被|28293 / 1576171 = 1.7950%|4839|0.015139|0.07691|

`coverage-distance.json`补充：上述源独有像素中，建筑3192、庭院16101、植被28088
在2像素内有运行时覆盖；16像素内仍无覆盖为0/11/0。它描述薄边差异集中情况，不能
将所有差异解释成允许的SSE或据此删除断言/修补像素。庭院较远缺口、透明BLEND的
参考语义、dilation覆盖和LOD误差仍需进一步分类；尚未证明所有黑线/碎点成因。
原始源的几何面法线图也有高频结构，不能把源自带细节全部误报为页缺失。参考颜色
是面法线，不是native材质/照明/平滑法线数值oracle；本轮不提升qualityEvaluated。

#### 当前停止边界与后续依赖

三个授权闭包的生产owner/消费者接线和本轮集中验证已完成；大场景性能及参考画质
资格明确未关闭。当前未发现必须改变cook数据语义才能解释加载的证据，因此没有
重cook358M或完整Zorah；旧包可由唯一reader继续消费。不能用7.06s小模型几何子链
推算本机358M全cook时间，也不能说原43m43s全链已实测改善。

最终`build:test`认证source hash
`f9a36ad3d908cfe872eae4c1f8616c453ff40d240200c2ef47d42247a7897ac0`，
production typecheck/build通过，`git diff --check`无错误。实际GPU/运行测量对应
source hash`0dc6aedeb1af94777e6736ca0210fdfb488cd90a68c6ecf72a5d24e74f0fc9ba`；
之后runtime源码仅移除`GpuShadingProgramAbi.ts`两处空白行，Node工具/oracle格式化及
文档记录不改变测量行为。未为此重跑全部测试或修改原始artifact的build identity。

下一次性能/画质闭包应由这些实际结果驱动，并在本唯一设计内继续，不添加第二链：

1. 稳定Product metadata/admission与按asset当前demand/pins彻底分开；物理G缓存受总账
   和LRU压力回收，而不是最后视角lease退出立即整Product撤销。保留无consumer最终
   退出清空、Query/fence/abort/device loss；不得无界留全源或让Loader持有GPU。
2. 先用已捕获VisibilityKey/原depth区分薄轮廓、真实缺覆盖与透明语义，关闭来源不明
   的较大缺口，再决定是否修改真正recipe/重新cook同一358M。不能先降低质量掩盖。
3. GPU优化必须减少实际候选/微三角形及重复解码成本，按现有G4 meshlet bounds检查
   细粒度保守剔除、布局/内核访问；完整覆盖和正常/overflow消费者一致后再集中复测。
   新软件光栅、误差profile或拓扑分割均不在本轮悄悄引入。固定场景/SSE/质量不变，
   全部成本和失败证据继续保留。

原始358M证据：`.local/zorah-358m-throughput-20261107-01/report.md`。LOD准备229.07s，
组装464.54s，完整43m43.58s；包11,011,057,413B、210产品、53,963页。运行在约5s内因
807活动实例/685旧绑定边界失败；没有合格持续FPS、GPU时间、源画面对照或退出结果。
失败后的清理等待不得算细化收敛；包内ID双射不得称独立源几何比较。

集中验证只在三个闭包接通后执行：新构建和必要独立语义/生命周期→仓库小模型完整cook与
实际渲染→现有11GB包的初始化/完整粗覆盖/收敛/持续帧率/CPU与GPU分口径/转向返回/退出。
只有几何语义改变时，独立新目录重算相同358M子场景。所有原失败保留，不跑完整Zorah，
不动旧包和cache，不用子agent和设计skill。停止边界是本模块闭合及真实结果报告，不自动
扩展到其他模块、软件光栅或完整Zorah。

以下记录保留为历史阶段证据，不能覆盖本节当前状态。

2026-11-07追加授权：固定Zorah完整mesh861/29/114，先保存中型完整闭环基线，再连续修计算/输出信用、内存准入和植被粗层，最后同条件复测。取代下文“不启动任何Zorah子集”的旧范围，仍不执行完整Zorah，不修改旧包/cache，不使用子agent或设计skill。本轮证据目录`.local/zorah-mesh*-before-20261107-01/`和`.local/zorah-pipeline-fix-20261107-01/`；实际结果在本节补充。

三个连续闭包已完成：固定基线；Native/Store/scheduler/canonical/Web消费者切换；集中构建、信用/store/leaf/Query语义生命周期验证和三个样本复测。未修改旧包/cache，未执行完整Zorah。代码仍未提交。

本轮结果：`.local/zorah-pipeline-fix-20261107-01/report.md`与`comparison.json`。三个样本均完整新缓存cook→组装/压缩→发布→独立逐页Geometry/Query/source coverage验证→可见硬件WebGPU加载/渲染/转向返回/卸载；全部叶三角形和原始放置保留，GPU工作无overflow/invalid。1920×1080/DPR1/SSE2，列明效果关闭，after相机复用before，未提高SSE或增加实例。

|完整mesh|cook+验证墙钟(s)，前→后|内部LOD累计(s)|root pins页|场景prepare(ms)|近景GPU command P50(ms)|
|---|---|---|---|---|---|
|861，374507三角形|50.51→55.53|0.67→1.29|74→2|2665.70→2098.70|5.37→4.80|
|29，3275712三角形|74.30→74.19|10.19→10.07|24→24|2389.10→2316.30|3.47→3.59|
|114，2441467三角形|66.80→65.15|6.35→6.86|230→10|3031.20→2152.20|6.13→5.18|

近景30秒提交窗口含统一1秒预热后的可能初期细化，FPS约56.7–56.9、间隔P95约18.3ms，不能据刷新限制声称GPU无差异。GPU独立32帧timestamp，CPU同步render、主线程TaskDuration和全browser进程CPU分别记录。中远景、转向返回也保留原始结果。第一次leaf远景采样3.43→6.25ms且未改动全屏pass同时变慢，未删除；针对该疑点ABBA复核旧3.83/3.78ms、新3.48/3.28ms，没有复现该稳定退化。tree远景首轮5.67→2.90ms。缺GPU锁频/更长交错样本，不晋升正式百分比性能资格。

MI_Leaves原611个terminal、10168320B payload降为1组1568B，完整mesh861 root decoded10394464→2304B。现在生成更多必要粗层，其完整包12.89→22.33MiB，decoded geometry及近景历史驻留增加；不冒称压缩率或总bytes改善。tree保留4079个跨材质接触顶点，root decoded9398352→427552B；其包72.63→69.36MiB。边界面积补偿未删上游接受/拒绝步骤，源exact叶未改。

计算与存储分离、总commit只计一次、输出硬上界及原位封存均已落地。mesh29的139122320B大域不再第二次写入segment；小文件仍batch。多输出action也逐个原位封存大输出，同一manifest/extent合同，无另一套consumer。样本仅1–2任务，不能由这些墙钟证明大场景多核吞吐提升；每个样本仍花约42–45秒完整源hash/recheck，未减少必要身份和独立验证。

实际检查：production build与test-build通过；Native74构建输入hash/二进制一致；C++内核oracle（dilation快照、leaf不可变、contacts、bounds及原数值检查）通过；portable/pthread真实artifact身份/语义8项；离线semantic/checkpoint19项；credit/store/WebABI16项；最终多输出封存/credit/contact13项；空间分片映射既有语义；真实GPU`source-lifecycle`passed，独立Query snapshot、abort/retry、撤回、同facade设备恢复；三样本卸载model/metadata/locator/inflight为0。

保留原失败：新helper的strict索引错误已修；ABI9/8 fixture golden、旧simplifyWithUpdate字段、旧Dungeon路径迁移到ABI10/现存profile并通过，未改数值容差；新增contact fixture属性数量、index类型和零实例错误修正后独立预期仍为[1,0,0]；180帧诊断请求被capture byte ceiling拒绝，后续用固定32帧预算，不提高生产几何容量。原始失败日志与后续结果分别保存。

资格边界：本轮没有完整Zorah吞吐/峰值/运行结果，无物理冷盘或本进程物理I/O量测，植被面积的完整参考画质未认证；同机位近/远截图未见资产整体消失不证明所有高频锯齿、黑线、碎点已解决。旧OEGPACK5/Query4包由同一reader实际加载（ABBA），新producer身份不伪造旧cache hit。未恢复旧production owner或增加fallback。

2026-11-06的设计审查时只改文档；随后用户授权实施。2026-11-07工作区已切换新链及消费者、删除旧生产producer，完成本轮构建、小资产和集中消费者/生命周期闭合及失败修复；**不具备十亿级性能或完整源图像参考质量资格**。实际HEAD仍为`04e32ee9018f100df8c7360e13f81e453af5f56f`，改动尚未提交。初始干净工作区不代表当前状态。没有使用设计skill或子agent。

用户随后已明确授权按本设计连续实施新链、全部消费者、删除旧依赖和集中小模型验证。按下列三步连续完成，不再沿旧U0–U6逐阶段测试/审批。步骤内部允许临时断链，允许为排错做相关编译；不每小项跑一套测试，不先另建benchmark平台，不借旧测试强留新旧owner桥。

旧完整Zorah包`.local/zorah-capacity-fix-20261104/release`及ID`4040a784928c4ae97acd3cf53510cf69510ec19f6595f0c032c57d97474999a0`原位保留。源、cache、checkpoint和原失败证据也不自动删除/覆盖。**本计划的集中验证使用仓库其他模型，不自动启动约10GB Zorah的cook、重包、扫描或运行；完整Zorah留用户后续验证。**

## 1. 连续实现完整新链

### 2026-11-07 实测后连续完善（本轮闭合）

本轮重新核对HEAD `04e32ee9`及160项已有工作区变更，不重置。用户授权更新现有设计并连续实现三个闭包、原子替换删除旧依赖，全部接通后集中小资产验证。不是新设计skill流程，不使用子agent，不跑Zorah，不动旧包和缓存。诊断基线为`.local/dungeon-diagnosis-20261107-01/report.md`，不得把旧恢复组装/串行GPU采样混入新性能对比。

| 顺序/闭包 | 完整交付 | 当前状态/验证 |
| --- | --- | --- |
| 1 cut覆盖和常态成本 | 零选中不误标失败；正常索引复制/失败WG压实→root恢复→唯一final queue；main/shadow、质量状态、capacity、abort/reset与实际GPU回归 | 已接通；真实GPU零粗层/非零细层、overflow/root、普通Mesh/Product/main/shadow/reset通过 |
| 2 离线构建 | 单Store segment/commit/extent合同；计算与durable交接、所有checkpoint/assembly/publication/image消费者；无操作mips和有界buffer复用；删除小文件事务依赖 | 已接通；segment/extent、checkpoint、publication、完整Dungeon验证通过 |
| 3 增量目录/asset激活 | 稳定目录delta、局部引用/材质准备；product共享与asset激活lease分离，Worker派生profile；普通Mesh/GLB/shadow/Query、撤回、共享、恢复和退休 | 已接通；目录容量/delta、asset共享/取消/退休、Query/GI、真实device恢复与GLB通过 |

#### 本轮实现结果与证据

HEAD保持`04e32ee9018f100df8c7360e13f81e453af5f56f`；修改仍在工作区，未替用户提交。本文下方原有记录保留为此前阶段结果，本节是本轮增量的最终记录。

1. **cut**：合法count=0不再标记instance failed；无overflow路径按原index复制，失败路径64线程prefix/每WG一次reserve，独立完整roots恢复，main/shadow沿同一final queue。真实hardware GPU `gpu-cut-final.json`通过正常、empty、invalid、overflow、hierarchy overflow、reset及两层refine链：同实例coarse零输出时两个instance都保留fine group。未改SSE或减少work。候选/final ABI、容量与qualityUnmet保持。
2. **离线**：删除loose blob/receipt写入和物化API，保留唯一segment store；Native domain reader/manifest、prototype JSON、checkpoint、assembled restore、image和release writer全部使用extent。计算完成receipt显式defer后批耐久，checkpoint只在flush后生成。image无操作mips引用decoded输出；每构建有界持久image worker，codec仍原profile。未接入raw libavif，避免未经证明的颜色/profile改变。
3. **目录/asset**：authoring node/source map使用稀疏undo，独立轻量目录键索引处理候选中止和迟到撤回。32B目录行delta，稳定model slot/满容量合法替换，扩容与内容引用等最后fence。geometry profile masks在Worker按Product派生；Model的localAssets限定root lease和实例/profile遍历。实例增删但appearance domain不变时复用material/profile数组和native appearance，真正材质/纹理改变继续原owner。根页activation在隐藏payload→整批location/effective提交→Model complete之间有取消回滚；兄弟lease独立，退休页重新激活等最后fence。首帧前后growth都使用既有容量事务，没有新增提交owner。

验证记录在[本轮证据目录](../../.local/geometry-reconstruction-final-20261107-03/)：

- fresh `build:test`、TypeScript检查、`npm --prefix engine run build`通过（`build-final.log`及最后priority修正后的`build-closed.log`）。Native二进制在独立`.local/geometry-reconstruction-20261107-02/native/`编译成功，没有覆盖旧binary。
- `store-final.log`：8项，通过segment认证/去重/compute-vs-commit/输出引用/abort/retry/跨进程crash，包含超过64MiB canonical image读取准入。
- `checkpoint-final.log`：9项，通过官方Range CLI prepare/resume、纯assembly、损坏/源身份/取消、串并行字节一致与缓存消失；`contracts-second.log`中publication/accounting相关7项通过，完整独立verifier保留。
- `semantic-first.log`中7项存活语义先通过；旧canonical文件/固定32位容量/必有parent假设迁移后，`semantic-affected-2.log`中domain边界及seam terminal/连续属性实际parent共4项通过。leaf属性由源GLB accessor独立读取比对，未放宽oct/half/UNORM容差；原接缝输入覆盖保留。
- `asset-lifecycle-final.log`23项通过，含单asset/兄弟root/最后引用、abort后映射保留、retiring fence后重激活、取消隐藏activation；`root-growth-final.log`首帧前growth通过；`priority-final.log`证明单页reader保留AbortSignal/priority，批读继续原合同；`directory-capacity-final.log`13项目录/Scene回滚及65536 slot合法替换通过。`closure-final.log`中的RenderWorld 19项通过；当次growth fixture的16B容量假设失败保留，改成真实32B占满bank后独立重跑，不改生产断言。
- `gpu-query-final.json`真实Cornell exact Query/GI通过；`gpu-lifecycle-closed.json`在最终runtime source hash `d480b9048d263dd510800ed2c03f087b87096f4ac1cc01ab858ea32b9d30f955`通过publication/frame abort、late withdrawal、准备中释放、跨Scene Query隔离、同facade device恢复与GLB Worker新链。

**失败未覆盖**：`contracts-first/second/affected`保留早期编译/旧consumer文件假设及目录游标失败；`gpu-lifecycle-final.json`首次真实late-withdrawal失败，根因是仅查回滚CPU nodes而遗漏轻量目录候选，已补独立回归并由`gpu-lifecycle-retry/last.json`证明。没有把它归为“只欠集成”。

#### 小资产成本、最终代码范围与停止边界

| 口径 | 之前独立Dungeon诊断 | 本轮完整新缓存样本 |
| --- | ---: | ---: |
| 入口→独立完整验证 | 293.99s | 181.40s |
| primitive import→LOD→CAS | 82.38s | 6.85s |
| 页面组装/压缩/CAS收尾 | 7.05s | 3.05s |
| 源图canonical→AVIF及产物 | 184.63s | 165.37s |
| 发布 | 4.15s | 3.76s |
| accounting | 0.54s | 0.53s |
| 独立验证 | 1.73s | 1.06s |

本轮样本为[完整cook计时](../../.local/geometry-reconstruction-20261107-02/cook-timing.json)，物理冷盘未证明，启动目录阶段还受OS缓存/工具校验影响，不能把约112.6s总下降全部归因算法。相同父Node hook在之前几何阶段记录2450次sync；本轮整个父进程69次（不含texture子进程sync），不等于物理写盘/寻道。新图像细分24次实际AVIF调用累计277.41s、PNG转换累计6.15s，两个image worker重叠，均不能与165.37s墙钟相加。没有降低quality。

最终offline代码追加了大图显式读取上界后，在全新`.local/geometry-reconstruction-cook-20261107-05/`重做；第20图时本轮并行`build:test`重建共享`.test-dist`导致ENOENT，原`cook.log/cook-events.jsonl`保留，属于验证操作冲突。随后串行在**本轮新目录**复用已提交结果，`resume.log/resume-timing.json`完成发布和独立验证，42.54s仅是恢复流程，不作为冷cook性能。最终release ID `6d4ac766910d94e8f6d51451a25c5c9e601bd42e5e3428a85493ad5feaf1c9c9`：14 Products/71页/798实例/72,137 source leaf triangles，qualityEvaluated=false，旧包缓存均未触碰。

[持续运行数据](../../.local/geometry-reconstruction-runtime-20261107-04/summary.json)使用runtime source hash `c22ca158e14fc2183052a30d9e2896f286347bdfc147980acc84895faa52c454`；之后只补目录满容量预检及单页priority转发，最终source由直接契约、生命周期GPU和[最终新包smoke](../../.local/geometry-reconstruction-final-smoke-20261107-06/near-evidence.json)验证，未把早先性能样本改标为最后hash。

- 总览30s：56.84FPS，帧间隔P50/P95 17.60/18.30ms；同步render CPU墙钟0.80/1.10ms。近景20s：56.82FPS，0.80/1.20ms CPU；转向/返回约56.83–57.11FPS，所有所测稳定/转向窗口无long task。空闲rAF56.96Hz；不是显示器扫描输出FPS，也不是进程总CPU time。
- 64帧独立GPU采样：总览command P50/P95 3.44/6.79ms；近景5.45/6.87ms。scope126 occurrence2的complete-cut pass从之前约1.97ms降至总览0.078ms、近景0.083ms。总览GPU尾部仍波动，近景surface P50约2.88ms，**没有证明整帧P95或近景GPU总体改善**。
- 798 authored实例全在，14 Products，53根页满足所测视角；没有新refinement page请求。不能由此证明HDD视角流式、巨大单Product metadata、Zorah规模或全部黑点/细线画质。原新包的实际截图已检查，所见材质/几何有输出，不是源图像oracle。

本轮三个闭包的接线/错误/容量/生命周期已关闭，生产仍一套owner。停止在本模块边界；不自动cook/repack/run Zorah，不新增raw编码器、软件光栅或world framework。下一次规模验证需用户提供/指定资产并保留本文所有口径限制。单primitive仍whole-input clod准入：若超过真实memory/domain预算，执行前明确拒绝；不能把按asset激活误称为out-of-core离线简化。

单元内先完成新闭包再切换唯一生产owner，删除旧调用和失效表示测试；不增加old/new模式或为旧测试重接退休链。必要编译排错可以穿插，集中验证只重跑新变更影响的语义和真实小资产，不制造全库测试轮次。实际结果、原失败和残余边界在本节追加，未运行不标通过。

状态：新生产闭包已接通，集中验证见下方真实记录。此步骤是一次持续施工，不拆成多个要求先验收才能继续的小阶段。

实现前重新读取HEAD/status/相关近目录规则，保护后续用户改动。固定设计中的source pin/recipe/产品身份和独立输出目录，不复制到旧release目录。以现有同格式小产品作为开发输入，不等待全场重新cook。

按依赖实现：

1. **生产与产品**：固定原版clodBuild/Hierarchy/LocalIndices；显式profile、真正boundary Lock、单WithAttributes、全部terminal roots；删六域/lineage与强改normal/tangent。leaf occurrence/绕序/source vertex IDs、Query4、material/属性和G4编码齐全；web-cook共用C++内核的WASM，不留旧TS DAG。
2. **离线运行与发布**：持久Native源码会话/decoded view cache、融合任务、CPU/内存/HDD信用、顺序slice writer、Raw/Zstd9、完整checkpoint/resume/abort、root最后提交、独立完整verifier；不默认物化全canonical，不重播已提交producer。通用image/material/instance语义保持原owner。
3. **稳定世界和资产**：InstanceSet/Scene journal、字段通知、稳定GPU槽位与delta publication；补齐材质数组/纹理通知；共享CPU descriptor/拓扑与完整readPages/priority/signal/lease合同。view转向只改需求，不改场景成员。
4. **驻留/调度/工作**：唯一device geometry store、物理驻留与effective闭包、祖先pins/叶端退休；epoch需求/usage、活跃队列、所有credit；统一map/commit/abort/fence、device loss；显式R/M/F容量、实例失败传播、独立root恢复、先确定最终cut再进native prediction/raster。

施工中尽早把以下契约做静态/编译级核对，避免到最后才发现不可表示；不是每项一个模型测试：

- clod回调可表达真实存活字段；没有生产consumer的六域不重造；coarse ID不冒充source leaf。
- group/query页、完整多root bootstrap、Parents CSR、u32 handle/generation可表示。
- WebGPU每pass binding/limits、候选和final双列表、work/partition/recovery总账和growth overlap成立；不能照搬旧4M capacity。
- 普通Mesh/GLB/web-cook、native material、shadow、exact Query/GI、motion、reset/retire没有悬空consumer。

发现设计冲突直接在同一新闭包中解决；不得接回旧runtime来维持表面可运行。复杂算法偏差必须保留完整profile说明，不能把静默删步骤当平台适配。最大单模型是否需要额外层内并行，等集中成本证据，首版不虚构上游天然多线程。

完成含义：代码具备producer→产品→读取→GPU store→cut→消费→退休全部职责；不代表画质/性能已通过。进入下一步需要合同与实现接线可闭合，不需要先跑完整renderer宿主或Zorah。

## 2. 全部消费者原子切换并删除旧依赖

状态：工作区生产入口已统一切换，没有old/new运行选择器。原子提交尚未执行；小资产验证不等于完整规模验收。施工期可直接删除断链旧实现，不保留“先跑着”的长期双链。

| 切换对象 | 必须一起关闭的语义 |
| --- | --- |
| Scene/ModelAsset/InstanceSet/普通Mesh/GLB/web-cook | 唯一产品合同、journal、source替换/lease、增删/变换/材质通知、共享模型与多Scene |
| GpuScene/GpuRenderWorld/native material | delta表、association/program/resource各自失效、唯一writer、材质numeric/UV/tangent/alpha与双面 |
| Packed/NativeVisibility/FrameGeometryArena/NativeRasterPartitions | 同版本map/winner/depth/material/motion；最终cut先于raster；R/M/F与所有下游容量 |
| HZB/temporal/resize | 只对最终work做prediction；F容量reject/recovery；camera cut/history失效fail-open；不按runtime对象身份全场reset |
| VSM/ShadowGeometryWork | 独立context/SSE/demand、主视锥外caster、同map epoch和容量语义 |
| QueryCut/Directory/WorkingSet/WorldRayScene/Surfel GI | 真实domain exact计划、unknown/pending、page pins、snapshot、迟到输出；不再默认全asset exact准备 |
| GraphicsContext/FrameCoordinator/FrameGraph/RendererCore | 唯一submit、payload先于location、提交后commit、abort重试、最后consumer fence后free，无geometry私有submit |
| device/reset/dispose/DevTools/示例/公共exports | device epoch、generation、幂等回收、账本/状态真实、示例不再自建VG调度与视角增删世界循环 |

透明blend当前未具完整生产pass，必须显式能力诊断，不宣称迁移后已有；不静默漏实例。普通Mesh Query等若当前无exact producer，明确实现或交付限制，不能unknown冒充无遮挡。

一次删除/替换旧依赖：本地DAG/双候选/六域、web TS DAG、逐primitive双进程supervisor、重复JS semantic decode、VG activate/deactivate场景成员循环、全量capture/pack/compare/association重建、materialShape常态扫描、runtime identity workset失效、resident历史operation扫描、每页全group publish、重复geometry提交/容量准备路径。格式reader、无损codec、有效原生材质/光栅与生命周期算法不因文件旧就删除。

**原子生产切换点**：所有上述consumer指向新world/store/controller/work，旧生产import/调用被删除；只有一条production owner链。保留同一OEGPACK5 reader消费旧数据不算保留旧runtime；禁止runtime old/new selector、临时adapter/fallback VM或测试专用生产分支。

## 3. 一次集中闭合验证、修复与交付

状态：已执行构建、Native/WASM数值与ABI、小资产独立离线验证、主/影子GPU溢出恢复、100k实例、exact Query/GI与生命周期；实际输入/结果/未覆盖项见真实记录。下列是验证要求，不代表各项都已取得资格。

### 验证顺序

1. **构建与关键语义**：新鲜Native/WASM/TS/shader/build:test；按设计第14节的内容算法、GPU cut/容量、生命周期接线三组做少量独立检查。复用有效测试并迁移退休ABI表示测试，不按宽泛文件名扫整类。三层任意驻留、多父/多root、source occurrence、map abort/fence/device loss属于新风险，必须由新owner证明。
2. **真实小资产整链**：Cornell 286三角形→Venice 295600→Dungeon 72137/798 primitives。均为仓库现有GLB，完整路径和bytes见设计第14节；不下载新模型。城市415293/1321 primitives仅补Dungeon未覆盖的分布/规模行为，不做所有模型×所有开关矩阵。输出新目录，旧产品不覆盖。
3. **同一轮画面与成本**：1080p/DPR1/SSE2/基础双光作为可比基线；首次覆盖/收敛/稳态、转向/返回、一次卸载恢复分开；同一frame版本的depth/ID/normal/exact reference；批量读取、CPU/Worker成本、GPU pass时间（支持时）、root/ancestor/work/retired峰值、warm/cold口径、Range/unique/过读。必要shadow/Query/effect consumer接线集中验证，不做无关全效果矩阵。

GPU作业串行；保存真实失败、输入与build身份，修根因后只重跑受影响项。代码未变且已有结果有效，不重复跑。不能以无GPU error/预算有界/少量测试通过代替画质和性能结论，也不能为旧测试恢复退休owner。

### 必须证明

- source leaf/placement/关键属性和exact Query语义保留，缺页/多root/overflow无缺口和粗细双画；非法输入/损坏真实拒绝。
- normal/UV/tangent/identity/depth/material/motion同提交版本；黑线/碎点若出现已定位，不能靠AA/AO掩盖。
- 稳态CPU无全世界snapshot/pack/material扫描；容量内Δ不重建workset；转向不重建成员关系；过期需求不堵队列，readPages真实贯通。
- map先payload后location、submit/abort/retry/late completion闭合，所有消费者最后fence后复用，destroy/device loss无泄漏或旧句柄污染。
- root、ancestor、candidate/final、metadata、query、targets与retired overlap总账成立；常态无overflow/quality-target-unmet，物理limits前置；不截断工作/不提高SSE。
- 小资产真实时间与画质资格如实报告。FPS/加载/离线时间目标未达到就保留失败，不能改口为“反正正确”。不承诺60FPS或3分钟cook。

### 停止边界与后续规模验证

本步骤结束交付代码闭包、构建/小资产结果、来源映射、能力限制、旧包可读条件和用户运行方法；不自动提交Git、不清cache/旧包、不启动其他大模块。用户后续自行验证Zorah或另行授权；小资产通过不能升格为十亿级性能已通过。

若缺少适合的foliage/alpha覆盖输入，或无法测单32M三角形长尾，就明确未覆盖。完整旧包GPU兼容、Zorah祖先pins驻留税、HDD冷盘局部性、全场GPU raster瓶颈和最终qualityEvaluated，留真实大资产验证，不靠重复小测试填空。

已知实现/覆盖/生命周期/能力错误不得留作“等Zorah再看”；新软件光栅、impostor、更多量化、foliage dilation和透明合成不因时间压力临时塞入本模块。

## 本轮真实记录

### 2026-11-07集中接线与验证（以下记录优先于后面的历史施工片段）

- 当前仍是未提交工作区，本轮生产代码接线与小资产闭合已交付，完整源图像/规模资格保持未取得；没有启动Zorah、覆盖旧release或旧CAS。新资产与主要日志位于`.local/build/geometry-reconstruction/`；独立installed-dist消费工具另建`.local/distribution/consumer-*`新目录。贴图canonical/AVIF也使用显式`EENGINE_ASSET_COMPILER_STORE`和独立`EENGINE_IMAGE_WORK_ROOT`，避免验证写旧缓存。没有使用设计skill或子agent。
- `ScenePublication`按受影响placement重建行，搬尾维护紧凑ordinal；行、material反向索引和CPU列均带稀疏undo。工作容量使用domain贡献计数，材质订阅仅重绑实际变更；`GeometrySceneDelta`传递edit/removed/changed完整域，`GpuScene`只处理touched记录，复用physical slot/generation/motion数组；classification使用同一稀疏事务。首次/扩容仍复制容量，material/profile字典变化仍可能有O(M+A)准备和全association重建，不宣称所有操作都为O(Δ)。
- 自动发布由FrameCoordinator尾命令加入同一次submit；显式prepare接手pending自动任务时，由同一FrameCoordinator推进maintenance/publication，修复停止render后prepare等待自身回执的死锁。容量请求改为显式signal，移除准备期间毫秒timer及为capacity检查扫描全部Product。稳定frame无必要字段patch不排空工作。
- 修复真实GPU错误：反馈WGSL保留字`active`；Mask头vec4导致短buffer最小绑定被round到32B，改同16B ABI的scalar数组；failed-instance buffer按完整record数取整；work capacity增长桶传给hierarchy资源域；恢复final cut补齐真实productQueueBytes计数。C++修复每个独立asset域的materialId规范化，确保canonical窗口边界不改变payload/ID；测试保留分窗字节一致性。
- 新鲜构建后关键运行时合同131项通过（`contracts-final-third.log`）；C++共享producer oracle通过（half UV carry/subnormal/范围拒绝、position/normal/tangent/color、meshlet seam、terminal、多domain、two-phase与windowed parity）。离线checkpoint/损坏/abort/并行顺序/activation/CAS slice/完整并行verifier 18项通过（`offline-contract-second.log`）。生命周期后续修复又集中验证受影响的publication/streaming 30项（`lifecycle-contract-final-second.log`），不将重叠项目相加充当独立覆盖。首轮失败日志均保留；旧Query缺失、旧16B反馈header、逐页只有location而无effective标记等夹具已迁移，不恢复旧producer。曾并发读取正在重建的`.test-dist`导致module-not-found，属于本轮编排错误；该轮不计为产品失败或有效验证，后续使用完整build后再运行。
- 真实硬件GPU：`gpu-geometry-twelfth.json`通过普通Mesh/Product主/阴影、abort/retry、invalid、hierarchy/candidate overflow后完整两实例root恢复；`gpu-source-second.json`通过100000实例、100个变换增量、10000实例中间卸载/恢复、多Scene与独立fence，producer/read均1次。`gpu-cornell-third.json`通过自动加载/视角转向返回/native HDR非零有限消费/卸载重载；容量signal修改后`gpu-venice-second.json`与`gpu-dungeon-second.json`通过完整加载/转向返回/有纹理HDR/卸载恢复。Dungeon保留798实例、14共享Product，front/back work为2578/2574；256×256接线输出不是稳态FPS。`gpu-cornell-query-first.json`通过真实Surfel GI exact Query完整源域（capacity128），没有用主相机粗LOD替代。
- Cornell新包完整离线验证：4 Geometry Product/4页、源286三角形、唯一leaf282（源与唯一几何口径不同）、8产品放置；release `1dd10733eaf9521e273410b8e5f2cdcfc64e02a2d723320e32b6d7a982f5bfc4`。Venice完整cook含15贴图约61.62s，包18309330B；5 Product/83页、295600 leaf、5放置，全部G/Q/image/源覆盖独立验证通过，release `5510fc9329e24ee3f9e1005293286655b5b5ffe4c1f085be6904bc53ae6b9cc0`。均qualityEvaluated=false。
- Dungeon首次72,137三角形/798 primitive几何约13分钟，不能接受为优化完成：暴露按mesh强制隔离的798个小组装任务、重复materialize以及小产品CAS/fsync放大。保留首轮输出/失败，将最终生产布局改为有界共享Product，Native组装持久会话、一次hardlink/cross-volume copy；从已认证LOD恢复后14 Product/798 Model，import/LOD执行均0、checkpoint加载+组装约106.05s（不能与首轮完整几何时间宣称同口径倍数）。顺序publication spool发布19.07s，完整独立verifier通过，release `a03499648d0f7f0feca467eed1be3cd5682fe999c7b9eecd3db33e50e5e62341`，输出`dungeon-20261107-03/release`。未启动用户应用；停止的仅本轮创建且命令核对匹配的被替代发布/中间组装/超时oracle进程。最终冷启动全cook没有重跑；每domain durable CAS与最大单模型长尾仍需成本证据。
- 生命周期失败与修复：`gpu-lifecycle-first.json`真实超时。命令abort会release候选，旧catch把released误作authoring superseded从而无限递归重试；新增独立`isSuperseded`，只对源/demand确实变化重建，失败向prepare调用者返回，已提交旧world继续可绘制，scenePreparation保留错误且不每帧重试。后续恢复检查发现device loss后目录需求为空；现在仅以CPU身份快照重建当前成员中的此前准备域，收到新view反馈后撤销恢复种子，cold submission与是否preload分开，不全场强制预载，不重放GPU slots。另修复跨await轮询已退休context，并以device epoch隔离旧feedback回执。`gpu-lifecycle-sixth.json`通过publication/frame abort、retry、native barrier期间旧world绘制、late withdrawal、准备中release、多Scene共享、同facade recovery、GLB Worker发布/最终卸载；没有Geometry streaming错误。
- **尚未取得资格**：主/影子覆盖的完整独立图像参考、foliage/alpha源覆盖、大模型祖先pins峰值、最大模型并行尾部、HDD冷盘局部性和Zorah稳态性能。无限GI domain的全场容量风险未消除。不能以小资产通过宣称十亿级性能，不通过提高SSE/截断/漏实例获得数字。最终构建与消费者组合/1080p成本结果在本节追加。
- 原生消费者接线又发现两处实际跨模块错误并修复：`PcMaterialTextures`即使没有换任何纹理也重建custom图，永久触发material structure失效；现在只在Texture/source/contentVersion/sampler真实变化时换图，重复准备与真正sampler更新的合同均保留。`TextureResidency`原来按可变material查唯一tuple并拒绝live资源变化；现在每个world持有`stage.materials`精确版本，upload/readiness/release全用该版本，Query按surfacePublications的slot/generation保留旧分配。abort恢复旧索引，旧Query及world fence后退休旧tuple/set；没有第二套texture owner。受影响material/publication/streaming合同50项通过（`consumer-contract-final.log`）。
- `gpu-native-production-tenth.json`通过实际Mesh→共享WASM producer→Product→native主/阴影消费者，独立unlit数值最大误差0.00022463、prepared/resident HDR差异0、near-clip差异0；材质图/normal/ORM/alpha/镜像非均匀变换、frame abort/明确pipeline retry、resize/Temporal/FSR、controlled device recovery和最终GPU分配归零通过。历史oracle改用当前XeGTAO mode API，并将几何等价对照固定为不积累时域的directional profile；没有放宽0.002阈值，也没有将独立结构publication commit算成随后frame abort的污染。标量AO现拥有独立时域，单关FSR不再固定其噪声，这个旧夹具假设已删除。
- `gpu-native-multi-fifth.json`通过两个独立几何源的真实多Product、bank/metadata增长及abort；HDR最大差异各0.00006104，VSM有效caster保留。强制错误prediction四个视角/动态实例均恢复5/5 work，无缺口；near clip差异0，最终显式GPU账本0B。direct GPU patch前先完成作者变换的motion settling，避免下一帧作者journal按契约恢复transform干扰该低层测试。首轮随机命中Chrome禁止端口6667导致ERR_UNSAFE_PORT，另轮正常端口才是有效运行，不计为产品失败。
- `gpu-dungeon-1080-third.json`给出32帧小资产固定视角采样：1920×1080、DPR1/SSE2、无AO/SSR/GI/VSM/Bloom/FSR/jitter、保物理环境/太阳；完整798实例。CPU render编码P50/P95 2.10/2.90ms（最大7.40ms），GPU已覆盖production scope总和P50/P95 3.257/3.648ms；visibility 2.090/2.114ms、surface0.572/0.588ms、HZB0.199/0.209ms。每帧GPU等待在CPU编码计时外，只有32样本；scope总和不含未覆盖copy/clear，capture未提供command-span，不能换算FPS或当全命令GPU时间。首次两个cost检查因错误要求本capture没有的command-span而失败，完整scope证据保留在原失败，最终明确报告scope口径，没有伪填GPU elapsed。
- 最后静态复核补齐Native结构隔离：旧native owner曾按当前可变material读unlit/masked/emissive资源存在性，会把新作者profile与旧graph/route混用。现由每个native publication捕获这些结构profile，数值仍可增量；新world事务负责新结构，旧world保原code/route。`native-profile-contract-second.log`17项通过（含旧profile保持、独立新profile、texture版本/Query fence）。这不是恢复旧链或增加临时桥。
- 最终生产源码`build:test`身份为`58b0bb195d2eeee6c6463ee9a3562b9f9787f2752646a6e21bf75aee9121ba5d`。该身份下`gpu-native-multi-final.json`、`gpu-query-profile-final.json`、`gpu-dungeon-profile-final.json`通过；之前`gpu-lifecycle-final.json`证明同facade/GLB生命周期，后续结构profile修改由native多Product恢复和Query消费覆盖。最终`npm --prefix engine run build`通过（`build-final-fourth.log`，TS noEmit+Vite+声明）；paired单线程/threads WASM的输入/输出SHA全部匹配。编译只有既有vendor的`node:module`浏览器externalization提示，独立消费没有该路径运行失败。
- `distribution-final.log`通过新目录下的真实installed-dist消费：四个公开子路径、声明边界、普通Mesh、GLB、portable-single/portable-pool/isolated-pthreads、动态ABI9 WASM、image GPU与Surfel GI；6帧，pageErrors/failedRequests/GPU errors均空。不借source alias/asset插件，不把仓库源码宿主通过当发布包通过。
- 最新1080p小资产记录`gpu-dungeon-profile-final.json`：CPU编码P50/P95 1.90/2.90ms（max6.10），GPU production scopes总和3.598/4.078ms；visibility2.320/2.779、surface0.629/0.647、HZB0.220/0.225ms。仍为32样本、有仪表开销和串行GPU等待的诊断，前一轮3.257ms也保留；不筛选更快一轮作承诺。输入及质量条件同上，不能从scope总和推显示FPS。完整Zorah、完整冷cook和源参考图像仍按停止边界交给后续授权/用户验证。

### 历史施工片段（下列“尚未/未运行”只描述当时，不代表当前状态）

- 2026-11-07继续施工：轻量Model目录增加稳定行身份及字段更新，移动/flags改变不重分配整表；稳定View接受反馈后停止重复GPU Model扫描，连续转动允许单调变新的延迟反馈驱动准备，目录revision仍拒绝旧身份。View revision单独决定何时可停止扫描，不能把旧相机的相同位图误报为新相机已完成。
- View-only准备复用已捕获的Node/source maps；按content→placements反向索引枚举需求域；候选捕获自己的wanted集合和取消信号，需求过期退出等待、释放未发布lease，再准备新快照，不能一边释放lease一边让旧候选继续解引用。结构CPU列和GpuScene records使用稀疏undo/搬尾journal，capacity增长才复制大记录；字段提交禁止与候选列写入租约重叠。prepared-row枚举、ordinal/counter数组等仍有O(N)工作，不能声称所有结构发布已达O(Δ)。
- 页写入先申请Query CPU预算，queue write失败释放该预留；删除重复retain。退休页只删除目录声明的group区间，不扫描全产品。ReusableGeometryProducts补单页late abort的prepared page释放、失败source的单次release，以及descriptor准备失败时未存储source的release；ModelAsset acquire异常恢复content retain。Native idle receipt只有完整验证后才成为复用信用。
- 删除旧生产producer `geometry/GeometryCooker.ts`、`GeometryBvh8.ts`、`SurfacePrimitiveMapping.ts`及`tools/cook-packed-gltf-geometries.mjs`，同时退休recipe v2 writer API。保留有实际消费者的包reader、GpuAssetStore和通用residency。相关contract不再调用旧cook，改用只序列化固定三角形的夹具；新C++共享producer补独立leaf position/normal/tangent/UV0/UV1/color检查。尚未运行这些测试。
- 源码复核确认half转换尾数进位错误：原按位OR会丢失向指数的carry（如1.9999），已改为加法；超出有限half范围明确拒绝而非夹紧。补独立half解码/进位/次正规/负值检查。此项不能独立解释既有全部图像异常；C++修改后生产Native/WASM仍待重建，当前已发布vendor二进制尚不包含此修复。
- 自动准备的world transaction接入FrameCoordinator待提交队列：旧frame命令在前、publication命令在后，同一个queue.submit和完成fence；自动capacity等待普通frame maintenance，不再自身submit。显式`prepare(scene)`和显式释放仍有冷命令路径。GPUCommandContext新增同GraphicsContext命令batch的全体abort/commit/failure处理。此提交闭包刚接线，尚需重点复核材质、旧world字段、空世界、capacity和device loss；未运行GPU，不宣称完成。无当前帧visibility readback控制。
- 施工中TS noEmit通过（最近一次在上述后续cancel/提交细节编辑之前）；本轮未运行cook、小模型、浏览器、GPU或任何测试。格式化仅覆盖改动源码，未格式化generated vendor；未触碰旧Zorah包和缓存。

- 后续实施已开始：固定原版clod头及SHA、native/WASM共用构建主循环、融合Native持久会话/检查点、顺序pack写/读验证、批量读透传、物理/有效组闭包、活跃调度、材质/source通知、单bank增长、主/影子最终cut恢复与QueryWorkingSet接线正在同一工作区内施工。未宣称全部消费者或增量世界已经完成。
- 仅为编译排错运行一次TS检查（发现runtime缺少root容量字段，已补）和改动C++语法检查（clang通过，既有strerror弃用warning）；没有运行模型、cook、GPU、browser或测试。Zorah、旧包与旧缓存未写入。
- 实际Surfel GI射线t_max为接近无限值，不能按相机有限域删远处遮挡；当前接入计划保留完整射线域，由GPU工作集消除无实例资产，有限按射线窗口方案尚不能宣称完成。
- 后续施工：Pack改为固定压缩线程、有界页窗口、顺序payload写出和末尾目录回填，encoded块不再全部留存；Native会话补pipe错误/写完成处理。新recipe删除未生效的WithUpdate、额外误差倍率、minimumReduction、coneWeight等字段，Web ABI9严格拒绝退休字节和未知recipe字段。Web-cook旧bootstrap配置字段实际未被生产路径消费，已删除，不将其误报为当前执行了双次cook。
- 驻留/工作接线补充：缺页与usage使用独立GPU队列区间和去重位；terminal root group派生紧凑目录写入GPU-only asset lanes120/124，GPU metadata ABI7，immutable产品不改；溢出恢复不再逐实例扫描全部group。移除旧LOD anchor分配/绑定/复制，统一当前View SSE。修复completion indirect只有12B却使用36B的问题、队列计数wrap风险；新增完整pipeline layout limits前置检查。上述GPU行为尚未由真实GPU验证。
- 调度维护产品内请求堆、跨产品紧急度/公平堆、retry/ready/expiry索引，resident不进active；publication只遍历staged集合，refinement读取active计数。Query有显式consumer撤回与共享引用，稳定cut不重复重建请求，正在准备的exact页受保护，WorldRay有效pins避免每稳定帧扫描全部cut页。多View/main/shadow独立反馈epoch与完整active/frozen协议仍未闭合。
- Scene/材质接线补充：InstanceSet先提交journal再通知；候选捕获材质/纹理版本，准备期间新编辑不能被commit清掉；资源/程序相同的结构发布复用material association/native owner。主/阴影work按实际binding/capacity复用，更新count/root/SSE；不再以runtime对象身份整体退休work或重置scene history。Work容量按显式上限和增长桶维护，F为最终容量，候选容量不超过F-R；额外保留内存和增长税尚需集中实测。
- 新鲜编译：Native输出`.local/build/geometry-reconstruction/native/eengine-asset-cooker.exe`；portable-single与isolated-pthreads配套ABI9 JS/WASM已从共用clod内核编译并更新vendor/source.json。Emscripten使用`EM_FROZEN_CACHE=1`，没有改旧compiler cache。Native首次链接将psapi.lib误作输入文件失败，已修正为MSVC linker默认库后构建成功；原日志保留于独立build目录。此后还有TS接线编辑，最近一次TS noEmit通过不等于集中验收。尚未运行cook、模型、browser、GPU或任何测试。
- **仍未完成，不得原子切换/宣称交付**：轻量全场实例/model目录与GPU model demand、结构发布真正delta闭包（ScenePublication.build/GpuScene.reconcile仍有全量CPU工作）、metadata Worker派生及总账、多View反馈/active-frozen/过期语义、旧TS DAG及其消费者退休、独立源属性对照、全部生命周期复核、小模型集中验证。GI无限射线的容量风险保留；没有因时间压力改为相机粗LOD或有限距离。
- 后续接线：`GeometryDemandSnapshot`接入主/阴影层次工作，active按全局page/class去重，frozen分窗导出并在CPU接受后推进；ring满、abort和map失败保留窗口重试。反馈源frame取冻结时间，camera/shadow epoch撤回旧快照；完整usage快照的淘汰资格与“当前无新缺页”的收敛资格分开，避免miss过多时禁止淘汰形成死锁。每窗口3个dispatch，64线程/chunk，prefix为单线程遍历N/64个chunk；active/frozen各32N B、两个2bit/page mask、16ceil(N/64) B计数/prefix和32+32K B输出。该WebGPU机制为本地集成，尚无真实GPU数值/公平性/成本证据，不能宣称验收完成。
- CPU metadata接线：资产Worker新增解析OEGPACK metadata、完整descriptor/Query验证、workload、父子CSR、terminal roots和page/asset关联目录任务；返回带Worker来源的不可变数组，由多个Scene/device共享。Release Loader已消费Worker解析结果；不再在主线程把一个metadata frontier展开成全部hierarchy对象。高水位大任务完成后退休其Worker，小任务复用。增加derived arrays/目录/二进制副本的CPU计费，未抬高默认预算。仍需集中检查峰值估算和真实Worker生命周期。
- publication继续改动：Scene journal携带准确的增删/content变更节点，避免一次结构变化重建全部普通Node；保留placement展开结果，producer给内部delta receipt，classification复用未变记录、GpuScene不对未变记录重新求逆/pack/逐字节compare。**仍有O(N)列复制/ordinal reconcile和source Map复制，尚不满足最终真正delta闭包**；全场轻目录/GPU model demand仍未接通。
- 离线准入改为每task估算，Native池同时计入活跃reservation与release回执里的idle private commit；大任务留下的高水位进程在必要时退出后才释放信用，小任务保留parsed source/有界decoded view会话。Windows process limit随任务更新，不能让首次任务的limit永久控制后续任务。该后续Native修改尚未重新编译或cook。
- 五份GPU oracle删除未被实际Renderer消费的旧TS cook/packed fixture前置步骤，保留新生产渲染及画面断言；旧TS cooker的低层package contract仍需迁移，尚未删除producer。最新TS noEmit通过，仅为施工编译排错；没有运行cook、模型、browser、GPU或测试。
- 全场目录后续施工：新增Scene/device唯一`WorldModelDirectory`，32B/primitive-placement轻量行、65536个完整Model身份位图、每View/阴影独立8KiB反馈；相机epoch拒绝过期结果、目录generation防止旧身份复用，GPU资源和CPU content保留到最后consumer fence。Main/Shadow接入普通frame submission，Surfel GI仍按无限射线请求完整Model域。当前`Renderer.prepare(scene)`显式调用保留全场preload含义，自动render准备走GPU demand；这不是两套geometry runtime。
- Release成员挂接已改为只读Instance/Model轻产品；新增`AssetReleaseScene.attach`一次挂接完整CPU成员，geometry metadata/材质/图像随Model任务延迟读取。最后GPU/CPU几何reader退休后可从同一immutable Model内容重开任务，不让历史Model描述常驻。新release的Model Product派生保守sphere；独立完整verifier消费既有Geometry验证结果，对照每个asset AABB的8角验证sphere，未额外重读几何payload。旧包缺少sphere按无界处理，可能请求全部Model；可从旧geometry metadata派生/重包解决，不能宣称旧Zorah可直接获得新目录性能。
- 已删除Zorah示例`streaming.ts`中的CPU视角规划/activate-deactivate/publish循环；示例现在只挂接完整轻目录，转向不调用Scene成员API。这里只改示例源码，没有启动示例、读取Zorah payload或修改其旧包/缓存。
- **新增目录仍在施工，非完成**：Model准备/取消/重开、empty frame与多View/阴影/Query接线尚需集中生命周期复核；完整authored目录已稳定，但当前prepared-instance publication仍按已准备Product展开，Model需求变化仍会做O(N)列复制/ordinal reconcile。多shard/同一源primitive映射使稳定GPU Model→Product实例表不能靠一个临时pending记录替代；该闭包尚待完成，不能把轻目录接入当成完整世界delta已解决。新GPU位图/compaction均未运行。

- 2026-11-06：读取参考附件（跳过其超长非内容CSS行）、核对实际HEAD和干净工作区，复核固定上游关键源码与本地实际消费者；读取四个现有GLB的JSON header/accessor统计，未解码BIN或运行模型。
- 重写唯一详细设计和本三步计划，更新直接导航/来源陈述；旧U0–U6未实施，历史文本由Git保留，原性能/画面失败没有追认修复。
- 仅进行文档diff、直接链接/路径、frontmatter和工作区范围检查；新设计/计划的验证路径与直接链接有效。来源账本既有frontmatter仍引用若干已退休SCGI/SSSR文件，本轮没有扩大修改其无关条目，不宣称该账本全文件引用已清理。不运行实现构建、测试、cook、浏览器、GPU或性能任务。未来执行时在此记录真实结果，不另建重复progress/status文档。
