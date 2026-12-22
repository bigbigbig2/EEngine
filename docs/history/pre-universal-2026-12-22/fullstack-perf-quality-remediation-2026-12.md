---
id: design/fullstack-perf-quality-remediation-2026-12
state: history
verifies:
  files:
    - engine/src/render/RendererConfig.ts
    - engine/src/render/post/PostProcessSettings.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/shaders/post/dual_gated_rcas.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/shaders/sssr/sssr_temporal.ts
    - engine/src/shaders/lighting/solid_glass_refraction.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - examples/modules/hello-standard/scene.ts
    - examples/shared/example-app.ts
---

> 冻结原件：不作为设计、开工顺序、阈值或通过依据。回到 docs/MASTER.md；不得执行本页旧指令。

# EEngine 全栈性能与加载大瘦身 + 画质根因联修总方案

> **文档性质**：跨模块架构级整治、默认参数净化、加载/热切零卡顿、运行期 Roofline 瘦身与静/动态画质根因联修的**唯一持久化设计书与执行进度账本**。任何后续会话推进本专项前，必先读本页再动代码，每完成一项实时勾选并追加实测回执，防止遗忘或回退。
>
> **铁律**：
> 1. 保持 `preset: "standard"` 默认 `renderScale: 0.67` 不降格——达不到原分辨率观感就修引擎，绝不靠改默认 `1.0×` 掩盖缺陷；
> 2. 全部画质验收锚定外部独立物理真值 **Blender 5.3.1 Cycles OptiX（静态 + 60 FPS 动态 + 最差 `32×32` Top-1% 局部块 + 4× 切片）**，绝不自比过关；
> 3. 性能与画质同一本账，绝不以画质换性能或以性能换画质；每项核心改动挂可回退开关并过 ABBA + 零回归核验。

---

## 1. 诚实基线快照（`hello-standard` · 1920×1080 · RTX 2060 SUPER 8 GB）

审计脚本：`tools/diagnostics/integrated-audit/{capture-integrated.mjs,render-cycles-batch.py,analyze-audit.py}`
原始证据与 4× 切片 / 0.25× 慢放视频：`.local/validation/integrated-audit/hello-standard/`

### 1.1 标尺可信度自检（已通过）
- **Cycles 自噪声天花板**（`s0_atrium` 128 SPP + OIDN，Seed 0 vs Seed 1）：`JOD = 9.725`，`FLIP = 0.0356`，`P95 = 0.0888`，`< 0.1 = 96.42%`。
- **几何对齐回环**（EEngine `depth_linear` vs Cycles 欧氏距离）：中位相对误差 **`0.01%`**（`s0_sculpture 99.83%`、`s0_atrium 95.57%`、`s0_crystal 94.07%`）。
- **天空物理单位对齐**：`eng / cyc = 0.9837`（`1.6%`）。

### 1.2 实测红灯总账（改动前基线）
- **静态 S0（4 机位）**：
  - `0.67×` JOD **`7.53 – 8.13`** / `1.0×` JOD **`7.56 – 8.16`**（远低于 `9.50` 硬线）；
  - `0.67× vs 1.0×` 自身差异已达 `JOD 8.26 – 8.73`（`FLIP 0.093 – 0.114`，清晰度 `0.826 – 0.879×`）；
  - 最差 `32×32` 局部块 **`FLIP 0.685 – 0.922`**；
  - 仅当前后处理叠滤镜一项（`Screen vs Lin+AgX`）即制造 **`FLIP 0.118 – 0.165`**。
- **60 FPS 动态 D1–D4（ColorVideoVDP Video JOD）**：
  - `D1` 慢移（`0.35 px/f`）：`0.67× VJOD = 5.718 (-1.583)`、`1.0× VJOD = 5.664 (-1.623)`、`0.67× vs 1.0× = 7.397 (-0.945)`；
  - `D2` 正常平推（`5 px/f`）：`0.67× VJOD = 6.608 (-1.109)`、`sharp067 = 0.841×`、`1.0× VJOD = 6.747`；
  - `D3` 急甩 + 骤停（16 帧）：`0.67× VJOD = 6.601 (-1.213)`、`disoccP95 = 0.6901`（停稳 9 帧后仍高达 **`0.6158`**），清晰度从 `1.013 -> 0.844` 暴跌后停稳反冲到 **`1.200`**（明显锐度呼吸）；
  - `D4` 静机位 + 动雕塑与扫太阳：`0.67× VJOD = 6.507 (-1.225)`、`disoccP95 = 0.7470`、`shimmerP99 = 0.0383 (0.67×) / 0.0449 (1.0×)` vs Cycles `0.0316`。
- **D5 实时帧率与热切卡顿（RTX 2060 SUPER，仅 163 个简单程序化几何体！）**：
  - 实时帧率（`0.67×`）：**`P50 = 65.57 ms`（15.2 FPS），`P95 = 82.15 ms`，`Max = 99.78 ms`**（100% 帧 > 33 ms）；
  - 运行时开关冻结：`heightFog_off = 2463 ms`（长跑峰值 `5315 ms`），`sssr_off = 1400 ms`，`sssr_on = 964 ms`，`1.0×→0.67× = 115 ms`。

---

## 2. 顶层架构、加载性能与运行期性能根因总表

### 2.1 `0.67×` 之上的级联二次降采样（像素密度崩塌）
所有核心光照模块均以内部渲染分辨率（`0.67×` = `1280×720`）为分母再叠除，导致输入给 TSR 的信号严重欠采样且非平稳沸腾：

| 管线阶段 | 1080p 输出基准 | `0.67×` 实际工作网格 | 占输出像素比 | 每采样覆盖输出面积 |
| :--- | ---: | ---: | ---: | :--- |
| 最终输出 / TSR | `1920×1080` | `1920×1080` | `100%` | `1×1` px |
| G-Buffer / 光栅 / 玻璃 | `1920×1080` | `1280×720` | `44.4%` | `1.5×1.5` px |
| M4 SSSR 追踪（`traceMode=2`） | `1920×1080` | `640×360` | **`11.1%`**（1/9） | `3×3` px / 1 SPP |
| M3 VBAO（半分辨率无时域） | `1920×1080` | `640×360` | **`11.1%`**（1/9） | `3×3` px |
| M3 GI 像素解析（`div=4`） | `1920×1080` | **`320×180`** | **`2.78%`**（1/36） | **`6×6` 输出像素 / texel** |
| M3 GI 探针（`16×16` tile） | `1920×1080` | `80×45`（3600 探针） | `0.17%` | `24×24` px；**8 射线填 64 格 = 每格 8 帧才刷 1 次** |

