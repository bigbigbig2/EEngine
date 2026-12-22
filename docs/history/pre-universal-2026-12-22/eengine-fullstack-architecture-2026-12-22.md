---
id: design/eengine-fullstack-architecture-2026-12-22
state: history
verifies:
  files:
    - engine/src/render/gi/GiSceneQuery.ts
    - engine/src/render/gi/GiSceneLease.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/shaders/lighting/solid_glass_refraction.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/gpu/SparseTileClosurePoolAbi.ts
    - engine/src/gpu/GpuVramGovernor.ts
    - engine/tests/oracle/card-h-m5-cwbvh8-vbao-gpu.mjs
    - tools/diagnostics/compare-renderers.mjs
    - validation/labs/pso-compile-attribution/analyze.mjs
---

> 冻结原件：不作为设计、开工顺序、阈值或通过依据。回到 docs/MASTER.md；不得执行本页旧指令。

# EEngine 全栈终版架构与重构设计：同一物理场景、两种驻留计划

2026-12-22 · 源码基准 master @ 06c355553 · 第二轮复核 · **设计决策稿，未实施、未验收**

本稿是跨模块设计，不另开施工线，不改变现有模块状态和验收门槛。以当前生产代码和直接消费者为准。
文中路径从仓库根起；同一段中只列文件名时沿用该段已给出的目录。数字区分 **源码事实**、**CPU 静态推算**、
**有条件的校准外推** 和 **待验证设计预算**。没有启动浏览器、GPU 工作负载、Blender 或测试套件。
没有用其他工作树的运行结果推断当前画质、寄存器、驻留或驱动耗时。

## 0. 决策摘要

**保留 GPU 可见性、Native Material、分块虚拟资产、CWBVH-8、FrameGraph、每批提交与 fence。重写决定工作如何分配、样本是否有效以及谁负责物理结果的契约。**

最重要的约束是：同一场景、时间、视点和随机样本，不得因为队列名次、另一种特性是否开启、页是否热门、后台编译是否完成，就得到另一种 BSDF、灯光集合、物体身份或透射定律。
两卡可以用不同缓存、执行批次和等价数值实现；目标场景必须两卡跑通，内存不足是引擎交付失败，不是缩小验收集的许可。

| 第二轮疑点 | 裁定 | 直接决策 |
|---|---|---|
| Core8 同帧覆写 | 默认单世界、同发布代、无回退开关时三方输入等价；非默认 smoothNormals 有实际别名风险，未证实默认偏移错乱 | 拆静动态段，配置按不可变快照绑定，禁止可变共享 uniform |
| 玻璃假光 | 属实，不仅两处，是三处；另有身份截断、Alpha 跳过与失败伪命中 | 先修不可逆的信息损失和黑场，保留真实光学求交 |
| 粗糙反射 | 有效上限 0.35，约 0.235 已开始交接；所指 4180 分支不是默认 | 分层 GGX 控制变量与残差采样，禁止全域粗暴加射线 |
| 吞吐与解码 | 数字来自专用小工作集查询基准，不是 K-CAL0，不是整帧上限 | 构建期统一薄三角页，按页调度；热核不内联两套完整解码 |
| PSO | 变体去重必要但不足，静态展开最重的并非基础遍历核 | 先消除重复调用树，再有条件拆核；完整关键路径计时 |
| 灯光、提交、抓帧、资产 | 既有保护，也有真实缺口；不是全部漏灯或每帧多提交 | 一个灯源表、一个帧事务、带域抓帧、资产编译证据闭环 |
| 4 GiB | 不能以拒跑、自动降低 SSE 精度或隐藏收敛换通过 | 固定验收输出，场景编译证明可容纳，流式分批、热点换入和瞬态准入 |

**首先执行 R0 证据契约和 R1 确定性缺陷，不先扩 0.35、调 TSR 或重写整个渲染器。** 下文 R0–R7 是实施顺序，不是第二套模块编号。

## 1. 六组线索的源码裁决

### 1.1 Core8：分清 CPU 队列写和 GPU 命令流写

入口：`engine/src/render/program/FrameProgramLowering.ts:1125` 选 GI query，否则选 shadowAccel；同处把当前 publication 的 optics、OMM fallback 和实例映射同步给 owner。
`engine/src/render/pipeline/RendererCore.ts:5800` 在 GI 被消费时退休 shadowAccel，正常路径不是两个 owner 同时提供互相矛盾的表。
`engine/src/render/gi/GiRenderer.ts:1358` 和 `engine/src/render/lighting/ShadowAccelerationOwner.ts:236` 均写入所选 query。

| 实际消费者 | 同步位置（FrameProgramLowering.ts） | 解析后的覆盖参数 |
|---|---|---|
| Fog 的 Core8 回调 | 1892、1893、1898；仅缺 GI coupling 时构造回调，非每帧必执行 | 显式 publication optics；OMM 来自 query；smooth 默认 true |
| 焦散 | 2863、2874、2908；RefractiveCausticsPass.ts:717 | 仅显式 smoothNormals=true；optics、OMM 均继承 query |
| 玻璃 trace 与 shade | 3356、3418、3426；SolidGlassRefractionPass.ts:774、869 | 同一份 publication optics；继承 OMM；smoothNormals=!revert；两个阶段使用同一 shadowOpts |

`engine/src/render/gi/GiSceneQuery.ts:1252` 的解析顺序是 override → 当前 query → empty。显式传 undefined 不会清掉当前表。
:1346 仅在重分配、重建、dirty、optics/OMM 引用或 smooth 改变时复制；:1390–1395 记住上次输入。
:1432 的 shade 会再调用 shadow helper，但相同 command、同快照的正常第二次调用并不再次搬运整表。

**推翻“默认三次调用必然三次覆盖”。** 相同 publication、同一 geometry generation、无诊断回退时，未发现三方天然不同的 optics/OMM。也不能仅凭默认一致就宣称任意调用都安全：

1. :1357–1365 的 copyBufferToBuffer 在 encoder 中，随 dispatch 有序执行；:1389 的 queue.writeBuffer 是队列操作。多个写在尚未 submit 的同一 command buffer 之前，早期 dispatch 也会看到最后写入的 config。bind group 并不复制 buffer 内容。
2. 激活 `revert.m5-glass-refraction` 时，若焦散和玻璃同一 query 同一提交，smooth 从 true 变 false。:1383 写入的 counts.w 从 primitive 数变成 0。此前焦散 :537 的 rfr_decode_compact_hit 经 `engine/src/shaders/gi/gi_cwbvh8.ts:3835` 决定是否读取平滑法线。此例是**法线开关串扰**，不是偏移重排。
3. 若在同一提交改变 optics、OMM 的长度才会移动后续 section 偏移；默认链未证明发生。反之，若对象身份不变但原地改内容，单靠引用比较不证明 arena 已刷新。多视图还应验提交批而非仅比较 frameIndex。
4. 另一个条件风险：:1297 扩容替换 arena，:1395 清 shadow 组；:1428–1455 的 shade 组失效判断取的是进入 shade 时的 prevArena。若前一个 shadow 调用已更换 arena 并清 dirty，shade 可能仍命中旧 layout 下的旧组。需要跨 generation 的绑定身份负控，不能当作现有实景已复现。

**目标协议**：在首个消费者前冻结 QuerySnapshot。静态段只在几何/OMM/材质内容版本变动时拷贝，动态段只写 TLAS、变换和改动范围。偏移表按 layoutEpoch 固化，smooth 等每消费者参数放于动态 uniform slice，按设备 minUniformBufferOffsetAlignment 对齐。所有缓存键含 arenaGeneration、layoutEpoch；所有消费者由同一帧计划取得相同快照；整批 fence 后回收。禁止使用重复 queue.writeBuffer 修改已被未提交命令引用的同一 offset。

**证伪**：相同输入 fog→caustics→glass，重复取得 shade，内容和偏移一致，静态段只更新一次；切 smooth 并反转允许的测试顺序，另一消费者法线不变；等长 OMM 原位更新、异长表、arena 扩容分别检验。多视图同一 submit 重做。默认链没有必要为了“保险”复制三份 arena。

### 1.2 玻璃黑场：三项正源都进入生产输出

`engine/src/shaders/lighting/solid_glass_refraction.ts`：

| 位置 | 项 | 黑场反例 |
|---|---|---|
| 1514、1541–1545 | 背面漫反射 amb_b | room_v_sky=0 仍保留 0.35 倍固定色，乘背面非零漫反射权重 |
| 1584–1599 | 第二层曲面 next_env_709 | 地面色不依赖光，天空倍率还设下限 0.35；即使太阳未激活，Fresnel 项可大于零 |
| 1601、1629–1633 | 第二层 amb_sky | next_tr<0.995 且进入透射分支，完全遮天仍保留 0.30 倍固定色 |

例：法线向上、room_v_sky=0、next_tr=0.5、F=0.04、单位基色和入射吞吐，最后一项仅红通道就有 `2.05×0.30×0.96×0.5/π≈0.094` 的非零局部源项。这个量在量化、转换和介质衰减之前，不是整帧误差。纯全透射物体可能不触发该漫反射分支。
:1754→2647→2888→3008→3014 证明记录会合入最终 HDR。替换为真实入射亮度与显式透射/散射积分，而不是将固定色改小。封闭黑箱内先排除天空、雾发光、光源与历史；区分无光、有光、仅环境、仅局部、单层与双层。

**相关 P0**：:1018、1144、1665 使用 12 bit medium ordinal，:1299、1677、1841 只给 post-hit 11 bit ordinal + 20 bit triIdx。共享 `engine/src/shaders/gi/gi_scene_query.ts:14` 允许 65,536 实例。2048 与 0 可别名，三角序号 1,048,576 也可绕回 0。:2679–2697 在重求交失败时仍能以 2.5 m、(0.33,0.33) 和强制 valid 继续着色。删去伪身份，传完整命中及状态。焦散 :691、708 的 12 bit 也一起迁移。

### 1.3 粗糙度：真正的生产边界比 0.35 更早

`engine/src/render/RendererConfig.ts:272` 和 `engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts:38` 默认 maxRoughness=0.35、roughnessFadeEnd=0.4。
`RendererCore.ts:5914` → `engine/src/render/gi/GlobalIlluminationSettings.ts:104` 在 GI 满足条件时再取 GI cap；0 表示不额外限。
SSR settings :123 返回 min(maxRoughness, roughnessFadeEnd)²。只改 maxRoughness 到 0.55 不会得到 0.55。

`engine/src/render/reflections/SssrAbi.ts:295` → `engine/src/shaders/opaque_deferred_lighting.ts:4450`、:4473：

~~~text
α = r²； A = 0.35² = 0.1225
w_route = 1 − smoothstep(0.45 A, A, α)
实际权重另受 strength、命中置信和各瓣有效性约束。
~~~

| 感知粗糙度 r | 路由权重（strength=1） | 正视 GGX 反射方向中位偏转近似 |
|---:|---:|---:|
| 0.235 | ≈1.000 | 6.32° |
| 0.25 | 0.967 | 7.15° |
| 0.30 | 0.474 | 10.29° |
| 0.32 | 0.214 | 11.69° |
| 0.35 | 0 | 13.97° |
| 0.40 | 0 | 18.18° |
| 0.50 | 0 | 28.07° |
| 0.60 | 0 | 39.60° |

