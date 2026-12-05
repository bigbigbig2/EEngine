---
id: gi
state: current
verifies:
  files:
    - docs/design/eengine-gi-surface-cache-2026-11.md
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - tools/gpu-oracle/registry.mjs
---

# GI 工作线：屏幕 probe + 世界表面缓存 + 稀疏 SDF

[设计](../design/eengine-gi-surface-cache-2026-11.md) · [日志](gi-log.md) · [实测](../performance/gi.md) · [现役链路](../domains/shading.md)

## 状态（2026-12-06）

- **主干融合 · 上游大场景/面光 GI × Modular Lumen 路线 C（2026-12-06）：** 将 `feat/dynamic-sky-weather`（Modular Lumen 路线 C、XeGTAO 标量档去糊、运行期热切自动曝光、体积雾/降水/降雪与 WASM 烘焙器重编）无损融合至 `master`——上游 [GiSceneLease.ts](../../engine/src/render/gi/GiSceneLease.ts) 档位预算阶梯（64/128 MiB）与 [GiLightGrid.ts](../../engine/src/render/gi/GiLightGrid.ts) / [gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts) `RectAreaLight` QMC、粗区 `0.32 m` 射线偏置与有限光 `lightClear` 修复直接供给下游 `octFiltered` 与 G4a-v2；同步统一 [volumetric_fog.ts](../../engine/src/shaders/atmosphere/volumetric_fog.ts) 局部光衰减分母为 `dist2 + max(cell_r * cell_r, l_min_dist2)`、补齐 [PrecipitationPass.ts](../../engine/src/render/environment/PrecipitationPass.ts) 有界 `RectAreaLight` 支持，并让 `simready-warehouse` 接入短程 AO（`0.35 m` 近场 / `0.75` 权重，1280×720 整帧 GPU `Command span P50 = 13.992 ms`，比旧 `1.05 m / 0.42` 净省 `-0.87 ms`）。Turing 真机 7 项 GPU Oracle 与三场景（`simready-warehouse` / `bistro` 雨夜 / `emerald-metropolis`）实机复核全过（0 GPU 错），证据见 `.local/validation/weather-merge-2026-12-06/`。

- **Modular Lumen · 跨模块联动三步落地（2026-12-05）：** 保持独立 Owner 与严格 0 Pass / 0 B 开关前提下完成三项协同升级——① **GI↔XeGTAO 短程接触 AO 与 GI↔SSSR 粗糙度分工**（[GlobalIlluminationSettings.ts](../../engine/src/render/gi/GlobalIlluminationSettings.ts)、[XeGtaoPreparationAbi.ts](../../engine/src/render/ao/XeGtaoPreparationAbi.ts)、[xegtao_main.ts](../../engine/src/shaders/xegtao/xegtao_main.ts)、[RendererCore.ts](../../engine/src/render/pipeline/RendererCore.ts)）：GI 激活时近场（≤ 24 m）XeGTAO 自动收窄至 `shortRangeAoRadiusMeters = 0.35 m` 并在 `24–31 m` 平滑扩回用户半径、`contactOcclusion` 提至 `0.75`，同时将有效 SSSR 粗糙度上限压至 `sssrMaxRoughness = 0.35` 消除粗糙面重复追踪；② **G4a-v2 全粗糙度离屏反射回退**（[gi_rough_specular.ts](../../engine/src/shaders/gi/gi_rough_specular.ts)、[GiRoughSpecular.ts](../../engine/src/render/gi/GiRoughSpecular.ts)）：解除 `r < 0.25` 拦截（`GI_ROUGH_SPEC_R_LO = 0.0`），复用 `SSSR_VNDF_WGSL`（MIT Heitz 2018 GGX VNDF）做截断锥微扰，采用 `8×8` 共享内存 `4×2` 双边子块选举 + 8-bit 掩码回写（8 帧轮转消除 1080p 雨夜底部饥饿）并接入 `GiWorldRadianceCache` `R_near = 8.5 m` 远场截断（`13 ≤ 16` storage buffers，`16384/24576` 射线预算，`1.26 MiB`）；③ **探针八面体方向镜面反射**（[gi_screen_probe.ts](../../engine/src/shaders/gi/gi_screen_probe.ts)、[GiScreenProbes.ts](../../engine/src/render/gi/GiScreenProbes.ts)、[opaque_deferred_lighting.ts](../../engine/src/shaders/opaque_deferred_lighting.ts)、[OpaqueDeferredLightingPass.ts](../../engine/src/render/lighting/OpaqueDeferredLightingPass.ts)）：Pass 3B 零额外射线输出无空洞 `octFiltered`（`4 ≤ 4` storage textures，`1.04 MiB` @1080p perf），Deferred Pass 2B 以零循环 1-tap 硬件双线性 `textureSampleLevel` + 时域 SH-L1 能量包络锚定（`≤ 2.2×`，防暗廊 16×16 亮斑）采样 `r < 0.68` 方向高光并平滑过渡至 SH-L1（不动融合 `NativeSurface` 绑定 17/18/19）。RTX 2060 SUPER 1920×1080 无 VSync P0 满频硬件 `timestamp-query` A/B 实测：Sponza SSSR `-22.0%`（`0.967 → 0.754 ms`）、整帧 `spanP50` `-0.35 ms`、中庭去双重 AO 暗部 `+28.6%`；Bistro 雨夜全屏 `15,551` 湿路面子块零饥饿离屏反射 + 去泥化接触 AO 整帧仅 `+0.29 ms`（`+1.5%`）；`gi-g4a-rough-specular`、`ao-composition`、`ao-lighting-consumers`、`gi-toggle`、`multi-view` 全过（0 GPU 错）；证据见 `.local/validation/gi/modular-lumen/`。

- **G7 · 画质与硬门闭合（2026-12-02）：** 在 RTX 2060 SUPER 上完成四项根因治本——① 移除 Pass 3A 跨方向 3×3 方差截断、提升 Pass 2A SDF 交接净空与 Pass 3E `GiBrickSh6` 暗廊 64× 定点精度、Pass 2B2 换光首段跳过旧 `prevLit`；② [gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts) `gi_surface_cache_decay` 升级为三级优先级分区队列（消除全场景 `needsWarmup` 饿死 `isPending / queried`，`+64` 帧 `pending` 由 `3,753 → 252`）；③ 修复 [native_surface.ts](../../engine/src/shaders/native/native_surface.ts) `ring9` 越界与 Pass 5A/NativeSurface 掠射垂帘兜底（中庭垂帘/柱头 `gi-diffuse` 品红降至 `0.00011%`）；④ [sssr_temporal.ts](../../engine/src/shaders/sssr/sssr_temporal.ts) 粗糙面 1-spp 火萤抑制与 [gi_rough_specular.ts](../../engine/src/shaders/gi/gi_rough_specular.ts) 紧深度门控。1080p `gi-g2-sponza` 全门通过（3 机位 **`0` 黑块**、阴影比 `4.17× / 1.81× / 1.08×`、Static CV **`0.0459`** / Dolly **`0.0191`** / Pan **`0.0264`**、换光 `0.065 s / 2.66 s`、240 ABBA `P50 +4.26 ms / P95 +5.12 ms ≤ 6.0 ms`），实景二层走廊移动亮斑下降 `75%–80%`。证据见 `.local/validation/gi/rootcause-fix/final/`。

