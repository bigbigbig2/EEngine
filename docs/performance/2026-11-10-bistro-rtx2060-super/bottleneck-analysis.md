---
state: generated
---
# RTX 2060 SUPER / Bistro 全链路性能与架构审计

本文以下结论限于原始默认远景；旧 C-near 是俯视前移，未覆盖酒馆门前人眼视角。门前近景使用新的锁定输入、三轮计时/工作量和独立 Slice，见 [门前补测报告](../2026-11-11-bistro-tavern-front/bottleneck-analysis.md)。

本轮最重要的结论是：**原始默认 Bistro 的 GPU 工作分散在 VSM Producer、Surface、FSR3、SSSR 和 Geometry；正常提交节奏与 GPU Command Span 之间另有明显的浏览器/完成回调/Admission 间隔。NativeSurface 不是可以单独解释全部帧率的唯一热点。** 先重构 Surface 稳定帧 CPU preparation 和 VSM 固定组织有明确证据；Multi-Primitive Cache、SSSR 稀疏邻域和 Shader fusion 问题有潜力，但不能以恢复次数或 Slice 差值冒充已经确认的毫秒净收益。

本报告不实施生产算法优化。正式主证据是 `.local/validation/bistro-audit-2026-11-10-r4/`；所有 JSON 原始数据、Canonical FrameKey、timestamp ns 字符串、每 attempt pose、驻留/资源采样与温度/时钟记录均保存。小型机器可读汇总见 [audit-summary.json](audit-summary.json)。测量定义与接线图见 [measurement-contract.md](measurement-contract.md)，后续 Cost Card 见 [optimization-roadmap.md](optimization-roadmap.md)。

## 输入、环境与源码身份

【实测】HEAD `72900bd58b233d0457e3a1146b39bec35761deae`，分支 master，与用户给出的历史参考 HEAD 一致。本轮开始时 Zorah 示例已有四个未提交修改；本轮没有修改它们。诊断改动为未提交工作区，具体差异与逐源码 SHA256 见 [source-fingerprint.json](source-fingerprint.json)。不能只以 HEAD 一致宣称二进制/Shader 未变。正式运行结束 sourceChanged=[]。

【实测】NVIDIA GeForce RTX 2060 SUPER，8192MiB，驱动 610.88（Windows 32.0.16.1088），Chrome 156.0.8078.80。WebGPU Adapter vendor=nvidia、architecture=turing；标准 AdapterInfo 的 device/description/driver 未暴露，实际型号和驱动以 nvidia-smi/CDP 系统信息为依据。CDP 显示 compositor/ANGLE D3D11；**该信息不能证明 WebGPU Dawn 也是 D3D11**。WebGPU 后端的直接识别状态另列在硬件补充证据中，未取得时为 unknown。

【实测】正式矩阵结束后用相同Chrome/默认启动选项单独探测chrome://gpu；显示器60Hz、ANGLE D3D11，但Dawn Info为空，重新requestAdapter后仍未给出后端。保留 `chrome-gpu-supplement.txt` / `chrome-gpu-adapter-supplement.json`，因此Dawn后端仍unknown。该补充会话不是原矩阵进程，不拿它当原会话的直接后端证明。本机常规NVIDIA安装目录未发现Nsight Graphics，没有伪称采集硬件counter。

【实测】device 启用 timestamp-query、texture-compression-bc、texture-formats-tier1、primitive-index、subgroups 等。关键协商 limits：maxStorageBuffersPerShaderStage=16、maxSampledTexturesPerShaderStage=19、maxStorageTexturesPerShaderStage=8、maxComputeWorkgroupStorageSize=16384、maxComputeInvocationsPerWorkgroup=256、maxComputeWorkgroupsPerDimension=65535、maxBufferSize=2147483648、maxStorageBufferBindingSize=2147483644、maxBindGroups=4。完整清单在 [hardware.json](hardware.json) 与 [baseline-conditions.json](baseline-conditions.json)。有 feature 不代表每个算法都使用它。

【实测】完整 Cooked Release `a82d3bae4dcd4c5f05dc7b0a07ec1b1523d19d3ff4cef80af20e8d72e08099b6`，profile `exact-soa4-query4-image5-scene1`。来源 GLB 1,035,637,812B、2,829,226 三角形、132 材质、405 images/textures、1296 meshes、1591 primitives；源 SHA256 `fd2e08c41da4d89bba1b04f4bd8df4824c6937bbe53a17edd4e278f7e3b5f641`。加载的是完整 Release 产品闭包，runtime 按真实需求驻留；没有 fixture、删减模型或原材质替换。

【实测】保留 `frameScene()` 原始相机 `[198.26577287291752,162.7944584826143,185.14379808761575]`，forward `[-.6000000160,-.4999999935,-.6244997897]`，FOV60°，near .0258587885，far2585.8788506。CSS/output/internal 都为 1920×1080，DPR1，Render Scale1。图中对象看起来较小是源码默认 framing；有效表面只占约 5.46%，没有为成绩重新构图。

