---
id: frame-runtime
kind: domain
owner: frame-runtime
state: current
verifies:
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/render/temporal/NativeTaaRuntime.ts
    - engine/src/render/environment/PhysicalEnvironmentRuntime.ts
    - engine/src/gpu/ResourceAccounting.ts
---
# Frame Runtime

| owner | 当前职责 |
| --- | --- |
| [RendererCore](../../engine/src/render/pipeline/RendererCore.ts) | 组装 device、Scene 与 View，按实际场景和效果准备 frame 产品、管线及绑定。启用的效果由各 owner 处理。设备更代重建 GPU 状态并恢复可重放场景源。 |
| [FrameProgram](../../engine/src/render/program/FrameProgram.ts) 与 [Lowering](../../engine/src/render/program/FrameProgramLowering.ts) | 依据实际场景和 feature 选择产品及消费者，降低为同一普通帧中的图。以当前 program 和 lowering 的实际读取判断功能接线。 |
| [FrameCoordinator](../../engine/src/render/FrameCoordinator.ts) 与 [GPUCommandContext](../../engine/src/framegraph/GPUCommandContext.ts) | 限定在途帧数，收口编码与 queue 提交。成功 submit 提交 publication 与历史，abort 保留上一有效状态。最终完成 fence 供跨帧资源退休。 |
| [FrameGraph](../../engine/src/framegraph/FrameGraph.ts) 与 [GraphicsContext](../../engine/src/gpu/GraphicsContext.ts) | FrameGraph 管依赖和末次使用。临时 buffer/texture 可在合法的同队列顺序下归池复用，上传、读回、历史和退休代按各自寿命处理。按物理对象计账见 [ResourceAccounting](../../engine/src/gpu/ResourceAccounting.ts)。 |

- 首帧的资源和 PSO 准备、异步收敛与恢复查 [初始化](../implementation/eengine-initialization-scheduling-execution-2026-10.md) 和 [几何启动驻留](../implementation/eengine-geometry-residency-startup-execution-2026-10.md)。
- Scene 发布、View 隔离及拆分边界查 [用户世界执行记录](../implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md)。后续 World/View 实验的生产恢复见 [终止记录](../design/eengine-final-architecture-reconstruction-execution-plan-2026-11.md#phase1-terminated-restoration)。
- `FrameProgram` 根据内部与输出尺寸选择原生 TAA、FSR3 超分或 bypass。两个颜色 owner 按成功提交及最后使用 fence 退役非活跃历史。`PhysicalEnvironmentRuntime` 随 View 提交晴空锚点和 IBL 候选，abort 保留上次提交。终端 Present 消费独立 Bloom 和曝光产品。详见 [PerfV6 M1](../implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md)。
- `GPUTextureAllocator` 对可复用纹理执行 128/96 MiB 软水位维护。active、pending、历史和设备显存另计。Scene 发布沿现有事务完成，Cooked 启动在原认证、IO credit 和资源 owner 下重叠独立准备。详见 [PerfV6 M6](../implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md)。

历史阶段细节保存在 `afde158a6ade1a89eea6ba47189e974f1859eb4d:docs/domains/frame-runtime.md` 及对应模块执行记录。
