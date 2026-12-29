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

**目标**：通用 WebGPU、现代实时 AAA 画质、极致有效吞吐；复杂真实场景的物理及动态品质接近独立原生参考。真实源码为事实，完整生产结果才是成果。

**唯一施工入口**：[Transport × Execution/Temporal 联合生产迁移](core-reset/transport-replan-v2.md)。用户于 2026-12-28（UTC+08）认可本设计并要求治理准备。用户已明确“行，开工吧”，现进入 **SOURCE_MIGRATION（§20 减法架构；同一现役源场及紧凑Native owner；生产迁移/必要局部真机控制，未准出）**；原 `TRANSPORT` 正式状态仍 ACTIVE、未准出。

| 正式产品 | 状态 | 独立准出边界 |
|---|---|---|
| BASELINE | COMPLETE；原 B-C1 UNCOVERED / RED 永久保留 | 真实现状冻结与证据资格 |
| GEOMETRY_VISIBILITY | COMPLETE；原 G-C/P/X 合同 | 真实几何、可见性、双网格同质量净胜 |
| TRANSPORT | ACTIVE；T-C1..4、T-P1、T-X1..3 仍 UNCOVERED | 真实完整物理与生产净成本 |
| EXECUTION_TEMPORAL | AWAITING_APPROVAL（形式依赖 T）；相交实现纳入同一联合候选 | 真实工作、资源、动态多信号、净成本；不得提前签发 |
| INTEGRATION | AWAITING_APPROVAL（形式依赖 E） | 完整场景、真实质量/性能、设备范围与生命周期 |

## 2026-12-29 08:53（UTC+08）减法架构阶段检查点

- **仍为 SOURCE_MIGRATION / TRANSPORT ACTIVE，非整卡准出。** 最新真实1080p动态中庭普通诊断仍为254.272ms（8帧，GTX1650Ti，`quick-1798503299863.json`），严重RED；不是同质P，不得声称引擎目标达成。
- 以用户授权的 `0e63b9eb9` 检查点为基准，大幅移除原生产重复职责、旧路径及未使用资源。保留真实几何、材质、可见性、复杂光学精确余项；历史参考不参与默认生产。
- 当前可独立复核的源码成果：普通场以实际独立源实例、真实物理仿射、当前源代次和实际切片为依据，源局部表面区域替代世界环状双平面寻址，当前源生产/读取/预取/焦散共用该区域。源几何/生命周期局部更新；全局query lease变化时仅保留确实不变的源/材质支持，旧I只能作内部预测，旧D撤销并实际重评。
- 真实GPU集中控制 `source-local-card-production-gpu-03.json` PASS：相交源独立、薄面/错源/旧代次拒绝、同源实际出生/屏幕及世界物理余项、旧I预测隔离、真实焦散核不变。原始构建源 SHA256 `1c5bfc8e23225535f5d9b8e1d6c9228caac6b9070a20ae2e9392758168079344`，在本次独立checkpoint中精确恢复并核对。原件均保存在 `.local/validation/core-reset-slim-preparation-2026-12-28/`。
- 上一局部闭合界面单步完整A/B的真实物理一致性原件保留；新多界面local continuation候选未通过完整物理验收，明确不属于本checkpoint。仍须以完整新生产链做自然场真实质量/性能闭环，不能以局部C或净删行数代替T-P。

## 2026-12-29 09:22（UTC+08）真实局部多界面光学阶段检查点

