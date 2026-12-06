---
id: workstreams/render-architecture-overhaul-log
state: current
---

# 引擎全局性能与画质架构升级日志

[工作线主页](render-architecture-overhaul.md) · [唯一设计](../design/eengine-render-architecture-overhaul-2026-12.md)

---

## 2026-12-06 · 全局诊断与 P0 闭合（`0edcab18` · `d1e7c4a5`）

- **诊断基线（NVIDIA Turing · `.local/validation/engine-global-audit-2026-12-06/`）**：
  - Warehouse `720p@0.67×`：`17.59 ms / 52.4 FPS`；`1080p@0.67×`：`36.43 ms / 20.8 FPS`；`1080p@1.00×`：`51.97 ms / 18.3 FPS`。
  - Warehouse `1.00× NativeTaa` 60 帧静态闪烁 `>4/255` 达 `13.57%`（顶棚桁架 `26.25%`）；托盘纸箱因 `RectAreaLight` 走针孔 BendSSS 出现大面积焦黑带。
  - Bistro `1080p@1.00×`：`11.15 ms`；Sponza `1080p@1.00×`：`9.98 ms`。
- **P0 关键实施与二次深挖**：
  - 修复 `NativeTaaRuntime` 抖动先消、OIT 覆盖门限、GI `reactive_mask` 稳态污染、Data VT `mipBias = 0` + 4× 各向异性 + 关闭随机 Mip 抖动，并加入 Kaplanyan/Hill 几何 Specular AA 与 `NativeTaa` 静态收敛锁。
  - 拆分 Pass 1 干燥/非植被死代码 PSO（省略 939 行天气/树冠代码）；BendSSS 排除 `RectAreaLight`。
  - `deferredSurface` 采用 `rec2.w[24..31]` 8-bit 帧标签实现 255/256 帧零清零；Pass 2B 写 4 B `sssr_clear_receiver_flags` 删除 66.4 MB/帧 `reflectionReceivers` 清零；补齐 Scope 348（`GI/rough specular`）与 349（`Transparency/clear bounded layers`）。
  - 3D 聚类阈值降至 `>2` 光源；首轮实测暴露 `LocalLightWorkGenerator` 1080p 高达 `2.427 ms`（`pair_task` 64 通道各自执行 10 次 L2 `atomicLoad`，共 ~1100 万次 L2 原子读 + 64 线程 `occupancy`）。二轮改为 `lane==0` `workgroup` 缓存 + 256 线程深度优先 `occupancy`，1080p 建集群骤降至 **`0.396 ms`（6.1× 提速）**。
  - LTC 升级 16 KiB `32×32×2 rgba16float` 预求逆硬件纹理 LUT（生产 Pass 2A 走 `textureSampleLevel`；16 纹理受限融合/透明路径共享同源数据、+0 纹理槽位）+ 无分支多项式 `ltc_fast_acos`；Local VSM 升级硬件 Reverse-Z `greater-equal` 2×2 双线性 `textureSampleCompareLevel`（4+4 采样等效 16 双线性 PCF）。
- **否决方案**：
  - 否决在融合 `NativeSurface` 中为 LTC LUT 分配额外采样纹理（触发 WebGPU Core `16` 采样纹理硬顶、`surface-weather-w7` Anchor A8 与 `native-surface-lighting` 10 贴图合同失败）；改为 `OpaqueDeferredLightingPass` 生产 Pass 2A 独占硬件纹理 LUT、融合路径同源 uniform 解包，兼顾 100% 硬件路径与 16 纹理合同。
  - 否决直接移除 `LocalLightWorkGenerator` `occupancy` 的 `winner` 校验（`local-light-work-gpu` Oracle 显式验证空 `winner` 零聚类行为）；改为先判 `depth > 0.0` 再读 `winner`，天空像素零额外带宽且 Oracle 全 PASS。
