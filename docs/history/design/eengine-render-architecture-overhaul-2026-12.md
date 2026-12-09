---
id: design/eengine-render-architecture-overhaul-2026-12
state: history
verifies:
  files:
    - docs/WEBGPU.md
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/render/ao/ContactAoPass.ts
    - engine/src/render/lighting/BendScreenSpaceShadowsPass.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionBins.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/deferred_surface_read.ts
    - engine/src/shaders/ao/contact_ao.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/shaders/native/native_local_lighting.ts
    - engine/src/shaders/ltc_ggx.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/src/render/ao/XeGtaoPreparationPass.ts
    - engine/src/render/ao/XeGtaoMainPass.ts
    - engine/src/render/ao/XeGtaoFilterPass.ts
    - engine/src/render/ao/XeGtaoTemporal.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/gpu/ResidentClusterAbi.ts
    - engine/src/gpu/ResidentClusterHeap.ts
    - engine/src/gpu/GeometryProductBytePool.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/LightDatabase.ts
    - engine/src/light/RectAreaLight.ts
    - engine/src/assets/geometry-product/ResidentClusterPage.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/PrevLitHistory.ts
    - engine/src/shaders/gi/gi_world_sdf.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_cull.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_route.ts
    - engine/src/shaders/view_geometry_sw_raster.ts
    - engine/src/shaders/subgroup_primitives.ts
---

# EEngine AAA 级渲染管线大重构设计：G-Buffer-First 统一架构与全 5 波次端到端蓝图

[执行工作线](../workstreams/render-architecture-overhaul.md) · [日志](../workstreams/render-architecture-overhaul-log.md) · [WebGPU 2026 能力合同](../../WEBGPU.md) · [Native Shading 不变量](../../architecture/native-shading.md) · [来源账本](../../porting/README.md) · [验证入口](../../VALIDATION.md)

---

## 1. 产品合同、设计原则与红队物理总账

### 1.1 产品合同、物理边界与“活设计”演进机制

- **核心目标**：让 EEngine 在 WebGPU 2026 Desktop 能力边界内，在重型写实场景（55M 实例三角面 + 实时 GI + 屏幕/世界混合反射 + 多面光源 + 接触 AO + 透明 + 时序超分）上达到甚至超越同级硬件的顶级 AAA 引擎（UE5 Nanite+Lumen / AMD Brixelizer GI / Decima / id Tech 7 / Frostbite）性能与画质水准。
- **参照硬件与代表场景**：
  - 参照卡：中端桌面 NVIDIA Turing（峰值 ~170 GB/s、持续实效 ~120 GB/s DRAM 带宽）。
  - 核心基准：`simready-warehouse`（22,067 实例 / 55M 三角、12 盏高棚面光 + 2 盏全场反弹面光、实时 GI + 环氧清漆反射 + AO + 透明）、`bistro-texture-compression`、`sponza`。
- **WebGPU 2026 硬契约**：
  - 严格遵守 [WEBGPU.md](../../WEBGPU.md)（2026-12 快照）：主路径不依赖未稳定 Bindless / MDI / Mesh Shader / 硬件光追 / 多队列 Async Compute；按 `device.features` / `wgslLanguageFeatures` 显式协商并特化利用已稳定或已合入 W3C 标准的 **`subgroups`、`subgroup_id`、`subgroup_uniformity`、`primitive-index`、`texture-formats-tier1/tier2`、`fragment_depth`、`immediate_address_space`（`setImmediates()`）及 `atomic-vec2u-min-max`（W3C PR `#5610` 单趟 64-bit 原子 min/max）**，且每一项扩展特化都附带等价的 WebGPU Core 兜底路径。
  - 保持 GPU-Driven 单帧零回读与零功能私有 submit；每次波次切换一次完成 `producer → product → 全部直接 consumers` 迁移并**立即删除旧路径与旧缓冲**，不留生产 A/B bridge 或兼容 fallback。
