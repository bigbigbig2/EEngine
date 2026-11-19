---
id: implementation/eengine-gi-v3-execution-2026-11
state: current
verifies:
  files:
    - engine/src/render/gi/v3/GiScreenAbi.ts
    - engine/src/render/gi/v3/GiScreenGuide.ts
    - engine/src/render/gi/v3/GiView.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_material.ts
    - engine/tests/oracle/gi-v3-screen-gpu.mjs
    - engine/tests/oracle/gi-v3-sponza-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-screen-fixture.mjs
    - engine/tests/oracle/reference/gi-v3-screen-math.mjs
    - engine/src/render/gi/v3/GiRadianceSolver.ts
    - engine/src/render/gi/v3/GiRadianceAbi.ts
    - engine/src/shaders/gi_radiance.ts
    - engine/tests/oracle/gi-v3-radiance-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-radiance-math.mjs
    - engine/tests/oracle/reference/gi-v3-radiance-fixture.mjs
    - engine/src/render/gi/v3/GiHybridQuery.ts
    - engine/src/render/gi/v3/GiQueryAbi.ts
    - engine/src/shaders/gi_hybrid_query.ts
    - engine/tests/oracle/gi-v3-query-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-field.mjs
    - engine/tests/oracle/reference/gi-v3-spatial.mjs
    - docs/design/eengine-gi-v3-surface-radiance-2026-11.md
    - engine/src/render/gi
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelStore.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/gi_active_surfaces.ts
    - engine/tests/oracle/gi-v3-voxel-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-coverage.mjs
    - engine/src/render/gi/v3/GiBrickPool.ts
    - engine/src/render/gi/v3/GiWorldDemand.ts
    - engine/src/render/gi/v3/GiSourceCatalog.ts
    - engine/src/shaders/gi_world_coverage.ts
    - engine/tests/oracle/gi-v3-world-gpu.mjs
    - engine/tests/contract/gi-v3-world-demand.test.mjs
    - engine/tests/contract/gi-v3-planning.test.mjs
    - engine/tests/oracle/gi-v3-planning-gpu.mjs
    - tools/gi-v3/sponza-census.py
    - engine/src/render/rayquery/WorldRayScene.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/GeometryQueryCut.ts
    - engine/src/gpu/GeometryQueryCoverage.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/NativeGiMaterial.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/WorldRenderState.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/index.ts
    - engine/src/devtools.ts
    - examples/integrated/sponza
    - validation/labs/sponza
    - tools/gpu-oracle.mjs
---
# EEngine GI V3 执行文档

