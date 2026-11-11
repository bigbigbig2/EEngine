---
state: generated
---
# 酒馆门前与快慢漫游：瓶颈重新归因

**本次近景的主要成本是接近满屏的 NativeSurface 像素着色，以及接近满负荷的 Low-Rate SSSR。原始远景的热点排序与调度结论不能替代这里。** 同时确认 VSM 在零页面更新时仍有固定生产组织成本；快速漫游会进一步增加其页面更新成本。没有证据把这些成本精确归结为DRAM、寄存器溢出或某一种硬件执行单元。

## 输入与证据范围

【实测】完整 Cooked Bistro Release `a82d3bae4dcd4c5f05dc7b0a07ec1b1523d19d3ff4cef80af20e8d72e08099b6`。相机 `[9,2.020384117508198,17]`，水平看向 `[5,2.020384117508198,3]`；门前Le Petit Coin招牌、门窗、栏杆与道路构图已经截图核对。原GLB五处垂直相交证实漫游路线落在Street_6225，眼高约1.69–1.70世界米。视线保持朝向酒馆，沿道路6.4m往返；这是局部门前暖驻留漫游，不代表整座城市冷启动/长距离驱逐测试。

![已核对的门前人眼构图](tavern-front.png)

【实测】RTX2060 SUPER 8192MiB、驱动610.88、Chrome156.0.8078.80。CSS/output/internal均1920×1080、DPR1、scale1；FOV60°，near .0258587885、far2585.8788506，沿用frameScene计算值。SSE4、HZB开启、Cone默认false；VSM Stable-PCF/default dirty budget1287；XeGTAO Fast；SSSR Low-Rate；FSR3/Jitter开启、Bloom关闭；曝光5，Sun Calendar第44日13时、纬度35°。完整Sun/Sky/IBL/Aerial链保持默认。Admission=`latency`、limit2。没有添加独立diagnostic submit，没有修改材质、渲染质量或生产算法。

完整条件见 [baseline-conditions.json](baseline-conditions.json)、[hardware.json](hardware.json)、[相机](camera-pose.json)、[漫游合同](road-measurement-contract.md)。[verify-evidence.mjs](verify-evidence.mjs) 对全部正式窗口核验质量、1920×1080和Admission一致。Presented FPS仍为unknown；CDP的ANGLE/D3D11信息不证明Dawn后端，后者仍unknown。

【实测】HEAD=`552595008ff4a1b2bdd2a4b168d3d774e77610b7`，master，测试时含本轮诊断修改和原有Zorah四文件修改。正式数据为 `.local/validation/bistro-front-2026-11-11-r2/`、其7组slice目录，以及 `.local/validation/bistro-road-2026-11-11/`。共 **9024个完整Capture帧**：静态含预检960、Slice2688、漫游5376；Live最近32帧tail不计入。每次运行sourceChanged=[]，缺失/无效时间戳、辅助记录丢失、FrameKey关联缺失均0。各会话最终Geometry及资源账本均0；完整核验见 [acceptance.json](acceptance.json)。

第一次静态尝试在第三轮前检测到朝向变化并拒绝，保留在 `bistro-front-2026-11-11/`，不混入正式数据。随后隔离专用Document人工输入，逐attempt核验锁定pose；脚本漫游仍正常驱动相机。Slice A初次编译发现重复`raster_flags`，失败目录保留；只修复A/B0/B/C诊断锚定分支后重采A/B/C。G/F/E/D/K的80组生成Shader修复前后文本一致，见 [等价性记录](slice-production-shader-equivalence.json)。正式G与漫游正常路径未被改变。

## 静态三轮：真实GPU工作已能解释大部分提交节奏

【实测】普通窗口每轮before/after各15秒，另有独立12秒最小host control、10秒Live、128帧GPU计时和2×64帧计数。稳定性窗口60秒，独立CPU采样5秒；加载、视角驻留稳定和至少120成功提交帧后开始。GPU计时不混入计数窗口。

【实测】本会话demo相对启动的firstUseful约51.397s、initial texture fullQuality约52.267s，应用门前pose后的当前视角ready约76.980s；完整startup-timeline保留中间精化状态。renderer自己的performance.now口径firstSubmitted=52,585.120ms、firstCompleted=53,215.565ms，首次completion callback间隔630.445ms不是首次GPU执行时间。150条pipeline累计compile45.714s、queue280.548s是任务累计量，不与启动墙钟相加；不能据此宣称CPU忙了326秒。

