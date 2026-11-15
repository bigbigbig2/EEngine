---
state: current
verifies:
  files:
    - docs/implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/surface_geometry_completion.ts
    - engine/src/render/surface
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/assets/geometry-product/GeometryProductV1.ts
    - engine/src/assets/geometry-product/GeometryTraversalBounds.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/winner_interpolation.ts
    - engine/src/render/reflections
    - engine/src/render/vsm
    - engine/src/render/environment
    - engine/src/shaders/weather_endpoints.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/sssr_intersect.ts
    - engine/src/render/ao
    - engine/src/render/passes/fsr3
---

# 原生比例 1.0 的性能重构设计

2026-11-14纠偏版，源码检查点 `8230e2c4`。本文替换此前互相冲突的同日设计指令，不再把历史试验方案放在当前施工入口。实际实现、验证、原失败及剩余交付统一读[执行计划](../implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md)；全局不变量读[Native Shading 母稿](../architecture/native-shading.md)。

参考对象为用户提供的 `eengine_full_pipeline_performance_architecture_audit_v2.md` 第7.2节、第7.3节、第8.1节；报告提供问题和目标，不作为自动执行指令。P-01～P-12是问题映射，Arch-01～06是长期父目标，N1～N5是实现owner边界。三者不能互相替代，也不新造一套P/Q施工阶段。

## 1. 本轮决策

### 当前执行合同：按授权逐步完成续作

步骤一N2检查点为`db59c28f`。步骤二Tile共享与resident逆投影候选已否决并清理，路线B本轮开工提案已否决（§4.2）；步骤二明确延期且未完成，P-01／P-02保留回审。步骤三轻AO及真实depth／Seed camera共享已交付；用户随后授权按§6连续实施步骤四N3，保持scale 1.0，停在步骤五边界。恢复正确基线不是性能成果，步骤三／四收益不代记步骤二。

- **主目标是原生scale 1.0下减少真正执行的工作和存取。** 0.7/0.5在本轮之后；不把缩全局分辨率当内部架构成果。AO/SSSR/Cloud当前低率profile也必须如实注明，不称所有pass都是输出全分辨率。
- **Q0和Q1共同组成主计划。** 用户接受有依据的画质取舍，不再只做精确等价的小整理。Q1不是等待全部Q0完成后的附录；具体改变及质量预算必须显式记录，不能伪称bitwise等价。
- **子范围接通≠父目标完成；正确性通过≠性能收益。** N1已有可复现的检查点收益，不等于P-01/P-02全完成；撤回N3完成与错误的最终resident raster独立通过记录，详见执行计划。
- **成本搬家不算省工作。** Surface拆出方向光、Resolve拆出repair，必须连同新增producer、消费者、全率写读和峰值一起比较。重命名计时标签和减少shader行数不计收益。
- **失败否决具体机制，不否决问题。** 不再围绕16槽mixed缓存或SSSR稀疏去噪做第三轮局部试错；用改变生产域、采样预算、产品或上界的替代设计完成父目标。

## 2. 成本依据与投入顺序

优先级按“本机仍在付出的成本×可删除比例÷实现风险/固定税”判断，不照搬报告的估计毫秒相加。Bistro现有同机基线关闭Weather/Bloom，不能用它排列Full Weather内部收益；天气开启时N4可提升为首要模块，不能假称它改善了关闭天气的Bistro。

| 优先级 | owner与报告映射 | 本轮要少做什么 | 顺序理由与出口 |
| --- | --- | --- | --- |
| 1 | N2：P-07 / Arch-05 | 主计划实施Q1粗糙度平滑路由：真正减少Base/Coat trace rays、对应无用去噪与合成工作；高粗糙度保留IBL baseline | 当前约51万Base rays的实际工作比再整理candidate更值得动。先核查粗糙度分布；以射线/步数、完整SSSR和整帧配对裁决，不承诺固定减60% |
| 延期，保留回审 | N1：P-01/P-02 / Arch-01 | 减少mixed winner恢复、方向光真实采样和全率中间交通，不预设必须共享setup产品 | 原候选失败不等于父目标完成；后续按届时热点与新基线重新裁决，不阻塞步骤三到六 |
| 已交付步骤三闭包 | N5 AO＋共享底座：P-08/P-10 / Arch-04/05 | Q1轻重建删全率5-depth法线重算；frame instance motion-normal；SSSR借最终depth mip0、Seed camera直接共享 | 结果见执行§13；联合层级归约仍欠，不强并像素身份，不造Universal SurfaceRecord |
| 当前授权步骤四 | N3：P-03/P-04 / Arch-03 | 减少不必要receiver重扫、非dirty caster展开、capacity chunk的CPU编码与重复compute→raster切换 | 当前resident独立资格＋有界相位支持域复用＋chunk管理pass退休；实际结果／剩余父目标见执行§14 |
| 5（Full Weather时前移至1） | N4：P-05/P-06 / Arch-02 | 常规相机终点走便宜系数prefix与低率边缘保持重建，实际削减heavy repair；反射用自身有界低成本介质profile；缩全率L/T交通 | 当前队列搬家和昂贵joint prefix没有证明净省。必须以所有天气owner总量、repair比例和全云/box上界裁决 |
| 6 | N5后处理：P-09/P-11/P-12 / Arch-06 | donor LUT/f16局部热核、Bloom末级/Present终端交通、稳定uniform/bindings和小瞬态分配 | 保留已有效atlas/SPD，不重复施工；在同一输出闭包实施，不为少一个pass引入更贵大核 |

此表定义续作顺序，当前步骤二延期、步骤四实施。跨owner共享产品由实际依赖决定先后，不能为遵守编号先建一个无人消费的全屏产品。每个大单元完成即集中一次检查与短配对，最终I0再验完整组合，不每个patch跑全套。

### 报告十二项的目标与替代设计

详细实际状态、已验证收益只在执行计划第1节维护；本表定义不能被子范围吞掉的目标。

