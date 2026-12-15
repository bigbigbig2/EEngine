---
state: history
---

我把 `docs/research/` 下的六份研究报告放在一起，重新沿当前源码核对了一遍，也专门读取了 Carbon 当时使用的另一个工作树。

我的判断是，**这些报告值得合并，但不能直接拼接成终局提案。** 它们的互补性相当好，同时也存在一些相互矛盾的源码判断、缺少证据的根因归属，以及数量级错误的性能推导。

尤其是软件光追、MegaLights、Visibility Buffer 这三个最昂贵的架构决策，如果照其中某些报告直接开工，可能几个月后才发现底层假设无法成立。

这次交叉审查过程中，我还发现了几处之前各份报告都没有充分指出的具体源码问题，包括 **ReSTIR 在 65 灯以上存在两处光源索引错读、GI 超过实例容量后可能持续失活、GI 脏区被静默截断、精确查询栈容量差一项，以及 Roofline 的计时 Scope 与实际工作量错配**。

这些问题应该优先于部分范式跃迁处理。

全程只读，没有修改仓库，没有启动 GPU、Chrome、Blender，也没有运行测试。下文的数字来自源码推导、数学复算或明确标注的报告假设。

---

# 一、先评价各份报告

目前目录中有以下六份研究报告。你提到的 OPS 在目录里没有独立署名文件，我暂时把日期命名的终局总审称为「终局总审」，其余三份日期命名的文档按专题称呼，避免误认作者。

| 报告 | 我的评价 | 最值得吸收的内容 | 最大问题 |
|---|---|---|---|
| [终局架构总审](<D:/code/EEngine - 副本/docs/research/2026-12-12-endgame-architecture-review.md>) | **综合架构第一** | 全局依赖关系、估计器、三层可见性、跨模块 ownership、证伪体系 | 部分生产分支识别错误，吞吐预算不自洽 |
| [Carbon](<D:/code/EEngine - 副本/docs/research/carbon.md>) | **物理机制与创新方案第一** | OpenPBR、植被微薄片、双瓣反射、曲率重投影、天气材质、非线性偏差 | 多处把假设当成已证实根因，性能预测过于乐观，部分 ABI 写错 |
| [GPT6A](<D:/code/EEngine - 副本/docs/research/gpt6a.md>) | **底层正确性与保守演进方向突出** | 哈希删除断链、UNKNOWN 估计偏差、ReSTIR 权重、流送控制、资源生命周期 | 我上一版的部分 ABI、显存口径和实际生产路径判断需要纠正 |
| [诊断与 Roofline 专题](<D:/code/EEngine - 副本/docs/research/2026-12-12-diagnostics-truth-and-roofline.md>) | **源码级诊断可信度最高** | 速度 AOV、T2 历史污染、闭合恒等式、失败位姿逃逸、测量自检 | Roofline 自动门禁部分因后续提交已经过时 |
| [时域超分专题](<D:/code/EEngine - 副本/docs/research/2026-12-12-temporal-upscaling.md>) | **生产路径识别最准确** | Native TSR 实际执行链、运动历史上限、透明层、超分真值定义 | 有效样本数量推导过度简化，部分因果关系还需证伪 |
| [天气与环境专题](<D:/code/EEngine - 副本/docs/research/2026-12-12-weather-and-environment.md>) | **环境光传输架构最完整** | 云影与 GI、Froxel、湿润积雪空间场、统一环境辐亮度 | 个别影响范围说得太绝对，部分模型仍是候选 |

如果让我指定最终提案的来源权重，我会这样安排：

| 最终提案章节 | 主要采用 | 补充或纠错 |
|---|---|---|
| 全局架构与模块依赖 | 终局总审 | GPT6A |
| 测量体系 | 诊断专题 | Carbon、GPT6A、本次复核 |
| 软件光追底座 | 终局总审 | Carbon、GPT6A |
| GI 多跳与光照估计 | 终局总审、Carbon | 本次源码复核 |
| 材质与 BSDF | Carbon | 天气专题、终局总审 |
| 反射 | Carbon | 终局总审、当前 M4 源码 |
| 超分 | 超分专题 | Carbon 的估计器分析 |
| 天气 | 天气专题 | Carbon |
| 植被 | Carbon、终局总审 | 现有 G2 工作线 |
| 显存与运行时 | 终局总审 | GPT6A、本次资源复算 |
| 证伪实验 | 终局总审、诊断专题 | 重新计算硬件门槛 |

**没有任何一份报告可以原封不动成为最终设计。**

---

# 二、为什么几份报告之间会出现矛盾

首先有一个版本问题。

我实际核对了三个代码基线。

| 基线 | 实际内容 |
|---|---|
| `a774b091` | Cycles 分项、视频 JOD、T0 体积诊断升级 |
| `a3cfe994` | 新增自动 Roofline、P2、P4 和 ABBA 账本，当前主工作树 HEAD |
| `1d9f44da` | Carbon 所在 M8 工作树，额外包含 VSM 和流送优化 |

Carbon 的工作树仍然存在：

`D:\code\EEngine-worktrees\m8-roofline-tail`

我直接对照了两个工作树。

Carbon 工作树包含独立的 M8 修改，当前主工作树包含正在进行的 M4 反射和 GI 修改。两者的生产着色器已经存在明显差异。

例如：

| 机制 | Carbon 所见版本 | 当前 M4 工作树 |
|---|---|---|
| VNDF trim | 0.20 / 0.45 / 0.70 | 0.25 / 0.65 / 0.88 |
| 清漆反射 | 顶层清漆优先 | 增加底层反射近似恢复 |
| GI 命中材质 | 较简化 | 新增有效 F0、roughness、coat 信息 |
| World SDF 命中 | 原有回退 | 加入 cone footprint、方向性镜面光照 |
| VSM 高密实例预算 | 已有 M8 自适应预算 | 主工作树仍是旧分配方式 |
| 自动 Roofline | 已存在 | 已存在 |

所以部分差异确实是代码演进造成的。

不过，下面有些冲突在两个工作树都能直接复现其源码依据，属于报告自身判断问题。

---

# 三、所有报告真正达成的共识

我认为这部分可以直接作为最终提案的架构前提。

| 共同判断 | 终局总审 | Carbon | GPT6A | 本次裁决 |
|---|:---:|:---:|:---:|---|
| 现有 SDF 无法完整表示薄面、镂空和动态几何 | ✓ | ✓ | ✓ | 成立 |
| 精确三角形查询需要重设计 | ✓ | ✓ | ✓ | 成立 |
| 近场 BVH + 远场 SDF 值得优先研究 | ✓ | ✓ | ✓ | 成立，性能待证 |
| GI 与反射应共享查询基础设施 | ✓ | ✓ | ✓ | 成立 |
| 多处亮度相关过滤可能造成能量偏差 | ✓ | ✓ | ✓ | 成立 |
| 当前材质闭包不足以全面对齐 Cycles | ✓ | ✓ | ✓ | 成立 |
| 海量光源需要解决统一可见性 | ✓ | ✓ | ✓ | 成立 |
| 4 GiB 设备缺乏跨系统显存仲裁 | ✓ | ✓ | ✓ | 成立 |
| 天气和间接光缺乏统一物理定义 | ✓ | ✓ | ✓ | 成立 |
| 当前真值体系存在测量盲区 | ✓ | ✓ | ✓ | 成立 |
| 全面删除 MRT | ✓ | 部分 | 反对直接删除 | 尚无足够证据 |
| 全面替换 ReSTIR DI | 条件支持 | 强支持 | 保守演进 | 尚无足够证据 |
| 统一所有时域历史 | 倾向支持 | 强支持 | 部分支持 | 需要重新定义 |

这些共识说明你目前的整体架构方向具有合理基础。真正需要重新审视的是各个模块之间共享的物理事实、几何表示、采样概率和生命周期。

---

# 四、逐项源码裁决

## 4.1 时域超分究竟跑的是 FSR3 还是 Native TSR？

**超分专题判断正确。Carbon 和我上一版报告对此描述不够准确。**

当前源码入口：

`engine/src/render/program/FrameProgramLowering.ts:2906`

```ts
if (temporalPolicy === "native" || temporalPolicy === "upscale") {
  reconstructedRadiance = graph.withStage("native-taa", "NativeTaa", () =>
    initial.nativeTaa.addToGraph(
```

继续往下走：

- `engine/src/render/ViewRenderState.ts:113` 创建 `NativeTaaRuntime`。
- `engine/src/render/temporal/NativeTaaRuntime.ts:2053` 进入两遍 Native TSR。
- `engine/src/render/temporal/NativeTaaRuntime.ts:2190` 执行 NativeTSR accumulate。
- `engine/src/render/program/FrameProgramLowering.ts:3351` 决定 RCAS。

独立的 `Fsr3UpscalerRuntime` 在生产调用链中没有实例化，我找到的实例化主要来自 oracle 和测试。

实际结构是：

```mermaid
flowchart TD
    A[Native HDR] --> B{Temporal policy}
    B -->|1.0x| C[Native TAA]
    B -->|低于 1.0x| D[Native TSR Prepare]
    D --> E[Native TSR Accumulate]
    C --> F[Separate Translucency]
    E --> F
    F --> G[降水与后处理]
    G --> H[Present / RCAS]
```

另一个容易误导分析者的地方：

`engine/src/render/pipeline/RendererCore.ts:2913`

```ts
fsr3Generation: state.nativeTaa?.generation ?? 0,
```

部分指标仍然叫 `fsr3Generation`，实际读取的是 Native TAA。

### 对最终提案的影响

1. 生产超分应该直接审计 Native TSR。
2. FSR3 保留为独立对照算法，有价值。
3. Carbon 所提的「删除两套同时驻留的生产超分历史」缺乏源码依据。
4. 不能预先把删除 FSR3 文件算作生产显存或 GPU 收益。

### 超分专题也有一处需要修正

其推导认为：

\[
N_{\mathrm{effective}}\approx 0.67^2\times4.5\approx2.0
\]

这个计算能描述运动时的采样压力，但不能直接当成有效独立样本数。

真实代码还包含：

- `sample_contrib`
- `effective_activity`
- `moving_floor`
- `reactive`
- `flicker_damp`
- 历史裁剪与邻域重建

证据见 `engine/src/render/temporal/NativeTaaRuntime.ts:1273-1301`。

对于独立同分布输入和固定 EMA 权重，方差等效样本数应为：

\[
N_{\mathrm{eff}}=\frac{2-\alpha}{\alpha}
\]

对于实际 TSR，还应考虑跨帧相关性和重投影误差。

**裁决：采用超分专题的生产路径判断和 T-SR0/T-SR1/T-SR2 真值体系，保留其 R1–R8 为候选根因，暂不认定 R1 已经是主因。**

---

## 4.2 Carbon 对 Q12 全画面暗 4% 的分析是否成立？

这里必须仔细讨论，因为它很可能影响你对整个光照系统的判断。

### Carbon 找到了真实存在的数学偏差

源码：

`engine/src/render/temporal/NativeTaaRuntime.ts:110`

```wgsl
return clean / (1.0 + max3(clean));
```

随后在经过压缩的空间混合历史：

`engine/src/render/temporal/NativeTaaRuntime.ts:691`

```wgsl
let resolved_ycocg = mix(clipped_history, filtered_ycocg, alpha);
```

对单通道灰度情况：

\[
T(L)=\frac{L}{1+L}
\]

\[
T''(L)=-\frac{2}{(1+L)^3}<0
\]