| 轮次 | 普通提交/s 前/后 | 普通render同步P50 ms 前/后 | GPU P50 / P95 / Mean ms | GPU有效帧 |
|---|---:|---:|---:|---:|
| 0 | 46.71 / 46.09 | 2.830 / 2.910 | 21.496 / 23.396 / 21.686 |128/128|
| 1 | 46.39 / 46.06 | 2.845 / 3.355 | 21.168 / 23.462 / 21.566 |128/128|
| 2 | 45.79 / 46.44 | 3.280 / 3.090 | 21.234 / 23.658 / 21.571 |128/128|

【实测】合并384帧：Command Span P50=21.365、P90=23.069、P95=23.462、P99=24.773、Mean=21.608、Max=25.821ms。普通4164提交帧的同步render P50=3.020、P95=4.545、Mean=3.214ms；提交间隔均值21.630ms，Submitted/s=46.247。正常completion callback latency P50=39.815、Mean=40.106ms，**不是GPU执行40ms**。不同attempt的RAF与ready重试、gpu-completion deferral分别保存在逐帧原始数据中；未提交attempt没有被当作提交帧。

【合理推断】`1000/21.608≈46.28`与普通46.25提交/s接近，结合普通稳定窗口GPU全设备利用率约96%，本近景具有明显GPU吞吐限制。这个比值不是Presented FPS证明，也不是同帧无采样GPU测量；Capture有观察者成本，CPU/浏览器/Admission仍影响尾延迟。相比之下，原远景约10msGPU与约56.5提交/s之间有大间隔，不能将该远景调度现象当成近景的首要解释。

### 不重叠GPU区间分解

【实测】生产区间union=20.527ms，unattributed=1.080ms，overlap=0。每帧原始ns区间在`gpu-pass-profile.json`，归因使用FrameQueries的同域interval union和端点扫描；没有父子scope双算。command markers不覆盖queue.writeBuffer隐式事务及尾部query resolve/trailer，因此不冒称整块GPU或屏幕呈现周期。时间戳量化通常32,768ns，短pass的零值不等于精确零成本。

| Stage | 均值ms | 占Command Span | 关键事实 |
|---|---:|---:|---|
| Surface | **9.008** |41.7%|Native kernel8.766，bins等约.242|
| SSSR | **3.593** |16.6%|Base接近全Low-Rate像素发Ray|
| VSM Producer | **2.685** |12.4%|静止dirty=0仍有固定组织与shadow work|
| FSR3 |1.857|8.6%|完整默认Native AA链|
| Geometry/Visibility |1.509|7.0%|主视图选择、packet/indexed raster、recovery|
| XeGTAO |.990|4.6%|Fast，temporal/full resolve占显著部分|
| Temporal classification |.293|1.4%|完整seed/identity消费|
| Environment resolve |.243|1.1%|全屏消费；不等于Surface内IBL|
| HZB |.229|1.1%|两次实际构建|
| Present encode |.121|.6%|GPU输出pass，非Display Timestamp|
| Unattributed |1.080|5.0%|Copy/Clear、未布点与调度区间未进一步确认|

不把unattributed全部叫Barrier，也不归给邻近Shader。不同模块计时已经互斥，但架构优化收益仍有数据、编译、cache与调度耦合，不能机械相加。

## NativeSurface：实际像素与重复恢复，而非主要由28个命令造成

【实测】384帧精确完整visibility-key census：有效像素 **2,045,356/2,073,600=98.638%**，空像素28,244，invalid0；compact模式28 route/28 dispatch，20个bin/program有像素、6个binding set参与。bin1与bin14分别约1,253,244和582,347像素，合计89.74%有效覆盖。132个材质共享这些program/bin，不是132个shader或逐材质实例命令。bins队列分配10,887,296B，scratch128B，实际active bin/tile groups约38,736；dense模式未执行。

【实测 + 源码可推导】按bin覆盖加权，vertexColor输入覆盖2,045,356像素，uv0覆盖2,036,098像素；lit正常路径还请求position/normal/tangent。它们是program依赖工作量，不是编译后每字段真实load指令数。R是由mask/broadcast规则预测的恢复次数，实际Geometry Completion/Vertex Decode硬件执行次数没有直接counter；控制头transformedVertices=0也不证明着色器没有解码顶点。