| 报告 | 持续追踪的目标 | 采用／替代方向 | 不能照搬的结论或机制 |
| --- | --- | --- | --- |
| P-01 | 删除mixed Tile重复位置/系数恢复，兼顾native材质吞吐与多材质Tile利用率 | 窄setup按真实unique工作生产、多个真实消费者复用；材质bin/coalescing按完整成本设计 | 已失败16槽/代表扫描不重启；2KiB LDS不保证occupancy，86.63%不直接等于可省比例 |
| P-02 | 隔离阴影采样依赖，同时让完整光照＋Surface便宜 | 保留独立方向光组织，Q1窄visibility＋分离太阳产品/采样粒度，删除无消费通道及重复恢复 | 不将现有RGBA32F当廉价R8 mask；R8和Tile太阳采样是Q1，不证明寄存器减半 |
| P-03 | 安全复用稳定receiver需求，dirty内容更新与需求重扫分开 | 基于完整投影/支持域、generation、phase/MASK/media变化的保守覆盖和失效设计 | 不直接删除资格；禁viewState不等于物理页100%重画 |
| P-04 | dirty驱动完整caster/page工作与少segment同atlas光栅 | 保留resident pulling；重新组织有界incidence stream、页完成/公平延期与命令上界 | 现有PCSS支持扩张和深度编码不能算新修复；原子counter不能生成任意WebGPU命令 |
| P-05 | 常规相机消费不重复长积分，反射也减少真实介质工作 | 系数/incident→相机prefix；低率边缘重建和有限例外；反射自身方向的系数积分 | 任意反射不能采相机累计L/T；ray距离不能比较海拔；全率队列重跑同核不是目标完成 |
| P-06 | 快转保留有效历史并限制真实repair与调度税 | 逐像素时域保留；联合initial/repair产品和必要阶段，按依赖收敛 | 删5°条件不等于8阶段变4阶段，不能漏无历史像素 |
| P-07 | 根据反射工作价值真正减ray/lobe工作 | 窄candidate基础上加入粗糙度淡出至IBL，完整接收/trace/history/correction同步 | 低率98.68%不是207万全率rays；coatRays=0不等于静态无Coat能力；不恢复失败稀疏队列 |
| P-08 | 轻AO重建与共享motion/normal/lineage输入 | Q1中心depth＋打包边权重；按instance预计算必要变换；保留效果history owner | 直接删identity不能保证身份拒绝；scalar与directional输出不混同 |
| P-09 | 删除FSR重复计算与实际中间写回 | 已有精确wx/wy和三层SPD基础上，固定AMD LUT permutation与可选f16 | 当前消费三层不是报告六层；精确sin提取不等于sin已消失，f16不是通用2倍提速 |
| P-10 | 合并共享深度生成交通和真实无用重建 | 同源depth读取/归约联合生产，按消费者保留RG16保守界/R32 nearest/加权view-Z语义 | 不强行同纹理；late HZB已有间接条件，不重复认领 |
| P-11 | 减少稳态CPU组装、分配与终端pass交通 | 有限角色bindings继续扩展到真实热点；Bloom mip常量复用、终端合成 | 不宣称Group0全引擎只绑一次；shader内/跨dispatch依赖不能随意融合 |
| P-12 | 真实filtered消费者用硬件过滤，动态SkySet有界复用 | 保留gutter atlas、fenced pool与scratch退休；只扩展确有相同采样语义的consumer | raw square radiance用途不同，不强换；硬件过滤不是零带宽，也非普适bitwise |

### 长期架构重构机会：Arch-01～06

| 父目标 | 对应N/P | 必须交付的架构结果 | 成功证据／不采纳的表面指标 |
| --- | --- | --- | --- |
| Arch-01 Surface解耦 | N1；P-01/P-02/P-12 | unique setup有界复用、轻量阴影消费、native material/VT/IBL、合理多材质Tile工作组织 | 记录setup调用/产品bytes＋Surface/方向光组合时间；无counter则register/occupancy未知，不承诺砍半 |
| Arch-02 体积传输 | N4；P-05/P-06 | 便宜系数prefix、相机任意真实终点重建、云逐像素时域、独立反射介质求值 | 记录总march steps/repair/临时bytes及总天气时间；不能只看Resolve |
| Arch-03 VSM需求驱动 | N3；P-03/P-04 | receiver保守复用、dirty层次剪枝、完整resident stream、少segment光栅 | 分别统计需求重扫/物理页更新/caster incidence/CPU命令；不是静态dirty=0即全完成 |
| Arch-04 几何/时域底座 | N5联合N1/N2；P-08/P-10 | 联合深度生产、真实共享guide/motion/lineage输入；效果历史独立管理 | 相同语义读写与重复资源确实删除，必要差异保留；不要求一张纹理或全局history |
| Arch-05 SSSR/AO工作价值 | N2/N5；P-07/P-08 | 粗糙度分层减少射线、轻AO双边重建、完整baseline/correction与history失效 | Q1画质差异＋rays/steps/loads下降＋组合时间；准备优化不代替总目标 |
| Arch-06 图/精度/CPU | N5及各owner；P-09/P-11/P-12 | 仅融合真实无中间consumer链，donor支持精度，稳态小分配消除 | 总pass/dispatch/pipeline/bytes/CPU和整帧配对；28～35 pass只是报告方向，不是通过门槛 |

报告的单项毫秒相互重叠、设备/版本不同；50%+收益、83MiB、60FPS及最终28～35 pass都未由当前代码证明，不承诺为验收事实。不能因为这些预测不可靠而pass掉上表的父目标。

## 3. 目标数据流

以下是**重构目标而非现有架构图**；每层当前缺口见执行第1节。保留VG/VT、64-bit Visibility、native shading、VSM、SSSR、AO、物理天气及FSR核心能力，在scale 1下用显式Q1约束近似信号。

```mermaid
flowchart TD
  V1[VG第一阶段 Visibility] --> H1[早期保守HZB]
  H1 --> V2[必要late recovery与最终Visibility]
  V2 --> Depth[联合深度生产：保守界 / nearest / AO view-Z]
  V2 --> Setup[窄unique setup与真实guide / motion / lineage]
  V2 --> Tiles[早期Tile分类与opaque receiver需求]
  Tiles --> VSM[保守需求复用 / dirty caster / 少segment发布]
  VSM --> Sun[紧凑opaque阴影与太阳消费产品]
  Depth --> AO[轻AO：低率history / 边权重重建]
  Setup --> AO
  Tiles --> Surface[轻Surface：native材质 / VT / 硬件IBL / BRDF]
  Setup --> Surface
  Sun --> Surface
  AO --> Surface
  Surface --> SSR[粗糙度路由SSSR / 独立history与correction]
  Depth --> SSR
  Setup --> SSR
  VSM --> Media[介质系数与incident / 相机prefix]
  Media --> SSR
  Media --> Cloud[云逐像素时域 / 有限终点细化]
  SSR --> OIT[按需透明 / 真实多终点]
  Media --> OIT
  Surface --> Resolve[紧凑光学合成]
  Cloud --> Resolve
  OIT --> Resolve
  Resolve --> FSR[FSR Native AA：LUT / 有依据精度]
  FSR --> Out[原测光 / Bloom / 色彩与Present终端融合]
```

