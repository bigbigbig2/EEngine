# EEngine

GPU-Driven WebGPU Rendering Engine，面向现代实时渲染与高几何密度场景。全局目标为**逼近硬件物理极限的极致性能（Hardware Roofline）**与**媲美顶级现代化光线追踪 AAA 游戏引擎的画质**（废除 1080p 60 FPS 等固定帧预算封顶口径，度量规约见 [AGENTS.md](AGENTS.md) 与 [统一性能与画质度量账本](docs/performance/README.md)）。当前处于 pre-v0.1：目标不等于已完成的能力或性能资格，现役能力以源码与实测账本为准。

## Repository

- `engine/src/`：引擎运行时；同包 root、`assets`、`integration`、`devtools` 四个入口。
- `engine/tests/`：unit、contract、CPU/GPU oracle 和生产接线检查。
- `examples/`：浏览器示例与效果观察，见 [examples/README.md](examples/README.md)。
- `site/`：独立的双语官网与示例画廊，当前为首批视觉评审实现，见 [site/README.md](site/README.md)；不加载引擎或复制本地模型产物。
- `validation/`：独立浏览器验证、性能 workload 与诊断 artifact 协议。
- `tools/`：构建、格式化、真实 GPU oracle 与可复现的上游 shader 移植工具。
- `docs/`：架构、模块设计/执行记录、来源、合同与选定历史，见 [文档导航](docs/README.md)。

生产链以源码为准：Scene / Asset → Content / Cook / Product → GPU Scene / Residency → Virtual Geometry → Visibility → FrameProgram / FrameGraph → Surface / Lighting → Temporal / Presentation。

## Development

官网本地预览：`npm ci --prefix site` 后运行 `npm run dev --prefix site`，访问 `http://localhost:3000/`。现有 Vite 示例仍独立运行在 5173 端口，网站只在用户主动启动时跳转到示例。

```sh
npm ci
npm --prefix engine ci
npm --prefix engine run typecheck
```

浏览器验证按需安装 `npm --prefix validation ci`。局部测试、测试构建和 GPU 命令见 [验证入口](docs/VALIDATION.md)。

原生离线烘焙器按需使用 `npm --prefix engine run build:native-cooker` 构建，输出为 `.local/bin/eengine-asset-cooker.exe`；构建工具与消费者共享该路径，可用 `EENGINE_NATIVE_COOKER_OUTPUT` 显式覆盖。原生工具（烘焙器、BC 编码器、重采样器、AVIF 编解码器）的路径统一在 `engine/tools/native-tool-paths.mjs`。若仓库目录带有沙箱 ACL（从仓库内启动的原生工具读不了仓库文件，报 `Cannot acquire immutable source lease: 5`），先运行 `node engine/tools/stage-native-tools.mjs` 把它们复制到仓库外，再设置它打印的 `EENGINE_NATIVE_TOOL_DIR`。离线烘焙准入时给系统固定预留 512 MiB 空闲内存，可用 `--system-reserve-mib` 覆盖。固定上游源码与工具链要求见 [来源记录](docs/porting/renderer.md)。

## User API

一个 `eengine` 包，按职责选择入口；不提供任意访问实现细节的 `advanced` 或通配深导入。

| 入口 | 职责 |
| --- | --- |
| `eengine` | Scene / Node / Mesh、模型与 InstanceSet、材质、相机、Renderer / View、常用设置 |
| `eengine/assets` | 高级导入、离线 Product 映射、内容 authoring / cooker、显式 Worker 配置 |
| `eengine/integration` | 外部 ECS / typed-array producer 的 RenderSource 合同与 flags，不包含 GPU mutation |
| `eengine/devtools` | 诊断、受控 capture、比较与显式挂载的 DOM 面板 |

```ts
import { Scene, PerspectiveCamera, Renderer, loadModel, InstanceSet } from "eengine";

const renderer = new Renderer();
await renderer.initialize({ context: canvas.getContext("webgpu")! });
const scene = new Scene();
const camera = new PerspectiveCamera();
camera.position.z = 5;
const model = await loadModel("/tree.glb"); // CPU content + bounded Worker; not a GPU owner
const tree = model.instantiate();
scene.add(tree);
await renderer.prepare(scene);             // predictable first publication
renderer.render(scene, camera);            // call each animation frame

const region = new InstanceSet(model);      // no Node per placement
const ids = region.addMany(transforms);     // Float32Array, 16 values per matrix
scene.add(region);
region.setTransforms(ids.subarray(0, 100), movedTransforms);
scene.remove(region);                      // automatic publication withdrawal

// Teardown after stopping the animation loop:
await renderer.releaseScene(scene);         // waits for actual consumers
scene.remove(tree);
tree.dispose();
region.dispose();
model.release();                           // final content lease owns CPU cleanup
renderer.destroy();
scene.dispose();
```

`transforms` / `movedTransforms` 是应用提供的完整列主序 affine matrices；GLB 当前支持范围和拒绝条件以 loader 为准，不承诺 skin/morph 已实现。普通 Mesh、ModelInstance 和 InstanceSet 共用正式 Product / residency 链，不需要 upload/resync。相机或离屏输出有独立历史时，使用 `renderer.createView(...)`，同帧 `renderer.render([main, inspection])`。

带编码纹理的模型需要在 `RendererConfig.imageTextureKernels` 中显式提供固定 revision、适用 scope 的 kernel 源。引擎不把本机评估许可变成分发许可，也不暗中下载 CDN kernel。资源/能力不足会明确失败，不静默缩小工作量。

`engine/dist/` 是可安装的库构建产物（含四入口 package exports、声明、共享 chunks、Worker/WASM、来源 notices）。当前包仍为 private / pre-v0.1；仓库尚未选择根 LICENSE，不能据此宣称可以直接公开发布。Vite 下游需配置 `worker: { format: "es" }`；无需复制源码或引擎专用插件。pthread 需要 COOP/COEP；非隔离页面使用明确的 portable profile。

静态下游资产闭包：`npm run test:bundle`。独立安装 dist、严格声明编译及真实浏览器/GPU 消费：

```powershell
$env:EENGINE_IMAGE_KERNELS_DIR = "<显式授权的 pinned kernel 目录>"
$env:EENGINE_IMAGE_KERNELS_SCOPE = "local-evaluation" # 或实际拥有权利的 authorized-production
npm --prefix engine run test:distribution
```

该检查覆盖四入口、共享 class identity、portable/pool/pthread、动态 WASM、真实图像导入和纹理帧；报告保存在 ignored `.local/distribution/`。

全局架构不变量见 [Native Shading 架构](docs/architecture/native-shading.md)，协作约束见 [AGENTS.md](AGENTS.md)。