【源码可推导 + 实测】classify/finalize等约.242ms，真正native kernel约8.766ms；把28个dispatch简单合并不可能解释或回收全部9ms。平均每个active bin/tile约52.8像素。已有Single-Primitive Broadcast在本视角已经减少约682,799次恢复，即有效像素的33.4%，不能将当前实现描述为“没有Geometry Cache”。

| 每8×8 Tile完整唯一Primitive数 | 平均Tile数 |
|---|---:|
| 1 |9,662.4|
| 2 |5,656.8|
| 3–4 |4,171.8|
| 5–8 |5,545.9|
| 9–16 |4,566.4|
| 17+ |2,434.8|
| 空 / 部分活跃 / 全活跃 |362.1 /145.0 /31,892.9|

【源码可推导】由exact bin masks预测的当前winner恢复 `R=1,362,557`，primitive-tile incidences `U=182,172`。无限Tile cache理想少恢复 `R-U=1,180,385`，即86.63%当前恢复次数。**这不是Surface省86.63%，U也不是全局唯一可见primitive。** 约78.1%非空Tile的全Tile unique≤8，92.4%≤16，只支持有限cache容量研究，不能直接给出按像素加权的真实命中率。

【源码可推导】完整GeometryCompletion声明约368B；16项连同winner/entry/instance约9–10KiB共享存储，在16KiB设备上必须扣除既有变量、barrier和并发税。368B是结构布局，不是每次真实DRAM读取。按U落地完整per-tile预计算产品就约67MB，另有像素映射、完整key去重/临时集与pass；旧远景“几MB”预算不适用于这里。全局unique primitive未测，故全局Visible Geometry Preparation的真实分配与回本未知。详细公式见 [cost-model.md](cost-model.md)。

【实测】主视图selected/produced/attempted/written约5,925 meshlets，节点测试5,275，emittedTriangles控制计数约558,658、selectedVertices642,705，status/rejectPressure=0。emitted计数可含多batch及恢复实际工作，不能冒称最终全局唯一可见三角形。硬件indexed路径、frustum/current-HZB恢复保持默认；没有为测试启用独立软件光栅质量路径。

## Shader Slice：材质与内联VSM都有实质成本，IBL也有可观影响

【实测】每种3×128完整帧。以下是NativeSurface kernel的均值，不是全Command Span：

| Slice | 语义 | kernel ms |
|---|---|---:|
| A |corner/coefficients几何锚定|2.564|
| B |A + center/邻居输入、导数锚定|2.705|
| C |B + material evaluator输出锚定|4.786|
| D |真实共享BRDF、单位入射|5.399|
| E |D + environment|6.146|
| F |实际Physical Sun + environment，无inline VSM|7.549|
| G |正常inline VSM|8.679|

【合理推断】`C-B≈2.081ms`支持材质求值/纹理路径值得优先审查，`G-F≈1.130ms`支持inline VSM有实质成本，`E-D≈.747ms`支持environment消费不可忽略。`F-E≈1.402ms`包含真实太阳/大气及耦合差异。A的2.564ms含人工anchor和输出，不是精确几何时间，也不能证明生产G中的几何成本等于2.564ms。

【实测 + 限制】E-D的整个command差值达3.058ms，远大于kernel差.747ms，说明下游SSSR/历史/图像改变足以污染“整个帧差=IBL成本”的解释。G的独立会话均值8.679与静态A窗口8.766有小幅差异。各slice capture时钟约1850–1920MHz，温度约69–83°C；没有随机交错、锁频或硬件counter。这些差值包含DCE、liveness、cache/occupancy、频率和下游消费变化，不能当精确源码指令计时或同画质可回收收益。

【源码可推导 + 实测覆盖】每有效像素加权静态material query约1.949次，合计约398.6万次program query/帧。它不是398.6万次texelLoad；动态分支和software logical-domain过滤另有展开。可见材质具体hardwareDomain=false比例尚未映射，不把最坏64load当平均值。

【源码可推导】Diffuse IBL4次显式load、Specular双mip8次，Coat激活再8次，DFG另计。所有可见bin为lit；用有效像素作宽上界约2454万次基础environment load/帧，但真实activation、Coat覆盖、cache miss未知。环境预过滤更新与运行时消费不同；稳定窗口pipeline无新增完成，不因IBL存在就假设每帧重建预过滤环境。

