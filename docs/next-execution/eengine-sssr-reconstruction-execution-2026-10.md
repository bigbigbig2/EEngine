---
id: eengine-sssr-reconstruction-execution-2026-10
state: current
verifies:
  files:
    - docs/next-design/eengine-sssr-reconstruction-2026-10.md
    - docs/performance/2026-10-30-sssr-quality-cost-review.md
    - docs/porting/next-renderer.md
    - project/workstreams/active/eengine-next-clean-rebuild.yaml
    - OEngine/src/render/reflections
    - OEngine/src/shaders/sssr_reproject.ts
    - OEngine/src/shaders/sssr_intersect.ts
    - OEngine/src/shaders/sssr_denoiser_common.ts
    - OEngine/src/shaders/sssr_classify.ts
    - OEngine/src/shaders/sssr_composite.ts
    - OEngine/src/gpu/GpuNativeMaterialScene.ts
    - OEngine/src/gpu/GpuNativeMaterialPublication.ts
    - OEngine/src/gpu/NativeMaterialBindings.ts
    - OEngine/src/shaders/native_surface.ts
    - OEngine/src/render/program
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/tests/contract/sssr.test.mjs
    - OEngine/tests/oracle/sssr-algorithm-gpu.mjs
    - OEngine/tests/oracle/sssr-production-gpu.mjs
    - examples/modules/sssr-kitchen
    - validation/labs/sssr-kitchen
---

# SSSR 重构执行：三个完整架构单元

## 1. 当前授权、状态与执行节奏

唯一目标与算法裁决见[重构设计](../next-design/eengine-sssr-reconstruction-2026-10.md)。2026-10-30 用户当前授权是深入分析并形成设计/执行文档，**本计划尚未开始编码**。既有 Native AA 默认、54 体示例、机读诊断和此前 GPU 验证属于[重构前评审](../performance/2026-10-30-sssr-quality-cost-review.md)，不记作下面单元的完成证据。

| 单元 | 当前状态 | 完整关闭边界 |
|---|---|---|
| SR1 历史资格与协作降噪内核 | 待实施 | endpoint→候选→重投影→完整矩/滤波→反射历史及对应数值/事务闭合 |
| SR2 按需发布与自适应反射工作 | 待实施 | immutable capability→Native receiver→FrameProgram→全部 lobe consumers/capacity/profile 原子切换 |
| SR3 GPU 执行、合成与场景收口 | 待实施 | subgroup compaction、融合 finish、debug/demo、全部组合生命周期与集中画面/成本结果 |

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