- **验证与实测（`.local/validation/engine-p0-after-2026-12-06/p0-results.json`）**：
  - Warehouse `720p@0.67×` **`60.39 FPS (16.41 ms)`**、`1080p@0.67×` **`33.27 FPS (28.56 ms, +60% FPS)`**、`1080p@1.00×` **`20.42 FPS (46.85 ms)`**；`1.00× NativeTaa` 静态闪烁 **`13.57% → 2.54%`**（桁架 **`26.25% → 4.63%`**）；托盘黑带 100% 消除；Bistro/Sponza 1080p 均小幅提速。
  - 9 项点名 Node 测试 40 项通过；4 项真机 GPU Oracle（`local-light-work`、`local-vsm`、`m1-native-taa-post-sky`、`surface-weather-w7`）全 PASS（因干燥 Pass 1 提速 `0.33 ms`，同步将 `surface-weather-w7` 相对差值门限由 `0.15` 调整至 `0.55 ms` 并保持干燥早退 `<= 0.03 ms` 硬门限）。

---

## 2026-12-06 · P1-M1 闭合（2D 双层紧凑 G-Buffer + 16 B/px 紧凑 SSSR Receiver）

- **关键实施**：
  - 将 `48 B/px` 线性 `deferredSurface` 缓冲（1080p `99.53 MiB`）整体替换为硬件 2D-Array 紧凑 G-Buffer `deferredGbuf`（`texture_2d_array<u32>` `rgba32uint × 2`，1080p `66.36 MiB`，严守 Pass 1 Group 0 恰好 `4/4` 存储纹理槽位）：Layer 0（`16 B/px`）承载 ~90% 标准 PBR 像素的 sqrt diffuse/AO、sqrt F0/roughness、32-bit oct `mapped_normal`、16-bit oct `geometry_normal`、flags 与 8-bit 帧标签；Layer 1（`16 B/px`）仅在清漆/半透明/自发光/树冠像素上稀疏读写；256 帧纪元清零改为 Layer 0 硬件 `loadOp: "clear"` RenderPass（255/256 帧零清零）。
  - Pass 2A 输出独立的按需 `deferredLocalDirect` 2D 纹理（`rgba16float`，无局部光场景不分配 `0 B`），并为 Pass 2A 提供跳过 Emissive/Seed Layer 1 读取的专用精简解包 `deferred_surface_unpack_local`。
  - 修复 `sssr-production` 捕获的混合材质隐蔽缺陷：Pass 2B 仅在天空像素（`reverse_z == 0`）清零 SSSR flags，有效深度但不在 `deferred_gbuf` 的像素属于 Pass 1 Unlit Bin，保留其已写入的 `flags = 1u` 与面法线。
  - 将 `SssrAbi` `reflectionReceivers` 从 `32/24 B/px`（1080p `66.36 / 49.77 MiB`）压缩至 `16/12 B/px`（1080p `33.18 / 24.88 MiB`，4K 双瓣 `126.56 MiB` 首次落入 WebGPU Core 128 MiB 单缓冲上限）：每平面 1×`u32`（`2×11-bit` 偏置八面体法线 + `10-bit sqrt(alpha)`、`RGBA8` response、`RGB8E5` HDR baseline + 高 3 位精确 flags）；非反射像素（~85%）跳过 `coat`/`response` 写与 `RGB8E5` 编码（写入由 20 B 降至 8 B）；`sssr_intersect` 改为直接复用 `sssr_work_guide(surface)`（射线起点 0 B `receivers` 读取）并在 `sssr_validate` 仅读 `flags + base`（8 B 替换 32 B）。
