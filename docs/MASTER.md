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
| [R0.10](design/eengine-universal-runbook.md#r010) | IN_PROGRESS | R0.09a | 三座旗舰动态基线已冻结；独立参考缺失 | 统一能力与额度协商；严禁覆盖 RendererCore 的并行改动 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权 R0 逐卡自主施工并独立提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- R0.09a：工具口径已核对。diagnostics-gate 19、short-bench 5、blender-scenes 6、示例 tsc 通过。GI 冷启动实错已单提 67ded605：Classroom 旧 quick-1797934963490.json 第835帧 BVH 就绪而 SDF 0页/缓存0次；修复后 18464 页/555 次，GI 18项通过。旧面板遮挡截图作废。三场正式短片和未定位问题见 tools/diagnostics/dynamic-coverage.json 的 originalStopBaseline；已查 0/4/7 原图、最坏点 1:1/4×，同源复算 0、跨场景拒收。均无 A/B，Classroom 材质、Barcelona 实例及天空、Lone Monk 天空和 OCIO 待 R0.20，不计画质通过。
- R0.09：工具口径已核对。构建、sssr 8、m6-phase1-scaling-budget 2、refl-hit-light-p1 6。实机 .local/validation/short-bench/quick-1797934254656.json：清漆 ROI 原生 345 同输入重放，基准副瓣 347/405 tiles、18312 像素；消费门切换变 18293 像素，A/A 0，producer 收窄需求 0，single AO 103680 像素、contact 0。7 个 trace 位独立、资源代相同，未溢出且其他合成位无像素差，不认证其效果。改动只影响诊断位，未跑整段 T2。
- 额外测试未全绿：renderer-product-release 的旧用例写死 32，StreamingCamera.ts:82 现为 512；renderer-submission-count 另有两个已登记旧失败（模拟观察缺 scene.volumetrics）。未改旧断言。
- 设计目标见架构书 §13–14；旗舰资产、动态检测器和渲染修复按实证逐项判定。不得混入并行修改。
