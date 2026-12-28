---
id: transport-replan-v2
state: history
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
    - engine/src/render/gi/GiSceneLease.ts
    - engine/src/shaders/authored_sphere_sample.ts
    - engine/src/shaders/light_attenuation.ts
    - engine/tests/oracle/p1-refl-hit-light-gpu.mjs
    - engine/tests/oracle/transport-product-proof-gpu.mjs
    - tools/diagnostics/lib/transport-proof.mjs
    - tools/diagnostics/short-bench.mjs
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

## 6. 当前施工状态与 W4 前置升级说明

- `TRANSPORT` 仍是唯一 active stage（**未擅自签发 `TRANSPORT COMPLETE`**）；历史 Slice A/B/C/D 收据（`.local/validation/transport-v2-A-20261226/slice-progress.json`）与前两轮 W3 评估收据（`.local/validation/core-reset-transport-w3-2026-12-27/w3-transport-evaluation-index-r2.json` 及原始 `oracles-r2/t-refl--p1-refl-hit-light.json`）全部原样保留。提交 `e8c606af` 的最新闭合收据见 `.local/validation/core-reset-transport-w3-closure-2026-12-27/w3-closure-evaluation-index.json`。
- **本轮已闭合的 W3 物理与归因项（零阈值放宽）**：
  1. **`t-refl`（`p1-refl-hit-light`）同世界虚拟视点物理对标与 20/20 Oracle 全绿**：在完全同一静态 3D 世界空间、同一 `9.0 m` 虚拟视点 `C_virt = (0, 0, -3)` 及水平镜像配对真实出射方向 `V` 下，4 类材质（`matte-diffuse` `.0054/.0057`、`glossy-gold-metal` `.0821/.0134`、`dual-lobe-clearcoat` `.0164/.0122`、`unclamped-hdr-emissive` `.0002/.0008`）全部严格通过原 `<= 0.15` 门限（同时保留 `3 m` 错位视距 `.4334/.4054` 诊断对照）。注册的 20 项 `TRANSPORT` GPU oracle 现已 **20/20 全数通过**。
  2. **1-spp 镜面间接光物理均值与重建噪声分离**：门 4b 独立 `T0` 解析辐射度积分（`1.5694`）证实 1-spp 反射间接漫反射物理均值无偏（实测 `1.6748`，`T0` 相对误差 `0.0672 <= 0.15`，单帧均值一致性 `0.0146`，收敛无偏 MC `relRipple = 0.1036 < 0.12`、`p05/p50 = 0.817 > 0.55`）；单帧未滤波 1-spp 采样方差（`relRipple = 1.3521` vs 理论伯努利 `1.297`）及 `r = 0.30` 粗糙镜面次级互反射的主路径 `SSSR` `2x2` 降噪能量衰减（`59%`）明确归属 `W5 / EXECUTION_TEMPORAL`（`E-C2` / `E-X2` 命中距离虚拟重投影多信号时域/空域重建）。
  3. **有限半径球形光源 Delta 与连续采样统一**：在 `authored_sphere_sample.ts` 与 `light_attenuation.ts` 建立单一定义（含无灾难性消去误差的正交残差 `perp = offset - direction * dot(offset, direction)` f32 射线球求交）并贯通 `LightDatabase`、`megalights_v2`、`gi_surface_cache_cwbvh8`、`gi_surface_cache`、`gi_dynamic_local_shadow`、`gi_forward_incident`、`solid_glass_refraction`、`refl_hit_light` 全链（`smooth <= 0` 统一使用球面距离窗口 `max(d - r, 0)`、球内 `d <= r` 返回确定 `0.0` `known-zero` 而非假 `pending`、外部 $L_e = I \cdot W_{\text{surf}} / (\pi r^2)$ 精确守恒 Nusselt 余弦照度 $E = I \cdot W_{\text{surf}} / d^2$；`smooth > 0` 统一使用采样点距离窗口与二次平滑因子并支持球内出射命中）。
  4. **自然场景引擎侧伪未决清除与真实边界收口**：修复 `megalights_v2` 贴面 `RectAreaLight` 法线偏移内空区间伪未决、为 `OpaqueDeferredLightingPass` 与 `SunShadowPass` 补齐 >7 层不透明 Alpha 镂空 `prepareAnyHitFrontier`、移除 `refl_hit_light` 粗层不透明 Alpha 表面 `solid_bounds` 误退（`origInvalid 2 → 0`）、前置保护 `t <= 0.0005` 防止 `t = 0` `u32` 下溢 `NaN` 并闭合 `gi_forward_secondary` `< 0.5 mm` 贴面光源空射线区间伪未决（`directReason=21` `1 → 0`），使 **Classroom 静态 `reflection` 达 `78,485 / 78,485` `exact-complete`（`0` 未决）**。其余自然残余不再盲目追逐边缘：Classroom/Barcelona 亚探针缝隙 GI 诚实标为 `provisional-approx`（`0.018% / 0.728%`），Classroom `localLights` 未决源自 Blender Cycles 未支持节点材质（`frostedGlass` / `dayLight_portal`），Barcelona `sunShadow` 未决源自 `> 45 m` 远景树冠 VSM / 透射玻璃着色诚实标记，极掠射 float32 ULP 边（`0.002%..0.011%`）保持几何正面严格检验。
  5. **稳定 P0 `1950 MHz` 下 `A1/B` 全账闭合与 16 轮输运成本无重叠硬件归因**：采样窗口紧贴 32 个活跃 GPU 计时帧后，原生与 `.67` 共 16 腿全部稳定锁定 `1950 MHz`（`0%` 频偏，消除序列化期 `360 MHz GpuIdle` 假警报）。`A1 vs B` 整帧净胜双网格 PASS：原生 `1080p` `318.78 → 278.57 ms`（**`−40.21 ms`**，95% CI `[−58.18, −22.24] ms`，由非 pass `command.clearBuffer` 消除 **`−33.78 ms`** 与 pass 域 `−5.89 ms` 守恒闭合；`GI` 与 `Shared` 迁移系 `Scope 322 → 400` 作用域重标）；`.67` 缩放 `173.73 → 156.66 ms`（**`−17.06 ms`**，含 `clearBuffer` **`−15.93 ms`**）。无重叠硬件时间戳直接写入两份收据 `waveAttribution.costAttribution`：`B` 原生每帧 `2,326` 个 `Scope 400` pass（核耗时 `158.36 ms`）加 `327` 个交错 `Scope 326` 内联 Alpha pass（核耗时 `5.77 ms`），其中 **`143.42 ms`（`Scope 400` `139.01 ms` / `202` 个活跃 pass + `Scope 326` `4.41 ms` / `60.2` 个活跃 pass，服务 `486,613` 次有效光线弹射 + `35,313` 条局部阴影 + GI 前向追踪）为物理必要光线与内联 Alpha 核成本**，而 **`21.79 ms`（`Scope 400` `2,124` 个空/微 pass `19.35 ms` + `Scope 326` `266.8` 个空 pass `1.36 ms` + 严格相邻/跨波段屏障间隙 `1.08 ms`，`.67` 下为 `11.40 ms` 调度开销 vs `82.58 ms` 物理活跃核成本）为 16 轮多 pass 静态分块调度开销**。