实际交接从 0.35√0.45≈0.2348 开始；0.35–0.40 不是默认淡出区。`sssr_intersect.ts:304`、:348–366 是按瓣判定，粗糙基底上的光滑清漆仍可被追踪，不可按整物体一刀切。

**推翻指定分支的归因**：`engine/src/render/surface/NativeSurface.ts:1641` 的 bit6 仅在 revert.comp-single-spec 打开时置位。
`opaque_deferred_lighting.ts:4118` 默认 single_spec=true，:4180–4207 的局部高光混漫反射再混环境是另一分支。当前生产实际是：

- :2743–2757 从 half-resolution 代表像素读取基底和清漆较窄的有效瓣，形成主方向与 SH 估计。
- :2765–2785 当有效粗糙度小于 0.86 时尝试 oct cone；8×8 且有效时，至 0.62 之前 oct 权重为 1，0.62–0.86 逐渐交给 SH。天空分量由可见份额乘环境采样，不能说全程只有 SH 或全程没有环境。
- :4128–4158 有效且稳定的各向同性 GI 取 half_gi.spec_sky；冷启动、无效、各向异性和无 GI 是不同路径。:4132 的五点各向异性仍另混环境。
- :4450–4486 再按追踪置信度、基底与清漆权重合成。不能把 0.35 以上写成完全无反射。

**误差有多大**：正视、各向同性 GGX，按投影 NDF 抽半向量有 F(θh)=tan²θh/(α²+tan²θh)，所以 θ50≈2 atan(α)。这是角域尺度，不是 Fresnel/G/地平线截断后的精确能量百分位。8×8 半球平均格面积 2π/64≈0.098 sr，等面积圆半角约 10.1°，实际 oct 格非等面积；r=0.35 的中位反射锥约覆盖 1.9 个平均格，r=0.50 约 7.5 个。再叠加约 16 px 探针间距、半分辨代表、遮挡视差及跨面插值，门框、细灯条、金属接触和屏外高亮不可仅靠粗糙度证明准确。

反例：同一角格中占比 f 的灯条，若本应被近场墙完全遮挡而探针看见，则误差可达该亮源在该瓣的全部贡献；若近似为格内均值，窄峰点值可损失 1−f。恒定环境则角域误差可近零。这不是实际像素 JOD。**不存在从 r、格点或单个 HDR 差异换算整场 JOD/FLIP 的可靠公式。** 当前没有同 HEAD 同图像、同光学模型、仅改粗糙路由的配对样本，不报虚构分数。

**目标**：先验按基底/清漆独立计算方向足迹、探针立体角、深度跨度、法线方差、材料/命中世代与光源角宽。宽瓣均匀区复用方向场；镜面和遮挡不确定区追踪；中间区做有已知 PDF 的随机残差校正。先前建议的固定全域放宽不采纳。详见 §3.4。

### 1.4 软件 CWBVH：经验吞吐、物理约束与批次设计

**校正来源**：341.9/142.7 不来自 M0 K-CAL0。前者见 `docs/performance/gi.md:126` 与 `docs/performance/main-chain.md:93`；后者的 `engine/tests/oracle/k-cal0-stream-gpu.mjs:343` 测 copy、triad、FMA、XU，并不测这组光线。

核过计算工具 `engine/tests/oracle/card-h-m5-cwbvh8-vbao-gpu.mjs:875`、:885、:950、:966、:981、:996、:1023、:1058、:1070。四个重复使用的瓦楞板产品、64 实例，单板 4²×6²×2=1152 三角；73,728 是实例展开量，不是同数量独立冷三角。262,144 条/批，8 轮，预热后 GPU timestamp 分段、按每轮总和取中位。相干射线沿 +X，非相干方向 z 均匀覆盖 [−1,1]，阴影为同向且只设 opaque mask，名称 opaque-omm 不代表穿越真实密林。专用基准使用 GiSceneQuery.create 的 wide=true，生产 GiSceneLease.ts:603 传 false，inline shader 也不同。

| RTX 2060 SUPER 文档校准 | 纯 trace ms/批 | 纯 trace k 条/ms | 含排序与 resolve k 条/ms | 1650 Ti 同构一阶投影 k 条/ms |
|---|---:|---:|---:|---:|
| 静态同向 opaque shadow | 0.3505 | 747.9 | 747.9（无此两段） | 320.5 |
| 相干最近命中 | 0.7667 | 341.9 | 275.5 | 118.1 |
| 非相干最近命中 | 1.8371 | 142.7 | 129.1 | 55.3 |

1650 列按 192/448≈0.429 缩放含前后处理值，3.07/7.18≈0.428；仅按 SM 数为 16/34≈0.471，未校正实际频率、温度和 cache 差异。当前主机 nvidia-smi 识别 GTX 1650 Ti，时钟查询不是测试也不是解锁证明。没有匹配当前两卡场景的原始完整查询时间戳；表内文档数只作量级先验，既非理论上限也非当前实测。GI/SSSR 内联路径不应再无条件叠加通用排序成本。

**物理自检**：`engine/src/shaders/gi/gi_cwbvh8.ts:31` 为 80 B node、16 B leaf、36 B triangle。按 12/2/6 次访存示例得 1208 B/条逻辑流量，不是必需 DRAM 字节。2060S 若这些字节全进 DRAM，对应约 371 k 条/ms；同向 shadow 747.9 k 条/ms 只容许约 599 B/条的峰值外存流量，说明至少早停、访问数或 cache 假设不能照搬。142.7 k 条/ms 则给出 3140 B/条、约 50.3k FP32 FLOP/条的独立峰值包络，不是声称真正执行这么多 FLOP。整数位操作、栈、分支活跃 lane、加载依赖与 occupancy 另立账。

**单帧求交容量不是一个常数**。令 S、C、I 为千条不透明短阴影、相干最近命中、非相干最近命中；同一像素多界面、二跳、二次阴影分别计一次，屏内成功复用不计 CWBVH。以 2060S 为例：

~~~text
T_query_est = dS·S/747.9 + dC·C/275.5 + dI·I/129.1 + T_extra
T_extra = 未包含的建树/更新/排序差额/特殊叶子与空调度；命中着色和降噪在其他账，不能再算一次。
1650 的三项先各乘 7/3；d 来自该卡该场景相对小基准的实测成本比，不能预设两卡相同。
可用窗口 B 由全帧关键路径与目标吞吐反推；每个分项需独立硬件地板。不能以 16.67 ms 倒扣。
~~~

用 56%/24%/20% 混合举例，2060S 理想经验约 316k 条/ms，1650 约 135k；若散射比升至 35%，混合改成 40/25/35%，分别约 241k/103k。以下仅示范统一 d=2 的敏感性，B 已扣除额外成本，**不是预算门槛**：

| 可供三类查询的 B | 2060S 第一组 / 第二组（千条） | 1650 Ti 第一组 / 第二组（千条） |
|---|---:|---:|
| 1 ms | 158 / 120 | 68 / 52 |
| 2 ms | 316 / 241 | 135 / 103 |
| 4 ms | 631 / 482 | 270 / 206 |

同一帧初始压力向量（**设计负载，不是对每种效果的截断上限**）：

| 消费者 | S/C/I 千条 | 2060S 基准等价 ms | 1650 Ti 投影 ms | 先消什么工作 |
|---|---:|---:|---:|---|
| 太阳 | 85/25/5 | 0.243 | 0.567 | 仅保守证实全遮/全亮者免查；半影、WPO、薄透射独立计 |
| 局部灯 | 45/5/8 | 0.140 | 0.327 | 区域列表与 proposal，已证明零贡献才剔除 |
| GI | 6/4/19 | 0.170 | 0.396 | 复用有效方向，优先追未覆盖和动态失效 |
| 反射 | 15/26/20 | 0.269 | 0.628 | 屏内辐射可复用证明、粗糙残差、按命中材质分桶 |
| 玻璃/焦散 | 8/7/6 | 0.083 | 0.193 | 空 tile、解析平行板、可证明无效光子；每段计数 |
| 合计 | 159/67/58 = 284 | 0.905 | 2.112 | d=2 时仅这些查询约 1.81/4.22 ms，未含其他开销 |

玻璃/OMM/强发散 shadow 需要独立吞吐曲线，表中只先折相干/非相干等价，不能当作玻璃实测。若 720p 对每像素发一条同向 opaque shadow，仅该项约 1.23/2.88 ms；1080p 约 2.77/6.47 ms。动态四样本覆盖比例 p 时增量系数为 1+3p（相对于原先 1 spp 的同一活跃集合）。

放宽粗糙度示例：若新增覆盖占追踪格点 30%，其中 65% 进世界查询，1280×720 的 2×2 主瓣增加 44,928 条、1920×1080 增 101,088 条。按非相干总吞吐分别约 0.35/0.78 ms（2060S）、0.81/1.83 ms（1650），还需增加局部光/太阳可见性、VT 和降噪。若新增一次全屏 8 B 读+8 B 写，720p 为 14.75 MB，理想外存 0.033/0.077 ms；1080p 为 33.18 MB、0.074/0.173 ms。应按活跃 tile 计，不以粗糙度上限代替活动量。

#### 解码策略：修订上一轮的“冷页直接在热核解码”建议

`GiSceneQuery.ts:435`、:605 要 36+4+12=52 B/独立三角形。Core8 arena 再复制原序号与平滑法线 16 B/tri，合计可到 68 B/tri（不含树、TLAS、源页、目录、对齐）。100 万三角形约 49.59 MiB，若 Core8 同驻留约 64.85 MiB。单个变换让 GiSceneLease.ts:192→GiSceneQuery.ts:762、:918 置 dirty，且存在 Core8 消费时可能整表复制。100 万静态三角的 16 MB 复制，读写 32 MB 的峰值带宽时间约 0.071/0.167 ms，不能假装每个消费者每帧都复制。

| 方案 | 解析成本与风险 | 裁定 |
|---|---|---|
| 同一遍历循环区分 decoded/compact，内联全部 VG、VT、法线 | 两套地址、格式及变换在高活跃变量区重叠；乱序叶子使同一 warp 走两分支；接口和编译树膨胀 | 不选为默认 |
| 每个产品永久转为完整缓存 | 局部访问简单，但 500 万三角仅这两份可达 324 MiB，重建峰值另计 | 仅作小场景对照 |
| 离线统一位置微页 + 构建期物化热页 + 冷叶 continuation | 按页面和查询类型聚合，命中后才取法线、UV、完整材质，控制光追核寄存器 | 首选，先做微基准 |

硬件推导：Turing 以 65,536 个 32-bit 寄存器/SM、32 warps/SM、WG64、寄存器分配按每 warp 256 个向上取整示例，假设其余资源不限制。

~~~text
Rwarp = ceil(32·R/256)·256
warpsReg = min(32, 2·floor(65536/(2·Rwarp)))
blocks = min(16, floor(65536/(2·Rwarp)), floor(LDS_available/LDS_WG), threadLimit/64)
~~~

