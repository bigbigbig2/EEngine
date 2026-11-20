---
id: eengine-architecture-review-and-convergence-plan-2026-11
state: current
verifies:
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/vsm/VsmSettings.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/GpuMaterialStore.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/render/gi/v3/GiV3Settings.ts
    - engine/src/render/gi/v3/GiV3Capacity.ts
    - engine/src/render/gi/v3/GiV3Abi.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_world_lighting.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/native_temporal_seed.ts
    - docs/implementation/eengine-v6-overall-convergence-2026-11.md
    - docs/implementation/eengine-gi-status-2026-11.md
---

# EEngine 全工程架构审查与最终性能收敛规划（2026-11-20 修订）

**施工依据见[最终收敛设计](eengine-final-convergence-2026-11.md)与其[执行记录](../implementation/eengine-final-convergence-execution-2026-11.md)；本文只保留诊断与证据。**

本版取代同路径 2026-11-19 版（Git `a2a1afe5`）。审查基线：`master` `a2a1afe5`，工作区干净，`perf/v6-architecture`（`59d72233`）已在 `6c526446` 合流。上一版的路线方向大体可用，但有若干事实错误与一个关键技术判断需要推翻，见 §0。

**证据标签**（每个判断都带其一）：
- **[实测]**：仓库实测记录（[V6 收敛记录](../implementation/eengine-v6-overall-convergence-2026-11.md)、[GI 状态摘要](../implementation/eengine-gi-status-2026-11.md)）。V6 数据来自 GTX 1650 Ti，GI V3 隔离数据来自 RTX 2060 SUPER，**两者不可横向比较**。
- **[源码]**：本次直接读取当前源码确认；**[源码·运行]**：本次在本地运行源码中的规划/生成函数得到的数值（非 GPU 计时）。
- **[推导]**：根据源码结构、步幅与容量推算的上下界。
- **[待验证]**：需要本地补采的证据，不得当作结论。

---

## 0. 结论先行与对上一版的修正

### 0.1 三条主结论

1. **完整产品从未被测量过。** V6 的全部整帧数据都是"无 GI"配置 [实测]；生产 GI（Surfel V2）一旦开启，`RendererCore` 会关掉 V6 的视锥优先附着与首帧 bootstrap，并阻塞渲染直到整场景发布完成 [源码]。Surfel V2 最后一次 1080p 测量是 GI 自身 Dungeon/Sponza P50 ≈ 19.5 / 45.1 ms（2026-11-03，V6 之前）[实测]。所以"V6 + 生产 GI"既没有被测过，按现有数据也不可能达到 60 FPS。
2. **GI V3 的成本主要来自工作组织和数据表示，而不是 DDA 本身。** 隔离实测中，occupancy DDA 处理 4096 条射线只需 ≈0.05 ms [实测]；真正的成本在：exact 片段/附件成为常态路径、每帧约 6 个查询 cohort × 16 轮 ×（walk + 每个材质 bin 的 exact + resolve）的间接 dispatch、逐光源的阴影查询、为生成 Guide 再跑一遍完整 NativeSurface 材质程序、1080p 下 443 MiB 的全分辨率 Guide/Identity 历史 [源码]。
3. **V6 不需要再大改渲染算法，但还有两处结构性问题：** ① NativeSurface 每个材质 PSO 都内嵌全部光照代码（常量材质也会生成 59–89 KiB WGSL）[源码·运行]，导致 20–26 s 才出首 GPU 帧、38–46 s 才出首个完整材质 [实测]；② VSM 的脏页预算按"页数"计，而不是按"工作量"计，阴影 LOD 又按最细相交页选择，导致 VG 发布时出现 75–109 ms 的尖峰 [实测+源码]。

### 0.2 对 2026-11-19 版的事实修正

| 上一版说法 | 本次核实 | 影响 |
| --- | --- | --- |
| "Sponza 94% Cell 退化为 exact" | 161/171 来自 M2 oracle 的一个**小型真实 Product fixture**，不是 Sponza。不过从源码看，`gi_voxel_build.ts:254,273` 的 `exact = risk ‖ count > 1` 在真实网格上就是常态 [源码] | 结论方向成立，但证据要换成源码判据 |
| "GI V3 显存 2.6–3.8 GiB" | 3328/3840 MiB 是 `maxOwnerBytes` 上限，不是规划占用。按当前源码运行 `planGiV3Capacity(1920,1080)`：默认 world 1135.5 + view 599.0 = **1734.5 MiB**；Sponza 规划 world 1651.5 + view 599.0 = **2250.5 MiB** [源码·运行] | 仍不可接受，但数值要更正 |
| "1080p 需编码 1,140 个补采样批" | §19 之后 `GiView.encode` 每帧只发**一个**有界 receiver cohort（`cohort(1)`）[源码]；问题已从"编码爆炸"变为"尾部延迟由每帧预算决定" | 问题依然存在，但性质不同 |
| "`GpuMaterialStore` 是死代码" | `GpuRenderWorld.ts:354` 每次非复用发布都会执行 `material_store.stage(...)`，其 `associationSlots` 经 `mapMaterialAssociationSlots` 写入实例列（`:741`）[源码] | 旧 ABI 仍在生产数据路径上，要先换编号来源才能删 |
| "NativeSurface ~100 KiB" | 当前生成器对常量材质：sun+VSM 59.4 KiB、加局部光 71.2 KiB、无物理太阳路径 89.2 KiB [源码·运行] | 量级成立 |
| "GI 自建深度金字塔与 HZB 重复" | 实际有**三套**：`HierarchicalZBuffer`（rg16float）、SSSR 的 `reflection-depth`（r32float 最近深度 mip1..6，`FrameProgram.ts:308`）、GI V3 的 `nearest`（r32float POT 全链，`GiView.ts`）[源码] | GI 应直接复用 SSSR 的那一套 |
| 推荐方案 A："Hash Surfel + `WorldRayScene` BVH 世界回退" | **推翻。** 现有 BVH 路径（Surfel V2 Integrate，含 WorldRay）在 Sponza 是 30.4 ms / 约 2.6 万射线 [实测]；而 occupancy DDA 是 4096 射线 0.05 ms [实测]。在 WebGPU 软件追踪下，世界空间远场应走纹理化距离场/占用，而不是三角形 BVH | 见 §7 |