- **获用户授权后已完成的 W3 收口、`W4-PREREQ-1/2` 结构性切换与首批 `W4` 减负实测（`.local/validation/core-reset-w4-prereq-and-transport-2026-12-27/w4-prereq-evaluation-index.json`）**：
  1. **W3 收口**：保留全部历史原件与 `T-C1..T-C4`、`T-P1`、`T-X1..T-X3` 原有物理门槛；单帧 1-spp 镜面采样噪声与 `r = 0.30` 粗糙镜面 `SSSR` 重建能量损失明确归入 `W5`，结束 W3 局部边缘修补循环。
  2. **`W4-PREREQ-1`（统一 `VirtualGeometryResidency` 压缩页与世界空间 `CWBVH8` 光线查询）**：在 `GiSceneLease`、`GiSceneQuery`、`gi_cwbvh8`、`solid_glass_refraction`、`gi_secondary_medium_exterior` 中一次性移除全场景 `36 B/tri` 扁平解码三角缓存与 `16 B/tri` 重复 Core8 内联元数据（`residentDecodedTriangleBytes = 0`、`residentInlineAttrMetaBytes = 0`），改为直接解码已驻留 VG v5 压缩页并配合受绑定/预算严格上界约束的有界 `hotTriangleCache`，缺页严格返回未决而非 `ray miss`。**32 / 32 注册 GPU oracle（12 `GEOMETRY_VISIBILITY` + 20 `TRANSPORT`）全数 PASS**；三大旗舰场景 `ResourceAccounting` 实测全部升级为 `global-exact-assets`（`0` 省略资产）：**Lone Monk `188 / 188` 精确资产（`1,432,813` tri）** `WorldSceneQuery` 缓冲由 `50.20 MiB`（残缺场景）降至 **`22.51 MiB`**（`−55.2%`），整机 `peakBytes` 由 `845.39 MiB` 净降至 **`770.50 MiB`（`−74.89 MiB`）**，旧新重叠 `54.17 MiB` 干净退役归零，VG 页池容量保持 `90,699,264 B`（`0 B` 扩容）；**Classroom `236 / 236`**（`WorldSceneQuery` `8.78 MiB`，峰值 `1005.58 MiB`）；**Barcelona `81 / 81`**（`WorldSceneQuery` `18.50 MiB`，峰值 `798.91 MiB`，反射 `18,429 / 18,429` `0` 未决）。
  3. **`W4-PREREQ-2`（保守活跃域分块与单 Pass 多间接派发合并）+ 首批 `W4` 次级漫反射 `GiSurfaceCache` 只读复用**：通过 `SecondaryReceiverBound`、`RendererCore` 折射可见瓦片位图与 `SecondaryTransport` 同 compute pass 存储屏障合并，在零同帧 `GPU→CPU→GPU` 回读和零路径截断下，将中庭原生 `1080p` 每帧 `Scope 400` pass 数由 **`2,326` 降至 `104`（`−95.5%`）**、交错 `Scope 326` pass 由 **`327` 降至 `0`**、硬件 GPU 时间戳空波段/pass 调度开销由 **`21.79 ms` 降至 `0.85 ms`（`−96.1%`；`.67` 尺度由 `1,242` 降至 `57` pass、`11.40 ms` 降至 `0.42 ms`，`−96.4%`）**；`gi_forward_incident` / `gi_forward_secondary` 对真空/空气中粗糙介电漫反射次级命中只读复用成熟 4x4 共面 `GiSurfaceCache` 并对 `depth >= 2` 尾部启用累积吞吐量无偏俄罗斯轮盘赌（`t-furnace` / `t-medium` PASS），将活跃弹射压降至 `.67` `213,153 → 184,162`（`−13.6%`）、原生 `486,613 → 453,768`（`−6.7%`）。
  4. **锁频 `1935 MHz` 整帧账本与下一批 `W4` 高杠杆目标**：16/16 腿稳定 `1935 MHz` 下新架构 `A1 vs B` 整帧净胜 PASS（`.67` `183.91 → 165.64 ms` **`−18.27 ms`**；原生 `325.91 → 289.07 ms` **`−36.84 ms`**）。对比 W3 扁平展开缓存 `B`（`157.45 / 280.05 ms`）如实记账 `+8.19 / +9.02 ms` Turing 页直读解码与寄存器交换成本；硬件归因显示剩余耗时集中在 `HybridReflectionsRuntime` 主反射种子仍固定派发的 `12` 个空静态分块（原生 `~10.4 ms`）以及尚未接入多级锥形辐射度缓存的 `~35.4 万` 次实心玻璃内弹射与光泽反射路径，作为下一轮 `W4` 专攻目标。


