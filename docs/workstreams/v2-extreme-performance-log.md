---
id: workstreams/v2-extreme-performance-log
state: current
verifies:
  files:
    - docs/workstreams/v2-extreme-performance.md
    - docs/design/eengine-v2-extreme-performance-architecture-2026-12.md
---

# EEngine V2 极致性能架构重构日志

- **2026-12-07 · V2 总体架构立项与 `V2-W1` 施工卡落盘**（基线 `HEAD = f472d90a`）：完成全引擎 5 路源码核验与 Wave 5 真机屋顶线复盘，确认现役 `30.43 ms @ 1080p 1.00×` 受限于 64-VGPR 占用率、全率 1×1 着色、Pass 1 3 跳软件 VT、`mrtVtProbeActive` 与 35–44 s 冷编译墙，而非 DRAM 带宽墙（唯一 DRAM 下限 `~5.0–6.2 ms`）。拍板 5 项 V2 核心取舍并否决全库盲目 Pass 合并（实测 `uncoveredMs <= 0.38 ms` 且 `VsmAllocatePagesPass` 已单 Pass）与 WebGPU 卡片式 Surface Cache；同步落盘 [V2 总体设计](../design/eengine-v2-extreme-performance-architecture-2026-12.md) 与 [V2-W1 施工卡](v2-extreme-performance.md#v2-w1底座止血纹理与编译革命spec-a-脏瓦片与-tsr-lds)（含发现仓内已有编译好的 `BcPageEncoder.cpp` 可直接接线 `"bc-page"`）。待 `V2-W1` 开工授权后推进实现与真机验收。
- **2026-12-08 · `V2-W1` 6 轮真机摸底与 V2 极限方案（A 修正版 / B / C / D / E）纳入**：`V2-W1` 全部 6 条子闭环在 GTX 1650 Ti 4 GB / Chrome 158 完成 6 轮迭代（12/13 GPU Oracle 全绿，修复 `UberStandardMaterialBindings` OEIM `channelMap` 通道重映射后 4 张 1080p 截屏与 W5 还原一致，数据见 `.local/validation/v2-w1-2026-12-07/v2-w1-results.json`）。真机证实 3 条硬件红线并否决 6 项负优化（Spec A `128w` `+0.21 ms`、Pass 2A 循环 `energyCompensation` `+0.785 ms`、内联深层 BVH `+0.51 ms`、`512 MiB` VT 池 4 GB 换页、`>96 VT` 急切 AVIF 提升、多 Bank/VT 场景大 `switch` Uber-PBR `+0.30~0.55 ms`；纯常驻 Sponza Uber-PBR 反提速 `-45.8%` / `-2.0~2.3 ms` / `-151 MiB`）。修订 [V2 主设计](../design/eengine-v2-extreme-performance-architecture-2026-12.md) 与 [V2 工作线](v2-extreme-performance.md)：W1 严守零回归（多 VT 回退零分支特化 MRT），将半分辨率 ContactAO 纳入 W2、静镜头世界缓存降频纳入 W3，正式升级 **W4A 主线极限冲刺**（`MaterialDepth` 统一 VisBuffer + `16 B/px` Fast G-Buffer 保留 `<32 VGPR` 门禁不盲融 + 几何遍历融合/分级动态 SSE + `0.67× TSR` 默认档与 3 条跨波次纪律），并拆分 1650 Ti（`14.5–16.5 / 8.5–10.5 ms`）与 RTX 3060/4060（`6.5–8.5 / 4.0–5.0 ms`）两档真实目标。停在文档更新完成态等待指令执行 W1 零回归收口。
- **2026-12-08 · `V2-W1` 零回归收口结项（`8933e233`）**：在 `GpuNativeMaterialScene.ts` 落地 Uber-PBR 硬件盈亏门禁（仅纯常驻低 Bank 材质启用 Uber-PBR，多 VT/高 Bank 走零分支特化 MRT）并补齐 `bc4-r channelMap` 合同单测（12 份点名测试 59/59 PASS，`2b-depth-equal-parity` 与 `hw-vt-feedback-parity` 复验全绿）。Run 7 四场景终验（`.local/validation/v2-w1-2026-12-07/v2-w1-results.json`，0 报错，截屏目视完好）全部严格快于 Wave 5：Sponza `1.00×` **`12.70 ms`**（`-2.24 ms`、`mrtClasses = 2`、VRAM `-151 MiB`）、Bistro `1.00×` **`16.91 ms`**（`-0.52 ms`、`Fast MRT 3.26 → 2.77 ms`）、Warehouse `0.67×` **`18.52 ms / 53.78 FPS`**（`-0.07 ms`、`1280×720`、`HZB 0.113 ms`）、Warehouse `1.00×` **`30.27 ms / 33.18 FPS`**（`-0.15 ms`）。`V2-W1` 正式闭合，转入 `V2-W2` 光照频率革命。