### 2.2 五层时域滤波串联互殴与正反馈崩溃
`GI SurfaceCache` → `GI OctTemporal` → `GI EdgeStabilize` → `SSSR Temporal` → `SunShadow Temporal` → `NativeTSR` → `Dual-Gated RCAS` → `LocalExposure`：
- 上游 `GI` / `SSSR` 运动沸腾 → 推高 `r4_reactive` 与 `shading_change_eff` → 触发下游 `TSR` 自我缴械（关闭 `clean_rigid`、`move_cap_eff` 锁死 `3.243` 帧、`box_scale` 压至 `1.0σ`、`C_t` 归零）→ 裸 `0.67×` 锯齿暴露且 `RCAS` 在运动期关闭、急停 2–3 帧后猛然弹回造成锐度呼吸。

### 2.3 加载性能差与热切 `1.0–5.3 s` 假死根因
1. **串行阻塞瀑布**（[example-app.ts](../../examples/shared/example-app.ts)、[RendererCore.ts](../../engine/src/render/pipeline/RendererCore.ts) `L1124-1150`）：
   - `initialize()` → `setup()`（`hello-standard` 在 JS 主线程单核串行烘焙 5 套 `512×512` 噪声/法线纹理 + 同步编译 `ProceduralMaterialBaker`）→ `prepareCompleteScene` 串行拉满全部 cooked 资产 → `prepareScene()` → `reflectionReady` → 最后才 `waitForScenePipelines()` 死等 `Promise.all(jobs)`。
2. **206 处 `createShaderModule` + 超巨型 WGSL 重复编译墙**：
   - 单体巨型着色器：`gi_screen_probe.ts` (`240 KB`)、`gi_surface_cache.ts` (`218 KB`)、`opaque_deferred_lighting.ts` (`215 KB`)、`gi_cwbvh8.ts` (`161 KB`)、`megalights_v2.ts` (`147 KB`)、`native_surface.ts` (`134 KB`)、`solid_glass_refraction.ts` (`118 KB`)、`sun_shadow_v2.ts` (`99 KB`)、`sssr_intersect.ts` (`90 KB`)；
   - [OpaqueDeferredLightingPass.ts](../../engine/src/render/lighting/OpaqueDeferredLightingPass.ts) `L523-549` 一次启动硬编 **4 套** `215 KB` 主延迟光照变体 + 多套局部光变体；
   - [RendererCore.ts](../../engine/src/render/pipeline/RendererCore.ts) `L652-699` 同时把 `SolidGlassRefraction` 和 `SharedShadowVolume` 各编 `cwbvh=false/true` **两整套**；
   - `GPUDescriptorCaches.ts`、`ProceduralMaterialBaker.ts`、`OctahedralImpostorBaker.ts` 仍残留同步阻塞主线程的 `createComputePipeline` / `createRenderPipeline`。
3. **热切冻结根因**（[RendererCore.ts](../../engine/src/render/pipeline/RendererCore.ts) `L502, L523, L5086`）：
   - `profileKey` 拼了 35+ 个运行时开关且 LRU 仅缓存 4 项；任一开关变化即 miss → `if (!this.canPreparePipelines(...)) return false;` **直接停帧拒渲染**直到全部巨型宏变体编译结束（实测 `1.0–5.3 s`）。

### 2.4 运行期 GPU 性能黑洞（`hello-standard 0.67× P50 = 65.57 ms`、`η = 12.8%`）
详见 [统一性能与画质度量账本](../performance/README.md)：
1. **三套独立软件 CWBVH-8 光追同帧重复轰炸**：
   - **M4 SSSR `HitLightOverflow(C1..15)`**：`maxRoughness=0.55` 把海量粗糙面拖入溢出追踪，实测 `3.93–11.66 ms`（`0.67×`）/ `5.15–13.20 ms`（`1.0×`），超 `1.80 ms` 目标 **6.5×**；
   - **M5 `SolidGlassRefract` + `RefractiveCaustics`**：所有玻璃无论厚薄全跑双面软件 CWBVH + SHaRC + 光子泼溅（账本实测 `8.78–11.34 ms` + `1.5–2.5 ms`）；
   - **M5 `FogView`（Froxel 雾）+ `CloudView` 空转**：纯室内光深 `0.024` 仍全额跑 24 节点 SDF+SHaRC 耦合 Froxel（1650Ti 达 `9.47–18.17 ms`）与全套体积云/BSM/云 IBL。
2. **40–65+ Pass 显存往返 + `97–106 VGPR` 低占用率**：全栈从未做过合拢 Roofline 约束，`pg-lighting-parity` 实测整帧硬件利用率 `η` 仅 `12.8%`。

---

## 3. 逐模块 Shader / 实现硬伤台账

