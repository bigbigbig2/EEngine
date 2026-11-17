---
id: eengine-v6-m1-native-temporal-post-sky-execution-2026-11
state: current
verifies:
  files:
    - engine/src/devtools/NativeScopeCatalog.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_temporal_seed.ts
    - engine/src/shaders/sssr_temporal.ts
    - engine/src/shaders/render_debug_view.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/surface/NativeExecutionBins.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/passes/fsr3/Fsr3PrepareInputsPass.ts
    - engine/src/render/passes/BloomPass.ts
    - engine/src/render/passes/RenderDebugViewPass.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramBindings.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/program/ZeroGeometryEnvironment.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/tests/contract/m1-temporal-seed-codec.test.mjs
    - engine/tests/oracle/m1-native-taa-post-sky-gpu.mjs
    - tools/gpu-oracle/registry.mjs
---

# EEngine V6 模块 M1 执行计划与实测证据（Native 1.0 时域重建、Seed 压缩、终端后处理融合与晴空 IBL 分帧）

目标架构、算法推导、ABI 合同与成本卡片唯一以 [技术设计文档](../design/eengine-v6-m1-native-temporal-post-sky-2026-11.md) 为准。本文档唯一维护隔离基线身份、原子实施单元状态、验证期间发现的原失败与根因修复、真实 GPU Oracle 结果及同条件四轮 ABBA 配对性能与显存实测账本。

---

## 1. 隔离工作树与基线身份账本

- **隔离 Git Worktree 路径**：`d:\code\EEngine - 副本\.local\perf-v6`（位于主工作区 `.gitignore` 忽略目录 `.local/` 下，与主工作树 `d:\code\EEngine - 副本` 完全物理隔离，零触碰主工作树与 `engine/src/render/gi/**`）。
- **独立分支**：`perf/v6-architecture`
- **基线提交（Base Commit `A`）**：`f6c0678d286ceecda9b745af6ceb2ea105a3c440`（`2026-11-17 14:44:29 +0800`，`技能：恢复并适配技术设计技能`）。
- **测试硬件与浏览器环境（本轮全量实测设备）**：
  - GPU：NVIDIA GeForce GTX 1650 Ti（Turing，4096 MiB VRAM，NVIDIA Driver `581.42`）
  - CPU / OS：Intel Core i7-10750H（12 逻辑核），15.87 GiB RAM，Windows 11 Pro `10.0.22621`
  - 浏览器宿主：Headless Google Chrome `156.0.8078.82`（独立隔离 Profile，`--force-device-scale-factor=1`，`1920×1080`，`DPR 1`，`Render Scale 1.0`）

---

## 2. 原子实施单元（Architecture Units）完成状态

