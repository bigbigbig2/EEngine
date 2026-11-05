---
id: eengine-sssr-reconstruction-2026-10
state: history
verifies:
  files:
    - docs/README.md
    - engine/src/render/reflections
    - engine/src/render/assets/sssr
    - engine/src/shaders/sssr_common.ts
    - engine/src/shaders/sssr_classify.ts
    - engine/src/shaders/sssr_intersect.ts
    - engine/src/shaders/sssr_denoiser_common.ts
    - engine/src/shaders/sssr_reproject.ts
    - engine/src/shaders/sssr_prefilter.ts
    - engine/src/shaders/sssr_resolve_temporal.ts
    - engine/src/shaders/sssr_composite.ts
    - engine/src/material/AppearanceGraphCompiler.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/NativeMaterialProducts.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_surface_lighting.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/debug/RenderDebugView.ts
    - examples/modules/sssr-kitchen
    - docs/performance/2026-10-30-sssr-quality-cost-review.md
    - docs/porting/renderer.md
---

> 2026-11-05：本全率三段降噪运行架构已由 [Fixed-Rate V4 设计](../design/eengine-sssr-v4-fixed-rate-2026-11.md) / [执行记录](../implementation/eengine-sssr-v4-fixed-rate-execution-2026-11.md) 替换；以下只保留历史事实。


# SSSR 重构：稳定历史、稀疏追踪与按需执行

## 1. 决策与当前状态

2026-10-30 用户启动本模块设计，接受架构调整，目标是明显改善反射稳定性和成本。本文与[执行计划](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)组成当前唯一模块authority。初稿只获文档授权；随后用户授权SR1，并要求逐单元复核、完成后提交再继续下一单元。**实际实施状态与结果只读执行文档**；设计目标不证明全部架构已实现，此前诊断结果不算新重构成果。

选定方向是重构现有 FidelityFX SSSR 1.5 + Reflections Denoiser 1.3 的执行闭包：

1. 修正 ray endpoint、confidence 与历史候选的耦合；拆开候选资格和信号读取；协作计算完整 9×9 矩。
2. 将 Balanced 从几乎全采样改为有明确定义的自适应采样 profile；按 immutable 材质能力发布 base-only / base+coat 需求，切换单 buffer 的分区 receiver。
3. 使用可移植 subgroup compaction，融合最终反射合成与几何快照，闭合全部生产消费者、事务及真实场景。

保留完整三阶段反射降噪、两个 lobe 的独立历史、Native 原位发布与唯一 SssrRuntime owner。保留统一 FSR3 Native AA / Upscaling 的最终颜色重建；FSR3 不是反射降噪器的替代品。本轮不新增反射 cache、全局 GBuffer、二次材质求值、独立 submit、AO history、local probes 或 RT。

## 2. 问题依据与收益主线

基线是 `68f6b803` 加本轮诊断工作树。附件分析作为参考；已经过时的 11 盒体场景、未经测量的“receiver 最大瓶颈”和“用 wave/half 一定快”不作为裁决依据。详细截图、来源与数据见[质量与成本评审](../performance/2026-10-30-sssr-quality-cost-review.md)。

1600×900、Turing、Chrome 156、FSR3 Native AA，AO/VSM/GI/Bloom off 的短窗口实际成本：

| GPU scope，P50 / ms | 总览静止 | 真实近距离移动 |
|---|---:|---:|
| SSSR 整链（逐帧统计） | 9.667 | 16.782 |
| Base Intersect | 1.637 | 3.070 |
| Base Reproject | 2.208 | 3.959 |
| Base Prefilter | 1.313 | 2.528 |
| Base Resolve | 1.846 | 3.529 |
| Base / Coat Classify | .642 / .611 | .711 / .753 |
| Composite / Snapshot | .399 / .418 | .418 / .432 |
| FSR3 全链 | 3.570 | 4.070 |

各阶段中位数不能相加当作整链中位数。窗口仅 24 帧，未锁频或记录温控；静止也有高 P95，不能把全部抖动归给相机运动。没有运行上游 D3D/Vulkan sample，不宣称本地相对 AMD 的实际慢速倍数。

结构性问题已经足以做架构决策：

