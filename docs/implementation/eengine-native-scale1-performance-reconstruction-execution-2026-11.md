---
state: current
verifies:
  files:
    - docs/design/eengine-native-scale1-performance-reconstruction-2026-11.md
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/surface
    - engine/src/render/reflections
    - engine/src/render/vsm
    - engine/src/render/environment
    - engine/src/render/ao
    - engine/src/render/passes/fsr3
    - engine/src/shaders
---

# 原生比例 1.0 性能重构：执行计划

2026-11-14；设计与源码基线见[设计](../design/eengine-native-scale1-performance-reconstruction-2026-11.md)。用户授权重新设计并连续实施第一、二阶段；已完成有效子范围与集中验证，P01局部缓存经过两种具体实现负收益后撤出生产，第一阶段不能宣称完整关闭。实际近期结果以本文第8节为准；停在下一VSM/Weather大模块边界，不把正确性通过等同全部性能目标达成。

## 1. 执行顺序与模块边界

当前新授权优先第9节P01＋P02联合单元；第8节是已提交`af6d2925`的对照点，P01/P02当时未关闭，不因新模块开始追认为完成。

| 顺序 | 单元 | 实际交付/切换 | 状态 |
| --- | --- | --- | --- |
| 0 | B0 原生基线 | 固定 scale 1、完整场景与真实效果；保存当前图、参数、资源与短 GPU 样本 | Bistro已采集，按用户要求缩减并停止；见本机报告，非全部场景/生命周期资格 |
| 1 | N1.1 提前 Tile 产品 | 从 NativeSurface late binding分离bins；最终Visibility后发布，Surface不重复编码 | 已切换；每extent/publication至多8个真实资源角色bindings，fence/abort/retry/device loss合同与真实Renderer通过 |
| 2 | N1.2 16 槽局部恢复 | 完整key、完整miss、能力缩容、needs窄化 | 代表扫描/hash均正确但完整着色负收益，已删除生产缓存及容量变体；needs窄化保留；P01未完成，禁止将撤回称作优化成功 |
| 3 | N1.3 opaque 方向光阶段 | 先以全率 r32 校核完整 VSM kernel、Surface 删除 opaque 内联阴影绑定 | 实现尝试后撤回生产切换；跳过独立r32校核，不能据此否决所有mask方案 |
| 4 | N1.4 环境采样与方向光场 | gutter mip atlas、全部直接consumer、fenced SkySet pool | atlas实际producer/consumer、旧图scratch退休、有界pool完成；联合方向光未重启，Solar buffer保留；过滤适配非bitwise，见数值边界 |
| 5 | N1 集中关闭 | Surface/IBL成本、生命周期、原生画面与剩余瓶颈 | 本机最终Surface降10.8%，但P01/P02未关闭；不能称原N1全完成 |
| 6 | N2 SSSR | 窄候选一次加载、Base classify融合、publication能力选择base、动态lobe生命周期 | 两阶段授权范围完成；真实packed数值、队列/HDR、参数0→非0、abort/retry/resize通过，静态SSSR降27.1% |
| 7 | N3 VSM | opaque receiver 合流→dirty 层次选择→独立关闭 stream/chunk 重组 | 目标已定；N3.3 stream 上界需开工设计 |
| 8 | N4 Weather | prefix→主视线消费者→云终点细化与时域→反射介质消费 | 目标已定；独立大模块 |
| 9 | N5 FSR/AO/输出 | 权重/SPD/LUT、AO transform+halo+consumer reconstruction、terminal fusion | 精确权重与三层SPD提前完成；LUT/f16、AO和output未实施 |
| 10 | I0 原生组合资格 | 同条件 scale 1 GPU/CPU P50/P95、图像、峰值和运动 | 最终集中运行 |
| 后续 | S0 分辨率档位 | 依据新基线设计 0.7/0.5，不记入前面收益 | 延后，未设计细案 |

完整天气近期必需时，N4 可在 N1 后提前；N2 的局部候选加载和 FSR 权重可作为独立小单元提前，不改主要研发重心。不开工未来模块的重型准备，也不以未来资格未完成阻塞当前单元。

## 2. B0：有界建立基线，随后连续实现

2026-11-14实际结果见[Bistro本机重构前基线](../performance/2026-11-14-bistro-native-before/README.md)。用户要求一轮并停止长测：报告只使用各输入第0轮；七组切片取消，道路中断缺最终释放账本，不冒称通过。后续性能对比使用该报告的本机Release与相机，不自动重复三轮完整矩阵。