| 单元 | 状态 | 实际落地内容与旧依赖清理 |
| --- | --- | --- |
| **U1：`NativeTemporalSeed` `rg32uint` 8B 无损压缩与内联分类事务（Q0）** | **已完成** | 1. 在 `FinalPixelAbi.ts` 实现 `packTemporalSeedCpu / unpackTemporalSeedCpu` 与 `TEMPORAL_SEED_CODEC_WGSL`（21-bit 有符号定点 `motion.xy`，1080p 最大量化误差 `0.0018 px`，`0u <-> 0.0` 严格逐位精确；22-bit `e8m14` `expected_depth`），`NATIVE_TEMPORAL_ALLOCATION_BYTES` 从 `52` 降至 `44`。<br>2. 将 `NativeTemporalSeed` 物理 `seed` 纹理从 `rgba32float`（16B/px）一次性切换为 `rg32uint`（8B/px），同步更新全部生产者与读取者（`NativeSurface`、`NativeExecutionBins`、`ZeroGeometryEnvironment`、`NativeTemporalSeed`、`Fsr3PrepareInputsPass`、`SssrRuntime`/`sssr_temporal`、`RenderDebugViewPass`/`render_debug_view`），删除死通道 `seed.w`。<br>3. 新增 `"inline-taa"` 消费者角色与 `acceptInlineClassification` 完整事务校验。 |
| **U2：`NativeTaaRuntime` 单 Pass 原生 1.0 时域重建切换（Q1）** | **已完成** | 1. 新建 `engine/src/render/temporal/NativeTaaRuntime.ts`（注册 DevTools Scope `304` `NativeTaa/reconstruct`）：`@workgroup_size(8, 8, 1)` + `10×10`（`2000 B`）LDS 邻域预取、有理 Lanczos-2 去抖动输入滤波、3×3 逆向 Z 速度膨胀 + OIT `transparent_receiver` 覆盖、双网格抖动消去、内联 2×2 `previous_identity` 遮挡检测（区分静止亚像素细丝超采样与运动遮挡）、前景保护 Hashed 植被 Bernoulli 方差放宽、寄存器内 GPU `P_t / P_{t-1}` 预曝光缩放、5-tap Jimenez Catmull-Rom 历史采样 + 5-tap deringing、`max3` Karis-YCoCg 精确线段裁剪与 Lottes 抗闪烁。<br>2. 在 `ViewRenderState`、`FrameProgram`、`FrameProgramBindings`、`FrameProgramLowering`、`ZeroGeometryEnvironment` 与 `RendererCore` 中将 `TemporalPolicy === "native"` 原子切换至 `NativeTaaRuntime`；默认不透明/Hashed 植被帧启用 `"inline-taa"` 直接省去独立 `Temporal/Seed classification` Pass 与瞬态 `temporal-mask`。<br>3. `TemporalPolicy === "upscale"` 完整保留 `Fsr3UpscalerRuntime`；策略切换或空场景时按 Fence 互斥调用 `releaseHistory()`，保证非活跃时域历史纹理字节降为 `0`。 |
| **U3：`BloomPass` 瘦身 + `SurfacePresentPass` 融合 RCAS 与 Glow（Q0）** | **已完成** | 1. 删除 `BloomPass` 的全屏 `composite_main`（Pass `170`）及 `15.82 MiB` `Bloom/bloom HDR` 瞬态纹理，`addToGraph` 直接返回半分辨率 `Bloom/up0`（`output-half`）；用按尺寸缓存的 `2304 B`（`9 × 256B` 对齐）Uniform Buffer + `GpuBindGroupCache` 消除稳态每帧 CPU 瞬态缓冲与未缓存 BindGroup 分配。<br>2. 在 `SurfacePresentPass`（SDR 与 HDR）片元内融合可选 5-tap `FsrRcasF` 线性防振铃锐化（`native` 模式默认 `0.2`，`upscale` 为 `null` 避免双重锐化）与可选半分辨率 `bloom_glow` 硬件双线性叠加（复用 `lutSampler`），保持 TAA 历史 100% 未锐化/无辉光污染；`PresentParams` 缓存复用消除每帧 `writeBuffer`。 |
| **U4：晴空滞回锚点、6 阶段分帧与 `SkySet` 视图/绑定缓存（Q0 / 过渡期 Q1）** | **已完成** | 1. 在 `PhysicalEnvironmentRuntime` 实现每 View 独立 `0.75 * step` Schmitt-Trigger 滞回死区（默认水平 `100m` 步长 / `75m` 死区，垂直 `5m` 步长 / `3.75m` 死区，`commitViews` 提交、`abortViews` 回滚）。<br>2. 在 `PhysicalSkyIblResources` 初始化不可变静态 Uniform Buffers（`diffuseParamsBuffer`、`filterMipBuffers[0..7]`、`atlasMipBuffers[0..7]`）、预创建 `sourceMipViews[0..7]` 并通过 `GpuBindGroupCache` 缓存绑定组；在线晴空变化（已有有效 `state.active`）拆分为 `stage 0..5` 六个平衡阶段（分别编码 `[1, 8, 2, 1, 1, 5]` 个小计算 Pass），期间无撕裂继续服务 `state.active`，首帧或显式重置仍维持 `stage = -1` 同步完整构建。 |
| **U5：模块连通编译、语义/画质/生命周期验证与同条件 ABBA 实测收口** | **已完成** | 完成全量 `build` / `build:test`、WebGPU 12 点审查、63 项 Node 契约测试、6 项真实硬件 GPU Oracle 验证，以及 Bistro、Dungeon 与 1080p Bloom+动态太阳三组同机同会话四轮 `A1 → B1 → B2 → A2` 配对实测；所有原件保存于 `.local/validation/v6-m1/`。 |

---

## 3. 验证结果与原失败分类修复账本

### 3.1 验证中捕获的原失败、分类与根因修复（零放宽容差、零混接旧 Owner）

