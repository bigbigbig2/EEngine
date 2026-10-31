# EEngine

GPU-Driven WebGPU Rendering Engine，面向现代实时渲染与高几何密度场景。当前处于 pre-v0.1：先完善功能效果，再集中优化完整组合；目标不等于已完成的能力或性能资格。

## Repository

- `engine/src/`：引擎运行时，公开入口为 `engine/src/index.ts`。
- `engine/tests/`：unit、contract、CPU/GPU oracle 和生产接线检查。
- `examples/`：浏览器示例与效果观察，见 [examples/README.md](examples/README.md)。
- `validation/`：独立浏览器验证、性能 workload 与诊断 artifact 协议。
- `tools/`：构建、格式化、真实 GPU oracle 与可复现的上游 shader 移植工具。
- `docs/`：架构、模块设计/执行记录、来源、合同与选定历史，见 [文档导航](docs/README.md)。

生产链以源码为准：Scene / Asset → Content / Cook / Product → GPU Scene / Residency → Virtual Geometry → Visibility → FrameProgram / FrameGraph → Surface / Lighting → Temporal / Presentation。

## Development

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

`engine/dist/` 是库构建产物。使用 Vite 的下游项目需要配置 `worker: { format: "es" }`，以保留资产 Worker 的按需模块加载；无需复制源码或添加引擎专用插件。下游打包闭包可运行 `node --test tools/tests/distribution-build.test.mjs` 检查。

按改动显式选择测试，不要求每次编辑运行全部 GPU workload。真实 GPU 验证使用 `node tools/gpu-oracle.mjs --list` 和 `node tools/gpu-oracle.mjs <name>`；浏览器 case 使用 `node validation/src/runner/run-case.mjs <case-id>`。完整要求与结论边界见 [VALIDATION](docs/VALIDATION.md)。

全局架构不变量见 [Native Shading 架构](docs/architecture/native-shading.md)，协作约束见 [AGENTS.md](AGENTS.md)。项目治理 YAML、vibe、claim/check registry 和文档治理工具已退休；不需要第二套项目操作系统才能构建或验证引擎。
