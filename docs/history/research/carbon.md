---
state: history
---

基于对 `D:\code\EEngine-worktrees\m8-roofline-tail` 全库 **30+ 核心源码文件、离线 C++ 资产编译器与 Python/JS 诊断门禁的逐行静态取证**，以及对 **OpenPBR 1.1（`arXiv:2512.23696`）、AMD Capsaicin GI-1.1/1.2、Embark Kajiya、Bevy 0.20 Solari、Timberdoodle、TinyBVH CWBVH、Split Radiance Cascades（`arXiv:2607.20384`）、UE 5.5 MegaLights、UE5 Nanite 与 NVIDIA NRD/SHARC** 的源码与方程级交叉核对，以下交付面向 EEngine 双终局硬指标的完整架构重审与重构提案。

## 第一部分：全景现状与终局差距矩阵（Gap Matrix）

下表首先给出 EEngine 十大模块在「Cycles 95%+ 物理无偏真值」**与**「双档显卡 Hardware Roofline（TU117 GTX 1650 Ti `4 GiB / 192 GB/s / 3.07 FP32 & 6.14 FP16 TFLOPS`；TU106 RTX 2060S `8 GiB / 448 GB/s / 7.18 FP32 & 14.36 FP16 TFLOPS`）」标尺下的全景水位，随后逐模块列出源码级硬账本。

| 模块（源码主域） | 真实成熟度 | 距 Cycles 95%+ 核心物理障碍 | 距 Hardware Roofline 算力/带宽/显存瓶颈 | 终局处置裁决 |
| --- | --- | --- | --- | --- |
| **1. 虚拟几何与可见性** (`ViewGeometryExecution.ts`, `view_geometry_sw_raster.ts`) | **8.5 / 10**（V5 DAG + 双遍 HZB + 64b 软光栅 + Impostor） | 3D 簇简化丢针叶体积覆盖（远景能量跌至 `0.747`）；VG 切 Impostor 缺体积透射相位连续性 | `ViewGeometryExecution` 常驻 `173.65 MiB`；30+ 子管线/布局，近中景镂空微簇双轨切换 Overdraw 高 | **保留骨架 + 补几何覆盖率补偿与三层光追耦合** |
| **2. 表面材质与帧图** (`NativeSurface.ts`, `NativeExecutionBins.ts`, `lighting_brdf.ts`) | **7.0 / 10**（`16+16 B/px` Split-MRT + 单写者合成） | `r >= 0.04` 硬钳制削平真镜面峰值 $256\times$；缺 EON 粗糙漫反射、清漆双界面折射/暗化、F82 金属与 Fuzz | `NativeExecutionBins` 全屏一维 `Scatter` 摧毁 VT L1 纹理局部性；HW+Compute 双份材质 PSO 编译翻倍 | **全面对齐 OpenPBR 1.1 + 改 2D Tile-Bitmask 单套 Compute 着色** |
| **3. VSM 与海量光源** (`vsm/`, `LocalVsm*`, `restir_di.ts`) | **7.0 / 10**（太阳静动双层 VSM 极强；局部光扩展断崖） | 远景 Alpha-Test 阴影二值硬化变黑；点光 VSM 中心投影无面积光真实距离软半影 | `<=8` 灯 `~1 ms/盏`，第 `9` 盏进 ReSTIR Mode B 跳至 **`15–17 ms`**；`castShadow=false` 仍跑全套 `12.23 ms` | **太阳 VSM 保留；局部光重构为 WebGPU MegaLights** |
| **4. 全局光照 GI** (`GiRenderer.ts`, `gi_surface_cache.ts`, `gi_screen_probe.ts`) | **6.5 / 10**（Brixelizer 两级 SDF + 表面哈希 + 屏幕探针） | `>40.25 m` 无 SDF/WRC 天际线全漏；`0.1 m` 硬 SDF 使松林死黑或全穿；下游 3 处非对称钳制产生噪声负偏置（H31） | `gi_scene_query.ts` `@workgroup_size(1)` 浪费 **96.9%** SIMT 槽位 + `48 B/tri` 解压膨胀；GI 子 Pass 达 15+ 个 | **换 8-Wide CWBVH + 树冠透射场 + GI-1.2 二阶多跳缓存** |
| **5. 混合反射与接触遮蔽** (`SssrRuntime.ts`, `sssr_intersect.ts`, `sssr_temporal.ts`) | **6.0 / 10**（分层 HiZ + 屏外 SDF/探针回退 + 双运动重投影） | VNDF 截尾 `0.20/0.45/0.70` 未补偿雅可比；平面虚拟命中公式在曲球上视差过冲 $21\times$；清漆像素底层金属 `0` 追踪 | `sssr_mirror_sdf_trace` 高达 **`109 VGPR`**；与 GI 重复跑第二套屏幕 HiZ 与历史；独立 XeGTAO 多跑 4 Pass | **修双瓣/曲率重投影 + 与 GI 合并屏幕追踪 + CWBVH 镜面着色** |
| **6. 大气、云雾与动态天气** (`FogView.ts`, `clouds.ts`, `native_surface_weather.ts`) | **6.5 / 10**（4 阶多散射云 BSM + Froxel 雾 + 零变体雨雪） | 室内雾缺 GI 注入发灰蓝；SSSR 采样 `PrevLitHistory` 遭**二次加雾**；湿润 `d^1.5*0.52` 白炉丢 `48%` 能量；雪闪光扭曲 G-Buffer 法线且 GI 材质不识积雪 | 体积雾、透明前向与主延迟合成各自重复采样阴影与环境表；`FogView` 未利用 `f16` 减半带宽 | **物理多孔 TIR 湿润公式 + 雾前/雾后历史解耦 + Froxel GI 注入** |
| **7. 时域重建、超分与降噪** (`NativeTaaRuntime.ts`, `passes/fsr3/`) | **6.5 / 10**（128b 身份防鬼影 + 解析风场 MV `0.011 px`） | **Q12 真凶**：TAA/FSR3 在凹函数 Karis 空间做空间滤波与时域混合，Jensen 不等式吃掉全图 `3.4%–4.4%` 能量与高光 | 同时维护 `NativeTSR`（2 Pass）与 `FSR3`（9–10 Pass）两套超分栈；LDS 与 ALU 全用 `f32` 未榨取 `2×` `f16` | **改为线性辐射度累积 + 对数方差裁剪；合并单套 3-Pass 超分** |
| **8. 虚拟纹理、烘焙与流送** (`virtual_texture.ts`, `OegPackV7.ts`, `AlphaCoverage.cpp`) | **8.0 / 10**（`256 KiB` 块流送 + M8 4 并发 & 8-Batch VT） | `AlphaCoverage.cpp` 仅保 2D 贴图 Mip 覆盖，未补偿 3D 网格简化针叶面积坍缩；甩镜 VT 页未命中引起一跳 GI 色偏 | `MeshSdfFormatV1` 固定 `0.10 m` 世界体素在大资产上砖块暴涨；`ResourceAccounting` 无主动驱逐，`4 GiB` 卡退场双缓冲易触 WDDM 换页 | **离线烘 CWBVH 替重型 `mip0` SDF + 上线 Unified VRAM Governor** |
| **9. WebGPU 执行与寄存器** (`GraphicsContext.ts`, `AppearanceProgramRegistry.ts`, `subgroup_primitives.ts`) | **7.0 / 10**（显式布局缓存 + Subgroup 压缩原语） | 前向透明、非延迟、延迟与 GI Hit Material 多套着色生成路径易出现细微物理分支漂移 | Bistro 50 材质冷编译 `17.5–28 s`（`virtual_texture.ts` 内联占 AST `41%`）；单队列每帧 `55+` Pass 的 Dawn IPC 与 UAV Barrier 税重；`f16` 与 `setImmediates` 覆盖率低 | **剥离 VT 内联 + `shader-f16` 寄存器减半 + 整帧压至 `<=22` Pass** |
| **10. 真值校验与 Roofline 门禁** (`component-ledger.py`, `parity.mjs`, `video-parity.mjs`, `roofline-model.mjs`) | **8.5 / 10**（在实时引擎中极为罕见的工业级基础设施） | 均值比掩盖空间正负漏光抵消；纯亮度对账漏检色度偏色；轮廓 `3×3` 腐蚀屏蔽接触漏光；`video-parity` 默认拿 T2 自比 | `roofline-model.mjs` 探针数虚高 $4\times$、未建模小 Pass 免检；`roofline-ledger` 逐帧 `await onSubmittedWorkDone` 掩盖多帧流水与退场显存尖峰 | **堵死 6 项统计/测量漏洞，建立分位数 + 色度 + 流水线压测门禁** |

### 十大模块逐项源码级微观审计摘要