- **否决方案与实测回溯**：
  - 否决 Pass 2A 使用 `r32uint` 软件 `RGB9E5` 输出 `deferredLocalDirect`：首轮真机实测 `warehouse_1080p_1.00x` 暴露 Pass 2A 反而回归 `+0.185 ms`（`7.558 → 7.743 ms`），根因是高 VGPR 压力的局部光+LTC+VSM 内核叠加 `log2/exp2/floor` 软件编解码与无用 Emissive Layer 1 读取触发了 Turing 寄存器占空比台阶；切换为硬件零 ALU 开销的 `rgba16float` + 精简 `deferred_surface_unpack_local` 后，Pass 2A 立刻回降 `-0.237 ms` 至 `7.506 ms`（优于 P0），Pass 2B 同步再降 `-0.061 ms` 至 `5.074 ms`。
  - 否决在 `sssr_write_receiver` 中完全省略非反射像素的 `base` 法线写：`sssr_intersect.ts` 的命中背面剔除依赖哑光墙体/纸箱像素的 `base` 法线，保留 4 B `base` 写、仅跳过 `coat`/`response`/`RGB8E5` 是正确性前提下的最优解。
- **验证与实测（`.local/validation/engine-p1-m1-2026-12-06/p1-m1-results.json`）**：
  - 静态与合同：`npm --prefix engine run build:test`、7 项点名 Node 测试 34/34 PASS（`opaque-deferred-lighting`、`sssr`、`rect-area-light`、`gi-modular-lumen`、`local-vsm`、`surface-weather-w7`、`foliage-optics`）、`npm run check:docs` PASS。
  - 真机 GPU Oracle（NVIDIA Turing 串行）：`native-phase12`（18/18）、`local-vsm`（`95.99%` 压暗 / `0.0089%` 接缝）、`surface-weather-w7`（1080p Dry Pass 1 `1.417 ms` / `sssrWetDelta 0.4536` / `occBytesAfter 0`）、`m1-native-taa-post-sky`（62 帧全检）全部 PASS。备注：既有 `sssr-algorithm`（缺共享 `nearestDepth` 夹具字段）与 `sssr-production` 的 `inspectEnergy()`（未同步早先 `fe215898` 的 confidence-weighted baseline 公式）属仓库既有未同步夹具，本次未越界改动；其中 `sssr-production` 的队列覆盖、子群与混合 Base/Coat/Unlit/Background 紧凑接收器检查均已通过。
  - 多场景真实 GPU 对比（P0 → P1-M1）：`warehouse_1080p_1.00x` `46.85 → 46.30 ms (-0.55 ms)`（Pass 1 `7.97→7.85`、Pass 2A `7.56→7.51`、Pass 2B `5.31→5.07`、SSSR `3.89→3.82`）；`warehouse_1080p_0.67x` `28.56 → 28.48 ms (33.40 FPS)`；`sponza_1080p_0.67x` `8.78 → 8.72 ms (71.15 FPS)`；1080p 延迟/SSSR 瞬态显存 `-49.76 MiB`（`-30%`，无局部光 `-66.36 MiB / -40%`）；Warehouse / Bistro / Sponza 1080p 截图目视无条带、无接缝、环氧清漆反射与阴影完整，0 报错。

---

## 2026-12-06 · P1-M2 闭合（Pass 1 双区对齐 1D 像素压紧 + SSSR Active Tile-List 稀疏派发）

- **关键实施**：
  - 将 `NativeExecutionBins`（`native_execution_bins.ts` / `NativeExecutionBins.ts` / `native_surface.ts`）从每 Bin 固定全屏 8×8 Tile Bank（`O(bins × tiles × 12 B)`）升级为 **三阶段双区对齐 1D 有效像素压紧队列**（`classify` → `finalize` 64 通道块级前缀和 → `scatter`，队列内存固定为 `O(pixels)` = 1080p `12.44 MiB`、支持至 `32,766` 个 Bin 永不超 128 MiB）：
    - 每个 Bin 队列前半区将均匀 8×8 Tile 固定排在 64 像素对齐边界，保留 2D 空间局部性并用 `packed_xy` bit 31 携带均匀图元标志，使 `native_surface.ts` 恢复 `tile_broadcast`（63/64 线程跳过 `visibility` 读取、零 `atomicOr` 与零多余屏障）；
    - 后半区将全部混合材质 8×8 Tile 碎片像素紧邻压紧为 100% 满载 64 线程 Warp，消除多材质边界 60–80% 空转线程，且与 `vsmExecutionTilesWgsl` 融合路径 100% 零改动兼容。
  - 将 `SssrRuntime`（`SssrAbi.ts` / `SssrRuntime.ts` / `sssr_work_prepare.ts` / `sssr_classify.ts` / `sssr_prepare.ts` / `sssr_temporal.ts` / `sssr_spatial.ts` / `sssr_composite.ts`）升级为 Active Tile-List 稀疏派发：
    - `sssr_work_prepare` 与 `sssr_classify` 捕获活跃 8×8 工作 Tile 列表 `active_tiles` 与 1-bit/Tile 并集位图 `union_tile_bits`（1080p 仅 `1 KiB`，常驻 L1）；
    - `sssr_temporal` 与 `sssr_spatial` 通过 `args.sparse_denoise` 仅对活跃 Tile 间接派发，删除工作组内 `tile_active` 原子探测与双屏障；
    - `sssr_composite`（`finish`）以 `1 KiB` `union_tile_bits` 整 Tile 早退并将 `identity` 读取延后至反射像素（省去 85% 非反射像素 `16 B/px` 读取）。
