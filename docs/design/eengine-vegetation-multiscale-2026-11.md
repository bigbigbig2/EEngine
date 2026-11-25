---
id: design/eengine-vegetation-multiscale-2026-11
state: current
verifies:
  files:
    - examples/integrated/pine-forest/main.ts
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/package/OegPackBuilderV7.cpp
    - engine/src/assets/OegPackV7.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/shaders/native/native_execution_bins.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_temporal_seed.ts
    - validation/labs/vegetation-platform/x1c-depth-mesh.js
---

# 多尺度植被设计：近景真实表面，中景树冠，远景林分

## 产品合同与决策

**选定架构：把空间准入与表示选择分开，允许表示跨越实例边界，但保持一个生产可见性和着色路径。** 整株共享的有限级网格、树干和保覆盖树冠是首选实现方向；最佳树冠几何、交接尺度、远景聚合形式仍需证据。旧部件展开路线不再施工，不以完成旧表、包或阶段为目标。

面向桌面 WebGPU、以静态场景为主的高密度植被。代表负载是 Pine 的林中近景、密林横移、贴地仰视、逆光天际线和远坡俯瞰；另加稀疏阔叶，约束方案不能只对针叶有效。相机移动、裁切、真实遮挡、开阴影和时域路径都属于正常负载。验收设备、阈值、未验证项和执行顺序只在[工作线](../workstreams/vegetation.md)维护。

- 近景保留真实表面、穿插、枝叶背光和可辨的运动。不同资产可选真实叶片、轮廓切割或 MASK，以同画质成本决定，不全局禁用 MASK。
- 中景保住投影覆盖、内孔、枝干轮廓、前后层深度和透射。宁可保留可辨的大枝，也不为追求一个根簇而把疏松树冠压成实心壳。
- 远景让成本取决于进入可见范围的林分和屏幕覆盖，不随每个已被接管的叶片或树继续增长。仍可辨的天际线或侧向视差要有空间高度；只有高差难以辨认时才允许由地形采样聚合覆盖。地被以覆盖场为远景表达，从同一份作者分布恢复近景实体。
- 已准入区域不得因流送、队列不足或帧提交失败突然消失；前后景不能被无有效命中的代理挡住。最小可绘制表示可以按区域而非按每株定义。分质量档是产品行为，不能静默改验收或以偶发缺页当作质量档。
- 非目标：通用植被编辑/ECS、运行时生长、超大世界重建、替换普通几何/材质/阴影/时域 owner。风是完整画质的一部分，但不是首个验证模块的依赖；首轮冻结风，不拿结果声称运动植被已通过。

## 现役对照

源码对照：`fc80ce20`。下表是当前执行路径，不是目标结构。已有数字见[植被性能记录](../performance/vegetation.md)；它们是各自版本和场景的证据，不是这份设计的验收结果。