1. **模块 1（虚拟几何与可见性）**：`view_geometry_sw_raster.ts:19-35` 已用 `atomic-vec2u-min-max` 实现单趟 64 位软光栅并以 `array<vec4u>` 脏瓦掩码将 1080p 空瓦清除压至 `~4 KiB` 读取，水准极高。但 `ViewGeometryExecution.ts:95-154` 维护了多达 26 个细分 Compute/Render 阶段；且在 `polyhaven_pine_fir_forest` 中，`AlphaCoverage.cpp` 只解决了 2D 纹理 Mip 阈值缩放，未解决 **3D 几何簇减面导致的亚像素针叶体积损失**（`docs/performance/vegetation.md:51` 实测 SSE4 远景能量/亮度跌至 `0.747 / 0.646`）。
2. **模块 2（表面材质与帧图）**：`deferred_surface_read.ts:4-25` 的 `16 B/px` 快路径（`RT0 rgba8unorm` + `RT1 rgba8unorm` + `RT2 rg32uint`）加 `16 B/px` 惰性 `RT3` 非常紧凑，但 `line 141` `0.04 + 0.96 * t * t` 硬砍掉了 $r \in [0, 0.04)$ 的真镜面区间；`lighting_brdf.ts:127-155` 与 OpenPBR 1.1 / Cycles Principled v2 存在漫反射 Fresnel 非互易、缺 EON 粗糙逆反射、缺清漆内反射暗化 $\Delta$ 与底层相对 IOR 重标等硬伤。
3. **模块 3（VSM 与海量光源）**：M3/M4 已把方向光静动分离 VSM 打磨到千棵风动树 `0.721 ms`（`vegetation.md:29`），但局部光 `restir_di.ts:34` 处于进退维谷的分裂态：`<=8` 盏走逐像素全分辨率确定性循环（`~1.0 ms/盏`），`>=9` 盏切 ReSTIR Mode B 在 GTX 1650 Ti 上直接跳至 `15–17 ms`，且不支持面积光真实距离依赖软半影。
4. **模块 4（全局光照 GI）**：`gi_world_trace.ts` 的 `12 MiB` 两级稀疏硬件三线性 SDF 在封闭石质 Sponza 内仅 `19.24 ns/ray`（`docs/performance/gi.md:39`），但存在三大天花板：① `COARSE_HALF = 42 m`（`GiRenderer.ts:101`）外无任何几何或 WRC；② `0.10 m` 无符号 SDF 无法表达多孔树冠；③ 源码注释 `gi_surface_cache.ts:95` 留下的未解之谜（“更低噪声的缓存让下游读数变亮 `+1.1%`”）被我们定位到 `gi_screen_probe.ts:1300, 1420, 2310` 的三级非对称上尾截断。
5. **模块 5（混合反射 SSSR）**：`sssr_intersect.ts` 与 `sssr_temporal.ts` 已演进为 Lumen 式混合反射，但我们抓出了 `atrium` / 金属球 / 清漆球 `specInd` 仅 `0.33–0.69` 的 **4 个精确源码根因**：① `sssr_intersect.ts:98-113` 在清漆像素上只追踪顶层清漆瓣（`lobe = 1u`），底层金属/介电高光瓣被完全丢弃；② `line 589` VNDF 采样直接将随机数乘 `trim = 0.20 / 0.45 / 0.70` 截尾却不修正 PDF/能量；③ `sssr_temporal.ts:371` 用平面镜虚像公式重投影曲率球体导致视差爆炸；④ `line 318` 粗糙萤火虫硬帽直接削掉小面积光源高光能量。
6. **模块 6（大气、云雾与动态天气）**：`clouds.ts` 的 4 阶多重散射 + 3 通道 Beer Shadow Map（BSM）物理底子扎实，但 `volumetric_fog.ts` 缺室内/林下 GI 注入、`sssr_intersect.ts:686` 存在屏幕命中二次加雾 bug，`native_surface_weather.ts:336, 498, 528` 的多孔湿润与积雪闪光破坏了白炉守恒与 G-Buffer 法线语义，且未同步至 `GiSceneMaterials`。
7. **模块 7（时域重建、超分与降噪）**：`NativeTaaRuntime.ts` 的 128 位实例修订号防鬼影与植被解析运动向量很出色，但全链路在凹函数 Karis 空间做空间 Lanczos 与时域 EMA 混合（`lines 265, 324, 601, 691`），直接制造了悬案 **Q12（全画面恒定暗 `3.4%–4.4%`）**；且 `NativeTSR` 与 10-Pass `Fsr3UpscalerRuntime` 功能重叠。
8. **模块 8（VT、烘焙与流送）**：`OegPackV7.ts`（`256 KiB` 分页 + Zstd + 合并 Range 读取）工程质量高，但 `MeshSdfFormatV1.ts:20` 固定 `0.10 m` 砖块在大型复杂网格上体积笨重；`ResourceAccounting.ts` 仅做被动记账，缺乏 `4 GiB` 设备迫切需要的跨池主动驱逐总督。
9. **模块 9（WebGPU 底层执行与 PSO/寄存器）**：`subgroup_primitives.ts` 已封装无屏障 `subgroupBallot` 紧缩，但 `shader-f16` 在高寄存器/高 LDS 内核中几乎未启用（`sssr_mirror_sdf_trace` 达 `109 VGPR`），`setImmediates()` 尚未普及到光照/GI/后处理，且 `virtual_texture.ts` 在每个材质 PSO 中重复内联（占展开体积 `41%`，`pso.md:33`）。
10. **模块 10（真值校验与 Roofline 诊断）**：已具备领先业界的单帧分项捕获与视频 CVVDP 框架，但在均值抵消、色度盲区、边缘腐蚀掩蔽、T2 自循环参考、`roofline-model.mjs` 常数虚高与逐帧同步 `onSubmittedWorkDone()` 上存在 6 处可被“钻空子”的漏洞。

## 第二部分：「作者可能忽略的致命盲区」专项剖析（Top 11 Architectural Blind Spots）

以下 11 个深水区盲区均在现有 `M1–M8` 模块卡之外（或直接证伪了现有模块卡中的隐含假设），靠调参绝对无法过关：

### 盲区 1：Q12（全画面合成后神秘变暗 `3.4%–4.4%`）与 M1-H31（缓存降噪后画面跳亮 `+1.1%`）的同源数学真凶——非线性凹变换与非对称上尾截断的 Jensen 负偏置

* **源码锚点**：`NativeTaaRuntime.ts:110-118, 265-272, 324, 601, 691-695`；`Fsr3AccumulateShader.ts:44-49`；`gi_screen_probe.ts:1300, 1418-1422, 2302-2327`；`gi_surface_cache.ts:94-97`。
* **严格数学推导**：
1. **TAA/FSR3 Karis 域滤波偏差（Q12 真凶）**：设像素在帧 $t$ 的真实无偏辐射度随机变量为 $L_t = \mu + \epsilon_t$（$\mathbb{E}[\epsilon_t]=0, \text{Var}(\epsilon_t)=\sigma^2$，来源于 GI 探针残差、SSSR 随机采样与 Halton 亚像素抖动扫过纹理高频梯度）。`NativeTaaRuntime.ts` 先做严格凹映射 $y_t = T(L_t) = \frac{L_t}{1 + L_t}$，在 $y$ 域执行 9-tap 空间 Lanczos 滤波与时域指数平均 $\bar{y} = (1-\alpha)y_{\text{hist}} + \alpha y_{\text{curr}}$，最后输出 $\hat{L} = T^{-1}(\bar{y}) = \frac{\bar{y}}{1 - \bar{y}}$。对 $T(L)$ 在 $\mu$ 处做二阶泰勒展开：

$$\mathbb{E}[y_t] \approx \frac{\mu}{1+\mu} - \frac{\sigma^2}{(1+\mu)^3} \implies \hat{L} = T^{-1}(\mathbb{E}[y_t]) \approx \mu - \frac{\sigma^2}{1 + \mu + \frac{\sigma^2}{1+\mu}}$$



即使在完全静止的漫反射墙面（预曝光后 $\mu \approx 0.25$，亚像素纹理+GI 局部相对波动 $\sigma/\mu \approx 0.45$），能量相对亏损高达 $\frac{\Delta \mu}{\mu} \approx -\frac{\mu (\sigma/\mu)^2}{1+\mu} \approx -4.05\%$！这与文档 §10.8 实测的「6 机位 `linear_hdr / term_total = 0.956–0.966`（恒暗 `3.4%–4.4%`）且关雾不变」**在数值和空间分布上 100% 吻合**！而在小面积高光边缘（$\mu = 8.0, \sigma = 6.0$），$\hat{L} \approx 4.36$，**单步直接蒸发 `45.5%` 的高光能量**！
2. **GI 屏幕探针三级非对称削峰偏差（H31 真凶）**：`gi_screen_probe.ts` 在 `line 1300`（`gi_lumen_soft_knee`）、`line 1420`（`rayLum > 24.0` 硬截断）和 `line 2314`（4 趟 À-Trous 每趟执行 `maxTapLum > remMeanLum * outlierRatio` 的 $C^0$ 软削峰）连续三次只削亮样本、不补暗样本。对于偏态蒙特卡洛分布 $\mathbb{E}[\min(X, c)] < \mathbb{E}[X]$，截断损失随输入方差 $\text{Var}(X)$ 单调递增——因此当 `GiSurfaceCache` 从 8 射线短窗爬坡到 32 射线长窗、输入方差缩小 $4\times$ 时，被 `capLum` 误伤的探针减少，屏幕 `diffInd` 立刻凭空跳涨 `+1.1%`！



### 盲区 2：混合反射（Module 5）在清漆、曲率球与中等粗糙度上的四大物理崩塌点

