# Atmospheric Valley

独立自然环境示例。默认 **Golden Horizon — 晨光山谷**，物理天空、太阳、空气透视、三层云、Cloud Solar、VSM 与动态天空 IBL 使用现有生产实现。默认没有高度雾、局部雾、Bloom、SSSR 或 Surfel GI；renderScale 为 **1.0**，FSR3 用于时域抗锯齿。云自身沿用引擎既有四相重建分辨率。

在 `examples/` 运行：

```sh
npm run prepare:weather
npm run demo:weather
npm run typecheck:weather
npm run build:weather
```

开发地址：`http://127.0.0.1:5187/modules/weather/index.html`。5187 避开既有 Surfel GI / Sponza 端口。全库 Vite 也可使用 `/modules/weather/index.html`，此前先运行 `prepare:weather`。产物位于 `examples/examples-static/weather/`，通过 HTTP 服务该目录，入口仍为 `/modules/weather/index.html`。

## 场景和操作

五个完整预设：Golden Horizon、Clear Day、Cloud Passage、Sun Shafts、Valley Fog。切换会恢复太阳、曝光、风、时间、三层云、Fog RGB/相函数、局部介质、局部灯、Bloom、VSM、SSSR、FSR 与比例，避免状态串入。Cloud Passage 自动播放，其他预设暂停；可选择切换时保持相机。

四个机位：Panorama、Cloud Shadows、Volumetric Light、Valley Fog。鼠标左拖旋转、右拖平移、滚轮缩放；相机 Y 按同一确定性高度函数保持地面以上。它是 height-field 防穿，不是通用碰撞系统；远离 authored 地形边界自由观察时仍可能看见资产边缘。

Settings 默认隐藏，仍用 ExampleDebugPanel/Tweakpane；分组包括 Camera、Atmosphere & Sun、三层 Clouds、Fog RGB、Lighting、Display、Geometry 和 Diagnostics。公开 API 没有独立开关的太阳圆盘、BSM、云自阴影、动态 IBL 与 Tone Mapping 已明确标注。Bloom 是独立全局后处理，不是太阳散射或光柱的前置条件。

`H` 隐藏/恢复全部 UI，`Capture` 导出下一次实际提交画面的 PNG，画布本身不包含 DOM。DevTools 按钮和反引号保留；Diagnostics 支持 full/work/span/off 采样与逐帧 JSON 导出。work 是额外统计变体，不可拿其耗时冒充生产着色成本。GPU command elapsed、区间并集、阶段分布与 host 提交率分别保留；禁止将阶段 P50/P95 相加得到整帧。

## 地形预处理

`terrain.mjs` 是种子 71 的本地 authored height field：旧示例 value noise 基础、有限域偏移、不同尺度山体与谷线、平滑 ridge/channel、坡度/高度/空间变化 vertex colors。不是水力侵蚀移植。36×42 km 范围，448×448 cells，401,408 个源三角形；非均匀采样把预算集中到主要观察区。法线由高度差分生成，切线与 UV 方向一致；索引朝上。材质仅使用现有 PBR + vertex color，没有新 Terrain Shader。

`prepare.mjs` 生成 GLB，再直接复用 `readOfflineCatalog → compileOfflineGeometry → compileAssetRelease → publishScenePackage`，运行时 `loadCookedScene → loadAssetRelease`。保留原 Geometry Product/Virtual Geometry/LOD 与资源生命周期。无纹理场景跳过整套图像 cook，通过已有 compiler API 指定单任务、768 MiB process/assembly 上限、512 MiB 系统余量；其他离线工具默认不变。

生成物在仓库 `.local/assets/weather/`，不提交；Vite 复用 localCookedAssets 完整复制 release/locators/shards 到构建输出。`terrain-receipt.json` 用生成器与准备脚本 SHA256 判定复用；输入未变时不会重新生成/Cook。首次准备需要现有 Native Cooker 和新鲜 `engine/.test-dist`；若缺失，按 `docs/porting/geometry.md` 构建工具，先 `npm --prefix engine run build:test`。不会静默退回浏览器 Runtime Cook。发布前仍须保留完整资产闭包。

## 验收与实际限制

本轮实图、条件和计时见 集中实施记录（原文已精简删除，见 Git `7241c20a^:docs/implementation/weather-transparency-showcases.md`）。原始 PNG/JSON 位于仓库 `.local/showcase/`，不进入 Git。

Sun Shafts 使用公开 `Weather Field` 输入作者化的阴天云隙：孔隙沿太阳水平投影延伸以贯通1800m厚云，真实 Cloud Solar 遮挡与 Fog 散射形成可见光柱。该预设使用一层低云，Shape/Detail 设为0以保留明确云隙，不代表自然积云预设；Golden/Clear/Passage保持三层云Shape/Detail。没有透明锥体、发光平面或 radial blur。实图可见明确光路，但云孔轮廓仍偏规则，艺术自然度尚有提升空间。现有近场体积几何遮挡网格覆盖约1.5km，远山不能被描述为全距离精细体积阴影。此前只调太阳/加浓雾和放置岩块的失败试拍已撤除。

近景没有纹理、植被、侵蚀资产细节；大尺度山体轮廓仍可看出程序生成特征，云仍存在现有低分辨率重建的软化/条带。未加入 Blue Hour，因为没有完成低照度画质校准。启动已移除全量 Runtime Terrain Cook，但首次 GPU 管线准备仍需约几十秒，不能称秒开。当前没有修改 Weather Renderer 算法。