- Base 独立 rays / eligible 为 98.81% / 98.62%；约 74.7% rays 来自 variance 增发。当前 `variance > 0` 让 Balanced 在该场景接近全 rate。靠近后 eligible 从 368,458 增为 658,344，真实工作自然增加。
- 总览 surface radiance/out-of-bounds 拒绝约 8.60%，近景移动 17.85%，停下 40 个提交帧后仍 16.38%。对应快照没有全局 reset 或 invalid-motion；总览约 99.6% 此类拒绝与另一相位的低 hit confidence 区域重合。这是 miss/候选适配的强定位线索，尚不是同帧因果证明。
- `sssr_history` 在两候选、3×3 搜索、2×2 修复、最终统计中反复做四 tap 几何/身份/RGB/统计获取、反投影与色域转换。源搜索主要先判几何，选中后再读 radiance。
- Reproject / Resolve 各逐像素执行 81 tap 矩估计；在该场景，降噪比 Intersect 更重。只减少 rays 不能充分解决问题。
- 少量 coat 也付两次全屏 Classify、固定双 lobe 分配和独立 Snapshot 的成本；当前 ray/tile 队列和 scratch 则已经顺序共享，不能把它们重复计为两份浪费。

**收益主线是同时减少有效 rays、冗余候选获取和重复邻域计算，再削减固定调度税。** 本轮的工程预期是该展厅 SSSR 成本有约 30–50% 的下降空间，并改善静止收敛与运动反射；这不是实测结果、保证或硬性通过百分比。只修参数取得一点点变化不满足本模块意图，实施必须解释收益是否来自这些结构工作删除。整帧仍有 Native Surface、FSR3 等成本，不承诺 FPS 同比例提高。

## 3. 来源与保留边界

固定 donor：FidelityFX SDK 1.1.4，revision `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，MIT；ClipAABB 保留 Playdead MIT。10 个已核读核心文件与 `render/assets/sssr/source.json` 的 hash 一致。细映射继续记在[来源 R06](../porting/renderer.md#r06--fidelityfx-sssr--reflections-denoiser首选反射链)。

| 固定源 | 本轮目标 owner / 产品 | 保留与适配 |
|---|---|---|
| [Classify](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/sssr/ffx_sssr_classify_tiles.h)、PrepareIndirectArgs、blue noise | SssrRuntime / Classify、ray/tile 列表、indirect args | 1/4 基础、variance 增发、mirror 全采样、quad copy、边界补发；subgroup 仅改变压缩执行；保原 Sobol/scrambling 与成功帧相位 |
| [Intersect](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/sssr/ffx_sssr_intersect.h) | Intersect / raw radiance、R32F ray length | 完整 GGX VNDF、层次步进、validation、环境补缺、copy；重建长度不再由 confidence 决定；保明确预算/出屏退出 |
| [Reproject](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/denoiser/ffx_denoiser_reflections_reproject.h) | Reproject / 重投影值、variance/samples、tile average | 两候选、9×9 统计、normal/alpha 选择、disocclusion、3×3 搜索、逐 tap 2×2 repair 全保留；分离资格与值读取 |
| [Prefilter](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/denoiser/ffx_denoiser_reflections_prefilter.h)、[Resolve](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/denoiser/ffx_denoiser_reflections_resolve_temporal.h) | Prefilter / Resolve、每 lobe 独立历史 | 15 邻居、全部 guide/variance 权重、完整 9×9、两次 clip、low-sample/dark 分支；仅协作重排矩计算 |
| `ffx_sssr.cpp`、`samples/sssr/sssrrendermodule.{cpp,h}` | settings / permutation / 调度 | sample 默认 threshold=0、occupancy=4；本地新 Balanced threshold 非零、occupancy 保 0，明确属于本地 profile 选择 |
| Native publication、receiver、baseline replacement、事务 | EEngine 本地集成 | 不是 AMD donor 的框架移植；遵守现有材质能量、Scene publication 与 FrameGraph 所有权 |

不混入另一版本 denoiser。现有 NPOT 深度覆盖、R32F ray length、2D indirect、有限 HDR 工作域、逐 tap identity、validation mip0 等适配逐项保留或在下文明确替换，不能以重构名义隐去差异。来源 adoption 只在新生产 GPU 消费及必要数值核对完成后更新。

## 4. 目标数据流与所有权

```text
Immutable material publication → reflection capability upper bound
                                     ↓
Native fused lighting → H + one partitioned receiver buffer + existing Seed
                                     ↓
Final Depth → private R32F hierarchy；once-per-frame blue noise
                                     ↓