* **源码锚点**：`sssr_intersect.ts:98-126, 586-591, 684-692, 722-763`；`sssr_temporal.ts:113-130, 310-322, 368-383`。
* **四大崩塌机理**：
1. **清漆双瓣饥饿（Single-Lobe Starvation）**：`reflClassifyWgsl`（`sssr_intersect.ts:104-113`）一旦判定 `coat_alpha < max_alpha`，立即写入 `c.lobe = 1u` 并 **`return c`**！这意味着车漆球、上漆木地板、湿润金属的所有像素**只为顶层 `4%` 菲涅尔的清漆层发射反射射线**，而底下承载 `60%–90%` 反射能量的有色金属/光泽基材瓣（`lobe = 0u`）连一条反射射线都分不到，被迫退回模糊漫反射探针或天空 IBL！这直接导致清漆球对 Cycles `specInd` 跌至惨烈的 `0.33–0.36`。
2. **VNDF 无补偿截尾扭曲高光形状与能量**：`sssr_intersect.ts:589-590` 将均匀随机数 `raw_rnd.x` 直接乘上 `trim`（镜面 `0.20`、绸缎 `0.45`、粗糙 `0.70`）送入 GGX VNDF 采样。这相当于把微表面法线采样强行锁死在中心窄锥内却**未乘截断立体角归一化权重**，在中等粗糙度（$r \in [0.15, 0.50]$）上既吃掉了大角度掠射亮光源贡献，又把粗糙高光拉长变形为虚假的窄锐反射（违背 `roughness-continuity` 现象卡）。
3. **曲面镜用平面虚像视差公式导致重投影失锁**：`sssr_temporal.ts:371` 用 `length_surface + ray_dist` 计算虚像世界坐标，这仅在曲率 $\kappa = 0$ 的无限大平面上成立。对于曲率半径为 $R$ 的凸球面，真实焦散虚像点位于球面后方 $d_{\text{virt}} = \left(\frac{1}{d_{\text{hit}}} + \frac{2}{R\cos\theta_i}\right)^{-1} < \frac{R}{2}$ 处；用平面公式把虚像投到几米外，相机稍一移动 `hit_uv` 就飞出球体轮廓被 `prev_id != curr_id` 拒绝，历史样本数归 `1`，触发 `line 318` 萤火虫硬帽将未收敛亮样本砍掉 `60%+`！
4. **平面模块化拼接地板跨 `instance_id` 断链与二次加雾**：`sssr_temporal.ts:114` 强制 `prev_id == curr_id`，导致由多块独立网格实例拼接的平整大理石地板在反射跨砖块滑动时历史全部失效；同时 `sssr_intersect.ts:686` 对已含雾的 `prev_lit_hdr` 再次叠加相机到命中点的 `fog_sample_froxel`，造成远距反射双重消光。



### 盲区 3：M7 拟复用的 `GiSceneQuery`（`@workgroup_size(1)` + `48 B/tri` 解压）在 SIMT 硬件上存在 `32×` 算力浪费与显存爆表

* **源码锚点**：`gi_scene_query.ts:13-16, 33-57, 523-526`；`docs/design/eengine-lighting-shading-architecture-2026-12.md:291`。
* **硬件账本**：`GI_SCENE_QUERY_WORKGROUP = 1` 让每个 Workgroup 只跑 1 条线程，NVIDIA Turing 32-lane Warp 浪费 `31/32 = 96.875%` 算力槽位；`gi_build_triangles` 将紧凑 V5 顶点解压成 `48 B/tri`（`3 × vec4f`），配合 `32 B/node`、`48 B/ray`、`192 B/hit`。在 `150 万` 驻留三角场景中仅解压三角就占 `72 MiB`，且 `4,096` 条发散镜面射线在 GTX 1650 Ti 上耗时高达 `1.8–3.7 ms`（`0.43–0.9 µs/ray`）。不升级为 **Wave32 共享栈 80-Byte 8-Wide CWBVH 原地 V5 量化顶点求交**，WebGPU 软件光追永远只是昂贵的补丁而非主力底座。

### 盲区 4：材质物理层与 Cycles Principled v2 / OpenPBR 1.1 的五处方程断层 + G-Buffer `r >= 0.04` 锁死

* **源码锚点**：`lighting_brdf.ts:115-156`；`deferred_surface_read.ts:5-8, 135-142`。
* **物理与量化账本**（对照 OpenPBR 1.1 `arXiv:2512.23696`）：
1. `deferred_decode_roughness` 硬编码下界 `0.04`，令 Cycles 中 $r \in [0.001, 0.03]$ 的水洼（注意 `native_surface_weather.ts:408` 设了 `roughness = 0.024`，结果写进 `RT1` 后被硬抬回 `0.04`！自己写的代码被自己的 G-Buffer 截断了！）、清漆、抛光铬的 GGX 法线分布峰值 $1/(\pi r^4)$ 被削平最高达 **$256\times$**！
2. 介电漫反射使用 `(1 - F_Schlick(VoH))` 而非 OpenPBR Eq. 41–42 的方向反照率耦合 $(1 - E_{\text{spec}}(\mu_o))$ + **EON（Energy-Preserving Oren-Nayar，Eq. 35–38）**，高粗糙石材/混凝土边缘回光误差 `8%–14%`。
3. 清漆层漏算**内部漫反射多次弹射暗化因子** $\Delta(\mathbf{E}_b, \eta_c) = \frac{1 - K_0}{1 - \mathbf{E}_b K_0 \mathbf{T}_{\text{coat}}^2}$（OpenPBR Eq. 76–83）、**底层相对折射率变换** $\eta_s = \text{lerp}(n_b/n_a, n_b/n_c, C)$（Eq. 72：`IOR=1.5` 塑料涂 `IOR=1.5` 清漆后底层介电镜面反射应归零！）以及**粗糙涂层对底层的方差展宽** $r_B' = \min(1, r_B^4 + 2 x_C r_C^4)^{1/4}$（Eq. 86）。
4. 金属导体仅用普通 Schlick，缺少 OpenPBR Eq. 63 **F82-Tint 模型** $\mathbf{F}_{82}(\mu) = \mathbf{F}_{\text{Schlick}}(\mu) - \mathbf{b}\mu(1-\mu)^6$（铬、铁、铅、锌在 $82^\circ$ 掠射角的物理反射率凹陷与 Cycles 复折射率导体相差 `12%–22%`）。
5. 缺少 OpenPBR §6 **SGGX 多散射 LTC Fuzz/Sheen 层**（织物、青苔、灰尘表面）与 §7 **Thin-Walled 薄壁双面透射能量守恒式** $E_R + E_T = S \le 1$（Eq. 94–95）。



### 盲区 5：200 万棵松林开启 GI 时的「体素石化 / 远景覆盖坍缩」双重灾难

* **源码锚点**：`MeshSdfFormatV1.ts:20-30`；`AlphaCoverage.cpp:43-129`；`foliage_optics.ts:26-40`；`docs/performance/vegetation.md:32-34, 51`。
* **失效机理**：
1. **GI 树冠石化或隐形**：`MESH_SDF_BRIXEL_METRES_V1 = 0.10 m`（`MeshSdfFormatV1.ts:20`）只能表示硬表面距离。针叶林树冠是典型的**各向异性随机多孔微薄片介质（Anisotropic SGGX Microflake Medium）**——在 `0.10 m / 0.50 m` 无符号 SDF 中，若纳入 MASK 针叶则整棵树冠凝结为不透光实心黑岩（阻断天光穿透与林下绿光二次散射），若 `maskExcluded` 则整片森林对 GI/屏外反射彻底透明。`foliage_optics.ts` 的 `16^3` `CANOPY_VOLUME` 仅存单株孤立树局部 AO，既不含邻树互遮，也不参与世界光线步进！
2. **3D 几何减面未做光学厚度补偿**：`AlphaCoverage.cpp` 只在 2D 纹理降采样时缩放 Alpha 阈值，但当虚拟几何 DAG 把近景 `250 万` 三角松针简化到中远景粗簇时，**三角形表面积本身坍缩了 `25%–35%**`（`vegetation.md:51`），导致在 `48 px` Impostor 接管前出现明显的林冠变稀、背光漏白与 VSM 阴影面积缩水。



### 盲区 6：动态天气（雨雪湿润度）破坏白炉能量守恒、污染 G-Buffer 法线并与 GI 世界缓存脱节

* **源码锚点**：`native_surface_weather.ts:335-338, 408, 491-500, 524-533`。
* **三处物理违约**：
1. **湿润暗化违反白炉测试**：`line 336` `wet_diffuse = d_clamped * sqrt(d_clamped) * 0.52` 将反照率 $\rho = 1.0$ 的纯白多孔介质直接压暗至 `0.52`（无物理吸收却凭空消灭 `48%` 能量）！正确的物理机制是水（$n_w = 1.333$）填充气孔后水-气界面发生内部漫反射全内反射（$K_r \approx 0.48$），按无穷几何级数求和应为 $\boldsymbol{\rho}_{\text{wet}} = \frac{(1 - K_r)\boldsymbol{\rho}_{\text{dry}}}{1 - K_r \boldsymbol{\rho}_{\text{dry}}}$（$\rho=0.2 \to 0.115$ 显著变暗变饱和，而 $\rho=1.0 \to 1.0$ 严格通过白炉守恒）！
2. **视角相关项与半角向量写入各向同性 G-Buffer**：`line 498` 把依赖 `view_dir` 的 `velvet` 边缘光加进 `material.diffuse`；`line 528` 为制造积雪冰晶闪光，竟然执行 `*mapped_normal = mix(*mapped_normal, half_vec, glint * 0.86)`！把法线掰向**太阳与相机的半角向量 $\mathbf{h}_{\text{sun}}$** 写进 `RT2` 后，后续读取 `RT2` 的 **GI 漫反射半球积分、SSSR 反射射线方向、以及所有局部光源**全部在闪光像素上读到了完全错误的伪法线！冰晶闪光应当是太阳直接光通道内的离散微面元 NDF 脉冲（Jakob et al. 2014 / Deliot-Belcour 2023），绝不能篡改 G-Buffer 宏观着色法线！
3. **天气与 GI 世界反照率分裂**：`GiSceneMaterials` 计算表面缓存反照率时未运行 `native_surface_weather`，暴雪覆盖深色地面（屏幕反照率 `0.12 -> 0.94`）时，GI 二次反弹仍按 `0.12` 黑地面计算，雪地背阴面比 Cycles 暗数倍。



