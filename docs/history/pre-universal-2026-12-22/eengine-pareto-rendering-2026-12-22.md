---
id: design/eengine-pareto-rendering-2026-12-22
state: history
verifies:
  files:
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/shaders/atmosphere/volumetric_fog.ts
    - engine/src/render/gi/GiSceneQuery.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/shaders/lighting/solid_glass_refraction.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/BloomPass.ts
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - engine/tests/oracle/card-h-m5-cwbvh8-vbao-gpu.mjs
    - validation/labs/pso-compile-attribution/analyze.mjs
---

> 冻结原件：不作为设计、开工顺序、阈值或通过依据。回到 docs/MASTER.md；不得执行本页旧指令。

# EEngine 甜点位架构决策：把三角查询留给会改变画面的地方

2026-12-22 · master 06c355553 + 工作树透明需求上下文改动 · **独立候选设计，不是通过收据**

本稿回答“值不值得花这条射线、这次全屏读写、这次编译”。[严格物理版与 ABI 审计](eengine-fullstack-architecture-2026-12-22.md)保留作对照；本文可独立执行。行号以复核时工作树为准，FrameProgramLowering 相对基点约 +1 至 +7 行。除源码、历史收据、CPU 内存生成 WGSL 外，经许可追加本机 1650 Ti 短测。没有改生产代码、验收门槛、测试或既有提案。

## 0. 先拍板

**推荐 B：保留可见的高频直光、镜面、遮挡变化和材质身份；将宽瓣、平滑介质和低频多跳改为可复用的积分；三角查询校正代理无法解释的部分。** A 是同一套数据和可见性契约下的严格对照，不做两套用户画质档。目标是缩小需要逐射线完成整套着色的集合，不是把场景切成“近处物理正确、远处假光”。

- **没有证据支持“复杂实景全栈稳进 4.5–6.5 / 10–14 ms”。** 这两个区间并非被硬件峰值排除；但当前中庭、雨夜 Bistro、风动密林所需的工作集和失效频率不同，不能给出一个保证值。下文数字默认顺序为 **RTX 2060 SUPER / GTX 1650 Ti**，时间是 GPU ms，非显示帧间隔。
- **本轮新实测优先于所有历史和预算**：1650 Ti 默认中庭、0.67×、PSO 队列排空，48 个 GPU command 样本平均 **49.717 ms**，P50 **49.734 ms**。即使四大组全免费，未动部分平均仍 16.096 ms。§2.2 的跨场景篮子只作反证；真实中庭应以 §3 的逐帧账为准。
- 默认中庭 **不开 Froxel、不开体积云**，不可从它的帧时中扣掉雾靶场的 18 ms。历史中庭五项大头全部免费也还余约 13.73 ms；要进 6.5 ms，必须另改其余底座。此为条件反证，不把旧资料冒充当前基线。
- 最值得优先测：反射解码/二次阴影扇出、太阳未决像素真实成本、雾源场是否可完全脱离逐砖 SHaRC 长尾。最不值得优先赌：再加更大的融合 kernel、直接压颜色历史、把所有世界 miss 改打 SDF。
- 不变的红线：黑场零源、身份无损、样本有归属、无容量导致的材质或光源替换、无遮挡穿墙、无明显鬼影与闪烁、同一场景两卡都运行。允许讨论的是**有界频率损失、角向细节和低阶间接项的近似**。B 不是用新的宽松阈值宣称现行 M7 通过。

## 1. 证据校准与逐项裁决

### 1.1 什么数字可以转用

标记：**M** 本次实机短测，详见 §3 与 §5；**R** 本机已有原始 JSON，本次只重读字段；**D** 仓库账本记载，未找到同条件完整原件；**S** 源码可直接推导；**H** 有待推翻的候选假设。不同姿态、版本、时钟、覆盖率的 scope 不能当同帧实测相加。

| 数据 | 核对后的定义 | 本稿用途与限制 |
|---|---|---|
| D：`docs/performance/README.md:57`、:58 | 2060S 额定 448 GB/s、7.18 TFLOPS；1950 MHz 的 STREAM Triad 406.11、Copy 395.39 GB/s，FMA 8.19 TFLOPS，XU 1006.55 GOPS/s。1650 Ti 额定 192 GB/s、3.07 TFLOPS，未见同机 K-CAL0 冻结原件 | `engine/tests/oracle/k-cal0-stream-gpu.mjs:343` 为 copy/triad/FMA/XU。校准 FMA 超额定源于频率和口径，不能拿它代表复杂 shader；1650 的先验敏感带 144–163 已被本轮 STREAM 173.58 超过，见 §3.1 |
| D：`docs/performance/gi.md:126`、`main-chain.md:93` | 2060S 同向 opaque shadow 747.9；coherent/incoherent 最近命中纯追踪 341.9/142.7，含排序与 resolve 275.5/129.1 k 条/ms | 不是 K-CAL0。专用 oracle :875、:885、:950、:966、:981、:1023、:1070：262144 条×8，64 实例，4 个复用瓦楞板产品，73728 是展开三角。不可当移动林冠、透射、多跳或所有 inline 核的单价 |
| R：`.local/validation/gi/g1/sponza-world-stats.json`；`gi.md:39` | 1650 Ti 8192 条街廊射线，完整 19.24 ns/条，fine-only 18.21 ns/条 | `engine/tests/oracle/gi-world-stats-gpu.mjs:33`、:277、:289、:351 的 fine 是 tMax 改为 8.05 m，不是雾核 20 m 粗页，也不是含 SHaRC 着色。不可据此承诺“SDF 总比三角便宜” |
| R：`.local/diagnostics/roofline-audit-20261220-094741/roofline.json` | 1650 Ti，2fc69deb dirty，pg-range-weather-glass，原生 1080p，48 帧配置；weather-eave-puddle、fog-crepuscular-indoor 的 346 P50 9.4676、18.1664；commandP50 33.8516、39.8317 | 这是不同用例的 Inject，不含另列的 347 Integrate。该收据只提供有限 scopes，不得把缺项当零。另两个玻璃用例 11.3386、8.7821 不可与这两帧叠加 |
| R：`.local/validation/v2-w4a-2026-12-08/v2-w4a-results.json` | JSON head 848d233c；Bistro 0.67× 为 1280×720，40 个采样帧，commandP50/P95 9.3771/10.3755，逻辑 allocated 693.41 MiB，其中 VT 236.26、geometryProducts 207.54 | `main-chain.md:40` 标题 revision 与 JSON 不同。保留 JSON 原身份。没有今日 GI/反射/玻璃全量证明，只做几何、后处理量级锚；不是当前 4 GiB 达标证明 |
| R：`.local/diagnostics/roofline-audit-20261213-131128/roofline.json` | 1650 Ti，6e3965f7 dirty，hall 0.67×、64 帧，commandP50 14.6657；GI probes 2.1668、world 1.0626、half 0.3215、AO 0.3712 | 这份收据里是 SssrRuntime 旧路径，不把旧 Refl 3.4793 塞进新栈；只给 GI 的高工作量情景定尺度 |
| D：`main-chain.md:103`、:104、:151；`README.md:103`、:105、:107 | 2060S 0.67× parity 约 10.1–10.8；不同反射压力靶 3.930、6.728、8.804、11.660；TSR 专项整帧 13.431 | 证明场景方差大于“某条 shader 减 0.1 ms”。M4 当时宏块 36864，当前 20480，不直接外推空批数 |
| D：`docs/design/fullstack-perf-quality-remediation-2026-12.md:172`、:187–188 | hello-standard 0.67× 报告稳态 27.76，热身剖面 30.25；Top5=4.56+3.42+2.34+2.24+1.47=14.03 | 未见本机同身份 integrated-audit 原件。`tools/diagnostics/integrated-audit/profile-s0.mjs:93` 同时记录 production union 与逐 scope sum，不能默认这些数来自同一帧分布；仅作条件必要性检查 |

工具口径已核对：`tools/diagnostics/roofline-ledger.mjs:132` 有逐步等待，:166–173 只汇总出现且 available 的 scope，:420–437 用预算及 settle 猜活动量；`lib/roofline-model.mjs:1584` 优先 allScopes，:1597 为各 scope P50 之和。历史 20261218-125736 明示模型为 2060S 而实际设备为 1650 Ti，排除。未看到原始 paired 时不声称有显著性。CPU encode、GPU command span、GPU union、rAF、首请求至完整画质分别报告。

### 1.2 源码线索：成立、已保护与新问题

路径缩写：FP=`engine/src/render/program/FrameProgramLowering.ts`；RC=`engine/src/render/pipeline/RendererCore.ts`；HR=`engine/src/render/reflections/HybridReflectionsRuntime.ts`；OD=`engine/src/shaders/opaque_deferred_lighting.ts`；VF=`engine/src/shaders/atmosphere/volumetric_fog.ts`。其他短路径从 engine/src 起算。

| 假说 | 裁定与源码 | 对设计的影响 |
|---|---|---|
| 同帧三次 Core8 绑定必然覆写 offsets | **推翻默认必然性**。FP:1128、1894、2875、3361 先同步当前 optics、ordinal OMM；`render/gi/GiSceneQuery.ts:1268`、:1346、:1389、:1432 同代同引用同 smooth 可复用。Fog 只在 GI coupling 未提供时构造 Core8 回调，焦散 :717 smooth=true，玻璃 :774、:869 默认为 true | 不复制三套 arena。revert.m5-glass-refraction 可将 smooth 置 false；若早期焦散同批，则 queue.writeBuffer 的最后 counts.w 先于整个 submit，:3835 的法线选择可能串扰。仅 smooth 变并不挪 offset；不同长度 optics/OMM 才移动段。使用不可变 layoutEpoch、每消费者 uniform slice、静态/变换脏区；按 arenaGeneration 重建两类 bind group |
| 玻璃 amb_sky 可以作低成本自然填充 | **否决**。`shaders/lighting/solid_glass_refraction.ts:1541` 的 amb_b、:1584 的 next_env_709、:1629 的 amb_sky 都能无源为正，:1754→2647→2888→3008 实际进入输出 | 不属于可牺牲项。局部环境只能来自当前场景积分；无源且清历史严格零。:1299、1677、1841 的 11/20 bit 命中和 :1018 的 12 bit 介质身份改为无损，禁用 :2680 的虚构距离 |
| r=0.35–0.40 淡出并走 OD:4180 | **部分错误**。RC:5914，`render/gi/GlobalIlluminationSettings.ts:104`、`ScreenSpaceReflectionsSettings.ts:123` 和 `SssrAbi.ts:295` 联合生效。NativeSurface.ts:1641 默认 bit6=0，OD:4118 走 single_spec，:4180 是回退对照 | 按瓣决定，0.235 已开始衰减，0.35 完全交接；还要检查清漆副瓣。详见 §4 |
| AmbientFill 会让 GI 和镜像都看不到灯 | **推翻一半**。`gpu/LightDatabase.ts:973` 跳过 rect table；`shaders/ambient_fill.ts:41` 的 auto 只选无影、无限距、短边≥16m、面积≥400m² 的宏大灯，故缺 distance 对 auto 本身无害。显式角色不受相同保护，第五盏跨路由。GiLightGrid.ts:486、:597 从源灯重读；refl_hit_light.ts:1228、1324 走 GI grid，有条件 rect MIS | 主表面和单独透明有专属形状因子，GI 及命中点不是全漏。FogView.ts:637、VF:649 的局部灯注入没有同一 fill 表。有限距、阴影、角色强制和雾需共享源 ID/单位与参与标记，不能把间接回填当作直接散射 |
| TAA 和 TSR 必须融合成一个核才能对齐 | **否决**。`render/temporal/NativeTaaRuntime.ts:2506`、:2697 共用累积核心；:4176 原生两段、:4440 子原生三段。FP:3569→3639→3775→3821→3866，先重建再合单独透明，原生同样保护历史 | 统一坐标、曝光、运动与合成域，不统一所有绑定。EcpAuditReadback.ts:1948 的 linear_hdr 是历史或 surface fallback，常缺单独透明；:2001 的 present.input 在增强之后，另设 physical_composite。compare-renderers.mjs:561 已优先取后者，但 :575 允许 fallback，:577 用 depth 尺寸，非同域不能评分 |
| queue.submit 一律是帧内违规 | **否决**。ProceduralMaterialBaker.ts:833 与 hello-standard/scene.ts:169 是启动烘焙；GpuRadiometryPass.ts:519 是主动诊断；OctahedralImpostorBaker.ts:1139、:1895 是烘焙/工具。:1530、:1815、:1821 是可在运行时调用的预烘焙上传，BC7 每层提交，未压缩共用 encoder；Atlas.ts:467 有自带 encoder 条件，:655 扩容自行提交 | 不给稳态虚报收益；将上传、扩容归入 coordinator 分波和 fence。不能只删 submit 而反复覆盖同一 staging；曝光面板轮询另标计时污染 |
| SW-OMM 离线已经全通 | **不成立**。`engine/tools/offline-mask-coverage.mjs:168` 有生成函数，按符号未见生产调用；compile-asset-release.mjs:235 只消费可选旁载。loadAssetRelease.ts:494、load_gltf.ts:131 和 ScenePublication.ts:1832 有入口。solid_glass_refraction.ts:734、refractive_caustics.ts:239 最后一参 false 关闭 Alpha 测试，mask 3/7 又含 bit2（gi_cwbvh8.ts:3207、3531、3627） | 真实影响孔洞和阴影；在此路径关闭 OMM 不等于便宜且正确。Unknown 要有精确 Alpha 回退。离线产品与 runtime 逐三角对照后才允许以 OMM 早退 |
| 远景已严格覆盖守恒，3→4 B 索引是稳态瓶颈 | **两者均无证明**。`shaders/foliage/octahedral_impostor.ts:748` 使用局部 boost；:1160 主视阈值下限 0.44，:2107 VSM 下限 0.42，:2128 采样。一个 1/0/0/0 父格变 0.263125，两边都可能消失。`assets/geometry-product/ResidentClusterPage.ts:436` 是加载/流送重排 | 先修 coverage、角向透射和 WPO 失效，再按 CPU 火焰图做 GPU-ready 派生块。百万三角目的 4 MB，比 3 B+2 bit 多约 0.75 MB 未压缩；无数据支持稳态直接减毫秒 |