| 发现阶段与用例 | 原始错误现象 | 失败分类 | 根因定位与局部修复 |
| --- | --- | --- | --- |
| `physical-sky-cache.test.mjs:155`<br>（四条目 LRU 淘汰后纹理销毁） | `AssertionError: false !== true`（`outputs[1].destroyed` 为 `false`） | **资源生命周期偏差** | 初版 `recycleSet` 将被 LRU 淘汰的 `SkySet` 额外留存在独立 `pool` 中，既违背了四条目容量上界也在 Fence 完成后未销毁被淘汰纹理。修复为在 Fence 回调中直接调用 `destroySet`，严格维持最多 4 套缓存探针上界，复测通过。 |
| `PhysicalSkyIblResources.recordScopedClearSky` 审查 | 单次 `render([...views, ...extra])` 传入 5 个 View 时，`clearScopes.size` 在 `commit()` 前尚未增长 | **容量准入边界遗漏** | 改为按当帧命令实际已选作用域总数 `selectedScopes.size + selectedClearScopes.size >= SKY_CACHE_CAPACITY` 在分配前拒绝第 5 个作用域，并在 `abort()` 入口统一检查 `this.hasPending`。 |
| `temporal-input-contract.test.mjs:117` | `TypeError: Cannot read properties of undefined (reading 'discardFrameScratch')` | **未初始化边界防护** | 原型级单测构造未初始化 `scratchExtent`（`undefined !== ""` 为真）；在 `RendererCore.prepareScratchExtent` 改为 `if (state.scratchExtent) { this._graphics?.discardFrameScratch(); }`，复测通过。 |
| `gpu-oracle m1-native-taa-post-sky`（首次真实 GPU 运行） | `Error: FrameGraph binding slot 'native-temporal/inline-seed-owner' is read-only` | **FrameGraph Slot 只读代理契约** | `FrameGraphBindingLayout` 对绑定槽顶层返回对象施加只读代理，直接在代理上调用 `acceptInlineClassification` 写 `this.classified = true` 抛错。修复为与 `sssr-debug-frame` 一致地包装 `{ owner }` 与 `{ runtime }`，复测通过。 |
| `gpu-oracle native-surface-frontend-production` | `GPUPipelineError: layout RGBA32Float doesn't match shader RG32Uint`（位于测试辅助 `native-surface-counterfactual.mjs`） | **退休旧 ABI 测试表示迁移** | 生产管线已切换为 `rg32uint`，而测试对照辅助 `reference/native-surface-inline.mjs`、`native-surface-counterfactual.mjs` 及 `native-surface-production-gpu.mjs` 中针对 `scale === 1` 的旧 `fsr3` 内部字段断言仍停留在旧表示。同步迁移至 `rg32uint`（8B/px）与 `NativeTaaRuntime` 新 Owner 并补充三套时域 Owner 显存核账，复测一次通过。 |

### 3.2 Node 契约测试与真实硬件 GPU Oracle 汇总

- **构建检查**：`npm run build`（`tsc --noEmit && vite build && tsc -p tsconfig.build.json`）与新鲜 `npm run build:test` 均 `0` 错误通过。
- **Node 契约测试（10 个直接相关测试文件，共 63 项测试全部通过，`fail 0`）**：
  - `m1-temporal-seed-codec.test.mjs`、`frame-program.test.mjs`、`physical-sky-cache.test.mjs`、`foliage-temporal.test.mjs`、`native-temporal-math.test.mjs`、`temporal-fabric.test.mjs`、`temporal-input-contract.test.mjs`、`fsr3-frame-lifetime.test.mjs`、`fsr3-luma-pyramid.test.mjs`、`sssr.test.mjs`。