For each demanded lobe, strictly sequential:
  Classify → GPU ray/tile queues → Intersect
          → Reproject → initialize complete prefilter image
          → Prefilter → Resolve → independent lobe history
                                     ↓
CompositeAndSnapshot → corrected opaque + geometry history
                                     ↓
Sky / Aerial → unified FSR3 Native AA or Upscaling → display
```

Native material Scene/publication 决定可表达的 lobe 上界；Surface 是 receiver 唯一 writer；SssrRuntime 是 ray、反射历史、noise phase、资源代际与调度唯一 owner。Renderer 是 composition root；FrameProgram 声明真实产品、macro dependency 和版本。最终 FSR3 不读取或拥有 SSSR 私有 history。

GPU 帧内继续只使用自身 counters/indirect，不增加 GPU→CPU→GPU 可见工作控制。CPU 能力选择来自 publication，不是每帧遍历可见材质或读取 GPU eligible count。

## 5. 历史与降噪内核重构

### 5.1 分开 traversal endpoint、命中置信度与历史资格

当前 Intersect 仅在 confidence>0 时存 world length，其他为 0；Reproject 又以 distance>0 才准入 virtual candidate。固定源分别处理 world length 与 confidence，PickReprojection 没有 distance>0 门槛。新合同：

- 追踪明确区分达到精细 surface、退屏、步数耗尽和数值无效。只有合法命中且通过 validation 才读取屏幕 radiance；其余仍走源环境混合，不伪造 hit。
- **只要 endpoint 可有限反投影，独立计算并保存真实非负 world ray length**，不因 border fade、背面/thickness 验证拒绝或 confidence=0 抹掉它。预算/出屏的有限 endpoint 也不等于命中，但可按 donor 语义参与历史候选；绝不夹 endpoint 到屏内或为它读取 hit color。
- R32F length 的非负值表示有限 endpoint，包括真实零长度；`-1` 表示不可反投影/非有限/无候选。Classify、copy targets、背景写域一起更新；调试读取必须区分有效零长度与 invalid。检查 homogeneous divisor、长度及前帧投影有限性后再使用，不把 NaN/Inf 转成一个虚构距离。
- virtual 候选的前置条件改为有限 endpoint 和有限候选 UV，而非“正 confidence / 正距离”。之后仍完整执行源 normal/roughness/depth 和修复规则；它不是 reflected-object motion，不能承诺解决所有动态反射。
- surface 候选保完整 identity/Seed/response；virtual 按源几何资格，不用虚拟位置处 receiver identity 相等替掉源规则。保留 surface radiance discard 的原严格判据，**不通过抬阈值、改 history weight 或直接放行 miss 掩盖拒绝**。

这是替换旧 finite0/surface-only 防护适配的明确决策，不声称旧差异未曾声明。最小“常量环境＋miss＋jitter/平移”输入用于验证上述因果及 finite 边界；严格 surface 判据可能仍有零方差退化，不能把所有剩余拒绝都判成实现错误或承诺 100% history 接受。

### 5.2 候选资格、信号和统计按需读取

删除万能 `sssr_history` 热路径，改为同一 shader 内的明确数据步骤：

1. 四 tap 坐标/权重、normal/alpha、depth、surface identity 与每 tap 几何资格。仅保留插值guide与普通资格mask；用候选UV在值/统计获取处重建廉价texel坐标与权重，不让6个坐标/权重scalar穿越候选与搜索循环存活。SR3实际成本显示这项执行取舍优于SR1的大候选结构。
2. 初始两候选按实际比较需要获取 radiance；3×3 搜索先比较几何 acceptance，仅可能改善最佳结果的候选再完成 radiance 数值资格。输掉的候选不读 statistics、不做颜色变换。
3. 选中后获取 radiance / statistics；最终 statistics 保原逐 tap repair 资格。该资格不必等于初次普通 bilinear mask，不能错误复用一份已插值结果改变 sample/variance 更新。SR3真实展厅发现SR1对每个候选预计算repair mask导致明显Reproject成本回退，因此改为只对最终选中的四tap重新获取guide/depth并计算repair资格：用有界的4tap重读换掉所有输掉候选的指数运算和mask存活期，不改阈值、数学或历史接受规则。
4. 2×2 repair 保半 disocclusion 阈值、有效权重重归一化和无有效 tap 的拒绝；搜索顺序、比较、UV 更新规则保持 donor/local 已声明语义。

有限 RGB、曝光重标后 half 工作域可表示性仍是候选资格。没有已证明的 producer 不变量时，不能为了“只读几何”跳过必要 RGB 有效性读；可把昂贵的 Rec709 变换及统计推迟。新 helper 不生成常驻 proof/cache，不把这些 mask 写成另一张全屏纹理。

### 5.3 两个 pass 内协作计算完整 9×9 矩

Reproject 和 Resolve 各在自己的 8×8 workgroup 内执行可分离 Gaussian。保留现有 16×16 halo、5 个一维权重、全部 81 个二维权重、一/二阶矩和 F32；不加全屏 moments texture 或额外 dispatch。

密集 tile 中，64 lanes 各算两个水平中心，共 `8×16=128` 个水平 mean/second-moment 对。横向结果先存寄存器；全组读完原 halo 后 barrier，再复用原 `256×vec4f` shared 分别存 128 个 mean 和 128 个 second moment，barrier 后每 lane 做 9 点纵向组合。Resolve 的中心 radiance 先留寄存器；Reproject 结束后仍按原生命周期复用 shared 做 tile-average。所有 OOB lanes 继续参与组同步，边界 clamp 与原 16×16 覆盖一致。

水平两个中心使用四个显式vec3累计量，不使用动态索引的function-local数组。每个中心的加权求和顺序不变；减少shader编译后潜在的临时寻址/寄存器压力。未获取ISA，不把实际加速归因于已证实的spill指令数量。

一个 tile 原有 `64×81=5184` 次 raw neighborhood 贡献，改为 `128×9 + 64×9=1728` 次加权一/二阶矩对贡献；考虑纵向两份矩，逻辑 vec3 shared 读约 5184→2304，并非整个 pass 快三倍。代价是水平结果寄存器、shared 重写和同步。方差近零时求和顺序改变：按加权和与平方和的 F32 误差传播核对，保高 HDR/常量/尖峰输入，不靠放宽整图容差掩盖 cancellation。

不能把上述 dense 模型套到只有一两个 eligible 像素的 coat/边界 tile。先根据真实需要矩的输出数 N 作组内一致选择：N=0 不做矩；初始 N≥32 采用协作；其余只对需要输出做完整标量 9×9，仍是同一数学与 owner 的稀疏执行特化。Reproject 的 history-invalid/response-reject、Resolve 的 dark/noneligible 不计作需要矩。此选择只改变执行方式，不改变 footprint/结果合同，也不恢复旧 denoiser owner；32 是工作量模型的初始交叉点，不是画质阈值。其小型 demand/reduction 暂存上界 256B，优先复用已死 shared 域；若必须独立声明，计入 4KiB→4.25KiB、barrier 和 occupancy 成本，不能仍称零 shared ADD。dense 路径约 36×64 次向量读，原 sparse 为81N，N接近32时需额外审查同步/寄存器税。没有足够收益的执行特化不常驻热路径。

Prefilter 的 15 邻居与全部权重保持；不把其 2.5ms 直接算成上述优化收益。

## 6. 需求、receiver 与自适应工作量

### 6.1 有限 lobe 需求

生产仅有 `off | base | base-coat` 三种需求。publication 从已编译 appearance graph 的 `coatWeight` 常量/可信 range 推导能力上界：只有证明始终为 0 才去掉 coat，未知、texture、动态或可变输入一律保留。标准材质也使用实际 graph 语义，不只检查一个当前 CPU clearcoat 值。

能力是 immutable publication 的一部分，材质 mutation/resync 生成完整新 publication，并在同一提交事务切换 Native profile、FrameProgram、receiver 和 SSSR workset。不能按“本帧看不到 coat”释放资源；不能让可变参数跨出已声明范围却继续使用 base-only PSO。

`base` 不创建 coat normal/history/statistics/average，不编译或调度 coat 链，debug 明确返回 inactive；`base-coat` 保两套完整独立历史，**base 整链结束后才运行 coat**。队列与 scratch 继续共享。不采用同时 classify 两 lobe：这会增加第二份 live queues/raw，额外约 8P ray capacity，却只省部分固定输入读；当前 coat trace/denoise 本身很小，不值得本轮引入这笔常驻税。

### 6.2 单 buffer 分区，精度不变

替换当前每像素 32B AoS；仍占 Native 的第 16 个 storage buffer，不新增 binding、不扩 Surface storage textures。

| 同一 buffer 的连续区域 | bytes | producer / 主要 consumer |
|---|---:|---|
| Base world normal.xyz + alpha，原 half×4 | 8P | Native / classify、trace、denoise、snapshot |
| Coat world normal.xyz + alpha，按需求存在 | 8P 或 0 | Native / coat 链、snapshot |
| Base RGB response + coat response，原 half×4 | 8P | Native / composite |
| Selected baseline RGB + 原 exact flags，原 half×4 | 8P | Native / composite；flags 单独按 word 读取 |

总计 base-only=24P、base+coat=32P。区域 offset/extent/profile 是帧绑定与 ABI 的共同输入，u32 像素身份不压缩；flags 仍精确三位且不承载 identity。Classify 获取当前 guide 8B 和含 flags 的 4B word，候选/滤波只获取相应 guide；composite 读 response/baseline。分区改善相邻 lanes 的访问工作集，但不承诺源码构造 32B struct 就等于原先每次都读 32B DRAM。

保原 normal 三分量、half alpha、response 和 baseline 精度；不在本轮夹带 oct-normal / 新粗糙度量化。Native 对所有 winner 和背景完整初始化，all-unlit/off 不声明 receiver。全部 writer/reader、Product/ordinary、direct/compact、FrameProgram/profile、capacity/debug 同单元原子切换，删除旧 AoS helper 和硬编码双 lobe 枚举。

### 6.3 明确新的 Balanced profile

新增有限、非负、f32 可表示的 `varianceThreshold` 设置（建议 UI 范围 0..0.01，API 不把它误当作 luminance）。本轮拟定初始默认 **0.0016**，含义是当前 normalized temporal luminance difference 的平方阈值：`(|La-Lb| / max(La,Lb,0.5))²`，约对应 4% 的归一化变化，不是 HDR 原始绝对方差。最终值与实际观察写入执行结果，不能冒充 donor 默认。

| Profile | 基础 ray | 增发 / 质量语义 |
|---|---|---|
| Balanced（新默认） | 源每 quad 1 条 | variance>threshold 增发；mirror 全 rate；无人覆盖边界补发；无历史按原基础/copy 冷启动，由后续 variance 自适应 |
| High | 源每 quad 4 条 | 全 eligible rate；完整相同追踪和降噪，不存在第二算法 owner |
| Balanced + threshold=0 | 仍为源每 quad 1 条 | 保留原压力/来源观察配置；不得宣传成始终 quarter rate |

非零 threshold 是有意改变质量/成本 profile：平稳区域更少独立样本，动态/边界仍增发；不承诺逐帧等图。它随设置、UBO、history key、序列化/恢复及示例一起闭合。显著配置改变只在真实 owner key 更新时失效；noise/jitter 相位变化不清历史。

保 128 traversal 上限、minTraversalOccupancy=0、现有 validation mip0 和完整厚度/米制合同。本轮不默认引入 occupancy=4 提前放弃 rays，不降低 roughness coverage、像素分辨率或 max steps 来制造提速。引擎 roughness 默认仍 sqrt(.2)，示例保留 .6 压力观察：主地面 .07/.20/.40 在两者下都 eligible，收益应在同 coverage 下成立。

## 7. GPU 执行与最终合成

### Subgroup compaction

device 有 `subgroups` 时使用 `subgroupExclusiveAdd` / `subgroupAdd` 压缩需要发射的 lanes，每个有需求的 subgroup 预留一段 GPU ray range。tile 仍每 workgroup 最多 append 一次。逻辑 quad eligibility/copy 继续用显式屏幕坐标映射与必要 shared 交换，**不假设 subgroup lane xor 对应屏幕 quad、workgroup64 等于一个 wave 或固定 wave32/64**。

这样删除当前 prefix 六轮十二个 barrier；保必要 quad/tile 同步。代价是每 tile ray-range 原子从一次变为每个非空 subgroup 一次，Turing 常见两次，但按实际 subgroup 数计费、最坏有界于 64。所有 subgroup 操作放在合法 uniform flow，OOB lane 以 false 参与，不提前 return。无 subgroup 时同 owner 使用等语义 portable compaction，非另一生产架构或旧 owner fallback。

依据 [WGSL 2026-10-26](https://www.w3.org/TR/2026/CRD-WGSL-20261026/)，subgroup 与 local invocation 没有规定映射；本方案不依赖额外 `subgroup_id` language feature，也不请求 subgroup-size-control / shader-f16。内核只在实际 device.features 已协商的能力下创建。

### CompositeAndSnapshot

两 lobe 读取旧几何 history 均结束后，一个全屏 dispatch 同时生成 corrected opaque、当前 normal+alpha history（按 L 个 layer）和 depth history。共三种 storage texture binding，沿既有至少四个的能力边界；snapshot 时刻不能提前到 coat Reproject 之前。取消独立 Snapshot PSO/dispatch 与重复 receiver 读取，不改变 H 输入或 history 角色。

保能量公式：`H' = H + strength * (M(Wbase*Qbase + Wcoat*Qcoat) - Bselected)`。Q 为已 decode 的预曝光 Rec709；W 的乘法在 Rec709，M 转回 Rec2020；Bselected 是 Native 实际已含的所选 lobe 工作域 baseline。base-only 不减未选择的 coat；屏幕命中不再乘 confidence、DFG、coat attenuation 或 AO 一次。AO 的现有 base/coat/fallback 消费保当前生产合同，不回退旧的“AO 只影响 diffuse”文字。

