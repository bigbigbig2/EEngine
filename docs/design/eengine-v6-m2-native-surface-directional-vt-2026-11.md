---
id: eengine-v6-m2-native-surface-directional-vt-2026-11
state: current
verifies:
  files:
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_surface_frontend.ts
    - engine/src/shaders/native_surface_lighting.ts
    - engine/src/shaders/resident_surface_reader.ts
    - engine/src/shaders/native_resolved_position.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/NativePublicationAbi.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/src/shaders/image_texture_sampling.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

# EEngine V6 性能重构：模块 M2（NativeSurface 着色减压、紧凑方向光/VSM 快路径与 VT 采样优化）技术设计

> 下文保留设计时的候选与成本推算，不等同于交接版实现。关键取舍：方向光用实例旗标而非新增 publication 绑定（保持 8 个 Storage Buffer）；VSM 页内条件是 `border >= 4`；仅 dense 无背景路径内联 HDR 初始化，compact/空路由保留清理；SSSR 仅跳过无有效 lobe 的 `response` + `baseline.xy` 写入，不删 guide；NPOT 内部路径保留四次 `textureLoad` 和 f32 插值，只去掉内部寻址，整数/末级 LOD 省另一层。范围、测量和剩余问题以 [M2 执行记录](../implementation/eengine-v6-m2-native-surface-directional-vt-execution-2026-11.md) 与当前源码为准。

## 1. 背景、实测热点证据与模块边界

### 1.1 在 V6 路线中的位置与硬件时间戳证据

经过模块 M1（`b50f1e86`：单 Pass `NativeTaaRuntime`、`rg32uint` `TemporalSeed`、终端后处理融合与晴空 IBL 分帧）与模块 M3（`7b84281f`：Virtual Geometry GPU 簇法线锥、LDS 微三角剔除、紧切面定容与多域执行收敛）闭合后，在 `1920×1080`、`DPR 1`、`Render Scale 1.0` 原生路径（NVIDIA GeForce GTX 1650 Ti 4GiB）下：
- **Bistro** 整帧 GPU Production Union P50 为 **`18.481 ms`**，其中 **`NativeSurface`（Scope `193`：`7.406 ms`）+ `OpaqueDirectionalLightPass`（Scope `299`：`2.097 ms`）+ `NativeExecutionBins`（Scope `186`：`0.393 ms`）合计高达 `9.896 ms`（占整帧 `53.5%`，绝对第一大瓶颈）**；
- **Dungeon** 整帧 GPU Production Union P50 为 **`14.746 ms`**，其中上述三项合计 **`4.521 ms`（占整帧 `30.7%`，仅次于大面积光滑地板触发的 SSSR）**。

对 `7b84281f` 真实生产源码的逐行审计定位出五大核心架构与执行税源：

1. **`OpaqueDirectionalLightPass`（Scope `299`）全屏重复三角形装配、双重 `textureStore`、`rgba32float` 带宽膨胀与无差别 9-Gather VSM 采样**：
   - `opaque_directional_light.ts` 第 49 行对全部 `2,073,600` 像素先无条件执行一次 `textureStore(output, ..., vec4f(0,0,0,1))`（写出 `31.64 MiB`），随后第 81 行对所有不透明像素再次执行 `textureStore(output, ..., vec4f(irradiance, shadow))`（单 Pass 写出高达 **`63.28 MiB`** 的 `rgba32float` 流量），且产物本身占用 **`31.64 MiB`** 瞬态显存；
   - 每个线程完全不使用 `8×8` Workgroup 协作缓存，独立重读 `frame_instances`（`336B`）、`source_heap`（`80B`）与 `product_bank_0..3`，并无条件执行 `3 × object_to_clip` 矩阵乘法、`winner_build_coefficients`（3 次叉乘）与 `winner_interpolate`——而下游 `primary_surface_position` 在 `99.999%` 非退化射线平面求交时根本不消费 `coefficients` 或重心权重；同时对根本不消费方向光的 `Unlit` 材质像素也照常跑完整几何恢复与 VSM 滤波；
   - `vsm_sample_castano_thirteen` 在 `VSM_BORDER = 4` 已数学保证全部 `[I-3 .. I+2]` 采样点 100% 落在当前物理页含边框区间 `[-4, size+3]` 内的前提下，仍在 9 次循环体内保留 65 行跨页回退查询树（导致编译指令膨胀与 VGPR 飙升），且对场景中占比 **85%~95%** 的纯本影（`shadow == 0`）与纯受光（`shadow == 1`）区域以及中远景级联（`level >= 2`）一律盲跑满 9 次 `textureGather`（36 次深度比较）。