### 1.3 必须带入设计的反例

| 既有否决 | 真实启示 |
|---|---|
| `docs/performance/main-chain.md:57`–65：统一 MaterialDepth VisBuffer 在 Bistro +6.54 ms、Sponza +0.94 ms；16×8 VRS +2.062 ms；深层 BVH 内联 +0.51 ms | 保留大三角固定功能插值、混合光栅和稀疏闭包，不把 VT 微三角的解码复制给全部表面 |
| :65 非 VT 扩展材质八分块，20 个空 ExecuteIndirect 占 0.4408 ms；64 B/px 往返约 0.5967 ms | 22.04 μs/空调用只是该机该布局局部斜率，既不是每个 dispatch 的税率，也不是 1650 的标定 |
| :132–133 反射合核使原生减 0.31–0.59 ms，但 0.67× 变慢 0.34/0.39/0.06 ms | 两个比例都要实测；原生净胜不能代替产品默认路径 |
| `docs/performance/gi.md:87`、:88：LDS 13824→10752 B 加显式跳过共省 0.2153 ms；另一例 Env SH 与 Oct 合循环，88→94 VGPR，0.4874→0.5283 ms | 别把组合实验拆成两个可相加收益；先缩活跃变量，再判融合 |
| :132–134：16-tap VBAO 塞入 2B +0.91–2.09 ms；拆第二循环虽 102→98 VGPR，增量仍从 0.0794 升到 0.1333 ms；CWBVH 扩栈及动态向量索引 1.176→1.366 ms | 禁止只以寄存器数、Pass 数或源字符数判断。WGSL select 不是惰性 if；昂贵分支须看生成代码与实测 |
| main-chain.md:62、:64：TAA pack4x8unorm +0.065–0.240 ms，512 MiB VT 池在 4 GB 换页；`view-geometry.md:36`–40 曾有失效峰值 248.7–824.4 ms | 上一稿 640 MiB 的 VT/材质/Impostor 合计绝不能解读为可预建 640 MiB VT 池。P99 和 Max 需要单独约束，不用平均帧隐藏 |

## 2. A / B 的帕累托账本与可达范围

### 2.1 两个算法目标，不是两个用户档位

| 维度 | A 严格参考优先 | B 视觉甜点优先（推荐） | B 明确承担的损失与拒绝条件 |
|---|---|---|---|
| 阴影 | 无证明的区域逐样本三角可见性，多样本处理动态半影 | 光空间可见度与 blocker 区间，接触证据，加少量不确定区精确解 | 极远小半影形状及半影内高阶遮挡近似；漏光、双影、细叶消失或移动留影不可接受 |
| 局部光 | 完整光源支持，直接或高质量分层抽样，逐样本可见 | 投影小且照度平滑的灯先积分进受遮挡低频基底，只追决定高光和遮挡的剩余灯 | 多个微弱软阴影细节减弱；不能改变光源能量、位置、开启时间或漏唯一灯 |
| 镜面 | 世界命中完整解码、VT、当前直接与二次遮挡 | 复用已证明等价属性和入射项；窄瓣、薄片、镜面中的运动发光体保留真实重照 | 宽瓣屏外微纹理、三跳方向细节可软化；镜球、平面镜、清漆灯带不得分块、断裂 |
| GI | 高方向覆盖，真实多弹和独立残差；未知要续算 | 缓存低频多跳，近场几何与事件当帧重求，低频残差可延后 | 微弱三次以上色溢方向性和瞬态收敛有损；不能把整屋明暗阶跃滞后或卡死 |
| 体积 | 高分辨率逐段源项，边界与局部灯显式可见性 | 解析均匀段 + scene-space 低频源场 + 真实阴影边界细化 | 高阶角向散射和远处极薄密度起伏可简化；不删光柱、彩色透射、门窗分区和近灯斑 |
| 玻璃 | 精确界面、吸收、真实命中与多界面光子 | 通过平行度/足迹准入的解析薄板，窄高亮焦散与曲面/TIR 独立分支 | 非焦点远景弱色散、宽焦散峰形允许误差；界面 ID、能量、遮挡不可伪造 |
| 后处理 | 同域完整光学输入及颜色历史 | 低频金字塔复用，静态数据按实际误差压缩，主色历史初始不减 | 仅允许不显著的泛光核形变化；不接受曝光闪烁、锐化过冲、HDR 能量吞没 |

A 仍是实时算法对照，不等于 Cycles；二者都用独立 T1 判断。B 核心是**画面空间误差受约束的有限阶模型**，不是声称所有近似无偏。若要调整正式 JOD/FLIP 门槛，必须给出同图盲测、差分 ROI、绝对分数、分项能量和回收时间，另行审批；本稿不自设降低后的 PASS。

### 2.2 先验模型为何不能当整机承诺（当前中庭已由 §3 否决）

为了避免用同一固定比例“打磨”出目标，按以下可重算办法建立**跨收据、条件式参考篮子**。假设相同 1080p 输出、1280×720 内部、混合建筑视点；基础几何接近 Bistro，照明有本地灯，至少出现一类高光反射。**不把不同 scope 的历史中位数和称为一帧中位数**。表是决定哪个实验值得做的成本尺度，不是概率预测或实际最小值。

此处只回放第一版先验；缺同版本双卡实测的部分，先用 κ=448/192=2.333 作 2060→1650 的一阶缩放，反向除 κ；额定 FP32 比 7.18/3.07=2.339，不能证明编译时间、CPU、带宽利用率、分支和所有 kernel 也按此缩放。下面至少有一半格子属于跨卡外推，精确小数仅为复算保留。

| 不重叠的工作类别 | A 2060 | A 1650 | B 2060 | B 1650 | 模型来源、为何可能错 |
|---|---:|---:|---:|---:|---|
| VG、HZB、Surface、bins、VT feedback | 1.658 | 3.870 | 1.658 | 3.870 | R 旧 Bistro 0.67 的 passes 中按 ViewGeometry/Hierarchical/VirtualTexture/NativeSurface/NativeExecution 前缀求和=3.8696；B 不预支新几何胜利 |
| TSR、Present、Bloom、曝光 | 0.878 | 2.048 | 0.878 | 2.048 | 同 R，NativeTaa/SurfacePresent/BloomPass/GpuRadiomet 合计=2.0481；旧无当前独立 RCAS 证据，新增差额另记。排除 LocalExposure，标准默认关闭 |
| 2B 环境合成、EnvResolve、单独透明 | 0.381 | 0.890 | 0.381 | 0.890 | 同 R，0.5755+0.1586+0.1556；现代复杂材质可能更贵 |
| GI + world + half + AO | 1.681 | 3.922 | 0.837 | 1.953 | A 取旧 1650 hall 四项；B 取 Bistro 低工作量 GI/half/ContactAO 1.9528 作要重新达到的目标，非已证新 GI 等价成本 |
| Sun 分类、命中、重建 | 0.620 | 1.447 | 0.620 | 1.447 | D main-chain:104；无证据时 B 不预扣；不含未列出的图集构建与大规模失效 |
| 动态多灯 | 1.850 | 4.317 | 1.168 | 2.724 | D :104 的 0.61+0.91+0.33；H 仅令 trace 实际时间剩 25%，其他保持，若成本不随射线线性下降此项即失效 |
| 反射 | 3.930 | 9.170 | 1.530 | 3.570 | A 取 README:105 最轻 roughness-ramp，B 取 main-chain:133 旧低扇出上端 1.53；不同负载，不是一次优化净省 2.4 ms，B 必须含全部校正和降噪实证 |
| **列出项合计** | **11.00** | **25.66** | **7.07** | **16.50** | 按未舍入值；基础几何和通用后处理没有重复扣减 |
| 玻璃/焦散增量 | 按活跃覆盖 | 按活跃覆盖 | 按活跃覆盖 | 按活跃覆盖 | D 中庭 2060S 0.67 曾为 2.34+0.91，同机同覆盖下 B 必须测；R 1650 原生光学靶 11.3386+1.8698+0.6492。不能跨场景直接相加 |
| Froxel/云 | 依姿态 | 依姿态 | 依姿态 | 依姿态 | 中庭默认无 Froxel；雨夜和雾靶必须增加 §5 实际结果，不能套同一固定值 |
| 其他 | +U₈ | +U₄ | +U₈′ | +U₄′ | 完整 VSM 页、光簇准备、今日 PSO 对应差额、查询更新、未列的 queue gaps 和跨域交互，须逐项替换，不能设成零 |

**用表的方法**：表中同一个模块 A/B 值用于排实验，不得对外声称净省 3.93/9.16 ms。U 包含漏列的正成本及模型误差，后者可能正负；今天的硬件极限不能由历史加和推出。若 B 三个高风险假设落空，应回到 A 对应列或实测替换。还要注意：若把 geometry、CPU FrameGraph/Execute、FrameGraph/Pass encode 与 GPU command 相加，会重复计 CPU 嵌套和 CPU/GPU 重叠，本表已排除这些 CPU 项。

