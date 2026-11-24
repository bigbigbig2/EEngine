---
id: docs/readme
state: current
verifies:
  files:
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/gi/v3/GiRenderer.ts
    - docs/architecture/native-shading.md
    - docs/VALIDATION.md
    - docs/workstreams/gi.md
    - docs/design/eengine-gi-2026-11.md
    - tools/check-docs.mjs
---

# EEngine 工程知识入口

**源码及其直接消费者是唯一最高事实源。** 本页只负责快速定位当前生效架构、模块 Owner、已知核心问题与验证方式；历史演进细节按需通过 Git 追溯。

## 1. 当前架构速览（`master` 生产事实）

```text
AssetRelease (OELC1 / OEGPACK6 / Image5-6；格式版本见 domains/virtual-assets.md)
  → ScenePublication & GpuModelResidency (共享几何/纹理租约)
  → ViewGeometryExecution (法线锥 + LDS 微剔除 → Visibility rg32uint + FrameInstances 336B)
  → HierarchicalZBuffer (rg16float + 条件恢复)
  → VSM (DepthBounds → Demand → Allocate → Raster → Invalidate) / XeGTAO / LocalLightWork / Clouds & Fog
  → OpaqueDirectionalLightPass (rgba16float 太阳+VSM) + NearestDepth (r32float, GI/SSSR 共用)
  → GI 方案 S（世界网格 SDF clipmap：GiSdfClipmap 合成 1 pass + GiWorldLighting cache_resolve 1 pass；屏幕 probe 13 pass → indirect-diffuse D；NativeSurface 之后 1 个 radiance capture 供下一帧屏幕命中，GI U1）
  → NativeSurface (Material Graph → Native Compute Bins → HDR + TemporalSeed rg32uint 8B/px)
  → SSSR (quarter-rate + 空闸门) → NativeTransparency (WBOIT) → EnvironmentResolve
  → NativeTaaRuntime (Scale=1.0) / Fsr3UpscalerRuntime (Scale<1.0)
  → BloomPass (半分辨率) → SurfacePresentPass (融合 RCAS + Glow)
```

| 分类 | 状态与入口 |
| :--- | :--- |
| **生产主链（V6 已合流）** | `RendererCore` → `FrameProgram` / `FrameProgramLowering` → `ViewGeometryExecution` → `OpaqueDirectionalLightPass` + `NativeSurface` → `NativeTaaRuntime` / `SurfacePresentPass` |
| **生产 GI** | **方案 S**（W5，2026-11-20）：`engine/src/render/gi/v3/GiRenderer.ts` → `GiWorld`/`GiSdfClipmap`/`GiWorldLighting` + `GiScreen` → FrameProgram `indirect-diffuse`；公开设置 `globalIllumination: { enabled, profile }`。世界端为网格 SDF clipmap（P2-3）；设计见 [GI 设计](design/eengine-gi-2026-11.md)，进度见 [GI 工作线](workstreams/gi.md) |
| **实验 / 未切生产** | 无（GI 已在 W5 原子切换） |
| **已退休（禁止恢复）** | Surface C / SurfaceWorkRuntime V3、General VM、统一 Closure Cache/History、SCGI、**Surfel GI V2 与 WorldRay BVH/BLAS（W5）**、**GI V3 exact/查询/辐射度 solver/Guide 链（W4a/W5）**、OEGPACK 3–5、旧 `HierarchicalWorkGenerator`/`FrameGeometryArena`/`NativeVisibilityPass`、Project OS / `vibe` 治理脚本。详见 [历史架构摘要](architecture/history-summary.md)。 |

## 2. 修改模块时先看什么（按需加载）

| 你要改的模块 | 先读核心源码 | 配套领域文档 |
| :--- | :--- | :--- |
| **Renderer / FrameGraph / 时域与后处理** | `engine/src/render/pipeline/RendererCore.ts`、`FrameProgramLowering.ts`、`NativeTaaRuntime.ts`、`SurfacePresentPass.ts` | [Frame Runtime](domains/frame-runtime.md) |
| **虚拟几何 / 可见性 / HZB / VSM** | `engine/src/render/ViewGeometryExecution.ts`、`HierarchicalZBuffer.ts`、`engine/src/render/vsm/*` | [Visibility](domains/visibility.md) |
| **材质 / 纹理 / VT / 离线与 Web 资产** | `engine/src/gpu/GpuNativeMaterialScene.ts`、`VirtualTextureResidency.ts`、`engine/src/assets/AssetRelease.ts` | [Materials & Textures](domains/materials-textures.md) · [Virtual Assets](domains/virtual-assets.md) |
| **NativeSurface / 光照 / AO / SSSR / 天气 / 透明 / GI** | `engine/src/render/surface/NativeSurface.ts`、`shaders/native_surface.ts`、`OpaqueDirectionalLightPass.ts`、`engine/src/render/gi/v3/GiRenderer.ts` | [Shading](domains/shading.md) · [GI 工作线](workstreams/gi.md) · [GI 设计](design/eengine-gi-2026-11.md) |
| **WebGPU 能力 / 验证与工具链** | `engine/src/gpu/GraphicsContext.ts`、`tools/gpu-oracle.mjs`、`validation/src/runner/run-case.mjs` | [Platform](domains/platform.md) · [WEBGPU](WEBGPU.md) · [VALIDATION](VALIDATION.md) |

## 3. 核心文档索引

