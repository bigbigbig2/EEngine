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
    - engine/src/shaders/virtual_texture.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
---

# 引擎全局性能与画质架构升级工作线（P0 / P1 / P2）

[唯一设计](../design/eengine-render-architecture-overhaul-2026-12.md) · [日志](render-architecture-overhaul-log.md) · [Native Shading 不变量](../architecture/native-shading.md) · [验证规则](../VALIDATION.md)

---

## 状态（2026-12-06）

- **当前进度**：**阶段一（P0）与阶段二（P1-M1 / P1-M2 / P1-M3）已全部闭合**（P0：`0edcab18` + `d1e7c4a5`；P1-M1：`9c01b06f`；P1-M2：`13c7076a`；P1-M3 已验收提交），待授权开工阶段三 **P2-M1（`EEngineFrameInstanceRecord` 128 B 热 / 208 B 冷拆分）**。
- **出发点基线（NVIDIA Turing · 2026-12-06，`.local/validation/engine-global-audit-2026-12-06/`）**：
  - `warehouse_720p_0.67x`：`17.59 ms / 52.4 FPS`（Surface `2.50 ms`、Local `1.82 ms`、GI&Env `1.14 ms`、SSSR `0.93 ms`）；`1.00× NativeTaa` 静态闪烁 `>4/255` 达 **`13.57%`**（桁架 **`26.25%`**），托盘纸箱大面积发黑带。
  - `warehouse_1080p_0.67x`：`36.43 ms / 20.8 FPS`；`warehouse_1080p_1.00x`：`51.97 ms / 18.3 FPS`（Surface `9.17 ms`、Local `8.95 ms`、GI&Env `5.51 ms`、SSSR `3.97 ms`）。
  - `bistro_1080p_1.00x`：`11.15 ms`；`sponza_1080p_1.00x`：`9.98 ms`。
- **累计实测进展（P1-M3 闭合，`.local/validation/engine-p1-m3-2026-12-06/p1-m3-results.json`）**：
  - **`warehouse_1080p_1.00x`**：`Transparency/layered OIT` **`1.271 → 1.164 ms (-8.4%)`**，`EnvironmentResolvePass` **`0.594 → 0.442 ms (-25.6%)`**（两项合计 **`-0.259 ms`**；`Pass 1 + OIT + Clear + Resolve` 三档分辨率全线净胜 M2：`720p@0.67× 2.249→2.229 ms`、`1080p@0.67× 4.197→4.142 ms`、`1080p@1.00× 8.015→7.982 ms`）；累计相对起点 Pass 1 降幅 **`-32.6%`**，整帧 `51.97 → 44.49 ms`；`FSR3` 闪烁稳定 **`1.24%`**（`>12/255` `0.22%`）。
  - **`bistro_1080p_1.00x`**：`11.15 → 9.64 (M2) →` **`9.53 ms (M3, 累计 -1.62 ms)`**，Pass 1 **`6.35 → 5.42 (M2) → 5.23 ms (-3.6% vs M2)`**（`0.67×` `2.478 → 2.391 ms / -3.5%`）；无透明实例 OIT 跳过额外释放 **`-33.0 MiB` 显存**（`536.6 → 503.6 MiB`）。
  - **`sponza_1080p_1.00x`**：Pass 1 **`4.65 → 4.31 (M2) → 3.97 ms (-7.8% vs M2)`**；`sponza_1080p_0.67x` Pass 1 **`2.134 → 1.972 ms (-7.6%)`**，整帧 **`9.52 → 8.98 ms (-5.7%)`**。
  - **显存与扩展性**：1080p 延迟/SSSR 瞬态显存 `-49.8~66.4 MiB`、无透明实例场景 OIT 瞬态显存 `-33.0 MiB`；`NativeExecutionBins` 队列固定 `O(pixels)`（`12.44 MiB`）；VT 共享全程数据驱动（`0` 额外常量字节、`0` ExecutionBin 分裂）。
  - **真机验证**：4 项点名 VT/OIT Node 契约测试 25/25 PASS，7 项真机 WebGPU VT/OIT Oracle（`transparency-m2-renderer`、`transparency-quality`、`transparency-fragment-feedback`、`transparency-working-set`、`virtual-texture-debug`、`streaming-vt-feedback`、`surface-weather-w7`）全 PASS，三场景 1080p 截屏目视完好，0 报错。

---

## 模块表

