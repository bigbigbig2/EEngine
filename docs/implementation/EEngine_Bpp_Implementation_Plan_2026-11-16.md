---
id: implementation/eengine-bpp-frequency-decoupled-2026-11
state: history
verifies:
  files:
    - validation/tools/run-bpp-pair.mjs
    - validation/tools/run-bpp-receiver-pair.mjs
    - validation/tools/analyze-bpp-pair.mjs
    - validation/labs/bistro-cost-map/paired-host.mjs
    - engine/src/shaders/surfel_visibility.ts
    - engine/src/shaders/surface_geometry_completion.ts
    - engine/tests/oracle/native-surface-frontend-gpu.mjs
    - tools/bpp-m3-query-census.mjs
    - engine/tests/helpers/bpp-gi-aperture-fixture.mjs
    - engine/tests/oracle/bpp-gi-query-gpu.mjs
    - engine/tests/contract/query-material-publication.test.mjs
    - engine/src/shaders/native_surface.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/devtools/SurfaceAuditMetrics.ts
    - validation/labs/bistro-cost-map/surface-audit.mjs
    - validation/labs/bistro-cost-map/bpp-census.mjs
    - validation/tools/run-bistro-audit.mjs
    - validation/tools/analyze-bpp-m0.mjs
baseline: ceb180152bdc6383c0134577dc64fd27e26266a4
architecture: ../design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md
---

# EEngine B++ — 详细执行计划与交付闭包（历史记录）

