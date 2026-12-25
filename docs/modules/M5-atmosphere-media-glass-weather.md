---
id: modules/m5-atmosphere-media-glass-weather
state: history
verifies:
  files:
    - engine/src/render/environment/AtmosphereLutResources.ts
    - engine/src/render/environment/AtmosphereView.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/PrecipitationOcclusionPass.ts
    - engine/src/render/lighting/SolidGlassRefractionPass.ts
    - engine/src/render/lighting/RefractiveCausticsPass.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/lighting/solid_glass_refraction.ts
    - engine/src/shaders/lighting/refractive_caustics.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
---

# M5 · 大气、天气、介质、玻璃

**历史回归域索引，不是现役任务或通关记录。** Core Reset 的现役状态见 [MASTER](../MASTER.md)，真实产品和验收见 [机器计划](../core-reset/plan.json)、[VALIDATION](../VALIDATION.md)。历史 R/M 仅用于定位原始场景和证据。

- 关联：R0、R6；[架构书](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §3.4、§8.2–8.3、§10。
- 直接合同：场景查询/介质快照 → 346/347、玻璃、焦散与光学运动 → 当前帧合成。
- 对照入口：pg-range-weather-glass。先按当前卡选一个切片，不默认全跑。
- 覆盖：黑场、界面编号、TIR、OMM 孔洞、密室与窗接缝、光柱、闪电熄灭、降水/积雪和关闭后的资源退休。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M5-atmosphere-media-glass-weather.md)，不得据此恢复旧流程。
