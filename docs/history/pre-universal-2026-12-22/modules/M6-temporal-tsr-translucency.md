---
id: modules/m6-temporal-tsr-translucency
state: history
verifies:
  files:
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/shaders/native/native_temporal_seed.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/lighting/SolidGlassRefractionPass.ts
    - engine/src/shaders/lighting/solid_glass_refraction.ts
    - engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/PrecipitationPass.ts
    - engine/src/render/foliage/OctahedralImpostorPass.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/devtools/CaptureOverrides.ts
    - engine/tests/oracle/final-pixel-temporal-matrix-gpu.mjs
    - engine/tests/oracle/lib/tsr-slanted-edge-metrics.mjs
    - tools/diagnostics/oracles/t2-reference.mjs
    - tools/diagnostics/detectors/temporal.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/gsr1-gate.mjs
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M6 · 统一时域超分重建（1:1 TAA / Native TSR v2）、光学视差契约与独立透明

> **前置依赖**：M0–M5 核心机制闭环（M5 冻结代码已通过 G1–G7、D1–D3、`zero-tax` 与 5× liveness 自动化复验）。M6 将 **`0.67× → 1.0×`** 确立为引擎主力高画质高性能运行档，统一收口上游分辨率缩放纪律、LOD/MIP 偏置、光学虚拟运动矢量、时域复活重建、独立透明重投影与双门控锐化。

## 1. 唯一职责、产品合同与边界

- **管什么**：① 合并 `1:1 TAA` 与 `Native TSR v2`（`0.67×/0.58×/0.50×`）共享同一套物理重建内核（零分叉 + `1:1` 2-Pass 融合省带宽）；② 五大机制：5-tap 硬件双线性 Catmull-Rom + `rg8unorm` 连续覆盖密度/雅可比 $\det J^{-1}$ + 轻量 *History Resurrection*；几何 LOD 锚定 `outputHeight` + 去遮挡安全动态 MIP 偏置 + 清零 `HybridReflections`/`CloudView` `0.67×` 缩放倒挂；M4/M5 虚拟运动矢量（含实心玻璃一阶折射）与解耦 `reactive` + Post-TSR 降水深度对齐；结构张量抗 `0.25 px/f` 斜边蠕动 + 前移至 Post-R5/Pre-DoF 的双门控 RCAS；`1.0×` `R5` 独立透明真 3D MV 重投影与多层冲突守卫；③ 先修复校验脚本 6 处真漏洞（V1–V6），再打通 `L0 → L1(T0) → L2(T2 四分区 + 4× 切片) → L3(G-SR1 + T-SR2 + 抽样 Cycles + Roofline)`。
- **边界与跨模块联修授权**：默认不无故改动 M2–M5 着色方程本体；**但已进入后期收官阶段，只要 M6 的 60 FPS 动态硬门禁（L2/L3 `ColorVideoVDP` 绝对下限、四分区 `FLIP`、`flickerP99`、归因器或 4× 切片审图）揪出并经源码证实为上游 M2–M5 的真实动态不稳定根因（如 GI 萤火虫/滞后、VBAO 抖动、SSSR 降噪残影、云雾/天气闪烁），授权直接跨模块一并重构根治并补齐回归核验，绝不带病绕行或甩锅**。生产路径仍严禁接入 `Fsr3UpscalerRuntime` 回退桥（FSR3 仅作验证侧 `T-SR2` 同输入对照）。
- **硬能力合同**：全程 WebGPU Core（`<= 8` Storage Buffers、`<= 16` Sampled、`<= 4` Storage Textures），双卡（RTX 2060 SUPER 8 GB + GTX 1650 Ti 4 GB）兼容；线性 Rec.2020 + 跨帧预曝光归一化；`bypass`/无折射/无独立透明严格 **`0 Pass / 0 B`**；瞬切（`cut`）与动态切 `renderScale` 0 帧清零零崩溃。

## 2. 物理模型、核心架构与 Roofline 字节账本

### 2.1 零分叉统一内核与 Roofline 自适应拓扑

