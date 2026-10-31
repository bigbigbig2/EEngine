---
id: eengine-scgi-reconstruction-execution-2026-10
state: current
verifies:
  files:
    - docs/next-design/eengine-scgi-reconstruction-2026-10.md
    - docs/reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md
    - docs/porting/next-renderer.md
    - project/workstreams/active/eengine-next-clean-rebuild.yaml
    - OEngine/src/render/gi
    - OEngine/src/render/program
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/src/render/surface/SurfaceV4.ts
    - OEngine/src/render/lighting
    - OEngine/src/gpu/GeometryQueryWorkingSet.ts
    - OEngine/src/gpu/GpuNativeMaterialScene.ts
    - OEngine/src/shaders/scgi_anchor.ts
    - OEngine/src/shaders/scgi_cache.ts
    - OEngine/src/shaders/scgi_estimator.ts
    - OEngine/src/shaders/scgi_filter.ts
    - OEngine/src/shaders/scgi_native.ts
    - OEngine/src/shaders/scgi_occlusion.ts
    - OEngine/src/shaders/scgi_gather.ts
    - OEngine/src/shaders/scgi_gather_source.ts
    - OEngine/src/shaders/scgi_query_scene.ts
    - examples/modules/scgi-cornell-box
    - validation/labs/scgi-cornell
---

# SCGI 重构执行计划

## 1. 范围、节奏与状态

唯一详细设计为[SCGI重构设计](../next-design/eengine-scgi-reconstruction-2026-10.md)，依据为[当前源码对照/诊断](../reviews/eengine-scgi-cornell-diagnosis-2026-10-31.md)。2026-10-31用户追加授权：先提交已有示例/诊断/文档，再按本文档分阶段实施重构。R4/R5按完整单元已完成局部闭包，实际证据见§9/§10；R6局部闭包已完成，结果见§11，R7未开始，不以局部通过冒称整模块完成。

本计划替代原SCGI设计/执行作为未来施工依据；原SCGI-1～10、R1/R2/R3结果和失败保留在历史文件，不追认为修复，不重新开几十个旧单元。新的R4～R7按完整产品/ownership切换组织，不按文件、类、shader或测试拆成小步骤。

| 单元 | 实际交付边界 | 体量/依赖 | 状态 |
|---|---|---|---|
| SCGI-R4 | 世界cache/事务/需求/代表刷新替换及全部世界consumer原子切换 | 大；跨Runtime、cache、seed、estimator/filter与Gather世界读取 | 已完成（局部闭包，整链资格归R7） |
| SCGI-R5 | source-derived采样、A0/A1/A2、更新profile与能量消费闭合 | 中大；依赖R4，含同raw流独立对照和Native能量语义 | 已完成（数值/能量闭包，画质资格归R7） |
| SCGI-R6 | 紧凑receiver/field/history、源重建行为、Native全部route与资源生命周期切换 | 大；依赖R4/R5，跨产品ABI、FrameProgram、目录、seed/Gather/debug | 已完成（紧凑产品/Native闭包，完整画质/性能资格归R7） |
| SCGI-R7 | Gather完整执行重构、原场景整链检查与模块收口 | 大；依赖R6，含残差能力、组合生命周期、资源峰值与质量/成本 | 未开始 |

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
