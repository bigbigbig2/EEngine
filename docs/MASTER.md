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

# EEngine 总控

从当前工作恢复，整张大卡由 [Runbook](design/eengine-universal-runbook.md#card1) 编排。产品方向与跨模块语义见[架构书](design/eengine-universal-rendering-2026-12-22.md)，裁决按[测量规约](performance/README.md)。R 编号是验收索引，内部根因按生产依赖施工，整卡连续交付。

## 当前工作

| 大卡 | 状态 | 当前关键路径 |
|---|---|---|
| [第一张 · 引擎基础架构与正确性](design/eengine-universal-runbook.md#card1) | **未准出**。真实生产根因已大量独立修复，R0/R1/R2 集中门未签 | 首完整光学帧真实产品/消费收据，沿同帧实际 M7 路线验证；并行准备真实物理基线和有判别力的同质量成本复核。 |

核对 HEAD、工作树及作用域 AGENTS。保护中 `GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`、`docs/performance/README.md` 实际其他 owner 差异，不覆盖/暂存；R1.12 关键文件须安全移交或协调不重叠的提交。原独立审计 `.local/validation/R0-R2-independent-audit.md`。

## 当前交接

- **R0，真实物理基线**：Classroom 实际独立 A 源种子与灯输入已修复；窗口真实源几何/方向图/射线类的 source→B 小型对照精确，C 尚无完整 authored evaluator/采样资格，不能拿拒绝发布当产品通过。先分清实际源转换/消费缺失与已归因存量积分算法，按 R0.20/R0.30 转交后者。Lone Monk 同原机位 ROI C 0.624590→0.275712，B 0.113472；额外 .07116 在 TAA 之前，下一同帧采集明确 term coverage 与 Native HDR→Environment/OIT 贡献。有效 A/B 只复用、仅补失效资产；自有中庭 A 是第一份符合本阶段定义的无插桩、无错误捷径生产基线，不是其他 Blender 原件。
- **R1，同代消费与首完整光学帧**：实际 serial75 GI fade .04296875 被旧 fullOpticalReady 提前认定，serial82 才完整；两处标记仍依赖旧布尔。冻结实际 frame/scene/view demand→product→consume 收据，共用实际 GPU submit fence，覆盖首帧完整、中止/换 session、过期产品。M7 worldReady≠实际 CWBVH/HitLight/ShadeWorld，OFF 实际 encode 红沿同一链归因。已验 OMM、离线/流送、首非空 fence 证据可按身份复用。
- **R2，查询、遮挡及净成本**：R2.13–18 正确性根因与 R2.09 quota/MASK 已独立修复。R2.04/08/09 P 尚未证普通整帧净胜，先做一个有判别力的实际工作域成本交叉，精确统一和 overlay 同质量，避免重复同噪声 ABBA；其他 P/X 按原 R2.19 合同复核。保持必要门、X 有证否决与实际 M7 范围。

R0、R1、R2 各集中复核一次。独立根因内部提交不等于卡交付；按 R0→R1→R2 原门签出，不提前进入 R3，不推送/整仓测试，不修改验收门槛。

## 可复用证据入口

完整历史交接与原件定位保持在 Git `bc912fe3:docs/MASTER.md`，该版83KB证据索引未丢失，按需查对应条款。原始 GPU/CPU 红绿与 source identity 不重签。

| 产品 | 恢复证据入口与复用边界 |
|---|---|
| R0 | `.local/validation/R0.30/historical-original-replay/`、`classroom-source-B-radiometry-candidate/`、`classroom-portal-profile-candidate/`、`ray-context-contract/`、`lone-monk-independent-components/`、`lone-monk-current-69e34c04/`、`lone-monk-stage-69e34c04/`。参考身份按原件，源→B 小夹具不代全场。 |
| R1 | `.local/validation/R1.12/first-optical-gi-fade-same-encoder.json`；其他 OMM/流送/首工作记录见 `bc912fe3` 交接。未把诊断成功当首完整产品通过。 |
| R2 | `.local/validation/R2.19/current-consolidated-evidence-index.json`、`m7-scope-owner-diagnostic/`、`r209-overlay-quota-edge/`、`r209-quota1-five-light-consumer/`、`r209-quota1-mask-material-identity/`；2458f64b、3561025f 实际容量与覆盖根修。cap1测试不代普通性能 P。 |