| R/thread（示例） | 64 | 72 | 80 | 88 | 96 | 112 | 128 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WG64 寄存器上限 warp 数 | 32 | 28 | 24 | 22 | 20 | 18 | 16 |

修正上一轮忽略 WG 粒度的连续上界。普通 16 层×64×4=4 KiB 仅是 BLAS 栈，另算上下文；Core8 玻璃与焦散传 5 层，分别以 WG64/32 生成，不能套常规栈。假设活跃值多 3 个 u32 地址、6 个缩放偏移、3–9 个位置分量，未复用前约 +12–18 个标量槽；不代表编译器必然多分配这些寄存器。64→80 的示例上限从 100% 到 75%。若每 lane 独立以 p=10% 走冷页，混合 warp 概率 1−p³²−(1−p)³²≈96.6%；按页聚合后才有机会下降。真实 p 和相关性要采集。

设计上统一 BVH 叶记录，热叶直接访问标准位置；冷叶先用相同的短格式，确需不同解码时生成紧凑续算记录，批量解码后在独立相交核执行，保留已有 bestT 和待处理区间。不能遇到冷叶就报 miss，更不能漏掉更近的热叶。若 10 万冷续算、32 B/条读写一次，为 6.4 MB，峰值 0.014/0.033 ms，另计排序、同步、页载入和恢复；高冷率下需比较直接统一量化格式。优先离线让两卡读取同一份可求交几何。量化必须保守包围，交界共享顶点、水密性、极薄三角与原生解码一致性单独过门；不接受改变射线几何换速度。

**编译增量没有固定百分比**：若新增可达解码树 D、复制到 n 个静态调用点，则静态展开上限模型增量 nD；如 D=6k、n=2，相对当前约 31.4k 的反射 trace 是 +38%。循环迭代并非静态调用点。构建期解耦可移除热核的该部分，但要增加一个独立 PSO 和队列成本。先比较同一命中集再比吞吐。

### 1.5 PSO：当前最值得拆的其实是命中着色和介质调用树

**发现边界**：本机未找到与该 HEAD、同设备、同场景、同冷缓存身份匹配的完整逐 PSO 收据，不能诚实回答“当前驱动实际最慢的前五名”。`docs/performance/pso.md:14`、:29、:67、:73 的 Bistro 材质实验曾显示静态展开与耗时高度相关、减少变体后仍有单 PSO 达 5.76 s。该数字不是当前全栈排名；`validation/labs/pso-compile-attribution/capture.mjs:213` 对 Bistro 还附带 gi=0。真正要用的证据是当前源码生成的入口和后续完全匹配的 driver timeline。

**本轮 CPU 静态分析方法**：从 engine/src 的 TS 模板在内存生成 WGSL，使用仓库 `validation/labs/pso-compile-attribution/analyze.mjs:42`、:94、:114、:141 的相同函数源码，剔注释，从实际 entryPoint 沿静态调用次数传播；字符长度是 JS string.length，不是二进制、机器码、实际 DXC 内联或运行时采样次数。循环不按次数展开，互斥分支都计，常量消除前。未执行 shader 或创建 GPUDevice。以下是候选变体，不表示同一帧都会编译。

| 当前入口/变体 | 去注释模块字符 | 可达函数按调用展开字符 | 展开纹理 sample/gather 调用点 | 首要审查 |
|---|---:|---:|---:|---|
| solidGlassRefractionWgsl(true,true,false,true) | 105,016 | 508,145 | 79 | 解析雾 13 次，指数层积分 52 次 |
| giScreenProbeWorldShadeCwbvh8Wgsl(true) | 131,575 | 450,160 | 4 | gi_surface_cache_mix32 560 个展开调用 |
| giSurfaceCacheSplitShadeWgsl(true) | 131,306 | 377,563 | 4 | 相同 hash helper 390 个展开调用 |
| octahedralImpostorShadeWgsl，全光照/时间/天气、soft-pcss | 150,803 | 333,157 | 51 | vsm_window_minimum 84 个展开调用 |
| reflShadeWorldSdfWgsl(true,true,true) | 164,972 | 304,114 | 14 | 非必经，检查何时触发编译 |
| reflShadeWorldCwbvhWgsl(true,true,true) | 169,885 | 277,233 | 20 | SHaRC 访问与介质 |
| opaqueDeferredEnvGiWgsl，GI、AO、SSR、太阳/云、fill，f32 | 122,525 | 187,488 | 25 | 动态闭包和反射收口 |
| megaLightsV2StochRayGenWgsl(true) | 65,903 | 114,975 | 0 | 列表与概率；0 sample 不代表 0 load |
| solidGlassTraceWgsl() | 67,619 | 88,403 | 0 | 比玻璃 shade 小得多 |
| sunShadowCwbvh8ActiveTilesWgsl(true,true,true,true) | 42,786 | 36,048 | 0 | 单调用遍历并非最大静态树 |
| reflTraceWorldCwbvh8Wgsl(true) | 53,293 | 31,412 | 0 | 避免对热核再叠解码 |
| Native TSR 1× fused / <1× accumulate | 63,371 / 38,913 | 71,162 / 42,798 | 12 / 12 | 后者还要算 prepare，不是整体胜负 |
| Render：Impostor visibility VS / FS | 13,965（同模块） | 8,483 / 8,405 | 0 / 14 | 不是植被最大调用树 |
| Render：SurfacePresent SDR VS / FS | 9,401（同模块） | 184 / 10,502 | 0 / 6 | 不代表后处理全部 PSO |

源码定位：`engine/src/shaders/lighting/solid_glass_refraction.ts:1759`、`engine/src/shaders/gi/gi_screen_probe.ts:2088`、`engine/src/shaders/gi/gi_surface_cache_cwbvh8.ts:993`、`engine/src/render/foliage/OctahedralImpostorPass.ts:775`、`engine/src/shaders/sssr/sssr_intersect.ts:1864`、:2292、`engine/src/shaders/opaque_deferred_lighting.ts:2815`、`engine/src/render/temporal/NativeTaaRuntime.ts:2459`、:2621、`engine/src/render/surface/SurfacePresentPass.ts:291`。未从运行中的 Bistro 捕获真正的材质 Program、布局与常量，不能把静态 Render 两例冒充所有 Render PSO。NativeSurface 也有生成型 compute 入口（native_surface.ts:2107、:2346、:2733）。

**最有价值的单变量结果**：同一玻璃生成器固定 CWBVH=true、terms=false、SHaRC=true，含雾 508,145、不含雾 167,662，差 340,483，约 67%；关闭 SHaRC 而保留雾仍为 457,355。说明应重构 :2284 的离轴介质调用树与分段复用，不是建议关闭雾。先组织同一循环调用点、预计算不变量；只有真实编译或 occupancy 仍不达标时，才用可见玻璃 tile 的 SegmentQueue 拆分。避免给全屏强加中间缓冲。

`engine/src/gpu/PipelineCompilationQueue.ts:32`、:67 为每设备 4–8 credits，背景最多约半数。关键窗下界 ≥ max(最慢单 job 服务时间，依赖最长路径，Σ工作量/有效并行)。按 8 个理想槽位，4/7 s 仅容纳 32/56 个槽秒；实际并发若为 4 则为 16/28。提交到 Promise resolve 的重叠墙时不能直接相加冒充 CPU 秒，也不能用 8 卡死驱动线程数。单个必需入口若就超窗，仅减其他变体无效。

保留 `GiSurfaceCache.ts:510` 拆出的共享编译；按资源布局、入口、实际 override、完整源码 hash、deviceEpoch 去重；可数据化参数不新增 PSO。先排高扇出重 job，不批量启动未消费 fallback。`HybridReflectionsRuntime.ts:1288` 将多项完整照明阶段放后台，:1554 仍可能请求 traceSdf。以“首个完整物理帧真正读取的变体集合”界定关键集，同样的逻辑不能因为 moved-to-background 变成零成本。

### 1.6 跨系统一致性：灯、提交、重建、资产

#### A. RectAreaLight 不是整灯消失，但各消费者并不等价

`engine/src/shaders/ambient_fill.ts:41` 的 auto 只折叠不投影、无有限截断、短边至少 16 m 且面积至少 400 m² 的大矩形；显式 ambientFill 则在这些检查之前返回。前四个有辐射的 fill 占独立 uniform，超出容量的后续灯重新走直接灯表。
`engine/src/gpu/LightDatabase.ts:728` 先按 Φ/(π·面数·面积) 转为辐射度，:973–990 写入位置、方向、尺寸、辐射度与双面标志后 continue，不进入 :993 的 rectAreaTable，:1018–1022 发布独立缓冲。

| 消费路径 | 源码结论 |
|---|---|
| 主表面与单独透明 | `engine/src/shaders/ambient_fill.ts:307`、:371–394 有专用漫射形状因子、镜面/清漆近似；opaque_deferred_lighting.ts:2822 与 native/native_transparency.ts 中有 fill 路径。不是任意常亮环境光，但 uniform 不保留 distance 和逐灯阴影语义 |
| GI | `engine/src/render/gi/GiLightGrid.ts:486` 从 lights.source.elements 重新读灯，不靠 activeRectAreaIds；:494、:555、:597–615 保留原始强度、range 和尺寸。gi_surface_cache_cwbvh8.ts:290、:699 使用面数、距离窗和余弦；面积采样的面积 PDF 可抵消辐射度中的面积项，不能只看少了一个除面积就判错 |
| 反射 | 完整 `engine/src/shaders/sssr/refl_hit_light.ts:1228` 读 GI light grid；:1266、:1324 条件下使用 rect MIS，:814 转 radiance。**不是所有反射都漏 fill**。但 :1410–1418 按未遮挡太阳峰值 1.5% 或 5e−4 清局部候选，太阳随后被挡时，局部灯可能本为唯一光源；尾批则根本不等价 |
| 雾 | `engine/src/render/environment/FogView.ts:637` 数 publication.ids；`engine/src/shaders/atmosphere/volumetric_fog.ts:649`、:1083 从灯数据库取矩形。没进入该表的 fill 缺同一直接雾注入路径。SHaRC/天空耦合不等于这盏灯的直接散射积分 |

**修正**：auto 本来无有限距离，故“不存 distance”不是 auto 的直接错误。显式有限 range 或带阴影却强制 fill、第五盏跨路由、GI/反射与雾的 visibility 不同才是关键风险。禁止用全屏整体照度相近证明所有路径等价。用关闭其他光源、保留一个大矩形，依次改变角色、range、遮挡、第 4/5 盏顺序，分别验主像、镜像、间接与雾；显示两者输入量 Φ 和 L，不把间接回填算作直接照明。

#### B. 谁真的额外 submit

`engine/src/framegraph/GPUCommandContext.ts:496`、:511 有批量提交和 fence。审计按事务分类，不能用搜索到的 submit 数量推断每帧提交次数。

