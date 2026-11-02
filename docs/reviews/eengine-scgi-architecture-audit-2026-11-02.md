---
id: review/eengine-scgi-architecture-audit-2026-11-02
state: history
verifies:
  files:
    - engine/src/render/gi
    - engine/src/shaders/scgi_estimator.ts
    - engine/src/shaders/scgi_filter.ts
    - engine/src/shaders/scgi_native.ts
    - engine/src/shaders/scgi_occlusion.ts
    - engine/src/shaders/scgi_influence.ts
    - engine/src/devtools/RendererInstrumentation.ts
    - examples/modules/scgi-cornell-box/main.ts
    - examples/integrated/dungeon-warkarma-texture-compression/main.ts
    - validation/labs/scgi-cornell/single-bounce-reference.cpp
---

# SCGI：当前画质/成本根因与成熟架构对照

日期：2026-11-02。**这是改造前基线审计，已转历史，不描述 R14 切换后的当前实现。** 源码基线 `7055dd163a68136bd3bbfb01c77444c37ec30ce5`。审计阶段仅研究和建议；随后用户连续授权了四阶段实施，当前结果只读[执行记录](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)。开始时已有 Sponza/Cornell 的两组 `prepare.mjs`、`scene-info.json` 修改，实施没有覆盖这些用户修改。

本文是诊断及待批准的改造建议，不是第二份实现 authority，不宣布启动或完成 R13-I。现行设计/执行入口仍为 [设计](../design/eengine-scgi-reconstruction-2026-10.md)、[执行](../implementation/eengine-scgi-reconstruction-execution-2026-10.md)。其中早期目标文字不能覆盖后续执行结果或源码。

用户本轮明确：先不处理主视图点光阴影；可以降低质量换性能，但必须解释取舍，不能用降档后的漂亮数字冒充根因修复。没有要求无损改造。

## 1. 结论

当前不是一个照搬成熟实现、只欠调参的 SCGI。它是 Unity 风格的稀疏 L1 照度缓存，加本地严格身份/生命周期、Native 材质/软件射线、多轮确定性邻域重建形成的混合算法。

主要矛盾是：**缓存仍是低样本、低空间/方向带宽的近似场，却为补覆盖，在缓存滤波、每个多跳命中和大量屏幕 receiver 上反复支付邻域枚举；枚举更多候选并不等于增加了独立光照信息。**

确认的结构事实：

1. A0 原始缓存已经有低频不均；关 A1/A2 后仍可见。不能把责任全归 FSR、最终上采样或主视图阴影。
2. 每个 patch 只有 RGB L1 的四项方向系数。当前独立单跳 reference 也以同一 L1 核为目标，不能验证完整物理照度误差。
3. 当前空间重建只做身份、法线、双平面、距离等资格，没有 receiver 到 support 的遮挡项；同面、同实例不意味着同一个光照区域。
4. 三个消费者重复搜类似邻域。R13-S 已用 occupancy 跳过空 cell，但非空场景仍有真实搜索成本。
5. `all-active` 让 `updates:128` 不起限制作用；Cornell 还把物理 query batch 固定成 2048，不能按 UI 数字想象成只更新 128 个 patch。
6. 高 coverage、有效 provenance、count/confidence 都不是照度准确性。当前历史/反馈也不能以“多等一会就正确”替代验证。

尚不能量化的部分：当前图中多少误差分别来自有限样本、L1、空间插值和多跳固定点。没有新鲜的全场多跳真值，不能给它们编造百分比分摊，也不能确认一个新的 PDF/能量实现错误。

## 2. 本轮实际对象与观测边界

用户截图是 Cornell，而最初 URL 是 Dungeon。Dungeon `main.ts` 对 `gi=quality`、`gi=1` 分别启用质量/均衡档，默认不开 GI。本聊天的新加载在 GPU Render World 发布前因资产 `Failed to fetch` 失败，未提交渲染帧。因此下列运行数据属于 Cornell，不冒充 Dungeon SCGI 性能。

Cornell 浏览器实际适配器为 RTX 2060 SUPER，Chrome 156，canvas 1920×945/DPR1，8 实例、290 个渲染三角形、4 材质、无材质纹理。不是旧执行记录的 GTX 1650 Ti。

实际配置：R24/C3/voxel1、K8192、all-active、requests8192、bounceRequests512、hemi2、batch2048、multiBounce/A1/A2 开；AO、Gather 关，FSR3 开。原始截图不是当前相机精确配对 reference；不对两张图做逐像素差。

