# Dungeon Warkarma: Texture Compression

当前默认 `.local/assets/dungeon-playground/` 组合完整离线 Dungeon 与 playground；`.local/assets/dungeon/` 是同一份 Dungeon 本体。固定High产物明确未执行完整质量选优，不把成功加载视为画质或性能验收。

独立复制 `bistro-texture-compression` 的页面、样式、太阳日历、控制项和场景加载代码，
默认加载 `.local/assets/dungeon-playground/` 中的组合场景，包含 Dungeon Warkarma
及其周围的 playground。Dungeon 原始离线产物保留在 `.local/assets/dungeon/`。
VSM 和日期太阳默认开启：2026 年第 44 天（2 月 13 日）、13:00、纬度 35°、
经度 0°、直射太阳 2.20、天空能量 3.00，固定曝光 5。
引擎和 npm 依赖仍使用工作区版本；模型资源不引用 Bistro。SSSR 参数预设与
`sssr-kitchen` 共用 `examples/shared/sssr-preset.ts`，不修改引擎全局默认值。

## Surfel GI V2

本页默认关闭 GI；旧 SCGI 已由当前 Surfel GI V2 替换。`?gi=0` 关闭，`?gi=1` 开启 Balanced（32768 surfels），`?gi=quality` 开启 Quality（65536），`?gi=donor` 开启 Donor（262144）。更高容量不保证实时，也不保证任意设备可满足实际资源限制。关闭 GI 保留其他效果，不把关闭效果称为同质量算法优化。

独立展开的 Surfel GI V2 分组提供启停、预设、容量、cascades、base samples、multi-bounce、guiding/probability、radial visibility、environment/direct/indirect scale、albedo boost，以及引擎当前全部 GI debug views。每项只写对应的现有 Renderer setting，不修改算法。关闭时编辑参数或视图不会自动开启；Off 保留参数，Reset GI 恢复默认并关闭。预设完整替换参数；自定义参数不会全部保存到 URL。容量与 cascades 变化会重建资源，启用 GI 仍可能触发昂贵的 WorldRay 准备。

GPU diagnostic counters 默认关闭；Read counters once 仅在显式请求时读取，需启用计数器和 GI 并保持帧未暂停，不增加每帧 readback。GI debug view 与 Display/光照分解视图互斥，避免被另一诊断输出遮蔽。完整 Release V2 包仍通过原 Range/Worker/材质链加载，无旧包 fallback 或模型省略；实现与验收边界见 `docs/implementation/eengine-surfel-gi-v2-execution-2026-11.md`。

## SSSR 默认与调试

### 启动与发布

默认 GI 关闭。当前启动使用统一 Release 的32-block依赖frontier和最多16-task几何Worker envelope；所有原始geometry/query校验、完整activation页和protected texture tails保留。Renderer将独立view/VSM/AO/SSSR管线与材质准备并行，纹理bootstrap按最多16次record合并提交，最终仍在完整候选ready后原子发布，不显示缺模型的占位首屏。旧离线包仍可正确加载，但要取得物理请求合并收益需release-only repack；新cook/composition/repack自动写相同locality，无需重新LOD或改纹理质量。

相机输入与framing在加载时建立；进度区分首帧准备和当前视角的几何/纹理/阴影补齐。`initialization`只记录真实catalog、cell activation和scene publication边界，不再将一个时间冒充多个细分阶段。真实material/layout在metadata-ready后即可编译，与geometry activation IO重叠，但geometry绑定/实例化与场景发布仍等待完整ready。默认启动改造与实际测量见仓库 `docs/implementation/eengine-offline-asset-compiler-execution-2026-11.md` §23；GI开启后的BVH/编译OOM专项没有在这里修改。

SSSR、VSM、XeGTAO 与 FSR3 默认开启。SSSR 使用 Kitchen 参数：Balanced、variance threshold
0.0016、最大感知粗糙度 0.6、strength 1、thickness 0.02 m、1 m/world unit、temporal stability 0.7。
不覆盖曝光或太阳参数。材质演示与 SSSR 算法参数分开控制；关闭 SSSR 不会自动恢复材质。

### 反射演示材质