箭头表示真实依赖，不宣称同一WebGPU queue自动并行。receiver demand必须先于VSM内容发布，方向光后消费，不能三者强融合。反射只读自身方向可用的系数/incident，不读取相机累计prefix；AO/SSSR/FSR历史仍各有owner，不建立Universal SurfaceRecord、全局closure/history或GPU→CPU→GPU工作控制。

目标还包括多材质Tile coalescing、VT ancestor查询与同UV导数复用。它们属于Arch-01/04的后续真实消费者设计，不能由“流式属性已实现”追认为完成。植被离线稀疏化等资产能力保留在长期边界，不能用它替代本轮渲染重构；未启动模块不预造详细ABI。

## 4. N1：Surface主链重构

保留早Tile/流式属性、独立方向光、gutter atlas及太阳原LUT的有效基础。原16槽mixed代表扫描/hash两种物理组织均已成本否决；旧同核早查询也不是当前opaque owner，不再作为施工方案。

下一闭包联合设计：unique winner/triangle窄setup生产→方向光与材质真实消费者→多材质Tile利用率→紧凑光照产品→旧重复恢复/通道退休。先比较Tile局部共用、按unique工作生产等成熟组织；不能只换字典hash，不能先分配全屏完整corners再找用途。setup身份包含完整instance/descriptor/primitive与generation；插值、导数/LOD、近裁剪、镜像及完整写域不缩水。

当前方向光为RGBA32F，不是假想RGBA16或R8。候选Q1将visibility量化和太阳缓变采样分开评估；sun HDR不能塞R8，debug/透明保留自身真实语义。报告提出的低tap/蓝噪声阴影也纳入本单元Q1候选，须选择完整成熟采样profile并检查接触边缘、噪声、半影与运动稳定性；不是直接删PCF/PCSS必要步骤后仍称原核。要减少字节的同时消除无用查询与重复恢复，而非只为寄存器分核。选择最终表示前给出低/高覆盖、多材质、零复用的完整Cost Card；无理想净收益的产品不建。

### 4.1 步骤二重设计讨论：先减执行工作，不再默认建setup缓存

以下是待用户讨论的候选，不是已实施或收益承诺。保留原正向homogeneous/CXY、完整VisibilityKey和页/实例ABI。拒绝恢复16槽缓存、bitonic共享图、resident逆投影、无上界全帧triangle arena；不加启用开关保存失败owner。失败史与原件留执行第12节。

| 选择 | 实际删除项 | 新成本与风险 | 本轮建议 |
| --- | --- | --- | --- |
| 实际winner全局去重＋正向setup arena | 同一instance/descriptor/primitive只算一次 | 64-bit去重、原子竞争、prefix/scatter、map与容量；最坏unique=有效像素，64B窄记录仍126.56MiB，且属性仍读顶点 | 不选作默认下一实现；需另证完整低税索引，不能说“算一次”就开工 |
| 方向光融合回Native | 删除独立setup、方向光pass及16B/pixel产品 | 太阳/VSM重进材质核，早先解耦正为降低活跃包与核复杂度；无寄存器counter不能推断净收益 | 保留架构备选，非这轮再试一次的理由 |
| 硬件原生opaque forward（路线B） | 目标是删除逐像素属性恢复与屏幕分桶 | 已静态核查最终winner重放、唯一refs、有限CXY、几何平面和净成本 | 本轮否决开工；具体机制与重启条件见§4.2 |
| 专用方向光receiver＋显式低tap Q1＋真实属性需求 | 不再为阴影做材质CXY/相邻差分；减少真正filter taps；无normal-map消费者不解码/插值tangent | 保留必要正向资格/几何平面；低tap边缘更硬，专用receiver不是“零恢复”；须避免编译器已DCE的工作被重复计收益 | 推荐讨论主线，不依赖复用率，不新增setup产品 |

推荐主线的边界：`OpaqueDirectionalLightPass`仍是唯一opaque太阳/VSM owner，Native仍是唯一材质/Seed writer。以现有world corners/plane与原正向clip资格设计窄receiver，只求中心必要位置，不执行完整`winner_interpolate`的CXY；只有证明等价才能删中心资格/clip计算。不能将depth反投影后加屏幕差分法线当Q0，因为`vsm_receiver_plane_gradient`和angular bias真实消费几何法线。depth路径若采用须是另一个显式Q1，保留轮廓/薄面/坡度接收质量预算，不能从本次批准中推定。

低tap另增显式`compact-pcf`候选，保持旧`stable-pcf`/`soft-pcss`真实语义，不把9次过滤截成4次后还称同profile。目标是完整3×3 tent的4次双线性PCF，通过现有`vsm_bilinear_tap`保留4深度逐角receiver bias、跨页/coarse/missing与clip transition。普通单endpoint内页从9 gather/36比较减到4/16；两endpoint从18/72减到8/32。不是4次单点PCF，也不是保证整pass快55.6%。可复用算法必须许可证兼容：核读Unity Graphics `0efc28ea742b1966b9dd9cc4489e58b986a13faf` `ShadowSamplingTent.hlsl::SampleShadow_ComputeSamples_Tent_3x3`完整配重/offset；根LICENSE为Unity Companion License，不直接移植到本引擎。讨论若选tent，再固定许可兼容实现或以三角核积分公式独立推导并对独立texel权重oracle验证；未获得可复用许可前不称port。既有Bevy MIT/Apache固定pin的page sampler/完整PCSS不动。

材质需求来自`NativeMaterialProgram.outputs/inputs/inputPointCounts`和完整graph依赖，不按材质实例造pipeline，不把动态normal输入误裁。normal/coat-normal/自定义tangent消费者均保留；只有无消费者的真实attribute load与basis声明删除。跨pass方向光half压缩、太阳低率/时域暂不与本候选捆绑；原FP32产品恢复不是否决未来紧凑光照目标。

成本卡：N为viewport像素，P为有效lit receiver，q为其中实际filter比例，e为平均1～2个endpoint。新增持久GPU bytes、map、arena、history、pass、submit、barrier均0；原方向光容量仍16N bytes，1080p31.64MiB，不宣称显存下降。shader只用原bank/instance/visibility/VSM绑定；CPU新增有限profile/结构需求key。tap调用删除`5Pqe`，普通内页比较删除`20Pqe`；q=0/0.5/1时分别0/2.5Pe/5Pe，q=0仍支付新增profile算术差值，跨页最坏按每tap4角lookup而非gather估算。中心receiver净省需扣除保留的资格与位置fallback；编译器已DCE的dx/dy/tangent不重复算收益。整帧可省时间上限受原方向光约2.13ms约束，绝非把9→4映射成整帧55.6%；Surface真实needs收益另测，不能预报毫秒。若期待大幅删除Surface几何恢复，必须明确另选上表的架构级路线，而不是用小范围profile宣告P-01完成。

