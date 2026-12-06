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

- **当前进度**：**P0 与 P1-M1 已闭合**（P0：`0edcab18` + `d1e7c4a5`；P1-M1 已验收待推进下一模块），待授权开工 **P1-M2（Pass 1 1D 有效像素压紧 + Tile-List 稀疏 SSSR 派发）**。
- **出发点基线（NVIDIA Turing · 2026-12-06，`.local/validation/engine-global-audit-2026-12-06/`）**：
  - `warehouse_720p_0.67x`：`17.59 ms / 52.4 FPS`（Surface `2.50 ms`、Local `1.82 ms`、GI&Env `1.14 ms`、SSSR `0.93 ms`）；`1.00× NativeTaa` 静态闪烁 `>4/255` 达 **`13.57%`**（桁架 **`26.25%`**），托盘纸箱大面积发黑带。
  - `warehouse_1080p_0.67x`：`36.43 ms / 20.8 FPS`；`warehouse_1080p_1.00x`：`51.97 ms / 18.3 FPS`（Surface `9.17 ms`、Local `8.95 ms`、GI&Env `5.51 ms`、SSSR `3.97 ms`）。
  - `bistro_1080p_1.00x`：`11.15 ms`；`sponza_1080p_1.00x`：`9.98 ms`。
- **P0 → P1-M1 闭合实测（`.local/validation/engine-p1-m1-2026-12-06/p1-m1-results.json`）**：
  - `warehouse_1080p_1.00x`：`46.85 ms → 46.30 ms (-0.55 ms)`，四项核心目标 Pass 全部下降：Pass 1 `7.97 → 7.85 ms`、Pass 2A `7.56 → 7.51 ms`、Pass 2B `5.31 → 5.07 ms`、SSSR `3.89 → 3.82 ms`；`warehouse_1080p_0.67x`：`28.56 → 28.48 ms (33.40 FPS)`；`sponza_1080p_0.67x`：`8.78 → 8.72 ms (71.15 FPS)`。
  - **1080p 核心瞬态显存**：`deferredSurface (99.53 MiB)` + `reflectionReceivers (66.36 MiB)` = `165.89 MiB` → 2D 双层 `deferredGbuf (66.36 MiB，90% 像素仅访问 33.18 MiB Layer 0)` + 按需 `deferredLocalDirect FP16 (16.59 MiB，无局部光为 0)` + 紧凑 16 B/px `reflectionReceivers (33.18 MiB)` = **`116.13 MiB`（-49.76 MiB / -30%；无局部光场景 -66.36 MiB / -40%）**，且 4K 双瓣 SSSR（`126.56 MiB`）现已首次落入 WebGPU Core 128 MiB 单缓冲上限内。
  - 静态闪烁维持低位（`720p@0.67× FSR3` `>4/255 = 1.03%`，`1.00× NativeTaa = 2.65%`）；7 项点名 Node 测试 34/34 PASS，`native-phase12`、`local-vsm`、`surface-weather-w7`、`m1-native-taa-post-sky` 真机 GPU Oracle 全 PASS，0 报错。
  - **实测定位结论**：G-Buffer/SSSR 带宽压减后，Pass 1 (`7.85 ms`)、Pass 2A (`7.51 ms`)、Pass 2B (`5.07 ms`) 与 SSSR (`3.82 ms`) 已确认为 **Tile 空洞算力浪费 + VT 查表 + 稀疏 SSSR 派发受限**，直接确认 **P1-M2** 为下一最高收益杠杆。

---

## 模块表