使用已有 performance/validation 工具，不新建 profiling framework：

- Bistro 门前高覆盖、Dungeon 同固定机位/同运动轨迹为原生主线；Sponza/living-room 做材质与尺度回归。
- scale=1、固定 output/DPR、FSR Native AA+jitter、当前 AO/SSSR/VSM profile；精确保存开关/太阳/曝光/SSE/资源上界及 source/build identity。
- 天气/透明另列固定组合；不把从未开启的效果计作关闭后“优化”。
- GPU 串行，一次静止、一段运动与恢复；检查温度/频率/系统干扰。无需为开工先跑长 benchmark 或全套测试。
- 保存 owner 时间与实际 pass/dispatch、有效恢复/Tile、VSM dirty/source、SSSR rays/lobes、主要物理容量。当前工具缺硬件寄存器 counter 时写 unknown，不制造 96–128 register 断言。

这些结果用于后面配对；不要每个 patch 重做 B0。既有无关失败保持原样，单元只处理实际受影响失败。

## 3. 第一个大模块 N1 的具体施工

### N1.1：先拆资源与编码时序

主要文件：

- `engine/src/render/surface/NativeSurface.ts`
- `engine/src/render/surface/NativeExecutionBins.ts`
- `engine/src/shaders/native_execution_bins.ts`
- `engine/src/render/program/FrameProgram.ts` / `FrameProgramLowering.ts` / bindings
- `engine/src/render/pipeline/RendererCore.ts`

步骤：

1. 让 bins allocation、settings 和 bind groups 有稳定 extent/publication 身份；frame generation 是数值更新，temporal seed/identity 角色只影响当帧绑定。
2. 在 lowering 中明确分类/finalize 的 read/write 产品边，放在 final Visibility 后；保留背景 Seed 的唯一 writer。
3. `NativeSurface.prepareFrameNow` 消费已经准备好的 execution 产品，Surface encode 只处理材质队列；删除旧内嵌执行路径和重复 binding state。
4. dense/empty/多 bin、resize/publication replacement、submit/abort/retry、device loss 直接闭合。

检查：图内 bins 只运行一次、所有像素有唯一 Seed writer、queue masks/indirect 与原始语义一致；typecheck+相关图/生命周期检查。这里不要求先完成整 Renderer 正式性能资格。

### N1.2：实现局部字典和并行恢复

主要文件：`native_surface.ts`、`surface_geometry_completion.ts`、`winner_interpolation.ts`、`resident_surface_reader.ts`、`native_geometry_inputs.ts` 与 descriptor workgroup bytes。

步骤：

1. 以现有同一恢复函数建立 key staging→representative 字典→loader→consume，初始 K=16；先保证完整 key、uniform barriers 与 invalid slot 行为。
2. 每个 shader profile 生成完整 shared bytes，包含 VT mailbox；超过协商能力时创建前选择同算法更小 K。
3. 按 program needs 窄化缓存结构、避免复制无需求字段；不改插值核和属性精度。
4. 删除“mixed 必须逐像素恢复”的生产逻辑；overflow 仍由同一恢复算法直接求值，是局部缓存 miss，不是旧架构桥。

少量独立输入检查：空/单图元、2/8/16/17/64 个完整 key、同 local primitive 不同 descriptor/instance、hash 冲突、部分边界 Tile、近裁剪/W=0、负尺度/normal/UV 导数、坏 generation。GPU 数值检查调用实际新 shader，结果比较包括最终插值值和 motion/Seed 所需位置。

粗成本：原生高重复/低重复各一个窗口，恢复次数+完整 kernel 时间；不能只测诊断 Slice A。保存 0/50/100% 复用的管理税和实际 shared bytes。完成后继续 N1.3，不陷入每个缓存字段都跑全组合的循环。

### N1.3：完整新 Shadow owner 后原子切换 opaque consumers

新增目标：`render/lighting/OpaqueDirectionalLightPass.ts`、`shaders/opaque_directional_light.ts`。同步修改 `native_surface.ts`、`native_surface_lighting.ts`、Surface descriptors/bindings、FrameProgram lowering，以及实际 debug consumers。它从当前算法构建新 lighting product，不恢复已退休的 S3 Shadow owner。

步骤：

