# EEngine Example Library

`examples/` 本身就是示例根目录。每个可运行示例持有自己的页面、入口、配置和资源；通用交互、资源插件与资产加载 helper 放在 `shared/` 和 `lib/`，不再用旧目录治理检查禁止真实共享代码。

```text
examples/
  modules/
    hello-cube/                           index.html + main.ts + scene.ts + vite.config.ts
    sky-atmosphere/                       index.html + main.ts + scene.ts + vite.config.ts
  integrated/
    bistro-texture-compression/            index.html + main.ts + example.json + tsconfig.json + vite.config.ts
    dungeon-warkarma-texture-compression/  同结构，资源在示例自己的 assets/ 下
    # production GI (scheme S) is an engine setting; no Surfel/SCGI runtime
  assets/                                 引擎与 validation 共用的测试资源（不属于任何单个示例）
  shared/  lib/                           共用交互、资源插件与资产 helper
  tests/                                  示例自有 helper 的定向测试
  package.json  tsconfig.json  vite.config.ts  README.md
```

## 当前示例

示例相机默认视野角统一45°。

Bistro 与 Dungeon 默认使用低率 SSSR 和 `Fast` XeGTAO。可在「光照」选择 `quarter-rate` SSSR 与 `Performance` XeGTAO，以复现 V6 性能档。两项设置不改变输出分辨率。

| 示例 | 内容 | 独立命令 | 端口 |
| --- | --- | --- | --- |
| `integrated/zorah-virtual-geometry` | 完整公开 Zorah v2（含山体）：16.27 亿唯一源面、16988 个原始节点；SSE 2、基础双方向光、WASD 漫游 | `yarn demo:zorah` | 5186 |
| `integrated/sponza` | 完整离线 Sponza + Bistro 默认效果 + 生产 GI（性能档）；资产仅本地 | `yarn demo:sponza` | 5184 |
| `integrated/procedural-frontier` | 方案 A+B 混合 AAA 摄影测量前哨站与高山针叶林：2.44 GiB Poly Haven CC0 扫描素材经 Blender 5.2 实例化装配 + OEGPACK V5 / BC7 / 2K SVT 压至 161.8 MiB（15.1×），含 5,056 实例、1,333 棵 8×8 Impostor 冷杉、10 层 GPU 曲叶草海与 3D 蕨类/苔藓、砖石研究站、钢构雷达塔、龙门行车与全气象 | `npm --prefix examples run prepare:procedural-frontier` → `demo:procedural-frontier` | 5197 |
| `integrated/procedural-forest` | WickedEngine MIT 程序化四层阔叶混交林 + 全气象（W1–W7）：12 树种 8×8 64 射线 AO & `16³` 树冠体素 + 深度壳层光线步进 Impostor + 13 层 GPU 地被实时生态重算 | `npm --prefix examples run demo:procedural-forest` | 5189 |
| `integrated/vegetation-forest` | 原版 Poly Haven 双通道 AAA 松林：4,008 整株树 + 46 树种 Impostor + 15 万+ GPU 草海/Bend SSS + M1 风/次表面 + M4 静动分离 VSM | `npm --prefix examples run demo:vegetation-forest` | 5188 |
| `integrated/bistro-texture-compression` | Bistro Exterior + authored materials + BC texture product；默认 Cooked，`?mode=raw` 走浏览器 Raw cook | `yarn demo:bistro` | 5174 |
| `integrated/dungeon-warkarma-texture-compression` | Dungeon Warkarma 离线 cook 几何与 BC 贴图；控件与渲染默认值与 Bistro 示例一致 | `yarn demo:dungeon` | 5176 |
| `modules/hello-cube` | 普通 Mesh / Geometry + `renderer.prepare(scene)`；用户不操作 cooker / GPU publication | `yarn demo:hello-cube` | 5177 |
| `modules/hello-hdr-gltf` | Venice Mask glTF + Venice Sunset authored HDR IBL / 可见背景，含运行时输出控制 | `yarn demo:hello-hdr-gltf` | 5178 |
| `modules/forest` | 选择一个静态树 GLB，10 区 × 10k InstanceSet；100 条增量移动、中间区域卸载 / 重载，不缩规模 | `yarn dev` 后打开 `/modules/forest/` | 5173 |
| `modules/xegtao-living-room` | 完整离线客厅；白模 / 原材质 / XeGTAO 诊断视图，自由第一人称观察 | `yarn demo:ao-room` | 5179 |
| `modules/sssr-kitchen` | 程序几何反射展厅；金属球、三档粗糙度地面、Clearcoat、移动目标与 SSSR 调试 | `yarn demo:sssr-kitchen` | 5182 |
| `modules/sky-atmosphere` | Mesa Commons 程序化户外场景；Physical Sky + VSM + FSR3 时域抗锯齿 | `yarn demo:sky` | 5175 |
| `modules/sky-weather-showcase` | 云海网格展厅：30 km Mesa 网格地面、中心建筑/PBR 几何广场、Scene.weather 体积云影、Froxel 雾与 24h 自动曝光 | `npm run demo:sky-weather` | 5196 |
| `modules/virtual-texture` | 复用原离线地面与 Island Tree；8K VT + BLEND + Physical Sky + VSM + FSR3 | `npm run demo:vt` | 5189 |
| `modules/weather` | 离线程序化山谷、物理天空、云影与空间雾的五组预设 | `npm run demo:weather` | 5187 |
| `modules/transparency` | 独立 K=4 OIT 材质展厅与手动层叠压力预设 | `npm run demo:transparency` | 5188 |
| `modules/sea-island` | 程序化海岛空示例：物理天空、三层体积云、高度雾、VSM；岛体、竹林、水面、月夜按阶段接入 | `npm run demo:sea-island` | 5192 |
| `modules/foliage-lab` | 全链路植被能力实验室：复用 18 种植被原型 + 2 层 GPU 草海，四层写实生态谷、18 物种左 3D/右八面体同框廊、1.2 km LOD/树影跑道、青蓝切换边界热力与 1万–10万株压测 | `npm run demo:foliage-lab` | 5193 |

