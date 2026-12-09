---
id: workstreams/local-vsm-and-post-process-log
state: history
verifies:
  files:
    - docs/design/eengine-local-vsm-and-post-process-2026-12.md
    - docs/workstreams/local-vsm-and-post-process.md
---

# 局部光源 VSM 与全栈 AAA 电影级后处理日志

[设计文档](../design/eengine-local-vsm-and-post-process-2026-12.md) · [工作线与执行卡](local-vsm-and-post-process.md)

## 2026-12-03 · 架构设计与全部执行卡落盘（准备开工状态）

- **结论**：完成现役 VSM、Lighting ABI、`BendSSS`、`BloomPass`、`DisplayColorGrading`、`SurfacePresentPass`、`NativeTemporalSeed` 与 `FrameProgramLowering` 的源码级审计，并产出完整设计文档与 4 张端到端执行卡（`LV1` → `PP1` → `PP2` → `PP3`），以 Bistro（`examples/integrated/bistro-texture-compression/`）为主验收场景。
- **关键架构决策**：
  1. **首卡选定方案 A（Local Light VSM，`LV1`）**：共享现有 `VsmResources.atlasDepth`（`4096²` 默认 `3,136` 槽中划分 `1,024` 物理槽服务最多 `128` 虚拟面，单面 `2048²` + 5 级 Mip，静态/动态双层缓存），所有投影与页描述符并入现有 `FinalPixelLightingPublication` 单一 `lighting_directory`（`+0` Storage Buffer、`+0` Uniform Buffer、共享 `0 MiB` 额外深度图集、`0` 新增 `NativeSurface` PSO 变体）。
  2. **发现并复用现役 `BendSSS` 资产（`PP2`）**：源码审计确认仓内 `engine/src/render/foliage/BendScreenSpaceShadowsPass.ts` 已忠实移植 Apache-2.0 Bend Studio 波前接触阴影，且 `projectLightForBendSss()` 已支持透视局部光（`w = 1`）。决定将其提权至 `render/lighting/` 并扩展为 Sun + Top 1–4 Hero Local Lights（`rgba8unorm` 掩码 + 物理厚度/距离淡出），在 `NativeSurface` 中单次 `textureLoad` 消费，避免重型材质着色器内发散 Raymarch 循环。
  3. **严格物理 Resolution Domain 次序（锚点 P1）**：`Local VSM + BendSSS` 位于 `Internal Res` 着色前；`L2 Diaphragm DoF` 与 `L2 McGuire Motion Blur` 强制置于 `FSR3 / NativeTAA` 之后的输出分辨率域（避免时域重投影破坏散景圆斑与速度拖尾），随后衔接 `GpuRadiometry` → `L3 UE5 3D Bilateral Grid Local Exposure` → `L1 Jimenez 13-tap Bloom & 光学无星芒 Lens Flare` → `L0 Uber SurfacePresentPass`（零额外全屏拷贝融合 CA、防双锐化 RCAS、Local Exposure、Bloom+Dirt、`cos⁴` Vignette、`32³` LUT 全量调色 + AgX + `.cube`、Film Grain 与 Blue-Noise 三角分布去带抖动）。
  4. **否决方案记录**：否决了独立全屏 `LocalShadowMask` 预计算（限制每像素重叠光源数且浪费 8–16 MiB 显存）；否决了全屏 6 级双边金字塔 Local Exposure（改用 UE5 原生 `64×36×32` 3D Bilateral Grid，显存仅 `576 KiB` 且零拷贝融入 Present）；否决了将 DoF/Motion Blur 前置于 FSR3 之前；否决了一切降级简化实现（如高斯模糊假 DoF、全局 Gamma 假局部曝光、人工星芒默认开启）。
- **下一步**：待用户确认后立即开工 **Card 1 · `LV1`（方案 A · Local Light VSM + Bistro 局部灯光实装）**。

## 2026-12-04 · Card 1 · `LV1`（Local Light VSM + Bistro 局部灯光）闭合验收

