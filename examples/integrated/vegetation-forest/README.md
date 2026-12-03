# Vegetation Forest · 双通道写实松林示例

基于未修改原版 [Poly Haven Pine Forest](https://polyhaven.com/collections/pine_forest)（CC0）搭建的 **EEngine 通用双通道 AAA 植被架构（M1–M4）** 完整交互示例，取代旧版 207 万零件平铺示例。

## 快速运行

在仓库根目录执行：

```powershell
npm --prefix examples run demo:vegetation-forest
```

打开 `http://127.0.0.1:5188/integrated/vegetation-forest/index.html`（也可在 `npm --prefix examples run dev` 首页卡片直接进入）。

- 默认优先挂载 `.local/assets/vegetation-forest/`（高密 100% 树枝整株包 + 8 种原版 3D PBR 地被网格与 4 通道生态密度图；若不存在则回退到 `.local/validation/m5-pine-forest-pack/`）与原版 Poly Haven PBR 贴图目录 `D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2/images/`，均支持通过环境变量 `VEGETATION_FOREST_PACK_DIR` 与 `VEGETATION_FOREST_TEX_DIR` 覆盖。

## 场景架构与特性

- **通道 A · 宏观整株树 + M2 远景 Impostor**：59 个标准整株/遗迹/巨岩原型（100% 树枝保留、宽幅体积化针叶簇，`1,219,869` 唯一三角、`70.4 MiB`），共 **`7,865`** 个 `GpuScene` 实例（较旧版 2,068,190 拆件压降 **263×**）；启动时由 `renderer.bakeOctahedralImpostor` 在 GPU 上实机烘焙 46 个真实树种/幼树半八面体图集，近 VG ↔ 远 Impostor 带 1-bit 滞回平滑切换。
- **通道 B · M3 真实 3D PBR 地被 GPU 散射 + Bend SSS**：加载 `terrain_main` 真实 `256×256` 世界高度场与由原版 Blender **834,000** 处地被摆位烘焙而成的 `512×512` RGBA8 四通道生态密度图（R=林下草丛、G=羽状蕨类、B=林地苔藓、A=针叶落叶与枯枝），在独立 24 B/实例有界缓冲中实时 GPU 散射 8 种原版 Poly Haven `lod1` 3D PBR 网格原型（Castano/NVTT 保覆盖率各向异性 Mipmap + Scope 333 深度预通 + Scope 335 `equal` 1× 零过绘 PBR/法线/SSS 着色，对 `GpuScene` 增量为 **`0`**），并叠加 Sony/Bend Studio 波前屏幕空间接触阴影。
- **M1 共享物理底座**：Filament `41f996de8f` 直光 + IBL 双面次表面散射，配合 WickedEngine `0c97cfcd` 双帧全局风场（全 4 几何消费者同步 + 精确双帧运动向量）。
- **M4 VSM 静动分离 + WPO Disable Distance**：静态遗迹/地形/远树缓存在惰性 `staticAtlasDepth`（稳态吹风 0 静态页重绘），面板支持一键切换 **60+ FPS 刚体高帧率档（`D_wpo = 0 m`）** 与 **近景动态摆影档（`D_wpo = 12 / 35 m`）**。

## 交互快捷键

- `1` / `2` / `3` / `4`：切换 4 个经典机位（林间小径 / 森林全景 / 针叶逆光 / Montaigle 遗迹）
- `Orbit` 模式：鼠标左键拖动环绕、滚轮缩放、右键平移
- `WASD` 自由行走模式：点击画面捕获鼠标，`WASD` 移动、`Q/E` 升降、`Shift` 加速、`Esc` 释放
- `Space`：暂停 / 继续风场动画
- `H`：显示 / 隐藏左上角标题与底部提示
- `` ` ``：打开 / 关闭 EEngine DevTools