1. 使用当前 VSM sampling 内核构建 position-only 全率 shader，写 r32 visibility；不另造新滤波算法。
2. FrameGraph 写清内容 publication→Resolve→Surface；资源关闭条件和无几何/不接收阴影 neutral 值完整。
3. 独立输入验证 PCF/PCSS、clip/page/gutter、动态 caster、filter phase、缺页/dirty/coarse、ReceivesShadow 和负尺度。
4. 全部 opaque 材质/调试消费切到新产品，删除旧内联 VSM 生成与多余 bindings；fog/透明等保留真实 owner 的非屏幕查询，不拼回旧 opaque owner。
5. 记录新增 mask、position recovery 和查询门控差异；用 Shadow+Surface 合计与同 frame 总时间判断，不使用单标签改善作为结果。

新布局与 inline kernel 的临时比较通过独立验证宿主或 Git revision 完成，稳定 production 只留新 ownership；若最终不成立，明确撤回这一单元，不能长期保留两套生产路径或自动退回退休实现。

### N1.4：一次切换环境采样闭包

主要文件：

- `gpu/GpuAuthoredEnvironment.ts`
- `render/environment/PhysicalSkyIblResources.ts`
- `shaders/native_environment_sample.ts`、`environment_ibl.ts`、`physical_sky_ibl.ts`
- `shaders/sssr_intersect.ts`、Surface 环境绑定与其他实际采样 consumers
- `render/environment/FinalPixelSolarPublication.ts`、`gpu/FinalPixelAbi.ts`、lighting publication

步骤：

1. 环境 owner 实现 atlas 布局/metadata、逻辑 mip interior 与折叠 border 的完整发布；验证 1×1/NPOT/四角/LOD 整数与中间点。
2. GGX/diffuse 采样数、HDR 与 roughness→LOD 不变，consumer 两个 logical mip 采用硬件 bilinear+原混合。
3. Authored/Physical/SSSR/Surface 全部切换；环境 set 的 abort、旧 active fence 和 pending job 不受破坏，删除无 consumer 的旧 filtered-mip 资源与手工 oct sampler。
4. 太阳 transmittance 纹理直接绑定到新方向光阶段；将 N1.3 临时 mask 替换为 RGBA16float 联合产品（RGB 完整太阳 transmission/horizon/cloud，A=VSM），Surface 保留原光度/BRDF。验证 fp16/硬件过滤误差、最大材质绑定和世界尺度，移除 LUT buffer copy/读取，按实际 consumer 收缩 directory。
5. SkySet 复用只发生在完整 fence 后；pool/active/job/retired 同时峰值明确有界。关闭天气/释放 view 后资源可回收。

数值检查区分硬件过滤误差与算法改变，不放宽旧核心断言掩盖 seam/错 mip；需要变更数值 profile 时写明依据与图像影响。

### N1 关闭条件

集中 fresh build、实际 Surface+Shadow+IBL 接线与几个固定机位/运动、背景/无阴影/透明共存、resize/abort/retry/释放和粗 GPU 成本。输出：相同 scale 1 的总时间、组合 owner 时间、恢复次数、mask/atlas/scratch 峰值，及未运行正式资格。到此停在 N2 大模块边界，按用户后续授权推进。

## 4. 后续模块的执行单元

以下固定目标和出口，不提前编造所有未来 ABI。各模块开工依据 N1 之后的源码细化。

