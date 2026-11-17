---
id: eengine-v6-m1-native-temporal-post-sky-2026-11
state: current
verifies:
  files:
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/shaders/native_temporal_seed.ts
    - engine/src/shaders/sssr_temporal.ts
    - engine/src/shaders/render_debug_view.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/render/temporal
    - engine/src/render/passes/fsr3/Fsr3PrepareInputsPass.ts
    - engine/src/render/passes/BloomPass.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramBindings.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/pipeline/RendererCore.ts
---

# EEngine V6 性能重构：总体分批路线与模块 M1（Native 1.0 时域重建、Seed 压缩、终端后处理融合与晴空 IBL 分帧）技术设计

## 1. 背景、全引擎 V6 总体路线与模块 M1 边界

### 1.1 全引擎性能审计结论与 V6 六模块粗路线

基于隔离基线 `f6c0678d286ceecda9b745af6ceb2ea105a3c440`（`cb5cc5a08` 终止 World/View Phase 1 并恢复稳定生产链后的干净节点）对源码与实测数据的全局审计，当前 `1920×1080`、`DPR 1`、`Render Scale 1.0` 原生路径的核心帧耗时由五大结构性税源主导：

1. **时域抗锯齿与终端呈现重型超分税**（Bistro `23.069 ms` 中 `Fsr3UpscalerRuntime` + `TemporalClassification` + `Present` 占 `6.988 ms` / `30.3%`，常驻历史显存 `75.1 ~ 106.7 MiB` + 瞬态纹理 `> 90 MiB`；动态晴空更新另触发 `+2.58 ~ 2.86 ms` P99 尖峰）。
2. **大规模场景虚拟几何 CPU 单线程遍历与两遍光栅税**（Pine Forest 111 万实例场景 `120.53 ms` 中 CPU 帧遍历与同步缓冲准备阻断 60fps，GPU 侧 `ViewGeometryExecution` 与两遍 Depth/Visibility 承担 `53.26 ms`）。
3. **VT 单页串行上传与 VSM 阴影页粗粒度重绘税**（VT 每帧限 1 页阻塞大图清晰度收敛；Bistro `VSM` 占 `2.990 ms`）。
4. **`NativeSurface` G5 重复几何解包、材质 Bin 固定扫描与方向光 13-tap VSM 全屏软阴影税**（Bistro `NativeSurface` `8.163 ms` + `OpaqueDirectionalLight` `1.737 ms`）。
5. **屏幕空间/介质效果与冷启动首帧就绪开销**（`SSSR` `2.393 ms`、`XeGTAO` `0.858 ms`、PSO/资产串行冷启动与瞬态池峰值滞留）。

遵循“按能够形成真实生产闭包、实际减少整帧成本的较大模块分批推进，不预建未来模块详案”的原则，V6 全引擎极致性能优化划分为六个有序模块：

| 批次 | 模块标识与核心生产闭包 | 主要收益目标 | 依赖与边界 |
| --- | --- | --- | --- |
| **Batch 1（当前活跃）** | **M1：Native 1.0 单 Pass 时域重建（`NativeTaaRuntime`）+ `NativeTemporalSeed` `rg32uint` 无损压缩与内联分类 + `Bloom/RCAS/Present` 终端融合 + 晴空 IBL 滞回与 6 阶段分帧** | 消除 `1920×1080 Scale 1.0` 下 FSR3 11～13 Pass 超分管线税、冗余分类/锐化/合成全屏读写及晴空重算 P99 尖峰；预计节省整帧 GPU `4.5 ~ 5.8 ms`（Bistro/Dungeon），削减常驻与瞬态显存 `105 ~ 135 MiB` | 零几何/材质/GI 侵入；完成后停在 M1→M3 边界 |
| Batch 2（后续按源码细化） | **M3：GPU-Driven 实例/Cluster 层次剔除 + 持久遍历计划增量页更新 + 单遍光栅评估** | 解除百万实例场景 CPU 帧阻塞与两遍光栅放大 | 启动前按当时源码单独细化设计 |
| Batch 3（后续按源码细化） | **M4：VT 多页批量 BCn 流式队列 + VSM 脏包围盒与接收面深度区间精确失效** | 提升 VT 收敛吞吐 8～16×，削减稳态/局部运动 VSM 重绘页数 | 独立于 Surface 内部重构 |
| Batch 4（后续按源码细化） | **M2：`NativeSurface` 单次 G5 几何解包 + 紧凑活跃材质队列 + 方向光单页硬/软快路径** | 压降 `NativeSurface` 与 `OpaqueDirectionalLight` 核心着色耗时 `2.0 ~ 3.5 ms` | 与 GI V3 外部契约对齐后启动 |
| Batch 5（后续按源码细化） | **M5：`SSSR` / `Weather` / `XeGTAO` 显式 Q0/Q1 性能分档与自适应预算** | 按显式画质档位继续释放 `1.5 ~ 3.0 ms` 屏幕空间与介质预算 | 依赖 M1 时域重建合同稳定 |
| Batch 6（后续按源码细化） | **M6：首屏并行 PSO 预热、流式首帧就绪与 `GPUTextureAllocator` 水位回收** | 缩短冷启动首帧就绪时间并回收瞬态显存峰值 | 收口阶段统一验证 |

本文档仅定义 **模块 M1** 的详细架构、算法、ABI 合同、生命周期与成本卡片；实施状态、单元进度与实测验证记录唯一归属配套执行计划 [eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md](../implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md)。

---

### 1.2 模块 M1 目标工作负载、画质等级与非目标

- **第一优先目标负载**：`1920×1080`、`devicePixelRatio = 1`、`renderScale = 1.0`（`internalWidth === outputWidth && internalHeight === outputHeight`，即 `TemporalPolicy === "native"`）。覆盖不透明 PBR 场景（Bistro、Dungeon、Sponza）、高频 Hashed-Alpha 植被场景（Pine Forest / Bistro 树冠）及开启 OIT / Volumetric Clouds / Bloom / 动态太阳高度角的组合路径。
- **显式画质分级声明**：
  - **Q0（数学或视觉等价的架构消除）**：
    - `NativeTemporalSeed` 的 `temporal_seed` 从 `rgba32float`（`16 B/px`）压缩为 `rg32uint`（`8 B/px`）：UV 运动向量在全量 `[-2, 2]` 范围内量化上界 $\le 9.54 \times 10^{-7}\text{ UV}$（1080p 下 `0.00183 px`，静止 `0` 精确无损），SSSR 正向深度 `expected_depth` 保留 IEEE 指数全域与 14 位尾数（相对误差 $\le 0.003\%$，远小于 SSSR 接受门限 `3.0%`）。
    - 默认不透明 `native` 路径将 `NativeTemporalSeed` 身份分类内联进 `NativeTaaRuntime`，删除独立 `Temporal/Seed classification` Pass 与瞬态掩码纹理。
    - `BloomPass` 删除全屏 `composite_main` Pass 与 `15.82 MiB` 瞬态 HDR 纹理，改由 `SurfacePresentPass` 硬件双线性采样 `up0` 半分辨率辉光并内联可选 5-tap RCAS 锐化。
    - `PhysicalEnvironmentRuntime` 晴空探针锚点引入 Schmitt-Trigger 滞回死区，并缓存 `SkySet` Mip 视图与 BindGroup。
  - **Q1（受控、可量化的算法级取舍）**：
    - `TemporalPolicy === "native"`（1:1 原生分辨率）从 11～13 Pass 的 `Fsr3UpscalerRuntime` 切换为单 Pass Compute `NativeTaaRuntime`（`10×10` LDS 预取 + 3×3 最近深度速度膨胀 + 2×2 128-bit 历史身份遮挡检测 + Hashed-Alpha 叶片局部 Bernoulli 方差放宽 + 5-tap Jimenez Catmull-Rom 双三次历史重采样 + Karis 压缩 YCoCg 方差射线裁剪 + Lottes 抗闪烁加权）。牺牲 FSR3 专为跨分辨率超分设计的 6 层亮度金字塔（SPD）、Shading Change 金字塔与 Thin-Feature Lock 生命周期状态机，换取 1:1 原生分辨率下约 `4.5 ~ 5.2 ms` GPU 耗时下降与 `> 75 MiB` 显存削减。
    - `PhysicalSkyIblResources` 在已有已提交 `active` 天空集后的后续晴空变化（跨死区高度跳变或动态太阳移动）改用既有 6 阶段分帧预过滤（`stage 0..5`，6 帧内完成原子切换），消除单帧 `+2.58 ~ 2.86 ms` P99 尖峰；冷启动第 0 帧与硬重置仍同步完成全阶段（`stage = -1`），保证首屏环境光 100% 物理就绪。
