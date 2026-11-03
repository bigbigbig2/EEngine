---
id: implementation/eengine-surfel-gi-v2-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-surfel-gi-v2-2026-11.md
    - engine/src/render/assets/surfel-gi/source.json
    - engine/src/render/assets/surfel-gi/LICENSE.webgiya.txt
    - engine/src/render/gi
    - engine/src/render/rayquery/WorldRayAbi.ts
    - engine/src/render/rayquery/WorldRayBvhLayout.ts
    - engine/src/shaders/world_ray_bvh.ts
    - engine/src/shaders/world_ray_inline.ts
    - engine/src/shaders/surfel_integrate.ts
    - examples/integrated/sponza
    - examples/modules/surfel-gi
    - examples/shared/debug-panel.ts
    - examples/shared/debug-panel.css
    - examples/shared/physical-sky-controls.ts
    - examples/shared/surfel-gi-controls.ts
    - engine/src/render/program
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/gpu/GpuAuthoredEnvironment.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/tests/oracle/surfel-gi-parity-gpu.mjs
    - engine/tests/oracle/reference
    - tools/surfel-gi-reference.mjs
---
# Surfel GI V2 执行计划

## 1. 授权与实际状态

2026-11-03：用户已确认[设计评审](../design/eengine-surfel-gi-v2-2026-11.md)中的取舍，授权A→C0→B→C1→D→E连续实施。能力限制或必须改变donor算法时先停下讨论；无旧SCGI兼容层、无子agent、不频繁重测试。本轮生产入口已切换为SurfelGI；旧SCGI行为owner/API/shader已删除，无兼容分支。D的Cornell/程序化demo/多View/device recovery实链已验证，E完整场景正确性与短成本已测，性能仍未达目标；不宣称完整画质/性能资格。

源码基线：`f0d98edfa3adb9488ccbd2920903ed476d4739df`。调研开始worktree clean。无子agent、无仓库外skill、无commit。

本轮已做：

- 在仓库外临时目录checkout WebGIYA `0cd7f96859adc34e181f34a5d804e53fa94799cb`，阅读实际core/pool/find/allocate/age/grid/integrate/radial/resolve/material/BVH/main/demo代码。
- 阅读EEngine当前GI producer→consumer、GPUscene/Product/query、Native material/Surface/FrameProgram/lighting与生命周期。没有把history pre-R14 audit当当前性能事实。
- 对照GIBS 2021的210页slides/speaker notes、RTG ch25 MSME listing；记录与donor的grid/guiding/radial/budget差异。
- 正式登记[source manifest](../../engine/src/render/assets/surfel-gi/source.json)中24项固定文件hash与[原MIT license](../../engine/src/render/assets/surfel-gi/LICENSE.webgiya.txt)。初始登记为source-reviewed/planned；当前具体阶段资格见第8节与来源账本，不由manifest存在推断adoption。
- 下载原作者CC0 blue-noise ZIP，确认`Data/1024_1024/LDR_RGBA_0.png`与donor逐字节一致；登记hash/来源并复制lossless RGBA8 runtime noise；未复制第三方model/HDR。
- 直接按donor表达式枚举固定surfel的probe frame/bin，确认额外probe只轮到4/16bins；未把该小数学检查冒充GPU验证。
- 计算pass/bytes/ray上界，生成本设计/执行入口。文档链接/hash/清单检查结果在第8节。

### 当前完成度对账

本表区分实现、定向验证和完整关闭，不以百分比代替验收。2026-11-03后续正确性补齐的engine source hash为`fe06bb82ba7726890e8b95184d8bc6fba0443ee792ab4a8596b5eb94cd1fb2c6`；原hot-stack完整场景成本对应较早`293c2172...`，不冒称修正后的完整场景重新验收。后续实际GPU结果见第8节新增记录。

| 单元 | 当前事实 | 尚不能宣称 |
| --- | --- | --- |
| A | pin/license/ABI、guiding/MSME/MSM4数学已实现，独立CPU与定向GPU检查通过 | 所有边界穷举或完整系统donor画面parity |
| C0 | 完整资源union准入、真实hit/VT/MASK；160Product跨两真实canonical AS页的packed view命中通过 | 任意材质/场景均可绑定、任意碎片/规模全覆盖 |
| B | 完整cell集合/full pool/reuse/wrap/abort；u32 scan溢出全拒绝、禁止scatter及下帧恢复通过 | 全部极限分布及parent回收竞争压力完整关闭 |
| C1 | 实际pin全积分WGSL对照，跨2WG的11组输入及96帧光阶跃逐状态通过；136stack边界/40 pending traversal通过 | 任意HDR/几何/环境足迹完全等价、完整独立donor模拟画面 |
| D | 新owner/API/FrameProgram/Native已原子切换；旧39个GI顶层文件及旧shader/API删除；Cornell、demo与部分组合/恢复验证通过 | donor级画质、完整debug能力及全部组合生命周期验收完成 |
| E | 较早完整Dungeon/Sponza1080p短run；正确性补齐后建立checked frozen Integrate replay | 1080p目标、thermal/R14同条件/全效果资格；不能用局部replay替代 |

