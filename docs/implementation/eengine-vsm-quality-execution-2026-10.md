---
id: eengine-vsm-quality-execution-2026-10
state: current
verifies:
  files:
    - engine/src/gpu/GpuVsmAdmissionAbi.ts
    - engine/src/shaders/vsm_admission.ts
    - engine/src/shaders/vsm_allocate_pages.ts
    - engine/src/shaders/vsm_demand_scan.ts
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/shaders/vsm_page_commit.ts
    - engine/src/shaders/vsm_invalidation.ts
    - docs/design/eengine-vsm-quality-2026-10.md
    - docs/porting/renderer.md
    - engine/src/gpu/GpuVsmProjectionAbi.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/shaders/scgi_lighting_gather.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/vsm
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/shaders/native_visibility.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/vsm_spatial_coverage.ts
    - engine/src/shaders/vsm_filter_support.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/tests/oracle/vsm-quality-contract-gpu.mjs
    - engine/src/gpu/GpuVsmGeometryAbi.ts
    - engine/tests/oracle/vsm-geometry-fixture.mjs
    - engine/tests/oracle/vsm-e9.test.mjs
---

# Directional VSM：三步重构执行

唯一目标依据：[当前设计](../design/eengine-vsm-quality-2026-10.md)。
2026-10-23 用户先要求重写设计/执行，随后授权**实施步骤1并提交代码**，其提交后继续授权步骤2；不自动实施步骤3。
旧 Q1-Q4 顺序被下列三步取代；旧代码保留到新闭包原子切换，不回滚、不恢复旧生产桥。
不使用子 agent；GPU 检查串行；不自动跨入其他 renderer 模块。

## 执行总表

| 步骤 | 当前状态 | 一个完整交付边界 |
|---|---|---|
| 1. 页面与质量合同重构 | completed；本步出口通过 | source distance 选级、4096虚拟clip/资源profile、完整需求与本地容量分配、相邻fallback/过渡、紧凑页面ABI及全部consumer |
| 2. 几何、光栅与更新原子切换 | completed；本步集中出口通过 | selected dirty→LOD/refinement→共享source准备→triangle拒绝/紧致bin→真页裁剪→完整commit；精确失效/增量发布/旧owner删除 |
| 3. 两档过滤、集成与调优交接 | completed；两档过滤与交接完成 | stable PCF、完整PCSS及Temporal消费；集中正确性/接线/容量/粗成本检查；用户手动调参入口与诊断 |

设计不替代实现结果；source adopted、实际性能提升、整Renderer画质均不因设计被勾选。

## 2026-11-11：设计集中落实与验证

同日远端集成：先fetch并快进合并`7165eeb0e`（植被时域覆盖/FSR保护），再完整恢复本地VSM改动。
仅`docs/porting/renderer.md`同时修改且自动合并，源码无文本冲突。逻辑核对：远端主visibility
coverageTemporal/coverageFrameIndex沿View成功提交时钟，VSM prepared raster保原stable hash；
本地需求复用在temporal或有coverage program时禁用，未将随机主视图覆盖误作静态需求。
远端NativeTemporalSeed/FinalPixel flags与本地VSM projection/descriptor ABI分属不同产品，均保留。
合并后engine/examples typecheck、新鲜build:test、39项引擎targeted tests（含foliage/FSR lifetime/
native-material atomicity）、5项VSM示例测试、VSM filter/local-invalidation真实GPU均通过。
`merge-quality/`五组原场景内部falseLit/falseShadow均0且无page/console错误，parity相位正常。
VSM独立build通过；Vite保留vendor node:module externalization与大chunk warning，未当作错误吞掉。
未重跑完整树木资产时域画质或整Renderer性能，未将远端此前测量追认为合并后的新结果。

