# EEngine 全引擎架构重构总设计书

**版本：全局架构设计 v1.2.2（第一段返工、现役源码收敛版）**
**性质：唯一现役全引擎重构设计及第一段实际源码状态；不是性能/产品准出报告或下一阶段授权。**
**源码起点：** `70e3bb917`（第一段开工前 master），`f34899428`（初次结构切换及构建检查后、此次返工前）；第2节仍记录原 `dd65c417c` 源码与历史实际证据，第9节为切换前迁移设计。现役结构以第0.1节和生产源为准。
**来源：** 用户母稿 [全局架构重置 v1.0 原文](archive/architecture-mother-2027-01-01.md) 完整保留，99,270 字节。它是历史原始输入、不是另一份生效施工合同；其中旧快照和旧工程入口以本文复审为准。旧 v1.3、DART、五张大卡及已退役试验只作历史研究，不恢复其资格机。产品约束唯一见 [PRODUCT](PRODUCT.md)，工程纪律见根 [AGENTS](../AGENTS.md)，开发/按需验证命令见 [README](../README.md)。

## 0. 给施工 Agent 的总命令

以最终产品目标为最高裁决，先**把整个工程一次性切换到真实唯一的新生产结构**，再逐块实现算法、最后集中完整生产验证。不是增加一个 UnifiedTransport 或 Scheduler 包住原代码；不是先跑旧链回归；不是继续对现役 WRF 调参。

结构检查点允许必要功能暂时未实现；不允许假完成、假天空、假黑图、静默关效果、旧新生产回桥或为了让中间 GPU 测试通过而维护双链。稳定外部合同与已证明有价值的实际内核应直接迁移，不要求无意义重写。完整结构提交包含真实 owner、现役依赖、GPU 资源与提交事务、必要 ABI producer/consumer 接线以及旧职责退出，而不只是目录、接口、TODO 类。

设计内部实现可被更好的实际证据推翻；不要把本文的研究候选变成强制算法或新的门槛体系。以少量完整工作块组织施工；根因一次处理全链。遵守用户当前授权，在此文档审定后等待正式开工。详细施工边界见第 10 节。

---

### 0.1 第一段实际生产结构与算法状态（返工后）

这是实际源码整体切换而非最终渲染交付。旧普通 GI、旧 SSR/玻璃完整求解及其 GPU 生产管线退出；返工进一步消除跨场景生命周期、旧假完成状态、重复准备和无消费者数据。**尚未实现的具体光学能力不可用，不接回旧链。**

```text
Scene / RenderSource / Asset products
  → ScenePublication / GpuRenderWorld / GpuScene (真实世界、实例、资源与Native材质)
  → Renderer 每命令按 Scene 聚合所有观察者（一个世界事务，所有消费者需求合并）
     → WorldRenderState: 独占几何查询、真实光源发布、局部阴影计划、世界大气/VSM
     → WorldTransportFrame: 同源身份、同命令当前查询/光源产品
        → 若几何/材质还未就绪，只提交真实准备工作；不启动View历史或完成画面
  → 各 View: visibility / HZB / Native表面、自己的光照工作/透射与介质需求
     → SceneFrameShape（真实拓扑和布局）/ SceneFrameBindings（当帧资源）
     → SceneFrameGraph / FrameGraph（实际资源及真实执行依赖）
     → NativeSurface / direct lighting / NativeTransparency / FogView
     → TemporalFabric / NativeTaa / exposure / imaging / present
```

| 实际职责 | 现役生产事实 |
|---|---|
| 场景、资产及几何 | `ScenePublication` 发布真实实例/资产与候选；`GpuRenderWorld`、`GpuScene` 管理真实GPU世界/页面/Native材质，保留cook、VT/VG、动态更新。`WorldSceneQuery.prepare` 对一个场景命令只能调用一次；全部观察共享不可变当前查询。多观察点共同决定页面流送优先区域而不是物理追踪裁剪。Core8/Alpha/OMM、有限区间、真实命中和Unknown保留。查询未完整（包括实际缺失几何或必要Alpha评价）时只提交准备工作，不借上一帧或天空完成场景。 |
| 唯一物理源与光照所有权 | `GpuNativeMaterialScene` / `GpuNativeMaterialPublication` 使用同一场景材质字典和实际 canonical appearance/纹理数据；旧 MaterialStore、bootstrap/giConsumed/full-upgrade、旧折射前表面PSO、错误F90扩展中间格式退出。实际物理材质F90及Alpha/透射源记录保留，活跃实例的真实透明投影caster计数随发布及增量事务更新并可回滚。`sceneLightFacts` 与实际 `GPULightCollection` 共用光源事实；删除重复CPU灯光分类、AmbientFill空资源、旧Brick4/重复体积owner、局部接触试验变体及无消费阴影描述。光照ranges从80B减为48B。 |
| 世界统一生命周期 | 世界大气、VSM和LocalVsmDirector 不再有Renderer全局“模板”被首场景别名持有；每场景唯一创建、实际退休，不再混用已销毁owner或跨场景局部阴影计划。场景组在View预备之前处理真实材质、场景补丁、动态风、灯与共同查询。准备-only提交保留真实动态变化和coverage更新，下一实际View消费后才结束；同帧多个View不重复发布。 |
| 共享真实光传输产品 | `WorldTransportFrame` 是实际场景/命令共享的当前几何查询、光源事实和材料身份，并非再造缓存。各View真实 direct work / final pixel lighting directory 和环境资源由多个实际消费者借用；`SharedShadowVolumePass.currentResult(command)` 只返回本命令实际生成的体积太阳可见性（提交时积累，abort不翻转历史）。删除4B假ready token，生产者与实际Fog消费显式有序。 |
| 实际图和数据流 | 旧 FrameProgram/Bindings/Lowering退出。`SceneFrameShape` 只纳入真实拓扑、容量和必要专用结构；Graph key 不再依赖物理值变化/材质revision/几何地址，late binding消费当前版本。GBuffer不再先组装无消费的直射、VSM和IBL资源或以此形成虚假依赖；直接/空局部灯的数据准备不产生集群dispatch图节点，只有实际稀疏域才编译/分配/执行其PSO和工作资源。Cloud实际资源每View一次准备，图多消费者不重复分配。 |
| 真实画面基础 | 保留当前真实Native材质、光源直接BRDF、可用CSM/VSM、覆盖/Alpha、无未实现阴影需求的普通透明、物理大气/适用域介质及真实时域/成像。删除只扫CPU Mesh子集却跳过大气的阈值估计，以及旧 per-view mesh×light 透明边界估算；实际透明遮挡/透射需求不完整时拒绝而非错误全光。无有效当前体积阴影、Alpha或透明合成资源时不允许读取旧历史/复制不透明结果冒充完整输出。 |
| 审查状态、产品不可用边界 | `Renderer.transportAvailability(scene)` 区分 `missing`（未实现请求）和 `pending`（实际世界发布/查询准备）。暂缺 GI/方向性反射、真实折射/焦散、透明接收几何阴影及透明caster物理透过率、真实 authored directional visibility，以及方向性介质天空辐射/多重散射，不能作为已完成功能；诊断遵守同一合同。GI和方向性反射的公开配置仅保留enabled请求，不再预设退役算法的阈值/半率/历史/虚构预算。默认standard不能完整渲染，显式基础模式不是产品品质替代。 |

**实际结构验证：** 返工最终源 `tsc --noEmit` 通过；Vite 使用 `build --configLoader runner --target esnext --minify false` 完整编译622生产模块，声明生成652份，四个公开导出的JS与类型入口均存在（9个根ESM chunk，总输出43.39MiB）。默认包构建仍遇到 Windows esbuild 子进程配置目录/大包临时文件的 Access denied；已使用官方runner/进程临时目录尝试，未修改产品默认target、压缩、系统ACL或驱动。不能把未压缩ESNext产物当默认发布配方已验。未运行GPU/全量测试；物理品质、真实性能与WGSL执行尚未验证。

**下一段的实际物理接口要求（不定义无消费者GPU缓冲区）：**

- 真实几何查询产出有限区间的当前命中/source/尺度、几何和材质版本、真实逃逸或Unknown。精确几何和辐射估计分工，不能把当前近似代理或未覆盖状态变成天空。
- 普通低频入射/源辐射从真实Native源、遮挡和光源事实生产，由各实际接收者按BRDF/贡献语义消费；时空方向支撑、动态有效性和误差证据决定算法，不预定固定网格/缓存/队列。
- 窄瓣镜面和真实折射界面、透射、介质方向入射、焦散通过同一几何/材质/源事实按需精确求解，并共享真正相同的源信息。真实界面、TIR、介质体积分、遮挡、运动不可删作性能优化。
- 最终线性合成必须消费真实直接、间接、透射和体积各自贡献，避免重复遮挡。只有真实当前光学估计者才可将其当前source/深度/身份/方向/信号有效性及virtual motion发送至现行时域重建。未知与上一帧旧值不得写入完整产品历史。
- 下一段在独立复审授权后实现。不要为了重建旧效果复活GI/SSR/玻璃owner、旧缓存和历史门禁。

### 0.2 第二阶段当前真实生产状态（在途，未完成准出）

以 `c7562f343` 第一阶段收敛为起点，截至 `a9a815996` 的实际生产实现：

- **同一世界物理事实。** `WorldSceneQuery` 按真实当前消费者发布几何和 Native 材质，允许部分驻留、真实缺页反馈并区分未知与真正逃逸；CSM/Local VSM 不再请求假世界数据，阴影图集外真实灯源不再得到无生产者的特殊 ID。`PrimaryVisibilityPass` 与 `IncidentTransportPass` 共用精确 Core8、Alpha 与真实选灯能量补偿。
- **连续入射。** `IncidentTransportPass` 从实际可见表面按 16x16 基础代表及真正几何缺口修复生成同一方向样本、实际 PDF 与世界端点 Li；二次源面用 Native 真材质与真实选灯可见性；漫反射 Lambert/EON、有限 GGX、独立 authored GGX/Beckmann 不再各自重复建造圆周采样场。常量 Lambert 可复用已积分结果。方向采样是当前一跳研究生产实现，几何支撑近似与动态误差仍待真实场景裁决，不是已验证的通用间接照明。
- **确切的高频。** 原始 authored 零粗糙度从真实材质获有单独 delta 位，不能以窄粗糙度猜测。实际镜面请求从当前真 GBuffer 压缩，在同一场景精确 scratch 内按真实数量执行；纯镜面不支付连续四方向。纯 authored Glass 从真实世界实例 AABB 投影保守 tile mask，不能将候选当作真实玻璃；Core8 真正首交与 Native 真材质决定实际物理事件。
- **实际介质。** 同一 `WorldSceneQuery` 从真实 Product 精确源三角发布几何闭壳组件身份，当前仅证明孤立凸闭壳；未知/非凸不得退化为材料槽身份。光学余项真实执行界面 Fresnel、TIR、Beer、η²、实际随机分支概率补偿与按需压缩续跳，真实无玻璃候选保留原画面，只有真实已解光学结果替换实际 HDR；未决显式错误状态。预算边界不是物理终止。现阶段没有完整光学运动重建，拒绝伪造历史稳定。
- **减法与真实启动。** 删除失效旧 Surface Cache/屏幕查询内核及恒空旧诊断，删除实际示例及 Truth Lab 对退役 bootstrap 着色的调用。无实际阴影源的二次端点不访问阴影查询；若出现需要可见性的状态仍显式未知。未恢复旧 WRF、全量波前、旧 SSR 或旧玻璃 GBuffer。

**已核实的实测**（同机 NVIDIA GTX 1650 Ti，独立受控物理场景；不能作为整帧性能、一般场景画质或正式产品准出证据）：真实选灯 clear→blocked→clear；常量 Lambert、EON、有限 GGX、独立 Beckmann 实际生产 Li/PDF/最终像素与独立物理积分通过。镜面 784 真像素仅产生 784 精确射线，连续代表实际需求 0，16 个 HDR 最大误差 5.7e-5。孤立凸闭壳纯 Glass：2304 保守候选经真实几何确认 784 实际玻璃、1520 非玻璃保持现有图像；实际续跳 784→727→17→0；16 个实际抽样 Fresnel 分支独立线性能量最大误差 4.1e-8，HDR 最大 2.36e-4。容量反馈真实扩容；设备无错误。保留本机 `.local/diagnostics/phase2-transport-8bbb28338/` 内原始输出及所有失败原件。真实 Lone Monk 的旧启动调用已被删除，但目前仍有未完成的真实材质/焦散、透明遮挡等物理阻断；没有同品质整帧提升或 12.4 ms 目标达成的证据。

**仍未完成，不能擅自宣布通过：** 普遍多次光传输的有界优质估计与时空稳定性、一般复杂材质瓣、解析有限灯源的真实 delta 贡献及 MIS、非凸/嵌套与粗玻璃/薄透射、透明遮挡和光谱透射、焦散、介质多次散射、完整动态光学重建、所有代表性复杂原始资产的同质量实际 GPU 和内存验证。`transportAvailability.complete` 必须保持 false 直到真实能力成立。产品目标及原独立参考未更改。


**本轮自然生产反证（`e7b1934fd`；不是准出）。** 原版 Sponza、GTX 1650 Ti、1920×1080：首次实际提交约19.53s、首全材质约19.85s；103/103资产、262267原始三角、98页、2303簇完整精确驻留。实际940帧后30119接收代表中28572完成四方向积分、1547仍未决。8帧正常GPU记录均值101.24ms、P50 95.09ms、P95 115.35ms；实际最近几何+MASK 56.76ms、所选光可见性+MASK 30.28ms（两项约86%），Native终点闭包1.76ms、源BRDF与光选择0.48ms，未归属均值0.76ms。因此否决“每帧对普通代表完整重复精确世界几何和所选光遮挡”的主干作为最终产品方案，保留实际精确查询、高价值材质、镜面/玻璃物理内核及失败证据。原料、当前图像与原始时间保留于 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-e7b1934f/`；不可用此前仅部分几何驻留的46.59ms冒充同品质性能。

**2027-01-02 实测否决：** `52936fb1b` 原生 Sponza 16 帧真实 GPU mean 103.66ms / P50 105.22ms / P95 109.25ms，几何+MASK 56.86ms、源遮挡+MASK 30.25ms，最终 111219 个正采样方向全部重查、0 复用；并非同品质收益。物理纹理驻留映射高频变化被错误当作场景几何变化，固定刷新也无法解决首次显露与动态全域精确工作。原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-52936fb1/` 保留。本检查点只分离真实几何、源内容与纹理驻留生命周期，已知真实方向不因物理地址变动被废弃；未满足实际 VT 足迹的材质/Alpha 保持未决，已有真实命中针对源变化重新求值，不重做最近几何查询；删除重复持久 Native 闭包及多余命中法线。无新的真实 GPU 性能/画质验证，不是第二阶段突破。普通全域精确求解不是最终产品路线，继续以独立成熟算法研究裁决。