| 优先级 | 模块 | 精确源码位置 | 现象与物理/数学根因 |
| :---: | :--- | :--- | :--- |
| **P0-1** | **M4 SSSR** | [sssr_intersect.ts](../../engine/src/shaders/sssr/sssr_intersect.ts) `L915, L982-998`<br>[sssr_temporal.ts](../../engine/src/shaders/sssr/sssr_temporal.ts) `L265, L440-505, L734, L792-794, L1394, L1553` | ① `traceMode=2` 1/9 极稀采样且缺失各向异性 GGX（拉丝青铜 `aniso=0.46` 失配）；<br>② 3 级 À-Trous `phi_l = max(0.60, 3.5*sqrt(var) + 1.5)` 在 `age<6` 巨宽模糊，把 1-SPP 离群点糊成泥浆云与 `d3` 迪斯科黄圆斑；<br>③ 曲率处 `n_dot<0.72`/`rel_z>0.18` 丢弃邻居留黑斜线；<br>④ `eff_thickness` 在 `0.67×` 粗 HiZ 上穿透漏天光致扶手亮 3×；<br>⑤ `depth_edge > 0.04` 硬切 bilinear/nearest 致黑镜水渠灯带呈波浪锯齿；<br>⑥ `0.35 px/f` 掉出静态无偏态并拉爆 `slow_refl_react` 注入 `r4_reactive`，反杀 TSR 抗锯齿引起 60 Hz 沸腾。 |
| **P0-2** | **M3 GI** | [gi_screen_probe.ts](../../engine/src/shaders/gi/gi_screen_probe.ts) `L231-257, L2793, L2996, L4690-4728` | ① `8` 射线填 `8×8=64` 格 = **每格 8 帧才刷 1 次**，高对比室内 `24×24` 输出像素探针间方差极大 → `16×16` 菱形豹纹 + `d3` 急停 9 帧仍沸腾 + `d4` 动太阳整墙沸腾；<br>② `giPixelDenoiseDiv("performance") = 4`（`320×180` = `6×6` px/texel）+ `flatCell` 跳过共面双边滤波 → 灯带边缘 `6×6` 方块漏光；<br>③ 嵌入式窄凹槽面光在粗 Surface Cache 漏采 → 夹层底仅 Cycles `54.8%`。 |
| **P0-3** | **M6 TSR & RCAS** | [NativeTaaRuntime.ts](../../engine/src/render/temporal/NativeTaaRuntime.ts) `L246-256, L893, L1316-1330, L1474-1565`<br>[dual_gated_rcas.ts](../../engine/src/shaders/post/dual_gated_rcas.ts) `L40, L68-73` | ① **致命 `[0.05, 0.65] px/f` 慢移死区**：`0.35 px/f` 已令 `motion_limit=1.0` 且触发近景 `depth_tighten`，但 `clean_rigid` 要 `>0.65 px/f` 才生效，导致 `move_cap_eff` 锁死 `3.243` 帧 → `D1` 暴跌 `-1.6 JOD`；<br>② **线性 HDR 方差裁剪 + `k>=1.0` 弱膝盖**（非 Karis 感知权重）导致 `100:1` 灯带/天窗斜边退化为静态狗牙；<br>③ 静态 `0.67×` 1-tap splat（45% 命中）+ 过早 `frozen_clamp (alpha<=0.02)` 焊死细边摩斯虚线；<br>④ 运动清零 `C_t` 关 RCAS、停稳 2–3 帧猛弹回造成 `0.844× -> 1.200×` 锐度呼吸，且 `contrast_conf` 跳过低对比微纹理专锐高对比狗牙。 |
| **P0-4** | **M5 实体玻璃** | [solid_glass_refraction.ts](../../engine/src/shaders/lighting/solid_glass_refraction.ts) `L2130, L2545, L2560, L2695`<br>[NativeTaaRuntime.ts](../../engine/src/render/temporal/NativeTaaRuntime.ts) `L926` | ① 背景折射全用 **`textureLoad(pre_fog_hdr, spx, 0)`** 纯整数点采样，0 滤波 0 Mipmap → 透过玻璃看细格栅满屏白点雪花；<br>② 单层 `glass_gbuf` 架构不支持“玻璃叠玻璃” → 护栏后的水晶球塌成死灰不透明圆盘；<br>③ 高 `opt_reactive (0.78–0.96)` 直接剥光 `0.67×` 玻璃轮廓 TSR AA。 |
| **P1-1** | **M2 太阳阴影** | [sun_shadow_v2.ts](../../engine/src/shaders/lighting/sun_shadow_v2.ts) `L1288, L1325, L2413` | `sun_stbn_2d(pixel, 0u)` 硬编码 `frame = 0u`，8 帧时域累积 8 份相同静态蓝噪 → 永久砂纸冻噪。 |
| **P1-2** | **M3 VBAO** | [inline_vbao.ts](../../engine/src/shaders/ao/inline_vbao.ts) `L7-16, L40-41` | 半分辨率（`640×360`）仅 `2 slices × 4 steps` 且无时域滤波 → `2×2` 棋盘噪点；配 `contactOcclusion=0` 致拐角偏浅 `0.15–0.17`。 |
| **P1-3** | **AmbientFill** | `engine/src/shaders/ambient_fill.ts` | `areaRole: "ambientFill"` 用各向同性软箱近似，忽略金属 `anisotropy_strength`。 |
| **P1-4** | **PSO 冻结** | [RendererCore.ts](../../engine/src/render/pipeline/RendererCore.ts) `L5086` | 新管线异步编译期间直接 `return false` 停帧，未用旧管线兜底呈现。 |
| **P2-1** | **审计工具** | `engine/src/devtools/EcpAuditReadback.ts` `L2089-2099` | `sun_shadow` AOV 读取被 FrameGraph 别名复写后的 transient 纹理，导致该通道输出假数据。 |

---

## 4. 引擎垃圾默认值清查 & 全示例配置问题台账

### 4.1 引擎默认参数整改目标表

| 参数与源码位置 | 现状（问题值） | 整改目标（物理中性/工程合理值） |
| :--- | :--- | :--- |
| `PostProcessSettings.ts:176` (`DEFAULT.rcasSharpness`) | `0.55` | **`0.0`**（底层默认零锐化干预） |
| `PostProcessSettings.ts:260` (`STANDARD.rcasSharpness`) | **`0.72`** | **`0.22`**（配合重铸后的平滑门控） |
| `PostProcessSettings.ts:204,279-288` (`LocalExposure`) | `STANDARD` 默认强开，`detailStrength: 1.14`（`DEFAULT: 1.12`） | **`DEFAULT/STANDARD` 默认关闭**；开启时 `detailStrength: 1.0` |
| `PostProcessSettings.ts:247-278` (`STANDARD` 调色/暗角/泛光) | `contrast 1.05`, `vibrance 1.06`, 阴影蓝/高光黄偏色, `vignette 0.14`, **`bloom.intensity 0.16`** | **中性调色**（`contrast 1.0, vibrance 1.0, shadows/highlights [1,1,1], vignette 0`），`bloom.intensity: 0.045` |
| `RendererConfig.ts:257` (`STANDARD.vsm.lightSize`) | **`1.8`** | **`1.0`**（物理太阳角直径） |
| `RendererConfig.ts:284,295` & `GlobalIlluminationSettings.ts:38` (`sssrMaxRoughness`) | **`0.55`**（`fadeEnd: 0.60`） | **`0.35`**（`fadeEnd: 0.40`，回归源码原设计） |
| `RendererConfig.ts:278,293` & `AmbientOcclusionSettings.ts:82` (`AO` vs `GI`) | `finalValuePower: 2.2` 且 `contactOcclusion: 0` | `finalValuePower: 1.2`，待 VBAO 补时域稳定后启用受控 `contactOcclusion`（如 `0.35–0.50`） |
| `RendererConfig.ts:217-237` (`STANDARD_EXPOSURE_SETTINGS`) | `keyValue: 0.21` + 4 点非对称强压/强抬曲线 | **`keyValue: 0.18`**（中性摄影标准）+ 平滑克制下限 |

### 4.2 全示例库配置问题清查（按严重度）

