# Dungeon Warkarma: Texture Compression

当前默认`assets/playground-cooked/`组合完整离线 Dungeon 与 playground；`assets/cooked/`是同一份 Dungeon 本体。固定High产物明确未执行完整质量选优，不把成功加载视为画质或性能验收。

独立复制 `bistro-texture-compression` 的页面、样式、太阳日历、控制项和场景加载代码，
默认加载本目录 `assets/playground-cooked/` 中的组合场景，包含 Dungeon Warkarma
及其周围的 playground。Dungeon 原始离线产物保留在本例 `assets/cooked/`。
VSM 和日期太阳默认开启：2026 年第 44 天（2 月 13 日）、13:00、纬度 35°、
经度 0°、直射太阳 2.20、天空能量 3.00，固定曝光 5。
引擎和 npm 依赖仍使用工作区版本；示例文件和模型资源不引用 Bistro 或 shared 示例目录。

VSM 面板提供以下实时调试参数，滑块松开后生效：

| 参数 | 默认值 | 用途 |
| --- | --- | --- |
| Filter | Vogel disk 4 samples | 也可切换稳定 2×2 或单点阴影 |
| Filter radius | 1.50 texel | 0–3，调整过滤宽度，不是物理光源软阴影半径 |
| Depth / Angular bias | 1 / 1 texel | 过大会使阴影脱离物体 |
| Coverage scale | 3.5× | 0.25–4，扩大范围会降低世界空间精度，并重建页面 |
| Level transition | 0.16× | 在 clip level 外缘与 coarse page 混合，减少层级硬切换 |
| Dirty page budget | 128 | 每帧最多选择的完整 dirty shadow 页；用于更快完成当前视图 |
| Rebuild pages / Reset VSM | — | 手动失效重建 / 恢复本示例推荐参数 |

Debug view 可选阴影可见度（白受光、黑遮挡）、实际采样 clip level，或页面状态
（绿 Fine、蓝 Coarse、紫 Missing、红 Stale、黄 Dirty、灰 Outside）。青色表示没有
caster 深度或物体不接收阴影。颜色经过现有显示映射；调试视图只用于检查，测画质或性能时关闭。

在 `examples` 目录运行：

```powershell
npm run cook:dungeon
yarn typecheck:dungeon
yarn build:dungeon
yarn demo:dungeon
```

`cook:dungeon` 先以 fixed High / VT 配置生成并发布 Dungeon 本体，再离线生成、组合和发布 playground。
它依赖已准备的原生几何 cooker、AVIF 工具、canonical resampler 和新鲜 `build:test` 输出。
`cook:dungeon-base` 只生成本体，供 AO 示例复用；两个页面都直接读取发布的 cooked 包。

页面：`http://localhost:5176/integrated/dungeon-warkarma-texture-compression/index.html`。
独立构建输出到 `examples-static/integrated/dungeon-warkarma-texture-compression/`，只包含已发布场景引用的几何、图片/精确段、目录和收据，不包含源 GLB 或搜索中间文件。
运行时的几何流式读取需要静态服务器支持 HTTP Range；开发服务器已提供支持。
`?mode=raw` 保留原始 Dungeon 的浏览器 cook 入口，不包含 playground；
`?fixture=1` 不切换到任何共享测试模型。

Playground 包含约 184×184 的大地面、8 段墙、15 个方块、15 个球体和 5 级台阶，
共 8 种 PBR 材质：哑光地面、混凝土、陶土、蓝色漆面、钢、金色金属、青绿橡胶、白瓷。
摆放使用固定随机种子，避开 Dungeon 的主体区域。相机取景覆盖建筑和周边物体，
不把巨大地面的边缘纳入自动取景。新增几何走既有离线 Geometry Product 路线，
与 Dungeon 在一次场景 publication 中发布。

重新生成并 cook playground（不重新编码 Dungeon 纹理）：

```powershell
node examples/integrated/dungeon-warkarma-texture-compression/build-playground.mjs
```

