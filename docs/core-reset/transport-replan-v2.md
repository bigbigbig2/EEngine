---
id: transport-replan-v2
state: current
status: source-migration
stage: TRANSPORT
implementationStarted: true
verifies:
  files:
    - docs/core-reset/plan.json
    - docs/core-reset/issues.json
    - engine/src/gpu/GpuVramGovernor.ts
    - engine/src/render/gi/SecondaryTransport.ts
    - engine/src/render/gi/ForwardIncident.ts
    - engine/src/render/gi/GiSceneMaterials.ts
    - engine/src/render/WorldSceneQuery.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
    - engine/src/render/lighting/RefractiveCausticsPass.ts
    - engine/src/render/program/StartupOpticalReceipt.ts
    - engine/src/render/gi/GiSceneLease.ts
    - engine/src/shaders/authored_sphere_sample.ts
    - engine/src/shaders/light_attenuation.ts
    - engine/tests/oracle/p1-refl-hit-light-gpu.mjs
    - engine/tests/oracle/transport-product-proof-gpu.mjs
    - tools/diagnostics/lib/transport-proof.mjs
    - tools/diagnostics/short-bench.mjs
---

# Transport × Execution/Temporal 联合生产迁移 · 唯一现役施工细则

> 2026-12-28（UTC+08）用户认可《联合生产架构》并要求文档/治理准备。v1.3 继续作为真实物理与技术依据，原 [PRODUCT](../PRODUCT.md)、[ARCHITECTURE](../ARCHITECTURE.md)、[VALIDATION](../VALIDATION.md)、[plan](plan.json) 的全部产品硬合同和正式 T→E→I 准出依赖不变。停止旧 W3→W4→W5 分开实现、分开切换与整机测试的流水工序；将相交源码、生产求解器、GPU 执行和信号重建组成**一个完整因果迁移单元**。用户已明确“行，开工吧”，本轮联合实现进入 SOURCE_MIGRATION；准备与开工不代表 C/P/X 签发。

## 1. 决策证据与新目标

用户目标是接近原生独立参考的现代 AAA 观感、通用 WebGPU、资源可扩展、逼近设备有效执行极限；**不要求每一帧每个接收点运行最昂贵独立精确路径**。允许源闭合、真实误差/可见性/概率支持和失效资格可证的近似、复用与重建；不得隐性删光、降画质、缩分辨率或延迟/伪造动态响应。当前结果不足，架构优化的实际收益由完整新候选测量，旧帧时仅用于诊断而非线性外推。

- 真实源 `GiSceneMaterials.ts:196–197` 的场景级 `some(secondaryExtended/Dielectric)` 与 `SecondaryTransport.currentProfile/encode` 使普通任务进入复杂 profile；普通 64B path 在介质 profile 扩至208B/304B，96B材质记录扩至192B。统一语义不等于统一状态、巨型 Shader 或昂贵求解方式。
- 真实 `SecondaryTransport.encode/service` 的固定批次×多轮 query/material/medium/visibility/seed，`GiSceneQuery.encode` 多轮续跳，以及 Reflection/Glass/Forward Incident 各自批次调用，造成大量嵌套执行。旧原生 census 18批仅3活跃，308编码波仅37活跃、157,216 primary、453,768真实弹射；88%空波不是88%可省帧时；compute pass 合并也非删除 dispatch。
- 真实 NVIDIA Nsight 原生中庭报告 `chrome_2026_12_27_23_45_30.ngfx-gputrace`（SHA `3f824c891a98d063a28a10f1a551c94c7da9af90c2c2ab67ccb44eddca036b12`），`nsight_artifact_analysis.json` SHA `4c9eb6aadc86c0d1cbff125116c34a81d86a30ab029c41595aed372efeb846f6`：GPU活跃99.81%、SM吞吐22.63%、CS Warp 活跃27.68%、register-limited launch21.05%、DRAM5.50%。Native MCP：单D3D12 queue、三次完整大提交窗口32,287 dispatch、29,843 barrier、28,632 pipeline bindings。原始 PMU有timestamp overflow，marker/shader catalog缺失，具体寄存器数、spill、精确shader归因为 UNKNOWN。原始 `.local/validation/core-reset-goal-attack-2026-12-27/nsight-native-2026-12-27/`；1350MHz Nsight 与1935MHz普通帧严格分开。稳定实际运行GPU采样连续100%；加载/捕获传输暂停时低占用不冒称稳态。
- 结论：修复统一语义被误组织为全局复杂 Profile 和逐路径昂贵计算的问题，真正减少生产工作及无效计算，提高有效并行度。局部几何/光源负候选已止损，不再以小局部毫秒收益、测试数、pass数或旧整帧倍数指挥施工。硬件事实按真实因果支持指导架构，可选机制的收益不得预报为成绩。

## 2. 唯一目标生产链与所有权

```text
Scene / VG / CWBVH8 / Native / Light / Medium facts
    -> actual visible receiver & optical demand / signal plan
    -> compact hit and typed event qualification
    -> dense ordinary fused | coherent directional | rare exact/medium
    -> incident & unique contribution estimation / current qualified samples
    -> valid per-lobe optical history / necessary current re-evaluation
    -> high-quality spatial and temporal reconstruction -> unique HDR
```

- 保留并复用已证 VG/CWBVH8 源、几何身份和页资格、Native graph/材质/纹理、LightDatabase、FrameGraph/GPUCommandContext、资源与退休机制。Scene Publication 是事实 owner；各真实签名结果的 producer 唯一，Renderer 只作组合根。保留 authored 闭包、单位、实际方向、PDF、时间/空间支持、真实身份及 generation；未知/未决不成为黑、miss或天空；采样不能隐性截断正贡献。
- **参考≠日常生产**：完整精确参考用于物理真值/归因，复杂合法事件保留必要精确局部 fallback；其存在不强迫普通事件运行完整昂贵路径。已有可用精确算法复用，无需另造整套参考 renderer 或常驻双 owner。未经证明的近似不得冒充精确，允许有证合理近似，按实际动态和质量验证。
- 最小热数据按当前消费者设计：RayRequest/HIT compact facts、真实事件状态、方向/贡献/支持、必要光学历史；这些名称是逻辑职责而非强制新增通用 CPU/GPU ABI 或全屏大 ledger。介质/褶合、源高度导数、特殊闭包按实际事件/引用独立扩展，普通域不依据场景全局 `.some` 升级。真实边界、winding、等距、缺页、Alpha、WPO、材质及源影像闭环保持。
- GPU 执行按实际任务域、相干性和活跃 frontier 安排；普通密集低状态路径融合，稀有复杂任务独立有界队列。不能无证复活全局排序/压紧等净亏路线；避免每个屏幕容量 chunk 独立编排多轮复杂求解。WebGPU 无 GPU 任意提交、同帧 CPU 读回或跨工作组全局同步；允许实际 indirect、局部相干处理、有限服务与正确续跳，全部容量/溢出/未决按真实支持处理。无合法重建或精确支持时，不以预算制造丢弃。
- 所有真实资源、同时活跃的 owner/old-new overlap/retiring/feedback/峰值预先预约后创建。动态能力、PSO与同代引用合法才执行；`pending`/`unsupported`区分，不通过变大固定上限、降质量或无界全局状态逃避。

## 3. 一个联合迁移，四个并行工作域（不是四次独立切换）

以真实调用链为边界分配非重叠写域。一位集成 owner 管共享 ABI/布局、`SecondaryTransport`、`FrameProgramLowering`、`RendererCore` 的实际交叠；其它作者不得覆盖未提交改动。每域交付源码和直接消费者完整闭环，不能独立上生产或另开 GPU 自然整帧。

| 实装域 | 必需职责和源码锚点 | 必须完成的相交接线 |
|---|---|---|
| A · 紧凑真实查询 / 材质状态 | `WorldSceneQuery`、`GiSceneQuery`、`GiExactTrace`、`GiSceneMaterials`、`gi_scene_query`、`gi_cwbvh8`；区分通用最小命中与实际扩展属性，已证真实 owner/geometry identity 和资源准入 | 所有 ForwardIncident/GI、Reflection、Glass、Sun/Local shadow 消费同一实际 hit/coverage/source identity；真实较近/等距/缺页/复杂路径补查 |
| B · 异构执行器 | `SecondaryTransport`、`gi_forward_incident`、`gi_forward_secondary`、`GiDynamicLocalShadow`；按物理事件专用化，普通热路径无无关介质/闭包/维护，局部相干 work、实际 frontier/有界复杂队列，消除逐chunk×固定重链 | `ForwardIncident`、`GiSourceExactFallback`、`HybridReflectionsRuntime`、`GlassSecondaryTransport` 等全部直接调用共同迁移；当前 source/medium/visibility、RNG/depth/overflow/retire 闭合 |
| C · 实际光学求解与信号 | `GiScreenProbes`、`GiSurfaceCache`、`ForwardIncident`、`HybridReflectionsRuntime`、`GlassSecondaryTransport`、`SolidGlassRefractionPass`、相关 Native shader；有方向/支持的入射、真实路径对应、光学瓣与有效重建决定实际 new sampling，复杂介质有独立精确能力 | 真实材质/光源/遮挡/光学事件资格、各 lobe PDF/权重、actual motion/hit-distance/epoch 真实信号；稀疏样本与复用对动态首露、遮挡、灭灯、介质有效，不把窄静态证明扩展为通用 |
| D · 直接可见性/整机消费与重建 | `SunShadowPass`、`LocalVsmPass`、`OpaqueDeferredLightingPass`、`RefractiveCausticsPass`、`FrameProgramLowering`、`NativeTaaRuntime`、`RendererCore`；真实需求、复用支持、消除重复分类/材质/可见性/信号合成，唯一线性 HDR | 源直接可见性与 GI/光泽/透射/雾/OIT/焦散唯一计能，真实当帧身份/变化/资格和必要恢复；原产品及关闭态行为保持。总集成 owner 核查实际拓扑及生命周期 |

