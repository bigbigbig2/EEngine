---
id: design/eengine-final-convergence-2026-11
state: history
verifies:
  files:
    - docs/history/design/eengine-architecture-review-and-convergence-plan-2026-11.md
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/vsm/VsmSettings.ts
    - engine/src/shaders/vsm_allocate_pages.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/GpuMaterialStore.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/render/depth/NearestDepthPyramid.ts
    - engine/tests/oracle/gi-sun-bounce-gpu.mjs
    - validation/labs/gi-visual/run.mjs
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiWorldDemand.ts
    - engine/src/render/gi/v3/GiBrickPool.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_world_lighting.ts
    - engine/src/render/gi/v3/GiV3Capacity.ts
    - engine/src/shaders/gi_voxel_build.ts
    - validation/labs/architecture-reconstruction/run.mjs
    - tools/gpu-oracle.mjs
---

# EEngine 最终收敛设计：V6 结构收口 + GI 性能架构重建（2026-11）

本文是本轮唯一的设计依据（design authority）。实施状态、失败记录与验证历史只记在[执行记录](../implementation/eengine-final-convergence-execution-2026-11.md)。问题诊断与证据来自[全工程架构审查](eengine-architecture-review-and-convergence-plan-2026-11.md)（下称"审查"），本文不再重复，只引用其中的章节编号。

**用户约束（2026-11-20）**：追求极致 WebGPU 性能，**接受牺牲部分画质换取大幅性能提升**。因此本文在每个机制上都写明"性能档"的默认取舍，并保留一档"质量档"只作对照，不作为默认值。

证据标签沿用审查的约定：[实测] [源码] [源码·运行] [推导] [待验证]。

---

## 1. 问题、工作负载与非目标

### 1.1 要解决的问题

1. **带 GI 的完整产品达不到 60 FPS，而且没有被测量过**（审查 §0、§2.3）。2026-11-20 本机首次实测，见 §1.2。
2. **首帧/完整材质时间过长**：首 GPU 帧 20–25 s，首个完整材质 38–46 s（审查 P3）。
3. **VSM 在 VG 发布帧出现 75–109 ms 长尾**（审查 P4）。
4. **VT 冷收敛约 36 s**（审查 P5）。
5. **GI V3 的表示与执行组织不可扩展**：1080p 规划显存 1.7–2.25 GiB；dispatch 数随材质数和光源数线性增长（审查 §6）。

### 1.2 基准工作负载与目标

| 项 | 内容 |
| --- | --- |
| 场景 | Bistro Exterior（283 万三角形、132 材质、405 张纹理）、Sponza（Khronos 固定 revision）、Dungeon Playground |
| 分辨率 | 1920×1080，DPR 1，scale 1.0 |
| 硬件 | **本机 GTX 1650 Ti 4 GB**（实际测量设备）；RTX 2060 SUPER 8 GB（目标设备，需用户另行提供） |
| 全局目标 | 2060S 全效果（含 GI）GPU Union P95 < 16.6 ms；1650 Ti 性能档 P95 < 22 ms |
| 启动目标 | 首完整材质 ≤ 12 s；视角就绪 ≤ 25 s（Bistro，1650 Ti） |

**2026-11-20 本机基线 [实测，GTX 1650 Ti，`master a2a1afe5`，Bistro 默认示例配置，静态机位，128 帧 timestamp 窗口]**：

| 指标 | 值 |
| --- | --- |
| GPU production union P50/P95 | **14.94 / 15.73 ms** |
| GPU command span P50/P95 | 15.66 / 16.45 ms |
| NativeSurface（scope 193）P50/P95 | 6.10 / 6.42 ms（约占 union 的 41%） |
| 方向光（scope 299） | 1.31 / 1.51 ms |
| VG indexed raster（255） | 1.11 / 1.31 ms |
| NativeTaa（304） | 1.11 / 1.31 ms |
| CPU 渲染（非 timestamp 窗口）P50/P95 | 2.07 / 3.70 ms |
| 资源账本 live / peak | 728 / 836 MB |
| 启动：首完成帧 / 当前视角纹理需求就绪 / 视角就绪 | 5.24 s / 34.63 s / 50.27 s |

Sponza（Surfel GI balanced 开启）的同口径数值记录在执行记录中。

### 1.3 非目标

- 不重写 VG 剔除、HZB、Native TAA、Bloom/Present、SSSR、XeGTAO、Weather 端点（审查 §5 第 6 项，封板）。
- 不做移动端或 4 GB 全效果承诺；4 GB 设备按档位降级。
- 不新增渲染 API 面（公开设置只做必要的重命名与删除）。
- 不做大世界远场、蒙皮、透明物体 GI、镜面 GI（镜面继续由 SSSR + IBL 负责）。

---

## 2. 目标架构总览

```text
CPU：AssetRelease(并发 8, chunk 校验) → Cooked Worker → Residency → ScenePublication(Native 材质编号)
帧：
 ViewGeometryExecution → VisibilityKey + Depth ──┬→ HZB（rg16float，唯一保守金字塔）
                                                 └→ NearestDepth（r32float mip1..6，原 SSSR reflection-depth，提升为公共产品）
 VSM：Demand → Allocate(按 incidence 预算) → ShadowGeometryWork(按 clip level 分级 cut) → Raster → Invalidate
 SurfaceFrontEnd（按材质 bin；只有几何恢复 + 材质图 + Seed）
     → SurfacePayload（16 B/px 瞬态）+ TemporalSeed（不变）+ emissive（写入 payload）
 GI（新）：World Clipmap 更新（有界体素数）→ Screen Probe（1/4 分摊）→ D（rgba16float）
 LightingCombine（按"功能档位"特化的少量固定 PSO）：
     读取 payload + depth + VSM + 局部光表 + AO + GI D + IBL → HDR（唯一 writer）+ SSSR receiver
 SSSR → Transparency → EnvironmentResolve → NativeTaa/FSR3 → Bloom → Present
删除：OpaqueDirectionalLightPass、GpuMaterialStore 链、Surfel V2、GI V3 的 exact/Guide/nearest、RendererCore 中的 GI 阻塞逻辑
```

整体分 6 个工作单元（W0–W5），依赖关系见 §9。每个单元都有 Cost Card、删除边界和验收标准。

---

## 3. W0：测量基础设施（先决条件）

**问题**：现有 L4 宿主可以采集整帧（本机已验证，§1.2），但缺少三类归因数据：VSM 按 clip level 的工作量、VT Range 请求的服务/等待时间、GI 每帧实际 dispatch 数。

