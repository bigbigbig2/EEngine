---
id: design/eengine-vegetation-system-2026-12
state: current
verifies:
  files:
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuInstanceGroups.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/NativePublicationAbi.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/PhysicalSamplingProfile.ts
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/material/StandardAppearanceGraph.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/foliage/FoliageSettings.ts
    - engine/src/render/foliage/FoliageNoise.ts
    - engine/src/render/passes/fsr3/Fsr3FoliagePass.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/lighting_brdf.ts
    - engine/src/shaders/view_geometry_cull.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/gi/gi_view_receiver.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/shaders/native/native_surface_frontend.ts
    - engine/src/shaders/native/native_surface_lighting.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_temporal_seed.ts
    - engine/src/shaders/geometry_source_decode_v5.ts
---

# 植被系统设计：通用双通道 AAA 植被架构（共享物理底座 + 宏观树非程序化通道 + 地被程序化通道）

[执行工作线](../workstreams/vegetation.md) · [日志](../workstreams/vegetation-log.md) · [性能证据](../performance/vegetation.md) · [Native Shading 不变量](../architecture/native-shading.md) · [WebGPU 能力约束](../WEBGPU.md) · [来源账本](../porting/README.md)

---

## 1. 产品合同与决策

### 1.1 产品合同

EEngine 需要一套**通用游戏引擎级、WebGPU Native、AAA 画质的实时植被系统**，能够稳定承载任意用户场景中的森林、树林、灌木、草地、蕨类与地表碎物，并与现有 Virtual Geometry、Visibility Buffer、VSM、Screen Probe GI、XeGTAO 及 FSR3/TAA 完整闭合。

**硬约束（不可妥协）：**
1. **Native Shading 与零回读不变量**：保持 Full-rate native、`Material Graph` 生成 native GPU code、命令随实际 `Program/ExecutionBin` 增长；禁止本帧 GPU→CPU→GPU 控制回读与功能私有的 `queue.submit`；`Renderer` 只作 composition root，全部跨 pass 寿命与读写序由 FrameGraph 显式表达。
2. **设备能力与绑定硬顶**：必须满足 `engine/src/gpu/PhysicalSamplingProfile.ts:42-49` 的核心下限（每 stage 采样纹理 `≤ 16`、采样器 `≤ 8`、存储缓冲 `≤ 16`、绑定组 `≤ 4`、存储纹理 `≤ 2`）与 `RendererCore.ts:2296-2307` 的实际协商上限（桌面采样纹理 `≤ 19`）；能力受限时必须按声明的最小等价路径退化或显式拒绝，禁止静默越界。
3. **非植被零回归（`p = 0%` 零税）**：对无植被/无风场景（如 Bistro、Sponza），非风实例的裁剪、光栅、方向光、GI、着色与时间序列路径在绑定数、ALU、工作集与帧耗时上不得新增可测回退。
4. **引擎能力与场景内容彻底解耦**：引擎只提供通用植被抽象与渲染通道，禁止任何面向单一资产（如 `polyhaven_pine_fir_forest.blend`）的专用拆件格式、硬编码材质名或特化管线；外部场景只作为常规输入与验收标杆。
5. **上游来源严格核读与许可合宪**：所有核心着色、风场、Impostor、程序化散射与接触阴影必须优先忠实移植已核读源码的成熟开源引擎/库（仅 `MIT` / `Apache-2.0` / `BSD-2/3` / `Zlib`）；禁止未核源码即下结论，也禁止自创简化玩具算法导致闭环后画质或性能返工。