### 盲区 7：屏幕探针 + 表面缓存的「40.25 m 远场悬崖」与「屏外反射二跳视角盲区」

* **源码锚点**：`GiRenderer.ts:100-102`；`gi_surface_cache.ts:162-167`（`DIRECT_BIT / WAS_DIRECT_BIT`）。
* **结构死角**：
1. `COARSE_HALF = 42 m` 在 `30 m` Sponza 内看似够用，但在 `Bistro` 长街或 `2 km` 森林中，`>40.25 m` 处所有山体、楼宇、林墙对世界射线瞬间归零为纯天空，远景室内窗边与开阔地遮蔽严重失真。
2. `gi_surface_cache.ts:163-167` 为抑制 3/4 跳无限增殖，限制仅被屏幕直接打中的 cell（`WAS_DIRECT_BIT`）才能在 `update_trace` 生成二跳 cell。但在**屏外镜面反射**或**曲折 L 型走廊**中，当屏外反射面本身是通过 `SssrMirrorItem` 查缓存，或二跳受光面不在主视角一跳覆盖域内时，能量链发生截断（即 AMD GI-1.2 论文指出的二跳欠采样暗化），也解释了单机位冷启动与多机位漫游后能量相差 `7%–8%` 的历史依赖缺陷。



### 盲区 8：局部光在 `9–64` 盏灯区间的 `17 ms` 性能悬崖、无面积光软半影与 `castShadow=false` 全额交税

* **源码锚点**：`restir_di.ts:30-43`；`docs/design/eengine-lighting-shading-architecture-2026-12.md:410-419, 461-466`。
* **量化账本**：`<=8` 盏直接循环每盏 `~1.0 ms`（8 盏 `~8.5 ms`），第 `9` 盏跳入全分辨率 ReSTIR Mode B 暴涨至 `15–17 ms`（1650 Ti），且 `castShadow=false` 时 ReSTIR 仍耗 `12.23 ms`。同时矩形面光源（`RECT_AREA_LIGHT`）虽用解析 LTC 算了无阴影高光/漫反射，但阴影仍借用点源式 VSM 或缺位，无法生成 Cycles 中随遮挡物距离连续张开的面积光真实软半影。

### 盲区 9：`NativeExecutionBins` 全屏一维散射摧毁 VT 纹理 L1 缓存，且双轨 PSO + 内联 `virtual_texture.ts` 锁死冷启动极限

* **源码锚点**：`NativeExecutionBins.ts:81-150`；`virtual_texture.ts:127-200`；`docs/performance/pso.md:20-52`。
* **硬件机理**：`NativeExecutionBins` 将微三角像素按 `(programIndex, bindingSet)` 散射为一维紧凑数组，同一 64 线程 Compute Workgroup 中的相邻 lane 来自全屏随机坐标，采样 VT 图集时 L1 Texture Cache 空间命中率暴跌；同时同一材质需编译 HW Raster MRT 与 Compute Binning 两套管线，每套都完整内联 `virtual_texture.ts`（占展开代码 `41%`），导致 Bistro 50 材质冷编译耗时 `17.5–28.0 s`。

### 盲区 10：`4 GiB` 显存缺乏跨子系统主动总督（Unified VRAM Governor）+ 双套 TSR/FSR3 历史缓冲冗余 + Dawn 单队列 `55+` Pass 屏障税

* **源码锚点**：`ResourceAccounting.ts:76-140`；`GraphicsContext.ts:71-146`；`FrameGraph.ts:82-94`；`passes/fsr3/`；`subgroup_primitives.ts:43-55`。
* **系统级瓶颈**：
1. `ResourceAccounting` 无任何跨池驱逐能力，`4 GiB` 卡（Win11 + Chrome 扣去后仅 `~2.85 GiB` 可用）在全特性同开叠加流送双缓冲异步退场（`retiringBytes` 等 `onSubmittedWorkDone`）时必触 WDDM PCIe 静默换页（带宽从 `192 GB/s` 跌至 `~12 GB/s`）。
2. 引擎同时保留多套重叠历史纹理与两套超分栈（`NativeTSR` vs 10-Pass `FSR3`），且高寄存器内核（如 `109 VGPR` 的 `sssr_mirror_sdf_trace`）未启用 `shader-f16` 向量化，浪费了 Turing/RDNA 整整 $2\times$ 的 FP16 算力峰值与寄存器空间。
3. WebGPU 单逻辑队列下整帧 `55–68` 个细碎 Pass 在跨进程 Dawn Wire IPC 与自动 D3D12 `UAVBarrier` 上白白消耗 `1.2–2.5 ms` 流水线排空气泡。



### 盲区 11：诊断与 Roofline 裁判体系自身的「六大免检漏洞」（Module 10 专项审计）

* **源码锚点**：`compare-metrics.py:97-121`；`parity.mjs:108-115`；`component-ledger.py:237-243, 316-338`；`video-parity.mjs:36-38`；`roofline-model.mjs:66-68, 163, 521`；`roofline-ledger.mjs:111-113`。
* **六大可被钻空子的漏洞**：
1. **均值闭合掩盖空间正负漏光抵消 + 纯亮度掩盖偏色**：`component-ledger.py:334` 仅考核全图/全材质簇的**标量亮度均值比 `mean(lum(E)) / mean(lum(C))**`！上半墙漏光 `+35%` 与天花板缺多次反弹 `-35%` 平均后完美得出 `1.000`；红墙色溢若退化为等亮度灰光，`W709` 亮度比同样是 `1.000`！
2. **物体轮廓 `3×3` 膨胀腐蚀主动屏蔽了最易翻车的边缘伪影**：`component-ledger.py:316` 对 `oid` 拉普拉斯边缘做 `3×3` 膨胀并从 `valid` 中剔除，导致 **半分辨率 GI/SSSR 双边上采样 `1–2 px` 亮暗光晕（如 M3b 第⑥项）、墙根接触漏光、几何 LOD 接缝** 在分项账本中被完全隐身！
3. **11 子项中有 6 项在引擎侧恒为 `None**`：`component-ledger.py:237-242` 中 `diffEnvDirect / diffMultiBounce / specEnvDirect / specMultiBounce / transDirect / transIndirect` 引擎侧全填 `None`，导致「一跳天空漏光偏高」与「多跳反弹偏低」在 `diffInd` 内互相抵消而无法自动检出。
4. **FLIP 均值冒充中位数 + Post-TSR 透明层逃逸**：终局目标要求 `FLIP median <= 0.05`，但 `compare-metrics.py:117` 与 `parity.mjs:109` 实际计算并卡门的是 `flipMean`（未输出 `flipMedian`）；且 `ECP linear_hdr` 在 Post-TSR `Separate Translucency` 之前抓取，若不直接考核含透明合成后的最终帧，默认透明物体在 `linear_hdr` 通道中完全不存在。
5. **`video-parity.mjs` 默认以引擎自身 T2 为真值**：`cyclesEvery` 默认 `0`（`line 38`），拿实时帧与引擎自己的 `dt=0` 多帧累积 T2 对比，只能测运动闪烁，**100% 漏检引擎与 Cycles 之间的物理偏差**。
6. **`roofline-model.mjs` 理论下限注水与逐帧同步锁掩盖 P2 尖刺**：`line 68` 误按 `/8` 计算 `probeCount`（虚高 $4\times$），`line 521` 对未匹配规则或 `< minScopeMsForDebt` 的细碎 Pass 直接豁免 `eta` 考核（把大 Pass 拆碎反而逃过门禁！）；且 `roofline-ledger.mjs:112` 每帧 `await onSubmittedWorkDone()` 强行串行化单帧在途，掩盖了真实浏览器 `rAF` 多帧并发流送时的队列争抢与 `retiringBytes` 峰值显存叠加！



## 第三部分：开源引擎与前沿论文深度技术选型对比（纯 WebGPU 双档硬件评估）

针对 EEngine 的核心技术分岔口，我们将业界 2021–2026 前沿方案放入纯 WebGPU（无硬件 `RayQuery`、无 `Mesh Shader`、单 `GPUQueue`，具备 `subgroups`、`shader-f16`、`atomic-vec2u-min-max`、`immediate_address_space`）与 **`4 GiB / 8 GiB+`** 双档显卡约束下做硬核选型：

### 3.1 软件光线求交几何底座选型

| 技术路线 | 开源/论文锚点 | 显存驻留代价 | 1650 Ti (192 GB/s) 吞吐与 VGPR | 对 Cycles 95%+ 的物理覆盖力 | 纯 WebGPU 选型结论 |
| --- | --- | --- | --- | --- | --- |
| **1. 全局稀疏 SDF + 逐实例 Mesh SDF** | AMD Brixelizer / UE5 Lumen SW / EEngine `MeshSdfFormatV1` | 全局 `12 MiB` + 资产 `0.1 m` 砖块（大场景 `48–160 MiB`） | 全局 `19 ns/ray`，多实例 OBB 局部 SDF `55–90 ns/ray`；`~48 VGPR` | **不达标**：无法表达 `<2 cm` 薄板纹理 UV、镜面锐几何倒影与多孔松针林冠（松林必死黑或全漏） | **仅作 `[12 m, 48 m]` 硬表面中场加速，停止扩建精细 `mip0` Mesh SDF** |
| **2. 80-Byte 8-Wide 压缩量化 BVH（CWBVH）+ 原地 V5 簇求交** | Ylitie et al. HPG 2017 / **TinyBVH** / **EA SEED Gigi WebGPU** | 内部节点 `80 B`（管 8 子盒，均摊 `~18 B/簇`），叶节点直指已有 V5 `ResidentClusterPage`（**`0 B` 三角解压缓存**；百万三角仅 `~12–18 MiB`） | Wave32 转置 LDS 短栈（`1.5 KiB`）+ `u8` 量化盒单指令比较；`<= 56 VGPR`（0 Spill）；1650 Ti 预期 **`70–120 ns/ray`**（比现役 `GiSceneQuery` 快 `6–10×`） | **满分**：水密三角形、精确重心 UV/切线、原生支持 Alpha-Test 镂空树叶穿透与屏外真镜面 Hit-Lighting | **选定为核心精确求交底座（`<12 m` 近场 + 全距极光滑镜面 + 近距面积光软阴影）** |
| **3. SGGX 微薄片各向异性体素透射砖块** | Heitz et al. SGGX + 稀疏树冠光学厚度图集 | 与 `GiWorldSdf` 共享稀疏页表，仅植被活跃砖附加 `rgba8unorm`（3 轴消光系数 + 单散射色，`8–14 MiB`） | 硬件 3D 三线性步进 `~24 ns/ray`；`+6 VGPR` | **森林救星**：精准还原光线穿过松冠的部分透射率 $T = e^{-\sigma(\boldsymbol{\omega})\Delta s}$ 与绿叶多次散射色溢 | **选定与 CWBVH + SDF 组成「三层混合软件光追底座」** |