**设计**：
- `validation/labs/architecture-reconstruction/run.mjs` 已有 `--vsm-headers`，在此基础上增加按 clip level 汇总的 `candidates / satIncidences / rasterTriangles`。计数器来自现有 VSM telemetry 缓冲（`vsm_allocate_pages.ts` 的 `telemetry`），只在诊断窗口异步读回，不进入正式配对窗口。
- `AssetRelease` 增加可选 trace 钩子，按请求记录 `queued → started → bytesReceived → verified → delivered` 的时间戳，写入 raw.json；默认关闭。
- 复用 DevTools 的 `GPUCommandEncoder` 计数器（GI 状态摘要中已用过），给 GI oracle 输出每帧 pass / direct / indirect / copy 次数。

**成本**：正式窗口零成本；诊断窗口有额外读回，只用于归因。

**完成标准**：Bistro 静态 + `--motion=round-trip`，以及 Sponza（GI 开）三份基线 raw 入库（`.local`）；摘要写入执行记录。

---

## 4. W1：VSM 工作量预算与分级阴影 LOD

### 4.1 现状 [源码 + 实测，2026-11-20 更正]

- **阴影 LOD 已按级选择**：`shadow_tile_domain.ts` 的 `hierarchy_shadow_error` 以球体相交的**最细选中页**的 texel 为单位计算误差，`ShadowGeometryWork` 的 `texelWorld` 只是视图常量。原审查 P4 的第二个根因假设不成立，本单元不改 LOD 选择。
- **示例把页预算关掉了**：引擎默认 `dirtyPageBudget = 64`（`VsmSettings.ts:45`），但示例共享预设 `VSM_DEMO_PRESET` 在 `21994f06`（2026-10-30）中设为 **1287**，没有性能测量依据。Bistro/Dungeon 默认都用这个预设。
- **实测**：Bistro 768 帧往返中，`VsmAtlasRasterPass` P50 0.20 ms、P95 37.22 ms，是长尾的直接来源。
- `vsm_caster_invalidation.ts:64`：`maximum_slope = 10002.0`，深度延迟几乎不过滤（Bistro 实测 2123 vs 2122 页）。

### 4.2 设计

0. **（已实施）示例预算恢复为 64**：先消除最大的长尾来源，再评估是否还需要按工作量计预算（见执行记录 W1）。
1. **（取消：已存在）按 clip level 分级 cut**：ShadowGeometryWork 为每个 clip level 计算该级的 texelWorld，并将 `sse` 应用于该级页内的几何。实现方式是在 `ViewGeometryExecution` 的阴影执行中，为 shadowTiles 中的每个脏页携带其 clip level；selection shader（`view_geometry_selection.ts` 的 `selection_group_error`）按页所属级别的投影尺度比较误差。这样不需要多次遍历，只是每个节点的误差阈值随页级别变化。
   - 一个 cluster 跨多级页时，按它所触及的**最细级**选择 LOD（保证正确），因此只影响"只落在粗级页"的 cluster，而这类 cluster 恰好占大多数远处几何。
2. **按工作量计预算**：allocation 阶段已经有每页候选的估算基础（broad-phase meshlet 位图）。把预算从"页数 ≤ 64"改为"估算 incidence ≤ B"，B 的默认值由 W0 数据标定（初值：150 万 incidence/帧）。超出预算的页**保持旧内容**（已驻留页）或回退到 coarse 级采样（未驻留页），并进入下一帧的优先队列；不得出现空白阴影。
3. **深度延迟**：W0 数据若证实过滤率 < 1%，就删除该机制（含 `maximum_slope` 与相关 profile 分支），减少代码与 receiver 成本；否则保留并重新标定。

### 4.3 Cost Card [推导，待 W0 标定]

| 项 | 变化 |
| --- | --- |
| 粗级几何三角形 | 每降低一级 clip，texel 尺寸翻倍，同等 SSE 下几何细节约降为 1/4；粗级页的光栅三角形预计减少 50–80% |
| 遍历 ALU | 每个节点多一次页级别查表（shadowTiles 中已有页坐标），可忽略 |
| 发布帧峰值 | 被预算截断，最坏帧 GPU 工作有上界；代价是阴影更新延迟 1–4 帧 |
| 内存 | 不变 |
| 画质 | 粗级阴影几何更粗（性能档默认接受）；预算顺延期间，新发布的几何最多晚 4 帧投影 |
| break-even | 分级 cut 在任何场景都不增加工作（只减少）；预算只在峰值帧生效 |

### 4.4 验收
- Bistro 768 帧往返：GPU Union P95 ≤ 25 ms，最大帧 ≤ 35 ms（1650 Ti）。
- VSM oracle（深度、双裁剪、失效）全部通过；新增"预算截断后无空白页"断言。

---

## 5. W2：VT 流送与资产 IO

> **2026-11-20 裁决：W2 关闭，根因并入 W3。** 启动时间线实测显示 VT 反馈在约 16 s 之前完全没有产生（`texture.virtual.frame = -1`），开始反馈后约 6 s 即完成驻留（17.0 → 23.3 s）。并发 4→8、批槽 8→16、跨 mip 合批的候选版本没有改善（视角纹理就绪 33.25 s，基线 33.05–34.63 s），已撤回。VT 冷收敛被**材质 PSO 编译**阻塞，由 W3 解决。以下原设计保留作记录。

### 5.1 现状 [源码]
- `VirtualTextureResidency.pump()`：最多 8 批（`:1416, :1492`），每批 ≤ 16 页，不同 source/level 不合批（`:1478-1480`）。
- `encodeUploads`：每帧最多 `min(64, copies × 0.75)` 页（`:797`）。
- `AssetRelease`：IO credit `rangeConcurrency = 4`（`:81, :92`）；页级 SHA-256（`OegPackV6` 等 `crypto.subtle.digest`）。

### 5.2 设计（以 W0 trace 为前提）
- **若 trace 显示 IO 槽位等待占主导**：`rangeConcurrency` 默认值改为 8；批次按"同一 Release 内相邻字节范围"合并，不再要求同 source/同 level，每批上限从 16 页改为按字节限制（256 KiB）；并发批数从 8 改为与 IO credit 一致。
- **若 trace 显示认证占主导**：页级 SHA-256 改为 Release 内 chunk 级（例如 1 MiB）校验，在 Worker 中完成；渲染关键路径只等待 chunk 完成。
- **若 trace 显示 CPU 解码/WASM 占主导**：增加 Cooked Worker 数量（受核心数限制），保持有界队列。
- 每帧上传上限保持不变（实测 copy 不是瓶颈）。

### 5.3 Cost Card [推导]
- 并发从 4 提升到 8：网络/磁盘请求翻倍，本地文件或 HTTP/2 下无副作用；内存峰值增加最多 8 × 256 KiB staging。
- chunk 校验：校验字节数不变，但次数减少 1–2 个数量级；粒度变粗意味着单页损坏需重取整个 chunk（罕见路径）。