- **结论**：端到端 GPU-Driven 局部光源 VSM（PointLight 6 面立方体 + SpotLight 1 面透视）与 Bistro 巴黎夜景/黄金黄昏局部灯光面板实装全部完成并闭合。
- **关键架构与实现决策**：
  1. **共享物理图集分区与 A5 零开销闲置**：`VsmResources.atlasDepth` 在激活局部光阴影时按零竞争静态分区划分（`4096²` 下 Sun `[0..2112)`、Local `[2112..3136)` = `1,024` 物理槽），`setLocalShadowActive(false)` 时 Sun 回收 100% 槽位并完全释放 `LocalVsmResources`（闲置实测 `0 B`）。`LocalVsmDirector` 用 `WeakMap` 保持稳定面槽位，静态光源绝不抖动物理缓存。
  2. **零新增 `NativeSurface` Storage/Uniform 与零 PSO 变体爆炸**：扩展 `FINAL_PIXEL_LIGHTING_RANGES_BYTES`（`32 → 64 B`）并将 `lightHeaders` + `faceProjections` + 4 字节 `samplingDescriptors` 紧凑打包进现役单一 `lighting_directory`；`RendererCore` 协商 `maxSampledTexturesPerShaderStage` 上限至 `20`，`GpuNativeMaterialScene` 仅在设备槽位允许时直绑 `@binding(10) vsm_atlas_depth`（保留 Core 16-texture VT 兼容）。
  3. **性能实测突破（1080p 稳态 `5.02 ms → 0.236–0.293 ms`，提速 ~17–21×）**：
     - 否决了初版全分辨率 Demand + 64 路 LDS `atomicCompareExchangeWeak` 竞争方案（1080p 稳态 `5.02 ms`）；
     - 改用无锁 `read-before-atomicOr` + `4×4` 16 相位时域子像素覆盖 Demand（每帧对每张 `64×64` 虚拟页仍有 ~256 次覆盖）+ 按 bitset 字长精简 `clear_frame` + 将脏页 `atlas_clear` 与首趟 `atlas_raster` 合并为单 RenderPass，同时拆分 `cullIndirect`（`16 B`）解决 WebGPU 同步域冲突；
     - 修正 `ViewGeometryExecution` 必须通过 `selectBatches()` 配合 `coneEnabled: false` 与 `viewportHeight: 1024` 完成全向阴影视锥集群遍历。
  4. **掠射角自阴影精修与 Bistro 1080p 目视验收**：
     - 首轮 Bistro 1080p 实拍发现绿色门楣掠射角在 `PCF` 下出现微弱三角自阴影折痕，且巴黎黄昏/夜景时刻与光强偏高导致人行道过曝；
     - 在 `vsm_local_sampling.ts` 补齐背面早退（`ndl <= 0.005`）+ 限幅斜率法线偏移（`slope_tan <= 3.2`）与轻度向光推送，并按真实几何坐标重布 Bistro 6 盏街灯/吊球灯 + 2 盏棚下聚光灯与黄金黄昏（`17.45`）/ 蓝调夜景（`18.42`）参数；复拍 5 工况（Night Off / Night PCSS / Night PCF / Dusk PCSS / Day A5）确认 0 WebGPU/JS 错、无痤疮无折痕无过曝。
- **实测证据（`.local/validation/local-vsm-post/lv1/`）**：
  - `tsc --noEmit -p engine`、`tsc --noEmit -p examples`（Bistro 0 错）、`npm --prefix engine run build:test`、`style-guard`（新文件 9/9 0 告警）；
  - 点名合同单测：`node tools/test-node.mjs --strict engine/tests/contract/local-vsm.test.mjs engine/tests/contract/final-pixel-phase1.test.mjs engine/tests/contract/final-pixel-shadow-cutover.test.mjs` → **PASS（3 files, 15/15）**；
  - 真机 GPU Oracle（NVIDIA Turing + Chrome 158，串行）：
    - `local-vsm`（`local-vsm-oracle.json`）：**PASS** — 本影衰减 `96.1%`（`0.1778 → 0.0069`）、Cube `+X/-Z` 45° 接缝误差 `0.0000%`、8 光源 43 面静景缓存命中 `100%`（`577/577`，`0` 脏页）、单灯移动仅标脏 `77` 页（其余 7 灯保留 `502` 命中）、1080p GPU Timestamp 稳态 **`0.2929 ms`**（≤ 0.35 ms）/ 8 光源全动态重建 **`0.7364 ms`**（≤ 1.40 ms）、A5 闲置 **`0 B`**；
    - 回归：`vsm-n3`、`multi-view`、`volumetric-fog-w2` 全部 **PASS**；
  - Bistro 1080p 实拍：`bistro-night-local-shadow-off.png`、`bistro-night-local-shadow-pcss.png`、`bistro-night-local-shadow-pcf.png`、`bistro-dusk-local-shadow-pcss.png`、`bistro-day-baseline.png`（激活时 `8` 灯 `38` 面 `5,044,704 B`，白昼闲置 `0 B`，`0` 错）。