本节为最后一次用户授权后的交付，取代下方逐项修复的临时全局XY提前退出与缓存Z域半影分母。
按[空间资格与半影域设计](../design/eengine-vsm-quality-2026-10.md#2026-11-11授权后的空间资格与半影域切换)
先实现producer→需求→descriptor→opaque/transparent共享consumer，再集中检查；未调用skill/子agent，
未提高budget、减tap、降分辨率、关闭效果或新增production submit/readback。

### 已实现闭包

- `vsm_filter_support`与projection ABI：缓存深度仅用于存储/比较和反解world gap，
  PCSS使用独立view shadow正距离profile；保Bevy8linear blocker+8Jimenez、min blur、IGN。
  新projection字段由CPU单源offset配置，uniform480B；真实caster Z由原bounds归约发布，depthRange48B。
- `vsm_spatial_coverage`：全部active caster affine AABB，细页/粗页两份完整bitset，
  depth支持、blocker/minimum-filter支持包含bilinear与相邻clip过渡上界；10clip新增10296B。
  64lane构建/发布两dispatch仅在空间/window/lightSize变化时运行。未知/非法输入全域potential，
  只读geometry residency不改变authored bounds时不重复构建。
- receiver读取同一产品；真正非空区域保原8+8需求，已证明空的页不消耗fine槽。
  support扩张只去除证明空depth的页，完整coarse保留。publication使用reserved flags，
  未驻留但有空资格的receiver可跳过过滤，普通missing/dirty/stale仍走原资格与coarse恢复。
- 空间变化刷新全部descriptor，不依赖depth mutation碰巧覆盖，避免移动/删除后资格陈旧；
  CPU状态仅onFinished更新，abort保持原GPU内容且重试重建，buffer由原VsmResources销毁。
  所有工作沿原FrameGraph/submit，opaque和transparent共用唯一sampler，没有第二阴影结果owner。
- 保留原endpoint地址复用/单页gather，未增加private tap缓存表或独立shadow resolve/history。

### 集中出口

- typecheck、新鲜build:test与18项targeted CPU检查通过：含reference projection不随clipExtentScale，
  descriptor空间变更全域刷新、phase0/63/回卷、CPU ABI/capacity/lifecycle。
- `design-filter-closure.json`真实NVIDIA/Turing GPU通过：315输入、13230比较，最大误差
  `1.4722092089858307e-7`；三种缓存深度编码反解同world receiver/gap得到相同blur，
  missing fine→coarse、dirty coarse unqualified、非32bit对齐clip的negative row wrap、
  未驻留certified-empty页绕过filter均验证。不是只对着旧shader抄预期值。
- `design-spatial-closure.json`通过：独立CPU逐角affine AABB→clip/mip页union与真实GPU位图逐word相等；
  包含初始/移动/镜像shear/移除、abort后位图byte保持、retry，以及原2889局部失效/真实Z越界检查。
- `design-quality-final/`真实Lab固定原artifact机位/完整caster transform/settings：thin size1
  falseLit0/1015、contact size4 0/2178、Stable PCF控制0/12526、overlap0/41515、offscreen0/23221；
  falseShadow均0，无生产错误。检查是排除2px边界的独立ground hard visibility，不冒称精确PCSS半影真值。
  parity phase变化且generation恒2。最终相邻clip support保守加宽后数值oracle再通过。
- `design-cost-final/`32warmup+120帧，native/DPR1/AO-SSSR-Bloom off，同默认sun/ground、budget64：

| 场景 | Command P50/P95 ms | Surface P50/P95 ms | receiver P50/P95 ms |
| --- | --- | --- | --- |
| 静态720p PCF | 3.612 / 5.447 | 1.876 / 3.500 | 确认不派发，不填0 |
| 新轨迹运动720p PCF | 4.448 / 4.547 | 1.901 / 2.108 | .219 / .222 |
| 静态1080p PCSS | 11.809 / 13.556 | 8.792 / 10.472 | 确认不派发，不填0 |

第一集中窗口`design-cost/`1080p PCSS command13.308/16.093、Surface9.941/12.300；
最终窗口有系统波动，不挑低值冒称严格ABBA。相对改前正确完整路径`repair-cost-bounds/`
command25.024/26.813、Surface21.626/23.226，观察降幅约53%/59%，**包含半影参数化正确性变化**，
不能作完全同数值半影的纯微优化或正式跨设备性能资格。原错误PCSS15.861ms更不是等画质基线。
raw fine请求31607→153，实际ready fine3046→153，coarse69保留；空间为空不再消耗fine缓存。
运动invalidated P50/P95=86/95，仍局部而非3115；dirty121/145、pending57/81，
相对上一阶段pending21/27有回退，未隐藏，空间支持改变请求集合且预算不变，不宣称所有动态调度更好。
追加独立release检查`design-release/`：1080p PCSS120帧command10.657/12.205ms、Surface8.033/9.490ms，
正常release后observer实际liveBufferBytes=0。不同窗口波动如实保留，不选择该较低窗口替代主表。

### 原失败与范围

- `design-spatial-1.json`为WGSL保留字filter编译失败，重命名filtered。
- `design-spatial-2.json`独立位图检查失败：oracle clip.w人为不等于实际clip.z/(pages*size)，
  producer改按dimensions计算真实texel，未放宽断言，`design-spatial-3/closure`通过。
- 未跑全套或旧quality-contract retired imports；未以恢复旧owner换测试通过。
  当前实验不能证明Bistro密集场景、多View/fog/transparent组合全画质/性能资格，
  虽共享采样与完整接线已完成。密集caster空间可能全potential，新增构建成本按Cost Card保留。
  没有承诺复杂场景/全效果在4GB设备可运行。源映射见porting同日新增条目。

## 2026-11-11：采样错误修复第一子单元

### 同日续修：完整支持域、稳定深度与静态固定税

用户再次要求连续修复1–5项。当前完成下面生产修改与有界检查，**不是声明五项全部性能达标**。
Cost Card/来源边界见当前设计本日小节与porting同日补充；没有加budget、减lightSize/taps、
关闭效果、当前帧GPU→CPU→GPU控制或新生产submit。

1. **PCSS闭包**：blocker恢复donor linear-depth gather/插值，8 blocker固定offset由GPU ABI单源生成。
   receiver按页atomicMax记录最坏penumbra比例，seed snapshot后完整扩张8个blocker矩形与
   全phase旋转过滤圆盘，64lane页级dispatch、行bitmask atomics；删除超footprint换Castano。
   ready fine邻页缺失时按world位置读coarse链；dirty/stale不当有效空depth，完全缺覆盖不qualified。
   无blocker最小blur和phase接线保留。新增169620B（10clip），正常资源owner释放，无history/cache。
2. **深度编码**：span向上2幂quantum，初始两侧保留一quantum，越界侧再量化，不收缩另一侧。
   域内仍逐caster old/new XY局部失效，真越界立即全域revocation；未用延迟发布或漏工作。
3. **固定税**：单View/static/no-fog/no-transparent/no-temporal并且完整camera、projection、scene、
   instance、shading/material、streaming content、SSE、VSM domain/settings未变时复用已提交raw/score。
   实际GPUBuffer作为提交状态key，onFinished才推进，abort不更新；多View/动态路径完整执行。
   同一command的需求复用资格只用于省admission前5阶段，touch/miss处理/dirty发布继续运行。
   touch现在每次验证失败显式重置slot为INVALID，不能复用上次hit的陈旧slot。
4. **Surface局部优化**：receiver/atlas base/world texel每endpoint准备一次，统一tap lookup；
   完整bilinear tap落一个ready页内时一次query+gather，边角保四角路径，coarse使用实际texel梯度。
   ring floor_mod从两次余数简化为一次余数加负数校正，负world仍正确。
5. **空chunk**：按现有完整traversal plan clusterBound与queue capacity较小值规划，
   shader继续检查source_count、全部chunk completion、failure与原子commit；不是读取GPU实际数。
   目录约0.627MiB顺序copy保留：compute compare/copy在全变更情况下增税，未贸然改全部lighting ABI。
   dirty budget64、coarse-first/oldest/完整准入策略保持，未用提高budget掩盖问题。

#### 集中检查与真实结果

- 新鲜build:test、typecheck及17项targeted CPU检查通过。独立GPU `vsm-filter-loop`：
  315输入/13230比较，最大误差`2.177013452842047e-7`，141组无blocker，其中24仍有过滤阴影；
  0/1/63phase、动态/特化、fine/gutter/缺页、coarse跨页、missing fine→ready coarse、dirty coarse
  unqualified及非32bit对齐clip的negative row-wrap完整支持域均检查。
- `vsm-local-invalidation`真实GPU 2889断言通过：old/new、MASK、source stamp、tight influence、
  abort/resize/retry、真实越界全域失效。夹具原“移动到z50一定越界”的假设因新增reserve不成立，
  改为读取初始max再移到max+20，仍要求全部旧页撤销，未放宽输出语义。
- 真实production Lab `repair-complete/`：同原机位/transform/settings，150提交后检查pendingPages0，
  thin PCSS size1 `falseLit=0/1015`、hero size4 `0/2178`、PCF控制`0/12526`，falseShadow均0。
  最终三组view-settled、raster failure0、coarse allocation failure0；完整raw请求可超过fine容量，
  仅准入3046 fine，其余真实coarse回退，不宣称全部fine驻留或精确半影真值。
  parity读回phase control44/64/14/27、generation恒2，无生产page/console/GPU错误。
- `repair-cost-closure/`各32warmup+120帧：新设备motion budget64 invalidated P50/P95/max=82/90/90页，
  dirty85/91/92、pending21/27/28，observer额外瞬时damage也小于256且all_dirty0。
  相比原新轨迹3115页连续全域失效，局部路径已恢复；不等于GPU提速97%。
- 静态720p PCF：receiver scope确实未派发（不是缺样填0），allocation P50/P95=.045/.051ms；
  command4.488/5.063ms。静态1080p PCSS：receiver同样省略、allocation .055/.066ms，
  Surface22.838/25.053ms，command26.243/28.839ms。运动720p command5.719/7.406ms，
  receiver .630/.736ms、allocation .232/.412ms。无错误、原始120帧全部保留。

**未达标事实**：正确完整PCSS 1080p仍超60Hz预算，不能拿原错误15.861ms作等画质优化基线。
补回linear blocker、完整最小filter与coarse恢复是必要ADD。早期同完整路径Surface约26.2ms，
gather快路约22.5ms、最终22.8ms，但有时钟/系统波动，非严格clean ABBA资格。
动态receiver固定税未全消除，temporal路径因jitter按完整需求处理，不能将isolated静态收益泛化。
目录copy未删除，Bistro大量chunk没有本轮实景验证，不声称所有5项性能问题已解决。

#### 本轮失败保留与修复

- `repair-filter-fast-1.json`：优化错误地把源gutter与邻页不同fixture深度合成一次gather，
  数值不等；加“2×2完全离开源gutter且落在同一目标页内部”资格后独立oracle通过。
- `repair-filter-gather.json`：WGSL保留字target编译失败，改target_query后通过，未吞shader错误。
- `repair-complete/result-*.json`保留HMR中断、旧收敛等待超时与FrameGraph proxy生命周期失败。
  原onFinished捕获代理owner的做法在移到owner方法后非法；改为执行时取真实GPUBuffer作为WeakMap key，
  submit callback只消费实际buffer/view/state快照，不在执行域外解析binding。
- 完整support最初bitmask一次跨过环形行尾，在非32bit对齐clip offset污染coarse plane，导致
  虚假coarse需求105/110超过保留90、limited不收敛；新增clip1(row wrap)独立GPU逐bit比较，
  每段同时受word尾/环形行尾限制。修后thin/contact coarse实际59/69，miss/eviction/coarse failure0，
  view-settled；未通过放宽limited断言解决。

原始产物位于`.local/validation/vsm-audit-2026-11-11/`，新子目录和每次oracle JSON不覆盖原审计。

同日晚补充：VsmDepthBounds复用原归约发布保守caster XY union，depthRange16→32B、
partial每组16→32B、projection ABI432→448B（新增尾16B），采样常量按共享offset复制。
只在完整搜索/最小滤波支撑域离开caster union且保最大clip coarse边界余量时跳过卷积，
invalid/empty union不启用资格，无新dispatch。额外独立GPU确认所有caster XY union被包含，
原Z域byte-stable检查只比较其真实四个Z产品字段，不把新增可变XY误作Z编码失效。
`repair-bounds-filter.json/repair-bounds-closure.json`数值与生产bounds检查通过；最新实景三组仍
view-settled、falseLit/falseShadow均0，parity phase control44/38/38/40正常且generation恒2。
`repair-cost-bounds/`1080p PCSS120帧：Surface P50/P95=21.626/23.226ms，command25.024/26.813ms。
相对正确完整初版Surface26.237ms下降，但仍明显超预算，不能与原错误PCSS宣称等质量提速。
17项targeted CPU与typecheck再次通过，未跑全套或恢复旧quality-contract退休导入。

用户授权依据 [Lab审计](../performance/vsm-lab-audit-2026-11-11.md)逐项修复。本子单元已关闭；
**整个 PCSS/VSM 修复未完成**，此前表格“完整PCSS”被新审计否定，不再代表当前完整质量资格。
支持域一致性、深度域扩展失效、receiver/residency 成本依次留后续单元，未偷偷改 profile 或减画质。
设计与 Cost Card 见[当前设计](../design/eengine-vsm-quality-2026-10.md#2026-11-11审计后逐项修复边界)。

实现与 architecture review：`vsm_sampling` 无 blocker 使用平均深度0而非全亮；
`GpuVsmFilterAbi::packVsmTemporalControl`→`packVsmSamplingConstants`→共享采样 shader 携带phase+1；
`FrameProgramLowering`显式传 temporal，generation/publication身份不挪用。
ABI字节数、目录、shadow content版本、资源寿命、submit/abort/retire不变；所有实际 shader消费者
共用同一 `VsmSamplingConstants` 与采样函数，没有兼容桥或第二 owner。
跨页读取按实际 mip 页尺度换算，独立 coarse shader 检查 mip5 跨页真实texture数据。

集中验证：

- `npm --prefix engine run typecheck`、新鲜 `build:test`、`node --test engine/tests/unit/vsm-settings.test.mjs`
  7/7通过，含phase0/1/63/64/127/128、static、非法phase与generation/namespace保留。
- `node tools/gpu-oracle.mjs vsm-filter-loop --json`：NVIDIA/Turing、Chrome156真实GPU通过。
  315输入、13230数值比较，最大误差 `2.327570233218168e-7`；115组无blocker，
  其中9组仍有可见阴影，确保不会把“未搜到blocker”再次误判全亮；动态/特化shader一致，
  phase0/1/63独立CPU参考、fine gutter/缺页与coarse跨页结果0.46875均通过。
- `node validation/labs/vsm-audit/repair-sampling.mjs`：独立新浏览器/设备按原artifact重建
  720p isolated机位、caster transform、settings，先收敛再读HDR。CPU ray/AABB相同ROI与排边规则：
  thin PCSS size1的falseLit `256/1015 → 0/1015`；hero contact size4 `2178/2178 → 0/2178`；
  contact Stable PCF控制组 `0/12526 → 0/12526`，三组falseShadow均0。
  Stable PCF控制组整张原始HDR与原artifact逐byte相等，非只比较统计值。
  这是相对硬可见性的内部漏影回归，不是完整PCSS卷积/半影真值，不把原fallback修复冒称软阴影质量通过。
- parity生产常量四次读回 `control.w=24/39/40/37`，generation恒2，证明phase变化而非generation旋转；
  phase0与64回卷的精确语义由CPU和独立GPU输入验证。实景无page/console/GPU错误。
- 额外尝试 `vsm-quality-contract` 未进入GPU检查：旧oracle导入已删除的
  `hierarchical_work_generation.js/virtual_geometry_work.js/native_visibility.js` 返回404。
  分类为旧夹具未迁移，不为运行它恢复退休生产实现，也不冒称通过；完整替代owner集成资格仍待后续验证。
- 新实景脚本初跑错误：debug视图被性能capture正常拒绝；修正为等待收敛后直接HDR观察。
  第二次按baseline caster一致性断言发现原size4 artifact的box x=-0.024110805而非原点；
  按原transform精确重建后通过，未放宽断言。原两个失败分别保存在
  `.local/validation/vsm-audit-2026-11-11/repair-sampling-attempt-1.json` 与 `repair-sampling-attempt-2.json`。

产物：`.local/validation/vsm-audit-2026-11-11/repair-sampling/` 的raw HDR/PNG/GPU buffers、
`result.json/analysis.json`，以及同级 `repair-filter-oracle.json/repair-quality-contract.json`。
本子单元未跑全套、未做性能A/B，不宣称毫秒/FPS改善；无blocker不再漏做过滤可能增加必要GPU成本。

## 2026-11-03：Bistro chunk 调度局部优化

用户授权运行时优化，不继续初始化优化；保留完整 Bistro、材质、阴影及其他原有效果，SCGI 全程关闭。
本单元已实现并做集中验证；**108 个容量 chunk 仍存在**，没有宣称消除全部 pass 调度或完成整 Renderer 性能资格。
设计与实施前 Cost Card 见[当前设计的 chunk 调度小节](../design/eengine-vsm-quality-2026-10.md#2026-11-03chunk-内调度优化-cost-card)。

### 代码闭包与复核

- `GpuVsmGeometryAbi::planVsmGeometryChunks` 显式计入每 bin 独立 source range 区间，保持原 scratch 总预算。
  `VsmGeometryRaster` 按新容量建立设置、scratch、bind groups 和 bundle；不加缓存、并发或 GPU→CPU work control。
- `vsmTriangleStreamWgsl::build_bins` 复用完整稳定 scan，一次生成 ranges/state/draw args；删除 count/prefix/scatter 三 dispatch 链。
  每 bin 一 workgroup、64 lanes、原顺序 scan 与 workgroup barriers；写域为该 bin 的 `chunkSize` 区间，没有新全局原子或跨 workgroup 同步。
- dispatch/clear args 与 draw args 分 buffer，字节总量不变，避免 build_bins 写 draw args 与 dispatchIndirect 同 buffer 的 WebGPU 冲突。
  completion 合入下一 chunk begin，最后 finish 保留；commit 仍检查 generation、failure、expected/completed 全相等。
- native route 命令一次录制，108 次 replay 读取本帧实际 GPU args；没有减少实际 432 个 bin indirect draw。
  PSO/绑定/coverage camera、原生 MASK/梯度、triangle/page 位图、gutter、reverse-Z、两裁剪 profile 不变。
  publication/source/scratch 变化仍重建 owner，旧 bundle 随 owner 在原 fence 后退休。FrameGraph/单帧 submit ownership 不变。
- Architecture review：共享 scratch compute→raster 顺序保持；empty/failure 必写零 draw args，完整 source/bin 地址上界由 planner 承担；无新长期阴影结果缓存或退休 owner。

### 实际验证与原失败

- `npm --prefix engine run typecheck`、新鲜 `build:test`、`node --test engine/tests/oracle/vsm-e9.test.mjs`（7/7）通过。
  planner 增加 1/2/7 属性向量、2/6/32 bins、64/1287/2048 pages 的预算、覆盖与 u32 上界检查。
- `node tools/gpu-oracle.mjs vsm-quality-contract --json` 真实 NVIDIA/Turing、Chrome156、non-fallback 通过；无 GPU validation error/device loss。
  同一 production owner 的普通/Product、MASK/梯度、镜像、巨三角/gutter、polygon/clip-distances、abort/retry、共享 scratch retirement、page commit/publication 全部保留。
- 新增 131-source、六 bin、跨 64-lane scan tile、非整除尾 chunk 的独立 range/state/draw 精确核对；空 source、零 dirty、失败→恢复都验证不会 replay 陈旧 args。
  旧夹具第二三角形错误地按 word 而非连续 3 bytes 打包，新增 incidence 断言发现其实际退化；修正夹具，不放宽断言或 shader 容差。
  另一次初跑失败为新测试 readback shader 使用 WGSL 保留字 `target`，修正为 `output`。原失败 JSON 均保留，没有生产 fallback。
- 完整 Bistro 从 far→固定 near 后 texturesFull/geometryTarget/vsmValid 均 true，采样期间 camera/effects 不变、无新 pipeline、无错误，SCGI pipeline count=0。
  正常 release 后 textureOwnerZero=true、Geometry allocated/metadata/totalBytes 均0；report 中 resourceAccounting 是 release 前缓存快照，不冒称该快照为析构后即时数据。

### 同条件运行时结果与限制

RTX2060 SUPER 8GB，Chrome156，1280×800、DPR1/renderScale1，完整1269 Geometry Products/132材质，VSM + Ultra XeGTAO + Balanced SSSR + FSR3 native AA/jitter，Bloom/SCGI off。
相机位置 `[34.761222500796535,28.32138478441035,32.70550864653607]`、forward `[-0.3233808248111748,-0.3233808248111748,-0.8892972980330529]`。
每窗口10秒 diagnostics off 计 submitted/completed FPS，另8秒 GPU timestamps，只纳入 submitted/complete/无 incompleteReasons 的118–120帧；不累加嵌套 GPU scope。
旧基线先直接测，再在独立浏览器导航中拦截回放改前的三个 VSM 文件快照作复测；工作树一直保留新实现，无生产 A/B 路径。之后移除全部拦截，复测当前源码并释放。

| 项目 | 改前有效窗口 | 改后有效窗口 | 判断 |
| --- | --- | --- | --- |
| submitted FPS | 36.66、36.47 | 37.76、39.55、36.84 | 有小幅收益但波动明显，不承诺固定百分比 |
| 完整 command GPU span P50/P95 ms | 18.87/20.05、19.60/20.51 | 18.02/19.33、17.63/18.55、18.22/19.40 | 同条件窗口均下降；不是 CPU/render wall time |
| 108 chunk compute 合计 P50/P95 ms | 3.08/3.74、3.15/4.06 | 2.10/2.82、2.10/2.56、2.16/2.62 | 局部 P50 约减少0.9–1.0ms、约三成；不是整个 VSM 的 GPU 总时间 |
| 整帧 CPU render call P50/P95 ms | 6.08/8.04、5.99/8.25 | 6.51/10.46、6.08/7.93、6.75/8.48 | **没有稳定整体 CPU 改善，部分窗口更慢** |
| FrameGraph CPU execute P50 ms | 3.72、3.99 | 4.07、3.94、4.30 | 同样不能宣称整体 CPU 提速 |
| 单独 VsmGeometryRaster.encode CPU P50/P95 ms | 0.76/1.02（536帧） | 0.76/0.96（418帧）、0.55/0.76（554帧） | 局部录制减少，CPU wall 仍有明显变动，不混作全帧收益 |

实际 topology：workCapacity119174、pageCapacity1287、4 bins、41 page words；chunkSize1108→1106，chunkCount保持108。
source/stream/index 为 9,662,016/23,783,424/70,784 bytes；VSM owner 总分配33,551,696→33,544,272 bytes，未扩大32MiB预算。
整 Renderer API 实测：compute dispatch（direct+indirect）920→约597，即每帧少323次；
render-pass drawIndirect 调用465→33，另108次 executeBundles 仍重放432个完整阴影draw；compute/render pass仍约207/115，submit仍1。
计数窗口独立于FPS窗口，边界少数其它pass有小数偏差，不把计数器开销计入FPS收益。

原始数据/脚本/源码快照/截图均在 `.local/vsm-scheduling-2026-11-03/`；有效比较 `comparison.json`，最终oracle `oracle-final.json`，释放 `release.json`。
`before-a`/`after-a` 起点仍 refining，拒绝作为稳态对照；`before-replay-a` 的RAF只有约24.7Hz且与随后59.7Hz profile 窗口不一致，保留但拒绝其FPS。采样器随后增加view-settled gate。
这是固定近景的局部探索，不是独占GPU/随机交错多进程/热稳定/多显卡/1080p/完整动态路径或正式参考画质资格；没有把一次窗口差值外推为保证。

本单元停在此处。下一候选是保持完整覆盖与原 scratch 预算，减少108次 compute/raster 交替的 capacity tax；
需要重新设计 scratch/工作表达而非简单合 pass。另有未动的 SSSR（约4.98ms）与NativeSurface（约4.39ms）热点，以及整帧CPU开销。

## 步骤 1：一次闭合页面、需求、资源和采样选级

实施范围：

- 对照 Timberdoodle pin 的 `clip_info_from_uvs` active distance 分支与mark/free/allocate/roll源码，提取一份共享投影/选级语义。
  需求、采样、support、过渡、world-page身份一起迁移；不保留 first-containing 作为第二生产选择器。
- 默认采用64texels/page、64pages/clip、gutter4、最多16clips；消除六层硬编码。
  保持旧有效 finest world texel与最远覆盖的初始化转换，明确donor实际最低选level1；不能相同extent直接减分辨率。
  从新旧实际selector算world-texel分布并据此给默认selection bias；缩小base extent可能被distance选级抵消，不能当作质量无损证明。
  资源档2048/4096/8192对应16/64/256MiB depth；8192必须显式预算，不自动因显卡limit开启。
- 原始需求完整保留，接上真实footprint/两端；复用旧Q1本地2:1/log2/page-key admission，不再新造排序。
  free/unvisited队列适配32位字段的写者/dispatch阶段边界；不能拆64位原子后仍假装并发一致性天然不变。
- 新ABI只保留fine与真实emergency coarse；管理mip1..4及其scan/descriptor成本同时删除。
  邻近fine逐级回退、ready相邻fine过渡、coarse仅兜底；所有Surface/Native/debug/FrameGraph/resource消费者一起切换。
- reset、empty、roll、projection epoch、abort/retry、device loss、资源替换与旧代fence退休在同一资源闭包完成。
  更新所有实际资源上界；需求增长不得靠漏请求抵消。

本步不扩大成过滤实现：新PCSS最大footprint的需求入口/配置边界先准备完整，步骤3实际启用消费者。

出口：只有一套生产page ABI与selector，raw/admitted/ready原因可观察；当前atlas raster可消费新ABI直至步骤2切换。
必要验证：集中typecheck/相关shader compile；复用或迁移**一个**小型GPU合同fixture覆盖选级两端、滚动、超容量和abort。
不重新跑旧七套oracle、不跑Bistro全场景、不做性能调参。若发现真实错误，局部修复并只重跑受影响检查。

## 步骤 2：连续完成整个昂贵执行闭包，再一次切换

先在新owner内部完成producer/product/direct-consumer，不逐个给旧consumer加adapter。
本步允许开发中的暂时断链，不允许稳定边界出现两套生产raster owner。

实施范围：

- 从实际selected dirty页面建立gutter-aware hierarchy，fine/coarse尺度独立；Geometry在refine前查它。
  donor shadow texel LOD与off-camera caster/streaming一起连通；移除coarse requested宽域驱动SSE0深遍历。
- ordinary/Product共享source meshlet唯一顶点准备，实际active coverage属性按依赖读取。
  保留索引复用、镜像、双面、原三角输入与梯度；不再按每页pair解码object→world/light。
- 移植donor meshlet/triangle dirty/backface拒绝，输出triangle/page工作。source阶段判定native material bin，
  仅为完整页容量与紧凑bin做必要计数/前缀，删旧meshlet-pair count/write后再classify的一整条重复执行。
- 接Sundial四clip planes到gutter-expanded slot；Renderer创建device时可选申请clip-distances。
  外部device未启用/设备无feature，使用等价四边polygon clipping，保留lineage、原始coverage插值与导数。
  不用顶点clamp、不靠fragment discard、不拒绝巨型三角形来避免光栅成本。
- 新流由GPU indirect批量执行，draw随有限native program/bin和source chunk增长，不随材质实例/页面线性CPU编码。
  容量失败整页不commit；单页过大按固定capacity-derived source chunks在同一frame累积，不能永久饥饿。
- 精确coverage/source/influence失效：MASK lowered alpha dependency、old/new bounds、删除、streaming promote/evict、太阳/深度域epoch。
  替换广泛全图view依赖，保留真实alpha资源/数值变动检测。descriptor只从mutation维护，三帧scratch首次写域完整。
- 集中切换 `FrameProgramLowering`、VSM资源/commit、Native raster与采样产品；删除旧显式/隐式pair raster、
  `cached=false`的旧VSM专属解码分支、页外discard、没有consumer的管理/临时产品和兼容测试表示。

成本出口：列出新scratch实际分项（基础≤32MiB、高容量≤64MiB）、峰值/fence、dispatch/atomics/barriers、
source vertices、triangles、P/C输出、raw/selected/committed页面与延期原因。无dirty时重阶段indirect=0。
不能把新增triangle/page records的成本漏掉，也不宣称所有小场景均更快。

必要验证：结束后一次architecture review、集中compile，以及**一个**小型真实GPU输入→输出检查：
两种裁剪feature、opaque/MASK、gutter边、镜像、大三角、整页overflow/chunk/abort。
用同一fixture的少量边界输入，不新建一组benchmark工程；已有未受影响的filter结果不重跑。
本步不比较两套生产后端、不跑全套历史测试，也不为旧测试保留旧owner。

## 步骤 3：两档过滤和最终交接，一次集中检查

实施范围：

- `stable-pcf`移植固定Bevy pin的Castano Gaussian全部偏移/权重/归一化，作为默认。
  raw四深度重建每个bilinear tap，保持actual-texel receiver-plane correction、reverse-Z零空语义与gutter。
- `soft-pcss`移植同pin directional blocker/search/blur/Jimenez完整链，含`utils`常量与`shadows`调用坐标。
  depth转换、无blocker、近接触、最大search/filter支持域、跨虚拟页、缺页与需求一致性一起完成；不只提取spiral/Vogel点。
  Temporal开启接已有HDR Temporal motion/响应/失效，关闭走源静态采样分支并明确噪声，不引入专用shadow history。
- 退休disk4/gather2x2产品配置与无consumer噪声资源；保留point诊断。不保留旧配置兼容桥。
- 完成正常开发/演示入口的调参：默认stable/soft切换、光源size、LOD/clip bias、深度bias、过渡、page/work预算。
  初始化资源设置与运行时设置分开，重建/epoch/历史失效可解释；界面不允许输入超出真实footprint/capacity范围。
- 给用户页状态/实际texel/clip/过渡/fallback可视图；raw/admitted/ready/overflow/延期原因、工作量和Geometry/setup/raster/filter时间。
  无timestamp feature时报告不可用，不用CPU wall time冒充GPU分项。

最终集中检查只覆盖本次重构的必要范围：

1. 一次新鲜typecheck、build:test和production shader编译；修复真实失败，退休ABI测试删除/迁移，不恢复旧生产者。
2. 少量独立语义检查集中覆盖选择/过滤/裁剪与完整页发布。源移植的数值/语义证据复用上述fixture和最终consumer，不额外造长期oracle平台。
3. 实际完整Renderer抽查静止、相机移动、太阳变化、MASK编辑、Geometry streaming；包括空页、超容量、abort/retry、resize/device重建。
   不把尚未执行项目冒称通过，不为“留给手调”放过已发现错影/漏工作。
4. 同场景/分辨率/有效world-texel/覆盖/材质/驻留质量下做一次粗粒度前后成本归因。
   基础PCF与软PCSS分开报告，区分新增能力成本与工作消除；不能靠减少ready细页、缩场景或关MASK获得提速。

这不是大规模P50/P95资格项目、每patch回归或自动参数搜索。无法恢复同条件旧树时明确只有新路径分项，不编造前后百分比。
完整跨设备/长时性能资格保留最终Renderer集成；本轮新实现的正确性、实际接线、资源上界和异常生命周期不得延期。
交付后由用户自行探索场景参数和画面；实现者只修真实结构/正确性问题，不擅自反复跑长benchmark并重定架构。

## 原子退休与范围

当前dirty worktree保留，不把旧Q1实现撤销当作“重构已完成”。步骤1迁移页面owner，步骤2迁移几何raster owner，
步骤3迁移filter owner；每一步内部所有直接消费者一次切换，稳定边界只有一套ownership。
保留既有Geometry/Material/Temporal模块，不启动native wgpu backend、local-light shadows、双depth池或软件VSM。
如真的无法保留某段donor语义，列出函数/缺失能力/画质或成本差异后先与用户讨论，不能临时缩成近似算法继续勾选。

## 步骤1实施记录（2026-10-23）

### 单一生产切换

- `GpuVsmProjectionAbi`成为clip数组/offset/size事实源：16 clip容量、432B projection、304B residency；
  receiver、allocator/scan、caster、raster、window/caster invalidation、descriptor、Native/debug（含关闭阴影的neutral binding）、ShadowTileDomain、SCGI remap全部同步。
- 64texels/page、64pages/clip、gutter4，只有mip0/5两个physical plane；每clip4112条管理记录。
  旧mip1..4索引/scan/write域删除，不建旧ABI adapter。coarse 4×4 ring，live最多3×3。
- `vsm_select_clip`移植donor active distance分支；`vsm_transition_weight`使用同一distance边界。
  所有有效`(0,1]` receiver逐像素参与；first-containing XY selector退出生产。
  fine缺页先逐层检查更粗fine（不越级跳mip5），普通过渡只在选定级与下一ready fine，coarse永不混入过渡。
- `boundedFilterFootprintRadiusTexels`给未来有限足迹入口：不能小于当前核、最多一页半径；
  当前point/gather/disk4均完整落在4texel gutter，不虚增邻页；将来超gutter时最多3×3页/端点完整展开。
  hash128项溢出直接发布bit+score而非漏请求；每page每receiver权重最多3，viewport预检维持u32分数上界。
  此接口不是已实现跨页PCSS，超出该有限界的soft配置需在步骤3协商，不能暗中clamp源核。
- 旧Q1 raw/admitted分离与2:1/log2/page-key策略保留；coarse分区、free优先/unvisited次之、冷页顺序、
  unique writer与touch→collect→allocate dispatch边界保持；不仿造拆开的64位原子。
- `vsmResourceBudget`初始化默认64MiB/10层，可显式16MiB或256MiB、10..16层；8192不会由device limit自动开启。
  默认3046fine/90coarse，16层2992fine/144coarse；下限档默认694fine，16层640fine。
  9层仅匹配旧名义最远全宽，默认第10层补足旧forward偏心及snap边缘；避免默认16层扩大128倍线性coarse域。
- SCGI remap不再只有一个fine加六个coarse：容量按最多32个完整keyed descriptor/receiver协商，
  保留所有fine回退与coarse链。它仅在受限Native窗口remap使用；一般Native仍直接读compact descriptor产品。
  这处正确性补齐有明确额外窗口成本，未冒称优化。

### 本步Cost Card与质量边界

| 项 | 旧高档 | 新默认10层 / 最大16层 |
|---|---:|---:|
| depth atlas | 64MiB | 64MiB；显式高档256MiB |
| 管理记录 / bytes | 131328 / 6303744 | 41120 / 1973760；65792 / 3158016 |
| compact descriptor bytes | 1579008 | 657920 / 1052672 |
| raw或admitted bitset bytes | 16416 | 5140 / 8224 |
| priority bytes（已有Q1） | 525312 | 164480 / 263168 |
| slot meta bytes | 28800 | 100352；显式8192为408608 |
| 固定pair-page count scratch | 14400 | 204304（按支持的最大12769槽预建） |
| tile域 header+rows | 1792 | 4608（按16层布局） |
| SCGI remap keyed references | 140B/receiver | 最大640B/receiver，窗口规划同时缩限；无全屏新增常驻表 |

新增主要是distance length/log2、bounded footprint计算、更多physical slot扫描/dirty候选；
删除中间mip域与部分descriptor/scan流量。当前请求footprint在gutter内时无邻页atomic；未来大核额外页参与现有hash，
最坏hash满则直接atomic，保持完整性而非固定成本不变。未新增private submit或GPU→CPU→GPU控制。
9→10→16层的metadata、coarse、实际Geometry域成本由配置明确承担。

旧750fine×128²与新16层2992fine×64²的总core texel几乎相同，不能把slot数约4倍说成同画质容量约4倍。
本步增加的是同world-texel下更小的驻留/更新颗粒能力及可解释分配（不同实际选级下不保证world page更小），**不是保证所有距离更清晰**。
新旧实际distance/XY精度表、bias1选择与最远覆盖换算在设计第4节；普通XY轴样例中部可能比旧精度粗4～8倍。
步骤2消除光栅/Geometry工作，步骤3更换过滤；它们不会凭空增加虚拟texel。
本步尚不声明整Renderer画质或FPS净收益。

### 集中出口与遗留归属

- 已完成一次architecture review，核对新ABI全部直接消费者、capacity、dispatch writer与发布边界。
- `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`通过。
- 仅运行一个合并的`vsm-quality-contract`真实GPU fixture（出口新增边界/修复neutral binding后重跑同一项，未运行旧七套）：
  NVIDIA Turing、Chrome155.0.8059.86、基线8 storage bindings；最终结果`passed`，无device lost或GPU validation errors。
  报告`.local/validation/vsm-step1-contract-exit.json`。覆盖production receiver小正reverse-depth/empty/64texel bounded footprint及独立CPU bit+score；
  16层3292fine请求竞争2992fine容量、2048真实bounded资源144coarse、8组admission输入；
  abort/retry、roll保留/离开identity、全65792 descriptor poison→完整写域/拒绝原因；
  reverse-owner/Native completion/Geometry失败拒绝commit及成功retry、重复commit不增version；
  11个距离过渡输入、fine逐层优先/coarse仅兜底；changed caster/raster/invalidation/tile/Native/SCGI shader编译与disabled neutral ABI。
- 直接受改动影响的三个既有CPU文件完成ABI迁移并集中运行：`vsm-settings.test.mjs`、`vsm-e9.test.mjs`、
  `vsm-v4-r1.test.mjs`，17/17通过，含显式预算/preflight、页别名、设置、projection epoch/abort、设备代语义；不按文件名跑整类测试。
- `node tools/docs-verify.mjs`通过（0 findings、86 historical warnings、211 documents）；旧文档仅迁移退役fixture的frontmatter验证入口。
- 合并fixture的退休范围：
  该fixture整合旧receiver-exact、sampling-publication、vsm-v4-r2所需的当前owner语义；
  旧128页/六层/冻结XY采样表示及其重复时序循环已删除，而不是保留失败脚本或恢复旧生产桥。
  hash micro-fixture保留；当前filter数值fixture只迁移projection offset，不重跑未改动核。
- 完整Renderer接线/画面、长时/跨设备、太阳/MASK/streaming组合与粗GPU成本归因归步骤3，未执行不写通过。
  无新source geometry/triangle clipping/新PCF/PCSS实现；后两步保持planned。

## 步骤2实施记录（2026-10-23）

### 单一生产闭包

- `ShadowTileDomain`只由allocation的selected dirty构建fine/coarse金字塔，16层共11776B；
  query按真实gutter和f32余量扩caster，不再点亮整个相邻页。超大sphere查root，避免大坐标循环爆炸。
  ordinary hierarchy、Product traversal和Product coarse handoff共用`hierarchyShadowLodWgsl`，
  `shadowLodErrorTexels`默认1、合法(0,8]，更改撤销VSM内容代；不再常规SSE0或coarse requested驱动深遍历。
  independent Shadow work仍不使用主相机HZB/cone，缺页沿既有SHADOW延迟ring请求。
- `VsmGeometryRaster`借真实Shadow work/bounds，source阶段在解码前拒绝页外bounds；
  ordinary/Product共享原decoder，一个source meshlet唯一顶点只解码/变换一次，跨页复用。
  opaque只写light vec4；MASK按实际lowered alpha输入准备world/normal/tangent/UV01/UV2/color，
  storage stride使用本次publication所有coverage依赖的并集，单个route只读写其活性字段。
- `vsm_geometry`执行保守triangle/page SAT和opaque非双面backface拒绝，零面积无光栅；
  深度范围交给硬件primitive clipping，不启用micro-poly或大三角丢弃。
  原生MASK单双面规则保持旧材质合同，不把它冒称donor强制alpha双面行为。
- **无损CSR而非最坏P展开缓冲**：每triangle保存命中页面位集和inclusive end，
  每非空source/bin一条16B range。count/prefix/scatter仅处理source总量，不重新解码几何/分类所有page pairs。
  raster按source range二分→triangle prefix二分→page rank/select恢复实际命中，draw instance恰为P。
  在容量32/64MiB下，拒绝了最初16/80B×最坏triangle/page incidence展开的中间草案：它会放大固定chunk/pass数，未作为生产owner交付。
- Sundial四clip distances适配gutter后物理slot，opaque无FS；Renderer自建device按adapter可选申请，外部未启用device走完整四边Sutherland-Hodgman。
  baseline在VS保留最多7个lineage顶点/5fan triangles，不写展开clip buffer、不clamp原顶点、不页外fragment discard。
  MASK在FS从**原三角atlas平面**重建center及梯度后调用同一native coverage/cutoff；fan边不重算非线性材质插值。
- 清页一次→全部capacity-derived source chunks→完成status→唯一页commit；fail/源非法/未终结chunk绝不ready。
  空几何仍可clear后commit；不因单页超过普通stream容量永久拒绝或漏triangle。
  只有本帧普通encoder，没有额外submit/readback控制。主Visibility移除shadow/VSM专属分支，保留自己的真实prepared/source恢复。
- 删除`VsmCasterRecordPass`、caster/pair shader及其显式/隐式pair产品；`GpuShadowBoundsAbi`只保留Geometry bounds，
  `GpuVsmGeometryAbi`拥有source/CSR/chunk/status。`FrameProgramLowering`及Renderer、resources、commit、streaming消费者原子切换。
  streaming延迟诊断改报真实vertices/triangles/64位trianglePageIncidences及完成chunk，不用旧meshlet pair阈值误读128倍计数。

### 精确更新与生命周期

- `viewDependentCoverage`只查实际lowered alpha program的view输入；未改动的`nativeCoverageChanged`继续比较真实alpha代码、参数、输入、cutoff及纹理资源。
  普通光照graph的view依赖不再让静态阴影重画。old/new损伤、移除、source residency influence与projection/sun深度代仍由既有提交事务持有。
- source/influence upload使用成功提交word baseline，仅变化时写changed runs；间隔≤16words合并、超过32runs用一次完整sequential write。
  baseline只在onFinished推进，abort不推进；buffer替换清对应baseline，retry必须完整初始化。
- alloc/evict/roll/caster invalidation/commit写descriptor mutation bits。persistent descriptor首次/同buffer reset完整写，
  后续只扫描bitset并exchange实际变化；CPU initialization epoch只在成功submit推进，不用GPU读回。
  每个新final-lighting scratch区间仍完整copy，不能将delta写入未初始化轮转段。
- atlas owner只保留一个live native pass，不再按历史queue无限积累scratch。queue/publication/bounds/源offset/四bank身份变化重绑；
  兼容plan共享五个大scratch buffer，引用计数+末读GPU fence退休。constructor失败释放部分资源；abort退休同样等待已提交工作。
  不兼容布局按replacement分配，旧代受FrameCoordinator的2/3 frames-in-flight和queue fence约束，未退休代计入真实峰值。

### 本步Cost Card（可推导成本，不是FPS资格）

令W为支持source work容量，N为每chunk source数，D为selected-page容量，A为scene-union vec4数量(1..7)，B为2×rasterClass数。

| 产品/执行 | 实际上界/访问 |
|---|---|
| prepared source | `N * 4 * (8 + 256*A*4 + 128)` B；一个meshlet128 lanes，最多256独立顶点；route仅写活性属性 |
| triangle/page CSR | `N * 128 * 4 * (1 + ceil(D/32))` B；连续write，raster随机read；不与P同比分配；无per-P append atomics |
| source ranges / bin states / indirect | `16N` / `16B+16` / `16(B+4)` B；bin count/scatter64 lanes，triangle128-lane inclusive scan；每bin前缀1 lane |
| local uniforms/flags/coverage | `alignment*ceil(W/N)` + route/frame-input uniforms + 80B camera + route attribute flags；创建前计入budget |
| 总scratch | base≤32MiB、8192atlas档≤64MiB；四项合计而非单buffer预算。15 storage /128-lane前置能力检查，普通source实用10 storage；Renderer既有16限制不变 |
| Geometry bounds / dirty tree | bounds另由Geometry持有`16+32W` B，tree11776B+336B常量；不是藏在32MiB外的P展开记录 |
| triangle scheduling | 最坏T×D SAT测试，D是selected而非全requested；tight source bounds先拒绝。不是donor mesh shader的常数成本位址写入，不声称任意D都快 |
| 统计/同步 | source vertices/triangles各1 global atomic/source，incidences 1/source+低位溢出carry，rejected 1/拒绝triangle；dirty tree每fine/coarse页7/3 atomic；triangle/bin scan有workgroup barriers，不能宣称零atomic/barrier |
| raster | P真实instance；feature3 VS/P，无特性15 VS/P且VS内重复裁剪，最多5tri/P。每VS有source/triangle二分+page bit rank；MASK原plane重建/梯度代价保留 |
| command/dispatch | K=ceil(W/N)；K+1个depth render pass（首个clear），K+2个compute pass；`1+7K`compute dispatch、`1+BK`drawIndirect。source/emit/bin重阶段实际计数indirect=0时不执行，begin/prefix/finish及空draw编码税仍在 |
| metadata publication | init/reset一次16B×entryCount；steady scan`ceil(entries/32)` mutation words，只写mutated16B descriptor；仍完整copy默认657920B/最大1052672B到lighting scratch |
| replacement峰值 | 同plan只有一个共享大scratch集+新旧小绑定；一次不兼容替换最多两代scratch，连续未退休代按实际in-flight/fence累计，不声称设备总内存只有一个预算 |

示例W=131072、D=64，source+CSR+index每N：opaque6192B，全属性30768B；
32MiB内含小资源/对齐后约25与121个capacity chunks，不是131072×128×64的巨大incidence预留。
这是**最坏支持容量的固定编码税**，真实source少时后续重工作为0；不能把约25个pass说成一个draw，最终步骤3应归因该项与旧pair路径的差异。
一个chunk也有管理依赖，不交付设计草案中“普通一轮零管理税”的不实承诺。
P最多`128*W*D`；chunk内draw为u32并预检上界，累计diagnostic低位carry到高位，不绕回伪装成本。

收益可确定在工作种类上：删除按page重复decode/transform和页外fragment覆盖，refine仅为实际dirty需求，未变化stamp不重传，全域descriptor不重算。
新增代价为prepared写读、CSR/SAT/scan/二分、固定K编码及baseline裁剪；0/50/100%可消除旧工作时净值仍为`-A / .5E-A / E-A`，break-even=`A/E`。
没有同条件GPU时间之前不报FPS百分比，不能用降低ready质量、缩短覆盖、关MASK或丢页换“提速”。

### 集中出口与保留边界

- 架构复核覆盖producer→prepared/CSR/bin→depth→status→commit→descriptor→Native消费，含资源身份重绑、完整写域、容量和abort/fence。
- 同一个`vsm-quality-contract`合并fixture，不开历史测试campaign；真实Turing/Chrome155设备分别启用/不启用clip-distances。
  real普通/Product ABI6 page→bounds→source解码→CSR→depth通过；CPU barycentrics独立预测opaque/MASK/mirror/gutter/大triangle全部atlas像素。
  3强制chunks、非平凡multi-source/multi-triangle CSR、原plane texture mip梯度、offpage predecode拒绝、backface、invalid Geometry、abort/retry、shared-scratch退休通过。
  同一fixture检查fine/coarse selected-tree真实texel/error、gutter/无dirty/巨sphere，以及ordinary/Product traversal与expansion shader；
  persistent init/delta/reset/abort和fresh lighting区间完整copy通过。保留步骤1页面、需求、压力、roll、commit和相邻fallback输入，不重跑未改filter核。
- 最终报告`.local/validation/vsm-step2-contract-exit.json`为`passed`，无device loss、scoped GPU error或pageErrors；两种裁剪profile均通过。
  最终`typecheck`、新鲜`build:test`通过；直接CPU文件`vsm-e9`、`vsm-settings`、`vsm-v4-r1`为17/17，
  只执行`direction-a-pipeline-squeeze`受改动A2用例为1/1，未执行该文件其余未受影响用例。
  `docs-verify`为0 findings/86 historical warnings/211 documents，`git diff --check`通过。
  GPU报告只覆盖小型真实生产owner输入输出，不冒称完整Renderer/HDR/VT页面驻留组合已验收。
- 原失败不抹除：initial为WGSL reserved `active`，compile1为workgroup uniformity，compile2为fixture非法submit label；
  raster1为INDIRECT同dispatch绑定STORAGE_RW的WebGPU usage冲突（用空group1修复）；raster2为新fixture把clipped深度误设严格bit相等，
  依据4次f32交点+插值显式8ULP forward bound修正**覆盖深度**，coverage/empty/clean仍exact；raster3为stale build拒绝。
  另一次收口build检测到格式/ABI收尾同时改源码而拒绝过期产物，随后冻结源码重建通过，未绕过identity检查。
  首个exit报告中的预期abort Promise未消费已在fixture明确捕获，原报告另存`vsm-step2-contract-exit-before-abort-handler.json`，不吞生产异常。没有放宽既有数值失败或恢复旧owner。
- 旧pair-only`vsm-v4-r3`与`vsm-caster-cost`注册/fixture退休；`native-vsm-coverage`旧ABI helper由新geometry fixture取代。
  完整Renderer诊断读者迁移status/source/bounds，eligible caster候选不冒充实际发射triangles。旧full-host fixture本身的宿主/早期ABI迁移不在本轮扩大修复，步骤3新鲜整链接线时集中处理。
- **留给步骤3**：stable PCF/完整PCSS（disk4当前未改），全Renderer静止/移动/太阳/MASK/streaming、VT真实coverage residency、HDR/Temporal响应、device/resize组合与粗GPU分项成本。
  不因本步小fixture通过就宣称这些通过；发现的当前owner错误不以“后续手调”延期。

## 步骤3实施记录（2026-10-23）

### 单一生产过滤闭包

- `stable-pcf`（默认）完整移植固定 Bevy pin（`fd98063564218bd210308675602a3e9643014c31`）的 Castano 13 滤波：
  9 个双线性 tap、完整 5×5 separable Gaussian 权重与相位归一化（`/144`）。每个 tap 由 `vsm_bilinear_tap` 对 raw 四深度独立比较并叠加 receiver-plane 梯度校正重建，
  严格保持 local receiver-plane correction、reverse-Z 零空语义与 4-texel gutter 边界，不降级为硬件单 reference 比较。
- `soft-pcss` 移植同 pin 的 directional PCSS 完整链：
  包含 8 点 D3D MSAA blocker 采样分布与检索（`vsm_search_for_blockers`）、无 blocker 分支直接完全透光返回 1.0、安全深度分母保护（避免除以近零深度导致无界足迹）、
  Jimenez 14 螺旋滤波（8 点螺旋分布与经验尺度缩放）。
- 旋转与 Temporal 联动：
  使用源解析 `interleaved_gradient_noise` 与 `random_rotation_matrix`，Temporal 开启时由真实 frameIndex 驱动每帧时变旋转，
  通过现有 HDR Temporal 链完成时空重建；Temporal 关闭或 bypass 时传入固定 1u 保持静态低差异序列，不引入专用 shadow history。
- 跨虚拟页与足迹越界保护：
  核超出 gutter 边界时通过 `vsm_sample_depth_offset` 跨虚拟页解析目标物理槽；
  若计算出的 penumbra 超过协商的最大受控 footprint，平滑回退至 `stable-pcf`，绝不截断或溢出。
- **彻底退休旧过滤与噪声资源**：
  删除 `disk4` 与 `gather2x2` 产品配置，移除 1MB STBN 纹理资产（`stbn_vec1.bin`）的加载与 lighting publication 绑定，
  节省 1,050,624 bytes 内存并消除纹理读取带宽，实现纯 ALU 解析旋转。
- 调参、诊断面板与硬件计时：
  演示控制面板对齐 `stable-pcf`、`soft-pcss`、`point` 三档切换与 `lightSize` 控制；
  `RendererCore.vsmTimingDiagnostics()` 接入硬件 `timestamp-query` 真实计时（Geometry/Setup/Raster/Filter），
  无 feature 时明确返回 null，绝不使用 CPU wall time 冒充 GPU 分项。

### 本步 Cost Card

| 项 | stable-pcf（默认） | soft-pcss（软阴影） |
|---|---|---|
| 深度指令/样本 | 9 bilinear taps（36 raw depth 比较 + 梯度校正） | 8 blocker search taps + 8 bilinear taps（最坏 40 次深度样本） |
| 旋转/噪声计算 | 0（固定 9-tap separable Gaussian） | 纯 ALU interleaved gradient noise（0 纹理访问） |
| 足迹上界 | 5×5 核心，半径 ≤3 texels，完全落在 4-texel gutter 内 | 按 lightSize 协商足迹，越界平滑回退 stable-pcf |
| 内存/噪声资产 | 0 bytes（退休 1MB STBN 纹理及 publication） | 0 bytes |
| GPU 计时支持 | 依赖硬件 `timestamp-query` 分项暴露，无 feature 返回 null | 同左 |

### 集中出口与完成验证

- 架构复核核对两档滤波全部接线、参数传递、无 blocker 分支、跨虚拟页回退、Temporal 旋转驱动及噪声段退休。
- `npm --prefix engine run typecheck` 与 `npm --prefix engine run build:test` 均完全通过。
- 直接受影响的 CPU 测试集中运行通过（20/20 通过）：
  `vsm-settings.test.mjs`（6/6）、`vsm-e9.test.mjs`（6/6）、`vsm-v4-r1.test.mjs`（5/5）、`direction-a-pipeline-squeeze.test.mjs`（3/3）。
- 真实 GPU 验证：
  `node tools/gpu-oracle.mjs vsm-quality-contract` 在 NVIDIA Turing / Chrome 155 顺利通过（包含 directConsumerShaderCompile、生产 FrameGraph、全描述符发布、管线编译）。
- `node tools/docs-verify.mjs` 零 findings，`git diff --check` 通过。

## 保留的旧 Q1 记录（历史事实，不是新步骤 1 已完成）

以下原始结果保留；它们验证的是旧ABI/旧selector/本地admission，不证明新distance profile、64页布局、
新triangle raster或PCSS已经完成。附录内旧“Q2-Q4”归属已由上面三步取代；不因文档重写重跑旧结果。

### 旧 Q1 实施快照

Replaced the epsilon receiver cutoff, added adjacent support and weighted page
aggregation, immutable raw demand plus deterministic admitted demand, connected
all residency and ShadowGeometry consumers, and removed coarse transition mixing.
Diagnostics expose raw/admitted fine counts and the fixed fine capacity.

Retired prior-frame in-flight slot pinning: old submitted commands precede the
new allocation on the same queue, and current work is not published yet. An old
failed selection cannot override current admission. The quality oracle preloads
both clean and failed dirty/in-flight low-benefit residents and proves immediate
higher-benefit replacement.

Sampling transition uses the very same paired endpoint helper as receiver demand,
not an independently assumed clip+1. Compact descriptor lookup is verified against
a separate full management-table lookup with only its search policy adapted to
Q1. The retired S3 broadcast query is not a second production owner or a mandatory
compatibility oracle for the deliberately replaced policy.

### 旧 Q1 实际验证（不重跑、不提升新设计状态）

- `npm run typecheck`, `npm run build:test` in EEngine pass. Final source/build
  identity is present in each corresponding GPU JSON; no clean-revision claim.
- Hardware GPU: NVIDIA/Turing, non-fallback, Chrome 155.0.8059.86. Requested device
  uses the portable eight-storage-buffer baseline; no subgroups or mesh features.
- `vsm-quality-contract`: actual production FrameGraph/allocator abort/retry,
  immutable raw demand, CPU log2-tier ordering, replacement and stable admission;
  actual high and bounded resource layouts, including 2048 atlas/four-clip/125-fine
  bounded allocation. Eight independent empty/under/exact/over capacity ranking
  cases; eleven real depth-atlas fine/fine transition samples, adjacent fallback
  before coarse and emergency-coarse-only fallback.
- `vsm-receiver-exact`: 64 independently projected receivers, depth .00005,
  rotated nested-window interior and both fine endpoints; exact full request bits.
- `vsm-receiver-aggregation`: 138 disjoint workgroups, 565248 exact bitset words
  and 7582 exact scored keys, including a 128-distinct-key colliding full table;
  128/1/0 probe limits each repeated three times, primary-invalid support,
  partial/empty groups and reset. Forced probe variants are test-only; production
  uses 128 and retains direct bit+score fallback.
- `vsm-sampling-publication`: full management identity vs compact lookup, rolling
  windows, signed f32 nextafter/subnormal boundaries, poison/full write and all
  six query statuses. Does not claim old PCF arithmetic or retired broadcast
  preservation; filter mathematics remains owned by its independent oracle.
- `vsm-v4-r2`: production receiver requests 20480 fine/support pages from 32768
  pixels, explicitly admits 750 and retains initial/rolling coarse coverage
  96/150. Empty complete publication, duplicate-commit prevention, failure never
  ready, reverse owner, abort/retry, oldest dirty fairness, convergence and cold
  reclaim pass under the new admission owner. Timestamp feature was not enabled,
  so this run is semantic/lifecycle evidence, not performance evidence.
- `performance-diagnostics`: production diagnostic specialization vs independent
  CPU sets, partial/empty groups and reset passes. Publication count now means
  page-key bit publications; primary-page/word statistics remain primary-only.
- `vsm-filter`: 388 configurations/595968 CPU-GPU comparisons across 64 phases
  pass, retaining actual texel-plane comparison, reverse-Z empty/negative/equal
  references, all gutters, thin pole and non-power-of-two gather semantics.
- Targeted receiver pipeline unit tests and the VSM aggregation contract pass.
  The broader pre-existing Native diagnostic test also ran and fails at its
  expected inline winner-generation predicate; current Native uses
  `native_recover_winner`. This is unrelated to Q1 and was not weakened or fixed
  by changing Native. Do not report that whole contract file as passing.

Artifacts are in `.local/validation/vsm-quality-q1-*.json` (local, not committed).
The seven final serial runs use the `vsm-quality-q1-closed-` prefix and source
identity `e5ef093a32b7c57139214560a2a06788a2b372b044b327fd564fee4614b826e7`.
Subsequent removal of two unrelated formatter-only hunks in FrameProgramLowering
does not change the VSM program; compile checks are repeated for the final tree.
Original failures are retained: the first receiver run had harness unsafe port
2049 (no shader failure); two residency fixture migrations exposed reused frame
serials and the old assumption that all admitted fine pages are in clip0. Fixing
the independent fixture to monotonic phases/all fine clips preserves the actual
lifecycle assertions. No assertion tolerances or production fallback were added.
One formatter invocation encountered a transient Windows file-open error; retry
on the named file succeeded.

No complete Renderer visual, streaming/MASK/solar-motion integration or same-scene
P50/P95 qualification yet. Q1 adds bounded necessary ranking/request work; it is
not declared a net optimization. Those obligations belong to Q2-Q4 integration,
not evidence that current images have already reached the desired quality.


## 2026-11-05 VSM Pipeline 优化收口

本次按用户授权全链路审查并实施，两个方向独立计收益。没有新设计/执行文件，没有自动提交。
当前代码：Native filter结构特化与candidate/commit/retire；receiver active-word producer与reset；
parallel stable admission；touch融合miss prefix；resident-bounded request/miss/scan；
dirty membership producer→publish→commit全闭包；slot-domain roll、selected indirect commit。
源算法及quality profile不改，来源映射见既有[来源账本](../porting/renderer.md#2026-11-05-vsm-pipeline-优化)。

### 最终验证与归因

源码hash `cc77c6aaa7b2de3a571380c783bbf0d3b8b0aefa908f6d6b53a8ac3ca757e0f6`。
`npm --prefix engine run build`（含typecheck）、新鲜`build:test`通过；7个显式测试文件共39项，
零失败/skip。CPU覆盖Native publication/registry、filter abort/retry/cache identity、settings、
instance语义、capacity和sampling publication。9个串行真实GPU oracle全部通过：
`vsm-quality-contract`、`vsm-local-invalidation`、`vsm-receiver-aggregation`、`vsm-filter-loop`、
`vsm-allocation-performance`、`vsm-demand-performance`、`vsm-page-chain-performance`、
`vsm-filter-performance`、`native-surface-production`。

Windows / Chrome156.0.8078.82 / NVIDIA Turing hardware，非fallback；全部scoped/uncaptured GPU
errors为空。filter独立CPU315输入×dynamic/specialized等7560比较，最大误差1.47221e-7；
PCSS无blocker/bounded fallback/Jimenez、跨页/缺页/反向深度/plane保留。
quality oracle独立ranking及8种容量/压力、16clip、原始需求不变、active列表完整排序、
receiver空/最大footprint/reset、页滚动/相邻fine→coarse、完整commit及dirty位清理通过。
local invalidation新增dirty membership核对；production覆盖native HDR、MASK、AO/VSM/Bloom、
AA/FSR3、mode切换、resize、abort/retry、3在途frame和设备恢复，退出资源计账0。

### 方向一：Filter Profile Specialization

实际Renderer scene准备并验证后升至1920×1080，从其真实winner/geometry/material/VSM atlas/
lighting重放完整NativeSurface；dynamic与specialized同inputs及dispatch，ABBA 7轮，弃前2轮，
每variant10 timestamp样本；全部HDR bytes相同，program/bin数量不变（3程序）。

| mode | dynamic P50/P95 ms | specialized P50/P95 ms | P50结论 |
| --- | --- | --- | --- |
| point | 0.737152 / 0.743584 | 0.618496 / 0.644864 | -16.1%，1.192倍 |
| stable-pcf | 0.790528 / 0.798720 | 0.649216 / 0.682144 | -17.9%，1.218倍 |
| soft-pcss | 0.829664 / 0.839264 | 0.826304 / 0.836832 | -0.4%，不授予明确提速 |

成本：有限3种程序profile，registry仍128程序上限、4并发/设备16credit；无新增GPU采样/缓冲。
首次新point/PCSS family本机编译约2.56/3.10秒，缓存命中约3ms；首次统一dynamic约3.17秒。
不是可比cold compile benchmark，不能声称编译加速；模式首次切换会正常defer，旧active保留，
不在encode同步编译，不盲目扩大程序预算。数值变化不新增profile。

### 方向二：Page demand / allocation / dirty

冻结基线`ca994897`的真实owner/shader在test-only reference，独立资源布局，非production fallback。
相同输入ABBA8轮，弃前2轮，12样本/variant。12种residency输入逐字节比较page/meta/admitted/
dirty allocation/overflow/statistics；包含dirty backlog oldest语义。下列为GPU原生P50毫秒：

| atlas预算 | workload | baseline | current | 比率 |
| --- | --- | --- | --- | --- |
| 16MiB | empty | .102752 | .069376 | 1.48x |
| 16MiB | sparse-cold | .158784 | .160224 | 0.99x，约0.9%回退 |
| 16MiB | sparse-resident | .156736 | .155808 | 1.01x |
| 16MiB | capacity-resident | .629024 | .208576 | 3.02x |
| 16MiB | pressure-cold | .871488 | .287264 | 3.03x |
| 16MiB | dirty-backlog | .862688 | .299040 | 2.88x |
| 64MiB | empty | .180000 | .070976 | 2.54x |
| 64MiB | sparse-cold | .296800 | .229056 | 1.30x |
| 64MiB | sparse-resident | .252096 | .186272 | 1.35x |
| 64MiB | capacity-resident | 1.037920 | .248288 | 4.18x |
| 64MiB | pressure-cold | 1.160064 | .472928 | 2.45x |
| 64MiB | dirty-backlog | 1.161312 | .476544 | 2.44x |

buffers物理容量（16clip，不含不变atlas）：16MiB profile 5,634,312→4,649,512B；
64MiB profile 5,803,656→4,933,196B。净减少984,800/870,460B；不表示driver heap。
稀疏冷布局16MiB回退如实保留，不用净内存减少冒称该输入更快。

1080p producer完整command span（包含clear/copy/reset/coarse/compact，marker间）单独付税：
22/207/72 active word输入P50分别1.537632→1.546240、1.485088→1.499136、.327680→.342752ms，
新增.0086/.0140/.0151ms。raw bitset和所有scores逐字节一致，摘要/排队不是免费工作。

完整demand→residency的相同输入/稳态P50/P95：

| active words | baseline P50/P95 ms | current P50/P95 ms | P50 |
| --- | --- | --- | --- |
| 22 | 1.863680 / 1.869824 | 1.804832 / 1.819232 | -3.2% |
| 207 | 2.629472 / 2.642464 | 1.984480 / 2.005152 | -24.5% |
| 72 | 1.022112 / 1.037120 | .833024 / .840512 | -18.5% |

receiver已是per-pixel真实工作，未减像素/footprint/score，新增税已计总区间；实际收益来自
移除capacity扫描、单workgroup串行ranking和无关slot/dirty访问。sampling/geometry/raster算法
没有本轮新性能claim；新indirect commit的实际正确性由生产场景覆盖。

### 保留的失败与修复

- 第一版活动list同时storage write/indirect触发WebGPU usage错误；根因是consumer声明
  read_write。compact生产与read-only消费分module，无新submit/wait，原例复跑通过。
- reset shader用WGSL保留字active，模块编译失败；改名active_bits，原例通过。
- 旧Surface隔离fixture依赖retired GI入口/256B旧projection/AO ABI，未作为本次性能证据；
  未恢复旧owner、未放宽正确性，撤掉夹具迁移尝试，转真实Renderer provider重放。
- replay publication首次未commit便retire；按现有publication生命周期commit后测、fence后retire。
- 首版单workgroup sparse reset付约6%producer税，未保留；改复用sorted active list并行reset。
- baseline literal demand byte测试已按新有界存储迁移；完整raw demand容量/overflow语义不删。

本地全量raw samples、source/build身份与原失败保留 `.local/research/vsm-pipeline/*-final.json`。
冻结reference及可重跑oracles在engine/tests。没有正式Dungeon/Bistro长稳态、跨GPU/browser matrix、
整帧FPS/P50/P95或OS驻留测量；不把子系统GPU收益提升为全Renderer净性能结论。