![原始默认 Bistro 相机](../../../.local/validation/bistro-audit-2026-11-10-r4/default-bistro.png)

【源码可推导 + 实测配置】SSE4，HZB 开启且 current-HZB recovery 没有被脚本关闭；Cone Culling 未启用（当前调用省略 coneEnabled，pack 默认 false）。VSM Stable-PCF、clipExtent .25、transition .11、depthBias8、angularBias .45、dirtyPageBudget1287；radius1.5 参数存在，但 Stable-PCF 使用固定 Castano profile，不能按 PCSS 半径解释。XeGTAO Fast：rate2、3 slices×2 steps、1 filter、scalar temporal/resolve。SSSR Low-Rate，maxRoughness .6、strength1、thickness .02m、stability .7。FSR3/Jitter 开启，1:1 Native AA；Bloom 默认关闭。Physical Sun/Sky/IBL/Aerial Perspective 生效，Sun Calendar 2026年第44日13时、纬度35°/经度0，固定曝光5。没有 authored local lights；本默认链没有 Surfel GI/Cloud/Fog/Transparency 实际生产阶段，不能拿未来能力当本次工作。

Geometry HighEnd 请求1.5GiB、四 bank；示例 metadataBytes 请求128MiB，实际共享 owner 的全局 limit/evidence 有独立协商值，必须读 report，不能当作已占满。Admission=`latency`，in-flight limit2、context capacity3，未改 throughput。所有 A/B 窗口有条件签名检查，C/E/D 另行标识。

【源码可推导】用捕获的实际device limits重放当前纯能力协商函数，默认VSM为4096² depth32 atlas（64MiB）、64texel page+4texel border、10clip、3136resident slots、90coarse reserved slots，raster page capacity=min(3136,1287)=1287；不把dirtyBudget误当整个atlas容量。VT默认color/linear/scalar预算128/96/32MiB、metadata32MiB、每帧upload4MiB/copies128，144tile、16×16 atlas slots、page identity capacity1,048,576、feedback queue65,536。完整派生结果与来源见 [baseline-derived-conditions.json](baseline-derived-conditions.json)，与原始实测JSON分开，未事后伪称新增GPU测量。

## 时间口径与正式基线

【实测】正式矩阵共51个保存窗口、3056个 Capture Frame，包括预检、A、C、E 的 timestamp 与独立工作量窗口；每窗 requested=complete，auxiliaryDroppedRecords=0。另有Live末尾96帧只作有偏tail证据，不混入Capture总数。A 主计时为3×128=384帧；普通无 GPU profiling 窗口6×12秒，另有3×12秒最小 host control、3×10秒 Live、60秒 B。预热、驻留与 pipeline 稳定通过后才开始；预检不混入 A。

| 默认轮次 | Normal before/after Submitted/s | Normal `render()` P50 ms（前/后） | GPU Span P50 / P95 / Mean ms | 完整帧 |
|---|---:|---:|---:|---:|
| A0 | 55.71 / 56.65 | 2.425 / 2.430 | 9.961 / 10.224 / 9.967 | 128/128 |
| A1 | 56.49 / 56.56 | 2.405 / 2.595 | 9.961 / 10.420 / 10.088 | 128/128 |
| A2 | 56.63 / 56.88 | 2.360 / 2.465 | 10.027 / 10.355 / 10.061 | 128/128 |

Submitted/s 是 host submit 记录，不是 Presented FPS。Presented FPS=unknown。每轮 P50/P90/P95/P99/Mean/Max/n/invalid 均在 audit-summary 的 windows 中；表只列关键值，不隐藏极值。GPU A1 Max15.270ms，其他两轮 Max10.355/10.748ms。正常 CPU 最大约4.3ms，normal windows 无 Long Task；不能从这点排除 GPU process 或系统调度干扰。

【实测】Normal completion callback 中位数约23.4–23.7ms，通常高于约10ms Command Span；这段包含队列、浏览器回调和调度，不是 GPU 执行。普通提交间隔约17.6–17.8ms，RAF 节奏接近该间隔。GPU Span 的倒数约100/s，与实际约56.5/s 不同；shader 即使缩短1ms，也不能直接许诺提交率提高到其倒数。

【合理推断】默认 A/B 主要受浏览器/RAF 节奏限制并与完成回调/2帧 Admission 交互；当前同步 CPU 远小于整个17ms，但它能影响尾延迟。**这不是已确认的 queue 硬件 stall 或 compositor 错误。** 本轮没有校准 CPU/GPU 时钟、真实 display timestamp、GPU process ETW 或硬件 scheduler trace，不能继续拆分那段差值的精确因果。