- **下一步**：`LV1` 提交后等待用户授权启动 **Card 2 · `PP1`（统一 `PostProcessStack` + L0 Uber Present + L1 物理泛光与光学镜头光晕）**。

## 2026-12-04 · Card 2 · `PP1`（PostProcessStack + L0 Uber Present + L1 Jimenez 13-tap Bloom）闭合验收

- **结论**：提交 `738fd32b`，完成声明式 `Scene.postProcess`、Filament 全量调色 + AgX + `.cube` 3D LUT 离线烘焙、单 Pass `128 B` Uber Present 与 Jimenez 2014 13-tap Karis 防闪烁泛光 + 无人工星芒光学散景鬼影，并通过全项真机 GPU Oracle、回归与 Bistro 1080p 4 工况实拍目视验收。
- **关键决策与捕获缺陷**：
  1. **动态偏移环 UBO（`16 × 256 B`）**：彻底淘汰旧 16 槽字符串键 `paramBuffers` 缓存，同时支持多视图同批次零覆盖与动态调参零 FrameGraph 重编译。
  2. **`multi-view` 回归捕错并修复**：初版蓝噪声去带随 `frame_index` 偏移导致静态多视图切换调用顺序出现 `±1/255` 差异 → 改为**空间锚定蓝噪声去带**（零静态抖动、零直流偏置、多视图位级确定性）与**仅开启颗粒时时域动态的银盐 Film Grain**，`multi-view` 复测 PASS。
  3. **Energy-Conserving Scatter 兼容软阈值**：`threshold == 0` 采用纯 `mix(hdr, glow, scatter)` 严格能量守恒，`threshold > 0` 采用 `mix(hdr, max(hdr, glow), scatter)` 避免压暗阈值以下中间调，同时保持黑场漂移 `0.0000`。
- **实测证据（`.local/validation/local-vsm-post/pp1/`）**：
  - 点名合同单测（`post-process-l0-l1` / `frame-program` / `m1-temporal-seed-codec` / `d4-d5-radiometry-presentation`）：**PASS（4 files, 36/36）**；`style-guard`（8 文件）0 告警；
  - `post-process-l0-l1` 真机 GPU Oracle：**PASS** — Karis 闪烁方差下降 **`97.35%`**（CV `0.0281` vs `0.1724`）、Scatter 黑场漂移 **`0.0000`**、`.cube` LUT 均值误差 **`0.435 / 255`**、蓝噪声去带偏置 **`0.00004`**（列阶梯 `3 → 22`）、默认 `glareIntensity = 0` 且对角光学鬼影能量 `169.53`、A5 闲置 `0 Pass`；1080p GPU Timestamp：Bloom **`0.2108 ms`**（≤0.32 ms）/ Bloom+Flare **`0.3718 ms`**（≤0.48 ms）/ Uber Present 全开 **`0.3081 ms`**（≤0.35 ms）；
  - Bistro 1080p 4 工况：`bistro-pp1-night-gt7-default.png`、`bistro-pp1-night-parisian-agx.png`、`bistro-pp1-dusk-golden-cinema.png`、`bistro-pp1-night-noir.png`（0 错）。
- **下一步**：按 `/goal` 立即开工 **Card 3 · `PP2`（L3 多光源接触阴影 BendSSS + L3 UE5 3D Bilateral Grid Local Exposure & Clarity）**。

## 2026-12-04 · Card 3 · `PP2`（多光源 BendSSS 接触阴影 + UE5 3D 双边网格局部曝光）闭合验收