2. **`NativeSurface`（Scope `193`）无条件切线解码/正交化、重复全局结构加载与 `tile_broadcast` 漏缓存 `ResidentCluster`**：
   - `native_surface.ts:666` 硬编码 `centerGeometryKinds = new Set([5, 6])`：即便材质完全没有法线贴图（`normalTS === undefined && coatNormalTS === undefined`）且未声明切线输入，仍强制所有受光材质从驻留页解码 3 个八面体切线与符号流、重读 `frame_instances`、执行 3 次矩阵变换、Gram-Schmidt 正交化与 `mat3x3f` 构造；同理对无清漆层（`coatWeight === undefined`）材质仍保留运行时 `coatFactor > 0` 环境与直接光分支；
   - 在 `tile_broadcast == true`（`8×8` Tile 同图元快速路径）时，`lane 0` 虽广播了 `wg_cache_setup`，但未广播 `80B` 的 `ResidentCluster`，随后第 1065 行 `_ = surface_source_load(work)` 迫使 `lane 1..63` 依然各自去全局 `source_heap` 读取 20 个 `u32`；且 `frame_instances[work.instance_slot]`（`336B`）在单像素生命周期内被按值重复加载多达 3~4 次。
3. **Virtual Texture（`VT`）双 Mip 全量查表/双倍反馈原子争用与离散常数加载导致 Bistro VGPR 压顶（`7.41 ms` 核心根因）**：
   - `NativePublicationAbi` 每次 `native_material_constant(base, slot)` 均重读 `native_publication[2u]` 目录头；每个 VT Mip 元数据占 `7` 个离散 `f32` 字（含可由 `(width + 127) >> 7` 直接算出的冗余 `gridWidth` 与拆成双字的 `base`）；
   - `native_vt_sample_coord` 对所有法线贴图（BC5 `normal-xy`）、金属粗糙度/AO 贴图（`ORM`）及中远景 Mip 一律无条件执行 **双层虚拟页表查找 + 双倍 `native_vt_record`（每层 2 次 LDS `atomicExchange` = 单采样 4 次、3 贴图材质每像素 12 次 LDS 原子交换）+ 双次物理图集 `textureSampleGrad`**，6 套内联跨层回退循环直接打爆 Turing SM 寄存器文件并限制延迟隐藏能力。
4. **粗糙像素向 `reflection_receivers` 重复写零、独立 `Scope 192` 全屏 HDR 清零 Pass 与非 4×4 贴图软件 64-Load 慢路径**：
   - `NativeSurface.encode` 先 `clearBuffer` 清零 `47.5 ~ 63.3 MiB` 的 `reflection_receivers`，紧接着 `sssr_write_receiver` 对 Bistro 中 **98%+** 不触发反射的粗糙像素仍重复写出 `response = 0` 与 `baseline.rgb = 0`（多写 `12B ~ 20B/像素` 全局随机流量）；
   - 无天空背景输入时每帧单独开启 `Scope 192` RenderPass 全屏清零 `16.59 MiB` HDR 贴图，尽管 `NativeExecutionBins::classify` 已经遍历全屏所有未分配像素；
   - `image_texture_sampling.ts` 对逻辑尺寸小于物理 Bank 尺寸的贴图无条件退化为最多 `8 × 2 × 4 = 64` 次软件 `textureLoad`；`OpaqueDirectionalLight` 每帧在 CPU 侧重复分配 `ArrayBuffer`、`Set` 与过滤数组。

### 1.2 目标与非目标（硬隔离约束）

- **目标**：在不增加任何 `NativeSurface` Sampled Texture 绑定槽位（严格守住 WebGPU Core `maxSampledTexturesPerShaderStage = 16`）、不破坏离线资产包、不引入逐像素二次实例间接寻址的前提下，大幅削减 `OpaqueDirectionalLightPass` 与 `NativeSurface` 的 GPU 算力、全局访存、寄存器压力与瞬态显存。
- **质量契约分级**：
  - **`Q0`（零可观察画质/数值契约损失）**：`OpaqueDirectionalLightPass` 单次写出 + `Unlit` 早退 + 局部空间边叉乘平面 + `8×8` Tile 统一图元平面广播、VSM `border >= 3` 页内无分支提权、`NativeSurface` 编译期切线/清漆 DCE、`wg_cache_cluster` 广播与单次实例加载、消除 `Scope 192` HDR 清零 Pass、粗糙像素跳过 `reflection_receivers` 零值重写、VT `4-word` 紧凑元数据与稳态 `Wanted+Used` 单次原子去重。
  - **`Q1`（受控、有数学上界的视觉无感近似）**：`opaque-directional` 由 `rgba32float`（`16 B/px`）收敛为与主 `hdr` 同精度的 `rgba16float`（`8 B/px`，立省 `15.82 MiB` 显存与 `47.5 MiB` 流量）；VSM `stable-pcf` 近景 5-Tap X 型极值早退（本影/全亮省 `44.4%` Gather，半影零额外开销保留完整 9-Tap Castano）+ 远景级联（`level >= 2`）切换同源 Castano 4-Tap 分离双线性核（省 `55.6%` Gather）；生产材质中非颜色数据贴图（BC5 法线 / ORM）与远景 Mip 在时域抗锯齿激活下采用单 Mip 抖动三线性（或非时域死区裁剪），以及填充贴图内部硬件双线性快路径。
