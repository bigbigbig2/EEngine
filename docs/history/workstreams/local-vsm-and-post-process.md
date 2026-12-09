---
id: workstreams/local-vsm-and-post-process
state: history
verifies:
  files:
    - docs/design/eengine-local-vsm-and-post-process-2026-12.md
    - docs/workstreams/local-vsm-and-post-process-log.md
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/gpu/LightDatabase.ts
    - engine/src/render/vsm/VsmCapabilities.ts
    - engine/src/render/vsm/VsmResources.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/lighting/FinalPixelLightingPublication.ts
    - engine/src/render/lighting/BendScreenSpaceShadowsPass.ts
    - engine/src/render/post/LocalExposurePass.ts
    - engine/src/render/post/DiaphragmDofPass.ts
    - engine/src/render/post/MotionBlurPass.ts
    - engine/src/render/passes/BloomPass.ts
    - engine/src/render/surface/DisplayColorGrading.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
    - examples/integrated/bistro-texture-compression/main.ts
---

# 局部光源 VSM 与全栈 AAA 电影级后处理工作线

[设计文档](../design/eengine-local-vsm-and-post-process-2026-12.md) · [日志](local-vsm-and-post-process-log.md) · [现役着色链路](../../domains/shading.md) · [帧运行时](../../domains/frame-runtime.md) · [可见性与 VSM](../../domains/visibility.md) · [验证体系](../../VALIDATION.md)

## 状态（2026-12-04）

- **当前阶段**：**全部 4 张模块卡已闭合** — **Card 1 · `LV1`**（`777a010b`）、**Card 2 · `PP1`**（`738fd32b`）、**Card 3 · `PP2`**（`b02ddb57`）与 **Card 4 · `PP3`**（`cd6297ce`）均已完成实现、实机 GPU Oracle、回归与 Bistro 1080p 目视验收并提交。
- **当前执行模块**：无（全工作线已收口，1080p 全栈稳态合计 **`2.08 ms` ≤ `2.50 ms`**）。
- **阻塞项**：无。

## 模块表