| 调用 | 分类和处置 |
|---|---|
| `engine/src/procedural/ProceduralMaterialBaker.ts:704`、:833 | 独立烘焙事务合理；hello-standard 的 main.ts:38 → scene.ts:169 → procedural-assets.ts:1061 在 setup 真实执行，还存在 :1022 的异步读回。算启动成本，不自动归为稳态帧税 |
| `engine/src/render/temporal/GpuRadiometryPass.ts:519`、:534 | readDiagnostics 独立 copy/submit/map，非曝光积分本身。RendererCore.ts:3208、EcpAuditReadback.ts:1428、:2510、examples/shared/panel-runtime.ts:531 能触发。审计或面板轮询时确实竞争同队列；性能通道平时禁止，必要时挂帧尾异步 ring |
| `engine/src/render/foliage/OctahedralImpostorBaker.ts:1139`、:1895 | 主动单次 bake、工具 readback，允许显式独立任务，但 RendererCore.ts:7600 暴露给运行时，不是构建系统专属 |
| 同文件 :1217、:1530、:1815、:1821 | uploadPrebaked 并非纯离线。未压缩路径共享 encoder；BC7 路径每层一次提交复用 staging。examples/integrated/procedural-frontier/main.ts:2534 调用。不能简单合并所有命令后重复写一个 staging，否则会破坏顺序 |
| `OctahedralImpostorAtlas.ts:380`、:467、:614–665 | canopy 有 encoder 就不私交，两个 Baker 路径已传；无 encoder 可立即交。growArrays 自建 encoder 复制旧层并 submit，fence 只覆盖已提交的旧引用，不保护正在录制的引用。运行中扩容需纳入帧事务，不等于每帧都在扩容 |

目标：离线批、启动上传、可见帧、诊断读回各有明确 owner；帧内只有 coordinator submit，流送以 staging slice、copy pass、发布代、最后使用 fence 接入。没有异步计算队列，不能把后台 Promise 当 GPU 并行。独立诊断发生的帧保留标记和总耗时，不偷偷从长尾中丢掉；无探针基准另外跑。

#### C. 1× 与 <1× 不是两套完全独立算法，也不是同一采样域

`engine/src/render/temporal/NativeTaaRuntime.ts:2506`、:2697 共享 accumulate 核心，IS_SUB_NATIVE 特化。:4176 原生有 block shading 和 fused reconstruct；:4440 子原生有 prepare、block、accumulate，另有条件快照。:1161、:1225、:1317、:1375 的最近样本位置、权重与重置不同，:1520 clean rigid 有效历史上限分别为 5 与 6.5。:4573 的 rg16float velocity + rgba8unorm meta 共 8 B/内部像素，720p 仅写读一次即约 14.75 MB，不含额外采样。原生不会因此自动成为离线真值。

`FrameProgramLowering.ts:3625`、:3634：只要时域启用，**两条路径都保护 TAA 历史**，先在内部抖动网格绘制单独透明，:3768 去抖合成，:3814 替换输出；无时域且未放大才可能原地写。:3849 的额外 RCAS 只在放大且条件满足时出现，随后有降水、闪电及条件景深/运动模糊。不是假定所有透明都在 TAA 之后：实体玻璃 :3323、普通透明 :3020 是单独的更早路径。

| 通道 | 真正取得的内容 | 能否直接作为物理总账 |
|---|---|---|
| pre_taa_hdr / post_taa_hdr | `engine/src/devtools/EcpAuditReadback.ts:1957`、:1968 的真实 capture tap，有 ownerFrame 校验 | 仅对应各自阶段 |
| linear_hdr | :1948 选 audit.taaHdr ?? surface.hdr；RendererCore.ts:2655 → NativeTaaRuntime.ts:4831 为最后提交的颜色历史 | 一般缺单独透明及后续效果；无历史时产品身份甚至不同 |
| post_translucency_hdr | :2001 实际为 present.input，`engine/src/render/surface/SurfacePresentPass.ts:843` 复制真实输入 | 包含到 present 为止已合成的内容，可能含 RCAS/降水/镜头效果，不含另绑的所有末端处理；不是紧邻透明后的纯物理信号 |
| 最终呈现 | 实际显示链，包含适用的曝光、色调映射、末端效果 | 做感知对比，不能反推线性能量 |

`FrameProgramLowering.ts:4099` 的 linearHdr 是 debug resource，不是 ECP 同名通道。`tools/diagnostics/compare-renderers.mjs:561` 已优先 arm G6，**不能说它总漏透明**；但 :575 允许缺失降级，:559、:581 用早晚 linear_hdr 均值判断收敛，无法检验后合透明；:577 从 depth_linear 取尺寸，而 ECP :2171 按内部 depth 尺寸生成。:275 仅核 EEVEE 与 Cycles 数组长度。若实际 HDR 为输出网格、depth 为内部网格且未统一，存在错位风险，不能据此判定每个 case 都错。integrated-audit/capture-integrated.mjs:500、:512、:570 也必须校验实际源。

新增阶段契约：physical_composite（含全部传输与透明、显示增强之前）、temporal_input、temporal_output、present_input、display。用于物理账的镜头效果与 RCAS 必须独立分支或同帧前置 tap；用真值相同物理域而非关闭生产效果冒充最终呈现。缺通道、错尺寸、错 exposure epoch、错 ownerFrame 一律 INVALID。内部深度通过显式投影重建掩膜，禁止按线性索引截取。

#### D. SW-OMM、Alpha 与离线打包

1. `engine/tools/offline-mask-coverage.mjs:168` 已有 N=3 baker，:173–199 对 UV affine、寻址、阈值取样。全库按符号查找只见该定义，未见标准生产 cooker 直接调用它。不能声称“所有 OEG 都没有 OMM”，也不能凭函数存在就算接通。
2. `engine/tools/compile-asset-release.mjs:235` 只在 packMeta 已提供时写 sw-omm-n3 旁载；offline-release-verifier.mjs:302 对可选项验 blob；`engine/src/loaders/loadAssetRelease.ts:494` 读可选数据，load_gltf.ts:131 有另一路生成，ScenePublication.ts:1832 优先 primitive，再按 localAsset 取 appearance。V7 页、release 旁载和 runtime importer 是三件事。
3. **更严重的消费断点**：`solid_glass_refraction.ts:734` 与 `engine/src/shaders/lighting/refractive_caustics.ts:239` 构造 Core8 遍历都传最后一参 false。gi_cwbvh8.ts:3207 的参数是 withAlphaOmm。:3531–3544 仍按 mask 分类；玻璃 :1178、:1214、:1294 与焦散 :464、:508、:512 存在包含 bit2 的 mask=3/7。:3618、:3627–3653 条件编译不生成 OMM 透明排除。因此这些查询经过 Alpha 类三角形时可能把孔洞当实面。mask=4 的仅介质段不受此条影响。即使上传了完美 OMM 也不能自动修复。
4. 开启 OMM 仍需核查三角映射和 Unknown。:3629 依赖原始序号与基址，:3650 按低位决定是否跳过；`engine/src/shaders/foliage/sw_omm.ts:50` 有 unknown-opaque。要求已证透明/不透明走快路，不确定者按同一 UV、footprint 与材质 Alpha 精确求值，禁止把缓存近似当真值。
5. `engine/tools/cook-offline-scene.mjs:61` 只对指定 coverageProfile 执行 NVTT 拟合。Impostor 的 `engine/src/shaders/foliage/octahedral_impostor.ts:748` 是局部 boost，不是全局覆盖守恒。例：四个子样本 1/0/0/0，pass_count=1，结果 0.263125，低于 :1160 主视图至少 0.44 的 cutoff，单个父格仍消失。VSM :2128 使用 in.depth_params.z，需核对同一物种、视角与 mip，不能默认同阈值。覆盖正确也不等于冠层透射和反照能量正确。
6. `engine/src/assets/OegPackV7.ts:701` 的页为 256 KiB；`engine/src/assets/geometry-product/ResidentClusterPage.ts:428`、:436–441 即使有 offlineProvoking，仍运行时逐三角把 3 B 索引与 2 bit 旋转合成 u32。100 万三角的目标写入为 4 MB，较裸 3 B 多 1 MB，但与独立旋转码合计相比净增约 0.75 MB（不含对齐或压缩）。不应默认把线上格式无条件变大。

目标：不新造平行容器。为相同 Product 生成可校验的 GPU-ready 派生块（离线或第一次解码后本机缓存），保留原始编号、cut 版本、provoking 旋转、OMM 基址、叶片材质 hash、覆盖曲线与几何/光追页对应表。逐页证明 byte-equivalence 和 ray hit-equivalence。正式验收资产预烘焙 impostor 各 mip、法线方差、冠层方向透射及 BC 产品，浏览器只请求所需层；保留编辑器与导入工具动态烘焙。

#### E. 工作树并行变更说明

复核期间主分支基点仍为 06c355553，另有并行工作调整 GeometryPageStreamingRuntime 的 world 参数、ViewGeometryExecution 的 demand 上下文、RendererCore 与 FrameProgramLowering 的透明反馈。已核差异：给透明消费者补充独立需求身份是正确方向，不改变上述 Core8/透明颜色判定。正文行号固定为基点，工作树可依函数名定位（例如 syncShadowOptics 移到 1128、useSeparateBuffer 到 3639）。不将并行修改视作本设计已交付项目。

## 2. 第六组问题：同一复杂场景如何在 4 GiB 必跑

### 2.1 纠正上一轮的容量结论

**Bistro、综合建筑、2.07M 植被与指定动态路径不能通过拒跑获得 PASS。** 显式容量错误是开发时防止隐式错误的最后一道保护，不是产品可以接受的结局。双卡跑同一世界、时间、场景范围、相机轨迹、材质、天气、光照、视域和目标显示。允许不同的内存计划、批大小、压缩解码、驻留寿命、等价排序、线程组；不允许减少物体、光源、阴影、反弹类别、改变阈值或暗改输出。

必须把问题前移到场景编译与准入证明：如果某个目标工作集仍装不下，修分页粒度、批调度、缓存格式或周转次序；若严格等价方案仍越界，记录为该场景阻断，不批准交付，不能凭预算法声称一定可达。

### 2.2 双卡逻辑峰值规划（MiB；待实机证明）

下面不是当前实测或强制静态划池。每项是首轮工作集规划额度，可借用可回收余额，不可双计同一块物理 backing。4 GiB 以 3328 MiB 为常规计划上限，低于当前约 3430 MiB 的软水位，距 M7 的 3584 MiB 稳态约束留 256 MiB。8 GiB 以 6400 MiB 启动设计；WebGPU 没有可靠的空闲 VRAM 真值，不凭 adapter 名称推断可用量。

