# EEngine 全引擎架构重构设计

唯一全引擎设计入口。依据用户提供的《EEngine 全引擎架构重构总设计书》全局架构重置 v1.0（2027-01-01）及随后的源码复审，收敛到当前实际生产基础。本文是下一轮整体结构重构的讨论、审定与施工依据，不是生产完成报告，也不授权现在开工。用户独立复审确认后才开始整体结构重构；不执行旧 v1.3、DART、五大卡或阶段计划。

产品目标、设备现实挑战、物理及公开合同见 [PRODUCT](PRODUCT.md)；工程纪律见根 [AGENTS](../AGENTS.md)。内部算法不得为了满足本文概念图而维持已证无效的实现；用户目标优先。具体核心算法仍须依据真实成本、品质和支持域选择，未预定胜者。

## 1. 当前真实生产基础与根本矛盾

本轮工程治理的源码起点为 `317a8b896`。其生产代码已包含 `e14dd216b` 撤回失败的递归 source arena、source birth、primary_surface_incident 以及 glass_geometry_accel/path 候选；不能按旧附件快照 `d9d4296de` 当作现役职责再次重构。

- GPU-driven 虚拟几何、Meshlet/LOD/HZB、软硬件光栅、Visibility Buffer、Native 材质求值、资产与页面流送、CWBVH-8、Alpha 查询、CSM/LocalVSM 具有有效生产基础。不能仅凭名字、文件数或历史投入判断保留资格，也不为重新命名而重写。
- `WorldSceneQuery.ts` 已经是 GI 独立的世界级查询所有者，供阴影、GI、反射、玻璃和介质消费；重构重点是真实共享几何/材质语义、查询支持与生命周期，不再新建另一个共享查询器。
- `GpuRenderWorld.ts` 仍通过 `GraphicsContext.material_store.stage` 取得材质槽、Appearance Graph、纹理路由和版本，随后发布 Native 材质。旧材质发布不是纯类型残留；要迁移有用职责并消除重复表达，而非直接删除依赖。
- 现役 `WorldRadianceField` 为三层 64×32×64、0.25/0.75/2.25m、六轴向面体素辐射和间接传播；`ScreenProbeGi` 使用固定网格、屏幕近场及 WRF。粗源面、遮挡与有限扫描不能可靠表示真实表面、薄几何、材质或方向；粗查未命中被解释成天空。反射和玻璃直接绑定 WRF，继承错误。必须改变普通光运输的信息尺度，不能叠加全域重算、无限 source birth 或让大部分普通路径全量精确软件求解。
- `FrameProgramLowering` 仍有旧 fog GI coupling 接口（调用端为 undefined），以及独立 GI / opaque / reflection / glass / temporal / translucency 数据流；必须按共同物理职责和真实消费者切换。不能只替换 GI 名称而保留旧输入。
- `RendererCore`、`FrameProgram`、`FrameProgramBindings`、`FrameProgramLowering`、`FrameGraph` 的产品、特性、准备和执行有重复表达；GraphCache、GPU 事务、动态发布、资源预算、fence 和 retire 等真正有效的基础不得误删。
- 阶段一可信原始观察见 [阶段一证据](../validation/evidence/stage1-observation-2027-01-01.json)，不是本版本新测性能。历史 1080p 动态中庭 P50 19.40ms，独立画质仍严重未达目标；Classroom / Barcelona / Lone Monk 分辨率不同，不能直接比较速度。恢复正确性可能产生真实成本，不以旧错误画面作为同质量性能基准。

## 2. 目标：一条生产链、唯一物理事实、不同最优算法

```text
Public Scene / Camera / Renderer     Loader / Cook / immutable Assets
                 |                      |
                 +------ RenderWorld -- Residency / Device storage
                           |
               Geometry / Visibility / Query / Material / Lights
                           |
             Real surfaces and actual optical demands
                           |
     Direct + indirect + reflection + transmission + media
          shared physical information, specialized solvers
                           |
            Temporal reconstruction / imaging / output
                           |
                   Optional observation / reference
```

图表示职责而非强制目录、class、service 或固定 pass 数。不能用新 façade 包住旧链。Renderer 仅组合设备、世界、视图和实际一帧事务；业务 owner 保有算法与必要资源。FrameGraph 表达宏依赖/资源生命周期，GPU 根据实际工作量发出局部任务；不为全部像素预建通用队列。允许核融合和数据布局特化，不重复发明物理公式。