raw→prefilter 的完整 8P copy 继续存在，每 lobe 位于 Reproject 读完旧 history 之后；这是保证 inactive tile halo 仍有当前环境值的真实工作，不能直接删除。Depth 逐 mip R32F hierarchy 与 once-per-frame noise 保留；本轮不搬需要跨组 spin 的 SPD，也不为约 .28ms 桶投入新 owner。F32 shared 保宽 HDR，不用 f16 溢出换收益。

## 8. 容量、完整写域与生命周期

令 P=W×H、T=ceil(W/8)×ceil(H/8)、L=1 或 2、D 为实际 R32F mip0..min(6,lastMip) descriptor 字节和。Lobe 严格顺序共享最多 P 条 8B rays 和 T 条 4B tiles，不缩队列至“预计 1/4 rays”，不截断 tail。所有乘法、binding 大小、2D indirect flatten、NPOT 和完整 device limits 在分配前检查。

| 活动资源逻辑容量 | 新合同 |
|---|---:|
| Native receiver（借用但计入 admission） | (16+8L)P |
| Geometry history | (4+8L)P |
| Lobe radiance / statistics 双槽 | 16LP + 8LP |
| Lobe average 双槽 | 16LT |
| Shared reproject / reprojection stats / prefilter variance / ray length | 18P |
| Ray / tile queues | 8P + 4T |
| Corrected opaque | 8P；FrameGraph 借用时不重复记 owner allocation |
| Depth / noise / constants | D + 819200B + 实际对齐常量 |