| 边界 | 源码和当前行为 | 对新设计的影响 |
| --- | --- | --- |
| 作者源至 Cook | Pine 的冻结源、材质和放置经 `examples/integrated/pine-forest/cook.mjs` / `prepare.mjs` 进入普通 Release。`cook-offline-scene.mjs --vegetation` 另收 manifest、coverage、cardify、layout 等已有目录，调用 `assemblyStageA`，不是当前 Pine Release 的端到端入口。部分原型按文件是否存在复用，并非完整输入身份验证。 | 作者源和独立变换验证有价值；手工拼目录和文件名缓存不进入新生产路径。 |
| 装配遗留 | `AssemblyDag.cpp` / `BuildCoarseClusterLodV5` 生成 `PART_REF`、`PART_PROXY` 与粗层。`groundHandoff` 不生成粗层；单终端簇也可没有可画父层。`cells.mjs` 的植物又按材质域生成多条实例行；植物数不是种子数。 | 不复用“每个部件都能退父层”的假设，也不把材质域放在植物级选择之前。 |
| 包与发布 | `OegPackProductAsset` 和 Release 元数据 worker 已读 V7；普通页消费是 V5。`openOegPackV7` 可解析旧植被表，打开时仍整读 `PartInstance`。旧植被切包清单不是 `loadAssetRelease` 的布置入口；后者按 cell/block 读取正常产品、生成 `InstanceSet` 并挂入 Scene，`ScenePublication` 和驻留 owner 接手长期 GPU 生命周期。 | V7、V5 量化、认证 Release、共享驻留是普通几何真依赖，不因旧植被退出而回滚。文件偏移和实际首帧读取不能混算。 |
| View 工作、恢复与光栅 | `GeometryTraversalPlan` 从已准入实例组根种子。`ViewGeometryExecution` 使用帧实例、GPU 选择／恢复和 packet；`select_nodes` 没有装配展开，普通队列溢出有计数和截断。`FrameProgramLowering` 编排主深度、HZB 和条件式 late recovery 后的最终 HZB。 | 直接复用现有消费者，不把普通截断误当植被无洞策略；不为植被新增全屏 HZB，也不把两阶段恢复硬写成“总是一次”。收口前实际核算已有 producer、可省条件和真正消费者。 |
| 最终像素与阴影 | 主光栅提交普通 `VisibilityKey` + reverse-Z 深度。执行桶、NativeSurface、Native Temporal Seed 按类型约定解实例、材质、网格和时域身份。`ShadowGeometryWork` 共享 `main.instances` 的变换，仍有独立阴影遍历、局部脏页与栅格。 | 当前 GPU capture 可借原生评材公式，不是植被预过滤产品；主相机不产生阴影最终候选。未经全消费者迁移，不创造代理键或代理深度。 |

最强已知瓶颈是**放置进入帧的数量下限**：旧实景把 SSE 拉高也基本不减访问节点。旧的逐砖推算没有真实遮挡和逐簇 SSE，混用按域的放置行与斑块列表；其值不用于判断全新体积表征。X1c 实验在步进 miss 时仍写 A 样本的键，不能证明旧两遍设计的最终遮挡正确。现有切包与平台实验只供对照，不是生产就绪证据。

## 目标结构与选择权

```text
作者几何、材质、摆放
  → Cook：共享真实几何 / 保覆盖候选 / 由同一布置导出的空间聚合
  → 已认证 Scene Release：几何产品仍走通用 Geometry Product
     ├─ 后台：按区域预取并准入一个完整的最低表示，按需准备精化页
     └─ 帧内：按视图先剪空间层级，再选择完整的表示切割
          ├─ 主视图：合格几何工作 → packet → 唯一最终 VisibilityKey + Depth
          │          → 深度消费者、NativeSurface、时域种子与重建
          ├─ 光视图：独立选择合格投射工作 → VSM 已选页 → 完整页提交
          └─ 地形：只在覆盖产品实际就绪且接管时，由地形材质读覆盖
```

| 责任 | 拥有 | 不拥有 |
| --- | --- | --- |
| Cook／发布工具 | 作者身份与变换、共享网格、误差与代理证书、空间索引及最低表示依赖；对实际输入字节、配方、材质、工具版本内容寻址 | GPU 活跃槽、View 选择、生产队列 |
| Release／Scene 发布与驻留 | 验证目录、页哈希和依赖，按区域产生可准入代；几何与必要覆盖同代可读，预算仲裁、补页和 fence；Loader 不持有长期 GPU 资源 | 每帧哪株、哪簇、哪个像素胜出 |
| 每 View 的 GPU 工作生成 | 使用同一冻结 World 代，按视锥、保守遮挡、投影误差、可用容量选择完整工作；按实际需求发间接参数 | 作者内容、跨 View 槽生命周期、最终着色 |
| Packet、Surface、时域及 VSM | 主视图与光视图各自提交实际表面；Surface 消费最终赢家；时域拥有自己的历史；VSM 独立缓存和页失效 | 对未命中代理猜测最终深度；Renderer 不调度逐植物算法 |

