---
id: architecture/history-summary
state: history
---

# EEngine 历史架构与退休路线摘要

本页提炼已彻底退休或被取代的历史方案及其核心教训。完整历史设计与执行原件保留在 Git 提交 `6c526446`（重构前 `master` 快照）中，可通过 `git show 6c526446:<path>` 按需查阅，不再长期滞留当前工作树。

| 历史方案 | 曾采用的做法 | 废弃 / 替换原因与关键教训 | 现役替代方案 |
| :--- | :--- | :--- | :--- |
| **Surface C / SurfaceWorkRuntime V3 & Signal-Rate** | 全局 6-signal 调度、GPU Tape/ExactDag 解释器、统一 Closure Cache 与全局 Signal History | 过度抽象导致巨额内存带宽、多轮全屏分类与难以定位的数值/寿命错误 | [Native Shading](native-shading.md)：Material Graph 直接编译为 Native WGSL + 紧凑 `NativeExecutionTiles`/`Bins`，各效果自管历史 |
| **Sparse Shading Bin V1 (`ADR-0013`)** | 固定 16 Program × 4 BindingSet = 64 Bin 与 `GpuClosureMaterialAbi` | 无法承载通用 Material Graph 与灵活物理 Bank 路由 | `GpuNativeMaterialScene` + `GpuNativeMaterialPublication`（残留 `GpuMaterialStore` 死线已列为清理项） |
| **早期 VG 执行链 (`HierarchicalWorkGenerator` / `FrameGeometryArena` / `NativeVisibilityPass`)** | 独立 `FrameGeometryArena` 与多段 `seed_tasks`/窗口拆包 | 冗余缓冲分配、Pass 碎片多、不共享 `FrameInstances` | `ViewGeometryExecution`（V6 M3：法线锥 + LDS 微剔除 + 单窗 `#directRefs` + 跨视图共享 `FrameInstances`） |
| **SCGI / Surface Cache GI (2026-10) & Surfel GI V2** | 早期世界面元缓存 / Surfel GI V2 / WorldRay BVH | 场景接入与性能未达标，冷启动阻塞且结构复杂度高 | 已全部退役；现役为三级稀疏 World SDF + `SHaRC 2.0` + `GiScreenProbes` + `Merged-CWBVH-8`，缺口归 [M3 模块书](../modules/M3-ao-and-diffuse-gi.md) |
| **OEGPACK 3–5 & Scene Manifest V4** | 旧版几何分页格式、JSON 场景清单、旧 `TextureProduct`/`TiledTextureProduct` 链 | 存在常量 alpha 冗余、跨进程元数据重复与多套纹理入口 | `OegPackV6` (G5/Q5；现状见 [Virtual Assets](../domains/virtual-assets.md)) + [Asset Release V2](../specs/offline-asset-release-v2.md) (OELC1 二进制定位器 + `ImageTextureSource` 统一链) |
| **原生 1.0 比例使用 FSR3** | `renderScale === 1.0` 时仍走 10–12 Pass FSR3 超分链 + `rgba32float` 16B Seed | 在原生 1080p 下额外消耗 ~4.4 ms 与 ~108 MiB 显存 | V6 M1 `NativeTaaRuntime` 单 Pass 重建 + `rg32uint` 8B Seed（仅 `scale < 1.0` 启用 FSR3，两者按 Fence 互斥释放） |
| **BPP 频率解耦 / World-View Phase1 实验 / M6 PSO 盲重排** | 跨帧频率拆分实验、重型多 View 拆层、冷启动提前发起 SSSR/VSM PSO 或跳 `getCompilationInfo` | 实际对照无净收益或破坏主链简洁性；冷编瓶颈在百 KB 单体着色器而非排队顺序 | 已明确终止并回退；现由 [收敛规划](../history/design/eengine-architecture-review-and-convergence-plan-2026-11.md) 统一推进前后端解耦 |
| **V2 单一大计划与巨型研究档案（2026-12-12 ~ 12-15）** | `eengine-endgame-architecture-v2.md`、`eengine-endgame-refactoring-plan-v2.md`、`docs/research/*` 及 `gi-lab-full-test*.md`（超 1 MB 活跃巨文档、15 卡连续宣称闭合却未过绝对 Cycles/Roofline 门禁） | 四合一混装、页内多套冲突“下一步”指针、单卡验收与相对改进当通过导致严重走偏与上下文溢出 | 已于 2026-12-15 归档至 `docs/history/{design,research,workstreams}/`；现由极简三层体系 [MASTER.md](../MASTER.md) + [M0–M7 模块书](../modules/README.md) 替代 |
| **Project OS / `vibe` / Claim Registry 文档门禁** | YAML 领域路由、自动变更覆盖证明与大型声明注册表 | 维护成本远超收益，导致测试与文档高摩擦 | 彻底退休；回归原生 `npm` 脚本 + [VALIDATION](../VALIDATION.md) 显式验证 |