成熟机制优先从真实公开工程/原论文理解并做许可、标准能力和适用域审查，不凭论文倍率或 GPU 型号选用。可复用现有实现则不改名重造：参考 [Wavefront](https://research.nvidia.com/publication/2013-07_megakernels-considered-harmful-wavefront-path-tracing-gpus)、[ReSTIR GI](https://research.nvidia.com/publication/2021-06_restir-gi-path-resampling-real-time-path-tracing)、[GRIS](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/index.html)、[CRIS](https://research.nvidia.com/labs/rtr/publication/kettunen2023conditional/)、[NRD](https://github.com/NVIDIA-RTX/NRD)。对未知大机制只取有实际支持的精华；不强制一套 DXR 算法搬入 WebGPU，不重新增加无界 cache、排序或神经/大框架。可选路线有证负收益应退役，必要物理能力不降级。

## 4. 保留原五个物理域及全部正式合同

- **Admission/Current Qualification**：同 scene/device/view/command 的真实 source/material/query/PSO/owner generation、预算/预约、在途 retired 及失败恢复。已有合法 readiness 按实际影响复用；修改对应链才必要补证。
- **Opaque Surface/Direct Incident**：真实独立闭包、全部光源身份/方向/单位/PDF/visibility，弱灯与复杂发射真实贡献，AO/NEE/BSDF/emission/MIS 唯一归属；代表真实自然场景及原正负例。
- **Opaque GI Incident**：真实正入射、known-zero 与 pending 区分；不将展示补洞当正式方向入射，原白炉 ±3% 均值/8% 尾部、开闭炉、跨墙高对比、源高度、强动态响应与全部原物理合同保留。允许有证缓存/重建，不强迫逐像素 exact 作为默认算法。
- **Secondary Optical**：保留原 Reflection & Alpha、Glass & Medium、Transparent GI & OIT 全部物理义务；真实近/远、alpha、真实介质身份/边界/初始占据、TIR/Beer/RGB、方向发光、有序交点、连续瓣、多层透明及容量未决。禁止用厚度代理/中心光线/固定opacity/黑或旧历史假签。动态信号估计与真实资格在同一候选完成。
- **Natural Integration / T-FINAL + E**：真实源/直接终端消费、独立 Blender B、自然图像和真实动态，T-C1..4 / T-P1 / T-X1..3 和 E-C1..4 / E-P1 / E-X1..2 完整保留。T 与 E 的实现交叠联合，正式签发仍 T→E；I 在 E 真准出后按原合同；不凭局部结果、缺合法 A1 或重叠收益之和放宽 P。

## 5. 完整施工及一次切换纪律

**开工准备：** 已核实际 HEAD `4c1a4d180f000ed1c57a20ce236ed1b2c9d062c4`、主工作区、近目录 AGENTS、原 34 dirty 与未跟踪（原所有内容 byte hash 归档，GPU 锁/暂存空）。原全部文档与源码的 snapshot `.local/validation/core-reset-joint-cutover-preparation-2026-12-28/before-snapshot.json` SHA `7f67e52a4d10d1487b0076cf01105f7133cfbc46dafca78cb3048803db3bbb78`，原二进制 patch + 原文件保全；之前 W5 光学重连未完成，不激活/不再跑旧局部 fixture，按联合迁移决策复用有价值物理构件，废旧候选隔离且原件保留。准备阶段未改生产源码、未运行 GPU、未提交。已重新核 HEAD/dirty/owner/锁，现用户明确授权开工；进行完整源迁移，继续保护既有内容，禁止重复历史审计和混合整帧。

1. **SOURCE_MIGRATION**：确定上述实际落地 seam、任务/结果/物理信号与资源/诊断布局，然后连续完成四域完整源码。必要独立源/数值审查、typecheck、具名 CPU/ABI 风险验证合并进行；不因每个文件未连接而保持旧架构“能跑”。禁止新旧混合生产链整帧 GPU、自然 C 或性能 A/B。临时实现不暴露给用户为生产默认，不停下来调阈值。
2. **CUTOVER_READY（源码事实，不是新验收门）**：列全实际 producer→CPU/WGSL 布局→真实消费者→资源释放及相应诊断读者；全部源链真正连接，真实事件与容量/PSO/错误状态、旧历史失效、最终HDR唯一归属具备；没有旧全帧 fallback/重复 owner、失效 A/B adapter、无用候选 PSO/表/绑定。工具绑定旧内部路线时迁移真观测而非复活旧架构。独立精确参考、复杂事件合法局部 fallback 与原件不删除。仅后一过渡才组织生产 GPU。
3. **一次 `CANDIDATE_ACTIVE` 切换**：在保护其他 owner 的同一活动主线完整切换，一次构建/最小生产 smoke；实际新路径、正确输入、全效果和完整资源消费可识别。失败按同一个真实根因集中修复完整相关链，不为维持旧混合链继续测试。未经授权不提交/推送、不改公共 ABI 或 C/P/X。
4. **集中真实闭环**：同一完整候选按 [VALIDATION](../VALIDATION.md) 的原真实物理、画质/动态、生命周期、T/P/E 独立成本取得必要原件。先真 C 与合法最小正确 A1（旧有缺陷 A0 只作归因），再实际普通同品质 A1/B、A/A 噪声与原严格 P；共用有效原件，但不能因此合并或跨级签发产品。T→E→I 按原 stage 合同正式裁决；Integration 跨设备/全栈仍依实际授权和原依赖。

### 验证触发与施工止损

| 时点 | 允许的工作 | 不做 |
|---|---|---|
| 准备与连续源迁移 | L0 源码、独立数值/概率测度、必要 schema/layout、连贯批次 typecheck/具名 CPU | 禁止每文件启动 GPU 或整机性能对账 |
| 极少数高风险机制 | L0 无法判定且可能造成重大返工才做已有具名独立 L1，授权/全机锁、最小夹具、实际激活和正负控 | 不运行混合生产源/自然整帧，不扩展样本为门槛工程 |
| 完整候选一次切换 | 一次最小 smoke + 集中 L2：实际物理、同源自然动态、普通净成本、资源/峰值；Nsight 诊断独立、注明工具支持 | 不将 PMU 插桩帧、占用率、旧版本毫秒或局部 scope 当普通 P |
| 正式总装 | 原 I 合同与用户授权下 L3 | 不提前启动全设备/全仓矩阵 |

使用既有工具与证据入口，不再建第二套测试/资格平台。约30分钟无新增可靠证据停止该重复诊断，两个独立假设证伪立即换设计，不盲扫参数；这不意味着未实现完整新链必须回退。候选先按真实支持/消除哪些工作/额外成本判断，而非旧帧时乘除预测新架构；真正高价值且可实现的完整机制可大胆做。当前合同内普通技术裁决自主推进；用户要求暂停、实际外部阻断、不可避免的公共 ABI/正式合同改变才停请示。

## 6. 历史证据与既往决策（不参与本轮派工）

为消除现役文档中的旧次序、旧“下一步”、局部结论和新计划交错，原施工细则及全部原有 W3/W4/W5 成果/红证据完整保存到 [旧 Transport 执行与 Cost Card 原文](../history/core-reset-2026-12-28/transport-before-joint.md)，原 [MASTER](../history/core-reset-2026-12-28/MASTER-before-joint.md) 同时归档，仅变更 frontmatter `state: history`，原正文一字不改。准确原文件字节及 SHA 在准备快照；原机器证据、实际 GPU/参考原件与所有失败继续保留。历史文档不授予当前施工或准出资格。

## 7. 逐瓣稀疏统计生产架构裁决（2026-12-28，未准出）

现役联合精确基础保留；世界 directional chart 和遍历前局部全源/当前屏幕端点候选均由真实原生净负证据退役，不能再作为普通路径投资。最新失败 `quick-1798409212031.json`：两域真实启用而普通帧 1071.856ms、Shared 939.907ms；局部查询虽删除 Glass 48118/255937 和 Reflection 2110/110846 个真实世界续跳查询，实际活跃总光路未大减，屏幕重建各仅2条。禁止按旧 ms 或 ray 比例外推新方案；失败源、GPU小夹具、画质和工作原件保留，线上已恢复，正式 T/E/I 仍未准出。

零 GPU 的既有严格原始帧离线诊断 `retired-optical-source/sparse-signal-mask-diagnostic.json`：四个固定1/4采样相位，实际 Glass 96380 个 mask 像素中，未采样像素在4px 有同mask样本的比例99.994–100%；全 SSSR 输出306094像素为99.805–99.824%。但仅用同mask相邻RGB的NRMSE分别0.987–1.069与0.508–0.515。前者只给空间几何支持的乐观上界，后者证明绝不能靠一次插值/最终HDR模糊；没有逐瓣、动态、真实源资格就不能推出有效稀疏覆盖或性能。原件SHA256 `f2c114f4674080a9e7300317441cf3a7741dacc988a7f45b6486ac21828434bc`。

**新产品而非另一个局部候选：Current Optical Signal → Actual Sample Frontier → Per-lobe Reconstruction → One Physical Composite。** 目标切换普通生产估计的基本单位：真实当前表面+逐瓣独立样本，而非先对每个像素完整软件追踪再尝试去重。

1. **真实当前接收面产品**：在 `native_transparency.ts` 的当前 raster winner 处扩充私有 projected Native graph/光学闭包发布（目前 `rgba32uint` 实际只有 Nsh/Ngeom/winner key，不含 baseColor 或 roughness，不能从旧注释猜）。复用真实插值 vertexColor、纹理、normal/height、原始 IOR/传输/tint/roughness/吸收、真实独立闭包与 source generation；共用 Native 世界源的物理表达，不重写 authored 源。Opaque 复用现有 MRT/closure，不新增第二套材料 owner。普通 raster 主表面是当前生产光学输入；不再为每个普通像素进行重复的 World primary 验证。真实 unsupported/复杂/不完整当前源先全解；独立 dense exact 参考仍完整源/BVH/材质路径。此处不把 raster winner 宣称为 bitwise 世界最近交点，原 C 的物理及可见边界仍验证。
2. **实际逐瓣独立抽样（不是混合标签）**：当前 `dielectric_sample` 选择 diffuse / GGX 微面 / Fresnel R/T / coat mixture，`q.pdf` 是全混合 PDF，`q.transmitted=false` 兼含 diffuse+specular。因此现 6-bank optical guide 不能当逐瓣终值，禁止按抽中proposal标签全额划分 RGB、把 q.pdf 当瓣选择概率，或对 final-local 做非负clip。真 R/T/D/coat 各自条件提案 q_j：真实 cosine 或当前 GGX NDF（换VNDF必须同时换 PDF），折射真实 Jacobian；TIR/无支持为真实零事件而非重抽；delta 离散质量和 continuous density 不混。外层像素/瓣选择概率 π>0 单独记录、与生产样本独立。实际 conditional 样本 Y_j=f_j cos L/q_j（已有 eval.value 含 cos，不再乘）；审计 HT 为 I_jY_j/π_j，若另有接收点稀疏选择 s 则除 s；显示重建对条件样本及真实sample mass/moments估计，不能再次补偿概率或把未抽样当零。混合闭包如要保持同一实测方向，应按实际 f_j/p_mix 拆贡献，不能按 sampler 标签猜。原有局部 A、发光/NEE、介质前缀与 signed RR 控制独立归属，防止每瓣重复direct或负残差被clip。
3. **GPU 实际任务调度**：从当前 receiver 的真实每瓣贡献、动态变化、边界/粗糙度/方差/历史支持生成一份 compact actual demand；固定独立正支持棋盘/分层序列仅作为基础，不是所有2×2相等的 pilot；未知镜面/复杂传输、材质变化/遮挡显隐或当前支持不足直接进入真实 full sample/repair。复用 `GlassReceiverBatchLease`、现 `SecondaryTransport` 稳定 PathID、typed event、Native material packets 和当前物理NEE/Beer/RR/medium solver，只给已选真实采样/修复任务执行 World 长链；无需承诺所有玻璃可降至1/4。按有效当前需求、GPU indirect、真实 governor admission；无资源或全新当前需求仍原完整同帧 fallback，不允许CPU readback调度、pending、缺失 lobe 或固定前缀。若后置独立误差证据失败且走原完整混合解，其结果整体替换该像素候选，不能加已完成的局部瓣；同帧直接消费完整输出。
4. **独立逐瓣源和运动信号**：每真实样本保存轻量 receiver+terminal actual source IDs/lifetime/generation/current material revision、光学界面、方向/measure/PDF、端点 local coordinate/normal/hit distance、scene-linear RGB及样本统计；当前 `GI_OPTICAL_SAMPLE` 端点/实际 source 变换与 `sssr_temporal` base/coat 管理只作为实现基础。需要真正按瓣保存 R/T 的有效重建对应，局部反射平面用真实 current/previous receiver plane 与 transformed endpoint 的镜像映射（normal用inverse-transpose），连续近平行折射用真实入/出界面与当前源的运动/光学映射或 differential；任意曲面/多反弹/复杂路径不能伪造 mirror MV。没有可支持对应就增加真实 fresh/repair。使用物理 demodulation/remodulation 保留 authored 高频颜色/法线，每瓣统计重建、色彩/方差/反应性与原始独立采样清楚分层。不以合成后单一 HDR MV 处理混合光学；合成后 NativeTAA 只接合格的唯一dominant或已逐瓣时域聚合标志，禁止二次错误历史。
5. **真实动态更新边界**：现 `GpuScene.changesSince(rev,command)` 和 `GeometryQueryInstanceSnapshot.opticalChangesSince` 的真实 old/new AABB/物理slot变化、Native material publication 每slot实际 valueRevision、LightDatabase实际 value/topology revision 是输入；当前仅全灯源revision，缺每灯真实稳定identity至旧/新影响域的journal，应与光源producer一次性接通。dirty source/receiver/interface/endpoint传播至实际tile/lobe，非对每像素做全源路径证明；任何不完整源或真实未知遮挡必须修复。间接光发生不受局部范围界定的全局变化时真实受影响的历史重估/刷新，不能因为端点未动就宣称辐射未变，也不无条件每帧清历史。动态显隐、急停、同数换灯/材质、移动透明介质、high-frequency mirror/roughness/TIR全保持原合同。当前历史是概率/显示估计而非真实当帧独立观察，用 w/状态严格区分；raw无偏统计估计与有明确支持的视觉重建不是同一产品。
6. **参考与验收**：现完整混合世界求解作为独立 dense 参考、严谨首次有效物理帧及真实同帧高频/未知修复。原 T-C1..4/E-C 等独立真值、白炉、能量/概率、场景最差区域、动态质量及 T-P/E-P 净胜、T→E→I 准出、12.4ms挑战目标不变。参考独立种子；小机制先证明π/q/零事件与独立积分，完整生产闭环一次验证，实际**新增+修复**总干路/活跃 depth 工作、GPU资源和整帧是真实P。不允许把 display reconstruction 的统计偏差冒充 unbiased transport estimator，也不允许把显示补洞冒充真实物理观察。若一个真实高频动态域缺乏时空支持，最坏情况仍需完整当前采样；要求任意动态高频像素都逐帧精确且无采样信息却保证有限固定低成本，从信息上不可同时保证。原合同允许物理支持下的可验证视觉近似，因此不改目标，不承诺所有设备/任意场景在同一固定ms内等价。

**当前施工裁决**：由于已有严格原件缺真实逐瓣光学 receiver/endpoint/moment 和动态支持的可核实分布，不能把上述乐观 mask 变成普遍1/4率资格；不在用户离线时继续低覆盖GPU候选。下一次唯一高价值源码切换应从真实 Native receiver/conditional sampler/逐瓣重建联合产品开工，独立参考和当前数据输出一起接通。优先在既有严格端点数据上取得零额外光路的真实逐瓣/当前 source 观察，再决定真实高频/动态的稀疏支持与修复比例；不得再次以宽泛同mask或同slot假设盲目新建cache。新的代码、验证和产品净胜未完成前仍为 SOURCE_MIGRATION、未经准出。

参考成熟机制：AMD [FidelityFX Classifier](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/classifier/) / [SSSR](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/stochastic-screen-space-reflections/) / [Denoiser](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/denoiser/) 的真实反馈稀疏任务和镜面视差重建；NVIDIA [NRD](https://github.com/NVIDIA-RTX/NRD) 的分信号、实际 hit distance/概率瓣和 demodulation（其文档明确非原生完整透明介质denoiser，不能直接拿来签Glass）；[GRIS/ReSTIR PT](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/index.html) 的相关样本、实际分布及转换权重；[SVGF](https://research.nvidia.com/labs/rtr/publication/schied2017spatiotemporal/) 的真实时域统计与方差重建。借鉴机制而非硬件RT帧数或默认Lumen降档比较；无承诺的GPU吞吐外推。


## 8. 科学裁决：完整随机观察、低频残差与独立显示

§7 的逐瓣条件采样不是错误；把所有瓣的显示统计齐备当成本帧物理样本完成条件是错误。真实原生 A/B 271.657→336.686ms，95k 真实局部源约98%，却97.77% 再次完整 mixed solve；多次真实工作量相加，拆散原因。此前 33 个退役候选源和17份原件锁定，不再运行该候选。真实缺页/实例/预算为0；当前 raster fallback 1905 和1个真未决的细粒度原因未采到；94,273 是重建失败聚合，不能虚构分布。旧方案先求条件样本再检查所有瓣、独立 pilot 和方差，决策已晚于要跳过的工作。

**完整物理 Raw**：`I=A+Σ E[Y_j]`。在当前真实闭包上选择具有完整正支持的 j（实际整数 bins 及 `p_j`），真实条件分布 `q_j` 保留反射/透射/TIR/coat/漫反射与混合权，使用 `A+Y_j/p_j` 仅消费一次。前帧真实独立样本的二阶矩可改变下一帧 p，不读取当前样本决定自身概率。复杂、delta、真实未知允许严格物理路径，不用历史代替源。不因缺某瓣或高方差再运行 mixed solve。真实未决与显示可接受程度是独立产品。原始场景线性 Raw 另行保留；分瓣 display 是有误差的、显式可统计验证的产品，不等同于原始物理样本；部分瓣 display 使用 `Raw + ΣP_j − P_selected/p_selected`：每个 P_j 仅由已验证前帧旧矩或最多8个排除自己的独立当前邻居生成，缺某瓣设P_j=0；选择与当前自身采样独立，部分预测的额外项期望即零，不要求全部齐备。真实不匹配或统计不合格仅丢该P_j；全无预测/表示失败则独立 Raw 不变。非线性表示fallback之后不声称 display 完全无偏；正式画质仍须实测。同一 HDR owner 合成一次。

**共享低频尾**：GI/Reflection/Glass 的普通当前真实散射事件读取已有 GiSurfaceCache 独立已观测的 source incident 支持，不增加物理 chart/cert/cache producer。若真实 current command/lease/dirty/观测及光学低频 support 不成立，原始 RR；C 仅作预测，独立 B~p，`E[C+B(Y−C)/p]=E[Y]`，实际尾生存除以同一 p。当前非负累积路径容器使用已知非负 A 约束 `p>=maxRGB(C/(A+C))`（保证 survivor `A−C(1−p)/p` 不负），并需 p 小于原 RR 才启用；不是对负结果裁剪，也不能将任意 signed residual 的潜在工作节省当已有成绩。实际自然预测接纳、二阶矩、尾路径减少和成本仍待集中证据。

**源码组织**：真实 Native raster 当前 closure 与深度 winner 同写，显式选中光学世界 fallback；仅一次真实接收者 frontier/当前样本，统一 shared continuation 的真实普通事件预测；Glass 原始积分与独立逐瓣重建合成，Reflection 复用既有完整混合原始样本，再以真实当前 endpoint/history 约束；不重新建立高覆盖的名义证书。真实世界查询、Alpha/缺页、复杂 medium 与原始物理参考保留不变。源码候选通过原有 capture-only private 开关隔离，当前未取得实际性能/质量证据，不能设置默认；无公开 ABI 或正式 C/P/X 变更。源码、具名 CPU/Naga 后仅执行已授权96×64 L1；原始物理/显示、真实路径数均单独证据，不将机理正证当完整C。只有经新的完整链与实际质量/净成本证据才有正常生产迁移裁决。12.4ms 是既有挑战，不是可从局部成本比例预测的成功指标。


**中间 L1 红原件（后续真实根因及修正见§9）**：第一次夹具错误将连续 .004 材质当世界fallback；旧显示gate .009 已不再控制Native当前物理源。保留失败原件；只纠正同一夹具为真正 authored delta（真实源表无对应连续记录）。第二次真实1710接收者、一次实际求解，Native1178/选中World532，overflow0；严格完成态实测3729实际路径（另有严格早帧2未决），候选3750，未作性能计时。独立Raw1706完成、4未知、上游provisional0；实际A+Y/p全部已完成逐样本误差0，R/T/D实际70/1582/54；882实际显示改值、全为首次无历史的部分瓣支持，未重复物理路径。这是有用的真实机理正证，但候选最后tail0仍有4物理未决，不能签完整L1；1-wave故意服务债负例尚未执行。实际先前严格源也出现过2未决，不能把不同随机相位的2/0/4当已定位的新算法错误。原件无逐lane seed原因或guide/path状态，明确未知；已准备后续读取原有诊断状态的具名oracle，不再跑GPU猜原因。不启动自然A/B；原正式T/E/I不变。


## 9. 自然反证与恢复现役（§8候选退役）

真实L1补因果：固定原phase169复现4未决，strict早phase122亦2个；六个实际seed reason12（共同物理介质interface），5个实际Lambert方向可独立f32重放且反向命中开放 authored delta 内部（裕度0.024–0.179m），另1 glossy近似也命中。开放真实体接口非glTF thin，背面无medium stack正确未决，不能修改物理门。保留这个真实负例，正槽改真实0.08m封闭盒，原合同不变；真实L1原件 `l1-observation-r5-closed-positive.json` SHA256 `eeffb8fa5660844807a3977aeefcaeafc71d275e2efc070f81e98105b45fcd69`：1710/1710完整，实际Native1178/World532，一次物理求解，Raw逐样本误差0、887部分瓣显示，实际1-wave未决负例667 survivors/667 Raw未知/667 pending。此是明确机理正证，不是自然成绩。

唯一完整原生1080p同场景A/B（8+8普通帧，后窗独立工作/原始信号；非P）：A270.020800ms，B276.075148ms，净亏6.054348ms，Shared136.160964→145.730812；实际GPU GTX1650Ti，A SM1920/B1935MHz，mem6000，无预算压力，B current额外208,199,536B。实际路径A549798→B547973（−0.33%），Glass352771→351018，Reflection192102→192615，GI source4925→4340，4批68波没变。B局部Native94663/96375，World1712；独立Raw96375完整、0未知/0上游provisional/0非有限；33389实际部分瓣显示改值；residual所有普通8/8激活但无实质实际路径减量。A完整Glass96380、Reflection82075，B reflection1 pending；两臂104/104资产无缺页，A GI gap1、caustics60未决，B GI gap0、caustics51未决，GI exact fractional仍pending，B Glass display provisional。同mask Glass physical composite NRMSE3.234、均值比2.621，preTAA NRMSE1.435，不同实际随机相位，虽非正式C仍是重大品质负证。真实报告 `quick-1798415189079.json` SHA256 `7068c81c82fb69dec99b0941d5b8590c3c30724c1e4761980fe39e1c5cb603af`，独立.raw与图像全保全。

裁决：§8候选虽有数学与自然真实覆盖正证，但实际核心工作不减、净亏、画质风险。退役并恢复真实有效现役，不签任何T/E/I门；不再运行同类候选。保全38份源、27原件清单 `retired-observation-source/archive.json` SHA256 `f085c22feff97a2c75dda2db948db0c61d3e6015ea32c889a3bfbf0fc33c5861`。无需重跑恢复后GPU。未来若继续，以预dispatch真实新样本密度与真正高品质动态信号重建为生产核心，独立完整物理参考、复杂高频与真实未知保留。重叠物理瓣复用同一真实方向的完整积分和真实PDF（避免独立条件选择放大方差）；目前数据无法证明任何新的生产方案可达到挑战目标，需要新方向裁决，不再以局部覆盖或反复GPU试验替代实际引擎突破。


## 10. 用户批准的 Lumen-like 生产职责回归

2026-12-28 用户确认按本方案连续完成。纠正 §7–9 将完整软件精确次级光路当作普通产品主路径的错误判断，历史实测/负例保留不重跑。参考 [Epic Lumen 技术](https://dev.epicgames.com/documentation/en-us/unreal-engine/lumen-technical-details-in-unreal-engine)、[SIGGRAPH2022](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf)、[Brixelizer GI v1.1.4 MIT](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/v1.1.4/sdk/include/FidelityFX/gpu/brixelizergi) 的真实生产机制，不照搬其质量限制。保持 v1.3 强目标、原 T/E/I 合同，不承诺无实测的帧时。

- 唯一现役 GiSurfaceCache 将其已付费的真实低频局部/间接入射、太阳可见性、RGB 方向矩和当前源/几何/动态资格在同一 geometry owner 发布；不增加独立光线或场景缓存，单只读绑定。受设备内存、真实服务成熟、时空/法线/源匹配限制；SDF 当前缺少完整源身份和薄/透明边界支持，不能据近似距离直接冒充精确命中。
- Reflection 真正当前 screen winner + 当前 Native/G-buffer closure + 共享字段，有限介质段、透明边界和实际高频/TIR/复杂/unknown 有证回退；同一物理 HDR 路径。GI 宽频普通当前真实首交点在重复求解前查该产品，保留原特殊源/Alpha/WPO/缺页真实补查。Glass 首界面使用同帧真实 Native raster closure 和实际世界缺失子队列，不恢复旧多瓣/repair 退役实现；内部真实界面、IOR/TIR/Beer、介质事件及可见性不变。
- 普通出介质世界命中消耗同一低频场和实际 closure 响应，typed terminal frontier 已完成不再发布 NEE/续跳任务；独立严格参考不绑定场，低频重建 w3 明确为近似而非 w2 精确观测，首暴露独立物理证明边界不改。真实气体段仍求解；低频 source field 尚非完整全路径 fog，必须由整体动态品质闭环裁决。
- 私有 revert.transport-lumen-field 仅为同源码完整参考对照，关闭新字段生产及全部新消费者/Native入口；不是长期另一产品。实际 C/P/X 无签发。集中验证前先完成源码/L0、实际当前绑定和真实 work count；一次相同输入的普通窗口与独立工作/质量窗口，不重复低覆盖候选或由局部计算推算帧时。


## 11. 场景广覆盖生产产品（首版证伪后的联合替换）

首版 §10 自然诊断原件 `.local/validation/short-bench/quick-1798419123369.json`：1080p 真实 GTX 1650 Ti，原链 254.572 ms / 候选 258.519 ms，实际 frontier 550372 / 549983；Reflection 只 25/82062 provisional，Glass 未绑定字段且未执行 Native 首界面。此结果明确为 RED，绝非性能突破。真实根因之一是 FrameGraph 缓存把独立参考模式捕获为整个结构生命周期常量；另有原场只覆盖旧 GI receiver、普通资格被严格首帧参考全局约束。保留原报告和身份，不靠延长收据解决。

联合新产品：真实 VG 三角形几何与当前物理源 ordinal/动态 mask 生成场景面积和世界尺度需求（不依赖相机是否见到该表面），由唯一 GiSurfaceCache 同一 birth/material/light/方向矩 solver 接收，非新增并行缓存。当前屏幕 Native 产品由同一 Deferred owner 提前生成真实局部/间接/太阳入射及归一化方向矩；唯一 HDR 仍在原最终合成。Reflection 直接当前几何命中和 Glass 真正出介质的世界命中按当前源、身份、几何/映射法线、可见性及实际响应消费；普通合格宽瓣路径完成终止，不再发 NEE/新续跳。真实高频、介质复杂、缺页/未知保留精确求解。方向重建只用于条件稳定的宽频响应，不以任意 diffuse irradiance 代替镜面 radiance；独立参考不绑定新场。生产估计不再以所有域逐样本首次精确资格作为全局前置条件，正式首暴露/C/P/X 合同未改。

状态：源码/L0 完成后待单次自然完整 A/B 集中诊断，绝不把覆盖、命中、字段绑定或单 scope 判为整帧净胜。一次真实诊断帧记录场景样本数、场发布真实有效域、Native 首界面激活证据、实际终止 PathID 与出介质见证、同一真实产品的 stale/wrong-side 拒绝以及最终 HDR；普通时窗无这些插桩。12.4 ms 原挑战目标不变，40–60 ms 亦非最终验收目标。


### 11.1 可达性裁决（未启动本候选 GPU）

源级独立审查确认：本节虽补齐实际源覆盖、早期真实入射、普通宽瓣正确消费及 Native 初始化，却仍只在昂贵的旧 Geometry/Native 首命中后终止。GiRenderer -> SurfaceCache.step 的真实 birth/recursive sample、GiScreenProbes screen miss -> canonical exact、Reflection/Glass -> Shared Secondary Transport 的每波 exact/material/medium/typed 体系仍是普通主链。因此不能从本候选预设能实现 v1.3 目标，不再消耗整场 GPU 证明一个结构性不充分方案；保留源码和全部已得 L0，不冒签或抹去历史。需以真实源面片/砖属性直接建立 scene radiance owner，普通屏幕/分层稀疏距离场主导低频查询与光谱适配，精确 CWBVH/Native/完整输运仅作实际高频/复杂/unknown 尾与独立参考；同时重新审计 Sun 普通可见性与基础每像素成本。原 T/E/I C/P/X、画质和 12.4ms 挑战保持不变。历史硬件与现场预算的可达性原件保存在本地 joint-lumen-feasibility-2026-12-28，不是 GPU 通过收据。


## 12. 实际 Transport 主链迁移诊断及结构缺口

真实原生 1080p、GTX1650Ti 同完整场景独立参考/生产各 8 帧原件 `.local/validation/short-bench/quick-1798423597651.json`（SHA256 `d7a2530c3641b2e47c1d27cc020d52ec021d7b53265ad65ed7279aba191bf898`）。普通观察 296.677572→281.280720 ms，非 P；当前远程桌面负载与正式同品质净成本未闭合。实际前向工作 549972→439908，Glass 351509→306628，Reflection 192929→128056；实际当前可见场终止 Glass 52674（真正出介质48598）、Reflection45745。Native Glass actual2042/96380，所有新增粗追/局部界面实际0；场行有效1550、新鲜378、当前真实源面积需求32517而direct birth438/2048，永不把曾占槽180736误认为有效源覆盖。两臂 opticalComplete 均未通过。单独原始质量诊断：原生2,073,600像素全finite，整幅physical composite NRMSE .17595，commonGlass 同96380像素 NRMSE1.0427、能量均值+33.69%；仅单帧统计，绝不能签正式 C 或 P。完整原件、源身份及质量 JSON：`.local/validation/joint-lumen-real-owner-2026-12-28/metric-corrected/diagnostic-index.json`。前一无有效腿的诊断未知metric故障原样保留；已以有限型 WorkFact ID 和真实 Renderer catalog 自始校验全图83处metric入口（9/9定向测试），不是算法试验。

## 13. 真正普通场主导的第二次完整因果迁移（当前源码候选）

修复共同生产职责而非放宽某个准入：复用实际 GPU TLAS 当前物理区间、真实缺失/动态源 mask 层次，正常 broad risk 与精确局部光学竞争者使用同一个投影（未知叶仍保守）；不再由无关 CPU render 证书或旧全局 CWBVH/legacy worldFallback 判整个 SDF 不可用。静态步有真实当前同命令发布，首次模式切换进入实际全域 compose；source/reflection/glass 独立当前路由只把真实欠账交精确。真实 VG source 面积参与的 birth 两流共享预算、可迁移实际旧兼容 cell，真实 direct seed 与传播观测独立分层，先定向源/实际可见性/谱系介质、再真实 SDF 传播，单独提交以规避跨 workgroup 读写；partial 层仅内部 bootstrap，普通外部只能使用完整当前物理估计。同一原 QMC 样本按实际欠债补算（已完成的样本和真实 direct 不再重复；完整原 PDF/总样本数一次合并，禁止有效子集重归一化）；真实当前 TLAS 有限根出口与严格 SDF clear-to-end 才支持太阳/天空，atlas escape 永远不是天空证书。场空间索引将几何歧义与有效辐射记录分离、已知 Native 端点使用同源低频支持。Glass 首真实 winner 复用现有齐次光栅区间证明、保持真实 Native/界面/TIR/Beer，修复局部事实。Reflection 宽瓣先真实屏幕/SDF+共享场、失败才精确，同源静态短 display history 不冒充精确 raw。正式 T/E/I/C/P/X、12.4 ms 目标及复杂路径参考不改。源码、独立 L0/Naga 后方可再次集中完整生产诊断；Sun 独立产品尚未替换。


### §13 真实证伪

GTX1650Ti 原生中庭真实8+8帧294.617176→294.279772 ms，实际路径549755→439386；广域场实际0接受、仅26/85412源支持可外部输出，12205个精确残余仅75格完成。局部玻璃实际103969次局部界面精确命中是独立正证，不等于整帧改善。Raw physical composite NRMSE .19966、同96380真实玻璃像素NRMSE1.0503，质量红，P未签。原件及161文件源身份：`.local/validation/joint-lumen-risk-owner-2026-12-28/dawn-corrected/diagnostic-index.json` SHA256 `c3a09cafb031e710a43ad3031d8104b4e85fc0d34e5f7545a17b3c804e8872be`。停用失败默认；不得用20%路径削减假冒净胜。

## 14. 真实迭代场与普通可见性联合生产迁移

从 AMD FidelityFX SDK v1.1.4（固定 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`、MIT）实际 `FfxBrixelizerGIEmitPrimaryRayRadiance/EmitIrradiance/PropagateSH` 和公开 Lumen/SMRT 职责适配现有源面片。普通 world 更新从每轮完整深路径tuple改为独立真实单边余弦采样 `E_ind=E[pi L_i]`，方向矩同一样本，独立真实 direct `D` 与实际闭包响应迭代；真实未知保持原采样债务，补查同一条，禁止已知子集归一/假黑。屏幕probe用一个已有真实射线的F32正向观测注入同源同侧的共享场，不能用时间/显示/预曝光截断 RGB 代替。低频面片插值按真实几何、材质、方向、光源代次和实际支持，不承诺逐样本路径等价。精确端点Lo、已积分全段w3估计和原w2精确参考分别携带标签，介质只积分一次。

移除失败的全屏独立Native incident 20B/px输出以及额外半GI meta；真实4×4相位主栅格直接光照经既有Mega实际源carry/Sun光谱注入同一场，复用已有winner scratch，每个真实源行仅单写；无真正local gas支持不发布，有限Air误差可由实际发光体包围和最大消光光学厚度证明低于RGB9E5一个相对量化单位。旧全屏产物不存在默认路径。普通Sun由当前VSM完整页、自适应实际太阳圆盘SMRT先解，真实Alpha/透明/薄层/缺页/接触/未知例外进入CWBVH；程序几何provisional保留。共享当前TLAS风险/真实动态场景日志由WorldSceneQuery一次拥有，Sun/GI/Reflection/Glass在同一命令消费。私有candidate.transport-brick-field选择联合新链，独立现役参考仍可执行。以上为实际源码迁移，无新自然场景渲染，T/E/I与原C/P/X未签，12.4ms挑战目标不变。

普通 Glass 首界面以同命令 Native 深度 winner 和实际源三角身份为生产事实，反投影当前米制距离、真实 winding 与面内 bary；删除每像素第二次软件 watertight 交点/同覆盖 ULP、独立区间重复证明以及未消费的射线 footprint。保留 exact leaf/source generation、完整现有材质/介质资格、真正失败的精确尾和独立参考；Raster provenance 只支持本地首界面，不冒充精确次级端点。真实接受覆盖仍须一次完整自然证据。当前独立 CPU 合计25/25、实际NVIDIA Dawn 原真实模块和新Glass差异全通过（仅编译及绑定，不发 GPU dispatch）；尚无新自然帧/正式准出。

### §14 实际证伪与保留边界

真正同机同源原生 GTX1650 Ti 1080p 8+8 普通帧 A 294.574880 → B 345.814852 ms，净亏 51.239972 ms，C/P 未签。全图 physical composite NRMSE .26067，commonGlass 95,875 像素 .67079，实际 Reflection raw .82054；普通后续路径 549,713→546,222，只减少约0.64%。Native 首界面真实96,312/96,312 成功、旧首查询0回退，是独立机制成果，非整帧净胜。真实场支撑182,681，valid5,581，outgoing3,371，真正终止仅1,580；primaryDirect.command=null/marker0 已由真实自然配置与源代码证实根因：解析高度雾启用触发全局!fog，不是GPU/PSO。SMRT触及19,722/32,398 tiles，未证明净胜。原件 `.local/validation/joint-lumen-brick-radiosity-2026-12-28/combined-source/graph-corrected/diagnostic-index.json` SHA256 `21c0ba561d60313bdb5c1969dd38d675f510db6452727ea6ef8a52cbbeafe777`。联合净亏路径不作默认，不签或删除真实红。

## 15. 真实场源所有权重构（源码施工，非准出）

旧场主体耦合不是再调门：真实VG物理source+空间+朝向使用同一实际容量的独立结构身份；正常真实source不再争用旧匿名SHaRC出生/重复self-ray，逐实际材质height资格替代全场height否决。真正已知source以完整键碰撞链获得同侧支撑，匿名SDF仍严格歧义；当前world source先独立生产，不等待ScreenProbes；纯相机temporal reset不抹掉真实世界场。单一winner scratch由当前命令/实际资源拥有，探针反注不是Native direct的准备门。

Native直接源在真实stochastic donor的4×4相位与det同像素产出稀疏16B真实光源观测：未介质RGB E、米制光源区间及真实方向；均匀reservoir保留全部正贡献源支持与真实N/PDF补偿；真实解析双层gas及有限Air LUT在稀疏场写入前一次积分，太阳使用真实无限逃逸gas并保持原Air太阳/可见性，不用camera maxOpacity。删除旧9邻域重归一化、扩大的quarter sidecar、全局!fog及发光体包围阈值。实际Native direct marker与独立间接资格，真正复杂/未知才走同一准确尾；不把AO重复消费或field radiance冒充精确世界命中。

**用户最新硬约束：任何自然整帧或全量GPU必须另有明确的新授权，当前没有。** 施工期间仅源码、数学、具名CPU/L0，以及经实际需要限定的小机制；主产品未完整严禁混合旧新链整帧。已有自动全量/退役诊断入口删除或fail-closed，详见AGENTS/VALIDATION。当前仅源码/实际命令模拟及静态证据，绝不推断性能或宣布完成。


## 16. 普通生产链源重构复核（仍未准出）

真实屏幕命中不再默认读前帧 lit：普通GI在world exact之前消费当前真实几何/源身份的场及实际有限段 S+T*Lo，不足者同帧并入唯一真实精确尾，不再重复SDF；Reflection同一实际模式取代camera aerial LUT。环境边界（authored/physical）与实际介质光照源独立选择，active gas绑定已有Fog真实physical incident context，AirDisabled由真实GPU参数决定；直接T只积分一次，不以runtime缺失换另一光源。未激活/不支持/真实未知明确待处理或同一精确尾。Native未支付的实际非零太阳不准写已知黑，只有同命令同源合格world太阳记录才能与Native local观测合成，并保留world格式。

真实场匿名空间索引原先每row每level八次原子扩张、无关hash碰撞直接污染真实cell；现同8MiB private arena的匿名与完整source索引均存每源每层一个intrusive节点，完整cell/side/source重验证，真几何歧义或链未完整才回退。单次实际空间遍历选择结构/当前/传播支持，完整且同源同侧当前出射按真实有效cell正权归一，不再重复旧匿名hash或多次插值查询。静态场source task与实际geometry revision分离，相同成员/任务批不重传；动态刚体world-space持久行仍不可直接放宽（真正当前可见与精确尾保留）。Sun实际圆盘采样先当前风险决策，真实风险尾不预付SMRT；真VSM empty-depth证不冒充缺页，真实薄/Alpha/WPO/透明仍按实际风险。

以上为源/具名CPU/WGSL静态迁移；没有任何新自然/整帧GPU，未达到真实画质/性能准出，不从源码工作量推算帧时。仍依§15用户硬约束，未经明确新授权不得启动整帧或全量GPU，原 v1.3 与 T/E/I C/P/X 不变。


## 17. 动态真实表面、有限光源与单产品支持分离（源码迁移）

同一 GiSceneSurfaceDemand/GiSurfaceCache 产品生成真实稳定三角形与重心坐标附着源，不依赖当前屏幕或旧world cell；当前真实实例变换重载位置、法线、面积并以同源键索引。动源缺失/不再当前不能在旧位置继续消费，移动引起的实际太阳/局部阴影与间接照明失效独立于持久材质身份；实际无变化的源仍用同一现有刷新策略。只在真实动态非空/资源允许时创建动态源准备银行，独立预算真实未服务以准确尾闭合。材料实际完成的同帧birth加入原update队列，真实失败保留欠账，不增加第二照明owner。Native/GI/Reflection普通动源先实际当前对应，动态风险/Alpha/WPO等真实不确定性进入原精确首交点，再尝试同一字段，不重复SDF。

普通低频共享场改用真实太阳半角与有限圆盘采样，同一所选方向及有限光谱T/真实可见性，投影E仅消费一次；Native未支付太阳保持真实world格式；同一局部光选中方向/区间保留在原sort owner的稳定尾部，不增加其他绑定；补查不重选源、更不以复杂几何风险代替真实已求的遮挡。真实太阳圆盘对应的遮挡体变化进入现有动态失效。允许已知当前材质的合格中等宽瓣使用入射场，独立匿名SDF出射仍需更宽带且真实支持，不能将irradiance混作任意方向Lo。真实合格解析有限气体段以轻内核求同一谱系源、T及散射，实际复杂或未知由原 typed heavy 求解，普通已结清不重复付费；真实路径参考不改。

当前仅TS构建、具名CPU独立数学/命令/source检查及实际生成WGSL离线Naga；无新GPU验证及自然整帧，无真实性能或品质宣称。所有原C/P/X、独立参考、12.4ms挑战及§15禁止自然/全量GPU规则仍保持。

直接光照的独立预算已落到同一实际源计划：太阳与局部光有一项未知时不再丢弃另一项已完成可见性，不重复RIS；有限选中光源的实际端点用同一数值偏置重新构造查询区间。原sorted-index前缀只存临时分路/实际方向排序，其后32B/真实最大更新槽的私有尾部记录真正选中物理样本及实际查询区间，排序不得覆盖；已支付、部分计划、真正延期分别由稳定收据/独立mask标识，延期绝不计入已接受光路。删除此前重复的16B/slot source packet及staging追加；现有48B split cell ABI/原绑定数量不变。实际复杂透射、缺页或未证明的源可见性仍待真实精确产品支持，不将原经验性的roughPass tint当作严格介质求解。

## 18. 独立间接漫反射瓣与同源世界焦散提案（2026-12-28，源码迁移）

继续 §15–17 同一生产图，不恢复已退役的逐点完整路径证书，不因缺少独立直接源分量重复已经完成的光路，也不把低阶角场当独立路径参考。

- **间接的真实产品**：当前世界 edge 的有限介质入射积分按真实光路权重观测，独立保留 RGB 间接辐照度 E_ind、RGB 方向矩与样本数/方差/真实源时代。直接太阳、实际选中的局部灯仍由原独立生产者负责。局部灯方向按其独立实际能量累积，完整响应使用合并量，已具备 current 同源间接支撑但 direct 未完成的槽只发布间接，不发布完整 Lo。相同真实 tuple 不重复观测，跨空间轴/层优先级以同一个真实当前资格计算；geometry、source、lighting 变化必须实际失效。
- **物理逐瓣消费**：当前 Native terminal 只在当前同源/同向支撑内将低频 E_ind 转成实际 Lambert/EON 漫反射瓣，使用真实材质、映射法线、几何半球、AO aperture、一次真实 Fresnel diffuse attenuation。原完整 NEE 不重复；独立漫射已完成时，真正余下的连续或delta glossy使用实际剩余采样PDF，真实未知、复杂闭包/介质严格留原必要续解。屏幕组合角矩不冒充独立间接矩；已知屏幕整响应不适配才取世界独立场。相近同源朝向采用低阶角函数局部合法旋转而非在未知半球外假造实测方向，归一化和非负性不变。两种角分布可能具有相同一阶矩而在EON azimuth上不同，因此这是有界生产模型，不声称任意角分布精确。使用现有 screenCandidates 容量的非重叠尾部（额外私有16B），不新增每像素整屏bank，不改变公开 ray/hit ABI。
- **真实世界光子事件唯一生产者**：同一当前 world query generation、实际光源身份/版本、实际首折射体的 geometry/material/product/generation、真实有限方向/面积采样；支持分量 per-job 记录真实发射、settled、unknown 与未服务。普通光子及Alpha延续采用真实GGX、Fresnel/TIR、Beer、实际材质/几何与当前空气介质。早期世界事件保存实际接收源几何identity、世界位置/法线、光谱通量及入射方向；晚期屏幕解析同一事件流，不启动第二次光子追踪。真实但未完整表示的粗糙/复杂折射与溢出继续明确 pending，不能用精确标签遮挡。
- **世界端点真正进入GI**：世界事件按同一实际表面、同向、真实row空间半径、Epanechnikov归一化世界面积（2(1-r²/R²)/(πR²)）积累 \(\Phi/\mathrm{m}^2\) 及能量加权方向；方向从实际到达光子逆入射取，绝非相机屏幕面积/像素通量。可选当前world bank 6MiB、临时实际计费scratch约9MiB，受真实command lease、当前索引、资源预算和实际事件约束。无当前实际事件、失败、预算不允许或旧延期观察，均仍用原物理cosine。正常 settled skip 不因光子产品强行重做整个world update。
- **唯一物理归属纪律**：不把这一有限世界光子密度额外相加至普通GI，也不凭粗糙光子覆盖声称可删除相同的反向 LS⁺D。当前同一原始 backwards edge 仅将真实观察方向作为 proposal，混合至少25%的原 cosine 支持；有限半球内cone的真实立体角PDF与cosine一起计算，所有分路、exact补查、有限介质替换使用同一实际sample/PDF，权重 cosθ/(π p_mix)。无数值clip、无概率遗漏，不按已知子集重新归一化。这样没有新增重复物理贡献；粗糙复杂整域的最终光路归属/MIS、实际自然方差与性能净收益仍未获实证，不声称世界焦散 complete-qualified。

**施工/验收事实**：本节完成上述实际源码 owner/consumer 接线及具名 CPU/L0 与离线实际 WGSL 检查，未执行任何自然/全量 GPU、未提交或 push。此前 §14 自然失败及所有原 C/P/X 未闭合保持；不能由 source pass 推断 12.4ms 目标或画质。完整新普通链的实际覆盖、场角模型、透明介质/焦散剩余和同质量整帧净成本必须经唯一整体实证。遵守 §15 用户的新约束：源码阶段是否具备验证条件要如实说明；未经新的明确授权，不能启动整帧/benchmark，不能混合旧新普通owner。

## 19. 唯一计能的奇异源与正测度末端（2026-12-28，源码/L0）

§18 的既有屏幕焦散加法不能与普通反向 LS⁺D 同时承担相同正测度贡献。本节完成普通生产的归属迁移，不以高防御性完整路径证书卡住正常光路，也不为保留原加法虚构物理能量。

- **源—路径分区**：仅真实稳定光源身份、实际零半径 point/spot、实际最靠近源的首个透射界面为 Delta 时，后向现有普通概率测度不可连接该零立体角源，所属 forward-only 奇异事件。后续粗糙或内部TIR不改变源邻接事件的测度；Alpha 独立续接保留此真实事件。正半径球、有限太阳/矩形或源邻接连续瓣不据此取得独占前向加法。真实未知、未表示源、溢出仍保留实际未决。
- **同一事件、不同测度的唯一生产/消费**：普通正测度 world photon 仍为实际原反向 edge 的正支撑提案，绝不直接加能量。奇异世界事件在实际同源表面独立积累 RGB Φ/m² 及方向（不进入 E_ind/方向历史，不再对同一时间步重复加写）。共享可选12word/row bank约12MiB、一次稀疏计费scratch约13MiB；两类 independently current/pending，旧代际不泄漏。无实际奇异源的普通场没有第二次查找或屏幕加法；settled世界维护跳过时仅真实奇异事件可独立沉积，非重复全世界solve。
- **真正世界/屏幕计能**：当前世界端点/Native实际材质得到独立奇异亮度，一次实际BRDF转换；无方向宽Lo只在真实纯漫射紧凑源支持时消费，否则真实Native方向响应或明确pending，不能把同一 C 再混入历史 E_ind。如反向漫射已支付则只省其真正剩余样本；只有 C 已支付时仍保留完整普通各瓣。相机 primary 的 GI 通过真实屏幕probe edge SH，未读取自身world row C；当前屏幕只对同一奇异光子事件在真实raster winner、源ordinal/material/product/generation、真实depth/plane及Native GBuffer材质/closure处按实际方向物理BRDF、实际局部micro aperture和世界投影面积付费一次，普通事件不再加法；原独立参考仍保留。真正 raster LOD primitive 映射/足够采样覆盖尚未实证，不能声称任意精确源。
- **正测度有限光源实际末端**：旧末端在既有介质更新后用整段 β、乃至因gasActive直接pending，导致有限源无法正确结算。实际 continuation medium route/selected heavy/normal heavy 内，在同一次原 apply 前对真实有限矩形/球源交点和源距离取独立 T_le（符合真实解析高度fog+Air，介质内真实Beer），以原 β 支付 S+Σ(T_i Le_i)，现有S/T和真实事件继续分别负责其自己物理积分，不新增普通wave调度。选择的分路只应用一次；actual source失败直接未决，不作第二次debt累计。真实物理清天日月有限盘按同一现有NEE的 E=Le·π sin²θ 归一化，已有物理Air直照不乘第二次，动态sky/clouds/源重叠未证继续真实pending；实际 authored zero-angle 源不捏造正测度盘。非medium末端共享同一有限源实现，删除旧重复late source与近轴冒充重合的宽阈。真实已存在的局部光源列表不能为空猜测或固定前缀。
- **明确模型范围**：世界角场仍是一阶近似；任意尖锐/复杂glossy的奇异方向响应不能由仅有总能量和平均方向假称精确。当前精确可支持的相机光子逐事件BRDF与宽世界漫射/低频方向响应已接线，复杂奇异方向/源域、高阶混合介质与未知几何明确保留物理未决，而非隐藏黑贡献或关闭产品。最终普适精确覆盖并非由这些源码断言获得。

本轮仅源码、定向 CPU/L0、离线实际WGSL及TypeScript；未运行GPU、未提交、未push；不改变v1.3 C/P/X、正式退出顺序或公开ABI。当前普通新架构已在源码层切换为默认生产路径（`captureSceneFieldCandidate()` 默认激活，`revert.transport-lumen-field` 编译零瞬态泄漏的独立参考 `FrameProgram`），并修复世界场 AO 微孔径准入、纯漫射/低 `F0` 电介质 `GI_CLF_OUTGOING_SUPPORT` 粗糙度支持域、单材质路由（`routes === 1`）选集材质包阻断及 `t-contracts` 焦散回归；这仍是待真实 GPU 闭环的联合源码候选（`VERIFIED_UNCOMMITTED`），不是自然画质/性能准出；此前§14失败仍为唯一实测；原挑战12.4ms不是已取得数字。未经用户新的明确整帧授权，不运行自然/full GPU。不要再额外创造候选、测试门或人为阻塞；下一验证只看完整当前普通图的真实覆盖、独立参考画质、实际统一净成本及真实剩余。

## 20. 减法重构：现役源场 × 唯一普通transport owner（2026-12-28）

用户授权本轮大幅精简，保留真实物理贡献和原C/P/X合同；不为了留历史实现增加第二条生产链。起点为 `0e63b9eb95e09499d6918eb24c298d5144bdb1dc`。

1. **退役链物理移出（已实施）**：未用FSR3 shader/runtime转单独参考目录；删除physical-chart、未用residual guide、没有合法资格生产者的strict incident字段、宿主PSO/绑定/预算/读取和旧候选SDF二次遍历；保留真实有效当前场、屏幕命中和可证局部精确界面。私有SurfaceCache基面23→19 words/slot，旧secondary incident scratch每lane16B取消。所有历史原件在前置commit以及保全快照，未删除真实原始数据。
2. **普通源产品与Native × query合一（源链已接线，仍未闭合）**：source keyed目录写/读共用真正完整源键和tagged pointer；纠正焦散可读位未屏蔽的错误、删除按法线轴重复查找。现有一次实际canonical fact及全source身份、primitive/cluster、源空间支持、真实事件角支持和当帧Lo；在唯一Native packet classifier中直接终止具备宽频真实场支持的普通路径，不新建第二场、额外miss cache或独立终止dispatch。Reflection/Forward compact首命中只提供真正raw fact，primary Native由共享transport在真实介质后支付；仅已知真实普通反射瓣和普通续跳具备直接低频场资格（既有screen candidate位、实际Native member目录），Forward未证明普通散射瓣及尖锐/各向异性/独立/coat走唯一精确尾。已支付低频值返回独立status3，不把它冒充精确闭包。Glass真实边界、独立/方向发光源、精确source证明、缺失/尖锐/复杂事件不丢，保留唯一精确尾。需要继续源覆盖与执行frontier重构，消除仍存在的全域容量块/固定服务波的重复调度及其它实际重复owner；当前不是完整virtual surface atlas，也不是CUTOVER_READY。

同一当前源出版契约：原12-word Native lighting record的既有source-tag字段统一携带实际未切片源图中EON/coat/anisotropy/F82/film/fuzz/trans的非普通资格，复用既有真实directional source queue，不增加cache/素材ABI/独立精确owner。SurfaceCache出生读取该当前真实发布，禁止从旧压缩三字材质推断完整普通Lo；可由当前Native精确评估的真实point/texture走该准确尾（kind0/5），需要真实footprint或当前精确shader未支持的光学语义如实pending。它是正确性而非性能证据，不能把额外精确债务当作已解决；完整物理源面的低频积分/发布与跨域执行前沿仍需替换，防止高代价精确尾成为主干。

实际世界递归场只遍历一次相同源/共面目录并同时返回有效seed与结构dependency，删除旧匿名outgoing插值和死SDF包装；零Alpha DirectBirth fallback无重复属性decode，所有需要MASK的实际覆盖路径保留。源级L0：TypeScript build:test PASS，针对现有受影响链33/33 PASS，15个实际source/world/NATIVE WGSL特化离线通过。先前21个特化离线通过，subgroups变体受限于本地Naga解析器，未声称验证；GPU未启动。
3. **完整单链集中闭环（未执行）**：根据原始物理/动态标准、独立真实参考和同品质原始整帧净成本做最小判别力验证。当前只采用针对性源码、TypeScript/Cpu与离线实际WGSL；未执行自然/full GPU，不冒签质量或性能，不做历史/新链混合测试。新的12.4ms预算仍为挑战目标。


**随后同一施工块实际替换生产入口（未签发）**：删除 in-process 双架构 `captureSceneFieldCandidate` 与旧 world-SDF update/step-burst/匿名 birth PSO、旧盲共面扩散和 GI screen 的 PrevLit 采样/匿名 far feedback；原 A/B 参考由重构前快照复现，不再驻留生产图。GI screen 当前真实 hit point/方向、源 identity/geometry generation、同帧 risk/实际介质合同只读取现役 broad brick Lo（没有真实世界 primitive 地址明确用未知 sentinel，绝不以0冒充），拒绝的原射线进入唯一世界尾；真实 Native canonical exact source 仍严格使用实际 primitive/cluster。无当前同源字段、设备 storage 能力不足或气体路径必须交给 world 时，不录入空 screen resolve；exact 路径不执行徒劳 HiZ。Reflection 分为互斥 broad Lo 与真实方向响应；无同帧 screen producer 而有 exact owner 时直接消费已排序的真实 ray scatter，仅一次当前 chunk args，删除第二次 HiZ/直方图/重排；无真实 owner 时仅输出明确 pending，不借上一帧显示色。旧 Reflection HitLight/DirectEval/DirectShadow/Mirror/SDF 独立执行器、PSO、layout、旧 scratch、shader 从现役源彻底移除，独立历史 shader 参考物理隔离在测试目录；当前共享 seed/receipt/transport 保留。旧整帧半分辨率 PrevLit capture、mip、View 资源生命周期及 Opaque 供旧 RGB 去镜面计算也移除。Glass 现役 Shared 路线仅创建所需两个1×1 presentation dummy；保留显式公开 standalone 兼容接口，不在生产路线分配其旧 tile/params/env/optics资源。

最新 L0：实际 WGSL 当前源/队列/现役 outgoing 15/15，前一批实际12/12与GI屏幕世界11/11；TypeScript构建与集中CPU源码契约40/40通过（追加 direct-sort 与 cold 契约见本轮 receipt）。`engine/src` 对已提交重构前源净减约1.08万行（非性能数字）；真实资源/执行器移除、普通链不再采样上一帧最终颜色。但复杂 source closure 的统一低频表示、普通 world query/field coverage 与固定主机 capacity chunks × wave service 的全域执行重组仍未闭合；不能从删除行数、局部派发或源码合同推导帧时间。未跑 GPU、未提交本轮、未 push。正式 C/P/X 不改，仍须在完整同质量新链后集中实测。

### 继续施工：单源、单队列及必要真机局部证明（未准出）

前述未跑 GPU 是早期源码 L0 的历史记录。后续用户已授权必要验证，当前仅执行受影响生产 shader 的局部判别控制，不执行新旧混合整帧。已完成：真实混合嵌套介质栈、同一 source Lo/incident 物理所有权（保留真实尖锐与独立源闭包）、统一事件队列（同一 buffer 持有实际 32/64 indirect 与原路径 ID）、Glass 已验证 raster 几何仅让真实漏失进入所需世界/Native 队列；退役无生产调用的 Reflection stratum repair、重复时域旧源标记和 retained-copy 路线。现役 coat 续批只采用同帧可靠上限，不使用旧帧值截断真实请求。GI 世界源普通边已接入当前真实几何源地址递归求解：当前完整 Lo 或内部已付直接/传播种子只在各自合法范围内消费，实际传播深度保留；canonical 已就绪时不再先跑匿名 SDF 漫游再回到精确查询；实际未支持的 Alpha/几何能力保留真实 fallback/未完成，不冒充准出。

当前普通 canonical 世界命中缺少已付 Lo 时，原真实 raw fact 直接提名同一 retained source row，复用 scene demand 与 Native direct-birth（真实 primitive、原 bary、当前 source address；无匿名 cell-center 墙检查、自射线或额外近似辐亮度）。实际不支持低频出射的材质不长期伪装 pending，仍进入原方向性/精确能力路径。简单无复杂源场景无需等待不相关 Shared Native 才能选择 canonical source。GI screen 的已付普通源直接复用同一紧凑 Lo 谓词，不构建完整 incident 结构。Reflection 原始 ray 已借 Shared 第一 ray 槽，原 `hitWorkBuf` 仅保留 32B 真实首交点/escape receipt；物理移除 view-local 48B/ray 副本及已退役 retained marker，Native/height 的真实 Shared 预算不重复计入反射自有资源。

原始局部硬件收据位于 `.local/validation/core-reset-slim-preparation-2026-12-28/`：`transport-reflection-alpha-current.json`（当前真实 Alpha/geometry）、`joint-secondary-event-unified-selected-queue.json`（真实选中队列、混合介质、实际局部/世界/源语义、空队列、累计证据）、`naga-unified-selected-queue.json`（12/12 实际编译变体）、`reflection-coat-and-archive-cpu.txt`（26/26）、`joint-secondary-event-shared-source-reader-current.json`（实际 direct birth 一行、0 self-query、统一外部 Lo 与内部种子区分）、`transport-reflection-shared-ray-alpha-current.json`（实际 Alpha/原 Shared ray/首交点端点，CPU29/29 对应 `reflection-shared-ray-cpu.txt`）。这些不证明自然整帧 C/P，不证明硬件极限；物理剩余、全域 frontier、真实场景同质量闭环尚未签发。旧实验原件和对应红证据保留。生产源码净减不等于运行性能，源码、测试参考和诊断分别统计。当前未提交、未 push。

### 前次模块一至三的MASTER原始摘要（历史；本轮未复测）

- 模块一后原生 A280.01→B324.37ms/首帧299.22ms（`quick-1798457847316.json`）、0.67x A175.36→B207.92ms/首帧191.87ms（`quick-1798457995633.json`）。
- 模块二（`gi_edge_stabilize` uniform相数、24步后4×稳态砖块、`depth=0/1+`无偏残差/累积吞吐RR、1.5×对角与0.965拱柱照明场闭合及波深收敛）后：原生 A276.97→B306.39ms/首帧274.52ms（`quick-1798460139151.json`），0.67x A174.14→B197.08ms/首帧174.52ms（`quick-1798460300793.json`）。
- 模块三（太阳阴影 VSM 省略风险掩码与多级悬挑采样、启动收据与显式读回解耦、`GiSourceExactFallback` 双域单批合并、焦散单 Pass 合并及 O(1) `CWBVH-8` 外部真空见证）后：原生首帧 A246.62→B222.82ms、动态中位 A261.60→B256.10ms/均值252.70ms（Shared 107.69/113.67，Sun 378 20.48→5.99ms，`quick-1798463252079.json`）；0.67x 首帧 A147.83→B143.01ms、动态中位 162.54ms（Shared 73.66/78.40，Sun 378 3.97/4.53ms，`quick-1798463456004.json`）。累计较首测降 210.23/176.95ms（原生首帧/动态）与 121.12/101.59ms（0.67x），正式 C/P 仍未签。

真实源覆盖补齐：当前实际命中而尚未发布低频场的普通 Reflection/Glass/Forward Native 输出向同一 retained-source owner 提交原始源元组、局部地址/bary 和全 3x4 当前变换（仅未来预取，容量 2048、总 294928B）；下一次生产校验实际 lease/lifetime/物理标志/变换后入原 cache，真实命中优先于面积预取，保留原未知源的最低预算，未覆盖当前精确路径不变。真实 GTX 控制 2 条入场、1 条真实源、1 条变换变化拒绝；同一预算 4 选择真实 1/面积 2/未知 1。证据 `joint-secondary-event-ray-demand-priority-current.json`。

减法追加：退役显式诊断专用 reciprocal reconnect/current spatial pilots，两种独立 PSO/二次整域/guide bank 不再可能由生产 capture 开关启用；当前 Glass 保留实际六 bank optical virtual motion、静态分布历史和全部精确未知尾。原源码、原真实实验结果及 SHA 清单位于授权的本地 `retired-optical-experiments/`，历史生成 shader 隔离至 `engine/tests/oracle/reference/glass-retired-optical-experiments.mjs`，不再纳入当前 joint GPU。TypeScript、22 CPU、实际 Naga 8 个完整生产 shader + 4 个完整 packet 组合、最新 joint 真 GPU 通过。没有自然整帧或 P/C 准出。

普通 screen 与 world 的实际源需求现统一：外部已发布 Lo 和材料已知不兼容/尚未发布使用同一次真实源目录查询，在当前 authored/vacuum 可用 profile 中离屏真实 raw hit 缺源进入同一 retained birth owner，不再沿旧匿名 cell/self-ray；真实 F90/Glass 未结束标记保持 Unknown，复杂 scratch 冷不能拦住普通真实源更新。实际 GPU 五个完整 shader/profile、screen/world 同一个表2条实际源、错误 primitive 拒绝；26 CPU。真实 Glass authored-source 独立核对 2287/2287 actual direction Le 与同帧 shared 出射/HDR，pending0；原旧 tile 读回 RED 保留，改为直接复用当前 packed pixel 映射，第一条合格捕获成功。所有实际 Shared 请求已提供真实 origin，退役每lane16B无效零数组。此处仍无自然整帧或正式 C/P 声明。

 ordinary GI 几何同源化：在已证明当前无 Alpha/WPO/缺失子树的 profile 内，screen/world 使用同一 Core8 watertight shear/intersection 和真实 F32 原始 bary、完整 primitive/cluster-local 地址及当前 generation；合并原 standalone compact query、ray-convert、再次读取/解码 fact 的流程至一次实际 closest traversal。保留真正 follow-up visibility、精确 residual 和不满足证书的路线。实际 GTX 原始证据 `r202-canonical-inline-source-focused-current.json`（96 条真实源几何射线，83 hit/9 miss/4 invalid Unknown，距离和 F32 bary 差 0），`r202-fused-canonical-inline-source-current.json`（96/96 同一实际 fused world shader、原始 lane 逆序 scatter、raw bitwise），`joint-secondary-event-fused-canonical-owner-current.json`（同一真实 world/screen owner 联合 shader 运行）；原负例 `r202-canonical-inline-raw-current.json` 仍保存。CPU `fused-canonical-source-cpu.txt` 16/16。此处为真实局部生产证据，不是自然整帧 C/P 或性能结论。

### 当前普通生产链第一次集中诊断与真实纠偏（RED，非 P）
`quick-1798482385187.json` 原始启动失败：世界 instance-source stale，实际资产104/104，GI 只1步，零有效整帧；FrameCoordinator 的 deferred 优先状态原在 beginFrame/GPU completion 清零，持续热字段 patch 将真实结构尾事务永久挤出；修正实际 mutation opportunity/当前尾事务判定，不放松 source identity；`frame-publication-liveness-cpu.txt` 36/36。复验 `quick-1798482607971.json`：真实 GTX1650Ti 1920MHz，1080p完整效果、104/104、缺失子树0、GI375步、当前 Shared 245760 容量；普通8帧均值432.559932ms、386.53–448.13ms；Shared262.604ms，GI screen31.013ms，world17.509ms，birth11.827ms；真实7批34波，Reflection/Glass 实际 81352/96377，尾141/148，caustics未闭合。不是同质P，不宣称性能增加；源码削减不等价GPU净胜。
实际中庭的真实源为无froxel/无local volume/无噪声的RGB解析高度雾+实际Air。普通 world 介质从整个通用复杂场的静态执行换成同一原物理方程和同一随机 RGB/hero/事件/Air 采样的一体实际 profile；废弃 analyticDebt 双调度和旧重试PSO，不减少真实散射。Dirac真实有限源独立执行（仅确实delta的lane），复用已死event-position 16B 行，介质消费 S+该实际源一次；普通体积核不携带遍历所有灯/源的代码。`transport-analytic-medium-owner-current.json` 真实独立冻结旧 shader，129 primary/129 continuation，127/127实际合格，碰撞50/57，真实delta贡42，所有共用物理状态/sky/真实事件word bitwise一致、误差0，GPU0错误；早期fixture label RED保留。`analytic-medium-current-cpu.txt` 18/18。真实 Reflection 宽瓣资格改用实际alpha而非 `.5*alpha` footprint，真实尖锐/独立/coat/aniso仍精确；自然默认maxR=.35，绝不宣称此修改使其镜面走broad。
普通当前screen raster端点在真实支持解析高度雾+Air时消费同源Lo后一次真实BroadMedium；无资格仍进既有真实 world queue。Canonical screen world实际Core8 hit只产生局部Lo，再由当前独立有限介质事件（非额外缓存）一次恢复完整outgoing，介质不支持则保留实际 t/ordinal/primitive 进入唯一Shared精确尾；actual GPU `joint-secondary-event-physical-screen-medium-current.json` 当前真实物理profile编译，两条真实精确尾一条合格、一条错primitive拒绝。完整自然及后续实际覆盖/成本尚未复验。

### 普通世界源、屏幕、实际天气一体替换（当前局部物理证据）
`transport-analytic-medium-owner-screen-current.json`：129×2物理Air/解析气体完整旧新真实路径，127/127合格、43/50真实散射、42真实delta贡献、逐word差0；当前screen finite-medium三条真实控制：完整1、真实精确尾1、错误primitive拒绝1。`joint-secondary-event-screen-medium-resolve-current.json` 同一真实生产65/70路径及两条精确尾证据通过。
实际旧世界source仍以全世界SDF合格为门，先逐接收器SDF太阳/局部可见性再当前Core8，而且实体GI/反射/玻璃场访问、无froxel自然高度雾均无谓等待全SDF。现普通世界只产生一次真实灯proposal，实际未付影子/原始bounce统一原Core8/Alpha查询；删旧SDF间接/commit、已付旧SDF掩码、screen SDF PSO及实际GISDF绑定。当前完整 source 的Lo只消费一次；真实冷源首次提名既有birth，保留原R2序列，下个同一未发布实际请求由真实Shared精确处理，不重复匿名/动态旧owner。真实源不兼容和物理光学保留精确尾；方向矩与能量使用同一个真实proposal权重。未支持透射/未知单标量shadow不准付直接账。普通世界/屏幕/反射/玻璃实际资源与readiness不再依赖World SDF；独立真实froxel耦合或显式历史诊断才可创建SDF，关闭时隔离释放。真实天气图外旧SDF依赖也被发现：替换为真正天气远场出生的原始当前Core8/MASK精确屋顶请求，复用现有dead birth fallback三缓冲，额外仅32B args+2048×4B结果；实际当前无遮挡、遮挡、未知严格分开，未知不发布干/湿假材质。图内现有真实PCF不变，免天气/干态不发屋顶射线。历史SDF screen shader移到测试参考（原始授权检查点仍能恢复），不是生产功能移除或整帧收益声明。
`joint-secondary-event-world-no-sdf-current.json` 真GPU PASS：world direct/repair authored+物理Air/gas实际编译，真2个retained source输出2原始bounce+1实际太阳可见性，1同序列precise、无SDF绑定；真实天气GPU请求/结果25项CPU辅助、5源中3图外+1图内不查+1免天气不查，真实全root射线，遮挡/已知无遮挡/Unknown各1。保留初始真实weather-SDF compiler RED和两项夹具绑定/哨兵RED。`world-lighting-no-sdf-weather-cpu.txt`25/25，TypeScript通过；仅此真实局部合同，无自然整帧质量/P准出，无虚假性能预测。

**当前源方向场与原始光学端点（施工中，非准出）**：真实GTX `quick-1798487400176.json` 8普帧352.060ms（Shared194.618），`quick-1798489273865.json` 351.261ms（Shared183.376），成熟状态不同，均严重RED且非同质量P。后一实测65280屏外GI请求、59697真实表面，其中51081真实EON源、10746提前方向场完成、40292原始精确余项（0未成熟源延期、0未处理标记），确认未充分去除重型Native/NEE/续队，不能宣称性能突破。真实Native EON birth保留EON/AO/法线/基底F0及粗糙度；互斥现有Lo/direct-Lo六字复用为采样源闭包，无第二缓存/每cell增储。原始宽瓣Reflection/continuation同一源键/原primitive/足迹/当前介质证明后统一Lo及真实EON方向响应，Native packet退为纯余项分类；冷源当帧精确解不延期，原canonical fact同时直接由原world/screen实际源键owner去重、nomination，不耗额外固定raw path首2048队列；静态重复面积stratum仅实际新发布/全clear才接收，真实动态attach每帧仍支付。实卡 `raw-source-endpoint-gpu-current.json`：真实Native birth/方向响应、2实际宽瓣前缀完成、7真实Native余项、原Lo保留、冷源nomination与精确保留；`raw-source-admission-full-chain-current.json`联合实际canonical/birth/余项（含编译/原实际GPU控制）。CPU独立命名45/45及22/22。保留前述RED与初次夹具descriptor计数RED、联合编译超时原件。新全链尚未自然净成本或画质准出，继续以真实覆盖和工作量为依据，不按线性ms推算。


**当前源域替换（未准出）**：自然原生 negative `quick-1798490462534.json` 448.277 ms，Shared261.197 ms；独立 raw pre-Native field 查询在真实场景覆盖不足并增加重复访存，已经从活链删除。原RED和对应源快照保留。当前普通GI由真实 canonical geometry 先产源面/身份和实际源支持单元，同一现役 retained owner 进行完整键合并；真实世界 birth、direct、indirect、precise world remainder 完整执行一次后直接原slot消费同源EON/普通Lo，未成熟、尖锐、非同源、无足迹支持真实保留精确尾。屏幕命中只在当前场可读时resolve，仅追加真正拒绝后缀；初始几何不再重复。现役GTX focused `source-first-retained-current-gpu-2.json` PASS，66真实候选→2真实不同源行，64同源跨组发布后共享，实际Native EON两方向响应一致；未发布/尖锐/身份不匹配/Alpha负例保留真实处理。birth 成功不能提前清除真实照明需求，现役 join 先保已有真正dirty/visible债，再真实当帧birth，余量才给有界维护，原实际容量不扩。尚无自然整帧或同质量P证明。

现役同源目录只负责当前结构地址。原目录在光照服务前编码旧row-readable位，导致本帧已完成的直接/间接/独立奇异源成果无法被后续消费者读取；移除此重复时态状态，实际读者仍严格检查当前源版本、物理rank、medium、出射和奇异可用性，不增加第二目录或整表重建。

**撤销：细粒度当帧source-first方案已证RED**。自然原生 `quick-1798492719953.json` 8帧均值1013.646ms，Shared823.817ms。52405普通候选成功定位49895，但31852不同源单位，只有5672有效当前field且45934 EON仍进入原精确尾。实际源域与普通低频求解主体均未改变，故已撤除其额外普通source-first提名/slot回填/延期调度和测试分支；原局部正确性、实际原始RED、先前独立可用产品保留。原始源快照 `source-first-unit-grid-negative-overlay/manifest.json`。下一架构禁止继续包装细粒度逐命中散列及普通全路径fallback。
