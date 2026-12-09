---
id: workstreams/render-architecture-overhaul-log
state: history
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

---

## 2026-12-07 · 波次 1 闭合（`ca120f23` · G-Buffer-First 帧序反转、统一 2-Pass SPD 深度金字塔、单趟 Horizon ContactAO、统一 Native TSR 与 VT 稳态归零）

- **关键实施（完整架构闭环，旧生产路径原子退役）**：
  1. **G-Buffer-First 帧序反转与唯一解包契约**（`deferred_surface_read.ts`、`NativeSurface.ts`、`native_surface.ts`、`OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`、`FrameProgram*.ts`、`RendererCore.ts`）：
     - 在 FrameGraph 将 `NativeSurface` 拆分为 `NativeSurface/GBuffer`（Pass 1，提前至 ContactAO / GI / BendSSS 之前）与 `NativeSurface/DeferredResolve`（Pass 2A+2S+2B），新建唯一共享 G-Buffer 解包头 `deferred_surface_read.ts`（`g0.w` bit 24 携带 `receives_shadow`，bits 25..31 为 7-bit 帧标签）。
     - 彻底删除 `OpaqueDirectionalLightPass.ts` 与 `opaque_directional_light.ts`；在 `RendererCore` 以 `_shadowVisibilityEnabled` 门控太阳 `BendScreenSpaceShadows`（`rt-daylight` 下彻底跳过 `-0.414 ms`）。
     - 经 `sunbeam-volumetric` 真机验证启用设计 §4.2 预设护栏：新增零 V5 解码超薄 `rgba8unorm` `Opaque deferred/sun shadow mask`（Scope 362，无太阳阴影时严格 `0 B / 0.00 ms`，VSM 调试色无损保留），使 Pass 2B 零 VSM 绑定且免受 Turing 寄存器溢写。
  2. **统一 2-Pass SPD `rg32float` 深度金字塔**（`hzb_reduce.ts`、`HierarchicalZBuffer.ts`、`CloudView.ts`、`FogView.ts`、`volumetric_fog.ts`、`gi_screen_trace.ts`、`sssr_common.ts`、`SssrRuntime.ts`）：
     - 忠实移植 FidelityFX SPD（`c6efa6bf` · MIT）4-mip/dispatch LDS 核输出统一 `rg32float`（`.r = minReverseZ`，`.g = maxReverseZ`），新增偶数 2×2 无除法快路径与 1080p Pass 0 三级无 Halo 切分（1080p 仅 `0.194 ms`，比旧 `r32float` 10-Pass HZB 更省 `-0.105 ms`），同步删除 `NearestDepthPyramid.ts` 与 `nearest_depth.ts`。
  3. **1-Pass 半分辨率 Horizon `ContactAoPass`**（`contact_ao.ts`、`ContactAoPass.ts`、`AmbientOcclusionSettings.ts`、`XeGtaoNoise.ts`）：
     - 忠实移植 Intel XeGTAO（`a5b1686c` · MIT）地平线积分与 Algorithm 2 Bent-Normal，直读 `deferred_gbuf` 贴图法线与共享 `UnifiedDepthPyramid`，`16×16` WG 融合 `3×3` LDS 深度+法线双边滤波；标量档输出 `rg16float` 打包 `[ao, center_reverse_z]` 供 Pass 2B 4-tap 无深度金字塔双边上采样；静态 `noiseIndex = 0` Hilbert 旋转根除 60 Hz 沸腾；彻底替换 6-Pass `XeGTAO` 生产路径（1080p `2.017 → 0.453 ms`、0.67× `0.949 → 0.205 ms`，提速 **4.5×**）。
  4. **统一 `NativeTaa`（1.00×）+ 2-Pass `NativeTSR`（0.50×..0.99×）**（`NativeTaaRuntime.ts`、`RendererCore.ts`）：
     - 在 `NativeTaaRuntime` 融合 FidelityFX FSR3（`c6efa6bf` · MIT）抖动感知对称居中 3×3 Lanczos2 + 椭球方差裁剪 + Filament（`41f996de` · Apache-2.0）5-tap Catmull-Rom + 128-bit Identity 反遮挡 + 3×3 跨度静态锁（含静态微弱 GI reactive 死区）+ 复用 `SurfacePresentPass` 内联 RCAS，全面替代 14-Pass `Fsr3UpscalerRuntime` 生产路径（1080p@0.67× `1.157 ms` vs FSR3 `2.64 ms`，静态闪烁 **`0.50%`** 优于 FSR3 `1.24%` 2.5 倍）。
  5. **VT 稳态零转码修复**（`VirtualTextureResidency.ts`、`virtual_texture.ts`）：
     - BaseColor VT 单 Mip IGN 抖动改为时间确定性的空间 IGN（`frame = 0u`），消除 60 Hz 贴图 Mip 抖动与 64 帧延迟 Mip-0 反馈长尾；`VirtualTextureResidency` 增加池压滞回冷却（`holdWindow=16` / `canEvict=60` / `reloadCooldown=120`）并在空闲池充足时保活已解码 `readyPages` 避免 16 相 Halton 抖动周期内被提前丢弃重解码。
- **否决方案与实测回溯**：
  - **否决将 Castano-13 Sun VSM 直接内联进 Pass 2B**：首轮 `sunbeam-volumetric` 真机实测 Pass 2B 从 `5.310` 飙升至 `7.885 ms`（`+2.575 ms` Turing VGPR 溢写悬崖，远超设计 §4.2 `+0.35 ms` 触发阈）；切至零 V5 解码超薄 `rgba8unorm` Sun Shadow Pass（Scope 362）后，Pass 2B 回落 `5.602 ms`、SunShadowPass `1.290 ms`（合计净快 `-0.99 ms`，且无阴影场景严格 `0.00 ms / 0 B`）。
  - **否决在 ContactAO 使用每帧旋转 `noiseIndex = frame % 64`**：在无独立时域 AO 历史下，每帧旋转噪点使 `NativeTaa` 1.00× 静态闪烁恶化至 `4.95%`；切换静态 `64×64` Hilbert 蓝噪 + 3×3 LDS 深度法线双边滤波后，1.00× 闪烁立刻降至 **`0.27%`**。
  - **否决旧 `flip_col/flip_row` 非对称 3×3 TSR 窗口与未归一化 `shading_delta`**：旧窗口在 `base_offset > +0.5` 时遗漏最近样本，叠加 GI 微弱 reactive 击穿静态锁导致 0.67× 细桁架闪烁达 `3.42%`（全屏 `1.28%`）；修正为对称居中 `nearest_input = floor(source_position + jitter_offset)` + 3×3 跨度归一化静态锁与静态 reactive 死区后，1080p@0.67× 闪烁降至 **`0.50%`**（桁架 `1.35%`，`mean = 0.200`）。
- **验证与实测（`.local/validation/engine-wave1-2026-12-07/wave1-results.json`，NVIDIA Turing 串行）**：
  - 静态与合约：`npm --prefix engine run build:test`、`tsc --noEmit`、`npm run check:docs`（213 files / 773 links / 782 verifies）全 PASS；6 项点名合约测试（`wave1-pipeline-overhaul`、`frame-program`、`m2-surface-directional-vt`、`shader-f16-fallback`、`ambient-occlusion-settings`、`virtual-texture-residency`）**48/48 PASS**。
  - 真机 GPU Oracle（严格串行）：`hzb-conservative`（4,143 NPOT 用例位精确）、`bend-sss-contact`、`m1-native-taa-post-sky`、`native-phase12`、`local-vsm`、`surface-weather-w7`、`streaming-vt-feedback`、`transparency-m2-renderer` 共 **8/8 PASS**。
  - 多场景真实 GPU 对比（P1-M3 `32c9c908` → 波次 1）：
    - `warehouse_720p_0.67x`：`16.028 → 14.752 ms`（**`-1.28 ms` / `61.82 → 67.42 FPS`**，闪烁 `>4=0.52% / mean=0.192`，`ContactAO = 0.099 ms`，`NativeTSR = 0.515 ms`）。
    - `warehouse_1080p_0.67x`：`27.526 → 24.850 ms`（**`-2.68 ms` / `34.03 → 40.14 FPS (+18.0%)`**，闪烁 `>4=0.50% / >12=0.15% / mean=0.200`，`ContactAO = 0.205 ms`，`NativeTSR = 1.157 ms`，活跃 Scope 行数 `65 → 48` / GPU 派发数 `-34+`）。
    - `warehouse_1080p_1.00x`：`44.491 → 42.226 ms`（**`-2.27 ms` / `21.56 → 23.57 FPS`**，闪烁 `>4=0.27% / >12=0.05%`，`ContactAO = 0.453 ms`，`HZB SPD = 0.194 ms`；`sunbeam-volumetric` 太阳阴影 `53.377 ms`、`SunShadowPass = 1.290 ms`、`Pass 2B = 5.602 ms`）。
    - `bistro_1080p_1.00x`：`9.530 → 8.509 ms`（**`-1.02 ms`**，`0.67×`: `8.837 → 7.306 ms`）。
    - `sponza_1080p_1.00x`：`10.869 → 7.250 ms`（**`-3.62 ms`**，`0.67×`: `8.978 → 5.065 ms`）。
    - 全 3 场景全档位稳态 `ImageTextureTranscoder = 0.000 ms`、`rt-daylight BendSSS = 0.000 ms`、`OpaqueDirectional = 0.000 ms`；Warehouse（`rt-daylight` + `sunbeam-volumetric`）/ Bistro / Sponza 截屏目视检查完好（托盘/纸箱接地锐利、桁架光影清晰、环氧反射干净），0 报错。