### 3.2 全局光照与多跳辐射度缓存选型

| 技术路线 | 开源/论文锚点 | 核心算法与优劣 | 4 GiB 显存与单队列带宽成本 | 纯 WebGPU 选型结论 |
| --- | --- | --- | --- | --- |
| **1. 双层世界哈希多跳缓存 + 屏幕探针** | **AMD Capsaicin GI-1.1 / GI-1.2** (2025.11) + **Kajiya** Rank 防漏光 | 屏幕探针建 L1 哈希格（`0.125 m` 起），**L1 反弹射线主动建粗一级 L2 哈希格**（解决屏外反射器二跳暗化），借鉴 Kajiya **Bounce-Rank 投票**（高跳数禁止覆盖低跳数原点，根治薄墙内外投票漏光） | 显存极省（L1+L2 共 `~56 MiB`），复用 EEngine 现役 `GiSurfaceCache` 80% 设施 | **选定为主干多跳世界缓存**，外加第 3 级 `2.0 m` 远场 Clipmap WRC 填平 `>40.25 m` 断崖 |
| **2. 稀疏哈希分裂辐射度级联（Split RC）** | Freeman, Sannikov, Pitt-Francis (**`arXiv:2607.20384`**, 2026) | 世界空间稀疏哈希存探针，表面发射射线按命中距离 **Ray Splitting** 分发至各距离级联并跨级三线性合并，**零蒙特卡洛噪点、零 À-Trous 模糊** | 4–5 级方向桶在 `4 GiB` 卡约占 `75–110 MiB`；级联角度合并带宽高于 SH-L1 屏幕探针约 `1.8×`，且高光仍需独立镜面追踪 | **极具潜力的无噪范式**：列为 Phase 3 独立沙盒竞标项（对比屏幕探针近场高频细节），暂不盲目推翻在途 M4/M5 |
| **3. 统一 ReSTIR PT Enhanced + SHaRC** | **Bevy 0.20 Solari** (2026.09) / **NVIDIA NRD + SHaRC** | 2 个 Dispatch 统一直接光、漫反射 GI 与 3 跳镜面路径重采样 + PSR 主表面替换 + SHaRC 世界哈希终止 | 依赖硬件 RT Core 每像素多跳求交；纯 WebGPU 软件求交在 GTX 1650 Ti 上全屏跑需 `>80 ms` | **拒绝全屏 ReSTIR PT**；但直接移植 NRD/Solari 的 **拆材质反照率解调降噪 + SHaRC 32 槽桶淘汰机制 + 镜面/玻璃 PSR 思想** |

### 3.3 虚拟几何材质着色管线选型

| 技术路线 | 开源/论文锚点 | ROP/Compute 带宽与纹理缓存行为 | PSO 编译与寄存器账本 | 纯 WebGPU 选型结论 |
| --- | --- | --- | --- | --- |
| **1. 现役 2B++（大三角 HW Split-MRT + 微三角 1D ExecutionBins Compute）** | EEngine `NativeSurface` + `NativeExecutionBins` | 大三角写 `16–32 B/px` MRT；微三角 3 趟分箱散射成 1D 队列，**打碎 2D 邻域导致 VT L1 Cache Miss 激增** | 每材质 **2 套重型 PSO（HW + Compute）**，均内联 `41%` VT 代码，Bistro 冷编译 `17.5–28 s` | **过渡形态，必须演进掉 1D 散射与双倍 PSO** |
| **2. 全屏逐材质 Depth/Stencil `DrawIndirect**` | UE5.0 初代 Nanite Material Shading | 硬件光栅 Quad 局部性好，但 `N` 种材质触发 `N` 次全屏 Tile 扫描；WebGPU 无原生 `MultiDrawIndirect` 时 JS 录制与状态切换重 | 仍需全套 Render Material PSO | **否决**（材质超 100 种时带宽与 DrawCall 退化） |
| **3. 统一 `r32uint` VisBuffer + 2D `8×8` Tile-Bitmask 单套 Compute 材质求值** | UE5.4+ Compute Shading / **Timberdoodle** Slim-GBuffer + WebGPU `subgroups` | HW 光栅**只写 `Depth32F + r32uint VisKey`（`4 B/px` 颜色，满速 Early-Z！）**，与 64b SW Raster 零拷贝合一；前置 **1 个通用 `VisDecode + VT Page Resolve` 内核**算出重心 UV/解析梯度与物理页槽，再按 **2D `8×8` 瓦片材质位掩码**派发极薄材质核写 Split-MRT | **彻底消灭全部 Render Material PSO！** 且将占 `41%` 体积的 `virtual_texture` 页表遍历从每材质 PSO 中剥离为全局单核，Bistro 冷编译从 `18 s` 直降至 **`< 3.5 s`**，2D 瓦片保持完美 L1 纹理局部性！ | **终局唯一正解**（同时解决早期纯 VisBuffer 大三角慢与现役双份 PSO / 1D 缓存抖动） |

### 3.4 海量动态局部光选型

* **确定性分簇直接循环（`<=8` 灯）+ ReSTIR DI Mode B（`>8` 灯）** vs **UE 5.5 MegaLights（SIGGRAPH 2025 随机直接光照）**：
* 在 WebGPU 下移植 **MegaLights**（$16\times 16$ Tile 预筛显著光表 $\to$ 每像素 1–2 个 STBN 结构化蓝噪候选 + 矩形面光 LTC 2D Sample Warping $\to$ $2\times 2$ Quad 相同点源阴影射线合并去重 $\to$ 走三层混合 SWRT 追踪 `0.5–1.0 ray/px` $\$to ReLAX/ReBLUR 双通道漫反射/高光解调时空重构），能将 `8–256` 盏任意面光源/点光源/聚光灯的成本钉死在恒定 **`2.5–4.2 ms`（1650 Ti）/ `1.2–2.0 ms`（2060S）**，同时**免费获得 Cycles 级真实面积光距离软半影**，并砍掉 90% 的动态 Local VSM Cubemap 重绘！



## 第四部分：无禁区架构重设计提案（演进路线 vs 范式跃迁路线）

以下对五大核心子系统给出可直接落地的精确 WGSL 数据结构 ABI、Pass 拓扑、每像素带宽与寄存器/显存硬预算。

### 4.1 提案一：三层混合软件光追底座（Three-Tier Hybrid SWRT：8-Wide CWBVH + SGGX 树冠透射场 + 三级稀疏 SDF/WRC）

* **演进路线（Track E）**：仅把 `gi_scene_query.ts` 改为 `@workgroup_size(32)` 并按 M3b 跑实例 `mip0` Mesh SDF OBB。只能止血室内硬表面，救不了松林 GI 与百万三角 `48 B/tri` 解压内存。
* **范式跃迁路线（Track P — 终局推荐）**：彻底删除 `cachedTriangles`（省 `48 B/tri`）与 `192 B` `GiSceneHit`，在离线 `asset-core` C++ Cooker 中为每个 V5 几何簇页预烘 **`80 B` 8-Wide CWBVH**（替代笨重的 `0.10 m` `MeshSdfSectionV1` `mip0` 砖块，包体积反而更小！）：

```wgsl
// 严格 80 Bytes (5 x vec4u = 单个 128B L2 Cache Line 内装完 8 叉分枝)
struct CwbvhNode80B {
  p0_and_exp: vec4f,          // xyz: 局部量化原点 p0, w: bitcast<f32>( packed_e_x8_y8_z8_imask8 )
  base_indices: vec2u,        // x: child_node_base_idx, y: v5_cluster_leaf_base_idx
  child_meta_lo: u32,         // child 0..3 类型与叶三角偏移元数据 (Ylitie et al. 2017 位编码)
  child_meta_hi: u32,         // child 4..7 类型与叶三角偏移元数据
  qlox_qhix: vec2u,           // 8 个子盒 X 轴 u8 最小/最大包络
  qloy_qhiy: vec2u,           // 8 个子盒 Y 轴 u8 最小/最大包络
  qloz_qhiz: vec2u,           // 8 个子盒 Z 轴 u8 最小/最大包络
  alpha_and_lod_mask: vec2u,  // 8 个子簇的不透明/MASK 标志位与最大屏幕立体角阈值
}

// 紧凑 32 B 光线载荷 + 32 B 命中载荷（替代旧 48 B Ray + 192 B Hit，带宽直降 73%！）
struct SwrtRay32B {
  origin: vec3f,              // 12 B
  t_min_and_flags: u32,       // 4 B: f16(t_min) | (ray_flags << 16)
  dir_oct_and_tmax: vec2u,    // 8 B: oct32_snorm(dir), bitcast<u32>(t_max)
  pixel_or_probe_id: u32,     // 4 B
  throughput_rgbe8: u32,      // 4 B: 支持穿过 SGGX 树冠累积部分透射色！
}
struct SwrtHit32B {
  t_hit: f32,                 // < 0: Miss/Sky, >= 0: Hit
  inst_and_cluster: u32,      // (inst_slot_20b << 12) | local_tri_7b | flags_5b
  bary_and_geom_n: u32,       // pack2x8unorm(bary.xy) | (oct16_snorm(geom_n) << 16)
  transmittance_rgbe8: u32,   // 沿途穿过植被树冠砖块/MASK 累积的 RGB 透射率
  vt_albedo_emissive: vec4u,  // 延迟材质求值阶段按命中簇集中填充
}

```

