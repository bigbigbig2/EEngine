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
