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

**通用 WebGPU、现代实时 AAA 观感与极致吞吐。** 以[全局规则](../AGENTS.md)与[通用架构书](design/eengine-universal-rendering-2026-12-22.md)为准。允许经过独立视觉对照、物理边界与全链净胜验证的有限近似；禁止静默换材质、减场景或拖延动态响应。

## 定位

EEngine 是面向通用 WebGPU 的 GPU-first 现代实时渲染引擎，面向高几何密度与复杂物理光影场景。资产发布、GPU 可见性、Native Surface、统一光传输和时域重建的跨模块不变量见 [Native Shading](architecture/native-shading.md)。当前已落地能力以源码、[领域索引](domains/README.md) 与实测账本为准。

## 默认体验与旗舰场景（目标合同）

- 空构造 `new Renderer()` 即标准生产管线，与显式 standard 同义；minimal 仅显式选择。应用声明摄影和时延/资源意图，不必指定 GI 档、射线配额与蓄水池。R0.04b 已验证空构造、空对象和显式 standard 的首帧一致性。旧非空配置仍按显式字段合并，不隐式切换现有数值夹具；需要标准管线并覆盖单项时写明 preset: "standard"。默认物理输入与摄影迁移另查 R0.06a。
- Classroom、Barcelona、Lone Monk 是首批旗舰。默认尊重源物理输入、镜头和构图，使用统一自然摄影；另可核对源显示和调试线性真值。三种视图不得改变光照方程。保留专项靶场与大型实景，不用画廊替代它们。
- 真实感包含时间维度：慢移急停、逆向运动、揭露和明暗突变时，闪烁、抹糊、边缘抖动、拖影必须可检测并有回归证据。详见[架构书 §13–14](design/eengine-universal-rendering-2026-12-22.md)。

## 目标平台与工作负载

- 目标是满足公开能力合同的 WebGPU 设备，覆盖独立/集成、统一内存和不同渲染架构。core 为起点，不用型号或名义容量分档。未覆盖能力需明确记录，不能把初始化失败当平台通过。
- 能力线：采用 [WebGPU 能力合同](./WEBGPU.md)。主路径优先使用已进入 2026 WebGPU/WGSL 规范且设备实际暴露的 subgroup、primitive identity、`atomic-vec2u-min-max`、f16、`texture-formats-tier1/tier2`、纹理压缩、Immediate Data 与 Transient Attachment 能力；所有 specialization 共享一条 Renderer 和逻辑 ABI。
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
- **硬件物理极限（Roofline）标尺**：在每个有测量依据的目标设备上，逐 Pass 与整帧耗时直接对标该 GPU 的理论物理下限（有效显存读写字节带宽、算力/采样吞吐、寄存器占用率、单逻辑队列最少融合 Pass 与屏障数），并同步约束动态/流送/失效 P99 与 Max 单帧长尾、PSO 冷编译与资产流送收敛吞吐。
- **画质**：静态与连续动态绑定相同物理量、相机、仿真时刻、曝光和显示域。Cycles 用于独立对照；分数、局部现象、时间响应与组件物理不变量分列，详见[统一测量规约](performance/README.md)。
- **工作集**：按可测需求、应用额度和在途资源连续调度；同一产品模式不按硬件名删特性或隐改输出。按场景与能力覆盖报告，无法容纳声明集合即未达标。施工从[总控](MASTER.md)恢复。

## 非目标

- 不兼容 three.js 运行时或生态。
- 不建设超大世界、完整 Gameplay 引擎、通用 ECS 或网络同步。
- 不为 benchmark、效果档位或实验路径复制 Renderer 主管线。
- 不以固定帧率过线、Pass/Shader/类名数量或历史截图自比代替物理真值与硬件 Roofline 证据。
- 不把 Loader 临时对象变成长生命周期 GPU owner。

## Deferred

超大世界无界 streaming、完整骨骼动画/蒙皮生态、尚未标准化的 native-only GPU 能力与外部插件系统按架构优先级延后；一旦当前 WebGPU 生产路径在逼近物理极限或光追级 AAA 画质上出现可测量的结构性阻塞，立即通过跨模块设计与 ADR 推进演进。