### GPU 可审计分解

【实测】以下为3轮384帧的互不重叠 stage 区间，取每轮均值的范围。各 stage 按 GPU interval union/端点扫描计算，绝不把父子 scope 累加成帧时间。

| Stage | GPU ms/帧范围 | 工作语义 |
|---|---:|---|
| VSM Producer | 1.997–2.035 | demand/allocation、light-view geometry、chunk scheduling、atlas raster/publication |
| Surface | 1.733–1.767 | bins、background/output 初始化、28 route 原生着色；包含 inline VSM |
| FSR3 | 1.658–1.675 | 完整默认重建链与 RCAS |
| SSSR | 1.369–1.381 | depth/noise/work prepare、两 lobe、full finish |
| Visibility | 1.028–1.033 | main-view traversal/packet/raster/recovery |
| HZB | .300–.355 | 两次真实 HZB 链 |
| XeGTAO | .302–.305 | Fast 准备、main、filter、temporal/resolve |
| Temporal classification | .280–.288 | full-rate seed/identity 分类消费 |
| Environment resolve | .157–.164 | 真实 full image resolve |
| Present encode | .106–.110 | GPU 输出 pass；不是 display 呈现延迟 |

Production union 约8.97–9.07ms，unattributed约.995–1.041ms（约10%），overlap=0；missing=0、invalid=0、mixedClock=0、out-of-span=0。未归因部分可能含 Copy/Clear、Pass 边界/驱动调度及未布点区间，**不能直接全归为 Barrier、显存流量或最近 Shader**。没有 Parent/Child 双算；一个 owner 可能横跨 stage，例如 ViewGeometryExecution 含 main/light view，不把 owner 排行再加到 stage 表。

command markers 在 main encoder 内，不覆盖 queue.writeBuffer 的隐式操作、尾部 query resolve/copy 和同次 submit 的 trailer；A/B pendingTransactions 记录用来判断盲区，不假装 commandSpan 是整个 GPU 或显示周期。GPU raw timestamp 普遍有32,768ns量化，短 pass 常为0或.032768ms。这里0表示量化后的完整 available sample；unknown/missing 从不填0。短 Pass 的逐帧相对百分比没有可信微秒精度，报告的三位小数不等于仪器精度。

### CPU 与工具自身成本

【实测】Normal Surface prepare 平均约.89–.92ms，约占同步 render 的三分之一；Capture 中 canonical CPU Execute 和 per-pass 时间更高。Scene/View/Execute/Pass 等 scope 是 inclusive；Pass encode 已含在 Execute，Surface preparation 也已含在 Surface pass，不再相加。

Normal 最小 host control 约56.45–56.55 submits/s，带逐帧 host 记录的 normal 相近，不能由此断言探针零成本，因为 RAF 限制掩盖吞吐小变化。Live 增加约.74–.97ms同步 render CPU；完整 Capture 增加约2.57–3.19ms，部分 Capture 提交间隔增加约3ms。A1/A2 Capture Submitted/s 分别约49.10/47.98，而 GPU Span 仍约10ms。这是重要的工具扰动证据，不能把 Capture 绝对提交率当生产成绩。

【实测】每个 A Capture 的128个 feedback-consume Job 都具有 source FrameKey，辅助记录无丢失。其 async wall P50约94–115ms，包含 fence/读回/调度等待，不是每帧CPU忙94ms。独立5秒 CPU sampling profile 另存，idle/program/GC 与具体函数 self samples 分开；该 statistical profile 不能当作逐帧准确 CPU scope。

【源码可推导 + 合理推断】`DevToolsRuntime.checkDirectoryBytes()` 在插入/更新 Job/Observation 时对完整目录 JSON.stringify/TextEncoder。Capture固定目录并每帧保留反馈Job/Streaming事实，目录逐渐增大，准确性修复后这项成本更显著。数据支持诊断CPU成本随Capture增长的风险，但本轮未再对该函数单独做因果计时，不能将全部新增2–3ms精确归给它。它是后续诊断工具优化候选：保留真实byte ceiling和不可变导出合同，用有界增量预算替代反复全目录序列化；不能靠删记录或关闭必需断言换低开销。

【源码可推导】Surface identity 把 Temporal/VT 的物理角色与静态 code/layout 放在同一个变化判据，导致稳定帧仍走 validateProfiles/createState 的 CPU 工作。既有 allocation、pipeline、BindGroup cache 已存在；本次没有证明每帧编译 shader 或分配全部 GPU资源。真实可删除的是重复静态准备和描述组织，估算上界是 preparation 本身。

