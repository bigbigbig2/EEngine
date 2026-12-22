---
id: modules/m4-reflections-and-roughness
state: current
verifies:
  files:
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts
    - engine/src/shaders/sssr/sssr_common.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/shaders/sssr/refl_hit_light.ts
    - engine/src/shaders/sssr/sssr_temporal.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

# M4 · 反射与二次命中

**回归域，不是实施卡或通关记录。** 从 [MASTER](../MASTER.md) 取得当前任务；依赖、提交与止损只见 [Runbook](../design/eengine-universal-runbook.md)。

- 关联：R0、R4；[架构书](../design/eengine-universal-rendering-2026-12-22.md) §3.2、§8.4、§9.1–9.3。
- 直接合同：Hi-Z → miss 压缩 → 查询、闭包与可见性 → 分瓣重建和时域。
- 对照入口：pg-range-reflections。先按当前卡选一个切片，不默认全跑。
- 覆盖：队列边界、镜中镜、粗糙度连续扫、移动灯条、清漆副瓣、屏外 VT、无关镜面增删与排序。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M4-reflections-and-roughness.md)，不得据此恢复旧流程。
