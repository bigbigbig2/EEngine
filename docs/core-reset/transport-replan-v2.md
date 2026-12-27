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
    - engine/src/render/lighting/RefractiveCausticsPass.ts
    - engine/src/render/program/StartupOpticalReceipt.ts
    - engine/tests/oracle/transport-product-proof-gpu.mjs
    - tools/diagnostics/lib/transport-proof.mjs
---

# EEngine Transport v2 执行与 CMU 施工规则

> 这是第三阶段（`TRANSPORT`）的现役施工执行细则。2026-12-26 已获用户正式批准按 `v1.3 §16.1.2` 完成一次性施工时序统一：完整保留 `plan.json` 中的 T-C1 到 T-C4、T-X1 到 T-X3、T-P1、原有物理门槛、资源安全前置与历史失败原件；废除“每个未完成切片强制通过完整自然验收、30 分钟回退半成品或用临时兼容桥维持混合链运行”的冲突条款，改为按完整因果迁移单元（CMU）连续施工、源闭合切换后再集中验收。本文件不代替正式产品验收。

## 1. 当前根因判断

步骤三卡住的主因包括两方面：既有源码的多 readiness / 身份 / 资源准入断层，以及旧的逐切片混合链验收流程放大了施工摩擦。

- 当前路径存在多个 readiness 和 owner 判断。`HybridReflectionsRuntime` 同时判断 shared profile、world、material、feedback、secondary scratch 和 route，`SecondaryTransport` 还分别管理 primary、local、alpha、medium 和 replacement。任何一处未就绪都会在自然场景暴露，早期夹具无法证明完整 current C。
- 资源准入仍存在临时 headroom 不足误判为永久 `unsupported`、以及多 owner 未原子汇总预约的风险；`SecondaryTransport` 与 `GpuVramGovernor` 必须先做完整 prospective peak 与明确 `pending` / `unsupported` 分离。
- 可选优化不能先于正确性闭合进入默认路径。历史证据已经否决全局共享、全局续跳压紧和切向证书路线，1080p GI 精确 spill 约占 69–73%；在完整产品 C 闭合前，dense exact 为首个参考实现，T-X 候选不提前主导施工。
- 生产路径仍保留多个 provisional 估计（如 `unresolved_gap_sky`、焦散无需求/未完成资格缺失、自然反射/介质 transition 未决）。没有统一 current C 和合法最小正确参考（RenderRef `A1`）之前，旧 A0 整帧性能不能直接作为同品质 P 基准。
- 原始收据与不同 `dirtyHash` 的局部 PASS 不能拼接成完整阶段准出；在受影响 producer→consumer 链尚未完成迁移时反复跑完整自然场景或回退半成品，既无决策价值，又会诱导临时兼容层。

结论：保留五个垂直物理域合同（Admission、Opaque Direct、Opaque GI、Secondary Optical、Natural Integration）和资源安全前置，但在施工时序上改用完整因果迁移单元（`T-CMU1` / `T-CMU2` / `T-CMU3` → `CUTOVER_READY` → `CANDIDATE_ACTIVE` smoke → `T-FINAL` 集中自然 C 与合法 `A1/B` P/X）。

## 2. 目标和硬边界

目标保持产品合同与原物理门槛不变。

- 真实材质闭包、光源身份、方向入射、visibility、PDF、generation 和介质段必须一路传到最后消费者。
- `known zero`、`positive`、`unknown`、`pending` 和 `unsupported` 必须由同一物理产品发布，任何状态都不能被另一个 owner 重新解释。
- 资源先准入后创建。所有 prospective peak、旧代重叠、retiring 和 fallback 工作都计入同一设备账本；资源安全前置不可延后到最终。
- 高吞吐路径优先消除无效工作。dense exact 是 Transport 的首个参考实现，sparse、共享、压紧、缓存和特殊证书只在产品闭合后参加 T-X 判定。
- 12.4 ms 继续作为最终挑战预算。任何迁移单元都不能通过降低物理支持域、分辨率、材质闭包或动态响应来改善数字。
- 普通生产路径保持单一。禁止为维持新旧混合状态而建立永久兼容 adapter、重复 owner 或复活已退役旧内部路线。

## 3. 五个物理域义务与 CMU 施工映射