因此当前是“架构替换及核心功能实链已落地，模块验收未完成”，不是旧SCGI加开关，也不是仅完成设计文档。

## 2. 实施边界

设计确认后按A→C0可行性试证→B→C1→D→E连续推进本大模块；C0提前以避免在关键绑定/编译可行性尚不成立时投入整个pool/grid。若确认仅授权部分单元则到授权边界停止。阶段内允许isolated新闭包暂时断链；production不接A/B bridge，不逐consumer迁移，不恢复旧算法满足旧fixture。

源许可/能力/成本导致无法忠实保留必要步骤时，记录原始差异并回到用户，不在实现中自行降质量。特别是C0若不能实现inline完整WorldRay/material resource view，不擅自换frame-frozen guiding或32-round高调度系统。

每单元完成architecture review，集中做直接编译与少量语义/生命周期验证；GPU作业串行。禁止每patch全套build/browser/benchmark，也不按宽泛文件名扫描整类旧测试。未运行的后续集成明确归属D/E，不伪称通过。

## 3. A：Source/数学/ABI闭包

范围：锁donor profile、来源manifest/NOTICE、Surfel/Grid/Guiding/Radial/WorldRay/GI-material ABI与必要数学移植；不接旧ScgiCache/Filter。

必要产物：

- 新ABI单owner与CPU pack/unpack fixtures；确认stride/offset/array alignment、u32 frame/generation、D=E/pi、Reverse-Z输入；normal/物理HDR/dynamic/multiView差异随设计确认。
- 独立CPU donor oracle：hemi-oct roundtrip/Jacobian、cosine和mixture PDF归一、row sums/lobeCDF、purpose-separatednoise索引及端点。
- MSME逐项oracle：constant/white noise/luminance jump/alternating/gradual/high variance/low-variance step/HDR/单零通道；startup32与成熟顺序、previous vbbr、成功framecount、no-valid-sample全部覆盖。
- NaN/Inf分类：finite donor输入对照；坏输入/坏state走明确fault/reset测试，不对undefined donor结果伪造容差。
- MSM4 oracle：近/远EMA、open初始化、moment inequalities、LDLt/二次方程/退化分支、point vs bilinear、bleed/grazing/variance、hemisphere edge、depth第四次幂上界。
- 最小WGSL compile与小GPU frozen-input→output，与CPU中间state比较；不运行Sponza或完整Renderer。

关闭标准：保留所有donor必要分支，改动都有PORT/ADAPT/EXTENSION；数学与ABI直接检查通过。此时最多claim math port通过，不能claim生产GI或性能。

## 4. B：Persistent Pool + Cascaded Grid

范围：active/free、prepare/find/seed/age/allocate、dense cascades、7-stage scan/scatter；使用synthetic visibility/geometry，不要求完整Renderer。

检查：

- empty/full pool、重复retire、同轮allocate、free underflow/overflow、survivor/new active唯一性、slot ABA、immutable parent seed；parent被kill/回收/同slot再分配时仍读旧正确seed或明确无效，不混新对象。
- touched/kill/health/crowding/TTL与donor分支逐项；generation/长frame wrap；birth/radius/camera移动、负坐标、cascade hysteresis、边界/远域。
- 独立CPU完整membership与GPUcount/offset/scatter核对，分别测0/1/32/64/>64celloccupancy；不能用64cap漏掉count中的成员。
- scan跨block/segment、非整除sentinel、empty尾；u32总和overflow与L容量失败完整拒绝，不写洞、不越界、不读旧tail。
- 原子scatter ordering非确定；验证完整record multiset、唯一性、边界与每cell集合，只有输入显式给定list顺序时才比较first64结果。不能为了“deterministic”擅加ray/surfel sorting。
- allocation/abort-before-submit/retry/reset/device loss；odd extent/resize仅改screen products；pool+grid+seed真实峰值符合准入。

关闭标准：producer完整写域、容量、reset/retire正确；无常规capacity全扫；grid与donor集合数学一致。不得把已发现的overflow设计缺口推给E。

## 5. C：WorldRay + GI Material + Guided Integrator

### C0：最先证明可行性，不先承诺低dispatch

提取真正通用`ScgiBvh*`/`ScgiQuery*`为`render/rayquery`；保留RadeonRays attribution、完整query cuts/coverage、offscreen geometry、leases/fault。移除SCGI receiver/history依赖。

制作可内联traversal的有限scene tracing view与native GI-material switch。对代表scene静态准备资源计划（不是重场景benchmark）列实际AS pages/bufferbanks、uniqueGIprogram、texture/VTunion、storage/sampled/sampler/uniform、WGSL大小/编译与scratch。scene-union不等于一般bindless；超限必须报告具体瓶颈。

关闭C0条件：完整world和必要material语义在真实device limits内编译/绑定，最小frozen ray验证当前/前framecut、unknown/fault不伪造成miss。若不成立，暂停该路径评审，不建旧query wrapper，不删材质feature后称成功。必要的packed tracing view要列新增bytes、构建/增量更新成本，不能藏在复用账里。

### C1：Frozen integrator

