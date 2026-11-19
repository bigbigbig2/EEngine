---
id: readme
state: current
verifies:
  files:
    - engine/src
    - validation
    - docs
---
# EEngine 文档导航

先核对目标源码、公开入口、真实生产消费者和近目录 AGENTS.md，再阅读设计。设计目标、源码实现与实际验证是三件不同的事；历史结果不证明最新代码的正确性、画质或性能。

## 架构与模块

- [Native Shading 架构母稿](architecture/native-shading.md)：全局架构不变量。
- **V6 全引擎极致性能重构**：见下方 [V6 接手入口](#v6-接手入口)。这是性能分支路线，不是 `master` 上的 GI V3 M1–M6。
- B++ 分频渲染（停止，历史研究）：[设计](design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md) / [执行与恢复记录](implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#production-recovery) / [历史 Product 与 Work ABI](contracts/bpp-product-work-abi.md)。恢复分支以`ceb18015`稳定生产链为依据，完整研究由`backup/bpp-e48c812f`保留；不继续M1～M5或Software VRS。
- 全量架构重构路线（终止，历史研究）：[设计](design/eengine-final-architecture-reconstruction-design-2026-11.md) / [Phase1失败、实验与稳定链恢复记录](design/eengine-final-architecture-reconstruction-execution-plan-2026-11.md#phase1-terminated-restoration)。用户终止Phase1，Phase2～7不推进；恢复`fa3879ee`的实例/NativeSurface/方向光/SSSR生产链，保留Phase0资源账本和独立森林遍历改进，不保留World/View或128B热表试验链。
- 原生比例 1.0 性能重构：[设计](design/eengine-native-scale1-performance-reconstruction-2026-11.md) / [执行计划](implementation/eengine-native-scale1-performance-reconstruction-execution-2026-11.md)。依据当前 Surface/SSSR/VSM/Weather 热路径重组局部恢复、阴影消费、环境过滤与实际工作；0.7/0.5 档位留后续，目标与源码实现/实测收益分开。
- 用户 API 与包消费先读 [仓库 README](../README.md#user-api)：一个包的 root / assets / integration / devtools；真实 dist 验证不由源码示例构建替代。
- 用户世界与运行时边界：[设计](design/eengine-user-world-runtime-boundaries-2026-10.md) / [执行计划](implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md)。覆盖 Scene、可复用模型、批量实例、统一发布和 View；目标与源码事实分开，不替换渲染算法母稿。
- 总体粗路线：[设计](design/eengine-feature-expansion-roadmap-2026-10.md) / [执行记录](implementation/eengine-feature-expansion-execution-2026-10.md)。
- 旧 SCGI 重构（历史）：[设计](design/eengine-scgi-reconstruction-2026-10.md) / [执行记录](implementation/eengine-scgi-reconstruction-execution-2026-10.md)。旧owner已由SurfelGI替换，仅保留历史决策/失败记录。
- Surfel GI V2：[设计评审](design/eengine-surfel-gi-v2-2026-11.md) / [执行计划](implementation/eengine-surfel-gi-v2-execution-2026-11.md)。以固定 WebGIYA donor 为核心；新生产owner已切换，实际正确性/集成/成本状态只读执行记录。
- SSSR V4 Fixed-Rate：[设计](design/eengine-sssr-v4-fixed-rate-2026-11.md) / [执行记录](implementation/eengine-sssr-v4-fixed-rate-execution-2026-11.md)。默认 Low-Rate、手动 Full-Rate，共用单一新管线；旧全率三段链只留历史。
- XeGTAO V3.1 Fixed-Rate：[设计](design/eengine-xegtao-v3-fixed-rate-2026-11.md) / [执行记录](implementation/eengine-xegtao-v3-fixed-rate-execution-2026-11.md)。默认 Fast Scalar，独立低率 AO 时域、几何过滤及全率重建，另有三个显式固定档；旧 Ultra/Denoise/Latin 仅作历史。
- 当前图片传输与 GPU 驻留：[设计](design/eengine-extreme-web-asset-compression-2026-10.md) / [执行记录](implementation/eengine-extreme-web-asset-compression-execution-2026-10.md)。保留现有 Image/VT 合同、来源及实际实施证据；未来 Offline 编译与 transport 选择归下一项。
- 流式 VT RDO-BCn 与 OEIM 重构：[设计](design/eengine-v5-vt-rdo-bc-streaming-2026-11.md) / [执行记录](implementation/eengine-v5-vt-rdo-bc-streaming-execution-2026-11.md)。普通纹理保持 `AVIF + Spark`，`mode: "virtual"` 切换为离线 `RDO-BC7/BC5/BC4/R8 + Zstd` `bc-page`（`schemaVersion: 6` / `OEIM`）与运行时 Baked Fallback O(1) 采样。
- 统一 Offline Asset Compiler：[设计](design/eengine-offline-asset-compiler-2026-11.md) / [执行计划](implementation/eengine-offline-asset-compiler-execution-2026-11.md)。Exact 优先，统一 Geometry/Query/Image/Material/Instance 编译、增量 CAS 与 Range 发布，吸收原局部 Cook 方案；不替换 Native Shading 算法母稿。
- 虚拟几何产品、层次可见性与几何执行重构：[详细设计](design/eengine-virtual-geometry-reconstruction-2026-11.md) / [执行计划](implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。统一 LOD/Render/Exact Query 三范围、属性约束、G5/Q5 产品、驻留描述符、层次遮挡恢复与有界 packet/key，覆盖离线到全部消费者及回收；六类性能纠正连续实施、唯一生产owner、接通后集中验证。旧包和缓存保留，完整 Zorah 不自动运行。当前目标以新设计为准，实际状态只读执行计划；既有 Offline/User World 的其他职责继续有效。[上一版设计](design/eengine-geometry-cook-runtime-reconstruction-2026-11.md)与[执行实测](implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)转历史追溯。
- Transparency × Physical Environment：[最终设计](design/transparency-environment-final-design.md) / [执行计划](implementation/transparency-environment-execution-plan.md)。环境成像、GPU透明与天气介质联合项目；详细模块状态与验证只读执行计划。
- 植被覆盖与远景保持：[专项方案](design/eengine-foliage-coverage-2026-11.md) / [实施入口](implementation/transparency-environment-execution-plan.md#foliage-hash-20261111)。衔接叶片 hashed coverage/平均 alpha、premultiplied 颜色、已有 G5 面积保持与 native 消费者，不替换透明和几何总体设计。
- [实现与 owner 边界](domains/README.md)、[合同](contracts/README.md)、[验证要求](VALIDATION.md)、[来源与移植](porting/README.md)。

详细单元状态、原失败和未完成验证保留在对应执行记录，不由导航页重复维护。其他模块按用户授权启动；暂停不撤销已有实现，也不把未完成资格改写为通过。新模块从当时源码和成熟实现出发，只维护其实际需要的一对设计/执行文档。

## 文档职责

| 位置 | 内容 |
| --- | --- |
| architecture/ | 持续有效的当前架构与跨模块不变量，不维护研发代数或施工状态 |
| design/ | 总体路线和模块目标、算法与设计理由 |
| implementation/ | 单元实施、实际验证、未完成工作和日期化记录 |
| domains/ | 已实现原理、owner 边界与缺口，不再对应 domain YAML |
| contracts/、specs/ | 跨 owner 合同和 ABI |
| sources/、porting/ | 固定来源、许可证、具体移植映射与采用边界 |
| adr/ | 决策和替代关系 |
| reviews/、performance/、archive/ | 历史研究、审查和诊断，不定义当前流程 |

`state: current` 不证明实现或性能通过；`history` 仅供追溯。保留 frontmatter 作为阅读提示，但 Project OS、workstream/domain 路由、check registry 和文档治理 CLI 已退休，历史文档中的对应命令不再适用。不为这些旧元数据建立替代治理框架。

浏览器 case registry 是仍在使用的验证配置：在 `validation/` 中运行 `npm run generate:registry` 显式生成，`npm run validate:registry` 只读检查。它不读取项目治理模型。

示例拆分与本机画面验收见 [Weather / Transparency 展示实施记录](implementation/weather-transparency-showcases.md)；它记录示例事实与视觉欠项，不替代 Renderer 设计/执行 authority。

## V6 接手入口

代码与文档统一在 `perf/v6-architecture`，从 `f6c0678d` 分出，未合入 `master`。当前路线：**M1 → M3 → M2 → M5 → M4 → M6**。编号代表职责，箭头才是执行顺序；U1–U5 等是各模块内部单元。

全引擎对照、已保留重构与尚未闭合的资格见 [V6 整合验收记录](implementation/eengine-v6-overall-convergence-2026-11.md)。不进入 M7。

| 模块 | 接手入口 |
| --- | --- |
| M1 · 原生 TAA、后处理与晴空分帧 | 已提交 `b50f1e86`：[设计](design/eengine-v6-m1-native-temporal-post-sky-2026-11.md) / [执行及硬件结果](implementation/eengine-v6-m1-native-temporal-post-sky-execution-2026-11.md) |
| M3 · 虚拟几何 GPU 剔除与执行收敛 | 已提交 `7b84281f`：[设计](design/eengine-v6-m3-virtual-geometry-gpu-culling-2026-11.md) / [执行及硬件结果](implementation/eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11.md) |
| M2 · NativeSurface、紧凑方向光/VSM 与 VT 采样 | [设计](design/eengine-v6-m2-native-surface-directional-vt-2026-11.md) / [执行与验收](implementation/eengine-v6-m2-native-surface-directional-vt-execution-2026-11.md)。 |
| M5 · SSSR / XeGTAO / Weather 屏幕空间与介质减负 | 收尾通过：[设计](design/eengine-v6-m5-screen-space-weather-2026-11.md) / [复审与实测](implementation/eengine-v6-m5-screen-space-weather-execution-2026-11.md#收尾复审)。 |
| M4 · VT 多页流式与 VSM 精确失效 | [设计](design/eengine-v6-m4-vt-vsm-locality-2026-11.md) / [执行及未达指标](implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md)。 |
| M6 · CPU 编码、冷编译与大场景发布 | 当前入口：[设计](design/eengine-v6-m6-startup-frame-resources-2026-11.md) / [执行](implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md)。 |

[来源账本](porting/renderer.md#v6-m2-native-surface-directional-vt-20261118) 与 [历史初始审计](archive/eengine-v6-initial-performance-audit-2026-11-18.md) 可供追溯。初始审计使用旧候选编号，推算不等于实测；当前顺序与编号以本节为准。此前 M1/M3 的截图、热点与轻量汇总见 [硬件记录](performance/2026-11-18-v6/hardware-captures.md)。大体积原始采样与本地场景资源不入 Git；不要把 M1/M3 历史证据当作 M2 或 GI 合流结果。
