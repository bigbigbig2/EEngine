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
| [R0.16](design/eengine-universal-runbook.md#r016) | IN_PROGRESS | R0.15 | 反射生产着色换序一致；棋盘最终画面混色仍待定位 | 保留完整玻璃与焦散命中身份，移除伪有效命中 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.15：一次确定生产路由后才入队；VT 缺反馈不发无消费者的世界命中。删除按排名改材质的宏批、廉价尾部及失去消费者的 PSO，只保留 native hit 材质链。18 项点名测试通过。
- GPU `.local/validation/R0.15/`：`reflection-hit-rank.json` 两瓣 32 字一致；`reflection-hit-material-rank.json` 实景排序/不排序各 49,152 条世界射线，降噪前逐像素相同，13,104 个非零信号；`reflection-queue-addresses.json` 普通队列边界与副瓣无回归。实景对照关闭了间接光项，不是性能或最终画质证明。
- `reflection-hit-material-smoke.json` 保留曝光/合成后棋盘夹具失败：无相机抖动时 5/52 个采样未达到原对比红绿阈值。不归为排名问题，R4 继续分离足迹、mip、采样和重建贡献。VT 不就绪只点名验证资格分支，未宣称通用显存/流送切换通过。
- R0.11 仍缺 BC-only 替代与 Tier 1 等价格式。三旗舰独立源参考待 R0.20。
- 设计目标见架构书 §13–14；旗舰资产、动态检测器和渲染修复按实证逐项判定。不得混入并行修改。
