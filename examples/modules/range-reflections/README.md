# M4 · 混合镜面反射与全粗糙度连续性专治靶场（`range-reflections`）

对应模块书：[M4-reflections-and-roughness.md](../../../docs/modules/M4-reflections-and-roughness.md) · 自动化用例：`validation/labs/proving-ground/pg-range-reflections/`。

## 6 个无纹理照妖镜展区

1. **`roughness-ramp`（键 `1`）**：`r = 0.002, 0.05, 0.12, 0.20, 0.25, 0.30, 0.35, 0.45, 0.55, 0.70, 0.90` 金属与电介质双套阶梯（直视竖板 + 75° 掠射地砖），专查 `r = 0.25 / 0.35 / 0.50` 无台阶断层、能量掉坑与屏边黑切。
2. **`offscreen-hitlight`（键 `2`）**：100% 位于相机身后的强阳光几何条纹/红墙倒影，正面三块无纹理镜面（`r = 0.02 / 0.15 / 0.35`）+ 满幅边角镜面地砖，专查 MTF50、精确三角 HitLight、屏边无缝与零 SHaRC 马赛克。
3. **`clearcoat-curved-extreme`（键 `3`）**：双瓣清漆（`r_coat = 0.02` + `r_base = 0.15 / 0.35 / 0.55`）+ 曲面铬球/柱 + 镜面对镜面 + 1 px 高亮灯条，专查底瓣降噪、3D Fermat 虚拟运动与能量守恒萤火虫抑制。
4. **`overflow-hall`（键 `4`）**：全屏 `> 90%` 低粗糙反射面湿地/镜面走廊，实测触发 `> 98,304` CWBVH-8 命中溢出，同时作为 60 FPS 低角度掠镜序列（`1.0×` 与 `0.67×` 双测）。
5. **`dynamic-mirror-cross`（键 `5`）**：静止镜面 + 曲面铬球 + 清漆面板前高速横穿自发光面板与彩色物体 + 开关点光源，专查 0 残影/0 拖影与即时亮度联动。
6. **`closed-furnace`（键 `6`）**：T3 全封闭等温多跳白炉（墙 `rho = 0.5, Le = 0.5 => L = 1.000`），内置 14 颗全粗糙度金属、电介质与双瓣清漆球体，验证 `1.000 ± 3%`、`maxEnergyGainRel == 0`。

## 快捷键与查询参数

- `1`–`6`：切换 6 个展区；`P`：暂停/继续；`M`：开/关动态动画；`L`：开/关动态点光源。
- 查询参数：`?view=roughness-ramp&gi=1&ssr=1&ao=1&renderScale=1&exposure=fixed&fixedExposure=1.4`