### 目标导向 Cost Card（2026-12-27）

原件核验：`w4-tp1-native-100.json.gz`、`w4-tp1-scaled-067.json.gz` 均匹配原 SHA，旧 `e738ae34→4c1a4d180` 实际渲染差异 SHA `325c5f2c02179bb498a03b143affe9890d35b52358c0822bc694f1eb2dfb9db2`；两臂都消费新版 VG/邻域候选，旧内部 A/B 不能单独归因 VG。当前旧 W4 B 精确计时归因：native GI+Shared 区间并集 `216.59/289.07ms`，其它 `72.48ms`；.67 `122.93/165.64ms`，其它 `42.72ms`；453,768 次活跃弹射中 Glass 349,972（约77%）、reflection 103,796，源级 exact fallback 0。真实必要：连续玻璃瓣（中庭真实 transmission .93/.97，roughness .018/.015）、当前几何/介质/光源及全部正支持。不能将其改称 pure-delta 或用含旧缓存的性能值签发。

| 迁移单元 | 实际减少工作 / 已证 | 代价、未知与下一裁决 |
|---|---|---|
| 窄实际异构 Native 源域 | 2–4 独占 membership 替代每波计数前缀/散列排队；真实玻璃/清漆旧队列与真新路径零→正→零，192B 物理记录逐位同。实际 atrium 4 routes、310 次调用/帧、1240 个维护 dispatch 不再执行。 | 多 route 仍读 membership，保留宽域和原队列 fallback，不把 dispatch 直接算毫秒。额外 16B/route 私有设置。 |
| 透明实体内部 CWBVH | 当前 Morton 反查复用实例根记录未使用 y，不分配新几何数据。真实 GPU cached/uncached 14 控制（近 opaque、同距竞争、缺源、t=0）物理字段逐位相同，缺失子树保持 UNKNOWN，实测 TLAS 访问 5→2；所有兄弟子树按实际 t 重测。 | 无额外 buffer/binding，增加 source lookup/重测候选兄弟，正式净成本与自然完整 C 仍待真实资格。旧全域 root fallback 可切回。 |
| W5 光学信息重建 | 当前 Glass 之前只写零 motion、合成单 RGB；迁移真实首事件方向族、PDF、实际世界终点/身份，镜面虚点仅在单 delta、实际几何平面、同像素以及真实端点资格成立时产生；粗糙/透射仅真实方向/端点指导拒绝，不假定镜像。 | 可选紧凑 96 B/实际借用 lane；真实物理 owner 就绪后才预约，预算不足保留全精确输出；未证明的新稀疏采样不得启用。大收益须来自真实新样本减少与动态等质量重建，而非继续削减空调度。 |