#### 反过来解要求，不给虚假的许诺

以 B 的 2060 代理，几何、后处理、合成、GI 合计 3.7544，Sun/局部/反射合计 3.3175。令后三项相对 B 再乘 f，其他不动。两卡要求同时成立须满足下式：

~~~text
2060 : 3.7544 + 3.3175 f + U8 ≤ T8
1650 : 8.7602 + 7.7408 f + U4 ≤ T4
~~~

| f（含所有重建、列表和新增路由开销） | 两卡列出项 ms | 对目标意味着什么 |
|---:|---:|---|
| 1.50 | 8.73 / 20.37 | 代理失效、大面积材质复杂时很容易失去甜点位 |
| 1.00 | 7.07 / 16.50 | 将当前假说当作 6.5/14 的承诺没有依据 |
| 0.75 | 6.24 / 14.57 | 2060 仅余 0.26；1650 已越界，不含额外效果 |
| 0.50 | 5.41 / 12.63 | 才分别剩 1.09/1.37 ms 给未列工作；这要求三项在 B 基础上再减半 |

取 U=0 的乐观倒推：上沿 6.5/14 要 f≤0.828/0.677；下沿 4.5/10 要 f≤0.225/0.160。若在 1650 额外留 1 ms 给雾和 1 ms 给其他，14 ms 要 f≤0.419；10 ms 在该固定基底下已经容不下。**结论：普通、低光学覆盖视点可以尝试上沿；下沿不能立为全栈稳态承诺。** 150/70 FPS 还要求 CPU 和显示节拍分别不超过约 6.67/14.29 ms，稳定性看 P95/P99/Max，不以 1/P50 代替。

#### 不能把 Bistro、室内与压力帧混成一个平均场景

- **Bistro**：`examples/integrated/bistro-texture-compression/main.ts:1707` 日景 :1719/:1744 同时关 Froxel/SSR；夜景 :1798/:1828 有雾无 SSR；雨天 :1882/:1921 无雾有 SSR；雨夜 :1963/:1975/:2013/:2015 有雾、有 SSR、街灯且降水。以用户自然配置和功能强制交叉配置分列。旧日景 9.3771 不是今日雨夜 70 FPS 证据，不能归功于 B。
- **中庭**：`examples/modules/hello-standard/scene.ts:766`、:778–780 关闭云、局部雾灯、雾阴影和 Froxel；不要扣 346 的任何时间。以 D 的 27.76 为条件，五项全删余 13.73；另取 world 均值 0.34 与焦散 0.91 作敏感性分解，余 12.48。若 Sun trace、Refl trace、HitLight 各只剩 10%，玻璃剩 30%、probes 剩 45%、world 不变、焦散剩 35%、其余剩 55%，得到 **10.18 ms**，依然高于 6.5。即使各剩 5%/5%/5%/20%/40%/100%/20%/50% 也有 **8.60 ms**。这不是预测，说明“只砍射线”不够；须重测其余大头。若按统一 κ 投影分别约 23.75/20.06 ms，也不是 1650 收据。
- **重雾**：仅把 346 假设替换成 1 ms，冻结原生 1650 两帧其他工作，则 33.8516−9.4676+1=25.384，39.8317−18.1664+1=22.6653。不同中位数相减是敏感性，不是实际单帧差。再乘 4/9 也不合法：雾网格和大量输出域、场景域工作并不按内部像素缩放。
- **密林**：先验每个视点的可见 cluster、每页 caster、alpha 未决率、树冠射线路径长度和 VT 回读年龄。没有当前全量密林稳定收据，不编虚假的毫秒值。必须同时验高速转向、强风、日照变化和同帧新流入页。

### 2.3 双卡显存的可加预算（MiB；候选上限，不是占用实测）

两方案都以同一复杂场景包和上述输出为前提。A 为严格路径在同一设备包络内压缩可回收余量；B 不把省下的空间全部塞回缓存。**表为可借还的分类预留，不允许按表预分配**。数值为调度约束，不代表 Bistro 已经证明能装入。

| 唯一 backing 类别 | A 2060 | A 1650 | B 2060 | B 1650 | 计算或控制 |
|---|---:|---:|---:|---:|---|
| VG、目录、静态实例 | 1024 | 640 | 1024 | 640 | 主视与光路共享，不计两次。旧 Bistro geometryProducts 207.54 只作已知样本 |
| VT、材质、树冠 | 1536 | 640 | 1408 | 576 | 1650 初始 VT 热窗按已见 236.26 MiB 向上取 256 MiB 做试点，非固定上限，其余含材质、OMM 以外的植被产品，禁复活静态 512 MiB 池 |
| SceneQuery 增量、OMM | 896 | 448 | 640 | 320 | 依实际 cut 计；B 统一位置页，不常驻复制平滑属性 |
| GI、方向场、SDF | 768 | 448 | 640 | 384 | SDF 有真实消费者才持有；B 含低频方向证据 |
| 阴影和光源 | 384 | 224 | 448 | 256 | B 为光空间复用和动态边界多留 64/32；不是免费换 VSM |
| 屏幕持久产品 | 512 | 320 | 512 | 320 | 不预支颜色压缩；0.67× 基础 MRT、反射、时域三项约 79.37 MiB |
| 光学、环境、介质 | 384 | 160 | 320 | 160 | 仅三张 balanced fog 已 21.09 MiB；玻璃满屏 trace bucket 720p 42.19 MiB |
| Transient 独占峰值 | 512 | 256 | 512 | 256 | 帧重叠、scratch alias 与替换同时求峰值，不对每个逻辑资源满额相加 |
| 上传/替换/退休未计增量 | 384 | 192 | 384 | 256 | B 为 1650 的更频繁换入增加 64；尚未销毁的旧代继续计入 |
| **合计** | **6400** | **3328** | **5888** | **3168** | B 相对 A 留多 512/160 MiB 机动，不是已节省的物理显存 |

4 GiB 计划先低于 Governor 3.35 GiB 软水位，正式 10 分钟稳态仍≤3.5 GiB，峰值、驱动与 OS residency 另核；8 GiB 必须显式协商预算，不能沿用默认 4 GiB。表内每笔预留需由最大同时依赖页并集、最大不可切分批、临时 scratch 与在途 fence 证明。B 的可行性取决于实际工作集，不是把数字填进预算就能运行。

### 2.4 真正的硬件下限是什么

在每一段串联依赖上用 max(最少 DRAM/BW、最少 L2/BW₂、各算术管线工作/吞吐、纹理工作/吞吐) 求下界，按不可重叠依赖求关键路径。不要把逻辑读次数都当 DRAM，也不要将不相关的分位数相加。最小数学工作和当前算法额外工作分开建表。额定 448/192 GB/s 下，6.5/14 ms **最多**搬 2.912/2.688 GB；4.5/10 ms 最多 2.016/1.920 GB。用 406.11 和本轮 173.58，6.5/14 ms 则是 2.640/2.430 GB 的 STREAM 级容量，不是可用净带宽。相应额定纯 FP32 上限 46.7/43.0 GFLOP 和 32.3/30.7 GFLOP，不能声称同时饱和。

以 10 ms×18% 反推出来的 1.8 ms 不是任何新架构的地板。例：旧雾模型只设 589824 froxels×40 B、192 FLOP、6 texels（roofline-model.mjs:151、:1011）；实用网格、页分布和随机查询不一致。旧账中 η 超过 100% 的条目也说明口径需校正。**没有当前最少字节、指令与串联工作量，无法给出可信唯一极限。** 工程上以可重复的上下界和剩余缺口裁决，而不是把旧 η 线性提高若干倍。

## 3. 新实测裁决：中庭需要改变哪些工作，而非调几个常数

### 3.1 本轮现场证据 M（优先于 §2 的先验）

机器级锁串行，Chrome 160.0.8195.45、GTX 1650 Ti 4 GiB、驱动 581.42；源码 build 校验前后相同，sourceSha256 `4cb645ad1eb8b3a693160c6ef23f1aebfd6b68fca12af8c23f72531125516277`。仅点名 K-CAL0、CWBVH oracle、默认中庭和雾网格快检。没有在本机跑 2060S、Bistro 全量、密林浸泡、长视频、Cycles 或生产算法改动。不同试验的独立浏览器和临时文件不会替换现有基线。采样期间没有改频，记录 Boost 及 throttle，不能由此宣称无其他桌面负载。

| 实测 | 结果 | 限制 |
|---|---|---|
| K-CAL0 | Copy 134217728 B / 0.7941 ms = 169.01 GB/s；Triad 150994944 B / 0.8699 ms = **173.58 GB/s**；FP32 3.88 TFLOPS，XU 479.13 GOPS/s；三点 SM 1920/1935/1935 MHz、显存 6000 MHz，32 ns，工具 PASS | 比 75–85% 预估更好；单项微基准，不代表整图。oracle/k-cal0-stream-gpu.mjs:323 在全部 kernel 后分别复读同一对输出，checksum 不能独立证明前一核数值正确，勿升级为四核独立真值 |
| CWBVH 专项 | 多级 262144 条×8，4608 个独立三角，64 实例。同向阴影 **420.2**，最近命中纯追踪 **274.3/73.8**，加 sort/resolve **201.8/66.9** k 条/ms。相干 0.2191+0.9558+0.1236，非相干 0.2251+3.5532+0.1388，逐轮总 P50 为 1.2989/3.9174 ms | 读取 multiLevelThroughput 而非前面的 32768 条功能探针；不同分位数不强求逐项相加相等。外部采样见 1950 MHz 工作段，非逐 trial 校准，当前 1650 和旧 2060 不是同版本并排测量 |
| 1650/2060 吞吐比 | shadow 56.2%、相干总 73.2%、发散总 51.8%，并非统一 42.9%。1650 发散纯 trace 13.55 ns/条，含前后约 14.95；此前 SDF fine-only 18.21 | 不同工作集不能宣称三角普遍快于 SDF；足以否决“全部改 SDF 必省”。跨卡只对同类工作按实测单价比，不把整个 pass 当纯射线 |

**中庭采集纪律**：第一次等待 58 s 内没有满足组合谓词，未保留足以归因的细分状态，记为超时不计入成功统计，不断言编译耗了 58 s。第二次首个完整材质附近从 frame 22 开始请求 32 帧，起点 queued/active=21/6，终点 0/1；command 15.68–52.19 ms，未见世界反射 390/393，不能作稳态。第三次固定默认机位、默认雕塑动画、自动曝光、DPR 1，从 frame 380 到 475 之间采 48 帧，前后 322 完成、0 失败、0 活动、0 排队，bootstrap=false，12 帧 warmup；不将所有间隔帧冒充已采帧。SM 1920→1905、显存 6000，throttle 两端均 0x4，短样本不能认证长期频率。主机未报 console error。

**结果**：48/48 submitted+complete，command 均值 49.7171，P50 49.7340，P95 51.1805，Max 54.6793；production union 均值 49.1165，P50 49.2414。分位按排序后 floor(q·(n−1))。逐帧对 67 个出现过的 production scope 归组，未出现的周期工作按该帧零贡献，scope 和与 union 对齐。差额 0.6005 ms 不是 JS/Dawn 纯税，不能直接预算为可消除项。没有测 300 帧 P2；PSO 空闲不代表 1800 步 GI 稳定，与真实持续动态负载也不等价。

### 3.2 当前中庭的逐模块账：比拼接旧账更有决定性