因此对于固定正权重的平均：

\[
T^{-1}(\mathbb E[T(L)])\leq \mathbb E[L]
\]

这确实存在 Jensen 负偏差。

终局总审和 Carbon 在这个数学判断上都成立。

### 但 Carbon 直接认定 Q12 的根因，证据不足

Carbon 在 `carbon.md:47` 中假定：

\[
\mu=0.25,\qquad \sigma/\mu=0.45
\]

代入二阶近似得到：

\[
\frac{\Delta L}{L}
\approx-\frac{0.25\times0.45^2}{1.25}
=-4.05\%
\]

数学计算正确。

问题在于这两个输入没有来自六个实际机位的逐像素线性 HDR 样本统计。

我保持均值不变，换几种假设：

| 预曝光均值 μ | 相对标准差 | 二阶近似暗化 |
|---:|---:|---:|
| 0.25 | 5% | 0.05% |
| 0.25 | 10% | 0.20% |
| 0.25 | 20% | 0.80% |
| 0.25 | 30% | 1.80% |
| 0.25 | 45% | 4.05% |
| 0.25 | 60% | 7.20% |

只要输入方差可自由选择，就可以拟合很多历史误差。

而且真实实现使用 `max3(RGB)`、YCoCg、Catmull-Rom、历史裁剪和动态权重，二阶标量公式只能隔离其中一种机制。

### 更关键的是，Q12 的测量跨越了多个阶段

`term_total` 在延迟光照中写出：

`engine/src/shaders/opaque_deferred_lighting.ts:4637`

而 `linear_hdr` 来自：

`engine/src/devtools/EcpAuditReadback.ts:1479`

两者的路径是：

```text
term_total
    ↓
Native HDR
    ↓
Ground Cover / Impostor
    ↓
环境、大气、雾、OIT 合成
    ↓
Native TAA / TSR
    ↓
linear_hdr
```

因此：

\[
\frac{L_{\mathrm{linear\_hdr}}}{L_{\mathrm{term\_total}}}
\]

混合了多个阶段的贡献。

现有设计文档仍然把 Q12 标为待归因。见 [光照架构评审 §10.8](<D:/code/EEngine - 副本/docs/design/eengine-lighting-shading-architecture-2026-12.md:570>)。

### 我对这项的最终裁决

- Jensen 偏差存在，已能数学证明。
- 它对 Q12 的实际贡献比例尚未证明。
- Carbon 的 4.05% 是一个参数化推算。
- 将所有累积改成线性，也不能自动保证无偏，因为历史裁剪和样本相关权重仍会改变期望。

最终提案应要求增加真正的阶段内读出：

\[
L_{\mathrm{surface}}
\rightarrow L_{\mathrm{environment}}
\rightarrow L_{\mathrm{temporalInput}}
\rightarrow L_{\mathrm{temporalOutput}}
\]

逐段比较同一像素域的能量，再裁决 Q12。

---

## 4.3 终局总审的「静止时域延迟 76 帧」推导是否成立？

**群延迟的推导有参考价值，但后面的方差结论算错了。**

终局总审 `:178` 使用：

- SSSR history weight 上限约 0.926。
- TAA 静止最大历史约 64。
- 串联群延迟得到约 76 帧。

对于两个固定线性 EMA：

\[
a=0.926,\qquad b=\frac{63}{64}
\]

低频群延迟为：

\[
\tau_g=\frac{a}{1-a}+\frac{b}{1-b}
\]

\[
\tau_g=12.51+63=75.51
\]

这个推导成立。

但报告继续把两个滤波器的方差压缩比例直接相乘，得出约 `1/3300`。

第二级滤波器的输入已经是时间相关信号，不能继续套用白噪声输入公式。

两级冲激响应为：

\[
h_k=(1-a)(1-b)\frac{b^{k+1}-a^{k+1}}{b-a}
\]

对于单位方差白噪声：

\[
\frac{\sigma_y^2}{\sigma_x^2}
=\sum_{k=0}^{\infty}h_k^2
\approx0.006537
\]

即：

\[
\boxed{\sigma_y^2/\sigma_x^2\approx1/153}
\]

与报告中的 `1/3300` 相差约 **21.6 倍**。

真实生产滤波器还包含动态 reset、光照事件、shadow unlock 和裁剪，所以 76 帧也不能当成实测响应时间。

源码：

- `engine/src/shaders/sssr/sssr_temporal.ts:472`
- `engine/src/render/temporal/NativeTaaRuntime.ts:671`
- `engine/src/render/temporal/NativeTaaRuntime.ts:1285`

我赞成终局总审提出的**统一时域响应管理**。最终门禁应测实际阶跃响应、首次响应帧、残余能量和恢复时间。

---

## 4.4 直接光 GGX 究竟有没有多散射补偿？

这是终局总审的一处明确源码误判。

报告 `BS-6` 认为直接光缺少 GGX 多散射补偿，只有太阳路径有补偿。

当前源码：

`engine/src/shaders/lighting_brdf.ts:113-125`

```wgsl
let ms_comp =
    vec3f(1.0) + material.specularF0 * (1.0 / ms_e - 1.0);

let specular = direct_fresnel *
    V_GGX_SmithCorrelated(spec_alpha, no_l, no_v) *
    D_GGX(spec_alpha * spec_alpha, no_h * no_h) *
    material.energyCompensation * ms_comp * spec_norm;
```

我还追到了直接消费者。

- `engine/src/shaders/lighting_brdf.ts:227` 调用 `prepare_direct_physical_sphere`。
- `engine/src/shaders/native/native_local_lighting.ts:263` 调用直接光物理着色。
- `engine/src/shaders/restir_di.ts:1602` 调用同一套球光响应。
- `engine/src/shaders/opaque_deferred_lighting.ts:4193` 太阳路径额外使用 DFG LUT 补偿。

另外，Carbon 所在的 M8 工作树也存在相同的 `ms_comp`。

因此，直接光已经有多散射补偿。

### 真正的问题更深

现在实际有多种物理求值方式：

| 消费者 | 实际模型 |
|---|---|
| 太阳直射 | DFG LUT 多散射补偿 |
| 点光、聚光部分路径 | 多项式近似补偿 |
| IBL | DFG LUT + diffuse energy |
| GI 命中 | 有效粗糙度、F0 压缩与简化方向响应 |
| 树冠 | 单独的前向散射、wrap、冠层衰减 |
| 湿润、积雪 | 运行时改写基础材质参数 |

这才是应该解决的问题。

**我支持 Carbon 主张的统一 BSDF 方向。具体机制需要先从当前各分支的差异积分开始。**

不能依据上述源码直接断言「白炉必然漏掉 40%」。

### 我认为比报告里更值得修的一个问题

主表面计算介电 F0：

`engine/src/shaders/native/native_packet_visibility.ts:965`

\[
F_0=\left(\frac{\eta-1}{\eta+1}\right)^2
\]

GI 命中却使用：

`engine/src/shaders/gi/gi_hit_material.ts:87`

```wgsl
let f0Base = clamp(
    mix(vec3f(0.04), min(color, vec3f(1.0)), metallic),
    vec3f(0.04),
    vec3f(1.0)
);
```

直接比较：

| 材质 | IOR | 正确法向 F0 | GI 命中基础 F0 | 相对偏差 |
|---|---:|---:|---:|---:|
| 水 | 1.333 | 0.0204 | 0.04 | 约 +96% |
| 常规玻璃 | 1.5 | 0.0400 | 0.04 | 0% |
| 高折射介质 | 1.8 | 0.0816 | 0.04 | 约 −51% |
| IOR 2.4 介质 | 2.4 | 0.1696 | 0.04 | 约 −76% |

这是按介电基础层公式计算的差距，未包含 coat 和其他层。当前透明材质还会被 GI 材质来源过滤。

即使把反射改成精确三角形命中，只要二次命中仍使用上述简化 F0，镜面看到的材质就与主表面存在系统性差异。

---

## 4.5 Carbon 的水洼粗糙度问题判断正确，而且比它描述的更深

Carbon 在 `:72` 指出：

```wgsl
roughness = 0.024
```

经过 G-Buffer 后会变成 `0.04`。

我确认了这条链。

| 阶段 | 代码 | 限制 |
|---|---|---|
| 天气水洼 | `native_surface_weather.ts:408` | 混合到 0.024 |
| G-Buffer 编码 | `deferred_surface_read.ts:135` | 下限 0.04 |
| G-Buffer 解码 | `deferred_surface_read.ts:139` | 最低 0.04 |
| 太阳 GGX | `opaque_deferred_lighting.ts:4184` | α 最低 0.002 |
| 局部光 GGX | `lighting_brdf.ts:106` | α 最低 0.002 |
| GI 命中 | `gi_hit_material.ts:84` | 最低 0.04 |

因为：

\[
\alpha=\max(r^2,0.002)
\]

所以太阳和部分直接光实际最小有效粗糙度为：

\[
r_{\min}=\sqrt{0.002}\approx0.04472
\]

GGX 在法线方向的峰值满足：

\[
D(1)=\frac{1}{\pi\alpha^2}
\]

对于目标 `r=0.024`：

\[
\frac{D_{\mathrm{current}}(1)}
{D_{\mathrm{target}}(1)}
=
\left(\frac{0.024^2}{0.002}\right)^2
\approx0.08294
\]

理论峰值只剩约 **8.29%**。

这个结果描述理想 GGX 峰值，实际太阳有限立体角和像素过滤会改变最终差距。

Carbon 的关键发现成立，但单独修改 RT1 粗糙度编码无法完成修复。最终方案应同时统一：

- 材质参数域。
- G-Buffer 编解码。
- 直接光 GGX。
- DFG LUT。
- VNDF。
- GI hit evaluator。
- 法线过滤和像素足迹。

---

# 五、软件光追底座，这是最需要重新计算的部分

三份总报告都支持 CWBVH 或簇级 BVH，我也认为这是值得投入研发的方向。

但它们对当前精确查询的认识，以及对替代路径的成本判断，有几处重大偏差。

## 5.1 当前生产是二叉 BVH，终局总审误读成 BVH4

源码：

`engine/src/render/gi/GiSceneLease.ts:492`

```ts
query = await GiSceneQuery.create(
    this.device,
    ...,
    pending.queryBytes,
    undefined,
    this.accounting,
    true,
    false,
    domain
);
```

继续核对签名：

`engine/src/render/gi/GiSceneQuery.ts:307`

```ts
cacheTriangles = true,
wide = false
```

当前生产传入的 `wide` 为 `false`。

BVH4 的构造实现在：

`engine/src/render/gi/GiSceneIndex.ts:134`

它是已有的可选实现。

因此：

| 报告 | 判断 |
|---|---|
| 终局总审 BS-4 | 将可选 BVH4 当成了生产路径 |
| Carbon | 对 WG=1 判断准确，低估了现有直接解码路径 |
| GPT6A | 对生产二叉 BVH 判断准确 |

---

## 5.2 Carbon 所说的 48 B/tri 并非强制常驻

`engine/src/render/gi/GiSceneQuery.ts:250-260`

存在明确的容量判定：

```ts
const canCache =
    cached !== undefined &&
    cacheBytes <= maximumBinding &&
    this.byteLength
        + alignedAllocBytes(cacheBytes)
        + buildUniformBytes <= maximumBytes;
```

超过预算时，生产路径已经支持直接从几何 bank 解码。

