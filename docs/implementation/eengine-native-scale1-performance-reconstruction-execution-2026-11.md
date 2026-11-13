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

2026-11-14；设计与源码基线见[设计](../design/eengine-native-scale1-performance-reconstruction-2026-11.md)。本轮用户请求为设计重构方案和执行步骤，**生产实现尚未启动，各单元均未通过**。本文不把规划写成完成状态，不自动连续实施多个大模块。

## 1. 执行顺序与模块边界

| 顺序 | 单元 | 实际交付/切换 | 状态 |
| --- | --- | --- | --- |
| 0 | B0 原生基线 | 固定 scale 1、完整场景与真实效果；保存当前图、参数、资源与短 GPU 样本 | Bistro已采集，按用户要求缩减并停止；见本机报告，非全部场景/生命周期资格 |
| 1 | N1.1 提前 Tile 产品 | 从 NativeSurface 的 late binding state 分离 bins；最终 Visibility 后发布，Surface 不再重编码 | 已设计，未实施 |
| 2 | N1.2 16 槽局部恢复 | 完整 key 字典、一次/槽几何恢复、完整 overflow 求值、needs 窄化 | 已设计，未实施 |
| 3 | N1.3 opaque 方向光阶段 | 先以全率 r32 校核完整 VSM kernel、Surface 删除 opaque 内联阴影绑定 | 已设计，未实施 |
| 4 | N1.4 环境采样与方向光场 | gutter mip atlas、全部直接 consumer、联合 rgba16 方向光产品/太阳原纹理采样、有界 SkySet pool | 已设计，未实施 |
| 5 | N1 集中关闭 | Surface+Shadow+IBL 组合完整数值/生命周期/原生成本；给出实际剩余瓶颈 | 未运行；第一个大模块边界 |
| 6 | N2 SSSR | 窄候选一次加载、Base classify 融合、编译能力选择 base、动态 lobe 生命周期 | 目标已定，开工时细化资源 ABI |
| 7 | N3 VSM | opaque receiver 合流→dirty 层次选择→独立关闭 stream/chunk 重组 | 目标已定；N3.3 stream 上界需开工设计 |
| 8 | N4 Weather | prefix→主视线消费者→云终点细化与时域→反射介质消费 | 目标已定；独立大模块 |
| 9 | N5 FSR/AO/输出 | 权重/SPD/LUT、AO transform+halo+consumer reconstruction、terminal fusion | 子单元分别关闭 |
| 10 | I0 原生组合资格 | 同条件 scale 1 GPU/CPU P50/P95、图像、峰值和运动 | 最终集中运行 |
| 后续 | S0 分辨率档位 | 依据新基线设计 0.7/0.5，不记入前面收益 | 延后，未设计细案 |

完整天气近期必需时，N4 可在 N1 后提前；N2 的局部候选加载和 FSR 权重可作为独立小单元提前，不改主要研发重心。不开工未来模块的重型准备，也不以未来资格未完成阻塞当前单元。

## 2. B0：有界建立基线，随后连续实现

2026-11-14实际结果见[Bistro本机重构前基线](../performance/2026-11-14-bistro-native-before/README.md)。用户要求一轮并停止长测：报告只使用各输入第0轮；七组切片取消，道路中断缺最终释放账本，不冒称通过。N1生产实现仍未开始。后续性能对比使用该报告的本机Release与相机，不自动重复三轮完整矩阵。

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
- 尚未修改生产 renderer、运行新 GPU benchmark 或宣称任何净提速。后续源代码 implementation 从 B0/N1 开始。
