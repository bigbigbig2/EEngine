---
id: research/2026-12-12-endgame-architecture-review
state: history
verifies:
  files:
    - AGENTS.md
    - docs/PRODUCT.md
    - docs/WEBGPU.md
    - docs/performance/README.md
    - engine/src/shaders/view_geometry_route.ts
    - engine/src/shaders/view_geometry_sw_raster.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/lighting_brdf.ts
    - engine/src/shaders/restir_di.ts
    - engine/src/render/vsm/VsmCapabilities.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/gi/gi_scene_query.ts
    - engine/src/shaders/sssr/sssr_temporal.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/PrevLitHistory.ts
    - engine/src/gpu/GeometryProductGpuBudget.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/PreparedPipeline.ts
    - tools/gpu-oracle.mjs
---

# EEngine 终局架构重审与前沿调研：在纯 WebGPU 上同时逼近 Cycles 画质与硬件 Roofline

> **相关提案**：[诊断真值与 Roofline](2026-12-12-diagnostics-truth-and-roofline.md) · [时域超分](2026-12-12-temporal-upscaling.md) · [天气与环境光传输](2026-12-12-weather-and-environment.md) · [目录](README.md)。本文在三者基础上深化，不重复其结论；与它们冲突处以本文第 1.2 节的补核为准。