**2026-11-16恢复决定**：下文M0～M3及Q1的成功、失败、受限退出与原件全部保留；它们描述当时快照，不代表恢复后的生产实现。用户暂停M1～M5及Software VRS施工，恢复`ceb18015`稳定链。恢复结果见[生产恢复](#production-recovery)。

现行工作树已退出 B++ 专用运行器和分析脚本。下文命令对应历史快照 `e48c812f2ea87eb623477a9baa7456600438508e`；已移出的脚本也可按原路径从清理前提交 `afde158a6ade1a89eea6ba47189e974f1859eb4d` 取回。保留的输出、原失败和测量条件按各节记录查阅。

**2026-11-16 · v3.0 · 与《[Frequency-Decoupled Architecture](../design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md)》同时使用**

> 此文是可直接给 Codex 的施工说明。用户本轮明确确认的架构方向为：**GPU-Driven Native Visibility + 软件稀疏/2×2 Material Shading + 按需全率例外 + 低率 Sun/SSSR Receiver + 分级 GI Query/Surfel + 统一 Lighting/Weather/Post**。可以有意牺牲可控的 Q1 图像细节/收敛速度，不允许缩小真实场景、漏实例、破坏查询/Residency/History 正确性。旧 B++ v2.0 不作为施工的优先目标。

## A. 首先给本地 Codex 的总指令

### A.1 执行上下文

1. 在 `D:\code\EEngine` 或当前真实仓库路径工作，不假设某个 Windows 目录存在。**先执行 `git status`, `git rev-parse HEAD`，并读取仓库根与近目录 `AGENTS.md`、`docs/README.md`、当前已实现生产 Owner 及其全部直接消费者**。不要覆盖尚未提交的用户改动。
2. GitHub 本次核对冻结点为 `ceb180152bdc6383c0134577dc64fd27e26266a4`。若本地更近，请先输出**差异报告**，重新定位已交付的工作，避免重复施工。旧 v2.0、旧设计文档和历史 Benchmark 不能盖过新源码。
3. 始终使用本仓库 `.agents/skills/` 内的 skill（若有需要）；**不调用外部 skill，不使用子 agent**，按 `AGENTS.md` 的 source/license、生产闭包、测试节奏和 Git 纪律执行。成熟算法应先核对上游可移植闭包；UI/场景/数据不是“为测试方便”可以偷偷删减的部分。
4. 以本文件的 **M0～M5 六个大模块**为授权工作边界。每个模块内部允许连续重构，直到 Producer→Product→直接 Consumers→ABI/Limits→History/Reset/Abort/Fence→旧代码退役在一个**稳定生产边界**闭合；**不要每改一个函数就完整 Browser Benchmark**，也不要长期保留旧/新两个 Runtime Production Owner。
5. 本轮交付的是设计与执行蓝图，不等于已获授权自动实施全部 M0～M5。实际 Codex 只执行用户本地明确启动的模块；模块完成停在边界，未经新的执行授权不自动越过。每个稳定模块结束：一次架构审评 + 少量相关 GPU Oracle/必要集成 + 一组真实场景配对，保存失败原件、Cost Card、实测 P50/P95；**停在下一大模块边界**。不要陷入“改策略—负优化—再改策略—微测无止境”的历史步骤二循环。
6. 新质量档须在代码和报告中显式命名 `Reference / Balanced / Performance`。`Reference` 是**新后端 1×1 控制配置**，不是与新后端并行维护的旧 Renderer；默认目标为 Balanced Native1.0、2×2 合格材质与低率 Sun/SSSR。Performance 可另测 0.8/0.77 内部 Scale + FSR3，但不可与 Native1.0 结果混算。
7. 若模块已有高风险**执行正确性失败**，必须在本模块修复；若只是**性能目标没有达到预测**，只允许一次有证据的局部修正，仍失败就冻结原因、恢复稳定架构或保留更简单的正确同一后端，**进入下一独立模块**。不要为达到某个 ms 数值无限延期整个重构。

### A.2 统一报告格式（所有大模块）

每个完成的模块只需要一份简洁但可核验的模块报告，包含：

```text
MODULE          : Mx ...
BASELINE        : commit + dirty-file inventory + fixture hashes
SOURCE MAP      : mature reference revision/license/function -> local Owner/ABI
RETIRED         : deleted old production entrypoints/resources/aliases
PRODUCTS        : Producer -> Product -> Consumer -> Version/Quality/Extent
COST CARD       : deleted/new shader work; bytes; samples; atomics; barriers; dispatches
LIMITS          : GPUDevice limits, max queue/VRAM, overflow and NPOT behavior
QUALITY         : Reference vs Balanced + ROI/dynamic evidence + accepted deviations
LIFECYCLE       : prepare/commit/abort/retry/resize/device-loss/multi-view/fence
GPU PERF        : same-device same-scene GPU P50/P95 and per-Owner, no nested double sum
CPU/STREAMING   : renderSync/submit/first frame/VT residency if affected
DECISION        : keep / one justified correction / reject-and-move-on
DEFERRED        : precise remaining work attached to a later module, no false green
```

**日常开发不需每 Patch 创建一个报告/大量文档**。模块完成才提交这些信息，最终全部 Integration 跑完由 M5 生成总报告。

### A.3 整体依赖与“不会一直卡一个阶段”的约束

```text
M0 Source/Cost/Contracts
  |
  +-> M1 Sparse NativeSurface + Material Recipe + LowRate SSSR Receiver
  |       |
  |       -> M2 LowRate Sun + Cheap Pixel Facts/Temporal + VT Demand
  |
  +-> M3 GI Query + Surfel Integrate + LowRate GI Screen
  |       |
  |       -> M4 Unified Lighting/Weather/VSM/Reflection physical boundary
  |                   |
  +-------------------+--> M5 Post/Radiometry + Runtime + Final Integration
```

**M3 可以在 M1 之后独立启动**；若 M1 的合格覆盖率不足，先用新代码的 Reference/Exact Material Backend 完成可用 Renderer，然后进入 M3，不需要先耗尽几周在同一条 Software VRS 微架构上。所有模块都应有可独立关停的交付界限。

---

## M0 — 一次性源码冻结、真实成本清点与 ABI 定义

**目标**：不靠拍脑袋决定下一代 Shader。只做一次与本轮有关的 Cost Census，立即给 M1/M2/M3 提供可施工的真实 ABI、测试 Profile、设备限制和是否值得做 Sparse 的上界判断。**M0 不修改 Production Hot Shader 进行性能微调。**

### 交付范围

**① 冻结实际仓库状态与已存在能力**

- 读取 `engine/src/render/program/{FrameProgram,FrameProgramLowering}.ts`, `engine/src/render/surface/{NativeSurface,NativeExecutionBins,NativeExecutionTiles}.ts`、相关 WGSL、`SssrAbi/SssrRuntime/sssr_work_prepare`、Sun Pass、VT、Seed/FSR3、GI Query 与 World Ray、`AGENTS.md`。确认 `master`/工作区新增内容是否已覆盖本方案。
- 完整对应源/消费表：`Visibility → Bins → NativeSurface → SSSRReceiver → SSSR`, `Visibility → Sun`, `Visibility → GI Screen`, `Surface/Weather/OIT → HDR → FSR3 → Radiometry/Bloom/Present`。指出每个产品的 Buffer/Texture Shape、Storage/Sampled 使用及唯一 Writer。
- 保留当前 GTX1650Ti 1080p Bistro 23.081ms 附近的已报告参考数；实际基线应在**本地同机固定输入**重新采一份，避免将不同版本/硬件曲线叠加。

**② 仅为决策需要创建/扩展低负担诊断**

最少的 GPU Counter（可在 Debug/Profile 构建或有界统计缓冲中实现）：

| Counter | 解释 | 对哪个决策至关重要 |
|---|---|---|
| visiblePixels, validQuads | 当前真实可见域，而非全部屏幕像素 | Sample Reduction 上限 |
| eligibleQuads.byMaterialRoute | 2×2 的合法比例与 Program Cost 权重 | 是否值得 Sparse |
| forcedExactByReason | MASK、动态、粗糙度/法线、Depth/Identity 边界、VT Unknown | 是否仅 5% 像素实际可降率 |
| surfaceWorkExact / surfaceWorkLow | 真正被 Dispatch 的 Material Samples | 防止“只改变分支，却仍全屏派发” |
| vtWanted/Used/Unknown | 页集、缺页和需求延迟 | 低率 Material 与 Streaming 正确性 |
| sunReceiverEligible / vsmDirty | Sun 低率潜力/危险页 | Sun 独立收益上界 |
| sssrReceiverWork / lobeNeeds | 反射真实消费者低率大小与异常点 | 重写 Receiver 的成本资格 |
| worldQueryRay/status/unknown | GI 精细 Query 与 Missing | GI Proxy 设计 |

不要因“需要精确计数”新增百兆全屏统计 Texture。异步/离线读取诊断，不得对当前帧决策造成 GPU→CPU→GPU Stall。

**③ 固定最少的场景与对照输入**

- **Surface**：Bistro tavern-front 静止/移动、Dungeon 多材质/镜面近景，1920×1080 DPR1 scale1，固定 Material/Light/FSR3/SSSR/AO/Weather 等 Profile。
- **GI**：Sponza/Cornell/ThinWall/DoorWindow（允许用现有 fixture 名称的等价测试，不重造巨大场景）。
- **天气**：Weather Valley 的 Golden、Sun Shafts、Valley Fog 需要分别冻结；不把不同预设混作一对。
- **MASK/Streaming**：Island Tree、VT 冷热/转向后返回，Zorah 仅在其原有大场景容量测试设备可运行时使用；不保证 4GB 显卡能跑全量。

**④ ABI 与 Limits 先行**

制定一页初版 `Product Contract` / `Work ABI`：`resolution, actual coverage, pixelOrigin, route, generation, materialRevision, historyValid, phys units/color/preExposure, ownerLifetime`。检查 Chrome+WebGPU `maxStorageTexturesPerShaderStage`（不可无条件认为 5 个 Storage Texture 可在一个 Kernel 写）、Storage Buffers per Stage、Workgroup Storage、Dispatch Bounds、R8 Storage Usage、FSR3 输入和多 View 上界。

### 关闭标准与明确停止门

- 编译正常；所有影响本模块的仓库工作区变更已登记；成本归因可再现。
- 输出 M1 三档**0/50/100% 合格覆盖**的 `DELETE/ADD/WORST` 卡：即使理想覆盖也无正收益，**放弃高税 Sparse Queue 变体**而进入 Exact Material Backend；有清楚的多毫秒上界才执行 Sparse 的完整 M1。
- **最多做一次资格统计和一次设备 Profile 审查**，不以 M0 名义重做一轮耗时的步骤二缓存研究。

---

## M1 — NativeSurface 核心重构：真正减少 Material Samples，并替换 SSSR Receiver

**这是本计划第一个大施工单元。** 不按“先修 128B Setup、再修几十个小热点”的方式实施。目标是把整条 `NativeExecutionBins → Material Shading → HDR/SSSR Receiver → Resolve` 切成新的唯一 Production Ownership；完成一次大模块切换、集中验收。

### 现有必须读取的代码

```text
engine/src/render/surface/NativeSurface.ts
engine/src/render/surface/NativeExecutionBins.ts
engine/src/render/surface/NativeExecutionTiles.ts
engine/src/shaders/native_surface.ts
engine/src/shaders/native_surface_frontend.ts
engine/src/shaders/resident_surface_reader.ts
engine/src/shaders/native_execution_bins.ts
engine/src/shaders/native_material.ts
engine/src/gpu/GpuNativeMaterialPublication.ts
engine/src/gpu/AppearanceProgramRegistry.ts
engine/src/gpu/NativeMaterialBindings.ts
engine/src/render/reflections/{SssrAbi,SssrRuntime,ScreenSpaceReflectionsSettings}.ts
engine/src/shaders/{sssr_work_prepare,sssr_classify,sssr_intersect,sssr_temporal,sssr_spatial,sssr_composite}.ts
engine/src/render/program/{FrameProgram,FrameProgramLowering}.ts
```

### 施工方案（在一个完整 M1 内完成，内部不每 Patch 正式 Benchmark）

**1. 以 Material Compiler 为源头引入 Recipe，不创建运行时 VM**

- 确定每个原生 Program 的 `GeometryNeeds/GradientNeeds`, `NormalMap/Tangent`, `Material Lobe`, `Alpha/MASK/Hashed`, `VT/Sampling/Dynamic Inputs`, `SSSR Base/Coat receiverNeeds`, `ShadingRateEligibility`，通过已有 `GpuNativeMaterialPublication` 编入按 Route 不变的紧凑元数据。
- 引擎仍然编译成 Native WGSL，绑定只随 Publication/Generation 和真正资源变更重建；不能为每个 Material Instance 发独立 Pass。
- 可应用旧 v2.0 有用的按需 Tangent、重复 Position 插值清理、压缩长期 Alive Values，但**只将源码降低和可测内部 Material 成本归因，不冒称减少 36 VGPR**。

**2. 替换 Bins 核心调度，为每 Route 生成 Exact/LowRate 两类真实紧凑工作**

- Classify 输入最终 VisibilityKey + Reverse-Z Depth + 当前/上帧必要 Guide + Recipe；8×8 Tile 中 16 个 Quad。每 Quad 对同一实例/材质/稳定几何/历史与贴图高频合法性做判断。
- LowRate 记录唯一代表真实 Pixel，Exact 记录所有必须独立求值的 Pixel；生成 GPU Indirect Dispatch。工作缓冲有完整全率容量上界，源版本/Material Revision 不匹配必须拒绝或再分类。
- 若已有 `NativeExecutionBins` 的 8×8 Per-Route 工作队列可以原地表达此语义，应在其内部重构，不新常驻一套全屏 Sort/Hash/Extra Queue。全屏最坏 100% Exact 仍正确且无显存爆炸。
- 在 `Software VRS Balanced` **真正压缩 Shading Invocations**；如果只让全率线程 early-return，却每 Route 派发相同工作组，则不能作为完成证据。

**3. 新 Native Material/Shading 消费两个 Work Class**

- LowRate 每 Quad 在真实代表 Pixel 上恢复 winner、正确的 `C/X/Y` 纹理足迹、Normal/Tangent/UV、`Material Evaluate`、GGX/IBL/Direct；将该样本写入半率 `LowRateColor`。Exact 对每个异常 Pixel 直接写原全率 HDR。
- `SurfaceResolve` 写 low-owned Quad 的全部有效 full pixels（包括只写 half color 的代表点），与 Exact 写域互斥；任何旧数据、无效例外不得残留。读 LowRate Sample + Full Depth/Visibility Guide，不发生同一 GPU Pass 读写同一 HDR Subresource 冲突。
- 初期只支持固定 1×1/2×2 两种 Rate，避免过早开发 2×1、1×2、Checkerboard、复杂 Temporal 大 Cache；这些仅在同一完整后端有证明的需求时补充。
- **M1 当期必须有全率 Seed 的唯一合法生产者**：由于原 `native_surface.ts::seed_surface` 只在真实 Material Pixel 上执行，新低率 Material 不能遗漏另外 3 个可见像素。M1 内直接实现/迁移一个正确的 Full-Pixel Seed/Identity/Response Writer（允许先复用当前精确 winner/motion 数学，但属于新 Producer 而非旧 Shader 双链），覆盖未被 Material 执行的有效像素与背景。M2 再对它做刚体/静态轻量计算优化。M1 不得用“到 M2 再修”留下 FSR3 History 错误。
- 保留 Q0 `Reference` 控制：相同生产后端、所有像素 exact；旧 NativeSurface 不保留第二条 Production ABI。

**4. 同步替换 SSSR Receiver Producer 与 Consumer**

- 先用最终 Visibility/Depth/Identity+静态 Recipe 选择 `workWidth×workHeight` 的真实反射接收点，再复用该点完整材质 Sample 的 Base/Coat Normal/Roughness/Response/Baseline；若与 Surface代表点不同，向本次工作集补充有界 Receiver Exception，不重建全屏 Receiver。
- `SssrAbi`, `sssr_work_prepare`, `SssrRuntime` 及全部 `Classify/Intersect/Temporal/Spatial/Finish` 的索引来源、Range、历史、Debug 全迁移。坚持已优化的 Low-Rate Trace、Prefilter/Reproject 和粗糙度路由，不以改变 Receiver 为由重启整个 SSSR 算法。
- 旧 `receiverBytes = fullPixels*(16+8*lobes)` 的全率常驻产品必须退休；单独记录新增代表索引/异常的内存量。双 Lobe 主体理论可从 63.28MiB 降到 15.82MiB（未计额外数据），实际 Peak 必须由资源跟踪给出。
- `sssr_composite.ts::main/reconstruct` 当前逐 full pixel 读 response/baseline，必须同步改成与该 HDR 的真实 Material/Resolve 样本及权重一致；Exact exception payload 和映射容量按全率最坏情况计费。固定 low-rate Trace 不因 Receiver 异常暗改采样率；Reference 精确响应仍须保持。双 Lobe 的47.46MiB仅无异常主体理想差，不能当 worst/peak 保证。
- 反射必须仍是 `HDR + contribution*(SSR replacement - IBL baseline)` 的合法能量替换，并验证 Base/Coat、High Roughness、镜头运动、极限反射和 Debug Lobe。

**5. 完整 Production 切换并删除旧依赖**

一次性接通 `FrameProgramLowering`, `NativeSurface`, Material Publication, SSSR Owner/History/Debug, `Temporal` 和 VT Feedback 消费接口；让旧 Classify 或旧 SSSR Receiver Writer、过期 Descriptor/Buffer/Legacy Tests 同时退休（测试只迁移必要新语义，不恢复过时 ABI）。本单元暂时沿用 M2 尚未改的 Sun 与 Temporal 成功提交产品，只能存在**一套正确的生产所有权**；不得并行计算旧+新 HDR 再用一个质量开关选择。

### 最少但必须验证的结果

**直接正确性**：8×8/NPOT 193×129/边界 1px、全 Exact、全 Eligible、跨 Material、负缩放、镜像/剪切、Alpha MASK/Hashed、VT 缺页、Debug/Unlit/Lit/Coat/双 Lobe、BindGroup generation、overflow、abort/retry/resize/device loss、HDR 和全部 Seed/Reactive Writer；投影导数在真正样本处与本地 Q0 Oracle 同步。  
**视觉**：Bistro 静止/移动/近纹理/反射、Dungeon、Island Tree；Q0 vs Balanced 产生可检查的 Material Rate Heatmap、Highlight/Edge/Temporal ROI；不能通过模糊整个最终画面掩盖破碎边缘。

**性能**：至少报告 `eligible pixels %`, `cost-weighted eligibility %`, `material evaluations`, `queue bytes`, `classify/indirect/resolve GPU`, `SSSR Receiver work and Buffer bytes`, `NativeSurface + SSSR + full frame`。必须看到**真实昂贵样本数降低**而非仅 Instr 缩短。GPU/CPU/显存均测；在 RTX2060S 以及可用的 GTX1650Ti 上分别测。

### M1 模块退出机制

- 正确性不合格：定点修复，不得不留下双链/漏消费者。
- 正确但性能为负：使用 M0 统计辨别是分类、低率执行效率、Resolve 还是质量异常比例。只允许一次有依据的重组。若净收益仍不足/负，先区别是否为**M1 为确保完整 Seed 而临时保留的精确全率几何税**：若 M0/M2 成本卡已经证明其可删除且 M2 是同一轮已授权的后续依赖，可有证据地保留一次稳定的 M1 中间结果进入 M2，并在 M2 关闭时对 M1+M2 做联合净收益裁决；不得在 M1 无限微调。若无可证明的后续删除空间，**停止 Sparse 当前变体**，用同一新 Backend 的 Exact 生产配置或恢复稳定原生产 Commit；**不回到 16-slot/Tile Bitonic/新逆矩阵循环**。GI 模块不被无限阻断。
- 不能拿单独 SSSR Receiver 节省的 47.46MiB 与 Surface 时间直接相加；只接受闭合整帧净值。

---

## M2 — Low-Rate Sun / Cheap Pixel Facts / VT Demand 频率收敛

**目标**：移除 M1 之后残存的全率 Sun Geometry/VSM 和不必要的完整 Seed 几何恢复；保证真实材质减少样本后，**Temporal 与 Texture Streaming 不成为新的隐含全率 Material Producer**。这是 Surface 的一个大消费者闭包，而不是另开一套 Renderer。

### 主要代码

```text
engine/src/render/lighting/OpaqueDirectionalLightPass.ts
engine/src/shaders/{opaque_directional_light,native_surface_lighting,vsm_sampling}.ts
engine/src/render/vsm/{VsmReceiverDemandPass,VsmGeometryRaster}.ts
engine/src/render/temporal/NativeTemporalSeed.ts
engine/src/shaders/{native_temporal_seed,primary_surface_motion,virtual_texture,image_texture_sampling}.ts
engine/src/gpu/{NativeMaterialBindings,TextureResidency}.ts
engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
engine/src/render/program/FrameProgramLowering.ts
```

### 大模块实现

**1. Physical Sun 低率采样域**

- 确定独立 `SunShadowReceiver` 半率生产还是在 Sparse Material Sample 中直接求 Sun 更省；**只允许一个赢家成为生产 Owner**。判据以真实 VSM Query 次数与整帧净时间为准，不为了“合并 Pass”而重引入巨型 Material Kernel。
- 低率 Representative 的 WorldPosition、Geometric Normal、Receiver Plane Bias、VSM Page Version 完整正确；接触阴影、薄墙、动态 Caster/MASK、精细 Half-Penumbra 必须选择 Exact Exceptions，避免黑块/漏光。
- `opaque-directional` 可选紧凑 Shadow 产品，Sun Incident 的 Atmosphere/Cloud 通过同一物理语义查询；使用 `r16float / rg16float / r8unorm + validated storage feature / buffer` 时先真实检查硬件 Format Usage。不能为了 R8 删掉 VSM Debug 或彩色云灭光。完全消除的全率 Sun 产品在 Graph 中退休。

**2. Pixel Facts / Motion 轻量生成**

- 分静态/刚体/形变语义测轻量 `Depth → WorldPosition → Previous clip` 与原赢家 `seed_surface`；需要非均匀缩放和实例历史正确，绝不能简单用 Camera Motion 代替运动物体 Motion。保持全域 Seed/Response/Identity 可用、Material Revision/Instance Generation 不截断。
- 仅把真正成本更低的部分从大 Material Kernel 中拆出；避免重新创建全屏 `Position+Normal` 大 GBuffer 或“两次全屏 Full Geometry Complete”。
- 重建像素写出 FSR3 可以使用的 reactive/confidence/history invalidation；天空/背景/透明 OIT、Camera Cut、强亮度变化和历史版本不符有自己的合法处理。每一个像素必须有唯一 Seed/Identity Writer，不能因 Sparse Rate 忽略。

**3. VT / Material Footprint 真实需求保持**

- 确定 `VT Wanted/Used` 仍正确表达低率材料真实 Sampling 的主/次级 Mip Demand；对 UV 岛、Mask、冷启动或快速运动的 Representative 未覆盖需求增加低成本预测，必要时提高 Feedback 频率。
- 不默认采用 v2.0 中 `8×8 旋转 1/64 反馈` 和“只记录主 Mip”做法；它在低 FPS 下可产生秒级完整扫描延迟。任何反馈降频必须同时证明 Wanted/Used 页集、冷启动和视角归返时间没有明显回退。
- 对软件 Padded BC 64-Load 长尾，只有在 Texture Addressing/Repeat/Mirror/NPOT/压缩块边界语义可证明等价，或明确 Quality Profile 允许误差时，才切入硬件 Sampling 或较低各向异性档。

### 集中测试和退出

`native-temporal-seed`, 当前 GPU Oracle 的 HDR/Seed/Response/Identity 对照、VSM Half/Full Edge Diff、PCF/PCSS、Fog/Cloud Solar、MASK 和 streaming camera return；多 View/Resize/Abort/Retry/Device loss；同机 Bistro/Dungeon 静止+运动整帧对照。  
低率 Sun 如果真实全帧净时间为负且一次修正仍失败，**保留 M1 Sparse Surface，但恢复已正确的 Sun Full-Rate Producer**，将负例固化；不为了停用 Sun 阴影或牺牲明显接触画质强行过门槛。轻量 Facts 也独立决策，单模块内部允许保留其成功部分，但所有生产产品仍有唯一 Owner 和完整版本。

---

## M3 — GI Query + Surfel Integrate + Screen Resolve 大型闭包

**目标**：面向 GI 负载最大的结构性收益：精细 `Exact WorldRay + Material Hit` → 有质量/驻留资格的 `LightingSceneQuery`；同时消减 GI Screen `FindMissing/Resolve` 的全率重复 Geometry 与 Surfel Lookup。仍保留已移植的 Surfel GI 数学、历史与工作预算，不重建全新 ReSTIR。

### 主要代码

```text
engine/src/render/gi/surfel/{SurfelGiRenderer,SurfelGiIntegrator,SurfelGiScreen}.ts
engine/src/shaders/{surfel_integrate,surfel_visibility,surfel_find_missing,surfel_resolve}.ts
engine/src/render/rayquery/{WorldRayScene,WorldRayMaterial}.ts
engine/src/shaders/world_ray_inline.ts
engine/src/gpu/{VirtualGeometryResidency,GpuRenderWorld}.ts
engine/src/render/program/FrameProgramLowering.ts
engine/src/gpu/GeometryQueryCut.ts  # exact semantics preserved; locate actual file
# Candidate new Owner (names conceptual, not present in frozen code)
engine/src/render/lighting-query/{LightingSceneQuery,GiProxyResidency,GiProxyBvh}.ts
engine/src/shaders/{gi_proxy_query,gi_proxy_material}.ts
```

### 大模块实现

**1. GI 专用 Proxy 的离线和运行时 Publication**

- 比较 2 个真实候选：① Geometry Cooker 的拓扑受保护 Cluster Cut / BVH；② 针对薄墙、孔洞、Mask 动态保留 near-exact leaf 的 Hybrid Query；主要指标是 Travel Cost、Near-Ray Accuracy、拓扑漏光、Query Residency、TLAS 更新成本及内存。
- 只允许 GI/Lighting Query 的数据消费此近似 Proxy；原 Exact Geometry Query 独立保留，不能污染拾取/碰撞与离线 Oracle。
- Proxy 采用独立 Generation/Residency/Active Coverage/Instance Transform/Lifetime；`Unknown != Miss`，GPU Ray `Hit/Miss/Unknown` 返回、Budget Overflow、提交中止和 Worker/Streaming 失败必须正确。Mask Albedo/Opacity 与 Emission 可粗略预聚合，但动态纹理和近场树叶需真实质量规则，不承诺任何 2cm 薄墙无条件 0 漏光。
- **量化开销**：Proxy Build/Cook 大小、RAM/VRAM Residency、BLAS/TLAS 节点/实例、实时转换、每 Ray Traversal 与 Hit Material Cost。

**2. 切换 Surfel Integrator 的 Query Backend**

- 改 `SurfelGiIntegrator` 的 WorldRay bindings 与 Shader 查询接口，保留 Guiding/MSME/Radial/多 Bounce，切换为 ProxyHit/ProxyAnyHit 与预聚合材质的合法查询；每次代理化变化都记录与当前 Donor 的数学区别。
- 第一版 Sun Secondary Shadow 由独立 Proxy Any-Hit 保证；**不依赖 VSM Valid Page 快路径**。后续如果真实 WorldPoint 页面覆盖证明完整，才可把 VSM 设为候选加速，不许把它当必做。
- 处理 Unresident Query 和上一已提交 Radiance Cache 的安全退化；未知覆盖不能被读作天空而造成巨大漏光。避免使用当前未提交世界状态跨 FrameGraph 绕过 Fence。

**3. Surfel Screen 低率结构**

- `FindMissing` 仍需真实 Surfel Birth/KeepAlive/Crowding/Allocator 资格，不无脑从全率降 Quarter。可以共享已存在的 Cheap Geometry Guide，只在经过显式验证后改变密度。
- `Resolve` 使用 Half-Rate 选点与已有 64-candidate MSM4 Lookup，输出低率 Diffuse/Confidence；再用 Full Depth/Normal/Identity 作分层双边重建，薄墙/反方向表面/边缘进行有界高率例外。多层场景背面不能拿前面墙的 GI。
- 去掉不需要的全率 `geometry_complete_resolved` 调用，但只有直接消费者**真的完全改接**新 Guide 才删除；不为统一产生毫无消费者的 16B 全屏 Position 产品。
- 若优化 `surfel_touch`，必须处理共享 Hash 冲突与溢出，验证 Global Atomic 节约 vs Workgroup LDS/Barrier，不再次掉进 LDS Cache 负优化。

### 集中测试和退出

Frozen Ray Set/World Ray Hit Truth、Cornell 对照、2cm 薄墙/门窗、动态实例/双面/Mask/镜像/非均匀缩放、多 View、大场景缺页 Unknown、Sponza 自然移动、Surfel History 重置、abort/retry/device loss/销毁；独立报 `closest/any hit/rays/s, cache validity, proxy memory, GI Find/Integrate/Resolve, full frame`。  
**输出两本账**：GI 内部 30.42ms 之类历史数据是之前大成本线索；新 Proxy Query 所得的实时测试以本模块之前同环境为准，不要将 Frozen Hit Replay 1.845ms 误报为新 Proxy 目标。  
若某个 Hybrid Proxy 配置出现严重漏光或成本不可接受，一次定向纠正后按 `Unknown/near-exact` 调整**明确受控**的档位，或冻结 GI Proxy 结果并回退精确 Query；**不因 GI 一项硬要求阻止 M4/M5 继续推进**。但不能留下功能错误的半成品参与主链。

---

## M4 — Unified Lighting、Weather/VSM/Reflection 能量与多频率整合

**目标**：不是强迫所有效果再重写一遍，而是以当前正确的 PBR/Opacity/Weather 基础，消除跨 Sun/IBL/GI/SSSR/Fog 的能量歧义和高成本重复消费，让 M1～M3 真正形成一套统一光照架构。

### 主要代码

```text
engine/src/shaders/{lighting_brdf,native_local_lighting,native_surface_lighting,native_environment_sample}.ts
engine/src/render/environment/{FogView,CloudView,WeatherEndpoints,PhysicalSkyIblResources}.ts
engine/src/render/reflections/{SssrRuntime,SssrAbi}.ts
engine/src/render/vsm/{VsmReceiverDemandPass,VsmGeometryRaster}.ts
engine/src/render/passes/EnvironmentResolvePass.ts
engine/src/render/program/{FrameProgram,FrameProgramLowering}.ts
engine/src/render/pipeline/RendererCore.ts
```

### 大模块实现

**1. 统一真实物理量，而不是发明 Universal Lighting Texture**

- 明确 `Direct Incident Sun/Local`, `Diffuse Irradiance`（含 Surfel `D=E/π` 的实际量纲）, `Directional Radiance`, `Sky IBL`, `AO/Shadow`, `Emission`, `Medium T/L` 的物理定义、颜色空间和 `P_t` 预曝光边界。
- 保留当前 GGX/Smith/Schlick/Lambert/Clearcoat/薄透射 BRDF；核对 Base+Coat/SSSR Baseline 的能量替换，避免 GI、IBL、SSR、AO 多乘/重复加。对 RenderDebugView 和特殊照明模式保持正确数学分支。
- 局部光仍按现有聚簇系统，可扩展重要灯 Shadow Provider，但默认**不**给所有 Local Lights 建一套新 VSM。

**2. Weather / Transparency 与真实 Lighting 接线**

- 将 Fog/Cloud 的真实 Light Transport 保留在 Scene HDR；Lens Bloom / Glare 不插在物理雾里；FogIncident 可使用已发布的 Sun/Cloud/Local Incident。
- 如果 M3 没有提供可靠 Directional Incident Radiance/SH，**本次不做“Surfel Diffuse 直接注雾”**；不因为视觉上好看就混用不正确的物理量。
- `WeatherEndpoints` 试验紧凑产品/半率 Repair/直通 Resolve 时，必须比较实际 Raymarch Steps、Repair Count、Full Texture Read/Write、Pre-exposure FP16 Headroom 和 P95；质量准则覆盖太阳光束、地平线、浓雾、云影与 Translucency/OIT。
- VSM 仅审查已交付 3-Segment 和 32-phase 后剩余的 Fog/透明/多 View 需求复用资格及 worst Dirty/Candidate，**不重构第三次阴影主链**。

**3. SSSR World Miss 后备：接口 + 有资格才落地的 Directional Cache**

- 当前 Screen Miss 使用环境 IBL。只有 M3 的 Query/Hit Lighting 输出能构建真正的 Directional Radiance、并且与独立中/低粗糙度镜面 ROI 有显著质量收益时，才建立 Budgeted World Probe/Octa/SG；缓存要包括 Directional Validity、Distance/Parallax/Historical Rejection、World Version、更新预算与真实 memory cost。
- 不将 Surfel Diffuse Irradiance 直接当 Specular Radiance，不强制执行旧 v2.0 的“4096 probes 每帧512 个、0.4～0.8ms”，也不拿薄方向 6×6 纹素保证镜子准确。
- 若本模块条件不成立：**完成并验证 World Radiance Interface + 现有 IBL Fallback 即可关闭**；将实质探针产品移交有新资格/预算的后续单元，不用拖住整个 B++。

### 集中测试和退出

`PBR`（Direct/Indirect/Coat/Specular/Sun/MicroVis）、Bistro/Dungeon 反射开关能量守恒、阴影页版本/缺页、室内 Outdoor Sky Leak、GI/No GI 对照、Weather Valley 五预设、透明 K=4、Fog 真实光柱 vs Bloom 光晕。GPU Perf 以 Weather Combined `initial/repair/endpoint` 和 Reflection Quality 为重点，避免只数“删除一张 FP32 纹理”。  
如果某个天气压缩方案 FP16 Overflow 或增加了重复修复成本，单独退回原有效产品，**不影响已经交付的 M1～M3**。M4 的必须交付是统一物理边界与正确接线；方向性 World Cache 不是硬性阻塞条件。

---

## M5 — Post / Radiometry / FSR3 最终收敛与 EEngine B++ 全栈终验

**目标**：复用已有自动曝光、Bloom、LUT、FSR3，对终端安全融合和极低成本镜头效果交付明确的新接口；完成一次完整的 **GPU + CPU + Resource + Quality** 最终集成。不要以“后处理特效越多越好”为由推迟 B++ 的生产验收。

### 主要代码

```text
engine/src/render/temporal/{GpuRadiometryPass,ExposureSettings,NativeTemporalSeed}.ts
engine/src/render/passes/BloomPass.ts
engine/src/render/surface/{SurfacePresentPass,DisplayColorGrading}.ts
engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
engine/src/render/program/{FrameProgram,FrameProgramLowering}.ts
engine/src/framegraph/{FrameGraph,CompiledFrameGraphCache}.ts
engine/src/render/pipeline/RendererCore.ts
engine/src/render/RendererConfig.ts
examples/modules/weather/*
```

### 施工方案

**1. 复用现有自动曝光和 LUT，开放完整 Camera Post 控制**

- 提供用户可控 `autoExposure`, `EV compensation`, `percentiles`, `adaptation`, `centerWeight`（若当前无法 runtime 改则补齐合法 API）；按 Frame/Device View 生命周期安全更新，避免在 Prepare 中途切换状态产生无效的两个 Exposure Owner。
- 维持 `PreviousExposure P_t` / `AdaptedExposure E_t` / HDR Rec2020 与 LUT SDR/HDR 色域正确。日夜、云影/太阳遮挡和室内外过渡由真实曝光历史响应；Weather 美术预设可以选择 EV/Headroom 但必须显式开关，不能把改变场景光照和改变相机曝光混成一个乘数。

**2. 删除确认冗余的终端 Bloom Full Composite**

- 保留 Bloom Extract/Downsample/Upsample 与半率 Glow；若所有 Consumers 都允许，删除 `BloomPass::composite_main` + 全率 `bloom-hdr`，直接让 `SurfacePresentPass` 消费 `reconstructed-color` + `half glow`，完成 Base+Glow、Exposure/LUT/ToneMap。
- 检查 `FrameProgram` Debug、透明、Overlay、HDR Display-P3 路径：没有独立 Full Bloom HDR Consumer 时才允许物理退休；关闭 Bloom 时输出必须与原输入的已存在模式一致。
- 渐进加入轻量 `Vignette / Dither / Film Grain` 和**经过自身成本评估的** `Chromatic Aberration`；不把 `DOF / Motion Blur / Lens Flare` 强行融合成大 Shading Megakernel。为它们留出语义输入/输出接口，具体效果作为未来独立开发。

**3. FSR3 与 Sparse Shading 的真正联动**

- 接收 M1/M2 的完整 Depth/Motion/Identity/Reactive/Confidence（不得误认为 FSR3 自然理解稀疏样本），按已实现 Temporal 架构适配有重建像素的 Reject/Reprojection。
- 以 `Native 1.0 Balanced` 作为主验收；Performance 另测固定 0.8、0.77 的内部 Render Scale 与 FSR3 Upscaling，不能再把降低输入像素数当作 NativeScale 性能增长；每档输出完整质量和成本账。
- 对 `shader-f16/Lanczos` 这种改动先核对实际设备 Shader/Feature/编译/性能，不能因理论半精度快就主动重写已正确的 FSR3 核。

**4. Runtime / FrameGraph 收口**

- 扩展现有 `FrameProductFact` 的 Rate/Valid/Version/Exposure/Confidence 语义及必要 Cost Counters，**不重建第二套 FrameGraph**。
- 核对 Generation Binding Cache、Material Routes 更新频率、GC、各 Owner 长寿资源/瞬态池、Browser 首帧/Streaming、构建/提交 CPU。No shader new readback to make frame decisions。
- GPU 峰值/逻辑分配/异步 Retire 统计归零；历史、Abort/Retry/多 View/Device Recovery/Resize 的完整路径能完成。

### 全局最终验收：强制固定口径，不按“漂亮数字”造证据

| 验收场景 | 需要打开的关键功能 | 要求的真实指标 |
|---|---|---|
| Bistro 1080p 静止/短移动/近景 | Sun/VSM、Material/VT、SSSR LowRate、AO Fast、FSR3、Bloom/Exposure | Surface Samples 实数、GPU total P50/P95、Material/SSSR/Sun、CPU 提交、VRAM、画面 ROI |
| Dungeon 多材质/高反射 | 多 Program/Coat、Local Lights、SSSR、AO、FSR3、阴影 | 路由长度、近景 1×1 例外、SSSR Base+Coat、反射细节和 Ghosting |
| Sponza / Cornell | Surfel GI Proxy、GI Screen、VSM、Local/Sky | Ray Count/Query Time、GI Owner、Light Leak/ThinWall、Surfel History、GI 与 AO 功能正确 |
| Weather Valley 多预设 | Cloud+Fog+Sun Shaft+Weather Endpoint+HDR Exposure+Bloom | 各预设同源对照、Initial/Repair/GPU P95、太阳物理能量/相机 Glare 分界 |
| Island Tree / MASK | Alpha Hashed/Mask、VT、Material Rate、FSR3 Reactive | 叶片 Coverage、缺页/Temporal Anti-Ghosting、WorkRate 例外和动态画质 |
| Large VG/Streaming 能力允许时 | 大量实例、Geometry Pages、VT/Query Residency | 实例不漏、Page Fault、转向归返、Peak VRAM 与 CPU、不会为追 FPS 降 SSE |

**验证计划**：M1～M4 已做模块自己的集中验证，不在 M5 把所有小 Oracle 全部重跑一遍；只对跨模块接线和完整全效果场景重跑必要集合。必须保留失败截图/Json/Shader Error 原件，修复有影响的源因后重跑相关项目。  
**数据报告**：整帧 GPU P50/P95，NativeSurface + Sun + SSSR + AO + GI + Weather + FSR3 + Post 的**互斥阶段**成本；CPU prepare/renderSync/submit P50/P95、真实页面/纹理流式工作集、peak logical vs physical accounting、FrameCount/Driver/Browser/GPU。历史“23.081”只能当旧来源参考，不是新同条件 Before 对照；没有完整记录不能宣告 FPS 达标。

---

## B. 模块边界与代码退休判定表

| 旧/现生产内容 | 哪个模块允许退休 | 条件 |
|---|---|---|
| 旧 `NativeExecutionBins` 的仅 full-Rate Work 表达 | M1 | 新紧凑 Work Queue、全部 Material Routes/Debug/极限容量正确，旧产品无引用 |
| 旧 Native Full-Rate SSSR Receiver Buffer | M1 | SSSR Work Prepare、历史、Trace、Composite、Debug 全部切换低率接收点 ABI |
| NativeSurface 中被新 Exact/LowRate Kernel 取代的 Full Pixel Material 计算入口 | M1 | Q0 Reference + Q1 两种配置都通过，无旧生产双链 |
| 旧全率 `opaque-directional` 产品 | M2 | 新 Sun 格式、Receiver Exceptions、Debug、VSM 非法页/动态资格正确 |
| Native 巨型核内重复 Seed Geometry 计算 | M2 | 全率 Motion/Identity/Reactive 真实 Writer、FSR3、各 GI/SSSR History/背景一致 |
| 某些不必要的 VT wanted/used atomic 路径 | M2 | Residency 收敛/重返缺页和冷启动不降级到不可接受 |
| GI 当前精细 WorldRay Query 的默认 Lighting 租约 | M3 | Proxy Publisher/Unknown/Integrate/History 和 Scene Release 完整，Exact Picking 不受影响 |
| GI Screen 全率昂贵 MSM4 Resolve | M3 | Half-Rate Guide/exception/薄墙有效，实际删除全率循环 |
| 旧的 Weather FP32 Endpoint（如适用） | M4 | 新 Producer 和所有 Environment/OIT/Debug 直接 Consumer、HDR 数值域通过 |
| `BloomPass::composite_main`, `bloom-hdr` 全率纹理 | M5 | Present/Exposure/Debug/SDR+HDR 全部直接消费 Glow，跨平台格式正确 |
| 旧 Tests/ABI 断言 | 各相关模块 | 将仍然有效的工程语义迁移新 Owner；不为旧产物恢复双链 |

**注意**：表中“允许退休”不是命令直接删文件。先核对当前其他使用者、测试和出版者是否真实仍存在；实际新 Owner 完整可工作后，在单一 Production Boundary 中切换并立即退休旧引用。不能通过保留过时兼容 Adapter 解决真实 Producer/Consumer 错配。

---

## C. 性能中止/继续阈值和失败分类（防止步骤二重演）

### C.1 正确性 vs 性能分开裁决

**必须立即修复，不可“带病继续”**：内存越界、可见实例消失、Geometry/VSM/VT Query 版本错误、Buffer 超上限、漏写像素、Temporal Identity 误接收、AO/SSSR/Weather 核心消费缺失、严重跨几何颜色泄漏、资源泄漏或 GPU 验证错误。  
**允许做已记录的 Q1 取舍**：细节轻微柔化、阴影边缘略平滑、远景反射细节受限、时间收敛变慢，但必须在 Profile/ROI 中可见、可测、不伤主要场景。  
**不作为强制施工阻塞**：某档帧时没有到 16.67ms、某张纹理理论省几十 MiB 但 GPU 整帧只少 0.1ms；这是架构收益未兑现，需要归因和退场，不得通过反复退化画质直到达到某个固定 FPS。

### C.2 决策预算

| 观察 | 推荐动作 |
|---|---|
| Cost Census 连理想情况都无法覆盖新增调度税 | **不要实施该高税 Queue 变体**，切 Exact Material/Backend 方向或独立 GI 大收益模块 |
| 设计切换后功能/ABI 错误 | 修复完整模块闭包，保留原错误证据；不能把旧实现加回来双跑 |
| 合格覆盖低，导致真正 Material Samples 减少不足 | 调整明确质量资格**一次**；若仍不够则拒绝 Software VRS 当前变体 |
| Sparse Queue/Resolve 本身比省下工作更贵 | 记录 Buffer/Indirect/Occupancy 问题后**一次定向修正**；仍负则终止当前路线 |
| SSSR Receiver 逻辑显存下降但整帧没降 | 记录 Camera/History/Material 真实成本；若无下一阶段潜力不再扩大工程 |
| GI Proxy 中心场景显著漏光、Unknown 失控 | 触发 near-exact/quality-class 逻辑；一次定向验证，仍失败则把该 Proxy 方案判为不合格 |
| 天气 FP16 出现 Inf/天空断层、或 Resolve 冗余修复加重 | 保留旧正确产品，延期该压缩候选，不拖累 GI/Surface 成果 |
| 一台卡收益小而另一台明显大 | 固定不同质量/能力 Profile，独立结论，不推全平台默认 |

**不是“只让每个模块试一次，然后错误不修”**：任何决定交付生产的模块必须通过核心正确性；止损规则只针对性能优化变体、对比技术路线或指标承诺。只要存在有效工作未完成就不能报告模块完成。

---

## D. 编码前后检查清单

### D.1 每大模块编码前

- [ ] 当前本地 `git status`, HEAD 与真实文件改动清单（保护用户未提交修改）。
- [ ] 与本模块相关的 Producer、所有 Consumers、Debug Consumers、Graph Resources、View/World 生命周期路径已识别。
- [ ] 参考算法已查实际仓库 Revision、License、Code/Stage/Local 适配范围；不根据文章名称猜实现。
- [ ] Q0/Q1 改变的**视觉数学语义**逐条列明；安全/Query/Residency 不变化的硬语义逐条列明。
- [ ] `DELETE / ADD / WORST / 0% / 50% / 100% coverage` 的 Cost Card 可成立，新增容量不超过 WebGPU Limits。

### D.2 每大模块结束

- [ ] 唯一的 Production Renderer 和 Owner；过时 Graph Product/Descriptor、旧 Test/历史 ABI 不残留第二套运行时链。
- [ ] 不漏像素/实例/材质、没有 GPU 验证错误、容量和 Overflow 受控。
- [ ] Abort/Retry/Resize/DeviceLoss/多 View/Lease/Fence 回收正确；没跑过的项目明确报告欠项并归属下一大模块。
- [ ] Targeted Compile/Oracle/必要真实 Frame 路径通过；GPU 工作串行，禁止无意义多重同时 Benchmark。
- [ ] 本机同场景同窗口 before/after 真实 GPU Frame、Owner/Shader Work、CPU/VRAM/Q1 ROI 已报告，或说明为何当前硬件无法执行，绝不伪造。
- [ ] 给出是否继续下一模块的结论；**不在同一模块反复建新缓存争取微小毫秒**。

---

## E. 交付物与最后的执行口令

最终至少产生（根据仓库现有文档导航保留单一真实状态来源）：

```text
docs/design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md
  — 本设计的项目内最终权威版；后续重大用户裁决才改主目标

docs/implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md
  — 本执行闭包及 M0~M5 真正交付状态、负结论、质量和性能证据

docs/porting/renderer.md (仅有实际移植时)
  — 紧凑来源映射；固定上游 revision/license；无需为未来未启动模块预建来源表

性能原件（用现有 .local/validation 命名规则）
  — 同机同场景 GPU timestamp、CPU frame stats、VRAM、图片 ROI、source hashes
```

**给 Codex 的最终施工优先级口令**：

> “按当前项目 `AGENTS.md` 和这两份 B++ 文档审查最新源码，先完成 M0 的真实成本/ABI 冻结，然后按模块逐个推进。优先级是**真实着色样本数、WorldRay Query 数、Sun/VSM Receiver 数**的删除量，不是减少 Pass 名称或某结构体字节数。M1 的目标是完整替换 NativeSurface 的全率昂贵 Material 与全率 SSSR Receiver；M2 接通 Low-Rate Sun、Pixel Facts、VT 正确性；M3 换 GI Query + 低率 Screen；M4 统一光能/Weather/Reflection；M5 收敛后处理与终验。可以删除旧链，阶段内不用每 Patch 大测，模块结束必须闭合；若优化变体负收益，最多一次证据化修正后停止该变体并继续其他独立大模块，不得在步骤二式的循环里消耗工作量。无证据的 FPS/毫秒承诺不做。”

**最终成功标准**：完整场景真实正确、重要视觉 ROI 高质量、真实昂贵样本和查询次数大幅减少、GPU/CPU/P95/内存/Streaming 在目标设备有闭环证据；新老实现无双链，能继续扩展未来局部光、GI Radiance、景深、Motion Blur、Lens Flare，而不需要再次推翻 GPU-Driven 主链。

<a id="m0-results"></a>

## M0 实施结果与资格裁决（2026-11-16）

**源码/场景冻结、成本清点、初版 ABI 与本机诊断已交付；高税 Sparse Queue 未获性能资格。M1～M5 未启动。** 不把未来 Kernel 未实现写成收益通过，不继续开展 M0 缓存/微架构研究。

### 冻结与设计审评

HEAD 为 `ceb180152bdc6383c0134577dc64fd27e26266a4`，与蓝图相同。原 dirty inventory 只有这两份 untracked 设计/执行 Markdown，生产源码原本干净。冻结原件 `.local/validation/bpp-m0-freeze-2026-11-16/freeze.json` 记录原始/最终 dirty、相关文件 hash、六个 release 内容/hash。实际变更只有文档、冷诊断指标/宿主及显式诊断容量；**未修改 Production Hot Shader、未切 ownership、未退休生产代码**。

当前已有8×8 route-tile mask+indirect、low-rate SSSR Trace、融合Seed；未实现Sparse Material、low Receiver或Proxy GI。完整 Producer→Product→Consumers、shape/usage/唯一写域、物理单位、Work header/sample/Quad map、强身份、版本和生命周期见 [Product / Work ABI](../contracts/bpp-product-work-abi.md)。后半页为施工合同，不是已运行新ABI。

保持原方向，修正四个实质问题：①代表只写half时，Resolve必须覆盖整个low Quad（包括代表点），原“另外3个”会漏HDR；②`sssr_composite::main/reconstruct`逐full pixel读response/baseline，必须与SurfaceResolve同样本/权重一起迁移；③Exact Receiver全率最坏容量与映射单独计费，47.46MiB不是peak保证；④M1仍需全率Seed，不能提前认领M2删除。另修正frontmatter、相互链接与交付路径，保持唯一设计/执行文件。

### 复用与来源

| 固定来源与许可 | 真实映射 / M0边界 |
| --- | --- |
| WickedEngine `df44c3db4c4927492bc9c791eac715d98d7ed091`，MIT；`visibility_resolveCS.hlsl/main`, `visibility_shadeCS.hlsl/main`, `surfaceHF.hlsli::{preload_internal,load_internal,load}` | 继承[来源账本](../porting/renderer.md) Reference/Local→现Tiles/Bins/Surface setup；不复制新VRS内核、不恢复retired hash/cache、不扩大adoption |
| AMD SDK1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，MIT+Playdead ClipAABB MIT；`ffx_sssr_classify_tiles.h`, `ffx_sssr_intersect.h`及既有FSR3 kernels | `render/assets/sssr/source.json`→SSSR work/trace/temporal/finish、现FSR3；保fixed-rate/profile；本轮核对索引和消费，没有引入variance/copy算法 |
| WebGIYA `0cd7f96859adc34e181f34a5d804e53fa94799cb`，MIT；`surfelIntegratePass.ts`, `surfelGIResolvePass.ts`, `surfelFindMissingPass.ts` | `render/assets/surfel-gi/source.json`→现Pool/Grid/Integrate/Screen，保Guiding/MSME/MSM4/出生退休；M3另研究query donor，M0没有Proxy移植 |
| Local integration | `bpp-census.mjs`观察现full-rate产品；复用GpuMetricReadback三槽issued ticket、当前command与resource accounting；不是Hable/NRD/UE的VRS内核移植 |

### 固定输入与设备

有效采集原件 `.local/validation/bpp-m0-2026-11-16-final/`：source-fingerprint、hardware、baseline-conditions、camera-pose、静止/移动capture和workload、截图、release/post-release、analysis与nvidia-smi。Windows / **GTX1650Ti 4096MiB / driver581.42 / Chrome156.0.8078.82**，headless独立browser context。例子内陈旧RTX2060 baseline字符串不作硬件依据。

完整Bistro源2,829,226 triangles / 1296 meshes / 132 materials / 405 images，GLB SHA256 `fd2e08c41da4d89bba1b04f4bd8df4824c6937bbe53a17edd4e278f7e3b5f641`。1920×1080 DPR1 scale1，SSE4原值；tavern `[9,2.020384117508198,17]`→`[5,2.020384117508198,3]`、FOV45；settle≥120 successful frames。移动按`audit-host::makeTrajectory("pan")`成功提交步进96步，其后停驻，不代表持续高速运动。VSM stable-PCF/dirtyBudget1287、AO Fast、FSR3+jitter开、SSSR low-rate **Base-only**、physical sky/aerial开、autoExposure关/fixed5、GI/Weather/Bloom关；不称全效果。

| Fixture | release.json SHA256 | 固定输入及验证归属 |
| --- | --- | --- |
| Bistro | `c01c76b3a7343e0449a713d639ee333b1181629232d74c75d09f57cbaf7fc4da` | 当前静止/pan实采；M1同姿态对比 |
| Dungeon | `cade06f66cb3b7adc306355fbeb7871ee6a4ccab864d55eb567c9200291d8726` | 原完整多材质/镜面fixture，M1实际高光/Coat，本轮未运行 |
| Sponza | `9258195bb2df926da24029460bd82459975499671ba57b26f0d050b3856cba33` | 原GI scene oracle，M3 query/预算，本轮未运行 |
| Cornell | `a0e7233f41494942357f7c3245a5cac324435d70932b7c0cc70cb066c1445343` | 原surfel renderer oracle；thin-wall-2cm用现parity oracle，M3 |
| Weather | `1c9f5a52764d1a1027d36c5e840b50cded93efed066cebf17933453b9c71b99b` | presets.ts的golden/shafts/fog分别冻结相机、风、时间，M4独立配对；本轮未运行 |
| Island Tree/VT | `498248cbe537ef15c9fdf57c440122ec4345ca88362f61c326fcbb2022abb719` | 原hashed fixture，cold→warm→转向→归返，M1/M2；本轮未运行，Zorah未启动 |

未找到专用DoorWindow query truth fixture；thin-wall-2cm不能证明孔洞通透，**M3须补最小aperture/动态门窗真值才可给Proxy资格**。冻结manifest不冒称场景已跑或所有blob重校验；内容摘要继续由现loader验证。Reference/Balanced/Performance固定命名与scale1/1/(.8,.77)写入freeze；新后端尚未实现，当前baseline不能叫B++ Reference已运行。

本机negotiated：storageTextures8、storageBuffers16、sampledTextures19、bindGroups4、workgroupStorage16384B、invocations256、workgroupX/Y256、dispatchAxis65535、texture2D8192、layers256、maxBuffer2147483648B、storageBinding2147483644B、alignment256。已启core/tier1/BC/indirect-first-instance/timestamp/primitive-index/subgroups等，未启float32-filterable或shader-f16。R8 storage要tier1；RGBA32F load显式unfilterable-float。本机8 outputs不提高通用最低能力，5-output设计必须preflight或合法拆分。多View逐View active+pending+retired计费，不保证固定View数/4GB可用场景。

### 实测与计数

每行120 GPU帧，scope先按**同帧所有occurrence求和**再算P50/P95；GPU total为command span，不与owner再相加。timestamp本机量化约.065536ms。历史mean23.081ms保留追溯，不能与新数据算加速率。

| 输入 | GPU command mean/P50/P95 ms | Surface193 P50/P95 | Sun299 P50/P95 | Bins186 P50/P95 | CPU renderSync P50/P95；submit P50/P95 |
| --- | --- | --- | --- | --- | --- |
| 静止 | 22.680/22.741/23.396 | 7.143/7.537 | 2.097/2.359 | .393/.590 | 7.195/11.180；.045/.070 |
| pan | 25.163/23.921/26.280 | 7.012/7.668 | 2.097/2.359 | 1.245/1.442 | 9.865/16.695；.045/.070 |

这是精确后端baseline，没有after优化结果。CPU为已提交调用窗口125/126样本，GPU为120，未提交尝试仍保留原件。

冷诊断：Surface后读真实Visibility/Identity/Seed/Response/HDR/Receiver，5 storage buffers、6 sampled textures、8×8 WG、shared768B，每quad有界原子；无全屏统计Texture、无独立encoder/submit、无同帧CPU控制。634words=2536B stats、3槽readback约7.43KiB、每materialSlot4B flags；只显式诊断开。kernel约5.4ms，**不能成为常规hot path，也不是M1分类税**，正常性能采集不包含此kernel。

| 4帧census均值 | 静止 | pan起步段 |
| --- | ---: | ---: |
| visiblePixels/当前Exact Material样本 | 2,060,134.75 | 2,060,674 |
| 当前Low Material样本 | 0 | 0 |
| validQuads / partialQuads | 514,868.75 / 327 | 515,030.25 / 274 |
| Identity/Primitive拒绝 | 165,179.75 | 163,509 |
| MASK拒绝 | 27,046.25 | 26,392.25 |
| dynamic已知输入拒绝 | 0 | 0 |
| Motion/validity/depth拒绝 | 511.25 | 244,517.25 |
| Normal/GGXα/Coat拒绝 | 36,687.75 | 9,199.5 |
| Radiance对比拒绝 | 88,316.5 | 22,148.75 |
| 最终候选Quads | 197,127.25 | 49,263.5 |
| 候选覆盖 / 潜在样本减少 | 38.2746% / 28.7060% | 9.5626% / 7.1719% |
| SAME Primitive几何筛后覆盖 | 67.8963% | 68.2342% |

first-rejection互斥，identity→mask→dynamic→motion/depth→missingReceiver→normal/roughness→radiance→candidate；sum=validQuads、128Route候选sum=candidate、validPixels=独立visibility reducer、invalidPixels=0全部逐帧验证。本机25 routes、queue9,720,800B+scratch116B；最大route1约1,795,133pixels/154,217candidateQuads，纹理query2；route15约181,276.5pixels/33,245quads、query1。query次数/源码行不是GPU指令、loads或GPU时间权重；**cost-weighted GPU覆盖仍未取得**，完整byRoute原件保留。

诊断阈值固定为GGXα≥.25、Δα≤.05、normalDot≥.98、motion≤1px、relativeDepth≤1%、relativeLuma≤10%。这是当前精确画面启发观察，不是M1在材质之前免费可得的资格证明，不覆盖未见高频/动态纹理；SAME Primitive计数仅该保守profile的几何筛上界，不是所有未来跨triangle VRS数学上界。

VT wanted/used/missing：静止1820/1820/0，pan起步1721/1672/41，均为异步owner页集。receiverUnknown=0不能当VT Unknown=0。SSSR当前workPixels518400，full Receiver49,766,400B（47.46MiB，**单Base**），active125,925,764B；该视角Base trace rays=0，不能认领trace收益或声称高反射/Coat通过，M1须Dungeon验证。VSM dirtyPages四帧均0；Sun eligibility没有pre-shading证明。GI关闭，WorldRay/status未测，现Surfel诊断giRays/probes/sunRays/hits/misses/fault/failedCohorts可复用，failedCohorts不冒称精确Unknown数；M2/M3分别负责Sun资格和实际Query Unknown状态诊断。

### DELETE / ADD / WORST与停止门

`P=2,073,600, Q=518,400`，coverage为合格像素比例；`DELETE=.75*f*T_reducible`，`ADD=分类增量+compact/finalize/indirect增量+Resolve+额外Facts+Receiver映射/异常`，`net=DELETE-ADD`，break-even为ADD<DELETE。不把Sun/M2、GI/M3、Bloom/M5计入M1。

| coverage | Exact+low样本 / 总数 | DELETE乐观整核上界（scope193 P50×.75f） | ADD / WORST |
| --- | --- | --- | --- |
| 0% | 2,073,600+0 / 2,073,600 | 0ms | 完全无稀疏收益；Exact配置必须移除无效分类/压缩/Resolve税 |
| 50% | 1,036,800+259,200 / 1,296,000 | ≤2.679ms | ADD尚未实测，需扣必需full Seed/共享恢复，保完整异常/背景 |
| 100% | 0+518,400 / 518,400 | ≤5.358ms | 整核并非全部可删；不能称多毫秒净收益或占用率提升 |

结构ADD候选：sample queue4P=7.91MiB、map4Q=1.98MiB、low color8Q=3.96MiB、Route headers另计；DELETE旧queue本机9.27MiB（不准两套都常驻）。Classify至少读full Visibility8P+Depth4P，加recipe/history随机访问；work队列顺序写/读、Exact scatter、low color8B/quad写+Resolve读、最后完整HDR写8P。所有这些与全率Seed52P分配/36P当前写仍计费。旧Classify若融合VSM需求，只能删除其材质分类部分，不可将VSM需求重复认领。ALU/samples保留CXY/normal/BRDF/IBL正确性，仅对合格3/4材质样本删除，重建/额外facts为ADD；Classify分配原子/组内归约与barrier、prefix/finalize全局边界、每Route两类indirect（最多2R，非material instances）及一次Resolve均非免费。工作集worst=100%Exact，完整sample容量、映射、背景、不溢出，不能截断身份。

Receiver dual-lobe无异常理想主体63.28→15.82MiB差47.46MiB；本机单Base理想47.46→11.87MiB差35.60MiB。若half主体+full Exact异常分别常驻，dual最坏79.10MiB（尚未计映射）**比旧更大**；须统一有界池/全率admission及无消费者不分配，具体物理组织归M1。Seed/full facts与Receiver exception不能借“未来M2”漏工作。资源逻辑字节不代表DRAM带宽或driver peak。

实际候选若假设每Route同成本，scope193整核删除上界静止约2.051ms、移动约.503ms，**还未扣Seed和所有ADD**，实际只会更受约束。GPU成本权重未知，纹理重Program可能改变加权结论，不能用本表断言任何Sparse均不可能；也不能据此放行高税队列。

**裁决：M0关闭在源码/成本/合同交付边界；高税Sparse资格未取得，不自动启动M1，不持续调阈值。** 若下一轮授权M1，先以同一新后端Exact Material+完整SSSR消费/Seed闭包为稳定边界；仅在M1实际producer/consumer与相对成本证据足够时启用2×2。Balanced仍为目标方向，不提前设成已批准默认。没有未来kernel测量，ADD/net均为null，明确不报净收益。独立M3启动仍需用户授权；本轮不跨模块。

### 生命周期、失败与验证

有效capture静止/移动各120帧完整timestamp、workload各4帧，所有counter partition/route/visibility不变量通过、无browser/GPU错误、sourceChanged=[]。scene release后accounting **total/live/retired=0，created=destroyed=12161**，geometry total=0、textureOwnerZero=true；本次逻辑accounting peak1,026,776,681B（约979.21MiB），不是驱动物理VRAM或全效果上界。prepare/capture/issued ticket/fence/dispose已实际运行；新增生产history/abort/device-loss/多View未实施，故不虚报这些通过；新后端所需生命周期验证分别留M1～M3，不重跑未变现生产全套。

失败原件目录全部保留：`bpp-m0-2026-11-16`首轮WGSL保留字编译错误；`retry1`冷指标容量512不足；`retry2`无效command/零计数（RGBA32F auto-layout错误，后改显式unfilterable-float）；`retry3`～`retry7`counter不变量失败。定位到旧audit以已退休`depthCopy`重置SSSR lobe，跨帧copy覆盖后续Tile统计。改实际每帧`workPrepare`重置，并加lobe范围拒绝；最终有效集无此覆盖。诊断scope/uncaptured/finish/submit聚合保留，不能把全零计数当合法覆盖。此前失败不追认为通过。

编译/验证命令：`npm --prefix engine run typecheck`、`build:test`、`build`；`npm --prefix validation run typecheck`；`node --check`新增工具；实际命令退出状态以本轮最终检查记录为准。未跑宽泛Node全套/完整Renderer质量矩阵/跨GPU；没有修改production算法，M0不重复验证已有算法数值或启动Zorah。

重放入口：

```powershell
node validation/tools/freeze-bpp-m0.mjs
node validation/tools/run-bistro-audit.mjs --mode m0 --pose .local/validation/sssr-routing-after/front/camera-pose.json --out .local/validation/bpp-m0-2026-11-16-final --headless
node validation/tools/analyze-bpp-m0.mjs .local/validation/bpp-m0-2026-11-16-final
```

使用新的out目录保留原件；pose数值已在本节和freeze固化，可在其他checkout恢复为本机artifact，不依赖历史目录作为设计authority。最终补充格式化与lobe防错修改后重新验证受影响冷census，证据另记，不能将不同snapshot拼接成before/after。

最终检查补充：`final-verify` 使用格式化后+SSSR lobe边界拒绝的源码，静止/移动冷census各4帧通过，候选覆盖38.3222%/9.5670%；移动120帧GPU P50/P95=23.855/26.280ms。两套artifact各自保留身份，不合并样本；最终verify sourceChanged=[]、errors=[]、resource total=0。截图核对为既定tavern-front完整画面，没有新后端画质对照声明。

`engine typecheck`、`validation typecheck`通过；新鲜`build:test`通过。发布`build`首轮因系统TEMP中的esbuild删除Access denied失败（environment）；改仅本命令TEMP/TMP到`.local/bpp-build-temp`后bundle通过，随后暴露基线已有TS4053：Renderer公开evidence返回未导出的`CompilationRecord`。仅将该interface标为export（无运行时改变、无公开root新增出口），最终完整`build`通过，日志`.local/validation/bpp-m0-build-final.log`。没有为M0修复无关算法或扩全套测试。最终类型导出修改后重新生成新鲜测试构建，GPU结果不需因擦除型声明再次重跑。

### M0 对照复查（2026-11-16，连续授权后）

逐项复核①源码与消费冻结、②诊断、③输入、④ABI/Limits及关闭标准：源码/本机baseline/产品消费/固定release与limits已具备；冷诊断提供候选而非可执行eligibility，currentExact来自当前full-rate可见域、不是未来compact dispatch计数。Program GPU成本权重、VT逐quad Unknown、Sun独立资格和GI状态没有取得，**这些项目未完成**。原因并非编译或执行安全故障，而是需要后续实际producer/consumer或独立效果profile；在不放行Sparse收益声明的前提下不阻塞M1 Exact后台与Recipe施工，分别归M1/M2/M3，不反复重跑当前Bistro研究。按本次用户授权，允许这样有明确归属的非阻塞欠项进入下阶段；不是把原要求改写成通过。

修补分析器：验证upper-byRoute总和、binPixels总和、拒绝空capture；对既有`final-verify`原件重放通过。Work合同补充sample总数≤P的前提与GPU未知可见数下预分配并不减少显存的事实。核对无生产双链、无热Shader修改、无额外submit；M0采用**受限关闭（非阻塞诊断欠项明确保留）**，提交后启动M1。文中“未自动启动/需授权”是原轮结果，本轮用户已连续授权下一步骤和分阶段提交，不再据此等待确认。

<a id="m1-start"></a>

## M1 启动记录：Recipe 与 Exact 材质单元（2026-11-16）

**M1 已启动，整体尚未完成。** 用户连续授权后以M0提交`cbe69155`为基线；不把下述局部单元提交称为M1关闭，也不自动进入M2。M0停止门仍有效：没有足够收益依据的高税Sparse队列不进入默认hot path。剩余完整范围是Exact/Low工作组织、Receiver选点/映射/Finish全部消费、完整Seed写域与质量/成本资格。

### 固定来源与施工判断

实际重新读取WickedEngine MIT `df44c3db4c4927492bc9c791eac715d98d7ed091`：`visibility_resolveCS.hlsl` SHA256 `7e2e9f67d5778b711f1a1314f982cb12e76003df7da3f57f9a7a640a51e49a1c`、`visibility_shadeCS.hlsl` `d0756810d31c8855d0d71d88ee61a38b12b891237f787effb33e197911e6dc42`、`visibility_surfaceCS.hlsl` `a59de781417d88d2e000b9c9eb6dd959c8eacc2420562eafc29da44478c83d1e`、LICENSE。映射仍为Reference→本地Bins/geometry needs与分层消费者；该revision仍逐tile全率shade且依赖Wave/bindless，不是可直接依赖的WebGPU Software VRS内核，不将其全率surface提取照搬成额外GBuffer。

重读AMD MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/sssr/ffx_sssr_classify_tiles.h`，SHA256 `f49754876ec010c391a49d0c3965d48cc34e0546134fced3052faf459a4b2f20`；完整mirror/base-ray/variance/copy/environment/tile分支核对后，保持既有EEngine fixed-rate trace/temporal/spatial profile，不以Receiver重构暗换AMD variance/copy算法。原件`.local/research/bpp-m1/`；没有新增第三方production代码。

### 本单元实际实现

- `NativeMaterialRecipe` 从编译后DCE IR提取geometryNeeds/gradientNeeds、纹理/Product、normal/coat/alpha、动态/view/nonlocal与UniformMaterial事实；gradient闭包沿用原CXY坐标祖先，不运行VM。
- `NativeMaterialProgram.recipe`随bound program传播；Recipe版本/事实加入Program key，防止同源码但不同静态证明复用。数值参数编辑仍不改变相同事实下的Program key。
- 现32B材质目录最后两个u32由reserved改为Recipe：word6为geometry/gradient各16bit，word7为编译与实际publication flags（含VT/MASK/Hashed/Unlit）；无需新增GPU binding或buffer。source/valueRevision与原子发布/retire保持原owner。该语义由CPU/WGSL同一directory布局同步消费，无旧owner桥。
- Exact NativeSurface仅当normalTS/coatNormalTS或显式geometry输入需要时恢复tangent；无normal输出或严格证明(0,0,z>0)的固定中性法线使用几何法线并保留原normal归一化/validity。任意采样/动态/可编辑非固定方向保留完整basis；不是降低法线质量。常量Unlit空属性结构有合法占位，禁止生成空WGSL struct。

Cost Card：目录新增0B，热GPU额外纹理sample/atomics/barriers/dispatch=0；编译冷CPU增加一次IR依赖遍历及Recipe key字段，publication多写既有8B槽；合格Exact程序删除3顶点tangent拉取/变换/插值与basis运算，normal-map程序保持原工作。没有测量整帧净收益，不称寄存器数下降。没有新history、submit、readback或资源lifetime。多View仍按原publication/Surface生命周期。

### 验证及未完成

已运行Recipe/publication定向测试，覆盖uniform/sampled/dynamic、gradient闭包、tangent保留/剥离、强静态证明的Program key、参数编辑、候选abort/编译失败/lease/fence/device-loss。真实`native-surface-frontend-production`在本轮Recipe/中性normal实现下通过，HDR/Seed/Response/Identity与独立冻结shader逐字节一致，PCF/PCSS、实际主链移动/abort-retry/nearclip/NPOT通过；原件`.local/validation/bpp-m1-recipe-neutral-normal-gpu.json`。后续只改Recipe key/Unlit flag后须重跑受影响定向检查，记录最终结果。

M1整体**未完成**：尚未实现compact Exact/Low调度、全域独立Seed迁移、低率Receiver与异常池、SSSR全部消费者切换、Reference/Balanced画面对照、真实样本减量和净成本。不能把这些视为只欠M5集成，也不因本单元局部GPU通过就标M1通过。下一步继续同一M1，先核定Reference精确合成与Receiver最坏域；不扩大为M2/Sun或M3/GI施工。

本单元最终收口：新鲜`build:test`、13项Recipe/publication定向测试通过；Program key与Unlit flag最终修改后`native-surface-frontend-production`再跑通过（`.local/validation/bpp-m1-recipe-final-gpu.json`，无GPU/browser错误），完整`engine build`通过（`.local/validation/bpp-m1-recipe-build-final.log`）。首轮新增Node fixture缺GPUShaderStage、UV缺coordinateDomain为fixture错误，已修正原因后重跑；不是放宽算法断言。以一个连贯局部单元单独提交，M1整体仍开放。


### M1 全像素 Seed 生产单元（2026-11-16，整体仍开放）

以`0d9ee910`为输入继续施工。`native_surface_seed`成为唯一全像素Seed/Response/Identity生产者，由NativeSurface编码，沿用原winner recovery、homogeneous position、primary_surface_motion与identity hash数学；Recipe提供MASK/Hashed coverage事实，不执行Material Evaluate或纹理采样。背景、未分配、非法generation/geometry、无效插值均写完整合法值。旧material Shader内Seed调用、Bins背景写绑定与Tiles空场景Seed入口退休；Temporal仍拥有52P+272B分配、提交角色和history生命周期，不新增history或全率GBuffer。

FrameGraph用独立executionWork依赖保持Bins/VSM fused classifier先于Surface，Seed不再充当隐式队列依赖。Surface预编译独立Seed管线，绑定随同原extent/相机/geometry/publication身份复用及fence退休；不增加submit、CPU readback或每材质命令。每View完整域8×8 dispatch，NPOT界外拒绝；创建shader/resource前核定3 storage textures及8 storage buffers。scope191单列全率Seed，scope193仅材质工作，不再可直接与M0的含Seed旧scope193比较。

**Cost Card**：新增持久/瞬态产品0B，所有Temporal写仍为36P B/frame；额外1 dispatch、全率Visibility读取8P，position-only triangle恢复/插值/实例与publication随机读取是明确ADD（原材质同像素仍需恢复，当前存在重复几何成本）。删除材质内部Seed计算/3输出绑定及Bins背景stores/3输出绑定，不称净提速。当前不做刚体/静态简化，不把这笔ADD算作M2已删除；实际GPU P50/P95留M1工作/Receiver闭包配对，不能凭oracle运行时间声明性能。

验证：新鲜build:test、Recipe/Bins定向10项通过；真实`native-surface-frontend-production`通过，PCF/PCSS和相机移动下HDR/Seed/Response/Identity逐字节一致，真实生产abort/retry、nearclip、NPOT通过。原件`.local/validation/bpp-m1-seed-production-retry2.json`。冻结Shader原对照使用production宿主不再适用，因此将pre-migration host固定于`0d9ee910`的test-only reference，并独立初始化背景Seed；数值断言未更改，生产无旧ABI桥。第一次执行工作使用未写入transient token导致FG失败、随后漏预编译与对照宿主ABI失败原件保留；不追认为通过。

**逐项复查**：本单元已闭合M1第3项的全率Seed前置；Recipe已完成。Exact/Low compact工作、LowRateColor/Resolve、低率Receiver/异常池及全部SSSR消费、三档质量/真实样本/场景与整帧净成本仍未完成，M1不关闭、不进入M2。此提交仅为可验证局部单元，不把难项改成可随意跳过的集成欠项。


本单元最终检查：新鲜build:test、完整engine build通过（`.local/validation/bpp-m1-seed-build-final.log`）；`native-execution-bins`真实GPU通过7组tail/multi-route/empty/malformed/stale-generation/2D-indirect与replay（`.local/validation/bpp-m1-seed-bins-final.json`）。一次仅注释修改后的旧build被harness拒绝为stale，保留原件，重建后通过；无算法断言放宽。末尾capability preflight和scope命名调整不改变GPU数学，生产数值证据沿用上述retry2。


### M1 紧凑工作首个合法域（2026-11-16，局部单元）

同一native后端新增不可变`materialQuality: Reference/Balanced/Performance`；默认Reference，后两档当前仅开放严格Uniform Unlit、无geometry/gradient/texture/dynamic/view/nonlocal/coverage依赖的路由，必须四点最终VisibilityKey完全一致、generation/route合法且quad完整在界内。反射开启、bootstrap、diagnostic/cost slice仍Exact；这是**首个数学可证明域，不是完整Balanced PBR资格**，不会冒称完成设计的纹理/PBR降率。

Bins原allocation内保留Exact 12B tile mask，增加low 8B tile+16bit quad mask和32B indirect header；四个low tile压成一个64-lane组（每tile16代表点），每route两类实际indirect。Exact掩码剥离全部4个low-owned pixels，边界/异构/不合格继续Exact。Low材质在真实左上代表点恢复winner与足迹，写半率LowRateColor；独立Resolve根据当帧low work覆盖全部4点，包括代表点，不读HDR。无效winner通过LowRateColor.a=0保持初始化HDR，不读取上帧残留。Seed仍由已交付全像素唯一writer负责。VSM fused仍先完整每像素需求，再做材质分类，不降VSM工作。

Cost/容量：Reference无lowColor/额外header/low队列/dispatch；classify settings由48→64B、shared增加256B与统一low开关判断是当前明确税，不称Reference零税或默认优化。启用low时queue=`R*(64+20*T)`（Exact full-tile capacity与low全tile capacity均有界）、scratch=`4*(4+2R)`、known目录16R，lowColor=`8*ceil(W/2)*ceil(H/2)`；额外clear及2类route命令、Resolve读8B/quad和4×8B HDR写，low每tile最多一次route atomic，额外quad比较/barrier/代表mask循环。最坏100%Exact仍保完整工作，无截断；预先按device buffer/shared/dispatch上界拒绝。低域覆盖不等于省reserved memory，不称该队列已获得性能资格。

实际GPU：组件10组通过，19×13全合格NPOT为54low+31Exact=85次求值，原247次；异构quad与stale全部正确Exact/拒绝，replay每像素唯一writer，4tile/group实际dispatch验证。真实Renderer Balanced为9514 visible→7630Exact+471low=8101 samples、low11 groups，完整三种材质仍渲染。PCF/PCSS和移动与冻结Q0的HDR/Seed/Response/Identity逐字节相等；abort/retry、nearclip、resize193×129通过。证据`.local/validation/bpp-m1-low-{bins-final,production-final2}.json`。22项Recipe/Bins/publication检查、新鲜build:test和完整build通过，build日志`bpp-m1-low-build-final.log`。首轮GPU fixture误用auto-layout的BGL、缺alpha fixture及新增scope301重复失败原件保留，均修正具体原因，未改算法容差。

对照M1：工作组织/LowColor/Resolve已在一个窄合法域连通，尚需昂贵PBR/纹理资格、Receiver选点/异常池/全消费者与反射质量、全场景成本。因此仍不关闭M1，也不启动M2；本次局部闭合提交后继续Receiver，不能将这些难项静默跳过。


### M1 Receiver索引消费单元（2026-11-16，整体仍开放）

旧full-pixel planar receiver ABI退休为`SSSR_RECEIVER_ABI_VERSION=2`：buffer前P个u32是full pixel→sample+1映射（0无效），后P条interleaved packed half sample统一容纳Exact/共享代表，sample保持原Base/Coat normal/alpha、response、combined baseline/flags精度和色彩单位。Exact使用本pixel对应池slot，当前合格Uniform Unlit的low writer只写一份payload并映射其4点；没有第二套old/new production receiver。`sssrReceiverBytes`为容量唯一计算入口，FrameProgramLowering、Surface绑定/clear、Runtime capacity/borrowed accounting、Debug绑定全部一致。Finish、WorkPrepare、Intersect origin/hit guide、common与Debug统一通过索引accessor读取，shader算法/trace rate/支持选择/历史/粗糙度路由不变。guide/flags窄读取避免强制加载response/baseline。

HDR仍为实际材质Sample/Resolve的结果，Finish读取同一sample的response/baseline，低率Unlit没有反射response但保留hit几何guide；后续PBR例外不得把别点baseline错配到Exact HDR。Producer仍单writer、全buffer每帧清零；零映射失效，不读取stale payload。统一池reserved full capacity，**目前并未先选择低率PBR receiver或减少其材质工作**，这项必要后续仍属M1，不能以本次layout切换冒称完成。

Cost Card：新增映射4P B/frame清/写和consumer随机读；payload24/32B precision不变，low共享点payload写减少但reserved未减少。Base/dual 1080p由24P/32P→28P/36P，分别58,060,800/74,649,600B；满Exact最坏增加7.91MiB。无duplicate half+full池、无额外binding、dispatch、submit或current-frame readback；按新总量preflight，4K dual需要更大的storageBinding（旧256MiB已不够，新512MiB fixture明确验证而非截断）。收益和最终分配收敛未取得，不称实现了47.46MiB节省。

验证：25项SSSR/FrameProgram定向检查通过，新鲜build:test通过。真实`sssr-algorithm`独立CPU能量/identity/曝光/NPOT/abort/rate-switch通过，并新增异构sample反序排列＋映射不一一对应时相同随机phase下HDR逐值一致；`.local/validation/bpp-m1-receiver-algorithm-complete.json`。`sssr-phase12-production`用Balanced真实shared mapping，保留精确PBR exceptions、Base/Coat粗糙度退出重入、energy/abort/lobe扩展/resize全部通过（`bpp-m1-receiver-low-production-complete.json`）。真实`native-phase12`8组rate×lobe×empty的independent representative/support/队列/guide通过（`bpp-m1-receiver-work-prepare-final.json`）。完整`sssr-production`通过Debug normal/roughness/lobe、运动、1080p、device recovery、physical与GI/VSM/AO/SSSR/FSR3组合（`bpp-m1-receiver-full-production-final9.json`）；其后仅窄guide accessor等值整理由最终algorithm+short生产覆盖，未重复整套。

失败原件保留：capacity fixture原256MiB确实不足新4K最坏池；新增alias检查先错误跨fixture干扰history、随后未固定随机phase，两者修正输入后保留原exact断言。完整production宿主暴露多项退休fixture：unlit仍带Coat且未等结构publication；productHeap旧字段、四storage输出/15buffer/19pass旧shape、衍生场景没声明authored source、RGBA32F错误绑定filterable irradiance。已逐项迁到真实当前owner/合法同profile输入，保留能量/生命周期/组合断言，不改production算法或误差。旧native-phase12用R32F冒充depth binding，fixture仅替换texture声明/load.x，生产真实depth路径由algorithm/full Renderer覆盖。

**对照文档仍未完成**：昂贵PBR/纹理合法降率、先选低率PBR receiver与有界精确例外、全场景质量和整帧净成本仍需施工。M1不关闭，不能将其归为M5欠项；这次提交仅关闭索引/全部直接消费者的稳定ABI单元。

本Receiver单元最终完整engine build通过，日志`.local/validation/bpp-m1-receiver-build-final.log`；当前变更未开展P50/P95配对，不用单个1080p冷帧CPU+queue等待报告代替GPU性能。


<a id="m1-exit"></a>
### M1 真实场景审查与受限退出（2026-11-16）

**DECISION：保留同一后端Exact生产配置，停止扩大当前Sparse Queue变体；M1按退出机制受限退出，非完整Software VRS/低率PBR Receiver交付。** 用户再次连续授权后逐项复查，不能因多次局部GPU通过长期将模块挂起。M0已未取得高税Sparse资格，当前窄Unlit即使数学正确也没有证明昂贵材质收益。明确未实现的PBR/纹理资格与Receiver预选不能标绿；本条记录退出而非伪称完成。M2为独立消费者模块，本轮继续启动；不将M1未实现项目混称M5集成欠项。

SOURCE/BASELINE：以`4321c171`及本轮dirty inventory（audit host/runner与显式示例materialQuality）固定Bistro原pose/profile：1920×1080 DPR1 scale1 SSE4、Fast AO、FSR3+jitter、Base-only low trace、stable-PCF、physical Sky/aerial、exposure5，无GI/weather/bloom。Wicked/AMD固定pin/license与函数映射沿M1启动，未新增算法来源。`bpp-m1-reference`/`bpp-m1-balanced`每个静止/移动120帧完整timestamps、sourceChanged/errors均空；目录保存独立fingerprint/hardware/conditions/release，非M0不同shader直接配对。

| 当前配置 | 静止command P50/P95 ms | 移动command P50/P95 ms | 静止Surface P50 / Seed P50 ms | 实际Low samples |
| --- | --- | --- | --- | --- |
| Reference（独立全率Seed初版） | 24.576 / 25.100 | 26.214 / 28.049 | 7.274 / .786 | 0 |
| Balanced（相同功能） | 24.379 / 25.166 | 26.083 / 28.180 | 7.274 / .852 | 0 |
| 一次局部纠正后Exact | 24.117 / 24.904 | 25.690 / 27.853 | 7.733 / .131 | 0 |

Reference/Balanced静止cold queue分别2,060,181/2,060,170 Exact（异帧jitter，非像素等值比较），均0Low，queue9,720,800B，真实昂贵样本未减少；0/50/100%成本上界不是收益证据。单设备串行配对不升级为跨机/正式性能资格。scope193在纠正后重新包含assigned Seed，不能单独以其增加判断整帧回退；完整command比较不重复相加nested scopes。

**唯一局部纠正**：按设计§4.1“Exact样本融合Seed”复用现有恢复结果。`settings.source.x=0`时独立stage只写sky/unassigned，assigned Exact材质写原精确Seed；`source.x=1`（存在真实low route）时独立stage完整full pixel，所有材质不写Seed。每配置域互斥，单一native backend和Temporal owner、同原数学/identity，未恢复旧renderer/VM，也无重复HDR。保留背景stage一次dispatch，assigned读取不再triangle recovery；scope191约.8→.13ms，整帧P50静止-.459/移动-.524ms，仍不称整体B++提速（M0不同版本非严格对照）。新增产品0B；material布局为HDR+3Seed storage textures，创建前4texture preflight恢复；无额外submit或GPU→CPU控制。之前“唯一full kernel”是该提交时事实，本条取代其当前写域。

验证：新鲜build:test、19项Recipe/Bins/SSSR测试通过；纠正前后`native-surface-frontend-production`/`native-surface-low-rate-production`真实GPU通过，PCF/PCSS+运动HDR/Seed/Response/Identity对冻结参考逐字节一致、abort/retry/NPOT/nearclip通过（`bpp-m1-fused-{exact,low}.json`）；最终增加route上界后`sssr-phase12-production`通过（`bpp-m1-exit-sssr.json`）。三组Bistro均完整资源释放，timestamps/条件/source记录原件保留。实际显卡仍仅GTX1650Ti，RTX2060S不可用，不伪报第二设备。没有缩场景、提高SSE或放宽误差。

**对照交付表**：Recipe/native publication已交付；紧凑Exact/Low和Resolve只交付严格Unlit域；full Seed已交付且纠正重复几何税；全部SSSR消费者索引闭包已交付；PBR/VT低率资格、先选Receiver与更小实际allocation、Bistro/Dungeon/Island低率画质矩阵、cost-weighted GPU资格未交付。原因是当前候选没有真实贵样本覆盖，开启新PBR启发/全率历史/VT Unknown分类将重新引入未经资格的高税研究；按本计划退出机制冻结候选，不以“难”随意跳过。恢复条件：从新成本事实取得贵Program多毫秒可删上界及有界资格机制，届时作为M1后续候选明确重启，不自动扩大当前默认。M2可继续Exact输入，Sun/Seed/VT不依赖上述近似；M3/GI也不以它为前置。

重放：`run-bistro-audit --mode m1 --material-quality Reference|Balanced --pose <M0冻结pose> --out NEW --headless`；新增`executionWork`仅暂停后cold诊断copy/map，不参与当前帧GPU控制，独立诊断submit不进入production。`analyze-bpp-m0`被复用来提取timestamps，其coverage预测字段对M1无效，不当作新资格；本节表只取实际command/scope/work。

M1受限退出最终完整engine build通过（`bpp-m1-exit-build.log`）；受限状态不是M1全条款完成，明确依退出机制继续M2。


<a id="m2-start"></a>
### M2 启动：Sun消费删工与被否决的共享恢复（2026-11-16）

M1按上节停止门受限退出后启动M2；**M2尚未完成**，不自动进入M3。基线`1e6f115f`，本轮连续授权生效。先完成独立可验证的Sun消费者工作边界，不提前宣称低率Sun/VT全部完成。

Reference / Local：复读固定Wicked MIT `df44c3db4c4927492bc9c791eac715d98d7ed091`的`visibility_shadeCS.hlsl::main`/`visibility_surfaceCS.hlsl::main`与本地原件，保留winner/quad derivative/材质consumer分层边界；不移植Wave/bindless或照搬全率normal GBuffer。原Bevy Castano13/Jimenez14 PCF/PCSS与solar/cloud数学未改变，无新增上游算法adoption。几何共享候选是Local物理执行适配，非低率VSM移植。

**被否决候选**：8×8同完整64bit VisibilityKey的tile由lane0恢复128B setup，广播后仍每pixel原position/bias/PCF/PCSS/solar；NPOT/mixed回各像素恢复。新增656B shared、key比较/atomic和3次同步，无buffer/image/dispatch新增；ideal每tile64→1恢复，worst零节省+同步税。真实PCF/PCSS、运动HDR/Seed/Response/Identity/Shadow冻结参考逐值通过（`bpp-m2-sun-broadcast.json`），但Bistro静止Sun P50 2.097→2.294ms、command24.117→24.445ms，移动Sun2.097→2.228ms、command25.690→25.756ms。判断物理执行负收益，**已删除全部共享恢复shader/owner变更**，不围绕它调tile/加cache。原patch、fingerprint、GPU数值和静止/移动120帧分别留`.local/validation/bpp-m2-sun-broadcast/`，不追认为成功。

**保留的唯一实现**：Sun原owner借用不可变native publication，在geometry_resolve_work/triangle恢复前核对material slot与Unlit Recipe；Unlit/invalid无Sun消费者，直接保留已完整写出的中性`(0,0,0,1)`，不发VSM查询、solar/cloud采样。Lit/MASK/shadow debug的原query、receiver bias、页generation、PCF/PCSS及输出格式完整保留。`FrameProgramLowering`显式import/read native directory，独立Surface direct encoder与主Graph都传同一publication；不新增persistent产品、history、submit或同帧readback。目录lifetime仍由publication/fence控制，无旧owner桥。

Cost Card：新增1个read-only storage binding、每有效像素一次紧凑material目录/flag随机读（现有32B记录，所需word范围由compiler确定）；0B新allocation、0 dispatch/atomic/barrier，删除Unlit的triangle/position/VSM与solar samples。ideal所有Unlit删其query；全Lit worst付目录读取，保原工作。storage数量按新layout preflight；原full output16P、全pixel中性初始化、NPOT行为不变。不是改变阴影质量或shader内少写像素。

验证：新鲜build:test通过；`native-surface-frontend-production`最终通过（`bpp-m2-sun-demand-final.json`），新增真实readback断言所有Unlit Sun产品严格neutral，Lit Shadow/HDR和全部Seed产品仍与冻结参考逐字节一致；PCF/PCSS、相机移动、abort/retry、nearclip、resize193×129通过。22项Recipe/FrameProgram定向检查通过。Bistro固定同条件静止/移动各120帧、sourceChanged/errors为空（`bpp-m2-sun-demand`）：command P50/P95=23.921/24.773、25.821/27.525ms；Sun2.097/2.359、2.163/2.359ms。静止/移动相反的小幅变化不支持净提速，**仅认consumer删工正确，不升级性能结论**。无需再为这条简单剔除重跑多轮调优；必要保留资源归属已闭合。

复查M2条款：Exact Seed已按M1一次纠正消除重复恢复，未做Depth近似、不需要以近似motion替代实例运动；当前VT全部仍原Exact材质，已验证的Uniform Unlit低率无VT，故没有新增反馈缺口，但M2 Wanted/Used/cold-return集中验证仍欠。Sun低率代表/接触或薄墙Exact资格、紧凑产品/debug分离、VT页集需求验证**尚未实施**，不能称M2完成或M3已启动。本提交只是Sun无消费者删工的稳定单元；不把被否决的shared setup当作原计划低率Sun交付。

M2本单元最终完整build通过（`bpp-m2-sun-demand-build.log`）。最终定向检查暴露无Sun产品时仍import directory的consumer违例，已将import/read限定在真实opaque-directional分支；重建build:test后22项全通过。不是为mock补空GPU对象；production无消费者不声明该目录边。M2仍开放。


<a id="m2-exit"></a>
### M2 低率Sun实测否决、VT闭合与受限退出（2026-11-16）

**DECISION：按M2退出规则保留正确Full-Rate Sun、Exact融合Seed和原VT采样/反馈；删除低率Sun候选。M2受限退出，不宣称低率Sun/Depth Motion近似已交付；继续独立M3。** 用户连续授权下逐项复查，shared setup负例不是低率Sun交付，本轮实际构建并验证了低率过滤候选后才裁决；不因难或缺测试随意跳过。

候选/来源：复读既有Bevy `fd98063564218bd210308675602a3e9643014c31` MIT/Apache-2.0 `shadow_sampling.wesl::sample_shadow_map_castano_thirteen`实际9tap/4depth双线性覆盖与本地`vsm_sample_castano_thirteen`、`vsm_receiver_plane_gradient`、fine/clip状态；原件`.local/native-surface-v2-research/shadow_sampling.wesl`。保原filter核，不简化PCSS或solar。候选是Local空间证明/调度，不称Bevy低率算法port。Wicked visibility shader只参考工作/消费者分层；没有直接可用WebGPU VRS实现，原固定pin边界不扩大。

**已实际构建的低率Sun候选**：仅Balanced stable-PCF，四点同原primitive、静态实例、非MASK/Hashed、同已提交fine物理页/同texel cell、无clip过渡；四lane合作读覆盖原PCF必要深度的8×8域，含receiver plane/bias的四点reference上下界。完整域严格全亮或全遮挡才由代表点执行一次原PCF并共享；接触/薄墙/部分阴影、动态/页边界/缺页/debug均Exact，PCSS保持原profile；solar/cloud仍逐像素。没有shadow history或把Unknown当lit。原队列/资源owner和全域写保留，新增shared约4KiB、完整比较/4barrier和每候选quad64depth loads；ideal删3次PCF，worst全部失败另付证明税，明确不免费。

`native-surface-low-rate-production`在该候选上通过冻结Shadow/HDR/Seed/Response/Identity逐值比较、PCF/PCSS、motion/abort/NPOT（`bpp-m2-low-sun-production.json`）；该fixture未记录实际接受数，因此**不声称已证明代表调用数降低**。真实Bistro Balanced固定原pose/profile各120帧：Sun静止P50/P95=3.080/3.277ms、移动3.015/3.408ms；command25.166/25.952、26.739/28.836ms。对先前同机Full-Rate的Sun约2.10ms明显负收益。证明税大于删除空间，**整个candidate shader、构造开关、shared/capability变更已删除**，保留原始patch/fingerprint/采集于`.local/validation/bpp-m2-low-sun/`。不进行第二轮cache/阈值/变workgroup研究；不把恢复后的绿结果追认为候选性能通过。

**Pixel Facts裁决**：M1已做一次有实测依据的Exact融合Seed纠正（assigned复用恢复/unassigned单独合法写），当前全域identity/motion/response精确且唯一writer，已消除主要重复恢复税。低率材质只支持无VT Uniform Unlit，其独立Seed正确；Depth重建近似没有额外结构收益资格，本轮未实现，保原刚体/形变/镜像/非均匀数学，不以Camera Motion替代实例运动。完整128bit身份真实`native-temporal-identity`通过（`bpp-m2-temporal-identity.json`）。不将未实施的Depth Motion标绿；未来真实昂贵Low工作恢复后再评价。

**VT实际闭合**：生产采样数学和反馈frequency不改。双mip参与时`native_vt_lookup`分别记录Wanted，实际ancestor记录Used；不改成仅主mip或1/64。新增GPU独立页号断言：cold/returned Wanted=[0,16]、Used=[20,20]，resident Used=[0,16]；原颜色/diagnostic/preview abort与retire保持（`bpp-m2-vt-demand.json`）。真实`streaming-vt-feedback`通过65537页overflow lossless wanted/used/importance、满ring/gap、collision、highest-page、domain shrink/grow/empty（`bpp-m2-vt-feedback-final.json`）。

完整cooked terrain131074 triangles/2placements、512×320，原物理sky/Temporal/native material链，真实转向与返回：warm-origin32frames约293ms→opposite24frames274.7ms→return16frames127.9ms，settled缺页全0；四相位union页号145/147/145，返回Wanted与Used集合分别与原视角**精确一致**（`bpp-m2-vt-camera-return-final.json`），无feedback gaps/overflow/worker错误。数字是这一fixture墙钟恢复，不是通用P95或跨机保证；没有降低SSE/裁掉地形。当前VT所有material仍Exact（低率资格禁止Texture/VT），因此无新的代表点漏页域。future VT低率支持必须重新验证足迹/Unknown，不能据此自动放行。

失败分类：第一次cold terrain判据错误要求相邻四相位相同，实际complete=true/pending=0但计数轮换，保原失败；改每完整四相位周期稳定比较，随后新增精确union页号而非放宽范围。候选撤回后旧build被harness判stale，重建后GPU运行；不使用旧build。12项VT material/residency检查通过；本轮生产最终等同`95b07c61`，仅新增验证fixture，无需因test-only改动重跑未改生产全build。已有Sun demand/full build/PCF/PCSS/Seed语义证据保持。

**最终逐条核对**：唯一Sun owner/全域/limits/debug/页状态保留；低率过滤已构建后因真实负收益退出；更紧凑Sun产品未实现（当前RGB solar/debug有实际consumer，不能强缩成R8）；Pixel Facts保留已测Exact融合方案，Depth近似未采用；VT实际双mip/冷暖/返回/overflow/生命周期闭合。Dungeon/Island低率Sun画质矩阵、跨设备/通用P95未完成，不对已删除算法继续耗费集成。全率接触阴影/薄墙能力保持原实现，无新错误留生产。M3的Query/Surfel闭包不依赖被否决的Sun近似，故可以继续；M2状态是受限退出而非完整低率目标达成。

<a id="m3-start"></a>

### M3 单元一：Screen 候选实测退出、Query 候选入口核对（2026-11-16）

**状态：本单元闭合，M3整体进行中，不是受限完成。** Query Proxy的独立publication/residency/Unknown、Integrator backend切换、GPU旅行成本与动态门/MASK尚未交付，不能将下面离线结果当作生产Proxy资格。下一单元继续这些缺口，不凭单一fixture决定跳到M4。

**保留的生产改动**：`surfel_visibility`按真实normal+position需求使用narrow GeometryCompletion，生成结构不再携带无consumer的tangent/UV/color/UV2；重建/CXY/normal/plane原数学不变。FindMissing全率出生、保活、拥挤、allocator与Integrator的Guiding/MSME/MSM4、多bounce、secondary Sun Exact AnyHit不改。该字段删除不宣称GPU时间或VRAM收益（原编译器可能已经DCE）。全率GI仍唯一生产Screen路径。

**来源核对**：WebGIYA MIT `0cd7f96859adc34e181f34a5d804e53fa94799cb`，`surfelGIResolvePass.ts`的resolveIrradiance→64candidate累加→归一化→dominance/touched，及`surfelFindMissingPass.ts`完整出生/保活。raw LF文件SHA256分别`efe5a252facc5774e0d7f0f47e87143658282e534de4273ffd87657c5a63a41d`、`168a3d907f59a4d5b7a19a3e7b8d5dd306c3729bec1ce88a2626e90bc9e70401`；转换CRLF后与既有source.json的`e58c...`、`7bd2...`完全一致，无来源漂移。Timberdoodle Apache-2.0 `4c5b0080cf847c51bc1fc26a9889f22329368dd8`，`src/rendering/pgi/pgi_eval_screen_irradiance.hlsl::entry_upscale_screen_irradiance/DepthWeight/NormalWeight`仅Reference：该重建主体实际为`#if 0`，不能当成熟生产完整donor。故本候选为Local 2×2层内执行组织，未声称忠实移植其3×3 filter或新算法adoption。

**低率候选已真实构建并删除**：完整Visibility64 identity、同grid cell、normal dot≥.999、位移≤.05radius、plane offset≤.001radius才复制同quad代表的完整原lookup；其余逐像素Exact，NPOT完整写域。无全屏Guide/half纹理/新submit/history，8×8 LDS接收点+key+结果4608B、2barrier，原Find不降率；屏幕touch仅实际lookup执行，不能声称全像素重要性逐点等价。初版代表散布wave后仅0.557→0.553ms，按一次纠正预算将代表集中前16lane并用override裁掉全率LDS/barrier。

| 同机GPU时间/工作 | Full | Half候选（纠正后） |
| --- | --- | --- |
| 独立257×129、每cell64candidate、MSM4，60配对，P50/P95 ms | .558560/.563264 | .468416/.483328 |
| 同上实际lookup / copied | 31089 / 0 | 16641 / 14448 |
| 真实Renderer1025×577冻结pool/grid/resident Visibility，60配对，Screen P50/P95 ms | .540672/.543776 | .555552/.758144 |
| 真实实际lookup / copied | 333248 / 0 | 123919 / 209329 |

独立oracle逐half验证Exact例外与代表复制、身份接缝/2cm层/反向normal/缺覆盖/空间跳变/奇数尺寸，max absolute error .0009765625；真实输出nonblack，RMSE .00191885、max .17871094（未完成画质资格）。**实际Renderer成本不合格，纠正次数用完，整候选撤出生产，未调整阈值追跑。** 这些是Screen隔离stage计时，不是整帧净收益或大场景性能资格。DELETE=合格3/4 MSM4循环，ADD=全率geometry仍在、额外key读、相容性ALU、LDS/2barrier、较少但不完全等价touch；无新增常驻/纹理/dispatch。最坏全Exact额外税、低candidate密度break-even失败已实证。未来须改变Guide/执行成本来源再重启，不能只换误差阈值。

原件：`.local/validation/bpp-m3-screen-{first,cost,wave-cost-final}.json`、`bpp-m3-screen-production-pair.json`、`bpp-m3-half-composition-wave.json`；候选源码patch与独立/真实测量helper保存在`bpp-m3-rejected-screen/`。旧Cornell入口`bpp-m3-narrow-screen.json`失败为OEGPACK非V6资产，未伪称通过；使用当前真实程序化Renderer验证接线，不为此恢复退休ABI。GPU frontend首次新增窄shader的auto layout缺binding0，保留失败`bpp-m3-narrow-geometry-final.json`，按实际使用绑定修复后`bpp-m3-narrow-geometry-pass.json`通过24cases/4320原标量及864个窄GI标量逐值一致。最终全率生产组合另见`bpp-m3-retained-production-final.json`；build:test、生产build及7项GI数学/QueryCut合同通过。

**Proxy两个真实候选的离线入口**：本地vendored meshoptimizer MIT `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`的`clusterlod.h::clodBuild`，经实际ABI11 WASM `GeometryCooker::CookDomain`（属性/边界锁、preserve_folds、无sloppy、完整coverage误差）→`tools/bpp-m3-query-census.mjs`。未改变Cooker或Exact `GeometryQueryCut`。2cm双层墙/矩形孔洞完整8704triangles，受保护root67triangles；Hybrid对全薄墙域保Exact8704triangles。8450条双向轴向真值两者均0假命中/假漏/超过1mm误差，最大4.47e-10。实际cook611.2194ms，8decoded pages合246624B，metadata7428B；source450192B，13groups。**未测BLAS/TLAS/GPU traversal/RAM峰值，不将triangle压缩比当速度。** 原件`bpp-m3-query-candidates-final.json`；首份原件计时误含CPU真值循环，final将计时范围修正为cook调用本身。该fixture是低风险测试投影真值，无新生产ray算法。

源码审评发现：现Cooker的fine→coarse距离覆盖证书并不证明orientation/孔洞透射/opacity，Query5也没有代理quality发布字段。当前结果积极但只覆盖轴向静态孔洞；下一单元必须补斜射、动态门与MASK/双面、GPU候选查询和独立lease/generation/abort/fence，才可切换GI。原Exact Query消费者保持独立，不以maximumError直接放行coarse。

### M3 单元二：真实 Cooker → WorldRay GPU 候选、斜射/MASK/变换/Unknown（2026-11-16）

**状态：研究/验证单元闭合；M3整体仍进行中。** 新增`bpp-gi-aperture-fixture`为完整8704triangle源，共享给离线清点与`bpp-gi-query`真实GPU oracle；通过实际ABI11 WASM烘焙、Product admission/Exact page lease、WorldRay BLAS/TLAS、原RadeonRays内核closest/secondary any-hit。仅oracle显式传入受保护root候选，不改生产Exact cut selector/Integrator，不引入临时生产bridge或虚构LightingSceneQuery已采用。

Local测试fixture/plane投影真值；沿用meshoptimizer MIT `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`完整clod、RadeonRays MIT `c8890b96b1f976bedd2cd280cc170dff5d655e0a`既有`intersector_common.hlsl`/TLAS near-first→`world_ray_intersection/world_ray_inline`内核，未省略必要算法步骤。MASK仍调用当前native hit alpha evaluator，未把alpha投影为opaque；这里只测试constant alpha=.25/cutoff=.5，**纹理MASK/Hashed和复杂动态叶片资格未覆盖**。

离线将斜率0/±.75/8、双向ray重心对齐墙面，避免“掠射全部射偏”的空测试；开/关Exact门两种配置，每候选每配置8712rays，0假命中/假漏/超过1mm误差。`bpp-m3-query-oblique-centered.json`，cook558.31ms；门是测试真值添加的Exact独立实例几何，**不是生产动态门发布证据**。

GPU原件`bpp-m3-query-gpu-centered.json`：8192rays（7040Hit/1152Miss），每ray做closest+any；完整状态与独立解析墙/孔洞真值相同，最大distance误差1.4901161e-6。16384次缺覆盖查询全部Unknown、32768次MASK查询全部正确拒绝；1024条轴向射线在真实GpuScene.patch刚体平移后300个覆盖结果变化且解析真值一致。abort候选valid=false，retry新query valid=true；旧snapshot资源有效但source.isCurrent=false/assertCurrent明确拒绝，不能将历史资源有效性误写成当前世界资格。

60次交错配对，仅冻结query kernel（不含Cook/BLAS/TLAS/Material shading/Surfel transport）P50/P95：Exact2.115584/3.119104ms、root2.041536/2.910208ms。完整profile node visits301475→250979，triangle tests26798→75383；源triangle8704→67不代表130倍速度。实际两者`arena.size`均2707200B（同allocator页），**没有显存分配节省**。64B/ray shader输出、8192×544B测试stack/readback是oracle scratch，不是新生产产品。不凭该约3.5% P50变化升级通用性能资格；独立低成本代理arena/Hit Material节省和真实Integrator整链仍未实现。

失败分类及返工：①WASM revision的descriptor为binary、product才是运行时对象，首次oracle传错→显式source glue修复；②不同粗细三角形distance误差1ULP导致逐bit断言失败→分别对独立解析墙面验证f32有限运算误差界（32×2^-23×max(1,t)），保留Hit/Miss/Unknown严格相等，不以放宽漏光质量过关；③历史snapshot.valid本来只承诺资源lease，原测试误断言false→按既有`assertCurrent`语义验证；④browser assert shim不支持throws→显式try/catch验证同一异常，未吞失败；⑤MASK oracle错误调用不存在constant helper→复用生产surfel_integrate原directory常量寻址。失败原件`bpp-m3-query-gpu-{first,second,mask,lifecycle,lifecycle-final}.json`保留。斜射CPU初版逐triangle临时数组过慢，终止该诊断进程并预计算XY面投影，射线数量/真值域不减。

原`query-material-publication`合同引用2026-11已删除owner，集中检查暴露MODULE_NOT_FOUND；迁移为当前`WorldRayMaterialPlan`常量复制/完整稀疏slot/非法identity与NaN/缺常量/MASK coverage，删除仅对退休allocator的表示断言，**不恢复旧owner**。与QueryCut/InstanceSnapshot共9项通过，format/diff检查通过；未改生产源码，不重复生产build/Renderer集成（沿单元一最终证据），新GPUoracle直接消费同一fresh build。

**对照M3仍需返工的交付项**：独立代理quality证明（orientation/opacity/distance、材质与source身份语义）、publication/generation/residency范围与溢出、非均匀/镜像/纹理MASK/动态门、多View/loss/retire、候选BLAS/TLAS build及实际Surfel Integrator净成本。现Query5能编码粗层身份，不意味着资格证明存在；目前不修改Exact picker/collision或默认GI查询。Screen低率负收益分支已退出，无必要重复追跑；Query部分已有正面最小证据，继续生产闭包，不据此随意跳过整M3。

<a id="q1-pbr-redesign"></a>

### 用户纠偏：冻结新增功能、NativeSurface/SSSR严格配对与Q1 PBR重设计（2026-11-16）

**当前执行优先级替代此前“继续M3/M4”的授权顺序**：暂停新增B++功能、新精确共享缓存实验。M3未提交hit-needs/计数器工作保存于`.local/validation/bpp-paired-2026-11-16/paused-m3-work.patch`后恢复工作区，不参与任何测量。此轮只诊断和改设计，**不实施新Q1 kernel，不认领NativeSurface完成**。

#### 冻结输入、方法与有效性

旧基线`ceb180152bdc6383c0134577dc64fd27e26266a4`，当前实现按用户指定`f6a0ba9d645e102e36d7bac6d084bb4694b6f402`；两个detached worktree `.local/bpp-pair-{old,current}`，engine/src无改动。共用同一观测host、node dependencies、完整Bistro release与blob、实际Chrome156.0.8078.82、GTX1650Ti4GB/581.42；release.json SHA256 `c01c76b3a7343e0449a713d639ee333b1181629232d74c75d09f57cbaf7fc4da`，各loader照常验内容。Native1920×1080/output1920×1080、DPR1/scale1/SSE4、原近远平面/FOV45、Fast AO、FSR3+jitter、physical sky/aerial+stable-PCF VSM、曝光5、GI/weather fog/cloud/bloom关闭；相机[9,2.020384117508198,17]朝[5,2.020384117508198,3]。完整1533source contents/33geometry Products，未缩景。

移动沿原pan轨迹，成功提交frame驱动；前96帧x+=distance*.12*sin(2πn/96)，其后24帧回到起点。每组保存逐attempt pose并交叉验证前120次成功提交pose完全一致。**严格主结果**为`old-full-phase/current-full-phase/old-low-phase/current-low-phase`：每配置静止/移动各120 timestamp完整帧，raster初始jitter固定phaseIndex7/[-.4375,.38888889]，120为15个完整8phase周期。反射率分别显式full-rate与low-rate，两版同profile；当前Balanced但25route全Lit，没有任何low-qualified route，故与Reference仍是同一Exact material工作。Quality/resolution/pose/jitter逐字段匹配，所有capture finalized，无GPU/host错误、sourceChanged空、scene release几何总bytes0。P50/P95用逐帧GPU command span，不用SubmittedFPS/CPU延迟当GPU时间。

前一组每配置静止/移动各3×120frame的`old-full-valid/current-full/old-low/current-low`已保存，观察到同方向退化，但开始jitter phase不同，**不当最严格配对结论**；补做主结果后不删除原件。初次phase host在capture启动后setMode(off)导致partial、后误对齐FSR累计frame而非raster frameCount，失败`old-full-aligned/old-full-aligned-v2`保留；最终按raster frameCount对齐并验证原始committed jitter。首次worktree缺.test-dist、Spark路径只属诊断环境初始化，补依赖junction/build:test/同源kernel后重跑，无生产compat改动。

队列统计独立untimed replay：每16次编码copy实际work bank，共6snapshot；cold map发生在该帧正常submit完成后，不在计时窗口、不控制本帧GPU工作。初版采样器在alignPhase期间也能消耗snapshot，初版四组计数原件保留，**不把其移动统计当最终清点**。最终修正为仅active窗口内采样，并在`old-full-workphase/current-full-workphase`补做相同full SSSR静止/移动清点；下面计数来自这两组，不能冒称与每一计时帧一一同步。统计直接popcount production mask，按Lit与textureQueries>0 route分别汇总；后者是纹理PBR计数代理，不是cost-weighted GPU指令。SSSR timing按exact attemptSerial关联dispatch顺序与184/185 occurrence，不能用旧host的depthCopy/lobe reset或对象key全等误配。

**缓存公平性边界**：主计时旧full驻留4137页/176,129,408B，当前full约3895～3898页/150,079,664～150,390,240B；pinned均1241页，无待请求缺页，但启动时积累的缓存不相同，不能称物理工作集逐字节一致。补充清点两版静止均4785 selected clusters/447344 emitted triangles，移动6点selected=[4485,4421,4835,5224,5149,4829]、triangles=[420035,414287,453314,483317,477140,450890]逐点完全一致，status全0；transformedVertices计数均0，只报告原计数，不解释为没有顶点执行。Lit/纹理Exact也逐点一致，故没有发现用几何或材质删工作换时间。该补充验证不证明每个主计时帧的物理resident/cache完全一致，整帧表是相同输入/profile的配对观察，不能把全部差值因果归于NativeSurface；独立Receiver交错实验补充layout证据。

#### 原生1080p真实贵材质计数（6snapshot中位数，非资格预测）

| 配置 | 静止Lit Exact / Low | 移动Lit Exact / Low | 静止纹理PBR Exact / Low | 移动纹理PBR Exact / Low |
| --- | ---: | ---: | ---: | ---: |
| ceb18015 + full SSSR | 2060181 / 0 | 2060019 / 0 | 2047428 / 0 | 2051294 / 0 |
| f6a0ba9d + full SSSR | 2060181 / 0 | 2060019 / 0 | 2047428 / 0 | 2051294 / 0 |

25routes中主route1静止约179.5万pixels、route15约18.1万，全部Lit。**原实现没有删除昂贵Material/BRDF/IBL样本，Low=0；B++ NativeSurface重构判未完成。** 不能拿M1/M2受限退出或M3研究完成改变此判断。

#### GPU主结果（ms，P50/P95）

Material含assigned Seed与Receiver写，无法从此scope独立拆成三份时间；旧背景Seed包含于Bins，当前额外Seed scope只写unassigned域但仍全屏遍历。Bins表含classify+finalize，且当前既有VSM receiver需求融合时也在同scope，不将整scope全认领为纯分类。Resolve未调度是**0工作**，不是实现免费。

| 阶段 | 旧静止full | 当前静止full | 旧移动full | 当前移动full |
| --- | ---: | ---: | ---: | ---: |
| Bins classify/finalize | .393/.393 | .393/.524 | 1.245/1.507 | 1.245/1.442 |
| 独立Seed遍历 | 未调度 | .131/.131 | 未调度 | .131/.131 |
| Material+assigned Seed+Receiver写 | 7.078/7.537 | 7.733/8.913 | 7.012/7.537 | 7.602/8.978 |
| Surface Resolve | 未调度 | 未调度 | 未调度 | 未调度 |
| SSSR WorkPrepare/Receiver选择 | .852/.852 | 1.049/1.311 | .852/.852 | 1.049/1.180 |
| SSSR Finish full HDR替换 | .459/.524 | .524/.524 | .459/.459 | .524/.721 |
| SSSR全stage和（逐frame统计） | 2.359/2.621 | 2.621/2.949 | 2.359/2.556 | 2.621/2.949 |
| 整帧command GPU span | **23.462/24.248** | **24.707/26.608** | **25.035/27.394** | **26.411/28.836** |

| 阶段 | 旧静止low | 当前静止low | 旧移动low | 当前移动low |
| --- | ---: | ---: | ---: | ---: |
| Bins classify/finalize | .393/.524 | .393/.524 | 1.311/1.442 | 1.311/1.507 |
| 独立Seed遍历 | 未调度 | .131/.131 | 未调度 | .131/.131 |
| Material+assigned Seed+Receiver写 | 7.209/7.537 | 7.799/8.061 | 7.078/7.471 | 7.668/7.930 |
| Surface Resolve | 未调度 | 未调度 | 未调度 | 未调度 |
| SSSR WorkPrepare/Receiver选择 | .721/.852 | 1.245/1.311 | .721/.721 | 1.245/1.442 |
| SSSR Finish | .459/.524 | .524/.524 | .459/.524 | .524/.524 |
| SSSR全stage和 | 1.573/1.769 | 2.163/2.359 | 1.573/1.704 | 2.163/2.425 |
| 整帧command GPU span | **22.807/23.658** | **24.117/24.838** | **24.510/26.149** | **25.494/27.656** |

full整帧P50静止+1.245ms、移动+1.376ms；low静止+1.311ms、移动+.983ms。GPUtimestamp量化约65.536µs；单轮120帧不是跨机/热稳态正式性能资格。首组3轮同方向佐证，频率/温度/功耗原CSV全存，不能把噪声解释为具体函数因果。

#### Bins / Seed / Work Queue / 映射税裁决

- **实际Work Queue未变小也未启用新low bank**：两版均25route×32400tile，9,720,800B queue、116B scratch，classify+finalize2dispatch；当前plan.lowRate=false，lowColor/Resolve未分配执行。故本场景不能归因“新双bank已产生多少税”，其未来low-enabled容量为16,201,600B（15.45MiB），比当前多6,480,800B（6.18MiB），另LowRateColor4,147,200B（3.96MiB）。这些是推导上界，非已测时间。非空groups/逐route真实mask原件保留。
- **Seed**：旧assigned由Material、unassigned由Bins写；当前assigned仍融合、unassigned另一次full grid遍历，额外.131ms。没有把融合的assigned Seed成本单独测出来；不谎称Seed只花.131ms。当前Sparse触发时会切全屏独立Seed，这条在Bistro没有触发，未拿它当已测税。
- **全率Receiver仍全P生产**：旧Base24P=49,766,400B（47.46MiB）；当前28P=58,060,800B（55.37MiB），**增加8,294,400B=7.91MiB**，full/low Trace两种profile同样付。所有sample仍Exact，一对一map无法产生复用收益；读guides/flags/Finish多一层依赖寻址与更多写/clear。低率Trace WorkPrepare要检查4候选，地址税更明显。
- **真实scope不能孤立归因**：Surface+assigned Seed+Receiver写约+.59～.66ms、额外背景Seed+.131ms、WorkPrepare full+.197/low+.524ms、Finish+.066ms，均为同条件整链观察差值；不要把这些P50差简单相加当总增量，也不能将整个Material差值只归Receiver。
- **独立ABI核对**：`run-bpp-receiver-pair`直接导入两个冻结.test-dist的原read/write WGSL，不改算法；1920×1080、相同packed half值、coherent sequential访问、120交错配对，最终数值逐bit相同。write P50 .262→.328ms；full guide+flags .393→.524；quarter guide+flags .131→.262；full response+baseline .393→.524。原件`receiver-layout-pair-verified.json`（完整8,294,400 scalar逐bit核对）。这是synthetic layout成本证据，**非真实场景边际因果，不与整帧差值累加**；random/exception不外推。

#### Q1 PBR新施工计划（本轮只设计，未开始新功能编码）

1. **先恢复Reference经济性**：同一owner内部静态编译Exact直接Receiver寻址、无全P map；Exact融合Seed与分类背景writer。不能给默认Exact路径保留所有稀疏固定税，也不能创建长期新旧owner桥。以两个提交冻结对照，分清变化的Surface/Receiver成本。新ABI切换全部WorkPrepare/Intersect/Finish/Debug，half精度、generation/abort/loss语义不降。
2. **Q1真实进入纹理PBR**：按[新设计3.3](../design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md#q1-pbr-profile)的误差预算，允许同实例/材质不同primitive、UV/NormalMap/VT、普通camera motion。历史luma梯度只当质量提示；首帧/错版/真实边界Exact。不要再以完整pixel材质求值结果证明减少该次求值，也不建立精确字段共享缓存。
3. **一次完整组织**：route Exact12B tile mask+Low8B tile/quad mask，Low四tile压64lane原native shader；有界分窗/全Exact容量必须明确。Representative计算一次material+BRDF+IBL、Resolve只在本quad层内展开颜色与同sample response/baseline。深度/identity/motion保持full，Exact融合Seed，低率补3点Facts而不是全屏第二次恢复。
4. **Receiver回归直接像素产品候选**：完整guide/直接response+baseline，low Resolve负责同材质sample展开，完整SSSR full/low Trace不变。可先减少昂贵生产与map税，不承诺物理quarter payload。无需consumer的fields不加；VT双mip Wanted/Used/返回域完整，不能用既有Exact VT通过冒称新PBR low通过。
5. **完成硬门与集中验收**：静止/移动Bistro都实删≥30% Lit昂贵调用（E+4L=P、actual=E+L、deleted=3L），单列textured PBR与主route；同条件逐阶段+整帧P50/P95，不变分辨率/SSE/场景/效果；Reference画面→Q1独立ROI/移动停止/高光/薄线/法线/接触阴影审阅，允许受控softening，不要求逐pixel等值。Q1+Reference全域/limits/abort/retry/resize/MASK/VT/SSSR baseline相容必须通过。达不到大量样本删除则**NativeSurface重构未完成**；功能停门可以停止坏候选，不能把未完成改成完成继续加其他效果。

数学收益只在真实昂贵route算：`removed=3L`；f=.4→30%样本删除，f=.6→45%，f=.8→60%。`T_reducible`不能等于scope193全部7ms（含全率Facts/Receiver/恢复），`ADD=Guide/分类增量+压组/队列+Resolve+低率Facts+Receiver展开`；0%应回到Reference成本，50/100%分别算break-even，先确认低率贵样本确实大量执行再跑一次集中成本，不陷入逐字段cache实验。

设计复核已补两项实际接线限制：Bins包含VSM demand且先于Sun，分类不能反读当前Sun形成依赖环；当前Seed/Motion也晚于分类，重投影与历史读接口的可用性/分辨率/曝光/成本必须先闭合，不能默认免费已有。VT覆盖四个full足迹的双mip Wanted、代表实际Used，无法廉价提取需求的个别Recipe Exact；不以新Low路径遗漏反馈换覆盖。

**来源**：AMD SDK MIT `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55` VRS非AdditionalShadingRates完整源码已读，VrsGetLuminance重投影、2×2差值、neighbor min/max扩张、rate选择；硬件tile/subgroup假设不能直接照搬WGSL。仅Reference，本地Q1不冒称忠实port。Wicked既有MIT pin/tile shader组织沿原账本；原件hash见设计3.3.1。

本轮验证：两冻结worktree各新鲜`build:test`通过，主配对所有120帧完整、错误/source漂移为空、release归零；补充active-only workphase同样通过且几何/材质六点一致；Receiver独立真实GPU 120交错配对与8,294,400标量逐bit检查通过。4个诊断JS语法检查、局部Prettier、diff whitespace、文档直接相对链接与frontmatter源码路径检查通过。没有修改生产源码，未重复当前HEAD完整engine build，也未运行新Q1质量/生命周期测试：新Q1尚未实施，不冒称这些通过。

**对照检查**：指定旧/当前提交、1080p静止移动、full/low SSSR、完整queue真实读回、Seed拆分边界、mapping独立成本、逐stage/整帧与来源/误差设计已完成；Q1实现与≥30%样本删除**尚未完成/本轮未实施**。M3后续与M4/M5新增工作暂停，不越过用户这次纠偏。复算主计时：`BPP_SUMMARY_NAME=paired-summary-phase.json node validation/tools/analyze-bpp-pair.mjs .local/validation/bpp-paired-2026-11-16 old-full-phase current-full-phase old-low-phase current-low-phase`（PowerShell用env变量）；该命令不覆盖原始早期计数。复算最终full计数同时指定`BPP_CENSUS_OVERRIDES={"old-full-phase":"old-full-workphase","current-full-phase":"current-full-workphase"}`，只选两个full-phase配置，另存`paired-summary-final.json`；返回计数来源与实际geometryWork，不使用M0预测覆盖表。low Trace计时仍有效，但未为其再次补做active-only计数，不将初版移动数当最终事实。


<a id="production-recovery"></a>
### B++生产链安全恢复（2026-11-16，独立恢复分支）

**裁决**：停止B++ M1～M5及Q1施工，按用户明确授权恢复B++前稳定生产链；本轮不是新优化。原master/远端开始均为`e48c812f2ea87eb623477a9baa7456600438508e`、工作区干净、无其后提交；从`ceb18015`到该HEAD的11提交均属于B++，没有覆盖其他功能。先创建`backup/bpp-e48c812f`；保留所有已有worktree和`.local`原件。独立参考`D:/code/EEngine-recovery-reference`固定`ceb180152bdc6383c0134577dc64fd27e26266a4`；独立候选`D:/code/EEngine-recovery`的`recovery/pre-bpp-production`由当前HEAD派生。没有reset/clean/force push、没有修改或推送master。

**恢复闭包**：完整恢复`engine/src`及Bistro正式main到基线，涵盖publication/compiler/bindings、Exact Bins/Tiles/native material/HDR、背景Bins与assigned material的Temporal Seed写域、直接像素planar SSSR Receiver与全部accessor/capacity/consumer、Sun、GI GeometryCompletion。删除Recipe/MaterialQuality、LowColor/Resolve、独立Seed kernel、Indexed Pool及其4P Map；保留基线已有SSSR Full/Low Trace、prefilter/reprojection、Base/Coat/IBL replacement、FSR3/AO/VSM/GI/Weather。SssrRuntime及各shader未发生B++直接文件变更的部分也通过共享ABI一并回归原合同，非更早SSR。只有一套生产ownership，无新旧ABI桥。

**唯一生产源码偏差**：`engine/src/gpu/PipelineCompilationQueue.ts`相对基线仅`interface CompilationRecord`增加`export`。原基线`npm run build`在声明生成时报RendererCore公共返回类型TS4053；该修正只使声明可命名，不改运行时逻辑。独立参考与候选fresh build:test所有`.js`逐文件一致（`runtime-js-comparison.json=[]`）。因此不称源码逐字节完全相同，但所有运行时实现相同。

**保留/迁移**：B++设计、全部实施成功/失败/受限退出、历史ABI均标`state: history`并保留原正文；导航退出当前路线，来源账本明确历史边界。全部原始性能/失败/暂停patch留原`.local`。M3 aperture helper/GPU研究oracle、离线query census保留且不进入默认oracle registry，修正后的QueryMaterial合同继续测试实际WorldRay owner。B++ Recipe/LowRate生产表示测试与冻结Surface副本退出；普通旧链测试恢复。SSSR production只保留与基线本就需要的fixture修正：合法Unlit无Coat并等待publication、真实residentClusters/banks字段、authored source、实际binding/dispatch布局、filterable half irradiance；保留原energy/identity/abort/resize断言。native-phase12的R32F fixture仅适配depth声明/load，生产仍真depth texture。

诊断工具继续保留：paired host已支持基线，surface-audit/audit-host/run-bistro-audit恢复旧metric接线；历史BPP census字段归本地显式诊断，不再要求生产catalog增加字段。Receiver配对按两侧实际ABI计算allocation，必须显式指定冻结build roots。配对runner拒绝main checkout，仅isolated worktree可用；待提交恢复时以`--source-ref <git write-tree>`核对实际源码，fingerprint保留dirty清单和全源码hash，不冒充已commit clean HEAD。

**编译/语义**：候选fresh build:test、完整build通过；参考fresh build:test通过。61项明确选择的Bins/MaterialPublication/MaterialScene/SSSR/FrameProgram/TemporalMath/QueryMaterial合同全部通过。真实GPU串行通过：native-execution-bins、native-surface-frontend-production（PCF/PCSS、纹理/HDR/Seed、nearclip、motion、abort/retry、193×129）、sssr-algorithm、sssr-production（含Full/Low、Base/Coat、1080p、loss/recovery、GI/VSM/AO/FSR3组合）、native-temporal-identity、streaming-vt-feedback、vsm-n3、native-phase12、weather-m3-renderer、transparency-quality、fog-m4-renderer。SSSR产出mixed Base/Coat/Unlit/background非零；没有以空效果通过。

失败原件保留：第一次build为esbuild临时文件remove Access denied，改用此前可用TEMP后暴露基线TS4053，再做上述类型导出修复；第一次SSSR production为旧fixture非法Unlit+Coat，修复fixture后完整通过。源变更后曾被freshness检查拒绝的oracle没有执行，fresh build:test后再通过。没有改生产shader、质量参数或容差过测试。Fog输出混有stderr progress，原件保留，另提取最终完整JSON报告，不把日志解析错误当GPU失败或省去断言。

**Bistro新鲜配对**：同GTX1650Ti4GB/581.42、Chrome156.0.8078.82，完整1533 source/33 Products，release SHA256仍`c01c76b3a7343e0449a713d639ee333b1181629232d74c75d09f57cbaf7fc4da`；两侧原生1920×1080、DPR1/scale1/SSE4、Fast AO、stable-PCF、physical sky/aerial、FSR3+jitter、固定low SSSR、曝光5/FOV45/默认TavernFront pose/相同pan96+stop24。加载条件均fullGeometrySettled/fullQuality非空并settle120，raster初始jitter和前120成功提交pose相同。静止/移动各120完整timestamp，errors/sourceChanged为空。按实际attemptSerial关联SSSR occurrence；计数另作untimed active-only六点，不参与帧控制。

| GPU ms，P50/P95 | 原始ceb18015静止 | 恢复静止 | 原始移动 | 恢复移动 |
| --- | ---: | ---: | ---: | ---: |
| Bins classify/finalize（含既有VSM demand） | .393/.524 | .393/.524 | 1.311/1.442 | 1.245/1.507 |
| Material+assigned Seed+Receiver写 | 7.274/8.323 | 7.209/8.716 | 7.209/8.716 | 7.143/8.323 |
| 独立Seed / Surface Resolve | 未调度/未调度 | 未调度/未调度 | 未调度/未调度 | 未调度/未调度 |
| SSSR WorkPrepare | .721/.721 | .721/.852 | .721/.721 | .721/.852 |
| SSSR Finish | .459/.524 | .459/.590 | .459/.524 | .459/.524 |
| 全SSSR逐帧和 | 1.573/1.769 | 1.573/1.966 | 1.573/1.835 | 1.573/1.835 |
| **整帧command span** | **23.069/24.969** | **23.200/25.297** | **24.969/27.984** | **24.838/27.722** |

静止P50+.131ms（+.57%），移动-.131ms（-.52%），不显示一致回退，不为这点噪声重复benchmark或改shader。时间量化65.536µs、同机单轮存在抖动，恢复移动mean被少量长尾抬升，不只凭P50声称正式性能等价。历史B++数字仍保留上一节，不重跑被否决实验。

**实际工作/内存**：两版队列六点逐route counts/geometry完全一致；静止Lit Exact2060181/Low0、纹理2047428/0；移动P50 Lit2060019/0、纹理2051294/0。静止4785 selected clusters/447344 emitted triangles；移动6点clusters=[4485,4421,4835,5224,5149,4829]、triangles=[420035,414287,453314,483317,477140,450890]，status全0。queue9720800B、scratch116B、Base Receiver49766400B（47.46MiB），没有LowColor/全P map或独立Seed分配。相比B++ Receiver删除8294400B（7.91MiB），不是新的压缩算法。

| 实际观察 | 原始参考 | 恢复候选 |
| --- | ---: | ---: |
| ResourceAccounting全程逻辑/估算peak B | 1026969245 | 1027063457 |
| 独立Geometry budget全程peak B | 290620912 | 257028592 |
| nvidia-smi全设备memory.used peak MiB | 2452 | 2591 |
| release后tracked bytes / geometry bytes | 0 / 0 | 0 / 0 |
| release后buffer/texture/sampler/bindGroup/pipeline counts | 全0 | 全0 |

ResourceAccounting差94212B（约92KiB），没有新owner/allocation；Geometry启动缓存峰值不同，工作统计相同。两套accounting覆盖可能重叠，不能相加；全设备nvidia-smi含桌面/驱动/其他进程，无法当进程独占VRAM。不能称驻留缓存或物理峰值完全一致，但已确认生产代码、配置、工作和最终释放一致。

直接导入两版原Receiver WGSL另做120交错配对：两版bytes均49766400，write P50/P95均.262144/.327680ms、full guides均.393216/.393216、quarter guides均.131072/.196608、response/baseline均.393216/.393216；8294400输出标量逐bit一致，无GPU错误。合成layout实验不累加到整帧。

**画面/范围**：已查看恢复Bistro默认TavernFront静止与相同轨迹移动停止PNG（无明显缺面/花屏），SSSR Base+Coat baseline/corrected图、透明高alpha交叉图、Weather云内透明图与Fog+SSSR+FSR图；GPU独立断言覆盖真实反射/遮挡/介质合成与GI组合。未运行大型Dungeon/Island/Zorah，也未做长时视频/多设备正式画质资格，不声称全效果AAA验收；本轮未缩场景或改默认参数。现已满足所选恢复范围合并条件，待用户审阅决定，不自动合并/推送。

原件目录：恢复worktree `.local/validation/bpp-recovery-2026-11-16/`，含全部build、failed/final GPU结果、两组完整fingerprint/conditions/queue/sensors/PNG/release，`paired-summary.json`、`recovery-resources-work.json`、`runtime-js-comparison.json`。复算：`node validation/tools/analyze-bpp-pair.mjs .local/validation/bpp-recovery-2026-11-16 reference-low-phase recovered-low-phase`。研究和原始失败没有删除；任务在本恢复提交边界停止。
