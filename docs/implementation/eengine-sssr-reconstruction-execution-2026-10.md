---
id: eengine-sssr-reconstruction-execution-2026-10
state: history
verifies:
  files:
    - docs/design/eengine-sssr-reconstruction-2026-10.md
    - docs/performance/2026-10-30-sssr-quality-cost-review.md
    - docs/porting/renderer.md
    - docs/README.md
    - engine/src/render/reflections
    - engine/src/shaders/sssr_reproject.ts
    - engine/src/shaders/sssr_intersect.ts
    - engine/src/shaders/sssr_denoiser_common.ts
    - engine/src/shaders/sssr_classify.ts
    - engine/src/shaders/sssr_composite.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/tests/contract/sssr.test.mjs
    - engine/tests/oracle/sssr-algorithm-gpu.mjs
    - engine/tests/oracle/sssr-production-gpu.mjs
    - examples/modules/sssr-kitchen
    - validation/labs/sssr-kitchen
---

> 2026-11-05：本全率三段降噪运行架构已由 [Fixed-Rate V4 设计](../design/eengine-sssr-v4-fixed-rate-2026-11.md) / [执行记录](../implementation/eengine-sssr-v4-fixed-rate-execution-2026-11.md) 替换；以下只保留历史事实。


# SSSR 重构执行：三个完整架构单元

## 1. 当前授权、状态与执行节奏

唯一目标与算法裁决见[重构设计](../design/eengine-sssr-reconstruction-2026-10.md)。2026-10-30初次授权为文档；随后用户要求提交基线并实施SR1，又明确逐单元复核、遗漏返工、完成后提交并继续下一单元。基线提交`06f9dae9`。既有Native AA默认、54体示例与诊断属于[重构前评审](../performance/2026-10-30-sssr-quality-cost-review.md)，不记作下面新单元的完成证据。

| 单元 | 当前状态 | 完整关闭边界 |
|---|---|---|
| SR1 历史资格与协作降噪内核 | 已完成，见§7 | endpoint→候选→重投影→完整矩/滤波→反射历史及对应数值/事务闭合 |
| SR2 按需发布与自适应反射工作 | 已完成，见§8 | immutable capability→Native receiver→FrameProgram→全部 lobe consumers/capacity/profile 原子切换 |
| SR3 GPU 执行、合成与场景收口 | 已完成，见§9 | subgroup compaction、融合 finish、debug/demo、全部组合生命周期与集中画面/成本结果 |

这三个单元按实际热路径与 ownership 分组，不按文件、pass 或每条测试建立小阶段。开始实施后先连续完成单元，必要 typecheck/compile 用于定位真实断链；不每个 patch 跑完整浏览器/benchmark，不靠 patch→测试→猜参数的循环实现设计。每单元结束做 architecture self-review 与直接相关的集中验证，GPU 作业串行；随后在已获实施授权范围内推进下一单元。

模块级前置只有当前源码、必要能力与来源合同，不重跑旧 Renderer 全套资格，不先修与本轮无关的旧 ABI 测试。没有实施授权时停在本文档边界。原 AO 模块已实现的方向消费及未完成事项保持原执行记录，不因这次切换追认其整体观感完成。

## 2. SR1：历史资格与协作降噪内核

**工作量：一个较大算法执行闭包。** 保现有 receiver ABI 和生产 owner，完成最影响质量与降噪成本的两组改动，不交付只有 trace 或只有 helper 的半条链。

实施内容：

- 重核固定 donor Intersect / PickReprojection / Prefilter / Resolve 的具体函数与读写顺序。以当前源资产 hash 和 R06 为准，保 license、源 FP32 数学、全部候选/修复/clip 分支；记录新适配，不把 donor 默认阈值说错。
- Intersect 将 finite endpoint length 与 hit confidence 分开，按设计使用非负长度/invalid=-1；同步 Classify 初值、quad copy、Reproject 和诊断消费者。保无效命中不读屏幕颜色、预算/出屏 fallback、有限投影资格和 source virtual 选择。
- 删除万能四 tap history 热路径；几何/身份资格、可能胜出候选的 RGB 数值资格、选中 radiance/statistics 分步获取。保搜索更新顺序和最终 statistics 的 repair mask；缓存的是本 invocation 的 tap 数据，不增加全屏 validity/history 产品。
- Reproject / Resolve 实现密集组可分离 9×9 first/second moments，原 4KiB shared 生命周期复用；按真实moment需求做组内一致dense/sparse选择，保稀疏tile的完整标量数学，额外reduction暂存至多256B且进入能力/成本账。同步Resolve center radiance、dark/response早退、tile-average复用和所有uniform barrier；Prefilter全部15邻居仍接真实源guide/variance。
- 保预曝光 Rec2020 物理历史/Rec709 F32 数学、曝光重标、source luma floor/clip/dark/samplecount、完整 prefilter 初始化 copy 与两 lobe 顺序 scratch。长度不缩放曝光；无效 half 工作域历史按原资格拒绝。
- 迁移直接 oracle 的存活语义，删除其对退休 helper 表示的依赖；生产只保新闭包，不挂旧 helper A/B。更新 R06 为实际实现映射时必须区分来源核对、数值通过和真实生产消费。

