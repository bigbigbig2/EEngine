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

**先回归 R0–R2，再进入 R3。** 已提交的实现保留，原三次阶段签发待重新核验。R3 尚未施工。工程目标见[通用架构书](design/eengine-universal-rendering-2026-12-22.md)，顺序只看[返工入口](design/eengine-universal-runbook.md#recheck)，裁决用[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R0.22](design/eengine-universal-runbook.md#r022) | READY | R0.21 随本提交闭合（CPU 工具门 E），未签全产品 | [复核记录](performance/README.md#recheck-evidence)；R0.21 gate 20/20、evidence-set 13/13、32 个控制符合预期 | 按用户授权连续执行 R0.22；不启动 GPU 或全库 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。R2 授权施工已全部完成；未经新授权禁止推送、跑全库或进入 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 返工交接

- 复核基点 `96cc09a4a`，R0 起点 `090ab287b`，R0 末 `3544521e7`，R1 末 `0f13d27b7`。旧阶段收据和 R2 详细交接继续保留为归因材料，独立审计见 `.local/validation/R0-R2-independent-audit.md`。
- 2026-12-24 复核时有并行修改 `GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`。每次恢复先核对 `git status --short --branch`、HEAD 和差异，不覆盖、不代提交、不混入证据基线。
- R0.21–R2.19 是对已提交实现的回归合同，不是自动回滚。没有新 GPU 签发，没有生产修改或新增提交、推送授权。R3.01 只能在 R2.19 集中复核通过后置为 IN_PROGRESS。

## 交接槽（原位替换，不累积第二份日志）

- **R0.21 · 随本提交闭合（CPU 工具门 E）**：
  - **假设**：非空 ID、自报 verdict/decision 不能证明原始证据存在、内容完整或与当前输入绑定。原始入口在 `tools/diagnostics/lib/product-coverage.mjs` 只聚合 caller items，因此 158 项同一不存在 ID 可 PASS；本轮早先把另一份自报 JSON 当原件的实现与 VERIFIED 声明已纠正。
  - **能解释 / 不能解释**：能解释无原件、错事件和原始 FAIL 被自报 PASS 掩盖；不能据此推断任何历史人员造假，也不能证明渲染画质/性能修复。最小反证是同一原件的内容摘要、子记录和当前身份独立置换。
  - **源码链**：`productPlan/coverageDecision → readEvidence/evidenceReference → replayOriginal → parity.gate/evaluateMetrics → summarize/dualVerdict`。`compare-renderers.main` 在采集前 buildReceipt，`parity.main/buildParityEvidence` 保存绑定 summary/metrics/gate 的原件；旧 metrics 只沿用采集时 identity，缺 receipt 不重签。
  - **覆盖与兼容**：required 仍为 158；单原件允许多 item，但 case/pose、完整 event frame 集、producer/consumer 逐项核对。旧覆盖 schema 保留；无 evidenceHash 明确 UNCOVERED，旧 native ledger 重放 raw 数值且保持 PENDING；没有受支持 adapter 的 scene/capability 仍 UNCOVERED。新增生产者发证路径经过 CPU 已知答案构造/重放，未声称采了新的 GPU 多事件实景。
  - **证据与验证**：`.local/validation/R0.21/controls/summary.json` 及同目录各原件/索引/覆盖收据/decision；32 项全部与预期相符（2 个正控 PASS；负控 18 INVALID、10 UNCOVERED、2 FAIL）。点名 `tools/tests/diagnostics-gate.test.mjs` 20/20（6 s）、`tools/tests/diagnostics-evidence-set.test.mjs` 13/13（2 s）；`npm run check:docs` 与 `git diff --check` 通过。测试内部 90 s、CLI 子进程 15 s 超时；证据 <1 MiB。失败保留负控，只撤本卡候选，不动用户文件、不升级 GPU/全库。
  - **未推进与工作树整理**：R0.22/R0.25 提前候选已保存为 `.local/validation/R0.21/deferred-candidates.patch` 并撤出工作树，不计闭合。R0.23/R0.24 既有点名单测通过不构成卡验收，未更改其状态。后续继续按 Runbook 原顺序。
  - **保护与操作**：四个并行源码逐字节 hash 与本轮开始时一致，见 `.local/validation/R0.21/protected-before.json`；本提交仅包含 R0.21 和必要文档入口，四个并行文件未暂存；没有推送、新 GPU 运行或全库测试。构建过的撤出候选产物不作当前卡验收依据。
