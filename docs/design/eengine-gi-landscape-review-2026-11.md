---
id: design/eengine-gi-landscape-review-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-gi-w6-final-2026-11.md
    - docs/implementation/eengine-final-convergence-execution-2026-11.md
---

> 本文是 GI 方案选择的外部调研与实测依据（2026-11-20）。施工依据是 [GI W6 最终设计](eengine-gi-w6-final-2026-11.md)；实测原始数据见[执行记录 §19](../implementation/eengine-final-convergence-execution-2026-11.md)。

# EEngine GI 设计复盘：保留世界端，重构屏幕端

对照 Lumen、Brixelizer GI、Godot HDDAGI、DDGI、AMD GI-1.0、Radiance Cascades、屏幕空间方案和浏览器上的现成实现，按“性能优先、WebGPU、无硬件光追、GTX 1650 Ti 1080p”的约束重新评估当前的方案 S。

> **结论一：架构的大方向是业界主流，不需要推倒重来。**“屏幕追踪优先、世界结构兜底、16 px 屏幕 probe、上一帧反馈做多次反弹”正是 Lumen 的结构，也几乎就是浏览器上的 Solstice 的结构。
>
> **结论二：世界端（体素存光）经实测基本正确，不需要换。**用 CPU 路径追踪参考对比 Sponza 和 Dungeon 两个场景的 6 个机位（第 8 节）：修复一处实现缺陷后，5 个机位的间接光落在参考值的 0.8–1.2 倍；世界端每帧只占 0.13–0.26 ms。Sponza 回廊原来比参考亮 4.5 倍，原因是追踪步数用完后返回了天空，这是实现缺陷，不是“体素存光”这个设计的问题。
>
> **结论三：性能优先时，要重构的是屏幕端。**GI 耗时的 95% 在屏幕端：Sponza 上屏幕追踪 3.67 ms，空间降噪 1.05 ms，GI 合计 5.7 ms，超出 4.5 ms 的预算。闪烁也主要来自屏幕端。推荐按 Lumen 的做法改：屏幕 probe 只追短射线，远处读世界端已经存好的光；射线方向按上一帧结果做重要性采样。低端档可另评估 Lumen 给低端 PC 用的“只插值 probe”模式。
>
> **需要接受的现实：**GTX 1650 Ti 低于 Lumen 软件光追的最低要求，调研到的方案都没有公开这一档显卡的耗时。2–4.5 ms 的预算意味着画质目标要低于 Lumen High，最终数字只能靠自己测。

## 1. 你的引擎要的是什么：五个硬约束

选型前先把条件定死，后面所有方案都按这五条筛：