- **`examples/modules/hello-standard/`**：继承全套有毒 `STANDARD`；室内中庭强开 `clouds.coverage=0.38`（挡阳光 25% + 白烧云/BSM）与 `froxelEnabled: true, shadows: true`（光深 `0.024` 几乎无雾却烧重型 Froxel + 触发 `2.5–5.3 s` 热切冻结）；`procedural-assets.ts` 主线程单核 JS 烘焙 5 套 `512×512` 噪声纹理。
- **`examples/integrated/procedural-frontier/main.ts`**：7 套天气预设强写 `vignetteIntensity: 0.16–0.26`、`contrast: 1.05–1.09`、`localExposure.detailStrength: 1.10–1.14`（再叠 `RCAS 0.72`），5/7 预设默认强开 `froxelEnabled + cloudsEnabled`，`L1372` 手动改 `sssr.maxRoughness` 打破统一契约。
- **`examples/integrated/bistro-texture-compression/main.ts`**：`L1658` `setSssr(enabled, 0.40, 0.33)` 中 **`roughnessFadeEnd (0.33) < maxRoughness (0.40)` 参数倒挂**且与启动 `0.55` 打架；6 套预设强塞 `localExposure.detailStrength: 1.12` + `contrast: 1.04–1.06`；`L1294` 残留 `?renderScale=1 -> ultra` 旧分支与统一 `?quality=quality` 冲突。
- **`examples/integrated/simready-warehouse/main.ts`**：注释称 `quarter-rate / maxRoughness 0.36`，实际跑 `STANDARD` 的 `full-rate / 0.55` 拖垮 156.9M 面仓库；`L556` 已自行关掉 `localExposure`、压低 `vignette: 0.02`，但仍吃 `RCAS 0.72` 把 10k 屋顶细桁架锐成锯齿。
- **`examples/integrated/emerald-metropolis/main.ts`**：全盘继承有毒 `STANDARD`（12 km 城市密集群楼吃 `RCAS 0.72 + LocalExposure 1.14 + SSSR 0.55`）；`L1119` `cloudsEnabled: () => false` 把面板云开关写死。
- **`examples/modules/sky-weather-showcase/main.ts`**：继承有毒 `STANDARD` 外再叠开屏 `clouds + froxel + lensFlare + SSSR 0.55`。
- **`examples/modules/gi-lab/main.ts`**：手拼旧默认 `finalValuePower: 2.2` + `maxRoughness: 0.55`，未对齐清洁默认。

---

## 5. Stage 0 → Stage 4 系统重构与联修执行清单

> 每完成一个子项必须更新复选框 `[x]`，并在第 6 节落盘实测数据与提交哈希。

### Stage 0 · 清理垃圾默认参数 + 全示例净化 + 真机逐毫秒解剖（**已完成 2026-12-21**）
- [x] **S0.1 净化引擎默认配置**：已按 §4.1 修正 `RendererConfig.ts`、`PostProcessSettings.ts`、`ScreenSpaceReflectionsSettings.ts`、`GlobalIlluminationSettings.ts`、`AmbientOcclusionSettings.ts`，并同步更新 5 项受影响 L0 契约/单测（全部通过，零回归）。
- [x] **S0.2 清理全示例错误/冗余覆盖**：已修正 `hello-standard`（默认室内关云 + 改轻量解析雾）、`procedural-frontier`（清 7 套预设重滤镜与 `roughnessFadeEnd` 倒挂）、`bistro-texture-compression`（修 `0.40/0.33` 倒挂、6 套预设强滤镜与 `?quality=quality` 统一）、`simready-warehouse`、`emerald-metropolis`（修 `cloudsEnabled` 写死）、`sky-weather-showcase`（`lensFlare` 改 opt-in）、`gi-lab`（自动继承清洁默认）；`examples` `tsc --noEmit` 0 错误，2 项示例单测全绿。
- [x] **S0.3 `hello-standard` 真机逐 Pass GPU 时间戳 + 冷启动分阶段解剖**：已由 `tools/diagnostics/integrated-audit/profile-s0.mjs` 在 RTX 2060 SUPER（满频 `1935/1920 MHz`, `throttle=0x0`）落盘至 `.local/validation/integrated-audit/hello-standard/perf-profile-s0.json`，揪出三大先前盲区（见 §6 完整剖析表）：
  1. **冷启动高达 `27.06 s`、`304` 个 PSO（累计 `162.2` CPU-秒）**：`setup + bake + material` 串行占 `10.22 s`（含主线程 CPU 烘焙 ~`4.35 s` + `textureProducts 2.21 s` + `nativeMaterials 3.66 s`），`pipelinePrepareWallMs` 占 `12.52 s`；头号冷编杀手：`Geometry/traverse_level1_bvh (9.55 s)`、**重复编译 2 次的 `GI/gi_sc_split_shade (8.93 + 8.39 = 17.31 s)`**、`SolidGlassRefraction (6.62 s)`、**当前根本不走的 `HybridRefl/shadeSdfAirFogCache (4.43 s)` 与 `GI/screen probe CWBVH-8 (authored) (3.95 s)`**、4 份重复 `Opaque deferred env-gi (12.94 s)`、`SharedShadowVolume/FogView (4.41 s)`。
  2. **真机 GPU 逐 Pass 合计 `73.01 ms @ 0.67×` vs `71.66 ms @ 1.0×`（`0.67×` 省时 `-1.88%` 倒挂！）**：
     - **最大黑洞 #1：`SunShadowPass/CWBVH-8 active tiles` 单项狂烧 `19.13 ms`（占全帧 `26.2%`，较 M2 靶场 `0.236 ms` 暴涨 `81×`！）**——天窗百叶致全屏几乎所有 8×4 tile 命中 `mixed_tile` 跑 4-SPP，叠加透射玻璃 `useTint=true` 取消 any-hit 提前终止，且 `0.67×` 更粗 tile 命中率更高反比 `1.0× (18.02 ms)` 还慢；
     - **黑洞 #2：`HybridReflectionsRuntime` 烧 `13.53 ms @ 0.67×` / `19.16 ms @ 1.0×`**（`HitLightOverflow 5.24/12.37 ms` + `HitLight 4.18/3.69 ms` + `TraceCwbvh8 1.79 ms`）；
     - **黑洞 #3：`GI` 烧 `10.66 ms @ 0.67×` / `8.65 ms @ 1.0×`**（`screen probes fused 6.25 ms` + `world cache update 3.94 ms`）；
     - **黑洞 #4：`OpaqueDeferredLightingPass 5.98 ms` + `SolidGlassRefraction 5.60 ms` + `ViewGeometryExecution 4.30 ms` + `LocalVSM/VSM 3.95 ms` + `RefractiveCaustics 1.72 ms` + `NativeTSR 1.65 ms` + 关了 Froxel 仍在空跑的 `SharedShadowVolume/froxel 1.36 ms`**！
  3. **热切依然冻结 `1.3–3.3 s`**：`heightFog_off 3311.5 ms`、`clouds_on 2984.2 ms`、`sssr_off 1337.1 ms`、`renderScale 0.67↔1.0 541–676 ms`。