### 5.4 验收
- Bistro 50/32/16 MiB 压力往返：冷收敛 ≤ 12 s；"ready=0 且 8 批占满"的帧占比 < 10%。
- VT oracle（upload/pressure/feedback）通过；不删细 mip。

---

## 6. W3：共享表面前端与光照合成（Native Shading 拆分）

> **2026-11-20 裁决：W3 原型未通过 §6.5 决策门，已撤回，按 §6.6 执行保底。** 实测见[执行记录](../implementation/eengine-final-convergence-execution-2026-11.md) §10：FrontEnd + Combine 为 7.07 ms（门 1 通过）；画面误差与基线噪声同级（门 3 通过）；首个完整材质 31–35 s，没有下降，50 个材质 PSO 的编译总时长也不变（门 2 失败）。根因：GPU 成本和编译成本都由材质前端（几何恢复 + 含多次纹理/VT 采样的材质图 + Seed）主导，光照只占原 NativeSurface GPU 时间的约 11%。移除光照使 WGSL 缩小 43%，编译墙依旧。§6.1 的归因和 §6.4 的 Cost Card 以此为准作废。§6.6 的法线产品与“延迟一帧消费 D”没有现役消费者，改为 W4 屏幕端在同一单元落地的契约。以下原设计保留作记录。

### 6.1 现状证据 [源码·运行]

对常量材质生成的生产型 NativeSurface WGSL（sun + VSM + local + AO + Surfel GI）共 **73.9 KiB**，按函数分类：

| 类别 | KiB | 占比 |
| --- | ---: | ---: |
| `main` 及直接光/数据库读取等 | 28.9 | 39% |
| 几何恢复（winner/属性/插值/basis） | 13.8 | 19% |
| BRDF/IBL/着色 | 7.0 | 10% |
| 结构体 | 6.7 | 9% |
| Temporal Seed | 5.7 | 8% |
| 局部光 | 5.3 | 7% |
| 绑定 | 2.7 | 4% |
| **材质图本身** | **1.5** | **2%** |

结论：**每个材质 PSO 中 90% 以上是共享代码**；Bistro 的 154 个 PSO 实际在重复编译同一份光照代码。这是首帧 20–25 s 的直接结构性原因（审查 P3）。

### 6.2 设计

**拆分**：
- **SurfaceFrontEnd**（按现有 NativeExecutionBins，每个 `program × bindingSet` 一个 PSO）：只包含 winner 几何恢复、材质图、Seed 写入，输出 SurfacePayload。PSO 的功能轴只保留 `compact / unlit / virtualTextures / reactive / costSlice`，**不包含任何光照轴**。
- **LightingCombine**（全屏 8×8 tile compute，只按功能档位特化）：轴为 `physicalSun × vsmFilter × localLights × clouds × aoMode × gi × sssrProfile`，实际只编译当前启用的组合（通常 1–2 个）。读取 payload + depth，从 depth 重建位置，不再解码 VisibilityKey。
- **OpaqueDirectionalLightPass 删除**：其 VSM/大气/云采样逻辑并入 LightingCombine 的直接光部分。M2 的实测（拆出方向光整帧 -11.5%）说明寄存器压力很关键，因此 Combine 内部保留 M2 的 8×8 tile 广播与早退，并为"质量档"保留把方向光拆成独立 pass 的选项（同一 shader 模块的两个 entry point，不是两套实现）。

**SurfacePayload（16 B/px，`rgba32uint`，FrameGraph 瞬态）**：

| word | 内容 |
| --- | --- |
| 0 | baseColor RGB8 + metallic 8 |
| 1 | 着色法线 oct16×2 |
| 2 | 几何法线 oct 12×2 + roughness 8 |
| 3 | 标志 4 位（unlit / coat / transmission / hashed）+ specular 6 + coat roughness 6 + 发光 RGB 用共享 exponent 的 16 位编码（性能档精度） |

- clearcoat 额外参数（coat 法线）在性能档中与基础法线共用；transmission（植被）只保留标量。
- `unlit` 材质由 FrontEnd 直接写入 HDR，Combine 跳过；这是"单 HDR writer"约束的唯一显式例外，并按像素互斥（flag 判定）。
- emissive 在性能档量化为 16 位共享指数编码；质量档改用 `rgba32uint × 2`（24 B/px）。

### 6.3 不变量变更说明

[Native Shading 不变量](../../architecture/native-shading.md) §1、§3 规定"默认 fused opaque，不建立通用 SurfaceRecord，不把能力适配扩为默认通用 GBuffer"。本设计**需要用户确认修改该不变量**，理由如下：
- **真实跨 pass 消费者已有 4 个**：方向光、AO、GI 屏幕 probe、SSSR receiver。
- **现状已经存在"影子 deferred"**：GI V3 的 Guide + Identity 共 112 B/px，方向光输出 8 B/px，Seed 8 B/px，SSSR receiver 24–32 B/px。
- **编译墙在 fused 结构下无解**：M6 已证明调度与校验不是瓶颈。

确认方式：W3 原型通过 §6.5 的决策门后，新增 ADR（编号顺延），并把 native-shading.md 相应条款改为"紧凑表面产品 + 固定光照合成"。原型不过门时，不改不变量，按 §6.6 的保底方案执行。

### 6.4 Cost Card [推导，W3 原型实测]

| 项 | 现状 | 新设计 |
| --- | --- | --- |
| Visibility 解码 / 几何恢复 | NativeSurface + 方向光各 1 次（GI V3 另 1 次） | FrontEnd 1 次 |
| 每像素全屏带宽 | 方向光写 8 B + Surface 读 8 B | payload 写 16 B + Combine 读 16 B + depth 读 4 B ≈ 36 B → 1080p 约 75 MB/帧，1650 Ti 理论下界约 0.39 ms |
| 材质 PSO 体积 | 59–89 KiB | 约 20–25 KiB（几何恢复 13.8 + 材质图 + Seed 5.7） |
| 编译次数 | 154 × 完整光照 | 154 × FrontEnd + 1–2 × Combine |
| 寄存器压力 | 材质 + 光照在同一 kernel | 分离；Combine 的压力来自光照本身 |
| 瞬态内存 | 方向光 16.6 MiB | payload 33.2 MiB（Combine 后可回收） |
| 首完整材质时间 | 38–46 s | 目标 ≤ 12 s |

break-even：只要 Combine 的 GPU 时间 ≤ 现状 NativeSurface 中光照部分 + 方向光 pass（约 6.1 × 0.8 + 1.3 ≈ 6.2 ms 量级）− 0.4 ms 带宽，GPU 端就不劣化；编译时间在任何情况下都改善。

