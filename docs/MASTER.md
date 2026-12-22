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
| [R0.12](design/eengine-universal-runbook.md#r012) | IN_PROGRESS | R0.11（已覆盖分支） | 无 firstInstance / BC 双腿实机零漏画，余项保留不支持 | 排查 subgroup 与编码块布局，验证未知范围的等价回退 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.11：GPUDescriptorCaches 以前丢弃 16 B immediateSize，现与布局键一并保留。实机 .local/validation/R0.11/view-geometry-no-first-instance.json、view-geometry-no-bc.json，130 实例四视角，独立源覆盖 missing=extra=0，最大深度误差 3.26e-9，HDR 定值检查通过。判例现按 64 B affine/flags 核验冻结实例。
- 设备可缺 indirect-first-instance 和 BC。无 BC 时现有无纹理及 exact R8 测试覆盖，任一非恒定 BC 图源在分配前拒绝。Tier 1 仍需 r8unorm 3D SDF 与窄通道 storage；BC-only 资产没有可供替换的发布产品。两者不能签全设备支持，保留 R0.11 未验证范围与 R0.20 旗舰限制。
- 28 项本轮直接合约（pipeline 4、texture 9、VT 12、capability 2、storage 1）。image-texture-product 8/9，缺本地 E1 AVIF 夹具。R0.10 DPR 证据 .local/validation/R0.10/dpr-1797938300629.json。三旗舰独立参考缺失。
- 设计目标见架构书 §13–14；旗舰资产、动态检测器和渲染修复按实证逐项判定。不得混入并行修改。