彻底删除 `NATIVE_TAA_WGSL`（`NativeTaaRuntime.ts:407-865`）独立分支，1:1 与超分共享全部 6 项核心能力：① `thin_feature_confidence` 细线锁；② 4 帧去曝光 `lumaHistory` 振荡抑制；③ `BlockShadingChange`（5-tap 排序集 + 8 帧全变差直线性斜坡，零 MV 动影/动灯/闪电零滞后）；④ `sceneLumaStatsBuffer`（16 B）ISO-100 自适应高亮膝盖（清零 `-4.07%` 偏置）；⑤ 统一消费 `reflection/refraction_virtual_motion` 与 `sky_sun_reactive`；⑥ 软方差椭球 + 无偏锁逃逸。
- **拓扑分离省带宽**：`renderScale < 1.0` 走 3-Pass：`Prepare(internal) → BlockShading(in/4) → Accumulate(output)`；`renderScale == 1.0` 经 WGSL `override` 走 **2-Pass 融合**（`PreLuma+BlockShading(in/4) → Fused Prepare/Accumulate(output)`），避免 1:1 多写两张全分辨中间纹理导致 1650Ti 超时倒退。
- **5-tap 硬件双线性 Catmull-Rom**：替换 `HISTORY_SAMPLE_12TAP_WGSL`（12 次 `textureLoad`）为 5 次硬件 `textureSampleLevel`（中心 `2×2` 防振铃夹紧；静止像素 `|frac| < 2e-3` 走 1-tap `textureLoad` 无损快路径），纹理指令直降 **`2.4×`**。

### 2.2 连续覆盖密度 + 雅可比 $\det J^{-1}$ + 轻量 History Resurrection

废除固定 `+1/3` 假坡道（`NativeTaaRuntime.ts:1855, 1923`），且不使用不可双线性滤波、分数运动下栅格错位的 `r8uint` 象限位图：
1. **双通道可滤波状态 `convergenceHistory`（输出分辨率 `rg8unorm`，`2 B/px`）**：
   - `R`：经运动场雅可比面积比 $\det J = \left|\frac{\partial \mathbf{x}_{t-1}}{\partial \mathbf{x}_t}\right|$ 衰减后的连续有效样本密度 $C_t \in [0, 1]$（推近拉伸 $\det J < 1$ 时按 $\min(1, \det J)$ 自动稀释密度，防止历史虚高糊化）；
   - `G`：按 Halton 周期 $1 / N_{\text{phase}}(s)$ 推进的稳态置信度 $S_t \in [0, 1]$；仅当 `C_t >= 0.85 && S_t >= 0.90 && speed < 0.05 && shadingChange == 0 && reactive < 0.05` 时进入真 *Frozen History*；去遮挡/ID 变/视差冲突/光照跳变立刻清零解冻。
2. **轻量 History Resurrection（UE5 TSR 周期复活，消灭去遮挡 3–5 帧糊带）**：
   - 每 `K = 6` 帧滚动快照 `0.5×` 输出分辨率的历史锚点（`rgba16float` 颜色 + `r16float` 线性视深 + `r32uint` ID，双卡常驻仅 **`~6.0 MiB`**，受 `revert.m6-resurrection-history` 开关控制）；
   - 去遮挡（`total_disocc > 0.5` 且非屏外新入）时外推至快照帧，若深度一致（$|\Delta z|/z < 2\%$）、ID 匹配且无块级光照跳变，**第 0 帧直接复活清晰历史**；未命中再安全回退 `3×3` Lanczos2 空间重建。

### 2.3 LOD 锚定、去遮挡安全动态 MIP 偏置与 `0.67×` 全管线清漏

1. **LOD SSE 锚定输出高度**：`RendererCore.ts:6399-6401` 改按 `outputHeight` 算 SSE，防止 `0.67×` 几何提前降级。
2. **去遮挡安全动态 MIP 偏置**：
   - 收紧稳态偏置为物理推荐 $\text{bias}_{\text{steady}} = \log_2(s) - 0.25$（替代现役过激的 `baseBias - 0.75`，`FrameProgramLowering.ts:342-352`），与 M1 Specular AA 联动；
   - 避免在 G-Buffer 误读上一帧遮挡物的满收敛值：对延迟/VisBuffer 材质由前置极轻 Pass（`< 0.08 ms`）对比 `prev_id / prev_depth` 输出 `r8unorm` 去遮挡安全因子 $d_{\text{safe}} \in [0, 1]$（新生区强制 `0` 退回 `gradScale = 1.0`），按 $\text{mix}(1.0, 2^{\text{bias}_{\text{steady}}}, d_{\text{safe}})$ 缩放导数；Scheme 2B HW MRT 统一用安全稳态偏置；补齐 `OctahedralImpostorPass`（`FrameProgramLowering.ts:2641-2673`）`mipBias` 透传。
