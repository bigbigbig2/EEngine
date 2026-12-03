---
id: vegetation
state: current
verifies:
  files:
    - docs/design/eengine-vegetation-system-2026-12.md
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuInstanceGroups.ts
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/lighting_brdf.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/shaders/gi/gi_view_receiver.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_temporal_seed.ts
---

# 植被工作线：通用双通道 AAA 植被架构

[唯一设计](../design/eengine-vegetation-system-2026-12.md) · [日志](vegetation-log.md) · [性能证据](../performance/vegetation.md) · [来源账本](../porting/README.md) · [验证规则](../VALIDATION.md)

---

## 状态（2026-12-03）

- **已完成整卡**：
  - **模块 A**（`ad7efeb3`）：通用底层几何前置剔除 + GPU 直接 $O(N_{\text{visible}})$ 种子发射 + VSM 0 脏页短路。
  - **M1**（`60fc3918`，G1–G7 全绿）：Filament `41f996de8f` 直光/IBL 次表面散射 + WickedEngine `0c97cfcd` 双帧全局风场 + 保守剔除 + 全 4 几何消费者同步 + 双帧精确运动向量 + 非植被 V5 零税。
  - **M2**（`e73bdb65`，M2-G1–G7 全绿）：通道 A 宏观树远景 Octahedral Impostor（Visibility-Buffer `r32uint` + 1× Deferred Shade），万棵树 1080p 混合 P50 **`0.590 ms`**，Bistro `+0.000 ms`。
  - **M3**（`0ec14767`，M3-G1–G7 全绿）：通道 B 程序化 GPU 地被散射（独立 24 B/实例有界缓冲不进 `GpuScene`，Scope `332/333/335` 硬件 Early-Z Visibility + 1× Deferred Shade）+ Sony/Bend Studio 波前屏幕空间接触阴影（Scope `334`，1080p P50 **`0.197 ms`**），215k 草叶起伏丘陵 `1.376 ms` / 4 km² 滑窗 **`0.721 ms`**（~146 FPS），运动向量 P95 `0.0014 px`，Bistro `+0.000 ms` 零税。
  - **M4**（`83d5bff2`，M4-G1–G7 全绿）：VSM 静动分离页缓存（反向编码 `DYNAMIC_ONLY (32u)` / `STATIC_CACHED (64u)`、双金字塔 `ShadowDirtyDomain`、惰性 `staticAtlasDepth`、Scope `336` 静态光栅 + `restore_static_page`）+ UE 5.3+ 风格 WPO Disable Distance（默认 `35 m`，`1 m` 死区滞回）；1080p 千棵风动林相对无截断方案脏页 **`-74.3%`**、VSM 总耗时 `7.406 → 0.721 ms`（**10.27× 提速**）、光栅 `6.619 → 0.328 ms`（**20.2× 提速**）、整帧 `16.42 → 8.61 ms`（**116 FPS**），既有 6 项 GPU 回归全绿、Bistro Scopes `328–336` 全 `null`（`staticAtlasBytes = 0 B`）。
  - **M5**（`ba6664c1`，M5-G1–G7 全绿）：基于未修改原版 `polyhaven_pine_fir_forest.blend` 完成 1920×1080 双通道全链路 5 档实机标杆验收（`GpuScene` 实例 `7,865` 较旧 207 万拆件降 **`263×`**、通道 B 散射 `154,840` 草叶零进 `GpuScene`、46 树种实机烘焙 Impostor、`dense-forest-rigid-vsm` 1080p P50 **`16.32 ms / 61.3 FPS`** 较旧方案提速 **306×–613×**、4 张 1080p 截图目视无破洞无伪影）；修复 4,008 棵林压测暴露的 VSM 静动分页预算隔离与普通材质 `vertexColor` 3 通道契约；迁移 `pine-needle-material.mjs` 并删除全部 62 文件 `tools/pine-forest-pipeline/` 与 2 个退役切包脚本；13 文件 64/64 点名 Node 单测 + 7/7 串行实机 GPU Oracle + Bistro 1080p `12.19 ms`（Scopes `328–336` 全 `null`）全绿。
- **当前状态**：通用双通道 AAA 植被架构（核心模块 A + M1–M5）**全部里程碑闭合交付**，无阻塞遗留项。
- **已退役路线**：原百万零件平铺与 OEGPACK 7 `AssemblyDag` 设计已归档至 [历史设计](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md)，不再施工；原版松林仅作 M5 外部通用标杆素材。

---

## 模块表

> 验收阈值仅在对应模块卡的「集中验收」维护一处，本表链接引用不复写。

