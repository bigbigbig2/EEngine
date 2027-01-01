---
title: EEngine 核心物理产品与需求驱动执行重构设计书
state: history
version: "1.3"
date: "2026-12-26"
revision_note: "保留 v1.1 定量推演与 v1.2 完整迁移/分层验证；红队审查后补足开工治理、源码 CMU、实际 GPU/诊断 ABI、介质与路径、资源活性、性能可行性、合法对照、物理/时域规格；历史 v1.0/v1.1/v1.2 保留。"
status: DESIGN_FOR_REVIEW
base_commit: acdcce4f83fae1baa716909dc9c021c3769ffbea
---

# EEngine 核心物理产品与需求驱动执行重构设计书

**核心决策：统一物理事实与产品语义，按真实需求组织执行，允许不同物理机制拥有各自最合适的高性能实现。**

本文是基于实际源码全局审查提出的独立技术设计和工程执行方案，不是已实施结果，不替代工程现行权威合同，不创建平行路线图。本文所有新接口名、状态机、架构图及工作包均为待审设计；在正式授权后，优先演进当前源码、现有 ABI 和既有验证基础设施。未经授权不更改生产合同、物理门槛、历史证据或源码。

**历史使用说明（2026-12-28 原决定；2027-01-01 已由现役源码审查取代，现状见 [MASTER](MASTER.md)）：** 本书 v1.3 原始物理产品、几何/材质/光照/介质、设备边界、资源安全、真实证据、完整迁移与算法研究原则继续有效；不改原验收阈值。因实际源码及 Nsight 证实当前通用复杂求解器与固定编排不符合目标，W3/W4/W5、T-CMU1/2/3 不再是分别切换/整机测试的施工步骤。**当前唯一施工细则**见 [Transport × Execution/Temporal 联合生产迁移](core-reset/transport-replan-v2.md)，[MASTER](MASTER.md) 管现状，[VALIDATION](VALIDATION.md) 管验收，[plan](core-reset/plan.json) 管原产品依赖和 C/P/X。§10、§12、§15、§16 原次序/启动清单留作设计历史与按需技术参考，若与现役施工细则冲突，以后者为准；禁止依据旧入口重开 W-BOOT、碎片化 GPU 测试或把参考求解器强制为日常生产。§14 的历史条件模型仅说明当时挑战，不用于整体架构的帧时倍率预报。正式 T→E→I 独立准出、公共 ABI 与权限边界不变。

## 目录