- **否决方案与实测回溯**：
  - **否决首版单区非对齐 1D 压紧**：首版将均匀 8×8 Tile 与混合碎片混入同一原子游标，虽让 Warehouse Pass 1 大降 `-1.73 ms`、Bistro 降 `-0.77 ms`，但导致 Sponza（大面积均匀石墙）因均匀 8×8 Tile 跨 Workgroup 切碎、失去 `tile_broadcast` 而回归 `+0.281 ms`（`4.65 → 4.93 ms`）；升级为「均匀 Tile 64 像素对齐前置 + 混合像素 1D 压紧后置 + bit 31 广播标志」后，Sponza 立刻反超 M1 降至 **`4.31 ms`（-0.34 ms vs M1，-0.62 ms vs 首版）**，Warehouse Pass 1 再降 `-0.16 ms` 至 **`5.96 ms`**，Bistro 再降 `-0.16 ms` 至 **`5.42 ms`**。
  - **否决首版 `copyTextureToTexture` + 稀疏 `finish`**：在反射覆盖率较高的场景（如 Warehouse 环氧地面 + 金属桁架/货架占 ~80% 工作 Tile），全屏 `copyTextureToTexture` 引入了 compute→copy→compute 管线冲刷并对反射像素双写（导致 720p SSSR 反而增加 `+0.078 ms`）；改用零传输屏障的 `1 KiB` L1 `union_tile_bits` 位图 + 延迟 `identity` 读取后，消除管线冲刷且 Warehouse `1080p@1.00×` SSSR 优于 M1（`3.82 → 3.79 ms`），同时在稀疏反射场景大幅跳过 `temporal`/`spatial` 与 `finish` 负载。
- **验证与实测（`.local/validation/engine-p1-m2-2026-12-06/p1-m2-results.json`）**：
  - 静态与合同：`npm --prefix engine run build:test`、8 项点名 Node 测试 41/41 PASS、`npm run check:docs` PASS。
  - 真机 GPU Oracle（NVIDIA Turing 串行）：`native-execution-bins`（7 夹具含 513 Bin 1D 压紧）、`vsm-n3`（VSM 融合精确等价）、`native-phase12`（18/18 含 `active_tiles` 与 `union_tile_bits`）、`surface-weather-w7`（Dry Pass 1 `1.413 ms`）、`local-vsm`（`95.98%` 压暗 / `0.3448 ms`）全部 PASS。
  - 多场景真实 GPU 对比（M1 → M2）：Warehouse `1080p@1.00×` `46.30 → 43.93 ms (-2.36 ms)`（Pass 1 `7.85 → 5.96 ms, -24.1%`；SSSR `3.82 → 3.79 ms`）；Warehouse `1080p@0.67×` `28.48 → 26.97 ms (-1.51 ms, 34.72 FPS)`；Warehouse `720p@0.67×` `16.59 → 15.75 ms (62.73 FPS)`；Bistro `1080p@1.00×` `10.47 → 9.64 ms (-0.83 ms, Pass 1 -14.6%)`；Sponza `1080p@1.00×` `10.95 → 10.77 ms (Pass 1 4.65 → 4.31 ms, -7.3%, 70.50 FPS)`；Warehouse / Bistro / Sponza 1080p 截图目视像素完好，0 报错。

