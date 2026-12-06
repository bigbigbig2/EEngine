---
id: workstreams/render-architecture-overhaul
state: current
verifies:
  files:
    - docs/design/eengine-render-architecture-overhaul-2026-12.md
    - docs/workstreams/render-architecture-overhaul-log.md
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/shaders/local_light_work.ts
    - engine/src/shaders/ltc_ggx.ts
    - engine/src/shaders/vsm/vsm_local_sampling.ts
---

# 引擎全局性能与画质架构升级工作线（P0 / P1 / P2）

[唯一设计](../design/eengine-render-architecture-overhaul-2026-12.md) · [日志](render-architecture-overhaul-log.md) · [Native Shading 不变量](../architecture/native-shading.md) · [验证规则](../VALIDATION.md)

---

## 状态（2026-12-06）

- **当前进度**：**P0、P1-M1 与 P1-M2 已闭合**（P0：`0edcab18` + `d1e7c4a5`；P1-M1：`9c01b06f`；P1-M2 已验收提交），待授权开工 **P1-M3（共享 VT 页表缓存 + OIT 条件跳过/分离透明）**。
- **出发点基线（NVIDIA Turing · 2026-12-06，`.local/validation/engine-global-audit-2026-12-06/`）**：
  - `warehouse_720p_0.67x`：`17.59 ms / 52.4 FPS`（Surface `2.50 ms`、Local `1.82 ms`、GI&Env `1.14 ms`、SSSR `0.93 ms`）；`1.00× NativeTaa` 静态闪烁 `>4/255` 达 **`13.57%`**（桁架 **`26.25%`**），托盘纸箱大面积发黑带。
  - `warehouse_1080p_0.67x`：`36.43 ms / 20.8 FPS`；`warehouse_1080p_1.00x`：`51.97 ms / 18.3 FPS`（Surface `9.17 ms`、Local `8.95 ms`、GI&Env `5.51 ms`、SSSR `3.97 ms`）。
  - `bistro_1080p_1.00x`：`11.15 ms`；`sponza_1080p_1.00x`：`9.98 ms`。
- **累计实测进展（P1-M2 闭合，`.local/validation/engine-p1-m2-2026-12-06/p1-m2-results.json`）**：
  - **`warehouse_1080p_1.00x`**：`51.97 → 46.85 (P0) → 46.30 (M1) →` **`43.93 ms (M2, 累计 -8.04 ms)`**；Pass 1 `NativeSurface` **`9.17 → 7.85 → 5.96 ms`（M2 单步 -1.89 ms / -24.1%，累计 -35.0%）**；Pass 2A `7.40 ms`、Pass 2B `5.05 ms`、SSSR `3.79 ms`。
  - **`warehouse_1080p_0.67x`**：`36.43 ms (20.8 FPS) → 28.48 (M1) →` **`26.97 ms (34.72 FPS, +67% FPS)`**；Pass 1 `4.04 → 3.14 ms (-22.3%)`。
  - **`warehouse_720p_0.67x`**：`17.59 ms (52.4 FPS) →` **`15.75 ms (62.73 FPS)`**；`FSR3` 静态闪烁 `>4/255` 降至 **`0.76%`**（`1.00× NativeTaa` `2.15%`，桁架 `26.25% → 3.85%`，6.8× 稳态提升）。
  - **`bistro_1080p_1.00x`**：`11.15 → 10.47 (M1) →` **`9.64 ms (46.12 FPS)`**（Pass 1 `6.35 → 5.42 ms, -14.6%`）；**`sponza_1080p_1.00x`**：Pass 1 `4.65 → 4.31 ms (-7.3%)`，**`10.77 ms (70.50 FPS)`**。
  - **显存与扩展性**：1080p G-Buffer+SSSR 瞬态显存 `-49.76~66.36 MiB`；`NativeExecutionBins` 队列内存从 `O(bins × tiles)` 降为 `O(pixels)`（1080p 固定 `12.44 MiB`，支持至 `32,766` 个 Bin 永不爆 128 MiB 上限）。
  - **真机验证**：8 项点名 Node 测试 41/41 PASS，5 项真机 GPU Oracle（`native-execution-bins`、`vsm-n3`、`native-phase12`、`surface-weather-w7`、`local-vsm`）全 PASS，0 报错。

---

## 模块表

