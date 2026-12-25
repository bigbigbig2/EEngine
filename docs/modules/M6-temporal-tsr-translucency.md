---
id: modules/m6-temporal-tsr-translucency
state: history
verifies:
  files:
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/shaders/native/native_temporal_seed.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/render/surface/SurfacePresentPass.ts
    - engine/src/render/lighting/SolidGlassRefractionPass.ts
    - engine/src/shaders/lighting/solid_glass_refraction.ts
    - engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/PrecipitationPass.ts
---

# M6 · 时域、透明与后处理

**历史回归域索引，不是现役任务或通关记录。** Core Reset 的现役状态见 [MASTER](../MASTER.md)，真实产品和验收见 [机器计划](../core-reset/plan.json)、[VALIDATION](../VALIDATION.md)。历史 R/M 仅用于定位原始场景和证据。

- 关联：R0、R7；[架构书](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §2.5、§8.5、§9.4。
- 直接合同：TemporalSeed、光学速度 → NativeTaaRuntime → Separate → RCAS 与 Present。
- 对照入口：pg-range-temporal-tsr。先按当前卡选一个切片，不默认全跑。
- 覆盖：实体与镜像反向、低速爬行、去遮挡、HDR 脉冲、透明唯一色标、缩放、零强度与二次访问。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M6-temporal-tsr-translucency.md)，不得据此恢复旧流程。