---

## 1. 当前架构与模块关系

### 1.1 仓库与分支状态 [源码]

- `master` `a2a1afe5`，工作区干净。`perf/v6-architecture` 已在 `6c526446` 合流（双亲 `17e47b91` GI V3 + `59d72233` V6）；其后 6 个提交只做文档与验证清理。
- 本机 `.local/` 下挂着约 20 个 detached worktree（bpp-pair、perf-v6、reconstruction phase1 等），外加 `D:/code/EEngine-recovery*`、`scgi-lab`。它们都不是生产代码，但会干扰 `git worktree`、全仓搜索与磁盘使用，建议 Phase 0 清理。
- 合流后**没有跑过** Chrome/真实 GPU/正式性能对照（合流记录原文）[实测]。

### 1.2 生产数据流（当前生效）

```text
CPU/Worker
  AssetRelease (rangeConcurrency 默认 4) → Cooked Worker → GpuModelResidency / VirtualGeometryResidency
  → ScenePublication / GpuRenderWorld（含旧 GpuMaterialStore.stage → 实例列 material slot）
  → GpuNativeMaterialScene（每 program×bindingSet×feature profile 一个 NativeSurface PSO；PipelineCompilationQueue 并发 4）
Frame（RendererCore → FrameProgram → FrameProgramLowering → FrameGraph → 单次 submit）
  ViewGeometryExecution（wave 遍历 + 法线锥 + LDS 微剔除 → VisibilityKey rg32uint + FrameInstances 336 B）
  → HierarchicalZBuffer（rg16float）→ 条件 late recheck
  → VSM：DepthBounds → ReceiverDemand → Allocate(dirtyPageBudget=64 页) → ShadowGeometryWork → AtlasRaster → Invalidate
  → XeGTAO / LocalLightWork / Clouds&Fog endpoints
  → OpaqueDirectionalLightPass（重新解码 Visibility → 三角形 → 平面；采样 VSM/大气/云 → rgba16float）
  → NativeExecutionTiles/Bins → NativeSurface（再次解码 Visibility → 三角形 → 属性 → 材质图 → 全部光照 → HDR + TemporalSeed + SSSR receiver）
  → SSSR（自建 reflection-depth 金字塔）→ NativeTransparency (WBOIT) → EnvironmentResolve
  → NativeTaaRuntime / FSR3 → Bloom → SurfacePresentPass
GI：生产 Surfel V2（WorldRayScene BLAS/TLAS + pool/grid/integrate/resolve）→ FrameProgram "indirect-diffuse"
    隔离 GI V3（GiWorld/GiVoxelStore/GiHybridQuery/GiRadianceSolver/GiScreenGuide/GiView），未接入主帧图
```

### 1.3 所有权与重复生产矩阵 [源码]

| 产品/工作 | 生产者 | 重复生产者 | 判定 |
| --- | --- | --- | --- |
| 像素 → 三角形 → 世界位置/平面 | NativeSurface | OpaqueDirectionalLightPass（`opaque_directional_light.ts:61-73` 的 `geometry_resolve_work`/`surface_source_*`）、GiScreenGuide（完整 NativeSurface `giGuide` 变体） | 三处重复 |
| 材质图求值（法线贴图） | NativeSurface | GiScreenGuide（每 bin × window 一个 pass，`GiScreenGuide.ts:374-395`） | GI 重复跑整套材质程序 |
| 深度金字塔 | HierarchicalZBuffer | SSSR `reflection-depth`；GI V3 `nearest` | 三套 |
| 运动/身份 | NativeTemporalSeed（8 B/px，含运动、期望深度、身份散列）+ previous identity | GI V3 Guide 48 B + Identity 64 B，均为全分辨率双缓冲 | GI 另存一份 14 倍大小的历史 |
| 世界射线几何 | WorldRayScene（Surfel V2） | GI V3 exact（直接复用 VG source page 的 `query_triangle`） | 两套世界几何查询并存 |
| 材质编号 | GpuNativeMaterialPublication | GpuMaterialStore（旧 ABI，仍给实例列编号） | 旧链未断 |

---

## 2. 两次大型重构的真实完成情况

### 2.1 V6 [实测，GTX 1650 Ti 1080p，无 GI]

| 单元 | 真实结果 | 裁决 |
| --- | --- | --- |
| M1 Native TAA / Seed 8 B / Present 融合 / 晴空分帧 | Bistro P50 23.07→19.33 ms，Dungeon 19.43→15.60 ms，动态太阳 P99 18.22→5.90 ms，-14 pass、-123.6 MiB | **成功，封板** |
| M3 VG 法线锥 / LDS / 共享 FrameInstances | VG 压力整帧 -6.93%（VG 子系统 -36.7%），Bistro VG 缓冲 -54.3 MiB、CPU -14.9% | **成功，封板** |
| M2 方向光拆出 / Surface DCE / VT 4-word | Bistro Union 18.19→16.09 ms，Dungeon -9.0% | **有效**；但 NativeSurface 仍占 Bistro 6.42 ms P95，是最大单项 |
| M5 SSSR quarter-rate / AO Performance / Weather | 运动配对 Bistro -9.85%、Dungeon -17.1% | **成功**；属于档位下探，原档仍可选 |
| M4 VT copy 合并 / VSM 深度延迟 | VT copy -66.7%，但冷收敛 35.98→36.71 s 未改善；VSM 固定重放 prepare 2.29→1.84 ms，自然往返 P95 仍 78–83 ms、峰值 106.56 ms | **治标未治本** |
| M6 启动 / 瞬态纹理 | 首 GPU 20.5–24.9 s、首完整材质 38.5–45.7 s、视角就绪 53.9–61.0 s 基本不变；PSO 重排 B/C 与延迟校验 E1/E2 均无净收益已撤回 | **未达标** |

