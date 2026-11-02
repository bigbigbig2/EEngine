---
id: eengine-scgi-reconstruction-execution-2026-10
state: current
verifies:
  files:
    - docs/design/eengine-scgi-reconstruction-2026-10.md
    - docs/reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md
    - docs/porting/renderer.md
    - validation/labs/sponza
    - examples/integrated/sponza
    - engine/src/render/gi
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/gpu/GPUBufferAllocator.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/gpu/GeometryQueryInstanceSnapshot.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/render/ViewOutputPass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/lighting
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/shaders/scgi_anchor.ts
    - engine/src/shaders/scgi_cache.ts
    - engine/src/shaders/scgi_estimator.ts
    - engine/src/shaders/scgi_influence.ts
    - engine/src/shaders/scgi_filter.ts
    - engine/src/shaders/scgi_native.ts
    - engine/src/shaders/scgi_occlusion.ts
    - engine/src/shaders/scgi_gather.ts
    - engine/src/shaders/scgi_gather_source.ts
    - engine/src/shaders/scgi_query_scene.ts
    - examples/modules/scgi-cornell-box
    - validation/labs/scgi-cornell
---

# SCGI 重构执行计划

## R14 连续授权范围（2026-11-02，实施中）

用户连续授权真值/观测→冻结候选裁决→完整缓存闭包原子切换→原场景定档。对应[设计R14](../design/eengine-scgi-reconstruction-2026-10.md#2026-11-02-用户授权r14-真值候选裁决与预算化表面缓存)，允许公开质量取舍，非必须无损。各阶段结果在完成后记录，不以本授权或旧R13通过声明关闭；GPU工作串行，不使用子agent，不修改主视图点光阴影。

## 1. 范围、节奏与状态

唯一详细设计为[SCGI重构设计](../design/eengine-scgi-reconstruction-2026-10.md)，依据为[当前源码对照/诊断](../reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md)。2026-10-31用户追加授权：先提交已有示例/诊断/文档，再按本文档分阶段实施重构。R4/R5按完整单元已完成局部闭包，实际证据见§9/§10；R6局部闭包已完成，结果见§11；R7执行/整链检查已完成，结果及未满足的最终画质/性能目标见§12，不把局部提速或有限数值参考冒称AAA/源Compute资格。

本计划替代原SCGI设计/执行作为未来施工依据；原SCGI-1～10、R1/R2/R3结果和失败保留在历史文件，不追认为修复，不重新开几十个旧单元。新的R4～R7按完整产品/ownership切换组织，不按文件、类、shader或测试拆成小步骤。

| 单元 | 实际交付边界 | 体量/依赖 | 状态 |
|---|---|---|---|
| SCGI-R4 | 世界cache/事务/需求/代表刷新替换及全部世界consumer原子切换 | 大；跨Runtime、cache、seed、estimator/filter与Gather世界读取 | 已完成（局部闭包，整链资格归R7） |
| SCGI-R5 | source-derived采样、A0/A1/A2、更新profile与能量消费闭合 | 中大；依赖R4，含同raw流独立对照和Native能量语义 | 已完成（数值/能量闭包，画质资格归R7） |
| SCGI-R6 | 紧凑receiver/field/history、源重建行为、Native全部route与资源生命周期切换 | 大；依赖R4/R5，跨产品ABI、FrameProgram、目录、seed/Gather/debug | 已完成（紧凑产品/Native闭包，完整画质/性能资格归R7） |
| SCGI-R7 | Gather完整执行重构、原场景整链检查与模块收口 | 大；依赖R6，含残差能力、组合生命周期、资源峰值与质量/成本 | 已完成（执行/整链检查；正式质量与源性能不作达标声明） |
| SCGI-R8 | 用户画质反馈的需求分布、空间历史、field/Native边界支持闭包 | 中大；依赖R7后诊断，保原预算/安全与全部消费者 | 已完成（原场景逐帧画质回归；全场物理质量不冒称达标） |
| SCGI-R9 | 连续运动多视图诊断、确定性场重建、健康代表保留与稀疏世界seed | 中大；保原transport预算/精确身份/全部consumer | 已完成（本地实施闭包；剩余多跳收敛/粗场偏差不宣称达标） |
| SCGI-R10 | 远近观察关注点/真实camera分离，A1输出去块斑与zoom闭包 | 中；保世界有限容量与安全、增加必要真实工作 | 已完成（局部画质/完整消费者检查；不宣称全场truth或净提速） |

R4/R6是较大的原子架构切换，单元内部可暂时不可运行；R5集中算法数值，R7负责剩余近场与集成。四个单元不是四个patch或固定工期，也不是要求每单元先跑全Renderer后才允许写下一文件。已授权单元应连续完成闭包，单元完成后停在下一边界；若授权连续多个则按授权推进。

## 2. 所有单元共同合同

- 先构建新producer→产品→全部直接consumer、reset/capacity和提交/中止/重试/退休，再同单元切换production ownership并删除旧依赖。不能只换writer让旧reader做adapter，不能保legacy flag或A/B生产桥。
- 源码事实高于文档。实际source stage/函数/保留步骤/Local差异在既有来源账本更新；Unity UCL仅行为参考，RadeonRays沿MIT/Bullet既有Adapt，Gather不冒称完整AMD port。
- 开发按需typecheck、WGSL编译或极小targeted；单元末集中architecture review、直接相关编译和少量独立语义/生命周期检查，真实GPU串行。不按宽泛文件名扫整类测试，不为旧ABI恢复旧owner。
- 预算在创建前算清：bytes、binding/workgroup/dispatch、完整写域、overflow、稳态/最坏/retiring；0/50/100%需求与break-even不能只写“GPU-driven会更快”。编译通过、预算有界不等于优化成功。
- material/normal/HDR/motion、publication atomicity、abort/retry、唯一writer、device loss等语义迁给新owner；只有纯表示测试可随旧ABI退休。失败先分类定位，不放宽容差、不跳断言、不吞异常。
- 最后基本连通时集中做新鲜build:test、公开Renderer画面/组合与峰值检查。已发现失效replacement、越界、漏工作等是实现错误，不能推为“只欠集成”。未运行验证写清责任，不冒称通过。

## 3. SCGI-R4：世界缓存与生命周期完整重构

### 交付目标与范围

从当前严格身份锁格/代表冻结、多轮scan/defrag和整world复制，切到设计§5的空间cache：稳定slot、唯一winner刷新/替换、精确代表与空间支持资格分离、单份有序拓扑与必要数值双角色。完成后所有世界cache消费者只认新owner，不仅是CAS微优化。

主要修改 `ScgiRuntime/Abi/Capacity/Cache/Layout/Invalidation/Anchors/Estimator/Filter/Renderer`、相应shader及Gather的world引用。复用GeometryProduct/query/Native物理真值，不重写AS或材质系统。

### 连续工作

统一cell地址、owner lifetime/transport version、空间资格与numeric版本；恢复源方向旋转/保守cascade规则，winner刷新代表，material/geometry变化可替换而非只拒绝。跨primitive相容借用与真正薄面冲突分清，invalid owner不被lookup touch续命，rank1成功continuation续命。

用稳定slot和compact ID表替代物理defrag/ring搬迁；请求用有界group reservation或唯一索引，claim按真实touched域复位。slot/free/live必要prefix共享一次结果，不再四类priority与free/live多轮维护常规热路径。all-active/bounded接口所需列表在本单元闭合，不预建通用scheduler。

Runtime删除整map/metadata/world bank复制，保单queue原位拓扑与A0/A2/stats必要previous/candidate；所有世界reader改用当前topology＋previous numeric版本验证。处理首次初始化、清理、origin/profile/resize、abort、in-flight与device loss；snapshot租约不能被原位metadata覆盖。

恢复同提交post-estimator的rank1 demand消费，保空cell分配/有界overflow且不替换本帧已选中代表，新slot下一帧才估计；移除默认跨帧bounce bank。FrameGraph真实声明原位topology/touch/数值读写，不能靠ready token或CPU回读调度。

保本单元尚未替换的screen输出ABI，但seed、estimator、filter、Gather的世界读取同时原子切到新闭包。R6才替换screen格式不是允许新旧world混接。更新对应观测：allocated/refreshed/replaced/conflict、actual live/selected、oldest age、rank1 touch、request overflow和touched clear域。

### 删除与成本

删除物理move/defrag shader、K×384B move scratch、ring搬迁/backreference修补、旧CAS预约、全C claim clear、重复维护scan、旧world全bank复制逻辑及无consumer的ABI/tests。当前8192容量约3MiB move与8MB/frame world copy是删除对象，不把其理论字节当实测DRAM收益。

记录新增touched/ID/版本/数值carry成本；空/半/满live与dirty、Q全部同cell/不同cell都要有上界。若stable slot仍需全K扫描，明确次数/触发边界和break-even，不宣称零容量税。

### 单元末必要验证与关闭条件

一组最小真实GPU覆盖：material revision替换＋lookup不再保活旧owner、cell内代表刷新/越界重置、相容triangle交界与不相容薄面、rank1同提交分配/下一帧可估计和续命跨eviction age、full/capacity overflow、slot reuse/ABA、camera scroll/rebase、abort重试和连续提交次序。输入应独立构造，不只验证与生产相同helper的输出。

完成受影响TS/WGSL编译与少量Runtime/publication/capacity合同，核对当前stage实际GPU输入→新cache→至少一个真实数值consumer。完整Renderer画面/峰值矩阵归R7，但本单元不能留旧reader或known replacement错误。关闭时记录新资源分配/dispatch/copy/clear和必要粗成本；不把此前CAS诊断数字当新成果。

## 4. SCGI-R5：源采样、滤波与能量合同

### 交付目标与范围

建立可独立验证的source-derived数学profile，闭合Estimator→raw→A0/A1/A2→field availability→Native diffuse语义。不是只调三组hysteresis，也不是把无限running mean变体上线。

主要修改 `ScgiEstimator/Layout/Filter/SurfaceCacheGiSettings`、sampler/address数学owner、shader及 `scgi_occlusion/native_surface`真实消费者；保现有完整query/Native/VT能力。

### 连续工作

逻辑patch独立Kronecker相位和维度、light-origin proposal/no-hit pool、reconnect PDF/Jacobian、hemi分类、whole cohort/fixed-N以及失败/提交serial按设计§3/6统一。source-derived all-active与显式bounded共用同一个实现，真实工作量、更新时间与admission公开，不让小U伪称source等响应。

独立表达count32/startup shortMean/variance/drift/A2、seed effective16与real cohorts分离，保相对HDR安全但不改源数学含义。A1恢复源位置采样及patch/frame相位，四种spatial/post组合与reset从真实依赖决定。

删除continuation completeness/count直接衰减已知transport的路径，field availability与质量统计分开；Native有效transport不重复叠完整diffuse IBL，invalid才fallback。保一次material AO/coat，XeGTAO不重复压暗已集成几何可见性的GI。raw未知、不支持continuation、合法物理零必须分别观测。

### 删除与成本

删除triangle共用seed、本地fixed stencil作为A1默认、无依据的旧filter分支和confidence能量乘数；保必要inside/unknown拒绝，不恢复source A0原地读写或invalid重复序列风险。pipeline/bind groups/参数对象仅按真实变化创建，不将更复杂本地代码当优化。

同时保存同工作量诊断profile和新的source-derived参数记录；L/U/N/pool/tap变化的质量成本独立报告。不给“hemi16→2”直接算执行提速，不为了frame budget截掉选定profile必要ray。

### 单元末必要验证与关闭条件

同一固定raw流的独立CPU数学参考对照真实WGSL：constant与非恒定SH、count1/2/31/32/饱和、零variance、高HDR、seed/reset/灯光阶跃、失败保旧/合法零、A0/A2四组合。sampler检验维度/相位/范围/patch去相关和abort相位；不靠一个常量场证明所有滤波正确。

最小真实query→Native hit→raw→filter消费核对Le、环境/方向光、point reconnect、previous-only多跳、missing continuation不再乘暗已知贡献；继承既有完整alpha/VT语义，不反复跑未受影响整个query矩阵。已知未覆盖的复杂动态图像归R7，源运行帧时仍未测则明确写未测。新profile切生产并删除旧算法分支后方可关闭。

## 5. SCGI-R6：紧凑screen产品与全部Native消费者

### 交付目标与范围

以精确snapshot引用替代全像素完整identity重复，完成设计§7的receiver/field/history与新重建核；一次切换seed、Native、Gather source/residual、debug与FrameProgram所有消费者。此单元是跨ABI的大闭包，不拆成只改buffer stride的小阶段。

主要修改 `ScgiAbi/Capacity/Runtime/Anchors/Filter/Publication/LightingWindow/NativeWindow`、`ScgiGather`绑定/重投影、FrameProgram/Lowering/Bindings、FinalPixelLighting目录、SurfaceV4/Native shader、settings/debug及示例的真实观测。

### 连续工作

先列新产品完整inventory、snapshot引用恢复完整身份的证明和lease寿命；默认half域不降档。目标64B receiver、64B field/role及new-seed compact工作，准确offset/极值在实际ABI owner核对，不能截身份凑64B。previous snapshot与新scene/设备/拓扑生命周期区分，page relocation不使身份失真。

lookup恢复receiver相位、位置/方向采样、中心权重与rank0；Native一次执行盘状normal/plane重建并在真实shaded normal求值。保保守surface拒绝和所有odd/background完整写域，不多做一遍完整材质、不读自身HDR。

full-directory按连续区间/segment合并copy，stripe/remap按真实halo分块；复用binding并完整验证满纹理/SSBO/多Product/VT/SSSR/太阳组合，不默认有空绑定。新schema/compound facts、清理/reset、screen role和history seed资格同时切换，debug必须读真实产物，不能以复制旧field作生产桥。

### 删除与成本

删除128B anchor、112B field生产ABI与其whole-H previous position/motion准备、旧2×2重建、逐row full-route拷贝/重复验证、旧directory ranges和无consumer的helper/PSO。继承而非删除它们承载的身份、motion、normal、scale、HDR与生命周期语义。

记录新H字节/role、目录多帧槽、snapshot延寿/retiring峰值、Native taps/random loads、copy命令、CPU分配和dispatch。理论screen少约35MiB只是局部预算；若snapshot峰值抵消收益必须如实处理，不能挪账。

### 单元末必要验证与关闭条件

一组真实GPU ABI/producer→consumer：精确最大identity/reference、old/new snapshot、page relocation、material/geometry变化、motion seed与abort重试、odd extent、segment边界、normal-map评估、非恒定SH、薄面拒绝、HDR/scale。full/stripe/remap实际数值与覆盖一致，含合法容量极限，不能留“以后再接”的route。

基本主链此时集中做新鲜build:test、示例实际接线和一次关闭/开启/resize/AA组合检查；完整动态和长窗口留R7。确认没有第二screen产品owner/旧ABI消费者；相关表示测试迁移，必要数值测试不能被删除。screen成本包含Native消费，不只量GI pass。

## 6. SCGI-R7：Gather执行重构与整链收口

### 交付目标与范围

完整保留设计§8的Local signed residual能力，修时域触发/压紧与协作project，在新world/screen上闭合源共享和所有历史。随后集中完成本模块真实画质、组合生命周期、资源/成本检查，接续原SCGI-10尚未完成的责任。

主要修改 `ScgiGather/Layout/Work`、source/request/project/reproject shader、Native source窗口/drain、FrameProgram宏依赖与debug；只修实际受影响的Temporal/view接线，不启动SSSR或主表面local-shadow模块。

### 连续工作

稳定camera/projection判transport依赖，真实jitter矩阵做重投影；period1/4、静止AA、运动、cut、lighting、geometry、freeze、abort全部处理。GPU有效probe与需transport集合压紧，source/query按真实count工作，保全部有效D方向。

每probe协作归约保fixed-N/PDF/Gram/signed HDR、missing零修正与variance/history/插值；unique source请求→Native本次求值→完整visibility/PDF路径不丢。world/residual隔离、post到下一提交角色，不能引入同帧radiance环。复用稳定groups/scratch，count/overflow/source实际写域和上界可观测。

在相同新world输入下比较world-only与world+Gather的独立near-field误差、时间响应、薄面/移动源/出屏行为和增量工作。没有改进或成本不合理就保失败、修订设计；不默认删功能、不换算法冒名、不宣称AMD完整port。

### 删除与成本

删除jitter精确比较导致的伪cameraChanged、无效probe全方向执行、每probe lane串行D归约和重复临时group/view/参数构造。不能删除必要reproject/interpolate/方向样本后算等质量收益。记录世界、screen、Native source、Gather、query/AS、Temporal/FSR各区间及整帧真实跨度。

### 集中验证与关闭条件

完整Cornell和既有复杂实验屋，720p/1080p、internal1、原始几何材质与明确灯/环境profile；静止cold/warm、相机近远/运动/cut、移动灯/发光体/刚体/材质版本、薄面/遮挡/离屏、all-active与显式bounded、AA/Gather/AO组合。非本轮主表面点光阴影缺口单列，不让GI背锅，也不加灯/封墙掩盖。

组合生命周期集中验证disable/re-enable、resize、profile replacement、pre-submit abort/retry、提交后通知异常、异步validation、device loss/recovery、最后consumer退休，检查无残留owner和峰值资源失控。必需失败保存原样、定位修复后只重跑受影响项。

性能固定记录设备/driver/browser/分辨率/所有采样参数、场景完整性与thermal/负载条件，交错短/长窗口避免单向顺序误导；GPU串行，cold加载与warm运行分开。统计每帧区间和/跨度后再求P50/P95，不能把各pass中位数相加当整帧。留慢帧；copy/clear声明量不冒充DRAM，registered bytes不冒充driver VRAM。

完成来源核对、独立数学/真实production GPU消费与必要成本后更新adoption范围、`docs/domains/shading.md`、本执行结果和原失败处置；未运行Unity上游Compute不能写已超过源实现。模块完成后停在下一模块边界。

## 7. 验证证据与旧失败承接

旧诊断目录 `.local/research/scgi-review-2026-10-31/` 只作问题证据：CAS夹测、Gather jitter、identity replacement、orientation扰动、同场景buffers/图像和70点高采样参考。running-mean变体不是源滤波、最小cache/filter实验不是完整Renderer；旧通过不能代替新ABI证据。

| 原缺口/失败 | 新责任 |
|---|---|
| 材质版本锁格、代表冻结、rank1没有续命、请求CAS/移动容量 | R4必须直接闭合，不延期到最终集成 |
| source profile偏离、RNG空间相关、filter启动/variance、confidence重复衰减 | R5同raw流与真实能量消费闭合 |
| 宽screen/目录税、重建台阶、seed/route/snapshot风险 | R6完整ABI/consumer切换；真实复杂画面由R7复查 |
| Gather周期失效、可信残差弱、组合动态/峰值/长窗口、原SCGI-10未完 | R7保能力重构并集中验证 |
| source Compute真实效果/帧时对照尚未运行 | R7如环境可运行则做；否则明确缺证，不阻真实本地修复，也不得宣称源性能等价/超越 |
| 共享skin/morph、主表面local shadows、其他模块资格 | 保既有延期/模块归属，不因本轮顺手混入 |

正式全Renderer最终evidence/claims仍遵循仓库VALIDATION；本模块需要的正确性、能力/容量、生命周期与必要成本不能推给它。新增功能允许有界必要ADD，但优化必须证明工作被删且画质/能力不缩水。

## 8. 实施结果记录规则

每个单元完成时仅在本文件增加一段实际记录：基线/改动范围、source保留与差异、producer→consumer切换及删除清单、实际编译/必要GPU检查、真实bytes/工作量/成本、失败/未运行与原因、停止点。表格状态由实际结果更新，不以预算临近或文档通过标完成，不创建重复status/progress文件。

文档首次交付未启动生产；后续用户已授权提交已有工作并分阶段重构。每个稳定阶段提交一个完整意图，不混入下一模块。

## 9. SCGI-R4 实施结果（2026-10-31）

**范围/切换。** 文档与示例基线已分别提交`b8a13a8b`/`11afcc04`。世界所有权切为单份queue-ordered world，slot lifetime内稳定；A2/stats是有序当前态，只有A0存在真正previous-frame consumer，因此按实际读域保双角色64B/slot数值快照，不复制无人消费的A2/stats第二份。header/slot全域导出，generation/transport/valid与epoch验证后才可continuation。FrameGraph真实声明world read/write和previous/next numeric，seed/estimator/filter/Native/Gather观测端同步切换；没有legacy bridge、旧world bank或独立submit。

**空间/生命周期。** `ScgiSpatial`统一固定旋转oct与保守球形cascade，round focus中心。唯一cell winner刷新完整代表；空间资格只跨primitive/meshlet，不跨instance/Product/geometry/material/deformation依赖。双plane/distance拒绝薄面；换owner推进transport、清旧数值。`ScgiInvalidation`另验证当前immutable实例lineage/geometry/material/affine，旧revision或刚体代表即使无新需求也不能由lookup续命；局部bounds变化重启transport而非伪黑/混旧数值。旧facts owner替换时保守rediscovery。rank1同提交在estimator后分配/相容touch，不替换selected rank0，新slot下帧估计；成功continuation原子touch，rank0/1仍保两段age退休。

**删除/执行。** 删除物理defrag、384B×K move scratch、ring搬迁/修补、四类独立priority scan、独立free/live重复维护、整C claim clear和两类逐lane CAS循环。slot四分类一次vector prefix同时给free/live/category；rank0/rank1各一次winner prefix共享free列表。receiver用已证明唯一cyclic index，invalid sparse请求显式status；bounce由admitted `U×Nhemi<2^32-1`给一次atomicAdd尝试上界，overflow明确。claims改persistent+touched ID，初始化/新epoch才全写EMPTY。K维维护、分类、scatter及数值导出仍有容量税，未宣称全部按L工作。

**必要验证。** `typecheck`（engine与Cornell）、新鲜`build:test`和22项直接contract通过。真实GPU串行运行：

- `scgi-cache`：39次提交，独立f64地址模型；代表refresh/material替换、跨triangle/薄面、U1公平、同提交rank1与下帧估计、长于eviction age的keepalive、post不改rank0、满容量overflow、scroll/slot reuse、rank晋降/两段age、generation耗尽sticky fault、abort/retry；16385竞争请求+257slot覆盖三级scalar/vector prefix尾组。真实validator对当前owner接受，对刚体/材质修改无新需求退休；synthetic raw只隔离cache/filter，不冒充transport。
- `scgi-estimator`：89次提交，实际Product/Native/query/全灯与不同ray batch，previous numeric读与candidate毒化隔离；独立天空/面积/有色反射及18轮Jacobi边界检查通过。没有减少其数值断言/放宽容差。
- `scgi-filter`：四种spatial/post、startup/step/HDR、3segment完整field、dirty输入检查通过。旧defrag表示测试改为稳定slot保A2/count；dirty现在推进transport后count=1。旧±Z无旋转的“双bin两实例”fixture不能再制造两个代表，改为真实相邻cell的wrong-instance拒绝/合法support搜索；没有将同cell不相容面说成可同时支持。
- `scgi-anchor-publication`：真实Scene/Frame/Product/material→anchor→world-only seed及late mutation、material/instance lifetime、abort/retry通过。fixture补齐现有`instanceCapacity`，调大源率测试覆盖体积以匹配新球形cascade；不更改生产Cornell场景。
- `scgi-transaction`：实际staging/3in-flight/abort重试、原位map/A2/allocator保存、cached graph late-bind、resize/退休、提交后异常/validation poison、4K分片和独立device loss通过。此4K只是基础设施生命周期输入，不是本模块画质负载要求。
- 原Cornell `1280×720/internal1`、8实例/290tri、U128/hemi16/connect2/pool32/rayBatch2048、FSR3和Gather开/关，39帧提交完成，无page/GPU错误并dispose；`.local/scgi-r4-cornell-final-smoke.json`与截图保留。仅有限接线，不是R7动态/复杂场景/峰值或性能资格。

**失败保留/分类。** `.local/scgi-r4-*.json`保原失败：WGSL保留字`target`是实现编译错误，已改名；fixture未按新半径覆盖bounce、缺`diagnosticExperiment`/`instanceCapacity`和旧dirty/defrag断言是测试适配，修后受影响项通过。`scgi-anchor`受共享Native fixture旧256B VSM constants不满足现432B阻塞，未改无关VSM；已有更直接的真实anchor publication通过。完整`scgi-production`180s超时，无完成summary，未放宽timeout或写为通过；R7保留该宿主资格责任，R4原Cornell有限接线已实际通过。未运行Unity Compute对照，不宣称同源性能。

**Cost Card。** 同旧720p profile的Runtime计划`105,326,464→95,041,664B`，差`10,284,800B`；world+numeric从`16,040,448→11,700,992B`，scratch `7,955,776→2,010,432B`。删除每帧world copy `8,020,224B`及move scratch `3,145,728B`；ADD A0 snapshot导出`524,544B/frame`与固定两个role，touched IDs `34,816B`，claims仍`2,654,208B`但不常规全clear。资源账含本owner，不含directory/borrowed/retiring/driver，不称显存实测。

0/50/100%请求占用时claim实际clear写约0/17,408/34,816B上界（前帧rank1+本帧rank0，二者各不超容量），替代旧2,654,208B clear；仍有两次按Q+B上界的早退dispatch、每唯一cell一次全局登记/claim min，all-same-cell最坏仍有竞争。slot四类prefix两级扫描3dispatch；同提交两次winner各3dispatch，cache共26dispatch，再ADD代表验证与numeric export各1。0/50/100% L时维护/分类/scan固定K、有效filter/snapshot payload随L；0/50/100% dirty时合法patch分别保历史/部分或全reset，不截更新/请求换预算。即使0% dirty仍删除整库copy与move容量，但新增snapshot/验证固定税；copy声明删除不能当净GPU收益，break-even须后续等工作量实测，不引用旧CAS 6.8→0.59诊断替代本次成绩。

**边界。** R4局部架构闭包关闭并提交，停止在R5前。仍见屏幕分块/早期收敛与confidence能量问题，不调整曝光/几何掩盖，归R5/R6/R7；正式R7完整Renderer/画质/P50/P95/峰值与source Compute缺证尚未关闭。

## 10. SCGI-R5 实施结果（2026-10-31）

**基线与范围。** 从R4提交`a669d76b`继续，用户明确只启动R5。本单元替换采样、A0/A1/A2数学与能量消费，不切R6的112B screen产品/Native bilinear重建，也不提前实施R7 Gather调度。

**来源/数学。** 重新核读固定Unity `a7e4c051d256a781ab362c64316b125a1e104694`（UCL Reference）`Runtime/Sampling/QuasiRandom.hlsl::QrngKronecker2D`、core `Estimation::Estimate/ProcessAndStoreRadianceSample`、`PunctualLightSampling`、`TemporalFiltering`和`SpatialFiltering.compute`、URP `PatchAllocation`。`ScgiSampling`独立表达R2/K21整数递推、Cranley-Patterson相位与具名维度；seed取stable slot+lifetime，不再triangle共用。hemi/connection/pool-light/pool-direction/A1维度分开，attempt serial完整low/high推进，pre-submit abort不推进。修复R4 transport reset顺便清sample serial：同lifetime换owner/dirty继续attempt序列，只有真正slot allocation重启，避免重复失败方向。20bit周期与f32 24bit转换明确保留；high-word额外rotation是Local，未启用源enhanced jitter可选profile。

`ScgiFiltering`恢复short mean旧count启动、`(sample-newMean)*(sample-oldMean)`短variance及short hysteresis递推；有效count最大32，1～31按count running mean，32起source drift/smoothstep在short0.91/long0.995之间响应，A2同一规则。0/0按连续极限定义，relative variance只防HDR溢出、不改数学。保整cohort fixed-N、unknown/inside拒绝、失败保A0/A2与real count；数值依赖变更重新起effective历史但不伪造query。seed word39改typed u32 effective16，word24仅real successful cohorts，304B stride不变，完整seed身份/motion/plane检查保留。

A1按logical patch/frame/tap Kronecker在tangent square取样，center权1、命中tap按`1-length(jitter)/sqrt(2)`归一；删除旧固定disk作为A1、confidence乘权及非源中心coarse混合。空间身份/双plane/distance/cascade安全仍保留。screen lookup旧disk、Native四tap和宽identity仍是R6尚未替换的产品，不冒称屏幕重建已源对齐。

**能量/消费者。** world合法性由current依赖/effective/dirty/provenance决定，不由统计confidence决定。删除missing-continuation support与count乘暗能量；quality confidence可衰减/为零，合法物理零仍是available。Native返回w=availability，单独`scgi_world_confidence`供debug；有效world+完整signed residual替代diffuse IBL，invalid才环境fallback，材质AO/coat一次、XeGTAO不重复压暗visibility-integrated GI。Gather spawn同时不再以confidence==0否决合法world，residual自身confidence数学未改。

**更新与执行。** public `updateMode`显式all-active/bounded，同一cache selector/estimator实现；all-active CPU仅承认K上界，GPU选live实际数量，新post-estimator rank1仍下一帧估计。每个ray/window/arena使用同一admitted updates，超buffer/dispatch/u32/完整query能力报错，不截active数。默认source-derived hemi2/connect2/pool128、A1四tap/radius1、lookup六tap；quality保持all-active/hemi4。诊断preset与Cornell selector保U128/hemi16/connect2/pool32/A1八tap/lookup八tap，与source profile明确不等工作量。既有复杂实验屋保原U256并明确bounded，不把其旧预算默认为all-active。

Estimator按相同window/stage/shadowWindow复用当次encode不可变uniform/group，Filter按screen segment复用，删除每kernel重复创建；跨窗口/帧仍独立参数，不能覆盖in-flight值。pipeline创建仍只在真实配置变更，single frame submit与FrameGraph所有权不变。

**针对性验证。** engine/Cornell/既有实验屋typecheck、新鲜build:test、30项direct contracts、3项示例视图检查和Cornell production build通过；build保既有codec node:module externalize与chunk-size警告，无构建失败。GPU均串行：

- 新`scgi-r5`：16组×90提交，同raw流独立f64 physical variance参考对照真实Runtime→Cache→Filter；normal/HDR1e30、seeded/unseeded、四种A1/A2、count1/2/31/32/饱和、合法零、nonconstant signed-direction SH、灯光revision、失败保旧和abort retry，最大按输入magnitude归一误差`1.716613769e-6`。16组均插入未提交poison写再重试；另有same-lifetime transport替换保持low/high serial的GPU输入→输出检查。没有把生产helper输出当CPU真值。
- 同oracle非恒定四patch空间输入：32帧、1536个SH lane独立BigInt QRNG+f64空间权重参考，验证真实A1，不只测常量。8192组WGSL QRNG对独立BigInt整数递推逐值相等，覆盖维度、index/epoch/lifetime；固定seed4096点检查unit-square均值与16×16 occupancy，没有宣称Sobol等质量。
- `scgi-filter`：既有四组合、step/HDR/dirty/3segment/薄面/跨instance与post reset检查通过，原real count饱和8等退休表示断言改为real/effective分别验证；seed16后首cohort有效17不是丢seed冒充query。`scgi-anchor-publication`真实Scene/Product/material seed通过，断言real0/effective16。
- `scgi-estimator`：89提交通过，实际Native query→raw→filter、天空/Le/方向光/太阳/point/spot reconnect、固定no-hit/PDF/Jacobian、alpha/inside/unknown/overflow/abort/window独立性、previous-only poison隔离和18轮有色Jacobi。增加multiBounce缺continuation的相同attempt序列Le对照：raw逐值不变，实际filter A0保持已知贡献。额外需求曾污染后续单patch fixture slot，原directional失败保存在`.local/scgi-r5-estimator-final.json`/`param-debug.json`；通过独立scene epoch隔离该额外fixture后原断言不放宽地通过，非生产灯光算法错误。
- `ao-lighting-consumers`：6480组真实WGSL vs独立f64，availability×confidence0/.5/1×AO×material组合；confidence不改有效transport、invalid才fallback、signed先合后非负、screen/material micro visibility及provenance保留，最大绝对误差`4.240602e-7`。
- `scgi-cache`：继承R4局部39提交通过（非重跑完整query/Renderer矩阵）。原Cornell有限接线（168帧及最终104帧两次，状态保`.local/scgi-r5-cornell-final-smoke.json`/`current.json`）：1280×720/internal1、8实例290tri、原灯/曝光；source全active、cold/warm、切同工作量诊断和Gather开关、dispose无GPU/page错误。后帧只读diagnostic：source `267 live /267 selected`，bounded `267 live /128 selected`，overflow0；3～4patch为inside fault8且real/effective0，未吞失败或误判physical black。最大age包含从未成功估计者，不能解释成all-active漏调度。

**成本。** 算法修正不新增persistent allocation，patch仍304B、screen仍112B，effective count复用word39。source all-active相对诊断增加raw/cohort admitted容量，不能算免费：Cornell Runtime `95,041,664→95,590,016B`，Estimator约`938,332→1,730,908B`，owned账约`96,719,800→98,060,728B`，不含directory/borrowed/retiring/driver。K8192/B2048时source CPU encoded最坏17 closest windows/295 dispatch，真实ray为128+2U+2U（方向光另计），U267时1196；旧诊断32+16×128+2×128=2336，样本数、响应与pool不同，不据此宣称等质量2倍速度。0/50/100% L时all-active ray实际随L，但CPU仍按K编码空indirect windows；固定税真实保留，R7测完整组合，不造本帧readback控制。

同工作量诊断时数学修正与方向采样改变输出，不能称bitwise重排。每encode source参数group最大18/4608B，原逐kernel约74/18944B；诊断约4/1024B对原18/4608B，uniform按256B对齐。Filter单segment由8组参数降1组，dispatch不变；0/50/100%有效work仍需一份参数，完全无重复消费者时不主张收益，存在2次以上同参数stage才节省额外创建/上传。新增QRNG整数乘与HDR统计ALU、seed分支为必要能力成本，未作正式GPU提速声明。

**残余/失败与边界。** `.local/scgi-r5-*`保留输入、原失败和截图；映射range重复getMappedRange为测试错误已修，旧field/ABI/count表示断言按真实新合同迁移，不放宽数值容差。一次UI smoke未展开details导致selector不可见，展开重跑通过。R4遗留完整production宿主超时、旧anchor VSM fixture阻塞未被本单元追认为通过。原Cornell全active128帧图仍有分块/边界黑点，数值/能量修正不证明AAA画质；inside失败、窄cascade与单代表支持限制、screen旧重建须在R6/R7继续分层复核，不靠改曝光、加厚墙或缩场景掩盖。未运行Unity Compute同条件画质/成本，不宣称等价或超越。R5局部闭包关闭，提交后停在R6前。


## 11. SCGI-R6 实施结果（2026-10-31）

**边界。** 从R5 `18db201f`开始，只实施R6；当前screen生产ownership已完整切换，不保128B receiver/112B field读者或兼容桥。R7未开始。three.js只提供原8实例/290三角形场景，不是GI算法或性能对照。

**产品与lease。** `ScgiAbi`定义64B receiver与64B field/history，默认ceil half域不变。16B reference四个完整u32为snapshot instance slot、asset record、asset-local meshlet、primitive；`ScgiReceiverSnapshot`从既有query immutable instance/lineage/Native material publication投影112B/instance基础身份＋previous-from-current column affine，每query revision一次。reference覆盖身份中三个局部几何lane，其余来自不可变snapshot，reserved归零，完整16word无hash/截断恢复。query与screen独立持lease；新提交后旧lease带最后seed fence释放、abort不切role、失败fence隔离、device loss最终销毁。`ScgiRuntime`保screen旧snapshot而非整query AS/纹理/页；material/geometry/instance变化依原epoch/identity拒绝，relocation不改语义身份。FrameProgram compound facts/lowering同时包含field与snapshot；无snapshot不能发布合法compound。

cache唯一winner刷新/分配时压紧new/reset代表seedList，GPU counter35与indirect args使seed只执行实际代表；source/geometry/normal/depth双向/世界距离、cut和shared motion有效性不删。删除whole-H previous position/motion写入、previous相机anchor uniform与旧wide ABI。optional Gather只为实际consumer临时恢复所需完整身份/motion，通过既有binding17的publication级current+previous staging维持16SSBO，不物化全H wide receiver；Gather执行调度仍归R7。

**重建与全部消费。** lookup固定receiver phase，独立tangent-square位置与0.9 cone维度、center0.01、rank0、有效weight归一；删除旧fixed disk与额外coarse混合。保finite adjacent-bin/grid-boundary、精确依赖/双plane/distance/cascade拒绝。发现cone误参与几何plane导致平面邻样本消失，已将address direction与真实guide normal分开；非恒定独立oracle保留修前失败。Native改两tap/radius5 half-pixel盘状样本，在真实shaded normal求SH；normal×min(1/plane,32)+0.01之前必须通过exact current instance/Visibility与dual-plane拒绝，弱fallback不跨薄面。利用当前primary facts与homogeneous depth-plane交点，不重求完整材质、不读自身HDR；增量归一避免大HDR乘权溢出，signed residual按同一有效world权归一。

`ScgiNativeWindow/FinalPixelAbi`所有full/stripe/remap均64B字段、完整五half-pixel halo；full/stripe按最大连续区间跨segment copy，compound每publication校验一次，remap只按裁列行拷贝。Gather source、reprojection、residual、debug和Native source preparation同步切新schema。删除无production consumer的旧`planScgiLightingWindow`重复目录planner；唯一生产admission为FinalPixel planner。保满Native/VT/SSSR/sun route，未新增Native binding。

**Cost Card（结构成本，不是正式提速结论）。** H不变：receiver128→64B，field每role112→64B；720p receiver＋双field由81,100,800→44,236,800B，少36,864,000B（35.15625MiB）。全域receiver写少64H、field写少48H、Native field复制少48H；不是实测DRAM。新增snapshot112I/revision（相对已存在query副本），每新revision1个64thread投影dispatch、每slot读176B source＋16B lineage＋material revision，写112B；不是每frame全H准备。screen可延寿一个旧publication，3in-flight replacement/失败隔离/retiring按实际lease与ResourceAccounting，device级snapshot live/peak/publications明确公开。新seedList4K，已有seedSources4K保留，新增1个atomic ticket/新代表和quotas写12B indirect args；0/50/100%新代表时motion工作为0/0.5K/K（分片pair仍有有界命令），不把scan全K说成消失。

720p原Cornell当前source全active Runtime58,758,784B，currentOwned61,230,504B；R5相同profile分别95,590,016/98,060,728B，差额含seedList和snapshot计账后约36.83MB。publication实例域9（含fallback），snapshot稳态1008B、观察峰2016B；不是全场景普遍峰值。full directory field三帧槽上界44,236,800B（原77,414,400B），另计solar/local/VSM/ranges；Gather窗每H为64+32+8+48=152B（旧200），Gather current/previous snapshot staging `224*max(I)`，独立owned已计。Native2个随机field tap（旧4）和2次Visibility witness仍有代价；radius扩大导致halo税真实保留。full720p单segment field copy由360个row命令变1，stripe按segment交集，remap仍逐裁行；新增功能/场景与AA帧时不混作同条件提速。

实际smoke中source→bounded换代Runtime峰75,777,024B，关开＋1001×701 resize另一owner峰94,246,464B，最后live47,737,024B/retired0；证明替换峰不能只报44MB。snapshot scope为device-wide且含quarantine，currentOwned不含driver/借用纹理/退休query/estimator/目录。Gather打开的owned129,936,244B，不宣称Gather免费或本单元优化完成。

**集中验证。** Engine、Cornell、`examples/integrated/surface-cache-gi-lab` typecheck、新鲜`tools/test-build.mjs`、Cornell Vite production build；55项直接合同/FrameProgram/query-lifetime/lease测试通过。Vite仍有既有codec `node:module` externalize与chunk-size warning，无新增依赖。真实GPU串行：

- `scgi-r6`：15,360通道非恒定SH、actual shaded normal、HDR2^90、thin-plane/normal/instance拒绝，独立BigInt QRNG＋f64 disk/SH期望，最大误差7.011263738476714e-7（阈值2e-6不变）；完整max-u32 reference/identity恢复与非对角column affine精确52/71/90；65×65/2segment实际sparse indirect seed将source1040在非零receiver/history分片只初始化一次。
- `scgi-anchor-publication`：真实Scene→Product→shared frame→Native material→receiver→new seed；真实滤波field可seed、effective16/real0；old/new snapshot lifetime/material拒绝、late mutation、abort/retry、实际translated motion；primitive/asset/meshlet/sourcePixel/normal/正负depth/NaN/valid/cut拒绝。
- `scgi-anchor`：新compact fixture直接覆盖multi-Product/asset0、stale generation/slot/group、物理页address perturbation后身份不变；旧wide/共享VSM常量fixture退休，其必要语义迁给新ABI/publication/Native数值/原Scene lifecycle合同，不恢复退休产品。
- `scgi-filter`：独立receiver固定phase、center0.01与多值support归一，非恒定场不靠常量掩盖，odd/background完整invalid、1089half跨2segment、HDR/各A0A1A2组合和边界拒绝。`scgi-r5`重新执行16×90时域流/8192QRNG与1536非恒定A1 lane回归通过。
- `scgi-cache`39submissions、`scgi-estimator`89submissions维持真实query/Le/previous-A0/unknown/alpha；`scgi-transaction`18typed ABI的第二record stride/max-u32、64实际Native route布局、3inflight、abort/resize/last-fence/validation poison、4096×2160真实分片/device loss通过。
- `scgi-gather`原实际房间/源/paired residual数值、period/freeze/abort/画面能力通过；full/stripe/remap逐byte一致，1/8/150窗口，独立近场参考仅本fixtureworld RMSE0.0670444→residual0.0433926，不提升完整算法/场景画质结论。
- `scgi-r6-production`与`scgi-gather-materials`实际17帧slice：真实max16SSBO/16sampled、VT/MASK/custom/coat/normal/Unlit、physical太阳/VSM fine/coarse/missing、AO/SSSR/FSR3、HDR/rigid/abort，全部目录route同输入HDR精确一致；Gather825个真实请求全部Native preparation，缺失visibility不伪复用。
- 原Cornell184frames接线：原8mesh/290tri、source/bounded、Gather开关、FSR3关开、GI关开、1001×701 odd resize；等待真实screen halfPixels175851和pending-null后再截取/计账，GPU errors为空，最终retired0。截图`.local/scgi-r6-source-warm.png`仍有噪点/边缘暗点与收敛痕迹，不用曝光/加厚墙/替代模型遮掩。新stride/snapshot live/peak在示例JSON可见，左侧面板标明64B receiver和两tap重建。

**失败分类与保留。** `.local/scgi-r6-*`保留各原失败与后续结果。实际实现错误：column affine误按row解释、cone方向误作surface plane，局部修复并重跑相关验证。夹具错误：112/128B旧表示、压缩后4K恰好可单binding（改4096-wide保持分片语义）、旧stripe压力不再产生多窗（重算真实152/64B+halo、不放宽多窗断言）、Gather材料静态server缺local texture allow-prefix、测试UV矩阵不相容、query-lifetime旧夹具未初始化现有workingSets/arenas/feedbackTail（补真实owner字段并明确核对snapshot释放）、错误把等价fence包装要求reference-equal、独立oracle tangent basis不一致；按事实修正。一次runner在运行期间源码修改导致freshness拒绝，固定新鲜build后重跑通过。完整`scgi-production --timeout360000`第二次宿主Node报`Committing semi space failed`主机内存耗尽，退出无summary（原空json与终端错误记录），没有追认为通过；R4旧timeout也未追认为通过。此模块R7仍负责独立完整4K/full-fault矩阵与正式动态画质/完整CPU-GPU/P50/P95/OS驻留成本，R6 focused slice没有跳断言冒称该全矩阵。未运行Unity Compute同条件实测，不称源效果/性能等价或超越。

**关闭。** R6产品、全部直接consumer、reset/capacity/abort/retirement已闭合；提交后停止R7边界。噪声、有限空间支持、inside失败、Gather调度/协作project和正式质量/性能仍按R7处理，不将本次字节减少说成已达到最终性能目标。


## 12. SCGI-R7 实施结果（2026-10-31）

**范围与来源。** 基线`7d103301`，用户明确启动R7。保留完整Local paired signed residual，不增加GI算法、不修改原场景几何/材质/灯光、不启动主表面local-shadow或SSSR模块。重新核读FidelityFX1.1.4 pin `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`/MIT的`ffx_brixelizergi_main.h::SpawnScreenProbes/ReprojectScreenProbes/ProjectScreenProbes`；仅stage与协作执行Reference，不导入SDF、checkerboard、RGB9E5/packed-f16或AMD不同SH/PDF。Unity来源仍UCL行为/数学参考，没有复制/逐行翻译。源映射见设计§8与porting同日R7记录。

**执行闭包与删除。** Gather比较unjittered view/projection，candidate在prepare捕获、只有成功提交post后推进；abort及晚camera mutation不能推进。实际jitter矩阵继续供重投影。period1/4、移动/cut/lighting/geometry/material源依赖、freeze、reuse不再被jitter误触发；reuse仍完整reproject/interpolate，不重复积分旧观察、不清写陈旧request。

有效probe用64lane portable prefix压紧，每非空group一次atomic reservation；GPU word16/17/18给active probe/batch ray/probe count和indirect参数，query不再CPU写最大count。logical ID仍决定RNG/history/mapping，批次/压紧次序不改变所选方向。保全部有效D、exact source请求唯一化→Native本次真实graph/VT/coat/normal/Unlit求值共享→合格VSM visibility复用或missing软件ray→fill→project→下一提交消费；world/cache/seed与residual隔离、single submit不变。

project每probe一个工作组，`nextPow2(min(D,64))`lane、D>64按lane循环，portable shared tree全归约。固定N（missing仍零）、hemioctahedral PDF、半球Gram、signed SH、history count/variance rejection/confidence/edge interpolation保留。共同magnitude避免HDR平方溢出；probe word35复用reserved身份lane15存scale，word36存physical variance/scale²，完整语义身份0～12不变。零variance用连续极限stability1，防HDR scale下绝对epsilon下溢导致0/0；不clip负值或把缺失改有效零。方向mapping16→8B，只删无consumer两reserved lane。删除单lane串行D归约和每kernel重复uniform/group/view；frame WeakMap按segment/batch/phase/history/资源role复用，资源变更不复用错group。CPU仍编码有界最坏窗口；无current-frame readback调度、无额外frame submit。

**发现并闭合的screen瓶颈。** 首轮完整原Cornell分区计时lookup约45ms/720p、100ms/1080p。根因是候选×身份lane循环反复恢复112B snapshot和16word动态array、成功返回后再次做相同identity/plane验证。改为每receiver/A1预取11个完整支持依赖lane与真实guide normal，向候选传具名vec身份；保完整u32、不hash、不截断。find已经验证相同实例/几何/材质/形变以及实际receiver双plane/distance，中心identity的传递关系和map cell/cascade归属使外层重复测试等价。全部cascade、9bin×边界地址、rank0、中心0.01、原位置/cone维度与tap不变。没有新buffer/dispatch或有效域降档。

独立局部fixture外，诊断隔离加载Git R6 lookup和当前shader，在同帧同buffer依次执行、old/new顺序逐帧交错；每次只重写相同field/touch，不推进transport。720p16帧每帧14,745,600B、1080p16帧每帧33,177,600B whole-field逐byte相同。局部timestamp P50/P95：720p旧44.354/46.066→新2.194/3.486ms；1080p旧95.558/98.177→新4.886/6.298ms。主因是删反复恢复/动态访问，不声称已测register spill或实际DRAM。旧shader仅`.local`诊断快照，不留生产A/B owner。

**Cost Card。** active list ADD4Np，header ADD64B、indirect/常量几十B；compact读valid4Np、写4Lprobe、prefix/barrier与每非空组一次atomic。0/50/100% valid的方向工作0/0.5NpD/NpD，D不变；100%覆盖compact为真实额外税。mapping REMOVE8NpD，net work减少`8NpD-4Np-64`：Cornell tile12/D64时720p3,261,296B、1080p7,315,136B；实验屋原tile12/D16分别796,016B/1,785,536B。新增1compact＋每probe批次两次count（request/post），actual query/work随GPU count，CPU空window编码仍在。capabilities创建前检查16SSBO、64lane、实际project shared/工作组/dispatch；完整4K tile8/D64 request/mapping仍约191,565,312B，超过128MiB必须拒绝，不能因mapping减半谎称全profile都能4K。4K tile12/D16可准入只是另一显式配置，不作降档替代。

project共享80B/lane：D16为1280B、D64/256为5120B；先max归约再完整SH/second归约，HDR代价真实计入。1024全有效probe独立交错8个保留样本：D16旧0.0177→新0.0264ms、D64旧0.0586→新0.0806ms、D256旧0.2152→新0.1349ms。最初固定64lane的D16约0.065ms，按实际D收窄后约0.026ms；保原失败与测量，不宣称所有D提速。低D有界ADD换完整HDR矩/合作归约与维护一致性；本轮净收益主要是lookup与剔除无效query，而不是此小kernel。没有为微秒级低D税恢复另一串行生产路径。

720p/1080p Cornell Gather owned分别66,260,728/122,504,008B，另query private524,704B；source分别3,686,400/8,294,400B，历史与reprojected residual仍完整。实际有效probe4969/11130（能力6420/14400），全D64实际318016/712320ray对上界410880/921600；实验屋有效6279/13729，原D16实际100464/219664，不把D16与Cornell D64比较为提速。全场景当前SCGI owned（world/Gather）：Cornell720p61,230,504/128,015,936B、1080p116,526,504/239,555,216B；实验屋61,579,208/119,266,944B、116,875,208/219,405,264B。不含driver/借用纹理/退休query/目录，以各证据排除项为准。

**真实整链与数值验证。** GPU串行，fresh build:test。`scgi-r7`真实compact/count/ray/project：65probe含尾组，0/50/100%有效，D1/7/64/256，独立f64非恒定signed输入、每三方向missing、HDR1e30、时域相同/阶跃/翻负/零、physical variance/scale与confidence，含保HDR scale的精确零variance、故意poison active count的overflow/canary；全部有效方向恰一次。归一coeff容差3e-6、temporal6e-6、variance2e-5，不放宽原断言。

- `scgi-filter`独立非恒定center0.01/position-cone/归一、A0A1A2/HDR/2segment/odd完整写和thin/bin/grid边界通过；新增11个完整dependency lane逐一max-u32 mismatch全部拒绝。表示优化没有丢语义。
- `scgi-gather`真实房间/Native source/软件阴影/Gram/project/interpolate、full/stripe/remap逐byte、freeze/启停/odd resize/motion/lighting/geometry/device recovery/abort通过；8帧period4 reused6/updated2、静止AA reused5/updated3。abort保持旧owner camera snapshot，重试或owner replacement由当前owner正确提交；另contract直接验证捕获后晚变更、abort/retry和稳定projection变化。
- 相同新world输入的32probe×8192spp独立解析box visibility＋published source近场参考：world-only RMSE0.06704439475→withGather0.04339260504，约35.3%降低；和R6数值相同，说明执行改造保能力，不是整场path-traced GI truth。另8192方向project对262144spp独立近接触积分通过。没有声称全场所有像素都改善。
- `scgi-gather-materials`17帧真实max16SSBO/16sampled、VT/MASK/custom/normal/coat/Unlit/HDR/太阳VSM/AO/SSSR/FSR/rigid/abort全部route通过；825个请求全部Native preparation，qualified810/missing15、合法visibility复用790，不把missing强行复用。
- 完整`scgi-production --timeout420000`通过（最终lookup版亦重跑），含4096×2160实际跨segment、full/stripe/remap数值、满绑定/材质组合、pre-submit abort/retry、提交后通知异常、local overflow、scene switch/release、pending resize/cancel retry、device loss/recovery与最后lease释放。summary frame5是recovery后计数，非整个宿主只跑5帧。R4 timeout/R6主机内存失败保留，但该完整宿主资格现有新通过，未恢复旧owner。

Engine/Cornell/实验屋typecheck，40项直接合同/FrameProgram、Cornell Vite production build通过；保既有codec `node:module` externalize/chunk-size warning。docs-verify与diff-check在提交前执行。未为既有无关模块跑全仓suite。

**完整场景与探索性成本。** 原Cornell8实例/290tri、point100cd/exposure1；既有实验屋39实例/1324tri、原四房间/球/薄隔板/门/发光片，保其sun/sky/exposure8与原boundedU256/hemi16/connect2/pool32、D16（不改成Cornell采样）；两者720p/1080p internal1。Cornell每尺寸233提交、实验屋每尺寸435提交，warm48/64后短/长/交错窗口；每帧真实pass timestamp sum/span后求P50/P95，176＋304个测量帧及全部慢帧保留。cold初始化单独状态/工作，不混入warm百分位；这些不是正式加载时延资格。

设备GTX1650Ti4GB、driver581.42、Chrome156.0.8078.76；原窗口多84～87°C、最高观察89°C，后续paired81/83°C，其他桌面进程未隔离，不能作为固定频率正式PERF/跨GPU结论。下表是完整frame已标记GPU区间跨度，不是FPS或把各pass中位数相加；不含CPU排队/显示等待。

| 原场景/配置 | 720p span P50/P95 ms | 1080p span P50/P95 ms |
|---|---|---|
| Cornell all-active world warm | 13.65 / 17.71 | 28.47 / 30.47 |
| Cornell world 24帧长窗口 | 14.51 / 15.65 | 30.63 / 32.17 |
| Cornell Gather period4 | 15.50 / 24.42 | 34.81 / 54.09 |
| Cornell Gather period1 | 24.85 / 26.31 | 55.51 / 59.13 |
| 实验屋原bounded world warm | 26.11 / 30.44 | 55.06 / 57.26 |
| 实验屋world 24帧长窗口 | 28.56 / 30.57 | 56.48 / 58.44 |
| 实验屋Gather period4 | 30.99 / 41.51 | 59.48 / 80.23 |
| 实验屋Gather period1 | 40.23 / 43.18 | 81.35 / 82.24 |
| 实验屋all-active（仍hemi16，不同work） | 44.53 / 50.11 | 76.06 / 78.00 |

world warm Cornell720p/1080p分区P50：anchors0.29/0.75、完整filter2.33/5.70、estimator0.69/0.81、query约1.52/1.76、Native winner3.28/8.74、FSR1.75/4.37ms；sum逐frame统计12.62/27.00，attemptWall2.85/2.64ms（准备/编码墙钟，不是CPU busy）。实验屋相同分区0.40/1.01、5.46/12.91、0.68/0.77、2.21/2.63、10.63/24.95、1.88/4.67ms。warm AS working-set kernel约0.01ms，冷建/动态AS不能由此忽略；source和query包含在各实际pass，不把Gather kernel总和当完整增量。Cornell period1 Gather kernels约3.53/9.38ms，query约5.54/11.37ms、Native也增加，明确不是免费效果。

project按D收窄后的Cornell再次96测量帧接线：world13.76/30.26ms、period4 16.20/33.65ms、period1 24.33/55.89ms（P50）；1080p交错world24.73ms展示thermal/运行状态波动，保留而不挑最优报成绩。零variance连续极限仅修物理零，最终真实Gather/oracle/满材质回归通过，未据同数值重跑所有长窗口。实验屋emitter移动并熄灭、离屏blocker、薄隔板/contact、门开合、彩墙材质revision、roughness，以及overview/dark/emissive/corridor/contact相机切换均实际完整画面/状态、无GPU errors；Cornell近/远/运动与light step、AA/Gather/AO/all-active/bounded亦通过。动态截图只证明接线/行为可观察，不证明全场时间误差/薄面光照已正式收敛。

**资源峰值/退休。** 原场景world↔Gather/profile replacement：Cornell Runtime观察peak75,777,024B/149,505,024B，实验屋76,179,968B/149,907,968B；最后pending null、Runtime retired0。引擎allocatedBytes观察最大Cornell226,772,936/474,334,404B、实验屋234,501,432/481,614,476B；transientPool观察126.7/285.2MB量级，属于不同计账字段，不能盲相加为显存。snapshot live/peak：Cornell1008/2016B、实验屋4480/8960B。NVIDIA系统memory.used观察到约2.2GiB且含桌面/browser/driver，其非独占峰/renderer精确驻留；没有用它承诺4GB复杂全效果能力。完整device/recovery/consumer retirement另由production oracle覆盖，不仅根据采样retired0推导无泄漏。

**失败保留与诚实边界。** `.local/scgi-r7-*`保原失败/输入/截图/报告。实现问题：project atomic-dependent早退违反barrier uniformity，改exact indirect workgroup数量后删除早退；审查补HDR绝对epsilon下溢的零variance连续极限与数值测试。夹具问题：3840×2160 compact field仍可单128MiB binding，改4096宽保持原“必须分片”断言；错误认为4K tile8/D64因mapping减半可准入，真实191.6MB仍拒绝，合同恢复拒绝并另测可准入配置；abort重试可能替换Gather owner，测试改读实际当前owner而非已退休对象；诊断读关掉的Gather stale buffer导致device lost，修脚本owner/设置资格后原矩阵重跑；诊断旧shader相对import/容量/语法失败不当生产错误。没有放宽tolerance、吞GPU错误或缩最终场景。

**结论与停止点。** R7执行产品/所有直接消费者、完整主链/组合生命周期和必要成本检查关闭，SCGI重构实施到此停止，不自动进入下一模块。lookup有同输入逐byte＋交错测量的大幅局部收益；Gather保原近场能力且修静止AA伪更新/无效方向工作，低D合作project税及周期transport长尾明确保留。当前图仍有边缘暗点、噪声、有限cache支持和inside拒绝；主表面point shadows仍未实现，Cornell接触阴影不能由GI弥补。实验屋1080p/full profile仍慢，未达极致实时/AAA最终目标。未运行Unity Compute同条件画质/帧时、全场独立path-traced reference、正式热稳频率/OS独占驻留/最终全Renderer evidence，不能写源效果/性能等价或更好。上述目标明确未达成，不将本次重构关闭等同最终质量/性能资格；后续若继续改善，应从这些实测瓶颈与画面残余另行定方案，不增加隐式cache/额外灯/加厚墙掩盖。


### R7后画质诊断补充（不追认效果达标）

用户反馈边角脏和运动后铺GI，已在`2697e8b2`上做独立多产品冻结/拒绝原因、1000帧、高样本和逐帧新表面检查，实际证据/原失败详见[诊断§13](../reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md#13-r7后用户画质复查边角脏点与运动后铺光)。确认连续条带需求预算导致覆盖建立慢、粗世界支持/可用样本漏取与固定两tap导致黑缺口、移动代表沿用历史增加脏动；不是仅调参或AA。原R7关闭限执行重构/已列检查，不能视为这些画质问题已关闭。本次没有修改生产实现/默认profile或自动启动后续模块，诊断提出的新质量闭包待按实际设计实施。


## 13. SCGI-R8 画质闭包实施结果（2026-10-31）

**边界/来源。** 用户明确授权三项共同修复，按设计§12连续闭合；基线`2697e8b2`，包含上一轮本聊天未提交诊断文档。Unity `a7e4c051d256a781ab362c64316b125a1e104694`/UCL的URP `PatchAllocation::RandomPermute/Allocate`、core `PatchUtil::FindPatchIndex/ReadHemisphericalIrradiance`、URP `ScreenResolveUpsampling`重新核读，仍只Reference。本轮仿射排列/空间历史合同/保守补洞是明确Local，不复制UCL代码、不改采样预算/几何/灯/曝光、不宣称原样Unity行为。既有RadeonRays/AMD Gather采用边界不变。

另对两轮共有2204个持续有效屏幕probe取交集：旧CV P50/P95=4.52%/21.86%，新1.33%/6.16%，排除新增有效probe导致的统计域变化；仍是固定屏幕路径、不同估计流，不冒充物理误差。

**实际实现。** `ScgiDemand`按halfExtent选择与halfWidth邻近且满足u32乘法上界的互质乘数；global half-index先仿射双射再做commit serial旋转。Q仍8192，生产anchor仍全H写64B，request唯一priority/odd/background/跨segment不变；删除连续条带budget，没有额外GPU pass/读回。大于常用容量的极值允许乘数1退化为原线性双射（仍完整/公平，不伪称空间质量），当前可准入720p/1080p/4K等profile用有效空间打散。

`scgi_cache::refresh`仅reset/relocation时写代表pos/normal/identity/source/误差，兼容winner只续liveness/rank。接近cell中心的score至少改善scale²/64、实际位置发生变化时才relocate；推进transport并清A0/A2/count/effective，走原稀疏seed，保attempt low/high。持续effective0且fault非零者8帧后可换合法候选，避免永久困住inside origin；不取消失败/伪造black，不取消geometry/material/affine validator。新增counter36统计真实relocation。不同plane/owner继续原立即reset，rank1同提交不换selected代表；不是冻结几何更新或累计新位置到旧历史。

`scgi_filter`保全部原lookup taps/center0.01/QRNG数学；只在完全无支持时，在原cascade内receiver邻接27cell×16orientation找最近合格rank0。所有候选保完整11lane、live/generation/有效A0、filterValidity和原normal/dual-plane/distance，不扩大接受阈值。filterControl word2/3记录触发/成功，word4由post计数可用rank0，0时lookup直接完整invalid写、不做无效全域穷搜；既有16word控制区复用，无新buffer。`ScgiFilter.estimateCost`单列最坏补洞map读。

Native保原2tap/radius5，若其中任一合法则原样归一不额外模糊；两者都失败才查center，仍失败最多查八邻点并在第一个合格处结束。所有候选共用同exact frame slot/Visibility witness、normal/dual-plane/linearHDR/shaded-normal SH及有符号残差流程。原5half halo足够，full/stripe/remap没有第二实现/新binding。公开`debug:availability`及示例“重建有效覆盖”：绿=实际Native available、红=缺支持，与confidence分开，选择自动带GI producer。屏幕产品/所有seed/Gather/目录schema仍64B，未产生新的ownership或额外submit。

**独立验证。** engine/Cornell/既有实验屋typecheck、新鲜build:test、49项直接合同/FrameProgram/示例view测试通过；Cornell Vite production build保既有codec `node:module` externalize/chunk-size warning。真实GPU均串行：

- `scgi-r8-demand`：六组extent（1×1、odd7×5、65×65、720p、1707×811、1080p）×四serial相位，真实WGSL对独立BigInt逐index完全相等，输出priority全域双射、精确Q；CPU另全4K域bijection/乘法安全、UINT_MAX/extreme/H1、29帧720p轮转每像素至少1至多2次、单帧覆盖360行。abort相位仍依原commit serial，真实anchor/publication验证保留。
- `scgi-cache`45提交：现有身份替换/薄面/rank0rank1/capacity/scroll/generation/abort和代表validator通过；改退休“任意winner搬动却count继续2”断言为兼容touch保原代表，另测cell中心改进确实移动、version+1/real1/effective1、坏候选不再搬、8帧failed-origin retry、attempt123/7不重置。不是删必要refresh测试。
- `scgi-filter`独立非恒定/原center权重、所有11dependency拒绝、HDR/seed/count/odd/2segment/边界通过；新增lookupTaps0时相邻cell恢复，thin-plane/normal/instance仍拒绝。不是只有常量patch证明。
- `scgi-r6`新Native数值：24576通道，原非恒定/shaded normal/2^90HDR和thin-plane/normal/instance拒绝；新增sparse center/neighbor recovery、全invalid、缺provenance拒绝，独立CPU明确列出候选/归一。最大归一误差7.011263738e-7，阈值2e-6未放宽。exact max-u32 snapshot与非对角motion、65×65分片seed仍通过。
- `scgi-anchor-publication`完整Scene/Product/material/motion/seed/late mutation/abort通过；`scgi-estimator`89提交原全灯/Native/query/unknown/alpha/previous-only/multibounce语义通过，未借补洞伪造能量。
- `scgi-gather`保持源共享、fixedN/PDF/Gram/signed、freeze/reuse/AA/move/epochs/abort/odd/device/full-stripe-remap逐byte。独立32probe×8192spp近场paired参考world-only RMSE0.05378077→Gather0.04288545；本轮world输入已变，不和R7当相同raw比性能或宣称全场truth。
- `scgi-gather-materials`17帧max16SSBO/16sampled、真实VT/MASK/normal/coat/Unlit/太阳VSM/AO/SSSR/FSR/HDR/rigid及所有目录route，825请求全部prepared、qualified810/missing15保留。`scgi-production --timeout420000`完整4096×2160跨segment/满材质、overflow、提交前abort/提交后通知错误、resize/cancel retry、sceneSwitch/query release、device recovery通过。`scgi-transaction`typed ABI/极值/3inflight/lease/poison/退休亦通过。

**可复现画质检查。** 新`validation/labs/scgi-cornell/quality.mjs`是独立Chrome/Document观察宿主，启动原示例Vite，记录Git revision/diff hash；只在diagnostic里包装真实owner捕获已提交产品并fence后读回，不替换shader/field/生产算法。完整原8mesh290tri/internal1，point100cd/exposure1、Q8192/hemi2/connect2/pool128/A1四tap/lookup六tap、AO/Gatheroff，不改场景。720p/1080p各约265提交，冷启动、暖态、32帧静止、availability、AA、相机[0,10,30]→[8,10,10]并看[0,7,0]露新表面、1/2/4/8/16/32/64帧及返回。截图/field覆盖/逐patch pos/transport/count和screen signal保`.local/validation/scgi-cornell-quality-{1280,1920}`。宿主加固定场景质量回归断言（cold>95%、新view>99%、暖态缺口<100、同history移动0、静止CV中位<2.5%），不是通用物理质量标准；未达则真实失败，不用肉眼图片替代。

| 同原场景/预算 | R7后原诊断 | 本次720p | 本次1080p |
|---|---|---|---|
| 早期cold采集点field覆盖 | 约13.1%，条带推进 | 99.23%左右 | 99.51%左右 |
| 暖态Native无合法GI lit像素 | 冻结同场对照4636/696995 | 2/696995 | 2/1569008 |
| 大移动最早采集field覆盖 | 98.2%，floor局部明显缺口 | 100% | 99.995% |
| 大移动后Native无合法GI lit像素 | 未做同view统计，不虚构比较 | 0/921600 | 0/2073600 |
| 32帧同transport代表移动 | 原854次、最大3.99m | 0 | 0 |
| 静止screen亮度CV P50/P95 | 原4.52%/21.86%（2208点） | 1.32%/6.18%（2311点） | 1.20%/7.25%（5486点） |

表中旧暖态/新暖态不是同一冻结估计流，不能把像素差全归一个helper，也不能视为物理误差真值；组合修复的实际结果另有独立单点测试支持。cold1标签为F6观测、并非“GPU第1提交全部收敛”，原13.1%标签F7也明确保留。cold合法field可含physical zero（720p早期约8895），新surface数值仍需少量cohort/多跳收敛；大移动720p平均field irradiance约0.84→0.86/64帧，不承诺光照立即物理精确。截图实际墙边/盒子边原黑色颗粒带基本消失，但大面仍有MC颗粒，缺点光主表面阴影/真实接触感仍独立未修。

**成本与完整场景。** 无新增persistent allocation/纹理/像素ABI/binding/dispatch。需求ADD每H整数乘模，CPU每extent互质搜索；兼容代表DELETE23个左右u32写和原反复位置更新，relocation ADD局部reset/seed真实重收敛，不作等质量净提速声明。field fallback worst为原cascades×27×16 map（profile最多4cascade），触发时才做，正常0/50/100%miss额外0/0.5H/H域；rank0 valid总数0有GPU早退。复用filter control2/3/4、cache counter36，ADD每live valid rank0一次atomic计数、每miss/恢复一次atomic，是明确税。Native worst11候选而非2，正常合法路径2不变，首次恢复即止，半径/halo仍5；额外随机加载与Visibility样本真实收费。

完整Cornell同GPU exploratory timestamp：720p/1080p world warm跨度P50/P95=13.54/14.82和27.44/29.43ms；24帧长窗口13.54/15.02和30.04/31.59ms。lookup P50约2.19/5.37ms、Native3.23/8.24ms；Gatherperiod4整帧14.86/23.96和31.84/53.85ms、period1为24.41/29.65和51.29/52.70ms。filter warm补洞触发546/230400与1507/518400（约0.24%/0.29%），分别恢复134/320，其他缺口多为Unlit/无真实支持，不能强填成亮。计数是最后采样帧，timestamp为窗口统计，不混作同帧精确关联。

保39实例1324tri复杂实验屋完整720p/1080p原profile，再跑world/Gatherperiod1/4/AO/all-active/bounded/AA、emitter熄灭/移动、blocker/door/color/contact和五相机切换，无GPU/page错误并dispose。world warm跨度27.53/29.80与56.74/58.28ms，lookup6.25/14.36ms；R7同类探索值5.20/12.61ms，**补支持有约1～2ms增加且世界输入变了，不能宣称无成本或净更快**。实验屋miss约3.2～4.1%H，恢复只一部分，其他多为无资格owner；无逐像素真值不能称实验屋质量完全解决。Gatherperiod1整帧约40.25/43.18与80.71/82.85ms，仍明显慢。本轮两个原场景测量176+304帧，按每帧timestamp跨度/区间sum后统计、保慢帧，GTX1650Ti4GB/581.42/Chrome156、85～87°C、其他桌面负载未隔离，不是正式热稳PERF；`.local/scgi-r8-{observation,lab-observation}`保全部条件/原时间/内存owner。加valid-rank0空域早退后重跑实际正确性/质量，未为该等价0域优化重跑全部长窗口。

**失败分类/停止点。** 原失败保`.local/scgi-r8-*`：cache旧“移动保持历史”断言、Native旧“disk全miss应不可用”与新设计相反，迁为精确新空间历史/补洞独立参考，未降低数值容差；一次production运行期间新增控制计数导致freshness拒绝，报告保`production-final.json`，固定源码新鲜build后完整重跑`production-final-second.json`通过，不当生产GPU错误。没有吞异常/缩场景/全屏requests/增transport样本/放宽surface拒绝。本单元三项实施与针对性质量闭包完成，保剩余MC噪声/粗field细节、真实多跳响应和复杂实验屋成本；未跑Unity Compute、全场path-traced物理误差或正式全Renderer资格，不宣称AAA或源效果/性能等价。提交后停SCGI边界。


## 14. SCGI-R9 连续运动质量闭包（2026-11-01）

用户再次授权截图/分析后修复，基线`b7254f6c`。按设计§13完成本地闭包，不启动其他模块；R8原结果不追认最终画质达标。2026-10-31开始、11-01收尾。Unity固定UCL仍Reference only；Wicked MIT固定pin仅normalized radial support/输出去噪行为Reference，本地实现与明确差异见设计§13/来源账本。

**诊断与实现。** 在原Cornell/internal1/Q8192/hemi2/connect2/pool128/A1四tap、不加灯/不改曝光/不改几何下，先连续移动取同帧field/coverage/physical-zero、Native HDR与AA图、patch身份/位置/A0/A2/count。原field本身即有screen-fixed随机支持颗粒，不是AA或纯invalid；90次真实提交发生1361次center-seeking relocation。新field每cascade邻接27cell/折叠近bin、原11lane/normal/双plane/scale支持、compact radial连续归一SH，退休随机screen lookup及lookupTaps/lookupRadius控制，A1/A0/A2原统计不变。Native四点bilinear＋原几何权，零支持才有界radius5/center/邻点，残差同权、SH在shaded normal求值、所有目录route不变。

健康代表不再追cell中心，完整同面所有权与consumer有限support radius分开；真实revision/affine/normal/plane变化仍replace/reset，fault-origin8帧重试/attempt serial不变。新增一条稀疏indirect world seed，从已提交previous A0（非A2/filtered screen）合格成熟support初始化effective16/real0，再无支持才走原screen motion seed。所有候选先immutable numeric lifetime/version/真实cohort>=8拒绝新/reset目标，再读dirty；不在同dispatch读另一seed的可变数值，保queue事务/abort/retry，无新像素产品/binding/submit。

**独立检查。** 新鲜build:test、engine/Cornell/集成实验屋typecheck、20项明确列出的直接合同通过；Cornell Vite production build保既有codec node:module外置/chunk-size警告。GPU串行：`scgi-r6`24576通道非恒定bilinear/shaded-normal/HDR2^90/精确slot/normal/thin/provenance拒绝，最大归一误差4.579427815e-7（原2e-6阈值未变）；新增21个previous-A0 seed case包含每11lane身份/epoch/version/generation/dirty/真实count/已seed/HDR/薄面拒绝、effective16/real0；max-u32 snapshot/非对角motion/65×65跨segment screen seed仍通过。`scgi-filter`保四filter组合/seed/count/HDR/epoch/odd/2segment/每身份lane，新增同世界receiver不同screen地址packed SH相同、细粗未成熟支持归一的f64非恒定值、球外receiver合法支持。`scgi-cache`47提交含健康center/同cell远corner不搬迁、必要失败换点/薄面/材料/rigid/ABA/abort。真实`scgi-anchor-publication`、`scgi-estimator`89提交仍通过。

真实`scgi-gather`所有原source shadowed/lit/metal/emissive严格单帧断言恢复通过，full/stripe/remap逐byte、fixedN/signed/HDR、AA/move/light/geometry/abort复用保留；独立32probe×8192spp paired近场参考world RMSE0.04332410→Gather0.03234348（新world输入，非与R8相同raw）。`scgi-gather-materials`17帧满16SSBO/16sampled、真实VT/MASK/normal/coat/Unlit/太阳/AO/SSSR/FSR/rigid及目录路由通过。`scgi-production --timeout420000`完整4096×2160分片/满材质、overflow、pre-submit abort/通知错误、resize/cancel/retry、scene switch/query retirement、device recovery通过；不是只跑最小shader。

**画质实测与未解决项。** 新`validation/labs/scgi-cornell/motion.mjs`为独立真实产品观察宿主，取消paused宿主多余RAF，90pose各恰好一个提交断言；路径±20°/30→12→30m/高度变化，保持原开放房间可见性。截图field、coverage、valid-zero、Native HDR/AA及逐pose数据，返回后固定128提交作同pose参考。720p/1080p实际均完成；不把这个参考当物理truth，也不把world点移动导致的screen均值变化叫能量漂移。

| 同原预算/路径指标 | R8基线720p | R9 720p | R9 1080p |
|---|---|---|---|
| 90提交代表relocation | 1361 | 4 | 2 |
| 连续路径field覆盖最低 | 99.214% | 约99.249% | 99.272% |
| pose30平面4half像素二阶起伏P50/P95 | 2.197% / 10.586% | 0.044% / 0.285% | 非同分辨率配对，不捏造旧值 |
| 返回pose对额外128提交参考相对差P50/P95 | 8.50% / 25.17% | 约7.18% / 14.57% | 7.37% / 16.35% |

表中720p数值来自完整最终算法第一次路径；最终同路径复跑为返回差6.40%/13.89%、pose30平面起伏0.040%/0.240%、relocation4、coverage99.249%，保两轮实际波动，不将不同MC运行强说bit相同。统计限制：平面二阶起伏只保同instance、近线性world chord、有亮度阈值，测颗粒不是物理误差/细节真值。另Native availability（AAoff）90提交最差564invalid/871833classified≈0.065%，不是完全无洞；有效域绿色不代表照度准确。图中fine grain大幅减少，但原粗patch低频明暗偏差仍可见，不能以光滑当正确。静止32帧2310probe CV P50/P95=0.873%/2.246%、同transport代表移动0；同时间不动camera对额外128提交相对差仍6.16%/13.61%，说明返回后残留~7%慢亮的大部分也存在静态多跳迭代，不全是移动漏铺。源A0/A2 adaptive双层统计/continuation迭代与有限支持仍未解决瞬时物理收敛；本单元不偷偷换无限running mean、clip或增样本掩盖。点光主表面阴影仍缺，GI不能代替。

**成本与完整场景。** 无新增持久/临时像素产品、64B ABI/half域/halo不变；ADD一个sparse indirect seed pass、3借用SSBO、候选最坏newCount×C×27×9，0new时只付dispatch边界；正常Native4tap对2tap有样本ADD。field最坏H×C×27×9，不截断实际像素。GTX1650Ti4GB/581.42/Chrome156、83～88°C/非隔离桌面，Cornell720p/1080p warm完整GPU跨度P50/P95=14.17/16.32和29.29/34.50ms；lookup2.57/6.50ms、Native winner3.18/8.20ms、world-seed0.12/0.13ms。world长24帧窗口16.75/18.03和31.50/32.67ms，保慢帧；Gatherperiod4约15.75/23.80和35.57/57.48ms，period1约25.32/28.65和57.15/58.36ms。对R8 lookup2.19/5.37是约0.4/1.1ms ADD且输入/thermal不同，不宣称净更快；修画质允许有界必要工作。

完整39实例1324tri实验屋两分辨率world/Gatherperiod1/4/AO/all-active/bounded/AA、emitter熄灭/移动、blocker/contact/door/color和五相机动态均无page/GPU错误并dispose。world warm跨度P50/P95=28.18/29.25和59.68/60.87ms，lookup4.46/10.46ms；长窗口30.54/32.66和60.01/60.89ms。Gatherperiod1约40.03/42.55和83.55/85.20ms，仍慢且未获得独立全场物理误差。资源无新增像素工作集不等于显存总峰不变；source/query/目录/retiring/driver仍各自所有权，不承诺4GB复杂全效果。

**失败保留。** `.local/scgi-r9-*`保所有原失败：连续重建先按receiver球界早退，使小房间wall/emitter field丢失，严格Gather source coverage失败；最初误以为稀疏phase不足的8phase检查也失败，数据证实不是偶然，修球外receiver→球内合法support后恢复原单帧断言（测试无放宽）。1080p诊断将全部float probe pretty JSON合并超过V8单字符串上限，图/全部提交已运行但报告失败；改逐pose独立数据文件后完整原路径重跑。终审格式/QRNG移除后test build stale，freshness三次拒绝不是GPU数值错；重新新鲜build并重跑受影响numeric/seed/anchor通过。无吞异常/降阈值/缩最终场景。

**停止点。** 本地cache/field/Native/seed闭包及直接验证完成，提交后停本模块边界；用户最终“干净、运动无需慢铺”的质量目标仍未完全实现，残余多跳收敛/粗场偏差/极少缺口/主光阴影缺失明确保留。未运行Unity Compute同条件、全场path-traced truth或正式热稳PERF，不宣称AAA/源效果性能等价或更好，不自动跨入local shadows/Temporal等模块。


## 15. SCGI-R10 远近覆盖与粗场光斑（2026-11-01）

用户11-01追加授权，基线`0ef6468e`。按设计§14完成cache关注点与真实camera分离、块斑输出滤波局部闭包，不启动其他模块。R9未覆盖>30m的真实失败保留，不将它当物理距离衰减。

**实际根因。** 原camera-centered最外层半径46m。z18→24→30→36→40→44→48→52→60→75→95→60→40→30→18实际路径，原z36/40/48/52覆盖74.61/69.14/40.34/22.72%，z60/75/95为0、live0、每帧1074/620/383unsupported需求，已提交cache真的退休了，不是显示/曝光问题。返回z30最早field均值0.416，近景需重新铺。绿色floor/白面块斑在原始field已可见，非AA；改目标focus使原4m/2m场变为更多1m/2m后未过滤的块斑更显著，证实不能只换focus就关单。

**闭包。** `SurfaceCacheGiSettings::cacheFocus`是null或深拷贝冻结finite3tuple，稀疏数组/NaN/Infinity/f32溢出/长度错误拒绝；null保普通camera模式。`ScgiRendererFrame`单独捕获focus，仅cache allocate/scroll/header及全部world reader共用；query working-set/材质view/锥/Gather/SH shading/motion仍真实camera，未替换相机或改模型。Cornell每交互tick在retry前仅Orbit target变化时设置focus（默认0,7,0），zoom不会搬工作域；pan仍显式scroll，GPU source/material/geometry和原事务仍接通。evidence新增已提交mode/focus/最大半径，abort保持旧值、retry发布新值；顺手修R9 Native候选cost元数据为4正常/11恢复。不是无限远GI；场景超目标有限范围仍需显式工作域设计，默认camera模式不暗加显存/改变voxel。

A1退休随机4tap/8tap和spatialTaps，改在既有patch域确定性radial radius2scale、5³cell×9近oct bin、每cell一个合格支持，读取A0只写A1，A2统计原样。**切向输出滤波footprint扩大，但plane容差仍原scale×0.02，不随radius加倍**，完整11lane/epoch/generation/normal/双plane拒绝，rank1仅A1可用、screen仍rank0；无A0/previous continuation反馈、没有新增blur history/全屏纹理/CPU控制。source-derived A1已明确改为Local，Unity UCL仍Reference only，Wicked MIT输出不反馈/几何引导原则Reference非完整a-trous移植。filterEpoch3使重建owner不混旧A2配置。

**画质与独立参考。** 固定原8instance/290tri、Q8192/hemi2/connect2/pool128、100cd/exposure1/无AO/Gather默认，未减sample/加灯/加厚墙。新`validation/labs/scgi-cornell/zoom.mjs`真生产截图field/coverage/validzero/Native HDR/AA，逐pose产品独立JSON。720p/1080p原Orbit最大范围z95及返回均完整通过，最低field覆盖99.396%/99.433%，z95分别99.688%/99.433%，unsupported0，live峰2631/2645，focus全程0,7,0。`worldPoints`只是最近可见screen样本且记录距离，>0.5m或被遮挡不当固定world测量；不能用它推出精确全场能量稳定。实际patch origin与身份/raw参考用于下面单点物理核对。

为分离多跳/去噪，额外原场景disable-submit-enable冷单跳1024提交，选84个真实rank0patch原点/normal，从源GLB全部290三角形/原矩阵/单面/Unlit/点光独立f64积分每点131072与1048576方向（非EEngine query结果当参考）。A0绿色通道RMSE0.03509表明patch方差仍存在；两轮有83点同位置且12lane A0逐float完全相同，在该交集对f64 L1目标的RGB A2 RMSE **0.0249871→0.0178751**，84点整体0.0248398→0.0177731（其中1点A0不同不当严格配对）；参考两档sample RGB RMSE差0.000122345。生产A0/采样预算不改，A1降低patch间噪声且选点参考误差下降，不只证明图像变平；单跳/84点和L1目标不能外推全场多跳truth/薄接触细节。截图确实保留低频偏差、盒后少量支持缺口/分片状边缘，不写全部块感完全消失。静止32帧2324probe CV P50/P95=0.604%/1.280%，同transport代表移动0；近景大move field230398/230400，Native原严格<100缺口断言通过。finite64/128帧仍不是物理收敛保证。

**集中验证。** engine/Cornell/集成实验屋typecheck、新鲜build:test、17项明确直接合同与Cornell生产build通过（保既有codec node:module外置/chunk-size警告）。GPU串行：`scgi-r5`16组90帧temporal/HDR/seed/失败/attempt/abort仍通过，A1改独立f64径向reference1536lane/32帧非恒定检查，integer QRNG8192case仍用于transport；最大相对误差1.6401515e-6。`scgi-filter`保四filter开关/mean/seed/epoch/HDR/分片/odd，新增radius2下thin0.03>原plane0.02、normal、每11lane身份拒绝，合格切向支持确实混合；不放宽容差。`scgi-r6`24576通道Native/shaded-normal/HDR/thin和21world-seed/max-u32/分片motion仍通过；真实anchor publication、estimator89提交亦通过。

`scgi-production --timeout420000`完整4096×2160/满材质/全部目录、focus tuple外部修改不污染、real camera与focus分离、focus候选pre-submit abort/retry只提交后发布，原overflow/device recovery/scene-switch/resize/通知错误全部通过。`scgi-gather`原shadow/lit/metal/emissive严格控制、signed/fixedN/period/AA/move/light/abort/full-stripe-remap仍通过；32probe×8192spp paired局部参考world RMSE0.04801655→Gather0.03542033（不是R9相同world输入）。`scgi-gather-materials`满16SSBO/16sampled17帧、VT/MASK/normal/coat/Unlit/sun/AO/SSSR/FSR/rigid与目录route通过，不只空shader。原Cornell/39instance1324tri完整实验屋720/1080都跑world、Gatherperiod1/4、AA/AO、all-active/bounded，实验屋emitter移动熄灭/blocker/contact/door/color与五camera动态均无page/GPU错误并dispose。

**成本（必要ADD，不称净提速）。** 无新GPU buffer/像素history/binding/dispatch/submit，CPU仅focus tuple目标变化设置及on-demand evidence。Cornellfocus使warm真实live约270→2350～2645，同K8192/Q8192和样本预算但真实transport/Native hit工作增加；这部分用来维持更细支持，不拿它当等工作量加速对比。A1最坏live×125×9map（full capacity dispatch空lane仍税），当前720/1080约1.48/1.68ms；lookup约5.04/11.89ms，query区间约3.10/3.69ms。Cornell完整GPU warm跨度P50/P95=20.79/22.30和40.59/41.64ms；长24帧23.21/25.10和40.25/41.69ms；Gatherperiod4约24.45/35.71和44.89/66.49ms、period1约32.90/35.72和65.65/66.69ms。比R9更贵，明确没有达到更好性能目标。实验屋warm32.58/34.15和61.44/62.40ms，A1约1.78/1.68ms；Gatherperiod1约43.45/44.58和85.05/86.13ms，复杂组合仍慢。GTX1650Ti4GB/581.42/Chrome156、84～87°C非隔离桌面，探索时间非热稳PERF/源同条件；系统memory.used含桌面约3GiB量级不当精确renderer驻留，不承诺4GB全效果。

**原失败与边界。** `.local/scgi-r10-*`保所有输入/原失败：原zoom覆盖0真实问题；单跳诊断外部page.evaluate调用模块私有input失败，移入注入宿主后完整重跑；旧CPU oracle.exe缺DLL启动-1073741515，使用本地g++静态编译相同独立源后成功；新real-camera断言误比JS0.1与矩阵f32=0.10000000149，改精确Math.fround输入，不放宽数值容差，production/满材质原矩阵重跑通过。原17合同无skip/场景缩小，不伪造物理黑或未知缺页结果。文档验证0finding/91历史warning。

**停止点。** 局部远景工作域/块斑滤波闭包完成后提交；拉远整片褪光在原Orbit范围已修，随机patch岛有明显改善，但低频多跳误差/slow convergence/极少支持裂口、缺点光主表面阴影未全部解决。未跑Unity Compute同条件、全场多跳path-traced reference或正式热稳PERF，未宣称完全无块、AAA/源等价或更快；不自动跨入local shadow/Temporal等其他模块。


## 16. 远程开源重构合并（2026-11-01）

用户授权以远程为基准合并本地 SCGI，并重新拉取。原本地 HEAD `d9223502`、在途 merge `49e7b865`；fetch 得最新 `44f9ec29`。原冲突/index/worktree与两侧历史备份在忽略目录 `.local/scgi-open-source-merge-2026-11-01/`，不删除旧 `OEngine/` 本机生成目录、不推送远程、不改写历史。先闭合在途 U4 merge，再接 U5 包入口与远程测试修复。

实际切换：远程 world/ModelAsset/Scene publication/显式 View 与 engine 命名保留，本地单 world+双 numeric、64B receiver/field、R4-R10 transport/seed/径向 A1/Native/cacheFocus 全消费者迁入。解决 world-local compact query 与物理 receiver slot 冲突，16B header/112N记录/4D精确目录，所有 seed/filter/Gather 和代表 validator 同时消费；Gather query hit 用 compact ordinal。额外目录和 staging 记入 query admission/cost。Observer View 使用只读 world 与私有有效性/A1/field，不重复 integrate/post/numeric export；保一帧一 submit。示例和 oracle 改用新 Scene-first render、Node transform 与 prepare，不恢复旧 upload API。

新鲜 test build 后，41项直接 SCGI 合同含 multi-View roles/abort/retirement 与 async configure候选保护；真实 GPU 串行：r6 24576数值通道+21world-seed/跨segment seed/max-u32，新加非零乱序物理槽17/3及hole4恢复；filter四A1/A2组合新增 observer field逐bit等于writer、shared world逐bit无改；cache47提交；真实anchor-publication、estimator89提交、Gather高spp/有符号HDR/复用/目录路由、满16SSBO/16sampled生产17帧及multiview均通过。engine/Cornell typecheck、Cornell原模型recook与source验证通过。Cornell UI/lifecycle smoke最终通过，所有debug view、Gather/AA/AO、开关/resize/销毁无GPU错误；这不是新画质或性能资格。

原失败留存且未放宽断言：旧 fixture 的PackedCamera命名、Node属性赋值、退休upload接口和112B裸snapshot地址需迁移；实例替换后物理槽可能变化，更新真实work slot并验证完整lineage变化，不假定固定槽复用。目录测试初始flags错误导致零记录已修fixture。多View scratch漏有效性与compact/physical错配由生产适配修复。Cornell smoke在切换AO/debug时发现configure等待error scopes中旧fence的collect会提前销毁新world，新增临时配置所有权与可控fence回归后原smoke通过。旧MinGW8不支持当前C++20 filesystem，LLVM23需本地TEMP目录；使用已校验Nyx源码及现有LLVM工具链构建当前cooker，再cook，不改算法/编译精度或旧producer兼容。

R10已记录的低频多跳偏差、慢收敛、少量支持裂口和主表面点光阴影缺口仍存在；本次目标是迁入远程架构，不宣称这些画质目标已解决。未重新进行全场多跳truth、Unity同条件或正式热稳性能资格。


U4合并提交`659e3f86`后继续合入远程`44f9ec29`（含U5与测试修复），保留四个窄包入口/root authoring API及remote source-lifecycle/source-publication/model-content oracle注册，不把本地SCGI注册覆盖成远程旧列表。Cornell使用公开GI settings与RenderDebugViewName，quality/motion/zoom诊断改接`NativeSurface`和按Scene选定的GI owner；不恢复SurfaceV4或全局`_scgi`。复核compact ordinal变化时旧invalidation affine不能认证另一lineage，代表校验增加旧facts完整lineage核对，真实cache测试改用物理槽17→compact0验证。

最新U5集中检查：engine全量build（含四入口dist及types）、整个examples typecheck、Cornell typecheck/生产build、新鲜build:test、50项直接SCGI/public API/owner合同通过；满绑定生产17帧与multi-view重新通过。独立安装dist消费者通过：无源码alias/资源插件、3真实帧、portable-single/portable-pool/isolated-pthreads、动态WASM与实际image GPU编码，无page/GPU错误；Spark kernel明确使用现有local-evaluation，不声明授权生产分发。首次Vite/esbuild使用系统TEMP删除临时文件Access denied，保留失败日志，改进程TEMP至本地已存在目录后同构建通过，未改编译或quality设置。


最新Cornell UI smoke复跑通过；迁移后的完整zoom诊断720p、15个pose、454真实提交，z18→95→18，field覆盖最低99.3955%、最远99.6878%，各pose unsupported0、focus稳定0/7/0，无page/GPU错误并dispose；保留field/coverage/valid-zero/raw/display截图及逐pose数据。该路径保留R10远景支持修复，截图仍有低频明暗块，不据coverage或有限积累宣布物理正确/无块。额外28项scene/source/View/query publication合同通过（与50项存在query lifetime重叠，不把重复执行当新增覆盖），未扫描整个测试目录。


最终完整`scgi-production --timeout420000`重新通过29帧，包含4096×2160分片、full/stripe/remap、16SSBO/16sampled、AA/SSSR/太阳/VT、focus与真实camera分离、pre-submit abort/retry、通知失败隔离、device recovery、resize/cancel、scene switch与query retirement，不只compact slice。终审补上闲置View重配不能把旧screen epoch改标成其它View已推进的新scene epoch，加入明确CPU事务回归；receiver目录物理域binding上界在构造query任何buffer前拒绝。


U5合并提交`917f0dca`。最后再次fetch，远程新增`f1dd2085`（Dungeon无损图像导入容量/真实场景验证），与SCGI无冲突，一并保留。不重复已不受影响的GI数值/画面矩阵；对新增PNG与living-room输入前置执行定向检查，使用当前新鲜test build，不将上游全库923结果冒称本次重跑。文档直接链接核对修正旧next-renderer入口。

最新远程增量4项定向测试通过（canonical PNG像素/2K容量/不可压缩拒绝、living-room缺源/错误源不覆盖发布）；本次未重复远程Dungeon GPU和全库测试，其结果仍仅归上游提交。


## 17. SCGI R11 合并后身份与支持修复（2026-11-01）

**范围与方法。** 用户继续授权修低频块、噪声、运动慢铺；以已推送合并基线`d4ff6e2c`为准，不恢复旧API。新独立`validation/labs/scgi-cornell/convergence*.mjs`在原例模块注入诊断，取消自动RAF，每个pose严格一个真实生产frame，原8实例/290tri、1280×720、K8192/Q8192/hemi2/connect2/pool128/100cd/exposure1/cacheFocus[0,7,0]不变。单跳/多跳分别cold1/8、warm128/512、静止16帧、30次连续移动[0,10,30]→[8,10,10]、同终点stop1/8/32/128。保存A0/A1/A2世界floor atlas、field、coverage、valid-zero、confidence、Native原始HDR与display、完整patch身份/cohort/fault/misses以及cache/estimator计数。诊断copy/map独立submit只供离线观察，不控制生产GPU调度；world-only关闭AA/Gather/AO隔离输送，1080p combined/AA另跑zoom。`analyze-convergence.mjs`从实际文件计算同pose/同surface照度变化和静止CV，不把coverage当画质，也不把等待后的同一估计器当物理truth。

**根因与生产修复。**

- 合并错误：query hit是compact ordinal，bounce request.source却被后续validator当physical slot。原Cornell ordinal0..7/physical1..8，静止512帧175个隐藏rank1全部real0，每帧被退休/重建。receiver publication增加4N反向目录，estimator同binding8读取immutable lineage与精确反向physical，全部依赖/源槽不截断。正常Raster request仍physical，query内部仍compact。生产最终运行240个rank1全部real>=261、fault0，身份与真实physical一致；不是把失败染黑或增大历史权重。
- field接缝：有合法fine支持却按receiver到allocation sphere的距离把fine压至0.001；稀薄coarse支持归一后主导能量。改用真实radial mass×maturity的层间剩余权，保持完整归一、原半径/normal/双plane/11lane与合法黑。数值oracle新增两个成熟非恒定接缝receiver，独立f64推导，不只改旧期望公式。
- continuation只查center/single bin，合法邻cell支持丢失。改同radius1scale的27cell×9折叠bin、每cell一个合法代表归一，读immutable previous A0并核当前lifetime/version/epoch/全11依赖/双plane/normal，允许rank1；无支持仍发原有界请求、保Le/direct。没有A2反馈transport、新sample、binding、dispatch、screen history或frame submit。

**实际改善与未改善。** `.local/validation/scgi-convergence-{baseline,support-fixed,identity-fixed,final}`保四轮数据；前三轮各1375frame，final为包含反向目录最终布局的688frame多跳重跑。原512帧continuation3327/2850hit（miss14.337%）；final3803/3791hit（miss0.316%）。同终点14400个真实receiver green相对stop128差P50/P95由2.921%/7.135%降至2.379%/3.769%，最大36.925%→12.724%；仍明显非零，不能称即时稳定。final运动终点field覆盖99.9996%、stop128为100%，valid-zero0；静止warm512覆盖99.7975%左右，仍有少量真实支持缺口，不放宽拒绝。静止16帧lumaCV P50/P95由0.1464%/0.7538%变0.1610%/0.7741%，**没有证明降噪成功**。中间identity-fixed多跳相邻同surface green最大跳变36.33%→22.51%，P95未普遍改善；低频块仍存在，不以最大值改善宣布无块。

最终固定world代表2556个在move29→stop128保持同slot/lifetime/version；rank0的A0/A1/A2 green变化P50约2.96%/2.02%/2.39%，说明剩余爬升已经在world estimator，不是单纯screen覆盖或FSR拖影。floor A1→A2滞后512帧P50/P95约3.31%/5.83%，仍有时域延迟。新单跳84实际点×131072方向的独立f64原GLB三角形L1积分，A0/A1/A2 RGB RMSE约0.04416/0.02164/0.02157；A1确实降低部分方差但有空间偏差，不能以滤得平滑当truth，也不是全场多跳reference。输入/CSV/exe保`.local/scgi-r11-oracle-*`，C++独立积分沿R10只作分析，不是生产算法。

**被否决的候选。** A2独立32B/patch moments虽然把A1→A2滞后压低，但同pose运动差P50/P95恶化到3.22%/10.50%，单跳也恶化；已完整撤回allocation/算法，原A2保留。另试continuation cell AABB/plane预拒绝，24个独立边界/large/tilted/thin/HDR/身份case通过，但探索中hemisphere_hits约3.55→3.18ms、整帧pass之和反而24.57→26.21ms，跨run/热态不够证明收益，撤回生产候选；不以减少map读推断净提速。失败/候选数据保`scgi-convergence-post-fixed`与`scgi-convergence-cull-final`，不能与final生产截图混称。下一轮若优化搜索，需相同输入配对测量，不能删支持或薄面资格。

**成本。** snapshot新增4N bytes反向目录，Cornell每publication32B；包含旧screen/Gather/retiring lease，query admission按完整helper字节分配、Gather按实际buffer.size staging，未上传112N空record。continuation最坏Uhemi×C×27×9map（正常命中层及合法bin早停），明显ADD随机读/ALU；所有其他预算不变。GTX1650Ti4GB/581.42/Chrome156非隔离桌面约87°C，24帧pass GPU时长之和P50/P95：只读HEAD基线21.76/33.65ms，final720p24.57/25.88ms；基线缺工作，不能称等工作量性能比较。hemisphere_hits每帧median约0.262→3.545ms，lookup约5.73→5.79ms、A1约1.38→1.53ms，新增支持搜索是明确成本。final1080p52.33/103.32ms，lookup16.09ms、Native13.44ms、hemisphere_hits5.12ms；尾部不稳定，非热稳PERF/非FPS，不声明提速或4GB复杂全效果。只读baseline replay仅在独立diagnostic Vite load hook用git show，不改工作树或增加production A/B。

**集中验证。** engine/Cornell typecheck、新鲜test build、33项直接SCGI合同通过。真实GPU串行：新增continuation24case含非恒定SH、负坐标/边界/large/tilted、全部11依赖/max-u32、thin、normal、epoch/version/invalid、HDR1e30、valid-zero与poison current A0，独立f64误差约1.1e-7；estimator89提交含新增真实bounce physical-slot断言、原Le/fixedN/unknown/alpha/abort/retry；r6 24576通道/21world seed/跨segment motion与physical17/3/hole；filter四A1/A2组合、1089分片、成熟fine/coarse接缝、HDR与原身份/plane；Gather signed/HDR/fixedN/目录/复用；multi-view私有产品与单world写；完整scgi-production29帧含4096×2160、full/stripe/remap、满16SSBO/16sampled、VT/太阳/SSSR/AA、focus/real camera、pre-submit abort/retry、resize/device recovery/scene switch均通过。原403来自harness非允许资源请求但数值runner成功，未吞GPU/page失败。CLI首次误传`--timeout420000`在启动前拒绝，保日志并用正确`--timeout 420000`完整重跑，不当GPU失败。

1080p combined+AA原zoom完整15pose/454frame，z18→95→18，field覆盖最低99.4327%、最远同值，各pose unsupported0/focus[0,7,0]，page/GPU error0并dispose，保raw/display/field/valid-zero截图。拉远未整片褪光，但图片仍有不均匀低频块和边界噪点，主表面点光阴影缺口未动。没有Unity Compute同条件、全场多跳path-traced truth或正式热稳性能资格，不把该局部错误闭包称最终画质修复完成。


R11收口补充：Cornell source/cooked identity再验仍8实例/290tri且flags不变；当前UI/lifecycle smoke覆盖所有debug view、Gather/AA/AO、GI disable/re-enable与resize/dispose，实际139帧capture后最终检查通过。首次独立server使用5183端口已被现有进程占用，未终止用户server，诊断新增可选origin/tag后改5193并原完整脚本重跑，保`.local/scgi-r11-ui.log`与`scgi-r11-ui-retry.log`。final production已撤回cell cull候选；新鲜build下continuation24case/estimator89提交再跑通过，候选边界case保留在当前oracle而非生产分支。修改文档直接链接均存在；无恢复退休治理CLI。当前仅局部错误闭包完成，剩余噪声/低频偏差/收敛与性能目标明确未完成。


## 18. SCGI R12 固定点估计器与配对搜索（2026-11-01）

**范围。** 基线`b9ff02d5`。用户要求继续修低频块/噪点/运动慢铺，不增加模糊、历史或采样；固定世界点独立误差与同输入搜索成本必须分开。本轮只闭合既有SCGI transport支路/输出响应/搜索执行，不改模型、灯、曝光、voxel、K/Q、主视图阴影或其他renderer owner，不推送。设计§17与来源账本记录Local/Reference边界。

### 固定点证据与参考纠错

`convergence-instrument::fixed`在原Cornell720p、warm128后锁84个rank0代表（7实例×12），连续256个真实生产提交保存slot/lifetime/version/position/full依赖、raw/A0/A1/A2/variance/count/fault，任一变更不能当同点；追加half receiver、HDR/field/coverage/confidence与运动多视图。原single/multi各128+256帧，未动生产预算；patch.sourcePhysical与所有query身份沿R11。诊断曾在hemisphere reduction后/connection前copy cohort，独立拆出发光/环境与旧punctual重连接；最终实现已没有该分支，临时注入不进production。

独立f64原GLB三角形262144方向/点的单跳L1卷积，输入在`.local/scgi-r12-fixed-input.*`。发现R10/R11旧C++调用普通closest来测试shadow，错误把CastsShadow=false表面也挡光。新`validation/labs/scgi-cornell/single-bounce-reference.cpp`仅shadow过滤原casts、transport保完整surface，无新光/厚墙，原100cd/[0,13,0]/range100/Unlit语义；重跑参考与已校正临时source的84点CSV逐值一致0。旧truth/数字保留，不追认为过去物理结论有效。`reference-input.mjs`可从固定diagnostic提取原scene全部三角形与点，`analyze-fixed.mjs`逐帧assert同身份和raw有效后计算误差；仅单跳，不是多跳pathtrace truth。

旧punctual池+重连独立重放几乎逐值匹配GPU，但强长尾/零贡献比例高（一个实际点256帧203次零，另点峰值约20），数米patch之间的估计误差成块后沿多跳扩散。固定84点原raw RGB RMSE0.0641564、bias-0.0408226、平均时间方差0.322924；A0/A1/A2 RMSE0.0587645/0.0503400/0.0496657。不是仅Native或FSR问题；fixed多跳即使身份/coverage稳定仍在爬升，不能把move/stop差全归camera。

### 生产切换

punctual整体从light-origin pool/reconnection切为半球命中点next-event estimation。固定读取pbrt-v4 `b4ce9687e6c695f5582997c61b0c66cf064bdb4a` Apache2.0 `cpu/integrators.cpp::PathIntegrator::SampleLd`/LICENSE，仅行为Reference；本地复用Gather原CDF/light incidence、Native diffuse与现有exact query阴影队列，非复制pbrt框架/UCL翻译。每实际hit一份全光源CDF采样，正确1/PDF、point/spot/finite-radius/range/angle、shaded-normal/material/underlayer，有限endpoint shadow/alpha/VT/unknown保留；directional/physical独立全量，完整fixed hemi N含nohit/occluded零，不重归一成功数。删除pool192B records、light-origin/connection dispatch与公开lightSamples/connectionSamples全部消费者/UI/fixture。每patch attempt serial按真实hemi N推进，失败继续/abort不推进；source/material/geometry invalidation与immutable previous-A0不变，无新submit/binding/screen history。

同原84代表最终`r12-closed-fixed` raw RGB RMSE0.00801043、bias0.000527406、时间方差0.208271；A0/A1/A2 RMSE0.00975673/0.01394054/0.01526139，输出偏差仍非零，不能由单跳外推全场多跳精度。A1 footprint/radius与Native4tap原样，不靠额外blur。原hemi2+connect2+pool128变hemi2+最多每hit一个anyHit shadow，积分方向不增加；query材质重连被geometry shadow替换，无盲增采样。

搜索仍完整27cell×9bin与原精确11lane/normal/plane/radius/version/epoch，改成先做便宜几何资格、后读取lossless依赖tuple；候选顺序、归一浮点运算未变。独立diagnostic在真实hemisphere query完成之后、shadow前冻结同world/previousNumeric/paths/scratch/snapshot，`search-replay.mjs`对identity-first与geometry-first用同2048path交替AB/BA24次GPU timestamp、每lane逐bit相等。两轮warm22pair median约1.138624→0.804896ms、复跑1.130768→0.797488ms，约29.5%搜索kernel减少；不拿跨frame/world变化当同输入加速，非整renderer正式PERF。路径仍含真实物理miss，不减少bin/cell，失败/薄面资格不松。

### 时域候选裁决

双均值差的白噪声方差系数 `g=(1-s)/(1+s)+(1-l)/(1+l)-2(1-s)(1-l)/(1-sl)`，s=.91/l=.995时g=.0401079114，提出drift variance统计域校正，常数和history长度不改。A0+A2同时改的`r12-response`运动差虽P50/P95降0.462%/1.761%，但fixed single A0 RMSE0.01830/bias0.01309（原NEE0.00858/0.00210）恶化；改读previous moments的`r12-lagged`更糟，A0 RMSE0.06749/bias0.04754。两者已撤回，原数据全留。不能以更快铺光接受偏亮；QMC/AR输入不满足白噪声最优假设，不能只靠公式宣布修好。

最终A0完全保源派生公式；仅**输出A2**用`scgi_post_temporal_weight`统计域校正，A1→A2而非反馈transport，0.91/0.995/0.25/count/seed/failure/epoch保留，filterEpoch6。无新moments/history/dispatch；常数ALU折叠。最终单跳同点A2误差0.01526，原NEE+A2为0.01750，未以运动收益掩盖A0偏差。最激进0.46%数字不归最终实现。

### 画面、运动与成本

`.local/validation/scgi-convergence-r12-final`1375提交验证NEE+搜索但原temporal，`r12-post-only`688提交为最终多跳/输出响应；`r12-closed-fixed`773提交为最终固定点single/multi；每pose严格one frame，原AA-off/world-only隔离，保A0/A1/A2 atlas、raw HDR、field/coverage/valid-zero/confidence/display。较R11 final同终点14400probe green变化P50/P95/最大2.379%/3.769%/12.724%→2.275%/3.075%/8.612%；静止16帧lumaCV P50/P95约0.1610%/0.7741%→0.1528%/0.7177%，稀少边界最大CV仍约60%，不宣布无噪声/无块。最终stop128覆盖100%、valid-zero0，warm512约99.7%有少量真实支持缺口。

固定多跳84点仍有raw/world上升：128→384采样阶段A0/A1/A2的代表green末首变化中位约7.70%/7.30%/8.31%，已不是纯screen补全；当前previous-A0 Jacobi＋源A0长期统计仍有限收敛，尚未解决所有移动慢铺。最终图片保显著低频不均匀与薄边碎点，不以coverage或平均变亮替代画质验收。主视图point shadow未实施，three仍仅场景。

GPU必要工作：移除192×poolN（Cornell24576B）与pool/重连接closest及相关dispatch/parameter，换每hit≤1个finite anyHit punctual shadow；相同binding10SSBO/2uniform/2texture/1sampler，所有新整数域创建前检查。最坏hemi×(physical+directionals+1)候选按batch完整drain，0/50/100%hit0/0.5/1倍实际compact punctual，0%空窗口仍有编码税；没有削减geometry/material/alpha范围。GTX1650Ti/581.42/Chrome156、非隔离桌面热态探索，24帧GPU pass之和R11 P50/P95=24.57/25.88ms，最终20.68/21.43ms；hemisphere_hits3.55→2.45ms（搜索＋实际输送不同，只有冻结replay才纯搜索比较），lookup5.63ms/A1 1.48ms。不能冒称热稳FPS、Unity等价或复杂4GB全效果；最终1080正式成本仍未配对资格。

### 集中验证与失败保存

engine和全examples typecheck、新鲜test build、33直接SCGI合同通过。GPU串行：estimator93提交保原环境/emission/normal/unknown/HDR/finite-ray/alpha/inside/固定N/abort-retry/多窗口，新增两同位置punctual随机选光PDF恢复精确双倍能量；独立area second-moment换receiver hemisphere测度，未放宽容差；temporal16组90帧/HDR1e30/seed/count/失败/abort/QRNG+A1原语义，post期望用16384项独立impulse平方和而非生产闭式，最大相对误差1.64015e-6；filter所有A1/A2组合/observer/identity/thin/segment/HDR；continuation24case；Gather47帧signed/fixedN/高spp/route，满绑定materials17帧、multi-view单writer、完整production29帧4K/full-stripe-remap/VT/MASK/normal/sun/AO/SSSR/AA/focus/abort/resize/device loss/retry通过。

1080 combined+AA zoom15pose/454frame，z18→95→18，minimum/最远coverage99.4630%、unsupported0、focus不漂，无page/GPU错误，source模型再验8instance/290tri flags不变；UI全部debug/AA/Gather/AO、GI开关/resize/dispose smoke通过。没有为未变化功能重跑全库或Dungeon。原失败保存：首次WGSL用保留词target，编译scope明确失败，改名后同oracle成功；旧endpoint-reconnection测试的构图在NEE下光源位于hit背后，不应发shadow，用真实zero-response断言，遮挡语义由point/spot生产控制和满场参考保留，不能简单删失败；旧reference shadow flags错误、新A0响应偏差、lagged恶化均留。所有runtime report/frozen input/kernel候选在忽略artifact，不提交GB级raw。未获得全场多跳pathtrace truth/Unity Compute同条件/正式PERF，剩余质量目标不标完成。


R12终审：删除退休pool阶段的host参数key和window_count分支，单production只剩hemi窗口/真实shadow窗口；128B uniform的旧lane明确reserved，不造旧profile桥。精确同语义的新鲜build后estimator93提交与完整production29帧重跑通过，10直接相关host合同再验通过；其余未受影响GPU结果不重复冒称新覆盖。固定参考输入生成器复现全部290triangle逐值一致，独立C++重新编译/运行84点262144方向与修正truth逐值一致0。新增diagnostic README给出fixed/reference/search复现命令；raw/candidate数据仍不提交。


## 19. R13 执行架构重构提案（2026-11-01）

### 19.1 本轮交付与授权边界

用户授权“重新审查并设计完整方案”，明确不调用设计skill、不使用子agent、不降采样/关闭效果。本轮只改设计/执行/来源记录与独立诊断，不修改生产shader、preset、Renderer或资产。实际实施必须取得后续授权；该段为提案时事实；后续R13-Q授权与实施结果见§19.6，R13-S另获连续授权。方案唯一依据是[设计§18](../design/eengine-scgi-reconstruction-2026-10.md#18-r13-提案scgi执行架构复审与重构2026-11-01)，原R4-R12结果/失败/残余质量不改写为通过。

复审基线`bc50a6398d1328c959c13d8373aa3defaf910293`+当前Sponza工作树。已读直接生产owner：Estimator/Layout、QueryScene/Arena/Blas/Traversal/RayCount/HitWork/RouteWork、BvhBuild/Layout、Cache/Runtime/Invalidation、Filter/Anchors/NativeWindow、Gather、NativeSurface/ExecutionBins、GpuQueryMaterialPublication、GraphicsContext、VT，以及直接shader与source ledger。没有因文件名跑无关测试或修旧ABI。

### 19.2 新鲜研究与验证事实

- 复用同日完整Sponza测量：原全需求720p GPU407.90ms、query289.28ms、hemi_hits38.16ms、A1/lookup22.7ms；逐pass诊断与原失败保[性能报告](../performance/2026-11-01-sponza-integrated-audit.md)。不再重复长warm作为设计前置。
- 重新获取固定RadeonRays intersector/common/top-level与license、TinyBVH TLAS/BVH4/CWBVH与license、pbrt aggregate/workitems/OptiX与license、Wicked coverage/interop/denoise与license；Unity既有pin研究文件SHA逐项核对。manifest在`.local/research/scgi-execution-review-2026-11-01/manifest.json`。没有构建或测量上游工程，没有提升adoption。
- 新鲜GPU作业`execution-review-rays`：原完整Sponza130帧warm后冻结21556条真实ray，分别B1024/8192/32768，含同样diagnostic route计数、8轮轮换去首轮。GPU median110.7048/26.795456/23.904256ms；25398 route invocations、6637709 node-loop、133213triangle、1212coverage tests每组完全相同；18959实际hit的全部96B Native和全部result逐位一致。1arena/144shard/2coverage route/3program bins，证据只限closest链/此冻帧/未满VT需求，不证明shadow或新stack。
- `.local/validation/sponza-perf-execution-review-rays/result.json` passed，page/GPU errors空；textureOwnerZero true、geometry total0、完整ResourceAccounting0。末GPU86C/1845MHz、thermal flag Not Active仅末采样，不是全程热稳。独立server5194/隔离Chrome退出，不触碰用户浏览器。
- 源码+旧稳态账本确认static BLAS51451132B和copied shared arena51483648B同时保留。它是新设计内存项，不宣称已测出对帧时的独立贡献。

### 19.3 授权后单元与停止点

| 单元 | 连贯交付/全部consumer | 必须删除/替换 | 验证与收口 |
| --- | --- | --- | --- |
| R13-Q：完整query与transport执行闭包 | typed大域slice/逻辑ID/确定性reduce；RadeonRays binary显式栈+完整MASK/finite shadow；shard TLAS leaf直ref；canonical AS pages+candidate/refit/lease；Estimator与Gather所有query种类同切；FrameGraph/capacity/错误/提交/退休 | parent-return/descriptor搜索续链、old QueryBatch/Traversal所有consumer、240B重复path、per1024全流水线、static BLAS双常驻副本、窗口immutable Map组；不保运行时A/B | 源kernel→本地source map；冻结closest/阴影/geometry/Native/feedback集合、deep stack/溢出证明、多arena/MASK/tie、fixed-N/raw/serial/abort、canonical页cold/update/retire；新鲜build后真实Sponza与Gather/多View/取消；单元末报告成本，停在R13-S前 |
| R13-S：支持搜索/重建执行闭包 | 96B support读产品、当前cell occupancy、统一完整候选helper；seed/continuation/A1/field/debug统一支持读取，Gather继续消费同field，不加新的world binding；Native正常tile halo；确有收益的合作map读取候选 | scattered304B身份先读、多reader重复变体、逐窗新groups；保原数学，不删任何资格/tap/radius/历史 | 同frozen world/anchor/paths逐bit、全部11lane/薄面/接缝/HDR/valid-zero；producer+consumer总时间及0/50/100%cell/demand，原fixed点/move/stop/全route；read-view/occupancy/合作候选各自含producer不盈利则不采用，不留下常规高税/双production owner；停在R13-I前 |
| R13-I：完整集成/宿主观测与资格 | 稳态同步prepare/immutable slab/role组缓存；有界coarse全GPU计时+完整accounting；原Sponza/Cornell/全部直接consumer/resize与资源峰值 | 假CPU即时调用解释、漏SCGI GPU总数解释、GraphicsContext枚举冒充total；不扩大VT owner职责 | 冷/满VT/满cache/运动、Gather开关/多View、scene switch/release/reload、abort/retry/loss/recovery、720/1080能力；同输入局部和同条件全链分别报告；原1080 resize OOM未通过不得关单；结束后停在后续模块边界 |

R13-Q虽较大，但query owner不能先让Estimator用新query而Gather保旧query。内部可先独立完整构建/编译/冻结验证，再原子切所有production消费者；稳定边界只有一套ownership。不把AS重复去除变成仓库通用allocator重构，不为恢复旧测试增加adapter。R13-S不以“先恢复源4/6/2tap”通过性能；若本地支持表示不能以同数学达到成本目标，提交具名替代表示及独立质量证据，再由用户确认，不自动换算法。

### 19.4 验证顺序与失败合同

实施开发中仅需编译/小oracle；Q/S各自产品连通后集中审查和少量相关语义/生命周期验证，最终I统一完整场景。GPU作业串行，不每patch全Renderer跑一轮。保原始失败，按validation/能力/数值/画质/成本/环境分类；不因为更快就放宽coverage、物理miss、身份、normal/LOD或HDR断言。

Frozen执行等价与现场性能分开：栈改变遍历顺序要求closest stable tie，不把anyHit任意endpoint当稳定identity；纯重排/布局逐bit，同浮点公式变化先独立f64说明合法边界差异。新场景query feedback必须保集合和unknown语义，不以减少query纹理需求作弊。hot支持mask producer/shadow scatter/参数copy/clear均算完整GPU成本，不只测节省的kernel。

正式热稳全Renderer P50/P95仍未完成；探索成本在真实场景先报告，不以预算有界宣称速度改善。固定K/N/同sampling response/完整能力不动；依能力更小T可以完整多slice drain，不是降低quality。32MiB transport预算需详细resource/descriptor planner证明，极大Program/arena/View/Gather/旧新transition另账，不作4GB保证。

### 19.5 本轮文档/诊断收口

本轮把设计纳入现有唯一SCGI设计§18、步骤和实际研究纳入本文§19、来源映射纳入renderer账本；没有新增第二套current设计/执行authority，也没有把domains事实改为新架构。诊断新增可选完整route计数与32768全域replay，不改变默认2-size复现；语法/格式、manifest SHA、引用/本地链接和成功artifact release断言集中核对。无生产实现变化，所以不重复生产typecheck/build/test或旧GPU oracles；新stack/AS/page/read-view尚未编码，相关性能/正确性只能在后续授权实施验证。


### 19.6 R13-Q 实施收口（2026-11-02）

用户随后明确授权完整Q、全部consumer同切，不减采样/关效果；2026-11-02继续授权Q提交后实施S，官网原型`prototypes/`属于用户、不纳入提交。生产唯一query接口为`ScgiQueryExecution`，Estimator closest/visibility、Gather geometry-only/visibility及直接诊断/测试统一消费；旧`ScgiQueryBatch.ts`删除。`ScgiQueryTraversal`现为新owner内部的阶段编码器，不保parent-return或旧query fallback。

- RadeonRays固定pin的near-first child-pair/explicit far stack移植到`scgi_query_scene.ts`和`scgi_query_stack.ts`：WG64、每lane16热槽、136-word checked storage spill与TLAS sentinel；严格zero-direction/finite/parametric t、MASK和stable tie原样。真实GPU穷举64lane×depth1..136的push/pop/partial refill/overflow/empty；额外第137次push明确拒绝，不覆写。合法两棵depth64树的pending far≤128＋sentinel，136留裕量；错误不是physical miss。
- `ScgiQueryBlas`复用既有OffsetAllocator，device canonical page拥有稳定descriptor/node/triangle范围；仅submitted精确cut/Product来源可共享，末lease/fence后退回，无idle payload cache。`GpuScene.queryGeometryKeys(command)`从同一admitted CPU shadow构建完整instance×shard域，不读GPU、不按可见实例裁剪；GPU仍做material/active/domain资格与实际count。TLAS保存完整16B叶ref，world bounds来自shard root；材质阶段直接descriptor+page scratch，删除搜索和分块顺扫。一个有界shared build hierarchy按实际header/nodes/links/references发布；build-only资源在build fence后退休。
- Native hit只保一份96B，path240→64B，完整semantic identity仅continuation需要时从publication恢复；closest ray/result随后被visibility复用。每光源phase≤T候选、GPU压紧ticket、logical path/sample不变，逐phase/逐sample原序加法。无punctual snapshot不发假phase，CDF只在revision/采样策略变化时更新；abort不提交key。Runtime删除无人消费的ray/result/payload预留，只留64B cache/seed args。`batchRays=0`为公开auto（默认与quality preset均auto），正值仍是物理ceiling；不是改N或selected数。SponzaT32768、transport实算28248560B，1closest＋1太阳visibility、保守42encoded dispatch预算；没有宣称所有profile都受32MiB硬总额保证。
- Estimator用一次immutable parameter slab＋ordered copies与有限publication-role组缓存，不再逐window Map/group；FrameGraph导入真实scratch/cache args/transport。Gather复用同执行器及串行stack scratch，保全部D/Gram/signed residual/history。

**验证**：engine fresh `build:test`、Sponza typecheck/build通过；31项直接SCGI合同/生命周期通过。真实GPU Query（137ray、81层MASK、multi-Product/multi-arena/tie/empty/overflow/update/refit/abort）、Estimator（fixed-N、非整除slice、NEE、HDR/normal/unknown/serial）、Gather、continuation24case（最大误差1.04063e-7）、production29frame（含resize/abort/loss/recovery）通过。最后stack提取仅共享同一生产函数，fresh build后Query深栈+全query重跑通过。`.local/r13-q-*.json`保原始结果。

Sponza隔离Chrome/独立5194、原262267tri/25material/69image与所有默认效果：`sponza-perf-r13-q-720-full`完整需求1314frame settled，GPUspan P50/P95=93.4325/243.1549ms，wall107.457ms、5s47提交约9.01FPS；203pass/276dispatch/99copy，query标签7pass合计P50=9.654ms、hemisphere_hits12.081ms、A1=12.368ms、lookup10.453ms。旧记录407.90/416.28ms、1740pass/1813dispatch/845copy仅作探索跨run对照；未做同热稳交错A/B，长尾仍明显，不提升正式PERF等级。canonical page52470016B，query总54083344B（旧106130884B），包含未用page容量，非只报live payload。剩余支持搜索明确交S，不隐瞒9FPS仍未达到实时目标。

`r13-q-720-retry-freecommit`冻结21706真实ray：B1024/8192/32768的result和18918实际96B hit逐bit差异0，计数全相同25597routed/2053633node/136731triangle/1113coverage，GPUmedian36.9130/7.2202/3.97094ms。与旧21556ray输入不同，不能据此单独分配新stack提速或视为旧新等价；新shader数值由独立brute force/语义oracle验证。`sponza-r13-q-lifecycle-isolated`passed/errors空，覆盖GI切换、各debug、完整效果恢复、Gather、arcade/upper/motion、720/mobile resize、release/reload/cold cancel；texture/geometry/accounting最终0。画面已查看，阴影区偏暗/低频不均和有限收敛仍存在，不冒称画质全闭合。

**原失败与修复/缺口**：保留reserved WGSL `ref`编译失败→改名；accepted helper参数错位导致unknown→修正并重跑；immutable slab缺COPY_SRC→修正并重跑。AS page size-class尾部不足多开整页→加最大shard有界slack、103332864→52470016B；descriptor独立小staging→一个uploadRegions。前三次Sponza冷启动CreateHeap OOM保留，系统当时commit余量不足1GB，修后更低分配仍失败，环境回升后同profile完整运行成功；不能追认前次通过或称OOM根因已完全关闭。既有1080 resize OOM仍未验证修复，归I。`scgi-query-cut`在fixture decoded-bounds校验、`scgi-query-vt`在旧TextureResidency fixture初始化先失败，均未到新query，不伪称通过、不为恢复旧fixture改生产。满16SSBO Native+VT实链由production与Sponza覆盖，专用fixture仍是明确缺口。

Q没有support read-view/occupancy/合作候选或tap/数学改变；接下来仅按已授权S实施并独立裁决，停在I前。


### 19.7 R13-S 支持搜索与重建执行（2026-11-02）

按用户连续授权Q提交后实施S；Q commit=`b942722c`。不调用设计skill、不使用子agent、不接触用户`prototypes/`。先研究固定WickedEngine `df44c3db4c4927492bc9c791eac715d98d7ed091` MIT `surfel_coverageCS.hlsl`的group cell vote/shared候选加载与完整tail；仅Reference，不复制其时域skip/amortization、moment/clamp/blur。Unity仍UCL Reference only；本轮不改变源或Local支持数学。

**生产切换**：`ScgiSupport.ts`/`scgi_support.ts`拥有单producer cell mask与统一oct fold，buffer由Runtime scratch分配/retire；Cache rank0后与Filter rank1/A0后完整build。world-seed/Estimator continuation/A1/half/debug全部消费同current topology mask；非空cell的原资格/顺序/权重不动。Gather保原half field consumer，无新增binding。未采用96B hot read-view、合作邻域缓存、geometry-first filter候选（稀疏小益、满占用不稳）或Native新cache；radius5 halo/4tap＋11miss recovery完全保留。Filter immutable参数slab和有限role组缓存替换逐segment参数组，真实资源/提交/abort语义不变。每View165984B，writer2dispatch/observer1；每次mask完整写域，无stale/history/CPU可见性控制。

**独立候选实验**：`validation/labs/sponza/support-replay-instrument.mjs`仅注入隔离浏览器，不是运行时fallback。在原完整Sponza131帧warm后，于实际A1/field/hemisphere_hits输入边界冻结world/scratch/anchor/96B hit/64B path/previousNumeric/receiver，反向交替执行同输入，比较world/scratch/control/field完整u32输出；计时包含每个候选的producer＋consumer，reset/copy/readback在区间外。Native immutable材料publication借原只读对象，暂停场景且持原owner，不偷偷给生产加COPY_SRC。未缩最终场景，early replay不是全纹理需求暖态。

`.local/validation/sponza-perf-r13-s-production-frozen-2/result.json` passed/errors空，10轮去前2、median ms（每行含一次build，故比真实A1＋lookup共享一次build更保守）：

| 冻结cell模式 | A1原/occupancy生产 | lookup原/occupancy生产 | 96B hot裁决 | 合作lookup原输入/occupancy叠加 |
| --- | --- | --- | --- | --- |
| map全部清空 | 1.41096 / 0.41554 | 4.19541 / 1.83626 | 1.44981 / 4.22501，亏 | 9.44654 / 2.62990，亏 |
| 原map清空偶数cell（不是声称50%真实占用） | 4.56288 / 3.19338 | 6.89973 / 5.03915 | 4.58296 / 6.93907，无净益 | 14.42304 / 9.65154，亏 |
| 原map完整保留 | 6.91130 / 5.07842 | 9.38594 / 8.05477 | 6.91331 / 9.41158，无净益 | 18.82214 / 15.42739，亏 |
| 合成所有entry live/generation匹配（重复patch映射的压力域，不冒称合法源场景） | 52.73115 / 54.27058 | 43.85280 / 44.35549 | 不稳定/无整体净益 | 66.17174 / 68.57486，亏 |

所有输出逐bit0差异。hot＋mask也未赢mask单独版本，不为显式96B stride好看而常驻。合作候选为64lane、每cascade 27×16完整ref的LDS加载，超共享域照原global完整tail；无跨WGbarrier/未减少candidate，读取与barrier税导致失败，明确拒绝而非移植donor整效果。原masked input大约A1净省26.5%、field14.2%，不能把全部proposal宣称成功。full stress证实mask并非所有工作集稳赚，记录边界而不是放宽验证。

`.local/validation/sponza-perf-r13-s-transport-frozen-2/result.json`最终生产param绑定下，16轮去前2，同Native hit/previous/world实际样本，hemisphere_hits原7.7342→含mask build4.8318ms，Estimator arena输出逐bit0差异；A1 6.9131→5.0736、field9.3261→7.9947。该run也重现hot无益与coop亏；不是仅看layout字节或跨帧总时间。`geometry-first`候选另测稀疏A1约5.17→5.03/lookup8.07→7.80，但full stress无净益/波动，未进入生产；原R12continuation geometry-first不撤回。

**集中验证**：engine fresh build:test、Sponza typecheck/build、21直接capacity/ABI/abort/loss/resize/observer合同通过。GPU filter新增全写域mask oracle（空/全16bin/stale generation/inactive/high u32 ID）与16×9 oct fold独立CPU对照；filter全部A0/A1/A2组合、HDR/valid-zero/thin/segment通过。continuation24case、anchor、93提交Estimator、Gather、production29frame、multi-view通过；参数组切换后production/Gather/multi-view新鲜build再次通过。R6实际Native24576case（原4tap/radius5、非恒定/薄面/normal/instance/HDR/invalid/provenance）与world-seed21case、非零segment seed通过；R5 16×90frame temporal/seed/HDR/sampling通过；anchor-publication exact lineage/motion/late mutation/abort通过。artifact `.local/r13-s-*.json`，没有称未运行的旧专项fixture通过。

完整Sponza `.local/validation/sponza-perf-r13-s-720-full`1314frame settled，原262267tri/25material/69image及Bistro效果不改，query仍54.083344MB，GPUspan P50/P95=79.777792/134.908512ms，wall90.0517ms、5s52提交约10.00FPS；205pass/278dispatch，mask两pass合计P50约0.420ms，A1=10.497ms、field9.286ms、hemisphere_hits6.136ms。与Q93.43/243.15ms跨run仅探索，不具热稳同条件资格，仍远非60FPS/全部性能闭合。图片保阴影偏暗/低频块状，不以变亮/coverage冒称精度。Cornell原8instance/290tri多跳688frame（warm512/静止16/逐pose移动30/stop128），warm coverage99.795%、stop128100%、valid-zero0、errors空，实际HDR有限、隐藏rank1代表积累真实cohort；截图/原量化结果在`scgi-convergence-r13-s-move-stop`。未重做独立pathtrace truth或把S当数学修复。

`.local/validation/sponza-r13-s-lifecycle`passed/errors空：Gather切换、所有debug/效果恢复、arcade/upper/motion、720/mobile resize、release/reload/cold cancel；textureOwnerZero=true、geometry总0、accounting最终0。prod GPU另有loss/recovery、multi-view唯一writer、abort/retry。1080 resize旧OOM、正式热稳性能资格与完整同机上游比较仍归R13-I，未因720通过追认为已修复。

**原失败**：诊断第一次拷贝UNIFORM-only缺COPY_SRC，改为原参数CPU字节复制（后续稳定参数range本身COPY_SRC）；合作无producer时auto空layout错误，修正为不创建空producer；大诊断readback累积导致进程中断，改每stage和每次下载及时destroy后完整矩阵重跑；production诊断误把紧凑mask producer绑定到旧hot-offset consumer导致逐bit失败，修正明确pipeline pairing后矩阵通过；transport误copy Native/material publication无COPY_SRC，改借不可变原只读binding，未改生产usage。原文件/失败均保忽略artifact。所有修复只在诊断，不删断言、放宽容差或减少工作通过。

S到此完成“实测裁决＋盈利机制统一切换”，不是所有提案机制都上线。停止在R13-I前。

### 19.8 R13-I 中止时的提交快照（2026-11-02，未完成）

用户要求停止开发后提交当前代码。本节记录中间实现，不将R13-I标为完成，不进入下一模块。没有减采样、关闭效果或改变Sponza默认profile；`prototypes/`未纳入提交。物理执行与成本设计见[设计§18.9](../design/eengine-scgi-reconstruction-2026-10.md#189-r13-i-集成执行与尺寸域退休2026-11-02)。

已写入：SCGI单闭包稳态同步prepare、Gather完整368B参数slab/dynamic offset与窗口组复用、extent epoch临时池退休、不兼容像素history的fence退休、多View canvas末尾呈现、已关闭command/查询构建引用清理、SSSR实际分配计账，以及基于CPU descriptor footprint的256MiB在途scratch背压。背压只限制同时在途帧数，空队列允许一个完整frame，不裁任何像素/方向/工作。隔离宿主增加两query完整GPU计时、固定revision单实现基线加载、独立buffer/texture创建销毁审计与Windows/thermal观测；强制GC仅保留为显式诊断，不是生产修复或验收条件。

阶段内验证：新鲜build:test与定向unit/contract多批通过；最终256MiB改动后`frame-completion-evidence`与`framegraph-executor`共18项通过（`.local/r13-i-admission256-unit.log`）。更早快照的production 31帧、Gather独立数值/abort/recovery、多View跨RAF/独立history/唯一world writer真实GPU通过；原始报告分别为`.local/r13-i-production-retention.json`、`.local/r13-i-gather-retention.json`、`.local/r13-i-multiview-admission.json`。它们不是最终全部源码快照的完整验收；一次multi-view因build过期被harness拒绝，未冒称通过。用户停止后未补跑编译、browser或性能测试。

性能只报告已完成窗口：同S基线`r13-i-baseline-a1`的完整720p、满VT后128帧GPU P50/P95=85.641216/264.784160ms；最新完成的`r13-i-ledger-b8`窗口为82.275296/231.673376ms。各次候选中位数约79--88ms，未完成交错热稳资格，不能认定稳定提速。Gather720 GPU仍约256ms；参数slab阶段CPU编码中位数约31.84ms降至15ms，GPU成本并未同幅下降。热状态约88--91C且降频active，系统提交量紧张；保留全部慢帧，不从最好一次升级性能结论。

**未闭合/失败保留：** 完整Sponza1080 resize在多次候选继续OOM；256MiB背压已将新域在途scratch从双帧约451MB降到单帧约225.5MB，仍在低系统commit下发生`A valid external Instance reference no longer exists`设备丢失，不能称OOM修复。`r13-i-ledger-b8`独立创建/销毁审计最终buffer与texture活账为0，但不证明driver驻留/提交压力或设备丢失根因已解决。`r13-i-candidate-b2`曾出1080/Gather图，之后多View报过期swapchain；已加末尾呈现及真实GPU回归，但最终完整Sponza多View/生命周期矩阵仍未通过。原始失败留`.local/validation/sponza-perf-r13-i-*`。最后`r13-i-gc-diagnostic-b9`被用户中止，未完成、未取得任何修复结论。未完成Cornell新鲜整合及最终多轮同条件P50/P95对比，不沿用S结果冒充I验收。

当前提交仅保存可追溯的未完成工作。R13-I未关闭，1080/长尾与全链验收仍待后续明确授权；不自动继续。

### 19.9 远程资产编译合并（2026-11-02）

用户授权拉取/合并/提交/推送，不恢复R13-I开发。合并本地`1cb1ec71`与远程`a36e645f`，保留双方历史。来源账本冲突保留SCGI与Offline Compiler两节，frontmatter使用实际存在的geometry function map及shared sun calendar。远程生产loader已切Release V2 / Image Product5，Sponza质量检查同步schema5、静态打包使用`verifyAssetRelease`并发射`release.json`，释放等待新异步dispose；不加旧格式adapter、不回退资产owner。

本地旧schema4离线包没有重cook，不能用旧产物证明合并后的Sponza可运行。合并只做编译/少量直接合同检查，不启动GPU、画面或性能实验；R13-I未完成、1080设备丢失与性能资格缺口维持§19.8，不由Git合并关闭。

合并检查：engine与Sponza typecheck、新鲜build:test通过；query cut/necessity、Model content、Release Range及command completion共23项通过，Sponza source与示例frame pacing共11项通过。静态build依赖新Release产物，未用旧包强跑；日志保留`.local/merge-2026-11-02-{contract,examples}.log`。

<a id="scgi-r14-results"></a>

## 20. R14 真值、影响列表与预算化缓存（2026-11-02）

用户连续授权四阶段实施，不要求无损。基线 `7055dd163a68136bd3bbfb01c77444c37ec30ce5`，保留进入本轮时用户已有的 Sponza/Cornell `prepare.mjs`、`assets/scene-info.json` 四文件修改，没有重cook/覆盖它们。无子agent，无主视图点光阴影改动，无额外production submit/GPU读回控制，无commit。最终源码哈希与具体运行结果另记本节定档，不从历史R13结果推断本轮通过。

### 20.1 独立参考与观测

新增 `validation/labs/scgi-cornell/path-reference.cpp`，f64 triangle/instance bounds、Lambert BSDF、NEE点光、cosine多跳、吞吐补偿Russian roulette；不包含cache读取。沿原Cornell GLB的geometry/transform/normal/Unlit albedo、castShadow和100cd点光、100距离窗口；黑环境；不是任意纹理/MASK/Native图的完整参考。第一段 uniform hemisphere 同路径分别积真实cosine与L1卷积，后续顶点均physical cosine。depth0是无偏RR，positive depth显式截断，4096安全界触发抛错不发截断结果。点光强度可独立设为0检查关灯残留，其中Unlit灯具仍是实际光源，不能把正确的非零能量当ghost。

`check-path-reference.mjs`不读生产shader或采样器：巨大unit-radiance半球积分π、任意instance17 emitter分组、背面不发光、独立两跳colored Lambert ceiling→unit emitter（depth1为0、depth2/8/0为π·albedo）通过。多跳原84点262144spp RR种子5与131072spp种子6差值RMSE0.006986，合并SE RMS0.007276；depth64与RR差0.005442，合并SE0.005823，差异在当前采样不确定度量级。depth8/16没有被当无限跳truth。

改造前固定84点、256真实提交：单跳L1表示误差RMSE0.049731，raw mean对physical/L1分别0.051091/0.008013，A2为0.051230/0.015283；多跳RR参考SE RMS0.004202、首段表示误差0.073113，raw physical/L1=0.180303/0.146423，A0=0.211397/0.180857，A2=0.231435/0.200771。**原L1 oracle通过不代表physical cosine正确，多跳缺失/模型反馈与历史偏差也不是单纯MC噪声。** 路径参考输出与原snapshot分别在`.local/scgi-r14/`和`scgi-convergence-r14-baseline-fixed/`，分析器不把unknown/未更新当0。

每帧观测实际selected、hemisphere/visibility rays、punctual可见/遮挡、continuation查询/命中、完整/失败cohort、cascade/rank/更新年龄、完整membership分布。另以实际world/index/moments对每个有效patch作独立f64 A1支持重放，分别报几何合格数、可见权重合格数和有效支持数 `(sum w)^2/sum(w²)`，不是把capacity当覆盖。连续灯变化用固定84点精确identity/位置/法线，在同一production command末尾加一个诊断GPU reduction，128帧之间不逐帧读回；submit/completion主机时间与提交帧数分开，不把串行调试readback间隙当交互响应。

`GpuTimingRuntime`显式`command-span` profile在native scope之前保留一个完整query interval，用两个compute marker覆盖实际command的copy/clear/Present；默认无该profile仍0 marker。`FrameQueries.commandSpanMs`与production scope sum分开，避免子pass重复相加。shared DevTools、Dungeon和Sponza UI改读完整区间；384 interval饱和不再漏掉尾部Present然后伪报总GPU。真实GPU饱和oracle验证两marker、8query/4interval例子、完整区间可用，native-only零marker、abort/map/device-loss既有语义通过。

### 20.2 冻结裁决

原Cornell真实A1/lookup/hemisphere_hits边界冻结world/scratch/anchor/path/hit/previous/receiver，不把随机下一帧当相同输入；index producer包含在每个consumer计时里，真实图共享build，因此逐stage相加是保守实验而不是整帧。保留三组原报告`scgi-convergence-r14-influence-{frozen-retry,direct-retry,direct-oracle}/influence.json`。

- **拒绝 exact-order mask candidate**：完整sphere count/offset/scatter再折成旧cell/bin四word mask，输出保持原算法（bounce原子ticket用完整record multiset核对），但producer+全部consumer更慢。不因dispatch更“现代”上线。
- **选择完整合格surfel列表**：不再每格/bin取第一代表或one-vote。Cornell局部A1约0.77→0.36～0.62ms，lookup约1.2→0.74ms，transport约0.48→0.365ms；这是短冻结探索，不是全场FPS声明。dense f64 A1 oracle覆盖27204 channels，最大绝对差1.062e-6，最多32 contributors；CPU不读旧map或新list，独立扫全live域。
- **遮挡单测不能代替画质**：完整当前4consumer为seed/transport/A1/lookup，补做0/50/100%原live输入的frozen replay；0/50是synthetic删owner压力，不称等质量。每次包含完整producer、全部输出资源恢复、不额外改变Native材料/射线输入。open-visibility候选仅实验，绝不进入Renderer；当前单跳84点它与有矩的A1 L1误差分别0.047209/0.047235，说明此处主要问题不是矩。没有以“加了遮挡”声称消除全部漏光。
- **裁决A1半径**：同一份A0、同84个点与262144spp参考，radius2 A1 physical/L1 RMSE0.070919/0.047235；radius1为0.058677/0.019217，原同输入A0 L1误差0.027536。含完整index build的A1中位约1.070/1.047ms，缩半径的主要收益首先是减少跨光照特征的bias，不能把它说成靠模糊降噪。最终默认选radius1，radius2仅显式spatialRadius选项；默认不分配或构建无消费者的wide list。候选数据在`scgi-convergence-r14-radius-candidate/closure.json`、`.local/scgi-r14/radius-decision.json`。

当前closure replay保留可复现入口`SCGI_CLOSURE=1`；原map/bin candidate脚本和R13 occupancy replay随表示退休。历史Git/.local证据保留；不为了旧fixture恢复`scgi_support.ts`、旧owner或逐文件生产模块混接。`SCGI_BASELINE`/`SPONZA_BASELINE`显式拒绝部分旧模块注入，需要旧基线时用完整历史checkout。

### 20.3 一次切换的闭包

`ScgiCapacity/Runtime/Cache/Support/Estimator/Filter/Anchors/Publication/Renderer`及shader、FrameProgram scratch、Native目录/窗口、Gather统一新owner：四exact-owner layer、完整membership、可选radius、4×4方向距离矩、完整previous数值、288B cohort、bounded U×N统计与divisor-aware屏幕产品。旧occupancy shader/消费者已删，map仍仅负责allocator精确地址，不是旧重建reader。

同一owner的revision必须取代旧版本，不趁空layer留旧历史；same-surface健康代表保持原位置，薄平行面/不同实例/材料可占不同layer。claim地址编码后不可在并发allocate时重搜，保持唯一writer；第五owner有界替换并计数，不伪称无损或无界surfel表示。更新沿既有priority/age/fair quota，未实现完整GIBS guiding、variable rays/surfel、自适应radius或D/B split。

MIT采用点仅Wicked固定revision的count/offset/scatter组织与hemi-oct/方向矩/Chebyshev³数学，完整source→local/差异/未覆盖与MIT notice见[来源闭包](../porting/renderer.md#2026-11-02-scgi-r14-来源闭包)。保16 bins、真实观测才更新、新生open、成熟0.02、bilinear矩、全部原拒绝条件；本地支持直径归一化防平方HDR尺度失控。没有复制Unity UCL源码，没有将SHARC误记MIT，没有称完整GIBS/Wicked移植。

出现过一个真实numeric错误：直接合格列表重建时GPU近似除法使`weight/(sum+weight)`略大于1，零blue通道变成-2.127e-9，严格L0合法断言正确地使whole-world fault256、field全失效。三consumer的凸组合权重夹至其数学定义域[0,1]，没有放宽合法断言/容差；新增HDR单零通道实际GPU回归。原失败与修复后连续32帧worldFault0证据分别保留，不以最初“无GPU validation error”追认为画面正确。

Cost Card最终规则：默认radius1 list108K bytes、头12·(R+4)³·C，对比显式radius2 list608K、头24·(R+4)³·C；default没有wide生产工作。新增world moments128K、previous双role256K、raw256U、cohort96U→288U；owner map/claims额外36·R³·16·C。每writer两次三compute-pass完整build、observer一次私有build；无新增transport ray，矩归约每射线16方向权重。删除重复field clear，并用poison-filled field验证每lane/invalid tail完整覆盖；仍有field→Native目录copy，没有宣称zero-copy。settings U/N/screenDivisor/radius都是明确质量参数，Native material/normal/MASK/VT/geometry full rate不变。

### 20.4 集中验证与真实场景定档

生产源码冻结哈希`fe867887ac8f72243fb02fa53b8dae7461aec12d49ccec1b6112292151709d88`。engine typecheck、fresh build:test与40个直接合同通过；Dungeon/Sponza/Cornell独立typecheck通过。新鲜真实GPU：

- `radius1-scgi-influence.json`：radius1/2共41472个独立sphere/AABB membership检查，dense64/empty/half32/reset、负坐标、halo、完整cursors；没有fixed tail截断。
- `radius1-scgi-filter.json`：全部A1/A2组合、immutable observer世界与field、HDR/零通道、moment新生/未观测/失败/成熟0.02/abort、poison field每lane、1089跨segment与289 quarter odd域。
- `closure-scgi-cache.json`：52提交，四同cell owner＋第五替换且其他三历史不变、材质revision、thin、rank1、U1公平、scroll、slot ABA、sticky fault、16385请求多层scan和abort/retry；radius-only改动不改变cache拓扑shader。
- `radius1-scgi-continuation.json`、`radius1-scgi-r6.json`：previous-only、thin/identity/HDR、24576 Native nonconstant/shaded-normal采样、world seed、物理洞；Estimator完整实际query/光照/previous边界另在`estimator-oracle-final.json`，没有用旧cohort96B伪造输入。
- `radius1-scgi-production-retry.json`：真实公开Renderer31帧、16storage+16sampled材质、MASK/VT/SSSR/sun/AA、full/stripe/remap、4096×2160完整域、场景切换、rigid/HDR变更、overflow完整DIRECT、提交失败隔离、resize/诊断取消、loss/recovery、query lease释放通过。180s初次超时原报告保留，重跑只增外部host等待到600s，内部语义/工作和断言未删；实际oracle约195.6s，不说原失败通过。
- `radius1-scgi-gather.json`：独立box/source公式、signed HDR residual、half与quarter full/stripe/remap bit-exact、period/freeze/运动/光变/abort/odd resize/loss；半率微场景566源点包含4shadowed/38metallic/4emissive，max source abs error1.02e-7，原32probe近场L1 paired RMSE0.05799→0.04678。该结果是近场残差参考，不是物理多跳truth。
- `closure-scgi-anchor-publication.json`、`closure-devtools-{core,command-span}.json`：原完整身份/motion/late mutation和abort、native-only零marker、完整计时饱和通过。全量场景多View的真实结果与最终档位记下文，不仅凭CPU mock宣称通过。

原失败分类：Query4旧测试source遗漏`queryBytes`、恒定纹理被当前合法compiler折叠导致满绑定fixture失去纹理、旧半率测试坐标/窗口容量和quarter小fixture没采到shadowed点，均迁移fixture而非删必须断言。完整source shadow语义在明确half fixture保留，另对quarter执行整条Native/Gather路由。原f32`.2²`不是精确zero variance，zero-variance fixture改用精确binary .25/.0625，不增容差。诊断frozen auto-layout不能二次作为显式layout、seed storage误标uniform、response shader用WGSL保留字，均保原失败后修诊断；不归咎production或吞错。

最终场景artifact、实测档位和仍未达成的目标随下面结果记录；仅本节列出的语义通过，不自动提升旧R13-I 1080 OOM/正式热稳对比或AAA画质资格。

**全量Sponza暴露的真实退休修复**：`sponza-perf-r14-radius1-qualified`完整五档成本均已记录、262267tri/25材质/69图完整且VT pending0；但随后reenable→多View发生D3D12 `SCGI/scene query trace` pipeline E_OUTOFMEMORY。该run不合格，保留errors/driver温度/VRAM与释放账。buffer/texture ledger最终0不证明driver PSO已退休。

查到并修复两条实际路径：（1）Runtime、Estimator、QueryScene/QueryExecution、ReceiverSnapshot、Gather的长寿命`device.lost.then(() => this...)`把已显式退休对象及其pipeline/场景闭包保活至device死亡，改为WeakRef观察真实owner，原fence/abort/loss动作不变，不做强制GC。（2）Estimator key混入View尺寸/divisor，新首View还无条件退休全world Estimator/Gather，导致多View顺序变化/resize重编大量query PSO并使全部Gather重置。现按完整world/numeric/scratch/index layout＋实际transport profile兼容，仅screen变化退休该View产品；query/material/environment实际替换仍重建。WeakMap只缓存immutable plan兼容布尔，不是新GPU cache/history，不掩盖布局不等。

新增独立layout合同（不同View域同key，K/U/request/bounce/cascade/radius任一变化拒绝），真实multi-view在query/material publication连续三帧稳定后交替顺序，断言同一个world Estimator和两份原Gather owner不变；同时保1次world sample/command、不同world、borrowed target/viewports、abort/retry、resize退休与loss/recovery。`lifecycle-multi-view-settled.json`已通过。刚加载两帧时query本来会继续refine，最初在该状态强断言PSO不变的诊断失败保留，改为先证明真实输入稳定，不禁止合法query更新。后续全量Sponza重跑结果必须单独列明，不能从该小GPU测试追认OOM已修复。
