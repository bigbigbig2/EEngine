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

**R0 阶段及全部回审返工（R0.18 返工、R0.19 吞吐/清漆 SSSR 返工、中庭 `396 Refl/HitLightOverflow` 返工、R0.20 三座旗舰 `A↔B` 导出修复与 §14.2 32 帧原分辨率短轨迹）已全部实测收口，现按既定计划正式进入 R1.01（按零稳态包裹、真实异步阶段归属、真实生产 DAG 依赖边、统一绕过管线与 Atrium + 全栈 Bistro 验证重写）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.01](design/eengine-universal-runbook.md#r101) | READY | R0 全部闭合（含 R0.18/R0.19/中庭 396/R0.20 返工） | 三旗舰 `A↔B` 修复后全员 `READY/MATCH`：`classroom` `A↔B FLIP 0.420->0.323 / JOD 5.07->6.25`、`barcelona` `A↔B lumRatio 0.757->1.029 / B↔C 0.259->0.873`、`lone-monk` `A↔B lumRatio 4.483->1.025 / FLIP 0.758->0.172 / JOD 3.32->7.55`；`barcelona`/`lone-monk` 原分辨率 32 帧 §14.2 短轨迹实测落盘 | 按 Runbook R1.01 & §11.4 严格重写 `PipelineCompilationQueue` 全集首用 DAG、零稳态包裹、真实异步阶段归属与 Atrium + 全栈 Bistro 采集 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **Phase 3 R0.20 三座旗舰 `A↔B` 导出/加载修复与 §14.2 32 帧原分辨率短轨迹已收口（R0 正式闭合）**：
  - **核心修复**：① `export-blend.py` 修复对象级材质槽覆盖（恢复 `classroom` 6 盏 `ceillingLamp_light` 发光罩与 15 张公告板画作）、遍历 `depsgraph.object_instances` 捕获 6 盏实例化吸顶点光、透传 `visible_shadow = False` 到 glTF `node.extras.castShadow = false`（解除灯罩自遮挡，接入 EEngine 既有 `InstanceShadowSemantics.ts` 与 Cycles `render_flagship_refs.py`）、仅跳过非相机可见 portal 辅助面保留 `hallWindow` 并双面发光、修复 Blender 5 `ShaderNodeRGBCurve`（改调 `node.mapping.evaluate`）、修复 `ShaderNodeMix(RGBA)` 双贴图/顶点属性混灰与黑塑金属误判；为 `barcelona` 烘焙混合晚霞天空至 `1024×512` `world-env.hdr`、修复 `ShaderNodeBsdfTranslucent`（蜡烛/莲花/秋叶）；为 `lone-monk` 烘焙上游 `HSV(V=0.25)` 与 `ShaderNodeValue`；② `PerspectiveCamera.ts` 新增 `shiftX/shiftY`（NDC `projectionMatrix[8/9]`，`equals`/`copy` 保真）并贯通 `scene-host.ts`/`source-input.ts`/`main.ts`/`render_flagship_refs.py`/`capture-flagship-live-c.mjs`，与 `lone-monk` 4:3 `shift_y=+0.071` 亚像素对齐；③ `main.ts` 新增 `loadBlenderWorldHdr`（与 `environment_ibl.ts:oct_decode` 精确匹配）；④ `build-flagship-references.mjs` 自动按 `.source.glb` / `scene-info.json` SHA-256 仅失效并重建受影响 `B` 参考（复用未变 `A`）；⑤ `short-bench.mjs` / `hero-baseline.mjs` / `temporal.mjs` / `session.mjs` 支持 §14.2 32 帧原分辨率轨迹、流式 `createMotionShimmerAccumulator` + 原地排序 `Float32GrowList`、跳过 `post_translucency_hdr` 多余二进制回传，并将 `READY` 静态参考身份绑定进短轨迹收据。
  - **实测与 12 张视觉自审**：`engine` 与 `examples` `tsc --noEmit` 0 错，`diagnostics-{gate,short-bench,reference-cost,temporal}` + `camera-whip-stability` 58/58 与 `blender-scenes.test.mjs` 6/6 全过；`bench doctor` 三旗舰全员 `files: READY / conversion: MATCH / reference: READY`（`omittedInstances=0, unsupported=0, texturesMissing=0`）；重新采集原分辨率实机 `C` 并目视自审全部 12 张三联图/热图/4× 裁片（`.local/validation/R0.20/parity/{classroom,barcelona,lone-monk}/`）：`classroom` `A↔B FLIP 0.420->0.323 / JOD 5.07->6.25`、`A↔C FLIP 0.539->0.382 / JOD 4.83->5.57`；`barcelona` `A↔B lumRatio 0.757->1.029 / FLIP 0.270->0.156`、`B↔C lumRatio 0.259->0.873 / FLIP 0.551->0.251`；`lone-monk` `A↔B lumRatio 4.483->1.025 / FLIP 0.758->0.172 / JOD 3.32->7.55`。§14.2 32 帧原分辨率短轨迹：`barcelona` `1280×720`（`quick-1798003075234.json`，`115.3 s`，`cmdP50=93.30 ms`，`shimmerLog2Rms=0.1005`）与 `lone-monk` `1440×1080`（`quick-1798003223797.json`，`161.9 s`，`cmdP50=27.98 ms`，`shimmerLog2Rms=0.0235`）均 `MEASURED / TRACKED_BASELINE / READY`；`classroom` `1920×1080` 32 帧 5 通道回读受限于 4 GB VRAM 上 `EcpAuditReadback` 每帧 `~200 MB` 临时缓冲反复创建在 `frame 9..31` 静默超时（已登记至账本为诊断回读限制，保留原分辨率静态 `A↔B↔C` 与 8 帧收据 `quick-1797966729047.json`）。
- **下一步（Phase 4）**：严格按 Runbook R1.01 & §11.4 重写 R1.01（零稳态命令编码器/Pass 包裹、真实异步 `caller/phase` 归属、真实生产 DAG 依赖边、统一绕过 `PipelineCompilationQueue` 的管线、纯 GPU `pass.setPipeline` `firstUse`、`PreparedPipeline.ts:99` 守卫、`U:pipeline-compilation-concurrency` + K14 300-job 乱序验证 + Lab Atrium 首次 prepare + 全栈 Bistro 验证）。
- 近期已闭环提交：R0.18 返工（`68bd534a3`）、R0.19 一期（`d676cf5ec`）、R0.20 初版（`8d419feaf`）、R0.19 返工二期（`b6ff1e131`）、中庭 396 返工（`3c6ff710c`），本提交为 R0.20 旗舰 `A↔B` 修复与 §14.2 短轨迹收口（正式闭合 R0）。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