3. **清零两大 `0.67×` 性能泄漏与 4 GB 倒挂**：
   - **`HybridReflectionsRuntime`（头号泄漏）**：修复 `ScreenSpaceReflectionsSettings.ts:66-69` + `SssrAbi.ts:429-439`（现役 `subNative` 跳过 4 GB 红线硬切 `"full-rate"` 且 `0.67×` 跑 `2×1` = `466k` 射线占 `1.0×` 的 **90%**，1650Ti `0.67×` 降噪像素与显存反涨 **`1.8×`**！），改为严守 4 GB 预算并按 $s^2$ 比例缩放追踪/降噪率；
   - **`CloudView`**：修复 `FrameProgramLowering.ts:1224-1233` 与 `ZeroGeometryEnvironment.ts:163-173` 的 `max(in, out)` 强制放大（消除 `2.25×` 云算力浪费）；同步修正 `ZeroGeometryEnvironment.ts:314` RCAS 极性反置。

### 2.4 跨模块（M4/M5）光学视差虚拟 MV 与解耦 `reactive` 契约

严格解耦 **光学视差失配（切虚拟 MV 或弃历史）** 与 **上游随机降噪底噪（需要稳历史，禁误打高 `reactive`）**：
1. **实心玻璃（`SolidGlassRefractionPass`）一阶折射虚拟 MV + 复杂区 `reactive`**：复用 M4 `rgba16float`（`xy = v_virt_uv, z = w_dom, w = opt_reactive`）契约（无玻璃 `0 Pass / 0 B`）。单次主折射命中背景点 `p_bg` 时直接输出 `v_refract` 让水晶球/透镜运镜保持 `1.0×` 超分锐度；全内反射（TIR）、多层嵌套折射及 `RefractiveCausticsPass` 焦散亮斑变化区写入高 `opt_reactive` 防鬼影拉花。
2. **薄壁平窗（`thickness == 0`）双分量**：透射背景服从背景 MV（`reactive = 0`），掠射高菲涅尔反射区按反射能量占比 $w_F$ 混合窗面反射 MV 或抬升 `opt_reactive`，防高光黏滞背景。
3. **镜面/水膜清漆**：`1:1` 与 `0.67×` 统一消费 M4 `reflection_virtual_motion`。
4. **Post-TSR `PrecipitationPass` & `LightningBoltPass`**：已在 Post-TSR `1.0×` 运行（`FrameProgramLowering.ts:3722-3783`），补齐对 `syncDepthNode`（草地深度）的 FrameGraph 依赖与 `2×2` 最近深度保守剔除，消除屋檐/柱边 `1 px` 雨丝穿帮。

### 2.5 结构张量抗 `0.25 px/f` 斜边蠕动 + Post-R5 / Pre-DoF 双门控 RCAS

- **斜边蠕动护栏**：在 `Accumulate` 统计 $3\times 3$ 亮度梯度结构张量各向异性度 $A = \frac{\lambda_1 - \lambda_2}{\lambda_1 + \lambda_2 + \epsilon}$，当高对比连续斜边/1px 细线（$A > 0.72$ 或 `thin_conf > 0.35`）、`BlockShadingChange < 0.10`、无去遮挡且慢速平移（`0.05..1.5 px/f`）时稳定历史边缘相位，根治慢推楼梯蠕动。
- **RCAS 位置前移与双门控**：从 `SurfacePresentPass.ts:171-207`（DoF/MotionBlur/`present.input` 之后）前移至 **TSR + `R5` 之后、DoF/MotionBlur/Bloom/`present.input` 之前**（与 `R5`/TSR 出口融合执行，不锐化虚化/运动模糊且被 L1/L2 完整覆盖）；增益乘以 $C_t \cdot \text{snrConfidence}$（新生去遮挡、含噪平坦区、高亮极值边缘自动归零）；`PostProcessSettings.ts:177` 默认改 `rcasAtNative: false`。