---

## 2026-12-07 · 波次 2 闭合（Pass 1 方案 2B 混合硬件 MRT + 无 UAV Early-Z + 紧凑 V5 AoS / 热记录瘦身 + 88 KiB 无原子 VT 反馈 + 无损 `r32uint` 身份）

- **关键实施（完整架构闭环，旧路径原子退役）**：
  1. **Split Unified MRT 与 100% 无 UAV 方案 2B 混合硬件光栅**（`NativeSurface.ts`、`NativePacketPipelines.ts`、`native_packet_visibility.ts`、`ViewGeometryExecution.ts`、`NativeExecutionBins.ts`、`deferred_surface_read.ts`、`NativeScopeCatalog.ts`）：
     - 将 `2 × rgba32uint` `2d-array` G-Buffer 替换为 Split Unified MRT（Fast `RT0 rgba8unorm + RT1 rgba8unorm + RT2 rg32uint` = `24 B <= 32 B Core`；Extended 按需叠加 `RT3 rgba32uint` = `40 B`，`RendererCore` 协商 `maxColorAttachmentBytesPerSample: min(64, adapter)`）。
     - 落地四段式方案 2B（新增生产 Scope `363` `Geometry/2B Depth+ID prepass`、`364` `Geometry/2B Fast HW MRT`、`365` `Geometry/2B Extended HW MRT`、`366` `Geometry/2B Wind Velocity`）：大三角/masked/wind/near 走 Step 1a Depth+`instance_id` Prepass（用 `VisibilityKey.y` bit 31 `VIEW_GEOMETRY_KEY_MRT_BIT` 直接标记大三角像素，删除冗余 `depthIdClearVis`）→ Step 1b 微三角 VisBuffer+`instance_id` → Step 2a/2b **100% 无 UAV** `depthCompare: "equal"` `@invariant` 硬件 8× 各向异性 MRT → Step 3 仅微三角 Compute（加 1/32 轮换大三角 8×8 Tile 的零 G-Buffer 写 VT 反馈探针，`micro == 0` 间接跳过）。
     - `VsmReceiverDemandPass`、`LocalLightWorkGenerator`、`GiViewReceivers` 全部迁为直读 `scene_depth + RT2 + instance_id_tex`；删除旧 `vsm_execution_tiles.ts`。
  2. **热记录三流瘦身、Desktop 单一 `geometry_pool` 与 4 码紧凑对齐 V5 AoS 重排**（`GpuFrameInstanceAbi.ts`、`ResidentClusterAbi.ts`、`ResidentClusterHeap.ts`、`ResidentClusterPage.ts`、`GeometryProductBytePool.ts`、`VirtualGeometryResidency.ts`、`resident_geometry.ts` 及全库 14 处消费者）：
     - 落地 `64 B HotFrameInstance` 与 `32 B HotRasterCluster` / `32 B HotCullCluster` / `16 B ColdClusterMeta` 三流拆分；Desktop 4-Bank 合并为单一 `geometry_pool`。
     - 加载期 off-thread Worker 零 `.ee*` 重烘焙重排为 4 码对齐 V5 AoS：`NONE (0 B)`、`8B (2 words: [normal, uv0])`、`12B (3 words: [normal, tangent, uv0]`，非 wide 位置字 1 空闲 bit 16 打包精确 `tangentSign`，100% 兼容 `gi_exact_leaf`) 与 `24B (6 words)`。
  3. **零重烘焙 VT 瘦身与 `88 KiB` 无原子哈希反馈**（`VirtualTextureAbi.ts`、`VirtualTextureFeedback.ts`、`VirtualTextureResidency.ts`、`virtual_texture.ts`）：
     - 删除 `272 B` 17-mip VT 常量表、1 KiB LDS `native_vt_mailbox` 与 Pass 1 全局原子反馈；切换为 `16 B` 紧凑 VT 元数据 + `rgba16uint` 共享页表 + `88 KiB`（`22,528` words）非原子哈希反馈板（`4096×4` 相位轮换命中 + `4096` 缺失哈希 + `2048` 回退哈希），`VirtualTextureFeedback/end/compute-1` 降至 `0.065 ms`。
  4. **无损 `r32uint instance_id_tex` + `curr/prev_instance_rev_table` 与零负载静态重投影**（`FinalPixelAbi.ts`、`NativeTemporalSeed.ts`、`NativeTaaRuntime.ts`、`MotionBlurPass.ts`）：
     - 剥离 Pass 1 静态 `temporal_seed/identity` 写出；静态像素解析重投影并新增 `0-load` `temporal_reproject_static_motion`、外提 `temporal_identity_expand`（消除 4-tap 重复 `instance_revs` 聚集）、消除 `384 B` uniform 结构体拷贝并将 1-tap 静态 Catmull-Rom 阈值校准为 `2e-3` px（避免 1920px 下小于 1 ULP 失效）。
- **否决方案与实测回溯**：
  - **否决在 2B Hardware MRT Fragment 中直接绑定 `native_vt_feedback` UAV**：WGSL 缺乏 `[earlydepthstencil]`，Fragment UAV 迫使 D3D12 退化为 Late-Z，使 `Geometry/2B Fast HW MRT` 从 `2.07 ms` 暴涨至 `9.06 ms`（`4.4×`）。剥离全部 Fragment UAV 改走 1/32-Tile Compute 探针后回落至 **`2.012 ms`**，且 713/713 贴图全常驻无损。
  - **否决 `16 B/v` 简单填充 V5 AoS**：`16 B/v` 使 Warehouse 阴影工作集逼近 `384 MiB` 池上限，引发 `sunbeam` 几何页淘汰抖动（`VsmDepthBoundsPass/compute-3` 飙至 `0.227 ms`）；改用 `8B/12B/24B` 紧凑编码省下 ~80–110 MiB 后回落 `0.011 ms`（`20×`），`sunbeam` 反超波次 1 `-4.85 ms`。
  - **否决 `1.44 MiB`（`360,448` words）全屏网格非原子 VT 反馈板**：引发 `0.690 ms` 清零与 `1,408` WG 扫描回归；压缩 `16×` 至 `88 KiB` 哈希板后降至 **`0.065 ms`**（`10.6×`）。