## VSM：零更新固定组织和运动更新分开，消费另算

【实测】静态dirty/selected/pending pages均0，shadow queue attempted=written=27,991。仍有60 chunk对应120个compute scope、61个atlas render scope（含初始化）；编译caster raster的CPU encode约.789ms。Producer内部receiver demand约.581ms，VsmGeometryRaster约1.350ms、atlas raster约.210ms；剩余含独立light-view几何、allocation/publication等。不能将整个2.685ms都说成Shadow Raster或可免费删除。

【源码可推导】`VsmGeometryRaster.encode`固定组织chunk并执行缓存bundle，即使indirect工作为0仍有pass组织。动态有效/空chunk的精确数量没有独立counter；页面0更新与固定命令数是已测证据，不假造每个chunk的三角形或draw活跃数。

【实测 + 合理推断】inline消费者处在Surface里；G-F约1.130ms是耦合Slice差，绝不再计入Producer。Stable-PCF每endpoint9次bilinear tap，双endpoint上界18；实际Q参与率、fine/coarse/miss、跨页和endpoint比例未知，不能用receiver demand替代它们。路线快去程Producer变重且dirty增多，有动态生产证据；详见下表。

## SSSR / XeGTAO / FSR3：近景已改变工作密度

【实测】Low-Rate仍为960×540、518,400work pixels，Base约511,538 Ray、8,088/8,160 Tile，即约98.68%像素和99.12%Tile参与；intersect indirect约7,993个64-ray workgroup。Coat Ray/Tile/GroupsX=0，GroupsZ=1是零X dispatch的参数，不是有效Ray。

| SSSR阶段 | ms | 工作形态 |
|---|---:|---|
| depth copy/reduce/noise合计|.156|全图/金字塔/固定噪声|
| workPrepare|.634|518,400work pixels|
| Base classify / args|.057|8,160tile及固定args|
| Base intersectAir|**1.110**|约51.2万Ray|
| Base temporal / spatial|.582 / .273|低率历史与邻域|
| Coat classify/args/intersect/temporal/spatial合计|.198|空Ray仍有完整历史/输出语义|
| full finish|.583|1920×1080输出，hook标签finish/2不是第三lobe|

【合理推断】近景Base已经接近dense，单纯加稀疏tile compaction潜力受限，反而应审查高密度ray遍历、重复邻域/属性消费和全屏prepare/finish。真实ray steps/hit/miss分布未计数，不能宣称已确认ALU或texture saturation。Coat空Ray仅说明本输入，不允许删除Coat能力、历史失效或必要初始化。

【实测 + 源码可推导】SSSR receiver分配66,355,200B，owned约101,043,108B，active（含borrowed receiver）167,398,308B；这三个数不能相加。HDR/temporal本帧逻辑写44B/有效像素，加入32B receiver为76B，近景约155.45MB/帧逻辑写；不含背景、其他阶段及cache行为。seed/response/双identity连HDR基础物理60B/像素，1080p约124.42MB，与receiver产品分开。

【实测】AO .990ms中，prep .061、main .160、fixedFilter .134、temporal .256、fullResolve .378。Fast仍是rate2、3slices×2steps、1filter；低率120×68组、全率240×135组按源码extent推导。main并非唯一大头，实际有效tap unknown。FSR3约1.857ms，其中accumulate .668、prepare reactivity .331、shading pyramid .258、prepare inputs .251、luma instability .151、RCAS .091ms等；其真实临时资源/首末消费与dispatch见baseline FrameGraph导出。没有把关闭FSR、降低AO/反射质量当优化。

## 门前同一路线：慢走、快走、停下与折返

【实测】每速度三轮20秒普通连续漫游+8秒静止观察，另有独立GPU/工作量轨迹。慢步长.025m/成功提交、快步长.1m；下表为相邻成功提交pose的移动段速度均值，非包含停留时间的平均步速。

| 输入 | 三轮实测移动速度 m/s | 三轮普通Submitted/s | 普通render P50 ms |
|---|---|---|---|
| 慢速 |1.125 /1.119 /1.126|45.13 /44.89 /45.18|3.410 /3.885 /3.745|
| 快速 |4.459 /4.453 /4.423|45.26 /45.34 /44.80|3.685 /3.670 /3.565|

【实测】GPU计时按phase关联，**未使用工作量窗口command耗时作为正常GPU成绩**：