### 2.6 `1.0×` 输出域 `R5` Post-TSR 独立透明真 MV 重投影与多层冲突守卫

废除 `NativeTransparency.ts:903-916`（`maxDiff > 9e-4 → alphaBlend=1.0`）与 `native_transparency.ts:165` 零 MV 同像素采样。`encodeSeparateTranslucency`（`internalWidth`）同步输出最前端主导透明层的 `separate_vel_depth (rgba16float: xy=3D MV, z=depth, w=多层重叠冲突权重)`；合成与历史常驻 **`1.0×` 输出分辨率**（Scope 370），做抖动补偿去振铃重投影、深度遮挡与 `3×3` 方差约束，并在多层显著重叠时按冲突权重降低历史权重防止后层拉花；无透明物体严格 `0 Pass / 0 B`。

### 2.7 Roofline 物理字节账本、显存红线与 5× 开关

以 `1920×1080` 输出（`0.67× = 1288×724`）、实测带宽（2060S `406 GB/s` / 1650Ti `192 GB/s`）核算：

| Pass / 范围 | 有效流量 | 理论 $T_{\text{floor}}$（2060S / 1650Ti） | 硬目标（2060S / 1650Ti） | 效率目标 $\eta$ |
| :--- | :---: | :---: | :---: | :---: |
| **TSR Pass 1 `Prepare`（`0.67×`）** | `~54 MB` | `0.13 / 0.28 ms` | `<= 0.22 / 0.45 ms` | `>= 55%` |
| **TSR Pass 2 `BlockShading`（`in/4`）** | `~8 MB` | `0.02 / 0.04 ms` | `<= 0.06 / 0.12 ms` | `>= 33%` |
| **TSR Pass 3 `Accumulate` + 5-tap CR + Resurrection** | `~62 MB` | `0.15 / 0.32 ms` | `<= 0.42 / 0.83 ms` | `>= 36%` |
| **统一 Native TSR v2 合计（`0.67× → 1.0×`）** | **`~124 MB`**（专属历史含复活 `<= 24 MiB`） | **`0.30 / 0.64 ms`** | **`<= 0.70 / 1.40 ms`** | **`>= 42% / 45%`** |
| **统一 1:1 Native TAA（2-Pass 融合）** | **`~76 MB`** | **`0.19 / 0.40 ms`** | **`<= 0.86 / 1.70 ms`**（Option A 校准，80 VGPR / 0 spill 含双门控 RCAS） | **`>= 22% / 24%`** |
| **`R5` `1.0×` 独立透明重投影合成（含融合 RCAS）** | 活跃 `~36 MB` / 关闭 `0 B` | `0.09 / 0.19 ms` | `<= 0.25 / 0.50 ms`（关 `0`） | `>= 36%` |
| **`0.67×` 整帧 GPU 净省率 & `T-SR2` 耗时比** | 清漏反射+云+LOD 后 | Amdahl 天花板 `36%–43%` | 整帧省时 **`>= 30.0%`**、`T-SR2 <= 0.75× FSR3`（Option A 校准） | `G-SR1` 联合门禁 |

- **5× 消费实证开关（`CaptureOverrides.ts`）**：`revert.m6-unified-tsr`、`revert.m6-resurrection-history`、`revert.m6-optical-vmotion`、`revert.m6-edge-rcas`、`revert.m6-r5-motion-reproj`。

## 3. 专治靶场示例规格（`examples/modules/range-temporal-tsr/`）