- 真实GTX1650Ti同帧同源A/B `local-solid-prefix-full-physical-gpu-04.json` PASS（完整build源码 SHA256 `45bbfa3385cc00db81c0e9920e5b1d4c087e51e1fbbc78a7a98680df920cd0da`）。1024原始真实path，923在第一局部工作片真实处理1136界面，1136真实当前NEE债已付清，142正源贡献；1024/1024最终路径深度、RNG、介质、物理状态与实际出射逐位相同，双方真实survivor=0。首个继续global frontier 857→503；参考第12波后、候选第11波后实际归零。测试排除纯队列槽，不排除真实终止标识、物理状态或实际出射。
- 实际局部闭合单源几何、原物理Fresnel/Beer/RR及当前世界竞争证明、当前正光源债集中处理。真实未解NEE的原ray/seed/medium/β原样回归精确世界余项；工作片有限，不截断真实继续路径。现有紧凑事实/材质arena及真实局部光照资源先后复用，无新增persistent cache。15套当前Dawn真实PSO编译及原65路径实际固体/余项控制通过。
- **仍非整帧性能P/产品签发**。下一步移除已失活的旧局部单界面tag和隔离历史单步诊断，复核真实回退后一次完整自然场观察；若无结构性收益，停止局部磨帧并改真正普通surface覆盖/光传输工作量。

## 当前开工基线

- 工作区 `D:\code\EEngine - 副本`，实际 HEAD `4c1a4d180f000ed1c57a20ce236ed1b2c9d062c4`；已冻结原 34 项 dirty（含未跟踪），GPU 锁及暂存为空。完整原件 `.local/validation/core-reset-joint-cutover-preparation-2026-12-28/before-snapshot.json` SHA `7f67e52a4d10d1487b0076cf01105f7133cfbc46dafca78cb3048803db3bbb78`；保留 W5 尚未完成的 capture-only 光学重连候选与所有原始失败，不作为默认生产结果。
- 唯一机器合同 [plan](core-reset/plan.json)，原 [issues](core-reset/issues.json)、[prior evidence](core-reset/prior-evidence.json) 和[历史归档](history/core-reset-2026-12-25/README.md) 不改写。 上轮实际 [MASTER](history/core-reset-2026-12-28/MASTER-before-joint.md) / [Transport 旧施工及 Cost Card](history/core-reset-2026-12-28/transport-before-joint.md) 全文只读归档。用户已授权原阶段连续施工；本次为联合设计/治理准备，不改变 T→E→I 正式依赖、原物理/C/P/X、公共 ABI、owner 与不 push / 不全仓测试边界。
- [v1.3 设计书](EEngine_Core_Architecture_Redesign_v1.3_zh-CN.md) 保留技术合同与历史推导；旧 W3/W4/W5、T-CMU 的分开生产切换与验收次序由联合迁移细则替代。所有必需物理义务继续保留。

## 实际证据与根因（不是性能预测）

- BASELINE GTX1650Ti 普通观察 .67/native 74.95/148.71ms；Classroom 原 C 崩溃、当时等价独立 B 缺失，Bistro 受容量限制。原件 `.local/validation/core-reset-baseline-2026-12-25/baseline-index.json`；原 B-C1 未改签，用户批准的是现状冻结，而非整机质量。
- GEOMETRY_VISIBILITY 原同质量实测 .67 87.35→84.10ms、native 161.67→153.88ms；Sun 与 LocalVSM 真实位图等价、动态差量/refit 净胜，原件 `.local/validation/core-reset-gv-complete-2026-12-25/current-gv-complete-index.json`。仅限原产品支持，不替 Transport 签发。
- W3/W4 保留真实物理闭包与动态身份、VG/CWBVH8 共享及容量收益。Lone Monk 188/188、Classroom 236/236、Barcelona 81/81 资产；旧 A1/B 内部净胜和跨版本退化分别记账。详情见联合细则历史证据，绝不重跑不受影响原件。
- T-FINAL 尚未闭合：scaled Glass、Classroom/Lone Monk 残余、Bistro 当前独立对照、GI/caustics provisional 仍须按原完整物理合同处理；既往 20/20 或 32/32 局部控制不签整卡。
- 现役联合精确基础：真实 GPU StablePathID、紧凑原始几何80B+16B、Native材质96B及稀疏扩展、真实介质与 typed terminal/scatter、每域独立真实首次 fence。真实旧18批×292波已变4批×68波，但仍未接近挑战；最新有效旧链原生诊断271.935ms（`quick-1798401385724.json`，非同质P）。
- Nsight 实测 GTX1650Ti GPU active99.81%、SM throughput22.63%、active Warp27.68%；非显存吞吐饱和。大量软件World光路、复杂活动事件及低占用是真实问题，不能把局部scope或ray数线性换算成新架构ms。
- 世界 directional chart 实测B281.637/A273.286ms，实际覆盖 Reflection561/82075、Glass227/96380，真实净负，默认36MiB chart/观察者已退役，原件 `quick-1798406660288.json`。保留有独立真值的 Native packet 与首次域资格修复，非整卡准出。
- 局部全源/当前屏幕联合候选真实两域active却1071.856ms，Shared939.907ms；4批68波，Glass仅替换48118/255937续跳世界查询，Reflection2110/110846；当前屏幕重建各2像素，未减少活跃主要物理光路。原件 `quick-1798409212031.json`，候选全部线上代码已退役，绝不再投入同类局部证书。
- 失败源与输出归档 `retired-optical-source/`，恢复 `build:test`、41项CPU、`git diff --check` PASS。HEAD未变、index空、未push。
- 真实整体C仍RED：GI exact fractional pending、GI gap provisional、caustics unresolved；低覆盖候选不作物理证据。T-P/E-P 无同质净胜，12.4ms 未达。