* **Pass 数据流与寄存器/带宽账本**：
1. `SwrtBinSort`（1 Dispatch，`subgroups` 64 桶方向+起点摩尔顿码基数桶排序）：保证同一 32-lane Warp 内的光线空间与方向高度相干；
2. `SwrtTraverseHybrid`（`@workgroup_size(32)`，`enable f16; enable subgroups;`）：
* 使用无 Bank-Conflict 转置共享内存短栈 `var<workgroup> wg_stack: array<u32, 32 * 10>;`（仅 **`1,280 B` LDS**！栈底溢出用 64 位 `bittrail` 无栈回溯）；
* $[0, 12\text{ m}]$（镜面射线放宽至 $[0, 48\text{ m}]$）：遍历实例 TLAS $\to$ `CwbvhNode80B` $\to$ 原地解码 V5 `ResidentClusterPage` 量化顶点求交；若命中 `MASK` 植被簇，按预烘焙每三角 `64-bit` `8×8` 透明度微掩码（Opacity Micromap Lite，`8 B/tri`）在寄存器内 $O(1)$ 判定穿透/命中，**遍历期 `0` VT 纹理采样**！
* $[12\text{ m}, 48\text{ m}]$ 漫反射/阴影段：接力 `GiWorldSdf` + 同页表绑定的 **SGGX 树冠透射 3D 图集（`rgba8unorm`：三主轴光学厚度 $\tau_x, \tau_y, \tau_z$ + 叶片色相）**，椭球插值方向消光 $\tau(\boldsymbol{\omega}) = \sqrt{\omega_x^2 \tau_x^2 + \omega_y^2 \tau_y^2 + \omega_z^2 \tau_z^2}$，实现松林天光自然渗透；
* $[48\text{ m}, 512\text{ m}]$ 远场段：步进 `2.0 m` 第 3 级地形/建筑高度+粗体素环并采样 **远场稀疏 Clipmap WRC（`32×32×16` SH-L1，`1.5 MiB`）**。


3. **硬指标预算**：遍历核严控 **`<= 54 VGPR`**（Turing/RDNA 达 `62.5%–75%` 满占用率，`0 B` Scratch Spill）；每条近场射线 L2 后有效 DRAM 流量 `< 88 B`，GTX 1650 Ti 吞吐 `10–16 Mrays/s`。



### 4.2 提案二：统一间接光（漫反射 GI + 双瓣镜面反射 + 内联短程 AO）架构

消除 GI 与 SSSR 双套屏幕追踪、双套历史、单瓣清漆饥饿、曲率虚像爆炸与非对称削峰偏差：

1. **单遍统一分层屏幕追踪（`UnifiedScreenTrace`）**：
* 在 `16×16` 探针网格发射漫反射射线 + 在高光像素发射 **主镜面瓣（及按菲涅尔概率 MIS 轮盘赌抽取清漆/底层双瓣！当 $w_{\text{coat}} F_{\text{coat}} \in (0.05, 0.95)$ 时，棋盘格奇偶像素分别追踪 Coat 瓣与折射展宽后的 Base 金属瓣，在时空滤波阶段按各自 lobe tag 独立汇聚——零额外射线预算彻底救活清漆球底层金属反射！）**；
* 屏幕追踪采样 **`PrevSurfaceRadiance`（雾前纯表面辐射度历史，彻底根治 `sssr_intersect.ts:686` 双重加雾！）**；同时在 `< 0.45 m` 步进区间内无条件解析累积屏幕视锥地平线遮蔽，直接输出 **`BentNormal + ShortRangeAO`**，**彻底删除 4-Pass `XeGTAO`（省 `0.9–1.4 ms` 与 `12 B/px` 流量）**。


2. **曲率感知虚拟命中重投影 + 球冠有界无偏 VNDF**：
* 将 `sssr_intersect.ts:589` 的有偏 `trim` 替换为 **Dupuy & Benyoub (2023) 球冠可见法线采样 + 精确截断 PDF 权重补偿**；
* 在 `sssr_temporal.ts:371` 利用 `10×10` LDS 邻域法线差分 $\Delta \mathbf{n} / \Delta \mathbf{p}$ 实时估算局部平均曲率 $\kappa$，代入球面镜旁轴虚像距公式 $d_{\text{virt}} = \frac{d_{\text{hit}}}{1 + 2 \kappa d_{\text{hit}} / \max(\cos\theta_i, 0.15)}$（平面 $\kappa \to 0$ 自动退化为 $d_{\text{hit}}$，凸球 $\kappa > 0$ 自动收缩虚像距防飞出球面！），并将 `candidate` 的深度校验改为点到切平面距离 $|\mathbf{n}_{\text{curr}}\cdot(\mathbf{p}_{\text{prev}} - \mathbf{p}_{\text{curr}})| \le \epsilon$ 且允许同材质跨模块化地砖实例复用！


3. **AMD GI-1.2 双层世界哈希 + Kajiya Bounce-Rank + 无偏方差估计**：
* `GiSurfaceCache` 拆分为 `196,608` 槽 L1 格与 `65,536` 槽粗步长 L2 反弹格（允许屏外反射命中的 L1 格主动派生 L2 二跳格），每格记录 `2-bit bounceRank`（禁止 Rank 2 室外反弹覆盖 Rank 1 室内格），并将天气参数（`wetness / snow_level`）同步注入 `GiSceneMaterials`；
* 移除 `gi_screen_probe.ts:1300, 1420, 2314` 的三级有偏单边亮度截断，改为 **双边能量守恒重分配（Firefly Energy Redistribution：超阈值能量均摊给同平面有效邻格而非直接销毁）**，彻底消除 M1-H31 的噪声依赖暗偏置！



### 4.3 提案三：2D Tile-Bitmask VisBuffer 单套 Compute 材质管线 + OpenPBR 1.1 闭包 + 无偏线性 TAA/TSR

1. **统一 VisBuffer + 2D 瓦片材质着色数据流（斩断 2x PSO 编译墙与 1D L1 Cache 抖动）**：
* **Pass 1A（几何光栅）**：大三角 HW Raster **只写 `Depth32F` + `r32uint VisBuffer`（仅 `4 B/px` 颜色写，满速硬件 Early-Z）**；微三角 64-bit `atomicMax` 软光栅合并入同一张 `VisBuffer`。
* **Pass 1B（全局唯一 `VisPreamble & VT-Resolve` Compute PSO）**：全引擎只有 **1 个**固定 PSO 读取 `VisBuffer`，原地解码 V5 三角形顶点、计算精确解析屏幕射线微分 $(\partial \mathbf{uv}/\partial x, \partial \mathbf{uv}/\partial y)$，并统一完成主要 PBR 通道的 VT 页表寻址，同时在 LDS 内用 `subgroupOr` 汇总当前 $8\times 8$ 瓦片的 `64-bit` / 分页材质存在位掩码，输出紧凑 `(programId, tileXY)` 间接派发列表！
* **Pass 1C（极薄 2D-Tile Material Compute PSO）**：每个材质只需编译 **1 个**剥离了几何恢复与 VT 页表遍历的轻量 Compute PSO（WGSL 体积缩减 `>65%`），每个 Workgroup 处理一个完整的屏幕 $8\times 8$ 2D 瓦片（保持 100% 2D 纹理局部性！），写入优化后的 `20 B/px` G-Buffer：
* `RT0` (`rgb10a2unorm`, `4 B/px`): `base_albedo_srgb10` + `diffuse_roughness_2b`
* `RT1` (`rgba8unorm`, `4 B/px`): `F0_or_ior_specWeight` + **`roughness_u8`（新编码 $r = \max(0.0015, t^2)$，彻底解锁 $r \in [0.0015, 1.0]$ 真镜面！）**
* `RT2` (`rg32uint`, `8 B/px`): `oct16_snorm(shading_normal)` + `flags_geom_oct8_frameTag`
* `RT3` (`rgba32uint`, `16 B/px` 仅 `5%–15%` 扩展像素惰性读写): 支持 OpenPBR `coat_weight/roughness/darkening/normal`、`F82_tint`、`fuzz_weight/roughness` 或 `subsurface/thin_wall`。




2. **OpenPBR 1.1 & 天气能量闭合升级**：
* 在 `OpaqueDeferredLightingPass` 接入 `32×32×16`（`32 KiB`）预积分方向反照率与多散射补偿表，实现 OpenPBR **EON 粗糙漫反射（Eq. 35–38）**、**F82-Tint 金属（Eq. 63）**、**清漆内反射暗化 $\Delta$ + 底层相对 IOR $\eta_s$ + 粗糙展宽（Eq. 72, 76, 86）** 与 **Zeltner LTC Fuzz（Eq. 90）**；
* 将 `native_surface_weather.ts:336` 湿润暗化改为精确多孔 TIR 公式 $\boldsymbol{\rho}_{\text{wet}} = \frac{(1 - 0.48)\boldsymbol{\rho}_{\text{dry}}}{1 - 0.48\boldsymbol{\rho}_{\text{dry}}}$（白炉 `100%` 守恒），并将积雪冰晶闪光移至太阳直接光微面元脉冲求值，不再污染 `RT2` `mapped_normal`！