| 工作集 | 1650 Ti | 2060S | 归属及约束 |
|---|---:|---:|---|
| VG 几何与目录 | 640 | 1024 | 唯一共享几何 backing，含可见最小集，不再计入 RT |
| VT、材质、Impostor | 640 | 1536 | BC/已解码页、反馈、最小 mip 覆盖、冠层及必需属性 |
| WorldSceneQuery 增量 | 448 | 896 | BLAS/TLAS、OMM、热点解码、映射，非全部展开三角 |
| GI / SDF / 辐射缓存 | 448 | 768 | 方向场、页表、近场残差和历史，SDF 仅有消费者时启用 |
| 光源、可见性与 VSM | 224 | 384 | atlas、可见性、光样本、列表、阴影历史 |
| 持久屏幕产品 | 320 | 512 | MRT、闭包、反射、TSR、深度/可见产品；内部按实际尺寸拆账 |
| 环境、玻璃、介质 | 160 | 384 | 光学队列和云雾历史；若复用 transient 则不在此重复计 |
| 帧图独占峰值 | 256 | 512 | 活跃、pending、缓存与在途视图的物理 backing |
| 上传/替换/退休增量 | 192 | 384 | 上述各类未计入的迁移峰值、staging 与旧代；计入所有 fence |
| **合计** | **3328** | **6400** | 尚留 768/1792 MiB 给浏览器、驱动、不可见开销与余量，并非可重新承诺的显存 |

**如何验证而非猜预算**：离线沿规定相机和光照事件生成每时刻主视图、全反射锥、阴影接收与 caster、动态扫掠、VT footprint 的页需求，求集合并集而非按消费者相加；统计不可分割最大簇、最大单材质、最坏页密度、连通依赖与同帧更新。320 MiB 仅为常规 1080p 规划，不是 4K 保证。每个 profile 的预算表须由实际分配事件覆盖，逐场景交付峰值帧和资源清单。对未测视点用保守空间 cell 及速度包络，不把预录路径当全部产品能力。

### 2.3 输出与 DPI

`RendererCore.ts:3380`、:3409、:4077 默认受 DPR 影响，比例小于 1 时以 16 像素对齐。反射选择函数 `ScreenSpaceReflectionsSettings.ts:55` 的四个尺寸参数未参与预算计算；未指定 maxBytes 时以 384 MiB 判断 low→full。不能把该默认行为当作已识别显卡容量。

本轮按 `NativeSurface.ts:514` 的 16 B/内部像素、`SssrAbi.ts:470`、:509、:577 的真实全速工作图公式、`NativeTaaRuntime.ts:3708`、:3847、:3895、:3950 的 23 B/输出像素 + 约 5 B/内部像素重新列账。反射按 2×2 主瓣、当前副瓣上限和 scratch 计，不含调试、跨代及外部分配。

| CSS 1920×1080，DPR/比例 | 内部 | MRT | 反射 | 时域 | 三项 MiB | 主瓣格点 / 总队列容量 |
|---|---|---:|---:|---:|---:|---:|
| 1 / 0.67 | 1280×720 | 14.06 | 15.43 | 49.88 | 79.37 | 230400 / 288000 |
| 1 / 1 | 1920×1080 | 31.64 | 31.99 | 55.37 | 119.00 | 518400 / 583936 |
| 2 / 0.67 | 2576×1440 | 56.60 | 55.96 | 199.62 | 312.18 | 927360 / 992896 |
| 2 / 1 | 3840×2160 | 126.56 | 123.12 | 221.48 | 471.17 | 2073600 / 2139136 |

23 B 来自两张 RGBA16F、两张 RG8、半宽高 12 B 快照。5 B 来自半宽高双 RGBA8 和 R16F、四分之一宽高双 RGBA32U；奇数按实际向上取整。表内没有深度、HZB、扩展 Slab、GI、阴影、透明、临时与旧代。只看这三项就知道 4K 不能直接套 1080p 预算。

- 把 CSS、DPR、物理输出、内部网格、显示校准列为独立字段。两卡强制相同输出与显示距离，固定 1920×1080 物理输出的可比基线，分别验证原生和 0.67；这不是 60 FPS 性能线。CSS 缩放不得静默修改已选的物理输出。
- 原生 4K 是独立同场景压力与产品要求，不可用 1080p 放大伪装。若纳入必过，先重排预算：在两卡同画质前提下减可回收预取、按 tile 分批中间工作、跨代切换先回收不相关缓存，保留所有必须全屏随机访问的历史。不能假定分块能消除跨 tile 运动向量依赖。4K 超额度要再做实际可容纳证明。
- 两卡默认同一采样合同和 jitter 时刻。允许用不同 dispatch、同一物理样本的排序、可验证的等价估计器。不得给 4 GiB 加长静止预热、减动态时间采样或提高历史依赖。先验不同的估计器必须同时过绝对门和跨卡一致门。

### 2.4 三个必跑场景的工作集组织

| 负载 | 首要结构 | 不能省掉的内容 | 溢出处理 |
|---|---|---|---|
| Bistro | 将几何 query、遮挡、VT 根页按空间 cell 组织；离线聚同源 Range，优先实际可见集合 | 镜面屏外命中、门窗薄面、餐具高光、室内外转换 | 将材质/查询临时命中分批，持有跨页接缝所需依赖；只淘汰可再生且未引用的页 |
| 2.07M 高密植被 | 共享 species BLAS、分区 TLAS、局部 ordinal + 全局实例映射、风场 epoch；远景冠层离线有方向透射 | 细枝孔洞、局部光阴影、风场和光照响应，不能因 camera culling 移除屏外 caster | 分区遍历保留最近 t 和未解决状态；超量分区继续处理而不是只取前 N 棵 |
| 复杂建筑/玻璃 | 固定建筑拓扑和遮挡预取，反射与透射 footprint 并入 VT 和几何请求，玻璃交界独立状态 | 多界面、灯带、反射中移动体、近场遮挡与雾段 | 光学队列按 tile 分波，必要时保留同帧 continuation；禁止尾批假光 |

当前 `GiSceneQuery.ts:430` 对 leafCount 限制 65,536；`GiWorldSdf.ts:727` 对超限有拒绝 compose 和清空保护，不是自动支持任意全景 TLAS。2,070,000 若全部进入同一查询域，至少需要 32 个 65,536 级分区或新的层次；真实活跃实例集由空间与光传输决定，不能假定全都进入。按 32 B 紧凑实例记录仅约 63.2 MiB，但不是完整 TLAS。Core8 当前按 44 个 word 的源记录和 32 个 word 的变换读取（solid_glass_refraction.ts:1827、:1833），若全场复制一次就是约 600 MiB，不能用 32 B 的目标记录假装当前可行。分区复用和变换压缩必须验证 WPO 与逆矩阵精度。

### 2.5 加载、失效与零换页

`engine/src/gpu/GpuVramGovernor.ts:119` 当前按 totalBytes 事后触发；`RendererCore.ts:5474` 先处理增长与维护，:5487 对多 residency 重复发相同 maxBytes，:4463 缩 64→32 MiB atlas 时可能短时并存 96 MiB。保留 ResourceAccounting.ts:137 对 retired 的计入，避免把待回收页当可用。FrameCoordinator.ts:159 有 transient 独占统计，不能替代整体 admission。

~~~text
reserve(request, epoch) → grant(bytes, serial, lifetime) | split(plan) | wait(noncritical)
peak = 已创建且尚未销毁的唯一 backing + 未兑现的预留 + 本事务新增且未预留部分
publish(newEpoch) 仅在依赖就绪后；retire(oldEpoch) 在最后一次引用完成后释放。
~~~

1. 优先级：真实可见及必要遮挡/反射集 → 本帧新暴露 → 运动预测窗口 → 推测缓存。P4 禁用态不创建效果独有常驻资源或专用 PSO 工作；共享开销按最后消费者消失后的差额核算。关闭瞬间仍在途的资源要单列，fence 后必须归零。
2. 每个 owner 只提交净缺口与可退页。全局选择一次、跨 owner 扣减、按实际回收字节才释放 token。收缩前先为瞬时替换预留，否则按页迁移；诊断捕获的单独内存不挤进生产预算伪装达标。
3. 必需几何与材质集不得靠同步读回控制本帧。命令中预编码受限批次、GPU indirect counts，当前可执行的完整驻留 cut 提供基线。新代未就绪保持旧代一致；**不得把旧几何当作已经响应动态事件**。变换、灯光和材质版本先即时更新；未知空间不伪造漏光/黑色/天空。首个完整帧前允许明确 bootstrap，漫游中出现关键未解决项则本次失败，回到包布局和预取修复。
4. 以真实 Range 映射算启动下界：最长依赖链 ≥ 各串联 RTT、必要字节/吞吐、解压、转换、上传与 PSO 服务时间之和；独立链按 max 并考虑共享 CPU/带宽资源，不能全加也不能全取 max。假定 32 MiB 必取、100 Mbit/s，单传输就约 2.68 s；256 KiB 的页若逐个串行另付 128 个 RTT。优先段合并、独立根块、不可变缓存，不把网络算进纯 PSO 或完全忽略。
5. 绝不保证任意冷缓存瞬移在异常网络下都能同帧拿到未下载信息。必跑场景规定最低网络、缓存状态、移动和切换包络，切镜候选预取并验第一可见帧；未预告瞬移也要单列延迟与失效，不许通过冻结帧计数、剔除超时或预录专用答案过关。若离线证明集确实超出设备，继续优化表示而非把设备排除。

## 3. 目标架构和跨系统接口

### 3.1 依赖图与所有权

~~~text
Asset compiler → Page catalog → Global residency / frame transaction
                           ├→ ViewVisibility (VG, HZB, SW/HW, masks)
                           ├→ WorldSceneQuery (instances, BLAS, transmittance)
                           └→ Material + Light + Medium snapshots
Shared classification → sparse closures / VSM certainty / light candidates
                     → query service → hit material/lighting → segment transport
                     → direct / diffuse / specular / optical signal products
                     → per-signal reconstruction → physical composite → display
Evidence: frame identity + real work counters + resource intervals + radiance ledger
~~~

执行保留 `engine/src/render/program/FrameProgram.ts:831` 的结构键、`engine/src/framegraph/FrameGraph.ts:971` 的剔除与寿命、提交观察与故障边界。RendererCore 只协调准入、epoch 和设备；Loader 不持有长期 GPU 页。无硬件 RayQuery、无多队列、无通用 bindless、无 MDI、无原生 mesh shader 的主线上，用有限 bank、显式 bind layout 和有界间接批。可选 primitive-index、atomic-vec2u、subgroups、f16 等按 RendererCore.ts:3825 实际协商并验数值等价，不能假定每台实现都支持。

### 3.2 七个合同（以下为拟议内部 ABI，非已实现公共 API）

| 合同 | 生产者 → 消费者 | 最小字段与失效规则 |
|---|---|---|
| C1 FrameSnapshot | Coordinator → 所有 pass | frame/view/world、submitSerial、simulationTime、camera、jitter、内部/输出尺寸、exposure、当前与前一矩阵；一批只读 |
| C2 ResidencyLease | Governor → VG/VT/VSM/GI/Query | allocationId、pageId、version、bytes、ready、pin、lastUseFence；资源身份与内容世代分离 |
| C3 QuerySnapshot | WorldSceneQuery → 阴影/GI/反射/介质 | domain、layoutEpoch、geometryEpoch、transformEpoch、OMM/opticsEpoch、immutable bindings、段偏移；无单个特性的私有场景 |
| C4 HitClosure | Material compiler → 主表面和二次命中 | 全宽 instance/primitive、材料、重心、几何/着色法线、footprint、切线手性、各瓣粗糙度、介质两侧；可缓存属性不可截断身份 |
| C5 Transport | Light/Medium → 所有光传输核 | 单位、光谱近似/色域、灯源 ID、功率或辐射度、PDF 测度、visibility、介质段、响应世代；每条贡献有且仅有一个归属 |
| C6 SignalHistory | effects → reconstruction | scene-linear radiance、preExposure、signalId、surface/hit motion、有效质量、时间戳、分项 epoch、空间与角域支撑；未知不入历史 |
| C7 Evidence | GPU 和宿主 → Gate | 代码/资产/参考/相机/设备/开关 hash、实用分支、真实计数、capture domain、延迟/失败/未解决；缺项 INVALID |