| 权威责任 | 实际分工 |
| --- | --- |
| Scene 与 Assets | 稳定来源身份、变更、不可变几何/纹理/材质产品；Loader 无长期 GPU 资源 |
| Device / Residency | GPU 物理分配、共享池、预算、上传、fence 退款；一个资源一个退休责任 |
| RenderWorld | 每帧一致的已发布实例/材质/灯、增量、世界查询及可共享派生事实；多视图不复制世界 |
| Geometry / Material | 可见性、支持区间、真实命中/覆盖/闭包求值，允许不同成本布局 |
| View | 相机、深度、主可见表面、运动、视图历史及输出；借世界事实 |
| Transport | 真正需要的光路、光源连接、辐射/可见性/估计/必要历史；不另建几何或材质世界 |
| Reconstruction / Imaging | 真实当帧信号与相应历史、曝光和输出，不弥补缺失物理贡献 |
| Execution / Observation | 宏依赖、GPU command、commit/abort/retire；可选计时及诊断不驱动本帧 |

最少语义：稳定 source/instance/primitive/material identity 区别于 GPU slot；一致的当前 snapshot、真实 geometry/content/residency 版本；明确实际 surface context 和 footprint；查询结果能区别确定命中、在完整支持区间确定未命中、合法近似及未知；光学信号声明 incident/outgoing radiance、irradiance 或已积分项，包含贡献、方向域、线性/预曝光、时间及支持。局部紧凑地表达，不创建通用证书、全局巨型 Surface、万能状态机。动态失效只传播真实影响；缺页、溢出、过期不能变成假天空、黑或 valid history。

## 3. 资产、世界、几何、材质与灯光

- 保持正式 OegPackV7、公开 API、外部稳定合同及真正原始资产; 若改变公开格式须经用户明确裁决。不同资产入口统一 canonical 物理信息，按实际消费 cook/stream，避免效应专属重复预处理。A→B 转换误差需独立于渲染误差处理。不重烘全部资产以满足结构阶段。
- 保留已验证的实例、页面、LOD、HZB、软硬件 raster、geometry query 内核，消除重复身份/发布与无消费产品。主视图、阴影、二次查询允许不同的合理 cut，但共用真实源几何、变形、Alpha 和支持信息；可见性 winner 只恢复必要属性。
- ScenePublication 与 GpuRenderWorld 的准备/提交/退休按实际职责收敛，避免每帧重建全域。可恢复阶段检查点依靠 Git；原子场景发布依靠真实事务和 GPU fence，不借旧 renderer 保活。
- 一个 canonical 材质事实及真正需要的特化求值：结构变化才重编译，参数/纹理增量更新，coverage-only、主 closure、ray hit closure 按实际需求。保留真实纹理采样、色彩空间、UV、mip、法线、粗糙度、发光、层状/清漆/透射等语义。普通材质不承担复杂闭包成本，不同物理格式可有必要 bank/atlas。
- `LightDatabase` 统一真实灯身份、单位、形状、强度和 authored 环境/发光；空间索引、光栅阴影与射线可见性允许不同实际结构。真实点/方向/区间/Alpha/透射才可能共享可见性，不能凭同灯 ID 复用错误遮挡。少灯直接高效积分，多灯按真实分布选择估计器，禁止截断正贡献。

## 4. 核心光传输：普通工作必须真正少算

反射表面出射的基本语义为 Le + ∫ fs Li |n·ω|dω。透射/介质需真实 BTDF、折射测度、extinction、transmittance、emission 与 in-scattering。统一光学事实、概率与贡献归属；NEE/BSDF 采样同一路径需正确 MIS 或明确不重叠。低频辐照度不能当任意方向辐射，合成 HDR 不能冒充物理入射。

普通 GI 与宽瓣反射需要真正降低独立昂贵工作量。可探索真实表面的稀疏方向性辐射、源/受光布局与局部动态更新、低成本合格屏幕信息、自适应 final gather、层次光交换、有限残差估计及更好的数学/公开实现。优先研究实际 WebGPU 无硬件 RT 的可部署高效混合路径；Lumen、Brixelizer、surfel、DDGI、ReSTIR、CWBVH 等均仅为研究候选，不作为必选架构。避免复刻未经证明的固定体素 RGB、全域 cache、源 arena、持久无界连接或普通全量精确波前；项目历史候选的失败原件仍可回溯。