- **“活设计（Living Blueprint）”演进原则**：
  - 本文档一次性写透 **全 5 波次（波次 1–5）** 的源码级数据结构、Pass 划分、跨波次对齐 ABI 与移植边界，避免“做一步返工一步”；同时明确允许在后续波次实施中，如真机剖析发现更优方案或硬件编译器寄存器分布变化时，对内部实现与弹性性能阀位做出合理调整——所有变更须以真机实测数据为依据，同步更新本设计文档对应小节与 [工作线决策记录](../workstreams/render-architecture-overhaul.md#决策记录)。

### 1.2 已拍板的 5 项顶层架构选型

| 架构维度 | 已选定路线 | 否决的备选与理由 |
| :--- | :--- | :--- |
| **1. 帧执行序与深度金字塔** | **G-Buffer-First + 1 套 2-Pass 统一 SPD `rg32float` 深度金字塔**（全帧严格 1 次几何解码） | 否决现役倒置帧序（GI / AO / Directional 排在 Pass 1 之前导致 5 遍重复 V5 几何解码与 4–5 套深度金字塔） |
| **2. Pass 1 表面管线** | **方案 2B（Decima 式混合）**：大三角（集群屏幕包络 `> 32 px` 或 `masked/wind/near`）直走 Early-Z + 硬件 MRT G-Buffer（**16 B Fast Opaque MRT** + 选配 **32 B Extended MRT**，吃满 2× 硬件 DCC、免费 `dpdx/dpdy` 与全速 `TEX`）；微三角（`<= 32 px` 不透明非风动）走 VisBuffer；先零重烘焙修复 VT，再按需对 `<= 1K` 做加载期常驻 `texture_2d_array` 提升 | 否决纯 Compute VisBuffer 硬啃大三角（~75–100% 像素白付 3× 带宽与半速 `SampleGrad`）；否决方案 2A 纯 Nanite Fragment 分箱（大三角仍需像素端拉顶点，比 2B 慢 ~0.3–0.6 ms） |
| **3. 反射管线** | **统一单瓣半分辨率混合反射（2 Pass Scopes）**：优先清漆（无清漆走基底），直读 `deferred_gbuf` + 统一深度金字塔，Miss 内联回退 GI `octFiltered`（`r >= 0.15`）或 `4×2` 镜面队列走硬件 SDF（`r < 0.15`）；在 `DeferredResolve` 内联 4-tap 双边合成；彻底删除 `reflection_receivers`（33.2 MiB）、`GI/rough specular` 与 `SSSR/finish` 全屏 HDR 复制（16.6 MiB） | 否决现役 3 套竞争反射与双瓣全屏重跑（Warehouse 混凝土底本就不触发 SSSR，双瓣白烧近 2× 成本）；否决 `texture-formats-tier2` Post-Resolve 就地合成（须重算 Fresnel/DFG/IBL 且受制于 Tier 2 扩展） |
| **4. 接触 AO** | **1-Pass 半分辨率 Horizon AO（复用 Intel XeGTAO MIT 积分核，直读 `deferred_gbuf` 真实贴图法线 + 统一深度金字塔 + IGN 旋转 + 3×3 LDS 双边滤波）**，在 Deferred Resolve 内 4-tap 双边上采样 | 否决 6-Pass `XeGTAO`（`2.03 ms`，带私有 5-mip 深度、80 B/px 历史与 2 次深度猜法线）；亦否决 `0 ms` 完全删除 AO（会导致 `<15 cm` 托盘/纸箱接地发飘） |
| **5. 时序抗锯齿与超分** | **2–3 Pass 自研 Native TSR（基于 `NativeTaaRuntime` 扩展，忠实融合 Filament `taa.mat` + FFX FSR2/3 Lanczos2/速度膨胀核）**，支持 `0.5×–1.0×` 任意缩放，消费 EEngine 无损几何 Identity 反遮挡，复用 `SurfacePresentPass` 融合 RCAS | 否决在无相干全局原子 SPD 的 WebGPU 上硬跑 14-Pass `FSR3`（`2.66 ms` @ 0.67× + 重复 RCAS Pass + 无法消费精确几何身份） |

### 1.3 现役 7 大承重墙级架构缺陷（源码核验）

1. **倒置帧序与 5 遍 V5 解码 + 4–5 套深度金字塔**：`FrameProgramLowering.ts:1087-1777` 把 `XeGTAO`、`NearestDepth`（6 个独立 ComputePass 重复算 HZB `.g` 通道）、`GI`、`OpaqueDirectionalLightPass` 全排在 `NativeSurface` 之前，导致 `visibility + V5` 几何每帧重解 5 遍、深度金字塔造 4–5 套。
2. **Pass 1 自找 ~5 ms 软件模拟税**：`NativeExecutionBins`（2 趟重复 128-slot CAS 哈希）+ `NativeSurface`（`~1.0–1.8 KB/px` 缓存流量：强制 3 跳软件 VT + `native_surface.ts:2026` 100% Warp 分歧原子反馈 + `272 B` 17-mip VT 常量表 + 19–23 次 4-Bank SoA 非对齐顶点拉取 + `96 B` 集群 58% 死字段 + `336 B` 实例 7.41 MiB 爆 L2 + `24 B/px` 散写 `seed/identity` + 无条件 `workgroupBarrier()` 锁死 ~70 VGPR 溢出）。
3. **几何前端双倍顶点变换与串行扫描**：`view_geometry_packet.ts:396-418` 在 Compute 里解码并变换全部顶点到 `wg_clip[128]` 做剔除后直接丢弃，写入 `12–16 B/三角` 索引进 `128 MiB payload`，再由硬件 `native_packet_visibility.ts:209` 第二次解码并变换进 2×2 Quad（微三角 75% 辅助通道浪费）；另有 `maxDepth` 串行波次屏障、12–16 屏障 Hillis-Steele 扫描、`@workgroup_size(1)` `prefix_packet_bins` 与 `28 MiB` 顶点别名拓扑半堆。
4. **实时 GI 5 套重叠缓存 + 24–29 Pass + 无硬件三线性 SDF**：叠放 `SurfaceCache` + `WRC`（每射线最多 64 次 `textureLoad`）+ `ScreenProbes` + `41,472 槽 Brick SH`（114k `i32 atomicAdd`/帧）+ `3-Pass 像素级 SH 降噪`（11 张纹理 + 4× V5 解码）；`gi_world_sdf.ts:26` 用 `r32uint` 软件位打包放弃硬件三线性且空砖仍读 3D 图集；`lightingResponse === 1` 触发 48-Pass 尖刺；每帧新建 12–25 个 BindGroup。
5. **3 套竞争反射 + 6-Pass 独立 XeGTAO**：Pass 2B `deferred_gi_eval_specular` + 双瓣 `SSSR`（128 步 HiZ + 命中点逐像素大气/高度雾步进 + `33.2 MiB reflection_receivers` + `16.6 MiB SSSR/corrected opaque` 复制 + `SSSR/noise`）+ 夹心 4-dispatch `GI/rough specular`；外加 `2.03 ms` 6-Pass `XeGTAO`。
6. **直接面光 `O(N)` 全遍历 LTC**：12 盏高棚面光 + 2 盏 `74m×60m` 全场反弹面光全分辨率硬遍历（5.71–7.53 ms），且 2 盏无限距反弹面光把 `local_data.global_count` 置 2 废掉 Pass 2A 3D 集群早退，强制全屏跑 3 次完整 LTC；Turing VGPR 悬崖已证实不可把重型 14-灯 2A 盲目硬合进 2B（此前实测溢出 `+5 ms`）。
7. **14-Pass FSR3 + 132.7 MB 默认 OIT + 零价值死功**：WebGPU 无相干 SPD 迫使 FSR3 拆出 13–15 Pass + 重复 RCAS；普通单层玻璃默认分配 `132.7 MB` 64 B/px OIT 并在 TAA 前劫持背景运动矢量导致拉丝；1080p 下 `VirtualTextureResidency` 稳态 BC7 驱逐抖动白烧 `0.61–3.03 ms`；`sunShadowsEnabled: false` 室内场景空跑太阳 BendSSS + `OpaqueDirectional`（`0.66 ms`）。

### 1.4 红队物理校准总账（Turing ~170 GB/s 实效 120 GB/s · 零画质妥协）

每项均以实测显存读写字节 / 120 GB/s 实效带宽底线、WebGPU Core 约束与画质护栏反演校准（已扣除纸面理想值）：

| 子系统 | 现役 `P1-M3` (`32c9c908`)<br>`1080p` / `0.67×` | 现役 Pass 数 | **5 波次目标 `1080p@1.00×`** | **5 波次目标 `1080p@0.67×`** | **5 波次目标 `720p@0.67×`** | 目标 Pass 数 |
| :--- | ---: | :---: | ---: | ---: | ---: | :---: |
| 1. Geometry Frontend + 统一 2-Pass SPD 深度金字塔 *(Spec A `atomic-vec2u-min-max` 下限可再降 0.3–0.5 ms)* | `5.91 / 5.11 ms` | 6–10 | **`2.20 ~ 3.00 ms`** | **`1.90 ~ 2.60 ms`** | **`1.65 ~ 2.25 ms`** | 3–4 |
| 2. Pass 1 G-Buffer（2B 混合 Fast/Extended MRT + VT 修复/常驻） | `6.98 / 3.59 ms` | 4 | **`2.00 ~ 2.90 ms`** | **`1.05 ~ 1.50 ms`** | **`0.60 ~ 0.85 ms`** | 1–2 |
| 3. Direct Lighting（Pass 2A：ReSTIR DI + 镜面 Top-2 护栏，反弹入 Pass 2B） | `7.77 / 3.56 ms` | 2 | **`2.00 ~ 2.70 ms`** | **`0.95 ~ 1.30 ms`** | **`0.48 ~ 0.65 ms`** | 1–2 |
| 4. Deferred Resolve（Pass 2B：Sun+GI+IBL+AmbientFill+反射+AO+HDR，0 receiver 写） | `5.07 / 2.39 ms` | 1 | **`1.80 ~ 2.30 ms`** | **`0.85 ~ 1.10 ms`** | **`0.42 ~ 0.55 ms`** | 1 |
| 5. Real-Time GI（2 缓存 + 硬件 `r8unorm` 3D SDF + 1-Pass 边缘稳定） | `5.28 / 2.99 ms` | 24–29 | **`2.20 ~ 3.00 ms`** | **`1.25 ~ 1.70 ms`** | **`0.75 ~ 1.05 ms`** | 3 Scopes |
| 6. Unified Reflections（1-Lobe 半分辨率混合反射，0 HDR 拷贝） | `4.38 / 2.15 ms` | 8–13 | **`1.35 ~ 1.85 ms`** | **`0.65 ~ 0.90 ms`** | **`0.35 ~ 0.50 ms`** | 2 Scopes |
| 7. Contact AO（1-Pass 半分辨率 Horizon AO，直读 `RT2` 真实法线） | `2.02 / 0.95 ms` | 5–6 | **`0.35 ~ 0.50 ms`** | **`0.18 ~ 0.28 ms`** | **`0.10 ~ 0.16 ms`** | 1 |
| 8. Temporal AA / Upscale（2–3 Pass Native TSR + 融合 Present RCAS） | `1.45 / 2.91 ms` | 2 / 14 | **`0.95 ~ 1.35 ms`** | **`0.95 ~ 1.35 ms`** | **`0.48 ~ 0.68 ms`** | 2–3 |
| 9. Transparency（Post-TSR 单趟 Separate Translucency，0 B OIT） | `1.40 / 0.75 ms` | 3 | **`0.45 ~ 0.65 ms`** | **`0.25 ~ 0.38 ms`** | **`0.14 ~ 0.22 ms`** | 1 |
| 10. 其余（Bloom / Present / Env / Cluster / Radiometry / 残余，0 VT 转码 / 0 太阳空跑） | `2.97 / 2.19 ms` | 10+ | **`1.55 ~ 2.00 ms`** | **`1.05 ~ 1.40 ms`** | **`0.65 ~ 0.85 ms`** | 4–5 |
| **▶ GPU 总耗时 (`cmdP50`)** | **`44.49 / 27.53 ms`** *(含杂项)* | **56–65+** | **`14.85 ~ 20.25 ms`** | **`9.08 ~ 12.51 ms`** | **`5.62 ~ 7.76 ms`** | **~18–22** |
| **▶ 换算实机帧率**（含 `1.0–1.2 ms` @ 1080p / `0.2 ms` @ 720p 开销） | **`21.6 / 34.0 FPS`** | — | **`47 ~ 63 FPS`** | **`73 ~ 99 FPS`** | **`126 ~ 172 FPS`** | — |

*(Bistro / Sponza `1080p@1.00×` 同步从 `9.53 / 10.87 ms` 降至 **`~3.2 ~ 4.8 ms`** 纯 GPU 负载；全流程净释放显存 **`~330–400+ MiB`** @ 1080p 未计可选 `<=1K` 常驻提升。)*

### 1.5 画质损益与不可突破的 4 条画质护栏

- **明显提升（↑）**：① 2B 硬件全速 8× 各向异性与硬件三线性 Mip + 根除 VT 驱逐糊块；② GI 世界 SDF 升级 `r8unorm` 硬件三线性 3D 纹理（消除体素阶梯感）+ 粗层半径扩至 `±40.25 m`；③ 1-Pass Horizon AO 改读 G-Buffer 真实贴图法线（消除 5-tap 深度猜法线伪影）；④ Native TSR 消费无损几何 Identity（动态鬼影低于 FSR3）+ Post-TSR 半透明根除背景运动矢量拉丝；⑤ `sqrt()` 编码 `RT0/RT1` 使暗部反照率精度提升 10× 且电介质 `F0=0.04` 零量化误差。
- **基本无损（≈）**：单瓣混合反射（清漆优先、基底回退，Warehouse 环氧地坪与镀铬货架 100% 覆盖）。
- **不可突破的 4 条画质护栏（已全部计入校准预算）**：
  1. **GI**：保留 1-Pass 零 V5 解码边缘稳定 Pass（`UnifiedDepthPyramid` 边缘检测 + `outHist < 6` 去遮挡双边抛光）与 `SurfaceCache` `0.25–4.0 m` 预热/远场注入 + `±40.25 m` 粗层 SDF，严禁退化为 16×16 块状漏光或 31 m 远景黑崖；
  2. **ReSTIR DI**：低粗糙度（`r ∈ [0.25, 0.35]` C¹ 过渡，`r < 0.30` 环氧清漆与抛光金属）强制走反射方向 Top-2 确定性精确 LTC，防止高棚灯条倒影沸腾；全场反弹面光折叠须同时保留漫反射与镜面/清漆掠射光泽；
  3. **Contact AO**：保留 1-Pass 半分辨率 Horizon AO，防止托盘/纸箱接地发飘；
  4. **几何无缝**：SW 微三角软光栅与 HW 硬件光栅共享完全一致的两步变换 `world_to_clip * (object_to_world * pos)` 与 24.8 Top-Left 填充规则，Spec A（64-bit）与 Spec B（2-Pass 32-bit）达成逐像素 Bit-Exact 一致。

---

## 2. 跨波次统一 ABI 与所有权契约（Waves 1–5 零返工对齐）

为确保波次 1 到波次 5 像齿轮一样咬合、后一波次不推翻前一波次数据结构，以下 5 份跨波次共享契约在全路线中统一锁定（如实施期确需调整，须在 [工作线决策记录](../workstreams/render-architecture-overhaul.md#决策记录) 同步登记）：

### 2.1 分阶段统一 G-Buffer ABI（Wave 1 → Wave 2–5）

- **为何分两阶段（WebGPU Core `<= 4` Storage Textures 硬数学约束）**：
  - **波次 1** 时 Pass 1 仍为现役 Compute `NativeSurface` 且尚未剥离 `temporal_seed` / `temporal_identity`（共占 2 个 storage texture 槽位），因此波次 1 保持现役 `deferred_gbuf (2 × rgba32uint 2d-array)`（仅占 1 个槽位，合计 `3 <= 4` Core），但**立即抽出唯一共享解包头 `deferred_surface_read.ts`** 供 `ContactAO`、`DeferredResolve` 及后续消费者调用。
  - **波次 2** 剥离 `temporal_seed` / `temporal_identity`（释放 2 个 storage 槽位）的同时，原子切换至 **Split Unified MRT** 并只改一处 `deferred_surface_read.ts`——此后波次 3（GI / 反射）与波次 5（ReSTIR DI）直接建立在该最终布局上，零二次迁移：

| 附件 / 纹理 | 格式与字节 | 1080p 显存 | 精确位域编码 | 跨波次消费者按需读取（最小带宽） |
| :--- | :--- | :---: | :--- | :--- |
| **`RT0`** | `rgba8unorm` (`4 B/px`) | `7.91 MiB` | `.rgb = sqrt(diffuse.rgb)`（暗部 10× 精度）；`.a = material.occlusion` | Pass 2A/2B；GI 仅需时读 |
| **`RT1`** | `rgba8unorm` (`4 B/px`) | `7.91 MiB` | `.rgb = sqrt(specularF0.rgb)`（`F0=0.04` 精确整数 `51`，0 误差！）；`.a = roughness` | Pass 2A/2B；**Wave 3 反射读 `RT1+RT2`（省 `RT0`！）** |
| **`RT2`** | `rg32uint` (`8 B/px`) | `15.82 MiB` | `.r = pack2x16snorm(oct(mapped_normal))`（`<0.0055°`）；`.g = flags[0..7] \| oct8(geoN)[8..23] \| frame_tag[24..31]` | **Wave 1 ContactAO 仅读 `RT2`（`8 B/px`, -50%）**；**Wave 3 GI Setup/Stabilize 仅读 `RT2`（`8 B/px`）**；Epoch 清零仅清 `RT2` |
| **`RT3`** *(按需分配)* | `rgba32uint` (`16 B/px`) | `0` 或 `31.64 MiB` | 沿用 P1-M1 Layer 1：`.r = rgb9e5(emissive)`，`.g = coatNormal / subsurf`，`.b = translucency`，`.a = coatFactor/coatRough/canopy/subThick` | 仅当场景存在清漆/自发光/SSS/动态天气材质时分配与绑定；Fast-Only 场景 `0 B` |

- **Core 合规性**：Fast MRT = `16 B/sample`（Compute 占 `3` 个 Storage Texture）；Extended MRT = **`32 B/sample`**（Compute 占 **`4`** 个 Storage Texture）——严格命中 WebGPU Core `maxColorAttachmentBytesPerSample = 32 B` 与 `maxStorageTexturesPerShaderStage = 4`，且 `rgba8unorm` / `rg32uint` / `rgba32uint` 均为 100% Core `RENDER_ATTACHMENT | STORAGE_BINDING` 双支持格式。

### 2.2 统一 `64 B` 热实例 + `32 B / 32 B / 16 B` 集群分流 + 单一 V5 AoS 缓冲（Wave 2 ↔ Wave 4 ↔ VSM）

波次 2 一次性落成波次 4 与 VSM 所需的最终内存布局，**波次 4 零结构体返工**：

1. **`HotFrameInstance`（`64 B` = 精确 1 条 GPU Cache Line，22,067 实例仅 `1.41 MiB` 常驻 Turing L2，且 100% 视口无关，Main View / Sun VSM / Local VSM / Precipitation 共享同一份热表！）**：
   - `0..47`：`affine_0/1/2: vec4f`（3×4 `object_to_world`，平移存 `.w`；删除 `64 B` `object_to_clip`、`48 B` `normal_x/y/z` 与 `48 B` 死字段 `motion_normal`）
   - `48..51`：`material_and_bin: u32`（`material_handle_16 | (raster_bin_16 << 16)`，支持 65,535 材质与分箱，波次 4 路由免二次查材质表）
   - `52..55`：`flags: u32`（既有 `GPU_INSTANCE_FLAGS` + `bit 18 MirrorHandedness` + `bit 19 NonUniformScale` + `bit 20 MotionNonIdentity`）
   - `56..59`：`generation: u32`（帧代号）
   - `60..63`：`conservative_scale: f32`（预计算最大轴缩放，供波次 4/VSM 剔除与选择免 3× `length()`；仅罕见 `foliage_optics` 路径从常驻冷表 `scene.instances` 读 `geometry_record_index`）
2. **三流集群拆分（`32 + 32 + 16 = 80 B < 96 B` 现役，两条热流均精确对齐半条 Cache Line）**：
   - **`HotRasterCluster`（`32 B`）** — SW 软光栅、HW 深度/MRT、VisBuffer 解析、VSM 光栅消费：`pos_word`, `attr_word`, `tri_word`, `counts_format_flags (v_cnt:8 | t_cnt:8 | attr_mask:6 | aos_stride_code:2 | flags:8)`, `origin_x/y/z (3×i32)`, `pos_scale (f32 = exp2(step_log2))`。
   - **`HotCullCluster`（`32 B`）** — 2 级 BVH 选择/路由、ShadowMeshletBounds 消费：`bounds_min (12 B)`, `bounds_max (12 B)`, `cone (4 B)`, **`refine_group_id (4 B)`**（内联进热剔除流，彻底消除 `view_geometry_selection.ts:479` 对 128 MiB 顶点池的随机 L2 缺失！）。
   - **`ColdClusterMeta`（`16 B`）** — 仅冷态/调试消费：`generation`, `cluster_id`, `topology`（波次 4 彻底退役）, `asset_material_debug`。
3. **单一 `geometry_pool: array<u32>` + 加载期 Worker AoS 重排（零 `.ee*` 资产重烘焙）**：
   - Desktop（`maxStorageBufferBindingSize >= capacityBytes`）合 4 Bank 为 1 个统一 `geometry_pool`，每着色阶段立省 **3 个 Storage Buffer 绑定槽**；上传前在既有 Worker `prepareResidentClusterPage`（~0.08 ms/页，渲染线程 0 ms）重排为对齐子流：**`8 B/v` Position 流 + `16 B/v`（95%）/`24 B/v` AoS Attribute 流 + `4 B/tri` Index 流**，消除全部非对齐字节余数分支。

### 2.3 统一集群大小分流谓词（Wave 2 ↔ Wave 4 严格一致）

波次 2 与波次 4 共享**同一条集群级分类谓词**（不按单三角拆分，彻底消除二次 payload 预留与 SW→HW 单三角溢出）：

```wgsl
const SW_CLUSTER_MAX_EXTENT_PX: f32 = 32.0; // 24.8 定点 |cross| <= 1.34e8 << 2^31-1 数学防溢出界
let bbox_px = (cur_uv_max - cur_uv_min) * vec2f(vp_w, vp_h);
let max_extent_px = max(bbox_px.x, bbox_px.y);
let is_micro_vis_or_sw =
  is_opaque_non_wind && !straddles_near && !is_hashed_foliage && !force_visbuffer &&
  (max_extent_px <= SW_CLUSTER_MAX_EXTENT_PX);
```

- **满足 `is_micro_vis_or_sw`**：波次 2 走硬件 VisBuffer；波次 4 原地无缝切换为 **Compute SW 微三角软光栅**，写入同一份 ABI5 `visibilityKey (rg32uint)`，下游 `NativeExecutionBins` + `NativeSurface` 微三角解析零改动！
- **其余（`> 32 px` 大三角 / `masked` / `wind` / 穿近平面）**：波次 2 与波次 4 均走 **HW Depth Prepass + HW MRT G-Buffer**（波次 4 改用非索引 `drawIndirect(384)`，彻底退掉 128 MiB `payload`）；`hashed` 树叶走 HW VisBuffer 保持 `foliage_fast_threshold` 逐图元一致。

### 2.4 无损压缩 `temporal_identity` 与解析静态重投影（Wave 2 → Waves 1/3/4/5）

- **源码验证事实**：`resident_surface_reader.ts:23-29` 与 `native_temporal_seed.ts:72-81` 证实，128-bit `temporal_identity = vec4u(instance_slot+1, geom_sig, mat_sig, mat_slot+1)` 的高 96 位**严格只依赖 `instance_slot` 与材质目录，与图元/像素无关**。
- **无损因式分解（100% Bit-Exact 等价，VRAM `-47.5 MiB` @ 1080p）**：
  - **逐像素**：`instance_id_tex`（`r32uint`，`4 B/px`，双缓冲 `15.82 MiB` vs 现役 `63.28 MiB`）。由 **HW Depth Prepass**（`depth32f + r32uint = 4 B` 附件，高 ROP DCC）与 **Micro VisBuffer / 波次 4 SW Merge**（`[visibilityKey, instance_id] = 12 B` 附件，含波次 4 Recovery）共同维护——所有 Render Pass 严格 `<= 32 B` Core！
  - **逐实例**：`curr/prev_instance_rev_table: array<vec4u>`（`16 B × instances = 345 KiB`，100% 常驻 L2），由 `view_geometry_instances.ts` 每帧写一次。消费者先比 `prev_inst == curr_inst`，相等时查 `curr_rev[slot] == prev_rev[slot]`，100% 等价于 128-bit 全量比对。
- **静态运动矢量解析化 + 稀疏动态覆盖**：
  - 95–100% 静态像素（`(RT2.g & FLAG_DYNAMIC_OR_WIND) == 0u`）在 `TSR/Prepare`、`GI/edge stabilize`、`Refl/Denoise`、`ReSTIR DI` 内用 `prev_clip_from_curr_ndc * vec4f(ndc, reverse_z, 1.0)` 4 条 FMA 直接解析，省掉全屏 `8 B/px` `temporal_seed` 读写（`-33.2 MiB/帧`）。
  - 仅当帧内存在动态/风动实例时，运行单趟 Early-Z `depthCompare: "equal"` 的稀疏 `dynamic_velocity (rg32uint)` 覆盖 Pass；纯静态场景（Warehouse/Bistro/Sponza） **`0 B` 分配、`0.00 ms` 耗时**。

### 2.5 统一深度金字塔与共享半分辨率 `prev_lit_hdr_half`（Wave 1 → Waves 3/4/5）

- **`UnifiedDepthPyramid`（波次 1 落地）**：2-Pass SPD `rg32float`（`.r = minReverseZ` 供 HZB 遮挡剔除，`.g = maxReverseZ` 供 GI/反射 HiZ 步进、ContactAO 与 GI 边缘平整快路径；无 `rg32float` 存储纹理支持时自动降级 `2 × r32float`）。
- **`prev_lit_hdr_half` + `prev_depth_half`（波次 3 落地）**：`ceil(W/2) × ceil(H/2)` `rgba16float`（`3.96 MiB` @ 1080p），在 `DeferredResolve` 后由 `GI/CaptureLit` 产出一次，同时供 **GI Screen Resolve** 与 **Unified Reflections** 共享消费（省去各自私有的全屏/半屏 HDR 拷贝）。

---

## 3. 全局 5 波次路线总览与完整帧流演进

| 波次 | 完整架构闭环 | 跨波次前置 | 红队校准单波净省 (`1080p` / `0.67×`) | 关键显存 / Pass 变化 |
| :--- | :--- | :--- | :--- | :--- |
| **波次 1** *(第 4 节)* | G-Buffer-First 帧序反转 + 2-Pass SPD 统一深度金字塔 + 退 `OpaqueDirectional` & 太阳空跑 + 1-Pass Horizon AO + 2–3 Pass Native TSR + VT 稳态驱逐修复 | 无（基于 `HEAD 32c9c908`） | **`-3.0 ~ -3.5 ms`** / **`-3.0 ~ -3.6 ms`**（Sponza `-2.8~3.1 ms`） | 砍 **~22 Pass**；释 `opaque_directional` / XeGTAO 历史 / FSR3 5 对历史 |
| **波次 2** *(第 5 节)* | Pass 1 方案 2B（大三角 Early-Z + 16 B/32 B Split MRT + 微三角 VisBuffer）+ 零重烘焙 VT 修复/可选 `<=1K` 常驻 + V5 AoS 统一缓冲 + `64 B` 热实例/`32 B` 热集群 + 剥离静态 `seed/identity` | 波次 1 G-Buffer-First 边界 | **`-4.2 ~ -5.2 ms`** / **`-2.1 ~ -2.6 ms`**（Bistro/Sponza Pass 1 腰斩） | 净减 `>= 55 MiB`（不开常驻）；开 `<=1K` 上限 `+256 MiB` |
| **波次 3** *(第 6 节)* | GI 5→2 缓存（退 Brick SH / 退 WRC / 1-Pass LDS 边缘稳定 / 硬件 `r8unorm` 3D SDF / 3 Scopes 合批 / 封顶 48-Pass 尖刺）+ 反射 3→1 单瓣半分辨率混合反射（退 `reflection_receivers` & `SSSR/finish`） | 波次 1 深度金字塔 + 波次 2 Split MRT | **`-5.5 ~ -7.0 ms`** / **`-2.8 ~ -3.6 ms`** | 砍 **~25 Pass**；净省 **`~92.6 MiB`** VRAM |
| **波次 4** *(第 7 节)* | 几何前端 Hybrid SW+HW（`<= 32 px` SW 软光栅：`atomic-vec2u-min-max` 单趟 64b / Core 2-Pass 32b `SwSurvivingTri32B`；`> 32 px` 非索引 `drawIndirect(384)`；每顶点全引擎仅变 1 次）+ 2 级 LDS BVH8 + `subgroups` 扫描 | 波次 2 `64 B` 热实例、`32 B` 热集群与 2B 分流 | **`-3.0 ~ -3.8 ms`** / **`-2.6 ~ -3.4 ms`**（720p 砍半固定税） | 几何+HZB 降至 `3–4 Pass`；净省 **`~139 MiB`** VRAM |
| **波次 5** *(第 8 节)* | 宏观反弹面光解析折叠进 Pass 2B + `bevy_solari` Whole-Light ReSTIR DI `O(1)`（含 `r < 0.30` 确定性 Top-2 镜面/清漆护栏）+ Post-TSR 单趟 Separate Translucency（按需 OIT） | 波次 1 Native TSR + 波次 2/3 精简 G-Buffer/Resolve | **`-4.0 ~ -5.0 ms`** / **`-2.0 ~ -2.5 ms`** | OIT 常规 **`0 B`**（`-132.7 MB`）；`local_count` `O(1)` |

**全 5 波次落地后的目标单帧执行流（~18–22 活跃 GPU Pass）**：

```text
[1] Geometry/Cull + 2-Level LDS BVH8 Traverse + Select/Route (32px SW/HW split, 0-barrier subgroups)
[2] Geometry/HW Depth + InstanceID Prepass (hw_clusters: drawIndirect 384, depth32f + r32uint 4B)
[3] Geometry/SW Micro-Tri Compute Raster (sw_clusters <=32px, HW Early-Z; Spec A 64b / Spec B 2-Pass 32b)
[4] Geometry/SW Micro-Tri Merge (1 fullscreen tri, discard 75%+, writes visibilityKey + instance_id)
[5] UnifiedDepthPyramid (2-Pass SPD rg32float min/max; optional Late HZB Recovery -> Final SPD)
[6] Pass 1A: HW MRT G-Buffer (hw_clusters, depthCompare:"equal", 16B Fast / 32B Extended MRT)
[7] Pass 1B: VisBuffer Micro-Tri Resolve (visibilityKey!=EMPTY -> same Split MRT; 0.00ms if sw==0)
    └─ (Optional sparse dynamic_velocity pass: 0.00ms on static scenes)
[8] ContactAO (1-Pass Half-Res Horizon AO reading RT2 + UnifiedDepthPyramid + 3x3 LDS bilateral)
[9] Real-Time GI (Scope 1 GI/World [r8unorm 3D SDF + SurfaceCache] + Scope 2 GI/ScreenProbes [1-Pass edgeStabilize])
[10] Unified Reflections (Scope 1 Refl/Trace [HiZ + octFilt + 4x2 mirror SDF] + Scope 2 Refl/Denoise [10x10 LDS + dual-motion])
[11] Direct Lighting Pass 2A (ReSTIR DI Mode A 1-Pass / Mode B 2-Pass + Glossy Top-2 LTC Guardrail)
[12] DeferredResolve Pass 2B (Sun/VSM + GI + IBL + AmbientFill 272B + 4-tap Refl + 4-tap AO -> HDR)
[13] GI/CaptureLit (downsample HDR -> shared prev_lit_hdr_half 3.96 MiB) + EnvironmentResolve (sky)
[14] NativeTSR (2-Pass Prepare + Accumulate, 0.5x..1.0x, lossless r32uint+revTable identity)
[15] Post-TSR Separate Translucency (1-Pass unjittered, deterministic Top-2+AmbientFill, 0B OIT; on-demand OIT if needed)
[16] Radiometry / Bloom / SurfacePresentPass (fused RCAS)
```

---

## 4. 波次 1 设计：G-Buffer-First 帧序反转、统一深度金字塔、单趟 Horizon AO 与 Native TSR

波次 1 是整个 AAA 架构换代的“地基翻转”闭环：在不改动几何前端、不重烘焙任何资产的前提下，**一次反转帧执行序、统一深度金字塔、删除 4 个重型/冗余旧子系统，立即削减 ~22 个 GPU Pass 屏障并为波次 2–5 铺平数据流**。

### 4.1 端到端执行序与 Owner 数据流（波次 1 落成态）

```text
Visibility (depth + visibilityKey)
  ├─► [1] UnifiedDepthPyramid (2-Pass SPD, rg32float min/max, mips 0..N)
  │       └─ 消费者: HZB 剔除 / GI HiZ / SSSR HiZ / ContactAO / NativeTSR
  ├─► [2] NativeExecutionBins + VT Upload (修复 1080p 稳态驱逐抖动 -> 0.00 ms 稳态转码)
  ├─► [3] NativeSurface/GBuffer (Pass 1 — 从原 monolithic NativeSurface 拆出)
  │       ├─ 产出: deferred_gbuf (波次 1 暂维持 2x rgba32uint 2d-array，挂唯一共享解包头 deferred_surface_read.ts),
  │       │        temporal_seed, temporal_identity
  │       └─ 仅执行主路径 lit deferred 材质；diagnostic/unlit/bootstrap 保持单段路径
  ├─► [4] ContactAO (新: 1-Pass 半分辨率 Horizon AO，复用 Intel XeGTAO MIT 积分/边权核)
  │       ├─ 读: UnifiedDepthPyramid + deferred_gbuf (真实贴图法线) + camera
  │       └─ 产出: half_ao (r16float 或 directional 模式 r32uint, internal-half)
  ├─► [5] GI (现役 GI 移至 G-Buffer 之后，本波次已切到 UnifiedDepthPyramid，波次 3 彻底改造内部)
  ├─► [6] BendScreenSpaceShadows (门控: shadowVisibilityEnabled === false 时彻底跳过太阳 BendSSS)
  ├─► [7] NativeSurface/DeferredResolve (Pass 2A LocalLights + Pass 2B Sun/VSM+GI+IBL+AO+HDR)
  │       ├─ 太阳直接光 + Sun VSM + Sun BendSSS 折叠进 Pass 2B（彻底删除 OpaqueDirectionalLightPass）
  │       ├─ Pass 2B 直接 4-tap 双边上采样 half_ao（严控 VGPR 增量 <= 0.15 ms）
  │       └─ 产出: NativeSurface/HDR, reactive, reflection_receivers(至波次 3 删除)
  ├─► [8] GroundCoverShade / Impostors / SSSR / Transparency / EnvironmentResolve
  └─► [9] NativeTSR (新: 2-Pass 扩展自 NativeTaaRuntime，支持 0.5x..1.0x，替代 14-Pass FSR3)
          └─► Radiometry / Bloom / SurfacePresentPass (复用既有融合 RCAS)
```

### 4.2 逐项子闭环详细契约（Producer → Product → 全部直接 Consumers）

1. **闭环 1A — FrameGraph 拆分为 `NativeSurface/GBuffer` 与 `NativeSurface/DeferredResolve`**：
   - `NativeSurface`（[NativeSurface.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/surface/NativeSurface.ts)）拆出显式编码入口 `encodeGBuffer(encoder)` 与 `encodeDeferredResolve(encoder)`，由 [FrameProgramLowering.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/program/FrameProgramLowering.ts) 注册为两个独立 FrameGraph 节点。
   - `deferred_gbuf` 交由 FrameGraph 托管瞬态生命周期，延续 `g0.w` bit 0 有效位 + 8-bit 帧标签 `(frameIndex & 0xff) << 24`（255/256 帧零清零）；新增唯一共享解包模块 `deferred_surface_read.ts` 为波次 2 切 Split MRT 留单一接缝。`diagnostic / unlit / bootstrap` 路由跳过 `GBuffer` 节点，单段直写 `hdr`。
2. **闭环 1B — 统一 2-Pass SPD 深度金字塔（忠实移植 `FidelityFX-SDK c6efa6bf` `ffx_spd.h`）**：
   - 升级 [HierarchicalZBuffer.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/HierarchicalZBuffer.ts) 为 **2-Pass 共享内存 4-Mip/Dispatch 统一深度金字塔**：Pass 1 产出 Mip 1..4（Mip 0 由 `copyTextureToTexture` 或 5-storage 扩展一次写出，严格遵守 Core `<= 4` Storage Texture 上限），Pass 2 产出 Mip 5..8/9。
   - 格式：`rg32float`（`.r = minReverseZ` 供 HZB 剔除，`.g = maxReverseZ` 供 SSSR/GI 最近深度步进与 ContactAO；若 `rg32float` 不可作 storage texture 则自动走 `2 × r32float` Core 路径）。`finalHzb` 仅当 recovery pass 实际执行或请求时重建。
   - **立即退役**：删除 [NearestDepthPyramid.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/depth/NearestDepthPyramid.ts) 生产节点与 [XeGtaoPreparationPass.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/ao/XeGtaoPreparationPass.ts) 的 5-mip 私有深度。
3. **闭环 1C — 退役 `OpaqueDirectionalLightPass` + 太阳阴影零死功门控**：
   - 删除 [OpaqueDirectionalLightPass.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/lighting/OpaqueDirectionalLightPass.ts) 与 `opaque_directional`（`-16.6 MiB/帧` + 退整趟全屏 V5 解码）。
   - 太阳直接光与 Sun VSM 迁入 `DeferredResolve`（仅在 `physicalSun && shadowVisibilityEnabled` 时编入 VSM 分支）；`shadowVisibilityEnabled === false` 时在 `FrameProgramLowering.ts` 彻底跳过太阳 `BendScreenSpaceShadows`（`0.416 ms → 0.00 ms`）。
   - **Turing VGPR 护栏**：若开启太阳阴影时合并 Sun VSM 使 Pass 2B 增幅 `> 0.35 ms`，自动切离为读 `deferred_gbuf + scene_depth`（零 V5 解码！）的超薄单通道 `r8unorm` 太阳阴影解析 Pass，绝不回退旧 Pass。
4. **闭环 1D — 1-Pass 半分辨率 Horizon Contact AO（复用 Intel `XeGTAO a5b1686c` MIT 核）**：
   - 新建单 Pass `ContactAoPass`：半分辨率（`8×8` WG），读 `UnifiedDepthPyramid` + `deferred_gbuf` 真实 `mapped_normal` + 相机 Uniform；以 IGN/蓝噪声旋转执行 2–3 slice × 2–3 step 水平角积分（兼容标量 `r16float` 与定向 `r32uint` Bent Normal），`workgroupBarrier()` 后在共享内存内完成 3×3 深度/法线双边去噪并单次写出 `half_ao`（**0 私有历史纹理、省 80 B/半像素、0 独立上采样 Pass**）。
   - `DeferredResolve` 内 4-tap 深度加权双边上采样 `half_ao`（严控 Pass 2B 增幅 `<= 0.15 ms`）。**立即退役** 6-Pass `XeGtao*` 生产路径。
5. **闭环 1E — 2–3 Pass 自研 Native TSR（组合忠实移植 Filament `taa.mat` + FFX FSR2/3 `Accumulate` + WickedEngine LDS）**：
   - 扩展 [NativeTaaRuntime.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/temporal/NativeTaaRuntime.ts) 统一支持 `renderScale ∈ [0.5, 1.0]`：
     - **`TSR/Prepare`（`internal-full`，`~0.20–0.35 ms`）**：3×3 最近深度速度膨胀（去除抖动偏置）、Karis 亮度权重与活性/锁定掩码 → 写 `dilated_velocity (rg16float)` + `tsr_meta (rgba8unorm)`。
     - **`TSR/Accumulate`（`output-full`，`~0.75–0.95 ms`）**：`10×10` LDS 预取 + 亚像素抖动感知 Lanczos2/Blackman-Harris 空间核 + 5-tap Catmull-Rom 历史重建 + EEngine 128-bit 精确几何 Identity 反遮挡 + Karis YCoCg 方差盒裁剪 + Lottes 抗闪烁 + 树叶哈希保护。
     - **锐化**：复用 `SurfacePresentPass` 既有融合 RCAS（零额外 Pass）。
   - **立即退役**：从生产 FrameGraph 移除 14-Pass `Fsr3UpscalerRuntime` 与 5 对持久历史纹理。
6. **闭环 1F — 根除 `VirtualTextureResidency` 1080p 稳态 BC7 转码抖动**：
   - 修复 [VirtualTextureResidency.ts:979-1003](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/gpu/VirtualTextureResidency.ts#L979-L1003) 1080p 物理池工作集、LRU 冷却帧窗口与 `this.limited` Mip 钳制滞后，确保稳态静态镜头 **0 驱逐、0 BC7 转码（`0.000 ms`）**。

### 4.3 波次 1 WebGPU Core 绑定审计与验证边界

- 所有新增/改造 Pass 均严格落在 Core 下限内：`UnifiedDepthPyramid`（`<= 4` ST、`1` 采样）、`ContactAoPass`（`2` 采样、`1` ST、`1` Uniform）、`TSR/Prepare`（`4` 采样、`2` ST）、`TSR/Accumulate`（`7` 采样、`1` ST、`<= 10 KiB` LDS）。
- 验证边界与弹性门槛见 [工作线波次 1 施工卡](../workstreams/render-architecture-overhaul.md#波次-1-施工卡g-buffer-first-帧序反转统一深度金字塔单趟-horizon-ao-与-native-tsr)。

---

## 5. 波次 2 设计：Pass 1 方案 2B 混合硬件 MRT + 微三角 VisBuffer + 零重烘焙 VT 修复 + V5 AoS / 热记录瘦身

波次 2 彻底拆掉现役 Pass 1 的 ~5 ms 软件模拟税（强制 3 跳软件 VT、全屏 100% Warp 原子反馈、272 B mip 表、4-Bank 非对齐顶点拉取、336 B 实例与 96 B 集群爆 L2、Pass 1 散写 `24 B/px` temporal 输出），并一次性建好波次 3/4/5 共同依赖的 Split Unified MRT、`64 B` 热实例、`32 B` 热集群与无损 `r32uint` Identity 地基。

### 5.1 Split Unified G-Buffer 精度审计与双路径同源打包

- 采用第 2.1 节定义的 **`RT0 (rgba8unorm) + RT1 (rgba8unorm) + RT2 (rg32uint)`（16 B Fast）+ 按需 `RT3 (rgba32uint)`（32 B Extended）**。
- **精度硬核校验**：
  - `RT0.rgb = sqrt(diffuse)`：暗部 `0.01` 量化步长从线性 `0.00392`（19.6% 误差）压到 **`0.00078`（10× 更细，根除暗走廊色带）**；中间调 `0.50` 步长 `1.1% < 韦伯 JND`。
  - `RT1.rgb = sqrt(specularF0)`：通用电介质 `F0 = 0.04` 映射到 `sqrt(0.04) * 255 = 51.0000`（**精确整数 `51`，0.000000 量化误差**）；水体 `F0 = 0.020` 误差仅 `0.35%`。
  - `RT2.r = pack2x16snorm(oct(mapped_normal))`：最大角误差 **`< 0.0055°`**，彻底防止 `r = 0.04` 环氧镜面法线折面；`RT2.g` 含 `8-bit` flags + `16-bit oct8(geoN)`（`~0.4°`）+ `8-bit frame_tag`。
- **双路径同源打包**：HW MRT Fragment 与微三角 VisBuffer Compute 共享唯一 WGSL 打包器 `deferred_pack_surface(...) -> DeferredPackedSurface`。`GpuNativeMaterialScene` 在发布期静态判定 `Fast (16 B)` vs `Extended (32 B)`（凡无清漆、无自发光、无半透/树叶光学且未开动态表面天气 `surfaceWeather` 者一律走 Fast MRT；开启 W7 动态雨雪时可润湿材质自动切 4-Target Extended MRT，保证积水清漆动态生效）。

### 5.2 方案 2B 大三角硬件 MRT 管线（无 Bindless、4 步严格深度序、`0.00 ms` 全大三角跳过）

1. **无 Bindless 的 `(Program, PhysicalProfile)` 分箱**：
   - HW MRT 分箱键：`(mrtProgramIndex, physicalProfileIndex, cullSide, mrtTier)`。因 HW MRT Fragment 阶段无任何照明/GI/VSM 采样纹理，全部 **`16` Core 采样槽（Desktop 20 槽）** 全给材质数组与 VT（`1` 页表 + `3` 格式图集 = 4 槽，余 **`12` 个常驻 `texture_2d_array` 段**）。
   - **WGSL 一致性规则**：多 Bank `switch` 场景在 Fragment 入口一致控制流算好 `dpdx(uv)` / `dpdy(uv)`，分支内调 **`textureSampleGrad(bank, sampler, uv, layer, dx * bias_scale, dy * bias_scale)`**（保留 P0 零闪烁与 8× 硬件各向异性）；单 Bank Profile 直接特化为 **`textureSampleBias` / `textureSample`** 吃满 2× 硬件 `TEX` 吞吐。
   - **实景分箱上限**：Sponza `4–8`、Bistro `8–16`、Warehouse `10–20`（硬上限 `<= 24`，录进 Fast / Extended 两份静态 `GPURenderBundle`）。
2. **4 步 100% 严格无缝深度序（0 过绘、0 裂隙）**：
   - **Step 1a — 大三角 Depth + InstanceID Prepass**（`depth32f` clear `0.0`, `instance_id_tex r32uint` clear `0xffffffff`, `depthCompare:"greater"`, `depthWrite:true`）：Solid 大三角仅 2 个通用 PSO（`back`/`none`，0 纹理绑定）；Masked 大三角走既有标量 R8 覆盖率；Wind 走同一 `foliage_wind_displace(..., false)` 且强制 `@invariant @builtin(position)`。
   - **Step 1b — 微三角 VisBuffer + InstanceID 光栅**（`depth load`, `visibility rg32uint clear 0xffffffff`, `instance_id load`, `depthCompare:"greater"`, `depthWrite:true`，附件总计 `12 B/sample`）：硬件 Early-Z 拒绝被大三角遮挡的微三角；胜出微三角更新 `depth`、`visibility` 并覆写 `instance_id`。
   - **Step 2a & 2b — 大三角 HW MRT G-Buffer**（`depth load`, `depthCompare:"equal"`, `depthWrite:false`, `depthReadOnly:true`，`@invariant @builtin(position)` 与 Step 1a 完全一致）：硬件 Early-Z `equal` 100% 拒绝被遮挡大三角与被更近微三角覆写的像素（**严格 0 过绘、0 重复着色**），先跑 Fast MRT（16 B）再按需跑 Extended MRT（32 B），免费利用 `dpdx/dpdy` 计算 Specular AA 与隐式切线，且**不需要 `primitive-index`**。
   - **Step 3 — 微三角 VisBuffer Compute 解析**（`NativeExecutionBins` + `NativeSurface` Compute）：仅处理 `visibility != EMPTY` 像素。`finalize_packet` 在 `micro_written_triangles == 0` 时写 `(0, 0, 0)` 进间接参数，使纯大三角场景（如 Sponza / 近景 Bistro）`NativeExecutionBins` 与微三角 Compute **`0.00 ms` 自动跳过、零 CPU 回读**！
3. **关键前置消费解耦（防止波次 2 阶段 GI/VSM/LocalLight 在大三角像素黑屏）**：
   - 波次 2 同步将现役 3 个剩余 `visibilityKey` 消费者切到 `scene_depth + RT2 + instance_id_tex`：
     - `VsmReceiverDemandPass` → 读 `scene_depth + instance_id_tex + hot_instances[id].flags`（提前退役 `vsmExecutionTilesWgsl` 融合）；
     - `LocalLightWorkGenerator` → 读 `scene_depth + RT2` 帧标签；
     - `GiViewReceivers`（`gi_view_receiver.ts`）→ 读 `scene_depth + RT2 (oct8 geoN) + instance_id_tex`（**比原计划提前一波次消灭 GI 的 4× V5 解码！**）；
     - `RenderDebugViewPass`（meshlet/primitive 调试视图）置 `force_visbuffer = 1u` 保持完整诊断可见性。

### 5.3 V5 统一缓冲加载期 AoS 重排与热记录瘦身（零重烘焙）

- 严格落地第 2.2 节的 **`HotFrameInstance (64 B)`**、**`HotRasterCluster (32 B)` + `HotCullCluster (32 B)` + `ColdClusterMeta (16 B)`** 与单一 **`geometry_pool`**。
- **加载期 Off-Thread Worker 重排**：不改动任何 `.ee*` 磁盘资产；在既有 Worker `prepareResidentClusterPage`（[ResidentClusterPage.ts:58-137](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/assets/geometry-product/ResidentClusterPage.ts#L58-L137)）生成 `repackedBytes`（`8 B/v` Position + `16 B/v` Fast / `24 B/v` Full AoS Attribute + `4 B/tri` Index），并将 `GeometryProductBytePool.ts:599` `alignedPayload` 上限从 `256 KiB` 提至 `512 KiB`。VisBuffer 单三角拉取从 **19–23 次分散加载降至 6 次对齐向量加载**；Depth Prepass / VSM 仅触碰 `8 B/v` 位置流（每条 Cache Line 8 顶点）。
- 全库 14 处直接消费者（`ViewGeometryExecution`、`view_geometry_selection/packet`、`native_packet_visibility`、`native_execution_bins`、`native_surface*`、`vsm_*`、`shadow_meshlet_bounds`、`transparent_receiver_bounds`、`local_light_work`、`precipitation`、`render_debug_view`）在波次 2 一次切换完毕，直接删除 `336 B` `EEngineFrameInstanceRecord` 与 `96 B` `ResidentCluster` 旧布局。

### 5.4 零重烘焙 VT 彻底修复与可选 `<= 1K` 常驻提升

1. **无原子 1-in-64-Tile 反馈**：彻底删除 1 KiB LDS `native_vt_mailbox[256]`（[virtual_texture.ts:594](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/shaders/virtual_texture.ts#L594)）与 Pass 1 内全部全局原子操作。改用扁平 `vt_feedback_tiles`（`~127–253 KiB` @ 1080p）：**命中（99.9%）** 时每个 `8×8` Tile 仅 1 个轮转相位像素执行一次非原子写；**缺失（0.1%）** 时任意缺失像素幂等非原子写 `target_page | VT_WANTED`（100% 保证 1×1 斑块单帧流式加载，保持 `streaming-vt-feedback` Oracle）；`VirtualTextureFeedback.end()` 跑一趟 ~0.015 ms Compute 折入既有 bitset，CPU LRU 逻辑零改动。
2. **删除 `272 B` 17-Mip 常量表 → `16 B` 紧凑元数据（17.5× 缩小）**：[NativeMaterialBindings.ts:368-383](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/gpu/NativeMaterialBindings.ts#L368-L383) 将每张 VT 的 `280 B` 替换为 `16 B`（`4 × u32`：`w0/h0`、`base0`、`levels/tail/pot_sq/share_flags`、`tail_page_id`），3 通道 PBR 材质元数据从 `840 B → 48 B`（1 条 Cache Line），POT 方图 O(1) 闭式算 `base(L)`，尾 mip 直接索引 7 项编译期常量 `IMAGE_TAIL_ORIGINS`。
3. **`rgba16uint` 三通道共享页表（0 额外 VRAM）**：因 VT 物理池页数（`~6,472`）远小于 `65,535`，将 `VirtualTextureResidency.table` 从 `rg32uint`（8 B）改为 **`rgba16uint`（8 B）**：`.r/.g/.b` 存同分辨率 `(BaseColor, Normal, ORM)` 三个 `u16` 槽位，`.a` 存 `resident_level | (valid_gen << 4)`。`renderScale == 1.0` 时 **1 次 `textureLoad(table)` 服务全部三通道**；`renderScale < 1.0` 时 Normal+ORM 共享 1 次、BaseColor 仅在 `level_color != level_data` 时读 `.r`。
4. **可选加载期 `<= 1K` 常驻 `texture_2d_array` 提升（零重烘焙）**：利用 `IMAGE_PAGE_GUTTER = 8 px` 正好等于 2 个 BC 块边界的几何性质，在 [TextureResidency.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/gpu/TextureResidency.ts) 增加准入谓词（默认 `maxDim <= 1024`、4×4 对齐、总提升显存硬封顶 **`<= 256 MiB`** 按体积升序贪心录取、且总段数 + 4 VT `<= 16` 防分箱爆炸）。预编码 `bc-page` 零重编直接裁掉 2-block 边框拷贝进 `texture_2d_array`；`image` 超瓦片裁掉 8 px gutter 编码 Mip 0 后 GPU 生成 Mip 链。Sponza 可 100% 脱离 VT，Warehouse 严格守在 `<= 256 MiB` 安全线内（杜绝盲目 2K 提升导致 `1.86 GiB` 爆显存）。

### 5.5 剥离 Pass 1 静态 `temporal_seed` / `temporal_identity`

- 落地第 2.4 节契约：Pass 1（HW MRT 与 Micro VisBuffer）完全不写 `temporal_seed` 与 `temporal_identity`（省 `49.8 MiB/帧` 写流量与 2 个 Storage Texture 槽位）；`NativeTSR` 与下游时序消费改读 `instance_id_tex (4 B/px)` + `curr/prev_instance_rev_table (345 KiB)` + 解析静态重投影 + 稀疏 `dynamic_velocity`（静态场景 `0.00 ms`）。

### 5.6 波次 2 WebGPU Core 绑定审计、风险护栏与立即退役清单

- **Core 绑定验证**：Step 1a Depth+ID（`4 B` 附件、`<= 7` SB）、Step 1b Micro Vis+ID（`12 B` 附件）、Step 2a Fast MRT（`16 B` 附件、`<= 16` 采样）、Step 2b Extended MRT（**`32 B` 附件**、`<= 16` 采样）、Step 3 Micro Vis Compute（`3/4` ST、`<= 16` 采样、LDS `< 256 B`）。**Pass 2B 16 纹理护栏**：将每帧常量的 `solar_transmittance` 预计算为 `vec3f` Uniform，确保 Split MRT（4 纹理）下 Pass 2B 仍严格 **`<= 15–16` 采样纹理**（Desktop 更有 `20` 槽余量）。
- **立即退役（零 A/B Bridge）**：`2 × rgba32uint` `deferred_gbuf` `2d-array`；Desktop 4-Bank `product_bank_0..3` 与 `resident_bank_word` 分支；非对齐 V5 SoA 解码与 4 分支 `resident_triangle`；`96 B ResidentCluster` 与 `336 B EEngineFrameInstanceRecord`；1 KiB `native_vt_mailbox`、全局原子 VT 反馈与 `272 B` VT 常量表；Pass 1 内 `temporal_seed/identity` 写出与 `vsmExecutionTilesWgsl` 融合。

---

## 6. 波次 3 设计：2 缓存实时 GI + 硬件三线性 `r8unorm` 3D SDF + 统一单瓣半分辨率混合反射

波次 3 是中段最大的“Pass 屏障与显存带宽收割机”：借助波次 1/2 已前置产出的 Split Unified MRT 与统一深度金字塔，将实时 GI 从 5 缓存 `24–29` Pass 压成 **2 缓存 3 Scopes**、升级 `r8unorm` 硬件三线性 3D SDF，并将 3 套竞争反射合并为 **2-Pass 单瓣半分辨率混合反射**（净砍 ~25 Pass、净省 `~92.6 MiB` VRAM、`1080p` 单波净省 `5.5–7.0 ms`）。

### 6.1 `GiWorldSdf` 升级硬件三线性 `r8unorm` 3D 纹理与 GPU-Owned 页表

- **现役两处隐蔽大坑**：[gi_world_sdf.ts:57-59](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/shaders/gi/gi_world_sdf.ts#L57-L59) 用 `[64, 256, 96]` `r32uint` 每 4 个体素打包，导致追踪每步 4–8 次 `textureLoad` + 软件 8 角三线性插值、法线梯度 24–48 次 `textureLoad`；且 `EMPTY/OVERFLOW` 哨兵塞在图集 Texel 0，导致空砖 DDA 步进每步仍读 3D 图集。
- **零增量显存升级（`12.00 MiB → 12.00 MiB`，`±0.00 MiB`！）**：
  - 图集格式切换为 **`[256, 256, 96]` `r8unorm` 3D 纹理**（匹配 AMD Brixelizer `R8_UNORM` 1:1，无符号 `[0, 4h]` 255 级精度完胜 `r8snorm`，带宽与滤波率优于 `r16float` 2×）。[RendererCore.ts:3293](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/pipeline/RendererCore.ts#L3293) 已无条件协商 `texture-formats-tier1`，直接启用 `texture_storage_3d<r8unorm, write>`（无 Tier 1 时 Core 兜底为 `256 B` 对齐 staging + `copyBufferToTexture`，追踪侧 100% 保持同款硬件三线性采样）。
  - **GPU-Owned `fineTable / coarseTable`**：消除 CPU 整表 `writeBuffer` 覆写问题——相机滚动或失效时 CPU 仅传紧凑 `patchSlots`，由同 Pass 内的 `gi_world_sdf_table_patch` 置 `UNKNOWN`；`gi_world_sdf_compose` 写完砖后直接更新页表为 `slot / EMPTY / UNKNOWN`，**空砖跳过全部 `textureStore`**，追踪时 DDA 仅查 `48.7 KiB` L1/L2 常驻页表（**空气中 0 次 3D 纹理访问**）。
  - **砖内无缝三线性 + 4-Tap 四面体法线**：因 `inTile ∈ [0..7]` 加 `0.5` 严格落在 `[0.5, 7.5]`，单次 `textureSampleLevel(atlas, linearSampler, uvw, 0.0)` 硬件三线性永不跨砖渗漏；80% 砖内命中点用 4-tap 四面体梯度（0 次页表查）。
  - **粗层半径扩至 `±40.25 m`（0 B 额外显存）**：Fine 维持 `0.10 m`（`±8.05 m`），Coarse 体素从 `0.40 m → 0.50 m`（`PAGE_SPAN = 3.50 m`，覆盖 `80.5 m` 整座 Warehouse/Bistro/Sponza）。
  - **忠实移植边界**：按 `FidelityFX-SDK c6efa6bf` `ffx_brixelizer_trace_ops.h::FfxBrixelizerTraverseRaw` 移植级联交接、Amanatides-Woo 砖 DDA 与砖内球追踪，保留本地 `MeshSdfFormatV1` 合成与 **Anchor A3（`UNKNOWN` 永不坍塌为 `Escape`）**。实测预期 **`gi_world_trace` 提速 `2.5×–3.5×`（`~200 → 60–80 ns/ray`）**。

### 6.2 GI 5 缓存收拢为 2 缓存（`SurfaceCache` + `ScreenProbes`）

1. **退役 `41,472` 槽 `World Brick SH-L1`（`-4.11 MiB`，`-2 Pass`，`-114k atomics/帧`）**：
   - `GiSurfaceCache` 本身就是 6 面定向多 LOD 世界哈希网格（近场 `0.25 m`，比 Brick SH 的 `0.75 m` 锐利 3×）且已有零原子只读 `gi_world_irradiance(worldPos, geoN)`。
   - **闭合唯一覆盖缺口**：在 `GI/screen probe setup` 内按 `1/4` 探针/帧节流预触碰（~2,000 探针/帧，替代原 `gi_wrc_mark_point`），调用 `gi_surface_cache_lookup_or_create` 保持全部可见几何热驻留，供边缘稳定器做 `4×` 尖刺钳制与 C¹ 平滑交接，零去遮挡闪烁。
2. **退役 `GiWorldRadianceCache`（`-1.45 MiB`，`-3 Pass`，退每射线最多 64 次 `textureLoad`）且根除 31 m 黑崖**：
   - `8.5–40.25 m` 由提速 3× 的 `±40.25 m` 硬件 3D SDF + `SurfaceCache` LOD 1–4 覆盖（比 WRC 更快且无 `2 m / 4 m` 穿墙漏光）。
   - `> 34–40 m`（Warehouse 45–65 m 长通道）：① Screen HiZ 距离自适应扩至 `max(16.0, viewDepth * 0.65)`；② Pass 2B2 命中 `dist > 32 m` 的屏幕辐射度经低成本 EMA 顺带注入 `SurfaceCache` LOD 3/4（`2 m / 4 m`）；③ `DeferredResolve` `gi_far_fade` 推迟至 `smoothstep(34.0, 40.0, view_depth)` 并平滑过渡到 `mix(gi_world_irradiance_lod34, env_diffuse * local_sky_envelope, smoothstep(40.0, 56.0, view_depth))`，杜绝室内天空泄露与黑崖。
3. **零 V5 解码 `Probe Setup` + 1-Pass `10.2 KiB` LDS `GI/edge stabilize`（替代 `2.65 ms` 3-Pass 像素降噪）**：
   - `Probe Setup` 彻底移除 `gi_view_receiver.ts` 与全部 V5/Visibility 绑定（`-10` 绑定），仅读 `RT2`（`oct8 geoN` + 帧标签）+ `scene_depth`（`~0.04 ms`），并顺手清零 `counters[0..3]` 消除中途 `clearBuffer` 断 Pass。
   - **`GI/edge stabilize`**（`@workgroup_size(16, 16) = 256` 线程，写 `14×14` 内块 0 接缝，`10,240 B <= 16 KiB` LDS）：
     - ① 读 `UnifiedDepthPyramid`（`mip = log2(div)`）：**>85% 平整格**（`(maxZ - minZ)/maxZ < 0.02`）只读 1 像素 `scene_depth + RT2`；仅深度边缘格跑 2×2 共面众数投票（仍 0 V5 解码）；
     - ② 执行既有 C¹ 3×3 切平面探针汇聚 + `gi_world_irradiance` 锚点；
     - ③ 结合波次 2 静态解析重投影 + 稀疏 `dynamic_velocity` 与 `outSh0/1/Meta[prev]` 做短窗时序累积（保留 `1024×` 缩放防暗部 f16 下溢，Ping-Pong 输出直接充当 Anchor A6，退役 5 张中间像素纹理 `-6.92 / -27.68 MiB`）；
     - ④ 经 `workgroupBarrier()` 在 LDS 内做 3×3 深度/法线双边抛光，权重严格锁定 **`polishW = saturate((6.0 - outHist) / 5.0)`**（忠实遵循 Capsaicin GI-1.0 去遮挡填充原则：已收敛像素 `polishW = 0` 零累积模糊，新去遮挡像素瞬时治愈且零 `16×16` 块状漏光！）。总耗时 **`~0.18–0.28 ms`**（~10× 提速）。
4. **3 Pass Scopes 合批 + 0 每帧 BindGroup + 封顶 48-Pass `lightingResponse` 尖刺**：
   - 合批为 **`Scope 1: GI/World`**、`Scope 2: GI/ScreenProbes`（合并原 14 个独立 Compute Pass）、`Scope 3: GI/CaptureLit`（产出共享 `prev_lit_hdr_half` `3.96 MiB`）。
   - 三大 GI Owner 全面接入 `GpuBindGroupCache` + `WeakMap<GPUTexture, GPUTextureView>`（`12–25/帧 → 0/帧`）。
   - [GiSurfaceCache.ts:581, 709-716](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/render/gi/GiSurfaceCache.ts#L581) 硬封顶 `totalSubSteps = 1`，将 `updateQueue` 扩容至 `U_CELLS_RESPONSE = 8,192`（`+256 KiB`），单帧 1 趟收割 `8,192` 单元、10 帧（0.17 s @ 60 FPS）收敛，彻底消灭 `+18 ms` 48-Pass 尖刺。

### 6.3 统一单瓣半分辨率混合反射（2 Pass Scopes，`-79.60 MiB`）

- **直读 Split Unified MRT（退役 `33.18 MiB reflection_receivers` 与 `sssr_write_receiver`）**：
  - 清漆优先：若 `(RT2.g & FLAG_COAT) != 0u` 且读 `RT3` 得 `coatFactor > 0.02 && coatAlpha < maxAlpha` → 选 **Clearcoat (`lobe = 1`)**；否则读 `RT1.a` + `RT2.r` 若 `baseAlpha < maxAlpha` → 选 **Base (`lobe = 0`)**；否则跳过（0 射线）。Warehouse 环氧地坪（清漆）与镀铬货架（基底）100% 覆盖。
- **Pass Scope 1 — `Refl/Trace`（半分辨率 `8×8` WG）**：
  - **Dispatch 1A (`refl_trace_hiz`)**：2×2 代表像素选优写出紧凑 `16 B work_surface`（原 `24 B`, `-7.91 MiB`）并记入 `active_tiles`（全哑光 Tile 整 Warp 早退）；内联共享 Sobol 蓝噪声（退 `SSSR/noise`）+ Heitz GGX VNDF（MIT）+ **48 步 HiZ** 步进 `UnifiedDepthPyramid.g`；命中点重投影读共享 `prev_lit_hdr_half` 并用 **1-Tap `AerialPerspective` 3D LUT** + Froxel 彻底替换逐命中点大气/高度雾步进；Miss 时 **`r >= 0.15`（85–95%）直接 1-Tap 硬件双线性读 GI `octFiltered`**（彻底退役 `GiRoughSpecular`），仅 **`r < 0.15` 镜面 Miss** 按 `4×2` 子瓦片选举入 **`mirrorMissQueue`（上限 `4,096–8,192` 射线）**。
  - **Dispatch 1B/1C（同 Scope 内间接执行）**：`refl_mirror_sdf_trace`（与 1A 分离以保护 1A 在 Turing 上 50% occupancy，0 镜面 Miss 时 0 WG 跳过）用硬件 `r8unorm` 3D SDF + `SurfaceCache` 填回镜面 Miss 并铺洒到 `4×2` 掩码。
- **Pass Scope 2 — `Refl/Denoise`（融合时空降噪，稀疏 `active_tiles` 间接调度）**：
  - 合并原 `sssr_temporal` 与 `sssr_spatial`（退 `set.temporal -3.96 MiB`）：先在 `10×10` LDS（`2.4 KiB`）对当帧 `raw` 做粗糙度自适应 3×3 双边预滤波 + 萤火虫钳制（**`r < 0.08` 镜面完全旁路保刀锋锐度**，且不喂回历史零多帧糊化）；再按 FFX SSSR 双运动（表面解析重投影/`dynamic_velocity` + 虚拟命中视差）+ 无损 `instance_id_tex + instance_rev_table` 身份验证完成时序累积。
- **合成方案锁定 Option A（Pre-Resolve + Pass 2B 内联 4-Tap 双边合成）**：
  - 删除 `SSSR/finish`、`16.59 MiB SSSR/corrected opaque` 与 Pass 2B 内 `deferred_gi_eval_specular`（`-14 VGPRs`）+ `sssr_write_receiver`（`-12 VGPRs`），仅增 `+12 VGPRs` 4-tap 双边上采样——**Pass 2B 净降 `-14 VGPRs` 反而提速 `0.3–0.5 ms`**，且 100% WebGPU Core + Tier 1，零 `texture-formats-tier2` 强依赖！

### 6.4 波次 3 WebGPU 绑定审计与立即退役清单

- **全内核绑定合规**：所有 9 个 GI/反射 Compute 内核严格落在 `<= 16` 采样纹理、`<= 4` 存储纹理（`gi_edge_stabilize` 3 ST、其余 0–2 ST）、`<= 13` 存储缓冲、`<= 10.24 KiB` LDS、`<= 256` 线程；Pass 2B 在 Split MRT 下仍严格 `<= 15–16` 采样纹理（见 5.6 节 `solar_transmittance` 预计算）。
- **立即退役（零 A/B Bridge）**：`GiWorldRadianceCache.ts` & `gi_world_radiance_cache.ts`；`World Brick SH-L1` 全套缓冲与 Pass；3-Pass 像素降噪与 5 张中间纹理；`gi_view_receiver.ts`；`GiRoughSpecular.ts` & `gi_rough_specular.ts`；`r32uint` SDF 位打包常量；`GiSurfaceCache` 12-substep 循环；`reflection_receivers`（33.18 MiB）、双瓣 `LobeResources[1]`、`sssr_classify/spatial/composite`、`SSSR/corrected opaque`（16.59 MiB）、`SSSR/noise`、反射内 `atmosphere_segment_transport`/`fog_eval_analytic_height` 与 Pass 2B `deferred_gi_eval_specular`。

---

## 7. 波次 4 设计：几何前端 Hybrid SW+HW 微三角软光栅、全引擎每顶点单次变换与 2 级 Subgroup 遍历

波次 4 解决 EEngine 几何前端的三重固定开销（55M 实例三角在 720p 下仍占 `5.11 ms` 的根因）：① `emit_indexed_packet` 与 HW VS 的双倍 V5 顶点解码+变换及 `128 MiB payload` 索引膨胀；② 微三角进入硬件 2×2 Quad 的 75% 辅助通道浪费；③ `maxDepth` 串行波次屏障、12–16 屏障 Hillis-Steele 扫描与单线程 `prefix_packet_bins`。

### 7.1 零溢出集群分流与全引擎每顶点单次变换

- **同一分流谓词（第 2.3 节）**：`select_and_route_clusters` 利用 `HotCullCluster (32 B)`（内联 `refine_group_id` 省掉 128 MiB 顶点池随机访问）完成视锥/法线锥/SSE/HZB 剔除后，按 `SW_CLUSTER_MAX_EXTENT_PX = 32.0` 一分为二：
  - **SW 微三角队列（`sw_clusters[]`, `8 B ViewClusterRef`）**：不透明、非风动、不穿近平面、非 hashed 且 `max_extent_px <= 32.0`。因为簇内所有三角屏幕跨度严格 `<= 32 px`，24.8 定点叉积绝对值严格 `<= 1.34 × 10⁸ << 2³¹ - 1`——**数学证明零 `i32` 溢出、零像素循环发散、零 SW→HW 单三角回流队列**！每簇顶点在 SW 光栅内**只解码变换 1 次**入 `wg_clip[128]` LDS 后就地光栅化。
  - **HW 大三角队列（`hw_clusters[]`, `8 B ViewClusterRef`，按 `(material_bin, cull_mode)` 分箱）**：**彻底删除 `view_geometry_packet.ts` 与 `128 MiB payload` 索引缓冲！** 参照 `bevyengine/bevy`（`c7627bd5` · MIT/Apache-2.0）`visibility_buffer_hardware_raster.wesl`，直接非索引实例化绘制 **`drawIndirect(384, bin_hw_cluster_count)`**（无 `indirect-first-instance` 时 `firstInstance = 0` 并在 VS 加 `bin_meta[bin].first_cluster`）。`local_tri = v_idx / 3u`，越界三角输出 NaN 丢弃，镜像实例交换角点 1/2，**HW 顶点同样全引擎仅解码变换 1 次**！
- **彻底消灭 `28 MiB` 顶点别名拓扑半堆**：启用 `primitive-index` 时 `@builtin(primitive_index)` 在实例化绘制中每实例自动归零（零 varying）；无 `primitive-index` 时因 `v_idx` 非共享，VS 传 `@interpolate(flat, first) local_tri = v_idx / 3u` 同样 **0 顶点别名**！同步迁移 `NativeTransparency` 至 `drawIndirect(384)` 后，彻底删除 `28 MiB` 拓扑半堆与 `geometryProvokingTopology` WASM 阶段（**合计净省 `~139 MiB` VRAM**）。

### 7.2 主视口微三角软光栅双特化（Bit-Exact 等价）与无缝合入

- **无损 32-bit 间接负载**：`vis_payload_32 = ((sw_idx + 1u) << 8u) | (local_tri & 0xffu)`（`0u` 保留为空哨兵，`sw_idx` 24-bit 容 1,677 万簇；`SW Merge` 阶段查 8 B `sw_clusters[(payload >> 8) - 1]` 无损展开回完整 64-bit ABI5 `VisibilityKey(inst, desc, tri)` 与 `instance_id_tex`）。
- **8×8 分块 `16.59 MiB` 共享目标缓冲（`sw_raster_target` @ 1080p，0.67× 仅 `7.45 MiB`）** + `@workgroup_size(128)`（1 WG = 1 SW 簇，`2.2 KiB` LDS，仅 1 次 `workgroupBarrier()`）+ 读 HW Depth Prepass 做**免费 Early-Z 拒挡**：
  - **特化 A（`atomic-vec2u-min-max`，W3C PR `#5610` / Chrome 155 Dev Trial / 157 Stable）**：单趟 Compute 直接执行只写火发原子 **`atomicStoreMax(&sw_vis_depth[tiled_idx], vec2u(vis_payload_32, z_bits))`**（`.x` 低 32 位决胜 Tie-Break，`.y` 高 32 位逆 Z 深度；清零走非原子 `array<vec4u>` 间接 Compute，`sw_count == 0` 跳过）。
  - **特化 B（WebGPU Core 通用兜底 — 2-Pass 32-bit `atomicMax`，零二次 V5 解码！）**：
    - **Pass 1 (`sw_raster_depth_32`)**：仅解码 V5 顶点 1 次入 LDS，测试 `z > hw_z` 后执行 `atomicMax(&sw_depth_32[idx], z_bits)`；仅实际改写过像素的幸存三角（约占输入 5–15%）经 0 屏障 `subgroup` 压实写入紧凑 **`SwSurvivingTri32B`**（精确 `32 B/三角`：`origin_xy`, `q0..2_rel` `pack2x16sint`, `z_at_origin`, `dz_dx`, `dz_dy`, `vis_payload_32`；定界 `16 MiB` = 524,288 条，附溢出间接重跑保险丝确保 0 静默丢面）。
    - **Pass 2 (`sw_raster_vis_32`, indirect)**：**0 V5 解码、0 矩阵乘、0 实例/集群读取**，用逐位相同的递推重扫幸存三角，凡 `bitcast<u32>(z) == sw_depth_32[idx]` 执行 `atomicMax(&sw_vis_32[idx], vis_payload_32)`——与特化 A 达成 **100% 逐像素 Bit-Exact 等价（含共面等深平局）**！
- **SW → HW 合入与严格接缝无裂**：
  - `Render Pass 2 (SW Merge)` 画 1 个全屏三角（`depthCompare:"greater"`, `depthWrite:true`，有 `fragment_depth` 时声明 `@builtin(frag_depth, greater)`），绑定 `[visibilityKey (rg32uint), instance_id_tex (r32uint)]`（`12 B` 附件）；`sw_z == 0` 的 70–90% 像素立即 `discard`（`~0.15 ms` @ 1080p / `~0.08 ms` @ 0.67×）。
  - **Recovery Pass 防陈旧键**：Recovery 趟 `HW Depth Prepass` 绑定 `[visibilityKey (load), instance_id_tex (load)]`（`12 B`），胜出的更近 HW 三角把陈旧 Pass-1 SW `visibilityKey` 覆写为 `EMPTY` 并更新 `instance_id`；随后的 Recovery SW Merge 再覆盖更近的 SW 微三角。
  - **无缝契约**：SW 与 HW 严格使用同一两步变换 `view.world_to_clip * (object_to_world * vec4f(pos, 1.0))` 与 24.8 Top-Left 规则，消除 SW/HW 相邻集群接缝裂纹。

### 7.3 2 级有界本地 LDS BVH8 遍历与任意宽度 `subgroups` 扫描

- **2 级有界本地 LDS BVH8 遍历（无死锁退 `maxDepth` 串行循环）**：
  - WebGPU 无跨工作组前向进展保证，禁用持久化自旋队列。利用 EEngine BVH8 8 叉扇出，**Level 1 (`traverse_level1_bvh`, `@workgroup_size(64)`)** 在 `4,096 B` 本地环形队列 `wg_queue[256]` 内执行**严格有界 `<= 4` 步本地 BFS**（1→8→64 满载 SIMD，叶组即时 0 屏障 Subgroup 压实进 `group_tasks[]`，超容或超过 4 层的节点单向溢出到 `overflow_nodes[]`）。
  - **Level 2 (`traverse_level2_bvh`, indirect)** 覆盖深度 `4..7`（支持 `8⁸ = 1,670 万` 组 = `2,700 亿` 三角！），而 99% 场景（Warehouse/Bistro/Sponza 深度 `<= 4`）`overflow_nodes == 0` 直接 `(0,0,0)` `0.00 ms` 跳过！
- **任意宽度 `subgroups` 零屏障原语（适配 `subgroupMinSize..subgroupMaxSize ∈ [4..128]`）**：
  - 全部调用置于一致工作组控制流（`requires subgroup_id; requires subgroup_uniformity;`），绝不硬编码 32/64 宽：无序压实用 `subgroupBallot` + `subgroupExclusiveAdd` + `subgroupElect` 单次全局原子（0 屏障 0 LDS，替换 `view_geometry_cull/selection` 与 `vsm_geometry` 全部 12–16 屏障 Hillis-Steele 扫描）；有序前缀（`prefix_and_finalize_queues`）用 1 WG `@workgroup_size(64)` 两步 Subgroup 前缀替换单线程 `prefix_packet_bins`；无 `subgroups` 设备自动兜底为 2-barrier 工作组单原子 + Blelloch 前缀。
- **VSM 免费复用**：因 `HotFrameInstance (64 B)` 100% 视口无关，Sun VSM、Local VSM 与 Precipitation 直接共享同一 `1.41 MiB` 热表与 2 级 Subgroup 遍历。

### 7.4 波次 4 WebGPU 2026 能力矩阵与立即退役清单

- **能力特化与 Core 兜底**：`atomic-vec2u-min-max`（Spec A ↔ Spec B 32-bit 2-Pass）、`subgroups + subgroup_id + subgroup_uniformity`（0 屏障 ↔ 2 屏障）、`primitive-index`（`@builtin(primitive_index)` ↔ `@interpolate(flat, first) v_idx/3`）、`indirect-first-instance`（`firstInstance` ↔ `bin_meta` 偏移）、`immediate_address_space`（`setImmediates` ↔ `256 B` 路由 Uniform）、`fragment_depth`（`@builtin(frag_depth, greater)` ↔ `@builtin(frag_depth)`）。全部阶段存储缓冲 `<= 10`（依托波次 2 单一 `geometry_pool` 省下 3 槽）。
- **立即退役（零 A/B Bridge）**：`engine/src/shaders/view_geometry_packet.ts` 全部 5 个核；`128 MiB` `ViewGeometryExecution.payload`；`emit_visible_seeds` 独立 Dispatch；`maxDepth` 串行波次核（`begin_packet_selection`/`select_nodes`/`advance_wave`/`finish_traversal`）；全库 12–16 屏障 Hillis-Steele 扫描与单线程 `prefix_packet_bins` / `vsm_geometry` `prefix_bins`；`28 MiB` 顶点别名拓扑半堆与 `geometryProvokingTopology` WASM。

---

## 8. 波次 5 设计：解析反弹面光折叠、Bevy `bevy_solari` ReSTIR DI `O(1)` 护栏与 Post-TSR Separate Translucency

波次 5 攻克最后的直接面光 `O(N)` LTC 瓶颈（`5.71–7.53 ms`）与默认 3-Pass `132.7 MB` Layered OIT 透明瓶颈（`1.40 ms` + 背景拉丝），将整帧 GPU 推入 `14.85–20.25 ms`（1080p） / `9.08–12.51 ms`（0.67×） / `5.62–7.76 ms`（720p）的终极 AAA 区间。

### 8.1 宏观反弹面光引擎通用解析折叠（`~0.05 ms`，Warehouse 净省 `~1.90 ms`）

- **引擎通用物理分类（零场景硬编码）**：在 [RectAreaLight.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/light/RectAreaLight.ts) 新增非破坏属性 `areaRole: "auto" | "direct" | "ambientFill" = "auto"`。`GPULightCollection.build()`（[LightDatabase.ts](file:///d:/code/EEngine%20-%20%E5%89%AF%E6%9C%AC/engine/src/gpu/LightDatabase.ts)）在 `areaRole === "ambientFill"` 或 `areaRole === "auto"` 且同时满足三项物理判据时，自动归入 `ambientFillLights`（上限 `MAX_AMBIENT_FILL_LIGHTS = 4`，超限回流直接光队列零静默丢灯）：① `!casts_shadow`；② 无有限衰减半径（`distance == 0` 全局支撑）；③ 宏观建筑尺幅（`min(w_m, h_m) >= 16.0` 且 `area_m2 >= 400.0`）。Warehouse 两盏 `74m×60m` 反弹面光自动归入，而 `2.4m×7.8m` 高棚灯条与摄影棚柔光箱严格留在 `"direct"`；**直接使 `local_data.global_count` 从 `2 → 0`，重新激活 Pass 2A 3D 集群早退**；同时 `GiLightGrid` 仍读完整场景光源，二次弹跳零双算、`?gi=0` 同样有效。
- **Pass 2B `272 B` 统一解析求值（0 额外纹理、保留环氧地坪屋顶漫反与镜面光泽！）**：
  - 传入 `@group(1) @binding(32)` `AmbientFillUniform (272 B)`（L1 常量广播）：
    1. **可分离平面覆盖率 + SH-L1 漫反射（0 `acos`、2 次 `inverseSqrt`，相对精确 Stokes 积分误差仅 `1.6%`）**：分别算 `u / v` 方向半角投影 `s_u, s_v` 得 `cov = saturate(s_u * s_v)`，乘半空间钳制质心方向余弦与 `diffuse_ao`（自动吃 Contact AO）。
    2. **射线-平面 GGX 展宽镜面与清漆掠射光泽**：沿基底/清漆反射射线 `R` 与发射面求交 `(hu, hv)`，以 `blur = max(r² * t * 1.25, 0.25)` 做软边盒覆盖并与 `cov` 按 `1 - r²` 混合，直接并入 Pass 2B 既有 `dfg * base_specular_ao` / `coat_fresnel * coat_specular_ao`——**完整保留白色屋顶在环氧地坪上的奶油状掠射光泽，绝不退化为纯漫反射 SH！** 耗时仅 **`~0.04–0.06 ms`** @ 1080p。

### 8.2 Whole-Light 离散 Analytic-LTC ReSTIR DI（忠实移植 `bevy_solari` MIT/Apache WGSL）

- **为何选 Whole-Light 离散蓄水池而非 Point-on-Area-Light 蓄水池**：WebGPU 2026 无硬件光追；若按面光表面随机点采样，单盏 `2.4m×7.8m` 大灯都会产生严重颗粒噪点并迫使上重型专有降噪器。Whole-Light 离散域中，每个样本是一盏完整光源 `light_tuple = (kind << 24) | slot`（统一覆盖 `Point / Spot / RectArea`），**单灯零灯内方差、复用雅可比恒等 `|J| ≡ 1.0`（零边界萤火虫）、GRIS Pairwise MIS 严格无偏、0 额外降噪 Pass**！
- **`16 B/px` 自包含 `rgba32uint` 2D 蓄水池（消除 `prev_gbuf` `-66 MiB` 与邻居 G-Buffer 读取）**：
  - Word 0：`light_tuple (u32)`；Word 1：完整 IEEE `f32 W`（零舍入偏差）；Word 2：`pack2x16float(p_hat * pre_exposure, min(linear_depth, 65000.0))`（预曝光避免暗部 f16 下溢，仅用于 MIS 严格无偏）；Word 3：`M[0..4] | vis_ok[5] | id_tag10[6..15] | oct8_normal[16..31]`。
  - **跨波次融合优化**：结合波次 2 的 `instance_id_tex (4 B/px)` + 静态解析重投影，时序复用零 `prev_gbuf`、零 `prev_depth`、零 `16 B previous_identity` 读取，空间复用每邻居仅读 **1 次 `16 B` 纹素**！
- **双特化共享同一套目标 PDF、LTC 与护栏**：
  - **Mode A — 零蓄水池 1-Pass 精确集群 RIS（`!localShadows && admittedDirectLights <= 16`，如 Warehouse 默认 `rt-daylight` 12 盏无阴影高棚灯）**：遍历 `K <= 16` 盏灯用 ~15-ALU 无 `acos` 正则化立体角代理 $\hat{p}_x(i)$ 精确算出归一化常数 $Z = \sum \hat{p}_x(j)$，以时空蓝噪声/IGN 分层逆 CDF 选 1 灯算 1× 精确 LTC + Top-2 镜面护栏——**`0 B` 蓄水池显存、1 Pass、`~1.5–1.9 ms` @ 1080p / `~0.70–0.90 ms` @ 0.67×**。
  - **Mode B — 完整 2-Pass 时空 ReSTIR DI（`localShadows || admittedDirectLights > 16`）**：
    - `Pass 2A-1 (Initial + Temporal)`：`K <= 16` 精确扫描 / `K > 16` 16 候选 RIS + 校验 `publication_topology_rev`（增删灯安全重置）+ 三重拒绝（`id_tag10` + 深度 + `dot(N) >= 0.90`）+ `M <= 20` 截断 + GRIS Pairwise MIS。
    - `Pass 2A-2 (Spatial + 1× 精确 LTC/VSM + Top-2)`：3–4 个半径 `16 px` Vogel-disk 邻居 GRIS Pairwise MIS（`M <= 30`）+ 最终样本 1× 精确 Heitz LTC 与 1× Local VSM + **可见性反馈**（阴影遮挡时清零 `R_out.W` 并将 `M <= 1` 阻断错样本传播）。`O(1)` 扩展至 `16,380` 盏灯，**`2.20–2.70 ms` @ 1080p / `1.00–1.25 ms` @ 0.67×**。
- **不可妥协的视觉护栏：C¹ `[0.25, 0.35]` 确定性 Top-2 镜面/清漆 LTC 分流**：
  - `glossy_w = 1.0 - smoothstep(0.25, 0.35, r)`（对 `base.roughness` 与 `coatRoughness` 分别计算）：漫反射与粗糙镜面（`r >= 0.35`）100% 走 ReSTIR DI；低粗糙度镜面与环氧清漆（`r < 0.25`）100% 走**确定性 Top-2 反射对齐精选**（沿反射射线 `R_ref` 用 Karis 2013 MRP 求灯面最近点打分选出 `(best0, best1)`，仅调镜面/清漆 `ltc_eval_spec_rect`），区间 `[0.25, 0.35]` 满足严格能量守恒 `glossy_w + (1 - glossy_w) = 1.0`。Warehouse 环氧地坪从每像素 28–36 次 LTC 降为 **3 次（10× 削减）且零灯条沸腾**；哑光像素从 12–24 次降为 **1 次**！
- **Turing VGPR 分合门禁**：默认保持 Pass 2A 与 Pass 2B 解耦（Pass 2B `~64–84` VGPR、Pass 2A `~56–88` VGPR，硬合会撞 `96–128` 溢出悬崖且无本地光场景可 `0.00 ms` 跳过 Pass 2A）；仅在实机证明将无阴影 Mode A 并入 Pass 2B 净快 `>= 0.25 ms` @ 1080p 且不超 Core 16 纹理/8 存储缓冲时才允许特化合并，绝不合并 `localShadows` 或 Mode B。

### 8.3 Post-TSR 单趟 Separate Translucency + 按需 Layered OIT

- **混合路由分类**：`StandardMaterial` 新增 `transparency_order: "separate" | "oit" = "separate"`（默认 `"separate"` 覆盖单层玻璃/天窗/包装/IBC 桶；多层叠色玻璃与 OIT 画质 Oracle 显式标 `"oit"`）。当 `oitInstanceCount === 0`（Warehouse/Bistro/Sponza 99% 场景）：**`0 B` OIT 瞬态显存（直省 `132.7 MB` @ 1080p）**、0 `clearLayers/insert/temporal` Pass、`NativeTSR` 移除 `transparent_receiver`（**根除玻璃后方运动矢量劫持拉丝**）。
- **单趟空心壳自排序**：`DrawSide.Double`（如 Warehouse IBC 塑料桶）在同一 RenderPass 内先画 `cullMode:"front"`（内壁）再画 `cullMode:"back"`（外壁），零额外 Pass 与缓冲实现凸壳精确由后向前渲染。
- **Post-TSR 位置、无抖动投影与无噪确定性着色**：
  - 紧接 `NativeTSR` 之后、位于 `Precipitation / DoF / MotionBlur / Radiometry / Bloom / SurfacePresentPass` 之前（玻璃完整享有辉光、景深、自动曝光与色调映射）。
  - 使用**无抖动 `projectionMatrix * viewMatrix`** 像素级锁死 `reconstructedRadiance`；**严禁**对 Post-TSR 透明跑随机 1-sample ReSTIR（会闪烁），改用确定性无噪着色：`AmbientFill (272 B)` + 确定性 Top-2 精确 LTC（保留玻璃高棚灯反射）+ 其余灯快速无角点多极漫反射 + Sun/VSM + IBL + 1-Tap 3D Aerial LUT。
- **`renderScale` 分级深度测试与零拷贝合成（100% WebGPU Core）**：
  - **`renderScale == 1.0`**：直接硬件混合进 `reconstructedRadiance`（`one / one-minus-src-alpha`），绑定 `scene_depth`（`depthReadOnly: true`）——**1 Pass、`0 B` 离屏纹理、100% 硬件 Early-Z**！
  - **`renderScale < 1.0`（如 `0.67×`）**：Sub-pass 1 在内部分辨率渲染进 `separate_translucency (rgba16float, 7.1 MiB @ 0.67×)` 并绑定 `scene_depth (depthReadOnly: true)`（100% Early-Z + 省 2.25× 片元着色，`.rgb` 累预乘辐射度、`.a` 累精确透射率 `T = ∏(1-α)`）；Sub-pass 2 全屏三角硬件混合（`one / src-alpha`）抖动补偿叠加回 `reconstructedRadiance`，`T >= 0.999` 立即 `discard`（跳过 90%+ 不透明像素 ROP，**`~0.06 ms`、0 HDR 拷贝、0 Tier 2 依赖**）。

### 8.4 波次 5 WebGPU Core 绑定审计与立即退役清单

- **Core 绑定验证**：Pass 2A-1（`4–5` U、`3` SB、`7` 采样、`1` ST）、Pass 2A-2（`4–5` U、`3` SB、`10` 采样、`2` ST）、Pass 2A-ModeA（`4` U、`3` SB、`8` 采样、`1` ST）、Pass 2B（`4` U、`1` SB、`15–16` 采样、`2` ST）、Post-TSR `SeparateTranslucency`（`<= 6` U、`<= 6` SB、`<= 16` 采样、`0` ST）——全线 100% 满足 WebGPU Core。
- **立即退役（零 A/B Bridge）**：`opaqueDeferredLocalLightWgsl` 内无条件 `O(N)` 逐像素 LTC 循环（仅 `N <= 2` 极简夹具保留直算）；宏观反弹面光从 `activeLocalLightIds` 与 `global_list` 移除；常规 `BLEND` 材质默认 3-Pass `132.7 MB` Layered OIT 与 `NativeTSR` `transparent_receiver` 劫持路径（Layered OIT 严格仅在 `oitInstanceCount > 0` 时按需激活）。

---

## 9. 全 5 波次上游 MIT / Apache-2.0 忠实移植矩阵与防手撸硬纪律

### 9.1 强制移植纪律（贯穿全 5 波次）

1. **禁止凭印象“手撸简化版”核心算法**：凡属成熟 AAA 领域且存在 MIT / Apache-2.0 许可兼容真源码的算法，**每波次开工前必须先锁定上游固定 Git Commit、源文件名与函数清单**，逐函数忠实移植为原生 WGSL，并同步登记至 [来源账本](../../porting/README.md) 与随包 `LICENSE` / `source.json`。
2. **只做 WebGPU 硬件与管线适配，禁止擅自阉割物理方程**：移植时可按 WebGPU 能力做 Pass 合并、格式切换与缓冲布局瘦身，但核心积分/滤波/采样/光栅方程必须可逐项回溯至上游真源码并通过数值自对照校验。
3. **严格遵守许可合规红线**：闭源或专有 SDK 许可（如 UE5 源码、NVIDIA RTXDI / NRD 专有许可、All-Rights-Reserved 仓库如 Kooch `976eab60`）**严禁复制或直译其代码**；仅在无 MIT/Apache 等价开源核时参考其公开 SIGGRAPH/GDC 论文方程，优先采用许可兼容的原生 WGSL/HLSL AAA 开源核。

### 9.2 全 5 波次算法来源与移植边界总表

| 波次 | 模块 / 核心算法 | 实现性质 | 固定上游来源（已核验许可） | 忠实移植目标函数 / 核边界 |
| :--- | :--- | :--- | :--- | :--- |
| **波次 1** | FrameGraph 拆 `NativeSurface`、退 `OpaqueDirectional`、太阳阴影门控、VT 稳态驱逐修复 | 纯结构重排 / 删冗余 | VT 驱逐对照已登记的 Intel `SamplerFeedbackStreaming`（`714e144d` · `MIT`） | 仅做帧序与池滞后修复，不引入新着色方程 |
| **波次 1** | **2-Pass 统一 SPD 深度金字塔** | **忠实移植** | AMD `FidelityFX-SDK`（`c6efa6bf` · `MIT`，已拉至 `.local/upstream/FidelityFX-SDK`） | `ffx_spd.h` / `ffx_spd_downsample.h` 4-Mip/Dispatch 共享内存归约核；按 WebGPU 无全局相干原子拆标准 2-Pass 同步输出 `.r=min` / `.g=max` |
| **波次 1** | **1-Pass 半分辨率 Horizon Contact AO** | **沿用已移植核瘦身** | Intel `XeGTAO`（`a5b1686c` · `MIT`，原版在 `.local/xegtao-v3-sources/XeGTAO.hlsli`） | 复用 `XeGTAO_MainPass` 水平角积分与 `XeGTAO_Denoise` 边权双边滤波核；切换输入为 `deferred_gbuf` 真实贴图法线 + 统一 SPD 深度并折叠进单 Pass LDS |
| **波次 1** | **2–3 Pass Native TSR** | **组合忠实移植** | Google `filament`（`41f996de` · `Apache-2.0`，`.local/upstream/filament`）+ AMD `FidelityFX-SDK`（`c6efa6bf` · `MIT`，`.local/upstream/FidelityFX-SDK`）+ `WickedEngine`（`0c97cfcd` · `MIT`） | 复用 Filament `taa.mat`（Catmull-Rom + Karis + YCoCg 精确盒裁剪 + Lottes 抗闪烁）+ FFX `ffx_fsr3upscaler_{accumulate,prepare_inputs,reproject}.h` 分数缩放 Lanczos2 / 速度膨胀 / 活性核 + WickedEngine `10×10` LDS 预取 + 本地精确几何 Identity；复用 `SurfacePresentPass` 融合 RCAS |
| **波次 2** | **方案 2B 混合硬件 MRT + VisBuffer + VT 修复** | 结构切换 + 成熟参考 | `Timberdoodle`（`aa7f3548` · `Apache-2.0`）、`ConfettiFX/The-Forge`（`Apache-2.0`）、`WickedEngine`（`MIT`）、`core-code/LibVT`（`464397d9` · `MIT`） | 硬件 Early-Z + 16 B/32 B Split MRT 路由、VisBuffer 微三角解析、1-in-64-Tile 无原子 VT 反馈与 `rgba16uint` 三通道共享页表 |
| **波次 3** | **硬件 `r8unorm` 3D SDF + 2 缓存实时 GI** | **忠实移植** | AMD `FidelityFX-SDK` Brixelizer（`c6efa6bf` · `MIT`，`.local/gi-v3-research/brixelizer`）+ AMD GPUOpen `Capsaicin` GI-1.0（`914b9159` · `MIT`，`.local/upstream/Capsaicin`） | `ffx_brixelizer_trace_ops.h::FfxBrixelizerTraverseRaw` 硬件 3D SDF 砖格 DDA/球追踪 + `gi1/{hash_grid_cache,screen_probes,gi_denoiser}.hlsl` 2 缓存预热与去遮挡双边抛光权重（保留本地 `MeshSdfFormatV1` 合成与 Anchor A3） |
| **波次 3** | **统一单瓣半分辨率混合反射** | **沿用已移植核瘦身** | AMD `FidelityFX-SDK` SSSR & Denoiser（`c6efa6bf` · `MIT`，`.local/sssr-v4-sources`）+ `sebh/UnrealEngineSkyAtmosphere`（`183ead5b` · `MIT`） | 沿用 `ffx_sssr_intersect.h::{SampleGGXVNDF, HierarchicalRaymarch, ValidateHit}` 与 `ffx_denoiser_reflections_reproject.h` 时空裁剪核 + 既有 `atmosphere_aerial_lookup_offset` 1-Tap 替代射线大气步进；单瓣直读 Split MRT 并在 Pass 2B 内联 4-Tap 合成 |
| **波次 4** | **Hybrid SW+HW 微三角软光栅 + 2 级遍历 + Subgroup 扫描** | **忠实移植（原生 WGSL/WESL）** | `bevyengine/bevy` `crates/bevy_pbr/src/meshlet/`（`c7627bd5` · `MIT OR Apache-2.0`，`.local/upstream/bevy`）+ `zeux/meshoptimizer`（`73583c33` · `MIT`）+ `WickedEngine`（`0c97cfcd` · `MIT`）+ 本地 VSM SW 光栅 `94f2f154` | 忠实移植 `cull_bvh.wesl`、`cull_clusters.wesl`、`visibility_buffer_software_raster.wesl`、`visibility_buffer_hardware_raster.wesl`（非索引 `drawIndirect(384)`）、`remap_1d_to_2d_dispatch.wesl`；适配 W3C `atomic-vec2u-min-max` 单趟 64b + Core 2-Pass 32b `SwSurvivingTri32B` 与任意宽 Subgroup 压实 |
| **波次 5** | **直接面光 ReSTIR DI + Separate Translucency** | **忠实移植（原生 WGSL/WESL）** | `bevyengine/bevy` `crates/bevy_solari/`（`c7627bd5` · `MIT OR Apache-2.0`，`.local/upstream/bevy`）+ AMD `Capsaicin`（`914b9159` · `MIT`，`.local/upstream/Capsaicin`）+ 本地 Heitz & Hill LTC GGX（`MIT`）+ `DiligentSamples` `41fdf49f`（`Apache-2.0`，按需 OIT） | 忠实移植 `bevy_solari` `realtime/restir.wesl`、`presample_light_tiles.wesl`、`scene/sampling.wesl` 的蓄水池/GRIS Pairwise MIS/可见性反馈/PCG 核，并核对 Capsaicin `lights/reservoir.hlsl` 与 `light_sampler_grid_stream.hlsl` 数值保护（绝不复制专有 NVIDIA RTXDI/NRD）；精确面光沿用本地 LTC GGX + `r < 0.30` 镜面 Top-2 护栏 |