两点保留意见：
- V6 实测采用 Performance AO 与 quarter-rate SSSR；合流记录写明 Bistro/Dungeon 的默认 AO/反射档"沿用主分支"，V6 档需手动选取 [实测记录]。**master 默认配置下的整帧成本没有对应测量** [待验证]。
- "完整套件"（GI + 天气 + OIT + VSM）在目标硬件 RTX 2060 SUPER 上的整帧成本是空白 [待验证]。

### 2.2 GI V3 [实测隔离 + 源码]

- M0–M5 均已在隔离 owner 内通过数值与生命周期 oracle；M6 未开始。
- 唯一的屏幕端实测是 19×21 视口（399 像素，4 个 Probe）：pass 809→123→28、间接 dispatch 560→448→65，GPU P50/P95 7.39/10.90 → 1.365/2.915 ms [实测，RTX 2060S]。**399 像素就要 1.37 ms，说明几乎全是固定开销**，无法据此外推 1080p。
- 1080p Sponza 完整场景没有任何签收数据；最后一次尝试因 M3 非 VT exact route 误收 VT feedback 而失败（已修）[实测记录]。

### 2.3 生产 GI：Surfel V2 [实测 2026-11-03 + 源码]

- 1080p GI-only 24 帧短样本：Dungeon / Sponza GI owner P50 19.49 / 45.12 ms；Integrate（含 WorldRay/radial）10.01 / 30.42 ms，Resolve 4.82 / 8.21 ms，Find 3.52 / 5.68 ms。设计目标为 5/7 ms。
- 与 V6 的耦合 [源码]：
  - `RendererCore.ts:823`：GI 开启时 `frustum = undefined`，Release 附着失去视锥优先。
  - `RendererCore.ts:1023`：GI 开启时禁用 `bootstrapFirstFrame`。
  - `RendererCore.ts:3426`：只要 `pendingModels > 0` 或附着有剩余，就返回 `"publication-ready"` 延迟整帧。
  - `RendererCore.ts:3860`：帧生成器 `yield scenePreparation`。
- 默认 `enabled: false`（`SurfelGiSettings.ts`）；Bistro 示例不开 GI，Sponza 的"integrated"档开启，Dungeon 由面板预设开启 [源码]。

---

## 3. 合流后的架构一致性审查 [源码]

1. **主链本身自洽。** RendererCore / FrameProgramLowering / NativeSurface / NativeTaa / VSM 之间没有 A/B 桥。GI V3 的检查只在 `giGuide/giDiffuse/giOutgoing` profile 生成时注入，生产 WGSL 不增加开销（与合流记录一致）。
2. **GI 开关等于切换启动模型。** 开 GI 时，V6 的流式首帧、视锥优先附着和 bootstrap 全部失效（§2.3）。这不只是性能问题，而是两套互斥的运行时假设：Surfel V2 的"无限 donor 射线需要完整源域"与 V6 的"粗层首帧 + 渐进流送"。
3. **材质身份有两条编号链。** 旧 `GpuMaterialStore` 给实例列编号，Native publication 给程序/bin 编号；两者靠 `mapMaterialAssociationSlots` 对齐。GI V3 的 `GpuNativeMaterialScene` 又维护 GI 专用材质（`giMaterials` / `surfaceGiMaterials`），状态刷新判断随之膨胀。
4. **功能开关会乘出 PSO 数量。** `NativeSurfaceProfile` 有 19 个轴（`native_surface.ts:68-92`：`physicalSun, clouds, vsmFilter, ambientOcclusion, reflections, localLights, surfelGi, giGuide, giDiffuse, giOutgoing, unlit, compact, reactive, finalPixel, diagnostic, virtualTextures, bootstrap, forward, costSlice`）。任何全局效果切换（开天气云、换 AO 模式、开 SSSR、开 GI）都会让所有 `program × bindingSet` 重新生成并编译。Bistro 为 154 个 PSO [实测]。
5. **深度金字塔与历史产品各自为政**（§1.3），FrameProgram 的产品目录里没有"共享最近深度金字塔"和"共享紧凑法线"这两个公共产品。

---

## 4. 当前最重要的性能与正确性问题（按端到端影响排序）

### P1：生产 GI 不可用于最终产品（S0）
- **证据**：Surfel V2 GI-only 19.5/45.1 ms [实测]；开启后 V6 启动模型失效 [源码]；V6 + GI 整帧从未测量 [实测记录]。
- **根因**：WGSL 软件 BVH 追踪 + 每次命中材质求值 + MSME/radial 都在 Integrate 中。约 2.6 万条射线就要 30 ms（Sponza），远高于纯遍历的合理成本，说明发散与材质/栈访问占主导 [推导]。
- **结论**：不值得继续优化 Surfel V2；它只负责在 GI V3 新架构切入前维持现状，切入时同提交删除（§9）。

### P2：GI V3 的工作组织与表示（S0，详见 §6）
- 1080p 规划 1734.5 MiB（默认）/ 2250.5 MiB（Sponza）[源码·运行]。
- 每帧约 6 个屏幕查询 cohort（`ceil(8160/1820)=5` 个 probe cohort + 1 个 receiver cohort）× 16 轮，外加 radiance 每个 chunk `L+1` 个查询 cohort（L 为光源数）[源码]。