| 单元 | 连续执行内容 | 必须删除/替换 | 核心独立检查 |
| --- | --- | --- | --- |
| N2.1 candidate | 窄 candidate reader→四个固定槽→同 support/tie-break→最终 receiver | 嵌套重复 receiver/identity 加载 | NPOT、等深 tie、异 identity/法线、base/coat threshold，独立穷举小块 |
| N2.2 workload | 准备+Base classify→indirect args；program coat 能力→既有 base 布局 | Base 独立二次分类；无 Coat 能力的分配/链 | 动态图保守能力、完整输出、abort/profile 切换与旧 history 退休 |
| N2.3 sparse history | active-or-history/halo Tile→temporal/spatial | 空 work 的全域重算 | 上帧 coat 本帧零、新出现、边界 halo、旧信号清理、全密集成本 |
| N3.1 demand | opaque receiver 数学合入早期 bins→原 VSM 扩张/准入 | standalone opaque 全域扫描 | 支持域逐页对照、temporal/jitter/hashed、fog/透明、多 view、提交回滚 |
| N3.2 dirty work | dirty 影响索引→hierarchy 保守拒绝→source/page producer | 无关 caster 的 source 展开 | 离屏 caster、薄物体、coarse/gutter、零/稀疏/全 dirty、缺页与公平更新 |
| N3.3 stream | 详细上界设计→resident pulling→分段 stream/draw→完整页 publication | capacity source chunk 的重复展开/多 render scopes | 最坏 incidence、MASK attributes、segment/大页、integer overflow；不漏工作 |
| N4.1 prefix | 固定 Godot 积分核→RGB/本地域适配→发布 L/T | 主视线重复长积分 | 独立均匀/分层/重叠介质解析对照、HDR 范围、near/far、局部边界 |
| N4.2 consumers | opaque/透明 camera ray 查询→云终点真实 demand→轻 Resolve | 普通 Resolve 内联 heavy fallback | 云下/云内/云外、不同高度、透明多终点、prefix 溢出与全云 worst case |
| N4.3 temporal | per-pixel reprojection→必要 repair→有界队列 | 一刀切 5° reject | 快转、平移、wind、disocclusion、history 有效覆盖与 P95 |
| N4.4 reflected | 共享 incident/系数、消重复读、独立反射线积分 | 重复 incident 查询 | 任意反射方向、screen 外、相函数、薄 fog volume；禁止误用 camera prefix |
| N5.1 FSR | 精确权重预算→三层 SPD 融合→独立 donor LUT profile | 循环冗余、确实存活的中间写回 | 常量/冲激/HDR/边界、phase、deringing、reset/pre-exposure，真实 GPU |
| N5.2 AO | 每 instance motion-normal 预计算→shared halo→Surface reconstruction | 重复 inverse-transpose、邻域 read、无 consumer 的 full AO intermediate | 四相位、affine、lineage、薄物体/轮廓、directional/debug 真 consumer |
| N5.3 output/CPU | Bloom terminal→Present、稳定 mip uniforms/bindings、frame role 组合复用 | terminal 中间图、小瞬态与重复 prepare | HDR/exposure/色彩/量化顺序、resize、capture、abort、steady-state CPU |

N1.4 的方向光场 fp16/硬件过滤是本设计已明确的数值适配，先由 N1.3 f32 核对算法，再单独报告适配误差及组合成本。N2-A variance-guided tracing、AO 新权重、反射介质低率、进一步压 R8 等改变采样/质量的方案单独形成 profile 单元，再按实际授权实施；不提前混入同条件结构成绩。它们也都可以在 scale 1 下工作，但不因分辨率相同就自动等质量。

## 5. I0：最后集中比较原生结果

比较固定 B0 场景/相机/效果/预算/scale 1；使用当前 fresh build、同硬件稳定运行条件、串行 GPU。静止与运动均有配对窗口，报告整帧与组合 owner 的 P50/P95、CPU busy、有效工作计数和 active/pending/retired/driver 可见峰值。

需要展示四类结果：

1. 原生全效果更便宜的实际证据；不能仅展示 Surface 标签或 pass 数下降。
2. 正确性/画质保留，以及硬件过滤/LUT 等明确数值适配的差异。
3. 零复用、全密集、全 dirty、云内等 worst case 的成本和资源上界。
4. 未达研发目标的单元、原失败、尚未运行的验证和下一次真实改进点。

不把所有卡片估计相加，也不把旧热降频数据当清灰后的 before。没有达到约 25%–35% 的整帧研发目标时如实记录；该数字不替代正确性检查或变成可以删工作达到的断言。

## 6. 本次设计轮实际完成

- 已重新核对当前相关 producer/consumer 和 NativeSurface/SSSR/VSM/Fog/FSR 热路径。
- 已研究固定 Wicked、Godot、AMD 源码及当前本地算法闭包；研究快照与 SHA-256 位于 `.local/native-performance-design-2026-11-14/reference/manifest.json`。来源声明见设计和既有 porting ledger 的本轮条目。
- 已将 scale 1 优先、主要结构改动、单元切换及删除范围落实为本设计/执行对。
- 上述条目是设计轮事实；后续实现与失败状态以第7节和第1节状态表为准，不能继续引用为“当前未开工”。

## 7. N1首次实现与负收益（2026-11-14）

基线提交为`fca96b17`；本节保留第一轮失败，不代表最终生产状态。GPU采集保持同Release、1920×1080、scale1、门前固定pose；每个revision仅一轮，不是多轮统计资格。

