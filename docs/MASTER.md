---
id: master
state: current
verifies:
  files:
    - AGENTS.md
    - docs/README.md
    - docs/performance/README.md
    - docs/modules/README.md
    - tools/check-docs.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - docs/design/eengine-universal-rendering-2026-12-22.md
    - docs/design/eengine-universal-runbook.md
---

# EEngine 总控：只在此处推进进度

**R0 自主施工中，工具与生产能力按下表分别核实。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)；工具与规约尚待 R0 后续卡接通。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R0.09a](design/eengine-universal-runbook.md#r009a) | IN_PROGRESS | R0.09 | 清漆分轴 16 项及中庭固定 ROI 通过 | 串行冻结三个旗舰 original 短轨迹和缺证清单，不签视觉通过 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.09：工具口径已核对。构建、sssr 8、m6-phase1-scaling-budget 2、refl-hit-light-p1 6。实机 .local/validation/short-bench/quick-1797934254656.json：清漆 ROI 原生 345 同输入重放，基准副瓣 347/405 tiles、18312 像素；消费门切换变 18293 像素，A/A 0，producer 收窄需求 0，single AO 103680 像素、contact 0。7 个 trace 位独立、资源代相同，未溢出且其他合成位无像素差，不认证其效果。改动只影响诊断位，未跑整段 T2。
- R0.08：工具口径已核对。刷新测试构建，roofline 11、reference-cost 16、usgrf-ruler-v2 10、short-bench 5 通过，已解决两项旧口径冲突。实机 .local/validation/short-bench/quick-1797932821522.json：预热12帧仍 response=2，拒收；GiRenderer.ts:105 响应窗36帧。quick-1797932909143.json：960×540 三帧实发 241=15/16/16 段、3680/7360/7360 槽，反射追踪批和队列头 18177/17998/34588 条一致；396 非空 0/0/15（各19次）。最后一帧 reset 与 response=3 共存。计数腿不签净胜；无实际成本证据不给 η。
- R0.07b：工具口径已核对。temporal 16、velocity 4、short-bench 4。实机 .local/validation/short-bench/quick-1797932242538.json 和 pan-stop-1797932242538/：中庭固定曝光连续 446–452，冻结 CPU 注入两腿均命中 f3(240,160)，区分 taa.input/taa.output；ID 42 反追 0.7501 px，已核 1:1/4×；关闭暂存 0 再测两帧，仅定位。自然视频复用 T2 现有输出，未重跑长片，缺中间层不定因。
- 额外测试未全绿：renderer-product-release 的旧用例写死 32，StreamingCamera.ts:82 现为 512；renderer-submission-count 另有两个已登记旧失败（模拟观察缺 scene.volumetrics）。未改旧断言。
- 设计目标见架构书 §13–14；旗舰资产、动态检测器和渲染修复按实证逐项判定。不得混入并行修改。