### P3：首帧与完整材质时间（S1）
- **证据**：首 GPU 20.5–24.9 s、首完整材质 38.5–45.7 s；单个 Appearance Compute PSO 编译长达 26 s [实测]。
- **根因**：每个材质 PSO 都内嵌全部共享光照（常量材质也生成 59–89 KiB、100–150 个函数）[源码·运行]；Dawn/驱动按模块编译，同一份共享代码要编译 154 次；`PipelineCompilationQueue.concurrency = 4`（`:41`）。M6 已证明调度顺序与校验 API 不是瓶颈 [实测]。
- **结论**：只有把共享光照移出材质 PSO 才能根治（§8 Phase B）。

### P4：VSM 在 VG 发布帧的长尾（S1）
- **证据**：Bistro 自然往返 P95 78–83 ms、峰值 106.56 ms，>50 ms 帧 189–200/768；等工作重放 9 帧共 7598 万候选 / 7132 万 SAT 相交，raster P50 11.7 ms [实测]。
- **根因**：
  - `dirtyPageBudget = 64`（`VsmSettings.ts:45`）限制的是**页数**，而单页工作量随该页覆盖的三角形数剧烈变化 [源码]。
  - `shadowLodErrorTexels` 按"最细相交选中页"选 LOD，且阴影 cut 覆盖全部 clip level 的并集（`ShadowGeometryWork.shadowGeometryView`）。粗级页因此会光栅细 LOD 几何，这可能是候选数暴涨的主因 [源码 + 推导，待验证]。
  - `vsm_caster_invalidation.ts:64` 的 `maximum_slope = 10002.0` 使深度延迟几乎不过滤（Bistro 2123 vs 2122）[源码 + 实测]。
- **结论**：改为按工作量（incidence）计预算，并按 clip level 选择 LOD（§8 Phase A）。

### P5：VT 冷收敛（S1）
- **证据**：copy 数降 67% 但收敛时间不变；约 340 帧处于"ready=0 且 8 个收取批都占满"[实测]。
- **根因（源码所见，需 trace 确认）**：`pump()` 最多 8 批（`VirtualTextureResidency.ts:1416,1492`）；不同 source 或不同 level 不得合批（`:1478-1480`），每批 ≤16 页；`maxPages = min(64, copies × 0.75)`（`:797`）；Release 读取受 `rangeConcurrency = 4` 的 IO credit 约束（`AssetRelease.ts:81,92`）。收敛记录本身已指出最有价值的证据是"同一请求序列的 Range slot 服务与等待"[实测记录]。
- **结论**：先采 Range slot trace，再改合批规则与并发，不要再压 copy（§8 Phase A）。

### P6：NativeSurface + 方向光的重复几何解码（S2）
- **证据**：Bistro NativeSurface 6.42 ms + 方向光 1.57 ms（P95）[实测]。
- **说明**：M2 实测把方向光拆出反而整帧 -11.5% [实测]，所以不能简单合并回去；重复解码要靠 §8 的"共享表面前端"消除。

### P7：工程正确性
- engine Node 测试 1159 项中 164 项失败，分为环境缺口与测试过时两类（见 [VALIDATION](../VALIDATION.md)）。它不阻塞性能工作，但会让回归检测失明。另有两个 lab（`ao-lighting/scenes.mjs`、`bistro-cost-map/capture.mjs`）引用已退休模块；DevTools 计时目录（`NativeScopeCatalog.ts`）仍使用 `HierarchicalWorkGenerator` / `MeshletWorkCandidate` 名称，与实际执行不符 [源码]。

---

## 5. V6 剩余问题的技术裁决

| # | 问题 | 裁决 |
| --- | --- | --- |
| 1 | V6 完成了什么 | 帧主干（M1/M3）、方向光拆分与 DCE（M2）、效果档（M5）已经完成且有效 |
| 2 | 真正成功的 | M1、M3（零画质损失、整帧收益）；M2 方向光拆出；M5 SSSR 空门控 |
| 3 | 只改善局部的 | M4 VT copy 合并（端到端为零）、M4 深度延迟（实景 1 页）、M6 PSO 重排（撤回） |
| 4 | 画质取舍 | M2 远级 4-tap VSM / 单 mip 随机三线性、M5 Performance AO / quarter-rate SSSR，都是**可选档位**，合理；但它们**不是 master 默认**，正式资格必须以实际默认档测量 |
| 5 | 已重构仍浪费的 | 三处像素→三角形解码；154 份共享光照编译；三套深度金字塔；旧材质编号链；VSM 按页而非按工作量计预算 |
| 6 | 不值得再投入的 | NativeTaa / Bloom / Present、ViewGeometryExecution / HZB、SSSR / XeGTAO / Weather 端点、VSM 深度延迟（不再扩展到 PCSS/透明/多 View） |
| 7 | 跨模块重复 | 见 §1.3 |
| 8 | 合流冲突 | 没有 ABI 冲突；有运行时模型冲突（GI 开关 ⇒ V6 启动模型失效）与双材质编号 |
| 9 | 架构缺陷 vs 收尾 | 缺陷：P3（PSO 结构）、P4（预算单位与 LOD 选择）、GI 对 V6 启动模型的劫持。收尾：P5 证据采集、测试过时、DevTools 名称、worktree 清理 |
| 10 | 最值得做的 | ① 共享表面前端 + 共享光照（同时解决 P3、P6 与 GI 输入）；② VSM 工作量预算 + 分级 LOD；③ 完整产品基线测量 |

---

## 6. GI V3 深度性能架构评估

### 6.1 成本拆解（1080p，Sponza 规划配置）