下面第一列是实测均值。A 为“修复正确性、保留执行密度”的零阶起算，B 是每个大头的**条件敏感带**。两者还欠同一类正确性增量 Δ（修身份、恢复缺失光路、去除错误尾批，可能受算法不同而不等）与新结构净开销 C。绝不能将现状错误光路标作 A 已实现，也不能把 B 左端当保证。2060 列只给出若时间按 3/7 缩放的对照，实际可偏离；§3.1 已证明该缩放对真实查询不够准。

| 非重叠组（NativeScope ID） | M / A 起算 1650 | B 1650 进取–温和 | A 起算 2060 投影 | B 2060 同比例投影 | H：达到此数需要什么，不是实测节省 |
|---|---:|---:|---:|---:|---|
| 可见性、MRT 与 bins | 3.684 | 3.131–3.684 | 1.579 | 1.342–1.579 | 0–15% 来自静态实例/二级工作消除；245+248 均值合计 0.641，近端要求拿回 0.553，不能删 HZB 恢复正确性 |
| 方向 VSM、LocalVSM 建图 | 3.440 | 2.408–3.268 | 1.474 | 1.032–1.400 | 5–30% 降本需 343 raster 1.141、209 demand 0.799、202 bounds 0.373 的确实冗余；扩大缓存可能反而更贵 |
| Sun 362/378/379 | 12.793 | 2.614–6.006 | 5.483 | 1.120–2.574 | 保留 0.873 分类，9.173 trace 剩 10–35%，2.748 SIGMA 剩 30–70%；前提是两段都稀疏化 |
| 局部光 344/162/267 | 2.088 | 1.566–1.983 | 0.895 | 0.671–0.850 | 要省 5–25%，来自候选与可见性复用；没有证据说此处含 0.91 ms 的专属 MegaLights trace |
| GI、query 更新 241/372/326/243/322–324/357/101 | 6.434 | 3.759–5.442 | 2.757 | 1.611–2.333 | 241 的 4.958 省 20–50%，372 的 0.979 省 0–20%；世界更新保持原均值，不把 P50=0 当可回收 |
| VBAO、2B、环境 377/345/164 | 3.380 | 2.704–3.312 | 1.449 | 1.159–1.420 | 2–20% 假设需去重采样与解包，不能把 AO 再次内联 |
| Refl 184/185/388/390/392/393/394/396 | 8.764 | 3.158–6.415 | 3.756 | 1.354–2.749 | 393 降 40–80%，390 降 20–65%，392 降 10–50%，185+394 降 10–40%，其余不动；需把新增代理费用计回 |
| 玻璃、焦散与透明需求 386/387/384/385/286 | 5.630 | 2.508–4.519 | 2.413 | 1.075–1.937 | 386 降 20–55%，384 降 20–60%，仅在能证明解析板/窄域焦散占比时成立 |
| TAA/TSR 360/361/375/397/399 | 1.785 | 1.696–1.785 | 0.765 | 0.727–0.765 | 0–5% 为不压主色的实验上限；快照 399 只出现 8/48 帧 |
| RCAS、Present、Bloom、曝光 | 1.119 | 0.892–1.119 | 0.480 | 0.382–0.480 | 最进取 398 降 30%、167+169 降 40%；AE 不预扣；不允许同时重复申报融合和降低分辨率 |
| command − union | 0.601 | 0.601 | 0.257 | 0.257 | 不认领可回收收益，跨卡差额最不可信 |
| **合计（未舍入计算）** | **49.72 + ΔA** | **25.04–38.13 + ΔB + C** | **21.31 + ΔA₈** | **10.73–16.34 + ΔB₈ + C₈** | 下端要求所有进取假说同时成功；不是置信区间，可能负优化到区间外 |

A 的正确性增量没有同图反事实实测。以每新增 S/C/I 各 1k 条，微基准成本为 2060S 0.00134/0.00363/0.00775 ms，1650 0.00238/0.00496/0.01495 ms；还要加材质、着色、取页、发散与队列差额。实际每模块必须用 ΔT = 同帧全链下降 − 新增同域开销，不能直接相加局部速度比。硬件条件不一样的 2060 旧中庭 D=27.76 比 21.31 高 30%，进一步否决把比例投影当现场值。

**本轮最强反证**：逐帧减掉 378、390、393、386、241 五项，平均仍 **24.9822**；连整个 Sun、Refl、GI、Glass 四组全部减掉，平均仍 **16.0961**，最小 **15.3581**；再免费去掉所有后处理仍平均 **14.9768**。这是冻结其他工作量的 Amdahl 反证，非物理地板。14 ms 需要当前总成本减 71.8%，10 ms 需要减 79.9%。因此只做 RT 削减、用低质量雾、压缩 TSR 均不可能独立交付目标。新优先级是 **太阳+VSM、屏外重照、GI、玻璃，再到可见性/2B**。在默认中庭为 396 空批削峰最多只有其均值 0.1691 ms，不是 4 ms。

### 3.3 同一现场的显存与编译

末帧 memoryEvidence 逻辑总 481.707 MiB，峰值 483.839，非系统物理驻留。GPUTextureAllocator 87.882，VsmResources 69.156，NativeTaaRuntime 49.879，NativeSurface 41.418，GI/screen probes 29.103，SunShadowPass 27.193，GI/surface cache 25.829，ViewGeometryExecution 25.660，GI/world SDF 21.349，HybridReflectionsRuntime 15.428，LocalVSM 15.106，SolidGlassRefractionPass 12.251，GI/query candidate 4.093。**这个中庭不是因为逻辑资源堆满 4 GiB 才慢**；不能由此断言 OS 零换页，也不能套用到高密植被。

在第三次采集的 initializationEvidence 中，6 个并发 credits、322 个完成任务，`gpu/PipelineCompilationQueue.ts:19`、:151–164 只保留最后 256 个，duration 从 job 启动到 Promise 完成，可能含排队争用、JS 延迟、驱动工作，不等于 DXC 单线程 CPU。前面 66 个无法完整排名。页面时间轴：init 5.107→5.741 s，首 prepare 从 25.126 到 34.714 s（**9.588 s**），此前空窗 19.385 s 含 setup/烘焙，不是纯烘焙计时。首提交 34.972、首完整材质完成 35.316 s；最后记录的 legacy GI job 到 53.702 s。不是 Bistro Fresh Profile 的正式 PSO 窗，不能把 53.702 称为编译时间。

| 当前记录内主要 job | 持续秒 | 处置 |
|---|---:|---|
| Geometry/traverse_level1_bvh | 13.337 | `render/ViewGeometryExecution.ts:506`、:600、:3576；`shaders/view_geometry_selection.ts:512`、:583 有四步 BFS、子节点/extra-root 循环。先隔离单入口，查 subgroup、Core、shadow 与 recovery 生成差异和展开，不先增加 traversal 轮次 |
| GI/surface cache gi_sc_split_shade | 12.135 | GiSurfaceCache.ts:510 已去重；查 SHaRC 采样调用树，不再用缓存命中次数代替单核简化 |
| SolidGlassRefraction/1/1/0/1 与 /1/1/0/0 | 10.717 / 8.438 | 前者在准备窗前开始；后者 37.235 s 后出现；相同 Fog 代码树不同 SHaRC 资格。先消除重复介质调用点，查第二变体是否必要 |
| gi_surface_cache_update_trace | 10.681 | 43.021→53.702，首材质后。GiSurfaceCache.ts:383、:996、:1092 明确存在 legacy background，证明消费前不能列为必需，也不能把整个时长当首屏可省 |
| GI/screen probe world shade / world trace | 6.661 / 4.872 | 分别核对 CWBVH 与旧 fallback 消费链；后者不是 CWBVH trace，后者名称带 CWBVH-8 的同类编译仅约 0.665 s |
| HybridRefl/shadeCwbvhAirFogCache | 4.329 | 即使无 Froxel 仍有解析雾，不能直接删除 fog 光学段 |

**受测不是因果对照**。累计 compileMs≈215.0 s 是重叠 job 墙时。只在同样 6 槽、每项耗时不变的反事实下 215/6≈35.8 s 是全部任务耗时下界；实际只需首帧必需集合，且拆核和调度会改变服务时间。7 s 窗在 6 槽下只有 42 槽秒；4 s 是 24。13.337→7 至少需缩短 47.5% 才可能放进完全位于该窗内的关键 job；预热提前不等于把编译变快。先记录全部 job 的 enqueue/start/end/first-use，再裁定关键路径。

**现场收据索引**：原始快检存在本机 %TEMP%，非受管文件，临时目录可能被清理；本稿内嵌关键量与重现协议。文件名：`eengine-pareto-kcal-919ae005f1824553bda0dc905745e062.json`、`eengine-pareto-cwbvh-1797875666702.json`、`eengine-pareto-atrium-1797875887126.json`（启动混合）、`eengine-pareto-atrium-1797876019514.json`（排空后）、`eengine-pareto-fog-1797876312398.json`。合计约 0.51 MiB。长尾、同机重测、质量 A/B 都未完成。

## 4. 推荐的 B：按误差分配光输运，不按工作名次降级

### 4.1 直接光：先提高 VSM 证明能力，再减少追踪与重建

**不是从零接入 VSM + 接触阴影。** `render/lighting/SunShadowPass.ts:972` 非 point 默认走 SMRT；`shaders/lighting/sun_shadow_v2.ts:670`、:734、:808、:877 已有 PageHZB、空间空页、多块锥窗口与动体/透明保护，:1181 的 needs_cwbvh 已要求 contact_vis>0；:1225 按像素标记，:1252 分四路 tile，:1359 无需追踪的 lane 会早退。单独“让非边缘不打射线”是已有机制，不能重复记收益。问题是**无法证明的区域太大、稀疏 tile 的实做 lane 太少，还是实际 BVH 每条太贵**，尚需计数。

1. **在光空间复用证明**。每页维护深度区间、覆盖有效掩膜、静态/动态失效、透射/Alpha/WPO 位；共享相邻 8×8 block 的 blocker 区间，按 solar cone、投影足迹、深度偏置与方向滞回扩张。VSM 缓存方向与物理太阳差 0.002 rad，在 20 m 处约 4 cm；未覆盖这个误差的页只可作 proposal。相机背后的 caster 不能靠屏幕接触补回。
2. **三类输出**：ProvenLit/ProvenBlocked 直接写可见性，无噪区域旁路 SIGMA；SmoothPenumbra 依 blocker 距离与太阳盘卷积，软化阶次明确，不能拿一条二值深度当面积可见性；Unknown/Thin/Moving/Tinted 走准确的短阴影或 RGB 透射。深度接触仅作为已验证交点，不能把不确定的假遮挡与真实可见性做无条件 min，更不能再乘 AO。
3. **压缩的是未决像素，不只是 tile**。按未决掩码 popcount，稠密块保留当前 tile，稀疏块压到按光方向/区域排序的 index list。压缩需比省下的发散划算；64 lane 中仅 4 个活跃时，按 16 块拼满一个 WG 也可能破坏空间局部性。记录实际 warp 有效 lane、近远节点数与 Alpha 命中，不用 tile 数×64 代替真实射线数。
4. **可删**：已证静态全亮/全暗重复查询、稳定遮挡区域重复全屏降噪、不可见光对零贡献表面、跨模块对同一个点/方向/时间/介质的重复可见性。**不可删**：未覆盖/陈旧页、薄片、变化的 WPO、动态投影第一帧、彩色玻璃和多层遮挡。混合 tile 用扩张一圈的重建 mask，写完非活跃区的无噪结果；不能丢未决像素或使用陈旧历史。
5. **钱从哪里来**：本机 378=9.173，379=2.748，362=0.873。只省 50% trace 而保留分类、SIGMA，太阳仍约 8.21 ms。若目标 3 ms，在 SIGMA 缩到 30% 后，trace 加新增分类最多 1.303 ms，即当前 14.2%。即使全屏每内部像素打一条理想短 shadow，921600/420200≈2.19 ms；不能反过来用 9.17 ms 推出 385 万条实际射线。高占比动态 4 spp、透射、路径长度与低活跃率均可解释，需 K2。电梯式整页失效要随几何变化局部重建，不按任意帧预算把无效页当旧阴影。
6. **局部灯**：保留 VSM 对稳定高影响灯，屏幕 tile 的 global/local 候选先去重。无影宏灯直接算；低频填充用真实发光体与可见性矩；聚光、金属亮条、移动强光用方向分布与当前遮挡。超过 128 的候选分块归约，逐层保留非零 PDF；`shaders/lighting/megalights_v2.ts:1798`、:1828 的名次截断及 :2006、:2071、:2088 的 4096 权重帽不能保留为无补偿算法。弱光不能用未遮挡太阳预先判死，`refl_hit_light.ts:1410` 尤其如此。实际中庭 344=1.913、343=1.141，不能把通用 3.9 ms MegaLights 案例也加进来。