每个示例目录里的 `example.json` 只描述该示例本身（`id`/`title`/`description`/`tags`），不再有数字分类或全局排序字段。

## 共享参数面板

16 个运行时示例统一使用零依赖原生 DOM 左侧双主题烟熏玻璃面板（顶栏内置纯图标日/月主题切换），左侧竖向图标栏固定为 8 个正交一级分类：“场景、相机、环境、光照、后处理、几何、性能、诊断”。共享模块提供完整 VSM / XeGTAO / SSSR / GI 参数与预设恢复，实时帧率曲线与显存分布集中在「性能」页（2 Hz 惰性刷新，非激活页零开销），`EEngine DevTools` 统一在「诊断」页开关控制并共享同套玻璃主题样式，无角落浮窗或顶部状态遮挡。

新增示例与参数的接入约定见 [共享面板说明](shared/debug-panel.md)。`integrated/xegtao-lab` 也接入同一面板，继续使用完整 Dungeon 资产。

## 共享加载界面

共享加载界面采用极简黑白无边框排版（自动同步深色纯黑 / 浅色纯白极简主题），无发光卡片与冗余品牌装饰。顶部 2px 细线总进度条、轻字重百分比、启动期 60fps 真实耗时与下方 7 条并行泳道细线进度严格基于真实引擎事件（`initializeReadyAtMs`、`publicationBuildMs`、`nativeMaterialsMs`、`PipelineCompilationQueue` 实时编译数与 `firstSubmittedAtMs / firstCompletedAtMs`）连续推进，绝不按计时器伪造进度。GPU 首张场景画面完成即表示启动就绪，进度到 100% 并平滑淡出，包括既有 bootstrap 快速首帧；退场后立即销毁启动期计时动画，零常驻开销。完整材质、纹理、几何和阴影的后续细化继续由原渲染循环推进，`view-settled`、容量受限或后台编译均不得成为新增的全屏启动前置。百分比终点表示首帧启动完成，不表示全部资产驻留或画质收敛。GI / AO / SSSR 的历史收敛不由此宣称。

示例在启动前创建 `ExampleLoadingScreen`，通过 `initialize`、`prepare` 和 `task(stage, detail, callback)` 记录真实操作。离线 `loadCookedScene` 复用已登记会话；Raw GLB 与 HDR 使用各自 Promise 边界。Loader 失败入口调用 `fail(error)`，释放调用 `cancel()`；失败后的清理保留错误界面，页面离开则解除计时器与监听。Forest 在选择模型前明确等待输入。UI 不增加 GPU submit/readback，不更改资源预算、效果设置或加载顺序。

定向检查：`node --test tests/loading-state.test.mjs`；真实浏览器检查：`node tests/loading-screen-browser.mjs`（默认示例服务 `http://127.0.0.1:5199`，可通过 `EENGINE_EXAMPLES_URL` 指定）。视觉参考为用户提供的 `eengine.html`；本地 CSS 重新实现布局，不依赖其 Tailwind CDN、远程字体或模拟计时脚本。

2026-11-15 验证：全库 TypeScript、Hello Cube 生产构建、16 项相关定向测试与四项加载界面浏览器回归通过；另检查 HDR、GI、VT Terrain、Sponza、Bistro、Dungeon 的首帧退出。Weather 本机资产报 `geometry requires OEGPACK V6.0; recook source`，已确认错误可见，未记为正常加载通过；Zorah 完整资产与 Forest 模型加载未在本轮额外运行。截图及检查结果保存在 `.local/loading-screen/`，不代表整 Renderer 画质或性能资格。

## 运行

