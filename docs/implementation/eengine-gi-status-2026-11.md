---
id: implementation/eengine-gi-status-2026-11
state: current
verifies:
  files:
    - engine/src/render/gi/surfel/SurfelGiRenderer.ts
    - engine/src/render/assets/surfel-gi/source.json
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiHybridQuery.ts
    - engine/src/render/gi/v3/GiRadianceSolver.ts
    - engine/src/render/gi/v3/GiView.ts
    - engine/src/render/pipeline/RendererCore.ts
    - tools/gpu-oracle/registry.mjs
    - validation/labs/surfel-gi/smoke.mjs
    - validation/labs/sponza
---

# GI 当前状态与证据摘要（Surfel V2 生产 / GI V3 隔离）

本页取代原 `eengine-surfel-gi-v2-execution-2026-11.md`（39 KB）与 `eengine-gi-v3-execution-2026-11.md`（81 KB）两份逐轮执行流水，只保留现状、冻结结论、失败教训和未闭合项。逐轮过程可在 Git 历史 `7241c20a` 及之前版本追溯；本机原始 artifact 位于 `.local/surfel-gi-v2/`、`.local/gi-v3-research/m0…m5/`、`.local/gi-v3-reconstruction/`（本机证据，不入 Git，不作为可移植基线）。

目标设计：[Surfel GI V2](../design/eengine-surfel-gi-v2-2026-11.md) · [GI V3](../design/eengine-gi-v3-surface-radiance-2026-11.md)。下一阶段路线以[架构审查与收敛规划](../design/eengine-architecture-review-and-convergence-plan-2026-11.md) §6–§9 为准。

## 1. 生产 GI：Surfel GI V2（2026-11-03 切换）

- **Owner 链**：`RendererCore` / `WorldRenderState` → `SurfelGiRenderer` → `FrameProgram` full-rate `indirect-diffuse` → NativeSurface 一次读取 D（无二次 π / AO）。旧 SCGI 39 个顶层文件、`scgi_*` shader、`native_diffuse_hit`、`GpuQueryMaterialPublication` 已删除，无兼容层。
- **来源**：WebGIYA `0cd7f96859adc34e181f34a5d804e53fa94799cb`（MIT），24 个固定文件 hash 与许可证见 `engine/src/render/assets/surfel-gi/source.json`、`LICENSE.webgiya.txt`；CC0 blue-noise 逐字节一致。`tools/surfel-gi-reference.mjs <checkout>` 抽取 33 个原始 WGSL block 做 pin 对照。
- **调度**：core 14 dispatch + 1 lifecycle，同 command 多 View 共享；WorldRay/radial 在 Integrate 内，无独立全屏 pass。
- **已验证（实机 NVIDIA Turing）**：数学与 MSME 逐阶段 f32 oracle；完整 cell 集合 / pool reuse / wrap / abort；Cornell / 程序化房间 / 薄墙；resize、rigid motion、多 View、GI off/on、`device.destroy` 恢复与 accounting 归零；Donor parity（screen tiny-weight、radial 零 moment、albedoBoost、unfiltered radiance mip 已按 donor 恢复）。
- **性能（未达标，1080p GI-only 24 帧短样本，非热稳）**：当前 hot-stack 源码 Dungeon / Sponza GI owner P50 ≈ 19.5 / 45.1 ms；Integrate（含 WorldRay/radial）10.0 / 30.4 ms，Find 3.5 / 5.7 ms，Resolve 4.8 / 8.2 ms；设计目标 5/7 ms。首版 163 / 267 ms 的主因是普通 pool 全 atomic 读与诊断竞争。
- **未闭合**：完整多 View 组合在 late-retire 修复后未重跑；最新 installed-dist GPU 消费者未重跑；Sponza query/integrator 仍是瓶颈，不能用减少 ray、半分辨率或删 radial 达标。

## 2. GI V3：Sparse Surface Radiance Clipmap（隔离，未切生产）