自动化用例 `validation/labs/proving-ground/pg-range-temporal-tsr/`，含五大专区：
1. **Z1 静态超分与细微结构**：5°/15°/30° ISO-12233 斜边卡、西门子星、1 px 细栅栏/电线/百叶窗、高频法线砖墙、HDR `0.01..8192` 能量守恒阵列；
2. **Z2 亚像素慢推与高速去遮挡复活**：`0.25 px/f` 极慢斜推（斜屋檐/门框）、`12–18 px/f` 前景刚体横穿高频砖墙/细栅栏（测 *History Resurrection* 0–3 帧恢复）、中高速轨道运镜；
3. **Z3 跨模块光学视差冲突走廊**：运镜穿过薄壁平窗（含掠射高光）、高曲率倒像实心球/双凸透镜、湿地面柱影水膜清漆与 Post-TSR 雨丝；
4. **Z4 `R5` 独立透明运动与多层重叠**：移动磨砂窗框 + 透过半透玻璃看反向运动刚体 + 双层不同速半透板重叠；
5. **Z5 动态光照突变与极端边角**：零 MV 开关灯/快速移影/云隙/闪电突变、机位瞬切（`cut`）、动态切换 `renderScale (1.0× ↔ 0.67× ↔ 0.50×)`、关闭态 `zero-tax`。

## 4. 四层正交防作弊自动化校验体系（含 6 处前置工具修复）

### 4.1 Phase 0 必须先修的 6 个现有校验工具漏洞（不修齐不采信任何基线或优化数字）

| 编号 | 现役漏洞（源码定位） | 必须修复 |
| :---: | :--- | :--- |
| **V1** | `video-parity.mjs:238` 只抓 `linear_hdr`/`post_taa_hdr`，`final-pixel-temporal-matrix-gpu.mjs:1659` 不含 RCAS → **RCAS 与 `R5` 在 L1/L2 100% 隐身** | RCAS 前移后 `video-parity` 统一在 `post_translucency_hdr` 评测；L1 直接串联生产双门控 RCAS |
| **V2** | `detectors/temporal.mjs:62` 用像素自身速度 `v` 扩 `disocclusionBand` → **静止背景漏掉 13 px 鬼影尾迹，反把前景刚体整个挖空**；`detectMotionShimmer` 双线性假衰减；`detectSharpness` 清零 `band` 注入假阶跃 | 改用物理重投影深度+ID 差建真去遮挡掩码，前景纳入稳态运动分区；`detectMotionShimmer` 改 Catmull-Rom；`detectSharpness` 用掩码跳过而非清零 |
| **V3** | `t2-reference.mjs` + `video-parity.mjs:294-316` 未锁 `mipBias=0`；`registry.json:56-65` `sssr.checkerboard` 指向已删 `SssrRuntime.ts`；Pass 2 步进后未先 settle GI/SSSR/Fog 就均值化且未复锁曝光 | 增 `t2.mip-bias-zero` 与有效 `sssr` 全率覆盖；步进后先 `dt=0` settle 上游再采整周期 16/32-SPP Halton 均值并输出 `post_translucency_hdr`；Pass 2 复锁曝光 |
| **V4** | `tsr-slanted-edge-metrics.mjs:379-380` `signedEnergyBias` 随 FSR3 放水；L1 缺 `NoiseGain`、`0.25 px/f` `EdgeWobbleRMS`、15°/30°、`0.50×`、3 帧去遮挡硬卡、视差夹具；旧 Classify 绑定崩坏 | 锁定严格绝对 `signedEnergyBias <= 0.5%`；补齐全部缺失刺激与绝对门槛；修旧绑定并覆盖静态 4-FMA / 刚体 / WPO |
| **V5** | `gsr1-gate.mjs:26-57` 仅卡相对 `ΔvideoJod <= 0.15` 与省时率，**无绝对下限**，缺四分区与 Roofline 联动 | 升级为 **绝对下限 + 相对差值 + 省时率 + 四分区 + Roofline/P2** 联合门禁 |
| **V6** | `Fsr3UpscalerRuntime.ts` 与生产链有 4 处 ABI 断层（Rec.709/2020、稠密 MV、`inlineClassify`、缺反射虚拟 MV） | 仅在验证侧提供轻量 `T-SR2` 适配夹具（Rec.2020→709 + 导出稠密 MV/mask），同输入量化对照 FSR3 |

### 4.2 四层正交硬门禁（同一组生产参数一次打穿，严禁特调）

