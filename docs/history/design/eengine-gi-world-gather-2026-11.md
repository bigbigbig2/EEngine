---
id: history/design/eengine-gi-world-gather-2026-11
state: history
verifies:
  symbols:
    - engine/src/render/gi/GiRenderer.ts#GiRenderer
    - engine/src/render/gi/GiScreen.ts#GiScreen
    - engine/src/render/gi/GiSurfaceCache.ts#GiSurfaceCache
    - engine/src/shaders/gi/gi_screen.ts#world_resolve
    - engine/src/shaders/native/native_surface.ts#native_gi_irradiance
    - engine/src/gpu/VirtualGeometryResidency.ts#retainQueryGeometry
    - engine/src/gpu/GeometryQueryCut.ts#geometryQueryCut
    - engine/src/gpu/GpuVisibilityKeyAbi.ts#decodeVisibilityKey
    - engine/src/material/AppearanceGraphCompiler.ts#selectAppearanceProductProgram
    - engine/src/shaders/native/native_material.ts#lowerNativeMaterial
    - engine/src/framegraph/GPUCommandContext.ts#observeSubmission
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/assets/geometry-product/GeometryMeshSdfSourceV1.ts
    - tools/gpu-oracle/registry.mjs
---

# GI 重构设计：世界空间辐照场与有界软件追踪

**目标架构：世界空间独立生成辐照，View 做低率 gather，只对少量未决连接请求短段可见性。** B0 已验证离屏光照并否决纯粗距离矩；下文给出 B1 的生产闭环设计，不代表已实现或已批准切换。不是给旧 `world_resolve` 补卡片。执行范围、阈值与进度见 [GI 工作线](../workstreams/gi.md)；现役行为见 [Shading domain](../domains/shading.md)，实测只入 [性能页](../performance/gi.md)。

## 产品合同

| 约束 | 对设计的含义 |
| --- | --- |
| [产品边界](../PRODUCT.md)：桌面 core WebGPU、高几何密度、多个资产与大量实例、以静态场景为主 | 不依赖硬件 ray query；升级画质首先提高真正限制误差的覆盖或采样预算，不复制 Renderer。World 成本允许随有界脏工作集变化，不能随全屏 miss 或所有可见三角形失控。 |
| 自由相机、实时太阳与天空、允许摊销 | 转身不抹掉世界里的红墙或天井；换太阳不能把旧光误标为新光。首个生产闭环至少是正确的太阳/天空遮挡与一次漫反射反弹；少量 transform/material patch 有明确失效语义。 |
| 漫反射优先，质量用用户能看到的失败衡量 | 不接受薄墙背面亮、孔口间接光消失、镜头转动导致大范围变暗、换光持续拖尾。MASK 植被单列，不能以 opaque 的通过代替，也不能无声当实心。粗糙反射允许近似；镜面、透明传输、通用动态/蒙皮与多次反弹不属于首个闭环。首轮不承诺任意局部灯 GI。 |
| 全率 fused NativeSurface、按工作集分档 | 不引入通用 G-buffer、硬件 RT 或常驻双 GI。1080p/DPR 1/60 FPS 是产品目标，不是测得的资格；4 GB 按工作集准入。档位与容量须测整帧 P95、GI 增量、冷启动和峰值，不能用单个 kernel 均值判胜。固定设备与容忍误差见工作线。 |

## 为什么不是续接现有方案

以下从现役提交 `fc80ce20` 的执行路径确认；瓶颈归因仍需用当前构建复测，不从旧工作线继承预算。

| 事实链 | 对重构的意义 |
| --- | --- |
| `RendererCore.ts:3790` 在 GI 开启且材质消费时准备 `GiRenderer`；`GiRenderer.ts:278` 取每 View 的 `GiScreen`，primary View 驱动 World；`:355` 只在主视图按 serial 编码世界更新，光照缓存解析却在各 active View 的 GI 路径内。`FrameProgramLowering.ts:1055` 在 NativeSurface 前读深度/NearestDepth 和历史，输出 D 与 visibility；`:1395` 在 NativeSurface 后、SSR 前捕获上帧输入所需的 HDR。 | 已有 World/View 分层与 FrameGraph 入口可利用，但「World 内容」不等于「由 World 独立产生」。不能把每 View 的更新成本误报成每 World 一次。 |
| `OegPackProductAsset.ts` → `OegPackProductProvider::openMeshSdf`，另有 `WebCookMeshSdf`，都向几何产品提供资产空间的稀疏无符号距离。`GiWorld.ts:233` 复制实例并异步规划；`GiSdfWorld` 分期上传资产砖，`GiSdfClipmap` 按行合成稠密环。`gi_sdf_compose` 对候选取最小距离，不写出命中实例/面；`gi_trace` 手动取 8 个角并可粗层续追。环坐标匹配不足以证明同一格内内容 revision 已更新。 | 资产距离数据仍有价值；不要延续按相机窗口物化稠密世界的契约。世界表示必须回答「可安全前进多少、谁可能被打中、数据属哪个版本」，不能把距离最小值当命中材质。 |
| `GiScreen.ts:706` 已经做队列压缩和 indirect；屏幕 hit 回读上一帧捕获。`gi_screen.ts:1286` 的世界命中也回读上一帧，拒绝后产生参与积分的 `worldUnlit` 零值；耗尽另走世界 L1 缓存或终点重投影，真 miss 才读环境。`:1559` `project` 写世界砖累加器，`GiWorldLighting` 折叠；`:1612` `cache_store` 只写薄表面 probe 的旁路缓存。 | 问题不是少了 miss compaction。现役计算量主要由屏幕 probe 数及 miss 决定，离屏面既无独立 `L_o`，世界缓存也受 View 驱动、可见性信息不足。把更多旧 HDR 喂回去会延续相机/曝光/光照变化的反馈。 |
| `GpuNativeMaterialPublication.ts:472` 产生 `captureRoutes/Directory`，经 `ViewGeometryExecution` 的 `capture` 角色和 `native_card_capture` 写入 `GiSurfaceCache`。`GiRenderer` 在世界准备阶段亦可调用 `GiCardCapture`。没有任何生产命中 shader 读取这些属性；捕获按卡片重放选集，不能只用卡片数量推断几何成本。 | **不补 `card_light` 来兑现旧路线。** 当前是写入闭环而不是光照闭环。卡片键与发布也不能作为新缓存合同：键不含完整实例/材质代际，捕获标记与 GPU 提交需分别对待；原始 baseColor 不是 PBR 漫反射率。`GI_CARD_TEXEL_BYTES` 与三张实际 RGBA8 属性图计价不同，深度另有成本。 |
| `native_surface.ts:215` 起读取 D/visibility；`:799` 按置信度和 AO 混合 diffuse IBL；base 和 coat 环境反射也读 GI，`:815` 生成 SSSR 可扣除的 baseline，`:1251` 经 TemporalSeed 传 reactivity，另有调试视图。`sssr_composite` 是替换而非加和。 | 新 GI 不等于换一张 RGB 图。必须处理光源去重、sky/valid 退路、base/coat 和 SSSR 的一致性，以及时域反应。旧 packed 通道与 scope 编号不是稳定产品。 |