实机原件（SHA256）：`.local/validation/core-reset-goal-attack-2026-12-27/transport-secondary-source.json` `15d4a75e5c3f127211e38c27c82b6b9ca731b413be5fb91c19b0248653164c3c`；`transport-solid-spawn-inverse.json` `3b990b9826fbac58cac161ab94e8ba1c5dd1edb9e2ea11d1037ea6d02aafdedb`；`.local/validation/short-bench/quick-1798377360966.json` `543746d84de179fa16eca669dd8b85b3595e35cf07073fefc78a6c1f09a638e6`。诊断 A/B/B/A 仅 8 帧/腿，完整普通 GPU 区间；不改正式 32 帧/腿门、无预检签发。当前仍 caustics provisional、正式 C/P/X 未签；不能将物理候选或时域数据接口当成最终产品准出。

**W5 真正减少新样本的首个独立产品证据（未签 E/T，capture-only）**：`transport-glass-ordered-solid-optical-guide-r2.json` 保持中心 6912 原 Fresnel+Beer 控制，首事件实际反射/透射 606/14274，PDF 最大误差约 `4.23e−8`、真实镜像虚点静止误差 <0.000008px、相机平移后 44 个物理对应最大运动 1.34px、独立解析误差 <0.000912px。实际粗糙/透射未冒充镜面。后接窄静态光学分布的稀疏 8×8 receiver history（32 B/实际有槽像素，4 B/屏幕 tile，FP32 场景线性、独立于亮度的四相位固定探索）：`transport-static-optical-history-r2.json` SHA `c1e473485a78e3e29f425ade7f26ec8883ffe55429ca81c0643c130c3c4b111c`，两个独立 8+4 个真实观测帧窗口，14760 实际正 receiver，四个稳定相位平均 fresh=3690、reconstructed=11070（−75% 实际新 path；非整帧毫秒），原中心物理 RGB 均值最大绝对误差 .00749/.01199，pending=0。真实 camera 变后首帧全 fresh；原地作者材质更新第一轮 RED（复用11040）保留，修复实际 Native 作者版本未发布缺口后，旧 publication pending 帧强制 dense，当前新黑源实际 RGB=(0,0,0)，两者复用均0。严格拒绝当前缺页、Alpha、VT、WPO、physical/方向太阳、Fog、临时 GI cache；普通生产默认仍密集，GPU 原件属于被测 source `81afe87f…`，不能充当当前最终 source/动态中庭 P。需要成熟当前路径重连/概率再权重与真实动态质量，不能将窄静态证明外推为通用降采样。