因此 Carbon 提出「新增原地 V5 解码来消除所有解压缓存」时，需要认识到这部分能力已经存在。

150 万三角形的缓存理论成本是：

\[
1,500,000\times48
=72,000,000\text{ B}
=68.66\text{ MiB}
\]

不是 72 MiB。

默认 performance query 预算为 64 MiB，quality 为 128 MiB。

`engine/src/render/gi/GiSceneLease.ts:48`

所以在该 150 万三角形示例中，performance 档即使完全没有其他索引费用，也容纳不了整份解压缓存。

---

## 5.3 WG=1 确实有严重问题，但直接改 WG=64 会遇到另一堵墙

当前源码：

`engine/src/shaders/gi/gi_scene_query.ts:523`

```wgsl
var<workgroup> wg_pending_node: array<u32, wgSize * 32>;
var<workgroup> wg_pending_near: array<u32, wgSize * 32>;
var<workgroup> wg_top_node: array<u32, wgSize * 16>;
var<workgroup> wg_top_near: array<u32, wgSize * 16>;
```

每条射线栈成本：

\[
(32+32+16+16)\times4=384\text{ B}
\]

| Workgroup | LDS 栈占用 | WebGPU 默认 16 KiB |
|---:|---:|---|
| 1 | 384 B | 满足 |
| 8 | 3 KiB | 满足 |
| 16 | 6 KiB | 满足 |
| 32 | 12 KiB | 满足 |
| 64 | 24 KiB | 超出 |
| 128 | 48 KiB | 超出 |

终局总审 `K-RT3` 建议直接尝试 WG=32/64。其 WG=64 需要额外协商工作组存储能力或重新设计栈。

Carbon 提出的 32 线程、短栈方向在这里更合理。

但是，WG=1 导致 31/32 SIMD lane 闲置，只能证明存在严重利用率损失，无法直接推出修改后能快 32 倍。射线之间的发散、访存、缓存命中率和工作量分布都会改变结果。

而当前精确查询主要用于少量 Surface Cache birth：

`engine/src/render/gi/GiSurfaceCache.ts:866-875`

- 移动时约 512 条容量。
- 静止排空时最多 2048 条容量。
- 实际执行通过 indirect count 决定。

这个工作负载与未来每帧数十万条反射射线存在巨大差别。

---

## 5.4 Carbon 的 80 B CWBVH 节点实际上只有 64 B

这是直接按 WGSL 内存布局计算的结果。

参见 [carbon.md:186](<D:/code/EEngine - 副本/docs/research/carbon.md:186>)。

| 字段 | 字节 |
|---|---:|
| `p0_and_exp: vec4f` | 16 |
| `base_indices: vec2u` | 8 |
| `child_meta_lo` + `child_meta_hi` | 8 |
| `qlox_qhix: vec2u` | 8 |
| `qloy_qhiy: vec2u` | 8 |
| `qloz_qhiz: vec2u` | 8 |
| `alpha_and_lod_mask: vec2u` | 8 |
| **总计** | **64 B** |

八个子节点每个需要 XYZ 三轴的 min/max，若每个量化端点是 8 bit：

\[
8\times3\times2\times1=48\text{ B}
\]

Carbon 的三组 `vec2u` 仅提供 24 B。

这份布局无法直接表达其描述的全部包围盒。

同时，`inst_slot_20b` 最多提供 1,048,576 个编码，不能直接承载 200 万个物理实例槽位。其描述还没有明确给出完整 cluster identity 的恢复来源。

### 我自己上一稿也有类似错误

[GPT6A:314](<D:/code/EEngine - 副本/docs/research/gpt6a.md:314>) 提出的 `VisibilityRecord8`：

\[
20+20+24+4=68\text{ bits}
\]

超过了 8 B，而且 20 bit 的 instance 同样不满足百万级以上工作负载。我撤回这份具体布局。

当前生产 ABI 实际使用：

- 32-bit instance slot。
- 24-bit descriptor。
- 7-bit primitive。
- 1-bit MRT 标志。

见 `engine/src/gpu/ViewGeometryAbi.ts:178-191`。

三份报告中，**终局总审给出的 32 B RayQuery / 32 B RayHit 结构最适合作为进一步设计的起点**，还需要补齐 generation、domain、UNKNOWN reason 和跨帧身份。

---

## 5.5 两份报告的光追性能预算存在数量级矛盾

这是我最关心的部分。

### 终局总审的矛盾

终局总审 `K-RT1` 提出的 GTX 1650 Ti 近场通过门槛为：

\[
25\text{ Mrays/s}
\]

其目标工作负载为：

- 30% 像素 × 0.5 spp 镜面。
- 全屏 0.25 spp 漫反射。

所以：

\[
N=1920\times1080\times(0.3\times0.5+0.25)
\]

\[
N=829,440\text{ rays}
\]

按照 25 Mrays/s：

\[
T=\frac{829440}{25\times10^6}
=33.18\text{ ms}
\]

但报告要求这一部分在 4 ms 内完成。

实际所需吞吐：

\[
R_{\mathrm{required}}
=\frac{829440}{0.004}
=\boxed{207.36\text{ Mrays/s}}
\]

相差 **8.29 倍**。

### Carbon 的矛盾更大

Carbon `:225` 预计：

\[
10\sim16\text{ Mrays/s}
\]

但 `:289` 又提出：

- 每帧 100–130 万条短阴影射线。
- 追踪耗时约 1.1–1.8 ms。

对应要求：

\[
R_{\min}=\frac{10^6}{0.0018}
\approx556\text{ Mrays/s}
\]

\[
R_{\max}=\frac{1.3\times10^6}{0.0011}
\approx1182\text{ Mrays/s}
\]

| 假设吞吐 | 100 万射线 | 130 万射线 |
|---:|---:|---:|
| 10 Mrays/s | 100 ms | 130 ms |
| 16 Mrays/s | 62.5 ms | 81.25 ms |
| 25 Mrays/s | 40 ms | 52 ms |
| 100 Mrays/s | 10 ms | 13 ms |
| 250 Mrays/s | 4 ms | 5.2 ms |
| 500 Mrays/s | 2 ms | 2.6 ms |
| 1000 Mrays/s | 1 ms | 1.3 ms |

Any-hit shadow 和 closest-hit reflection 确实可能有显著吞吐差异，但必须分别建模，Carbon 没有给出足以支持这个跃升的证据。

### 用带宽再次检查

假设每条实际穿透 DRAM 的字节数分别为：

| 有效 DRAM 字节/ray | GTX 1650 Ti 理论带宽上限 | RTX 2060S 理论带宽上限 |
|---:|---:|---:|
| 88 B | 2182 Mrays/s | 5091 Mrays/s |
| 256 B | 750 Mrays/s | 1750 Mrays/s |
| 512 B | 375 Mrays/s | 875 Mrays/s |
| 1024 B | 187.5 Mrays/s | 437.5 Mrays/s |
| 2048 B | 93.75 Mrays/s | 218.75 Mrays/s |
| 2600 B | 73.85 Mrays/s | 172.31 Mrays/s |

这些是纯带宽上界，尚未支付三角形求交、量化解码、分支发散、压栈、排序、MASK 采样以及队列成本。

Carbon 的 `<88 B/ray` 需要极高的缓存复用率。单个 CWBVH 节点已经是 80 B，能否达到必须由真实访问分布证明。

**我的最终裁决：批准混合软件光追作为优先研究方向。暂缓将 CWBVH8 确立为全面主路径，更不能提前承诺百万条软件阴影射线成本。**

应该分别评估以下工作负载：

1. 短程不透明 any-hit。
2. 短程 MASK any-hit。
3. 镜面 coherent closest-hit。
4. 中粗糙 glossy closest-hit。
5. cosine diffuse incoherent。
6. 动态 TLAS refit 与重建。

这六种负载的最佳数据结构可能不同。

---

# 六、Visibility Buffer 三种路线，到底谁更合理？

这是三份报告分歧最大的地方之一。

| 方案 | 终局总审 | Carbon | GPT6A |
|---|---|---|---|
| 大三角 | 写 VisBuffer | 写 VisBuffer | 继续 HW MRT |
| 微三角 | SW VisBuffer | SW VisBuffer | SW VisBuffer |
| 材质求值 | 统一 Compute | 统一 Compute + 2D Tile | Hybrid |
| G-Buffer | 尽量删除 | 保留紧凑 MRT | 保留 Split MRT |
| 直接光 | 尽可能融合材质 | 延迟光照 | 延迟光照 |
| Binning | 复用现有系统 | 新建 Tile-Bitmask | 现有系统 |

## 6.1 Carbon 对现有分桶结构有一处明显误判

Carbon `:116` 认为：

> NativeExecutionBins 把像素随机散射到一维数组，导致相邻 lane 来自屏幕随机位置。

我沿 WGSL 追踪后发现，现役已经存在专门的 8×8 空间组织。

`engine/src/shaders/native/native_execution_bins.ts:325-345`

```wgsl
uniform_dest = queue[...] + tile_slot * 64u;

let px = (tile % settings.tiles_x) * 8u + (lane & 7u);
let py = (tile / settings.tiles_x) * 8u + (lane >> 3u);

let dest = uniform_dest + lane;
```

对 uniform material tile，64 个 lane 的确来自同一个 8×8 屏幕瓦片。

只有 mixed tile 会进一步进行局部 hash 和紧凑散射。

因此 Carbon 所提 2D Tile Compute 仍有改进空间，主要收益应该从 mixed tile、重复解码和不同 Program 的编译成本中寻找。

不能预先假设整个生产 Compute 材质路径已经失去 2D 局部性。

## 6.2 终局总审的纯 VisBuffer 直出存在消费者缺口

总审建议删掉 MRT，P3 直接写 HDR，保留一个 4 B ClosureHeader。

但现有直接消费者：

| 消费者 | 必需数据 |
|---|---|
| GI Screen Probe | RT2 法线和几何信息 |
| SSSR | RT1 roughness、RT2 normal、RT3 coat |
| ContactAO | 深度、法线 |
| ReSTIR DI | RT0 diffuse、RT1 F0/roughness、RT2 normal |
| Temporal classification | identity、roughness、reactive |
| 诊断 | 材质分项和中间信号 |

源码：

- `engine/src/render/program/FrameProgramLowering.ts:1688`
- `engine/src/render/program/FrameProgramLowering.ts:1823`
- `engine/src/shaders/opaque_deferred_lighting.ts:2005`

如果删除所有 MRT，必须回答这些消费者改为怎样获得数据。

尤其是总审 `:411` 的 ClosureHeader 只包含 lobe mask、ext offset、flags。它无法独立恢复同一个像素的完整 normal、roughness、albedo 和 F0。

由此产生的额外材质重算和采样，尚未进入总审的 47 B/px 成本。

## 6.3 还有一个容易忽略的身份问题

当前硬件 indexed MRT 路径在：

`engine/src/shaders/native/native_packet_visibility.ts:416`

```wgsl
let vis_key = view_geometry_key_encode(
    fragment.identity.x,
    fragment.identity.y,
    0u
);
```

这里 primitive 写的是 0。

因为后者依赖硬件重新绘制和固定功能插值，现役结构可以成立。

如果迁移到全 Compute 材质，就必须恢复真实 primitive identity。

这涉及：

- HW indexed drawing 的 primitive 映射。
- Clip 后的 primitive 顺序。
- 变长间接绘制分桶。
- 解析 barycentrics。
- 索引重排。
- 双面和镜像变换。

