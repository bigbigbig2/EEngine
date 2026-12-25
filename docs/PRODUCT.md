---
id: product
state: current
verifies:
  files:
    - AGENTS.md
    - engine/src/index.ts
    - docs/ARCHITECTURE.md
    - docs/WEBGPU.md
---
# EEngine 产品边界

## 不可妥协的目标

**通用 WebGPU、现代实时 AAA 观感、逼近实际硬件物理性能极限。** EEngine 是高几何密度、复杂动态光影的 GPU-first 渲染引擎，而不是技术演示的集合。所有生产设计须同时满足：

- 从真实资产、材质、光源、几何、相机和介质得到物理自洽的结果。精确表示优先；允许具有明确支持域、可验证误差与真实净收益的近似，但不能静默降低物理贡献、细节、分辨率或动态响应。
- 工作量随真实场景和可见/可消费需求变化，不为不存在的材质、射线、光源、介质、脏区或历史执行重核，也不为保留历史技术而付出成本。
- 同质量下尽量接近实际设备可验证的 Roofline。1920×1080、DPR 1 是统一诊断基准；16.667 ms 不是性能及格线，历史 12.4 ms 只是可证伪的挑战预算，不是当前成绩或性能下限。另行约束首次完整光学帧、流送、编译、动态事件与 P99/Max 长尾。

## 生产体验

- `new Renderer()` 默认是标准生产管线，与显式 standard 同义；minimal 必须显式选择。应用声明摄影、延迟、资源意图，而非内部算法的配额与路径。保留旧非空构造配置的显式字段合并语义，不暗改既有夹具；需要 standard 加覆盖时明确指定 preset。
- Classroom、Barcelona、Lone Monk、引擎原生动态中庭等作为真实代表性场景。尊重源物理输入、构图及摄影参数。线性真值、参考显示与自然摄影为不同观察域，不是不同照明方程。专项物理靶场不能替代真实场景。
- 并行支持高密实例、复杂 PBR/真实材质闭包、明暗与遮挡、镜面/宽瓣反射、透明/折射、介质、大气和气象。真实感包括慢移、急停、逆向、首帧显露、瞬时亮暗变化的时间响应；禁止以涂抹或漏光掩盖问题。
- 功能不被声明、不存在真实消费者或被关闭时，不保留无关 pass、资源、history、readback 与提交工作。确为其他消费者共享的必要产品不重复释放或建立。

## 平台与资产合同

基线是满足 [WebGPU 能力合同](WEBGPU.md) 的实测设备，覆盖独显、集显与统一内存。仅采用已暴露、可测的标准能力作 specialization，并共享逻辑 ABI。不能按设备型号、显存标称或某个灯数/阈值静默删效果。能力不足时以明确未支持或有证等价路径处理，初始化失败和不完整产品不是通过。

主路径不硬依赖通用 64 位整数/加减原子、multi-draw-indirect、mesh/task shader、硬件 RayQuery、裸指针 device address 或通用 bindless。语义相同、实现能力不同是正常 specialization，不复制 Renderer。

GLB/glTF 有界 Worker/WASM Cook 与 Offline Asset Compiler 发布共用正式资产、准入、驻留和 Renderer。实际格式遵守 [OegPackV7](specs/oegpack-7.md) 与[稳定 Native 不变量](architecture/native-shading.md)。Runtime Asset、GPU owner 与 Loader 生命周期分离；不允许本帧 GPU→CPU→GPU 回读驱动执行。

## 边界及验收

不是完整游戏引擎，不建设 three.js 兼容运行时、超大无界世界、Gameplay/ECS/网络同步。完整骨骼/蒙皮生态、未标准化 native-only 能力与插件系统不作当前 Core Reset 前置；不因此豁免已有生产变形能力的物理资格。

[ARCHITECTURE](ARCHITECTURE.md) 定义现行目标合同，[MASTER](MASTER.md) 给当前施工状态，[验证](VALIDATION.md) 给现役验收合同，旧[性能账本](performance/README.md)仅为历史证据，不能派发任务或签发新产品。源码及实际消费者决定现役能力；局部历史 PASS、结构设计、固定 FPS、图片看起来好或编译成功均不能替代产品验收。独立物理真值、线性分项、实际动态轨迹及同质量净成本缺一不可。