**DevTools 修复与保留的失败：** 最初用销毁前 teardown.geometry 判断最终泄漏是检查时点错误，已改为 Renderer.destroy 后账本。初期128帧窗口被 JSON capacity 合同拒绝，根因是误用 Store 分配量作为序列化上限，保留原失败。r3 GPU帧完整但32条辅助目录被旧Live tail占满；已加 capture-boundary冷回收、显式256Job/512Observation预算、FrameKey、丢失硬失败与回归测试，并完整重采r4。未吞掉旧异常、未放宽GPU完整性断言。

## Geometry / Residency：工作与管理要分开

【实测】A workload 24个独立帧：约6129 visited nodes、6745 selected clusters/meshlets、2254 group tasks，predicted nodes1279、predicted clusters2067、current cluster tests2076、recovered nodes43；主 queue attempted=written≈6745。Geometry status/rejectPressure=0。最终控制头 emittedTriangles≈490,792，selectedVertices≈721,057。

【源码可推导】这些是 indexed packet 的生产计数，不是最终屏幕可见三角形数；没有 per-triangle 几何剔除，原生 clipping/raster 完成其职责。transformedVertices/emittedVertices 控制字段为0不能解释为“GPU不变换顶点”，当前 indexed pulling 并不在该字段记录 vertex shader invocation。最后window count≈69不能当全帧cluster总数；累计字段另有明确ABI。旧 HierarchicalWorkGenerator/MeshletWork arena 指标不能覆盖当前 G5 owner。

【实测】主 Visibility 实际113,270.875有效像素，1,960,329.125空像素，invalid=0。影子queue attempted=written=27,991，即使没有dirty pages仍产生独立light-view候选工作。只统计最终控制头不足以给每个 batch/window 的 capacity utilization；queue consumed/overflow 的旧通用指标有 not-instrumented 状态，Geometry status和写入守恒不能冒充每层队列全部容量指标已测完。

【实测】B窗口上传/eviction/reload、驻留、反馈读回和资源变化见 `stability-analysis.json`。全视角稳定后仍有几何demand feedback、VT feedback和CPU consume路径；“没有上传”与“没有管理工作”是两个命题。CPU profile 命中 demand decode、recordResidencyFeedback/consumeCompleted 和 VT observe。没有独立scope量化所有source/lease目录遍历次数，因此“不必要”比例尚未确定，不能把整个反馈链删掉。

【源码可推导】G5 resident position是3个u32 load，normal oct4B，tangent oct+sign，UV半精度4B/组、color4B，descriptor80B，frame instance288B。三角恢复按needs取3个角点。静态逻辑读取可推导，但实际缓存命中、重用、DCE及硬件vertex reuse没有counter，不能当DRAM流量。GPU Pool 的 allocated/resident/slack在原始evidence里分列；总resident bytes与全局bank capacity不是同一个口径。

## NativeSurface：已有广播之后还有多少空间

【实测】132材质归为28个native program/bin/route，所有route lit，compact模式，1个window、240×135=32400个tile。真实活跃bin-tile/workgroup≈3007.75，64lane共≈192,496lane，活跃像素≈113,271，活跃组内lane利用≈58.8%。空屏tile≈30,489（94.1%）；这是全屏空间分布，不能称生产Surface仍给每个bin执行32400个shader workgroup。compact classify/queue本身约.26ms，native shading约1.46–1.50ms。

| Tile属性 | 默认每帧均值 |
|---|---:|
| 全64活跃 | 1632.75 |
| 部分活跃 | 278.125 |
| 唯一primitive 1 | 304.5 |
| 2 | 307 |
| 3–4 | 314.625 |
| 5–8 | 305 |
| 9–16 | 282.75 |
| 17+ | 397 |

【实测 + 源码可推导】按bin-mask保留原生产广播规则，single-primitive broadcast groups≈611.875，mixed≈2395.875。恢复次数预测R≈94,124.375，原始active pixelsP≈113,270.875，现有广播已省P−R≈19,146.5次（16.9%）。完整key去重的primitive-tile incidences U≈18,160.5；无限tile cache理想再省R−U≈75,963.875次（约80.7%的剩余恢复）。三角角点调用上界从3R≈282,373降为3U≈54,482；不是全局unique vertex数量。

Tsurface=`F(Tgeometry,Tmaterial,Tibl,Tvsm,Toutputs,register/cache/occupancy)`，是耦合函数。恢复次数减少不等于总时间同比减少；U不是全屏唯一primitive数。16KiB workgroup storage限制下，完整GeometryCompletion+work/entry/instance的cache不能无限扩展。需要算K=8/16的shared税、查找、barrier和低命中场景；全局Visible Geometry Preparation还要算额外去重Pass、像素索引和数MB读写。本轮没有把理论次数上界转成已验证毫秒收益。