关闭检查集中做一次：相关 TS/shader compile；少量真实 GPU 输入覆盖常量环境 miss、zero/invalid endpoint、finite out-of-screen endpoint、parallax、surface identity、2×2 repair、曝光跳变、HDR 尖峰/常量/近零方差及 NPOT。独立 reference 保源标量求和和候选规则，不把新的协作 WGSL 翻译一遍当 oracle。误差按 F32 与实际存储边界推导；保原失败、先分类，不吞断言或整体放宽容差。

Architecture review 要回答：每个候选资格是否保留；重复fetch/色域变换究竟删在哪里；shared原值何时最后被读取；dense/sparse选择是否组内一致、稀疏coat是否避免额外矩工作；所有lanes是否合法到达barrier；新长度格式所有writer/reader是否一起切换。记录寄存器/shared/dispatch变化及最小kernel成本sanity；本单元不因尚欠最终展厅比较而反复提前跑整Renderer benchmark。

**关闭时尚未承诺的结果**：新 Balanced 收益、base-only 内存缩减、完整场景质量/性能，分别属于 SR2/SR3。算法 fixture 通过不代表所有真实 miss 已正确收敛。

## 3. SR2：按需发布与自适应反射工作

**工作量：一个跨 Native/FrameProgram/SSSR 的完整 publication 与 GPU 数据闭包。** 阶段内可暂时断链，但切换边界只允许一套生产 receiver ABI 与 lobe owner。

实施内容：

- 从 compiled appearance 的 coatWeight 常量/可信上界生成 immutable reflection capability，未知或可变输入保 coat；将能力加入 publication 与必要 PSO identity。同步 mutation/resync、candidate、prepare/commit/abort/retry，不建每帧可见材质扫描。
- 把 `off | sssr-base-coat` 全部直接消费者原子切为 `off | base | base-coat` 的有限需求。覆盖 ordinary/Product、direct/compact、Native bindings/Products/Surface、FrameProgram builder/lowering/bindings、RendererCore、预热、debug 与恢复。不能只在 Runtime 加一个 if 就算关掉 coat。
- 将 receiver 改为单 buffer 连续分区：8P base guide、按需8P coat guide、8P response、8P baseline/flags。同步 Native writer、所有 guide/flag/energy readers、ABI packing、frame extent/offset、背景 clear 与字节 admission；保持半精度格式和16-buffer上限，不引入新 GBuffer 或第二次 shading。
- Runtime 只为真实 demanded lobes 建 normal/radiance/statistics/average 历史、uniforms、PSO/调度。base→coat 顺序共享8P ray与4T tile队列和18P scratch；保每 lobe完整初始化/copy，不合并 lobe信号或增加第二份 live ray list。
- 新增 varianceThreshold 解析/UBO/恢复/UI/history key，初始 Balanced=.0016、High=源4 samples、零阈值保压力配置；明确新取舍并保镜面/边界补发。保持 coverage、128步、occupancy0和完整denoiser，不能把调低roughness/关coat作为提速。
- 更新容量按 L 计算：receiver=(16+8L)P、自有output的owned≈(32L+38)P+D+(16L+4)T+noise+实际对齐常量。actual descriptor、借用 output、debug、候选与fence-retired所有代际均有账，不将“预期quarter rays”拿来缩P上界。
- 切换后立即删除 AoS pack/read/write、旧固定双 lobe分配与profile专属分支；旧表示测试删除/迁移，原能量/normal/roughness/HDR/identity语义留下。

