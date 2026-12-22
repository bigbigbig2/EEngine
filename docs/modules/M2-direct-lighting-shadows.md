---
id: modules/m2-direct-lighting-shadows
state: current
verifies:
  files:
    - engine/src/render/lighting/SunShadowPass.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/render/vsm/LocalVsmDirector.ts
    - engine/src/shaders/vsm/vsm_local_sampling.ts
    - engine/src/shaders/lighting/megalights_v2.ts
    - engine/src/render/lighting/SharedShadowVolumePass.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

# M2 · 光空间与直接光

**回归域，不是实施卡或通关记录。** 从 [MASTER](../MASTER.md) 取得当前任务；依赖、提交与止损只见 [Runbook](../design/eengine-universal-runbook.md)。

- 关联：R2、R3；[架构书](../design/eengine-universal-rendering-2026-12-22.md) §2.2、§2.4、§3.1、§9.2。
- 直接合同：Receiver demand → atlas/未决 mask → SunShadow、LocalVSM、MegaLights、命中着色。
- 对照入口：pg-range-direct-shadows。先按当前卡选一个切片，不默认全跑。
- 覆盖：方向与局部投影分别统计；三环、投影 seam、移动半影、薄片彩透、弱灯与第 129 个候选。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M2-direct-lighting-shadows.md)，不得据此恢复旧流程。