| phase | 慢GPU / Surface / SSSR / VSM ms | 快GPU / Surface / SSSR / VSM ms |
|---|---|---|
| 去程 |22.601 /8.541 /3.498 /2.691|23.260 /8.643 /3.528 /3.123|
| 终点暂停 |20.437 /8.248 /3.402 /2.568|21.122 /8.553 /3.471 /2.832|
| 折返 |22.208 /8.433 /3.468 /2.483|22.576 /8.633 /3.542 /2.613|
| 起点暂停 |21.072 /8.740 /3.516 /2.421|21.378 /8.821 /3.604 /2.502|

【实测】工作量去程slow/fast dirty平均.219/1.173、Max6/8，pending Max0；折返dirty平均.041/.108、Max3/3，起点停下归0。去程meshlets约5231/5138，起点约5925、终点约3597；有效像素约205–207万，Base Ray约51.4–51.8万，Coat仍0。快速去程VSM生产更贵有相应page-work证据；不能把所有约.66ms的GPU差都归给dirty page，因为位置分布、速度、频率与未归因区间仍不同。按0–6m空间分桶的原始对照另存[motion-summary.json](motion-summary.json)。

【实测】暖驻留路段普通窗口中Geometry/Texture/VT上传增量均0、VT eviction/reload均0；read-byte总量未暴露，标unknown。VSM仍随相机产生dirty，Geometry selection与SSSR消费持续变化。这说明本路段快慢成本不能归因于大量资源上传，并不证明更远冷视图不会streaming。端点截图已预热两端，Capture导出间隙也停留，不能冒充冷路段或全程无缝GPU录制。20秒普通窗口连续驱动；所有5376 GPU/计数帧都关联到了pose/phase，missingPoseJoins=0。

## CPU、稳定反馈与观测者成本

【实测】普通Surface preparation均值每窗1.01–1.21ms，约占同步render三分之一。Capture的Scene prepare .042、View prepare .259、Execute3.612、Pass encode3.332、finish .009、submit call .033ms为各自口径，Execute已经包含pass，不再次相加。3ms同步render也不代表整个主线程只有3ms工作：反馈consume/Promise任务可能在其外。

【实测】静态384工作量帧FrameGraph cacheHit=1、miss/eviction=0；稳定B新pipeline完成0，prepared cache没有未准备使用。现有证据不支持“稳定帧每次重新编FrameGraph/Shader”的描述。Pipeline/BindGroup每次查找或创建的独立精确计数未补齐，不能从Surface静态校验重复推导为每帧创建全部GPU对象。

【实测】独立5.82秒CPU采样中，VT `reconcileDemand` self约207ms、`observe`197ms，`validateProfiles`83ms，GC75ms；是统计self samples，不是逐帧精确CPU scope，也不能与异步wall相加。源码`reconcileDemand`每次合并primary/query、扫描desired、重建admitted/pool capacity，稳定帧仍可能有工作集管理成本。

【实测】60秒B里Geometry resident4137 pages/176,129,408B，VT2706页/56,111,616B，前后相同；Geometry/VT/Texture上传、VT eviction/reload和新pipeline完成均0。Geometry与shadow反馈提交增加899/885；VT rescued计数增加117,232，源码含义是refs从0再次引用仍resident的page，**不是117,232页重新上传**。启动scheduler累计demandOverflow=5，不能称从未overflow；正式静态queue attempted=written/status0且驻留稳定。漫游会话普通窗口所见该累计值0。启动压力与正式有效样本分别保留，不掩盖容量状态。

【实测】运行时33个Geometry Products共享设备池，resident cluster descriptors60,877；不要把主视图selected约5,925当全部resident meshlets。共享bank实分配181,398,528B、resident176,129,408B，差额约5.27MB；metadata68,911,600B，Geometry总250,310,128B，容量limit1,610,612,736B。共享全局列只计一次，不逐product重复相加。该free capacity不是已测连续空洞/外部碎片。Renderer统一accounting约1,036,959,900B、当时peak1,115,756,732B；旧owner subtotal995,257,683B与之不同，不能相加。report的fragmentation196,353,145B明确只覆盖asset/scene/material表容量slack，不是全GPU堆碎片；nvidia-smi约3.3GiB另含浏览器/驱动等，不与这些账本等同。