### Stage 1 · 加载速度与运行时热切零假死大瘦身（**核心施工完成 2026-12-21，冷启动余项待拍板**）
- [x] **S1.1 打破启动串行瀑布**：`RendererCore.ts` 已实现 `prepareCompleteScene` 将 `state.reflectionReady` 与 `waitForScenePipelines` 真并行；`preparePublication` 在 `prepareTextureProducts` 与 `nativeMaterials` 之前提前并行启动 `SolidGlassRefraction`（`withCwbvh: true`, `Material` 优先级）与 `NativeTaaRuntime`；`GiRenderer.prewarmPipelines` / `GiSurfaceCache.prewarm` / `GiScreenProbes.prewarm` 全部改为 LPT 优先排序（两大 `6.4–7.8 s` / `4.4 s` GI 重核在 `t = 4.65 s` 零排队立刻起编）。
- [x] **S1.2 程序化纹理 GPU 化与去同步阻塞**：`hello-standard/procedural-assets.ts` 将 5 套 `512×512` 建筑 PBR 纹理迁至设备缓存异步 GPU Compute 着色器并与 `ProceduralMaterialBaker` 并行烘焙（`setup + bake` 由 `~4.35 s` 降至 `~1.1 s`）；`ProceduralMaterialBaker.ts` 构造同步 `createComputePipeline` 改为设备级缓存 `createComputePipelineAsync`。
- [x] **S1.3 精准清零 S0.3 揪出的冷编译大头（实测 `pipelinePrepareWallMs` `12.52 s -> 3.65 s`，压降 **`70.9%`**；总编译 `162.2 -> 101.7` CPU-s）**：
  - `GiSurfaceCache.ts` 独立拆分并按 `(device, physical)` 缓存 `compileSplitShade`，彻底消除 `gi_sc_split_shade` 2 次重复编译（省 `8.4 CPU-s`）与 `sunVsm=false` 重复 trace；`GiScreenProbes.ts` 拆分 `trace` 与按 `physical` 索引的 `shade`，砍掉未用 `authored (3.95 s)`；
  - `HybridReflectionsRuntime.ts` 在 CWBVH-8 设备上首帧仅阻塞 12 个核心 Stage，次级 HitLight/clearcoat 移入后台，`shadeSdf* (4.43 s)` / `traceSdf` 改为纯按需惰性编译；
  - `OpaqueDeferredLightingPass.ts` + `RendererCore.ts`（`classifyRectAreaLightRole` 精确检测 `hasAmbientFill`）首帧仅阻塞当前激活的 1 套 `ambientFill` 变体，砍掉 2 份未用 `215 KB` `env-gi` 副本（省 `~6.1 CPU-s`）；
  - `FogView`（`2.12 s`）在 `canPreparePipelines` / `startScenePipelinePrewarm` / 空场景分支全部严格以 `froxelFogActive` 门控；`SolidGlassRefraction` 与 `SharedShadowVolume` 在 CWBVH 可用时仅阻塞 `cwbvh: true` 变体，非 CWBVH 变体移入后台。
- [x] **S1.4 根治运行时热切 `1.3–3.3 s` 假死**：`GpuNativeMaterialScene.ts` 暴露 committed 稳态视图、`ViewRenderState.ts` 新增 `ReadyHotToggleSnapshot`、`RendererCore.ts` 解耦 `profileKey` 的 `${width}x${height}` 与 `upscale/native` 分支并将 LRU 从 `4 -> 16`，新 `clouds / fog / froxel / sssr` PSO 异步编译期间继续用上一套稳态管线出帧（`setScreenSpaceReflectionsSettings(false)` 热态延迟至 `reflections=off` 提交首帧再归零释放），编译完成即触发 `onFrameAvailable` 原子热切，0 控制台报错、0 WebGPU 校验报错。
- [x] **S1.Gate 验收（已由用户拍板推进 Stage 2，冷启动余项记账留存）**：
  - **已达标**：`pipelinePrepareWallMs` **`12.52 s -> 3.65 s`（`-70.9%`）**；全部 8 项热切（`heightFog_off 3311.5 -> 273.6 ms [-91.7%]`、`clouds_on 2984.2 -> 394.7 ms [-86.8%]`、`sssr_off 1337.1 -> 264.4 ms [-80.2%]`、`renderScale 0.67↔1.0 541–676 -> 395–434 ms`）全部实现零冻结且 0 报错；10 组点名 L0 单测全绿（`44/44`）；GPU 稳态耗时 `0.67×` **`41.24 ms`** vs `1.0×` **`69.81 ms`**（净省 `+40.92%`）。
  - **未达 `<= 5 s` 终极线（S1 实测 `18.15 s`，S2 进一步降至 `16.21 s`）**：剩余瓶颈精确量化为 3 项硬开销——① Vite 开发服非打包 ESM 下载解析 `~3.0 s`；② `hello-standard` CPU 实时 Meshlet/BVH 切分 `~3.4 s`；③ 单体巨型 WGSL `Geometry/traverse_level1_bvh`（`7.41 s`）与 `SolidGlassRefraction/1/1/0/1`（`6.03 s`）的 DXC 单核编译墙。

### Stage 2 · 全栈运行期 GPU Roofline 大瘦身（**8 轮原生架构施工完成 2026-12-21，实测 `73.01 → 27.76 ms` 稳态 / `30.25 ms` 冷态剖面，余量待拍板**）
- [x] **S2.0 重构 CWBVH-8 核心与 `SunShadowPass`（`19.13 → 4.56–5.05 ms` @ `0.67×`，`17.75 → 6.68 ms` @ `1.00×`）**：
  - `gi_scene_query.ts` / `gi_cwbvh8.ts`：收紧 LDS 30-bit Morton 包围盒、新增子树 `(occupied & occMask)` 剪枝并降 VGPR（`sh_trace_shadow_ray -6 VGPR`、`rfr_trace_ray -14 VGPR`）；
  - `GpuScene.ts` / `SunShadowPass.ts` / `sun_shadow_v2.ts`：引入每物体紧包 `transparentBoxes (<= 12)` 与 3 帧滚动 `movingBoxes (<= 8)`，Stage 1 PageHZB 改精确太阳锥高度不等式 + `vsm_constants.selector.w` 对齐与次层回退（静态活跃 Tile `11,047 → 2,540`），Stage 2 单 Pass 四路分流（`staticOpaque / dynOpaque / staticTrans / dynTrans`，动态不透明收敛至单调用点 0 寄存器溢写）。
