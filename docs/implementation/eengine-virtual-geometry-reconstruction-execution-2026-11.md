---
id: eengine-virtual-geometry-reconstruction-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-virtual-geometry-reconstruction-2026-11.md
    - engine/tools/asset-core
    - engine/tools/web-geometry-cooker
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-package-planner.mjs
    - engine/tools/offline-package-io.mjs
    - engine/tools/asset-compiler-store.mjs
    - engine/src/assets
    - engine/src/loaders
    - engine/src/scene
    - engine/src/gpu
    - engine/src/framegraph/BufferUploadPlan.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/render
    - engine/src/shaders
    - engine/src/material
    - engine/tests
    - validation
---

# 虚拟几何重构执行计划：统一性能纠正、唯一生产 owner、集中验证

## 2026-11-13 长尾与方向光接线修复及完整复测

用户追问逆向优化与黑屏后，继续定位并修复直接原因。以下是后续状态，保留下面04黑屏/长尾和全部历史失败，不追认旧测量为正确画面性能。小检查证据[`.local/validation/zorah-fix-20261113`](../../.local/validation/zorah-fix-20261113/)，完整复测[`.local/validation/zorah-current-20261113-06-fixed`](../../.local/validation/zorah-current-20261113-06-fixed/)；同原完整release、成员、SSE2/1920×1080、预算、方向光/效果配置与交互脚本，未recook、清缓存或改为unlit/开启不同环境。

**实际原因与修复。** 04返回前约70余个已验证页反复Stage失败，却通常只留0～2个staged、每秒个位数至十来页回收。源码A为避免重复竞价，把全部回收都限制为一个进入页的exact-fit/延迟pump；同一普通帧/fence边界被逐页支付，页面准备/上传能力用不满。这个Local限制由本轮A引入，之前单进入页夹具只验证安全性，漏了大工作集吞吐。现保留单active bid exact-fit，但无pending retirement且多个verified请求受阻时，按真实blocked raw payload、原publication bytes/page界追加**已过期category0/priority0** unused reserve，让多页共用普通发布/fence。活跃predictive虽category0但bid非0，明确排除；根/Query/DAG/冷却保护不变。没有复用同一未来空间做多份分配承诺、即时物理释放或扩预算；按现有规则等待fence再重试Stage。新增helper只是Local有界列表组织，来源与Cost Card在既有设计/账本。

黑屏来自`RendererCore.sceneHasLocalLights`仅Point/Spot，却用其布尔值关闭包含authored DirectionalLight的整个`shade_standard_material_direct`。改为`sceneHasDirectLights`包含Directional/Point/Spot，全部四个profile/准备/动态consumer同时切换；局部工作product仍只有Point/Spot IDs，directional-only为0个局部ID且合法，shader保留方向光迭代。不是把方向光改成Physical Sun或恢复旧light owner。新增能力成本为实际消费原方向光记录/BRDF及原有界零局部列表，属于必需照明工作；新增GPU持久bytes=0，不以黑屏更低GPU耗时拒绝修复。

**独立检查。** 最终fresh build:test、production build（含typecheck）、28项policy/真实Residency/Streaming直接测试通过。新增多Product批量退休合同覆盖三个unused页共用command：abort全部旧映射保留，commit撤销后物理lease至同一fence前仍不可复用，fence后Stage可重试，全部activation roots保留，最终账0；policy检查reserve bytes/page界、无exact-fit不回收、不能追加活跃/预测bid。硬件`authored-directional` oracle在无Physical Environment/IBL/点聚光的真正lit材质上，强度0 HDR和0、强度1总和1866.046875、强度2总和3732.09375，正好2倍，5808个RGB通道非0；移除最后一盏方向光后正确回零。原`geometry-residency-replacement`的39/40 bid、重复pending pump、abort/retry、fence/根与最后账0仍通过，未放松阈值。

**同当前脚本修复前后观测。** 最终06不注入debugger，六站均完成原收敛断言、15秒正常提交、32帧GPU capture、正常frame HDR捕获和卸载。与04同原交互路径/工作规模，OS/driver cache及正常输入时序未隔离，因此不能把全部差值称严格因果A/B；但实际回收计划多页化和分配等待下降直接支持串行瓶颈归因。

|停靠点|04收敛秒→06|06完成FPS|06同步提交Render P50 ms|06GPU command P50/P95 ms|
|---|---|---:|---:|---|
|总览|93.55→82.09|35.53|2.69|27.64 / 29.77|
|近景|19.72→18.53|43.65|2.71|22.25 / 25.06|
|转向|16.67→15.70|56.85|2.53|9.40 / 10.62|
|行走后|72.30→25.86|56.89|2.34|12.66 / 15.04|
|恢复|4.13→4.16|56.87|2.26|12.90 / 14.37|
|返回|165.43→20.95|33.52|3.02|28.08 / 33.39|

返回末replacement累计170 plans/3961 pages，行走末118/2461；返回阶段约52次计划回收1500页，约28.8页/计划，不再为每个不用的页单独支付一轮。行走末allocationWait有界样本P95由49.8s降5.48s，返回由148.8s降10.36s；仍非0，不能宣称全部长尾消失。累计evictions3659→3961，约增加8.3%，记录reserve额外回收的真实取舍，不称免费；未来重新需求仍可能额外IO。完整六站3163模型/4155粗层页、missing/unpinned/pendingRows全0，所有页最终收敛，销毁后geometry bytes及分配计数0。06六站HDR有约484万～599万个正RGB通道、nonfinite0；实际截图建筑恢复。`analysis.json`的passed只表示此脚本断言、完整capture/生命周期通过，rendering状态明确为nonblack-numeric-check-only，不当完整source逐像素或材质/法线质量认证。

最终engine source SHA `df229fe9e8c73e88de07ebd12a97635082c78dcc1c94285897a6f7b8b7e9e8a0`，完整运行前后verifyTestBuild一致；最终output身份见verified-build-before/after。GPU照明恢复后较04增加约0.3～0.6ms是必要真实工作，不能拿黑屏当同质量净提速基准。总览约27.6ms/35.5FPS、返回28.1ms/33.5FPS仍未达60FPS；VG完整大工作量、移动CPU和剩余容量等待尚需后续有依据优化。本轮未扩大为新allocator/多活跃bid虚拟reservation架构。

05在加载初段主动中止以收紧category0还需priority0的reserve条件，保存aborted.json，不作为测量或生产失败；06为固定最终源码完整复测。首次directional与replacement oracle在前一份仅reserve predicate不同的build通过，最终两oracle已在上述fresh最终build重跑。所有旧failure/04/05保留，未删除源、产品、缓存或证据，未commit/push。

## 2026-11-13 当前 A/B/C 组合：完整 Zorah 实跑，画面失败与流式长尾

用户明确要求直接运行当前代码，不与旧版作对照。本轮没有修改 engine 或示例生产代码、质量/预算/成员或产品字节。最终证据根[`.local/validation/zorah-current-20261113-04`](../../.local/validation/zorah-current-20261113-04/)，原始每秒状态、15秒正常提交窗口、32帧 GPU capture、HDR raw、截图、CPU进程与卸载均保存；`analysis.json`状态为 **measured-with-rendering-failure**，不能报告完整 Renderer/画质验收通过。

**条件与身份。** 完整 ReleaseId `86dc8ba458ffee4fbf64126a9c4eab8efdb4d33177501d9f7d5b285baeda424c`，1,627,207,159 唯一源面、19067 聚合实例、3163 模型身份、1246 Products，原始16988节点。源产品没有纹理或图像，因此本轮不评价 VT 流式。RTX2060 SUPER 8GiB / NVIDIA Turing、Chrome156无头硬件、1920×1080/DPR1/SSE2；示例原配置关闭 VSM/AO/SSSR/GI/FSR3/jitter/bloom/Physical Environment，保留两个 authored DirectionalLight。页峰值4GiB、descriptor256MiB、GPU控制表512MiB、原CPU准入不变。新浏览器，OS/driver cache未清，不能称严格冷盘；无display present证据。Vite直接读取当前engine/src，运行前后`verifyTestBuild`核对源码SHA `9e6b40a1ccafeb9cadf293958854a06f6b9a70e0b77ce370316916f7f9b097fd`、输出`d2eca504b4f731d358eae5c508d4c6d07ee30e7db57e60334fb11476f7f3e35a`未变。

**当前测量，不作提速声明。** 每站先满足原view-settled、model/page pending与staged=0及连续5次完整检查，再记录15秒正常提交/已有fence完成数。GPU另用现有DevTools capture的scope227完整command和247/248 first/recovery，8帧warmup+32帧；六站全部finalized、32个submitted/complete、timestamp available，正常结束原因max-frames，无GPU错误。GPU command含原生产工作和两条timestamp marker，CPU是实际提交调用的同步wall，不把低成本未提交尝试混入该P50。收敛秒数从本站首个取样到第五个连续成功取样，不含随后15秒性能窗口/capture；首站不含页面启动到首样本的约数秒，不能当精确navigation→ready。

| 当前停靠点 | 收敛等待秒 | 完成提交FPS | 同步提交Render P50 ms | GPU command P50/P95 ms |
| --- | --- | --- | --- | --- |
| 初始总览 | 93.55 | 36.05 | 2.69 | 27.22 / 29.68 |
| 近景 | 19.72 | 44.44 | 2.38 | 21.81 / 23.97 |
| 鼠标转向后 | 16.67 | 56.96 | 2.38 | 8.86 / 10.37 |
| WASD行走后 | 72.30 | 56.75 | 2.18 | 12.33 / 14.61 |
| 暂停恢复 | 4.13 | 56.81 | 2.14 | 12.29 / 13.76 |
| 返回总览 | 165.43 | 32.97 | 2.72 | 27.48 / 30.19 |

实际鼠标drag0.789秒、完成21.56FPS/max提交间隔101.55ms；WASD2.016秒、30.76FPS/max85.54ms，窗口短且正常输入时长固定，不当正式移动P95资格。总览实际输出35,837,401 triangles/341050 clusters，返回35,837,493/341054；这是几何工作计数，不是完整source覆盖证明。首遍遍历scope P50总览3.792ms、返回3.813ms，恢复分别1.997/2.028ms；分位数不能相加作为整帧分解。

**实发现画面错误。** 六站截图黑色，正常frame encoder内附加Surface HDR/depth/key copy后异步map；六站Surface HDR的所有RGB均0、nonfinite0，原工作计数非空；03的独立depth读回2,073,600像素均>0且finite。不是仅浏览器截图问题。源码确认`RendererCore.sceneHasLocalLights`仅检查Point/Spot，用于`prepareNativeScenePipelines`的localLights profile；`native_surface.ts`在profile=false时用emissive替代整个`shade_standard_material_direct`，后者`native_local_lighting.ts`原本同时承担authored DirectionalLight迭代。因此只有DirectionalLight、Physical Environment关闭的当前示例错误地关闭方向光消费。这里是接线错误，不是声称引擎规范不支持authored方向光，也不归咎A/B/C几何算法。此轮用户授权是当前实跑，保留现场与原配置，未以开启不同照明或修改production来掩盖；**该错误尚未修复，黑色输出下的FPS不能当完整正确画面的性能资格。**

**实际流式与容量。** 六站全部3163粗层模型/4155 roots、missingRoots/unpinnedRoots/pendingRows均0；无GeometryPending退场，所有页最终可收敛，但行走/返回长尾仍明显。行走末分配等待样本P95约49.8秒，返回末约148.8秒；对应publication等待P95约41/92ms，不能把数十秒归结为metadata copy。字段来自各owner有界滚动样本，不是独立全链同一组页的可加分解，readLatency亦含owner排队，不宣称物理HDD耗时。累计淘汰到返回3659页，驻留payload约3.008GiB；Device geometry总账稳态约3.921GiB、全程峰4.522GiB，页bank峰约3.904GiB符合4GiB预算；另有View/纹理/驱动资源，不把geometry账当总VRAM。最终release1246 Products，content/lease/used metadata全部0，Device销毁后payload/metadata/total/分配计数全0。

**原失败与范围。** 01在初始收敛后被新测试profile的group外metric拒绝；02因capture conditions遗漏thermal被拒绝；03正常完成前五站后，临时注入的HDR观测没有触发，未处理的观测等待超时中断Node，返回未完成。三次原log/数据保留，不算引擎失败或正式完整运行；最终04仅用固定正常帧捕获，未做debugger注入，完整六站和卸载完成。新增代码只在`validation/labs/zorah-interaction`的性能/像素观测与分析，engine无改动。本轮没有原始glTF像素对照、VT、全部效果或修复后重测，未commit/push。A/B/C局部实施证据仍有效，完整组合的画面错误和实际长尾不能再表述为“只缺性能数字”。

**用户追加的历史报告对照。** 结果保存在同证据根`historical-comparison.json/md`。旧原始runtime/report目录当前工作区未找到，历史数字使用本执行记录保留的完整Zorah报告，不伪称已重新逐字核对旧原始JSON。11-09加载流水线r04的初始/近景/转向/行走/恢复/返回为110.656/20.235/16.109/22.335/4.549/30.665秒；当前为93.550/19.720/16.673/72.298/4.134/165.432秒。描述性变化为初始约少15.5%、近景近似持平、转向约多3.5%，行走耗时为旧3.24倍、返回5.39倍。旧常规07返回31.051秒也明显更低，不能仅以rapid历史差异忽略本轮长尾。

旧完整固定机位runtime06建筑/返回GPU command P50为27.872/29.372ms，当前总览/返回27.220/27.477ms，低约2.3%/6.5%；完成FPS29.56/29.96→36.05/32.97。工作量旧建筑35,837,014面/341043clusters、返回35,837,156/341048，当前分别35,837,401/341050与35,837,493/341054，近似相同，不能把358M子场景8ms结果混入完整16.27亿场景比较。旧固定矩阵原始文件当前缺失，没有宣称逐Float32相等；中间站点/移动路径不对应，不硬配帧时间。旧30秒窗口/3组32帧，当前15秒/1组32帧；旧加载r04含额外快速往返，当前每站额外性能/像素采样也改变后续驻留历史，OS/driver缓存未隔离，加载计时边界略不同，以上不是受控算法A/B或A/B/C单独归因。

进一步用`git show HEAD`确认pre-A/B/C基线`96f01890`已包含相同`sceneHasLocalLights`条件、shader direct gate及示例关闭Physical Environment的配置；三份文件本轮无diff。故方向光接线错误在A/B/C之前已经存在，旧报告HDR未重新验证，不能将其标为此次A/B/C新回归，也不能忽略当前画面失败。当前可支持的结论是稳态GPU数值小幅下降、行走/返回流式长尾显著更大；应优先定位真实容量替换/退休/重新Stage及delayed pump进度，尚无充分证据将长尾定因为A或宣称三闭包整体性能改善。

<a id="geometry-c-20261112"></a>

## 2026-11-12 闭包 C：GPU 前端有序执行与候选筛选