关闭检查集中覆盖：可信zero/unknown/dynamic coat能力；base-only↔base-coat mutation；off/all-unlit/strength0；receiver全像素/背景写域和两个lobe独立guide；same-frame publication失败与abort/retry；resize/capacity拒绝、fence退休和device恢复。相关编译及最小生产GPU从Native真实写入读到反射consumer，不用手工receiver fixture替代所有production验证。

验证新profile的目的，是确认方差阈值实际进入分类、有独立copy且运动/边界能增发；不强制所有场景都达到某一稀疏率。参数改变不得每帧全清，noise phase不得进入失效key。最终静止/运动画面与粗成本留SR3集中完成。

## 4. SR3：GPU执行、最终合成与场景收口

**工作量：最终执行内核和全部消费者收口。** 这是含实际工程改动的完整单元，不是单独拉长的测试阶段。

实施内容：

- 已协商subgroups的device使用subgroup prefix/count生成有界ray ranges；无subgroups用同owner等语义portable执行。保逻辑quad坐标交换/必要barrier、tile唯一append、OOB参与和二维indirect。明确原子次数上界；不强迫wave64、不假设lane映射、不通过关uniformity诊断编译过关。
- 合并Composite+Snapshot为一个finish dispatch，保在两个Reproject读完旧几何之后，写corrected opaque、L-layer normal/alpha、R32F depth；FrameProgram、timestamps、debug、resource usages、snapshot retirement与PSO预热一起切换，删除独立Snapshot生产路径。
- 保原baseline replacement、AO/材质能量只消费一次、base/coat独立响应。核对FSR3之前的HDR，避免以tone-map/debug亮度掩盖能量错；base-only不读取不存在coat资源。
- 完善按需raw/reprojected/endpoint诊断及samples/variance/classification/reason，并给机器截图明确legend/单位。只为当前consumer保留需跨alias的原始产品，退出debug即退休；不能把Prefilter冒充raw。切换观察不让灰度污染最终颜色历史。
- 保54体展厅、三条roughness地面、真实coat、镜面/薄遮挡/运动物与相机控制器；默认FSR3 Native AA/renderScale1/jitter。UI标明实际算法、L需求、threshold、预热仅是提交帧计数。延续先前已修的defer/retry输入语义，不把每次applySettings变成camera-cut。
- 一次architecture review收口全部producer/product/consumer、生命周期、完整写域和能力上界，再做下面集中验证与记录。更新domains只写真实切换事实；设计不自动成为adoption或性能claim。

### 集中验证与结果表达

先运行新鲜build:test、直接受影响contract/独立算法GPU/production闭包，及示例targeted typecheck/build。不扫宽泛旧测试、不恢复退休owner、不为无关fixture中断模块。此前未受影响oracle结果保原身份，不重复凑次数。GPU作业串行。

完整示例用固定场景/参数/extent/曝光做一组总览和一组真实近景移动，并观察停下后的稳态、薄遮挡揭露、亮物体运动和coat。保真实相机位移记录；冷启动/稳态/移动分开。只在新失败或改动影响范围内重跑。加一组base-only真实publication确认按需资源收益，不用删展厅coat后冒称双lobe性能提升。

机看截图与HDR/统计共同回答：

- 重构前定位的低confidence＋surface拒绝区域，是否存在可解释的候选/endpoint与samples增长；正常材质中是否更稳定、少斑块/拖尾；无效和离屏候选是否仍被正确拒绝。
- Balanced实际rays/eligible、variance增发、copy与boundary/mirror分布；High的同算法物理执行收益。不能把新profile的取舍包装成同质量算法等价提速。
- Reproject/Resolve是否兑现协作与fetch减少；Classify原子/同步税、finish调度是否有实际成本下降；双lobe与base-only分别记账。
- AO/VSM/SCGI实际启用时正常HDR及最终FSR3是否仍正确，开关/cut/resize/material mutation/abort/recovery是否无旧历史污染。组合取必要代表，不扩成整Renderer资格工程。

成本记录包括SSSR整链/阶段P50/P95、FSR3与Native Surface相关桶、submitted/frame-ready与CPU encode，以及active/candidate/retired峰值；copy/clear未覆盖必须说明。记录adapter、浏览器、extent、参数、revision/dirty，尽可能记录温控/时钟，不把不同中位数相加、短窗口波动或descriptor字节说成带宽实测。

