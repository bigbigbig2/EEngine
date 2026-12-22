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
| [R0.08](design/eengine-universal-runbook.md#r008) | IN_PROGRESS | R0.07b | 首异常回放 24 项与 7 帧中庭实机冻结注入 | 核对 241 / 390 / 393 / 396 实发工作，拒绝用预算猜测 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.07b：工具口径已核对。temporal 16、velocity 4、short-bench 4。实机 .local/validation/short-bench/quick-1797932242538.json 和 pan-stop-1797932242538/：中庭固定曝光连续 446–452，冻结 CPU 注入两腿均命中 f3(240,160)，区分 taa.input/taa.output；ID 42 反追 0.7501 px，已核 1:1/4×；关闭暂存 0 再测两帧，仅定位。自然视频复用 T2 现有输出，未重跑长片，缺中间层不定因。
- R0.07：工具口径已核对。短探针 4、gpu-frame-timing 5、gpu-queue-evidence 3、devtools-intervals 4 通过。.local/validation/short-bench/quick-1797931036473.json：640×360 中庭普通/分段/普通 6 帧，条件一致、union≤command，GI 17 段。重导航 112.658s → 同页 44.498s（准备 42.668s），不签性能收益。quick-1797931100193.json 两帧间接组末次 3/2，abba-1797931184266.json 核 SSR 184 开关，历史代不同仅定位。复算收据追加 validity 后以 CPU 负控验证，旧版收据不兼容。K13 .local/validation/R0.07/taps.json：256×192 物理蓝 0.44775，TAA 蓝 0，开雨前后显示差异像素 0→11442，关闭暂存 0。源元数据、天空及 OCIO 缺口见 R0.06a。
- 扩展检查 diagnostics-reference-cost.test.mjs 有 2 个既有失败：roofline-model.mjs:206 的 GI 列表 10 段与测试 13 段不一致（65.691/74.282 MiB）；目录 389 仍在但运行时无独立 ShadeScreen。留 R0.08 按真实 dispatch 解决，不放宽断言。
- 额外测试未全绿：renderer-product-release 的旧用例写死 32，StreamingCamera.ts:82 现为 512；renderer-submission-count 另有两个已登记旧失败（模拟观察缺 scene.volumetrics）。未改旧断言。
- 设计目标见架构书 §13–14；旗舰资产、动态检测器和渲染修复按实证逐项判定。不得混入并行修改。