### 4.2 反射：把“几何命中”与“重新算全套命中光照”解耦

1. `w_route = 1−smoothstep(0.45×0.35²,0.35²,r²)`，0.25/0.30/0.32 对应 0.967/0.474/0.214；还要乘实际置信与强度。OD:2743–2787 的代表像素取基底和清漆有效瓣，默认 GI 8×8 oct 有效时至 0.62 仍主导，0.62–0.86 交 SH；OD:4128–4158 有效时用 half_gi.spec_sky，异常/冷态和各向异性另有环境路径。问题并非 0.35 以后没有镜面，而是**角域、空间与遮挡分辨率未随信号变化**。
2. 正视 GGX 投影 NDF 中位反射偏转约 2 atan(r²)，r=0.35、0.4、0.5 分别约 14°、18°、28°。8×8 半球平均单格等面积圆约 10° 半角；r=0.35 中位锥只有约 1.9 个格，窄条灯和屏外门框可整格错位。足迹随掠射、曲率、各向异性改变，阈值不宜平移到 0.55。新增 30% 追踪格点、65% miss，会多 44928 条最近命中，发散通用价约 **0.348/0.672 ms**，还未算属性、光影与降噪。
3. **B 的主要产品不是一张最终 RGB 贴图**。为可复用表面存切平面/深度区间、几何身份、平均 baseColor/F0、法线方差、发光、低频入射、取样到的主光可见性及 light epoch。按 cone footprint 查有界页；表面属性变更时复用失败，低频温和误差由邻域一致性控制。相机方向 PrevLit 只适合等价视角或视角无关分量。不能拿它直接反射镜中的镜或太阳高光。
4. **先分瓣再问成本**：木漆基底走宽瓣积分，清漆窄瓣单独保留细灯条；半光泽金属不能复用漫射出射，使用预过滤入射方向矩 + 材质 DFG 与面积灯解析高光；石材用法线方差控制真实 footprint 而非调粗糙度抹噪。优先提高方向场的深度/法线隔离，在门框、近场遮挡、粗糙交接和移动灯带区域进行少量当前帧校正。不能只按“金属或 r<0.15”决定查询。镜面例外仍走完整精确命中、VT 和必要直接光可见性。
5. **去扇出**：按命中页、三角与属性 footprint 合并等价属性请求；低频入射缓存与可见性只在当前版本、同空间与方向有效。复用入射不复用观察者 BRDF，遮挡变动优先重算。屏外方向窄、动态遮挡、清漆轮廓、强发光/玻璃、第二反射见另一镜时禁止近似成粗表面。若视觉允许，第三弹以后的宽瓣项归低频场；明确丢掉它的高阶角向细节，不假称等同 Cycles。
6. 对冻结代理 G 和方向积分 F，可用 `∫G + B(F−G)/(p q)`，q 是方向 PDF，p 为看到当前样本前分配的抽查概率，B 为包含事件。只有 G 的积分与方向值匹配且所有非零残差有支持才无偏；稀疏高亮的方差会随 1/p 上升。p=0 只能是证明等价或**明示有偏的宽瓣近似**，后者用独立盲抽残差与 T1 监管；不要每帧对未观测亮度自我强化。signed 残差不得直接塞无符号 RGB9E5。阈值按屏幕足迹与预曝光后局部可见误差实验标定，不靠固定提亮。
7. **估算**：M 393=4.440、390=1.990、392=0.573；185+394=1.186、396=0.169。每复用 10k 次 192 B hit 写读，少 3.84 MB 逻辑往返，STREAM 尺度仅 0.0095/0.0221 ms；若同时少 20k 条标准短 shadow，另有约 0.0267/0.0476 ms 的射线服务量。不能用这些小数承诺消掉 4.44 ms。先分开统计材质微批、DirectEval、DirectShadow、mirror、空调用和缓存填充。要把全组压进 3 ms，当前非 390/392/393 已约 1.76 ms，留给三个核心和新增成本只有 1.24 ms。保留全部镜面而预算不够时承认目标失败，不恢复队列尾批假光。

### 4.3 更便宜的场景表示及 Turing 限制

- **保留软 CWBVH-8，抽离 GI 所有权**。RC:5805 与 :5869 在 GI/独立 shadow owner 间切换，GiSceneLease.ts:51 performance/quality 为 64/128 MiB，:162 再限单绑定空间；GiSceneQuery.ts:605 可能不创建 inline 三角缓存。FP:2017 的屏外反射还依赖 GI ready。B 用统一 WorldQuerySnapshot，供太阳、局部灯、反射、GI、介质共享；不要求所有人用同一大型 kernel。
- GiSceneQuery.ts:435、:616 的真实三角缓存 **36+4+12=52 B/tri**，Core8 :1363 还可复制原索引/法线 16 B。热核不内联两套实时 VG 解码。先让 static position 与动态 TLAS 分段，单独 shadow 只取位置与必要的 OMM；属性按命中回查。100 万三角少维护 16 MB 双份数据可收回 15.26 MiB；少整表读写 32 MB 只是 0.079/0.184 ms 的 STREAM 量级，不是每帧固定省时。中庭实测 query candidate 仅 4.093 MiB，不能套百万三角的数。
- **候选微页**：每簇 64 tri、48 个可复用顶点时，u16×3 量化位置补齐 8 B/顶点、u8×3+flags 共 4 B/tri、32 B 解码头，则位置与索引为 (384+256+32)/64=10.5 B/tri。与 36 B 位置缓存相差 25.5 B，百万三角约 24.32 MiB；未含原编号、OMM、法线、BVH、页映射。每条独立测试反而可能读 3 个不同缓存行、1 个索引与头，**不能按 36/10.5 倍推速度**。仅当跨页共享顶点量化一致、薄片水密与热核实测过门才采纳；否则离线存紧凑页、构建时物化统一 36 B 热叶。冷页 continuation 按页处理，保留 bestT 与未遍历区间。
- Turing 假设 WG64，R 寄存器/线程按每 warp 256 向上取整；寄存器约束 `2×floor(65536/(2×ceil(32R/256)×256))` warps，截到 32。R=64/80/96/128 时上限 32/24/20/16。**但** `gi_cwbvh8.ts:898`、:903 的通用核 4 KiB 栈+2 KiB 上下文，在 32 KiB carve-out 时仅 5 组、10 warps；若仍受 LDS 限制，64→80 可能根本不改 occupancy。换 9728 B 则只剩 3 组 6 warps。其他 inline 入口需重算；RGA 不是 Turing 寄存器证明。一个 warp 每 lane 独立 10% 冷叶，则混合概率约 96.6%，首选分批而非 per-lane 巨型分支。

### 4.4 GI：先拆出有效工作，再谈少发光线

720p 网格 80×45、8 spp，正常 28,800 条屏幕起始射线，稳定 checker 为 14,400（`gi_screen_probe.ts:225`；`GiScreenProbes.ts:1442`、:1945）。即使 28,800 全变成同基准非相干最近命中，通用价约 0.223/0.430 ms；M 中 241 高达 4.958 ms。二者并非同核同分布，不能从差值直接命名瓶颈，但说明不能把 241 当全是 traversal。

- 分为 placement/trace/sort、world shade、oct temporal/spatial、SH 传播、edge 五类，诊断时用固定输入分组重放，计新增 pass 断点本身的开销。当前一个 scope 内 14–17 个 dispatch，有互斥路径，不能把所有源码行数当每帧工作。保留真正减少发散的 compact；gi.md:54–56 的旧 65280 条从 3.938→1.524 ms 是反对无条件合核的证据。
- `gi_screen_probe.ts:235` 的 1.1M 阈值使 720p edge 网格 230400，1080p 仅 129600；GiScreenProbes.ts:967 的输出历史为 80 B/格，17.58 vs 9.89 MiB。提议 320×180 基础格 + 仅在深度不连续/窄灯区覆盖的细格。若细格占原 25% 且独立存两层，合计 115200 格、8.79 MiB，省 8.79 MiB，另加页表、边界 halo 和重建。**只省 edge 的格点，不把整个 241 折半**。edge 核自身 LDS 11520 B（:4612），32 KiB 下两个 WG，避免叠加更多共享数组。
- 使用世界事件与输出误差记录 Age。平稳时低频多跳允许延后；门、灯、天气、动叶、热切、VT 换页、太阳变化本帧清旧权重，先算亮度主导的一跳与可见性，重建的高阶响应另报恢复时刻。只有可见集合实际稳定才有历史折扣。326 实测仅 19/48 出现，平均 0.326 ms，不能再承诺通过节流节省其活动帧全部。切勿把 GI 时间当作可随 r² 或分辨率同比缩放。

## 5. FogView：1 ms 需要换算法，不只是少打几条射线

### 5.1 新的单变量 ABBA（M）

本机与 §3 相同。range-weather-glass 固定 fog-crepuscular-indoor / froxel-shafts，暂停外部动画，每步 1/60 s，DPR1，1280×720→1920×1080，localLighting=true；启动后 frame 149 再开始，四腿都为 317 完成、0 失败、无排队。只改 scene.volumetrics.configureHeight 的 froxelQuality。每腿热身 10、采 16，逐步 GPU 完成后推进；时钟 1935/6000 MHz、32 ns、未量化，无报告错误。下表为每腿帧均值，工作集为 FogView 纹理，不含共享资源。

| 腿 | 网格 | 346 注入 | 347 积分 | 两项之和 | command | MiB |
|---|---|---:|---:|---:|---:|---:|
| A1 | 160×90×64 | 18.1555 | 0.1189 | 18.2744 | 30.0235 | 21.09375 |
| B1 | 128×72×64 | 11.3075 | 0.0887 | 11.3963 | 22.9693 | 13.50000 |
| B2 | 同 B1 | 11.2908 | 0.0878 | 11.3786 | 23.1494 | 13.50000 |
| A2 | 恢复 A1 | 18.3157 | 0.1194 | 18.4351 | 30.0432 | 21.09375 |

两腿均值：注入 18.2356→11.2992，积分 0.1192→0.0883，合计 **−6.9673 ms**，整帧 **30.0333→23.0594，−6.9740 ms**，少 **7.59375 MiB**。XY 采样各降 20%，Froxel 数降 36%，Inject 成本降 38.0%。证明工作规模重要，但未分离 SDF、散射、列表与哈希的独立占比；缩网格会改变光柱、门框和局部灯斑的带宽，未执行质量门，不批准据此降档。仅一个冻结视点，不能外推到动态云和中庭。

