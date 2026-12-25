---
id: modules/m3-ao-and-diffuse-gi
state: history
verifies:
  files:
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/gi/gi_surface_cache_cwbvh8.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/render/ao/AmbientOcclusionSettings.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - examples/modules/range-gi-ao/scene.ts
    - engine/src/shaders/gi/gi_screen_trace.ts
---

# M3 · 漫射 GI 与近场 AO

**历史回归域索引，不是现役任务或通关记录。** Core Reset 的现役状态见 [MASTER](../MASTER.md)，真实产品和验收见 [机器计划](../core-reset/plan.json)、[VALIDATION](../VALIDATION.md)。历史 R/M 仅用于定位原始场景和证据。

- 关联：R3、R5；[架构书](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §3.3、§9.3–9.5。
- 直接合同：HIZ → screen/世界分流 → 世界缓存/方向场 → 241、372、345；AO 有范围归属。
- 对照入口：pg-range-gi-ao。先按当前卡选一个切片，不默认全跑。
- 覆盖：薄前景和窗后灯、正反向射线、切向检查、漏光、黑白窗互换、白炉、慢位移、灯阶跃与历史有效性。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M3-ao-and-diffuse-gi.md)，不得据此恢复旧流程。