| 层 | 当前实现 [源码] | 成本 [源码·运行 / 推导] | 根因归属 |
| --- | --- | --- | --- |
| 世界几何表示 | 8³ brick；按 `brickCapacity + pending = 4160` 槽**稠密**分配每体素 SoA：surface-material 64 B、fragment-directory 32 B、radiance 32 B×2、distance 4 B（`GiV3Capacity.ts`）；表面只占 brick 体素的一小部分 | 稠密体素数组 ≈ 130+130+65+8 MiB | **表示**：表面是 2D 流形，却用 3D 稠密存储 |
| exact 路径 | `exact = risk ‖ count > 1`（`gi_voxel_build.ts:254,273`）；每个片段 32 B + 材质/表面 48 B、附件 96 B、附件 radiance 32 B×2、source ref 16 B | fragment 128 + 192 MiB、附件 384 MiB（Sponza）、附件 radiance 256 MiB、source refs 64 MiB | **表示**：例外成了常态 |
| 查询 | `GiHybridQuery` 每个 cohort：start + 16 轮 ×（walk + Σwindow(exact bin × segment × shard) + resolve_cell × window）+ finish，全部为间接 dispatch（`:1095-1145`） | 每帧屏幕 6 个 cohort；若 E≈25 个 exact bin、单 window，约 6×16×27 ≈ 2600 次间接 dispatch，还不含 radiance [推导] | **执行组织** |
| Radiance | 每个 chunk：schedule → prepare → **逐光源** shadow_rays + 完整查询 cohort + resolve → gather 查询 cohort（`GiRadianceSolver.ts:813-871`） | 每 chunk 至少 `L+1` 个查询 cohort，成本随光源数线性增长 [源码] | **算法选择**：阴影用射线而不是复用 VSM/灯表 |
| Guide | GiScreenGuide 用 `nativeSurfaceDescriptor({giGuide})` 为每个 bin × window 再跑一遍几何恢复 + 材质图，写 48 B Guide + 64 B Identity | 第二套全部材质 PSO（每个 41.8 KiB WGSL [源码·运行]）、全屏重复解码；历史 190 + 253 MiB | **重复生产** |
| 深度 | `GiView` 每帧逐 mip 一个 pass，构建 2048² r32float 全链 | 21.3 MiB、12 个 pass | **重复生产**（SSSR 已有同语义金字塔） |
| 屏幕 Probe | 16 px、6×6 = 36 射线，8160 个 probe ≈ 29.4 万射线/帧，全部每帧追踪 | 射线量相当于每像素 0.14 | **算法参数**：缺少时间分摊 |
| 屏幕历史 | D 双缓冲 rgba16f + outgoing 16 B×2 + 原始 D | 94.9 + 15.8 MiB | 偏大但可接受 |

### 6.2 判断

- **DDA 本身足够快**：occupancy DDA 4096 射线 ≈ 0.05 ms [实测]；"距离场 vs 纯 DDA"在小 fixture 上没有稳定盈利 [实测]，原因是 fixture 没有可跳过的空域。
- **数据组织的 80% 以上是可删的**：exact 片段/附件/source refs/附件 radiance 加上 Guide/Identity 历史，约占 Sponza 规划的 1.4 GiB / 2.25 GiB [源码·运行 推导]。
- **dispatch 结构是固定开销的来源**：399 像素要 1.37 ms 已说明这一点 [实测]。每个 exact bin 都要按轮次发间接 dispatch，再乘以 16 轮和 6 个 cohort。Dawn 在 D3D12 上还可能为间接参数插入校验 [待验证]。
- **随场景规模的扩展性**：exact bin 数随材质程序数增长，阴影查询随光源数增长，附件容量随三角形密度增长。这三项都与"场景复杂度"成正比，而不是与屏幕或体素分辨率成正比，这是不可扩展的根本原因 [推导]。

**裁决：保留 M1 的空间/事务骨架、M2 的 native 材质投影、M3 的占用/距离与 DDA、M4 的求解数学、M5 的 SH/滤波/时域数学；删除 exact 世界表示、GI 专用 Guide、自建深度金字塔与逐光源射线阴影。** 这是一次"换表示、换组织、保留数学"的重构，不是推倒重来。

---

## 7. GI V3 推荐目标架构与替代方案

### 7.1 推荐：方案 S —— 稀疏距离场 + 体素面光照 + 共享屏幕 Probe

| 组成 | 设计 | 复用来源 |
| --- | --- | --- |
| 世界几何 | 沿用 5 级 0.2 m clipmap、toroidal key、generation 与事务。每个 brick 只存：8³ 占用位（64 B）+ r8 有符号距离（512 B，保守下界，供大步跳空） | M1 `GiWorldDemand/GiBrickPool`、M3 field build（`build_window::sweep_line`） |
| 表面体素 | 只为**被占用**的体素分配紧凑记录（索引经 brick 内前缀计数）：albedo+emissive 8 B、主法线 oct 4 B、6 面 radiance RGB9E5 4 B × 6 × 2 代 = 48 B → **约 64 B/占用体素** | M2 投影数学 + native GI 材质（`projectNativeMaterial`）；删除 fragment / attachment / exact |
| 漏光控制 | 体素化使用保守三角形-box 覆盖（已有 SAT oracle），保证射线无法穿过；6 面 radiance 让薄墙两侧不共用光照（类似 Lumen voxel lighting）| M2 SAT 判据 |
| 世界追踪 | 距离场跳空 + 占用 DDA，**单 pass、固定步数、无 exact 分支、无材质 bin**；命中直接读取体素面 radiance | M3 DDA / tie / layer 切换逻辑 |
| 世界光照更新 | 每帧按 dirty / age / 屏幕可见优先级更新有界数量的体素：太阳用 VSM 采样（只对已驻留页，未驻留页回退到 coarse 级）；局部光用 `LocalLightWork` 的空间灯表；间接光用每体素 1–3 条 cosine 射线读取上一代 radiance | M4 Welford / confidence / epoch / seed 语义 |
| 屏幕端 | 16 px probe，36 射线，**2×2 时间分摊**（每帧追踪 1/4 的 probe）。先用 SSSR 的 `reflection-depth` 做短距屏幕追踪，未命中再追踪世界距离场；SH9 + 两次空间滤波 + 重建 | M5 `gi_screen` SH/filter/reconstruct；删除 GiScreenGuide 与 `nearest` |
| 历史 | 用 V6 TemporalSeed（运动、期望深度、身份散列）+ previous identity，外加 4 B oct 法线；删除 48 B Guide + 64 B Identity 双缓冲 | NativeTaa 重投影约定 |
| 缺支撑像素 | 不进入延迟队列，当帧直接读取该像素位置的体素面 radiance（三线性 + 法线面选择）；下一帧空间/时域再细化 | 取代 receiver cohort |
| Native 消费 | 不变：`D × diffuse × material_visibility`，单 HDR writer，不重复 π / IBL / AO | M5 合同 |