**目标（画质、规模与帧预算；未实测项均为推算，验收阈值以[工作线 M1 卡](../workstreams/vegetation.md#m1植被物理着色与全局双帧风场共享底座)为准）：**
- **画质目标**：逆光树冠呈现清晰的暖绿前向次表面透射与着色半影、深影处无异常自发光；宏观树与地被在风场下连贯摆动且 TAA/FSR3 无鬼影拖影、GI 探针不因位移丢弃、VSM 阴影不游泳不每帧爆页；远景树冠与近景几何平滑衔接无 pop-in 与过暗剪影。
- **规模目标**：单场景支持 `10^4` 级宏观树实例（1 棵树 = 1 个常规实例，含多级 LOD/Virtual Geometry 与远景 Impostor）叠加 `10^5–10^6` 级相机周围实时程序化地被实例（与地图总面积解耦，4 km² 与 200 m² 同 GPU 耗时）。
- **整帧增量目标（1080p，RTX 2060 SUPER，推算）**：
  - M1 共享物理底座（直光/IBL 次表面 + 双帧风场全链路）：整帧植被场景增量目标 `≤ 0.8 ms`，非植被场景 `0 ms` 回归；
  - 完整双通道森林标杆（M1–M4 全开，含 VSM + TAA/FSR3）：1080p 稳态 `≥ 60 FPS`（总 GPU `< 16.6 ms`，M2–M4 子通路预算在各模块进入时核定）。

**假设：**
- 宏观乔木与静态建筑/地形同属内容创作资产（美术摆放或离线散射后以常规场景实例加载），以完整树实例进入 `GpuScene`。
- 4 GB 内存设备按工作集和能力分档，不承诺极端复杂森林全特效常驻。

**非目标：**
- 不做植被交互物理折断、火焰燃烧或可破坏树木拓扑重组。
- 不在 WebGPU 上复刻 UE 5.7 Nanite Voxels 的逐砖软件体素光栅器。
- 不恢复已退役的旧版 207 万静态零件平铺与 OEGPACK 7 `AssemblyDag` 方案（归档见 [历史设计](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md)）。

### 1.2 候选比较与选型决策

**决策：`选定` 路线二（通用双通道 AAA 植被架构：共享物理底座 + 通道 A 非程序化宏观树 + 通道 B 程序化 GPU 地被散射）。**

| 维度 | 候选 1：百万静态零件平铺 + `AssemblyDag`（已退役） | **候选 2（选定）：通用双通道架构（宏观树常规实例 + 地被 GPU 程序化通道）** | 候选 3（最强备选，否决）：UE 5.7 Nanite Voxels 软光栅 |
| :--- | :--- | :--- | :--- |
| **关键数据流** | 离线把单株树拆成 50–150 个碎件与草叶，全图静态塞入 `GpuScene`（百万级实例），引入专用装配 DAG 容器 | **通道 A（非程序化宏观树）**：1 棵树 = 1 实例进 `GpuScene`，复用模块 A 组剔除 + Virtual Geometry + 远景双轨 Octahedral Impostor；**通道 B（程序化地被）**：GPU Compute 在相机周围滑窗实时散射草/苔藓/碎叶进独立 24 B/实例缓冲，不进 `GpuScene`；**共享底座**：双面 SSS + 双帧风场 + VSM 静动分离 | 离线把断续树叶体素化为稀疏体素砖，运行时用 Compute 64-bit 原子深度测试软光栅直接写 VisBuffer |
| **更新频率与复杂度** | 随全图总草木面积线性爆炸，实例表、VSM 与 GI 世界结构全线承压 | 宏观树 $O(N_{\text{visible\_trees}})$；地被只随相机滑窗面积恒定（与世界总面积无关）；VSM 稳态 0 脏页短路 | 高密树冠远景稳定，但每帧软件光栅带宽与原子竞争随屏幕覆盖率急剧上升 |
| **总成本与质量风险** | 实例开销、显存、打包复杂度全面失控；换场景即失效 | 业界十年 AAA 标配，结构正交、低风险；主要风险在于风位移多消费者同步与 Impostor 过渡匹配（均可在模块内显式验证） | WebGPU 核心规范无 64-bit 原子与 Mesh Shader，只能走 32-bit CAS 或高开销两遍模拟；离线体素烘培链极重 |
| **成熟开源来源** | 无标准引擎对照（自造格式） | **Filament** (`Apache-2.0`)、**WickedEngine** (`MIT`)、**SmartImposter / Godot-Octahedral-Impostors** (`MIT`)、**bevy_feronia** (`Apache-2.0`)、**Quick_Grass** (`MIT`)、**Bend SSS** (`MIT`)、**Timberdoodle** (`Apache-2.0`) | 无可用 WebGPU / MIT-Apache 开源实现 |
| **集成与删除代价** | 高污染，需重构容器与核心渲染多处 | 低耦合：M1 仅扩展材质/风场与 4 个现有几何消费者；M2/M3 为独立可插拔通道，删除旧死链成本可控 | 需新建整套离线体素 cooker、软件光栅器与体素着色消费链，远超 WebGPU 收益边界 |
| **可观察否决条件** | 已证伪（松林拆件膨胀至 119–207 万实例） | 若 M1 全链路开启后非风场景产生可测回归、或 M2 Impostor 无法在 1080p 压住远景几何开销、或 M3 无法在有界预算内产出稳定地被，则对应模块触发否决 | WebGPU 缺乏原生 64-bit 原子与软光栅带宽红利，当前设备档位直接否决 |

**为什么不选最强备选（候选 3）**：WebGPU 规范不保证 `atomicMax(u64)` 与硬件 Mesh Shader，软件体素光栅在中小规模树冠上反而慢于硬件光栅 + Octahedral Impostor，且无法解决地被程序化散射问题；而候选 2 正是 UE4/5.0–5.6（HISM + Impostor + LandscapeGrass）、WickedEngine（Object + Impostor + `wiHairParticle`）、O3DE、Horizon Forbidden West 与 Ghost of Tsushima 的共同工业标准。

**会推翻当前决策的客观证据**：仅当未来 WebGPU 普及原生 64-bit 原子与 Mesh Shader，且远景 Impostor 在密集森林近中景过渡带出现不可调和的视觉穿帮（无法通过多视角视差与覆盖率 mip 解决）时，才值得重新评估稀疏体素远景表达。

---

## 2. 现役与目标边界

### 2.1 现役真实执行链路与关键缺口

当前主干（基于模块 A 提交 `ad7efeb3`）的一帧几何、光照与着色真实执行链路如下：

1. **材质编译与发布**：
   - `engine/src/material/StandardAppearanceGraph.ts:98-108` 与 `CanonicalMaterial.ts:436-445` 仅导出 `translucencyColor`（RGB）与 `translucencyWeight`（标量），**缺少** `subsurfacePower`（前向散射锐度）、`subsurfaceThickness`（叶片厚度）与风场参数（`windStrength`、`windFlutter`）。
   - `engine/src/gpu/GpuNativeMaterialScene.ts:806-830` 通过 `nativeSurfaceBindingGroups(...)` 计算 provider 纹理占用并规划物理纹理槽；`GpuNativeMaterialPublication.ts:248-295` 维护 `NATIVE_MATERIAL_HASHED_ALPHA_FLAG = 4` 与 `rasterClasses` 去重键，尚无风动分类位。
2. **实例表与空间组前置剔除（模块 A 已闭合）**：
   - `engine/src/gpu/GpuInstanceAbi.ts:18-68`：`GPU_INSTANCE_FLAGS` 低 16 位中 **bit 13 (`1 << 13`) 与 bit 15 (`1 << 15`) 空闲**（且 `GpuInstanceGroups.ts:51-53` 的 `flags_and` / `flags_union` 天然覆盖低 16 位）；`EEngineInstanceRecord.bounds_max.w`（字节偏移 `60..63`，`GpuInstanceAbi.ts:60,116,276`）全仓 `rg` 核实**零读者**，且 `GpuScene.ts:1445` 静态 patch 仅写前 12 字节 `bounds_max.xyz`，与 `bounds_min.w`（字节 `44..47` 存 `geometry_generation`）完全同构。
   - `engine/src/shaders/view_geometry_cull.ts:82-270` 执行 `cull_groups → cull_instances → indirect_snapshot → emit_visible_seeds`；`view_geometry_selection.ts:353-381` 对非双面实例启用静姿法线圆锥剔除；`view_geometry_packet.ts:248-275` 对可见簇执行静姿 `micro_cull` 逐三角形屏幕视锥/微面积剔除。
   - **缺口①（保守剔除）**：风位移会让树冠顶点超出静姿 AABB 并改变三角形朝向与屏幕位置；若不在 `cull_groups`/`cull_instances`/`select_nodes`/`select_groups` 外扩保守风振幅、不在 `select_groups:353` 对风动实例禁用圆锥剔除、不在 `view_geometry_packet:248` 跳过静姿 `micro_cull`，风吹树冠会在视口边缘与斜视角闪烁丢面。
3. **主视 VisBuffer 光栅与全部几何重建消费者（5 处源码已全核）**：
   - 消费者 1 — **VisBuffer 光栅** `engine/src/shaders/native/native_packet_visibility.ts:38-41,148-200`：仅用静态 `instance.object_to_clip * local_pos`；`@group(1)` 目前仅在 `hashed && fast` 时用 `@binding(0)`（`foliage_noise`，Fragment 阶段），`@binding(1..3)` 空闲；`vertexSpace === "view"`（line 36）用于 GI Surface Cache 卡片捕获。
   - 消费者 2 — **方向光 VSM 预计算** `engine/src/shaders/opaque_directional_light.ts:51-86,186,215-220`：通过 `opaque_directional_plane` 与 fallback `native_geometry_setup` 从静姿顶点重建世界三角形平面并采样 VSM，随后写出 `vec4f(unshadowed_irradiance, shadow)`（深影 `shadow == 0` 时直接写 `(0,0,0,0)`）；仅占用 `@group(0)` 与 `@group(1)`，`@group(2)` 完全空闲；当前未持有 `view_projection`。
   - 消费者 3 — **GI 屏幕探针与像素时域重建** `engine/src/shaders/gi/gi_view_receiver.ts:43-90`（被 `gi_screen_probe.ts:322` `gi_screen_probe_place` 与 `:2270` `gi_pixel_temporal_resolve` 共用，宿主绑定在 `GiScreenProbes.ts:1020-1034,1268-1281`）：调用 `native_geometry_setup` 重建像素世界坐标，并在 **`gi_view_receiver.ts:84` 严格校验 `abs(clip.z / clip.w - depth) <= 0.0001`**！
     - **缺口②（致命同步缺口）**：若只改光栅 VS 与 `NativeSurface` 而漏改 `opaque_directional_light.ts` 与 `gi_view_receiver.ts`，则风动像素的 VSM 阴影会错位游泳，且 **100% 风动叶片像素因深度误差 `> 0.0001` 被 `gi_view_read_winner` 判为无效，导致整个树冠丢失 GI Screen Probe**！
     - **缺口③（无 `native_constants` 读取缺口）**：`opaque_directional_light.ts`、`gi_view_receiver.ts` 及纯不透明（`program === null`）的 `native_packet_visibility.ts` **均不绑定 `native_publication`/`native_constants`**，仅读取 `frame_instances: array<EEngineFrameInstanceRecord>`；因此风动强度与抖动幅度**必须**随实例记录发布（打包进 `bounds_max.w`），不能只放在材质常量池里。
   - 消费者 4 — **NativeSurface 与 Temporal Seed** `engine/src/shaders/native/native_surface_frontend.ts:27-51`、`native_surface.ts:1031-1128,1550`、`native_temporal_seed.ts:65-86`：当前 `native_temporal_seed.ts:69` 仅通过刚体矩阵 `eengine_instance_previous_from_current(instance) * vec4f(position, 1.0)` 计算上一帧位置，**完全不含风位移差分**，风吹树叶必出 TAA/FSR3 鬼影；且 `NativeSurfaceSettings` 当前只有 `inverse_view_projection`，缺少 `view_projection`（可由 `frame.camera` GPU `copyBufferToBuffer` 零回读拷贝）。
   - 消费者 5 — **VSM 阴影光栅** `engine/src/shaders/vsm/vsm_geometry.ts:219`：当前静态渲染；**M1 刻意保持 VSM 静态/刚体**（防止风吹每帧全页失效，静动双层 VSM 与 WPO Disable Distance 归属 M4）。
4. **物理光照与次表面散射**：
   - `engine/src/shaders/lighting_brdf.ts:113-116,154-155` 当前仅做 `saturate(dot(-n, l)) * translucency / PI`，**无**视角依赖前向透射（太阳穿透叶片的暖绿高光）、**无**厚度调制、**无** IBL 间接光次表面穿透。
   - `engine/src/shaders/native/native_surface_lighting.ts:48` 在调用 `apply_direct_physical` 前把 `product.rgb * native_light_visibility(product.a, micro_visibility)` 预乘在一起，丢失了独立 `visibility` 标量，导致无法实现 Filament 的着色半影（`mix(subsurfaceColor, Fd, pow4(visibility))`）。
5. **顶点色缺省陷阱**：
   - `engine/src/shaders/geometry_source_decode_v5.ts:129-132`：当网格无顶点色流（`(f.mask & 32u) == 0u`）时 `frame_vertex_color_v5` 返回 `vec4f(1.0)`。若风位移直接拿 `color.r` 作主干权重，未刷顶点色的树木根部会整体飘离地面，**必须**检查 `(format.mask & 32u) != 0u` 并在缺失时退化为物体空间高度归一化权重。

### 2.2 保留、改造与删除边界

| 类别 | 模块 / 文件 | 处理方式与理由 |
| :--- | :--- | :--- |
| **保留复用** | 模块 A 组剔除与 `emit_visible_seeds`（`ad7efeb3`）、NVTT `AlphaCoverage`（`nvtt-bilinear-coverage-v1`）、Godot Alpha Hash + EA `FAST`（`foliage_sampling.ts`、`FoliageNoise.ts`）、`Fsr3FoliagePass.ts`、`NativeTaaRuntime.ts`、`v0-q-metric.mjs` v2、`Cardify.cpp` | 均已通过真实 GPU 验证且与通用双通道架构正交 |
| **M1 改造** | `CanonicalMaterial`、`StandardAppearanceGraph`、`GpuInstanceAbi`、`GpuInstanceGroups`、`GpuScene`、`GpuNativeMaterialPublication`、`GpuNativeMaterialScene`、`lighting_brdf`、`native_surface_lighting`、`native_surface`、`native_surface_frontend`、`native_temporal_seed`、`native_packet_visibility`、`opaque_directional_light`、`gi_view_receiver`、`GiScreenProbes`、`OpaqueDirectionalLightPass`、`ViewGeometryExecution`、`view_geometry_cull/selection/packet` | 落地共享植被着色（Filament `41f996de8f`）与双帧风场（WickedEngine `0c97cfcd`）完整端到端闭环 |
| **M2–M4 新增** | 通道 A 宏观树 Octahedral Impostor（M2）、通道 B 程序化 GPU 地被散射 + Bend SSS 接触阴影（M3）、VSM 静动分离缓存 + WPO Disable Distance（M4） | 按独立模块卡依次进入，各管各的 GPU 工作集与历史 |
| **已归档 / M5 清理边界** | `docs/history/design/eengine-vegetation-instance-hierarchy-2026-11.md`（已归档）；旧 119 万零件拆分试点目录（`tools/pine-forest-pipeline/` 全部 62 文件，仅将 3 项材质测试依赖的 42 行辅助迁至 `engine/tests/fixtures/pine-needle-material.mjs`）及无消费方的旧切包脚本（`engine/tools/vegetation/{cells.mjs, quantization-report.mjs}` 与 `vegetation-cells.test.mjs`）在 M5 彻底删除；`OegPackV7.ts`/`VegetationSections.ts`/`AssemblyDag.cpp`/`Cardify.cpp` 以及被现役 GI P2-1b `offline-mask-coverage.mjs` 与 `cook-offline-scene.mjs` 消费的 5 个冻结工具脚本按底层保留且零运行时植被消费 | 彻底清除退役拆件流水线且不破坏 GI Mesh-SDF / 离线 MASK 烘焙与 WASM 字节校验 |
| **外部标杆素材** | `D:/data/opensourceModel/forest/polyhaven_pine_fir_forest.blend`（原版未拆件常规场景） | 仅作常规场景输入与 M5 综合验收标杆，绝不引入资产特化代码 |

### 2.3 目标总架构与跨模块锚点

```mermaid
flowchart TB
  subgraph Shared["共享物理底座（M1 + M4）"]
    WIND["GlobalWindField (M1)\n1x Compute -> 256x256 rgba16float\n.rg=curr / .ba=prev"]
    SSS["植被次表面 BRDF + IBL (M1)\nFilament 41f996de8f\n前向散射 + 着色半影 + 间接透射"]
    VSM4["VSM 静动分离 + WPO 截断 (M4)\n静态缓存页 + 动态稀疏页"]
  end

  subgraph ChanA["通道 A：非程序化宏观树（M2）"]
    SCENE["GpuScene 常规树实例\n1 棵树 = 1 实例 + 64-slot 空间组"]
    SPLIT["cull_instances 距离/像素分流"]
    VG["近中景：Virtual Geometry\nVisBuffer + HAS / FAST 透明"]
    IMP["远景：Octahedral Impostor (M2)\n1x drawIndexedIndirect + 视差深度"]
    SCENE --> SPLIT
    SPLIT -->|近中景| VG
    SPLIT -->|远景| IMP
  end

  subgraph ChanB["通道 B：程序化地被（M3）"]
    SURF["地形/表面属性 + 密度图 + 排斥掩码"]
    SCAT["GpuFoliageScatter (M3)\n16m 滑窗 Compute 散射 + 24 B/实例\n双阶段 HZB 剔除（不进 GpuScene）"]
    BEND["Bend SSS 屏幕接触阴影 (M3)"]
    SURF --> SCAT
    SCAT --> BEND
  end

  WIND --> VG
  WIND --> SCAT
  VG --> LIGHT["OpaqueDirectionalLight + GiScreenProbes + NativeSurface"]
  IMP --> LIGHT
  SCAT --> LIGHT
  VSM4 --> LIGHT
  BEND --> LIGHT
  SSS --> LIGHT
  LIGHT --> TAA["NativeTemporalSeed -> TAA / FSR3"]
```

**跨模块锚点（M1 锁死，后续 M2–M5 不得推翻）：**
- **V1（实例与内容边界）**：`GpuScene` 只放宏观场景实例（1 棵树 = 1 实例）；程序化地被必须驻留独立有界缓冲，严禁写入 `GpuScene`。
- **V2（实例位与参数承载）**：`GPU_INSTANCE_FLAGS.WindAnimated = 1 << 13`（归入 `GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK`），`HasImpostor = 1 << 15` 预留给 M2；每实例风参 `(windStrength, windFlutter)` 打包进 `EEngineInstanceRecord.bounds_max.w`（字节 `60..63`，`pack2x16float`），零新增存储缓冲，保证全部 4 个几何消费者零 `native_constants` 直读。
- **V3（双帧风场唯一真源）**：`GlobalWindField` 是唯一风位移真源（`256×256 rgba16float`，`.rg=curr`、`.ba=prev`，世界 XZ 环绕）；所有消费风位移的 pass 必须共享同一份 WGSL 位移核 `foliage_wind_displace(...)`，禁止各 pass 自行近似。
- **V4（全消费者位移一致性）**：`native_packet_visibility`、`opaque_directional_light`、`gi_view_receiver` 与 `native_surface_frontend` 必须对同一 `WindAnimated` 顶点产出完全一致的当前帧世界坐标与裁剪坐标（同用 `view_projection * vec4f(world_pos + disp_curr, 1.0)`），GI Surface Cache 卡片捕获与 M1 VSM 保持静姿。
- **V5（非植被零税隔离）**：`NativeSurface` 与 `native_packet_visibility` 仅在材质/路由具备 `wind === true` 时绑定风场资源，非风路由保持既有管线、绑定数与零额外采样；`OpaqueDirectionalLight` 与 `GiScreenProbes` 在无风实例时通过 `WindAnimated` 标志分支跳过风场采样与三角位移。
- **V6（上游许可与核读门槛）**：任何上游核仅在「固定 commit + 宽松许可核对 + 源码核读 + 独立语义测试 + 真实生产消费」五者全部满足后，方可在[来源账本](../porting/README.md)标为「已采用」。

---

## 3. 下一模块（M1）的端到端闭环：植被物理着色与全局双帧风场

本节定义 **M1 整张生产模块卡** 的完整端到端闭环，由同一张[工作线 M1 卡](../workstreams/vegetation.md#m1植被物理着色与全局双帧风场共享底座)连续完成，不按内部步骤单独交付或提交。

### 3.1 Producer → Product → 全部直接 Consumers

| 角色 | Owner / 文件 | 频率 | 产出 / 消费关系 |
| :--- | :--- | :--- | :--- |
| **Producer A** | `GlobalWindField`（新增 `engine/src/render/foliage/GlobalWindField.ts` + `engine/src/shaders/foliage/foliage_wind.ts`） | 每渲染帧 1× Compute（仅当风速 `> 0` 或需要清零/首帧初始化；否则常零纹理免 dispatch） | 产出 FrameGraph 持久导入资源 `windFieldTexture`（`256×256 rgba16float`，`.rg=curr` / `.ba=prev`）、`windFieldUniform`（`64 B`）与线性环绕采样器 `windSampler` |
| **Producer B** | `CanonicalMaterial.ts` + `StandardAppearanceGraph.ts` + `GpuNativeMaterialPublication.ts` + `GpuNativeMaterialScene.ts` + `GpuScene.ts` + `GpuInstanceAbi.ts` + `GpuInstanceGroups.ts` | 材质编译 / 实例发布与增量 `patch()` 时 | 扩展材质外观输出 `subsurfacePower`、`subsurfaceThickness`（供 `NativeSurface`），写入 `NATIVE_MATERIAL_WIND_FLAG = 8`、`GPU_INSTANCE_FLAGS.WindAnimated = 1 << 13`、打包 `(windStrength, windFlutter)` 进 `EEngineInstanceRecord.bounds_max.w`；`GpuInstanceGroups` 记录 `flags_union` 中的 `WindAnimated` 位 |
| **Consumer 1（剔除与微剔除）** | `view_geometry_cull.ts`、`view_geometry_selection.ts`、`view_geometry_packet.ts`、`ViewGeometryExecution.ts` | 每主视帧 | `cull_groups` / `cull_instances` / `select_nodes` / `select_groups` 对 `WindAnimated` 组与实例按统一保守余量 `wind_max_disp` 外扩世界 AABB；`select_groups:353` 对 `WindAnimated` 关闭静姿法线圆锥剔除；`view_geometry_packet:248` 对 `WindAnimated` 跳过静姿 `micro_cull`（零新增绑定） |
| **Consumer 2（主视 VisBuffer 光栅）** | `native_packet_visibility.ts`、`ViewGeometryExecution.ts` | 每主视帧（仅 `wind === true` 路由） | 在 `@group(1) @binding(1..3)`（`VERTEX` 可见）读取双帧风场；对 `WindAnimated` 实例计算 `world_pos_curr = world_rest + foliage_wind_displace_curr(...)` 并以 `view.clip_from_world * vec4f(world_pos_curr, 1.0)` 输出裁剪坐标；非风路由与 GI Surface Cache 卡片捕获（`vertexSpace === "view"`）保持原路径 |
| **Consumer 3（全分辨率方向光 VSM）** | `opaque_directional_light.ts`、`OpaqueDirectionalLightPass.ts` | 每主视帧（`OpaqueDirectionalLight`） | 新增 `@group(2) @binding(0..2)` 绑定风场，并在 `OpaqueDirectionalView` 中由 `camera` GPU 拷贝 `view_projection: mat4x4f`；仅在 `(instance.source.flags & WindAnimated) != 0u` 时位移三角形三顶点再构建 `world_plane` 与 fallback `native_geometry_setup`，保证 VSM 阴影紧贴风动树叶 |
| **Consumer 4（GI 屏幕探针与时域重建）** | `gi_view_receiver.ts`、`GiScreenProbes.ts` | 每启用 GI 的主视帧（`gi_screen_probe_place` + `gi_pixel_temporal_resolve`） | 在共享 `@group(0) @binding(10..12)` 绑定风场；`gi_view_read_winner` 调用统一的 `native_geometry_setup` 对 `WindAnimated` 实例施加同一当前帧位移并使用 `gi_view_camera.view_projection_matrix`，保证 `abs(clip.z / clip.w - depth) < 1e-6 ≤ 0.0001`，消除风动树冠 GI 探针丢弃 |
| **Consumer 5（NativeSurface + Temporal Seed）** | `native_surface_frontend.ts`、`native_surface.ts`、`native_temporal_seed.ts`、`NativeSurface.ts` | 每主视帧（仅 `profile.wind === true` 的 bin 绑定风场） | `@group(2) @binding(5..7)` 绑定风场，`NativeSurfaceSettings` 由 `frame.camera` 拷贝 `view_projection: mat4x4f`；`native_geometry_setup` 输出位移后的 `p0..p2`、`world_plane` 与精确重心导数；`profile.finalPixel && profile.wind` 时同步计算三顶点 `p0_prev..p2_prev = (prev_from_curr * world_rest_i) + disp_prev_i`，重心插值得到精确 `previous_world` 传入 `seed_surface`，为 TAA/FSR3 产出亚像素风动运动向量 |
| **Consumer 6（双面物理次表面光照）** | `lighting_brdf.ts`、`native_surface_lighting.ts`、`native_surface.ts`（`native_environment`） | 每主视帧（所有含 `translucencyWeight > 0` 的像素；其余像素零额外分支代价） | 忠实移植 Filament `41f996de8f` 直光次表面（球面高斯 `exp2` 前向透射 + 厚度调制 + 基于独立 `visibility` 的着色半影）与 `evaluateSubsurfaceIBL` 间接光次表面穿透，彻底替换旧极简透射代码 |

### 3.2 跨边界数据契约与核心数学

#### (1) `WindFieldUniform`（64 B，16 B 对齐）

| 偏移 | 字段 | 类型 | 单位与语义 | 有效零 / 无效域 |
| :--- | :--- | :--- | :--- | :--- |
| `0..15` | `direction_speed_gust` | `vec4f` | `.xy` = 归一化风向 XZ，`.z` = 基础风速（m/s，`≥ 0`），`.w` = 阵风强度（`0..2`） | `z == 0 && w == 0` 表示完全无风；非有限值在 CPU 侧拒绝抛 `RangeError` |
| `16..31` | `time_params` | `vec4f` | `.x` = 当前累积相位时间 `t_curr`（s），`.y` = 上一帧相位时间 `t_prev`（s），`.z` = 阵风空间频率（1/m，默认 `0.06`），`.w` = 高频叶抖频率（rad/s，默认 `5.2`） | 首帧或 reset 后 `t_prev == t_curr`（保证首帧风动速度为 0） |
| `32..47` | `domain_params` | `vec4f` | `.x` = 纹理覆盖边长倒数 `1 / worldExtent`（默认 `1 / 128.0` m⁻¹），`.y` = 全局最大位移封顶 `maxDisplacement`（m，默认 `1.5`，同步写入剔除余量），`.z` = `flags`（`bit0`: 1=已就绪非零风场，0=静态零风快速短路），`.w` = 风场代次 `generation`（`bitcast<u32>`） | `flags == 0` 时所有消费者无需纹理采样直接返回 `vec3f(0.0)` |
| `48..63` | `flutter_params` | `vec4f` | `.x` = 阵风推进速度（m/s），`.y` = 主干弯曲刚度系数，`.z` = 叶片法向抖动幅度系数，`.w` = 保留 `0.0` | 非负有限值 |

#### (2) `WindFieldTexture`（`256×256 rgba16float`，`512 KiB`）

忠实移植 **WickedEngine `0c97cfcd` `shaders/windCS.hlsl` + `globals.hlsli::sample_wind / sample_wind_prev`** 的单纹双帧架构：
- **通道语义**：`.rg` = 本帧水平风向量 `(wx_curr, wz_curr)`（米级归一化力向量），`.ba` = 上一帧水平风向量 `(wx_prev, wz_prev)`；
- **执行方式**：每帧 1× Compute（`workgroup_size(8, 8)`，`32×32` 组）读写 ping-pong 两张 `256×256 rgba16float`（`prevTex` 仅读 `.rg` 拷贝到 `currTex.ba`，新计算本帧写入 `currTex.rg`），避免读写同纹数据冒险；
- **为什么必须存双帧而不是用 `t_prev` 重算**：用户运行时动态调大风速、改变风向或触发阵风脉冲时，仅靠 `t_prev` 重算会把上一帧误算成新风向，瞬间破坏运动向量并导致整片森林在 TAA/FSR3 下拖影炸裂；直接将上一帧已提交的真实 `.rg` 搬运到 `.ba`，无论风参如何突变，运动向量都严格精确。
- **纹理采样与包装**：世界 XZ 坐标经 `uv = world_pos.xz * domain_params.x`（`addressModeU/V = "repeat"`，`magFilter/minFilter = "linear"`）单次硬件双线性 `textureSampleLevel(..., 0.0)` 读取。

#### (3) 实例与顶点级风参契约（零新增存储缓冲）

- **实例级（`EEngineInstanceRecord.bounds_max.w`，字节 `60..63`）**：
  - `pack2x16float(vec2f(clamp(windStrength, 0.0, 4.0), clamp(windFlutter, 0.0, 4.0)))`，以 `u32` 比特写入 `bounds_max.w`；非风实例恒写 `0u`（全零 f16 对 `(0.0, 0.0)`）。
  - 材质动态 `patch()` 修改 `windStrength` / `windFlutter` 或切换 `WindAnimated` 时，与 `flags` 一起在 `GpuScene.patch()` 中同步更新该 4 字节及所属 `GpuInstanceGroups` 脏组。
  - **为什么放在 `bounds_max.w`**：全仓 12 个 `bounds_max` 消费者仅读 `.xyz`（已通过 `rg` 逐一核实）；`bounds_min.w`（字节 `44..47`）已先例存放 `geometry_generation`。此举使 `opaque_directional_light`、`gi_view_receiver` 与纯不透明 `native_packet_visibility` 无需引入 `native_publication` 即可零额外缓冲读取每实例风参。
- **顶点级（`vertexColor` RGBA8 + 无顶点色安全退化）**：
  - 当 `(resident_v5_format(cluster).mask & 32u) != 0u`（存在 authored 顶点色）：
    - `R` = 主干/主枝弯曲权重（根部 `0` → 冠顶 `1`）
    - `G` = 细枝/叶片高频抖动权重（主干 `0` → 叶尖 `1`）
    - `B` = 枝条独立随机相位（`0..1 → 0..2π`）
    - `A` = 冠层宏 AO（`1` = 外层受光，`<1` = 内膛自遮蔽，可与材质 AO 复合）
  - 当 `(resident_v5_format(cluster).mask & 32u) == 0u`（资产未刷顶点色，如普通开源 glTF / PolyHaven 树木）：
    - 禁止直接消费 `frame_vertex_color_v5` 的 `vec4f(1.0)` 默认值（会导致树根浮空）；改为由物体空间包围盒实时推导：
      - `h = saturate((local_pos.y - instance.bounds_min.y) / max(instance.bounds_max.y - instance.bounds_min.y, 1e-4))`
      - `trunk_weight = h * h`（确保根部 `h = 0` 严格钉地 `0` 位移）
      - `radial = saturate(length(local_pos.xz - center_xz) / max(extent_xz, 1e-4))`
      - `flutter_weight = h * radial`、`branch_phase = fract(dot(local_pos, vec3f(0.37, 0.73, 0.53)))`、`canopy_ao = 1.0`。

#### (4) 三级弧长保长风位移核（共享 WGSL，WickedEngine `0c97cfcd` + CryEngine/O3DE 保长弯曲）

对每个 `WindAnimated` 顶点（给定 `local_pos`、世界静姿 `world_rest`、实例原点 `pivot_world = transform[3].xyz`、实例风参 `(windStrength, windFlutter)` 与帧选择 `use_prev: bool`）：
1. 若 `(wind_uniform.domain_params.z == 0.0)` 或 `windStrength + windFlutter <= 0.0`，直接返回 `vec3f(0.0)`。
2. 采样风场向量 `w_sample = textureSampleLevel(wind_field, wind_sampler, pivot_world.xz * inv_extent, 0.0)`，取 `w_xz = select(w_sample.rg, w_sample.ba, use_prev)`，相位时间 `t = select(t_curr, t_prev, use_prev)`。
3. **一级主干弯曲（弧长保长）**：按 `offset = world_rest - pivot_world`、`bend_xz = w_xz * (windStrength * trunk_weight)`，应用 CryEngine 经典圆弧拉回：`displaced_offset = normalize(offset + vec3f(bend_xz.x, 0.0, bend_xz.y)) * length(offset)`，防止强风下树冠被拉长畸变。
4. **二级枝条正交摆动 + 三级叶片法向高频抖动**：在 `t` 与 `branch_phase` 上叠加随 `length(w_xz)` 调制的次级正交摆动和叶片沿法向微抖（权重乘 `windFlutter * flutter_weight`），对总位移长度施加 `min(len, maxDisplacement)` 硬钳位，确保永不突破保守剔除包围盒。

#### (5) 双面植被次表面散射（忠实移植 Google Filament `41f996de8f`）

- **直光路径**（`lighting_brdf.ts` + `native_surface_lighting.ts`）：
  - 保持 `opaque_directional`（`rgba16float`）格式不变（`rgb` = 未乘阴影的太阳辐照度，`a` = VSM `shadow`；深影 `shadow == 0` 时已写 `(0,0,0,0)`，天然杜绝深洞穴自发光）。
  - 新增 `apply_direct_physical_visible(incident_irradiance, visibility, response, &reflected)`，将 `visibility`（综合 VSM `shadow` 与 `micro_visibility`）独立传入 BRDF，而非在调用前预乘丢失：
    - 正面漫反射着色半影（Filament `surface_shading_model_subsurface.fs:25-33`）：当 `translucencyWeight > 0` 时，`Fd_vis = mix(subsurface_color, vec3f(1.0), pow4(visibility)) * diffuse_no_l`（薄片半影向叶绿素暖色过渡而非死灰）；镜面项仍严格乘 `visibility`。
    - 视角依赖前向透射（Filament `surface_shading_model_subsurface.fs:35-44`）：
      - `scatterVoH = saturate(dot(v, -l))`
      - `forwardScatter = exp2(scatterVoH * subsurfacePower - subsurfacePower)`（以 `exp2` 球面高斯替代高开销 `pow`，保持 `scatterVoH == 1` 时峰值为 `1`）
      - `backScatter = saturate(dot(n, l) * thickness + (1.0 - thickness)) * 0.5`
      - `subsurface = mix(backScatter, 1.0, forwardScatter) * (1.0 - thickness)`
      - 透射可见度由 `mix(visibility, 1.0, 0.15 * (1.0 - thickness))` 仅在 `visibility > 0.0` 时微柔化半影边缘（`visibility == 0.0` 时严格乘 `0.0`，满足深影零漏光不变量）。
      - 最终叠加 `incident_irradiance * subsurface_color * subsurface * RECIPROCAL_PI * base_attenuation`（保持 EEngine 物理光通量归一化）。
- **间接光路径**（`native_surface.ts::native_environment`，忠实移植 Filament `surface_light_indirect.fs:437-447` `evaluateSubsurfaceIBL`）：
  - 当 `material.translucencyWeight > 0.0` 时，利用反向视角 `viewDependent = pow(saturate(dot(v, -n)), 2.0)` 与背面天空辐照度 `back_irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -normal, 0u)`（在 GI 开启近距域时按 `gi_weight` 复用已采样的 `gi_probe` 反向 SH `-normal` 求值 `native_gi_eval_sh_l1(gi_probe, -normal)`，零额外纹理采样！），乘 `(1.0 - thickness) * subsurface_color * occlusion.material_visibility` 叠加至漫反射间接项。
  - 当 `translucencyWeight == 0.0` 时完全跳过（非植被零 ALU、零采样）。

### 3.3 FrameGraph 顺序与生命周期矩阵

**单帧 FrameGraph 执行序（无环、零私有 submit、零 CPU 回读）：**
1. `Wind/update`（Compute，读写 ping-pong `windFieldTexture` + 写 `windFieldUniform`；无风稳态跳过 dispatch）
2. `PackedVisibility`：`cull_groups` → `cull_instances`（保守外扩 `wind_max_disp`）→ `indirect_snapshot` → `emit_visible_seeds` → `select_nodes/groups`（禁用风动圆锥剔除）→ `emit_indexed_packet`（跳过风动静姿微剔除）→ `VisibilityRaster`（风路由读 `windFieldTexture`）
3. `VsmShadow`（M1 保持静姿，读 `frameInstances` v2；不依赖 `Wind/update`）
4. `OpaqueDirectionalLight`（读 `visibility` + `windFieldTexture` + `vsm_atlas`，写 `opaque_directional`）
5. `GiScreenProbes`（若开启：`place` 与 `pixelTemporal` 读 `visibility` + `depth` + `windFieldTexture`）
6. `NativeSurface`（风 bin 读 `windFieldTexture` + `opaque_directional` + `gi`，写 `hdr` + `temporal_seed` + `temporal_response` + `temporal_identity`）
7. `NativeTaa / FSR3`（消费含精确风动运动向量的 `temporal_seed` 与 `Fsr3FoliagePass` 历史保护）

**生命周期矩阵（按 `lifecycle-checklist.md`）：**

| 维度 | 合同定义 |
| :--- | :--- |
| **身份与绑定** | `GlobalWindField` 归 `RendererCore` 持有（与 scene/device 同寿命）；每帧向 FrameGraph 导入只读 `currTex` 视图；材质侧以 `(programKey, hashed, wind)` 区分 `rasterClass` 与 `NativeSurface` bin，旧材质切换风开关触发 `GpuNativeMaterialPublication` 增量重建与 `GpuScene.patch()` |
| **写域与就绪** | 创建时同步分配 `1×1 rgba16float` 常零兜底纹理（`zeroWindTexture`，写 `(0,0,0,0)`）与两张 `256×256 rgba16float` ping-pong 纹理（初始化全清零）。风关闭或 `speed==0 && gust==0` 时绑定 `zeroWindTexture` 且 `flags=0`；**首帧开启风场或从 `0` 切到非零时，`Wind/update` 将新算出的本帧向量同时写入 `.rg` 与 `.ba`（`prev == curr`），确保首帧风动速度严格为 `0`、不产生瞬移伪运动向量** |
| **变化与失效** | ① 动态修改风向/风速/阵风：下一帧 `Wind/update` 将上一帧已提交的 `.rg` 原样搬进 `.ba`、新参数算入 `.rg`，运动向量无缝衔接，无需清 TAA 历史；② 动态改材质风开关/强度：`GpuScene.patch()` 原子更新 `flags.WindAnimated` 与 `bounds_max.w` 并标脏所属 `GpuInstanceGroups`，下一帧 `material_signature` 变更自动通知 Temporal；③ 相机切镜（cut）/ 分辨率变化：沿用既有 Temporal `historyReset`，风场本身在世界空间连续，无需重置风纹理 |
| **三类发布边界** | ① **GPU 同帧写序**：`Wind/update` 在 FrameGraph 中先于所有 4 个消费 pass，由单一 `GPUCommandEncoder` 隐式屏障保证写后读；② **CPU 提交边界**：仅在 `observeSubmission` 确认该帧提交成功后，才翻转 ping-pong 索引并推进 `committedTime`、`committedGeneration`；③ **释放边界**：`destroy()` 或替换资源经既有设备 fence 退役，不销毁仍在飞帧的纹理 |
| **失败、Abort 与 Device Lost** | 若帧在 FrameGraph 编译或编码阶段 Abort/抛错，不推进 ping-pong 索引与 `committedTime`（回滚到上次已提交帧状态，下一帧重算）；发生 `device.lost` 时丢弃所有 `GPUTexture/GPUBuffer/GPUPipeline` 句柄并在新设备重建时重新清零并置 `firstFrame = true`（确保恢复首帧 `prev == curr`） |

**三条最小轨迹推演：**
- **轨迹 A（稳态帧 $N \to N+1$）**：第 $N$ 帧提交后 `pingPong = 0` 存有第 $N$ 帧风场 `.rg`；第 $N+1$ 帧 `Wind/update` 读槽 `0` 的 `.rg` 写入槽 `1` 的 `.ba`，并按 `t_{N+1}` 写入槽 `1` 的 `.rg`；四个消费者同读槽 `1`，`native_packet_visibility` / `opaque_directional_light` / `gi_view_receiver` / `native_surface` 四者对同一顶点计算出的 `world_pos_curr` 与 `clip_pos` 逐位一致；`native_temporal_seed` 按 `p_curr - p_prev` 写出精确运动向量；提交后 `pingPong` 翻为 `1`。
- **轨迹 B（第 $K$ 帧运行中风向突变 90° 且实例 $i$ 动态关闭 `WindAnimated`）**：`Wind/update` 仍将第 $K-1$ 帧旧风向的真实 `.rg` 搬至 `.ba`，新风向写入 `.rg` → 仍在吹动的树叶运动向量精确指向新旧位置差；实例 $i$ 通过 `GpuScene.patch()` 清掉 `WindAnimated` 且把 `bounds_max.w` 写 `0u`、所属 `GpuInstanceGroups` 重算紧凑静姿 AABB、`material_signature` 变化通知 Temporal 软刷新，零越界、零错位。
- **轨迹 C（第 $M$ 帧编码中 Abort，随后发生 Device Lost）**：Abort 时 `observeSubmission` 未触发，`pingPong` 与 `committedTime` 保持第 $M-1$ 帧值，不污染上一帧历史；Device Lost 重建后 `GlobalWindField` 重置为 `firstFrame = true`，重建首帧写入 `curr == prev`，保证无 NaN、无非法句柄、无运动向量尖峰。

### 3.4 切换与退役

- 一次性删除 `lighting_brdf.ts:113-116,154-155` 中的旧简化背光透射分支，直接由 Filament `41f996de8f` 次表面模型承接（`translucencyWeight == 0` 严格退化为原 Standard PBR，零兼容开关、零 A/B bridge）。
- 既有 `translucencyColor` / `translucencyWeight` 材质字段保持向后兼容，新增可选 `subsurfacePower`（默认 `12.0`）、`subsurfaceThickness`（默认 `0.35`）、`windStrength`（默认 `0.0`）、`windFlutter`（默认 `0.0`）；未显式配置风参的既有材质 `WindAnimated = 0`，100% 走非风零税路径。

---

## 4. 成本与能力

### 4.1 Cost Card 总账（M1 共享物理底座）

> **口径说明**：下表显存与绑定数为精确计算值；每帧 GPU 耗时为基于 `ad7efeb3` RTX 2060 SUPER 1080p 实测基线的**工程推算**，正式实测值在 M1 闭合时回填至[性能证据](../performance/vegetation.md)。

| 成本项 | 规模与工作频率 | 常驻工作集 (`active`) | 同时峰值 (`active + candidate + retired`) | 每帧 GPU 成本（1080p，推算） | 非植被场景（`p = 0%`） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`GlobalWindField` 双帧风场** | 1× Compute（`32×32` workgroups = 65,536 texels），每帧 1 次 | `2 × 256×256 × 8 B` = **1.00 MiB** + `64 B` uniform + `8 B` 常零纹 | **1.00 MiB**（无动态扩容，resize 不重建） | `≤ 0.03 ms`（65K texels 写 512 KiB，RTX 2060S 带宽 448 GB/s） | **0 dispatch**（跳过），仅占常零 `1×1`（8 B）或延迟分配 |
| **实例与材质 ABI 扩展** | 静态字段复用 `bounds_max.w`；材质加 2 标量常量（8 B/材质） | **0 B** 额外实例缓冲；`+8 B/材质` | **0 B** 额外实例峰值 | `0 ms` | **0 B / 0 ms** |
| **VisBuffer 光栅风位移** | 仅 `WindAnimated` 路由的顶点着色器（每次顶点 1× `textureSampleLevel` + 15 ALU） | **0 B** | **0 B** | 随可见风动顶点数线性增长：50 万可见顶点约 `+0.08–0.15 ms` | **0 ms**（非风路由 PSO 与字节码完全不变） |
| **方向光 + GI 接收器风同步** | 仅 `(flags & WindAnimated) != 0` 像素执行 3 顶点风采样 | **0 B** | **0 B** | 像素覆盖率 `p = 50%` 约 `+0.10–0.20 ms`（`8×8` tile 均匀广播命中时整 tile 仅算 1 次） | **0 ms**（单 bit 分支跳过，0 纹理读） |
| **`NativeSurface` 风重建 + 双帧运动向量 + Filament SSS/IBL** | 仅 `profile.wind === true` bin 做双帧位移；仅 `translucencyWeight > 0` 像素做 `exp2` 前向透射与背面 IBL | **0 B** | **0 B** | `p = 10%`: `+0.08 ms`；`p = 50%`: `+0.25–0.40 ms`；`p = 90%`: `+0.45–0.65 ms` | **0 ms**（非风 bin 不绑定风纹、不编译风代码） |
| **PSO 变体增量** | `rasterClasses` 与 `NativeSurface` 按 `wind: boolean` 区分 | 每个风动材质族 +1 VS / +1 CS PSO | 与当前 `hashed` 变体同级，不按实例增长 | 首次异步编译一次，稳态 `0 ms` | **+0 PSO** |
| **CPU 与资产成本** | 每帧写 64 B uniform，0 CPU 树循环、0 新资产格式 | 忽略不计（`< 0.01 ms`） | — | — | **0 ms** |

**负载与盈亏分析**：
- 稳态下 M1 新增常驻显存恒定 **1.00 MiB**，与场景实例数、地形面积及视口分辨率完全无关；
- 对 `p = 0%`（无植被）场景，成本严格为 `0`（不 dispatch、不多绑纹理、不增加非风 bin 变体）；
- 即使在 `p = 90%`（满屏近景树冠）下，M1 整帧总增量推算 `0.55–0.80 ms`，核心带宽仍集中在原有 VisBuffer / VSM / GI，而非风场或次表面计算。

### 4.2 逐 Pipeline / Variant / Stage WebGPU 绑定预算表

对照真实协商能力：`engine/src/gpu/PhysicalSamplingProfile.ts:42-49` 核心下限（`maxSampledTexturesPerShaderStage ≥ 16`、`maxSamplersPerShaderStage ≥ 8`、`maxStorageBuffersPerShaderStage ≥ 16`、`maxStorageTexturesPerShaderStage ≥ 2`、`maxBindGroups ≥ 4`）与 `RendererCore.ts:2296-2307`（桌面 `maxSampledTexturesPerShaderStage = min(19, adapter)`）。

| Pipeline / Variant | Stage | Bind Groups | Storage Buffers (需求 / 下限) | Uniforms | Sampled Textures (需求 / 下限 16 · 桌面 19) | Samplers (需求 / 下限 8) | Storage Textures | 绑定位置与说明 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`Wind/update`**（新增） | CS | 1 / 4 | 0 / 16 | 1 | 1 / 16 | 0 / 8 | 1 (`rgba16float` write) | `@group(0) @binding(0..2)`：`uniform`、`prev_wind`、`curr_wind_out` |
| **`view_geometry_cull / selection / packet`** | CS | 1–2 / 4 | 不变（`banks+10 ≤ 14` / 16） | 不变 | 0 / 16 | 0 / 8 | 0 | **+0 绑定**；保守余量 `wind_max_disp` 塞入已有 `ViewCullSettings` / `SelectionSettings` 保留通道 |
| **`native_packet_visibility`（非风）** | VS+FS | 3–4 / 4 | 11 / 16（VS） | 2 | 0（VS）/ 0–1 + 材质（FS） | 0（VS）/ 材质（FS） | 0 | **100% 不变** |
| **`native_packet_visibility`（风动 + `fast` hash）** | VS / FS | 4 / 4 | VS: 11 / 16；FS: 1–2 / 16 | VS: 3；FS: 2 | **VS: 1 / 16**；FS: 1 + 材质 ≤ 16 | **VS: 1 / 8**；FS: 材质 | 0 | 风资源放 `@group(1) @binding(1..3)`（`VERTEX` 可见），与 `@group(1) @binding(0)` `foliage_noise`（`FRAGMENT`）零冲突，**+0 BindGroup** |
| **`OpaqueDirectionalLightPass`（无云 / 含云）** | CS | 2 → **3** / 4 | 8 / 16 | 4 → **5** | 3 → **4** / 16（含云 6 → **7** / 16） | 2 → **3** / 8（含云 3 → **4** / 8） | 1 (`rgba16float`) | 风资源放 `@group(2) @binding(0..2)`，远低于下限 |
| **`GiScreenProbes::place`** | CS | 2 / 4 | 8 / 16 | 3 → **4** | 2 → **3** / 16 | 0 → **1** / 8 | 1 | 风资源放共享 `@group(0) @binding(10..12)`（与 `GI_VIEW_WINNERS_WGSL` 的 `@binding(9)` 零冲突） |
| **`GiScreenProbes::pixelTemporal`** | CS | 3 / 4 | 12 / 16 | 4 → **5** | 9 → **10** / 16 | 0 → **1** / 8 | 4（设备协商） | 同用 `@group(0) @binding(10..12)`，留 6 个采样纹理余量 |
| **`NativeSurface`（非风，finalPixel + GI + AO + SSSR）** | CS | 4 / 4 | 13 / 16（含 VT: 14 / 16） | 6 | 9（providers）+ 材质 ≤ 16/19 | 1 + 材质 ≤ 8 | 4 | **100% 不变** |
| **`NativeSurface`（风动，finalPixel + GI + AO + SSSR）** | CS | 4 / 4 | 13 / 16（含 VT: 14 / 16） | 6 → **7** | **10**（providers）+ 材质 ≤ 16（余 6 槽）/ 19（余 9 槽） | **2** + 材质 ≤ 8 | 4 | 风资源放 `@group(2) @binding(5..7)`，**+0 BindGroup、+0 Storage Buffer** |

**16 采样纹理下限自动协商与最小等价退化**：
- `engine/src/gpu/GpuNativeMaterialScene.ts:806-830` 在规划材质纹理 bank 之前调用 `nativeSurfaceBindingGroups([], profile)` 扣除 provider 纹理数；M1 在该处同步传入 `wind: this.materialProfiles[sourceIndex]!.wind`（以及当前活跃的 `globalIllumination` / `ambientOcclusion` 占用），使风动材质自动按 `16 - 10 = 6`（桌面 `19 - 10 = 9`）可用纹理槽规划物理 bank。
- 若单个风动材质图所需独立采样纹理数仍超过设备剩余纹理槽（例如在 16 下限设备上同时开启 GI + AO + 7 张独立非 VT 纹理），`GpuNativeMaterialScene` 遵循既有硬拒绝语义抛出显式 `RangeError`（列出 provider 槽与材质需求槽），绝不静默截断或偷偷关闭风位移造成跨 pass 脱节。

---

## 5. 整卡（M1）的最小充分证据

本节只规定“什么证据能证明哪条合同”；所有固定配置、具体数值门槛、命令路径与实测结果均统一维护在[工作线 M1 集中验收](../workstreams/vegetation.md#集中验收)，不在此复写。

### 5.1 中途排错证据（不授予退出资格）
- 单跑 `Wind/update` 输出的向量统计与 CPU 解析对照（排查坐标环绕与 ping-pong 翻槽 bug）；
- 单测 `lighting_brdf` 次表面曲线（逆光 vs 正面 vs 深影 `visibility = 0`）与 `bounds_max.w` 打包解码（排查半精度截断）；
- 诊断可视化视图（风位移热图、运动向量差值图、GI 有效探针覆盖图）。

### 5.2 退出证据（全部通过方可闭合 M1）

| 合同条款 | 证明所需的最小充分证据 | 必须具备的对照 / 反例 |
| :--- | :--- | :--- |
| **跨 4 消费者位移一致性（V4）** | 新建真实 GPU oracle `foliage-shading-wind`：在开启强风的场景下同时跑通 `PackedVisibility → OpaqueDirectionalLight → GiScreenProbes → NativeSurface → TemporalSeed`，检验：① 树冠区域 `GiScreenProbes` 有效探针覆盖率与无风帧一致（证明 `gi_view_receiver.ts:84` `0.0001` 深度校验无丢弃）；② 树叶像素 VSM 阴影对齐位移后几何无错位带 | 负对照：关闭风同步时 GI 探针在风动树冠大面积失效、VSM 出现阴影偏移，证实探针能够捕获不同步缺陷 |
| **双帧风场与动态变风运动向量（V3）** | 真实 GPU oracle `foliage-shading-wind`：① 稳态摆动下，风动像素 `temporal_seed` 运动向量与相邻两帧真实屏幕位移解析误差在门槛内；② **突变风向 90° + 突增风速帧**，运动向量仍精确匹配真实位移；③ **首帧开启风场**，`prev == curr` 零尖峰 | 正反对照：对比“仅刚体运动向量（旧路径）”与“双帧风场运动向量（新路径）”的残差 |
| **Filament 次表面物理性与深影零漏光** | 真实 GPU oracle `foliage-shading-wind`：① 逆光薄片（`dot(v, -l) ≈ 1`）辐亮度显著高于正面/侧光且向 `subsurfaceColor` 着色；② 置于完全遮挡阴影盒内（`shadow == 0`）的同一叶片，直光次表面贡献严格为 `0`（无洞穴发光）；③ 间接光 IBL 背面透射在关闭直光时仍提供自然暗部绿透 | 对照 `translucencyWeight == 0` 刚体材质，验证零行为变化 |
| **无顶点色安全钉地与保守剔除** | ① 无顶点色（`(format.mask & 32u) == 0u`）树资产在强风下根部 `y = bounds_min.y` 位移严格为 `0`（不浮空）；② 树冠靠近视口边缘强风吹入/斜视角时，不出现因静姿 AABB / 圆锥剔除 / `micro_cull` 导致的整簇或整三角形闪烁消失 | 实机截图 + 逐像素覆盖计数断言 |
| **完整生命周期（轨迹 B & C）** | Node + 真实 GPU 验证：① 运行中动态 `GpuScene.patch()` 切换 `WindAnimated` 与 `windStrength`，`GpuInstanceGroups` 与帧输出正确更新；② FrameGraph Abort 后 ping-pong 与 `committedTime` 不前进；③ 模拟设备重建后首帧无 NaN / 无速度尖峰 | 单元测试覆盖边界参数（`NaN`/`Inf`/负风速拒绝）与 16 纹理下限校验 |
| **非植被零回归（V5）与真实生产消费** | ① 在既有非植被真实场景（Bistro 1080p）跑生产渲染对照基线 `ad7efeb3`，确认 0 console/GPU 错误、画质不退化、帧耗时在噪声带内不回归；② 既有核心几何/材质/GI/VSM 回归点名测试全绿 | 严格对比 `ad7efeb3` 既有基线 |

---

## 6. M2 详细设计：通道 A 宏观树远景 Octahedral Impostor

> **进入前提**：M1（`60fc3918`）已闭合全部 G1–G7 门；已逐行核读 `Godot-Octahedral-Impostors`（`706e9a55` MIT）、`SmartImposter`（`fe2ac7cc` MIT）与 `WickedEngine`（`0c97cfcd` MIT）三套上游源码，并结合本仓 `view_geometry_cull.ts`（8 storage buffer 硬限）与 `NativeTemporalSeed.ts`（32 B/sample MRT 硬限）完成全链路闭环定案。

### 6.1 架构决策：独立 Forward MRT + 精确 `frag_depth` 合成（关闭待决问题 #1）

| 候选路线 | 做法 | 与本仓契合度与优劣 | 结论 |
| :--- | :--- | :--- | :--- |
| **选定路线 · Visibility-Buffer `drawIndexedIndirect`（Scope `329`）+ 1× Deferred Compute Shade（Scope `331`）** | 紧接 `NativeSurface/native opaque` 之后、`EnvironmentResolvePass` 之前执行：Pass 1（Scope `329`）以 1× `drawIndexedIndirect` 光栅化极轻 `r32uint`（`slot + 1u`，仅 **4 B/sample ≤ 32 B**）+ 精确 reverse-Z `frag_depth`（按 Mip 阶梯采用 1/3 帧 alpha-first 剔除）；Pass 2（Scope `331`）以 1× 全屏 Compute 仅对胜出像素零过绘执行完整 3 帧重心视差 + Filament PBR/SSS + 13-tap VSM + 4-tap IBL + `TemporalSeed`，直接写入 `nativeHdr` / `seed` / `response` / `identity`（**4/4 storage textures，5/8 storage buffers**） | ① 彻底消除 10,000 棵树林 15–25× 过绘（实测总耗时由前向 MRT `3.08 ms` 骤降至 `0.590 ms`）；② 0 修改既有 VG VisBuffer key ABI、0 额外 `RENDER_ATTACHMENT`/scratch 拷贝；③ 自动享有 `EnvironmentResolvePass` 物理大气透视/体积雾与 `NativeTaa` 精确运动向量；④ 非 Impostor 场景（Bistro）0 Pass、0 绑定、0 税（V5） | **采用** |
| **否决路线 · 单遍前向 20 B/sample MRT（Scope `329` + `impostor_stamp_identity`）** | 单遍前向直接写 `HDR`+`seed`+`response`+`frag_depth`，再以 Compute 补写 `identity` | 实机 10,000 棵树 1080p 验证表明 `frag_depth` + `discard` 禁用 Early-Z，导致每像素 15–25× 重叠执行 13-tap VSM 与 IBL（P50 `3.08 ms > 1.2 ms` 门槛），且遮挡后方 VG 需额外 `response.w` 标记位与双 scratch 拷贝；改为 Visibility-Buffer + 1× Deferred Compute 后性能提升 **5.2×** 且结构更简 | 否决 |
| 否决路线 · 写入 VisBuffer 保留位走统一 `NativeSurface` | 在 `PackedVisibility` 光栅广告牌并把八面体 UV/帧索引编码入 VisBuffer | `NativeSurface` 已有 4 Group / 13–14 Storage Buffers，无法再塞入 3 张 2D Array 图集且每像素仍需重新做 3 帧视差与深度写回；收益为负 | 否决 |

### 6.2 端到端数据流（Producer → Product → Consumer）

```mermaid
flowchart LR
  subgraph Bake["1. GPU 半八面体离线/加载期烘焙（OctahedralImpostorBaker）"]
    Proto["任意树原型（Mesh/Geometry + StandardMaterial）"] -->|"N×N 正交半八面体视图"| Baker["GBuffer Bake Pass\n(Albedo+Alpha / ObjNormal+Depth / ORM+SSS)"]
    Baker --> Dilate["Cell 内边沿膨胀 Compute\n(消除透明边缘黑边)"]
    Dilate --> Mip["Cell 内 AlphaCoverage 保覆 Mip Compute\n(防止远景变稀消失)"]
    Mip --> Atlas["OctahedralImpostorAtlas\n3× texture_2d_array (rgba8unorm) + Metadata UBO/SSBO"]
  end
  subgraph Cull["2. GPU 双轨无分支分流（cull_instances 复用 8 Storage Buffers）"]
    IG["GpuInstanceGroups\n(64-slot 粗剔除)"] --> CI["cull_instances\n主视图 HasImpostor 按投影像素高 + 1-bit 滞回分流"]
    CI -->|"高 > T·(1+h) → 近景 VG"| VG["visible_slots → VG Traversal / VisBuffer"]
    CI -->|"高 < T·(1-h) → 远景 Impostor"| ImpList["impostor_visible_slots (复用 binding 8)\n0 VG 遍历 / 0 frameInstances 快照"]
    ImpList --> Prep["prepare_impostor_indirect\n写 drawIndexedIndirect(6, N) + 刷新 prev_bitmap"]
  end
  subgraph Shade["3. Visibility-Buffer 光栅（Scope 329）+ 1× 延迟 Compute 着色（Scope 331）"]
    Prep --> Draw["1× drawIndexedIndirect (Scope 329)\n仅写 r32uint (4 B/px) + reverse-Z frag_depth"]
    Atlas --> Draw
    Draw -->|"r32uint (slot+1) + Depth"| ShadeCS["Foliage/impostor deferred shade (Scope 331)\n1× 零过绘 Compute：3 帧视差 + Filament PBR/SSS + VSM + IBL\n直写 HDR / Seed / Response / Identity=0xfffffffeu"]
    ShadeCS --> Env["EnvironmentResolvePass\n(大气透视 + 雾 + 透明) → NativeTaa/FSR3"]
  end
```

### 6.3 关键算法与数学合同

1. **半八面体映射（忠实移植 `Godot-Octahedral-Impostors 706e9a55` `octahedral_utils.gd` + `ImpostorShader.shader`）**：
   - CPU 烘焙与 WGSL 运行时共享同一对互逆公式（`octahedral_impostor_math.ts` 单源真值）：
     - `octa_hemi_encode(dir)`：`d = normalize(vec3f(dir.x, max(dir.y, 1e-4), dir.z))`, `o = d / (|d.x| + |d.y| + |d.z|)`, `grid01 = vec2f(o.x + o.z, o.z - o.x) * 0.5 + 0.5`；
     - `octa_hemi_decode(grid01)`：`p = vec3f(u - v, 0, -1 + u + v)`, `p.y = 1 - |p.x| - |p.z|`, `normalize(p)`。
   - **3 帧重心视差混合**：
     - 对 `grid = clamp(grid01, 0, 1) * (N - 1)` 取 `base = min(floor(grid), N - 2)` 与 `fr = grid - base`；
     - 按对角线 `fr.x > fr.y`（与 `Godot` `quadBlendWeights` 同构）划分三角形得到 3 个相邻格 `(f0, f1, f2)` 及其严格归一化重心权重 `(w0, w1, w2)`（`w0 + w1 + w2 == 1`）；
     - 每个格做 `SmartImposter fe2ac7cc` 式半纹素边界 clamp `atlasUV(cell, clamp(uv, pad, 1 - pad))` 与深度图视差偏移（1 次深度采样校正 UV 偏移并沿视线方向偏移世界位置写出精确 reverse-Z `frag_depth`）；
     - 对 3 帧的 Albedo/Alpha、ObjectNormal（经实例旋转矩阵转世界法线并重归一化）、线性深度、ORM/SSS 按权重混合（若某帧 `alpha < 0.02` 则用有效覆盖权重归一化防透明背景污染法线/深度）。
2. **`cull_instances` 零额外 Storage Buffer 双轨分流（严守 `maxStorageBuffersPerShaderStage = 8`）**：
   - 核查现役 `view_geometry_cull.ts:198-206`：`cull_instances` 已有恰好 8 个 Storage Buffer（bindings `2,3,4,5,6,7,8,9`）。
   - 主视图（`patch_mode == 0` 且 `view.orthographic.w == 0.0`）原本完全未消费 binding 6（`main_visible_bitmap`）与 binding 8（`patch_slots`）。M2 在主视图复用于：
     - `cull.wind.y` = `impostor_proj_scale = viewportHeight * proj[1][1] * 0.5`；
     - `cull.wind.z` = `impostor_threshold_px`（`0` 时完全关闭，Bistro 等非 Impostor 场景走 0 开销原路）；
     - `cull.wind.w` = `impostor_hysteresis`（默认 `0.15`，对应迟滞带 `[0.85·T, 1.15·T]`）；
     - binding 6 读上一帧 1-bit `impostor_prev_bitmap`（有状态迟滞防镜头抖动来回跳变）；
     - binding 8 写本帧 `impostor_visible_slots`（直接复用已有双通道 64-lane workgroup prefix sum `instance_prefix: array<vec2u, 64>`！）；
   - 落入 Impostor 轨的远树 `keep = 0u`（**完全跳过 VG `visible_slots`、`indirect_snapshot`、`emit_visible_seeds`、簇遍历与 VisBuffer 光栅**）。
3. **原型表映射（不扩容 176 B `EEngineInstanceRecord`）**：
   - 借鉴 `WickedEngine impostor_prepareCS.hlsl:34`：由 `OctahedralImpostorAtlas` 维护每原型记录表（`OctahedralImpostorEntry`，64 B/原型，最大支持 256 个树种层）与 `geometryToImpostorLayer: i32[]`（4 B/资产，默认 `-1`）；
   - 资产挂载 Impostor 后，`ScenePublication` / `GpuScene` 自动置位 `GPU_INSTANCE_FLAGS.HasImpostor = 1 << 15`。

### 6.4 M2 Cost Card 与 WebGPU 绑定预算

| 成本项 | 规格与预算 | 显存 (`active`) | 1080p GPU 耗时（10,000 棵远树推算） | 非 Impostor 场景（`p = 0%`） |
| :--- | :--- | :--- | :--- | :--- |
| **`OctahedralImpostorAtlas`** | 默认 `12×12` 网格 × `128×128`/格 = `1536×1536`（或 `8×8×128 = 1024×1024`），3× `texture_2d_array<rgba8unorm>` 含完整 mip 链 | 每原型 `1024²` 约 **16 MiB**（含 mip），`1536²` 约 **36 MiB**；8 树种 `1024²` = **128 MiB** | 一次性加载期 GPU 烘焙（`~15–35 ms`/树种）；稳态 `0 ms` | **0 B / 0 ms**（惰性创建） |
| **`cull_instances` 双轨分流** | 复用既有 8 Storage Buffer + 双通道 prefix sum | `+16 KiB`（`impostor_prev_bitmap`）+ `4 B/可见远树` | `≤ 0.04 ms`（10k 树 ≈ 156 groups） | **0 B / 0 ms**（`wind.z == 0` 短路） |
| **`prepare_impostor_indirect`（Scope `330`）** | 1× Compute（写 `20 B` indirect args + 刷 `prev_bitmap`） | `20 B` | 实测 P50 **`0.000 ms`** / P95 **`0.066 ms`** | **0 dispatch** |
| **`OctahedralImpostorPass` Vis + 1× Deferred Shade（Scope `329` + `331`）** | 1× `drawIndexedIndirect(6, N)` 写 `r32uint`（4 B/px）+ 1× Compute 零过绘直写 `HDR/seed/response/identity` | 1× 瞬态 `r32uint`（FrameGraph 池复用） | 10,000 棵树 1080p 实测混合 P50 **`0.590 ms`**（329 `0.262 ms` + 331 `0.328 ms` ≤ `0.8 ms` 目标） | **0 pass / 0 ms**（无 Impostor 实例时不编排入图） |

**WebGPU 绑定上限逐 Pass 核对**：
- `cull_instances`：1 Bind Group，**8 / 8** Storage Buffers（+0，通过 `view-geometry-storage-limit`），2 Uniforms；
- `OctahedralImpostorPass` Vis Raster（Scope `329`）：2 Bind Groups（`≤ 4`），VS 4 Storage Buffers（`≤ 8`），FS 2 Sampled Textures + 1 Sampler，MRT **4 B/sample**（`r32uint ≤ 32 B`）；
- `OctahedralImpostorPass` Deferred Shade（Scope `331`）：3 Bind Groups（`≤ 4`），**5 Storage Buffers**（`≤ 8`），**4 Storage Textures**（`out_hdr`/`out_seed`/`out_response`/`out_identity` `≤ 4`），**9 Sampled Textures**（`≤ 16`）。

### 6.5 生命周期矩阵（M2）

| 事件 | 契约行为 |
| :--- | :--- |
| **Bake / 注册原型** | GPU 同步编码（Bake → Dilate → AlphaCoverage Mip → CopyToLayer），烘焙临时靶立即销毁并退还 `ResourceAccounting`，图集层立即可消费 |
| **动态新增 / 删除树实例** | `GpuScene.patch()` 自动维护 `HasImpostor` 位与 `GpuInstanceGroups`；下一帧 `cull_instances` 自动分流 |
| **Viewport Resize** | 仅重新绑定 FrameGraph 瞬态 `nativeHdr`/`depth`/`seed`/`response` 视图，Impostor 图集与 PSO **不重建** |
| **FrameGraph Abort** | `impostor_prev_bitmap` 仅在提交成功后更新；Abort 不污染滞回状态 |
| **DeviceLost / Destroy** | `OctahedralImpostorAtlas.destroy()` 与 `OctahedralImpostorPass.destroy()` 释放全部纹理/缓冲/计账句柄；0 泄漏 |

---

## 7. M3 详细设计：通道 B 程序化 GPU 地被散射 + Bend SSS 屏幕接触阴影

### 7.1 模块职责与边界（守住 V1–V6）

M3 完整落地「通道 B 程序化地被」与「Bend Studio 波前屏幕空间接触阴影」端到端闭环，彻底解决「大规模森林地被草/苔藓/矮蕨草海与细碎接触阴影」问题，且**严格遵守 V1（通道 B 独立 24 B/实例有界缓冲，严禁进 `GpuScene` / VG）与 V5（无地被且未显式开启接触阴影的场景 0 B / 0 ms 零税）**：

1. **通用地形表面查询契约 `GroundCoverSurface`**（关闭开放问题 #1）：
   - 完全场景无关的通用地表描述：`originX/Z`、`sizeX/Z`、`minHeight/maxHeight`、可选 `heightMap`（`r32float` 或 `Float32Array` 高度场）、可选 `densityMap`（`rgba8unorm`，4 通道支持 4 个地被层共用一张密度/排除掩码图）、可选 `albedoMap`（`rgba8unorm`，供根部与地形融色）及 `flatGroundColor`；
   - 提供 `GroundCoverSurface.flat(...)` 与 `GroundCoverSurface.fromHeightfield(...)` 两种零依赖通用构造（未提供贴图时自动绑定 1×1 中性默认纹理，Shader 零分支）；
   - GPU 计算地面高度（双线性采样）与中心差分地形法线，同时支持任意倾斜/起伏地形、道路/水体排除掩码及陡坡自动剔除（`groundNormal.y < minSlopeCos`）。
2. **相机滑窗 GPU 地被散射 `GroundCoverScatterPass`（Scope `332`）**：
   - 借鉴 `WickedEngine hairparticle_simulateCS.hlsl`（`0c97cfcd` L118–144 workgroup 原子压缩间接参数）、`Quick_Grass`（`6b561642` L55–95 确定性世界格哈希与远距衰减）及 Ghost of Tsushima GDC 2021 / `bevy_feronia`（`f3ab133f`）Voronoi 丛聚：
   - 散射网格按 `floor(cameraPos.xz / cellSize)` 对齐世界晶格，**所有随机抖动、朝向、高度、弯曲、Voronoi 丛聚与稀释阈值完全由世界整数格坐标 `(cellX, cellZ, layerIdx, subIdx)` 派生**，相机平移/旋转 **0 游泳（zero swimming）**；
   - **固定显存有界缓冲（V1）**：单实例紧凑 **24 B**（`pos: vec3f` 12 B + `pack2x16float(height, width)` 4 B + `pack4x8unorm(yaw, lean, clumpTint, seed)` 4 B + `octGroundNormal16 | fade8 | layer4 | flags4` 4 B），默认上限 `262,144` 实例（`6.0 MiB`），最大 `524,286`（`12.0 MiB`），严禁写入 `GpuScene`；
   - **双 LOD 单缓冲原子压缩**：高模区 `[0 .. highCap)`（5 段锥形贝塞尔叶片，9 三角形/叶，`< lodDistance`）与低模区 `[highCap .. maxInstances)`（2 段弯曲叶片，3 三角形/叶，`>= lodDistance`），一次 Compute 产出两组 `drawIndexedIndirect` 参数（40 B），含视锥 6 平面剔除、距离剔除、坡度/密度剔除与 **远距稀释增宽**（保持覆盖率同时消除亚像素闪烁）。
3. **硬件 Early-Z 几何 Visibility 光栅（Scope `333`）+ 1× 零过绘延迟 Compute 着色（Scope `335`）**：
   - 沿用 M2 实测验证 5.2× 提速的 **Visibility-Buffer + 1× Deferred Shade** 范式：
   - **Scope `333`（`GroundCoverVisibility`）**：复制 `vgDepth -> groundCoverDepth`（`copyTextureToTexture`，约 `0.04 ms`，**完全不污染 `result.frame.depth`** 供 `XeGTAO`/`GI`/`finalHzb` 读），以硬件 Early-Z（`depthCompare: "greater-equal"`、无 `discard`、无 `frag_depth`）2 次 `drawIndexedIndirect` 绘制全场景高/低 LOD 贝塞尔叶片（含 `Quick_Grass` 弧长保长弯曲、掠射视角加厚 `viewSpaceThicken`、M1 `GlobalWindField` 当前帧位移），写入 `groundCoverVis`（`r32uint` 4 B/px：`instanceIdx:19 | heightT:7 | widthU:5 | frontFace:1`，空值 `0xffffffffu`）与 `groundCoverDepth`；
   - **Scope `335`（`GroundCoverDeferredShade`）**：仅对 `groundCoverVis != 0xffffffffu` 像素做 **1× 零过绘**完整物理着色——按精确 `(instance, t, u, front)` 重建当前帧与上一帧风动贝塞尔位置（精确双帧 `TemporalSeed` 运动向量）、`bevy_feronia` 跨叶曲面法线（`CURVE_NORMALS`）+ Tsushima 根部地形法线/颜色融合与根部 AO、**Filament 直光 + IBL 次表面散射**、**13-tap VSM × Bend SSS 接触阴影**、Takram 太阳与大气透视，直写 `HDR` / `seed` / `response` / `identity = vec4u(0xfffffffdu, instanceIdx, ...)`（4/4 Storage Textures）。
4. **Bend Studio 波前屏幕空间接触阴影 `BendScreenSpaceShadowsPass`（Scope `334`）**：
   - 逐行忠实移植 Sony Interactive Entertainment / Bend Studio `bend_sss_cpu.h`（`BuildDispatchList` 4 象限 1–8 组动态偏移动态派发）与 `bend_sss_gpu.h`（`ComputeWavefrontExtents` + `WriteScreenSpaceShadow`，`WAVE_SIZE = 64`、`SAMPLE_COUNT = 60`、`HARD_SHADOW_SAMPLES = 4`、`FADE_OUT_SAMPLES = 8`、`READ_COUNT = 2` 512 B LDS，原生 reverse-Z `Near=1, Far=0, z_sign=-1`）；
   - **WebGPU 忠实适配**：WebGPU 无 `Clamp-To-Border` 采样器，改为 `textureLoad` + 显式整数边界检查返回 `FarDepthValue (0.0)`；`UseEarlyOut` 用 `atomicOr` + `workgroupUniformLoad` 严守 WGSL 一致控制流；输出格式在创建前协商能力——支持 `texture-formats-tier1` 时用 `r8unorm`（1080p 仅 `2.07 MiB`），否则退化 `r32float`；
   - **统一消费（草↔草 + 草→地 + 宏树→地/草）**：输入深度为 `groundCoverDepth`（若激活通道 B，含 **VG 宏观世界 + 全部程序化草叶**）或 `vgDepth`（单独开启接触阴影的宏观场景）；产物 `bendSssMask` 同时被 `OpaqueDirectionalLightPass`（Scope `299`，仅在 `bendSss = true` 特化变体中增绑 1 张采样纹理并执行 `shadow = min(shadow, bendSss)`，未开启时 **0 绑定 0 指令 V5 零税**）与 `GroundCoverDeferredShade`（Scope `335`）共同消费。

### 7.2 M3 FrameGraph 数据流

```mermaid
flowchart LR
  Vis["PackedVisibility\n写 visibilityKey + vgDepth"] -->|"vgDepth 只读"| Keep["VSM Mark / XeGTAO / GI / finalHzb\n零草叶污染"]
  Vis -->|"copyTextureToTexture (~0.04ms)"| GCVis["Scope 333 GroundCoverVisibility\nEarly-Z 2×drawIndexedIndirect\n写 groundCoverVis(r32uint) + groundCoverDepth"]
  Wind["Scope 328 GlobalWindField"] --> GCVis
  Scatter["Scope 332 GroundCoverScatter\n世界晶格滑窗 + Voronoi 丛聚\n写 24B/inst 有界缓冲 + 40B indirect"] --> GCVis
  GCVis -->|"VG + 草统一深度"| Bend["Scope 334 BendScreenSpaceShadows\n1–8 动态偏移波前 Compute\n写 bendSssMask (r8unorm/r32float)"]
  Bend -->|"bendSss=true 特化"| Dir["Scope 299 OpaqueDirectionalLight\nshadow = min(VSM, BendSSS)"]
  Dir --> NS["NativeSurface\n写 HDR / seed / response / identity"]
  NS --> GCShade["Scope 335 GroundCoverDeferredShade\n1× 零过绘 PBR + Filament SSS + VSM×BendSSS\n写 HDR / seed / response / identity=0xfffffffdu"]
  Bend --> GCShade
  Wind --> GCShade
  GCShade -->|"sceneDepth = groundCoverDepth"| Imp["Scope 330/329/331 OctahedralImpostorPass"]
  Imp --> Post["Temporal / SSSR / EnvironmentResolve / TAA"]
```

### 7.3 M3 Cost Card 与 WebGPU 绑定预算

| 成本项 | 规格与预算 | 显存 (`active`) | 1080p GPU 耗时目标（RTX 2060 SUPER） | 非地被/非接触阴影场景（`p = 0%`） |
| :--- | :--- | :--- | :--- | :--- |
| **通道 B 有界实例缓冲（V1）** | `24 B × maxInstances`（默认 `262,144`）+ `40 B` indirect + `16×128 B` 层参数 | **`6.0 MiB`**（512k 上限 `12.0 MiB`） | — | **0 B**（惰性分配） |
| **`GroundCoverScatter`（Scope `332`）** | 相机滑窗 Compute（e.g. `R = 45 m`、`cellSize = 0.20 m` ≈ `200k` 候选单元） | `0 B` 瞬态 | `≤ 0.35 ms` | **0 dispatch / 0 ms** |
| **`GroundCoverVisibility`（Scope `333`）** | `copyTextureToTexture` + 2× `drawIndexedIndirect`（高模 5 段 / 低模 2 段，硬件 Early-Z） | `groundCoverVis` `r32uint`（8 MiB）+ `groundCoverDepth`（8 MiB），FrameGraph 池复用 | `≤ 0.55 ms`（200k–300k 叶片） | **0 pass / 0 ms** |
| **`BendScreenSpaceShadows`（Scope `334`）** | `64`-lane 波前 Compute，60 步 + 512 B LDS，1–8 动态偏移派发 | `bendSssMask` `r8unorm`（**`2.07 MiB`**，无 tier1 时 `r32float`） | **`≤ 0.35 ms`**（目标 `≤ 0.25 ms`） | **0 pass / 0 ms**（`enabled="auto"` 默认关） |
| **`GroundCoverDeferredShade`（Scope `335`）** | 1× 全屏零过绘 Compute（Filament PBR/SSS + VSM×BendSSS + 双帧运动向量） | `0 B` 瞬态 | `≤ 0.45 ms` | **0 pass / 0 ms** |
| **通道 B 合计（332+333+335）** | 200k–300k 程序化弯曲草叶 + 物理光照/风/次表面/TAA | `6 MiB` 常驻 + FrameGraph 瞬态复用 | **`≤ 1.4 ms`**（目标 `≤ 1.0 ms`） | **0 B / 0 ms（V5 零税）** |

**WebGPU 绑定上限逐 Pass 核对**：
- `GroundCoverScatter`（Scope `332`）：2 Bind Groups（`≤ 4`），**3 Storage Buffers**（`layers` read、`instances` rw、`indirect` rw `≤ 8`），3 Sampled Textures + 1 Sampler；
- `GroundCoverVisibility`（Scope `333`）：2 Bind Groups（`≤ 4`），VS **2 Storage Buffers**（`instances`, `layers` `≤ 8`），1 Sampled Texture（`wind_field`），MRT **4 B/sample**（`r32uint ≤ 32 B`）；
- `BendScreenSpaceShadows`（Scope `334`）：1 Bind Group（`≤ 4`），**0 Storage Buffers**，1 Uniform（动态偏移），1 Sampled Depth Texture，**1 Storage Texture**（`r8unorm`/`r32float` `≤ 4`）；
- `OpaqueDirectionalLight`（Scope `299`, `bendSss = true`）：保持 **8 / 8** Storage Buffers（+0），Group 1 仅增 1 张 Sampled Texture（binding 23）；`bendSss = false` 与 M1/M2 完全同字节码；
- `GroundCoverDeferredShade`（Scope `335`）：3 Bind Groups（`≤ 4`），**5 Storage Buffers**（`≤ 8`），**4 Storage Textures**（`HDR`/`seed`/`response`/`identity` `≤ 4`），**11 Sampled Textures**（`≤ 16`）。

---

## 8. M4 详细设计：VSM 静动分离缓存 + WPO Disable Distance

> **进入前提**：M1（`60fc3918`）、M2（`e73bdb65`）、M3（`0ec14767`）已全部闭合；已逐行核读 `Sunset-Flock/Timberdoodle`（`4ab9446c07ccaa97a03e6f719275fe98d362be25`, `Apache-2.0`：`invalidate_pages.hlsl`、`allocate_pages.hlsl`、`cull_and_draw_directional_pages.hlsl`、`vsm_shared.inl`、`vsm.hpp`）与本仓完整 VSM 管线（`VsmDepthBoundsPass`、`vsm_depth_bounds`、`vsm_caster_invalidation`、`vsm_allocate_pages`、`ShadowDirtyDomain`、`ShadowMeshletBounds`、`VsmAtlasRasterPass`、`VsmGeometryRaster`、`vsm_geometry`、`vsm_prepared_raster`）。

### 8.1 架构决策：WPO Disable Distance + 惰性双层静动页缓存（关闭待决问题 #1）

| 候选路线 | 做法 | 与本仓契合度与优劣 | 结论 |
| :--- | :--- | :--- | :--- |
| **选定路线 · WPO Disable Distance（`D_wpo = 35 m`）+ 惰性双层静动 VSM 页缓存（`separateStaticDynamicCache = true` 默认，支持显式开关对照）** | ① **距离截断**：仅对 `WindAnimated && windActive && dist(pivot, wpoOrigin) < D_wpo` 的近景树在 VSM 中求值 M1 `foliage_wind_displace * wpoWeight`（平滑淡出 `[0.8·D_wpo, D_wpo]` + CPU `1 m` 死区滞回防边界抖动）；中远景树 `≥ D_wpo` 严格保持静姿且**零失效、零重绘**。② **真静动分离双层页**：`VsmResources` 仅在存在活跃动态 WPO 投射体时惰性分配 `staticAtlasDepth`（同尺寸 `depth32float`，非风场景 `0 B` 零税）；页表空闲位采用反向编码 `bit 5 (32u) = DYNAMIC_ONLY`、`bit 6 (64u) = STATIC_CACHED`（新页与非分离模式保持逐比特兼容 `flags == 11u/9u`）；`ShadowDirtyDomain`（`22.5 KiB`）同步构建双金字塔（Pyramid 0 全脏页给动态树、Pyramid 1 仅 `(flags & 32u) == 0u` 静态脏页给静态几何）；分离模式动态脏页预算提升至 `256`（静态层 0 开销）并由 `vsm_sampling_publication` 对预算外 `DYNAMIC_ONLY \| STATIC_CACHED` 页保留上一帧精页以防粗 Mip 块状跳变；稳态吹风帧仅重绘近景风动树进 `atlasDepth`，**静态地形/建筑/远树在 `cull_groups`/`cull_instances` 100% 剔除（0 静态三角形）**，并以单次 `drawIndirect` `textureLoad → frag_depth` 将静态深度恢复进 `atlasDepth` 后同 Pass 叠加动态风动树（`depthCompare: "greater"`） | ① 彻底解决两大 AAA VSM 痛点：远林永不爆页（0 dirty pages）+ 近林同页静态高模地形/建筑零重复光栅；② 100% GPU-Driven、零 CPU readback、零改动 `vsm_sampling.ts` 与下游阴影消费者；③ 多 Chunk / 多 Batch 采用首遍 `always` + 续遍 `greater` 的结合律深度合并，结果严格无序无关；④ 非风/无植被场景（Bistro）0 分配、0 Pass、0 绑定、+0.000 ms（V5） | **采用** |
| **降级对照 · 仅 WPO Disable Distance + 单层局部失效（`separateStaticDynamicCache = false`）** | 保留 `D_wpo` 距离截断与近景风动投影，但近景脏页清 `0` 后同时重绘该页内的静态与动态投射体 | 节省 `staticAtlasDepth` 显存，但近景树与复杂静态地形/建筑共页时每帧重复光栅静态几何；保留为 `VsmSettings.separateStaticDynamicCache = false` 可配项用于 4 GB 低内存档及 1080p 三方实测 A/B 对照 | 保留作可配档位 |
| 否决路线 · 全林无截断 VSM 风位移 | 所有 `WindAnimated` 树每帧失效并应用风位移 | 数百至数千远树每帧击爆 `dirtyPageBudget = 64`，全帧 VSM 飙升至数毫秒且远景阴影滞后拖尾 | 否决 |

### 8.2 端到端数据流与两比特页状态机

```mermaid
flowchart LR
  Wind["Scope 328 GlobalWindField"] --> DB["VsmDepthBoundsPass\n近景<D_wpo发Dynamic Damage\n静物/跨界/开关风发Static Damage"]
  DB --> Inv["vsm_caster_invalidation\nStatic Damage → DIRTY(清DYNAMIC_ONLY/STATIC_CACHED)\nDynamic-Only且已缓存 → DIRTY|DYNAMIC_ONLY|STATIC_CACHED"]
  Inv --> Alloc["VsmAllocatePagesPass\n新分配页flags=11(DYNAMIC_ONLY=0)\n分离模式动态预算256，VsmPageWork.flags原样透传"]
  Alloc --> Dom["ShadowDirtyDomain (22.5 KiB)\nPyramid 0: 全脏页 (动态树)\nPyramid 1: 仅(flags&32)==0 静态脏页"]
  Dom --> SG["ShadowGeometryWork\n静态群/实例查Pyramid 1 (稳态吹风0输出)\n近景风动树查Pyramid 0 + wind_pad"]
  SG --> Raster["VsmGeometryRaster\n静态Bin(0..B-1, 0风) → staticAtlasDepth (Scope 336)\n动态Bin(B..2B-1, M1风) → atlasDepth (Scope 199)"]
  Raster -->|"Restore Static (always/greater) + Dynamic (greater)"| Atlas["atlasDepth (下游采样零改动)"]
  Atlas --> Commit["vsm_page_commit\n清DIRTY|IN_FLIGHT|DYNAMIC_ONLY\n静动分离态置STATIC_CACHED(64u)"]
```

**物理页两比特状态机（零扩容 `VsmPageEntry` / `VsmMetaEntry` / `VsmPageWork`）**：
- 沿用既有低 5 位：`bit 0 = ALLOCATED (1u)`、`bit 1 = DIRTY (2u)`、`bit 2 = IN_FLIGHT (4u)`、`bit 3 = GENERATION_VALID (8u)`、`bit 4 = COARSE (16u)`；
- 新增高 2 位（反向编码，保旧场景 `11u`/`9u` 逐比特兼容）：`bit 5 = DYNAMIC_ONLY (32u)`（`0` = 静态脏页需重绘 `staticAtlasDepth`，`1` = 仅动态脏页且 `staticAtlasDepth` 有效）、`bit 6 = STATIC_CACHED (64u)`；
- **状态迁移不变量**：
  1. 新分配页（`vsm_allocate_pages::allocate` 零改动）：`flags = 11u | coarse`（`DYNAMIC_ONLY = 0, STATIC_CACHED = 0`，天然按静态脏页首绘）；
  2. 静态损伤（静态投射体变动、**风动树跨越 `D_wpo` 进出边界**、风开关切换、`all_dirty`、`debt` 唤醒）：置 `DIRTY`，清除 `DYNAMIC_ONLY | STATIC_CACHED`；
  3. 仅动态损伤（近景风动树 `< D_wpo` 稳态随风摆动）：若 `STATIC_CACHED == 1` 且未处于静态脏态则置 `DIRTY | DYNAMIC_ONLY`（保留 `STATIC_CACHED`）；若 `STATIC_CACHED == 0`（如无风切有风首帧）则清 `DYNAMIC_ONLY` 自动补采一次静态层；
  4. 发布与提交：`vsm_sampling_publication` 对超出单帧预算的 `DYNAMIC_ONLY | STATIC_CACHED` 页保留上一帧精页（避免粗 Mip 块状跳变），静态脏页仍严守 `VSM_QUERY_DIRTY`；`vsm_page_commit` 清 `DIRTY | IN_FLIGHT | DYNAMIC_ONLY`，仅在静动分离模式活跃（`atlas_axis` bit 16）时置 `STATIC_CACHED (64u)`。

### 8.3 关键数学与确定性合同（单源真值 `vsm_foliage_wpo.ts`）

1. **跨全管线完全一致的 WPO 权重核**：
   - CPU 与全部 6 处 WGSL 消费者（`vsm_depth_bounds`、`vsm_spatial_coverage`、`shadow_tile_domain` / `view_geometry_cull` / `view_geometry_selection`、`shadow_meshlet_bounds`、`vsm_geometry`、`vsm_prepared_raster`）共享同一无分支纯函数：
     - 若 `(flags & WindAnimated) == 0u` 或 `wpoDisableDistance <= 0` 或 `windMaxDisp <= 0`，返回 `0.0`；
     - 取实例世界枢轴 `pivot = transform[3].xyz`，距离 `d = length(pivot - wpoOrigin)`；
     - `d >= wpoDisableDistance` 严格返回 `0.0`；
     - 否则 `fadeStart = wpoDisableDistance * (1.0 - fadeRatio)`（`fadeRatio = 0.2`，即默认 `[28 m, 35 m]` 平滑过渡），返回 `1.0 - smoothstep(fadeStart, wpoDisableDistance, d)`。
2. **`wpoOrigin` 事务性死区滞回（防相机微抖反复跨界）**：
   - 仅当 `distance(cameraPos, committedWpoOrigin) >= 1.0 m` 或 `fullInvalidate` / 首帧时更新 `wpoOrigin`，且仅在 `command.observeSubmission.submitted` 回写（Abort 完整回滚，Trajectory C）。
3. **多 Chunk / 多 Batch 结合律深度合并**：
   - `firstBatch && chunk == 0`：静态 Pass 仅清 `STATIC_DIRTY` 页并光栅静态 Bin 进 `staticAtlasDepth`；合成 Pass 以 `depthCompare: "always"` 执行 `restore_static_page`（`textureLoad(staticAtlasDepth) → frag_depth` 覆盖全脏页）后紧接动态 WPO Bin（`depthCompare: "greater"`）；
   - 后续 `chunk > 0` 或 `!firstBatch`：静态 Pass 继续以 `greater` 写入 `staticAtlasDepth`，合成 Pass 以 `restore_static_page_greater`（`depthCompare: "greater"`）合并更近静态深度而不破坏先前 chunk 的动态树深度，再绘制本 chunk 动态 Bin。因 reverse-Z `max(a, b)` 满足结合律与交换律，结果与分块顺序严格无关。

### 8.4 M4 Cost Card 与 WebGPU 绑定预算

| 成本项 | 规格与预算 | 显存 (`active`) | 1080p GPU 耗时目标（500–2,000 棵风动树林） | 非风/无植被场景（Bistro `p = 0%`） |
| :--- | :--- | :--- | :--- | :--- |
| **`staticAtlasDepth`（惰性）** | 同 `atlasDepth` 尺寸 `depth32float`（4096² = `64 MiB`，2048² = `16 MiB`），仅活跃动态 WPO 时创建 | `64 MiB`（`high`）/ `16 MiB`（`bounded`） | — | **0 B**（永不分配） |
| **`ShadowDirtyDomain` 双金字塔** | Pyramid 0（全脏）+ Pyramid 1（仅静态脏）+ 16 B WPO 头 | **`22.5 KiB`**（`+11.25 KiB`） | `≤ 0.02 ms` | 同现役（0 额外开销） |
| **`VsmDepthBoundsPass`（WPO 损伤分类）** | `CasterSnapshot +16 B/inst`；仅近景 `< D_wpo` 发动态损伤，远景 `≥ D_wpo` 0 损伤 | `+16 B/inst`（10k 实例仅 `160 KiB`） | `≤ 0.08 ms`（稳态无全林爆页） | **0 dispatch**（`rebuildDepth = false` 跳过） |
| **静态光栅（Scope `336`）+ 静态恢复 + 动态光栅（Scope `199`）** | 稳态吹风帧 `static_dirty == 0` → 静态剔除/光栅 `0` 三角形；`restore_static_page` 仅搬运近景脏页 72×72 纹素 + 动态 Bin 仅画 `< D_wpo` 近树 | `0 B` 瞬态 | 相对全林无截断方案：脏页数下降 **≥ 70%**，稳态静态三角形 **`0`**，VSM 总耗时下降 **≥ 50%** | **0 Pass / 0 绑定 / +0.000 ms（V5）** |

**WebGPU 绑定上限逐 Pass 核对**：
- `vsm_geometry::prepare_source`：保持 14/15 Storage Buffers（+0），WPO 参数复用 480 B `VsmGeometryConstants` 闲置尾部；
- `vsm_geometry::emit_triangles`：Group 0 保持 13/15 Storage Buffers（+0），风场 3 绑定放原空 Group 1 bindings `2, 3, 4`（仅动态模式使用，0 新增 Bind Group）；
- `vsm_prepared_raster`：静态 Bin `windEnabled = false`（与改前字节码完全一致，V5 零税）；动态 Bin `windEnabled = true` 在 Group 0 bindings `13, 14, 15` 增绑风场（VS `1/16` 纹理、FS `≤ 16` 纹理、Storage Buffers `+0`、Bind Groups 保持 `3/4`）；
- `restore_static_page`：1 Bind Group（1 Uniform + 1 Storage + 1 `texture_depth_2d`），0 Storage Texture。

### 8.5 生命周期矩阵（M4）

| 事件 | 契约行为 |
| :--- | :--- |
| **无风 → 开风** | `VsmResources.ensureStaticAtlas()` 惰性分配 `staticAtlasDepth`；所有既有页因 `STATIC_CACHED == 0` 在首次受近树触碰时自动升格 `STATIC_DIRTY` 补采一次静态深度，第 2 帧起稳态零静态重绘 |
| **开风 → 停风（`speed = 0`）** | `CLEAR_TO_REST` 帧检测到 `prev_is_wpo (1) != curr_is_wpo (0)`，发 1 次 `STATIC` 损伤把刚体静姿烤回 `atlasDepth`；下一帧起 `rebuildDepth = false`、0 脏页、0 ms VSM 光栅 |
| **相机漫游跨 `D_wpo`** | 进出 `D_wpo` 的树自动触发单次 `STATIC` 损伤（移出/拷回 `staticAtlasDepth`）防重影；`[0.8·D_wpo, D_wpo]` 权重平滑至 0 防跳变；`1 m` 死区滞回防边界抖动 |
| **运行中改 `wpoDisableDistance` / `separateStaticDynamicCache`** | 经 `VsmSettings` 校验后下帧生效；`VsmGeneration` 触发一次局部重建，无全帧闪烁或泄漏 |
| **FrameGraph Abort / DeviceLost** | `VsmGeneration` 与 `wpoOrigin` 仅在 `submitted` 提交推进；Abort 回滚零污染；`VsmResources.destroy()` 同步释放 `staticAtlasDepth` |

---

## 9. M5 详细设计：原版 PolyHaven 森林 1080p 综合标杆验收与退役死链清理

> **进入前提**：M1（`60fc3918`）、M2（`e73bdb65`）、M3（`0ec14767`）、M4（`83d5bff2`）全部闭合，共享底座与双通道均已通过实机 GPU Oracle、1080p 压测与 Bistro 零税回归。

### 9.1 原版森林双通道内容映射（严守 V1/V2：引擎零资产硬编码）

未修改源资产 `D:/data/opensourceModel/forest/polyhaven_pine_fir_forest.blend`（SHA-256 `fdce77741081f462f11e5cefe8bf79a0bc796727dbb6e51d12fc6cf20e9c9cfb`，由离线源提取为 `forest-cook-source-v2/` 的 177 网格、30 材质、87 张原版 PolyHaven PBR 贴图与 881,660 条作者根位姿）按标准 AAA 游戏引擎内容管线一次性映射进现役通用双通道（**不修改 `engine/src/` 任何一行渲染逻辑**）：

| 原版 `.blend` 内容分类 | 旧退役方案（2026-11） | **M5 通用双通道接入（标准外部内容准备）** | 消费的引擎能力 |
| :--- | :--- | :--- | :--- |
| **17 种乔木与中幼树**（`pine_01..05` 266、`silver_fir_01..06` 319、`pine_sapling_medium_a..c` 491、`fir_sapling_medium_a..c` 748，共 **1,824 株**） | 拆散为 **1,188,354** 个小枝零件进 `GpuScene`（600 s 不收敛） | 离线将每树种合并为标准整株原型（1 树干 `OPAQUE` + 1 树冠 `MASK`），保留原版树皮/针叶 PBR 贴图与全部 1,824 株精确作者世界位姿进通道 A（仅 **3,648** `GpuScene` 实例） | VG LOD + **M1** Filament SSS & 双帧风场 + **M2** 实机烘焙 17 树种半八面体 Impostor + **M4** VSM 静动分离（`D_wpo = 35 m`） |
| **6 种小幼树 + 枯木/倒木/树根 + 遗迹 + 苔藓巨岩 + 地形**（`sapling_small` 1,099、`dead_tree/trunk/roots` 1,085、`montaigle_ruins` 4、手摆/苔藓巨岩、`terrain_main` 203×200 m） | 直接全量塞入平铺实例 | 按原版单网格与作者位姿直接作为标准 `Mesh` 实例进通道 A（幼树同样烘焙 Impostor 并启用 M1 风/SSS） | VG LOD + **M2** Impostor + **M4** 静态层缓存（稳态吹风 `staticAtlasDepth` 0 重绘） |
| **地被与林下草丛/蕨类**（原 `grass_*`、`fern_*`、`moss_*`、`pine_cover_*` 共 **834,000** 静态实例） | 877,652 个静态实例塞进 `GpuScene` | 从真实 `terrain_main` 顶点离线采样 `256×256` 真实世界高度场与河道/陡坡密度图，经标准 `GroundCoverSurface.fromHeightfield` + 多层 `GroundCoverLayer` 交由 **通道 B** 实时 GPU 散射 **200,000+ 叶片**（`GpuScene` 增量 **`0`**，V1） | **M3** Scope `332/333/335`（硬件 Early-Z + 1× Deferred Shade + Filament SSS + M1 风场）+ **M3 Bend SSS**（Scope `334` 接触阴影） |

### 9.2 退役死链清理范围与压测暴露的通用引擎修复

1. **彻底删除（零现役消费方）**：
   - `tools/pine-forest-pipeline/` 全部 62 个旧 119 万零件拆件/减面/薄化试点脚本及 2026-11 日志（仅将其内被 `pine-material-gpu.mjs`、`pine-needle-renderer-gpu.mjs`、`material-translucency.test.mjs` 消费的 42 行材质构图辅助函数迁移至 `engine/tests/fixtures/pine-needle-material.mjs` 并更新 `tools/gpu-oracle/registry.mjs`、`docs/specs/oegpack-7.md`）；
   - `engine/tools/vegetation/{cells.mjs, quantization-report.mjs}` 旧 119 万零件 cell 切包/量化试点脚本及仅测该脚本的 `engine/tests/contract/vegetation-cells.test.mjs`。
2. **显式保留（已核对现役消费方）**：
   - `validation/labs/pine-forest/`（`v0-q-metric.mjs` v2 与 `v0-page.mjs` 被 `view-geometry-capacity`、`geometry-lod-coverage` 文档与性能基线复用）；
   - `engine/tools/vegetation/{coverage-descriptor.mjs, cardify-scene.mjs, assembly-manifest.mjs, scene-assembly-input.mjs, assembly-stage-a.mjs}` 及对应合约测试（其中 `coverage-descriptor.mjs` 被现役 GI P2-1b `engine/tools/offline-mask-coverage.mjs` 直接导入，其余为 `cook-offline-scene.mjs` 与 `Cardify.cpp` 冻结工具合约）；
   - `engine/src/assets/OegPackV7.ts`、`VegetationSections.ts`、`engine/tools/asset-core/src/vegetation/{Cardify.cpp, AssemblyDag.cpp}`（`OegPackV7` 与 `Cardify` 被现役 GI Mesh-SDF 直接消费，`AssemblyDag.cpp` 锁定在预编译 WASM `vendor/source.json` 哈希校验中；运行时零植被装配路径）。
3. **M5 实机压测与回归暴露的通用引擎修复（无任何资产特化逻辑）**：
   - **VSM 静动分页预算隔离**（`vsm_foliage_wpo.ts` / `VsmAllocatePagesPass.ts` / `vsm_allocate_pages.ts`）：4,008 棵全林冷启动暴露分离模式将 `dirtyPageBudget` 整体提至 `256` 会让冷启动/切机位在单帧光栅 `256` 张静态脏页（101M 三角 / 1.08B incidences 溢出）；通过 `packVsmDirtyPageBudgets` 将 `identity.w` 拆为低 16 位 `static_budget`（严守 `dirtyPageBudget`）与高 16 位 `total_budget`（`256`，仅向 tier 3 `DYNAMIC_ONLY` 页开放），同时消除持续吹风下新分配细页被低槽位 `DYNAMIC_ONLY` 页饿死的隐患并保持非分离模式 ABI 逐比特不变；
   - **普通材质 `vertexColor` 3 通道发布契约恢复**（`StandardAppearanceGraph.ts`）：仅在 `wind_vertex_color_weights === true` 时声明 4 通道 `vertexColor`，否则保持 3 通道，修复既有标准材质合约回归。

---

## 10. 来源

按 [来源研究规范](../../.agents/skills/writing-technical-design/references/source-research.md) 与 [来源账本](../porting/README.md)，严格区分 **已采用 / 已核源码** 与 **待核读候选**。

### 10.1 已采用（M1–M4）

1. **Google Filament — 双面次表面散射（直光 + IBL）**
   - **身份与许可**：`google/filament` commit `41f996de8fcc2d6b60b73159aa1bc44a05a40700` · `Apache-2.0`（随包许可 `engine/src/render/assets/foliage/Filament-LICENSE.txt`）
   - **核读源码与落地**：`surface_shading_model_subsurface.fs`（L1–46）+ `surface_light_indirect.fs`（L437–447）→ `lighting_brdf.ts`、`native_surface_lighting.ts`、`native_surface.ts::native_environment`（M1 已验收采用，提交 `60fc3918`）。

2. **WickedEngine — 全局双帧向量风场与 GPU Compute 植被实例压缩**
   - **身份与许可**：`turanszkij/WickedEngine` commit `0c97cfcdc2a146e12e31ef9464a7aece71706264` · `MIT`（随包许可 `engine/src/render/assets/foliage/WickedEngine-LICENSE.txt`）
   - **核读源码与落地**：`windCS.hlsl`（L1–33）+ `globals.hlsli`（L2237–2260）→ `GlobalWindField.ts`、`foliage_wind.ts`（M1 `60fc3918`）；`hairparticle_simulateCS.hlsl`（L105–145）→ `GroundCoverPass.ts`、`ground_cover.ts`（M3 `0ec14767`）。

3. **Godot-Octahedral-Impostors + SmartImposter + WickedEngine — 半八面体 Impostor 烘焙、3 帧视差与 GPU 合批**
   - **身份与许可**：`wojtekpil/Godot-Octahedral-Impostors@706e9a55` (`MIT`)、`SamG-Coder/SmartImposter@fe2ac7cc` (`MIT`)、`turanszkij/WickedEngine@0c97cfcd` (`MIT`)（随包许可 `GodotOctahedralImpostors-LICENSE.txt`、`SmartImposter-LICENSE.txt`）
   - **核读源码与落地**：`octahedral_impostor.ts`、`OctahedralImpostorAtlas.ts`、`OctahedralImpostorBaker.ts`、`OctahedralImpostorPass.ts`（M2 已验收采用，提交 `e73bdb65`）。

4. **Sony Interactive Entertainment / Bend Studio — 波前屏幕空间接触阴影（Bend SSS）**
   - **身份与许可**：`bend_sss_cpu.h` + `bend_sss_gpu.h`（原版归档于 `WatchDogStudios/WDScreenSpaceShadows@81d04dcd755b98b26e280f166384a8b72ba174c1` `External/BendSSS/`）· `Apache-2.0`（随包许可 `engine/src/render/assets/foliage/BendSSS-LICENSE.txt`）
   - **核读源码与落地**：`bend_sss.ts`、`BendScreenSpaceShadowsPass.ts`（M3 已验收采用，提交 `0ec14767`）。

5. **simondevyoutube/Quick_Grass & NicoZweifel/bevy_feronia — 程序化弯曲草叶、掠射加厚与跨叶曲面法线**
   - **身份与许可**：`simondevyoutube/Quick_Grass@6b561642` (`MIT`)、`NicoZweifel/bevy_feronia@f3ab133f` (`MIT OR Apache-2.0`)（随包许可 `QuickGrass-LICENSE.txt`、`BevyFeronia-LICENSE.txt`）
   - **核读源码与落地**：`ground_cover.ts`、`GroundCover.ts`、`GroundCoverPass.ts`（M3 已验收采用，提交 `0ec14767`）。

6. **Sunset-Flock/Timberdoodle — VSM 局部实例失效与静动分离页缓存**
   - **身份与许可**：`Sunset-Flock/Timberdoodle` commit `4ab9446c07ccaa97a03e6f719275fe98d362be25` · `Apache-2.0`（随包许可 `engine/src/render/assets/vsm/Timberdoodle-LICENSE.txt` + `NOTICE.txt`）
   - **核读源码与落地**：`invalidate_pages.hlsl`（L11–62 逐变动实例按级联 AABB 局部失效）、`allocate_pages.hlsl`（L29–40 已分配脏页直走重绘）、`cull_and_draw_directional_pages.hlsl`（L46–56 脏页位图 HZB 粗剔除）、`vsm.hpp`（L137–145）→ `vsm_foliage_wpo.ts`、`VsmDepthBoundsPass`、`vsm_caster_invalidation`、`ShadowDirtyDomain`（双金字塔）、`VsmResources`（惰性 `staticAtlasDepth`）、`VsmAtlasRasterPass`（Scope `336` + `restore_static_page`）与 `VsmGeometryRaster`（动态 WPO Bin）；结合 UE 5.3+ WPO Disable Distance 公开设计思路（不移植 UE 源码），M4/M5 已实机验收采用（提交 `83d5bff2`、`ba6664c1`）。
