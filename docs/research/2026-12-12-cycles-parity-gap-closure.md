---
id: research/2026-12-12-cycles-parity-gap-closure
state: current
verifies:
  files:
    - AGENTS.md
    - docs/design/eengine-endgame-refactoring-plan-v2.md
    - docs/design/eengine-endgame-architecture-v2.md
    - tools/diagnostics/oracles/t1-cycles/render.py
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/video-metrics.py
    - tools/diagnostics/viewing-geometry.json
    - tools/diagnostics/knobs/sweep.mjs
    - tools/diagnostics/dynamic-coverage.json
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/gpu/MipmapGenerator.ts
---

# 研究提案 · EEngine 对标 Cycles 缺口调研与方案（重做版）

> **文档性质：研究提案（Research Proposal）。** 结论都是待证实的假设，进入实施前须按 [AGENTS.md](../../AGENTS.md)「先读代码定根因」重新推演，再落为 [计划 V2](../design/eengine-endgame-refactoring-plan-v2.md) 的模块卡（R0 见其 §2.9）。
> **相关提案**：[诊断与 Roofline](2026-12-12-diagnostics-truth-and-roofline.md) · [天气与环境](2026-12-12-weather-and-environment.md) · [时域超分](2026-12-12-temporal-upscaling.md) · [终局架构重审](2026-12-12-endgame-architecture-review.md)。

> 基线：A3 提交 `bb1fd764` 的工作树，2026-12-12。输入是现状基线（`.local/research/cycles-parity/00-baseline.md`）和 9 条调研线（同目录 01–09）。本文只覆盖基线里标为"缺口、冲突、待核"的部分，不重复 `docs/research/` 下同日的四份提案，引用它们时写出编号（F-3.x、W1–W7、R1–R8、Q-*）。
> 证据约定：带来源编号的是外部原文；`文件:行` 是只读核对过的源码；标"推断"的是工程判断；标"待核"的是这一轮没读到原文或没实测的结论。全部量级都还没有实测，进入实施前要按 AGENTS.md 的诊断方式重新做代码推演和最小验证。

## 1. 结论与这次重做修正了什么

**一句话结论：A 把尺子做准了，但尺子本身还有三处会把结论带偏的地方——参考设置、观看几何、只看整帧均值。** 这三处修好之前，B 以后任何"改进多少"的数字都不可信，所以先做两提交的 R0 补强卡，再开 B；其余缺口写进各卡的退出条件，随模块补齐（计划 V2 §2.9）。

上一版报告有 8 处错误，本版全部改正：

| # | 上一版的说法 | 实际 | 本版处理 |
|---|---|---|---|
| 1 | Cycles 用 Blackman-Harris 1.5 px，引擎 TAA 应改核对齐 | `render.py:573–574` 是 Gaussian 1.0 | 参考冻结 Gaussian 1.0，像素定义差异单独量化（§3） |
| 2 | Clamp=0、OIDN 辅助通道、关自动曝光、多散射补偿是新工作 | 都已存在 | 不再列为工作项 |
| 3 | 焦散和截断用"引擎同款截断参考" | 违反架构 V2:282 | 主参考开焦散，关焦散档只作分解（§3） |
| 4 | 缩短收敛帧、序贯早停、测试模式加速收敛 | 违反计划 V2:211/300 | 只保留不改验收参数的提效；早停分"为劣效"和"为获胜"两种处理（§10） |
| 5 | GI 阶跃 T90 ≤ 30 帧 | 违反 AGENTS.md:7 的 0 帧延迟 | 改为事件帧当帧的有符号误差（§8） |
| 6 | 不知道第二档设备、生产默认 0.67、已有降分辨率开关 | RTX 2060 SUPER；renderScale 0.67 + Native TSR；`sssr.resolution`、`weather.cloud-quality` | 纳入可接受损失检验（§9） |
| 7 | 没接上 4 份已有提案和 22 行动态矩阵 | W1 是 S0 缺陷，被漏掉 | 逐项引用编号（§5、§8） |
| 8 | 可接受损失用"JOD 对 Cycles" | 与 `knobs/sweep` 的"对 T2 误差面积"口径不一致 | 判定层改为 E−U，两套口径统一（§9） |

另外，引擎侧核对推翻了基线里的一条怀疑，又确认了几处新缺陷：`energyCompensation=1.0` 不是缺陷，真正丢多散射补偿的是 GI 表面缓存的二次命中着色；普通表面有 specular AA，但核加在了错误的域上（§6）。

## 2. 现状：A 之后的尺子量出了什么

A1–A3 解决的是"测量能不能信"：集合与身份（漏位姿、空打分卡、拼错 ID 都会被拦）、采集（速度、TAA 输入、光照分项都从生产写域读）、参考与成本（种子与缓存身份、T2 稳定判据、Scope 不合并、ABBA 需要同机标定）。量出的差距是：静态 hall/floor JOD 8.10/8.16、FLIP 0.13/0.11、FLIP<0.1 像素 54%/65%，目标是 9.5、0.05、90%；方块移动的视频 JOD 7.08。双种子参考自身只差 0.8–1.7%，JOD 种子间差 0.007，所以这个差距是引擎的，不是噪声的。

但这组数字有三个前提这次被证伪或待证：