**成本卡 [推导，待验证]**
- **世界显存**：占用体素数取决于场景。以 Sponza census（5 级 cell-AABB 引用 284 万，属于上界）粗估，实际 SAT 占用约为其 1/3–1/2，即 1.0–1.4 M 个体素 × 64 B ≈ **64–90 MiB**；brick 距离场/占用为 4096 × 576 B ≈ 2.3 MiB，目录/层次 < 10 MiB。合计 **约 80–110 MiB**（当前规划 1651.5 MiB）。
- **View 显存**：D 双缓冲 + 原始 D 约 47 MiB，probe SH/atlas < 6 MiB，oct 法线 8 MiB。合计 **约 60 MiB**（当前 599 MiB）。
- **每帧射线**：屏幕约 7.3 万（29.4 万 / 4）+ 世界更新约 8192 × 3 ≈ 2.5 万。按已实测的 DDA 吞吐（约 8 千万射线/s 量级，小 fixture）为 ~1.2 ms；屏幕追踪先行会削减世界射线，但大场景空域跳步效率需实测。
- **pass 数**：世界更新约 4（schedule / direct / gather / publish）、屏幕约 7（generate / screen trace / world trace / project / filter×2 / reconstruct+temporal），**与场景材质数、光源数无关**。
- **增加的工作**：每个占用体素多存 6 面 radiance；需要一次占用体素压缩（前缀计数）；要接受体素级（0.2 m 起）近场几何近似，由屏幕追踪补偿接触细节。

**牺牲**：
- 世界空间的 MASK/薄片几何精度降为保守体素（树叶会变成"实心块"）。缓解方式：按 alpha 覆盖率加权 albedo / 透射，或对 MASK 材质记录覆盖分数，以概率阻挡射线。
- 放弃"世界查询逐三角形精确"的目标。这是本版**最关键的设计裁决**：精确性改由屏幕端（近场）与 Native 着色（主可见面）承担。业界同类方案（Lumen 的全局距离场 + voxel lighting）都接受远场近似。

### 7.2 替代方案

| 方案 | 内容 | 优点 | 缺点 | 判定 |
| --- | --- | --- | --- | --- |
| S（推荐） | 见上 | 成本与材质数/光源数无关；复用 M1–M5 约 60% 代码 | 远场几何近似；MASK 需处理 | **首选** |
| B | 保留现架构，只删 Guide/金字塔，exact 改为每 cell 有界 K 片段 | 改动最小 | exact 判据仍是常态；bin × 轮次 dispatch 仍随材质数增长 | 不推荐 |
| H | 2025 版思路：Hash Surfel + WorldRayScene BVH 回退 | 表面贴合 | 远场依赖软件 BVH，Surfel V2 已实测 30 ms 级 | **否决** |
| P | DDGI 探针体 + 距离场追踪 | 极简、运行时便宜 | 漏光与探针放置问题、室内画质差 | 作为方案 S 的极低配档可考虑 |
| V2+ | 继续优化 Surfel V2 | 已在生产 | 根因在 BVH 追踪与材质发散，未见可达 5–7 ms 的路径 | 否决 |

### 7.3 方案 S 的验证门槛
1. 隔离 1080p Sponza 与 Bistro：GI 总显存 ≤ 250 MiB，GPU P50 ≤ 3 ms / P95 ≤ 4.5 ms（RTX 2060S），1650 Ti 作为分级参考。
2. 相机 180° 转身：首帧无黑区（缺支撑像素当帧有体素回退），≤ 8 帧收敛到稳定误差带。
3. 薄墙 2 cm、MASK 植物、动态刚体移动：漏光、残影与恢复时间有定量指标；以高样本离线积分作为参考，不以 Surfel V2 为真值。
4. 每帧 pass/dispatch 数是与场景材质数、光源数无关的常数（DevTools 计数器证明）。

---

## 8. V6 与 GI 统一后的目标渲染架构

### 8.1 共享表面前端（Phase B 的核心）

```text
VisibilityKey + Depth ─┬─ HZB（唯一保守金字塔）
                       └─ SSSR/GI 共享最近深度金字塔（reflection-depth，提升为公共产品）
Surface Front-end（按材质 bin，只做：像素→三角形→属性→材质图）
  → SurfacePayload（全屏瞬态）：baseColor+metal 4 B、oct normal+roughness 4 B、flags/coat/emissive-index 4 B
  → TemporalSeed（不变）
消费者（不再解码 Visibility，不再跑材质图）：
  Directional+VSM、LocalLights、XeGTAO、GI 屏幕 Probe、SSSR receiver
Lighting Combine（少量固定 PSO，按功能档位特化）：BRDF/IBL/coat/AO/GI D/SSSR 写入 → HDR
```