两套层级区别如下：空间节点以保守世界 AABB 界定归属，可关联独立的 loader cell，但不是同一个 LOD 阈值；表示以资产局部空间误差（经保守变换缩放后投影为像素）和离线方向质量证书为输入。方向或尺度不在证书内时仍选细档，不把几何顶层哨兵 `FLT_MAX` 当有限表示误差。主视图允许迟滞和时间变化的噪声；阴影按光视域和投影像素选择确定性代理，覆盖域变化才纳入本地脏页。临界带可以请求两份工作，但都要进容量账；不通过全屏重置历史掩盖切换问题。若目标帧已需历史失效，遵从时域 owner，而不是借用另一个表示的旧轨迹。

### 表示在哪里切换

| 层级 | 正常输出 | 必须停止的工作 | 谁判定可以接管 |
| --- | --- | --- | --- |
| 近景整株 | 每个物种/变体共享真实网格及材质，树位置和变换独立；网格内部可继续用 `clusterlod`。 | 不把每根枝条提升成顶层场景对象；不因普通材质域有多条记录而多次决定整株尺度。 | View 使用投影误差；仍可分辨轮廓或穿插时保留真表面。 |
| 中景树冠 | 同株的树干/大枝几何与覆盖保真的分区树冠，优先用统一三角光栅。 | 不在每帧恢复已被代理代表的叶片、节点与 transforms。 | Cook 的质量证据给出可接管尺寸、方向和光照边界；GPU 只在证据和资源准入都满足时选择。 |
| 远景林分 | 一份真实有高差的聚合几何；当高差在画面不再可分辨时才可选地表覆盖。 | 被接管区域不遍历子树的逐株输入。把每棵树各换一个廉价替身不等于林分接管。 | World 的区域准入先保证有同代最低表示；View 独立判断当前投影可否终止展开。 |
| 贴地地被 | 同一源分布的局部近景实体及与地形共享位置的覆盖产品。 | 接管区不再生成地被几何。未就绪不能截断，不能用全屏采样换局部节省。 | 地形真实消费者和 GPU 可见工作同时认可同一接管域。 |

**与 meshoptimizer 的分工**：`clodBuild` 给定一个网格，回答内部簇怎么替换；这里决定当前还应不应该为某棵树生成根种子。即使林分代理最后选三角网格，它也能继续用 `meshoptimizer` 构建并进入同一个 packet。留的是成熟的几何内核，不是现役逐实例遍历一定不能变，也不是把每个物种的所有表示强塞进一条簇 DAG。

### 当帧完整性

选择单位是**能完整替代的区域或精化组**，不是提交一半后才补救的部件。所需页、全部适用材质域、派生工作和后续 packet 容量在替换前一起检查；保留父表示所需额度，细化只消费预算增量。所有子工作都登记成功才撤掉父覆盖；预算不足仍画父，缺页发延迟反馈，不用读回决定本帧。实现可分批保留和替换，不预定全局扫描；必须覆盖**节点、refs、packet payload 与 VSM 页**，不能只检查某个派生计数。

父表示尽量小且可推导。可辨林冠和地被不能假设某个祖先一定有网格：区域需要独立可画的最小表示，或连同其可读覆盖一起准入；加载尚未准入的区域不宣称 ready。地被接管用同一空间域和同一代表尺度规则，不用单株阈值和 tile 中位数假装互补。聚合覆盖并非原几何同一像素，交接以面积、空隙、能量和运动证据为准。

### 能撤回的实现选择

| 候选 | 选择 / 否决条件 |
| --- | --- |
| 仅把每个放置做得更小 | **否决为场景方案。** 可作对照，不能消掉逐放置 root。 |
| 共享整株有限级网格、树干和保覆盖树冠代理 | **首选。** 保持相同深度路径，避免通用部件展开槽与逐株中景的多波次选择。按 `meshoptimizer` 构造两种几何候选。若在合法交接域无净收益或无法保住冠层，否决具体代理，不靠放宽门槛。 |
| 通用 `PART_REF` 热路径 | **退出当前目标。** 只有真实多物种工作集撞到整株几何或驻留预算，且近景复用能覆盖额外节点、变换写读和完整性成本，才重新选型；不能以旧 ABI 已存在作理由。 |
| 图像／方向深度代理 | **条件候选，不是首模块生产产品。** 只在几何候选不能以目标画质足够早接管时进入。先确认命中才可提交最终深度；禁止偏近代理先挡住背景、后步进 `discard`。编译出的普通片元深度若太贵，再比较按需 tile 的精查，完整计库存、合成和溢出；可选保守深度不作正确性依赖。 |
| 逐砖光栅，以及离线体积拟合 | **否决前者，保留后者作为离线候选。** 允许拟合出少量表面、方向深度或统计，不在热路径逐砖。 |