讨论确认后才固化索引/接口与实施：需求和Q1范围→source/license与完整成本→producer/全部consumer一次接通→集中独立数值、近裁剪/镜像/MASK、页边/双endpoint、abort/retry/resize/fenced退役→一次scale1同pose配对。Q0沿用原容差与Seed/identity精确要求；Q1对独立新filter数学比对，另看接触/斜面/薄物与运动，不和旧PCF逐像素相等混为一谈。未过则保留失败并停止，不换一批微参数再跑。

### 4.2 路线B静态裁决：不作为步骤二实施方案

2026-11-15。本轮只核对现有代码、规范和既有采集，不造生产变体。评估对象是**首遍＋当前HZB recovery 冻结后，按实际提交过的几何重放，硬件插值/着色**。不评估首遍直接重着色或只用depth相等判身份。结论：**refs 可构造且静态唯一；硬件CXY未满足原数值合同；用原数学补齐后没有可证的净省2ms预算。否决这版开工，不等同于证明硬件opaque永远不能盈利。**

#### 门槛一：完整性和唯一性成立，但当前只留最后一个窗口

- **空间树不是LOD DAG。** `GeometryProductV1::validateGeometryProductDescriptorV1`从该asset所有roots遍历，重复root、root与后代重叠或重复访问节点均报`tree-cycle`；`GeometryTraversalBounds`拒绝重复child和同group多个空间owner。`GpuScene::geometryTraversalMembers`按分配的唯一physical instance slot发布；`geometryTraversalPlan`在一个根或其拆出的子树之间二选一，各batch只是切分这组种子。共享LOD fine group只为`select_groups`的替换/SSE判断提供元数据，不作为另一条路径重新入队；DAG共享后代可能让容量统计更松，不等于重复遍历同一leaf。
- **首遍与recovery是同一资格集的互斥划分。** 冻结instance、frontier、驻留/descriptor generation、当前frustum与SSE、材质资格不变。首遍节点拒绝只有`selection_reject`成功时才停止下钻，失败则原地继续；成功的子树不再访问其子节点，因而不同时登记下游group mask。部分group拒绝只存本group的互斥bitmask；若日志满，`fail_open_group`将这些位还给首遍，超额记录不会被`seed_tasks`读取。recovery只展开已承诺拒绝的子树/位，再用当前HZB过滤，不再添加reject。无previous HZB或零reject容量时没有recovery，不缺另一半。故在合法publication、status为0的同一View/frame，同一`(instanceSlot, descriptorSlot)`最多被输出一次，且凡实际画出final key的ref一定来自某个合法packet。结论不要求所有已选refs都最终可见，也不声称已做独立全域GPU验收。
- **存留的是ref，不是最后一次`refs` buffer的内容。** `publish_window`按非重叠区间切`#selected`，`begin_packet_selection`重置batch输出计数，下一batch/phase覆写，`finish_window`只合回状态/计数。在每个合法batch/window最后覆写前留存8B ref，或在完整batch选择后保存同一段并统一检验packet/final status。初始化实际count，失败整域不产生可信产品；不能把非零status当作空窗口跳过再继续提交有效颜色。重放用同一冻结世代，按原索引/alias与镜像交换顺序恢复primitive，final `VisibilityKey`两字全相等才允许Seed、SSR、VT及HDR写入。`depthReadOnly + equal`只加速；仍须用相同clip表达式/`@invariant`、拓扑、viewport与裁剪，单采样共面和MASK覆盖由Key裁决，不用depth epsilon，不靠早深度压制storage副作用。
- **收紧上界，但别把容量与命令混算。** `B_i = plan.batches[i].upperBound`；在上述共同冻结输入与合法资格下，两阶段的并集都只是无HZB资格集的子集，同batch可共享`B_i`个slots，故逻辑ref存储为`8 × Σ B_i`加每段计数/对齐，**无须为同一范围默认预留两倍**。它不是现有已分配资源，也不是`65536`或`1048576`的单个工作队列上限。实现若用独立固定区段，则应诚实计`8 × Σ(Bfirst_i + Brecovery_i)`；若共享并保留每batch连续范围，replay窗口上界为`Σ ceil(B_i/R)`（按需要计空窗命令）；分别重放则是两阶段的窗口和。binding超过设备上限按完整区段分配，不截尾。若保持相位间packet顺序需要更多命令，不能拿共享ref容量抵消。重放复用现有索引scratch须在FrameGraph/command中真实串行，页、material、ref和参数至少冻结到最后consumer与fence，不能CPU复用在途数据。

#### 门槛二：原平面可保，硬件CXY没有原精度保证

当前`winner_build_coefficients`使用三原始clip顶点的齐次余子式、共同缩放和原始corner顺序（兼容W=0/负W）；`winner_interpolate`在同一原三角形求中心、正向右/下一像素，有独立轴失效。`native_material::emitQuery`在这些输入上分别求非线性/texture-driven坐标，再把差值交给显式采样。`dpdxFine`在一对lane上返回同一个差，右lane看到的是`C−L`，不是一般透视下的`R−C`。换成`q=fragment.position.w, N=A×q`再对`N/q`外推只在精确数学下成立；硬件插值舍入、`A×q`再舍入、helper/裁剪外的差分及`q+Δq`接近零都会影响结果。以`A_X=(N+ΔN)/(q+Δq)`为例，分母扰动的误差项按`|N+ΔN|·|δq|/|q+Δq|²`放大；当前代码对这个分母无统一远离零的下界，也没有硬件插值误差到原规范FP32余子式的全域界。`@invariant`只能约束clip位置计算，不约束这些数值。**不能承诺原`max(2e-6, |ref|×2e-6)`、轴flags、纹理LOD/VT和同帧产品合同；不采用默认导数替换或侧视阈值回退。** 简单常量属性可以静态删除导数，不能外推全材质。WGSL导数还必须在非一致Key拒绝前求；近边helper开销不能计成只触发于最终赢家。

能够保留原合同的保守实现是**继续使用原正向核**：从原三顶点按原顺序计算world corners和plane，保留退化normal、`primary_surface_position`射线/平面求交与非有限/奇异时的原corners＋原weights fallback；不以depth反投影、`front_facing`或`cross(dpdx,dpdy)`偷换原position/plane。只复用plane至少16B/triangle；要用同一个原核一次生产系数，再加48B；若还希望regular消费不重新变换world corners，再加48B（合112B；未含索引和vertex IDs）。可以不存corners但须计重构成本，尤其fallback和使用world position的材质。**仅保存plane不能修CXY；保存原系数也不能令硬件varying自动等价于原FP32属性加权**。严格路径须保留实际需要的原属性拉取、变换、CXY权重点积、归一化/切线和合法性；这最多把原setup工作从像素移到窗口producer，不能称硬件已经删掉完整恢复。镜像packet的交换只用于绕序，求plane仍用原始source角序。精确texture/VT路径、Seed/identity、R32 shadow和完整写域不放宽。

