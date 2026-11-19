# Virtual Texture · Aerial Rocks Terrain

从 `../virtual-texture/` 复制的独立示例。Island Tree 替换为 Aerial Rocks 02 地形及其纹理；原天空、太阳、网格地面、曝光和着色效果保留。默认使用地形镜头与 100% 内部分辨率，另有总览和近景预设；面板使用全库七目录，VT 显示模式位于“诊断与资源 → 画面诊断”，分页与预览位于“诊断与资源 → 虚拟纹理”，地面位于“场景”，无效植被控件已移除。自动化状态入口为 `window.virtualTextureTerrainDemo`。

地形为 50 × 50 米、256 × 256 网格单元（131,072 三角形），包含缓坡、三个低丘和原始位移贴图的 0.35 米起伏。最低点高于原网格地面 0.15 米。UV 完整覆盖 `0～1`，夹取边界，不重复铺贴。网格、法线和切线全部离线生成；运行时只加载正式 cook 产品。

## 制作与运行

在仓库根目录运行：

```powershell
npm run cook:vt-terrain --prefix examples -- --source "D:\models\aerial_rocks_02_8k.blend"
npm run dev --prefix examples
```

`--source` 接受 `.blend` 文件或包含 `.blend` 和 `textures/` 的解压目录；默认使用上述路径。此包的 `.blend` 是材质资源，准备脚本读取同包外部贴图，不依赖 Blender，也不修改原资产。

访问 `http://localhost:5173/modules/virtual-texture-terrain/index.html`。独立启动使用 `npm run demo:vt-terrain --prefix examples`，端口 5190。原树示例仍使用原路径。

颜色和粗糙度直接使用本地 8K 源图；法线使用 Poly Haven 官方无损 8K PNG，首次自动下载并核对固定文件大小和 MD5，替代当前 cooker 无法读取的本地 EXR。粗糙度离线放入 ORM 的 G 通道，金属度为零，不添加 AO 贴图。三张 8K 图均通过现有 `--vt --fixed` 生产路径生成 BC 分页及 mip 产品；固定编码未执行候选画质搜索。

制作依赖已有 `sky-atmosphere/assets/cooked/`；原网格地面的几何和纹理以不可变字节复用，不重 cook。纹理与几何制作串行，几何并发为 1。可使用 `--memory-mib` 和 `--system-reserve-mib` 调整几何制作预算。

源 GLB、配方和来源/hash 记录放在 `.local/aerial-rocks-terrain/source/`；正式发布包在 `.local/assets/virtual-texture-terrain/`，中间 cook 产品在其 `.cook/`。默认使用 `.local/aerial-rocks-terrain/compiler-store/` 独立增量缓存，避免扫描其它大场景的历史制作记录；显式设置 `EENGINE_ASSET_COMPILER_STORE` 时遵从该设置。发布前验证完整离线场景，页面由正式 release 加载几何与纹理，不在运行时生成地形。