- **真实硬件 GPU Oracles（NVIDIA Turing 硬件串行执行，6 项全部 `PASS`，`gpuErrors: []`）**：
  1. **`m1-native-taa-post-sky`（新增专项 Oracle，`4.33 s`）**：
     - WGSL `pack_temporal_seed / unpack_temporal_seed` 与 CPU 参考逐位一致；
     - 16 相位 Halton 静止收敛（帧间 RMS 从 `0.00708` 单调收敛至 `0.00271`），奇偶抖动相位边缘质心跨度仅 **`0.088 px`**（证明双网格抖动消去符号精确，无整幅画面摆动）；
     - 运动前景移开后背景无鬼影残留；`mean-alpha-v1` Hashed 植被稳态闪烁 RMS 仅 `0.00188` 且被更近不透明前景正确遮挡屏蔽；
     - Bloom 开启时消除 `Bloom/composite HDR` Pass 且终端 `SurfacePresentPass` 正确叠加半分辨率辉光（暗侧能量和从 `14,355` 增至 `99,287`）；
     - `Velocity` / `HistoryValidity` / `AmbientOcclusionTemporal` 调试视图、`native ↔ upscale ↔ bypass` 互斥历史释放（`native` 下 FSR3 纹理 `0 B`，`upscale` 下 NativeTaa 历史纹理 `0 B`）、晴空 `75m` 滞回死区 + 6 阶段在线渐进重建、中途注入 `abort()` 重试及 `device.destroy()` + `recoverAfterDeviceLoss()` 全部通过。
  2. **`environment-m1-renderer`（`3.85 s`）**：双 View 物理/Authored/None 环境切换、SSSR 命中空气透射（`103` hits）、5 作用域超限拒绝、`native-taa` 接线、中止重试与设备丢失恢复通过。
  3. **`native-surface-frontend-production`（`25.17 s`）**：完整 NativeSurface + VSM（`stable-pcf` / `soft-pcss`）+ AO + Bloom + `scale = 1`（`native-taa`）与 `scale = 0.75 / 0.73`（`fsr3`）切换 + Counterfactual 逐字节核对（`hdr`、`rg32uint seed` `688,128 B` 精确一致、`response`、`identity`、`r32-shadow`）+ 三帧吞吐突发 + `ResourceAccounting` 物理账本核对全部通过。
  4. **`transparency-m2-renderer`（`13.77 s`）**：WBOIT 半透明 + 外部 `temporal-classification` + `transparentReceiver` 运动覆盖 + `native-taa` 完整通过。
  5. **`native-phase12`（`0.55 s`）**：SSSR 时域消费 `rg32uint` `temporal_seed` 与八面体图集采样 14 项检查全部通过。
  6. **`weather-m3-renderer`（`31.17 s`）**：体积云 + 分帧云 IBL + VSM + SSSR + OIT + `native-taa` 组合渲染 97 帧完整通过。

---

## 4. 同条件四轮 ABBA 真实硬件性能与显存实测（`1920×1080`，`DPR 1`，`Scale 1.0`）

所有配对测试均在同一台 **GTX 1650 Ti 4GiB** 机器、同一会话内以严格串行 **`A1（基线 f6c0678d2）→ B1（M1 候选）→ B2（M1 候选）→ A2（基线 f6c0678d2）`** 顺序运行，每轮独立隔离 Chrome 实例，分辨率锁定 `1920×1080`、`DPR 1`、`renderScale 1.0`、场景全量资产与 `SSE = 4` 不变。原始产物位于 `.local/validation/v6-m1/`。

### 4.1 整帧端到端汇总对比（ABBA 双轮均值）