- 保留逐surfel逐sample在线guiding更新、正确mixed PDF、4/16/32、extra depth probe、hit sun/world visibility、miss env、previousD*albedo。
- frozen geometry/rays/noise/material/environment，CPU oracle对direction/PDF/hit/material/radiance/guiding/MSME/radial逐项对照；接受traversal tie policy的明确差异，不靠下一随机frame比较。
- 两surfel不同GPU lane读previous radial/write next，跨workgroup压力验证；newborn previous seed/next写域、sample失败wholecohort不提交、新slot旧history隔离。
- 简化GI material确认只执行真实依赖；normal/coat不存在不必要执行；texture解码/uv/metallic/VT/alpha profile明确。MASK若不纳入首版就显式拒绝，不当opaque。
- Physical Sun无重复太阳/阴影，环境response/HDR/preExposure域正确；single/multi-bounce切换、previous-only无同帧递归。
- 最小真实GPU输入→输出，串行运行；统计实际rays、stack峰值/overflow、node/hit/unknown，不运行大型场景。

关闭标准：完整math+query+material+temporal transport闭包通过；才能将具体移植点从planned提升到oracle-validated，仍不称production-adopted。

## 6. D：完整SurfelGI、新demo、原子切换

### D1：新owner闭包与首次画面

新example `examples/modules/surfel-gi/` 只使用新owner和当前正常Renderer基础设施，不混旧SCGI field/Gather。首次集中跑Cornell、proceduralroom、thinwall/corner/stacked floor、camera/newview、sun jump/ramp、rigidmove/delete/reuse。

观察color bleeding、间接shadow、multi-bounce传播/收敛、MSME response、radial visibility/rejection、正常存在的cache缺覆盖与运动refill；不把“能亮起来”当通过，不承诺完全无leak/ghosting。保留场景、camera、物理单位/材质、historyframe数与参考图/数值。

resolve必须full-resolution、完整写域、最多64、weight/radial/fade/confidence与donor一致。统计fetched/accepted分布、occupancy、memory、actualGI/probe/sunrays与core真实dispatch数；不先half-res、不加blur/SSGI。

### D2：一次production ownership切换

D1关键正确性/生命周期闭包后统一替换RendererCore/config/rootexports、FrameProgram request/product/dependencies、NativeSurface/lighting publication、DevTools/示例/harness消费者。Native只读一次D纹理并乘diffuse，去旧1/pi、world lookup/window/provenance。保主视图其他lighting/SSSR/AO/Temporal的正常owner；删除无consumer旧source/reactivity产品。

同一单元删除设计第14节全部旧生产行为文件/旧shader/旧API/旧example入口与表示测试；保留来源历史而非dead production path。旧query命名和GpuQueryMaterialPublication→ScgiCapacity依赖一起消除。不会最终留下`if (new) else old`、deprecated shim、永久双GI开关。

集中fresh `npm --prefix engine run typecheck`、`npm --prefix engine run build:test`、直接新owner语义/生命周期测试和实际新example接线画面。额外全package build/dist只在实际公共API导出需要时运行并如实记录；不修无关fixture。

必须覆盖submit/abort/retry/late mutation、scene/query/material交换、GIoff/reenable、oddresize、Viewdispose/多View独立cache共享WorldRay、loss/recovery、最后fence释放与PSO退休。所有新增GPU资源归账，正式debug关闭无debug常驻成本。

关闭标准：只有新production owner，必要语义/画面/容量通过，来源生产consumer证据存在；此时才提升已核对部分adoption。性能未达标保留事实，不用资格缺失撤销实现，也不以“还欠集成”推迟已发现的bug。

## 7. E：EEngine场景集成与成本定档

新模块基本连通/切换完成后才集中Dungeon/Sponza；完整几何/纹理/query cut，不缩场景满足预算。记录adapter/driver/device limits、resolution/AA、物理单位、GIprofile与allfeatures、材质/geometry/VT驻留、启用GI的View数、温度/热稳区间、历史起点、actualrays、内存/PSO峰值与P50/P95。

先正确性与容量，再粗成本；正式同条件old/new使用完整历史checkout/独立进程，不在同一production混接。Frozen-query replay、isolatedSurface-read、Resolve/Integrate统计可定位瓶颈，但不能将重叠或另一次运行的时间相加伪造总帧。

若稳定4/16/32的ray总量/Resolve成本未满足目标，先报告真实主瓶颈。globalGIBS raygrant、half/quarter-rateapply、normal-only产品或其他优化均需相应设计差异、Cost Card、0/50/100%收益和break-even；不第一反应加cache/probe/history/megakernel。用户确认后实施当次必要优化，仍在本模块边界内，不自动跨入local-light/skinning/terrain等下一大模块。

关闭大模块时列清：已支持profile、未支持内容/能力、真实正确性/容量/生命周期结果、未达性能/画质资格及原因。长期1650Ti/2060目标不转成复杂4GB场景保证。暂停等待下一模块设计授权。

## 8. 本次实际验证记录

本轮原始输出保留在ignored `.local/surfel-gi-v2/`，无commit、无子agent。以下不是正式thermal或old/new资格。

### A / C0