本聊天上一轮浏览器隔离观察：world-only 仍有大面斑块；availability 大体为绿；A1/A2 暂关后仍有斑块且边界缺口增加。world-only 仍经过 field/Native 重建，A1/A2 关闭也不等于直接显示 raw ray，不能混淆。检查后已恢复原开关与运行状态。

32 帧探索窗口，按每帧相应 scope 求和后统计：

| 项目 | P50 ms | P95 ms | 限制 |
| --- | ---: | ---: | --- |
| 可用 GPU scope 总和 | 11.306 | 15.247 | 不是完整 GPU frame |
| SCGI scopes 总和 | 6.927 | 10.208 | 不含所有 Native 消费成本 |
| SCGI filter 整体 | 2.139 | 3.557 | 内含重建/滤波，不都是去噪 |
| estimator 自身 kernels | 1.768 | 2.641 | 不含单列 query owners |
| query traversal | 1.005 | 2.184 | 不等于全部 ray 工作 |
| NativeSurface compute | 0.919 | 未单独引用 | 包含其他着色，不能全算 GI |
| FSR scopes 总和 | 1.432 | 2.592 | 不是 SCGI 算法本体 |

各行 percentile 不可直接相加。`RendererInstrumentation` 的 384 interval 上限使该窗口最后的 Present scope 全部以 `query-profile-capacity-exceeded` 丢失，因此不能据上述总和宣布 FPS 或完整总 GPU 耗时。另一轮 coarse 探索受到明显异常约 1 秒帧间隔影响，拒绝用于正常性能结论。本聊天没有形成可发布的热稳/同条件 donor A/B。

这些数字只说明：**即使只有约 290 三角形，SCGI 固定重建/调度成本也已很显著。** 不能把当前慢都归因于复杂几何 BVH。

## 3. 成熟 SCGI/surfel GI 到底是什么

SCGI 不是一个所有引擎共享同一实现的标准名。Unity 的 Surface Cache GI、Frostbite/SEED 的 GIBS、Wicked 的 SurfelGI 都属于相关家族，但表示、采样、近似和执行 profile 并不相同。

共同架构通常是：

```text
真实表面/可见性
  -> 覆盖检测、spawn/retire、随几何运动的稳定 surfel
  -> 尺寸与密度受控的表面空间索引
  -> 独立统计驱动的射线分配
  -> ray hit 的材质 + 发光 + 直接光可见性 + 合格缓存续接
  -> 单 surfel 数值/方差/局部遮挡产品
  -> 遮挡感知的重建，必要的输出去噪
  -> 一次定义清楚的屏幕 GI 产品/最终着色消费
```

关键不是“用了 surfel / SH / temporal”这几个名词，而是缓存大小、实际覆盖、射线预算、数值误差、遮挡及最终消费成本一起匹配。

### 3.1 本轮核读的固定来源