来源：[Poly Haven Aerial Rocks 02](https://polyhaven.com/a/aerial_rocks_02)，Rob Tuytel，CC0。地形缓坡与低丘是本示例本地生成的形状，并非扫描地形的原始几何。

## 调试视图

默认 `材质 + 回退提示` 保留正常天空、着色、曝光、色调映射和时域重建，最后叠加所选纹理的回退：满足需求不着色，粗一级为黄、粗两级以上为红、无效映射为紫。页边线独立开关，也可叠加在正常材质上。其它主视图包括需求 Mip、实际 Mip、回退级数、虚拟分页，以及无光照基础颜色、世界空间着色法线和粗糙度；这些视图显示 opaque native 的真实值，不显示透明材质，也不经过时域滤波。

VT 读数来自选中源第一次 native sample 的实际两路 lookup。Sampled mip 显示参与三线性采样的逻辑 mip 加权值，回退显示参与 lookup 的最大 `actual−wanted`，正常三线性混合不算缺页；整数 LOD 跳过第二路时不计它。原始颜色采样、各向异性和 wanted/used feedback 不变。诊断专用 shader 在既有 HDR alpha 中携带半精度读数和页边线，关闭诊断不生成这段代码；不新增全局 Surface 产品或额外 native 输出附件。

左上虚拟页地图可切换源与 mip，颜色显示真实 owner 的驻留、请求缺页、加载、使用和保护尾页；标明反馈帧与延迟。物理图集小窗来自对应格式池的真实 GPU 纹理，可切换数组层；空槽遮黑，不把已退休的残留字节当作有效缓存。法线与标量使用对应可视化，不冒充 albedo。物理捕获帧和反馈帧分别标注，不声称它们是同一帧。统计为全局 VT，内存区分已用页字节与实际池分配。

检查窗口关闭或页面隐藏时停止捕获并回收预览资源；开启时最多 2 Hz，在普通帧现有提交中编码，不独立 submit，不阻塞渲染等回读。预览数据只供显示，不参与流送/可见性控制。

### 调试成本

| 模式 | GPU 内存与工作 | 访问与上界 |
| --- | --- | --- |
| 所有 VT 调试关闭 | 不新增附件、预览资源、调度或采样诊断代码 | 保留既有采样与反馈 |
| 主视图诊断 | 复用 HDR alpha；额外一个输出分辨率 RGBA16F 显示纹理，8 B/pixel；一个全屏诊断绘制，材质叠加在正常 present 内再绘制一次 | 每像素读 native HDR 和 depth，显示纹理写/读；与输出像素数有界增长，不增加 VT lookup、物理采样或原子计数。页边线增加局部坐标/footprint ALU，实际成本未作性能资格 |
| 图集小窗 | 384² RGBA8 输出与同尺寸 MAP_READ 缓冲，加 48 B uniform，合计约 1.125 MiB | 最多 2 Hz、每次 48×48 个 8×8 workgroup，单 tap 读取图集；每次回读 576 KiB，最多约 1.125 MiB/s；仅一个捕获在途 |
| 页地图与统计 | 选择 mip 的 CPU 元数据与 Canvas2D；不新增 GPU 页表 | 每 500 ms 观察已存在的 owner；8K mip 0 为 4096 个页格。物理池继续共享原有 VT 容量，上界不因调试扩大 |

调试会增加上述有界工作；不以显示 FPS 宣称 VT 性能改善。本轮不改变源地形起伏、不重 cook，不将程序化低丘称为扫描几何。

### 本轮验证（2026-11-13）

- 新鲜 `build:test`、示例 typecheck、生产构建；直接相关的 Native Surface、材质 publication、Frame Program 与 VT 生命周期合同检查。
- `node tools/gpu-oracle.mjs virtual-texture-debug --json`：真实 GPU 对照三线性实际两路与共享祖先、整数 LOD、源选择，颜色和 feedback 不因诊断改变；编译 native lit/unlit profile、九个显示模式，并检查预览中止/重试、空槽遮罩和 fence 后释放。
- `node tools/gpu-oracle.mjs virtual-texture-terrain-debug --json`：原完整 131,074 三角形/两个实例的 cook 场景，在 512×320 最小集成视口通过真实 Renderer、Physical Sky、FSR 与各个 native 材质/VT 模式，再切回正常视图；不代表用户屏幕分辨率的画质或性能资格。
- 原失败与修正后报告保留在 `.local/aerial-rocks-terrain/attempts/`；测试夹具的提交 label/adapter 缺失与实际 Frame Program 未声明 Surface 输入分别定位处理，没有放宽数值断言或加入 production fallback。

### 页面回归修正（2026-11-13）

上述 GPU 验证未覆盖真实页面控件，漏掉了启动故障：`vt-view` 被传给只识别共享 key 的 `control()`，生成的控件缺少 key、label 和 kind，读取结果为空字符串，触发 `RenderDebugViewPass cannot render ''`。现改为完整的本地下拉框定义；共享工厂对未知 key 立即报错，不将空字符串强制改成正常视图掩盖问题。

观察窗口改为紧凑浅色双预览，保留真实驻留地图、GPU 物理缓存、四项流送统计与镜头按钮；右侧仅默认展开虚拟纹理设置，删除空 GPU 指标。Mip 色带对应 shader 的红→黄→绿→青→蓝。

新增 `npm run test:vt-terrain-browser --prefix examples`，在已运行的 5173 服务上启动隔离 Chrome，操作真实可见控件。可用 `EENGINE_TERRAIN_URL` 指定页面、`EENGINE_CHROME_PATH` 指定 Chrome。已通过九种主视图和额外分页叠加、窗口开关/关闭按钮、三种纹理源的真实 GPU 捕获、Mip 切换与镜头预设；各主视图均等待实际 View 渲染提交继续推进。1600×1000 和 900×700 下检查面板不重叠、观察窗口完整可见，并人工查看截图；控制台错误、页面异常、device loss 与失败 completion 均为零。这是页面功能验证，不代表性能资格。

原页面故障报告与截图保留于 `.local/aerial-rocks-terrain/page-check/before/`，修正后的报告、各模式截图及两种尺寸截图在 `page-check/after/`。两个新增控件回归检查、十二个既有共享控件/天空检查、示例 typecheck 和生产构建通过；天空源码测试使用既有 `--import ./examples/tests/helpers/engine-source-resolution.mjs` 解析 engine 的 `.js` 源码引用，直接裸跑该测试会因缺少此解析钩子失败。

### 流送优化（2026-11-13）

运行时按同 mip/源的物理 locator 顺序合批，BC 页逐页交付，取数与解码 credit 分开；主反馈保留一轮 2×2 相位的四帧需求，差分更新祖先引用并复用稳定 admission；提交后直接启动反馈 mapAsync。当前地形包已仅重排物理布局，全部几何/纹理 blob 身份不变。没有降低贴图分辨率或过滤等级。

实际快移短测：逐页 Worker 返回后的交付等待 P95 169 ms→0.20 ms，最终包的首次绕行范围请求 1887→1603，反馈年龄 P95 4→3 帧；静止阶段约 75% 的观察复用 admission。整帧 FPS 没有取得稳定改善，仍需单独分析 GPU 着色成本。基线、逐页追踪、全驻留诊断和原失败保存在 `.local/aerial-rocks-terrain/perf/`；完整实施与限制见 VT 执行记录（原文已精简删除，见 Git `7241c20a^:docs/implementation/eengine-v5-vt-rdo-bc-streaming-execution-2026-11.md`）。
