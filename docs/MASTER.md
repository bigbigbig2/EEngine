---
id: master
state: current
verifies:
  files:
    - docs/ARCHITECTURE.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/core-reset/plan.json
    - tools/core-reset.mjs
---

# EEngine Core Architecture Reset · 唯一现役进度

**目标**：通用 WebGPU、现代实时 AAA 画质、极致有效吞吐。源码优先；不以局部通过或历史成绩冒充整机达标。

当前阶段：`TRANSPORT` 已获用户授权，正在进行完整产品重构；`GEOMETRY_VISIBILITY` 已按原合同准出。

| 下一产品 | 状态 | 完整交付 |
|---|---|---|
| BASELINE | 已准出现状记录；原 B-C1 UNCOVERED 及生产 RED 永久保留 | 冻结事实、合同、受影响证据、实际正确基线与成本瓶颈 |
| GEOMETRY_VISIBILITY | 已准出；C1/C2/C3、G-P1 PASS | 真实几何资格、变化驱动、精确光空间可见性及双网格真实净胜 |
| TRANSPORT | 正在施工，未准出 | 统一材质、光源、方向入射、反射、GI、介质真实合同 |
| EXECUTION_TEMPORAL | 已获连续施工授权，依赖 TRANSPORT 准出后开始 | 实际需求执行、统一资源承诺、真实多信号时域与最终输出 |
| INTEGRATION | 已获连续施工授权，依赖 EXECUTION_TEMPORAL 准出后开始 | 实际同质量全栈、设备能力范围、整帧与生命周期目标 |

## 当前事实与授权

- 用户已授权连续逐阶段完成 TRANSPORT → EXECUTION_TEMPORAL → INTEGRATION；严格保留原真实依赖、C/P/X 合同、公共 ABI 及工作树所有权，不以授权代替验收。

- 冻结源：`cbed51b0d` 加现场未提交源码，`.local/validation/core-reset-preparation-2026-12-25T15-57-52-897Z/snapshot.json`；保留我方待验候选及其他 owner 原差异。准备前 GPU 锁为空、暂存为空。
- 第一、第二大卡仅在原真实支持域及原合同准出；第三卡未准出。原白炉修复后墙 .9610、球 .9103，仍未达原物理容限；真实劣路线与所有原红不重签。
- 准备提交 `b7fc005e`，只包含授权治理文件；BASELINE 已获授权并保留真实捕获失败，不改生产源、不开启后续产品。当前源及原27项其他/原有 dirty 文件全部字节不变。
- 产品依赖、现役准出及冻结风险只维护机器索引 [plan](core-reset/plan.json)、[issues](core-reset/issues.json)、[prior evidence](core-reset/prior-evidence.json)。历史正文见 [归档](history/core-reset-2026-12-25/README.md)。

## 实际基线与已裁决边界
- 实际 GTX1650Ti 中庭 128 个普通 GPU command：720p 内部均值 74.95ms / P95 77.97ms；原生1080p 均值148.71ms / P95 156.22ms。非同质量净胜、非连续 FPS。自然诊断真实光学首帧、raw HDR、设备/资源与工作事实单列。
- 原两旗舰 Barcelona/Lone Monk source A/B 身份有效，当前 C 实际保存；B→C 线性能量比 .90282/1.38191，仅归因观察。Classroom 真实 C 在 frame0 前 Native 材质绑定身份崩溃；当前 v3 B 未生成，原 B 不适用。Bistro 真 fog/reflection 消费同时仍受容量限制。
- 用户批准 B-C1 作为真实现状（包括实际失败）记录准出；原 UNCOVERED 不改签，Classroom C RED、当前 B 缺失仍是后续 T-C1/T-C2 必需合同。B-C2/B-C3 只核实基础观察、B-X1 仅归因、B-P1 已测量。实际新根因及原件索引见 `.local/validation/core-reset-baseline-2026-12-25/baseline-index.json`；保留源真值、原红和未来 T-C1/T-C2 必需修复。

BASELINE 正式裁决原件见 `baseline-boundary-user-decision.json`。

## GEOMETRY_VISIBILITY 真实准出（原合同）

