---
id: product
state: current
verifies:
  files:
    - AGENTS.md
    - engine/src/index.ts
    - docs/architecture/native-shading.md
    - docs/performance/README.md
---
# EEngine 产品边界

## 全局目标

**逼近硬件物理极限的极致性能（Hardware Roofline）+ 媲美顶级现代化光线追踪 AAA 游戏引擎的画质**，两者同时成立，绝不以一方换另一方。这是最高全局强约束，定义、Roofline 核算规约与真值判定口径见 [AGENTS.md](../AGENTS.md)「全局目标」与 [统一性能与画质度量账本](performance/README.md)；任何工作线、架构设计和模块卡不得降低它。

## 定位

EEngine 是面向桌面 WebGPU 的 GPU-first 现代实时渲染引擎，面向高几何密度与复杂物理光影场景。资产发布、GPU 可见性、Native Surface、统一光传输和时域重建的跨模块不变量见 [Native Shading](architecture/native-shading.md)。当前已落地能力以源码、[领域索引](domains/README.md) 与现役工作线实测账本为准。

## 目标平台与工作负载

- 主要 profile：支持 core WebGPU 的桌面浏览器和独立 GPU；以 `core-features-and-limits` 明确验证，不把 compatibility mode 当作目标性能平台。
- 能力线：采用 [WebGPU 2026 Desktop](./WEBGPU.md)。主路径优先使用已进入 2026 WebGPU/WGSL 规范且设备实际暴露的 subgroup、primitive identity、`atomic-vec2u-min-max`、f16、`texture-formats-tier1/tier2`、纹理压缩、Immediate Data 与 Transient Attachment 能力；所有 specialization 共享一条 Renderer 和逻辑 ABI。
- 非基线能力：主路径不硬依赖尚未成为跨浏览器稳定标准的通用 64 位整数/加减原子、multi-draw-indirect、mesh/task shader、硬件光追 BVH/RayQuery、裸指针 buffer device address 或通用 bindless resource table（仅在隔离实验边界追踪演进）。
- 场景与动态模型：多资产与复杂 PBR 材质、大规模实例、高三角形密度，同时支持动态光源、动态遮挡体与实时大气气象演进的低延迟光影闭环（不为当前阶段扩张完整 Gameplay 引擎或通用 ECS）。

## 核心能力

- GLB/glTF 可通过有界 Worker/WASM Cook 进入运行时，也可用 Offline Asset Compiler 发布可流式读取的产品。两条入口共用生产 Product、准入、驻留和 Renderer；Native/WASM 的共享几何内核及格式以虚拟几何执行记录（历史归档 `6c526446:docs/implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md`）及现役 `OegPackV7` 规范为准。
- Runtime Asset 与 `GpuAssetStore`、`GpuScene`、Packed Scene GPU 资源所有权严格分离。
- hierarchy/SSE/HZB culling/work generation 与混合 SW+HW 光栅在 GPU producer 到 indirect consumer 之间闭环，禁止本帧 GPU→CPU→GPU 回读控制。
- Visibility 输出紧凑 `VisibilityKey + Depth`，为表面求值提供精确几何与材质身份；受光不透明表面与非延迟路径按真实跨 Pass 消费者与硬件 DCC/带宽成本契约组织（见 [Shading 领域事实](domains/shading.md) 与 [Native Shading](architecture/native-shading.md)）。
- 单一主管线组织直接光（VSM 2.0 + SunShadow + 少光直通 / MegaLightsV2）、软件光线追踪全局光照与反射（屏幕 HiZ + 稀疏 SDF + 世界表面缓存 + CWBVH-8 + 屏幕探针）、物理大气云雾气象与统一时域重建（Native TAA / Native TSR）。各效果作为具名 Provider 遵守单一能量守恒合成合同。
- Feature 关闭时严格移除对应 Pass、常驻/瞬态资源、history、readback 和提交开销（`0 Pass / 0 B`）。

## 性能与画质度量目标（废除固定帧预算及格线）

- **废除“1080p 60 FPS / 16.667 ms”固定帧预算终点**：`1920×1080、DPR 1` 仅作为标准诊断、分项对账与跨渲染器真值比对的基准视口，不作为性能封顶线或及格豁免线。
- **硬件物理极限（Roofline）标尺**：在任意目标桌面独显上，逐 Pass 与整帧耗时直接对标该 GPU 的理论物理下限（有效显存读写字节带宽、算力/采样吞吐、寄存器占用率、单逻辑队列最少融合 Pass 与屏障数），并同步约束动态/流送/失效 P99 与 Max 单帧长尾、PSO 冷编译与资产流送收敛吞吐。
- **现代光追 AAA 画质真值标尺**：相同场景、相机、单位、仿真时刻和显示变换下，静态与 60 FPS 连续动态均对标独立原生 Blender Cycles 参考。物理分项、感知分数、局部和时域缺陷及单开关消费自检自动判定，门槛见[统一账本 P5](performance/README.md)（各模块专属靶场页面保留供可选交互检视）。全引擎分模块推进见[MASTER.md](MASTER.md)与[模块设计书](modules/README.md)。
- **设备与物理工作集边界**：不同显存容量设备（如 4 GB 开发卡与 8 GB+ 主流/高端独显）按实际物理工作集准入与能力档位验证（4 GB 不构成超大规模工作集全驻留保证），但在各自承载的工作集内执行同等严格的硬件 Roofline 效率与物理无偏画质要求。完整核算模型见 [统一性能与画质度量账本](performance/README.md)。

## 非目标

- 不兼容 three.js 运行时或生态。
- 不建设超大世界、完整 Gameplay 引擎、通用 ECS 或网络同步。
- 不为 benchmark、效果档位或实验路径复制 Renderer 主管线。
- 不以固定帧率过线、Pass/Shader/类名数量或历史截图自比代替物理真值与硬件 Roofline 证据。
- 不把 Loader 临时对象变成长生命周期 GPU owner。

## Deferred

超大世界无界 streaming、完整骨骼动画/蒙皮生态、尚未标准化的 native-only GPU 能力与外部插件系统按架构优先级延后；一旦当前 WebGPU 生产路径在逼近物理极限或光追级 AAA 画质上出现可测量的结构性阻塞，立即通过跨模块设计与 ADR 推进演进。