本模块不增FPS/PSNR硬门槛，也不因用户追求明显收益而放宽正确性。预期SSSR有30–50%优化空间，最终必须报告实际效果与结构收益。如果只提升一点，明确哪些模型假设未兑现并在本模块修正实际执行问题；不能用“测试全绿”关闭用户的质量/成本目标。若需要超出所选算法的新质量策略，先写具体差异与证据，不凭多轮阈值试错扩张owner。

## 5. 退役、范围与完成判定

完成时应删除：旧confidence→zero-length/positive-distance资格耦合、万能history热helper、无协作的默认矩热路径、AoS receiver、固定双lobe需求/分配、独立Snapshot，以及依赖旧表示的测试。稀疏tile的同数学标量矩与无subgroup的portable压缩保同一生产owner；它们是有成本边界的执行特化，不是恢复旧架构。

必须仍存在：完整source三阶段/clip/search/repair、真实环境halo及其copy、全域capacity/米制/normal/roughness/能量、每lobe独立历史、统一FSR3、prepare/commit/abort/retry与fence退休。不得新增额外frame submit、CPU可见工作回路或常驻validity/cache/history。

执行结果只在本文追加原始失败、分类、修复、实际验证、资源与成本以及未完成原因；不建立平行progress页。旧[SSSR首次移植执行](eengine-sssr-execution-2026-10.md)和[AO执行](eengine-ao-lighting-consumption-execution-2026-10.md)保留原状态，不追认本模块或原AO整体目标已完成。模块完成后停在边界，不自动开展Local Specular Cache、FSR3本体或整Renderer集中性能模块。

## 6. 本轮文档交付记录 · 2026-10-30

已结合实际Runtime/FrameProgram/Native publication、全部反射shader、固定donor及用户附件形成设计与三个单元；复核补入稀疏tile的moments break-even，避免把dense收益模型套到小面积coat。workstream唯一authority及shading路由已切换，原首次移植文档转history并保留原文，AO暂停不更改原完成/未完成结论。

本轮未更改生产TS/WGSL、示例或验证代码；工作树内此前的Native AA/场景/诊断改动原样保留。`docs-verify`为0 finding、91条既有historical warning；`vibe context SssrRuntime.ts`解析到新authority，`git diff --check`通过。本轮仅文档，未重跑build/GPU/benchmark，也没有新的性能结果；SR1/SR2/SR3均待实施。

## 7. SR1实施与复核 · 2026-10-30

**状态：实现、独立数值/生产消费、事务与必要成本检查完成。** 只关闭SR1；Balanced阈值、receiver/lobe需求、subgroup和finish融合属于后续单元。用户已授权完成后提交并继续SR2。

### 实际切换与architecture review

- Intersect区分surface hit和finite endpoint：退屏/预算耗尽的有限终点保存真实world length；数值无效/退化方向无endpoint=-1。只有合法confidence读取屏幕颜色。Classify初值、quad copy与Reproject零/负长度消费一起切换。
- 删除万能`sssr_history`，拆geometry/identity、候选radiance数值资格和选中statistics；3×3输掉的几何候选不读RGB/statistics。缓存tap坐标、双线性权重、完整/repair两类mask，最终不再重取全部guide/RGB。扫描时预计算repair位增加per-tap disocclusion ALU/SFU；曝光超域时冷路径重新构造真实有效tap混合，不放行无效RGB。
- 两个生产pass统一调用moments：N≥32协作完整9×9，N<32仅需要像素做源标量矩。4KiB原halo复用，新增256B demand；lane0仅归约固定64个u32，workgroupUniformLoad广播使分支可证明uniform。dense读完halo才覆写横向两矩；Resolve先保留center，Reproject保留原uniform barrier后再写tile average。
- OOB/response-reject/dark lanes先完成组协作。15邻居、clip/search/repair、预曝光/half工作域、完整raw→prefilter copy、双lobe顺序和独立历史、提交/中止/退休保留。无新全帧产品、pass、binding、uniform ABI或submit；moments各4.25KiB，能力上限仍由原10KiB Prefilter决定。

### 原失败、来源语义与实际验证

首轮production失败保存在`.local/validation/sssr-sr1-production-original-departure-failure.json`，补充数值在`sssr-sr1-production-departure-detail.json`：亮目标离开6帧max709=.4049931298，旧断言要求≤.4015645。分类为恢复donor miss候选后旧时间预期不成立，未直接扩大颜色容差或调拒绝阈值。