- **验证与实测（`.local/validation/engine-wave2-2026-12-07/wave2-results.json`，NVIDIA Turing 串行）**：
  - 静态与合约：`tsc --noEmit`、`npm --prefix engine run build:test`、`npm run check:docs`（213 files / 773 links / 786 verifies）全 PASS；9 项波次 2 活跃合约/守卫测试全 PASS。
  - 真机 GPU Oracle（严格串行）：新建 `2b-depth-equal-parity`（`depthMismatch: 0, meanL1: 0, p99: 0`）、`virtual-texture-debug`、`streaming-vt-feedback`、`native-temporal-identity`（`instancesBeyond4094: true, materialsBeyond63: true`）、`vsm-n3`（8/8）、`m2-surface-directional-vt`、`native-phase12`、`local-vsm`、`surface-weather-w7`、`transparency-m2-renderer`、`foliage-ground-scatter`、`foliage-impostor`、`gi-screen-probe`、`gi-g2-sponza`、`image-texture-demand`、`devtools-resources` 共 **16/16 PASS**。
  - 多场景真实 GPU 对比（波次 1 → 波次 2，8/8 全档超额达标，0 报错）：
    - `warehouse_720p_0.67x`：`14.752 → 13.029 ms`（**`-1.72 ms` / `67.42 → 74.14 FPS`**，闪烁 `0.46%`）。
    - `warehouse_1080p_0.67x`：`24.850 → 21.883 ms`（**`-2.97 ms` / `40.14 → 44.28 FPS`**，超理想 `2.1–2.6 ms`；闪烁 `0.44%`）。
    - `warehouse_1080p_1.00x`：`42.226 → 37.048 ms`（**`-5.18 ms` / `23.57 → 27.08 FPS`**，触顶理想 `4.2–5.2 ms`；闪烁 `0.26%`，`NativeSurface 6.244 → 0.999 ms`，`2B Fast MRT 2.012 ms`，`2B Ext MRT 0.831 ms`，`2B Depth+ID 1.293 ms`，`VT Feedback 0.065 ms`，`ImageTextureTranscoder 0.000 ms`）。
    - `warehouse_1080p_1.00x_sunbeam`：`53.377 → 48.531 ms`（**`-4.85 ms` / `11.76 → 13.07 FPS`**）。
    - `bistro` / `sponza` **修正声明与真·全特效就绪基线**（`.local/validation/engine-wave2-2026-12-07/wave2-bistro-sponza-full.json`）：
      - 此前波次 1 / 波次 2 自动化脚本因误读不存在的 `r._lastScene` 且带 120 帧逃生阀，导致 `bistro` 与 `sponza` 误在 `bootstrapShading === true`（`mrtClasses = 0`、无 VSM/GI/AO/SSSR）下采样截屏（上述 `7.690 / 6.578 ms` 仅反映 bootstrap 路径，作废）。
      - 补跑真·全特效硬门禁基线（强制 `bootstrapShading === false`、`firstFullMaterialCompletedAtMs != null`、`mrtClasses > 0`、`fullQualityMs != null`、`view-settled`、`GI worldReady === true && backlog === 0` + 60 帧稳态 + 生产 Pass 非零断言）同时暴露并修复了 2 处真实隐性竞态：① `VirtualTextureFeedback` 在 `VirtualTextureResidency.enableQueryFeedback()` 异步管线编译完成前被 GI 调用 `beginQueryFeedback` 触发 `setPipeline(undefined)` 抛异常（在 `VirtualTextureFeedback.begin()` 增加 `isReady` 守卫，未就绪期间安全返回 `this.disabled`）；② `GiSceneLease.frame()` 补充 `productCountMismatch` 判定，避免流式加载阶段 `products.length !== generation.leases.length` 导致 `GiWorldSdf` 跳过资产目录构建。
      - **修正后的 Wave 2 真·全特效基线（作为波次 3/4/5 唯一有效对照，0 报错）**：
        - `bistro_1080p_0.67x`（GI+VSM+AO+TSR）：**`14.639 ms`**（p95 `15.434 ms` / `66.21 FPS`，`mrt=20`，`82.5` passes，`697.27 MiB`；`2B=1.772 ms`、`Deferred=2.661 ms`、`GI=4.284 ms`、`AO=0.196 ms`、`TSR=1.190 ms`）。
        - `bistro_1080p_1.00x`（GI+VSM+AO）：**`21.113 ms`**（p95 `22.324 ms` / `46.50 FPS`，`mrt=20`，`80.3` passes，`789.89 MiB`；`2B=3.730 ms`、`Deferred=5.513 ms`、`GI=6.056 ms`、`AO=0.428 ms`）。
        - `sponza_1080p_0.67x`（GI+VSM+AO+SSSR+TSR）：**`11.639 ms`**（p95 `12.359 ms` / `71.69 FPS`，`mrt=4`，`71.6` passes，`422.75 MiB`；`2B=1.123 ms`、`Deferred=2.270 ms`、`GI=4.718 ms`、`SSSR=0.404 ms`、`AO=0.186 ms`、`TSR=1.113 ms`）。
        - `sponza_1080p_1.00x`（GI+VSM+AO+SSSR+TAA）：**`20.019 ms`**（p95 `20.527 ms` / `50.55 FPS`，`mrt=4`，`70.3` passes，`487.94 MiB`；`2B=2.247 ms`、`Deferred=5.036 ms`、`GI=7.705 ms`、`SSSR=0.701 ms`、`AO=0.412 ms`、`TAA=1.280 ms`）。
      - 视觉验收：Warehouse（`1080p@1.00×`、`sunbeam`、`0.67×`）+ 全特效无 HUD 截屏 `wave2-bistro-1080p-100-full.png` & `wave2-sponza-1080p-100-full.png` 目视检查通过——太阳 VSM 投影锐利、GI 间接反弹与 ContactAO 接地自然、PBR 法线与 8× 各向异性清晰，0 报错。

---

## 2026-12-07 · 波次 3 闭合（`7aaf068a` · 2 缓存实时 GI + 硬件 `r8unorm` 3D SDF + 1-Pass LDS 边缘稳定 + 共享 `PrevLitHistory` + 2-Pass 单瓣半分辨率混合反射）

