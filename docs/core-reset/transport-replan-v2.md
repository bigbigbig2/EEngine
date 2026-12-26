---
id: transport-replan-v2
state: current
status: active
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
---

# EEngine Transport v2 开工前设计

> 这是第三阶段的执行设计。它保留 `plan.json` 中的 T-C1 到 T-C4、T-X1 到 T-X3 和 T-P1 作为正式准出合同，将施工改成一条垂直闭环路线。当前文档只完成设计和治理准备，不代表实现或验收通过。

## 1. 当前根因判断

步骤三卡住的主因是阶段边界和施工顺序失配，当前源码仍有真实缺陷，但单靠继续补 shader 不能解决吞吐问题。

- 当前阶段把材质、直接光、GI、反射、玻璃、介质、透明、整帧性能和四个自然场景放进同一轮施工。`plan.json` 同时登记四个物理合同、三个候选算法和二十多个验证入口，其中 `t-proof` 仍是 `FIXTURE_REQUIRED`。局部通过无法形成阶段产品。
- 当前路径存在多个 readiness 和 owner 判断。`HybridReflectionsRuntime` 同时判断 shared profile、world、material、feedback、secondary scratch 和 route，`SecondaryTransport` 还分别管理 primary、local、alpha、medium 和 replacement。任何一处未就绪都会在自然场景才暴露，早期夹具无法证明完整 current C。
- 资源准入仍晚于部分路径选择。`SecondaryTransport` 的若干容量计算在 `budgetBytes === null` 时使用无限可用空间，当前 `GpuVramGovernor` 也允许没有显式预算的路径继续增长。已有 Transport 现场收据出现约 1 GiB 级 owner/buffer 峰值并触发 host safety guard。
- 可选优化先于正确性闭合进入源码。历史证据已经否决全局共享、全局续跳压紧和切向证书路线，1080p GI 精确 spill 约占 69–73%。继续维护这些路线会扩大 owner、ABI 和验证面积。
- 生产路径仍保留多个 provisional fallback。问题登记中的 TR-011 到 TR-014 已经指出雾、玻璃、透明和有色介质可能用代理或补洞影响真实能量。没有统一 current C 之前，任何整帧性能数字都没有归因价值。
- 原始收据生成速度已经超过汇总索引更新速度。不同 dirtyHash 的局部 PASS 被集中写入同一阶段，容易把不同源码快照拼成一个看似连续的进度。

结论是先收敛物理产品边界，再推进优化。步骤三继续保留为一个完整产品和一次授权，内部施工按五个可独立判定的垂直 slice 顺序执行。

## 2. 目标和硬边界

目标保持产品合同不变。

- 真实材质闭包、光源身份、方向入射、visibility、PDF、generation 和介质段必须一路传到最后消费者。
- `known zero`、`positive`、`unknown`、`pending` 和 `unsupported` 必须由同一物理产品发布，任何状态都不能被另一个 owner 重新解释。
- 资源先准入后创建。所有 prospective peak、旧代重叠、retiring 和 fallback 工作都计入同一设备账本。
- 高吞吐路径优先消除无效工作。dense exact 是 Transport 的首个参考实现，sparse、共享、压紧、缓存和特殊证书只在产品闭合后参加 T-X 判定。
- 12.4 ms 继续作为最终挑战预算。任何 slice 都不能通过降低物理支持域、分辨率、材质闭包或动态响应来改善数字。
- 普通生产路径保持单一。slice 期间允许显式 fixture profile 隔离未施工域，不能把隔离 profile 作为默认产品路线。

## 3. 五个垂直 slice

每个 slice 只有一个当前实现 owner。其他文件只能因 producer、ABI 或直接 consumer 的真实依赖被修改。一个 patch 只回答一个根因。一个 receipt 只绑定一个 source snapshot。

### Slice A · Admission and Current Qualification

范围集中在 `GpuVramGovernor`、`SecondaryTransport`、`GiSceneMaterials`、`WorldSceneQuery` 和当前 FrameProgram 接线。

交付结果是一个可重复生成的 current C。它必须同时给出当前 world、material、query、epoch、source profile、capacity、pending 和 unknown 的真实状态。任何 owner 未就绪时返回可解释的 `pending` 或 `unsupported`。

必须先解决以下问题。

- 没有显式预算时，Transport 不能把可用容量当作无限。诊断 cap 必须由入口显式提供并写入 receipt，诊断 cap 不能改变物理质量。
- 创建 primary、local、alpha、medium 和 replacement owner 之前计算完整 prospective peak。旧 owner 在真实 fence 前继续计费。
- 一个 frame 只能有一个 current material/optical profile。shared profile、world、epochs、material feedback 和 query owner 必须引用同一代产品。
- readiness 失败必须在进入 expensive pass 前返回。不得先分配再由 host safety guard 中止。