若用窗口记录，`primitive_index`路径可用draw的triangle base＋primitive编号；provoking路径只提供原local primitive，若要直接索引紧凑记录，还须发布`ref→triangleBase`并以flat ref索引（例如额外4B/ref及一次读取），或用按128条定长槽的容量并计相同最坏空间。两者都不能把临时编号写回最终VisibilityKey，不能免费假定可读取本draw编号或可按最终像素直接寻址。该附加索引是未实施的成本项。

若未来重审，输出最低代价仍为HDR颜色附件＋原精度Seed/Response/Identity fragment storage（旧四输出即使按存储字节也44B/sample，高于本机32B附件预算），SSSR buffer和clear、VT fragment-safe反馈及原去重/溢出、背景/非法像素中性写入全部保留。方向光原FP32与VSM lookup、AO/GI/Weather/OIT不在本文删减。点位/normal语义改变、硬件quad近似属于单独Q1授权，不是本裁决的补丁。

#### 门槛三：量化盈亏与显存，不支持净省2ms开工

既有同机Bistro front、1920×1080/DPR1/scale1无窗口128帧：GPU mean 25.714688ms、P95 26.935296ms，旧Surface scope193 7.416832ms，索引生成249 0.323584ms、光栅255 1.023488ms，方向光299 2.130432ms不变。scope186 1.361920ms**同时含VSM receiver demand和bins**（`VsmReceiverDemandPass`确有fused分支），背景/非法Seed初始化也要留；因此不能把1.362ms全记净省。另一次相同机位workload census约5925 refs、558658已发射tri、642705 selected vertices、2045356有效像素；`3.66`有效像素/发射tri是工作密度比，不是每tri可见面积，也不是fragment/VS真实invocation数。

| 成本 | 账面结果，不是实测新方案 |
| --- | --- |
| 重放ref | census仅约46.3KiB有效数据；实际分配用`8Σ B_i`，按View/并存代数计。`Σ B_i=65536`仅示例为0.5MiB，不以实测5925分配 |
| 索引和draw | 同样全量重放每次新发约6.39–8.52MiB索引/primitive数据（12/16B/tri），再供GPU读；窗口`R=8192`的索引scratch 12–16MiB，`R=65536`为96–128MiB。只在独占串行时可复用；以25个主材质bins，每窗25–50条draw（按实际单双面），2窗50–100、8窗200–400；按认证窗口数而非平均refs。旧25个计算dispatch和新draw数量不能等价换算成毫秒。保留不同步提交、空窗/空bin的CPU命令、布局检查和首用编译账 |
| 原数值数据 | plane16B：8.52MiB逻辑写＋31.21MiB逻辑读（按每有效像素一次）；plane＋coeff64B：34.10＋124.84MiB；再带corners112B：59.67＋218.47MiB。这些是按census推算的有效记录流量，不是DRAM实测，属性、几何、输出、非winner gate另计。`R=8192`依次16/64/112MiB新scratch；`R=65536`依次128/512/896MiB。若必须把单binding/总预算压低，就必须缩窗、增加命令或改变数据表示，不能用硬件缓存当容量保证 |
| 相抵 | 旧25-bin队列实际capacity 9.27MiB可删，原SSSR/Seed/方向光产品不删。同一role假设索引scratch复用，`R=8192`、原系数+plane路径单独已净增至少54.73MiB（未计ref/schema/对齐/在途），只存plane也至少6.73MiB却不闭合CXY；不宣称这会等额增加驱动显存 |

令`f`为**真正删掉且不在新增侧重复扣除**的旧Surface时间比例，`D`为去bins后减去保留receiver/背景代价的净省，`Rcost`为全部重放税：capture/窗口发布、重分桶/索引、平面/系数producer及读取、attribute vertex/raster、Key gate/失配/助手、输出/VT变化与GPU调度。净省为`7.416832×f + D − Rcost`，CPU draw时间另看提交/P95，不从GPU公式减两次。取讨论假设`D=0.75ms`（未测，不是权益），**Rcost=1.347/2/2.5/3ms时，要净省2ms需删35.0%/43.8%/50.6%/57.3%的旧Surface**。`1.347ms`只是已有位置/覆盖较窄的索引＋光栅参照，不是新方案严格下界；新路径可以避掉部分工作，也会新增属性/平面/旁路流量。反算若`f=30%`，重放总税必须≤0.975ms才能净省2ms；若税2ms，则仅净省0.975ms。旧1.40M次setup只是预测次数，不是时长份额。没有实际可归因的`f`或可信全闭包重放预算；保留原FP32算术/属性和新增重放后，2ms只存在于有利假设，并非本代码已证明有空间。

**裁决与重启条件。** 门槛一静态通过不构成实施授权。门槛二：硬件替代分支未证原容差，保守分支保真但留原插值/属性成本。门槛三：严格分支无足够净省2ms依据，不建立对应shader、plane/coeff scratch、replay owner或实验开关。只有出现能保留原合同且不用逐像素重跑整套属性的具体表示、同时给出低重放税与可归因删除量的成本根据，或用户另行明确批准Q1语义变更，才重审B。既有Wicked MIT `df44c3d…`的read-only EQUAL与重放一致性、Bevy MIT/Apache `fd980635…`的varying/前帧语义仅作Reference；保留本地Forge/DAIS正向核。没有新移植或性能声明。专用方向光/低tap/真实需求仍是独立候选，不能用它关闭P-01，也不自动开始步骤三。

## 5. N2：SSSR真实工作路由

已存在的窄四候选、Base classify融合和静态无Coat布局不重做。失败的稀疏denoise＋halo组织不复活；“exact sparse成本失败”不能否决粗糙度路由。

主计划Q1采用连续权重从SSR过渡至既有预过滤GGX IBL。步骤一选择显式`roughnessFadeEnd=0.55`，有效上限`R=min(maxRoughness,roughnessFadeEnd)`；不改已有`maxRoughness`用户上限，默认仍为`sqrt(0.2)`。每个lobe按原half receiver的`alpha=r²`计算`w=1-smoothstep(R²×81/121,R²,alpha)`，即有效感知粗糙度区间`[R×9/11,R]`内连续淡出。R=0.55时为[0.45,0.55]；更低用户上限按同一比例缩放。设置可调整，不能把该区间当所有场景的最佳质量结论。