**同当前有效源 `c08a17e5…` 的最终局部复核**：Glass `transport-static-optical-history-accounting.json` SHA `18f28bb212ccb96aee44c26e225f297a84e065dd7fe5c51eae1e8ec7e7849ca9`，实际 no-demand 后 fence ResourceAccounting guides/history/adapter 实测 0B；名义已销毁 GPUBuffer.size 非显存占用。反射真实缺陷：`eval_history_tap` 的当前随机 endpoint identity 同历史严格相等只适用于同一路径对应，而不是粗糙瓣的随机方向积分；合法世界亮面/黑环境样本本属于同 receiver 分布。窄静态真实源证明下复用已有 meta 的独立 own-count，禁止插值算鲜活观测，动态/作者代际撤销 aggregate 资格，不伪造虚拟运动。实际 `r=.30` 640×512 的 2×2 路线 16 个预固定真实帧×81920=1,310,720 输入，23119 混合实际亮/黑端点 receiver，对同一 raw CPU 均值总能量误差 `0.000979%`、最大 .015625（RGB9E5）；全场 temporal/CPU=`0.99999047`，实际 spatial polish/CPU=`0.97539353`，后者仍为本夹具的滤波偏差诊断，不冒称旧大腔体 59% 衰减已经整场修复。camera 真移动后旧 own-count 最大1。原件 `transport-static-reflection-estimator-final.json` SHA `a858921beef53cbc4ad9c425724e715e66f203b35bb5e3c52693bda7b0d98cc8`。两个重建候选仍是 capture-only，不是通用动态产品或 P 签发。

**独立动态 proposal 路线止损（不是继续堆技术）**：选择历史 root seed 只是随机测度，不是旧 radiance；每次选中后重新执行真实当前介质/几何/光瓣/可见性，按合并测度正系数补偿，独立 CPU 枚举 5/5。原 `321b9c46…` 试验实际 GPU 8 静止 + 8 连续移动控制，旧 root 27672/31123 个，静止同 seed 物理 raw 全逐位相同；移动同 seed 21205 个有真正当前值变化，当前 Fresnel/Beer 均值最大误差 .01330/.00431。物理正确性 PASS，但仍每帧约14760真实 full path、空间 std 比原独立 dense 观测高约27.5%/36.3%，无新路径减少。**该弱代理 seed-only 方案成本/方差 NEGATIVE，从活动程序删除**；完整失败性能裁决/实现可恢复于 `retired-seed-proposal/overlay.patch` SHA `e89ed792e8a636aa1d67c1e818ee56fd0e2884644d44c0ba1ac87e4310a5fa45`，实机 `transport-glass-optical-proposal-r2.json` SHA `9253b470f62e4e5ef2cb6442ffcbfcbadde3924790aa5d43f8166d627c738f1d`。不由这一结果否决成熟当前 path-shift/conditional reuse；它否决了只换随机种子仍全重跑的实现。下一关针对实际 dominant Glass 的真实已省前缀/可重连尾部：逐段当前几何与严格 lobe/medium/selection PDF/Jacobian 成立才重连、真实当前遮挡与目标密度、无条件正 support 及 fresh fallback；计实际节省的 world-query/光材 solve，而非复用 seed 个数。不能在未给出同质实测动态画质/成本前把静态四分之一探索外推到中庭或开启高风险默认。


**当前整机决定性成本观察（非 P）**：恢复原已验 `c08a17e5…` 活动源、所有生产效果和 104/104 资产，`.local/validation/short-bench/quick-1798380995974.json` SHA `8cf2cb9d9b4f6565d057346a9f49a48aa1ad7778df412e85bfd81cb5809b9ca1`，GTX1650Ti 1935MHz，一组预定8普通 GPU command 均值297.212ms（286.00–307.09），Share400=172.65ms、GI screen probes=28.46、Sun真实active tiles=18.77、GI world=10.04、Mega temporal=8.17、GI half resolve=8.06。无候选近似、无正式P，caustics 仍 provisional。真实11 solid/163 source rows、0缺页。源 `examples/modules/hello-standard/scene.ts` 证实7 guardrail、3 倒角 slab、1 sphere；10实体是真实凸倒角源形，不可将 .018/.015 连续粗糙 NEE 改为 ideal delta/box。现有 `SecondaryPackedSolidCertificate` 真实 triangle/convex、`secondaryUniformMediumSlots` 实际无纹理光学源可支持下一局部内部解算：真实已采样光瓣方向与真实主面三角证据、仅当前 t 区域真实重叠几何资格，实际同距/边缘/近 rail 等全部精确 fallback，不靠场景特判或 AABB 冒充三角真值；保留真实 NEE/Beer/RR，优先消除完整 owner TLAS/BLAS/Native 调度后再评估合并内部事件。当前源尚未实现该局部 solve 或通用动态低样本重建，禁止冒签与预报毫秒。