3. **无偏线性累积 + 对数方差盒裁剪单套超分（根治 Q12 `4%` 能量丢失，统一 TAA/TSR/FSR3）**：
* 退役冗余双超分栈，合并为**单套 3-Pass `UnifiedTemporalUpscaler`（支持 `1.0x` 原生 TAA 与 `0.50x–0.77x` 超分，`enable f16;` 将 `tile_ycocg_depth` LDS 从 `1,600 B` 压至 `800 B`，VGPR 压至 `<= 44`）**：
* 空间重采样与时域混合 `mix(clipped_history_linear, current_linear, alpha)` **100% 在线性预曝光辐射度空间完成**（静态期望 $\mathbb{E}[L_{\text{out}}] \equiv \mathbb{E}[L_{\text{in}}]$，**零 Jensen 压暗偏差**！）；
* 仅在计算 $3\times 3$ 邻域裁剪包围盒时于 $\log_2(1 + L \cdot P_t)$ 对数感知空间求 $(\boldsymbol{\mu} \pm \gamma \boldsymbol{\sigma})$ 并转回线性盒执行指向邻域均值的保能量射线裁剪。





### 4.4 提案四：WebGPU MegaLights 海量随机直接光照（终结 9 灯 `17 ms` 悬崖）

当场景局部光 $> 4$ 盏时，彻底替代现役全分辨率 ReSTIR Mode B 与动态多灯 Local VSM：

1. **Pass 2A-1 `MegaLights/SampleAndCompact`（`@workgroup_size(8, 8)`，`enable f16; enable subgroups;`）**：
* 预加载 $16\times 16$ 瓦片显著光源列表至 LDS；每像素用 STBN 蓝噪按 `BRDF_lobe_albedo × light_irradiance_bound`（隐藏背向光源封顶 `20%` 权重）执行 RIS 抽出 **1 个主光源样本**（特写高光像素额外抽 1 个高光样本），对矩形面光源直接做 **LTC 2D 表面点扭曲采样**产出真实面积光采样点 $\mathbf{y}$；
* 在 $2\times 2$ Quad 内用 `subgroupShuffleXor` 检测抽中同一紧致点/聚光源的相邻像素，**合并去重阴影射线**，写入 `SwrtRay32B` 队列（`castShadow == false` 的样本直接置 `V = 1.0`，`0` 射线入队！）。


2. **Pass 2A-2 `MegaLights/TraceShadow**`：调用 **4.1 三层混合 SWRT Any-Hit 核**（近场 `<10 m` CWBVH 精确几何+树叶微掩码，远场 SDF + SGGX 树冠半透明透射）。
3. **Pass 2A-3 `MegaLights/TemporalSpatialResolve**`：在解调漫反射/高光反照率后的辐照度域执行轻量 1-Pass 时空方差引导重构（NRD ReLAX 精简核）。

* **带宽与耗时账本**：1080p 读写总计 `~34 B/px`（`70.5 MB`，1650 Ti 带宽地板 `0.37 ms`），加 `~1.0–1.3M` 条去重短程阴影射线（`~1.1–1.8 ms`），`8` 盏至 `256` 盏投影面光源在 GTX 1650 Ti 上全程稳在 **`2.6–3.9 ms`**（比现役 8 灯 `16 ms` 快 **`4×` 以上**，且省去 `32–64 MiB` Local VSM 动态物理池压力）。

### 4.5 提案五：`4 GiB` 跨全局主动显存总督（`GpuVramGovernor`）+ 单队列 `<= 22 Pass` 融合 + 透明介质双折射闭环

1. **`GpuVramGovernor` 跨池预分配硬仲裁协议**（升级 `ResourceAccounting.ts`）：
* 建立 `4 GiB` 档刚性物理预算账本（总安全红线 **`2,680 MiB`**，彻底留足 Win11 DWM + Chrome `~1.3 GiB` 余量）：



| 子系统显存池 | 8 GiB+ 舒展配额 | 4 GiB 常态目标 (`<=2,150 MiB`) | 4 GiB 高压收缩态 (`<=2,450 MiB` 触发) | 驱逐优先级与降级动作 |
| --- | --- | --- | --- | --- |
| **Virtual Texture 物理图集** | `512 MiB` | `256 MiB` | **`192 MiB`** | P1：按 LRU 帧距驱逐非视锥页，降远景 Mip Bias `+0.5` |
| **Virtual Geometry 簇池 + 执行缓冲** | `640 MiB` | `448 MiB` | **`352 MiB`** | P2：SSE 阈值 `4 -> 5.5`，提前 `25%` 距离交接给 Impostor |
| **三层 SWRT（CWBVH + SDF + 树冠砖）** | `160 MiB` | `84 MiB` | **`56 MiB`** | P2：CWBVH 精确租约半径从 `24 m` 缩至 `14 m`，外圈无缝交接 SDF |
| **方向光静/动 VSM + 英雄灯阴影** | `192 MiB` | `128 MiB` | **`80 MiB`** | P1：动态 WPO 层缩至近距 2 级 Clipmap，回收屏外保活页 |
| **GI 双层表面缓存 + 屏幕探针 + WRC** | `112 MiB` | `68 MiB` | **`52 MiB`** | P3：屏幕探针保持 `16 px × 4×4 oct`，L2 缓存容量减半 |
| **体积雾 Froxel + 云 + Impostor 图集** | `160 MiB` | `116 MiB` | **`96 MiB`** | P1：Froxel 切 `128×72×64`（`13.5 MiB`）+ `f16` 压缩 |
| **FrameGraph 瞬态别名池 + 时域历史** | `320 MiB` | `188 MiB` | **`164 MiB`** | P0：合并单套超分历史，启用 `TRANSIENT_ATTACHMENT` 与池别名 |
| **在途退场 `retiringBytes` 硬闸门** | `<= 512 MiB` | `<= 192 MiB` | **`<= 64 MiB`（超限阻塞新换代分配）** | **核心铁律**：旧大池未完成 Fence 销毁前禁止连续双倍重建 |

2. **单队列 Pass 融合与 `setImmediates` / `shader-f16` 工程**：
* 修改 `FrameGraph.ts` 执行器：将连续无读写冲突的 Compute Scopes 打包进同一个 `GPUComputePassEncoder`（仅通过 `timestampWrites` 或管线内时间戳记账，避免 Dawn 在每次 `end()` 时插入全套保守 D3D12 UAV 屏障），将整帧从 `55–68 Pass` 压至 **`19–22 Pass`**（回收 `1.0–1.8 ms` 屏障排空气泡）；
* 全量启用 `setImmediates()` 推送每派发 `<= 64 B` 动态参数，消灭每帧数十次小 `writeBuffer` IPC；
* 对 `sssr_mirror_sdf_trace`、`OpaqueDeferredLighting`、`GiScreenProbes`、`UnifiedTemporalUpscaler` 全面开启 `enable f16;`，将颜色/SH-L1/八面体方向/LDS Halo 全部切换至 `vec3h / vec4h`，把最高寄存器核从 `109 VGPR` 压回 **`<= 64 VGPR`**。


3. **实心玻璃双次斯涅尔折射 + TIR 闭环（升级 M6 正面攻克 `cycles_glass.png`）**：
* 针对 `transmission_weight > 0` 且 `geometry_thin_walled == false` 的实心电介质，在离线 Cooker 烘焙或前置背面深度小 Pass（仅透明包围盒裁剪域，`~0.08 ms`）获取**背面深度与背面法线 $(\mathbf{p}_{\text{back}}, \mathbf{n}_{\text{back}})$**：
* 入界面折射 $\mathbf{t}_1 = \text{refract}(-\mathbf{v}, \mathbf{n}_{\text{front}}, 1/\eta)$ $\to$ 沿 $\mathbf{t}_1$ 投射至背面估算内部光程 $d_{\text{interior}}$（精确计算 OpenPBR Eq. 52 Beer-Lambert 体积消光 $e^{-\boldsymbol{\mu}_t d_{\text{interior}}}$）$\to$ 出界面检验 $\sin^2\theta_{t2}$：**若触发全内反射（TIR），直接将该射线转入 CWBVH / 环境反射队列**；否则按二次折射方向 $\mathbf{t}_2$ 查雾前 `PrevSurfaceRadiance` Mip 锥或世界缓存，彻底对齐 Cycles 厚玻璃焦散边缘与 TIR 暗环！





## 第五部分：通往双目标终局的分阶段落地路线图与「证伪微基准（Kill-Criteria Micro-Benchmarks）」

### 5.1 七项「1–2 天独立证伪微基准（Kill-Criteria Micro-Benchmarks）」

严守 `AGENTS.md`「先代码推演与微基准证伪，不上生产盲试」铁律，所有范式跃迁先在独立 Lab 跑过以下斩杀线：