权重在Native材质已经取得各lobe真实IBL与AO/DFG响应后使用：`response=w_b×response_b,w_c×response_c`，`baseline=w_b×IBL_b+w_c×IBL_c`；opaque HDR保留完整原IBL。最终仍计算`HDR+strength×(SSR_replacement-baseline)`。Base与Coat独立加权后才合并基线，因此一层转IBL不会扣掉另一层，也无需新增per-lobe全屏基线或重新求BRDF。共享`screenSpaceReflectionsMaxAlpha`给Native producer和SSSR runtime；原candidate/classify只生成有效范围的实际射线。

原固定全域Temporal/Spatial继续承担完整写域；退出lobe写零signal/statistics，重新出现必须通过原身份/深度/法线接受逻辑。它们在无效guide上跳过昂贵邻域与历史计算，但没有变成新的稀疏dispatch。截止值改变进入history key；strength仍不改变signal history。空Coat publication的物理裁剪与abort/retry原规则保留。

Cost Card：新增GPU资源/每像素bytes、绑定、dispatch、submit和history均0；Native每lobe增加smoothstep、权重乘法，共用已求值IBL。分类/重建和现有全域写域仍有固定税。0/50/100%被排除的候选最多分别省0/一半/全部trace rays，去噪仅省对应昂贵分支，不能按射线比例推全链收益；零可排除时还要付淡出ALU。实际收益只认固定输入配对，Bistro的原maxRoughness=0.6与默认设置不能混比。设置较低上限的场景可能只有画质淡出、没有额外减射线，须如实说明。

一个原子单元完成receiver eligibility→工作分类/indirect→trace与有效denoise域→Base/Coat history进出→final correction/baseline混合→释放/切换。SSR退出后回到完整IBL，不留旧baseline扣减，不突然变暗；有Coat能力但当帧无ray仍需历史清理。variance/copy等不同算法profile先完整核对固定AMD donor，不暗中省步骤；本轮优先粗糙度路由，不再追加第三轮局部稀疏试验。

## 6. N3：VSM工作生成与编码

目标仍是P-03保守receiver复用与P-04少segment完整光栅；receiver/Tile合流、selected-dirty hierarchy、resident pulling只是已实现子范围，不能关闭N3。

第一步迁移最终resident fixture到当前ShadowMeshletBounds/profile ABI，独立核对全部属性/裁剪/MASK/页完成及abort/retry；不恢复旧ABI，不把宿主调用错误写成生产GPU错误。然后在同一新闭包设计：稳定支持域复用→真实失效→dirty caster incidence生成→有界stream→少segment同atlas光栅→完整页commit。必须区分demand重扫和物理页重画。

当前CPU仍按plan.chunkCount循环compute→raster；resident header变40B没有解决它。WebGPU没有任意GPU draw-count，候选需按真实容量确定固定命令上界。保留全部triangle/page incidence、PCSS支持扩张、深度编码域、离屏caster、透明/fog/MASK、多view和唯一writer。若采用按字节准入/公平延期完整页，更新时延是显式取舍，不能偷偷称严格Q0。不以限大三角、截断页关系或降阴影预算省时。

### 6.1 本轮闭包：有界相位支持＋独立chunk参数

- **支持域资格：** 原viewState作为不含jitter的稳定域；同一View、相同scene／instance／material／streaming／generation／投影／light／clip／filter／extent才允许积累。每次真实GPU jittered viewProjection矩阵和hashed coverage的16相位构成phase identity，不按未抖动矩阵猜相等。最多32种已提交phase，超过后完整reset再生成，不截断需求。静态MASK允许；依赖view的coverage、fog、透明与多View仍走完整需求生产。
- **生产与消费：** 首次域清旧requested/admitted/score/peak；新phase保留已扫requested支持、只清当期score，执行原完整receiver/coarse/PCSS support，峰值score合并取max，再做完整admission。已提交phase重访才略过receiver/reset/coarse/support/compact/五段admission，仍执行普通Tiles分类及touch/miss/dirty/residency，不跳caster失效或阴影绘制。支持集合是有限相位并集，会增加fine竞争、coarse回落机会；不是与单帧需求bitwise相等。该取舍不删请求或filter taps；union仍受原fine准入预算，不扩atlas。
- **真实失效与事务：** spatial coverage同command更新禁止复用；CPU资格只在onFinished成功提交后更新。abort不新增phase资格；其它View/fog/透明路径提交会撤销旧单View资格。shader无新增history/cache、GPU→CPU控制、submit或full-rate产品；weak owner保留至资源销毁。
- **调度：** 每refs窗口begin_frame一次写K组48B dispatch和KB组16B draw；每chunk一个compute pass完成prepare→emit→bins后raster。旧begin_chunk／finish_chunk与其pass退休。expected/completed只计真实dirty且非空chunks；failure、generation、allocation身份及最终ordered raster后的commit全保留。零dirty重dispatch／draw为0，但K次空raster／固定CPU命令尚在。
- **成本卡：** 不新增GPU phase副本；CPU至多32×17数值及一份稳定域签名/owner。GPU调度新增`(K−1)×(48+16B)`bytes，K组uniform既有；compute pass每窗口`2K+2→K+1`，dispatch命令`4K+2→3K+1`，raster与draw命令仍K／KB。K随字节预算重新求不动点，总allocation不得超预算；scratch共享key含K，route uniforms/material groups只建B份，不变成KB份。未命中无跨帧GPU读写税，只增加host签名比较；50%/100%重复phase按命中比例省需求与admission，运动／持续streaming可为0%。不承诺2ms。
- **否决与边界：** 本轮不采用triangle-group union：会引入每incidence SAT/rank或无效VS，净成本无根据。Timberdoodle、Sundial仅参考需求/失效分离与间接执行组织，保留本地完整CSR与WebGPU作用域；不复制其原生bindless、动态draw-count或MAX_PAIRS截断。少segment、运动支持域复用、fog／透明／多View独立贡献仍是P-03/P-04/Arch-03剩余交付，不能因本轮检查通过关闭父目标。

### 6.2 续作：完整source/page候选流替代triangle/page掩码

本轮参考Sundial固定MIT revision的source/page pulling组织，本地重组source support／range，保留本地原三角形SAT、polygon／clip-distances及MASK平面导数，不采用MAX_PAIRS截断，不称完整Sundial移植。前轮否决的是不核算多发射成本的triangle-group union；这里明确改变生产表示并记录额外VS税，不把它叫零成本精确CSR压缩。