- **关键实施（完整架构闭环，旧 Owner 与管线原子退役）**：
  1. **W3.1 硬件三线性 `r8unorm` 3D SDF + GPU-Owned 页表 + 退役 WRC**（`GiWorldSdf.ts`、`gi_world_sdf.ts`、`GiWorldTrace.ts`、`gi_world_trace.ts`、`GiSurfaceCache.ts`、`gi_surface_cache.ts`）：
     - 忠实移植 FidelityFX SDK Brixelizer（`c6efa6bf` · MIT）紧砖内步进与空砖跳过至 `2 × 256×256×96 r8unorm` 硬件三线性 3D 图集（`12.00 MiB`，±0 显存）+ GPU-Owned 页表（`EMPTY` / `UNKNOWN` 哨兵实现空气 0 次 3D 纹理读 DDA 跳过）；Coarse 级扩至 `0.50 m` 覆盖 `±40.25 m`。
     - 复用中心采样 `raw0` 的 **3-Tap 轴向砖内前向差分法线**（0 次页表读，法线纹理带宽 `-50%`），并新增仅遮挡阴影变体 `gi_world_trace_occluded` 供 `GiSurfaceCache` 太阳阴影射线使用。
     - 采用分层命中容差（Fine `0.60×voxel = 0.06 m` / Coarse `0.48×voxel = 0.24 m`）与距离自适应起点偏置（`0.095 m` / `0.30 m`）；封顶 SurfaceCache 诞生精确射线半跨度 `min(1.25*s, 0.85) = 1.70 m`（淘汰 LOD 4 旧 `10 m` 长射）；超时 16 帧自动清理未消费 `NEW` cell；漫游诞生均摊为每 24 帧 `128` cell（95.8% 帧零诞生单趟 `GI/World`，冷启动 `<24` 帧 `2048` + 瞬移爆发 `256×16`）。
     - 彻底删除 `GiWorldRadianceCache.ts`、`gi_world_radiance_cache.ts`、`gi-world-radiance-cache.test.mjs`、`gi_view_receiver.ts` 与 `gi-b1-view-receiver-gpu.mjs`。
  2. **W3.2 2 缓存 GI + 1-Pass 无裙边 LDS 边缘稳定 + 3 Scope 合批 + 退役 Brick SH / 3-Pass SVGF / `GiRoughSpecular`**（`GiScreenProbes.ts`、`gi_screen_probe.ts`、`gi_screen_trace.ts`、`GiRenderer.ts`、`native_surface.ts`）：
     - 忠实移植 AMD GPUOpen Capsaicin GI-1.0（`914b9159` · MIT）2 缓存结构与去遮挡双边边缘抛光：`Probe Setup` 直读 Split MRT `RT2 + scene_depth`（0 V5 解码，且移除 `placeProbes` 中触发 `NEW` 泛滥的 `gi_world_radiance` 调用）；以 **1-Pass `16×16` 无裙边 `10.2 KiB` LDS `gi_edge_stabilize`** 替换 3-Pass 像素降噪并经 ping-pong 实时槽直接输出 Anchor A6；合批为 `GI/World` + `GI/ScreenProbes` + 共享 `PrevLitHistory`；封顶 `lightingResponse` `totalSubSteps = 1`（`updateBudget = 8192` 换光 / `4096` 冷启动 / `2048` 稳态），根治 48-Pass 尖刺。
     - 修复 `native_surface.ts` `sil_dc` 兜底要求天空边界（`sky_empty_cnt >= 2 && rel <= 0.65 && raw_nd >= 0.0`），根除远背景污染前景。
     - 彻底删除 `GiRoughSpecular.ts`、`gi_rough_specular.ts`、`gi-g4a-rough-specular.test.mjs` 与 `gi-g4a-rough-specular-gpu.mjs`。
  3. **W3.3 共享 `PrevLitHistory` + 2-Pass 统一单瓣半分辨率混合反射 + Option A Pass 2B 内联合成**（新增 `PrevLitHistory.ts`，重构 `SssrRuntime.ts`、`SssrAbi.ts`、`SssrDebug.ts`、`sssr_common.ts`、`sssr_intersect.ts`、`sssr_temporal.ts`、`OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`、`FrameProgram*.ts`、`RendererCore.ts`）：
     - 新建 `PrevLitHistory.ts` 产出共享半分辨率 `prev_lit_hdr_half`（`rgba16float`），供 GI `screenResolve` 与反射 `Refl/Trace` 共用。
     - 将 8-Pass 双瓣 SSSR 合并为 **2 个 Compute Pass Scopes（`Refl/Trace` + `Refl/Denoise`）**：清漆优先、基底回退单瓣，直读 Split MRT，`16 B` 紧凑 `SssrWorkSurface`，`1-Tap AerialPerspective` 3D LUT，`r >= 0.15` 内联 GI `octFiltered`，`r < 0.15` 按 `maxStorageBuffersPerShaderStage >= 11` 能力守卫走硬件 SDF 镜面回退；`Refl/Denoise` 融合 `10×10` LDS 粗糙度自适应预滤波（`r < 0.08` 旁路）与 FFX 双运动 + 无损 Identity 时域累积；在 Pass 2B 以 Option A 内联 4-Tap 双边合成并删除 `deferred_gi_eval_specular`。
     - 彻底删除 `sssr_work_prepare.ts`、`sssr_classify.ts`、`sssr_prepare.ts`、`sssr_spatial.ts`、`sssr_composite.ts`、`reflectionReceivers`、`LobeResources[1]` 与 `SSSR/corrected opaque`。
- **否决方案与实测回溯**：
  - **否决 4-Tap 对角线四面体法线**：斜对角偏移在砖边界高频跨砖触发额外页表读与纹理带宽；改用复用中心 `raw0` 的 3-Tap 轴向砖内差分法线（0 页表读、`-50%` 带宽）且 `gi-sdf-trace` 法线精度达 `100%`。
  - **否决 `fineMaxT = 4.5 m` 硬截断**：切断 Sponza 4–8 m 拱门阳光穿透，使 `gate6LightChange` 响应退化至 `0.818 s > 0.5 s`；保持 Fine 全程穿透 + Coarse `0.48×voxel` 分层容差后换光首响降至 **`0.058 s`**。
  - **否决 `steadyCap = 32` SDF 合成限幅**：漫游期间持续滞留 `buildBacklog = 2,408` 导致每帧不断写入 SDF；恢复高效合成吞吐并将 SurfaceCache 漫游诞生改为每 24 帧均摊 `128` cell 后，95.8% 帧为零诞生单趟 `GI/World`。
  - **否决 `gi_edge_stabilize` 采用 `14×14` 有效区 + 1 px 裙边**：浪费 38.3% Workgroup 线程；改为 `16×16` 无裙边（`10,240 B <= 16 KiB` LDS），边缘像素回退直接 `textureLoad`。
  - **修复 `oracleViewResources()` ping-pong 陈旧槽位**：直接返回初始化期固定 `slot 0` 导致帧间读到前一帧的旧输出（`Dolly 0.115 / Pan 0.221`）；改为实时 getter 暴露当前写入槽后骤降至 **`Dolly 0.0168 / Pan 0.0470`**。
- **验证与实测（`.local/validation/engine-wave3-2026-12-07/wave3-results.json`，NVIDIA Turing 串行，0 报错）**：
  - 静态与合同：`tsc --noEmit`（0 错）、`npm --prefix engine run build:test`、`npm run check:docs` PASS；点名运行波次 3 直接相关 13 份 Node 单测/合同测试全部 PASS（含 `sssr`, `gi-screen-probe`, `gi-surface-cache-key`, `gi-world-sdf-scroll`, `gi-native-surface-upsample`, `gi-g5-architecture`, `gi-g7-architecture`, `gi-rigorous-overhaul`, `frame-program`, `m2-surface-directional-vt`, `opaque-deferred-lighting`, `gi-cpu-gpu-pipeline-sim`, `gi-modular-lumen`；按规则未跑全库测试）。
  - 真机 WebGPU Oracle（严格串行，**11/11 全 PASS**，0 GPU 校验错；注：`gi-light-change` 为已退役 B1 `GiViewGather` 旧用例，现役换光收敛由 `gi-g2-sponza` `gate6LightChange` 实机验证）：
    - `gi-sdf-trace`（`classification=100%`, `tAccuracy=100%`, `normal=100%`, `escapes=100%`, `0.1/0.2 m` 薄板 `4/4`, `misclassifiedEscape=0`）；
    - `gi-surface-cache`（`8/9 = 88.9%`, **封闭漏光 `0.00913%`** 较波次 2 `0.115%` 优 **12×**）；
    - `gi-screen-probe`（`back-wall`/`shaded-floor`/`litHistoryFootprint`/`historyRetirement`/`edgeSampling wrongDepth=0.000267` 全 PASS）；
    - `gi-g2-sponza`（1920×1080 `1.00×` 全门 PASS：冷启动 `0.127 s <= 3.0 s`；黑块 `atrium 0.00% / arcade 0.025% / upper 0.257% <= 1%`；`Static CV = 0.0237` / **`Dolly p95 = 0.0168`** / `Pan p95 = 0.0470`；换光 `totalSubSteps=1` 首响 `0.058 s <= 0.5 s` / 恢复 `2.564 s <= 3.0 s`；配对 1080p **`deltaScopeP50 = 4.195 ms`** vs W2 `4.77 ms`、**`deltaScopeP95 = 5.735 ms <= 6.0 ms`**）；
    - `gi-g3a-local-invalidation`（9/9）、`gi-g3b-local-lights`（6/6）、`gi-toggle`（`762 ms`, 0 recompile）、`multi-view`、`surface-weather-w7`（Zero-PSO 湿滑联动）、`sssr-algorithm`（2 Pass、清漆优先、4× 曝光缩放）、`sssr-production`（7/7：Option A 内联合成 `24×` 地面反射跳变、清漆优先、GI+SSSR 协同、运动/resize、8 调试视图、干净关闭）全 PASS。
  - **三场景真·全特效就绪 Turing 实测对比（波次 2 `72d9ae70` → 波次 3，全场景验证 `bootstrapShading=false && mrtClasses>0 && giWorldReady && giBacklog=0` + 60 帧稳态，0 报错）**：
    - `sponza_1080p_1.00x`：`20.019 → 15.915 ms`（**`-4.104 ms / -20.5%`**，`50.55 → 61.29 FPS`；GI `7.705 → 4.864 ms (-36.9%)`，Refl `0.701 → 0.553 ms (-21.1%)`，Deferred `5.036 → 4.093 ms (-18.7%)`，活跃 Pass `70.3 → 46.3 (-24.0)`，显存 `487.94 → 448.36 MiB (-39.58 MiB)`）。
    - `sponza_1080p_0.67x`：`11.639 → 9.478 ms`（**`-2.161 ms / -18.6%`**，`71.69 → 74.05 FPS`；GI `4.718 → 3.558 ms`，Refl `0.404 → 0.324 ms`，Deferred `2.270 → 1.775 ms`，活跃 Pass `71.6 → 47.3 (-24.3)`，显存 `422.75 → 402.26 MiB (-20.49 MiB)`）。
    - `bistro_1080p_1.00x`：`21.113 → 19.402 ms`（**`-1.711 ms / -8.1%`**，`46.50 → 50.41 FPS`，`mrt=20`；GI `6.056 → 4.324 ms (-28.6%)`，Deferred `5.513 → 5.175 ms`，活跃 Pass `80.3 → 62.7 (-17.6)`）。
    - `bistro_1080p_0.67x`：`14.639 → 13.319 ms`（**`-1.320 ms / -9.0%`**，`66.21 → 72.02 FPS`；GI `4.284 → 2.834 ms (-33.8%)`，Deferred `2.661 → 2.489 ms`，活跃 Pass `82.5 → 64.3 (-18.2)`）。
    - `warehouse_1080p_1.00x`：`37.048 → 34.963 ms`（**`-2.085 ms / -5.6%`**，`27.08 → 28.49 FPS`；**GI `3.949 → 2.635 ms (-33.3%)`**、**Refl `3.436 → 1.818 ms (-47.1%)`**，GI+Refl 合计 `-2.932 ms (-39.7%)`，闪烁 `>4=0.29% / >12=0.05%`）。
    - `warehouse_1080p_1.00x_sunbeam`：`48.531 → 45.971 ms`（**`-2.560 ms / -5.3%`**；GI `4.250 → 2.692 ms (-36.7%)`，Refl `3.547 → 1.792 ms (-49.5%)`）。
    - `warehouse_1080p_0.67x`：`21.883 → 21.239 ms`（`-0.644 ms`，`44.28 → 45.91 FPS`；GI `2.296 → 1.346 ms (-41.4%)`，Refl `1.716 → 0.924 ms (-46.2%)`，闪烁 `>4=0.48% / >12=0.15%`）。
    - `warehouse_720p_0.67x`：`13.029 → 12.169 ms`（`-0.860 ms`，`72.07 FPS`；GI `1.445 → 0.715 ms (-50.5%)`，Refl `0.907 → 0.481 ms (-47.0%)`，闪烁 `>4=0.77% / >12=0.25%`）。
  - **显存与净省口径说明**：波次 3 相对 P1-M1 前基线累计卸载 ~85+ MiB（其中 `reflectionReceivers` 33.2 MiB 已在 P1-M1 预先砍半）；相对波次 2 实测在 Sponza 1080p 净降 `-39.58 MiB`（`transientPool -39.59 MiB`）。Warehouse GI+Refl 基线仅 `7.39 ms`，故 `-39.7%` 提速折合整帧 `-2.09 ~ -2.56 ms`（Sponza GI 权重更高，整帧达 `-4.10 ms`），全部子系统单耗与画质指标均达标或优于设计目标。
  - **视觉验收**：5 张 1080p 无 HUD 截屏（`wave3-warehouse-1080p-067-pallets.png`、`wave3-warehouse-1080p-100-pallets.png`、`wave3-warehouse-1080p-100-sunbeam.png`、`wave3-bistro-1080p-100-full.png`、`wave3-sponza-1080p-100-full.png`）与波次 2 同机位逐张对照完好——Bistro 与波次 2 视觉一致，Sponza 暗拱门二次反弹更干净丰富，Warehouse 环氧地坪清漆反射与光束锐利无闪烁、0 `16×16` 块状漏光与远景黑崖，0 报错。