- `surfel-gi-math.test.mjs`5项CPU检查通过；真实GPU `a-math-f32-stages.json`：1536次MSME中间state、64组mapping/guiding/radial。对HDR subtractive variance使用frozen previous f32逐阶段oracle，没有放松生产容差。原始TSL void解析、const NaN、f64长递归累计精度失败均保留。
- `c0-bindings-combined-fresh.json`完整Cornell/Dungeon/Sponza材质字典：4/25/25 materials、0/24/65 images、2/1/3 unique programs；实际有限资源union编译和bind通过（dispatch0，不能冒称numeric）。combined带oracle输出为14/15/15 storage；新integrator少一输出binding，实际13或14（VT）。
- `c1-texture-vt-source-signature.json`真实Product/BLAS/TLAS：64 closest+any rays，48 hit/16 miss，unknown64；真实纹理level0/不同mip对照、真实VT table/atlas sampling、GI-only wanted/used反馈通过；MASK alpha rejection继续traversal；Physical Sun真实uniform/LUT/sampler variant编译bind通过。texture fixture最初误写decode/domain标签失败，修合法fixture，不改生产graph验证。
- `c1-previous-transport-isolated.json`两lane同时积分，bounce明确读取previous D=[2,3,4]，非同帧source结果；完整unknown cohort保留previous全部12 words。cold missing cut是unknown而不是sky；空TLAS已支持。原失败是fixture上一case残留active=2，修fixture显式count=1。
- 当前真实adapter允许2147483644B storage binding；Renderer按既有策略协商真实limit。默认128MiB的小oracle拒绝K262144 pool249MiB/stack136MiB是正确准入，不把默认device limit误称adapter不支持。没有擅自降容量/精度/distribution。

### B

- `b-pool-grid-keyword.json`：K96、1821 memberships，262144 cells逐个与独立brute AABB集合比较；max cell71证明不是64硬截；full pool拒96 requests不丢slot；revision改变退96、复用16。
- `b-visibility-physical-slot.json`：17x9真实VisibilityKey/Work/FrameInstance/Product→两tile candidate→allocation→grid→resolve；首次submit前abort/retry通过。最初fixture错误读取physical slot0而非实际slot，原失败保留。
- 实现修正：合法set index0不当无效；set generation为valid marker；materialSlot也在lifecycle（换材质但revision相同仍retire）；lifecycle增长GPU复制旧affine/revision；旧grid fault由prepare发布给Find，不发同buffer copy。
- 后续`b-final-wrap.json`已补generation/frame wrap，`d-hot-stack-retirement-fixed.json`已补真实device recovery。全overflow/fault恢复及其他极限压力仍未完整覆盖。

### D 实际切换

- `d-cornell-normalized-sun.json`首次新production：320x181、40帧、active576；GI9216、probe143、sun6064、failed0；44513 pixels有非零间接值、max .4541015625，无GPU error。原首run因为fixture Sun未normalize而拒绝，未削弱Physical输入检查。
- `d-resize-retain.json`：debug variance/guiding/radial/resolve-count、explicit diagnostic copy、333x187 resize、rigid transform、第二View独立cache/shared query、Viewdispose、GIoff/reenable通过。原resize失败定位到Renderer仍主动release GI View；删除该旧screen-history耦合，不放宽测试。
- 新production：RendererCore/WorldRenderState→SurfelGiRenderer→FrameProgram full-rate `indirect-diffuse` texture→Native一次D读取。旧39个GI顶层文件、`scgi_*` shaders、`native_diffuse_hit`、GpuQueryMaterialPublication已退役；通用BVH/BLAS/Product decoder迁至rayquery。旧API和残差/source/window products无wrapper。
- FinalPixelLighting恢复32B ranges、local/VSM/solar唯一目录，不再物理GI window/remap；Surface route仅按program bins执行。新example `modules/surfel-gi`包含procedural Cornell/room/thinwall-stacked、Sun/camera/rigid motion与新设置/debug；旧runtime SCGI示例删除，旧Cornell离线cooker/许可证保留供资产重现，不再是生产GI示例。
- `d-contract.txt`：35项直接合同（math、FrameProgram、Native one-read/no-double-pi/no-double-AO、lighting directory/loss）通过；engine typecheck/build:test及examples typecheck通过。之后新增的统计/UI/lifecycle补全仍需集中fresh build验证，不用旧report冒充最新所有文件验证。
- 当前实现core14 dispatch（Find已冻结seed，无独立freeze），另1 current-instance lifecycle，同command多View共享。初始化另1；Scene changed的AS/TLAS/build独立计成本。Radial/WorldRay在Integrate；没有独立radial/composite全屏pass。

### D 补充实际结果

