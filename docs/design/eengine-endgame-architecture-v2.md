---
id: design/eengine-endgame-architecture-v2
state: current
verifies:
  files:
    - docs/PRODUCT.md
    - docs/WEBGPU.md
    - docs/architecture/native-shading.md
    - docs/performance/README.md
    - docs/design/eengine-endgame-refactoring-plan-v2.md
    - docs/design/eengine-lighting-shading-architecture-2026-12.md
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/render/RenderTargets.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/RendererConfig.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/passes/fsr3/Fsr3LumaInstabilityPass.ts
    - engine/src/render/passes/fsr3/Fsr3PrepareReactivityPass.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - engine/src/devtools/CaptureTaps.ts
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/NativeScopeCatalog.ts
    - engine/tests/oracle/lib/tsr-slanted-edge-metrics.mjs
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs
    - engine/tests/contract/tsr-v2-multiscale-oracle.test.mjs
    - tools/gpu-oracle/registry.mjs
    - tools/diagnostics/component-ledger.py
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/video-metrics.py
    - tools/diagnostics/dynamic-t1.mjs
    - tools/audit/shader-isa-audit.mjs
  symbols:
    - engine/src/render/gi/GiSceneLease.ts#GiSceneGeneration
    - engine/src/render/gi/GiDynamicClassifier.ts#giPackDirtyBoxes
    - engine/src/render/gi/GlobalIlluminationSettings.ts#giEffectiveSssrSettings
    - engine/src/render/RenderTargets.ts#setDepthHistoryEnabled
    - engine/src/gpu/FinalPixelAbi.ts#temporal_reproject_pixel
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_PREPARE_WGSL
    - engine/src/render/temporal/NativeTaaRuntime.ts#NATIVE_TSR_ACCUMULATE_WGSL
    - engine/src/render/passes/fsr3/Fsr3LumaInstabilityPass.ts#compute_instability
    - engine/src/render/passes/fsr3/Fsr3PrepareReactivityPass.ts#thin_feature_confidence
    - tools/diagnostics/detectors/temporal.mjs#measureSlantedEdgeIso12233
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrBaselineMatrixGpuOracle
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs#runFinalPixelTsrParityMatrixGpuOracle
    - engine/src/shaders/gi/gi_scene_query.ts#gi_query_top
    - engine/src/shaders/view_geometry_route.ts#finalize_hw_cull_bins
---

# EEngine 终局架构 V2 · 七个跨系统合同与重构设计

**本轮全引擎重构从本文开始。** C1–C7 定义跨系统合同和选型边界。[重构计划 V2](eengine-endgame-refactoring-plan-v2.md)维护当前状态、A–J 执行顺序、施工卡与退出条件。候选算法、性能收益、跨设备资格、Cycles 一致性和目视结论均须以实际证据判定。