日期：2026-11-17。源码研究基线：`f6c0678d286ceecda9b745af6ceb2ea105a3c440`。唯一目标设计为[GI V3详细设计](../design/eengine-gi-v3-surface-radiance-2026-11.md)，全局约束见[母稿](../architecture/native-shading.md)，失败分类见[VALIDATION](../VALIDATION.md#validation-failure-contract)。

## 1. 授权、当前事实与实施状态

用户先后授权设计/M0至M4，本轮明确授权严格完成M5及设计/执行逐项核对。当前范围到M5闭合，停止M6边界。不使用子agent，只使用仓库内skill。

当前生产仍为Surfel GI V2；V3生产闭包尚未实现。当前Geometry Query虽有world demand/cut接口，但精确源面强制细化、完整WorldRayScene、GI material缺emissive、pre-Surface缺本帧Motion/HDR等事实已在设计对照表处理。B++与World/View Phase1历史终止，不恢复其ABI或施工路线。

| 单元 | 当前状态 | 对外结果边界 |
| --- | --- | --- |
| 文档与源码/来源核对 | 本轮已完成正文；文档检查结果见末节 | 只有设计，不代表V3算法/GPU/性能通过 |
| M0 约束/profile/容量/API冻结 | 已闭合，详见第12节 | 固定profile/内部规划/最小GPU可行性通过，无生产或GPU盈利声明 |
| M1 World demand/coverage/pool事务 | 已实现并核对闭合，详见第13节 | source-ready目录/assignment/事务，不代表geometry或radiance有效 |
| M2 Voxel/native material/exception closure | 已实现并核对闭合，详见第14节 | geometry/native material/attachment，尚无distance/radiance/最终production |
| M3 Occupancy/distance/hybrid query | 已实现并核对闭合，详见第15节 | 独立新query闭包；distance诊断保留、常规DDA；尚无radiance或最终生产切换 |
| M4 Surface Radiance Solver | 已实现并核对闭合，详见第16节 | ordinary/exact双代B、direct seed/多反弹/动态epoch与生命周期；未最终生产切换 |
| M5 Screen Probe/Native isolated closure | 已实现并核对闭合，详见第17节 | 独立guide/probe/D/history→相同Native数学；未生产切换 |
| M6 原子生产切换/Sponza集中验收 | 未开始 | Surfel旧生产owner未删除 |

执行顺序为M0→M1→M2→M3→M4→M5→M6。每单元完成architecture review、相关编译和少量独立语义/生命周期检查；GPU作业串行。不每patch全套build/browser/benchmark，不以整Renderer FPS资格阻止前置编码。M6集中新鲜build:test、完整接线/画面/容量/成本。完整组合正式热稳性能与AAA资格另留最终集成，但已知缺陷、漏工作、失控容量不能延期。

未来用户若授权连续实施，按该轮明确范围推进；未连续授权时单元闭合停下一边界。整个GI模块结束后停下一大模块，不自动做大世界远场、skinning或反射重构。

## 2. 施工不变量和共享交付物

- 当前模块只有一份目标设计与本执行文档；状态、失败、实测与未运行原因只写本文件，不复制到导航/设计。
- 新闭包隔离构建/验证完整后，M6一次切换所有production ownership并立即删旧依赖；稳定边界不保留V2/V3选择器、桥或旧fallback。
- 所有工作进入既有GPUCommandContext/frame submit，无独立GI submit、同帧readback控制或CPU根据当前ray count发工作。
- 页缺失、coverage不全、形变未接入、ray budget耗尽、容量拒绝都是Unknown/continuation，不能当环境miss。
- 更新预算只决定先后，不允许截断source identity、triangle、pixel、exception side或合法ray。count/scan/admission/scatter必须完整。
- 新实现采用/移植范围必须对应[来源账本](../porting/renderer.md#gi-v3-source-map-20261117)。移植项先有license/具体函数映射，再独立oracle及生产consumer；此三者齐备才提升相应adoption。
- debug/counters只对实际产品，异步读回仅显式diagnostics或延迟streaming。无当前consumer的数据不分配。

建议运行时结构：`render/gi/v3/`放world/coverage/voxel/exception/distance/radiance/view owners，`shaders/`放对应生成器；共享Geometry Query/BLAS/material代码继续归现有owner。名字可按实际代码调整，但不能把算法吸入Renderer或Loader。

每单元评审统一检查：producer→产品→全部当阶段直接consumer、binding/reset/tail、limit/admission/overflow、唯一writer、commit/abort/retry、迟到callback、device epoch、所有fence退休与成本卡。未接下游consumer明确归M5/M6，不用占位consumer冒称生产验证。

## 3. M0：固定可执行profile和资源边界

**目的：** 把草案候选变成可实施决定，不先做多周benchmark或预建完整宿主。

### 工作

1. 重新核对授权时HEAD、working tree及`RendererCore/FrameProgram/NativeSurface/GeometryQuery/NativeGiMaterial`真实消费者，记录与本基线差异；不得按历史B++接口施工。
2. 固定选中profile：8³ interior、5层clipmap、精确source cut、occupancy DDA+局部lower bound、exception attachment、双代radiance、16px/6×6/L2/两次filter/full-rate输出。
3. 逐项确认设计中的具名算法变更：MASK conservative envelope+exact、区间exact而非完整WorldRayScene、双面attachment、Unknown终止、Jacobi、diffuse-only历史、硬边界拒绝及receiver补采样、排除donor额外AO。不得把它们统称binding适配。
4. 固定GiWorld/GiView API、全局GI配置名称、产品量纲、revision字段和失效表；确认不保留`surfelGi`别名/双owner。先设计内部GPU stride/offset，说明完整身份冷目录如何解析，generation wrap如何强制失效。
5. 按实际device limits规划pool/banks/attachments/source refs/scan/continuation/stack/screen/retired admission，计算乘法溢出、allocator索引和dispatch上界；完整列resident/pending/scratch/history/retired及GI源页pin。
6. 核对完整Sponza lock/source/license/当前cook和world AABB/scale。确认coarse覆盖整个模型与移动路径，world bounds外“无几何”由谁证明。
7. 为源kernel建立最小pinned reference输入和license/NOTICE清单；可把下载源码留`.local`作研究，生产复制需随包携带MIT attribution。Brixelizer仍是参考，禁止暗中升级为已移植。
8. 用设计公式核对8³/16³、sparse占用0/50/100%、distance/exact break-even。16³完整GPU配对可留M6前的局部成本对照，不影响M1开工。

### 输出/关闭条件

- 一个完整profile、一个API、一套可准入容量模型，无待定的必要生产owner。
- 参考实现映射可定位到源文件/函数；没有核心算法步骤被标可选后删除。
- 只做必要的CPU容量/数学核对与最小shader可行性检查；没有正式性能通过声明。
- 如果完整材质/geometry/limit无法支持目标，报告具体缺口；质量/能力改变需按用户授权处理，不自行切4～8ray或粗cut。

## 4. M1：Scene demand、coverage和稀疏pool事务

**输入：** current Scene/instance snapshot、VG Products、Query cut/streaming、View union、M0资源profile。

**输出：** 可独立验证的brick目录、pending allocation、source assignment与完整coverage；不提前生产可用D。

### 工作

- 在`WorldRenderState`下构建Scene/device唯一GiWorld。View注册/注销需求，合并空间union；camera原点不直接清world。
- 复用`GeometryQueryWorkingSet`延迟feedback、`requestQueryCut`、`queryPagesAvailable/retainQueryGeometry`，但GiWorld独立管理自己的consumer注册/撤销与epoch。
- 为brick域提供局部完整coverage：静态当前Product、合法material、instance lifetime/transform、形变/透明不支持项均有明确flags。不能沿用全局certificate导致一个无关缺页污染所有brick，也不能忽略域内缺页。
- 实现logical key/toroidal table、checked allocator/free list/generation、known-empty directory、pending/active/retired映射。空区域只分目录，不分surface payload。
- 完整count/scan/scatter产生cluster/brick assignment；source overlap和长triangle引用可续作，overflow拒绝candidate且留下完整需求。
- 捕获revision；source变动标旧/新AABB；普通构建lease到fence后释放。并发candidate数量P受准入上界约束。
- 实现submit/abort/retry角色推进和allocation回滚；device loss拒绝迟到feedback与PSO；Scene退役撤销streaming consumer与pins。

### 独立验证和关闭

CPU核对负坐标/floor/mod、环绕key alias、generation wrap、capacity乘法；最小真实GPU输入验证完整/缺页/空域/不相关缺页、旧新AABB、count尾和overflow。首次encode后abort→retry不改变active目录；loss/retire后迟到结果不写新epoch，accounting归零。

不要求完整Renderer或Sponza此时能出V3画面。关闭的是pool/demand事务，不是radiance正确性。

## 5. M2：Voxel、native material、exact surface闭包

**输入：** M1 source assignments、VG页leases、native material publication。

**输出：** 一代pending surface store、exception index/attachments及geometry publication。

### 工作

1. 移植Solstice `voxelize_triangle/clip_span`投影扫描数学，保留必要边界/column覆盖；接当前VG source属性/变换，不走raster visibility list、不引入GLB副本。
2. Pass A deterministic winner+risk；Pass B单writer resolve。winner索引指完整source目录，不能用hash碰撞代替identity；normal/Le/ρ来自同一个candidate。
3. 扩native GI projection支持emissive，保留baseColor/metallic/alpha、实际UV/LOD/transform、VT反馈与材质lease。按unique program组织，binding超限时合法分阶段，不退General VM。
4. 区分ρ/Le dirty与alpha/geometry dirty。MASK/hashed使用保守envelope，真正接受/拒绝由现有native exact coverage完成；退化/薄面/开口/多面冲突进入exact。
5. 复用WorldRay共享BLAS acquisition、triangle/MASK/material求值；新增brick→descriptor完整空间索引和区间查询所需状态。生产不再依赖完整scene packed arena/TLAS；独立oracle可使用完整WorldRay作参照。
6. 建exception surface attachment的count→admission→scatter、primitive/fragment/side映射、代表点/barycentric、材质/geometry revisions和双代radiance空间。正反side独立，完整覆盖不能按winner截断。
7. 普通geometry完成后释放短期源pins；exact长期pins记录因果账。geometry snapshot在source/coverage/attachments/material同时匹配时发布，abort撤销pending。

### 验证和关闭

最小GPU核对投影扫描与独立triangle-box覆盖；长/退化/边界三角形、多writer重叠不拼字段、normal/UV/LOD/纹理解码、VT缺页与feedback、MASK reject继续遍历、薄墙双面locator、attachment/ref容量拒绝恢复。普通和exact路径必须都产生非零有效surface，不以全部Unknown通过。

M2只证明几何和材质/attachment定位，radiance仍归M4。任何源算法省略必须写明原条件与本地等价/差异，不能写“采用Solstice”代替映射。

## 6. M3：Occupancy、保守distance与Hybrid Query

**输入：** 一致geometry snapshot、occupancy/exception index/source leases。

**输出：** 可供world gather和screen使用的统一query，含status/nearest hit/locator/continuation。

### 工作

- 建已知空/unknown/nonempty/exception层次；父节点仅全children known-empty才可跳。
- 实现6轴L1距离变换和设计的L1/√3下界，f32向下误差，步长限制brick有效域；未知seed/边界不制造正距离。
- 实现brick/cell DDA、layer选择、前后向/零方向/平面起点/角点tie；层级切换不能重复取样或跳过空隙里的近面。
- 风险cell按有序t区间调用exact，最近accepted hit优先；exact miss返回DDA继续。返回合法面locator，不采其他side的radiance。
- query终止完整区分confirmed miss、Unknown域外、缺页、stale revision、step budget、fault。需要时保存GPU continuation，按完整队列/stack容量准入；同command优先完成，跨提交world continuation固定所有输入epoch/leases，screen未完成在下一帧重新采样，禁止向新camera帧续写旧结果。
- self offset使用真实surface位置与误差；source primitive/side只排数值自交，不跳整个instance。
- 距离加速有明确counter：field build bytes/time、query reads、DDA步数、跳过cell和额外成本。关闭distance只允许诊断同算法结果对照，不能留下双生产后端。

### 验证和关闭

独立CPU对小brick枚举occupied-box真距离，所有GPU `d_safe≤d_true`，空seed/边界/unknown仍成立；oracle不能复用同一WGSL公式当唯一预期。真实GPU穿薄墙、邻brick、远层/返回近层、MASK继续、nearest exact与voxel排序、max_steps/continuation满、域外不当sky。

结果含hit/miss/unknown/fault各分支有效触发及负例；验证按实际f32误差冻结容差，不在失败后放宽。局部成本不盈利时可记录保留DDA、移除常规field税的明确设计调整；不能为了distance名义使用错误跳步。

## 7. M4：Surface Radiance Solver

**输入：** M3 query、M2完整surface/attachment、Sun/sky/local light/native environment products。

**输出：** 带geometry/material/light/environment revision的双代surface radiance。

### 工作

- 同一radiance pool update处理普通surface和exception attachment，正反side独立basis/visibility。
- Direct注入Sun、当前支持local lights；环境在cosine gather miss消费一次；Le每表面一次。sun disc与sky分离，camera light cluster不能漏屏外灯，VSM无完整coverage不能直接复用。
- 严格previous-read/candidate-write，保留未更新tail，copy或不可变页引用均计成本；同world多View只调一次world round。
- 实现独立direct/emissive seed初始化，区分同epoch已初始化B与间接收敛confidence，避免cold/light变化后邻面互相Unknown死锁；实现α定义、有效样本与Unknown whole-cohort拒绝、variance/age/dirty优先级、最大等待和有界refresh。
- Light变化刷新direct及间接依赖，old bright history不能永久valid；geometry/material变直接失效旧locator。场景revisions持续变化时不无限重启所有构建。
- scene-linear scale/range/finite验证，f32计算、packed存储；无任意energy clamp或ρ缩小。无法表达HDR要显式失败/冷切scale或f32profile。
- 连续sun/sky变化固定当前lighting snapshot轮次，更新coalesce到下一轮，声明capture age，防止每帧重置冷启动；独立GPU timing/counters区分gather、shadow、exact、material/VT、invalid cohorts、更新age，而非将总Integrate称纯traversal。

### 验证和关闭

解析常量环境与cosine π；两/三表面离散传输、Le一次注入、direct一次注入、ρ闭环、薄墙两侧不串光；跨workgroup强制读取previous，变暗/关灯/新表面刷新与Unknown拒绝；abort/retry parity、material/geometry/light epoch和FP16范围。CPU f32或高精度reference独立于生产shader，记录MC样本/方差。

关闭需有非零多反弹、动态变化、完整更新上界及内存证据；不要求此时已跑整Renderer FPS。初始3条world cosine rays是起始参考，真实confidence/响应与最大age需核对，不以EMA掩盖低质量。

## 8. M5：Screen Probe与隔离Native闭包

**输入：** final Visibility/Depth/instance transforms、world snapshots、previous submitted histories。

**输出：** 全率D/有效性、下一版screen history、可验证的Native消费闭包。

### 工作

1. 新增窄GiScreenGuide；从winner/source与当前/上一矩阵重建position/normal/motion/identity。最终D按native receiver shading normal求SH；有normal图的program复用native normal projection及C/X/Y/LOD链，另留几何normal作拒绝依据，计额外采样/bytes。复用几何恢复helper，不读尚未写的本帧temporal seed，不造Universal SurfaceRecord。
2. 适配现有final HZB的nearest/FP16/非POTcoverage并做最小GPU对照；无法保留donor语义则用明确R32 nearest pyramid，补成本与生命期。
3. 移植完整16px/6×6 probe jitter/direction/短screen trace；命中定位world radiance，合法previous diffuse outgoing加速，无效继续world。不能默认采最终HDR。
4. 忠实SH9 basis、等面积2π/N、下侧mean mirror、finite处理；保留step1/2两次spatial filtering与近4/外12重建。明确Unknown方向mask和partial cohort策略。
5. 加硬depth/normal/identity/side拒绝，防墙后混合；缺支撑生成补充receiver队列，完整全屏最坏域capacity，不能让小物体永远无GI。
6. 时域历史深度斜率/normal/revision/motion验证、camera cut/resize reset、current/previous角色只在submit推进；不复制donor额外screen AO。
7. 在同一NativeSurface shader消费数学的隔离宿主中核对`D×diffuse×material_visibility`，不二次π/IBL/AO，clearcoat/HDR语义一致。
8. 按需在NativeSurface已有材质求值结果写下一版`GiDiffuseOutgoing`，并保留identity/depth/normal/scale/revisions；不回注world，不增加第二遍全率材质求值。
9. FrameGraph明确world read/write、guide/HZB/probe/D/history feedback宏依赖；无当前帧环、跨queue假同步或新frame submit。

### 验证和关闭

最小真实GPU覆盖非整除尺寸、背景/tail完整写域；常量环境`D=L`，normal map/几何normal差异；穿墙拒绝、少支撑小面、camera/刚体motion、disocclusion、preExposure变化、invalid previous image继续world。frame abort/retry不翻history；View resize/retire不释放Scene cache，两View共享只读/有序更新通过。

M5可用隔离closure验证新producer→D→相同Native数学；不得把V3挂旧Surfel填空，也不能把隔离结果称正式production cutover通过。

## 9. M6：原子切换、删除与Sponza集中验收

### M6a：一次ownership切换

M6a 的进入条件是 M1～M5 隔离闭合，并满足用户对本轮性能架构重构设定的切换前要求。当前剩余架构缺口见[第18节](#18-m1m5性能架构重构实施结果2026-11-19)。切换时在同一单元修改全部直接消费者。

| 当前owner/seam | 切换要求 |
| --- | --- |
| `WorldRenderState.surfelGi` | 唯一GiWorld，Scene/device共享，View注册/退役完整 |
| `RendererCore` prepare/settings/releaseWorld/releaseView/error/recovery | 新GI API、事务/设备epoch、streaming consumer，不留下旧pending/error链 |
| `RendererConfig`、`index.ts`、`devtools.ts` | 只导出V3设置/诊断，解释生命周期/能力/成本，不保留旧别名 |
| `FrameProgram`、Bindings、Lowering | GI stage/products/binding/reset/graph依赖全部切换，无旧cache import |
| `GpuNativeMaterialPublication`/`NativeGiMaterial` | emissive/coverage/VT真实projection与retainGi代际完整 |
| `NativeSurface`/shader profile | 唯一D consumer/绑定，新增按需diffuse outgoing，HDR writer仍唯一 |
| DevTools/panel/shared controls | counters/debug/设置驱动新API，不显示旧MSME/radial/guiding伪指标 |
| 所有直接示例/测试/distribution | 迁移调用与编译；完整验收仅Sponza，不扩大场景矩阵 |

立即删除Surfel pool/grid/spawn/find-missing/MSME/guiding/radial/integrate/full-rate resolve及仅其使用的noise/manifest runtime依赖；共享WorldRay BLAS/material/几何lease仍被V3消费则保留。旧表示测试删/迁，存活语义由新owner承接；不能为了旧oracle复活生产链。保留Git与历史V2记录，不改写原性能/失败。

本单元阶段内允许临时断链，稳定结束只有V3生产owner；无“双后端先上线再慢慢迁移”。若新闭包真实不可用，保持未完成并局部修复，不拿A/B桥当稳定边界。

### M6b：新鲜编译和直接检查

依赖未变不运行npm ci。最终代码固定后集中运行：

```powershell
npm --prefix engine run typecheck
npm --prefix engine run build
npm --prefix engine run build:test
npm --prefix examples run typecheck
npm --prefix examples run build:sponza
```

按实际新增文件显式选择少量contract/oracle，不按`*gi*`扫所有旧测试。GPU入口沿用`tools/gpu-oracle.mjs`登记具名V3 oracle；本文件不虚构尚未存在的可执行case。工具/registry必要变更只跑其直接检查，源码-only不能替代installed-dist消费者；新GPU资产/NOTICE导出需分发验证。

### M6c：唯一完整场景Sponza

资产固定`examples/integrated/sponza/source-lock.json`的Khronos revision `8f492390ddc7a2ae221a1369ef560589cf8c70fb`，完整原始primitive/material/instance、许可与hash保留。当前示例既有atrium/arcade/upper/overview与`sponzaDemo`camera/frames/report/release可复用；独立validation宿主/诊断工具迁移新API，examples不冒充formal runner。

| 检查组 | 动作 | 关闭证据 |
| --- | --- | --- |
| 稳态画面 | 四视点、固定曝光、足够完整world更新轮次 | D与HDR capture、非零valid provider、反弹/遮挡和能量可解释；不能只断言出图 |
| camera/world分离 | 缓移、快速转向、cut、跨slab来回 | unchanged brick不重建，屏外墙仍遮挡，history无拖影/跨面 |
| Sun/sky/material | 改方向/强度、off/on、ρ/Le/alpha编辑并恢复 | geometry与radiance dirty正确，关灯残留有界，MASK继续查询 |
| 刚体 | 移动既有实例再复位 | 旧新bounds、ghost occluder、两side radiance和motion正确 |
| Streaming | 故意延迟页/更新cut后恢复 | Unknown不当天空，恢复后完整coverage，源pins可回收 |
| 容量 | N/P/X/ref/queue/stack接近满与拒绝，异常比例0/50/100% | 不漏面/ray/pixel，容量错误可见，candidate原子拒绝与重试 |
| 生命周期 | 首submit前abort、奇数resize、两View交替/释放、GIoff/on、device destroy/recover、Scene release | parity/camera不乱进、无pageerror/late callback写新epoch、owner ledger与pins归零 |
| 组合 | Native/VSM/AO/SSSR/VT/FSR3当前配置同开，1080p/renderScale1 | 单一HDR writer/无double AO/π/IBL、实际dispatch/work量、全owner同时峰值 |
| 粗成本 | 冷构建、稳定、clipmap滚动、全light dirty、exact-heavy分别采样 | GPU stage有效时间/样本数、CPU编码、bytes/cell/node/rays、不能缺timestamp记0 |

Sponza脚本应覆盖完整原场景，不缩最终场景、调SSE或减少实例来过预算。图像比较固定lighting/exposure/camera/frames/build/adapter；off GI恢复IBL，亮暗差不是单独正确性依据。需要参考时对同一锁定Sponza/rays做高样本exact离线积分，记录材料/环境/normal合同；旧Surfel不作为绝对真值。

独立语义阈值在看生产输出前根据f32、MC标准误和voxelfootprint冻结；记录误差/方差而非事后调容差。完整Sponza稳定正常窗口必须没有非注入Unknown/fault/failed cohort/capacity拒绝；注入失败窗口有明确拒绝和恢复结果。

### M6d：Architecture review与停止边界

核对设计每个owner/产品在真实代码有唯一producer与所有consumer，实际删除Surfel专有依赖；无仅测试路径、空consumer、永久fallback或失控资源。将实际支持profile、真实未支持项、原失败及修复、编译/GPU/画面/生命周期/容量/粗成本和未运行内容写到本执行文档。

来源逐项source review+独立oracle+真实生产GPU消费齐备后，只提升对应切片adoption；本地DDA/exception管理不伪称Solstice移植。`docs/domains`仅此时更新实现事实；旧V2设计改history但保留执行记录/原失败。导航只指authority，不复制进度。

大模块闭合不强制较GI关闭更快，不因未达旧V2毫秒目标拒绝功能；若要宣称比V2更快，必须另有相同质量/覆盖/设备/热状态的真实配对，不能拿历史短样本比较。最终完整Renderer热稳P50/P95/AAA/4GB同时峰值资格归后续集中整合，本轮不冒称通过。结束停下一模块边界。

## 10. 风险责任与失败处理

| 风险/失败 | 当前负责单元 | 不允许的处理 |
| --- | --- | --- |
| 粗Query cut无coverage proof | M0/M1 | 直接设maximumError或root当occluder |
| exact仍带全场景AS/页pin膨胀 | M2/M6 | 只报ray少，不算构建/内存 |
| 薄墙两面共用radiance/开口封死 | M2/M4 | 平均normal/RGB或强制低风险 |
| unsafe distance/跨brick跳漏 | M3 | 依赖近似JFA或放宽图像容差 |
| 无边界证明却采天空 | M1/M3 | 以edge fade或confidence补亮 |
| 多反弹race/双计direct/发散 | M4 | 降ρ、clamp最终能量、吞NaN |
| 本帧Motion/HDR依赖环 | M5 | 预填正确纹理或旧Surfel供数据 |
| probe跨墙/小物体无支撑 | M5 | loose fallback、丢pixel或减少场景 |
| 全屏history/guide峰值超限 | M0/M5/M6 | 只报world payload，漏pending/retired |
| 接线/生命周期已知bug | 相应owner，本轮闭合 | 标“最终集成再测”延期 |
| 普通性能调优/正式热稳资格 | M6粗成本→后续整合 | 把有界或测试通过称性能改善 |

失败保存source/build身份、输入、原日志、GPU输出；分类implementation/architecture/retired ABI/fixture/lifecycle/numerical/environment-tooling/performance。定位根因后局部修复并重跑原例及直接回归，不恢复旧架构、不吞异常、不跳必需断言、不放宽容差。偶然复跑绿色不能追认旧失败已修复。

## 11. 本轮文档交付与验证记录（2026-11-17）

- 已读取用户GI V3附件、仓库内writing-technical-design skill、文档导航/母稿、engine/render近目录约束、GI/Query/material/NativeSurface/FrameProgram/HZB源码及V2实际执行记录。
- 已获取并核对固定Solstice GI源与MIT；获取Brixelizer上述固定revision的文档/关键source作候选比较。研究副本位于`.local/gi-v3-research/`，不等于生产vendoring或来源adoption。
- 新增本执行文档及对应详细设计；更新导航和既有来源账本。没有修改运行时代码，没有切换GI owner，没有运行GPU/浏览器/性能测试。
- 已检查两份新文档及导航/来源账本新增内容的12个本地链接/锚点、frontmatter verifies.files和代码围栏，引用路径存在；复算1080p参考小计277.8818MiB与4096 brick的104.75MiB；`git diff --check`通过。额外normal/history/continuation/AS/scratch/retired明确不包含在该小计内。这些检查不证明算法实现或GPU性能；文档改动未运行engine编译/浏览器/GPU测试。

## 12. M0实施结果（2026-11-17，文档提交8d016a4d之后）

用户本轮授权复核修正文档、提交并开始M0。文档提交`8d016a4d`已完成；本节记录其后的M0结果。**M0规划/profile/ABI可行性已闭合，停止M1边界。当前仍是Surfel V2生产owner。**

### 完成的实际代码与裁决

- 新增内部`GiV3Abi/Settings/Capacity/Math`：固定profile、96B exception布局、negative floor/mod/rebase、分配前checked容量账、固定bank与active/candidate/retired owner admission。没有Renderer/GiWorld资源owner、voxelizer、DDA或solver，没有导出新公共API/旧API兼容桥。
- 公共切换名称、内部prepare/encode/submit/abort/fence合同、u32 identity/generation耗尽策略和阶段binding责任已固定于[设计M0合同](../design/eengine-gi-v3-surface-radiance-2026-11.md#14-m0冻结的实现合同)。运行时状态机/实际字段填充属于M1～M3，不把预留称实现。
- 补正原设计cross-frame continuation：同command有界批次优先完成；world续作固定原始输入及所有epoch/lease，screen旧ray不得向新camera帧写结果。连续lighting变化按捕获轮次coalesce，保留age，不每帧重置seed。
- 冻结8³、6×6、SH9、两次filter、3cosine world rays。16³未作GPU速度配对；同h源AABB候选payload为8³约49.99MiB、16³约82.06MiB，支持8³的当前存储粒度选择，不证明GPU更快。
- 1M exception不足以证明Sponza最坏准入，故显式Sponza研究profile用4M×96B、四固定96MiB bank。完整primitive身份不按fragment重复分配第二份cold identity，1M cold entries覆盖当前源primitive/side数量仍须M2实计；fragment本身保留完整instance/geometry identity和source locator。

### 源资产与容量检查

可复现只读工具：`python tools/gi-v3/sponza-census.py --output .local/gi-v3-research/m0/sponza-census.json`，仅用Python标准库。固定75文件bytes/hash全部验证，glTF sha256`646c10cb...501`、bin`fdbdbfb6...1bd`；262267 triangle/103 primitive/25 material/69 image、3MASK且双面、22OPAQUE，完整source不修改。

统计涵盖5层所有源triangle AABB，使用outward nextafter包括接触边界。不同8³brick1969；cell-AABB refs2,840,874，按已声明双面计算side-AABB refs上界3,059,427，triangle-brick refs1,399,960。不是triangle-box SAT occupied count、GPU f32最终覆盖、品质或生产capacity证明；近退化处理/rounding、运行时新增实例和实际exception分类由M2计数。最大单triangle在0.2m下AABB达12,760cell，证实需要分块任务，不能单lane扫无界AABB。

本机已有release root为`eengine-asset-release-v2/exact-soa4-query4-image5-scene1`，releaseId`bb1d33a749d051e77c4c4c5fcbb67e4827cb8f007fe0256f2180943c57e54100`，root sha256`d3052a9f908a89c741c56aca0c05493578677bcddb49f222f055df3c762e9a14`；cook receipt源sha与scene-info一致，103job decodedPageBytes合计12,282,800B。没有recook/改schema，未运行完整release加载，不能据root自报兼容称GPU资产通过。

0.2m×5层最粗307.2m覆盖已核对完整AABB与四视点。Sponza planning在128MiB/binding、8storage/compute、128lane/2KiB工作组最低需求下：world810,851,840B（773.2886MiB），1080p View318,590,396B（303.8315MiB），总1,129,442,236B（1077.1201MiB）。没有实际创建这些大buffer；该账含source128MiB reservation，真实AS/pins/build/material追加不得越限。M1～M6必须落实完整准入和真实分配峰值，不能称当前显存使用或4GB资格。

### 本轮实际验证

1. 新鲜`npm --prefix engine run build:test`通过（含tsc）；最终源码build identity `c1d16822ab84520df2562d3f28cb0a8df0414f0db2b3746646946855491263fb`。
2. `node --test engine/tests/contract/gi-v3-planning.test.mjs`：3通过、0失败/取消/skip。验证完整计账、128MiB/binding与4bank容量拒绝、owner replacement、整数/溢出/布尔/固定profile拒绝、负坐标floor、i32 rebase；不模拟生产GI结果。
3. `node tools/gpu-oracle.mjs gi-v3-planning --json`：硬件NVIDIA Turing、Chrome156，最终`status=passed`；3074组point lower-bound、2893正下界，逐项不超过独立CPU box-union几何距离（不加正容差）；128lane/2048B scratch跨lanebarrier结果、96B record stride/identity/state/radiance offset、四固定storage bank读取与tail检查通过。GPU/scoped/page errors和failedRequests为空。核对的只是局部scalar bound+layout/workgroup/bank，不是完整distance transform/DDA/renderer。
4. 首轮128B exception/旧容量结果和中间96B规划报告保留，最终采用96B与上述closed报告；没有用不同snapshot拼接资格。console出现favicon403但failedRequests/pageErrors为空，与shader/资源请求无关，不计生产画面结果。

Artifacts在`.local/gi-v3-research/m0/`：`sponza-census.json`、`build-test-closed.txt`、`planning-contract-closed.txt`、`planning-gpu-closed.json`。检查均无production cutover；来源仍not adopted。

### 后续责任

M1落实world/demand/pool事务与geometry覆盖；M2实际fragment/source计数、空间索引、材料/VT/binding union/BLAS lease；M3完整6轴transform、DDA/continuation和lower-bound有效域；M4/Q seed/全局反弹；M5真实normal/history/probe/Native；M6原子切换与完整Sponza。M0小shader不替代这些尚未实现的步骤。

未运行完整engine发布build、全examples、Sponza浏览器/画质/时间、installed-dist或完整Renderer性能：本轮只新增内部规划与最小数值/布局kernel，不接生产，依执行节奏留M6；没有性能/adoption声明。M0结束不自动实施M1。

## 13. M1实施、逐项复核与验证（2026-11-17）

用户授权严格完成M1、实现后对照设计/执行核对。本轮完成M1 source/demand/pool事务；停止M2边界。当前生产仍Surfel V2，无V3图像/D/radiance宣称。

### 按执行M1条目逐项对账

| M1要求 | 实际owner/产品 | 核对结果 |
| --- | --- | --- |
| Scene/device唯一GiWorld、View union | `WorldRenderState.prepareGiV3`、`GiWorldDemand` | 同Scene内部懒创建，epoch替换退休；重叠union去重、完整key/ring bucket；超logical容量整份拒绝 |
| 复用真实Query cut/streaming/lease | `GiWorld.prepare`、原`GeometryQueryWorkingSet`/`requestQueryCut`/`queryPagesAvailable`/`retainQueryGeometry` | 延迟cut不控制当前GPU工作；每consumer撤销，缺页不作empty；真实VG producer已在oracle接入 |
| 局部coverage完整性 | `gi_world_coverage::product_flags/instance_relevant`、cold asset/missing-group catalogs | 缺Product/page/material、GeometryPending、deformation、transparent、invalid transform均有Unknown flags；同Product局部缺页AABB相交污染，不相关区域保持可用 |
| logical key/allocator/free/generation | `GiWorldDemand`、`GiBrickPoolSnapshot`、GPU`allocate_slots/merge` | 完整signed xyz/level、toroidal bucket、generation；used/free-list、未变slot复用；known-empty无physical slot；代际耗尽明确拒绝 |
| pending/active/retired事务 | `GiWorld`submit observers、snapshot引用/fence、control publication | encode不推进active，abort保留旧角色，整份overflow的publishedGeneration=0；pending queue受P限制，全dirty backlog保留 |
| 完整count/scan/scatter | source catalog→GPU7阶段→row/reference/control | 259个非零row跨3block，独立计总数/offset/slot；reference与slot容量满整份拒绝，不截断；单triangle后续column拆分归M2 |
| 旧新AABB/revisions/lease | current/previous真实instance snapshot、identity比较、material lease/submit guard | 刚体移动两域dirty，旧位置empty、新位置source ready；未变slot跨多snapshot保留原generation；material/Product/source stale拒绝 |
| abort/retry/loss/迟到结果 | `GiWorld.releaseDemand/collectCapture/retire`、`GiBrickPoolSnapshot` | 世界序号仅submit推进；source副本与previous引用不早退；退休撤销streaming并拒late result；真实device销毁归零/幂等 |

设计第5节source coverage、第10节事务、第14节M0合同与新增[第15节M1合同](../design/eengine-gi-v3-surface-radiance-2026-11.md#15-m1产品与事务实现合同)逐项对齐。M1只发布source-ready，不提前宣称geometry/radiance有效；M2实际payload、fragment、native emissive/VT仍未实现，不被当成M1缺陷延期。

### 实际验证

- 新鲜`npm --prefix engine run build:test`通过，源码身份`a21a037ed0a65ac1c21e39315a45d158a8abbabd0048e4809d6b5b4a4ac98b54`；包含全部新增TS编译。
- 显式CPU：`node --test engine/tests/contract/gi-v3-world-demand.test.mjs engine/tests/contract/gi-v3-planning.test.mjs`，4通过、0失败/取消/skip。新增union、负坐标、小位移复用、容量拒绝、全轴输入验证和View移除；沿用M0容量/坐标关键回归。
- 显式真实GPU：`node tools/gpu-oracle.mjs gi-v3-world --json`，最终`accepted.json status=passed`；oracle sha256`ba43d03978969554dbec522bf8f533336220f2d9c6bcc3242652ce466c76244a`。硬件NVIDIA Turing/Chrome156，GPU/scoped/page errors、failedRequests均空。
- 真实WASM geometry cooker→VG Product/页lease→GpuScene source/identity→M1 assignment，11份snapshot：完整source、未知缺cut、局部/不相关missing-group、reference overflow、slot overflow、pre-submit abort/retry、259非整除rows、三scan block全非零独立计数、2项pending上界+259dirty不丢、刚体old/new AABB、GeometryPending unknown。非零ready provider及完整assignment引用已检查，不是全Unknown/恒empty通过。
- GiWorld实际延迟QueryWorkingSet连通、稳定camera复用、world pre-submit abort/retry、u32 generation耗尽拒绝、两View共享/释放、最后View空需求、Scene退役材质引用计数归零；独立第二设备真实destroy/lost后GI accounting归零和重复late retire幂等。
- 最后source snapshot固定后未再改production源码；文档链接/frontmatter源码引用、diff whitespace作收口检查。没有全Renderer/Sponza/browser画面或正式GPU性能资格；按执行M1要求使用最小真实GPU输入，不提前做M6完整宿主。

Artifacts：`.local/gi-v3-research/m1/build-accepted.txt`、`contracts-accepted.txt`、`accepted.json`及原失败/中间结果。原失败分类：`first.json`为宿主未申请Geometry所需16storage能力，分配前明确拒绝；`final.json`为浏览器assert shim无assert.rejects，改显式捕获/类型消息断言；`coverage.json`为fixture错把上一snapshot代际当slot原始代际，修独立预期。未放宽生产容差/断言、未减少输入、未恢复旧ABI。

### Architecture / WebGPU复核结论

本轮使用仓库内code-style/webgpu及最后webgpu-review核对绑定类型/stride、uniform48B、128lane统一barrier、pass间同步、buffer COPY/INDIRECT usage、max limits、单提交、创建失败清理、引用/fence、device loss及唯一owner边界。所有发现的source早退、工厂双释放、全Product缺页污染、pending脏队列丢失风险均在当前owner修复，未留“集成再修”。

来源分类是Local集成/已有Geometry owner复用；scan沿用本库VSM barrier-separated prefix组织方式，不冒称Solstice/Brixelizer移植；source ledger已补具体映射，adoption仍未提升。M1闭合不代表M2 voxel/geometry valid、M3查询、M4辐射、M5屏幕或M6生产切换完成。

## 14. M2实施、逐项复核与验证（2026-11-17）

本轮按第5节实现并核对 `GiVoxelStore` 与 native surface GI projection。生产仍保持 Surfel V2，M2输出仅是下一代 geometry/surface candidate，radiance、distance、screen 和 M6 切换不在本轮范围。后续性能重构已删除 GI 专属 `GiExactGeometry` owner，删除边界与新 M2/M3 closure 见第18节。

| 执行要求 | 实际闭包 | 结果 |
| --- | --- | --- |
| Solstice投影与column scan | `gi_voxel_build.ts` 的 `clip_span`、主轴投影、边扩张、plane spread、cell内重心裁剪；固定 MIT revision 记录于 `gi_voxel-LICENSE.txt` | 保留列扫描必要步骤；无raster list/GLB副本 |
| Pass A/B 与完整写域 | atomic count/winner/risk/side → 128-lane admission → fragment scatter → single-writer native resolve → publication | winner是assignment×128+primitive；overflow/fault/resolve不完整均整代拒绝 |
| native材质/UV/LOD/VT/MASK | surface GI projection包含baseColor、metallic、emissive、UV/C/X/Y footprint、material lease、unique program bins；VT缺页设Unknown并写wanted，MASK exact reject继续 | 无General VM；绑定按bin做完整limit检查 |
| exact几何与源几何复用 | M2/M3 cell-local interval直接复用 `query_triangle`、`triangle_hit`、native coverage 与完整source descriptor | 没有 WorldRayScene、TLAS、GI 专属 BLAS scratch 或全场 packed scene；source page lease 与 fence 由现有 Product/Query owner 管理 |
| attachment/identity | 96B exception、primitive/fragment/side locator、barycentric representative、geometry/material revisions、previous/candidate radiance清零 | 正反side独立；attachment不按winner截断 |
| 每面材质与普通薄面 | fragment独立16B nativeρ/Le，普通64B record保留真实plane；normalTS及几何plane分开 | 不从cell winner读取其他面的材质；区间只命中真实plane，不能用box膨胀假设厚度 |
| 源pins与AS | `sealGeometry`在所有窗口完成后读取exact cluster标记→释放普通页/普通shards/build scratch | readback只退休资源，不控制本帧GPU；shared exact页保留，retainedPageCount和pinBytes可查 |
| 增量与队列 | `reschedule`重填完整dirty backlog；source/material/key完全一致窗口保留，reused GPU publication确认后清dirty | 延迟cut暂缺期间保留有界旧输入但不发布为当前；移出需求/源失效立即退休 |
| geometry publication/lifecycle | `GiWorld.prepareGeometry` 在当前提交snapshot上构建有限pending window；M1 dirty row仅在M2 publish成功后清零；old candidate、source snapshot、BLAS、pins由fence退休 | abort/failure/device loss保留旧owner，accounting归零；过大window整份拒绝 |

### M2验证

- 新鲜 `npm --prefix engine run build:test` 通过；`git diff --check` 无空白错误。
- 真实GPU `node tools/gpu-oracle.mjs gi-v3-voxel --json` 通过（NVIDIA Turing/Chrome156，GPU/scoped/page errors为空）：真实WASM Product→VG lease→GpuScene source，17,521 fragments、34,989 attachments、171 occupied cells，其中161 exact/10 ordinary；local exact三条查询、fragment/attachment容量拒绝和abort/retry均通过。
- 独立双精度 CPU SAT 判定驱动的 GPU coverage reference 同一oracle通过：72个长/边界/近退化/随机三角形，2,404个独立triangle-box相交单元全被覆盖，代表点位于cell内；零面积三角形不产生surface measure，也不污染候选。
- 同一真实Product覆盖native textured UV/mip0、VT缺页wanted→驻留重试used、MASK第一面拒绝后继续到接受面；所有结果完成finite/range检查。`ResourceAccounting`与fence退休回到0 bytes。
- 另含放大UV实际选择mip1、normalTS数值、ordinary plane hit/区间负例、fragment逐面emissive、跨bank末/首side身份、源seal后query与普通页query引用归零。bank边界是直接调用生产resolve的ABI探针，完整17,521 fragment的正常publication另有独立检查，二者不混称完整百万面压力。
- `gi-v3-world`扩展通过：12份基础snapshot、World有限geometry窗口、abort/retry、dirty全量/队列一致、seal、重复完整key的跨代窗口复用、material-only dirty=2保留geometry generation、退休/accounting归零。原有第二设备loss仍通过；本轮未额外跑完整M2 Product重载/全Renderer loss，完整组合归M6。
- 显式CPU合同25通过、0失败/取消/skip：query-material-publication、native-material-scene、gi-v3-planning、gi-v3-world-demand、geometry-query-directory、geometry-residency-replacement。

### M2设计/执行核对与边界

设计第5节的投影、Pass A/B、native emissive/UV/VT/MASK、共享BLAS、96B exception、完整count/admission/scatter与生命周期条款均有对应owner和GPU证据；设计第6.1的radiance/HDR约束尚未执行，故本轮不宣称radiance有效。Solstice仅按具体 `voxelize_triangle/clip_span` 阶段忠实移植，MASK随机挖空阶段明确排除并由现有native exact coverage替代；该来源仍标记为参考/本地适配，未提升为全算法 adoption。

按[设计第16节](../design/eengine-gi-v3-surface-radiance-2026-11.md#16-m2实际产品与成本修正)逐项核对source→geometry→native/fragment→attachment/exact→publish→dirty/refill→seal→retire闭包。普通低风险只允许完整投影plane patch；四bank、dirty分类、源pins及事务均已落实。M3只负责空间DDA/distance/结果合并，不接手本单元已知实现缺陷。

Cost Card已纠正：116B/voxel含64B attribute/plane+32B cell directory+4B未来distance+16B未来radiance；另48B/fragment（32B locator+16B材质）。Sponza world参考1095.2886MiB，View303.8315MiB，总1399.1201MiB；默认world ceiling从768修为896MiB以覆盖当前完整规划，Sponza仍1280MiB。BLAS按实际instance引用asset/cut，4096-triangle shard、allocator class与页尾上界准入；seal后释放ordinary-only shard与build scratch，不宣称仅构建异常triangle或Sponza已准入。

原失败与中间artifact保留于`.local/gi-v3-research/m2/`：`first.json`保留WGSL保留字错误，`third.json`保留AS allocator class失败，`sat.json`保留同buffer writable/indirect scope错误（独立indirect buffer修复），`lod.json/lod-source.json`保留fixture未声明UV导致mip0（声明真实UV/TANGENT后同一mip1断言通过），`world23.json`保留延迟cut丢旧窗口（保留已捕获完整key窗口并核对revision后修复）。未放宽容差/关闭断言。最终build、25项合同与两个serial硬件GPU通过记录在同目录，文件名/身份见提交前最终记录。

最后用仓库内webgpu-review核对layout/limits、112B params、pass间同步、128lane scan、独立indirect scope、96B和bank地址、source/material guards、abort/fence/loss与所有权。停在M3边界；未运行完整Renderer/Sponza画面、M3 distance、M4 radiance、M5 screen、M6性能；无净提速或全来源adoption声明。

最终固定源码身份`0996503bd5a987d7f736f90c4a869a025a937d544a6bb87d4fcbfa3af630cc9a`：`build-accepted.txt`、`contracts-accepted.txt`（25/25）、`voxel-accepted.json`与`world-accepted.json`均通过；voxel oracle摘要`e1d9cc320fbe9908641bf3405290d30fe4d7a5f5c5cafd714d35212cc31df07b`。两个GPU结果同一build身份，GPU/scoped/page errors为空；所有文档frontmatter verifies.files与直接源码/设计链接已核对，diff whitespace通过。

## 15. M3：Occupancy、保守field与Hybrid Query闭合

本轮基线`e1b5712d`，仅完成用户授权M3。使用仓库内eengine-code-style、webgpu、webgpu-review、writing-technical-design；无子agent。新增`GiHybridQuery/GiQueryAbi/gi_hybrid_query`，接入GiWorld、M2 native exact和资源规划；生产Renderer保持原M6原子切换边界，未向旧Surfel接入V3 query。

### 15.1 工作项与设计逐项核对

| 执行第6节/设计第7、10、16、17节要求 | 实际owner和关闭证据 |
| --- | --- |
| known-empty/Unknown/nonempty/risk，父节点完整空证明 | 每level冷key threaded树，GPU classify/masks/octant/depth reduce；只有完整矩形且children全部空才跳。空间oracle真实VG三brick含相邻fine与coarse覆盖，fine Unknown不被coarse取代。 |
| 六轴L1与L1/√3、向下误差、domain边界 | `build_window::sweep_line`六扫、`gi_point_bound`；非立方M2 envelope半径修正。独立Euclidean occupied-box与domain exterior CPU参考，32patterns×1024points共32768点，容差不加正数，所有GPU safe≤truth；20077个正值，非全部0通过。 |
| DDA/layer/零负方向/plane/tie | absolute crossing二分、半开ownership、全部ties、clip coarse到fine下次入口；9个基本ray+6个三brick空间ray；普通plane t=.1、薄墙两向t=.2/.18、coarse→fine两向t=1、开口/角点miss有效。 |
| 有序exact/nearest accepted/MASK继续/side locator | 真M2 fragment→共享BLAS/native coverage→state归约，完整visited count核对，无ray×shard结果。MASK第一sheet拒绝后t=.22；128条独立解析wall/aperture参考ray核对status和nearest t（2e-5固定容差），另有ordinary plane结果，距离开关state/locator/side逐字节一致。 |
| Unknown/outside/missing/stale/fault/budget/overflow | 真实完整instance AABB GPU exterior proof；缺窗口、注入旧publication、M1容量fault和覆盖空隙各触发独立status；outside用位于scene AABB内部的未覆盖区间，不能被误写sky。 |
| native alpha/VT语义 | 新建真实alpha纹理图/VT M2 store，发布后驱逐page，M3 exact返回missing并写wanted feedback；恢复page后相同query新batch重新accepted。拒绝/不确定继续遍历，不吞native异常。 |
| continuation/cohort/epoch | steps=1/round=1真budget，16次world续作达到相同status/t；中间encode-abort不改submitted state；light epoch不匹配拒绝；screen camera非零第二次提交拒绝；queueCapacity=1对全部9ray返回overflow。 |
| self offset/排数值自交 | GPU验证0、-1、1e6位置的正反方向6次offset，有限/同normal方向/量级正确。self仅排实际完整instance/primitive/side，后方同instance第二sheet仍t=.22。 |
| limits/容量/lifecycle | 128lane、4608B共享归约准入；实际binding union验证；state/queue单binding及总字节分配前核对。batch创建/退休reservation纳入query和World总账；耗尽query余额整组拒绝且不泄漏。World query首次abort/retry、稳定复用、M2 seal阻止shard代际突变、source变化退休；真实第二device query+batch提交后destroy，重复retire与迟到回调幂等，ledger=0。 |
| distance counters与成本 | field bytes/bricks、distance reads、DDA steps、实际skipped intervals、node/exact/fragment counters；真实timestamp pair量build与整个query batch。局部结果不稳定盈利，按原第6节明确许可移除常规field税，仅显式diagnosticEnableDistance保留实验。 |

Architecture review按producer→product→当前直接consumer、binding/reset/full tail、unique writer、capacity/overflow、submit/abort/retry、epoch/fence/loss逐项完成。source/material在encode与before-finish核对；每个ray在每pass唯一lane写state，native/bin/shard按pass顺序归约；不同passes承担宏同步。continuation保留输入/locator/nearest uncertain，未引入全场景TLAS、独立submit或同帧readback控制。query retain保护exact pins直到所有batch最后fence。M4/M5尚未开工的消费者列为下一阶段，不能借此延期本轮已知实现问题。

### 15.2 成本裁决与真实数据

完整内存/dispatch/访问成本见[设计第17节](../design/eengine-gi-v3-surface-radiance-2026-11.md#17-m3查询合同与成本裁决)。规划新增112B×2logical node、32B mapping、144B masks、8B reduction order及80B input/16B queues每ray；保守规划仍保留distance和原未用stack/双continuation预留。默认world812.9692MiB、View309.8315MiB、总1122.8007MiB；Sponza world1100.9692MiB、View309.8315MiB、总1410.8007MiB。此为上界规划，不是实际Sponza工作集或已准入声明。native-bin×segment×shard两套112B params逐项计入batch，不漏掉cold绑定参数。

局部GPU是NVIDIA/Turing hardware，timestamp为ns。稠密fixture的9ray，distance实际跳过0，batch约3.4～3.5ms，主要含有限轮dispatch/native exact等全部成本，不能当纯traversal。显式单cell稀疏occupancy探针使用真实M2 cell，仅用于隔离成本，未改变功能输入或Sponza验收：4096ray将DDA步骤8192降到4096，实际跳过4096区间，全部结果逐字节相同。7次交替冻结输入重放：早期median distance121664ns/DDA122880ns；后续median119296/119008ns、121408/120448ns；固定源码接受轮120832/119040ns。收益变号，无稳定盈利。

field与masks-only的局部build pair约24704/20960ns，多付3744ns；固定源码接受轮24640/22464ns，多付2176ns，单样本不可冒称稳定构建成本。若按早期最有利median，每4096ray只省1216ns，按3744ns构建税至少约1.26万ray/rebuild才可能回本；后续query本身亏损，break-even无有限解。0%跳步必付税，50%/100%仍取决于省下的实际DDA成本，不能用skipped计数等同时间。故常规固定occupancy DDA+exact，完整field实验仅显式诊断开启，不留下生产双backend或公开调参。未宣称净提速、AAA画质或源算法性能等价。

### 15.3 验证、原失败与未运行范围

最终新鲜`build:test`、`typecheck`、显式6个合同文件（25/25，0fail/skip/cancel）及串行`gi-v3-query`、`gi-v3-world`硬件GPU通过。query入口完整复用M2真实Product/native/texture/LOD/VT/MASK/bank/source-pin oracle，再执行上述M3检查；无需以另跑未变M2入口重复同一证据。World oracle保留12snapshot与两View/源代际/geometry窗口/seal事务，并新增query abort/retry/reuse/loss/accounting。

原失败与中间artifact保留`.local/gi-v3-research/m3/`，不覆写失败记录：`first/second/third.json`分别为WGSL保留字self/meta、comparison语法歧义；修正源码后真正shader compile通过。`lifecycle.json`的self射线落两triangle共边，改为同sheet内部位置以明确只排指定primitive，仍强制后方同instance t=.22。`statuses.json`的outside点实际在完整scene AABB外，按exterior proof应miss；改为AABB内未覆盖点并保留outside断言。`sparse-cost.json`大plane填满octant不能产生跳步，单cell探针单独标为成本诊断，原功能fixture不缩。`world-first.json`是过期test build身份预检拒绝，无GPU执行。`query10.json`新alpha fixture缺UV引用，补完整输入；`query11.json`是oracle assert shim不支持rejects，改显式捕获同一RangeError断言，不改production。没有放宽numeric容差或跳必需断言。

网页console的无关favicon HTTP403与adapter powerPreference警告单独保留；最终runFailure、pageErrors、failedRequests、GPU scoped/uncaptured validation均无错误。完整Renderer/Sponza画面、组合容量/动态光照/多反弹/Screen/正式性能未运行，分别归M4～M6和最终集成，不冒称M3已完成它们。停止M4边界。

最终接受源码身份`4f95e3b7c93b5b3f032368c89f6b01a0081036026bf26e44eba10001265ea394`；`build-fixed.txt`、`typecheck-fixed.txt`、`contracts-accepted.txt`、`query-accepted.json`、`world-fixed.json`均通过，两个GPU artifact同一build identity。query oracle SHA256=`629075ae1fddf4016eb4b53e350ae28808052b45d64eef282911ae1dc264cc58`。`world-accepted.json`另保留随机端口1723导致`ERR_UNSAFE_PORT`的环境失败，未执行GPU，重跑不改源码/断言后通过。三个authority文档frontmatter引用、直接本地链接与diff whitespace核对通过。按设计/执行核对无M3遗留实施缺口，M4未开始。

## 16. M4：Surface Radiance Solver闭合

本轮基线`73430001`，用户授权只到M4。按仓库内eengine-code-style、webgpu、writing-technical-design和最终webgpu-review施工/核对，无子agent。新增`GiRadianceSolver/GiRadianceAbi/gi_radiance`，接入GiWorld的candidate/active/retired与M3查询，M2增加实际表面代表点/法线；原生产Surfel仍未切换。当前产品/成本合同见[设计第18节](../design/eengine-gi-v3-surface-radiance-2026-11.md#18-m4实际surface-radiance合同)。

### 16.1 执行第7节与设计第8节逐项核对

| 必需项 | 实际实现与证据 |
| --- | --- |
| 普通surface/exact attachment统一更新，side独立basis/visibility | 同一shader/record ABI覆盖ordinary cell与每attachment bank；真实片元点、几何与shading normal从M2完整48B记录读取。独立小triangle双面86对attachment，front>back且背面仅Le，无side共享B。 |
| Le/direct/环境一次计能 | actual GPU seed普通面B=Le；20surface独立解析核对Sun+directional+point+spot的ρE/π与Le，使用完整LightDatabase/native物理衰减。constant environment数值ρ=.5/L=2得到B=1，无重复π/sky。physical sky函数不含独立sun disc；真实atmosphere/cloud资源变体编译并执行seed/Jacobi/gather。 |
| 严格Jacobi、tail、多View唯一更新 | 所有bank先copy previous→candidate，分完整chunk唯一lane写slot，只有完整sweep提交切parity。130surface跨3workgroup实际gather_hits/update；24轮f64离散输运逐步误差与独立固定点通过。World同command两个View返回同prepared solver；未完成chunk/完整publication有明确边界。 |
| seed避免冷启动死锁、α/统计/Unknown | first sweep只direct/Le并写initialized，indirect count=0。后续未seed表面可先补Q；已seed必需ray任一Unknown整cohort拒绝且previous逐字节保留。Welford mean/M2/variance、0.22与1/n/variance/age response显式公式，pack finite/range检查；confidence与initialized分离。 |
| 非零多反弹/解析ρ闭环 | 实际VG→M2→M3→B三次sweep，90条actual cosine ray对独立两triangle/天空解析求交和首轮B核对，hit和miss均非零；后续B继续变化。独立130surface参考验证Q=1/ρ=.5的B→2及不等Q/ρ三表面固定点，保留完整24轮previous依赖。 |
| dirty/variance/age优先级、公平刷新 | 每domain GPU三bucket完整queue，未seed/epoch dirty→高variance或age到期→其余。全容量每sweep恰覆盖一次，`S=Σceil(capacity/U)`公开为刷新调度上界；真实小fixture S=3，两次sweep/third bounce均完成，不以EMA假装当前epoch。 |
| light变暗/geometry/material/source失效/连续变化 | 数值新epoch清旧bright为合法dark Q，三表面/冷重启无旧B混入。World真实连续输入每次light epoch变化，先完成seed+第一Jacobi(2S)，再capture最新epoch；已提交B显式带capture age/epoch。geometry/material随query guard失配直接拒绝/换owner，不将旧locator改名。 |
| HDR/FP16边界 | CPU f64参考与实际production update验证70000在scale1可见fault，无能量clamp；新scale2恢复约70000，按half量级边界核对。M2 nativeρ/Le finite依然保留。 |
| 事务/容量/epoch/lease/loss | 首seed与Jacobi中途abort保持parity/cursor/previous，retry有效；maximumBytes=1在allocation前整组拒绝、ledger不变。World abort candidate不发布，source/query变化退旧，完整灯buffer及physical/cloud参数冻结，外部环境/LUT/weather lease到最后fence。真实第二device提交solver后destroy、两次retire，资源/lease归零。 |
| timing/counters与成本 | 整chunk、每light shadow query、gather query、hit/environment resolve、update独立timestamp pairs；M3 counters可读exact/fragment/native路径成本，M4计seed/updated/Unknown/gather/shadow/max age。没有把整个Integrate或query标纯traversal。 |

Architecture review覆盖producer→M2真实surface→M3 status/locator→previous B→candidate→GPU fault publication→acquirePublished及World所有事务。所有stage bindgroup/64lane/full tail、schedule完整容量、copy/indirect使用域、唯一writer、submit/abort/retry/failed fence/device loss均核对；无new frame submit、同帧CPU读回控制或旧新GI bridge。M5消费者必须读capture+GPU publication，无冒称最终Native已消费。

### 16.2 数值、性能边界与成本

独立数学oracle只给actual production `gather_hits/update`入口供输入，CPU期望不调用其WGSL公式：130surface跨3workgroup，三邻居等权离散传输，24轮，解析B=1/(1−.5)=2；另Q=[1,2,.5]/ρ=[.2,.5,.8]不等三表面固定点。真实GPU几何oracle独立cook单triangle/two opposing triangle，不改变完整Sponza范围；actual ray输入以CPU f64平面+三角区域求交核对hit/sky与能量。首轮ordinary有效90ray，其中约19～21ray跨面hit（GPU priority同bucket顺序可变但每条实际输入逐条参考），其余confirmed environment；MC每cohort3ray，方差入Welford，不把3ray当高质量或瞬时收敛保证。

half误差合同：`math1/math2.json`保留早期累计差约0.001953的失败；定位pack逐步量化而非Jacobi race。最终每步用实际previous输入独立f64求target检查不超过对应half一个ULP（<2区间2^-10），另对独立f64全递推检查累计24×ULP上界；三表面较大范围用2^-8/step。独立解析固定点另冻结0.015绝对误差，未用失败后直接放宽原单步容差代替定位。direct解析固定0.005、实际ray能量0.003、位于half70000量级的显式scale2检查64，均在新相应oracle中按量化范围声明。

新增主要内存：32B/fragment真实位置/normal；ordinary+exception每record64B双代状态，12B priority queues；U的surface/input/gather/direct为416B/U，再加M3 3U/U batch；完整lighting database副本、16B/light slot和physical/cloud参数副本。全部reserve在query/World计一次，含cold创建与retired；外部shared source/环境资源由其真实owner账本负责，lease不能免费抹除工作集。GPU每sweep完整copy+schedule，每chunk full batch准备/更新+所有light shadow与3gather，ideal/expected/worst见设计，不以无异常时净收益作功能前置。

完整保守规划：默认world1144.3442MiB、View309.8315MiB、总1454.1757MiB；Sponza world1660.3442MiB、总1970.1757MiB。默认world ceiling1152/owner1792MiB，Sponza world1792/owner2560MiB；planner ordinary/exception schedule分开bank，single buffer按真实限额。实际M2窗口capacity、source/AS/material/bin和多代并存仍按实际数准入，不承诺Sponza最坏或4GB完整效果。

NVIDIA/Turing硬件小fixture局部timestamp示例：512surface chunk含physical/cloud、4shadow query+3cosine/record，总约1.760ms；每shadow query约0.231/0.242/0.281/0.248ms，gather query0.469ms，hit/environment resolve0.199ms，update0.00672ms。它们包含各自完整dispatch/native/exact或环境工作，不是整Renderer FPS、纯traversal或性能改进声明。Sponza实际响应/画面/正式性能仍M6，不以此小输入证明AAA画质。

### 16.3 原失败、验证与停止边界

原始artifact保留`.local/gi-v3-research/m4/`：`first.json`旧16B fragment测试步长未随48B ABI迁移（更新真实offset，数值断言不变）；`second.json`WGSL target保留字；`jacobi1.json`fixture写共享Scene导致正确stale拒绝（独立GraphicsContext）；`math1/math2.json`为前述half累计误差；`direct1.json`GPU database upload PSO未prepare（使用既有prepare）；`physical1.json`把runtime而非PhysicalEnvironmentView传入（真实view参数）；`cloud1.json`资产白名单403，添加该oracle所需既有render/assets；`cloud2.json`physical/cloud参数缺COPY_SRC（原owner补合法usage），`world1.json`M3测试8MiB query额度不足容纳M4（创建时准入完整128MiB，拒绝逻辑不变）；`loss1/loss2.json`为cooker producerId含空格、跨device fixture readback（独立device输入/读回修复）；`analytic1.json`测试未按GPU三bucket解析slot（按真实完整schedule索引核对）。`world-review.json`是在源码capacity更新后旧build的身份预检拒绝，未执行GPU。其余中间build的TS格式错误保留；没有吞异常、删必需断言或改生产fallback。

集中验证：新鲜`build:test`、`typecheck`，显式6个CPU合同25/25（0fail/skip/cancel），串行hardware `gi-v3-radiance`、`gi-v3-world`和受影响M3 `gi-v3-query`通过。radiance/query均完整复用M2真实VG/native/UV/LOD/VT/MASK/bank/seal oracle，未另跑重复M2入口；World包含M4多View/abort/coalesce/retire及既有source窗口/loss。原缺页、fault和容量失败仍留负例，final GPU scoped/uncaptured、pageErrors/failedRequests/runFailure为空，favicon403/Windows powerPreference警告不作为GPU错误。当前源码新增产品引用、authority文档本地链接与diff核对。

M4只交付独立新B闭包与World owner，不切Renderer/Native；M5 guide/probe/SH/temporal、M6原子切换/完整Sponza画面与组合容量/正式性能未运行，按原责任保留。没有M4已知实现错误延期给M5；停M5边界。

最终固定源码身份`b60a0a64f5264a7b4fafff4eccb7eb80678a016b4f9050af89e81f3ad8f0892a`：`build15.txt`、`typecheck-final.txt`、`contracts-final.txt`（25/25）、`radiance-accepted.json`、`world-final.json`、`query-final.json`均通过；三个GPU artifact同一build identity。最终radiance oracle SHA256=`b8b577ccb7b434e7e98a820ec87fdd14e14df5ef0a75574e45daf1c33c7f5b06`。接受轮统计90ray/20cross-surface hit、20direct surface、86side pairs、三次真实sweep；分段时间约1.759ms total、4shadow各0.232/0.246/0.241/0.243ms、gather0.501ms、hit/environment resolve0.200ms、update0.00662ms。文档frontmatter/本地链接和diff whitespace核对通过，M4实现无剩余已知缺口。工作区另有并行的hello-cube/shared panel修改，未纳入本GI提交或本轮功能声明。


## 17. M5：Screen Probe与隔离Native闭包（2026-11-18）

基线`0e7ed4cb`。使用仓库内eengine-code-style/webgpu/writing-technical-design及最终webgpu-review，无子agent。生产保留Surfel V2，本轮不跨M6。实际产品/成本见[设计第19节](../design/eengine-gi-v3-surface-radiance-2026-11.md#19-m5实际view产品采样和成本合同)。

| 第8节工作/设计第9节 | 实际闭包与核对 |
| --- | --- |
| 1 final winner真实guide | GiScreenGuide复用resident frontend/native normal依赖、C/X/Y/LOD、负scale/handedness、motion和64B身份；不读Seed，dense及双BindingSet compact完整GPU写域通过。 |
| 2 final HZB裁决 | 实际HZB kernel对5×3变化depth：15/15聚合不同于full-rate，f16向上误差最大4.1388e-5；NPOT重叠coverage不能当donor mip0，采用已许可padded R32并完整计成本。 |
| 3 方向/screen/world/history | 16/6×6、PCG/strata、near/thickness/front/edge保留；previous bilinear各tap核对，invalid继续world；真实M3→B命中11条，raw/physical sky/cloud变体编译，无HDR反馈。 |
| 4 SH/filter/reconstruct/Unknown | 9basis、2π/36、mean mirror、E/π与独立f64核对；step1/2、near4/outer12；36ray任一Unknown整cohort invalid计数。注入fault publication后所有receiver D invalid，不是sky/valid black。 |
| 5 硬拒绝/完整补充域 | 实际helper验证parallel wall/side拒绝；wh完整queue，孤立1pixel不同instance获补采与有效D；无loose跨墙/预算截像素。 |
| 6 时域/生命周期 | depth slope/四tap、两normal/identity/revision/motion/finite；camera+刚体motion=-.025/expected depth=2；cut reset；两次abort/retry不翻role；两odd View共享solver，resize/release保留world；第二device loss/迟到callback/ledger归零。 |
| 7 相同Native HDR | 实际nativeSurfaceDescriptor shader消费D，visibility=.35/非零Le/真实normal，独立Rec709→2020核对；preExposure1→2一次缩放，无第二π/IBL/AO；clearcoat实际view方向衰减通过。 |
| 8 单次material outgoing | Native已有material/直接BRDF同时捕获diffuse，scene-linear写next Le+direct+D，无镜面/雾/曝光/第二shading，不回注B；mip0/mip1、negative scale、coat/validity通过。 |
| 9 宏依赖 | GiView.addToGraph显式winner/depth/transforms/world/history→guide/nearest/probe/D/history/outgoing；NativeSurface.addToGraph声明outgoing writer；真实两pass图执行完整producer→单Native，无额外submit。 |

### 17.1 Review与成本

修复静态旧B parity、solver/guide提前退休、screen跨camera复用、Product/dynamic历史身份缺失、projection多余材质依赖、GPU generation不一致、compact完成控制误绑和跨window route偏移。M3仅新增明确encodeScreen restart/GPU count/已解析零区间sentinel，旧screen continuation仍拒绝；acquire在before-finish核对serial/lease，所有banks/pins由retain和真实fence保护。constructor失败释放已获资源；重复retire/loss幂等，无旧Surfel bridge/公开backend开关。

架构review逐项覆盖producer→当阶段全部consumer、limits/layout、完整tail/读写域、pass/barrier、capacity/overflow、唯一writer、epoch、submit/abort/retry/fence/loss。实际19×21 View含guide/batch为498,848B，局部ledger峰值4,025,072B，最终0B。1080p规划View964.8392MiB/Sponza合计2625.1834MiB；真实完整View局部timestamp约3.8ms（399pixel、含批次/查询调度），不能外推1080p或称纯traversal/净提速。必要ADD、0/50/100%补采、空batch税、R32 21.3333MiB/12dispatch见设计第19节。

### 17.2 验证、原失败与范围

新鲜build:test/typecheck、显式6合同41/41（0fail/skip/cancel），串行gi-v3-screen/query/radiance硬件GPU通过。screen保留M2真实VG/native/UV/VT/MASK/fragment/bank/SAT链，新增真实G5+native publication→Guide→M3/B→SH/D→Native HDR/outgoing；无退休FrameGeometryArena。323pixel常量L=(1,2,3)，36ray最大误差0.025390625；独立f64方向2e-6、SH卷积3e-5固定容差通过。完整bilinear采样足迹Product revision/depth/NaN无效负例均拒绝。

原artifact保存`.local/gi-v3-research/m5/`：compile1为WGSL保留字filter；full1为fixture控制buffer小于runtime-array最小88B；full4为operation误写mul；full5/6为fixture未声明UV mask导致mip0；full7为coat参考误用mapped normal而实际coat沿geometry；full10为loss后再次retire已销毁publication；full13为bilinear邻tap仍有微小合法support，负例改全采样足迹失效且仍断言0；full18为局部格式脚本损坏template前缀，恢复struct/@group；full19/20为compact误绑resident heap而非completion，修复后原全域断言通过。full12/full17为build身份缺失/过期预检，无GPU执行。未吞异常/跳断言/放宽容差。

最终接受身份与artifact见本节末。完整Renderer/Sponza四视点、VSM/AO/SSR/VT/FSR组合、全Scene峰值与正式热稳资格未运行，按原责任归M6及最终整合；隔离结果不称production cutover、AAA或4GB全效果。按执行/设计逐项核对，本轮M5闭合，停M6边界。

最终固定源码身份`014d361a5a552c92013143d4fbebcac0152f0bc6db2829124dcd793e319110be`：`build-accepted.txt`、`typecheck-accepted.txt`、`contracts-accepted.txt`（41/41）、`screen-final.json`、`query-final.json`、`radiance-final.json`均通过；三份GPU同一build身份，GPU scoped/uncaptured/page errors为空。screen oracle SHA256=`4196882e44a0d24fe12063462de3a8c7138b8741242982c42eb91441101a0b88`，接受轮完整View timestamp=3818624ns，语义结果与本节一致。三份authority frontmatter verifies.files、全部直接本地链接、fences及diff whitespace已核对。

## 18. M1～M5性能架构重构实施结果（2026-11-19）

本轮没有执行 M6 生产切换。`master` 起点为 `afde158a6ade1a89eea6ba47189e974f1859eb4d`，起点工作区干净，另外三个 worktree 分别为 `experimental_worktree_branch`、`codex/integrate-origin-20261110T073957` 和 `codex/integrate-pine-20261116`，未发现 GI V3 改动分支。当前生产仍是 Surfel V2，NativeSurface provider、Renderer 接线和 Surfel owner 均保留。

### 实际切换

- M3 Query 将固定 `queue arguments`、`copyBufferToBuffer`、`continue_rays` 改为两组交替 payload 和按 round 的动态 uniform。queue append 直接写下一轮的 walk/exact indirect 参数，输入队列和输出队列分离。完成的 ray 在下一轮 walk 中跳过。Exact 继续由 M2 的 cell fragment、native material、MASK、VT、self、side 和最近 hit 逻辑消费。`GiQueryResources` 对同一 command 只登记一次 use，避免同一帧 world/view 多次调用重复生命周期观察。
- M2 删除 `GiExactGeometry.ts` 的 GI 专属 BLAS 构建、hierarchy scratch、position 副本和 shard AS 绑定。M3 exact 直接复用 `query_triangle` 解码的源三角形与 `triangle_hit`，保留完整 source identity、材质 coverage、VT uncertain、side 和 nearest reduction。`GiWorld.sealGeometry` 继续通过延迟 source usage readback 释放 ordinary page pins，source lease 与 fence 语义保持在现有 owner。
- M4 删除每个 domain 每轮的 previous→candidate 整域 copy。Radiance schedule 先按有效 surface、epoch、variance 和 age 分桶。update 对每个 scheduled slot 写 candidate 或继承 previous。完整 sweep 提交后切换 publication parity。`surfaceUpdatesPerFrame` 现在限制 radiance chunk admission。
- M5 Guide 与 Identity 改为一个 View 绑定的双代 candidate/current 资源。View 提交时轮换 Guide、Identity、D 和 outgoing，abort 保留上一代。Guide 从 64B 缩为 48B，删除 reserved previous position。SH reconstruction 对 receiver normal 复用一次 basis，NativeSurface 的 guide producer 与完整 identity 字段保持不变。Screen work arguments 合并为同一 STORAGE|INDIRECT buffer，空 probe/receiver batch 能写零 dispatch 参数。
- World demand 对完整 selected page set 保持 all-or-nothing 快路径。只在 page set 变化或 Product content revision 变化时重建 source signature，稳定帧不再重复构造全量 cluster signature 字符串。

### 新鲜验证与实际数据

环境为 Windows Chrome WebGPU、NVIDIA GeForce RTX 2060 SUPER 8GB、Chrome 157.0.8103.80、Turing、DPR 1。新鲜 `npm --prefix engine run build:test`、`npm --prefix engine run typecheck` 和两个 targeted contract 文件通过。四个受影响 GPU oracle 串行通过，分别是 `gi-v3-query`、`gi-v3-screen`、`gi-v3-radiance` 和 `gi-v3-world`。所有报告的 scoped/uncaptured GPU errors、page errors 与 run failure 为空。

| 指标 | M1～M5重构隔离实测 | 说明 |
| --- | ---: | --- |
| Query 9-ray diagnostic distance / DDA | 3.156 / 3.343 ms | `timingsNs.distanceQuery` / `timingsNs.ddaQuery`。同源码复跑为 5.377 / 4.878 ms |
| Query 4096-ray sparse replay distance / DDA | 0.048 / 0.050 ms | `sparseCost` 各 7 个样本的中位数。同源码复跑为 0.240 / 0.236 ms |
| Radiance总段 | 1.027 ms | `gi-v3-radiance`，512-surface fixture，含 shadow/query/gather/resolve/update |
| Radiance shadow | 0.124 / 0.122 / 0.135 / 0.123 ms | 四个 light query timestamp |
| Radiance gather | 0.300 ms | 三条 cosine ray/query work |
| Screen View GPU P50/P95 | 6.65 / 8.85 ms | 19×21 View 的 15 次样本，含 guide、pyramid、probe、history 与补采样。Native HDR 消费由同 oracle 单独验证 |
| Screen View CPU encode P50/P95 | 0.8 / 1.2 ms | 同一 15 次样本 |
| Screen command encoding | 123 passes，25 direct，448 indirect，35 copies | 通过真实 `GPUCommandEncoder` 计数器采集 |
| Screen View 局部 owner峰值 | 2.61 MB | 19×21 隔离输入，包含 candidate/retained/retired 生命周期 |
| Screen View owned bytes | 437,860 B | 同一隔离输入，不外推 1080p |

同一 19×21 输入的命令实测从 809 passes、249 direct、560 indirect、289 copies、63,252 B copy bytes 降到 123 passes、25 direct、448 indirect、35 copies、6,412 B copy bytes。`baseline-screen-paired.json` 的 Screen GPU P50/P95 为 7.39 / 10.90 ms，编码为 1.4 / 2.2 ms。重构轮 `final2-*` 与复核轮 `close-*` 的源码 hash 均为 `cd2f00cdda1cc26e9230dbecb164b3c4ddd7a8837dcbbb08ce13ac868bab5d7a`。复核轮命令数相同，Screen GPU P50/P95 为 5.33 / 28.28 ms，编码为 0.5 / 0.8 ms，Radiance 总段为 19.45 ms。原始样本保存在 `.local/gi-v3-reconstruction/`。这些样本支持隔离编码成本对比，稳定 GPU 收益仍待测。

### 后续重构前记录的问题

- Screen 补采样仍由 `GiView.encode` 调用 `batches(width * height, 1)`。实际 receiver 数只决定间接 dispatch 的工作组数，空批仍占编码和间接调度。在 1080p、每批容纳 `floor(65,536 / 36)` 个 receiver 的条件下，仍需编码 1,140 个潜在 receiver 批，这个数字来自源码与容量算式。
- Radiance 已过滤掉 priority queue 里的无效 surface，`schedule_surfaces` 仍扫描 domain 容量，提交游标和 sweep 长度仍按 `ceil(domain.capacity / batchCapacity)` 推进。真实有效表面驱动的更新、空 chunk 消除与随实际工作量变化的刷新延迟仍待实现。
- Guide 写入和 Native 最终着色仍各执行一次 winner 几何准备及需要的法线求值。低成本 Screen profile 与共享数据路径仍待验证。World 稳定 capture 已缓存 signature，跨 slab、变更范围与 Streaming 长尾仍缺完整增量方案及同条件数据。

### 未运行与边界

完整 Sponza 准备、四视点画面、1080p GPU/CPU P50/P95、Streaming 压力、Camera Turn return、多灯复杂场景、多 View 组合、resize 峰值、Device Loss browser host、质量对照、完整 Renderer 接线和 M6 atomic production cutover 尚未运行。当前没有真实 Sponza 新旧对照表，因此不填写理论收益或历史数据。设计中的 Sponza capacity 仍是保守规划，不是 resident footprint 或 4GB 资格。

隔离闭环保留 Screen 36-ray profile 与完整 receiver 覆盖。`GiExactGeometry.ts` 已由通过隔离验证的 M2/M3 源三角形路径替换。独立 oracle 保留真实 VG Product、coverage、MASK、VT、side、capacity 和 lifecycle 验证。M6 已核对接线入口，生产 Provider 仍是 Surfel V2。生产切换继续受本轮性能重构和场景验收条件约束。

## 19. 有效表面预算与 Receiver 轮转（2026-11-19）

M2 将普通表面 slot 压实进不可变目录。M4 使用已提交的目录与 Exact attachment 数量推进 sweep，并以 `surfaceUpdatesPerFrame` 消费有效表面。M5 根据完整 Receiver bitmask 生成单个有界补采样 cohort，预算以外的 Receiver 延后。Scene cut 首帧恢复及持续缺支撑时的尾部延迟属于本轮验收项。产品和成本见[设计第20节](../design/eengine-gi-v3-surface-radiance-2026-11.md#20-m1m5性能重构)。

`sparse-radiance.json` 记录了原测试首帧断言失败。旧测试按空银行占用帧数，预期首次提交后 seed 未结束。改用真实几何记录建立有效 slot 集合，以每帧 8 个表面跨帧推进，校验每帧提交数量、唯一访问、ordinary/Exact 完整初始化、提交前后 parity、seed/Jacobi 首帧与尾帧中止重试。直接光测试原先还从共享 scratch 读取多个银行调用后留下的最后一批，现固定普通首帧的有效范围后对照太阳光、方向光、点光和聚光的数学结果。原失败保存在 `.local/gi-v3-reconstruction/budget-radiance-first.json`。

上一轮 19×21 Screen 配对采集为 `pre-sparse-screen.json` 和 `sparse-screen.json`。Compute Pass 从 123 降至 28，间接 Dispatch 从 448 降至 65，GPU 时间 P50 / P95 从 2.579 / 9.619 ms 变为 1.365 / 2.915 ms。各取 15 次局部采样。1080p 结果单独记录。

独立 Sponza oracle 使用完整 cooked release，校验文件 SHA-256，加载所有场景 cell、材质和 Product。复用 Native visibility 与 depth 的 1920×1080 产物，另行提交隔离 GI V3 重放。两版使用相同相机、静态预热、朝后转身后归位、ray 设置和帧预算。测量覆盖隔离 World/Screen GPU timestamp、CPU 编码、命令、有效/延后 Receiver、首个归位帧的 Receiver cohort 服务与有效 D 覆盖。屏幕回放输出是线性漫反射 D，关闭 Outgoing 回授。Native visibility 的运行与 D 读回均位于 GI timestamp 外。

完整材质组合发现 M3 非 VT Exact route 接收到共享 VT feedback，违反空 group layout。两版配对前应用同一绑定修复，保持原 material program、coverage 和 Exact 查询逻辑。原始失败保存在 `.local/gi-v3-reconstruction/sponza-baseline-attempt3.json`。
