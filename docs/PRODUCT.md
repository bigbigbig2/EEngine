---
id: product
state: current
verifies:
  files:
    - engine/src/index.ts
    - docs/architecture/native-shading.md
---
# EEngine 产品边界

## 全局目标

**极致性能（逼近硬件极限）+ AAA 顶级画质**，两者同时成立。这是全局强约束，定义与判定口径见 [AGENTS.md](../AGENTS.md)「全局目标」；任何工作线、设计和模块卡不得降低它。

## 定位

EEngine 是面向桌面 WebGPU 的 GPU-first 渲染引擎，面向高几何密度、静态及以静态内容为主的场景。资产发布、GPU 可见性、Native Surface、光照和时域的跨模块原则见 [Native Shading](architecture/native-shading.md)。当前能力以源码和 [模块执行记录](README.md#模块入口) 为准。

## 目标平台与工作负载

- 主要 profile：支持 core WebGPU 的桌面浏览器和独立 GPU；以 `core-features-and-limits` 明确验证，不把 compatibility mode 当作目标性能平台。
- 能力线：采用 [WebGPU 2026 Desktop](./WEBGPU.md)。主路径优先使用已进入 2026 WebGPU/WGSL 规范且设备实际暴露的 subgroup、primitive identity、f16、texture format/compression、Immediate Data 与 Transient Attachment 能力；所有 specialization 共享一条 Renderer 和逻辑 ABI。
- 非基线能力：不默认依赖 64 位原子、multi-draw-indirect、mesh/task shader、buffer device address、bindless/resource table 或仍处于 Draft 的扩展。
- 场景：多个资产和材质、大量实例、高三角形密度、少量显式 transform/material patch。
- 更新模型：bulk/mostly-static GPU Scene，不为当前阶段扩张完整 ECS 或 Gameplay 生命周期。

## 核心能力

- GLB/glTF 可通过有界 Worker/WASM Cook 进入运行时，也可用 Offline Asset Compiler 发布可流式读取的产品。两条入口共用生产 Product、准入、驻留和 Renderer；Native/WASM 的共享几何内核及格式以 虚拟几何执行记录（历史归档 `6c526446:docs/implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md`） 为准。
- Runtime Asset 与 `GpuAssetStore`、`GpuScene`、Packed Scene GPU 资源所有权分离。
- hierarchy/SSE/culling/work generation 在 GPU producer 到 indirect consumer 之间闭环。
- Hardware-first Visibility 输出 `VisibilityKey + Depth`，为按需 Surface 重建提供 opaque fact；Surface 产品可按消费者需求重算、物化或复用。
- 有界 GPU Work 将可见性、材质、ray/page/probe 接到实际消费者。Opaque NativeSurface 以 full-rate fused 求值为正常路径，各效果按各自的身份、质量与容量合同执行。
- 一条主管线组织统一 Light Transport、物理环境、参与介质和 Temporal Reconstruction；Shadow、GI、AO、Reflection 等是具名 Provider，不各自复制 Renderer 主链。
- Feature 关闭时移除对应 Pass、资源、history、readback 和独立 submit。

## 产品目标

1920×1080、DPR 1、60 FPS 对应 16.667 ms 帧预算。该目标仍待在目标设备、固定工作负载和完整画质下复现验证。按设备、场景工作集和实际质量档分别验证，4 GB 不构成复杂场景或全效果保证。

## 非目标

- 不兼容 three.js 运行时或生态。
- 不建设超大世界、完整 Gameplay 引擎、通用 ECS 或网络同步。
- 不为 benchmark、效果档位或实验路径复制 Renderer 主管线。
- 不以 Pass/Shader/类名数量代替运行证据。
- 不把 Loader 临时对象变成长生命周期 GPU owner。

## Deferred

Software/Hybrid raster、超大世界 streaming、完整动画/蒙皮生态、native-only GPU 能力和外部插件系统均延后。它们只有在当前 Hardware-first 产品路径出现可测量阻塞时才进入 ADR。