【源码可推导】每有效像素的主要输出逻辑写：HDR8B、Seed16B、当前Identity16B、response/reactive4B、两lobe SSSR receiver32B，共76B/有效像素，约8.61MB；整屏背景/初始化与分类消费另算。物理allocation：HDR8P≈16.59MB；Temporal owner52P≈107.83MB（seed16+response4+两份identity32）；receiver32P≈66.36MB；compact queue≈10.89MB。response与reactive是同一真实资源语义，不能双算额外4B。HDR来自graph transient/borrowed输出，不给Surface虚构一份长期GBuffer。

## Material / Texture / IBL / Inline VSM

【实测】bin coverage与每program静态query数量已导出 [material-program-coverage.json](material-program-coverage.json)；按有效像素覆盖加权约1.988个native texture query/pixel。这个指标不是texel load或cache miss；query的静态pointCount不代表每个动态分支无条件执行。实际resource bindingSet为0..6，TextureResidency自身bindingSetCount属于另一个owner口径，不能直接当GPU route切换数。

【源码可推导】`image_texture_sample` 当logical和physical domain一致时用硬件filtering；否则软件logical-domain anisotropic最多8tap×2mip×4load=64load/query。VT还有自己的page lookup/atlas filtering。**本轮publication导出未提供visible bin→具体source plane/hardwareDomain映射，动态software filtering覆盖率为unknown**，因此不能把64×1.988×P当真实平均纹理工作。VT实际wanted/used/missing、resident/upload等有raw evidence；被采样页逐query分布、texel命中和texture-unit saturation尚未测得。

【源码可推导】IBL diffuse显式4个textureLoad，base specular两mip共8个，DFG另一次硬件过滤采样，coatFactor>0时再加8个load；oct边界折叠保留完整bilinear语义。默认所有active route lit且lighting模式all，基础diffuse/specular源码上界约12P≈1.359M显式load，若全部coat参与则再加8P≈.906M。coat动态覆盖比例unknown，SSSR Coat Ray=0不能证明IBLcoat=0。环境预过滤与生产运行时sample不同owner，本稳定窗口没有把startup预过滤成本算到每帧IBL。

【源码可推导】Inline VSM仅在receivesShadow且direct contribution可能非零或debug时调用；Stable-PCF单endpoint是9个双线性tap，页内textureGather，跨页每tap可退为4个depth fetch与映射；clip transition按条件第二endpoint。上界为9/18个gather-equivalent或36/72个fetch，不等于全部有效像素均走双endpoint跨页。实际query参与率、no-contribution跳过、fine/coarse/miss、endpoint和跨页比例尚未单独计数。本轮没有给每pixel加全局atomic改变production shader。

【实测/合理推断】受控F/G与D/E隔离用于支撑VSM/IBL耦合假设，详见本报告的隔离实验补充表。差值含compiler liveness、DCE、cache和occupancy变化；不能称某段源码指令精确时间。没有硬件counter，不确认register spill、occupancy或texture saturation。

### D：独立 Shader Slice 实验

【实测】使用最终r4相同诊断源码重采G/F/E/D，各3×128=384帧，合计1536完整帧，auxiliaryDroppedRecords=0、GPU错误0、销毁后账本0。每组独立冷浏览器，按G→F→E→D顺序，未随机交错，因此频率/热态与跨组漂移仍是限制。旧辅助目录饱和版本的Slice没有合并。

| Slice | 当前真实语义 | NativeSurface ms均值 | Command Span ms均值 |
|---|---|---:|---:|
| G | 正常生产源（默认all），完整物理Sun/IBL/Inline VSM | 1.4708 | 10.0374 |
| F | 保留实际物理Sun/Material/IBL，移除shadow lookup/visibility消费 | 1.3367 | 9.8719 |
| E | unit irradiance共享BRDF + local + IBL，改变物理Sun和阴影输出 | 1.2679 | 9.8068 |
| D | 同unit irradiance BRDF/local，移除IBL | 1.2006 | 9.6176 |

G−F的Surface耦合差≈.1341ms，Command差≈.1655ms；E−D的Surface差≈.0672ms，Command差≈.1893ms。后者Command差明显大于Surface差，说明下游图像/反射/历史与漂移会改变整体，不能把整帧差都叫IBL成本。F−E≈.0688ms Surface差混合物理Sun/BRDF/liveness变化。**这些不是等价画质优化收益，也不相加。** VSM Producer约2ms的固定问题比默认视角下已测出的Inline VSM Slice差更值得先审查，但换近景/阴影参与比例后排序可能改变。

【源码可推导】其余现有Slice也已审查：A保留reconstruction锚定输出，B0加center输入，B加有限一像素邻域/导数输入，C加material evaluator并锚定输出槽；它们额外anchor ALU与liveness，不是纯几何/纯材质成本。K当前分支大体与G一致、只缺特定debug路径，不能沿用旧名称宣称隔离query cache；Q0明确退休并抛错。本轮不为了给每个字母造数字运行无意义模式。