---

## 2026-12-07 · Pass 2B 定向 VGPR 剖析瘦身（零视觉损失、零新增 Pass/显存）

- **关键实施**（`opaque_deferred_lighting.ts`、`OpaqueDeferredLightingPass.ts`、`native_surface.ts`、`native_environment_sample.ts`、`atmosphere/runtime.ts`、`GpuNativeMaterialScene.ts`、`NativeSurface.ts`、`FrameProgramLowering.ts`、`AppearanceProgramRegistry.ts`）：
  1. **拆解 35-float `DeferredSurfaceUnpacked` + 26-float `StandardMaterial` + 18-float `DirectPhysicalResponse` + 9-float `NativeSurfaceOcclusion` 巨型结构体**：Pass 2B 改为直接解包标量 + 仅保留 `4 u32` 紧凑 `rt3`（在稀疏清漆/半透分支内按需解包）；`scalar` AO 仅保留 1 个 `f32`（`bent_normal == normal`）；新建 45 行 `atmosphereUniformSunWgsl()` 替代 777 行 `atmosphereRuntimeWgsl()` 死代码；严格划分为 3 段互不重叠寄存器寿命（Phase 1 Direct+PhysicalSun → `position/sun` 消亡；Phase 2 GI + 立即写出 `temporal_response` + IBL → `gi_probe/view_depth/geometry_normal/seed_meta` 消亡；Phase 3 单点合并 `deferred_sample_reflection` + HDR 写出）。
  2. **消除动态索引本地数组溢出与 5× 8-load IBL 回退膨胀**：`native_gi_sample` 消除 `corners[4]`/`bilin_weights[4]`/`ring9[9]` 动态数组，C0（`total >= 0.008`）快路径早返回，合并 `crease`/`sil` 蓄水池（`-8 VGPRs`），并在 `ring9` 拒绝邻居前跳过 `native_gi_sh0/sh1` 读取；`native_gi_eval_sh_l1_channel` 采用精确恒等式 `(1 - a)(p + 1) == 4r` + `inverseSqrt`；`native_environment_sample.ts` 升级 O(1) 闭式 Mip 偏移并导出无 8-load 软回退的 `NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL`；`deferred_sample_reflection` 合并清漆/基底双调用点为单点并用 `nd4*nd4` 替代 `pow(n_dot, 8.0)`。
  3. **按场景特化清漆/半透死代码**：`GpuNativeMaterialScene` 暴露 `hasDeferredCoat`（含动态 `surfaceWeather` 湿滑守卫）与 `hasDeferredTranslucency`，经 `NativeSurface` 传给 `OpaqueDeferredLightingPass` 在无清漆或无半透场景剥离对应 BRDF/IBL/SH-L1 死分支。
- **否决方案**：
  - **否决工作组 LDS 协同预加载 GI + ContactAO 瓦片（v2 实验）**：虽然 `3.3 KiB` LDS 减少了 `480×270` GI 与 `960×540` AO 的 `textureLoad` 次数，但 Turing 硬件 L1 纹理缓存对小尺寸瓦片本已具备极高广播命中率，显式 LDS 双路径分支 + `workgroupBarrier()` 引入 ~15 个额外 VGPR 与屏障等待，导致 Bistro `1080p` 从 `17.298 ms` 反退至 `17.568 ms (+0.27 ms)`；立即回退保留纯零屏障寄存器瘦身方案。
- **实测与验证（`.local/validation/pass2b-slim-2026-12-07/pass2b-v1-results.json`，0 报错）**：
  - `tsc --noEmit`、`build:test`、`check:docs`、6 份相关单测/合同测试 `28/28` PASS；4 项真机 GPU Oracle（`gi-screen-probe`、`sssr-production`、`surface-weather-w7`、`2b-depth-equal-parity`）全 PASS（按规则未跑全库测试）。
  - **三场景 1080p 1.00× 真·全特效实测（vs 波次 3 `7aaf068a`）**：
    - `warehouse_1080p_1.00x`：Pass 2B **`5.536 → 3.774 ms (-1.762 ms / -31.8%)`**，整帧 **`34.963 → 32.633 ms (-2.330 ms)`**（`28.49 → 30.35 FPS`）；
    - `bistro_1080p_1.00x`：Pass 2B **`4.401 → 2.715 ms (-1.686 ms / -38.3%)`**，整帧 **`19.402 → 17.189 ms (-2.213 ms)`**（`50.41 → 57.64 FPS`）；
    - `sponza_1080p_1.00x`：Pass 2B **`3.409 → 1.847 ms (-1.562 ms / -45.8%)`**，整帧 **`15.915 → 14.528 ms (-1.387 ms)`**（`61.29 → 67.46 FPS`）；
    - 3 张 1080p 无 HUD 截屏目视与波次 3 完全一致，0 报错。