历史性能页的 GTX 1650 Ti c6 记录可用来定位旧 `world_resolve` 与 `worldUnlit` 的组合风险，但不证明当前 HEAD 的耗时，也不是新设备合同。换方向的理由首先是**命中光照来源和工作增长规律**，不依赖旧计时是否重现。

## 路线比较与选择

| 路线 | 端到端得失 | 决定 |
| --- | --- | --- |
| 续接「屏幕追踪 + 稠密 SDF miss + 卡片光照」 | 卡片补了离屏取材，但保留大规模 View 追踪、稠密合成、捕获/标光及缓存多层历史；卡片覆盖和 hit→card 映射还没证明。 | 不续建；只作为现役成本对照。 |
| **世界辐照场优先，低率 View gather** | 光照与相机解耦，更新工作按 probe/脏区配额；共享离屏数据，不每 View 补一套主射线。风险是跨墙插值、极细遮挡、稀疏采样丢高频，以及表面照明成本。 | 首选。允许软件稀疏 SDF 或受限精确几何表示替换 traversal；probe 所有权不随之改变。 |
| 高频屏幕/近世界追踪 + 带方向与可见性的远场辐亮度 | 能保住窗口/近表面的高频光，但额外占 View 射线、方向数据和重建，还要证明交接正确。高频缺口不应先靠提高所有 probe 密度解决。 | 只对特定缺口设验证对照；有同预算显著收益才考虑替换 gather，不并行留生产实现。 |
| 唯一解为离线 lightmap/探针，或全动态三角形/路径追踪 | 前者在全静态光照内容可能最划算，却不能单独满足实时日照；后者更精确但需落实求交/驻留/非均匀材质/降噪总账，不能假定桌面 WebGPU 有 RT 单元入口。 | 不作为首条生产线。有证据再评估 cook 引导或软件 BVH 精确命中。ReSTIR 等是采样策略，不填几何/材质/光照所有权的缺口。 |

**Lumen 可参考的不止软件求交。** Lumen 支持软件和硬件路径。软件 Detail Tracing 在近段查 Mesh Distance Fields，随后用 Global Distance Field；约两米是表示切换，不是射线的总长度。Global Tracing 可用合并场。UE 5.1 的对象网格帮助软件命中找到 Surface Cache，不应把这种命中关联省略。高档 Screen Probe Gather 与有方向的世界辐亮度缓存，和较轻档 Lumen Lite 的 Irradiance Field Gather，是不同的采样/积分取舍。对于 EEngine，先取后者的**世界场摊销思路**，再拿前者验证它确实解得更好的局部问题。Surface Cache 存的是面的出射光，世界场要估的是入射光或半球积分，二者不是同一种缓存；UE 仅参考公开技术材料，不移植源码。

## 目标所有权与接口

```text
Asset/GpuScene ── 资产表、实例、材质/几何版本、驻留租约 ─┐
Sun/Sky ────────── 场景线性光照、环境与光照版本 ──────────┤
                                                        ↓
World GI: 有界几何查询 → 命中表面/遮挡 → 方向采样 → 已发布辐照场
                                                        ↓
Visibility + Depth ────────→ View GI: 真实表面代表点 → gather/重建
                                                        ↓
                        D + 有效性/天空可见度/置信度/响应
                                                        ↓
              NativeSurface → HDR / SSSR baseline / TemporalSeed
```

- **Asset/Scene** 仍负责几何、纹理、实例和材质身份以及租约。World GI 拥有查询工作集、光照估计与瞬态工作；跨 View 共享，priority 可以用需求包围盒，身份不能用 View ID 或像素坐标。直接光 provider 不从 View 的阴影图/HDR 回读离屏光。除非能证明世界位置覆盖和版本一致，不能把现有 View VSM 当任意离屏点的可见性答案。
- **World 查询结果**：以单位长度世界方向、世界米制 `t` 表达；变换到资产空间不重新归一化该方向，或显式把区间和 `t` 转回世界米。`Hit` 表示最靠前且距离误差、实例/面身份、面侧、几何法线可用的交点；需要实际取材时带重心/UV 输入。`ClearSegment` 只证明指定区间无遮挡，供近段交接和有限可见性查询；只有 `Escape` 才表示整条所需路径直到天空边界无阻挡。`Unknown` 记录未驻留、身份不明、长度/步数截断、溢出等原因；遮挡域超出验证盒不自动变成天空。
- **命中照明**：`L_o = L_e + ρ_d × (E_sun + E_sky) / π`；`ρ_d` 是实际漫反射分量，不是 baseColor。几何法线负责偏移、面侧和拒绝穿过几何背面的光；材质法线仅在可用时参与着色。B1 与 `NativeSurface` 的材质/IBL 入口统一为**场景线性 Rec.709 原色、无曝光**：现役在最终写 HDR 时才转 Rec.2020 并乘曝光；不能把 Rec.2020 的 D 当材质工作空间直接消费。`E_sun` 用独立太阳方向及 World 遮挡，`E_sky` 用同一环境和单独计价的有界方向采样；未决的照明查询不能记成已证明的阴影或全亮。显式太阳走 `E_sun` 与接收面现有直接光通路，GI 的 sky 采样不得再积分同一个解析太阳盘；若环境源已包含太阳能量，先拆分或禁用重复来源。`Escape` 贡献接收点的未被挡天空，`Hit` 才贡献面出射光（含一次反弹或自发光）。不读相机 HDR，不把已经反弹的场写回命中照明。
- **World 场产品**：储存按接收法线可取的预积分漫反射 `D(n) = (1/π)∫ L_i(ω) max(n·ω,0) dω`、供点到 probe 判断的方向距离矩、可用样本覆盖与版本。天空可见度用已知 `Escape` 方向的 cosine-weighted 比例估计并记录未决质量，不能从距离矩直接推导。取样同时做场覆盖、距离可见性、法线与该 Probe 位置分类；低置信或无有效探针时降低权重或返回 invalid，不跨墙用最近亮 probe 填满。
- **View 产品**：每个低率 texel 从 winner/depth 选一个真实前景样本，不能平均前后两层造一个不存在的表面。首轮用几何法线，约束邻域共面、相同表面身份或已证明同连续面；深度相近不替代身份。full-rate 着色只做少量重建 taps；不为 GI 默认物化全屏材质或法线。法线贴图与高频法线的近似误差用对照量化，必要时在 B1 讨论廉价的额外 Surface 产品，而不是默认增添 G-buffer。View history 只稳定重建噪声，按表面/范围/数据版本拒斥，不生产 World radiance。
- **NativeSurface 及直接消费者**：保留 `D` 含 `1/π` 的单位，接收端乘其自身 `material.diffuse` 一次，预曝光只在既有着色输出链应用。GI 与 diffuse IBL 按置信度混合，不能叠加；缺 GI 的默认环境分支并非对该表面无阻挡的证明。D 和天空可见度分别校验有效性：有效黑值完整参与，未知不可钳暗 IBL；fallback 最终可能变亮，因此关 GI 回退也要计入画质与时域判例。低率信号从同一合格表面或同一组重建候选得出。base/coat 继续使用同一可解释的环境/局部近似，与 SSSR 中扣除的 baseline **同源同权重**；不要把 D 当物理镜面辐亮度。GI 局部失效时只给正确表面发时域响应；旧的 cache share/历史长度 debug 通道用新事件代替。