**收益 [推导]**
- 材质 PSO 只含材质图与几何恢复，预计从 59–89 KiB 降到约 15–25 KiB（几何恢复约占其中十余 KiB [待验证]）。共享光照只按"功能档位"编译几次，而不是 154 次；全局效果切换只重编光照 PSO，不重编材质 PSO。
- 消除方向光与 GI Guide 对 Visibility 的重复解码。
- GI 屏幕 Probe 直接读 payload，零材质重跑。

**代价 [推导]**
- 1080p 每像素约 12 B 写 + 读 ≈ 50 MB/帧，约 0.25 ms（1650 Ti 带宽 192 GB/s 的理论下界），FrameGraph 瞬态复用可回收约 24 MiB。
- 光照 pass 的寄存器压力从材质 PSO 转移过来，需要实测：M2 拆出方向光的正收益是有利信号，但不是证明。

这符合 AGENTS.md "只有明确跨 pass 消费与成本依据时才分配有限 deferred 产品"：消费者已经有 4 个（方向光、AO、GI、SSSR），而现状的 GI Guide + Identity 已经是 112 B/px 的"影子 deferred"。

**决策门（Phase B 必须先过）**：Bistro 原型的 Front-end + Combine + 方向光 GPU 合计 ≤ 现状 NativeSurface + 方向光（6.42 + 1.57 ms P95），且首完整材质时间下降 ≥ 50%。若 GPU 不过门，退回"保持融合 NativeSurface + NativeSurface 顺带输出 4 B 法线 + GI 延迟一帧消费 D"的保底接口。后者不解决编译墙，但不阻塞 GI。

### 8.2 GI 与 V6 的职责边界
- **GI 消费 V6 的现成产品**：VisibilityKey/Depth、reflection-depth 金字塔、TemporalSeed + previous identity、SurfacePayload 法线、VSM 页（太阳）、LocalLightWork 灯表、native GI 材质投影、ResourceAccounting / FrameGraph 生命周期。
- **GI 自己负责的只有**：世界 clipmap（占用 / 距离 / 表面体素 / radiance）与屏幕 probe/history。
- **V6 需调整的旧接口**：旧材质编号链（GpuMaterialStore → 实例列）；reflection-depth 提升为公共产品；GI 开关触发的启动模型分支（随 Surfel V2 删除）；`NativeSurfaceProfile` 中 `giGuide` 等隔离变体。

### 8.3 避免双生产链
- 不设 Surfel ↔ V3 运行时开关。新 GI 在隔离 owner 里达标后，**在同一个提交中**接管 `indirect-diffuse` 生产者，并删除 `engine/src/render/gi/surfel/**`、Surfel 专用 shader、`RendererCore` 中三处 GI 阻塞逻辑（`:823/:1023/:3426/:3860`）与 `surfelGi` 设置/API。
- 删除 `WorldRayScene`/BVH 前，先 `git grep` 确认无其他消费者；若仅 Surfel V2 使用，则同批删除。

---

## 9. 实施顺序、依赖与验收标准

阶段按依赖排列，不按旧 M 编号。每个阶段只在完成时做一次针对性验收，阶段内只做 L1/L2。

### Phase 0：基线与止损（3–4 天）
- **目标**：建立"完整产品"真实基线，停止无效投入。
- **范围**：
  1. 在 RTX 2060 SUPER（并保留 1650 Ti 分级）上，以 **master 实际默认档**测量 Bistro（无 GI）、Dungeon（Surfel balanced）、Sponza（integrated，含 Surfel）的 1080p 整帧 ABBA、启动时间与资源峰值。这是之后所有收益的唯一参照。
  2. 采集 VSM 每个 clip level 的候选/SAT/incidence 分布（固定 VG 发布重放），以及 VT 的 Range slot 服务/等待 trace。
  3. 清理 `.local/` worktree；修正 DevTools scope 名称；处理两个失效 lab（删除或迁移）。
- **完成标准**：完整产品基线报告入库（性能摘要页）；P4/P5 根因由数据确认或推翻。

### Phase A：V6 结构性收口（1–1.5 周，可与 Phase B 原型并行）
- **VSM**：
  - 预算单位从页改为 incidence（候选×页工作量），优先级沿用现有规则，超出部分顺延到后续帧。
  - 阴影 LOD 改为按 clip level 选择 cut，或按页分辨率限制（取决于 Phase 0 数据）。
  - `maximum_slope` 依据实测重新标定，或删除这一几乎无效的机制。
- **VT**：按 trace 结果允许跨 source/level 合批、调整批上限与 Range 并发；只有当 trace 证明逐页 SHA-256 在关键路径上时，才改为 chunk 级校验。
- **材质编号**：实例列改用 Native publication 编号，删除 GpuMaterialStore 及其 ABI。
- **正确性/画质约束**：VSM 顺延期间页面不得呈现错误阴影（保留旧页或 coarse 回退）；VT 不删细 mip。
- **完成标准**：Bistro 自然往返 GPU Union P95 ≤ 25 ms、峰值 ≤ 35 ms；VT 冷收敛 ≤ 12 s；VSM / VT oracle 全通过；`GpuMaterialStore` 零引用。

### Phase B：共享表面前端与光照合成（1.5–2 周）
- **范围**：§8.1。NativeSurface 拆为 Front-end（材质 bin）+ Lighting Combine（固定 PSO）；方向光改读 payload；reflection-depth 升为公共产品；`NativeSurfaceProfile` 中的光照轴移到 Combine PSO。
- **决策门**：先做 Bistro 原型（1 周内），按 §8.1 的门槛判断是否继续；不过门则采用保底接口并结束 Phase B。
- **约束**：输出与现状逐像素对照（同一 BRDF / VSM / IBL 数学），HDR 单一写者，Seed 语义不变。
- **完成标准**：首完整材质时间下降 ≥ 50%；Surface + 方向光 GPU 合计不劣于现状；全部 Native / SSSR / AO / Transparency oracle 通过。