### 5.2 源码工作量与额外发现

`render/environment/FogView.ts:32` 规定 3 张 rgba16float；:765 非 Froxel 早退。:777–780 满足 14 个 storage 和资源条件后选 GI coupling，否则可能走 Core8 或 shared shadow。FP:1874–1902 先按资源能否提供 coupling 决定是否构造 Core8 callback，FogView 才按设备 limits 决定能否用 coupling；若资源有而 limits 不足，需查两路都未选的能力空洞，不能默认所有 Core8 都等价。:926 是 4³，:942 积分是 8²。

1. VF:862、:986–1010 已有 HZB brick 早退，但 :1012 的 skip_wg_probes=false。剩余 workgroup 的 0–23 lane 在 sky/ms/moon 条件成立时各打一条 20 m 环境射线，24–31 lane 最高各一次 6 步首灯 SDF。balanced 共 40×23×16=14720 组，最多 **353280** 条环境射线，不是 921600×24。第二档 32×18×16=9216 组、221184 条。上限比 0.626，观察注入比 0.620；这只是相关性，不能由 2 个点证明是 ray-bound。
2. VF:523 最多 14 步，达壁后 :503 最多 7+5 个位置，并可能加 4 次 SDF 求法线；:427 每次最多 3 个 LOD、:391 各最多 8 探。极端一次命中能触及 288 个 key 探位，通常有早退。不能拿最坏 288 次乘全帧当真实流量。:350 无有效距离返回 1000，:528 视为天空；:540 预算耗尽可按走过 65% 当天空，未知/域外应与证实逃逸分开。
3. 更细粒度的深度 early-out 在 :1104，真实系数计算和 total_weight 判断在 :1206–1232，均在粗探针之后。:1276 每个活跃 froxel 又循环 24 方向做 HG，上限约 2212 万次，并以有效墙面平均补剩余角域。:1455–1466 对当前候选向前扫描去重，最坏 n(n−1)/2，非首灯高贡献还走 :712 的 4 步遮挡。:707 的硬亮度阈值不提供视域误差界。
4. **测量陷阱**：`revert.m5-froxel-gi-off` 在 FogView.ts:669 只设 uniform bit；VF:1019、:1276 没按该位关闭 24 方向计算。不能用这个开关的 ABBA 表示“全部 GI 注入成本”。需单独重放冻结输入，删除调用树和依赖同时对照。
5. **解析雾也可能间接占用资源**：FP:1785 needWorldSdf 看 fog.enabled 而非 froxelEnabled，GiRenderer.ts:882、:973 可能要求 compose；不代表每帧都实际写页。FogView.ts:627 只在开启时 ensure，:717–719 只报 activeSet；:949 commit 不自动回收仍挂的 volumeSet，RC:7466–7469 整个 fog 关闭才 release。Froxel→解析高雾切换存在保留和重新启用旧历史风险。以实际 owner bytes、epoch 和照明消费者为准，不能看 fog.bytes=0 就过零税。

### 5.3 目标 B：分离系数、低频入射和高频可见性

**保留 347**。想让 balanced 的 346+347≤1.0，346 只有 0.8808 ms，需约 **20.7×**；若 shared shadow、空间索引和新增结构另花 0.2 ms，则注入只剩 0.681 ms。按该场景冻结其他成本，雾做成 1 ms 后 command 约 12.68 ms，离 14 ms 有空间，离 10 ms 还差约 2.68。不能据此说中庭也会达到相同值。

- F0 能力选择：无局部体积、无影、无空间变化主光源且可证明积分等价的均匀高度雾走解析段，保留 Lout=T·Lin+S 及真实环境；光深 0.024 的 1−T≈2.37%，亮背景、强前向光仍可能显著，不能按光深全关。保留彩色消光；仅在标量光学模型已验证时允许标量 T。
- F1 按 brick 的密度支撑、灯体相交、视深上界先标记空介质和完全遮挡；不能因系数小就删亮光源。复用当前场景空间照明单元的低阶入射和天空可见性，不再每帧每砖做可变长 24 条 SHaRC 搜索。以 20×12×8、32 B/节点双缓冲为例仅 0.117 MiB；若仍每节点 24 条，46080 条×18.21 ns 已 0.839 ms，还没 hash，故**不能只是把原算法搬到粗网格**。首选从已存在的有几何依赖的 GI/sky 源按 dirty cell 投影；提取、失效、错误边界需单独计时。
- F2 太阳盘与主局部光的高频可见性按真实深度分区，从 SHV/VSM/接收者区间复用，光柱、窗洞、近灯和分界两侧保留网格与不确定区短射线。合并每簇唯一灯-ID 列表，不让每 froxel 自己做二次去重。低频项用 HG 的低阶球谐系数 g^l；g=0.68 时 l=3 仍约 0.314，故太阳盘和强光源必须在低阶代理之外直接求，不能简单截 SH 后声称误差小。
- F3 统一有序 segment (T,S)，前后组合 (T₁T₂,S₁+T₁S₂)。任意光路只对共同空气段加一次 S，不复制入射；玻璃与表面共用同一介质产品，光路不同需单独段。闪电、灯灭、强遮挡更新在当前帧响应，冻结低频旧值不可遮盖变化。
- **1 ms 的失败预算**：先给 347 0.12、源场更新 0.15、系数/列表/直接注入 0.48、边界精修 0.25 ms；包含所有新增前置差额。0.25 ms 在旧 SDF 单价下仅约 13.7k 条、按本次发散通用查询约 16.7k 条，含重照更少。若基底连无边界都>0.75 ms，或高误差边界常超容量，1 ms 方案即失败，报告实际分布，不主动变糊。

## 6. 后处理、调度与编译：先消除不必做的工作

### 6.1 1080p 输出域的净账

FP:3994–4038 的亮度统计、LocalExposure、Bloom 读重建结果；:3856–3878 放大时 RCAS 在降水、景深、运动模糊之前。移动它会改变后续输入，不能只比最终锐度。以下读写为逻辑尺寸和 STREAM 等价量，不是 DRAM counter 或实测可省值。

| 候选 | 源码和算术 | 现场上限与选择 |
|---|---|---|
| AE 前移 | `render/temporal/GpuRadiometryPass.ts:90` id×2，:587 手动曝光直接退出。实际直方图 518400→230400 个样本，少 2.304 MB 逻辑读；STREAM 约 0.0057/0.0133 ms；reduce 仍需 1 dispatch | M 194=0.0875、195=0.0544。即便直方图完全按比例减也仅 0.0486 ms。**不前移到不含透明的域**。可从同域未锐化图共享亮度 tile，保留中心加权与高亮分位。不能以亮度均值代替分布 |
| LocalExposure 前移 | `render/post/LocalExposurePass.ts:27`、:405、:484–500 仅 splat 取 1/4 宽高，129600→57600，少 0.576 MB；64×36×32 网格清零和三向滤波不变 | `PostProcessSettings.ts:281` 和多个 Bistro mood 已关闭，当前中庭无该 scope，收益 **0**。启用时查 halo 与跨透明曝光，不建平行直方图 |
| Bloom 降低工作域 | `render/passes/BloomPass.ts:162–192` 首层 13 sample，:954、:1081、:1110、:1155 六层 down + 五层 up，起步已经半宽高。首层少 3.744M sample site 执行；两套 RGBA16F mip 逻辑 10.54→4.68 MiB，差 5.85 MiB，不保证峰值同减 | M 167+169=0.2714，线性缩放理想差 0.151 ms。优先从 **最终 HDR** 生成 640×360 低频种子并按输出空间匹配卷积，不直接改读 pre-TSR。保持细发光体能量、透明与抖动稳定；检查 :127 的 shoulder。先做差分，不能把 13 taps 都算作 DRAM |
| RCAS 合并 | `shaders/post/dual_gated_rcas.ts:124` 8×8 WG 共享 10×10 颜色，:146 另读中心，:162 读 convergence。`NativeTaaRuntime.ts:4776` 强度为 0 或回退仍可能执行全图 copy。少一个 rgba16f 图约 15.82 MiB，单次读写 33.18 MB 当量 **0.082/0.191 ms** | M 398=0.3942、190=0.3118。零强度改图别名；只有后续不依赖锐化、无 DoF/MB/降水错序且能遵守同一显示约定时试 Present 端等价滤波。fragment 失去 LDS 会多次读，不能认领 0.3942。**不把依赖新邻居的滤波塞进同一次 TSR dispatch**，跨工作组没有全局屏障 |
| TSR 历史压缩 | `NativeTaaRuntime.ts:3851` 两张 rgba16f 颜色=31.64 MiB；含 3950–3955 及快照共 M 49.879 MiB。若 8→4 B 可省 15.82 MiB，但历史 alpha 载锁，另加 R8×2 即只剩 11.87 MiB，且可能多一次纹理访问 | 初始保留主历史。先缩 debug/重生快照或经证明无效的分配；RGB9E5 共享指数影响高饱和与暗色，RG11B10 缺 alpha，不能靠 clamp 吞亮点。main-chain:62 已有负优化。gsr1-gate.mjs:145–157 的 tsr067Ms 不含 398，不可用 0.682 代表整个时域到显示 |

现场即使 **整个 post 组免费**也只省 1.119 ms。低风险优先次序：零强度/无消费者真旁路 → 同域共享统计 → 缩 Bloom → RCAS 有条件合并 → 最后才试压缩颜色历史。1× 与子原生保持两种 topology、同一 motion/jitter metadata；后者 :4573–4587 的速度与 meta 共 8 B/内部像素，720p 写读 14.75 MB，STREAM 约 0.036/0.085 ms，不能以多一次 pass 就说必慢。

### 6.2 单队列与分块

- **首要纠正**：720p 下 `SssrAbi.ts:509` 的 288000 容量，fast 需 15 块、普通 36 块；Hybrid+tail 就绪 HR:2764 仅 2 个完整宏块 + 1 尾批。每块 prepTex 1 次，4 个 micro-batch 各有 resolve、material、scatter，另有 trace、direct、shadow、可选 mirror、shade，单材质单 dispatch 情形约 17–18 次/块，因实际 material routes 变动。**不要用 36×18×22 μs**。M 396 仅 0.1691；393 有 4.44 但未拆，不能默认全是空 dispatch。
- 修 `sssr_intersect.ts:1376` 的普通 chunk64[31] 与 tail 参数冲突；独立 16 B args，并检查 22 bit trace index、与 HDR tile 相关的所有上限。HR:1640 pack 和 :2377 VT feedback 准入统一，不能 A 分支生产、B 分支消费。修复不算收益。清除 HR:1837 的 force_const 和 :2764 依名次换物理路径。没有合法的无限 MDI：先用结构上界确定批次数，GPU 压缩非空的同 layout 工作；完整身份写入分段页。不能让 CPU 同帧读 count，也不能跨 WG 自旋模拟全局同步。
- 较低风险的提速路径：若场景发布确认无纹理命中路径，不创建该执行链；分桶后用一次扁平 ID 队列处理等价材质与灯样本。把高频小批次的巨大 192 B 临时记录改为 16 B hit + 按需属性。20480 条完整写读从 7.5 MiB 降到 0.625 MiB，少 6.875 MiB、STREAM 0.018/0.042 ms；另计属性重取。大批量热命中可以保留 48 B 中间结果，不能为了消 dispatch 把所有循环拼起来。
- `GiScreenProbes.ts:1937` 的 241 用计数器分清真实工作。优先裁剪没有消费的 debug/环境反馈和已知恒等的阶段；placement、prefix、scatter、跨邻居读写不得越过依赖强融。保留半分 VBAO。若新增队列固定开销 q，节省的工作为每条 Δc，则需要活跃数 N>q/Δc。例如新增 0.05 ms、避免每条发散查询 14.95 ns，1650 至少需命中 3345 条且尚未计代理读取。
- 所有对照同时记录 production union、command、CPU finish/submit、available/issued、zero-WG 数、个别空批组时间、活跃 lane、WG 与 spill；不允许把空 WG 当命令免费，也不把 CPU 编码耗时叠加到同帧 GPU 忙时。