### 6.5 决策门（W3 原型，1 周）
1. Bistro：FrontEnd + Combine GPU P50 ≤ 现状 NativeSurface + 方向光（6.10 + 1.31 = 7.41 ms，1650 Ti）。
2. 首完整材质时间下降 ≥ 50%。
3. 与现状逐像素对比：HDR 平均相对误差 < 1%（性能档量化导致的偏差另行记录、不计入失败）。

### 6.6 保底方案（不过门时）
保持融合的 NativeSurface，只做两件事：
- 让 NativeSurface 额外输出 4 B oct 法线，供 GI 屏幕 probe 使用；
- GI 改为延迟一帧消费 D。

编译墙改用"共享光照函数抽成 WGSL `override` 常量分支 + 缩减 profile 轴"的办法减轻，但不承诺 ≤ 12 s 的目标。

### 6.7 删除边界
同一单元内删除：`OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts`、FrameProgram 的 `opaque-directional` 产品、NativeSurface 中的光照 profile 轴，以及只被它们使用的测试/oracle。存活语义（VSM 偏差、单 HDR writer、Seed、SSSR receiver）迁移到 Combine 的测试中。

---

## 7. W4：GI 重建（方案 S：稀疏距离场 + 体素面光照 + 分摊屏幕 Probe）

### 7.1 保留与删除

| 模块 | 处理 | 理由 |
| --- | --- | --- |
| `GiWorldDemand` / `GiBrickPool` / `GiWorld` 事务、generation、toroidal key、容量准入 | **保留** | M1 已验证，与表示无关 |
| `gi_world_coverage`、source catalog、Query cut 复用 | **保留** | 世界 demand 必需 |
| `gi_voxel_build` 的 `clip_span` / 保守覆盖 / native 材质投影 | **保留**，改为只写占用位与体素材质 | Solstice MIT 移植部分仍适用 |
| `gi_voxel_build` 的 fragment / attachment / exact / risk 分支 | **删除** | 例外成了常态（`:254, :273`） |
| `gi_hybrid_query` 的 `build_window::sweep_line` 距离场 | **保留并升级为常规路径**（W4a：L1 前后扫描推广为 8³ 盒距离的可分离 min-plus 变换，r8 存 brick 内精确下界） | 大场景空域跳步的唯一手段 |
| `gi_hybrid_query` 的多轮 walk / exact bin / resolve_cell 队列 | **删除**，换成单 pass 固定步数追踪 | dispatch 随材质数增长 |
| `GiRadianceSolver` 的 Welford / confidence / epoch / seed 语义 | **保留** | M4 数学已验证 |
| `GiRadianceSolver` 的逐光源 shadow_rays + 完整查询 cohort | **删除**，太阳改用 VSM，局部光改用 LocalLightWork 灯表 | 成本随光源数线性增长 |
| `GiScreenGuide`、`native_surface` 的 `giGuide` 变体 | **`GiScreenGuide` 已删（W4a）**；`giGuide` 变体与 `GiScreenAbi` 留到 W4b/W5 随生产 profile 轴删除 | 读 SurfacePayload（或保底的 4 B 法线） |
| `GiView` 的 `nearest` 金字塔 | **已删（W4a，`GiView` 整体随查询/辐射度 owner 删除）** | 复用 NearestDepth（原 SSSR reflection-depth） |
| `gi_screen` 的 SH9 / 两次空间滤波 / 重建 / 时域 | **数学保留**，源码随 `GiView` 在 W4a 删除，W4b 从 `a2a1afe5:engine/src/shaders/gi_screen.ts` 取回并按 §7.5 改为 1/4 分摊 | M5 数学已验证 |
| receiver cohort 补采样 | **删除** | 换成当帧体素回退 |

### 7.2 世界表示

**Clipmap**：沿用 5 级、基础体素 0.2 m（性能档可选 0.25 m）、每级 12³ 个逻辑 brick、brick 边长 8 体素，`brickCapacity = 4096`。

**每个已分配 brick（576 B）**：

| 字段 | 大小 | 说明 |
| --- | --- | --- |
| 占用位 8³ | 64 B | 保守三角形-box 覆盖 |
| 距离 r8 8³ | 512 B | 保守下界，单位为体素尺寸；未知 = 0 |

**每个占用体素（紧凑存储，W4a 实际布局）**：

| 字段 | 大小 |
| --- | --- |
| albedo sqrt-RGB8 + 覆盖率 8 | 4 B |
| emissive RGB9E5 | 4 B |
| 法线 oct 15+15 + two-sided + MASK 位 | 4 B |
| Welford 历史：epoch16 + samples16、f16 均值 + f16 方差、更新序号 | 12 B |
| 入射辐照 / π，每面 RGB9E5：性能档 3 面（主法线所在卦限），质量档 6 面 | 12 / 24 B |

合计性能档 **36 B**、质量档 48 B（比原估计多出的 16 B 是 M4 Welford/confidence/epoch 状态与法线，原 32 B 估计未计入）。

- 占用体素按 brick 内的 occupancy 前缀计数定位，再经 brick 头里 ≤ 8 个 64 体素 chunk 号寻址（`chunk[rank / 64] * 64 + rank % 64`）。不用单一起始偏移，是因为持久池在 brick 重建/释放后需要无压缩地复用空间；chunk 浪费平均每 brick 不到 64 个记录（Sponza 实测占用 111,360 个 chunk 记录、92,105 个有效体素）。
- r8 距离存 brick 内精确盒距离（体素单位，向下取整，255 = brick 内无表面）；追踪时步长限制在 brick 出口，不跨 brick 声明安全。
- 面存**入射辐照 / π**（ambient cube）。体素出射 `L = Le + ρ · Σ n_a² · I[a, sign n_a]`（沿体素法线评估）；屏幕回退按像素法线评估同一 ambient cube。性能档背面（`dot(n, d) > 0`）对单面几何为 0、对 two-sided 几何沿用正面三面。
- radiance 单份存储，**prev-read / candidate-write** 由 U 个工作项的 work 缓冲完成：direct/gather 只读已提交记录、写 work；publish 是被调度子集的唯一写者（Jacobi）。

**MASK / 植被**：覆盖率 8 位记录 alpha 覆盖分数；追踪时若覆盖率 < 255，按覆盖率以哈希概率阻挡射线（随机透射）。W4a 的覆盖率取 cell winner 片元在体素足迹内 5 个点的 alpha 测试比例；同一体素若还有不透明材质片元则记为完全阻挡。保守体素化使树叶“变厚”，覆盖率加权抵消一部分。