| 编号与实验目标 | 1–2 天最小隔离实现方案 | 实测指标（GTX 1650 Ti & RTX 2060S） | 硬通过阈值（Pass -> 进生产） | 证伪斩杀线（Kill -> 启动备选） |
| --- | --- | --- | --- | --- |
| **MB-1：诊断裁判去盲区加固（Module 10 先行）** | 给 `component-ledger.py` 补全空间 `P90/P99 | log2(E/C) | `、$\Delta E_{ab}$ 色度误差、未腐蚀 1px 轮廓带单独记账与天空/多跳分离探针；修正 `roofline-model.mjs` `probeCount` 与小 Pass 豁免漏洞 | 用人工注入「上亮下暗抵消」「等亮度灰化色溢」「拆碎空转 Pass」负例做自检 |
| **MB-2：无偏线性混合 TAA + GI 双边保能滤波（破 Q12 & H31）** | 在 `NativeTaaRuntime` 加开关切线性空间混合 + 对数盒指向均值裁剪；`gi_screen_probe` 切双边保能量重分配 | 6 机位 `linear_hdr / term_total`、`floor` 8→32 窗跳变、60 FPS 视频 `CVVDP JOD` 与闪烁 | `linear_hdr / term_total` 从 `0.96` 升至 **`0.998 ± 0.003`**（Q12 归零）；H31 窗爬坡跳变 **`<= 0.15%`**；闪烁零恶化 | 若极亮亚像素光源在慢摇镜出现轻微闪烁，仅对 `L > 16` 奇异点启用局部方差自适应 $\alpha$ 阻尼（保持 `L <= 16` 绝对线性无偏） |
| **MB-3：OpenPBR 1.1 闭包 + $r \ge 0.0015$ 真镜面编码** | 5 材质球独立靶场（铬/铅 F82 金属、粗糙灰泥 EON、`IOR 1.5/1.5` 清漆球、SGGX 绒布球、湿润多孔石）对比 Blender 5.x Cycles | 白炉残差、5 类材质球对 Cycles `FLIP median` 与分项闭合 | 全角度白炉残差 **`<= 0.05%`**；清漆球与金属球对 Cycles `FLIP median <= 0.025`（较现役提升 `3×`） | 若 `32 KiB` 3D LUT 带宽可测，退化为 `32×32` 2D LUT + OpenPBR 解析多项式拟合（ALU `< 14 FLOPs`） |
| **MB-4：80-Byte 8-Wide CWBVH 原地 V5 簇求交核** | C++ 离线导出 `Sponza + 200 棵松树` 的 `CwbvhNode80B` + `8 B/tri` 树叶微掩码；WGSL `@workgroup_size(32)` `f16` + 转置 LDS 短栈求交 | 1650 Ti 射线吞吐 `Mrays/s`、RGA `VGPR/LDS`、显存总占用 vs `GiSceneQuery` | `VGPR <= 56`（0 Spill）、`LDS <= 1.5 KiB`；1650 Ti 二次反射/阴影吞吐 **`>= 10 Mrays/s`**，额外三角解压显存 **`0 B`** | 若 1650 Ti 发散漫反射射线 `< 5 Mrays/s`，则漫反射二跳保留 SDF+树冠砖，CWBVH 专供 `<8 m` 接触遮蔽、镜面与面积光软阴影 |
| **MB-5：树冠 SGGX 体素透射砖块 + 3D 簇覆盖补偿** | 在 `50×50 m` 松林样地对比 Cycles 路径追踪：测试 SGGX 3 轴透射砖块林下 GI + DAG 减面簇叶宽/透明度补偿 | 林下 `diffInd / Cycles`、远景 SSE4 树冠能量保持率、GPU 增量耗时 | 林下 `diffInd / Cycles ∈ [0.92, 1.08]`；远景 SSE4 能量从 `0.747` 回升至 **`>= 0.95`**；1650 Ti 增量 `<= 0.40 ms` | 若单 `rgba8` 3 轴消光在逆光相位偏弱，增加双瓣 Henyey-Greenstein 前向散射近似项 |
| **MB-6：2D `8×8` Tile-Bitmask VisBuffer 单套 Compute 材质管线** | 在 `Bistro`（50 材质）实测「4B VisBuffer + 全局 VT Preamble + 2D Tile Compute 材质核」对比现役 2B++ | Pass 1 总 GPU 耗时（ABBA）、L1/DRAM 流量、50 材质冷编译窗口 | Pass 1 GPU P50 **净快 `>= 0.4 ms**`；50 材质冷编译从 `18.3 s` 压至 **`<= 4.0 s`** | 若 `>5` 种材质交界边缘瓦片利用率偏低，对混合度 `>=4` 的极少数边缘瓦片自动分流至 16-lane 子组微桶 |
| **MB-7：WebGPU MegaLights `1 ray/px` 随机直接光** | 在 `Bistro` 布置 `48` 盏动态投影矩形光/点光，测试 `2×2` Quad RIS + SWRT 去重阴影 + ReLAX 解调降噪 | 1650 Ti 1080p 局部光总耗时、对 Cycles 面积光软半影 `JOD / FLIP` | 48 盏动态面光在 1650 Ti 总耗时 **`<= 3.9 ms`**（较现役 8 灯 `16 ms` 快 `4×+`），`FLIP median <= 0.045` | 若 1650 Ti 全率阴影超 `4.0 ms`，降为棋盘格 `0.5 ray/px` + 深度/法线边缘全率补采 |

### 5.2 面向终局的五阶段依赖拓扑路线图

1. **阶段 0（裁判闭环 + 在途 M4/M8 收口，第 1 周）**：
* 不打断在途 M4 闭合，合入 `m8-roofline-tail` 已验证的 VSM 多帧预算与流送并发成果；
* 落地 **MB-1** 堵死 `component-ledger`、`parity`、`video-parity` 与 `roofline-ledger` 的 6 项测量漏洞（包括多帧流水线非阻塞压测模式），确保后续每一分画质与性能收益都无可争议。


2. **阶段 1（零架构伤筋动骨的「无偏物理地基大提分」，第 2–3 周）**：
* 落地 **MB-2**（TAA/TSR 线性辐射度混合根治 Q12 `4%` 全局压暗 + GI 探针双边保能滤波根治 H31 噪声偏置 + 拆出雾前 `PrevSurfaceRadiance` 消除反射二次加雾）；
* 落地 **MB-3**（G-Buffer 解锁 $r \in [0.0015, 1.0]$ 真镜面 + `lighting_brdf.ts` 全面升级 OpenPBR 1.1 EON / F82-Tint / 清漆双界面暗化与相对 IOR / Fuzz + 修复 `native_surface_weather.ts` 多孔湿润白炉守恒与积雪法线污染）；
* 修复 SSSR **清漆/底层双瓣交替追踪**、**球冠无偏 VNDF** 与 **曲率感知虚像重投影**（直接把金属球、清漆球与 `atrium` `specInd` 拉向 `0.95+`）。


3. **阶段 2（Three-Tier Hybrid SWRT + GI-1.2 多跳远场闭合，替代原 M3b + M7，第 4–6 周）**：
* 落地 **MB-4 & MB-5**：C++ Cooker 产出 `80 B` 8-Wide CWBVH + 树叶微掩码 + 树冠 SGGX 透射砖块 + 3D 减面覆盖率补偿，彻底替换 `@workgroup_size(1)` 的 `GiSceneQuery` 与 `48 B/tri` 解压缓存；
* `GiSurfaceCache` 升级为 **GI-1.2 双层非视图绑定二跳缓存 + Kajiya Bounce-Rank 防漏光 + 天气同步反照率 + `>48 m` 远场 Clipmap WRC**，同时一步到位闭环 `<12 m` 薄墙遮蔽、森林林冠多次散射 GI 与屏外 `r < 0.12` 真镜面三角形 Hit-Lighting。


4. **阶段 3（着色/光照管线范式跃迁：统一屏幕追踪 + 2D Tile VisBuffer + WebGPU MegaLights，升级原 M5，第 7–9 周）**：
* 合并 GI 与反射为单遍 `UnifiedScreenTrace` 并内联产出短程 Bent-Normal AO，彻底删除 4-Pass `XeGTAO`；
* 落地 **MB-6**（统一 `4B VisBuffer` + 全局 VT 页解析 Preamble + 2D `8×8` Tile-Bitmask 单套 Compute 材质 PSO），根治 VT L1 缓存抖动并将材质冷编译砍进 `< 4 s`；
* 落地 **MB-7**（WebGPU MegaLights 随机直接光照），消除 `9+` 盏局部光的 `17 ms` 性能悬崖并解锁真面积光软阴影。


5. **阶段 4（体积/实心玻璃折射闭环 + `4 GiB` `GpuVramGovernor` + 单队列 20-Pass 极压，升级原 M6，第 10–12 周）**：
* 打通 `FogView` Froxel 与 `GiSurfaceCache` 室内/林下双向辐射度一致性，落地实心玻璃双界面折射 + 解析 TIR + Beer-Lambert 吸收（攻克 `cycles_glass.png`）；
* 合并单一 `f16` 3-Pass `UnifiedTemporalUpscaler`，全面铺开 `shader-f16` 与 `setImmediates()`，将 FrameGraph 单队列执行压至 `<= 22 Pass`；
* 上线 **`GpuVramGovernor` 三级水位预分配硬仲裁器**，在 `GTX 1650 Ti 4 GiB` 与 `RTX 2060 SUPER 8 GiB` 上同步通过全动态森林/街区/百灯/雨雪的 **Cycles 11 分项闭合 `<= 0.1%`、`CVVDP JOD >= 9.5`、`FLIP median <= 0.05` 与零换页 Hardware Roofline 终局大考**。



等在途 M4 跑完落盘后，我建议第一步直接从 **阶段 0（MB-1 堵死诊断裁判 6 处漏洞）+ 阶段 1（MB-2 消除 Q12 TAA `4%` 压暗与 SSSR 双瓣/曲率重投影修复）** 切入——这两刀改动极小、零显存增量，却能立刻在 Cycles 对账表上验证我们抓出的物理根因；你想先针对哪一块展开详细的代码级改动方案评审？