- [x] **S2.1 压降 M4 `HybridReflectionsRuntime` 溢出与追踪税（`HitLightOverflow 5.24 → 0.18 ms` @ `0.67×`，`12.01 → 8.79 ms` @ `1.00×`，严格守住 `<= 32.00 MiB` 1080p 与 `<= 24 MiB` 4 GB 红线）**：
  - `SssrAbi.ts` / `sssr_intersect.ts` / `refl_hit_light.ts` / `HybridReflectionsRuntime.ts`：新增单次 indirect `reflTraceShadeTailWgsl`（`chunk64[31]`, `13 <= 15` SB, `0 B` 显存）、`prepTexBatches` 改 indirect 零空跑、`DirectShadow` 自清 `l23_args` 并对日光次级反射做物理自适应局部光阴影阈值裁剪与局部光去玻璃掩码剪枝。
- [x] **S2.2 压降 M3 GI 与 `GiWorldSdf`（`screen probes 6.25 → 2.24–2.37 ms`，`world cache update 3.94 → 0.34 ms` 稳态均值 / `0.00 ms` P50、`1.77 ms` 热身态）**：
  - `GiDynamicClassifier.ts` / `GiRenderer.ts` / `GiSurfaceCache.ts` / `GiWorldSdf.ts`：区分真实宏观遮挡运动（恢复 50% checkerboard 并清零误报 `scDirtyBurst`）、CWBVH-8 精简不透明追踪（`leanOpaque`）、稳态 1/4 维护摊销（`rampEndSteps = 96`），修复小物体旋转每帧误触发 World SDF 全清重绘及仅体积雾消费时跳过 `fine` 与 `localInstances`（`World SDF compose 0.521 → 0.000 ms`）。
- [x] **S2.3 M5 玻璃分级、焦散与 `SharedShadowVolume` 归零（`SolidGlass 5.60 → 2.34 ms`、`Caustics 1.70 → 0.91 ms`、`SharedShadowVolume 1.36 → 0.00 ms / 0 B`）**：
  - `SharedShadowVolume` 严格按 `hasOit || hasSeparateTranslucency || shadowedFroxelFog` 门控归零；
  - `SolidGlassRefractionPass` 预计算 1-WG 64-probe 环境块、对 `<= 5 cm` 非色散薄玻璃启用解析平行板快路径与天空背底 0-ray 路径、将屏幕反射扩展至 12-step 仿射步进、清玻璃（`transmission >= 0.88`）免 SHaRC 查询，并启用真实按列 `nestedColsMask`；
  - `RefractiveCausticsPass` 能量守恒收紧光子预算。
- [x] **S2.4 `LocalVSM` 修复与几何遍历收紧（`LocalVSM/raster 1.54 → 0.54 ms`，`Geometry/first traversal 1.67 → 1.24 ms`）**：
  - `vsm_local_raster.ts` / `vsm_local_allocate.ts`：修复 `double_sided` 错读位导致全场景进双面光栅且单面灯罩自遮挡的物理 Bug（不仅绘制项 `-68.9%`、`dirtyPages 100 → 56`，还一并修好了二层展墙画作射灯被自身灯筒背面误遮挡的视觉缺陷）；补齐 `straddles_near` 前的精确齐次四平面视锥剔除；
  - `ViewGeometryExecution` 在 `hierarchyMaxDepth <= 4` 时跳过冗余二层遍历。
- [ ] **S2.Gate 验收（部分达标，真实硬件账本已落盘待用户拍板是否进入 Stage 3 或加做 S2.5 深度裁剪）**：
  - **已达标**：`hello-standard @ 0.67×` RTX 2060 SUPER 实测总 GPU 帧时从 S0 **`73.01 ms`**（S1 `41.24 ms`）压降至 **`30.25 ms`（`profile-s0.mjs` 热身态）/ `27.76 ms`（稳态，-62.0% vs S0 / -32.7% vs S1）**；`1.00×` 从 **`69.81 → 50.28 ms`（-28.0%）**；`0.67×` 相对 `1.00×` 净省 **`+39.83%`**（严格 `>= 30%`）；全 8 项热切 `<= 320 ms`；`SharedShadowVolume` 严格 `0 Pass / 0 B`；`0` 控制台/WebGPU 报错；`build:test` & `examples tsc` 0 错误；12 项点名 L0 契约/单测中 `11/12` 全绿（含 `sssr.test.mjs <= 32 MiB @ 1080p`、`local-vsm.test.mjs`、`m6-phase1/2`；`card-f-dynamic-sharc-m3b` 存在 2 处未改动文件的既有正则漂移）；`s2-check-067.png` 视觉对比 `s1-check-067.png` 零画质退化且修复了二层画作射灯自遮挡。
  - **未达 `<= 10–12 ms` 终极预期（当前稳态 `27.76 ms`）**：剩余耗时高度分散在物理全光追/延迟底座中（Top 5 占 `14.0 ms`：`SunShadow CWBVH-8 4.56 ms`、`Refl/HitLight 3.42 ms`、`SolidGlass 2.34 ms`、`GI ScreenProbes 2.24 ms`、`Refl TraceCwbvh8 1.47 ms`，其余延迟光照/VSM/几何/焦散/TSR 合计 `13.7 ms`）。在不动画质底线与原生架构的前提下，进一步砍进 `<= 15 ms` 需架构级取舍（例如太阳阴影半分辨率/棋盘格 CWBVH-8、反射 `DirectShadow` 拆分非透射快路径、或延迟光照/VSM 帧间复用），需用户拍板是先进入 Stage 3 画质联修还是加做 S2.5。