### 7.3 世界追踪（`gi_trace.ts`，新）

单个 compute pass，每条射线一个 lane：
1. 从 clipmap 选级：起点所在的最细可用级。
2. 在 brick 目录中查当前 brick；不存在且该级已知为空时跳到 brick 边界；未知时返回 Unknown。
3. 在 brick 内：读 r8 距离，若 ≥ 1 则按距离大步前进，否则按占用位 DDA 单步。
4. 命中时读取体素面 radiance：按射线方向与体素主法线选面，并按覆盖率处理 MASK 体素。
5. 每跨出一级 clip 边界就升到更粗一级（沿用 M3 的 tie/layer 切换规则）。
6. 步数上限 `maxSteps`（性能档 48，质量档 96），超出则返回 Unknown；Unknown 由调用方回退到环境光 × 天空可见性估计。

**删除的 exact 语义**：命中位置精度为体素级。自相交由起点沿法线偏移 1 个体素来避免（性能档）；这会丢失小于 1 个体素的接触遮蔽，由屏幕追踪补偿。

**W4a 实际语义**：离开最粗 clip 窗口或到达 `t_max` 为 Miss（调用方读环境）；Unknown / 容量拒绝 / 多 View ring 冲突的 brick、以及步数耗尽为 Unknown。gather 起点沿体素法线偏移 1.5 个体素。WGSL 入口：`gi_world_trace`、`gi_world_voxel_outgoing`、`gi_world_sample_irradiance`、`gi_world_mark_visible`（`engine/src/shaders/gi_trace.ts`）。

### 7.4 世界光照更新（`gi_world_lighting.ts`，替代 `gi_radiance` 的调度部分）

每帧：
1. `schedule`：从 dirty / age / 屏幕可见性三个桶中选出 U 个占用体素（性能档 U = 8192，质量档 16384）。屏幕可见性来自屏幕 probe 命中所写的"被读取标记"（延迟一帧，不读回 CPU）。
2. `direct`：
   - 太阳：用体素中心在 VSM 中采样（只采已驻留页；未驻留页回退到最粗级 clip）。
   - 局部光：用 LocalLightWork 的世界空间灯表；性能档每体素最多 4 盏，按距离排序截断。
3. `gather`：每体素 2 条（性能档）或 3 条 cosine 射线，走 §7.3 追踪，读取上一代 radiance；未命中读环境（沿用 M4 的 physical sky / cloud 捕获）。
4. `publish`：按 M4 的 Welford/confidence/epoch 规则写入 candidate；多反弹靠逐帧累积完成。

**pass 数固定为 4**，与场景光源数和材质数无关。

**W4a 实际实现**：三个桶分别是 build publish 追加的 cold 队列、屏幕消费者经 `gi_world_mark_visible` 追加的 visible 队列（下一帧生效）、以及在 chunk 池上轮转的 age 游标（空闲 chunk 浪费 lane，按实测占用设置 `voxelCapacity` 控制浪费）。局部光取 `localLightPublication` 的世界灯表、按距离保留最近 K 盏、不做阴影（墙后漏光是已接受取舍，未量化）。gather 的非本法线面按 `min(max(0, f·ω) / (n·ω), 4)` 加权。Unknown 样本按设计回退环境项并单独计数。

### 7.5 屏幕端（`gi_screen` 改造）

> **2026-11-20 W4b 实施（生产）**：按本节落地于 `GiScreen` / `gi_screen.ts` / `NearestDepthPyramid`，每帧 6 pass。与本节的偏差：几何只来自深度（重建几何法线，不读 payload 或 §6.6 的 4 B 法线，因 W3 保底后无该产品）；D 在同一帧消费（不延迟一帧）。实测见[执行记录](../implementation/eengine-final-convergence-execution-2026-11.md) §13–§15。

- **probe**：16 px 间距，6×6 = 36 条射线；每帧按 2×2 交错只追踪 1/4 的 probe（1080p 每帧 2040 个 probe、73,440 条射线），其余 probe 复用上一帧并按 Seed 重投影。
- **追踪顺序**：先在 NearestDepth 上做短距屏幕追踪（最长 1.5 m 或 32 步）；未命中或被遮挡时，从屏幕追踪终点继续世界追踪。
- **SH9 投影 → 两次空间滤波（step 1/2）→ 全分辨率重建 → 时域**：沿用 M5 数学。
- **历史**：使用 Seed 的运动与身份散列、payload 法线，以及上一帧 D；删除 Guide/Identity 双缓冲。
- **缺支撑像素**（重建权重 < 0.05）：当帧直接在世界 clipmap 中按像素位置与法线三线性采样体素面 radiance，不入队列。
- **性能档**：重建输出半分辨率（960×540），由 Combine 双边上采样；质量档为全分辨率。

### 7.6 与 Native/Combine 的契约
- 输出 `indirect-diffuse`（rgba16float，未曝光 Rec709 漫反射辐照度 / π），沿用 FrameProgram 现有产品语义。
- Combine 计算 `D × diffuseAlbedo × materialVisibility(AO)`，不重复乘 π，不叠加漫反射 IBL（GI 开启时漫反射 IBL 只作为 Unknown 回退的环境项，在 GI 内部计入）。

### 7.7 Cost Card（1080p，Sponza 级）[推导，W4 实测]

| 项 | 现状 GI V3（规划） | 方案 S 性能档 | 方案 S 质量档 |
| --- | ---: | ---: | ---: |
| 世界显存 | 1651.5 MiB | brick 4096 × 576 B = 2.25 MiB；体素 1.2 M × 20 B = 23 MiB；目录与层次 < 10 MiB → **约 35 MiB** | 体素 32 B → **约 50 MiB** |
| View 显存 | 599.0 MiB | D 半分辨率 × 2 + 重建 ≈ 12 MiB；probe ≈ 6 MiB → **约 18 MiB** | 约 55 MiB |
| 每帧射线 | 屏幕 29.4 万 + radiance（L+1）× chunk | 屏幕 7.3 万 + 世界 1.6 万 | 屏幕 7.3 万 + 世界 4.9 万 |
| 每帧 pass | 随材质数 × 轮次增长 | 世界 4 + 屏幕 6（generate / trace / project / filter×2 / reconstruct+temporal）= **10** | 同左 |
| 预计 GPU（1650 Ti） | 未测得 | 1.5–3 ms [待验证] | 3–5 ms [待验证] |

体素数 1.2 M 是用 Sponza 5 级 cell-AABB 引用数 284 万（上界）× 0.4 估计的。**W4a 实测（世界端，GTX 1650 Ti，Sponza 完整 release，性能档）**：

