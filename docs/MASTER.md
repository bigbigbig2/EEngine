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
| [第一张 · 引擎基础架构与正确性](design/eengine-universal-runbook.md#card1) | [R0.28 副瓣从申请到合成保持同义](design/eengine-universal-runbook.md#r028)，**BLOCKED**。续批实际射线身份已核对，最终光照与历史仍缺有效准出证据 | 按反例修写回和历史，完成 R0.28 准出后继续 R0.29–30 及 R1、R2 的复核 |

恢复时核对 HEAD、工作树与作用域内 AGENTS。当前保留四个并行源改动 `GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，禁止覆盖、编辑或暂存。回归基点为 `96cc09a4a`，独立审计见 `.local/validation/R0-R2-independent-audit.md`。

R0、R1、R2 保留各自的集中复核，R2.19 齐备后才进第二张大卡。按明确授权完成卡内独立修复与提交，全量验证及推送按用户授权范围执行。后续只更新本表和当前交接。

## 当前交接

- **原故障与已有候选**。R0.28 的原始 901 项负控显示目标副瓣可因抢槽顺序消失，见 `.local/validation/R0.28/distant-placement-sssr-secondary-cliff.json`。提交 `c62e6d51e` 保留 900 槽并引入同帧批次。它是本轮继续复核的候选。
- **旧收据的覆盖范围**。`.local/validation/R0.28/sssr-secondary-cliff.json` 保存 899、900 和两组 901 的申请统计与目标方向，四组均为相位 0。探针将首末采样的 `raw_and_aux` 第 9 位做并集，末次采样已可能取到着色后的距离位。收据只能用于定位，无法签实际射线数、逐批守恒、命中、写回与合成。见 [cliff 探针](../engine/tests/oracle/sssr-algorithm-gpu.mjs)和[着色后的 aux 布局](../engine/src/shaders/sssr/sssr_common.ts)。
- **队列反例与修复证据**（`e0df3f76`）。按每批 Scatter 后的有效长度直接读射线。`queue-before-fix.json` 的两组 901 各有 67 次 bin 或位址检查失败。Prepare 和 Scatter 改用持久候选的 bin、sub，且续批不写主瓣；`queue-after-fix.json` 的四组均无遗漏、重复、sub/bin 漂移或主瓣混入，两组 901 尾批各有 64 条独立射线。两份原件在 `.local/validation/R0.28/`，均为相位 0；不签最终写回或整卡。
- **主瓣写域反例与修复证据**。`primary-write-domain-before.json` 在续批入口预填并核对非零标记，两组 901 各改写 32 个主瓣统计字及 16 个天空占比字，899/900 对照均为零。`primary-write-domain-after.json` 在首批独占上述写回后，四组改写均为零，尾批射线仍各 64 条。第一次未预填的 `primary-products-before.json` 不能区分零覆盖零。
- **副瓣空间滤波反例与修复证据**。`secondary-spatial-before.json` 的两组 901 都显示实际续批 tile 与滤波读取的 tile 不同。改为全列表在续批结束后统一滤波；`secondary-spatial-after.json` 的固定灰阶输入覆盖完整申请集合、边缘读到邻 tile、四组结果逐字一致，且 temporal bank 没有一字被改。原夹具目标副瓣真实命中数为零，当前证据只签滤波域与历史分离，不签真实窄亮带及生产合成。
- **真实窄亮带及尾批对照**（`7feba101` 的生产路径）。`secondary-real-forced-tail.json` 用非共面两瓣和带深度的亮带作正控。两个已提交相位各核 899/900/901，强制尾批由测试专用分类派发排序，原始射线队列证明目标确实在批 1。相位 0/1 分别有 63/64 个有效目标写回，同相位下方向、时间写回与空间结果逐字相同。相位 1 空间滤波使用真实追踪输入；两相位均未复用上一帧时间历史。尚未覆盖实际 Env/GI 合成。
- **热历史独立于主瓣辅助数据**。`secondary-history-before.json` 中同一热历史、同一尾批目标只改变主瓣 aux，副瓣峰值从 5.09375 变为 5.59375。副瓣着色改用已有候选字写入自己的命中距离，Temporal 只取该副瓣子样本和距离。`secondary-history-after.json` 中暖帧仍与同相位冷帧不同，正常与污染两组的目标时间与空间产品逐字相同，峰值均 5.09375。
- **无产品与恢复**。`secondary-empty-pending-reopen.json` 在同一 owner 保留帧事务，空深度与清漆未发布两帧均为零申请、零时间输出、零空间输出；恢复当帧 901 项，两个产品各有 3,345 个有效像素。清漆未发布是 SSSR 的 VT 未就绪输入反例，不是完整 VT 流送验收。
- **下一次施工验证**。继续核副瓣 hit metadata 与时间历史的真实读者。用有已知命中的非共面窄亮带锁定真实副瓣输入、跨批邻域和最终合成。覆盖非零提交相位、空帧和 VT 未就绪；带历史跑变化帧，比较当前帧与重开。
- **生产合成与关闭态**。`production-off-after-fence.json` 的 H/M7 通过移动物体反射、双瓣场景、离屏 CWBVH 和关闭态。实际 owner 由 8,866,692 B 降为 0，切换窗口后的四帧没有反射 encode。切换窗口到达 24 帧上限，只签稳定关闭态，未精确定位首次关闭帧。这组生产合成与 899/900/901 压力夹具是独立证据，尚缺同目标的最终合成对照。
- **容量与开销**。当前 1080p low-rate 计划 `ownedBytes` 为 47,728,260 B（返工前 39,403,524 B）。续批索引按设备对齐及实际批数计入规划，`secondary-allocation-after.json` 核实实际分配与计划一致；无溢出帧编排成本、同时驻留峰值仍缺实测。 [容量合同](../engine/tests/contract/sssr.test.mjs)

## 可复用证据入口

| 条款 | 提交与原件 | 复用边界 |
|---|---|---|
| R0.21–24 | `663f6aacc`、`0f450d5c2`、`d27128e40`、`e0cc71667`、`3fe77c10a`。`.local/validation/R0.21/controls/summary.json`、`.local/validation/R0.23/cpu-summary.json` | 收据与参考身份、帧计量、ABBA 的 CPU 合同。R0.24 已提交。真实旗舰采集及性能净胜按对应阶段判 |
| R0.25–26 | `ef8c4b2bb`、`03116c882`。`.local/validation/R0.25/card-i-m6-media-glass-gpu.json`、`.local/validation/R0.26/glass-main-frame-alpha-gpu-retry2.json` | 分类边界、同帧续批及玻璃、焦散、雾实际读者的定点证据。后续改路由或写域时回到对应原件 |
| R0.27 | `bb100deee`。`.local/validation/R0.27/` 的 `acceptance-*`、`aniso-routes-*`、`mixed-coat-*`、`fixed-weather-water-*`、`local-vsm-restored-*` | Scheme 2B、Compute 与早期消费者取得完整属性。有 MegaLights 同帧稀疏与 dense 对账。Half-GI 证明实际写入，独立 GI 历史与重建成本仍按相关判据取证 |

量化结果、阶段签发及原件约束统一查[测量账本](performance/README.md#recheck-evidence)。