| 状态 | Command Mean/P95 ms | Surface kernel mean ms | 新方向光 mean ms | 普通提交/s |
| --- | ---: | ---: | ---: | ---: |
| 优化前第0轮 |40.621 /41.157|15.023（Surface stage含bins为15.431）|无|24.69|
| 联合方向光+缩窄局部缓存+atlas尝试 front-r3 |41.370 /41.943|13.569|2.434|约24.08|
| 首次撤回方向光后的旧组合 front-final |42.778 /43.254|17.453|无|约23.52|

原始数据在`.local/validation/bistro-n1-after-2026-11-14/`；`front`与`front-r3`、`front-final`保留完整窗口，`front-r2`的scope ID冲突失败保留。当前组合比基线Command均值约增加5.3%，没有达到研发目标。不能将联合尝试中的Surface下降单独作为收益，也不能用不同revision的差值当严格孤立方向光A/B。当前组合errors/sourceChanged为空，资源与Geometry释放账本为0，但不证明完整图像或算法数值等价。

本次执行偏离：未先完成N1.3的r32独立数值校核就接RGBA16联合场；没有完成N1.2要求的16/17/64-key独立GPU验证、无收益成本卡和能力缩容；N1.1仍每帧构造bindings，Surface轮换身份仍重建state；atlas保留中间filtered/diffuse资源；pool只覆盖部分回收，mapped uniforms仍分配。上述属于实际未完成，不归为“只欠最终集成”。

该旧revision的11项Surface合同通过、typecheck/build:test通过不提升性能资格。旧`native-surface-resource-profile`因退休ABI模块缺失未进入执行；`native-surface-product-production`进入真实生产绘制后停在历史硬编码concurrency16断言（当前队列4），未改生产并发或放宽断言冒称通过。此后已获第一、二阶段连续实施授权，实际新结果如下；旧失败不追认为已修复。

## 8. 第一、二阶段连续实施（重新授权）

### 8.1 实际生产切换

- `NativeExecutionTiles`独立拥有bins/Seed settings与提前编码，lowering在最终Visibility后发布，Surface只读。每allocation有限8组bindings、Surface有限8组资源角色；role复用不重建pipeline/profile，settings只上传新值。多次复用同一snapshot的退休由逐次fence计数保留，abort不发布、resize/scene release/device loss按真实owner清理。
- `surface_geometry_completion`只移除program无需求的UV/color/uv2字段；position/normal/tangent及所有插值、显式导数保持现有精度。**mixed Tile缓存的两种实现已移除**，只有既有uniform primitive广播；没有保留隐藏开关、旧新owner混接或测试专用fallback。
- `PhysicalSkyIblResources`直接运行完整GGX/diffuse核写gutter atlas；authored原filtered/diffuse图在pack后只作scratch，GPU完成退休。Surface、SSSR intersect、EnvironmentResolve全部filtered consumer硬件过滤；raw radiance仍为SurfelGI真实产品。SkySet总角色上界16、完成fence后pool最多4，未完成/取消job销毁；每set各mip/stage uniform复用，urgent多分块不会别名覆盖。
- SSSR候选四个窄读后局部support/tie-break，最终receiver只读一次；Base分类/完整初始化/队列compaction并入prepare。publication输入能证明Coat为0才选择base24B/pixel；参数非0重建相应profile，未知图保留Coat，非GPU读回控制。Coat真实存在时保留完整独立分类/trace/history链。
- FSR精确4横/4纵Lanczos权重提取；真实消费三层Shading SPD一个dispatch、5120B shared，FP32归约留片上，删除三层FP32 scratch纹理与后续无消费者层。保留原加法次序/NPOT clamp/half输出边界；未开启polynomial/LUT/f16。

### 8.2 集中验证与失败保留

