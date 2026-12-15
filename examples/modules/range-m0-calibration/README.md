# M0 Calibration Range · 真值标尺与动态校准靶场

独立 M0 靶场页面（[M0 模块卡](../../../docs/modules/M0-truth-and-roofline.md)），供自动化真值对账与可选交互目视检查复用。

## 4 个校准机位

| 按键 | 机位 ID | 核验内容 |
| --- | --- | --- |
| `1` | `calibration` | 解析光（点/聚/面光 + 物理天空）、纯原生 Cycles `Principled BSDF`（金属/电介质/清漆）、彩色漫反射反弹 |
| `2` | `furnace` | 13 球白炉能量守恒架（电介质 × 5、金属 × 5、清漆 × 3，`setLightPreset("furnace")` 下为纯 1.0 均匀环境） |
| `3` | `glass` | 大面积半透明玻璃隔断（`alpha = 0.35`）+ 高对比度棋盘格背景，专测 `G-6` `post_translucency_hdr` 全像素显像自检（`excludedTransparentFraction == 0`） |
| `4` | `dynamic` | 60 FPS 并发运镜 + 移动刚体 + 绕轨点光源 + `HDR > 100` 自发光信标（`[120, 100, 80]`），专测 `dynamic-t1.mjs --event combined-camera-box-light` |

## 快捷键

- `1`–`4`：切换机位
- `P`：暂停 / 恢复
- `M`：切换刚体与局部光并发运动
- 点击画布后 `WASD` + 鼠标自由漫游