- `d-contracts-current.txt`63项直接合同通过，包括新增GI不可变material lease、迟到CPU edit、abort/retry、动态numeric input和最后纹理fence；测试中原全白纹理被cooker常量折叠，不再用它伪测资源routing，改为真实双色fixture后通过。engine typecheck/build:test、examples全库typecheck通过。
- `c1-final-recovery.json`补NaN/Inf/负guiding状态完整next reset；`b-final-wrap.json`slot generation及frame u32 wrap通过。slot generation只为诊断，不存在跨allocation持久引用；parent数值在Find冻结，reuse完整写两角色。
- `d-hot-stack-retirement-fixed.json`包含oddresize、rigid retire/refill、多View、GIoff/reenable、真实device.destroy/recover、新device完整cache及Scene释放后SurfelGI/WorldRay accounting归零，pageErrors为空。原device loss后late retire对已销毁accounting handle调用setRetired产生异步pageerror，已修WorldRayScene.retire幂等，失败artifact保留，不把原status=passed误称干净通过。
- `d-multi-view-combination.json`的case断言通过，但report同时含一次`Unknown accounting resource`异步pageError，不能称整个组合run干净通过。该错误属于后续已修的device-loss late retirement；最新Cornell恢复run已无pageError，但完整多View组合尚未在该修正后重跑。`d-ao-consumption.json`6480组D*material visibility一次消费，无二次screenAO/pi，max error4.25e-7。`d-devtools-publication-settled.json`VSM/Surface/local/SurfelGI/Temporal facts、disabled/empty capture通过；原宿主WASM allowlist403和未等VSMpublication/readback稳定的失败保留，未改VSM生产算法。
- 独立`validation/labs/surfel-gi/smoke.mjs`对Cornell、room、thin2cm/corner/stacked、Sun/rigid、24帧timing、release通过，桌面截图已实际检查。额外窄窗口检查已按用户2026-11-03纠正移除，不作为本任务目标或验收。不是thinwall leak的定量真值或donor画面误差资格。本模块只面向桌面WebGPU与1080p性能目标，不新增手机适配。
- Debug正常模式仍receiver最强surfel属性；新增guiding/radial active atlas直接写已有debug产品，不分配atlas纹理。UI显式Capture24普通帧报告真实P50/P95；WorldRay/radial只标包含于Integrate，不虚构可相加的函数内timestamp。
- `d-dist-current.txt`正式engine build通过；首次TEMP esbuild删除AccessDenied保留，workspace TEMP重试通过。`d-installed-consumer.json`独立installed dist消费者包含新公开API、真实GI普通frame及noise URL、MIT/NOTICE/source完整分发通过，image kernels显式local-evaluation。该build早于最后hot-stack/accounting细化，最终fresh distribution复核单列，不能冒充所有最新文件验证。
- 最后`d-dist-hot-stack.txt`正式engine build、`d-examples-hot-stack.txt`全examples typecheck、`d-contracts-hot-stack.txt`63项直接合同通过。最新installed-dist GPU消费者未重跑，不把正式build通过写成最新分发运行验收通过。全部改动仍在worktree，未提交commit。

### E：完整场景与真实未达标成本

所有run为1920x1080、BalancedK32768/8cascades、4/16/32、guiding/radial/multiBounce on、diagnostics on；完整原release/materials/exact world cut，Sun+Environment，无VSM/AO/SSSR/FSR/Bloom的GI-only组合。各24帧短timestamp样本，不是thermal稳定、不是整Renderer帧时间/FPS、不是旧R14同条件对照。实际adapter NVIDIA Turing，系统查询GTX1650Ti4GB/driver581.42（非run内固定温度证明）。

| Run / GI owner P50/P95 ms | Dungeon | Sponza | 范围 |
| --- | --- | --- | --- |
| e-scenes-fresh.json | 163.33 / 165.29 | 266.67 / 278.33 | 首完整实链；普通pool读全atomic，touched/诊断严重竞争 |
| e-scenes-numeric-storage.json | 19.72 / 20.51 | 47.47 / 50.54 | 同数学，numeric普通load、单调touched早退、WG诊断归约 |
| e-scenes-shard-bounds.json | 17.82 / 19.09 | 43.69 / 44.85 | 同rays/quality，TLAS shard bounds与depth-major stack |
| e-scenes-workgroup-guiding.json | 18.77 / 19.90 | 42.05 / 46.10 | 同guiding数学，32lane临时workgroup state；跨run波动不称独立严格提速 |
| e-scenes-hot-stack.json | 19.49 / 20.47 | 45.12 / 48.01 | 完整136stack、16层workgroup hot区；未证明盈利，不宣称优化完成 |

workgroup-guiding run的Integrate P50约9.68/27.71ms、Find3.51/5.45ms、Resolve5.00/7.75ms。短成本明显未达设计5/7ms目标，Sponza query/integrator仍dominant。hot-stack短样本未证明盈利；不能用更少rays、half-res或删radial满足目标。

当前源码对应的是最后hot-stack run，不挑选较早最低值作为当前性能：

| 当前hot-stack指标 | Dungeon | Sponza |
| --- | ---: | ---: |
| Find Missing P50 ms | 3.52 | 5.68 |
| Integrate（含WorldRay/radial）P50 ms | 10.01 | 30.42 |
| Resolve P50 ms | 4.82 | 8.21 |
| active surfels | 926 | 1050 |
| GI rays / probe rays / Sun rays | 15040 / 231 / 2505 | 16896 / 262 / 8410 |
| 总query rays（一次诊断frame） | 17776 | 25568 |
| GI rays/surfel | 16.24 | 16.09 |
| fault / failed cohorts | 0 / 0 | 0 / 0 |