- `npm run typecheck --prefix engine`、fresh `build:test`通过；Surface/SSSR 18项合同通过，包含同一role重复退休的未完成fence、abort/resize/release/device loss。
- `native-phase12`最终14项真实GPU检查通过：rate1/2、base/base-coat、空/混合NPOT候选packed Surface逐word一致，Base rays/counts与独立CPU选择一致；atlas1×1/7×7/16×16每组1024方向和fractionalLOD；物理GGX roughness0/0.4/1的interior/gutter逐half一致。此前缓存16项完整key/碰撞/17/64-key溢出控制通过，但该代码已因性能失败删除，不再计入最终14项。
- `sssr-algorithm`8组通过（时域身份/曝光、abort/rate切换、skinny resize、能量、GGX/depth/hit）；`sssr-phase12-production`短真实Renderer通过：6370个Base/Coat队列像素精确覆盖、HDR replacement、Coat参数0→0.7、encode后abort、retry及resize。原完整`sssr-production`暴露了关闭physical环境却准备air变体的问题，已修复实际profile接线；fixture补显式authored source并把Base队列观测迁至intersect入口，不放宽画质断言。完整长oracle未重跑，不声称全项通过。
- FSR frozen GPU products：SPD12组所有3层RG16误差0；accumulate24组误差0。`view-geometry-coverage`最终真实Renderer130实例/4视图覆盖、镜像尺度、depth/HDR通过。`weather-m3`完整IBL发布、分阶段未完成不可见、历史/abort通过。未为之后不影响这些内核的修改反复重跑全部GPU检查，各原件保留source/build identity。
- atlas硬件bilinear不是bitwise：0～约8 HDR测试范围，最大绝对误差1×1为2.98e-8、NPOT7为0.016581、16为0.021787；oracle以0.04作该fixture的绝对误差预算，不是任意HDR/跨设备的解析误差保证。固定Bistro前后及道路端点截图目视无明显缺几何/黑块/接缝；不是完整运动差分或全材质画质资格。
- 原始失败与短测保存在`.local/phase12-*.json`；WGSL hash表达式首次缺括号编译失败保留，修复后真实GPU通过；hash最终仍负收益，不以编译通过留热路径。

### 8.3 一轮原生结果：有净收益，但未达总体目标

保持与[B0](../performance/2026-11-14-bistro-native-before/README.md)相同机器、Release `0cdefe8e…a8b29`、1920×1080/DPR1/renderScale1、固定pose/6.4m道路、FSR+jitter、AO Fast、SSSR low-rate/maxRoughness0.6、Stable-PCF/SSE4/曝光5；没有关闭额外效果或改ray预算。每revision每输入一轮；为处理真实负收益发生了两次局部纠偏，不是三轮统计采样。最终道路只做timestamp replay，不重复已验证不变的重型census或20s普通移动窗口；因此没有新道路normal FPS/CPU，不能用capture开销窗口替代。

| 输入 | 原GPU Mean/P95 ms | 最终GPU Mean/P95 ms | Mean变化 |
| --- | ---: | ---: | ---: |
| 门前静止，128帧 |40.621 /41.157|35.753 /36.045|-12.0%（-4.868ms）|
| 道路慢速，640帧 |40.957 /42.205|36.334 /37.749|-11.3%|
| 道路快速，256帧 |41.462 /43.188|36.399 /38.076|-12.2%|

| 门前owner/host | 原值 | 最终值 | 解释 |
| --- | ---: | ---: | --- |
| Surface kernel |15.023ms|13.404ms|-10.8%；没有P01 mixed cache收益；atlas/needs/数据流联合结果，不分摊为单项因果 |
| SSSR完整stage |10.431ms|7.609ms|-27.1%；真实Base ray数均511538.375、Coat=0，不是减少反射预算 |
| FSR3完整stage |4.384ms|4.228ms|-3.6%；权重/SPD子范围小收益，不宣称整个FSR减半 |
| render同步CPU P50/P95 |3.380 /8.000ms|2.115 /5.730ms|角色状态/绑定联合结果，不等于全部CPU busy或单独prepare函数 |
| 普通提交/s |24.69|28.15|不是display FPS；+约14.0% |
| 资源账本整会话peak |1066092100B|1022344016B|约-41.72MiB；包含startup/profiler/readback，非纯稳定显存，driver数字另看原件 |

早期bins现归visibility stage，不能用Surface stage从15.431→13.421简单当纯Surface同口径下降；表内采用kernel scope193。有效覆盖均2045356.125，约98.64%，静止dirty=0。旧`surface.audit.recoveryEvaluations`是广播预测器，不是缓存实际counter；最终缓存已移除，不拿试验期间相同计数冒称减少恢复。

最终静止/道路errors与sourceChanged均空，1024个timestamp帧完整，camera FrameKey join缺失0，outbound/return/两端stop均覆盖。两会话release后的Geometry/resources均0；道路before缺释放账本的旧事实仍保留。采集源指纹、条件、温度/时钟/driver、截图与最小离线summary在`.local/validation/bistro-phase12-2026-11-14/{front-final,road-final}/`和`summary.json`，不将原始大JSON提交。

### 8.4 P01明确失败与下一边界