| 项 | 设计（性能档） | W4a 实测 |
| --- | ---: | ---: |
| 占用体素 | 约 1.2 M | **92,105**（1,036 个已建 brick，其中 140 个无表面） |
| 世界显存 | 约 35 MiB（目标 ≤ 60 MiB） | 世界存储 **13.3 MiB**（默认 `voxelCapacity` 262,144；按实测占用拟合 8.6 MiB）+ M1 源目录 10.3 MiB |
| 世界更新 4 pass | ≤ 1.0 ms（1650 Ti） | 满载（8,192 个有效体素/帧）P50 / P95 / max **0.24 / 0.27 / 0.43 ms**；其中 gather 0.16 ms |
| 世界射线 | 1.6 万/帧 | 16,384/帧；gather 约 10.3 万射线/ms，独立追踪 **13.8 万射线/ms**（平均 9.5 步，0.5% 步数耗尽） |
| 每帧世界 pass / dispatch | 4 / 4 | **4 / 4**（与材质数、光源数无关） |
| 冷构建 | 未估 | 17 批 × 237 pass（材质 bin × 段，仅在 dirty 期间编码） |

屏幕端（View 显存、屏幕射线、10 pass 合计）由 W4b 实测。

**牺牲（性能档默认接受）**：
- 远场几何精度降为体素级（0.2 m 起，逐级翻倍）。
- 薄墙背面偏暗或轻微漏光（3 面 radiance）。
- MASK 植被按概率遮挡，会有噪声，由时域滤波平滑。
- 小于 1 个体素的接触阴影只在屏幕追踪命中时保留。
- 多反弹靠帧间累积，光照骤变时有 4–16 帧的收敛延迟。

### 7.8 来源与采用标签
- **参考架构（不移植代码）**：UE5 Lumen 的全局距离场 + voxel lighting + screen probe 组合（源码许可不兼容，只参考公开演讲与文档）；AMD FidelityFX Brixelizer（MIT，已在来源账本中作为参考登记）的稀疏距离场 brick 思路。
- **已有本地移植继续使用**：Solstice `voxelize_triangle / clip_span`（MIT，见 `gi_voxel-LICENSE.txt`）。
- **本地实现**：r8 距离场（沿用 M3 六轴扫描）、占用压缩、6/3 面 radiance、分摊 probe。在 W4 完成 oracle 与生产 GPU 消费之前，不在来源账本中把任何外部来源标记为"已采用"。

### 7.9 W4 验收（隔离，RTX 2060S 正式，1650 Ti 分级）
1. Sponza 与 Bistro 1080p：GI 总显存 ≤ 120 MiB（性能档），GPU P50 ≤ 2.5 ms、P95 ≤ 3.5 ms（2060S）。
2. 相机 180° 转身：首帧无黑区；≤ 8 帧进入稳定误差带。
3. 薄墙、MASK 植被、刚体移动：漏光、残影与恢复帧数有定量记录。参考值用高样本离线积分得到，不以 Surfel V2 为真值。（2026-11-20 已完成：`gi-quality` oracle，执行记录 §16；薄墙不漏光、运动恢复 2–13 帧，MASK 透光低估 34–50%。）
4. DevTools 计数证明：每帧 pass/dispatch 数与材质数、光源数无关。

---

## 8. W5：GI 生产切换与旧链删除（原 M6）

> **2026-11-20 W5 已实施**：第 1–6 项全部完成（`RendererCore` 的 Surfel 阻塞逻辑、`WorldRay*`、`giGuide/giDiffuse/giOutgoing` 轴均已删除，公开设置为 `globalIllumination`）。收尾中修复了 3 个 GI 异步 pump 与帧交错的竞态（执行记录 §15.1）。验收结果见执行记录 §14–§15；RTX 2060S 正式资格未运行。

**同一个提交内完成**：
1. 新 GI 接管 FrameProgram `indirect-diffuse` 的唯一生产者。
2. 删除 `engine/src/render/gi/surfel/**`、`surfel_*` shader、`SurfelGiSettings` 及其公开 API、示例中的 Surfel 面板与预设。
3. 删除 `RendererCore` 中的 GI 阻塞逻辑：`:823` 视锥禁用、`:1023` bootstrap 禁用、`:3426` 等待 `pendingModels`、`:3860` 帧生成器 `yield`。
4. `WorldRayScene` / `WorldRayBvh` / `WorldRayBlas`：若 `git grep` 确认没有其他消费者，同批删除。
5. 删除 GI V3 隔离期的 `giGuide / giDiffuse / giOutgoing` profile 轴，以及 GpuNativeMaterialScene 中的 GI 专用材质状态。
6. 新增公开设置 `globalIllumination: { enabled, profile: "performance" | "quality" }`；不保留 `surfelGi` 别名。

**验收**：
- 无 GI 开关残留；开 GI 时首完成帧时间与关 GI 同量级；
- 全部 oracle 与浏览器 Case 通过；
- Sponza / Dungeon 示例默认开启新 GI。

---

## 9. 依赖、顺序与并行

```text
W0 测量 ──┬─→ W1 VSM ──────────────┐
          ├─→ W2 VT/IO ────────────┤
          ├─→ W3 原型 →(决策门)→ W3 全量 ─┐
          └─→ W4 世界端（不依赖 W3）──┴→ W4 屏幕端（依赖 W3 payload 或保底法线）→ W5 → 整机资格
旧材质编号链删除：放在 W3 全量内（实例列改用 Native publication 编号）
```

- W1、W2、W3 原型、W4 世界端可以并行；同一时间只跑一个 GPU 作业。
- W5 必须在 W3（或其保底方案）与 W4 都完成之后。

## 10. 不做的方案（及理由）

| 方案 | 理由 |
| --- | --- |
| 继续优化 Surfel V2 | BVH 追踪 + 命中材质求值已实测 30 ms 级（Sponza Integrate），看不到达到 5 ms 的路径 |
| 世界回退走 WorldRayScene BVH | 同上；且需要每个命中点做材质求值 |
| 保留 GI V3 exact，只限定每格 K 片段 | dispatch 仍随材质 bin 数增长；exact 判据在真实网格上仍是常态 |
| 继续调整 PSO 编译顺序/校验 | M6 已实测无净收益 |
| 继续压缩 VT copy | 实测 copy 不是瓶颈 |
| 深度延迟扩展到 PCSS/透明/多 View | 实景过滤率约 0.05%，投资回报为零 |


---

## 11. W6：GI 效果问题归因与重构方案（2026-11-20 13:00）