### 6.3 编译关键路径

本次只在内存用当前 TS 模板和 `validation/labs/pso-compile-attribution/analyze.mjs:94`、:114–175 的函数正文做静态调用树展开，去注释、按静态调用点计，未按循环次数乘。不等于 DXC 实际展开、ISA 或机器秒。

| 实际候选变体 | 去注释/静态展开字符 | 设计决定 |
|---|---:|---|
| 玻璃 withCwbvh+Fog+SHaRC / 无 Fog 诊断 | 105016/508145 vs 58247/167662 | 同一个可见段积分改共享调用点；解析雾、Froxel 的资源分开但不乘全套玻璃变体。不能把关闭雾约 67% 字符减少写成编译省 67% |
| GI screen world shade / surface split shade | 131575/450160、131306/377563 | 索引预解析、共享查找结果、保留单一调度位置；同一 hash helper 分别 560/390 个展开调用点；先验查编译再验带宽 |
| VF(false,true,true,true,false) / 去耦诊断 | 120803/140750 vs 102591/71382 | 将只读低频源迁到独立小生产者，给出新增 PSO 成本；不要编译所有 light×shadow×GI 组合 |
| 反射 trace hybrid / 动态透射 Sun trace | 53293/31412、42786/36048 | 内联树比 shade 小，运行却可极慢；编译成本和帧成本分别查 |

`docs/performance/pso.md:29` 历史展开规模与编译时间相关 0.98，:71–77 显示曾从 50→19 PSO，最大单核却 4.41→5.76 s，窗口 19.2→20.15。另一个 M1 记录 4 材质 PSO 1.359 s，`validation/labs/pso-compile-attribution/capture.mjs:213` 对 Bistro 加 gi=0，完全不能判当前全栈合格。

**正式方案**：

1. 记录从第一份当前场景必需模块创建到所有必需变体完成的 wall window；补收完整 DAG，不受 256 任务截断。对每个 PSO 记录 WGSL 字节 hash、入口、常量、layout、compiler version、首次实际消费与所属特性。按必需、已预测、应急 fallback 标记，不以首材质帧替代。
2. 根据几何深度与可能进入的页集合计划 L1/L2/deep。ViewGeometryExecution.ts:599–604 当前整包准备，:3576–3585 的第二次 L2 和 deep 有条件。**L2 首次调用并非这里无条件可删的空工作**；只在构建期证明不可达后同时删 prepare、requirePrepared 和 dispatch。L1 先用单入口、去不可达函数的同义源；若仍慢，拆首层与叶发射，1M 个 8 B 新中间项往返 16 MB，约 0.039/0.092 ms 当量，需以实测否决。
3. 只为当前资源布局准备必要 query 族；屏幕与世界 shade 的公共库按真正可达函数生成。对反射/玻璃/雾统一光学段 ABI，先试同核单调用点，仍超窗再拆活跃 tile 的 SegmentEval。每十万条 32 B 段写读 6.4 MB，约 0.016/0.037 ms 另加调度；禁止为全屏分配这些记录。
4. 立即前置公共、已确定需要的工作与资产并行，保留每设备 credits；分离首个完整画面、所有后台排空与真实 ready。不能跨适配器分发驱动二进制、不能假设浏览器 pipeline cache 可持久命中。离线生成确定的可达模块清单、分辨率无关 shader 及其 layout；只由真实差异增加入口。把实例、材质、灯数量和无关天气特性变为数据，不把每个布尔值转为新 override 组合。
5. 标准中庭烘焙需独立验：同输入同贴图 hash 的预烘焙版本替代 setup 内 baker，单测下载/解码、上传、首图。当前 init 后至 prepare 有 19.385 s 空窗，**这只是可解释范围，不是承诺节约 19 秒**。通过四核耗时之和不能证明 4/7 s；需要两卡 Fresh Profile 关键集合实测。

## 7. 选定架构的工程合同

### 7.1 一个世界、一份光源、按物理频率拆信号

~~~text
Cooked manifests + BC/geometry/optics micro-pages
 → ResidencyGovernor → immutable FrameSnapshot / typed query leases
 → ViewVisibility & coverage → Native MRT / exact sparse closures
 → VSM certainty + LightGrid + GI directional basis + MediumSource
 → uncertain query waves → material/visibility resolution → signed residuals
 → signal-specific reconstruction → physical composite → display/Present
 → submit once → async evidence and fence retirement
~~~

这只是逻辑依赖。opaque screen-hit 可以使用验证通过的前帧入射，不能在同一帧读还未写出的自己。云、VSM、透明、光学路径依赖都要在 FrameGraph 声明；按 effect 管理历史，但用同一事件序列。

| 合同/产品 | 最小 ABI 与生命周期 |
|---|---|
| FrameSnapshot | frameSerial、world/view、camera/jitter、internal/output、exposure、geometry/transform/material/light/medium/visibility epoch；整批不可变，跨视图的尾 fence 决定释放 |
| PageLease | product、page、version、mapping、bytes、useMask、readiness、lastUseSerial；新代依赖齐备后发布，旧代保留至 fence；缓存只提供性能，不定义几何是否存在 |
| QueryBatch | header 含 epoch、kind、base/count/cap、continuationBase 和间接 args 独立域；Ray 为两组 vec4f=32 B，紧凑入口可由屏幕重建；分区 pageId 在 batch 内继承 |
| Hit | vec4u={ordinal32, primitive32, packedUV, bitcast(t)} 16 B；result 另含 requestId、status/mask、material、epoch 索引 16 B。跨帧映射稳定实体 ID。命中玻璃时 sidecar 保存界面栈、方向、RGB throughput；高 UV 梯度另有精确属性 |
| Closure/Light | 几何/着色法线、粗糙度 α 与感知 r 明示、各瓣、UV/LOD 足迹，光源 Φ→L=Φ/(π·sides·area)，双面与 cutoff、可见性域、采样测度、PDF、发光几何去重；主像、镜像、雾、玻璃共源 |
| MediumCell / Signal | 低频段传输与方向矩、局部光可见性和误差标识；线性入射、signed residual、有效采样数、物体/光学运动、lastValidTime、失效原因、相机前曝光。物理域与显示域分别可抓 |
| Evidence | 请求、命中、未决、继续、材质求值、真实 shadow、active lane、bytes、时间戳、内容 hash、首消费、设备 ID。producer/consumer 和 ID 成对核验 |

每个 request 终态互斥：Hit / ProvenEscape / Blocked / OutsideDomain / MissingPage / TraceBudget / PendingMaterial。每波 received = resolved + continued + explicitUnresolved。新暴露和强事件在当前帧优先；预算不足时执行预编码有界续算波或可验证的物理代理，不允许降级成常量、旧版照明或天空。目标视点未解决且代理误差无界即失败；队列位置不改变积分。跨同帧 uniform 用对齐动态 slice；没有 CPU 回读控制同帧工作，没有跨 WG 忙等。

### 7.2 双卡同跑与采样缩放

- 固定 1920×1080 物理输出，分别验证 1× 和 0.67×。CSS 与 DPR 分开，默认 CSS 1080p、DPR2 时内部分辨率按 RC:3409 对齐为 2576×1440，不再是 720p。两卡相同交付模式，4K 作为独立场景合同，不能悄悄降低 DPR 后标原生。按上一稿公式，DPR2 的 0.67× 基础 MRT+反射+TSR 约 312.18 MiB，对比当前 79.37；4K 原生约 471.17 MiB。
- 先统一单一物理输出合同，移除 `RendererConfig.ts:66` preset 对几何误差的隐式修改与 RC:4810 overflow 自动放宽 SSE 的获益口径。每个可见 cut 和遮挡 cut 都有屏幕贡献误差证据。4 GiB 先压并行常驻页、后台预取和 decoded cache，按未归还 fence 的峰值准入，不缩灯光/物体/天气集合。切换 64→32 MiB atlas 要容纳过渡 96 MiB；多个 residency 从同一剩余退休预算扣减。
- 2.07M 树共享 species BLAS，空间分区与稳定全局映射；GiSceneQuery.ts:430 的 65536 上限若全量同域至少 32 区。全展开 304 B/实例的源/变换副本接近 600 MiB，不可每帧全场复制。应从可见、可投影遮挡、反射与风场扫掠的并集取得局部映射，跨区保留 t 和介质状态。离线树冠产出角向覆盖、平均透射、法线方差、OMM、各级 BC mip 以及三角身份对应。新品种与 200 m 跨 LOD 周期按透射、阴影面积、动态闪烁验收，而非只看正视剪影。
- 初始实验对两卡回放**相同射线和样本**。在相同物理材质和动画时刻下，分别用当前单价决定批宽、驻留、冷热页和重算数；高端优先填充剩余独立样本，不造两套方程。按输出误差 E 与边际成本 c 分配优先级，不用“画面亮时多给光”自反馈。动态保底为当前方向与遮挡首样本，低频历史只在有效时使用；新暴露、灯灭、WPO、流送、介质要单验。若旧值不可信且预算不足，必须记本帧成本上升或残差变大，不能声称既节省又零噪零滞后。
- 光学混合区域按高频残差单独复用，不能把漫反射运动和镜像运动简单平均。只在二者落在同一滤波足迹或单瓣压倒性主导时合并；非线性 knee 和单侧火花帽不能决定长期能源。TAA:1565 在 guard 完全命中且 sample_w=1 时 α≤0.004，持续命中半衰期至少约 173 帧。灯阶跃必须旁路旧历史，不能靠静态超长锁拿分。
- 零税以最后一个消费者退出且 fence 完成后为准。使用页依赖和预取速度证明目标场景可容纳。真值参考预热不能比另一卡更久；不足时缩短当前不可分的原子批、加密打包或调整加载依赖。若同一场景仍失败，记作产品阻断；不承诺对无限工作集/任意未预告冷网络瞬移零卡顿，也不允许对本项目验收场景采用拒跑方案。

## 8. 先验验证：七个决策实验

以下为**后续最短否决路径**，不是宣布这些候选已经通过。K1 和 K5 有本次实测前半段；其余需独立 Lab 或新计数器。新探针优先用现成 counts 的帧尾快照及 async ring；必要统计在单独诊断重放做 WG 归约，严禁给全部 timed shader 加逐射线全局原子。每个实验单独上电、GPU 独占、预热后短采；新 shader 首次编译与运行分开。不执行长时间自适应扫参。

**统一测量协议**：同一 shader/asset/scene hash、固定模拟帧、同一随机样本和曝光、冻结相机或相同运动重放。确定性控制量用相同输入；随机近似用独立 holdout 和多次配对。先做 A/A 噪声对照；A1/B1/B2/A2 每腿 10–12 帧 warm、16–32 timed，GPU counter 与干净时序分开。采用逐帧差、区块 bootstrap 和最坏 ROI；收益的置信下界须大于 A/A 波动，按当前工具正负号明确记 new−old。短样本只淘汰方案，无法给足置信就标未判定，绝不当作 P99 认证。每项即时运行目标 10–110 s，首次准备若超时记成本，提前停止，不重复撞结果。