## B0：端到端验证模块

B0 在验证侧闭合 `几何/材质 fixture → 有界命中与照明 → World 场 → View D/有效性 → 验证渲染与数值读回`。保留真实可编译的 WGSL、现有 FrameGraph/生产宿主能力，候选不挂公开 GI 开关，不以 CPU 镜像或独立 demo 支持率宣称生产性能。工作线定义具体场景、判据与退出条件。

本节为**一个**决策闭环，而不是五张按环节交付的卡。几何结果由照明消费，照明由场积分消费，场由低率 View 消费；轨迹与现役基线共同约束结论。下文分节仅为依赖与故障定位，首个查询通过不代表已验证架构。整卡如何持续推进、集中验收和何时可判否，见 [B0 模块卡](../workstreams/gi.md#b0可判定的世界-gi-纵切)。

首个纵切用一个有限覆盖盒、固定 probe 地址和每次一个激活的太阳/天空版本；换光用两个连续版本验证。使用真实产品的小资产集检验源数据与 shader 成本；无法用同质量覆盖完整实景时，拆分成本并记录缺证，不以外推数字宣布达标。B0 以固定场/显式状态验证发布，不做生产 streaming，也不依赖时域滤波达成第一轮质量。

### 1. 稀疏追踪与命中表面

1. 先用解析盒/平面构建验证砖，与独立三角形参考对照；再接仓内实际 cooked 资产与非均匀缩放、重复实例、MASK 夹具。CPU 为有限覆盖盒建「粗格/AABB → 非空区域 → 局部资产砖和实例候选范围」，GPU 按射线进入顺序遍历；不照搬 AMD 的运行时 voxelization，不默认重采样整个世界。区分已验证完整的砖目录、带宽截断、已知空区、未驻留页面与 cook 排除的 MASK；`maskExcluded` 的位置缺信息，不因缺砖推断透明。仅当格内完整几何覆盖与空区证据均成立才跳空。索引构建、上传、候选重复和重叠成本单列。
2. 逐样本解码向下量化的无符号距离。用 1-Lipschitz 下界作正确性锚点：资产空间可用 `max(0, max_i(d_i − |p − s_i|) − ε)`，`s_i` 为已知支持点，`ε` 覆盖数值误差；不能把八角插值原值当安全步长。变换后用保守最小尺度转回米，最多推进到当前已认证区间边界。只对当前可能最早命中的有界候选做精确 refinement；若更靠前或等距候选仍未决，不接受后面那个“可着色 hit”。下界退化为零也不能硬加最小步长跨过薄面，应细化或报 `Unknown`。用 reference 锁定误差再测更便宜的下界；如果高比例查询绕不开 refinement，把几何页与成本计入 SDF，不为 SDF 兜底到第二套生产遍历器。
3. 以同样的射线与预算输出覆盖、终止原因和可着色命中比例。稀疏 SDF 只有在端到端省掉几何工作且输出仍足够可靠才成立；若厚薄墙/MASK 与面身份两者不能同时通过，使用固定 `pmndrs/bvh` 的 wide traversal 做**有界验证挑战者**。可从 `VirtualGeometryResidency::retainQueryGeometry` 的 `GeometryQueryCut` 租约调查真实输入，但压缩数据、traversal work、额外页、mask any-hit 和 build/upload 都计入；不恢复旧 `WorldRay` 和它的生产缓存体系。

### 2. 命中照明与场更新

1. 每个 probe 发 `R` 条固定分布的主射线（固定 seed 与 PDF）。用可控材质属性独立输出 `L_o`；主射线命中后生成独立的太阳/天空可见性 work，按 frame batch 限制条数和查询步数。首轮先跑纯太阳/纯天空，再跑两项同开；只在完整已知照明下计为完整辐亮度样本。真实产品验证优先对**准入命中**按材质绑定域分桶求值；无 UV/身份则不可假称材质可用。若取材是瓶颈，再比较命中去重或按需物化属性及其驻留/失效总账。常量属性、平均贴图或 offscreen oracle 不证明生产 PBR/VT；B0 记录可行接法和缺证，B1 切换前必须用真实生产材质闭合。
2. 从均匀球面采样与八面体方向 tiles 起步：距离矩的方向是从 probe 到测试点，辐照的方向是接收面法线。几何距离、光照、天空的有效性分别登记：已知几何命中可进入距离统计，即便该面的照明未知；`Escape` 只在“已证明无阻挡”的有效范围内使用远距离编码。对完整样本用 `Σ L_i max(n·ω,0) / pdf(ω) / (πR)`，对照纯色环境的解析 `D = L_env`。对不完整样本输出已确认贡献（同一分母）和 `已知余弦权重 / 总余弦权重` 用于诊断，首轮不把它当完整 D 喂给终图，避免有偏填补掩盖覆盖不足。天空可见度用独立的 escape 权重和未知权重；未证实部分不是黑。距离矩只提供概率权重，不是穿墙证明：B0 用独立 `ClearSegment` 检查作为验证上界，生产候选须靠低成本侧别/距离门控或显式拒绝；不把逐像素可见性参考的画质归给廉价 gather。墙内或有效覆盖不足的 probe 隔离；若比较偏移，不混旧位置历史。
3. 队列选择按 `脏并且可用 / 新覆盖 / age / View 需求` 分预算，防止仅优先当前镜头导致远端饿死。先控制在固定容量位置及稳定空间键；小移动只补需求，不搬世界状态。World 更新一次/serial；分离只读的已发布数据、当批结果与发布表。View 读图中明确命名的版本，所有 View 对输入代际达成同一选择；不让某个 View 读取正在原地覆写的 payload，不做整张图集逐帧复制。

### 3. View gather 与质量对照

先以每个 2×2 像素组选一个有效 opaque winner 为起点，以同面有效样本占优、深度/位置稳定为排序，最终选实际像素的 key 和位置；不在 resolve 合并前后层。使用 `VisibilityKey + Depth` 求测量点，几何法线用可证明同面的深度差分或从 winner 三角形重建；两者皆不可用时不制造法线。比较这种 1/4 像素数 gather 与更低率/块自适应候选。在所属 probe 格的最多 8 个邻居中按覆盖、同侧和距离矩过滤，再用三线性/法线权重归一采样；全率合成最多取附近低率候选，先拒绝错面而非只选最近深度。薄层或全不合格时返回明确 unsupported；对边缘的额外可见性查询只在验证侧有限抽样，证明收益后再决定生产写域和预算，不给每个低率像素追加世界射线。View resize/传送时拒斥旧样本，World 仍可用。

若主方案通过墙体隔离但丢失小窗/近光反射高频，限于同一验证场景加一个高频对照：短程使用屏幕可见几何或近世界精确候选，可靠 hit 计算该面的 `L_o`；只对已证实近段可通行的路径，在实际交接点按方向查询有覆盖和可见性资格的远场 `L_i`。近段 unknown 不读远场当答案，近段 hit 不再累加远场；禁止拿低阶 `D` 或任意距离外的 SH 值直接填 `L_i`。该对照仍输出同一 D/visibility，并计入额外存储与 View pass；需要完整高路径才能成立则退回选型，不把原型偷偷升级为第二条生产 GI。

**收窄后的候选。** [B0 反例](../performance/gi.md#b0-端到端与实景校准)否决了用粗方向距离矩或最小距离单独认证可见性的做法。保留 World 估计与低率重建；先把有界接收点→探针短段查询作为消歧证据，仍只插值可见 probe 的 D，不把它当成高频 radiance 交接方案。当前 GPU 通路只在验证盒内对选定连接开查询；生产候选如需此步骤，必须先通过便宜的可靠性分类，按显式预算选少量不确定连接，拒绝未确认连接，并在实景评估拒绝覆盖、尾延时与真实材质成本。不把每个低率表面的全部邻居变成追踪任务，也不从小盒计时推导生产预算。

### 4. 事务、失效与释放

| 事件 | 读取和写入必须满足 |
| --- | --- |
| 准入、冷启、异步上传 | 按实际 device/档位同时预算 resident + per-View + staging + IO + 待回收峰值；限制每帧上传、构建和 work list。方案/bindings 携带 source/product/instance/material/light generation；await 返回先验证代际再入帧。就绪前回中性，无伪造历史；未就绪工作可分帧但有状态、原因和首个可用时刻。 |
| GPU publish / abort | B0 固定为「当前帧各 View 读同一已提交快照；当批写独立槽与候选索引，下一帧可读」。依靠同一 queue 的提交顺序和明确的图依赖，提交回调才推进可读版本；不是等 GPU 完成才切读，但旧槽回收须等所有引用命令的最后使用 fence。提交前 abort/supersede 作废候选；只保留仍符合当前输入代际的旧条目。`queue.writeBuffer`/`writeTexture` 不随 encoder abort 回滚，只能写上传暂存或未发布槽；这些写入如果已经排队，不能按纯 encoder abort 立即复用底层资源。 |
| 镜头转动、cut、resize、多 View | 相机只改变调度需求，cut/resize 重置 View 而非 World。新区域先覆盖后读；scroll/reuse 校验空间坐标及 generation，不以环槽号代替身份。每 World 每 serial 一次工作调度/提交，第二 View 只加它的接收端；没有私有 submit。 |
| 几何或材质 patch | 同格内也更新 generation。失效包含旧/新 bounds，以及可能经过这些 bounds 的主射线和太阳/天空遮挡域；实验无法证明闭包时，先按有限验证场的几何/材质 epoch 全域失效，不假称区域失效正确。逐步更新，旧代不伪装可用。Geometry 及遮挡可复用的前提是版本与覆盖相同。 |
| 光照变更 | 环境/光照版本独立于几何，已提交的路径几何能按合同复用，旧辐照不可记作新代。快路径可优先更新急变和可见区域；允许短时不全覆盖，不允许无限期保留旧光。受影响 View 同步拒斥历史。GI 未支持的局部灯不混进计算冒充守恒。 |
| 超限、关闭、设备丢失 | 丢弃超额请求并报原因；现有有效覆盖保留，新缺口不转成 sky。关闭/无消费者不编码 GI、不维持私有帧或请求；停止后台发布，按最后使用 fence 回收，重新开启不能复活陈旧 publication。Device loss 阻止异步旧结果接入新设备，撤销租约后重建或保持中性。 |

### 5. 成本账：总量而非 pass 数

| 成本层 | 账法与最先验证的杠杆 |
| --- | --- |
| World 查询与构建 | `N_residentBricks × bytesPerBrick + 索引/候选/材质映射 + 中转和滞留`；统计脏区 CPU planning、上传字节、GPU 更新、依赖页 IO。旧 `512×512×128×1 B` atlas 是 32 MiB；另有 `5×96³×4 B ≈ 16.9 MiB` 的稠密距离 payload，不含标记和光照。新方案不能只把旧距离成本挪到索引/几何页。 |
| World 更新 | 主查询最多 `U × R`，其中 `U` 是每 batch 的 probe 数，`R` 是每 probe 的主射线数；`S` 是单查询步/节点上限，另限每步候选及每条精确 refinement。阴影与天空追加查询合计最多 `Q`，单查询也有步与候选上限。记录 hit 属性 bins、有效分类、截断阶段、队列高水位、步数尾部和发布数量，防止靠把 hit 推迟为 unknown 美化时间。恢复速度由有资格的槽数、实际发布吞吐及排队年龄决定，不用理论 `U` 冒充发布吞吐。 |
| Probe 内存 | 仅布局算例：按已分配 tile 尺寸计，8×8 `rg16float` 距离 + 6×6 `rgba16float` `D` + 32 B 状态，约 576 B/slot；4096 slots 约 2.25 MiB 逻辑 payload，不含 sky 覆盖、索引、对齐、batch scratch、在途代、分配粒度与额外边界。这个例子非最终布局/容量；检验 f16 距离矩误差并对比 f32。主场加固定批写区/小表，候选超预算时先降工作/覆盖并测质量。 |
| View 与全率合成 | 1080p 内部半宽半高已有 518,400 位置，8 probe 就是 4,147,200 候选访问/视图，尚未计双纹理、重建、历史与 NativeSurface 读取。早拒、稀疏 representative、方向布局/局部性比少一次 dispatch 更值得查；若低率 gather 还是带宽瓶颈，不能仅把 13 pass 换成若干个重采样 pass。 |
| 光照、绑定与整帧 | 分开记录命中分类、Group/BindingSet、实际材质和 VT、sun occlusion、场发布、View 与 NativeSurface 差额。统一算整帧 GPU P95、GI 开关差额（匹配其他效果）、冷启动、更新尾延时、多 View、最大同时驻留。实际布局逐 pass 统计 storage/uniform buffer、sampled/storage textures、samplers、group、binding size 对齐及 workgroup/dispatch 尺寸；当前 `RendererCore` 因虚拟几何至少请求 16 个每阶段 storage buffer，不以假定八个或可选特性替代 `device.limits`。无 subgroup/f16 专项时同一语义；不为 specialization 另建 owner。 |

## B1：生产闭环设计

**选择**：用现有资产空间 SDF 做可证明的跳空，必要时从同一查询的真实叶几何确认首交；World 用方向辐照场摊销光照，View 用表面约束与有界近段消歧。B0 的解析平面及 CPU 重采样只是对照，并非生产输入。若 SDF 为识别命中而付出的精化、双驻留或未决覆盖不合算，B1 在验证侧用宽 BVH 替换**整个查询内核**做同合同对照；选一个进入生产。SDF 不是必须保住的既有投入。

### 生产帧图与写域

```text
Cooked Product / GpuScene / VT                   环境 owner
   资产页 + 实例/材质发布 + 代际/租约         Sun/Sky snapshot（无曝光）
                      └───────────┬──────────────┘
                                  ▼
 World Update · 每 World 每 serial 至多一次，有需求/预算才运行
   准入 → 选脏 probe → 查询/精化 → 命中材质/遮挡 → 积分写候选槽
                                  └── 提交后供后续 serial 消费

 主可见性（最终 winner/Depth）          本 serial 冻结的已提交 World 快照
                  └──────────────────────┬──────────────────────┘
                                         ▼
 View Gather · 每 View：2×2 真表面 → 探针分类 → 可选短段 → 低率 D/状态
                                         ▼
 NativeSurface · 全率身份/平面校验 → 漫反射替换、环境反射基底/时域响应
                          ├─ HDR + 同源 baseline → SSSR
                          └─ TemporalSeed → 现有时域链
```

`RendererCore` 只准备 `Scene/World` 和该帧冻结的 View 输入。World 更新依赖 Scene 和环境发布，不读 View depth/HDR；收集 View 对覆盖的需求可以跨帧，主相机不拥有 World。World 与 View 的粗粒度节点分别下沉到 FrameGraph；宏节点内只按真实写后读依赖组织 queue/kernel，不承诺 pass 数。GI 无正式消费者则不建图。`D`、支撑度/sky/响应和低率代表面信息由 GI 拥有；`NativeSurface` 仍是唯一 opaque HDR writer。删旧 HDR capture 节点而不是给它换源。FrameGraph 只在 SSSR 仍要求时保留共享 GI/SSSR 的原 `NearestDepth` producer。

### 世界几何、材质与光照

| 边界 | B1 实现合同 |
| --- | --- |
| 工作域与驻留 | `GeometryMeshSdfSourceV1` 的资产页保持原格式；运行时按 World 工作集建稀疏区块的实例贡献索引，不再合成密集距离窗口。索引按实例当前 world bounds 与保守误差覆盖，保留遮挡域（含离屏投影者）与空/未知区分。用 `geometryQueryCut(..., "exact")` 对少量相关资产/区域请求叶页，依赖现有 streaming owner，不在帧中构造/等待目录。`VirtualGeometryResidency::retainQueryGeometry` 只免顶点/索引 payload 全复制；目录会分段并另分配，页会被钉住，段绑定、IO 和滞留都入账。精确是相对于该 Product 的叶几何，不等于未量化源网格。 |
| 首交身份与查询 | 遍历前进距离满足 B0 证明，应用实例逆变换时保留世界米制 `t`，保守处理量化/非均匀缩放、镜像绕序和双面几何。稀疏砖只用于前进/缩小区间；使用受限叶候选精化，回传 Product slot/generation、绑定代、实例身份及版本、叶簇/局部 primitive、重心、几何面侧与距离。经 GpuScene/Native 发布解析 material，不用 View 的短寿命 `VisibilityKey` 或砖 ID 当 World hit。查询不能跳过更近的未知候选，未就绪目录、候选/步骤溢出和身份不明明确为 `Unknown`。积极退化只减预算，不把截断变成 `Escape`。 |
| MASK 与遮挡 | Opaque 可在确认最近有效面后结束。MASK 分离「找候选 → alpha/cutoff → 接受或从该面后继续」；跨越 rejection 需保留区间和几何误差，限制续追次数，不能将第一面被裁切直接当天空。复用 `nativeMaterialCoverageProgram` 的 alpha 语义、材质 UV/变换与 cutoff，光线不沿用屏幕 hashed-alpha 随机判据。Cook 的 `maskExcluded`（无覆盖）不是透明。太阳/天空遮挡和局部段查询也用同样的 any-hit MASK 语义；缺页/续追额度耗尽意味着未知，已知遮挡才是零。透明/蒙皮不在 B1 的场景资格内，明确记录不支持，不使用 opaque 代理悄悄通过。 |
| 取材 | 在 `GpuNativeMaterialScene`/publication 的既有数据域解析实例参数及 `(Program, BindingSet)`，为命中派生只包含 alpha/漫反射率/自发光及必要法线的 `selectAppearanceProductProgram`→`lowerNativeMaterial` 求值变体；复用材质常量、采样器映射和 PBR 漫反射定义。先分桶准入工作，再间接执行，禁止 ray lane 动态解释材质。几何插值使用重心，向采样 callback 提供由射线足迹及三角形 world→UV 雅可比推得的显式梯度/LOD；采用夹断的保守足迹，退化 UV、grazing、材质图的 View/非局部依赖不可直接复用屏幕输入。VT 复用共享页表与可用 mip 的契约，反馈需出自受预算的世界需求，不复用屏幕中心或调试反馈；可用的后备 mip 按真实图像误差验证，阻断 alpha 结论的缺页不视为 clear。先证明已有反馈/发布可接入；若需改外部材料或 VT 契约则停问。 |
| 世界照明 | 复用 `RendererCore` 当前物理环境/原始 authored radiance 入参及现有环境采样数学，绑定到同一照明快照；距离阈值、世界位置和相位按同一空间约定。World 命中点用同一有界查询验证太阳和有限采样天空；太阳可按估计零漫反射率省查询，emission 不随遮挡归零。需要使用 View VSM 的方案不成立：`OpaqueDirectionalLightPass` 是当前 winner 的直接光产品，不证明离屏可见性。B1 不做 GI 多反弹，也不把 View 阴影、曝光或 HDR 作为材质/照明输入。 |

**场写域。** 从规则稀疏局部格（稳定世界键而非镜头格）选当前有需求、已驻留及过期的 probe，用 deadline/age 给远离相机的有效请求保底。按方向存八面体预积分 D（查询方向为接收法线）、距离矩（查询方向为探针→接收点）、天空和各自有效权重。距离矩以确定的有效范围归一化，`Escape` 的距离可参与统计但不能为超出该范围的接收点担保。B0 的六面场可保留作对照，不是生产表示。比较的是同错误门槛下的成本；距矩不给几何确证，未知样本不给满置信度。第一版分清 `已知零 / 有效 / 无效 / 独立天空可用`，对未取得完整资格的 D 走中性分支，不缩小分母填亮。不要以清空旧光之后连续数帧回退蒙混换光验收。

**有界 GPU 工作的衔接。** 先按实际 probe 需求生成主查询；只有准入的潜在 MASK 才进覆盖队列。遇透明 reject 时将恢复游标、原 ray id 与当前区间写 continuation，用有最大轮数的 indirect 批推进；尚未结束的 lane 仍是 `Unknown`。已确认普通 hit 才产生材质和照明 work；太阳/天空 any-hit 复用遮挡查询机制和 alpha 语义，单独保证阶段容量。GPU 内建计数/indirect 参数和固定消费者序列，不用 CPU 回读决定当帧轮数。超限和 continuation 失败均按原 ray id 写无效信号，不悄悄少写样本。起始可按 Product/geometry bank 分段绑定，若同 ray 横跨多个目录段，最终只接受全部必需段已比较得到的最早有效面，未覆盖更近段不得落入「已确认」队列；性能量化包含跨段合并。

### View 连接判定与合成

1. **入场。** 从最终 `VisibilityKey + Depth` 和冻结的帧几何绑定恢复代表像素；按 2×2 中有效且同侧支持最多的表面选择实际像素，平局固定像素顺序。`GpuVisibilityKeyAbi` 的实例/descriptor/primitive 只在该帧快照有意义；不把原 key 留作脱离租约的时域身份。通过 `native_surface_frontend` 的 winner 解析/位置求值重用已有几何，与 NativeSurface 同一深度约定；不加全屏法线/材质缓冲。
2. **三级分类。** 在最多八个邻近 probe 内先做 epoch、位置和覆盖、同侧检验，剔除不合格 probe（不是判定物理遮挡）。其余连接分已确认 clear、已确认 blocked、待定。`Clear` 初始仅从足够保守的证据授权，例如短段完全落在同代、完整覆盖的空区内，且不需要越过未认证边界。首版用有限格交段和局部保守占用作为快路径。接收点天然靠近面，**不能只用粗格是否非空**：末格如果仅被接收面的候选包围盒占据，也必须验证端点前的区间（例如交保守局部包围盒，不相交才跳过；收端自身相交只在误差范围和同一表面下排除）。否则判未决，并单测末格造成的请求率；不能靠加大 offset 穿过薄面。视线相似、同墙侧或距矩权重高都不能单独判 clear。距矩可以给未决候选排序；持久复用的段只有在端点（或已证明不变的包络）、探针位置和相关代都匹配时才可复用，初版不量化端点换错误命中。
3. **有界消歧。** 只把预权重最高的少量未决连接（起始每代表最多一条）写到 GPU compact work list；按低率像素/块及 View 分配预算，记录请求、入队、拒绝与饥饿情况；溢出保留为未决。用同一选定 World tracer 做 `probe→receiver` 有限段，端点偏移要经薄边判例；仅返回 `ClearSegment` 的合格邻居进入归一化。预算不足时当前像素只从已确认邻居估计（不足则 invalid）；不临时发全屏补射线。多个 View 共享 World，却有各自的 View 成本和总预算，不能靠重复 World update 找回遗漏。
4. **低率发布与全率消费。** D 与 `skyValid`、coverage、代表面身份/视深/几何平面、局部 reset 绑定为同一版本。全率先查自属 tile 再查附近至多四个低率候选（总 tap 上限固定），先按 winner、平面与法线交叉校验；零支持不能扩大到隔墙样本。`NativeSurface` 漫反射输出 `mix(现有 diffuse IBL, D × receiverDiffuse × materialVisibility × contact, weight)`；`weight` 对无效为 0，对完整可信（包括有效黑）为 1；低置信只能对已通过有效性检查的样本调整。`contact` 只作用未表达的近接触项，AO 不重复积分；只有独立合格的 sky 语义才可调环境退路。base/coat 保持与 SSSR baseline 同源同权重；GI 只是低频环境近似，不增加镜面 GI 层。向 TemporalSeed 发按有效表面对齐的 reset/响应；若半率时域必要，历史携带表面连续性与 World 的兼容性证明，不反向给 World 写光。没有 GI 都走现有中性资源及同一材质程序。

### 多视图事务、容量与失效

- **稳定帧**：`f` 的所有 View 绑定已提交的同一 World snapshot；World 只写不被任何在途消费者引用的槽和候选索引。提交前不改变已提交映射；`GPUCommandContext.observeSubmission` 的 submitted 钩推进下一 serial 的 publication，不等 GPU 完成才发布读权（同队列有序）；等最后一次读取/写入 fence 才许可复用。只改本批槽、分片目录/索引，不每帧复制大 atlas。不为 GI 私自 `queue.submit`，不从本帧 GPU 回读驱动调度。
- **事件帧**：resize/cut 重置 View 的有限历史或表面产品，World 保留稳定区域。灯和环境以显式输入版本驱动，变化后优先更新正在消费的脏 probe；无资格的旧光不冒充新代。几何、MASK、材质或 VT 的内容版本需覆盖最先可能受影响的主射线和遮挡依赖；不能证明空间受影响域时保守让该有限 World 的已发布样本失效，并计恢复成本。只有记录了完整依赖才可更细粒度复用；双 View 共享失效代际。
- **抢占/关闭**：Device、产品、几何、材质 epoch 随每次异步请求携带，上传超期作废。`abort` 回退未提交候选，已排队的 staging 写仍等 fence；提交失败与 device lost 作废/poison，拒绝把 rejected fence 当作成功回收。disable、profile 改变、world/view dispose 停新工作并释放绑定租约，不维持双 atlas 作永久兜底。未支持、未覆盖或超限有可观测状态，功能退路是中性绑定，不是旧 GI。

### B1 成本账与移植验据

| 边界 | 先核算什么 |
| --- | --- |
| World/查询 | 固定 `U×R` 主射线、`Q` 照明射线、每射线区块/节点/精化/MASK 续追、每帧几何页与冷构建上限；分别量 hit、有效着色、unknown 分布与尾部步数。基础版逐 pass 核算目录段/四个 shared geometry banks、实例与请求/输出 storage buffers；不把命中求值的材质、VT bindings 同时塞进 traversal layout。 |
| View 与第三类工作 | 1080p 2×2 上限 518,400 代表，最多约 415 万候选访问/视图（推算）。候选访问不是射线许可；`V` 条短段上限按 **World/帧与 View** 同时限额，单列短查询、拒绝覆盖与全率采样带宽。测 0%/高不确定率和双 View；若多视图超限只限新需求，不复制 World 或放宽几何证明。 |
| 实际绑定与峰值 | 用 `RendererCore` 现有 core WebGPU 档（因虚拟几何至少请求每阶段 16 个 storage buffers），逐 compute/layout 统计实际绑定可见性、使用字节、动态 offset、纹理格式/尺寸、indirect 范围与工作组。计算峰值含钉住的额外页、目录、候选与 retired 槽、主/追加 work scratch、PSO/binding 变体和 View；原生产开关 off 不留 GI 页或工作。特性超限拆剖面/改布局或拒绝，不做隐式跨 ABI 或截身份。 |
| Donor 验据 | 固定 [账本](../porting/renderer.md#6-全局光照) revision；先建立上游同输入的核级对照，再将数据/语义适配到本地，最后以真实消费验收。Brixelizer 只择层级/跳空/局部 traversal 核，距离下界、缺页与真实 hit 自行闭合；`pmndrs/gi` 优先复用八面体编码/采样、积分和调度核，去掉给已证遮挡项的权重 floor；`pmndrs/bvh` 作为预算/身份触发的宽 BVH 验证候选，需保留 tinybvh attribution。B0 原型和公开 Lumen 材料不宣称源代码采用。 |

## B1 修订（2026-11-26，已批准）：概率可见性 + 误差闸门

**修订原因。** B1 隔离候选在 Sponza（GTX 1650 Ti、1080p、518,400 低率 tile）已闭合查询成本与场覆盖范围，但「逐连接证明可见」的合同在规模上不可满足，见 [B1 实景归因](../performance/gi.md#b1-候选部件证据)：

| 已做 | 结果 | 结论 |
| --- | --- | --- |
| 叶三角形预解码缓存 | World 每 8,192 射线 83–146 → 13–22 ms；BVH4 再快约 10%，噪声内 | 瓶颈是现解码，不是树宽；BVH4 不采用 |
| 4³ 单格 → 4 级 8³ clipmap（0.5 m 起） | `outsideField` 12.5 万 → 1.9 万 | 场范围不再是瓶颈 |
| DDGI 式重定位 + 三角形精度空区证书 | 有效 tile 611（0.12%） | probe 质量改善有限 |
| 跨轮累积 + 支持度加权 gather | 有效 tile 约 18.9 万（36%）；剩余约 31 万全部是 `needsLink` | 空区证书在接收面附近天然退化；短段 4,096/帧与 31 万待证差两个数量级 |

根因：接收点贴在表面上，任何保守空区都会被接收面本身或相邻面裁小；有界短段无法覆盖整屏。成熟方案（DDGI、Lumen 的 probe/radiance cache 层）都不逐连接证明可见性，而以概率可见性加偏移、重定位与背面处理压漏光，并用画质门槛验收。

**修订合同（替换上文「View 连接判定与合成」第 2–3 条与「场写域」中对距矩的限制）：**

1. **概率可见性为默认。** 每 probe 每方向格存距离一/二阶矩（DDGI 八面体距矩，`pmndrs/gi` 编码/采样核，去掉对已证遮挡项的权重 floor）。View 对 8 角 probe 按 三线性 × 切比雪夫可见度 × 背面权重 × 支持度 归一化；接收点按法线与视线偏移（DDGI `normalBias/viewBias`，按格距缩放）。空区证书保留为**加速与确证**：证书覆盖的连接直接取满可见度。
2. **短段只给高风险连接。** 标记条件：切比雪夫方差高、相邻角可见度分歧大、或接收点落在已知薄几何附近（证书裁剪距离 < 格距的 1/4）。预算 `V` 不变，按风险排序；未能查询的高风险连接只降权，不拒绝整 tile。
3. **正确性由画质闸门验收，不由每连接证明。** 沿用工作线已登记门槛：封闭暗侧额外漏光 ≤ 明侧 2%，离屏 RGB 误差 ≤ 量程 10%，小窗开闭增量误差 ≤ 20%，稳定 ROI 有效覆盖 ≥ 95%。B0 的薄墙/小窗/窗外遮挡判例转为该合同的必过回归：距矩误收的那一例必须由偏移 + 高风险短段修正，否则本修订不成立。
4. **部分支持。** 方向格按累积有效权重归一化，置信度 `min(w,1)` 传到 `NativeSurface` 与 IBL 混合；未知不当黑，未证部分退 IBL（已在候选实现）。

**World 更新模型。** 4 级 × 8³ = 2,048 probe 的相机 clipmap，按世界稳定键滚动（相机移动只重定位边缘层）；每帧固定预算 `U` probe × 128 射线，优先级 = 新进入 > 需求且过期 > 年龄，长期累积上限 4 轮。现测每 64 probe 约 5 ms（含重定位与照明），因此：

| 档 | 每帧 probe | 估 World ms | 全场一轮 | 冷启 2 s 内可达 |
| --- | ---: | ---: | ---: | --- |
| 起始 | 32 | ≈2.5 | 64 帧 ≈ 1.1 s | 一轮，支持度 ≈1 |
| 上限 | 64 | ≈5 | 32 帧 ≈ 0.5 s | 约 2 轮 |

冷启闸门（≤ 2 s 达到覆盖）在起始档可达；**换光 ≤ 0.5 s** 只在上限档或「换光时仅重算照明、复用几何命中」时可达——后者需缓存主命中（每 probe 128 × 192 B，全场约 48 MiB，超出 96 MiB 预算一半），故首版换光改为分级：0.5 s 内首个非中性结果、2 s 内回到误差带，按卡内「门槛变化一次确认」规则登记。

**近场细节。** 0.5 m 格距不表达接触阴影。首版沿用现有屏幕 AO 对 GI diffuse 的调制（`giContactOcclusion`，已在 `NativeSurface`），不新增屏幕追踪；若漏光/接触 ROI 不过闸门再评估只做可见性、不读 HDR 的短屏幕追踪。

**被否决或冻结：** BVH4 查询内核（收益在噪声内，留验证侧不入生产）；资产 SDF 跳空（BVH+缓存下只省 0–4 ms，多 5.9 MB，待新合同下 unknown 影响复测后决定删除）；逐连接证明 + 全屏短段（规模不可满足）。

**仍未变：** World 不读相机 HDR；`Unknown` 不当 `Escape`；同 serial 一次 World、多 View 共享快照；单一生产 owner 一次切换、删旧链；不改外部 ABI/材质语义。

### B1 生产接入（2026-11-26，用户选定方案 2：按 clipmap 域请求几何）

**几何租约（唯一改动的通用驻留契约）。** 每个 Product 一个 `GeometryQueryWorkingSet`，域 = 最粗级 clipmap 外包盒 ×1.5（滞回），体素 = 该级格距，receiver = 相机。延迟回读 cut 交现有 streaming 拉页；cut 全驻留后在后台 `retainQueryGeometry` 新租约并建新 `GiSceneQuery`，帧边界整体换代，旧租约 fence 后释放。`GiSceneQuery` 增加租约域盒：射线离开已租约域报 `Unknown`（`GI_QUERY_MISSING`），未驻留几何不当通畅。只在相机离开内区时换代；换代换 epoch 但保留 placement 并以旧场为历史种子，避免每次回到冷启。

**Owner 与调度。** `GiRenderer` 对外 API 不变（`RendererCore`/`FrameProgramLowering` 调用不变），内部以 `GiWorldField` + `GiViewGather` + `GiSceneQuery` + `GiSceneMaterials` 替换 `GiWorld`/`GiScreen`。每帧 32 probe 固定预算；同 serial 仅主 View 编码 World，其余 View 读同一快照 gather。太阳/环境事件换 epoch：0.5 s 首个非中性结果、2 s 回误差带。

**FrameGraph / NativeSurface / 消费者。** 沿用 GI pass 节点：写 D、visibility，binding 19 改为真实 identity，`giWorldCandidate` 分支成为唯一 GI 分支。visibility 通道：r 天空可见度、g 时域 reactivity（TemporalSeed）、b 高风险标记、a 置信度。SSSR baseline 同源 D 不变，以现有 SSSR/Native 回归确认。删除 GI U1 前帧 HDR 捕获节点与 GI 独有 NearestDepth 依赖（保留 SSSR 的 `NearestDepthPyramid`）。

**验收（完成后一次跑）。** tsc；B0/B1 全部判例 + `gi-b1-leak`；新增生产判例（`Renderer` 开 GI 渲 Sponza：稳定 ROI 覆盖 ≥95%、冷启 ≤2 s、换光分级、漏光 ROI）；同构建 on/off 整帧 P95 与 GI 增量；SSSR/Native/TemporalSeed 回归。通过后按下节清单删旧链，并更新工作线/日志/性能页/来源账本。

## 生产替换与遗留清单

B0 不动生产默认路径。B1 允许构建和验证一条完整候选，但**接入真实材质/真实消费者并满足工作线闸门之前不切默认**。完成后在同一模块提交集内原子迁移、删旧 owner，不留下运行时双路或适配桥；失败回验证侧改设计，回退用 Git。B0 中卡片捕获的 `Native raster coverage requires a scalar alpha output` 是现役 GI-on 基线失败，不把隔离诊断当原样基线；B1 切换会删除那个未消费的独有 capture 分支，但必须回归仍共用 alpha helper 的主可见性与 VSM，而不是删共享能力或放松 alpha 合同。

| 边界 | 处理 |
| --- | --- |
| 调用与跨效果合同 | 留 `RendererCore` composition root、FrameProgram 生产/消费顺序、开关与质量档语义、中性绑定、帧间/多 View 生命周期、全率 fused 及 SSSR 能量替换。必要时新命名/ABI 但一处切换，`globalIlluminationEvidence` 改为 coverage/unknown/committed age/预算及状态；同步 Debug、DevTools 范围及示例就绪判断。 |
| View 旧主链 | 删除 `GiScreen`/`gi_screen` 旧射线与侧缓存、前帧 HDR 捕获节点和纹理、时空投影/旧统计、GI 独有的 NearestDepth 读依赖（如最终技术不需要）；保留 **SSSR 的** `NearestDepthPyramid`。可复用语义和必要数学，不保留老 pass 或逐射线类别的兼容实现。 |
| World 旧主链 | 删除由屏幕喂养的 `GiWorldLighting` / `gi_world_lighting` 旧 SH 缓存与读写 ABI，删旧稠密 `GiSdfClipmap`/行计划/旧合成和相应 tracer 路径。不整套搬运 `GiRenderer`/`GiWorld` 的调度。环境采样若复用，迁出旧 cache 绑定层再删旧 owner；`GiSdfLayout`、砖解码和 `GiGpuOwner` 的通用部分按契约复核才留，`GiSdfWorld` 不得包成第二个世界 owner。 |
| 卡片写入链 | 删除 `GiSurfaceCache`、`GiSurfaceCacheLayout`、`GiCardCapture`、`native_card_capture`、仅供 GI 的 capture directory/routes、特殊 Capture 可见角色/顶点分支及预留 scope/类别。检索唯一消费者后删除；保留 `native_coverage`、正常 Native material/bin/geometry 和透明路径。若 B1 以后证据证明缓存命中属性划算，另按真实 hit identity、脏面积、几何工作和读侧设计最小存储，不续用现有整套卡片。 |
| 共享资产与回归 | 保留 OEGPACK 7 SDF 段、Native/WASM cook 契约、Product 数据及通用几何驻留。若最终不用该资产产品，再单独按全部消费者、格式兼容和产物收据审批退出。迁移 `engine/tests` 与 `tools/gpu-oracle/registry.mjs` 中仍有效的能量、天空/薄墙、运动、换光、容量、toggle/fence 断言；退休 `gi-screen-equivalence` 的旧 kernel 位级等同、旧 pass/scope、卡片布局断言和仅依赖旧 owner 的 `gi-visual` 诊断，保留真实场景机位与时间序列价值。现存源码注释中的旧设计路径随 owner 切换清理；共享 cooker 头改指格式规范时须按规则维护产物收据。 |

## 来源与复用边界

具体 revision、函数、许可与拟接入边界见 [Renderer 来源账本](../porting/renderer.md#6-全局光照)。优先核对并移植 AMD 稀疏 traversal 或 `pmndrs/gi` 的必要采样核，而不是另写一套等价基础代码；距离量化、薄墙语义、栈/绑定、数学或 WebGPU 能力不符时把差异和本地限界写进账本。`pmndrs/bvh` 是精确挑战者的候选；Bloom/Godot 说明卡片/离线各自适用边界，不是下一阶段施工项。只有有效 shader/独立数值对照/真实生产消费成立才提升采用声明。
