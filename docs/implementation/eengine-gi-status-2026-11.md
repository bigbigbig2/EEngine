---
id: implementation/eengine-gi-status-2026-11
state: current
verifies:
  files:
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/render/depth/NearestDepthPyramid.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/render/pipeline/RendererCore.ts
    - tools/gpu-oracle/registry.mjs
    - validation/labs/architecture-reconstruction/run.mjs
    - engine/tests/oracle/gi-quality-gpu.mjs
---

# GI 当前状态与证据摘要（方案 S 生产，W5 起）

本页只保留 GI 的现状、冻结结论、失败教训和未闭合项。逐轮过程见[最终收敛执行记录](eengine-final-convergence-execution-2026-11.md) §12（W4a 世界端）、§13（W4b 屏幕端）、§14（W5 切换）、§15（收尾与竞态修复）。Surfel GI V2 与 GI V3 M0–M5 的逐轮执行流水已在 Git `7241c20a` 及之前版本；Surfel V2 源码可从 `a2a1afe5` 追溯。本机原始 artifact 在 `.local/`（本机证据，不入 Git，不作为可移植基线）。

目标设计：[方案 S（最终收敛设计 §7–§8）](../design/eengine-final-convergence-2026-11.md) · W6 施工依据：[GI W6 最终设计](../design/eengine-gi-w6-final-2026-11.md) · 历史：[Surfel GI V2](../design/eengine-surfel-gi-v2-2026-11.md) · [GI V3 M0–M5](../design/eengine-gi-v3-surface-radiance-2026-11.md)。

## 1. 生产 GI：方案 S（2026-11-20 W5 原子切换）

- **公开设置**：`globalIllumination: { enabled, profile: "performance" | "quality" }`（`GlobalIlluminationSettings.ts`，`Renderer.setGlobalIlluminationSettings`）。不保留 `surfelGi` 别名。Sponza / Dungeon 示例默认开启性能档；Bistro 示例默认关闭以保持基线连续，`?gi=1` / `?gi=quality` 开启。
- **Owner 链**：`RendererCore` → `GiRenderer`（每 World 一个）→ 世界端 `GiWorld`/`GiVoxelWorld`/`GiWorldLighting`（每帧 4 pass）+ 每 View `GiScreen`（每帧 6 pass）→ FrameProgram `indirect-diffuse`（rgba16float，rgb = 漫反射辐照度/π，a = 线性视深，a = 0 无支撑）→ `NativeSurface` Final Pixel 双边上采样一次读取。`NearestDepthPyramid`（r32float mip，原 SSSR reflection-depth）为 GI 屏幕追踪与 SSSR 共用。
- **不阻塞帧**：冷世界准备是尾随事务（`FrameCoordinator.enqueueTransaction`），随下一普通帧提交；GI 未就绪时帧绑定 1×1 中性 D（无支撑）。原 `RendererCore` 中 Surfel 的视锥禁用、bootstrap 禁用、`pendingModels` 等待与帧生成器 `yield` 已删除。
- **每帧固定 10 pass / 10 dispatch**，与材质数、光源数无关（DevTools 计数，`gi-v3-screen`、`gi-v3-lighting` 证明）。DevTools scope：228–231 世界 schedule/direct/gather/publish，232–237 屏幕 trace/project/filter near/filter far/reconstruct/temporal，238 NearestDepth。
- **已删除**：`engine/src/render/gi/surfel/**`、`surfel_*` shader、WebGIYA 随包资产、`WorldRayScene`/`WorldRayBvh`/`WorldRayBlas`/`WorldRayGeometry`/`WorldRayCapacity`/`world_ray_{bvh,inline,intersection}`、GI V3 `GiScreenAbi` 与 `native_surface` 的 `giGuide/giDiffuse/giOutgoing` 轴、Surfel 示例/面板/预设/oracle/validation lab。