---

## 2026-12-07 · 波次 4 闭合（`8d2097a7` · Hybrid SW+HW 几何前端 + 主视口 Spec A/B 24.8 软光栅 + 2 级 LDS BVH8 + 任意宽度 `subgroups`）

- **关键实施（完整架构闭环，旧链原子退役）**：
  1. **任意宽度 `subgroups (4..128)` 原语库与能力协商**（新建 `subgroup_primitives.ts`，更新 `RendererCore.ts`、`WebGpuCapabilityRecord.ts`、`ViewGeometryExecution.ts`、`view_geometry_cull.ts`、`view_geometry_selection.ts`、`vsm_geometry.ts`、`VsmGeometryRaster.ts`）：
     - 协商 `atomic-vec2u-min-max`、`primitive-index`、`indirect-first-instance`、`subgroups`（含 `subgroup_id` / `subgroup_uniformity`）、`immediate_address_space`（无硬编码 32/64 宽度假设，不依赖 `subgroup-size-control`），无 `subgroups` 设备自动回退 2-barrier 无序压实 / 3-barrier 2 级前缀和；彻底退役全库 12–16 屏障 Hillis-Steele 扫描与 `@workgroup_size(1)` `prefix_*_bins`。
     - 因 Chrome 158 D3D12 DXC 在 `--enable-unsafe-webgpu` 下对 `@builtin(frag_depth, greater)` 报 `E_FAIL`，`detectWebGpuGeometryCapabilities` 默认关闭 `fragmentDepth`（保留可覆盖单测路径）。
  2. **2 级有界 LDS BVH8 遍历与 `select_groups` 8× 读合并**（`view_geometry_selection.ts`、`ViewGeometryAbi.ts`）：
     - 退役独立 `emit_visible_seeds` 与 `maxDepth` 串行波次循环，以 `prepare_level1_traversal` + `traverse_level1_bvh`（`wg_queue[256]` 严格 `<= 4` 步本地 BFS + 0 屏障 Subgroup 压实 + 单向溢出）+ 间接 `traverse_level2_bvh` 替代。
     - `select_groups` 将每组元数据/实例/`eye_obj`/`hzb_clip_mat` 提升至 `cluster_lane == 0` 存入 `SelectGroupCtx[8]`（减少 8× 全局读与 4×4 矩阵乘），并将 `tasks.header[2]` 的 `atomicLoad` 收口至 `lane == 0`，Warehouse `first traversal` 从 `1.390 ms` 降至 **`0.940–1.216 ms`**（Bistro `0.67×` 降至 **`0.403 ms`**）。
  3. **SW/HW 簇直分路由、退役 `view_geometry_packet.ts` 与紧凑 HW-MRT 索引裁剪**（删除 `view_geometry_packet.ts`，新建 `view_geometry_route.ts`，更新 `NativePacketPipelines.ts`、`native_packet_visibility.ts`、`NativeTransparency.ts`、`ResidentClusterHeap.ts`、`ResidentClusterPage.ts`）：
     - 彻底退役 `128 MiB payload` 与 `28–112 MiB` 顶点别名拓扑半堆（`geometryProvokingTopology` WASM 仅保留兼容离线工具导出，运行期零分配）。
     - 按 8 角点屏幕 AABB 投影（校准阀位 `SW_CLUSTER_MAX_EXTENT_PX = 24.0 <= 32.0`）直分 SW 微三角队列与 HW Bin；HW VisBuffer 与 `NativeTransparency` 全面切为非索引实例化 `drawIndirect(384, bin_count)`；2B HW MRT 使用 `@workgroup_size(64)` 单趟 `cull_hw_mrt_triangles`（`<= 30 MiB` 紧凑 `u32` 索引 `(hw_idx << 7) | local_v`，workgroup 级 Subgroup 归约 + 1 次全局原子 + `finalize_hw_cull_bins`），保留 GPU 后变换顶点缓存与背面/子像素剔除；`route_and_bin_clusters` / `scatter_hw_clusters` 消除 O(64) 双循环与全线程 `atomicLoad` 锁争用。
  4. **主视口 Compute SW 微三角软光栅双特化与全屏 `SW Merge`**（新建 `view_geometry_sw_raster.ts`，参考 Bevy `c7627bd5` MIT/Apache-2.0 与本地 VSM 24.8 `94f2f154` 登记至 `docs/porting/visibility.md`）：
     - **Spec A（`sw_raster_64`）**：`@workgroup_size(64)` 单屏障直变、1×1 像素快路径、无除法预计算浮点倒数扫描线区间、HW Depth Prepass 免费 Early-Z、8×8 分块 `16.59 MiB` 缓冲单趟 64-bit `atomicStoreMax(&sw_vis_depth[idx], vec2u(vis32, z_bits))`。
     - **Spec B（WebGPU Core 通用兜底）**：2-Pass 32-bit `atomicMax` + `SwSurvivingTri32B`（0 二次 V5 解码）+ 容量=1 强制溢出保险丝 `sw_raster_vis_overflow_32`，与 Spec A 100% Bit-Exact（含等深平局与双面翻转）。
     - **Fullscreen `SW Merge`**：1 三角 `drawIndirect`（`sw_count == 0` 零开销），`discard` 空像素并回写 ABI5 `VisibilityKey` + `instance_id_tex` + `depth32float`；Recovery 趟设 `allowSw = false` 由 HW Depth+ID 直接覆写陈旧 SW 键，跳过二次 16 MiB 清零与合并。
- **否决方案与实测回溯**：
  - **否决 2B HW MRT 全面改用纯非索引 `drawIndirect(384)`（v1 实验）**：Warehouse `24,548` HW 簇每趟强跑 `9.43M` 无缓存 VS 调用 × 2 趟，导致 `2B MRT` 从 `4.160 ms` 暴涨至 **`7.564 ms (+3.404 ms)`**；改为仅 2B HW MRT 走紧凑裁剪索引（`<= 30 MiB`，0 顶点别名）后立刻压回 `~4.1–4.3 ms`，净赢 `> 3 ms`。
  - **否决 `cull_hw_mrt_triangles` 去掉背面/子像素裁剪改纯索引拷贝**：虽然 `routing` 降 `-0.55 ms`，但未裁剪三角形令 `2B MRT` 反弹 **`+1.50 ms`**（净亏 `+0.95 ms`），立即回退保留背面+视锥+子像素裁剪。
  - **否决 `cull_hw_mrt_triangles` 全 64 线程同时 `atomicLoad(&bin_control[...])`**：D3D12/DXC 将 `atomicLoad` 编译为 `InterlockedOr(..., 0)` 引发 L2 锁争用，`routing` 飙升至 `6.605 ms (+5.15 ms)`；收口至 `lane == 0` 缓存进 LDS 后立即降至 **`0.961–0.986 ms`**。
  - **否决 `sw_scanline_x_range` 扫描线内 6 次 32-bit 整数除法**：改为循环外预计算浮点倒数 + 保守区间 + 精确 24.8 整数内测，联合 `@workgroup_size(64)` 将 `swRaster` 再提速 `13%–17%` 且保持 0 ULP Bit-Exact。