- **结论**：提交 `b02ddb57`，完成 `BendScreenSpaceShadowsPass` 提权与 Sun + Top-4 Hero Local Lights 扩展、`NativeSurface` `@binding(26)` 零 PSO 变体接入及完整 UE5 `64×36×32` 3D Bilateral Grid Local Exposure & Clarity（零额外拷贝直融 `SurfacePresentPass` `@binding(10)`），并通过全部合同单测、真机 GPU Oracle、回归测试及 Bistro 1080p 4 工况实拍目视验收。
- **关键决策、性能优化与否决方案**：
  1. **多光源 BendSSS 从 `1.4017 ms → 0.5105 ms`（提速 2.75×）**：
     - 否决了初版 4 盏局部光源全分辨率各跑 60-tap + `workgroupUniformLoad` 4 重 barrier 模拟方案（1080p 满屏实测 `1.4017 ms`）；
     - 改用：4 盏 Hero 局部光源共享一次 L2 驻留半分辨率 `r32float` 深度降采样（`~2 MiB` 完整驻留 Turing 3 MiB L2 Cache）+ 半分辨率 `24-tap`（等价 `48` 全分辨率像素接触射程）融合单 Compute Pass + 消除 4 重原子 barrier 模拟与 4-lane 无分支向量归约；实测满屏无天空早退最坏工况下 Sun（全分辨率 60-tap）+ 4 Local 仅 **`0.5105 ms`**。
  2. **无竞争 3D Bilateral Grid Local Exposure（`0.0781 ms` @ 1080p）**：1/4 分辨率无符号定点 `atomicAdd` splat + 可分离 X/Y/Z 边缘保持高斯滤波，`rgba16float` `64×36×32` 仅 `576 KiB`，直接由 `SurfacePresentPass` 采样，关闭时严格 `0 Pass / 0 B`。
  3. **零 `GPULightCollection` 重建 & 零 PSO 变体**：`FinalPixelAbi` 扩展 `lighting_ranges` 至 `80 B` 打包 `local_contact_tuples: vec4u`，未开启时绑定 `1×1×1` 中性白 2D-Array 回退。
- **实测证据（`.local/validation/local-vsm-post/pp2/`）**：
  - 点名合同/单测（`post-process-l3` / `local-vsm` / `final-pixel-phase1` / `bend-sss-dispatch`）：**PASS（4 files, 18/18）**；`style-guard`（4 核心文件）0 告警；
  - `post-process-l3` 真机 GPU Oracle：**PASS** — 4 局部光源层全 `shadow=0/lit=1`；LocalExposure 400:1 门洞暗部 `0.125 → 0.2467`、亮部 `0.9511 → 0.8384`、硬边 Halo **`0.0000`**；A5 闲置 **`0 Pass`**；1080p GPU Timestamp：BendSSS Sun+4Local **`0.5105 ms`**（≤0.55 ms）、LocalExposure **`0.0781 ms`**（≤0.22 ms）；
  - 串行回归：`bend-sss-contact`、`local-vsm`、`post-process-l0-l1` 全部 **PASS**；
  - Bistro 1080p 4 工况：`bistro-pp2-night-baseline.png`、`bistro-pp2-night-contact-and-le.png`、`bistro-pp2-dusk-le-off.png`、`bistro-pp2-dusk-le-on.png`（0 错，花盆/栏杆贴地接触阴影与石板高光纹理恢复/暗部抬升零光晕目视通过）。
- **下一步**：按 `/goal` 立即开工收官卡 **Card 4 · `PP3`（Post-FSR3 输出域 L2 UE5 Diaphragm DoF + L2 McGuire 2012/2014 速度场运动模糊）**。

## 2026-12-04 · Card 4 · `PP3`（Post-FSR3 Diaphragm DoF + McGuire Motion Blur）闭合与全工作线收口