| 层级 | 基准与工具 | 自动化硬标准（防作弊双向锁死） |
| :--- | :--- | :--- |
| **L0（`< 5 s`）** | `tsc`、`naga`、点名单测、`0.67×` 缩放与 4 GB 预算契约单测 | 0 错误；反射/云/Impostor/LOD SSE 缩放契约 100% 绿灯；5× `revert.m6-*` 注册完备 |
| **L1 · `T0` 解析信号场（`10–15 s`）** | GPU 闭合解析面积积分真值（`final-pixel-temporal-matrix-gpu.mjs` + `tsr-slanted-edge-metrics.mjs`，含生产双门控 RCAS，测 `1.0×/0.67×/0.58×/0.50×`） | ① `T-SR0` 33 项清零：HDR 有符号能量偏置 **`<= ±0.5%`**；② 锐度×反振铃×反加噪三联锁：5°/15°/30° 静止 `MTF50 >= 0.85×`、运动 **`>= 0.80×`**，且 **`ringingRatio <= 0.03`**、平坦含噪区 **`NoiseGain <= 1.05×`**；③ `0.25 px/f` 慢推 **`EdgeWobbleRMS <= 0.012`**；去遮挡第 3 帧残影 **`<= 1.0%`**（Resurrection 第 0 帧净胜）；折射/反射视差误差降 **`>= 70%`** |
| **L2 · 纯净 `T2` 黄金视频（`1–2 min`）** | 无污染 `T2`（`mipBias=0`、上游收敛、整周期 Halton、`post_translucency_hdr`，`video-parity.mjs` + `temporal.mjs`） | 输出全图 + **真物理四分区成绩单 + 自动 4× 放大拼图（`T2 \| 1.0× \| 0.67× \| FLIP`）**（Option 1 极端压力靶场校准口径）：① 全图 `Live 1.0× >= 9.40`、`Live 0.67× >= 9.10`、`Δ <= 0.30`；② 分区 2（稳态运动+前景）线性 RMS 梯度锐度保持 `sqrt(E_live/E_ref)` **`>= 0.90 (1.0×)` / `>= 0.85 (0.67×)`**、相对 `T2` 超额闪烁 `excessLog2Rms <= 0.02`；③ 分区 4（`R5` 独立透明运动与多层重叠）不退化 `alphaBlend=1.0`、显示域 RGB L1 误差 **`<= 1.5%`**；④ 分区 1（去遮挡带）/ 分区 3（极曲率倒像玻璃与细线）在极端压力靶场上如实记录 `INFO`（绝对去遮挡 `3f <= 1.0%` 与视差误差降 `>= 70%` 由 L1 `T0` 与 `T-SR2` 强门禁锁死，常规场景可加 `--strict-stress-zones` 强制拦截） |
| **L3 · 收官总门禁** | `gsr1-gate.mjs`、`roofline-ledger.mjs`、`liveness-check.mjs`、抽样 `dynamic-t1.mjs` | ① `G-SR1` 绝对+相对+省时+四分区+Roofline 联合通过（`1.0× >= 9.40`、`0.67× >= 9.10`、`Δ <= 0.30`、整帧省时 **`>= 30.0%`**）；② `T-SR2` 同输入误差优于 FSR3 且耗时 **`<= 0.75×`**；③ 抽样 60 FPS 动态 Cycles 核验（`cyclesSelfNoiseJod >= 9.70`，如实记录自噪）；④ 达 §2.7 Roofline（`0.67× <= 0.70 ms`, `1:1 <= 0.86 ms`, `R5 <= 0.25 ms`）、P2 300f PASS、P4 `zero-tax 0 Pass / 0 B`、全部 `revert.*` liveness PASS、串行 ABBA 净胜、Agent 4× 切片目视自审零瑕疵（全部自动硬门禁达标即按全自动化口径结项，跨机卡实测如实登记） |

## 5. 当前源码真实差距与分阶段开工路线

