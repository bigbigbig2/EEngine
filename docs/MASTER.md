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
| [R0.18](design/eengine-universal-runbook.md#r018) | IN_PROGRESS | R0.17 | 玻璃三源项黑场为零、有源对照非零 | 统一 Alpha 命中语义并证伪缺图/Unknown |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.17：删除背面和嵌套玻璃的固定辐射、最低环境倍率及伪太阳光斑；现用已有六向入射缓存、着色法线与实际光源，按 Fresnel/透射份额记账。不新增 pass 或记录字节。
- 五项玻璃单测及 GPU `.local/validation/R0.17/glass-interface-sources.json` 通过：黑场三个源项严格零；恒定环境、太阳和无损薄片对照符合解析。六向缓存仍有遮挡/位置误差；未验闭室成片、局部光遮挡或性能，不计全玻璃真值通过。R0.16 的 80 B/像素与命中边界收据见 `.local/validation/R0.16/glass-hit-identity.json`。
- R0.15 队列排序/不排序各 49,152 条，降噪前逐像素一致。`.local/validation/R0.15/reflection-hit-material-smoke.json` 棋盘仍有 5/52 点混色；R4 继续分离纹理足迹与重建。VT 只验证资格分支，未宣称流送完成。
- R0.11 仍缺 BC-only 替代与 Tier 1 等价格式。三旗舰独立源参考待 R0.20。
- 设计目标见架构书 §13–14；旗舰资产、动态检测器和渲染修复按实证逐项判定。不得混入并行修改。