用户在 A/B 之后授权继续 C，保留全部 A/B 未提交工作。[设计与 Cost Card](../design/eengine-virtual-geometry-reconstruction-2026-11.md#geometry-c-20261112)、[固定来源映射](../porting/renderer.md#geometry-execution-c-20261112)，证据根[`.local/geometry-c-20261112`](../../.local/geometry-c-20261112/)。C 的实现、直接消费者/生命周期与局部成本验证完成；同 Zorah/Bistro 大场景整 Renderer 性能和完整画质资格尚未运行，不由这里的 synthetic timestamp 提升。没有 commit/push、recook、第二生产 owner、额外生产 submit 或同帧 GPU→CPU→GPU 可见性控制。

**唯一生产切换。** `ViewGeometryExecution` 每批 first/recovery 的 seed→有限层 node/advance→finish→group 现在共用 1 个 compute pass。begin/advance 专用 layout 包含 group 2 writable args；所有间接消费者 layout 完全排除该组。GPU 直接写原 48B scratch 中的 node/group 参数，删除原 tasks header 参数写入与每层 12B copy；原 64B header 的保留区不重排。深度 D 时 selection pass 和 copy 原来均为 D+2，现为 1/0；2D+4 个 dispatch、全部 node/Group/Cluster 判据及完整输出工作保持。packet 随后仍按原独立阶段和 44B copy 覆盖同一 scratch，其索引/拓扑 ABI 不变。预算和最后消费者 fence 仍归原 View owner；storage binding producer 上界从 12 到 13，创建前检查且仍属原 16 档。

**被否决候选。** 第一轮仅合并 shared reserve 在满 128 Cluster 组上从 0.104224 增至 0.116948ms；8→16/32 lane 也较慢。第二轮私有 mask 去掉约 8KiB keep/rank 后，小 Group 更快但满组从 0.086768 增至 0.098640ms；最终独立回放为 0.109180→0.123512ms，保留这一约 13% 回退。16 lane mask 满组偶有接近持平，但小 Group 明显更慢；不引入分类动态双 kernel。生产保留原 8 lane/Group 和 keep/rank，仅测试保存基线/被否决 mask。packet 8193 refs×128T、1/2/16/64/128 bins 的 hash 统计最终整链 P50 为 0.169628/0.145972/0.142356/0.140672/0.139912ms，旧为 0.168852/0.148080/0.144064/0.144036/0.143100ms，即约 -0.5% 到 2.3% 收益；packed triangle loads 无稳定整链收益。此时不以小样本 2–3µs 改动成熟 packet，生产 shader 未改；测试候选和全部原始样本保留。

**局部成本结果。** Chrome 156 / NVIDIA Turing 硬件，固定 pre-C（含 A/B）shader 与当前生产 shader 在同一 device/数据上交替顺序。1025 个独立实例各走完整实际 D 层 chain，输出每实例恰好一个 Cluster；不同深度改变真实工作，不拿空层数量假冒节点工作。最终测量用正常最大网格维度 65535；另以维度 2 验证完整二维输出。GPU 每 command 重复 8 次，5 轮 warmup、16 个样本，跨首/末 pass timestamp 包含旧 copy 和边界；CPU 单独 32 次未提交 encode+finish 归一、5 轮 warmup/21 样本，不含提交、GPU、fence，时钟粒度约 0.1ms。完整 raw samples、P95 与身份见 `final-c-gpu.json`。

| 实际层数 | selection pass 旧→新 | copy 旧→新 | GPU P50 旧→新 ms | GPU P50 降幅 | CPU encode P50 旧→新 ms |
| --- | --- | --- | --- | --- | --- |
| 1 | 3→1 | 3→0 | 0.190992→0.184608 | 3.3% | 0.003125→0.003125 |
| 4 | 6→1 | 6→0 | 0.434660→0.416380 | 4.2% | 0.012500→0.003125 |
| 12 | 14→1 | 14→0 | 0.700460→0.578644 | 17.4% | 0.015625→0.003125 |
| 24 | 26→1 | 26→0 | 0.914540→0.839788 | 8.2% | 0.034375→0.006250 |

原 `wave-gpu-02.json` 的维度 2 初轮 P50 降幅约 2.1%/7.0%/7.9%/7.5%，不是同配置重复资格；未覆盖它，不能跨不同网格/clock 条件挑最佳数字。最终 P95 旧/新为 0.561832/0.192592、0.798512/0.713720、0.813268/0.807428、1.269000/1.018164ms；存在宿主/时钟长尾，不把这些少量样本外推大场景 P95。上述数字只覆盖选择与编码，不代表包生成、光栅、着色、streaming 收敛或整帧提速。

**集中验证。** 新鲜 build:test、engine typecheck/production build、9 项 `view-geometry-products` 直接合同通过。9 个硬件 GPU oracle 通过：C 候选/完整 node 输出与计数、普通 source coverage、cluster recovery、one-record reject pressure、geometry-shadow-view、native-raster-triangle-count、source-lifecycle、transparency-working-set、transparency-quality-portable。C 独立核对全部 `(instance,descriptor)` 集合/顶点和、1/4/12/24 层、二维网格、同 command 连续 full→empty 参数复用和少执行一层必须显式报错。Renderer coverage 三组转向/返回均 missing=extra=0、最大 depth 差=0；HZB predicted/recovered 真实工作存在，压力下仍完整覆盖。阴影含 off-camera caster、MASK 和 abort/retry。packet 两个 native/provoking profile 各独立检查 426 个源三角形、mirror/原 primitive identity/完整 bin draw，stale 输入整包拒绝。透明实际 130 层、多窗口、交叉平面、HDR 与运动检查通过；没有用 alpha=1 被归并 opaque 的场景冒充 BLEND。source-lifecycle 的 publication/frame abort、retry、late withdrawal、Query 隔离、同 facade device 恢复、scratch 共享及最后 geometry bytes=0 通过。无 GPU validation/OOM/internal 错误。

**失败分类与身份。** `candidates-timestamp-before.json` 是新测试错误地给中间阶段空 timestampWrites，已修测试而非生产；`wave-gpu.json` 是新 synthetic fixture 的 Group error=0，按真实 SSE 合法选出 0，已给真实非零 error，并保留计数/完整集合断言及原失败。较慢候选不追认为通过。最终源码 SHA256 `9e6b40a1ccafeb9cadf293958854a06f6b9a70e0b77ce370316916f7f9b097fd`、输出 `d2eca504b4f731d358eae5c508d4c6d07ee30e7db57e60334fb11476f7f3e35a`，最终 C oracle 及消费者 GPU 运行前后构建身份一致。既有 vendor 的 node:module browser externalization 提示保留；不改无关 vendor。未重跑未受影响的 A/B 整套、离线 cook、完整 Zorah/Bistro、全库或 present/driver VRAM 资格。停在 C 边界。

## 2026-11-12 闭包 A：需求优先级与共享池替换

用户在B结束后授权启动A，保留B全部未提交改动；不把B实现归为A新增，不启动C。[设计与Cost Card](../design/eengine-virtual-geometry-reconstruction-2026-11.md#residency-a-20261112)，证据根[`.local/residency-a-20261112`](../../.local/residency-a-20261112/)。A实现、直接语义/生命周期、最小真实GPU、实际Renderer覆盖/阴影接线及局部成本检查完成；大场景同条件性能资格留最终集成。当前生产owner为原Selection/Feedback/Scheduler/Residency/BytePool；`GeometryResidencyPolicy`只提供纯CPU压力决策，未增加长期GPU owner、额外submit、recook或同帧读回控制。

**实际改变。** 主视图不再统一最高priority：复用真实group projected error，按256单位/SSE线性编码，保留类别和16bit ceiling。packed CAS保证低16bit取max且高flags取OR，first-writer只拥有身份/count，Snapshot保留冻结、多窗口、abort与epoch规则。待处理priority和驻留bid的峰值采用两个2秒span；不把历史最高近景需求永久留到操作结束。容量不足时按进入价值与完整资源fit决定是否替换，跨Product选择，避免注册顺序偏置和“缺一页最多只淘汰一页”。完整依赖/activation root/Query/预测与reload保护继续有效；保留时间归一60Hz，反馈/fence仍用真实frame身份。新增replacement与毫秒寿命诊断，thrashBytes按实际raw payload统计。

只读分配预检检查bank碎片、size-class、node、Lease、descriptor及topology，原allocate/free donor路径未改。规划先跳过单页已不可能负担的候选，从1、2、4…页探测能fit的区间，再二分最小前缀；任何退休之前必须证明完整进入请求可分配。已请求/在途退休lease计入未来空间，重复poll只等待，不能重复花同一bid继续退休页。正常竞价拒绝或未提交退休等待不再被累计成120次终止分配错误；报告limited/qualityTargetUnmet并保留pending，不伪称收敛。

**集中验证。** 新鲜build:test、engine typecheck、68项直接unit/contract及2项B发布回归共70项通过，`git diff --check`通过。覆盖2倍阈值及全部牺牲页求和、predictive/secondary不能越级竞价、总字节足够却无法连续分配时整批拒绝、160条随机碎片/node预检与真实free/allocate判等、固定donor12000步trace不变、共享池根/Query/进入页resident祖先保护、descriptor/topology独立容量、abort/fence未完成不可复用、30/60/240FPS同elapsed time保护与实际176B重读统计、历史priority峰值到期，以及B信用/提交/回滚回归。`unit-tests.txt`保存首次42通过/1失败：旧fake residency缺新增allocationRequest seam，仅为该夹具补足数据合同，没有生产fallback。

四项硬件Chrome156/NVIDIA Turing oracle最终同一fresh build通过，GPU validation/OOM/internal均0：

- `priority-gpu.json`：4096个竞争者/4页，刻意先低后高、混合main/shadow flags、缺页/usage两类，连续3次freeze/export逐字相同；完整generation `0xfedcba98`保留。3/24/120/24px在SSE2下得到384/3072/15360/3072；真实Scheduler读取及Stage顺序均为2→1→3→0。编译实际4-bank Selection WGSL，未用测试替代生产优先级内核。
- `replacement-gpu.json`：真实MultiRuntime+GPU producer→Snapshot→异步readback→Scheduler→Stage失败→共享池替换。20分驻留页面对39分进入页连续126次拒绝，显式limited但无终止错误；40分后只规划1页176B。未提交退休又等待126次，仍只退休1页；abort保留旧映射，普通帧重试、真实fence后新页才能Stage/提交。根保留，销毁后geometry allocated/metadata/total及allocation计数均0；小fixture总账峰值6294240B，不是整浏览器显存。
- `coverage-gpu.json`：真实Renderer、130实例、128-ref packet、四个机位（包含反向及返回）、原始source独立栅格；missing/extra/maximumDepthError四站均0，最终key/HDR检查通过，无同帧readback工作控制。
- `shadow-gpu.json`：真实主视图/独立light view、off-camera caster、native alpha与publication abort/retry通过。首轮`shadow-gpu-before.json`报caster `[0]`非`[2]`，定位为旧oracle固定64B控制头把当前80B头中的诊断字当ref；改为读取现有`VIEW_GEOMETRY_CONTROL_BYTES`后原例与最终build通过，未改生产选择或断言容差。

**实际成本与限制。** 4096竞争者同时写4页的GPU timestamp回放，每命令8个独立清空/dispatch，5轮warmup、16个交替样本，按dispatch归一：旧first-writer P50/P95为0.011592/0.015436ms，当前优先级汇总0.021848/0.021988ms。约增加0.0103ms P50；它购买有效排序能力，不是GPU kernel净提速，不能外推成大场景同样固定成本。两种内核只在oracle回放并存，生产只有新owner。

压力CPU局部回放（6次warmup/12样本，原始脚本和全部样本见planning-cost文件）：候选16384、仅需相邻2页，初版全候选预检P50/P95约7.36/9.54ms；改探测区间后最后一次串行回放0.43/1.06ms。128/2048候选同类P50约0.02/0.08ms；8192候选全部隔页碎片、无法fit时拒绝的P50/P95约2.11/3.02ms，税仍存在，没有强制淘汰来制造成功。`planning-cost-before.json`、`planning-cost-first.json`、`planning-cost.json`全部保留；不同进程局部micro结果不算同条件整Renderer PERF。

当前一次delayed pump至多为一个进入页规划完整替换，可以牺牲多个小页；这一保守边界避免多个进入请求重复预支同一片未来空间，但在大量缺页且池满时也可能受pump频率限制，未声称最优批量替换吞吐。保守贪心prefix也不搜索全局最优碎片组合。完整Zorah/Bistro的同轨迹前1/3/10秒画质恢复、Demand→Effective P50/P95、重复IO/返回收敛、CPU总成本和FPS尚未重测；不能把小scene正确性、先服务高bid或局部规划耗时下降当作这些资格。B信用口径核对也明确为raw payload，descriptor/topology容量独立，已纠正旧“全部展开上传”表述。

最终source SHA256 `83580d40e8c454ba5304b7a3b7b04121770b6446f6ce41386cca8a540ef8b35a`、output `329a8945be8f31a05e6bf51aa4b3a7701e4dd386214f7e43a18dd98df23c872e`，四个GPU运行均前后身份一致。开发中一次完成后又改动源码的build被fresh检查拒绝，未拿过期结果验收；最终已重新fresh构建并验证。无commit/push，停在A边界。

## 2026-11-12 闭包 B：联合预算与批量 metadata 发布

用户授权仅完成B，后续A/C不自动启动。基线HEAD `96f01890dcca0e1ff9cbedf0f6ccbfe17899cffb`。设计、成本与范围见[设计追加](../design/eengine-virtual-geometry-reconstruction-2026-11.md#publication-b-20261112)。B的实现、直接生命周期、最小真实GPU及局部成本验证完成；大场景同条件性能资格仍属最终集成。证据根[`.local/publication-b-20261112`](../../.local/publication-b-20261112/)。未新增scatter GPU算法、recook或额外生产submit。

**实际切换。** Scheduler按原紧急度/超时/空间排序联合payload、metadata和region目标，默认128页/8MiB/64KiB/2048regions；shadow仍使用原damage/triangle限流。隐藏Stage默认16MiB raw payload信用，含公共直接Stage占用对后续Scheduler信用的抵扣；提交或取消释放，abort保留重试。A核对时纠正旧“展开上传”表述：`uploadCost`当前未包含独立descriptor/topology写入，其内存由共享heap单独限额，不把raw信用冒称完整上传流量。Residency用完整Readiness规划并搜索可容纳的最大prefix，不截断依赖传播；不可拆首项和退休允许超过软目标。Runtime按选中Product顺序收集patch，一次uploadRegions；32B地址记录相邻合并，稀疏4B flags不覆盖间隙，重叠写序不变。CPU候选通知前先安装rollback observer；后续Product或上传失败中止整个command，已准备候选全部撤销。累计指标只把已提交批次计为有效发布，payloadBytes是解锁数据而非该帧重新上传的payload；记录metadata字节/regions/copies、Effective groups、abort、编码CPU耗时及有界等待样本。

**审查与验证。** 新鲜build:test、engine typecheck、48项直接unit/command/fence合同，以及2项新增publication合同通过。覆盖隐藏信用在未提交/commit/cancel下的释放、完整generation隔离、主/阴影读回和loss/迟到、重叠/乱序区域、实际预算最大prefix、跨Product通知失败的整批rollback及单次上传retry、不可拆项/退休进展和Query可用性。没有重扫无关测试；首轮整个compact-capacity文件的旧假device缺features导致失败，未修改其余旧夹具或冒称全文件通过。新增用例最初还遗漏当前descriptor准备，修正仅限新增测试，原失败见`publication-contracts-before.txt`。

硬件Chrome 156 / NVIDIA Turing的`geometry-publication-batch`使用真实MultiRuntime、Residency、StreamingRuntime和GPUCommandContext：8个隐藏页先abort，再按72B/4regions连续4批各2页提交；逐批读取真实metadata字节，Query在覆盖不足时拒绝、完整提交后有效。8192个乱序连续/稀疏区域变成4096次copy、147456B上传，完整524288B目标逐字节相同，含未写间隙。销毁后geometry allocated/metadata/totalBytes及两类allocation计数全0；本小fixture几何总账峰值8393168B，不代表大场景VRAM或浏览器总显存。无GPU validation/OOM/internal错误。

原失败均不追认为通过：`publication-gpu-before.json`是oracle使用未分类submit label；`publication-gpu-prefix-before.json`是真实实现减半缩批导致应发布2页却只1页，已改最大prefix并重跑原例；`publication-gpu-copy-expectation-before.json`的4097预期忽略首flag紧邻末地址记录，按实际区间修正为4096，并保留完整字节判等；`publication-gpu-shim-before.json`是browser assert shim不支持throws，改为显式捕获并检查指定错误。最初build期间源码变化被身份校验拒绝，最终fresh build及GPU前后身份检查通过。

**收益边界。** 同硬件交替运行旧逐region编码回放与当前路径，共6次warmup/31个样本；两者共用生产staging allocator、相同packed字节和普通command，CPU计时含打包/规划，completion wall含排队与fence通知，未取GPU timestamp。2048个连续/离散/1024+1024混合区域，以及128+128混合区域分别测量；最后一种每command重复8次再按调用归一，不能当单帧耗时。原始样本与最终build身份见`publication-gpu.json`；首轮成本成功结果另存`publication-gpu-cost-first.json`，不择优取样。连续与混合更新减少copy已被真实GPU字节验证；完全离散更新copy不减，CPU P50受计时分辨率约束，没有证明净收益。此处不升级Zorah/Bistro加载时间、Demand→Effective大场景P95、FPS、纯GPU耗时或完整main+VSM画质资格；这些按最终整Renderer集成同成员/轨迹/SSE/缓存条件测量。本单元停止在B边界。

| 最终回放 | 旧/新copy次数 | 旧/新CPU encode P50 ms | 旧/新completion wall P50 ms |
| --- | --- | --- | --- |
| 2048个连续32B区域 | 2048 / 1 | 0.300 / 0.200 | 4.800 / 3.500 |
| 2048个离散4B区域 | 2048 / 2048 | 0.200 / 0.300 | 4.500 / 4.500 |
| 1024个32B + 1024个4B | 2048 / 1024 | 0.200 / 0.200 | 4.500 / 3.700 |
| 128个32B + 128个4B，8次归一 | 256 / 128 | 0.025 / 0.025 | 0.5875 / 0.5125 |

离散case实测多约0.1ms CPU规划成本且无完成wall收益，保留这一负结果；不为此把稀疏flag扩成整记录或启用尚无break-even的scatter。最后一次fresh build source SHA256 `6fffb9e544dd16859b5cc00a22b9f97bbd19276f2fa2e7fceadcbe2bfc2b74b3`、output `ac58f98bcac07f14d071001b429d251c68a2984a6c72bc602296063e5e428b5d`；真实GPU执行前后相同。该source上最终typecheck、48+2项直接测试及GPU oracle全部通过。闭包只涉及运行时发布；SSE、源页集合、产品字节和原渲染算法不变，无commit/push。

## 2026-11-09 完整粗层、发布复用与读取解码流水线续修

本次只改变运行时供给和CPU准备，继续使用完整ReleaseId `86dc8ba458ffee4fbf64126a9c4eab8efdb4d33177501d9f7d5b285baeda424c`，未cook/改recipe/缩成员/SSE或输出。证据根`.local/zorah-loading-pipeline-20261109/`。HEAD仍`1119e6872f599ba9913164bf9a2c66d333bedb8c`；保留开始时已有未提交重构，不把它们全部归成本次新增。设计§15和来源账本记录当前唯一策略。

**实际切换。** WorldModelDirectory现在只持CPU authored membership，模型级GPU视锥扫描/bitset/readback、query/preload demand切换、device恢复需求回放和字段GPU目录上传全部删除。ScenePublication保留每成员完整多terminal粗层Model租约至成员撤回/Scene最后消费者退休；设备恢复从完整CPU成员重建，不回放GPU地址。主视图、light-view/VSM、Query/GI不再依赖相机重新准备Model。细节页仍由GPU demand和原effective/page owner驱动；不preload52GB产品。

完整成本只读实际包：1246产品、3163资产、4155唯一粗层页，raw58,771,216B、encoded41,417,756B、metadata输入1,161,521,152B，最低GPU控制列291,879,952B；派生拓扑/descriptor及控制表余量/扩容峰仍入原ledger。示例4GiB页峰值、256MiBdescriptor、512MiB控制表、CPU各既有准入不变。Model opening仍8 credit，低预算明确失败不截断覆盖。

**重复准备与流水线。** ScenePublication用32个完整到达/全部尾项/失败取消/128ms有界合并，既有世界继续draw；稳定帧和全量prepare不付该窗口。新Native世界按真实material身份继承纯CPU绑定memo，逐项核对graph/冻结结构/资源/路由，shader descriptor按program/layout/完整profile复用并只保留当前snapshot项。GPU数值/资源/publication/query lease仍独立；旧世界unlit/透明/MASK结构不能被新编辑污染，clouds纳入world profile。协议13将host Range和Worker解码分开；原页认证、源primitive/Query、属性和拓扑仍完整。跨源相同RequestInit逐字段比较后合并，单Range8MiB/gap64KiB/overfetch12.5%；父encoded/ready/总信用覆盖排队input，单源取消不释放兄弟输入。host默认6个HTTP槽，scheduler8个逻辑准备槽，4个decode Worker，既有16MiB encoded/64MiB ready/64MiB scheduler在途和总临时预算不扩大。纯JS metadata/analysis不再因输入大而销毁Worker，冷native image进口原退休规则保留。

**真实consumer成本纠正。** runtime-03返回已解码待发布页峰998、尾部约40秒；旧2M triangle×instance/64damage软目标实际用于shadow脏页重栅格，无shadow也付其固定税。现在仅真实shadow context启用，主视图保原32页/8MiB上传/64MiB在途背压与普通提交；无私有submit、读回控制本帧可见性或半模型发布。runtime-04返回staged峰213、约31秒，改善但未消除细节长尾；不能将粗层完整或内部收敛当速度达标。

**集中验证。** engine/Zorah targeted typecheck、新鲜build:test、116项直接合同通过：全成员/多Model到达与有界尾项、原子稀疏patch/撤回/失败重试、完整root生命周期、共享Model/多world/query fence/device loss/迟到、material/MASK/GI/冻结profile/CPU memo与各自数值缓冲、真实transferable Worker/协议认证/腐败input/共享取消/HTTP与busy decoder重叠、range/ready/credit、refinement及shadow/main成本边界。原夹具缺capacityRequested/cancelPreparation、取消HTTP旧期待销毁Worker等失败保存在初始tests文件，再按实际owner迁移；另尝试的旧native-material-bindings测试因退休createNativeDiffuseBindings导入失败，未恢复旧API，重要当前绑定/资源/数值由native-material-scene合同覆盖。未扫全库或重跑无关离线产品测试。

runtime-01/02常规与03/04快速路径全部完成；每个完成停靠点3163 coarse Models/4155 root pages，missingRoots/unpinnedRoots/GeometryPending均0。快速六次1.2秒预设切换也逐次检查实际映射/pin，未复现579模型停载；不追认旧02唯一异常或证明所有时序。r04 native准备184次/累计异步wall32.10秒，初始之后到返回不再增加；旧07约363次/45.94秒（不同缓存/供给策略，非严格CPU对照）。初始只4个Worker/0退休，rapid取消后累计16创建/12退休、Worker失败0；不是所有取消都不需要终止正在解码的Worker。

|路径|旧07常规wall秒|r04最终完整路径wall秒|
|---|---:|---:|
|初始|156.728|110.656|
|近景|34.571|20.235|
|六次快速往返后|未运行|9.339|
|鼠标转向后|36.129|16.109|
|WASD后|41.018|22.335|
|恢复|4.761|4.549|
|返回|31.051|30.665|

r04包含额外rapid历史，OS/driver缓存不隔离，不能称严格同路径冷盘PERF。返回仍约30秒/累计7939细页淘汰，数据不支持声称所有长尾解决。r04全程longtask105/总6.774秒/max140ms；初始CDP主线程TaskDuration99.886秒、renderer进程CPU261.739秒/约110秒wall，返回12.577/43.330秒/约30秒wall。异步native累计wall不是上述CPU；Chrome GPU进程CPU不当GPU硬件时间。render同步平滑采样初始P50约6.17ms/返回5.59ms，不当原始逐帧分布；本lab未重取GPU timestamp、present或正式FPS资格。

最终r04构建source SHA `a83d8028d132a81df53f95d2a6d62d3cbe8c098661b4c73b35583de87dd49df0`、output `ab58fae5520c694941dc99d6bd2134b12975c30035361bf221ec1b39a3313f9e`，测量前后完全一致。GPU geometry总峰4,779,297,360B（含旧代/metadata），返回resident payload3,340,014,288B，非全driver VRAM。卸载1246产品全部退休，content/sharedCPU/world/IO归零，最终device destroy后页/metadata/总字节/分配计数全0。无目录清理、提交或push。

r05同build附加4机位正常frame depth/key，交互部分完成后原始源参考的Playwright大payload桥接关闭浏览器，失败原样保留，不能标整个r05成功；采样不丢弃。独立reference.mjs改用现有node:http Range流式服务，读取保存的冻结depth再对原glTF栅格，不重复cook/加载。4站基本key检查nonfinite/foreground-empty/invalid-bits/background-nonempty全0；完整源对照结果如下，qualityEvaluated仍false。r05大base64读取引入的诊断longtask不能拿来当正常交互开销，成本以无readback的r04为主。


独立源对照最终完成：`source-02` wall281.463秒，从原始glTF读取5728个Range/13,207,759,554返回字节，解码累计37,003,254,024B/2864 primitives/1,558,749,546唯一源三角形（299 primitives可证明在四个冻结frustum外，源成员不变）。四站missing/extra分别初始23/27、转向0/0、行走1/0、返回23/27，超2px missing全0；行走仍有1个内部缺像素，不能把0个超2px当逐像素覆盖通过。reverse depth相对误差P95约0.000218/0.0000242/0.000289/0.000218；初始和返回2073600个depth逐字节一致。face-normal源色不是完整材质参考，极薄轮廓/depth discontinuity仍会有大max误差，逐pixelprimitive/法线/motion与photometric未资格，qualityEvaluated=false。两次参考失败原样保留，不追认为通过。

## 2026-11-09 完整 Zorah 示例、资源档位与实际验证

后续用户自由漫游反馈及本机交互复现保存于`.local/zorah-interaction-20261109-01/`、`-02/`、`-03/`，不能被下文固定机位结果代替。01在真实新机位捕获`Geometry frame certificate exceeds complete u32 vertex/triangle/traversal counters`：全场保守cluster上界乘128超u32，实际队列已有有限分批，却因诊断计数拒绝整帧，示例停止后画面未完成。这不是显存满；现改80B control＋四个进位字，CPU仍检查真实cluster/node队列命名空间。主/恢复/packet窗口reset/finish及共享WGSL消费者同步切换，无产品recook。34项直接容量/streaming/refinement合同通过；真实GPU窗口满载/尾部与跨u32并发进位、cluster current-HZB/source coverage通过，原样`window-gpu.json`/`recovery-gpu.json`。另运行的旧geometry-budgeted-residency被退休模块404挡住，native-surface multi-product被旧固定pipeline concurrency=16断言挡住，均原样保留为失败，不称生命周期全通过。

新增`validation/labs/zorah-interaction/run.mjs`使用真实示例鼠标/WASD、松键驻留、暂停恢复与返回；固定1920×1080/DPR1/SSE2/完整成员，按秒记录相机矩阵、模型/page/CPU/GPU账与只读事务状态，无头硬件GPU避免前台输入污染。内部收敛必须与模型/page清空同时持续成立，超时失败，不能拿加载中高FPS验收。示例现显示实际SSE/输出、模型待准备、页待服务、容量/错误状态；致命错误直接显示可见alert，不只留console。

02转向后模型pending579、页面pending0、无IO/分配错误、仍渲染且dirty，持续至300秒超时，证明存在独立的偶发模型发布停滞，尚未定位最终原因或修复。03带只读owner观测的同路径完成：初始205.928秒、近景38.429秒、转向47.021秒、WASD后56.762秒、暂停恢复4.474秒、返回36.490秒；相机释放输入后矩阵稳定，Mouse只旋转、WASD实际移动，卸载完成且无pageerror。一次成功复跑不能追认02已修；只读观测也可能改变时序。新停靠机位尚未重做原glTF depth/key对照与正式GPU性能窗口，这轮没有宣称全交互画质资格或加载速度优化达标。后续优先冻结失活时的Renderer准备/ScenePublication candidate/lease与capacity事务链，独立计读回需求、已准备内容与已提交发布，不能靠扩大显存或隐藏实例处理。

2026-11-09后续源码与来源对照纠正上述观测边界：02的`world.error=null`来自`WorldModelDirectory`，并未覆盖实际`ScenePublication.error`；272秒reader bytes未增加只证明`AssetRelease` reader未增，不包含Worker直接几何IO，不能追认为全链无IO或排除发布错误。确认并修复两处缺陷：`build`分片让出后被取代可能在返回`PreparedPublication`之前抛异常，Renderer原重试判据此时尚未赋值，误锁存为终止失败；该失败又被diagnostic漏报，而旧世界继续提交。现在预返回supersession携冻结覆盖witness，仅同活跃owner/未提交可重试，普通数据失败/withdraw仍终止；公开错误及refinement传播真实失败，显式成功retry开启新observer。独立受控129→130行构造、回滚后witness、Renderer重试/普通失败/撤销、旧世界存活时错误传播回归覆盖这条路径；原错误漏报负例保存在07/publication-error-before.txt。02未保存实际内部异常，不能断言这就是当时唯一触发异常。

完整包45.43MB定位表固定8MiB导致哈希prefix LRU反复换入，已接通独立可配置locator预算；本示例64MiB，不改SSE/输出/几何页或descriptor预算。实际包1024次相同查找，8MiB读取181,717,152B/978淘汰/2332.8ms，64MiB读取45,429,288B/0淘汰/606.8ms；此为HTTP/认证/解析回放，不是物理HDD读取或整场景3.8倍提升。对应reader认证/取消/回收等7项通过。

05相同完整场景常规交互初始225.146秒、转向47.286秒、行走后47.917秒；06增加快速往返也完成，不能据成功复跑抹去02。07仅locator预算/读取口径修正后相同路径156.728/34.571/36.129/41.018/4.761/31.051秒（初始/近景/转向/行走后/恢复/返回）；初始模型ready约132.38→88.07秒，最终内部收敛仍需约156秒。初始常规发布约498→363次，native准备累计等待约74.66→45.94秒，这不是CPU秒或独立可相加的耗时。05/07无头硬件、同成员/分辨率/SSE，OS缓存/时序未隔离，属本机交互对照，非严格冷盘PERF。07晚于完整模型发布仍持续Worker细节读取；内部收敛/截图不等于完整source coverage资格。发布重试修复之后的快速往返验证单独记录，不能拿07充当其GPU接线验证。未recook/改release字节或清理目录。

最终build:test source SHA `8f2e2b64dc104db945a5a0d7a63b4152d237a0ae166f568e84ec9799cce8ed47`、output SHA `078d2fb6ce620826661116134d3055b6eea667cd05ab498a789cb687fb7229a8`；engine及Zorah targeted typecheck通过。Scene/reader/locator共24项独立合同（含单独补跑的纯view demand、258行mixed arrival/eviction分片返回用例），3项新增Renderer retry/error/observer回归通过。该mixed用例确认源revision完全不变时，返回需求仍会在build尚未返回时触发取消，重试后258行均非GeometryPending；没有用作者场景变更代替相机需求语义。

08为发布修复后的新硬件交互运行：从近景冷加载160.431秒，六次1.2秒快速近景/另一侧切换后驻留5.497秒、鼠标转向38.432秒、WASD后37.219秒、恢复4.489秒、返回57.838秒。与07不同的路径/缓存历史不能相互冒充同条件提速；返回仍近58秒，加载长尾未完成优化。全部停靠点pendingModels0、公开publication.error空、准备ready，无pageerror；最终GPU geometry账allocated/metadata/total/allocations均0。期间捕获`AbortError`与`Model content cache retired`，原`failedPages`累计字段在部分站为6，未吞掉或改成0；它混入了激活取消，不能把该字段当终止失败或本轮全零资格。`scene.build`本次浏览器trace无失败，故只由独立受控用例证明预返回重试分支，不能谎称08再次触发02同一错误。所有原失败和08 raw JSON保留；原glTF覆盖/画面对照、GPU timestamp/正式FPS/OS物理磁盘与VRAM仍未在此lab重新测量。

用户授权完整public v2场景。证据根`.local/zorah-full-20261108-01/`，最终`report.md`和`zorah-runtime-20261109-06/`，ReleaseId `86dc8ba458ffee4fbf64126a9c4eab8efdb4d33177501d9f7d5b285baeda424c`。1,627,207,159唯一/18,937,042,387展开源面、16988原节点、19144 primitive/19067聚合placements、1246 Products/237734页；独立placement审计逐16个Float32字一致无遗漏重复。完整产品已发布并逐blob/page独立验证，运行时修复不改产品字节，没有重新做LOD。runtime闭包52,126,122,437B；原发布失败＋恢复累计active wall18,919.163秒，独立验证1,475.653秒，重叠Native任务wall/CPU及存储阶段另见`complete-cook-accounting.json`，不与旧子场景作同条件算法A/B。

完整场景暴露三个真实容量/观察问题：共享CPU描述1GiB不足；复用层固定32MiB错误拒绝三项合法大domain（43.31/40.79/38.08MB descriptor+analysis）；resident descriptor固定64MiB约838859 slot，在页池仅约1.43GB时已不足。Loader预算贯通同一ModelAsset/Reusable owner；descriptor显式按device limit协商、共享pool合同固定、进入原metadata ledger，失败区分`resident-descriptors`并回滚创建资源。最终机器档位Loader/shared CPU各8GiB、Query CPU4GiB、descriptor256MiB/3355442 slots、控制表稳态512MiB。四bank/30位字节偏移仍为各1GiB/总4GiB页峰值（包括增长新旧代），5GiB请求实际会被夹回4GiB，示例改报实际值。无质量/成员/SSE变化，无新owner或fallback。

另修大usage反馈多窗口的consumer错误：中间窗原先撤销上份完整观察，造成无缺页仍永久跳变。现在完整snapshot末窗才推进certificate，中间usage不推进也不撤旧证明；miss、epoch、错误仍立即失效；两份独立完整观察才可收敛。31项streaming/refinement/descriptor测试通过，旧MeshletWork/缺preparePageForUpload的假residency迁当前合同，不恢复旧生产ABI。2项真实Worker预算/失败退休测试通过；RTX2060 SUPER真实compaction→异步map→三页/单record窗口→certificate→active miss撤销oracle通过，见`feedback-convergence-gpu.json`。属于Local容量/生命周期glue，既有meshoptimizer/NVIDIA pin/license和采用范围不变。

最终测试fresh build前后source SHA `cbaf3fc6c5a17470a2be1391666922a1d85509527779a87f8385717daea6e2c4`、output SHA `094ac5b555361fbbf8e651a086b8b9e0144930cdb252f6a416debcb925db4191`。固定1920×1080/DPR1/100%/SSE2/双方向光、基础效果关闭、全部成员挂接、无preload。六站各收敛后30秒正常提交完成窗口，三组独立32帧timestamp：

|机位|正常完成FPS|帧间隔P50/P95 ms|GPU command P50 ms（traversal组）|
|---|---:|---|---:|
|建筑|29.56|33.3/34.0|27.872|
|庭院|39.79|32.0/33.8|23.683|
|植被|59.98|16.7/17.2|11.701|
|反向|40.03|18.8/34.2|21.189|
|返回|29.96|33.3/34.7|29.372|
|全景|37.85|32.2/34.3|23.593|

表中GPU各组分位数不能相加当一帧；详细最终数字以原JSON/report为准。建筑约341043 clusters/35837014面，4batch/49最坏预编码windows；返回约341048/35837156面、4/51。CPU render同步P50建筑2.5ms/返回3.5ms，不是OS CPU。移动完成约5.25–21.07FPS、最大间隔166.6–401.1ms，world publication max约37–80ms、material stage max约9.5–24.1ms及configureTraversal变化视图成本仍明显。未达60FPS目标，也不把200ms级移动长尾追认为已修。正常GPU已有20–28ms超16.67ms预算；同document空rAF P50 16.7ms（无GPU提交）只能解释快视角刷新上限。

建筑descriptor used1004728，转向后约210万，无descriptor失败；几何页allocated最终3.547GB、geometry总峰4.780GB（含metadata），全卡nvidia-smi另有用户应用及driver，反向采样约7.1GiB使用，不将geometry账冒充全卡显存。源HTTP Range返回量不当物理HDD读量；OS/driver缓存保留。正式性能窗之后，对全部六个冻结矩阵独立从原始glTF解码并硬件光栅，不用cook LOD自证：建筑/庭院/植被/反向/返回/全景missing为23/507/794/201/23/0，超2px为0/6/0/0/0/0，所有基本depth/key/world非法计数0。返回截图3像素不同、最大通道差74。参考色图为face-normal，未资格完整材质/法线/motion或逐pixel身份；qualityEvaluated=false。

完整运行卸载后1246产品全部退休、contents/lease/sharedCPU描述/worlds/Loader实例/在途读取归零；device空容量留至destroy。另实测示例partial-load 328产品关闭后，device destroy几何页/metadata ledger及allocation计数全0，见`example-unload-after-destroy.json`，不冒称全driver heap trace。01/02预算失败、03实际allocation失败、04用户切档中止、05反馈收敛错误与06最终完整结果分别保存，不覆盖或追认。最后仅示例增加destroy后账本观测，不改已测引擎build。未删除目录、未提交/推送，源/旧release/CAS/历史证据保留；未运行全库无关测试或全材质photometric资格。

## 2026-11-08 移动 CPU/发布长尾与覆盖残差续修：最终实际结果

证据根 `.local/virtual-geometry-motion-20261108-01/`，最终 `report.md`、`zorah-runtime-03/analysis.json`、`comparison.json`、`coverage-analysis.json` 与 `small-runtime-02/analysis.json`。本次未全部验收：CPU与发布显著改善，庭院残差仍16像素，移动尚未60FPS，返回稳态另有未定因completion/RAF长尾。下面旧节结果保持历史快照，不覆盖成当前通过。

已实施：`GeometryTraversalCertificateView/Builder`共享冻结投影常量和每实例scratch，compatible publication只复用CPU存储，revision参与cached cut失效；完整forest直接入队，frontier仅revision/地址变化上传。32768/0/4096 moving proof诊断得到32.48/38.47/35.28完成FPS与14.6/6.0/9.1ms同步P50，最终变化视图只做完整all-LOD instance envelope，保完整topology/DAG容量，稳定后16384/frame、4096/instance细证明；未截GPU queue或删任何root/实例。`GpuMaterialStore`完整publication单次staging+slot-run copies，纯编码按canonical/program/binding/texture/mips/surface revision核对，所有generation每次重写；独立fresh-owner byte对照与abort/fragmented slots/fence保持。没有新GPU cache或双material owner。

产品采用 `meshoptimizer-clod-coverage-error-v7-9e1f07b159d3`：修净source位移不能替代transition路径累计的问题，实际fine/coarse snapshots逐次dilation补计；另对双面域计算连续fine surface→coarse surface保守界并沿DAG累计，与完整donor/属性误差取max。`GeometryCoverageError.h`点三角形Voronoi核Adapt three.js r180 `0af9729d0c143a86a1d725d6e2c3ad83301f3f34`/MIT；median BVH候选加速、同一凸target角点最大距离与有限细分为Local，许可在header。源叶/Exact Query、属性、拓扑、Render bounds、ABI5与所有消费者不变，Native/WASM同内核；不是symmetric Hausdorff或逐像素coverage保证。固定meshoptimizer/NVIDIA pin及既有移植分支不变，具体映射归[来源账本](../porting/renderer.md)。

新鲜同一358M包：源SHA `7003dbd314472b4ac62973c881f98f242f775980c560f5a8801a55965540b77b`，358189766唯一/2826094368展开源面、3347原节点、3728primitive-domain/3692聚合placements，245Products/47151页，G10184852960B/Q3489514440B。ReleaseId `0e3a900947109a2cb7bcfcebc3e61de8494858e53ba1e8aefce0955fb24a9864`。D HDD input/CAS/release，cook/publish1328.355s、independent verify94.908s、total1423.277s；catalog63.008s、geometry critical path900.433s、publication/integrity341.396s、accounting23.377s。Native LOD累计coverage1559.938s、clod1098.518s，新增`coverageWallMilliseconds`独立计账；累计并行任务wall不能当critical path。完整leaf与placement由所有页独立WASM验证，后续runtime修复不改产品，最终复用该v7包未再次recook。

|移动至|旧完成FPS→最终|旧同步P50→最终ms|最终间隔P50/P95/P99/max ms|long tasks|
|---|---|---|---|---:|
|庭院|26.776→44.483|16.6→5.0|19.0/43.7/50.5/68.3|0|
|植被|34.846→46.255|15.6→4.6|18.2/38.0/42.5/88.0|0|
|反向|30.064→38.162|12.7→5.2|20.7/52.0/60.4/75.1|0|
|返回|49.606→45.817|11.3→3.8|18.2/41.0/55.3/59.4|0|

返回移动CPU下降但完成FPS降低，不能只报前三段收益。最终steady建筑/庭院/植被/反向/返回的GPU command P50为8.681/9.244/6.088/7.859/8.745ms，完整数值以最终原JSON/report为准；新v7增加必要细节，不与旧低覆盖产品算严格单算法A/B。首/返均126890 clusters/14243738 triangles、8windows，GPU各阶段近似同成本；返回steady完成56.408FPS、P99 19.4ms，但max119.8ms，另有106.6ms提交间隔，CPU同步max3.7ms且无long task。timeline同时出现RAF大间隔和gpu-completion deferred增加，publication不变；未采到该异常帧的连续GPU timestamp/OS调度trace，不归咎CPU发布或硬件下限，也不声称全路径无卡顿。正式32帧GPU窗口与异常不是同一窗口，不能用其P95解释异常。

最终移动 `configureTraversal` P50庭院1.6ms/反向1.5ms，world publication max庭院11.4ms/反向13.5ms，material stage max4.1/4.4ms。本轮中间同v7包runtime-01原反向world61.3/material46.6ms，修后长尾显著下降。最终renderer进程CPU每10秒移动窗口约37.725/44.311/40.849/18.335秒，含同renderer process并行worker工作，未单独拆worker；与render同步wall5.0/4.6/5.2/3.8ms、主线程task7.654/5.501/7.061/3.919秒分开。没有将Chrome GPU进程CPU当硬件GPU时间。

覆盖最终五站超2px missing20/16/4/3/20，旧30/33/9/44/30；庭院missing2332/extra707，basic depth/key错误0，首次返回depth字节一致，截图1像素不同/最大通道差2，未宣称严格逐像素一致。真实残差盆栽placements1227–1234和香炉9677/9678重新提取诊断，最大5像素连通块源pixel距连续选中triangle0.067–0.119px，8个香炉像素0.004–1.829px，均可在连续距离≤SSE2时没有邻域像素中心命中；不能把全部16归foliage或HZB。原样本仅取mesh第一placement不足以代表实际缺口，本轮已纠正。原始source reference在SHA、near与五矩阵逐字相等后复用，production depth/key独立重采，qualityEvaluated=false。树叶剩余点和完整material/normal/motion尚未资格通过。

`simplify_regularize=true`候选独立v8小包远缺失7→1，但total397→484、triangles117489→152619，未提供完整coverage保证，生产已撤回恢复v7；候选与失败证据保留。后续离散sample覆盖不能靠净几何距离、容差扩张、强制全叶或产品伪身份宣称通过。

Dungeon fresh闭环：7990584B输入、72137面、798placements，cook138.991s/verify1.384s/total140.378s；14G Products/76页，G3332864B/Q919248B，physical6350682B；缓存恢复19.987s且ReleaseId同为 `f4dd74bba640aea129474e8a42e20dea81b35684de7c42d8393f2404b6589e1f`。最终运行三站正常完成约56.8FPS、移动max19.8/31.9ms，源missing/extra0、basic depth/key错误0、返回逐像素一致，卸载归零。最后GPU source-lifecycle检查forced publication/frame abort、late withdrawal、shared scene/query、device recovery和最后fence，device geometry ledger0。所有分配/resident/retiring/pins口径见原始analysis，不冒充完整driver VRAM。

最终直接合同、Native oracle、paired WASM source/build hash、真实GPU coverage/shadow/MASK/lifecycle结果与build日志保留。不运行全库无关测试、完整1.627B Zorah、present/VS-cache/driver heap、全photometric资格。原错误诊断路径、测试seed第四字误比、v6未解残差、v8候选与中间runtime均不追认为最终通过。没有清理目录、reset或commit；旧指定release、zorah-358m-02、源/external buffer、共享CAS及validation全部保留。仍未达到60FPS移动和coverage零残差验收；后续方向需离散sample覆盖约束及真实consumer成本、异常completion/RAF联合trace，不能归咎硬件或盲目recook。

## 1. 当前状态与施工约定

2026-11-08 本轮追加授权将六类性能问题作为同一次完整工程连续纠正，不按下文历史A/B/C标签交付或停顿。旧7节结果保留失败及当时快照，不证明当前修复通过。

2026-11-08 用户曾追加授权按[新设计](../design/eengine-virtual-geometry-reconstruction-2026-11.md)连续实施 A/B/C，整链接通后集中小模型验证，再在新目录完整 recook 同一 358M 子场景并测运行时。当前已进入集中验证与大样本阶段；不动旧包与缓存，不使用子 agent 或设计 skill。本文后面的“未运行”仅描述尚未取得的结果，不能把设计采纳当完成证据。

本次复核 HEAD `04e32ee9018f100df8c7360e13f81e453af5f56f`，337 项既有改动（此前轮次213项不是本轮起始数）。实际实施必须再核对 HEAD/worktree，保留这些改动，不能 reset 成历史提交或把旧脏改动算本次成果。上一版的已实施结果与失败保存在[历史执行记录](eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)，不迁移成新计划的“已完成”。

四个目标全部进入同一次生产替换：三范围分离、层次预测/恢复、属性约束重定义、resident descriptor/ref/key/packet 新产品。工作跨 Native/WASM、离线发布、Worker/IO、世界、GPU、材质/阴影/透明/Query 与退出。三个部分是依赖顺序，不是三个长期可混用生产阶段；施工中可临时断链，不每完成几个文件停下询问或跑整轮测试。

| 顺序 | 完成的闭包 | 当前状态 |
| --- | --- | --- |
| A | 源/属性→clod→三范围→G5/Q5/OEGPACK6→发布/验证→CPU/Worker 准备与描述符输入 | Native、两种 WASM、Worker、发布/verifier/accounting 接通；Dungeon与358M离线及独立验证完成；发布I/O重构另用已有358M产品验证，见7.5 |
| B | 唯一驻留→asset/world 增量→View 层次/恢复→有界 packet/key→全部几何消费者 | resident descriptor、有效组容量证书、两遍选择/恢复、indexed packet、ABI5 已成为唯一生产链；大样本容量/成本待实测 |
| C | 全部 renderer/effect/public/tool 消费者、容量/生命周期复核，一次生产切换，删除旧依赖 | Surface、VSM、Query/GI、AO/SSSR、debug/Temporal 与 Mesh/GLB 接通；旧生产 owner 删除；退休表示测试仍在清理 |
| 集中验证 | 新鲜构建、必要独立 CPU/GPU、小资产全链、同 358M 子场景和固定条件集中实测 | 小模型真实 GPU、独立源覆盖、两能力档、Query/GI、VSM、组合效果、abort/retry/device loss 已通过；358M离线及发布验证完成；五机位runtime/原始源对照已取得，性能明显不达标、质量仍未资格通过，见7.6 |

开发时只在真实编译/数值疑点需要时做极小检查，GPU 作业串行；这些不变成每部分全套 benchmark 门禁。全部连接完成后统一验证。明确已知 bug 必须在对应 owner 修正，不能以“集中验证再说”保留占位实现。

## 2. A：产品与 producer 一次改完整

### 2.1 施工范围

| 源码簇 | 完成内容与直接消费者 |
| --- | --- |
| `asset-core` importer/canonical/recipe、GLB canonicalizer、procedural/Mesh 入口 | 属性来源 authored/generated/absent、各 Lock 原因与交集、source occurrence 与接触域；共享 Native/WASM 输入协议 |
| `GeometryCooker.cpp`、固定 `clusterlod.h`、CookedGeometryDomain | 保直接 clod；128v/128t/group16 起始 profile、partition_sort；拆 metric/Render/Query，取消 Render 包含 fine closure 的断言；保完整 terminal/empty/stuck/foliage |
| `DecodedGeometryProduct.cpp`、OegPackWriter、geometry/query readers | G5/Q5/OEGPACK6、bundle readiness 输入、control shards、独立 G/Q、exact leaf 复用与对应；新 transport tag |
| Native CLI、WebGeometryCookerAbi、single/pthreads WASM、source manifests | 同一 kernel/profile/schema，真实工具 hash；不允许原 Native 新 Web 旧或只换 type 声明 |
| offline compiler/pool/store/checkpoint/assembly/planner/repack/verifier/accounting | warm session、compute/retained/commit 独立信用，dependency cohort、顺序 HDD writer、空间页/shard、恢复不重进编译；完整独立发布验证与同会话统计 |
| AssetRelease/provider/Worker/preparation/spill/OPFS | readPages/priority/signal 完整贯通，新目录/codec/验证与角点 rotation 恢复；输出可信 payload+80B descriptor rows；无 primitive-index 档调用固定 provoking-index 内核派生 topology；render 不先读 Query |

属性策略明确保留当前生成 normal 着色与 soft 权重，去掉仅由生成 normal 差异引起的硬 seam/all-protect；authored seam、UV/tangent sign、真实材质/contact/topology 由各自语义保留。不得把 normal weight 改零或删除 source identity 当加速。

metric 使用固定 donor support/error；callback 分别产实际 Render AABB 与 Query 后代 envelope。所有 group 正反 SSE 读同一份规范化 metric；Query verifier 保后代包含与 exact source bijection，删除的是错误的 Render→Query 共字段合同。

### 2.2 A 的内部完成条件

- 各 producer 与 parser/Worker 使用同一版本与字段事实源，Native/Web/WASM 都能产生同一个新 decoded 合同。
- 格式没有无 consumer 的 lineage/domain 副本；有直接消费者的 source/coverage/材质/精度语义都有明确字段与认证处。
- group bundle、全部 terminal roots、exact Q/G 依赖可在无 runtime 桥的情况下表达。物理页/pack 限制不会导致半 group。
- checkpoint/receipt 缺失或腐败失效实际依赖；新身份不覆盖旧 cache。source lease、输出信用和取消排空闭合。
- 发布 root 原子替换前，全 shard/block/schema/source/placement 验证仍完整；没有用缓存“已通过”标签跳过独立 verifier。

这里要求产品闭包可审计，不要求在 B/C 前运行完整 renderer 或 Zorah。A 完成后继续 B，不把旧消费者接到临时 adapter 来维持演示。

## 3. B：驻留、前端与几何执行连续替换

### 3.1 唯一驻留与增量世界

整合现有 `VirtualGeometryResidency/GeometryProductMultiRuntime/GeometryProductBytePool` 的分配、metadata 与 lease 职责，形成一个 device owner 的内部子组件。完成：

1. 80B resident cluster schema、descriptor slot/generation、payload bank、格式/材质/source provenance、实际 Render bounds；immutable page 认证后一次准备。
2. asset header/root/control frontier 按 `(Product,asset,deviceEpoch)` 准备；巨大模型按空间目录 shard 细分，不能按整体 Model 重复准备。全世界实例成员保持稳定。
3. ScenePublication/GpuRenderWorld 的 structure、transform/flags、appearance、asset binding、page-map 各自 delta；稳定帧不扫描全材质/source/lease。
4. group bundle 全部上传且真实 coarse 祖先有效后原子 effective publish；View/main/shadow/query/preload 独立 lease，最后 reader fence 后回收。
5. read/Worker/ready/upload/GPU 压力背压、过期 View epoch、late completion、inflight operation 退出、取消/失败/retry/退出与 device loss。停止 RAF 也能 drain。

### 3.2 新 View 产品与恢复

替换 `VisibilityWorkSet/HierarchicalWorkGenerator/PackedVisibilityPass/TemporalOcclusionWork` 之间的旧产品边界，连同 WGSL：

- 实例/空间树的实际 Render cull，单独 metric SSE；完整 mutually complementary group/cluster 选择。
- previous-HZB 预测拒绝 node continuation/group mask，current-HZB 恢复。camera cut/motion/near 不可信项保留；两遍冻结 instance/material/metric/page/descriptor snapshot。
- group 分类输出 GroupChoice 与一次 8B ref；不同小 group 打包工作 tiles，subgroup/portable 版本同语义。
- 预测 frontier 容量证书：预算未覆盖的 subtree 首遍直接处理，不能溢出后丢 continuation。首遍 HZB 供恢复，恢复写 depth 后重新构建最终 history；GPU 间接计数控制必要构建，不等 CPU readback。
- traversal shards 分的是空间叶集合，不是 LOD root；所有 shard union 必须等于未切分的合法 cut。

### 3.3 新 geometry packet 与 key

建立一个 View Geometry Execution owner，完成 unique vertex transform、保守拒绝、存活 compact、indexed output、原 primitive 身份、capacity/reset 与 scratch live range。主/恢复使用同一个 owner。bin 输出范围由 packet 内真实输入 counts 的前缀给出，不按每个 bin 重复预留整份容量；完成后发布实际 indirect counts。

ABI5 `rg32uint` 输出 `(instanceSlot, residentClusterSlot24|primitive8)`。两个字段从 CPU schema 到 shader、FrameProgram/BindingSet、NativeSurface、时域/debug 全部一起改。最终 winner 不引用 packet；可按同队列顺序复用 packet scratch。每段控制参数/indirect slices 不相互覆盖；最终 geometry-status 由 GPU 汇总，失败时 Surface/history 不消费半帧成功结果，不能把 CPU submit 成功当作几何完成。

初始 packet C=16384，按真实 limits/coverage attrs/预算缩小；primitive-index 档最坏几何约72.125MiB，不能忘记 MASK 属性、控制、reject 和 in-flight overlap。能力 profile 显式协商 `primitive-index/subgroups`；无 primitive-index 档直接复用 meshoptimizer `meshopt_generateProvokingIndexBuffer` 的 page-ready topology/reorder，唯一顶点只变换一次，再输出存活 provoking aliases，以 flat-first 传原身份。该档 V'≤V+T、同 C 几何约104.125MiB及派生 topology 常驻成本另计，不能恢复旧源角点/cache owner。

保守 triangle rejection 不能搬入原漏 1 像素分支。数值不确定者保留；不需要它也能完成正确 indexed 闭包。未来集中验证若证明分支不赚钱，直接在新 owner 中删除优化分支，不能保一个长期诊断/测试路径。

### 3.4 B 的容量闭合

| 资源 | 最坏域与解决方式 |
| --- | --- |
| roots/metadata/descriptor/page banks | 计真实 unique decoded/pinned/retiring/overlap；创建前 capability/总账准入；不把上游预算外粗层漏计 |
| traversal/GroupChoice/ref | 当前 admitted metadata/effective 集合的保守 batch 证书；按完整空间 leaf ranges 切 batch，无叶×全世界最大预分配 |
| reject node/mask | 全帧有限 arena；只对预先有最坏 frontier 证书的完整 subtree 做预测，其余首遍处理 |
| clip/index/primitive/coverage attrs | 按 packet C 与128v/128t输出上界；有序 reuse，真实 count；不一次输出全部 16T/20V 常驻 |
| command/grid/bin | 预编码 ceil(W_bound/C) slots，空 draw0；计 K×B，u32/二维 dispatch/binding 限制一起认证 |
| 错误/overflow | 非法或证书失配不发布成功产品/history；不是 clamp、half-instance 或 root 补丁。正常超容量通过完整分批解决 |

删除旧 candidate→failed instance→root recovery→final 的容量机制；root 缺页覆盖仍保留。旧 root 回退会把最坏量与已画工作问题再推给下游，不能继续作为 packet overflow 的答案。

## 4. C：全消费者、生命周期与原子切换

### 4.1 逐 producer→直接 consumer 核对

| 闭包 | 必须接通的真实入口 | 不能只改 type/fixture 的语义 |
| --- | --- | --- |
| main opaque/MASK/recovery | NativeVisibility、surface native shader、FrameProgram/Bindings/Lowering、VisibilityFeature/FrameCoordinator | 两遍 final key/depth、coverage、count、same snapshot |
| native material/Surface | geometry_source_decode、surface_geometry_reader/completion、native_surface/execution_bins、StandardMaterial | winner C/X/Y、normal/tangent/UV、HDR/preExposure、唯一 writer；无候选全量 SurfaceRecord |
| ordinary Mesh/GLB/procedural | loadProductModel、Web runtime cook、ModelAsset/Definition、Reusable products、spills | 所有入口走同一 G5/descriptor/packet，无旧 inline geometry owner |
| VSM/light-view | ShadowGeometryWork/Bounds、VsmAtlasRasterPass、vsm_geometry/receiver_demand | light-view/SSE/dirty domain、off-camera caster、MASK 与独立 pins；不借主 cut |
| transparent | native forward/透明排序或既有透明 owner | BLEND/order/alpha/motion、同一几何身份与源属性；opaque HZB 不能错误隐藏 |
| exact Query/GI | QueryDirectory/Cut/WorkingSet/Coverage、WorldRayScene、SurfelGI | exact source precision/coverage 与 Query closure、Q/G 对应、source/instance lifetime |
| temporal/effects/debug | NativeTemporalSeed、SSSR、XeGTAO、FSR3、GpuVisibilityDebugResolve、picking | 全部 ABI5 读取；history own identity/失效，不保存 raw临时地址跨帧 |
| 退出/恢复 | ScenePublication、FrameCoordinator、device residency、GraphicsContext、asset leases | abort/retry、late generation、multi Scene/View/device、停止RAF、真实最后fence后 reuse |
| public/tools/tests | root/assets/integration/devtools exports、accounting、counters、NativeScopes、oracle protocol、WASM manifest | 删旧ABI表示依赖；保留重要语义的独立预期，能力不足/未运行不能写通过 |

重点核查 material/texture publication incarnation 与几何 frame snapshot 一起提交、原始 primitive 顺序与 mirrored emission、一实例多资产/材质域、device loss 后 Query 句柄，避免只完成主 opaque 绘制。

### 4.2 一个生产切换点

在同一 architecture unit 内完成新生产资源创建/编码、全部绑定/reset、abort/retry 和 retire 接线，移除旧调用入口。切换后 producer 与全部 production consumers 只认新 ABI；不把用户配置或测试开关当 A/B bridge。

删除清单按最终可达依赖确认：

- 40B `GpuMeshletRasterWork` 生产 schema/队列，旧 VisibleCluster/candidate/final 与失败实例 root-overflow product。
- 旧 `MeshletWorkCandidate/VirtualGeometryMeshletWorkCandidate` owner、旧最终全 W TemporalOcclusion flags 链。
- `MeshletBucketRaster/NativeRasterWorkPartitions` 的旧多次全 W 分类/补齐路径。
- 旧 `FrameGeometryVertices/FrameGeometryArena` 的部分 clip cache、目录/triangle/miss 双路径以及无 consumer 的 ABI。
- 旧 `r32uint` frame-work-slot key 的 shader/FrameProgram/debug/effect 读写与相关硬编码。
- 退休 canonical/LOD/Geometry/Query/WASM 版本的生产 writer、loader 分支和旧 checkpoint 自动升级假设。

上述文件内仍被 Query/数学/其他模块使用的纯函数迁入新 owner，不能整文件误删必要能力；旧表示测试删除或迁移，normal/CXY/coverage/HDR/motion/atomic publication/device loss/fence 等语义测试保留独立预期。旧失败 artifact 不删除。

此时更新 domains/contracts/specs 为真实实现，来源账本写清具体采用方式；在未获得 CPU/GPU 生产证据前，仍不能写“完整 NVIDIA 移植”或性能已达标。

## 5. 集中验证：接通后统一运行

### 5.1 先小资产与独立边界

集中做一次新鲜 build:test、production typecheck/build/声明/公开 consumer 构建。仅选择直接受影响的 CPU 合同与 GPU oracle，不按宽泛名字扫全库。小模型使用仓库 Dungeon/既有 Cornell 等实际资产，并有真实 G5/Worker/Renderer 输入；另用小的非零夹具覆盖极端边界。

| 集中验证组 | 最小必要证明 |
| --- | --- |
| producer/identity | Native/Web共享输入与 decoded结果；authored/generated/seam/contact；三范围独立验证；source bijection；变 recipe 真失效/恢复不重cook |
| cut/coverage | multi-root、空/卡住 simplification、bundle missing/late、SSE等号、spatial-shard union、near/负W/非均匀/镜像；无 root 当空间父的误解 |
| HZB | 相机/物体/遮挡者运动、完全遮挡→反转、部分 group mask、预测预算0/部分/全；首遍 key 在恢复/packet复用后有效；当前frame无需readback控制 |
| geometry/material | indexed/capability variant、packet满/尾/跨bin、MASK/two-sided/mirror/透明；与独立硬件源参考 depth/coverage/primitive；原漏1像素失败必须解释关闭 |
| Surface/effects | clip重建/CXY/normal/tangent/UV/alpha/HDR/motion/NativeSeed/SSSR/AO/FSR；exact Query/picking/GI 与 light-view VSM 非零provider |
| lifecycle/capacity | 超单binding分批、多World/View共享、压力淘汰、late completion、abort/retry、退出停止RAF、grow/resize峰值、device loss与重建；真实GPU登记最终0B |

同一失败只重跑受影响闭包；不为一次 green 全部重复。不可用 capability、超时/skip/未运行明确列出。修前原失败、输入/source/output hash 与解释保留，不能改断言/容差使其消失。

### 5.2 大样本前停止边界

以下任一项未关闭，不启动完整 358M 新 cook 或长时间 runtime：

1. G5/Q5/source 对应与共享 Native/WASM 真实产品不一致，缺消费者或仍有旧 owner 可达。
2. group bundle/roots 或 packet 证书会漏工作；key 因 scratch reuse/generation 失效；遮挡恢复缺失；exact Query 不再 exact。
3. 控制目录/descriptor/root pins/packet+reject/growth 峰值超实际 limits/总预算，或按证书推算的 K×B 命令税已经不合理。
4. 小资产调度仍按任务重启/重扫；retained output/ready queue 无真实上限；计算被同步提交长期阻塞且无分类计时。
5. 生命周期/device loss/退出仍依赖下一帧、悬挂任务或错误复用已提交资源。

这些不是逐部分 benchmark；是整链连接后集中发现的架构错误。先修同一 owner，再重跑受影响验证，不能用再 cook 一次大包碰运气。

### 5.3 同一 358M 子场景新目录闭环

本次设计涉及 canonical provenance、bounds/metric、cluster/profile/partition 与格式，权威新结果必须重新 cook。使用先前相同选择：358,189,766 unique source triangles，2,826,094,368 instance-expanded triangles。不要用几百万面替代，不跑完整 1.627B 源面 Zorah。

新输出/cache/checkpoint 目录与旧目录隔离，旧 11GB 包及完整旧包只读保留。运行前打印实际源闭包/placement hash、recipe/tool hash、资源上限与目标目录；不清 OS cache、不安装依赖、不自动关闭应用或启动额外服务来制造条件。

离线一次完整闭环报告：

- import/解码/canonical、LOD、计算输出等待/编码/commit、cache/checkpoint、assembly、publication、独立 verify/统计的 wall critical path 与累计 CPU，允许有重叠但不重复相加。
- warm task 调度/原生进程数与实际 parallel slots、工作集/提交保留/ready峰值、source ranges/decode/写/重读/哈希 bytes；物理磁盘吞吐只有独立计数才能报告。
- cluster vertices/triangles 利用率、每层 error/terminal原因/Lock原因及交集、root bundle unique bytes、包/G/Q/transport比例、必要与重复 I/O。
- 同源恢复只验证实际恢复依赖，不重复完整 cook 来制造验证；独立 verifier 不因缓存回执而省略。

运行时固定 1920×1080/DPR1/100%输出/SSE2、相同相机路径、双方向光；VSM/SSSR/AO/GI/Bloom/FSR3/jitter 关闭用于基础几何成本，之后只对已受影响效果集中做必要组合正确性。不能提高 SSE/缩实例或用 AA 遮缺口。

建筑/庭院/植被/反向/返回建筑五机位分别记录首画、完整root、细节收敛、转向/返回；30秒真实提交FPS/间隔P50/P95/P99/long task，主/Worker/进程CPU口径分开，GPU timestamp取独立明确窗口。

GPU scope 至少区分 instance/node/group、refs/prefix、预测/恢复、packet transform/cull/compact/index、draw、HZB、Surface/其他。报告 visit/selection/cull/uncertain/recover、V/T、index/key bytes、空packet/间接draw数、Range/Worker/upload pressure、物理/effective/pin/retire/峰值。无法支持 timestamp 时明确缺证，不能以FPS代替阶段归因。

画面对照使用独立原始 glTF source-depth/coverage 与属性参考。新简化允许按新 recipe 合理改变画面，但必须保持定义的误差/属性/覆盖合同；旧 runtime bitwise相同不能作为新质量资格。黑线/碎点/噪点按重合面、alpha、拓扑、projection/identity、normal/material等分类定位，不预设唯一原因。没有资格仍 `qualityEvaluated=false`。

若确需旧11GB相同几何归因，选择新目录离线无损标准化样本，保留legacy metric/provenance标志；它只评价runtime/布局，不能代替新cook结果。不得为该样本引入G4生产runtime桥，亦不得把转换与新cook混成一个数字。

### 5.4 报告与停止

最终报告与上一版 27.22FPS/37.536ms、首次收敛79.64s/转向最坏847ms等比较时注明输入/recipe变化、窗口与冷缓存状态。旧43m43s并非当前新cook基准；逐阶段给新数据，不用一个“提升倍数”混合时间范围。

成功条件是唯一新链、全部直接消费者、正确覆盖/精度、容量/生命周期和真实成本都可审计；60FPS不是可通过放宽输入达到的测试阈值。若工作量或总GPU成本仍差，按计数定位同一 owner 的 bounds/metric、frontier、带宽、命令或图元限制，再纠正；不能仅宣布“预算有界/无error/测试通过”。

完成授权模块后停止在新设计的范围边界，不自动重跑完整Zorah、不自动推进SW raster或其他大效果重构。实现记录只追加真实改动与验证，保持原失败。文档本轮不预填任何新通过结果。

## 6. 本次文档交付记录

以下四项是实施前的文档交付记录，后续真实实施见第7节：

- 新建一对设计/执行 authority；原 Geometry 设计/执行转 history，原有实测/失败保留。
- 文档导航、Offline/User World 的范围入口与来源账本同步指向新设计。
- 文档交付时只核对直接本地链接/引用路径、frontmatter 与新旧 authority；该时点没有实施代码、重新生成 WASM、cook 或运行 GPU。

## 7. 2026-11-08 实施与集中验证记录

本轮起始 HEAD 仍为 `04e32ee9018f100df8c7360e13f81e453af5f56f`。工作区含多轮未提交改动，未 reset、未提交、未改旧 release/CAS。新 artifact 根为 `.local/virtual-geometry-rebuild-20261108-01/`。以下记录不追认旧 43m43s/27.22FPS 结果为本轮结果。

### 7.1 已切换的生产闭包

- Native/WASM 共用固定 `clusterlod.h`、provenance recipe、三范围、128v/128t/group16 与 `partition_sort`。G5 control 与 Q5 closure 分离，OEGPACK6/meshlet+Zstd transport、原始角点旋转恢复。Native、single/pthreads WASM 与页 decoder 均重新构建。
- `ResidentClusterHeap` 是 device BytePool 的唯一描述符/派生 topology 子 owner；80B descriptor、8B ref、ABI5 两字 key、packet scratch、fence 退休统一。`GeometryGroupReadiness` 事务拥有物理→effective 与 `GeometryTraversalBounds` 的增量容量证书，abort 恢复候选证书。
- `ViewGeometryExecution` 冻结实例，按完整空间子树分批，首遍预测、current-HZB 恢复和最终 history 构建共享同一 snapshot。恢复后 key 不引用 scratch。最后一次 HZB rebuild 由 GPU 恢复数条件控制，不等 readback。node metric 上界用于早停；实际 Render AABB 用于剔除。
- `NativeSurfaceGeometry` 已删除 arena/source-offset/重复 payload 假字段，直接借 `completion/residentClusters/instances/banks`。Surface、VSM、GI、AO/SSSR、debug、Temporal 与普通 Mesh/GLB 生产入口均改为新产品。VSM 仍是独立 light-view 选择，不能借主视图 cut。
- 已删除旧 `VisibilityWorkSet/HierarchicalWorkGenerator/MeshletWorkCandidate/MeshletBucketRaster/NativeVisibilityPass/NativeRasterWorkPartitions/TemporalOcclusionWork/FrameGeometryArena/FrameGeometryVertices/FrameInstanceTransforms`、40B work/arena schema 和 shader；旧全场 work budget/adaptive SSE/compaction/cone 无效旋钮与示例控件已移除。
- 编译期间发现的 reserved identifiers、pending-runtime 早读、compute 内 writable-storage/indirect 同 buffer usage、VSM uniformity、Temporal bin 类型依赖均在新 owner 关闭。indirect 参数使用 32B copy-only 资源，producer 与 consumer usage scope 分开，没有私有 submit。
- 元数据 Worker 回执携带 control CSR，避免在主线程重建。ready credit 补计 descriptor、provoking V+T aliases/u16 indices 与 refine edges。Native pool 对复用进程计入实测 retained commit + 新任务 allowance，硬上限与共享账本一致；不通过取消硬限额解决 bad allocation。

### 7.2 小模型 fresh offline 数字

`small-04/dungeon` 为全新 CAS、work 与 release，保留 `small`/`small-02`/`small-03` 原失败。输入 7,990,584B，72,137 源面、798 primitive/placement、25 图像。完整 cook+发布+统计 **117.684s**，独立验证 **1.224s**，端到端 **118.910s**。catalog 在 t=0.655s，geometry ready t=6.963s，图像结束 t=112.889s，release t=117.396s，统计结束 t=117.672s；阶段重叠不得相加。Node 本进程 CPU user9.953s/system6.625s不包含 Native/AVIF 子进程。

ReleaseId `cf1cec5a15364d9bfa5d6cf943336aef980b545b67e1fb056568990d5db5f8e7`；14 Products、74 页、798 实例、6,345,476B。独立 verifier 覆盖所有 release blobs、G/Q 页、leafTriangles=72,137 与全部 placement；仍 `qualityEvaluated=false`。本次数字不能外推到上亿面。

### 7.3 已取得的小模型生产证据

artifact 文件均位于本轮 artifact 根：

| 记录 | 实际证明 |
| --- | --- |
| `packet-gpu-02.log` | 两种 production packet kernels；1/32/33/64/65/96/128/7 面边界、所有 bin、原 primitive 一次覆盖、镜像顺序、stale input 整包拒绝；provoking 调用真实固定 donor WASM |
| `coverage-gpu-06.log` | 原始 source 独立硬件光栅；130 实例跨128-ref packet、负/非均匀缩放，真实相机位移触发非零预测恢复，最终 depth/coverage/key/HDR；零 missing/extra，最大深度差≤1e-7；不是大场景质量资格 |
| `cornell-query-gpu-04.log` | 实际 Cornell 新包→Query/GI production snapshot→Native HDR→转向/返回/重载 |
| `shadow-gpu-02.log` | 离屏投影者留在独立 light-view，alpha 丢弃改变 receiver HDR，abort 不前进 history，retry 恢复 |
| `lifecycle-gpu-02.log` | ordinary Mesh、共享 World、publication/frame abort、late withdrawal、停止准备期间退出、独立 Query snapshot、same-facade device 恢复、GLB Worker compact publication |
| `dungeon-portable-gpu-02.log` | caller device 明确不启用 primitive-index；实际 Dungeon read/decode/upload、provoking raster、Surface 与卸载重载 |
| `dungeon-effects-gpu-02.log` | Dungeon 新产品实际接 AO/SSSR/VSM 组合与转向/返回/重载；无 GPU error 不等于效果数值质量认证 |
| `final-contracts-02.log` | alpha-one 分类、完整容量/尾批、readiness abort/祖先、Native retained commit、source lease、import reuse、ready cohort 同时组装；9项通过 |
| `surface-contracts-02.log` | Surface 增量绑定/resize、abort、fence、device loss、唯一 writer 与新 GPU 地址合同；13项通过 |
| `attributes-gpu-01.log` | 1024组 production G5 shader读取对独立CPU标量预期；4 banks、position/oct normal/tangent、两套UV、color与两种切线符号编码；最大误差5.96e-8 |
| `bins-gpu-03.log` | ABI5两字身份、精确掩码内primitive广播、多材质、513 bins、二维调度、空/尾块、stale generation与replay；原01/02失败保留，分别为旧夹具最小绑定大小与旧单字/整tile预期未迁移 |

Dungeon 1080p：`dungeon-1080-gpu-01.log`，30s RAF、不逐帧 fence/readback，1706 实际提交、**56.85FPS**，间隔 P50/P95=17.60/18.30ms，CPU render 调用 P50/P95=0.90/1.30ms。独立32帧 GPU scope sum P50/P95=2.577/4.087ms，visibility0.756、HZB0.387、Surface0.842ms（各自P50不可直接相加）；command-span未启用，因此没有总GPU elapsed结论。该小窗口开启 physical sky/aerial，与358M双方向光基线条件不同；不能和旧建筑37.536ms直接算倍数。

### 7.4 大样本与当前未关闭项

两次选择均与旧 `selection.json` 逐项核对原节点/mesh/源 metadata SHA：358,189,766源面，2,826,094,368展开面，3347原节点、809primitive、3728primitive placement。不清 OS cache；所有新 CAS/release 在 D HDD，C 仅35.8GB空闲，不足存放本轮完整中间产物。

`zorah-358m-01` 在655.719s、第269项处 bad allocation。原失败保留；原因是复用进程 hard limit遗漏 retained heap。本轮已修，并用真实同进程两任务合同验证。另一个测量配置错误是8GiB output信用/每任务2GiB固定预留，使12个准备槽最多只进4项；此失败不是12线程性能基准。

`zorah-358m-02` 使用12准备/2组装/每组装2压缩线程，共享32GiB commit准入，48GiB磁盘输出信用；不会按线程数无条件同时放入所有大任务。第一次大任务长尾后，小任务可进入剩余信用。已有计算后提交等待超过500s的记录，必须从总耗时中独立归因。该任务在本次发布I/O重构验证前自行结束，结果补记于7.5节；本轮没有取得新大场景runtime结果。

通用 BLEND 的假定消费者已纠正：起始代码没有透明 composition owner。当前8个BLEND材质都是无纹理/自定义图、alpha严格1的Standard，精确归opaque并保全实例；其他BLEND明确拒绝，不能静默漏实例，也不声称已经实现通用透明。旧表示 oracle 的必要语义正迁入新 owner；尚未迁完的入口不能列为可运行通过。只有当前真实证据可用于本轮交付，旧失败/旧通过均保留其范围。

### 7.5 发布搬运、持久化与已有产品验证

本次用户授权仅重构发布I/O并读取已有产品验证；不重cook，不修改/中断运行中的`zorah-358m-02`，不清旧包/CAS，不启动GPU、浏览器或runtime测量。旧Node进程已加载原模块，保持原路径直到自行退出；随后才启动大产品发布验证。设计合同见新设计6.5节，来源见`docs/porting/renderer.md`末节。

唯一新实现为`asset-package-planner`内部的`OfflinePackageIO`：物理邻接读取合并与scatter、16句柄LRU、两片staging、单大块writer、64MiB/8文件批次、最多两批未持久化、2个sync并行。布局、Product/Blob身份和Runtime文件格式保持；compile/repack/compose调用统一planner，原逐blob stream/write/sync循环删除，无生产旧路径开关。locator/immutable root与mutable root文件sync补齐。文件sync次数不会凭空消失；消除每片对搬运的同步屏障，最终仍全部完成才验证和切根。POSIX目录同步与Windows原子rename/目录掉电保证的差异明确记录。

`ioMetrics`区分source opens/read calls/read bytes、write calls/bytes、sync calls/cohorts、read/hash/write/sync/rename累计时间和staging/uncommitted峰值；`payload`单独快照避免把256个locator文件写入计为payload小write。planner五段wall为layout/payload/metadata/verification/root commit；不能将重叠累计sync时间加进wall。

集中语义与生命周期：`offline-package-io.test.mjs`4项通过，另单独运行既有`offline-publication-concurrency.test.mjs`的`durable CAS slices...`1项通过，其余会启动cook的用例未运行。覆盖4096个1KiB范围按物理重排/scatter后字节精确、18次实际read、payload每片一次write、有界资源、跨4MiB大blob、独立全hash、源损坏拒绝、根提交前取消/旧根保留/完整重试、提交callback异常与immutable目标冲突时未启动兄弟句柄清理。首轮新测试将metadata写入错算为payload，计数断言失败；修正为检查独立`payload`计数，没有放宽数据/容量断言。三个MJS入口syntax检查与改动文件`git diff --check`通过；没有运行全库测试或重建Native/WASM。

既有Dungeon产品在C独立新目录`C:/Users/luxiding/AppData/Local/EEngineMeasurements/package-pipeline-small-20261108-01/`发布，输入仍只读指向本轮`small-04/dungeon`。1823个blob、6,112,758B unique payload，30片；repack含输入校验/布局恢复/输出发布与内部校验3064.002ms，另独立release校验526.348ms；加完整G/Q语义验证总4411.977ms。planner payload79.892ms、metadata468.723ms、内部verification547.387ms。源读取30次、payload write30次。全部原Blob ID/bytes/kinds与scene相同；物理locator重排使ReleaseId改变，不能称bitwise相同release。独立G/Q verifier保持14 Products、74页、72,137 leaf triangles、798实例与24 image items；原root字节不变，quality仍false。详细证据为该目录`report.json/events.json`。

原358M任务的**旧发布路径**完成结果只读来自`zorah-358m-02/cook-summary.json`：完整cook含发布6878.500s，独立验证83.213s，端到端6961.726s；geometry critical path3650.875s、publicationAndIntegrity3200.819s、accounting20.177s。ReleaseId `39c4468db0646b67fc357d419c44903f833c016d065d91e920b76ca1d3771f21`；245 Products、49,769页、358,189,766 leaf triangles、3692聚合model placements、101,650 blobs，quality仍false。3728为源primitive placements，不能与聚合后实例数混用。此记录不表示新I/O已经在该cook中生效；新I/O仅在下一段独立已有产品验证中生效。

同一D盘已有358M产品发布验证位于`.local/package-pipeline-20261108-01/zorah-d/`，使用独立新`cas/release`，没有读取或写入旧CAS。新输入完整验证→恢复布局→新发布及内部验证 **874.112s（14m34.112s）**，另一次独立release验证 **17.093s**，含精确逻辑身份比对合计 **891.583s（14m51.583s）**。planner五段wall分别为：layout18.255s、payload800.082s、metadata16.455s、内部verification18.672s、root提交0.236s。源Node37140已经结束后才启动该测试；没有并发第二个cook/打包测量，也没有清OS缓存。

实际10,158,032,605B payload、101,650 blobs、626 shards全部认证；新ReleaseId `33001f97be09997a9c828d9260781142e27ca63d7cf33679441ea0e4eb764040`。对全部输入与输出`[BlobId,bytes,kinds]`排序签名一致，SceneId、quality标记相同，旧`release.json`字节未变；只改变物理locator身份，未重算几何或编码。独立校验新输出的所有blob，不用原校验回执。原输入已完成的全G/Q/source验证，加上全部逻辑字节身份一致，可保留其原语义结果；本次没有重复运行未变的完整大场景G/Q decoder或GPU资格。

payload I/O：632次源open、3432次read，逻辑读取恰为unique payload，无gap overfetch；626次大write，626次file sync按155批提交。原实现至少每blob创建一次读取流并写入，新实现删除该生产循环。payload累计等待read5.072s、SHA CPU段12.105s、write3.630s、sync1397.350s、rename32.322s；sync有2路重叠，1397s不能作为墙钟相加。实际payload墙钟800.082s，剩余主要成本为存储持久化/命名操作等待，不能称压缩或CPU计算。总helper计数还包括256个locator和immutable root，共883次write/sync、188批；mutable root与release锁同步不在helper计数内。

live staging峰值33,547,256B（31.99MiB），未持久化磁盘信用峰值133,763,514B（127.57MiB），均在设计上限内；它们不是进程RSS。全程Node峰值RSS942,792,704B（899.12MiB），含输入/输出验证、完整布局/locator/typed产品字典与V8/Buffer分配。总Node user212.406s/system46.156s是该进程CPU，不是整机CPU，也不是读写等待；没有记录物理磁盘读写总量。

旧publicationAndIntegrity53m20.819s与新planner约14m13.700s提供实际对照，但新测试读的是已发布shards，旧测试读Native/CAS产品，物理分配、缓存与盘内状态不同；没有重跑旧实现做冷缓存A/B，不能把全部差值宣称为代码净提速。此次只证明新链路在同D盘完成整包发布、完整认证、原子切根、精确身份与资源上界，未证明离线LOD或runtime性能改善。证据为该目录`report.json/events.json`，小模型报告仍独立保留；集中检查与源码hash在`.local/package-pipeline-20261108-01/validation-summary.json`。所有本轮发布验证进程均已结束，未留后台服务。

### 7.6 已完成358M原包的固定条件运行与画面对照

按本轮用户授权只测运行，不改架构、不重cook、不改旧包/CAS、不用子agent或设计skill。输入为`zorah-358m-02/release`原ReleaseId `39c4468db0646b67fc357d419c44903f833c016d065d91e920b76ca1d3771f21`，不是7.5的新repack。独立证据根`.local/validation/zorah-358m-runtime-20261108-01/`；完整报告为其`runtime-03/report.md`，原始样本、GPU capture、CPU计数与源参考均保留。运行前后原root身份不变，`verifyTestBuild`源码/输出SHA仍为7.3所用`a54dfd7c…/3e0fc404…`，没有引擎实现改动或重新build。

固定1920×1080/DPR1/100%/SSE2、相同五机位与每次10秒移动、两盏方向光，VSM/AO/GI/SSR/Bloom/FSR3/jitter/physicalEnvironment/autoExposure关；不preload全几何。硬件NVIDIA RTX2060SUPER/Turing、驱动32.0.16.1088，实际启用timestamp-query和primitive-index。新隔离Chrome context，保留OS/驱动缓存。FPS每机位30秒，按queue submit之后`onFrameFinished`的真实提交计数，devtools off；GPU采集之后独立按traversal/packet/raster-other三组各32帧，共15组，全部finalized且32/32有效，不拼接分位数冒充一帧。

| 机位 | 确认收敛s | 持续FPS | 帧间隔P50/P95 ms | CPU render同步墙钟P50/P95 ms | GPU command P50/P95 ms（traversal采集窗） |
| --- | ---: | ---: | --- | --- | --- |
| 建筑 | 51.447 | 3.000 | 335.40/352.20 | 5.50/6.60 | 341.057/343.965 |
| 庭院 | 25.127 | 3.065 | 331.50/338.10 | 6.90/9.70 | 332.008/335.886 |
| 植被 | 7.135 | 19.132 | 52.70/63.30 | 3.40/5.10 | 54.344/56.206 |
| 反向 | 29.264 | 3.866 | 262.90/267.20 | 6.10/10.00 | 264.929/268.036 |
| 返回 | 8.044 | 2.933 | 337.00/353.30 | 6.70/9.20 | 346.627/348.317 |

确认收敛窗首次从render开始、其余从移动结束开始，包含至少3秒连续ready确认；不是从HTTP open开始。首次Renderer initialize171.6ms、release-open16.3ms、完整目录attach648.5ms，首次render前864.4ms；初始化到首个GPU完成2.796s不证明完整首画，初始化到首个view-settled标记48.532s、确认结束52.318s。`loadAssetRelease`返回时间不能冒称加载完成。移动到庭院/植被/反向/返回的窗口FPS为2.673/5.588/4.357/4.797，最大提交间隔842.6/651.1/1359.8/334.5ms，最大long task713/405/665/70ms；五个稳态窗均未观察到50ms以上主线程long task。

GPU首遍选择P50建筑271.190ms、庭院257.366ms、植被28.099ms、反向198.609ms、返回268.672ms；建筑占同采样窗command约79.5%。建筑其余实际P50：恢复选择5.438ms、bin计数13.169ms、unique-vertex/索引输出26.840ms、硬件raster10.150ms、HZB0.198ms、Native Surface1.464ms。完整阶段P50/P95及各scope出现次数在报告/analysis.json；没有用GPU scope sum代替command elapsed。建筑结束快照实际126,649 visited nodes、447,441 selected clusters、42,335,188 transformed vertices、50,609,139 emitted triangles、324个plan batch，header status=0。其他机位同样status=0；这些是一帧计数，不是窗口分位数。

成本定位对应`ViewGeometryExecution::selectBatches`和`view_geometry_selection.ts::select_subtrees`：逐批dispatch/consume，seed→单64线程WG、lane0逐节点栈推进、group scan/barrier/元数据和HZB读取。timestamp已证实整个首遍选择阶段为主成本；没有Nsight/cache/occupancy/stall硬件计数，不能把全部271ms精确归给一个barrier或直接归给驱动。当前稳定帧不能再归因为D盘打包；加载/移动的CPU与I/O成本仍需保留。

CPU分开口径：同步`render()`、CPU scopes为墙钟，CDP TaskDuration是主线程任务墙钟累计而非OS CPU秒；SystemInfo process cpuTime才是隔离Chrome进程CPU。建筑30秒主线程TaskDuration0.932s，renderer进程CPU1.823s、GPU进程CPU6.261s；GPU进程CPU不是GPU硬件时间。首次加载到确认收敛CDP窗53.283s，TaskDuration32.934s、renderer进程CPU194.681s，含Worker/其他线程。Worker未逐线程独立计时，不用进程与TaskDuration相减伪造Worker时间。CPU Scene/View/encode/Execute各scope与完整进程CPU表在报告；嵌套encode/Execute不可相加。

返回后累计Range返回901,401,650B、8705次，不是物理磁盘总读或unique几何。正常窗口scene.changeRevision不变，完整逻辑成员未缩减。参考前几何池+元数据账本当前1,092,059,136B、峰值1,283,162,112B，不是物理VRAM利用率；全renderer账本有明确未覆盖driver等项，不能直接叠加subtotal。

独立源参考在全部性能窗口之后，直接解码原始glTF，567个primitive/277,491,078 unique source triangles、约1.607GB压缩数据，三个机位原始光栅展开面1,038,200,871/1,109,950,384/109,408,089；按原matrix、double-sided、镜像和constant alpha MASK，不用cooked叶子替代源。参考生成51.592s。

| 机位 | 源参考少覆盖像素/比例 | 多覆盖像素 | 少覆盖且距实际覆盖>2px（5×5邻域） |
| --- | --- | ---: | ---: |
| 建筑 | 3216 / 0.2167% | 747 | 173 |
| 庭院 | 18237 / 1.3811% | 7074 | 1884 |
| 植被 | 28458 / 1.8055% | 4314 | 198 |

三个采样均无非有限depth、foreground empty/非法位域key、background非empty key；只证明depth/ABI5基本一致性，不认证descriptor lifetime或全部材质数值。返回建筑截图与首次建筑解码比较2,073,600像素仅1像素不同（最大通道差10），不能称bitwise相同。源face-normal参考也有高频细节；少覆盖包含LOD/植被与可能实现问题，不能把全部红色差异或碎点叫缺页，也不能以比例小宣布通过。庭院1884个超2px少覆盖保留为未归因质量问题。参考颜色不是同灯光/材质normal的photometric oracle，完整法线/黑线/噪点成因、material和motion质量没有独立资格；qualityEvaluated仍false。

原`runtime-01`记录器容量声明失败、`runtime-02`建筑窗后capture export最坏容量失败均保留。`runtime-03`只修测量预算为8 live/40 capture/4224 spans，store reservation234,654,976B、export ceiling768MiB，并分组选择timestamp scopes；未减少production工作、改画质/几何预算。退出后content instances/models/cells/inFlight/locator retained均0，page/uncaptured GPU errors为空，新测试浏览器与HTTP服务器均已关闭。大样本已完成测量，但**性能失败与质量缺项均未闭合**；本轮停在测量报告，不自动重构或重新cook。

## 8. 2026-11-08 统一性能纠正的实现与实测

本轮开始HEAD仍为04e32ee9018f100df8c7360e13f81e453af5f56f，337项既有脏路径已保存，不将旧改动冒称本轮新增。工作根为[原始证据与完整报告](../../.local/virtual-geometry-performance-20261108-01/report.md)，包含初始状态、源码快照、失败、固定upstream源码和license、build identities、CPU/GPU/离线原样JSON。下面六项作为一次工程实施，历史2–7节不是新增交付边界。

### 8.1 实际修正与唯一数据流

| 问题 | 源码结论与修正 | 实际验证边界 |
| --- | --- | --- |
| 工作量/归因 | 串行调度、过保守全树证书与几何搬运均证实；源/展开/placement、容量/使用、CPU wall/process与GPU时间分别记账 | 原3FPS失败与新同子场景整链对照；非单算法严格A/B |
| 串行遍历 | 删除lane0 stack/select_subtrees；finite node ping-pong、64 lane prefix reserve、8 groups/64 lanes、group/cluster独立任务 | 真实GPU互补cut、镜像/非均匀缩放、尾部、positive cluster recovery、相机转向 |
| 容量与plan | 控制最多131072、compact refs最多1048576、scratch128–65536分责；effective+第一缺页前沿/全部roots保需求，bitset与readiness activate/rollback冻结；只变化Product更新；buffer/binding复用和fence增容退休 | frontier/cut8项合同、原样模式refs测试16K/64K窗口/1M队列；主视图、独立VSM、GLB与device recovery实际消费 |
| HZB | 32MiB reject按nodeBound分配，记录失败首遍fail-open；node continuation/cluster mask不重复，恢复逐cluster current-HZB；near/w/viewport/motion保守，最终depth后history | one-record压力、正恢复和原source coverage；庭院同页/相机一帧关闭previous-HZB诊断与正常depth逐像素相同 |
| 几何执行 | unique descriptor、8B ref、ABI5保留；撤回全量clip/owner和提前triangle compact/两轮scan，resident indexed pulling只输出12B/T index及native档4B/T primitive；保MASK/原primitive/镜像/provoking；bin tile聚合reserve | packet两profile、源depth/key/HDR、MASK阴影、Surface/Temporal、Exact Query/GI；硬件VS调用/cache命中未测，不把compute零transform当零VS |
| cook/存储 | 普通single-sided开放轮廓交回donor约束，不硬锁全部open edges；contact双侧和真实拓扑锁保留；内部sphere向外舍入修真实失败；idle Native heap准入复用、Windows task CPU收据；既有OfflinePackageIO继续唯一发布 | Native+两WASM/ABI11、完整G/Q解码/认证/atomic release、全部leaf/placement验证；C NVMe CAS+D HDD源/输出，不冒充全D算法A/B |

一：metric/Render/Exact Query三范围保留。二：parallel细粒度、previous/current两遍、互补cut与冻结地址保留。三：generated/authored、0.5 normal软权重、Protect/Lock、PreserveFolds、ErrorClamped、merge1/add0、无sloppy、双面dilation保留；这些大多原已启用，本轮纠正普通轮廓过锁。四：resident/ref/key/indexed执行接通全部当前真实消费者，没有恢复旧arena/VM或长期双owner。通用BLEND composition原本不存在；严格alpha1 Standard BLEND精确归opaque，其他透明明确拒绝，不冒称兼容。

唯一流：source closure/Native或WASM→CAS/组装→G5/Q5/OEGPACK6→原子发布/独立verifier→Worker认证→Device residency/descriptor/effective ready→World稳定instance/material→View冻结metric/map/身份→node/group/cluster refs→有界window/index packet→native depth/ABI5→Surface/Temporal；VSM独立light-view复用同选择内核，Exact Query/GI用源closure；最后GPU/query reader fence后退休，Loader不拥有长期GPU资源。

本轮删除依赖为串行stack、clip/owner/vertexCapacity/clipWord/ownerWord、提前triangle compaction与相应两轮scan。更早旧40B work/arena的退休已存在于起始脏工作区，不全算本轮新增。没有私有frame submit、本帧visible readback控制、u64 atomic、bindless、mesh shader或persistent全局polling；只有完整portable路径，未增加第二subgroup选择语义。

### 8.2 成本证据和被否决候选

第一次新包测量实际21,529 nodes，却按3,017,993全树节点拆106批；前沿证书后建筑3批/nodeBound86,300，仍访问约2.14万nodes。撤销clip/owner后几何scratch从遗留16K限制解开，但不提高128MiB配置预算：Zorah65,536 refs/128MiB，Dungeon2048/4MiB；额外native最多96MiB有界scratch换4倍window数量减少，不按全场leaf×instance分配输出。window copy从空窗256WG变最多16WG循环实际count，完整尾部验证；固定空indirect/draw仍有税。

四个packet dispatch合并同compute pass的候选实测反向command P50由15.74到17.21ms，已撤回；保留stage和独立pass，空包由GPU gate与完整零draw record表达，window completion覆盖前提交。原始失败和两轮完整测量保留，不选择性删除。最终几何逻辑写入16B/T（native）不等于实测DRAM，索引缓存实际命中未取得。

转向CPU profile发现每material重复生成/validate/encode/stringify完整Surface descriptor（acquire约1.88s、encode约1.88s/10秒）。candidate按exact code/layout/profile共享descriptor，publication逐unique descriptor preflight/acquire，参数/资源/版本/bin独立；不是新shader owner。canonical复用既有material generation和Texture独立generation/image/source/contentVersion witness，变化仍完整校验；immutable graph output身份复用，publication版本/abort边界仍精确。21项material合同和真实multi-Product/GLB生命周期验证通过；无新增GPU closure history。此阶段不改cook bytes，故未再次cook Zorah。

### 8.3 最终固定条件runtime

| 机位 | 正常提交/完成 FPS | 帧间隔 P50/P95/P99 ms | GPU command P50/P95 ms | render同步P50 ms | 确认收敛s | 移动完成FPS / max间隔ms |
| --- | --- | --- | --- | --- | --- | --- |
| architecture | 56.930/56.896 | 17.600/18.300/18.600 | 5.849/6.932 | 1.000 | 14.207 | — |
| courtyard | 56.837/56.804 | 17.500/18.400/18.900 | 6.019/7.217 | 1.100 | 9.098 | 19.084/229.800 |
| vegetation | 56.989/56.956 | 17.500/18.400/18.800 | 6.419/8.332 | 1.000 | 4.024 | 46.939/141.500 |
| opposite | 56.997/56.964 | 17.600/18.400/18.800 | 7.577/9.032 | 1.500 | 5.047 | 24.222/239.300 |
| return | 56.932/56.865 | 17.600/18.400/18.800 | 8.358/10.125 | 1.400 | 4.030 | 51.596/73.600 |

固定1920×1080/DPR1/100%/SSE2/双方向光、原五机位与10秒路径，关闭原指定effects，不preload全几何、不减成员；每机位30秒正常提交，并复用已有completion fence观察完成数。无present证据。独立空页面56–57Hz宿主cadence证明可观察上限；不能据GPU低于16.67ms宣称实际持续显示60FPS。每组三个32帧GPU timestamp capture独立，全部finalized/32有效，分位数不能相加。完整CPU同步wall/CDP TaskDuration/进程CPU、GPU scope与次数、resident/pins/retiring/grow峰值/Range均在report及analysis，GPU进程CPU不是GPU时间。

Zorah源358,189,766、展开2,826,094,368、3347原节点、3728 primitive placements、3692聚合placements、245 Products不变。新ReleaseId 8a9d90d286d336f1039031d29d84c681374eaa177824ebb93a4c841f96c7cb04，47,151页，G 10184852960B/Q 3489514440B。cook/发布1032.279s，独立验证95.322s，总1127.649s；geometry critical path550.784s、publication/integrity389.533s。8prepare/2assembly/2compress，32GiB共享内存、16GiB输出信用；source D HDD、CAS C NVMe、release D HDD。C最小观测free39192133632B，未触及12GiB保护线。不能把原全D116分1.7秒、旧C CAS43分43.6秒与本次18分47.65秒算严格算法倍数。

sourceLockedVertices9,929,139→139,647，sourceContact4,510→9,020（保护双侧），terminal7,938/233,782,704B→963/4,767,408B。剩余最大mesh207为20.56万源面、74,463 nonmanifold edges、15,427 conflicts、32,755 locks，terminal约1.105MB，不能继续说主要来自foliage。mesh10的17,738,304源面保全，locks1,044,907→13，terminal637→1/1456B；完整真实terminal roots集合仍保留，未复制NVIDIA人工末级cluster。

### 8.4 最新小模型fresh闭环

独立small-final空CAS：Dungeon输入7,990,584B，72,137唯一/展开源面、798 placements、25 OPAQUE材质/图像。fresh cook/publish290.433s，独立验证1.112s，总291.547s；catalog t0.814s、geometry t16.865s、release t290.179s，D盘小包publication等待没有隐藏为计算。14 Products、76页、6,349,675B，ReleaseId 9cd1eec9ec1e163b2f1c9e7dd97acb8fae0bc8caa1a44293fd31aad944775e13，与早先恢复包字节身份一致。实际最新runtime读取small-final目录，三机位约56.939/56.958/56.971完成FPS，source coverage全部0 missing/extra，key/depth基本错误0，返回截图逐像素一致，卸载content/models/instances/inFlight/locator均0。最新完整任务CPU/阶段/物理分类和32帧GPU数据在small-final/analysis与small-runtime-09/analysis。

旧small首轮fresh在发布后accounting drain失败、原始reference importmap失败均保留；曾缓存恢复22.63秒不冒充fresh耗时。最终空CAS流程未并发重建.test-dist，完整闭合通过，不追认旧失败。qualityEvaluated仍false。

### 8.5 源画面与未证明项

独立原始glTF参考读取567 primitive/277,491,078唯一源面、约1.607GB压缩源，不以cooked leaves替代source。architecture/courtyard/vegetation missing超2px分别246/1949/198；missing/extra/relative-depth分布完整保留，不把描述性差异判为通过。每机位2,073,600像素基本检查nonfinite/foreground empty/invalid key bits/background nonempty/out-of-world为0；返回一致性见原始PNG比较。庭院HZB开关对照depth逐像素相同，只排除该快照HZB误拒，不能证明简化/薄片/材质normal完全正确。

60FPS显示/提交目标没有宣称达成：可观察宿主约56–57Hz，最终GPU余量与完成提交分别列出，无busy loop/空提交伪造。完整normal/material/motion photometric、通用透明以及原source少覆盖归因尚无完整资格，保持qualityEvaluated=false。成熟来源为meshoptimizer9e1f07b159d3cb777f1c67ed31fc11fd117986f4/MIT直接clod/provoking/codec与NVIDIA20352f04a5bce46938ca63871c1389b0fac921fa/Apache2的Reference/WebGPU适配，具体文件/函数/保留步骤/平台差异见现有来源账本，不宣称完整Vulkan移植。

测试范围：Native与双WASM/ABI11、29项原直接合同、frontier7项、material21项、真实GPU coverage/cluster recovery/reject pressure/window/packet/shadow/Query/portable/multiProduct/multiView/lifecycle均有原样身份结果；未受影响通过不反复跑。未运行完整1.627B源面Zorah、全库无关测试、Nsight顶点缓存/硬件stall、显示present及全材质photometric认证。旧 sphere numerical失败用向外舍入修复，ABI10夹具迁ABI11，不放宽容差；WGSL reserved word、旧packet表示、stale build及较慢同pass候选保留失败。没有删除任何目录：两指定保护release、原358M包、共享CAS、所有源/外部buffer与validation证据都保留；最终本轮进程/空间核查在final-environment.json。未commit、未reset、未丢起始改动。


### 8.6 最终容量、补充源对照与退出核查

最终build-20/runtime-07采用131072 node/group与1048576 compact refs的有界上限，按immutable需求选小档，最坏控制存储约14MiB、较初始档新增11.5MiB；packet128MiB/reject32MiB预算不变。最终batch1/1/1/2/2，与实际triangle/source覆盖分开证明。空间Q=max(childCount,ΣQchild)界同时队列，累计visited另按完整树总数保u32。互补DAG ref界只用于metric error/sphere逐边单调已证明的完整asset，缺witness的accepted Product保完整effective cluster和；共享后代可保守重复计数，不能借未证单调缩预算。独立多terminal/共享后代枚举和非单调反例由cut-contract-04验证，非法exact-at-nonzeroLOD夹具原失败保留，未放松产品解析。

最终五机位GPU command P95均≤10.125ms，完成FPS56.804–56.964；无present证据、宿主空RAF约56.052FPS，因此不宣称持续60FPS以上。原runtime-05植被60.866ms长尾与独立复查保留，最终未复现，不追认为定因修复。源质量不是性能附带通过：前三站超2px missing246/1949/198；补充反向直接原始glTF324primitive/175,882,761源面得到missing10,262/extra2782/超2px541，返回viewProjection逐字等同建筑后用原始建筑source depth比较独立生产return得到4972/872/246。五站基本depth/key错误均0，返回图1像素不同/最大通道33，qualityEvaluated仍false。完整normal/material/motion photometric及源缺口归因未资格通过。

最终小模型small-runtime-09读small-final fresh产品，CPU/GPU/源coverage/转向/返回/卸载闭环完成；source coverage0 missing/extra，返回逐像素相同。最后Device payload/descriptor+metadata ledger0在lifecycle-08确认；Scene卸载后View buffers0，共享空容量保留至Device owner销毁不误报泄漏。旧current_hzb_late_recheck WGSL无人消费已删除，独立CPU保守参考和实际production cluster recovery/reject压力验证保留。

最终完整build与build:test通过，生产源码/输出SHA与zorah-runtime-07测量前后身份一致，169直接文档链接有效、相关diff-check通过。原失败/较慢候选与未运行项目由report/validation-summary分开保存。未运行完整1.627B Zorah、全库无关测试、Nsight/cache/VS计数和present。无目录清理、无reset/commit，旧保护release/源/共享CAS/validation均保留；C剩余38,588,039,168B、D剩余304,896,905,216B，本轮进程已结束。

## 9. 2026-11-08 庭院覆盖、移动长尾与返回成本的后续统一纠正

本轮完整证据根 `.local/virtual-geometry-followup-20261108-01/`；起始源码SHA与Git状态保留在该目录，未把旧脏工作区全部算为本轮新增。三个问题在同一producer/consumer链完成修改，再集中验证；未启用第二生产路径、未用子agent/仓库外skill/设计skill、未清理旧包或源。

### 9.1 真实归因与切换

庭院大缺口的原始source depth反投影落在mesh79–86盆栽双面域，不能归咎建筑或HDD。独立396052面样本在SSE0与源覆盖完全一致；原SSE2超2px缺失729，additive profile后234，补计dilation源索引位移后56，实际projective误差界后1。诊断SSE0未进入最终测量条件。固定meshoptimizer内核不改，原ErrorClamped/merge previous1/属性区分/dilation已启用；新增additive1及本地位移补计，recipe v5，两WASM和Native同时重编。主视图/恢复使用当前实际矩阵计算像素误差，previous矩阵仅做HZB；正交阴影保原texel metric，Exact Query/叶与身份不改。

移动profile证实Worker每批重复clone巨大目录后删除、material/world重复准备、128MiB scratch重复创建和变化demand饿死完整arrival。协议12只clone一次immutable binary列与每批页records；每Worker目录LRU持共享总credit，可回收且最大冷任务不被cache堵死。session close在busy receipt后forget，认证失败不cache，late completion/cancel/replacement保持隔离。无纹理/动态Product依赖的材质不监听无关texture publication；初snapshot约2ms CPU分片，消费者等nativeReady。通用pipeline key按实际native/profile依赖；同camera兼容publication复用唯一index payload allocation，实例/feedback写域仍独立，最后reader fence退休。普通Mesh/GLB/offline的shared content及Scene/View/device生命周期由现有owner继续消费。

返回同一几何cut成本增加由历史effective细层放大CPU容量上界、空window/indirect/render pass导致。`GeometryTraversalFrustum`只给零输出容量证明，GPU roots/正常选择、缺页demand、complementarity与恢复仍完整。Render AABB与metric支持不混用；当前f32投影/SSE/viewport/near/transform/readiness进入冻结cache identity，abort失效。广度优先、公平有界证明耗尽时保完整上界；稳定视图再按普通帧分片细化容量，避免返回对曾见过细层永久多付空窗口。不是CPU cut，不读本帧visible，不增submit。详细Cost与预算见现有设计§14，不称免费优化。

集中运行的runtime-04还暴露真实生命周期缺陷：冻结eviction在模型重新被需求后应中止，但abort恢复rowsPending后，supersession错误地改查可变wanted，变成永久失败，返回无法收敛。现在`build`捕获contentRevisions作为跨rollback的覆盖witness，isCurrent/isSuperseded一致判定；新测试断言中止后仍应重试。没有新source/demand的普通command abort仍不自动无限重试。

### 9.2 直接验证与原失败保留

最终50项合同通过：Worker目录/总credit/取消认证、Scene publication/冻结supersession/稀疏回滚、capacity/source displacement/mirror/shear/near/SSE/投影变化、互补DAG/多terminal/缺页粗层及材质数值/MASK/GI/fence。真实GPU投影oracle独立24576位移（旧径向负例9330）与132节点660阈值对照（262次成功可选容量证明）未发现CPU记零而GPU predicate通过；coverage、cluster恢复/reject压力、独立MASK/light shadow、sharedScene/query/abort/retry/late completion/device loss、publication scratch重用、最后geometry ledger0均保原样JSON。Native ABI新增独立dilation位移lower bound；双WASM重编及8项artifact和4项完整离线产品夹具通过。

原始失败不追认：async material未ready读取在profile-03保存并修；live诊断污染runtime-01排除正式比较；runtime-04保存永久stale失败现场后停止测试页；runtime-05、小模型runtime-01/02分别因缺source-reference或末尾stale-build拒绝最终身份资格。旧ABI10/OEGPACK5、缺features假device、已退休构造参数夹具已迁当前语义，不恢复旧parser/owner。纹理free材质的无关generation不再触发candidate，真实资源绑定/generation变更的独立测试仍保留。

Dungeon fresh输入7990584B/72137面/798实例，cook238.034s、verify6.746s、total244.806s，physical6350444B；ReleaseId `8a40169eadbc62b4954c7a92bf569bf95b62599a6f14dbeec1e81197e8eea6b7`。最终small-runtime-03同一冻结build的三站30s、10s移动/返回、原GLB source depth和卸载完整完成；完成FPS56.882/56.843/56.837，GPU command P50约2.813/5.382/2.860ms；source missing/extra全部0、depthP95约1.67e-7/1.89e-7，移动最大提交间隔19.5/39.2ms。卸载后content/models/instances/inFlight/locator/metadata归0，View buffer归0，device空容量至最终destroy回收；无present证据。

### 9.3 同一358M fresh产品身份与成本

新ReleaseId `2765f659d1e725b7f6e6c0742affad12ca10bedef9c60bbaae1cb32d5858f405`，输入SHA `7003dbd314472b4ac62973c881f98f242f775980c560f5a8801a55965540b77b`，保持358189766唯一/2826094368展开源面、3347原节点、3728 primitive-domain及3692聚合placements、245 Products/47151页。G10184852960B/Q3489514440B，完整源leaf/placement由独立验证确认。D HDD源/CAS/发布，4prepare/2assembly/2compress、32GiB共享工作预算/16GiB输出背压；cook/publish1247.152s、verify146.574s、total1393.752s。catalog62.967s、geometry critical path796.369s、publication/integrity354.599s、accounting32.948s；不把累计Native task wall/CPU当critical path，不与旧C CAS包算严格算法A/B。Native累计任务wall import120.435s/LOD1921.340s/assembly913.949s，Windows任务CPU user+kernel分别109.062/1654.797/1061.797s；Node orchestrator CPU1133.187s单列，详见cook-accounting-summary.json。

配方和误差产品已新cook；其后的runtime容量/发布重试修复不改产品字节，因此最终复测直接复用该新包，没有再次cook或删除缓存。全部原始输入、外部10GB buffer、旧release/CAS与validation证据保留。

### 9.4 最终同条件runtime与质量边界

最终build-test-19/source SHA `4cad6a826a0ac68f8796a77c85fa7295d13da4a3aac607499c5e18040473610a` / output SHA `eff2e14f7c6baaacf0e62f8b00aa5938ea4d965339a9cab375379edca5182b50`；small-runtime-03与zorah-runtime-06测量前后构建身份一致。生产完整build通过，既有vendor的node:module browser externalization提示保留，不改无关依赖。

|机位|正常完成FPS|间隔P50/P95/P99 ms|GPU command P50/P95 ms|batch/window|移动完成FPS / 最大提交间隔ms|
|---|---:|---|---|---|---|
|建筑|56.723|17.60/18.30/18.70|7.765/9.671|1/7|—|
|庭院|56.905|17.50/18.30/18.80|7.991/9.288|1/8|26.776 /125.5|
|植被|56.847|17.50/18.20/18.60|5.839/7.072|1/3|34.846 /118.3|
|反向|56.884|17.60/18.20/18.60|7.522/9.216|1/6|30.063 /122.7|
|返回|56.890|17.60/18.30/18.70|8.110/9.090|1/7|49.608 /90.7|

与前一轮runtime-07比，庭院移动最大229.8→125.5ms、反向239.3→122.7ms；本轮四段未复现200ms级，不保证任意路径永不出现。移动仍约26.8–49.6FPS，render同步P50约11.3–16.6ms，不宣称60FPS漫游或彻底消除CPU瓶颈。CPU剩余为每变化视图容量证明/编码及动态publication工作；独立timeline/CDP过程CPU保留，不能继续归因稳态HDD。

返回与首次建筑均109119 clusters/8649551 descriptor vertices/12278166 triangles；window7→7，GPU7.765→8.110ms，相差0.345ms/约4.4%，不再是旧6→23空window及5.849→8.358ms/42.9%增长。group32142→32152、nodes73709→74138是新增历史resident的剩余必要选择测试，不能宣称零历史成本。旧包误差低估，建筑输出由2730827面/24594 clusters增加到本包12278166面/109119 clusters，故旧5.85ms与新7.77ms不算相同质量的算法回退；质量/成本两账都保留，不按旧低覆盖工作量验新包。

最终源覆盖超2px missing为建筑30/庭院33/植被9/反向44/返回30，对应旧246/1949/198/541/246。庭院missing5267/extra1692，最大残余连通块5像素，反投影仍属mesh79–86薄片轮廓；大块缺口根因已修，但不把33像素判通过。五站nonfinite/foreground empty/非法key位域/background非empty/out-of-world均0，完整材质/法线/motion及逐pixel身份尚未资格；qualityEvaluated=false。原始glTF source depth来自runtime-02的新鲜五站参考，对当前矩阵/near逐字一致后复用，production depth/key独立重采；不复用旧错位机位。最终Zorah与Dungeon首次/返回截图均2073600像素逐通道一致，depth也一致，key物理instance重排不能按原始bytes相等要求误判。

最终GPU P95≤9.671ms，正常完成FPS约56.7–56.9，无present证据；此前宿主空rAF约56Hz限制仍明确，不能宣称实际持续60FPS以上。完整report、逐站GPU scopes/CPU同步和进程CPU/加载/资源resident与capacity/pins/retiring/最终卸载，在证据根report.md、zorah-runtime-06及small-runtime-03/analysis.json。最终返回geometry allocated1.428GB、总peak1.715GB是Device geometry账，不是完整driver VRAM；View packet另128MiB且跨publication唯一共享。没有靠SSE/分辨率/实例/必要属性换速度。

一、二、三、四的单一owner方向保留；本轮没有重新引入全量clip/owner或旧arena，Worker旧逐batch注册协议已删除。source→Native/WASM→CAS/原子release/verifier→Worker认证→Device effective descriptor→World publication→冻结View root/node/group/cluster→resident indexed packet→ABI5/Surface/MASK/motion/VSM；Exact Query/GI源closure与最后reader fence退休保留。meshoptimizer配置直接复用，dilation误差/投影/容量/目录cache/lease/发布重试为Local；不冒称完整NVIDIA移植，来源归现有porting条目。

未运行完整1.627B Zorah、全库无关测试、present/VS cache/driver heap、全材质photometric。未删除目录，指定保护release、全部旧包/CAS、源/外部buffer与validation保留；未reset或commit。原失败及stale身份运行与最终成功分开留存，不覆盖失败。
