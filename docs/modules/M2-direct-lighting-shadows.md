---
id: modules/m2-direct-lighting-shadows
state: history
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

**历史回归域索引，不是现役任务或通关记录。** Core Reset 的现役状态见 [MASTER](../MASTER.md)，真实产品和验收见 [机器计划](../core-reset/plan.json)、[VALIDATION](../VALIDATION.md)。历史 R/M 仅用于定位原始场景和证据。

- 关联：R2、R3；[架构书](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §2.2、§2.4、§3.1、§9.2。
- 直接合同：Receiver demand → atlas/未决 mask → SunShadow、LocalVSM、MegaLights、命中着色。
- 对照入口：pg-range-direct-shadows。先按当前卡选一个切片，不默认全跑。
- 覆盖：方向与局部投影分别统计；三环、投影 seam、移动半影、薄片彩透、弱灯与第 129 个候选。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M2-direct-lighting-shadows.md)，不得据此恢复旧流程。