实现按真实因果依赖边界（CMU）连续推进，不再因下游消费者尚未接通而阻止相关 producer/consumer 接口施工，也不要求未闭合的半成品通过完整自然场景验收；但下列五个域的全部物理义务和独立控制均完整保留，按依赖在源闭合后集中验证。

### 域 A · Admission and Current Qualification（硬前置，不延后）

范围集中在 `GpuVramGovernor`、`SecondaryTransport`、`GiSceneMaterials`、`WorldSceneQuery` 和当前 FrameProgram 接线。

- 没有显式预算时，Transport 不能把可用容量当作无限，也不得将临时 headroom 不足或等待 retiring 误判为永久 `unsupported`。
- 创建 primary、local、alpha、medium 和 replacement owner 之前计算完整 prospective peak 与组预约；旧 owner 在真实 fence 前继续计费。
- 一个 frame 只能有一个 current material/optical profile；shared profile、world、epochs、material feedback 和 query owner 必须引用同一代产品。
- readiness 失败必须在进入 expensive pass 前返回可解释的 `pending` 或 `unsupported`，不得先分配再由 host safety guard 中止。
- 原“同一 source 连续三次 current C readiness 收据”若当前未受修改影响可直接复用（见 `.local/validation/transport-v2-A-20261226/slice-progress.json`）；修改准入链后在对应 CMU/切换点必要补证一次，不反复重跑。

### 域 B · Opaque Surface and Direct Incident（纳入完整 Transport 因果链）

范围集中在 `NativeSurface`、`LightDatabase`、`LocalLightWorkGenerator`、`OpaqueDeferredLightingPass` 和直接光 shader。

- 材质闭包独立携带 albedo、roughness、IOR、emission、height/derivative 和各 lobe 权重。
- 光源携带稳定 identity、radiometry、方向、作用域、visibility 支持和实际 PDF（含离散 PMF 与立体角换算）。
- blocked、clear、unshadowed 和 unsupported 贡献保持物理区分；AO 唯一归属；NEE/BSDF/Emission/MIS 同一光路只计一次。
- 最小判例与定向控制全部保留；若未改动其 producer/consumer 且已有有效收据可按影响分析复用，变更时先做 L0/定向 L1 风险检查，完整闭合后随 `T-FINAL` 复验。

### 域 C · Opaque GI Incident（纳入完整 Transport 因果链）

范围集中在 `GiSceneMaterials`、`GiSceneQuery`、`GiScreenProbes`、`GiSurfaceCache` 和 GI shader。首个实现保持 dense exact receiver 和有限精确 fallback。

- 真实黑、当前有支持的正入射、未知和 pending 分开发布；`unresolved_gap_sky` 等展示补洞与正式方向入射分离资格。
- closed furnace、open furnace、wall plus geometry、黑 world 及动态恢复控制全部保留且不放松原 ±3% 均值 / 8% 尾部等物理门。
- 超出 local light grid 的有限光源走精确支持路径；不要求在次级光学消费者尚未切换的混合链上单独反复跑全自然场景 B/C，同源自然 opaque + GI 在完整切换后集中验证。

### 域 D · Secondary Optical Transport（`T-CMU1` / `T-CMU2` / `T-CMU3` 联合闭合）

涵盖 D1（Reflection & Alpha）、D2（Glass & Medium）、D3（Transparent GI & OIT）的全部原有物理义务：

- **D1 Reflection & Alpha**：mirror、rough reflection、alpha continuation、source hit identity、continuation tail 归因与资源峰值约束。
- **D2 Glass & Medium**：真实 volume/boundary 身份、初始介质占据、TIR、Beer-Lambert、RGB extinction、fog directional incident、ordered interfaces；厚度代理、中心可见性、固定 opacity 和 fallback color 不得冒充完成。
- **D3 Transparent GI & OIT**：coplanar 片元、近远/反序、密集多层与容量溢出，保留完整 depth/primitive/RGB/alpha 语义及溢出未决。
- 施工期按实际因果边界划分为 `T-CMU1`（真实介质/边界/路径样本与任务状态/资源准入）、`T-CMU2`（光学结果资格、GI provisional、焦散/玻璃/透明归属与诊断布局）、`T-CMU3`（估计器唯一计能、`t-proof` 与工具观测迁移）；若三者消费者语义相互依赖，作为联合闭包完成 `CUTOVER_READY` 后一次性本地切换，不在中间状态强行跑混合链整机验收。施工期仅对高风险数学/介质/ABI 假设执行具名 L0 与有判别力的最小 L1，完整 D1–D3 已登记定向义务在链闭合后集中复验。