这些射线统计不是24帧逐帧分布；baseSamples=4不代表该时点只打4条，MSME inconsistency触发+12，首轮约65帧的history也不等于充分收敛/热稳。Integrate时间不能直接叫纯BVH traversal时间，内部还含材质、Sun shadow、previous cache查找、guiding/MSME/radial。hot-stack与workgroup存储候选未建立同输入隔离收益证明，不能因已写入代码就宣布优化成立。

shard run：Dungeon798instances/25materials、active926/GI15040/probe231/sun2480，Resolve mean13.47/P95约26/max42；Sponza103instances/25materials、active1051/GI16928/probe263/sun8180，Resolve mean9.21/P9518/max25。fault/failedCohorts均0。完整View工作集148172280B（约141.31MiB）；共享AS/材质/VT/noise/lifecycle另归账，全Rendereraccounting约455.85MB/743.79MB，峰值约492.89MB/793.05MB；它们不是driver显存，也不证明4GB全效果可用。

### 2026-11-03 Donor 正确性补齐与 Integrate 冻结归因

按用户“先画质/正确性，再集中Integrate”的顺序实施；没有子agent、没有手机profile、没有shader降采样。以下GPU报告均为`fe06bb82...`实际test build，源码没有在GPU作业运行中改动。原失败和fixture修复保留在`.local/surfel-gi-v2/`。

**生产修正（PORT恢复，不是新算法）：**

- screen tiny-weight恢复`sum/max(1e-5,sumWeight)`；bounce仍严格`<1e-5→0`。`d-parity-tiny-weight-failure.json`原本实际输出0、donor0.0084300628，不以正值检查替代对照。
- radial bilinear有效权重`<1e-8`返回零moment；indirectScale0仍执行donor lookup的importance副作用。完整pin对照首先抓到本地touched0而donor50，恢复原副作用后通过。
- 恢复donor逐hit albedoBoost公式、默认1/可选room1.2，复用112B frame的sun.w无新增bytes/binding/pass。例UI同步，不改变默认能量目标。
- GI环境改为既有unfiltered radiance mip，不再取GGX specular预滤波。PhysicalSky新增稳定source view；Authored sourceMips本就`temporary=false`保留，新增消费view并纠正“无hot consumer”注释，无新纹理/分配/dispatch。`d-radiance-publication.json`真实四format/NPOT/Sun/probe/abort/fence/release通过，radiance在原filter完成后的下一command仍有效，accounting归零。
- manifest/NOTICE已纠正“未接入生产”的陈旧措辞，仍明确完整image/performance资格开放。

**直接 pin 证据：**

- `tools/surfel-gi-reference.mjs <checkout>`检查2个源文件manifest SHA-256，抽取33个原始WGSL block并保留逐block hash/许可证；仅做固定desktop constant interpolation。reference不引入本地sampling/MSME/radial数学。WorldRay替代donorBVH、常量texture阵列代相同常量GI材质、radial读previous/writeNext为显式facade。Screen上游为TSL，测试明确标literal translation。
- `d-lookup-parity-current.json`：10×2048 receiver线性图，open/2cmwall/corner/stacked/partialradial/newborn/tiny/ordered96first64/bouncepoint/tinybounce；RGB、touched逐项，max绝对差`2.3841858e-7`。已学习2cm wall mean0.005599 vs open0.716667（约0.78%）；这是指定moments的visibility rejection，不是完整动态薄墙场景“零leak”保证。
- `c1-pinned-temporal-96.json`：11输入家族、64Surfel跨2WG；实际pin完整compute输出的12 MSME+72 guiding+64 radial和importance逐项对照。含4/16/32、guideRamp、previous-only、Sun方向/强度、rigid receiver shift、boost1.2；96帧1→8→1的逐样本在线guiding/temporal完整递推，909312标量，最大绝对差`4.7683716e-7`。此fixture亮起后也保留donor的真实响应延迟，没有偷偷换快滤波：slot0 step16 D≈.2024、step32≈.3225、step63≈.5694，下降后step95≈.3491；不是任何场景的“无ghosting”资格。
- 同run验证checked136项LIFO，第137push拒绝，64lane不串扰，真实40pending skew TLAS遍历越过16hot区且命中正确；不是把136深度病态树伪装合法builder输出。
- `c0-packed-160.json`：160个实际Product/BLAS先分布在2个canonical AS页，完整新Scene自动生成204800B packed tracing view；160ray逐instance/descriptor/t命中通过，无test-only生产容量开关。最初8/12triangle仍挤在同页，断言失败保留；扩大synthetic输入实现真正跨页，不放松断言。isolated fixture显式申请生产需要的16storage并预留metadata，早先组合fixture超时不是生产算法失败。
- `b-frozen-parent-reuse.json`：fullpool96、完整262144cell集合、generation/frame wrap；冻结parent seed后同帧retire/refill检查两moments/radial角色和guiding，无ABA；u32大count经过真实scan/collect/prefix/merge饱和、整grid invalid、scatter不写sentinel、正常rebuild恢复。
- `d-production-image-parity.json`最初320×181实际Cornell cache/grid/Visibility线性D对照fp16完全一致。后续harness原错误选tuple cache最后一组，偶发错误receiver；改为test宿主捕获真实resolve的geometryGroup，不给production添加额外产品。最终`d-parity-lifecycle-final.json`逐像素max0.0001220703（1个fp16量化步）、RMSE6.38e-7，同时debug/resize/rigid/multiView/off/on/device recovery/释放通过、pageErrors空。比较仅Resolve，不冒充独立donor renderer全链。
- `d-multi-view-parity-current.json`完整多View/effects/abort/target/resize/device recovery组合通过、pageErrors为空，补上先前accounting修复后的重跑。20项直接math/sky/lifecycle/Surface合同、build:test、examples typecheck通过。
- `d-parity-dist-build.txt`正式engine typecheck/Vite/declarations build通过；`d-parity-installed-dist.json`实际安装dist的独立消费者通过，`result.ok=true`、SurfelGI普通GPU帧与runtime noise URL正常、pageErrors/failedRequests空、无HTTP4xx；MIT/NOTICE/manifest完整发布。image kernels显式local-evaluation。这一结果对应本轮实际engine hash，不再只依赖旧installed报告。