Carbon 的单 `r32uint` VisBuffer 需要额外的 frame-local indirection table，才能容纳这些身份。

## 6.4 真正的字节账

在 1920×1080 下：

| 产品 | B/px | 驻留 MiB | 1650 Ti 单趟冷读或写 | 2060S 单趟冷读或写 |
|---|---:|---:|---:|---:|
| Visibility | 8 | 15.82 | 0.0864 ms | 0.0370 ms |
| Depth | 4 | 7.91 | 0.0432 ms | 0.0185 ms |
| RT0+RT1 | 8 | 15.82 | 0.0864 ms | 0.0370 ms |
| RT2 | 8 | 15.82 | 0.0864 ms | 0.0370 ms |
| RT3 | 16 | 31.64 | 0.1728 ms | 0.0741 ms |
| HDR | 8 | 15.82 | 0.0864 ms | 0.0370 ms |

RT3 是完整分辨率分配，虽然有些路径只访问扩展像素。

`engine/src/render/surface/NativeSurface.ts:344-356`

假定扩展材质只有 10% 像素，并且成功设计出无需全屏预留的紧凑动态分配：

\[
B_{\mathrm{RT3,sparse}}
=0.1\times16+4
=5.6\text{ B/px}
\]

这里 4 B 是全屏 offset header。

理论驻留节省：

\[
(16-5.6)\times2073600
\approx20.57\text{ MiB}
\]

但还需要支付 prefix sum、索引访问和容量处理。

### 我的裁决

我不会直接选择三份方案中的任意一份作为最终实现。

**推荐先采用 Hybrid Visibility + Thin Surface Products + Sparse Extended Closures。**

既保留硬件大三角插值的收益，又删除不必要的全屏扩展产品。

纯 VisBuffer 直出作为竞争方案，必须在实际消费者完整接入后进行对照。

历史上纯 MaterialDepth 已有否决记录，见 [主渲染链性能账本](<D:/code/EEngine - 副本/docs/performance/main-chain.md:53>)。新路线需要明确说明改变了哪些导致历史失败的前提。

---

# 七、GI 和反射，几份报告还遗漏了哪些关键事实？

这部分是本次交叉审查中最重要的发现。

## 7.1 GI 超过 65,536 个实例后可能持续失活

当前 GI 存在硬限制：

`engine/src/shaders/gi/gi_scene_query.ts:20`

```ts
export const GI_SCENE_INSTANCE_LIMIT = 65536;
```

World SDF 的判断：

`engine/src/render/gi/GiWorldSdf.ts:466`

```ts
if (generation.source.count > GI_SCENE_INSTANCE_LIMIT) {
    this.instanceOverflowGenerations++;
    return;
}
```

GI 激活判断：

`engine/src/render/gi/GiRenderer.ts:359-366`

```ts
const worldReady =
    ...
    this.worldSdf.instanceOverflowGenerations === 0;
```

我再次搜索了整个生产源码。

这个计数器在初始化时为零，超过上限后递增，同一个 owner 内没有找到恢复为零的赋值。

由此可推导：

```text
当前场景 50,000 个实例
    ↓
GI 正常
    ↓
流送进入 70,000 个实例
    ↓
instanceOverflowGenerations > 0
    ↓
卸载资产，回落至 40,000 个实例
    ↓
World SDF 可以重新 compose
    ↓
worldReady 仍然受历史溢出计数阻止
```

重新创建 owner 可以解除这个状态。

这是累计诊断计数器与当前能力状态混用造成的正确性风险。

### 更大的问题是 200 万棵松林

精确查询的实例数据来自：

`engine/src/gpu/GeometryQueryInstanceSnapshot.ts:44`

```ts
this.count = this.domain.count;
```

它使用整个 instance domain 的数量。

单个实例的查询侧数据：

| 结构 | 字节/实例 |
|---|---:|
| GPU instance snapshot | 176 |
| Identity snapshot | 16 |
| Query affine transforms | 128 |
| Query world bounds | 32 |
| **合计** | **352** |

证据：

- `engine/src/gpu/GpuInstanceAbi.ts:6-12`
- `engine/src/gpu/GeometryQueryInstanceSnapshot.ts:82`
- `engine/src/gpu/GeometryQueryTransforms.ts:86`

200 万个实例：

\[
2,000,000\times352
=\boxed{671.39\text{ MiB}}
\]

这些数据还没有包括 TLAS、BLAS、三角形缓存、几何产品本身和阴影。

仅 176 B 的 snapshot 就需要约 335.69 MiB 单个绑定，超过 WebGPU 默认 128 MiB storage binding 限制。

因此，终局总审所提出的**近场实例 TLAS**方向极其重要。

但我会进一步要求：

> 必须在完整 query snapshot 分配前完成空间域筛选。

如果先复制全部 200 万个实例，再过滤出近场 2 万个实例，峰值显存问题仍然存在。

---

## 7.2 当前精确查询的顶层栈存在 off-by-one 风险

源码：

`engine/src/shaders/gi/gi_scene_query.ts:525`

```wgsl
var<workgroup> wg_top_node: array<u32, wgSize * 16>;
var<workgroup> wg_top_near: array<u32, wgSize * 16>;
```

TLAS 叶数：

\[
65536=2^{16}
\]

如果射线与每层两个子节点都相交，深度优先遍历的待处理栈变化为：

- 初始栈为 1。
- 每层 pop 1，push 2。
- 净增加 1。

最大需求：

\[
S_{\max}=1+16=17
\]

而当前只分配了 16 项。

`engine/src/shaders/gi/gi_scene_query.ts:902-912` 的 push 没有对应的栈容量检查。

下层 BVH 反而有 `count < 32u` 与 `GI_QUERY_BUDGET` 保护。

这个问题在后续 CWBVH 改造前就应该解决。

---

## 7.3 Surface Cache 的删除断链是真实的结构性问题

这是 GPT6A 最有价值的发现之一。

查找规则：

`engine/src/shaders/gi/gi_surface_cache.ts:558`

```wgsl
if existing == 0u {
    return result;
}
```

删除规则：

`engine/src/shaders/gi/gi_surface_cache.ts:1563`

```wgsl
atomicStore(&gi_surface_cache_keys[i], 0u);
```

假设 A、B、C 三个 key 的 primary hash 相同：

```text
原始状态

slot 8     slot 9     slot 10
  A          B           C

删除 B

slot 8     slot 9     slot 10
  A         EMPTY        C
```

查找 C 时：

1. slot 8 不匹配。
2. slot 9 是 EMPTY。
3. 查找提前终止。
4. slot 10 的 C 已经不可达。

这可以直接解释一类缓存命中率下降、重复创建、局部黑洞和重新收敛风险。实际画面贡献尚未测量。

正确设计需要区分：

```text
EMPTY
RESERVED
LIVE
TOMBSTONE
```

同时保证跨 workgroup 的插入、发布、删除、代际更新具有明确的状态转换。

仅增加 tombstone 而不修改插入协议也不充分，因为插入时要继续探测后面的同 key。

---

## 7.4 本次新发现：GI 几何脏区和灯光脏区会互相挤掉

三份综合报告都没有明确指出这一点。

当前：

`engine/src/render/gi/GiDynamicClassifier.ts:8`

```ts
GI_DIRTY_BOX_LIMIT = 64
```

几何变化自己合并到最多 64 个盒子。

局部光变化也自己合并到最多 64 个盒子。

随后在：

`engine/src/render/gi/GiRenderer.ts:619`

```ts
const combinedBoxes = [
    ...g3aStep.dirtyBoxes,
    ...lightSync.dirtyBoxes
];
```

最后由：

`engine/src/render/gi/GiDynamicClassifier.ts:125`

```ts
const count = Math.min(boxes.length, GI_DIRTY_BOX_LIMIT);
```

直接截断。

于是只要走局部失效分支：

| 几何脏盒 | 灯光脏盒 | 最终上传 | 丢失灯光脏盒 |
|---:|---:|---:|---:|
| 16 | 16 | 32 | 0 |
| 32 | 48 | 64 | 16 |
| 48 | 48 | 64 | 32 |
| 64 | 64 | 64 | 64 |

因为几何排在前面，灯光失效总是更容易丢弃。

这个问题直接影响：

- 移动箱体和手电筒同时出现。
- 风场植被与动态灯光。
- 大规模物体移动。
- 多实例、局部光共同变化时的缓存响应。

还有一个 CPU 长尾风险。

`GiDynamicClassifier.ts:86-117` 每次合并都完整搜索当前盒子集合的最近 pair。

对于 \(n\) 个原始脏盒，合并到 64 的 pair 比较次数约为：

\[
\sum_{k=65}^{n}\frac{k(k-1)}{2}
\]

| 原始盒子 | 理论 pair 比较次数 |
|---:|---:|
| 128 | 305,824 |
| 200 | 1,289,620 |
| 512 | 22,325,856 |
| 1024 | 178,913,120 |

100 盏有限范围移动光就可能产生 200 个新旧 AABB。

这意味着 M3b 的问题还包括一个近似 \(O(n^3)\) 的 CPU 几何失效合并器。

**我会把它列为 M3b 高优先级问题，改用空间分桶、层次化脏区或按页 bitset 的方向研究。**

---

## 7.5 本次新发现：离线烘焙了 MASK SDF，运行时 GI 又主动排除它

这是一个非常值得正面解决的跨模块矛盾。

离线 cooker：

`engine/tools/asset-core/src/geometry/MeshSdfMask.cpp:62-64`

成功解析 alpha coverage 后：

```cpp
soup.flags &= ~kMeshSdfAssetMaskExcluded;
soup.flags |= kMeshSdfAssetMaskCoverage;
```

说明项目已经有能力生成经过 MASK 裁切的 Mesh SDF 产品。

但是运行时：

`engine/src/render/gi/GiAssetDistance.ts:113-120`

```ts
asset.flags & (
    MESH_SDF_ASSET_FLAGS.maskExcluded |
    MESH_SDF_ASSET_FLAGS.maskCoverage |
    MESH_SDF_ASSET_FLAGS.blendExcluded
)
```

即使成功生成 `maskCoverage` 的产品，也会返回 `null`。

另一个入口 `GiAssetDistance.ts:347` 同样排除了它。

随后：

`engine/src/shaders/gi/gi_world_sdf.ts:443`

```wgsl
if row.x == 0xffffffffu && row.z == 0xffffffffu {
    continue;
}
```

这个机制比「0.1 m SDF 分辨率不够」更具体。

现役路径可能在进入 SDF 采样前已经主动排除整份资产。

### 这里需要重新审视植被方案

Carbon 关于 SGGX 树冠的方向有价值，但应同时保留三层验证：

1. 已经烘焙成功的 MASK SDF，确认运行时排除原因和实际误差。
2. 精确三角形 + alpha continuation，负责近场真实命中。
3. 方向性光学厚度场，负责像素足迹以下的聚合介质。

此外，Carbon 的三轴消光近似只能表达对齐坐标轴的对角张量。完整对称 SGGX 张量还包含非对角项，任意倾斜叶片分布需要额外方向信息。

---

# 八、反射路线的真实分歧

## 8.1 当前是否存在 0.37–0.6 的追踪真空带？

终局总审认为 `r > 0.447` 后只剩预积分 IBL。

这个结论对当前 GI 开启的生产链不成立。

首先：

`engine/src/render/gi/GlobalIlluminationSettings.ts:37`

```ts
sssrMaxRoughness: 0.35
```