建议 WGSL 数据布局示例，使用 u32 槽保证布局稳定。避免在 WGSL storage 中把 vec3 当紧凑 12 B 字段。

~~~wgsl
struct RayPacket {
  origin_tmin: vec4f,
  direction_tmax: vec4f,
}
struct HitRecord {
  instanceOrdinal: u32,
  primitiveIndex: u32,
  baryUV: u32,
  distance: f32,
}
struct QueryResult {
  hit: HitRecord,
  requestId: u32,
  stateAndFlags: u32,
  materialId: u32,
  epochIndex: u32,
}
~~~

RayPacket 和 QueryResult 各 32 B；仅按活跃记录存储，索引队列另 4 B/条，视线起点可重构时可编译紧凑特化。HitRecord 的 packed bary 在高 UV 梯度处须验展开误差，必要时独立高精度流。每个 epoch 的索引空间由不可变映射给出；动态跨帧用全局稳定 ID + generation，不能把 ordinal 当跨帧实体。状态至少有 Hit、ProvenEscape、Blocked、OutsideDomain、MissingPage、TraceBudget、PendingMaterial。透射的 RGB、介质栈与路径吞吐用独立 sidecar。不同 query 类型携带独立自交规则、距离域和 mask。

每个阶段按请求 ID 建互斥终态。工作守恒：accepted = completed + continued + explicitUnresolved，重试不重复计净请求；合成前必须消费 continuation，关键未知为零。实际活跃调度计数与逻辑分支分别导出。无论队列位置、瓦片批次或 shader 后台完成时刻，都不能变更 estimator。

### 3.3 几何、材质、直接光

- **保留 VG 与 Native。** `ViewGeometryExecution.ts:3572`、:3707 已有 GPU 遍历、间接路由和 SW/HW 分工。不要仅因 MRT 16 B/px 全面重写 Visibility Buffer。1080p 新增一次 MRT 写读约 66.36 MB；若改 8 B Vis 写读最多先省 33.18 MB，理想外存 0.074/0.173 ms，必须抵消二次属性解码、解析梯度、VT 与分桶成本。先用同一密集 MASK 片段做等价 A/B。保留已证明有消费的最少 G-buffer。
- **禁止过载换几何。** RendererConfig.ts:66、RendererCore.ts:3432、:4774、:4805 的分档、运动和 overflow ×1.5、衰减 ×0.95、上限 8 并非单纯设置 UI。验收锁定输出空间 SSE 与覆盖误差；几何工作超量要重排批次，不能把精度丢失计作“优化”。暴露给用户的公开配置迁移要独立审批。
- **闭包池按需求计数。** `engine/src/gpu/SparseTileClosurePoolAbi.ts:141`、:150 首次 37.5% slab、1% mixed；:557、:598、:842 超量不写，NativeSurface.ts:2935 水位仅增长前两个计数。1080p 一个 slab 初始 777,600 条，每条 16 B；mixed 20,736 条，每条 48 B。输出大于约 419 万像素时 tile 总数可超 65,535；:616 只限列表写，不可将未限制计数直接用于一维 indirect。按 tile 需求前缀或分波 dense spill，临时 arena 不能依赖下一帧修正当前缺材质。每次清漆/发光/双层/mixed 结果与 dense 对照逐身份核对。
- **统一光源注册。** 导入时保留灯的原始类型和单位，唯一函数计算 Φ、面积、发光面数、单/双面、range、IES、投影、源几何与方向。fill 只允许在等价范围内作为积分加速器，而非剥离其身份；雾可按物理体积参与标记选择。显式有限 cutoff 或 castShadow 不满足快速路径就改走完整模型。场景发光面与解析灯若表达同一实体须去重或用有共同测度的 MIS。
- **太阳分工。** VSM 为光空间高复用深度证据，保守全亮/全暗才直接返回，其余进入可见性队列。VsmSettings.ts:83、VsmGeneration.ts:109 的 0.002 rad 滞回在 20 m 约对应 4 cm 一阶横向不确定性；RendererCore.ts:6055 与 FrameProgramLowering.ts:2231 区分缓存和真实方向。以真实方向求光照，扩大缓存不确定区而不是锁太阳。透明、WPO、移动扫掠、太阳盘半影、clipmap 边与未更新页必须纳入。动态四采样按不确定像素统计，不令所有 tile 固定四倍。
- **局部灯抽样。** `engine/src/shaders/lighting/megalights_v2.ts:1798`、:1828 的 128 容量不可按到达次序静默截断；:2006、:2071、:2088、:3205 的 4096 逆概率帽使 p=1/8192 的贡献期望减半（若无补偿）。按块算 proposal 质量，先按块质量选块、再选灯，跨层真实 PDF 相乘；长尾设独立非零支持，固定精度不足时用 f32 或指数缩放。历史只作 proposal，不代替当前遮挡。先验用确定性全灯积分校准。局部 VSM、解析直算、随机光的最终贡献互斥或有严格 MIS。

### 3.4 间接光：同一物理积分，不强行合并高低频表示

**关键选择**：VSM、屏幕命中、CWBVH 是可见性/交点信息；Radiance cache、Oct、SH 是入射辐射近似。命中不证明可直接复用颜色，SH 也不能证明没有遮挡。分开判断两种置信。PrevLit 在 `FrameProgramLowering.ts:2796` 取自 nativeHdr，在焦散、后透明、雾和实体玻璃之前；`sssr_intersect.ts:1176` 从上一帧采样。只有同几何、同光学积分域、角度和光源变化均满足误差约束时才复用，不能把上一帧相机方向的金属高光当成任意反射方向的当前辐射度。

**拟议残差估计器**。每瓣以同一空间点和方向域定义 F(ω)=Li·BSDF·cos，G 是冻结的可积代理；q 是含所有混合分量的真实方向 PDF，p 是在取得当前目标样本之前决定的抽查概率。可用 SH 的解析积分、离散分区的准确积分或按同一组方向构成的有限样本目标。

~~~text
连续形式：I_hat = integral(G) + B/p · (F(ω) − G(ω)) / q(ω)， B ~ Bernoulli(p)
离散形式：I_hat = Σ wj Gj + Σ Bj/pj · wj (Fj − Gj)
条件：对冻结状态有 E[B|ω,state]=p；可能有残差处 p>0、q>0；权重与测度一致。
~~~

离散式仅对给定求积集合无偏，方向离散本身仍要向连续真值检验。不能把未经积分的一次环境 lookup 当 integral(G)，也不能把有偏的命中点 F、未驻留页或被截的负残差“校正”成无偏。残差允许负数，在线性带符号中间量存储，不能直接塞入只表非负的 RGB9E5；最终物理输出仍应非负，不能靠最终 clamp 掩盖系统偏差。若负尾与方差成本过大，优先使用完整重要性采样或流式分层求积，不强推该估计器。

**预算分配**：按同一输出足迹的预测标准差 σ、独立历史误差和每次查询成本 c，用固定总工作下的 p ∝ σ/√c 作为初值；约束高风险最小支持、探索概率和每个事件的首帧有效样本。σ 必须来自独立先验/上一代加盲抽，不按本次亮度决定留弃。对称残差单独记账。若执行固定大小不放回样本，必须使用真实 inclusion probability，不能直接用 Bernoulli 的公式套已截断的队列。

**生产路由**：

1. 粗糙度连续，优先用窄瓣、投影足迹小、近场几何高梯度或光源角宽小的区域校正；掠射、各向异性和清漆分别计算。0.235/0.35/0.62/0.86 是现状对照和扫描点，不是新架构硬阈值。
2. 平滑几何与稳定宽瓣可用 Oct/SH 代理，方向场须绑定空间单元、接收者 ID、可见锥与光源世代。不把纯漫射替代粗糙镜面，不给天空重复乘遮挡。局部/环境和 diffuse/spec 的单独账同步保存。
3. 显式 miss 才能采天，domain exit、budget、页缺失单独续算。当前 `gi_surface_cache_cwbvh8.ts:1202` 除 validRays，`gi_screen_probe.ts:3851` 以有效均值补角度，只有有效性与亮度无关等条件才可靠。两等权方向 0 和 10，仅暗方向有效估 0，仅亮方向有效估 10，目标 5。白炉必须保留，但增加受控缺失方向的黑窗/亮窗互换。
4. 反射先修 `sssr_intersect.ts:1365`、:1376 普通路径 chunk64[31] 被尾参数覆盖，保留独立 tailArgs；普通纹理队列第 253953 条起会出现 off32/off64 不一致。:1453 排序只为局部性。HybridReflectionsRuntime.ts:1837、:2764 以 20%/15% 强制常量和廉价尾批，:2829 发尾批。去掉 :1830–1859 中未遮挡太阳、环境×0.25、置信=1 的替代。常量 fast 只准材料编译器证明属性恒定时走。:1640 pack 与 :2377 encode 的 VT feedback 资格不一致；以一次冻结的有效计划生成 flags、bind group 与 dispatch。
5. 1080p 仅主格点 518400，当前 fast 29×20480、普通 72×8192 各能容纳约 59 万，非任意 DPI 保证。按实际队列容量生成 2D 地址和独立 args，必要时分 tile 多波，不要把每个潜在空批的全部 PSO 链预展开。另验 `refl_hit_light.ts:48` 的 22 bit trace index 在 4K 无交错参考模式下会超 4,194,304，扩大或按波局部化；不能用损坏的 T2 校准生产。

### 3.5 统一事件、时域与介质

当前 `GiDynamicClassifier.ts:886` 对已经动态的物体按单步质心 4 cm、包围盒范围 8 cm 判断宏观运动。同 AABB 内旋转、慢挡板可能没有设置 macro。不能因此声称所有运动都丢了，独立灯、mask、weather 等还有其他路径。GiRenderer.ts:943 检查事件；GiSurfaceCache.ts:1307、:1343 与 :1615、:1722 存在外四步和内四/八步，极稳条件下更新机会可间隔 16/32 个真实帧，非每像素固定延迟。改用实际时间戳、扫掠占用和接收者依赖版本，禁止把缓存 step 当 frame。

`gi_screen_probe.ts:235` 在 1.1M 内部像素切换 div2/4，GiScreenProbes.ts:967 的两份 SH0/SH1/meta 共 80 B/格。720p 对应 230400 格=17.58 MiB，原生 1080p 对应 129600 格=9.89 MiB。不是全部 GI 变慢，但 grid 增 77.8%。按输出误差和边界 tile 选格，细网格只存高梯度残差；维持跨分辨率单调工作量或提供可解释的必要增量。不能恢复低精度旧档只为达到 30%。

