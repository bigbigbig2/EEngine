---
id: readme
state: current
verifies:
  files:
    - engine/src
    - validation
    - docs
---
# EEngine 文档导航

从任务对应的源码和直接消费者开始。跨模块读 [Native Shading](architecture/native-shading.md)，选择检查读 [VALIDATION](VALIDATION.md)，查公开 API 读 [仓库 README](../README.md#user-api)。

## 模块入口

选与当前任务相关的一行。设计记录目标，执行记录实施、尚欠的工作和验证版本。

| 模块 | 设计 | 执行 |
| --- | --- | --- |
| 总体路线 | [路线](design/eengine-feature-expansion-roadmap-2026-10.md) | [记录](implementation/eengine-feature-expansion-execution-2026-10.md) |
| 原生比例 1.0 性能 | [设计](design/eengine-native-scale1-performance-reconstruction-2026-11.md) | [记录](implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md) |
| PerfV6 · 时域、Present 与晴空 | [设计](design/eengine-v6-m1-native-temporal-post-sky-2026-11.md) | [记录](implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md) |
| PerfV6 · 虚拟几何剔除与执行 | [设计](design/eengine-v6-m3-virtual-geometry-gpu-culling-2026-11.md) | [记录](implementation/eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11.md) |
| PerfV6 · NativeSurface、方向光与 VT 采样 | [设计](design/eengine-v6-m2-native-surface-directional-vt-2026-11.md) | [记录](implementation/eengine-v6-m2-native-surface-directional-vt-execution-2026-11.md) |
| PerfV6 · SSSR、XeGTAO 与天气 | [设计](design/eengine-v6-m5-screen-space-weather-2026-11.md) | [记录](implementation/eengine-v6-m5-screen-space-weather-execution-2026-11.md) |
| PerfV6 · VT 驻留与 VSM 失效 | [设计](design/eengine-v6-m4-vt-vsm-locality-2026-11.md) | [记录](implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md) |
| PerfV6 · 启动与帧资源 | [设计](design/eengine-v6-m6-startup-frame-resources-2026-11.md) | [记录](implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md) |
| 场景、实例发布与 View | [设计](design/eengine-user-world-runtime-boundaries-2026-10.md) | [记录](implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md) |
| 初始化调度 | [设计](design/eengine-initialization-scheduling-2026-10.md) | [记录](implementation/eengine-initialization-scheduling-execution-2026-10.md) |
| 虚拟几何启动驻留 | [设计](design/eengine-geometry-residency-startup-2026-10.md) | [记录](implementation/eengine-geometry-residency-startup-execution-2026-10.md) |
| 虚拟几何、可见性及 Query | [设计](design/eengine-virtual-geometry-reconstruction-2026-11.md) | [记录](implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md) |
| Offline Asset Compiler | [设计](design/eengine-offline-asset-compiler-2026-11.md) | [记录](implementation/eengine-offline-asset-compiler-execution-2026-11.md) |
| 普通图片传输与驻留 | [设计](design/eengine-extreme-web-asset-compression-2026-10.md) | [记录](implementation/eengine-extreme-web-asset-compression-execution-2026-10.md) |
| 流式 VT RDO-BCn / OEIM | [设计](design/eengine-v5-vt-rdo-bc-streaming-2026-11.md) | [记录](implementation/eengine-v5-vt-rdo-bc-streaming-execution-2026-11.md) |
| Surfel GI V2（生产） | [设计](design/eengine-surfel-gi-v2-2026-11.md) | [记录](implementation/eengine-surfel-gi-v2-execution-2026-11.md) |
| GI V3（隔离，停在 M6 前） | [设计](design/eengine-gi-v3-surface-radiance-2026-11.md) | [记录](implementation/eengine-gi-v3-execution-2026-11.md) |
| SSSR V4 | [设计](design/eengine-sssr-v4-fixed-rate-2026-11.md) | [记录](implementation/eengine-sssr-v4-fixed-rate-execution-2026-11.md) |
| XeGTAO V3.1 | [设计](design/eengine-xegtao-v3-fixed-rate-2026-11.md) | [记录](implementation/eengine-xegtao-v3-fixed-rate-execution-2026-11.md) |
| VSM | [设计](design/eengine-vsm-quality-2026-10.md) | [记录](implementation/eengine-vsm-quality-execution-2026-10.md) |
| Temporal / FSR3 | [设计](design/temporal-fsr3-unification.md) | [记录](implementation/temporal-fsr3-unification.md) |
| Transparency / Physical Environment | [设计](design/transparency-environment-final-design.md) | [记录](implementation/transparency-environment-execution-plan.md) |
| 植被覆盖 | [设计](design/eengine-foliage-coverage-2026-11.md) | [记录](implementation/transparency-environment-execution-plan.md#foliage-hash-20261111) |
| Pine Forest 资产管线 | [设计](design/pine-forest-eengine-asset-pipeline-2026-11.md) | [记录](implementation/pine-forest-eengine-execution-2026-11.md) |
| DevTools | [设计](design/EEngine-DevTools-System-Spec.md) | [记录](implementation/EEngine-DevTools-Execution-Plan.md) |

[实现与 owner](domains/README.md) · [合同](contracts/README.md) · [ABI 与产品格式](specs/README.md) · [WebGPU 能力](WEBGPU.md) · [来源](porting/README.md) · [ADR](adr/README.md) · [产品范围](PRODUCT.md)

PerfV6 的分支证据、主分支接线和待验证项见 [整合记录](implementation/eengine-v6-overall-convergence-2026-11.md)。

`state: current` 表示仍用于当前工作。`history` 供追溯，`generated` 是生成产物。旧执行记录中的 retired 工具命令只有历史意义。新增工作更新所属模块的一份设计或执行记录，源码、统计和结果采用该记录的直接引用。

<details>
<summary>历史分支与诊断</summary>

- B++ 分频渲染 [设计](design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md) / [生产恢复](implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#production-recovery)
- World/View 全量重构 [设计](design/eengine-final-architecture-reconstruction-design-2026-11.md) / [Phase 1 终止与恢复](design/eengine-final-architecture-reconstruction-execution-plan-2026-11.md#phase1-terminated-restoration)
- SCGI [设计](design/eengine-scgi-reconstruction-2026-10.md) / [执行](implementation/eengine-scgi-reconstruction-execution-2026-10.md)
- Texture V4 [设计](design/eengine-v4-texture-compression-2026-10.md) / [执行](implementation/eengine-v4-texture-compression-execution-2026-10.md)
- 上一版 Geometry Cook Runtime [设计](design/eengine-geometry-cook-runtime-reconstruction-2026-11.md) / [执行](implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)
- [早期方案](archive/) · [审查](reviews/) · [性能诊断](performance/README.md)

</details>