**集中性能定位（不是新生产优化）：**

先Cornell验证checked hit/material tape全输出一致，再仅一次完整Sponza初始化（完整25材质/geometry/VT，1080p）后冻结cache/grid/frame，只回放Integrate。不反复跑Dungeon/Sponza总帧benchmark。每variant交错16个timestamp样本+warmup，每次恢复同输入并比较全部active next MSME/guiding/radial/touched；回放时核对ray origin/direction/shadow kind。所有instrumentation仅在test module，无runtime profile/fallback/新增生产资源。

最终`e-cornell-replay-final.json`同时检查capture有效grid、failedCohorts0及完整tape边界：576active、GI9216/probe142/Sun5990、hits8437、nodes145438。完整7variant输出一致；baseline P50约2.50ms、allhit replay约.899ms、加albedo replay约.889ms。只为小场景归因/工具自检，不拿它替代Sponza；中间harness错误（COPY_DST/STORAGEusage、选择错geometry tuple）保存原失败并修测试绑定，没有放宽生产容差。

`e-sponza-frozen-attribution.json`通过、GPU errors/pageErrors空。active1050，上一诊断GI16896/probe262/Sun8546，总query25704，nodes≈2337979；replay为下一serial的冻结默认profile，不能把上一帧ray统计强当replay精确分布。tape9508800B只在测试，生产无此buffer。

| 整dispatch variant | P50 / P95 ms | 解释 |
| --- | --- | --- |
| baseline actual生产shader | 21.99 / 27.96 | 无tape读取，原数学/全WorldRay |
| storage-stack | 21.85 / 24.95 | 仅去hot区，未证明足够可重复收益 |
| function-guiding | 22.45 / 28.12 | 仅回function数组，未证明优于现有WGstate |
| Sun shadow hit replay | 14.18 / 17.89 | 主GI仍trace，阴影读相同记录 |
| GI/probe hit replay | 9.28 / 11.80 | 阴影仍trace，其余读相同记录 |
| all hit replay | 1.845 / 2.200 | 仍保hit重建/material/lookup/guiding/MSME/radial |
| all hit + albedo replay | 1.114 / 1.362 | 进一步排除材质graph求值，hit重建仍存在 |

结论：当前主导是WorldRay traversal；主GI与Sun shadow均显著，不是MSME/8×8/radial算法本身应被删除。材质有可测但次要贡献。各差值受shader编译、dependency/cache/occupancy影响，**不可相加称纯函数耗时**；不是thermal资格、不是1080p总GI预算达标、不是R14提速。hotstack/functionguiding短差异不足以支持新的生产微优化，本轮不据此改算法或继续盲加cache/sort。下一实施应聚焦query节点/三角形访问、重复遍历、命中材质几何重建，并保留此次全输出oracle。

### 当前剩余资格

- 1080p性能目标未达、没有同条件R14对照与thermal稳定资格；不能称production性能优化完成或AAA画质合格。
- 已补同输入pin完整积分、薄墙/角落/叠层lookup图与真实Cornell线性Resolve图；仍不等于独立运行完整donor renderer的相同场景逐帧图像。真实动态场景长序列/新视角覆盖、donor showcase资产/布局/环境足迹的完整画质资格仍开放。
- 已补Grid scan overflow/fault恢复、160Product两页packed view、136stack/40pending traversal、frozen parent kill/reuse；任意更大碎片组合与所有effects fullscene正式资格仍未完整覆盖。
- normal debug是surfel属性映射，不是全量disk raster overlay；atlas能显示当前屏幕可容纳的active顺序页，尚无分页选择器。explicit diagnostics低频只读/归约，不参与生产工作控制。
- source manifest/NOTICE已纠正过期未生产接入措辞；保留完整parity/性能资格未完成边界。不能把实现接通当成整体adoption。
- 首版范围保持opaque/MASK、Sun/Environment/diffuse、static+rigid；skinning/transmission/transparent/specular GI/punctual GI/emissive重要采样不在本轮。


### 用户范围纠正

2026-11-03用户明确不需要手机适配。删除Surfel GI示例的移动端media query及smoke竖屏截图/断言；后续仅桌面横屏、1080p目标。之前竖屏图只是多余UI检查，不涉及GI算法、分辨率或采样质量降档。