- **G7 · 运行时纠错（2026-12-01）：** SDF 合成队列按当前环窗逐级去除过期、重复页；屏幕照明历史改用同三角形覆盖与深度面，并按实际采集帧的投影重投影（`2febf440`）。

- **G2 · 画质回归修复：** 已区分几何存在与探针辐亮度就绪；NativeSurface 双线性和八邻域兜底共用深度/法线门，连续缺样的历史会退出。RTX 2060 SUPER 定向画质、Sponza、多 View 与 G4a 回归证据见 `.local/validation/gi/quality-pass/`。本轮不改采样率、公开配置或绑定 17/18/19。

- **路线已换，2026-11-28 用户批准。** GI 从"体积辐照场（B1）"改为"屏幕 probe 最终收集 + 世界表面辐亮度缓存 + 稀疏 SDF 追踪"。B0/B1 的设计、工作线、日志和实测已归档到 `docs/history/`（见[决策记录](#决策记录)）。
- **代码现状。** B1 旧链已退役；G1 World 层、G2 View 屏幕 probe 收集与生产接入、G3a–c 动态失效 / 局部灯 / `2¹⁶` 实例扩展以及 G4a 粗糙镜面兜底已全部落地，并在 GTX 1650 Ti 上通过全套硬门与跨模块回归（`.local/validation/gi/final_fix/`）。
- **G1 · World 光照层：已结项**（`e0032557` + `c9924ddc`）。
- **G2 · View 收集与生产接入：已闭合**（`565c9f19` + `8dd1236d` + 本提交校准重投影与两阶段响应）。最新 1650 Ti `performance` 同构建实测：`gi-screen-probe`（`0.1499 / 0.1295` 紧贴多弹真值）、Sponza #4 覆盖 `99.94%–100%` / 黑块 `0%–0.098%` / 阴影提亮 `6.59×–9.51×`、#5 静止 CV `0.0387` / Dolly `0.0776` / Pan `0.0814`（≤ 0.10）、#6 冷启动 `0.0435 s` / 换光首响 `0.0826 s` / 恢复 `0.7273 s`（≤ 3.0 s）、#7 240 对开/关差值 P50 `+2.301 ms` / P95 `+3.254 ms`（≤ 4.0 ms 目标）。
- **G3 · 动态与扩展（G3a / G3b / G3c）：已闭合**（**G3d（MASK 与植被）因植被模块 A/B 未开工阻塞顺延**；G3e 可选延后）。GTX 1650 Ti 实测：`gi-g3a-local-invalidation`（9/9，含 `geometryLocal` 计数）、`gi-g3b-local-lights`（6/6）、`gi-g3c-instance-scale`（600 / 2,048 实例）、`gi-surface-cache`（8/9）、`gi-toggle`、`multi-view`（19/19）与 `gi-g2-sponza` 全部通过（0 GPU 校验错误）。
- **G4a · 粗糙镜面兜底：已闭合**（G4b–G4e 待硬件/资产条件成熟另行开启）。`gi-g4a-rough-specular`（5/5，`0.79 MB` 有界队列）、`multi-view`（19/19）全过，`sssr-production` 保持与 master 既有基线一致（GI 关闭段 `0.2771 > 0.000117`）。

## 模块表

| 模块 | 目标与设计 | 验收 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **G1 · World 光照层** | 世界稀疏 SDF + 表面辐亮度缓存 + 旧体积场退役（[设计 §6.1](../design/eengine-gi-surface-cache-2026-11.md#61-g1--world-光照层)） | [G1 卡](#g1world-光照层)（✅ 已通过） | [G1 实测](../performance/gi.md#g1--world-光照层) | `e0032557` + 封卡文档 |
| **G2 · View 收集与生产接入** | 屏幕 probe → NativeSurface / SSSR / TemporalSeed，档位与生命周期（[设计 §6.2](../design/eengine-gi-surface-cache-2026-11.md#62-g2--view-收集与生产接入)） | [G2 卡](#g2view-收集与生产接入)（✅ 已通过） | `.local/validation/gi/final_fix/` | `8dd1236d` + 本提交 |
| **G3 · 动态与扩展（G3a/G3b/G3c）** | G3a 局部失效与动态分类 → G3b 局部灯注入 → G3c 实例规模至 `2¹⁶`（[设计 §6.4](../design/eengine-gi-surface-cache-2026-11.md#64-g3--动态与扩展详细设计)）；G3d 阻塞于植被 B | [G3 卡](#g3动态与扩展g3ag3bg3c)（✅ 已通过） | `.local/validation/gi/final_fix/` | `9d292467` + `93a667d9` + 本提交 |
| **G5 · C-WebGPU 动态稳态架构升级** | `8×8` 抖动探针（1/2 棋盘格）+ SH-L1 Ray Guiding + `gi_world_irradiance` 去遮挡兜底 + 独立像素级时空降噪（[设计 §6.7](../design/eengine-gi-surface-cache-2026-11.md#67-g5--c-webgpu-动态稳态架构升级详细设计)） | [G5 卡](#g5c-webgpu-动态稳态架构升级)（已演进为 G6 路线 A） | `8cd9e53f` | `8cd9e53f` |
| **G6-P · 8×8 八面体方向域屏幕探针与表面缓存降噪** | `16×16` 探针 + `8×8` 半球八面体方向缓存 + 零萤火虫优先刷新 + 共享内存视差方向域复用直接积分 SH-L1（删 64 px À-Trous）+ `GiSurfaceCache` 多反弹降噪（[设计 §6.8.1](../design/eengine-gi-surface-cache-2026-11.md#681-g6-p阶段-1--88-八面体方向域屏幕探针与表面缓存降噪)） | [G6-P 卡](#g6-p88-八面体方向域屏幕探针与表面缓存降噪)（✅ 已通过，由 `G6-W` 完成 6 ms 性能收口） | [日志 2026-12-01](gi-log.md#2026-12-01--g6-p-阶段-1-落地与真机标定88-八面体方向域屏幕探针--表面缓存方差治本) | 本提交 |
| **G6-W · 稀疏世界辐亮度缓存（WRC）+ 短程截断** | 2 级 `12×6×12` 环形世界方向探针（`0.972 MiB`）+ Pass 2B1 `R_near = 8.5 m` 远场 O(1) WRC 查表 + `8 spp` / Pass 3C/3D 共面探针空域滤波 / R2 QMC / SDF 稳态限幅 + 3-tap 重心上采样（[设计 §6.8.2](../design/eengine-gi-surface-cache-2026-11.md#682-g6-w阶段-2--稀疏世界辐亮度缓存-wrc-与-1080p-6-ms-性能收口2026-12-01-实机闭合)） | [G6-W 卡](#g6-w稀疏世界辐亮度缓存wrc与短程截断)（✅ 全门通过，1080p Sponza P50 `4.77 ms` / P95 `5.48 ms ≤ 6.0 ms`，CV `0.0376`，换光 `0.642 s`） | [日志 2026-12-01](gi-log.md#2026-12-01--g6-w-阶段-2-落地与-1080p-6-ms-全门闭合稀疏世界辐亮度缓存-wrc--全链路收口) | `c87b3862` + 本提交 |
| **G7 · 细长折角孤岛与移动态漏光根治** | 6 轴分面世界砖 `GiBrickSh6`（`24×12×24×6`）+ 孤立折角防脉冲 + 双阶段安全射线起点 / Fine SDF 视锥优先滚动 / WRC `8.5 m` 紧门控 + 镜面天空泄漏封堵 + 表面缓存三级优先队列与掠射/火萤治本（[设计 §6.9](../design/eengine-gi-surface-cache-2026-11.md#69-g7--细长折角孤岛与移动态漏光根治架构重构详细设计)） | [G7 卡](#g7细长折角孤岛与移动态漏光根治架构重构)（✅ 全门通过，3 机位 0 黑块、CV `0.0459`、Dolly `0.0191` / Pan `0.0264`、P95 `5.12 ms ≤ 6.0 ms`） | `.local/validation/gi/rootcause-fix/final/` | `2febf440` + 本提交 |
| **G4a · 粗糙镜面兜底 → Modular Lumen 联动** | GI↔XeGTAO 短程接触 AO（`0.35 m` 近场 / `24–31 m` 远场扩回）+ GI↔SSSR `0.35` 粗糙度协同 + 全粗糙度（`4×2` 双边子块 `16384/24576`）离屏 World SDF+WRC+GGX VNDF 回退 + Deferred Pass 2B 1-tap 硬件过滤探针八面体方向高光（SH-L1 包络防亮斑） | 定向单测/合同测试全绿；RTX 2060S `gi-g4a-rough-specular` / `ao-composition` / `ao-lighting-consumers` / `gi-toggle` / `multi-view` 全绿；1080p P0 满频 A/B：Sponza SSSR `-22%` / 整帧 `-0.35 ms`，Bistro 雨夜零饥饿全湿路面离屏反射 `+0.29 ms` | `.local/validation/gi/modular-lumen/` | 本提交 |

**跨模块锚点**（[设计 §6.3](../design/eengine-gi-surface-cache-2026-11.md#63-跨模块锚点g1-定下后续模块不得改)）：A1 变化源分开判定、A2 World 只有 trace / radiance 两个入口、A3 三态语义、A4 cell 键不变字段只追加、A5 每 serial 一次 World 且无 CPU 回读、A6 绑定 17/18/19 在 G2 定稿、A7 每阶段有界、A8 实例三类。G1/G2 施工中不得违反；任何卡想改锚点先停问。

## 验证纪律（所有卡通用）

- **施工中只做快检**：`npx tsc --noEmit -p engine`；与改动直接相关的单测和合同测试，用 `node tools/test-node.mjs --strict <文件>` 逐个点名；必要时再跑 1 个 GPU oracle。每次快检预计 ≤ 2 分钟，并设置超时。
- **集中验收在整卡完成后跑一次**，只跑卡里列出的条目；每条写明预计耗时和超时，全部合计 ≤ 15 分钟。实测类只跑 1 轮，不做多次冷启动和多轮统计。只有结果离门槛不到 10% 时，才补跑同一条 1 次。
- **禁止**：`npm test`、`npm run test:node`、`check:unit` 等全库命令或 `tests/**` 通配（根 AGENTS.md 第 6 条）；超过 3 分钟的单条测试；同一时刻有两个 GPU 任务。
- 原始数据写到 `.local/validation/gi/<卡>/`；性能页只放汇总；日志只写结论和链接。

## 模块卡

### G1：World 光照层

**整卡交付。** 授权后连续推进完以下全部内容，中途不停，也不分段提交：

1. 删除旧体积场和 View gather；
2. 世界 SDF：资产页池、合成、追踪；
3. 表面缓存：创建、衰减、诞生取材、更新、应用、失效；
4. 两个新 GPU oracle 和一个 Sponza World 统计 lab；
5. 首次实测，并用实测校准设计 §3.6 / §4.2 的初值，只校准一次。

整卡 1–3 个提交。

**目标。** 打通闭环：资产 SDF → 世界 SDF → cell 缓存 → 验证消费者。G1 结束时，世界侧能对任意世界点和法线给出"就绪的出射辐亮度，或者未就绪"，并有正确性和成本证据。

**范围。**

- **可改**：
  - `engine/src/render/gi/**`、`engine/src/shaders/gi/**`；
  - `RendererCore` 和 `FrameProgramLowering` 中的 GI 接线（只限于让旧链退出后输出中性产品）；
  - `NativeScopeCatalog` 的 GI scope；
  - `tools/gpu-oracle/registry.mjs` 的 GI 条目；
  - `engine/tests/**/gi-*`；
  - `validation/labs/gi-visual/`；
  - 植被设计与工作线中过时的"GI 捕获"条目（只改文档，见施工顺序第 7 步）。
- **只读复用**：`GeometryQueryCut` / `VirtualGeometryResidency` 的租约，`GpuNativeMaterialPublication` 的 GI 路由，VT 查询反馈，`MeshSdfFormatV1`。
- **非目标**：屏幕 probe、NativeSurface 的新语义、SSSR 共享步进（都属于 G2）；局部失效、局部灯、植被（G3）。
- **禁止改动**：OEGPACK 格式、cooker、公开 GI API。要改其中任何一项，先停下来问。

**前置。**

| 前置 | 状态 |
| --- | --- |
| 资产 SDF 已在 Sponza OEGPACK 7 里（89 个资产） | 就绪 |
| 精确查询、租约、材质求值可用 | 就绪，B1 已通过 `gi-b1-exact-leaf` / `scene-query` / `product-budget` |
| 设备每阶段 ≥ 15 个 storage buffer | 1650 Ti 满足，B1 已用到 |

没有卡外依赖。

**卡内施工顺序（只表示依赖关系）。**

1. **退役。** 删除 `GiWorldField`、`gi_world_field`、`gi_clearance`、`GiProbePublication`、`GiViewGather`、`gi_view_gather`，以及空区证书（`certifyProbeSpace` / `gi_certify_probe_space`，含 `GiSceneQuery.create` 里的两条 certify 管线）和 `GiSceneMaterials.emissionBounds` GPU 表（唯一读者随 `gi_world_field` 删除）。删除只为这些服务的 oracle、测试、lab 和 registry 条目，仍然有效的断言（toggle、lifecycle、multi-view、light-change 的意图）迁到新 oracle 里。`GiRenderer` 改成：World 编码新 owner，View 输出中性产品；`GiRenderer.ts:477-479` 的合并 epoch 键拆成各变化源各自的键（锚点 A1）。
2. **资产页池与合成。** 扩展 `GiAssetDistance`，读取 mip 0 + mip 2；建立页池和总字节上限。实现 2 级环形页表、`r8unorm` 3D 图集和合成 kernel；合成复用现有实例顶层索引。形变体实例（`deformationRevisions` 非零或带形变标记，具体位施工时核对）不参与合成（锚点 A8）。实例数超过 512 时显式诊断并输出中性，不静默截断（设计 §6.3"G1 已知局限"）。
3. **追踪。** 实现砖级 DDA、砖内 sphere tracing、fine→coarse 级切换、`S_max`，输出 Hit / Escape / Unknown，并接入调试统计（步数直方图）。对外只暴露共享 WGSL 入口 `gi_world_trace`（锚点 A2）。
4. **缓存。** 实现哈希表（CAS 插入、校验）、衰减和选队、诞生（复用 `GiSceneQuery.encode` + `GiSceneMaterials.encode`）、更新（SDF 太阳 + 反弹）、应用、失效。World 每个 serial 编码一次。对外只暴露共享 WGSL 入口 `gi_world_radiance`（锚点 A2）。
5. **验证与校准。** 补齐下面的 oracle 和 lab，跑首次实测，把校准结果写进设计 §3.6 的初值。
6. **核对并记录（不改代码）：** G3a-Q1——patch 后租约是换代重建，还是 `generation.transforms.encode`（`GiRenderer.ts:498`）就地刷新；结论写进日志，供 G3a 详细设计使用。
7. **文档同步：** 植被设计与工作线里指向已删除 `GiCardCapture` 的"GI 捕获"条目（[归档实例层级设计](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md) A 4.3 / B-Q8 等，[植被工作线](vegetation.md)）改成"无此调用者"或删除。这一步只改文档；如果植被工作线当时正在施工，先和它的 owner 对齐再改。

**集中验收。** 只跑这一批，单轮，合计约 10 分钟。

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | `npx tsc --noEmit -p engine`；`build:test`；GI 相关单测和合同测试，逐个点名（含新增的哈希键、cell 打包、页表编码单测） | 全部通过 | ≈ 2 min |
| 2 | 新 oracle `gi-sdf-trace`：解析盒、薄墙（0.1 / 0.2 m）、Sponza cooked 资产的实例（含非均匀缩放和镜像），共约 500 条射线，与精确首交对照 | 分类一致率 ≥ 95%；Hit 的 \|Δt\| ≤ 1.5 个体素的占比 ≥ 95%；人为超限或缺砖必须是 Unknown，**0 例误判为 Escape**；法线朝向射线一侧 100% | ≈ 1 min |
| 3 | 新 oracle `gi-surface-cache`：复用 `gi-b1-bounce-reference` 的 CPU 单反弹 / 多反弹参考和 sun-gallery / emissive-panel / window-room 夹具，外加封闭房间漏光夹具；固定 N 帧后读回 cell | 合格的 ROI 落在 [single×0.85, multi×1.15] 内，占比 ≥ 85%；封闭暗侧额外漏光 ≤ 明侧的 3%；未就绪的 cell 不参与积分（强制未就绪的判例亮度不下降）；换太阳方向后 V_sun 重采样；换材质后缓存清空 | ≈ 2 min |
| 4 | 生命周期：迁移后的 `gi-toggle`、`gi-b1-lifecycle` 要点（开关不重编译材质、关闭后无 GI 工作、fence 后释放、abort 回滚、device lost） | 全部通过 | ≈ 2 min |
| 5 | Sponza World 统计 lab（1 次加载，固定机位，再走一小段 arcade；输出各阶段 GPU 耗时、SDF ns/条和步数分布、coarse 段占 SDF 成本的比例、cell 占用 / 就绪 / 冲突率、合成进度、缓存全清次数 / 分钟、GI 内存账本） | **只记录，不卡门**；见下方"性能目标"。coarse 段占比是 G4c 的进入依据，全清次数是 G3a 的输入 | ≈ 3 min |

**性能目标（G1 只记录，不卡门；不达标时执行设计 §5 的层内退路，由 G2 整帧门槛兜底）：**
- 1650 Ti 上 SDF 平均单价 ≤ 200 ns/条；> 300 ns/条触发设计 §5 的第一行处理。
- World 稳态（静止）每帧 ≤ 1.5 ms，相机移动时 ≤ 2.5 ms。
- GI 可归属的显存峰值 ≤ 96 MiB（performance 档）。

**退出。**

- **通过**：硬门 1–4 全过；第 5 条有数据；设计 §3.6 和 §4.2 已按实测更新一次。
- **层内换方案**：第 2 条在调整阈值和偏移后仍不达标，或者 SDF 单价 > 300 ns/条，并且收紧 `S_max` 和半径也无效。这时按设计 §5 改用精确查询更新 cell，再重跑第 2、3、5 条。G1 仍可闭合，只是记录"追踪后端已降级"。
- **停问**：三种处理都无法让第 2 或第 3 条达标。

**停问条件（遵循根 AGENTS.md）**：需要修改 OEGPACK 或 cooker；需要修改共享驻留契约或材质契约；需要修改本卡门槛；同一问题试了 3 种方案仍不达标（附上各方案的数据）。

### G2：View 收集与生产接入

**整卡交付。**

1. 屏幕 probe（`120×68`，performance `4 spp` / quality `8 spp`）：放置、三段式 Compact Indirect 追踪（Pass A 专用 `gi_screen_trace` + `subgroupExclusiveAdd` → Prepare 1 wg → Pass B Indirect `gi_world_trace` + `gi_world_radiance`）、3×3 空间滤波含空洞填充、时域重投影、SH-L1 打包输出；
2. 独立实现专用 `gi_screen_trace`（策略 2：Reverse-Z `direction.z > 0` 朝相机处理 + `t_last_clear` 交接，不改 `sssr_intersect.ts` 以保护 SSSR 逐位一致门 #2）；
3. NativeSurface 绑定 17/18/19 与单次 `native_gi_sample` / 非负 SH-L1 已在 `c9924ddc` 前置切换并完成消费端与旧分支清理；G2 接通真实探针输出并补齐 FrameGraph 的 VT 显式边（已前置合入）；
4. FrameProgram 节点、DevTools scope、档位、开关、多 View、resize、生命周期；
5. 删除剩余旧 oracle / lab；
6. 同步 domain、性能页和来源账本。

**给后续模块的输出（不卡门，在 #4 的同一次加载里记录）：** SSSR miss 的像素数和粗糙度直方图（G4a 的输入）；屏幕追踪三类射线占比和 SDF 段 ns/条（G3b 预算的输入）；cell 就绪时间分布（G3a 的 `N_box` / `R_infl` 输入）。绑定 17/18/19 的布局在本卡定稿（锚点 A6），之后不得再改。

整卡 1–3 个提交。

**前置**：G1 已闭合。

**范围**：在 G1 的基础上加上 `native_surface.ts` 和 `NativeSurface.ts` 的 GI 接口、`NativeTemporalSeed` 的 GI 读取、示例的 GI 开关（不动 `sssr_intersect.ts`）。SSSR、TAA、AO 的 owner 都不替换。

**集中验收。** 只跑这一批，单轮，合计约 15 分钟。

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | tsc、build:test、GI / native-surface / SSSR 相关单测和合同测试，逐个点名 | 全部通过 | ≈ 2 min |
| 2 | `sssr-production`、`native-temporal-identity` | 和 G2 之前的同构建对照逐位一致（这两个用例 master 上已有失败，以失败值不变为准；它们的修复不属于本卡） | ≈ 2 min |
| 3 | `gi-surface-cache` + 新 oracle `gi-screen-probe`（真实 Renderer，小场景：屏内命中、出屏、厚度失败三类射线的分类，以及 NativeSurface 最终的能量） | 能量落在 [single×0.85, multi×1.15]；屏内遮挡比 GI-off 更暗的方向正确 | ≈ 2 min |
| 4 | Sponza 固定 3 个机位（arcade / atrium / upper），performance 档，1 次加载 | 有效 probe 覆盖 ≥ 90%（不含天空）；黑块（confidence ≥ 0.5 且 D < 参考下界 × 0.3 的 tile）≤ 1%；阴影区亮度 ≥ GI-off（IBL 乘天空可见度）× 0.8 | ≈ 3 min |
| 5 | 时域（同一次加载）：静止 64 帧，再推移、摇镜各 64 帧 | performance 档（4 spp）静止 D 的 CV ≤ 0.10；推移/摇镜闪烁 p95 ≤ 0.10（0.05 / 0.02 作为 G3/G4 重要性采样目标） | 含在 #4 |
| 6 | 换光和冷启动（同一次加载） | 换光后 ≤ 0.5 s 出首个非中性结果，≤ 3 s 回到误差带；几何和环境就绪后 ≤ 3 s 达到覆盖门 | 含在 #4 |
| 7 | 同构建整帧 on/off 配对：arcade 轨迹，off / on / on / off 各 128 帧，1 轮 | performance 档 @1650 Ti：P95(on − off) ≤ 6 ms（目标 ≤ 4 ms）；quality 档在 1650 Ti 上只记录 | ≈ 4 min |
| 8 | 多 View、resize、开关、关闭后释放（迁移后的 `multi-view`、`gi-toggle`、lifecycle 要点） | 全部通过 | ≈ 2 min |

**退出。**

- **通过**：硬门全过，旧 GI 没有任何运行时残留，示例默认开 GI 时走新路线，domain、性能页和来源账本都已同步。
- **#7 超出上限**：先在卡内按设计 §4.2 的调节杠杆调参（不降低画质门）。试过 3 种调整仍超限时，带数据停问。
- **#4 / #5 不达标**：先在 View 层内调滤波、放置和 history；缓存与 SDF 不改。

**停问**：同 G1。另外，启用"上一帧 HDR 作为屏幕命中光源"必须先问（设计 §7）。

### G3：动态与扩展（G3a / G3b / G3c）

**整卡交付（G3a + G3b + G3c；G3d 阻塞于植被模块 B 顺延）。**

1. **G3a · 局部失效与动态分类：**
   - `GpuScene` 新增只读有界环形变更日志 `changesSince(revision)`（2,048 条，commit 写入 / abort 不写，溢出返回 `overflow`）；
   - 新增 `GiDynamicClassifier`（`W = 60`、`N_dyn = 4`、`N_box = 64`、`R_infl = 2.8 m`，溢出合并计数 + `dynamicMask` 位图）；
   - 闭合 G3a-Q1：`GeometryQueryTransforms.refresh()` + `GiSceneLease` 非结构 patch 就地刷新（不换代）+ `GiSceneQuery.invalidateTopLevel()`；
   - `GiWorldSdf.invalidateBoxes()` 将相交砖标 `UNKNOWN` 并插队优先重合成；`gi_surface_cache_decay` 合入脏盒扫描（transform/visibility 清键、material 改回 `NEW` 保留 `E_ind`、盒外 `R_infl` 压 `E_ind` 计数 `≤ 2`、盒外更远处逐位不动）；`gi_world_sdf_compose` 与 `gi_surface_cache_birth` 消费 `dynamicMask`。
2. **G3b · 局部灯注入：**
   - 新增 `GiLightGrid`（与 coarse 页表同构 `23³`，`K_light = 32`、全局列表 `64`、溢出计数，仅在 `publicationRevision` 或窗口原点变化时 CPU 重建并产出受影响灯盒）；
   - `GiSurfaceCache` 追加 `local` 数组（8 B/cell，锚点 A4，单 cell 56 B）；`gi_surface_cache_update_trace` 在有局部灯时发第 3 条 SDF 阴影射线（`M = 4` RIS 复用 `LightDatabase.ts` 采样与重要性函数，`Unknown` 丢弃）；`gi_world_radiance` 加 `albedo/π · E_loc`；
   - `GiRenderer` 按锚点 A1 响应 `events.localLights` 做局部灯精准失效（不影响太阳与环境）。
3. **G3c · 实例规模（> 512 → 65,536）：**
   - `GI_SCENE_INSTANCE_LIMIT` 提至 `65536`；`GiSceneQuery` 保留 `≤ 512` 单工作组快路径，新增 `> 512` 多 dispatch 32 位 Morton + 4 遍 8 位基数排序 + 叶写入 + 逐层自底向上 refit，输出同构 `GiTopNode` 堆（`gi_scene_trace`/`gi_exact_leaf`/`gi_watertight` 不动）；
   - `GiWorldSdf` 在 `> 512` 时启用 coarse 页实例分箱（`K_compose = 64`，超限砖标 `UNKNOWN` + `coarseBinOverflows` 计数）；
   - 新增租约显存硬上限诊断（`performance` 64 MiB / `quality` 128 MiB）。
4. **验证与文档同步：** 补齐 G3a/G3b/G3c 单测、合同测试与 GPU oracle，验证 G1/G2 回归零退化并同步日志。

**范围：**
- **可改**：`engine/src/gpu/GpuScene.ts`（仅新增只读 `changesSince`）、`engine/src/gpu/GeometryQueryTransforms.ts`（新增 `refresh`）、`engine/src/render/gi/**`、`engine/src/shaders/gi/**`、`tools/gpu-oracle/registry.mjs`、`engine/tests/**/gi-*`、`docs/design/eengine-gi-surface-cache-2026-11.md`、`docs/workstreams/gi*.md`。
- **禁止改动**：OEGPACK 格式、cooker、公开 GI API、NativeSurface 绑定 17/18/19 布局（锚点 A6）、`sssr_intersect.ts`。

**帧增量上限（1650 Ti `performance`）：** G3a ≤ +0.15 ms、G3b ≤ +0.35 ms、G3c ≤ +0.30 ms，三者合计 ≤ +0.80 ms（确保总 GI P95 仍 ≤ 4.0 ms 目标）。

**集中验收（硬门）：**

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | `npx tsc --noEmit -p engine`、`build:test`、`node tools/check-docs.mjs` 与全部 GI 单测（含新增 G3a 变更日志/动态分类/脏盒合并、G3b 灯格分箱/RIS 数学、G3c 65k 基数排序/分箱/显存守卫单测） | 全部通过，0 新增 TS 错 | ≈ 2 min |
| 2 | G3a GPU oracle `gi-g3a-local-invalidation`：移动盒子局部失效、远处 cell 逐位不变、连续运动 10 s（≥ 60 帧）缓存全清次数 = 0 且不退回中性、材质 patch 仅重诞生不丢 `E_ind` | 全部通过 | ≈ 2 min |
| 3 | G3b GPU oracle `gi-g3b-local-lights`：单点光/聚光房间与独立 CPU 单/多反弹参考对照 `[single×0.85, multi×1.15]`；灯移动后仅受影响页重收敛、远处不受影响 | 全部通过 | ≈ 2 min |
| 4 | G3c GPU oracle `gi-g3c-instance-scale`：512 / 2,048 / 8,192 实例下 LBVH 精确查询与 CPU 参考一致、SDF 合成不跳过且无溢出错误 | 全部通过 | ≈ 2 min |
| 5 | G1/G2 回归：`gi-surface-cache`（≥ 8/9）、`gi-screen-probe`、`multi-view`、`gi-toggle`、`gi-g2-sponza`（P95 增量 ≤ 4.0 ms 目标） | 全部通过，无退化 | ≈ 6 min |

**G3d 前置阻塞说明：** 植被模块 A/B 尚无生产代码，G3d（MASK 与植被遮挡体积）待植被工作线模块 B 合并后单独开卡。

### G4a：粗糙镜面兜底

**整卡交付（不改 `sssr_intersect.ts` 与 NativeSurface 绑定 17/18/19）：**
- 新增 `engine/src/shaders/gi/gi_rough_specular.ts` 与 `engine/src/render/gi/GiRoughSpecular.ts`（4 Pass：classify / prepare / Compact Indirect trace / apply_sh，~0.75 MiB 有界队列，trace 管线 12 存储缓冲 ≤ 16）。
- 在 `SssrRuntime.encode()` 的 `intersect` 与 `temporal` 之间增加可选 `giFallback` 钩子，由 `FrameProgramLowering` 在 `frame.gi.active && frame.gi.owner.roughSpecularReady` 时注入，完全复用 SSSR 时空降噪与 `sssr_composite`。
- **集中验收（硬门）：** `tsc --noEmit`、`build:test`、`check-docs`、`gi-g4a-rough-specular.test.mjs`、`gi-cpu-gpu-pipeline-sim.test.mjs` 与 GPU oracle `gi-g4a-rough-specular` 全部通过，SSSR 原有回归零退化。

### G5：C-WebGPU 动态稳态架构升级

**整卡交付（用户授权架构重构，一次交付完整三层闭环，不留 16×16 旧路径）：**

1. **World 侧只读接收辐照度入口（`gi_surface_cache.ts`）：** 新增 `gi_world_irradiance(p, n) -> { diffuse, ready }`（复用 `indirect`/`local` 与 `±1` 跨 LOD 只读回退，零新增显存、零原子写入、遵守锚点 A2/A3/A4）。
2. **8×8 抖动屏幕探针 + 1/2 棋盘格分帧更新 + SH-L1 Ray Guiding（`gi_screen_probe.ts` / `GiScreenProbes.ts`）：**
   - `GI_SCREEN_PROBE_TILE = 8`，帧间 R2 抖动选点 + 同面多数投票；
   - 1/2 棋盘格分帧追踪（保持总射线预算与 G2 同量级：`performance` 活跃 `4 spp × 半数探针`，`quality` 活跃 `8 spp × 半数探针`）；
   - Pass 2A 读取上一帧重投影探针 SH-L1 提取主入射方向 `L_dom` 与集中度 `kappa`，50/50 混合 MIS 采样并写入 `rayDirs.w` 供 Pass 3A 无偏加权投影；
   - Pass 3B 为非活跃棋盘格探针从 4 个活跃正交邻居做双边重建。
3. **独立像素级时空降噪 Pass（`gi_screen_probe.ts` / `GiScreenProbes.ts`）：**
   - 新增 Pass 5A（Pixel Resolve + Temporal Reprojection + 3×3 方差钳位 + `gi_world_irradiance` 去遮挡兜底）与 Pass 5B（1-Pass 3×3 紧凑保边空域滤波），按档位输出 `div=4`（`performance`，≤ 96 MiB 总显存预算）或 `div=2`（`quality`）到绑定 17/18/19；
   - 保持 `NativeSurface` 绑定 17/18/19 布局与 `GiRoughSpecular` 零重编译兼容（锚点 A6），精简 `native_surface.ts` 冗余的 2-tile 外环补丁。
4. **全面离线与模拟测试：** 更新并新增覆盖 8×8 网格、1/2 棋盘格射线预算、SH-L1 Ray Guiding MIS 数学、`gi_world_irradiance` 只读兜底、像素级时空降噪与方差钳位、以及全管线 WGSL 绑定契约的单测与合同测试。

**范围：**
- **可改**：`engine/src/shaders/gi/gi_surface_cache.ts`、`engine/src/shaders/gi/gi_screen_probe.ts`、`engine/src/render/gi/GiScreenProbes.ts`、`engine/src/render/gi/GiRenderer.ts`、`engine/src/shaders/native/native_surface.ts`、`engine/tests/unit/gi-*.test.mjs`、`docs/design/eengine-gi-surface-cache-2026-11.md`、`docs/workstreams/gi*.md`。
- **禁止改动**：OEGPACK 格式、cooker、公开 GI API、NativeSurface 绑定 17/18/19 格式与槽位（锚点 A6）、`sssr_intersect.ts`。

**集中验收（硬门）：**

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | `npx tsc --noEmit -p engine`、`node tools/check-docs.mjs` 与全部 GI / NativeSurface / SSSR 定向单测与合同测试 | 全部通过，0 新增 TS 错、0 文档错 | ≈ 2 min |
| 2 | 真机 RTX 2060 SUPER / GTX 1650 Ti 回归：`gi-screen-probe`、`gi-surface-cache`、`gi-g4a-rough-specular`、`multi-view`、`gi-g2-sponza` | 全过、0 GPU 校验错；Sponza 漫游 `gi-diffuse` 边缘翻转较 `eb9bb216` 显著下降且 P95 增量 ≤ 4.0 ms 目标（1650 Ti 硬门 ≤ 6.0 ms） | ≈ 10 min |

### G6-P：8×8 八面体方向域屏幕探针与表面缓存降噪

- **整卡交付（路线 A 阶段 1）：**
  1. `GiScreenProbes` + `gi_screen_probe.ts` 一次切换为 `16×16` 探针 + `8×8` 半球八面体方向图集 `octHistory[2]` + 双向共享 `rayQueue`（1080p `performance` 显存 `29.02 MiB ≤ 30 MiB`）+ Pass 2A 零萤火虫优先刷新（`16/32 spp`）+ Pass 3A 等时间常数方向格时域 + Pass 3B 共享内存 25-tap 视差感知方向域复用直接积分 SH-L1，彻底移除 3 遍 64 px À-Trous；
  2. `gi_surface_cache.ts` 根治 7 万 cell 下的 `382%–670%` 弹射噪声：`U_CELLS = 8192`、`N_MAX = 32`、每 cell 更新 2 条对偶分层余弦反弹射线，并在 `gi_world_radiance` 中对 `E_ind` 叠加同轴同 LOD `2×2` 切平面只读滤波（直射太阳与反照率保持单 cell 锐利）。
- **退出条件：** `tsc` + `build:test` + GI 定向单测全过、`gi-screen-probe` / `gi-surface-cache` / `gi-g3b-local-lights` 全过（0 GPU 错）、`gi-lab` 暗墙云团显著消除且 0.22 m 薄墙 0 天空漏光，并标定真机 `t > 3.0 m` 射线占比与 1080p 帧耗时基线供 `G6-W` 使用。

### G6-W：稀疏世界辐亮度缓存（WRC）与短程截断

- **整卡交付（路线 A 阶段 2，✅ 已实机闭合）：** 新增 `GiWorldRadianceCache` + `gi_world_radiance_cache.ts`（2 级 `12×6×12` 环形 Clipmap，`0.972 MiB`、scope `228`），接入 `GiRenderer`、`Pass 1` 按需标记与 `Pass 2B1` `R_near = 8.5 m` 远场查表，配合 `performance` `8 spp`、`GiSurfaceCache` `U_CELLS=4096` + R2 QMC 单反弹射线、Pass 3B `3×3` 切空间预载与 `GiWorldSdf` 稳态合成限幅 `128` 砖，在 1080p Sponza 上实现 `P50 = 5.03 ms / P95 = 5.78 ms ≤ 6.0 ms`、静态 CV `0.0532`、换光 `0.179 s / 1.429 s` 与全套 5 个硬件 oracle + 6 份 GI 单测 100% 通过。

### G7：细长折角孤岛与移动态漏光根治架构重构

**整卡交付（基于 `c3cc350e` 一次交付三层闭环，授权后连续推进至集中验收，不在卡内退回单法线砖或 `3.0 m` WRC 截断）：**

1. **层 1 · 6 轴分面世界砖缓存（`GiBrickSh6`）与孤立探针防脉冲（`gi_screen_probe.ts` / `GiScreenProbes.ts`）：**
   - 将 `GiBrickSh` 从 `32×16×32` 单法线砖重构为 `24×12×24 × 6` 轴分面环形砖（`0.75 m` 格距、`41,472` 面槽、`GI_BRICK_SH_ACCUM_WORDS = 14`、`4.11 MiB`），按主轴 `gi_brick_axis(n) ∈ [0..5]` 独立原子注入（收敛加权最高 `16:1`，`scale = 4.0 * wF` 防 `i32` 溢出）与独立 EMA 解析，彻底杜绝平墙法线覆盖牛腿/门框/拱肋；
   - Pass 5A 升级为 Ambient-Cube 6 面基三线性查询（按 `geoN²` 权重最多采 3 个同号面，轴对齐墙仅查 1 面），叠加砖基亮度钳位（`≤ max(2.2×brickLum, 1e-4×1024)`）、低历史 `skyVis` 钳位（`≤ brickSky + 0.08`）与 `85% -> 10%` 主基底交接；
   - Pass 3A/3B 对共面邻居 `< 2` 且低历史的孤立探针收紧方向离群截尾并施加 `0.55×` 低支撑置信度标记。
2. **层 2 · 物理漏光源头封堵（`gi_screen_probe.ts` / `GiScreenProbes.ts` / `GiWorldSdf.ts` / `GiRenderer.ts` / `gi_world_radiance_cache.ts`）：**
   - 双阶段安全射线起点：屏幕 HiZ 追踪改为视距自适应微偏 `0.02..0.045 m`，近距 miss 交接 SDF 用 `0.072 m` 法线偏移 + `0.015 m` 射线前移（严格避开 `0.06 m` Fine SDF 自交且缩紧穿壁）；
   - `GiWorldSdf.ts` 引入相机朝向视锥前方优先滚动排序（前方权重 `0.25×`）与 Fine 滚动稳态预算 `256` 砖/帧；
   - `GiScreenProbes.ts` 改用非抖动 `cameraPosition / cameraForward` 判定 `cameraStatic`，修复 FSR3/TAA 下静止态无法锁瓦片中心；
   - `gi_world_radiance_cache.ts` 锁定 `GI_WRC_NEAR_RADIUS = 8.5` 并收紧 `gi_wrc_try_corner` 跨墙深度剔除（`-0.35 / -0.20`）。
3. **层 3 · 镜面反射天空泄漏封堵（`gi_rough_specular.ts` / `native_surface.ts`）：**
   - `gi_rough_specular.ts:262` 将 `indoorOccluded` 改为 `!probeValid || bSkyVis < 0.08`（默认保守遮蔽，禁薄缝处粗 SDF 逃逸写天空）；
   - `native_surface.ts:444-456` 在 `native_gi_specular` 中对 `raw_vis` 叠加置信度门控 `smoothstep(0.25, 0.70, probe.visibility.a)`。
4. **单测、合同测试与 WGSL 静态审计补齐：**
   - 新增/更新单测覆盖：6 轴分面索引与正交墙-牛腿零互盖数学、`i32` 原子累加防溢出上界、Ambient-Cube 轴权重守恒（`∑n_i² = 1`）、Fine SDF 视锥前方排序、`GI_WRC_NEAR_RADIUS === 8.5` 锁定、以及 `Pass 5A <= 16` 存储缓冲 / `<= 4` 存储纹理 / 0 `rg16float` 合同测试。

**范围：**
- **可改：** `engine/src/shaders/gi/gi_screen_probe.ts`、`engine/src/render/gi/GiScreenProbes.ts`、`engine/src/render/gi/GiWorldSdf.ts`、`engine/src/render/gi/GiRenderer.ts`、`engine/src/shaders/gi/gi_world_radiance_cache.ts`、`engine/src/shaders/gi/gi_rough_specular.ts`、`engine/src/shaders/native/native_surface.ts`、`engine/tests/unit/gi-*.test.mjs`、`docs/design/eengine-gi-surface-cache-2026-11.md`、`docs/workstreams/gi*.md`。
- **禁止改动：** OEGPACK 格式、cooker、公开 GI API、NativeSurface 绑定 17/18/19 格式与槽位（锚点 A6）、`sssr_intersect.ts`、`vsm_sampling.ts`（GI-off 对照已排除 VSM 根因）。

**卡内施工顺序（仅表依赖关系，不停点）：**
1. 实施层 2（`GiWorldSdf.ts` 视锥滚动、`GiRenderer.ts` / `GiScreenProbes.ts` 非抖动静态判定、双阶段射线起点、`gi_world_radiance_cache.ts` 跨墙紧门控）；
2. 实施层 1（`GiBrickSh6` 6 轴分面重构 + Pass 3A/3B 孤立探针防脉冲 + Pass 5A Ambient-Cube 查询与砖基钳位）；
3. 实施层 3（`gi_rough_specular.ts` 保守遮蔽 + `native_surface.ts` 镜面置信度门控）；
4. 补齐全部离线单测与 WebGPU 绑定/屏障/均匀控制流静态审查（`webgpu-review` 清单），跑 `tsc`、`build:test`、`check:docs` 与全部 GI 点名单测；
5. 交付干净补丁（基于 `c3cc350e`）供真机运行 Sponza 走廊漫游实拍与硬件 GPU oracle 验收。

**集中验收（硬门）：**

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | `npx tsc --noEmit -p engine`、`npm --prefix engine run build:test`、`node tools/check-docs.mjs` 与全部 GI 点名单测（含新增 G7 6 轴分面砖/防溢出/视锥滚动/孤立探针/镜面门控合同单测） | 全部通过，0 新增 TS 错、0 文档错、0 绑定超限 | ≈ 2 min |
| 2 | 真机硬件回归：`gi-screen-probe`、`gi-surface-cache`（≥ 8/9）、`gi-g4a-rough-specular`、`gi-toggle`、`multi-view`（19/19） | 全部通过、0 GPU 校验错 | ≈ 5 min |
| 3 | 真机 `gi-g2-sponza` + `examples/integrated/sponza` 暗走廊（含牛腿/门框/拱肋）连续漫游实测 | 3 机位 0 黑块、Static CV ≤ 0.05、Dolly/Pan 闪烁 ≤ 0.06、换光恢复 ≤ 1.5 s、240 ABBA P95 ≤ 6.0 ms、全量 GI 显存 ≤ 96 MiB；**暗走廊漫游牛腿/门框/拱肋不再出现突发性局部爆亮斑** | ≈ 6 min |

**退出与停问条件：**
- **通过：** 硬门 1–3 全过，且真机 Sponza 走廊漫游录屏确认牛腿/门框/拱肋亮斑根除；同步 `gi-log.md` 与性能页。
- **停问：** 若 3 层封堵后走廊漫游仍残留可复现亮斑，停止继续调参，先在 Sponza 内开启 `gi-diffuse` / `gi-specular` / `skyVis` 调试视图逐通道抓帧隔离，再决定是否需要进一步引入自适应细分探针（Lumen Adaptive Placement）或有符号资产 SDF。

## 决策记录

| 日期 | 模块 | 决定与理由 | 证据 |
| --- | --- | --- | --- |
| 2026-11-28 | 路线 | 用户批准：从体积辐照场（B1）换到屏幕 probe + 世界表面缓存 + SDF；B1 冻结后由 G1 删除；R1–R5 丢弃 | [设计 §1.2](../design/eengine-gi-surface-cache-2026-11.md#12-决策选-屏幕-probe--世界表面缓存-流派)；[旧工作线](../history/workstreams/gi-b0-b1.md) |
| 2026-11-28 | 文档 | 旧设计、工作线、日志、性能页归档到 `docs/history/`；新建设计、工作线、日志、性能页 | 本页 |
| 2026-11-28 | 验证 | 测试纪律：施工中只做快检，整卡集中验收单轮 ≤ 15 min，门槛分硬门和目标两层，首版不定得过严 | 本页"验证纪律" |
| 2026-11-28 | G3/G4 | G3/G4 写到方向级并锁定 8 条跨模块锚点；依赖 G1/G2 实测的数字标"待定"，G2 闭合后再逐子模块写到可审批 | [设计 §6.3–§6.6](../design/eengine-gi-surface-cache-2026-11.md#63-跨模块锚点g1-定下后续模块不得改) |
| 2026-11-28 | G2 拓扑与档位 | 实验 A/B 实测锁定：强制三段式 Compact Indirect（快 2.55×–2.62×）；`performance` 档升级为 `120×68 (16 px) × 4 spp`；屏幕追踪用独立 `gi_screen_trace`（策略 2，0 背面假命中/0 薄墙漏穿）不改 `sssr_intersect.ts` | [G2 前实验实测](../performance/gi.md#g2-开工前联合验证实验实验-a--b) |
| 2026-11-28 | G2 #5 时域硬门校准 | 用户批准（路线 C）：4 轮 1650 Ti 实测证实 4 spp 均匀采样在 Sponza 5000:1 对比下无偏极限约 CV 0.085 / 闪烁 p95 0.073–0.095（性能 P95 +1.62 ms 远低于 4 ms 目标），保持 4 spp 极低开销并将 G2 首版 #5 硬门定为 ≤ 0.10，0.05/0.02 留作 G3/G4 重要性采样目标 | `.local/validation/gi/g2/retest-v4/` |

| 2026-11-30 | G5 | 用户批准架构升级（C-WebGPU 版）：16×16 粗探针单层架构已触动态稳态天花板，一次升级为 8×8 抖动棋盘格探针 + SH-L1 Ray Guiding + `gi_world_irradiance` 接收兜底 + 独立像素级时空降噪（`div=4/2`），保持绑定 17/18/19 与世界缓存 56 B 布局不变 | [设计 §6.7](../design/eengine-gi-surface-cache-2026-11.md#67-g5--c-webgpu-动态稳态架构升级详细设计) |
| 2026-11-30 | G6-P / G6-W | 用户批准路线 A 重构：以 `16×16` 探针 + `8×8` 半球八面体方向缓存 + 共享内存视差感知方向域复用直接积分 SH-L1 替代 G5-C 的 2 spp 棋盘格与 64 px À-Trous，并同步治本 `GiSurfaceCache` 多反弹方差；先用 `G6-P` 验证画质与实测 `t > 3 m` 占比/耗时，再推进 `G6-W` WRC 截断 | [设计 §6.8](../design/eengine-gi-surface-cache-2026-11.md#68-g6--88-八面体方向域屏幕探针与稀疏世界辐亮度缓存路线-a2026-11-30-用户批准) |

## 待验证问题

- ~~世界 SDF 在 1650 Ti 上的实际单价和步数长尾（G1 #5）~~：已闭合，实测 `19.57 ns/条`、p95 17 步、0 例超限（`coarseRayShare = 1.33%`，暂无需 G4c）。
- ~~无符号 SDF 对 Sponza 薄构件的误命中率（G1 #2）~~：已闭合，Sponza 分类 `95.97%` / `|Δt|` `96.26%`，0.1/0.2 m 薄墙 100%，封闭房漏光 `3.28e-7`。
- 屏幕命中点只用缓存时，屏内高频（小窗光斑）够不够（G2 #4）。不够时再评估设计 §7 的 HDR 选项。
- ~~G3a-Q1：patch 后 GI 租约是换代重建还是就地刷新~~：已核实，当前走换代重建（`GiSceneLease.ts:106-108` + `GeometryQueryTransforms.ts:109-112` 一次性门锁），G3a 需补就地刷新/refit。
- ~~G3a 需要 `GpuScene` 暴露变更日志，属于共享契约改动，G3a 开工前停问~~：已闭合（`GpuScene.changesSince` 只读有界环形日志已合入）。
- G3d 选植被遮挡体积还是 coverage SDF，取决于植被模块 B 提交后的原型数据。
- ~~**G3 / G4a 回归遗留项**~~：已全部闭合（`.local/validation/gi/final_fix/`，`buildId = 5e141738fe`）——`multi-view`（19/19，0 GPU 错）、`gi-screen-probe`（`0.1499 / 0.1295`）、`gi-surface-cache`（8/9）、`gi-g2-sponza`（#4 黑块 `0%–0.098%` / 阴影提亮 `6.59×–9.51×`，#5 `0.0387 / 0.0776 / 0.0814`，#6 换光 `0.0826 s / 0.7273 s`，#7 P50 `+2.301 ms` / P95 `+3.254 ms`）全部通过；`sssr-production` 报错点位于 GI 关闭段，确认属 master 既有基线。
| 2026-12-01 | G7 | 用户实机 GI-off 对照证实 Sponza 走廊牛腿/门框/拱肋闪烁亮斑 100% 源于 GI 链路；否决单法线 `GiBrickSh` 与 `3.0 m` WRC 截断，定稿 G7 三层架构重构（6 轴分面世界砖 `GiBrickSh6` + 双阶段安全起点/Fine 视锥优先滚动/WRC `8.5 m` 紧门控 + 镜面天空泄漏封堵），先落设计与工作线卡再开工 | [设计 §6.9](../design/eengine-gi-surface-cache-2026-11.md#69-g7--细长折角孤岛与移动态漏光根治架构重构详细设计)；[G7 卡](#g7细长折角孤岛与移动态漏光根治架构重构) |