接手先查[计划 V2 §1 当前状态](eengine-endgame-refactoring-plan-v2.md#1-当前状态与执行顺序)。[C7 的测量闭环](#91-第一项可实施设计测量闭环)由 A 建立，R0 负责校准独立参考、观看条件、快检和计时。每个生产模块按相同输入分别证明画质和硬件成本。

## 1. 决策与目标

优先修复三类会污染后续选型的错误。第一类使测量看错信号，例如动态速度解码和反射计时归属。第二类改变可见集合，例如局部光列表错址、哈希删除断链、几何切片截断。第三类改变积分结果，例如采样域截尾、缺失方向重归一化、主次命中使用不同材质。修复后重新建立生产基线，再比较表示和执行策略。

| 决策层 | V2 推荐 | 改变选择的证据 |
|---|---|---|
| 产品语义 | 单一可见身份、材质语义、物理单位、事件版本、资源寿命与证据链。每个效果持有自己的统计状态 | 新需求改变支持域、外部 ABI 或 Native Shading 不变量时重审 |
| 几何 | 保留混合光栅。屏幕追踪、近场可验证的几何查询、远场稀疏表示按射线需要协作 | 同域比较二叉、BVH4、簇级 CWBVH8、逐实例 Mesh SDF。按射线类别分别选型 |
| 着色 | 先沿用 2B++，按真实消费者缩小产品。薄表面产品和稀疏扩展与全 Compute 直出竞争 | 含几何恢复、VT、全部消费者、PSO 与长尾的整帧对照 |
| 光传输 | 共用查询、命中求值、环境和光源数据。漫射、底层镜面、清漆、透射各有目标积分和历史 | 对每个 lobe 验证偏差、方差、覆盖、方向分辨率和事件响应 |
| 阴影 | 保留稳定太阳 VSM 与少光确定性路径。局部光按接收域比较枚举、RIS、重用和精确可见性 | 被遮强光、窄缝面光、百灯运动下同一真值与成本前沿 |
| 工作集 | 在大分配之前按设备、世界、视图和在途事务联合准入。优先去重、复用和回收无用页 | 完整分配时间线、物理驻留或迁移证据、峰值与 P99/Max |

硬目标沿用[产品合同](../PRODUCT.md)和[统一账本 P1–P5](../performance/README.md)。静态及 60 FPS 动态序列以独立 Cycles 对照，同帧响应光影变化，覆盖 11+ 光传输子项、五类材质与 14 项现象。60 FPS 描述视频采样时钟，性能用硬件 Roofline 与全生命周期证据判定。两档设备在各自准入的工作集内执行相同画质合同。现有工具和证据缺口见[验证入口](../VALIDATION.md)。

**证据口径。** 本文的“事实”来自可定位的生产分支，“推导”附触发条件与公式，“候选”需要实验，“待验证”涵盖缺失的真机、反例、参考精度或用户确认。观察到可达的错误分支，只能确定该输入的行为，无法直接估算具体场景的帧时、FLIP 或亮度损失。文中数值预算算例用于淘汰自相矛盾的方案。

### 1.1 基线与来源分歧

读码基线为 `1d9f44da` 加在途 M4，后者已保存于 `018eff6b`。`a774b091` 后增加了 `a3cfe994` 的自动 Roofline，M8 已包含流送和方向光页预算改动。复现须记录工作树内容指纹及实际生成的 WGSL。下文 `render/`、`gpu/`、`shaders/` 等简写相对 `engine/src/`，行号用于定位该快照，符号及调用点优先。

| 研究输入 | 采用 | V2 修订 |
|---|---|---|
| [终局总审](../research/2026-12-12-endgame-architecture-review.md) | 分层查询、植被跨路径一致、独立验证、资源反压 | 生产查询 `wide=false`，大 TLAS 已有多 dispatch。直出 HDR 须补齐 RT1/2/3 消费者。固定 EMA 推导不能代替真实响应 |
| [Carbon](../research/carbon.md) | 双瓣、方向性树冠、材质分层、湿润与积雪、非线性偏差 | 校正节点位宽、阴影吞吐、生产超分和雾前捕获。Q12、H31 的根因贡献待证 |
| [GPT6A](../research/gpt6a.md) | 哈希删除、UNKNOWN、权重截断、关闭态与流送 | 撤回 68 bit 装入 8 B 的布局及固定显存切分。未建模 Scope 与未归属时间分开；ContactAO 是 Cycles 独立 AOV |
| [交叉审查](../research/gpt6av2.md) | 追踪跨模块错址、GI 失效覆盖、精确查询容量和计时归属 | M8 已进入当前主树。以实际 shader 和发布代际复核触发条件，影响量待测 |
| [诊断专题](../research/2026-12-12-diagnostics-truth-and-roofline.md) | 速度、T2、完整性、参考校准和局部误差 | 自动账本已存在，需校正工作量与计时映射 |
| [超分专题](../research/2026-12-12-temporal-upscaling.md) | 3-Pass 有状态 Native TSR v2、仓内/MIT 机制优先移植与四级时域真值 | 核实生产超分为 2-Pass `NativeTaaRuntime`（非 14-Pass `Fsr3UpscalerRuntime`）；补齐 R9–R11 与 Q12 源码根因，否决动态分辨率、雾后 `RT0` 反照率解调及无 Tensor Core 的重型 UNet/MLP |
| [天气专题](../research/2026-12-12-weather-and-environment.md) | 固定密度场的光传输对照、环境共源、天气空间场 | 屏幕命中可以继承主表面云影。世界命中、逃逸和任意介质段仍需补齐 |

## 2. 一帧的数据流与所有权

```mermaid
flowchart TD
    admission[设备能力与工作集准入] --> publish[资产页、实例、材质、灯光和环境版本发布]
    publish --> domain[世界查询域与动态变化集]
    domain --> visibility[VG 选择、HZB 恢复、混合光栅]
    domain --> world[世界几何索引、距离场与缓存失效]
    visibility --> surface[唯一 winner 与所需表面产品]
    surface --> shadow[接收需求、VSM 页发布与光源列表]
    surface --> rays[按效果生成带概率的射线]
    previous[上一提交的雾前表面辐亮度及版本] --> rays
    world --> hit[分层查询与命中着色]
    rays --> hit
    shadow --> hit
    hit --> indirect[逐瓣积分、缓存更新与重建]
    shadow --> direct[直接光与可见性]
    surface --> direct
    direct --> hdr[线性雾前表面 HDR]
    indirect --> hdr
    hdr --> capture[下一次提交可见的表面历史]
    hdr --> media[介质段、透明与背景合成]
    media --> tsr[Native TAA 或 Native TSR]
    tsr --> present[独立透明、后处理与显示]
```

图表示逻辑依赖。提交沿 `GPUCommandContext` 的主帧路径。FrameGraph 编排依赖、读写版本、裁剪、寿命与编码；世界更新每个提交序列至多一次，视图局部产品按 View 生成。生产者写入完成后才对下游发布。GPU 分类、扫描、压实和 indirect 派发在同一逻辑队列内完成。延迟回读只服务后续流送和诊断。跨 workgroup 的生产消费用有序 dispatch，不能靠组内 barrier 或自旋建立全局完成语义。

| 产品与频率 | 写入方 | 直接使用方与寿命 |
|---|---|---|
| 几何、材质、页表、实例代际，随发布变化 | Cooker、`ScenePublication`、`GpuModelResidency`、`GpuNativeMaterialScene` | View、Shadow、GI 查询租约、VT 和历史身份。替换后保留到最后 reader fence |
| 世界变化集、查询域、光源及环境版本，每 World/serial | `GpuScene`、`GiSceneLease`、灯光和天气 owner | SDF、精确查询、VSM、GI 缓存、体积和历史拒绝。多 View 先汇总需求并标记每个域的覆盖 |
| Winner、深度、法线与响应，每 View/内部像素 | `ViewGeometryExecution`、`NativeSurface` | AO、GI、SSSR、直接光、时域、VT、调试。只为有消费者的产品分配 |
| 查询请求、区间结果、命中属性，每活跃工作项 | 请求归效果，查询归几何，命中求值归材质 | 阴影、间接漫射、镜面、透明、介质。最后消费者后复用 scratch，跨帧存稳定身份 |
| 雾前 HDR、逐瓣统计、光学段与显示历史 | 光照合成、各效果、环境合成、`NativeTaaRuntime` | `PrevLitHistory`、透明、重建、Present、显式 Capture。读旧写新，成功提交才推进历史 |

**事务规则。** CPU 为本次发布准备候选版本并预留同时存活的空间。编码前核对 device epoch、World/View、资源世代、写域和能力键。提交中止恢复旧版本、ping 索引和本次消费的脏集合；提交成功后登记读写 fence。设备丢失使本代 handle、异步 PSO、map、IO 回调和计时证据失效。异步结果携带发起时的版本和租约，迟到结果只退休自己的资源。跨帧需保留信息的效果按事件决定拒绝范围，禁止用清空整个世界掩盖局部缺陷。详见[Native Shading](../architecture/native-shading.md)与[运行时领域](../domains/frame-runtime.md)。

## 3. C1 · 可见性、几何身份与查询覆盖

### 3.1 唯一 winner 和表面产品

**事实。** `gpu/ViewGeometryAbi.ts:178` 把 32 bit instance、24 bit descriptor、7 bit primitive 和 1 bit MRT 路由写进 `rg32uint`。`shaders/native/native_packet_visibility.ts:416` 在 indexed MRT 的 depth-id 路径用 primitive 0 占位，后续通过再光栅取属性。`shaders/view_geometry_route.ts:149` 排除 MASK、hashed、wind 的普通微三角路线。`gpu/ResidentClusterAbi.ts:27` 的默认 extent 为 16 px。`native_execution_bins.ts:325` 已对 uniform tile 保持 8×8 局部性，混合瓦片另行紧凑。重写分桶先看混合瓦片占比、quad 活跃率、材质求值次数和实际 VT 页集。

**正确性边界。** `render/ViewGeometryExecution.ts:1232` 给索引三角形容量设置上限。`view_geometry_route.ts:461` 依据原始三角形按 bin 比例切片，`:832` 和 `:859` 分别裁写入和最终 draw 数。若 A/B 原始各 100、总容量 100、实际存活 80/20，比例切片 50/50 会遗漏 A 的 30 个，即使总存活量恰好可容纳。生产触发频率待测。

**目标。** 用每个 bin 的实际存活数扫描分段，或者对原始上界可证的簇批次分波，复用有限索引池。每波贡献进入同一深度与 winner 域，跨波深度相等时按稳定身份定胜，结果和单波参考一致。对上界未知的请求保留完整的 eligible 绘制路线，按批次预编码 indirect，或发布前拒绝该工作集。记录候选、剔除、存活、写入、再调度和未解析计数。MASK 先判 coverage，HW 等深着色还要验证共面不同材质和已 discard 的三角形不会覆盖另一 winner。主视、当前 HZB 重查、SW 合并、阴影、VT feedback、速度和拾取全部使用同代映射。

| 方案 | 写域和直接消费者 | 放弃条件 |
|---|---|---|
| 2B++ 基线 | 大三角 HW 固定插值，微三角 Compute，RT0/1/2 共 16 B/px，扩展 RT3 另 16 B/px | 修复完整性后仍有可归因的额外流量且竞争者整链净胜 |
| 推荐先验证薄表面产品 | 由 AO/GI/SSSR 的法线、深度、F0、roughness、coat 需求反推默认产品。扩展 tile 前缀、容量和无效标志与像素同代发布 | 稀疏扫描、随机访存、全屏预留或额外 PSO 抵消收益 |
| 全 Compute 直出候选 | 恢复 indexed primitive 映射，按图传播解析梯度。计入光照前按需取法线等先决产品、重新求值、VT/AA、扩展、最终 HDR 和全部调度 | 任一真实消费者信息丢失、梯度错误、溢出、spill、编译或整体成本退化 |

解析属性采用透视校正。令屏幕仿射重心为 `λᵢ`，`A=Σ λᵢ uᵢ/wᵢ`、`B=Σ λᵢ/wᵢ`，则 `u=A/B`，`∂u=(∂A·B−A·∂B)/B²`。近裁剪、退化三角形、UV wrap、非线性嵌套坐标按同一图求导或保留现役 C/X/Y 连续求值。Compact list 相邻 lane 并无屏幕相邻保证。硬件等深绘制继续采用独立 VT 反馈，避免在依赖 Early-Z 的 fragment 写 UAV。历史纯 MaterialDepth 否决条件见[主链账本](../performance/main-chain.md)。

### 3.2 从世界实例域到查询域

`render/gi/GiSceneLease.ts:279` 先建 `GeometryQueryInstanceSnapshot`。`gpu/GeometryQueryInstanceSnapshot.ts:44` 使用完整实例域；记录与 lineage 为 176+16 B，`gpu/GeometryQueryTransforms.ts:86` 再分配 128+32 B。若 200 万个实例都进入这条路径，四项请求合计 `352×2,000,000 / 2²⁰ = 671.39 MiB`，且第一个 176 B 数组就可能超过单绑定限制。这是准入压力推导，实际分配可能更早被拒绝。

推荐在大快照之前利用世界分组、空间分片和变化集选择域。每个域含相机附近、屏外镜面路径、阴影有限光段、运动包围盒和多视图需求，复用现有 `GpuScene.instanceGroups` 和几何租约。先以 CPU 已发布的空间元数据保守准入块，再由 GPU 压实块内实例，尺寸按块上界和 device limits 决定。完整身份由域表映射回实例 slot、lifetime、product slot/generation、descriptor、局部三角、材质 revision、姿态 serial。共享资产的 BLAS 复用，刚体更新 TLAS，WPO 需保守扫掠界及命中时的同版本位移。仅按视锥筛选会漏掉屏外投射体。

在 `GiWorldSdf.ts:466` 发生超限时累计 `instanceOverflowGenerations`，而 `GiRenderer.ts:366` 以累计值为零判就绪。将累计诊断值与当前代状态分开。新代通过快照、查询、距离目录、覆盖和消费者验证后可恢复；超限代不能借旧代伪造有效命中。`GiWorldSdf.ts:479` 的数组下标配对改为带身份的 `(product, lease, generation, assetRange)`。异步目录完成时重新匹配 serial、内容修订和有效域；同长度产品重排、取消、旧请求迟到均须覆盖。多个 View 改变提交顺序时，域外结果显式未解析。

### 3.3 分层射线查询

**现役对照。** `GiSceneLease.ts:492` 选择 `cacheTriangles=true, wide=false`。`GiSceneQuery.ts:250` 按剩余预算决定是否缓存 48 B/tri，现有未缓存路线可原地解码。小 TLAS 与大规模 Morton + radix + 分层 refit 已共存。`GiExactTrace.ts:92` 最多再发一轮 MASK continuation。`GiSurfaceCache.ts:957` 的消费者是 cell birth，常规移动与静止排空容量分别 512 和 2048，实际工作由 GPU 计数决定。精确命中指对当前租约选定的 cut 求交，比较 Cycles 时还需记录其相对原始几何的误差。

**查询协议草案。** 近场先比较现役二叉、已有 BVH4、资产 mip0 与按簇构建的 CWBVH8。下表用于估算实验成本。远期二进制 ABI 在对应选择成立后冻结。

| 数据 | 最小语义与实验布局 | 失效规则 |
|---|---|---|
| 请求 | 32 B 候选，`origin.xyz + tMin`、`direction.xyz + tMax`，全 f32。方向归一，距离单位米。另存 16 B sidecar 的 request ID、域索引、消费者/瓣/标志、锥足迹索引 | 负区间、非有限、零向量、跨代索引单列。PDF、throughput 与介质状态由消费者按 ID 持有 |
| 命中 | 32 B 候选，八个 32 bit 槽为状态及原因、距离、实例引用、簇引用、primitive 与朝向、两个 f32 重心、属性或代理引用。批头持有不可变域表和版本 | 引用跨帧保存前展开稳定身份，缺材质/几何用原因码，合法黑色、零透射均可有效 |
| 区间 | `HIT`、`CLEAR_TO_END`、`ESCAPE`、`UNKNOWN`，另记已覆盖到的 `t`、表示类别与误差界 | 只在覆盖整个有限段时返回 clear；无限射线须穿过已声明的世界边界才能接环境。缺页、栈满、步数耗尽和域外分别计数 |

1. 屏幕层用当前 HZB、深度和几何身份验证前表面。屏幕掠射、离屏、背面、遮挡后方或深度不确定处，由下一层从最早未证明的区间继续。Hi-Z miss 无法证明这段世界几何为空。
2. 对同一区间合并静态和动态候选，取最小有效 `t`。若未知区间起点早于命中，优先解析未知。刚体 OBB 逆变换后保持相同世界 `t` 参数，或归一化后显式换算。非均匀缩放用保守距离界，法线用逆转置，镜像修正朝向。薄件、近镜和叶片以精确三角作为对照。MASK 继续排除被拒绝 primitive，直到首次有效命中、段末或明确耗尽。
3. World SDF 只在有覆盖证明的区域承担空域跳步。`shaders/gi/gi_world_sdf.ts:294` 用最大轴剔小物，单砖按包围盒面积留 256 项，访问超过 32768 会退出，缺 mip 也会跳过。`:520` 的 EMPTY 判据不能表达全部遗漏。建议增加覆盖标志与原因位，区分已证空、可采样、近似、未解析。相对当前两级 `23³` 页表，即使每页额外 4 B 也仅约 95 KiB。动态排除几何交给独立查询域，缺失部分由精确或保守代理补齐。
4. 区分抵达有限光源、离开 SDF 窗口和抵达天空。`gi_world_trace.ts:292`、`:356` 与 `gi_surface_cache.ts` 的 `lightClear` 当前需要联合解释。日光、局部光、漫射、反射各自登记 UNKNOWN 去向及本帧替代误差，禁止从剩余样本无条件推断未解析方向。

**栈与绑定。** `gi_scene_query.ts:523` 的四个工作组数组每 lane 共 `(32+32+16+16)×4=384 B`。深度 16 且双子都相交，DFS 同时待处理至多需要 17 项，`:902` 两次压栈缺少顶层容量判断。增至 17 项或改为当前节点寄存器加待处理栈，仍需越界保护。前者每 lane 392 B，WG32 为 12,544 B，WG64 为 25,088 B。先验证 WG32 与现役，WG64 需协商限制或重做压缩栈。当前查询最少 `10 + bankCount` 个 storage，缓存再加 1；四 bank 时已占 14/15 个。候选 sidecar 先合入已规划的结构化范围或拆分求值阶段。检查每个实际入口的资源上限和 indirect 参数生成端的工作组除数。

**CWBVH8 试验。** 80 B 节点可按 16 B 原点/指数及 mask、8 B 基址、8 B 子节点元数据、48 B 六组八个量化端点组织。边界向外取整，量化退化轴、叶子计数、溢出引用、共边 watertight 和实例变换对照 T0。附加透明掩码另计。80 B 连续节点可能跨 cache line。论文式 12×8 B 栈在 WG32 为 3072 B，缩成 32 bit entry 必须证明地址、子掩码和恢复信息可逆。只有覆盖和整链成本均成立后才讨论 OEG 新段、版本、hash、Range 目录、Native/WASM cooker 一致性及旧包重新烹饪策略。

### 3.4 植被作为完整几何负载

`engine/tools/asset-core/src/geometry/MeshSdfMask.cpp:62` 在成功裁切后设置 `maskCoverage`，`GiAssetDistance.ts:113` 和 `:347` 会跳过该标志。逐实例 mip0 路线先核对有效资产和覆盖元数据。开关植被前分别统计 cooked、可用、驻留和实际命中的集合。复用[远景覆盖研究](../workstreams/geometry-lod-coverage.md)的几何/UV 塌缩反例。

近景用同一 alpha 图、阈值、采样足迹与姿态。微掩码可证明全透或全挡的子域走快速判断，混合子域仍评估原图。中景比较投影覆盖、深度分布和双向透射；同时保留 mip0 几何和 mip0 alpha 两个独立对照。远景比较现役八面体 impostor 与方向性冠层代理，按单位投影面积核对反射、透射、吸收和阴影。三轴消光只覆盖对角张量，加入倾斜枝叶测试后决定是否需要完整 SGGX 张量。过渡按互斥概率选择表示或显式归一，避免同株在 VSM 和冠层两次消光。风场相位、位移界、上一姿态和冻结距离共同发布给主视、阴影、查询和速度写者。

## 4. C2 · 主表面与二次命中的材质语义

**单一来源。** `AppearanceGraphCompiler` 生成有类型的 native 程序，按 coverage、主表面、命中、阴影与透明消费者选择必要根。材质实例常量、纹理层、页表与程序拓扑分离。复用求值语义，允许按输入可用性生成不同入口。每种降维表示显式记录可表达的材质族和误差，缺必要输入时报告原因。保留现有 CSE/DCE、纹理解码、法线空间、双面和 UV 变换规则。

| 问题 | 现役事实 | 目标与最小核验 |
|---|---|---|
| 介电与金属 | `native_packet_visibility.ts:965` 使用 IOR、specular weight/color；`GiHitMaterial.ts:22` 的根缺 IOR，`gi_hit_material.ts:87` 把基础 F0 下限设为 0.04 | 使用相对 IOR 的 `F0=((η₂−η₁)/(η₂+η₁))²`。空气到水约 0.0204。对同一入射与观察方向比较主、次命中；导体 F82 或复 IOR 仅对参数定义相符的参考启用 |
| 多散射 | `lighting_brdf.ts:113` 已有拟合补偿，`opaque_deferred_lighting.ts:4193` 有太阳 DFG，IBL 也用 DFG。`gi_surface_cache.ts` 对 F0 再量化成 RGB565 | 统一粗糙度、Fresnel、几何项与分层能量定义。对点光、球光、LTC、IBL 和命中积分做方向反照率表，避免重复补偿。白炉只对无吸收守恒材料要求出射等于入射 |
| 镜面下界 | `native_surface_weather.ts:408` 可写 0.024，`deferred_surface_read.ts:135` 最低解码 0.04，部分直光还取 `max(r²,0.002)` | 对照独立像素足迹、光源角半径和法线方差，分别测积分能量、峰值、半高宽。极限镜面可用 delta 分支。同步修改 LUT、采样、评估和量化才有意义 |
| 分层与薄壁 | 当前清漆命中压成 `f0Eff/rEff`，植被有 wrap、冠层 AO 和经验透射 | 分开 coat、base、sheen、各向异性切线和薄壁正反两面。层内闭合 `R+T+A=1`，下层含入出透射和相对 IOR。对照 Cycles 实际节点和参数，OpenPBR 扩展逐族验证 |
| 透明 | `material/CanonicalMaterial.ts:238` 对正 transmission 要求独立 provider。现役覆盖透明与物理透射语义不同 | 从 glTF 导入、Cook、Native 绑定、透射求值到 T1 节点、介质与显示完整接通。薄片无内部光程，实体按实际出入面计算，见 C3 |

**命中队列。** `GiSceneMaterials.ts:107` 对第 129 条新路由跳过，`gi_scene_material.ts:41` 的 0 路由提前结束，未写材质会在 birth resolve 进入 VOID。当前 `R×C×4` 的 ID 区在 `128×16384` 为 8 MiB，若盲扩至 131072 条会达 64 MiB，超过 `GiRenderer.ts` 的 10 MiB 材质预算。目标对 coverage 和 shading 两相分别做分类计数 → exclusive scan → 按 route 起点 scatter → indirect 求值。相间复用同一 scratch，存一个命中 ID 只需 `4C`，另计路由目录、计数、游标、参数、常量和材质 slot 映射。每相要求 `输入 = 有效路由 + 合法跳过 + 未解析`，路由引用按完整 binding set 和 revision 分组，超容量分批或明确拒绝。GPU 产生有效工作量，Host 只按已发布 route 编码。先补对照再切换所有 birth、MASK continuation 与未来镜面消费者。

## 5. C3 · 光传输与环境

### 5.1 单位、路径和贡献归属

世界长度统一换算米，方向单位化。光源亮度、光强、辐照度 `E` 和辐亮度 `L` 分字段记录单位与光度转换，核对导入、CPU 上传、WGSL 与 Cycles 的转换因子。内部预曝光 HDR 保留原色域和当帧倍率 `P`。历史从旧预曝光换到当前域乘 `Pcur/Pprev`，已经去曝光的世界量只乘一次 `Pcur`。物理对账用去曝光、同原色与白点的线性 RGB，另报 Rec.709 Y。不能用逐图自动曝光抵消能量差。

接收面按首个散射瓣归属，再按光源或后续事件分类。建议最小互斥子项为自发光、太阳漫射/镜面、局部漫射/镜面、环境直达漫射/镜面、表面反弹漫射/镜面、直接/间接透射，共 11 项。对可见背景、各段体积入散射、介质发射和非物理填充另设账户。清漆计入镜面且保留子标签。经采样直接到达发光几何的贡献按既定路径分类，NEE 与 BSDF 双策略以 MIS 合并。若 Cycles 独立灯光重渲染残差混入发光网格或体积，标为未分离，先补灯组或路径标签。

表面输出与应用介质后的结果分别闭合。`diffInd` 拆成入射估计、材质响应和组合乘数，`specInd` 拆成方向入射、采样权重、分层与合成。环境只在该路径已证逃逸时计入，GI 有效时屏幕/世界/IBL 的替换项只能贡献一次。置信度预乘颜色必须成对使用，定义 `L = Lpremul + (1−c)Lbase`，其中 `Lpremul=cLhit`。颜色与置信度分别裁剪后还要检查其比例。权重和为一只说明没有重复加权。

### 5.2 天气、雾和折射

`FrameProgramLowering.ts:2542` 捕获雾前 `nativeHdr`，`:2794` 进入环境合成，`:2906` 重建。屏幕命中能间接继承云影，`gi_world_environment.ts:37` 的物理逃逸只读天空 LUT；`RendererCore.ts:5145` 的地面太阳函数未传入运行时 optical profile。`volumetric_fog.ts:251` 与 `:603` 的局部光注入缺独立遮挡查询。`EnvironmentResolvePass.ts:644` 在光束启用时额外加色，需要分离其与 Froxel 的太阳贡献。

目标环境产品按版本提供 `太阳入射(x)`、`天空辐亮度(x,ω)`、`介质段(a,b)=(T,S)`。太阳包含当前光学参数和位置相关云透射，几何可见性在可见性层应用一次。天空包含云体、气溶胶和约定的太阳盘拆分。表面、GI cache、反射、透明、雾、降水和 IBL 共用光源参数和版本，表面使用 BSDF，介质使用相函数与散射系数。局部光在 Froxel 内按体元积分近似，有限光段遮挡需与几何域一致。天空可见度与间接入射场共同决定室内雾。

令 `T_AB` 为从 B 传到 A 的 RGB 透射率，`S_AB` 为此段朝 A 的入散射与发射。分段恒等式为 `T_AC=T_AB·T_BC`，`S_AC=S_AB+T_AB·S_BC`。均匀介质用 `T=exp(−σt d)` 和 `S=j(1−T)/σt`，`σt→0` 时取 `jd`。折射和反射须查询接收面 R 到命中 H 的光段。`sssr_intersect.ts` 以命中 UV 查相机 Froxel 前缀，只适用于相同路径的特殊情形。测试固定 R、H、密度场，仅移动相机，隔离 `R→H` 的方向与距离误差。对照世界介质采样与视锥内可复用前缀，处理视锥外区间和云雾交界。

实体透射按正反面与介质栈求相对 IOR、Snell 折射、TIR 和实际出口，吸收用 `exp(−σa d)`，正确处理辐亮度传输的折射率与采样 Jacobian。背面深度只作单层候选，弯曲、多层、嵌套和屏外出口必须给出可验证解或未解析。OIT 覆盖、实体透射、Separate Translucency 有互斥归属。重建前后各保留诊断落点，防止玻璃同时计在背景和表面。透明关闭时去掉特有的出口、介质和历史资源。

天气状态先以可复现的暴露、湿润、孔隙、积水、积雪和时间版本喂给主次命中。`native_surface_weather.ts:488`、`:498`、`:528` 将太阳及视向写进漫反射或法线，目标把这些响应迁移到方向性求值。世界位置的本征参数保持视角独立。以同一密度场做 T0 均匀介质、T1 异质场和分段闭合；云形与降雨形态另用统计对照。世界天气场与预计算云光照体积只在误差与驻留证据成立后准入。

## 6. C4 · 估计器与共享间接光

### 6.1 局部光集合与可见性

`FrameProgramLowering.ts:2141` 传入全局 active local IDs 数。`OpaqueDeferredLightingPass.ts:1950` 在时域输入可用时，≤8 走 Direct，9–16 依有效局部阴影走 B 或 A，>16 走 B。`RendererCore.ts:5674` 的 DIRECT/SPARSE 工作生成模式是另一层选择。矩形灯中单面受支持者用单面投影近似。Local VSM 受 64 灯与 128 face 双限，纯点灯至多容纳 21 个完整六面光。没有描述符与已证明空页要分别计数。

**地址不变量。** `LocalLightWorkGenerator.ts:497` 以 payload word 为单位发布 `all=0, global=N, indices=2N`。`local_light_work.ts:435` 写 `indices+range.offset+cursor`，lookup 保存相对 offset。`opaque_deferred_lighting.ts:544` 与 `volumetric_fog.ts:603` 加上基址，而 Mode B 的 `:1770`、`:2206` 直接读 `r.offset+ci`。N=65、无 global、首个非空簇仅含发布列表第 52 项时，应查 `ids[130]`，当前两处可能取 `ids[0]`。统一基址函数与类型，按 tile 先求合法跨切片并集，再用真实像素目标函数。验证 Direct、Mode A/B、透明和雾的物理接收域差异，比较同一接收点的集合。

**概率不变量。** 在 tile 不能完整枚举且 `k_pix>16` 的 32 层路径，`:1865` 使用固定 `K/32`。K=65 时 31 层宽 2，末层宽 3；假定独立均匀层内抽样且忽略后续 cap/reuse，单个贡献的期望倍率分别为 `65/64`、`65/96`。当 K<32 仍走此分支时还可能重复。候选实现用 `S=min(K,32)`，半开分层 `[floor(sK/S),floor((s+1)K/S))`。每层取一项 `i`，宽 `n_s`，以 `n_s·p̂_i` 做 reservoir 选择，最终乘 `Σ(n_s·p̂_i)/p̂_selected`。这是一次完整分层估计，复用时明确 M 代表的有效估计批数。若抽样器离散映射产生非均匀概率，使用实际概率。目标函数必须覆盖所有非零瓣，处理零目标、极端 HDR、单位转换和概率精度。分别消融 `K×2.5` 权重截断、历史可见性与邻居重评估，不能一次叠加修正。

**世界光列表。** `GiLightGrid.ts:21` 的局部 32、全局 64、记录 1024 上限会排除后续样本。目标共享发布后的稳定光源 ID、形状、物理单位、范围和版本。各域构建自己的 proposal，Top-K 只作加速，剩余集合保留非零概率或确定性分批处理。光网格重建时只计 counts+indices 就有 `23³×33×4=1,606,044 B` 上传，另计 CPU 候选遍历、排序和失效。比较脏页局部更新与 GPU 分桶。VSM 命中优先复用，缺页用可靠的有限段查询。面积光按真实发光面 PDF 取样；两个接收点抽中同一灯仍可能有不同遮挡。SMRT 的单深度层、LTC 比值估计和可见性重用分别对多遮挡体和窄光缝验证。

### 6.2 漫射、镜面与高光

沿用同一套 Hi-Z、场景查询、命中材质和环境服务，按光线语义分开排队。相同有效区间与方向才复用同一求交结果。先融合可共享的生产数据，减少重复 dispatch 需另给缓存、LDS 与寄存器成本。`GiScreenProbes` 已有方向排序、两端压实和单 compute pass 多 dispatch，迁移时保留其稀疏能力。

| 估计器 | 目标 | 主要错误与处理 |
|---|---|---|
| 漫射 | `E=∫Li cosθ dω`，余弦采样的有效样本乘 π，着色时再乘接收响应 | `gi_surface_cache.ts` 按 `validRays` 平均。若方向有效率为 q，估计趋向 `E[L·q]/E[q]`。暗方向丢失会偏亮，亮方向丢失会偏暗。确定缺页造成零支持时需补查、延迟同一样本或明确缺证，不能把 UNKNOWN 直接当黑或天空 |
| 底层镜面与清漆 | `p(ω)=p_c p_coat(ω)+(1−p_c)p_base(ω)`，按完整 BSDF、余弦与混合 PDF 估计或按瓣分项无偏组合 | `sssr_intersect.ts:98` 优先 coat，M4 合成可借用底层近似。法线和粗糙度不同的双瓣须单独检验。`r²` 与感知粗糙度分开，GI 活跃默认上限 0.35；非 SSSR 可读方向性 GI |
| VNDF | 全域可采样，或互补 proposal 覆盖尾部 | `sssr_intersect.ts:645` 的 `u'=tu` 让 `[t,1]` 概率为零。区间内重新乘权无法恢复尾部。用恒定环境及窄亮条交换位置，测方向积分、峰值与宽度 |
| 短程遮蔽 | 近场可见性只影响对应方向、距离及瓣一次 | 比较 XeGTAO、深度地平线与短射线。验证细线与边缘后才决定是否裁掉独立 AO。缺失的遮挡不能由整项 GI 再乘 AO 来补 |

**缓存一致性。** `gi_surface_cache.ts:496` 线性再探测，`:558`、`:593` 等遇零早停，局部失效和老化写零。相同起点 A/B/C 删除 B 后 C 可失联。候选使用保留墓碑或按桶重建，插入前先找已有 key，遇墓碑继续查到底；弱 CAS 失败需重查。并发唯一性可用请求排序去重及分阶段 claim → 初始化 → 发布，单靠原子写 key 无法把其他字段变成跨工作组已就绪。哈希与 checksum 作为索引，命中校验 cell 坐标、法线轴、层级、表面来源及版本。处理 ABA、空值、合法黑面、负缓存和 epoch 回绕。读上次已提交的反弹场，写 staging，另一个有序 dispatch 应用，避免同轮读写自强化。

几何与灯光失效各自先缩到 64 盒，再由 `GiRenderer.ts:619` 拼接，`GiDynamicClassifier.ts:125` 只打包前 64。改成按页或空间桶对联合集合做覆盖，保留 transform/material/light 独立位，必要时扩大保守范围。`giMergeDirtyBoxes` 每次全对搜索，初始 n 盒缩到 64 需 `Σ(k=65..n) k(k−1)/2` 次比较，n=512 为 22,325,856 次。优先验证线性标记加压实；分域记录命中、误伤和未覆盖。局部灯变化不清零全局相机静止进度；当前受影响的可见贡献需同帧求值，旧样本只能作为已校正的 proposal。未解析工作保留到后续提交并记录首帧错误。

**镜面队列。** `SssrAbi.ts:26` 上限 85,680，在 1080p low-rate 和 full-rate 分别约占工作像素的 16.53% 与 4.13%。`sssr_intersect.ts` 的 `atomicAdd` 先到先得，未覆盖者可能保留探针。改为按风险分层计数、扫描、确定性分批或有已知入选概率的抽样。若以粗估计 B 作基线，精估计 F 以概率 p 入选，可试 `B + I·(F−B)/p`，要求 p>0、使用同一方向、记录负残差且不提前钳零。B 的准备成本和方差也入账。M4 每轴 12 bit 工作坐标在 4096 以上会回绕，改用校验尺寸的线性 work index 或明确分段，随容量检查一并验证。

## 7. C5 · 时域、事件与重建

### 7.1 现役生产路径与源码根因

**生产路由事实。** `FrameProgramLowering.ts:2906` 将 `temporalPolicy === "native"`（`1.0×` 单趟 `NATIVE_TAA_WGSL`）与 `"upscale"`（`<1.0×` 两遍 `NATIVE_TSR_PREPARE_WGSL` `:703` + `NATIVE_TSR_ACCUMULATE_WGSL` `:1004`）统一路由至 `NativeTaaRuntime.ts`；`render/passes/fsr3/Fsr3UpscalerRuntime.ts`（14-Pass AMD FSR 3.1.4 MIT 移植）在生产代码零实例化，仅作验证侧独立对照（`T-SR2`）。`TemporalFabric` 发布抖动和代际，所有 consumer 以实际像素域、jitter、pre-exposure、view ID 和提交 serial 匹配；静态、刚体、WPO、天空、地被、impostor、OIT 与独立透明分别维护 validity。统一速度约定为 `m_j=uv_cur−uv_prev`，`m=m_j−(Jcur/Scur−Jprev/Sprev)`，`uv_history=uv_cur_unjittered−m`，输出网格像素速度为 `m·Sout`；分辨率切换无有效映射时清空对应历史，空图、越界与零速度编码分开。

| 代号 | 定位源码（`b3995616`） | 物理与画面后果 |
|---|---|---|
| R1/R2/R3 运动锁崩塌与邻域硬截顶 | `NativeTaaRuntime.ts:649-694, 1251-1287, 1299` | `static_lock` 用 `1 − smoothstep(0.02, 0.25, motion_speed_px)`，速度一过 `0.25` 输出 px/帧即归零：历史被拉回 `3×3` 低分 `box9`（`0.67×` 下跨 `~4.5×4.5` 输出 px），累积上限从 `64` 砍至 `14→4.5→3.5`，且输出 RGB 被 `rgb9_max` 硬截顶，当帧抖动未踩中的 `1 px` 细线与亚像素高光在慢移中周期性断裂闪烁 |
| R12 极端 HDR 高光 `0.9990` 提前截顶 | `NativeTaaRuntime.ts:117, 618, 694, 1226, 1299` | `karis_untonemap`（`:117`）原本支持完整 FP16 上限 `65503.0 / 65504.0`，但 `1.0×` 与 `<1.0×` 出口硬写 `vec3f(0.9990)`（逆映射上限仅 `999.0`），在 `pre_exposure = 1.0` 或强太阳镜面反射（如 `family 4` `4096..8192` 峰值）下直接削掉 `75%–88%` 峰值能量 |
| R10 同实例自遮挡失明 | `NativeTaaRuntime.ts:830, 913-969`；`FinalPixelAbi.ts:348, 353`；`RenderTargets.ts:70` | `inline_classify` 只比对 `previous_identity == curr_id`（`r32uint` 实例 ID），未绑上一帧深度；同一合并网格实例的前景柱遮挡/暴露后墙时 `curr_id == prev_id`，`disocclusion_activity == 0`。同时寄存器中已算出的 `result.expected_depth`（`-prev_view.z`）被丢弃，零拷贝 ping-pong `depthPrevious` 未启用 |
| R11 亚像素距离权重被地板覆盖 | `NativeTaaRuntime.ts:1276-1277` | `sample_contrib = max(raw_contrib, mix(mix(0.20, 0.38, vel_pan), 0.48, vel_decay))` 在运动中强行抬高远离输出像素中心（偏移达 `1.06` 输出 px）的低分插值权重，破坏亚像素相位选择性并导致运动糊化 |
| Q12 凹映射终端暗化与外圈振铃钳制 | `NativeTaaRuntime.ts:111-119, 1024, 1063-1078, 1298-1301` | 空间 `3×3` Lanczos2、5-tap Catmull-Rom 与时域 `mix` 全程在全局凹函数 `clean / (1 + max3(clean))` 域求值（Jensen 不等式 `E[f(X)] < f(E[X])` 叠加非对称裁剪，A2 实测同一静止帧 `taa.input` 比输出亮 `4.3%`）；`:1072-1077` 用跨越 `4×4` 的全部 5 个 tap 钳制 Catmull-Rom，未收紧到中心 `2×2` 纹素，保留负瓣暗边 |
| R6/R8 负偏置不足、相数截断与预设耦合 | `FrameProgramLowering.ts:351, 1536, 3352-3359`；`TemporalJitterController.ts:53`；`RendererConfig.ts:65-72` | `0.67×` 下 `mipBias = log2(0.67) = -0.58`（缺超采样 `-1.0` 偏置，收敛态应至 `-1.58`）；Halton 相数原用 `Math.trunc` 得 `17`（`TSR-a0` 已改为 `Math.ceil` 取 `18`）；`"balanced"` 将 `renderScale: 0.67` 与粗糙几何 LOD（`sseThreshold: 1.5, motionSseScale: 2`）绑死；Present 单次色调域 RCAS（`0.55`，`SurfacePresentPass.ts:169`）默认仅在超分开启 |
| R4/R9/R5 上游反应度、虚像与独立透明耦合 | `NativeTaaRuntime.ts:870, 1286`；`sssr_temporal.ts:441`；`NativeTransparency.ts:726` | 光泽表面固定高 `reactive` 抬高 `alpha` 下限（R4）；SSSR 尚未向 TSR 提供曲面/平面命中距离引导的虚像运动候选与反射主导度（R9）；OIT 已通过 `transparentReceiver` 进 TSR，而 `Separate Translucency` 在 TSR 后做去抖动双线性合成（Scope `370`），`<1.0×` 下缺时域超采样（R5） |

**Q12 与 H31 分离归因。** 灰度 `T(x)=x/(1+x)` 下样本以概率 `p` 取 `L`、否则为 `0` 时逆变换为 `pL/(1+L(1−p)) < pL`。除 TSR 自身的全局凹映射与 `0.9990` 截顶外，`PrevLitHistory.ts:106` 的 mip 重加权、`gi_screen_probe.ts:1239` 的 soft knee（渐近 `24`，不重复计固定损失）、`:1419` 亮度上限、`:2308` 最大 tap 处理与 `GiSurfaceCache.ts:781`（4 条反弹射线、窗口 `8→20`）须在固定同一输入的单变量实验中逐级剥离。

### 7.2 3-Pass 有状态 Native TSR v2 架构与否决边界

**架构否决边界。**
1. **否决神经 UNet 与重型逐像素 MLP 作为双卡生产主路径**：GTX 1650 Ti（Turing `TU117`，`6.14 FP16 TFLOPS`、`~12.3 INT8 DP4a TOPS`，**无 Tensor Core**）无硬件矩阵单元，且 WebGPU `chromium_experimental_subgroup_matrix` 非标准可移植能力；`0.67×` 下 `~18 GOPs` 级 UNet（如 Arm NSS 4 层网络）或 `1600 MACs/px`（`6.64 GOPs`）内联 MLP 在 `TU117` 上受 `DP4A` 打包与 `>72 VGPR` 寄存器溢出限制，单超分耗时达 `1.2–8+ ms`，直接抵消 `0.67×` 整帧收益。动态分辨率因破坏固定视口清晰度合同被排除。
2. **否决将 `Prepare` 前移至 `NativeSurface` 之后以及雾后 `RT0` 反照率解调**：`GroundCover`、`OpaqueDeferredLightingPass`、`OctahedralImpostorPass` 与 `OIT` 在 `NativeSurface` 之后继续写入深度、seed、reactive、identity 与 `transparentReceiver`，且 `FinalPixelAbi.ts` 已为 GI/SSSR 提供 4-FMA 内联重投影；同时 `RT0` 本身处于 `0.67×` 抖动网格（无 `1080p` 零帧引导），用雾与高光混合后的 `EnvironmentResolve` 输出除以漫射反照率会在暗反照率高光与浓雾边缘产生严重除法光晕。

**生产目标流水线（保持 `FrameProgramLowering.ts:2908` 编排位置不变）。**
- **Pass 1 · `TSR Prepare + DepthDisocclusion + LumaInstability + ThinRidge`（内部分辨率，`0.67×` 为 `1286×724`，`8×8` WG + `10×10` LDS）**：启用 `RenderTargets.setDepthHistoryEnabled(true)` 绑定零拷贝 `depthPrevious`，直接消费 `temporal_reproject_pixel` 已算出的 `expected_depth` 与上一帧 4-tap 视角自适应分离度阈值完成物理深度去遮挡（根治 `R10`，无需独立原子深度散射 Pass）；内联 4 帧同向振荡检测更新 `lumaHistory`（`rgba16float` ping-pong）；内联 9-tap 四象限团块排除的 `thin_feature_confidence` 直接写入 `prepared_masks.a`（省掉 `1080p` `new_locks` 纹理与清零 RenderPass）；在 `H/M7` 就绪后按反射主导度择优消费虚像运动引导（`R9`）。
- **Pass 2 · `BlockShadingChange`（`ceil(W_in/8)×ceil(H_in/8)` WG，`0.67×` 下 `161×91` WG 写出 `322×181` `4×4` 块网格）**：聚合 `4×4` 预曝光归一化的对数亮度，写入 `rgba32uint` 打包的 8 帧 `f16` 环形块历史 `blockMemory`，输出平滑块级光照/阴影变化率 `shading_change`（`r8unorm`）。以单个微 Pass 替代 FSR 3.1 的 4-Pass SPD 金字塔，并严格执行**阴影变化与几何薄线锁解耦**（移动阴影扫过铁丝网/栅栏时仅放宽颜色椭球与混合率，不击碎几何锁）。
- **Pass 3 · `Subpixel Lanczos2 + Variance-Ellipsoid Accumulate`（输出分辨率 `1920×1080`，`8×8` WG + `10×10` LDS）**：移除 `static_lock`、运动 `box9` 硬裁剪、`rgb9_max / 0.9990` 截顶与 `0.20..0.48` 距离权重地板（闭合 `R1/R2/R3/R11`）；采用 YCoCg 方差椭球 `scaled_box = max(variance * vec3f(1.7, 1.0, 1.0) * box_scale, eps)` 配合 `max(instability, lock_contribution, foliage)` 连续逃逸；5-tap Catmull-Rom 历史重采样收紧至**中心 `2×2` 纹素包络**防负瓣振铃；空间核与时域 `mix` 改为**分段膝点线性域**（常规亮度 `L <= K` 纯线性无偏保均值以根治 `Q12`，仅在膝点 `K >= 1.0` 以上做软压缩抑制极端 HDR 火萤）。`1.0×` `NATIVE_TAA_WGSL` 同步共享 `depthPrevious` 深度去遮挡、膝点线性域与去 `static_lock/rgb9_max` 修正，保证 `1.0×` 与 `0.67×` 物理均值一致。

### 7.3 优先移植来源映射与双线性通道隔离

按机制吻合度优先从仓内已验证 MIT 源码与成熟 WebGPU 实现点对点移植，避免手搓经验常数：

| 机制 | 上游供体、固定版本与许可 | 本地落点与裁剪边界 |
|---|---|---|
| 4 帧同向振荡 `compute_instability` | 仓内 `render/passes/fsr3/Fsr3LumaInstabilityPass.ts:43-72, 98-108`（FidelityFX SDK v1.1.4 `c6efa6bf` · MIT） | 内联至 Pass 1 `NativeTaaRuntime.ts`；将原 `:106` 硬编码 `vec2f(3840, 2160)` 改为动态 `vec2f(params.output_resolution)` |
| 亚像素薄脊线锁 `thin_feature_confidence` 与椭球逃逸 | 仓内 `Fsr3PrepareReactivityPass.ts:127-163`、`Fsr3AccumulateShader.ts:224-256`（FidelityFX SDK v1.1.4 · MIT） | 脊线置信度在 Pass 1 直写低分 `prepared_masks.a`，Pass 3 中心对齐采样并执行锁累积与 YCoCg 椭球逃逸，删去 `new_locks` 全屏清零与散射写 |
| 视角自适应深度去遮挡 `compute_disocclusion` | 仓内 `Fsr3PrepareReactivityPass.ts:60-98` + 本地 `RenderTargets.ts:70` + `FinalPixelAbi.ts:348` | 以寄存器现成 `expected_depth` 对 `depthPrevious` 做 4-tap 双线性分离度判定（`1.37e-5 * half_viewport_width * depth_threshold`），0 原子深度重构缓冲 |
| 8 帧 `f16` 环形块阴影变化与 `2×2` 防振铃 | `@pmndrs/upscaler`（MIT，`shadingChange.ts` 8 帧 `rgba32uint` 环形块记忆、中心 `2×2` Catmull-Rom 过冲钳制、平坦区零体积 `eps`） | 落为 Pass 2 `BlockShadingChange` 与 Pass 3 历史采样；纠正仓内 `Fsr3AccumulateShader.ts:225` 将 `shading_change` 混入 `lifetime_factor` 误杀静态几何锁的缺陷 |
| 归一化亚像素样本质量累加器 `M_t` | *Frozen History*（`arXiv:2610.15752`）亚像素距离加权收敛记忆 + 现役 `SurfacePresentPass.ts:169` 单次色调域 RCAS | `M_t` 仅累积真实 Lanczos 亚像素中心核贡献 `raw_contrib`，收敛至 `>=16` 有效相后驱动渐进负 MIP 偏置（`0.67×` 达 `-1.58`） |

**硬件双线性滤波通道隔离约束（禁止基数打包进 `histories.color.a`）。** `histories.color` 为 `rgba16float`，其 `.a` 通道仅 `16-bit f16`（10 位尾数）且在 `sample_history_catmull_rom` 中经 `textureSampleLevel(..., linear_clamp, ...)` 硬件双线性插值。若将 `lock ∈ [0, 2]` 与样本累加器 `M_t ∈ [0, 16]` 基数打包进同一 `.a` 通道，相邻像素 `lock` 跳变时双线性插值会产生高位向低位的进位串扰，直接污染薄线边缘的 `M_t`。因此规定：`histories.color.a`（`f16`）**专存连续 `lock`**（精确支持 `0.1 / jitter_phase_count` 逐帧微衰减）；另配一对 `1920×1080 r8unorm` ping-pong `convergenceHistory` **专存归一化 `M_t / 16.0 ∈ [0, 1]`**（256 级步长 `0.0627`，硬件双线性采样天然无串扰）。

### 7.4 GPU 绑定预算、Cost Card 与资源生命周期

**单历史直出架构事实（`NativeTaaRuntime.ts:1484, 2242` & `FrameProgramLowering.ts:2908-2946`）。** 生产 `NativeTaaRuntime` 并不双写 `next_history + resolved_hdr` 两张 `1080p rgba16float`，而是仅向 `histories.color[writeIndex]` 写入**唯一一张** `16.59 MB` `rgba16float`，下游 `SeparateTranslucency`（在 `preserveTaaHistory` 下另建目标缓冲，不覆盖历史）、`Bloom` 与 `SurfacePresentPass` 直接只读消费该历史槽。因此 Pass 3 增加 `next_convergence`（`r8unorm`，`2.07 MB`）后仅需 **`2` 张 write-only 存储纹理（`<= 4`）**，写带宽仅 `18.66 MB`（`roofline-model.mjs` 已同步修正旧双写虚高下界）。以 `1080p` 输出、`0.67×` 内部分辨率（`1286×724 = 931,064` 内部像素 → `1920×1080 = 2,073,600` 输出像素）核算：

| Pipeline / Scope | 精确绑定布局与 WebGPU 核心上限校验 | 冷 DRAM 读写与物理下限 `T_floor`（1650 Ti `192 GB/s` / 2060S `448 GB/s`） | 寄存器与 LDS 边界 |
|---|---|---|---|
| Pass 1 `Temporal/NativeTSR prepare`（Scope `360`，`1286×724`） | 只读纹理 `9 <= 16`（`depth`、`depthPrevious`、`input_color`、`seed`、`response`、`curr_id`、`prev_id`、`receiver`、`prev_luma_history`），uniform `2 <= 12`，storage `4 <= 8`，**write-only 存储纹理 `3 <= 4`**（`dilated_velocity rg16f`、`tsr_meta rgba8`、`next_luma_history rgba16f`） | 读 `33.52 MB` + 写 `14.90 MB` = **`48.42 MB`**；`T_floor = 0.252 / 0.108 ms` | `10×10` LDS `0.8 KiB`，目标 `<=56 VGPR`（0 spill） |
| Pass 2 `Temporal/NativeTSR block shading`（Scope `375`，`322×181` 块网格） | 只读纹理 `2 <= 16`（直接读 Pass 1 刚写出的 `next_luma_history.r` 免重读 RGB + `prev_block_memory rgba32uint`），uniform `1 <= 12`，**write-only 存储纹理 `2 <= 4`**（`next_block_memory rgba32uint`、`shading_change r8unorm`） | 冷读 `8.38 MB`（Pass 1 后 L2 热态 `~1.5 MB`）+ 写 `0.99 MB` = **`9.37 MB` 冷 / `~2.5 MB` 热**；`T_floor = 0.049 / 0.013 ms` | `4×4` 归约 LDS `0.25 KiB`，`<=32 VGPR` |
| Pass 3 `Temporal/NativeTSR accumulate`（Scope `361`，`1920×1080`） | 只读纹理 `6 <= 16`（`input_color`、`previous_history`、`dilated_velocity`、`tsr_meta`、`shading_change`、`prev_convergence`），uniform `1 <= 12`，storage `2 <= 8`（`pre/prior_exposure`），**write-only 存储纹理 `2 <= 4`**（`output_history rgba16f`、`next_convergence r8unorm`） | 读 `33.61 MB` + 写 `18.66 MB` = **`52.27 MB`**；`T_floor = 0.272 / 0.117 ms` | `10×10` YCoCg LDS `1.6 KiB`，目标 `<=64 VGPR`（0 spill） |
| **3-Pass 闭环合计（对比现役 2-Pass `70.42–77.86 MB` / 实测 `1.16 ms`）** | 全链路零非标扩展，每阶段 `storageTextures <= 3`（严守核心规范 `<=4`）；`NativeTaaUniforms` 扩至 `112 B`（保留槽 `0..22` 兼容，新增 `half_viewport_width`、`knee_k`、`frame_ring_slot`） | 总冷流量 **`110.06 MB`**（热态 **`~95.6 MB`**），**`T_floor = 0.498–0.573 ms`（1650 Ti）/ `0.214–0.246 ms`（2060S）** | 推算 1650 Ti 实测 **`~1.55–1.70 ms`**（较 2-Pass 仅增 `+0.39–0.54 ms`，较 14-Pass FSR3 省一半以上，换取整帧 `5–9+ ms` 净收益） |

**工作集与生命周期合同。** 相对现役 2-Pass（常驻双缓冲 `histories.color` `31.64 MiB` + `previousIdentity` `3.55 MiB`），3-Pass 超分激活态新增常驻历史共 **`+16.39 MiB`**：`depthPrevious`（`1286×724 depth32float`，`3.55 MiB`，复用 `RenderTargets` 既有槽位）、`lumaHistory×2`（`1286×724 rgba16float`，`7.10 MiB`）、`blockMemory×2`（`322×181 rgba32uint`，`1.78 MiB`）、`convergenceHistory×2`（`1920×1080 r8unorm`，`3.96 MiB`）。当 `temporalPolicy === "bypass"` 时惰性释放全部专属历史并关闭 `depthPrevious`，最后 reader fence 后 **`0 Pass / 0 B`**；`"native"` `1.0×` 模式不分配 `blockMemory / lumaHistory / convergenceHistory`。帧编码中止（abort）不推进 ping-pong 索引与抖动计数；切镜（cut）、设备丢失恢复或内外分辨率变化在当帧将 `history_valid` 置零，由首帧空间核安全初始化全部四组历史。

### 7.5 四级时域真值与 Roofline 双轨判定合同

时域超分禁止仅凭静态单帧或经后处理锐化后的观感放行，统一采用四级正交真值与硬件 Roofline 双轨死卡：
1. **`T-SR0` 解析刺激矩阵预言机（`engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs`，已登记 `final-pixel-tsr-baseline-matrix` 与 `final-pixel-tsr-v2-parity-matrix`）**：支持 `1.0 / 0.77 / 0.67 / 0.58` 内部分辨率输入（生产 `Rec.2020` 工作色域 + `21+21+22 bit` `pack_temporal_seed` + `NativeTemporalSeedView` ABI）与 `1080p` 解析盒积分真值对比，生产 `NativeTaaRuntime` 与仓内 14-Pass `Fsr3UpscalerRuntime`（直读 `"FSR3/current color"` 未锐化层实现两边锐化同口径）同场运行；覆盖 `0..6` 七大刺激族，其中 `family 6` 同时考核 **同实例 ID（`owner == 1u`）前景柱横移去遮挡尾迹（验证 `R10`）**、`0.35 px/frame` 慢移蠕动、`0.5/1.0/1.5 px` 亚像素多线径细线及 `5°` 斜刃刀口（由 `tsr-slanted-edge-metrics.mjs#measureSlantedEdgeIso12233` 同步计算 **ISO 12233 斜刃 `MTF50`** 与 **边缘过冲率 `Overshoot <= 3%`**，封死靠 RCAS 拉白边刷二阶导清晰度的路径）。静态/动态有符号能量偏差须 `<= 0.5%`（同步检验 `R12` `8192` 峰值保留）。
2. **`T-SR1` 同仿真零历史超采样序列真值（`video-parity.mjs --domain taa-output` + `video-metrics.py`）**：在 `CaptureTaps.ts` 同时采集 `taa.input`（`pre_taa_hdr`）与 **`taa.output`（`EcpAuditReadback.ts` `post_taa_hdr`，TSR 重建直接输出、独立透明与 Present RCAS 之前）**，在冻结世界（`dt = 0`）、关闭全链摊销（`setT2`）下按 **Halton 周期整数倍（L1 `16` 帧、L2 `32/64` 帧）** 累积 `1.0×` `pre_taa_hdr`，100% 剥离上游光照误差、纯粹审判 TSR 重建器。送入 `ColorVideoVDP` 真视频模式（`FHWC @ 60 FPS`, `37.84 ppd`），要求 `videoJod >= 9.40`、纯时域闪烁惩罚 `temporalPenaltyJod = staticSampleJodMean − videoJod <= 0.25 JOD`、动态清晰度保持率中位数 `>= 0.90`（`P10 >= 0.78`）、重投影闪烁超额 `excessLog2Rms <= 0.03`。除 `pg-seed-gi-lab` 几何白盒外，必须包含高频 BCn 纹理/细栅栏慢移序列（Sponza / Bistro）以检验 `-1.58` MIP 偏置。
3. **`G-SR1` 超分非劣效采用门与 `T1 Cycles 60 Hz` 连续物理视频（扩展 `dynamic-t1.mjs`）**：同轨迹执行 `E(0.67) − U` 对 `E(1.0) − U` 单侧非劣效判定（去遮挡带单列，全序列 `ΔvideoJod <= 0.15 JOD` 且整帧 GPU 时间净省 `>= 30%`；若极限高频纹理超出 `0.15 JOD` 则由 `Q-SR1` 切 `0.77×`，并解耦 `RendererConfig.ts` `"balanced"` 的几何 LOD 降级）。终局 `dynamic-t1.mjs` 扩展支持样条连续相机轨迹导出至 Blender Cycles（**严禁开启 Cycles 快门运动模糊 `use_motion_blur = False`**，保持瞬时时刻针孔清晰真值；连续帧须固定采样序列并配合多子均值或 `--no-caustics` 分解压低帧间蒙特卡洛颗粒沸腾，先经双跑自检证明参考序列自身 `videoJod >= 9.7` 后，再按全局 `JOD >= 9.5 / FLIP <= 0.05` 判定 `live/Cycles`）。
4. **硬件 Roofline 与零溢出门禁**：`NativeScopeCatalog.ts` 与 `roofline-model.mjs` 同步登记 3-Pass 最小必要冷字节与算术下限（严禁计入冗余读写虚抬 `η`），结合 `32 ns` 未量化时间戳四腿串行 ABBA 与 `tools/audit/shader-isa-audit.mjs` 静态/后端编译检查，要求 GTX 1650 Ti 3-Pass 合计 P50 `<= 1.75 ms`、`η >= 32%`、**`0 B` 寄存器溢出（`lmem spill == 0`）**、`bypass` 关闭态 `0 Pass / 0 B`。

## 8. C6 · 物理工作集、流送与执行

### 8.1 预算与寿命

按设备建立物理 allocation ID，逻辑 view、alias、lease 和池内子分配引用同一 ID。`ResourceAccounting` 记录归属，`FrameCoordinator` 保留在途准入，资产和效果 owner 提供最低正确工作集、目标增量、最早可回收 fence 和可释放物理块。禁止用纹理 layer 释放量冒充整张 atlas 已归还。候选替换先预留新分配，旧分配在最后读者完成后才减账。

`Bpeak = max_t Σ uniqueAllocationBytes(t)`。互斥状态包括准备中、已发布、瞬态活跃、可复用缓存、上传/回读、等待退休；替换是事务标签，避免再次求和。按帧还原最大重叠时刻，另报浏览器和驱动外部开销、逻辑量、估计物理量及实测迁移。`TextureResidency` 的 promotion 属于既有分配，事务 upload limit 也不可照抄为常驻。`FrameCoordinator.ts:151` 已有局部反压。WebGPU limits 描述资源能力，真实可用显存和零换页需独立证据。

| 1080p 内部尺寸的逻辑量 | 公式 | 结果与边界 |
|---|---|---|
| 可见性、深度、基础 RT、RT3、HDR | 分别为 8、4、16、16、8 B/px | 15.82、7.91、31.64、31.64、15.82 MiB。`NativeSurface.ts:344` 整图分配 RT3；10% 扩展加 4 B 全图索引的理想节省约 20.57 MiB，仍需算预留与扫描 |
| World SDF 与 Surface Cache | `2×256×256×96` R8；`2¹⁸×(4+4+16+12+8+8+4)` | 12 与 14 MiB 主体。目录、表、birth、TLAS、快照、光网格和暂存另计 |
| 每 View Screen Probes | `P(24o²+128+76s)+80Q+896`，P=8160，o 为八面体边长，s 为每探针射线，Q 为像素稳定器网格面积 | performance 约 18.60 MiB，quality 约 71.43 MiB。噪声等共享资源另计。见 `GiScreenProbes.ts:657` |
| SSSR | `78W+4T+32C+819200+608+16+48`，W 为工作像素，T 为 8×8 瓦片，C 为实际队列容量 | quarter/low/full 约 11.08/41.99/157.77 MiB，按 `SssrAbi.ts:245`，不含调试产品和替换峰值 |
| Mode B 与阴影 | 两份 16 B reservoir 加两份 8 B 解调产品；4096² depth32 单图 | 94.92 MiB；VSM 单图 64 MiB，`VsmAtlasRasterPass.ts:426` 分离模式可再加 64 MiB，局部光共享 atlas |
| Froxel | 三份 RGBA16F，`24×Nx×Ny×Nz` | performance/balanced/quality 分别 13.50/21.09/31.64 MiB |
| 时域重建（Native TAA / 3-Pass TSR v2） | `1080p` 输出历史 `2×8 B/px` + `r8` 收敛历史 `2×1 B/px`；`0.67×` 内部 `prevId + prevDepth + 2×lumaHist` + `blockMem` | 现役 `35.19 MiB`；3-Pass TSR v2 激活态增量 `+16.39 MiB`（总 `51.58 MiB`），`1.0×` 仅增 `depthPrevious`，`bypass` 关闭态 `0 B` |

两档统一执行 `可准入增量 = 经设备校准的可用工作集 − 已承诺的唯一物理量 − 本次不可复用峰值 − 已验证外部余量`。4 GiB 优先测单 View、精确域分片、无三角缓存与最紧 replacement；8 GiB 加测更大域、并行驻留代数和可选缓存。每档分别测相同内容交集与最大准入规模。申请失败时先取消预取、回收无读者缓存、复用同形空闲块、分批上传或推迟整代发布。最低正确集仍无法容纳时返回明确的工作集限制和欠缺字节。任何改变可见 LOD、阴影、有效光路或采样质量的策略需另行裁决。

### 8.2 冷启动与长尾

从 manifest → locator → Range → 完整性 → 解码/转码 → 页发布 → 材质管线 ready → GPU 首次消费记录依赖图。跨块可并发时以最长因果链与总吞吐下界取大；同一依赖链内的时延相加。记录请求/有效字节、合并空洞、解码输出、staging 对齐、GPU 上传、卡住的 fence 和 PSO 命中。保留 OegPackV6/V7 已支持的入口与原校验要求，按内容区分 GPU 可直传的 BC 块与需解码的 Zstd、KTX2/Basis、AVIF。VT 的反馈有效帧、目标 mip、父页保活和晋升分别记账。`SceneRefinement.ts:127` 的 `view-settled` 延续资产语义，另报光照稳定、完整着色可用与最晚用户可见收敛，不阻塞首帧。

M8 的 `activeCasterCount` 取实例域数量，静态预算有 8 页下限。`max(8,floor(262144/N))` 在大 N 下无法约束真实页与投射体重叠量。记录页、候选对、SAT 通过、实际三角、失效原因和延期年龄。保护接收域当前需要的最低遮挡信息，分别调度粗页、精细页、静态与 WPO。`GeometryPageStreamingRuntime.ts:50` 的 60 Hz 基准参与移动发布缩放，候选控制量改为近期无发布基线、单位工作增量、实际积压、内存峰值和尾部风险。用滞后反馈调节未来工作，不读取当帧 GPU 决策。

`PreparedPipeline`、`GPUDescriptorCaches`、`PipelineCompilationQueue` 以实际 program、layout、feature、目标格式和设备代际复用。统计 prepare、pending、首次 encode 触发同步创建、首次 GPU 消费和取消后重试。`OpaqueDeferredLightingPass.ts:980` 等存在同步创建分支，实际触发频率待测。仅把真正跨帧不变的绑定做缓存。`GiSceneMaterials.ts:196` 的逐 route bind group、indirect 调度和空 route 数分别计价。关闭效果要释放其专属资源和调度，主帧提交、独立烘焙、诊断 copy 各自归属。

## 9. C7 · 真值、Roofline 与证据资格

### 9.1 第一项可实施设计：测量闭环

沿用 `EcpAuditReadback`、`AgentBridge`、`tools/diagnostics`、已有 oracle 与 validation lab。Capture 开启时，在每个产品最后一次有效写入之后、alias 或退休之前插入明确的图内读取。读回异步完成后才解析。时间测量与重型 AOV 捕获分开运行，按输入轨迹、构建和提交身份关联。关闭 Capture 时专属图节点、分配、清零和读回均归零。

| 采集点 | 生产者与目标字段 | 消费者及自检 |
|---|---|---|
| 可见性与速度 | `FinalPixelAbi.ts` 的 21+21+22 bit seed，按 `temporal_reproject_pixel` 的静态、刚体、WPO、天空分支取 motion、expected depth、valid、身份和 jitter | A2 的 `EcpAuditReadback.ts` 复用生产重投影，输出当前减上一帧的无抖动像素速度。静态相机平移已有解析对照，刚体、风场与天空按动态矩阵分别核验 |
| 物理合成 | `opaque_deferred_lighting.ts` 的 term、局部光执行模式、输入/输出色域、预曝光、有效零和清洗前异常 | `component-ledger`、`physical-stage`、`quick`。`local_direct_out.a` 在 MegaLights 为 0，确定性路线也只携带亮度。新增真实分瓣写者前标缺证，不以总量减零推导镜面 |
| 环境与重建 | 分别读雾前 HDR、环境/OIT 后真实重建输入、TSR 直接输出（独立透明与 RCAS 前）、独立透明后与 Present 显示后。记录工作尺寸、视口、颜色变换和倍率 | `pre_taa_hdr` 读 `taa.input` 图内副本，`post_taa_hdr` 读 `taa.output` 图内副本（未武装时 `0 Pass / 0 B`、生产 WGSL 零改动），隔离独立透明与 Present RCAS 锐化对清晰度指标的干扰；按 `ownerFrame === jitterDelta.frameIndex` 与 `commitSerial` 强校验帧同步 |
| 反射 | 区分追踪、世界补查、降噪和乘 BSDF 后的 `specInd`，记录预乘置信度、瓣、来源和半径 | `sssr_trace` 包含同一 Pass 内的追踪与补查，`sssr_raw` 为降噪及时域 resolve 后结果。两者按工作分辨率映射到同域掩码。单独追踪与补查仍缺独立信号 |
| 计时、工作量和内存 | 记录 `scopeId + occurrence + passId + variant + active counts`、生产 union/span、提交、独占字节、峰值与退休 | `roofline-ledger`、`roofline-model`、资源审计与 ABBA。丢样本、未知归属、缺 owner 或不支持时间戳显式标缺证 |

每条证据保存构建与 dirty diff 指纹、shader 及资产 hash、adapter/device/backend/驱动和协商能力、场景/视图/仿真时间、生产帧与采样相位、历史 reset、开关回读、曝光、输入输出尺寸、样本集合与排除原因。相同样本来自同一已提交帧；跨多次请求期间若发生新的提交，整组作废。报告期望集合、实到集合、错误集合。拒绝空掩码、丢位姿、缺必要子项、全空打分卡和静默 setter 失败。

### 9.2 真值与判定

| 参考 | 证明对象 | 限制与负例 |
|---|---|---|
| T0 | 原始三角/解析光源与光段、速度、均匀体积、细线与频响 | 近裁面必须裁切，位置/单位/法线独立验证；分段遮挡不能仅靠中点步进宣称解析精确 |
| T1 | 与 Cycles 同材质、同相机、同光源、同介质及显示变换的物理和视觉对照 | 物理档记录采样、种子、反弹、焦散、去噪与收敛。双种子与提升反弹深度检查参考自身误差。透明及体积缺失单列，禁止给参考添加引擎同款截断 |
| T2 | 同一仿真时刻的引擎收敛参考，分离时域重建与物理上限 | `video-parity.mjs` 由 `settleT2` 检查稳定状态，在冻结世界后累积 `pre_taa_hdr`。有效域限已验证的单次到访。切镜与重访需独立冷起，C 负责复位可复现性 |
| T3 | 白炉、BRDF/BTDF 方向积分、按材料适用的互易性、R+T+A、介质段闭合 | 吸收材料允许 R+T<1。`pg-t3-white-furnace` 的 draft 阈值和物理终局门分别报告 |

按相同有效域分别输出 `Σ分项−合成` 记账残差、`E_i−C_i` 的有符号贡献、RGB 绝对误差和局部结构。按镜面介电、光泽介电、粗糙介电、金属、清漆分层；清漆是可重叠标签，另列薄壁、透射和介质。每格保存有效计数、参考量、分母与不确定度。零参考项使用绝对漏能及相对整帧贡献，暗部另报 EV 分带。内部面、未腐蚀轮廓、背景、透明、未归属和反射切换带各自保留。参考噪声高于判定能力时增加独立参考或报告待验证。`component-ledger.py:237` 的六个空项与 `:339` 的内部闭合不能替代逐项物理对照。

视频分别比较 live/T2、T2/Cycles、live/Cycles。JOD 用完整时间轴和一致观察参数（`ColorVideoVDP` `FHWC @ 60 FPS`, `37.84 ppd`），附 `temporalPenaltyJod`、最差事件窗口、逐帧 FLIP 分布、斜刃 `MTF50 / Overshoot` 与 disocclusion 恢复。正式判定使用未舍入值。`video-parity.mjs` 以 Halton 整周期（`16/32/64` 帧）累积的 `1.0×` T2 为无历史重建真值；`dynamic-t1.mjs` 从固定相机单刚体扩展至样条连续相机轨迹的 Cycles 瞬时快门（`use_motion_blur = False`）序列，并先校验参考序列双跑自噪声地板（`videoJod >= 9.7`）。视频同时采集 `taa.output` 与最终显示通道以分离重建、独立透明和 RCAS。

### 9.3 从 Blender 参考到可判定的画质差距

**设计目标。** 先回答引擎上限能否再现离线路径，再回答实时摊销与显示损失。为每次比较固定同一世界时刻和像素支持域。`E` 为生产输出，`U` 为同一引擎经独立采样收敛的 T2，`C` 为 T1 Cycles。在线性、同域并且三者都有效时，逐像素保存 `E−C=(E−U)+(U−C)`。三项互相抵消时保留各自绝对误差。JOD、FLIP 和百分位是非线性指标，三组图各自打分。

| 可见结果 | 优先查的证据 | 回到哪个 owner |
|---|---|---|
| C 的两次独立参考彼此不稳定，或增加路径深度后能量变化 | 噪声、截断、降噪、焦散、像素滤波、导出身份 | A 先恢复可信参考，保留引擎候选 |
| U 与 C 都在同一表面稳定，方向或能量仍不符 | 首交身份、光路标签、覆盖、材质参数、灯源集合、遮挡和介质段 | B/C/E/F/G/H/I 中最先产生差异的产品 |
| U 与 C 接近，E 在运动、失效或去遮挡后偏离 | 冻结当前几何，分别检查历史有效位、动态姿态、队列缺项、首帧有符号响应与拖尾 | F/H 的动态光传输与 I 的重建分别核账 |
| E 和 C 的线性结果接近，显示或细节仍不符 | 曝光、色域、锐化、透明合成、视距、局部频响和显示自检 | 显示及对应后处理 owner，保留原始 HDR |
| E 与 C 看似匹配，U 显著偏离 C | 检查相反方向的偏差抵消、相位锁定和过度模糊 | 保留失败的物理分项与动态对照，禁止用总分抵扣 |

**独立性分两层。** 给 Cycles 输入与引擎相同的烘焙天空、形状或密度场，能隔离后续输运误差。要验证天空本身、WPO 几何、材质导出或体积密度生成，另从原始场景、物理输入和解析夹具构造独立参考。T1 不能从待测颜色、可见性或降噪结果反推光源。相机、可见与屏外几何、世界变换、逐帧动画、UV/纹理色域、光强及半径、曝光、快门和采样时刻须逐项记录。原始几何与已选 LOD 分别对照，才能量出几何简化造成的损失。

**参考噪声与系统误差分开处理。** R0 的 `--reference` 使用 `T1_JUDGE`，主图 1024 spp、太阳 64 spp，开启焦散、关闭去噪和自适应采样，Filter Glossy 为 0。默认总反弹 8，漫射、光泽、透射上限分别为 6、6、8。关焦散版本只作分解。`component-ledger.mjs` 使用默认档，`render_components.py` 的局部直射另设零反弹。按工作流标明参考身份。固定输入核对标定、几何往返与单项光路，改变独立 seed 量噪声，再提高总上限和单瓣上限检验系统截断。区间跨越门槛时保留未决。

**物理统计建议。** 事先冻结每个光路、材质族、ROI、事件对应的共同有效像素和单位。对非零参考的每个 RGB 通道同时报告 `Σ(E−C)/ΣC`、`Σabs(E−C)/ΣC` 与局部误差分布，内部分项闭合另算 `abs(Σterms−total)`。黑区、近零分母和空集合分别报告绝对漏光、参考不确定度与无数据，不以任意 ε 消除失败。保留未归属、边缘与透明像素及其占比。清漆与金属可以重叠，合计用互斥路径标签。0.1% 的内部闭合要求继续执行，外部逐子项的分母、噪声分辨能力、聚合层级和零能量项绝对容差需在 A 校准并记录；不得以内部闭合替代外部逐项对标。

**动态独立参考。** 每个测试时刻只推进一次仿真，持久化相机、物体、姿态、光和天气快照，再独立重放生产帧、T2 和 Cycles。使用相同画幅、裁剪、像素中心、快门积分和显示变换。输出线性光输运序列与最终显示序列，显式处理独立透明、粒子和后处理。缺少 T1 映射的效果只能在声明的共同子域归因，发布矩阵保留缺证。首个变化帧和最差事件窗口单列。禁止用插值关键帧、静态抽帧 JOD 均值或 T2 代替 live/Cycles 连续视频。

### 9.4 硬件成本与证伪

对每个真实生产范围先给最小有效工作 `Wmin`，另列实际执行工作 `Wexec`。`Tfloor=max(Bdram/BWdram, BL2/BWL2, Ffp32/Pfp32, Ffp16/Pfp16, Ntex/Ptex, Nspecial/Pspecial, …)`，单位统一为秒。共享执行端口、串行依赖与原子热点单列。多段依赖取关键路径下界，同时报整帧 union、span 和时间轴空隙。`η=Tfloor/Tmeasured`。逻辑读写、冷热模型、计数器数据分列；缺 DRAM/L2 或 ISA 证据时标模型区间，η>1 先检查归属、压缩和计时。实测可持续带宽作为辅助分母，标称物理峰值仍为正式分母。

以 192 GB/s、448 GB/s 两档计算，1080p 全屏每 8 B 冷读或写对应 0.0864/0.0370 ms。近场若每像素发 `0.30×0.5+0.25=0.4` 条，则有 829,440 条；25 Mray/s 需 33.18 ms，假设要求 4 ms 则需 207.36 Mray/s。只有实际进入该层的射线计入吞吐，另计 TLAS、分类、alpha、着色、队列和重建。32 B 请求加 32 B 结果都写读一次是 128 B/条，另计 sidecar。1 M 条阴影在 1.8 ms 内要达到 556 Mray/s。以上均用于校验候选的一致性。

对减少工作的候选，用 `ΔT(h)=F+N[Cprobe+h·Chit+(1−h)·Cmiss−Cbase]`，按 0/50/100% 命中率列时间和字节。若 `Cmiss>Chit`，盈亏点 `h*=(F/N+Cprobe+Cmiss−Cbase)/(Cmiss−Chit)`。必须比较相同质量和覆盖范围。无请求时检查 F 能否随功能关闭归零。优先看真实分布在盈亏点哪侧，再做同条件串行 ABBA。

Turing 以每 SM 65536 个 32 bit 寄存器、32 warp、16 block、至多 64 KiB 共享内存为理论约束。令每组 W 线程、每线程 R 寄存器、每组 S 字节，则 block 数受 `floor(65536/(32·ceil(W/32)·R))`、`floor(32/ceil(W/32))`、`floor(S可用/S)` 和 16 共同限制，忽略分配粒度时仍只给乐观上界。shader-f16 不保证寄存器减半；Dawn/Tint、wgpu/Naga、实际后端编译与 ISA 分别留证。AMD 的 VGPR/SGPR 结果无法认证 NVIDIA 零 spill。`subgroups`、`atomic-vec2u-min-max`、immediates 和 transient attachments 逐项协商。跨 Pass 读回的 MRT、深度和历史保留普通资源。硬件约束见 [Turing 指南](https://docs.nvidia.com/cuda/turing-tuning-guide/index.html)、[WebGPU](https://gpuweb.github.io/gpuweb/) 与 [WGSL](https://gpuweb.github.io/gpuweb/wgsl/)。

## 10. 选型依据与迁移边界

| 参考 | 借鉴机制与 EEngine 边界 |
|---|---|
| [Ylitie 等，HPG 2017](https://research.nvidia.com/sites/default/files/publications/ylitie2017hpg-paper.pdf)、[TinyBVH 遍历](https://github.com/jbikker/tinybvh/blob/58439efd892f6738f7ffc4e7fcf3cd50ecb9a3b2/kernels/traverse_cwbvh.cl) | 节点量化、子掩码、栈和方向排序。WGSL 需独立处理有界内存、实例与 MASK |
| [Nanite](https://advances.realtimerendering.com/s2021/Karis_Nanite_SIGGRAPH_Advances_2021_final.pdf)、[Bevy meshlet](https://github.com/bevyengine/bevy/blob/3818d2003a0f3f1ac4b7ed188a60995cbccfcfcc/crates/bevy_pbr/src/meshlet/cull_clusters.wesl) | 可见性、解析梯度及混合光栅。按本机工作分布求分界 |
| [AMD GI-1.0](https://gpuopen.com/download/publications/GPUOpen2022_GI1_0.pdf)、[GI-1.1](https://gpuopen.com/download/publications/SA2023_RealTimeReflection.pdf)、[Capsaicin GI-1.2](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin/tree/914b91596cd119eda85fbc1d3c7ee6ac391b1452/src/core/src/render_techniques/gi1)、[Lumen](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) | 方向探针、世界缓存、近场命中与远场表示。硬件 RT 查询成本需重算 |
| [HRC](https://arxiv.org/abs/2505.02041)、[Split RC](https://arxiv.org/abs/2607.20384) | 前者主体为二维，后者可作稀疏三维低频竞争方案。OptiX 的结果不能移作 WebGPU 性能证明 |
| [GRIS](https://research.nvidia.com/publication/2022-07_generalized-resampled-importance-sampling-foundations-restir)、[RTXDI](https://github.com/NVIDIA-RTX/RTXDI-Library/blob/b67f61cd0bfa6792acbf5429bb29a68ee5cdd808/Include/Rtxdi/DI/Reservoir.hlsli)、[MegaLights](https://advances.realtimerendering.com/s2025/content/MegaLights_Stochastic_Direct_Lighting_2025.pdf) | 归一化、跨域重评估和可见列表引导。保留隐藏光完整支持域 |
| [Kajiya](https://github.com/EmbarkStudios/kajiya/blob/9fdec0f074f9f822d395f9cfd041b58749e32303/assets/shaders/rtr/temporal_filter.hlsl)、[NRD RELAX](https://github.com/NVIDIA-RTX/NRD/blob/006f37a55a557c80f69a59d883787e37b0f56a9f/Shaders/RELAX_TemporalAccumulation.cs.hlsl) | 双重投影与命中距离。按接收端与反射端分别验证 |
| [FidelityFX FSR 3.1.4](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)（仓内 `passes/fsr3/` · MIT）、[@pmndrs/upscaler](https://github.com/pmndrs/upscaler)（MIT）、[Frozen History](https://arxiv.org/abs/2610.15752) | 移植 4 帧同向振荡、9-tap 薄脊线锁、视角自适应深度去遮挡、8 帧 `rgba32uint` 环形块阴影变化（与几何锁解耦）、`2×2` 历史防振铃及归一化亚像素收敛累加器 `M_t`（独立 `r8unorm` 隔离硬件双线性串扰） |
| [OpenPBR](https://academysoftwarefoundation.github.io/OpenPBR/)、[Cycles 微表面](https://github.com/blender/blender/blob/353a351c3e3f6f25e3f13efb9609c75a44f23aa5/intern/cycles/kernel/closure/bsdf_microfacet.h)、[Filament](https://github.com/google/filament/blob/0b7ed2431b55684822cc4e7686aa57604a57e8c1/shaders/src/surface_shading_lit.fs) | 分层和方向反照率。参考渲染器用于数值核验，按实际 Blender 版本锁定节点语义 |
| [Hillaire](https://sebh.github.io/publications/egsr2020.pdf)、[Wicked Engine](https://github.com/turanszkij/WickedEngine/blob/42f03d3b89adf2afe6087555b8d96e6399a24dd2/WickedEngine/shaders/volumetricCloud_shadow_renderCS.hlsl)、[Dawn indirect 校验](https://github.com/google/dawn/blob/5010325064130190536edd1b9794a80dbd414034/src/dawn/native/IndirectDrawValidationEncoder.cpp) | 云透射和天空 LUT 共源；indirect 验证与分批成本按实际后端测量 |

上述引用用于算法比较与独立对照。实际移植前按[来源账本](../porting/README.md)核对版本、许可、必要阶段及本地变换。验证侧保留对照，生产侧一次切换完整 producer、消费者、缓存键、清空、失败恢复及退休责任。迁移现有语义断言，删除被替代的生产依赖。选择与证据状态见[重构计划 V2](eengine-endgame-refactoring-plan-v2.md)。