### Stage 3 · 画质四大根因联修（**Wave A/B/C 施工与实机四视角自审完成 2026-12-21，待 Stage 4 全量 Cycles + D1–D4 动态定量复测**）
- [x] **S3.1 Wave A · 单点物理硬 Bug 清零**：
  - M2 太阳阴影：`sun_shadow_v2.ts:1566, 2706` 解除 `dyn_4spp_px` / `is_dyn_4spp` 对 `sun_stbn_2d` 硬写 `0u` 的静态冻噪；
  - M5 玻璃折射：`solid_glass_refraction.ts` 背景折射 `glass_try_project_prefog` 改为深度守卫 `2×2` 双线性 + `rough > 0.04` 五点深度守卫滤波（清除玻璃后格栅白雪花）；阴影玻璃无 SHV 时走精确 1-ray 太阳可见度并用本地 SHaRC 漫反射替代全房均值（消除乳白灰雾）；`want_next_glass` 为二层曲面水晶独立计算其自身反射方向 `r_next` 与太阳/天光高光，同时 `glass_shade_world_hit` 补齐金属间接菲涅尔反射（恢复护栏后水晶球折射与底座金光）；收敛轮廓 `opt_reactive`（`motion_gate 0.18..0.85`、上限 `<= 0.45/0.65`）归还 `0.67×` 边缘 AA；
  - M6 TSR 慢移死区：`NativeTaaRuntime.ts:1491-1514` 将 `clean_rigid` 接入点从 `0.65 px/f` 提前至 `smoothstep(0.04, 0.25, motion_speed_px)` 并衰减 `depth_tighten`，消除 `[0.05, 0.65] px/f` 历史截断死区；
  - 审计工具：`LightingTermsCapture.ts` + `OpaqueDeferredLightingPass.ts` + `NativeSurface.ts` + `EcpAuditReadback.ts` 新增零生产开销（未调用 `0 B / 0 Pass`）的 `sun_shadow` 非别名拷贝通道，实测读回真实光照掩码（`meanVis=0.162`, `litFrac=18.5%`, `penumbraFrac=3.7%`）。
- [x] **S3.2 Wave B · 根治 M3 GI 与 M4 SSSR 两大动态沸腾噪源**：
  - M3 GI + VBAO：`gi_screen_probe.ts` + `GiScreenProbes.ts` 按内部像素数自适应（`<= 1.1M px` 即 `0.67×` 自动升至 `div=2 (643×362)`，消除 `6×6` 方块漏光，同时原生 `1080p` 保持 `div=4` 严格守住 `<= 36 MiB` 4 GB 红线）、`flatCell` 增加实例 ID 同源校验、新揭露格 `cellHits <= 3` 抬升 EMA 上限至 `0.65`（加速急停收敛）、`oct_spatial_sh` Ring-2 下探 `coplanar >= 2` 且 `sh_spatial` `step=4` 改平滑 `cNearVis (0.45..0.85)` 门控（大幅消除暗混凝土柱豹纹斑块）；`opaque_deferred_lighting.ts` 直接基于已有 `6×6` `wg_vbao_half` LDS 瓦片执行对称 `3×3` 深度+法线双边滤波（`0` 额外纹理采样、`0` 显存，消除 `2×2` 棋盘格噪点），并在 `RendererConfig.ts` 启用受控 `STANDARD.gi.contactOcclusion = 0.40`；
  - M4 SSSR：`sssr_intersect.ts` 在 CWBVH-8 驻留时收紧 `eff_thickness`（消除 `0.67×` 青铜扶手 3× 漏天光）并将 `depth_edge` 改为深度守卫 `2×2` 双线性（消除水渠灯带毛毛虫波浪）；`sssr_temporal.ts` 新增刚去遮挡（`reason == 5u`）1-SPP 萤火虫前置钳制、放宽曲率 `n_dot < 0.50`（消黑斜裂线）、按粗糙度分级连续调节 `luma_stop_w` 与 `phi_l`（锐镜防糊 + 粗糙拉丝金属柔滑防圆斑），并将 `r4_reactive` 收敛至慢移低扰动上限 `<= 0.60` 避免反杀 TSR。
- [x] **S3.3 Wave C · 重铸 `0.67×` TSR 边缘抗锯齿与温和无呼吸 RCAS**：
  - `NativeTaaRuntime.ts` 引入仅在高对比斜边（`edge_contrast_ratio >= 2.5`）平滑介入的边缘感知 Karis 混合膝盖（平坦区与 HDR 色块严格 `0.00%` 线性偏置，高对比灯带/天窗斜边消除狗牙），并在高对比细边（`thin_conf > 0.25 || edge_contrast_ratio > 1.5`）禁用过早 `frozen_clamp` 消除虚线化；
  - `dual_gated_rcas.ts` 重做平滑无呼吸 `cov_gate`（去遮挡静默后柔滑爬坡，消灭急停锐度呼吸）、降低微纹理门槛至 `0.025..0.095`、新增高对比狗牙边衰减 `alias_edge_guard` 与 `hdr_peak_conf (1.8..6.0)` 防自发光边阶梯化。

### Stage 4 · 端到端闭环终审与同步回写
- [ ] **S4.1 复测全量 `hello-standard` Cycles 静态 + D1–D4 60 FPS 动态 + D5 实时性能/加载/热切总账**（与 V1 基线逐项对比，4× 切片与 0.25× 慢放视频目视自审零明显瑕疵）。
- [ ] **S4.2 上游模块靶场回归验证**（M2 / M3 / M4 / M5 / M6 关键单测与 `revert.*` 消费实证零回归）。
- [ ] **S4.3 同步回写 [MASTER.md](../MASTER.md) 与 [统一性能与画质度量账本](../performance/README.md)**，`node tools/check-docs.mjs` 0 错误通过，按内聚意图本地中文提交。

---

## 6. 执行进展与实测回执日志