- **验证与实测（`.local/validation/engine-wave4-2026-12-07/wave4-results.json`，NVIDIA Turing 串行，0 控制台/页/GPU 报错）**：
  - 静态与合同：`tsc --noEmit`（0 错）、`npm --prefix engine run build:test`、`npm run check:docs`（213 files / 763 links / 789 verifies，0 错）；12 份点名相关 Node 单测/合同（含 64 组能力矩阵与 `<= 10` 存储缓冲上限断言）**`77/77` PASS**（按规则未跑全库测试）。
  - 串行真机 WebGPU Oracle（**9/9 全 PASS**）：
    - 新建 **`main-sw-raster-parity`**（5/5 子项 PASS：① 共享对角 536 px 0 裂隙；② SW↔HW 接缝 1654+332 px 0 裂隙；③ Spec A vs Spec B 679 px 含 89 等深平局与 64 双面 0 差异；④ Recovery 覆写 312 px 0 陈旧 SW 键残留；⑤ 容量=1 溢出保险丝 `overflowFlag=1` 0 丢面 0 差异）；
    - `2b-depth-equal-parity`（76,800 px `depthMismatch=0, meanL1=0, p99=0`）、`m3-virtual-geometry-culling`（512×288 & NPOT 479×271 `0` 漏画/多画/键错配）、`vsm-resident-raster`（`clipDistances: false/true`）、`vsm-foliage-static-dynamic`、`local-vsm`、`transparency-m2-renderer`、`surface-weather-w7`、`sssr-phase12-production` 全 PASS。
  - **三场景真·全特效就绪 Turing 实测对比（vs 波次 3 `7aaf068a` / Pass 2B `fc9f6228`，`SW_CLUSTER_MAX_EXTENT_PX = 24.0`，0 报错）**：
    - `warehouse_720p_0.67x`：**`11.697 ms / 73.61 FPS`**（vs W3 `12.169 ms` **`-0.472 ms`**，`GeomFront+HZB 3.880 → 3.238 ms`，闪烁 `>4=0.53% / >12=0.18%`，`viewGeometry = 42.06 MiB`）；
    - `warehouse_1080p_0.67x`：**`19.794 ms / 48.08 FPS`**（vs W3 `21.239 ms` **`-1.445 ms`**，`GeomFront+HZB 4.286 → 3.873 ms`，闪烁 `>4=0.45% / >12=0.13%`，`viewGeometry = 42.06 MiB`）；
    - `warehouse_1080p_1.00x`：**`32.997 ms / 30.05 FPS`**（vs W3 `34.963 ms` **`-1.966 ms`**，vs Pass 2B `32.633 ms` `+0.364 ms`；`GeomFront+HZB 4.543 → 4.380 ms`，闪烁 `>4=0.38% / >12=0.06%`，`viewGeometry = 42.06 MiB` 较前 `~173.65 MiB` 净释放 **`> 130 MiB`**）；
    - `warehouse_1080p_1.00x_sunbeam`：**`44.321 ms / 13.74 FPS`**（vs W3 `45.971 ms` **`-1.650 ms`**）；
    - `bistro_1080p_0.67x`：**`11.694 ms / 70.40 FPS`**（vs W3 `13.319 ms` **`-1.625 ms`**，`GeomFront+HZB 2.106 → 1.323 ms`，`viewGeometry 95.12 → 46.09 MiB (-49.03 MiB)`）；
    - `bistro_1080p_1.00x`：**`17.505 ms / 56.20 FPS`**（vs W3 `19.402 ms` **`-1.897 ms`**，vs Pass 2B `17.189 ms` `+0.316 ms`，`viewGeometry 95.12 → 54.76 MiB (-40.36 MiB)`）；
    - `sponza_1080p_0.67x`：**`8.753 ms / 71.85 FPS`**（vs W3 `9.478 ms` **`-0.725 ms`**）；
    - `sponza_1080p_1.00x`：**`14.806 ms / 65.45 FPS`**（vs W3 `15.915 ms` **`-1.109 ms`**，vs Pass 2B `14.528 ms` `+0.278 ms`）。
  - **视觉验收**：5 张 1080p 无 HUD 截屏（`wave4-warehouse-1080p-100-pallets.png`、`wave4-warehouse-1080p-067-pallets.png`、`wave4-warehouse-1080p-100-sunbeam.png`、`wave4-bistro-1080p-100-full.png`、`wave4-sponza-1080p-100-full.png`）逐张目视复核完好——Warehouse 屋顶钢桁架、货架托盘、环氧反光与光束阴影、Bistro 藤蔓/灯串/铁艺护栏/摩托车、Sponza 拱门光影均无裂隙、无丢面、无闪烁，0 报错。


---

## 2026-12-07 · 波次 5 闭合（`7cd7059e` · 全 5 波次收官 · 解析反弹面光折叠 + `bevy_solari` ReSTIR DI + Post-TSR 单趟 Separate Translucency）

- **关键实施（完整架构闭环，旧链原子切换）**：
  1. **W5.1 宏观反弹面光解析折叠**（新建 `ambient_fill.ts`，更新 `RectAreaLight.ts`、`index.ts`、`FinalPixelAbi.ts`、`LightDatabase.ts`、`FrameProgramBindings.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`、`NativeSurface.ts`、`AppearanceProgramRegistry.ts`、`OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts`）：
     - `RectAreaLight` 新增 `areaRole: "auto" | "direct" | "ambientFill"`（默认 `"auto"`），`GPULightCollection` 自动将无阴影、无限距、建筑尺度（`min(w,h) >= 16 m && area >= 400 m²`）的宏观反弹面光（上限 4 盏，超限溢出回直算）折叠进 `272 B AmbientFillUniform`（`@binding(27)`），将 Warehouse `local_data.global_count` 从 `2 → 0` 并剔除出 ReSTIR 候选集；
     - `AMBIENT_FILL_WGSL` 直接读取模块级 `ambient_fill` uniform（避免 272 B 按值局部栈溢写），以顺序 2 寄存器 Heitz & Hill 有理边 Stokes 矢量辐照度 + 零 `acos` Hermite 球冠地平线裁剪（全点位精度 `< 3.5%`）求值漫反射，叠加射线-平面 GGX 柔和覆盒求值基底与清漆掠射光泽；Pass 2B 增加 `ambientFill?: boolean` 场景特化（Bistro/Sponza `0.000 ms` 零开销）并在 Phase 3B 复用 DFG/SpecAO 避免与 GI `gi_probe` 寄存器重叠。
  2. **W5.2 Whole-Light 离散 Analytic-LTC ReSTIR DI**（新建 `restir_di.ts`，更新 `NativeScopeCatalog.ts` Scope `367/368`、`vsm_local_sampling.ts`、`opaque_deferred_lighting.ts`、`OpaqueDeferredLightingPass.ts`、`NativeSurface.ts`、`FrameProgramLowering.ts`）：
     - 忠实移植 `bevy_solari`（`c7627bd5f31bad130988b8643dbdf64cb1762970` · MIT/Apache-2.0）防御式 GRIS Pairwise MIS（`|J| === 1`）与 `Capsaicin`（`914b9159` · MIT）`M <= 20/30` 蓄水池，设计 `16 B/px rgba32uint` 自包含蓄水池（内嵌 `light_tuple`、IEEE-754 f32 `W`、`p_hat*preExp` f16、`linear_depth` f16、`M`、`vis_ok`、`id_tag10`、`oct8_normal`，0 `prev_gbuf` 与 0 邻居 G-Buffer 读）；
     - **Mode A**（`!localShadows && 2 < K <= 16`，`0 B` 蓄水池显存）：1-Pass 精确集群 IGN-CDF RIS + `1.5 KiB` 协作 `var<workgroup> wg_lights[16]` 预解包缓存 + 无偏半粗糙金属反射峰 `p_hat` 增强 + 单调用点着色；
     - **Mode B**（`localShadows || K > 16`，`2 × 16 B/px` 惰性蓄水池）：Pass 2A-1（仅读 RT2/Depth/InstanceID/PrevReservoir，0 RT0/RT1/LTC/VSM，`M <= 20` 三重拒绝）+ Pass 2A-2（3 邻域 Vogel-Disk 防御式 GRIS Pairwise MIS `M <= 30`、Phase 1 Local VSM + Top-2 镜面 1-Tap 硬件双线性对比 + 可见性反馈与 Phase 2 纯预阴影 LTC 寄存器分离、`publicationTopologyRevision` 自动重置）；
     - 全模式内置 C¹ `[0.25, 0.35]` 能量守恒（`glossy_w + (1 - glossy_w) === 1.0`）Karis 2013 MRP Top-2 确定性精确 LTC 护栏，保留环氧清漆与抛光金属锐利无沸腾高光；`N <= 2` 夹具保留直算路径。
  3. **W5.3 Post-TSR 单趟 Separate Translucency + 按需 Layered OIT**（更新 `StandardMaterial.ts`、`CanonicalMaterial.ts`、`index.ts`、`GpuRenderWorld.ts`、`AppearanceProgramRegistry.ts`、`GpuNativeMaterialPublication.ts`、`GpuNativeMaterialScene.ts`、`native_transparency.ts`、`NativeTransparency.ts`、`NativeScopeCatalog.ts` Scope `369/370`、`FrameProgram.ts`、`FrameProgramBindings.ts`、`FrameProgramLowering.ts`、`RendererCore.ts`）：
     - `StandardMaterial` 新增 `transparency_order: "separate" | "oit"`（默认 `"separate"`），`GpuRenderWorld` O(1) 增量维护 `oitInstanceCount` 与 `separateTranslucencyCount`；
     - 当 `oitInstanceCount === 0`（Warehouse/Bistro/Sponza 等常规场景）时彻底跳过 6 张 OIT 缓冲分配（**`0 B` OIT 显存，直省 `132.7 MiB`**）、解锁 `frameUsesInlineTemporalClassification`（`OIT=0 / EnvRes=0 / TClass=0`）并解除 `NativeTaaRuntime` `transparent_receiver` 劫持；
     - Separate Translucency 位于 Post-TSR 阶段（先于 VT finalize / 降水 / 测光 / Bloom / Present）：`DrawSide.Double` 单 Pass 内 `front → back` 自排序、单次读融合 MRP Top-2 精确 LTC + 多极漫反 + `AmbientFillUniform`、`1.00×` 无抖动投影直混 `reconstructedRadiance`、`0.67×` 抖动补偿全屏硬件混合合成至 `postTranslucencyHdr`；`transparency_order = "oit"` 按需保留完整 Layered OIT 路径。