- 源侧：真实几何、材质、灯与可见性导出的源信息，只有在实际物理支持域与净收益成立时才复用；离屏不等于无贡献。更新规模有界，避免把大工作从接收者转移到预计算/缓存。
- 接收侧：按真实表面、lobe、空间/方向/时间频率和变化选择最少采样；缺失支持不能虚构。近场遮挡、显露、动态、材质边界和稀有亮事件须真实处理；普通补查过多时应改变算法，不削减贡献。
- 镜面/窄瓣：保留必要真实高频几何与方向。适当的屏幕/世界查询先后及材质/光源求值可特化；只有真实匹配的方向辐射可消费，粗场不冒充精确镜面。
- Solid Glass / 透明：区分薄片与实体介质，真实入/出界、IOR、Fresnel、全反射、BTDF、长度和 Beer-Lambert，必要嵌套介质。coverage、alpha blending、物理透射与吸收不能混淆，合成顺序、层和运动必须有正确语义。
- 大气、天空、雾、天气、植被、焦散：保留已有真实有效物理基础，按实际贡献和支持域接入；太阳与环境不重复，真正逃逸才能读取环境，体积不能直接消费表面积分照度。不伪造未实现功能；特殊复杂光学仅对真实需要触发。

算法选择必须回答消除何种真实主要工作、支持域与误差、新增更新/读取/显存/重建成本，以及最小可证伪条件。允许大胆换方案、融合许可兼容成熟技术，保存原始来源。局部正确、理论射线下降或减少代码不证明整帧净胜。

## 5. GPU 执行、资源、时域与产品成像

- 收敛 Renderer、FrameProgram/Lowering 与实际图节点，移除重复 feature demand、准备/转译/预编译和过时 owner。真正有价值的拓扑缓存、resource hazard、transient alias、late binding、GPUCommandContext、FrameCoordinator 与 fence 事务可保留；按实际 topology/layout 变化编译，不因普通参数/场景版本强制重建。
- 只准备实际需要的 shader/PSO、绑定、缓冲区、纹理、队列和历史；无消费者时去除独占成本。稀疏工作、局部复用、融合或分核均按真实 GPU 执行选择，计入 scan/scatter/访存/同步/长尾；不强制巨型融合、全局 wavefront 或多层 cache。
- DevicePlan 以实际 WebGPU feature/limit 与 WGSL 支持为边界，不依赖未开放硬件 RT；统一资源预算、驻留峰值、在途替换和回收。真实可用能力选择物理等价特化；不能按设备静默关闭目标能力。冷启动、首完整材质/光学帧及动态资源竞争单独计价。
- 真实线性信号、相机、jitter、motion、几何与曝光统一；不同光学信号保留必要独立历史。每次复用明确有效性，变化后获得合理新鲜样本。不要靠历史模糊掩盖错误；必要 per-lobe、玻璃/透明/介质分信号重建。曝光/色调及实际后处理属于最终成像，不用于伪造物理准确。
- Devtools/ECP/真实时间戳/专业分析/独立参考只按实际问题使用；诊断结果不进入同帧生产控制。原始 GPU 观察、实际 frame 内容、原始参考与源码身份分开。

## 6. 施工顺序与诚实边界

第一份交付是**整个生产架构的真正 clean cut**。在本轮治理提交和用户独立复审后，才在当前分支开始。先统一 Scene/Assets/RenderWorld/Device/View 所有权与清晰 API，接入实际 VG、Native 材质、唯一世界查询和光源数据；替换旧传输、光学消费者、时域与执行的生产接线及资源所有者，退役无效旧接口、绑定、PSO、history、旧 graph nodes 和治理。不得新建空 façade，也不是只换目录/改名。未实现的物理能力明确不完整、不返回虚假结果；不接回旧 GI/反射/玻璃做自然整帧验收。必要有效算法直接迁入新责任。只在完整结构候选后做必要静态构建/具名检查，提交供用户独立源码复审。

第二份任务是按真实依赖研究并实现各算法：先真实几何/材质/光源/遮挡，再普通高品质高效率光运输，接着必要高频/复杂光学、动态与时域、最终全帧净成本。可合理并行，避免碎卡与机械测试。每种候选由真实问题和最小判别实验裁决；完整候选集中真实场景对照。成功后完整退役被替代的生产实现。

最终产品必须共同满足 PRODUCT：真实 A→B 来源保真、独立 B→C/A→C 画质、静态与真实动态、完整光学贡献、同质量 GPU/CPU 帧时间/长尾/资源与冷启动。既有 GTX1650Ti 原生 1080p 的 12.4ms 与 FLIP/JOD 是挑战目标，不是成绩或降标理由。未证明的性能、画质及支持域如实保留未完成，不以结构完成、实验局部通过、删行或启动成功冒充最终产品。

不恢复历史资格 ID、收据大卡、任务计划、固定样本矩阵或新门禁。必要的源文件/原始证据、人可读判断、真实独立参考、按需校验、阶段性 Git 提交和 GPU 安全锁足够。本轮工程治理结束后停止，等待用户正式授权整体架构施工。