### 域 E / `T-FINAL` · Natural Integration and Product Performance（集中正式验收）

完整 Transport 候选达到 `CUTOVER_READY` → `CANDIDATE_ACTIVE` 且通过最小运行 smoke 后，集中执行本阶段正式 L2 验收：

- 运行 Classroom、Barcelona、Bistro 和 Atelier Lumière 正式代表镜头（native 与 0.67 scaled，覆盖 steady、motion、stop、reverse、first exposure、light/material 编辑与 capacity boundary），补齐 `t-proof` 义务。
- 先闭合 T-C1..T-C4 完整物理正确性与同源 Asset A/B/C 分解，再建立或复用合法同品质参考 RenderRef `A1`（将旧缺陷 `A0 → A1` 必要正确性新增成本单独记账），随后在同品质 `A1 vs B` 上执行 A/A 噪声校准与普通整帧串行 ABBA（T-P1）及 T-X1..T-X3。
- 任何物理域回归单独记账，不得用其他模块收益掩盖，也不得因旧脚本内部开关失效而复活已废弃旧 owner。

## 4. 统一 receipt 与分层验证口径

- **L0（构建与合同）**：在每个连贯实现批次完成后执行，含 typecheck、`verifyTestBuild`（仅在过期时重建）、具名 `node tools/test-node.mjs --strict <具体文件>` 与独立数值参考。
- **L1（判别性风险试验）**：仅当某个高风险假设无法由 L0 判定、错误将导致大范围返工、或 CMU 切换后需最小运行 smoke 时执行，使用单一场景/单一变量/单一注册 GPU oracle（持有跨 worktree 独占锁）。
- **L2（`T-FINAL` 集中正式验收）**：完整候选切换并确认生产链真实运行后，按 `plan.json` 集中执行原 T-C1..4、自然场景、合法 `A1/B` T-P1 及 T-X1..3。
- 复用已有合法证据必须核对源身份、构建 SHA、工具/诊断 schema、资产/镜头与设备能力；未受当前修改影响的已证原件直接复用，不重复运行无新增决策价值的测试。

每个正式或关键风险 receipt 保留以下核心字段（允许按实际迁移后的诊断 schema 携带版本/布局指纹）：

```json
{
  "status": "PASS | FAIL | BLOCKED | UNCOVERED",
  "snapshot": { "head": "", "dirtyHash": "", "untrackedCount": 0 },
  "scope": { "unit": "W0|T-CMU1|T-CMU2|T-CMU3|T-FINAL", "scene": "", "feature": "", "size": "", "scale": 1, "frames": 0 },
  "readiness": { "currentC": false, "worldReady": false, "epochsConsistent": false, "sharedProfileReady": false, "pending": 0, "unknown": 0 },
  "correctness": { "sourceIdentity": "", "visibility": "", "pdf": "", "lobe": "", "furnace": "", "energyRatio": null },
  "resource": { "transportBytes": 0, "totalBytes": 0, "peakBytes": 0, "capBytes": 0, "retiredBytes": 0 },
  "timing": { "cpuWallMs": null, "gpuP50Ms": null, "gpuP95Ms": null },
  "blockers": []
}
```

以下情况一律记为 `BLOCKED`（不签绿）：current C 不可用或未归属、采样期间 `dirtyHash` 变化、source/consumer/generation/capacity 不能归属、资源越过准入创建或触发 host safety abort、无合法 timed legs。

## 5. 施工节奏与停止规则

1. **W-BOOT → W0**：核对 HEAD、工作树、锁、已有合法原件与自然失败实证，建立简洁 Cost Card（实测/上界/未知分列），禁止在 W0 重跑完整自然性能矩阵。
2. **CMU 连续施工**：按完整因果闭包（producer→产品→ABI/WGSL/TS/诊断读者→所有直接 consumer→资源释放）连续实现，不逐文件停顿、不为混合链做整机验收、不堆临时兼容桥。
3. **验证前自检**：每次测试必须回答明确工程决策；优先最小具名 L0/L1。
4. **完整切换与集中验收**：受影响链达到 `CUTOVER_READY` 后一次性替换旧链、清理失效旧 owner，最小 smoke 后进入 `T-FINAL` 集中 C/P/X。

停止规则：