## 光学两类候选真实证伪

- 旧逐瓣齐备方案：271.657→336.686ms，Native局部源94,518/96,423，94,273再次完整mixed求解；Glass路径351,477→618,341。退役 `quick-1798412153842.json`（`retired-joint-lobe-source/`）。
- 单观察/部分瓣方案：封闭源L1 1710/1710 Raw完整、误差0、887部分显示、667服务债保留未知；开放delta背面fail-closed。原生A270.021→B276.075ms（Shared136.161→145.731），路径549798→547973（−0.33%）仍净亏；Glass NRMSE3.234。原件 `quick-1798415189079.json`（`retired-observation-source/`），详见 [§9](core-reset/transport-replan-v2.md)。
- 参考 A native 270.02ms（非资格），Glass 96380/Reflection82075完成、104/104资产；GI fractional pending、gap1、caustics60未决。T/E/I正式门均未签。

## 生产架构裁决

- 瓶颈为每像素软件光路仍大量活跃而非缺局部缓存。不再盲试局部证书与完整样本重建；广域估计器须先减少真实新路径、分离稀疏Raw与品质显示，保留动态高频/未知边界。
- 正式合同不变，历史见 [联合施工历史原文](history/core-reset-2026-12-28/MASTER-joint-execution-evidence.md) 与 [施工裁决§9](core-reset/transport-replan-v2.md)。本页诊断不作产品准出。
- 用户批准 [§10 Lumen-like 迁移](core-reset/transport-replan-v2.md)：唯一照明场 owner、Native optical 入口、宽频场终止普通 NEE/续跳，复杂/未知保留精确服务。
- §14 294.57→345.81ms 失败；§15–19 首测 A291.53→B433.05ms（`quick-1798448624410.json`），Step1 A287.00→B385.42ms（`quick-1798451163288.json`）/ 0.67x A180.00→B249.85ms（`quick-1798451339022.json`），Step2 A287.72→B348.70ms（Shared 189.05，`quick-1798453278898.json`）/ 0.67x A180.41→B217.86ms（Shared 125.79，`quick-1798453452182.json`）。
- 模块一至三最后一次真实诊断原生动态中位256.10ms，正式 C/P 未签；完整原始摘要与收据见 [§20](core-reset/transport-replan-v2.md)。

## 当前减法重构

- [§20](core-reset/transport-replan-v2.md)：重构前本地提交 `0e63b9eb`；旧world/Reflection owner、PrevLit与重复屏幕/世界链已退役；真实同源场、Native与当前ray队列已接线；实际混合介质、单事件队列、真实局部/世界/Alpha的必要GPU控制已通过。当前继续迁移普通源求解和全域frontier，无新自然整帧、未签C/P；当前修改未提交。