| 模块 | 目标与设计链接 | 验收口径 | 状态 / 实测链接 | 提交 |
| :--- | :--- | :--- | :--- | :--- |
| **P0（已完成）** | 时序 AA 根治 + 拆 Pass 1 死代码 PSO + 删 166 MB 清零 + 强制 3D 聚类/硬件 LTC & VSM · [设计](../design/eengine-render-architecture-overhaul-2026-12.md) | 4 项真机 Oracle PASS + 多场景提速 + 闪烁与黑带消除 | 已完成 · [日志](render-architecture-overhaul-log.md) · `720p 60.4 FPS` / `1080p@0.67× +60%` | `0edcab18` · `d1e7c4a5` |
| **P1-M1（已完成）** | 2D 双层 `rgba32uint` 紧凑 G-Buffer（快路径 16 B/px）+ 按需 FP16 `local_direct` + 16/12 B/px 紧凑 SSSR Receiver 与死写跳过 · [设计 P1-M1](../design/eengine-render-architecture-overhaul-2026-12.md) | 点名 Node + 真机 Oracle + 多场景耗时/显存与目视验收 | 已完成 · [日志](render-architecture-overhaul-log.md) · 1080p VRAM `-49.8~66.4 MiB`、4 项核心 Pass 全降 | 本次提交 |
| **P1-M2（待开工）** | Pass 1 1D 有效像素压紧 + Tile-List 稀疏 SSSR 派发 · [设计 P1-M2](../design/eengine-render-architecture-overhaul-2026-12.md) | 见 [P1-M2 集中验收](#p1-m2-集中验收) | 待开工 | — |
| **P1-M3（待开工）** | 共享 VT 页表缓存 + OIT 条件跳过/半分辨率分离透明 · [设计 P1-M3](../design/eengine-render-architecture-overhaul-2026-12.md) | OIT 空帧 0 ms、VT 查表耗时下降 | 待开工 | — |
| **P2-M1（待开工）** | `EEngineFrameInstanceRecord` 128 B 热 / 208 B 冷拆分 · [设计 P2-M1](../design/eengine-render-architecture-overhaul-2026-12.md) | 几何遍历与打包耗时显著下降、全几何 Oracle PASS | 待开工 | — |
| **P2-M2（待开工）** | 主视图 2-Pass Compute 微三角软件光栅（Core 32-bit 原子） · [设计 P2-M2](../design/eengine-render-architecture-overhaul-2026-12.md) | 高密微三角光栅显著提速、深度与可见性精确一致 | 待开工 | — |

---

## 下一模块卡（待授权开工）

### P1-M2：Pass 1 1D 有效像素压紧 + Tile-List 稀疏 SSSR 派发

- **整卡交付**：
  1. 将 `NativeExecutionBins` 由 8×8 Tile 级粗分桶升级为 **1D 有效像素级压紧队列**（每条工作项记录精确 `(pixel_xy)`，100% 满载 Warp 执行，消除多材质边界 8×8 Tile 中 60–80% 空转线程），保持 `NativeSurface` 无桥接单路径与 Core 32-bit 原子约束。
  2. 为 `SssrRuntime` 引入 GPU **Active Tile List**，让 `sssr_temporal` / `sssr_spatial` / `sssr_composite` 仅对含有效反射需求像素的 8×8 Tile 间接派发，避免对 85% 哑光像素做全屏空跑与纹理拷贝。
- **范围**：`NativeExecutionBins.ts`、`NativeExecutionTiles.ts`、`native_surface.ts`、`NativeSurface.ts`、`SssrAbi.ts`、`SssrRuntime.ts`、`sssr_work_prepare.ts`、`sssr_classify.ts`、`sssr_temporal.ts`、`sssr_spatial.ts`、`sssr_composite.ts` 及对应单元/Oracle。

#### P1-M2 集中验收
- **静态与合同**：`npm --prefix engine run build:test`、`npm run check:docs`、点名 `NativeExecutionBins` / `NativeSurface` / `SSSR` 测试全 PASS。
- **真机 GPU Oracle（串行）**：`native-phase12`、`surface-weather-w7`、`local-vsm`、`m1-native-taa-post-sky` 等核心 Oracle 全 PASS。
- **多场景实测**：Warehouse / Bistro / Sponza 1080p 实测 `NativeSurface` Pass 1 显著下降、`SssrRuntime` 显著下降，0 渲染差异与 0 WebGPU 报错。