| 阶段 / 模块 | 依赖 | 目标与设计 | 验收口径 | 实测链接 / 状态 | 提交 |
| --- | --- | --- | --- | --- | --- |
| **Card 1 · `LV1`**<br>方案 A · Local Light VSM + Bistro 局部灯光 | — | 共享 `VsmResources.atlasDepth` 物理页池与静态/动态缓存；PointLight 6 面 Cube + SpotLight 1 面透视 `2048²` 虚拟页表（5 级 Mip）；接收者需求分配 + 独立 GPU 集群/网格透视裁剪光栅化（Mesh/VG）；`FinalPixelLightingPublication` 并入 `+0` Storage/Uniform；`vsm_local_sampling.ts` 12-tap IGN PCF / 物理 PCSS + Bistro 夜景/黄昏街灯实装（[设计 §3](../design/eengine-local-vsm-and-post-process-2026-12.md)） | [`LV1` 卡](#lv1方案-a--local-light-vsm-与-bistro-局部灯光实装) | **已闭合**<br>1080p 真 GPU 稳态 `0.29 ms`（≤0.35 ms）/ 8 光源全动态重建 `0.74 ms`（≤1.40 ms）；本影衰减 `96.1%`、45° 接缝 `0.00%`、静景缓存 `100%`（`577/577`）、A5 闲置 `0 B`；回归全 PASS；Bistro 1080p 实拍 5 工况 0 错（`.local/validation/local-vsm-post/lv1/`） | `777a010b` |
| **Card 2 · `PP1`**<br>统一 `PostProcessStack` + L0 Uber Present + L1 物理泛光与光学镜头光晕 | `LV1` | 建立 `Scene.postProcess` 统一配置栈；升级 `DisplayColorGrading`（Filament 全量调色 + AgX + `.cube` 3D LUT 烘焙）；重构 `SurfacePresentPass` 为单一 `128 B` UBO Uber Pass（CA + 防双锐化 RCAS + Bloom/LensDirt + `cos⁴` Vignette + `32³` LUT + FilmGrain + BlueNoise Dither）；升级 `BloomPass` 为 Jimenez 13-tap 抗闪烁金字塔（Scatter/Additive + LensDirt + 无人工星芒光学散景鬼影）（[设计 §4](../design/eengine-local-vsm-and-post-process-2026-12.md)） | [`PP1` 卡](#pp1统一-postprocessstack--l0-uber-present--l1-物理泛光与光学镜头光晕) | **已闭合**<br>1080p 真 GPU Bloom `0.211 ms`（≤0.32 ms）/ Bloom+Flare `0.372 ms`（≤0.48 ms）/ Uber Present 全开 `0.308 ms`（≤0.35 ms）；Karis 闪烁方差降 `97.35%`、Scatter 黑场漂移 `0.0000`、`.cube` 均值误差 `0.435/255`、A5 `0 Pass`；`multi-view` PASS；Bistro 1080p 4 工况 0 错（`.local/validation/local-vsm-post/pp1/`） | `738fd32b` |
| **Card 3 · `PP2`**<br>L3 多光源接触阴影（BendSSS）+ L3 UE5 局部曝光与清晰度 | `PP1` | 将 `BendScreenSpaceShadowsPass` 提权至 `render/lighting/` 并扩展至 Directional Sun + Top 1–4 Hero Local Lights（L2 驻留半分辨率深度 + 4 层 `2d-array` 掩码 + 物理距离淡出，单次 `textureLoad` 接入 `NativeSurface` `@binding(26)`）；完整实现 UE5 `64×36×32` 3D Bilateral Grid Local Exposure & Clarity 并零拷贝融进 `SurfacePresentPass` `@binding(10)`（[设计 §5](../design/eengine-local-vsm-and-post-process-2026-12.md)） | [`PP2` 卡](#pp2l3-多光源接触阴影bendsss--l3-ue5-局部曝光与清晰度) | **已闭合**<br>1080p 真 GPU BendSSS Sun+4Local `0.5105 ms`（≤0.55 ms）/ LocalExposure `0.0781 ms`（≤0.22 ms）；4 局部光源层全 `shadow=0/lit=1`、高反差暗部 `0.125→0.2467` / 高光 `0.9511→0.8384`、硬边 Halo `0.0000`、A5 闲置 `0 Pass`；回归全 PASS；Bistro 1080p 4 工况 0 错（`.local/validation/local-vsm-post/pp2/`） | `b02ddb57` |
| **Card 4 · `PP3`**<br>L2 物理光圈景深（Diaphragm DoF）+ L2 速度场运动模糊（McGuire） | `PP2` | Post-FSR3 输出域完整实现 UE5 *Diaphragm DoF*（物理薄透镜有符号 CoC、Karis 预滤波、TileMax/Dilate 焦内早退、半分辨率 LDS 多边形光圈 + IGN 径向分层分离近/远景 Gather、防前景溢色全分辨率合成）与 McGuire 2012/2014 运动模糊（复用 `NativeTemporalSeed` 速度场 → 融合 1/4 分辨率缓存+TileMax → `NeighborMax` 均匀速度分类 → 深度感知中心对称变长重建）（[设计 §6](../design/eengine-local-vsm-and-post-process-2026-12.md)） | [`PP3` 卡](#pp3l2-物理光圈景深diaphragm-dof--l2-速度场运动模糊mcguire) | **已闭合**<br>1080p 真 GPU DoF Balanced `0.4791 ms`（≤0.65 ms）/ Worst `0.7209 ms`（≤1.10 ms）、MotionBlur Full `0.2560 ms`（≤0.42 ms）/ Static `0.2086 ms`；焦面 PSNR `86.66 dB`、背景渗色 `0.00000`、六边形对比度 `6.2×`、静柱渗色 `0.00000`、FSR3 `0.75×` 缩放 `0` 渗色、A5 `0 Pass`；5 项全栈回归 PASS；Bistro 1080p 4 工况 0 错（`.local/validation/local-vsm-post/pp3/`） | `cd6297ce` |

**跨模块锚点**（[设计 §1.3](../design/eengine-local-vsm-and-post-process-2026-12.md)）：**P1** 物理分辨率域硬序（`Internal` 阴影/接触阴影 → `FSR3/TAA` → `DoF` → `MotionBlur` → `Radiometry` → `LocalExposure` → `Bloom` → `Uber Present`）、**P2** 线性 Rec.2020 预曝光能量契约、**P3** A5 严格关闭 `0 Pass / 0 B`、**P4** 单帧提交零 GPU→CPU 回读、**P5** 无双轨桥与零 PSO 爆炸。任何模块欲改锚点必须先停问。

## 实施红线与验证纪律（四张卡强制适用）

- **拒绝算法简化与假绿测试**：所有核心算法严格按设计 §8 对标业界 AAA 完整方程实现，不得以盒滤/高斯模糊代替 Diaphragm DoF、不得以全局 Gamma 代替 3D Bilateral Grid Local Exposure、不得以单向盲采代替 McGuire 深度感知运动模糊。
- **GPU Timestamp 实测硬门**：所有耗时指标必须以真实 WebGPU `GPUQuerySet("timestamp")` 在 1920×1080 采证，禁止用 JS CPU 耗时替代 GPU 耗时；GPU 任务严格串行执行。
- **单测范围约束（根 `AGENTS.md` 第 6 条）**：施工中与闭合时**严禁**运行 `npm test`、`npm run test:node`、`check:unit` 或通配测试；只逐个点名运行与本卡直接相关的合同测试 `node tools/test-node.mjs --strict <具体文件>` 与本卡及回归点名 GPU Oracle。
- **原始证据归档**：每卡验收产物落盘至 `.local/validation/local-vsm-post/<模块>/`（含 JSON 计时报告与 Bistro 1080p 前后对照图），闭合后仅更新本页模块表与[日志](local-vsm-and-post-process-log.md)，达到出口条件后以中文提交（每卡 1–3 个连贯提交），不越界自动开启下一卡。

---

## 模块卡

### LV1：方案 A · Local Light VSM 与 Bistro 局部灯光实装

- **目标**：打通端到端 GPU-Driven 局部光源虚拟阴影贴图（PointLight 6 面立方体 + SpotLight 1 面透视），复用现有 `VsmResources.atlasDepth` 与 `VsmGeometryRaster`，实现静态/动态双层页缓存、接收者按需分配与 Castano-13 PCF / Jimenez-14 PCSS 物理软阴影，并在 Bistro 酒馆中实装夜晚/黄昏真实街灯与室内灯光。
- **范围**：
  - **可改**：
    - ABI 与数据结构：`engine/src/gpu/FinalPixelAbi.ts`、`engine/src/gpu/GpuVsmProjectionAbi.ts`、`engine/src/gpu/LightDatabase.ts`、新增 `engine/src/gpu/GpuLocalVsmAbi.ts`；
    - VSM 生产链：`engine/src/render/vsm/{VsmCapabilities, VsmResources, VsmGeometryRaster, VsmAtlasRasterPass, VsmSettings}.ts`、新增 `engine/src/render/vsm/{LocalVsmDirector, LocalVsmResources, VsmLocalDemandPass, VsmLocalAllocatePass, VsmLocalAtlasRasterPass}.ts`；
    - WGSL 着色器：`engine/src/shaders/vsm/{vsm_sampling, vsm_atlas_raster}.ts`、新增 `engine/src/shaders/vsm/{vsm_local_page_table, vsm_local_demand, vsm_local_allocate, vsm_local_sampling}.ts`、`engine/src/shaders/native/{native_local_lighting, native_surface}.ts`；
    - 发布与管线集成：`engine/src/render/lighting/FinalPixelLightingPublication.ts`、`engine/src/render/surface/NativeSurface.ts`、`engine/src/render/program/{FrameProgram, FrameProgramLowering, FrameProgramBindings}.ts`、`engine/src/render/pipeline/RendererCore.ts`、`engine/src/render/environment/FogView.ts`（可选 Froxel 局部光 1-tap 阴影接入）；
    - Bistro 展示场与验证：`examples/integrated/bistro-texture-compression/{main, panel}.ts`、新增合同测试 `engine/tests/contract/local-vsm.test.mjs`、新增真 GPU Oracle `engine/tests/oracle/local-vsm-gpu.mjs` 与 `tools/gpu-oracle/registry.mjs`。
  - **只读复用**：`PackedVisibilityPass`、`ShadowGeometryWork`、`ShadowDirtyDomain`、`GpuLocalLightWork` 3D Cluster 列表、`FrameGraph`。
  - **禁止改动**：OEGPACK / cooker 资产格式；Sun VSM 现役公开行为与既有 Sun VSM 回归口径；不在本卡改 `BloomPass` / `SurfacePresentPass`（留给 `PP1`）。
- **前置**：无（当前工作树清洁，已在最新 `master` 基线）。
- **检查点与集中验收**：
  - 施工快检：`npx tsc --noEmit -p engine`、`npx tsc --noEmit -p examples`、`npm --prefix engine run build:test`、点名 `node tools/test-node.mjs --strict engine/tests/contract/local-vsm.test.mjs`。
  - 集中验收（全部硬门全绿方可提交）：
    1. **合同单测**：`local-vsm.test.mjs` + 直接关联现有 VSM / FinalPixel / LightDatabase 合同测试点名全绿；`style-guard` 0 告警。
    2. **真 GPU Oracle（`local-vsm-gpu.mjs`，串行）**：
       - PointLight 6 面交缝连续性检查（跨越 `+X/+Z` 等立方体边缝无亮线/暗缝漏光，最大亮度跳变 `< 2%`）；
       - SpotLight 透视投影与 Alpha-Tested 镂空遮挡物（栅栏/叶片）正确投射镂空阴影；
       - 静态缓存硬门：静止相机 + 静止 8 盏 Point/Spot 光源场景下，第 3 帧起 `dirtyPages === 0`、`rasterTriangles === 0`；
       - 动态标脏硬门：移动 1 个遮挡物或 1 盏灯时，仅相关虚拟页标脏重绘（静态无关光源缓存命中率保持 `100%`）；
       - 溢出降级硬门：强制压力测试超过物理槽配额（`> 1,024` 需求页）时，自动回退粗 Mip 无 NaN/无全屏漏光，且 `overflowCount` 准确上报；
       - A5 零开销硬门：全部局部光关闭阴影时，`0 Pass / 0 B` Local VSM 分配；
       - 1080p GPU Timestamp：稳态缓存帧 `≤ 0.35 ms`，全动态重绘帧 `≤ 1.40 ms`。
    3. **回归 GPU Oracle（串行）**：既有 Sun VSM / `multi-view` / `volumetric-fog-w2` 回归无退化。
    4. **Bistro 1080p 实景目视验收**：导出机位 B1（夜景主街街灯）与 B2（露天餐桌近景 PCF vs PCSS）前后对照图至 `.local/validation/local-vsm-post/lv1/`，肉眼确认无阴影痤疮、无 Peter-Panning、VG 建筑与镂空栏杆阴影锐利自然、静态帧缓存命中 `100%`。
- **中断恢复**：检查 `git status` 与 `.local/validation/local-vsm-post/lv1/`，按「ABI → Demand/Allocate → Raster → NativeSurface 采样 → Bistro 实装 → 集中验收」顺序续做。
- **停问条件**：若发现 `VsmGeometryRaster` 透视裁剪需修改核心 `ShadowGeometryWork` 外部契约，或 3 轮调优后稳态耗时仍超 `0.35 ms`，停下附实测数据与对比方案请示。

---

### PP1：统一 `PostProcessStack` + L0 Uber Present + L1 物理泛光与光学镜头光晕

- **目标**：构建统一声明式 `Scene.postProcess` 架构；将 `SurfacePresentPass` 重构为单 Pass 零额外带宽 Uber Present（全量 Filament 调色 + AgX + `.cube` 3D LUT + CA + 防双锐化 RCAS + Energy-Conserving Bloom/LensDirt + `cos⁴` Vignette + FilmGrain + BlueNoise Dither）；将 `BloomPass` 升级为完整 Jimenez 2014 13-tap 抗闪烁金字塔与无人工星芒的随相机光学散景鬼影。
- **范围**：
  - **可改**：
    - 统一设置与 `.cube` 解析：新增 `engine/src/render/post/{PostProcessSettings, CubeLutParser, BlueNoiseDither}.ts`、`engine/src/scene/Scene.ts`、`engine/src/index.ts`；
    - L0 调色与 Uber Present：`engine/src/render/surface/{DisplayColorGrading, SurfacePresentPass}.ts`；
    - L1 物理泛光与光晕：`engine/src/render/passes/BloomPass.ts`（或迁至 `engine/src/render/post/BloomPass.ts` 并保留必要导出）；
    - 管线连接：`engine/src/render/program/{FrameProgram, FrameProgramLowering}.ts`、`engine/src/render/pipeline/RendererCore.ts`；
    - Bistro 与验证：`examples/integrated/bistro-texture-compression/{main, panel}.ts`（新增电影后处理调色/泛光/暗角/色散/颗粒/ToneMapper 切换与预设面板）、新增 `engine/tests/contract/post-process-l0-l1.test.mjs`、`engine/tests/oracle/post-process-l0-l1-gpu.mjs` 与 `tools/gpu-oracle/registry.mjs`。
  - **只读复用**：`GpuRadiometryPass`、`NativeTAA` / `FSR3`、`Local Light VSM`、`FrameGraph`。
  - **禁止改动**：不在本卡修改 `NativeSurface` 或 VSM；不提前实现 Local Exposure / DoF / Motion Blur（分别留给 `PP2` / `PP3`）。
- **前置**：`LV1` 闭合提交。
- **检查点与集中验收**：
  - 集中验收（硬门全绿方可提交）：
    1. **合同单测**：`post-process-l0-l1.test.mjs`（覆盖 `.cube` 17/33 尺寸解析与四面体插值精度、AgX/GT7/ACES/Neutral 单调性与高光去饱和、Filament 白平衡/CDL/SMH/ChannelMixer 数值一致性、FSR3 下自动关闭 Present RCAS 防双锐化）+ 直接关联 Present/Bloom 旧合同测试点名全绿；`style-guard` 0 告警。
    2. **真 GPU Oracle（`post-process-l0-l1-gpu.mjs`，串行）**：
       - Jimenez 13-tap + Karis Average 抗闪烁测试：亚像素单点高光抖动 16 帧能量方差较旧 4-tap 显著下降（`≥ 60%` 降幅），零 NaN/Inf；
       - Energy-Conserving Scatter 能量守恒测试：高光泛光不抬高纯黑区域基准（黑场漂移 `< 0.002`）；
       - `.cube` 3D LUT 端到端真 GPU 采样误差 `< 1.5 / 255`（相对 CPU 四面体参考）；
       - Blue-Noise Triangular-PDF Dithering：暗部 8-bit 线性渐变带量化阶梯最大相邻误差消除；
       - A5 零开销硬门：关闭 Bloom 与 LensFlare 时 `0 Pass / 0 B`；
       - 1080p GPU Timestamp：Uber Present 全开 `≤ 0.35 ms`（基础 `≤ 0.28 ms`）；Bloom `≤ 0.32 ms`（含光学 LensFlare `≤ 0.48 ms`）。
    3. **Bistro 1080p 实景目视验收**：导出机位 B1（GT7 vs AgX 暖色街灯对比、Bloom Scatter + Lens Dirt + 光学散景鬼影、零星芒、电影调色预设对比）至 `.local/validation/local-vsm-post/pp1/`。
- **中断恢复**：按「PostProcessSettings + CubeLutParser → DisplayColorGrading + AgX → Uber SurfacePresentPass → Jimenez 13-tap BloomPass + Optical Flare → Bistro UI → 集中验收」续做。
- **停问条件**：若发现外部调用方强依赖旧 `RendererCore` 私有方法且无法无损迁移，或 1080p Uber Present / Bloom 经 3 轮优化仍超预算，停问。

---

### PP2：L3 多光源接触阴影（BendSSS）+ L3 UE5 局部曝光与清晰度

- **目标**：将现有 `BendScreenSpaceShadowsPass` 推广为通用照明服务并扩展支持 Directional Sun + Top 1–4 Hero Local Lights（`rgba8unorm` 掩码 + 物理厚度/距离淡出，零循环接入 `NativeSurface`）；完整落地 UE5 `64×36×32` 3D Bilateral Grid Local Exposure & Clarity 并零拷贝融进 `SurfacePresentPass`。
- **范围**：
  - **可改**：
    - 接触阴影：`engine/src/render/foliage/BendScreenSpaceShadowsPass.ts` → 提权至 `engine/src/render/lighting/BendScreenSpaceShadowsPass.ts`（保留必要重导出）、`engine/src/shaders/foliage/bend_sss.ts`（扩展透视本地光距离淡出与物理厚度模式及 `rgba8unorm` 4 通道输出）、`engine/src/shaders/native/{native_local_lighting, native_surface}.ts`、`engine/src/render/surface/NativeSurface.ts`、`engine/src/scene/Scene.ts`；
    - 局部曝光：新增 `engine/src/render/post/LocalExposurePass.ts` 与 `engine/src/shaders/post/local_exposure.ts`、`engine/src/render/surface/SurfacePresentPass.ts`（接入 1 次 3D 双边格网三线性采样与 Clarity 增益）；
    - 管线连接与 Bistro：`engine/src/render/program/{FrameProgram, FrameProgramLowering, FrameProgramBindings}.ts`、`engine/src/render/pipeline/RendererCore.ts`、`examples/integrated/bistro-texture-compression/{main, panel}.ts`、新增 `engine/tests/contract/contact-shadow-local-exposure.test.mjs`、`engine/tests/oracle/post-process-l3-gpu.mjs`、`tools/gpu-oracle/registry.mjs`。
  - **只读复用**：`Local Light VSM`、`OpaqueDirectionalLightPass`、`GroundCoverPass`、`GpuRadiometryPass`、`BloomPass`。
  - **禁止改动**：不破坏 `NativeSurface` 采样纹理协商上限（全开 ≤ 19，VT 场景 ≤ 16）与零 PSO 爆炸（P5）；不提前实现 DoF / Motion Blur。
- **前置**：`PP1` 闭合提交。
- **检查点与集中验收**：
  - 集中验收（硬门全绿方可提交）：
    1. **合同单测**：`contact-shadow-local-exposure.test.mjs`（Hero Local Light Top-4 筛选排序与背向/视锥保护、`LocalExposure` 双边格网参数边界与对数亮度映射精度、`NativeSurface` 绑定槽数量断言）+ `GroundCover` / `BendSSS` 既有合同测试点名全绿；`style-guard` 0 告警。
    2. **真 GPU Oracle（`post-process-l3-gpu.mjs`，串行）**：
       - 多光源 BendSSS：验证 PointLight / SpotLight 下薄桌面小物体（杯脚/柱脚）产生精确接触阴影且远超 `localMaxDistance` 平滑淡出至 `1.0`，零浮空伪影；
       - UE5 3D Bilateral Grid Local Exposure：合成暗门廊（`0.02` 亮度）+ 亮室外（`12.0` 亮度）高反差测试图，验证暗部可读性显著提升、高光不过曝、**门框硬边两侧 4 px 内无反向光晕过冲（Halo Overshoot `< 3%`）**；Clarity 提升纹理高频局部方差而不漂移整体中灰；
       - A5 零开销硬门：关闭 Local Contact Shadows 与 Local Exposure 时均严格 `0 Pass / 0 B`；
       - 1080p GPU Timestamp：Sun + 4 Hero Local BendSSS `≤ 0.42 ms`；Local Exposure 3D Grid 完整管线 `≤ 0.18 ms`（显存 `≤ 0.60 MiB`）。
    3. **Bistro 1080p 实景目视验收**：导出机位 B2（餐桌小物体接触阴影 On/Off 局部放大对比）与 B3（暗门廊看亮街 Local Exposure On/Off 对比，重点检查门框边缘零 Halo）至 `.local/validation/local-vsm-post/pp2/`。
- **中断恢复**：按「BendSSS 提权与 4 通道局部光扩展 → NativeSurface 单次读接入 → 3D Bilateral Grid LocalExposurePass → SurfacePresentPass 融合 → Bistro UI → 集中验收」续做。
- **停问条件**：若发现 strict-16 纹理受限环境下同时开启 GI + AO + Local VSM + Local Contact Shadows 超出材质槽预期需要改动 `TextureBindingSet` 策略，停问。

---

### PP3：L2 物理光圈景深（Diaphragm DoF）+ L2 速度场运动模糊（McGuire）

- **目标**：在 Post-FSR3 输出分辨率域完整落地电影级空间后处理双柱——UE5 *Diaphragm DoF*（物理薄透镜分离近/远景多边形光圈散景）与 McGuire 2012/2014 速度场运动模糊（复用 `NativeTemporalSeed`，深度感知中心对称重建），完成全工作线 Bistro 电影模式全栈收口。
- **范围**：
  - **可改**：
    - 景深：新增 `engine/src/render/post/DepthOfFieldPass.ts` 与 `engine/src/shaders/post/depth_of_field.ts`；
    - 运动模糊：新增 `engine/src/render/post/MotionBlurPass.ts` 与 `engine/src/shaders/post/motion_blur.ts`；
    - 管线连接与 Bistro：`engine/src/render/program/{FrameProgram, FrameProgramLowering}.ts`、`engine/src/render/pipeline/RendererCore.ts`、`examples/integrated/bistro-texture-compression/{main, panel}.ts`（新增相机焦距/光圈/自动对焦/光圈叶片数 + 快门角度/最大模糊半径控制与电影运镜预设）、新增 `engine/tests/contract/post-process-l2.test.mjs`、`engine/tests/oracle/post-process-l2-gpu.mjs`、`tools/gpu-oracle/registry.mjs`。
  - **只读复用**：`NativeTemporalSeed`（`rg32uint` + `TEMPORAL_SEED_CODEC_WGSL`）、`PackedVisibilityPass`（Reverse-Z `sceneDepth`）、`FSR3 / NativeTAA`、`BloomPass`、`LocalExposurePass`、`SurfacePresentPass`。
  - **禁止改动**：不得将 DoF 或 Motion Blur 错置于 FSR3/TAA 之前（锚点 P1）；不得篡改 `NativeTemporalSeed` 现役打包格式。
- **前置**：`PP2` 闭合提交。
- **检查点与集中验收**：
  - 集中验收（硬门全绿方可提交）：
    1. **合同单测**：`post-process-l2.test.mjs`（物理薄透镜 CoC 方程在 `Z = focusDistance` 精确为 `0`、前景 `< 0`、远景 `> 0`、多边形光圈叶片映射面积保真、McGuire 快门速度换算与 Tile 网格尺寸对齐）；`style-guard` 0 告警。
    2. **真 GPU Oracle（`post-process-l2-gpu.mjs`，串行）**：
       - Diaphragm DoF 焦平面保真度：对焦物体区域与无 DoF 图像 PSNR `≥ 48 dB`（全分辨率零软化）；
       - 防背景渗色硬门：极亮背景在锐利前景暗物体后方大光圈虚化时，前景边缘内侧 `2 px` 渗色增量 `< 1%`；
       - 前景自然外溢硬门：近景虚化物体在锐利背景上呈现平滑半透明光晕过渡而非硬裁切边；
       - 多边形光圈验证：6 叶片光圈下点光源散景呈清晰六边形轮廓；
       - McGuire Motion Blur 方向与防渗色硬门：高速移动前景块在静止背景前运动时，轨迹长度与速度向量误差 `< 1.5 px`、背景静止柱体边缘无错误反向光晕；静止镜头触发 Tile 早退耗时 `≤ 0.10 ms`；
       - FSR3（`renderScale = 0.75`）+ Native TAA（`renderScale = 1.0`）双模式全绿（零深度映射错位、零时域重影）；
       - A5 零开销硬门：关闭 DoF / Motion Blur 各自严格 `0 Pass / 0 B`；
       - 1080p GPU Timestamp：DoF Balanced `≤ 0.65 ms`（全屏 `f/1.4` `≤ 1.10 ms`）；Motion Blur 静止 `≤ 0.08 ms` / 高速全屏 `≤ 0.42 ms`；**全栈联合稳态（`LV1 + PP1 + PP2 + PP3` 全开）`≤ 2.50 ms`**。
    3. **Bistro 1080p 全栈电影实景验收**：导出全部 4 机位（B1 夜景街灯全开、B2 餐桌大光圈散景+接触阴影、B3 暗门廊局部曝光、B4 绕柱甩镜运动模糊）至 `.local/validation/local-vsm-post/pp3/`，并补齐汇总实测记录至 `docs/performance/`。
- **中断恢复**：按「DepthOfFieldPass（Setup/Tile/Gather/PostFilter/Recombine）→ MotionBlurPass（TileMax/NeighborMax/Gather）→ FrameProgramLowering P1 串联 → Bistro 相机光学控制 → 全栈联合集中验收」续做。
- **停问条件**：若 `renderScale = 0.75` FSR3 下半分辨率景深深度映射发现特定斜角硬边需额外输出全分辨率上采样深度 Pass 且显存超出预算，停问附对比数据。