| 同输入试验 | Command Mean ms | Surface Mean ms | 处理 |
| --- | ---: | ---: | --- |
| 代表lane线性寻找完整key |39.651|17.383|正确，但Surface慢于B0；管理/共享live state不能忽略 |
| 单次hash/atomicMin直接映射 |50.250|28.158|更差；没有自旋/线性扫描仍慢，不能只怪O(64)查找 |
| 删除mixed缓存后的最终生产 |35.753|13.404|保留early Tile/role/needs/atlas与第二阶段，缓存代码移除 |

两种缓存负收益是本机完整kernel事实；没有register counter，原因只限定为需要进一步隔离的shared/private payload复制、barrier、分歧与大核live-state/编译器调度，不虚构精确spill。试验patch保存在`.local/phase12-rejected-hash-cache.patch`；Git只保留最终单一生产路径，不新建生产A/B。

**结论不是“报告大部分被pass”**：十二项逐条裁决已写设计第2节；P01/P02仍是真实未关闭，P03/P04、P05/P06、P08/P10/P11剩余继续保留。此次约12%未达到25%～35%总体研发目标。下一优先级是重新按当前13.4ms Surface拆明恢复/属性/内联光照live-state的原子闭包，同时启动授权后的VSM receiver/dirty工作生成；天气主视线prefix与云逐像素时域独立大改，AO/联合深度/终端随后。Q1粗糙反射淡出或donor LUT/f16仍可在scale1独立授权，不必等0.7/0.5，不混入本次同条件成绩。本轮停止，不自动开N3/N4。

