---
id: design/eengine-gi-world-gather-2026-11
state: current
verifies:
  symbols:
    - engine/src/render/gi/GiRenderer.ts#GiRenderer
    - engine/src/render/gi/GiScreen.ts#GiScreen
    - engine/src/render/gi/GiSurfaceCache.ts#GiSurfaceCache
    - engine/src/shaders/gi/gi_screen.ts#world_resolve
    - engine/src/shaders/native/native_surface.ts#native_gi_irradiance
    - engine/src/gpu/VirtualGeometryResidency.ts#retainQueryGeometry
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/assets/geometry-product/GeometryMeshSdfSourceV1.ts
    - tools/gpu-oracle/registry.mjs
---

# GI 重构设计：世界空间辐照场与有界软件追踪

**首选验证架构：光在世界空间生成和更新，View 只负责低率采样与跨边缘重建。** 先证明离屏反弹、薄墙遮挡及整帧收益，再决定是否把短程精确追踪加回采样路径。不是给现有 `world_resolve` 补一层卡片，也不是已经批准上线。执行范围、阈值与进度见 [GI 工作线](../workstreams/gi.md)；现役行为见 [Shading domain](../domains/shading.md)，实测只入 [性能页](../performance/gi.md)。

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
- **命中照明**：固定场景线性 Rec.2020，`L_o = L_e + ρ_d × (E_sun + E_sky) / π`；`ρ_d` 是实际漫反射分量，不是 baseColor。几何法线负责偏移、面侧和拒绝穿过几何背面的光；材质法线仅在可用时参与着色。`E_sun` 用独立太阳方向及 World 遮挡，`E_sky` 用同一环境和单独计价的有界方向采样；未决的照明查询不能记成已证明的阴影或全亮。显式太阳走 `E_sun` 与接收面现有直接光通路，GI 的 sky 采样不得再积分同一个解析太阳盘；若环境源已包含太阳能量，先拆分或禁用重复来源。`Escape` 贡献接收点的未被挡天空，`Hit` 才贡献面出射光（含一次反弹或自发光）。不读相机 HDR，不把已经反弹的场写回命中照明。
- **World 场产品**：储存按接收法线可取的预积分漫反射 `D(n) = (1/π)∫ L_i(ω) max(n·ω,0) dω`、供点到 probe 判断的方向距离矩、可用样本覆盖与版本。天空可见度用已知 `Escape` 方向的 cosine-weighted 比例估计并记录未决质量，不能从距离矩直接推导。取样同时做场覆盖、距离可见性、法线与该 Probe 位置分类；低置信或无有效探针时降低权重或返回 invalid，不跨墙用最近亮 probe 填满。
- **View 产品**：每个低率 texel 从 winner/depth 选一个真实前景样本，不能平均前后两层造一个不存在的表面。首轮用几何法线，约束邻域共面、相同表面身份或已证明同连续面；深度相近不替代身份。full-rate 着色只做少量重建 taps；不为 GI 默认物化全屏材质或法线。法线贴图与高频法线的近似误差用对照量化，必要时在 B1 讨论廉价的额外 Surface 产品，而不是默认增添 G-buffer。View history 只稳定重建噪声，按表面/范围/数据版本拒斥，不生产 World radiance。
- **NativeSurface 及直接消费者**：保留 `D` 含 `1/π` 的单位，接收端乘其自身 `material.diffuse` 一次，预曝光只在既有着色输出链应用。GI 与 diffuse IBL 按置信度混合，不能叠加；缺 GI 的默认环境分支并非对该表面无阻挡的证明。D 和天空可见度分别校验有效性：有效黑值完整参与，未知不可钳暗 IBL；fallback 最终可能变亮，因此关 GI 回退也要计入画质与时域判例。低率信号从同一合格表面或同一组重建候选得出。base/coat 继续使用同一可解释的环境/局部近似，与 SSSR 中扣除的 baseline **同源同权重**；不要把 D 当物理镜面辐亮度。GI 局部失效时只给正确表面发时域响应；旧的 cache share/历史长度 debug 通道用新事件代替。

## B0：最小闭环验证设计

