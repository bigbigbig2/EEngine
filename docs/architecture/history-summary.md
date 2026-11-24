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
| **SCGI / Surface Cache GI (2026-10)** | 早期世界面元缓存 + 复杂耦合采样链 | 场景接入与性能未达标，结构复杂度高 | 生产暂由 **Surfel GI V2** 承担；新一代 **GI V3** 正在重构，见 [收敛规划](../history/design/eengine-architecture-review-and-convergence-plan-2026-11.md) |
| **OEGPACK 3–5 & Scene Manifest V4** | 旧版几何分页格式、JSON 场景清单、旧 `TextureProduct`/`TiledTextureProduct` 链 | 存在常量 alpha 冗余、跨进程元数据重复与多套纹理入口 | `OegPackV6` (G5/Q5；现状见 [Virtual Assets](../domains/virtual-assets.md)) + [Asset Release V2](../specs/offline-asset-release-v2.md) (OELC1 二进制定位器 + `ImageTextureSource` 统一链) |
| **原生 1.0 比例使用 FSR3** | `renderScale === 1.0` 时仍走 10–12 Pass FSR3 超分链 + `rgba32float` 16B Seed | 在原生 1080p 下额外消耗 ~4.4 ms 与 ~108 MiB 显存 | V6 M1 `NativeTaaRuntime` 单 Pass 重建 + `rg32uint` 8B Seed（仅 `scale < 1.0` 启用 FSR3，两者按 Fence 互斥释放） |
| **BPP 频率解耦 / World-View Phase1 实验 / M6 PSO 盲重排** | 跨帧频率拆分实验、重型多 View 拆层、冷启动提前发起 SSSR/VSM PSO 或跳 `getCompilationInfo` | 实际对照无净收益或破坏主链简洁性；冷编瓶颈在百 KB 单体着色器而非排队顺序 | 已明确终止并回退；现由 [收敛规划](../history/design/eengine-architecture-review-and-convergence-plan-2026-11.md) 统一推进前后端解耦 |
| **Project OS / `vibe` / Claim Registry 文档门禁** | YAML 领域路由、自动变更覆盖证明与大型声明注册表 | 维护成本远超收益，导致测试与文档高摩擦 | 彻底退休；回归原生 `npm` 脚本 + [VALIDATION](../VALIDATION.md) 四层显式验证 |