- **非目标与硬红线**：
  - **绝对不修改** 主工作树 `d:\code\EEngine - 副本` 任何文件；
  - **绝对不修改** `engine/src/render/gi/**`（完整保留 `surfel_gi_diffuse` Group 1 Binding 17 与 `NativeSceneGiLease` 契约）；
  - 不在 M2 内部改动 `SssrRuntime` 或 `XeGtao` 内部管线（留归下一模块 M5 独立闭合），但顺手修复 M3 实测发现的 `FrameProgramLowering` 中 `Transparency` 误调 `resources.get(directionalAo)` 导致的未声明资源访问缺陷。

---

## 2. 开源成熟算法核查与固定来源映射（Pinned Donors）

| 固定上游来源 / Revision / License | 具体源文件与函数 / 阶段 | 本地 Owner → 产品 → Consumer | 保留语义、WebGPU 适配与质量分类 |
| --- | --- | --- | --- |
| [bevyengine/bevy](https://github.com/bevyengine/bevy/tree/fd98063564218bd210308675602a3e9643014c31)<br>`fd98063564218bd210308675602a3e9643014c31`<br>`MIT OR Apache-2.0`（既有同 pin）及 Ignacio Castano 2013 *Shadow Mapping Summary Part 1*（`TheRealMJP/Shadows` MIT `SampleShadowMapOptimizedPCF` `FilterSize=3/5`） | `crates/bevy_pbr/src/render/shadow_sampling.wesl::sample_shadow_map_castano_thirteen`；Castano 分离移位双线性 `FilterSize=3`（4-tap Tent `uw0=3-2s, uw1=1+2s`）与 `FilterSize=5`（9-tap Gaussian） | **Existing port refinement + Faithful 4-tap companion kernel**：`vsm_sampling.ts` → `OpaqueDirectionalLightPass`（`rgba16float` `opaque-directional`）→ `NativeSurface` | 保留接收面平面梯度偏置、逆向深度比较与级联过渡混合；适配 `VSM_BORDER >= 3` 页内无分支 `textureGather` 快路径（`Q0`）、近景 `level < 2` 中心+四角 5-Gather 一致本影/全亮早退（半影零浪费补齐剩余 4-Gather，`Q1`）及远景 `level >= 2` Castano 4-Gather 核（`Q1`） |
| [core-code/LibVT](https://github.com/core-code/LibVT/tree/464397d9e2c655f72ad59cd1166b14e29e1bad3a) `464397d9e2c655f72ad59cd1166b14e29e1bad3a`（MIT）与 [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/54518f2ca9a4c37716f6e2fe5b96a3b276944b0a) `54518f2ca9a4c37716f6e2fe5b96a3b276944b0a`（MIT） | `LibVT/renderVT.frag::mipmapLevel`、`WickedEngine/shaders/ShaderInterop_Renderer.h::SampleVirtual`（显式梯度页表寻址、Baked Fallback 与反馈去重） | **Existing adaptation optimization + Local `Q1` mip policy**：`VirtualTextureAbi.ts`、`NativeMaterialBindings.ts`、`virtual_texture.ts` → `NativeSurface` | 完整保留独立诊断入口双 Mip 精确语义、NPOT `straddle` 逐级回退与无损溢出反馈；将每级 Mip 常数由 `7` 字压至 `4` 字并合并稳态 `Wanted==Used` 单次 LDS 原子去重（`Q0`）；生产绑定对法线/ORM 数据贴图及中远景 Mip 引入时域 IGN 抖动单 Mip / 死区门控（`Q1`） |
| [turanszkij/WickedEngine](https://github.com/turanszkij/WickedEngine/tree/df44c3db4c4927492bc9c791eac715d98d7ed091) `df44c3db4c4927492bc9c791eac715d98d7ed091`（MIT） | `visibility_resolveCS.hlsl::main`、`visibility_surfaceCS.hlsl::main`（可见性分桶背景处理与按需属性恢复） | **Reference + Local WebGPU integration**：`NativeExecutionBins`、`NativeSurface`、`native_surface.ts`、`native_surface_frontend.ts` | 保留既有 `8×8` Tile 64-bit 掩码队列；在 `classify` 未分配像素顺带写出背景 HDR 以删除独立 `Scope 192` Clear RenderPass，并在 `NativeSurface` 执行编译期切线/清漆 DCE 与 `wg_cache_cluster` LDS 广播（`Q0`） |

---

## 3. 候选架构对比与已否决方案

| 候选方案 | 核心思路 | 评估结论与否决/采纳依据 |
| --- | --- | --- |
| **候选 A：将完整太阳透射 LUT、云阴影与 VSM 查询重新内联进每个 `NativeSurface` 材质 PSO** | 删除 `OpaqueDirectionalLightPass`，所有材质 Shader 直接采样 `vsm_atlas_depth`、`solar_transmittance` 与 `clouds` | **否决**。① 在启用 VT（多图集+页表）+ IBL（3 贴图）+ AO + SurfelGI + 体积云时，直接新增 `3~4` 个 Sampled Texture 会击穿 WebGPU Core `maxSampledTexturesPerShaderStage = 16` 硬上限；② 将跨页 VSM 滤波树复制进数十个材质 PSO 会加剧指令缓存颠簸与冷编译耗时。 |
| **候选 B：恢复 B++ `8×8` Tile 深度域低率太阳光证明** | 在 `8×8` Tile 用深度边界估算整块太阳辐照与阴影并共享 | **否决**。历史 B++ M2（`ceb18015` 复盘）已在 Bistro 实测导致太阳阶段耗时由 `2.10 ms` 恶化至 `3.08 ms`（`+0.98 ms` 净负收益），因复杂树叶/栏杆几何在 `8×8` 内几乎全部落入慢速逐像素回退且多交了分类税。 |
| **候选 C：将 `opaque-directional` 压成单通道 `r8unorm` 仅存阴影可见度** | `OpaqueDirectionalLightPass` 只输出 `1 B/px` `shadow`，把大气 `solar_transmittance` 与 `cloud_solar_world` 塞回 `NativeSurface` | **否决**。把 `solar_transmittance`（+1 贴图）和 `clouds`（+2 贴图）塞回 `NativeSurface` 同样会触碰 `16` Sampled Texture 上限，且丢失 VSM 调试视图（`vsm_debug_color` 彩色输出）的统一通道。 |
| **候选 D（选定方案）：`rgba16float` 单写紧凑方向光 + 局部平面 `8×8` 广播 + VSM 页内无分支 5→9 / 远景 4-Tap + `NativeSurface` 编译期 DCE/LDS 补全 + VT 紧凑常数与分层单 Mip 快路径** | 保留 `NativeSurface` 仅读 1 张 `binding 13` 贴图的零额外槽位契约；将方向光升级为单次写出 `rgba16float` + 零 `object_to_clip` 平面恢复 + VSM 极值早退/远景 4-Tap；同时在 `NativeSurface` 内部消除死切线/重复加载/双倍 VT 税 | **采纳**。100% 兼容 `maxSampledTexturesPerShaderStage = 16`、完整保留大气透射 + 云阴影 + VSM 彩色调试视图，且所有优化在 0% 命中极端场景下均无额外回归税（Break-Even `<= 5%`）。 |

---

## 4. 核心架构机制详细设计（Producer → Product → Consumer）

### 4.1 单元 U1：`OpaqueDirectionalLightPass` 半精度单写、`8×8` 平面共享与 VSM 分级快路径

1. **产物格式收敛与单次写出契约（`Q1` 半精度存储 + `Q0` 单写）**：
   - `FrameProgram.ts`、`FrameProgramLowering.ts`、`OpaqueDirectionalLightPass.ts` 与 `NativeSurface.ts` 将 `"opaque-directional"` 统一由 `rgba32float`（`16 B/px`）切换为 **`rgba16float`（`8 B/px`）**。
   - 物理大气太阳辐照度 `atmosphere_sun_irradiance` 量级位于 `[0, ~10]`（远低于 `f16` 上限 `65504`，相对步长 $2^{-11} \approx 0.049\%$，与下游 `NativeSurface/HDR` 完全同精度）；VSM 调试视图沿用 `alpha = -1.0` 哨兵（`f16` 精确表示 `-1.0`）。
   - 删除 `opaque_directional_light.ts` 入口处的无条件全屏预写，改为每条控制流出口**唯一一次** `textureStore(output, vec2i(pixel), value)`。
2. **`Unlit` 材质早退、轻量局部平面恢复与 `8×8` Workgroup 同图元广播（`Q0`）**：
   - 在 `OpaqueDirectionalLightPass` Group 0 增加绑定 `native_publication`（`read-only-storage`，总 Storage Buffer 数 `9 <= 16`）：解码 `instance.source.material_handle` 对应目录项，若材质属于不消费太阳光的 `Unlit`（`vsm_constants.identity.z == 0u` 非调试态下，通过目录标志位判定），立即写出 `vec4f(0, 0, 0, 1)` 返回，跳过全部几何页读取与 VSM 采样。
   - **轻量世界平面构建**：不再调用包含 `3 × object_to_clip` 与 `winner_build_coefficients` 的重型 `native_geometry_setup`。改为读取 `pos0, pos1, pos2` 后直接计算 `p0_w = (transform * vec4f(pos0, 1.0)).xyz`、`e1_w = (transform * vec4f(pos1 - pos0, 0.0)).xyz`、`e2_w = (transform * vec4f(pos2 - pos0, 0.0)).xyz` 与 `raw = cross(e1_w, e2_w)` 构造 `world_plane`；仅当射线平面分母 `dot(world_plane, inverse_view_projection[2]) == 0.0`（`< 0.001%` 退化投影边缘）时才按需延迟计算 `winner_build_coefficients` 回退插值，寄存器占用直降 `~20` 个 VGPR。
   - **`8×8` Workgroup 代表图元广播**：使用 `wg_keys: array<vec2u, 64>` + `wg_mixed: atomic<u32>` 检测整块 `8×8` Tile 是否命中同一有效 `(clusterRef, primitive)`；命中时仅由 `lane 0` 执行一次实例/几何页加载与平面计算，经 `wg_plane: vec4f` + `wg_flags: u32` 广播给全部 64 线程。
3. **VSM `vsm_sampling.ts` 页内无分支快路径与 5→9 / 远景 4-Tap 分级滤波**：
   - **`Q0` 页内无分支提权**：当 `vsm_constants.dimensions.z >= 3u`（生产固定 `VSM_BORDER = 4`）时，`receiver` 位于 `[0, size)` 保证 Castano 9-Tap 全部采样点严格落在 `[-3, size + 2)` 页边框内；在循环外走纯内联 `textureGather` 快路径，彻底剥离循环内 65 行跨页回退分支。
   - **`Q1` 近景（`query.level < 2u`）5-Tap X 型极值早退**：按完全相同的 Castano 9-Tap 偏移与权重，先求值中心 `(1, 1)` 与四角 `(0, 0), (2, 0), (0, 2), (2, 2)` 共 5 个 `textureGather`（覆盖完整 `6×6` 纹素外框与中心）：
     - 若 5 个 Tap 全部等于 `0.0`（纯本影）或全部等于 `1.0`（纯受光），直接返回 `0.0` 或 `1.0`（省去剩余 4 次 Gather，削减 `44.4%` 纹理抓取）；
     - 若存在半影过渡，直接累加剩余 4 个十字边 Tap `(1, 0), (0, 1), (2, 1), (1, 2)` 并乘 `1 / 144`——在 100% 半影最坏情形下总 Gather 数仍严格为 `5 + 4 = 9`（**零探测浪费**），且半影平滑度与原 9-Tap 完全一致。
   - **`Q1` 中远景（`query.level >= 2u` 且非跨级联混合区）Castano 4-Tap 核**：远景级联纹素投影已小于或接近单屏幕像素，切换为同源 Castano `FilterSize = 3` 精确移位 4-Gather Tent 核（`uw0 = 3 - 2s, uw1 = 1 + 2s`, `u0 = (2 - s)/uw0 - 1, u1 = s/uw1 + 1`，归一化因子 `1 / 16`），Gather 数量直接由 `9` 降至 `4`（`-55.6%`）。`point` 与 `soft-pcss` 模式保持各自算法语义不变（`soft-pcss` 同样受益于页内边界快速判定：当 `abs(receiver - center) + filter_radius <= size/2 + border - 2` 时全螺旋落在单页内）。

### 4.2 单元 U2：`NativeSurface` 编译期切线/清漆 DCE、LDS 簇广播补全、背景清零消除与稀疏反射写出

1. **编译期切线与清漆死代码消除（`Q0`）**：
   - 在 `nativeSurfaceWgsl` 中：仅当 `!profile.unlit && (program.outputs.normalTS !== undefined || program.outputs.coatNormalTS !== undefined)` 或 `program.inputs` 显式包含 `tangent (6)` / `worldTangent (12)` 时，才向 `centerGeometryKinds` 注入 `6`，并生成 `surface_source_vertex_tangent`、切线矩阵变换、正交化与 `basis: mat3x3f`；否则 `mapped_normal` 与 `coatNormal` 直接绑定插值后的世界法线 `normal`。
   - 当 `program.outputs.coatWeight === undefined`（材质静态无清漆层）时，在 `nativeSurfaceShadingWgsl` 与 `native_environment` 中编译期裁除 `coat_radiance` 二次八面体镜面采样与清漆 Fresnel 分支。
2. **修复 `tile_broadcast` 漏缓存 `ResidentCluster` 与重复 `frame_instances` 加载（`Q0`）**：
   - 在 `native_surface.ts` 新增 `var<workgroup> wg_cache_cluster: ResidentCluster;`（`80 B` LDS，使 `NativeSurface` 总共享内存仍远低于 `16 KiB` 下限）；`tile_broadcast && lane == 0u` 时写入 `wg_cache_cluster = surface_cluster`，`cache_hit` 分支直接赋给私有 `surface_cluster`，并删除冗余的 `_ = surface_source_load(work)`，使统一图元 Tile 的 `lane 1..63` 对 `source_heap` 实现真正的 **0 次全局读取**。
   - 将 `let instance = frame_instances[work.instance_slot];` 提升至像素主流程单次读取（`tile_broadcast` 命中时同样由 `wg_cache_instance` 或按需子字段广播），向 `native_surface_attributes` 与 `seed_surface` 直接传递所需矩阵/源字段引用，消除单线程内 3~4 次 `336B` 大结构体按值重取。
   - 将 `winner_interpolate` 提至 `native_resolved_position` 之前执行，奇异回退分支直接消费已算好的 `interpolation.weights`，消除重复调用。
3. **消除 `Scope 192` 全屏 HDR Clear RenderPass 与粗糙像素 `reflection_receivers` 冗余写零（`Q0`）**：
   - 当 `state.background === undefined` 时：
     - `compact` 模式下，为 `NativeExecutionBins::classify`（`finalPixel == true` 时已写 3 张 Storage Texture，距设备下限 `4` 恰余 1 槽）绑定 `hdr`（`write-only` `rgba16float`），在 `result.x == 0xffffffffu` 未分配像素处顺带写出 `vec4f(0, 0, 0, 1)`；
     - `empty` 模式下由 `NativeExecutionTiles/empty Seed` 顺带写出 `vec4f(0, 0, 0, 1)`；
     - `dense` 模式下（单材质全屏派发）由 `NativeSurface` 在 `!winner.valid` 或 `(interpolation.flags & WINNER_VALUE_VALID) == 0u` 分支直接写出 `vec4f(0, 0, 0, 1)`；
     - 由此彻底删除每帧独立的 `Scope 192: NativeSurface/HDR initialization` RenderPass 与 `16.59 MiB` 全屏预清零流量。
   - 在 `SssrAbi.ts::sssrReceiverWriteWgsl` 中：因 `reflection_receivers` 在本 Pass 前已 `clearBuffer` 归零，当 `(u32(baseline.w) & 6u) == 0u`（`selected_base` 与 `selected_coat` 均为假）时，仅写出 `base`（2 个 `u32`）与 `baseline.zw`（1 个 `u32` 携带 `flags = 1`），跳过对 `coat`、`response` 与 `baseline.xy` 的全零重写（Bistro 每帧立省 `~23.7 MiB` 随机缓冲写）。

### 4.3 单元 U3：Virtual Texture 紧凑 `4-Word` 页表元数据、稳态单原子反馈与分层 `Q1` 采样

1. **`VT_MIP_WORDS` `7 → 4` 紧凑化与预加基址常数读取（`Q0`）**：
   - `NativePublicationAbi` 增加 `native_material_constant_base(base)`，在每个着色线程入口一次性计算 `let material_base = native_publication[2u] + entry.constant_base;`，后续全部常数读取直接单次索引 `native_publication[material_base + slot]`，砍掉每像素数十次 `native_publication[2u]` 重复加载。
   - 由于 `VT_PAGE_CAPACITY = 1,048,576 < 2^24` 且 Tail 页内偏移 `origin.x, origin.y < 144`（`origin.x + origin.y * 256 < 37,000 < 2^24`），在 `VirtualTextureAbi.ts`、`NativeMaterialBindings.ts` 与 `virtual_texture.ts` 中将每级 Mip 元数据压缩为 **4 个 `f32` 字** `[width, height, base, origin_x + origin_y * 256]`，`gridWidth` 由 `(u32(width) + 127u) >> 7u` 单条移位指令即时算出，每张 VT 贴图每材质实例节省 `51` 个常数字（`-42.9%`）。
2. **稳态命中单次 LDS 反馈去重 `native_vt_record_hit`（`Q0`）**：
   - 当 `native_vt_lookup` 命中目标层级（`effective_level == target_level` 或 `target_level >= tail`，稳态占比 `> 99.9%`）时，`wanted` 与 `used` 页号完全相同。新增 `native_vt_record_hit(page)`：使用组合键在单次 `atomicExchange` 内完成 Workgroup 邮箱去重，并一次性置位 `wanted` 与 `used` 全局位图，将稳态 VT 反馈的 LDS 原子操作与全局位图检查次数直接减半（`-50%`），同时 100% 保持 `wanted`、`used`、`important` 与 `union` 集合无损一致。
3. **生产材质分层 `Q1` 虚拟纹理采样策略（保留独立诊断入口双 Mip 精确性）**：
   - 保持导出函数 `native_vt_sample` / `native_vt_sample_coord` 默认双 Mip 行为不变（确保 `virtual-texture-debug-gpu` 与诊断模式 100% 兼容）；
   - 在 `NativeSurfaceSettings.source.w` 传入当前帧时域重建激活位（`temporalActive = 1u` 当 `NativeTaa` 或 `FSR3` 开启，`0u` 当 `bypass`），并为 `NativeMaterialBindings` 生成的 VT 采样绑定传入编译期贴图语义（`isColor: boolean`）：
     - **非颜色数据贴图（`!isColor`：BC5 法线、金属粗糙度、环境遮蔽）**：当 `temporalActive != 0u` 时，采用基于帧相位 Interleaved Gradient Noise `dither ∈ (-0.5, +0.5)` 的**单 Mip 随机三线性采样** `first = u32(clamp(floor(lambda + 0.5 + dither), 0.0, f32(levels - 1u)))`，仅执行 **1 次** `native_vt_lookup` 与 **1 次** `native_vt_physical`，由 `NativeTaa` / `FSR3` 在时域无偏收敛为平滑三线性结果；当 `temporalActive == 0u` 时，启用 `[0.125, 0.875]` 三线性死区门控并对 `first >= 3u` 远景层单 Mip 采样；
     - **颜色贴图（`isColor == true`：漫反射 Albedo、自发光）**：近中景（`lambda < 2.0`）完整保留双 Mip 三线性插值（仅加 `[0.03125, 0.96875]` 极窄整数 Mip 死区），避免高对比度文字/招牌在镜头快移时产生任何抖动噪点；对 `lambda >= 2.0`（4×4 纹素以上远景缩小区域）在 `temporalActive != 0u` 下同样启用单 Mip 随机三线性，并在双 Mip 分支将第二层（更粗层 `first + 1u`）的各向异性上限收敛至 `4.0`。

### 4.4 单元 U4：填充贴图内部硬件采样快路径、CPU 零分配编码与跨模块依赖修复

1. **`image_texture_sampling.ts` 填充 BC 贴图内部硬件双线性快路径（`Q0` / `Q1`）**：
   - 当逻辑尺寸小于物理数组贴图尺寸时，在 `image_texture_level` 线性采样中检测像素足迹 `[base, base + 1]` 是否完全落在有效逻辑内部 `[0, size - 1]`：若是（占贴图内部绝大多数纹素），直接使用单次硬件 `textureSampleLevel` 替代 4 次软件 `textureLoad` + 3 次 `mix`（`Q0` 等价）；同时将软件各向异性回退的最大 Tap 数由 `8` 收敛至 `4`（`Q1`，最多 `4 × 2 = 8` 次采样替代原 `64` 次 `textureLoad`）。
2. **`OpaqueDirectionalLightPass` / `FrameProgramLowering` CPU 零分配编码与 OIT 依赖修复（`Q0`）**：
   - 在 `OpaqueDirectionalLightPass` 内预分配固定 `96 B` `ArrayBuffer` 视图，复用持久化 `directionalSettings` Buffer 并消除 `encode` 中每帧 `new Set(...)` 与数组 `.filter` 临时对象分配；
   - 修复 `FrameProgramLowering.ts` 中 `Transparency/native layered OIT` 调用 `nativeLightingEntries(frame, resources)` 时无条件 `resources.get(directionalAo)` 触发 FrameGraph 未声明读取校验报错的缺陷（改为 `nativeLightingEntries(frame, resources, { includeAo: false })`）。

---

## 5. 成本卡片（Cost Cards）与整帧收益预估（1920×1080, DPR 1, Scale 1.0）

### Cost Card 1：`OpaqueDirectionalLightPass` 半精度单写 + 局部平面广播 + VSM 5→9 / 远景 4-Tap（U1）

| 维度 | 变化明细 |
| --- | --- |
| **DELETE** | 删除每帧 `31.64 MiB` 冗余预写 + 格式折半，单帧写流量由 `63.28 MiB` 降至 `15.82 MiB`（`-47.46 MiB`），`NativeSurface` 读流量由 `31.64 MiB` 降至 `15.82 MiB`（合计省 **`-63.28 MiB/帧`** 纹理流量 + **`-15.82 MiB`** 瞬态显存）；删除每像素 `3 × mat4` `object_to_clip` + `winner_build_coefficients` + `winner_interpolate`；`Unlit` 像素跳过全部几何/VSM；近景本影/受光像素省 `4/9`（`44.4%`）VSM Gather，远景级联省 `5/9`（`55.6%`）VSM Gather，剥离循环内跨页分支。 |
| **ADD** | `8×8` Tile `536 B` LDS 代表图元检测（2 次 `workgroupBarrier`）；`native_publication` 单次 `u32` 目录读取。 |
| **0% / 50% / 100% 收益与 Break-Even** | • **0% 命中（全屏近景 100% 异构微三角且 100% 处于半影边缘）**：VSM Gather 仍为 `5 + 4 = 9` 次（0 额外采样），光凭消除双重写、带宽减半、剥离 `object_to_clip` 与跨页分支仍净省 **`~0.45 ms`**（**Break-Even = 0%**，永不倒挂）。<br>• **50% 常规场景（Bistro）**：预计 Scope `299` 由 `2.10 ms` 降至 **`0.95 ~ 1.25 ms`（净省 `0.85 ~ 1.15 ms`）**。<br>• **100% 大平面/室内阴影场景（Dungeon）**：预计 Scope `299` 由 `1.77 ms` 降至 **`0.75 ~ 1.00 ms`（净省 `0.77 ~ 1.02 ms`）**。 |

### Cost Card 2：`NativeSurface` 编译期切线/清漆 DCE + LDS 簇广播 + 消除 `Scope 192` + 稀疏反射写（U2）

| 维度 | 变化明细 |
| --- | --- |
| **DELETE** | 无凹凸材质删除 3 次驻留切线解码、3 次 `mat4` 变换与正交化；无清漆材质删除清漆环境/直接光分支；`tile_broadcast` 命中删除 `63/64` 线程的 `80B` `source_heap` 重读；每像素删除 2~3 次 `336B` `frame_instances` 重复按值加载；删除 `Scope 192` 全屏 HDR Clear RenderPass（省 `16.59 MiB` 写流量与 1 个 Pass）；粗糙像素删除 `12B ~ 20B/px` `reflection_receivers` 零值重写（Bistro 省 **`~23.7 MiB/帧`**）。 |
| **ADD** | `NativeSurface` Workgroup LDS 增加 `80 B` `wg_cache_cluster`（总 LDS `< 1.6 KiB << 16 KiB`）；`classify` 对未分配天空像素写 `8B` HDR。 |
| **预期收益** | Dungeon / Bistro 普惠净省 **`0.35 ~ 0.70 ms`**，每帧再减 **1 个 RenderPass（`Scope 192`）**。 |

### Cost Card 3：VT `4-Word` 紧凑页表常数 + 稳态单原子反馈 + 分层 `Q1` 单 Mip 采样（U3）

| 维度 | 变化明细 |
| --- | --- |
| **DELETE** | 每像素消除 `50~120` 次 `native_publication[2u]` 重复加载；VT Mip 元数据体积 `-42.9%`；稳态命中下 LDS `atomicExchange` 与全局位图读取减半（`-50%`）；时域激活下法线/ORM 贴图与远景颜色贴图的页表 `textureLoad`、反馈记录、物理图集 `textureSampleGrad` 及内联跨层循环全部减半（`-50%`），显著降低材质 Shader VGPR 占用并提升 Turing Warp 并发度。 |
| **ADD** | 单次 Interleaved Gradient Noise 抖动计算（`4` 条 FMA/fract ALU）。 |
| **预期收益** | Bistro `NativeSurface`（`7.41 ms`）预计额外净省 **`1.00 ~ 1.85 ms`**（非 VT 材质零开销）。 |

### 模块 M2 合计预期整帧净收益（GTX 1650 Ti，`1920×1080` Scale `1.0`）

- **Bistro**：整帧 GPU 预计净省 **`2.1 ~ 3.5 ms`**（由 `18.5 ms` 推进至 **`15.0 ~ 16.4 ms`，冲击 `60+ FPS`**），瞬态显存再省 **`~15.8 MiB`**，单帧再减 **1 个 Pass**；
- **Dungeon**：整帧 GPU 预计净省 **`1.1 ~ 1.8 ms`**（由 `14.7 ms` 推进至 **`12.9 ~ 13.6 ms`，冲击 `73+ FPS`**），瞬态显存再省 **`~15.8 MiB`**，并为开启 `Transparency + XeGTAO` 扫清未声明依赖障碍。

---

## 6. 生命周期、一次性切换与验证出口

1. **原子所有权切换**：`opaque-directional` 在同一单元内一次性完成 Producer（`OpaqueDirectionalLightPass`）、FrameProgram/FrameGraph 声明与全部 Consumer（`NativeSurface` 常规/Bootstrap/调试路径及 `native-surface-counterfactual.mjs` 测试）从 `rgba32float` 到 `rgba16float` 的切换，不保留双格式开关；`VT_MIP_WORDS = 4` 在 `VirtualTextureAbi`、`NativeMaterialBindings`、`virtual_texture.ts` 及独立 VT 测试夹具间同步原子更新。
2. **中止、重试与设备丢失**：`OpaqueDirectionalLightPass` 与 `NativeSurface` 沿用既有 FrameGraph 瞬态生命周期与 `ExtentAllocation` 引用计数 fence 退休；帧 `abort()` 不推进 `NativeTemporalSeed` 或任何材质发布快照。
3. **最小完备验证矩阵**：
   - 新增契约测试 `m2-surface-directional-vt.test.mjs`：验证无切线/无清漆材质编译期 DCE、Castano 5→9 与 4-Tap 数学权重恒等式、`VT_MIP_WORDS = 4` 编解码边界与 `Transparency + XeGTAO` FrameGraph 编译合法性；
   - 新增真实 GPU Tier-2 Oracle `m2-surface-directional-vt-gpu.mjs` + 全套关联回归 Oracles（`native-surface-frontend-production`、`virtual-texture-debug`、`streaming-vt-feedback`、`vsm-n3`、`transparency-m2-renderer`、`m1-native-taa-post-sky`、`m3-virtual-geometry-culling`）；
   - 同机 **GTX 1650 Ti `1920×1080` Scale `1.0` 四腿串行 ABBA（Bistro + Dungeon）** 实测签收。