| 场景与工作负载（`1920×1080`, `DPR 1`, `Scale 1.0`） | 指标 | 基线 `A`（`f6c0678d2`） | M1 候选 `B`（`perf/v6-architecture`） | 净变化（`B - A` / 相对提升） |
| --- | --- | --- | --- | --- |
| **Bistro Exterior/Interior**<br>（282.9 万三角面，含 Hashed 树冠、VSM、XeGTAO Fast、SSSR Low；`n = 2×256` 帧） | 可执行 FrameGraph Pass 数 | `46` | **`32`** | **`-14` Passes（`-30.43%`）** |
| | **GPU Command Span P50 / P95 / P99** | `23.069` / `23.822` / `24.052 ms` | **`19.333` / `20.152` / `20.513 ms`** | **P50 `-3.736 ms`（`-16.19%`），P95 `-3.670 ms`** |
| | **GPU Production Union P50 / P95** | `22.151` / `22.839 ms` | **`18.514` / `19.333 ms`** | **P50 `-3.637 ms`（`-16.42%`）** |
| | **生产帧间隔 P50 / P95（DevTools Off）** | `23.248` / `25.955 ms`（**`43.01 FPS`**） | **`19.603` / `21.942 ms`**（**`51.01 FPS`**） | **`-3.645 ms/帧`，`+8.00 FPS`（`+18.60%`）** |
| | 生产 CPU `render()` 调用 P50 | `2.343 ms` | **`2.115 ms`** | **`-0.228 ms`（`-9.73%`）** |
| | **活跃 GPU 资源总计（`ResourceAccounting`）** | `904.20 MiB`（`948,122,705 B`） | **`780.61 MiB`（`818,525,013 B`）** | **`-123.59 MiB`（`-13.67%`），释放泄漏 `0 B`** |
| **Dungeon**<br>（室内多光源、VSM、XeGTAO Fast、SSSR Low；`n = 2×256` 帧） | 可执行 FrameGraph Pass 数 | `46` | **`32`** | **`-14` Passes（`-30.43%`）** |
| | **GPU Command Span P50 / P95 / P99** | `19.431` / `19.956` / `20.185 ms` | **`15.598` / `16.089` / `16.318 ms`** | **P50 `-3.834 ms`（`-19.73%`），P95 `-3.867 ms`** |
| | **GPU Production Union P50 / P95** | `18.481` / `19.005 ms` | **`14.746` / `15.237 ms`** | **P50 `-3.735 ms`（`-20.21%`）** |
| | **生产帧间隔 P50 / P95（DevTools Off）** | `19.303` / `21.138 ms`（**`51.81 FPS`**） | **`15.613` / `17.648 ms`**（**`64.05 FPS`**） | **`-3.690 ms/帧`，`+12.24 FPS`（`+23.63%`，突破 60 FPS！）** |
| | 生产 CPU `render()` 调用 P50 | `2.450 ms` | **`2.193 ms`** | **`-0.258 ms`（`-10.51%`）** |
| | **活跃 GPU 资源总计（`ResourceAccounting`）** | `567.47 MiB`（`595,033,445 B`） | **`443.61 MiB`（`465,163,365 B`）** | **`-123.86 MiB`（`-21.83%`），释放泄漏 `0 B`** |
| **1080p Bloom ON + 动态太阳每 8 帧旋转**<br>（专项检验 U3 Bloom 融合与 U4 晴空在线重算 P99 削峰；`n = 2×48` 帧） | Bloom Pass 数 / `composite_main` P50 | `10` Passes / `0.131 ms` | **`9` Passes / `0.000 ms`（已删除）** | **`-1` Fullscreen Pass，Bloom 总耗时 `0.393 → 0.295 ms`** |
| | **GPU Command Span P50（稳态帧）** | `7.602 ms` | **`4.489 ms`** | **`-3.113 ms`（`-40.95%`）** |
| | **GPU Command Span P95 / P99（太阳更新尖峰帧！）** | **`17.138` / `18.219 ms`**（单帧暴涨 `+10.6 ms`） | **`5.276` / `5.899 ms`**（6 阶段平滑分摊） | **P95 `-11.862 ms`（`-69.21%`），P99 `-12.320 ms`（`-67.62%`）！** |
| | FrameGraph 瞬态逻辑字节总和 | `174.91 MiB` | **`89.62 MiB`** | **`-85.29 MiB`（`-48.76%`）** |

### 4.2 四轮 ABBA 单轮原始数据明细（证明零热漂移伪影）

- **Bistro 四轮原始记录**：
  - `A1`（基线）：`GPU_cmd P50 = 23.069 ms, P95 = 23.790 ms` | `NormInterval P50 = 23.285 ms` | `ActiveRes = 904.20 MiB`
  - `B1`（M1）：`GPU_cmd P50 = 19.333 ms, P95 = 20.251 ms` | `NormInterval P50 = 19.635 ms` | `ActiveRes = 780.56 MiB`
  - `B2`（M1）：`GPU_cmd P50 = 19.333 ms, P95 = 20.054 ms` | `NormInterval P50 = 19.570 ms` | `ActiveRes = 780.65 MiB`
  - `A2`（基线）：`GPU_cmd P50 = 23.069 ms, P95 = 23.855 ms` | `NormInterval P50 = 23.210 ms` | `ActiveRes = 904.19 MiB`