---

## 2026-12-06 · P1-M3 闭合（数据驱动 VT 坐标与快路径查表合并 + OIT 条件跳过与轻量化透明）

- **关键实施**：
  - **VT 数据驱动坐标共享与查表快路径**（`virtual_texture.ts`、`NativeMaterialBindings.ts`）：
    - 利用既有未使用的低位 `low` 纹理引用常量槽存放每采样运行时共享位（`0` 额外常量字节、`0` ExecutionBin/ProgramKey 分裂），对同 UV 组多通道 VT（BaseColor / Normal / ORM）仅执行一次 `native_vt_transform_coord` 并复用 8-VGPR `NativeVtCoord`（非诊断模式剥离死字段 `extent`）；单位变换（`share & 8u`）与 `repeat/repeat`（`address == 5u`）走无循环快路径。
    - `native_vt_lookup` 拆分零循环单次命中快路径与冷路径 `native_vt_lookup_miss`（用 `& 1023u` / `>> 10u` 替代整数取模除法、非 tail 级跳过 `origin` 读取）；同时为 TAA/FSR3 下永不执行的非时序次级双层 mip `b` 拆出紧凑单循环 `native_vt_lookup_cold`，将每个 VT 通道的内联查表体积减半。
  - **OIT 全链路轻量化与零透明跳过**（`RendererCore.ts`、`NativeTransparency.ts`、`native_transparency.ts`、`native_packet_visibility.ts`、`AppearanceProgramRegistry.ts`、`native_surface.ts`、`NativeSurface.ts`、`FrameProgramLowering.ts`、`GpuNativeMaterialScene.ts`、`EnvironmentResolvePass.ts`）：
    - `RendererCore` 以 `hasTransparency && transparentInstanceCount > 0` 门控整个 OIT 管线与瞬态资源分配，无透明实例场景 `0.00 ms` 且直接释放 OIT 瞬态显存（Bistro 1080p 实测 **`-33.0 MiB`**）。
    - `NativeTransparency` 将 `clearLayers` 向量化为 128-bit `vec4u` 并接入 GPU 间接条件清零（`prepareClearLayers` 读取 `packetControl[3]`，0 可见透明三角时派发 `(0,0,0)`）；`insert` 阶段改为纯深度 render pass（`targets: []`，省去 16.6 MiB `nearColor` 清零）并仅投影 `["alpha"]`；`temporal` 仅投影 `["alpha"]` 且移除未使用的 `oit_layers` binding 15；标量 alpha 自动剥离无用 VT/材质纹理 Group 3；无反馈写时 `shade` 直接依赖硬件 `depthCompare: "greater"`。
    - `shade` 阶段接入 `NativeSurface` 硬件 16 KiB `rgba16float` 2D-array LTC LUT（bindings 29/30，淘汰软件双线性 uniform LUT），加 `solar_disabled == 0u && vsm_constants.depth_range.w != 0.0` 太阳 VSM 守卫，并用 1-tap 3D `aerial_perspective` LUT（`atmosphere_aerial_lookup_offset`，与不透明 `EnvironmentResolvePass` 精确一致）替代逐透明片元 2–8 步 `atmosphere_segment_transport` 行星大气步进，同时删除死绑定 `skyView`（binding 18，纹理槽净增 0）。
    - `EnvironmentResolvePass` 先读 `oit_reveal`，在 `reveal >= 1.0` 的纯不透明像素早退，跳过 40 B/px 的 `oit_accum` / `oit_near` / `oit_layers[0..3]` 读取。
