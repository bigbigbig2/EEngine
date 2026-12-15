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
    - docs/modules/M7-full-stack-dual-gpu.md
---

# EEngine 模块设计书与专治靶场索引（M0–M7）

本目录是全引擎按严格依赖顺序拆分的 **8 份独立模块设计书**。每份文件严格限制在 `<= 15 KB`、采用统一五段式结构（① 职责与边界、② 物理模型与 Roofline 下限、③ 专治靶场规格、④ 自动化通关硬门禁、⑤ 当前源码真实差距），避免上下文膨胀与跨系统大杂烩。

全局总进度、五条防偏离铁律与串行推进规则见 [MASTER.md](../MASTER.md)。

| 模块书 | 主题 | 前置依赖 | 专属靶场 |
| :--- | :--- | :---: | :--- |
| [M0 · 真值标尺与 Roofline 地基](M0-truth-and-roofline.md) | 独立纯净 Cycles 静/动标尺、Roofline 硬件校准、死路自检 | 无 | `range-m0-calibration` |
| [M1 · 表面、几何、VT 与冷启动](M1-surface-geometry-vt.md) | OpenPBR 1.1、高光 AA、SW-OMM、MicroNTC、Uber-VT、PSO、几何流送 | M0 | `range-surface-vt` |
| [M2 · 直接光照与阴影](M2-direct-lighting-shadows.md) | VSM 2.0、SunShadow CWBVH、Local VSM、MegaLightsV2 Roofline | M0, M1 | `range-direct-shadows` |
| [M3 · 近场 AO 与多跳漫反射 GI](M3-ao-and-diffuse-gi.md) | 32-bit VBAO、多跳无偏 GI（SHaRC + ScreenProbes + CWBVH-8） | M0–M2 | `range-gi-ao` |
| [M4 · 混合镜面反射与粗糙度连续性](M4-reflections-and-roughness.md) | Hi-Z、64-Bin CWBVH-8、HitLight、真多级降噪、双瓣清漆 | M0–M3 | `range-reflections` |
| [M5 · 大气、云雾、天气与折射焦散](M5-atmosphere-media-glass-weather.md) | Hillaire 大气、无魔法常数云、Froxel 雾、空间天气、玻璃与焦散 | M0–M4 | `range-weather-glass` |
| [M6 · 统一时域重建与独立透明](M6-temporal-tsr-translucency.md) | 统一 TAA/TSR v2、真 Frozen History、R5 运动重投影、RCAS | M0–M5 | `range-temporal-tsr` |
| [M7 · 全栈总装与双卡终局验收](M7-full-stack-dual-gpu.md) | 全系统大场景联调 + RTX 2060 SUPER & GTX 1650 Ti 双卡终审 | M0–M6 | `range-full-stack` |