同一自然实时缓冲的固定512方向只读抽样：394个有效方向，382完成有效辐射；12个是真实几何命中但同一Native材质槽仍未求值；182条实际二次遮挡连接均为同一有限太阳盘（不是局部灯），说明必须重用真实源空间可见性，而非再次对每个低频终点求一遍遍历。368条实际命中分属32实例/210真实源三角，0.1m同源几何材质/法线cell仍360个：简单源端细粒度缓存没有证据成为主干。现有Sponza资产另携121个Mesh SDF页、约6.78MB解码原料，未接入现役查询。

**整体替换裁决（待实现，不是当前生产能力）。** 将普通低频可见性和入射辐射定义为真正可共享、持久的物理结果，而不是每帧重放全量精确查询；用实际资产SDF及保守空间支撑研究更便宜的普通几何查询，保留薄几何、MASK、动态及完整真实高频尾项，不将SDF近似命中/缺页冒充真实表面；把有效太阳盘/局部光源空间遮挡及物理误差范围共用于主表面和二次常规源，未覆盖及真实高频条件才精确求解。真实世界锚定样本的更新必须由实际几何扫掠、材质、光源、VT及环境版本驱动；未变化的物理方向结果直接消费，不每帧重复求值，不无限递归生成源或建立并行旧架构。具体字段与算法以源数据实际能力及可证伪实证为准。第二阶段仍未完成，禁止以结构、局部实证或上述提案宣称产品准出。

**现役普通光传输候选（尚未整帧准出）**：唯一场景光学主干为 `WorldProbeTransport` + `WorldProbeSpatial`。以 Wicked Engine DDGI 的 MIT 软件三角查询/真实端点与四射线束调度（67d62580eed9）为主要参考，以 Godot 4.4 MIT SDFGI 的实际占据与八角遮挡传播为独立几何支撑。当前完整世界盒从实际几何范围建立，2m起、超过4096探针才确定性增间隔；8细格/间隔，保守实际叶三角占据，MASK、透明、缺页与不可表示变形保留未知，绝非空空间。动态实际几何变更分离静态/动态占据，并只重扫实际受影响局部；实际同一场景版本只生产一次。 实际作者材质内容和物理几何支撑与VT驻留地址、几何目录rebasing分别定义：真实缺页角样本保持未决，映射变化仅优先调度曾有实际缺失样本的世界/局部接收者，不清空无关已知辐射。几何目录换址但完整源资产、身份、实际变换和覆盖未变时不重建占据。5427ed9fc首轮实景因错误将VT mapping generation放入全局物理身份，在1955个呈现帧后最近真实方向序列仅12而止测；没有采集虚假稳态耗时，失败原件保留。单一有界世界方向估计每次最多8192真实角样本，四射线束对有效探针分配、新鲜与方差优先；仍是待替换的普通研究调度，真实方向积分、采样概率和权重不依本次Li改变，真实几何→Native材质→一次抽样光源和真实可见性→此前世界方向场迭代，不再反查源卡片或重复几何端点。世界SH2为全空间而非接收半球矩；同时保留真实八角域观测及权重，主代表按实际几何遮挡加权消费相同世界产品，仅真实无支持区域才用同一端点服务发独立局部射线；镜面、玻璃仍需独立真实光学余项。已退役 WorldSurfaceAtlas、WorldDistanceField、WorldSourceLighting、旧屏幕源反馈、源材质资格表和重复精确残余链；真实叶几何驻留需求继续由现役体占据消费者发起。83247be1e native1080p Sponza实测30.3978ms（16实际普通帧，P50 29.7738/P95 36.3868），实际GPU1408探针有效1381，主代表仅27537/36291直接世界支持仍发4050局部查询，视觉大片斑驳减少但严重偏暗，未证明同品质性能。真实原三角CPU复刻现役几何：占据88909、探针迁移862、相机469/556、次级404/512有支撑；边界修正消除652个纯网格边界迁移，但不能独立扩大覆盖。严格移植Godot的跨平面major-axis前驱、solid面实际自由邻接与全局探针parity三线性读取，复刻相机554/556、次级512/512有支撑，暗区参考误差改善；未使用该上游的0.01遮挡floor，默认1.1格法向偏移实际恶化故不采用。生产读取共享同一8个packed字，不重复8次加载。显示产品独立于真实原始方向历史：唯一112B输出ABI，只含已积分响应、一个真实方向观测及实际几何描述；复用旧历史资源的实际区域，无额外buffer，54条共享缓存9504→6048B，纯层级请求优先避免与原返回等价的冗余几何读。以上候选必须按当前实际GPU证据继续裁决，当前原始场景全域任意面积测试22%无支撑的失败证据不作废，当前相机/次级端点遮挡离线筛选分别98.74%/99.61%支持，只代表指定场景和分布的几何估计条件，非GPU、实际物理画质或性能验证。2e827dbfa 的33.606ms原始红图及 de1586faa 的56.183ms源卡片失败链均保留历史原件；本候选不声称已取得同品质收益。完整动态收敛、复杂光学、离屏缺域及高频真实贡献仍必须实际裁决。

**已退役的正辐照度候选**：`167f62344` 将64方向正余弦积分与真实世界方向样本共用采样、未知概率及更新权重，无新增射线。真实源天空独立积分证明局部角域截断偏差减少；完整同源原生1080p Sponza 16帧27.1499ms/P50 25.2002/P95 39.2377，8192世界角样本、917独立局部、35428/36345世界接收支撑。实际环境SHA、原源及非抖动相机相同的独立CPU Cycles 32spp参考诊断暗半区3.105倍（前3.185），间接主导1.343倍（前1.430），但整体NRMSE .371（前.364）、P95变差；不能证明同质量收益，亦未解决近场/空间错误。完整退役4MiB世界正辐照度副产品、View增16B和相应管线。保留真正独立的材质微遮挡及部分已知状态传递修正。实际原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-world-probes-167f62344/` 和先前同源参考保留。下一核心工作改变近场与世界场的实际物理分工，不围绕现有固定世界probe重复微调。

**已退役：实际稀疏几何续查候选 `27c229247`**。保留原canonical CWBVH8，真实选定原lane而非旧c4044441f双紧凑射线bank，只为真正MASK候选进行紧凑Native覆盖属性、最终原lane一次完整属性。当前同原生Sponza普通16帧mean31.05/P50 30.982/P95 34.259ms，几何/MASK自身14.662ms（此前9.672），另含真实VT转码1.55ms；不是同品质收益。计时后独立同射线、同真实Native与此前canonical前缀路径的对照：世界8064条、5781命中，物理状态/事实/属性零差；局部917条状态2差、事实68差、属性286差。未证明物理等价且明显增成本，删除当前选定新变体/队列并恢复上一个真实生产基线（不清除失败提交）。原始普通计时、独立精确对照和图像 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-world-probes-27c229247/`。固定独立真实空间调查也否决额外Wicked距离矩（相机RMSE+4.47%、端点+10.07%）、仅屏幕近场（真实相机方向mass .4574%、世界端点 .0182%）、未加速全域0.25m候选三角查询（36k相机约140万引用/帧）。真正近场物理错误仍需改变真实表面接收信息域，不把占据格当真实遮挡。

**当前普通链诊断及下一完整候选（未准出）**：`04c122dda` 原生1080p Sponza 16帧 GPU mean 27.5855/P50 27.1836/P95 32.5315ms，真实1408探针有效1381、实际35517/36436主代表直接世界支撑、局部精确方向919（前4050），实际世界8112方向、2281真实逃逸、5830真实表面、1未知；真实表面间接迭代平均增量0.000967（直接/发光均值0.004120），不代表完整多跳真值。最近几何+MASK 9.7988ms，Opaque 5.3157ms，VBAO 0.8948ms；全画面仍未签品质，Lone Monk真实薄墙粗糙透射及透明遮挡明确阻断，不能用C/B历史参考冒充当前。新候选移植 Wicked 的64接收方向RGB统计（额外独立3104B/探针、上限12.125MiB），仅实际发出的probe群组发布，真实世界416B记录及原始方向估计保持；旧raw方差额外射线政策退出、动态事件保守失效不变。原已知入射产品不重复消费VBAO的普通路径不再分配、编译或运行VBAO，保留无GI、无有效太阳影、诊断和真实材质微遮挡。实际Sponza 11048条固定独立真实源几何射线中5条raw MASK首交（并非GPU实际拒绝数），不重新引入曾整帧负收益的紧凑MASK候选。该候选 `54831bbb3` 同一原生场景16帧 mean26.4479/P50 25.717/P95 34.081ms；VBAO确实退出正常GPU记录，但方向统计仅78/1381满足条件、实际世界8192方向（前8112），worst方向相对SE P50 .406、时变不一致 P50 .075，不能声称方向调度建立同品质工作削减。退役独立12.125MiB方向统计和对应调度，不调阈值，保留真实未知质量计算修正及已无消费者VBAO的减法。末帧独立真实计数：世界MASK各层7/5/4/1/1/1条，现役前缀240/240/240/147/147/147组32线程；主视图真实局部各层284/86/23/4/2/2条，对应29/29/27/14/10/10组。只有证明不同方法真实净成本才能替代旧MASK，不恢复已否决的全局紧凑+pad候选。原始候选图、正常时间、诊断计数和真实同场源环境及线性AOV保留在 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-world-probes-54831bbb3/`；仍未达到产品目标。
**实际新链初诊（非同品质收益）**：`88802cc26`，原生 Sponza、GTX 1650 Ti、103/103 真实资产 262267 tris、98 页完整驻留，16 个普通 GPU 帧 mean 15.1858/P50 15.0594/P95 17.4212ms；实际58017世界源、当帧3626方向及2351精确余项。相比旧103.66ms工作量显著下降，但截图大片黑/方块，38920源有样本、14622无未决支持，约29.7万/50万采样真实失败。原件保留 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-88802cc26/`。没有等画质性能签收。实测暴露整实例六面遮挡、最近邻、点纹理余项带宽不符、失败样本选择偏差及准备帧相位，现改为真实叶局部Chart、真实patch足迹、完整分母、实际提交相位、已选未决光源可见性和真正紧凑资源域；仍待真实验证。

**叶局部真实 Chart 诊断与下一生产切换（非等品质）**：`3e5fe73a1` 同源原生 Sponza 16 帧 mean 34.1302/P50 33.7203/P95 38.4692ms，79,156 实际源 Native/直接光均有效；实际精确余项3588、3585有效、仅3几何未知。相比初版显著恢复真实源和余项，但实际主表面覆盖仅1,198,768/2,009,297，逐像素世界 Chart 查找约10.89ms，画质仍红。原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-3e5fe73a1/`。现彻底替换逐像素世界查找为真实当前主面8×8+仅不相容4×4几何自适应屏幕探针（Lumen Screen Probe Gather实际信息分工），每真实探针查询一次独立离屏世界源。实际未覆盖/不完整几何支持才生成同一世界SDF/屏幕HiZ/Native精确余项的持久方向样本；当前不完整源仅提供明确已知部分，不混入独立估计器；真实世界位置、源身份、几何法线、前一VP和有限支持检验时域复用。原每像素 Chart 查询已删除，不恢复旧固定4射线链。尚未等品质实测签收。

**主视图真实支持恢复但诚实否决同品质推断**：`40eeb91a2` 原生 Sponza 16帧 mean42.4152/P50 42.3997/P95 47.4927ms；2,009,321真实当前像素中1,974,447有几何支持（98.26%）、1,915,308有真实入射样本（95.32%）。但仍严重方向采样斑块；当帧3,040主实际方向中2,995重复进入精确余项，几何9.89ms/可见性5.91ms/主Gather7.996ms。保留原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-primary-40eeb91a2/`（前一次 `d53da3225` 真机错误是同buffer可写Storage+Indirect冲突，已纠正）。不能把新增覆盖的成本当同品质下降或收益。下一完整生产切换：真实屏幕几何、当前Native源闭包、已实际生产太阳阴影、相容方向场直接消费，离屏世界源按真实消费更新而非全域相位付费；主探针放置+映射融合，探针级几何约束SH输出重建复用旧bank；真实可用普通太阳CSM覆盖精确终点则不重复精确影线。屏幕路径仍是显式低频近似（非精确遮挡证明），有限可见前缀不代表天空。物理完成与几何时域重建独立，未完成部分仍红。

**真实屏幕/离屏源分工诊断**：`31ee126d9` 同一原生 Sponza 16帧 mean32.0548/P50 32.0384/P95 34.6569ms；真实18,943近期世界源消费者，世界方向1195（前4945），主probe2914方向、206实际屏幕源、1882有限可见前缀、2436精确余项；实际重复可见性约5.91→0.61ms。覆盖97.59%几何、96.23%可用；原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-primary-31ee126d9/`，但仍明显块状、暗且高频未完成。下一真实候选删除全分辨率探针映射（33MB→约0.5MB tile索引），在当前Native Opaque真实几何/VisibilitySlot依据四邻tile重建方向SH，原始独立估计不受滤波回写。均匀+余弦混合按真实PDF估计完整半球。有限镜面新生产使用 AMD MIT SSSR GGX VNDF/独立Beckmann、实际Native BRDF、真实8/4/2/1物理支撑及提交16相、实际屏幕/世界同一可查询辐射、必要精确余项、实际端点重连时空重建；同一有限瓣真实结果替代低频代理，不重复贡献，未抽样不冒充零。真实镜面/玻璃仍保留独立必要光学求解，完整复杂闭包、动态、介质和全部产品验收仍待证。

**有限反射全像素候选已否决并退出生产**：`c965e98d7` 同一原生 Sponza 16帧 mean105.761/P50 105.2123/P95 110.2437ms；每帧79535个有限方向，1955035像素有限反射仍无结果；几何39.9595ms、可见性19.08ms。源和真实失败图/收据保存在 Git 与 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-integrated-c965e98d7/`。移除有限全像素 owner/历史/PSO/请求链，仅保留普通方向场、几何感知tile重建、真实低频/精确delta的有效基础；成熟方向分布及宽瓣物理积分替代全像素求解是后续设计方向，不得视为已完成或同品质净胜。