- **产品目标与不变量**：[PRODUCT](PRODUCT.md) · [Native Shading 全局不变量](architecture/native-shading.md) · [WebGPU 2026 能力合同](WEBGPU.md) · [历史架构摘要](architecture/history-summary.md)
- **活跃工作线（接手先读该页顶部的「状态」）**：[GI（P0–P4）](workstreams/gi.md) · [施工日志](workstreams/gi-log.md)（设计：[GI 设计](design/eengine-gi-2026-11.md)，唯一设计依据）；[材质 PSO 冷编译](workstreams/pso-cold-compile.md) · [施工日志](workstreams/pso-cold-compile-log.md)；[植被：部件装配 + 体素 + 视差替身](workstreams/vegetation.md) · [施工日志](workstreams/vegetation-log.md)（设计：[架构](design/eengine-vegetation-architecture-2026-11.md) · [实现](design/eengine-vegetation-implementation-2026-11.md)）
- **实施中的设计**：[GI 设计：网格 SDF 世界 + 屏幕 probe](design/eengine-gi-2026-11.md)
- **已上线模块的设计**：[SSSR V4](design/eengine-sssr-v4-fixed-rate-2026-11.md) · [XeGTAO V3](design/eengine-xegtao-v3-fixed-rate-2026-11.md) · [DevTools 规范](design/EEngine-DevTools-System-Spec.md) · [现状审查与下一模块选择（2026-11-21）](design/eengine-architecture-review-2026-11-21.md)
- **稳定契约与决策**：[Specs 规范](specs/README.md) · [Contracts 合同](contracts/README.md) · [ADR 决策记录](adr/README.md) · [Porting 来源账本](porting/README.md)
- **实测数字**：[性能基线](performance/README.md)（全部实测数字只记在这里）
- **验证**：[VALIDATION](VALIDATION.md)（测试规则只记在这里）
- **历史（冻结，不再维护）**：GI 改造方案与 P2 设计（2026-11-25 合并进 GI 设计）：[GI 改造方案](history/design/eengine-gi-rework-2026-11.md) · [GI P2 实施设计](history/design/eengine-gi-p2-sdf-2026-11.md) · [GI 改造工作线](history/workstreams/gi-rework.md) · [日志](history/workstreams/gi-rework-log.md)；GI 改造之前的工作线（2026-11-23 停止，只作背景）：[GI W6](history/workstreams/gi-w6.md) · [日志](history/workstreams/gi-w6-log.md)、[GI W7](history/workstreams/gi-w7.md) · [日志](history/workstreams/gi-w7-log.md)、[GI 世界端 V4](history/workstreams/gi-world-v4.md) · [日志](history/workstreams/gi-world-v4-log.md) · [V4 设计](history/design/eengine-gi-world-v4-2026-11.md)；[最终收敛设计](history/design/eengine-final-convergence-2026-11.md)（方案 S 原始设计、W1–W5）· [最终收敛执行记录](history/implementation/eengine-final-convergence-execution-2026-11.md) · [全工程架构审查](history/design/eengine-architecture-review-and-convergence-plan-2026-11.md) · [V6 全引擎收敛记录](history/implementation/eengine-v6-overall-convergence-2026-11.md) · [GI 设计复盘](history/design/eengine-gi-landscape-review-2026-11.md) · [GI V3 M0–M5](history/design/eengine-gi-v3-surface-radiance-2026-11.md) · [Surfel GI V2](history/design/eengine-surfel-gi-v2-2026-11.md)

## 4. 文档规则

信息按寿命分层，每类只放在一个地方：

| 类别 | 位置 | 规则 |
| --- | --- | --- |
| 不变量与契约 | `architecture/`、`specs/`、`contracts/`、`adr/`、`porting/`、`WEBGPU.md`、`PRODUCT.md` | 长期有效，改动要有决策依据 |
| 模块现状 | `domains/*.md` | 只写 Owner、结构事实、已知陷阱与缺口；**不放基线数字表**（缺口可以用一个量级数字说明严重程度），基线链接到性能基线 |
| 实测数字 | `performance/README.md` | 唯一的位置；每组数字写明日期、设备、代码版本或着色器哈希、测量工具和口径 |
| 测试规则 | `VALIDATION.md` | 唯一的位置；其他文档只放链接 |
| 工作线 | `workstreams/<name>.md` + `<name>-log.md` | 主页依次是：状态（顶部，不超过一屏）、目标与验收、当前设计、施工步骤、决策记录（一行一条）、待验证问题。日志只追加，每步不超过 10 行 |
| 已上线模块的设计 | `design/` | 模块上线后保留，作为设计说明 |
| 历史 | `history/` | 退休方案、已完成工作线的设计和执行记录、调研；冻结不改，`rg` 默认不搜。被取代的 ADR 和 `architecture/history-summary.md` 留在原位，标 `state: history` |

- 每完成一个步骤只改两处：工作线的「状态」，加日志的一条。设计变了就直接改原来那一节，再在决策记录里加一行。
- 工作线完成后：结论并入对应的 domain 文档和性能基线，工作线两页移到 `history/`。
- 跨文档引用链接到文档或标题，不写"§11.4"这类章节号。
- frontmatter：`state: current | history`；`current` 文档在 `verifies.files` 里列出它描述的源码。`npm run check:quick` 会运行 `tools/check-docs.mjs`，检查 `state`；`verifies.files` 必须列具体文件（目录会被拒绝），可选 `verifies.symbols: [path#Symbol]` 要求符号确实存在；文档写的版本号（WebABI、OEGPACK）要与代码常量一致；current 文档里的相对链接有效。