Slice A 的退出条件如下。

- 同一 source snapshot 连续三次产生可解释的 current C。
- 没有 device loss、host safety abort 或无法归属的资源峰值。
- `pending` 和 `unknown` 都有 producer、consumer、generation 和恢复路径。
- 所有 shared route 的容量来自实际 admitted owner。
- 现有旧代资源的退休和回收有真实 fence 记录。

Slice A 失败时停止所有新物理路径，只修 admission 和 qualification。

### Slice B · Opaque Surface and Direct Incident

范围集中在 `NativeSurface`、`LightDatabase`、`LocalLightWorkGenerator`、`OpaqueDeferredLightingPass` 和直接光 shader。

fixture 只启用 opaque surface、sun、local light、authored source 和 direct visibility。GI、reflection、glass、fog/media 和 transparent GI 在 fixture profile 中关闭，生产默认不变。

必须建立一条从真实 source 到最终 opaque pixel 的闭环。

- 材质闭包独立携带 albedo、roughness、IOR、emission、height/derivative 和各 lobe 权重。
- 光源携带稳定 identity、radiometry、方向、作用域、visibility 支持和实际 PDF。
- blocked、clear、unshadowed 和 unsupported 的贡献保持物理区分。
- AO 只能由一个已登记的 owner 消费。
- 采样补偿与实际 proposal PDF 使用同一 source distribution。

最小判例固定为黑 world、单个清晰局部光、同光源被遮挡、一个 authored rect、粗糙介质和镜面窄瓣。每次只改变一个物理输入。receipt 必须有 raw linear lobe、source identity、PDF、visibility、current C 和最终消费词数。

Slice B 的退出条件是 direct source、closure、visibility 和 final consumer 在一个同命令链上闭合。没有这条闭环，不进入 Slice C。

### Slice C · Opaque GI Incident

范围集中在 `GiSceneMaterials`、`GiSceneQuery`、`GiScreenProbes`、`GiSurfaceCache` 和 GI shader。首个实现选择 dense exact receiver 和有限精确 fallback。

fixture 继续关闭 reflection、glass、fog/media 和 transparent GI，只验证 opaque GI 的当前入射。

必须完成以下物理判定。

- 真实黑、当前有支持的正入射、未知和 pending 分开发布。
- closed furnace、open furnace、wall plus geometry 和黑 world 控制使用独立真值。
- 超出 local light grid 的有限光源仍能走精确支持路径，不因为没有 grid entry 变成黑。
- 动态遮挡和局部灯变化撤销旧资格，恢复路径必须在当前 source generation 下闭合。
- 任何 mean fill、camera-center proxy 或旧 history 不能作为 observed incident。

Slice C 的退出条件是至少一个代表性自然场景在同源 B/C 下完成 opaque direct plus GI current C，所有未决都有归因。精确 spill 只作为工作事实记录，不能用稀疏重建替代支持域。

### Slice D · Secondary Optical Transport

Slice D 分三次进入，每次只打开一个物理域。

#### D1 Reflection and Alpha

先闭合 mirror、rough reflection、alpha continuation 和 source hit identity。使用现有 directional reflection、alpha 和 retained frontier 入口。自然场景只使用 Barcelona 或 Atelier 中能稳定复现反射尾部的一个镜头。

退出条件包括 continuation tail 为零或每个尾部都有明确 pending/unsupported 归因，source hit、direction、Le、lobe 和 receiver identity 一致，资源峰值仍通过 Slice A。

#### D2 Glass and Medium

玻璃、TIR、Beer-Lambert、RGB extinction、fog directional incident 和 ordered interfaces 单独闭合。厚度代理、中心可见性、固定 opacity 和 fallback color 都不能参与真实完成标记。

先使用平板、曲面、楔形、纯 Glass、普通 dielectric、TIR 和多介质段控制，再使用 Bistro 或含玻璃的自然镜头。每个段输出真实 hit identity、distance、T、S、Le 和 status。

#### D3 Transparent GI and OIT

最后才进入透明 GI 和 OIT。控制包含 coplanar 片元、近远顺序、反序、密集多层和容量溢出。每个 fragment 必须保留完整 depth、primitive identity、RGB 和 alpha，容量不足保持 failure/pending。

Slice D 的三个子域都闭合后才允许进入 Slice E。