M0–M5 已在隔离 owner 内闭合；**M6 原子切换未开始**，生产仍为 Surfel V2。真实 GPU 入口均已登记：`gi-v3-planning / world / voxel / query / radiance / screen / sponza`（`node tools/gpu-oracle.mjs <name>`）。

| 单元 | 闭合内容（源码入口） | 关键冻结结论 |
| --- | --- | --- |
| M0 | `GiV3Abi/Settings/Capacity/Math` | 8³ brick、5 层 clipmap、96 B exception、4×96 MiB bank；Sponza 规划上界 world 773 MiB + 1080p View 304 MiB（规划值，非驻留） |
| M1 | `GiWorld`、`GiWorldDemand`、`GiBrickPool`、`gi_world_coverage` | View union / toroidal key / generation；缺页、形变、透明为 Unknown，不当 empty；溢出整份拒绝不截断 |
| M2 | `GiVoxelStore`、`gi_voxel_build`（Solstice `voxelize_triangle/clip_span`，MIT） | Pass A winner/risk → Pass B 单 writer；MASK 由 native exact 处理；GI 专属 BLAS（`GiExactGeometry`）已删除，exact 复用 `query_triangle/triangle_hit` |
| M3 | `GiHybridQuery`、`gi_hybrid_query` | 常规 occupancy DDA + exact；**distance field 局部测得不稳定盈利（break-even 无有限解），仅保留显式诊断开关**，无双生产后端 |
| M4 | `GiRadianceSolver`、`gi_radiance` | 严格 Jacobi、seed 与 confidence 分离、Unknown 整 cohort 拒绝；half 精度按每步 1 ULP 冻结，scale2 处理 HDR 70000 量级 |
| M5 | `GiView`、`GiScreenGuide`、`gi_screen` | 16 px / 6×6 / SH9 / 两次 filter；NPOT 采用 padded R32 HZB；同一 NativeSurface 数学消费 D，单次 outgoing |

**2026-11-19 性能重构（隔离实测，19×21 View）**：Query 交替 payload 去掉固定 copy；M4 去掉每轮整域 copy；Guide 64 → 48 B；有效表面预算与 Receiver 轮转后 Screen compute pass 123 → 28、indirect 448 → 65、GPU P50/P95 2.58/9.62 → 1.37/2.92 ms。命令数是稳定改善；GPU 时间样本波动大（复核轮 P95 28 ms），不作为整机收益结论。

## 3. 已记录的失败教训（不要重复）

- 多次失败来自 **fixture 自身**（stride 未随 ABI 迁移、assert shim 缺 `rejects`、共享 Scene 导致正确的 stale 拒绝、跨 device readback），修 fixture 而不放宽生产断言。
- **测试产物新鲜度**：多次 oracle 被过期 `.test-dist` 身份预检拒绝；改 `engine/src` 后必须 `npm --prefix engine run build:test`。
- WGSL 保留字（`self`、`meta`、`target`、`filter`）与比较语法歧义在编译期暴露，需真实 shader 编译而非字符串检查。
- 端口 1723 触发 `ERR_UNSAFE_PORT` 属环境失败，重跑不改源码即可。
- 完整材质组合曾暴露 M3 非 VT exact route 误收共享 VT feedback（空 group layout）——只有真实场景组合能发现此类绑定错误。

## 4. 未闭合项（M6 前必须处理）

1. Screen 补采样仍按 `width*height` 编码潜在批次（1080p 约 1,140 个空批），需按实际 Receiver 驱动。
2. Radiance `schedule_surfaces` 仍按 domain 容量推进 sweep，需真实有效表面驱动并消除空 chunk。
3. Guide 与 Native 各做一次 winner 几何准备与法线求值，共享路径未验证。
4. 跨 slab / Streaming 长尾缺增量方案与同条件数据。
5. 完整 Sponza 四视点画面、1080p P50/P95、多 View、resize 峰值、浏览器 Device Loss、M6 原子切换与 Surfel 专有依赖删除均**未运行**。