重核固定源Reproject的30%历史tile-average混合及Resolve双clip，新增独立double标量9×9/源Resolve公式，以真实Prefilter/Reprojected/average/samples核对第6帧。原四half-ULP比较界内maxError=.0002943231、maxRatio=.3430，残留由所选源公式解释。验证保留第6帧源数值核对，并在源最大32-sample观察窗口内要求回到**原数值界**；实际第11帧max709=.4015219575达界。32帧是此fixture有界收敛观察，不是所有动态场景的保证，也不代表拖尾完全解决。

新鲜build:test通过；SSSR contract4/4、algorithm32项、production25项通过，scoped/uncaptured GPU错误为空。新增finite out-of-screen/zero/invalid endpoint、constant miss真实samples增长至4、曝光重标溢出逐tap拒绝、0/1/31/32/64需求完整矩；原gamma96/F32绝对界及half比较界未放宽。原parallax、surface四word身份、search/repair、NPOT、HDR算法域103995.5、strength、AO组合、ordinary/Product/MASK、abort/retry/resize/recovery/退休仍通过。surface-only fixture用真实退化mirror endpoint与-1 probe隔离，不再用有效零长度冒充无候选。

最终报告为`.local/validation/sssr-sr1-algorithm-final.json`、`sssr-sr1-production-final.json`，中间记录保留但不追认为最后源码结果。没有运行完整展厅截图/稳态前后性能组，责任仍在SR3。

### 工作量与必要成本

新增shared demand256B和两个count同步点，dense另有横向读/写完两个barrier；无全帧bytes ADD。dense每组贡献5184→1728、逻辑vec3 shared读5184→2304；sparse保81N，N=0不算矩。mask用寄存器/per-tap repair SFU换掉选中guide/RGB重取，不把删除源码fetch等同DRAM收益。

production原1080p High双lobe大覆盖fixture补按需timestamp：22个SSSR compute pass、coat rays1,089,503、tiles17,180，owner207,963,092B、reserved290,910,096B，容量未增加。单冷帧base Reproject11.379ms/Resolve3.914ms、coat3.614/3.596ms，完整逐pass在报告；CPU+queue820.7ms不是GPU帧时。此为冷迁移/显著工作量下的必要成本sanity，没有同条件旧内核/稳态组，**不宣称提速或整个模块性能目标完成**；真实展厅、Balanced/High集中收益留SR3。

## 8. SR2实施与复核 · 2026-10-30

**状态：完整publication/receiver/consumer/capacity及设置闭包完成。** SR1提交`bc56f414`；本单元复核后提交，再按用户授权继续SR3，不以本单元小夹具宣称整个模块提速。

- `appearanceCoatIsAbsent`仅接受compiled graph缺省/constant0或精确zero range证明。当前值0的live parameter、未知texture/dynamic输出仍保coat；NativeScene仅在dirty snapshot中计算静态能力union，实际`off/base/base-coat`写入immutable publication。统一`SssrProfile`类型贯穿Native/RenderWorld/Surface/FrameProgram，不增加逐帧材质扫描或CPU可见控制。
- Native writer与所有SSR/debug readers原子切到单buffer连续guide/response/baseline区域，base24P、双lobe32P，保原三分量normal、half alpha/response/baseline与精确flags。Classify直接获取guide/flags。Surface清当前逻辑域，Native/SSR/debug显式绑定当前产品范围；GPU池复用更大buffer不改变平面offset，也不把池容量误作像素数。
- Runtime按L分配normal/radiance/statistics/average/uniform，base-only无coat资源或dispatch，几何view即使单layer仍显式2d-array。两lobe继续顺序共享queues/scratch；profile变化先完整candidate，abort不推进历史、retry才切换，保原fence/admission。base-only的generic composite未执行coat采样；API所需coat slot借用现有base view，未新建dummy/full-frame资源。
- 全部ordinary/Product、direct/compact、FrameProgram声明/绑定/预热、背景、debug inactive与恢复同步；无coat调试不创建4P scalar diagnostic。preflight把旧owner退休优先于新profile PSO readiness，修复本轮首次生产验证发现的deferral顺序差异。
- `varianceThreshold`新增API/default/float constants/history key/序列化恢复和示例控件；默认.0016，允许0压力配置，拒绝非有限/负值/越界/非零subnormal。High仍4 samples，Balanced保mirror/边界补发与copy。无分辨率、roughness覆盖、步数、occupancy、滤波范围删减。