### 2026-11-03：Sponza 启动重复编译修复

本地浏览器逐次截取实际 pipeline 源码后确认：几何逐步发布时，积分 WGSL 仅 TLAS references/payload 两个常量偏移变化，却导致整段约 160 kB 积分 shader 每次重新编译。一次基线记录 10 次，每次约 6–7 s；不是持续低 FPS 或下载耗时能单独解释的问题。

- Local publication glue：BVH finalize 在既有 64 B header 的保留字中发布 nodes/references/payload 三个偏移。inline traversal 读取当前不可变 publication；移除 shader generator 的 scene-plan 参数并迁移生产与直接 oracle 调用方，积分 pipeline 复用现有 device cache。未修改 donor 采样、guiding、MSME、radial、hit/material 或 trace 域。
- Cost Card：不新增 GPU 分配、binding、ray、pass 或 submit；BVH finalize 增加 3 个 u32 store，traversal 读取已绑定 header 的 3 个偏移字段。CPU/cache 避免为仅数据变化生成和编译不同的完整积分程序。Find/Resolve 两个独立 pipeline 同时准备。
- 真实 GPU 回归：`surfel-gi-inline` 通过 producer→TLAS/BLAS→hit/material、pin 积分逐状态对比及 stack spill。新增同一 tracing pipeline 消费容量 40/64、相同 40-leaf 树但不同 references/payload 布局的检查，hot/storage 两种栈均命中正确，无 GPU/page errors。
- 真实页面：929×861、原场景/相机、scale 1、完整 Balanced 与 VSM/Ultra AO/SSSR/FSR3。原基线约 93 s 首次 view-settled；修复后首次约 35 s，后续零星 texture demand 到约 45 s；积分编译 10→1。首次出图仍约 19 s，单次积分编译仍约 7 s。非 cold-cache/thermal/1080p 或稳态 FPS 资格。
- GI 画面检查：覆盖视图大部分有效；关 GI 会恢复天空 IBL，不能据此期待关后必然更暗。示例增加 direct-only/完整/间接光对比与实时显示曝光，Integrated 默认 +1 EV、Bistro 0 EV，仅修改显示映射。0 EV 的回查保留既有输运效果；不把整体提亮称为 GI 算法精度改善。
- 验证：engine typecheck / fresh build:test、Sponza typecheck / build、6 项直接 example 测试通过；当前页面对比与曝光切换无 reload、无新增积分编译、无 GPU errors。本地报告在 `.local/sponza-startup-optimization/`；先前完整模块性能/画质资格边界保持原记录。

### 2026-11-03：Surfel 示例共享 Tweakpane 参数面板

- 直接依赖 Tweakpane 4.0.5 / 类型依赖 @tweakpane/core 2.0.5，固定 revision、MIT、源函数与本地映射见[既有来源账本](../porting/renderer.md)。共享宿主/主题/scalar binding 与 GI/physical sky sections 归 examples/shared，单示例只组合 scene/camera/diagnostic actions。无手机适配、无渲染算法/质量参数变更。
- 参数真实 owner 保持 Renderer / PhysicalEnvironmentInput。只提交变更字段，拖动结束提交，程序刷新有来源保护，同值不调用 setter，编辑焦点保护、拒绝回填和错误显示。Renderer 增加 O(1) desired default fixedExposure getter，不读取 GPU、不改变曝光写路径。
- 一个500ms可见调度器读有限标量，未变化不改DOM，折叠分组跳过；隐藏/后台/销毁停刷新。移除原逐帧表单DOM读取与1500ms自动 counters/JSON；GPU exposure/counters/capture只在显式动作请求，异步结果核对当前scene/panel。时间采集按scope独立显示valid样本数，缺失不当0、不相加为整帧。
- DevTools仍只作诊断/Views，不增加效果调参；同时闭合其既有全局mousemove/mouseup解绑，并在隐藏时不进入timeline hover。重复mount/dispose三次新增6个鼠标监听全部释放。
- 成本边界：被动参数UI GPU ADD 0 query/readback/resource/dispatch/submit；CPU/DOM随控件数有界，仍有定时标量读、样式/layout及库下载/解析成本。不宣称FPS提升或完整性能资格。
- 验证：engine/examples typecheck、Surfel production build、5项独立物理输入/动画/生命周期/交互时钟语义检查通过。真实页面验证GI/Sky互斥、外部GI回显、场景切换、相机拖动、一次counters读取与24/24有效GPU scope采集。独立无GPU控件检查：拖动中0次setter、松手1次；读入不回写；焦点不覆盖；拒绝恢复；稳定DOM；隐藏/模拟后台/detach/dispose停采样。后台检查为合成visibility事件，不冒充真实浏览器后台节流资格。
- 原失败分类保留在本地 .local/gui-research-2026-11-03：Node strip-only不支持parameter property，已改显式字段；一次Playwright误点Tweakpane零尺寸原生checkbox超时，按可见label重跑通过。未放宽生产断言。未进行同条件UI自耗时/GC/提交吞吐P50/P95基准；只有功能采集，不提升GI或面板的性能状态。