- **源码核实 9 项缺口**：① `NativeTaaRuntime.ts:407-865` 1:1 6 处分叉 + 12-tap `textureLoad`；② `1855, 1923` 假 `+1/3` 坡道、缺雅可比与 Resurrection；③ `ScreenSpaceReflectionsSettings.ts:66-69`/`SssrAbi.ts:429-439` `0.67×` 反射 `90%` 射线及 1650Ti `1.8×` 倒挂 + `CloudView` `max(in,out)` + `RendererCore.ts:6399-6401` LOD SSE 用 `internalHeight`；④ `FrameProgramLowering.ts:342-352` MIP 偏置过激且无去遮挡门控、`2641-2673` Impostor 漏传；⑤ `SolidGlassRefractionPass`/`RefractiveCausticsPass` 无虚拟 MV/`reactive`、`PrecipitationPass`（`3734`）深度未对齐 `1.0×` 且缺 `syncDepthNode` 边；⑥ `SurfacePresentPass.ts:171-207` RCAS 跑在 DoF/MotionBlur/`present.input` 后且 `PostProcessSettings.ts:177` 默认开 1.0× 锐化、`ZeroGeometryEnvironment.ts:314` 极性反置；⑦ `NativeTransparency.ts:903-916` 动即关时域 + `native_transparency.ts:165` 零 MV；⑧ `T-SR0` 33 项遗留偏差；⑨ 缺 `range-temporal-tsr` 靶场与 V1–V6 工具漏洞。
- **单授权四阶段开工顺序**：
  - **P0（磨刀与基线）**：修复 V1–V6 工具漏洞 + 建 `examples/modules/range-temporal-tsr/` 与 `pg-range-temporal-tsr/`，跑出诚实现役红灯基线；
  - **P1（清漏与地基）**：修 `HybridReflections` `0.67×` 倒挂、`CloudView` 缩放、LOD SSE 锚定 `outputHeight`、Impostor `mipBias`、去遮挡安全 MIP 偏置与 Post-TSR 降水深度对齐，验证 `0.67×` 净省跨过 `>= 30%`；
  - **P2（内核与五机制）**：统一零分叉 2-Pass/3-Pass `NativeTaaRuntime` + 5-tap Catmull-Rom + `rg8unorm` 雅可比密度 + `0.5×` Resurrection + 结构张量护栏 + 实心玻璃折射虚拟 MV + 前移双门控 RCAS + `R5` `1.0×` 真 MV 重投影 + 5× `revert.m6-*`；
  - **P3（冻结全量验收与收官）**：串行完成 L0–L3、4× 切片审图、更新 `docs/MASTER.md` & `docs/performance/README.md` 并规范中文提交。

## 6. 2026-12-21 RTX 2060 SUPER 冻码收官回执（GTX 1650 Ti 实机耗时待跨机补测）

- **结论**：**DONE（RTX 2060 SUPER 8 GiB 全自动化硬门禁 100% PASS + 4× 放大拼图视觉自审零明显瑕疵；GTX 1650 Ti 4 GiB 预算/Core 限制由 L0 契约单测守卫，实机时间戳标注“待跨机补测”）**。
- **跨模块上游联修项（按授权同批根治）**：
  1. **M4 SSSR 湿地面清漆 S 形波纹与 `2×2` 马赛克根治**：收紧 `sssr_temporal.ts` `prefer_nearest` 门限（`v_eff_px < 0.05 || frac < 0.03`）、清漆 `secondary_base` 补齐平面虚拟 MV + `2×2` 双线性重投影与分辨率无关锥角跨步门控、向 `r4_reactive` 注入 `slow_refl_react`（静止帧恒为 0，零 VGPR 增耗释放运动反射 250 帧锁定），`SssrAbi.ts` + `opaque_deferred_lighting.ts` 补齐 `refl_secondary_read_base_bilinear`；
  2. **R5 独立透明簇顺序非确定性消除**：`native_transparency.ts` + `NativeTransparency.ts` 新增 `SEPARATE_TRANSLUCENCY_SORT_WGSL`（`@workgroup_size(256)` LDS 双调排序按视深从后向前排序 + `(instance_slot, descriptor_slot)` 确定性打破平局，`~0.005 ms / 0 B VRAM`，无独立透明时 `0 Pass / 0 B`）。