完整轮次分位数、源码版本与条件见 [ablation-results.json](ablation-results.json) 和原始 `...-r4-slice-*` 目录。

## VSM Producer：稳定帧的固定税已有证据

【实测】24个主workload帧dirty=selected=pending=0，invalidation reason=0、fullInvalidation=0、rebuildDepth=0；原始 publication 的triangle-page incidence为0。仍有27,991 shadow cluster work，`VsmGeometryRaster`约1.25ms，整个VSM stage约2.02ms。scope206每帧120次、render199每帧61次，对应60chunk×2compute和60raster+clear；其余begin/finish、page管理和light-view traversal独立存在。

【源码可推导】`VsmGeometryRaster.encode`固定遍历plan.chunkCount，每chunk生成source/triangle-page/bin并execute预编译raster bundle。Bundle包含按raster class/双面状态的drawIndirect；Draw API已在冷构建缓存，不能把bundle执行误称为CPU每帧重新发132个材质draw。没有selected page时三角/page输出为0仍不免除固定组织和某些source准备。empty chunk比例在零selected-page窗口可推导为无有效page raster；活跃chunk逐项count本轮未读，其他相机不能套用100%空。

【合理推断】VSM首先值得重构的是零更新/稀疏更新的GPU工作组织和CPU固定Pass税，而非单纯调小PCF或降低page预算。可回收上界不能取整个2ms：receiver需求、页表、publication及必要shadow正确性必须保留。目标与新job buffer/pass/dispatch成本已在路线图列出。Inline Consumer属于Surface，G/F差值不再加到VSM Producer上。

## SSSR / XeGTAO / FSR3

【实测】SSSR full1920×1080、work960×540=518400pixel、120×68=8160tile、两lobe。Base≈28654ray、517tile、448个64ray group；Coat=0ray/0tile，indirect groups=(0,0,1)。Ray/Tile比例只表示intersect参与；temporal/spatial是完整低率网格。Source phase/camera/history保持真实生产；没有通过降低roughness或关闭Coat缩工作。

| SSSR阶段 | 默认3轮均值量级 ms | 解释 |
|---|---:|---|
| Full depth copy+reduce | .123–.126 | full depth及mips，非Ray项 |
| Noise | .006–.009 | 固定128×128，短pass量化明显 |
| workPrepare | .499–.507 | 全低率work surface/邻域准备，当前最大单段 |
| Base classify+args | .052–.055 | 完整低率输入分类 |
| Base intersectAir | .090–.105 | 实际约2.9万Ray，含真实Aerial路径 |
| Base temporal+spatial | .160–.170 | history与邻域 |
| Coat classify+args | .050–.053 | 空Ray仍有固定组织 |
| Coat intersectAir | .023–.026 | 零group不能推为零scope税，短pass量化/边界影响 |
| Coat temporal+spatial | .120–.123 | 保留空/失效history和完整输出语义 |
| Full finish | .227–.232 | full-resolution双lobe消费/重建 |

dispatch occurrence与stage/lobe映射来自调用hook，raw记录保留。finish记录lobe计数2表示已结束两个lobe后的公共pass，不是第三lobe。无法用Ray总数解释约1.37ms全部成本；主要工作是workPrepare、full finish和低率history/邻域，而非intersect独占。working surface24B/workpixel（两份≈24.88MB）、ray8B/workpixel≈4.15MB、receiver66.36MB、depth约11.06MB；activeBytes≈167.40MB、owned≈101.04MB。逻辑最少读写量可由每passbinding推导，但邻域实际load数/命中无counter，不转换为实际DRAM GB/s。

【源码可推导 + 实测】XeGTAO Fast work960×540，main按120×68组；每有效workpixel3slices×2steps×双侧最多12个方向depth step，全部work网格上界6.22M步，空sky早退，所以不能把全部518400当有效AOreceiver。完整Main≈.03ms、prepare≈.052ms、filter≈.12ms、temporal/resolve≈.10ms，合计≈.30ms；短Main受timestamp量化。AO有效receiver/实际接受tap的独立counter未加，保持unknown。working guide16B/低率pixel≈8.29MB，raw scalar2B≈1.04MB；history/guide/resolve总owner约41.47MB，以实际allocation ledger为准，不能把scratch和history相加两次。

【实测/源码可推导】FSR3内部=输出1080p，是Native AA完整生产路径。默认stage≈1.67ms，其中accumulate≈.62ms、prepare-reactivity≈.31ms、prepare-input≈.23ms、shading-change pyramid≈.20ms、luma instability≈.13ms，其余Luma/SPD/change/RCAS等余项分列在原始scope表。FSR3 owner历史约78.80MB；graph transient lifetimes、SPD scratch/mips有完整dump，不因JSON列出某资源就说它全部每帧分配。当前pipeline syncMiss/unpreparedUses为0，稳定B没有重新编译；不能以FSR3耗时证明实时shader编译卡顿。