- **非目标（Non-Goals）**：
  - **不修改任何 GI 代码**（`engine/src/render/gi/**` 及 GI 消费接口保持原状，与并行 GI V3 开发零冲突）。
  - **不删除或降级 `Fsr3UpscalerRuntime` 的超分职责**：当 `renderScale < 1.0`（`TemporalPolicy === "upscale"`）时，`Fsr3UpscalerRuntime` 完整保留并继续承担空间-时域超分。
  - **不通过降低 `renderScale`、缩小视口、抬高几何 SSE、丢弃实例或跳过必要历史失效来虚构帧率提升**。

---

## 2. 当前源码事实与实测瓶颈拆解（基线 `f6c0678d2`）

| 子系统与源码位置 | 当前生产实现事实（`1920×1080`，`Scale 1.0`） | Phase 0 实测耗时 / 带宽与显存代价 | 根因诊断 |
| --- | --- | --- | --- |
| `NativeTemporalSeed`<br>`engine/src/render/temporal/NativeTemporalSeed.ts`<br>`engine/src/shaders/native_temporal_seed.ts` | 每像素写出 `seed`（`rgba32float` 16B：`motion.xy, expected_depth, current_depth`）、`response`（`rgba8unorm` 4B）、`identity`（双缓冲 `rgba32uint` 2×16B），常驻总计 `52 B/px` = `102.8 MiB`。随后 `addClassification`（Pass `196`）全屏读取四张纹理（`102.8 MiB`）写出 `mask`（`rgba8unorm` `8.3 MiB`）。 | Bistro：`TemporalClassification` **`0.655 ms`**，单 Pass 显存流量 **`111.1 MiB`**。 | 1. `seed.w`（`current_depth`）全引擎**零消费者**；`seed.xyz` 用 16B `rgba32float` 存储浪费 `15.82 MiB`。<br>2. 无 OIT/Cloud/Debug 时，`mask` 仅被时域重建器单次消费，独立全屏 Pass 造成重复读写。 |
| `Fsr3UpscalerRuntime`<br>`engine/src/render/passes/fsr3/*.ts`<br>`FrameProgramLowering.ts:1793` | `policy === "native"` 与 `"upscale"` 均无条件走 `Fsr3UpscalerRuntime`，每帧串行执行：**11 个 Compute Pass**（含 Hashed 植被时 **13 个 Pass**：`181` PreExposureRatio、`179` ClearReconstructedDepth、`171` PrepareInputs［含全屏 `atomicMax` 深度重投影］、`172` LumaPyramid［2 Pass］、`173` ShadingChangePyramid、`174` ShadingChange、`175` PrepareReactivity、`176` LumaInstability、`297` FoliageMeasure、`298` FoliageDiffuse、`177` Accumulate、`178` RCAS）。 | Bistro：FSR3 总计 **`6.087 ms`**（`Accumulate` `2.288 ms`、`PrepareInputs` `1.298 ms`、`PrepareReactivity` `0.818 ms`、`LumaPyramid` `0.630 ms`、`LumaInstability` `0.409 ms`、`ShadingChangePyramid` `0.299 ms`、`RCAS` `0.197 ms`、`ShadingChange` `0.148 ms`）；Dungeon：**`~5.5 ms`**。常驻历史 **`75.15 MiB`**（植被开启 **`106.79 MiB`**），瞬态纹理 **`> 70 MiB`**。 | FSR3 的 SPD 亮度金字塔、原子重投影深度、ShadingChange 金字塔、LumaInstability 和 Lock 状态机是为 `renderScale < 1.0` 重建缺失高频像素而设；在 `Scale 1.0` 原生满像素输入下属于超规格固定税，`Accumulate` 自身还执行昂贵的 16-tap/Lanczos 分支与多纹理随机读取。 |
| `BloomPass` + `SurfacePresentPass`<br>`engine/src/render/passes/BloomPass.ts`<br>`engine/src/render/surface/SurfacePresentPass.ts` | 1. `Fsr3RcasPass` 独立写出 `15.82 MiB` 全屏 `rgba16float`。<br>2. `BloomPass` 每帧调用 10 次未缓存 `device.createBindGroup` + 10 次 `allocateTransientBufferAndLoad`，且末尾 `composite_main`（Pass `170`）再读全屏 HDR（`15.82 MiB`）+ `up0`（`3.95 MiB`）写出全屏 `Bloom/bloom HDR`（`15.82 MiB`）。<br>3. `SurfacePresentPass`（Pass `190`）每帧 `new Uint32Array` 上传 `size` 并再次全屏读取 `15.82 MiB` HDR 查 3D LUT 上屏。 | Bistro（Bloom 关）：`RCAS` `0.197 ms` + `Present` `0.246 ms` = `0.443 ms`。开启 Bloom 时额外增加 `composite_main` 全屏 `35.5 MiB` 读写及 10 次 CPU 瞬态分配。 | 终端链路将本来可在一次光栅上屏片元着色中完成的“可选 RCAS 5-tap 锐化 + 半分辨率 Bloom 双线性叠加 + 曝光/LogC/3D LUT”拆成 2～3 次全屏 1080p 往返，多花 `15.82 ~ 31.64 MiB` 瞬态纹理与 `31.6 ~ 63.3 MiB` 带宽。 |
| `PhysicalEnvironmentRuntime` + `PhysicalSkyIblResources`<br>`engine/src/render/environment/*.ts` | 1. `stableClearSkyProbeAnchor` 对相机位置做无滞回 `Math.round`（水平 `100m`、垂直 `5m`），在半步长边界（如 `y = 2.5m`）轻微起伏会反复翻转 key。<br>2. `record()` 晴空更新始终调用 `encodeSet(..., -1)`，单帧同步编码 17 个 Compute Pass，且每次调用执行 17 次未缓存 `createView` + `device.createBindGroup`。 | 晴空 key 触发重算帧：单帧尖峰 **`+2.58 ~ 2.86 ms`**（Bistro P95 `26.57 ms` / Dungeon 历史尖峰来源）。 | 晴空大气光学半径主要仅随垂直高度 $y$ 变化；且已有 `active` 天空集时完全可以像 `recordCloud` 一样按 `stage 0..5` 分 6 帧后台更新备用 `SkySet`，无需单帧同步阻塞整套 17 Pass。 |

---

## 3. 开源成熟算法核查与来源映射（Pinned Donors）

按协作规则，在设计 `NativeTaaRuntime` 与终端融合前，已完整核读仓库固定版本开源实现源码与许可证，明确复用、移植、参考与否决边界（未完成 WGSL/CPU Oracle 与真实生产 GPU 消费验证前，来源状态统一保持 `not adopted`）：