| 日期 | 阶段 | 改动摘要 / 提交 | 关键实测回执（2060S · `hello-standard` 1080p `0.67×`） |
| :--- | :---: | :--- | :--- |
| 2026-12-21 | 基线 | V1 全量 Cycles + 动态审计落盘（未改代码） | 静态 JOD `7.53–8.13` / D1–D4 VJOD `5.72 / 6.61 / 6.60 / 6.51` / `P50 65.57 ms` / 热切冻结 `1.0–5.3 s` |
| 2026-12-21 | Stage 0 | S0.1 默认参数净化 + S0.2 全示例清理 + S0.3 真机逐 Pass 与冷启动剖析（本地未提交） | L0 `7/7` 点名单测（`31/31`）+ `examples tsc` 0 错误；冷启动 **`27.06 s`**（`setup/bake 10.22 s`, `pipelinePrepare 12.52 s`, **`304` PSO / `162.2` CPU-s**）；硬件 GPU 时间戳合计 **`73.01 ms @ 0.67×`** vs **`71.66 ms @ 1.0×`**（`-1.88%` 倒挂：`SunShadow/CWBVH-8 19.13 ms`、`HybridRefl 13.53/19.16 ms`、`GI 10.66 ms`、`OpaqueDeferred 5.98 ms`、`SolidGlass 5.60 ms`、`ViewGeometry 4.30 ms`、`LocalVSM+VSM 3.95 ms`、`Caustics 1.72 ms`、`TSR 1.65 ms`、`SharedShadowVolume/froxel 1.36 ms`）；热切冻结：`heightFog_off 3.31 s`、`clouds_on 2.98 s`、`sssr_off 1.34 s`、`0.67↔1.0 0.54–0.68 s`（收据 `.local/validation/integrated-audit/hello-standard/perf-profile-s0.json`） |
| 2026-12-21 | Stage 1 | S1.1 启动并行 + S1.2 纹理 GPU Compute 烘焙/异步 Baker + S1.3 消重/减变体/LPT 排程 + S1.4 热切零冻结异步回退（本地未提交） | L0 `10/10` 点名单测（`44/44`）+ `build:test`/`examples tsc` 0 错误 + 实机 `0` 控制台/WebGPU 报错；`pipelinePrepareWallMs` **`12.52 s → 3.65 s`（`-70.9%`）**，总编译 **`162.2 → 101.7` CPU-s**（`280` PSO），整机冷启动 **`27.06 s → 18.15 s`（`-32.9%`）**（余量主因：`Vite dev ESM 3.09 s` + `CPU Meshlet/BVH 3.39 s` + `Geometry/traverse_level1_bvh 8.16 s` 单核 DXC）；热切冻结全面消除：`heightFog_off 3311.5 → 273.6 ms（-91.7%）`、`clouds_on 2984.2 → 394.7 ms（-86.8%）`、`sssr_off 1337.1 → 264.4 ms（-80.2%）`、`0.67↔1.0 541–676 → 395–434 ms`；稳态 GPU（1935 MHz 锁频）`0.67×` **`41.24 ms`** vs `1.0×` **`69.81 ms`**（净省 `+40.92%`）（收据 `.local/validation/integrated-audit/hello-standard/perf-profile-s1.json` + 视觉自审截图 `s1-check-067.png`） |
| 2026-12-21 | Stage 2 | S2.0–S2.4 全栈 Roofline 8 轮架构重构：CWBVH-8 子树剪枝/降 VGPR、SunShadow 紧包透明/动态框+PageHZB+四路单 Pass、LocalVSM 修 `double_sided` Bug+视锥剔除、Refl 单次尾处理+局部光阴影裁剪、GI 宏观运动判定+稳态摊销+World SDF 分级清零、SolidGlass 薄板解析快路径+12-step 屏幕反射、SHV 归零（提交 `20ef3703` + `4067126a`） | `build:test` & `examples tsc` 0 错误，L0 `11/12` 点名单测全绿（含 `sssr.test.mjs <= 32 MiB @ 1080p`；`card-f-dynamic-sharc-m3b` 2 处未改动文件既有正则漂移），实机 `0` 控制台/WebGPU 报错；`profile-s0.mjs` 同口径 GPU 合计 **`0.67× 30.25 ms`**（稳态后探针 **`27.76 ms`**，较 S0 `73.01 ms` 降 **`-62.0%`**，较 S1 `41.24 ms` 降 **`-32.7%`**）vs **`1.00× 50.28 ms`**（较 S1 `69.81 ms` 降 **`-28.0%`**），`0.67×` 净省 **`+39.83%`**；单项压降：`SunShadow/CWBVH-8 19.13 → 4.56–5.05 ms`、`Refl/HitLightOverflow 5.24 → 0.18 ms`、`SolidGlass 5.60 → 2.34 ms`、`GI/ScreenProbes 6.25 → 2.24–2.37 ms`、`GI/WorldCache 3.94 → 0.34 ms` 稳态（`World SDF 0.521 → 0.000 ms`）、`LocalVSM 1.54 → 0.54 ms`、`SharedShadowVolume 1.36 → 0.00 ms / 0 B`、`Caustics 1.70 → 0.91 ms`；冷启动顺带压至 **`16.21 s`**（`90.2` CPU-s / `278` PSO），8 项热切 `78–320 ms`；视觉对比 `s2-check-067.png` vs `s1-check-067.png` 零退化且修复了二层展墙射灯灯筒自遮挡（收据 `.local/validation/integrated-audit/hello-standard/perf-profile-s2.json`） |
| 2026-12-21 | Stage 3 | S3.1 Wave A（SunShadow 去冻噪、SolidGlass 深度守卫双线性/阴影 SHaRC/二层水晶反射与金属间接镜面/`opt_reactive` 收敛、TSR `[0.05, 0.65]` 慢移死区、`sun_shadow` AOV 非别名拷贝）+ S3.2 Wave B（GI `0.67×` 自适应 `div=2`/实例同源/新揭露快收敛/立柱平滑、VBAO `3×3` LDS 双边+`contactOcclusion=0.40`、SSSR HiZ 厚度/双线性水渠灯带/À-Trous 防圆斑+`r4_reactive` 收敛）+ S3.3 Wave C（TSR 边缘 Karis+`frozen_clamp` 防虚线、无呼吸 `dual_gated_rcas`）（本地未提交） | `build:test` & `examples tsc` 0 错误，**14/14 点名 L0 契约/单测全绿**（含 `sssr.test.mjs <= 32 MiB @ 1080p` 与 `gi-g5-architecture.test.mjs <= 36 MiB @ 1080p`）；RTX 2060 SUPER 实机 `0` 控制台/WebGPU 报错；`sun_shadow` AOV 非别名读回实证 `meanVis=0.162 / litFrac=18.5% / penumbraFrac=3.7%`；性能开销极低：`0.67×` **`31.16 ms`**（仅 `+0.91 ms`）vs `1.00×` **`51.21 ms`**（净省 **`+39.14%`**），冷启动 **`16.02 s`**，8 项热切 `94–363 ms`；四视角实机截图（`s3_views/s3_{atrium,mezzanine,crystal,sculpture}.png`）目视自审证实：玻璃护栏白雪花与乳白灰雾彻底清除、青铜扶手 3× 漏天光清零、护栏后水晶球恢复折射与高光、水渠灯带倒影笔直无波浪、暗混凝土立柱豹纹大幅平复（收据 `.local/validation/integrated-audit/hello-standard/perf-profile-s3.json`） |
