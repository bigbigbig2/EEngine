# M1 Surface / Geometry / VT Proving Ground · 表面着色与虚拟纹理靶场

独立 M1 专治靶场页面（[M1 模块卡](../../../docs/modules/M1-surface-geometry-vt.md)），同时服务于自动化 Cycles 静态/动态对账、T3 OpenPBR 1.1 全族白炉校验、Roofline 审计与可选交互检视。

## 6 个测试机位

| 按键 | 机位 ID | 核验内容 |
| --- | --- | --- |
| `1` | `openpbr` | OpenPBR 1.1 全特性 12 球阵：`EON` 粗糙石膏 vs Lambert、`F82-Tint` 金/铜、`Thin-Film` 干涉、`Coat Darkening/Tint/IOR` 车漆/清漆、`Fuzz/Sheen` 丝绒、`Anisotropy` 拉丝金属、`KHR_materials_specular` 电介质/金属隔离 |
| `2` | `micro-mips` | 高频法线 Specular AA（`α² = r⁴`）斜面 + 高饱和棋盘格线性光 sRGB Mipmap 退化墙 + 镜像缩放/UV 接缝/退化微三角边角 |
| `3` | `vt-uber` | 64 材质混合 `>1K` VT + `<=1K` 常驻贴图 8×8 墙（全量归并入单一 Uber PSO + 零卡顿动态切换材质） |
| `4` | `foliage` | `4 m / 25 m / 80 m / 180 m` 高密 MASK 松针/叶片林（真实烘焙 `SparseOpacityMicromapN3` + G2 远景覆盖度保持） |
| `5` | `furnace` | 隔离 16 球 OpenPBR 1.1 全族白炉架（5 电介质 + 5 金属 + 6 OpenPBR 1.1 闭包，全白 `[1,1,1]` 能量守恒校验） |
| `6` | `dynamic` | 60 FPS 高速推拉/环绕运镜 + 动态刚体/光源（测试 Specular AA、线性 Mipmap 与材质切换零闪烁、零 PSO 卡顿） |

## 快捷键

- `1`–`6`：切换机位
- `P`：暂停 / 恢复
- `M`：切换动态运动与 64 材质实时参数切换
- 点击画布后 `WASD` + 鼠标自由漫游