| 模块 | 目标与设计链接 | 验收口径 | 状态 / 实测链接 | 提交 |
| :--- | :--- | :--- | :--- | :--- |
| **P0（已完成）** | 时序 AA 根治 + 拆 Pass 1 死代码 PSO + 删 166 MB 清零 + 强制 3D 聚类/硬件 LTC & VSM · [设计](../design/eengine-render-architecture-overhaul-2026-12.md) | 4 项真机 Oracle PASS + 多场景提速 + 闪烁与黑带消除 | 已完成 · [日志](render-architecture-overhaul-log.md) · `720p 60.4 FPS` / `1080p@0.67× +60%` | `0edcab18` · `d1e7c4a5` |
| **P1-M1（已完成）** | 2D 双层 `rgba32uint` 紧凑 G-Buffer（快路径 16 B/px）+ 按需 FP16 `local_direct` + 16/12 B/px 紧凑 SSSR Receiver 与死写跳过 · [设计 P1-M1](../design/eengine-render-architecture-overhaul-2026-12.md) | 点名 Node + 真机 Oracle + 多场景耗时/显存与目视验收 | 已完成 · [日志](render-architecture-overhaul-log.md) · 1080p VRAM `-49.8~66.4 MiB`、4 项核心 Pass 全降 | `9c01b06f` |
| **P1-M2（已完成）** | Pass 1 双区对齐 1D 有效像素压紧 + SSSR Active Tile-List 稀疏派发与 1 KiB `unionTileBits` 位图 · [设计 P1-M2](../design/eengine-render-architecture-overhaul-2026-12.md) | 点名 Node + 5 项真机 Oracle + 三场景全提速与零画质偏差 | 已完成 · [日志](render-architecture-overhaul-log.md) · Warehouse Pass 1 `-24.1%`、Bistro `9.64 ms`、Sponza `-7.3%` | 本次提交 |
| **P1-M3（待开工）** | 共享 VT 页表缓存 + OIT 条件跳过/半分辨率分离透明 · [设计 P1-M3](../design/eengine-render-architecture-overhaul-2026-12.md) | 见 [P1-M3 集中验收](#p1-m3-集中验收) | 待开工 | — |
| **P2-M1（待开工）** | `EEngineFrameInstanceRecord` 128 B 热 / 208 B 冷拆分 · [设计 P2-M1](../design/eengine-render-architecture-overhaul-2026-12.md) | 几何遍历与打包耗时显著下降、全几何 Oracle PASS | 待开工 | — |
| **P2-M2（待开工）** | 主视图 2-Pass Compute 微三角软件光栅（Core 32-bit 原子） · [设计 P2-M2](../design/eengine-render-architecture-overhaul-2026-12.md) | 高密微三角光栅显著提速、深度与可见性精确一致 | 待开工 | — |

---

## 下一模块卡（待授权开工）

### P1-M3：共享 VT 页表缓存 + OIT 条件跳过 / 分离透明

- **整卡交付**：
  1. 复用同材质内多通道（BaseColor / Normal / ORM）共享的 VT 物理页表查询（同 UV 坐标系仅查表 1 次，复用物理页坐标与 UV 偏导，砍掉 Pass 1 内 60%+ 重复页表寻址与 `feedback` 原子竞争）。
  2. 为 `NativeTransparency`（OIT）补齐 GPU/CPU 零开销条件跳过（当场景透明实例/可见透明绘制为 0 或未命中屏幕时跳过 Clear / Raster / Resolve 完整管线，空帧 `0.00 ms`），并优化有透明物体时的 OIT 清晰层数与分辨率开销。
- **范围**：`virtual_texture.ts`、`native_material.ts`、`native_surface.ts`、`NativeTransparency.ts`、`FrameProgramLowering.ts`、`RendererCore.ts` 及对应单元/Oracle。

#### P1-M3 集中验收
- **静态与合同**：`npm --prefix engine run build:test`、`npm run check:docs`、点名 VT 与 OIT 测试全 PASS。
- **真机 GPU Oracle（串行）**：VT / Transparency / `surface-weather-w7` / `m1-native-taa-post-sky` 等核心 Oracle 全 PASS。
- **多场景实测**：Warehouse（1080p OIT `1.27 ms` 压降 + Pass 1 VT 查表进一步下降）、Bistro、Sponza 实测净提速，透明材质（如玻璃/塑料罐/防尘罩）与贴图细节零退化。