### 验证、原失败与范围

新鲜build:test、示例targeted typecheck通过。28项相关SSSR/FrameProgram/Native-lighting contract及2项直接publication/abort contract通过；algorithm33项、production26项通过，GPU scoped/uncaptured错误为空。算法独立检查实际UBO阈值、一次性reset、相位不清历史与单writer覆盖：constant miss 323 eligible实际90 rays，匹配独立期望90；这不是完整场景稀疏率承诺。

真实Native生产新增base-only ordinary和cooked Product场景：24P逻辑产品、单层normal、单套uniform/history、正常能量、coat debug inactive；随后1→2 lobe扩展在after-encode abort后仍保原active/phase，retry完整切换并拒绝旧历史。既有Product/MASK、AO/FSR组合、resize/recovery、HDR/身份/修复等检查保留。最终结果`.local/validation/sssr-sr2-algorithm-final.json`、`sssr-sr2-production-closed.json`，contract及publication报告同目录`sssr-sr2-*-final.txt`。

原失败均保留：`production-initial`为preflight退休优先级已修；`production-planar`把池buffer.size误当精确产品尺寸，改为实际24P绑定/读域和capacity证明，不改变数值界；`production-product`为fixture向已注册Scene二次上传，改用相同几何/材质的新Product Scene，未修改生产注册规则。

最初额外运行整个旧native-material-scene contract发现6个mock缺`diagnosticExperiment`和1个无关旧mip表示预期。补全本单元必要mock接口后定向运行2项直接profile/事务测试通过；未修改无关mip实现或放宽其断言，不宣称该旧文件全通过。独立GPU production闭包承担本单元真实publication、能力/容量与生命周期验证。

### 成本复核

base-only比固定双lobe少`40P+16T`活动逻辑字节（含借用receiver），队列仍P/Tile完整上界，正常FrameGraph池可能保留更大物理buffer，不能据逻辑差额宣称等量显存已归还。双lobe总量同阶，1080p实际owner207,963,092B/reserved290,910,096B仍有界；本轮High fixture仍22 compute pass，finish融合与subgroup尚未执行。无新材质求值、全屏GBuffer、history、submit或GPU→CPU工作控制；profile proof仅dirty publication执行。完整展厅静止/运动与Balanced/High成本留SR3集中核对。

## 9. SR3实施、返工与模块关闭 · 2026-10-30

**SR1→SR2→SR3闭包已完成。** 基线`06f9dae9`、SR1`bc56f414`、SR2`0c62aa87`；本单元复核后独立提交。停在本模块边界，不自动开始Local Specular Cache、AO剩余工作、FSR3本体或全Renderer性能模块。这里的关闭指所选SSSR重构与必要验证，不意味着离屏反射、所有运动拖尾或跨设备正式性能资格完成。

### 唯一生产ownership与成本复核

- Classify仅对实际协商subgroups的device生成`enable subgroups`及Add/ExclusiveAdd/Elect/BroadcastFirst；所有调用在uniform流，OOB false参与。quad资格/复制仍按显式8×8屏幕坐标和shared交换，不假设lane映射或wave大小。每非空subgroup一次有界ray范围atomic，tile仍lane0唯一append；无能力device同owner执行portable完整prefix。
- 删除独立Composite/Snapshot生产dispatch，唯一finish在两个Reproject旧guide读取之后写corrected HDR、完整L层normal/alpha和R32F depth。三storage textures合法，原能量replacement/alpha和写域不变；双lobe现21个compute pass，base-only不读不存在的coat。预热、bindings及计时消费者一起切换；完整raw→prefilter copy保留。
- Raw在Intersect及quad copy之后、Reproject之前复制；Reprojected在scratch被下一lobe覆盖前复制。FrameGraph只为当前有效lobe消费者创建8P临时RGBA16F，退出即不再声明/复制；debug用当前guide/flags/alpha/depth资格屏蔽scratch旧域。capture必须是独立输出，不覆盖opaque/environment，容量/admission同步记8P；无需求coat仍inactive。
- Endpoint仅按需4P诊断buffer，Classify写-2未追踪，Intersect/copy写-1无效、0有效零、正数世界长度；显示绿色log2(1+length)/8、紫色invalid、橙色zero。正常路径没有这些诊断产品/copy，没有新增history/submit/CPU控制回路。Raw/Reprojected不是Prefilter别名，也不再经过最终颜色FSR3。
- 保54体、三条roughness地面、真实coat、maxRoughness=.60、曝光1、renderScale1和默认Native AA；增加实际Native publication的lobe需求、实际颜色重建模式及threshold显示。普通调试切换不作camera cut，颜色history仍按自己的观察模式合同失效。32提交帧仅表示观察预热。