`RendererCore.ts:5195` 调用 `giEffectiveSssrSettings`，当 GI 实际激活时会限制 SSSR 粗糙度。

随后：

`engine/src/shaders/opaque_deferred_lighting.ts:4330`

```wgsl
let gi_has_spec = gi_active && gi_valid > 1.0e-4;

if (gi_has_spec) {
    radiance =
        vec3f(half_gi.spec_sky.rgb) *
        HALF_GI_DECODE_SCALE;
}
```

当前 M4 还使用：

`engine/src/shaders/sssr/sssr_intersect.ts:1206`

```wgsl
gi_world_radiance_cone_ex(...)
```

真实问题是中粗糙度段的**角分辨率、方向性近似和反射来源切换质量**。

不能把这部分全部归为没有局部间接光。

## 8.2 双瓣反射

Carbon 指出的清漆优先原则成立。

`sssr_intersect.ts:98-112`

一旦清漆可追踪，就返回 coat candidate。

目前 M4 在：

`opaque_deferred_lighting.ts:4542-4550`

已经试图使用共享的清漆结果为底层反射补充能量。

但其本质仍然是单个独立 lobe 的采样预算加底层近似。

对于车漆、湿润金属、清漆木地板，应研究显式混合分布采样：

\[
p(\omega)=p_c p_{\mathrm{coat}}(\omega)
+(1-p_c)p_{\mathrm{base}}(\omega)
\]

组合贡献：

\[
\hat L=
\frac{L_i(\omega)
[f_c(\omega)+f_b(\omega)]\cos\theta}
{p(\omega)}
\]

其中底层响应需要包含顶层透射、折射和内部反弹的正确模型。

我更倾向这个方向，而不是按固定 checkerboard 奇偶分配两种 lobe。固定奇偶本身可能与几何、法线方向、静止投影形成相关性。

## 8.3 VNDF 截尾

三份报告均抓到了真实问题。

当前 M4：

`sssr_intersect.ts:647`

```wgsl
let trim_m4 =
    select(
        select(0.88, 0.65, chosen_alpha < 0.04),
        0.25,
        chosen_alpha < 0.0049
    );
```

原始采样参数：

\[
u\sim U[0,1]
\]

修改后：

\[
u'=tu
\]

导致：