B0 在验证侧闭合 `几何/材质 fixture → 有界命中与照明 → World 场 → View D/有效性 → 验证渲染与数值读回`。保留真实可编译的 WGSL、现有 FrameGraph/生产宿主能力，候选不挂公开 GI 开关，不以 CPU 镜像或独立 demo 支持率宣称生产性能。工作线定义具体场景、判据与退出条件。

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

## 生产替换与遗留清单

B0 不动生产默认路径。B1 进入条件：有可读的技术/性能证据，命中表示及照明路线可承受真实 PBR/VT，且所有 FrameProgram/NativeSurface 直接消费者已确定。B1 先在验证侧闭合、一次切换后删除旧 owner；不是上线后长期双跑。若低率方案不够好，验证短程挑战者后选一个 gather；若都不合格，留下失败证据并重新选型，不以旧桥接宣布重构成功。

| 边界 | 处理 |
| --- | --- |
| 调用与跨效果合同 | 留 `RendererCore` composition root、FrameProgram 生产/消费顺序、开关与质量档语义、中性绑定、帧间/多 View 生命周期、全率 fused 及 SSSR 能量替换。必要时新命名/ABI 但一处切换，`globalIlluminationEvidence` 改为 coverage/unknown/committed age/预算及状态；同步 Debug、DevTools 范围及示例就绪判断。 |
| View 旧主链 | 删除 `GiScreen`/`gi_screen` 旧射线与侧缓存、前帧 HDR 捕获节点和纹理、时空投影/旧统计、GI 独有的 NearestDepth 读依赖（如最终技术不需要）；保留 **SSSR 的** `NearestDepthPyramid`。可复用语义和必要数学，不保留老 pass 或逐射线类别的兼容实现。 |
| World 旧主链 | 删除由屏幕喂养的 `GiWorldLighting` / `gi_world_lighting` 旧 SH 缓存与读写 ABI，删旧稠密 `GiSdfClipmap`/行计划/旧合成和相应 tracer 路径。不整套搬运 `GiRenderer`/`GiWorld` 的调度。环境采样若复用，迁出旧 cache 绑定层再删旧 owner；`GiSdfLayout`、砖解码和 `GiGpuOwner` 的通用部分按契约复核才留，`GiSdfWorld` 不得包成第二个世界 owner。 |
| 卡片写入链 | 删除 `GiSurfaceCache`、`GiSurfaceCacheLayout`、`GiCardCapture`、`native_card_capture`、仅供 GI 的 capture directory/routes、特殊 Capture 可见角色/顶点分支及预留 scope/类别。检索唯一消费者后删除，不能动共享 Native material/bin/geometry 或透明路径。若 B0 证据证明缓存命中属性划算，重新按真实 hit identity、脏面积、几何工作和读侧设计最小存储，不续用现有整套卡片。 |
| 共享资产与回归 | 保留 OEGPACK 7 SDF 段、Native/WASM cook 契约、Product 数据及通用几何驻留。若最终不用该资产产品，再单独按全部消费者、格式兼容和产物收据审批退出。迁移 `engine/tests` 与 `tools/gpu-oracle/registry.mjs` 中仍有效的能量、天空/薄墙、运动、换光、容量、toggle/fence 断言；退休 `gi-screen-equivalence` 的旧 kernel 位级等同、旧 pass/scope、卡片布局断言和仅依赖旧 owner 的 `gi-visual` 诊断，保留真实场景机位与时间序列价值。现存源码注释中的旧设计路径随 owner 切换清理；共享 cooker 头改指格式规范时须按规则维护产物收据。 |

## 来源与复用边界

具体 revision、函数、许可与拟接入边界见 [Renderer 来源账本](../porting/renderer.md#6-全局光照)。优先核对并移植 AMD 稀疏 traversal 或 `pmndrs/gi` 的必要采样核，而不是另写一套等价基础代码；距离量化、薄墙语义、栈/绑定、数学或 WebGPU 能力不符时把差异和本地限界写进账本。`pmndrs/bvh` 是精确挑战者的候选；Bloom/Godot 说明卡片/离线各自适用边界，不是下一阶段施工项。只有有效 shader/独立数值对照/真实生产消费成立才提升采用声明。
