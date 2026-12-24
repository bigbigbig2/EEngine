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

从当前工作恢复，整张大卡由 [Runbook](design/eengine-universal-runbook.md) 编排。产品方向与跨模块语义见[架构书](design/eengine-universal-rendering-2026-12-22.md)，裁决按[测量规约](performance/README.md)。

## 当前工作

| 大卡 | 当前任务与状态 | 恢复点 |
|---|---|---|
| [第一张 · 引擎基础架构与正确性](design/eengine-universal-runbook.md#card1) | [R0.28 副瓣从申请到合成保持同义](design/eengine-universal-runbook.md#r028)，**BLOCKED**。候选已提交，缺实际射线集合、最终光照与历史的有效准出证据 | 先修探针口径，从真实散射队列逐批取证。按反例修续批与写回后，继续 R0.29–30 及 R1、R2 的复核 |

恢复时核对 HEAD、工作树与作用域内 AGENTS。当前保留四个并行源改动 `GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，禁止覆盖、编辑或暂存。回归基点为 `96cc09a4a`，独立审计见 `.local/validation/R0-R2-independent-audit.md`。

R0、R1、R2 保留各自的集中复核，R2.19 齐备后才进第二张大卡。按明确授权完成卡内独立修复与提交，全量验证及推送按用户授权范围执行。后续只更新本表和当前交接。

## 当前交接

- **原故障与已有候选**。R0.28 的原始 901 项负控显示目标副瓣可因抢槽顺序消失，见 `.local/validation/R0.28/distant-placement-sssr-secondary-cliff.json`。提交 `c62e6d51e` 保留 900 槽并引入同帧批次。它是本轮继续复核的候选。
- **旧收据的覆盖范围**。`.local/validation/R0.28/sssr-secondary-cliff.json` 保存 899、900 和两组 901 的申请统计与目标方向，四组均为相位 0。探针将首末采样的 `raw_and_aux` 第 9 位做并集，末次采样已可能取到着色后的距离位。收据只能用于定位，无法签实际射线数、逐批守恒、命中、写回与合成。见 [cliff 探针](../engine/tests/oracle/sssr-algorithm-gpu.mjs)和[着色后的 aux 布局](../engine/src/shaders/sssr/sssr_common.ts)。
- **已定位的续批风险**。`reflPrepareSecondaryBatchWgsl` 按持久候选的 bin 计数，但仍用着色后的 aux 恢复散射数据。`reflBinScatterWgsl` 从分类布局解 sub 和 bin，且 `secondary_only` 只挡首瓣的局部计数，末端写入仍看 `has_primary`。邻域滤波还按临时槽查邻居，跨批是否等价要单独反证。最小判例为非零子样本、不同 bin、首瓣距离污染位和相邻 tile 跨批，逐条比对真实队列及写回。只有这些测量才能确认实际画面与成本影响。
- **下一次施工验证**。从每批 Scatter 完成后读取有效长度内的实际射线。同一种相位下锁输入比 899/900/901 及候选顺序，再覆盖实际非零子样本。核空帧、尾批、VT 未就绪、非共面窄亮带的写回与线性合成。带历史跑变化帧，比较当前帧与重开。
- **关闭态与成本缺证**。H/M7 先遇到已退役的 ShadeScreen 名称断言，临时调整后仍报关闭时图包含 sssr。后续按实际 pass、资源和 fence 归因。`c62e6d51e` 的 1080p low-rate 合同里，计划 `ownedBytes` 从 39,403,524 B 增至 47,730,564 B，约增 21.1%。批次参数的实际分配还须和容量账对齐，之后测无溢出帧的编排成本与同时驻留峰值。 [容量合同](../engine/tests/contract/sssr.test.mjs)

## 可复用证据入口

| 条款 | 提交与原件 | 复用边界 |
|---|---|---|
| R0.21–24 | `663f6aacc`、`0f450d5c2`、`d27128e40`、`e0cc71667`、`3fe77c10a`。`.local/validation/R0.21/controls/summary.json`、`.local/validation/R0.23/cpu-summary.json` | 收据与参考身份、帧计量、ABBA 的 CPU 合同。R0.24 已提交。真实旗舰采集及性能净胜按对应阶段判 |
| R0.25–26 | `ef8c4b2bb`、`03116c882`。`.local/validation/R0.25/card-i-m6-media-glass-gpu.json`、`.local/validation/R0.26/glass-main-frame-alpha-gpu-retry2.json` | 分类边界、同帧续批及玻璃、焦散、雾实际读者的定点证据。后续改路由或写域时回到对应原件 |
| R0.27 | `bb100deee`。`.local/validation/R0.27/` 的 `acceptance-*`、`aniso-routes-*`、`mixed-coat-*`、`fixed-weather-water-*`、`local-vsm-restored-*` | Scheme 2B、Compute 与早期消费者取得完整属性。有 MegaLights 同帧稀疏与 dense 对账。Half-GI 证明实际写入，独立 GI 历史与重建成本仍按相关判据取证 |

量化结果、阶段签发及原件约束统一查[测量账本](performance/README.md#recheck-evidence)。
