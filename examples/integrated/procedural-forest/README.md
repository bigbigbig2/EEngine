# Procedural Forest · WickedEngine 程序化林间步道与草甸森林

完整复刻 **Wicked Engine（`turanszkij/WickedEngine`，MIT，commit `6c5d0e61f1e4`）** 的程序化地形、样条压路排斥、4 区域坡度/海拔生态、各向异性树丛聚落与 `pow8` 边界锐化草海算法，并驱动 **EEngine 双通道 AAA 植被系统（M1–M4）** 与纯 CC0 写实模型进行 1080p 高帧率实景验证。

## 离线生成与运行

在仓库根目录执行：

```powershell
# 1. 按指定种子（默认 3926）程序化生成并离线烘焙全套资产至 .local/assets/procedural-forest-cooked/
npm --prefix examples run prepare:procedural-forest
# 也可换任意种子生成全新地形与树丛格局：
# node examples/integrated/procedural-forest/prepare.mjs --seed=2026

# 2. 启动示例服务（独立端口 5189，不与 5188 冲突）
npm --prefix examples run demo:procedural-forest
```

打开 `http://127.0.0.1:5189/integrated/procedural-forest/index.html`（也可在 `npm --prefix examples run dev` 首页卡片进入）。支持 URL 参数 `?scale=1`（原生 AA）、`?scale=0.67`、`?clouds=0`、`?ao=0`、`?fsr3=0`、`?wpo=12`、`?weather=morningMist`（可选 `fairCumulus / morningMist / goldenDusk / lightRain / storm / snowfall / moonlitNight`）。

## 核移植的 WickedEngine 程序化算法（MIT）

实现位于 [wicked-terrain-port.mjs](./wicked-terrain-port.mjs)，完整 MIT 许可随附于 [WickedEngine-LICENSE.txt](./WickedEngine-LICENSE.txt)：

1. **链式地形 Modifier（`wiTerrain.h` / `wiNoise.h`）**：6-octave `PerlinModifier` + 扰动 `VoronoiModifier`（Shadertoy `MslGD8` 确定性实现）+ 高频微起伏与外围环抱林丘叠加，生成 `240 m × 240 m`（4×4 无缝分块）起伏林地与谷地。
2. **样条压路与水平溪床雕刻（`wiTerrain.cpp`）**：主林间沙土步道与南侧林地缓溪两条 Catmull-Rom 样条按 `splinefactor = 1 - smoothstep(0, 1, saturate(dist * amount²))` 压实路床并输出 `spline_blendmap_layers` 排斥蒙版，确保树木、巨岩与高草在步道边缘自然收束。
3. **4 区域物理生态权重与 5 层地形 Splat**：按坡度（`region1`）、低谷（`region2`）、山脊（`region3`）自动计算 `Base / Slope / LowAlt / HighAlt` 权重，叠加样条沙土步道合成 2K 写实反照率、1K 合成法线与 `512×512` 通道 B 地表根部融色图。
4. **世界空间确定性聚落散射（`ComputePropPlacements`）**：基于世界坐标网格 + SplitMix64 `mix_hash` + **各向异性椭圆树丛聚落（Anisotropic Grove Clumping）**与空间哈希防穿插松弛，按游戏引擎预算生成高密林木聚落、阳光草甸空地、溪畔苔岩与倒木（彻底剔除无意义远景碎石）。
5. **`pow8` 边界锐化与浏览器实时生态重算**：严格移植 `grass_band_weight` + `lerp(pow8(w), w, grassy_frac) * grass_noise * (1 - spline_factor)`；浏览器右侧面板支持实时调整草甸噪声种子、步道排斥强度与各层密度，实时刷新通道 B GPU 散射草海与地被。

## EEngine 双通道 AAA 植被与 W1–W7 动态气象配置

- **通道 A（宏观林海 + M2 整树 Impostor）**：精选 10 树种高写实 CC0 针叶树/幼树，离线烘焙为 10 层 `6×6 @ 128px` 整树合一半八面体 Impostor（共享联合包围球 + `ImpostorProxyFollower` 同帧同步切换 + 林冠体积微遮蔽）。
- **通道 B（M3 曲叶高草 + 3D PBR 地被 + Bend SSS）**：同时启用 **程序化 5 段弯曲高草叶片**（呈现 WickedEngine 标志性及膝阳光草海）与 **7 层 CC0 3D PBR 蕨类/草丛/苔藓/松针枯枝**，自带 Kaplanyan-Hill 几何高光 AA、地表 `albedoMap` 根部融色与 Bend SSS 接触影。
- **全新动态天空与全气象系统（W1–W7）**：直接由 `Scene.weather` 驱动 Hillaire 2020 4-LUT 动态物理大气与昼夜月光星空、Godot 4 Froxel 体积雾与云透射太阳光束、64³ 细节 2-Pass 物理积云与 2-Cascade BSM、Post-FSR3 全分辨率雨雪、W6 四位一体雷暴闪电、W7 地表湿润水洼涟漪/积雪、24h 自动曝光，以及自动联动至 `Scene.wind` 的统一风场（云、雨雪、树木与草海同风同向）。

## 交互快捷键

- `1`–`5`：切换 5 个自动由程序化样条与地形派生的无遮挡机位（林间步道 / 阳光草甸 / 溪畔苔岩 / 岭上全景 / 林荫逆光）
- `Orbit` / `WASD`：环绕或自由行走漫游
- `Space`：暂停 / 继续风场动画
- `H`：隐藏 / 显示 HUD
- `` ` ``：打开 / 关闭 EEngine DevTools