自有 output 时 owned≈`(32L+38)P + D + (16L+4)T + noise + constants`；active 再加 receiver。L=2 与当前容量同阶，L=1 比固定双 lobe 少 `40P+16T`（包含借用 receiver），1600×900 约 55.3MiB；不是每帧带宽收益，也不是本展厅（有真实 coat）必得节省。debug color 8P、selected scalar diagnostic 4P 仅真实 consumer 开启时存在；raw/reprojected 捕获必须按需保留，不能常驻增加多份全屏纹理。

继续 immutable maxBytes / ownerMaxBytes、prepare/commit/abort/retry、device epoch 和 fence 退休：

- 成功 submit 才推进 read/write role、noise phase、矩阵、profile/history key；abort/defer 不推进、不把未提交的 snapshot 当历史。
- resize / material capability 改变先准备完整 candidate；active+candidate+fence-retired 一起 admission。预算不足由退休 fence 完成后重试，不增 submit 或静默降档。
- profile、尺寸、真实 cut、估计含义改变的设置、AO/环境及材质失效继续按真实相关 key 管理；强度正值变化只影响最终颜色重建，不必清 incident history。正常运动及诊断相位不全局 reset。
- Classify 完整初始化 raw/statistics/length/average，所有 copy target 有唯一 writer。非 eligible 的环境 halo、背景 invalid guide、Prefilter variance0 与 dark 分支保 samplecount 全部保留。
- history physical 为预曝光 Rec2020 RGBA16F / RG16F，算法为 Rec709 F32；曝光按 GPU current/prior multiplier 重标。拒绝不可表示历史，不能靠 Inf→黑的 guard 冒充合法输入。world length 不按曝光缩放。
- off / strength0 / all-unlit 不留无 consumer 全尺寸分配；debug inactive、cached graph、不再被引用的 PSO/workset 一起退休。恢复从 desired settings/publication 重建，不能捕获旧 texture views。