**方向信息与真实核复用实景结果（未准出）**：`3074f6227` 原始 Sponza 262267 三角，原生 1080p 16 帧为 mean 35.4627/P50 34.8488/P95 42.6529ms；主探针实际 3876 请求（已退役有限全像素 79535 请求及其历史），收集 7.59→2.94ms，但逐像素真实 Native 核转移把 Opaque 提至 9.98ms，最近几何/MASK 7.73ms，当前截图暗区斑点严重，未达到品质且非同品质性能。实际几何映射约 99.03%、可用 97.19%，角向大多未决；SDF 主请求 2345 未决中 1398 平坦、761 竞争，不能按误差包络冒充最近三角或扩大固定阈值。原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-transfer-3074f6227/`。

**实际共享核候选实景（未准出）**：`c4044441f` 同一 Sponza 16 帧 mean35.2597/P50 35.1744/P95 40.3447ms，Opaque由9.98→4.97ms；每probe四真实历史槽平均3.45不同方向、3868主请求、PDF非法0。然而探针完整响应2.94→4.54ms、紧凑MASK候选最近几何7.73→10.95ms，图像仍严重暗斑；不能称同品质净胜，紧凑MASK候选退出（失败提交及原始证据保留）。原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-response-c4044441f/`。物理边界修正保留：实际卡片须真实光段相交，近带近似departure/屏幕前缀的miss不能签天空或完全可见。

**真实层级主探针与调度实景（未准出）**：`37043d94c` 同场景 mean33.6522/P50 33.2253/P95 36.2868ms；实际代表62,910→36,288，真实4050方向、无溢出、真实几何支撑99.29%、可用97.81%、四真实角域EMA质量和最大误差1.8e−7；但宏块斑点更明显，静态13,941/36,288新/失效，仅28.7万表示观测，不是同品质性能突破。真实源15,536近期卡片需求来自5,661原primitive且9,875同primitive重复，但7,334在>2m跨度，不能把每三角当一个角域。原件 `.local/diagnostics/phase2-transport-8bbb28338/natural-sponza-hierarchy-37043d94c/`。旧SW-OMM虽已有实际三角0/1/UNKNOWN判别，却只证明原始alpha平面，不等价普通世界源真实footprint/过滤mip与覆盖缩放，否决直接接nearest。

**实际层级几何与调度设计（历史研究及现行基础）**：用保留的真实原生动态中庭185帧（b392d59f，2,066,441有效像素）原始depth/instance/Ng复刻0.97法线及真实切面规则：旧8/4代表50,974、98.11%局部几何；16粗→仅缺失8细/4子28,798（-43.5%）、99.15%，非Sponza或光学实测。相同3868 ray预算32次独立观测仍需238帧（纯8160粗代表也需67.5帧），故禁止将布局当作动态品质证明。采用成熟Brixelizer/Godot稳定方向轮换和实际需求分配，现役唯一16/8/4自适应层级保持原8×8查找的16B六实际紧凑索引及原生像素材质求值。1080p固定本候选与前一致的4050最高实际预算，新显露/动态失效优先、稳定项全域有支持。真实观察推进稳定R2序列，移动不同真锚点才重新旋转；四个原有历史sample槽改为真实角域分层EMA质量，每次真实方向仅入一个槽，空间重建保留同一真实SH权重并按真实质量抽样。代表点仍完整积分及像素实际核差，不增加角追踪或全屏历史。当前主视图仅无世界遮挡和方向支持才产生独立方向请求，不再把上述旧独立普通屏幕估计组织当作默认工作。

**现役真实共同入射域候选（待整帧证明）**：静态同真实instance、实际相邻世界点≤1已测像素足迹且法线/切面/半径相容，允许跨真实三角边界的近似入射历史；动态失效不跨真实primitive。16粗/8细/4子按自己的真实格点中心插值、未知不剔除，修正重复粗代表8格中心平台；原3×3实际缓存覆盖经整数尺寸穷举。世界卡片不改变任何真材质、直光、几何与查找：同原三角/物理侧/材质、实际原support radius重叠才映射到真实规范主轴卡片采样，自映射单层，当前动态支撑复查失败回原独立source；既有atlas尾4B/record映射只重建时生产。直接和共同入射需求分开：原卡真实消费数/16实际世界ray预算不变，真实已消费canonical angular owner按新/失效优先，源material和current direct仍按真实card原精度。原raw EMA权重不能依本次Li样本亮度而改（会产生统计偏差）；替换为独立于Li的实际当期观测age，真实几何/灯变化标记旧历史provisional并重启估计年龄，总实际attempt仍推进稳定方向序列。真实光学覆盖、动态品质、整帧收益待实证。

## 1. 产品目标及现实边界

唯一目标仍是通用 WebGPU、现代 AAA 高品质、复杂动态、高密几何、真实物理一致性的 GPU-first 实时渲染引擎，同时逼近实际硬件有效工作极限：最少必要求值、遍历、访存和架构复杂性，最大化真正跨域物理信息共享，而不是为了复用建立万能缓存。

- `PRODUCT.md` 集中定义质量、实际无硬件 RT 基准、真实支持域及不可降低的能力；不得以弱化几何、有效分辨率、材质、光路、动态、新显露或范围换性能。用户选择的超分模式与原生性能分开。
- GTX 1650 Ti 的 WebGPU 软件查询路径、1920×1080、DPR 1 是现实挑战；历史 12.4 ms 和 FLIP≤0.05、JOD≥9.5 为不可偷改的可证伪挑战目标。不是声称任意复杂场景可在 12.4 ms 求得精确光传输，更不是达标承诺。
- EEngine 是渲染引擎，不是 Gameplay/ECS/网络/编辑器。保留四个已公开入口（`eengine`、`assets`、`integration`、`devtools`）和正式资产 OegPackV7 合同；内部 GPU ABI 可以整体重设，但所有真实生产者/消费者一次迁移。确需破坏外部合同另经用户裁决。当前 README 已明确 skin/morph 等源支持范围以 loader 为准，不凭图宣称全部实现。
- 依实际 WebGPU feature、limit、WGSL 设置 capability，不以 GPU 型号静默降质。无需假设可用硬件 RayQuery、mesh/task shader、通用 bindless、device address、64 位原子等。

| 完成层次 | 实际含义 |
|---|---|
| 整体结构完成 | 单生产 owner、依赖、语义、生命周期和执行切换；迁入实际算法；未实现能力明确不可用；旧冲突链退役 |
| 算法完成 | 新链中的具体实现满足物理与支持域，消费者接入真实结果，有合理成本和必要证据 |
| 产品完成 | 完整生产链的源资产、物理画质、动态、同品质真实全帧成本、资源、启动与设备能力经用户复审 |

结构不是算法完成，算法局部通过不是产品完成，文档修订更不是产品进展。

## 2. 结构切换前的生产引擎和根因（历史源码证据）

### 2.1 切换前源码事实，不按旧母稿推定

本轮复审以本机 git 跟踪目录与实际构造/prepare/encode/readResources/binding 调用为依据，核对公开入口、资产、GPU world、几何、材质、灯、GI、反射、玻璃、雾、时域、图及设备治理。现有 `engine/src` 为 769 个 Git 跟踪条目（含源码以外文件，不是纯手写文件数）；`RendererCore.ts` 8,284 行、FrameProgram 1,459、Lowering 4,220、FrameGraph 2,070、GpuScene 3,829、Native 材质 Scene 3,733、NativeTaaRuntime 6,396（仅定位复杂职责，不据行数断言 GPU 花费）。行号为本轮固定 Git 快照。事实来自源码，但本轮未执行 GPU、全仓测试、构建或产品重构。

这是 **GPU-driven 虚拟几何/混合软硬光栅/Visibility Buffer + Native deferred material shading + CSM/LocalVSM + 软件三角形查询 + 体素/屏幕探针/SSR 混合照明 + 时间重建** 的渲染器；方向上更接近 Lumen 一类混合实时引擎，而非纯传统 deferred 或全像素 path tracer。底层有先进有效实现，但普通光线/信息表示与物理消费组织没有达到目标。不是所有旧代码都是屎山，不是删多少行便会提升 GPU。

```text
Public Renderer/Scene/Camera/RenderSource → immutable canonical asset/OegPack/cook
     → ScenePublication / GpuRenderWorld / GpuScene / Asset & Texture residency
     → WorldRenderState { unified shadow, physical environment, WorldSceneQuery, GiRenderer }
     → ViewRenderState { visibility/surface, local light, reflection, glass, fog, temporal, output }
     → RendererCore → FrameProgram → Graph cache / FrameProgramLowering → FrameGraph
     → visibility/HZB/Native surface / lights & CSM/LocalVSM / GI WRF+probes
     → opaque lighting / hybrid reflection / glass / sky + transparent/media composition
     → NativeTaa / exposure / imaging / output / optional observation
```

真实 producer/consumer 与具体裁决：

| 已查实的源码关系 | 不同于母稿或关键缺陷；裁决 |
|---|---|
| `gpu/GraphicsContext.ts:232–262` 实际惰性 owner；`gpu/ScenePublication.ts:1220,1568` preparation/build；`GpuRenderWorld.ts:287,392–398,849` stage/patch 与 GPU Scene | 这些不是四个相同的 owner。保留真实资产、实例与事务职责，消除重复协调/表示；核对实际 generation、commit/abort、retire，不能先新建统一 WorldManager 再包旧层 |
| `GpuRenderWorld.ts:392–398,527–556` 使用 `material_store.stage`，将 association slots、appearance programs 和 textureRefs 接给 NativePreparation 并实际 release | **GpuMaterialStore 并非失效类型或死代码。** 先把有效 graph/slot/routing 发布归到唯一材质事实，再移除冗余 legacy layout/owner；直接删除会破坏 Native |
| `render/WorldRenderState.ts:10–37` 以及 `render/WorldSceneQuery.ts:130–146,148–208` | **世界查询已经全域单 owner。** WorldSceneQuery 持 GiSceneLease/Core8 TLAS/BLAS、ordinal OMM、shadow optics、同 generation GiSceneMaterials 和实际增量；GI 关不应重建另一个 BVH。保留其有效发布，删除遗留 GI 命名所对应的重复职责而非另造 query engine |
| `GiRenderer.ts:85–90,317–331,552–607,688–697` | 世界级 GI owner 内又含逐 view map、主相机 selection、WRF、GiLightGrid 与屏幕 probes。将 topology / irradiance 中真正世界级信息与视图接收/历史拆清；多视图靠主相机中心场不能自动称真实世界支持 |
| `WorldRadianceField.ts:386–398` / `shaders/gi/world_radiance_field.ts:28–33,509–555,610–621,1292–1343` | 三层固定 64×32×64 = 393,216 voxels ×6 轴向面，分辨尺度 0.25/0.75/2.25 m；四个 4B/面场（albedo/direct/total/previous）合计 36 MiB **逻辑容量**，另有占用、发光、active faces 等，不等于实际读带宽或时长。只扫描不透明有限 16 轴向层、面色戳写，活跃面每轮 8 次粗 DDA 传播，粗 miss 当环境。真实表面身份、方向和穿透/Alpha 的信息不够；直接/间接混合和误当逃逸是架构问题 |
| `shaders/gi/screen_probe_gi.ts:578–646` | near HiZ 仅有限条件和 1.2m；**即使实际屏幕 hit，仍查询 WRF 表面辐射**，粗 miss 把 skyVis 视为1。增加 probe 或分辨率不足以修复真假可见性、来源和物理支撑 |
| `FrameProgramLowering.ts:2094,2148,2324,2374,3198,3249`；`refl_intersect.ts:963–982`；`solid_glass_refraction.ts:490–499` | currentDirectToken 只声明/条件 read，无实际赋值生产；反射与玻璃继续 bind WRF，镜面精确 hit 后也用粗场及启发式扣太阳/环境 fallback；玻璃粗查失败读天空。**统一主表面当前直接光和真实二次命中物理需求，不只是另加 GI** |
| `FrameProgramLowering.ts:1630,1640,1674,1681` | Fog GI coupling 实参明确为 undefined，却保留 giField 依赖；即使已有介质阴影/可见性，不等于 GI 介质入射实现。移除无消费者旧耦合，再在新传输中落实体积语义 |
| `ViewRenderState.ts:56–117,125–154,157–168`，`RendererCore.ts:6015–6074,7507–7568`，`FrameProgram.ts:178–202` | 已有实际 World/View 生命周期，但 Renderer 又重复准备/特性/readiness，程序产品描述、Bindings、Lowering 再表达一遍。现有 GraphCache key 含 material identity/revision、geometry binding epoch 等，有真实代码/layout 所有权目的；不可一概把所有版本删掉。必须分清 layout/topology vs data/content 更新；保留真正需要的图缓存与事务，取消重复产品翻译 |
| `NativeSurface.ts:2251,2325,3024`，`OpaqueDeferredLightingPass.ts:3546–3638,3831–3839` | 当前可见材质、MRT/稀疏闭包和环境/GI/AO 的 producer/consumer 有真实可利用部件。按真实 lobe、coverage、材质/可见性复用核对每个 read/write，不可把已有闭包库重写成一套空通用结构 |
| `WebGpuDevicePlan.ts:4–5,22–47`，`GraphicsContext.ts:123–136` | 当前 hard require core-features-and-limits、texture-formats-tier1、WGSL unrestricted_pointer_parameters，optional 才选择实际特性。通用性必须核对真正 kernel 依赖；resource accounting 并非 PMU/物理驻留。保留统一设备与实际预算，禁止第二个 allocator |
| `package.json`、`tools/check-docs.mjs`、根 AGENTS | 实际治理已在 317a8b896、dd65c417c 两次收敛；母稿中的 core-reset/MASTER/plan/checkCoreGovernance 等已退役；旧 gate 不是新架构任务 |

母稿 d9d4296de 所描述的 source arena、递归 source birth、primary_surface_incident、glass_geometry_accel/path（131072×72 words 等）在 `e14dd216b` 已撤回，不属于现役 WRF。禁止把它们列成当前仍需要删除的成果，或复活这些失败的普通路径。

### 2.2 实际品质、性能和历史证伪

阶段一原始证据索引 [stage1-observation](../validation/evidence/stage1-observation-2027-01-01.json)，不是本轮新测。下表为同一历史阶段不同分辨率，不能直接横比速度。

| 场景 | 实际 GPU 动态 P50 | B→C FLIP / JOD | C/B 平均线性亮度比 |
|---|---:|---:|---:|
| 原生动态中庭 1920×1080 | 19.40 ms（P95 19.93） | 未在此表确认 | — |
| Classroom 1920×1080 | 23.29 ms | .379 / 5.67 | 1.42× |
| Barcelona 1280×720 | 15.28 ms | .248 / 5.88 | 1.09× |
| Lone Monk 1440×1080 | 12.86 ms | .755 / 3.95 | 4.81× |