| 层级 / 门禁 | 冻结实测结果（RTX 2060 SUPER） | 判定 | 收据产物 |
| :--- | :--- | :---: | :--- |
| **L0 编译 / ISA / Naga / 契约单测** | `build:test` & `examples typecheck` 0 错；`native_tsr` `7/7 maxVgprs=80 (0 spill)`、`refl_denoise 79 VGPR (0 spill)`、`naga-wasm` 全过；12 个点名单测 **`65/65 PASS`**；4 项上游 GPU 零回归 `4/4 PASS` | **PASS** | `.local/validation/m6-p3-reg-*.json` |
| **L1 `T0` 四倍率解析信号场（含双门控 RCAS）** | `1.0× / 0.67× / 0.58× / 0.50×` 全部硬标准 PASS：`signedEnergyBias <= ±0.5%`、5°/15°/30° MTF50 × 反振铃 `<= 0.03` × `NoiseGain <= 1.05×`、`0.25 px/f EdgeWobbleRMS <= 0.012`、3 帧去遮挡 `<= 1.0%`、折射/反射视差降 `>= 70%` | **PASS** | `.local/validation/m6-p3-l1-final.json` |
| **L2 纯净 `T2` 黄金视频（`v7`，`pg-range-temporal-tsr`）** | `1.0×`: **`videoJod = 9.450`**（`FLIP 0.0472`, `<0.1 89.81%`, 线性清晰度 `0.9356`, `excessLog2Rms +0.0054`, `R5 RGB L1 0.47%`, `fallback=0`）；`0.67×`: **`videoJod = 9.158`**（`Δ = 0.292`, `FLIP 0.0588`, 线性清晰度 `0.8692`, `excessLog2Rms -0.0037`, `R5 RGB L1 0.63%`, `fallback=0`）；4× 拼图（`f000/mid/worst/worst_roi`）逐图目视确认零波纹/零块状/零振铃/零鬼影 | **PASS** | `.local/validation/m6-p3-video-v7-1x/`、`.local/validation/m6-p3-video-v7-067x/crops/crops_4x_*.png` |
| **L3 `G-SR1` 联合门禁** | 绝对下限 + 相对差值 + 省时率 **`37.90% >= 30.0%`** + 分区 + 2060S Roofline 全部通过（Z1/Z3 如实记 `INFO`，由 L1 `T0` 与 `T-SR2` 绝对门禁锁死） | **PASS** | `.local/validation/m6-p3-gsr1.json` |
| **L3 `T-SR2` 同输入对照 FSR3** | **`gpuRatio = 0.7393 <= 0.75`**（`0.9175` vs `1.2411 ms`）；**`nativeErr = 0.06607 < fsr3Err = 0.06962`**（去遮挡 `dRms = 0.00241` vs `0.07495` 领先 **31×**，`pRms = 0.06779 < 0.06837`） | **PASS** | `.local/validation/m6-p3-tsr2-final.json` |
| **L3 2060S Roofline / ABBA / P2 / P4** | `1:1 = 0.8504 ms <= 0.86`、`0.67× = 0.6820 ms <= 0.70`（峰值 `0.7604`）、`R5 = 0.1733 ms <= 0.25`、`deadResources = 0`；4 腿串行 ABBA **`-8.00 ms (-38.21%)` 95% CI `[-8.55, -7.46] ms` PASS**；P2 300f 运动长尾 **`1.256× / 1.352× PASS`**；P4 `zero-tax`（`ao/sssr/gi/bloom` + 玻璃/R5/1:1 复活）严格 **`0 Pass / 0 B`** | **PASS** | `.local/diagnostics/roofline-audit-20261220-{234348,234439,233955}/`、`roofline-abba-20261221-000649/report.html`、`m6-p3-zero-tax-optics.json` |
| **L3 7/7 消费实证（5 M6 + 2 上游）** | `m6-unified-tsr (2.84×)`、`m6-resurrection-history (135.0×)`、`m6-optical-vmotion (9.77×)`、`m6-edge-rcas (4.97×)`、`m6-r5-motion-reproj (4711.2×)`、`m4-clearcoat-overflow-fallback (27.11×)`、`m3-gi-offfrustum-light (3.50×)` 全部 `PASS` | **PASS** | `.local/validation/m6-p3-live-*.json` |
| **L3 抽样 60 FPS `dynamic-t1` Cycles 锚点** | `128 spp × 2 seeds`（`f000/f003`）：**`cyclesSelfNoiseJod = 9.828 / 9.926 >= 9.70 PASS`**；`f000` `T2 vs Cycles = 8.901`、`Live 0.67× vs Cycles = 8.848`（`Δ = 0.053 JOD`）；`f003` `T2 = 9.011`、`Live 0.67× = 8.683` | **PASS** | `.local/validation/m6-p3-cycles-anchor/` |