### 实际发现并返工的执行回退

首轮展厅数值/生产检查通过，但High静止Reproject P50约20.906ms，旧checkout约6.300ms，不能据测试通过关闭单元。SR1对每个候选预计算四tap repair指数，并携带lower/weights/repair mask穿越搜索；协作矩还使用动态索引function-local数组。这些是无收益高税，**已在本单元返工**：

1. 普通候选只做普通几何资格；最终选中后才重新获取4tap guide/depth，执行完全相同repair阈值与统计归一化。移除所有输掉候选的repair指数和repair-mask存活期，不改变接受/拒绝、曝光数值资格或源统计含义。
2. candidate仅保普通mask/插值guide与radiance；lower/weights在值/统计获取处从UV廉价重建，减少六个scalar的跨循环存活。数值异常冷路仍重构精确合格tap混合。
3. 两个水平中心使用四个显式vec3累计量，移除动态索引的function-local临时数组。每中心9项求和次序、81权重、F32、4.25KiB shared及全部同步不变。没有ISA数据，不声称已测出spill条数或单独分离每项原因。

原首轮与仅lazy-repair结果分别保留于`.local/validation/sssr-reconstruction-2026-10-30/after-repair-precompute-regression/`和`after-lazy-repair/`，不追认为最终性能。随后compact-candidates同High静止Reproject4.714ms/Resolve2.140ms，FSR3为9.778ms；这个局部成本检查支持拒绝大临时结构，最终结果以下面的完整固定路径组为准。没有调高拒绝阈值、减少邻居、缩小场景或放宽数值容差。

### 集中正确性、组合与失败分类

最终新鲜build:test通过；SSSR/FrameProgram/Native-lighting合同28/28，独立algorithm GPU34项、最终production GPU28项通过，scoped/uncaptured GPU错误为空。报告为`.local/validation/sssr-sr3-algorithm-closed.json`、`sssr-sr3-full-composition-final.json`及`sssr-sr3-contract-closed.txt`。示例targeted typecheck/build通过；实际面板显示Native AA/2 lobes/.0016，SSSR关闭变0 lobe、FSR3关闭变颜色时域关闭，UI smoke及release无错误，见`sssr-sr3-ui-final.json`和`final/ui.png`。Vite保留既有WASM vendor node:module externalize与大chunk提示。

production实际subgroup设备对65×49双lobe共6370个像素资格验证ray/copy唯一writer、NPOT尾、bounded counts及每个nonempty tile唯一append；portable由algorithm完整覆盖。保原独立能量/源Resolve/曝光/HDR/搜索修复/零无效endpoint、ordinary/Product/MASK、base-only→dual abort/retry、resize/退休/recovery。所有三个新debug逐像素与真实selected产品/长度的独立显示数学比较，沿原half/F32界，未放宽容差。

增加真实第三device epoch的Product＋SCGI＋VSM＋AO＋SSSR＋FSR3 Native AA组合：正常Sun/VSM和AO均实际进入FrameProgram、SCGI world bank已commit、Native Product真实消费，finish HDR与独立replacement数学最大误差`.0002440752`、1739个receiver；关闭GI后owner退休，HDR与SSR保持有效。没有手写receiver或额外替代GI/阴影producer。

原失败保留并分类：广义`scgi-production`在180秒超时，报告`sssr-sr3-scgi-combination.json`，没有数值结论，**不宣称该整个旧oracle通过**；其10纹理/VT/stripe/恢复资格仍不属于本次SSSR验证。改用上述真实最小组合验证本模块改变的ABI/finish/消费者边界。新增夹具首次误读不存在的`O`观察名，修为实际`corrected`；扩到第三device后暴露读回staging仅按extent/format复用，修为切epoch销毁/清空验证buffer，生产资源owner未改。原报告`sssr-sr3-combined-production-initial.json`、`sssr-sr3-full-composition-closed.json`保留。没有忽略GPU错误、跳断言或降低功能范围来通过。

### 真实展厅、收敛与成本