## 9. Cost Card 与可达收益

以下是结构模型，不是测试阈值；计时仍以实际完整生产 chain 为准。

| 改动 | 删除 / 新增工作 | 0% / 50% / 100% 有效收益与 break-even |
|---|---|---|
| Adaptive rays | 原约 .99E；新约 `.25E + .75uE + boundary/mirror`，u 是额外像素中需增发比例；不加 history | 旧可避免额外 rays 消除 0/50/100% 对应约 .99/.62/.25E。预期 u≈.2 时约 .4E，仅为规划假设；最坏动态/镜面仍 E，denoise tile 不同比减少 |
| Candidate/value split | 删除输掉搜索点的 RGB 变换、stats 与重复反投影；新增少量寄存器/tap mask | 0% 无慢搜索只省重复 stats；50% 部分搜索失败时减少多数无用值获取；100% 指所有冗余读取可删，仍付合法候选成本。节省 fetch/ALU 必须超过额外 live registers 税 |
| Cooperative moments | dense 81→27 对加权贡献/output，shared vec3 读约81→36；sparse按真实需求做同数学标量计算；新增 shared 重写、屏障、水平寄存器及至多256B reduction暂存；无新texture/dispatch | 0% 重排未转换为时长收益；50/100% 分别兑现半数/全部可删除内核工作，不等于整个pass节省一半/全部。break-even：dense重复load/ALU节省超过barrier/spill/occupancy税；稀疏tile不能白做64输出 |
| Lobe demand + receiver SoA | base-only 少 40P+16T 活动逻辑 bytes 与 coat 全链；双 lobe 总 bytes 不降，只改善 guide 读布局 | 无coat/混合/全coat分别获得全部/部分固定需求/无 lobe 删除收益；本展厅不能以此宣称双 lobe 性能解决。SoA 本身无“每次32→8B DRAM”承诺 |
| Subgroup classify | 删除 prefix12 barrier，增加每 subgroup range atomic；保必要 shared quad | 无subgroup/部分active subgroup/全active subgroup按实际执行收费；全active时仍有最坏原子税。当前 Classify 约1.25–1.46ms，不能拿该桶解释10ms级全部收益 |
| Fused finish | 少1 dispatch和重复 guide读；output/几何总写 bytes不变；无新增产品 | 没有减少数据交易/调度时收益0；部分/充分复用时兑现相应节省。当前两阶段约.82–.85ms，不能全部算成可删 |