1. [技术决策摘要](#1-技术决策摘要)
2. [设计依据与真实工程状态](#2-设计依据与真实工程状态)
3. [根因与架构健康度](#3-根因与架构健康度)
4. [目标架构与产品所有权](#4-目标架构与产品所有权)
5. [统一身份、几何与材质设计](#5-统一身份几何与材质设计)
6. [统一光运输设计](#6-统一光运输设计)
7. [需求驱动 GPU 执行设计](#7-需求驱动-gpu-执行设计)
8. [时域与最终合成](#8-时域与最终合成)
9. [现代机制与长期技术路线](#9-现代机制与长期技术路线)
10. [重构实施路线与工作包](#10-重构实施路线与工作包)
11. [性能模型与验证验收](#11-性能模型与验证验收)
12. [第一批开工指令](#12-第一批开工指令)
13. [源码与证据索引](#13-源码与证据索引)
14. [性能与 Blender Cycles 观感极限的定量推演](#14-eengine-性能与-blender-cycles-观感极限的定量推演)
15. [完整迁移单元、原子切换与高效测试分层协议](#15-完整迁移单元原子切换与高效测试分层协议v12)
16. [可执行规格：开工包、真实迁移边界与技术可行性](#16-v13-可执行规格开工包真实迁移边界与技术可行性)

---

# 1. 技术决策摘要

## 1.1 首选路线

不全面推倒 EEngine，也不继续以独立渲染效果为单位进行无休止的局部修补。

EEngine 具有真实的 GPU-driven 虚拟几何、精确查询、Native 材质编译及原子发布、虚拟纹理、帧图、命令事务、资源退休及独立物理验证基础设施。问题在于：多个效果仍拥有不同 readiness、失败语义、资源和真实物理事实边界，局部执行完成不能充分证明整条光路获得了合法结果。

统一：

- Scene、Geometry、Material、Light、Medium 事实及稳定身份、generation、lease。
- 每个物理结果的支持域、物理量、方向、PDF、实际完成/失败与恢复语义。
- 物理贡献归属、设备资源承诺和真实需求。
- 从 producer 到最终 consumer 和最后 fence 的证据。

不强制统一：

- 所有物理索引、所有材质布局、全部 ray tracing 算法。
- 所有 GPU kernel、全部屏幕像素的状态结构。
- 不同信号的一份万能历史。
- 已存在且经过验证的组件一律重写。

**统一物理语义并不等于统一为一个巨型 shader 或万能 SurfaceRecord。**

## 1.2 保留、重构、暂停和淘汰

| 方向 | 决策 | 依据 |
|---|---|---|
| 几何查询、VG、CWBVH、合格 SDF | 保留 | 当前实体化数据、精确支持域、历史阶段准出 |
| Native graph、publication、VT | 保留 | 现有真实材质来源、lease、分页、CPU 合同 |
| FrameGraph、FrameCoordinator、GPUCommandContext、编译队列 | 保留 | 真实宏依赖、缓存、命令所有权、提交事务 |
| Scene→Surface→Incident→Medium→Transport | 重构 | 资格、身份及自然场景实际消费者存在断层 |
| RendererCore / FrameProgramLowering | 重构职责 | 组合根承载过多准备、规划、能力及执行决策 |
| Actual demand 与设备预算 | 重构承诺 | 已有局部准入，但还需完整真实峰值和需求闭合 |
| Temporal / HDR 合成 | 重构语义 | 光学运动、时域身份、各贡献唯一归属未全证 |
| 全局共享/全局压紧、新 ReSTIR/神经缓存的大范围投入 | 暂缓 | 完整真实 Transport C 不成立；历史负证据需保留 |
| 假完成、无资格代理、被证伪候选、永久 A/B adapter | 有条件淘汰 | 真实替代闭环通过，旧依赖归零后淘汰 |

## 1.3 攻坚目标与定量依据（v1.1）

在 GTX 1650 Ti 复杂动态场景，正式物理合同保持不变，先以原生 20–30ms、720p 内部重建至 1080p 12–18ms 为实质架构性突破的研究目标，同时使代表性自然场景画质向 FLIP 0.10/ JOD 9.0 和进一步 FLIP ≤0.05/JOD ≥9.5 挑战。长期继续推进原生 12–16ms 与更高物理/感知质量。区间与指标是条件化研究目标，不是实测预测、保证或新的产品门。具体必要净加速、基础固定成本的敏感性、实际 ray throughput、Cycles A/B/C 分解与联合验收见第14章。

## 1.4 施工方式：先完整迁移，再集中验收（v1.2）

本设计采用 §15 的完整迁移单元（CMU）和原子切换节奏：先统一全局目标架构合同，在已授权产品范围集中完成全部受影响 producer、consumer、资源 owner 与生命周期；施工期仅作必要结构验证和关键风险点测，完整本地候选切换后集中进行实际产品 C 及同品质 P/X；最终全部产品完成后再做完整全栈综合画质、动态和性能。禁止用语义不一致的新旧混合链反复验收、长期临时兼容修补。保留原正式产品依赖、物理合同和必要验收；不等于任何阶段都不验证，也不要求重写未改变且正确的旧组件。§15 的测试触发与状态规则适用于全书工作包。

## 1.5 红队审查后决定的可执行规格（v1.3）

实际源审查证实，v1.2 仍有会造成施工死锁和大量无效投入的具体问题：现行 Transport Slice 规则与完整迁移矛盾；旧 A 未必合法且原 T-P1 仍强制通过；t-proof 实际未完成、旧性能工具绑定已过渡的内部路线；Volume/Boundary 来源、样本与任务状态、跨帧续跳承诺、真实介质/Scratch 字节、资源暂不足与 unsupported、物理贡献估计器及混合光学历史未够明确。v1.3 在 §16 逐项补充真实源码、最小施工规格和决策实验。**开工入口只有一次 W-BOOT 治理/授权核对，然后依首批 CMU 连续实现；不增加任何独立的强制质量门，不再为了文档完美反复规划。**

## 1.6 不是以完成任务数量为成就

成功必须同时满足：自然场景物理正确、实际工作与失败可归因、同品质整帧真实净胜、关闭态无无关工作、能力组合可移植、复杂域的实际资源有界。12.4 ms 挑战预算不是硬件极限或降品质的许可。

---

# 2. 设计依据与真实工程状态

## 2.1 目标与硬边界

唯一上限是 EEngine 自身的通用 WebGPU、现代实时 AAA 观感、真实动态复杂场景、物理自洽与尽可能接近硬件有效工作极限的目标。其他引擎和论文是机制与证据来源，不能成为 EEngine 的目标上限。

- 允许精确及经验证的近似，不要求每条路径同一种求解算法。
- 不静默降低几何、材质闭包、光学贡献、分辨率或动态响应。
- 未知、未决、非法、不支持不等于黑、天空、漏光、逃逸或完成。
- 不以 GPU 型号、固定灯数、固定帧节拍静默决定产品质量。
- 主路径不硬依赖通用 bindless、RT Core、RayQuery、mesh/task shaders、裸设备地址、通用 64 位算术/原子、显式多队列 Async Compute 等未经目标能力证明的 native-only 特性。
- 保留现有物理阈值、标准、公开 ABI 及历史证据，改变合同须单独明确授权。
- 成熟开放源码优先，固定 revision 和真实关键实现、来源及必要适配；不能通过玩具 demo 的简化误判方案。
- 以源代码、独立真值、实际生产消费和合法实测为最高事实源。

权威合同：[PRODUCT](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/PRODUCT.md)、[ARCHITECTURE](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/ARCHITECTURE.md)、[AGENTS](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/AGENTS.md)、[VALIDATION](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/VALIDATION.md)、[WEBGPU](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/WEBGPU.md)。

## 2.2 源及证据身份

| 项目 | 真实审查结果 |
|---|---|
| 分支 | master |
| HEAD | acdcce4f83fae1baa716909dc9c021c3769ffbea |
| dirty | false |
| dirtyHash | e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 |
| 未追踪源码 | 0 |
| Git 历史 | 2,140 次提交 |
| engine/src 跟踪文件 | 869 |
| 测试构建 | verifyTestBuild 核验源与产物双 SHA |
| 定向严格 CPU 测试 | 8 files，76 PASS，0 FAIL，0 SKIP，0 ledger exclusions |
| 历史 GPU/自然原件 | 登记 22 项历史原件，0 项本地可重新哈希核验；14 个当前引用 receipt 缺失 |
| 本轮 GPU / 自然复验 | 未执行；云端没有合法设备/真实现场原件 |

官方 core:status/check 报告 LOCAL_EVIDENCE_UNAVAILABLE、rendering acceptance NOT_EVALUATED。源码 identity 由项目自身 tools/diagnostics/lib/evidence-set.mjs 的 sourceIdentity 计算，包括受测路径真实 binary diff 与未追踪文件内容。本轮 build sourceSha256 为 c2ae670b078e1e3f56c4feae7d8275706da388bd7cd07b74e3ba25131ba1cd5c，outputSha256 为 a0ebe1b44464df9b31f5189861e22a713270d528b7a8d874a16edbdfee2b68eb。

本文证据语义：

- **[S] 当前源码直接证实**。
- **[C] 当前源码和具名 CPU 合同实测**。
- **[H] 历史 GPU/自然场景记录，原件未当次复核**。
- **[D] 设计、推断、候选及待验证目标**。

不能用 clean HEAD、已编译、历史报告或测试 exit 0 签发当前完整渲染产品。

## 2.3 阶段真实登记状态

依据 [机器计划](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/core-reset/plan.json)：

| 产品 | 状态 | 证据边界 |
|---|---|---|
| BASELINE | COMPLETE | 获准记录真实现状，包括实际失败，不等于物理正确 |
| GEOMETRY_VISIBILITY | COMPLETE | G-C1/C2/C3/P1 在历史实际支持域已登记签发；X1 REJECTED、X2 ACCEPTED |
| TRANSPORT | ACTIVE，未准出 | T-C1/C3 UNCOVERED、T-C2/C4 FAIL、X1–3 NOT_RUN、P1 NOT_MEASURED |
| EXECUTION_TEMPORAL | AWAITING_APPROVAL | 依赖 TRANSPORT，产品未验收 |
| INTEGRATION | AWAITING_APPROVAL | 完整产品、跨设备和整机尚未验收 |

历史 A/B/C 的定向验证及 D 的 oracle 通过不能拼成完整阶段通过。Transport v2 自身的 Slice C 还要求自然场景同源 opaque+GI；自然 Classroom 约 1,600 反射未决、介质 transition 是登记 blocker [H]，当前缺原始事件，不能推断某一具体原因占全部未决的大多数。

## 2.4 性能差距

旧中庭 GTX 1650 Ti 的同质量普通 GPU command 对照 [H]：

| 内部尺度 | 基线 | 优化后 | 优化后相对 12.4 ms 挑战 |
|---|---:|---:|---:|
| 0.67 | 87.35 ms | 84.10 ms | 约 6.78 倍 |
| native | 161.67 ms | 153.88 ms | 约 12.41 倍 |

几何更新实际数据行从 5,542 降为 102，34 次 AS 完整重建变为 34 次 refit。说明需求和差量组织方向合理。但这不是本轮完整源的性能重测，不能累加不同 scope 改善。单纯做更多局部几毫秒优化很难支撑挑战预算，须从完整工作链寻找结构性冗余及新范式。v1.1 第14章将该历史基线同历史轻场景/靶场、条件 Amdahl 模型、带宽与不相干射线吞吐进行完整分解；原生历史时间要达到 12.4ms 需减少 91.94%，缩放约 85.26%，两者不能混为同难度目标。

---

# 3. 根因与架构健康度

## 3.1 目标差距矩阵

| 目标 | 当前设计与证据 | 真实差距 / 影响 | 优先级 |
|---|---|---|---|
| 高密几何、精确查询 | GeometryQueryCut、WorldSceneQuery、VG scheduler [S/C/H] | 自然复杂光路支持域未完整贯穿 | P1 |
| 完整真实材质 | Native compiler、query material lease、source height、mip [S/C] | primary 与 secondary 的真实求值/缺页资格未全证 | P0 |
| 动态直接照明 | Light publication、Direct/MegaLightsV2、LocalVSM [S] | 真实支持及跨路径一致性、PDF、唯一计能 | P0 |
| GI/Reflection | Surface cache、screen probes、SecondaryTransport [S] | 资格和补洞估计混用风险、自然未决 | P0 |
| Glass/Medium/Fog | 有序栈、RGB extinction、实际 segment [S/C] | 介质边界身份、实际支持和失败恢复 | P0 |
| 透明与最终 HDR | 多产品消费、有序近层及尾近似 [S] | 真实贡献归属、半透明介质及尾部资格 | P0 |
| Hardware Roofline | 图、间接派发、压紧、差量 [S/C/H] | 未取得完整当前产品同品质模型与真实峰值 | P1 |
| 动态时域 | Native TAA、temporal identity、virtual motion [S/C] | 光学虚像、透明、介质、光源变化的终端身份 | P1 |
| 通用 WebGPU | 平台能力协商 [S] | 完整产品跨能力和设备验证未成立 | P2 |

## 3.2 因果链

~~~mermaid
flowchart TD
  A[统一真实场景] --> B[几何与材质事实]
  B --> C[不同光学 owner 独立资格]
  C --> D[命中/方向/介质/真实容量待解]
  D --> E[局部未决/显示补洞/不相容历史]
  E --> F[最终 HDR 物理完成和归属不充分]
  F --> G[Fixture PASS 但自然场景 BLOCKED]
  G --> H[无法建立合法的同质量全帧基线]
  H --> I[反复局部修补和优化难以验证真正净胜]
~~~

### 根因 R1：资源存在与逐路径物理完成脱节

[S] FrameProgramLowering.ts:1819–1825 检查 GI 是否 active、编码和 command；2534–2537 检查 consumer 和 fade。它不充分证明实际必要方向入射均已解析。opaque_deferred_lighting.ts:4391–4454 在 GI 未解析时通过太阳可见及向上法线计算 unresolved_gap_sky，属于需明确资格的环境估计，而不是完整方向积分。

[S] FrameProgramLowering.ts:3031–3066 焦散 encode 失败后复制 HDR，未见同段独立需求资格。对比玻璃 3617–3629 同样复制 HDR，但已经记录消费失败且检查实际 pending。不能一概将展示备用路径称为错误，关键是是否冒充已证物理完成。

### 根因 R2：过多局部 readiness 与执行/资源决策耦合

[S] RendererCore.ts 约 8399 行，FrameProgramLowering.ts 约 4640 行，职责分散在准备、资源、路径选择、提交前后及光学收据。render 返回 true 不等于已产生实际提交。既有 GpuVramGovernor 和 SecondaryTransport 已改进准入，不能照搬旧问题报告称当前全部无界。

[D] 图缓存拓扑与绑定 epoch 重叠可能造成 churn，需实际测量 invalidation、cache hit 和 CPU 成本再决定是否改，不以文件行数推导硬件性能。

### 根因 R3：定向证据与自然联合产品有断层；混合迁移期验证开销

[D] 在受影响生产/消费链尚未迁移完成时反复做完整场景验收，会让已知接线断点、临时兼容、重复 owner 与真正目标架构物理缺陷混在一起。此风险符合多 readiness/receipt 断层，但尚未测量其在历史研发时间中的比例，不能断言是唯一根因。v1.2 按 §15 把建设期检查、技术证伪、完整迁移与正式产品验收分开。

现有验证合同的科学目标合理，但需要区分测试时点及实际完整候选资格，防止在施工中重复进行无判别力的完整验收。真实证据链缺口仍在。字符串测试、CPU 参考和定向 GPU 能发现各自问题；真实自然复杂几何、多个 owner 同帧并存、介质交界、光学代际和容量重叠需要真实生产消费者验证。

根因是物理完成、数据身份与实际工作边界未全贯穿。次生结果是 pending、旧历史、画面补洞、重复执行和资源压力；诊断额外 CPU/GPU 成本是观测噪声，不得代替真实生产成本。

### 根因 R4：执行规则、正式验收与工具内部路线绑定可形成真实死锁（v1.3）

[S] 现行 transport-replan-v2.md:64–72/90–106/110–142/169–195 强制逐 Slice 顺序、自然 acceptance 与30分钟回绿；若未经一次治理统一，认真遵守仓库规则的 Agent 会走回旧流程。[S] tools/core-reset.mjs:318–323 要求完整 C/P/X 与最终 receipt，但旧源不具合法同品质 A。工具 short-bench.mjs:113–124/593–603/1018 对现存 gateActualCountClear、revert.transport-* 等内部路线有实际依赖；彻底替换可能令测试本身失去合法输入。plan 的 t-proof 仍 FIXTURE_REQUIRED/NOT_IMPLEMENTED。必须在 §16.1/16.7/16.10 一次明确解决治理、真实 proof 与合法基线，不为旧脚本复活旧架构。

---

# 4. 目标架构与产品所有权

## 4.1 统一生产数据流

~~~mermaid
flowchart TD
  A[Authored Scene / Asset Facts] --> B[ScenePublication]
  B --> C[WorldSnapshot / Leases / Generation]
  C --> D[VG / Visibility / World Queries]
  C --> M[Native Material / VT]
  C --> L[Light Distribution]
  C --> V[Medium Facts / Boundary]
  D --> E[Qualified Hit / Surface]
  M --> E
  E --> R[Demand-driven Transport]
  L --> R
  V --> R
  R --> P[Physical Contribution Products]
  P --> H[Unique Linear HDR]
  P --> T[Temporal Signal / Optical Motion]
  H --> Z[Reconstruction / Presentation]
  T --> Z
  Q[Device Admission + FramePlan] -.-> D
  Q -.-> R
  Q -.-> Z
  Z --> F[Fence / Retire / Receipt]
~~~

逻辑产品由唯一 owner 承诺。不是强制对每个产品建立大 buffer 或独立 Pass。真实消费者决定何时物化；普通高密路径尽可能保持融合，少量复杂路径按需求分配。

## 4.2 关键产品合同

名称为设计概念，实际优先演进现有类型而非引入平行 owner。

| 产品 | 事实 owner/落点 | 最小语义 | 直接消费者 |
|---|---|---|---|
| SceneFacts / WorldSnapshot | ScenePublication、GpuRenderWorld、WorldSceneQuery | 源场景、实例、空间索引、材质、光源、介质的同代租约 | 全部 |
| GeometryEvidence | VG、ViewGeometryExecution、WorldSceneQuery、VSM | winner、nearest hit、原始 primitive、形变、遮挡与范围 | Surface、光运输 |
| SurfaceClosure | Native material publication、GiSceneMaterials | 实际闭包、UV/footprint/mip、源参数/代际、采样资格 | Direct、GI、反射、玻璃 |
| LightDistribution | GPULightCollection、LocalLightWorkGenerator | 真实源、单位、方向、采样支持和 PDF | 积分器 |
| IncidentEvidence | GI/cache/probe owner | 有方向、位置、时间、支持域及有效性的真实入射或合格近似 | BRDF/介质/反射 |
| MediumSegments | SecondaryTransport + medium qualification | 实际界面顺序、T/S/Le、volume identity、真实距离 | 光运输/合成 |
| TransportResult | 具体算法 owner 共享结果合同 | 实际路径、贡献类型、终端/续跳、资格、能量 | HDR/Temporal |
| LinearHdr | 唯一物理合成 owner | 按归属的线性贡献及曝光基础 | Temporal/Presentation |
| TemporalSignals | NativeTemporalSeed、NativeTaaRuntime | 当前信号、真实光学身份和 motion/history 资格 | 重建器 |
| FrameCommitment | FrameCoordinator + device admission | 需求、真实生成和消费、资源承诺、提交与退休 | 执行 owner |

## 4.3 结果资格协议

| 状态 | 物理含义 | 处理 |
|---|---|---|
| NO_DEMAND | 无实际消费者 | 不发工作；不可当已经完成某物理积分 |
| KNOWN_ZERO | 合法计算得到零 | 可认证 |
| EXACT | 当前支持域精确求解 | 可认证 |
| QUALIFIED_APPROX | 已证支持域、误差、代际、动态恢复和实际净收益 | 在合法域可认证 |
| PENDING | 实际需求尚未完成 | 记录原因、身份、恢复入口，不认证 |
| STALE | 版本过期 | 撤销当前资格，重新求解或合法验证 |
| UNSUPPORTED | 当前资产/设备/语义无实现 | 明示，不伪完成 |
| INVALID | 非法拓扑、格式、数学或合同 | 拒绝、记录实际原因 |

1. 未确认估计可以作为独立展示备用，但不能以黑、天空、旧帧冒充物理已完成，不得作为下游真实光学证据。
2. 合法有证近似是可以进入生产的高性能产品，不把近似一律视为错误。
3. 所有 pending 必须带真实 cause、need、identity 与恢复入口。回放有界，不丢工作、不无界递归。
4. 资格聚合不能用平均 valid ratio 掩盖关键路径失败。
5. 正常生产资格尽量利用现有 compact bits、query debt、page feedback 与已有资源；完整事件转储独立诊断，不增加无需求正常帧重税。

### 资源事务状态机

~~~mermaid
stateDiagram-v2
    [*] --> Requested
    Requested --> Pending: 缺源/额度/PSO
    Pending --> Requested: 合法资源恢复
    Requested --> Reserved: 完整资源报价
    Reserved --> Published: 原子同代发布
    Published --> Encoded: 实际 product
    Encoded --> Submitted: 唯一 command owner
    Submitted --> Completed: Fence
    Completed --> Retiring: 无未来引用
    Retiring --> Released: 最后消费者完成
    Reserved --> Aborted: 取消/过期
    Aborted --> Released: 无 GPU 引用
~~~

区分 CPU API 返回、资源有效、命令编码、提交、GPU 完成和消费者真实读取。CPU cancel 不能代替最后 GPU fence；设备失效、旧代重叠及未提交 abort 必须分别处理。

---

# 5. 统一身份、几何与材质设计

## 5.1 Identity 模型

v1.3 的源级迁移地图和 Volume/Boundary 真实生成合同见 §16.3–16.4；以下身份是逻辑含义，不允许简单按照概念名哈希未知 volume 或另建平行事实 owner。

最少稳定身份，按实际消费决定编码，不要求所有像素永久保存全部字段或引入 64 位原子。

| Identity | 必要语义 |
|---|---|
| deviceEpoch | 设备生命周期、layout、handle |
| worldEpoch / lease | 当前真实世界事实 |
| scene/view/frame | 当前消费者与历史域 |
| instanceId + generation | slot 重用、形变、生命周期 |
| sourcePrimitive + productGeneration | 真实几何身份，而非局部 LOD 三角索引 |
| material program/param/texture generation | 实际 graph、参数、纹理和物理闭包 |
| lightId + publication revision | 当前光源身份、采样分布和 radiometry |
| volumeId / boundaryId | 真介质占据域与界面 |
| command / last consumer fence | 真实执行与释放 |

**volumeId 不等于某个 hit primitive、材质或子网格 id。** 同一封闭物体可有多个材质区和子网格，真实 entry/exit 仍属于同一介质。volume 定义必须依据合法源资产或经过验证的几何规则，不能按材质名猜 volume，也不能将任意开口 mesh 猜成实体。

## 5.2 几何服务与材质查询（概念接口）

~~~ts
// Conceptual contract only, not a frozen ABI or an all-pixel record.
interface QualifiedHit {
  lease: WorldLease;
  queryKind: "nearest" | "any" | "qualifiedApprox";
  receiver: ReceiverId;
  hit: HitId | null;
  geometry: GeometryGeneration;
  material: MaterialGeneration | null;
  tMeters: number;
  geometricNormal: Float3;
  shadingNormal: Float3;
  frontFace: boolean;
  footprint: Footprint;
  support: SupportCertificate;
  validity: Validity;
  reason?: FailureReason;
}
~~~

- nearest 必须是真最近；any-hit 仅回答实际存在性。
- Raster、world query、VSM、SDF 使用不同最有效的数据布局，但具有一致几何源和真实资格。
- 粗 SDF 可服务保守空跳过、候选筛选、具有明确误差的传播，不未经证明代替薄遮挡和真实介质交点。
- 几何缺页、有限栈、真实 WPO、Alpha continuation 未完成不得作为 miss。
- 方向、单位、实际 LOD/footprint 保持一致；compact lane 不使用无关邻居或相机导数冒充真实 hit 导数。

当前源码基础：GeometryQueryCut.ts:42，GeometryQueryCoverage.ts:16–19，WorldSceneQuery.ts:93–135/310–384/1002–1055，GiSceneLease.ts:425–550、GiAssetDistance.ts:14–44、gi_world_sdf.ts:665–674。保持现有精确 query cut 和页面生命周期，不重写整个 VG。

## 5.3 SurfaceClosure 与实际驻留

SurfaceClosure 具有真实 graph/value、实际参数 generation、UV/footprint、target/resident mip、validity。复杂 lobes、IOR、thickness、absorption、source height/derivatives 等只为真实复杂消费者物化；普通路径不背负完整扩展结构。

三类纹理采样结果必须区分：

1. 作者真实零值。
2. 合法粗 mip，实际 footprint 支持其近似。
3. 目标数据未驻留，甚至无可用父 mip。

第三种不能在某个 GI/玻璃/遮挡消费者中变成第一种。

第一批故障注入：目标页面缺失且父 mip 合法、父 mip 同样缺失、generation slot 重用、feedback overflow、真实 Alpha/WPO 及镜中 off-frustum hit。记录源材质、实际 mip 和支持范围、消费者及反馈恢复，检查真实 HDR。

现有依据：AppearanceGraphCompiler.ts:165/436–454/506–523，GpuNativeMaterialScene.ts:777，GiSceneMaterials.ts:225/681–707，NativeMaterialProducts.ts:72，shaders/virtual_texture.ts:176–234/424–426/568–610。共享 graph 不直接证明 primary/secondary 输出所有条件下相同；必须使用同物理位置、方向和 footprint 进行语义比较。

## 5.4 OEG-PROC 对接边界

当前 loadOprcScene()、OEG10MPK parser、Direct-VG producer、OPRT → BC7/BC5 路线真实存在。URL 入口整包 arrayBuffer，CPU 预建所有材质页 slab 后按范围 slice；非矢量材质默认逻辑维度 512。既有适配器不能证明完整原生冷随机查询、最新 OEG-PROC 实际码流和压缩目标。

保留现有公开资产入口，以 GeometryProduct/Material publication/Texture PageProvider 为扩展边界。后续使用合法实际 pack 的独立 A/B 比较同一真实场景 GLB、OPRC 和参考输入的身份、质量、整包读取、CPU 预处理、冷页合成、驻留和普通稳定帧。当前不合并仓库，也不因已有旧接口签发新压缩目标。

---

# 6. 统一光运输设计

## 6.1 数学及语义基础

唯一贡献归属还需明确估计器支持域、真实 PMF/PDF、delta 测度、NEE/BSDF/MIS 及 emitter/environment/segment 的单次计能，具体 v1.3 实施约束见 §16.8。

表面输运：

$$
L_o(x,\omega_o)=L_e(x,\omega_o)+\int_{\Omega} f_s(x,\omega_i,\omega_o)L_i(x,\omega_i)|n\cdot\omega_i|d\omega_i
$$

统一真实闭包、源光、方向入射、遮挡、量纲及积分测度。所有潜在正贡献域具有合法概率支持；proposal、PDF、实际方向与 MIS 一致。不能通过固定前缀、权重钳位、灯光数量或平均颜色丢失真实正贡献。普通图像误差不能替代路径能量与物理支持判断。

介质段：

$$
T(d)=\exp(-\sigma_t d)
$$

RGB 各通道分别积分，非均匀介质沿真实路径积分。依从相同传输方向：

$$
T_{12}=T_1T_2,\qquad S_{12}=S_1+T_1S_2
$$

S 为所声明模型下的介质散射/发射项，若分列 Le 必须明确加入位置，禁止重复计能。使用一致的 radiance/importance、Fresnel、Snell、eta² 的 Jacobian 约定；俄罗斯轮盘赌重要性记账不能替代实际 radiance factor。TIR 不跨界，不出入介质栈。

独立参考：[PBRT 4e Dielectric BSDF](https://www.pbr-book.org/4ed/Reflection_Models/Dielectric_BSDF)、[Equation of Transfer](https://pbr-book.org/4ed/Light_Transport_II_Volume_Rendering/The_Equation_of_Transfer)、[Transmittance](https://www.pbr-book.org/4ed/Volume_Scattering/Transmittance)。

## 6.2 TransportEvent / SegmentResult

**v1.3 补充：** 沿用当前实际 SecondaryTransport 的 37–109 输入/资源/输出与 owner，不新建并行 TransportEvent 框架。样本资格与 GPU/CPU 任务状态、RR 真实终止、部分样本、借用 scratch continuation 与持久跨帧 work 必须分开；见 §16.3、§16.5。

~~~ts
// Logical contracts; select packed data layouts based on actual consumers.
type TransportEvent = {
  lease: WorldLease;
  receiver: ReceiverId;
  path: PathId;
  parentEvent: EventId;
  ray: Ray;
  hit: HitId | null;
  volume: VolumeId | null;
  material: MaterialGeneration | null;
  distanceMeters: number;
  orientation: BoundaryOrientation;
  closure: ClosureClass;
  pdf: number;
  measure: SamplingMeasure;
  mode: "radiance" | "importance";
};

type SegmentResult = {
  event: EventId;
  validity: Validity;
  transmission: RGB;
  scattering: RGB;
  emission: RGB;
  contributionDomain: ContributionDomain;
  terminal: boolean;
  continuation?: ContinuationToken;
  reason?: FailureReason;
};
~~~

同一事件可用不同物理求解器，但必须保持实际 receiver、source/volume、材料和真实路径语义。概念执行：

~~~text
request -> qualified geometry hit
        -> qualified SurfaceClosure
        -> ordered boundary / medium
        -> segment T/S/Le or exact/qualified surface integral
        -> terminal contribution OR bounded continuation OR explained pending
        -> actual unique consumer
~~~

不强制所有光线拥有同样数据量；ordinary opaque 不承担介质栈和长续跳状态。只有实际具有这些需求的任务才分配相应记录。有限队列若不足，未完成请求有真实 reason、恢复和代际，不把它们截断为已知零。

## 6.3 Direct Lighting

实际生产路线 Direct/MegaLightsV2；OpaqueDeferredLightingPass.ts:498–501 的 restirReservoirBytes 为 0，3371 附近明确 ReSTIR Mode A/B 退役。megalights_v2.ts:107–122 以实际需求和灯数等条件选择路径。

保留确定性与 stochastic 实现，但统一 GPULightCollection publication、真实 source、可见性、方向、实际 PDF、透射和唯一计能。不能用路由选择降低物理支持。

首批反例：

- 8/9、16/17 灯，只改变一个无关或具有已知贡献的灯。
- 多个强灯被遮挡、唯一弱灯可见。
- 光源突然熄灭和替换身份。
- 矩形光、细遮挡、Alpha、RGB 透射与真实世界可见性。

输出实际源 support、sample PDF/measure、真实 visibility、统计能量/偏差、unknown 与实际 work。当前定向 PASS 不代表自然全灯正确。

[ReSTIR DI](https://research.nvidia.com/publication/2020-07_spatiotemporal-reservoir-resampling-real-time-ray-tracing-dynamic-direct) 与 [GRIS](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/index.html) 可以在完整 C 后比较。其价值是集中采样及合法信息复用，不是凭空跳过未实际查询的光源。若采用 [RTXDI](https://github.com/NVIDIA-RTX/RTXDI)，固定原版 revision，保留合法 RIS/GRIS 算法、概率补偿和时空映射，仅对 WGSL 和标准 WebGPU 所需部分做忠实适配。

## 6.4 GI、Incident 与 Reflection

- 真实 IncidentEvidence 包含方向、位置、空间时间支持域；cache 不能用任意视向 outgoing color 代表任意入射。
- 宽瓣可复用已证方向/空间支持的辐射；镜面窄瓣、不确定方向、off-frustum 需要实际补查。
- Screen-space miss 不能证明世界 miss；几何/源/光源/材质版本变化须撤销旧资格。
- GI 中几何可见性和 authored micro-AO 各自作用域明确，不重复遮挡同一事实。
- unresolved_gap_sky 等展示补洞单独标记，不参与正式 C，也不能成为后续介质/反射的真实源数据。
- 优先利用既有 GiSurfaceCache、GiScreenProbes、GiGpuOwner 和共享 query，实际测 cache reuse 价值、支持范围、失效及更新成本。
- 69–73% 精确 spill 等历史证据不能证明所有域都失败，但足以警告不能将稀疏先验当默认合法性能机制。

[S] opaque_deferred_lighting.ts:4391–4454 使用太阳可见和向上法线估算缺失 GI 环境项；FrameProgramLowering.ts:1819–1825/2534–2537 仅证当前 GI 的图连接/资源和 fade，实际逐点物理资格尚需补。先改状态归属与真实 consumption receipt，而不是立即删除备用画面。

[NVIDIA SHaRC](https://github.com/NVIDIA-RTX/SHARC) 能借鉴世界空间 radiance 复用及更新机制；须计方向/空间支持、缓存内存、失效与实际更新，不因命中率高就将错误半球或光源均值视为合格入射。

## 6.5 Glass、Medium、TIR 当前核心攻关

具体源 VolumeFact/BoundaryFact 生产者、真实闭合拓扑、相机内初始有序介质占据、镜像、body bulk optics 与 surface material 的关系必须按 §16.4 补足。该规格不预断言任何一个假设导致约 1,600 条自然待解；现场只选择有实际证据的主因验证。

gi_secondary_medium.ts:4–76 已有四层介质栈、约 144 B/path、严格 identity、lease 及 Beer-Lambert；gi_forward_secondary.ts:344–347 对 transition/invalid interface 产生 pending。GlassSecondaryTransport.ts:50–89 已与共享 SecondaryTransport 部分合流。当前 SecondaryMediumSegment.ts:41–78 明确 directional incident/RGB 资源资格，不能照搬旧设计宣称当前仍静默假黑。

**先找出自然 Classroom 实际首次失败事件及比例，保持严格匹配，不猜具体根因。**

| 候选根因 | 只改一个变量的最小反例 | 输出/判别 | 禁止伪修复 |
|---|---|---|---|
| 跨子网格 volume 错认 | 同一闭合玻璃体两个材质区/子网格 | entry/exit volume、primitive | 允许任意材料出栈 |
| 开放/非流形 | 删除一个实际边界 | 确实无合法出口 | 猜固定壁厚 |
| 起点介质内 | 同一闭体，相机从外到内 | 初始 medium | 强制从空气开始 |
| 嵌套 | 合法内外介质层 | push/pop 顺序、实际段长、透射 | 固定只留一层 |
| 重叠 | 两独立体积重叠 | 合法 priority 或 unsupported | 随机消栈 |
| TIR | 临界角两侧 | 真实方向、Fresnel、栈不变 | 强制透射 |
| 容量限制 | 只改变实际 budget | pending、真实恢复入口 | 截断后当完成 |

自然失败分类满足请求计数闭合：

$$
N_{requested}=N_{complete}+N_{pending}+N_{unsupported}+N_{invalid}
$$

终端必须收到真实资格。合法资产的未完成要求真正恢复或明确仍阻断；无合法支持的资产如实报告。不能只让 pending counter 变成零。

## 6.6 Fog、Caustics、Transparency、HDR 唯一计能

Fog 必须按真实介质段、方向入射、距离、RGB extinction、散射进行积分。没有合法方向数据时可明确 pending 或经过验证的近似，不默认 camera-center、固定天空或平均方向是真实 incident。

焦散：FrameProgramLowering.ts:3031–3066 encode 未成功时 copy HDR，本段未见独立需求资格；必须区分无焦散需求、实际计算为零、尚未完成。玻璃已经有失败消费与 GPU pending 证明，保留并统一。

透明：native_transparency.ts:211–231 的有序层结果支持真实排序与失败；235–237 weighted overflow tail 是独立近似。必须证明其支持域和误差，不能前层精确就视为整体精确。

普通有序 Alpha 合成：

$$
L=\sum_i T_{<i}\alpha_iL_i+T_{all}L_{background}
$$

复杂折射、多介质段和真实空间遮挡不能全部降为普通 Alpha blending。

| 物理贡献 | 唯一归属 |
|---|---|
| 表面发射 | 源 emission |
| 表面直接照明 | Direct transport |
| 间接漫反射 | Incident × diffuse |
| 镜面间接 | Specular transport（与 SSR/IBL 分区） |
| 透射 | Boundary + Medium transport |
| 体积散射/发射 | 有序 MediumSegments |
| 焦散 | 明确且不与前述重复的光路径域 |
| 最终 HDR | 唯一物理合成，仅消费实际贡献 |

这个账本是逻辑规则，不意味着生产每帧分配全部全屏分项纹理。需要完整分项的 oracle 和 capture 使用独立诊断路径，正常帧不为无消费者产品付费。

---

# 7. 需求驱动 GPU 执行设计

## 7.1 帧计划与组合根

~~~text
authored change + actual consumer demand + device capability
   -> source snapshot and readiness
   -> prospective resource quote / reserve
   -> immutable FramePlan
   -> encode-only ProductOwners
   -> compile/reuse FrameGraph; GPU indirect controls work
   -> one GPUCommandContext submit
   -> actual fence / consumer receipt / resource retirement
~~~

概念 FramePlan：

~~~ts
type FramePlan = {
  snapshot: { world: WorldLease; view: ViewId; deviceEpoch: number };
  profile: CapabilityFingerprint;
  demand: readonly ActualDemandDomain[];
  products: readonly ProductDeclaration[];
  commitment: ResourceCommitment;
  topologyKey: GraphTopologyKey;
  bindingVersion: DynamicBindings;
  failurePolicy: FailurePolicy;
};
~~~

Renderer 负责组合而非拥有每个 GPU 资源或边编码边决定完全不同的物理事实。继续使用现有 FrameProgram、FrameGraph、FrameCoordinator。保留真实异步编译及资产流送，不引入同一帧 GPU→CPU→GPU 控制或效果私有 submit。

静态拓扑与动态绑定需区分。RendererCore.ts:7670 编译图 key 包含材质 revision、VG binding epoch 等，具有潜在缓存抖动风险；先测命中、失效原因、CPU compile/encode 和真实绑定正确性，证明 topology 不变才能重构拓扑 key。若不构成瓶颈或新方案增税则停止。

## 7.2 全设备资源承诺

v1.3 强制在现有 governor/accounting 和真实 owner 基础上判定暂时 headroom 不足与永久不支持，并建立跨必要 owner 的真实 quote group 和 task debt 恢复；规格与当前 sharedBytes 计算见 §16.6。这不是另一个资源管理器。

$$
M_{peak}=\max_t(M_{resident}+M_{pinned}+M_{retiring}+M_{staging}+M_{transient}+M_{new})
$$

各项按实际同时存活分配归类，避免在 resident 与 retiring 重复收费。保留 driver 外部压力、设备 limits 和实际测量的不确定性。不能把所有 owner 最大值简单相加，也不能把名义预算当真实硬件容量。

- 新旧代同时存活必须计完整真实 overlap。
- 异步 owner 创建前 hold reservation，实际发布后移交资源账本。
- CPU cancel 与最后 GPU fence 分开，提交/取消/设备丢失分别处理。
- 每个帧计划在资源创建前承诺实际必需容量，保持有资格的恢复路径。
- 无合法容量时未服务工作保持 pending，不通过压低几何、分辨率或材质品质处置。
- 默认正常帧无需求效果零增量工作；共享必要资源不重复释放或分配。

现有 [GpuVramGovernor.ts:83–110](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/gpu/GpuVramGovernor.ts#L83-L110) 已限制 Transport 增量窗口、退休和预约；SecondaryTransport.ts:331–390 已检查 primary/local/Alpha/view/aux bytes。FrameCoordinator.ts:115–195 的 overlap/flight 不等于整个设备实际 peak。扩展这些机制，不另造一套资源池。

数学示例：若 1080p 全部像素同时拥有 144 B 介质栈本身，约 284.8 MiB；但 [S] gi_forward_incident.ts:181–185 满扩展 path 实际为 64+144+96=304 B，假设全屏同一容量仅 path 约 601.17 MiB。结合 SecondaryTransport/GiExactTrace 当前字节公式，非 extended 满扩展 profile 每行主导 shared allocation 约 1176B，全屏假想 capacity 约 2.27 GiB，尚未计其它必要资源。**并非当前全屏实际分配，且该规模通常不能在合法设备 binding 上直接实现。** §16.6 列真实公式、现有 chunk 量级及组预约，说明高密普通路径不可默认承担复杂介质与全局完整路径状态。

## 7.3 GPU 任务组织：普通融合 + 复杂稀有路径分区

~~~text
GPU primary visibility
  ├─ dense ordinary surface -> fused hot path
  ├─ complex material -> typed bins
  ├─ alpha unresolved -> bounded continuation
  ├─ dielectric / medium -> segment queue
  └─ missing exact support -> demand/replay
       ↓
  Uniform result qualification; unique contributions
~~~

队列不能无界，原子计数和容量不等于实际需求数；overflow 保留真实未服务任务。利用现有压紧与 indirect，不对 CPU 读回实现同帧调度。

候选必须先计算收益：

$$
(N-A)c > Q
$$

N 是提交 lane 数，A 实际活跃任务，c 完整任务成本，Q 为分类、压紧、排序、状态搬运和额外 dispatch。该式仅为该机制盈亏估计。A 接近 N 时密集融合可能最优；稀有复杂路径则可能因发散、寄存器、缓存而值得拆分。实际测 D/A、状态流量、阶数、占用和完整整帧收益。

OpaqueDeferredLightingPass.ts:3757/3760/3767/3840/4151 已有 compactSort 和间接派发，应复用真实生产实现。不同硬件使用实际 features/limits 的等价 specialization，不硬编码 subgroup 宽度，禁止假设存在原生 SER、bindless 或多队列 Async Compute。

## 7.4 可测性能模型

先在 W0 复用历史/实际源和必要固定诊断完成 §16.2 Cost Card 的理想可省工作上界与新增成本；不是提前进行混合架构 P。必须以 complete/current optical 实际帧计量，RendererCore 返回 true 可能 defer。见 §16.6 Actual frame。

$$
T_{stage}\simeq T_{fixed}+\max(F/P_{eff},B/BW_{eff})+T_{dep}+T_{sync}
$$

F 为实际算术或标明估计，B 为访问字节或有效工作量估计，P_eff、BW_eff 基于同设备实际测试，非理论峰值。模型用于归因和判定可省工作上界，不是精确预测 GPU 时钟。共享带宽/缓存/依赖、重叠 scope 不可直接相加。

| 维度 | 采集项 |
|---|---|
| CPU | scene publish、frame build、graph compile/cache hit、bind group、encode、PSO cold、GC |
| GPU work | active vs dispatch lanes、actual visible/rays/alpha/medium/light/material query、overflow |
| GPU timing | 普通整帧 P50/P95/P99/Max；独立 trace scope |
| Memory | resident/pinned/retired/staging/reserved/transient/peak、allocation churn |
| IO | requested/admit/read/publish/sample，冷页、队列等待、真实反馈 |
| Sync | submit/fence/readback/retire、abort/设备丢失 |
| First use | pipeline compile、首当前帧、首完整光学帧、准备与传输墙时 |

未能获得真实 occupancy、寄存器、缓存计数时明确 UNKNOWN，不从 Shader 代码推测数值。必要时使用授权真实设备的硬件 profiler。普通生产 capture OFF；详细诊断独立采集，记录 overhead，不把真实生产成本转移进诊断模式。

具体挑战预算反推、当前昂贵域所需净加速、射线/带宽上界及可证伪实验见 §14.3–14.4、§14.7。完整 C 建立后以现场当前 T_old 与经测量实际计算量替换所有假设，不将旧历史耗时作为当前净胜基线。

参考 [Roofline 原始研究](https://www2.eecs.berkeley.edu/Pubs/TechRpts/2008/EECS-2008-134.html)、[Wavefront 原始研究](https://research.nvidia.com/publication/2013-07_megakernels-considered-harmful-wavefront-path-tracing-gpus)、[WebGPU 标准](https://www.w3.org/TR/webgpu/)。

---

# 8. 时域与最终合成

## 8.1 保留现有结构，补齐光学信号身份

同一像素多贡献可能拥有不同运动对应。v1.3 §16.9 对单主导、独立高价值多贡献及无法合法分离明确历史策略；保留 NativeTaaRuntime 现有有效 owner/rollback，并按实际需求物化信号，不默认全像素多份历史。

RendererCore.ts:5795 已传 sceneEpoch、camera revision、pre-exposure、scale、deviceEpoch；NativeTaaRuntime.ts:4421/4560 有 identity/response，4855–4906 有事务 rollback。TemporalHistoryRegistry.ts:141–198 有资格与曝光检查。它们是迁移基础，不另写整套 TAA。

目标信号合同：

~~~ts
type TemporalSignal = {
  kind: "surface"|"diffuseIncident"|"specular"|"transmission"|"volume"|"translucency";
  current: FrameEpoch;
  geometry: GeometryIdentity;
  opticalSignature: OpticalPathSignature | null;
  motion: Motion;
  footprint: Footprint;
  exposure: ExposureBasis;
  validity: Validity;
  confidence: Confidence;
};
~~~

表面 motion 不充分代表镜中虚像、玻璃折射、介质和多层透明。额外历史 identity 仅实际需要的域存储。当前路径、代际、支持域、遮挡、光源或介质发生不相容变化时，必须撤销对应历史资格并发布当前响应，不一概清除无关世界产品，也不能以旧结果冒充当前。

| 事件 | 独立动态验收 |
|---|---|
| 慢移、停止、逆向 | 光学虚像运动、高频细节、重影长度、稳定/恢复 |
| cut、首帧显露 | history reject 与首真响应 |
| 光源熄灭、亮起、运动 | 当前线性能量与尾部残留 |
| 玻璃、介质变化 | 真实路径、虚像 motion 和有序段 |
| Alpha、透明层 | 真实遮挡顺序、reactive 信息 |
| VT/mip/material epoch | 局部身份重新验证而非全局错误旧历史 |
| multi-view | 世界共享、每 view 独立信号与历史 |

[AMD FSR 官方文档](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-upscaler/) 能借鉴 reactive 和 transparency composition、motion support 语义；不必立即替换 Native TAA。保持冻结白炉、T0/T1/T2/T3 证据与动态原合同。

## 8.2 最终 HDR

各物理贡献在一致线性工作/预曝光基准下进行一次合法合成。摄影曝光、色调映射、bloom 可服务产品视觉目标，但不替代独立线性物理真值；显示画面看起来好不能遮蔽物理源、能量、方向或时间不合格。

普通路径不建立无消费者的多份全屏分项；真实诊断沿现有 capture 获取需要的分项。时域重建不得向上游生产物理链伪造已确认数据。特别地，历史缩放动态短轨迹虽性能优良，Delta JOD 仍曾为 0.684 而 FAIL；因此 native 与 scaled 所谓同品质，必须由原动态门及 §14.5/14.7 的 A/B/C 与真实光学事件对照证明。

---

# 9. 现代机制与长期技术路线

目标是理解成熟机制的实际收益和适配成本，勇于替换已证亏损技术，不因他人引擎使用某技术就把它作为唯一上限。

| 原始机制/来源 | 可迁移价值 | 明确限制与决定 |
|---|---|---|
| [CWBVH](https://research.nvidia.com/publication/2017-07_efficient-incoherent-ray-traversal-gpus-through-compressed-wide-bvhs) | 压缩节点/栈、降低不相干射线流量 | 保留当前精确支持，量化误差/节点访问需实测 |
| [Nanite 作者课程](https://advances.realtimerendering.com/s2021/) | Cluster 层级、实际需求与 GPU 工作 | 不照搬硬件接口，raster LOD 不替代真实光学次级 |
| [Lumen 2022 作者报告](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) | 混合表示和辐射复用 | 简化 query 几何与真实 raster 可能不匹配；不可无证替代 |
| [ReSTIR/GRIS](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/index.html) 与 [RTXDI](https://github.com/NVIDIA-RTX/RTXDI) | 高价值候选与统计时空复用 | 正支持、PDF、视向/历史身份、偏差方差与实际成本 |
| [SHaRC](https://github.com/NVIDIA-RTX/SHARC) | 世界空间重复入射/辐射利用 | 方向、空间域、动态有效期、cache storage/resolve 成本 |
| [Wavefront Path Tracing](https://research.nvidia.com/publication/2013-07_megakernels-considered-harmful-wavefront-path-tracing-gpus) | 减少复杂异质路径发散、寄存器压力 | 额外队列、状态搬运及 dispatch；密集同构域可融合 |
| [SER](https://developer.nvidia.com/blog/improve-shader-performance-and-in-game-frame-rates-with-shader-execution-reordering/) | 执行/数据一致性 | 只借鉴机制，不要求 WebGPU 提供原生 SER；软件重排成本实测 |
| [Frostbite FrameGraph](https://media.gdcvault.com/gdc2017/Presentations/ODonnell_Yuriy_FrameGraph.pdf) | 宏依赖、资源寿命及复用 | 不重造既有图，不假设显式多 queue 重叠 |
| [Software Virtual Textures](https://mrelusive.com/publications/papers/Software-Virtual-Textures.pdf) | 数据反馈、驻留、真实页面访问 | 真实 mip/identity/支持资格必须贯穿采样和消费者 |
| [PBRT](https://www.pbr-book.org/4ed/Reflection_Models/Dielectric_BSDF) | 独立物理方程和 oracle | 离线参考非实时生产上限 |
| [AMD FSR](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-upscaler/) | 光学运动、透明、时域信号语义 | 不能用历史掩盖错误源，不照搬特定固定实现 |

建议保留长远 hybrid path transport 方向：GPU-driven primary visibility；窄瓣、镜面、折射、薄遮挡用实际必要真实查询；高阶可证相容的方向辐射信息复用；成熟 path guiding、reservoir/path reuse、directional radiance cache 和可移植软件重排作为完整 C 后的候选。若真实证据证明其他技术范式能产生数量级净胜，可以替换当前求解器。

---

# 10. 重构实施路线与工作包

工作包用于详细设计和执行任务分解，不取代现有 Core Reset 机器计划。遵循其真实阶段依赖和正式授权。**v1.2 的执行时序由 §15 完整迁移协议统一：W1/W2 是完整 Transport 迁移内部工作；W3 在受影响链全部切换后承担集中自然 C 与必要 T-P/X。W4/W5 按实际依赖完成各自完整迁移，W7 是最终引擎集中全栈验收；必要前置产品资格不跳过。** 预计成本为工程工作量区间，不是完成承诺。

~~~mermaid
flowchart LR
  BOOT[W-BOOT 一次授权治理统一] --> W0[W0 真实自然基线及可行性] --> W1[W1 介质与边界实装]
  W0 --> W2[W2 资格与贡献实装]
  W1 --> W3[W3 完整切换及 Transport C/P]
  W2 --> W3
  W3 --> W4[W4 完整执行迁移及风险验证]
  W3 --> W5[W5 完整信号迁移后集中验证]
  W4 --> W6[W6 高上限机制候选]
  W5 --> W6
  W6 --> W7[W7 总装和跨设备]
~~~

## W-BOOT 一次授权及治理统一（开工必要工作，不是新产品 Gate）

先按 §16.1 确认实际 source、owner、现役授权与执行规则冲突。经一次正式批准修订确实需要调整的现役 Transport 内部验证时序及旧锁口径，正式 C/P/X、原 A 资源安全前置、独立物理义务、自然支持域、公共 ABI 和产品依赖保持。必要 core:check/check:docs 与具名治理测试，不启动 GPU。实际授权不清时只就冲突项请求明确裁决，同时进行其它合法源准备。随后执行 W0，不反复创建新的治理工作。

## W0 恢复真实自然证据与可行性普查（P0）

预计 0.5–1 天，依赖真实资产和原工作区。

- 输入：原工作区 .local/validation/core-reset-transport-v2-A-20261226/slice-progress.json、对应 Classroom 自然 current C、介质/反射诊断、真实源/固定镜头及合法 GPU。
- 行动：冻结 sourceIdentity、核对原始原件 SHA。只有原件不足以定位关键风险或形成可信起点时，做一次同场景必要 failure census；冻结真实 A 后不反复重建历史。W0 是基线诊断，不是对尚未搭好的新架构进行验收。
- 输出：可重复真实失败或准确核验对应原件，加 §16.2/16.9 的真实工作上界 Cost Card 和最小源/质量对照风险信息；尽量复用旧证据、必要时一次实际观测，不预签 P。A 的安全准入按原真实义务验证。缺现场数据对应验收 BLOCKED，不以新 fixture 冒充自然结论；继续其它无依赖的合法源码/规格实现。
- 回滚：不动生产，只产生独立诊断。

## W1 真实介质边界与首次失败（P0）

预计 1–3 天起。

- owner：现有 SecondaryTransport/medium 与必要 WorldSceneQuery 直接依赖。采用 §16.3 CMU-1 的真实路径映射及稳定 seam、§16.4 volume/boundary 事实源、§16.5 sample/task 状态与 same-command continuation、§16.6 实际路径及预约规格。保持原现有架构的可信组件，从真实首次失败选择最小闭包。
- 先按真实原因分类全部 pending，捕获每类可复现最小事件轨迹，确认一个真实假设。
- 从完整 Transport 迁移单元出发，集中实现真实 volume/boundary/hit/medium/续跳接口及其所有受影响消费者；保持原物理谓词。先做 §6.5 独立解析及必要 L0/L1 风险试验，不在其它光学消费者仍使用不相容旧协议时反复完整 Classroom 测试。
- 内部实现出口：介质部分源调用、结构、身份、必要独立物理控制和失败语义具备准入 W3 的条件；所有受影响实际 consumers 纳入 W1/W2 完整切换清单。**实际自然镜头终端恢复与 C 的出口移至 W3 集中验证，不在 W1 局部签正式产品。**
- 回滚：coherent owned patch 与原冻结证据。禁止放松严格匹配、增大所有预算、改门或为混合状态增加永久兼容层。

## W2 物理资格与贡献归属（P0）

预计 2–4 天起。与 W1 的独立数学、source/receipt 归因可并行，涉及同一 production owner 的编辑必须串行。

- 将 GI provisional 估计与真实方向 product 分离资格。按 §16.3 CMU-2、§16.7 proof reader/实际 consumer 和 §16.8 真实估计器与贡献归属规格实施；沿用现有 StartupOpticalReceipt 和独立诊断，不新建全屏 ledger。
- 焦散需求建立明确 no-demand/known-zero/pending；接入实际最终消费。
- Glass/Fog/Transparency 的当前身份、实际分段、唯一能量和显示备用边界对齐。
- 与 W1 形成统一 producer→全部受影响消费者闭合；实现期只针对真实状态、ABI、数值或生命周期关键风险做最低必要注入（缺材质/VT/PSO、overflow、旧代等），完整真实终端自然测试集中到 W3。
- 内部实现出口：资格编码及消费接线源级完整，没有将 placeholder、显示估计或未执行冒充正式 C；记录 W3 必验实际自然场景及原门。资格追踪普通帧不承担无关重 capture。
- 回滚：原始真实画面和物理证据保留；未完整迁移部分显式 INTERNAL_UNFINISHED，不修补混合链假绿色。

## W3 完整 Transport C（P0）

预计 3–7 天起，取决于自然 blocker，可能更长。

- 使用当前成熟 dense exact 及已有独立参考，不引进未经证实的新全局共享或压紧。
- 真实材质、光源、方向、反射、介质、Alpha、透明、实际消费者与 HDR 的受影响生产链全部实现。补齐 §16.7 当前 t-proof 原登记义务、真实新 ABI/诊断读者与实际 producer/consumer，不能为旧 short-bench 路线检查复活旧 owner。应用 §15 CUTOVER_READY 源级检查，完整替换旧链，去除失效旧 owner/临时 adapter；一次候选接线/运行 smoke，不将 smoke 当 C。
- 只有 coherent candidate 真实运行，才集中必要定向回归、同源自然场景、原白炉和 T-C1..4。回到 W0 同一镜头证明 W1/W2 的真实未决、能量、贡献与实际终端恢复，不拼接旧 dirtyHash 的 PASS。
- 集中正式 L2/C；以 §16.10 RenderRef A0/A1/B 区分历史有物理缺陷记录、真实最小正确参考及同品质完整候选。当符合物理合同后才取得合法 T-P1 整帧基线及正式必要 P/X，缺合法 A1 或无净胜明确真实阻断，不借假 A、无限重试或拖延到后续产品伪造 PASS。执行 §14.7 R-P0/R-Q0，记录真实 A↔B↔C，重新计算而非照搬历史性能假设。完整 C 之后的性能工作仍须满足原阶段退出条件；不提前签署或开始无授权下一产品。
- 出口：原正式合同成立。任一 C 红不被其它域性能收益抵销。
- 回滚：最近真实合格 coherent source，不能用旧 C 冒充新 C。

## W4 帧计划、资源与实际调度（P1）

预计 5–10 天起，在 TRANSPORT 具合法 C 后推进正式执行产品。

1. 基于 W3 已合法 coherent C 的实际基线和 W0 前置 Cost Card，测完整工作量和成本找主导瓶颈（§16.2、16.6）。执行 §14.7 R-P1/R-P2/R-P3，核验高成本域的真实可省工作上界与基础成本；若当前执行架构尚在受影响单元重构，不用混合路由整帧时间签 P。
2. 若 graph churn 真显著，分离拓扑与动态绑定。
3. 扩展设备级资源预约、旧代重叠、stage lease 及真实退休。
4. 减少相同事实重复查询、重复材质 eval、全量清零与无效 dispatch（仅有真实证据时）。
5. 密集简单路径与按实际稀有异质需求的 wavefront 进行同品质 A/B。
6. 每个真实结构性候选应先完成 producer→全部受影响 consumer→实际 retire 的迁移，CUTOVER_READY 后完整切换为本地 coherent B；必要 smoke、C 后集中实际 P 与 A 对照。**不是先拿新旧混合架构的性能去证明净胜，再替换核心链。** 按实际结果保留完整合法实现、删除失效桥接/旧引用，或依法回滚/退役亏损候选；合法必要 fallback 不删除。
- 出口：执行产品完整、E-C/P/X 原合同、普通净胜、资源峰值与长尾证据；无真实工作损失。
- 回滚：每个完整候选保留一组 coherent owned patches 与合法 A 的可恢复证据，必要时按真实所有权回退，不保留已证亏损路线为常设默认，保留必要有资格 fallback。

## W5 光学信号和真实动态（P1）

预计 5–10 天起。与 W4 独立验证可并行，生产交叠域由单一集成 owner 负责。

- 按 §8 和 §16.9 的真实光学信号、同像素多贡献独立对应、view-local history、运动、首响应、曝光基与失效实现。
- 完整光学 signal、历史 consumers、指定 HDR 输出的新链完成并通过 CUTOVER_READY 后集中使用合法同源自然场景慢移/停/逆/cut、灭灯、Alpha/玻璃/介质、VT 与多视图。按 §14.7 R-Q1/R-Q2 做 high-risk ROI 和 native/0.67 动态画质对比，不能只拿静态均值证明等价。施工期只保留 signal/identity/回滚等必要风险验证。
- 出口：原物理门、动态响应、真实输出、重影/长尾及同质量性能。
- 回滚：真实合格时域链，不能以全部禁历史或常量混合掩盖响应错误。

## W6/W7 高上限机制和总装（P2）

完整 C/P 后比较现代候选，成熟开源实现优先。只在实际支持、质量、净胜、正确生命周期成立时采用。最后按正式 Integration 及用户授权集中真实原生/缩放、多设备、多视图、完整动态、冷/热/长尾、cap/cap+1 与完整生产链验收。

## 10.2 执行原则

- 继续既有 master 与权威文档；不创建长期平行路线或多个永久 owner。
- 一次验证一个具有明确决策价值的因果假设，并以完整迁移单元为施工批次；保留真实阴性证据。完整迁移可涉及多个相关 owner/文件及消费者，不能把“一次一个假设”误解为一行 patch 后就跑全场景。
- 理想可省工作上界不足时，不开发复杂实现；连续两个实际假设被否决，回源代码重新设计，停止参数穷举。
- 保留用户原有正式 C/P/X 与物理阈值，不把测试数目或工期当验收替代。
- 不为满足“开源”形式使用简化 demo，优先真正有效的开放实现或正式算法忠实实现。来源记录够用可复现。
- 常规内部必要步骤连续推进，无须每小步等待批准；公共 ABI、验收改签、正式下一阶段和未授权范围按原授权边界执行。实际 L0/L1/L2/L3 触发以 §15 规则为准，禁止用重复局部测试延迟完整生产链实装。

---

# 11. 性能模型与验证验收

## 11.1 继承现有工具，不重造制度

| 工具 | 用途 |
|---|---|
| tools/core-reset.mjs status/check | 当前计划及 evidence 结构/身份，不是物理验收 |
| tools/diagnostics/lib/evidence-set.mjs | 固定 sourceIdentity、真实原件 SHA、预期 sample IDs |
| tools/test-build.mjs | 当前测试构建源/输出双核验 |
| tools/test-node.mjs --strict | 具名 CPU 合同，无已知失败豁免 |
| tools/gpu-oracle/registry.mjs | 具名真实 GPU、独占锁、规定范围 |
| tools/diagnostics/capture-flagship-live-c.mjs | 真实自然 current-C census 和实际原因 |
| tools/diagnostics/bench.mjs | 普通性能与同场景实际 workload |
| tools/diagnostics/roofline-ledger.mjs | 同 A/A、串行 ABBA、真实零税、工作和资源归因 |

保留 E/C/P/X、L0/L1/L2/L3 和 T0/T1/T2/T3。v1.3 §16.1.4 规定真实 GPU 锁和 evidence identity，§16.7 修订旧路线绑定/固定字节诊断与 t-proof 缺口，§16.10 规定 A0/A1/B 性能基线。首先沿用合法现有工具，必要的语义/诊断迁移随生产 ABI 同一 CMU 完成。T0 独立解析、T1 独立原生 Cycles/source、T2 引擎路径归因、T3 物理不变量，不互相冒充。现有白炉 ±3% 均值、8% 尾部等阈值不改变。**v1.2 仅改变完整迁移单元的施工与测试触发时序；§15 先核对候选是否具备资格。L0/L1 验证实际关键风险；L2 在完整候选切换后集中执行；L3 正式总装。** 沿用已有合法测试构建与证据，不因同一输入、源和环境反复编译/运行。

## 11.2 最小实验预注册模板

~~~yaml
id: W1-medium-volume-identity
snapshot: {head: "...", dirtyHash: "...", deviceFingerprint: "..."}
hypothesis: "相同闭体跨子网格的 entry/exit 身份不匹配"
sourceEvidence: ["current path/symbol", "natural original receipt"]
input: {scene: "...", fixture: "...", fixedCamera: "...", assetHash: "..."}
oneChangedVariable: "volume boundary identity"
independentTruth: "exact ordered boundaries and Fresnel/segment T"
actualConsumer: "secondary path -> surface or glass resolve -> linear HDR"
metrics: [requested, completed, pendingReason, sourceId, segmentDistance, T, S, rawHDR]
expectedSavedWorkUpperBound: "..."
success: "..."
failure: "..."
stop: "..."
rollback: "..."
~~~

上例是可证伪假设，不代表已证实自然根因。只在该假设真实影响迁移方案且已有证据不足时选择一个最低必要风险试验，普通短循环约 5–15 分钟；约 30 分钟无新增证据的重复诊断，停止该循环、检查实际 source/entry/asset/进程/设备并切换到可判别假设或继续其它合法实装。**不能把这理解成实现超过30分钟就停止搭建架构或强制跑一次自然测试。** 合法集中验收按实际授权和 GPU 独占锁执行，不为短时长牺牲真实性。

## 11.3 验收矩阵

| 层级/领域 | 输入 | 实际路径 | PASS/BLOCKED 判据 |
|---|---|---|---|
| L0 identity/lease | slot reuse、取消、device loss | publication→实际读取→释放 | 同代、无提前释放 |
| L0 math | TIR、Fresnel、RGB extinction、PDF | 独立解析与真实 CPU 数值 | 原误差门，不以字符串代替 |
| L1 geometry | Alpha/WPO、缺页、off-frustum | WorldQuery→Surface/Secondary | true nearest/visibility、实际反馈 |
| L1 material | mip 目标缺失、父 mip、旧代 | VT→Native→Direct/GI/Glass | known zero/approx/pending 分离、真实恢复 |
| L1 lighting | 灯数边界、强遮弱亮、透明 | LightDistribution→实际 visibility→积分 | source、正支持、PDF、真实能量 |
| L1 medium | §6.5 全部真实控制 | SecondaryTransport→实际 Glass/Reflection/Fog | 有序边界/距离/T/S、真实 pending |
| L1 GI | 开放白炉、闭腔、AO/遮挡、动态变化 | GI→Surface→线性 HDR | 原白炉门、无重复遮挡、方向/恢复 |
| L1 caustics/OIT/fog | no-demand、真需求、capacity | 实际效果 owner→唯一 HDR | 无假零、顺序、实际支持域、未决 |
| L2 natural C | 合法 Classroom/Barcelona/Lone Monk 代表镜头 | 默认真实生产链 | 完整 C、同源 B/C、最差 ROI、真实事件 |
| L2 performance | 同合法 C/source/device、native/scaled | 普通完整 GPU command | A/A+ABBA、双向净胜、无质量变化 |
| L3 dynamics | 慢移/停/逆/cut、光源/介质/纹理更新、多视图 | 光学结果→时域→真实显示 | 原门、首响应、历史资格、真实长尾 |
| L3 capacity/device | cap/cap+1、冷/热、cancel、device loss | 实际资源/命令/consumer | 全峰值/退休闭合、无丢工作、实际 capability |

正负控制必须使用真实生产路径与当前消费者。fixture、自然场景与性能各有作用，不能互相冒充。L0/L1 项是按实际受影响域选择的测试和正式必须义务，并非每个补丁都执行全部条目；L2/L3 项严格集中到 §15 定义的完整真实候选/正式前置时点。

## 11.4 Receipt 建议字段

~~~json
{
  "status": "PASS | FAIL | BLOCKED | UNCOVERED",
  "snapshot": {"head": "...", "dirtyHash": "..."},
  "scene": {"assetHash": "...", "fixture": "...", "camera": "..."},
  "device": {"features": "...", "limits": "..."},
  "scope": {"size": [1920,1080], "scale": 1, "supportDomain": "..."},
  "actual": {"producer": "...", "consumer": "...", "command": "...", "epoch": "...", "fence": "..."},
  "work": {"requested": 0, "complete": 0, "pending": 0, "unsupported": 0, "invalid": 0, "reasons": []},
  "truth": {"reference": "...", "units": "...", "identity": "...", "physicalParts": "..."},
  "memory": {"reserved": 0, "resident": 0, "retired": 0, "staging": 0, "peak": 0},
  "timing": {"capture": "off", "cpuBuildMs": null, "gpuP50Ms": null, "gpuP95Ms": null},
  "blockers": [], "artifacts": []
}
~~~

沿用现有正式 schema、必要时经许可补充最少字段。示意占位值不能用来伪造收据。

凡原件缺失、source/scene/设备不符、未合法采集、真实请求漏计、产品未完成、capacity/host safety abort、原物理门或同质量条件失败，不得 PASS。

## 11.5 真实同品质性能门

- 首先证实完整且实际已切换的 coherent 产品 C；按 §16.10 RenderRef A0/A1/B，必要正确性 ADD 与合法 A1/B 净胜分离。没有合法历史 A1 时先建立真实最小正确参考并冻结，绝不拿错误 A0 作 P 比较。不能使用新旧混合链的整帧 P，不能用其它模块净胜掩盖真实新增成本或物理失败。
- 预注册同源、镜头、动作、资产、分辨率、设备、实际输出/质量，普通 capture OFF。
- 独立 A/A 校准噪声，普通整帧串行 ABBA；原 ABBA 工具要求双向同向，节省置信下界超真实 A/A 噪声。
- scope/diagnostic 单独采集，包含真实读取、buffer clear、分配、编译与全生命周期账本。不能直接叠加不同场景或重叠 Pass scope。
- 无判别力 UNCOVERED，负向的可选 X 停止。不能反复扩大样本直到绿色或隐藏无效采样。
- 同时检查首完整帧、普通 steady、motion、cut、reverse 和 P95/P99/Max、资源峰值及关闭态零增税；无真实 timestamp 不得用 CPU 时间冒充 GPU。
- 针对 Blender 按 §14.5–14.7 取得 **同一方案的实际性能与画质 Pareto** 证据。A/B/C 来源转换与真实求解误差分列；不把 FLIP/JOD 翻译成百分比，不把历史单项加速叠成整机倍数，不拿稳定热帧与离线冷启动混比。

---

# 12. 第一批开工指令

**待用户正式同意设计后顺序执行，不改变原阶段验收。**

| 编号 | 工程工作 | 依赖 | 成功输出 |
|---|---|---|---|
| EE-BOOT | 一次授权治理冲突统一及实际环境/锁核对 | 实际用户授权、当前规则 | §16.1 源、owner、施工时序记录，非新验收门 |
| EE-W0-01 | 恢复自然 current C 对应失败、源与必要收益上界 | 原件、场景、设备 | 真实 failure census / source hash、§16.2 Cost Card |
| EE-W1-01 | 分类自然首次介质失败 | W0 | 真实路径错误数量及最小事件 |
| EE-W1-02 | §16.3–16.6 CMU-1 体积/边界/路径与所有受影响接口、生命周期 | W1-01 | 真实源与实际完整迁移 ledger、最低必要独立风险 oracle，真实自然恢复集中 W3 |
| EE-W2-01 | GI provisional vs true C 资格，所有相关 consumers 对齐 | W0、W1 共享接口 | 源级闭合、实际方向信息及状态传播；完整 Consumer C 在 W3 |
| EE-W2-02 | 焦散/透明/玻璃实际贡献归属 | W0、必要 W1 | 源协议无假零、实际接线、必要风险 oracle；完整画质在 W3 |
| EE-W3-01 | Transport CMU 原子切换，t-proof/实际 reader 和集中 C/P/X | W1–W2，CUTOVER_READY，§16.7 | 真实 smoke、原 T-C1..4 和自然场景，§16.10 合法 A1/B P/X |
| EE-W4-01 | 当前整帧实际工作模型 | 完整 C | 合法 A/A+ABBA、成本排序 |
| EE-W4-02 | 完整帧计划/资源/调度候选迁移 | W4-01，完整切换 | 合格 coherent A/B 的真实净胜、真实峰值 |
| EE-W5-01 | 实际光学时域 | 完整 Transport | 自然 motion、首响应、真实历史 |
| EE-W6/W7 | 高上限候选/总装 | 正式前置合同 | 完整目标、能力和回归证据 |

开工先执行 §16.1 实际授权、HEAD、dirtyHash、近目录 AGENTS、owner、冻结原件和现役施工时序冲突核对；依据合法授权一次完成必要治理统一。一次必要自然失败观测或原件核验后形成前置 Cost Card，依 §16.3–16.11 组织实际 CMU 清单，并集中实装全部 producer→consumer→release。按 §15，仅在技术判别必要处做具名 L0/L1；源级完成并切换后才集中自然画质与真实性能验收。已有 owner 的修改绝不能覆盖或混入提交。

并行方式：独立数学参考、证据恢复、稳定接口下无交叠的实现、性能测量设计可并行；同一光运输 owner 的生产修改、公共 ABI、实际 GPU 测试及集成必须按原约束协调串行。当前产品的常规授权范围集中连续完成，不每个小步骤停止等待或自然整机回测；正式产品未闭合不得启动下一阶段生产迁移，允许完成全局接口设计。

不先做：整仓推倒重写；重建已经存在的 FrameGraph；大量引入新缓存与 ReSTIR；为清除未决改大预算、降低几何材质；用简 demo 代替成熟算法；创建持续多分支和新的平行路线图；在缺少真实 C 时签整帧性能。

---

# 13. 源码与证据索引

链接锁定审查提交 acdcce4f；行号在未来源变动后可能移动，按 symbol/生产调用/消费者复核。

| 域 | 证据入口 | 结论 |
|---|---|---|
| 计划 | [plan.json](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/core-reset/plan.json)，[MASTER](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/MASTER.md) | 当前阶段及实际登记边界 |
| Transport | [transport-replan-v2.md](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/core-reset/transport-replan-v2.md) | 原实际自然退出条件 |
| 几何 | [WorldSceneQuery.ts:93–135](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/WorldSceneQuery.ts#L93-L135)，GeometryQueryCut.ts、GeometryQueryCoverage.ts | 保留精确 query、真实身份基础 |
| 材质/VT | [GpuNativeMaterialScene.ts:777](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/gpu/GpuNativeMaterialScene.ts#L777)，[virtual_texture.ts:176–234](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/shaders/virtual_texture.ts#L176-L234) | 同源 publication、粗 mip 与缺页资格 |
| Direct | [OpaqueDeferredLightingPass.ts:3371](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/lighting/OpaqueDeferredLightingPass.ts#L3371)，[megalights_v2.ts:107–122](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/shaders/lighting/megalights_v2.ts#L107-L122) | 当前真实 Direct/MegaLights 路由 |
| GI | [opaque_deferred_lighting.ts:4391–4454](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/shaders/opaque_deferred_lighting.ts#L4391-L4454)，GiSurfaceCache.ts | GI 估计补洞与实际资格风险 |
| Medium | [gi_secondary_medium.ts:4–76](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/shaders/gi/gi_secondary_medium.ts#L4-L76)，[gi_forward_secondary.ts:344–347](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/shaders/gi/gi_forward_secondary.ts#L344-L347) | 严格 stack/pending；自然根因待证 |
| 光学消费 | [FrameProgramLowering.ts](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/program/FrameProgramLowering.ts)：1819–1825、2170–2183、2534–2545、3031–3066、3617–3629 | 真实 GI/Reflection/Glass/caustic 接线与资格 |
| 透明 | [native_transparency.ts:211–249](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/shaders/native/native_transparency.ts#L211-L249) | 有序层与尾近似 |
| 执行 | [RendererCore.ts:4989–5150](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/pipeline/RendererCore.ts#L4989-L5150)，7670；[FrameGraph.ts](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/framegraph/FrameGraph.ts) | 组合根/实际提交、拓扑/绑定需归因 |
| 资源 | [GpuVramGovernor.ts:83–110](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/gpu/GpuVramGovernor.ts#L83-L110)，[SecondaryTransport.ts:331–390](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/gi/SecondaryTransport.ts#L331-L390) | 现有增长窗口与准入；补完整设备承诺 |
| 生命周期 | [FrameCoordinator.ts:244–336](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/FrameCoordinator.ts#L244-L336)，GPUCommandContext.ts:573–662，GiGpuOwner.ts | 保留提交事务及真实 fence |
| 时域 | [NativeTaaRuntime.ts:4855–4906](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/temporal/NativeTaaRuntime.ts#L4855-L4906)，TemporalHistoryRegistry.ts | 已有回滚/历史基础 |
| OPRC | [loadOprcScene.ts:85–129](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/loaders/loadOprcScene.ts#L85-L129)，[OprcMaterialCodec.ts:3077–3104](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/assets/oprc/OprcMaterialCodec.ts#L3077-L3104) | 真实旧适配，非冷随机访问证明 |
| 首光学 | [StartupOpticalReceipt.ts](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/engine/src/render/program/StartupOpticalReceipt.ts) | 同命令实际消费基础，不等于全部后续动态帧 |
| 自然测量 | [capture-flagship-live-c.mjs:407](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/tools/diagnostics/capture-flagship-live-c.mjs#L407) | 使用原生产 census 做单根因 |
| 官方证据身份 | [evidence-set.mjs:145–184](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/tools/diagnostics/lib/evidence-set.mjs#L145-L184) | H/D/SHA 身份，真实原件核验 |

## 实际审查具名 CPU 测试复验命令

~~~bash
node --input-type=module -e 'import {verifyTestBuild} from "./tools/test-build.mjs"; console.log(JSON.stringify(await verifyTestBuild()))'

node tools/test-node.mjs --strict \
  engine/tests/unit/framegraph-executor.test.mjs \
  engine/tests/unit/geometry-page-scheduler.test.mjs \
  engine/tests/unit/startup-optical-receipt.test.mjs \
  engine/tests/contract/native-material-publication.test.mjs \
  engine/tests/contract/secondary-medium-packed-bounds.test.mjs \
  engine/tests/contract/frame-completion-evidence.test.mjs \
  engine/tests/unit/frame-scratch-retirement.test.mjs \
  engine/tests/contract/temporal-input-contract.test.mjs
~~~

实际结果 8 个文件，76 PASS、0 FAIL、0 SKIP、0 豁免。已核验测试构建身份。明确：成功不代表 GPU、自然场景和最终性能已验收。

# 14. EEngine 性能与 Blender Cycles 观感极限的定量推演

> **本章新增于 v1.1。结论是条件化数学推演和攻坚目标，不是当前实际性能、理论下界、跨设备预测或画质承诺。** 保持 G/T/E/I 正式合同。任何区间均须在实际完整产品闭环、真实硬件和同品质对照中验证。

## 14.1 技术决策：不是以离线光追的计算量为目标

重新审视 EEngine 自身的最高目标，不应将每像素完成与 Blender Cycles 完全相同数量的路径作为实时引擎的成功标准。应当以尽可能接近真实、收敛的物理渲染图像和动态响应为目标，找到需要重新计算的真实信息及可合法复用的信息。

- Cycles 使用基于实际路径采样的光运输算法；自身也可使用自适应采样、重要性采样、降噪等减少工作。[Blender Cycles 官方采样文档](https://docs.blender.org/manual/en/5.3/render/cycles/render_settings/sampling.html)。
- EEngine 可以通过当前真实 primary visibility、共享世界入射、经证实的方向支持、路径采样、稀有光学路径准确补查、合法的时空重建，计算远少于离线参考的新增工作；但不能把不合法的近似、隐藏细节或者旧历史冒充真实物理结果。
- 当新的算法比当前 raster/GI/SSR 组合的完整同品质成本更优时，允许替换现有组织方式，甚至采用不同的 hybrid path transport 表示。
- GTX 1650 Ti 的 12.4 ms 是具体设备的历史挑战，不限制 RTX 等更强硬件可达到的高上限。现代设备的高分辨率、更复杂光运输及更高刷新率需要独立实证。

最终研究问题不是“同样的 Cycles 射线能不能更快”，而是“**在保留场景物理事实、动态响应和目标观感的前提下，每帧到底必须计算多少新增信息？**”

## 14.2 历史性能证据：选择正确的基准，不拼接不同工况

全部数据均来自本次审查固定 HEAD 中登记的历史账本 [H]，不是 v1.1 编写时新测。真实 GPU 原始 receipt 应回到现场设备和原工作区核验。不同 source、场景、物理支持、分辨率及计时域不直接作同品质 A/B。

### A. 复杂动态中庭基准：GTX 1650 Ti

| 真实历史工况 | 普通 GPU command 耗时 | GPU 耗时倒数（仅等效 FPS） |
|---|---:|---:|
| 原生 1920×1080 | 153.88 ms | 6.50 |
| 内部 1280×720，输出 1920×1080（0.67） | 84.10 ms | 11.89 |

等效 FPS 为 1000 除 GPU command 毫秒；**不是测出的应用实际 FPS**，CPU、IO、编译、排队、显示和恢复时间另计。来源：[MASTER §GEOMETRY_VISIBILITY](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/MASTER.md#L50-L52)。

挑战相对距离：

$$
S_{native}=153.88/12.4=12.410\times,\quad S_{0.67}=84.10/12.4=6.782\times
$$

因此，若追求这两个历史工况对照的 12.4 ms，需要分别减少约 **91.94% / 85.26% 的整帧 GPU 时间**。这些是算术差距，并非已证明可省的重复工作占比。

### B. 历史前期版本：同 GTX 1650 Ti 的较轻、已有支持域

| 场景（V2-W4A，c58f9064） | native 1080p | 内部 0.67，输出 1080p |
|---|---:|---:|
| Warehouse | 25.790 ms / 38.8 等效 FPS | 16.089 ms / 62.2 |
| Bistro | 14.367 ms / 69.6 | 9.377 ms / 106.6 |
| Sponza | 10.896 ms / 91.8 | 6.656 ms / 150.2 |

这些记录的实际历史功能设置、物理支持、场景复杂度和当前复杂自然目标不同；不能用它们直接签发现代完整质量。它们说明旧工程并非所有场景都天然需要 100ms 以上，基本渲染链已有一定有效性能基础。[历史主链 V2-W4A](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/performance/main-chain.md)。

### C. 历史较强显卡的技术靶场：RTX 2060 SUPER

Card I/TSR-b 登记的 pg-lighting-parity 三机位平均：

| 档位 | GPU command | 等效 FPS |
|---|---:|---:|
| 原生 1080p | 16.839 ms | 59.4 |
| 内部 0.67 | 10.608 ms | 94.3 |

即便同一个静态技术靶场，历史缩放动态短轨迹仍有质量门失败（G-SR1，后文说明）。上述耗时不能证明 GTX 1650 Ti、用户的现代 RTX 卡或真实自然关卡达到同一效果。具体 GPU 的软件 ray traversal、着色、带宽、CPU/WebGPU 编译和场景复杂度共同决定结果，禁止仅按理论 TFLOPS 或显卡型号线性外推。

### D. 历史局部结构优化是正向信用，不是整机倍数

R0.20 反射空分块返工历史登记：GTX 1650 Ti 中庭 0.67，Scope 396 从 11.975 降到 1.067 ms（11.22 倍），普通整帧从 74.281 降到 64.487 ms（约 13.19% 时间下降，整帧加速 1.152 倍）；原生 Scope 396 的 28.819→9.087ms 等结果属于其各自历史测试域。来源：[历史 R0.20 账本](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/performance/README.md)。

启发有二：确实存在数量级消除单个冗余工作的机会；**局部 kernel 的 11 倍不能写成整机 11 倍**，完整效应由真实剩余工作决定。

## 14.3 Amdahl 条件模型：用真实差距估计攻坚要求

以 14.2 A 历史复杂动态中庭为对照。将历史整帧分为假想的剩余必要成本 B，以及可通过新组织机制加速的其它成本。注意真实工作中必要成本 B 并没有经过本轮完整测量，以下仅是两组明确假设，用于推算技术需要达到的数量级：

$$
T_{new}=B+\frac{T_{old}-B}{k}+\Delta_{necessary}
$$

其中 k 是高成本域全部真实工作的有效加速（包含额外发布、分类、数据搬运和调度的净效果）；Delta_necessary 是补齐真实物理正确性、资源资格和更高画质新增的必要成本，不能未经测量设为已解决。

### 情景计算：B_native=12ms，B_0.67=7ms，Delta=0

B 是普通几何、必要基础着色/合成及输出等仍需工作成本的**假想残余**，不等于现有源码测得的不可优化下限。Delta=0 只提供乐观对照，并不预测修复成本为零。

| 昂贵部分有效加速 k | 原生 1080p | 720p 内部、1080p 输出 | 含义 |
|---:|---:|---:|---|
| 2× | 82.94 ms / 12.06 等效 FPS | 45.55 ms / 21.95 | 局部净收益，距离目标仍远 |
| 4× | 47.47 ms / 21.07 | 26.28 ms / 38.06 | 有意义的全链成本改进 |
| 8× | 29.74 ms / 33.63 | 16.64 ms / 60.11 | 缩放档有望挑战 60 FPS |
| 16× | 20.87 ms / 47.92 | 11.82 ms / 84.61 | 缩放极限档候选；原生仍非 12.4ms |

这是**条件数学结果**而非算法能力概率，没有给 k 主观指定为“必能达到”。由于历史基线并非当前合法完整 C，W3 后必须用当次可比较 current C 的真实 T_old、B 和实际工作计数替换假设。

### 目标倒推

当 T_target > B + Delta 时：

$$
k_{required}=\frac{T_{old}-B}{T_{target}-B-\Delta_{necessary}}
$$

当目标不大于 B + Delta 时，单独加速其余工作不可达到目标，需要减少必要成本、替换表示/算法、改变工作组织等结构性突破。

| 假设 | 目标 GPU time | 所需剩余高成本域净加速 |
|---|---:|---:|
| native B=12ms，Delta=0 | 30ms | 7.88× |
| native B=12ms，Delta=0 | 20ms | 17.74× |
| native B=12ms，Delta=0 | 16.67ms | 30.38× |
| native B=12ms，Delta=0 | 12.4ms | 354.70×（当前假设下不应指望只加速其余工作） |
| native B=8ms，Delta=0（另一极限设计假设） | 12.4ms | 33.15× |
| 0.67 B=7ms，Delta=0 | 18ms | 7.01× |
| 0.67 B=7ms，Delta=0 | 16.67ms | 7.97× |
| 0.67 B=7ms，Delta=0 | 12.4ms | 14.28× |
| 0.67 B=7ms，Delta=2ms（新增正确性成本示例） | 12.4ms | 22.68× |

这揭示一个重要的设计决策：**不能把“缩放档 60 FPS 的可能性”和“原生 80 FPS 的可能性”混为一谈；原生极限既要大幅减少昂贵运输工作，也要把基本完整渲染链的每像素真实成本推低。**

如果历史 T_old 的 10% 是无法减少的必要成本，仅其 native 部分就为 15.388ms，超过 12.4ms。Amdahl 分析不是要求真的删除物理必要工作，而是要求改变达到同等物理答案的计算方式。

## 14.4 射线吞吐与带宽：为什么昂贵工作必须按真实需求执行

历史 RTX 2060 SUPER Merged-CWBVH-8 微基准：262k 射线、64 实例、73,728 三角、1935MHz；登记 shadowOpaque/coherent/incoherent 吞吐分别约 747.9/341.9/142.7 kRays/ms。[原始登记环境](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/performance/main-chain.md)。

在**完全沿用该历史微基准速率**的假想场景，用 142.7k 条不相干射线/ms 倒算：

| 计算需求 | 条数 | 仅遍历相关耗时估算 |
|---|---:|---:|
| 1080p，每像素 1 条不相干射线 | 2,073,600 | 14.53ms |
| 720p，每像素 1 条 | 921,600 | 6.46ms |
| 1080p，每像素 2 条 | 4,147,200 | 29.06ms |
| 720p，每像素 2 条 | 1,843,200 | 12.92ms |
| 遍历仅有 3ms 预算 | 约 428,100 条 | 对应 native 0.207 条/像素 |
| 遍历仅有 5ms 预算 | 约 713,500 条 | 对应 native 0.344 条/像素 |

这并非任意复杂自然场景的 ray throughput 保证，不可将另一张卡的微基准冒充 GTX 1650 Ti 的实际速率。真实 Alpha、复杂几何、BVH 工作集、材质 eval、介质段、重复 bounce、降噪、合成都可能改变成本。也不表示所有像素只能 0.2 次求解，因为合法光空间/位置/方向复用可使一次求解服务多个实际消费者。

与离线采样规模比较（仅计算固定 spp 下主路径数量，不是 Blender 实际时间）：

| Cycles 固定主采样数量 | 1080p 主路径上界（无 adaptive sampling 的简单计数） |
|---|---:|
| 1 spp | 2,073,600 |
| 128 spp | 265,420,800（约 2.65 亿） |
| 8×1024 spp | 16,986,931,200（约 169.87 亿） |

后续每条路径还可能包含反弹、阴影等额外查询。Cycles 可以使用 adaptive sampling、GPU 后端、采样优化和 denoising，不能用 EEngine 的 CWBVH 微基准速率直接推断 Cycles 的秒数或宣称多少倍速度优势。真正比较应要求相同输出质量、同一 GPU/参照工况和 Blender 实际测出的 render time。

**带宽示例。** 历史 GTX 1650 Ti 账本登记 192 GB/s 带宽规格，12.4ms 的理想带宽预算是 2.3808 GB/frame；若假设某个 workload 能有效利用 40–60%，该假想可用流量为 0.952–1.428 GB/frame，即 1080p 平均约 459–689 byte/pixel。这不是实测 DRAM 访问量、真实利用率或内存占用量，仅用于先期审查数据布局的数量级。计入中间数据、源纹理访问、BVH 节点、状态、写入、清零和多 Pass 重复搬运；缓存、压缩、实际访问模式会改变结果，allocation footprint 与 read/write traffic 不能混为一谈。

由此得到可执行方向：

1. 高密普通 primary / surface 充分利用 GPU-driven raster 与共享事实，不为每个像素加载复杂介质/path 状态。
2. 将额外准确射线集中到真实必须的新方向、难以估计的窄瓣和不确定 visibility。
3. 真实 GI/世界辐射的空间/方向共享必须证明支持域与动态恢复，不复用不相容场。
4. 通过实际活动任务和采样需求减少空 dispatch、重复材质求值、重复 geometry/query 与 cache 更新。
5. 不盲目引入宽泛的 ReSTIR 或全球压紧；对实际采样分配、偏差/方差和全链净胜比较成熟实现。

这就是“数量级工作减少”可能发生的物理/计算原因，不是仅仅换一个更快的 shader。

## 14.5 Blender Cycles 画质差距：源真实性与引擎求解必须拆开

独立参考路径按工程已有 A/B/C 含义：

- **A：** Blender 作者原场景，经独立 Cycles 渲染。
- **B：** 已转换为 EEngine 可消费的数据表示，仍用独立 Cycles 渲染。
- **C：** 同源 B 表示由 EEngine 实际生产渲染。

保持场景、材质语义、几何、灯光单位、镜头、分辨率、曝光、色彩空间与有效支持域一致。A↔B 衡量资产表示转换损失；B↔C 衡量 EEngine 渲染损失；A↔C 则是用户真正能见的总体差距。线性单位一致时可用 C-A=(C-B)+(B-A) 做分解归因；**FLIP 与 JOD 非线性，不可将两段误差相加或从 1 减去误差宣称品质百分比。**

### 历史观感记录 [H]

| 场景/历史记录 | A↔B FLIP/JOD | B↔C FLIP/JOD | A↔C FLIP/JOD |
|---|---|---|---|
| Classroom（1920×1080）| 0.323 / 6.25 | 0.317 / 6.18 | 0.382 / 5.57 |
| Barcelona（1280×720）| 0.156 / 7.01 | 0.251 / 5.70 | 0.275 / 5.41 |
| Lone Monk（1440×1080）| 0.172 / 7.55 | 0.453 / 3.49 | 未从本次登记取得对应合法值 |
| 六机位技术靶场，历史模块1轮（独立 OpenPBR Cycles） | 不适用 | 历史均值 0.1350 / 8.2953 | 不泛化为自然场景 |

来源：[R0.20 自然 A/B/C 记录](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/performance/README.md)、[历史主链模块1](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/performance/main-chain.md)。这些是不同时间和工况的历史数据，原主线最新 C 仍未全部闭合。不能将早期技靶结果代入自然关卡，也不能将这张表写成当前重构已达到的结果。

解释：

- FLIP 越小代表感知差异越低，[FLIP 原始论文](https://research.nvidia.com/sites/default/files/node/3260/FLIP_Paper.pdf) 以颜色、边缘等感知线索构建误差图，不是通常所说的“相似百分比”。
- FovVideoVDP/JOD 的无区别参考锚定在 10，越高越相似；不是线性百分制。[原始 FovVideoVDP 论文](https://www.cl.cam.ac.uk/~rkm38/pdfs/mantiuk2021_VideoVDP.pdf)。
- 如果 A↔B 仍有巨大材质或灯光输入语义偏差，即使 B↔C 很好，也不表示 A↔C 肉眼接近。正确的资产转换是必要前置，不允许通过改变作者源场景让真值配合 EEngine。
- 自然场景整体均值掩盖最坏 ROI 的可能性很高（镜面细节、裂缝遮挡、玻璃边界、窄瓣、复杂体积）。必须同时保留真实线性分项与独立不变量。
- 历史 G-SR1 动态短轨迹 1× 8.322 vs 0.67× 7.638 JOD，Delta videoJod=0.684，超过当时 <=0.15 的动态差值门而 FAIL。即使缩放耗时和静态观感优良，也不得默认动态等价。[历史 Card I/TSR-b](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/performance/main-chain.md)。

### 对未来视觉目标的条件化判断

| 视觉阶段 | 技术目标 / 研究信号 | 仍需额外证明 |
|---|---|---|
| Q0：合法物理闭环 | 真实光源、遮挡、材质、ordered transport、T/S/Le、能量与方向支持，淘汰假完成 | 旧白炉/源对照/自然 C 全部原合同，不只提高观感分 |
| Q1：高品质实时 | 代表性自然场景普通感知 FLIP 向 0.10、JOD 向 9.0 推进 | A↔B、B↔C、A↔C、worst ROI、固定曝光及真实动态，排除局部严重损伤 |
| Q2：离线观感挑战 | 代表性场景挑战 FLIP ≤0.05、JOD ≥9.5 | 镜面、介质、微细几何、低照度、HDR、真实动态轨迹与独立观察 |
| Q3：更高上限 | 普通观察条件下代表性静态/动态画面与收敛 Cycles 难以区分；继续逼近可见误差极限 | 扩大到真实复杂场景及多能力设备，不由一帧/均分/简单场景签发 |

Q1/Q2 数值是建议用于研发定向、进展比较的高标准研究目标，不是新增强制正式产品门、不降低现有真实物理门，也不是保证可达。不能在未获得真实测量时把 0.10、0.05 写成预计实际成绩。对照历史自然场景 FLIP 0.317、0.251、0.453，达到 0.05 分别需要将相应**指标值**减少约 84.2%、80.1%、89.0%；这不是画质增加百分比，只说明要消除实际大块物理与视觉错误，并非调整滤波和曝光即可。

### 对照 Cycles 的公平性能定义

不能说“比 Blender 快 100 倍”，除非获得同一实际 GPU、同一合法源、镜头、分辨率、相同物理支持域和经认证目标感知品质的完整时间测量。应至少报告：

| EEngine | Cycles |
|---|---|
| 普通完整 GPU frame、CPU 提交及完整应用帧 | 完整渲染墙时及 GPU backend |
| 冷启动、首当前帧、首完整光学帧、稳态、运动长尾 | 加载/场景构建、首合理预览、目标噪声/质量完整渲染 |
| native 与重建输出分列 | 相同最终输出；报告实际内部尺度、adaptive/denoise |
| 当前产品 C、独立物理真值与误差图 | 独立多 seed/适当 spp 参考，记录自噪声、noise threshold/denoise/光路设置 |
| 最差 ROI、线性分项、动态 event | 静态合法参考及可比较真实事件参考 |

只在相同验收质量下计算实际加速比，避免拿 EEngine 已驻留热帧与 Cycles 冷启动总墙时作为唯一 speedup。也不以关闭 Cycles 自适应采样或强迫它用不适合的设备路径制造速度优势。

## 14.6 第一阶段、结构性突破、极限挑战：建议性能目标区间

以下是按 14.3 模型、历史实现的实际优化潜力与当前物理闭环风险确定的**研究里程碑范围**，不是阶段必过承诺，更不修改任何既有产品合同。实际 GPU command 之外的体验成本另记。

| 能力层级（基准 GTX 1650 Ti 中庭） | 原生 1080p | 720p 内部 / 1080p 输出 | 工程解释 |
|---|---:|---:|---|
| P1：实质性第一阶段成果 | 40–60 ms（16.7–25.0 等效 FPS） | 25–35 ms（28.6–40.0） | 完整 C 后消除主要无效工作、重复准备和局部路径开销 |
| P2：架构性突破 | 20–30 ms（33.3–50.0） | 12–18 ms（55.6–83.3） | 高成本域有效减少一个数量级附近，共享/调度/求解有实质改变 |
| P3：极限挑战 | 12–16 ms（62.5–83.3） | 8–12 ms（83.3–125） | 必须进一步压低基础必要成本，并显著改变昂贵任务的数量和单任务开销 |

**优先冲击 P2 + Q1/Q2 的同一实际结果，而非一个目标只拿性能、另一个目标只拿画质。** 代表性 GTX 1650 Ti 场景在完整当前物理合同及合理动态条件下挑战 1080p 输出约 60 FPS 接近 Cycles 观感，随后向原生 1080p 80 FPS 和更高物理品质攻坚。复杂场景全面 P3+Q3 不应在无证条件下承诺；一旦证明新的表示/求解范式可超越这些预算，继续推进，不设上限。

在更强设备上，以真实组合能力、整个产品实测、不同分辨率和更复杂 workload 挑战进一步极限。不要以 GTX 1650 Ti 的 12.4ms 目标给所有硬件设天花板；例如 120Hz/144Hz 对应普通帧 8.33/6.94ms 时间预算，但是否可实现应独立测量，不能直接从显卡规格推算。

## 14.7 将条件目标分解为可证伪的工作实验

| 实验 | 目标信息 | 依赖 / 实际测量 | 结果决定 |
|---|---|---|---|
| R-P0：合法当前 C 基线 | 实际必要底座 B、完整 cost distribution、修正实际 T_old | W3；同源固定 native/720p，ordinary GPU，实际 CPU/IO/资源和各真实需求 | 原历史模型换成合法当前模型，不够清楚则不宣布预测成立 |
| R-P1：真实重复工作普查 | 有价值的可省工作上界 | W4；same source/hit/material/incident/medium 及实际 consumer，唯一 query 与重复 query、active vs admitted lane | 先定位真正占比，若理想收益不足以支持目标，直接改变机制 |
| R-P2：射线成本与合法复用 | 真实 ray throughput、真必要射线密度及方向支持 | W3/W4；同质量同域，不相干/相干/alpha/medium，count/bytes/trace/visibility | 有证据地选择 exact、cache、reservoir 或精确补查；不降低合法支持域 |
| R-P3：资源和基础成本 | 实测 B 或可省普通路径工作、带宽压力、weighted tail/readback 税 | W4；正常与独立诊断、全设备工作集、dynamic binding、必要 material eval | 若 B 接近 12.4ms，优先重新设计基础链而非只优化反射 |
| R-Q0：A/B/C 与源转换 | 资产转换和实际渲染误差分别多少 | W0/W3；官方真实源、独立多 seed、完整相同输出 | 有 A↔B 缺陷先清源语义，不把 B↔C 局部绿宣称 A↔C |
| R-Q1：高难光学 ROI | Q1/Q2 视觉挑战与实际物理资格 | W1–W5；Glass、TIR、镜面细节、off-frustum、低照度、高动态、白炉 | 证明 B↔C 实际变好而非色调映射/模糊 |
| R-Q2：真实时域码率 | 0.67 与 native 在动态光学场景同质量可比 | W5；运动、停、逆、cut、灯变化、透明、介质，static/dynamic quality 和帧时 | 若缩放产生实际可见损失，不冒充同质量净胜，先补信号支持 |
| R-PQ：联合 Pareto 验证 | 同一方案同时满足画质/物理、性能和资源 | W6/W7，完整已切换候选；当前 C+P、真实设备、相同源和自然场景 | 只提升经过验证的 Pareto 前沿，不接受以低画质换 FPS 或相反 |

第14章正式 R-P/R-Q P/Q 比较须待完整生产链和真实证据成立，不对混合链执行整帧/完整画质项目。§16.2 新增 W0 前置诊断/源码可行性 Cost Card，利用已有证据及一次必要固定真实观测提前判断工作上界；不是提前验收。正式触发依 §15 和原合同。早期关键物理/容量风险用最小独立 L1 判别；不得签整机 P。

### 预注册性能攻坚记录（示意）

~~~yaml
targetStudy:
  snapshot: {head: "...", dirtyHash: "...", sourceHash: "...", deviceCapability: "..."}
  baseline:
    native_gpu_ms: null
    scaled_gpu_ms: null
    cpu_wall_ms: null
    A_B_C_reference_ids: []
    qualified_transport: false
    actual_work: {rays: null, materialEval: null, mediumSegments: null}
  predicted:
    assumed_base_ms: null
    target_gpu_ms: null
    required_net_speedup_of_remainder: null
    necessary_correctness_added_ms: null
  measured:
    ordinary_gpu_p50_ms: null
    ordinary_gpu_p95_ms: null
    actual_peak_bytes: null
    actual_pending_reasons: []
    A_B_C_FLIP_JOD: null
    raw_linear_parts: null
    temporal_and_worst_roi: null
  decision: "not measured"
~~~

字段 null 表示没有证据，不能提前填“通过”。用现有 evidence-set/receipt、正式原 C/P、L0–L3 和 A/A+ABBA 工具核验，不另造门槛。预估某候选即使理想也无法实质缩小整体差距，则降低其科研投入优先级；避免数小时只得到微小局部指标改善。

## 14.8 最终执行决策与停止原则

- **第一优先级**：建立合法 current C 及真实 A/B/C，恢复自然场景质量，获得可比较基线。不能为了尽快冲 FPS 让未真实完成的光路减少合法工作。
- **第二优先级**：基于当前实际完整性能归因，选择真正能大幅减少昂贵工作的技术，而不是在所有 shader 上平均花时间。
- **第三优先级**：通过实际 B、k、Delta、容量峰值和普通全帧实测检验数学推算，更新预测；若新证据揭示当前求解范式存在数学/硬件限制，提出根本重设计，而不是降低真实品质门。
- **长期**：维持几何事实、物理贡献和真实视觉目标；允许大胆改变光运输算法、表示、采样与执行布局。EEngine 自身最优真实结果是唯一上限。

# 15. 完整迁移单元、原子切换与高效测试分层协议（v1.2）

> **执行最高原则：先把新架构设计清楚并搭建完整可闭合的生产链，集中实现并完整替换受影响的旧链，再进行有资格的完整物理、画质和性能验证。** 重构施工期间只保留必要的、有明确决策价值的结构检查及关键风险验证，不以新旧架构混合运行的整机结果推动无限修补。

本章的 v1.2 统一施工与测试时序规则继续有效，约束 §5–§14 的工作包及实验触发；v1.3 §16 补充开工治理的具体差分、实际源码/ABI 迁移规格与 proof、资源活性和合法 A1/B 性能对照。§10 原 W0–W7 仍是研究/工程任务分解，现有仓库 BASELINE→GEOMETRY_VISIBILITY→TRANSPORT→EXECUTION_TEMPORAL→INTEGRATION 正式产品、C/P/X、原物理阈值、生产 ABI 与授权边界保持；不因提高施工效率跳过必须验证的合同。若已批准的仓库内部 Slice 执行细则与此建议发生重复或冲突，应依据本设计另行协调并一次性更新现役施工流程，把重复的整场景验收集中到完整产品边界；在正式获得相应治理授权前不能把未执行义务自行改签为 PASS。本文件是设计交付，不自动改写仓库治理。

## 15.1 为什么原先方式容易低效

工程已有证据提示这种系统性风险，而不是断言所有历史低效率都由同一原因造成：

- 复杂生产链内部多个独立 readiness 和资源 owner。
- 不同 dirtyHash 的局部 receipt 不能组成完整当前 C。
- 一个产品内部同时维护新旧物理语义，实际消费者可能尚未迁移。
- 向旧接口补临时 adapter、重复数据转换、禁用现役物理功能，可能增加真实成本且最终全部删除。
- 原本未完成迁移的预期现象被解释成了一个需要立即用补丁解决的画面 bug，继而触发重复的完整测试。

错误循环：

~~~mermaid
flowchart TD
  A[只重构一个局部] --> B[新旧链混合接线]
  B --> C[全自然场景/完整画质和性能验收]
  C --> D[边界与未完成 consumer 失败]
  D --> E[兼容 adapter/暂时补洞]
  E --> F[再次运行全量测试]
  F --> D
  E --> G[永久维护成本与重复数据路径]
~~~

这种测试既不能证明最终新架构不可行，也没有合法的性能含义。编译成功、fixture 成功、局部画面好看与真实完整产品 PASS 均为不同状态。

**有效替代方式：完整迁移单元的源闭合和真实切换，之后集中完成验证。**

~~~mermaid
flowchart TD
  A[冻结真实 A 基线/全局新产品设计] --> B[受影响链和消费者清单]
  B --> C[连续实现完整迁移单元]
  C --> D[批次 L0 + 必要风控 L1]
  D --> E[源级切换就绪检查]
  E --> F[一次性切换本地候选 B]
  F --> G[一轮真实运行资格 smoke]
  G --> H[产品级集中 C / 自然场景]
  H --> I[合法性能基线与归因]
  I --> J[少数有净收益的候选优化]
  J --> K[正式产品 P/X 和最终验收]
~~~

## 15.2 切换范围：一个完整迁移单元（Complete Migration Unit, CMU）

CMU 是**一次语义或执行合同变化的最小完整因果闭包**，不是一个文件、一个 Pass、一个函数，也不强制等于整个 EEngine 仓库。

定义迁移范围：

1. 从实际变更的物理事实、identity/ABI、resource ownership 或调度行为出发。
2. 读取真实 producer、直接 consumer、数据解析器、绑定、样点/反馈、状态机、资源释放与验证入口。
3. 向下游传播：只要 consumer 的正确性依赖被改变的语义/资源布局/生命周期，就纳入同一迁移闭包。
4. 向上游传播：如果旧 producer 无法提供新合同的必要字段或真实语义，则把那个 producer 纳入，而不是凭临时值构造。
5. 若多个 owner 或 product 存在相互依赖而无法独立保证合法语义，将其视为同一个联合迁移单元，扩大闭包直到到达稳定、完整、经过验证的边界。
6. 已有可复用的不变组件仍然保留，完全不需要为了形式“新”而重写天生正确的旧实现。

例如改变 medium identity 后，新的边界 product 必须从源、几何 hit、材质、栈、实际 SecondaryTransport 一直被 Reflection/Glass/Fog 消费并合法退出。当然，未改变逻辑合同且实际支持域匹配的 CWBVH、material compiler、FrameGraph 和命令退休系统仍可直接复用。**“不混合新旧链”不是不允许任何原有代码，而是禁止拼接相互不成立的新旧语义和重复 owner 来冒充完成。**

若改动只涉及内部热数据布局且产品输出、identity 与生命周期不变，则迁移单元可以较小。若同时改变化学/物理意义、跨产品 ABI 或共享 owner，则至少覆盖全部必要消费者。公共 ABI 或产品硬约束的变更仍遵守真实授权，不能以迁移单元为借口跳过。

### CMU 提交前设计清单

本清单与 §16.3/16.7 实际源/ABI ledger 统一，必须覆盖 GPU/TS/实际诊断 decoder 与 oracle 读者；不新增生产平行框架。

~~~yaml
cmu:
  id: T-medium-transport-boundary
  authority: "实际已批准的当前产品范围；不要填假授权"
  baseline:
    head: "..."
    dirtyHash: "..."
    protectedExternalChanges: []
    recoverableEvidence: []
  objective: "真实有序介质 transport identity 与结果"
  owner: "one integration owner"
  unchangedTrustedSeams: [geometryPublication, nativeMaterialCompiler, commandFence]
  affectedProducers: [actualPathsAndSymbols]
  affectedConsumers: [actualPathsAndSymbols]
  lifecycleOwners: [actualAllocate, publish, bind, abort, retire]
  newMeaningAndLayout: [preciseFieldsAndSupport]
  legacyOwnersToRemove: [precisePathsOrCodeRoutes]
  temporaryScaffold: [owner, purpose, deletionCriterion]
  unsupportedDuringBuild: [explicitReasons]
  risks: [oneKeyHypothesisEach]
  focusedChecks: [nameAndDecisionCriterion]
  acceptanceDeferredTo: "complete coherent candidate"
  rollback: "protected checkpoint / coherent owned patch"
~~~

旧链由已冻结的合法源码和原件保存。既有 Git 历史是参考 A，应避免持久 A/B runtime 选择器与额外旧 owner。若候选未通过，按实际所有权、保存的 patch 与用户授权安全回退；禁止整仓 reset、覆盖他人修改或将他人 dirty 纳入自己的提交。保持唯一活跃主线，不为每阶段滥造研究分支。

## 15.3 本地候选的施工状态机

这些状态是**施工状态，不是新增产品验收门，也不得改写正式机器计划**。

| 状态 | 含义 | 允许推进的工作 | 不允许做 |
|---|---|---|---|
| DESIGN_FROZEN | 明确新产品语义、完整闭包与稳定边界 | 接口、资源和迁移清单，冻结 A 事实 | 无依据开多个相互冲突方案 |
| IN_BUILD | 集中搭建真实新架构，部分受影响消费者尚未迁移 | 修改完整必要链、编译、具名 L0、关键风险 L1 | 以混合链进行产品画质/P/ABBA 验收 |
| CUTOVER_READY | 源码层新链已完整，所有必要消费者、owner、ABI、PSO 和失败状态一致 | 一次性完整本地候选切换 | 保留永久旧新重复生产链 |
| CANDIDATE_ACTIVE | 新候选作为唯一待验生产组织运行 | 快速真实生产接线、运行和资源 smoke；失败归因 | 冒称已发布、宣布完整 product PASS |
| QUALIFICATION | 完整候选实际消费，用原合同集中验收 | 独立物理、自然 C，实际测量必要资源 | 用历史或混合 source 结果补缺 |
| OPTIMIZATION | 已有合法产品 C 或合适的同品质对照 | 针对完整链瓶颈少量候选，P/X | 将降低品质视为收益、重复无决策测试 |
| ACCEPTED / REJECTED / BLOCKED | 原正式合同及当前真实证据裁决 | 保存原件、切换正式后续或合理回滚 | 失败静默绿、任意跳过原验收 |

### 重要区分

**CUTOVER_READY 只是源级条件成立，不是渲染已正确。CANDIDATE_ACTIVE 是本地待验候选，不是正式发布。** 在准确边界内大胆替换旧链，不需要为了预先绿色故意长期保留两套生产 owner；若新链验证失败则按真实根因修复、合法回退或标记阻断，不让未验证状态取代已验用户可用版本。

## 15.4 全局架构骨架先明确，再逐个完整产品迁移

“先把大体架构搭建好”具体意味着：

### Build 0：一个全局一致的设计骨架

- 统一产品身份、结果状态、实际支持域、物理贡献归属、FramePlan/资源承诺及历史信号契约。
- 实现当前已授权产品所需的最小共享基础类型、工具及现有机制扩展；后续产品在设计层明确接口/依赖，但未经授权不开始其生产迁移。
- 默认基本类型和接口可独立编译；不得用空函数、常量、未执行 shader 或 fake result 造出绿色完整画面。
- 暂时未迁移的真实功能明确 INTERNAL_UNFINISHED/UNSUPPORTED，仅为开发状态；不作为正式产品结果、不降低最终目标。

### Build 1：完成当前 Transport 的内部实现与真实连接

把 W1 和 W2 组织为同一个如实际 consumer 依赖所需的完整或若干完全闭合 CMU，按源调用事实拆分，同时完成：

- 世界与材质查询的真实来源、identity、epoch 和资格。
- Light/Incident/Medium/Transport 的合法产品语义。
- Direct、GI、Reflection、Glass、Fog、Transparency 所有受影响消费者。
- 唯一物理贡献与线性结果的接线。
- Failure/debt 与生命周期、实际 consumer 资格。

内部可以多个工作包连续实现，不应在“介质已改、反射/GI/最终消费者还使用旧语义”时反复跑完整 CLASSROOM A/B/C 和整帧 ABBA。关键介质物理边界可做真正独立的数学和 GPU 风险验证；自然证据 W0 用来确定真实根因，W3 才承担完整合法 Transport 的实际自然验收。

若当前正式计划要求某个 Slice 的特定独立 GPU/自然义务，仍须在其真正具备完整受影响链的时点执行。不能把一个没有完整语义的临时切片强行签成自然 PASS，更不能擅自删去独立物理义务。必要时在批准后重新编排执行时序，而不是降低验收。

### Build 2：实现完整 Execution / Temporal 产品

当原 TRANSPORT C/P/X 前置合法时，才能启动后续正式产品生产迁移。以全局骨架为依据实现：

- 实际 demand、不可变帧计划和单一命令 owner。
- 真正设备资源承诺与生命周期、同代 release。
- 静态拓扑/动态数据绑定及正确发散组织。
- Current optical signals 和 view-local history。
- 唯一最终线性 HDR、展示边界、动态重建。

W4/W5 的接口与独立测试设计可提前做，但不得在未授权、未完成前置的情况下偷偷进行下一阶段生产施工。设备/消费者可独立切换的正确实现无需等待无关组件；语义互相依赖的则联合切换。

### Build 3：总装

完成相应迁移单元并按原依赖通过各产品必要资格后，在 Integration 统一做全栈真实画质/物理、性能、动态、跨设备和容量验收。此时必须在已完整替换的生产组织上进行最终集中验证与优化，结果不得用旧版本拼接。

**这不是在全工程改完之前什么都不验证。** 既避免完全无反馈的大爆炸重写，也避免把内部每个文件的半完成状态当作一个独立产品并重复做整机测试。

## 15.5 CUTOVER_READY 的源级检查表

此检查应尽量机械化、可由 agent 通过当前源码和现有工具核查。只有必要边界完整才允许用候选做产品自然验收：

| 编号 | 硬条件 | 证据方式 |
|---|---|---|
| Ready-1 | affected producer/consumer 清单完整 | symbol/实际调用、资源/绑定读写链，标明不受影响的稳定边界 |
| Ready-2 | 只有一套真实语义/owner | 每个核心产品唯一生产、唯一事实来源；不存在新旧重复写入和永久 adapter |
| Ready-3 | ABI、layout、shader、PSO 对齐 | 必要 typecheck/构建、编译资格；host 与 WGSL 数据契约核查 |
| Ready-4 | 物理身份及状态传播 | generation、epoch、lease、actual support、pending、qualification 全链 |
| Ready-5 | 资源与实际工作 | 预算承诺、必要创建、真实 producer/consumer、回收/abort/fence、overflow 不丢 |
| Ready-6 | 无临时占位冒充生产 | 不允许 empty stub、猜厚度、默认零、相机 proxy、假 cache/visibility 修补新旧接线 |
| Ready-7 | 旧链处理完毕 | 失效旧调用/owner 清单逐项核查；合法等价 specialization/fallback 明确实际意义 |
| Ready-8 | 当前候选可恢复、可复现 | HEAD/dirtyHash/实际变化归属、构建身份、必要证据、回滚方案 |

所有条件满足才进入 CANDIDATE_ACTIVE，随后先做有真输出和真实 consumer 的一轮运行 smoke。Src-ready 不等于视觉正确；smoke 也只确认生产链真实运行和无早期阻断，不是物理准出。

若架构搭建期因计划尚未完整而不能跑全场景，不是必须停摆的 blocker。继续实现其它合法、明确和相互依赖的必要工作；仅因某重要设计假设确实无法判定时，选择独立风险试验。

## 15.6 分层验证何时执行

### 规则：一次最小验证，必须回答一个明确且影响施工的技术决策

| 层级 | 允许触发 | 实际动作 | 不允许冒充 |
|---|---|---|---|
| L0：构建/合同 | coherent 实现批次、ABI/layout/identity/ownership/数学等实际依赖变更 | typecheck、当前构建身份、少量具名严格 CPU、独立数值参考、源码检查 | 不代表真实 GPU 自然场景 |
| L1：关键真实 GPU 试验 | 某高风险假设不能靠 L0 判定，错误将导致较大返工，或完整 CMU cutover 后必要 smoke/定向回归 | 一个有判别力的具名 oracle，真实生产 kernel/接口及必要附近 consumers；选择正负控制 | 不能将未完混合链的整体图像作为新产品结论 |
| L2：完整产品 | CUTOVER_READY→CANDIDATE_ACTIVE 正常，真实合法支持域与生产者/消费者完整 | 一次集中 C，独立自然场景/固定真值，原产品义务；C 成立才做合法性能 P | 不对每个内部未完成 patch 全量执行 |
| L3：完整总装 | 各真实产品前置成立，用户正式授权 | 完整原生/缩放、跨能力、长轨迹、真实长尾、故障、完整整帧 | 不替代缺失的前置 L2/C |

早期 L1 的典型合理用途：

- 验证实际 WGSL/layout/指令所依赖的目标设备能力。
- 证明真实介质边界/几何 identity 的关键数学假设。
- 验证可能导致范围性返工的真实 owner/fence/容量行为。
- 对有判别力的技术候选做乐观收益上界或独立 kernel 实测，裁决是否值得实现。结果不可当作整机 P。

不合理用途：

- 所有消费者尚未切换，却运行完整自然画质和性能，试图在混合链上得到产品 PASS。
- 对源码、构建、输入和命令无实际变化反复测试。
- 由于不理解一条测试为什么失败，任意调整阈值、扩大样本或运行全仓。
- 每完成一个文件就跑完整测试、重建所有 WASM/资产、清空合法缓存、重复启动浏览器。
- 以字符串断言、测试数量或 fixture 绿代替真正实际产品。

### 合法参考与候选对照

生产 P 的 A 是冻结、同品质、合法、可取得的真实基线；B 是完整替换的新候选。A/B 应从相应 coherent source/独立可恢复构建或已批准隔离边界得到，而不是同一次 mixed config 中相互重复执行两种架构。必要的合法 A/B 诊断配置应限于测量，不能长期进入普通生产热路径。

若必要正确性修复提高了实际工作量，新正确 C 的必要新增成本单独记账；不存在旧合法同品质版本时，不允许直接把“比错误 A 慢”当作优化失败或“比错误 A 快”签净胜。W3 先取得真正合法参考。

## 15.7 高效本地 Agent 的运行纪律

### 每次发起测试前作三项判断

1. **为什么现在跑？** 对应当前施工状态、哪一真实变化、哪一个决策。
2. **最小有效范围是什么？** 选择已有测试/原件，对应变更的实际 source/support/consumer，不自动全仓。
3. **若失败，下一步是什么？** 最小根因定位、补接口、停止不值得候选、完成未迁移链或真实阻断；不允许“失败就再跑一次”作为默认动作。

测试前可记录简短 ID、源码 identity、输入、命令、expected output、预计 wall time、退出及回滚。使用现有 evidence-set 和计划工具，不为提高效率创建第二套治理文档。

### 时间控制原则（不是新验收门）

| 情况 | 推荐处理 |
|---|---|
| 结构性实现中 | 合并多项真实边界改动成 coherent 实现批次，集中 typecheck 与必要 L0；不为每个小 edit 启动新测试 |
| 高风险真实试验 | 通常选择约 5–15 分钟的可判别点测；不能在规模不足时强判绿色 |
| 一个测试长时间无输出/没有新增证据 | 查 source/asset/device/锁、实际进程工作及预期超时；停止无意义循环，不停止整个授权任务 |
| 约 30 分钟仍在同一个失败上循环 | 只停止该重复诊断/候选，明确根因、缺证或新的假设；转向合法独立实现/验证，有必要则重新设计 |
| 两个有判别力的候选假设均否决 | 回源码与数学寻找新机制，保留失败，不机械扫参数 |
| 合法且必须的集中验收 | 允许实际耗时，遵守 GPU 独占和长命令后台；不能为追求短时长牺牲原正式证据 |
| 同一个未变 source、输入、设备和测试 | 使用已有足够证据；除非统计采样/噪声校准有事先明确必要，不重复 |

**30 分钟停止线不是要求架构 30 分钟完成，也不是要求长收入测量 30 分钟结束。** 它只防止无新增信息的重复现象。实际实现持续进行且有明确剩余消费者时，不因尚无整机 PASS 停止施工去写更多文档。

研发主体阶段预计工作投入：约 70% 完整新链实装、15% 必要独立风险验证、15% 审查/整合/保护回滚；这是帮助识别“长时间测试但架构未前进”的工作重心参考，不作为硬性比例限制，真实物理疑难可以需要更多验证。进入正式集中验收与性能阶段后，测量、分析和针对性修复时间比例自然上升。

每次报告进展必须描述 **真实已完成的 producer/consumer 数量、断开的实际边界、切换准备度、明确剩余任务、关键阻断和测试决策**，不能仅报测试文件数量、PASS 个数或写了多少行代码。

### 优先沿用项目已有工具

- 开工：core:status、core:plan、现有 Git/sourceIdentity/owner 记录。
- L0：当前已有 .test-dist 先核验 source/output identity，过期才重建；具名 test-node.mjs --strict；按影响范围选择对应合同。
- L1：按注册 GPU oracle、独占锁、现有输入及实际 production 支持选择一条必要入口。
- L2：完整产品候选真实 C、实际原件与原正式验收命令。
- P：同品质合法普通帧 A/A+ABBA、独立诊断及实际资源/工作计数，避免将部分实现的收益夸大为整机。
- L3：待正式用户授权再跑综合、多能力与长期验证，不先启动全仓测试。

## 15.8 W0–W7 与新切换纪律的统一对照

| 旧任务 | v1.2 施工职责 | 可跑的测试时点 | 不可提前做 |
|---|---|---|---|
| W0 真实 baseline | 冻结同源真实场景、证据及失败事件；缺件记录，不循环重建 | 一次必要自然失败观察或核验已有 receipt | 以无 source 的旧结果签当前新架构 |
| W1 Medium | 真实边界调查与完整 Transport CMU 内部实现 | L0、介质物理高风险 L1；完整自然恢复移至 W3 | 对混合链反复跑 Classroom 正式 C |
| W2 资格/计能 | 衔接真实生产者和所有受影响消费者，和 W1 协同 | 独立状态/物理必要点测；联合消费待完整切换 | 每完成局部就强求完整 HDR/自然 P |
| W3 完整 Transport | 完整替换受影响旧链，cutover candidate smoke，集中原 T-C1..4 / T-P1 | 结构就绪后 L2/C、合法同品质 P/X 必要验证 | 以旧 C 拼接、临时兼容、吞掉 pending |
| W4 帧计划/资源/调度 | 在完整 T 基线后按 CMU 实装全链，切换后归因和实际净胜 | L0/L1 关键风险，合法 coherent A 与完整候选 B 的 P | 对新旧混跑的整帧计时签产品 P |
| W5 时域与 HDR | 完整光学信号→重建→HDR 核心链 | 迁移完成后动静真实闭环及相关 E 资格 | 只比较旧运动与新部分输出，自然测试无限重跑 |
| W6 高上限研究 | 只有完整基线才开启成熟算法候选 | 同样以完整支持/消费者及真实净收益决定 | 无限扫参数、用简化实现误判成熟算法 |
| W7 Integration | 最终整机合法架构完成，联合全栈产品 | 集中质量、性能、动态、容量、跨设备 | 在架构未全迁移前消耗全栈验收资源 |

特别说明：完整 Transport 验收在 W3 必须真实成立；这保持现有正式前置关系。完整 **最终引擎全栈** 验收在 W7。不得以“最终再验收”为理由跨过前置产品必要 C/P，也不得把“需要阶段验收”曲解为每个内部编辑都要跑整场景。

## 15.9 实施交付与停止判据

### 阶段中间交付用结构性事实，不用局部画面绿色

~~~
Canonical source: …
Current CMU: …
State: IN_BUILD / CUTOVER_READY / CANDIDATE_ACTIVE / …
Expected actual consumers: …
Migrated actual consumers: …
Open legacy edges / duplicate owners: …
Current structural/physical risks: …
Focused test (and decision it answered): …
Full-product qualification: NOT YET ELIGIBLE / scheduled / result…
Next concrete implementation: …
~~~

真正的当前 blocker 是：缺合法必须输入/语义/支持域、实际硬件/容量限制、需要另授权的产品合同、已证物理根因导致无法继续当前合法链，或重复实验明确否决根本路线。不应因一个尚未完成迁移的已知接口断点、旧记录未变绿或测试数量不足而无限停止在中间状态。

### 正式切换/验收后的修复规则

- 完整候选若在典型自然场景出现真实失败，保留真实 original receipt，先定位首个真实 producer/consumer 故障。
- 修复局部根因后运行受影响具名检查，并在相应完整产品的一次合并验收中复查；未受影响旧合法原件可按现有规则追溯复用。
- 同一类问题的多个互相依赖修复在结构边界内集中完成，不每个一行 patch 都全套 ABBA。
- 若失败表明目标合同或整个机制不成立，技术上允许重设计；涉及硬约束/公开 ABI/正式阶段必须由用户审议，不循环造兼容层美化过渡系统。
- 性能候选不具有实际净胜时留真实负证据并退出，不为其保留长期额外 owner 和路线。

## 15.10 给本地执行 Agent 的可复制指令（v1.3 与 §16.11 联用）

~~~text
本设计书本身不是授权。开始前记录实际用户已批准的范围、当前产品阶段、
是否批准具体施工时序治理调整、公共ABI/验收改签限制及是否可提交。
先按 §16.1 W-BOOT 核对现有 AGENTS、机器计划、HEAD/dirtyHash/owner/原件，
在合法授权内一次统一真实流程冲突，保护已有用户与他人改动；依据
§16.2 的实际前置 Cost Card 和 §16.3–16.11 源码映射实施，非自行重造框架。
以实际 producer→产品→全部直接 consumer→最终释放确定完整迁移单元，
首先搭好目标架构的真实合同、接口、身份、生命周期与所有受影响的消费者。
按完整因果边界连续实现，不为并未完成迁移的新旧语义混合链做整机验收，
不得因混合链全画面不绿反复造临时兼容、回退代用或重跑全测试。
施工中保留必要 typecheck、具名 L0 数学/接口/生命周期与有判别力的 L1
真实技术风险验证；每次测试回答具体决策，先复用已有构建和合法证据。
不变的现有可信组件可以继续使用，不为版本名重造轮子；有开源成熟实现时
优先忠实复用或移植，严禁简化 demo 代替原算法作错误否决。
源级就绪后一次性替换完整受影响旧链，清除失效 owner 和长期 adapter，
在本地候选真实运行 smoke 后，才集中执行完整产品 C、独立自然场景和
同品质普通性能 P/X；任何产品正式前置、原品质门、ABI/授权边界仍须遵守。
最终完整引擎所有迁移完成后，再集中做全栈物理/画质、动态、资源及性能优化。
若测试不能回答新的决策，停止重复测试并继续实际施工；
若真实假设被证伪，回到源事实和机制；若未迁移链已知断点，完整实现它。
只在真实授权边界、实际环境缺失、必要技术阻断或需要改变目标合同处询问；
通常连续推进已授权完整产品。不能通过静默减少功能换取 PASS，
也不能用无限追求过渡状态绿色拖延完整架构交付。
~~~

该指令是工程实施策略而非对现有事实的修改，需与实际用户授权、当前权威仓库规则一致。最优结果是一次可归因的完整生产链替换，随后针对真正存在的画质、物理与性能瓶颈进行集中验证，而不是在过渡系统上无限测试与修补。

---

# 16. v1.3 可执行规格：开工包、真实迁移边界与技术可行性

> **本章将 v1.2 的宏观目标和切换纪律细化到可实际施工的层次。** 不是增加一套平行治理或新质量门，也不是授权全面重写、重签产品或擅自改 ABI。以下正式开工流程、字段、算法合同与证据入口服务于现有产品要求；本章给出的概念字段/数据表须根据实际源数据、消费者和支持域选择最小落地布局。现有正确实现优先复用，必要时才扩大真实迁移闭包。

## 16.0 本次红队确认与决策

本轮重新查询 public origin HEAD，仍是 acdcce4f83fae1baa716909dc9c021c3769ffbea，云端克隆工作树干净，官方 dirtyHash 为 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855。

用户电脑上的实际工作树可能另有未提交修改或更新，本地 Agent 开工时必须用实际工作树重核。云端缺历史 GPU/Natural 原件，不能把设计书中的 [H] 直接签成当前 C/P。未执行新 GPU 验收，历史第2章 76 具名 CPU 通过仅覆盖原审查快照。

| 红队问题 | 判断与处理 |
|---|---|
| v1.2 与现行逐 Slice 工序冲突 [S] | W-BOOT 一次明确统一现行施工时序，不改变正式产品 C/P/X；禁止让 Agent 同时遵守两个互相矛盾的流程 |
| 没有合法同品质旧版本 A [S/H] | 定义 RenderRef A0/A1/B 三层对照，必要正确性 ADD 单记；不以错误旧架构制造性能比较 |
| t-proof 仍 NOT_IMPLEMENTED、性能脚本绑定旧内部路线 [S] | 补既有实际验收能力及诊断 ABI；不要求新架构复活旧路线以通过测试 |
| Volume/Boundary 抽象无真实生产来源 [S] | 明确源介质域、拓扑、初始占据及合法身份；用实际事件决定首次修改 |
| 续跳和物理样本、任务状态混淆 [S] | 分开任务与样本资格，真实 scratch lease、队列/预约/退款、可恢复和公平性 |
| 真实完整 path/Scratch 内存远高于介质栈本身 [S] | 结合实际布局报价和设备 limits；密集主路径不承担复杂状态全部成本 |
| 性能候选缺前置科学可行性 [D] | W0 使用历史证据及最多必要固定诊断确定受控工作上界，不提前整机性能验收 |
| 光学贡献名称代替积分器定义 [D] | 明确 PMF/PDF/测度、NEE/BSDF/Emission、Delta、MIS、介质段一次组合 |
| 混合光学历史尚无明确对应策略 [S/D] | 单对应 vs 多贡献，必要时分信号归属，无法合法分离保持有证的响应，不平均冒充 |
| GPU 锁技能表述过期、设计书误成自授权 [S] | 按实际工具的锁与命令；真实用户授权一次记录，禁止文档自授权 |

这些是八个原工作包内的施工必要规格和证据接口，不增加八个阶段、新建平行执行系统或要求每个小动作都经过人工审批。

---

## 16.1 W-BOOT：一次治理、授权与真实启动包

### 16.1.1 首先核对实际工程

本地 Agent 的第一条工作线：

~~~bash
git rev-parse HEAD
git status --short
node --input-type=module -e 'import {sourceIdentity} from "./tools/diagnostics/lib/evidence-set.mjs"; console.log(JSON.stringify(sourceIdentity(process.cwd())))'
npm run core:status
npm run core:plan -- TRANSPORT
~~~

说明：运行前以实际 package.json、工具帮助和当前 stage 为准。若已合法完成 TRANSPORT，应查询实际 active stage 而不是机械回滚到 TRANSPORT。

核对工作树所有权、现役最高权威 AGENTS、近目录所有权、MASTER、ARCHITECTURE、PRODUCT、VALIDATION、plan.json、transport-replan-v2、现役依赖、实际设备和原始资产/参考。sourceIdentity 覆盖实际代码/工具/测试指定路径，不代表所有治理文档内容；一次合法冻结时额外记录与本次施工有关的权威文档 SHA 或 Git blob ID。普通编辑文档不应强制重跑受影响域之外的全部 GPU。

### 16.1.2 必须消除真实规则冲突，而不是让 Agent 在两套规则之间猜

当前 AGENTS.md:13–17/19–25 已支持完整因果迁移、原 C/P/X、最少测试与真实 GPU 独占。但 transport-replan-v2.md 现役文本仍强制 A→B→C→D→E、B/C/D 顺序进入与每个 Slice acceptance、30min 未绿回到最近绿色。v1.2/v1.3 不能通过外部设计书自动覆盖仓库规则。

本地用户在首次批准使用本方案施工时，应明确批准以下**施工时序调整**，不是降低物理合同：

| 现行规则位置 | 建议具体差分 | 明确保留 |
|---|---|---|
| transport-replan-v2.md:64–72，Slice A | A 的资源安全、实际源/PSO/同代资格仍为真实前置；其原三次同一 source 的 readiness 收据若当前有效且未影响可复用，否则必要补证一次流程 | 防止设备失效、无限资源、未知 owner；不得将资源安全延后到最终 |
| 90–106，B/C | B/C 的实物理能力完整保留；实现顺序按真实依赖 CMU，不因局部 fixture 尚未整体通过而阻止必要消费者接口施工；原定向和同源自然能力在对应完整链后验证 | 独立 PDF/visibility/closure、白炉及自然物理义务 |
| 110–128，D1..3 | 保留复杂反射/Alpha、玻璃/介质、透明的真实必要定向控制；在施工期只做有判别力风险验证，其余已登记定向义务集中于真实受影响链闭合后 | 所有合法原物理控制，不因合并而省略 |
| 130–136，E | 继续作为完整 Transport 的真实自然/产品性能阶段 | 原场景、native/.67、动作、C/P/X、运行原件 |
| 142、169–195 | 拆开内部风险试验与正式产品验收。重复的自然/整帧 acceptance 集中于 coherent 产品或必要完整受影响域；30min 用于停止无信息的重复诊断，不要求半成品在30min回到旧绿色 | 证伪、超时、实际物理和资源安全；所有旧红记录 |
| MASTER / AGENTS / plan | MASTER 更新现役施工方法与真实状态；AGENTS 若已一致不改；机器 plan 只按实际授权、现有 schema 和真实新增验验证据更新 | 唯一主线、原正式阶段 DAG、C/P/X、旧失败证据 |
| .agents/skills/eengine-director/SKILL.md:14–17 | 经批准仅纠正旧 per-worktree 锁路径提示、重复等待/误删除风险 | 实际跨工作树独占、禁止擅自终止别的 owner |

参照 [现役 Transport v2](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/docs/core-reset/transport-replan-v2.md)、[AGENTS](https://github.com/bigbigbig2/EEngine/blob/acdcce4f/AGENTS.md)。不改旧法规以换绿，不把 v1.3 直接塞进 plan.json，不把 CMU 施工状态添加到严格 plan schema。

这是**W-BOOT 的一次性明确协同**，不是为每个工作包额外设置新门。确认授权并实际更新必要冲突条款后，使用 npm run core:check、npm run check:docs 及仓库实际存在的具名治理测试检查结构，不启动全仓或 GPU。结构工具 exit 0 不代表渲染通过。若用户此前已明确批准这些施工时序变更，可以直接执行而不重复询问；若实际授权未知、旧责任人改动交叠或需修改生产 ABI/验收合同，先只询问一次具体决策，同时继续不受阻断的合法源分析与准备。

### 16.1.3 一次真正的施工授权记录

Agent 不得以“文档写着已授权”作为授权来源。应依据实际用户消息记录最小事实：

~~~yaml
authority:
  userReference: "实际用户明确授权的消息或原有正式授权"
  activeProduct: "当前真实阶段"
  authorizedScope: "当前完整产品及其源/验证/必要工具"
  processChange: "已批准/未批准 §16.1.2 指明的施工时序调整"
  publicABI: "是否明确批准具体改动；否则保持"
  stageProgression: "按既有授权和机器计划，不擅自跳过依赖"
  git: "保护已有 owner；是否明确授权提交；不自动 push"
  gpu: "按实际工程独占锁、用户授权和真实能力"
~~~

这是启动记录，不是新增一套长期治理系统。记录一次后持续推进完整合法工作，不反复询问同一个已给出的授权。保留正式 plan 的既有 authorization 真实字段，不自填虚假引用。

用户可直接使用的启动语（供真实同意后发送给本地 Agent，本文自身不产生任何授权）：

~~~text
请基于 v1.3 和当前实际 EEngine 源码实施。我批准在当前已合法授权的产品内，
按照 §16.1.2 一次性统一施工时序，保留正式 C/P/X、产品物理门、既有公开 ABI、
历史原件、他人未提交修改及主线；具体公共 ABI/验收变更与提交仍需明确授权。
完成真实 W-BOOT 后，不为每个常规小步骤等待我。优先执行已授权完整产品的
源码闭包、必要风险验证与完整替换，禁止混合链整机验收、旧测试驱动永久适配、
无决策价值的重复运行。资源安全和真实 physics 正式资格不豁免。
按照 §16 的首批迁移规格和可行性判断连续推进，并用当前真实证据报告。
~~~

如用户已经另行授权后续阶段，按原实际引用和依赖推进；不能仅由本句话或旧外部文件推定推送授权。

### 16.1.4 GPU 锁、后台与真实证据复用

实际 tools/ecp/gpu-lock.mjs:6–16 使用跨 worktree 用户级默认 ~/.eengine/gpu-lock.json，可由 EENGINE_GPU_LOCK 覆盖。旧 eengine-director skill 描述的 .local/gpu-lock.json 不是现役默认。记录实际 resolved lock path、owner、PID。已有外层相同真实锁时调用规定 raw oracle，禁止再次获取同一个锁；他人持有效 GPU 锁时继续非交叠 CPU/source 工作，不删除他人锁、不擅自停止他人的任务；真正超时保存 stdout、产物、实际退出/阻断原因，遵循真实后台长任务纪律。

合法测试复用须匹配测试相关源事实，而不是简单看测试名称：

~~~text
source HEAD / relevant actual content / dirtyHash
+ test build source/output SHA
+ test/oracle command & executable schema/tool identity
+ authored assets / reference / camera / input / seed / profile
+ physical support & current actual producer/consumer
+ device capability / flags / output dimensions
~~~

原件存在、哈希合法且影响分析证明该合同未受当前修改影响时复用原件；否则按当前真实改变选择最小新测。不能因 dirtyHash 每次变化就重跑完整产品，也不能无证从不同源直接复用 PASS。每一次测试记录从上次结果到本次真实决策的变化，完整候选正在生产测试期间不并行修改其源。

### 16.1.5 环境依赖与缺证时保持推进

本站云克隆缺现场 .local、真实 GPU 数据，现场 W-BOOT 优先确认：

- 当前机器/设备实际上有的 GPU/WebGPU adapter 特性与限制、浏览器/Cycles 可用版本。
- 真正要测的自然 scene 原始资产、导出表示、当前冻结镜头、B/C 对照及原件 SHA。
- 当前 .test-dist 源/输出身份；过期才依仓库机制生成。
- transport-v2 receipt/失败事件原件如存在，核 SHA 并使用实际 source 记录。
- 当前执行脚本能取得合法输入并按实际锁运行。

缺自然参考、缺 GPU 或环境阻断时：相关验收明确 UNCOVERED/BLOCKED，启动必要准备或真实恢复；不启动虚拟“自然”替代，没有依赖该数据的源分析、接口实现和独立数学验证继续做。保留实际原件，不递归搜索无关私人目录，不重复无意义启动浏览器。

---

## 16.2 前置技术可行性与每个候选的 Cost Card

正式画质和普通性能 P 仍然在完整合法候选切换后，**在重构大范围编码前提前建立最小科学可行性依据**。这与无限早期整机测试相反。

W0 复用已现有历史同域账本、静态源码尺寸、已知 source/support，只有缺少决定性工作量时才选择一个固定自然源的一次清晰 capture，采集：

- 实际请求/完成/未决的 primary、secondary、opaque/alpha、medium、material query。
- 活跃 tasks、GPU indirect 实际 dispatch、有效 workgroup、尾部空批。
- 实际可共享键的基数与作用域：source identity、真实 hit、方向、material、epoch，统计 unique 与 duplicate，不将不同方向或时代的正常工作假冒重复。
- 资源实际分配、同时有效峰值、live/retired/reserved、旧代/失败/IO/pipeline 的独立成本。
- 合法计时和仅诊断计数分开；旧版本有物理失败时只用于工作普查，不能成为签 P 的同品质基线。

高风险设计是否值得落地，用一页 Cost Card（实测、静态上界、未知分开），不是新建一个治理审批系统：

~~~yaml
candidate: "具体实际机制与一个已定位的工作域"
existingProduction:
  files: [actualPathAndSymbol]
  alreadyOptimized: "是否现有代码已实现压紧、队列、缓存或预算"
sourceSupport: "实际合法的受影响工作/方向/场景"
evidence: [actualReceiptOrStaticUpperBound]
cost:
  workloadUnit: "ray/hit/page/receiver/dispatch/byte"
  originalActualCount: null
  physicallyIndispensableCountOrBound: null
  optimisticallyAvoidableWorkUpperBound: null
  candidateCount: null
  extraPublishScanScatterBytes: null
  extraDispatchCacheInvalidationPSO: null
  memoryPeakAndOldOverlap: null
  actualNetSavingWhenVerified: null
decision:
  expectedRequiredFractionOfGap: null
  smallestDiscriminatoryExperiment: "一个稀疏重任务与一个密集异质高压对照"
  stopOrRedesign: "理想上界不足/真实质量不合法/净亏/无判别力"
~~~

表中 null 是待取得值，不能写成测试已发生。实际收益上界按依赖图/真实整帧关键路径归因，不相加重叠 scope。候选工作省上界减额外真实读写、压紧、cache 更新/失效、PSO、发布和生命周期成本才有意义。

特别判断：

- HybridReflectionsRuntime.ts:1730–1756 已经动态选择实际准入的 chunk，不能重新引入 chunk 或 wavefront 然后把现有能力的全部收益归到新方案。
- §14 历史 native 153.88ms→30ms / 16.67ms / 12.4ms，需要理论少 123.88 / 137.21 / 141.48ms。情景 B=12ms 时 k=7.88 / 30.38 / 354.7。这些数量说明整帧目标需要数量级架构行为变化，而不仅仅改小部分 kernel。
- 不确定旧版本中的源质量及完整 C，前置调查不做 P 结论。W3 合法完整 C 后更新实际参考与成本模型。
- 当真实可省上界明显达不到某个挑战目标，并存在其它更合适技术范式，**应在大规模实现前调整机制**；当前有价值的正确性和基础架构工作仍然连续推进，不为未知极限性能暂停一切。
- 不要求提前证明全部最终性能才能施工。只用足够信息排除不可能产生实质收益的重复实现/候选，并保留高收益未知方向的独立可证伪风险实验。

---

## 16.3 完整生产迁移地图：明确首个 CMU 与保持真实既有 seam

第 15 章约束的是完整语义闭包而不是重写整仓。下面是针对当前审查快照的**首批实现候选与源码锚点**。本地 actual source 改变时重新扫描 symbol/调用/数据布局，用相同策略替换位置；不把这些文件全都强制改动，也不把源码行号当未来固定事实。

### CMU-1：在现有 SecondaryTransport 内演进真实介质、路径与身份

| 实际层 | 当前源码锚点（acdcce4f） | 具体变更与不变边界 |
|---|---|---|
| 源/几何事实 | WorldSceneQuery.ts:93–135,310–384；GeometryQueryCut.ts；GeometryQueryCoverage.ts | 保留当前真实 world lease、精确 query 与 material publication。仅若实际 hit 无法提供体积身份，向最小必要 asset/cook sidecar 扩展 provenance |
| GPU hit 身份 | shaders/gi/gi_scene_query.ts:9–10,533；shader actual producers | 在模型证据证实缺口后交付真实 instance/primitive/boundary/volume/generation 映射；不把材质身份哈希猜成 volume |
| 材质 | GpuNativeMaterialScene.ts:777；GiSceneMaterials.ts:147,678–710；Native publication | 保留既有真实闭包与 secondary material；明确 surface coat 和体积 bulk optics 不同 |
| 体积初始/界面 | gi_secondary_medium.ts:4–76；gi_secondary_medium_exterior.ts:119–168；gi_forward_secondary.ts:465–475 | 实现 §16.4 的实际源身份和初始占据，不弱化严格进入/退出 |
| Path ABI | gi_forward_incident.ts:181–185 | 当前 conditional layout。按必要风险和实际布局选择精简/扩展状态，不能普通像素全路径 record |
| GPU 工作及资源 | SecondaryTransport.ts:37–109,194–201,331–390,657–692；GiGpuOwner | 复用实际 SecondaryTransport owner 及 scratch/继续机制，落实 §16.5/16.6；必要变更后实际资源释放完整 |
| 直接调用 | ViewRenderState.ts:150–151；ForwardIncident.ts:307；GiSourceExactFallback.ts:81；GlassSecondaryTransport.ts:53；HybridReflectionsRuntime.ts:2464；NativeTransparency.ts:440–453 | 列全实际受影响调用、作为同一迁移闭包修改必要 contract，保持合法计算路径及 no-demand |
| GPU 证明与诊断 | capture-flagship-live-c.mjs:385–394；short-bench.mjs:348/372；transport-source-height-world-gpu.mjs:389–392；reflection-retained-frontier-gpu.mjs:9 | 进入同一 ABI/证据迁移，避免旧 stride、旧索引静默误读，见 §16.7 |

首个 CMU 的真实目标不是写名为 TransportEvent 的新框架。实际先从 W0 的真实事件确认首个失败是假设中的 volume 身份、初始占据、材质/页 generation、预算还是其它根因。**当前 source 证明有风险，不代表已定位自然约 1,600 条未决的主因。** 若首个根因是别的，则调整该 CMU 的实际必要范围，不强行把所有 volume 功能一次做全。

稳定 seam：Native compiler、WorldSceneQuery/CWBVH、VirtualGeometry、VT、FrameGraph、GPUCommandContext 的已有产品语义和所有权保持；只有实际源/消费者反证无法表达所需事实时才扩大闭包。公开 asset 格式/ABI 只有真实必要且经用户批准才迁移；优先最小 losslessly derived sidecar/已有 dataset authority，并真实计费，不默认引入新容器标准。

### CMU-2：既有光学资格与贡献结果，不另造全屏 ledger

- 保留 StartupOpticalReceipt 现有同 scene/device/view/command/consumer 的身份检查及实际 fence 资格。StartupOpticalReceipt.ts:1–6 明确 startup-only；当前域包括 GI/reflection/glass/fog/transparent 等，没有独立 caustics 域。
- FrameProgramLowering.ts:1819–1825/2534–2537 的 GI 结果必须由实际 incident 资格增强，不只 active/encoded/fade；与 opacity, actual source/hit 共同闭合。
- opaque_deferred_lighting.ts:4391–4454 的 unresolved_gap_sky 定义为明确展示 provisional 或经独立误差与支持证实的 approximate，不把它主动当已测真实方向入射。
- FrameProgramLowering.ts:3031–3066 的 caustics encode 缺真实需求/结果资格；增加必要实际状态，区分 NO_DEMAND/KNOWN_ZERO/PENDING，不再复制 HDR 后认完成。
- 3617–3629 的 glass 备用复制已有错误消费及 GPU pending；保留真实证据，不一概移除所有显示备用。
- 为动态阶段增加按需的实际 qualification sample（例如复用轻量计数/真实诊断 capture），不是每像素永远保存完整 ledger，也不让普通 frame readback 控制 GPU。

### CMU-3：真实 Transport 结果与全部实际贡献，统一前两 CMU

采用实际 existing Direct/MegaLights、GI cache、Reflection、Glass/Fog/Transparency 算法和真实现有调用。按照 §16.8 定义源路径/估计组合和唯一物理归属；所有受影响 producer 与终端消费者达到 §15 CUTOVER_READY 后，完整本地切换，集中 W3。不要每个部分独立做完整产品 C，也不要为实现“新 API”留下两份 shared Transport 并行。

### CMU-4：执行与资源的结构性优化

在完整 T 阶段依赖合法后执行，优先现有 FrameCoordinator、GpuVramGovernor、ResourceAccounting、FrameProgram、FrameGraph，而非新建第二调度器。RendererCore.ts:7670 现有 graphKey 捕获 material/geometry publication 等真实 code/layout/resource identity；即使实际证明 graph cache churn，也不能直接删 epoch 或 revision。先建立 layout/resource replacement、参数变化、device epoch、历史 role 的实际绑定反例，区分稳定拓扑与必须重新编译的计算/绑定。

### CMU-5：完整 temporal signals 及最终 HDR

复用 NativeTaaRuntime、TemporalHistoryRegistry 和原有事务、actual world/view identities；只改受影响信号和实际 output consumers。按 §16.9 明确多贡献混合时的资格，不统一为所有像素完整多层历史。

---

## 16.4 VolumeTable / BoundaryMap 实际可实施物理规格

### 当前事实与需要改变的点

[S] gi_secondary_medium.ts:14–15 定义 medium identity 为 hit.identity.y / hit.identity.z / hit.geometry.x / hit.geometry.y；51–52、67–68 要求退出 identity 等于栈顶，包括实际 material/source 条件。这可以合法拒绝不匹配，但也可能拒绝同一闭合实体的多材质界面。必须依据实际源几何、材质 provenance、真实闭体拓扑确定，不是减弱栈匹配。

[S] gi_secondary_medium_exterior.ts:119–168 对单一歧义包围盒的 inside 以及外部真空见证有合法限定，并非一般嵌套介质的初始占据求解器。gi_forward_secondary.ts:465–475 使用已提供 state、真空或包围盒外证据。复杂真实初始介质必须从真实空间支持判定。

### 建议最小事实定义（逻辑字段；实际布局按受影响消费者）

~~~ts
// Proposal, not a mandatory new public asset format or committed WGSL layout.
type VolumeFact = {
  sourceProduct: StableProductRef;   // real authored/cooked provenance
  component: StableConnectedComponentId;
  instance: InstanceGeneration;
  topologyGeneration: Generation;
  volumeOpticsGeneration: Generation;
  support: "closed" | "thinSheet" | "invalid" | "unresolved";
  bulkModel: VolumeOpticalModelRef | null;
};
type BoundaryFact = {
  sourcePrimitive: SourcePrimitiveRef;
  volumeIn: VolumeFactRef | null;
  volumeOut: VolumeFactRef | null;
  orientation: OrientedBoundary;
  surfaceClosure: MaterialGeneration;
  boundaryGeneration: Generation;
  validity: Validity;
};
~~~

上式可以通过现有 product/provenance 与可计费 sidecar 或已有表的经过授权扩展实现，不强制永久物化完整 CPU/GPU 两份记录，不预设 64 位唯一 hash。要求稳定映射无歧义，并保持真实来源及 generation。若当前 asset ABI 无法提供实际必要信息，提出最小具体 ABI 变更、旧新兼容边界及迁移验证，获得原规定授权后才能改。

### 真实生成者与边界资格

1. Cook/import 阶段从真实原始拓扑、实例、author 属性构建 component/boundary 的 provenance。已有稳定 mesh/source primitive identity 能提供所需连通性时优先复用。若 glTF 导出因 UV/法线/材质拆点、缺失拓扑而无法简单重构真实连接，不能仅按相近坐标阈值或材质名盲焊成体积；应查原始拓扑/作者源，或使用成熟拓扑工具并提供可核验的映射及明确误差/失败条件。
2. 封闭实体须有一致边界方向、闭合拓扑及合法内部介质定义；验证不可将开口或非流形实体默认当 solid。需求范围内作者实际合法几何不能轻易以 unsupported 省略，未知源应 pending/unverified，非法实体按实际语义报告。
3. Thin sheet 是明确薄面光学模型，不由“没有厚度”自动推断；使用其合法透射/反射语义，不推进 solid medium 栈。
4. Surface material/coat 与 bulk optics 分开。相同闭体不同表面材质/涂层可拥有同一 volumeId；真实内部分区或空间变化的 bulk optics 来自实际源/物理模型，不能按材质名猜，也不能把任意异质介质平均化。
5. Instance/negative determinant/mirror 变换使用真实几何方向；刚体变换更新对应空间支持/版本，不改变同一实体的逻辑来源；拓扑变化、变形、实体内部参数 revision 或 slot 复用必须撤销过期边界资格。根据变化是否影响真实 containment 决定复用与再验证。
6. 嵌套合法介质按真实有序边界构造栈；真实相交/重叠介质只有源明确其优先级或组合语义且算法证明时才能成立，未知拓扑或不具支持的组合显式未决/不支持。**不得因不支持而自动满足原产品门：若是正式自然资产的必要支持，产品仍 BLOCKED。**

### 初始介质占据及事件更新

新点不能因相机默认在空气内而假定真空。应优先复用现有可证明 outside 证书；无法证明 outside 时，利用可验证的真实封闭边界、实际相交查询以及合法 ordered crossing/containment 机制求得初始介质域。准确的实际边界交点、切向/共面/顶点退化情况及 tie 规则需要成熟可靠实现和最小反例；不存在可靠信息就仍 pending。AABB 仅作查询候选筛选，不作真实介质里外判定。

在实际射线事件上，只有通过确定合法的体积边界且确实发生 transmitted crossing 时进入/退出；反射/TIR 维持当前栈；薄片按薄面闭包单独评价。体积边界上 etaI/etaT 由相邻真实内部属性而非当前 surface 材质名决定；真实段长采用同一世界单位并保留数值保护。非均匀介质须由真实方向输运/空间系数产生有效的积分段，而非仅指数常量厚度。

若原 CWBVH/精确查询不足以处理初始相交次序，请优先审阅真实开源几何求交/inside/outside 实现以忠实借鉴；未实际验证的复杂拓扑不凭简化 demo 加入生产。

### 最小风险证伪（施工期间）

| 反例 | 实际关键数据 | 判别 |
|---|---|---|
| 两真实材质区的同一闭壳 | entry/exit 为不同 surfaceId、同 volume | 真实严格出栈正确 |
| 负尺度/镜像 | oriented boundary、front face/in-out | 与源方向一致，不错误 flip |
| 相机在合法两层嵌套介质内部 | 初始 occupied volumes、有序 crossings | 实际正确初始栈 |
| 共面近邻不同物体 | 不同 volume/component 身份 | 不发生随机错退 |
| TIR 临界角两侧 | 方向、Fresnel、medium state | TIR 无 crossing |
| 开口/未知 topo、重叠未定义 | 真实 source/support/reason | 不猜厚度/不假已支持 |
| 多于历史四层栈的合法需求 | 未服务原因与继续/实际合法策略 | 不截断当完成 |

只运行能够区分当前真实根因与规格错误的必要定向控制；完整自然场景的 W1/W2 恢复集中 W3，正式原需求不减少。

---

## 16.5 路径样本资格、GPU 任务状态与续跳生命周期

当前 SecondaryTransport.ts:101–108 的 survivorQueue/resumeCurrent 是借用 scratch，657–690 服务量为 1..16 波、同一 command/continuationSerial 且下一次 scratch reuse 前有效。**这不是持久的跨帧 continuation token。**

### 两类状态必须分离

| 实际样本资格 | 含义 |
|---|---|
| SAMPLE_EXACT_COMPLETE | 所有必要贡献合法终结 |
| SAMPLE_KNOWN_ZERO | 真实合法零 |
| SAMPLE_RR_TERMINATED | 依正确概率终止后续随机路径；已有合法前缀仍有效，不等于整个样本黑 |
| SAMPLE_QUALIFIED_APPROX | 已证误差/支持域/动态响应 |
| SAMPLE_PARTIAL | 部分路径有效但尚未合法终结，不作为完整当前样本 |
| SAMPLE_INVALID | 过期/非法/不可使用；不能伪装为零 |
| SAMPLE_UNSUPPORTED | 必要物理支持不存在，正式要求域仍阻断 |

| GPU/CPU 任务状态 | 恢复条件 |
|---|---|
| RUNNABLE | 当前 valid lease、资源及实际需求 |
| WAIT_DEPENDENCY | 缺页、材料、世界/PSO 当前资格；带真实 key 等待发布 |
| WAIT_BUDGET | 实际资源压力或容量暂不足；有释放/服务触发 |
| IN_COMMAND_CONTINUATION | 同 command serial/lease、scratch 仍由该 consumer 持有 |
| QUEUED_REPLAY | 有真实拥有独立记录的合法恢复入口或下一帧重新发起需求 |
| CANCELLED_STALE | 来源 generation 变化，真实取消旧任务并重新获取 current |
| COMPLETE | 真实任务完成，结合样本资格判断是否形成产品 |
| UNSUPPORTED_CAPABILITY | 永久无合法能力组合，不能写成等待内存 |
| INVALID_INPUT | 非法源/状态；显式拒绝 |

每项 waiting/replay 要能定位真实依赖、owner、generation、当前占用、最后 fence、恢复触发和失败原因。路径状态、已求合法贡献、RNG/权重及来源只有在同一合法 sample/lease 内才能继续，保证不重算之前已计部分、也不重复随机掷币给样本产生偏差。

同 command 的续跳必须遵守目前借用期，旧 scratch 复用即 token 失效。若下一帧场景身份变化，旧部分样本无当前资格；要重新根据当前事实发起，或使用已经过证明的合法重建。真的需要持久跨帧 continuation 时，先设计有自己合法 owner/存储/容量/样本序号/失效的机制，只有来源和回放语义一致才保留，不引用过去被复用的路径缓冲。

### 请求数量闭合与活性

区分 unique obligation 与实际尝试次数，使用必要的 (product/domain, view, frame/sourceEpoch, receiver, sample/path generation) 身份对账。一个请求的多次 retry 不等于多个独立物理样本。

针对固定当前有效请求域：

$$
N_{requested}=N_{terminal}+N_{pending}+N_{unsupported}+N_{invalid}+N_{cancelledStale}
$$

其中 terminal 按样本合法资格分列；取消后新代 request 另有 identity，绝不能用 cancelledStale 吞掉本帧应完成的新需求。NO_DEMAND 不应进入物理请求总数。合法明确的 RR 终止是完成估计的一种情况，应使用正确存活概率补偿，并保留已计算前缀贡献；调度量在上限处中止不是 RR，不自动得到合法终值。

真实工作公平性：对实际可执行任务做有界批次、年龄/紧急度/消费者调度、可确认的服务或恢复入口；临时容量不足的任务不每帧重复创建大资源；受阻任务不会无限挤占正常 work。队列溢出不丢 actual requests；有重点高能或当前显露的任务可以合法优先，但不能让困难任务永久饿死或算法有系统性偏差。如果目标硬件在真实 workload 下没有合法有限工作策略，应记录无法在当前合同/设备支持域完成，不改成“Escape/Black/Complete”。

最小风险试验：cap 与 cap+1、超过历史栈深的嵌套、镜面长续跳 >16 waves、同代 scratch 复用、销毁和回放、真实 generation 变化、一个旧任务被持续新任务抢占。关键是 count、实际终态、同代/代际、最后 fence 与真实有限响应，不是简单把 pending counter 变成零。

---

## 16.6 真实路径字节、原子预约与执行活性

### 实际源码边界与容量量级

[S] shaders/gi/gi_forward_incident.ts:181–185：
- 普通 path 64B。
- dielectric 扩展为 144B（gi_secondary_medium.ts:4–5）。
- participating medium 扩展为 96B。
- 满足两种扩展时 path = 64+144+96 = **304B/path**。

[S] shaders/gi/gi_scene_query.ts:9–10：ray 48B、hit 192B；gi_source_height_context.ts:10 额外 height context 使 even count 的 hit+上下文按 288B/row 计；gi_scene_material.ts:11 legacy 48B；gi_secondary_material.ts:11 基础 secondary material 96B，GiSceneMaterials.ts:147 extended 为 192B。

[S] SecondaryTransport.ts:194–201 的 primary/sharedBytes 按实际 row + hit context + maps + args + GiExactTrace.allocationBytes；GiExactTrace.ts:39 按 ray/hit/material 与 args 计算额外分配。按上述真实公式计完全复杂 profile、非 extended secondary record、偶数 count 的主导行成本：

~~~text
path                                              304 B
legacy + exact materials                         144 B
outgoing                                         16 B
two ray/map-column sets                          128 B
hit + source-height context                      288 B
two compact maps (amortized)                       8 B
GiExactTrace row (ray + hit + legacy)             288 B
------------------------------------------------------
dominant shared allocation row                    1176 B
+ small fixed argument / buffer floors
+ actual local/alpha/view/auxiliary resources, overlap, driver
~~~

这既不是当前每像素的分配量，也不是要求把所有像素这样铺开。它是按当前 sharedBytes 等公式的明确**条件规模示例**，尚未计入 Alpha/local shadow/view/aux、扩展材质、多 view 和旧代重叠：

| 假设 capacity | 304B 路径状态 | 1176B 主导 shared allocation |
|---|---:|---:|
| 24,576（历史基础 chunk） | 7.125 MiB | 27.56 MiB |
| 147,456（6 倍历史 chunk） | 42.75 MiB | 165.38 MiB |
| 2,073,600（假设1080p全像素一次分配） | 601.17 MiB | 约2.27 GiB |

最后一行通常还会超出实际单次 binding/device limit，**不能尝试据此一次分配全部像素**。其价值是证明资源分配/任务粒度必须依据复杂路径真实需求；不要将所有普通不透明像素升级为复杂 path record。

### 新语义：temporary pending 不等于永久 unsupported

[S] SecondaryTransport.ts:331–366 已在 source/world/PSO 未就绪时 pending，设备严格限制时返回 unsupported；但当前将 primary+local+alpha+view+aux 与 transportAvailableBytes 的临时 headroom 不足也返回 unsupported。GpuVramGovernor.ts:83–110 的 transportAvailableBytes 在无设备 ceiling 时只是有限 growth window，不是真实总 VRAM。FrameCoordinator.ts:176–181 仅当前已有 exclusive transient 重叠限流，并非完整 prospective device admission。

建议在现有 governor/accounting/owner 接口上扩展实际需求组：

~~~ts
// Logical transaction, not an additional persistent allocation manager.
type ResourceQuoteGroup = {
  commandIntent: FramePlanId;
  sourceEpoch: WorldEpoch;
  views: ViewId[];
  ownerSpecs: readonly {
    ownerKey: OwnerId;
    layoutKey: LayoutKey;
    newBytes: number;
    reusableBytes: number;
    overlapBytes: number;
    limitSupport: CapabilityVerdict;
    actualLastConsumers: FenceRef[];
  }[];
};

type AdmissionResult =
  | {status: "ADMITTED"; token: ReservationToken}
  | {status: "PENDING_DEPENDENCY" | "PENDING_BUDGET"; reason: Reason; recovery: Trigger}
  | {status: "CHUNKED"; admittedExtent: number; remainingDebt: DemandRef}
  | {status: "UNSUPPORTED_CAPABILITY" | "INVALID"; reason: Reason};
~~~

实现要求：

- 汇总同一实际计划所需相关 owner 真实增量，去重共享实际资源并尊重 device limits；不能分别检查时都看到同一 headroom，最后一起超出。
- 在 CPU 真实不可拆分的 reservation 操作中完成协调，异步 PSO/IO 创建持合法预约；成功转移到 ResourceAccounting，失败/取消/过期/设备丢失正确释放。若 group 仅部分准备就绪，不把整个组当 complete，允许有合法支持的独立子工作执行，缺剩余明确 debt。
- 真实旧 owner fence 尚未结束时存活计费。ResourceAccounting.ts:137–146 的 totalBytes 已含退休，在分项表中按互斥 physical allocation ID 归类，不要另加已计入的 retired。
- 允许合法同品质分批、有界实际 extent 与明确未服务请求。永久 unsupported 是实际能力限制，无合法替代；暂时 pending 是可恢复的依赖/预算。不得固定 wanted 失败后无界重试或把等待退休误判为永久不支持。
- 若一组资源依赖冲突不能预约，返回具体原因及 recover trigger，公平服务可执行消费者；不能各持一半资源无限等待对方。真实需要释放的 owner、有效 fence、等待时间和 deferred/retry 都可诊断。
- 不受创建设备名或标称显存约束自动降品质。无硬件精确可用容量时继续使用增长窗口、真实分配/退役与明确外部压力处理，UNKNOWN 不冒充已测。

这不是新建 GPU 管理器。首先在当前 owner seam 中修复实际 unsupported/pending 分类和 group quote 的协调；若现有逻辑已能证明满足该约束，保留其实现。最小高风险试验：两个 view 错峰拥有旧代/fence，cap→cap+1、async PSO supersede、abort/device loss、多个实际 owner 同时需要额度，验证 no double count、无遗漏任务、具恢复条件。

### Actual frame 计量

RendererCore.ts:4997–4999、5048–5052 返回 true 时可能因 publication 或 GPU completion defer，没有实际帧提交。不能用 render() 返回次数计算真实 FPS。普通 P 及体验必须明确区分：

- actual requested/render ticks。
- actual encoded/submitted frame。
- actual GPU-completed frame。
- 当前 optical product 完整并真实消费的帧。
- deferred/repeated、pending/恢复时间。
- scene prepare、首当前帧及首完整光学帧的墙时。

不在普通每帧追加重读回。利用实际 command/receipt、存在的轻量 counter 和独立诊断采样校验当前工作及完整性。

---

## 16.7 实际 ABI 与测试迁移：不让旧验证机制迫使架构回退

### 同一源事实的跨 CPU、WGSL 与读者布局

现有 shaders/AGENTS.md 明确 WGSL 与 CPU ABI 应使用单一事实源。当前关键私有结构存在多个实际读者，迁移前的 ledger 至少包含如下列，而不是只列 TS/WGSL 两个生产文件：

| 实际布局 | 当前大小或描述 | 受影响实际路径 |
|---|---|---|
| GiSceneRay / GiSceneHit | 48B / 192B，height context 条件扩展 | exact query、Alpha continuation、GiSceneMaterials、SecondaryTransport、readback |
| secondary material | 96B；extended 192B | host scratch、shader bindings、actual material decode、light/medium consumers |
| FgiPath | 64B + dielectric 144B + participating medium 96B | allocation formula、WGSL conditional struct、continuation、diagnostic pathWords |
| medium/boundary | 16+32×4 = 144B（现行） | true volume/interface、terminal/continuation、oracles |
| queue arguments/map/origin | 实际 indirect args、workgroup count、parity 与映射字段 | GPU dispatch、resume、scratch reuse、source trace |
| secondary census | 当前 capture-only buffer 9864B=2466 u32、固定偏移和 pathWords | capture-flagship-live-c.mjs:385–394；short-bench.mjs:348/372 |

每个变化需包含实际字段语义、byte offset、alignment、stride、binding range、条件 profile、allocation formula、indirect 工作映射、实际生产者与全部读者（含诊断/oracle）、source schema/golden。优先沿用既有生成/事实源，拒绝双侧手工硬编码不同结构；实际复杂 profile 与普通 profile 分开按需，不为每像素整体存储固定新 header。

若诊断 ABI 变更，应在实际 capture-only header/receipt 中记录 layout/schema identity（例如 version、布局 fingerprint、真实 byte length/profile 和计数），读者核对后解析；未知旧格式明确拒绝，不杜撰新数据。旧原件及旧解析规则作为历史保留，不能把新 buffer 用旧 offsets 解析而产生静默假 C。

最小验证：真实固定字节 golden、边界 count/stride、错误 schema/version、conditional dielectric/medium/profile、indirect offset 对齐、编译，以及必要时一个实际 GPU 小 buffer oracle。相关实际 fixtures：transport-source-height-world-gpu.mjs:389–392、reflection-retained-frontier-gpu.mjs:9。完整源闭合后才使用自然 capture 证明完整 transport。

### 现有验收工具的内部架构绑定（实际死锁风险）

[S] tools/diagnostics/short-bench.mjs:113–124 的 core-transport 路径需要特定旧 gateActualCountClear、revert.transport-direct-demand-skip/exact-zero-alpha/coverage-fanout/coverage-clear 等旧开关和特定 receiver 结构；593–603 检查具体旧模式/共享 owner，1018 的 leg 不合格会抛 actual transport route did not activate。该工具本来对现有比较实验有效，但完整删除旧实现后，这些条件可能已不再表示真实产品完成。

**不能为使旧脚本绿色而复活废弃的旧 owner、旧 Shader 路线或永久 A/B bridge。**

正式替换 CMU 时，同步迁移观测绑定：保留真正不变的原 C/P/X 和独立物理对照，加入对新产品实际 requested/terminal/consumer/epoch/actual ordinary command 的观测；比较独立冻结 coherent A1 和完整 coherent B。原局部 revert 实验若已不适用，仅保留历史及原支持域，不作为新主链必然具有的接口。若不改变旧路线且工具确实仍能合法比较，照常复用它。

### 已登记 t-proof 缺口

当前 TRANSPORT 的 plan.json 登记 t-proof = FIXTURE_REQUIRED / NOT_IMPLEMENTED，要求独立 per-lobe producer→所有真实 consumers、当前自然场景、概率统计与完整实际产品 P。不能只靠 core:check、startup active、字符串或旧 core-transport benchmark 把该缺口签掉。

具体完成方式：

1. 复用 StartupOpticalReceipt 的实际 command/consumer/epoch，补足当前 FULL product 的终端光学 demand、qualification 及实际路径归属；对于后续动态帧复用轻计数/独立 capture，不使 startup-only 事实承担全程证明。
2. 复用现有捕获的 raw linear products、实际 pending reason、direct/medium/transparent controls、独立参考。只缺哪个必要证据字段/真实消费者，就补那个最小 proof；不另建整套验收系统。
3. 在完整候选切换前准备必要 reader/layout 识别和具名 oracle；并不对混合链反复跑所有 natural scene。
4. 完整切换后集中实际合法 T-C1..4、自然同源源参考、full product 输出及统计验证，再合法 T-P1/X。
5. 原计划严格 schema 下，真实入口已实现且有实际资格后才按授权更新对应 verification/evidence 元数据；不得仅为脚本返回绿把 NOT_IMPLEMENTED 改成 EXISTS 或添加虚构 receipt。

这一步属于原本就存在的必要完整产品验证义务，不是 v1.3 新增一层门槛。

---

## 16.8 物理贡献的估计器规格：同一实际光路只计一次

第 6 章“Direct/GI/Emission 唯一归属”不充分保证随机积分不存在双计。必须区分**实际 path event / technique 支持域与测度**，而非只按 Pass 名分组。

当前 gi_forward_incident.ts:229–243 已有 delta_source_overlap 和真实 emitter placement 命中避免重复计能条件，说明不能用更抽象的新 ledger 抹掉现有已处理特殊事件。评估 actual direct/NEE、BSDF sample/mirror、发射体实际命中、环境和介质沿真实路径的贡献。以下是需要贯彻 producer→consumer 的数学合同，而非要求重写成一个统一积分器：

### 采样语义

- light index 选择 PMF、条件样点/方向 PDF 与实际 proposal 一起进入物理估计。
- 若光源通过表面面积 p_A 采样，换算到 receiver 立体角时使用合法几何：

$$
p_{\omega}=p_A\frac{r^2}{|n_l\cdot(-\omega_i)|}
$$

计入实际光源离散 PMF 后才得到完整 proposal。只有合法支持位形下使用该式；不将点光、delta mirror 等离散事件当作可对立体角密度直接相除。
- 若多种 technique 覆盖同一实际积分域，必须使用正确的组合/MIS 权重。一般全支持、共同测度下具有权重和为 1 的一致性；实际多样本和不同 proposal 使用实际 sample-count/measure。选择 balance/power 或其它已证明方法，不使用任意常数归一化美化输出。
- Delta 事件与非 delta 密度的交叠、实际 emitter/env 命中及 NEE 之间有合法分区。若同一积分不可由某 technique 采样则其支持为零，不能把另一个合法 technique 的正贡献错误排除。
- 通过合规 Russian Roulette 终止的 suffix 按真实概率记账；survivor 使用真实 survival weight，不再重新掷币把 pending 截断变成终止。Partial path 不当终值使用。
- 有序 T/S/Le 必须遵循实际光路方向。多个段按照真实边界顺序传播；Fresnel/eta² 使用正确 radiance/importance convention，不重复乘介质或光学瓣。

### 合法产物与显示合成

各事件的真实 contribution、receiver/source/event identity、physical measure、actual proposal、技术权重和资格有可验证归属。只有需要的域显式保留完整记录；普通执行可使用紧凑的、已验证同义编码。Physical results 与 provisional 显示分开：不能以估计均值/历史/假天空作为真实 NEE/BSDF 入射。

### 最小高风险独立参考

- 一个真实面积光源，实际 diffuse receiver：比较 NEE、BSDF-hit 与合法 MIS 估计、能量/方差及来源。
- Delta 镜面与真实离散/面积光、源位置重合控制：正确支持，不重复发射。
- 玻璃后发射物、实际介质吸收与绕射不涉及的简单几何：验证 Fresnel/T/S/Le 与同一 emitter 贡献归属。
- 遮挡所有强源而微弱源可见的真实 positive support，避免按 source count 裁掉贡献。
- 仅由真实自然域需要时扩展复杂路径 oracle。正式 T-C1/C3/C4、白炉和自然 C 仍在完整迁移后的集中验证，不追加绕圈验收。

---

## 16.9 混合光学时域、真实资产与质量目标

### 混合像素的对应关系

[S] NativeTaaRuntime.ts:912–940 的 shared optical virtual motion，在 vm_w_dom≥0.95 且合法 motion 差异时替换 unjittered_motion，其余冲突提高 reactive；当前/前帧 identity 检查主要是表面身份。已有“不同对应不能混成一个不存在的矢量”原则值得保留，而不是重新造一个平均 motion。

将 temporal qualification 明确为：

| 情形 | 对应和处理 |
|---|---|
| 单一真实运动贡献占主导、支持/身份成立 | 允许单对应真实重投影；余项误差需按 actual contribution 权重及原合同证明 |
| 同像素多份独立高价值运动贡献 | 仅对真正独立且需重建的贡献，按实际 signal/materialize color、optical signature、footprint、对应和有效历史；不强制每像素全量多层 |
| 多重对应但无法合法分离 | 使用保守当前重建或经过明确误差证明的合格 history policy，不能平均 optical vectors 冒充精确；实际品质、噪声、cost 独立验证 |
| 光源改变、介质弯曲、页面代际、disocclusion | 从实际贡献受影响域撤销或重新资格，不能依表面未运动而复用旧光能 |

必须在物理结果当期合法后才能将历史认定为当前物理信号或已证重建近似，不能把历史结果用于假造 source/domain 已求。时间恢复、重影、首显露和光能响应必须与最终画质同一结果评价。

最小判例：移动图案玻璃与移动背景、镜中独立移动物体、固定相机；实际虚像和背景对应独立、体积项合法。再一个静止几何但光源瞬时变更的反例。真实动态合成、源级别贡献及可见图像同时看；必要风险点测先证明对应语义，W5 完整迁移后集中实际自然时域和 native/0.67。

### 真实源转换作为早期有限风险边界

历史 A/B/C 表明自然源转换 A↔B 误差可能很大。W0 冻结一组最小真实代表性自然镜头、一个困难光学 ROI 及事件轨迹，核实际材质/光源/几何/曝光/方向/transform/介质来源是否能在工程当前表达域内合法提供。

- 采用原图/作者场景 A、EEngine 可消费的真实输入经 Cycles B、EEngine 实际 C 三层视觉分解（称为 Asset A/B/C）。
- 对具有不可忽略的 A↔B 偏差，先确定是否是 source import/材质闭包/语义问题；由实际 source owner 修复必要来源或明确缺证，不能靠 GI、色调映射或历史把 C 拟合到被转换歪的 A。
- 用户目标是不预先降低肉眼观感或物理正确性，并非强制逐像素无损。使用原冻结物理门，对有证真实可接受近似保持开放。
- §14 FLIP、JOD 等数字仍是科学目标，不是添加的新正式门，也不夸大为百分比质量。参考自噪、worst ROI 和动态物理响应与真实预算并列。

---

## 16.10 合法性能基线 A0/A1/B 与正式依赖

**不要混淆这里的 RenderRef A0/A1/B 与 §14 的 Asset A/B/C。**

| RenderRef | 合法用途 | 禁止事项 |
|---|---|---|
| A0 | 当前旧实现与历史真实缺陷、实际工作压力记录；用于 W0 定位和候选可行性上界 | 若原 C 不合法，不能将其直接作为当前同质量 P 基准 |
| A1 | 最小真实正确、完整受影响生产链、必要 exact/qualified 参考；原物理与实际 source 支持全部可归因。可复用已证明同域同品质的合法现有参考 | 不为造参考故意制造人工低效；不把 A0 错误遗漏当必要成本 |
| B | 在相同 A1 物理支持、输入、品质和合法设备上，完整切换后的高性能候选 | 不在新旧混合链上测 P，不因某些功能关闭/少算/旧缓存得到净胜 |

A0 到 A1 的必要正确性修复新增或删除的真实工作分列记录（ADD/CORRECTNESS）。A1 到 B 才是实际同品质路径性能 P 或必要 X 候选。若已经存在真实合法同品质 A，沿用其原件、支持域和身份，无须重建多份参考。若 A1 在实际目标设备上缺支持或真实资源无法合法完整运行，则产品仍 BLOCKED/UNCOVERED，评估正确性必要成本及同品质候选机制；不能拿 CPU/离线参考的墙时冒充 GPU 性能，也不能把错误的 A0 当合法 A。

W3 必须保持原正式产品依赖：tools/core-reset.mjs:318–323 要求 TRANSPORT COMPLETE 时全部 mandatory C PASS、P PASS、X 终态和实际最终 receipt。建立 A1 不自动视为 P。合法重新构造量价对照后，如果确有同品质 B，实际普通帧 A/A 与 ABBA 按原门；若合法 A1 缺失、目标不可满足或候选净胜在合法域被证伪，说明具体技术科学风险、保留真实原件，并按既有停止规则与用户裁决需要改变的实际机制/验收合同，**不得擅自签 P、挂账通过阶段或无限等待未来所有新架构完成再给一个 P。**

### 与验证工具的对应

当前 core-transport 的旧 A/B 实验为旧 route flags 生效时的真实机制证明。在新结构候选不再有旧 owner 时，依据 §16.7 使用同一支持域的独立 coherent A1/B 构建及当前 actual consumer qualification；必要验证工具迁移必须跟随实际源码，保持一次合法集中 P，不为短期第29个试验再次实现已退休 flag。

---

## 16.11 首次可直接施工的任务包（合并进 W0–W7，无新增产品阶段）

| ID | 实际工作 | 完成信息与继续条件 |
|---|---|---|
| BOOT-01 | 明确实际授权/治理冲突；真实 HEAD/dirtyHash/owner/入口、旧原件/设备可用性 | 记录一次合法 scope，按真实授权修订重复时序，保留原产品门；结构检查不证明 C |
| BOOT-02 | 当前 W0 真实基线、安全准入与必要单场景失败观察；预先形成 Cost Card | 得到源证据、首要实际风险、实际范围；缺证不假造，继续非依赖工作 |
| T-CMU1 | 当前 shared transport 的实际体积/边界/路径/资格与生命周期（先实证首根因） | 实际映射、真实每个受影响 producer/consumer、ABI/layout、必要独立风险反例；未完整消费者时不跑正式自然 C |
| T-CMU2 | 现有光学结果状态/实际消费者、GI provisional、焦散、玻璃/透明资格与诊断布局 | 实际需求及终态可归因，真实 W1/W2 consumer 接线，旧诊断不会误读 |
| T-CMU3 | 全 Transport 估计器、贡献归属与真实验证工具迁移；完整候选 | CUTOVER_READY，统一实际 producer→consumer→retire，原子完整替换，普通 smoke |
| T-FINAL | 当前完整 T-C1/C2/C3/C4；建立/复用 RenderRef A1，必要 P/X | 原自然镜头及实际证据、全 product 法定资格；合法 A/B 普通净胜；真阻断记录，不提前签 |
| E-CMU4/E-CMU5 | 既有 FramePlan/资源/调度、光学时域与 HDR 的完整产品迁移 | 按原阶段依赖；合法 B 候选才集中 E C/P/X |
| W6/W7 | 有证价值的高上限候选与 Integration | 原所有产品合同、完整自然动态、跨设备、真实普通整帧和极限挑战 |

这些 ID 是对现有 W0–W7 的实际执行细化，不另注册为一组强制产品阶段。T-CMU1/2/3 若 consumer 语义相互依赖，作为一个完整 CMU 联合切换；不能分别切换后强行要求整机场景每次通过。独立风险参考、实际 proof reader、成本归因可并行；同一生产 owner、ABI、交叠源码和 GPU 必须协调。保持唯一主线和实际原件。

### 施工时应停止添加新文档

v1.3 已足够用于授权后的实装启动。现场 Agent 依据实际源、设备及首根因更新**原有工程权威文件、明确的实际迁移 ledger/证据入口和真实收据**，不再创建 v1.4/v1.5 类型的无限战略文件，除非真实新证据要求改变架构/硬合同。先解决 §16.1 的一次治理协同，然后实施而不是持续讨论。

### 可复制开工循环

~~~text
1. 实际授权、Git/sourceIdentity、owner/输入/工具核对。
2. 一次解决已知施工规则冲突；保留原物理及正式验收。
3. 优先取得可复用的真实 W0 证据与必要风险/工作量数据。
4. 从首个真实根因确定完整 CMU、稳定 seam、ABI/读者/消费者，
   保护旧 source 与已有合法证据。
5. 依据 §16.4-9 连续建设全部必要 producer→consumer→retire，
   不另造已有机制、不跑半完成整机验收。
6. 结构就绪，完整本地候选切换；真实 smallest smoke；
   集中对应正式 C，然后合法 P/X。
7. 限定 failure root 修复和必要回归；不是每个小编辑重新全量验收。
8. 继续已经授权、正式前置已满足的下一产品。
9. 后续完整产品及集成阶段集中物理/动态/性能；用实际工作和
   真实 Pareto 收益淘汰候选或重构，不以历史/理论承诺签产品。
~~~

独立开源实现依然是复杂机制优先路线。首先查既有 donor、原论文与当前 production 是否确实需要替换，避免已实现机制改名重做；忠实移植成熟算法，验证真实适用域及成本。确实没有合适开放实现时才根据独立物理合同完整实现。

本章引用的实际源码行和工具是决策锚点；现场若已发生变化，以真实最新源码、实际消费及合法原件为事实，调整实现范围，不以过期行号机械重写。最终以 EEngine 自身的物理品质、现代化与真实硬件性能目标决定方向。

---

## 最终决议建议

**应当进行核心产品边界重构。应当先解决自然光运输真实身份、失败语义和贡献闭环，再重构执行组织，最后通过同品质真实性能证据引入高上限求解器。**

EEngine 不需要更多未经证明的复杂架构；需要的是同一真实场景产生同一组物理事实，真实工作只执行必要部分，并可以从任何结果追溯到合法 source、求解、直接 consumer 和正确退休。按 v1.3 具体开工和迁移规格，先一次明确治理授权与当前实际证据，建立源级真实 CMU/ABI、物理和资源合同及必要收益上界，连续集中实装全部必要 producer/consumer/生命周期，源闭合后一次性切换真实候选，并用实际新产品 C 与合法 RenderRef A1/B 进行集中原验收；仅保留有判别力的早期风险点测，不以无限混合链测试或旧工具内部路线拖延重构。让架构为真实结果服务，技术机制由证据决定。

本文件创建于工程之外，未修改 EEngine 生产源码、正式 ABI、验收规范、历史资料、分支、提交或远程仓库。