| ID | 单变量与构造 | 必须记录 | 第一轮直接否决条件 |
|---|---|---|---|
| K1 现场/校准 | 先复测同机微基准；独立中庭采集需管线排空、frame≥360，分开记录第一次有材质与全光学；固定观测帧再复验一组 | SM/显存、命令、union、67 作用域覆盖、触发帧、完整 PSO firstUse | 用动静混合小时段、缺 390/393、未就绪当稳态均 INVALID。本机现状 22–25 ms 已被否决。两卡不可只按 κ 结案 |
| K2 Sun 剩余工作 | 同一帧冻结深度、页、TLAS；A 当前，B 只改已证明可见性分类；通过后另测稀疏 SIGMA，不能同时改 | active tiles、未决像素、有效 lane、shadow 调用含 4 spp、节点/叶/OMM、362+378+379 与 VSM 全链、移动栏杆和透射边界 | 任何 false-lit/false-dark 证据即否决。若 B 的 378 仍>3.21 ms（M×35%）或其成本转移到页构建，否决 §3 温和 trace 预算。若全太阳目标 3 ms，379=0.824 条件下 378+新增≤1.303 |
| K3 镜像与空批 | 相同 ray dump，先只开命中属性复用，另起一组只改变空批个数 0/4/20，同实际 bind transitions；补边界计数 253952/253953、实例 2047/2048 | 请求闭合、实际材质次数、VT 真读、遮挡射线、390/393/392/396、C0 micro 空数、颜色与命中 ID 逐项 | 错身份、无关射线改变目标、灯带断裂任一否决；393 为 4.44，温和假设需少 1.776 ms，代理成本全计。若 20 空批实测不复现 0.4408 不沿用该斜率 |
| K4 GI/粗糙过渡 | 固定局部灯和屏外窄窗，r=0.22/0.30/0.35/0.40/0.50/0.62，单独替换方向复用；另一轮只换 edge 网格。静止→0.25 px/f→快速遮挡 | 241 五段、372、probe valid fraction、近场视差、分瓣 specInd、ROI 时间曲线、低频残差 | 交接出现跳阶、混入另一表面、灯灭不响应直接否决；若四分之一细化示例需>50% 细区或出现接缝，重算预算。241 降幅不足 20% 则去掉表中该项温和收益 |
| K5 雾 | 已完成仅改网格；下一步保持 balanced，不改密度/灯/散射系数，预录同帧正确照明输入，单替换 24 方向搜索为读回预计算源，测“照明查询免费”的上限；再单独计真实 producer | 346、347、SHV、SDF compose、源场 producer、active brick、SDF steps、hash offsets/ready、候选 n 和重复检查、门窗光柱边带 | 已否决仅缩格至 1 ms。正确预录源回放若基底>0.75 ms，现行 1 ms 分配不成立；真实更新+边界+积分>1 ms 或漏光，否决该候选。预录源仅用于上界，不可作为生产路径 |
| K6 后处理 | 相同 HDR 录像，分别替换同域 Bloom 初层或独立 RCAS，固定后级；用单像素 LED、透明发光牌和慢推镜 | 167/169、194/195、398/190、TSR 核、active bytes 与 transient peak、绝对能量、曝光序列和闪烁 | 亮度泵动、火花峰被吞或边缘过冲即拒；若 Bloom 净省<0.05 ms 且无可用峰值释放，降优先级；若 RCAS 只将时间转给 Present、保留 copy 或影响后级而无净胜则退回 |
| K7 PSO/驻留 | 同一必需集合分别测 L1 几何单入口和玻璃介质单调用点，每次仅一个变化；另以生产页清单 CPU 重放峰值及一次 GPU 跨池换代 | 所有 job 的排队/启动/完成/首次使用，源码 hash、工作集、调用点、首完整帧、温态新增字节，跨代 reserve/live/retired | 仅移到后台、不降完整窗口、关键孤立 job 超窗、spill、换代超额、身份缺失、颜色变化均不通过；短测不能替代双卡 10 分钟与真正冷启 |

### 8.1 复现说明和证据自检

以下仅为将来授权后的单项命令和接口，不能一键并行；先确认 nvidia-smi、平台全局 GPU 锁与当前构建 identity，禁止改频。K-CAL0 内部自取全局锁，其他 oracle 与 session 必须从工具层先 acquireGpuLock 并在 finally 中 close/release。所有输出写独立临时名，不覆盖项目正式校准。

~~~powershell
nvidia-smi --query-gpu=name,pstate,clocks.current.graphics,clocks.current.memory,utilization.gpu,memory.used --format=csv
node --input-type=module -e "import {verifyTestBuild} from './tools/test-build.mjs';console.log((await verifyTestBuild()).sourceSha256)"
$dest = Join-Path $env:TEMP ('eengine-pareto-kcal-' + [guid]::NewGuid().ToString('N') + '.json')
node tools/diagnostics/k-cal0.mjs --gpu gtx-1650-ti --out $dest
~~~

多级查询入口：外层持锁时单独执行 `node tools/gpu-oracle.mjs card-h-m5-cwbvh8-vbao --json --timeout 90000`；只读 `summary.multiLevelThroughput`，并记录 buildIdentity、时钟和失败条件。不要以小样本功能探针替代多层相交。

现场捕获使用 `tools/diagnostics/browser/session.mjs:15` 的 openSession({viewport:[1920,1080]}) 与 `tools/ecp/gpu-lock.mjs` 的 acquireGpuLock。中庭 URL 为 /modules/hello-standard/index.html?ecp=1，保留默认动画。在页面等待 bridge.scene、renderer.frame_count≥360、!sceneUsesBootstrapShading(scene)、pipelinePreparationEvidence 中 active=queued=failed=0。前后记录 resolutionEvidence、initializationEvidence 和时钟，随后 session.ecp('perf','capture',{frames:48,warmup:12,includeDocument:true,timeoutMs:18000})。从 frameSamples.commandMs 和 productionUnionMs 取样，独立遍历 document.frames 的已提交完成帧；catalog 只取 role=production、domain=gpu、timing.status=available，按同帧 scopeId 求和，同步保留 absent 和 unavailable 原因。仓库定义见 AgentBridge.ts:2627–2645。实测临时汇总未存全部 unavailable 标志，最终工具应保留，故本轮不是发布凭据。

雾用同一 session 打开 /modules/range-weather-glass/index.html?ecp=1&view=fog-crepuscular-indoor&preset=froxel-shafts&renderScale=0.67&paused=1。在 ready 后 weatherGlassLab.frames(1,1/60)，每次 await renderer.device.queue.onSubmittedWorkDone() 推进，至少 122 帧至 compiled。四腿依次 balanced/performance/performance/balanced，改 scene.volumetrics.configureHeight({froxelQuality})。每腿先异步启动 bridge.invoke('perf','capture',{frames:16,warmup:10,includeDocument:true,timeoutMs:15000})，并行的是宿主等待而非第二个 GPU 任务；当前页面逐帧推进至返回，最多 70 步。确认 preset、view、灯光、尺寸、计数、0 GPU errors 和 346/347 各 16 个有效样本。该模式不测实时输入延迟。

**分组复算**：§3 表 geom=364,247,245,363,248,186,193,376,122,251,252；vsm=343,209,202,206,199,198,342,210,200,205,128,300,127,201；post=398,190,167,169,194,195；其余见表。此列表仅对这一份收据；新分支有新 ID 不得漏。检查各组覆盖互斥、sum≈union，不可把未出现在 Top N 的条目当免费。

## 9. 最小风险落地顺序

| 阶段 | 交付，必须一起迁移的消费者 | 通过后才能做什么 |
|---|---|---|
| R0 诊断 | 扩充 256-job 历史为采集期全纪录；带实际 active 分支、硬件 counters 和首消费；T1 必须同域、同帧、同曝光、同模拟时间。K1、K5 现场对照固化 | 有证据后才允许将 H 改成实测净胜 |
| R1 确定性错误 | Core8、玻璃身份和三处假光、反射 args、Slab 与 mixed 溢出、Alpha/OMM、灯 PDF、VT feedback readiness；移除把无关 temporal 系在同一 revert bit 的诊断 | 建立可信 A。正确性 ADD 单列，不能以缺失的光路作 B 基线 |
| R2 查询、资产和内存 | 统一场景查询、动态覆盖、产品页、热工作集、统一预留、分区、无隐藏 submit，迁移所有消费者。PSO 关键入口拆解从此开始 | 同一世界 GI 开关不改变其他命中；冷页、热页与容量边界一致 |
| R3 Sun/VSM 与局部灯 | 优先 K2；先定位真实光线数、稀疏率与 traversal，再做保守证明、动态短追与稀疏重建；K3 排除纯命令税 | 直接光及一次命中一致，才将其用于 GI 和反射 |
| R4 GI 与镜像 | 方向代理、hit 属性分桶、同义共享、及时残差、独立高光，删队列位置尾批；K3/K4 | 镜面/清漆/木地板与动态灯过渡无明显瑕疵，两卡有净胜 |
| R5 玻璃与介质 | 真实界面、正确的解析薄板、源场与边界、同段散射；K5 不依赖中庭帧时收益 | 强光、门窗、黑箱、密林透射、光柱与移动折射单验 |
| R6 Temporal/PSO/提交 | K6/K7；剔除实际无消费者的图节点与后台编译，保护真实必要的 separate、history 与 capture；双卡启动与资产收敛 | 以完整画面与全帧净胜判定，不接受把欠账移出窗口 |
| R7 既有 M7 | pg-lighting-parity 六机位、全栈靶、标准中庭、Bistro 四个天气组合、Sponza、2.07M 密林和 Storm，同场景双卡、同配置事件对照 | 通过才可将推荐候选定为生产唯一模式 |

**每步的共同红线**：同一变量开关验证、无静默溢出、无 NaN/Inf、无黑场自亮、无身份别名和可见时域缺陷；只在各自能力可改变的物理量上判因。先输出 T0/T3、每瓣能量与运动 ROI，再做独立 8-seed T1_JUDGE 线性合成与最终显示。T2 零摊销用于归因，不代替 Cycles。保留现行 JOD≥9.50、FLIP 均值与中位数≤0.05、<0.1 占比≥90%、14 项现象逐项、白炉 1±3% 零系统增益及五项分账闭合≤0.1%。执行方做 1:1 与 4× 审图，单个坏镜头不得平均掉。实际计划若要接受未达旧绝对门的边际差，需另列受影响现象、实图与净收益并经决策，绝不改分母或把 T2 当 T1。

性能按 `docs/modules/M7-full-stack-dual-gpu.md:34`–38、:54–56 及更严格的同场景双卡要求：稳态逐项与整帧真实地板，G-SR1 差≤0.15 且净省≥30%，P2 至少 300 连续运动帧，P99/P50≤1.50/1.65、Max/P50≤2.00/2.20，零历史风暴；Bistro 全特性 Fresh Profile 4/7 s；10 分钟 4 GiB 稳态≤3.5 GiB，无换页、泄漏与无归属资源，关闭态严格 0 额外 Pass/Byte。两卡不同工作集可接受，删场景、暗改输出或延长模拟历史不可接受。缺硬件或参考为未验证。

**现在的决策**：选 B 的架构方向，否决“按当前架子小修即可 4.5/10 ms”的排期假设。现场最大收益不是幻想一次融合消失几十毫秒，而是明确哪些查询根本不必发、哪些源项可以复用，以及在何种条件下必须回到准确解。先做 K2、K3 与离线可重复 K5 的源场下界，用结果决定是否继续投入，不能把候选模型写成已达到的产品速度。