- **直接光**：当前帧真实阴影与传播，历史仅对随机残差降噪；灯开关和闪电在受影响区域立即切断旧代。光照不因相机静止而冻结。
- **GI**：逐级记录有效立体角、样本寿命、未解决比例与源项。改变灯/表面/几何/天气时对依赖区域本帧注入与重求，低频剩余误差按真实时间收敛。零帧响应不等于任意高反照密室瞬间达到无限弹稳态，二者分测。
- **镜面**：`sssr_temporal.ts:779` 已有虚像信号，`NativeTaaRuntime.ts:933` 最终却混合物体与虚像速度。仅当两运动差异在像素滤波足迹内或单瓣占优才可近似为一个坐标；其余按稀疏光学残差分别重投影后合成。玻璃要区分前表面、透射目标与反射目标，遮挡身份不一致立即作废。
- **能量与重建**：NativeTaaRuntime.ts:246、:1579 的 k=1 对中性 1 和 9 各半混合得到 3 而非 5；这是局部数学反例，不是全帧暗 40%。:1565 在 guard 完全生效、sample_w=1 时 α≤0.004，对应持续命中时约 173 帧或更长的半衰期。sssr_temporal.ts:765 新暴露还会单侧压峰。以线性均值作能源，感知域负责拒绝不属于该表面的样本、重建细节与显示，保留前后残差图。按可见面和源项分开核算；错误历史不能伪装成信号稳定。
- **介质**：每段使用 Lout=T·Lin+S，串联 (T1T2, S1+T1S2)，按相机至远端顺序。相同共享段合并各 lobe 后只加一次 S，防止每瓣分别生成一次空气散射。主视图与反射的雾段不共享错误路径；preFog 和 postFog 明确标记。玻璃多界面按介质内外 IOR、Fresnel/TIR、Beer–Lambert，薄板解析优化以几何平行度、投影偏移、光学厚度验证，不能靠 5 cm 阈值决定材质定律。
- **天空/天气/植被**：共享太阳光谱近似、云透射、WPO 当前与上次时间、湿度/积雪 closure epoch。FogView.ts:32 三份 RGBA16F 体积为 13.5/21.09/31.64 MiB（不同现有网格）；CloudView.ts:814、:934 stride=4 失效时 raymarch 栅格可放大约 16 倍。将失效与 GI、VSM、上传的同帧交集列为 P2 样本；保留必要全重置，优先取消无关预取与重复注入。不得把新事件挪到下一帧粉饰峰值。

### 3.6 单队列全帧与编译生命周期

| 逻辑阶段 | 本帧产物 | 主要约束 |
|---|---|---|
| 0 事务冻结 | 页发布、变换、TLAS、灯/介质版本、准入 | 每世界一次，视图增量另算；保持同一 command transaction |
| 1 可见性 | VG/HZB、深度、覆盖、运动种子 | 保守剔除与恢复，间接参数写读依赖明示 |
| 2 表面 | 基础 MRT、稀疏闭包、活跃 tile | 只生成有跨阶段消费者的数据，无丢失 |
| 3 直接与场景证据 | VSM 查证、动态例外、光候选、介质场 | 共享有效证据，不能复用不同方向的可见性 |
| 4 查询与光输运 | 分类型 trace、hit attributes、shadow、低频更新、光学段 | 按依赖多波；GI 屏内复用只读有效历史，不建立当帧循环 |
| 5 重建与合成 | 信号级历史、分项总和、透明、物理 tap | 先明确 radiance 与透射定义再决定是否融合 |
| 6 输出重建 | 1×/TSR、独立透明与光学残差 | 时域后绘制的透明必须进入最终 physical_composite，不能写回不透明历史 |
| 7 展示与提交 | 镜头/天气显示、present、证据、fence | 因果上属于光输运的降水/闪电在物理 tap 之前；显示效果在之后 |

八段是依赖审查单位，非八个 GPU pass 承诺。每个变体产出实际 render/compute pass、dispatch、indirect 空批、copy、clear、提交数。GiScreenProbes.ts:1937–2070 的一个 scope 仍含多次 dispatch。以不可省的数据依赖建立 critical path，不用时间戳合并证明消除工作。融合需实测省下的往返与命令税超过新增 spill、占用损失和发散；先同 shader 内容比较，再改组织。

启动状态机：manifest → 必需根数据/共用布局并行 → 第一批可见 PSO → 可交互 bootstrap → requested-state-presented → physically-complete → view-settled。热切记录 requestSerial、committedSerial、首个读到新资源且通过 fence 的 frame。RendererCore.ts:5243 旧快照继续呈现可保留；SolidGlassRefractionPass.ts:759 未就绪返回 false、FrameProgramLowering.ts:3433 回拷背景只能记 bootstrap。profile-s0.mjs:221、:257 的帧计数与队列空闲不证明新画面已生效。场景冷启动同时列导航、下载、解码、构建、PSO 开始/完成、首次完整画面、稳定时刻，不偷换 4/7 s 的编译窗口。

## 4. 实施顺序与退出条件

同一时间只有一项主线进入生产切换。下表先后是依赖，不承诺日历。任何一项失败不靠下游掩盖；每个改动单个可回退机制，稳定后一次迁移消费者并删旧 owner，不维持两套生产路径。

| 顺序 | 完整交付 | 为什么在这里做 | 退出证据 |
|---|---|---|---|
| R0 证据契约 | C1/C7、光域 tap、输入和编译身份、实际工作量、负控 | 当前计量不能做因果判断 | 错设备、错域、空卡、无效开关、删除失败样本必拒；不开全栈长测 |
| R1 不可逆错误 | 反射 args/位宽、闭包容量、玻璃身份/黑场、Alpha、Core8 immutable config | 没有完整数据就无法比较架构 | 边界值无别名、零静默丢失、零无光辐射、相同命中下队列顺序无关 |
| R2 公共世界与驻留 | C2/C3、离线产品、分区查询、静动态段、准入与迁移 | 先移除所有消费者共同的能力断层 | 无 GI 时与有 GI 时，相同查询请求同身份同可见性；动态仅更新脏段；4 GiB 目标场景可容纳证明 |
| R3 材质与直接光 | C4/C5、灯表、VSM 不确定区、MegaLights 估计器、命中点统一 | 后续间接光建立在正确的一跳上 | 同一已知面、同方向、同单位下主像和二次命中闭合；不裁掉长尾灯光 |
| R4 间接输运 | Oct/SH 方向场、粗糙残差、动态事件、反射无廉价尾批 | 可靠一跳后才能看清二跳偏差 | 全粗糙度、黑窗/亮窗、灯阶跃、薄面、白炉、调度重排；完整画面与性能同时通过 |
| R5 介质与时间 | C6、介质段合并、玻璃、云雾、独立光学运动、TAA/TSR 域 | 防止重建掩盖或扩大上游误差 | 黑场、透射、能量脉冲与动态真值齐过；禁止靠锁住历史过门 |
| R6 执行收敛 | 根据信号最终形态拆大树、合必要 pass、PSO 关键路径、热切、全生命期资源 | 每步自 R0 已记成本，不能到这里才做性能；此处收全帧交互项 | 双卡 PSO、实际编译消费、无 spill 证据、带宽/P99 与关闭态齐备 |
| R7 全栈裁决 | 接回既有 M7；不重新定义 M0–M6 为通过 | 禁止以孤立结果替代交叉工作集 | 同一次候选版本、两设备、全部场景、所有硬门完整；缺证不得发布 |

**切换边界**：R1 先建立完整尾批可控参考并消除队列 ABI 错误，R3 提供同义着色，R4 再删除生产降级与旧捷径。若正确实现净成本上升，保持实验候选、列明增量和待收回预算，不能以旧的错误图像作为优化基线，也不能自动批准以性能换质量。PSO 关键集和工作集遥测从第一步同步记录。跨外部 ABI 或验收门槛变更另行确认。

## 5. 证伪实验与全栈发布判定

### 5.1 第一轮实验目录（设计，不代表已运行）

每个高风险方案先用 1–2 个工程日内可完成的单场景 Lab 证伪，**不是每项跑 1–2 天 GPU**。首选 CPU 已知答案，GPU 仅在无法通过静态证明时使用。下表阈值为设计淘汰条件，不放宽既有生产门。严格相等仅针对相同确定性计算和整数身份；浮点结果按事先声明的格式误差及参考置信区间判定。

| ID | 仅改变一个变量 | 最小输入与必须得到的结果 | 否决条件 |
|---|---|---|---|
| K01 | 请求数 | 253952/253953/262144、589824/589825、593920/593921、2²²±1；逐 requestId 对照 | 已接纳请求有任一遗失/重复、普通批被 tail 覆盖、非零 material 无有效 producer |
| K02 | 命中身份 | ordinal 2047/2048/4095/4096/65535，triIdx 2²⁰±1，跨分区复测 | 身份、材质、介质栈不一致或假距离进入有效集合 |
| K03 | Core8 输入 | 默认三消费者，单独切 smooth，再分别换等长内容、异长表、arena generation | 先前 dispatch 结果变化、旧绑定被复用、未变静态段重复搬运 |
| K04 | 实际材质覆盖 | 37.5%±1 像素、1%±1 mixed、全清漆、超 65535 tile；dense 对照 | 首帧缺完整闭包或需要靠下一帧修图 |
| K05 | 玻璃源项 | 全黑后逐次仅开一盏灯/天空；透射 0.5、1，带/不带第二层，雾段解析解 | 无光且清历史时输出非零、重复加雾段 S、物理分账不闭合 |
| K06 | 孔洞 | 单叶片已知 UV/旋转/反手三角，遮住玻璃或光子路径；对照精确 alpha | 已知透明/实心误判，Unknown 未求解，OMM 存在但 shader 未消费 |
| K07 | 相同命中改变无关队列 | 同一随机流，另加远处反射面并重排方向桶、PSO 就绪顺序 | 同一目标被换材质、阴影、环境项或置信度 |
| K08 | 缓存策略 | 同一 ray dump 比热三角、统一紧凑页、冷 continuation；0/10/50/100% 冷率 | 任一近命中丢失、spill 或完整队列成本/峰值两卡无净收益则否决该优化 |
| K09 | 灯数量或角色 | 4/5 fill、128/129/256 同区灯，单独强制 finite range，阳光被挡但弱灯可见 | 灯无支持、切路径使确定性项不等价，随机置信区间不含参考或区间宽到无法判定 |
| K10 | 粗糙度 | 固定 base/coat 分测 r=0.15、0.235、0.25、0.30、0.32、0.35、0.40、0.50、0.60、0.86；窄灯与遮挡跨屏 | 交接有可见断层，逐 ROI 偏差超联合参考不确定性或靠低估方差掩盖 |
| K11 | 缺失方向 | 白炉、黑窗/亮窗互换、保持 valid 数不变 | 总量均匀但方向和局部反弹统计偏移；失效被当成天空 |
| K12 | 场景事件 | 慢门、同 AABB 转动、手电筒开灭、太阳滞回边界、风场、闪电分别触发 | 首个受影响帧没有更新信号；陈旧历史沿用；将尾帧漏记 |
| K13 | 重建输入 | 强弱脉冲、相反运动的两层、透明唯一色标、固定物理速度；原生与放大分测 | 长期线性能量偏移、跨层拖影、错 tap、错尺寸、用残差挑 MV 正负 |
| K14 | 编译 DAG | 保持雾开启，只改共用调用树；单独测试 PSO 合并/顺序 | 转移到后台但首次完整帧不改善；编译下降却额外内存流量或质量回退 |
| K15 | 驻留与切换 | 保留全部场景，分别触发密林可见页峰值、atlas 收缩、TLAS 变换、DPR 改变 | 同帧超额、新旧代覆盖、静默提高 SSE、漏关键页、收敛后仍反复换页 |
| K16 | 测量负控 | 删一个失败帧、设备错配、无效接口、屏蔽 present.input、错一帧光源、空指标 | 任意一个仍能 PASS，整批证据作废 |

