# M6 · 统一时域超分重建（1:1 TAA / Native TSR v2）、光学视差与独立透明靶场（`range-temporal-tsr`）

对应模块书：[M6-temporal-tsr-translucency.md](../../../docs/modules/M6-temporal-tsr-translucency.md) · 自动化用例：`validation/labs/proving-ground/pg-range-temporal-tsr/`。

## 五大专区

1. **Z1 静态超分与细微结构（`z1-static-fine`）**：5°/15°/30° ISO-12233 斜边卡、西门子星、1 px 细栅栏/电线/百叶窗、高频法线砖墙、HDR `0.01..4096` 能量守恒阵列。
2. **Z2 亚像素慢推与高速去遮挡复活（`z2-motion-disocc`）**：`0.25 px/f` 极慢斜推（斜屋檐/门框）、`12–18 px/f` 前景刚体横穿高频砖墙/细栅栏（测 *History Resurrection* 0–3 帧恢复）。
3. **Z3 跨模块光学视差冲突走廊（`z3-optical-parallax`）**：薄壁平窗（`thickness = 0` 掠射高光）、高曲率倒像实心水晶球/双凸透镜、湿地面柱影水膜清漆与可选 Post-TSR 雨丝。
4. **Z4 `R5` 独立透明运动与多层重叠（`z4-r5-translucency`）**：移动磨砂半透窗框 + 透过半透玻璃看反向运动刚体 + 双层不同速半透板重叠。
5. **Z5 动态光照突变与极端边角（`z5-dynamic-lighting`）**：零 MV 开关灯/快速移影/闪电突变、瞬切（`cut`）、动态切换 `renderScale (1.0× ↔ 0.67× ↔ 0.50×)`、关闭态 `zero-tax`。