| 部分 | 源码入口 | 现状 |
| --- | --- | --- |
| 事务与 demand（M1） | `GiWorld`、`GiWorldDemand`、`GiBrickPool`、`gi_world_coverage` | View union / toroidal key / generation / 整份容量拒绝；仅 source signature 变化为软脏（bit 4），持久槽按 assignment 摘要复用；新 capture 以同一 Product 的上一份 cut 起步 |
| 世界表示 | `GiVoxelWorld`、`gi_voxel_build` | 每槽 640 B（头 64 + 8³ 占用 64 + r8 距离 512）；占用体素经 ≤8 个 64 体素 chunk 寻址；性能档体素 36 B（3 面入射辐照/π），质量档 48 B（6 面） |
| 世界追踪 | `gi_trace` | 单 pass、每射线一 lane、48/96 步；clipmap 只升不降、空 brick 跳过、r8 距离大步、占用 DDA；离开最粗窗口为 Miss，未知/拒绝/冲突/步数耗尽为 Unknown |
| 世界光照 | `GiWorldLighting`、`gi_world_lighting` | 每帧固定 4 pass（schedule/direct/gather/publish），U = 8192；太阳走本帧 VSM 采样产品；最近 4 盏局部光（无阴影）；2 条 cosine 射线；M4 Welford/confidence/epoch |
| 屏幕端（W4b） | `GiScreen`、`gi_screen`、`NearestDepthPyramid` | 16 px probe、6×6 射线、2×2 交错每帧追踪 1/4（1080p 2040 probe / 73,440 射线）；NearestDepth 层级短追踪后接 `gi_world_trace`；SH9 投影 → 两次 3×3 滤波 → 重建（权重 < 0.05 当帧回退 `gi_world_sample_irradiance`）→ 时域（深度校验双线性历史 + 3×3 邻域钳制）；命中经 `gi_world_mark_visible` 喂回世界 visible 桶。性能档 D 半分辨率 |

## 2. 实测（GTX 1650 Ti，1920×1080，DPR 1，静态机位，128 帧 timestamp 窗口，最终工作树）

| 场景 | GI | GPU union P50 / P95 / max（ms） | GI scope 合计 P50 / P95 | GI 显存（世界 + 屏幕） | 首完成帧 / 视角就绪 |
| --- | --- | --- | --- | --- | --- |
| Sponza | 方案 S | **18.02 / 18.48 / 18.68** | 世界 0.20 / 0.39 + 屏幕 2.69 / 3.02 + NearestDepth 0.13 | 25.1 + 17.9 MB | GI live 29.5 s（`gi-v3-screen` oracle：首帧 3.7 s，live 23.6 s） |
| Sponza | Surfel V2（W0 基线） | 40.57 / 42.53 | ≈ 25.6（Integrate/Resolve/Find） | 148.2 MB | — |
| Dungeon | 方案 S | **15.14 / 17.17 / 17.56** | 0.13 / 0.33 + 1.64 / 2.10 + 0.13 | 24.6 + 17.9 MB | 4.7 s / 9.3 s |
| Dungeon | 关 | 13.30 / 15.14 / 15.66 | — | — | 4.8 s / 9.1 s |
| Bistro（`?gi=1`） | 方案 S | **19.60 / 21.36 / 22.15**（另一次 19.79 / 21.63 / 22.48） | 0.26 / 0.46 + 3.67 / 4.59 + 0.13 | 41.2 + 17.9 MB | 4.7 s / 68.8–74.4 s |
| Bistro | 关（示例默认） | 15.07 / 17.04 / 17.76 | — | — | 4.8 s / 66.4 s |

- 三个场景均无 >30 ms 帧；1650 Ti 性能档目标 P95 < 22 ms 在三个场景都达到（Bistro 余量最小）。
- GI 显存 43–59 MB，低于 W4 验收线 120 MiB。
- `gi-v3-screen`（完整 Sponza 生产 GI）：收敛帧 3（噪声底 0.241），180° 转身首帧支撑率 99.85%、第 1 帧 100%；W4 验收“首帧无黑区、≤ 8 帧进入稳定误差带”通过。
- **成本**：Dungeon +1.8 ms P50 / +2.0 ms P95，Bistro +4.5 / +4.3 ms，主要是屏幕 trace；世界端 4 pass ≤ 0.33 ms。
- **启动**：首完成帧与关 GI 同量级（4.6–4.7 s vs 4.8 s）。Bistro 世界冷构建（140–157 个事务）与 VT/几何精化争用，“视角纹理需求就绪”推迟 0.8–2.6 s（39.6 → 40.4–42.2 s），“视角就绪”推迟 2.4–8 s（66.4 → 68.8–74.4 s）；Dungeon 无可见影响。

## 2.1 画质定量（`gi-quality` oracle，均匀天空 L = 1、太阳关、CPU 路径追踪参考，执行记录 §16）