每source只存一份dirty-page union mask。128线程仍对所有原triangle/page执行原SAT，将命中页OR到至多64个workgroup atomic words；只有包含真实三角形命中的页进入source mask。bin range计数为实际triangleCount×命中pageCount，而非固定128倍。vertex根据range定位source、除余定位triangle与page，做原SAT拒绝不命中的候选，然后原裁剪／光栅；fragment仍只消费真实命中，不改变属性、深度或导数。统计incidences保留原真实SAT命中总数，不拿候选数冒充实际命中。

容量从每source `40+128×4(P+1)+16B` 降为 `40+4(P+1)+16B`，P=ceil(D/32)。D1287／B2时21576→240B，64Ki refs由约1.32GiB降15MiB；仍以`chunkSize×128×D≤UINT32_MAX`保护每draw最坏计数，故该条件下每segment至多26072source，通常最多3段而非约43段。预算不扩大，dirty预算／工作集／refs不截断。GPU只消费真实count，host固定命令随新有界segment数；不会同帧readback。

成本：删127份每source triangle mask写／读与vertex triangle-prefix查找；保留128线程真实incidence scan作统计，加每次真实SAT命中的workgroup atomicOr，以及每个候选vertex一次SAT；source range查找与page rank仍在。若每source所有triangle命中同一组页，候选膨胀1×；半数triangle命中相同页为2×；每triangle命中互不相同页可达128×（保守上界），因此不能承诺dirty密集场景必然更快。静态零dirty不发VS，但仍受固定命令减量收益；必须集中验证真实页输出、MASK梯度、空／脏／多segment与候选膨胀的完整成本，保留任何负收益，不靠降画质或恢复旧production双路径救跑分。运动／fog／透明／多View需求复用仍是独立欠项，不因更少segment自动完成。新status尾部48／52字节分别记录候选low／high；既有前48B streaming ABI不改，独立GPU oracle读完整56B，最终commit继续读同一generation／failure／完成字段。

## 7. N4：主视线介质传输重构

当前已接通的joint prefix、显式endpoint repair、逐像素时域和incident复用保留为检查点，不把“Resolve不含marcher”认作全天气轻量化。

真正目标是**降低总积分步数＋全率交通**：用已注入的介质系数/incident按列累积；将云、雾、空气真实重叠支持与相函数正确组织；相机终点低率边缘保持重建、节点partial及有限例外，常规像素不重跑完整joint kernel。需要删除的是重复长积分，不只是把它搬到队列。local box当前禁用prefix的空缺必须有薄体积/精确边界方案，不能永久留在“以后”。

Q1允许froxel离散/低率重建、云内终点有界近似和反射自身较低成本介质profile；同时明示薄雾体、云内深度断层、强shadow变化、近地平线、运动ghosting的画质风险。云/雾同域不能把两套已累计HDR随意叠加；不能用ray距离比云底海拔。反射任意方向不能消费相机prefix，可复用局部系数并沿自身方向积分。最终采样/profile由成熟donor完整核对后固定，不以本地删步数冒称原算法。

逐像素时域继续保留真实disocclusion/wind/age/reset/逐tap资格；再联合initial/reconstruct/repair与args阶段，按数据依赖删除冗余dispatch。不得只删repair，新增例外队列必须最坏全屏有界且完整，只有实际减少其覆盖/成本才有收益。FP32两张全率L/T与queue的额外工作集需缩窄或消除，没有消费者的通道不物化。

## 8. N5：FSR/AO/深度与输出收敛

- **AO主计划Q1：** 中心depth＋已有低率Guide depth/边连接做轻双边上采样，删除全率5-depth法线重构。先完成fast scalar消费者；directional/debug有独立真实语义，不能丢。当前步骤三选定scalar source-plane profile：四个Guide提供法线、深度和量化边连接，以代表平面到中心的距离乘空间权重；不生成目标法线，不做目标法线点积／双侧平面检查。保持原radius和随深度增长的0.002容差、4倍拒绝域，边连接仍保留0.25下限；不是完整Intel Denoise。斜面仍用源平面保持，薄物体／折角和轮廓相对于双侧资格可更易漏AO或混入邻层，独立检查。directional/reference保留原全率资格和输出，不因scalar优化丢能力。
- **共享底座：** 统一可共享的生成和输入，而非强制统一格式。RG16 outward min/max、R32 nearest和AO加权view-Z保留各自数值；late HZB已有indirect条件是既有能力。共享Seed前核实前后帧身份、实例变化和各效果接受域，未证明冗余就不能删除AO identity。

2026-11-15用户授权：步骤二延期且未完成，P-01／P-02保留；本轮只实施步骤三。首个共享深度闭包以最终Visibility depth32为SSSR逻辑mip0，最近值层只分配原mip1..6并保留NPOT覆盖，不用RG16或AO weighted值替代。删除SSSR全率R32复制产品及dispatch；AO仍读同一最终深度，weighted hierarchy不改。Seed相机272B由NativeTemporalSeed一次上传，Tiles／Surface／AO temporal／透明接收者直接借用；不复制像素Seed给前置AO，不搬动AO到Surface之后形成依赖环，不删除AO独立lineage。两个不同语义的像素产品不因名字相似强并。后续若要联合HZB／weighted／nearest归约，需解决首遍/recovery时点和NPOT/gutter差异，不能把本轮mip0共享称为整个P-10完成。

成本：scalar每有效全率像素depth loads从5到1，删除4次view-depth变换、4个邻位置、叉乘／目标normal归一化，以及每tap目标plane和normal16权重；仍保留4Guide/信号、源plane和strength/power。新增texture／pass／barrier／history均0，Resolve仍8×8。SSSR每role删4WH bytes（1080p7.91MiB）与每帧4WH写入＋复制源读取，coarse mip语义不变，遍历多一个raw-depth binding和mip0选择，完整profile能力检查从9到10 sampled textures。1×1无coarse层时仅保留4B未消费占位以维持合法binding，不冒称零分配。Seed固定共享272B，AO相机416→144B，Surface设置480→208B，Tiles私有272B和透明临时camera退休；收益主要是删除重复上传/资源，不预报毫秒。0/50/100%有效覆盖时scalar删除0/2WH/4WH个邻depth load，SSSR有真实反射consumer才拥有coarse层；无消费者不添加共享空壳。所有GPU时间须最终同条件配对。