- **30 分钟停止重复诊断（不回退架构）**：若对同一失败/诊断循环约 30 分钟仍无新增判别证据，停止该重复循环并排查源码/输入/锁/设备后改换判别假设或继续独立实装；**不要求把尚未闭合的连贯 CMU 实现回退到旧绿色版本**。
- 连续两个独立技术假设被实际测量证伪，回到源码和物理方程重新设计，不盲扫参数或扩大样本凑绿。
- 出现未归属的资源峰值、设备失效或合同冲突时立即按真实根因处理；涉及公共 ABI、正式验收门槛或跨阶段边界时请求用户裁决。

## 6. 当前施工状态

- `TRANSPORT` 仍是唯一 active stage；历史 Slice A/B/C/D 收据保留在 `.local/validation/transport-v2-A-20261226/slice-progress.json` 作为定位与可复用前置材料，不拼凑为阶段签收。
- `W-BOOT`（`5e0250b7`）、`T-CMU1/2/3` 及三轮独立源码审查收口（`91844732` / `5e0983ac` / `e227f7ab` / `fc79d1ad`）已完成，正式结束 W1/W2 与 CMU 开放式补丁循环，进入 **`W3 / T-FINAL` 完整候选实机运行与集中验证阶段**（完整评估索引 `.local/validation/core-reset-transport-w3-2026-12-27/w3-transport-evaluation-index-r2.json`）。
- **已验证能力与明确支持边界（不伪造通过）**：
  - 20 项注册 `TRANSPORT` GPU oracle 中 **19 项通过**（含 `t-proof`、`t-ao` `838/838` 0 违例、`t-furnace` 全组通过、`t-glass-ordered-solid`、`t-source`）；原生 1080p 中庭反射 `48,864 / 48,864`、玻璃 `96,312 / 96,312` 与 Barcelona `18,424 / 18,424`（Cycles T1 能量比 `0.97501`）均达 `0` 未决，Classroom 运动轨迹 `0` 未决。
  - 介质与场景容量边界：`<= 4096` 三角无自交闭合二维流形 + 租约级 `"NEST"` 预证明支持最高 4 层有序嵌套 `exact-complete`；`> 4096` 三角未认证复杂介质仅允许孤立单壳 `depth <= 1` 准入（嵌套重叠严格 fail-closed 为 `wait-dependency`），开边界表面须走薄壁透射；`Lone Monk`（省去 52 资产）与 `Bistro` 超出 `78 MiB` `GiSceneLease` 精确世界预算，诚实报告 `partial-exact-assets` / `pending`。
  - 性能三分与 A/A 隔离：历史缺损 `A0` 不作同品质基准，`A0 → A1` 16 波段多界面物理输运必要成本单列（`.67 +91.04 ms` / 原生 `+161.53 ms`）；同品质 `A1 vs B` 8-leg ABBA 整帧净胜 `.67 −17.61 ms`（`175.14 → 157.53 ms`）、原生 `−35.48 ms`（`315.41 → 279.93 ms`）；同配置 `--transport-baseline coherent` 重复运行（`+0.41 ms`）强制标为 `AA_NOISE_BASELINE_ONLY_NO_AB_P`，仅作 A/A 噪声校准。
- **正式签发 `TRANSPORT COMPLETE`（进入 `W4` 前）待闭环或裁决的真实阻断**：
  1. `T-C2`：`t-refl`（`p1-refl-hit-light`）门 2b/2c 宽窗 `[0.44, 0.56]` `3 m vs 9 m` 视距偏轴点光高光足迹差异（光轴中心 `[0.49, 0.51]` 误差 `7.97% / 8.70% <= 15%`）与门 4b `r = 0.002` 纯镜面 `1-spp` 间接漫反射相对旧平滑 SHaRC 门的采样方差，以及中庭 `.67` 动态 `1..3` 条与 Classroom 静态 `2 / 78,418` 边缘亚像素未决；
  2. `T-C1 / T-C3 / T-C4` 自然场景域：中庭/Classroom 亚探针 GI `provisional-approx` 补洞、Classroom `localLights` 与 Barcelona `sunShadow` 未决、以及 `78 MiB` GI 场景租约覆盖上限；
  3. `T-P1`：移动端显卡首腿排空期空闲降频（`1935 → 360 MHz > 2%`）与 `GI → Shared` 作用域重分配使自动门保持 `UNCOVERED`。
