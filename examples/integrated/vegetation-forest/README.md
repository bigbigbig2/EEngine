# Vegetation Forest · 离线烘焙双通道写实松林示例

基于未修改原版 [Poly Haven Pine Forest](https://polyhaven.com/collections/pine_forest)（CC0）搭建的 **EEngine 全离线烘焙双通道 AAA 植被架构（M1–M4）** 完整交互示例。所有虚拟几何 LOD、离线常驻贴图、46 树种半八面体 Impostor 图集及 8 种 3D PBR 地被保覆盖率 Mipmap 链均已离线预烘焙，运行时 **0 WASM 几何烘焙、0 运行时 PNG 解码、0 运行时 Impostor 渲染烘焙**。

## 离线烘焙与运行

在仓库根目录执行：

```powershell
# 1. 首次或源资产变更时离线烘焙（输出至 .local/assets/vegetation-forest-cooked/）
npm --prefix examples run prepare:vegetation-forest

# 2. 启动示例开发服务
npm --prefix examples run demo:vegetation-forest
```

打开 `http://127.0.0.1:5188/integrated/vegetation-forest/index.html`（也可在 `npm --prefix examples run dev` 首页卡片直接进入）。

- 离线烘焙产物默认位于 `.local/assets/vegetation-forest-cooked/`（可通过环境变量 `VEGETATION_FOREST_COOKED_DIR` 覆盖），完全自包含：
  - `release.json` + 内容寻址分片：76 个宏观原型（74 树种/巨岩/遗迹 + `main_terrain` 三层 Splat 2K 地表 + `river_water` 溪流）、`12,699` 个实例的 `OEGPACK V5` 虚拟几何与 29 张离线常驻贴图（AVIF 10-bit 4:4:4 + 运行时 GPU Spark 瞬时转码 BC7/BC5/R8，兼顾 6.35 MiB 小体积与零 VT 页表间接寻址开销）。
  - `impostors-meta.json` + `impostors-atlas.bin.gz`：离线 WebGPU 实机预烘焙并 10-pass 扩边的 46 树种半八面体 Impostor Mip-0 图集（运行时 `DecompressionStream("gzip")` + `renderer.uploadPrebakedOctahedralImpostors` 单提交生成 Mip 链）。
  - `ground-cover-baked.json` + `ground-cover-baked.bin.gz`：通道 B 地形高度场、四通道生态密度图与 8 种原版 Poly Haven 3D PBR 地被网格 + 预扩边/预拟合 Castano 保覆盖率 Mip 链（Mip 0..9）。
  - `evening-sky-1k-aligned.hdr` 与 `forest-offline-meta.json`：对齐 Blender 太阳方位的原版暮光 HDRI 与精确 `modelIndex -> impostorLayer` / `foliageMaterialIndices` 映射表。

## 场景架构与特性

- **通道 A · 离线 AssetRelease 宏观整株树 + 溪流巨岩 + M2 预烘焙 Impostor**：经 `loadCookedScene` -> `loadAssetRelease` 流式挂接 `12,699` 个实例（含 `5,762` 处河道与岸畔苔藓巨岩），远景平滑切换至离线预烘焙的 46 树种半八面体图集（带体积树冠自遮蔽 AO 与 1-bit 滞回）。
- **通道 B · M3 真实 3D PBR 地被 GPU 散射 + Bend SSS**：直接上传预烘焙 8 种原版 3D PBR 地被 Mip 链，在独立 24 B/实例有界缓冲中实时 GPU 散射（对 `GpuScene` 增量为 **`0`**），叠加 Sony/Bend Studio 波前屏幕空间接触阴影。
- **原版暮光氛围与溪流水体**：原版 `evening_road_01_puresky` HDRI + 高度体积丁达尔光束，搭配还原至原版标高的 `river_water` 溪流网格与 SSSR 实时林冠倒影。
- **M1 共享物理底座**：Filament `41f996de8f` 直光 + IBL 双面次表面散射，配合 WickedEngine `0c97cfcd` 双帧全局风场（全 4 几何消费者同步 + 精确双帧运动向量）。
- **M4 VSM 静动分离 + WPO Disable Distance**：静态遗迹/地形/远树缓存在惰性 `staticAtlasDepth`（稳态吹风 0 静态页重绘），面板支持一键切换 **刚体高帧率档（`D_wpo = 0 m`）** 与 **近景动态摆影档（`D_wpo = 12 / 35 m`）**。

## 交互快捷键

- `1` / `2` / `3` / `4`：切换 4 个原版对标机位（溪流松林 Hero / 森林全景 / 林间近景 Trunk Near / Montaigle 遗迹）
- `Orbit` 模式：鼠标左键拖动环绕、滚轮缩放、右键平移
- `WASD` 自由行走模式：点击画面捕获鼠标，`WASD` 移动、`Q/E` 升降、`Shift` 加速、`Esc` 释放
- `Space`：暂停 / 继续风场动画
- `H`：显示 / 隐藏左上角标题与底部提示
- `` ` ``：打开 / 关闭 EEngine DevTools