1. **Google Filament**（固定 commit `41f996de8fcc2d6b60b73159aa1bc44a05a40700`，许可证 `Apache-2.0`，已核读 [`filament/src/materials/antiAliasing/taa/taa.mat`](https://github.com/google/filament/blob/41f996de8fcc2d6b60b73159aa1bc44a05a40700/filament/src/materials/antiAliasing/taa/taa.mat) 全文 538 行）：
   - **核实的完整阶段**：中心/输入重投影 → `sampleTextureCatmullRom`（Jimenez SIGGRAPH 2016 去四角 5-tap 双线性 Catmull-Rom + 5-tap min/max 去振铃）→ 3×3 邻域加载与基于 `-jitter` 的可分离 `lanczos2` 子像素去抖动重建（含 RGB `box9` 去振铃）→ `RGB_YCoCg` 转换 → 十字 `box5` 与九宫 `box9` 半权混合（`mix(box5, box9, 0.5)`）与 Salvi 5 点均值/标准差方差盒求交（`BOX_TYPE_AABB_VARIANCE`）→ `clipToBox`（`BOX_CLIPPING_ACCURATE`：从当前滤波色 `c` 到历史色 `h` 的线段与 YCoCg 包围盒求精确参数交点，而非简单轴向 clamp 导致色相偏移）→ Lottes 亮度差平方抗闪烁权重调制（`preventFlickering`）→ `YCoCg_RGB` 与 `max3` 可逆 Karis 色调映射（`c / (1 + max3(c))` 与 `c / max(1/65504, 1 - max3(c))`）混合写回历史。
   - **本地定位（数学核参考与局部适配，非整套 Filament PostProcess 移植）**：采用其 `sampleTextureCatmullRom`（5-tap 双线性 + 5-tap min/max deringing）、`RGB_YCoCg / YCoCg_RGB`、`max3` 保色域可逆色调映射、`mix(box5, box9, 0.5) ∩ [mean - γσ, mean + γσ]` 方差盒及 `clipToBox` 精确线段裁剪与 Lottes 抗闪烁公式；**适配差异**：Filament 在片元着色器中仅用中心像素深度重投影且无几何身份/植被覆盖分支，本地改为 `@workgroup_size(8, 8)` Compute + `10×10` LDS 邻域共享预取、3×3 逆向 Z 最近深度膨胀、EEngine `rg32uint` 运动向量与 GPU 预曝光比 `P_t / P_{t-1}` 缩放，以及 128-bit `identity` 遮挡与 Hashed-Alpha 叶片方差放宽。
2. **Wicked Engine**（固定 commit `0c97cfcdc2a146e12e31ef9464a7aece71706264`，许可证 `MIT`，已核读 [`WickedEngine/shaders/temporalaaCS.hlsl`](https://github.com/turanszkij/WickedEngine/blob/0c97cfcdc2a146e12e31ef9464a7aece71706264/WickedEngine/shaders/temporalaaCS.hlsl) 全文）：
   - **核实的完整阶段**：`TILE_BORDER = 1` 的 `(8+2)×(8+2)` `groupshared` 颜色+深度协作预取 → 3×3 邻域最近深度偏移搜索（速度膨胀）→ 线性深度差遮挡回退 → 单次双线性历史采样 + RGB min/max 盒截断 + 速度子像素权重混合。
   - **本地定位（LDS Tile 组织参考，否决其滤波与裁剪核）**：参考其 `8×8` 线程组协作预取 `10×10` 邻域颜色+深度进 Workgroup Shared Memory 以消除 9× 全局纹理重复读取的物理组织；**明确否决**其单次双线性历史采样（会导致原生 1080p 明显模糊）、RGB 轴向 min/max 截断（在高光边缘产生色偏与闪烁）以及无身份保护的粗糙深度差回退。
3. **AMD FidelityFX SDK v1.1.4**（仓库既有固定 commit `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，许可证 `MIT`，对应本地已实现 `engine/src/render/passes/fsr3/Fsr3RcasPass.ts` 与 `Fsr3UpscalerRuntime.ts`）：
   - **本地定位（既有已核实算子内联复用）**：保留 `Fsr3UpscalerRuntime` 完整服务 `policy === "upscale"`；将其已核实的抖动运动向量消去关系 $\mathbf{v}_{\text{unjittered}} = \mathbf{v}_{\text{seed}} - (\mathbf{j}_t - \mathbf{j}_{t-1}) / \mathbf{S}$ 复用于 `NativeTaaRuntime`；将 `Fsr3RcasPass.ts` 的 5-tap `FsrRcasF` 自适应对比度锐化核内联进 `SurfacePresentPass`（对 `[0, 1]` 限幅色计算无超调负瓣 `lobe` 并作用于完整线性 HDR，消除独立 RCAS Pass 与 1×1 曝光纹理依赖）。

---

## 4. 详细架构与子系统设计（U1 ～ U4 生产闭包）

```mermaid
flowchart LR
  subgraph SurfaceStage["NativeSurface / EmptySky (Producer)"]
    NS["NativeSurface & ExecutionBins"] -->|"rg32uint (8B/px, -50%)"| Seed["Temporal/Seed\n(motion21x2 + expectedDepth22)"]
    NS -->|"rgba8unorm (4B/px)"| Resp["Temporal/Native response"]
    NS -->|"rgba32uint (16B/px)"| IdCurr["Temporal/current identity"]
  end

  IdPrev["Temporal/previous identity"] --> NTAA
  Seed --> NTAA
  Resp --> NTAA
  IdCurr --> NTAA
  Depth["depth32float"] --> NTAA
  HDRIn["finalHdr (Rec.2020 * P_t)"] --> NTAA
  ExpBuf["preExposure (P_t) & priorExposure (P_{t-1})"] --> NTAA

  subgraph TemporalStage["U1 + U2: Native 1.0 Single-Pass Closure"]
    NTAA["NativeTaaRuntime (1 Pass, 8x8, 2KB LDS)\n- Inline Seed Classify & 2x2 Identity Check\n- Hashed Foliage Bernoulli Variance Box\n- 5-Tap Catmull-Rom + Karis YCoCg Ray Clip"]
  end

  NTAA -->|"rgba16float (Current History)\nUnsharpened Rec.2020 * P_t"| Hist["reconstructedRadiance\n(Ping-Pong 2 x 15.82 MiB)"]
  Hist --> Rad["GpuRadiometryPass\n(Adapts E_t -> adaptedExposure)"]
  Hist -->|"When Bloom ON"| Bloom["U3: BloomPass\n(Extract + Down4 + Up4 -> up0 half-res)\nNo fullscreen composite_main!"]
  Hist --> Present
  Bloom -->|"up0 (half-res glow)"| Present
  Rad -->|"adaptedExposure (E_t)"| Present

  subgraph PresentStage["U3: Fused Terminal Presentation"]
    Present["SurfacePresentPass (1 Render Pass)\n- Optional 5-Tap RCAS (Linear Exposed)\n- Optional Half-Res Bloom Upsample (+0.1)\n- LogC + 32^3 Display LUT -> Swapchain"]
  end
```

---

### 4.1 单元 U1：`NativeTemporalSeed` `rg32uint` 无损压缩与内联分类事务（Q0）

#### 4.1.1 `temporal_seed` 64-bit 紧凑编码合同（`FinalPixelAbi.ts` + `native_temporal_seed.ts`）

全引擎所有消费者核查证明：`temporal_seed` 的第四通道 `current_depth` **无任何消费者**；`motion.xy` 被 `NativeTemporalSeed`、`NativeTaaRuntime`、`Fsr3PrepareInputsPass`、`SssrRuntime` 与 `RenderDebugViewPass(Velocity)` 读取；`expected_depth`（上一帧相机空间正深度 $\max(-z_{\text{prev,view}}, 0)$）**仅被 `sssr_temporal.ts` 用于 `relative_error <= 0.03` 几何验证**。

将 `NativeTemporalSeed` 的 `seed` 物理纹理格式从 `rgba32float`（`16 B/px`）改为 WebGPU 1.0 Core 原生支持的存储/采样格式 **`rg32uint`（`8 B/px`）**，常驻总字节数 `NATIVE_TEMPORAL_ALLOCATION_BYTES` 从 `52`（`16 + 4 + 32`）降至 **`44`（`8 + 4 + 32`）**：

- **`motion.x` 与 `motion.y`（各 21-bit 有符号二补数定点数，域 `[-2.0, 2.0]` UV）**：
  - 缩放常数 $K = 524287.0$（$2^{19} - 1$），`q = u32(i32(round(clamp(m, -2.0, 2.0) * 524287.0))) & 0x1fffffu`。
  - 数值性质：`m == 0.0` 编码为精确 `0u`（零清除安全）；全域最大量化误差 $\frac{0.5}{524287} = 9.537 \times 10^{-7}\text{ UV}$，在 `1920×1080` 下仅 **`0.00183 px`**（4K 下 `0.00366 px`），无论静止微抖动还是高速甩镜头均无任何肉眼或数值精度退化。
  - 解码：`f32(i32(q << 11u) >> 11) * (1.0 / 524287.0)`（利用 WGSL `i32` 算术右移完成无分支符号扩展）。
- **`expected_depth`（22-bit 正浮点数 `ufloat22_e8m14`，域 `[0, 3.4028e38]` 米）**：
  - 编码：`let bits = bitcast<u32>(max(expected_depth, 0.0)); let ed = min(bits + 0x100u, 0x7f7fffffu) >> 9u;`（保留完整 8-bit IEEE 指数与高 14-bit 尾数，带最近舍入与有限上界保护，因符号位恒为 0 故仅占 22 bits）。
  - 解码：`bitcast<f32>((raw.y >> 10u) << 9u)`（2 条位移指令还原 `f32`）。相对量化误差上限 $2^{-15} \approx 0.00305\%$，比 `sssr_temporal.ts` 的 `3.0%` 深度接受阈值高出近 **1000 倍裕度**。
- **双字打包布局（`vec2u`，共 64 bits = `21 + 21 + 22`）**：

```wgsl
struct TemporalSeedFacts {
  motion: vec2f,
  expected_depth: f32,
}

const TEMPORAL_SEED_MOTION_SCALE: f32 = 524287.0;
const TEMPORAL_SEED_INV_MOTION_SCALE: f32 = 1.0 / 524287.0;

fn pack_temporal_seed(motion: vec2f, expected_depth: f32) -> vec2u {
  let qx = u32(i32(round(clamp(motion.x, -2.0, 2.0) * TEMPORAL_SEED_MOTION_SCALE))) & 0x1fffffu;
  let qy = u32(i32(round(clamp(motion.y, -2.0, 2.0) * TEMPORAL_SEED_MOTION_SCALE))) & 0x1fffffu;
  let depth_bits = bitcast<u32>(clamp(expected_depth, 0.0, 3.402823e38));
  let rounded_depth = select(depth_bits, min(depth_bits + 0x100u, 0x7f7fffffu), depth_bits > 0u);
  let qd = (rounded_depth >> 9u) & 0x3fffffu;
  let word0 = qx | ((qy & 0x7ffu) << 21u);
  let word1 = (qy >> 11u) | (qd << 10u);
  return vec2u(word0, word1);
}

fn unpack_temporal_seed(raw: vec2u) -> TemporalSeedFacts {
  let qx = raw.x & 0x1fffffu;
  let qy = (raw.x >> 21u) | ((raw.y & 0x3ffu) << 11u);
  let mx = f32(i32(qx << 11u) >> 11) * TEMPORAL_SEED_INV_MOTION_SCALE;
  let my = f32(i32(qy << 11u) >> 11) * TEMPORAL_SEED_INV_MOTION_SCALE;
  let expected_depth = bitcast<f32>((raw.y >> 10u) << 9u);
  return TemporalSeedFacts(vec2f(mx, my), expected_depth);
}
```

**全消费者原子同步更新**（不留旧 `rgba32float` 兼容分支）：
1. `native_temporal_seed.ts`：`var temporal_seed: texture_storage_2d<rg32uint, write>`，`seed_store` 与 `seed_unassigned` 统一调用 `pack_temporal_seed`；`NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL` 绑定 `texture_2d<u32>` 并调用 `unpack_temporal_seed`。
2. `sssr_temporal.ts`（及 `SssrRuntime.ts` BindGroupLayout）：`temporal_seed` 改为 `texture_2d<u32>`（host `sampleType: "uint"`），通过 `unpack_temporal_seed` 读取 `motion` 与 `expected_depth`。
3. `Fsr3PrepareInputsPass.ts`：`input_motion` 改为 `texture_2d<u32>`（host `sampleType: "uint"`），调用 `unpack_temporal_seed` 读取 `.motion`。
4. `RenderDebugViewPass.ts` + `render_debug_view.ts`（`VELOCITY_DEBUG_WGSL`）：`source` 改为 `texture_2d<u32>`（`uintTextureEntry(0)`），调用 `unpack_temporal_seed` 读取 `.motion`。

#### 4.1.2 `NativeTemporalSeed` 内联分类事务合同（消除冗余 Pass `196`）

在 `FrameProgramLowering.ts` 中，独立分类产物 `Temporal/classified Seed mask` 仅在以下任一条件成立时被其他 Pass 需要：
- `temporalPolicy === "upscale"`（FSR3 的 `PrepareInputs`、`PrepareReactivity`、`Foliage` 三处复用）；
- `Boolean(oit || cloudProducts)`（`EnvironmentResolvePass` 需把透明层与体积云透射率合入 `final_mask` 与 `final_transparency`）；
- `temporalDebug === true`（`Velocity`、`HistoryValidity`、`Reactive` 调试视图直接可视化 `temporal_mask`）。

当 **`temporalPolicy === "native" && !oit && !cloudProducts && !temporalDebug`**（涵盖全部默认不透明及 Hashed-Alpha 植被场景）时：
- `FrameProgramLowering` **不插入** `Temporal/Seed classification` Pass，不分配 `8.3 MiB` 瞬态 `mask` 纹理。
- `NativeTemporalSeed` 新增合法消费者模式 `"inline-taa"` 与显式事务确认方法：

```ts
export type NativeTemporalSeedConsumer = "classification" | "inline-taa" | "surface-writer";

// NativeTemporalSeed.ts
acceptInlineClassification(
  command: GPUCommandContext,
  products: Pick<NativeTemporalSeedFrame, "seed" | "response" | "identity" | "previousIdentity">
): void;
```

- `RendererCore` 在绑定帧命令时对满足内联条件的 `native` 帧传入 `seed.attach(command, "inline-taa")`；`NativeTaaRuntime` 在编码其唯一 Compute Pass 时调用 `seed.acceptInlineClassification(command, frame.temporalSeed.frame)`，严格验证 `seed / response / identity / previousIdentity` 均等于当前 prepared 角色句柄，随后置 `this.classified = true`。
- 提交前 `assertCompleteFrame()`、中止回滚 `abort()`、成功后 `commit(fence)` 翻转 `readIndex ↔ writeIndex` 的原子性不变量 **100% 保持不变**。

---

### 4.2 单元 U2：`NativeTaaRuntime`（`policy === "native"` 1:1 单 Pass 原生时域重建，Q1）

#### 4.2.1 Owner 边界与 `ViewRenderState` 双运行时互斥生命周期

新建 `engine/src/render/temporal/NativeTaaRuntime.ts` 作为 `TemporalPolicy === "native"` 的唯一时域重建 Owner；`Fsr3UpscalerRuntime` 退居为 `TemporalPolicy === "upscale"`（`renderScale < 1.0`）的专用超分 Owner：

- **常驻显存削减**：`NativeTaaRuntime` 仅持有 **1 对 Ping-Pong `rgba16float` 历史纹理**（`colorHistory: [GPUTexture, GPUTexture]`，RGB 存当前帧预曝光 `P_t` 空间下的 Rec.2020 线性辐亮度，A 存 `[0, 1]` 归一化累积样本置信度 `sampleCount / 16.0`）+ `1 × 64B` Uniform Buffer + 2 张 `1×1` 默认零占位纹理（常驻固定开销合计 `84 B`）。`1920×1080` 下常驻显存仅 **`31.64 MiB`**（相比 FSR3 的 `75.15 ~ 106.79 MiB` 直接削减 **`43.5 ~ 75.1 MiB`**，且瞬态纹理为 **`0 MiB`**）。
- **跨策略切换与 Fence 安全退役（`ViewRenderState` + `RendererCore`）**：
  - `Fsr3UpscalerRuntime` 构造时仅创建 `177B` 常量/默认掩码，不预分配历史纹理（已是惰性分配）。
  - 当视图从 `"upscale"` 切换到 `"native"` 或 `"bypass"` 时，在命令提交边界调用 `state.fsr3.releaseHistory()`（按 `lastFence` 异步销毁 FSR3 的 6～7 对历史纹理并更新 `ResourceAccounting`）。
  - 当视图从 `"native"` 切换到 `"upscale"` 或 `"bypass"`（或空帧）时，调用 `state.nativeTaa.releaseHistory()`（按 `lastFence` 异步销毁 2 张 `rgba16float` 历史纹理）。任何时刻同一视图最多只驻留一套活跃时域历史。
  - `FrameProgram` 拓扑键通过 `temporalPolicy`（`"bypass" | "native" | "upscale"`）与 `inlineTemporalClassify: boolean` 精确区分缓存图，不做运行期动态分支桥接。

#### 4.2.2 Uniform ABI、绑定布局与 WebGPU 限额核算

```ts
// 64 bytes (4 x vec4), 16-byte aligned for WGSL uniform
export interface NativeTaaUniforms {
  readonly resolution: readonly [number, number];          // u32x2: width, height
  readonly invResolution: readonly [number, number];       // f32x2: 1/width, 1/height
  readonly jitterOffset: readonly [number, number];        // f32x2: current jitter in pixels
  readonly jitterDeltaUv: readonly [number, number];       // f32x2: (jitter - prevJitter) / resolution
  readonly historyValid: number;                           // u32: 0 on first frame / reset / cut, else 1
  readonly inlineClassify: number;                         // u32: 1 when reading response/identity inline, 0 when reading final_mask
  readonly hasTransparentReceiver: number;                 // u32: 1 when OIT receiver bound
  readonly hasTransparencyMask: number;                    // u32: 1 when EnvironmentResolve transparency mask bound
  readonly baseBlendAlpha: number;                         // f32: default 0.08 (stationary ~12.5-frame EMA floor)
  readonly varianceGamma: number;                          // f32: default 1.25
  readonly foliageGammaMax: number;                        // f32: default 2.50 (mixed hashed-alpha relaxation ceiling)
  readonly reserved: number;                               // f32: 0
}
```

**BindGroup 0 布局与 WebGPU Core 限额核查**：
- Sampled / Unfilterable / Uint / Depth Textures（共 **9** 个，远低于 WebGPU Core 默认上限 `maxSampledTexturesPerShaderStage = 16`）：
  - `0`: `input_color: texture_2d<f32>`（`unfilterable-float`）
  - `1`: `input_depth: texture_depth_2d`（`depth`）
  - `2`: `previous_history: texture_2d<f32>`（`float`，供 5-tap 双线性 Catmull-Rom 采样）
  - `3`: `temporal_seed: texture_2d<u32>`（`uint`，`rg32uint`）
  - `4`: `temporal_response_or_mask: texture_2d<f32>`（`unfilterable-float`：`inlineClassify == 1` 时绑定 `response`，`0` 时绑定 `finalTemporal.output`）
  - `5`: `current_identity: texture_2d<u32>`（`uint`；非内联时绑定 1×1 uint 占位）
  - `6`: `previous_identity: texture_2d<u32>`（`uint`；非内联时绑定 1×1 uint 占位）
  - `7`: `transparent_receiver: texture_2d<f32>`（`unfilterable-float`；无 OIT 时绑定 1×1 零纹理）
  - `8`: `transparency_mask: texture_2d<f32>`（`float`；无透明合成时绑定 1×1 零纹理）
- Sampler（**1** 个 $\le 16$）：`9`: `linear_clamp: sampler`（`filtering`）
- Uniform Buffer（**1** 个 $\le 12$）：`10`: `params: uniform<NativeTaaUniforms>`
- Read-Only Storage Buffers（**2** 个 $\le 8$）：`11`: `pre_exposure: storage<f32, read>`（$P_t$），`12`: `prior_exposure: storage<f32, read>`（$P_{t-1}$，直接寄存器内计算 $\Delta P = \text{clamp}(P_t / \max(P_{t-1}, 10^{-6}), 10^{-4}, 10^4)$，**彻底删除 Pass `181` `FSR3/GPU pre-exposure ratio`**）
- Write-Only Storage Texture（**1** 个 $\le 4$）：`13`: `output_history: texture_storage_2d<rgba16float, write>`

#### 4.2.3 单 Pass 核心算法八步流水（`@workgroup_size(8, 8)`）

1. **`10×10` 邻域共享内存协作预取（`2000 Bytes` LDS $\ll 16384\text{ B}$）**：
   - 声明 `var<workgroup> tile_ycocg_depth: array<vec4f, 100>`（`1600 B`）与 `var<workgroup> tile_flags: array<u32, 100>`（`400 B`）。
   - 64 个线程以 `for (var idx = local_invocation_index; idx < 100u; idx += 64u)` 协作加载 `(group_id.xy * 8 - 1) + (idx % 10, idx / 10)` 处的：
     - `hdr = max(vec3f(0.0), textureLoad(input_color, p, 0).rgb)`，立即转换 `ycocg = rgb_to_ycocg(karis_tonemap(hdr))`（其中 $\text{karis\_tonemap}(\mathbf{c}) = \frac{\mathbf{c}}{1 + \max(c_r, c_g, c_b)}$，严格保持 Rec.2020 色域不溢出）；
     - `depth = textureLoad(input_depth, p, 0)`（Reverse-Z：$1.0$ 近，$0.0$ 远/天空）；
     - `resp = textureLoad(temporal_response_or_mask, p, 0)`：提取 `is_hashed` 位（内联模式 `resp.z > 0.25 && resp.z < 0.75`，掩码模式 `(u32(round(resp.w * 255.0)) & 32u) != 0u`）及 `is_threshold_mask` 位存入 `tile_flags[idx]`。
   - 执行单次 `workgroupBarrier()`。此后全组 64 个像素的 3×3 颜色、深度与植被覆盖统计 **0 全局纹理读取**。

2. **3×3 逆向 Z 最近深度速度膨胀与 OIT 前景覆盖**：
   - 在 `tile_ycocg_depth` 的 3×3 邻域中选取最大 `depth` 对应的 `nearest_offset` 与 `nearest_depth`，以及最小 `farthest_depth`。
   - 读取 `center_seed = unpack_temporal_seed(textureLoad(temporal_seed, pixel, 0).xy)`；若 `nearest_offset != (0, 0)` 则读取 `dilated_seed = unpack_temporal_seed(textureLoad(temporal_seed, pixel + nearest_offset, 0).xy)`，否则直接复用寄存器中的 `center_seed`（平坦表面 **省去第 2 次 `temporal_seed` 读取**！）。
   - 若 `hasTransparentReceiver == 1u`，检查 `foreground = textureLoad(transparent_receiver, pixel, 0)`：当 `abs(foreground.w) > 0.0 && foreground.z > nearest_depth` 时，按现有契约以透明接收面运动覆盖不透明膨胀运动。

3. **双网格抖动解耦（Jittered Identity Grid vs Unjittered History Grid）**：
   - `previous_identity` 位于上一帧**含抖动**光栅网格：`identity_prev_uv = uv - center_seed.motion`。
   - `previous_history` 位于上一帧**去抖动**重建网格：`unjittered_motion = dilated_motion - params.jitterDeltaUv`，`history_prev_uv = uv - unjittered_motion`。

4. **内联 128-bit 身份遮挡判定与前景保护 Hashed-Alpha 植被方差放宽**：
   - 从 LDS 3×3 邻域统计 `hashed_count`（`0..9`）与 `nearest_leaf_depth`。
   - 当 `0u < hashed_count && hashed_count < 9u && center_depth <= nearest_leaf_depth * 1.02` 且无前景 OIT 覆盖时，判定当前像素处于 **混合随机采样植被足迹（Mixed Stochastic Foliage Footprint）**，计算归一化 Bernoulli 方差因子 $b = 4 p (1 - p)$（$p = \text{hashed\_count} / 9$，$b \in (0, 1]$）。
   - **内联分类模式（`inlineClassify == 1u`）**：
     - 读取 `curr_id = textureLoad(current_identity, pixel, 0)`。
     - 若 `!valid` 或越界：标记 `hard_disocclusion = true`。
     - 否则在 `previous_identity` 上围绕 `identity_prev_uv * vec2f(resolution) - 0.5` 检查 2×2 邻域 texel：
       - 若 2×2 邻域中**存在至少一个** texel 满足 `prev_id.x == curr_id.x`：检查该匹配实例是否发生硬几何/材质版本突变 `prev_id.y != curr_id.y || (prev_id.w == curr_id.w && prev_id.z != curr_id.z)`；无突变则身份连续。
       - 若 2×2 邻域中**没有任何** texel 匹配 `curr_id.x`：对存在真实像素运动（`motion_speed_px > 0.05`）的普通不透明像素（`b == 0.0`）抬升 `disocclusion_activity` 收紧方差盒至 `0.75σ` 并加速历史替换（配合 YCoCg 线段裁剪立即切断运动遮挡鬼影，同时避免静止 16 相位 Halton 亚像素超采样在 1px 细丝/轮廓边缘产生单帧闪烁）；对混合随机植被像素（`b > 0.0`）**不触发遮挡惩罚**（因随机针叶天然在 `Tree` 与 `Sky` 身份间逐帧交替）。
     - 若中心像素为阈值 Alpha Mask（`is_threshold_mask`），检查 4 邻域 `current_identity.x != curr_id.x`，在轮廓边缘将 `reactive` 抬升至 $\ge 0.15$。
   - **外部掩码模式（`inlineClassify == 0u`，OIT / Cloud / Temporal Debug 组合）**：直接消费 `finalTemporal.output` 的 `(reactive, valid, hard, bits)` 与 `transparency_mask`。

5. **子像素去抖动当前帧滤波（LDS 内完成）**：
   - 依据当前帧相机抖动偏移 `dx - params.jitterOffset`，对 LDS 中 3×3 的 `tile_ycocg_depth` 邻域样本计算可分离有理 Lanczos-2 去抖动加权和（并钳制于 `box9` 包围盒内消除负瓣振铃），在零抖动时精确退化为 Dirac $\delta$，在 Halton 抖动下精确还原去抖动输出像素中心。

6. **5-Tap Jimenez Catmull-Rom 双三次历史采样与预曝光重标定**：
   - 当 `params.historyValid == 0u`、`hard_disocclusion` 或 `history_prev_uv` 越出 `[0, 1)` 时，直接输出当前帧色并将置信度重置为 `1.0 / 16.0`（跳过全部历史采样！）。
   - 否则按 Filament `sampleTextureCatmullRom` 在 `previous_history` 上发 **5 次硬件双线性 `textureSampleLevel(..., 0.0)`**（中心 + 上下左右合并权重偏移），用该 5 个 tap 的逐通道 min/max 钳制消除双三次负瓣过冲，乘以 GPU 预曝光比 $\Delta P = P_t / P_{t-1}$ 后转换至 `karis_tonemap` YCoCg 空间，并取出 `prev_confidence = clamp(history_raw.a, 0.0, 1.0)`。

7. **自适应 YCoCg 方差盒与精确线段裁剪（`clipToBox`）**：
   - 从 LDS 3×3 计算十字 `box5`、九宫 `box9`、均值 `mean9` 与标准差 `sigma9`。
   - 计算中心与膨胀速度分歧（捕获**同一大合并实例内部**柱子遮挡后墙的自遮挡边界！）：`divergence = clamp(length((dilated_seed.motion - center_seed.motion) * vec2f(params.resolution)) * 0.5, 0.0, 1.0)`。
   - 动态方差因子 $\gamma$：
     - 普通表面随速度分歧与反应度从 `1.25` 收紧至 `0.75`；
     - 混合 Hashed 植被表面（$b > 0$）放宽至 $\text{mix}(1.25, \text{foliageGammaMax}, b)$，允许随机针叶/树叶跨帧积分收敛。
   - 构造混合包围盒：普通表面取 `max(mix(box5_min, box9_min, 0.5), mean9 - gamma * sigma9)` .. `min(mix(box5_max, box9_max, 0.5), mean9 + gamma * sigma9)`；混合植被表面使用完整 `box9` 与放宽方差盒的交集。
   - 执行 Filament `clipToBox` 精确线段参数裁剪，将 `history_ycocg` 沿指向 `filtered_ycocg` 的射线拉回盒表，消除轴向 clamp 的色相漂移。

8. **置信度累积、Lottes 抗闪烁加权与逆变换写回**：
   - 累积样本数 $N_{\text{prev}} = \text{prev\_confidence} \times 16.0$，受 `reactive`、`transparency` 与 `divergence` 衰减后更新 $N_{\text{curr}} = \min(16.0, N_{\text{prev}} \cdot (1 - \text{reset\_factor}) + 1.0)$。
   - 基础混合率 $\alpha = \text{clamp}(\max(\text{baseBlendAlpha}, 1.0 / N_{\text{curr}}), 0.04, 1.0)$（对混合植被下限放宽至 `0.06`），再乘以 Lottes 亮度差抗闪烁阻尼因子，混合 `mix(clipped_history_ycocg, filtered_ycocg, alpha)`。
   - 执行 `karis_untonemap(ycocg_to_rgb(resolved_ycocg))`，限幅至 `[0, 65504]`，连同 `N_curr / 16.0` 写入 `output_history`（即下游 `reconstructedRadiance`）。

**`AmbientOcclusionTemporal` 调试模式无缝兼容**：
- `FrameProgramLowering.ts:1741-1795` 保持将单位曝光 `unitExposure` 与 `ao-preview-radiance` 送入活跃时域重建器（`NativeTaaRuntime` 或 `Fsr3UpscalerRuntime`），同时 `GpuRadiometryPass` 继续观测真实 `finalHdr`，无需任何特殊兼容桥。

---

### 4.3 单元 U3：终端后处理与上屏融合（`BloomPass` 瘦身 + `SurfacePresentPass` 内联 RCAS 与 Glow，Q0）

#### 4.3.1 `BloomPass` 消除全屏 `composite_main` 与 CPU 瞬态分配

- **删除 `composite_main`（Pass `170`）**：`BloomPass.addToGraph` 改为返回 `ResourceId | null`：
  - 当 `enabled === false` 时直接返回 `null`，零 Pass、零资源。
  - 当启用时仅编码 `extract` + 4 级 `downsample` + 4 级 `upsample`，直接将半分辨率 `Bloom/up0`（`960×540` `rgba16float`，仅 `3.95 MiB`）返回给 `SurfacePresentPass`！直接删除 `1920×1080` `Bloom/bloom HDR` 瞬态纹理（`15.82 MiB`）与 `35.5 MiB` 读写带宽。
- **消除每帧 9 次未缓存 `createBindGroup` 与 `allocateTransientBufferAndLoad`**：
  - `BloomPass` 内部持有一个静态 `GPUBuffer`（`9 × 256 = 2304 Bytes`，满足 WebGPU `minUniformBufferOffsetAlignment = 256`），仅在 `(width, height)` 变化时通过 `queue.writeBuffer` 一次性更新全部 9 个 Mip 尺寸槽位；BindGroup 通过 `GpuBindGroupCache` 缓存复用，稳态每帧 CPU 分配降为 **0**。

#### 4.3.2 `SurfacePresentPass` 融合可选 5-Tap RCAS 锐化与半分辨率 Bloom 叠加

将 `SurfacePresentPass` 升级为单一终端呈现合成器（同时支持 `sdr` 与 `hdr` Profile；`debug` 与 `overlay` 保持原语义不变）：

- **Uniform 脏检查更新**：将 `this.size`（16B）扩展为 `PresentParams { output_size: vec2u, rcas_strength: f32, bloom_weight: f32 }`，缓存上次写入的 4 个标量，**仅在分辨率、锐化强度或 Bloom 开关变化时调用 `queue.writeBuffer`**，消除每帧 `new Uint32Array` 与 `command.writeBuffer` 开销。
- **统一单 BindGroupLayout**：新增 `@binding(7) var bloom_glow: texture_2d<f32>`（当 `bloom === null` 时绑定 `SurfacePresentPass` 自持的 `1×1 rgba16float` 零纹理，直接复用已有的线性 `lutSampler` 进行硬件双线性上采样，不增加 Sampler 绑定）。
- **片元着色器线性空间数学顺序（严守历史与光度学边界）**：
  1. 计算线性显示曝光缩放因子 `exposure_scale = (adapted_exposure[0] / max(pre_exposure[0], 1e-6)) * display_exposure`。
  2. **可选 5-Tap RCAS 锐化（当 `params.rcas_strength > 0.0` 时启用，默认在 `temporalPolicy === "native"` 时传入 `packRcasStrength(0.2)`，`upscale` 时为 `0.0` 以免与 FSR3 内部 RCAS 双重锐化）**：
     - 读取中心 `e` 与十字四邻域 `b, d, f, h`（乘以 `exposure_scale` 至中灰归一化曝光空间）；在光栅 2×2 Quad 内四邻域纹素几乎 100% 命中 L1 Texture Cache。
     - 对 `clamp(sample, vec3f(0.0), vec3f(1.0))` 计算 `FsrRcasF` 无超调负瓣权重 `lobe`（`[-0.1875, 0.0]`）与噪声抑制因子 `noise`，再将线性卷积 `max(vec3f(0.0), (lobe * (b + d + f + h) + e) * reciprocal)` 应用于完整未截断 HDR，避免高光截断或负值振铃，且**绝不回写进 TAA 历史纹理**。
  3. **可选半分辨率 Bloom 叠加（当 `params.bloom_weight > 0.0` 时启用，默认 `0.1`）**：
     - 在像素中心 UV 处调用 `textureSampleLevel(bloom_glow, display_lut_sampler, uv, 0.0).rgb * (params.bloom_weight * exposure_scale)` 叠加至线性场景色。
  4. 执行 `linear_to_logc` 与 `32³` `display_lut` 三线性采样，直接写入 `swapchain`。

---

### 4.4 单元 U4：`PhysicalSkyIblResources` 晴空滞回锚点、6 阶段分帧与绑定缓存（Q0 / 过渡期 Q1）

1. **Schmitt-Trigger 滞回锚点（`PhysicalEnvironmentRuntime.ts`）**：
   - 将无滞回 `stableClearSkyProbeAnchor` 扩展为围绕各 View 已提交锚点 `(ax, ay, az)` 的带死区滞回更新（`CLEAR_SKY_PROBE_HYSTERESIS_RATIO = 0.75`）：
     - 垂直默认步长 `5m`、滞回死区半径 `3.75m`（`0.75 × 5m`）：仅当 `|y - ay| > 3.75m` 时才更新 `ay = Math.round(y / 5) * 5`，彻底根除相机在 `y = 2.5m` 等半步长高度附近轻微起伏时的逐帧抖动重算。
     - 水平默认步长 `100m`、滞回死区半径 `75m`（`0.75 × 100m`，并支持通过 `setClearSkyProbeSpacingMeters` 自定义步长）：在 `50m` 网格边界附近漫游或摆动时不再反复往返触发重算；帧提交成功（`commitViews`）才推进已提交锚点，`abortViews` 自动丢弃暂存锚点。
2. **晴空在线更新启用 6 阶段渐进分帧（`PhysicalSkyIblResources.ts`）**：
   - **冷启动首帧或硬失效（`this.active === null`）**：保持 `stage = -1` 单帧完整构建全部 17 个 Mip/Irradiance Pass，保证第 0 帧直接拥有完整物理环境光（无黑帧或未初始化采样）。
   - **稳态在线更新（`this.active !== null` 且晴空 `key` 变化，如翻越高度死区或动态太阳旋转）**：复用 `SkySet` 双缓冲机制，在后台非活跃集 `sets[1 - activeIndex]` 上分 **6 帧推进 `stage 0..5`**（每帧仅编码 2～4 个小型 Mip Pass，单帧耗时从 `~2.8 ms` 降至 `< 0.5 ms`），期间所有下游消费者继续无撕裂地采样已完成的 `this.active` 集；第 5 阶段 GPU 提交完成后原子切换 `activeIndex`！若中途 `key` 再次变化，直接从 `stage 0` 重置 `pending` 而不污染 `active`；若该帧命令 `abort()`，回滚 `pending` 阶段计数，下一帧重试同一阶段。
3. **`SkySet` 预创建 Mip `GPUTextureView` 与缓存 `GPUBindGroup`**：
   - 在 `createSet` 初始化两套 `SkySet` 时一次性预创建 `source`（8 个 Mip 2d-array 视图 + cube 视图）、`background`（8 个 Mip 2D 八面体视图）、`specular`（8 个 Mip 2D 八面体视图）及 `irradiance` 视图，连同对应各 Pass 的 `GPUBindGroup`（因 Uniform Buffer 与 LUT 句柄固定时无需重建，LUT 变化时通过 `GpuBindGroupResourceCache` 命中），将每次天空更新的 17 次 `createView` + 17 次 `createBindGroup` 降至 **0**。

---

## 5. 被否决的替代方案（Rejected Alternatives）

| 候选方案 | 否决依据与成本/质量缺陷 |
| --- | --- |
| **R-A：将 `temporal_seed` 直接改为 `rgba16float`（8B/px）** | 虽然同为 `8 B/px`，但 IEEE `fp16` 在中速平移（`motion = 0.25` UV）处 ULP 达 $2^{-13} = 1.22 \times 10^{-4}$ UV（1080p 下 **`0.235 px`**，甩镜头达 `0.47 px`），会导致历史重投影出现亚像素阶梯抖动；且 `expected_depth > 65504m` 在大场景远景溢出 `Inf`。`rg32uint`（21+21+22）在完全相同的 `8 B/px` 成本下实现了 `0.0018 px` 运动精度与全 `f32` 深度量程。 |
| **R-B：在 `Scale 1.0` 下保留 `Fsr3UpscalerRuntime` 仅做小修** | FSR3 架构围绕“低分辨率渲染向高分辨率网格散射与锁点”构建，其 `PrepareInputs`（原子深度重投影）、`LumaPyramid`、`ShadingChange`、`PrepareReactivity`、`LumaInstability` 环环相扣；即使裁掉 `Foliage` 与 `RCAS` 仍剩 9 个全屏/金字塔 Pass、`> 3.8 ms` 耗时与 `75 MiB` 历史显存，无法达成原生 1.0 大幅降本目标。 |
| **R-C：在 `NativeTaaRuntime` 内直接输出 RCAS 锐化结果并写入历史** | 将锐化后的图像写回 `output_history` 会使负瓣高频增益在下一帧被再次锐化（正反馈环），2～3 帧即在高对比几何边缘产生严重黑白光晕（Ringing Explosion）。将 RCAS 后置融合进终端 `SurfacePresentPass` 同时保住了 0 额外 Pass 与纯净未锐化历史。 |
| **R-D：第 0 帧也异步分 6 帧构建晴空 IBL** | 会导致首屏前 5 帧采样未就绪或全黑环境漫反射/高光，违反首帧画面正确性红线。仅在 `this.active !== null` 时分帧，兼顾首帧 100% 物理正确与运行期 P99 平滑。 |

---

## 6. 成本卡片（Cost Cards：`1920×1080`，`DPR 1`，`Scale 1.0`）

### 6.1 分项删除与新增账本（`DELETE / ADD / NET`）

| 单元 | 删除工作（DELETE） | 新增工作（ADD） | 净变化（NET，1920×1080） |
| --- | --- | --- | --- |
| **U1：`NativeTemporalSeed` 压缩与内联分类** | - `temporal_seed` `rgba32float` 写/读各 `31.64 MiB`<br>- 默认不透明路径独立 Pass `196`（`111.1 MiB` 流量，`0.655 ms`）与瞬态 `mask`（`8.3 MiB`） | - `temporal_seed` `rg32uint` 写/读各 `15.82 MiB` + 6 条整数位运算编解码<br>- 内联路径在 TAA 中直接读 `response`（`8.3 MiB`）+ `identity`（`33.2 MiB`）+ 2×2 `previous_identity` | **Pass 数**：`-1`（OIT/Cloud 关闭时）<br>**常驻显存**：**`-15.82 MiB`**（`102.8 -> 87.0 MiB`）<br>**瞬态显存**：**`-8.30 MiB`**<br>**每帧带宽**：默认路径净减 **`~48 MiB`** |
| **U2：`NativeTaaRuntime` 替换 Scale 1.0 FSR3** | - 10～12 个 FSR3 Compute Pass（`181, 179, 171..177, 297, 298`）<br>- 全屏 `atomicMax` 深度缓冲（`8.3 MiB`）与全部金字塔/锁/亮度/叶片历史读写（`> 320 MiB/frame`）<br>- FSR3 常驻历史 `75.15 ~ 106.79 MiB` 与瞬态池 `> 55 MiB` | - 1 个 `NativeTaa` Compute Pass（`240×135` workgroups，`2000 B` LDS，`0` 原子操作，每工作组 1 次 barrier）<br>- 10×10 LDS 协作读 HDR+Depth+Resp（`~1.56` loads/px）+ 1～2 次 `seed` 读 + 5-tap 硬件双线性历史读 + 1 次 `rgba16float` 写（总流量 `~95 MiB/frame`）<br>- 常驻双缓冲历史 `31.64 MiB` | **Pass 数**：**`-9 ~ -11` 个 Compute Pass**<br>**原子操作**：**`-2,073,600` 次全屏 `atomicMax`**<br>**常驻显存**：**`-43.51 ~ -75.15 MiB`**<br>**瞬态显存**：**`-55+ MiB`**<br>**每帧带宽**：净减 **`> 225 MiB/frame`** |
| **U3：`Bloom` 瘦身 + `Present` 融合 RCAS/Glow** | - 独立 `Fsr3RcasPass`（Pass `178`，`15.82 MiB` 瞬态写 + `15.82 MiB` 读，`0.197 ms`）<br>- `Bloom/composite HDR`（Pass `170`，`15.82 MiB` 瞬态写 + `19.8 MiB` 读）<br>- 每帧 9 次未缓存 `createBindGroup` + 9 次瞬态 Uniform 分配 + `Present` 每帧 `Uint32Array` 上传 | - `SurfacePresentPass` 片元内 4 次邻域 L1 缓存命中纹理读取（RCAS 启用时）+ 1 次半分辨率 `up0` 双线性采样（Bloom 启用时）<br>- `2304 B` 静态 Bloom Uniform Buffer + `8 B` 1×1 零纹理 | **Pass 数**：Bloom 关 **`-1`**，Bloom 开 **`-2`**<br>**瞬态显存**：Bloom 关 **`-15.82 MiB`**，Bloom 开 **`-31.64 MiB`**<br>**每帧带宽**：净减 **`31.6 ~ 67.1 MiB/frame`**<br>**稳态 CPU 分配**：**`0` bindGroup / `0` transient buffer** |
| **U4：晴空滞回与 6 阶段分帧** | - 半步长边界微动触发的晴空整套重算<br>- 在线晴空更新单帧同步 17 Pass（`~2.8 ms` 尖峰）及 17 次 `createView`/`createBindGroup` | - 每次在线晴空变化分 6 帧推进（每帧 2～4 个小 Pass，`< 0.5 ms`）<br>- `SkySet` 初始化时缓存 25 个 `GPUTextureView` 句柄 | **稳态帧开销**：`0 ms`<br>**在线更新帧 P99 尖峰**：**`-2.1 ~ -2.4 ms`**（削峰 `~80%`）<br>**CPU 视图/绑定创建**：**`0/frame`** |

### 6.2 收益区间模型（`0% / 50% / 100%` 与 `Ideal / Expected / Worst`）

- **优化候选 0% / 50% / 100% 收益与盈亏平衡（Break-Even）核算**：
  - **100% 适用场景（`Scale 1.0` 不透明 / Hashed 植被场景，如 Bistro、Dungeon、Pine Forest）**：U1 + U2 + U3 全量生效，单帧减少 **11～13 个全屏/金字塔 Pass**，整帧预期节省 **`4.5 ~ 5.8 ms`** GPU 时间与 **`105 ~ 135 MiB`** 显存。
  - **50% 混合场景（`Scale 1.0` 同时开启 OIT 半透明 + Volumetric Clouds + Bloom + 动态太阳）**：U1 保留独立 `TemporalClassification` 供 `EnvironmentResolvePass` 合成透明掩码，但 `seed` 带宽减半（`-15.8 MiB`）、U2 单 Pass `NativeTaa`（省去 10 Pass）、U3 删除 `RCAS` 与 `Bloom/composite` 两个全屏 Pass（省 `67.1 MiB` 流量）、U4 消除动态太阳晴空 P99 尖峰均生效，整帧仍净省 **`4.2 ~ 5.5 ms`**。
  - **0% 退化边界（用户显式设为 `renderScale < 1.0` 走 `"upscale"` 或 `AA = Off` 走 `"bypass"`）**：
    - `"upscale"` 下 `NativeTaaRuntime` 休眠（`0 ms`、`0 MiB` 常驻历史），且仍享受 U1 `rg32uint` `seed` 减半带宽（`-15.82 MiB`）、U3 `Bloom/composite` 删除（`-35.5 MiB` 流量）与 U4 晴空分帧收益，**零额外税负**。
    - `"bypass"` 下 `NativeTaaRuntime` 与 `Fsr3UpscalerRuntime` 均休眠，仍享受 U1 `seed` 减半写入带宽、U3 `Bloom` 融合与 U4 收益，**Break-Even 恒为净正收益，不存在任何亏损路径**。
- **Ideal / Expected / Worst 行为上界**：
  - **Ideal（静止或平滑漫游的 `1080p Scale 1.0` 不透明/植被场景）**：TAA 16 帧收敛平滑，平坦区域仅 1 次 `seed` 读取，整帧时间下降 `~5.0 ms`。
  - **Expected（常规镜头旋转、局部运动实例与材质混合）**：单 Pass `NativeTaa` 恒定约 `0.7 ~ 1.1 ms`（对比原 `6.74 ms` 的 Classify+FSR3）。
  - **Worst（全屏剧烈镜头剪切 `cut` 或全屏 OIT + Hashed 树冠交错）**：`NativeTaa` 为纯规则网格单次固定上限扫描（无动态队列膨胀、无原子争用），最坏情况每像素仅多 1 次膨胀 `seed` 读取与 4 次阈值边缘邻域读取，耗时上界严格锁定在 **`< 1.3 ms`**，显存严格有界。

---

## 7. 风险、边界条件与最小完备验证设计

1. **Hashed-Alpha 植被闪烁风险（Q1 重点监控）**：
   - 取消 `Fsr3FoliagePass` 的双缓冲空间扩散历史后，若对针叶边缘直接按身份不匹配重置历史会导致闪烁。本设计通过 `10×10` LDS 内的 `hashed_count`（`0 < count < 9`）与 `nearest_leaf_depth` 前景遮挡护栏精确豁免随机针叶身份交替并放宽 $\gamma$ 至 `2.5`；验收时必须在 Bistro 树冠与 Hashed-Alpha 测试场景上验证静止收敛与慢速平移稳定性。
2. **自遮挡鬼影风险（同一合并 Mesh 实例内前后遮挡）**：
   - 合并大网格（如 Bistro 建筑外墙与前柱共享同一 `instance_slot`）满足 `prev_id.x == curr_id.x`。本设计同时依靠 **中心与膨胀速度分歧度 `divergence` 动态收紧 $\gamma$** 以及 **Karis-YCoCg 精确线段裁剪 `clipToBox`** 在 1 帧内截断跨深度颜色残留。
3. **验证闭环（归属执行计划分步实施）**：
   - **数值与契约 Oracle**：`pack_temporal_seed / unpack_temporal_seed` CPU/WGSL 往返精度测试（覆盖 `0.0`、`±2.0`、亚像素抖动、极端正深度与零清除）；`NativeTemporalSeed` 三种消费者角色（`classification` / `inline-taa` / `surface-writer`）的提交、中止重试、尺寸变更与 Fence 退役测试。
   - **GPU 组件与整帧验收**：`NativeTaaRuntime` 静止抖动超采样收敛、运动边缘抗锯齿、跨实例遮挡零鬼影、Hashed 植被稳定性、OIT 透明接收面重投影、`ambient-occlusion-temporal` 预览、`SurfacePresentPass` 融合 RCAS+Bloom 数值一致性、`PhysicalSkyIblResources` 滞回与 6 阶段渐进切换/中止恢复，以及 Bistro / Dungeon 在 `1920×1080 DPR 1 Scale 1.0` 下的同机位 ABBA 整帧 GPU/显存实测对比。
