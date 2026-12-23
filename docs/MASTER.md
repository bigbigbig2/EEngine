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

**R0 与 R1 全阶段已闭合提交，R2 阶段施工进行中（已完成 R2.01–R2.03，推进至 R2.04）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R2.04](design/eengine-universal-runbook.md#r204) | READY | R2.03（R0、R1 全阶段 + R2.01–R2.02 闭合 + R2.03 门 X 实测否决交负证） | `C:geometry-query-cut` + `U:gi-scene-lease-recovery` 11/11 PASS；真机 GTX 1650 Ti K08 串行 ABBA（`r203-cold-page-isolation.json`，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`，`console=2`：1×403 + 1×`powerPreference`）：62,720 三角 / 1,012 簇 / 10 页 / 16,384 射线（0 错配、`maxDistErr=0`），A/A 噪声 `p50=0.0629 ms / mean=0.6436 ms`；策略 U（V5 直解）`4.7243 vs 1.1633 ms`（`4.061×`）；策略 C（页外冷批解 36 B + 间接续算）在 10%/50%/100% 冷率下首触 `1.2018 / 2.1871 / 3.2906 ms` vs 常驻策略 H `0.9787 / 0.9379 / 0.9782 ms`（`1.228× / 2.332× / 3.364×`），即使热复访无解码仍 `1.207× / 2.280× / 3.274×`，且峰值工作集 `4.33 / 4.36 / 4.39 MB > 4.18 MB`（`-3.42% / -4.24% / -4.81%` 负节余），加之 9/10 现役内联 CWBVH-8 消费者无法分拆三 pass 续算，依门 X 止损规则诚实否决并保留既有 `FINE_ERROR_LADDER` + 36 B/tri 缓存 / `uncached` 路径 | 按 Runbook R2.04 启动一次世界变化发布（门 P）：读 `ScenePublication.ts`、`ViewGeometryExecution.ts`（注意保护并行 hunks）、`ShadowGeometryWork.ts` 与 `U:view-geometry-r2` 推演共享 `InstanceDelta` |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮授权覆盖 R2.01–R2.12 逐卡施工、本地独立中文提交及 R2 阶段末集中 L2 复核；不推送、不跑全库、不进 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R2.03（冷页解码隔离 · 门 X）已完成实机 K08 串行 ABBA 评估，依止损条件诚实否决（交付可复现负证 Oracle，保留现有生产路径）**：
  - **对比方案（同一 10 资产 / 10 张 256 KiB 页 / 1,012 外簇 / 62,720 三角 / 16,384 射线，`r203-cold-page-isolation-gpu.mjs`）**：
    - **策略 H（现役常驻热缓存）**：36 B/tri + 2 级 4-三角微叶 sub-BVH（`4,184,384 B` 工作集）。
    - **策略 U（统一 V5 直接按页解码，`0 B` 额外工作集）**：`4.7243 ms`（`p50=3.8514 ms`）vs 策略 H `1.1633 ms`（`p50=0.9761 ms`），**慢 `4.061×`**（`hVsUMismatches=0`）。
    - **策略 C（R2.03 页外冷批转 36 B + 间接续算，热循环零 V5 解码器）**：Pass 1 热遍历（遇冷叶去重标记并原子挂接每射线冷工作链表）→ Pass 2 间接页外将触达冷叶从 V5 批转为 36 B/tri 暂存 scratch → Pass 3 间接按射线冷续算合并最近命中；全 4 档冷率 `0% / 10% / 50% / 100%` 均 `0` 错配、`maxDistErr=0`、`overflow=0`。
  - **否决依据（GTX 1650 Ti 实测，`.local/validation/R2.03/r203-cold-page-isolation.json`，`gpuErrors=0 / scopedGpuErrors=0 / pageErrors=0 / failedRequests=0`，如实记录 `console=2`：1×403 + 1×`powerPreference`；A/A 噪声 `p50=0.0629 ms / mean=0.6436 ms`）**：
    1. **完整查询严重回退（非解码本身，而是冷叶缺失 2 级微叶 sub-BVH 的续算与链表开销）**：尽管纯页外批转耗时很低（`0.0205 / 0.0487 / 0.0884 ms`），且策略 C 精简版热遍历在 `0%` 冷率占先 `-0.220 ms`（`0.7656 vs 0.9856 ms`，因未含 R2.02 溢出栈/alpha 分支），但一旦触达冷叶，未细分 64–128 三角冷续算立即拖垮整查询：
       - `10%` 冷：`1.2018 ± 0.0093 ms` vs H `0.9787 ± 0.0868 ms`（`+0.2231 ms / 1.228×`，热无解码 `1.207×`）；
       - `50%` 冷：`2.1871 ± 0.0710 ms` vs H `0.9379 ± 0.0085 ms`（`+1.2492 ms / 2.332×`，95% 下界 `+1.178 ms > noiseAA.mean`，热无解码 `2.280×`）；
       - `100%` 冷：`3.2906 ± 0.0831 ms` vs H `0.9782 ± 0.0592 ms`（`+2.3124 ms / 3.364×`，95% 下界 `+2.229 ms > noiseAA.mean`，热无解码 `3.274×`）。
    2. **活跃工作集峰值反而上升**：`permHot + transientScratch (40 B/tri) + coldQueue (16 B/workItem)` 在 `10% / 50% / 100%` 分别为 `4.33 / 4.36 / 4.39 MB`，高于常驻策略 H `4.18 MB`（净节余 `-3.42% / -4.24% / -4.81%`）；若在页外再建 2 级 sub-BVH 消除 `2.3×–3.3×` 续算退化，瞬时显存与构建尖峰会进一步扩大。
    3. **架构约束**：10 个现役 CWBVH-8 消费者中有 9 个（阴影/MegaLights/玻璃/焦散/雾/反射/GI 屏幕探针与表面缓存）为着色器内联遍历，直接读取 `shi_cwbvh8_tris`，无法拆成三 pass 并承担 1080p 数百 MB 级冷续算队列；而冷页体积控制已由现有 `GiSceneLease` `FINE_ERROR_LADDER`（`GeometryQueryCut`）与 `GiSceneQuery` 的 `uncached` 预算回退覆盖。
  - **L0 核对**：`C:geometry-query-cut` + `U:gi-scene-lease-recovery` 11/11 PASS（`0 s`）。
- **并行文件保护**：4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）本卡未触碰，完整保留。
