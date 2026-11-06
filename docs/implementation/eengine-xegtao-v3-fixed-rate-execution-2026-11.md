---
id: eengine-xegtao-v3-fixed-rate-execution-2026-11
state: current
verifies:
  files:
    - engine/src/render/ao
    - engine/src/shaders/xegtao_main.ts
    - engine/src/shaders/xegtao_filter.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/render/program
    - engine/tests/oracle/ao-functionality-gpu.mjs
    - engine/tests/oracle/xegtao-sampling-gpu.mjs
    - engine/tests/oracle/sssr-production-gpu.mjs
    - validation/tools/xegtao-v3-inspect.mjs
    - validation/tools/xegtao-v3-mode-analysis.mjs
    - validation/tools/analyze-xegtao-v3.mjs
---
# XeGTAO V3 执行与集中验收

实施基线 `588beb52f07a1398cff18a91b0447fcd600e3330`；实施/集中验证日期2026-11-05至06。目标与预算见[唯一设计](../design/eengine-xegtao-v3-fixed-rate-2026-11.md)，固定来源/许可证与函数映射见[来源账本](../porting/renderer.md#2026-11-05--xegtao-v3-fixed-rate)。本记录区分实测与性能资格，不以编译或文档状态替代生产事实。

## 两个实现块

1. **Producer/产品闭合**：固定四档、归一化Raw、完整Weighted Mips、实际全率2×2代表选择、Main内重建normal、16B WorkGuide、固定0/1/1/3次3×3 Filter、全率Depth-Aware Resolve。默认fast12taps Scalar；reference54taps完整Bent。旧全率normal producer、XeGtaoDenoisePass及shader、多遍Denoise调用链、1.5 working scale、旧quality/denoise/tuning ABI删除。Reference同新架构，Resolve直接1:1整理；其完整guide服务三轮Filter，明确计入成本。
2. **Consumers/生命周期闭合**：Native consumer静态off/scalar/directional发布、R8 float/R32 uint布局、Scalar Lagarde/Directional GTSO、材质AO min/multi-bounce/direct micro/VSM min与SSSR response/baseline保留。Off无中性全屏AO纹理/绑定。FrameProgram format/key、debug、设置/UI、真实颜色temporal noise、AO内容变化的SSSR/颜色reset、abort/retry/resize/recovery接通。旧Native Temporal V2专用temporal-study宿主和旧Denoise CPU helper删除，失效表示不保兼容；关键时域/中止/数值语义由新生产oracle直接验证。

两个块完成后才集中运行真实GPU与Dungeon。架构收尾复核：没有独立AO history、Adaptive、局部升档/例外队列或新增frame submit；Prep→Main→Filter→Resolve读写依赖完整，Main全部工作texel/Resolve全部full像素写入，Filter的barrier在任何lane越界退出前；两种消费类型由Native现有publication事务选择。设备能力在owner创建/graph extent确认时验证，3200B shared低于本机16KiB限制。有限PSO设备期创建，稳定帧沿既有PreparedPipeline与图缓存复用，不在encode创建pipeline。

## 集中正确性结果

- engine `build:test`、完整`build`（Vite+声明输出）、examples/validation typecheck、Dungeon production build通过；26项相关合同/UI检查全部通过。
- `xegtao-sampling` **103项**真实GPU/独立CPU检查通过：4档Main，plane/step/slope/clear-hole，64×48/31×23/17×19/1×1，2与4 storage的weighted mip；Scalar≤1 byte，Bent≤2 bytes。另有非恒定plane-boundary固定Filter、7×5 odd Resolve、strength.375与无邻居neutral检查；reference验证直接1:1输出。
- `ao-functionality`真实Renderer通过：四档类型/格式/固定次数/非中性实际输出、半率尺寸、strength一次、单位等价、late binding、debug全链、Native/upscale颜色reset、abort/retry/defer、odd resize、scale.73、关闭/unlit/empty、device loss恢复、1080p逻辑容量。真实noise只在实际颜色consumer运行；原失败不清除。
- `sssr-production` **30项**通过，新增实际Fast Scalar base/coat Response/Baseline、材质AO min/独立Lagarde对照；保留Directional world/camera变换、directional diffuse、micro各光源与HDR能量检查。
- `specular-ao`432组Lagarde输入通过，max error约`9.52e-8`；`ao-lighting-consumers`6480组material/screen/direct min/GI作用域通过，max error约`4.24e-7`。最终补中性visibility1的Lagarde精确提前返回，实际SSSR、AO生产与specular GPU重新通过。
- 完整Dungeon/playground（86,875 authored triangles）、AO Lab与客厅18组截图/切档/奇数1281×721/scale.73/重复reference↔fast/释放观察通过，page/WebGPU错误0。`inspection/report.json`保留所有设置、pass和资源账。最终Neutral提前返回不改变算法结果，之后18组画面/生命周期观察再次全部通过，完整Dungeon新鲜构建/生产GPU另复核。
- installed-dist独立consumer在显式本地evaluation图像kernel配置下通过：6帧、portable-single/pool/isolated-pthreads、dynamicWasm、imageGPU、SurfelGI，page/request错误0。此项在最后中性提前返回前运行；最终完整build另跑，不把旧dist消费冒称最后shader的新独立GPU证据。

主要原始artifact位于未提交的`.local/`：`xegtao-v3-sampling-cleaned.json`、`xegtao-v3-production-closed.json`、`xegtao-v3-sssr-closed.json`、`xegtao-v3-specular-closed.json`、`xegtao-v3-lighting-final.json`及`.local/validation/xegtao-v3/`。可复跑命令：`npm run build:test --prefix engine`后串行`node tools/gpu-oracle.mjs xegtao-sampling|ao-functionality|sssr-production|specular-ao|ao-lighting-consumers --json`（每次选一个oracle）。`npm run test:ao --prefix examples`通过独立Vite宿主运行三场景V3观察（也可用`EENGINE_AO_HOST_URL`显式选择现有本地宿主）；完整观察与分析分别由`validation/tools/xegtao-v3-inspect.mjs`、`xegtao-v3-mode-analysis.mjs`、`analyze-xegtao-v3.mjs`承担。

## 完整Dungeon成本

硬件GTX1650Ti4GB / Windows Chrome156.0.8078.82，隔离headless context，1920×1080内部/输出；完整原场景+playground，原VSM/FSR3/SSSR V4 low-rate/Atmosphere等保持启用，GI沿原默认关闭，没有通过关闭额外效果取得收益。旧基线是独立worktree的同一SSSR V4 revision，原Ultra54/3；仅借用相同观察glue。GPU作业串行。每窗口64真实提交帧，默认/内部/运动/停止/离开返回均采集；Owner为每帧所有AO scope先求和再统计，绝不求和各pass中位数。

旧A1→FastB1→FastB2→旧A2四轮报告均completed、sourceUnchanged、errors0；前期一次误重叠启动的old-A1被中止且**不纳入比较**。最终补中性提前返回后另跑Fast-final（同样完整窗口）。下表全部保留，不删除较差FastB1或旧A2长尾：

| run/视角 | AO mean ms | Native mean ms | GPU Span mean ms | Submitted FPS |
| --- | ---: | ---: | ---: | ---: |
| Old A1 默认 | 6.412 | 7.293 | 32.831 | 30.58 |
| Fast B1 默认 | 1.540 | 10.048 | 36.925 | 28.69 |
| Fast B2 默认 | 1.153 | 7.975 | 28.328 | 35.62 |
| Old A2 默认 | 10.196 | 9.651 | 45.628 | 21.90 |
| **Fast final 默认** | **1.122** | **6.907** | **27.039** | **37.16** |
| Old A1 内部 | 7.650 | 9.883 | 40.594 | 24.21 |
| Fast B1 内部 | 1.960 | 12.771 | 44.292 | 22.92 |
| Fast B2 内部 | 1.354 | 10.201 | 35.646 | 28.24 |
| Old A2 内部 | 10.722 | 13.040 | 53.619 | 19.37 |
| **Fast final 内部** | **1.181** | **9.025** | **31.779** | **31.71** |

Final AO P95默认1.121ms、内部1.692ms（mean可能高于P95，保留实际尾部）；GPU Span P95默认28.235ms、内部46.718ms。Final运动AO1.443/Span35.950/FPS28.49，停止后1.239/29.157/34.17，离开返回稳定1.304/30.001/32.82。Fast完整采集均值满足设计≤3ms Owner目标。最终默认prep每dispatch约.063ms（两次）、Main.304、Filter.274、Resolve.418；不能以Raw的tap比推断这些实测值。

**性能解释限制**：前几轮GPU温度最高91°C、频率最低300MHz，最终轮76–91°C/435–1815MHz，热状态并非锁定；B1整帧均值/FPS反而差于A1。最终相对A1默认Span约-17.6%、FPS约+21.5%，内部约-21.7%/+31.0%仅为这两个观测窗口差值，**不宣称锁频同条件稳定收益百分比或正式PERF资格**。Native没有由静态删GTSO自动获得收益证明；初版同宿主reference/Fast的Native差异反而暴露Scalar pow成本，加入严格等价中性分支后Final实测下降。后续优化应定位剩余Native/SSSR/VSM等实际热点，不恢复旧AO或通过降其他画质制造成绩。

同一宿主四档观察（最后中性提前返回前；用于固定档规模验证，非跨运行速度排名）：默认Performance AO.833ms、Fast1.128–1.299、Directional1.560、Reference8.685；内部.895、1.463–1.733、2.130、9.995。Reference完整guide+三次过滤使其高于旧Ultra较好窗口，这是新统一参考档的真实成本，不能拿它掩饰默认档质量差异。

## 实际内存与生命周期

1080p Fast五张逻辑纹理总22,535,040B（约21.49MiB，未扣alias）由实际Graph descriptor遍历验证；Hilbert16,384B、uniform96B额外。最终R8单图1.98MiB，相对旧R32节省5.93MiB，但不是整个AO节省75%。

完整Dungeon default独立登记账：旧A1 live608,728,765B（580.53MiB）→Fast-final592,658,325B（565.20MiB），约少16,070,440B（15.33MiB）；共享texture pool150,850,280B→134,779,880B，少16,070,400B。稳定窗口retiredBytes0，池/alias差额直接用账本，不能把逻辑所有中间纹理和池重复相加。拦截GPU descriptor审计含未登记资源，旧749,249,013B→最终733,172,093B，约少15.33MiB，未知格式0。

上述都是GPU资源descriptor估算/已登记分配，**不含驱动heap、pipeline、物理resident/OS开销，不等于整卡专属显存读数**。nvidia-smi采样保存在每轮report，不拿跨浏览器全系统显存差冒称AO物理节省。切档/resize后共享pool允许有界缓存不同尺寸/格式；inspection重复切档返回Fast live约642.4MB，较首次592.7MB高，不伪称立即回收至冷启动。actual retiredBytes仍0，mode-only观察反复reference/fast后稳定返回约592.66MB；原池与refinement/resize容量单列。没有新增AO持久history或无限例外buffer。

## 画质与未覆盖项

人工检查Dungeon默认/内部、Lab AO-only、客厅白模Fast/Reference：大尺度接触与墙角遮蔽保留，无全屏黑洞/类型误读/跨层黑带；Fast的窗框、檐线、书架细节、沙发细缝更弱、更颗粒，部分薄边因2×2代表与无可靠邻居中性回退丢失；Reference更平滑，Directional有真实方向性。Dungeon彩色完整光照差异较小但地面物件接触与背景测试柱可见变化。Scalar不具备Bent方向的diffuse/specular/micro性质，不能宣称与Ultra同质量；Performance进一步少tap/无独立Filter。

保留原失败与修正：observer模板语法/registry资源前缀、guide被测试误计为4B（改16B）、empty graph旧诊断快照断言、stale test build、AO-off receiver期待旧GTSO、reference1:1后auto layout删除未使用binding2（最终显式验证guide validity并独立1:1 oracle）、Windows esbuild临时文件AccessDenied（独立TEMP/TMP后build通过）、dist缺少显式kernel配置（补本地evaluation配置后通过）。没有吞异常、放宽数值容差或恢复旧production链。

未做锁频长时重复正式PERF、跨GPU/浏览器资格、全Renderer全测试集与ray-traced地面真值质量评分；不影响本轮完成的新生产功能/实际GPU/完整场景成本检查，但不得声称这些未运行项通过。本轮停在AO V3边界。


## 2026-11-06 · 客厅开启时域后持续跳动诊断

用户报告Fast白模客厅在时域开启后仍有持续颗粒跳动，性能已满意。本次仅新增`validation/tools/xegtao-v3-temporal-probe.mjs`读实际GPU产品的诊断，不修改生产采样或FSR公式。完整客厅默认相机（不是用户截图的书架近景精确相机），1920×1080、Fast、radius1m、power5、exposure1.7、FSR3 Native AA。每个对照预热128提交帧，48次观察、4096个稀疏像素（画面左78%，避开面板），读取最终AO、HDR输入、FSR输出、Reactivity/Disocclusion/ShadingChange/Accumulation、motion与锐化前color。采样间隔包含诊断读回，不是固定相邻帧频率；时间RMS只用于本次控制变量分析，非显示空间噪声评分。

| 对照 | AO时间RMS | FSR前HDR亮度RMS | FSR后HDR亮度RMS |
| --- | ---: | ---: | ---: |
| 每帧轮换AO相位 + jitter，power5 | .04466 | .03823 | .01827 |
| **仅诊断冻结AO相位** + jitter，power5 | .02290 | .02064 | .00156 |
| 冻结相位，无jitter，power5 | 0 | 0 | .000154 |
| 轮换相位，无jitter，power5 | .03887 | .03268 | .01883 |
| 轮换相位 + jitter，power2.2 | .03084 | .02170 | .00927 |

所有采集窗口reset=false、history valid，窗口内invalidationCount不增长。静止motion约1e-8，reactive/disocclusion均0；power5正常路径平均shading-change约.0096、accumulation约.990，因此**不是时域没有执行，也不是全局历史反复清空**。FSR确实减少输入波动，但仍保留明显时间噪声。只冻结AO相位、保留相机jitter即可令FSR输出时间RMS约减少91.5%；只关闭jitter仍保留轮换AO则噪声几乎不减，说明主要驱动为64相位随机采样而非相机jitter。power2.2比power5输出波动约小49%，参数是放大因素，不能作为掩盖根因的修复。

锐化前accumulated color R通道RMS .01699，锐化后亮度RMS .01827（白模近灰色），说明RCAS只有次要放大作用，不是噪声源。FSR累计与方差裁剪是有限权重重建，不能因为历史valid就推断随机信号会随等待无限收敛；没有AO专用历史的本架构不能把“颜色时域存在”当作低tap噪声已经稳定的充分条件。先前画质验收缺少此静止时间稳定性测量，须以本条补正，不把截图通过追认为动态质量通过。

诊断冻结只作归因，**没有写入生产，也没有把固定颗粒称为降噪完成**。后续可在保持固定Fast预算下先研究时空采样序列/固定相位与现有jitter的组合及一次Filter权重，验证运动、接触细节和空间偏差；不应先削弱FSR全局拒绝/加大模糊、提高54tap或引入Adaptive。独立AO历史将改变现有设计，不能在本次原因分析中暗中加入。

原artifact：`.local/validation/xegtao-v3/temporal-noise-refined/summary.json`（五对照、窗口历史与误差信号），初轮同结论保留于`temporal-noise/report.json`。初次诊断的旧DOM选择器与WGSL保留字失败、一次本地5173中断均保留log，修正后完整五组errors0、complete=true。未取得用户近景精确相机参数，局部书架数字不能由默认视角平均值代替。


## 2026-11-06 · Fast持续跳动修复

用户明确授权修复并保留已满意性能。本轮实际修改生产：`XeGtaoNoise`接收手动mode，Scalar performance/fast固定空间Hilbert/R2相位0；Directional/reference仍只在真实颜色temporal consumer存在时submitted%64。FrameProgram晚绑定传入mode。不是按运动/帧率选择质量或冻结条件，不改变固定rate/taps，不新增资源/历史。FSR3仍保留原jitter与重建/拒绝公式。

Fast单次固定3×3 Filter把Gaussian center/axis/diagonal约1/.607/.368改为1.2/1/.85（同面资格下），参考固定Intel源码Denoise的空间权重平衡但不恢复其gather/leak/beta ABI，plane/normal边界拒绝保留；flat区域有效独立样本数约由7.96变8.88，仍9tap/3200B/1barrier。Main horizon/power/曲线/strength和HDR/SSSR合同不变。没有加模糊pass、升54tap或降曝光/幂/关闭效果。过滤线性visibility后再power的候选实际改变了暗部但未改善近景颗粒，已撤回，不纳入最终实现。

真实采样/过滤103项、生产AO生命周期、SSSR生产30项均通过（`.local/xegtao-noise-final-{sampling,production,sssr}.json`）；类型与21项相关合同通过。CPU Filter独立权重oracle同步迁移，不放宽byte误差。相位合同覆盖四个mode以及Native/upscale/off/abort/retry，Scalar固定相位、Directional源序列明确区分。

客厅相同radius1/power5/exposure1.7、1920×1080、FSR3 Native AA，48×4096稀疏GPU观察：最终生产输出时间RMS约.0012，对照诊断恢复旧逐帧相位约.017–.018，减少约93%；默认power2.2约.00094。运动时读到真实非零motion，停止后充分预热回落约.0012；不显式reset、停止32帧即测的回归为.00209（对照.01727），采集窗口reset0/history有效。诊断新增断言：相对轮换对照至少降低80%，停止后低于对照25%，不得通过反复reset通过。实际窗口和相机位置保存在`temporal-noise-delivery`、`temporal-noise-regression`。

固定颗粒仍有边界：power5近景Fast明显不及Reference平滑，这不是Reference同质量修复声明。本轮解决持续随机爬动的主因并小幅改善同面过滤，不能把时间RMS降低称为空间噪声消失。完整客厅向前2.8m近景Fast→Reference→Fast截图，接触/边界对照以及64帧AO/整帧GPU采集见`.local/validation/xegtao-v3/noise-quality/`。所有截图使用真实FSR3，不用静态平均图代替；不修改用户现有tab设置。当前修复由localhost5173源码服务加载，刷新即可使用。


最终近景64帧采集：Fast AO mean1.527ms、完整GPU Span15.758ms、关闭诊断采样后的Submitted FPS58.47；登记live资源约457.97MiB（本宿主先切Reference/返回，含既有缓存）。这是客厅近景新窗口，不与之前不同热状态FPS机械相减。算法资源/pass/tap数未增加，Fast权重反而去掉固定Gaussian exp，不能据此宣称跨运行稳定净提速。engine完整build通过，最终回归`temporal-noise-regression`断言通过、errors0、complete=true。


## 2026-11-06 · 固定污渍与重建清晰度修正

用户确认不跳后仍有糊/脏，本轮继续实际修改生产，不以冻结颗粒作为画质完成。根因：低率代表表面只覆盖全率偶数子网格，仍以全率坐标索引Hilbert/R2，随机phase0在低率域产生固定聚团；有限9tap空间Filter不能消除低频污斑。另发现Resolve按cell中心而非Main实际左上代表中心重建，产生.25工作像素相位偏移。

最终Scalar Main直接在真实work网格使用固定3×3正交Latin分层：u=(x+y)%3、v=(x+2y)%3，noise=(u+.5,v+.5)/3。每个完整3×3窗口都有全部九组角度/距离组合，Fast每work像素仍3slice×2step双侧12tap，Performance仍8tap；无帧随机跳换、无Adaptive/动态升档，完整Directional donor保持。Fast原一次3×3 Filter空间权重固定1，几何plane/normal拒绝和全率4邻Resolve不变；Resolve改为full_pixel/rate，与rate*work+.5实际代表中心对齐。未增filter尺寸/轮数，不加AO history、全率normal、额外submit或GPU资源。算术/ALU减少Hilbert读取与空间Gaussian，量化/曲线/strength/Native合同不变。

候选拒绝：IGN空间序列造成斜纹；九级线性rank造成网格；最终选三角度×三距离正交Latin组合。保留轻微周期残留的限制，不能称离散样本等同连续54tap。所有候选原截图在`.local/validation/xegtao-v3/quality-*`，不将失败图覆盖成通过。

独立真实GPU Main/Weighted Mip/Filter/odd Resolve103项、真实AO生命周期与格式、SSSR生产30项均通过（`.local/xegtao-clean-{sampling,production,sssr}.json`），Main CPU参考同步独立计算work层的u/v，Filter数学断言九权重等值，Resolve断言full/rate，不放宽容差。时域回归`temporal-clean`完整通过、errors0：power5旋转旧噪声对照输出RMS.01651→生产.001032（约-93.75%），移动后停32帧.002072，power2.2 .000888，历史有效/无reset。旧随机控制只由诊断shader注入，未作为生产分支保留。

实际完整客厅近书架相同camera/radius.5/power2.2/exposure1/FSR3：旧空间R2背板随机污渍→新Latin同面平滑，书脊、层板、Love字样接触与墙柱几何边保留，Reference仍比Fast具有更完整遮蔽。`quality-book-close-baseline`与`quality-book-aligned`各存Fast→Reference→Fast真实截图（非离线平均）。屏幕ROI高频RMS：上背板1.187→.748、下背板1.266→.565、墙柱.365→.197，约减少37/55/46%；这只量测局部高频，并非raytraced质量分数。Reference绝对像素RMSE不全面降低，背板平均遮蔽仍弱于Reference（Scalar与Bent消费/12tap/54tap差异），不能用平滑度冒称全质量等价。近景仍可见少量规则纹理，特别几何拒绝削掉分层邻居的接触边。

客厅64帧同构近景实测旧AO1.423ms/Span14.072/FPS65.03→新1.318ms/Span11.869/FPS72.17；资源登记bytes两者同为480,219,705B（约457.97MiB，含切Reference缓存）。GPU热状态非锁定，只记录窗口，无增加GPU资源/Pass/taps是结构事实，不承诺固定收益百分比。


最终完整Dungeon静态集中检查`clean-dungeon`：completed/sourceUnchanged=true，errors0，64帧AO mean.917609ms、完整GPU Span23.6635765ms、Submitted FPS42.1879（完整原模型/其他效果保持）；非锁频正式收益资格。20项相关合同与完整engine build、examples typecheck通过，`git diff --check`通过。当前本地5173正常提供最终源码。