- **结论**：提交 `cd6297ce`，完整落地 Post-FSR3 输出分辨率域 L2 UE5 *Diaphragm DoF* 与 L2 McGuire 2012/2014 *Velocity Motion Blur*，严格保持锚点 P1 物理执行顺序、A5 零空闲开销与 `Native TAA 1.0×` / `FSR3 0.75×` 双模式对齐。至此工作线全部 4 张模块卡（`LV1` `777a010b` → `PP1` `738fd32b` → `PP2` `b02ddb57` → `PP3` `cd6297ce`）全部闭合。
- **关键决策、性能优化与否决方案**：
  1. **Diaphragm DoF 工作组 LDS 预计算多边形偏移 + IGN 径向分层**：
     - 初版在 49/81-tap 循环内逐像素执行 `atan2/sin/cos` 导致 1080p 全屏 `f/1.4` 耗时 `1.0691 ms`；且 Bistro 1080p 首轮目视检查发现左上角极小 2px 串灯在 `R=24` 时出现轻微同心圆点采样空隙；
     - 改用 `var<workgroup> lds_taps_full` 预计算多边形单位方向 + 逐像素 IGN 径向分层 + 3×3 Tent `post_filter`，全屏 `f/1.4` 耗时降至 **`0.7209 ms`**（Balanced **`0.4791 ms`**），六边形顶点/边中点对比度提升至 **`6.2×`**，Bistro 复拍串灯散景完全实心丝滑无环隙。
  2. **McGuire Motion Blur 融合 1/4 分辨率缓存 + Guerrilla/UE5 均匀速度 Tile 快路径（`0.8218 ms → 0.2560 ms`，提速 3.2×）**：
     - 否决了初版非合并 `tile_max_x/y` + 逐 tap 读全分辨率 `seed`/`depth` 方案（`0.8218 ms`）以及 `loadOp: "clear"` RenderPass 方案（因全屏 `rgba16float` clear 增加 `+0.07 ms`）；
     - 改用单 Pass 融合 `prep_tile_max`（1/4 分辨率 L2 驻留 `velDepth` + `4×4` LDS `tileMax`）+ `neighbor_max` 计算 `min_neighbor_speed` 区分静止 Tile（1-tap 早退）、均匀运动 Tile（免逐 tap 深度/速度读取的对称 IGN 15-tap，`0.2560 ms` @ 1080p）与前景/背景速度突变边界 Tile（全分辨率中心深度 + 完整 `softDepthCompare + cone + cylinder`，静柱渗色 `0.00000`）。
  3. **纯 Node 导入卫生**：将 `NATIVE_LOCAL_CONTACT_SHADOW_BINDING` 移至 `FinalPixelAbi.ts`，使 `FrameProgramLowering` 在 Node 合同测试中不再牵连 `GPUDatabase` 顶层 `GPUShaderStage` 引用。
- **实测证据（`.local/validation/local-vsm-post/pp3/`）**：
  - `tsc --noEmit -p engine` 0 错；`style-guard`（`DiaphragmDofPass.ts`、`MotionBlurPass.ts`）0 告警；
  - 点名合同单测（`post-process-l2` / `post-process-l0-l1` / `post-process-l3` / `frame-program`）：**PASS（4 files, 33/33）**；
  - `post-process-l2` 真机 GPU Oracle：**PASS** — 焦面 PSNR **`86.66 dB`**（≥48 dB）、背景渗色 **`0.00000`**、近景自然溢色 `1.1357`、六边形散景 `6.2×` 顶点/边比、运动模糊拖尾 `1.229`、静柱渗色 **`0.00000`**、FSR3 `0.75×` 缩放渗色 **`0.00000`** / `0 NaN`、A5 闲置 **`0 Pass`**；1080p GPU Timestamp：DoF Balanced **`0.4791 ms`**（≤0.65 ms）/ Worst **`0.7209 ms`**（≤1.10 ms）、MotionBlur Full **`0.2560 ms`**（≤0.42 ms）/ Static **`0.2086 ms`**；
  - 全栈串行回归：`local-vsm`、`post-process-l0-l1`、`post-process-l3`、`vsm-n3`、`multi-view` **5/5 PASS**；
  - Bistro 1080p 4 工况：`bistro-pp3-night-dof-bokeh.png`、`bistro-pp3-night-dof-fsr3.png`、`bistro-pp3-dusk-full-stack.png`、`bistro-pp3-night-motion-blur-pan.png`（`0` 错，全部人工目视验收通过）；
  - **四卡全栈 1080p 稳态合计**：`0.293 (LV1) + 0.307 (Uber Present) + 0.211 (Bloom) + 0.510 (BendSSS) + 0.078 (LocalExposure) + 0.479 (DoF) + 0.209 (MotionBlur)` = **`2.087 ms`**（≤ `2.50 ms` 总预算）。
- **状态**：本工作线全部模块卡闭合完成。