A→B 独立资产转换还存在 .261/.156/.172 FLIP 差异；128 spp 的参考亮事件噪声尚不足以给正式误差下界。Lone Monk 因果隔离表明仅关 GI 仍有明显错误环境/材质光，不能以全局 AO 或亮度缩放补偿。中庭动态遗漏修复前 13.67ms，完整修正 25.44ms，区域更新降至约19ms；这证明可消去真实更新，但不是恢复质量后已获同品质胜利。首完整材质约21s，首完整光学帧未确认；239 个 PSO 中 136 仅在观察窗口未用，不能直接视为永久死代码。

| 历史候选实证（来源为历史提交及保存原件） | 本轮设计吸取的结论 |
|---|---|
| 精确普通/复杂全量候选曾约 92.49 ms（11bf18491，2e25c5122 撤回）；后续 51 / 109 ms 红候选也撤回 | 更精确不等于可实时；不能让普通低频计算变为无界完整精确软件路径，也不能不断增加缓存并保留原重核 |
| 历史实际光路源场：97.85%精确补查；持久连接减少约71%几何查询，却仍每帧重新 resolve 约 522k 工作，整帧无净胜 | “命中率、射线数、缓存连接”不是已减少照明求值。以实际被删工作及更新/总成本判定。不可再建全域固定连接或无限递归 source birth |
| 真实离屏卡片离线几何支持约84.4%普通 GI 端点；玻璃高频支持极低；未建立完整光学材质、可见性和生产净收益 | 有意义的几何支撑研究，并不证明卡片能共享辐射。可作为候选依据，但不能把低频卡片用于镜面/透射方向；若没有实际光学和成本证据不推广 |
| 玻璃投影几何原型完整成本不胜；其中 11,450 样本精确查询约0.786ms（特定测试） | 不能用单一局部 BVH 可省成本外推整帧；主要瓶颈还在 src lighting/material / visibility / 状态和信号求值。高频精确几何必须保留支持，但共享方向性辐射才可能是大收益 |

这些待反证失败案例在历史 Git 与原始证据中保留，不把失败链作为生产，不从其中线性外推 12.4ms。当前无新的完整候选时间，也无本轮 PMU/真实同品质 A/B，不能声称确定 ALU、寄存器、带宽或 GPU 利用率瓶颈。当前产品品质很红，速度虽已有历史突破，距离用户目标仍未闭合。

### 2.3 全局设计裁决

先清楚区分三种 **不同物理维度**：真实几何/表面/材质和有支持的可见性；光源/出射与入射辐射（含方向、路径、时间）；已经积分的接收结果与重建历史。这三者不能用一个固定 voxel RGB 或一张万能缓存合并。第一类主要保留并收敛现有 VG/Raster/WorldSceneQuery/Native Material；第二类是必须替换的核心普通传输；第三类按真实信号设计。普通低频与必要独立高频采用不同求解方式，共用物理事实、资源与估计器语义。全域结构切换也同时解决资产、动态、多视图、直接光、环境、透明、介质、GPU 编排和治理；不是只重构 GI。

## 3. 目标架构：一条生产链、唯一事实、不同算法

### 3.1 总体结构

```mermaid
flowchart TD
    API[Public Scene / Renderer / Camera] --> W[Render World: facts and publication]
    A[Load / Cook / immutable Assets] --> R[Residency: resource pages and leases]
    A --> W
    R --> W
    W --> Q[Geometry and Surface Queries]
    W --> V[View visibility & visible surfaces]
    Q --> V
    W --> T[Light Transport]
    Q --> T
    V --> T
    T --> I[Reconstruction and Imaging]
    V --> I
    I --> O[Present / Output]
    D[Device / FrameGraph / Command lifetime] -. execution resources .-> Q
    D -. execution resources .-> V
    D -. execution resources .-> T
    D -. execution resources .-> I
    R -. actual resources .-> Q
    R -. actual resources .-> T
    O -. asynchronous observation .-> P[Devtools / Reference outside production]
```

这里的盒子是**逻辑职责**而非必须新建的 package、类、接口或目录。可复用现有合适 owner。禁止把图变成八个空 façade，再将原来全部代码原封不动包进去。

关键改变：
1. 原始资产仅 cook 一次形成稳定事实。场景发布对应用→GPU 的真实变更负责；不同表示可共享源事实而不用共享所有字节。
2. 继承现役已从 GI 抽离的 WorldSceneQuery，收敛所有真实空间/材质查询语义；可专门硬件光栅、软件 BVH、影图、屏幕等实现，不能出现多个权威世界。
3. 主可见性生产真实受光表面，不为每像素物化所有闭包和中间结果。光照从接收端真实需求出发，同时源侧使用稀疏可复用信息。
4. 直接、间接、镜面、折射、透明、介质只共享可复用信息和同一物理方程，不再按照旧模块各自组合、重复照亮、各自猜测。
5. FrameGraph 管宏依赖和寿命，GPU 决定复杂场景的细粒度工作；不用一个通用 scheduler 管全部算法。
6. 时域重建和最终成像消费明确的当帧信号和有效历史。它不能弥补一开始就不存在的光学贡献。
7. 资源、能力、诊断在基础设施边界保持单一语义；渲染没有资格状态机，更不依赖文档状态进行执行。

### 3.2 最小所有权矩阵

| 逻辑责任 | 权威拥有 | 直接持有/借用 | 绝不承担 |
|---|---|---|---|
| CPU Scene | 实例、变换、材质/光源引用、相机/动态源、真实修改 | 应用可持对象，发布读取变更 | GPU buffer、各效应运行态、PSO |
| Assets / Cook | 不可变模型/几何/材质/纹理产品，源语义与稳定 ID | Loader、worker 只交付产品 | 长期 GPU owner、渲染帧准备 |
| Residency / Device storage | 每一物理 buffer/texture/page 的唯一拥有者或明确所属池、预算与 retire | 以 page/handle 借用；独立按几何/纹理优化 | 场景业务事实、光学选择 |
| RenderWorld | 发布后的实例/灯/材质引用、可消费 scene snapshot、真实增量 | 借用驻留/材质 GPU 产物；持世界级查询和共享运输状态的生命周期（分 owner） | 每视图历史与输出、私有 GPU submit |
| Geometry / Material query | 查询支持、加速数据及求值的语义 | 借世界事实和源数据，拥有必要局部派生结构 | GI 特定缓存、独立源资产转换 |
| View | 相机、主可见性/深度、motion、当前帧表面与该视图 history 的生命周期 | 借 RenderWorld；不同视图共享真实世界产物 | 重建新的世界/材质驻留、私有资源全局预算 |
| Light transport | 必要的光学派生数据、采样与估计、光学消费者相关 cache/history | 借场景/查询/表面/环境产品 | 独占另一个几何世界、替代 Scene 发布 |
| Reconstruction / Imaging | 每种实际需要的信号历史与最终线性/显示合成 | 借 view/transport 信号与曝光事实 | 更改光学方程、伪造缺失结果 |
| FrameGraph / Coordinator / Device | 执行图、瞬态 alias、command/queue 提交、fence、abort 和能力 | 所有 GPU 参与者遵守 | 业务层重复判定物理支持、治理门禁 |
| Observation | 用户请求的捕获与异步诊断数据 | 只读图/工作/资源结果 | 控制正常同帧任务、自动签发产品资格 |

RenderWorld、View 和 Device 是三类天然不同的寿命，而不是三个万能 manager。只有真正可共享或本来世界级的物理数据才由世界级 owner 管理；视图相关入射和历史归视图；GPU pool 的物理寿命归设备。所有权和资源的权限不混：同一个 buffer 可以多个消费者持借用 handle，但只能有一个创建/更新/退休的责任主体。

### 3.3 数据、时间与物理语义契约（最少必要，不规定新的固定 ABI）

设计时优先复用现有紧凑 ABI；只有消费者需要时才增加字段。以下是概念契约，**不要求引入同名类、全局版本链或巨型统一 Surface struct**。

- **Asset identity**：不可变 asset/product 及其源物理语义；纹理颜色空间、材质参数、单位、材质/primitive 对应关系、默认值的定义明确。
- **Scene instance identity**：稳定 instance + geometry primitive/surface reference（必要时 barycentric、side、lod/cut、source generation）。不要把 GPU slot 当永久身份；迁移/复用 slot 不得让旧历史误命中。真实 geometry 版本与 residency 版本不是同义。
- **Scene publication**：一帧借用逻辑一致的已发布事实与资源集合；更新只替换变动对象或必要派生区。不同子域允许不同物理近似与刷新频率（不冒充对同一当前精确事实的替代），但必须明确继承的事实、失效范围和所缺支持，不能全局 revision 一变就更新所有东西。
- **Surface context**：位置、几何法线/着色法线、背正面/手性、材质引用、UV/导数或有理由的 ray footprint、必要 motion 与 closure；仅存共享且成本有利的字段，其余现场恢复。主像素、阴影覆盖、二次 hit 对同一物理点遵守共同定义。
- **Query result**：至少区分确定命中、确定未命中（满足请求的距离区间和几何支持，只有真正逃逸才可查询环境）、近似且有支持域的结果、未知/未驻留/溢出/超预算。遮挡结果应是可定义的区间可见性或透射，不是粗占用 false 就天空。状态使用尽量紧凑局部表示，禁止为它建通用证书平台。
- **Lighting/transport signal**：定义是否为 incident/outgoing radiance、irradiance、积分后的 lobe contribution、单位、方向域、包含的反弹/光源/可见性、pre-exposure、支持域。共享缓存前必须知道对某个消费者能否真正回答问题。
- **History**：真实 source identity/位置/方向/材质/几何/光照有效性、置信信息与实际时间龄；只维护用来重投影、统计或避免无效复用的最少状态。曝光变化定义统一线性或预曝光的转换。
- **Capability**：每个必要特性实际 WebGPU 支持与资源限制；可用实现由 device plan 决定。未支持明确返回，不能伪造 feature true。

几何查询需要的表示与 raster LOD 可以不同；OMM、BVH、屏幕、阴影都只是派生消费者。廉价近似不是权威数据，查询准备完成或 lease valid 也不等于请求真实物理覆盖完成。

### 3.4 一个逻辑帧的依赖和执行

```text
1. CPU 接收真实变化/视图意图，引用已准备的不可变素材
2. 预算准入、消费异步流送/编译已完成产物；原子发布可用场景事实
3. GPU 按实际增量更新共同几何/灯光/必要加速数据
4. 可见性、HZB、主表面（必要 motion/材质），为可消费 demand 建最少工作
5. 需要的可见性、光源采样及辐射求解；必要精确查询/复杂界面特化
6. 物理贡献合成、信号时空复用；透明/介质等按正确路径归属合成
7. 曝光/摄影/输出；提交完成后推进 history、发布与 fence 退休
8. 可选异步 readback/诊断、下一帧流送，不回读控制本帧
```

这不是写死 8 个 pass。3 和 4、阴影与 light sampling、世界准备或多视图更新等可按实际依赖重叠；有些工作只在变化时、只消费时或 only indirect 非零时执行。FrameGraph 表达必要的宏依赖和资源寿命，GPU 通过稀疏 tile、dispatch/draw indirect、局部压紧等处理已知需求。若一个算法核融合更快可融合，若分核显著降低分歧和 register pressure 可拆，禁止规定“越少 pass 越好”或“所有路径都 wavefront”。不存在特性时从图去掉需求；GPU 才能知道的空需求用最低开销有界间接域，测固定管理成本。

### 3.5 组织设计（概念映射，不强迫机械迁移目录）

现有目录都可以继续存在，但依赖应收敛成以下方向：

```text
public / scene / asset API     -> scene and immutable asset products
assets / loaders / cook        -> asset representation, no long-term GPU
gpu / resources                -> device/storage/upload/physical lifetime
world / scene publication     -> assets + GPU facts + scoped derived ownership
geometry / visibility / query -> world facts, GPU execution; not GI
materials / surface            -> material facts, texture products, queries
lighting / transport           -> geometry+material queries, lights, surfaces
temporal / imaging             -> light signals, motion, view history
renderer / framegraph          -> composition and actual dependency execution
devtools / tests               -> consume observation, never core dependency
```

如使用现有 `gpu/`、`render/`、`assets/` 实现同样职责，就无需新顶层目录。核心依赖不得形成环；不能把大文件切成大量无独立价值的小 wrapper，也不能通过抽象基类、泛型 service locator、依赖注入容器掩盖实际调用关系。必要 compiled kernels 可高度特化；模块边界不妨碍 GPU 融合。

---

## 4. 真实资产、统一世界与空间查询设计

### 4.1 Asset / Cook：做一次有真实意义的工作

**目标：** 资产来源不同，但物理产物相同；不是每种光学效果一个资产流水线。

应保留 `AssetRelease.ts`、`OegPackV7.ts`、几何产品、range IO、`WebCookCoordinator` 与 offline cook 等成熟工作。让 GLB/glTF、预发布资产、程序化几何以及 OPRC 等合法输入经过同一语义的 canonical 产品进入 RenderWorld。共享真正同源的 geometry/material/texture product，资源身份独立于当前视图和 GPU slot。若有兼容旧 OegPack 版本的对外读取合同，保留真实解码，不把旧运行时永远接回生产。

- 几何：明确单位、手性、变换、法线/tangent、UV、primitive 与材质槽映射、双面、形变、透明/覆盖语义；离线量化/cluster/LOD 的误差与原始含义可解释。禁止从单个视图可见信息回填唯一世界几何。
- 材质：规范化真实 channel routing、色彩空间（颜色、标量、法线按实际语义）、alpha cutoff、roughness/metallic、IOR/transmission、材质扩展、纹理变换、环境与发光。不要用 asset format 的临时限制替代物理参数。必要作者扩展不支持应清楚说明。
- IO/编译：按需 page/chunk、合并 Range request、限制在途/内存队列、worker/WASM 减少主线程成本；真实受消费的 decode/transcode/mip 在适当阶段复用，不为已退役消费者生成 OMM/SDF/其他产品。如果几何查询确实需要独立布局，可以派生索引或压缩结构，不复制源事实。
- 源→canonical→GPU：保持可关联身份，方便独立 A/B/C 比对；不要把参考渲染器参数差异误作资产错误，要用固定场景和分项定位。不引入新专用场景清单作为生产逻辑。

**后续算法重点：** 从 A→B 的可重现重大差异入手，一次解决实际转换责任，优先物理意义明确的精度与格式问题。研究几何/纹理资产预处理共同优化、低频常量与压缩，不引入另一个材质压缩科研项目替代渲染目标。OegPackV7 需要确实改格式时另给迁移依据；不能在结构施工把所有场景重新 cook 当必要验收。