### Slice E · Natural Integration and Product Performance

此 slice 才打开完整 Transport 产品，运行 Classroom、Barcelona、Bistro 和 Atelier Lumière 的正式代表镜头。

固定 native 和 0.67 scaled，覆盖 steady、motion、stop、reverse、first exposure、light change、material edit 和 capacity boundary。统一记录 source、device、resolution、scale、frame range、current C、pending、unknown、worst ROI、CPU wall、GPU P50/P95、峰值 bytes、retire 和 cold/hot。

先做同源 C correctness，再做 A/A noise calibration，最后做普通整帧 ABBA。T-X1、T-X2 和 T-X3 只有在完整产品已经稳定后才运行。任何一个物理域的回归都单独记账，不能用另一个模块的收益平均掉。

## 4. 统一 receipt 口径

Fast loop 用来判断当前 slice 是否闭合，不能签发阶段。它使用一个场景、一个物理域和一个 GPU oracle，目标墙时 5–15 分钟。尺寸可以是 640×360 或 960×540，结果必须明确标为诊断。

Acceptance loop 用于 slice 退出和阶段集中验收。它使用当前合法 source、native 与 0.67 scaled、32 帧、同源 A/A 和 C 对照。运行期间源码、fixture、reference 和设备状态保持不变。

每个 receipt 至少包含以下内容。

```json
{
  "status": "PASS | FAIL | BLOCKED",
  "snapshot": { "head": "", "dirtyHash": "", "untrackedCount": 0 },
  "scope": { "slice": "A|B|C|D1|D2|D3|E", "scene": "", "feature": "", "size": "", "scale": 1, "frames": 0 },
  "readiness": { "currentC": false, "worldReady": false, "epochsConsistent": false, "sharedProfileReady": false, "pending": 0, "unknown": 0 },
  "correctness": { "sourceIdentity": "", "visibility": "", "pdf": "", "lobe": "", "furnace": "", "energyRatio": null },
  "resource": { "transportBytes": 0, "totalBytes": 0, "peakBytes": 0, "capBytes": 0, "retiredBytes": 0 },
  "timing": { "cpuWallMs": null, "gpuP50Ms": null, "gpuP95Ms": null },
  "blockers": []
}
```

以下情况一律记为 `BLOCKED`。

- preflight 已结束但没有合法 timed legs。
- current C 不可用。
- dirtyHash 在采样期间改变。
- source、consumer、generation 或 capacity 不能归属。
- 资源在 admission 之前已创建，或 host safety guard 中止。

## 5. 开工节奏

第一轮只做 Slice A。第一条命令是只读 status 和 source identity。随后做具名 CPU contract 检查，再运行一个 readiness fast loop。第一轮必须在一个短周期内产出 `PASS` 或带单一根因的 `BLOCKED` receipt。

每轮实现遵循以下顺序。

1. 写下唯一假设、源码位置、预期工作上界和最小反例。
2. 只改一个 owner 范围和一个可回退 patch。
3. 先做 L0/L1 检查，再做同一 slice 的 fast loop。
4. fast loop 通过后才能进入 acceptance loop。
5. 记录 receipt 和 dirtyHash，再决定继续、退回或退役候选。

以下停止规则强制执行。

- 30 分钟内没有可解释的 fast-loop 绿色结果，停止叠加，回到最近绿色 snapshot。
- 连续两个独立假设被实际测量否定，回到源码链路重新设计。
- 任何未归属的 pending、unknown、能量或资源峰值出现，停止下游 slice。
- 发现路线依赖旧历史、稀疏理论或局部 scope 收益才能成立时，立即标为候选，进入 T-X 阶段等待完整产品。
- 测量期间不新增 oracle。现有入口不能判定当前物理量时，先补产品收据设计，再决定是否新增一个最小 oracle。

## 6. 开工前状态

- `TRANSPORT` 仍是唯一 active stage，正式 C/P/X 合同不改签。
- 当前 dirty tree 和冻结 snapshot 都保留，任何现有 owner 的未提交内容不覆盖、不撤销、不暂存进新 patch。
- 当前 Transport 局部 receipt 只作定位材料。不同 dirtyHash 的局部 PASS 不拼成当前阶段结论。
- 新一轮施工从 Slice A 开始，Slice B、C、D、E 必须按顺序进入。
- 当前不创建新公共 ABI，不运行全仓测试，不启动下游阶段。

收到开始指令后，先执行 Slice A 的只读身份核对和最小 readiness 检查。只有 Slice A 形成合法 current C，才修改下一个物理域。