- **否决方案与实测回溯**：
  - **否决跨通道 `NativeVtSharedGrid`（v1 / v2 / v3）**：v1 在 `native_material_evaluate` 中同时跨采样保活 `NativeVtCoord` + `NativeVtSharedGrid` 及 per-follower phi-node（+38 VGPR）导致 Bistro/Sponza 虽降 `-0.35 ms`，但重型延迟 Pass 1（Warehouse）跨过 Turing 寄存器占用率悬崖回归 `+0.615 ms`（`5.960 → 6.575 ms`）；v2/v3 压缩至 4-VGPR `NativeVtSharedGrid` 后，因每个 follower 仍需携带 `if (use_grid) ... if (!fast_hit)` 查表菱形分支，Warehouse 仍慢 `+0.36–0.38 ms` 且 v3 丢掉 coord 共享后 Bistro/Sponza 收益归零。最终采用 **v6（8-VGPR 数据驱动 `NativeVtCoord` 共享 + `native_vt_lookup` 命中快路径 + 次级 mip `native_vt_lookup_cold` 减半内联体积）**，在 Sponza (`-7.8%`)、Bistro (`-3.6%`) 与 Warehouse（三档目标 Pass 合计全净胜）三场景全部取得稳健正收益。
  - **保留 `NativeTransparency` `shade` 全精度本地集群 LTC 光照**：拆解显示 Warehouse OIT `shade`（`1.00 ms`）中 14 盏矩形面光 LTC 占 `0.68 ms`，大气步进与材质占 `0.32 ms`；硬件 LTC LUT + 1-tap 3D `aerial_perspective` LUT 在不降低透明材质光照与大气物理精度的前提下将 OIT 整体压降 `-8.4% ~ -11.0%`。
- **验证与实测（`.local/validation/engine-p1-m3-2026-12-06/p1-m3-results.json`）**：
  - 静态与合同：`npm --prefix engine run build:test`、4 项点名 VT/OIT Node 契约测试 25/25 PASS、`npm run check:docs` PASS。
  - 真机 GPU Oracle（NVIDIA Turing 串行）：`transparency-m2-renderer`、`transparency-quality`、`transparency-fragment-feedback`、`transparency-working-set`、`virtual-texture-debug`、`streaming-vt-feedback`、`surface-weather-w7` 共 7/7 全 PASS。（注：`m2-surface-directional-vt` L202 与 `transparency-wboit` L249 属仓库既有历史断言漂移，与本模块无关。）
  - 多场景真实 GPU 对比（M2 → M3）：
    - Warehouse `720p@0.67×`：OIT `0.382 → 0.340 ms (-11.0%)`，Resolve `0.135 → 0.101 ms (-25.2%)`，目标 Pass 合计 `2.249 → 2.229 ms`；FSR3 闪烁 `mean=0.600, >4=1.24%, >12=0.22%` 零退化。
    - Warehouse `1080p@0.67×`：OIT `0.694 → 0.637 ms (-8.2%)`，Resolve `0.279 → 0.210 ms (-24.7%)`，目标 Pass 合计 `4.197 → 4.142 ms`。
    - Warehouse `1080p@1.00×`：OIT `1.271 → 1.164 ms (-8.4%)`，Resolve `0.594 → 0.442 ms (-25.6%)`，目标 Pass 合计 `8.015 → 7.982 ms`。
    - Bistro `1080p@1.00×`：Pass 1 `5.421 → 5.226 ms (-3.6%)`，整帧 `9.644 → 9.530 ms`，显存 `536.6 → 503.6 MiB (-33.0 MiB)`；`0.67×` Pass 1 `2.478 → 2.391 ms (-3.5%)`。
    - Sponza `1080p@1.00×`：Pass 1 `4.309 → 3.972 ms (-7.8%)`；`0.67×` Pass 1 `2.134 → 1.972 ms (-7.6%)`，整帧 `9.523 → 8.978 ms (-5.7%)`。
    - Warehouse / Bistro / Sponza 1080p 截屏目视检查像素完好（含 Warehouse 半透明 IBC 储罐与天窗玻璃、地面反射及纸箱纹理），0 报错。