- **没有硬件光追。**WebGPU 规范里没有光线追踪，浏览器上的 GI 只能在计算着色器里自己追踪体素、距离场或软件 BVH [[1](https://juretriglav.si/surfel-based-global-illumination-on-the-web/)]。这一条直接排除了依赖 RT 核心的 Kajiya、EA GIBS、RTXGI SDK 原版和 SHaRC 原版。
- **WebGPU 绑定限制。**默认每个着色阶段只有 8 个存储缓冲 [[2](https://developer.mozilla.org/en-US/docs/Web/API/GPUSupportedLimits)]，单个存储缓冲绑定最多 128 MB [[2](https://developer.mozilla.org/en-US/docs/Web/API/GPUSupportedLimits)]。webgiya 的作者在 Chrome 上撞到每个计算 pass 10 个存储缓冲的硬上限，只好合并缓冲 [[1](https://juretriglav.si/surfel-based-global-illumination-on-the-web/)]。凡是需要很多独立资源的方案（例如 Brixelizer 的 24 个级联资源）都要重新打包。
- **低端硬件。**Lumen 软件光追要求 GTX 1070 或更高 [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)]，1650 Ti 在这条线以下。Lumen 在主机 1080p 上的预算是 GI 加反射 8 ms（30 fps）或 4 ms（60 fps）[[4](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-performance-guide-for-unreal-engine)]。你的 2–4.5 ms 只给漫反射 GI，却跑在更弱的卡上，所以不能照搬 Lumen High 的射线和 probe 数量。
- **动态太阳。**光照变化时 GI 必须跟得上，这排除了烘焙类方案，也让“收敛速度”成为硬指标。
- **性能优先。**你在本轮明确选择性能优先：效果够用即可，稳定、可预测的耗时比细节精度更重要。

## 2. 现代 GI 方案分四类，区别在“世界端存什么”

几乎所有现代方案都由两层组成：屏幕端的最终收集（逐像素或屏幕 probe），加一个世界端的缓存，用来回答“射线打到远处或屏幕外时那里有多亮”。真正决定画质、漏光和多次反弹能量的，是世界端存什么、怎么追踪：

| 方案 | 世界端表示 | 多次反弹 | 需要硬件光追 | 实测耗时（ms） | 测试硬件 / 分辨率 | 开源 | 对本引擎适配度 |
|---|---|---|---|---|---|---|---|
| 当前方案 S | 5 级保守体素，每体素 3/6 面辐照度 | 体素间反馈，每帧更新 8192 个 | 否 | 3.3–5.7（本机实测） | GTX 1650 Ti，1080p（Dungeon / Sponza） | 自研 | —（基线） |
| UE5 Lumen（软件光追） | 网格 SDF 合并成全局距离场 + 表面缓存 Cards + 世界辐射缓存 [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)] | 表面缓存分帧更新，每帧多一次反弹 [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)] | 否（SM6 即可） | 4 / 8（含反射） | 主机，1080p [[4](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-performance-guide-for-unreal-engine)] | 否（UE EULA） | 中：结构可借鉴，表面缓存依赖 Nanite 多视图光栅化，复杂度太高 |
| AMD Brixelizer GI | 稀疏 SDF 砖块级联（64³）[[5](https://gpuopen.com/fidelityfx-brixelizer/)]，砖块上存 SH | 注入上一帧合成结果，“几乎免费”[[6](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)] | 否（纯计算） | Not found | Not found | 是（FidelityFX SDK） | 中高：最可移植的参考，但只有上过屏的表面才有光 |
| Godot HDDAGI | 体素级联 + 分层 DDA 遍历 | 能量守恒的反馈，可接近 1.0 [[7](https://github.com/godotengine/godot/pull/86007)] | 否 | Not found | Not found | 是（MIT，未合并） | 高：和当前方案最接近，可直接借经验 |
| DDGI / RTXGI | 3D probe 网格，存辐照度和距离矩 [[8](https://arxiv.org/html/2009.10796)] | probe 射线命中处读上一帧 probe 体积 | SDK 需要；方法本身不需要 | Not found（论文只给相对值） | — | 是（RTXGI-DDGI） | 高：成本只取决于 probe × 射线数，最可预测 |
| AMD GI-1.0 | 屏幕 probe + 世界哈希网格缓存 [[9](https://arxiv.org/html/2310.19855v1)] | “时间辐射反馈”近似无限次反弹 | 是（论文用硬件光追 + ReSTIR） | 3.5–4.2 | RX 6900 XT，1080p [[9](https://arxiv.org/html/2310.19855v1)] | 是（Capsaicin） | 中：缓存结构可用，整套太重 |
| Radiance Cascades | 按距离分层，近处空间分辨率高、远处角分辨率高 | 基础方法只算一次收集 | 否 | Not found（3D） | — | 2D 实现多，3D 仍在研究 | 低：3D 世界空间尚未成熟 [[10](https://arxiv.org/abs/2607.20384)] |
| 可见度位掩码 SSIL | 无，只用深度 + 上一帧光照 | 把间接光注入下一帧光照缓冲 | 否 | 1.07（半分辨率） | RTX 2080，1080p [[11](https://arxiv.org/html/2301.11376v2)] | 是（Blender EEVEE-Next 已用） | 中：最便宜的近场补充，不能单独用 |
| Surfel（EA GIBS、webgiya） | 表面面元 + 哈希网格 | 命中处读面元 | GIBS 需要；webgiya 用软件 BVH | Not found | — | webgiya 开源 | 低：本机 Surfel V2 实测 40 ms |

*“对本引擎适配度”是本报告的判断。三档：高 = 可以直接借用；中 = 只能借用其中一部分；低 = 不建议。本机的数字来自执行记录，其余来自所列来源。“Not found”表示调研到的资料里没有给出。*

## 3. 当前方案在谱系里的位置：和 Solstice、HDDAGI 几乎同一类

浏览器上的 Solstice 是本引擎屏幕追踪代码的来源，它的 GI 结构和方案 S 基本一样：附近几何体素化成五级 clipmap，配一个用于快速步进的距离场，每个表面体素缓存辐射度 [[12](https://github.com/SamG-Coder/solstice)]；体素之间随时间互相收集光照，得到无限次反弹 [[12](https://github.com/SamG-Coder/solstice)]；稀疏屏幕 probe 先追深度缓冲、再追体素体积 [[12](https://github.com/SamG-Coder/solstice)]。Solstice 只公开了 RTX 5080 上整帧约 3.5 ms 这一个数字 [[12](https://github.com/SamG-Coder/solstice)]，没有拆出 GI 的耗时，也没有任何低端显卡的数据。所以“Solstice 能做好”并不能推出“方案 S 在 1650 Ti 上能做好”。

Godot 的 HDDAGI 是另一个近亲：体素级联加分层 DDA 遍历。它报告的已知问题，包括角落发暗、级联过渡处闪烁 [[7](https://github.com/godotengine/godot/pull/86007)]，和我们在 Sponza 测到的墙根过暗、移动闪烁是同一类问题。它的前身 SDFGI 还暴露过一个反馈系统的典型风险：反弹系数超过 0.5 时，场景会在几秒内越来越亮 [[13](https://docs.godotengine.org/en/stable/tutorials/3d/global_illumination/using_sdfgi.html)]。

和 Lumen 相比，方案 S 的屏幕端几乎一一对应。Lumen 的屏幕 probe 也是每 16×16 像素一个，另外在深度或法线突变处补 probe [[14](https://theisegoria.github.io/nanite-lumen/nanite-lumen.pdf)]；射线也是先在屏幕上追，追不到再换更可靠的方法 [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)]。**真正的差别在世界端。**

## 4. 关键差别：Epic 为什么放弃体素，这条对你直接适用

Lumen 早期原型做过完整的体素锥追踪。主要问题是几何被激进合并导致漏光，越粗的 mip 越明显 [[15](https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/)]。每一种修补都是拿漏光换别的问题：把网格内部也体素化会过度遮挡；位砖块和逐面透明体素又比距离场慢、也更不准 [[15](https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/)]。那个原型在 RX Vega 64、1080p 下要 25.56 ms [[15](https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/)]。

其中一条和方案 S 的“3 面 / 6 面方向体素”直接相关：按轴存方向的体素，对不垂直入射的射线会变透明 [[15](https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/)]。我们实测有 18–33% 的命中打到背面、性能档直接返回 0，是同一个问题从另一个方向冒出来。

Epic 最后的关键改动，是改成追踪 SDF，命中点的光照从 Cards 插值。这样覆盖缺失只会丢能量，而不会漏光 [[15](https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/)]。之后 PS5 上做到 8 ms 以内，后来接近 4 ms [[15](https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/)]。

**对你的含义：**体素本身不是错。用它做“占用 / 遮挡”是可以的，Solstice、HDDAGI、Brixelizer 都这么做。Epic 列出的漏光、过挡和方向面透明是这一类表示固有的风险，必须实测确认，不能当成既定事实。第 8 节的参考对比显示，方案 S 把光存在保守体素里，量级基本是对的；剩下的偏差集中在封闭空间的天空漏光，以及体素多挡了 14–26% 的天空。这两项属于精度问题，换表示方式不是唯一的修法。

## 5. 你遇到的三个问题，别人是怎么解决的

### 多次反弹收敛慢：让所有表面都读同一个持久的世界缓存

DDGI 用 probe 射线命中处的上一帧 probe 值着色，每帧多一次反弹 [[8](https://arxiv.org/html/2009.10796)]。关键在于：照亮静态几何的 probe 即使不在屏幕上也必须持续更新，因为它在传播光 [[8](https://arxiv.org/html/2009.10796)]。GI-1.0 把同样的机制叫“时间辐射反馈”[[9](https://arxiv.org/html/2310.19855v1)]。方案 S 用的是同一种反馈，只是粒度更细。实测中，同一机位第 96 帧和第 400 帧的 D 只差 0–7%，反弹能量的量级也和参考一致（第 8 节）。所以收敛慢主要发生在光照变化之后，问题在混合策略，不在缓存结构。

收敛速度可以直接照搬 DDGI 的经验值。逐 texel 变化超过 25% 时滞后系数降 0.15，超过 80% 时直接降到 0 [[8](https://arxiv.org/html/2009.10796)]；大的光照变化时，滞后系数在 10 帧内减半 [[8](https://arxiv.org/html/2009.10796)]。我们今天刚加的“变化检测”是同一思路，但没有这么系统。

### 移动闪烁：重要性采样、边缘补 probe、远距离交给缓存

Lumen 的屏幕 probe 按“BRDF × 上一帧重投影的 probe 辐射度”分配射线方向 [[14](https://theisegoria.github.io/nanite-lumen/nanite-lumen.pdf)]。超过一定距离的射线不再自己追，改读世界辐射缓存；那里的 probe 角分辨率更高、更新慢，由所有屏幕 probe 共享，所以远处的小亮源才稳定 [[14](https://theisegoria.github.io/nanite-lumen/nanite-lumen.pdf)]。GI-1.0 则把重投影成功的 tile 上的射线挪给新露出来的 tile [[9](https://arxiv.org/html/2310.19855v1)]，并保留被淘汰 probe 的 LRU 队列来稳住薄几何 [[9](https://arxiv.org/html/2310.19855v1)]。方案 S 的 36 条射线是均匀分布，而且每条都追到 200 m，所以远处的噪声全部落在屏幕 probe 上。这是现在闪烁的主要结构原因（推断）。

即使是 Lumen，镜头快速移动时也会落后，间接光会突然出现 [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)]。“移动时完全不闪”不是现实目标，目标应该定在“可接受的滞后”。

### 薄几何和漏光：让射线干净地停下

Lumen 要求墙厚至少 10 cm [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)]，并特别提醒窗户网格决定室内亮度 [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)]。DDGI 用距离矩的 Chebyshev 检验处理可见性，打到背面的射线写 0 辐照度、深度缩短 80% [[8](https://arxiv.org/html/2009.10796)]。Godot 作者试过 DDGI 式的八面体 VSM 遮挡，觉得漏光更多而放弃 [[7](https://github.com/godotengine/godot/pull/86007)]。这说明 probe 方案换来的稳定和低成本，要用漏光风险来交换，必须配 probe 重定位和背面处理。

## 6. 不适合你的方案，以及原因

- **Surfel GI。**EA 的 GIBS 从一开始就是围绕光追硬件设计的 [[16](https://www.ea.com/news/gibs-lighting-ea-sports-college-football-25)]。webgiya 用软件 BVH 跑在 WebGPU 上，作者自己承认快速移动的光源会让它失效 [[1](https://juretriglav.si/surfel-based-global-illumination-on-the-web/)]。本机 Surfel V2 实测 40 ms，结论一致。
- **Kajiya。**它的辐照度缓存 clipmap 思路很好，但整体需要光追 [[17](https://www.resetera.com/threads/embark-studios-arc-raiders-releases-open-source-renderer-kajiya.529936/)]。可以借用的是“按相机实际查询的位置投票选点”这一防漏光技巧 [[18](https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md)]。
- **3D Radiance Cascades。**2026 年的 Split RC 论文仍在用稀疏哈希解决体积存储成本 [[10](https://arxiv.org/abs/2607.20384)]，没有中端显卡数据。现在押注风险太大。
- **完整复刻 Lumen。**表面缓存靠 Nanite 的多视图光栅化维持 [[3](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)]，还要离线生成 Cards、烘 SDF，复杂度远超当前团队规模能承受的范围。
- **单独用屏幕空间 GI。**位掩码 SSIL 很便宜，但直射光离开屏幕后间接光就消失 [[11](https://arxiv.org/html/2301.11376v2)]，室内撑不住。Unity HDRP 那种步进式 SSGI 在 1650 上被用户评价为“无论如何都很贵”[[19](https://discussions.unity.com/t/bad-ssgi-and-ssr-performance-and-noise/895757)]。

## 7. 推荐路线：保留世界端，重构屏幕端

第 8 节的实测改变了选路线的依据。世界端在 6 个机位里有 5 个量级正确，每帧只占 0.13–0.26 ms；GI 耗时的 95% 在屏幕端。所以性能和闪烁这两个剩余问题，都要在屏幕端解决。Lumen 自己也是这样分工的：超过一定距离的射线不再在屏幕 probe 里追，而是读世界辐射缓存，所以远处的小亮源才稳定 [[14](https://theisegoria.github.io/nanite-lumen/nanite-lumen.pdf)]。

| 档位 | 改什么 | 保留什么 | 解决哪些问题 | 风险 | 工作量（估） |
|---|---|---|---|---|---|
| **A：推荐** —— 重构屏幕端 | 屏幕 probe 只追短射线（例如 2–4 m），更远处读世界体素里存好的出射光；按上一帧 probe 辐射度做重要性采样；深度和法线突变处补 probe；合并或减半两遍空间降噪；光照变化时按 DDGI 的规则调滞后系数 | 世界端体素和光照、D、R2 镜面遮蔽 | 性能（Sponza GI 超预算 1.2 ms）、远距离噪声造成的闪烁 | 短射线以后，远处的光更依赖世界端精度，封闭空间的天空漏光（1.9 倍）必须先修 | 中 |
| B：可选低端档 —— 只插值 probe | 放一个世界 probe 体积插值到像素，不做屏幕追踪，对应 Lumen 的 Irradiance Field Gather [[4](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-performance-guide-for-unreal-engine)] | 世界端体素（作为 probe 射线的追踪对象） | 低端卡上的耗时和稳定性 | 封闭空间容易漏光，画面偏平；需要原型验证 | 中 |
| C：不建议 —— 换世界端表示（粗 probe 体积或 SDF 砖块） | — | — | 实测中世界端既不是画质瓶颈，也不是性能瓶颈 | 大量工作，没有可测的收益 | 大 |

*工作量是基于当前代码结构的估计，不是来自外部资料。B 档的成本可以预测：DDGI 的成本只取决于 probe 数 × 每个 probe 的射线数，与屏幕分辨率无关；probe 分类休眠还能省 30–50% [[8](https://arxiv.org/html/2009.10796)]。*

**A 档的验收建议：**Sponza GI 合计 ≤ 4.5 ms；两个场景每个机位的参考比值都在 0.8–1.25；移动闪烁明显低于当前的 17%。这三项都可以用第 8 节的工具直接测。

## 8. 实测验证：世界端量级基本正确，耗时集中在屏幕端

### 方法

在引擎里取每个机位约 700–880 个像素点，记录世界坐标、由深度算出的法线和引擎输出的 D。然后在 CPU 上对原始网格做路径追踪：使用贴图反照率和 MASK 透明度，太阳直射加天空，最多 12 次反弹，每点 2,048 条路径。参考用的太阳辐照度和天空表，是从引擎 GI 着色器里直接读出的同一份数据，所以比较的只是光在场景中的传播。采样点和网格的对齐误差中位数为 0.06 mm；256 条和 2,048 条路径的结果相差不到 6%。Dungeon 的机位按几何自动挑选，分为有顶封闭、半开放两类。

### 参考对比（引擎 D ÷ 参考，1.0 为正确）

| 场景 / 机位 | 类型 | 整体 | 太阳反弹部分 | 天空部分 |
|---|---|---|---|---|
| Sponza 回廊 | 深回廊，几乎无直射 | 0.96 | 1.50 | 0.72 |
| Sponza atrium | 露天天井 | 0.83 | 1.41 | 0.60 |
| Sponza gallery | 二层走廊 | 1.20 | 1.51 | 0.50 |
| Dungeon auto-0 | 有顶，较封闭 | 1.93 | 0.95 | 2.09 |
| Dungeon auto-1 | 半开放 | 1.05 | 1.05 | 1.07 |
| Dungeon auto-2 | 有顶，较封闭 | 0.82 | 2.16 | 0.79 |

*Sponza 一行是修复步数耗尽缺陷之后的数值。修复前，回廊整体是 4.46，天空部分是 12.5。修复做法和 Solstice 的规则一样：在表面之间用完步数的射线，取最近表面的光，而不是天空 [[12](https://github.com/SamG-Coder/solstice)]。Dungeon 的火把是发光材质，参考没有计入发光，可加性误差 0.015，说明影响很小。*

### 耗时（GTX 1650 Ti，1080p，静止机位，128 帧 GPU 时间戳）

| 场景 | 整帧 P50 / P95（ms） | GI 合计 P50（ms） | 世界端（ms） | 屏幕追踪（ms） | 空间降噪（ms） |
|---|---|---|---|---|---|
| Sponza | 21.9 / 22.4 | 5.7 | 0.26 | 3.67 | 1.05 |
| Dungeon | 17.4 / 17.9 | 3.3 | 0.13 | 1.64 | 0.92 |

*计时器精度约 0.07 ms，单个小 pass 的读数只能作参考。*

### 结论与缺口

- 世界端的光照量级在 6 个机位里有 5 个落在 0.8–1.2，不支持“为了能量去换世界端”。
- 剩下的系统性偏差：太阳反弹普遍偏多（1.4–1.5，部分区域到 2 以上），开阔处天空偏少（0.5–0.7），有顶封闭空间仍有天空漏光（Dungeon auto-0 为 2.09）。这三项属于世界端的精度问题，需要分别定位。
- Sponza 的 GI 超出预算 1.2 ms，超出部分全部在屏幕端。
- 缺口：两个场景只测了一个太阳角度，而且都是静止相机；Bistro 没有测；步数耗尽的修复只跑过着色器编译和参考对比，没有跑完整回归。


## 参考来源

\[1\] [https://juretriglav.si/surfel-based-global-illumination-on-the-web/](https://juretriglav.si/surfel-based-global-illumination-on-the-web/)

\[2\] [https://developer.mozilla.org/en-US/docs/Web/API/GPUSupportedLimits](https://developer.mozilla.org/en-US/docs/Web/API/GPUSupportedLimits)

\[3\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)

\[4\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-performance-guide-for-unreal-engine](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-performance-guide-for-unreal-engine)

\[5\] [https://gpuopen.com/fidelityfx-brixelizer/](https://gpuopen.com/fidelityfx-brixelizer/)

\[6\] [https://gpuopen.com/manuals/fidelityfx\_sdk/techniques/brixelizer-gi/](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/brixelizer-gi/)

\[7\] [https://github.com/godotengine/godot/pull/86007](https://github.com/godotengine/godot/pull/86007)

\[8\] [https://arxiv.org/html/2009.10796](https://arxiv.org/html/2009.10796)

\[9\] [https://arxiv.org/html/2310.19855v1](https://arxiv.org/html/2310.19855v1)

\[10\] [https://arxiv.org/abs/2607.20384](https://arxiv.org/abs/2607.20384)

\[11\] [https://arxiv.org/html/2301.11376v2](https://arxiv.org/html/2301.11376v2)

\[12\] [https://github.com/SamG-Coder/solstice](https://github.com/SamG-Coder/solstice)

\[13\] [https://docs.godotengine.org/en/stable/tutorials/3d/global\_illumination/using\_sdfgi.html](https://docs.godotengine.org/en/stable/tutorials/3d/global_illumination/using_sdfgi.html)

\[14\] [https://theisegoria.github.io/nanite-lumen/nanite-lumen.pdf](https://theisegoria.github.io/nanite-lumen/nanite-lumen.pdf)

\[15\] [https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/](https://knarkowicz.wordpress.com/2022/08/18/journey-to-lumen/)

\[16\] [https://www.ea.com/news/gibs-lighting-ea-sports-college-football-25](https://www.ea.com/news/gibs-lighting-ea-sports-college-football-25)

\[17\] [https://www.resetera.com/threads/embark-studios-arc-raiders-releases-open-source-renderer-kajiya.529936/](https://www.resetera.com/threads/embark-studios-arc-raiders-releases-open-source-renderer-kajiya.529936/)

\[18\] [https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md](https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md)

\[19\] [https://discussions.unity.com/t/bad-ssgi-and-ssr-performance-and-noise/895757](https://discussions.unity.com/t/bad-ssgi-and-ssr-performance-and-noise/895757)