**效率纪律**：L0 只做 CPU 解析、ABI、WGSL 展开、必要的点名单测；L1 单问题、单机位、单开关、≤2 分钟，先用固定射线/固定帧与缓存参考，超时为未判定；L2 每模块一次闭合；L3 仅明确授权后跑。测前写假设、预期、预计时长和字节。GPU 单任务串行，检查 nvidia-smi、时钟、温度和余量；超过 1 分钟后台并设超时。两次连续否证就停，回到源码。平时只留汇总、异常 ROI 和少量关键帧，真值缓存只在完整身份一致时复用。

### 5.2 计量工具必须先修的缺口

- `tools/diagnostics/integrated-audit/capture-integrated.mjs:657` 调 setRenderScale?.，当前 RendererCore.ts:3421 接口是 setResolutionScale。不能以可选空调用验证成功；读回 resolutionEvidence 和目标 generation，:675 不能用任意非 0.67 都映射 quality 的办法表达连续比例。对照只改 scale，锁 SSE、全套 feature 和曝光。
- `integrated-audit/analyze-audit.py:221` 用残差挑速度方向；:646–659 用 0.67 的 MV/深度/ID 评另一档，:721–726 共用参考序列。用已知平移定 ABI，分档重建到相同输出域；曝光锁定一份物理参考，分离自动曝光响应与照明误差。参考不得使用被评引擎输出拟合增益。
- `integrated-audit/render-cycles-batch.py:219` 启用 adaptive + OIDN、关焦散和 volume bounce，不是 `tools/diagnostics/oracles/t1-cycles/index.mjs:41`。快速参考只用于定位。compare-renderers.mjs:47 默认一粒种子，:384 需显式 reference；八粒种子不由文件名或 judge 字样保证。
- `tools/diagnostics/gsr1-gate.mjs:20`、:70、:184、:198 允许 9.4/9.1、差 0.3、第二卡 pending；`validation/labs/proving-ground/pg-range-temporal-tsr/thresholds.json:18` 则为 9.6/9.45、差 0.15。先区分 Live/T2 和 Live/Cycles，不在异域比较松紧；同域有更严门时从严，两档 Live/Cycles 均需 ≥9.50。缺第二设备不得生成总通过。
- `tools/diagnostics/roofline-ledger.mjs:312`、:377 指定 profile 又独立请求 adapter，须以渲染设备快照绑定校准；:420 把预算作活跃格数、:437 用 settle≥4 猜棋盘，实际 GiScreenProbes.ts:1442 需静止≥8 且无 reset/response。roofline-model.mjs:172 仍按 spp 推 div，720p 会把 230400 格当 57600；:642 固定比例计 HitLight，前缀还可能覆盖 Overflow。应按稳定 scope ID、variantId、dispatchId、frame serial 连接计数。
- 拆分诊断位。`HybridReflectionsRuntime.ts:1721`、:1747 将 clearcoat-overflow 设为 16384，sssr_temporal.ts:260、:620、:876、:1791 却另控制双线性、两瓣运动及 cone；OpaqueDeferredLightingPass.ts:4192 又改变合成。旧开关无法归因。另有 opaque_deferred_lighting.ts:4086 默认 single_ao 不消费 :4105 的 contact_strength，不能以配置值 0.4 证明已改变 diffuse。用有源像素证明真实消费，不只核对开关写入。

### 5.3 M7 不可分割的发布证据

承接 `docs/modules/M7-full-stack-dual-gpu.md:34`、:42–56，不更改已有正式门。最新目标要求两卡同场景达标，采用两卡各自的绝对硬门，不以抽测另一张卡代替。下列项目缺失为 NOT_RUN 或 INVALID，测出不达为 FAIL，只有全交集成立才 PASS。

**身份**：提交和 dirty 文件内容指纹、场景 manifest 和 cooker、实际材质、受测 PSO hash、设备及实际 clocks/driver、浏览器、features/limits、输出/内部网格、jitter/seed、物理相机和快门、动画时间、天气、材质和灯光 epoch、预曝光与显示变换、参考实现版本与实际采样设置。每帧记录 requested/committed 和真正消费路径。原始缺帧、超时、重复帧、错误和失败图均不能过滤。参考变化必须重新定锚。

**场景**：专属全栈融合场景 + pg-lighting-parity 六机位 + Sponza + Bistro + 2.07M Dense Forest（风场和 200 m）+ Winter Storm/Weather Showcase。hello-standard 和 pg-range-m1-m4-showcase 为快速回归与干扰定位，不替换正式验收。留一组未用于调参的相机和光源。相同场景做原生/0.67、双卡及相同事件时刻对照。

**物理与感知**：

1. T0 解析交点与解析光、T3 单弹/多弹白炉 1.000±3% 且无系统增益、黑箱零源；OpenPBR 1.1 五项闭合 ≤0.1%，按正式项名、每材质族、每分量、线性 RGB 同像素域统计。分母接近零用事先按格式和自噪确定的绝对量，禁止删除黑像素或用亮区抵消暗区。分量和闭合是内部守恒，不是相对 Cycles 每像素误差 0.1%。
2. T1_JUDGE 以独立原生 Cycles、8 个不同种子、每种子 1024 主 spp、禁去噪/自适应停止、焦散开、Filter Glossy=0。核实际导出、bounce 与光路；线性合并后再统一显示。用两半种子与更深反弹检查参考自噪、通量、镜面/焦散尾项；若不足，补参考或标不确定，不降门。复用引擎天空的版本不能认证天空本身。T2 引擎零摊销只拆近似与重建误差，不能替代 T1；仅在线性对齐域用 E−C=(E−U)+(U−C)，JOD/FLIP 不相加。
3. 静态逐机位、连续真实 60 Hz 动态逐序列独立 JOD≥9.50，LDR FLIP 均值、中位数各≤0.05，FLIP<0.1 覆盖≥90%；保留逐帧最差、材质 ROI、薄边和高光轨迹而非只看平均。14 项正式现象键逐项有实图、热图、1:1 与 4× 裁片及自动判据，任何明显瑕疵否决。T1 视频每帧有同时间参考，不能锚帧补间冒充。原生/0.67 G-SR1 差≤0.15，时间净省≥30%，跨卡光学差按既定 ≤0.005 FLIP 另验。远景 Alpha 覆盖率 0.95–1.05× 外，再测投影阴影透过率与方向辐射。

**性能与寿命**：

- P1 每个真实 pass 建立 T_floor ≥ max(最少外存字节/BW、最少 L2 字节/BW_L2、FP32/FP16/整数与特殊函数必需工作/相应可达吞吐、纹理工作/可达吞吐)。同一物理管线争用要分组，不把峰值当可同时达到。因果依赖阶段可累加各自必需地板，能重叠的按关键路径建模；实测空批和屏障税单列，不能把现有冗余加进分子抬高 η。分别报理论硬件下限、同机可持续校准、软件查询经验预测；严禁混成一个 floor。按逐帧配对后求分位，不能用各 scope 中位数之和替代整帧。零未建模 scope，零无解释主要差额，按既有模块效率门；无 Turing spill/驻留计数证据标未证，不用 AMD ISA 代理认定 NVIDIA 通过。
- P2 两卡分别 300 帧连续甩镜、灯和刚体、VG/VSM 失效及组合事件；2060S P99/P50≤1.50、Max/P50≤2.00；1650 Ti ≤1.65、≤2.20；historyStormCount=0。另列重复事件窗、首帧响应、最大绝对耗时与工作量，防止把 P50 一起拖慢刷比例。GPU 时钟、CPU 编码、Dawn 提交/排队和画面呈现间隔分开；不以每帧等待 GPU 的测法代替真实 pacing。
- P3 Bistro Fresh Profile 完整冷 PSO 窗 ≤4.0/7.0 s；不得用 gi=0 或缓存重放替代。另报首次真实画面、view-settled、下载/烘焙和热切首帧/完全生效。不能用两帧旧快照冒充新状态。
- P4 两卡 10 分钟漫游无漏、无换页与无归属资源，4 GiB 稳态≤3.5 GiB，峰值含旧新代和在途，特性开关逐项 0 额外 pass/byte。WebGPU 逻辑账不等于 OS 物理显存，需宿主驻留与换页佐证；缺证不得写零换页。关闭效果不得破坏其他特性的必要查询能力。
- P5 物理、感知、时域、视觉全部通过。禁止将相对改善、编译完成、单个模块、单帧或单卡 PASS 上推为全栈 PASS。全部结果由自动证据与执行方视觉自审负责，不另设等用户肉眼放行。

**交互项与复验成本**：固定场景同一状态，测 A、B、A+B、共同基线，I=T(A+B)−T(A)−T(B)+T(0)。优先 GI×反射、玻璃×雾、太阳×WPO、VT×命中、冷 PSO×发布、DPR×退休。交互不是天然冗余，需用 counters 区分真实新增光路与重复工作。性能变化使用同设备同条件串行 ABBA、配对分布和不确定度；净胜必须超出噪声且无任何分项、绝对目标与长尾退化。每次只重算受影响的因果切片；正式全栈闭合另行授权。

## 6. 最终取舍

| 保留 | 重构 | 删除或合并 |
|---|---|---|
| FrameGraph、Native execution bins、VG、VT、可追溯的 OEG 页 | 统一准入、离线产品合同、稀疏闭包、世界分区 | 静默缺页、按过载自动改几何、按容量丢材质 |
| CWBVH、VSM、Oct/SH、屏幕复用、单独介质积分 | 统一场景查询、灯表、命中属性、控制变量残差、事件世代 | GI 对全局求交的独占、按队列名次降级、伪命中、伪辐射、无补偿截断 |
| 帧事务、编译队列、两类重建拓扑、有效历史 | 编译树、时域信号、抓帧域与双卡门禁 | 回退帧冒充完成、无证据代理计量、用单一开关改变多套算法 |

**最终结论**：当前最有把握的收益来自恢复身份和工作守恒、消除无物理依据的源项、拆开查询与 GI 的准入耦合，以及处理介质/缓存的重复代码树。射线采样、缓存压缩和时域切分仍是带否决条件的设计候选。两张卡能否在全部指定场景同时取得目标画质、吞吐、加载与驻留，必须由 R7 的同版本证据回答；本报告不把可行性推算写成已经达标。