【实测】最小host control约46.79–46.96提交/s；普通窗口仍有有界逐帧host记录但没有GPU采样，不称CPU零仪器。Live增加约.87–1.92ms同步render，Capture增加约3.10–3.73ms，Capture提交率降到约39.85–43.27/s。Exact census本身scope296均值约**2.546ms**（含预检448样本），漫游约2.516ms；额外copy/readback还另有成本。它默认不执行，工作量窗口的24–26ms绝不冒充正常GPU成本，也不能简单减去2.5ms制造无采样GPU值。独立DevTools UI开销未隔离，unknown。

【实测】静态B GPU温度79–85°C、graphics clock1785–1905MHz、memory clock7000MHz，功耗132.8–166.5W；为真实stock持续负荷，不是锁频实验。Capture每窗只有约3–4个1Hz传感器点，不能逐帧用它校正毫秒。频率/温度变化可能贡献波动；没有thermal-limit同步硬件证据，不能确认具体降频原因。全设备GPU util约96%与memory util约26%不能冒充浏览器独占ALU或DRAM带宽counter。详细记录见[sensor-windows.json](sensor-windows.json)。

## 数据完整性与仍未测得的部分

【实测】所有正式会话release后资源账本0，diagnostic hooks、RAF、observer、三槽readback与counter释放；专用Chrome、Vite和nvidia-smi进程结束。没有正式窗口GPU validation error或Device Loss。失败的A编译与朝向变更均明确排除并保留原始失败。

离线派生的道路GPU profile超过V8单字符串限制（完整输出约574.8MB）；已改逐窗口写JSON，并增加`gpu-pass-profile-index.json`及`gpu-pass-windows/`。完整数组仍流式保留，按窗读取避免字符串上限；不是只保留最近32帧，也不是删数据绕容量。源Capture文件从未超预算或截断。

【尚未验证】Register/occupancy/spill、cache miss/DRAM bytes、真实display presents、动态VSM参与/端点/跨页率、Coat IBL activation、hardwareDomain可见材质覆盖、全局唯一可见primitive、AO实际接受tap、SSSR平均ray steps/hit/miss，以及冷路段驱逐行为。候选收益使用可证伪成本预算，见[优化路线图](optimization-roadmap.md)，这些unknown不按0填入模型。

源码report仍标注既有source-material conversion limitation，visualChecks尚未完成全面参考图像验证。本轮截图核对构图和默认配置，没有把既有材质转换或全效果画质验证状态晋级；没有材质注入或调整曝光掩盖这一限制。

## 追溯入口

- [静态完整聚合](audit-summary.json)、[Slice](ablation-results.json)、[漫游phase/空间聚合](motion-summary.json)、[逐会话验收](acceptance.json)。
- 静态raw `A*-capture.json` / `A*-workload-part*.json`、`frame-timeline.json`、`gpu-pass-profile.json`、`workload-counters.json`、`memory-residency.json`；道路raw `C-road-*`及`motion-frame-timeline.json`保留每帧FrameKey、context、pose、CPU/submit/completion和GPU区间。
- 生产定位：[NativeSurface准备](../../../engine/src/render/surface/NativeSurface.ts#L389)、[bin计划](../../../engine/src/render/surface/NativeExecutionBins.ts#L143)、[已有broadcast](../../../engine/src/shaders/native_surface.ts#L646)、[诊断锚定](../../../engine/src/shaders/native_surface.ts#L730)、[Geometry completion](../../../engine/src/shaders/surface_geometry_completion.ts#L34)、[IBL采样](../../../engine/src/shaders/native_environment_sample.ts#L19)、[VSM过滤](../../../engine/src/shaders/vsm_sampling.ts#L291)、[VSM生产owner](../../../engine/src/render/vsm/VsmGeometryRaster.ts)、[SSSR encode](../../../engine/src/render/reflections/SssrRuntime.ts#L879)、[VT reconcile](../../../engine/src/gpu/VirtualTextureResidency.ts#L812)。
- 工具定位：[runner](../../../validation/tools/run-bistro-audit.mjs)、[统一host与FrameKey](../../../validation/labs/bistro-cost-map/audit-host.mjs)、[道路轨迹](../../../validation/labs/bistro-cost-map/road-trajectory.mjs)、[精确census](../../../validation/labs/bistro-cost-map/surface-audit.mjs)、[interval查询](../../../engine/src/devtools/FrameQueries.ts#L77)、[离线分窗导出](../../../validation/labs/bistro-cost-map/analyze-audit.mjs)。