> 本节起因：W5 切换后用户在 Sponza 示例中看到阴影区“灰蓝”、移动相机时闪烁。之前所有 GI 验证都是数值 oracle（合成 VSM、太阳关闭的均匀天空），从未检查过真实场景画面。新建的三层效果测试（[validation/labs/gi-visual](../../../validation/labs/gi-visual/README.md)、`gi-sun-bounce` oracle）首轮 Sponza 50 项检查失败 16 项，实测见[执行记录 §17](../implementation/eengine-final-convergence-execution-2026-11.md)。本节给出归因与重构方案，**未开工**。

### 11.1 结论

架构与实现两方面都有问题，**根因在架构**：方案 S 的核心（稀疏体素世界 + 分摊屏幕 probe）成立——GPU 2–4 ms、解析场景太阳反弹能量与颜色基本正确——但架构缺了两块必需的部分（**镜面遮蔽**、**时域稳定**），且 GI 与主渲染的**耦合方式**（帧间异步 pump + 自取快照 + currentness 断言、GI 作为 NativeSurface 编译轴）结构性地容易出错，叠加若干实现偏差。不推倒重来，不回退 Surfel V2（40 ms）；保留核心，补齐缺失环节，收紧边界。

### 11.2 问题逐项归因

| 问题 | 证据（执行记录 §17） | 归因 | 置信度 |
| --- | --- | --- | --- |
| **阴影区灰蓝** | 阴影区光色（最终 / 反照率）R/B 0.10–0.23（GI 关 0.18–0.71），但 D 本身 R/B 0.88–1.79 不偏蓝 | **架构缺口**：GI 只替换漫反射（D 取代 diffuse IBL），镜面仍是**无遮蔽的天空环境图**，只受 XeGTAO 短程 AO 与屏幕内 SSSR 遮挡（本文 §1.3、§7.6 “镜面继续由 SSSR + IBL 负责”）。封闭回廊中漫反射变暗后，剩下的主要是天空的蓝色镜面 | 机制高度可能，[待验证]（R0） |
| **阴影区整体偏暗** | 回廊 D 只有 atrium 的 1/24；回廊 90% 射线命中体素但只带来 39% 能量；GI 开后阴影亮度为 GI 关的 0.37–0.61 倍；解析场景墙根 −29%、屋顶下天空项 −17~23% | **实现偏差 + 未验证环节**：(1) 能量系统性偏低；(2) 体素太阳直射从未用真实 VSM 验证（W4a 用合成全亮 VSM，§7.4 第 2 步）；(3) 物理天空下 GI 环境项与主渲染 IBL 的单位一致性未测（解析测试用常量 authored 天空） | 偏低 [实测]；原因 [待验证]（R0） |
| **闪烁** | 静止 D 时域 CV 0.23、74% 像素帧间变化 >10%；推移/摇镜每帧 45–55% D 像素变化 >20%；静止最终画面噪点像素 GI 开 6.8% vs 关 3.8% | **架构取舍代价**：16 px × 36 射线、每帧只追 1/4 probe；时域只在重建后的 D 上做（α = 0.15、深度门限 2% + 2 cm）；probe 网格与屏幕对齐，相机一动 probe 落到别的表面；世界体素每帧更新 8192 个、每个 2 条射线，更新时整值替换。为满足 §7.7 的 1.5–3 ms 预算做的取舍，代价远超预期 | 指标 [实测]，各因素占比 [待验证] |
| **一天修 5 个竞态 / 一致性缺陷** | sealGeometry、retainGi、两条 query snapshot 路径、材质目录缓存（静默失效） | **架构**：GI 世界准备是帧间异步运行的独立管线，自取场景 / 材质 / 几何快照，再用 currentness 断言维持一致；每个异步边界都是潜在竞态 | [实测] |
| **运行时切换 GI 崩溃** | 关闭 GI 后下一帧 `NativeSurface binding resources must exactly cover their compiled profile`（每次复现） | 实现缺陷，根在架构：GI 是 NativeSurface 的编译 profile 轴，切换改变绑定布局，并触发全部材质 PSO 重编 | [实测] |
| **薄几何误差** | MASK 透光低估 34–50% 且随网格对齐变化；墙根过暗 9–14%（§16） | 架构取舍：0.2 m 保守体素化把薄平面写进两层 | [实测] |
| **问题到现在才暴露** | 无截图、无带太阳的真实场景、无运动测试 | 验证流程缺口，已由三层效果测试补上 | [实测] |

### 11.3 重构原则

1. 保留世界体素 + 屏幕 probe 核心（W4a/W4b 的数据结构、追踪与 4 + 6 pass 结构）。
2. 先确认根因再改（R0），不按猜测改代码。
3. 每个单元用效果测试验收；数值 oracle 通过不再等于完成。
4. 不放宽现有断言；新阈值写进测试。

### 11.4 单元

| 单元 | 内容 | 规模 | 解决 |
| --- | --- | --- | --- |
| **R0 根因确认** | (a) 关闭阴影区天空镜面后截图，确认灰蓝是否来自镜面；(b) 导出体素存储（`page.mjs::voxels`，已写未跑），与 CPU 独立太阳可见性对比，验证真实 VSM 下的体素直射；(c) 开阔地面“只有天空”时 D 与主渲染 diffuse IBL 对比，确认物理天空单位 | 小 | 决定 R1/R2 的具体做法 |
| **R1 实现层修复** | 运行时切换 GI 崩溃；能量标定（gather 起点偏移、余弦截断，目标解析场景 ±10%）；`gi-sun-bounce` 增加物理天空场景锁住单位；R0 发现的 VSM / 单位问题 | 小 | 偏暗（部分）、崩溃 |
| **R2 镜面遮蔽** | 屏幕 probe 已知 36 条射线中哪些到达天空：按方向存天空可见性（低阶 SH，半分辨率）；NativeSurface 在反射方向上衰减天空镜面；roughness > 0.4 时用 probe 辐射度 SH 作为间接镜面 | 中（约 4 MB，+0.2–0.4 ms） | **灰蓝** |
| **R3 时域稳定** | 时域累积移到 probe SH：probe 世界空间重投影，历史权重随累积帧数增长到 1/16，方差钳制；射线方向改为确定性低差异序列；世界体素光照改为渐变混合，可见体素提高更新频率；D 上采样前加 2 遍边缘保持空间滤波，并向 TAA 输出响应掩码 | 大（+0.6–1.0 ms） | **闪烁** |
| **R4 管线衔接** | 场景发布在提交时生成不可变快照令牌（实例 / 材质 / 几何），GI 只消费已提交令牌；帧间 pump 改为帧内固定预算步骤（每帧在帧命令中编码 N 批世界构建）；NativeSurface 始终编译 D 绑定，GI 关时绑定 1×1 中性 D，切换不再改变 profile | 大 | 竞态整类问题；切换重编 |
| **R5 薄几何** | MASK 覆盖率按单层累计（同一三角形相邻层不重复阻挡）；墙根接触遮蔽由屏幕短追踪长度标定；质量档可选 0.1 m L0 | 中 | MASK、墙根 |