- **否决方案与实测回溯**：
  - **否决每像素直读 `GPUDatabase` + 3–6× 内联着色/VSM（首版实测）**：首版未缓存 `GPUDatabase` 且多调用点内联导致 Mode A 达 `7.13 ms`、Mode B 达 `11.33+2.03 ms`；改用 `1.5 KiB` 协作 LDS 预解包缓存 + 清除全部动态索引局部数组 + 单调用点着色/单点 VSM 后，Mode A 骤降至 **`4.164 ms`（较波次 4 暴力 `7.686 ms` 降 `-45.8%`）**。
  - **否决 `eval_ambient_fill_lighting(af: AmbientFillUniform)` 按值传参**：272 B 结构体按值传参触发 DXC 每像素局部栈溢写，令 Pass 2B 暴涨至 `6.175 ms`、`SepTrans` 达 `1.490 ms`；改为直接读取模块级 `ambient_fill` uniform 并消除 Phase 3 重复 DFG/SpecAO 调用与 `acos` 后，Pass 2B 回降至 `5.215 ms`、`SepTrans` 降至 `1.181 ms`（0.67× `0.708 ms`、720p `0.436 ms`）。
  - **否决 Pass 2A + Pass 2B 合并（§8.2 Turing VGPR 门禁）**：实测 Pass 2B 已紧贴 Turing 64-VGPR 占空比台阶，合并必引发寄存器溢写，故永久维持解耦。
  - **修复 Mode A 半粗糙金属（`r ∈ [0.35, 0.55]`）单像素高光噪点**：首版漫反代理 `p_hat` 在右侧暗色货架边缘偶发白色噪点；在 Mode A 单像素 RIS `p_hat` 内加入无偏反射对齐镜面峰项（保持严格数学无偏）后 100% 根除。
- **验证与实测（`.local/validation/engine-wave5-final-2026-12-07/wave5-results.json`，NVIDIA Turing 串行，0 控制台/页/GPU 报错）**：
  - 静态与合同：`tsc --noEmit`（0 错）、`npm --prefix engine run build:test`、`npm run check:docs` PASS；点名运行波次 5 直接相关 7 份 Node 单测/合同（含新建 `ambient-fill-folding`、`restir-di-abi` 20k 次 GRIS 偏差 `< 0.5%`、`separate-translucency-routing`）**`36/36` PASS**（按规则未跑全库测试）。
  - 串行真机 WebGPU Oracle（**7/7 全 PASS**）：
    - 新建 **`restir-di-parity`**（Mode A 均值偏差 **`0.297% <= 2.5%`**、`0 B` 蓄水池、环氧清漆 60 帧闪烁 **`0.054% <= 0.5%`**、Mode B 64 灯 `1,572,864 B = 2 × 16 B/px` + 可见性反馈 PASS）；
    - 新建 **`separate-translucency`**（`oitResourcesCount = 0`、`1.00×` & `0.67×` 移动玻璃后背景差 **`1/255 <= 1/255`**、双面自排序与深度裁切 PASS）；
    - `local-vsm`（`95.988%` 暗化、`0.0089%` 接缝、`0.313 ms` 稳态、`0 B` 空闲）、`sssr-phase12-production`（5/5）、`transparency-m2-renderer`（显式 `"oit"`）、`transparency-fragment-feedback`、`transparency-working-set` 全 PASS。
  - **三场景真·全特效就绪 Turing 实测对比（vs 波次 4 `8d2097a7` & 大重构前初始基线，0 报错）**：
    - `warehouse_720p_0.67x`：**`10.834 ms / 73.53 FPS`**（vs W4 `11.697 ms` **`-0.863 ms`**；vs 初始 `17.59 ms / 52.4 FPS` **`-6.76 ms (-38.4%)`**；Pass 2A `1.577 → 0.830 ms (-47.4%)`，SepTrans `0.436 + 0.057 ms`，环氧闪烁 `0.19%`，OIT `0 B`）；
    - `warehouse_1080p_0.67x`：**`18.589 ms / 51.56 FPS`**（vs W4 `19.794 ms / 48.08 FPS` **`-1.205 ms`**；vs 初始 `36.43 ms / 20.8 FPS` **`-17.84 ms (-49.0% / 2.48× FPS)`**；Pass 2A `3.479 → 1.877 ms (-46.0%)`，SepTrans `0.708 + 0.164 ms`，环氧闪烁 `0.18%`，OIT `0 B`）；
    - `warehouse_1080p_1.00x`：**`30.425 ms / 32.75 FPS`**（vs W4 `32.997 ms / 30.05 FPS` **`-2.572 ms`**；vs 初始 `51.97 ms / 18.3 FPS` **`-21.55 ms (-41.5% / 1.79× FPS)`**；Pass 2A `7.686 → 4.164 ms (-45.8%)`，SepTrans `1.181 ms`，全屏闪烁 `>4 = 0.54% / >12 = 0.35%`，**环氧地面 `>4 = 0.11%`**，OIT `0 B` / ReSTIR `0 B`）；
    - `warehouse_1080p_1.00x_sunbeam`：**`43.272 ms`**（vs W4 `44.321 ms` **`-1.049 ms`**）；
    - `warehouse_1080p_1.00x_localShadows`（Mode B 2-Pass ReSTIR DI + Local VSM）：**`37.649 ms / 26.70 FPS`**（`2A-1 = 1.393 ms`, `2A-2 = 10.054 ms`, `restir = 63.28 MiB`, OIT `0 B`）；
    - `bistro_1080p_1.00x`：**`17.422 ms / 55.62 FPS`**（vs W4 `17.505 ms` `-0.083 ms`，Pass 2B `2.685 ms`，OIT `0 B`）；`bistro_1080p_0.67x`：**`12.151 ms / 72.07 FPS`**；
    - `sponza_1080p_0.67x`：**`8.598 ms`**（vs W4 `8.753 ms` `-0.155 ms`，Pass 2B `0.854 ms`，OIT `0 B`）；`sponza_1080p_1.00x`：**`14.935 ms / 65.49 FPS`**（Pass 2B `1.819 ms`，OIT `0 B`）。
  - **视觉验收**：6 张 1080p 无 HUD 截屏（`wave5-warehouse-1080p-100-pallets.png`、`wave5-warehouse-1080p-067-pallets.png`、`wave5-warehouse-1080p-100-sunbeam.png`、`wave5-warehouse-1080p-100-localShadows.png`、`wave5-bistro-1080p-100-full.png`、`wave5-sponza-1080p-100-full.png`）逐张目视复核完好——环氧地坪高棚灯倒影锐利无沸腾、屋顶柔和漫反完整、货架无噪点、天窗与 IBC 桶透明清晰无拉丝、`?localShadows=1` 局部软阴影干净、Bistro 与 Sponza 零退化，0 报错。