截图/报告位于`.local/validation/sssr-reconstruction-2026-10-30/index.html`；最终`final/`和历史checkout`before-final/`是新鲜串行浏览器组，历史代码固定`06f9dae9`，非生产A/B后端。1600×900、54体、曝光1、Native AA、AO/VSM/GI/Bloom off，Balanced默认及High各静止48帧/移动24帧，warmup8。两版近景沿每提交帧0.035单位的同一真实相机路径，最后位移均1.19；现有按键控制器移动及动画目标的原始记录也保留。截图已人工查看总览、近景、Raw/Temporal、Samples/Reason、Endpoint、coat与开关恢复；最终release成功、浏览器/GPU错误为空。

| SSSR GPU逐帧整链 / ms | 旧P50 / P95 | 新P50 / P95 |
|---|---:|---:|
| Balanced 静止 | 27.904 / 53.048 | 8.961 / 47.721 |
| Balanced 近景移动 | 46.756 / 49.573 | 16.421 / 33.231 |
| High 静止 | 29.748 / 31.480 | 14.423 / 52.944 |
| High 近景移动 | 49.266 / 60.444 | 29.513 / 30.251 |

**温控限制是真实测量的一部分。** adapter为NVIDIA GTX1650Ti/Turing、Chrome156；采样GPU89–91°C，驱动`sw_thermal_slowdown=Active`，快照核心频率300–960MHz，显存6000MHz，未锁频。旧/新静止FSR3 P50分别9.330/4.685（Balanced）、10.711/6.854（High），因此不能把静止原始百分比全归因于代码，更不能宣布P95卡顿整体修复：High静止P95在本组反而上升。

较可比较的High移动窗口中，Native Surface P50为11.684→11.390ms、FSR3为10.676→10.027ms，SSSR49.266→29.513ms（本窗口约40.1%下降）；同一路径全rate Intersect6.971→6.690ms，而Reproject12.487→6.775、Resolve11.567→3.558、Base Classify1.881→1.071、Coat Classify1.964→1.233ms，finish1.059ms替代旧composite.880＋snapshot1.117。这里逐阶段中位数不相加当整链。这个结果支持内核/调度收益，不是单靠Balanced降ray；也不是跨设备/锁频正式速度保证。

High移动全部已计时GPU pass逐帧sum P50/P95为76.498/87.207→55.013/56.273ms；CPU frame窗口2.115/2.520→2.085/2.620ms，CPU encode桶1.055/1.255→1.050/1.395ms，submitted FPS短显示约12.0→17.0，仅供宿主状态。completion-observed latency P50/P95为162.170/168.370→111.625/113.435ms，含队列及两帧inflight，**不是GPU单帧时长或frame-ready最终资格**。完整原始scopes在报告；copy/clear及跨pass空隙未被这些GPU桶覆盖。所有组failed completion0、inflight上限/峰值2，不能据本组FPS推出引擎稳60。

独立PNG统计使用相同总览368458个receiver：旧Balanced363862条独立ray（98.753%）→新164731（44.708%），quad copy增加；单样本29819（8.093%）→235（0.064%），近似平均samples22.93→26.31。surface辐射/出屏拒绝29852→223，virtual接受在新图占366874；有限endpoint368451、invalid7、zero0，零长度另有GPUfixture。不同视图噪声相位不同，以上是像素统计和近似跨图比较，不伪称同帧因果实验。正常最终画面反射可见，Raw颗粒和Temporal稳定信号明确分开；屏外/遮挡仍由环境补缺，镜墙仍有灰色缺失区，截图不证明全部动态拖尾消除。

1080p完整双lobefixture：owner实际207963092B，reserved290910096B，receiver66355200B，transition owner208305634B/reserved291392326B，21 compute pass；没有因预期稀疏率缩队列上界。base-only24P及少`40P+16T`活动逻辑字节的真实publication/退休证明沿SR2保留，最终production重跑仍通过；本次双lobe性能表没有通过删coat制造收益。shared最大仍10KiB Prefilter；新增capture仅debug，正常常驻bytes不增。

本模块已兑现历史资格、明显内核成本下降、按需资源与可解释观察闭包。没有把旧失败追认为修复，没有承诺高温设备的整帧稳定性；正式冷却/锁频长窗口、多GPU和完整动态画质资格继续留最终整链阶段，不影响这里已经完成的生产ownership切换。