## 分辨率与相机：解释复杂度而非改善成绩

【实测】原相机E辅助1920×1080 /1600×900 /1280×720，真实internal对应变化，default质量/SSE/scale不变。GPU Span均值约10.057 /8.516 /7.485ms，但普通提交率仍约56.5/s。GPU工作减少与提交率未同步，进一步支持调度节奏需要独立审查。三点模型与R²在resolution-models.json；仅三点、固定测试顺序，分辨率也改变LOD/覆盖/temporal状态，不能据高R²认定DRAM或ALU瓶颈。

【实测】近景的有效pixel约86.7万，远景约4.4万；主selected cluster并不随pixel单调增长（近景约5264、远景约9269），不能把Geometry pass按像素拟合。VSM近零分辨率斜率提示固定/几何项；Surface、SSSR、AO、FSR3具有不同的像素和固定项。动态pan会产生真实dirty页，rotate/离开返回会改变覆盖与history，时间不能拿来宣称同输入算法优劣。C workload为重复确定性轨迹的独立采集，与C timestamp不是同次GPU执行，禁止伪造逐帧配对。

## 稳态、背景负载与生命周期

【实测】B60秒约3392次提交、3396次attempt；没有LongTask，4次gpu-completion deferral。更详细P99/Max、回调、温度/功耗与upload/feedback增量在stability-analysis/sensor-windows。nvidia-smi由独立进程1Hz采样，含启动、编译、稳定和辅助相机阶段；整次运行max不能当默认稳定热状态。nvidia-utilization不是occupancy，memory utilization不是DRAM GB/s。系统已有用户Chrome/node和桌面负载，未终止；没有取得每进程GPU利用率归因，背景干扰不能被声称排除。

【实测】B中60个独立sensor样本：graphics1920MHz、memory7000MHz均恒定，P0；温度68–69°C、功耗101.43–107.14W、GPU利用率53–55%，总显存3177–3235MiB。未见该窗口的降频事实。主几何resident4137page/176,129,408B、VT236page/4,893,696B前后相同，Geometry/VT/Texture上传增量0、VT eviction/reload增量0、pipeline compile增量0。仍提交1674个主几何反馈与1665个shadow反馈读回，VT rescued增加17246；Geometry scheduler requested不增加。requested不是目录遍历次数，rescue是owner逻辑活动而非重新下载次数。

【实测】B前后受追踪账本均1,036,953,016B、revision7530，created/destroyed计数不变；主Geometry bank181,398,528B、metadata68,911,600B也不变，resident payload内页slack=0。账本之外nvidia总显存变化不能当引擎泄漏。`host.resources()`在Off保留旧Observation，其时间戳明显早于窗口，不能拿旧记录冒充当前；这里比较的是report.resourceAccounting和实际驻留owner证据。所有这类异步/快照指标有自己的Frame/时间/provenance。

【源码可推导】主池181.40MB与payload176.13MB差约5.27MB为该池容量余量，不等于可单次分配的最大连续块；metadata容量另算。memory ledger的fragmentationBytes还包含transient/cache等不同owner估计，不能混用为几何物理碎片。没有硬件VRAM allocator碎片counter。

【实测】pipeline准备/首次有用帧/视角settled在startup-timeline内；串行异步pipeline compile约数十秒，queueMs为多Job排队累计，不能加到startup墙钟或稳态帧时。冷启动first-completion数百ms不能当steadyGPU执行。

【实测】r4首次submit约41.804s、首次completed约42.352s、当前视角settled约48.281s（相对页面timeOrigin）；pipeline累积compile约35.989s。没有把~.549s首次completion回调延迟叫作首次GPU shader执行时长。

【实测】最终diagnostic readback/observer/timer/prototype hook均dispose，existing queue fence drain后destroy counter。Scene release后Renderer.destroy，Geometry账本0、ResourceAccounting total/live/retired=0、created=destroyed（4936个受账本追踪资源），GPU uncaptured error/device loss=0。正常工具路径未新增独立frame submit、永久GBuffer、按材质实例pipeline或无限ring。WebGPU实现/驱动未登记分配和浏览器heap仍不在这个账本范围，不能称驱动总显存归零。

## 哪些已回答，哪些仍有边界