| 模块 | 目标与设计链接 | 验收口径 | 实测链接 / 未测 | 提交 |
| :--- | :--- | :--- | :--- | :--- |
| **A（已完成）** | 引擎通用几何前置剔除 + GPU 直接种子发射 + VSM 0 脏页短路与斜率收紧 | 70/70 点名 Node + 8/8 实机 GPU Oracle | [日志](vegetation-log.md) · Bistro 1080p 基线 `12.06 ms` | `ad7efeb3` |
| **M1（已完成）** | 共享底座：Filament `41f996de8f` 双面次表面散射 + WickedEngine `0c97cfcd` 双帧风场 + 全 6 消费者同步 · [设计 §3](../design/eengine-vegetation-system-2026-12.md#3-下一模块m1的端到端闭环植被物理着色与全局双帧风场) | 见 [M1 集中验收](#集中验收)（G1–G7 全 PASS） | [性能页](../performance/vegetation.md) · 58/58 Node + 5/5 GPU Oracle + Bistro `+0.13 ms` | `60fc3918` |
| **M2（已完成）** | 通道 A 宏观树远景 Octahedral Impostor 烘焙与 `cull_instances` 双轨分流（Visibility-Buffer + 1× Deferred Shade） · [设计 §6](../design/eengine-vegetation-system-2026-12.md#6-m2-详细设计通道-a-宏观树远景-octahedral-impostor) | 见 [M2 集中验收](#m2-集中验收)（M2-G1–G7 全 PASS） | [性能页](../performance/vegetation.md) · 39/39 Node + 4/4 GPU Oracle + 万棵树 `0.590 ms` + Bistro `+0.000 ms` | `e73bdb65` |
| **M3（已完成）** | 通道 B 程序化 GPU 地被散射（独立 24 B/实例有界缓冲 + Visibility-Buffer 1× Deferred Shade）+ Bend SSS 波前屏幕接触阴影 · [设计 §7](../design/eengine-vegetation-system-2026-12.md#7-m3-详细设计通道-b-程序化-gpu-地被散射--bend-sss-屏幕接触阴影) | 见 [M3 集中验收](#m3-集中验收)（M3-G1–G7 全 PASS） | [性能页](../performance/vegetation.md) · 48/48 Node + 5/5 GPU Oracle + 215k 草叶 0.72–1.38 ms + Bend SSS 0.197 ms + Bistro +0.000 ms | `0ec14767` |
| **M4（已完成）** | VSM 静动分离缓存 + WPO Disable Distance（防风吹爆页） · [设计 §8](../design/eengine-vegetation-system-2026-12.md#8-m4-详细设计vsm-静动分离缓存--wpo-disable-distance) | 见 [M4 集中验收](#m4-集中验收)（M4-G1–G7 全 PASS） | [性能页](../performance/vegetation.md) · 35/35 Node + 7/7 GPU Oracle + 千林 VSM `7.41→0.72 ms`（10.27×）+ Bistro 零税 | `83d5bff2` |
| **M5（已完成）** | 原版 `polyhaven_pine_fir_forest.blend` 1080p 综合标杆验收 + 退役死链清理 + 通用 VSM 静动预算隔离修复 · [设计 §9](../design/eengine-vegetation-system-2026-12.md#9-m5-详细设计原版-polyhaven-森林-1080p-综合标杆验收与退役死链清理) | 见 [M5 集中验收](#m5-集中验收)（M5-G1–G7 全 PASS） | [性能页](../performance/vegetation.md) · 64/64 Node + 7/7 GPU Oracle + 原版森林 `16.32 ms / 61.3 FPS`（263× 实例压缩）+ Bistro `12.19 ms` 零税 | `ba6664c1` |

---

## 跨模块锚点（V1–V6）

与 [设计 §2.3](../design/eengine-vegetation-system-2026-12.md#23-目标总架构与跨模块锚点) 严格一致，M1 落定后 M2–M5 不得破坏：

| 锚点 | 硬不变量 |
| :--- | :--- |
| **V1** | `GpuScene` 仅容纳宏观场景实例（1 棵树 = 1 实例）；程序化地被驻留独立有界缓冲，严禁进 `GpuScene` |
| **V2** | `GPU_INSTANCE_FLAGS.WindAnimated = 1 << 13`（归入材质分类掩码），`HasImpostor = 1 << 15` 预留 M2；每实例 `(windStrength, windFlutter)` 以 `pack2x16float` 存于 `EEngineInstanceRecord.bounds_max.w`（字节 `60..63`） |
| **V3** | `GlobalWindField`（`256×256 rgba16float`，`.rg=curr / .ba=prev`）为唯一双帧风场真源；全部消费者共享同一 WGSL 位移核 `foliage_wind_displace` |
| **V4** | `native_packet_visibility`、`opaque_directional_light`、`gi_view_receiver` 与 `native_surface_frontend` 对同一 `WindAnimated` 顶点产出完全一致的当前帧世界坐标与裁剪坐标；GI Surface Cache 卡片与 M1 VSM 保持静姿 |
| **V5** | 非植被/非风材质路由零新增绑定、零新增 PSO、零额外 ALU 与采样（`p = 0%` 零税） |
| **V6** | 所有上游核仅在「固定 commit + 宽松许可 + 源码核读 + 独立语义测试 + 生产消费」五项俱全后才标为「已采用」 |

---

## 验证纪律（所有卡通用）

- 严格遵守 [AGENTS.md](../../AGENTS.md) 与 [VALIDATION.md](../VALIDATION.md)：**严禁运行全库测试**（`npm test`、`npm run test:node`、`check:unit`、通配符）；模块验证只跑逐个点名的 `node tools/test-node.mjs --strict <文件>`（运行前说明文件清单与预计耗时并设超时）。
- 所有实机 GPU 实验与 oracle **严格串行**（同一时刻仅允许 1 个 GPU 进程）；预计超过 1 分钟的命令放后台执行。
- 一张模块卡内按需做轻量排错快检，但**仅在达到整卡退出条件、完成集中验收并落盘全部原始证据后才提交**（每卡 1–3 个提交），不在内部步骤或单项测试通过后停下等确认，也不越界自动开启下一卡。

---

## 模块卡

### M1：植被物理着色与全局双帧风场（共享底座）

- **整卡交付**：自授权开工起连续完成以下全部工作直至集中验收闭合：① 材质/实例风参 ABI 扩展；② `GlobalWindField` 双帧风场 producer 与 FrameGraph 接入；③ 剔除保守外扩 + 全 4 几何消费者风位移同步；④ `NativeSurface` 双帧精确风动运动向量；⑤ Filament `41f996de8f` 直光 + IBL 双面次表面散射替换；⑥ 点名 Node 单测 + 新建实机 GPU oracle `foliage-shading-wind` + Bistro 零回归复测与文档回填。**内部阶段检查点（如单跑 `Wind/update`、单测 BRDF 曲线、单测 `bounds_max.w` 编解码）仅用于排错，不单独停问、不单独提交、不授予退出资格。**

- **目标**：闭合 `GlobalWindField` + `Material/Instance Wind ABI` → `view_geometry_cull/selection/packet` + `native_packet_visibility` + `opaque_directional_light` + `gi_view_receiver` + `native_surface / native_temporal_seed` + `lighting_brdf / native_surface_lighting / native_environment` 的完整端到端生产闭环，一次性退役 `lighting_brdf.ts` 旧极简背光透射代码。

- **范围**：
  - **可改 / 新增文件**：
    - 新增：`engine/src/render/foliage/GlobalWindField.ts`、`engine/src/shaders/foliage/foliage_wind.ts`、随包许可 `engine/src/render/assets/foliage/WickedEngine-LICENSE.txt`（如尚无）与 Filament Apache-2.0 声明补充；
    - 材质与实例 ABI：`engine/src/material/Material.ts`（或既有材质定义入口，补可选字段 `subsurfacePower`、`subsurfaceThickness`、`windStrength`、`windFlutter`）、`engine/src/material/CanonicalMaterial.ts`、`engine/src/material/StandardAppearanceGraph.ts`、`engine/src/gpu/NativePublicationAbi.ts`、`engine/src/gpu/GpuNativeMaterialPublication.ts`、`engine/src/gpu/GpuNativeMaterialScene.ts`、`engine/src/gpu/GpuInstanceAbi.ts`、`engine/src/gpu/GpuInstanceGroups.ts`、`engine/src/gpu/GpuScene.ts`；
    - 几何剔除与 4 个几何消费者：`engine/src/shaders/view_geometry_cull.ts`、`engine/src/shaders/view_geometry_selection.ts`、`engine/src/shaders/view_geometry_packet.ts`、`engine/src/shaders/native/native_packet_visibility.ts`、`engine/src/render/ViewGeometryExecution.ts`、`engine/src/shaders/opaque_directional_light.ts`、`engine/src/render/lighting/OpaqueDirectionalLightPass.ts`、`engine/src/shaders/gi/gi_view_receiver.ts`、`engine/src/render/gi/GiScreenProbes.ts`、`engine/src/shaders/native/native_surface_frontend.ts`、`engine/src/shaders/native/native_surface.ts`、`engine/src/shaders/native/native_temporal_seed.ts`、`engine/src/render/surface/NativeSurface.ts`；
    - 物理光照与 FrameGraph 接线：`engine/src/shaders/lighting_brdf.ts`、`engine/src/shaders/native/native_surface_lighting.ts`、`engine/src/render/program/FrameProgram.ts`、`engine/src/render/program/FrameProgramBindings.ts`、`engine/src/render/program/FrameProgramLowering.ts`、`engine/src/render/pipeline/RendererCore.ts`；
    - 测试与验证：新增点名 Node 单测（`foliage-wind-abi`、`foliage-subsurface-brdf`）与实机 GPU oracle `foliage-shading-wind`。
  - **只读复用系统**：`Fsr3FoliagePass.ts`、`NativeTaaRuntime.ts`、`FoliageNoise.ts`、`FoliageSettings.ts`、`VsmAtlasRasterPass` / `vsm_geometry.ts`（M1 不改 VSM 光栅）、`VirtualGeometryResidency`、模块 A 既有 `emit_visible_seeds` 路径。
  - **受影响的外部 ABI**：
    - `GPU_INSTANCE_FLAGS.WindAnimated = 1 << 13`（归入 `GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK`）；
    - `EEngineInstanceRecord.bounds_max.w`（字节 `60..63`：`pack2x16float(windStrength, windFlutter)`，默认 `0u`）；
    - `NATIVE_MATERIAL_WIND_FLAG = 8`；
    - 材质可选字段 `subsurfacePower`（默认 `12.0`）、`subsurfaceThickness`（默认 `0.35`）、`windStrength`（默认 `0.0`）、`windFlutter`（默认 `0.0`）。
  - **明确非目标**：不做 Impostor 烘焙与分流（M2）、不做程序化 GPU 草地散射或 Bend SSS（M3）、不改 VSM 阴影光栅（M4）、不改 OEGPACK 容器字节布局、不改外部森林资产。

- **前置**：

| 前置项 | Owner | 归属 | 状态 | 解除证据 | 受阻时可并行工作 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 模块 A 空间组剔除与 `frameInstances` v2 | 核心几何 | 卡外 | **已就绪** | 提交 `ad7efeb3`，8/8 实机 GPU Oracle PASS | — |
| 上游 Filament `41f996de8f` + WickedEngine `0c97cfcd` 许可与源码核读 | 植被 M1 | 卡内前置 | **已就绪** | [设计 §10.1](../design/eengine-vegetation-system-2026-12.md#101-已采用m1m4) 已逐行核读 | — |
| 用户批准 M1–M5 设计与 `/goal` 执行 | 用户 | 卡外审批 | **已批准** | 用户已授权依序完成 M1–M5 | — |

- **卡内施工顺序（仅表达依赖，不拆小卡）**：
  1. ABI 与编译层：`GpuInstanceAbi`（`WindAnimated` + `bounds_max.w`）+ `GpuScene` / `GpuInstanceGroups` 增量同步 + `Material` / `CanonicalMaterial` / `StandardAppearanceGraph` / `GpuNativeMaterialPublication` / `GpuNativeMaterialScene`（16 下限槽位扣除）；
  2. 风场 producer 与共享核：`GlobalWindField.ts` + `foliage_wind.ts`（含 `(format.mask & 32u) == 0u` 无顶点色高度退化与弧长保长弯曲）+ FrameGraph 接入；
  3. 剔除保守外扩 + 4 个几何消费者同步：`view_geometry_cull/selection/packet` → `native_packet_visibility` → `OpaqueDirectionalLightPass` → `GiScreenProbes` → `NativeSurface` + `native_temporal_seed` 双帧运动向量；
  4. 物理次表面替换：`lighting_brdf.ts`（`apply_direct_physical_visible`）+ `native_surface_lighting.ts` + `native_surface.ts::native_environment`（Filament 直光 + IBL）；
  5. 集中验收与文档收口。

#### 集中验收

- **固定硬件与视口配置**：本机 RTX 2060 SUPER，Headless Chrome（WebGPU），`1920×1080`，`VSM` 开、`TAA/FSR3` 开、`GI` 在专项验证开/关对照；GPU 任务严格串行；单次整卡集中验收总预计耗时 **≤ 12 分钟**。
  - **既有基线**：`ad7efeb3` 实测 Bistro 1080p（VSM 开、GI 关）：0 console/page/GPU 错误，`nativeScopeSumMs` P50 **12.06 ms** / P95 **12.58 ms**（`.local/validation/phase1-bistro-precull/summary.json`）。
  - **现有工具 vs 本卡新增**：
    - 复用现有：`tsc --noEmit`、`npm --prefix engine run build:test`、`node tools/check-docs.mjs`、点名 `tools/test-node.mjs --strict`、既有实机 oracle `view-geometry-precull` 与 `bistro` 1080p 基准；
    - 本卡新增：2 个点名 Node 单测（`foliage-wind-abi.test.mjs`、`foliage-subsurface-brdf.test.mjs`）+ 1 个端到端实机 GPU oracle `foliage-shading-wind`（同时验证 4 消费者风同步、动态变风运动向量、Filament 直光/IBL 次表面、深影零漏光、无顶点色钉地、保守剔除与生命周期轨迹）。

| 硬门槛 | 测量对象与汇总口径 | 判定入口 | 原始证据路径 | 对照与资格 | 预计耗时 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **G1 · 编译与文档** | `tsc --noEmit`、`build:test`、`check-docs.mjs` 全部 0 错误 | 命令行 | 终端退出码 `0` | 正式门 | ~30 s |
| **G2 · 点名 Node 单测** | 6–8 个点名文件（新增 `foliage-wind-abi`、`foliage-subsurface-brdf` + 既有 `gpu-instance-groups`、`instance-slot-domain`、`view-geometry-storage-limit`、`native-material-publication`、`frame-program`）100% PASS；覆盖 `bounds_max.w` f16 精度（误差 `≤ 1e-3`）、`16` 纹理下限超限显式 `RangeError`、非法风参拒绝、Abort/DeviceLost 状态机、Filament 曲线解析对照 | `node tools/test-node.mjs --strict <点名清单>`（超时 60 s） | 终端逐项计数 | 正式门（含正反边界） | ~20 s |
| **G3 · 4 消费者位移同步与 GI 深度守恒（V4）** | 强风树冠像素中：`GiScreenProbes` 有效探针覆盖率与静风帧差异 `≤ 2%`（证明 `gi_view_receiver.ts:84` `0.0001` 深度校验无批量拒收）；`OpaqueDirectionalLight` VSM 阴影边界与位移后叶片轮廓错位 `≤ 1 px` | 新增实机 GPU oracle `foliage-shading-wind` | `.local/validation/m1-foliage-oracle/summary.json` + 截图 | 必含负对照（校验探针可捕获错位）；正式门 | ~2 min |
| **G4 · 双帧风场与动态变风运动向量（V3）** | ① 稳态风摆帧：`temporal_seed` 运动向量与两帧真实解析位移的 P95 屏幕误差 `≤ 0.25 px`；② **90° 风向突变 + 风速翻倍帧**：P95 误差仍 `≤ 0.35 px`；③ **开启首帧**：风动运动向量最大幅值 `≤ 1e-4 px`（`prev == curr`） | `foliage-shading-wind` | `.local/validation/m1-foliage-oracle/summary.json` | 对比纯刚体运动向量（旧路径误差显著超限）；正式门 | 含在 G3 内 |
| **G5 · Filament 次表面物理性与深影零漏光** | ① 逆光薄片（`dot(v, -l) > 0.9`）相对侧光（`dot(v, -l) ≈ 0`）亮度增益 `≥ 1.8×` 且绿/暖色比向 `subsurfaceColor` 偏移；② **完全阴影盒内（`shadow == 0`）**：直光次表面通道严格 `== 0.0`（零洞穴发光）；③ 关直光仅开 IBL：背面透射使背光叶片亮度增益 `≥ 1.15×`；④ `translucencyWeight == 0` 材质与改前像素差 `== 0` | `foliage-shading-wind` | `.local/validation/m1-foliage-oracle/summary.json` + `backlight.png` + `deep-shadow.png` | 正对照 + 零透射对照；正式门 | 含在 G3 内 |
| **G6 · 无顶点色钉地、保守剔除与动态 patch** | ① 无顶点色网格在 `windStrength = 1.5` 强风下根部 `y = bounds_min.y` 屏幕位移 `== 0 px`；② 视口边缘强风摆入树冠 0 整簇闪烁丢失；③ 运行中 `GpuScene.patch()` 动态关闭 `WindAnimated` 后下一帧位移归 `0` 且 0 校验错误 | `foliage-shading-wind` | `.local/validation/m1-foliage-oracle/summary.json` | 正式门 | 含在 G3 内 |
| **G7 · 既有几何回归与非植被零税（V5）** | ① 既有 `view-geometry-precull`、`view-geometry-coverage`、`m3-virtual-geometry-culling` 全绿；② **Bistro 1080p（VSM 开、GI 关）** 实机对比 `ad7efeb3` 基线：0 console/page/GPU 错误，`nativeScopeSumMs` P50 增量 `≤ +0.15 ms`（落于单机测试噪声带），视觉无差异；③ 实机记录 M1 植被场景 1080p `GlobalWindField` 与整帧耗时增量（对照设计 §4.1 推算，目标 `≤ 0.8 ms`） | 串行跑既有 oracle + Bistro 1080p 脚本 + M1 植被场景计时 | `.local/validation/m1-bistro-regression/summary.json` + `.local/validation/m1-foliage-perf/summary.json` | 同机同场景同设置对比 `ad7efeb3`；正式门 | ~6 min |

- **判例与续跑**：
  - 最小真实消费：真实渲染管线（`RendererCore → FrameGraph → PackedVisibility → OpaqueDirectionalLight → GiScreenProbes → NativeSurface → NativeTaaRuntime`），不允许用独立假 shader 替代生产管线验过。
  - 条件对照：若 G7 中 Bistro 出现 `> +0.15 ms` 回归，立刻对非风路由的 `NativeSurface` 与 `OpaqueDirectionalLight` 拆 scope 241/245 定位是否意外编译进风分支或增绑了纹理；确认原因修复后复跑 G7 即可，无需重跑已合格且代码未波及的 G2 单测。
  - 产物身份与续跑：所有证据落盘至 `.local/validation/m1-*/summary.json`（含 `gitHead`、`timestamp`、配置哈希）；中断恢复时若工作树相对该产物无对应模块改动，可直接复用已合格产物，仅补跑缺失门。

- **退出**：
  - **通过（闭合条件）**：G1–G7 全部实机/实测 PASS，0 GPU validation 错误，并将实测数据写入 [性能证据](../performance/vegetation.md)、[来源账本](../porting/README.md)（Filament `41f996de8f` 与 WickedEngine `0c97cfcd` 更新为「已采用」）、本页模块表与[日志](vegetation-log.md)后提交（1–3 个中文提交）。
  - **可证否决**：若在真实 GPU 上发现 `WindAnimated` 同步导致 GI Screen Probe 或 VSM 产生无法在绑定预算内解决的结构性冲突，或非植被场景存在无法隔离的 `> 0.3 ms` 不可消除退化，则记录反证数据并停问。
  - **缩范围（仅在触发停问并获批后）**：不得以删减 4 消费者同步（例如放弃 GI 接收器风同步或放弃动态变风双帧运动向量）的方式凑数闭合。
  - **M2 进入条件（不默认开工）**：M1 全部退出门闭合提交，且用户授权进入 M2 详细设计与上游（`SmartImposter` / `Godot-Octahedral-Impostors` / `WickedEngine`）源码逐行核读。

- **停问**：
  - 严格遵循根 [AGENTS.md](../../AGENTS.md) 第 4 条：细节 bug、shader 数值微调、单测返工、参数校准全部自主闭环；
  - 仅在以下情况停下向用户确认：① 需要改动本卡范围外的核心子系统或外部 ABI 契约；② 需要修改本卡 G1–G7 验收门槛；③ 同一问题连续尝试 3 种方案仍不达标（附 3 方案实测数据）；④ 会破坏 Native Shading 不变量；
  - 若某单项外部前置受阻，先继续卡内不受影响的编码与单测，仅在剩余工作无法继续时说明缺项。

---

### M2：通道 A 宏观树远景 Octahedral Impostor

- **整卡交付**：自核读上游源码与本卡定稿起连续完成：① `OctahedralImpostorMath` + `OctahedralImpostorAtlas` + GPU `OctahedralImpostorBaker`（半八面体 GBuffer 烘焙 + 格内边沿膨胀 + 格内保覆 AlphaCoverage Mip 链）；② `view_geometry_cull` 复用既有 8 Storage Buffer 与双通道 prefix sum 实现主视图 `HasImpostor` 投影尺寸 + 1-bit 滞回双轨分流 + `prepare_impostor_indirect`；③ `OctahedralImpostorPass`（Scope `329`，1× `drawIndexedIndirect`，3 帧重心视差 + 精确 reverse-Z `frag_depth` + Filament PBR/SSS + VSM + IBL + 20 B/sample MRT 写 `nativeHdr`/`seed`/`response` + `impostor_stamp_identity`）及 FrameGraph / `RendererCore` 接线；④ 随包许可 `GodotOctahedralImpostors-LICENSE.txt` / `SmartImposter-LICENSE.txt`；⑤ 点名 Node 单测 + 实机 GPU Oracle `foliage-impostor` + 10,000 棵树 1080p 计时 + Bistro 零回归验证与文档收口。

- **范围**：
  - **新增**：`engine/src/shaders/foliage/octahedral_impostor.ts`、`engine/src/render/foliage/OctahedralImpostorAtlas.ts`、`engine/src/render/foliage/OctahedralImpostorBaker.ts`、`engine/src/render/foliage/OctahedralImpostorPass.ts`、`engine/src/render/assets/foliage/{GodotOctahedralImpostors-LICENSE.txt, SmartImposter-LICENSE.txt}`、`engine/tests/unit/foliage-impostor-math.test.mjs`、`engine/tests/oracle/foliage-impostor-gpu.mjs`。
  - **修改**：`engine/src/devtools/NativeScopeCatalog.ts`（注册 Scope `329`）、`engine/src/gpu/GpuInstanceAbi.ts` / `GpuScene.ts` / `ScenePublication.ts` / `Scene.ts` / `Mesh.ts` / `Geometry.ts`（原型 Impostor 挂载与 `HasImpostor` 位同步）、`engine/src/shaders/view_geometry_cull.ts` / `engine/src/render/ViewGeometryExecution.ts`（主视图双轨分流与 `impostor_prev_bitmap`）、`engine/src/render/temporal/NativeTemporalSeed.ts`（补充 `RENDER_ATTACHMENT` usage，0 额外字节）、`engine/src/render/program/FrameProgramLowering.ts` / `RendererCore.ts` / `GraphicsContext.ts` / `engine/src/index.ts`。

#### M2 集中验收

| 硬门槛 | 测量对象与汇总口径 | 判定入口 | 原始证据路径 |
| :--- | :--- | :--- | :--- |
| **M2-G1 · 编译与文档** | `tsc --noEmit`、`build:test`、`check-docs.mjs` 全部 0 错误 | 命令行 | 终端退出码 `0` |
| **M2-G2 · 点名 Node 单测** | `foliage-impostor-math`（半八面体 encode/decode 互逆误差 `≤ 1e-5`、3 帧重心权重恒等于 `1.0`、滞回分流纯逻辑、atlas 越界与容量边界拒绝）+ 既有相关单测 100% PASS | `node tools/test-node.mjs --strict <点名清单>` | 终端逐项计数 |
| **M2-G3 · 360° 与俯视连续性 + 视差深度遮挡** | 实机 GPU 烘焙真实多子网格树原型；水平 360°（每 45°）+ 45° 俯视 + 80° 顶视全部视角无破洞、无黑边、法线光照随太阳方向正确响应；前后两棵树及近处 VG 盒体按真实 `frag_depth` 精确互相遮挡（交错遮挡误差 `== 0` 反转） | `foliage-impostor` GPU Oracle | `.local/validation/m2-impostor-oracle/summary.json` + 截图 |
| **M2-G4 · GPU 双轨分流与 1-bit 滞回无抖动** | 近景（`> 1.15·T`）100% 走 VG、`impostorVisible == 0`；远景（`< 0.85·T`）100% 走 Impostor、`vgVisible == 0`（0 VG 遍历）；相机在阈值 `T` 附近 ±5% 往返振荡 10 帧发生 **0 次**轨道抖动 | `foliage-impostor` GPU Oracle | `.local/validation/m2-impostor-oracle/summary.json` |
| **M2-G5 · TAA 运动向量与大气雾融合** | 远景 Impostor 像素 `temporal_seed` 运动向量在相机旋转平移下与精确相机重投影误差 P95 `≤ 0.25 px`，`identity.x == 0xfffffffeu`（非天空），远距雾化随距离单调衰减 | `foliage-impostor` GPU Oracle | `.local/validation/m2-impostor-oracle/summary.json` |
| **M2-G6 · 10,000 棵树 1080p 性能预算** | 10,000 棵带 Impostor 的树场景（1920×1080，VSM 开）：远树 `1× drawIndexedIndirect` Scope `329` GPU 耗时 **`≤ 1.2 ms`**（目标 `≤ 0.8 ms`），相比全 VG 显著降低主视遍历与光栅耗时，0 GPU 错误 | `scratch/m2_impostor_perf.mjs` | `.local/validation/m2-impostor-perf/summary.json` |
| **M2-G7 · 非 Impostor 零税回归（V5）** | `foliage-shading-wind`、`view-geometry-precull`、`view-geometry-coverage` 全绿；Bistro 1080p `nativeScopeSumMs` P50 增量 `≤ +0.15 ms`，Scope `329` 0 次执行，0 错误 | 串行 GPU 回归 + `bistro_verify.mjs` | `.local/validation/m2-bistro-regression/summary.json` |

---

### M3：通道 B 程序化 GPU 地被散射 + Bend SSS 屏幕接触阴影

- **整卡交付**：自上游源码核读与本卡定稿起连续完成：① `GroundCoverSurface` / `GroundCoverLayer` 通用公共 API 与 24 B/实例有界 GPU ABI（不进 `GpuScene`）；② `GroundCoverScatterPass`（Scope `332`：相机滑窗世界晶格散射、Voronoi 丛聚、坡度/密度/视锥剔除、远距稀释增宽、高/低双 LOD workgroup 原子压缩）；③ `GroundCoverVisibility`（Scope `333`：复制 `vgDepth -> groundCoverDepth`、硬件 Early-Z 2× `drawIndexedIndirect` 锥形贝塞尔叶片 + `Quick_Grass` 掠射加厚 + M1 风场，写 `r32uint` 4 B/px）与 `GroundCoverDeferredShade`（Scope `335`：1× 零过绘 Filament PBR/SSS + VSM×BendSSS + `bevy_feronia` 跨叶曲面法线 + 根部地形融色/法线/AO + 双帧精确 `TemporalSeed` 运动向量 + `identity = 0xfffffffdu`）；④ `BendScreenSpaceShadowsPass`（Scope `334`：Sony/Bend Studio `bend_sss_cpu.h` + `bend_sss_gpu.h` Apache-2.0 忠实移植，能力协商 `r8unorm`/`r32float`，接入 `OpaqueDirectionalLightPass` `bendSss` 特化变体与通道 B）；⑤ 随包许可 `BendSSS-LICENSE.txt` / `QuickGrass-LICENSE.txt` / `BevyFeronia-LICENSE.txt`；⑥ 点名 Node 单测 + 实机 GPU Oracle（`foliage-ground-scatter`、`bend-sss-contact`）+ 1080p 250k–350k 草叶计时 + 截图目视核查 + Bistro 零税回归与文档收口。

- **范围**：
  - **新增**：`engine/src/shaders/foliage/ground_cover.ts`、`engine/src/shaders/foliage/bend_sss.ts`、`engine/src/render/foliage/GroundCover.ts`、`engine/src/render/foliage/GroundCoverPass.ts`、`engine/src/render/foliage/BendScreenSpaceShadowsPass.ts`、`engine/src/render/assets/foliage/{BendSSS-LICENSE.txt, QuickGrass-LICENSE.txt, BevyFeronia-LICENSE.txt}`、`engine/tests/unit/foliage-ground-cover-abi.test.mjs`、`engine/tests/unit/bend-sss-dispatch.test.mjs`、`engine/tests/oracle/foliage-ground-scatter-gpu.mjs`、`engine/tests/oracle/bend-sss-contact-gpu.mjs`。
  - **修改**：`engine/src/devtools/NativeScopeCatalog.ts`（注册 Scope `332`、`333`、`334`、`335`）、`engine/src/scene/Scene.ts`（`groundCoverSurface`、`groundCoverLayers`、`contactShadows` 配置）、`engine/src/shaders/opaque_directional_light.ts` & `engine/src/render/lighting/OpaqueDirectionalLightPass.ts`（`bendSss` 特化变体）、`engine/src/render/program/FrameProgram.ts`、`engine/src/render/program/FrameProgramLowering.ts`、`engine/src/render/pipeline/RendererCore.ts`、`engine/src/index.ts`、`tools/gpu-oracle/registry.mjs`。

#### M3 集中验收

| 硬门槛 | 测量对象与汇总口径 | 判定入口 | 原始证据路径 |
| :--- | :--- | :--- | :--- |
| **M3-G1 · 编译与文档** | `tsc --noEmit`、`build:test`、`check-docs.mjs` 全部 0 错误 | 命令行 | 终端退出码 `0` |
| **M3-G2 · 点名 Node 单测** | `foliage-ground-cover-abi`（24 B 布局、打包解包、双 LOD 分区、世界晶格确定性哈希、越界校验）+ `bend-sss-dispatch`（`BuildDispatchList` 屏内/屏外/背光/极掠射 4 象限剖分与越界覆盖检查）+ 既有相关单测 100% PASS | `node tools/test-node.mjs --strict <点名清单>` | 终端逐项计数 |
| **M3-G3 · V1 隔离、零游泳、丛聚与地形规则** | ① 激活 200k+ 程序化草叶时 `GpuScene` 实例数增量为 **`0`**（V1）；② 相机平移后相同世界区域叶片位置/形态保持锁定（**0 游泳**）；③ 密度=0 掩码区与陡坡（`normal.y < minSlopeCos`）**0 叶片**；④ 有/无高度场起伏贴合地面无悬空，Voronoi 丛聚高度方差显著；⑤ 远距稀释增宽并平滑淡出无硬切线 | `foliage-ground-scatter` GPU Oracle | `.local/validation/m3-ground-scatter-oracle/summary.json` + 截图 |
| **M3-G4 · 物理着色、次表面、双帧风运动向量与遮挡** | ① 逆光草海相对侧光呈现清晰 Filament 次表面暖绿透射增益（`≥ 1.35×`）；② 强风摆动下 `temporal_seed` 运动向量 P95 误差 `≤ 0.25 px`，`identity.x == 0xfffffffdu`；③ 近处 VG 实体与远景 Impostor 同屏时深度遮挡严格正确（无穿透） | `foliage-ground-scatter` GPU Oracle | `.local/validation/m3-ground-scatter-oracle/summary.json` + 截图 |
| **M3-G5 · Bend SSS 波前接触阴影正确性** | ① 细杆/草叶在迎光地面投下锐利接触阴影（`bendSss=on` 相对 `off` 影区亮度显著压低，对比度明确）；② 空旷受光面零条纹/零伪自阴影（unoccluded 均值 `≥ 0.97`）；③ 屏幕边界无 offscreen 伪影；④ 草叶与宏观 VG 地形互相接收接触阴影；⑤ 屏内/屏外太阳均正确 | `bend-sss-contact` GPU Oracle | `.local/validation/m3-bend-sss-oracle/summary.json` + 截图 |
| **M3-G6 · 1080p 250k+ 草叶 + Bend SSS 性能预算** | 1080p 实机大面积草海（≥ 200,000 散射可见草叶，VSM 开）：通道 B（Scopes `332+333+335`）P50 **`≤ 1.4 ms`**，Bend SSS（Scope `334`）P50 **`≤ 0.35 ms`**，0 GPU 错误，截图目视画质自然连贯 | `scratch/m3_ground_cover_perf.mjs` | `.local/validation/m3-ground-cover-perf/summary.json` + 截图 |
| **M3-G7 · 非地被零税回归（V5）** | `foliage-impostor`、`foliage-shading-wind`、`view-geometry-precull` 全绿；Bistro 1080p `nativeScopeSumMs` P50 增量 `≤ +0.15 ms`，Scopes `332–335` 全部 `null`（0 执行），0 错误 | 串行 GPU 回归 + `bistro_verify.mjs` | `.local/validation/m3-bistro-regression/summary.json` |

---

### M4：VSM 静动分离缓存 + WPO Disable Distance

- **整卡交付**：自上游 `Timberdoodle 4ab9446c` 与本地 VSM 源码核读及本卡定稿起连续完成：① 单源真值 `vsm_foliage_wpo.ts`（CPU + WGSL 统一 WPO 距离权重与平滑淡出 `[0.8·D_wpo, D_wpo]`）；② `VsmSettings` 扩展 `wpoDisableDistance`（默认 `35 m`）与 `separateStaticDynamicCache`（默认 `true`）及 `VsmGeneration` 事务性风相/死区 `wpoOrigin` 支持；③ `VsmDepthBoundsPass` + `vsm_depth_bounds` + `vsm_spatial_coverage` + `vsm_caster_invalidation` + `vsm_sampling_publication` 实现反向两比特静动页状态机（`DYNAMIC_ONLY = 32u`、`STATIC_CACHED = 64u`，分离模式动态预算 `256` + 预算外精页保留）与跨界/开关风精准单次静态损伤；④ `ShadowDirtyDomain` 双金字塔（Pyramid 0 全脏页 + Pyramid 1 仅 `(flags & 32u) == 0u` 静态脏页）+ `view_geometry_cull` / `view_geometry_selection` / `ShadowMeshletBounds` 静动分层剔除与风外扩；⑤ `VsmResources` 惰性 `staticAtlasDepth`（非风场景 0 B）+ `VsmAtlasRasterPass` / `VsmGeometryRaster` / `vsm_geometry` / `vsm_prepared_raster` / `vsm_page_commit` 落地静态层光栅（Scope `336`）、静态深度恢复（`always` / 多块 `greater` 结合律合并）与动态 WPO Bin（精确 M1 `foliage_wind_displace`）；⑥ 点名 Node 单测 + 新建实机 GPU Oracle `vsm-foliage-static-dynamic` + 1080p 风动森林三方 A/B 基准 + 全套 VSM/植被/Bistro 零税回归与文档收口。

- **范围**：
  - **新增**：`engine/src/shaders/vsm/vsm_foliage_wpo.ts`、`engine/tests/unit/vsm-foliage-wpo-distance.test.mjs`、`engine/tests/oracle/vsm-foliage-static-dynamic-gpu.mjs`。
  - **修改**：`engine/src/devtools/NativeScopeCatalog.ts`（注册 Scope `336`）、`engine/src/render/vsm/{VsmSettings.ts, VsmResources.ts, VsmPageState.ts, VsmGeneration.ts, VsmDepthBoundsPass.ts, VsmAtlasRasterPass.ts, VsmGeometryRaster.ts, ShadowDirtyDomain.ts}`、`engine/src/shaders/vsm/{vsm_depth_bounds.ts, vsm_spatial_coverage.ts, vsm_caster_invalidation.ts, vsm_allocate_pages.ts, vsm_atlas_raster.ts, vsm_geometry.ts, vsm_prepared_raster.ts, vsm_page_commit.ts}`、`engine/src/shaders/{shadow_tile_domain.ts, shadow_meshlet_bounds.ts, view_geometry_cull.ts, view_geometry_selection.ts}`、`engine/src/render/{ShadowMeshletBounds.ts, ShadowGeometryWork.ts, ViewGeometryExecution.ts}`、`engine/src/gpu/{GpuVsmGeometryAbi.ts, GpuNativeMaterialScene.ts}`、`engine/src/render/program/FrameProgramLowering.ts`、`engine/src/render/pipeline/RendererCore.ts`、`engine/src/render/assets/vsm/NOTICE.txt`、`tools/gpu-oracle/registry.mjs`。

#### M4 集中验收

| 硬门槛 | 测量对象与汇总口径 | 判定入口 | 原始证据路径 |
| :--- | :--- | :--- | :--- |
| **M4-G1 · 编译与文档** | `tsc --noEmit`、`build:test`、`check-docs.mjs` 全部 0 错误 | 命令行 | 终端退出码 `0` |
| **M4-G2 · 点名 Node 单测** | 新增 `vsm-foliage-wpo-distance`（权重单调性与 `>= D_wpo` 严格归零、平滑带、1m 死区滞回、页两比特状态迁移、`VsmSettings` 合法与越界拒绝、`VsmGeneration` Abort 回滚）+ 既有 `vsm-settings`、`vsm-sampling-publication`、`foliage-wind-abi`、`view-geometry-storage-limit` 100% PASS | `node tools/test-node.mjs --strict <点名清单>` | 终端逐项计数 |
| **M4-G3 · 近景风动阴影同步与静态页零重绘** | ① 近景风动树（`dist < D_wpo`）投影地面阴影随风相位真实摆动（相邻相位影边界显著位移且与树冠同步）；② 同页共存的高模静态建筑/地面在第 1 帧缓存入 `staticAtlasDepth` 后，第 2+ 稳态吹风帧 **`static_dirty_pages == 0` 且 `static_triangles == 0`**，且静态建筑地面投影保持 100% 完整无破洞、无重影 | `vsm-foliage-static-dynamic` GPU Oracle | `.local/validation/m4-vsm-foliage-oracle/summary.json` + 截图 |
| **M4-G4 · 远景 WPO 截断零爆页** | 置于 `dist >= D_wpo` 的风动树群在持续强风下：稳态帧 **`vsmDirtyPagesInvalidated == 0`、`dirty_count == 0`、`triangles == 0`**，阴影刚体锐利无闪烁 | `vsm-foliage-static-dynamic` GPU Oracle | `.local/validation/m4-vsm-foliage-oracle/summary.json` |
| **M4-G5 · 生命周期与动态切换（停风/跨界/参数切换）** | ① 运行中停风（`speed = 0`）：回归刚体静姿后后续帧 `dirty_count == 0`、无残留歪影；② 相机推进使远树跨入 `< D_wpo` 再退回 `≥ D_wpo`：单次触发静态损伤（清 `DYNAMIC_ONLY`/`STATIC_CACHED`）更新 `staticAtlasDepth` 无双影鬼影；③ 动态调整 `wpoDisableDistance`（`35 → 0 → 35`）与 `separateStaticDynamicCache`（`true → false → true`）0 GPU 错误 | `vsm-foliage-static-dynamic` GPU Oracle | `.local/validation/m4-vsm-foliage-oracle/summary.json` |
| **M4-G6 · 1080p 风动森林三方 A/B 性能基准** | 1080p 实机 1,000 棵风动树 + 静态高模建筑与起伏地形，串行对比：① 无截断全林吹风（`D_wpo = 512, sep = false`）；② 仅 WPO 截断（`D_wpo = 35, sep = false`）；③ 完整 M4（`D_wpo = 35, sep = true`）。证明完整 M4 相对无截断脏页数下降 **≥ 70%**、稳态静态三角形 **`0`**、VSM 总耗时大幅下降且 0 GPU 错误、截图目视锐利连贯 | `scratch/m4_vsm_foliage_perf.mjs` | `.local/validation/m4-vsm-foliage-perf/summary.json` + 截图 |
| **M4-G7 · 既有 VSM/植被/Bistro 零税回归（V5）** | `vsm-local-invalidation`、`vsm-n3`、`foliage-shading-wind`、`foliage-impostor`、`foliage-ground-scatter`、`bend-sss-contact` 全绿；Bistro 1080p `nativeScopeSumMs` P50 增量 `≤ +0.15 ms`，Scope `336` 为 `null`，`staticAtlasDepth` 未分配（`0 B`），0 错误 | 串行 GPU 回归 + `bistro_verify.mjs` | `.local/validation/m4-bistro-regression/summary.json` |

---

### M5：原版 PolyHaven 森林 1080p 综合标杆验收与退役死链清理

- **整卡交付**：① 基于未修改 `polyhaven_pine_fir_forest.blend`（`forest-cook-source-v2/` 原版 177 网格、87 张 PBR 贴图与全量作者位姿）在 `.local/validation/m5-pine-forest-pack/` 完成离线整株资产准备（59 原型含 17 树种整株 + 6 小幼树 + 枯木/遗迹/巨岩 + `terrain_main` 真实高度场，**零资产特化引擎代码**）；② 在 1920×1080（RTX 2060 SUPER，VSM 开、连续吹风）端到端实测完整双通道全链路（M1 风/Filament SSS + M2 46 树种实机烘焙 Impostor + M3 154,840 通道 B 地被 & Bend SSS + M4 VSM 静动分离），覆盖 4 个经典规范机位截图目视审查与高帧率刚体 VSM 档实测；③ 修复 4,008 棵全林压测暴露的通用 VSM 静动分页预算隔离问题及普通材质 `vertexColor` 3 通道发布契约；④ 迁移 `needle-material.mjs` 至 `engine/tests/fixtures/pine-needle-material.mjs`，彻底删除退役的 `tools/pine-forest-pipeline/`（全部 62 文件）、`engine/tools/vegetation/{cells.mjs, quantization-report.mjs}` 与 `vegetation-cells.test.mjs`（保留 GI P2-1b `offline-mask-coverage.mjs` 与 `cook-offline-scene.mjs` 消费的 5 个冻结脚本），同步 `docs/specs/oegpack-7.md`、`examples/integrated/pine-forest/README.md` 与 `tools/gpu-oracle/registry.mjs`；⑤ 串行复验 13 文件点名 Node 单测、7 项实机 GPU Oracle（含 `pine-material`）与 Bistro 1080p 零税终验并收口全部工作线文档与中文提交。

- **范围**：
  - **新增**：`engine/tests/fixtures/pine-needle-material.mjs`（迁移原 42 行材质测试辅助）。
  - **修改**：通用引擎修复（`engine/src/shaders/vsm/vsm_foliage_wpo.ts`、`engine/src/render/vsm/VsmAllocatePagesPass.ts`、`engine/src/shaders/vsm/vsm_allocate_pages.ts`、`engine/src/material/StandardAppearanceGraph.ts`）；测试与注册表（`engine/tests/unit/vsm-foliage-wpo-distance.test.mjs`、`engine/tests/oracle/vsm-foliage-static-dynamic-gpu.mjs`、`engine/tests/contract/material-translucency.test.mjs`、`engine/tests/oracle/pine-material-gpu.mjs`、`engine/tests/oracle/pine-needle-renderer-gpu.mjs`、`tools/gpu-oracle/registry.mjs`）；文档（`docs/specs/oegpack-7.md`、`examples/integrated/pine-forest/README.md`、`docs/design/eengine-vegetation-system-2026-12.md`、`docs/performance/vegetation.md`、`docs/workstreams/vegetation.md`、`docs/workstreams/vegetation-log.md`）。
  - **删除**：`tools/pine-forest-pipeline/`（全部 62 文件）、`engine/tools/vegetation/{cells.mjs, quantization-report.mjs}`、`engine/tests/contract/vegetation-cells.test.mjs`。
  - **严禁改动**：零资产专用引擎分支、`OegPackV7.ts`/`Cardify.cpp`/`VegetationSections.ts` 与现役 GI P2-1b 离线 MASK 依赖脚本。

#### M5 集中验收

| 硬门槛 | 测量对象与汇总口径 | 判定入口 | 原始证据路径 |
| :--- | :--- | :--- | :--- |
| **M5-G1 · 编译与文档** | `tsc --noEmit`、`build:test`、`check-docs.mjs` 全部 0 错误 | 命令行 | 终端退出码 `0` |
| **M5-G2 · V1/V2 隔离验证** | `engine/src/` 对森林资产零改动；`GpuScene` 宏观看实例 `< 10,000`（相对旧 2,068,190 零件降 **≥ 250×**）；通道 B 实时散射 **≥ 150,000** 叶片且对 `GpuScene` 增量为 **`0`** | `scratch/m5_pine_forest_bench.mjs` | `.local/validation/m5-pine-forest-bench/summary.json` |
| **M5-G3 · 原版森林 1080p 全链路性能** | 1920×1080（VSM 开、连续强风、M1–M4 全开）：整帧 `nativeScopeSumMs` P50 **`≤ 16.6 ms`**（≥ 60 FPS，较旧方案 5–10 s 提速 > 300×）；M4 VSM **`≤ 2.5 ms`**、M2 Impostor **`≤ 1.2 ms`**、通道 B 地被 **`≤ 1.5 ms`**、Bend SSS **`≤ 0.35 ms`**，0 GPU/console/page 错误 | `scratch/m5_pine_forest_bench.mjs` | `.local/validation/m5-pine-forest-bench/summary.json` |
| **M5-G4 · 4 机位 1080p 截图目视审查** | `terrain-far`（全景 + 远景 Impostor 天际线）、`dense-forest`（林间小径 + 通道 B 地被 + Bend SSS）、`needle-backlight`（Filament 次表面逆光透射）、`ruins-clearing`（Montaigle 石遗迹静动 VSM 共页）4 张 1080p PNG 逐张 `read_file` 目视确认无破洞、无伪影、光照自然连贯 | `read_file` 目视审查 | `.local/validation/m5-pine-forest-bench/*.png` |
| **M5-G5 · 退役死链彻底清理** | `tools/pine-forest-pipeline/`（62 文件）及无消费方切包脚本清空，保留 GI P2-1b / OEGPACK v7 现役工具依赖，`rg` 零悬空引用，`check-docs.mjs` 0 错误 | `rg` + `check-docs.mjs` | 终端退出码 `0` |
| **M5-G6 · 点名 Node 回归** | 13 个显式点名文件（含迁移后 `material-translucency`、`material-closure-v2`、`appearance-graph`、M1–M4 全套单测、`oegpack-v7-mesh-sdf` 及冻结合约）100% PASS；`offline-cook-semantics` 0 新增失败 | `node tools/test-node.mjs --strict <点名清单>` | 终端逐项计数 |
| **M5-G7 · 串行全套 GPU 终验与 Bistro 零税** | `pine-material`、`foliage-shading-wind`、`foliage-impostor`、`foliage-ground-scatter`、`bend-sss-contact`、`vsm-foliage-static-dynamic`、`vsm-local-invalidation` 7/7 全绿；Bistro 1080p Scopes `328–336` 全 `null`、0 错误 | 串行 GPU 回归 + `bistro_verify.mjs` | `.local/validation/m5-final-regression/` |

---

## 决策记录

| 日期 | 模块 | 决定与理由 | 证据链接 |
| :--- | :--- | :--- | :--- |
| 2026-12-03 | A | 独立落地通用底层几何升级（`GpuInstanceGroups` 64-slot 空间组前置剔除 + `emit_visible_seeds` GPU 直接 $O(N_{\text{visible}})$ 种子发射 + VSM 0 脏页短路与 `maximum_slope = 64.0`），开源对标复核修复列主序仿射 AABB bug 与 `cull_groups` 均匀性 | 提交 `ad7efeb3` · [日志](vegetation-log.md) |
| 2026-12-03 | 全局架构 | 正式退役百万静态零件平铺与 OEGPACK 7 `AssemblyDag` 路线，确立通用双通道 AAA 植被架构（共享底座 M1/M4 + 通道 A 宏观树 M2 + 通道 B 程序化地被 M3），引擎能力与场景内容彻底解耦 | [设计 §1.2](../design/eengine-vegetation-system-2026-12.md#12-候选比较与选型决策) · [历史归档](../history/design/eengine-vegetation-instance-hierarchy-2026-11.md) |
| 2026-12-03 | M1 设计审计 | 逐行核读全部 5 处几何消费者源码与 `writing-technical-design` 模板，锁定 5 项关键架构决策：① 风参 `(windStrength, windFlutter)` 打包进全仓闲置的 `bounds_max.w`（零新增存储缓冲）；② 同步接入 `gi_view_receiver.ts`（守住 `0.0001` 深度校验）与 `opaque_directional_light.ts`；③ `apply_direct_physical_visible` 独立传 `visibility` 完整还原 Filament 着色半影；④ `(format.mask & 32u) == 0u` 无顶点色高度退化保根钉地；⑤ `GpuNativeMaterialScene` 自动扣除 `wind` 纹理槽守住 16 下限 | [设计 §2–§4](../design/eengine-vegetation-system-2026-12.md#2-现役与目标边界) |

| 2026-12-03 | M2 实测升级 | 10,000 棵树 1080p 实测发现单遍前向 MRT 因 `frag_depth`+`discard` 禁用 Early-Z 产生 15–25× 过绘（`3.08 ms > 1.2 ms`），当场切换为 Visibility-Buffer `r32uint`（4 B/px，Scope `329`）+ 1× Deferred Compute Shade（Scope `331`），同时移除 `identity`/`response` 双 scratch 拷贝与 `RENDER_ATTACHMENT` 标志，总耗时降至 **`0.590 ms`**（5.2× 提速），关闭待决问题 #1 | [设计 §6](../design/eengine-vegetation-system-2026-12.md#6-m2-详细设计通道-a-宏观树远景-octahedral-impostor) · [性能页](../performance/vegetation.md) |
| 2026-12-03 | M4 静动分离编码与预算 | ① 将 bit 5 反向编码为 `DYNAMIC_ONLY (32u)`（`0` = 静态脏页，`1` = 仅动态脏页且 `staticAtlasDepth` 有效），使非分离/既有场景严格保持 `flags == 11u/9u` 零回归且 `vsm_allocate_pages` 零改动；② 目视 `m4-vsm-wind-sway.png` 捕获单帧 `64` 页预算导致近树动态页回退 Mip 5 块状伪影，将分离模式动态预算提至 `256`（零静态几何开销）并在 `vsm_sampling_publication` 对预算外 `DYNAMIC_ONLY \| STATIC_CACHED` 页保留上一帧精页，截图彻底锐利且同页静态建筑 `staticShadowMeanDelta = 0.00000` | [设计 §8.2](../design/eengine-vegetation-system-2026-12.md#82-端到端数据流与两比特页状态机) · [性能页](../performance/vegetation.md) |
| 2026-12-03 | M5 全林压测与清理边界 | ① 原版 4,008 棵松林冷启动暴露分离模式全局 `256` 脏页预算会让单帧光栅 `256` 张静态脏页（1.08B incidences 溢出）→ 引入 `packVsmDirtyPageBudgets`（低 16 位 `static_budget` 严守 `dirtyPageBudget`、高 16 位 `total_budget = 256` 仅服务 tier 3 `DYNAMIC_ONLY`），同步根治持续吹风下新分配细页被低槽位 `DYNAMIC_ONLY` 页饿死的问题；② `material-translucency.test.mjs` 捕获 `StandardAppearanceGraph` 非风材质 `vertexColor` 宽度回归 → 仅 `wind_vertex_color_weights` 开启时用 4 通道；③ `offline-cook-semantics.test.mjs` 捕获 GI P2-1b `offline-mask-coverage.mjs` 相对导入 `./vegetation/coverage-descriptor.mjs` → 精确收紧清理边界，删除全部 62 文件 `tools/pine-forest-pipeline/` 与无消费方切包脚本，零误伤 GI / WASM | [设计 §9.2](../design/eengine-vegetation-system-2026-12.md#92-退役死链清理范围与压测暴露的通用引擎修复) · [性能页](../performance/vegetation.md) |

---

## 待验证问题

> 所有 M2、M3、M4 架构开放问题均已关闭（M4 已采用「WPO Disable Distance + 惰性双层静动页缓存」并保留单层档位做 1080p 三方实测对照）。待验证项仅剩 M5 原版 `polyhaven_pine_fir_forest.blend` 端到端 1080p 综合实测。