AO temporal的motion-normal余子式移到既有frame instance snapshot producer，同原cross/dot顺序一次生成，每个authored active instance新增48B，frame stride288→336B；当前AO有效半率像素删除3次cross和1次determinant dot，保留原奇异1e-12拒绝、determinant除法／归一化和世界normal历史。AO绑定冻结instance generation与同帧control，不新建dispatch／cache；无AO时此48I写税仍存在，需在成本里明确，不能把最坏highWater容量当可见实例。Pixel lineage因材质身份和AO几何接受域不同继续独立，不从Native identity截取代用。此项为Local共同producer扩展，不称新的第三方算法移植。
- **FSR：** 保留已有精确wx/wy和实际三层单dispatch SPD；下一步核对固定AMD完整Lanczos LUT permutation及deringing/曝光/reset。可用f16路径保留正确范围，depth/motion/坐标不盲降；不支持shader-f16时用同算法f32能力实现，不能伪称精确sin已退休。
- **输出/CPU：** Bloom末级、RCAS、色彩与Present按真实consumer和顺序选择融合；保留曝光、HDR、量化与capture语义。mip uniforms/bindings及实际热组装有界复用，随resize/publication/fence退役，不建无界cache。

## 9. Q1质量合同与成本出口

| 主计划Q1 | 真正删除的工作 | 预期可见差异／必须检查 | 质量边界 |
| --- | --- | --- | --- |
| N2粗糙度路由 | 部分trace/denoise与无意义SSR correction | 粗糙局部反射细节减少、过渡或运动中亮度变化 | 保留IBL能量baseline与平滑退出，镜面/Coat分开检查；阈值和差异随实际场景记录 |
| N1窄阴影/太阳粒度及采样profile | 全率产品bytes、部分阴影/缓变采样和重复setup | 软阴影条带、太阳空间渐变、低tap噪声/接触阴影细节 | R8/16和低tap蓝噪声为候选不是已定算法；HDR太阳分开，不将debug/透明误读opaque产品 |
| N5轻AO重建 | 邻域depth、反投影、叉乘/normalize/权重 | 轮廓晕边、斜面串色、薄物遮挡损失 | 以选定scalar profile有界画质接受，不要求新权重逐值等旧重建 |
| N4系数prefix/低率重建 | 重复主视线长积分和全率repair | 薄体积、强光边缘、云内深度跳变与拖影 | 显式支持域/误差与必要例外；云雾空气联合光学顺序和RGB范围不丢 |
| N4反射介质profile | 自身方向重复采样/incident工作 | 反射中薄雾和高频光照细节减少 | 不用相机prefix代替自身路径，不漏反射段支持 |
| N5 donor LUT/有范围的f16 | sin/部分带宽与算术 | 锐边ringing、HDR/曝光历史差异 | 保留选定donor完整阶段，按能力选择精度；溢出/NaN不是可接受Q1 |

已接受的是上述取舍方向，不是任意阈值或任意误差均被授权。单元开工时给出具体profile、可见差异及代表输入；无需等全引擎Q0结束。Q1图像用明确预算和固定机位/短运动检查，不用bitwise旧图阻止改变；资源完整性、identity、覆盖、abort/retry/device loss仍严格验证，不能放宽这些去换速度。改变核心能力或超出上述质量范围需再说明并确认。

每个单元Cost Card包括新增/删除bytes、ALU、samples、random/sequential访问、atomics/barriers、dispatch/pipeline、working set与ideal/expected/worst。工作跳过型候选必须算0/50/100%可省覆盖和break-even；产品压缩要算完整写读和生产恢复，不只纹理容量。理想条件都不赚则开工前否决该具体机制并给替代，而不是写完再陷入patch→benchmark循环。

总体25%～35%仍是旧研发目标、不是通过阈值；报告50%+不作承诺。单元成本为负时保留失败并修订父目标路径，不能用“已提交/测试通过/少了pass”关闭父目标；最终收益只认同机同场景同profile配对，Q0与Q1效果分别列出再给组合总数，不相加卡片预测。

## 10. 来源与复用安排

已研究来源的固定revision和详细本地映射沿用[Renderer来源账本](../porting/renderer.md)；这些来源不自动证明新设计已移植或更快。

| 来源 | revision / license | 用途与边界 |
| --- | --- | --- |
| Wicked Visibility | `df44c3db4c4927492bc9c791eac715d98d7ed091` / MIT | `surfaceHF.hlsli` preload/load及visibility shade：Reference执行组织，不冒称本地mixed字典来自上游，不照搬bindless/wave |
| Forge / DAIS | `cd5046893faba2dc7869243873bf01f02a6f0df9` / Apache-2.0 | 复用既有winner/interpolation；新的共享setup仍需保留插值、导数和近裁剪语义 |
| Bevy VSM | `fd98063564218bd210308675602a3e9643014c31` / MIT OR Apache-2.0 | 复用当前PCF/PCSS sampling内核；紧凑产品是本地适配，不代表算法降采样已获数值证明 |
| Timberdoodle | `1987cf3b8ddda42585d2470bb5806efbc96c6cae` / Apache-2.0 | `gen_dirty_bit_hiz.hlsl`、directional page cull相关核为Reference；不移植Vulkan/task/mesh执行模型 |
| Sundial | `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d` / MIT | 沿用page clip参考与本地完整polygon语义，不以union省略incidence |
| Godot fog | `876b290332ec6f2e6d173d08162a02aa7e6ca46d` / MIT | `volumetric_fog_process.glsl::MODE_FOG`按列Beer递推；本地RGB/有限box/云空气重叠为明确适配，不称完整Godot移植 |
| Takram | `b012ad06d858fc035d88aacfd73f092f93c994e4` / MIT | 既有太阳/云核及`cloudsResolve.frag`时域；新repair组织不自动等于其全部算法 |
| AMD FidelityFX | `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` / MIT | SSSR classify/denoiser与FSR reproject/sample/LUT：新profile先核完整必要阶段，不能省步骤仍称同算法 |

新AO/共享setup等高风险单元开工仍需研究适配的成熟源码，固定revision/license、函数→本地producer/consumer、保留步骤/差异；不在本轮文档纠偏中虚构新donor已核对。来源、独立oracle、实际production消费三者齐备前不提升adoption声明。

## 11. 实施纪律

按执行计划的单元连续闭合producer→全部直接consumer→binding/reset/capacity→submit/abort/retry/退休，再原子切换并删旧production依赖。Git用于前后追溯，不留长期A/B bridge，不恢复retired owner。

开发中只做必要编译和极小语义检查；单元连通后集中architecture review、fresh build、必要独立GPU语义/生命周期与一轮短成本/画面配对。最终I0处理完整组合、跨场景/设备资格，不是把已知缺口或单元净成本无限后置的理由。不每改一点跑全套，不制造新流程门禁；尚未验证的范围明确保留，不写完成。