1. **参考设置不完整。** `render.py` 的 `configure()` 没有设 Filter Glossy。Blender 手册说明，大于 0 时它会在模糊反弹之后模糊光泽反射，以精度换噪声 [[1](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/light_paths.html)]；2.80 起 API 默认值是 1 [[2](https://docs.blender.org/api/2.80/bpy.types.CyclesRenderSettings.html)]（2.76 时是 0 [[3](https://docs.blender.org/api/2.76/bpy.types.CyclesRenderSettings.html)]）。所以现在的 T1 是带偏的参考，hall/floor 基线要在 R0-2 重测。自适应采样在真值档也开着，手册把它描述为在噪声已低于阈值的区域提前截断采样 [[4](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/sampling.html)]，并没有声明无偏。
2. **两个指标看的不是同一块屏幕。** ColorVideoVDP 需要显示器的物理规格和观看条件才能计算 [[5](https://github.com/gfxdisp/ColorVideoVDP)]。本机 `standard_fhd` 是 24 英寸 1080p、0.6 m，折合 37.84 像素/度；FLIP 没传参数，用的是 67 像素/度。我已定为统一到 37.84（只收紧不放宽），R0-1 的代码已写入工作区（§11）。
3. **只看整帧均值。** `compare-metrics.py:115–120` 的 FLIP p95 只报告不判定；局部严重错误会被整帧平均稀释，tonemap 肩部和暗部掩蔽也会藏掉误差（诊断提案 F-3.4.b/c）。

## 3. 和 Blender 光追对标：真值体系与参考规范

**分解口径。** 架构 V2:292 已经规定每个像素保存 `E−C=(E−U)+(U−C)`：E 是生产输出，U 是同一引擎的无摊销收敛参考（T2），C 是 Cycles（T1）。这套分解决定了每类工作在哪一层判：参考的问题在 C 侧（A 遗留），模型的问题在 U−C（B–I 各模块），实时摊销与重建的问题在 E−U（摊销开关、TSR、可接受损失）。下面的参考规范保证 C 本身可信。

**判定档参考规范（R0-2 冻结）：**

| 参数 | 判定档 | 迭代档 | 依据 |
|---|---|---|---|
| 采样 | 1024 spp，关自适应采样 | 128 spp + 自适应 | 第 2 条线：边缘/MTF 所需 spp 按 N ≥ 4σ²/(Lε²C²) 估算，1024 对多数边缘够用（推断，待实测） |
| 降噪 | 关 | OIDN + albedo/normal | OIDN 文档明说不具备时域稳定性 [[6](https://www.openimagedenoise.org/documentation.html)]；判定级指标一律用无降噪参考 |
| Filter Glossy | 0，并断言 | 0 | 手册说明它以精度换噪声 [[1](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/light_paths.html)] |
| 反弹 | 现值 max 8、各瓣 ≤6，另做逐瓣提升检验 | 同左 | 架构 V2:304：只加 total 而保留各瓣上限会漏测；Mitsuba 用 max_depth 表达同一含义 [[7](https://github.com/mitsuba-renderer/mitsuba3/blob/master/src/integrators/path.cpp)] |
| 焦散 | 开 | 开；另渲关焦散分解档 | 架构 V2:282 禁止给参考加引擎同款截断；"焦散缺失项"单列 |
| Light Threshold / Scrambling Distance | 0 / 禁用 | 默认 | 两者都会引入偏差或伪影（第 4 条线，手册原文） |
| 像素滤波 | Gaussian 1.0，冻结 | 同左 | 见下 |

**像素定义不向引擎靠拢。** 胶片上每个像素的值是滤波函数与图像函数乘积的积分估计 [[8](https://pbr-book.org/4ed/Sampling_and_Reconstruction/Image_Reconstruction)]，所以 Gaussian 1.0 就是参考"像素"的定义。Gaussian 的 sigma 决定形状、radius 只决定截断位置 [[9](https://computergraphics.stackexchange.com/questions/10728/plotting-pbrt-v3-gaussian-filter)]，Cycles 的 sigma 换算还要从 `film.cpp` 原文读出（待核）。引擎 Native TSR 收敛后的等效像素响应和它不同，这个差异直接体现为 FLIP 边缘误差。做法是用斜边 ESF 测三条曲线（Cycles、引擎 TSR、引擎原生无 TSR），把"像素定义项"作为 E−C 的一个单列账户，边缘带 FLIP 单独报告；不为过关去改任一侧的核。

**逐瓣截断检验。** 漫射、光泽、透射分别单变量提一档并同时抬 total，判据是变化落在双种子噪声地板内；超出就登记"参考截断缺口"，在 C 侧修，不算到引擎头上。

**第二真值。** Cycles 与 Mitsuba 3 不一致时，先判参考有错、暂停引擎判定。Mitsuba 有均匀与非均匀两类介质并配合相函数使用 [[10](https://mitsuba.readthedocs.io/en/stable/src/generated/plugins_media.html)]，`max_depth=-1` 可做无限深度参考；Draine 相函数需要自写插件（第 1 条线）。PBRT-v4 作为备选。

## 4. 体积、天气、透明：真值空白怎么补

`render.py` 完全没有体积代码，这是对标层面最大的空白（天气提案 W7）。已有提案给了 W-T0~W-T3 的框架，本轮补的是能落地的细节。

**Cycles 5.x 能做主真值。** 5.0 起默认体积算法改为 null scattering，无偏、去掉了重叠体积的块状伪影，也不再需要步长设置 [[11](https://developer.blender.org/docs/release_notes/5.0/cycles/)]；有偏的 ray marching 仍然可选 [[12](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/volumes.html)]。所以 `render.py` 必须断言没有选 Biased，否则步长就是"引擎同款截断"。社区反馈新算法有的场景更快、有的更慢但更好 [[13](https://forum.blender.org/t/cycles-new-volume-rendering-feedback/41978)]，耗时要在 2060 SUPER 上实测。volume bounces 设 ≥64，并以 128 做逐瓣上限检验。

**相函数能精确对上。** 引擎云用 HG-Draine（`clouds.ts:11`）。Volume Scatter 节点提供 Mie 等模型，Mie 描述大于光波长的粒子散射，如云和雾 [[14](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/volume_scatter.html)]；NVIDIA 的研究表明 HG 与 Draine 的混合在很宽的液滴尺寸范围内能匹配 95% 的 Mie 相函数 [[15](https://research.nvidia.com/labs/rtr/approximate-mie/)]。所以参考用 Mix Shader 混 HG 与 Draine 复现引擎的同一混合。WickedEngine 的 4-octave 多次散射是近似，**不得在参考侧复制**：参考用真实多次散射，引擎额外报告"单次散射拆分"，把近似带来的差列为模型误差。

**密度从源头导出，不导 Froxel。** 高度雾直接在 Cycles 节点里写 `exp(-h/H)` 过程化密度，完全一致、无需体素化；云用同一份 WGSL 密度函数在相机附近烘焙稀疏网格，导出 VDB。体素化误差属于参考侧离散化，靠加密一档后的差值量化；轴序与变换用"非对称信标体素"负控（已知位置、已知密度，Cycles 中必须出现在同处、透射率等于解析值）。

**大气不走 Cycles。** Sky Texture 只是背景，不是参与介质。sebh 的参考实现可以按 T 键在 ray marching 与路径追踪之间切换，路径追踪时关闭多次散射近似 [[16](https://github.com/sebh/UnrealEngineSkyAtmosphere)]，正好与引擎移植的是同一实现，直接作为大气 W-T0（只能在 Windows 本机跑）。

**标准云数据只作渲染器交叉校验。** Disney 的云数据集是面向影视、游戏和研究的大型高细节体积数据 [[17](https://disneyanimation.com/resources/clouds/)]，它的 README 还记录了把俄罗斯轮盘最大存活概率从 0.95 改为 1.0 以避免过度终止 [[18](https://github.com/datalad-datasets/disneyanimation-cloud/blob/master/README.txt)]。它不是引擎云的真值，许可待核。

**湿润和积雪。** Lagarde 的湿润模型以表面 IOR 1.5、水 IOR 1.33 的非线性关系推导变暗 [[19](https://seblagarde.wordpress.com/tag/albedo-darkening/)]，所以反对统一变暗系数。Cycles 里用 Coat（IOR 1.333）加按孔隙度变暗的基底、积水用真实几何加吸收、积雪用 Random Walk SSS；喂入的是引擎的同一组湿润参数，测的是光照传输。湿润模型本身另设 W-T0。

**雨、雪、粒子做统计对照。** Garg & Nayar 用动态性描述大量雨滴投影到像平面产生的时空相关 [[20](https://www.cs.columbia.edu/CAVE/publications/pdfs/Garg_IJCV07.pdf)]。三个指标——Poisson 方差、方向时空相关 R_b、线性光度斜率 β——与雨的具体形态无关，可以和 Cycles 序列比较，不做逐像素 FLIP。

**透明与焦散。** 透明和折射直接用 Glass 做 FLIP（transmission bounces ≥16）；焦散区域单独掩膜统计，避免高方差污染全图。

## 5. 动态天气与环境光照：缺陷与工业解法

架构 V2 §5.2 的"版本化统一环境产品"方向是对的，现有缺陷的共同本质是某个消费者绕开了这份唯一来源。

**W1（S0）GI 与反射看不到云，有直接的工业先例。** Frostbite 在更新动态 GI 的输入时也采样体积云阴影图，使 GI 随云动态变化 [[21](https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016-pbs-frostbite-sky-clouds-new.pdf)]；UE 的体积云有"是否出现在实时 Sky Light 捕获中"的开关 [[22](https://dev.epicgames.com/documentation/en-us/unreal-engine/volumetric-cloud-component-properties-in-unreal-engine)]，让带云的天空捕获同时供 GI 与反射使用。最小改动三步：GI 注入乘云 BSM；GI 与屏幕探针的 miss 改读带云 IBL；新增云天空 AO 图遮挡天空光。归 E。

**W2/缺陷 4 光束与 Froxel 重复，答案是互斥。** UE 体积雾的建议做法是保持全局雾密度低、提高方向光的体积散射强度 [[23](https://dev.epicgames.com/documentation/en-us/unreal-engine/volumetric-fog-in-unreal-engine)]，即由体积雾承担太阳内散射；屏幕空间光束只作 Froxel 关闭时的降级路径。归 I。

**缺陷 3 与 W5 局部光雾注入与室内雾。** 局部光阴影要按光源逐个开关（成本约 3 倍，推断）；天空光进雾必须乘遮挡。移植来源 Godot 的体积雾用单独的"GI Inject"系数缩放 GI 对雾反照率的贡献 [[24](https://docs.godotengine.org/en/stable/tutorials/3d/volumetric_fog.html)]，引擎的 0.45/0.55 常数与这种做法同源，属于 AGENTS.md:7 所禁止的魔法常数，要用真值替换。归 I。

**缺陷 1、2 地面太阳与 GI 逃逸。** 地面和物体上的太阳照度改为由运行时 Transmittance LUT 乘太阳照度得到，与天空同源同版本；GI 逃逸读由环境产品生成的带云天空。归 E。

**缺陷 5（W3）天气写入依赖视角，缺陷 6 SSR 穿雾。** 湿润、积水、积雪改为世界 XZ 的累积场，演化只依赖重力向遮挡、降水和时间，太阳只作为蒸发率标量；视线方向只能出现在 BRDF 求值中。RDR2 的整体天气方案在 SIGGRAPH 2019 讲过 [[25](https://gist.github.com/pixelsnafu/e3904c49cbd8ff52cb53d95ceda3980e)]，但原文本轮没读到，演化方程是待证设计。SSR 穿雾需要任意射线的介质查询，相机同线时才用前缀快路径。归 I/H。

**0 帧延迟与天气阶跃。** 这是业界没有先例的要求：UE Lumen 的建议是提高"Final Gather Lighting Update Speed"来加快 GI 变化 [[26](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)]，本质仍是多帧分摊。兼容做法是：低频全局项（天空 SH、大气）当帧解析计算；高频历史在环境产品版本变化时按变化幅度失效；另设"阶跃第 0 帧和第 N 帧"的误差门禁（§8）。

## 6. 引擎侧易漏因素：核实后的真缺陷

第 9 条线逐项读了源码（27 项），结论只到代码推演，量级未测。

**推翻的怀疑。** 9 处构造都把 `energyCompensation` 写成 1.0，但三条主镜面路径在函数内部各自算多散射补偿（`lighting_brdf.ts:115–125`、`ltc_ggx.ts:438–440`、`native_environment_brdf.ts:17–24`），deferred 读回没有丢。Filament 也是把这一项写成 `1 + f0·(1/dfg.y − 1)` [[27](https://github.com/google/filament/blob/main/shaders/src/surface_shading_lit.fs)]，即补偿的来源是 DFG。这个字段是 API 陷阱，不是缺陷。

**确认的真缺陷：**

| 优先级 | 缺陷 | 源码 | 为什么重要 | 归属 |
|---|---|---|---|---|
| 1 | GI 表面缓存二次命中着色没有 DFG 和多散射项，带 `min(…,28.0)` 截断、自发光 knee、`0.85·gloss·smoothstep` 等无出处常数 | `gi_surface_cache.ts:829–883`、`gi_hit_material.ts:88–90` | 所有 GI 反弹和 SSSR 未命中的反射都经过它；白炉审计关着 GI 跑，所以一直没测到。不补偿时白色金属球约 40% 能量丢失 [[28](https://bruop.github.io/ibl/)]；Blender 手册也说明多散射能避免"过度变暗" [[29](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/principled.html)] | E + G·H |
| 2 | Specular AA 的核加在 α 上而不是 α² 上；forward/透明路径完全没有 | `native_packet_visibility.ts:933,963`、`native_surface.ts:1307`；`native_surface.ts:1395–1396` | 论文代码是 `filteredRoughness2 = saturate(roughness2 + kernelRoughness2)` [[30](https://www.jp.square-enix.com/tech/library/pdf/ImprovedGeometricSpecularAA.pdf)]；低粗糙度时引擎的滤波只有论文的约 1/2–1/3，恰好是最容易闪的区域 | G·H |
| 3 | 材质 AO 贴图只在引擎侧生效 | `opaque_deferred_lighting.ts:4564–4565`；`render.py:238` | GI 已经算了遮蔽，再乘 AO 是双重计数，方向固定偏暗，会被误归给 GI | G·H + E |
| 4 | 显示与后处理守卫读错开关；DoF、运动模糊不在守卫里；不支持的效果只报告 | `engine-display.mjs:70–75`；`PostProcessSettings.ts:188–189` | 任何一项漏网，整组对比悄悄作废 | A 遗留 |
| 5 | 传统 MipmapGenerator 在 gamma 空间平均 sRGB mip；VT 未驻留时用粗 mip | `MipmapGenerator.ts:70–93`；`VirtualTextureResidency.ts:1474–1484` | sRGB 纹理必须先线性化再滤波再编码回去 [[31](https://paroj.github.io/gltut/Texturing/Tut16%20Mipmaps%20and%20Linearity.html)]；VT 首帧发糊与 0 帧目标冲突 | 纹理/VT owner |
| 6 | KHR_materials_specular 被乘到金属上 | `native_packet_visibility.ts:967` | 规范规定金属 BRDF 不受该参数影响 [[32](https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_materials_specular/README.md)] | G·H |
| 7 | T1 没有导出透光、SSS、sheen | `render.py` 无对应映射 | 植被和薄片的参考实际不透光 | A + G·H |

**待验证项**（进各卡，不挡 B）：直接光的多项式 E 与 IBL 的 DFG LUT 来源不同（#2）；电介质 Fresnel 与漫反射分层和 OpenPBR 的差异，OpenPBR 在高光附近按能量守恒自动减少漫反射 [[33](https://academysoftwarefoundation.github.io/OpenPBR/)]；coat 缺内反射变暗、底层粗糙化和 tint，Blender 4.0 起 coat 已有 tint 与 IOR 输入 [[34](https://developer.blender.org/docs/release_notes/4.0/shading/)]；面光源 LTC 与 Karis 球光在近场的误差，LTC 本身是近似 [[35](https://eheitzresearch.wordpress.com/415-2/)]，Blender 点光带半径时从球面发光 [[36](https://docs.blender.org/manual/en/latest/render/lights/light_object.html)]；BC7 压缩误差；缺切线资产的隐式切线不是 MikkTSpace；GI 缓存 F0 的 RGB565 量化；显示 LUT 8-bit 双重量化。

**显示变换。** Khronos PBR Neutral 不做色域映射，假定输入纹理和光照都在 Rec.709 [[37](https://github.com/KhronosGroup/ToneMapping/blob/main/PBR_Neutral/README.md)]，与引擎和参考锁定 Rec.709 线性的做法一致。

## 7. 指标严谨性：怎样做到"逐像素严谨"又不慢

**FLIP 本身是逐像素的，慢的从来不是指标，是参考。** FLIP 官方仓库同时提供 LDR 与 HDR 两个版本 [[38](https://github.com/NVlabs/flip)]；一张 1080p 图在 GPU 上秒级。真正需要补的是"怎么汇总"。

**R0-3 加入的统计（先报告不判定）：**

| 统计 | 定义 | 针对的漏洞 |
|---|---|---|
| FLIP p95/p99 | 误差图分位数 | 局部错误被均值稀释 |
| 最差 ROI | 64 px 滑窗（约 1.7° @37.8 ppd）均值取最大，输出 top-5 截图 | 小块严重错误 |
| 边缘带 | 深度跳变、法线 >30°、材质 ID 变化、参考 Canny，膨胀 2–3 px | 边缘与细节 |
| HDR-FLIP、PU21-PSNR | tonemap 之前计算；PU21 提高了 PSNR/SSIM 等在 HDR 上与主观分的相关性 [[39](https://www.cl.cam.ac.uk/~rkm38/pdfs/mantiuk2021_PU21.pdf)] | tonemap 肩部压平（F-3.4.b） |
| 按 EV 分带的有符号偏差 | 每一档曝光区间的 Σ(E−C)/ΣC | 暗部掩蔽（F-3.4.c） |
| 双种子地板与块 bootstrap 区间 | 每项都附 M(r1,r2) 和 32 px 块 bootstrap CI | 分不清差异与参考噪声 |

**三态判定。** 区间跨越门槛判 UNDECIDED，处理方式是加 spp 或种子，不允许放宽门槛。阈值取"双种子噪声地板的块 bootstrap 上界"与"人工 ΔJOD=0.5 对应值"两者中较大的那个；标定之前只报警告。夹具负控：局部 5% 区域出错时整帧均值能过、而 ROI 必须抓到；暗部偏差在 tonemap 后不可见、而 EV 分带必须抓到。

**细节与锐度。** ISO 12233 定义了用于估计成像系统空间频率响应的斜边法 [[40](https://library.imaging.org/admin/apis/public/api/ist/website/downloadArticle/ei/38/8/IQSP-253)]，MTF 与 SFR 基本同义 [[41](https://docs.imatest.com/kb/improved-slanted-edge-mtf-calculation)]。测试场景放约 5° 倾斜的黑白边，在静止和匀速运动两种状态下分别测 MTF50 比值；运动状态正是暴露 TSR 模糊的地方。这也让"0.67 + TSR"与"Gaussian 1.0"的像素定义差异第一次可以量化，为 Q-SR1 提供数据。

**肉眼一致怎么保证。** 自动指标只能预测，人工翻转测试才是签核。ASAP 每次返回信息增益最大的比较对 [[42](https://github.com/gfxdisp/asap)]；pwcmp 把成对比较缩放到 JOD，并用 bootstrap 给置信区间 [[43](https://github.com/mantiuk/pwcmp)]；观察者少时引入先验能降低估计误差 [[44](https://arxiv.org/abs/1712.03686)]。ISO/IEC 29170-2 的翻转范式已被用于评价压缩编码是否视觉无损 [[45](https://www.eecs.yorku.ca/~rallison/papers/Final%20Manuscript_Mohona%20et%20al.pdf)]。单人每轮约 240 次比较，用来校准自动指标的阈值，不作为门禁本身；B 闭合前做一轮。

## 8. 动态与 0 帧延迟

**口径。** T90 一类"多少帧后达到 90%"的指标，在定义上就把前面的错误当成合法，与 AGENTS.md:7 和架构 V2:232 冲突，只能作诊断。主判据改为事件帧 k₀ 当帧的量，全部在 tonemap 前线性 HDR、事件 ROI 内计算：

- **有符号误差** S₀ = Σ(E−C)/ΣC，门禁 |S₀| ≤ ε_ref（双种子参考的同一统计量的 95% 分位）；
- **缺失与多出** M⁻、M⁺ 分开报告，不互相抵消；
- **响应率** ρ₀ = Σ(E_{k₀}−E_{k₀−1}) / Σ(C_{k₀}−C_{k₀−1})，区间须包含 1；
- **最差窗口** W = 各事件 [[46](https://dl.acm.org/doi/pdf/10.1145/3233301)]；NRD 不再允许用 `frameIndex == 0` 隐式复位历史，改为显式累积模式 [[47](https://github.com/NVIDIA-RTX/NRD/commit/1cd913d3f8e48cea4c309275d406aca9b06879db)]。EEngine 用"相对参考的时域差" D_k = (E_k−E_{k−1}) − (C_k−C_{k−1}) 加互相关延迟 τ*，门禁 τ*=0；引擎晚一帧时 D 会出现成对的正负尖峰。ColorVideoVDP 对空间和时间都建模 [[48](https://arxiv.org/abs/2401.11485)]，但它是聚合分，只作辅助。拖影、去遮挡和身份 IoU（Object Index 对齐，IoU<0.99 判帧未对齐）各自单列。

**逐帧参考合法降本，不插值。** Persistent Data 把渲染数据留在内存，加快动画渲染 [[49](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/performance.html)]；light tree 按距离和估计强度更有效地采样灯 [[4](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/sampling.html)]；OptiX 只要求计算能力 ≥5.0 [[50](https://docs.blender.org/manual/en/latest/render/cycles/gpu_rendering.html)]，但 1650 Ti 没有 RT 核心，参考优先放在 2060 SUPER。每种降本都附"与冷启动、全帧逐像素一致"的证明。D_k 用固定种子（两帧噪声相关、差值噪声更低），ε_ref 用双种子。

**最小样本（预注册）。** 4 条序列——急甩 48 帧、环绕 96 帧、快速平移 48 帧、综合（快门 + 方块 + 灯绕圈 + 相机甩）96 帧——约 288 帧参考，renderScale 0.67 与 1.0 各一档，每个事件重复 2 次测可复现性。它们分别对应动态矩阵中相机快速平移、暴力甩、环绕、组合四行。

**运动向量验证。** Cycles Vector pass 在开运动模糊时被禁用、在透明和景深下仍可工作 [[51](https://docs.blender.org/manual/en/latest/render/layers/passes.html)]；参考档关运动模糊，先用 1 px 探针确定 prev 分量的方向，再算 EPE（建议 p99 < 0.25 px，我已定为初始门槛，标定后只许收紧）。

**C 模块的复位不可复现是前置。** 排查顺序：同进程不离开机位连跑两次（确定性）→ 强制回来那帧的 frameIndex 等于首访（RNG 与帧号）→ 回来时清空全部历史（路径依赖）→ 原子累加改单线程归约（浮点原子）。收敛态如果依赖路径，任意时刻的输出就不是场景的函数，0 帧延迟无从谈起。1.4% 不是被调的值，它要和 ε_ref 对齐。

## 9. 性能：逼近 Roofline 与可接受损失下的甜点位

**先修测量。** Chrome 默认把 timestamp 量化到 100 µs 以防时序攻击 [[52](https://developer.chrome.com/docs/web-platform/webgpu/developer-features)]，Dawn 的掩码实际粒度约 65.5 µs [[53](https://issues.chromium.org/issues/502434484)]；小于 0.1 ms 的 Pass 在默认设置下单帧读数基本是噪声。R0-5 用 tick 的最大公约数自证量化已关，未关判 INVALID。NVIDIA 建议测量前用 nvidia-smi 锁定核心和显存频率 [[54](https://developer.nvidia.com/blog/advanced-api-performance-setstablepowerstate)]，但同一组命令官方注明只支持独立 GPU、不支持 mobile [[55](https://docs.nvidia.com/deeplearning/tensorrt/10.x.x/performance/hw-sw-environment.html)]；1650 Ti 是笔记本卡，失败时改为采样频率与 throttle 原因，时钟偏差 >2% 判 INVALID。

**屋顶用实测值，模型分层。** 现有微基准工具能逐项隔离设备的内存读写带宽与 FP32/FP16 峰值 [[56](https://github.com/bhouston/webgpu-bench)]；GPU 存储层次的吞吐和访问延迟可以用微基准逐级测出 [[57](https://arxiv.org/html/1509.02308v2)]。Hierarchical Roofline 把 L1、L2、显存放进同一张图 [[58](https://cug.org/proceedings/cug2019_proceedings/includes/files/pap103s2-file1.pdf)]，Instruction Roofline 还能看到跨步访存、bank conflict 和线程谓词 [[59](https://conferences.computer.org/sc19w/2019/pdfs/PMBS2019-2iUtK30cYDgtqlMxNUuYFr/3IVg1VRU8wNMec2guu3uuz/1u8EEDdXdXBMsPL9hWQxsZ.pdf)]。SSSR Trace 1.8% 的效率几乎可以肯定不是带宽瓶颈，下限要取带宽、延迟、发散三者的最大值；FidelityFX 的经验是多数射线在约 20 次 Hi-Z 查找内终止 [[60](https://github.com/godlikepanos/FidelityFX-SDK/blob/main/docs/samples/stochastic-screen-space-reflections.md)]，所以先用 subgroup ballot 测引擎的平均迭代数，再决定分类与 indirect dispatch 的优先级。分层遍历本身就是为了用更大、更少的步长 [[61](https://gpuopen.com/fidelityfx-sssr/)]。

**用原生计数器校准模型。** Dawn 的 `disable_symbol_renaming` 保留变量名 [[62](https://github.com/google/dawn/blob/main/docs/dawn/debugging.md)]；PIX 可以配合 Dawn 特性看反汇编 [[63](https://gist.github.com/Popov72/41f71cbf8d55f2cb8cae93f439eee347)]，而 Nsight 在 Chrome WebGPU 下采集失败的报告里 PIX 正常 [[64](https://forums.developer.nvidia.com/t/failed-to-collect-gpu-trace-with-webgpu-on-chrome/296805)]。注意：`emit_hlsl_debug_symbols` 会关闭优化，计时时禁用。

**关闭态归零。** 不在最终输出依赖链上的节点应被丢弃 [[65](https://github.com/aclysma/rafx/blob/master/docs/framework/render_graph.md)]；WebGPU 下的 FrameGraph 也靠纹理复用省显存 [[66](https://doc.babylonjs.com/features/featuresDeepDive/frameGraph/frameGraphBasicConcepts/)]。AO 关闭仍剩 1 个 Pass、SSSR 44 MB、GI 7.6 MB，修法是 dummy 绑定、惰性分配与释放，加开关差分门禁。归 D 与各特性 owner。

**可接受损失 v1（你已同意按建议执行，以下是落地定义）。**

- **判定层是 E−U。** 摊销开关只影响 E−U，所以在这一层判；E−C 只做"不劣"守卫和抵消检查。`knobs/sweep.mjs:34–37` 的误差面积上限（静态 0.002、运动 0.005）保留，JOD 作为感知主终点，两者都要过。
- **界。** Δ = max(2δ₀, 0.01) JOD；δ₀ 取"Cycles 双种子"与"T2/E 冷启动重复"两者的 Q95，按场景存、附 CI。1 JOD 对应成对比较中 75% 的观察者能察觉 [[67](https://neurips.cc/virtual/2026/loc/paris/179389)]，Δ 比它小约两个数量级。
- **检验。** 等效性检验先按最小关注效应设界，再从统计上拒绝"效应大到值得关注" [[68](https://www.psyarxiv.org/files/osf/97gpc_v1/4/Equivalence%20Tests%20A%20Practical%20Primer%20Preprint.pdf)]；不显著不等于没有差异 [[69](https://cran.csail.mit.edu/web/packages/TOSTER/vignettes/IntroductionToTOSTER.html)]。画质更好不是问题，所以用单侧非劣效：每个场景×模式都须单独通过，局部终点同时不劣。
- **样本与早停。** 中期查看只允许为**劣效**早停（省时、且只会让结论更保守），PASS 必须跑满预注册样本——这与计划 V2:300 字面兼容。为**获胜**早停需要事先冻结 alpha 花费函数 [[70](https://casrai.org/guides/group-sequential-design-alpha-spending-stopping-boundaries)]，O'Brien-Fleming 型在早期几乎不花 alpha [[71](https://metricgate.com/docs/lan-demets-spending-function/)]；但它与你定的"禁止看到有利结果提前结束并判胜"冲突，已决定不采用（§11）。
- **甜点位搜索。** 单开关筛选 → 按 ms/ΔJOD 贪心累加 → qNEHVI 精修；qNEHVI 在有噪声和无噪声环境下都是 one-step Bayes-optimal 的超体积最大化方法 [[72](https://arxiv.org/pdf/2105.08195.pdf)]。防过拟合：70/30 留出集、按场景留一、最差场景约束、静态与运动各自设界、轮换 canary 位姿。
- **分辨率。** UE 用 screen percentage 平衡性能与分辨率 [[73](https://dev.epicgames.com/documentation/en-us/unreal-engine/screen-percentage-with-temporal-upscale-in-unreal-engine)]，动态分辨率按前几帧 GPU 负载自动调整 [[74](https://dev.epicgames.com/documentation/en-us/unreal-engine/dynamic-resolution?application_version=4.27)]。后者违反根规则，一律排除；renderScale（Q-SR1）与内部降分辨率开关作为 E 侧候选进同一检验，参考始终是原生分辨率，且每一项都要人工翻转抽检。
- **双设备。** Δ 是感知量，两台设备共用一份；帕累托前沿按设备分别构造，默认取交集作为统一基线。

## 10. Agent 效率：把测试占比压下来而不降低严谨度

**原则：常驻设备与编译缓存，每例从零开始；跑满帧数和 spp；只缓存输入完全相同的计算。** 这样不改任何验收参数。Bazel 规定以独立进程运行的结果为准 [[75](https://bazel.build/reference/test-encyclopedia)]；Playwright 指出测试之间做清理容易遗漏、有些状态根本清不掉 [[76](https://playwright.dev/docs/browser-contexts)]，所以它选择每次全新的上下文。

**热会话等价证明（R0-4）。** 收据包含 state_manifest 与 input_fingerprint，按预定频率插冷启动对照；任一不一致，热判定降级为 UNCOVERED。这解除了 Q11"热会话 L1 未实现"的限制，需要已收敛状态的问题可以从 L2 回到 L1。

**选例与基线。** Meta 的预测性选例显示，按依赖关系选测仍会在每次改动时跑掉约四分之一的测试 [[77](https://engineering.fb.com/2018/11/21/developer-tools/predictive-test-selection/)]；EEngine 只用保守的静态依赖图（WGSL 模块 → pipeline → pass → 机位），夜间全量当漏边哨兵，不用概率剪枝决定"不跑"。多基线学 Skia Gold：基线在 Git 之外管理但与提交同步 [[78](https://skia.org/docs/dev/testing/skiagold/)]；Chromium 文档也提醒模糊比对可能让测试错误通过 [[79](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/gpu/gpu_pixel_testing_with_gold.md)]，所以只做 hash 精确的批准集，用来快速放行，不新增模糊容差。Unity 的双阈值 [[80](https://docs.unity3d.com/Packages/com.unity.testframework.graphics@7.8/manual/index.html)] 与 Mesa 的 trace 回放 [[81](https://docs.mesa3d.org/ci/index.html)] 作为参照，后者适合驱动层回归，对改着色器帮助有限。

**估算（未实测）。** 不批准任何协议变更：测试占比约 25–35%；如果批准单向 SPRT 与为获胜早停，约 20–30%。SPRT 已被用于持续监控功能指标并在越界时告警 [[82](https://ar5iv.labs.arxiv.org/html/1905.10493)]。具体数字要用 `l1-budget` 的分段墙钟校准。会把占比推到 80% 以上的情况仍是：改场景导致全部重渲、依赖完全收敛又没有热会话、拿 L2 迭代。

## 11. 实施路线与已定决策

**路线。** R0（两提交）→ B；其余缺口按计划 V2 §2.9 末表写进 C、D、E、F、H、I、D/J 的退出条件。

| 阶段 | 内容 | 状态 |
|---|---|---|
| R0a（CPU） | R0-1 观看几何；R0-3 局部与 HDR 统计；R0-2/4/5 的代码与单测；守卫修复（§6 第 4 项） | R0-1 代码已写入，单测待跑 |
| R0b（GPU 串行） | 判定档重渲 hall/floor × 双种子、逐瓣截断检验、关焦散分解档；热会话等价证明；1650 Ti 计时自证 | 未开始 |
| B 起 | 各卡按新资格 Q13–Q17 开工与退出 | 计划 V2 已更新 |

**按引擎目标已定的决策**（只收紧门槛或属于正确性修复，不需要请示）：

| 事项 | 决定 | 理由 |
|---|---|---|
| 观看几何 | 统一到 CVVDP `standard_fhd`，37.84 像素/度 | 比 FLIP 原默认更严，只收紧 |
| 焦散（Q-D1） | 主参考开，关焦散档只作分解 | 兼容"禁止同款截断" |
| 判定档 spp | 1024 不降噪、关自适应、Filter Glossy 0 | 第 2 条线的 spp 估算 |
| 噪声地板（Q-D2） | 取 Cycles 双种子与 T2 冷启动重复的 Q95 中较大者 | 两类噪声都覆盖 |
| 材质 AO | 方向是 GI 有效时不再乘材质 AO（E 卡实施）；实施前在 E−C 单列"AO 账户"，不算豁免 | 双重计数是物理错误；对标时关 AO 属于换口径，排除 |
| RCAS | 判定口径参考不施加 RCAS（它是引擎重建的一部分）；两侧都施加的版本保留为诊断 | 真值不应被引擎专属的锐化改写 |
| 金属 Specular Tint | 以 glTF 为准，金属不接 Tint；`render.py` 按 glTF 语义映射到 Cycles | 资产来源是 glTF，两侧必须渲同一材质 |
| 透光与 SSS | 参考按 OpenPBR thin-wall 物理定义映射；禁止把 wrap 近似塞进参考；引擎是否改物理 SSS 由 G 卡凭数据决定 | 参考只能表达物理 |
| Specular AA 修复 | 作为正确性修复立项（G·H），接受 T2 基线重建 | 恢复论文公式，不放宽任何门槛 |
| GI 改用 DFG | 做，成本如实入账 | 修画质并核算成本是根规则要求，不是取舍 |
| HDR/P3 输出 | 先在动态矩阵登记为 UNCOVERED 行，归 J 与显示 owner；HDR 显示链建成后再进打分卡 | 不缩小也不虚增目标 |
| bloom | 主对标关；另加"生产默认后处理链"副分，只报告 | 只加证据 |
| 天气 Q-W1–W5 | 方案 A 进 E（M4 后）；屏幕光束降为 Froxel 关闭时的降级路径；云体素化在 I 卡做可行性研究；地表天气空间化进 I；天气沿用 parity 门槛 | 天气门槛不另设宽松阶段 |
| Q-SR1 | 默认 renderScale 不在 R0 改动；由 I 卡凭 T-SR 与可接受损失检验的数据决定 | 不靠降分辨率达标 |
| 动态门槛 | 窗口 N=8、EPE p99 < 0.25 px 为初始值，标定后只许收紧；参考优先在 2060 SUPER 上渲染 | 只收紧 |

**早停（2026-12-12 定）。** 不允许"为获胜早停"，组序贯与单向 SPRT 不采用，维持计划 V2 §2.4 "禁止看到有利结果提前结束并判胜"；只保留为劣效早停。测试占比按约 25–35% 估计（未实测），后续以 `l1-budget` 实测校准。


## 参考来源

\[1\] [https://docs.blender.org/manual/en/latest/render/cycles/render\_settings/light\_paths.html](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/light_paths.html)

\[2\] [https://docs.blender.org/api/2.80/bpy.types.CyclesRenderSettings.html](https://docs.blender.org/api/2.80/bpy.types.CyclesRenderSettings.html)

\[3\] [https://docs.blender.org/api/2.76/bpy.types.CyclesRenderSettings.html](https://docs.blender.org/api/2.76/bpy.types.CyclesRenderSettings.html)

\[4\] [https://docs.blender.org/manual/en/latest/render/cycles/render\_settings/sampling.html](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/sampling.html)

\[5\] [https://github.com/gfxdisp/ColorVideoVDP](https://github.com/gfxdisp/ColorVideoVDP)

\[6\] [https://www.openimagedenoise.org/documentation.html](https://www.openimagedenoise.org/documentation.html)

\[7\] [https://github.com/mitsuba-renderer/mitsuba3/blob/master/src/integrators/path.cpp](https://github.com/mitsuba-renderer/mitsuba3/blob/master/src/integrators/path.cpp)

\[8\] [https://pbr-book.org/4ed/Sampling\_and\_Reconstruction/Image\_Reconstruction](https://pbr-book.org/4ed/Sampling_and_Reconstruction/Image_Reconstruction)

\[9\] [https://computergraphics.stackexchange.com/questions/10728/plotting-pbrt-v3-gaussian-filter](https://computergraphics.stackexchange.com/questions/10728/plotting-pbrt-v3-gaussian-filter)

\[10\] [https://mitsuba.readthedocs.io/en/stable/src/generated/plugins\_media.html](https://mitsuba.readthedocs.io/en/stable/src/generated/plugins_media.html)

\[11\] [https://developer.blender.org/docs/release\_notes/5.0/cycles/](https://developer.blender.org/docs/release_notes/5.0/cycles/)

\[12\] [https://docs.blender.org/manual/en/latest/render/cycles/render\_settings/volumes.html](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/volumes.html)

\[13\] [https://forum.blender.org/t/cycles-new-volume-rendering-feedback/41978](https://forum.blender.org/t/cycles-new-volume-rendering-feedback/41978)

\[14\] [https://docs.blender.org/manual/en/latest/render/shader\_nodes/shader/volume\_scatter.html](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/volume_scatter.html)

\[15\] [https://research.nvidia.com/labs/rtr/approximate-mie/](https://research.nvidia.com/labs/rtr/approximate-mie/)

\[16\] [https://github.com/sebh/UnrealEngineSkyAtmosphere](https://github.com/sebh/UnrealEngineSkyAtmosphere)

\[17\] [https://disneyanimation.com/resources/clouds/](https://disneyanimation.com/resources/clouds/)

\[18\] [https://github.com/datalad-datasets/disneyanimation-cloud/blob/master/README.txt](https://github.com/datalad-datasets/disneyanimation-cloud/blob/master/README.txt)

\[19\] [https://seblagarde.wordpress.com/tag/albedo-darkening/](https://seblagarde.wordpress.com/tag/albedo-darkening/)

\[20\] [https://www.cs.columbia.edu/CAVE/publications/pdfs/Garg\_IJCV07.pdf](https://www.cs.columbia.edu/CAVE/publications/pdfs/Garg_IJCV07.pdf)

\[21\] [https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016-pbs-frostbite-sky-clouds-new.pdf](https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016-pbs-frostbite-sky-clouds-new.pdf)

\[22\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/volumetric-cloud-component-properties-in-unreal-engine](https://dev.epicgames.com/documentation/en-us/unreal-engine/volumetric-cloud-component-properties-in-unreal-engine)

\[23\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/volumetric-fog-in-unreal-engine](https://dev.epicgames.com/documentation/en-us/unreal-engine/volumetric-fog-in-unreal-engine)

\[24\] [https://docs.godotengine.org/en/stable/tutorials/3d/volumetric\_fog.html](https://docs.godotengine.org/en/stable/tutorials/3d/volumetric_fog.html)

\[25\] [https://gist.github.com/pixelsnafu/e3904c49cbd8ff52cb53d95ceda3980e](https://gist.github.com/pixelsnafu/e3904c49cbd8ff52cb53d95ceda3980e)

\[26\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)

\[27\] [https://github.com/google/filament/blob/main/shaders/src/surface\_shading\_lit.fs](https://github.com/google/filament/blob/main/shaders/src/surface_shading_lit.fs)

\[28\] [https://bruop.github.io/ibl/](https://bruop.github.io/ibl/)

\[29\] [https://docs.blender.org/manual/en/latest/render/shader\_nodes/shader/principled.html](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/principled.html)

\[30\] [https://www.jp.square-enix.com/tech/library/pdf/ImprovedGeometricSpecularAA.pdf](https://www.jp.square-enix.com/tech/library/pdf/ImprovedGeometricSpecularAA.pdf)

\[31\] [https://paroj.github.io/gltut/Texturing/Tut16%20Mipmaps%20and%20Linearity.html](https://paroj.github.io/gltut/Texturing/Tut16%20Mipmaps%20and%20Linearity.html)

\[32\] [https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR\_materials\_specular/README.md](https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_materials_specular/README.md)

\[33\] [https://academysoftwarefoundation.github.io/OpenPBR/](https://academysoftwarefoundation.github.io/OpenPBR/)

\[34\] [https://developer.blender.org/docs/release\_notes/4.0/shading/](https://developer.blender.org/docs/release_notes/4.0/shading/)

\[35\] [https://eheitzresearch.wordpress.com/415-2/](https://eheitzresearch.wordpress.com/415-2/)

\[36\] [https://docs.blender.org/manual/en/latest/render/lights/light\_object.html](https://docs.blender.org/manual/en/latest/render/lights/light_object.html)

\[37\] [https://github.com/KhronosGroup/ToneMapping/blob/main/PBR\_Neutral/README.md](https://github.com/KhronosGroup/ToneMapping/blob/main/PBR_Neutral/README.md)

\[38\] [https://github.com/NVlabs/flip](https://github.com/NVlabs/flip)

\[39\] [https://www.cl.cam.ac.uk/&#126;rkm38/pdfs/mantiuk2021\_PU21.pdf](https://www.cl.cam.ac.uk/~rkm38/pdfs/mantiuk2021_PU21.pdf)

\[40\] [https://library.imaging.org/admin/apis/public/api/ist/website/downloadArticle/ei/38/8/IQSP-253](https://library.imaging.org/admin/apis/public/api/ist/website/downloadArticle/ei/38/8/IQSP-253)

\[41\] [https://docs.imatest.com/kb/improved-slanted-edge-mtf-calculation](https://docs.imatest.com/kb/improved-slanted-edge-mtf-calculation)

\[42\] [https://github.com/gfxdisp/asap](https://github.com/gfxdisp/asap)

\[43\] [https://github.com/mantiuk/pwcmp](https://github.com/mantiuk/pwcmp)

\[44\] [https://arxiv.org/abs/1712.03686](https://arxiv.org/abs/1712.03686)

\[45\] [https://www.eecs.yorku.ca/&#126;rallison/papers/Final%20Manuscript\_Mohona%20et%20al.pdf](https://www.eecs.yorku.ca/~rallison/papers/Final%20Manuscript_Mohona%20et%20al.pdf)

\[46\] [https://dl.acm.org/doi/pdf/10.1145/3233301](https://dl.acm.org/doi/pdf/10.1145/3233301)

\[47\] [https://github.com/NVIDIA-RTX/NRD/commit/1cd913d3f8e48cea4c309275d406aca9b06879db](https://github.com/NVIDIA-RTX/NRD/commit/1cd913d3f8e48cea4c309275d406aca9b06879db)

\[48\] [https://arxiv.org/abs/2401.11485](https://arxiv.org/abs/2401.11485)

\[49\] [https://docs.blender.org/manual/en/latest/render/cycles/render\_settings/performance.html](https://docs.blender.org/manual/en/latest/render/cycles/render_settings/performance.html)

\[50\] [https://docs.blender.org/manual/en/latest/render/cycles/gpu\_rendering.html](https://docs.blender.org/manual/en/latest/render/cycles/gpu_rendering.html)

\[51\] [https://docs.blender.org/manual/en/latest/render/layers/passes.html](https://docs.blender.org/manual/en/latest/render/layers/passes.html)

\[52\] [https://developer.chrome.com/docs/web-platform/webgpu/developer-features](https://developer.chrome.com/docs/web-platform/webgpu/developer-features)

\[53\] [https://issues.chromium.org/issues/502434484](https://issues.chromium.org/issues/502434484)

\[54\] [https://developer.nvidia.com/blog/advanced-api-performance-setstablepowerstate](https://developer.nvidia.com/blog/advanced-api-performance-setstablepowerstate)

\[55\] [https://docs.nvidia.com/deeplearning/tensorrt/10.x.x/performance/hw-sw-environment.html](https://docs.nvidia.com/deeplearning/tensorrt/10.x.x/performance/hw-sw-environment.html)

\[56\] [https://github.com/bhouston/webgpu-bench](https://github.com/bhouston/webgpu-bench)

\[57\] [https://arxiv.org/html/1509.02308v2](https://arxiv.org/html/1509.02308v2)

\[58\] [https://cug.org/proceedings/cug2019\_proceedings/includes/files/pap103s2-file1.pdf](https://cug.org/proceedings/cug2019_proceedings/includes/files/pap103s2-file1.pdf)

\[59\] [https://conferences.computer.org/sc19w/2019/pdfs/PMBS2019-2iUtK30cYDgtqlMxNUuYFr/3IVg1VRU8wNMec2guu3uuz/1u8EEDdXdXBMsPL9hWQxsZ.pdf](https://conferences.computer.org/sc19w/2019/pdfs/PMBS2019-2iUtK30cYDgtqlMxNUuYFr/3IVg1VRU8wNMec2guu3uuz/1u8EEDdXdXBMsPL9hWQxsZ.pdf)

\[60\] [https://github.com/godlikepanos/FidelityFX-SDK/blob/main/docs/samples/stochastic-screen-space-reflections.md](https://github.com/godlikepanos/FidelityFX-SDK/blob/main/docs/samples/stochastic-screen-space-reflections.md)

\[61\] [https://gpuopen.com/fidelityfx-sssr/](https://gpuopen.com/fidelityfx-sssr/)

\[62\] [https://github.com/google/dawn/blob/main/docs/dawn/debugging.md](https://github.com/google/dawn/blob/main/docs/dawn/debugging.md)

\[63\] [https://gist.github.com/Popov72/41f71cbf8d55f2cb8cae93f439eee347](https://gist.github.com/Popov72/41f71cbf8d55f2cb8cae93f439eee347)

\[64\] [https://forums.developer.nvidia.com/t/failed-to-collect-gpu-trace-with-webgpu-on-chrome/296805](https://forums.developer.nvidia.com/t/failed-to-collect-gpu-trace-with-webgpu-on-chrome/296805)

\[65\] [https://github.com/aclysma/rafx/blob/master/docs/framework/render\_graph.md](https://github.com/aclysma/rafx/blob/master/docs/framework/render_graph.md)

\[66\] [https://doc.babylonjs.com/features/featuresDeepDive/frameGraph/frameGraphBasicConcepts/](https://doc.babylonjs.com/features/featuresDeepDive/frameGraph/frameGraphBasicConcepts/)

\[67\] [https://neurips.cc/virtual/2026/loc/paris/179389](https://neurips.cc/virtual/2026/loc/paris/179389)

\[68\] [https://www.psyarxiv.org/files/osf/97gpc\_v1/4/Equivalence%20Tests%20A%20Practical%20Primer%20Preprint.pdf](https://www.psyarxiv.org/files/osf/97gpc_v1/4/Equivalence%20Tests%20A%20Practical%20Primer%20Preprint.pdf)

\[69\] [https://cran.csail.mit.edu/web/packages/TOSTER/vignettes/IntroductionToTOSTER.html](https://cran.csail.mit.edu/web/packages/TOSTER/vignettes/IntroductionToTOSTER.html)

\[70\] [https://casrai.org/guides/group-sequential-design-alpha-spending-stopping-boundaries](https://casrai.org/guides/group-sequential-design-alpha-spending-stopping-boundaries)

\[71\] [https://metricgate.com/docs/lan-demets-spending-function/](https://metricgate.com/docs/lan-demets-spending-function/)

\[72\] [https://arxiv.org/pdf/2105.08195.pdf](https://arxiv.org/pdf/2105.08195.pdf)

\[73\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/screen-percentage-with-temporal-upscale-in-unreal-engine](https://dev.epicgames.com/documentation/en-us/unreal-engine/screen-percentage-with-temporal-upscale-in-unreal-engine)

\[74\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/dynamic-resolution?application\_version=4.27](https://dev.epicgames.com/documentation/en-us/unreal-engine/dynamic-resolution?application_version=4.27)

\[75\] [https://bazel.build/reference/test-encyclopedia](https://bazel.build/reference/test-encyclopedia)

\[76\] [https://playwright.dev/docs/browser-contexts](https://playwright.dev/docs/browser-contexts)

\[77\] [https://engineering.fb.com/2018/11/21/developer-tools/predictive-test-selection/](https://engineering.fb.com/2018/11/21/developer-tools/predictive-test-selection/)

\[78\] [https://skia.org/docs/dev/testing/skiagold/](https://skia.org/docs/dev/testing/skiagold/)

\[79\] [https://chromium.googlesource.com/chromium/src/+/HEAD/docs/gpu/gpu\_pixel\_testing\_with\_gold.md](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/gpu/gpu_pixel_testing_with_gold.md)

\[80\] [https://docs.unity3d.com/Packages/com.unity.testframework.graphics@7.8/manual/index.html](https://docs.unity3d.com/Packages/com.unity.testframework.graphics@7.8/manual/index.html)

\[81\] [https://docs.mesa3d.org/ci/index.html](https://docs.mesa3d.org/ci/index.html)

\[82\] [https://ar5iv.labs.arxiv.org/html/1905.10493](https://ar5iv.labs.arxiv.org/html/1905.10493)