## 下一模块：整株与树冠验证闭环

只对比**真实树冠的几何表示**。同一源由离线 Cook 构造三份验证 Release：完整几何参考、无专门树冠策略的共享有限级网格、保留树干/大枝并按枝簇或冠层区域简化的几何候选。分区按 authored 部件或确定性的空间索引，保原材质、变换、镜像和边界；同一个候选用不同细度 Cook 可选几档，避免变成只试一个模型。候选代由验证入口离线选定，镜头与试验场景指定对照工作覆盖范围；**不是在生产 Renderer 加 A/B 分支**，也不是在这个模块提前实现新的 GPU 林分选择器。GPU 仍由普通生产选择链完成可见性、遮挡与 packet 工作。此模块能测几何表示在特定尺度的成本，不证明外层 GPU 选择或林分已达标。

| 边界 | 第一模块的产品合同 |
| --- | --- |
| 生产者与输入 | 锁源几何、摆放与世界变换、原生材质图／纹理、法线和双面/覆盖，定义各候选配方。参考与所有候选共享 source 身份，单独记录实际发布哈希；任何影响产物的输入变更都不能读旧原型。 |
| 几何与发布产品 | 使用现有 Geometry Product／Scene Release；作者单位转换后以世界米解释变换，观测画质按同分辨率像素。输出普通可画几何和实际材质域，零覆盖是有效背景，缺产品／代际不匹配不冒充零覆盖。验证侧关联作者株 ID 和档位；不扩生产 ABI 或给旧植被段写新变体。 |
| 主视图写域 | `loadAssetRelease` → `ScenePublication`／驻留 → `ViewGeometryExecution` → packet／`PackedVisibilityPass` → 最终 `Depth`、`VisibilityKey`。只有实际通过光栅覆盖的片元拥有键与深度；对照同时观察重叠遮挡、近地深度、HZB 开关与恢复，而非仅画孤立剪影。 |
| 直接消费者 | 原生 bins／Surface 用同一材质与光照；已有深度派生与屏幕效果只消费最终深度，不能看到候选壳；TAA/FSR 读正常运动与历史身份；VSM 用自己的选页、几何工作和提交边界，至少有一个镜头外投射者；材质／VT、所选资产页失效通知照旧。跨档时域的正式合同留生产模块，不把独立 Release 切换当作同代 LOD 测过。 |
| 解绑与退出 | 无新增常驻 owner、无额外世界提交、无新增帧产品。实际三种输入由验证工具保存，不随生产发布；没有证据不能把某个候选提为默认。下一模块才接有界 GPU 表示选择，再做原子生产切换。 |

### 生命周期与帧顺序

- **稳定帧**：新 Release 通过普通准备链完成准入后，帧冻结 Scene 代和共享资源；View 先生成主深度和键，启用 late recovery 时复检并按现有条件形成最终 HZB。光视图独立生成投射工作并只提交完整页；Surface 与时域只读该帧已写的产品。首模块没有新 frame pass，基线和候选必须走相同配置。
- **移动、突转、换 View 或内容**：View 的可见选择、工作和历史是私有的；World 的作者分布、已验证页和冻结代共享。突转可降低精化程度，不能继续使用旧相机的可见集。几何、材质或覆盖换代准备匹配的新产品；旧代持续可读直到替换完成。后续植被表示变动不伪装成材质更新，也不让不同表面只凭植物 ID 继承历史，深度和运动仍须有效。
- **准入、上传与失败**：CPU 可以在帧间计划 cell 和预取；异步返回必须匹配 source generation、请求与 device epoch。页写入未发布区；同帧 GPU 读靠图依赖及写序，CPU 发布状态只在提交钩子前进，GPU 资源／槽只在最后消费的 fence 后复用。abort 释放未提交的候选并保留活跃代，不倒转已发出的 queue 写；设备重建先使旧 epoch 失效，再按原有 owner 重新准入最低表示。溢出或缺页继续使用同代已准入表示并计数，不升级为逐株 CPU 派工。