| 模块 | 目标与设计链接 | 验收口径 | 状态 / 实测链接 | 提交 |
| :--- | :--- | :--- | :--- | :--- |
| **P0（已完成）** | 时序 AA 根治 + 拆 Pass 1 死代码 PSO + 删 166 MB 清零 + 强制 3D 聚类/硬件 LTC & VSM · [设计](../design/eengine-render-architecture-overhaul-2026-12.md) | 4 项真机 Oracle PASS + 多场景提速 + 闪烁与黑带消除 | 已完成 · [日志](render-architecture-overhaul-log.md) · `720p 60.4 FPS` / `1080p@0.67× +60%` | `0edcab18` · `d1e7c4a5` |
| **P1-M1（已完成）** | 2D 双层 `rgba32uint` 紧凑 G-Buffer（快路径 16 B/px）+ 按需 FP16 `local_direct` + 16/12 B/px 紧凑 SSSR Receiver 与死写跳过 · [设计 P1-M1](../design/eengine-render-architecture-overhaul-2026-12.md) | 点名 Node + 真机 Oracle + 多场景耗时/显存与目视验收 | 已完成 · [日志](render-architecture-overhaul-log.md) · 1080p VRAM `-49.8~66.4 MiB`、4 项核心 Pass 全降 | `9c01b06f` |
| **P1-M2（已完成）** | Pass 1 双区对齐 1D 有效像素压紧 + SSSR Active Tile-List 稀疏派发与 1 KiB `unionTileBits` 位图 · [设计 P1-M2](../design/eengine-render-architecture-overhaul-2026-12.md) | 点名 Node + 5 项真机 Oracle + 三场景全提速与零画质偏差 | 已完成 · [日志](render-architecture-overhaul-log.md) · Warehouse Pass 1 `-24.1%`、Bistro `9.64 ms`、Sponza `-7.3%` | `13c7076a` |
| **P1-M3（已完成）** | 数据驱动 VT 坐标/快路径查表合并 + OIT 零透明跳过/GPU 条件清零/轻量化前向着色与 Resolve 早退 · [设计 P1-M3](../design/eengine-render-architecture-overhaul-2026-12.md) | 点名 Node + 7 项真机 VT/OIT Oracle + 三场景实测与截屏 | 已完成 · [日志](render-architecture-overhaul-log.md) · Sponza Pass 1 `-7.8%`、Bistro `-3.6% / -33 MiB`、Warehouse OIT `-8.4%` & Resolve `-25.6%` | 本次提交 |
| **P2-M1（待开工）** | `EEngineFrameInstanceRecord` 128 B 热 / 208 B 冷拆分 · [设计 P2-M1](../design/eengine-render-architecture-overhaul-2026-12.md) | 见 [P2-M1 集中验收](#p2-m1-集中验收) | 待开工 | — |
| **P2-M2（待开工）** | 主视图 2-Pass Compute 微三角软件光栅（Core 32-bit 原子） · [设计 P2-M2](../design/eengine-render-architecture-overhaul-2026-12.md) | 高密微三角光栅显著提速、深度与可见性精确一致 | 待开工 | — |

---

## 下一模块卡（待授权开工）

### P2-M1：`EEngineFrameInstanceRecord` 128 B 热 / 208 B 冷拆分

- **整卡交付**：
  1. 将现有单条 336 B 的 `EEngineFrameInstanceRecord` 按访问热度拆分为 **128 B 热记录**（当前世界变换/包围盒/几何索引/可见性与 LOD 标志，供视锥/HZB 遍历与间接包打包热循环连续读取，缓存行命中率提升 2.6×）与 **208 B 冷记录**（历史帧矩阵、材质槽、皮肤/自定义数据，仅在着色彩光与运动矢量消费端按需读取）。
  2. 一次切换全部生产 producer、ABI 布局与所有直接 WGSL/TS 消费者（Geometry 遍历/打包、Visibility 光栅、NativeSurface、NativeTransparency、Temporal Motion、VSM），不留旧布局 adapter 或双轨回退。
- **范围**：`GpuFrameInstanceAbi.ts`、`GpuRenderWorld.ts`、`GeometryWork*`、`native_surface.ts`、`native_packet_visibility.ts`、`native_transparency.ts`、`vsm_*` 及对应单元/Oracle。

#### P2-M1 集中验收
- **静态与合同**：`npm --prefix engine run build:test`、`npm run check:docs`、点名几何/实例 ABI/可见性/透明测试全 PASS。
- **真机 GPU Oracle（串行）**：Geometry / Visibility / VSM / Transparency / Temporal 核心 Oracle 全 PASS。
- **多场景实测**：Warehouse（22,067 实例 / 55M 实例三角，主目标压降 `Geometry/first traversal` `1.31 ms` 与 `Geometry/packet arguments` `2.42 ms`）、Bistro、Sponza 实测净提速，运动矢量/阴影/截屏零退化。