新克隆或新 Git worktree 不会随分支获得忽略的 `.local/assets/` 离线发布包。先用无需 Cook 的 [Hello Cube](http://127.0.0.1:5173/modules/hello-cube/) 确认示例服务和 WebGPU 可用。Bistro 和 Dungeon 默认走 Cooked；缺少 `release.json` 或发布依赖时，先恢复完整的对应发布包，再启动示例。已有完整包无需重新 Cook。

```powershell
Set-Location examples
yarn install

yarn dev                 # 5173，一个 dev server 提供全部示例
yarn cook:zorah          # 完整公开 Zorah，Native source receipt 校验、发布及独立验证
yarn demo:zorah          # 5186，完整 Zorah 虚拟几何与自由漫游
yarn demo:sponza         # 5184，离线 Sponza 综合效果
yarn demo:procedural-forest # 5189，WickedEngine 程序化四层阔叶混交林 + 全气象（W1–W7 + 64 射线 AO Impostor）
yarn demo:vegetation-forest # 5188，原版 Poly Haven 双通道 AAA 写实松林（M1–M4 全链路）
yarn demo:bistro         # 5174，只启动 Bistro 示例
yarn demo:dungeon        # 5176，只启动 Dungeon 示例
yarn demo:hello-cube     # 5177，只启动 Hello Cube 模块
yarn demo:hello-hdr-gltf # 5178，只启动 HDR + glTF 模块
```

`yarn dev` 下各示例页面的地址：

```text
http://localhost:5173/integrated/bistro-texture-compression/index.html
http://localhost:5173/integrated/dungeon-warkarma-texture-compression/index.html
http://localhost:5173/integrated/procedural-forest/index.html
http://localhost:5173/integrated/vegetation-forest/index.html
http://localhost:5173/modules/hello-cube/index.html
http://localhost:5173/modules/sky-atmosphere/index.html
```

单示例命令用 `--port` 覆盖端口即可（`yarn demo:bistro -- --port 5180`）。每个示例的 `vite.config.ts` 都是自包含的：自己的 `root`、端口、COOP/COEP 头、`fs.allow`、资源插件和构建入口，不读取其他示例的配置。

没有离线包时，Dungeon 可用 `?mode=raw` 加载现有源 GLB（不含 Playground）；Bistro 的 `?mode=raw` 需要原始 Bistro GLB，`?mode=raw&fixture=1` 仅用于验证小样例的启动链。两个 Raw 入口都使用单 Worker 几何 Cook，避免自动选中的 pthread 配置在首批几何规划中挂起。离线发布目录与生成命令见下文。

## 检查与构建

```powershell
yarn typecheck      # 全库 typecheck
yarn typecheck:sky  # 单个模块示例 typecheck
yarn test           # 示例 helper 的定向测试
yarn build          # typecheck + integrated/modules 示例一起构建到 examples-static/
yarn build:dungeon  # 单个综合示例构建
yarn build:hello-cube # 单个基础模块构建
yarn build:sky      # 单个模块示例构建
```

`build:*` 输出写在 `examples-static/integrated/<name>/` 或 `examples-static/modules/<name>/`，该目录与其他构建产物一样不入库。

## 资源归属

- Cook 产物按模型集中在 `.local/assets/<模型名>/`，不按 cook/cooked/metadata 拆分顶层目录，也不再写进示例源码目录。
- 每个模型目录直接包含 `release.json`、`releases/`、`locators/`、`shards/` 等发布依赖；需要的 `scene-info.json` 放在同一目录。中间文件、进度和缓存收在该模型目录的 `.cook/` 中，不向浏览器开放。
- 示例保留既有浏览器 URL，由 `lib/local-assets-plugin.mjs` 只读挂载对应模型目录；dev 支持 GET/HEAD 与字节 Range，静态构建核验并复制同一个 release 的完整闭包。不会开放整个 `.local`。
- 当前模型目录包括 `dungeon`、`dungeon-playground`、`hello-hdr-gltf`、`sponza`、`xegtao-living-room`。AO 与 Dungeon 共享 `dungeon`，不重复 cook；GI Lab（`modules/gi-lab`，`npm run demo:gi`）为纯程序化示例无需 cook；Bistro 不属于本轮必需资产。
- 完整 Zorah 使用 `zorah` 模型目录，独占 CAS 与运行记录位于 `.cook/`，不复制源模型；参见 [Zorah 示例](integrated/zorah-virtual-geometry/README.md)。历史 3.58 亿面测试包继续保留为独立基线，不作为完整示例输入。
- 在 `examples/` 运行 `npm run assets:check` 检查本机发布包；缺失或旧格式时，恢复已验证的完整当前格式包，或用对应 `cook:*` / `prepare:*` 命令生成，不回退到旧 ABI。`cook:bistro` 和 `cook:bistro-smoke` 分别生成 Bistro 与小型 fixture 发布包。
- 原始模型、HDR 与许可证仍放在已有源资产目录（包括 `.local/models/`）；纯程序化示例不需要额外 cook。Hello HDR GLTF 使用当前 `loadAssetRelease` 离线包；源 GLB 仅用于来源追溯和重新 cook，静态部署不复制源 GLB。
- `examples/assets/` 保留共享源模型和 fixture；Dungeon 源模型由综合示例自己的 `assets/dungeon_warkarma.glb` 提供。共享代码使用 `shared/` / `lib/`，不通过恢复旧目录结构规则来限制实际消费者。

## 定位

Example Library 是开发与观察入口，不是 Browser Validation Runner，也不是正式 benchmark。页面可运行、typecheck 或静态构建通过，都不能单独作为 Renderer 正确性或性能证据。