- **Dungeon 四轮原始记录**：
  - `A1`（基线）：`GPU_cmd P50 = 19.399 ms, P95 = 19.988 ms` | `NormInterval P50 = 19.280 ms` | `ActiveRes = 567.47 MiB`
  - `B1`（M1）：`GPU_cmd P50 = 15.598 ms, P95 = 16.056 ms` | `NormInterval P50 = 15.580 ms` | `ActiveRes = 443.61 MiB`
  - `B2`（M1）：`GPU_cmd P50 = 15.598 ms, P95 = 16.122 ms` | `NormInterval P50 = 15.645 ms` | `ActiveRes = 443.61 MiB`
  - `A2`（基线）：`GPU_cmd P50 = 19.464 ms, P95 = 19.923 ms` | `NormInterval P50 = 19.325 ms` | `ActiveRes = 567.47 MiB`

### 4.3 M1 目标子系统逐 Pass 硬件时间戳与显存拆解（1920×1080）

| 子系统 / Owner | 基线 `A1`（Bistro / Dungeon P50） | M1 候选 `B1`（Bistro / Dungeon P50） | 物理显存变化（1920×1080） |
| --- | --- | --- | --- |
| `NativeTemporalSeed`（`seed` 格式 + Pass `196` `Temporal/Seed classification`） | `0.655 ms` / `0.655 ms` | **`0.000 ms` / `0.000 ms`（内联消除）** | `102.83 MiB` → **`87.01 MiB`（`-15.82 MiB`）** |
| 时域颜色重建（原 10～12 Pass `FSR3 172..181` vs 单 Pass `304 NativeTaa/reconstruct`） | `4.457 ms`（仅作用域内计数）/ `4.261 ms` | **`1.180 ms` / `1.049 ms`** | `75.15 MiB` → **`31.64 MiB`（`-43.51 MiB`）** + 省去 `~64.3 MiB` 池化瞬态纹理 |
| 终端呈现 `SurfacePresentPass`（`190`，M1 内联 5-tap RCAS + 可选半分辨率 Bloom） | `0.262 ms` / `0.262 ms`（另需 `0.197 ms` `Fsr3RcasPass`） | **`0.328 ms` / `0.328 ms`（含内联 RCAS，省去独立 `0.197 ms` RCAS Pass）** | 消除独立 RCAS 与 `Bloom/bloom HDR` 各 `15.82 MiB` 全屏瞬态纹理 |
| CPU FrameGraph 编码（Scope `12 Pass encode` / `14 Execute`） | Bistro `1.480 / 1.745 ms`<br>Dungeon `1.465 / 2.035 ms` | Bistro **`1.290 / 1.470 ms`**<br>Dungeon **`1.235 / 1.580 ms`** | 稳态每帧减少 14 个 Pass 编码与全部 Bloom/Sky 临时 BindGroup/View 创建 |

> [!NOTE]
> 关于 `FrameGraph.graphBytes.transientLogicalBytePeak`：在 Bistro 与 Dungeon 中该峰值均保持 `112.72 MiB`（`118,195,200 B`），原因是全图逻辑瞬态峰值发生在中段 `NativeSurface + OpaqueDirectional + SSSR` 并发存活区间，早于后段时域重建；而后段实际由 `GPUTextureAllocator` 分配并驻留的物理瞬态纹理池连同常驻历史总计实测净降 **`123.6 ~ 123.9 MiB`**。这一数据同时印证了下一模块（几何剔除 M3 与表面照明 M2）是继续压低前中段耗时与瞬态峰值的关键目标。

---

## 5. 未运行验证与下一模块边界声明

1. **尚未运行且明确归属后续/最终集成的验证**：
   - 跨 GPU 架构（AMD RDNA、Apple Silicon、Intel Xe）与跨浏览器（Firefox/WebKit WebGPU）兼容性及性能资格；
   - 超大流式森林/城市（Pine Forest 全量运动漫游、Zorah 完整资产包）与长序列镜头运动主观画质盲测；
   - 与主工作树正在独立开发中的 `GI V3` 合流联调（本轮 `engine/src/render/gi/**` 保持 `0` 改动，接口完全正交）。
2. **模块停止边界**：
   - V6 模块 **M1（`U1 → U2 → U3 → U4 → U5`）已完整实现、验证并闭环**。
   - 严格遵循 `AGENTS.md` 节奏，当前**停在 M1 → M3（Virtual Geometry GPU-Driven 剔除与单遍评估重构）模块边界**，等待用户审阅本轮结果并授权后再依据当前源码开展 M3 细化设计。