\[
p(u')=
\begin{cases}
1/t,&0\leq u'<t\\
0,&t\leq u'\leq1
\end{cases}
\]

**尾部的采样概率变成了零。**

所以，即使在保留区间乘以正确的 PDF 比值，也无法恢复被完全排除的方向。

必须恢复完整支持域，或者引入覆盖剩余方向的另一种采样策略，并进行正确 MIS。

同时，VNDF 截尾对某些环境会压暗，对另一些环境会集中能量、变亮。终局总审将全部偏差都描述成同方向变暗，过于绝对。

---

## 8.4 Carbon 的「二次加雾」判断需要改写

我核查了 Carbon 的 M8 工作树和当前主工作树。

两份源码都遵守以下顺序：

```text
Native Surface Lighting
        ↓
PrevLitHistory Capture
        ↓
EnvironmentResolve
        ↓
Native TAA / TSR
```

当前主树：

- `FrameProgramLowering.ts:2542` 捕获 previous lit。
- `FrameProgramLowering.ts:2571` 读取 nativeHdr。
- `FrameProgramLowering.ts:2794` 环境合成。
- `FrameProgramLowering.ts:2906` 时域重建。

因此，捕获的 `PrevLitHistory` 并没有经过本帧最后一次 EnvironmentResolve。

Carbon 的「读取已经有雾的画面，再次进行雾合成」在这条链上不成立。

### 但确实存在另一个更难的问题

当前 SSSR：

`engine/src/shaders/sssr/sssr_intersect.ts:782-785`

使用命中点屏幕 UV 和相机空间深度查询 Froxel。

真正需要积分的路径是：

```text
相机 C → 反射面 R → 被反射物体 H
```

正确传输：

\[
L_C=S_{CR}+T_{CR}
\left[
L_R+f_R(S_{RH}+T_{RH}L_H)
\right]
\]

当前从视锥 Froxel 查询的主要是相机 C 到 H 的积分结果。

对于均匀介质：

\[
T_{RH}=e^{-\sigma_t d_{RH}}
\]

\[
T_{CH}=e^{-\sigma_t d_{CH}}
\]

除非两个光程相等且介质分布相同，两者不可互换。

这意味着反射雾需要提供**任意光线段的透射与入散射查询**。单独新增一张雾前 HDR 并不能解决它，因为当前已经存在雾前捕获。

这是我建议纳入 M6 或统一光传输服务的一个重要架构要求。

---

# 九、局部光体系存在三份报告都没有完整发现的问题

## 9.1 「第九盏灯固定跳到 17 ms」并不准确

现役路由：

`engine/src/render/lighting/OpaqueDeferredLightingPass.ts:1950-1961`

在具备时域输入的正常路径下：

| 局部光数量 | 无有效局部阴影 | 有有效局部阴影 |
|---:|---|---|
| 1–8 | Direct | Direct |
| 9–16 | Mode A | Mode B |
| 17+ | Mode B | Mode B |

还有一个重要区别。

这里使用的是：

`FrameProgramLowering.ts:2141`

```ts
frame.view.environment.lights.activeLocalLightIds.length
```

即全局准入光数量，而非当前像素所在 cluster 的灯光数量。

一个拥有 100 盏灯的场景，即使当前像素只受到其中一盏影响，也可能进入全局 Mode B 管道。

历史 `15–17 ms` 来自旧实现和具体机位的测量注释，不能据此断言当前所有第九盏灯都会产生相同代价。

---

## 9.2 本次新发现：ReSTIR 在 65 灯以上有两处索引基址错误

**这是我建议最先修的多灯正确性问题。**

完整追踪如下。

### 第一步，CPU 确定数据布局

`engine/src/render/lighting/LocalLightWorkGenerator.ts:497-516`

```text
LocalLightData
    Header
    ids[0 .. N-1]          全部灯
    ids[N .. 2N-1]         Global 灯
    ids[2N .. ...]         Cluster 灯
```

其中：

```ts
indices_offset = 2 * n
```

### 第二步，GPU 写入簇索引

`engine/src/shaders/local_light_work.ts:435`

```wgsl
atomicStore(
    &output[32u + task_meta.w + range.offset + cursor],
    task_meta.z
);
```

`task_meta.w` 在第 401 行取自 `output[12]`，就是 `indices_offset`。

### 第三步，正确消费者

`engine/src/shaders/opaque_deferred_lighting.ts:544`

```wgsl
return local_data.ids[
    local_data.indices_offset + range_offset + index
];
```

Froxel 也正确：

`engine/src/shaders/atmosphere/volumetric_fog.ts:603`

```wgsl
local_light_work.ids[
    local_light_work.indices_offset + range.offset + li
]
```

### 第四步，错误消费者

ReSTIR Mode B 初始化阶段：

`engine/src/shaders/opaque_deferred_lighting.ts:1770`

```wgsl
let t = local_data.ids[r.offset + ci];
```

ReSTIR Mode B 空间阶段：

`engine/src/shaders/opaque_deferred_lighting.ts:2206`

```wgsl
let t = local_data.ids[r.offset + ci];
```

两处都缺少 `local_data.indices_offset`。

我进一步检查了 `FinalPixelAbi.ts:524-533` 与 `FrameProgramLowering.ts:1370`，没有找到能补偿这个差异的绑定偏移。

### 一个确定性的反例

设：

- 场景总共 65 盏灯。
- 当前 cluster 仅包含第 52 号灯。
- 该 cluster 的 `range.offset=0`。
- 全局灯列表为空。

正确读取：

\[
ids[130+0]
\]

当前 tile gather 读取：

\[
ids[0]
\]

这两个值可以完全不同。

当错误 tile 列表仍被标为 `wg_exact_tile=true`，后续会在错误候选集合里抽样。即使 RIS 权重完全无偏，也无法恢复缺失的灯。

**这个问题应该在讨论是否用 MegaLights 替代 ReSTIR 之前解决，否则当前基线本身就可能是错误的。**

---

## 9.3 本次新发现：32 层候选抽样存在非等宽分层的概率错误

GPT6A 找到了权重截断，本次沿代码继续推导还发现一个更基础的问题。

`opaque_deferred_lighting.ts:1865`

```wgsl
let inv_cand_pdf = f32(k_pix) * (1.0 / 32.0);
```

但实际分层：

```wgsl
let lo = (s * k_pix) / 32u;
let hi = max(((s + 1u) * k_pix) / 32u, lo + 1u);
```

假设有 65 盏候选灯，且进入这个 overflow 分支：

\[
65=31\times2+1\times3
\]

于是 31 个分层有 2 盏灯，1 个分层有 3 盏灯。

权重却统一乘：

\[
65/32=2.03125
\]

按每层均匀取一个样本推导，每个候选应依据所在分层宽度进行加权。

| 分层宽度 | 正确乘数 | 当前乘数 | 期望贡献偏差 |
|---:|---:|---:|---:|
| 2 | 2 | 2.03125 | +1.5625% |
| 3 | 3 | 2.03125 | −32.2917% |

如果最重要的光位于最后一个三灯层，就可能出现显著的采样偏差。

现有的：

```wgsl
min(..., f32(k_pix) * 2.5)
```

又进一步截断极端贡献。

因此需要先解决三个层级：

1. 候选集合读取正确。
2. 分层概率与贡献权重一致。
3. temporal/spatial reuse 的归一化和可见性满足估计器要求。

后续才适合比较 RTXDI、MegaLights 或其他方法的性能收益。

---

## 9.4 还有一个比直接光更隐蔽的多灯瓶颈

GI 有独立光源系统。

`engine/src/render/gi/GiLightGrid.ts:21-27`

| 限制 | 数值 |
|---|---:|
| 每个 coarse page | 32 灯 |
| Global | 64 灯 |
| 总 light records | 1024 灯 |
| 每个更新 cell 的 RIS draws | 4 |

而且：

`GiLightGrid.ts:182-203`

超过容量后直接保留 importance 排名前面的光源。

其实际后果非常明确。

即使把屏幕直接光升级到支持一万盏灯，GI 的二次反弹仍然只看见其中一个有上限的子集。

我还核对了动态更新成本：

`GiLightGrid.ts:539-568`

当光源 revision 或 coarse origin 改变时，CPU 重建网格并上传完整的 page counts 和 page indices。

\[
23^3\times(32+1)\times4
=1,606,044\text{ B}
\]

约 1.53 MiB，每次重建还需要额外上传光源数据。

所以动态手电筒、数百盏动态灯的未来成本还包括：

- CPU 空间页遍历。
- 每页数组分配。
- importance 排序。
- 全网格上传。
- dirty box 合并。
- Surface Cache 局部重置。

我会建议最终提案建立**单一光源数据库与多消费者采样结构**，统一支持直接光、GI、Froxel 和透明光照。允许不同消费者使用适合各自积分域的分布，但完整光源集合与物理参数必须一致。

---

# 十、天气与 PBR：天气专题和 Carbon 的互补价值最高

## 10.1 GI 到底知不知道有云？

天气专题 W1 的核心判断成立，但「完全不知道」范围过大。

当前直接太阳：

`opaque_deferred_lighting.ts:4183`

```wgsl
incident *= cloud_solar_world(position);
```

GI World：

`RendererCore.ts:5145`

```ts
physicalGroundSunIrradiance(
    sun.sunIrradiance,
    sunDirNorm[1]
)
```

GI miss：

`engine/src/shaders/gi/gi_world_environment.ts:37-48`

读取 Hillaire 的天空 LUT 和 transmittance，没有直接传入对应世界位置的 BSM。

因此：

| 光路 | 云影信息 |
|---|---|
| 主表面直射太阳 | 有 |
| Froxel 太阳散射 | 有，且存在经验抬底 |
| GI Surface Cache 太阳 | 缺少同位置 BSM |
| 世界空间 GI miss | 缺少云体辐亮度 |
| 世界空间 SSSR miss | 缺少完整云信息 |
| PrevLitHistory 屏内命中 | 可以间接继承已着色表面的云影 |

这种差异意味着同一束光，在屏幕内命中和转到屏幕外时，可能突然改变辐射度。

### 本次额外发现

`physicalGroundSunIrradiance` 的第三参数：

`engine/src/render/environment/PhysicalEnvironmentState.ts:788-791`

```ts
optical: AtmosphereOpticalProfile =
    DEFAULT_ATMOSPHERE_OPTICAL_PROFILE
```

GI 调用点只传递前两个参数。

而 WeatherController 会修改 Mie extinction 等实际光学参数。

`engine/src/render/environment/WeatherController.ts:856`

所以即使解决了 BSM，仍需核实动态大气光学参数是否完整传递到 GI。

---

## 10.2 屏幕空间光束与体积雾

天气专题指出两者存在重复太阳散射贡献。

这一点有源码支持。

`engine/src/shaders/atmosphere/volumetric_fog.ts:473` 已计算太阳散射。

`engine/src/render/passes/EnvironmentResolvePass.ts:644` 又执行：

```wgsl
result += ...
```

而雾和光束在 `RendererCore.ts:4922-4923` 分别判断，可以同时开启。

不过，实际额外能量大小取决于太阳仰角、light shafts 配置和场景内容。

建议采用天气专题的统一介质方向。最终物理路径中，每一光线段应只有一个光学积分 owner。

---

## 10.3 雾里的局部光阴影

终局总审 `:614` 把它列为开放问题，这次可以直接回答。

`engine/src/shaders/atmosphere/volumetric_fog.ts:244-251`

```wgsl
let falloff =
    range_window / (dist2 + max(cell_r * cell_r, l_min_dist2));

let phase =
    mix(FOG_INV_4PI, fog_hg_phase(local_g, ...), 0.55);

return scattering * l_color * (falloff * l_atten * phase);
```

接着 `:602-615` 直接将结果累加到 `in_scattering`。

这条局部光注入路径没有调用 Local VSM 可见性查询。

因而存在可直接推导的反例：

- 墙后有一盏局部光。
- 墙体在主表面正确投影。
- 墙前有体积雾。
- 光源仍可能散射进本应受遮挡的 Froxel。

这是 M6 应明确解决的物理缺陷。

---

## 10.4 湿润与积雪

Carbon 和天气专题在这里都发现了重要问题。

当前湿润模型：

`native_surface_weather.ts:333-343`

\[
\rho_{\rm wet}=0.52\rho_{\rm dry}^{1.5}
\]

但最终 diffuse 还会由 `eff_wet × porosity` 混合。

所以 Carbon 所说「所有白色湿润表面都损失 48% 能量」过于绝对。48% 是特定输入下的分支上界。

更确定的问题是：

- 积雪 diffuse 由 `sun_wrap` 改写。
- velvet 由视向改写。
- glint 将 mapped normal 混向太阳半角向量。
- GI hit material 没有相同的天气状态。

`native_surface_weather.ts:488`、`:498`、`:528`

这些改动写入 G-Buffer 后，其他光源甚至会使用被太阳方向影响过的材质参数。

我的最终建议是明确区分：

```text
世界空间天气状态
    ↓
材质本征参数
    ↓
BSDF 闭包
    ↓
由入射光和观察方向参与的散射计算
```

把依赖太阳和视向的闪光机制移入正确的方向性散射响应。

---

# 十一、显存预算，三份综合报告都需要重算

## 11.1 先列可以从源码确定的数字

以下按 1080p、内部原生分辨率、单 View、关闭诊断附加资源计算。

| 资源 | 推导或源码 | 实际逻辑容量 |
|---|---|---:|
| Visibility + Depth | 12 B/px | 23.73 MiB |
| 基础 Split MRT | 16 B/px | 31.64 MiB |
| RT3 | 16 B/px | 31.64 MiB |
| HDR | 8 B/px | 15.82 MiB |
| Surface Cache 主体 | 262144×56 B | 14.00 MiB |
| World SDF 双层 atlas | 2×256×256×96 | 12.00 MiB |
| Screen Probe performance | 资源创建公式 | 18.60 MiB |
| Screen Probe quality | 资源创建公式 | 71.43 MiB |
| SSSR quarter-rate | SssrAbi | 11.08 MiB |
| SSSR low-rate | SssrAbi | 41.99 MiB |
| SSSR full-rate | SssrAbi | 157.77 MiB |
| Mode B reservoir 双缓冲 | 32 B/px | 63.28 MiB |
| MegaLights diffuse + spec | 16 B/px | 31.64 MiB |
| Froxel performance | 128×72×64×24 | 13.50 MiB |
| Froxel balanced | 160×90×64×24 | 21.09 MiB |
| Froxel quality | 160×90×96×24 | 31.64 MiB |
| 4096² VSM atlas | depth32float | 64 MiB |
| 额外 static atlas | separated 激活时 | 64 MiB |
| HW MRT index 上限 | 2,621,440×12 | 30 MiB |

这些是分配容量，物理驻留还受驱动、对齐、压缩和生命周期影响。

### 其中几个报告误差

终局总审将 Surface Cache 记为 48 B/cell。

实际还包括独立的 `E_loc`，额外 8 B/cell。

`engine/src/render/gi/GiSurfaceCache.ts:358-364`

\[
4+4+16+12+8+8+4=56\text{ B}
\]

因此总量为 14 MiB。

我的上一稿把 full-rate SSSR 粗估成 165 MiB，精确复算为 **157.77 MiB**。

Carbon 和终局总审在若干预算表中只给方向光 VSM 写入 64 MiB。但静动态分离实际可能创建第二张同尺寸 depth atlas。

`engine/src/render/vsm/VsmAtlasRasterPass.ts:426`

---

## 11.2 三份报告的 4 GiB 预算谁更可信？

| 报告 | 4 GiB 建议 | 我的判断 |
|---|---|---|
| 终局总审 | 3.0 GiB 总预算，约 2.6 GiB 分配 | 仲裁器设计最有价值，常驻上限仍需核实 |
| Carbon | 2680 MiB 红线，常态 2150 MiB | 留有较大余量，但安全红线缺硬件证据，列出的常态项目实际合计 1480 MiB |
| GPT6A | 3968 MiB，含 512 MiB reserve | 预算过于接近总显存，缺少硬件可用量证据 |

前一版我采用各 owner 上限相加来展示显存压力，其中存在重复计账与概念混用。

例如：

- `AppearanceStaticResidency` 的 maxUploadBytes 是事务约束。
- `TextureResidency` 的 small promotion 属于既有纹理分配的一部分。
- Geometry Product 在不同 device profile 下可采用不同容量。
- VSM static atlas 只在 separated 模式实际创建。
- FrameGraph 的 transient 要按寿命重叠计算。
- 退休资源仍占物理空间，必须计算到最后 fence。

现有源码还已经有局部反压：

`engine/src/render/FrameCoordinator.ts:151-156`

它根据 in-flight 帧数量和 transient exclusive bytes 决定准入。

因此「目前完全没有反压」也不准确。

### 最终提案应使用的显存方程

\[
B_{\mathrm{peak}}=
\max_t
\left[
B_{\mathrm{persistent}}(t)
+B_{\mathrm{transient}}(t)
+B_{\mathrm{staging}}(t)
+B_{\mathrm{retiring}}(t)
+B_{\mathrm{replacement}}(t)
\right]
\]

其中所有项必须按真实物理 allocation 去重。

我支持终局总审的 `MemoryClient`、`reserve`、`release(fence)` 架构，结合 Carbon 的驱逐策略表。

但这两份报告提出的 OOM 探针和固定显存红线都不能单独证明 WDDM 零换页。驱动可能在 WebGPU 分配失败之前已经发生迁移。

同样，Carbon 建议的 SSE 4→5.5、远景 mipBias +0.5、缩短精确射线半径都是可能影响画质的策略。必须作为待授权和验证的工作集调整方案处理。

---

# 十二、诊断系统，哪一份报告最准确？

**诊断专题在这方面明显领先。**

它指出的问题不只影响测量完整性，还会直接误导后续算法研发。

## 12.1 Motion Shimmer 的速度方向确实存在错误

生产：

`engine/src/gpu/FinalPixelAbi.ts:363`

```wgsl
let motion = uv - prev_uv;
```

生产 Native TSR：

`NativeTaaRuntime.ts:1137`

```wgsl
let history_uv = uv - unjittered_motion;
```

两者一致。

但诊断 AOV：

`EcpAuditReadback.ts:397`

```wgsl
motion_px = (prev_uv - vec2f(u, v)) * ...
```

检测器：

`tools/diagnostics/detectors/temporal.mjs:312`

```js
const px = x - vx;
```

假设当前像素为 100，正确上一帧为 90。

诊断速度为 −10。

检测器采样：

\[
100-(-10)=110
\]

与正确位置相差 20 px。

这是确定性的符号错误。

---

## 12.2 动态速度 AOV 的解码也确实错误

生产 seed 使用：

`FinalPixelAbi.ts:100-117`

- 21 bit X motion。
- 21 bit Y motion。
- 22 bit expected depth。

诊断：

`EcpAuditReadback.ts:385`

```wgsl
let mv_uv = unpack2x16float(raw_dv.x);
```

两种格式完全不同。

同时，生产刚体重投影依赖：

`FinalPixelAbi.ts:336-348`

```wgsl
previous_from_current_affine_0
previous_from_current_affine_1
previous_from_current_affine_2
```

诊断 AOV 没有绑定对应的实例变换数据。

因此这三类问题应分别修复：

- 静态速度符号。
- 动态速度位布局。
- 刚体逐实例重投影缺失。

在它们修好之前，动态场景里与运动配准相关的 shimmer、拖尾、disocclusion 统计都存在失真风险。

这里要区分诊断 Motion Shimmer 与 ColorVideoVDP 自身。CVVDP 直接接收图像序列，速度 AOV 错误不会直接改变 CVVDP 算法输入，但参考序列质量会影响其结果。

---

## 12.3 分项闭合确实无法证明物理正确

`opaque_deferred_lighting.ts:4739`

写出：

```text
emit + sun + local + diffInd + specInd = total
```

`component-ledger.py:340`

检验：

\[
C_{\mathrm{engine}}=
\frac{\sum_i \overline{L_i}}
{\overline{L_{\mathrm{total}}}}
\]

这是必要的记账一致性校验。

举一个反例：

| 分项 | Cycles | EEngine |
|---|---:|---:|
| 太阳 | 40 | 60 |
| 局部光 | 20 | 10 |
| 间接漫射 | 30 | 20 |
| 间接镜面 | 10 | 10 |
| 合计 | 100 | 100 |

引擎闭合：

\[
C=1.000
\]

整帧平均亮度比也是 1.000。

但太阳多了 50%，局部光少了 50%，间接漫射少了 33%。

这解释了为什么不能依赖闭合数字直接指导 GI 和光照优化。

Carbon 还指出全图均值抵消，这一方向正确。不过当前 Python 已经计算了 `absErrorShare`，见 `component-ledger.py:337`。真正的问题是该指标没有形成完整的分项、材质和局部门禁。

---

## 12.4 多灯分项存在误分类

诊断专题 `M-10` 的判断成立。

当前确定性局部光路径写入 diffuse luminance：

`opaque_deferred_lighting.ts:518-520`

但 MegaLights denoise 路径：

`opaque_deferred_lighting.ts:2887`

```wgsl
textureStore(
    local_direct_out,
    pixel,
    vec4f(..., 0.0)
);
```

Alpha 被写为 0。

随后：

`opaque_deferred_lighting.ts:4068`

从 Alpha 恢复局部漫射。

`component-ledger.py:148` 再通过总局部光减漫射得到镜面。

这会导致 Mode A/B 的局部光组成被严重误分类，在没有其他补充分量时，局部直射会全部被归入高光。

另外，确定性路径写的本身也是灰度 diffuse luminance，不能独立验证 RGB 色偏。

---

## 12.5 视频 JOD 尚未达到你要求的动态 Cycles 对标定义

当前：

`tools/diagnostics/video-parity.mjs:32-38`

```text
frames = 36
fps = 60
t2Samples = 24
cyclesEvery = 0
```

实际视频参考使用：

- Native 1.0x。
- temporal true。
- 每帧冻结时间。
- 累积 24 个 `linear_hdr` 样本。

而 `linear_hdr` 默认读取 TAA/TSR 输出。

`tools/diagnostics/video-metrics.py:249-251`

最终将 T2 序列与生产实时序列送入 CVVDP。

所以：

\[
JOD_{\mathrm{current}}
=
JOD(E_{\mathrm{live}},E_{\mathrm{T2}})
\]

你的终局目标需要：

\[
JOD_{\mathrm{physics}}
=
JOD(E_{\mathrm{live}},Cycles_{\mathrm{sequence}})
\]

这两个量回答不同问题。

我会在终局中同时保留：

| 对照 | 负责证明 |
|---|---|
| EEngine live vs T2 | 摊销、滞后、重建和降噪损失 |
| T2 vs Cycles | 引擎物理模型上限 |
| EEngine live vs Cycles 视频 | 最终用户感知一致性 |
| Cycles seed A vs seed B | 真值自身噪声底 |

还有透明层的问题。

Carbon 提出的透明层遗漏，主要影响视频与 `linear_hdr` 通道。静态 `compare-renderers.mjs:194-197` 已经使用真实屏幕截图生成 `engine.png`，包含 Post-TSR 透明。

---

## 12.6 Roofline 专题有一部分已经过时

诊断专题 `:433` 认为没有 Roofline 计算代码。

它的基线是 `a774b091`。

之后的 `a3cfe994` 已经新增：

- `tools/diagnostics/roofline-ledger.mjs`
- `tools/diagnostics/lib/roofline-model.mjs`

Carbon 和 GPT6A 对现有自动门禁的批评在这里更接近当前状态。

然而经过进一步追查，**现有 Roofline 有两个比公式误差更严重的问题。**

### 问题一：GI 的实际 Scope 与工作量模型不一致

当前生产：

`GiScreenProbes.ts:1319`

```ts
const pass = command.beginComputePass(
    { label: "GI/ScreenProbes" },
    241
);
```

该 compute pass 里至少包含 13 个 dispatch，包括：

- Probe placement。
- Screen trace。
- Queue preparation。
- Miss sorting。
- World trace。
- Screen hit resolve。
- Temporal。
- Spatial SH。
- 四轮 SH filter。
- Edge stabilize。

但是目录：

`NativeScopeCatalog.ts:670`

```ts
[241, "GI/screen probe setup"]
```

Roofline 模型匹配：

`roofline-model.mjs:360-368`

```text
GI/screen *
    → 固定 64 texels/probe 的 filter 模型
```

而且模型使用：

\[
P_{\mathrm{model}}=\lceil1920/8\rceil\lceil1080/8\rceil=32400
\]

真实生产：

\[
P_{\mathrm{real}}=\lceil1920/16\rceil\lceil1080/16\rceil=8160
\]

不同档位：

| 模式 | 射线工作项上限 |
|---|---:|
| Performance | 65,280 |
| Performance checkerboard | 32,640 |
| Quality | 261,120 |
| Quality checkerboard | 130,560 |
| 模型中的独立 screen march 规则 | 2,073,600 |

模型存在旧分辨率与旧调度假设，而实际计时已经被融合进另一个 Scope。

因此不能由当前自动账本直接得出 GI 的真实硬件效率。

### 问题二：SSSR 的追踪与降噪使用同一个 Scope ID

当前源码：

`engine/src/render/reflections/SssrRuntime.ts:1243`

```ts
beginNativeComputePass(encoder, 185, {
    label: "Refl/Trace"
});
```

`SssrRuntime.ts:1378`

```ts
beginNativeComputePass(encoder, 185, {
    label: "Refl/Denoise"
});
```

目录定义：

`NativeScopeCatalog.ts:446-456`

| ID | 定义 |
|---:|---|
| 184 | SssrRuntime/dispatch/compute-1 |
| 185 | SssrRuntime/dispatchCommon/compute-2 |

在 `roofline-ledger.mjs:129-130` 中，同 owner/name 的时间会被合并。

结果是，追踪与降噪的时间可能一起进入降噪规则。

一个对应 Hi-Z 和 World SDF 随机访存，另一个对应时空滤波。两者的算力、字节和采样量显然不同。

这是本轮新发现的测量归属问题。

### 问题三：ABBA 的 PASS 允许退化

`roofline-model.mjs:789`

```js
const maxRegressionPct = options.maxRegressionPct ?? 2.0;
```

```js
status: deltaPct <= maxRegressionPct ? "PASS" : "FAIL"
```

也就是说：

| B 相对 A | 当前判定 |
|---:|---|
| −10% | PASS |
| −1% | PASS |
| 0% | PASS |
| +1.9% | PASS |

因此当前 ABBA 的 PASS 表达的是容忍范围内的非严重退化。

它不能直接作为你要求的「同条件净胜」证明。

### 问题四：P4 只检查 Top 20

`AgentBridge.ts:2717-2725` 把 memory owner 排序后取前 20 项。

`roofline-model.mjs:660` 优先读取 `topOwners`。

某个关闭的特性如果残留 1 MiB，却排在第 21 位以后，现有 zero-tax 可能仍然判零。

此外，`roofline-model.mjs:516-529` 中，未建模 scope 不进入 modeled aggregate。上一版我把这些 scope 一概说成进入 unattributed，这一点需要纠正。具有真实 GPU 时间戳的 scope 即使没有 Roofline 规则，也可能已经被 production union 包含，因此两项统计都不能充分暴露它。

**工具口径已核对。以上结论来自计算代码和生产消费者的交叉阅读，没有将当前工具输出当成可信的硬件实测。**

---

# 十三、我认为所有报告还应该补进最终提案的几个架构问题

## 13.1 GI 材质路由超过 128 后静默放弃

`engine/src/render/gi/GiSceneMaterials.ts:14`

```ts
const MAX_ROUTES = 128;
```

超限处理：

```ts
if (routes[phase].length >= MAX_ROUTES) {
    continue;
}
```

后续 `gi_scene_material.ts:41` 遇到 route 0 直接返回。

最终 Surface Cache 在 `gi_surface_cache.ts:1722` 将未写入材质的 cell 标为 VOID。

因此复杂材质场景可能出现：

```text
主表面材质正常
    ↓
精确射线命中几何
    ↓
GI 路由超出容量
    ↓
材质未评估
    ↓
Surface Cache VOID
    ↓
间接光或反射失去该材质
```

此外当前 GI 命中队列分配为：

\[
B_{\mathrm{queue}}=R\times C\times4
\]

R 是路由数量，C 是射线容量。

`GiSceneMaterials.ts:41`

当前：

\[
128\times16384\times4=8\text{ MiB}
\]

如果使用我上一版建议的 131,072 rays：

\[
128\times131072\times4=64\text{ MiB}
\]

而 `GiRenderer.ts:897` 的 GI 材质预算只有 10 MiB。

因此扩大精确射线队列前，必须把路由结构改成共享紧凑队列，使用 histogram → prefix → scatter。

目标复杂度：

\[
O(RC)\rightarrow O(R+C)
\]

这是 CWBVH、M7 和复杂材质场景共同需要的前置。

---

## 13.2 World SDF 的 EMPTY 语义不够严格

目前 gather 有以下过滤：

- 最大轴向范围低于阈值。
- 排除动态实例。
- 排除透明。
- Top-256 面积筛选。
- 遍历访问超过 32768 后 break。
- Mesh SDF 不存在时跳过。

`gi_world_sdf.ts:294-370`

注意这里按**最大轴长度**判定，不能直接说所有厚度低于 5 cm 的大墙都会被此判断丢弃。我上一版在薄几何判断上也需要这个限定。

随后：

`gi_world_sdf.ts:520`

```wgsl
let tileEmpty =
    overflow == 0u &&
    atomicLoad(&gi_world_sdf_tile_occupied) == 0u;
```

`overflow` 没有覆盖所有被筛掉的候选。

一个场景中可能存在真实表面，但当前表示无法提供距离，最终仍发布成 EMPTY。

因此我建议统一以下状态：

| 状态 | 含义 |
|---|---|
| `PROVEN_EMPTY` | 当前查询域能够证明没有遮挡 |
| `RESIDENT` | 可查询距离场 |
| `APPROXIMATE` | 表示近似，存在遗漏几何 |
| `UNRESOLVED` | 缺页、预算耗尽、候选超限、未支持材质 |
| `EXACT_REQUIRED` | 必须使用另一查询结构 |

这能够避免把「当前没有表示」错误地解释成「真实空间里不存在表面」。

---

## 13.3 现役反射队列在高未命中率下存在覆盖偏差

`SssrAbi.ts:26-27`

当前 queue 上限为 85,680 个。

1080p low-rate：

\[
960\times540=518400
\]

最大队列覆盖：

\[
85680/518400=16.53\%
\]

full-rate：

\[
85680/2073600=4.13\%
\]

当前着色器：

`sssr_intersect.ts:856-857`

```wgsl
let m_slot = atomicAdd(&counts[1], 1u);

if (m_slot < q_cap) {
    ...
}
```

达到上限后继续使用之前的探针或已有结果。

这并不保证重要度、公平性或像素覆盖概率。

因此，当大片光滑地板、雨后街道、金属大厅出现高 miss rate 时，实际得到 World SDF 补充的像素可能受工作组执行顺序影响。

这里需要显式 overflow telemetry 和具有可计算 inclusion probability 的筛选方式。

还有一个 ABI 隐患，M4 用 12 bit 保存每个轴的工作像素坐标。

`sssr_intersect.ts:866` 和 `:1055`

\[
2^{12}=4096
\]

当前 `SssrAbi.ts:193-212` 的容量检查没有对应的 4096 轴限制。若其他限制允许，例如超过 4096 宽的全率视口，坐标存在截断风险。

---

## 13.4 现役硬件 MRT 存在潜在静默三角形截断

这是 GPT6A 发现且我本轮再次核实的事情。

`view_geometry_route.ts:461`

原始三角形数量超过 index capacity 时会按比例缩放各个 bin 的 slice。

随后：

`view_geometry_route.ts:832`

```wgsl
if (survive0 && dst < slice_tris) {
    ...
}
```

最后：

`view_geometry_route.ts:859`

```wgsl
let emitted = min(
    atomicLoad(&bin_control[at + 10u]),
    slice_tris
);
```

如果某个材质 bin 的三角形实际存活率高于分配比例，后面的三角形存在被舍弃的风险。

这是值得优先证明的正确性边界。

终局设计应该保证任何容量溢出都具有完整的重新调度、分批或可证明的几何替代。尤其 MASK、风场和 near-plane 三角形，本身就不符合当前 SW 准入条件，不能简单全部塞回 SW。

---

## 13.5 当前 M8 的改进仍然需要严格验证

我读取了 Carbon 所在的 `1d9f44da` 提交及源码。

它确实已经做了：

- Locator 独立并发。
- Range 调度优化。
- 多路 Cell 激活。
- 几何发布尾盘改善。
- VSM 静态脏页自适应预算。
- 粗页与精细页公平分配。

这是应当纳入后续综合方案的工作。

但其自适应预算：

[独立 M8 工作树的 vsm_foliage_wpo.ts](<D:/code/EEngine-worktrees/m8-roofline-tail/engine/src/shaders/vsm/vsm_foliage_wpo.ts:21>)

```ts
const cap = Math.max(
    8,
    Math.floor(262144 / activeCasterCount)
);
```

这里的 `activeCasterCount` 来自：

[独立 M8 工作树的 RendererCore.ts](<D:/code/EEngine-worktrees/m8-roofline-tail/engine/src/render/pipeline/RendererCore.ts:5328>)

```ts
gpu_scene.domain(runtime.instanceHandle).physicalSlots.length
```

其实是整个实例域的槽位数量。

推导：

| 实例数量 | 页预算 | 页数 × 实例数 |
|---:|---:|---:|
| 4096 | 64 | 262,144 |
| 16384 | 16 | 262,144 |
| 32768 | 8 | 262,144 |
| 120000 | 8 | 960,000 |
| 2000000 | 8 | 16,000,000 |

这个控制器并不能保证 262,144 工作量上限。

因为有最低 8 页保护，而且全域实例数也不能准确代表实际 page-caster overlap 工作量。

提交记录中的验证主要是类型、构建、文档和关联单测。真实的 GPU P99、Max 和同条件画质资格仍需原始证据。

---

# 十四、如果现在制定最终提案，我会选择什么架构？

综合六份报告，我会选择这样的整体结构。

```mermaid
flowchart TD
    A[统一资产与世界发布] --> B[统一实例域与空间索引]
    B --> C[主视图与阴影可见性]
    B --> D[分层软件光线查询]

    C --> E[Hybrid Native Surface]
    D --> F[统一命中记录]

    E --> G[共享材质 BSDF 求值]
    F --> G

    H[统一光源数据库] --> I[直接光与随机可见性]
    H --> J[间接光与方向辐亮度缓存]
    H --> K[参与介质与透明光照]

    G --> I
    G --> J
    G --> K

    D --> I
    D --> J
    D --> K

    L[统一环境辐亮度与天气状态] --> G
    L --> I
    L --> J
    L --> K

    I --> M[线性 HDR 能量合成]
    J --> M
    K --> M

    M --> N[Native AA 与 TSR 重建]
    N --> O[显示与后处理]

    P[统一显存与流送仲裁] --> A
    P --> C
    P --> D
    P --> J
    P --> N
```

### 我建议正式确定的架构原则

| 架构原则 | 裁决 |
|---|---|
| 统一几何身份和空间查询 | 确立 |
| Hi-Z + 精确几何 + SDF 分层查询 | 确立整体语义 |
| 具体使用 CWBVH8、BVH4 或其他宽度 | 实验选型 |
| 主表面与二次命中统一 BSDF 定义 | 确立 |
| GI 与反射共享查询、命中、环境服务 | 确立 |
| Diffuse 与 Specular 独立统计分布和历史 | 确立 |
| 全面统一一个 denoiser kernel | 待证 |
| 当前 Hybrid 光栅作为性能基线 | 确立 |
| 全 Compute 材质 | 竞争方案 |
| VSM 静动态分离 | 保留 |
| 随机阴影补充复杂局部光 | 优先实验 |
| 全面删除 Local VSM | 暂缓 |
| 统一显存仲裁 | 确立 |
| 统一天气和参与介质光传输 | 确立 |
| 由 GPU 计数和实测确定融合边界 | 确立 |
| 固定整帧 18–22 Pass | 仅供探索 |

这里还有一个我特别想强调的设计区别：

**统一查询服务，不等于每个效果只能发射同一条射线。**

Diffuse 的 cosine distribution、Glossy 的 VNDF、Shadow 的 emitter distribution，本身就不同。

它们可以统一：

- 几何查询。
- 场景身份。
- 追踪后端。
- 命中材质求值。
- 方向排序。
- 资源池。
- 时间戳和工作量统计。

但每个估计器仍然需要保留自身的 PDF、MIS、路径 throughput、有效范围和历史响应。

这比机械合并 GI、SSSR、AO 为一个超大 kernel 更适合纯 WebGPU。

---

# 十五、最终半年路线图应该如何排序

我会调整 Carbon 的 12 周路线，也会调整终局总审的 26 周路线。

两份报告都对工程依赖的复杂性有一定低估，尤其涉及 C++ Cooker、资产 ABI、GI、材质生成和时域重建共同改变的部分。

## 第一阶段：建立可信基线与修复确定性错误

**第 1–4 周**

最高优先级：

1. 修复速度 AOV 的符号、解码、刚体和 jitter。
2. 修复 T2 的历史污染、pre-TAA 读回和失败位姿逃逸。
3. 修复 ReSTIR sparse 索引基址与非等宽分层概率。
4. 修复 GI Surface Cache 删除断链。
5. 修复 GI 失效盒合并截断与 CPU 复杂度。
6. 修复 TLAS 栈容量和 GI 超限恢复。
7. 修复 Roofline 的 Scope 映射、完整 owner 和净胜判定。
8. 将 M8 已有工作树纳入同基线核验。

先处理这些问题，可以避免后续几个月围绕错误的数据和错误的基线优化。

---

## 第二阶段：统一物理合同与资源账本

**第 4–8 周**

- 统一主表面和 GI hit material 的参数来源。
- 重新定义 IOR、GGX、coat、薄壁、透射和天气的闭包语义。
- 补齐环境光与多跳光的独立分项。
- 明确 GI / SSR / 雾 / 天空的辐射度归属。
- 建立全局实际 allocation、retiring、staging 账本。
- 单变量证伪 Q12 和 H31。
- 建立生产 Native TSR 的 T-SR0/T-SR1。

本阶段允许不替换主要 GPU 数据结构，先把物理与采样问题单独归属。

---

## 第三阶段：高风险方案独立证伪

**第 6–12 周**

| 实验 | 对照 | 核心退出条件 |
|---|---|---|
| 软件 BVH | Binary / BVH4 / CWBVH8 | 同射线集合、完整身份、零未报告溢出、真实吞吐 |
| GI 材质队列 | R×C / histogram+prefix | 复杂度降为 O(R+C)，无静默缺材质 |
| 可见性 | 2B++ / Thin GBuffer / 纯 Compute | 完整消费者接入，画质零退化，ABBA 净胜 |
| 局部光 | 纠正后的 Direct / ReSTIR / stochastic | 解析光能正确，动态阴影响应与候选覆盖 |
| 植被 | MASK SDF / 精确 alpha / 方向性冠层 | 多角度覆盖、透射、阴影和间接光连续 |
| 时域 | Native TSR / FSR3 对照 | MTF、能量、拖尾、去遮挡、感知指标 |
| 天气 | 屏幕体积与世界介质查询 | 同密度场下辐亮度与透射闭合 |
| 显存 | 独立池 / 全局仲裁 | 实际同驻留峰值和动态长尾 |

门槛由实际工作量、同场景基线和理论上界推导。

不采用「某个 kernel 在自选条件下达到 10 Mrays/s，因此可以承担百万条光追」这一类结论。

---

## 第四阶段：几何与光传输架构切换

**第 12–20 周**

根据第三阶段结果，实施：

- 近场几何域和可查询动态实例。
- 新的精确命中后端。
- Surface Cache 新的身份和生命周期。
- 双瓣反射。
- 光源数据库与可见性查询。
- 统一 GI + Reflection 查询基础设施。
- 植被、MASK 和 WPO 的跨路径一致性。

如果 CWBVH8 在实际场景中无法达到需求，则保留为稀疏精确查询后端，另择经过验证的表示承担其他射线。

---

## 第五阶段：综合闭合

**第 20–26 周**

完成：

- 统一天气与 Froxel 介质。
- 实心透明折射、薄壁和吸收。
- 时域重建和反射运动。
- 全局显存仲裁。
- PSO 冷启动与 VT/VG 收敛。
- 4 GiB 与 8 GiB 双设备实际验收。
- Cycles 静态与动态序列。
- 多场景、多曝光、材质族群、动态事件和长尾。

这里的周数属于依赖规划，未得到实际研发速度和实验结果支持，不能当成完成日期承诺。

---

# 十六、我最后的综合判断

如果你问我，**哪份报告的作者对引擎理解得最全面？**

我会选终局总审。它对跨模块架构、技术竞争路线、风险与退出条件的组织最完整。

如果问，**哪份报告提出了最多值得研究的新物理机制？**

我会选 Carbon。尤其是双瓣反射、曲率虚像、OpenPBR、植被微薄片、天气与 GI 的材质一致性。这些内容值得进入最终提案。

如果问，**哪份报告最符合当前实际源码事实？**

在各自覆盖范围内，我更信任诊断专题和超分专题。它们识别出了其他综合报告容易忽略的真实生产消费者和验证工具错误。

如果问，**GPT6A 的价值在哪？**

我上一稿最应该被吸收的是缓存、身份、容量、估计偏差与资源生命周期相关分析。具体数据结构、部分预算以及 FSR3、T1 接触 AO、动态几何的表述需要以本次复核为准。T1 中 Contact AO 连接到独立 AOV，不能直接认定它污染了 Cycles Combined。

---

**综合这六份报告之后，我认为 EEngine 最终需要建立以下七个跨系统合同。**

1. **完整可见性合同** — 每个命中、未命中、缺页、溢出、动态和透明状态都能追溯。
2. **统一材质合同** — 主视图、阴影、GI、反射、透明使用一致的材质与覆盖语义。
3. **光传输合同** — 每份直接光、反弹、环境光和介质贡献都具有明确的物理来源。
4. **估计器合同** — 每条采样路径具有完整支持域、正确 PDF、权重与误差归属。
5. **时域合同** — 全链路共享运动和失效事实，每个信号的延迟与历史贡献可测。
6. **物理工作集合同** — 所有实际分配、替换、退休和上传接受统一仲裁。
7. **真值与 Roofline 合同** — 物理正确性、感知一致性和硬件成本使用同一份可追溯证据。

我建议把这七个合同作为最终提案的最高层设计，再决定下面使用 CWBVH、SGGX、ReSTIR、Radiance Cascades、VisBuffer 或其他技术。

因为这些具体算法未来仍会有更好的替代品，而这七个合同决定了 EEngine 能否持续演进到你要求的终局，并且能够证明自己真的达到了那个目标。