### Phase C：GI V3 方案 S 重构（2–3 周，依赖 Phase B 的 payload 或保底接口）
- **删除**：GiVoxelStore 的 fragment/attachment/exact 分支、GiHybridQuery 的 exact bin 与多轮间接结构、GiScreenGuide、`nearest` 金字塔、Guide/Identity 历史、逐光源射线阴影。
- **新增/改造**：占用体素压缩、6 面 radiance、单 pass 距离场追踪、VSM / 灯表直接光、2×2 时间分摊 probe、缺支撑像素的体素回退。
- **保留**：M1 事务与容量准入、M2 投影与 native GI 材质、M3 field/DDA、M4 求解数学、M5 SH/滤波。
- **完成标准**：§7.3 全部门槛（隔离 1080p Sponza + Bistro）。

### Phase D：M6 原子切换（3–5 天）
- 同一提交：新 GI 接管 `indirect-diffuse`；删除 Surfel V2 全部 owner/shader/设置/API，以及 RendererCore 的 GI 阻塞逻辑（恢复 V6 视锥优先与 bootstrap）；迁移 Sponza / Dungeon 示例与 DevTools。
- **完成标准**：没有 GI 开关残留；GI 开启时首帧时间与无 GI 相同量级；全 oracle 与浏览器 Case 通过。

### Phase E：整机资格（约 1 周）
- RTX 2060 SUPER 8 GB：Bistro + Weather + OIT、Dungeon、Sponza、VG 压力，在默认档 + GI 下做 1080p ABBA 与长序列画质检查；1650 Ti 4 GB 作为分级档。
- **完成标准**：2060S 全效果 GPU Union P95 < 16.6 ms；零 WebGPU validation error；资源释放归零。

**测试纪律**：阶段内只做 typecheck + 定向 Node + 相关 oracle；整帧 ABBA 只在 Phase 0、A、B 门、C、E 各做一次；GPU 作业串行。

---

## 10. 最终建议（技术负责人四问）

**Q1：V6 还需要做多少工作？**
渲染算法层面已经收敛（M1/M3/M5 封板，M2 有效）。合理宣布"架构收敛"还差三件事：Phase 0 完整产品基线、Phase A（VSM 工作量预算 + 分级 LOD、VT 按 trace 修复、旧材质编号链删除）、Phase B（共享表面前端，或其保底接口）。合计约 3 周。其余事项（深度延迟扩展、VT copy 继续压缩、PSO 调度微调）全部停止。

**Q2：GI V3 保留还是重构？**
做一次"换表示、换组织、保留数学"的较大重构（方案 S）。大约保留 60% 代码（事务、投影、DDA、求解、SH/滤波），删除 exact 世界表示、Guide、自建金字塔、逐光源阴影射线。不推倒重来，也不按现状进入 M6。

**Q3：先后与并行关系**
- **必须先做**：Phase 0。没有完整产品基线，所有收益都不可归因。
- **可以并行**：Phase A 与 Phase B 原型；Phase C 的世界端（占用压缩、6 面 radiance、追踪）不依赖 Phase B，可以在 B 决策门期间开工。
- **必须在 C 之后**：Phase D 切换与 Surfel V2 删除。
- **可以等 GI 接入后再做**：天气/透明与 GI 的组合画质调优、低配档（方案 P）。

**Q4：最短路径**
每个阶段带一个硬决策门（Phase B 原型、方案 S 隔离门槛），不达标就采用预先写好的保底，不再开新一轮"微调循环"。同一个提交里完成切换与删除，杜绝双链；整帧测量只在阶段边界做。

---

## 附录 A：本次运行得到的源码数值 [源码·运行]

- `planGiV3Capacity(1920, 1080)`：
  - 默认配置：world 1135.5 MiB，view 599.0 MiB，合计 1734.5 MiB；probes 8160，screenRays 293,760。
  - Sponza 规划：world 1651.5 MiB，view 599.0 MiB，合计 2250.5 MiB。
  - 最大项：exception-surfaces 384、exception-radiance 256、history-identity 253.1、fragment-material-and-surface 192、history-depth-and-normal 189.8、surface-material 130、surface-radiance 130、voxel-fragments 128、exact-source reservation 128（MiB）。
- `nativeSurfaceDescriptor`（常量 baseColor/roughness/metallic 材质）生成的 WGSL：
  - 无物理太阳路径 89.2 KiB / 149 个函数；
  - sun+VSM 59.4 KiB / 103 个函数；
  - sun+VSM+local 71.2 KiB / 126 个函数；
  - 加 AO + Surfel GI 73.9 KiB / 128 个函数；
  - giGuide 变体 41.8 KiB / 71 个函数。
- 屏幕查询 cohort：`batchProbes = floor(65536 / 36) = 1820`（Sponza oracle 设置）→ 每帧 5 个 probe cohort + 1 个 receiver cohort，每个 cohort 16 轮（`queryRounds: 16`）。

## 附录 B：需要本地补采的证据清单 [待验证]

1. master 默认档 + Surfel V2 的 1080p 整帧与启动（Phase 0）。
2. VSM 按 clip level 的候选 / incidence 分布与单页最大工作量。
3. VT Range slot 服务 / 等待、认证路径耗时的逐请求 trace。
4. GI V3 当前实现的 1080p Sponza 每帧实际间接 dispatch 数，以及 Dawn 是否插入间接参数校验 pass。
5. Phase B 原型的寄存器压力与 GPU 时间（NativeSurface 拆分前后）。
6. Sponza 实际 SAT 占用体素数（用于修正方案 S 的显存估算）。