从仓库根目录重新 cook（工具链前提与 Bistro 相同）：
需要当前几何 Cooker、固定 libavif/libaom 工具及 canonical mip resampler。
纹理不再由离线原生 BC 编码器生成；完整搜索使用本地 evaluation GPU，须与其它 GPU 验证串行。

```powershell
npm install --prefix .local/offline-cook-deps pngjs@7.0.0 sharp@0.34.5 --no-audit --no-fund
node tools/test-build.mjs
$env:CXX = (Resolve-Path .local/toolchains/llvm-mingw-20261006-ucrt-x86_64/bin/clang++.exe).Path
node OEngine/tools/build-native-cooker.mjs
node OEngine/tools/build-image-resampler-native.mjs
$env:EENGINE_IMAGE_QUALITY = "high"
node OEngine/tools/cook-offline-scene.mjs examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb .local/models/dungeon-warkarma-cooked 1 --vt
node OEngine/tools/verify-offline-scene.mjs .local/models/dungeon-warkarma-cooked
node OEngine/tools/extreme-web-asset/scene-package.mjs .local/models/dungeon-warkarma-cooked examples/integrated/dungeon-warkarma-texture-compression/assets/cooked
node examples/integrated/dungeon-warkarma-texture-compression/build-playground.mjs
```

WebP 在离线阶段解码为原尺寸 straight RGBA，canonical mip 完整生成后编码为 AVIF，
alpha/coverage 使用独立精确段。`EXT_texture_webp` 的 source 在离线材质导入前解析。
VT 每张纹理完整评价 60 个候选，不删 mip、不先做 BC 往返。浏览器下载图片后由统一
Worker 准备，再由 GPU 编码并写入 BC 驻留页。publisher 校验最终目录、payload、
receipt 和完整 search report 后复制不可变依赖，最后原子替换 `scene.materials.json`。
中间描述、scratch 和进度记录保留在 `.local`，不属于运行时资源。
示例的本地 Spark evaluation 挂载不代表生产分发授权；公开部署需合法配置 kernel 来源。

模型来源与历史许可记录见 `assets/SOURCE.md` 和 `assets/LICENSE.txt`。
本示例与原例一样不构成整套 renderer 的画质或性能验收。

## DevTools 实景与成本复现

先启动上述Vite宿主，再从仓库根目录串行运行（不要与其他GPU任务并行）：

```powershell
node validation/labs/devtools-integration/run.mjs --scene dungeon --frames 64 --out .local/validation/devtools-dungeon-integration
node validation/labs/devtools-integration/cost.mjs --scene dungeon --frames 128 --rounds 4 --out .local/validation/devtools-dungeon-cost
```

`cost.mjs`固定1920×1080和默认相机/效果，四模式各有120帧warmup，四轮交错。
保存原始同步draw CPU和submitted interval样本、P50/P95/P99、条件和传感器；
`accepted`只表示实验执行/错误/释放/源码新鲜度检查通过，具体配对仍以`pairs.valid/reasons`为准，
不是低开销、整帧GPU时间、画质或跨设备资格。完整状态以DevTools执行计划第9节为准。

本地大型资源按既有规则不入Git。只有`scene.materials.json`存在不代表包完整。
若已有**完整且与目标场景身份一致**的发布源，先检查其`source`、geometry hash和framing，
再用现有publisher完整校验hash/receipt/payload并原子发布；不要逐个复制清单或拼旧目录：

```powershell
node OEngine/tools/extreme-web-asset/scene-package.mjs <完整组合发布源目录> examples/integrated/dungeon-warkarma-texture-compression/assets/playground-cooked
```

2026-10-28本机曾从`.local/models/dungeon-playground-cooked/composed`恢复829个对象的完整闭包；
这个缓存路径不是其他机器的必需依赖。无完整发布源时应按上面的`cook:dungeon`生成全包，
不能用占位资源、smoke模型或放宽加载校验替代。fixed High仍未取得完整质量选优资格。