### 4.2 RenderWorld：一个世界事实发布，不是一个大对象

当前 `ScenePublication` 已有真实变更与发布/回滚语义，`GpuRenderWorld`、`GpuScene`、`GpuAssetStore`、`GpuModelResidency` 有各自职责。先画出**实际资源所有权**再修改：
- SceneChangeSet 保留能支持增量的真实信息，旧/新 AABB、instance/material/light 变化、geometry deformation、需要的 material coverage 变化；不要单纯用 global dirty 开关。消费者要在独立变更时得到正确更新，不用每个模块创建一套 Scene 镜像。
- GPU world 维持紧凑稳定 instance/asset/material/light 索引，发布只更新受影响的列和必要派生结构。实例拓扑变化、变换、材质结构变化、纹理驻留、光源变更对不同产品影响不同。
- 事务统一 commit/abort 与 fence：未提交 candidate 不能污染已发布状态；当前帧借用 snapshot，GPU 在途旧资源按 fence 退休；发生超预算或编译失败，要保留明确未就绪的事实，不把旧快照冒充当前完整世界。
- 共享源的几何、材质、灯表与大部分世界加速数据只建一次。多视图可有合理不同 cut、视角/分辨率和历史，不复制世界级驻留或无视点的光学产品。
- 减少图层：如果 `GpuRenderWorld` 和 `ScenePublication` 都协调同一发布、ready/lease、退休等流程，合并真正重复的职责；如果一个是场景翻译另一个是并发 GPU 发布，保留有意义的分离。不要重命名 3 个 owner 到 6 个 owner。

**推荐更新形态：** 用现有变更列、局部影响范围和 GPU work list。运动物体保守地使用 swept area 和真实旧/新几何，跨空间/影页/历史复用按真实依赖处理。发生删除、变形、透明变化时也必须正确，让动态成本随真实变化而增长。对完全静止、未引用的场景不产生重型无条件更新。对更新不可完整的近似域标明影响，不能伪造旧历史仍是当前事实。

### 4.3 Virtual Geometry / View：沿用先进骨架，重审全局工作

保留 GPU-driven 实例/cluster 选择、层次裁剪、HZB recheck、冷热数据、量化位置、支持实际 VG 页、自动硬软光栅分流。优化方向：
1. 选择与遮挡只生产真实候选。两阶段 HZB 必须对 dynamic objects、camera change、新显露、WPO、Alpha 保守，不可为降低 work list 静默丢面。保留必要 late recovery，核对更新 HZB 的实际需求。
2. 屏幕几何 cut 不是整个世界唯一物理几何；共享 canonical ID、bounds、页、实例变换与变形。主视图、阴影、二次查询允许不同合理 LOD 支持。各 cut 差异需有误差定义，不对缺页把未查到说成确定 miss。
3. SW/HW 的选择根据真实 projected work、覆盖、复杂材质与设备特征，16px 阈值仅当前参数不是产品原则。不一定要将所有 MASK、hashed、WPO 强制 SW；已存在的 HW 路径应继续真实工作。软件光栅应有证明的净成本降低，若 HW 更快不强制 SW。
4. Winner key / barycentric / attributes：优先由最终胜者恢复少量真实属性，避免先对全部可见三角形展开大量 intermediate。使用 geometry/material identity 对齐 shading、motion、coverage 和可追踪命中。
5. VG page demand：主视角、shadow、secondary ray 对同一源页的有效请求尽可能共享 locality 与请求去重；优先满足真实需求，跨视图和光学 domain 公平；异步回读可以消费下一帧请求，禁止同帧 CPU blocking。严重缺页不能谎称已拥有完整物理数据。
6. 大网格、薄面、植被、WPO、非均匀 transform、双面及 alpha 边缘对实际帧的几何贡献不丢失；共享 WPO 求值逻辑，必要上下文中特化，不把旧粗世界当事实。

结构阶段只建立共同世界发布、几何事实和 query/visibility 的归属，复用既有正常几何实现；具体 threshold、tile 策略、page prefetch/compression 等在后续几何攻坚中根据实际工作量选择。不再由历史“GEOMETRY_VISIBILITY COMPLETE”锁定内部设计。

### 4.4 World Query：保留已有全局查询、清理 GI 残余责任

现有 `WorldSceneQuery` 已是全局真实共享 owner，实际持有 `GiSceneQuery/GiSceneLease/GiSceneMaterials`、Core8 与 exact Alpha 的准备/资源；不能重建一个平行共享 query。去掉其真正无价值的 GI 私有依赖，而不为重命名重写实际查询。不必凭空重写 CWBVH8、压缩 micro-leaf、实例层次和命中解码。本地 agent 可以评估更优 data layout、build/refit、traversal、压缩形式，最终只保留实际产生净收益的实现。

**最小语义接口（概念）：**
- `traceFirst(segment, flags, scene)` — 在明确区间/支持内的首个交点；带几何/表面身份，不默认恢复完整材质。
- `traceVisibility(segment, transportContext)` — 遮挡或透射语义、必要 alpha/coverage，能在确定遮挡后早退；不能拿 any-hit 作透射。
- `evaluateSurface(hit, needs, footprint)` — 只执行消费需要的覆盖/法线/材质闭包。
- 廉价 screen/影图/粗代理可由实际需求使用并提供确定支持判断；必要精确补查由算法调用，未决定创建 global trace service、全局异步队列或宏大 query DSL。

实际实现可内联 WGSL、同一 kernel 使用 fast path，或选择按真实成本紧凑的分组/队列。没有强制所有查询调用跨 pass 的 runtime service；GPU shader 的内联与融合是允许且重要的优化。共享事实、共同参考语义、相同查询可共享结果才是重点。

**高频问题必须具备必要精确解：** Alpha/薄几何、透明透射、镜面、玻璃边界、近处遮挡，需要同真实三角形/属性吻合的信息。粗代理可做保守跳空、候选筛选或低频积分支持，但粗查失败必须返回不确定而非黑/天光。对光路需要真实表面时，查询不能把源 ID/材质和当前屏幕混用。容量溢出或未知区域保留必要补查或者明确不完整，既不能无限补所有像素，也不能靠截断伪造正确；若补查量过大，说明普通表示尚未把足够工作转为低成本路径，应改变算法而非降低标准。

**研究候选：** 现有 CWBVH、coherent packet/ray order、变更局部 refit、compressed quantized bounds 与 occupancy 加速的组合。对于屏幕不可见、镜面、玻璃等高频，适当局部重核可以是最优净成本。不要把所有普通 diffuse 路径都送到精确软件 BVH，以 92ms 候选代价证明“物理必须慢”；它仅否定该工作组织。

### 4.5 光源、阴影也属于统一事实

`LightDatabase` 应提供共同 lights/env/emission 源语义与必要空间组织。主表面灯光分配、source radiance、二次连接与介质使用同一物理灯源身份、单位、衰减与形状。不同消费者的可见性可以由 CSM、local VSM、screen、真实 segment 查询等实现，**相同光源 ID 不等于相同可见性查询**。需要相同位置、方向或积分域、时间和 Alpha/透射约定才可复用。

阴影的实质是光源可见性和滤波支持，不单独发明暗化模型。继续保留方向 CSM/local VSM 中有价值的页与失效、filter、光源投影，按真实光源、受光区、运动变化和预算请求。不要按历史文档假定已退休方向 VSM 仍存在，或为了命名统一建立另一个全局阴影缓存。高密真实区域灯应研究 hierarchy/importance/reservoir 或 tiled/clustered light lists 的实际净成本；少灯场景优先轻量直接求积。

## 5. 材质、纹理、主表面和稀疏着色

### 5.1 Canonical Material 成为公共物理求值语义

保留 AppearanceGraphCompiler 的依赖裁剪、canonical 常量、TextureSource/Product、实际闭包语义与 GPU material program 编译。重新审视 `GpuNativeMaterialScene`、publication、bindings、NativeMaterialProducts、作为真实上游仍活跃的 `GpuMaterialStore`，先迁移 GpuMaterialStore 的真实 slot/graph/routing/texture generation 上游，随后将权威材质身份、program identity、GPU 内容和使用需求归属清晰，**一个材质事实可以有多个特化求值器，而不是多个互不相等的材质事实。**

编译输入应区分：
- 材质结构变化（改变真实 program/依赖）
- 参数/纹理内容变化（更新必要数据，不默认重编译）
- 消费需求（coverage-only、surface closure、ray hit closure 等）
- 平台特化（binding/layout、format、subgroups 等）

真实消费者控制依赖；例如 shadow/visibility 对纯 opaque 不需要 Alpha 纹理，MASK/透射则需一致覆盖。材质求值对主表面与二次命中采用同一 BRDF/BTDF 参数与纹理语义，允许不同 footprint/LOD 精度有可解释支持域。半透明需要实际 coverage/transmission；不能把 alpha-blend 语义偷换成体吸收，不能为反射重新编译一套不一致的 PBR。

材质闭包应支持已有目标域：漫反射、多类金属/介质镜瓣、合法 layered/coating/rough transmission/发光等按真实需求执行。不存在的 lobe 不执行/分配复杂闭包。主表面 ID 和必要 motion 可共享；仅对复杂闭包使用稀疏池或临时专核。避免每像素大通用 struct、每个消费者另存完整数据或无实际使用的 shader variant。

### 5.2 纹理：按源统一、按真实消费特化

保留普通 bank、VT atlas、tail pages、feedback、GPU BC 相关有效产物；各物理格式可以分 bank/atlas，不强制 bindless。统一 sampler、mip、normal filter 与色彩语义，真正同纹理数据共享；必要的不同格式/coverage 精度明确原因。软/硬件采样路径必须同语义，不因为选用低码率或缺页让材质看起来平坦、错误透光或假镜面。异步细化保留明确 pending，不将 coarse mip 的不确定高频冒充完整精度。

材质编译/图缓存只覆盖真实就绪需求与可证明的预热集合。不要为多个物理未启用消费者预备 PSO 和 binding；Pipeline 编译队列与程序缓存审查完整冷启动，不以“预编所有 variants”掩盖运行时峰值。复用 identical code/layout；避免开辟每个 scene 的无意义全套 program。

### 5.3 主表面生产与着色组织

Visibility buffer / deferred 的优势是**只对真实可见表面求值**，而不是开辟新的数据搬运洪流。
- 直接消费 winner 与紧凑表面产物，保留共享给光照/反射/时域的必要信息；短生命周期或独有信息现场重建是否更便宜，由实际消耗决定。
- 无复杂材质不生成巨大 closure queue、unused tile directory/lighting publication。复杂材质通过实际 bins/tiles，避免全屏执行最贵 shader。GPU 只根据实际 work list 调度；GPU 分箱必须计入读取、原子、scatter、间接 args 与分歧收益。
- 统一世界查询和 primary context 对真实材质语义的解释；不要因为已存在 `GiSceneMaterials` 就复制所有 native closures 到单独不完整的材料世界。
- 模型化流量：1080p 2,073,600 像素，一套 16B/px 逻辑表面 payload 已约 31.64 MiB；若整套一次写一次读，60Hz 仅理想裸 payload 流量约 3.98 GB/s，不含 depth、历史、实际格式、压缩、cache 命中和重复读写。不是硬件 PMU 结论。先减少不必要完整 surface products，再众核优化。

保留 `NativeSurface`、Native execution bins/sparse closure pool 中实际有净收益部分；把 `OpaqueDeferredLightingPass` 等本身重复的 light resolve/closure 重放并入新物理产品。不要一次实现新的 giant shader，把复杂材质全部融合进每像素普通路径；统一语义可以 **分 lobe、分需求、按实际 material complexity 特化**。

---

## 6. 核心光传输：真正改变求解的工作量

### 6.1 推荐技术范式：Lumen 式混合实时光传输，但不是照抄 Lumen

针对通用 WebGPU/GTX1650Ti、现有 VG/Native Material/软件 CWBVH8 的现实约束，**推荐保留可见性驱动的主表面与真实精确几何基础，以低成本可复用入射/源辐射求普通光路，以独立高频必要查询处理镜面、真实玻璃和复杂介质**。这是实际推荐的生产范式，不是“任意算法都行”的空蓝图。其核心是让普通间接光成为稀疏积分问题，而非逐像素完整多跳求解。具体世界表示、卡片、surfel、稀疏距离场、重要采样及方向数据结构必须竞争，不预定某个名字胜出。

三项轻量、明确物理用途的数据产品（概念，不要求同名类型、更不要求三张全域纹理）：

| 产品 | 谁生产、谁用 | 一定不能混淆 |
|---|---|---|
| **真实表面和有支持的连接** | 由 VG/winner、世界 Core8、光空间及相机深度等真实几何产生，供所有传输 | 位置、真实 primitive/side、材质参数、法线、footprint、区间、可见性；SDF/occupancy 只提供有证支持的加速或近似，不承担源材质；屏幕未命中是不知道，不是真逃逸 |
| **可共享的源/入射辐射** | 真实源光、环境、几何与材质决定的直接/间接源辐射；接收端真实需要的方向/空间/时间积分。可由主动表面捕获、层次估计、probe/sample 等生产 | `L_o(x,ω_o)` 不是当前视角合成 HDR；diffuse 出射可在其有效方向域共享，specular/BTDF 需方向。irradiance 不是任意方向 radiance；直接项、反弹、环境与遮挡归属不可双计 |
| **按 lobe/层/介质求得的当帧物理信号** | 主表面、必要真实高频命中、体积/透明各消费的物理贡献，供重建和成像 | 输出是线性辐射/相应 transport，附对应的最少有效性/运动；不是再建一个永久统一全域数据平台 |

屏幕、世界及必要精确查询可以用不同布局，不能分别拥有另一套场景/材质/灯或不一致的物理语义。必要重核按**实际信息需求/不确定性**触发，不依据固定 roughness/距离/灯数来隐性删除贡献。更宽瓣更低频并不意味着可以忽略遮挡或高亮方向事件；镜面和清漆不能复用欠方向信息的普通缓存。

**2027-01-02 第二阶段纠偏施工合同（用户已批准）：成熟算法移植为主、EEngine 自主优化为辅，后续全部模块长期适用。** 优先选择 MIT FidelityFX Brixelizer SDK v1.1.4 的稀疏距离砖/分层追踪和 SSSR 的屏幕层次查询、Godot/Wicked 的有界表面及方向重建内核；参考 Flax/Lumen 真实表面分工但不复制商业许可代码，不照搬固定天空、不可支持假命中、静态几何限制及巨型 GPU 布局。