默认 Reflection demo：Dungeon 的 lit 材质粗糙度系数设为 0.3，normal scale 设为 0；
playground 地面独立设为粗糙度 0.3 的抛光石材，其余 playground 材质及 unlit 材质不变。
保留所有颜色、金属度、ORM / 材质 AO、粗糙度贴图和贴图绑定，因此系数不是任意模型的
最终像素粗糙度。开关只改现有数值输入，不增加 GPU 产品、pass 或 submit；保留法线采样
而不是移除绑定，不宣称节省其采样成本。每次实际材质变化显式失效历史以避免旧反射残留。

Reflection materials 面板可独立调整 Dungeon 粗糙度、恢复原始法线强度，以及切换地面
Original matte / Polished stone。Dungeon Original materials 恢复该组加载时的粗糙度和
法线强度；Restore all originals 同时恢复地面。Restore demo materials 恢复演示参数。
原始值按材质对象捕获一次，支持 cooked / raw 加载；纯 Dungeon 或 raw 模式没有外围地面，
地面项禁用。不写入 cooked 清单、不需要重新 cook，也不改变全局引擎或 Kitchen 材质。

本地集成参考 Three.js（MIT）固定 revision
[`e0c67a6698d1124a694ab6f09dc2868dd7076da8`](https://github.com/mrdoob/three.js/blob/e0c67a6698d1124a694ab6f09dc2868dd7076da8/examples/webgpu_postprocessing_ssr_denoise.html#L187-L203)
加载回调中的 `material.roughness = 0.3` / `normalMap = null`，没有复制其 SSR 算法。
适配区别：保留纹理拓扑，以 normal scale = 0 关闭法线扰动，允许恢复原值；仅覆盖 lit Dungeon，
外围抛光地面是本地演示设置。参数不是对 Three.js 整体光照、时域重建或观感的一比一移植。

SSSR 独立面板分追踪、反射时域与诊断三组，支持全部运行时可用的 13 个反射视图：hit/miss、
prefilter、temporal、history acceptance、samples、variance、receiver normal/roughness、
sampling source、reprojection reason、raw、reprojected、endpoint。视图和说明来自引擎当前
debug registry，并同步 Display 选择器。Base/Coat 仅选择诊断 lobe；无对应材质时视图无信号。
面板提供最终画面、Raw、Temporal、Sampling、Reject reason 快捷键及 Restore Kitchen preset。
恢复只涉及 SSSR 参数/启用/lobe，不改变全局曝光、AO、VSM 或 FSR3 开关。

SSSR 有独立反射历史，FSR3 是后续颜色历史；切换诊断不额外调用全局历史失效。
参数编辑按现有 Renderer setter 的规则更新/失效，不增加轮询 GPU readback 或新 history owner。

VSM 面板提供以下实时调试参数，滑块松开后生效：

| 参数 | 默认值 | 用途 |
| --- | --- | --- |
| Filter | Stable PCF (Castano 13) | Castano 9-tap，也可切换其他过滤模式 |
| Filter radius | Castano 9-tap | Stable PCF 下不可调；保存的半径为 1.50 texel，在该模式下不生效 |
| Depth / Angular bias | 8 / 0.45 texel | 过大会使阴影脱离物体 |
| Coverage scale | 0.25× | 0.25–4，扩大范围会降低世界空间精度，并重建页面 |
| Level transition | 0.11× | 在 clip level 外缘与 coarse page 混合，减少层级硬切换 |
| Dirty page budget | 1287 | 每帧最多选择的完整 dirty shadow 页；用于更快完成当前视图 |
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
node engine/tools/build-native-cooker.mjs
node engine/tools/build-image-resampler-native.mjs
$env:EENGINE_IMAGE_QUALITY = "high"
node engine/tools/cook-offline-scene.mjs examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb .local/assets/dungeon/.cook 1 --vt
node engine/tools/verify-offline-scene.mjs .local/assets/dungeon/.cook
node engine/tools/extreme-web-asset/scene-package.mjs .local/assets/dungeon/.cook .local/assets/dungeon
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
node engine/tools/extreme-web-asset/scene-package.mjs <完整组合发布源目录> examples/integrated/dungeon-warkarma-texture-compression/assets/playground-cooked
```

2026-10-28本机曾从`.local/models/dungeon-playground-cooked/composed`恢复829个对象的完整闭包；
这个缓存路径不是其他机器的必需依赖。无完整发布源时应按上面的`cook:dungeon`生成全包，
不能用占位资源、smoke模型或放宽加载校验替代。fixed High仍未取得完整质量选优资格。