**W4 真实局部实体查询止损（2026-12-27，非 P，完整负证据）**：实际 GPU 解码 11 个真实中庭玻璃闭壳中严格全局凸证书 0/11（量化后真实几何，不能冒称理想盒）。全局凸候选实机 11 控制逐位精确，真实严格内部 BLAS 2 节点/12 三角 → 0/1，等距、重叠、缺页及旧代际严格 fallback；自然 A/B 启用证书 0、故不能从 323.06/327.42/330.19/330.82ms 归因性能。原件 `.local/validation/short-bench/quick-1798382603024.json` SHA `27a79253eabc69d7cc69194f7c84593b68e6d82fef48b82dc2abeaf0dd83055e`。
- 改用完整实际 packed 三角投影的局部空棱柱，只在所有非端面真实三角投影不交开矩形、实际出射有限线段严格在区间且原 watertight 真实端面命中时跳过 owner BLAS；世界 sibling/等距、重叠、缺页及原全部连续瓣 NEE/Beer/RR 不变。实际局部棱柱 10/11，305 个独立 query 调用/帧（不是路径数），CPU 真凹 L 闭壳 5/5 定向控制、GPU 11/11 真物理字段等价、9408 连续粗糙 .018 原真实玻璃接收者及 37632 FP16 HDR 词同相位逐位一致、pending 0。实际 `quick-1798383044924.json` SHA `c79f69ac386b2430a056cd0dc780448ecbcd1b121c6db043df0dbcd6f19395fc`；`transport-solid-face-prism-r2.json` SHA `d7a7e078c1f807374ff4466f80f37c77eab520082e859016735a2df442bc42b7`；`transport-solid-face-glass-r3.json` SHA `60bc7c26eab27f45d85c4e15f0d63479e7a0afd67325aa9ff69bf0c4c4fe6768`。同源 1935MHz native 实际普通 ABBA 322.56→331.62、325.17→326.60 ms，双方向 +9.06/+1.43ms，原件 `quick-1798383142251.json` SHA `2ffa0205ec3cbbf55b42f08cba4f2b51797371a718534afecdd9a312b6a65682`，不可采用。
- 一次针对真实重复解码因果的替换，CPU 仅发布同一 GPU 原始读回实际坐标/primitive 索引及 prior 实际地址排序（11808 B/11 预约）；运行时查询局部不再解码 packed prior/target。当前源 `593c993c…` 实际物理两个 oracle PASS：`transport-solid-face-predecode.json` SHA `3f17e86588dbe1e8953c72cea350d7d946c6941aabd755ddb20b77744269df37`，`transport-solid-face-glass-predecode.json` SHA `2d461da8a194b133981cd0cbc006e3306809c2f73b0399cc9da0aecbc2a57334`；实际 10/11、305 次/帧仍覆盖。原生普通 ABBA 323.51→327.84、326.84→325.33ms，方向 +4.32/−1.51ms、均值 +1.41ms、无净胜，`quick-1798383410163.json` SHA `734e7259d0b5181fc26914f88a8a8d6ec4105816ad63c4f8ae6d462fbd8ab9c5`。**退役整个候选，不在活动路径保留额外 PSO/表/绑定**。完整三版恢复 overlay `solid-face-convex-negative` `7d0ebb53f0def1e95b32444f3a8dbbe4ea6a26602351bf83cc160a3e97f9e064`；`solid-face-prism-negative` `56e4aec7a85f44368371088520fbbd22ee5803a30b6b4b315cb4a4c90e009694`；`solid-face-predecode-no-win` `dd0ffc2d352405d00e07cc3b562e361d0be747fed102e6b4e56d19d9312e1f02`，均在 `.local/validation/core-reset-goal-attack-2026-12-27/`。所有失败原件完整保留。活动树 32 项恢复至原逐字节 SHA、HEAD/暂存不变。局部查询删除非重点是实证结论，不增加同类局部方案复测；转当前真实光源支持域及有效样本工作，其后重连/coherent 路径需独立实证。


