---
id: modules/readme
state: current
verifies:
  files:
    - docs/MASTER.md
    - docs/modules/M0-truth-and-roofline.md
    - docs/modules/M1-surface-geometry-vt.md
    - docs/modules/M2-direct-lighting-shadows.md
    - docs/modules/M3-ao-and-diffuse-gi.md
    - docs/modules/M4-reflections-and-roughness.md
    - docs/modules/M5-atmosphere-media-glass-weather.md
    - docs/modules/M6-temporal-tsr-translucency.md
    - docs/modules/M7-full-stack-portability.md
---

# M0–M7 回归域查询

**没有独立顺序、状态或裁决阈值。** 先看 [MASTER](../MASTER.md)，再按 [Runbook](../design/eengine-universal-runbook.md) 的当前大卡与所需验收条款取本表。旧实验与失败保存在冻结快照，历史标签不构成验收。

| 回归域 | 关联阶段（非依赖） | 场景 |
|---|---|---|
| [M0 · 真值、计量与负控](M0-truth-and-roofline.md) | R0、R8 | pg-m0-calibration / pg-lighting-parity |
| [M1 · 可见性、材质、资产](M1-surface-geometry-vt.md) | R0、R1、R2、R3 | pg-range-surface-vt |
| [M2 · 光空间与直接光](M2-direct-lighting-shadows.md) | R2、R3 | pg-range-direct-shadows |
| [M3 · 漫射 GI 与近场 AO](M3-ao-and-diffuse-gi.md) | R3、R5 | pg-range-gi-ao |
| [M4 · 反射与二次命中](M4-reflections-and-roughness.md) | R0、R4 | pg-range-reflections |
| [M5 · 大气、天气、介质、玻璃](M5-atmosphere-media-glass-weather.md) | R0、R6 | pg-range-weather-glass |
| [M6 · 时域、透明与后处理](M6-temporal-tsr-translucency.md) | R0、R7 | pg-range-temporal-tsr |
| [M7 · 全栈能力覆盖与发布](M7-full-stack-portability.md) | R8 | pg-lighting-parity / pg-range-m1-m4-showcase / 真实场景 |