1. 真实世界空间及源产品：依托 `MeshSdfFormatV1`、真实实例/VG/Native，按实际源身份主动生产有界表面数据与共享入射光，空间层级直接查 SDF；真实逃逸、近似候选、未决区别，光源、纹理驻留、真实材料和几何变化各自失效。
2. 普通光传输：屏幕真实几何支持 → 稀疏世界距离场 → 已生产真源辐射/方向信息，完成低频传播与积分；旧逐接收者全域四方向精确几何和逐命中精确影线/重复源求值，以及红的持久光路候选退出默认普通链，不在新产品后继续全域精准兜底。
3. 必要独立高频及时间重建：保留真实 Core8、Native 基础能力，对镜面、透射、薄物、动态未决等独立必要光路真实求解，接入共同源产品；退役被替代旧场、重复资源及历史控制；实际完整候选形成后集中判别性真机采集，未知不算零、测试不混新旧、真实品质和整帧净成本是唯一裁决。第二阶段未验收，不承诺12.4ms。

### 6.2 物理方程、估计与贡献唯一归属

```text
L_o(x, ω_o) = L_e(x, ω_o) + ∫ f_s(x, ω_i, ω_o) L_i(x, ω_i) |n·ω_i| dω_i
L_i 的来源 = 沿真实支持连接取得的出射辐射 × 真实透射/可见性
```

反射和透射按正确 BSDF/BTDF 测度、IOR、折射 Jacobian 及传输约定；delta、离散灯与连续 PDF 的测度分别处理。体积为 extinction、transmittance、emission 和 in-scattering 积分，不能拿表面 irradiance 充任方向性体积光。

| 路径贡献 | 默认生产责任 | 消费约定 |
|---|---|---|
| 可见表面发光 / 确定逃逸环境 | 统一源 light/material/environment | 各可见光路正确计一次；太阳盘与 IBL 的分工需明确 |
| 直接光连接（含局部灯/太阳/环境的可积分直接项） | 光源分布 + 接收点 BSDF/visibility，必要光图/精确连接 | 直接主表面、真实源表面更新、二次材料和体积可以共享同源灯与相同支持的连接，不共享错误位置 |
| 非零反弹的普通间接入射 | 有界共享辐射/剩余采样估计 | diffuse / broad lobe 按其真实方向积分；源出射包含前一反弹与明确直接项时，不能再次叠加已含项 |
| 高频窄瓣和传输界面 | 精确方向/几何和当前材料、必要端点直接与可共享的间接 | 共享低频项而非伪造完整方向 RGB；镜像可用匹配同方向的屏幕或其他数学等价采样 |
| 介质/透明层与复杂光学 | 真实介质段、界面、层序及必要光路径 | 先正确物理合成/透射，再正确时域；coverage、blend、介质吸收区分 |

若 NEE 与 BSDF 采样可能命中同一路径，用准确的 MIS/真实概率或可证明不重叠的划分；稀有亮事件不允许固定截断逆概率。对低频近似可研究残差：
```text
I = ∫ f
  = G + E_p[(f-g)/p], G=∫g
```
其中 G 必须真实获得或估计，p 覆盖非零残差，g 必须实际可计算，负残差不能截正。无偏性不是唯一品质标准，带偏近似只有明确支持、误差和净成本成立才可采纳。用历史样本的估计器须解释真实分布、时间龄、消失/改变的概率和 bias；不能随机少求贡献再用模糊掩盖。

### 6.3 新生产普通光传输：一份源表示、按需接收，真实余项

推荐先研究投入最有机会共享的 **真实几何绑定源辐射 / 自适应 screen+world final gather**，但先验不是“所有表面存一份辐射”。结构中先统一真实源、接收、数据身份、物理 query 与最终信号，让后续候选在同一形态下真实取代普通传输。实施时按下列物理分工选择最小必要实现：

1. **当前真实表面直接信息。** 当前主表面已有 winner、材质和灯源事实，Opaque 的正确直接照明按其真实物理分项产生。用于 GI 的当前屏幕 source 应优先从同一实际 surface 和真实源辐射取得；若接收器需要不同出射方向，必须只共享方向无关 diffuse 或实际方向表示，不能拿相机方向 shaded RGB。若 direct pass 单独全屏产物的额外一次写读比局部重算更贵，允许融合/按真实受益区域生产。具体修复不是重新声明 currentDirectToken，而是让 producer 在实际消费者依赖前且有真实贡献，并删除重复求值。
2. **必要离屏源。** 首选研究资产 primitive/meshlet/cluster 真实地址驱动的有限稀疏局部 surface radiance（主动 raster capture/cards、真实 surfel、或更优代表）。源的集合由已知真实区域/实际需求和动态影响产生，而非次级命中无限递归 birth；新增 source 不可每帧遍历全部容量或递归扩张。只维护有效源材料、几何支持、低/中频可复用项，方向性发光、镜像、玻璃、细纹理需要保留合格信息或必要精确样本。直接可见性由真实灯空间/共同 query 支持，不为每个 source 再强制精确全灯。主动捕获比历史 voxel stamp 更有机会保留真材质，但不能从真实表面几何覆盖推出真实光学匹配。若无法在实际动态更新和显存下经济取得足够覆盖，直接否决该源表示。
3. **Receiver gather。** 真实主可见表面、实际闭包方向、空间/时间与遮挡频率确定自适应接收样本域。相邻同物理支撑表面共享有效方向样本或低中频入射统计，而不是强制每个 tile 固定方向数或整帧固定稀疏格。深度/法线/材质/遮挡 discontinuity、近场、动态、新显露、稀有亮源需新鲜信息与高频样本；重建前明确未知。要允许稀疏估计，但不能把少采几倍的结果自称同品质。
4. **必要几何连接及终止。** 有证明支持的屏幕命中、光空间/真实几何代理可避免重复昂贵查询。近端可靠可跳部分区间，不能凭屏幕失败/粗SDF未命中就环境逃逸。用现有 Core8/Alpha/Native surface 精确求不可复用部分；对普通低频积分可按真实支撑的低成本估计与残差采样，不能强制全部未匹配接收点进入全量深层精确。未知比例过高或高频尾项吞掉收益是普通表示失败的信号，需要改变候选。
5. **动态/多次反弹。** 允许渐进、时空再利用、层次光交换或有界求积，只要处理同源改动、真实跨域遮挡/光照突变、首次显露及未收敛误差。几何相同不是照明未变；材质/灯光改动与遮挡的依赖应局部更新，影响超出表示能力则明确新样本需求/不完整，不能无限传播陈旧亮度。不得为所有 source 每帧重复两套直接和间接计算，也不得为深层回弹建立无界全场递归工作。

```text
canonical worlds+lights+materials → real primary & source surfaces
      → only useful source term/update
      → receiver demand; qualified screen/world, shared directional info
      → minimal necessary connections/evaluations for unresolved/high frequency
      → nonoverlapping contributions / temporal input
```

### 6.4 关键算法取舍与证伪

先选择核心研究而不是多个复杂机制一起推广。以下是**待证伪路线及选择规则**，不是固定的产品功能名单：

| 技术路线 | 理由及风险 | 快速否决条件 |
|---|---|---|
| 真实主动表面源 + 自适应 final gather（推荐首试） | 原几何地址/真实材质最贴近现有 VG 和 Native，省掉大量终点重复材质/灯光求值；真正离屏需主动捕获，动态/方向/可见性是成本与品质瓶颈 | 真实终点**光学可消费**率低、入口生成/更新成本吞掉求值节省、薄面/暗区漏光、基本普通链仍大比例精确补查则弃，不扫卡片容量 |
| 有界 sparse distance field / brick 作为低频连接加速（备选） | 稀疏层次快速跳空/方向近似，昂贵几何可仅对必要余项保留；但既有 CWBVH8 足够高效时重复场/构建维护不值，薄/Alpha/动态几何困难 | 实际必要连接的省时不足以抵消 brick 构建/更新或错误可见性；不能提取真实表面材质时不得把 SDF 当统一光学产品 |
| 纯接收端自适应 final gather + 精确少样本/层次光交换/残差（替代或互补） | 避免新源 atlas 的额外生产；改善估计的空间、方向和方差，而非固定全场采样；近场、高频、稀有事件仍需要支撑 | 同品质需要过多普通软件查询、历史拖影或大量中间数据，局部收益不能转为净帧收益则否决 |
| 全域固定 WRF／递归 source birth／全量精确波前（已证失败，不作为默认重构方向） | 现有粗场缺真实身份，固定尺度/无界遍历/大队列或反复 resolve 导致误差或重复成本 | 已有证据足以淘汰其当前形态；不能换名字重启。若新数学机制确实改变复杂度和支持域，才另提不同候选 |

具体结构性成本判断用真实 **同品质量** 的工作规模，例如本轮现有 `N_conn` 实际连接、`N_hitShading` 次闭包/光源/可见性求值、`N_sourceUpdate` 有效更新，以及历史支持、不可复用余项、额外访存。写成比较关系而不是宣称线性时间：

```text
目标: C_source(update + capture + shading) + C_receiver(gather + residual)
      + C_necessary_highfreq + C_reconstruction + C_storage/dispatch
      < C_current 同质量完整受影响链
```

GPU 各项可能并行、重叠、带宽/缓存相互影响；不把局部 ms 相加或用覆盖率乘历史总时间外推出成品。如果真实质量尚红，先用独立参考定义正确性，再比较实际对等候选。把“命中源地址”和“少做完整材质＋光源＋可见性”分开计数。每次候选只做一轮能推翻关键假设的完整小原型；判断源码、物理误差、真实工作和净成本同时成立后才推广到唯一生产链。不要重复未完成混链自然场景闭合。

### 6.5 直接光、阴影、AO：不要把可见性分成重复暗化

从 LightDatabase 的真实单位、形状、身份、区域/方向发光出发，所有消费者依据相同物理 light distribution。保留 CSM/LocalVSM 的具体有效数据；空间 light lists 是不同消费的加速索引，可有必要差异，但不可各自重建灯事实。少灯直接低开销求积；多灯使用有完整采样支持、真实 PDF 与实际可见性的 tiled/cluster/hierarchy/importance（适当时 reservoir）；不因容量或抢占顺序静默丢正贡献。同源同支撑连接才可复用可见性；主屏 CSM 不能概括所有离屏和体积位置。

环境/间接照明的遮挡应来自真实方向支持的积分。AO 仅当能表达尚未求解的近场物理项、且其适用域不重复已有 occlusion 才消费，不允许全局 AO 系数再次乘已正确遮挡的 GI/IBL/材质。独立参考分项判别 Lone Monk 暗区与日照遮挡，在实际生产中去掉旧环境启发式/重复项，而非关 GI、加亮度补偿。

### 6.6 窄瓣、镜面、玻璃、透明、焦散、介质

- **镜面/窄瓣反射：** 精确反射方向、真实几何/法线、方向性材质；可从匹配真实方向的屏幕光学数据、明确区间/支持代理或 CWBVH8/Alpha 获得查询。不能把粗低频源或 previous composited HDR 当同方向真值。复杂命中直接用同源 Native/BRDF/BTDF、真实 light/visibility，仅可共享合格低频间接项。高频专核、严格物理域的融合和分核均可，不让常规接收者付全量精确链成本。
- **实体玻璃：** 真实侧别、入/出界、IOR、Fresnel、TIR、长度与 Beer-Lambert、正确粗糙 BTDF；必要嵌套介质边界。薄片和实体不得混同，反射/透射都保留实际贡献。平面/薄片若有数学等价的屏幕或投影连接且真实竞争支持可独立研究，不能把之前被否决的投影原型推广。缺少精确出界或方向性端点不以任意背景/天空替代。
- **透明：** coverage/物理透射/alpha blending/介质吸收各自语义，层序与相应 opaque 背景有效；真实玻璃、薄层、普通 alpha 可不同 GPU 路径，不再拥有各自独立的材料场/世界查询/光源事实。正确 motion、transmittance、reactive 与历史支持，必要时按层/lobe 分信号重建；透明在 TAA 前后没有普适规则。
- **焦散：** 明确源→镜面/折射链→非镜面受光者/介质的生产归属。当前没有完整生产证明，不能因配置项存在而称完整。研究真实有限事件、光源方向采样、双向/局部光路径、几何投影或更优，严禁用便宜暗化/假光斑，亦不默认全场 PT；普通无焦散事件不承担独占成本。
- **天空、大气、云、雾、天气、植被：** 保留现役正确物理 LUT 与光照基础，各自只在真实消费者需要时有资源；太阳与环境不重复，真实逃逸才取环境。体积使用光路径的 extinction/transmittance/emission/in-scattering（各向异性需方向信息），不能直接取 surface irradiance。WPO/Alpha/动态植被进入共同世界几何/遮挡、光学变化与时域失效。清除 FogView 旧 undefined coupling/UI/graph/绑定后，通过新 transport 接真实介质光学信号，不默认逐像素软件路径追踪。

### 6.7 公开技术来源（不是移植清单）