| 来源与固定版本 | 本轮实际核读 | 可复用/参考边界 |
| --- | --- | --- |
| [Unity Graphics](https://github.com/Unity-Technologies/Graphics/tree/a7e4c051d256a781ab362c64316b125a1e104694)，`a7e4c051d256a781ab362c64316b125a1e104694`，Unity Companion License | core `SurfaceCache` 的分配/滚动/驱逐/Estimate/PathTracing/A1/A2；URP lookup/upsampling/renderer feature；UnifiedRT Compute | 架构/公式对照，不逐行翻译 UCL 到非 Unity 引擎。不把公开源码等同普适的 AAA 出货质量 |
| [WickedEngine](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091)，`df44c3db4c4927492bc9c791eac715d98d7ed091`，根 LICENSE 为 MIT | `ShaderInterop_SurfelGI.h`，以及 `surfel_updateCS.hlsl`、`surfel_binningCS.hlsl`、`surfel_gridoffsetsCS.hlsl`、`surfel_raytraceCS.hlsl`、`surfel_integrateCS.hlsl`、`surfel_coverageCS.hlsl`、`surfel_denoiseCS.hlsl` | 允许移植选定内核，但不能声称整个效果已经采用。当前 pin 自带很强的远处降档、历史复用、去噪及有偏近似 |
| [GIBS，SIGGRAPH 2021](https://advances.realtimerendering.com/s2021/SIGGRAPH%20Advances%202021%20-%20Surfel%20GI.pdf)，210 页 | 原始演讲及 speaker notes：表面覆盖、索引、深度 moments、采样/预算、guiding、性能 | 完整引擎源码未公开，只能标 Reference；不是可直接依赖的开源库 |
| [pbrt-v4](https://github.com/mmp/pbrt-v4/tree/b4ce9687e6c695f5582997c61b0c66cf064bdb4a)，`b4ce9687e6c695f5582997c61b0c66cf064bdb4a`，Apache-2.0 | `src/pbrt/cpu/integrators.cpp::PathIntegrator::Li/SampleLd`；既有 wavefront 来源映射 | 独立 transport/reference 数学与路径终止/NEE/MIS；不照搬 CPU/OptiX runtime |
| [SHARC](https://github.com/NVIDIAGameWorks/SHARC/tree/4e21b585c33c83d723ca9a1e11bbb1090d145793)，`4e21b585c33c83d723ca9a1e11bbb1090d145793`，该 pin 为 NVIDIA RTX SDKs License | `docs/Integration.md`、`include/SharcCommon.h`、types/hash grid | 不是 MIT，不预设可按 MIT vendor。它是 path tracing 的 radiance cache，不是替换 SCGI 的即插即用 diffuse field |

本轮拉取的源码/PDF及解析文本保存在 ignored `.local/research/scgi-architecture-2026-11-02/`；以固定公开链接为可复查来源。研究不提升现有 [来源账本](../porting/renderer.md) adoption 等级。

### 3.2 Unity 为什么不能直接拿来证明本地应当多快

在该 pin 的默认 renderer feature 中：hemi2、A1 四个随机位置 sample、lookup 六个 sample、upsampling 两个 sample；低分辨率域是 width/4 × height/4，即 P/16，而当前本地是 P/4。它的多跳查找直接按位置/方向映射取 cell，A1/lookup 也不是本地 125/27 cell ×9 bins 的重建算法。

source 的材料池、ForceOpaque 假设、精确身份及缺页语义与本地 Native graph/MASK/VT 不同；其 A0 同 UAV 原地读写也不应照搬为有竞态的 WebGPU 反馈。本地使用 immutable previous A0 是合理的确定性适配，不是错误本身。

Unity 有 Compute ray tracing backend，所以“它全靠硬件 RT、本地只能软件”也不是完整解释。必须比较选定的 Compute profile 和真实工作量。

### 3.3 GIBS 的强项和真实代价

原演讲明确包含：

- 表面持久 surfel、16×16 屏幕 tile 的最低 coverage spawn，随运动维护位置；按投影控制密度。其单骨近似不作为本地精确变形能力的替代。
- support 插入影响到的邻 cell，让查询读当前 cell 的实际 list，而不是每个 receiver 穷举大量空方向槽。复杂 geometry 的 cell 可以有更多 surfel。
- 4×4 半球局部深度均值/二阶矩，用于限制跨遮挡串光；它是近似可见性，不是绝对无漏光证明。
- 方差/新生/可见性驱动的 ray 分配，以及总 ray budget；稳态 surfel 可以进入低更新状态。
- 6×6 半球 radiance guiding 分布及显式 PDF，不只靠两个均匀半球样本与大范围平均。
- 缓存邻域 irradiance sharing。演讲的 64 sample 不共享对照本身也有 blotches，说明成熟缓存 GI 不是天然无噪声。

演讲性能在 PS5、4K 输出/1080p 屏幕 pass、硬件 RT 等条件下给出；日光示例约 7ms，多灯压力场景约 11ms 且收敛困难。不能拿其视频外观或一个 ms 数为本地软件 RT 作承诺。其 first-N/fallback、远处密度和预算都是近似，不全部照抄为“免费提速”。

### 3.4 Wicked 值得用什么，不值得盲目照搬什么

可移植候选包括 count→offset→scatter 的 surfel influence list、4×4 moments 的写入/测试、分离查询 hot data 与维护数据、独立 variance/update policy、完整 coverage/integration 管线。

但当前 pin 的“快”还包括：远处半径超线性增长、降低 re-trace 频率、coverage group 周期复用历史、输出 a-trous 去噪。这些现在可以作为明确质量档候选，不能称同质量优化。其 raytrace 的 dominant-lobe steering 配合方向 bin 加权平均，不是 pbrt 的显式 PDF 无偏积分；不能抽一个方向生成器接进本地 Monte Carlo SH 投影而不改权重。

HLSL bindless、wave、uint64 身份和宿主资源组织需适配；不得照搬其打包位宽而截本地身份，也不能省掉真实 alpha/VT 查询。R13-S 已实测否决本地合作邻域 cache，不能因为 Wicked 用了 LDS 就再次把它当确定盈利项。

### 3.5 为什么本轮不选 SHARC 或 Brixelizer 整体替换

SHARC 是 Update→Resolve→Render/Query 的路径 radiance cache。其 Render 命中缓存才终止路径，查不到应继续追踪；文档还要求在 path segment 短于 voxel 时避免过早续接。它提示我们：缓存命中是误差/尺度资格问题，不是只看 count。它也需要显存、resolve、历史和底层 path tracer；该 pin 默认 2^22 entries 约 160MiB、directional layout 约 256MiB，并有 fp16/平台要求。不能把它叫作更轻的同能力 SCGI 替换。

既有 BrixelizerGI 使用 SDF/brick cache，当前软件三角形 query 不是其同成本底层。选择它会启动另一个查询表示/能力模块，不是现在最小风险的改造主线。

## 4. 画质根因：证据、数学与尚未测量的部分

### 4.1 低样本场被重建成大尺度斑块，而不只是一层屏幕噪点

`scgi_estimator.ts::hemisphere_rays/sample_reduce/finish_cohorts` 每有效更新仅用 hemi2 的均匀半球样本投影 L1。第一命中处再估直接光与缓存续接；局部亮面/遮挡会让相邻 patch 的随机估计差别很大。

`scgi_filter.ts::spatial` 的半径为 2×cascade scale；field 重建再用 1×scale 的 support，Native 又做四 tap 与缺口恢复。这些步骤降低高频颗粒，却不会生成新的 transport 信息，容易把 patch 误差变成宽而稳定的云斑。

当前 Cornell focus 已与真实 orbit camera 分离，不能继续套用旧诊断“几乎都落 4m cascade”解释现在所有图。即便 1m support，在当前 FOV40/945px 高、距离20～40m 的示意条件下也约对应32～65个屏幕像素的半径；A1 的2m核更宽。此为投影尺度说明，不是当前每个像素实际 support 的实测分布。

### 4.2 L1 本身有可推导的方向误差，reference 还没有把这件事分出来

现有 raw SH 使用标准实球谐投影和 cosine convolution，l0 乘 π，l1 乘 2π/3。对一个单位立体角入射方向，沿原几何法线评估，令 μ=n·ω≥0：

```text
真实 cosine kernel： K(μ) = μ
当前 L1 kernel：    K1(μ) = 1/4 + μ/2
```

因此 μ=1 时是0.75而非1；μ=0.1时是0.30而非0.10；μ=0时仍有0.25。均匀半球的总量可以恰好正确，但方向集中的局部光照仍有误差。这不是新发现的漏乘 π，也不是本地独有 bug，Unity L1 同样承担此近似。

`single-bounce-reference.cpp` 明确积的是 `pi * (0.5 + z) / samples`，即相同 L1 核的高采样积分。它对“本地是否算对 L1”有价值，却不能证明完整 cosine kernel、法线细节、全场多跳准确。

L2 可以降低部分方向截断误差，但不是无条件修复：四项变九项，仍有 ringing/截断、存储/带宽/ALU ADD。偏实时档可以有意保留 L1；高质量档是否升 L2 要用同一物理 reference 裁决，而不是先把所有 ABI 翻倍。

### 4.3 support 身份安全与光照连续性不是同一回事

当前每个 cascade/空间 cell/4×4方向 bin 只有一个 slot。查询保持精确 lineage/geometry/material/deformation 等11个 lane，允许跨 meshlet/primitive 支持。这样防止借错对象/旧 revision，但同一个地址不能自然共存多个相近且不同 owner 的表面层。

`reconstruct_cascade` 每空间 cell 取九个邻方向 bin 中第一个合格代表；hard normal/plane/identity 资格变化仍可能使代表切换。径向核在半径边界连续，不能保证其他接受边界也连续。

而且这些资格没有测量同面两点之间是否隔着遮挡物。相同墙面、相同法线、相同材质仍可能处于截然不同的间接光区域。继续扩大半径只会在漏光/平滑和缺支持之间摇摆。

该事实证明当前模型存在误差机制；没有逐 support 的遮挡 ground truth，不能声称截图每个暗块都已被归因为漏光。

### 4.4 多跳缓存迭代和时间统计耦合，响应可以远慢于“138帧”

当前 continuation 读 immutable previous A0，缺支持时保留 Le/direct、发 bounce request，并返回零 continuation。这会暂时漏掉更高阶项；不应把未知当环境，也不能把这种完整发布等同全部 bounce 已知。R11 已修过隐藏 rank1 身份错配，不能再次把那个已修 bug 当新结论。

成熟段 A0 可以使用 h=0.995 的自适应 EMA。固定独立输入的半衰期约138次有效更新、95%阶跃约598次；对光照缓存反馈则更复杂。简化线性模式：

```text
E_next = h E + (1-h) (D + T E)
误差传播系数 = h + (1-h) λ(T)
```

仅示意取 λ=0.7、h=0.995，系数0.9985，半衰期约462次有效更新；这不是本场景实测特征值。A2 是输出层，不反馈 transport，这个正确边界必须保留，但它仍增加可见延迟。

所以加长历史不是解决方案；改为 bounded 更新还会把有效更新换算成更多真实时间。反过来，一次性取消所有统计也会加噪，不能作为完整方案。

### 4.5 不应重新宣称存在的旧问题

当前代码已经有独立 patch/lifetime seed、整数 Kronecker、全域打散需求、稳定代表/必要 reset、无 confidence 乘整个 transport、R12 hit-point NEE、R13 canonical AS/near-first stack、R13-S occupancy。不能把它们作为“接下来才实现”的清单。

这轮也没有发现新的已证实 CDF/PDF 漏项；物理积分、unknown/inside cohort 拒绝、缓存近似及场景缺页必须分开查，不能凭画面直接认定 NEE 算错。

## 5. 性能根因：工作没有花在同一件事上

记 H 为 half receiver 数、L 为 live patch、U 为实际更新、N 为 hemi samples、C 为 cascade 数。当前源码的未剪枝静态上界：

| 消费者 | 上界 | 当前配置代入 |
| --- | --- | ---: |
| half field 重建 | H×C×27×9 | 331,024,320 次 map 候选检查 |
| A1 | L×125×9 | L=K8192 时9,216,000 |
| continuation | U×N×C×27×9 | U=K8192 时11,943,936 |

以上不是实际执行次数或 DRAM transaction。occupied-cell mask、几何拒绝、命中 cascade、bin break 都会减少实际工作。但它解释了为何提高屏幕分辨率、非空复杂几何、严格资格会放大成本，即使三角形很少。

R13-S 已让部分阶段在冻结同输入下变快，不能忽略或撤回；其 hot96B/LDS/geometry-first 候选没有稳定净收益，也不在此报告里重新许诺。

当前 H=960×473=454080：

- anchor64H + field两角色128H =87,183,360B；仅此就约占该 SCGI runtime101,641,952B 的86%。
- directory full field 搬运约64H=29,061,120B/frame。copy 会读源写目标，不能把payload直接当实际DRAM流量。
- command 指标全帧 copy约29,069,788B、clear约32,474,180B。`ScgiRuntime.encode` 每帧清 candidate field，而无效域完整写仍是正确性责任；不能直接删 clear 留旧值。
- SCGI currentOwned104,315,472B，不含所有借用/目录/retiring/driver，不是整 Renderer 精确驻留。

Cornell 固定 batch2048 在容量 U8192/N2 下产生8个物理窗口，计划 encoded dispatch 上界279；实际 selected/ray 数须读 GPU counter，不把capacity当实际。通用默认已经是 auto batch，不能把“把全引擎改auto”当新优化。Cornell 可单独删除这个旧 override 候选，但小 batch 更省工作集，大 batch 不一定处处更快。

`all-active` 的计划更新容量等于 K，`updates128` 在此模式不是 limiter。成熟实现通常给真实 ray budget 分配工作，而不是以“所有缓存每帧都更新”作为默认实时性前提。

## 6. 推荐改造：预算化、遮挡感知的表面缓存，不再堆重建搜索

建议保留 SCGI 这一家族、现有 Native 材质/VT/完整三角形 query 和 R13 已做对的底层；重做其表面表示、预算与查询产品。**不建议这轮重写 Renderer 或另起 SDF/ReSTIR 引擎。**

### 6.1 选定的主线与复用地图

| 新责任/产物 | 首选成熟来源 | 必须保留的阶段/本地适配 |
| --- | --- | --- |
| 稳定表面代表及 coverage | GIBS Reference，Wicked update/coverage 内核候选 | 真实表面锚点、最低覆盖检测、spawn/retire/运动；本地精确身份/变形/发布语义，不能用其截位身份或近似骨骼替代 |
| influence list | Wicked update计数→gridoffsets→binning，MIT内核移植候选 | support影响的cell计数、分配、完整scatter、查询list；改WGSL/精确坐标/可分片；不搬巨大固定表或静默截tail |
| 局部遮挡 | GIBS Reference；Wicked integrate/moment_weight，MIT内核候选 | 完整4×4半球depth/depth²、初始化、有效更新、测试和reset；不是只抄Chebyshev一行 |
| transport 与 reference | 保留R12/R13，pbrt Li/SampleLd Reference | NEE、正确PDF、发光/环境归属、完整MASK/VT/unknown、确定样本身份与reduce；不恢复light-origin pool |
| ray预算与统计 | GIBS/Wicked Reference | 新生/变化/方差/访问/age、公平分配和全dirty；明确降低稳态更新是质量取舍 |
| 屏幕重建与去噪 | Wicked coverage/denoise Reference | 单次重建、遮挡/边界资格、输出层去噪；不让模糊结果进入A0反馈 |

当前仅提案，不声明已忠实移植或验证。正式实施前将选定 profile 的具体保留/改变项写入现有设计、执行和来源账本。不是“拿MIT项目名给整套本地算法背书”。

### 6.2 表面表示：空间索引用于找 surfel，不再决定唯一 owner

- 同一 cell 可以容纳多个表面代表，完整保存各自 owner/锚点/lifetime。cell不再是唯一数值身份；解决相邻层/不同实例争同一个方向槽的结构限制。
- 尺寸优先匹配投影 footprint、几何/光照不连续和世界范围。近处增加密度，远处允许明确变粗；不简单缩voxel却让远处退出覆盖。
- support 边界、局部深度/法线变化驱动分裂/补点，而不是扩大A1半径去铺平。光照梯度细化会有额外patch/ray/memory成本，需容量/收益裁决。
- 保留现有精确来源与数值版本；实际运动、材质或几何变化不凭位置相近继承旧数值。

这是表示/算法改变，需要新的数值与动态验证，不冒称R13纯等价布局优化。

### 6.3 查询组织：一次构建 influence list，三类消费者直接复用

让 surfel 在 producer 阶段向其影响的 cells 贡献索引。receiver 查询其目标 cell/层的完整list，再做几何/身份/moments资格；continuation、field、必要patch重建共享索引owner和定义清楚的不同核。

复杂 cell 不设“只处理前32/64个”的隐式截断。按创建前的真实容量上界准入；可用分片/流式完整drain。若质量档本身选择有限贡献近似，必须具名公开并测其误差，不能藏在buffer溢出中。

这不是R13-S已否决的额外hot96B副本或WG共享邻域cache。收益来自改变“每个receiver反复枚举体积邻域”的组织，但index构建有计数/scan/scatter、atomics、list bandwidth，满占用和高overlap未必盈利，必须测producer+全部consumer。

### 6.4 transport：先保证模型可解释，再选是否升级方向表示

实时主线先保留L1，避免把SH2的更高固定成本强加所有档。建立真实 cosine reference 后，高质量档再裁决L2或更完整方向表示。不能把仅比较L1的oracle继续叫物理ground truth。

保留不可变previous数值和唯一world writer；重建/去噪产品不进反馈。建议把一跳源项D与缓存高阶项B的统计/缺支持状态分开，光源阶跃不需要等待整条高阶历史一起慢变；这是本地算法提案，需同raw流与固定点reference证明，不能保证无额外偏差。必要ADD按数组角色数计算，不藏在“更紧凑”措辞中。

射线分配优先新生、真实变化、高方差/高反馈残差、久未更新；稳态降低更新和样本可以接受，但要有最大age、公平性、全dirty行为及额外开销。`confidence=count/(count+1)`不再充当误差证书。

guiding有价值但不是第一单元必选项。若后续选6×6方向guiding，须完成分布构建、PDF/Jacobian、探索概率、失效、逐样本加权及oracle；优先寻找许可允许的完整内核。现有Wicked无显式PDF的方向生成不能直接接进本地SH Monte Carlo。没有闭合前，不以“成熟GIBS有guiding”声称本地也有同收敛率。

### 6.5 局部遮挡：moments解决一种缺失信息，不承诺绝不漏光

选择成熟4×4depth moments完整profile，复用实际GI ray hit distance，不额外每pixel发一圈遮挡ray。随代表/lifetime/几何变化维护有效性，别让光照数值新了、遮挡图还是旧墙。

moments是低分辨率近似，对薄遮挡/掠射/动态边界仍可能不足。先用独立短segment真值量化false-accept/false-reject；若需要更密moments、更多surfel或局部精确ray修复，明确增加成本。不给“高confidence”或同instance当无串光证明。稀疏观测下moments初始化与尚未观测方向必须按选定profile披露，不把默认开放当已测可见。

### 6.6 屏幕产品与Native：让每份工作只付一次

- 对实时档采用更小的屏幕GI域、保留full-rate材质/法线消费；低域会损失小尺度间接光/边缘，是明确质量选择，不是提高算法精度。
- 对现有field→directory全域copy，优先研究producer直接写最终可消费的publication/ranges，或真正共享同一资源；不是仅把copy换个owner记账。必须先证明16SSBO/16sampled、segmentation、full/stripe/remap与previous seed lease都能满足。
- 维护身份用冷数据/不可变snapshot，热重建不要每tap重复恢复整份payload；不能截身份、删Visibility witness或把归属检查全取消。
- 允许适量边缘感知输出去噪，用于低采样残余，不用于填充无物理来源的黑洞或跨遮挡借光。输出filter不进入continuation，空间模糊不在history中反复卷积。
- A1/A2不能先一刀删除。将A1每patch大体积扫描与屏幕输出去噪比较，保能力闭包后裁决替代；如果删A2，要按同raw流/同响应/同误差比较，不重演R11已否决的statistics变体。

Gather 当前关闭，不解释为此图根因。新world ABI切换时其residual/source/目录/历史消费者必须一并迁移；是否继续作为显式高质量近场选项单独定价，不用它填基础cache的普遍误差。

## 7. 明确允许的质量/性能档

以下是**新架构起始实验点**，不是当前已有开关，也不是测得的最优数或速度承诺。第一基线保留当前质量，便于区分结构收益和降档收益；默认产品推荐选实时档而非all-active。

| 档 | 屏幕GI域 | 射线/更新策略 | 输出/方向 | 主要牺牲 |
| --- | --- | --- | --- | --- |
| 对照/审计 | P/4 | 当前实际U、N与时序冻结 | L1、原核先保 | 不作为默认快档；只测等价组织的净收益 |
| 推荐实时 | P/16，即宽高各1/4 | 固定总ray预算，按变化/方差/新生/age分配；1080p起试4k～8k hemisphere rays/frame | L1，短历史，少量边缘感知输出去噪；近处密度优先 | 更细间接光/边缘精度下降；部分稳定表面与高阶反弹更新更慢 |
| 高质量 | P/4 | 起试16k～32k rays，变化优先；允许更多表面代表 | 先L1；L2仅在物理误差收益证明后启用 | 更高GPU/内存成本，不能承诺实时 |

ray数是预算起点，不是少于当前所有场景：当前Cornell实际U未在本轮读回，8k可能反而更多。应先测实际rays，再定档。不能拿capacity16384除以8k当实测减半。

同时测试三条独立质量轴，避免把分辨率、样本、更新间隔一起改后无法归因：

1. 固定world/raw流，只改变屏幕域/重建/去噪，观察小特征与泄漏。
2. 固定表面表示/输出域，只改总ray分配，观察静止误差与真实时间响应。
3. 固定ray预算，只改变surfel footprint/遮挡表示，观察空间偏差。

历史上限不主动拉长。远处降更新、增大surfel、去噪都可以选，但分别报告响应秒数/丢失细节/偏差，不能称“同质量免费”。

## 8. 必要Cost Card与break-even

| 机制 | ADD / REMOVE | 上界及判断 |
| --- | --- | --- |
| influence index | ADD cell counts/offsets、索引E、count/scan/scatter/atomics；REMOVE重复邻cell/bin枚举 | 固定r=s、3Dcell保守≤27L条membership；r=2s可到125L。K8192两种list共约4.98MB仅index，不含header/sort/双角色。新surfel半径多样时按实际planner重算，不能沿用这个数作普遍上界 |
| 局部depth moments | ADD 16×2×4=128B/surfel/role，更新ALU和查询sample | K8192单角色1MiB，双角色2MiB，另算atlas浪费/metadata；若选fp16或压缩必须另验证精度 |
| D/B分开 | ADD每份RGB L1为48K，另有stats/角色；REMOVE部分耦合响应而非保证少工作 | K8192每个新增SH角色393216B，需列全角色/复制/clear |
| 屏幕P/4→P/16 | 现有192H屏幕owner理论减少约65.34MB，64H copy payload约29.06→7.28MB | 仅同ABI/忽略odd边界的比例预算；不包含新增index/moments/目录/retiring，Native全速工作和ray工作不自动变1/4 |
| field清零/搬运 | 可REMOVE64H clear或copy，但仅在完整写域/直接消费证明后 | 无效receiver也必须写完整invalid；不能只写valid然后读取stale |
| 有界ray调度 | ADD score/scan/队列/age、稀疏统计；可能REMOVE稳定patch ray | 0/50/100%dirty分别测；100%dirty会有真实积压/质量损失，不能仍承诺即刻更新 |
| 输出去噪 | ADD每pass若干samples、带宽、dispatch、可能history | 所有filter producer/consumer计入；少ray的收益要扣去此税，不能只测ray kernel |

索引优化的比较式应是 `index build + 各consumer的新查询成本 < 原查询成本`，分别测0/50/100%有效cell、低/高overlap与全部dirty。复杂cell的查询worst仍可到L，表面缓存不可能在任意几何下保证常数时间。

软件query仍可能是复杂场景的主税。R13已做canonical AS/near-first/窗口压紧，不重新推倒；ray排序/更大batch仅在同一ray集合冻结重放、计sort/clear/parameter/消费者后批准。没有硬件RT入口时也不能用GIBS/RTX的吞吐率作保证。

目标应写成“选定设备/分辨率/场景下GI总增量和质量的Pareto前沿”，不是此时保证RTX2060S的SCGI必达某ms或GTX1650Ti4GB能跑复杂全效果。

## 9. 实施边界与验收：先证明选择，再一次切完整owner

本节是建议顺序，尚未授权编码。各阶段不为中间patch反复跑全Renderer；在完整单元边界集中验证。

1. **真值/可观测性单元。** 补独立真实cosine单跳/多跳path reference、固定世界点、单独L1投影真值；修coarse整命令计时而非简单继续加scope。记录实际U/rays、有效cohort/unknown、continuation缺失、support分布、分阶段残差/age、按owner内存。不把Present漏测继续当完整GPU frame。
2. **冻结输入的候选裁决。** 在诊断宿主构建完整influence list/遮挡产品并重放producer→三个consumer；固定raw流比较表示/重建误差，独立测预算与去噪档。没有净益或误差失控就拒绝该候选，不能只因理论复杂度更低上线。
3. **表面cache闭包切换。** 新surfel/索引/遮挡/预算/数值/seed/eviction、Estimator、Filter、Native、Gather、observer Views、目录全部接通；新闭包验证后原子切ownership并删除旧单槽map/重复扫描/旧ABI依赖，不保留production A/B桥。
4. **屏幕产品/执行闭包。** 实时/高质量档、direct-consume、完整invalid写域、少量输出去噪一起完成。只保必要历史；提交/中止/重试、fence退休、resize、device loss、多View唯一writer不退化。
5. **实际场景集中定档。** Cornell保持原灯/几何/曝光，检查同面暗斑、薄遮挡、红绿串色、运动/停止与光源阶跃；Dungeon先修好资产加载，固定启用GI的实际URL，再跑原场景；Sponza/VT/MASK/Gather等组合不缩scene。只对实际完成窗口报告P50/P95/最坏/峰值，保长尾、热状态与缺页阶段。

quality验收至少包括：相同物理点的绝对/相对误差、空间边界/漏光、静止方差、移动停止后的误差随真实时间、亮灭/遮挡变化的响应、输出滤波前后误差。coverage只负责有没有产品，不能再充当主画质指标。

容量/生命周期验收包括完整geometry/material工作、超预算拒绝或显式质量档行为、最大cell完整tail、odd/分片、full/stripe/remap、旧新snapshot、publication atomicity、abort/retry、device loss、multiView及retiring峰。不得用同帧GPU→CPU→GPU控制或额外production submit实现预算。

## 10. 最后判断

这轮不应再沿“所有patch都更新 + 多扫一圈neighbor + 再等历史”的方向继续加补丁。

更合理的产品路线是：**先把空间表示/查询与误差目标对齐，再采用显式预算和质量档；通过更低屏幕域、适当少射线/分级更新及有限输出去噪，接受可解释的质量损失。** 这些取舍不是耻于承认的作弊，而是成熟实时GI的组成部分；错误在于把取舍隐藏起来，或用它们掩盖重复工作、错误归属和未经验证的物理近似。

当前可确定的是结构失配与验证缺口，不能确定新架构会免费更快、更准，也不能从截图单独证明一个具体transport实现bug。本方案保留有证据的底层，重构最不匹配的表面cache/查询/预算/产品闭包；先用真值和冻结成本选定profile，再实施，不再以一串局部测试通过宣布最终画质已闭合。