本轮复用：Wicked固定df44c3d/MIT的uniform/divergent Tile组织为Reference，已移除的代表lane缓存为Local试验；AMD固定c6efa6bf/MIT的SSSR classify压缩和完整边界为Reference，保留本地fixed-rate选中语义，不冒称启用variance donor；FSR沿用已移植SDK1.1.4的SpdReduce4与精确Lanczos表达，片上调度/不变量提取为Local适配。既有Forge/DAIS插值、Filament预滤波和oct折叠来源不变。实际source→owner→consumer及未覆盖项见[既有来源账本](../porting/renderer.md#native-scale1-performance-design-20261114)，不扩大donor adoption或跨硬件声明。

## 9. P01＋P02联合重设计与实施

授权：提交当前有效版后连续实施。before为`af6d2925`、本机固定Bistro35.753ms/Surface13.404ms；不更改scale/反射预算/画质。设计见第1节新修订。本轮新前端/早阴影单元已接通并完成下列集中短验证，不代表P01/P02报告全量目标关闭；没有跨到VSM producer/天气。

1. 提交有效版：完成`af6d2925`，动机/范围/实际验证/未测项目已写commit正文。
2. 新opaque前端：position-only setup、属性流式插值、真实neighbor需求、轻量广播，删除生产完整corners/instance传递；所有opaque直接消费者同步切换。GI的完整corners是自身真实consumer，非生产compatibility bridge。
3. 阴影早查询＋Seed早消费：保留原query/光照算法与精度，完整receiver资格/debug/invalid写域；native材质核不再携带大包或BRDF response跨PCF。
4. 前端原数值独立GPU对照、少量合同/真实Renderer画面与生命周期集中检查；最后静止一轮与必要运动短窗，比较Surface完整kernel和整帧，不每patch跑全库/benchmark。

本单元不增加独立阴影mask、RGBA16方向光场、不启用16槽/全局缓存、poly/f16或低比例；不跨入VSM producer/天气大模块。完整来源核读本地副本`.local/surface-p0102-2026-11-14/wicked-surfaceHF.hlsli`，SHA256 `a29e88a82b91e35337f49c976d4cf30decfffc98144389c14b47338ef847a3ab`；MIT pin与路径见设计，状态保持Reference/Local。

### 9.1 代码切换与验证

- `native_surface_frontend.ts`：128B position/triangle setup、逐属性解码/原次序变换与CXY插值。`native_material.ts`从原IR coordinate ancestry发布`inputPointCounts`，只删除未被evaluator读取的neighbor输入，不改变非线性/texture-driven坐标的三点需求。uniform广播只共享setup，不共享完整instance/全属性corners；没有mixed字典/原子/新增dispatch。
- `native_surface.ts`：原VSM核移到material attributes/evaluator之前；完整contribution gate仍在太阳BRDF消费者内，额外无贡献查询不会写颜色。Seed在同一有效winner路径提前写，提交/abort仍归原Temporal owner。原late-sun分支删除；透明共享shading调用同步改为真实receiver plane，不恢复第二生产路径。Solar buffer、VSM/太阳数学、材质/IBL与half最终输出均保留。
- typecheck与fresh build:test通过。30项直接Surface/光照/材质publication合同通过，新增coordinate ancestry和center-only隔离；原`native-material-scene`另有旧测试期待默认零Coat为base-coat而失败，属于上一版能力裁剪的旧断言；`native-material-bindings`因退休`createNativeDiffuseBindings`导入失败，未恢复API或改无关测试，原失败保留。没有声称全库通过。
- `native-surface-frontend`：24组、4320个scalar与原完整geometry/CXY GPU输出一致，最大误差0；覆盖normal/tangent/UV0/UV1/UV2/color/全部几何语义、mirror/shear、W=0/负W、plane与primary position。首次报告在unmap后读取typed-array length导致scalarChecks错误显示0，随后修复报告，真实比较循环已执行，原件保留。
- `native-surface-frontend-production`：真实Renderer有normal/ORM、MASK、镜像材质与实际VSM页；同帧测试专用`af6d2925`冻结入口对照，stable-PCF静止/移动与soft-PCSS各比较HDR688128B、Seed1376256B、response344064B、identity1376256B逐字节一致。旧入口通过`node engine/tests/oracle/prepare-native-surface-reference.mjs`从Git固定revision生成，仅oracle导入，仍共享未改的数学helpers，不冒称冻结了全部依赖。无production A/B开关或旧owner。还覆盖材质修改、encode后abort不推进Seed、retry及NPOT193×129resize。`sssr-phase12-production`与真实透明M2回归通过；透明覆盖Sun/VSM、normal/coat、VT feedback、abort/resize。
- 测试原件`.local/surface-p0102-2026-11-14/{frontend-02,physical-production-03,sssr-production,transparency}.json`。独立前端/小场景同帧对照不替代全Bistro逐像素运动差分、全天气或跨设备资格；这些未运行。用户指出耗时后停止追加采集，没有重跑三轮/全库。

### 9.2 本机一轮结果

与第8节相同Release、pose、DPR1、1920×1080/scale1、AO/SSSR/VSM/曝光等预算，静止128帧，道路慢640/快256帧，每输入仅一轮。本轮静止覆盖2045356.125、Base rays511538.375、Coat0、dirty0，与before一致；不是少画像素或少射线。GPU时钟/温度/后台干扰记录在原CSV，一轮数字不具备置信区间。

| 输入 | 上版GPU Mean/P95 ms | 本轮GPU Mean/P95 ms | 新增Mean下降 |
| --- | ---: | ---: | ---: |
| 门前静止 |35.753 /36.045|33.645 /34.210|5.9%（-2.108ms）|
| 道路慢速 |36.334 /37.749|34.502 /36.176|5.0%|
| 道路快速 |36.399 /38.076|34.454 /36.569|5.3%|

Surface scope193静态Mean13.404→10.857ms（-19.0%），慢速13.280→10.853、快速13.237→10.791ms；完整Surface下降大于整帧净降，其余阶段单轮略有上升，不能把2.547ms全当净帧收益。SSSR7.609→7.722、FSR4.228→4.304ms，本轮未修改它们；不继续采多轮来挑数。普通静态提交28.147→29.785/s，非显示FPS；render同步P50/P95由2.115/5.730→2.280/3.360ms，P50未改善。没有新道路normal FPS/CPU，不从capture反推。

相对最初40.621ms，累计静态整帧下降17.2%，仍未到总体25%～35%目标。静止/道路均errors与sourceChanged为空，1024个timestamp帧完整、相机FrameKey缺失0，去/返/两端停留覆盖；释放后Geometry/resources均0。两会话资源账本peak约1.022GB，与上版同量级，不将小幅峰值波动解释为新内存优化。截图端点已看，无明显缺几何/黑块；截图不替代运动差分。全部原件和离线`summary.json`位于`.local/validation/bistro-p0102-2026-11-14/`。

本轮把联合前端/live-state重排作为一个可独立交付的真实闭包，不再围绕16槽试错；剩余P01重复position/coefficient恢复、P02内联查询成本明确未关闭。下一设计仍应基于当前10.86ms Surface和7.72ms SSSR实际大头，不自动宣告Surface完成后跳过，也不跨模块。本轮代码、验证入口与本文随同一提交归档；上版检查点为`af6d2925`。
