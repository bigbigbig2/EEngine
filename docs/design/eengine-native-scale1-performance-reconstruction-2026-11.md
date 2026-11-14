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

文档纠偏之后，用户已授权完成续作步骤一N2；具体结果只读执行计划，不自动跨入步骤二N1。原先线性的“B0→N1→N2→N3→N4→N5，提交即向后走”撤销；既有实现保留，但未解决的父目标重新进入主计划，不因某个机制失败或子范围提交而消失。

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
| 2 | N1：P-01/P-02 / Arch-01 | mixed winner setup由逐像素重复改为有真实多consumer价值的共享setup生产；缩窄方向光FP32全率产品，减少额外恢复与交通 | Surface＋方向光仍是大头。先算全闭包break-even，不再试第三种小字典；Q1紧凑visibility/太阳缓变采样与精确几何重排一并设计 |
| 3 | N5 AO＋共享底座：P-08/P-10 / Arch-04/05 | Q1轻双边重建删全率5-depth法线重算；共享实际可同源的depth/guide生成，删除可证明冗余的变换与身份复制 | 直接删算术/读取；先做真实消费者所需的最小产品，不以“格式不同”放弃联合生成，也不造Universal SurfaceRecord |
| 4 | N3：P-03/P-04 / Arch-03 | 减少不必要receiver重扫、非dirty caster展开、capacity chunk的CPU编码与重复compute→raster切换 | 补齐最终resident验证缺口后联合设计支持域复用和少segment stream；不再仅以40B header宣称完成 |
| 5（Full Weather时前移至1） | N4：P-05/P-06 / Arch-02 | 常规相机终点走便宜系数prefix与低率边缘保持重建，实际削减heavy repair；反射用自身有界低成本介质profile；缩全率L/T交通 | 当前队列搬家和昂贵joint prefix没有证明净省。必须以所有天气owner总量、repair比例和全云/box上界裁决 |
| 6 | N5后处理：P-09/P-11/P-12 / Arch-06 | donor LUT/f16局部热核、Bloom末级/Present终端交通、稳定uniform/bindings和小瞬态分配 | 保留已有效atlas/SPD，不重复施工；在同一输出闭包实施，不为少一个pass引入更贵大核 |

此表定义续作顺序，当前实施授权到步骤一N2。跨owner共享产品由实际依赖决定先后，不能为遵守编号先建一个无人消费的全屏产品。每个大单元完成即集中一次检查与短配对，最终I0再验完整组合，不每个patch跑全套。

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

## 7. N4：主视线介质传输重构

当前已接通的joint prefix、显式endpoint repair、逐像素时域和incident复用保留为检查点，不把“Resolve不含marcher”认作全天气轻量化。

真正目标是**降低总积分步数＋全率交通**：用已注入的介质系数/incident按列累积；将云、雾、空气真实重叠支持与相函数正确组织；相机终点低率边缘保持重建、节点partial及有限例外，常规像素不重跑完整joint kernel。需要删除的是重复长积分，不只是把它搬到队列。local box当前禁用prefix的空缺必须有薄体积/精确边界方案，不能永久留在“以后”。

Q1允许froxel离散/低率重建、云内终点有界近似和反射自身较低成本介质profile；同时明示薄雾体、云内深度断层、强shadow变化、近地平线、运动ghosting的画质风险。云/雾同域不能把两套已累计HDR随意叠加；不能用ray距离比云底海拔。反射任意方向不能消费相机prefix，可复用局部系数并沿自身方向积分。最终采样/profile由成熟donor完整核对后固定，不以本地删步数冒称原算法。

逐像素时域继续保留真实disocclusion/wind/age/reset/逐tap资格；再联合initial/reconstruct/repair与args阶段，按数据依赖删除冗余dispatch。不得只删repair，新增例外队列必须最坏全屏有界且完整，只有实际减少其覆盖/成本才有收益。FP32两张全率L/T与queue的额外工作集需缩窄或消除，没有消费者的通道不物化。

## 8. N5：FSR/AO/深度与输出收敛

- **AO主计划Q1：** 中心depth＋已有低率Guide depth/边连接做轻双边上采样，删除全率5-depth法线重构。先完成fast scalar消费者；directional/debug有独立真实语义，不能丢。斜面/薄物体/轮廓串色、遮挡泄漏单列画质预算。必要motion-normal变换按instance生成，不每像素求逆。
- **共享底座：** 统一可共享的生成和输入，而非强制统一格式。RG16 outward min/max、R32 nearest和AO加权view-Z保留各自数值；late HZB已有indirect条件是既有能力。共享Seed前核实前后帧身份、实例变化和各效果接受域，未证明冗余就不能删除AO identity。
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