- 统一真实源几何/代际与有界精确查询；未驻留子树按实际支持域保留未决及反馈，不能当透明或粗面真值。真实 WPO 近/远、Native winner、遮挡/Alpha、动态更新、事务中断和有限栈回放的正负控制通过。
- 局部 VSM 真页需求和采样身份已连通：两光源 230,400 接收点最终 0 未决；Spot 实际超出投影支撑接入现有精确查询，Point 保持确定性；cap+1 3,254/3,254 真溢出请求进入世界追踪。保留旧红与实际不支持的 OIT/Separate 光输运组合，不伪造已消费。
- 最终源码两实际中庭网格：104/104 精确资产，当前七个真实产品请求、产出、消费一致；Sun raw A/A 与 A/B 的 921,600/2,073,600 词逐位相等，局部未决与非有限 0。不是后续 Transport 的全物理等价签发。
- 同质量真实产品 A 是保留全部正确性修复的原完整刷新/重建及scalar需求路径，B 是差量/refit、精确标量回放、真实subgroup有序位归并和精确连续页word归并；两尺度各34个变更帧，实际复制5,542→102行，完整AS重建34→0、refit34。
- LocalVSM需求本身是真实主要成本。subgroup与精确连续页word归并的641×361实机冷/稳定/接缝/运动/cap+1共3,354请求词同命令scalar逐位相同，实际接收者及原画质门通过，标准能力fallback保留。
- 最终两尺度各256普通帧（含实际A/A）：.67 87.35→84.10ms、两方向−3.302/−3.208ms、严格上界−0.840ms；原生161.67→153.88ms、两方向−7.711/−7.868ms、严格上界−2.073ms。原工具双网格PASS，Sun raw逐位相同，实际LocalVSM页位图215词逐位相同（439/983有效请求）。
- LocalVSM普通scope342实际3.27→1.41ms、8.64→3.42ms，非整帧收益相加。原串行WG候选退役；已证的精确标量/需求特化为现役默认，硬件非合格及复杂几何域使用原精确fallback。前轮未证原件永远保留。
- 实测现役等价路径GPU整帧约84/154ms，距12.4ms挑战目标仍远；G准出仅证明几何/可见性产品的原C/P/X。真实材质/光源/白炉、反射/GI/介质等Transport义务仍独立，不将本次准出冒充现代AAA整机目标。
- 最终真实准出索引：`.local/validation/core-reset-gv-complete-2026-12-25/current-gv-complete-index.json`；先前未证索引与原件保留。实际测试渲染树隔离重建SHA完全吻合，最终默认仅启用已测路径并限定实际证明域；最终构建/治理通过，GPU锁释放、实际暂存空、未提交或推送。独立own overlay可与原冻结owner patch分开恢复。

## TRANSPORT 当前进度（v1.3 CMU 闭合与 W3 集中验证，仍未准出）

- 用户批准按 [v1.3 设计书](EEngine_Core_Architecture_Redesign_v1.3_zh-CN.md) §16.1.2 与 [Transport v2](core-reset/transport-replan-v2.md) 统一 CMU 施工与集中验收（保留原 C/P/X、公共 ABI 与历史红门；旧 Slice 定位保留 `.local/validation/transport-v2-A-20261226/slice-progress.json`）。
- 继 `5e0250b7`/`91844732`/`5e0983ac`/`e227f7ab` 后，提交 `fc79d1ad` 已闭合三审 4 项收口（`transport-proof` 缺证拒过、拒把 CPU 编码与焦散未读回标为 GPU 完成、焦散 `caustic_indirect[3]` 未决纳入资格、预约分片 `backed` 与 `callerHeldLease` 防重复计费/越界及混合批次守恒）并完成 W3 实机复核（`.local/validation/core-reset-transport-w3-2026-12-27/w3-transport-evaluation-index-r2.json`）。
- 20 项 `TRANSPORT` GPU oracle **19 项通过**：闭合 `345` GI AO 重复乘算后 `t-ao` 全绿（`838/838` 0 违例），`t-furnace` 全绿（墙 `.9881`、球 `.9793`、粗层 `.9715`），修复 `GiLightGrid` 平行光 `castsShadow` 后 `t-refl` 门 1/2a/2d/2e/3/4a 通过（仅余 3m/9m 宽窗视差与 1-spp 镜面间接方差红）。原生中庭反射 `48,864`、玻璃 `96,312` 及 Barcelona `18,424` 均 0 未决（T1 比 `.97501`）；Classroom 运动帧 0 未决（静态余 `2`）；Lone Monk/Bistro 暴露 78 MiB GI 租约与 >4096 三角复杂介质单层边界。
- 性能（`A0→A1` 16 波段介质输运必要成本单列）：`A1 vs B` 整帧 `.67` `175.14→157.53ms`（`−17.61ms`）、原生 `315.41→279.93ms`（`−35.48ms`），`coherent` A/A 仅 `+0.41ms` 校准；因首腿降频（`1935→360MHz`）、`.67` 动态余 `1..3` 未决、`t-refl` 残余及自然场景 `gi/localLights/sunShadow` 未闭，保持 ACTIVE。入口：`npm run core:status`、`npm run core:plan -- TRANSPORT`、`npm run core:check`。