| 问题 | 本轮证据与结论 |
|---|---|
| 默认Bistro主要成本 | 【实测】VSM组织、Surface、FSR3、SSSR、Geometry分散热点；Surface CPU preparation明显 |
| ALU/texture/memory/register谁主导 | 【合理推断】全屏读写/邻域与固定组织有证据；【尚未验证】硬件counter缺失，不能确认spill/occupancy/DRAM饱和 |
| Native Geometry可回收量 | 【实测/源码可推导】已有广播与完整key Tile分布、剩余恢复次数上界；【尚未验证】有限cache真实毫秒 |
| VSM哪端慢 | 【实测】Producer约2ms、零更新仍固定chunk；Consumer留在Surface，独立Slice作耦合实验 |
| SSSR/AO/FSR3各阶段 | 【实测】原始scope及SSSR阶段/两lobe；【源码可推导】分辨率/组/格式；实际AOtap/硬件load未知 |
| VG/VT稳定帧是否还工作 | 【实测】反馈/consume继续，上传与扫描分别报告；不必要比例尚需针对CPU增量实验 |
| GPU约10ms而提交约56/s | 【实测】口径差异、RAF/回调/deferral；【合理推断】浏览器调度与Admission耦合，不是继续盲目Shader优化的依据 |
| 工具是否准确且有开销 | 【实测】时间戳完整、32.768µs量化、约1ms未覆盖、Capture CPU开销与辅助目录修复；normal无profilingGPU开销无法同帧直接测得 |
| 后续如何验收益 | [路线图](optimization-roadmap.md)列相同输入/质量/历史/生命周期、成本税、失败条件与交错A/B规则 |

测量缺失完整清单为 `measurement-gaps.json`。缺失率、invalid、状态与原因保留在每frame metric中；没有用旧32帧tail、其他场景报告、独立CPU/GPUtrace相对位置或硬件经验补假数。本轮交付是可复现和可证伪的诊断体系及成本审查，未取得硬件counter的结论继续保持未知。

【尚未验证】CPU bind-group/pipeline lookup或创建的精确每帧次数、Controls内部细分、全部Source/Lease目录扫描次数没有新增独立计数；已有缓存命中/准备状态和CPU sampling只能证明代码路径。Graph稳定A/B cacheHit=1/miss=0；没有为命中帧虚构compile耗时。GPU query ring内部pending/dropped快照未单独导出，当前完整帧missing/dropped timing=0可证明这批样本未因ring丢失，不能冒充所有历史attempt的ring drop counter为0。normal窗口没GPU timestamp，不能证明它的所有GPU尾部无尖峰。

【实测】验证完成engine typecheck、新鲜build:test、Bistro typecheck和52项直接相关DevTools/interval/readback ring/trace/export回归，全部通过。没有运行整仓无关测试，也没有给未来优化做图像等价通过声明。示例原有 `acceptance` 文本仍标记其广泛视觉/材质验收未闭合；本次GPU错误/资源释放通过不提升为全面画质资格。实际执行与旧失败分类见 [validation-results.json](validation-results.json)。

## 代码与证据入口

- `examples/integrated/bistro-texture-compression/main.ts`：真实framing、质量、resize、render callbacks、release；`examples/shared/{ao-preset,sssr-preset,vsm-controls,devtools-host}.ts`：当前默认与入口。
- `engine/src/render/pipeline/RendererCore.ts`：Scene/World/View准备、VT/Geometry、VSM/Surface/SSSR/Temporal/FSR3接线、Graph key与提交；`FrameCoordinator.ts`：2帧admission、完成和事务。
- `engine/src/framegraph/{GPUCommandContext,GPUFrameTiming,FrameGraph}.ts`：encode、finish、唯一submit、timer ring与graph寿命。
- `engine/src/devtools/{RendererInstrumentation,GpuTimingRuntime,GpuMetricReadback,FrameQueries,NativeScopeCatalog,DevToolsRuntime,CaptureCompare,TraceExport}.ts`：统一Schema、身份、延迟读回、区间、导出与比较。
- `engine/src/render/{ViewGeometryExecution,ResidentWinnerGeometry,ShadowGeometryWork}.ts`，`gpu/{ViewGeometryAbi,VirtualGeometryResidency,GeometryPageStreamingRuntime,TextureResidency,VirtualTextureResidency}.ts`：当前产品/包/驻留owner，旧文件名不作为依据。
- `engine/src/render/surface/{NativeSurface,NativeExecutionBins}.ts`，`shaders/{native_surface,surface_geometry_completion,resident_surface_reader,resident_geometry,native_surface_lighting,native_environment_sample,image_texture_sampling,vsm_sampling}.ts`：本次主要耦合内核。
- `engine/src/render/vsm/VsmGeometryRaster.ts`、`render/reflections/SssrRuntime.ts`、`render/ao/`、`render/passes/fsr3/`：真实Producer、fixed-rate和history闭包。
- `validation/tools/run-bistro-audit.mjs`、`validation/labs/bistro-cost-map/{audit-host,surface-audit,analyze-audit}.mjs`：可复现采集、专项计数与离线分析。行号以source-fingerprint对应源码为准；详细原始scope保留真实静态scopeId与passId。

上述入口的真实文件位置和一基行号见 [source-map.md](source-map.md)，不使用CPU profiler转译JS的行号冒充TypeScript行号。