## 成本与能力

先比真实生产闭包。在对照中不把单株生成或发图成本藏在 GPU 计时之外；计划后续分开常驻、临时、上传、历史和 `active + candidate + retired` 峰值。用现有 Profile、真实 pipeline layout 与绑定统计，第一模块不得新增每像素附件、View 的持久表或额外帧 dispatch；任何实做发现要增加这些资源，都重新算净成本。资源创建前检查实际启用的 feature、绑定尺寸与数量、纹理格式、indirect、工作组上限；不依赖 mesh shader、bindless、64 位原子、多重间接绘制或保守 fragment depth 扩展。涉及 HZB 的现有能力按 `ViewGeometryExecution.viewGeometryStorageBuffersPerStage` 与 FrameGraph 实际绑定，而非旧文档里的手算常数。

| 机制 | 净变化 / 主要成本 | 理想、预期、最坏 |
| --- | --- | --- |
| 首模块几何对照 | 减候选三角形、簇、材质采样/层叠和投影页工作；增加候选网格存储，可能把顶点和页需求移到其他区域。比较实际工作项、读字节、采样、分歧、PSO/命令与 Cook/上传。相同两个附件和现役绑定，没有给新全屏固定成本找预算。 | 理想：大幅减网格且阴影也减；预期：可辨树干仍付成本；最坏：sloppy 破坏覆盖、减少三角形却加透明层叠或材质域数，直接否决。 |
| 树冠、林分替换 | 若 `N` 为可被替换的工作单位，`p` 为实际接管比例，`B` 为每项节省字节，`A` 为每项新增代理字节，`F` 为固定额外流量，则 `Δbytes = p × N × (B − A) − F`；看 `p=0 / 0.5 / 1`，盈亏在 `p > F / [N × (B − A)]`（仅 `B>A`）。GPU 时间另用同条件生产观测；不拿理论字节直接换毫秒。 | 0% 不应持续付重成本；部分接管计双份过渡；100% 若仍逐株扫表或逐树投影，没有实现林分的规模收益。若上界仍不赚钱，不发生产 owner。 |
| 部件与图像候选的代价 | 旧部件预案 `65,536 × 336 B = 21 MiB` 是单 View 派生记录推算，并非实测；不含身份、读流量、其他视图。图像档必须另算属性 `页数 × 格式 × mip × 代数`、最长光程采样、交叠时精查及最终解析。 | 前者可能节省多物种存储但昂贵于近景；后者只有能更早抢占尚昂贵的中景，才可能覆盖图集和合成成本。两者先不分配。 |

## 替换与删除边界