## 2026-12 已结项工作线

原文已移入 `docs/history/workstreams/`、`docs/history/design/` 与 `docs/history/research/`（冻结，不作验收证据）。现役事实以源码与 [domains/](../domains/README.md) 为准，未闭环缺口已全部收拢至 [MASTER.md](../MASTER.md) 与 [M0–M7 模块设计书](../modules/README.md)。

| 工作线 | 结论 | 遗留 |
| --- | --- | --- |
| [渲染架构大重构](../history/workstreams/render-architecture-overhaul.md)（5 波次，`7cd7059e`） | 宏观面光解析折叠为 `AmbientFill`；Whole-Light ReSTIR DI（移植 `bevy_solari` / Capsaicin）；Post-TSR 单趟 Separate Translucency 与按需 Layered OIT（无 OIT 实例时 0 B）等 | 被 V2 取代为性能基线 |
| [V2 极致性能](../history/workstreams/v2-extreme-performance.md)（W1–W4A，`c58f9064`） | 三场景六档零回归连续提速，终版数字与否决方案见[主链性能](../performance/main-chain.md#2-v2-主线终版v2-w4a-c58f90642026-12-08) | `V2-W4B` 未开卡 |
| [GI](../history/workstreams/gi.md) | 屏幕 probe + 表面缓存 + World SDF（Modular Lumen 路线 C），历史设计归档于[GI 表面缓存设计](../history/design/eengine-gi-surface-cache-2026-11.md) | 现役缺口与多跳白炉修补已归入 [M3 模块书](../modules/M3-ao-and-diffuse-gi.md) |
| [动态天空、云雾与天气](../history/workstreams/dynamic-sky-weather.md)（W1-R–W7-R） | Phase 1 1080p 联合 `1.78 ms`（Froxel `0.47 ms`、Balanced 云 `1.35 ms`）；雷暴与降水 / 地表天气闭合 | — |
| [局部光 VSM 与后处理](../history/workstreams/local-vsm-and-post-process.md)（LV1、PP1–PP3） | 1080p 全栈稳态 `2.08 ms ≤ 2.50 ms` | — |
| [植被](../history/workstreams/vegetation.md)（A、M1–M5） | 双通道植被；VSM 静动分离页缓存使千棵风动林 VSM `7.41 → 0.72 ms` | — |
| [森林与密集场景重构](../history/workstreams/foliage-vg-vsm-refactor.md)（R1–R4） | Impostor 图集 `256 → 64 MiB`；0 脏页 VSM `1.44 → 0.13–0.26 ms`；整机稳态 VRAM `-407 MiB` | — |
| [View Geometry 容量](../history/workstreams/view-geometry-capacity.md)（G1） | 静态波宽分批，全量密林峰值波 `650k → 125k`，`traversalDropped = 0` | 120k / 全量密林流送积压；VSM 失效恢复 428 / 824 ms；光视图离节点容量约 2.3% |
| [PSO 冷编译](../history/workstreams/pso-cold-compile.md) | 首个完整材质 `-37%`（目标 `-50%`，未达标），代码未提交 | 下一步是把与材质无关的几何恢复移出材质 PSO |
| [渲染诊断 v3](../history/workstreams/render-diagnostics-v3.md)（D1–D3 闭合，D4 部分） | 真值 + 检测器 + 归因 + 门禁工具链；S1–S5 首轮归因 | 并入 gi-lab 全测；专用效果靶场撤销 |