**真实源支持域/有效样本取舍（非 P）**：统一现有 GiLightGrid 的实际 f32 射程与 delta Spot 锥严格零贡献证书，所有有限半径/无限/复杂的真实光源保守保留，实际页/global 两类 tail 全支持。当前共享 secondary/forward 从条件域内真实均匀选择并补偿（不是丢灯）；131 光源独立 GPU 枚举实际全索引及两级溢出，页成员944→623、322 个严格零锥及1个保守补位，8个真实位置确证正贡献0遗漏、同一实际样本条件均值逐项相等、其中一个二阶矩降低32.8%。源 `73ab2641…`，`transport-source-support-r2.json` SHA `cb80b9a45dcdee585b0772e0cf3097907ccd72cbd298beb19684eaeedd2d3089`，真实 Forward `transport-source-support-forward.json` SHA `8c9f089faad16add37491da1b802036fb12f8c77e75f9fb93a688a2348158c71`。中庭 9 真灯，page entries 8976→7955、2059 真零锥、额外保守范围补位；实际 Native 1935MHz 319.54→329.04、328.31→329.70 ms，+9.50/+1.39ms（增加真实正贡献 shadow 查询概率），`quick-1798384120611.json` SHA `b93e2c4430dee37fa4873cc946510d0c074d84a35e528e187b57c894dfdf517d`，非净胜。
- 一次因果替换：借 compact Top-K 每页原来 unused 最后一词，当前 1–31 灯（加速宽度，绝非 admission 阈值）带 validity marker 的精确原索引零贡献 mask，无任何额外 GPU bytes；原全灯离散选择、随机相位、PDF补偿、正灯 shadow 概率逐项不动；仅当已选原真实灯严格无正贡献才返回真零。宽131灯及不支持范围 full fallback，实际 compact9灯域7/5/6，真实固定原索引各4样本验证严格零，不增加 unknown。当前源 `99d5ca8c…`，`transport-source-zero-mask-r2.json` SHA `724b16a1814260bc0ef9dd21327aabae9778019e03909d6ee11ace8803e91d7a`、真实 Forward SHA `e72028230bca0ebac8b53d6c65adf9af651c5433f42eaa103cfad4b0f87a2376`。中庭真实 12,167 页 compact mask（原 buffer0额外字节）普通 ABBA 323.46→325.51、324.20→325.04 ms，+2.06/+0.84ms，仍无净胜，`quick-1798384494669.json` SHA `8e0239a76fc260f05e74113a9b046c3dee48bc723947ed7cba6dbeb2082daa68`。**两个候选全面退役、原有效活动源码逐字节恢复，不将更低方差冒称低成本**。完整 overlay `source-support-conditional-cost-negative/overlay.patch` SHA `45b1371d4e8b11fa6e61d951a63e145f1828532fd1818a82061c503818c2c060`，`source-support-zero-mask-no-win/overlay.patch` SHA `786ab7763bb04b50c8901c06a289e19f4bb203db4c027cefe06b982b8fbd26d4`；原失败、正物理、负普通性能原件保全。未改原 C/P/X。
- 下一以真实路径前缀/条件后缀为重心。成熟原始依据 [GRIS/ReSTIR PT 2022](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/index.html)、[Conditional ReSTIR 2023](https://research.nvidia.com/labs/rtr/publication/kettunen2023conditional/)、[RTXDI ReSTIR PT 实际接口](https://github.com/NVIDIA-RTX/RTXDI/blob/main/Doc/ShaderAPI-RestirPT.md)。采用其真实重连数据契约/条件权重，不直接移植 RTX/DXR 性能结论；明确 donor/target 真实 measure、端点 Jacobian、双向当前可见性与原独立 fresh 支撑。没有真正少做完整路径的候选不称突破。