| 处置 | 当前源码族 | 限制与验收 |
| --- | --- | --- |
| **保留** | 通用 V7 读写、V5 位置量化/顶点解码、Web cooker、普通 Product/Query、认证 Release、几何驻留和 NativeSurface／VSM／时域。 | 不回退 V6，不重开通用实例／可见性 ABI。若旧类型名称仍被 V5 共布局或现役 writer 用到，不因名字删。普通几何专项是其 owner 的独立回归。 |
| **保留并解耦** | `Cardify.cpp`、`Cardify.h` 和共享 alpha 求值／ECOV：`MeshSdfMask.cpp` 调 `CardifyDomainV5`，`offline-mask-coverage.mjs` 直接导入 `coverage-descriptor.mjs` 的 helper；现役 foliage MASK、背光及诊断也不是旧装配链。 | 不按 `vegetation/` 路径整删。若拆共享 helper，迁每个实际调用者、Node/C++ 合同、WASM 发布收据；不改输出语义。保留真实可重现的源提取/变换验证，不让旧 manifest 变成运行时依赖。 |
| **切换时删除** | `AssemblyDag.cpp` / `AssemblyCook.h` 的旧装配、`BuildCoarseClusterLodV5`/装配序列化、`PART_REF`/`PART_PROXY`、旧 `vegetation-assembly` CLI、`assembly-stage-a.mjs`、旧 `cells.mjs` 布局、专属切包清单和路径缓存。 | 先盘点普通与验证调用、迁作者摆放与完整性断言，证明新 Release 生产消费；删除构建入口、标志、测试和引用同批进行。卡片几何化核心的其他用途不删除。 |
| **切换时收缩格式** | 旧 `VegetationSections.ts` / `VegetationFormat.h`、`OegPackV7` 植被 import/段/全量 `PartInstance` 路径、`VegetationPackInputV7` 与旧格式的 writer/validator、生成器、Web 桥接和对应夹具。 | 先核对普通包字节兼容边界；继续支持当前普通 V7 和共享字段，旧植被专属段明确要求重 cook，不静默忽略或解释成其他语义。若触及外部格式合同，按停问规则处理，不能以删旧植被为由启动通用 V8。 |
| **冻结为证据／替换门禁** | `vegetation-derived-overflow-gpu.mjs` 的旧 ABI 骨架、旧装配合同与 `voxel-budget.mjs`、平台 X1/X2/X3。 | 保历史结果和可复现条件，旧骨架不算生产验证。迁“配额差一仍无洞、缺页先保整组、身份不别名、无错误遮挡”到新消费者；不重冻掩盖改变，淘汰失去真实产品消费者的断言。 |

## 最小验证证据与来源

首模块必须能证伪：孤立树的方向/光照覆盖，树与树／墙／坡面交叠的最终深度及背景仍可见，镜头外投射者，沿轨迹的空洞/跳变，及普通 GPU 生产链的成本归因。后续每个切换才增加该产品的容量差一、局部页缺失、代切换、abort 和 loss 的合同。当前施工步骤、复现口径和具体门槛见[执行计划](../workstreams/vegetation.md#当前模块卡v0-树冠表示选型)，后续交付和删旧顺序也在同一页维护。

- **直接复用**：[meshoptimizer `9e1f07b1`](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)，MIT；几何侧用属性简化、meshlet、`clodBuild`/`clodBuildHierarchy`，本地 `GeometryCooker.cpp` → Geometry Product → 主/阴影消费。簇空间层级不是森林准入，不能给森林裁剪或代理画质背书。轮廓切割已直接依赖 Clipper2 / earcut，固定版本与合同见[几何来源账本](../porting/geometry.md)。
- **候选来源，不宣称采用**：[SmartImposter `fe2ac7cc`](https://github.com/SamG-Coder/SmartImposter/tree/fe2ac7cca5a12531b0a6c3bfc36d68f5008fde3d)，MIT；选帧、覆盖率加权 mip、命中与方向材料语义可局部移植。其 Vulkan 光追写真实交点，不移植执行模型；WebGPU 最终深度与竞争须独立验证。若确需 BC3/BC5，优先考察 [`rgbcx` 固定版](https://github.com/richgel999/bc7enc_rdo/blob/b9438627eef73a1157e84201b6fa6eb2ffd6d9f0/rgbcx.h)（可选 MIT），不预加依赖。
- **仅架构参考**：[Nanite Foliage](https://dev.epicgames.com/documentation/unreal-engine/nanite-foliage) 的多孔聚合体与覆盖保持；[Bruneton/Neyret](https://diglib.eg.org/items/9de7c594-877a-4d97-a2e0-bcab5acb10bf) 的远林冠交接。已查 [Proland 固定版](https://github.com/rubenanapu/proland/tree/e59a245f1f8901023c7cb726b4392b898113ec04/forest) 的树、地形与阴影 shader，GPLv3+／另行许可；只参考思路，不拷代码。不继承任何上游的帧时数字或质量档。