- [Epic Lumen Technical Details](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine) / [Lumen Performance Guide](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-performance-guide-for-unreal-engine)：明确区分 screen、软件距离场、Surface Cache 与昂贵 hit lighting。借鉴以实际几何及源辐射减少普通求值；其画质、资产、硬件与工作域限制须独立评估，不移植闭源实现、不照搬硬件预算。
- [AMD Brixelizer](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer/) / [Brixelizer GI](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)：计算式稀疏 brick 几何、两级辐射/irradiance 信息。可研究专用布局，而 [AMD 对植被的分析](https://gpuopen.com/learn/brix-foliage-gi/brix-foliage-gi-foliage_in_brixelizer_gi/) 也直接指出 Alpha 几何代理及材质采样的限制。不能简单照搬将粗场当真相。
- [Compressed Wide BVH 原论文](https://research.nvidia.com/publication/2017-07_efficient-incoherent-ray-traversal-gpus-through-compressed-wide-bvhs)：对应现役软件 CWBVH 价值，不重复建设另一份 BVH，必要真几何路径关注 locality、短段、早退、布局和真实动态。
- [DDGI 原论文](https://research.nvidia.com/publication/2019-05_dynamic-diffuse-global-illumination-ray-traced-irradiance-fields)、[ReSTIR DI 原论文](https://research.nvidia.com/publication/2020-07_spatiotemporal-reservoir-resampling-real-time-ray-tracing-dynamic-direct)、[ReSTIR GI](https://research.nvidia.com/publication/2021-06_restir-gi-path-resampling-real-time-path-tracing)、[GRIS](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/index.html)：从各自明确物理量与采样分布中吸收思想，而不是依赖其硬件路径、历史寄存器/缓存成本。
- [Hierarchical Radiosity](https://www.graphics.stanford.edu/papers/rad/) / [Lightcuts](https://doi.org/10.1145/1186822.1073318)：层次低频交换和光源分组等可作为独立替代思路。

引用为公开一手资料；其中 Epic/AMD 当前说明已复核。具体实际移植时核对原论文、真实公开实现与固定 revision、许可、WebGPU feature，并记录来源；不复制闭源，不以他人硬件的数字保证目标显卡成绩。

## 7. 全局 GPU 执行、资源与平台设计

### 7.1 Renderer / FrameGraph 大幅减法

当前固定代码见第2节（RendererCore 8284、FrameProgram 1459、Lowering 4220、FrameGraph 2070 行）。行数不是 GPU 成本的证据；但是 renderer 里出现 device plan、场景准入、世界/视图状态、特性选择、各模块 prepare、pipeline 编译就绪、VRAM、graph 降低等广泛职责，跨多个模块重复状态值得结构性清理。

**目标 Renderer**：只组合 device/platform、world/view、资产和对外 API，进行一帧事务，向真实业务 owner 请求发布/节点/资源依赖并提交。不负责 GI 遍历、材质编译具体机制、阴影 page policy、各效果内部参数状态机。尽可能消除持有所有模块细节的 central owners bundle。

```text
Renderer.render(scene, view):
    acquire common published world / frame context
    encode actual world changes once
    construct or bind graph from real view/feature demand
    execute graph with single logical frame transaction
    publish completion and retire on correct fence
```

这段是依赖边界示意，不要求新增虚假 render wrapper 或统一异步 Promise 层。

先审查 FrameProgram 逻辑产品表达、Lowering 的大量 graph 节点、FrameGraph 拓扑缓存/late bind 的各自真实价值：如果产品层仅重复所有 owner 的状态和图节点、还需 Lowering 二次翻译，就直接用精简 graph builder / declarative dependencies 替换；若独立拓扑编译对成本或跨 view 缓存有证据保留则收敛为少量必要产品描述，禁止为历史 enum/节点名称维护兼容。统一 feature demand 来源（世界内容、应用意图、支持与实际消费者），一次选择，不能在 renderer/program/lowering/pass 反复判定。我不指定必须删除整个 FrameProgram 类，而要求没有独立实质价值的两级转换消失。

**FrameGraph** 保留宏依赖、transient lifetime/alias、真实资源 hazard、拓扑缓存、GPU command 形成；不能兼任物理正确性验收、全局枚举所有算法任务、内核细粒度 ray scheduler、旧 receipt 恢复。图 key 与真实 topology/layout/捕获资源所有权变化绑定，不能所有 scene revision 都强制 graph/PSO rebuild；同 topology 仅 late-bind 实际资源/尺寸。关闭态真正没有 pass 和独占 history；world work 多视图只编码一次。必要拓扑变化简洁可解释。

**执行事务** 保留 `FrameCoordinator` 与 `GPUCommandContext` 有价值的 abort/commit/fence；GPU frame 正常一条 command 提交组织（独立必要上传/异步资源准备如果存在也必须有清楚依赖和计价，不强制物理上所有 WebGPU 操作只有一次 submit）。功能独立私有 submit、等待 `onSubmittedWorkDone` 控制本帧、同帧 readback→CPU→GPU 治理必须移除。保留异步反馈和设备丢失正确恢复，避免无限防御分支。

### 7.2 GPU 工作设计：根据实际需求选择组织

目标不是 GPU 占用率数字最高，而是真实图像/物理工作最低时间。基本判断：

```text
NetGPU = useful shading & traversal + update/prepare + queue/bin/scan
       + cache lookup/fill + memory transfers + sync/idle + reconstruction
```

这不是可严格相加的硬件时间模型（可能重叠），是成本归因的范围。每次比较都要计入整个受影响生产链、常驻/瞬态/长尾与品质，不能只让一个 pass 变快而把成本搬到另一个。

- 按真实消费者产生 tile、instance/cut、light、surface/closure 与 query 需求。CPU 只看必要逻辑特性和实际输入变化；GPU 细粒度工作量由真实候选/间接 args 决定。
- 保留能在单 kernel 局部复用寄存器/shared memory、coherent transform、ray/texture访问的策略；有大量不同复杂度时用实际 sparse bins/queues。每个 compaction 要计入 scan、scatter、barrier、cache miss、间接参数与容量。无工作就不 dispatch 重核，不为了“统一”对所有像素写公共队列。
- 将普通 diffuse/宽瓣路径、必要复杂精确余项做合适分工；普通材质/少灯/无复杂光学不承担复杂路径 scratch/prepare。
- 对多模块同一物理事实只搬运必要数据；优先减少 full-screen 中间 HDR/GBuf/closure 历史的无意义往返。不同消费若需要异质布局，保留合理数据局部性，禁止一张超大“统一表”强迫所有线程跨宽度读取。
- 不按 GPU 型号选择物理删减，按测得的 lane/coherence/寄存器/支持能力做 equivalent kernel specialization。可用 subgroup/f16 未必更快；精度/算法支持须真实一致。GPU 未满要追命令间隙、短 dispatch、CPU 提交、等待、着色分歧/occupancy/带宽，不能用人为多算来填满设备。

**例：** 结构先行时取消现役反射/Glass 的 WRF 直接绑定、无真实 producer 的 currentDirectToken 消费及冗余光学准备，定义哪些真实 direct/source signals 可复用。算法时若验证 reuse 净节省，再加入最小产品；若缓存写入和读取超过重算，直接局部求值。这比先规定必须所有 direct 与 reflection 用一个全局 shadow/result table 更符合目标。

### 7.3 设备资源与 residency：一套真实预算，不是一套新的资源平台

保留 `GraphicsContext`、allocator、queue/fence、`ResourceAccounting`、`GpuVramGovernor` 的有效实现。审视 governor tick 与 growth 的先后（RendererCore:5120 等）、VT/VG/ordinary textures/geometry query/history/shadows/transport 的争用。估算/准入发生在分配峰值之前，包含：
- 世界级及 device 级常驻资源。
- 每 view 独占历史/output。
- transient graph 的实际最大重叠，而非 sum of all declared resources。
- 在途 upload、替换 old/new 同时存活、fence 退休前的重叠。
- 资源容量、实际有效范围、真实流送与涨落。GPU allocation API 记账不是物理驻留测量或显存总线字节数。

预算不足时优先释放无消费者资产、可重建的过期历史、投机 prefetch/unused PSO 等真正非必要工作。必要精度/工作缺口需显式支持状态、正确补查或可恢复资源调度；不能静默改变物理质量。资源治理不能让每个 effect 同时维护多个预算、lease receipt、ready/not-ready 主观状态。一个 buffer/texture 一个 owner+generation+fence，保留必要 allocator/handle，不重复在多个类层记录同义字节。按真实 demand 优先级分配，不为光传输开辟固定容量巨大 arena（除非证明确有必要和适应性优势）。

**关闭态与共享态**：无请求的 effect 不做独占重核、实际不需要的 history/storage（共享 neutral/capability 等有明确消费者的基础成本不冒充独占）；其他 effect 仍用的共享世界/光源/geometry data 不能误销毁，也不能因“可能将来有人要用”保持大片空 cache。资源记账和捕获默认轻量，对每帧 PMU/readback 只在明示研究运行打开。

### 7.4 冷启动、PSO、流送是实际产品能力

重新审查 `PipelineCompilationQueue.ts`、`RendererCore.canPreparePipelines`、material variants、各 owner prepare、asset streaming：
- 编译只针对实际内容和 capability 的可消费 kernel，以及合理、有明确收益的预热核心。材质结构相同复用 PSO，参数变动不应重复编译；过多兼容变体删减。
- 可安全并行 CPU/worker 和 WebGPU async pipeline creation；对冷 F0/首完整材质帧/首完整光学帧分开测量。绘出 sky 或已就绪部分画面并非完整产品；若受流送暂不能完整，明示 requested/available，不用“计帧增加”冒充完整。
- 流送、上传、编译与正常帧 GPU compute/render 竞争的成本要计入长尾。限额策略跟实际处理与硬件能力适配，不无限扩队列、保持巨大生存期或让 GPU 饥饿。
- 设备丢失重建有真实 scene/assets 可重播源，过期 GPU handle 无效，回收按必要 fence；不要在每个模块重复实现 device recovery manager。

### 7.5 WebGPU 能力计划

`WebGpuDevicePlan.ts` 的实际 requirements（core-features-and-limits、texture-formats-tier1、WGSL unrestricted_pointer_parameters 等）与用户“通用 WebGPU”的边界要重新审视：先以真实 native surface/geometry/material/transport 需求推导最小硬约束，必要项准确声明，非必要项不要硬依赖；仅基于标准且实际暴露能力，optional features/limits 按 device plan 统一选择。

未支持某格式、binding、WGSL 或能力时：有等价证明的特化则使用，否则诚实报告无法满足当前产品路径；不动态删镜面、玻璃、高密几何或时域贡献以“能跑”。BC/f16/subgroups/primitive-index/时间戳等可能带价值，但应依真实支持和成本验证；不得为了兼容构造第二套 Renderer。初期只用用户 1650 Ti 进行核心验证，后续用实际独显/集显/统一内存且满足 contract 的设备补齐，无设备实测不宣称已覆盖。

---

## 8. 时域、最终成像和观测

### 8.1 时域不是物理错误修复器

当帧 signal 的真实语义、历史有效性、当前 motion 一致是重建前置。不能把慢更新/粗代理漏光当成纯出噪，不能通过增加 history weight 把动态错误涂抹。

`TemporalFabric`+`TemporalHistoryRegistry` 已有 revision、曝光与 feature/resolution 等语义，`NativeTaaRuntime` 已有深度、reactive、reprojection、upscale 等逻辑；先梳理真实消费者：
- 全局统一相机矩阵、jitter、motion/geometry identity、pre-exposure 与提交帧事实；每种信号只持其必须历史，而不是再创建每模块重复 registry/revision manager。
- 反射估计、GI 辐射、光源 reservoir、shadow 过滤、透明层、体积等不都适合同一种历史。应共享有效上下文和算法中实际可复用信息，避免级联多次累积导致延迟/能量偏差。
- 源/材质/几何/光源真实变化、显露、光照突变、容量缺失、view cut、device change 精确传播必要失效；能局部处理就不全局清空，必须失效不能继续重用。屏幕相邻不等于表面相同。对高频镜面、玻璃前后层要以真实对应运动/位置/方向判断，不能依赖 opaque motion 单独证明正确。
- 正确 physical history 不等于固定帧数。历史可用于减少真实采样方差/复用有效样本；失效策略要有真实新鲜样本更新通道，突变时不能等待很多帧才修复。
- native 1080p 与可选 upscale 分开；允许明确用户选择的渲染意图/分辨率，禁止用低内部分辨率的性能宣称原生目标完成。
- 由真实生产 signal 决定采用 per-lobe 或合成后重建。若实际数据与有效性足以在一次重建获得相同品质，删除重复 filter；若高频/体积需要不同支持域，保留有价值的专用 filter，不建立所有信号统一的多层时域框架。

### 8.2 最终成像和线性物理真值

主光照/透明/体积必须按物理 contribution 与层语义合成后，再执行必要曝光、tonemap、显示、bloom、色彩管理等。真实独立参考比较固定摄影和线性 signal；自然摄影仅是展示域，不用修改 exposure/white balance 伪造物理能量正确。环境光/灯、材质、后处理之间不重复计光/随意暗化补偿。

保证已有必须的透明/玻璃/介质光学贡献参与合成或作明确不完整状态，不能为了简化 renderer 把这些能力退化为不真实后处理。

### 8.3 Devtools：可选真实观测，不是产品运行的控制平面

保留 `GpuTimingRuntime` 真实 timestamp 流、`ResourceAccounting`、`RendererInstrumentation`、必要的 capture/linear terms/scene identity 和现有 NVIDIA/浏览器诊断入口；统一普通 vs diagnostic。默认生产不建立重读回、全时审计 buffers、GPU work receipts 或重复计数器；诊断按真实实验指定开启，观测结果不会驱动本帧渲染。缺 timestamp-query 明示 unavailable，而不是 CPU 假装 GPU duration。GPU vendor PMU 或浏览器 trace 只在实际工具可获时归因，分别保留 ordinary timed run 与插桩诊断运行。

诊断只回答决定下一步的少数问题：真正耗时在哪里？工作量何时重复/无消费？真实表面/光路误差在哪里？特定算法额外流量/更新/方差有无净收益？首次准备和长尾是否被转移？不继续建立覆盖每个内部函数的合规 instrumentation。

---

## 9. 结构切换设计依据：切换前迁移与退役面

以下不是强制新目录或机器任务表，而是结构施工时一次性检查的**实际所有权/消费者**。路径名按当前 `engine/src` 定位；从 import、construct、prepare、encode、shader generator、bind/resource、retire 与实际调用追真实责任。不要为了让测试继续依赖旧内部接口而制造桥。历史源码仍可从 Git 获取。

| 代码面 | 结构中必须做到的变更 | 保留/后续算法 |
|---|---|---|
| `index.ts`、`assets.ts`、`integration.ts`、`devtools.ts`、Scene/RenderSource/Camera/RendererConfig | 四入口外部合同稳定；公开参数真实连接单一生产结构；清除无语义的旧内部开关与默认回退 | 完整资产、公开场景与多 view API，实际支持域 |
| `assets/`、`loaders/`、AssetRelease/OegPackV7/WebCookCoordinator、资产 cooker | 不可变 canonical product、按源唯一身份、共享材质/纹理/几何事实；删除独属于退役算法的派生准备，Loader 不拥有运行时 GPU | A→B 实际资产保真、解码/流送/离线 cook |
| `ScenePublication`、`GpuRenderWorld`、`GpuScene`、`GpuAssetStore`、`GpuModelResidency`、GraphicsContext | 真正清晰的 Scene→GPU world publication 与世界 bound lifetime；去重相同 ready/lease/version/资源回收 | 发布事务、变更日志、页/实例索引，动态增量 |
| `GeometryPageScheduler`、`GeometryPageStreamingRuntime`、`VirtualGeometryResidency`、`GeometryQueryDirectory/WorkingSet` | canonical geometry/ID、实际请求域、source page 与 device storage 的共享；删除因旧 transport 存在而无消费者的准备 | VG/Paged geometry、保守可见性和局部更新 |
| `ViewGeometryExecution`、`VisibilityFeature`、Native winner、HZB/material coverage | 一条主可见性生产链；surface、motion、shadow/query 共用真实几何语义；取消无消费者产品 | 真实 HW/SW raster、culling、动态 WPO/Alpha 支撑 |
| `WorldSceneQuery`、`GiSceneQuery/Lease/Materials`、Core8/Alpha/OMM | **直接复用已有公共 query owner**，按真实职责迁移 GI 私有命名的有价值内核；删除任何旧副份 cache/prepare/lease 与消费者绑定 | query、实际物理支持、dynamic/refit/精确高频，必要平台特化 |
| `GpuMaterialStore`、`AppearanceGraphCompiler`、`GpuNativeMaterialScene/Publication`、`NativeMaterialBindings/Products` | 首先明确旧 Store 的 slot/graph/routing 有效输出及全部 consumer，再将其迁到唯一 Native material publication；删除重复 GPU 表、生命周期与旧接口；不直接砍真实上游 | 同一 material 语义，coverage/主表面/secondary 的实际编译/执行与 texture footprint |
| `TextureResidency`、VirtualTextureResidency/Feedback、transcoder、binding policies | canonical texture reference、唯一资源拥有者、必要 bank/format/mip，移除旧用途制造的 GPU 资源 | 按需 VT/BC/worker、实际采样质量与带宽 |
| `NativeSurface`、NativeExecutionBins、SparseTileClosure/FinalPixel ABI、`OpaqueDeferredLightingPass`/shader、AmbientFill/AO | 剥离仅供旧 GI/环境/反射/重复 resolve 的中间层；主真实 surface、lobe、直接/间接光的实际消费者重新接线；删除没有生产者的 token 和无真实贡献的 placeholder | 真 winner/material/闭包内核，按 lobe 支持专用 shader；再优化 payload、真实 sampling |
| `LightDatabase`、`LocalLightWorkGenerator`、`FinalPixelLightingPublication`、`GiLightGrid`、CSM/LocalVsm/UnifiedShadowSystem | 单一 light fact，明确真正需要的纯索引与真实 visibility 域。旧 GI 独占 light grid 若无新消费者同步退役；不把所有光图合为假可见性 | 正确灯光、真实影图与精确查询按需，统一光源采样与动态 |
| `WorldRenderState.gi`、`GiRenderer`、`WorldRadianceField`、`ScreenProbeGi` 及 WRF WGSL、prepare/prewarm/bind/read resources | **退役现役粗体素 ordinary transport 生产责任**，不留下开关或运行时 fallback。将可重用屏幕交点/数学、真实源资产组件直接迁移；新 transport 唯一必要 consumer 边界覆盖 diffuse/specular/opacity/media | 第6节按物理需求设计新的真实源/接收估计器；不复活已撤回 source arena |
| `HybridReflectionsRuntime`、`SolidGlassRefractionPass`、`NativeTransparency`、refl_intersect/solid_glass WGSL | 去掉直接 WRF bind/coarse sky fallback、重复 lighting/secondary material 数据流；真实专用高频/界面核迁到共同 query/Native/source 事实；显式未实现才拒绝完整 | 独立必要镜面/玻璃方向物理，真正动态层重建、透明/介质 |
| `PhysicalEnvironmentRuntime`、FogView/Sky/Cloud/Weather | 独立正确环境与光源归属；清理 undefined GI coupling 及多余 graph edge，不重造整个天气系统 | 真实 atmosphere/介质物理，体积入射与透射、动态 WPO |
| RendererCore、WorldRenderState/ViewRenderState、FrameProgram/Bindings/Lowering/GraphCache | 删除重复 FeatureDemand/prepare/产品表达/状态翻译；直接建立基于真实 owner/work 的 graph；保留必要拓扑 cache 和 late binding，明确同一帧/多 view 共享 | composition root、真正的图编译、按需工作和资源 |
| FrameGraph、GPUCommandContext、FrameCoordinator、allocators、VRAM governor、DevicePlan、PSO queue | 保留真实事务、统一设备预算、实例与 transient 寿命；去掉重复 wrapper、私有提交、预编译、无效 ready/receipt；实际 layout change 才重建 | 单一资源物理生命周期、真实 hazard/dependency 和设备支持 |
| TemporalFabric/Registry、NativeTaa、Exposure、Present、成像/后处理 | 共用相机、motion、曝光/提交一致事实，真实 signal 和各自历史 owner；所有无消费者历史与旧 GI/reflection/glass key 退出 | 真实重建/曝光/显示，可选诊断，动态质量 |
| docs、tools、tests、examples、validation | 新结构替换后，保留和真实物理/现役接口有关的独立测试；旧实现绑定的无效入口同步删除，不为历史测试维持旧代码 | 独立物理真值、按需GPU锁、真实场景、采集、来源/许可和正常开发 |

### 9.1 接口与资源的结构切换方式

- `RenderWorld`、实际 query/material/light 和 `View` 边界优先直接复用现有对象与所有权。定义“source ID+当前版本”“查询所覆盖区间及材料”“光学数据语义”；只在实际生产者/消费者真正切换时确定紧凑 ABI。不先冻结所有未来算法的 buffer layout，更不建立跨全域的强制 giant struct。
- 业务 owner 只注册实际工作依赖/borrow 所需资源；Renderer 组合一次 Frame，Graph 执行一次真实事务。世界更新同提交只编码一次；view 拥有自己的接收与历史，不因多相机重复构造世界。新旧 source graph 不并行运行。
- 现役 WRF、旧 fixed probe、WRF readResources 后缀、旧 GI coupling 的 owner/create/prewarm/encode/resolve/bind/graph/history/UI/测试在 cutover 退出。XML/JSON/字符串 shader 入口、默认构建及 PSO 缓存都检查。已有数学和必要精确实现可迁入新所有权，不能从新函数偷偷回调老 GiRenderer。
- 缺少必要算法的标准 Renderer 调用或当前 requested feature，应**明确报告暂不可完成并避免执行假完整图**。可以明确 opt-in 独立小机制/诊断，不是默认替代；不新增资格机器。实际资源 pending 与永久算法未实现不同，用户可见初始化/prepare 状态应真实；已创建/在途资源按照 commit/abort/fence 回收。旧 `bootstrapShading`、`activeFallbackHotToggles` 的用途逐项核对，不保留长期伪装完整的回退。
- 结构中只建立真实有消费者的 producer/data/consumer；对尚未验证的候选数据结构，保留逻辑接口和不可用边界，不预分配巨型空 cache 或空调度循环。无条件运行的 pass、unused resource / PSO / history 均实际退出。保留可证明独立使用的现役工具与公开合同。

---

## 10. 最少实际施工阶段：结构先行，算法后置，最后集成

这是一次整体工程重构，不再用历史 stage/card/C/P/X 体系驱动。三段足够；内部依赖以实际源为准。第一段现已进行源码结构切换，现役实现和未完成能力以第0.1节为准。以下是各阶段的施工边界；第二段须待用户独立源码复审和明确授权。

### 第一段：整个生产结构 clean cut（首个交付）

同一工作区 master，保存可恢复 Git 起点及现有用户改动，明确阻断；不另开分支。**不要求每个中间 commit 画普通完整场景，不为通过测试接回旧链。**

1. **真实事实与所有权：** 从公开入口沿 Scene/assets/cook、RenderWorld/ScenePublication、device/storage、VG/material/WorldSceneQuery/light 全部建立唯一权威/实际增量与真实事务；已有有效核和公共格式直接迁移。可并行清理生产事实和 renderer/graph ownership，必须统一实际 ABI 与依赖。
2. **唯一执行/光学接线：** world once/view own history/real graph/actual command lifetime。定出真实表面、共同查询、源/入射/直接贡献、必要高频与介质、层信号和最终输出的数据边界；移除旧 WRF/GI/probe/镜玻璃/fog 直接依赖及其真实所有权，保留必要有效数学。新结构未完算法如实在消费处拒绝完整 production，不留伪结果。不要在结构阶段提前规定所有 future transport kernel。
3. **全工程同步减法：** 退役被替代的实际 producer、消费者旧调用、资源建立、shader/PSO、设置、history、旧工具测试、近目录旧规则；实际有效的独立参考、许可证、原始数据、公开接口与 source provenance 保留。改文档只维护当前这一页与必要技术说明，不再建新计划/门禁。

**第一段判定（一轮人工源码复审，不实现新 gate）：** 全工程从入口→资源→事实→执行→传输边界→成像/输出只有真实一条生产路径；实际有价值的算法已真实迁入；还未实现的具体求解在边界明确不可用，不启动假帧；旧冲突 owner、桥、初始化、默认 fallback、图/绑定/资源退出；真实生命周期闭合；可构建。仅在完整结构形成后做一次必要类型检查/构建，必要具名静态检查。不跑整场自然 GPU 来维持旧版行为。阶段提交、说明真实源码更改和未实现能力，停在用户独立源码复审点，等用户下一段授权。

### 第二段：根据真实依赖实现并审查具体算法

保持第一段唯一结构，不把上一步未完成的物理功能留成长期假产品。按少量完整工作域推进，可以并行独立实现但 GPU 严格串行、不打碎为十多个小卡：

| 实现域 | 真实解决问题 |
|---|---|
| 资产/几何/材质/灯/直接照明 | A→B 真源保真、真实 query/closure/coverage、动态版本，光源物理、真实 visibility/ambient 归属；第一段已正确迁入的无需重做。先建立真实 source 与主表面输入 |
| 普通 GI/宽瓣核心 | 第6节的竞争路线，真正消除重复 source material/light/visibility、普通深层重核；有界源/接收/更新与动态光传输，真实环境遮挡；形成完整单生产候选再判定 |
| 必要复杂光学与真实成像 | 镜面/真实玻璃与透明、焦散/介质、大气/天气，所有必要消费者同源物理，按实际域执行；实际动态与信号重建，避免画质与反应速度换性能 |

算法开工前由真实工作和数学明确“消掉什么付费计算、何时适用、真实复杂度、保守未知与证伪”。如候选全域工作爆炸、重复计算或物理不可能成立，先保留失败证据、替换根本机制。不要只是提高 buffer 容量、加一个 cache/receipt 或反复修改阈值。局部独立可判别验证仅按实际风险；若普通物理链未完整，不用整场 GPU 混合闭合来掩饰。每块完成源码提交与用户真实复审，不冒称最终产品。

### 第三段：完整生产集成、联合质量/性能挑战

只有完整真实单链、全部目标必要功能就绪才集中自然场景和独立参考，比较同实际品质、设备和分辨率的整帧净成本。联合 geometry/VT、光源、material/transport、时域、图/资源/启动与动态；尽可能逼近硬件真实有效工作极限。不为单一场景、单项计数或一个 pass 牺牲产品。必要真实 GPU Profiling、driver/device 支持和安全（历史 Nsight 未取得有效 trace 且设备曾异常，避免重复重型注入；实际工具明确可用方采用）。记录真实错误、未通过的能力和差距。完成后按用户要求提交、停止接受独立复审；不自动宣布 12.4ms 或 AAA 已达成。

---

## 11. 工程治理只保留最小入口

本轮前两个治理提交已经退役历史任务卡、旧验证包装、无消费者脚本及规则；不按母稿重建 `MASTER`、`ROADMAP`、`VALIDATION`、计划 JSON、证据状态机或授权证书。现役四份有明确职责的入口：本文唯一重构设计，[PRODUCT](PRODUCT.md) 唯一产品红线，根 [AGENTS](../AGENTS.md) 简明施工规则，[README](../README.md) 工程使用与按需验证命令。稳定技术 [WEBGPU](WEBGPU.md)、[资产/执行合同](specs/README.md)、来源与许可不属于并行施工方案。docs/archive 母稿原件及 Git、.local 保存的历史实验不能作为现役依赖，不应频繁复查或重跑。

独立物理参考、真实采集（Truth Lab/Diagnostics）、ECP 现场诊断、GPU Oracle 的实际可用机制、GPU 锁和普通验证工具保留，清理掉已被结构替换的绑定测试和脚本入口。当前 registry 并不意味着每项都必须运行，测试不可成为保持错误生产实现的理由。禁止再建设新的治理框架。真实问题的定向验证、明确源身份与阶段 Git 记录已经足够。

---

## 12. 真实产品验证与报告

以下是实际研发方法，不创建机器任务 ID、覆盖率 KPI 或固定全套矩阵：

- **结构：** 只需实际入口与依赖源码审查、资源生命周期及完整候选必要的 typecheck/build；非必要不运行 GPU。未实现功能不可宣称完整；有明确技术硬件疑点时才独立小验证并说明。
- **算法：** 用最小有判别力的独立物理参考：真实薄面/Alpha/WPO、直接光与暗区、镜面离屏、透射真实出界/长度、体积/焦散、实际动态；先解析概率/积分与真值，再选必要样本，不磨统计门槛、不用模型数当真实工作。不拿旧渲染结果作唯一参考，不对完整候选混用旧机制。局部实验明确不是全生产成绩。
- **成品：** Classroom、Barcelona、Lone Monk、原生动态中庭等真实代表场景，统一源/转换/生产 A→B→C、足够独立参考/相同电影摄影与曝光，分辨率明确。线性信号、几何+材质+真实光学分量、最坏 ROI、FLIP/JOD、运动和首次显露一起判断。参考噪声/资产转换问题按真实原因独立定位。
- **整帧同品质性能：** GTX1650Ti 原生 1080p 优先，稳定 GPU P50/P95/P99/Max、CPU 提交/wall、实际工作量与峰值、真实冷启动/首完整光学帧、真实资源压力/流送、多视图和符合能力合同的设备。普通计时与带诊断的 GPU 运行分开；使用真实 WebGPU 时间戳及能安全取得的 NVIDIA/浏览器专业分析，不假造 PMU。新增 prepare/update/cache/读取/余项/重建/编译及重叠全部计价，不能把局部节省相加当整帧净胜，历史错误低成本不能当同品质对照。

结果报告只包含实际提交、真实生产链与职责变化、物理能力完成/未完成、真实已测/未测范围、有效证据与当前最关键问题。没有结果就说没有；不拿文件数、删行、编译、孤立测试、计划完成冒充产品成果。

**最终裁决：** 本设计锁定目标、物理事实、责任边界及结构先行原则；推荐对现有 EEngine 最现实的 Lumen 式软件混合范式，但不锁死实现、不给 12.4ms 或任意场景等效 AAA 承诺。先完成单一真实全引擎结构，再落实有证算法。真正达到目标的唯一依据，是复杂真实场景中同时取得高品质、真实物理、稳定动态与最少有效 GPU 工作。
