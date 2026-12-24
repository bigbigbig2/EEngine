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
| [R0.25](design/eengine-universal-runbook.md#r025) | READY | R0.24 CPU ABBA/复算合同已验证（未签 GPU 净胜/尾时延） | [复核记录](performance/README.md#recheck-evidence)；R0.24 short-bench 5/5、roofline 11/11；`.local/validation/R0.24/cpu-summary.json` | 直接后继 R0.25；先读玻璃分类/记录池生产消费链，不恢复未验证候选 |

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

- **R0.22 · 已提交（参考身份与单通道评分 CPU 门 E）**：
  - **根因**：seed 复用只看输出长度；B key 不绑定质量/输入；C 文件未绑定 capture receipt、参考键、帧、相机和显示变换；FLIP 默认 applyMagma=true 导致伪彩参与 p95/p99。
  - **修复链**：reference-cache.mjs 引入依赖绑定、逐 seed content hash、实际 Cycles settings、A/B quality/input keys、manifest output/resolution 校验和 live frame contract；Cycles producer 写 request/dependency receipts；live producer 写 eengine-flagship-live-v2；compare Python 先校验 A/B/C 内容和 identity，再用 applyMagma=False 的单通道 FLIP scalar map；display LUT 只改变 display key，不重烤线性输出。
  - **CPU 证据**：diagnostics-reference-cost.test.mjs 21/21；diagnostics-gate.test.mjs 20/20；diagnostics-evidence-set.test.mjs 13/13；npm run check:docs PASS；已知答案同图 FLIP mean/median/p95/p99=0，单像素和分布统计有界且 coverage 正确；完整 A/B/C CPU 闭合残差 0，FLIP 全零，JOD=10。
  - **未验证**：没有启动 Blender、浏览器或 GPU；未签真实三座旗舰重烤/实机画质。缺旧 manifest binding 的参考明确 UNVERIFIED，不能沿用历史 PASS。
  - **工作树**：R0.22 提交只包含 diagnostics 工具、CPU 测试夹具和 MASTER 指针；四个并行 engine 文件未触碰，R0.25 候选不在提交内。

- **R0.24 · VERIFIED_UNCOMMITTED（CPU ABBA/复算合同）**：
  - CPU 证据：short-bench 5/5、roofline 11/11；A0/A1/B1/B2/A2 顺序、ordinary-only、条件 identity、raw samples、thermal drift、null residual 与 scope/frame 分离均有负控。未运行 GPU，未签净胜或尾时延。

- **R0.23 · 已提交（CPU identity/work gate）**：
  - 当前假设：shortFrame/checkSequence 已锁定 session/device/submit/view/occurrence，但仍需沿真实生产归约核对 scope catalog、dispatch grid、实际 work counts 和 command/union/unattributed 三个分母；不能把单测通过当作生产归约通过。
  - 已读链路：tools/diagnostics/lib/short-frame.mjs、tools/diagnostics/lib/signal-identity.mjs、tools/diagnostics/lib/roofline-model.mjs、两份点名测试、NativeScopeCatalog.ts。
  - 当前 CPU 证据：short-bench 5/5、roofline 11/11；`.local/validation/R0.23/cpu-summary.json`；未签 GPU 净胜、未运行 GPU。