> **文档性质**：研究提案（Research Proposal），不是实施计划。基于对 `HEAD = a774b091` 工作树（含 M4 在途未提交改动）的只读静态读码、联网调研与理论账本推导。全程未运行 shell 写操作、测试、浏览器、WebGPU 或 Blender。文中所有 `文件:行` 以 2026-12-12 工作树为准；M4 合入后部分行号会漂移。所有性能数字凡未标"实测"者均为**推导值**，结论都需经第 7 节的证伪微基准确认后才能转为 `design/` 文档或模块卡。
>
> **评判标尺**：AGENTS.md 全局目标——画质与 Cycles 在静态与 60 FPS 动态序列上 CVVDP JOD ≥ 9.5、FLIP median ≤ 0.05、11+ 光传输分项能量闭合残差 ≤ 0.1%；性能以 $\eta = T_{floor}/T_{measured}$ 为唯一口径，覆盖 P1 稳态、P2 长尾、P3 冷启动与 P4 关闭态 0 Pass / 0 Byte。
>
> **硬件档**：开发卡 GTX 1650 Ti（TU117，1024 shader，无 RT/Tensor Core）[[1](https://www.notebookcheck.net/NVIDIA-GeForce-GTX-1650-Ti-Mobile-GPU-Benchmarks-and-Specs.452628.0.html)]，128-bit GDDR6、192 GB/s [[2](https://technical.city/en/gpu/GeForce-GTX-1650-Ti-mobile)]；对照卡 RTX 2060 SUPER，2176 shader、8 GB、256-bit、448 GB/s [[3](https://www.techspot.com/specs/gpu/205738-nvidia-geforce-rtx-2060-super.html), [4](https://www.techpowerup.com/review/nvidia-geforce-rtx-2060-super/)]。WebGPU 不暴露 RT Core，所以两张卡在本平台上都只能做 compute 软件光追。

本报告回答的核心命题是：**在没有 RayQuery、没有 Mesh Shader、没有真 bindless 的 WebGPU 上，EEngine 现有架构离"Cycles 95% + Roofline"到底差在哪里，哪些差距调参调不过去，以及应该用什么结构替换。** 一句话结论先放在这里：

1. **画质最大的系统性偏差不是某个效果缺失，而是"有偏估计器链"。** 反射与时域栈中有 11 处依赖样本值的截断或加权，方向一致地吃掉高光能量；直接光 GGX 没有多散射补偿；局部光衰减窗口在半截断距离处吞掉 12%。这些都与"0.1% 能量闭合"在原理上不相容，必须在估计器层改，而不是调常数。
2. **性能最大的缺口集中在三处 η≈0.04 的热点**：植被（alpha/风场被排除出软光栅，推导 ~9.9 ms vs 下限 ~0.41 ms）、ReSTIR DI（8 盏光实测注释 15–17 ms vs 带宽下限 ~0.6 ms）、精确三角形查询（每 workgroup 1 条射线，SIMD 利用率 1/32）。三者的根因都是**可见性/几何表示**，不是着色。
3. **终局几何表示应是"三层可见性"**：Hi-Z 屏幕追踪 → 近场（≤8 m）簇级量化宽 BVH（cook 期按 OEG meshlet 生成、运行时只拼 TLAS）→ 远场 World SDF。纯 SDF 永远表达不了薄面与镂空；全场景 CWBVH 在 1650 Ti 上全长射线 0.5 spp 推导约 41 ms，不可行；近场短射线 + 选择性镜面约 2–4 ms，条件可行。
4. **4 GiB 档的显存在架构上已经超订**：源码默认池上限之和约 3.0 GiB，还不含 FrameGraph transient 与历史缓冲；没有统一账本、没有 OOM 反压。这是 P2 长尾的定时炸弹。
5. **测量体系本身有两个让 Roofline 数字失真的盲区**：GPU oracle 启动 Chrome 时没有关闭 timestamp 100 µs 量化，且跑在 Vulkan 后端而非用户默认的 D3D12；寄存器/spill 在 D3D12 路径完全不可观测。"0 spill"目前没有任何门禁。

## 1. 研究方法、证据基线与对调研线结论的修正

### 1.1 方法

本轮把十大模块拆成 10 条并行调研线（T1–T10），每条线都要求：先读源码给出 `文件:行` 事实，再联网对标外部实现或论文，最后给出带推导的字节/时间/显存账本、结构性盲区、2–3 条候选路线、重设计要点与 1–2 天可完成的证伪微基准。第一轮执行时设备掉线，T1–T9 产出缺仓库证据，已全部作废并在设备在线时重跑；重跑后每条线有 12–64 个不重复的源码锚点与 7–13 个外部来源。T10（校验体系）外部部分合格，仓库侧由本报告合成时补核。

### 1.2 合成阶段的仓库补核与对调研线结论的更正

合成时我对几条关键但相互矛盾或证据不足的结论做了二次读码，结果如下，正文均按更正后的口径书写：

| 调研线原结论 | 补核位置 | 更正 |
|---|---|---|
| T4：World SDF atlas 实为 `r32uint`，显存记账 `atlasBytes` 少计 4 倍（50 MB vs 12.6 MB） | `engine/src/render/gi/GiWorldSdf.ts:258-260` 创建 `format: "r8unorm"`、`dimension: "3d"`，注释写明 6.00 MiB/级、合计 12.00 MiB；`:273` `atlasBytes = 2 * atlasW * atlasH * atlasD` | **撤回"少计 4 倍"**。现役是 r8unorm，记账正确。真正的问题是 `shaders/gi/gi_world_sdf.ts:19-37` 头注释仍写 `r32uint` 与"保守最近邻"，属文档漂移；Wave 3 已经启用硬件三线性（`GiWorldSdf.ts:259`） |
| T5：`prev_lit_hdr` 是 TAA 输出，反射命中继承 TAA 偏差形成递归污染 | `engine/src/render/program/FrameProgramLowering.ts:2541-2571` 捕获 Pass 读取 `nativeHdr` | **削弱为"未证实"**。捕获读的是当帧原生 HDR 而非 TAA 输出，TAA 递归污染不成立；但捕获本身有两处新偏差，见下一行 |
| （新发现）反射命中源的预滤波 | `engine/src/render/PrevLitHistory.ts:59-80` 半分辨率 2×2 同实例锚点平均、`min(rgb, 65000)`；`:96-108` mip 下采样使用 Karis 权重 `w = 1/(1 + 0.02·lum)` | **新增偏差点 B11**：光泽反射所读的 mip 链本身是 Karis 加权平均，对亮像素有系统性压暗，注释自述目的是"抑制 >50 的单像素 firefly" |
| T10：Roofline 计时是否去量化未知 | `tools/ecp/daemon.mjs:25` 带 `--enable-webgpu-developer-features`；`tools/gpu-oracle.mjs:365` 启动参数只有 `--enable-features=Vulkan,UseSkiaRenderer` 与 `--enable-unsafe-webgpu`；`tools/gpu-oracle/registry.mjs:147,303,375,415,594,628` 多个 oracle 依赖 `timestamp-query` | **ECP 路径已去量化，GPU oracle 路径没有**（除非经 `chromeArgs` 另行追加，未证实）。另外 oracle 强制 Vulkan 后端，而 Windows Chrome 默认 D3D12，计时口径与用户运行口径不同 |
| T10：`validation/labs` 能否承载独立证伪 Lab 未知 | `validation/labs/` 下已有 20 个 lab，其中 `pso-compile-attribution/`（capture/analyze/replay/program-diff/vt-equivalence）、`xegtao-lab/`、`sssr-kitchen/`、`pine-forest/`、`geometry-window-overhead/` 均为独立入口 | **可以承载**。第 7 节的微基准按这些先例放进 `validation/labs/<name>/` |

### 1.3 证据等级约定

- **代码事实**：给出 `文件:行`，可直接复核。
- **推导**：给出公式与输入，输入来自代码常量或公开规格。
- **未证实**：推不出或需要 GPU 实测，给出最小验证方法。本轮严格只读，所有需要 GPU 的验证都只给方案，按 AGENTS.md 需用户下令、GPU 串行执行。

## 2. 全景现状与终局差距矩阵

### 2.1 十大模块差距矩阵

成熟度用 L0–L4 表示：L0 缺失，L1 原型/大量手调常数，L2 可用但有结构偏差，L3 工业成熟、只剩局部问题，L4 达到终局口径并有门禁保护。

| # | 模块 | 现役结构（关键代码） | 成熟度 | 距 Cycles 95% 的核心物理障碍 | 距 Roofline 的核心性能/显存瓶颈 |
|---|---|---|---|---|---|
| 1 | 虚拟几何与可见性 | 三流 SoA 簇 80 B（`gpu/ResidentClusterAbi.ts:2-23`）；奇异值 SSE 上界（`shaders/hierarchy_lod.ts:81-93`）；SW 光栅 Spec A 64 位 vec2u atomic / Spec B 两遍 32 位（`shaders/view_geometry_sw_raster.ts:19,483,774-857`）；阈值 16 px（`ResidentClusterAbi.ts:27`） | 不透明 L3；植被 L1 | masked/wind 簇被排除出 SW（`view_geometry_route.ts:138-147`），亚像素针叶只剩二值单样本，动态下方差 α̅(1−α̅) 无法收敛到 Cycles 的积分覆盖率；几何/impostor/体素之间没有覆盖率与反照率守恒契约；周边 SSE Boost（`hierarchy_lod.ts:140-149`）是视角相关偏差 | 植被走 HW 2×2 quad，推导 8 层 overdraw 时约 1.9 GB/帧、1650 Ti ~9.9 ms，对理想 SW 掩码 ~0.41 ms，η≈0.04；HZB 用 rg32float 存 min+max（`render/HierarchicalZBuffer.ts:3,28`），max 通道消费者未证实 |
| 2 | 表面材质与帧图 | VisBuffer rg32uint+depth32（`render/surface/NativeSurface.ts:1355-1361`）→ Split-MRT 16 B + 全尺寸 RT3 16 B（`shaders/deferred_surface_read.ts:27-37`；`NativeSurface.ts:344-356`）→ 延迟光照；执行分桶 8×8 tile、≤32766 bin（`shaders/native/native_execution_bins.ts:33-38`） | L2 | 直接光 GGX 无多散射补偿（`shaders/lighting_brdf.ts:53-86`；`opaque_deferred_lighting.ts:3575-3586`），只有太阳路径补偿（`:4191`）；能量补偿 3 份实现；闭包 ABI 272 B 缺 sheen/各向异性/吸收/thin-walled（`gpu/GpuClosureMaterialAbi.ts:10-41`）；透明只有单层分离透明（`render/surface/NativeTransparency.ts:557-562`） | 双重物化：推导 1080p ~184 MB/帧，理论最小 ~66 MB，η_bw 上限 ≈0.36；RT3 全屏驻留但只有 5–15% 像素使用；两条 Pass 1 的导数来源不同（有限差分 vs quad dpdx），VT 页请求不一致 |
| 3 | VSM 与海量光源 | 页 64+边框 4、10 clip、High 档 4096 atlas 3136 槽（`gpu/GpuVsmProjectionAbi.ts:2-4`；`render/vsm/VsmCapabilities.ts:55-66,182-218`）；静/动双层缓存（`shaders/vsm/vsm_foliage_wpo.ts:18-62`）；Local VSM ≤64 灯/128 face（`gpu/GpuLocalVsmAbi.ts:7-10`）；ReSTIR DI 16 B/px（`shaders/restir_di.ts:2-44`） | 太阳 L3；局部光 L1 | 无 SMRT（全仓检索零命中），PCSS 单层 blocker 估计；第 65 盏灯起无阴影（`render/vsm/LocalVsmDirector.ts:151-152`）；衰减窗口在 d=0.5·cutoff 处 −12%（`shaders/light_attenuation.ts:16-30`）；面光"LTC × 点源可见性"乘积近似 | ReSTIR 8 盏灯 15–17 ms（`restir_di.ts:30-34` 实测注释）对带宽下限 ~0.62 ms，η≈0.04；瓶颈在可见性（VSM PCSS tap）与 ALU；边框浪费 21% 物理页；Bounded 档 438 fine 页低于 1080p 需求下界 |
| 4 | 全局光照 | 16 px 屏幕探针 8/32 射线（`shaders/gi/gi_screen_probe.ts:13,164-173`）→ 屏幕追踪 → 两级 World SDF 0.1 m/±8 m 与 0.5 m/±40 m（`gi_world_sdf.ts:56-59`）→ 世界哈希辐射度 cell 2^18×48 B、反馈式无限弹射（`gi_surface_cache.ts:56-92`） | 8 m 内 L2；远场/植被 L1 | 粗级 0.5 m 无法区分 <1 m 薄板，细级保证半径仅 7.35 m（`gi_world_trace.ts:43,476-512`）；单 cell 单辐射度平均掉林冠法线分布；无发光体/局部光 NEE；注释自承存在噪声相关的偏亮级（`gi_surface_cache.ts:95-97`）；看不到云（W1） | 追踪 DRAM 下限 quality 档 ~0.35 ms（1650 Ti），实际受 warp 分歧与依赖延迟限制；cache 更新为全量 dispatch 加哨兵 lane（`gi_surface_cache.ts:33-42` 自述未测） |
| 5 | 混合反射 | FFX 式 Hi-Z（`shaders/sssr/sssr_intersect.ts:376-415`）→ SDF/SurfaceCache 镜面队列（`:788-858`）→ 单 Pass 时空降噪（`sssr_temporal.ts:10-17`） | 追踪 L3；降噪 L1–L2；能量闭合 L0 | `maxRoughness=√0.2≈0.447`、fadeEnd 0.55（`render/reflections/ScreenSpaceReflectionsSettings.ts:34-43`）→ r∈[0.45,0.6] 没有任何追踪信号；VNDF 截尾 12–75% 不重归一化（`sssr_intersect.ts:641-648`）；背面命中判 0，内反射缺失（`:436-437`）；置信度是几何启发式而非可见性 | Denoise DRAM 上界 ~179 MB/帧（L2 后约 1/3–1/4）；估计 80–100 VGPR（未证实），Turing 占用率 ~50% |
| 6 | 大气、体积、天气、植被光学 | Hillaire 式大气；Froxel 160×90×64 三张 rgba16f 21.1 MiB（`render/environment/FogView.ts:29-36,93`）；植被 Filament SG 透射（`lighting_brdf.ts:128-193`） | 大气 L3；耦合 L1 | 已有提案 W1–W7 之外：植被透射 `trans_vis` 底 0.15、wrap ndl 底 0.18、随太阳方向的光泽（`lighting_brdf.ts:192`；`shaders/foliage/foliage_optics.ts:278-298`）违反白炉；背光透射直读晴天环境图（`shaders/foliage/ground_cover.ts:1267-1271`）；雾中局部光 `1/(d²+cell_r²)`、g 钳 ±0.35（`volumetric_fog.ts:247-250`）；WPO 姿态三处不一致 | 带宽不是瓶颈（Froxel balanced 推导 0.154 ms@1650 Ti）；瓶颈是注入 Pass 的 ALU 与依赖采样，η 未实测 |
| 7 | 时域重建、超分、降噪 | Native TSR 2-Pass（生产 `renderScale<1` 路径，见已有超分提案）；Karis max3 可逆 tonemap 域累积（`render/temporal/NativeTaaRuntime.ts:110-118,691-695`）；Lottes 反闪烁（`:681-689`）；XeGTAO 时域（`shaders/xegtao/xegtao_temporal.ts`） | L2 | T 域 EMA 的 Jensen 偏差 $\hat x = pL/(1+L(1-p))$，L=1、p=0.5 时 −33%；SSSR 与 TAA 串联静止延迟推导 ≈76 帧；TAA 只用表面 MV，不用反射虚像 MV（新根因 R9） | 历史缓冲合计 ~90 MB（1080p）；多层时域滤波重复累积，方差过度压低而延迟叠加 |
| 8 | VT、资产与流送 | 144 px 页（128+2×8 gutter）、三类池 64/64/16 MiB（`gpu/VirtualTextureAbi.ts:1-61`）；3 槽反馈环（`VirtualTextureFeedback.ts:27-50`）；OEGPACK V7、bootstrap ≤64 MiB（`assets/OegPackV7.ts:415-419`）；几何每帧 8/2 MiB 上传（`gpu/GeometryPageScheduler.ts:444-445`） | 单子系统 L3；跨系统 L0 | 反馈到可见下限 3 帧、含网络 5–8 帧；`prefetch:false`、`screenPriority:false`（`VirtualTextureAbi.ts:57-58`）；promotion 与 VT 二元分流使画质依赖加载顺序 | 默认池上限之和 ≈3.0 GiB（不含 transient/历史）；无统一账本、无 OOM 反压；运动帧 CPU 解码/发布 0.15–0.36 GB/s，比 PCIe 低 30–80 倍（`GeometryPageScheduler.ts:141-142` 实测注释） |
| 9 | WebGPU 执行、PSO、寄存器 | PreparedPipeline fail-fast 异步编译（`gpu/PreparedPipeline.ts:2-3,50-55`）；单一 render-frame submit 白名单（`gpu/GpuQueueEvidence.ts:4-63`）；能力键 sg/f16/immediates（`shaders/subgroup_primitives.ts:31-70`） | L2–L3 | f16 只有 10 位尾数、上限 65504，若作累加器会截断 HDR 高光（`opaque_deferred_lighting.ts:3653,3828` 的 `${H4}` 存储是否预曝光未证实） | ~50 个直接 Async 编译点与 ~9 个直接 `queue.submit` 绕过统一账本；6 处 `layout:"auto"`；197 KB、12 入口的 uber kernel 寄存器/spill 在 D3D12 下不可观测 |
| 10 | 真值校验与 Roofline | 门禁拓扑与 S0 测量缺陷见已有诊断提案；ECP 去量化（`tools/ecp/daemon.mjs:25`）；GPU oracle Vulkan、未去量化（`tools/gpu-oracle.mjs:365`） | L1–L2 | 均值闭合可被正负误差抵消；材质与光照误差可互相补偿；单曝光 FLIP 看不到 HDR 暗部与高光；Cycles 参考噪声底未校准 | 100 µs 量化下 σ≈28.9 µs，短 Pass 的 η 不可信；无硬件计数器，算术强度只能建模；笔记本降频使 T_measured 漂移 |

### 2.2 矩阵的三个读法

**第一，画质差距集中在"估计器"而非"特性"。** 十个模块里有六个的首要物理障碍是同一类问题：在某个地方用依赖样本值的权重、截断或经验底数换取稳定或亮度。Karis/Lottes/firefly/VNDF 截尾/候选选择/置信度暗化/prev-lit Karis mip（模块 5、7），植被 0.15/0.18 底数（模块 6），衰减窗口与雾 `cell_r`（模块 3、6），GI 噪声相关偏亮级（模块 4）。它们单独看都"有道理"，合起来就让"11 分项残差 ≤0.1%"在原理上不可达。

**第二，性能差距集中在"可见性"。** 三个 η≈0.04 的热点（植被光栅、ReSTIR 可见性、精确三角形查询）都不是着色或带宽问题，而是"用哪种几何表示回答'这条线/这个像素看见了什么'"的问题。只要可见性表示不换，着色侧再优化也只是在 4% 的效率上做文章。

**第三，跨系统契约几乎全部缺位。** 单个子系统的成熟度普遍到了 L3，但以下五个跨系统契约在代码里都不存在：统一显存账本（模块 8）、统一辐射度定义（同一盏灯在表面与雾中的衰减与相位，模块 3/6）、统一风场姿态（主视图/VSM/GI，模块 6）、统一覆盖率口径（哈希 alpha vs Castaño 缩放，模块 1/6）、统一编译与提交账本（模块 9）。现有路线图 M3b–M8 是按特性排的，没有任何一个里程碑承担这些契约。

## 3. 作者可能忽略的致命盲区：12 个必须在架构或算法层正面解决的深水区

下面每一条都满足三个条件：有代码锚点；有推导说明为什么调常数调不过去；现有 M3b–M8 路线图没有任何里程碑显式承担它。排序按"对双目标的阻断程度 × 越晚处理越贵"。

### BS-1 有偏估计器链：11 处同向吃能量，与 0.1% 闭合在原理上冲突

**现象与代码**。反射与时域栈中依赖样本值的截断或加权共有 11 处，方向全部是"变暗"或"lobe 变窄"：

| # | 位置 | 机制 | 偏差 |
|---|---|---|---|
| B1 | `shaders/sssr/sssr_temporal.ts:324-338` | firefly 截断 `cap = max(μ+12σ, 32μ)+4` | 重尾时 −q(K−32)μ |
| B2 | `sssr_temporal.ts:340-350` | 预时域空间混合 | 梯度处空间偏差 |
| B3 | `sssr_temporal.ts:408-413` | 按"离邻域均值近"选重投影候选 | 自我强化偏向暗解 |
| B4 | `sssr_temporal.ts:427-431` | 方差裁剪，静止 glossy 放宽到 ±(12.5σ+0.9·hist) | 运动时偏暗；静止时实际不裁剪 → 滞后 |
| B5 | `sssr_temporal.ts:437-440` | 置信度暗化 `conf *= max(clip/sel, 0.35)` | 偏暗 |
| B6 | `sssr_intersect.ts:641-648` | VNDF 截尾 t=0.25/0.65/0.88，无重归一化 | 光晕丢失，Δ=(1−t)(E_{u<t}[L]−E_{u≥t}[L]) |
| B7 | `render/temporal/NativeTaaRuntime.ts:110-118,691-695` | Karis max3 可逆 tonemap 域 EMA | Jensen 偏差 |
| B8 | `NativeTaaRuntime.ts:681-689` | Lottes 反闪烁，权重依赖 \|Lc−Lh\| | 高光变暗 |
| B9 | `NativeTaaRuntime.ts:270-274` | Catmull-Rom 上限截到 ring_max | 轻微变暗 |
| B10 | `sssr_temporal.ts:≈359` | 统计矩在 L/(1+L) 压缩域估计 | 亮像素 σ 低估，间接影响裁剪 |
| B11 | `render/PrevLitHistory.ts:96-108` | 反射命中源 mip 链 Karis 权重 w=1/(1+0.02·lum) | 光泽反射读到的亮像素被压暗 |

**为什么调不过去**。以 B7 为例，设像素样本以概率 p 取 L（max3 归一化），其余为 0。T 域平均 $m = pL/(1+L)$，回线性域 $\hat x = T^{-1}(m) = pL/(1+L(1-p))$，真值 pL，相对偏差 $1/(1+L(1-p)) - 1$。L=1、p=0.5 时 −33%；L=10、p=0.1 时 −90%。这个偏差与 L 的绝对值、与 p 的分布同时相关，任何全局增益都补不回来。B1 的 `+4` 是物理辐亮度单位的绝对常数（`sssr_temporal.ts:325-327` 注释），偏差随场景曝光标定而变，不满足尺度不变性。Karis 2014 的设计目标就是"用偏差换闪烁稳定"，FSR 3.1 也在 tonemap 域累积，它们追求的是感知重建，不是无偏均值；AMD 的 max3 可逆 tonemapper 解决的是色相偏移而非能量守恒 [[5](https://gpuopen.com/learn/optimized-reversible-tonemapper-for-resolve/)]。

**架构层答案**：所有时域/空间滤波器必须满足一条"估计器契约"——权重只能依赖几何量（深度、法线、运动、lobe 宽度、方差估计），不能依赖样本值本身；任何"防 firefly"都必须改成无偏替代（分层/蓝噪声采样、比值估计、或在 Cycles 参考侧用同一 clamp 并单列为"截断损失"分项）。见第 5.2 节。

### BS-2 海量光源的天花板是可见性，不是采样

**代码**。ReSTIR DI 的最终可见性函数 `restir_eval_local_shadow_for_light` 由 `${shadowFnBody}` 注入，实质是采样 Local VSM（`shaders/restir_di.ts:1400-1409,1490`）；Local VSM 硬上限 64 灯 / 128 face（`gpu/GpuLocalVsmAbi.ts:7-10`；`render/vsm/LocalVsmDirector.ts:151-152`）；屏幕空间 Bend SSS 最多 4 盏（`render/lighting/BendScreenSpaceShadowsPass.ts:19`）。注释实测 1650 Ti 1080p：直接循环 ~1 ms/盏，ReSTIR Mode B 3 盏 7.7 ms、8 盏 15–17 ms（`restir_di.ts:30-34`），与设计文档分账一致。

**推导**。reservoir 16 B/px，一轮 temporal+spatial 读写约 120 MB，带宽下限约 0.62 ms，η≈0.04。剩余时间来自 16 候选 × LTC/MRP 目标函数（ALU+LUT）、spatial 重估时的 VSM PCSS tap（每次 16–32 次）、以及寄存器压力（`opaque_deferred_lighting.ts:985` 注释提到要把 live VGPR 减半）。更致命的是扩展曲线：ReSTIR 的成本与 N 几乎无关但常数约 15 ms，而阴影受 64 盏硬上限约束；100 盏动态光每帧都要全量失效 Local VSM，栅格成本 Σ(caster×页) 随灯数线性增长，无法摊销。物理配额上 High 档局部光 1024 槽 ÷ 128 face ≈ 8 页/face，而 32×32 页的 face 全分辨率需要 1024 页。

**外部对照**。MegaLights 的核心正是"每像素固定数量的射线射向重要光源"，把成本与灯数解耦 [[6](https://dev.epicgames.com/documentation/tr-tr/unreal-engine/megalights-in-unreal-engine)]；Arm 已把它下放到移动端，说明随机可见性路线在带宽受限硬件上成立 [[7](https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/lighting-at-scale-bringing-hundreds-of-dynamic-lights-to-mobile-with-unreal-megalights)]。ReSTIR 原论文的前提本来就是光线可见性 [[8](https://cs.dartmouth.edu/~wjarosz/publications/bitterli20spatiotemporal.html)]。EEngine 选出了样本却用 shadow map 回答可见性，等于继承了 shadow map 的灯数天花板。M3b–M8 里没有"随机可见性通道"这一项。

### BS-3 植被是每个子系统都"选择退出"的负载

这是本轮最大的跨模块发现。植被（尤其是 alpha 镂空 + 风场 WPO）在每一个子系统里都被当作例外处理，于是"200 万棵松林"这种负载在所有子系统里同时落到最差路径：

- **光栅**：masked/hashed/wind 一律走 HW（`shaders/view_geometry_route.ts:138-147`），亚像素针叶按 2×2 quad 着色。推导：1080p 林冠覆盖 60%（124 万 px）、8 层针叶 overdraw、每次 FS alpha fetch ~48 B → 124 万×8×4×48 B ≈ 1.9 GB/帧，1650 Ti ~9.9 ms；理想 SW 加 1-bit alpha 掩码约 79 MB、~0.41 ms。8 层 overdraw 是假设值，需 `tools/pine-forest-audit` 实测。
- **精确查询**：`shaders/gi/gi_scene_query.ts:701` 对动态实例（`dynamic_revision != 0`）与透明实例直接返回 `GI_QUERY_UNSUPPORTED`；`:730` alpha-tested 不进入 `anyOpaque` 早退。最需要真实三角形的薄几何恰好进不来。
- **SDF**：0.1 m brixel（`assets/MeshSdfFormatV1.ts:9-20`）对 mm–cm 量级的叶片要么消失要么膨胀；距离场是标量，无法编码覆盖率 [[9](https://forums.unrealengine.com/t/lumen-gi-and-reflections-feedback-thread/501108/88)]。
- **GI 表示**：0.125 m cell 存单一辐射度，林冠内叶片法线随机，L_o 被平均；无透射项。
- **光学**：Filament SG 前向散射 + wrap，`trans_vis = mix(vis, 1, 0.15·(1−thickness))`（`shaders/lighting_brdf.ts:192`）在任何 vis>0 处注入至少 0.15·(1−t) 的透射可见度；`isotropic_ndl = clamp(0.18+0.46·ndl, 0.02, 0.78)`（`shaders/foliage/foliage_optics.ts:278-281`）；`crown_fresnel_sheen` 乘 `dot(N,sun)·0.5+0.5`（`:296-298`），即材质随太阳方向变化。Cycles 的 Thin Wall 是"层围绕基底镜像、厚度为零的平板" [[10](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/principled.html)]，旧的 Translucency+Principled 混合本身就被认为不物理 [[11](https://www.francescomilanese.com/es/tutorials-es-all/tut-213-es-b3d-thin-wall-blender-5-2-material.html)]。
- **姿态**：VSM 在 35 m 外冻结 WPO（`shaders/vsm/vsm_foliage_wpo.ts:14-16,97-111`），GI 表面缓存与世界 SDF 检索不到 wind/wpo（静止姿态），主视图仍在摆动。
- **覆盖率**：地被用 Castaño 覆盖保持 mip（`render/foliage/GroundCover.ts:22-27`，`maxAlphaBoost=2.4`），主 MASK 材质用 Godot 哈希 alpha（`shaders/alpha_hash.ts:1-84`），两种口径并存，叠加时会过覆盖，封顶时会变稀。Castaño 指出标准 mip 下 alpha 测试覆盖率逐级下降 [[12](https://www.ludicon.com/castano/blog/articles/computing-alpha-mipmaps/)]。
- **远景过渡**：几何、impostor（`render/foliage/OctahedralImpostorPass.ts:604-608` 单独输出 r32uint+depth）、体素（`assets/GeometryAbiV5.ts:36-38` 有 ABI、无主视图消费者）之间没有能量守恒契约。UE 5.7 的 Nanite Foliage 正是用体素表示远景植被来解决这一点 [[13](https://medium.com/@thirdspaceinteractive/unreal-engine-5-7-nanite-foliage-a-game-changer-for-real-time-vegetation-c8e9692df3b5), [14](https://80.lv/articles/get-a-glimpse-of-nanite-foliage-with-voxel-representation-in-ue5-7)]，社区也报告过 Nanite 树叶远处消失 [[15](https://medium.com/@shinsoj/notes-on-foliage-in-unreal-5-3522b6eb159f)]。

**架构层答案**：把"植被"从例外改为一等公民，需要同时落地四个契约：可编程 SW 光栅（掩码与 wind 进 SW）、近场 BVH 叶内 any-hit、`ThinSlabResponse{R,T}` 薄壁光学合同（R+T+A=1）、`WindPoseLOD(d)` 姿态合同与 `CoverageLodContract`（各级 |Δ(α̅·ρ)| ≤1%）。见第 5.1 与 5.3 节。

### BS-4 精确三角形查询（M7 的底座）在结构上不可扩展

**代码**。`shaders/gi/gi_scene_query.ts:10-13` 每个 workgroup 只跑 1 条射线；NVIDIA 上一个 workgroup 至少占一个 32 宽 warp，SIMD 利用率 1/32。节点是 32 B 未量化 AABB 的 BVH4（`render/gi/GiSceneIndex.ts:10`，`gi_scene_query.ts:797-801` 移植自 pmndrs/bvh 与 tinybvh `BVH4_GPU::Intersect`）；预算约 256 次节点访问、768 次三角形测试（`render/gi/GiSceneQuery.ts:280`）；顶层实例上限 65,536；refit 逐层 `storageBarrier` 且只在单个 128 线程 workgroup 内执行（`gi_scene_query.ts:88-116`）；遍历栈 `array<u32, 32>` 私有数组（`gi_world_sdf.ts:295`），在 NVIDIA 上大概率落到 local memory；watertight 求交的许可证注释明写"不包含宽 BVH 遍历"（`shaders/gi/gi_watertight-LICENSE.txt:23-25`）。

**推导**。最坏单射线字节：256×4×32 B ≈ 33 KB + 768×48 B ≈ 37 KB ≈ 70 KB，是 CWBVH 典型值（~2.6 KB）的 ~25 倍。CWBVH 每节点 80 B [[16](https://github.com/jan-van-bergen/GPU-Raytracer/blob/master/README.md)]，非相干射线比 Aila 2012 快 1.9–2.1 倍且内存为未压缩 BVH 的 35–60% [[17](https://users.aalto.fi/~laines9/publications/ylitie2017hpg_paper.pdf)]。设计文档把 M7 定位为"稀疏精确 Hit Lighting"，但如果第 5.1 节的三层可见性成立，近场 BVH 就要承担每帧 10^5–10^6 量级的射线，现有底座差了两个数量级，而且 1/32 利用率与 65,536 实例上限都不是参数，是数据结构。

### BS-5 VisBuffer 之后又物化一份 G-Buffer：VisBuffer 的收益被抵消

**代码**。`NativeSurface.ts:1355-1361` 强制 VisBuffer rg32uint + depth32（12 B/px）；随后 Split-MRT RT0/RT1/RT2 共 16 B，RT3 `rgba32uint` 16 B 只要 `hasExtended` 就整帧全尺寸分配（`NativeSurface.ts:344-356`），而头注释称只有 5–15% 像素读写（`deferred_surface_read.ts:8-9`）。

**推导**。1080p 读写：Vis 2×24.9 + MRT 3×33.2 + RT3 3×3.3 + bins 2×12.4 ≈ 184 MB/帧，1650 Ti 下限 ~0.96 ms；理论最小（Vis 写读 + 一次 HDR rgba16f 写）≈ 66 MB、~0.35 ms，**η_bw 上限 ≈0.36**。差额来自"VisBuffer→MRT→Lighting"的二次物化，正是 Burns & Hunt 要消除的东西 [[18](https://dns01.8ch.net/file_store/4944834ddddcb4314c85980c515d5e9125a2ddb05ea3a7251ca898e6b70b5d4c.pdf)]。另外两条 Pass 1 的导数来源不同：compute 路径 3 点有限差分 + `textureSampleGrad`（`shaders/native/native_material.ts:76-87`），HW 路径用 quad `dpdx/dpdy`（`native_packet_visibility.ts:342-353,924-937`），而 VT lambda 由 `log2(pmax/anisotropy)` 计算（`shaders/virtual_texture.ts:580-585`），所以分流边界上 mip 与 VT 页请求会跳变，在 TAA 下成为闪烁源。粗糙度在 MRT 中 sqrt 重映射（`deferred_surface_read.ts:128-135`），在 SurfaceLite 中线性 UNORM8（`gpu/GpuComputeMaterialAbi.ts:131-138`），同一物理量两种量化。

### BS-6 直接光 BRDF 不守恒：白炉测试必然失败

**代码**。`lighting_brdf.ts:53-86` 与 `opaque_deferred_lighting.ts:3575-3586` 的 GGX 都没有多散射补偿，只有太阳路径额外乘了 `environment_dfg_energy_compensation`（`:4191`）；IBL 侧有两套 Filament 式 `1+f0(1/E−1)` 实现（`shaders/environment_brdf.ts:11-28`；`shaders/native/native_environment_brdf.ts:13-40`，后者还带一个 E 下限 0.28 的多项式近似）；漫反射能量 `1−directional_albedo` 只在 IBL 用。

**推导**。粗糙金属 α=1 时单散射方向反照率约 0.6（Kulla-Conty 量级），直接光漏约 40% 能量；点光、面光与太阳之间口径不一致。Filament 社区已确认"镜面补偿了、漫反射仍按全部入射计算"的同类缺陷 [[19](https://github.com/google/filament/issues/10140)]。修复成本只是一次 DFG LUT 采样，是全引擎"性价比最高"的物理修复，但它要求三份实现收敛成一份，属于跨模块契约，所以一直没人动。

### BS-7 中等粗糙度反射的"追踪真空带"与 TAA 不认识反射运动

**代码**。默认 `maxRoughness = √0.2 ≈ 0.447`、`roughnessFadeEnd = 0.55`（`render/reflections/ScreenSpaceReflectionsSettings.ts:34-43`），注释说明有效上限最后 9/11→1 区间混回 IBL（`:16-21`）。所以 r∈[≈0.37, 0.447] 在向 IBL 混合，r>0.447 完全没有追踪信号，只剩无局部遮挡的预积分 IBL。SSSR 内部有 virtual hit 候选（`sssr_temporal.ts:387-392`，仅在 `alpha ≤ 0.16` 即 r≤0.4 时启用），算法是沿视线延长 ray_dist，只对平面镜成立，不含反射物体运动、不含曲率；而 Native TAA 只用表面 MV。NRD 专门提供"按镜面运动修补 IN_MV 给 TAA/DLSS"的选项 [[20](https://github.com/NVIDIA-RTX/NRD/commit/9f0de98b3a1b13246537596febb9f09f25b92ac0)]。这是已有超分提案 R1–R8 之外的新根因 **R9**。

**为什么调不过去**：把 maxRoughness 调大只会让 Hi-Z 在粗糙 lobe 上产生更多无效步与噪声；r∈[0.3,0.6] 段需要的是世界空间低频追踪 + reservoir 重用，这是表示与估计器问题。

### BS-8 4 GiB 档显存在架构上已超订，且没有任何反压

**代码**（源码默认上限）：VT 三类池 144 MiB + metadata/upload 48 MiB + small promotion 256 MiB（`gpu/VirtualTextureAbi.ts:51-61`）；纹理分配器缓存 128 MiB（`gpu/GPUTextureAllocator.ts:32-33`）；Appearance 256+64+64 MiB（`AppearanceStaticResidency.ts:67-69`）；NativeMaterialProducts 258 MiB（`NativeMaterialProducts.ts:38-39`）；GpuAssetStore 512 MiB（`GpuAssetStore.ts:264`）；几何产品 512 + metadata 256 MiB（`gpu/GeometryProductGpuBudget.ts:2,8`）；View geometry 128 MiB；SW 环 16 MiB；VSM 64 MiB；World SDF 12 MiB；环境 256 MiB（`GpuAuthoredEnvironment.ts:116`）；staging 32 MiB；局部光 6 MiB。

**推导**。合计 ≈3.0 GiB，不含 FrameGraph transient（`framegraph/FrameResourceSummary.ts` 只统计 alias slot，无字节上限）、TAA/TSR/GI/SSSR 历史（1080p 仅反射与 TAA 历史就 ~90 MB）与 swapchain。4 GiB 卡扣掉 DWM 与浏览器自身后可用约 3.3–3.5 GiB（未证实），transient 与历史只剩 300–500 MiB。几何账本是 `WeakMap<GPUDevice, Ledger>` 独立账本（`GeometryProductGpuBudget.ts:21`），`ResourceAccounting.ts:76` 只统计不仲裁；`TextureResidency.ts:39` 的 2 GiB 事务峰值闸大于 4 GiB 卡减去其他池后的余量，在 4 GiB 档起不到保护作用；生产路径没有 `pushErrorScope('out-of-memory')`（只有 `devtools/RendererInstrumentation.ts:555` 监听 `uncapturederror`）。WebGPU 规范把 OOM 定义为可捕获错误 [[21](https://docs.w3cub.com/dom/gpuoutofmemoryerror.html)]，TVM 也是靠 error scope 才把 OOM 从"只打警告"变成可处理 [[22](https://github.com/apache/tvm/pull/17005)]；而 D3D12 原生应用至少能轮询预算并收到变化通知 [[23](https://learn.microsoft.com/en-us/windows/win32/direct3d12/residency)]，WebGPU 完全不暴露。一旦驱动开始换页，P2 的 P99/Max 会出现应用侧无法归因的尖刺。

### BS-9 时域滤波器串联：静止场景延迟 ≈76 帧

**推导**。EMA $h_t=(1-α)h_{t-1}+αx_t$ 的群延迟 τ=(1−α)/α=N−1 帧，稳态方差比 α/(2−α)=1/(2N−1)。SSSR 累积上限受 `history_weight = min(1−1/count, 0.8+0.18·temporalStability)` 约束（`sssr_temporal.ts:417-424`），默认 0.7 时等效 N≈13.5、τ≈12.5；TAA 静止 `max_accum = 64`（`NativeTaaRuntime.ts:671-689`），τ≈63；合计 ≈76 帧（60 Hz 下约 1.27 s），而静止 glossy 又实际不裁剪（BS-1 的 B4）。串联方差比 (1/26)·(1/127)≈1/3300，是过度平滑。光源在静止相机下变化时，反射要 ~76 帧才收敛到 1/e，直接违反"无反射滞后"。每个滤波器单独设计都合理，问题在于没有一个"时域预算 owner"规定一个信号只能被累积一次。

### BS-10 辐射度定义没有单一来源：同一盏灯在墙上和雾里不是同一盏灯

**代码**。表面局部光衰减 `1/max(d,r_eff)²` 再乘窗口 `(1−(d/cutoff)^4)²`（`shaders/light_attenuation.ts:16-30`），在 d=0.5·cutoff 处因子 (1−0.0625)²=0.879，即 −12%；雾中局部光改用 `1/(d²+cell_r²)`，`cell_r = max(0.65, dz·0.75)`，相位 `mix(1/4π, HG(0.4·g), 0.55)` 且 g 钳到 ±0.35（`shaders/atmosphere/volumetric_fog.ts:247-250`），函数内未见阴影查询；植被背光环境项直读晴天环境图集 `−N` 方向（`ground_cover.ts:1267-1271,1764-1768`），只有 `native_surface.ts:1573-1584` 在 `giEnv` 为真时混入 GI；植被湿润 `albedo×mix(1,0.72,0.78w)`、F0→0.036（`shaders/foliage/foliage_weather.ts:89-91`），地表湿润另一套公式（`native_surface_weather.ts:336-345`），注释却声称"Palette & physics match"（`foliage_weather.ts:8-10`）。Cycles 是纯 1/r²；水的 F0 约 0.02（IOR 1.333）。Lagarde 指出只在干湿参数间插值不足以描述水层内散射 [[24](https://seblagarde.wordpress.com/2013/04/14/water-drop-3b-physically-based-wet-surfaces/)]，Frostbite 的统一体积则让所有光源与介质在同一 froxel 内按同一物理量注入并与光追参考对比 [[25](https://www.researchgate.net/publication/281295687_Physically-based_Unified_Volumetric_Rendering_in_Frostbite)]。

### BS-11 GI 的误差是表示偏差而非噪声，且存在噪声依赖的偏亮级

**代码与推导**。保守/无符号 SDF 能区分两面需墙厚 ≳2 voxel：细级 ≥0.2 m、粗级 ≥1.0 m，细级保证半径只有 `(23/2−1)·0.7 = 7.35 m`（`gi_world_trace.ts:43`），`:476-512` 自承粗级在 0.2–0.3 m 薄板上"分不清两面"。cell 尺寸随距离 0.125→2 m（`gi_surface_cache.ts:192-196`），每 cell 只存一个漫反射 L_o（`gi_probe_transport.ts:12-24` 命中辐射度只有 `emission + (sun·cosθ + diffuse·skyIrradiance)/π`），光泽二次反射体被当作 Lambert；没有发光体 NEE，8 rays/probe 命中 1% 立体角发光体的概率约 8%。最关键的是 `gi_surface_cache.ts:95-97` 的注释承认"噪声更小的 cache 读数在下游更亮"——这是一个与噪声水平相关的有偏级，根因未定位，本身就阻断 0.1% 闭合。外部同类：Bevy Solari 的 world cache 在移动光下有拖尾 [[26](https://github.com/bevyengine/bevy/issues/22577)]，在大发光体下比路径追踪暗 16% [[27](https://github.com/bevyengine/bevy/issues/26610)]。Lumen 的卡片对门洞等复杂形体需要拆模型 [[28](https://forums.unrealengine.com/t/lumen-surface-cache-doorway-shapes/619284)]；EEngine 用哈希 cell 规避了卡片投影失真，换来的是单 cell 单辐射度的平均偏差。

### BS-12 Roofline 测量本身不可信，"0 spill"没有门禁

**代码**。GPU oracle 启动参数只有 `--enable-features=Vulkan,UseSkiaRenderer --enable-unsafe-webgpu`（`tools/gpu-oracle.mjs:365`），没有 `--enable-webgpu-developer-features`；而多个 oracle 依赖 `timestamp-query`（`tools/gpu-oracle/registry.mjs:147,303,375,415,594,628`，如 `vsm-resident-raster-timing`）。Chrome 默认把 timestamp 量化到 100 µs [[29](https://developer.chrome.com/docs/web-platform/webgpu/developer-features)]，均匀量化误差 σ_q = q/√12 ≈ 28.9 µs，对 0.5 ms 的 Pass 单次相对误差 ~5.8%，要把均值标准误压到 5 µs 需 n ≥ (28.9/5)² ≈ 34 次，且要求起止时刻相对量化网格随机分布。oracle 强制 Vulkan，而 Windows Chrome 用户默认走 D3D12（Tint→HLSL→DXC），两种后端的编译器与调度不同，计时不能互换。寄存器与 spill 在 D3D12 路径的三层编译（Tint、DXC、驱动）中都不暴露；197 KB、4747 行、12 入口的 `opaque_deferred_lighting.ts` 只有 coarse 入口自述约 44 VGPR（`:887`），其余入口无数据。外加约 50 个 `create*PipelineAsync` 直接调用点与约 9 个直接 `queue.submit`（`render/environment/CloudResources.ts:569`、`render/foliage/OctahedralImpostorAtlas.ts:467,655`、`OctahedralImpostorBaker.ts:1140,1815,1821,1895`、`procedural/ProceduralMaterialBaker.ts:840`、`render/temporal/GpuRadiometryPass.ts:530`）绕过统一账本。层次 Roofline 方法要求把 L1、L2、显存各层带宽画进同一张图 [[30](https://cug.org/proceedings/cug2019_proceedings/includes/files/pap103s2-file1.pdf)]，NERSC 的做法是自动化机器表征 [[31](https://arxiv.org/html/2009.05257v4)]；笔记本 Turing 的频率-功耗特性也与全尺寸卡显著不同 [[32](https://ui.adsabs.harvard.edu/abs/2019arXiv190307486J/abstract)]，T_measured 会随温度漂移。没有同轮 STREAM 校准与去量化，η 的分子分母都不稳定。

## 4. 开源引擎与前沿论文技术选型对比

每个痛点列 2–3 条路线，按同一组维度评估：来源、WebGPU 可行性、每帧带宽、寄存器/LDS 代价、4 GiB 档、8 GiB 档、判定。"可行性"区分三档：**可直接实现**（纯 Core WebGPU）、**依赖可选特性**（需回退路径）、**需模拟**（硬件能力不可用，只能用 compute 仿）。所有成本若未标实测，均为推导或经验估计。

### 4.1 光线查询的几何表示（决定 GI、反射、阴影、AO 的上限）

| 路线 | 来源 | WebGPU 可行性 | 单射线字节（非相干） | 寄存器/栈 | 1650 Ti 4 GiB | 2060S 8 GiB | 判定 |
|---|---|---|---|---|---|---|---|
| R-A 纯 SDF（Global + Mesh SDF） | UE Lumen 软件追踪 [[33](https://theisegoria.github.io/nanite-lumen/nanite-lumen-bilingual.pdf)] | 可直接实现（现役） | ~0.5 KB（48 步×8 B，纹理缓存命中为主） | 低 | 12 MiB World SDF，可行 | 可加大表维 | 只适合远场：薄墙漏光是 Lumen 软件追踪的已知失效 [[34](https://unrealdirective.com/resources/unreal-decoder/artifacts/lumen-enclosed-space-light-leak/)]，硬件光追更好是因为追踪真实几何 [[35](https://forums.unrealengine.com/t/how-do-distance-fields-get-generated-and-how-do-they-differ-from-the-actual-geometry/2555268/2)] |
| R-B 全场景 CWBVH | Ylitie 2017 [[17](https://users.aalto.fi/~laines9/publications/ylitie2017hpg_paper.pdf)]；tinybvh 纯 compute 在 RTX5080 laptop Sponza 最高约 5 Grays/s [[36](https://github.com/jbikker/tinybvh)]；WebGPU 侧已有 BVH 路径追踪原型 [[37](https://github.com/JamesRandall/webgpu-doom-pathtracer)] | 需模拟（compute 遍历，无 RT Core） | ~2.6 KB（25 节点×80 B + 12 三角形×48 B） | 压缩栈 8–12 u32/射线，放 LDS 时 64 线程约 3 KB/WG | 全长射线 0.5+0.5 spp 推导约 41 ms，不可行 | 约 17 ms，局部可行 | 只在 8 GiB 档、且限定场景规模时可用 |
| R-C 簇级 BVH（CLAS 思路）+ 近场 TLAS | NVIDIA CLAS"一次构建、廉价拼装" [[38](https://nvpro-samples.github.io/vk_raytracing_tutorial_KHR/samples/21-clusters/)]；簇几何结构重建快一个数量级 [[39](https://developer.nvidia.com/blog/fast-ray-tracing-of-dynamic-scenes-using-nvidia-optix-9-and-nvidia-rtx-mega-geometry/)]；簇被引用而非拷贝、可跨 LOD 复用 [[40](https://github.com/nvpro-samples/vk_animated_clusters)] | 需模拟（cook 期每 meshlet 生成 8 宽子树，运行时只做近场 TLAS LBVH） | 近场 t_max ≤ 2–8 m 时节点访问约降到 1/3，~0.8–1 KB | 同 R-B | 近场镜面 0.5 spp（30% 像素）约 2–4 ms，条件可行 | 近场 0.5 spp 漫反射+镜面可行 | **推荐**，以第 7 节 K-RT1/K-RT2 为 kill 条件 |

带宽推导：1650 Ti 192 GB/s ÷ 2.6 KB ≈ 74 Mrays/s（L2 命中 0%），L2 命中 60% 时约 185 Mrays/s；ALU 上限约 6 kflop/射线 ÷ ~3.1 TFLOPS ≈ 500 Mrays/s，所以瓶颈在带宽与延迟。计入 WGSL 边界检查与栈 spill 按 40% 效率折算，1650 Ti 约 30–75、2060S 约 70–170 Mrays/s（未证实，K-RT1 测）。

### 4.2 微三角形与镂空植被的可见性

| 路线 | 来源 | WebGPU 可行性 | 带宽（1080p 林冠 60%、8 层） | 寄存器 | 4 GiB / 8 GiB | 判定 |
|---|---|---|---|---|---|---|
| V-A 可编程 SW 光栅（masked/WPO 进 SW） | Nanite 的 SW 光栅 + 可编程光栅 [[33](https://theisegoria.github.io/nanite-lumen/nanite-lumen-bilingual.pdf)]；`atomic-vec2u-min-max` 在 Dawn 已 Stable [[41](https://github.com/shader-slang/slang/issues/13916)]，wgpu 仍为实验实现 [[42](https://github.com/gfx-rs/wgpu/issues/10435)]，WGSL 本身没有 u64 [[43](https://github.com/gpuweb/gpuweb/blob/main/proposals/atomic-64-min-max.md)] | 依赖可选特性（Spec A）；Spec B 两遍 32 位回退已存在 | ~79 MB，~0.41 ms@1650 Ti | 现有 Spec A 估计约 40 VGPR，加 UV 插值约 +8，仍 ≤64 | 两档均可；4 GiB 用 1-bit alpha 掩码（64×64 叶片纹理 512 B） | **推荐** |
| V-B 远景体素树冠 | UE 5.7 Nanite Foliage 体素化 [[44](https://dev.epicgames.com/documentation/unreal-engine/nanite-foliage?lang=en-US)] | 可直接实现（compute 光栅 + 现有 V5 体素 ABI） | 每像素 ~1–2 次 brick 采样 | 低 | 按原型实例化（~2^14 原型 × per-instance 变化）两档可行；200 万棵全部常驻需 ~10 GB，不可行 | **推荐**，与 V-A 组合 |
| V-C 只调大 SW 阈值 | Bevy meshlet 用 64 px [[45](https://github.com/bevyengine/bevy/issues/26467)]；three.js 也在 WebGPU 上做 VisBuffer + 小三角形计算光栅 [[46](https://github.com/mrdoob/three.js/pull/35191)] | 可直接实现 | 不解决 alpha | — | — | 仅作 sweep 对照组；Bevy 同一 issue 报告 SW 光栅相机移动时闪烁，EEngine 的 24.8 定点 bit-exact 规则在这一点更好 |

alpha 覆盖率口径：Castaño 覆盖保持 mip [[12](https://www.ludicon.com/castano/blog/articles/computing-alpha-mipmaps/)]、DirectXTex 同类工具 [[47](https://github.com/microsoft/DirectXTex/wiki/ScaleMipMapsAlphaForCoverage)]、alpha distribution 可扩展到 alpha-to-coverage [[48](https://dl.acm.org/doi/10.1145/3203185)]。判定是"每个 MASK 材质只选一种机制，构建期标记，运行期断言"。

### 4.3 表面着色管线

| 路线 | 来源 | WebGPU 可行性 | 1080p 帧带宽 | 寄存器/PSO | 4 GiB / 8 GiB | 判定 |
|---|---|---|---|---|---|---|
| S-A 现役：VisBuffer + Split-MRT + 执行分桶 | — | 已跑通 | ~184 MB，η_bw ≤0.36 | PSO = 独立 programIndex 数 | 1440p RT3 浪费 ~53 MB | 过渡 |
| S-B 纯 VisBuffer + 按材质分桶 compute 直出 HDR | Burns & Hunt [[18](https://dns01.8ch.net/file_store/4944834ddddcb4314c85980c515d5e9125a2ddb05ea3a7251ca898e6b70b5d4c.pdf)]；UE 5.4 Nanite Compute Materials [[49](https://dev.epicgames.com/community/learning/knowledge-base/qBx7/unreal-engine-fortnite-nanite-compute-material-optimizations)]；Vulkan 侧开源参照 [[50](https://github.com/zhing2006/hala-visibility-rendering)] | 可直接实现：无 bindless 时按 bin 切 PSO 与 bind group，现有分桶已具备 | ~66–80 MB，~0.35–0.42 ms@1650 Ti | 材质+直接光融合后 VGPR 上升是主风险；每个非空 bin 一次 indirect dispatch，WebGPU 上每次 CPU/驱动开销约 5–10 µs（未证实） | 4 GiB 首选；8 GiB 同 | **推荐**，以 K-VB1/K-VB2 为 kill 条件 |
| S-C VisBuffer + 薄 G-Buffer（8–12 B）+ 稀疏闭包扩展 | 折中 | 可直接实现 | ~110 MB | 寄存器压力低于 S-B | 8 GiB 可选 | S-B 寄存器证伪失败时的退路 |

材质物理对标：Blender Principled v2 基于 OpenPBR [[51](https://docs.blender.org/manual/nb/latest/render/shader_nodes/shader/principled.html)]，层序为 thin film → coat → sheen [[52](https://docs.blender.org/manual/nb/dev/render/shader_nodes/shader/principled.html)]，OpenPBR 规范层次一致并定义了 thin-walled 模式 [[53](https://ar5iv.labs.arxiv.org/html/2512.23696)]。EEngine 闭包 ABI 缺 sheen、各向异性、体吸收、thin-walled 与 thin film 五项；RT3 的 16 B 已经塞满，没有扩展余量，所以闭包扩展必须与 S-B/S-C 的稀疏 ext 一起设计。

### 4.4 海量光源与阴影

| 路线 | 来源 | WebGPU 可行性 | 1650 Ti 成本 | 2060S 成本 | 灯数扩展 | 判定 |
|---|---|---|---|---|---|---|
| L-A 现役深化（VSM + Local VSM 64 + ReSTIR 分档） | — | 已实现 | ≤20 盏动态阴影光可用 | 同左，常数更小 | 64 盏后无阴影 | 不满足终局 |
| L-B MegaLights 式随机可见性 | MegaLights [[6](https://dev.epicgames.com/documentation/tr-tr/unreal-engine/megalights-in-unreal-engine)]；移动端可行 [[7](https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/lighting-at-scale-bringing-hundreds-of-dynamic-lights-to-mobile-with-unreal-megalights)]；ReSTIR [[8](https://cs.dartmouth.edu/~wjarosz/publications/bitterli20spatiotemporal.html)] | 需模拟（每像素 1 条软件射线：近场 HZB、远场 SDF 或近场簇 BVH） | 半分辨率 1 条/像素约 0.5 M 射线；需 ≤1.5 ms/Mray | 全分辨率 1 spp 可期 | 与灯数解耦 | 依赖 4.1 的 R-C |
| L-C 混合：太阳 + Top-K 局部光走 VSM（加 SMRT），其余走 L-B，面光用 LTC × 可见性比值估计 | UE VSM 页缓存与按需分配 [[54](https://dev.epicgames.com/documentation/unreal-engine/virtual-shadow-maps-in-unreal-engine)]；Timberdoodle 16 个 4096² 同心级联 [[55](https://github.com/Sunset-Flock/Timberdoodle/blob/main/README.md)]；LTC [[56](https://dl.acm.org/doi/10.1145/2897824.2925895)] | 同 L-B | K=8 | K=16 | 平滑扩展 | **推荐** |

### 4.5 漫反射间接光（GI）

| 路线 | 来源 | WebGPU 可行性 | 显存 | 每帧成本 | 解决的天花板 | 判定 |
|---|---|---|---|---|---|---|
| G-A 现架构修根因：有符号三线性 SDF、cell 存 L1 SH、发光体/局部光 NEE、定位噪声偏亮级 | AMD GI-1.0 两级缓存 [[57](https://arxiv.org/abs/2310.19855v1)]（与现役结构最接近） | 可直接实现 | ~52 MB（4 GiB） | 与现役相当 | 自发光、部分薄板、能量偏差 | 4 GiB 档 **推荐** |
| G-B 近场精确续接 + ReSTIR GI，cache 只作路径终止 | SHARC 世界空间哈希缓存 [[58](https://github.com/NVIDIA-RTX/SHARC)]，Update/Resolve/Query 三段 [[59](https://github.com/NVIDIA-RTX/SHARC/blob/main/docs/Integration.md)]；Bevy Solari 命中点查 world cache [[60](https://github.com/bevyengine/bevy/pull/20406)] | 需模拟（依赖 4.1 R-C） | +reservoir 32–48 B/px | 4 GiB 仅 0.25–0.5 rpp；8 GiB 1 rpp | 薄几何、植被、高频遮蔽（去掉 AO×GI 双计） | 8 GiB 档 **推荐**（G-A+G-B） |
| G-C 3D Radiance Cascades | Sannikov，Path of Exile 2 [[61](https://radiance.wiki/)]；3D 稀疏变体 Split RC 只算单弹 [[62](https://arxiv.org/pdf/2607.20384)] | 可直接实现但显存 O(N³) | 4 GiB 不可行 | — | 远场稳定 | **不推荐**：不解决多弹，显存不适配本平台；屏幕空间 2D 级联可作屏幕探针的局部增强候选（未证实收益） |

### 4.6 镜面间接光与反射降噪

| 路线 | 来源 | WebGPU 可行性 | 4 GiB 增量 | 8 GiB 增量 | 对 specInd 收敛 | 判定 |
|---|---|---|---|---|---|---|
| F-A 无偏化现有栈（去掉 B1/B3/B5/B7/B8/B11，lobe 推导历史上限，虚像 MV 含物体运动与曲率并输出给 TAA） | FFX SSSR [[63](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/stochastic-screen-space-reflections/)]（多数射线 ~20 次查找终止 [[64](https://github.com/godlikepanos/FidelityFX-SDK/blob/main/docs/samples/stochastic-screen-space-reflections.md)]）；Stachowiak 2015 比值估计 [[65](https://github.com/Xerxes1138/StochasticScreenSpaceReflection/blob/master/README.md)]；NRD specular MV [[20](https://github.com/NVIDIA-RTX/NRD/commit/9f0de98b3a1b13246537596febb9f09f25b92ac0)] | 可直接实现 | ~0（甚至减少 stats） | ~0 | 均值偏差 → 0，屏幕外仍受 SDF 精度限制 | **必要条件，先做** |
| F-B ReSTIR 反射 + 世界空间追踪 | Kajiya（作者自述是性能与正确性的折中） [[66](https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md)] | 需模拟（依赖 4.1） | low-rate reservoir ~41 MB | full-rate ~166 MB | 最好，粗糙段也有局部可见性 | 叠加在 r∈[0.3,0.6] 段 |
| F-C Lumen 分层（屏幕 → Surface Cache/SDF → 探针） | Lumen Surface Cache [[67](https://dev.epicgames.com/documentation/unreal-engine/lumen-technical-details-in-unreal-engine?lang=en-US)] | 已部分存在（`sssr_intersect.ts:788-858`） | 与现状相当 | 同 | 中：cache 只有漫反射近似 | 只需把合成权重改为可见性 |

### 4.7 统一显存与流送

| 路线 | 来源 | WebGPU 可行性 | 长尾风险 | 判定 |
|---|---|---|---|---|
| M-A 维持各池常量上限 | UE 的 VT 也是每格式固定池、不可增长 [[68](https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-texture-memory-pools-in-unreal-engine)]；Nanite 流送池同样不建议运行时改 [[69](https://forums.unrealengine.com/t/scaling-nanite-streamingpoolsize-vram-usage-via-scalability-settings-or-at-runtime/2712963)] | 现役 | 4 GiB 下总和约 3 GiB，无反压 | ✗ |
| M-B 按设备档静态切分 | — | WebGPU 不给显存大小，只能用 limits 或 UA 推断（未证实） | 中 | 过渡 |
| M-C 统一显存仲裁器（单账本 + floor/want/边际价值 + 反压 + OOM 探测） | UE 有 RHI 预算查询做全局 safety pool [[70](https://docs.unrealengine.com/4.26/en-US/RenderingAndGraphics/Textures/Streaming/Stat)]，EEngine 缺这一层 | 可直接实现（OOM 用 error scope 探测） | 可控 | **推荐** |

纹理格式：现役"离线 BC 页 + Zstd、运行时零转码"是 PC 档最优路径；KTX2/UASTC+Zstd [[71](https://github.com/BinomialLLC/basis_universal/wiki/How-to-Use-and-Configure-the-Transcoder)] 与 GPU UASTC 编码 [[72](https://github.com/mauwpix/uastc-gpu)] 只在需要覆盖移动/Core 设备时才值得加分支。

### 4.8 WebGPU 执行层

| 路线 | 来源 | 收益 | 代价 | 判定 |
|---|---|---|---|---|
| X-A 收编全部 Async 编译与 submit 到统一入口，带优先级 | UE PSO Precaching 自动收集并异步编译 [[73](https://dev.epicgames.com/documentation/unreal-engine/pso-precaching-for-unreal-engine)]；Dawn 的 blob 缓存需在编译失败时驱逐 [[74](https://issues.chromium.org/issues/416524796)] | 冷启动可统计、可排序 | 小 | **先做** |
| X-B 按入口拆 uber kernel + 每入口寄存器预算 | Turing 每线程最多 255 寄存器，超出 spill 到 local memory [[75](https://www.cosmiclearn.com/cuda/registers-local-memory.php)] | 降编译时间与寄存器压力 | 模块数增加 | **推荐** |
| X-C immediates 替代逐 draw uniform，显式 PipelineLayout 替换 `auto` | Chrome 149–150 immediates 省掉建 buffer 与管理 bind group 的开销 [[76](https://developer.chrome.com/blog/new-in-webgpu-149-150?hl=pt-br)] | 降 CPU 编码 | 需回退路径 | 推荐 |
| X-D subgroup-size-control / 未来 bindless | Chrome 134 起 subgroups 可用 [[77](https://developer.chrome.com/blog/new-in-webgpu-134)]；Chrome 151–152 加入 `@subgroup_size` [[78](https://developer.chrome.com/blog/new-in-webgpu-151-152?hl=de)] | 固定 wave 宽度、降 CPU | 依赖规范进展 | 跟踪 |

### 4.9 校验与度量

| 维度 | 现役 | 候选 | 依据 |
|---|---|---|---|
| 能量闭合 | 全局均值（且现有提案已指出闭合是记账恒等式） | 分块 32×32 \|残差\| p99 + 11 分项 × 5 BSDF 族共 55 格矩阵 + 正交分项消融 | 均值可被正负误差抵消 |
| 感知指标 | 单曝光 FLIP + JOD | HDR-FLIP 各曝光档取最大 [[79](https://www.researchgate.net/publication/354064991_Visualizing_and_Communicating_Errors_in_Rendered_Images)] + 显示模型参数写死进门禁 | CVVDP 依赖给定显示规格 [[80](https://arxiv.org/abs/2401.11485)]；JOD 参考为 10，"有噪声结果除外" [[81](https://api.repository.cam.ac.uk/server/api/core/bitstreams/5a422a53-0a64-448a-9e40-5235a8d73e3f/content)] |
| 动态 | 视频平均 JOD | 最差 250 ms 窗口 + 事件触发片段库 | 长尾事件被平稳帧稀释 |
| 计时 | ECP 去量化；oracle 未去量化、Vulkan 后端 | 全部去量化 + 批量 dispatch + 同轮 STREAM 归一化 + 记录后端 | [[29](https://developer.chrome.com/docs/web-platform/webgpu/developer-features)] |
| A/B | 现有 daemon 只比 p50（见诊断提案） | ABBA 交错 + bootstrap 95% CI；σ≈3% 时检出 2% 差异每组 n≈35 | 功效推导见第 7 节 |

## 5. 无禁区架构重设计蓝图：五个关键子系统

本节给出五个子系统的目标结构。每个蓝图都写明核心 ABI、Pass 数据流、每像素/每射线字节与寄存器预算，并区分**演进路线**（在现役结构上逐步替换，随时可停）与**范式跃迁路线**（换数据结构或管线范式，收益大但需要先过 kill 实验）。所有预算以 1080p 内部分辨率、GTX 1650 Ti 192 GB/s 与 RTX 2060S 448 GB/s 为基准，均为推导值。

### 5.1 统一光线查询：三层可见性 + 单一 Hit ABI

**目标**：所有需要"这条线看见了什么"的消费者（GI 探针、镜面反射、随机阴影、短程 AO、透明折射、雾中可见度）共用一套查询服务；薄几何与镂空进入真实三角形，远场才退化到 SDF。

**三层结构**：

```
Layer 0  屏幕 Hi-Z 追踪       t ∈ [0, t_screen)     复用 HZB，0 额外显存
Layer 1  近场簇级宽 BVH       t ∈ [t_screen, R_near) R_near = 8 m（对齐 fine SDF 保证半径 7.35 m）
Layer 2  远场 World SDF       t ∈ [R_near, ∞)       现役两级 clipmap，r8unorm 12 MiB
Layer 3  天空 / 世界辐射度缓存   miss                  环境辐亮度单一来源（已有天气提案方案 A）
```

**核心 ABI（WGSL 布局，均 16 B 对齐）**：

```wgsl
struct RayQuery {            // 32 B，队列项
  origin   : vec3f,          // 12
  dir_oct  : u32,            // 4   oct-16x2
  t_min    : f32,            // 4
  t_max    : f32,            // 4
  cone     : u32,            // 4   f16 半角 | f16 扩张率（光线微分，供命中点 mip 选择）
  meta     : u32,            // 4   consumer:4 | any_hit_mask:4 | pixel_or_probe:24
}
struct RayHit {              // 32 B，统一命中记录
  t        : f32,            // 4
  kind_inst: u32,            // 4   kind:3 (miss/tri/sdf/sky/unknown) | instance:29
  cluster  : u32,            // 4   簇槽位（复用 ResidentClusterAbi 槽位空间）
  tri_bary : u32,            // 4   tri:7 | 保留 | 由 bary 另存
  bary     : u32,            // 4   2×unorm16
  n_oct    : u32,            // 4   几何法线 oct-16x2（SDF 命中用梯度）
  cache_key: u32,            // 4   SDF 命中时的世界缓存 cell 键
  flags    : u32,            // 4   backface | alpha_tested | 继续层号
}
```

`RayHit` 与 VisBuffer 的 `(instance, cluster, tri, bary)` 同构，所以**三角形命中可以直接复用 5.3 的材质评估 kernel**，镜面反射里第一次能看到真实纹理而不是 Surface Cache 的平均色。

**OEG 新段 `ClusterBvhV1`**（cook 期生成，随簇流送）：每个 meshlet（≤128 三角形，`view_geometry_route.ts:126-131`）生成一棵 8 宽量化子树，节点 80 B（Ylitie 格式）。按叶子 2–4 三角形估算每簇约 8–12 个节点，即 **0.64–0.96 KB/簇**；三角形不另存，叶内由 `gi_exact_leaf.ts:224-269` 已有的 OEG V5 原地解码取顶点（以 ALU 换带宽）。8 GiB 档可选增加 16 B/三角形的量化三角形缓存（相对簇 AABB 的 u16 坐标，128×16 B = 2 KB/簇）以减少解码。复用 `GpuGeometryAbi.ts:45-47` 已有的 `bvh_begin/root/count` 字段作簇 BVH 根。

**近场 TLAS**：每帧由 GPU 对相机周围 R_near 内的实例做 LBVH（现役 `gi_scene_query.ts:17-20` 已有 ≤65,536 实例的多 pass LBVH，可复用排序部分），远处实例不进 TLAS，从而避开 200 万植被实例的问题。实例记录 64 B，TLAS 节点 80 B。

**遍历 kernel 预算**（替换 `GI_SCENE_QUERY_WORKGROUP = 1`）：

| 项 | 预算 | 推导 |
|---|---|---|
| workgroup | 64 线程，每线程 1 条射线 | 利用率从 1/32 提到 1 |
| 栈 | LDS 压缩栈 12×u32/线程 = 3 KB/WG | 64 KB/SM 时不限制占用率 |
| VGPR | ≤ 64（目标 48） | 射线 8 + 当前节点解码 12（逐子节点处理，不同时展开 8 个 AABB）+ 栈顶/指针 4 + 最佳命中 6 + 三角形解码 12 + 杂项 6 |
| any-hit | 叶内 1-bit alpha 掩码查表（簇 HotRaster 的保留位指向掩码页） | 植被进入精确路径 |
| 显存 | 4 GiB 档近场常驻 ≤ 96 MiB（约 10 万簇 × 0.96 KB）；8 GiB 档 ≤ 384 MiB（含三角形缓存） | 与 VSM、GI、VT 共享 5.5 的仲裁器 |
| 时间 | 1650 Ti：近场镜面 0.5 spp（30% 像素）+ 漫反射 0.25 spp ≤ 4 ms；SDF 远场 ≤ 2 ms；TLAS ≤ 0.5 ms。2060S：≤ 3 ms / 1.5 ms / 0.3 ms | 第 4.1 节吞吐推导 |

**演进路线**：(1) 先把现役 GiSceneQuery 改成 WG=64 + LDS 栈（不换节点格式），这一步本身是 K-RT3 的证伪对象；(2) 加 alpha any-hit 与动态实例 refit；(3) 换 CWBVH 节点并引入 `ClusterBvhV1`。**跃迁路线**：直接以 `RayQuery/RayHit` 为唯一接口重写 GI、反射、阴影的追踪调用点，删除各自的追踪实现。判定点是 K-RT1（吞吐）与 K-RT2（薄面画质）。

### 5.2 GI 与镜面间接光统一：单一 Indirect Radiance Service

**目标**：漫反射与镜面不再是两条各自追踪、各自缓存、各自降噪、各自与 TAA 串联的管线，而是一个服务按 lobe 分配射线、共用命中着色、共用世界缓存、在线性域单次降噪。

**Pass 数据流**：

```
RayGen ── 按像素 lobe 分档：
          diffuse                → 屏幕探针（16 px，现役）每探针 8/32 条
          specular  r < 0.3      → 半分辨率每像素 1 条（VNDF 全尾、不截断）
          specular  0.3 ≤ r ≤ 0.6 → 低分辨率 + ReSTIR 时空重用（填补 BS-7 真空带）
          specular  r > 0.6      → 并入 diffuse 探针，用 GGX 权重积分探针辐亮度
   ↓ RayQuery 队列（5.1）
Trace (Layer 0→3) ── RayHit
   ↓
HitShade ── tri 命中：材质评估（5.3 同一 kernel）+ 直接光（太阳 VSM + 光网格 NEE）
            sdf 命中：世界辐射度缓存查询
   ↓
WorldCache Update（SHaRC 式 Update/Resolve 两段，命中点回写）
   ↓
Reservoir（ReSTIR GI，按 lobe 分开存）
   ↓
Denoise（线性域、DFG 解调、几何权重、lobe 推导历史长度）
   ↓
Composite ── 输出 diffuse/specular 间接 + specular MV（给 TAA）
```

**ABI**：

| 结构 | 布局 | 尺寸 | 1080p 显存 |
|---|---|---|---|
| WorldCacheCell | key u64（8）+ L1 SH RGB 4×3×f16（24）+ 方差 f16×2（4）+ count u16 + life u16（4）+ epoch_sun/epoch_local u16×2（4）+ NEE 累加 rgb9e5（4）+ 保留（16） | 64 B | 2^18 cell = 16 MiB（现役 48 B → 12 MiB） |
| GiReservoir | hit 位置 oct+dist（8）+ L rgb9e5（4）+ W f16 / M u16（4）+ 命中法线 oct（4）+ 源像素（4）+ 保留（8） | 32 B | 半分辨率 960×540×32 B×2（双缓冲）≈ 33 MB |
| SpecReservoir | 同上，r∈[0.3,0.6] 段 | 32 B | 1/4 分辨率 ≈ 8.3 MB |
| History | 线性域 radiance rgba16f + 矩 rg16f + 年龄 u8 | 13 B | 半分辨率 diffuse+specular ≈ 13.5 MB |

**估计器契约（对 BS-1 的直接回答）**：

1. 信号定义 $S = \int L_i f_r \cos / E_{spec}$（除以预积分 DFG 解调），全程线性域。
2. 时域权重 $w$ 只依赖几何量：$N_{max} = \mathrm{clamp}(\sigma_{px}/v, 1, N_{cap})$，其中 GGX lobe 在虚像深度下的屏幕足迹 $\sigma_{px} \approx \alpha\, d_v f / z$，v 为该信号的运动（px/帧）；静止时 $N_{cap}$ 由目标变异系数决定：$N \ge (CV^2/\varepsilon^2 + 1)/2$。这一条一次性替换 `sssr_temporal.ts:417-424` 的 36/20/10/5 等常数。
3. 禁止依赖样本值的 clamp。防 firefly 用分层/蓝噪声采样与比值估计；确实需要截断时，Cycles 参考侧施加同一截断，并在 11 分项账本里单列"截断损失"。
4. 虚像 MV：$MV_{hit} = P_{prev} M_{prev}(hit\_obj)\, x_{local} - P_{cur} x_{world}$，包含反射物体自身运动；接收面曲率修正 $1/d_v = 1/d_o + 2/R$，R 由法线屏幕导数估计；r 小取虚像 MV、r 大取表面 MV，按 lobe 宽度与视差之比混合。同一张 specular MV 输出给 Native TAA（修 R9）。
5. 时域预算单一 owner：对反射/间接主导像素，TAA 只做 AA（$N \le 4$），噪声由本服务负责。推导静止延迟从 ≈76 帧降到 ≤ 13.5 + 3 + 1 ≈ 18 帧，光照事件通过 epoch 失效降到 1–2 帧。
6. 去掉 AO × GI 乘法：XeGTAO 只在本服务未覆盖的 <0.35 m 尺度提供可见度（`GlobalIlluminationSettings.ts:8,21`），并以"可见度乘子"而非"辐亮度乘子"进入探针积分，避免遮蔽双计。

**带宽与寄存器预算（1650 Ti，1080p）**：追踪 ≤ 4 ms（5.1）；HitShade ≤ 0.8 ms；Reservoir 读写约 2×33 MB + 邻居 3×33 MB×50% L2 命中 ≈ 116 MB → 0.6 ms 下限，目标 ≤ 1.2 ms；Denoise 半分辨率 ≤ 0.6 ms；合计 ≤ 6.6 ms。Denoise kernel VGPR ≤ 64（拆分"候选评估"与"混合"两段，避免 T5 估计的 80–100 VGPR）。2060S 档目标约一半。

**演进路线**：先做 F-A（无偏化 + R9），再把镜面 0.3–0.6 段接入现有 SDF 队列并加 reservoir，最后合并两套缓存与降噪。**跃迁路线**：一次性以本服务替换 `GiScreenProbes` 的追踪/滤波与 `Sssr*` 的追踪/降噪两条链。判定点是 K-TE1（时域能量偏差）与 K-GI2（白炉）。

### 5.3 Visibility Buffer 着色管线：删除 MRT 物化

**目标**：VisBuffer 是唯一的可见性产物；材质评估与直接光在同一 compute kernel 中完成并直出 HDR；闭包扩展按实际使用像素稀疏计费；两条 Pass 1 的导数统一为解析导数。

**Pass 数据流（4 个 Pass）**：

```
P1  Raster：HW 大三角形 + SW 小三角形（含 5.1 / 4.2 的 masked/wind SW 光栅）→ VisBuffer rg32uint + depth32
P2  Classify：8×8 tile 分桶（现役 native_execution_bins，≤32766 bin）
P3  Shade（每个非空 bin 一次 indirect dispatch）：
      属性重建（cluster/tri 解码 + bary）
      解析导数：相机射线微分与三角形平面求交，得到 ∂uv/∂x、∂uv/∂y（Burns-Hunt 式）
      材质图评估（textureSampleGrad，各向异性用解析足迹）
      直接光：太阳（VSM+SMRT）+ 光网格局部光（Top-K VSM + 5.4 随机可见性结果缓冲）
      写：HDR rgba16f、ClosureHeader u32、按需 ClosureExt、速度 rg16f
P4  间接光合成：读 5.2 输出 + ClosureHeader，完成 GI/反射与透射
```

**ABI**：

```wgsl
// 每像素必有
VisBuffer       : rg32uint   // instance:24|kind:8 , cluster:25|tri:7（沿用 sw_raster 现约定）
Depth           : depth32float
ClosureHeader   : r32uint    // lobe_mask:8 | ext_offset_tile_local:16 | flags:8 (thin_walled, coat, transmission…)
// 每 tile 前缀和分配，只有使用扩展闭包的像素占用
ClosureExt      : storage    // ≤ 24 B：sheen rgb8+rough u8 (4) | aniso α_t,α_b unorm8 + 切线旋转 u16 (4)
                             //        | 吸收 σ_a rgb9e5 + 距离 f16 (8) | thin film 厚度 f16 + IOR f16 (4) | coat 法线 oct (4)
```

**每像素字节（1080p）**：Vis 写读 2×12 + HDR 写 8 + Header 写读 2×4 + Ext 均摊 1.6×2（10% 像素 × 16 B）+ 速度 4 ≈ **47 B/px ≈ 97 MB/帧**，对现役 ~184 MB 降约 47%；若 Header 与速度合并进 HDR 的 alpha 与独立 rg16f，可进一步压到 ~80 MB。下限 1650 Ti ~0.42–0.5 ms，2060S 1440p ~0.4 ms。

**BRDF 统一**：只保留一张 DFG LUT（32×32 rg16f，4 KB）加 $E_{avg}$ 表，直接光与 IBL 共用 $1 + f_0(1/E - 1)$ 多散射补偿；漫反射按 $(1-E_{spec}(\mu_o))(1-E_{spec}(\mu_i))/(1-E_{avg})$ 耦合；删除多项式近似版与 deferred 复刻版；粗糙度统一用一种量化。这一步不依赖 VisBuffer 重构，可以最先单独做。

**寄存器与 PSO 预算**：Shade kernel 目标 ≤ 64 VGPR。若材质图复杂导致超限，按 S-C 退路拆成"材质 kernel → 12 B 薄 G-Buffer → 光照 kernel"两段（带宽升到 ~110 MB，仍优于现役）。PSO 按材质图结构哈希归并，独立 PSO ≤ 64/场景，超出部分参数化为 uber 子程序；冷编译数量与耗时进入 P3 账本。导数统一后，有限差分 3 次求值降为 1 次求值加链式梯度，坐标子图 ALU 约降 2/3。

**演进路线**：(1) BRDF 统一与白炉（无结构改动）；(2) RT3 改为稀疏 ext；(3) 导数统一；(4) 删 MRT。**跃迁路线**：直接 4-Pass 重写，以 K-VB1（带宽）与 K-VB2（寄存器）为判定点。

### 5.4 海量光源与阴影：太阳 VSM+SMRT、Top-K 局部 VSM、其余随机可见性

**目标**：阴影成本与灯数解耦；任何一盏灯都不会因为排第 65 而失去阴影；面光阴影与 Cycles 的无偏极限一致；表面、雾、透明用同一辐射度定义。

**结构**：

1. **太阳**：4 GiB 档默认 High 档（4096 atlas、64 MiB，占显存 1.6%），Bounded 档只作保底。用 SMRT 替换 PCSS：沿光线在 VSM 中步进 8–16 步，遇遮挡终止。边框 4→1（SMRT 不需要宽边框），槽步长 72→66，High 档槽数 floor(4096/72)²=3136 → floor(4096/66)²=3844，**+22.6%**；有效 texel 占比 79% → 94%。
2. **局部光重要度**：现役光网格（32 px tile × 24 切片，`gpu/GpuLocalLightWorkAbi.ts:5-10`）按 $\Phi/d^2 \times$ 屏幕覆盖率排序，Top-K（4 GiB K=8，8 GiB K=16）进入 Local VSM 高质量缓存阴影。
3. **其余灯**：ReSTIR DI（现役 `restir_di.ts`）每像素选 1 个最终样本，可见性走 5.1 的 `RayQuery`（consumer=shadow，近场 BVH + 远场 SDF），半分辨率 1 条/像素；可见性只进最终着色，不进 reservoir 重用（与 RTXDI 的偏差控制一致），或在 temporal 前做可见性重用并配 MIS。
4. **面光**：比值估计 $L = \mathrm{LTC}_{unshadowed} \times \dfrac{\sum f V}{\sum f}$，V 来自第 3 条的随机射线，极限与 Cycles 无偏结果一致。
5. **辐射度合同**：`light_radiance(light, x)` 单一函数，物理 $1/d^2$；窗口截断可选，但截断损失作为独立账本项报告；雾注入与表面光照调用同一函数、同一 HG 相位、同一阴影查询。

**预算（1650 Ti，1080p）**：ReSTIR initial+temporal+spatial ≤ 2.5 ms（相对现役 15–17 ms，目标 η ≥ 0.25）；可见性射线 0.52 M × ≤ 1.5 ms/Mray ≈ 0.8 ms；阴影降噪 ≤ 0.4 ms；太阳 SMRT ≤ 0.6 ms。reservoir 16 B/px 维持不变。

**演进路线**：先 SMRT + 边框；再 Top-K 驻留（不改可见性）；最后接随机射线。**跃迁路线**：一次性引入 MegaLights 式随机可见性与阴影降噪。判定点是 K-LT1（软件射线吞吐 ≤1.5 ms/Mray）与 K-LT2（100 盏灯 FLIP）。

### 5.5 4 GiB 跨全局统一显存仲裁器（UMA）

**目标**：所有 GPU 分配经过同一账本；各子系统的常量上限降格为提示；在 WebGPU 不给显存预算的前提下，用分档 + OOM 探测得到可信的 $B_{total}$；驱逐与上传都有全局优先级与反压。

**ABI**：

```ts
interface MemoryClient {
  id: "vt.color" | "vt.linear" | "vt.scalar" | "tex.promote" | "geo.product" | "geo.meta"
    | "ray.nearBvh" | "vsm" | "gi.cache" | "gi.sdf" | "fg.transient" | "history" | "env" | "staging" | string;
  floorBytes: number;                 // 正确性最小值：mip tail、root pages、VSM coarse、首屏纹理
  wantBytes(): number;                // 当前需求（反馈驱动）
  marginalValue(bytes: number): number; // 每 MiB 的画质收益：屏幕覆盖 × mip/LOD 误差下降
  shrink(target: number, deadlineFrames: number): Promise<number>; // 可延迟释放（退休 fence）
}
arbiter.reserve(clientId, bytes, priority): Lease | Denied   // 所有 createBuffer/createTexture 必经
arbiter.release(lease, fence)
arbiter.uploadBudget(frame): number                          // 跨子系统统一每帧上传字节
```

现役 `reserveGeometryProductGpuBytes`（`gpu/GeometryProductGpuBudget.ts:23`）改为 `arbiter.reserve("geo.product", …)` 的薄封装；VT、Texture、Appearance、AssetStore、环境的常量上限全部降格为 `floor/cap` 提示。

**预算协议**：

1. 选档：4 GiB 档起点 $B_{total} = 3.0$ GiB，8 GiB 档 6.5 GiB（未证实，K-MEM1 校准）。
2. OOM 探测下调：在 `pushErrorScope('out-of-memory')` 内创建并真实写入 64 MiB 探针，失败则 $B_{total}$ −= 128 MiB 并永久锁定；同时记录帧时间抖动点，若抖动先于 OOM 出现，取抖动点再减 256 MiB。
3. 不可抢占层：swapchain、FrameGraph transient 峰值（需给 `FrameResourceSummary` 补字节统计，在 FrameGraph 编译期算出）、所有历史缓冲（由 `TemporalHistoryRegistry` 汇总）、所有 floor。
4. $B_{stream} = B_{total} - \Sigma_{fixed}$，按 `marginalValue` 做水位填充，每 30 帧重算。

**驱逐优先级**（从先保留到先驱逐）：floor → 当前帧 used 页 → wanted 且屏幕重要度高 → 预取页 → 已退休未过 fence（只计账）→ 分配器缓存（GPUTextureAllocator 96–128 MiB、staging 32 MiB 最先清空）。

**反压**：`Denied` 时客户端必须降级采样（粗 mip/粗簇），不允许重试分配；denied 次数进 P2 长尾指标。运动帧总上传配额统一为一个 `frameUploadBytes`，合并现在的几何 2/8 MiB 与 VT 16 MiB；bank 增长（几何、VT 图集）只能在仲裁器授予的"增长窗口帧"中进行，并与 PSO 编译、大批上传错开，把 Max 帧限制为单一事件。

**4 GiB 档起点切分（推导，待 K-MEM1/K-MEM2 校准）**：

| 客户端 | floor | 目标 | 说明 |
|---|---|---|---|
| fg.transient + history | 不可抢占 | ~400 MiB | 1080p，含 VisBuffer/HDR/历史/5.2 reservoir |
| geo.product + meta | 128 MiB | 768 MiB | 现役 512+256 |
| ray.nearBvh | 32 MiB | 96 MiB | 5.1 |
| vt.* + tex.promote | 64 MiB | 640 MiB | 现役默认 448 + 128 缓存，含 promotion |
| Appearance + NativeMaterial | 128 MiB | 384 MiB | 现役 384 + 258，需去重 |
| vsm | 16 MiB | 64 MiB | High 档 |
| gi.cache + gi.sdf | 28 MiB | 28 MiB | 16 + 12 MiB |
| env | 64 MiB | 128 MiB | 现役默认 256 |
| staging + 杂项 | 32 MiB | 64 MiB | |
| **合计** | | **~2.6 GiB** | 对 3.0 GiB 起点留 ~400 MiB 安全余量 |

**演进路线**：先建只读账本（汇总所有池并输出到诊断），再加 OOM 探测，再把几何账本改为仲裁器封装，最后把其他池接入。**跃迁路线**：所有分配一次性改走 `arbiter.reserve`。判定点是 K-MEM2（4 GiB 漫游 Max 帧 ≤ 3×P50）。

### 5.6 演进与跃迁的取舍汇总

| 子系统 | 演进路线首步 | 跃迁路线 | 跃迁的前置 kill 实验 | 跃迁失败时的退路 |
|---|---|---|---|---|
| 光线查询几何 | GiSceneQuery WG=64 + LDS 栈 | 三层可见性 + `ClusterBvhV1` | K-RT1、K-RT2、K-RT3 | 近场只做稀疏镜面 + 远场 SDF |
| GI + 镜面间接 | F-A 无偏化 + R9 | Indirect Radiance Service | K-TE1、K-GI1、K-GI2 | 保留两条链，只统一估计器契约 |
| 着色管线 | BRDF 统一 + 白炉 | 4-Pass VisBuffer 直出 | K-VB1、K-VB2 | S-C 薄 G-Buffer |
| 光源与阴影 | SMRT + 边框 1 | 随机可见性 + 阴影降噪 | K-LT1、K-LT2 | Top-K VSM + 无阴影标记（显式而非静默） |
| 显存 | 只读统一账本 | 全部分配走仲裁器 | K-MEM1、K-MEM2 | 按档静态切分表 |

## 6. 通往双目标终局的分阶段路线图

### 6.1 排序原则

1. **先让测量可信，再谈优化。** 不先修计时与能量闭合口径，后面所有 η 和残差都是噪声。这与已有诊断提案的 PR-D1–D3 一致，本报告在其上补充计时去量化、后端口径与寄存器可观测性。
2. **便宜且影响所有像素的物理修正先做。** BRDF 统一、估计器契约、衰减合同都是"改一处、全屏受益、不换数据结构"。
3. **高风险跃迁必须先过 kill 实验。** 第 5 节五个跃迁全部以第 7 节的微基准为闸门，未通过就走退路，不进入大改。
4. **跨模块契约优先于单模块特性。** 统一账本、统一辐射度、统一姿态、统一覆盖率、统一编译/提交，是现有 M3b–M8 都没有承担的部分。

### 6.2 阶段划分（约 26 周，按依赖而非日历严格执行）

| 阶段 | 周次（参考） | 内容 | 产出 / 闸门 | 依赖 |
|---|---|---|---|---|
| **P0 测量可信** | 1–3 | GPU oracle 加去量化 flag 并断言、记录后端（D3D12 与 Vulkan 各一份）；STREAM-WGSL 同轮校准；寄存器/spill 人工审计流程（Vulkan + Nsight）；编译与 submit 收编到统一入口（X-A）；统一显存**只读**账本；分块 p99 闭合与 55 格矩阵设计；Cycles 双种子噪声底 | K-CAL0、K-TS0、K-MEM1 通过；已有诊断提案 PR-D1–D3 | 无 |
| **P1 低成本物理修正** | 3–7 | 单一 DFG LUT + 漫反射耦合（BS-6）；估计器契约，B1/B3/B5/B7/B8/B11 逐项挂 Capture-only `revert.*` 开关；R9 specular MV 输出给 TAA；辐射度合同（衰减窗口单列、雾局部光同源）；植被 `ThinSlabResponse`；太阳 SMRT + 边框 1；覆盖率单一机制 | K-BRDF1、K-TE1、K-TE2、K-FOL2 通过 | P0 |
| **P2 证伪实验** | 4–9（与 P1 并行） | K-RT1–4、K-VB1–3、K-LT1、K-FOL1、K-GI1–2、K-PSO1、K-CPU1、K-F16 | 每项给出"跃迁 / 退路"判定 | P0（计时口径） |
| **P3 条件跃迁 I** | 8–16 | 按 P2 结果：5.1 三层可见性（重定义 M7）；5.3 VisBuffer 直出；5.5 仲裁器全接入（并入 M8 的流送长尾） | 各自 kill 指标转为门禁 | P1、P2 |
| **P4 条件跃迁 II** | 14–26 | 5.2 Indirect Radiance Service（合并 M5 的屏幕追踪/历史融合）；5.4 随机可见性；植被一等公民（SW masked + 远景体素原型实例化 + 姿态合同）；统一参与介质与 M6 合并（Froxel 160×90×64 共用，加 L1 SH 约 22 MB，删除屏幕空间光束） | K-LT2、K-GI2 转门禁；V3 大考重测 | P3 |

### 6.3 与现有路线图（M3b–M8）的映射

| 现有里程碑 | 本报告的影响 |
|---|---|
| M4（反射命中光照 + C2，在途） | 不改变；但其验收应纳入 B11（prev-lit mip Karis）与 BS-7 的真空带测量 |
| M3b → V3 大考 | 大考前必须完成 P0，否则大考数字的计时与闭合口径不可信 |
| M5 屏幕追踪 / 历史融合 / 短程 AO 内联 | 与 5.2 高度重合，建议以"Indirect Radiance Service 的屏幕层与时域预算 owner"重新定义 M5 的范围 |
| M6 Froxel 透明体积 + 物理折射 | 与统一参与介质合并；闭包 ABI 的吸收/thin-walled 扩展（5.3）是 M6 的前置 |
| M7 稀疏精确三角形 Hit Lighting | 由"稀疏 oracle"升级为 5.1 的 Layer 1 近场主追踪器；现役 GiSceneQuery 的 WG=1、32 B 节点、65,536 实例上限需在 M7 内解决 |
| M8 VSM / 流送长尾 + PSO | 吸收 5.5 仲裁器与 X-A/X-B；VSM 部分吸收 SMRT 与 Top-K |
| （新增，路线图未覆盖） | 统一估计器契约、辐射度合同、植被一等公民、统一显存账本、Roofline 测量可信化 |

按 AGENTS.md 的工作方式，以上任何一项进入实施都应在现有工作线下开模块卡；涉及跨模块 ABI 的（5.1 的 `RayHit`、5.3 的 `ClosureHeader/Ext`、5.5 的 `MemoryClient`）需要先写 `design/` 文档并经用户批准。

### 6.4 投入产出排序（推导）

| 项 | 画质收益 | 性能收益 | 改动面 | 风险 | 排序 |
|---|---|---|---|---|---|
| BRDF 统一 + 白炉 | 全屏能量闭合（金属直接光最多 ~40%） | 0 | 小 | 低 | 1 |
| 估计器契约 + R9 | specInd/高光能量、反射滞后 | 0（噪声上升需样本补偿） | 中 | 中 | 2 |
| 测量可信化（P0） | 间接（让后续数字可信） | 间接 | 小 | 低 | 0（前置） |
| SW masked/wind 光栅 | 林冠覆盖率 | 植被 η 0.04 → 目标 ≥0.5 | 中 | 中 | 3 |
| 统一显存仲裁器 | 消除加载顺序依赖的画质 | P2 长尾 | 大 | 中 | 4 |
| 三层可见性 | 薄几何、镜面真实材质、阴影 | 精确查询 ×10–30 | 大 | 高 | 5（条件） |
| VisBuffer 直出 | 导数一致性 | 表面阶段带宽 −47% | 大 | 中高（寄存器） | 6（条件） |
| 随机可见性 | 100+ 灯阴影完整 | ReSTIR 15 ms → 目标 ≤3.3 ms | 大 | 高 | 7（条件） |
| 统一间接服务 | diffInd/specInd 结构天花板 | 去掉重复累积 | 最大 | 高 | 8（条件） |

## 7. 证伪微基准（Kill-Criteria Micro-Benchmarks）

### 7.1 方法学

每个微基准都按同一流程，目标是在 1–2 天内给出"跃迁 / 退路"判定，而不是做完整实现：

1. **先写死假设与阈值**：一句话假设、硬通过阈值、kill 后的退路，在开跑前提交，不允许看到结果后再调。
2. **独立 Lab**：放在 `validation/labs/<name>/`，按 `pso-compile-attribution/`（capture/analyze/replay 分离）与 `xegtao-lab/` 的先例组织；只依赖被测 kernel 与最小数据，不依赖整引擎帧。
3. **计时口径**：Chrome 必须带 `--enable-webgpu-developer-features`，Lab 启动时断言 timestamp 未量化（K-TS0）；D3D12 与 Vulkan 两个后端各跑一份并记录；短于 1 ms 的 kernel 批量重复 dispatch 后再计时。
4. **同轮校准**：每轮前后各跑一次 STREAM-WGSL（K-CAL0），η 的分母用同轮实测天花板；前后校准偏差 >3% 的轮次丢弃（应对笔记本降频）。
5. **统计判定**：ABBA 交错，每组 n ≥ 35。功效推导：$n \approx 2(z_{1-\alpha/2}+z_{1-\beta})^2(\sigma/\delta)^2$，σ=3%、δ=2%、α=0.05、功效 0.8 时 $n ≈ 2×2.8²×1.5² ≈ 35$。用 bootstrap 求中位数差 95% CI，CI 整体落在阈值同侧才判定。
6. **画质判定**：与 Cycles 对比时同时报告分块 p99 残差与 HDR-FLIP 最大曝光档；Cycles 参考需双种子，阈值必须高于参考噪声底。
7. **执行约束**：这些实验都需要 GPU。按 AGENTS.md，GPU 任务串行、由用户下令执行；本报告只给方案。

### 7.2 微基准清单

| ID | 假设 | 设置 | 测量 | 硬通过阈值 | Kill 后的退路 |
|---|---|---|---|---|---|
| K-CAL0 | 实测带宽天花板接近标称 | WGSL copy/triad，256 MiB 缓冲 | GB/s | ≥ 70% 标称（1650 Ti ≥134、2060S ≥314 GB/s） | 所有 η 改用实测天花板重算 |
| K-TS0 | 去量化已生效 | 同一 ~50 µs pass，flag 开/关各 100 帧 | 读数分布 | 开：连续分布；关：0/100 µs 双峰 | Lab 拒绝运行 |
| K-RT1 | 近场 CWBVH 吞吐够用 | Bistro 级场景，余弦半球非相干射线，t_max 8 m 与 ∞ 两组 | Mrays/s | 近场：1650 Ti ≥ 25、2060S ≥ 60 | 近场只做稀疏镜面；漫反射留在 SDF |
| K-RT2 | 混合表示解决薄几何 | 0.05 m 墙 + alpha 树叶，纯 SDF vs 三层 | 遮挡/反射 vs Cycles FLIP | 三层：薄面区 FLIP median ≤ 0.05；纯 SDF 预期 > 0.1 | 若纯 SDF 也 ≤ 0.05，则放弃 Layer 1 |
| K-RT3 | 现役精确查询受 1/32 利用率限制 | 同一组射线，GiSceneQuery WG=1 vs WG=32/64 | 时间 | 提速 ≥ 5× | 若 < 2×，瓶颈在内存，优先换节点格式 |
| K-RT4 | 近场 TLAS 构建可控 | 2 万实例 LBVH | ms | 1650 Ti ≤ 1 ms（目标 0.5） | 缩小 R_near 或隔帧构建 |
| K-VB1 | VisBuffer 直出降带宽 | 1080p/1440p 植被场景，现役 MRT vs 原型 | 表面阶段时间、模型字节 | 时间 ≤ 0.6×，字节 ≤ 0.55× | 走 S-C 薄 G-Buffer |
| K-VB2 | Shade kernel 不 spill | 最复杂材质图 bin | VGPR、local memory | ≤ 64 VGPR、0 B spill | 拆为材质/光照两段 |
| K-VB3 | 导数统一 | 同网格强制走 compute 与 HW 两路 | mip λ、VT 页集 | \|Δλ\| ≤ 0.05，Jaccard ≥ 0.99 | 保留两路但统一到解析导数 |
| K-BRDF1 | 直接光能量守恒 | 单方向光与 IBL，α∈[0,1]，f0∈{0.04,1} | 方向反照率 | 与 1 偏差 ≤ 0.1%（金属）；直接光与 IBL 差 ≤ 0.1% | —（必须修） |
| K-FOL1 | 植被进 SW 有效 | 合成 8 层针叶，三角形 0.05–2 px² | 时间、字节 | SW ≤ HW 的 1/5，≤ 100 MB/帧 | 保留 HW + 远景体素提前切换 |
| K-FOL2 | 植被光学与覆盖率守恒 | 单叶白炉；各 mip 通过率 / mip0 | 残差、比值 | R+T 残差 ≤ 0.1%；覆盖比 0.97–1.03 | —（必须修） |
| K-LT1 | 软件可见性射线够快 | SDF + 近场 BVH，0.5 M / 2 M 射线 | ms/Mray | 1650 Ti ≤ 1.5 ms/Mray | 4 GiB 档只用 Top-K VSM，其余灯显式标记无阴影 |
| K-LT2 | 100 盏灯无静默漏光 | 100 盏聚光 vs Cycles | FLIP、缺阴影面积 | FLIP median ≤ 0.05，缺阴影面积 = 0 | 增大 K 或降灯阴影分辨率 |
| K-TE1 | 时域栈能量无偏 | 1 px 自发光点 L=10×曝光，8 相位 jitter；静止 4096 帧 | 区域积分偏差 | ≤ 1%（单点）；均值 ≤ 0.1%（静止长序列） | —（必须修）；现役预测 −50% 到 −90% |
| K-TE2 | 反射无滞后 | 静止相机，反射中的灯 t=0 关闭 | 衰减到 1/e 的帧数 | ≤ 4 帧 | 加 epoch 失效 |
| K-GI1 | 薄板漏光阈值 = 2 voxel | 板厚 0.05/0.1/0.2/0.3/0.5/1.0 m，距相机 3 m 与 15 m | 背侧 diffInd / Cycles | 细级 ≥ 0.2 m 漏光 < 1% | 证实结构天花板，推动 Layer 1 |
| K-GI2 | 无限弹射无偏 | 白炉盒 ρ=0.5/0.8，900 帧 | 稳态误差 | ≤ 0.1%；偏亮 > 0.5% 即证实噪声偏亮级 | 定位 `gi_surface_cache.ts:95-97` 所述偏亮级 |
| K-MEM1 | OOM 探测能防换页 | 64 MiB 步进 createBuffer + 真实写入 | OOM 位置、帧时间抖动点 | 抖动不早于 OOM | $B_{total}$ 取抖动点 − 256 MiB |
| K-MEM2 | 仲裁器控制长尾 | 所有池拉满 + 1080p 历史，4 GiB 漫游 2 分钟 | P50、P99、Max | Max ≤ 3×P50 | 按档静态切分表 |
| K-PSO1 | 热启动跳过大部分编译 | 清缓存冷启动 vs 热启动 | 总编译时间、新材质首帧卡顿 | 热 ≤ 30% 冷；卡顿 ≤ 50 ms | PSO 预热清单 + 归并 |
| K-CPU1 | 编码开销可控 | 单帧 encode→submit，按调用数线性拟合 | µs/调用 | ≤ 1 µs | 优先 immediates 与显式布局 |
| K-F16 | f16 存储不损画质 | sg1f16 vs sg1f32，HDR 太阳 + 暗部 | FLIP 差、inf 计数 | ≤ 0.005，inf = 0 | 预曝光后再存 f16，累加器改 f32 |

## 8. 开放问题、待决策项与未证实项

### 8.1 待决策（需用户拍板）

| # | 事项 | 选项 |
|---|---|---|
| Q-1 | 终局几何表示 | 三层可见性（推荐，条件于 K-RT1/2）/ 维持 SDF + 稀疏精确 |
| Q-2 | M7 的定位 | 升级为近场主追踪器 / 维持稀疏 oracle |
| Q-3 | M5 范围 | 重定义为 Indirect Radiance Service 的屏幕层与时域预算 owner / 维持原范围 |
| Q-4 | 估计器契约的适用范围 | 全部时域/空间滤波器 / 仅反射与 TAA |
| Q-5 | Cycles 侧截断口径 | 引擎去掉所有依赖样本值的 clamp / Cycles 侧施加同一 clamp 并单列账本 |
| Q-6 | 4 GiB 档 $B_{total}$ 起点 | 3.0 GiB（推荐，待 K-MEM1）/ 更保守 |
| Q-7 | 植被一等公民的优先级 | P3 内做 / 推到 P4 |

### 8.2 未证实项与最小验证方法

| 项 | 最小验证 |
|---|---|
| 植被真实 overdraw 层数（8 层为假设） | `tools/pine-forest-audit` 读深度复杂度 |
| HZB max 通道的消费者 | rg 搜 `HierarchicalZBuffer` 的 `.g` 读取点 |
| 体素 ABI（`GeometryAbiV5.ts:36-38`）是否有运行时消费者 | rg 搜 V5 体素头的读取 |
| framegraph 中 Pass 2A/2B 对 MRT 的实际读取次数 | 读 `framegraph/` 调度与 `FrameProgramLowering.ts` |
| 各大 kernel 的 VGPR 与 spill | K-VB2 与 X-B 的 Vulkan + Nsight 审计 |
| `${H4}` 写入前是否预曝光 | 读 `opaque_deferred_lighting.ts:3653` 附近写入代码 + K-F16 |
| 雾中局部光是否在调用点乘入阴影 | 读 `volumetric_fog.ts:604-615` |
| 主视图在 35 m 外是否同样冻结 WPO | 读主视图 wind 位移调用点 |
| R+T 是否在材质打包期被 clamp | 读植被材质打包 |
| VT 池与 promotion 是否懒分配 | 读 `VirtualTextureResidency.ts` 池创建时机 |
| FrameGraph transient 与历史缓冲字节 | 给 `FrameResourceSummary` 补字节统计 |
| `gi_world_sdf.ts:39-49` 的 KNOWN GAP（顶层 BVH 未构建导致 tile 无候选）是否仍成立 | rg 搜 `GiSceneQuery.encode()` 调用方 |
| gpu-oracle 是否另经 `chromeArgs` 追加去量化 flag | 读 `tools/gpu-oracle/browser.mjs:107,227` 的参数来源 |
| Dawn wire 每调用 IPC 成本、D3D12 驱动级 PSO 缓存 | K-CPU1、K-PSO1 |
| WebGPU 上 CWBVH 的实际 Mrays/s | K-RT1（没有公开数据） |
| Chrome 是否对单 origin 设显存配额 | 公开资料未找到权威来源，K-MEM1 间接测 |

### 8.3 结语：把"调参"换成"契约"

EEngine 的单子系统工程质量已经很高：簇 SSE 上界、bit-exact 软光栅、静/动双层 VSM、BC 页 + Zstd 零转码、fail-fast 异步编译，这些都达到或接近工业水准。离终局的距离主要不在这些地方，而在三类缺位：

- **估计器契约缺位**：11 处依赖样本值的权重与截断，让 0.1% 闭合在原理上不可达。
- **可见性表示缺位**：植被、薄几何、海量灯阴影都卡在"用哪种几何回答可见性"，三个 η≈0.04 的热点同源。
- **跨系统账本缺位**：显存、辐射度、风场姿态、覆盖率、编译与提交，各子系统各自正确，合起来不一致。

建议的推进方式是：先用 P0 把测量做成可信的，再用 P1 低成本修正把能量闭合拉回可测范围，同时用 P2 的 kill 实验决定五个跃迁中哪些值得做。这样既不会在错误的数字上优化，也不会在大改之后才发现寄存器溢出或带宽倒退。


## 参考文献

\[1\] [https://www.notebookcheck.net/NVIDIA-GeForce-GTX-1650-Ti-Mobile-GPU-Benchmarks-and-Specs.452628.0.html](https://www.notebookcheck.net/NVIDIA-GeForce-GTX-1650-Ti-Mobile-GPU-Benchmarks-and-Specs.452628.0.html)

\[2\] [https://technical.city/en/gpu/GeForce-GTX-1650-Ti-mobile](https://technical.city/en/gpu/GeForce-GTX-1650-Ti-mobile)

\[3\] [https://www.techspot.com/specs/gpu/205738-nvidia-geforce-rtx-2060-super.html](https://www.techspot.com/specs/gpu/205738-nvidia-geforce-rtx-2060-super.html)

\[4\] [https://www.techpowerup.com/review/nvidia-geforce-rtx-2060-super/](https://www.techpowerup.com/review/nvidia-geforce-rtx-2060-super/)

\[5\] [https://gpuopen.com/learn/optimized-reversible-tonemapper-for-resolve/](https://gpuopen.com/learn/optimized-reversible-tonemapper-for-resolve/)

\[6\] [https://dev.epicgames.com/documentation/tr-tr/unreal-engine/megalights-in-unreal-engine](https://dev.epicgames.com/documentation/tr-tr/unreal-engine/megalights-in-unreal-engine)

\[7\] [https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/lighting-at-scale-bringing-hundreds-of-dynamic-lights-to-mobile-with-unreal-megalights](https://developer.arm.com/community/arm-community-blogs/b/mobile-graphics-and-gaming-blog/posts/lighting-at-scale-bringing-hundreds-of-dynamic-lights-to-mobile-with-unreal-megalights)

\[8\] [https://cs.dartmouth.edu/&#126;wjarosz/publications/bitterli20spatiotemporal.html](https://cs.dartmouth.edu/~wjarosz/publications/bitterli20spatiotemporal.html)

\[9\] [https://forums.unrealengine.com/t/lumen-gi-and-reflections-feedback-thread/501108/88](https://forums.unrealengine.com/t/lumen-gi-and-reflections-feedback-thread/501108/88)

\[10\] [https://docs.blender.org/manual/en/latest/render/shader\_nodes/shader/principled.html](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/principled.html)

\[11\] [https://www.francescomilanese.com/es/tutorials-es-all/tut-213-es-b3d-thin-wall-blender-5-2-material.html](https://www.francescomilanese.com/es/tutorials-es-all/tut-213-es-b3d-thin-wall-blender-5-2-material.html)

\[12\] [https://www.ludicon.com/castano/blog/articles/computing-alpha-mipmaps/](https://www.ludicon.com/castano/blog/articles/computing-alpha-mipmaps/)

\[13\] [https://medium.com/@thirdspaceinteractive/unreal-engine-5-7-nanite-foliage-a-game-changer-for-real-time-vegetation-c8e9692df3b5](https://medium.com/@thirdspaceinteractive/unreal-engine-5-7-nanite-foliage-a-game-changer-for-real-time-vegetation-c8e9692df3b5)

\[14\] [https://80.lv/articles/get-a-glimpse-of-nanite-foliage-with-voxel-representation-in-ue5-7](https://80.lv/articles/get-a-glimpse-of-nanite-foliage-with-voxel-representation-in-ue5-7)

\[15\] [https://medium.com/@shinsoj/notes-on-foliage-in-unreal-5-3522b6eb159f](https://medium.com/@shinsoj/notes-on-foliage-in-unreal-5-3522b6eb159f)

\[16\] [https://github.com/jan-van-bergen/GPU-Raytracer/blob/master/README.md](https://github.com/jan-van-bergen/GPU-Raytracer/blob/master/README.md)

\[17\] [https://users.aalto.fi/&#126;laines9/publications/ylitie2017hpg\_paper.pdf](https://users.aalto.fi/~laines9/publications/ylitie2017hpg_paper.pdf)

\[18\] [https://dns01.8ch.net/file\_store/4944834ddddcb4314c85980c515d5e9125a2ddb05ea3a7251ca898e6b70b5d4c.pdf](https://dns01.8ch.net/file_store/4944834ddddcb4314c85980c515d5e9125a2ddb05ea3a7251ca898e6b70b5d4c.pdf)

\[19\] [https://github.com/google/filament/issues/10140](https://github.com/google/filament/issues/10140)

\[20\] [https://github.com/NVIDIA-RTX/NRD/commit/9f0de98b3a1b13246537596febb9f09f25b92ac0](https://github.com/NVIDIA-RTX/NRD/commit/9f0de98b3a1b13246537596febb9f09f25b92ac0)

\[21\] [https://docs.w3cub.com/dom/gpuoutofmemoryerror.html](https://docs.w3cub.com/dom/gpuoutofmemoryerror.html)

\[22\] [https://github.com/apache/tvm/pull/17005](https://github.com/apache/tvm/pull/17005)

\[23\] [https://learn.microsoft.com/en-us/windows/win32/direct3d12/residency](https://learn.microsoft.com/en-us/windows/win32/direct3d12/residency)

\[24\] [https://seblagarde.wordpress.com/2013/04/14/water-drop-3b-physically-based-wet-surfaces/](https://seblagarde.wordpress.com/2013/04/14/water-drop-3b-physically-based-wet-surfaces/)

\[25\] [https://www.researchgate.net/publication/281295687\_Physically-based\_Unified\_Volumetric\_Rendering\_in\_Frostbite](https://www.researchgate.net/publication/281295687_Physically-based_Unified_Volumetric_Rendering_in_Frostbite)

\[26\] [https://github.com/bevyengine/bevy/issues/22577](https://github.com/bevyengine/bevy/issues/22577)

\[27\] [https://github.com/bevyengine/bevy/issues/26610](https://github.com/bevyengine/bevy/issues/26610)

\[28\] [https://forums.unrealengine.com/t/lumen-surface-cache-doorway-shapes/619284](https://forums.unrealengine.com/t/lumen-surface-cache-doorway-shapes/619284)

\[29\] [https://developer.chrome.com/docs/web-platform/webgpu/developer-features](https://developer.chrome.com/docs/web-platform/webgpu/developer-features)

\[30\] [https://cug.org/proceedings/cug2019\_proceedings/includes/files/pap103s2-file1.pdf](https://cug.org/proceedings/cug2019_proceedings/includes/files/pap103s2-file1.pdf)

\[31\] [https://arxiv.org/html/2009.05257v4](https://arxiv.org/html/2009.05257v4)

\[32\] [https://ui.adsabs.harvard.edu/abs/2019arXiv190307486J/abstract](https://ui.adsabs.harvard.edu/abs/2019arXiv190307486J/abstract)

\[33\] [https://theisegoria.github.io/nanite-lumen/nanite-lumen-bilingual.pdf](https://theisegoria.github.io/nanite-lumen/nanite-lumen-bilingual.pdf)

\[34\] [https://unrealdirective.com/resources/unreal-decoder/artifacts/lumen-enclosed-space-light-leak/](https://unrealdirective.com/resources/unreal-decoder/artifacts/lumen-enclosed-space-light-leak/)

\[35\] [https://forums.unrealengine.com/t/how-do-distance-fields-get-generated-and-how-do-they-differ-from-the-actual-geometry/2555268/2](https://forums.unrealengine.com/t/how-do-distance-fields-get-generated-and-how-do-they-differ-from-the-actual-geometry/2555268/2)

\[36\] [https://github.com/jbikker/tinybvh](https://github.com/jbikker/tinybvh)

\[37\] [https://github.com/JamesRandall/webgpu-doom-pathtracer](https://github.com/JamesRandall/webgpu-doom-pathtracer)

\[38\] [https://nvpro-samples.github.io/vk\_raytracing\_tutorial\_KHR/samples/21-clusters/](https://nvpro-samples.github.io/vk_raytracing_tutorial_KHR/samples/21-clusters/)

\[39\] [https://developer.nvidia.com/blog/fast-ray-tracing-of-dynamic-scenes-using-nvidia-optix-9-and-nvidia-rtx-mega-geometry/](https://developer.nvidia.com/blog/fast-ray-tracing-of-dynamic-scenes-using-nvidia-optix-9-and-nvidia-rtx-mega-geometry/)

\[40\] [https://github.com/nvpro-samples/vk\_animated\_clusters](https://github.com/nvpro-samples/vk_animated_clusters)

\[41\] [https://github.com/shader-slang/slang/issues/13916](https://github.com/shader-slang/slang/issues/13916)

\[42\] [https://github.com/gfx-rs/wgpu/issues/10435](https://github.com/gfx-rs/wgpu/issues/10435)

\[43\] [https://github.com/gpuweb/gpuweb/blob/main/proposals/atomic-64-min-max.md](https://github.com/gpuweb/gpuweb/blob/main/proposals/atomic-64-min-max.md)

\[44\] [https://dev.epicgames.com/documentation/unreal-engine/nanite-foliage?lang=en-US](https://dev.epicgames.com/documentation/unreal-engine/nanite-foliage?lang=en-US)

\[45\] [https://github.com/bevyengine/bevy/issues/26467](https://github.com/bevyengine/bevy/issues/26467)

\[46\] [https://github.com/mrdoob/three.js/pull/35191](https://github.com/mrdoob/three.js/pull/35191)

\[47\] [https://github.com/microsoft/DirectXTex/wiki/ScaleMipMapsAlphaForCoverage](https://github.com/microsoft/DirectXTex/wiki/ScaleMipMapsAlphaForCoverage)

\[48\] [https://dl.acm.org/doi/10.1145/3203185](https://dl.acm.org/doi/10.1145/3203185)

\[49\] [https://dev.epicgames.com/community/learning/knowledge-base/qBx7/unreal-engine-fortnite-nanite-compute-material-optimizations](https://dev.epicgames.com/community/learning/knowledge-base/qBx7/unreal-engine-fortnite-nanite-compute-material-optimizations)

\[50\] [https://github.com/zhing2006/hala-visibility-rendering](https://github.com/zhing2006/hala-visibility-rendering)

\[51\] [https://docs.blender.org/manual/nb/latest/render/shader\_nodes/shader/principled.html](https://docs.blender.org/manual/nb/latest/render/shader_nodes/shader/principled.html)

\[52\] [https://docs.blender.org/manual/nb/dev/render/shader\_nodes/shader/principled.html](https://docs.blender.org/manual/nb/dev/render/shader_nodes/shader/principled.html)

\[53\] [https://ar5iv.labs.arxiv.org/html/2512.23696](https://ar5iv.labs.arxiv.org/html/2512.23696)

\[54\] [https://dev.epicgames.com/documentation/unreal-engine/virtual-shadow-maps-in-unreal-engine](https://dev.epicgames.com/documentation/unreal-engine/virtual-shadow-maps-in-unreal-engine)

\[55\] [https://github.com/Sunset-Flock/Timberdoodle/blob/main/README.md](https://github.com/Sunset-Flock/Timberdoodle/blob/main/README.md)

\[56\] [https://dl.acm.org/doi/10.1145/2897824.2925895](https://dl.acm.org/doi/10.1145/2897824.2925895)

\[57\] [https://arxiv.org/abs/2310.19855v1](https://arxiv.org/abs/2310.19855v1)

\[58\] [https://github.com/NVIDIA-RTX/SHARC](https://github.com/NVIDIA-RTX/SHARC)

\[59\] [https://github.com/NVIDIA-RTX/SHARC/blob/main/docs/Integration.md](https://github.com/NVIDIA-RTX/SHARC/blob/main/docs/Integration.md)

\[60\] [https://github.com/bevyengine/bevy/pull/20406](https://github.com/bevyengine/bevy/pull/20406)

\[61\] [https://radiance.wiki/](https://radiance.wiki/)

\[62\] [https://arxiv.org/pdf/2607.20384](https://arxiv.org/pdf/2607.20384)

\[63\] [https://gpuopen.com/manuals/fidelityfx\_sdk/techniques/stochastic-screen-space-reflections/](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/stochastic-screen-space-reflections/)

\[64\] [https://github.com/godlikepanos/FidelityFX-SDK/blob/main/docs/samples/stochastic-screen-space-reflections.md](https://github.com/godlikepanos/FidelityFX-SDK/blob/main/docs/samples/stochastic-screen-space-reflections.md)

\[65\] [https://github.com/Xerxes1138/StochasticScreenSpaceReflection/blob/master/README.md](https://github.com/Xerxes1138/StochasticScreenSpaceReflection/blob/master/README.md)

\[66\] [https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md](https://github.com/EmbarkStudios/kajiya/blob/main/docs/gi-overview.md)

\[67\] [https://dev.epicgames.com/documentation/unreal-engine/lumen-technical-details-in-unreal-engine?lang=en-US](https://dev.epicgames.com/documentation/unreal-engine/lumen-technical-details-in-unreal-engine?lang=en-US)

\[68\] [https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-texture-memory-pools-in-unreal-engine](https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-texture-memory-pools-in-unreal-engine)

\[69\] [https://forums.unrealengine.com/t/scaling-nanite-streamingpoolsize-vram-usage-via-scalability-settings-or-at-runtime/2712963](https://forums.unrealengine.com/t/scaling-nanite-streamingpoolsize-vram-usage-via-scalability-settings-or-at-runtime/2712963)

\[70\] [https://docs.unrealengine.com/4.26/en-US/RenderingAndGraphics/Textures/Streaming/Stat](https://docs.unrealengine.com/4.26/en-US/RenderingAndGraphics/Textures/Streaming/Stat)

\[71\] [https://github.com/BinomialLLC/basis\_universal/wiki/How-to-Use-and-Configure-the-Transcoder](https://github.com/BinomialLLC/basis_universal/wiki/How-to-Use-and-Configure-the-Transcoder)

\[72\] [https://github.com/mauwpix/uastc-gpu](https://github.com/mauwpix/uastc-gpu)

\[73\] [https://dev.epicgames.com/documentation/unreal-engine/pso-precaching-for-unreal-engine](https://dev.epicgames.com/documentation/unreal-engine/pso-precaching-for-unreal-engine)

\[74\] [https://issues.chromium.org/issues/416524796](https://issues.chromium.org/issues/416524796)

\[75\] [https://www.cosmiclearn.com/cuda/registers-local-memory.php](https://www.cosmiclearn.com/cuda/registers-local-memory.php)

\[76\] [https://developer.chrome.com/blog/new-in-webgpu-149-150?hl=pt-br](https://developer.chrome.com/blog/new-in-webgpu-149-150?hl=pt-br)

\[77\] [https://developer.chrome.com/blog/new-in-webgpu-134](https://developer.chrome.com/blog/new-in-webgpu-134)

\[78\] [https://developer.chrome.com/blog/new-in-webgpu-151-152?hl=de](https://developer.chrome.com/blog/new-in-webgpu-151-152?hl=de)

\[79\] [https://www.researchgate.net/publication/354064991\_Visualizing\_and\_Communicating\_Errors\_in\_Rendered\_Images](https://www.researchgate.net/publication/354064991_Visualizing_and_Communicating_Errors_in_Rendered_Images)

\[80\] [https://arxiv.org/abs/2401.11485](https://arxiv.org/abs/2401.11485)

\[81\] [https://api.repository.cam.ac.uk/server/api/core/bitstreams/5a422a53-0a64-448a-9e40-5235a8d73e3f/content](https://api.repository.cam.ac.uk/server/api/core/bitstreams/5a422a53-0a64-448a-9e40-5235a8d73e3f/content)