顺序：R0 → R1 → R2 → R3 → R4 → R5。R2、R3 对应用户可见的两个问题；R4 应在继续加功能前完成，否则 R2/R3 会继续撞上同类竞态。

### 11.5 验收（W6 完成条件）

| 范围 | 指标 | 目标 |
| --- | --- | --- |
| `gi-sun-bounce` | 能量 ±25%（天空 ±15%）、R/B 与 G/B ±15%、可加性 10%，含新增物理天空场景 | 全部通过 |
| Sponza 效果测试 | 阴影区光色 R/B | ≥ 0.85 |
| Sponza 效果测试 | 阴影亮度 GI 开 / 关 | 0.5–3 倍 |
| Sponza 效果测试 | 静止 D 时域 CV；CV > 10% 像素 | ≤ 0.05；≤ 2% |
| Sponza 效果测试 | 推移 / 摇镜 D 闪烁像素 p95 | ≤ 2% |
| Sponza 效果测试 | 静止最终画面噪点像素 GI 开 − 关 | ≤ 1% |
| Sponza 效果测试 | 运行时切换 GI | 无错误 |
| 性能（1650 Ti） | Sponza / Bistro GPU P95 | < 22 ms |
| 性能（1650 Ti） | GI 合计（世界 + 屏幕 + 镜面遮蔽 + 滤波） | ≤ 4.5 ms |

### 11.6 不做的方案

| 方案 | 理由 |
| --- | --- |
| 回退 Surfel V2 | Sponza 40.57 ms，且同样无镜面遮蔽 |
| 推倒方案 S 重写 | 世界端/屏幕端核心数据结构与成本已验证；问题集中在缺失环节与耦合 |
| 只调参数（加射线、降 α、调亮） | 闪烁与灰蓝的主因是结构性缺口（无镜面遮蔽、时域位置不对），调参只能换取局部改善且吃掉性能预算 |


### 11.7 第一阶段后的修正（2026-11-20 16:15，实测见执行记录 §18）

- **11.2 灰蓝一行**：机位确认（R0），天空镜面占回廊阴影光 94%。
- **11.2 偏暗一行**：VSM 与天空单位均已排除。Sponza 天井按真实网格只能看到 10–23% 的天空，体素多挡 14–26%（R5）。偏暗中的天空部分属于正确遮挡；回廊真正缺的是**太阳多次反弹能量**（D 估计低 20–50 倍），R2 去掉天空镜面后它成为最主要的可见问题。下一步 R1′：用 Sponza 回廊路径追踪参考定位反弹能量缺口。
- **11.5 验收**：“阴影亮度 GI 开 / 关 0.5–3 倍”与“阴影区 R/B ≥ 0.85”的参照（不遮挡天空）在天井中不成立，改为参考项；天空正确性改由 `sky-check`（对比真实网格）门禁。回廊亮度的新判据要等路径追踪参考做出来再定。
- **11.4 R3**：时域累积放在 probe 上之后，`gi-v3-screen` 噪声底 0.241 → 0.028；体素混合不能直接删掉方差项（否则不跟随光照变化），改为变化检测。


### 11.8 方案选择（2026-11-20 17:50，依据：外部调研 + 路径追踪参考 + 性能实测，见执行记录 §19）

> 施工细节、步骤和验收见 [GI W6 最终设计](../../workstreams/gi-w6.md)，它取代本节和 §11.4 的单元顺序。

**决定：保留方案 S 的世界端（稀疏体素 + 体素面光照 + 反馈多次反弹），重构屏幕端。不换世界端表示。**

依据：

1. 外部调研（Lumen、Brixelizer GI、Godot HDDAGI、DDGI、AMD GI-1.0、Radiance Cascades、SSIL、Surfel、Solstice 等，报告 `deep_research/eengine_gi_redesign_review`）：屏幕追踪优先、世界结构兜底、16 px 屏幕 probe、上一帧反馈做多次反弹，这是业界主流结构。Solstice 和 HDDAGI 与方案 S 属于同一类。依赖硬件光追的方案（Surfel GIBS、Kajiya、RTXGI 原版）和 3D Radiance Cascades 不适用。
2. 路径追踪参考（Sponza 3 个机位 + Dungeon 3 个机位，共 4,832 个采样点）：修复步数耗尽返回天空的缺陷后，6 个机位中有 5 个的间接光落在参考值的 0.8–1.2 倍。世界端的光照量级基本正确，原先“多次反弹能量不足、世界端要换成粗 probe 体积”的判断被否定。
3. 性能（GTX 1650 Ti 1080p）：GI 合计 Sponza 5.7 ms、Dungeon 3.3 ms；世界端只占 0.13–0.26 ms，屏幕追踪 1.6–3.7 ms，W6 新加的空间降噪 0.9–1.05 ms。Sponza 超出 4.5 ms 预算，超出部分全部在屏幕端。

W6 单元调整（替代 11.4 的顺序）：

| 单元 | 内容 | 状态 |
| --- | --- | --- |
| R1′ 世界端精度 | 步数耗尽取邻近表面出射光（已实验，待回归）；有顶封闭空间的天空漏光（Dungeon auto-0 2.09×）；太阳反弹偏多（1.4–1.5×）；开阔处天空偏少（0.5–0.7×） | 进行中 |
| **R3′ 屏幕端重构** | 屏幕 probe 只追短射线（2–4 m），更远处读世界体素存好的出射光；按上一帧 probe 辐射度做重要性采样；深度/法线突变处补 probe；两遍空间降噪合并或减半；光照变化按 DDGI 规则调滞后系数 | 下一步（主线） |
| R2 镜面遮蔽 | 保留 | 已实现 |
| R4 管线衔接 | 保留，不变 | 未开始 |
| R5 薄几何 | 降级：体素多挡天空 14–26% 并入 R1′ 定位 | 未开始 |
| 低端档（可选） | 只插值 probe（Lumen Irradiance Field Gather 思路），按性能需要另行原型 | 未开始 |
| 不做 | 世界端换成粗 probe 体积或 SDF 砖块：实测既非画质瓶颈也非性能瓶颈 | — |

验收（W6 新增，与 11.5 并行）：Sponza GI 合计 ≤ 4.5 ms；Sponza、Dungeon 每个机位的参考比值在 0.8–1.25；移动闪烁明显低于 17%（最终目标仍为 11.5 的 2%）。参考比值的测量工具是 `validation/labs/gi-visual/ref-export.mjs` 和 `sponza-reference.mjs --scene=sponza|dungeon`。
