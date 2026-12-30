---
id: master
state: current
verifies:
  files:
    - docs/ARCHITECTURE.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/core-reset/plan.json
    - tools/core-reset.mjs
---

# EEngine Core Architecture Reset · 唯一现役进度

**目标**：通用 WebGPU、现代实时 AAA 画质、极致有效吞吐；复杂真实场景的物理及动态品质接近独立原生参考。真实源码为事实，完整生产结果才是成果。

**唯一施工入口**：[Transport × Execution/Temporal 联合生产迁移](core-reset/transport-replan-v2.md)。当前处于 **SOURCE_MIGRATION（三层物理短路架构联合切换：4级联 3D Split Radiance Cascades `SRC-GI` + 直接光学短路 + WGSL ReSTIR DI + VSM主干阴影；`TRANSPORT` 正式状态仍 ACTIVE、未准出）**。

| 正式产品 | 状态 | 独立准出边界 |
|---|---|---|
| BASELINE | COMPLETE；原 B-C1 UNCOVERED / RED 永久保留 | 真实现状冻结与证据资格 |
| GEOMETRY_VISIBILITY | COMPLETE；原 G-C/P/X 合同 | 真实几何、可见性、双网格同质量净胜 |
| TRANSPORT | ACTIVE；T-C1..4、T-P1、T-X1..3 仍 UNCOVERED | 真实完整物理与生产净成本 |
| EXECUTION_TEMPORAL | AWAITING_APPROVAL（形式依赖 T）；相交实现纳入同一联合候选 | 真实工作、资源、动态多信号、净成本；不得提前签发 |
| INTEGRATION | AWAITING_APPROVAL（形式依赖 E） | 完整场景、真实质量/性能、设备范围与生命周期 |

## 2026-12-30 核心光传输三层短路架构切换检查点

- **架构替换完成（`VERIFIED_UNCOMMITTED`，非整卡准出）**：彻底物理移除 111 MiB 多波次 `SecondaryTransport`、旧屏幕探针软件 CWBVH-8 追踪（`GiScreenProbes`）、世界卡片中间层（`GiWorldCard*`）、旧透明续跳（`GlassSecondaryTransport` / `SolidGlassAlphaContinuation`）及历史移植脚手架（`tools/fsr3-port` 等）。
- **现役生产核心**：
  1. **全局光照（`SrcGiRuntime` + `src_gi.ts`）**：4 级联 3D Split Radiance Cascades（`C0` 2-Pass SPD HZB 屏幕接触区间 + `C1..C3` 硬件三线性 3D `GiWorldSdf` 距离区间 + Solstice 相机深度防膨胀透穿校验 + 99.6% 空间容量 `SHaRC 2.0` 全闭包表面辐射缓存），直接输出 `SH-L1` 漫反射、方向可见性及 `8×8` `octFiltered` 宽瓣反射锥（`roughness >= 0.28` 零反射光线）。
  2. **反射与玻璃折射（`HybridReflectionsRuntime` + `SolidGlassRefractionPass`）**：屏幕内 `sssr_march` / `tr_try_screen_refraction` 命中当帧 HDR 或 1 像素 `G-Buffer + SHaRC 2.0` 直接求值；屏幕外及多界面固体介质统一走单次 `Core8 CWBVH-8` + `SHaRC 2.0` / 物理环境闭合，消除重复 `separateSceneDirect` 几何通道。
  3. **直接光与主阴影（`OpaqueDeferredLightingPass` + `SunShadowPass`）**：全随机 `WGSL ReSTIR DI`（`allStochastic = true`，退役全屏 `DetDirect` 多光源循环与 25.9 MiB 确定性缓冲）；`VSM` `8×8` PageHZB 主干短路（`[10 m, 12 m]` 近场接触阴影交接，关闭生产冗余 `DistanceHalo`）。

## 历史原件与治理边界

- 唯一机器合同 [plan](core-reset/plan.json)；原 [issues](core-reset/issues.json)、[prior evidence](core-reset/prior-evidence.json)、`.local/validation/` 全部历史真机收据（含既往失败对照）及 [历史归档](history/core-reset-2026-12-25/README.md) 保持不可变只读。
- 原 BASELINE（GTX 1650 Ti `.67`/native `74.95`/`148.71 ms`）、GEOMETRY_VISIBILITY（`.67`/native `84.10`/`153.88 ms`）及旧 `SecondaryTransport` 路线证伪收据（`254.27–433.05 ms`）均原样保留，不改判、不覆盖；正式 `T → E → I` 产品签发须待新架构自然场景质量与性能完整收据齐备后独立裁决。