| 项 | 结果 |
| --- | --- |
| 开阔地面能量 | E/π 0.949（参考 1） |
| 薄墙墙根 0–0.4 m（墙厚 5–40 cm） | 过暗 9–14%；1.6 m 外误差 ≤ 1.6%；两侧对称 |
| 封闭房间漏光（墙厚 5–40 cm） | 平均 ≤ 0.13%，P99 ≤ 2% |
| MASK 顶棚（覆盖率 25 / 50 / 75%） | **透光低估 34 / 50 / 49%**；网格对齐敏感（50% 覆盖移到体素层中间后 −14%） |
| 不透明薄顶棚 | 在体素边界时 −32%，在层中间时 +20% |
| 刚体移动恢复 | 到达处 2 帧、离开处 13 帧；收敛误差 1–2% |
| live → 世界完整 | 16–96 帧（brick 按材质/纹理批次从 Unknown 变为 Surface） |

## 3. 已记录的失败教训（不要重复）

- 多次失败来自 **fixture 自身**（stride 未随 ABI 迁移、assert shim 缺 `rejects`、共享 Scene 导致正确的 stale 拒绝、跨 device readback），修 fixture 而不放宽生产断言。
- **测试产物新鲜度**：改 `engine/src` 后必须 `npm --prefix engine run build:test`，否则 oracle 被 `.test-dist` 身份预检拒绝。
- WGSL 保留字（`self`、`meta`、`target`、`filter`、`layout`、`active`）只在真实 shader 编译时暴露，必须真实编译而非字符串检查。
- 端口 1723 触发 `ERR_UNSAFE_PORT` 属环境失败，重跑即可。
- **GI 材质目录不能只按 revision 缓存（§16.6）**：native 材质场景因 profile 变化重建时 revision 从 1 重新计数，旧目录让全部新材质槽失效，世界整体 Unknown、静默退回环境光，而 `worldReady` 仍为 true。判断 GI 有没有生效要看 `lookup.unknown`，不能只看 live。
- **GI 异步 pump 与帧交错（W5 收尾修复，§15.1）**：pump 在帧之间运行并跨 `await`，期间普通帧继续编码。凡是在 pump 中调用“要求帧边界”的断言 API（`sealGeometry`、`retainGi`、query snapshot 的 currentness），都必须先用对应的非抛出谓词（`GiWorld.sealable`、`GpuNativeMaterialScene.giQueryAvailable`、`GpuScene.queryBindingsReadable`）判定，不满足就留给下一次 pump；把这类竞态当作致命错误会让示例在 22–65 s 崩溃。只有带完整场景精化（Bistro 流式实例变更、Dungeon 快速就绪）的真实整帧运行能暴露它们，隔离 oracle 不会。

## 4. 未闭合项

0. **效果问题（W6 进行中，已定方案）**：保留世界端、重构屏幕端（设计 §11.8）。路径追踪参考（Sponza + Dungeon 6 个机位）：修复步数耗尽返回天空后，5 个机位在 0.8–1.2，剩余偏差为有顶空间天空漏光（最高 2.09×）、太阳反弹偏多（1.4–1.5×）、开阔处天空偏少（0.5–0.7×）。GI 合计 Sponza 5.7 ms（超 4.5 ms 预算，95% 在屏幕端）、Dungeon 3.3 ms。运动闪烁 17%。见执行记录 §18–§19。
1. **局部光无阴影**（墙后漏光未量化）；3 面性能档薄墙背面偏暗；MASK 只按 winner 片元估计覆盖率；闭合盒能量比 Le/(1−ρ) 低 3.9%。
2. **屏幕端几何只来自深度**（重建几何法线，无法线贴图）；设计 §6.6 的 4 B oct 法线产品未实现。
3. **冷构建 pass 数随材质 bin × 段增长**（Sponza 237 pass/批），只在 dirty 期间编码；Bistro 冷启动的“视角就绪”因此推迟 2.4–8 s。Bistro 开 GI 的 P95 余量不足 0.7 ms。
4. **MASK 植被透光低估 34–50%**，结果随网格对齐变化（§2.1、执行记录 §16.4）；墙根过暗 9–14%。
5. 未运行：RTX 2060 SUPER；浏览器内生产 Device Loss；多 View 实景比例；相机连续移动下的构建吞吐；真实资产中的植被画面对比。
