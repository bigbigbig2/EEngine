# EEngine

GPU-Driven WebGPU Rendering Engine，面向现代实时渲染与高几何密度场景。当前处于 pre-v0.1：先完善功能效果，再集中优化完整组合；目标不等于已完成的能力或性能资格。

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
npm --prefix validation ci
npm --prefix engine run typecheck
npm --prefix engine run build
npm --prefix engine run build:test
node --test engine/tests/unit/orbit-controls.test.mjs
```

原生离线烘焙器按需使用 `npm --prefix engine run build:native-cooker` 构建，输出为 `.local/bin/eengine-asset-cooker.exe`；构建工具与消费者共享该路径，可用 `EENGINE_NATIVE_COOKER_OUTPUT` 显式覆盖。固定上游源码与工具链要求见 [来源记录](docs/porting/renderer.md)。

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

静态下游资产闭包：`node --test tools/tests/distribution-build.test.mjs`。独立安装 dist、严格声明编译及真实浏览器/GPU 消费：

```powershell
$env:EENGINE_IMAGE_KERNELS_DIR = "<显式授权的 pinned kernel 目录>"
$env:EENGINE_IMAGE_KERNELS_SCOPE = "local-evaluation" # 或实际拥有权利的 authorized-production
npm --prefix engine run test:distribution
```

该检查覆盖四入口、共享 class identity、portable/pool/pthread、动态 WASM、真实图像导入和纹理帧；报告保存在 ignored `.local/distribution/`。

按改动显式选择测试，不要求每次编辑运行全部 GPU workload。真实 GPU 验证使用 `node tools/gpu-oracle.mjs --list` 和 `node tools/gpu-oracle.mjs <name>`；浏览器 case 使用 `node validation/src/runner/run-case.mjs <case-id>`。完整要求与结论边界见 [VALIDATION](docs/VALIDATION.md)。

全局架构不变量见 [Native Shading 架构](docs/architecture/native-shading.md)，协作约束见 [AGENTS.md](AGENTS.md)。项目治理 YAML、vibe、claim/check registry 和文档治理工具已退休；不需要第二套项目操作系统才能构建或验证引擎。