理想稀疏采样只省 Intersect 的一部分；显著收益需要 Reproject/Resolve 内核一起兑现。High 必须单独记录物理执行收益，避免把新的 Balanced profile 与旧 full-rate 直接比较后称“同画质无损提速”。最终报告同时写 Balanced 总体体验与 High/同参数工作删除，两者共用同一生产算法，不保旧 A/B 后端。

## 10. 执行边界与验证方式

按[执行计划](../implementation/eengine-sssr-reconstruction-execution-2026-10.md)三个完整单元连续构建，不按每个 helper/pass 拆验收。先完成架构闭包，必要时阶段内可不编译；边界再集中做相关编译、少量独立语义/生命周期及最小 GPU 验证。最终再一次完整示例截图、静止/真实运动、组合与粗成本检查。

必须覆盖质量原因而不是只看 FPS：miss/constant environment、零/invalid length、virtual parallax、不同 tap 的 identity/roughness、曝光跳变、NPOT、thin occluder、移动亮物、coat 独立 normal，以及 base-only↔base-coat publication/abort/recovery。现有独立 reference 迁移其存活语义；不把旧 helper 同时保在生产里“方便对照”。

示例继续 54 体展厅、完整覆盖与默认 FSR3 Native AA；不缩场景或将压力参数悄悄改回窄覆盖。机读视图保 samples/variance/guide/classification/reason，补按需 raw、reprojected 和 endpoint 有效性，最终材质与 debug 并看。冷启动/静止稳态/运动分开记录，切视图不污染 scene color history。

不新设任意 FPS、PSNR 或百分比硬门槛；保必要算法/资源/能量正确性断言。若结构工作已删而实际只改善一点，检查成本模型与真实物理执行，不能通过加严测试、降低质量、扩大容差或反复改阈值来宣布完成。新增离屏 radiance 能力仍停在本模块外，由后续用户启动。
