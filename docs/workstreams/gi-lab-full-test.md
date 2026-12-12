---
id: workstreams/gi-lab-full-test
state: current
verifies:
  files:
    - AGENTS.md
    - docs/design/eengine-endgame-architecture-v2.md
    - docs/design/eengine-endgame-refactoring-plan-v2.md
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/component-ledger.py
    - tools/diagnostics/video-metrics.py
    - tools/diagnostics/roofline-ledger.mjs
    - validation/labs/proving-ground/pg-lighting-parity/thresholds.json
    - examples/modules/gi-lab/main.ts
    - examples/modules/gi-lab/scene.ts
    - validation/labs/proving-ground/pg-seed-gi-lab/pg.case.json
    - validation/labs/proving-ground/pg-seed-gi-lab/thresholds.json
    - tools/diagnostics/run.mjs
    - tools/diagnostics/gate.mjs
    - tools/diagnostics/source-map.json
    - tools/diagnostics/knobs/registry.json
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/CaptureOverrides.ts
---

# gi-lab 全量测试与修复工作线

[日志](gi-lab-full-test-log.md) · [诊断系统设计](../design/eengine-render-diagnostics-v3-2026-12.md) · [gi-lab 示例](../../examples/modules/gi-lab/README.md) · [种子用例](../../validation/labs/proving-ground/pg-seed-gi-lab/pg.case.json) · [验证入口](../VALIDATION.md) · [诊断 v3 原工作线（历史）](../history/workstreams/render-diagnostics-v3.md)

**全局目标**：极致性能（逼近硬件物理极限 Hardware Roofline）+ 媲美顶级现代化光线追踪 AAA 游戏引擎画质（废除 `1080p 60 FPS` 等固定帧预算封顶口径），定义与核算规约见 [AGENTS.md](../../AGENTS.md)「全局目标」与 [统一性能与画质度量账本](../performance/README.md)。本工作线是它在 gi-lab 上的落地。

## 状态（2026-12-12）

**生产在途：M4 反射命中光照与原合成合同 C2。下一张可开工的验证卡：[A 可信对照](#a-可信对照)，尚未实施。** M4 继续按原卡推进，A 先做独立的证据完整性和已知答案控制，接入共享文件前对齐工作树。实际比较使用同一可复现快照，受影响的历史结论在通道校准后重判。

| 接手任务 | 执行入口 | 退出或交接 |
|---|---|---|
| 继续 M4 | [光照设计与模块表](../design/eengine-lighting-shading-architecture-2026-12.md) | S2 两位姿、主厅与分项、成本及用户目视。主厅下限仍待定 |
| 开始 V2 | [A 卡](#a-可信对照) → [计划与专题映射](../design/eengine-endgame-refactoring-plan-v2.md) → [C7 测量设计](../design/eengine-endgame-architecture-v2.md) | 验证工具能判对与错，交付带缺口的生产基线。A 只授予测量资格 |
| 收口 M3b / V3 | [原六类缺陷](../design/eengine-lighting-shading-architecture-2026-12.md)与[计划 F](../design/eengine-endgame-refactoring-plan-v2.md) | M4 → M3b → V3。按实际依赖带入 B/C/D/E 相关证据。完整替换工作按整卡边界执行 |
| 核验 M8 | `1d9f44da` 已含流送和 VSM 部分实现，见[可见性](../domains/visibility.md)与[资产链](../domains/virtual-assets.md) | P2/P3 实机长尾、PSO 与跨系统峰值仍待核验。按 D 复核已有实现 |
| 最终交付 | [计划 J](../design/eengine-endgame-refactoring-plan-v2.md)与[统一账本 P1–P5](../performance/README.md) | 独立 Cycles 静态与动态、物理分项、全部现象、硬件成本、用户目视全部满足才闭合 |

M 编号保留原工作目标，V2 字母表达跨模块依赖。`P1 Cycles` 是本工作线的历史卡名，性能账 `P1` 指稳态性能。旧设计的 C0–C4 用“原合成合同”标识，V2 C1–C7 见七合同设计。开工与进度只维护在本页及[日志](gi-lab-full-test-log.md)。

## 基线与待复核缺陷（2026-12-11 快照）

- **唯一活跃的渲染画质 / 性能工作线。** 2026-12-09 用户决定：不建单独的效果靶场，把 gi-lab 一个示例测透，修掉其中暴露的引擎问题；之后换其他示例时，复制同一用例模板再跑一遍。
- 接手渲染诊断 v3：D1（内核与检测器）、D2（探针与归因）、D3（时域）已闭合；D4（物理真值、性能同账与门禁）部分完成。诊断工具链继续作为本工作线的测试手段，原工作线已归档。
- **G1 gi-lab 全测与修复（2026-12-09 用户授权开工）。** 不按效果拆卡；修复按台账逐条推进。**1080p 全量基线（2026-12-10，`aafec654`，62 位姿，57 min）**：`.local/diagnostics/pg-seed-gi-lab-20261210-050554/`，S1–S5 全部检出，汇总见[日志](gi-lab-full-test-log.md)。这是 R2a / R4a 的改动前对照；`dd0b4714` 的半截台账作废。
- **P1 Cycles 观感对标**（2026-12-10 用户授权开工）。导出器 v2、`lighting-parity`、显示自检、FLIP / JOD 与 A/B 页已有[六机位基线](../reports/2026-12-10-cycles-parity-baseline/README.md)。P1-4 / P1-4b / P1-5 与 R0、R2a、R4a、M0–M3 的原口径结果见[光照评审](../design/eengine-lighting-shading-architecture-2026-12.md)和[日志](gi-lab-full-test-log.md)。S1–S5 的历史归因需按 A 的信号资格复核，尤其是运动、屏外反射和多灯子项。
- **旧总账不作为证据**：`docs/history/audits/` 中「gi-lab specular 4×4 马赛克已消除、M11 反射 PASS」的结论，被 2026-12-09 用户截图（specular 区地面成块马赛克、金属球斑驳噪点）推翻。
- 已知缺陷（诊断 v3 结论，阈值均为 draft，未经全量复跑）：

| 编号 | 现象 | 当前归因（owner） | 证据状态 |
| --- | --- | --- | --- |
| S1 | 阴影边缘锯齿、梳齿 | 运动：`vsm/coarse-fallback`（冻结补帧修好 93.5%）；静止细遮挡物：`vsm/depth-content`（偏置置 0 只修好 15–20%） | M3 已修：`pg-l3-sun-shadow-edge` 32/32 PASS、`s-redwall-gate@f15` PASS（待 V3 全量复跑） |
| S2 | 光滑地面反射成块马赛克，金属球黑斑和噪点 | `reflections/specular`：HiZ 未命中后的 Mirror SDF → Surface Cache 回退（约 0.25 m 网格）在 `r < 0.08` 无空间滤波，且以 alpha = 1 覆盖 GI 探针混合结果 | 新判据未在 GPU 复跑，偏弱 |
| S3 | 墙根亮线漏光、地面孤立亮斑 | `gi/diffuse`（直接光阴影零漏光） | 草稿 |
| S4 | 暗部发死、接触处纯黑块 | `gi/diffuse` 为主（约 261 万 px），其次 `reflections/specular`；总亮度 / Cycles 0.86–0.90 | 草稿 |
| S5 | 转身经过红墙的颜色涂抹和拖影 | `gi/diffuse-lag`（占运动误差 99%），不是 TAA 历史 | 待用户目视确认 |
| — | 静止闪烁：cornell 8 帧中约 6% 像素 log 亮度标准差 > 0.15 | 未归因 | 待复跑 |
| — | 切镜后 48 帧误差面积仍约 6% | 未归因 | 待复跑 |
| — | 引擎太阳直射 / 解析 0.95–0.97（Cycles 1.01） | 未归因 | 草稿 |
| — | 显存浸泡增长 9.21 MiB（> 8 MiB draft） | L0 | 两位姿 verdict INVALID，未复跑 |
| D-GI（录屏新增） | `gi-lab` 动态开关全开时暗室后墙大块 GI 方格呼吸闪烁；天窗挡板/蓝盒移动 4 帧脱离 World SDF 致屏外 GI 失步；前景暗柱紧贴高亮庭院轮廓 1–2 px 白边 | `gi/surface-cache` + `gi/dynamic-classifier` + `gi/upsample` | 2026-12-11 用户 43 s 1080p 实机录屏确认根因，排入 **M3b**（M4 后、V3 大考前） |
| D-LVSM（录屏新增） | 暗室巡游点光下球底阴影中心白点漏光、边缘 `0.75 px` 硬锯齿、近距白盒墙角跨 Cubemap 面/跨页阴影折线撕裂、低模球终结线多边形环与背光白麻点 | `vsm/local`（`vsm_local_demand.ts` + `vsm_local_sampling.ts`） | 2026-12-11 用户 43 s 1080p 实机录屏确认根因，排入 **M3b**（M4 后、V3 大考前） |

## 做法：一个示例测透

1. **覆盖矩阵**：空间 × 效果 × 状态，全部落在 `pg-seed-gi-lab` 一个用例内。
   - 空间：5 个验证区（Cornell 主厅、动态遮挡区、暗室与局部光、粗糙镜面阶梯、柱列与薄墙），各取远 / 近 / 特写，加上用户报告的机位。
   - 效果：L0 运行时与错误、L2 材质 BRDF、L3 太阳直射 / VSM、L3b 局部光、L4 AO、L5 GI、L6 反射、L7 时域 / 曝光 / 后处理。
   - 状态：静止收敛、运动（平移、甩镜、绕柱去遮挡、跨区扫掠）、切镜收敛、静止闪烁、光照预设、动态开关、质量档 `performance` / `quality`。
2. **真值**：T0 解析太阳可见度（每个位姿）；T1 Cycles（全部静态位姿，内容哈希缓存）；T2 引擎参考 / 冻结收敛帧（时域）；T3 白炉（材质能量）；以及逐模块 Capture-only 开关的反事实。
3. **性能同账**：每个位姿同时记录逐 pass 真 GPU 时间戳；重点 pass 按 [统一性能与画质度量账本](../performance/README.md) 核算工作量、目标 GPU（如本机 GTX 1650 Ti）理论物理下限 $T_{\text{floor}}$ 与 Roofline 效率 $\eta$，同步盯防运动/失效长尾。画质修复和性能优化共用这本账。
4. **缺陷台账**：按 owner 汇总、按严重度排序；每条都有复现位姿、裁切、真值对照、反事实一致率和该 owner 的耗时。
5. **定位与复核**：按阴影、AO、GI、反射、时域追踪上游对下游的贡献。先检查 `diag:plan` 的实际覆盖，再选能证伪当前假设的点名用例。整卡只做一次集中验收，`diag:layer` 空选择或未映射文件均需补证。
6. **完成标准**：台账清零或只剩用户认可的残差；阈值经用户确认冻结；性能账无未解释回退；用户目视确认。
7. **换示例**：复制 `pg-seed-gi-lab`，改 `page`、`adapter` 和位姿，沿用同一套检测器、真值和门禁。

## 工具速查

- 单用例：`node tools/diagnostics/run.mjs pg-seed-gi-lab [--poses a,b] [--smoke]`；门禁：`npm run diag:smoke`（≤ 300 s，1080p；2026-12-10 用户批准，原 720p 下 120 s）/ `diag:layer`（按改动文件选用例）/ `diag:full`（`-- --knobs` 加旋钮同账）/ `diag:plan`。
- 产物：`.local/diagnostics/<run-id>/`（`ledger.json`、`report.html`、裁切），身份含 HEAD、设备、视口与用例哈希。
- 检测器：`numeric`、`shadow-edge`、`leak`、`temporal-error`、`sharpness`、`flicker`、`convergence`、`blockiness`、`dark-hole`、`energy-roi`；白炉 T3 用例 `pg-t3-white-furnace`，运行时 L0 用例 `pg-l0-runtime`。
- 归因：太阳阴影分解探针 `sun_shadow_probe`；时域 pre / post-TAA 分解；物理分量 owner（sun-direct / diffuse-other / specular-other / emission）。
- 旋钮：`tools/diagnostics/knobs/registry.json`（18 项摊销 / 节流点）；Capture-only 覆盖开关 `engine/src/devtools/CaptureOverrides.ts`，默认不武装。

## 模块表

| 模块 | 目标 | 验收口径 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **G1 gi-lab 全测与修复** | 基线台账、复核与缺陷收口 | [G1 卡](#g1-gi-lab-全测与修复) | 旧基线已记录，V3 待验 | — |
| **A 可信对照** | 证据完整性、生产信号、参考校准和成本归属 | [A 卡](#a-可信对照) | 可开工，待实施和实机验证 | — |
| **P1 Cycles 观感对标** | 导出器 v2 + `lighting-parity` 示例 + A/B 对比与现象打分卡，产出光照组合层 / GI / SSSR 重构的差距清单 | [P1 卡](#p1-cycles-观感对标) | [基线报告](../reports/2026-12-10-cycles-parity-baseline/README.md) | — |

## 模块卡

### A 可信对照

- **要决定的事**：哪些信号能支持 M4、M3b 及后续 V2 的取舍。完整范围见[执行顺序、专题映射与退出条件](../design/eengine-endgame-refactoring-plan-v2.md)。[诊断专题](../research/2026-12-12-diagnostics-truth-and-roofline.md)保留当时的推导和备选值，施工按当前源码重新验证。
- **第一步**：记录 HEAD、工作树、构建和用例身份。先读 `tools/diagnostics/compare-metrics.py`、`parity.mjs`、`gate.mjs`、`source-map.json` 与 `tools/tests/diagnostics-gate.test.mjs`。用两个预期位姿的完整合格夹具，分别让其中一个位姿失败、将一个打分卡置空，验证两种负例都能独立阻止通过。先让这两种负例可判，再接实机通道。
- **迭代成本**：按[执行计划 §2.4](../design/eengine-endgame-refactoring-plan-v2.md#24-小改动怎样快速得出可信结论)先复现选例过宽和漏选。每次变更列质量与成本影响，L0 能判错就结束该实验。L1 只跑单变量、单机位或单事件，含准备和清理 ≤120 秒。超时或分辨不出差异时保留未决。退出时交付真实快检与集中验收同域对照、限时负例和复用失效证据。
- **改动边界**：以 `tools/diagnostics/`、`tools/tests/`、现有 proving-ground 用例、显式 Capture 和必要的生产者读出为范围。图内读出、采样身份和计时点要覆盖实际消费者并验证关闭态。生产光照算法、采样预算、默认画质与门槛调整归后续相应卡。M4 与 A 共用的文件先逐项核对现有差异。
- **前置与资源**：L0 可从纯 CPU 固定输入开始。真实捕获需要新鲜构建、生产宿主和独占 GPU，T1 需要 Blender、场景导出与标定，显示指标需要匹配的 Python 运行环境。缺一项时继续独立工作，保留受阻的信号和证据项。测试选择、预计耗时、写入量、超时和串行约束见[验证入口](../VALIDATION.md)。
- **整卡输出**：按同一身份交付预期与实到集合、对照和负例结果、实际生产捕获与 T1/T2/T3 校准、计时/内存覆盖、失败归属与复现入口。以 `pg-lighting-parity` 和 `pg-seed-gi-lab` 的代表性输入跑通实机判定，覆盖一条短动态逐帧 Cycles 对照。A 的退出与 J 的跨场景资格分开记账。缺必要证据时只记录已校准子集，保留未闭合项。
- **交接**：工具正确检出画质失败时，保留失败及原始身份交给对应生产模块。禁止把发现的差距通过放宽阈值、删除机位或更改参考消掉。内部步骤连续推进，执行边界与停问沿用[根规则](../../AGENTS.md)。

### G1 gi-lab 全测与修复

- **循环**：
  1. **基线**：从日志中的历史对照恢复，列出光照预设、质量档、动态开关、T1 导出及 S2 的 `blockiness`、闪烁与切镜收敛缺口。只在用户明确下令全量时执行全位姿复测。
  2. **用户确认**：用户对台账做一次集中目视确认（S2–S5 与新报缺陷），并决定阈值口径（软 / 硬阴影真值、像素归一化）。
  3. **逐条修复**：按 L3 阴影 → L4 AO → L5 GI → L6 反射 → L7 时域的顺序；模块内只跑该 owner 的快检与相关位姿，模块闭合时跑一次 `diag:smoke`（测试分层见[架构评审](../design/eengine-lighting-shading-architecture-2026-12.md) §8.1），确认目标缺陷消失、其他缺陷不变差、耗时不回退。反事实（关 GI / SSR / AO / VSM）只对报出缺陷的位姿做。
  4. **全量收尾**：台账清零或只剩用户认可的残差；阈值经用户确认冻结；性能同账无未解释回退；用户目视确认。
- **时间预算**（1080p；2026-12-09 实测普通静态位姿约 24 s / 个，720p 时约 10 s；T1 缓存按相机与分辨率寻址，1080p 首次需全部重渲）：首次全量约 45–60 min，之后约 25–35 min，单条修复验证 2–5 min。全量超过 60 min 才做提效（GPU 侧统计归约、自适应收敛）；提效不得降低诊断分辨率。
- **分辨率（2026-12-09 用户决定，强约束）**：诊断一律 **1920×1080**（用户屏幕分辨率），运行器默认值与全部用例 `viewport` 均为 1920×1080，不得改回 720p 或用低分辨率替代。白炉 `pg-t3-white-furnace` 是解析球体能量测试，与分辨率无关，保持 960×600。像素类阈值（`*Px`）原在 720p 下标定，在 1080p 下需随阈值冻结一起重新确认；S1–S5 表中的数字来自 720p，以 1080p 基线为准。
- **性能同账**：每个位姿记录完整 GPU Scope、活跃工作、缺测及未建模范围。Top 5 仅用于定位，按[统一账本](../performance/README.md)核对所有实际工作和长尾。
- **用户机位**：2026-12-09 截图对应内置 `specular` 视角（红墙体内，T1 往返判 INVALID），用于 T0 / 时域 / 反事实；T1 用墙外等价机位 `t1-specular` / `t1-specular-floor`。
- **范围**：诊断侧可改 `tools/diagnostics/**`、`tools/tests/**`、`validation/labs/proving-ground/**`、`examples/modules/gi-lab/**`、`engine/src/devtools/**`；修复阶段按台账 owner 改对应生产代码，范围外核心系统或外部 ABI 按根 AGENTS.md 停问。
- **提交**：基线台账（工具与用例改动）一个提交；修复按 owner 成组提交；收尾一个提交。
- **停问**：遵守根 AGENTS.md；冻结阈值、修改外部 ABI、以画质换性能时停下来问。

### P1 Cycles 观感对标

- **目标**：同场景、同相机、同显示变换下，以 LDR FLIP、ColorVideoVDP JOD、现象卡与用户 A/B 目视判静态观感。线性 HDR 物理分项与连续视频按 V2 单独验收。
- **导出器 v2（`tools/diagnostics/oracles/t1-cycles/`）**：从引擎刚渲染的帧导出，不重新建模。协议升级为 `eengine-t1-scene-v2`，旧缓存自动失效。

| 类别 | 引擎来源 | Cycles 映射 | 不可对齐 / 处理 |
| --- | --- | --- | --- |
| 几何 | 世界空间三角形 + 法线 + `uv0` + 切线（`w` 为手性） | 网格 + UV 层 + 自定义法线 | — |
| 基础色 | `diffuse_color` × `texture_albedo`（sRGB），KHR 变换（offset / scale / rotation） | Image Texture（sRGB）× 因子，Mapping 节点同序变换 | 引擎各向异性与 mip 滤波 vs Cycles 超采样：容差内 |
| 法线贴图 | `texture_normal`，`normal_scale`，切线空间 Y+ | Normal Map 节点（Tangent，UV 层），Strength = scale | — |
| ORM | `texture_orm`：R 遮蔽、G 粗糙度、B 金属度（glTF） | Separate Color → 乘因子 → Roughness / Metallic | 遮蔽通道：引擎只作用于间接光，Cycles 无对应输入，**示例不用遮蔽贴图** |
| 自发光 | `emissive_factor` × `texture_emissive` | Emission Color，Strength 1 | — |
| 高光 | `specular_factor`、`specular_color_factor` | Specular IOR Level / Tint | — |
| 清漆 | `clearcoat_factor` / `_roughness_factor` / 贴图 / 法线 | Coat Weight / Roughness / Normal，Coat IOR 1.5 | 引擎 Filament 清漆层 vs Principled 能量守恒层：记为已知差异 |
| 透明 | `diffuse_color.a` < 1（Separate Translucency / OIT，alpha 混合） | Mix(Transparent, Principled, alpha)，与引擎语义一致 | **引擎不支持物理折射**（`transmission_factor > 0` 抛错）；另渲一张 Cycles 物理玻璃作差距证据 |
| 点光 | 位置、颜色、`intensity`（W/sr）、`radius` | POINT，energy = I·4π，soft size = radius | 引擎 `distance` 窗口衰减 Cycles 无：示例取足够大的距离，导出器计算场景内最小衰减并报警 |
| 聚光 | `forward`、`angle`、`penumbra` | SPOT，size = 2·angle，blend = (cos(angle·(1−p)) − cos angle)/(1 − cos angle)（与引擎 smoothstep 精确对应） | 同上 |
| 面光 | +Z 法线、+X 宽、`width` / `height`、`twoSided`、L = Φ/(π·sides·A) | AREA RECTANGLE；能量单位由标定渲染确定（不猜） | `twoSided` 用背靠背两盏 |
| 太阳 | 方向、辐照度（已含大气透过率）、0.53° | SUN，同现有 | — |
| 天空 | 物理天空：Capture-only ECP 动作用引擎同一份大气 WGSL 求等距柱状 HDR（不含太阳盘） | World 用 Environment Texture | 只取静态时刻；雾、体积云不导出 |

- **单位标定**：Blender 无头渲染面光、点光、聚光标定场景，与引擎公式比对，写入 `.local/diagnostics/t1-calibration.json`。现行预检检查标定比例偏差 ≤ 1%。A 卡另核对光种齐全和量纲，预检精度无法单独证明 0.1% 物理闭合。
- **示例 `examples/modules/lighting-parity/`**（全部程序化，含纹理）：
  - 主厅：高窗斜射阳光（窗格光斑、远近半影）、红 / 绿 / 白墙（色溢）、程序化砖墙法线贴图与木地板纹理（ORM）；
  - 抛光石材地面 + 金属到磨砂粗糙度渐变带 + 清漆车漆球与金属 / 非金属球；
  - 深走廊：无直射光，只靠多次弹射；两盏彩色点光、一盏聚光（硬边光斑与柔边各一）、一块面光灯箱、一块自发光灯牌；
  - 天井：物理天空天光，看窗口向室内的衰减；
  - 透明：一块 alpha 玻璃隔断（引擎语义）；细腿桌椅、贴地箱体（接触阴影、细物体阴影）。
  - 页面 automation hook 与 gi-lab 相同（`window.parityLab`），带命名机位。
- **对比流程（`tools/diagnostics/compare-renderers.mjs` 扩展）**：
  1. 引擎最高画质档静止收敛后抓线性 HDR 与显示画面；
  2. 导出场景 + 天空 HDR → Cycles `--reference`（主样本上限 1024、太阳 64、不降噪、关焦散，总反弹默认 8，diffuse / glossy 分别至多 6）；EEVEE 作参照线。按 A 卡核实参考噪声、实际反弹深度和天空独立性；
  3. **显示变换统一**：`compare-renderers.mjs` 用引擎画布截图作 `engine.png`，用 `engine-display.mjs` 按捕获的固定显示状态处理 Cycles / EEVEE。另用引擎 HDR 经同一变换与截图做显示自检，单列独立透明等未覆盖域；
  4. 产出 A/B 页（切换 / 并排 / 差异热力图 / 局部放大）、感知总分与现象打分卡。
- **范围**：可改 `tools/diagnostics/**`、`engine/src/devtools/**`（只新增 Capture-only 动作）、`examples/modules/lighting-parity/**`、`examples/index.html`（入口卡）、`validation/labs/proving-ground/**`。生产渲染路径只读。
- **门槛（2026-12-10 用户批准，只许提高）**：每个机位 JOD ≥ 9.5、FLIP 均值 ≤ 0.05、FLIP < 0.1 像素 ≥ 90%、现象打分卡 14 项全部「到位」、显示变换自检通过、用户目视确认。写在 `pg-lighting-parity/thresholds.json` 的 `parity` 段，`node tools/diagnostics/parity.mjs` 判定。基线（2026-12-10）6 个机位全部未通过（JOD 7.6–8.3）。
- **操作指南**：[tools/diagnostics/README.md](../../tools/diagnostics/README.md)（一条命令、新电脑环境、接入新场景、导出器支持范围、参考图误差检查、已知坑）。
- **集中验收**：标定全部通过；每个机位三方对比出图并且往返一致（几何 ≥ 0.97）；用户看过 A/B 与打分卡。
- **停问**：需要改生产 ABI 或生产渲染路径时停下来问。

## 待验证问题

- **T0 点太阳 vs 引擎 PCF 半影**：细遮挡物阴影尖端在 PCF 下被抹掉会记为偏移和锯齿；冻结前决定改用带太阳角半径的软阴影真值，还是保留为缺陷。
- **像素口径**：远处掠射地面 10 px 偏移约对应 5 cm 世界误差（VSM 远级 texel 量级）；冻结时决定是否按像素足迹或 texel 归一化。
- **`vsm/filter` 反事实**：gi-lab 上一致率 0.63（合成场景 0.96）；修 VSM 滤波前先比对探针 y 分量与真实 point 渲染的逐像素差。
- **运动中精细页跟不上的根因**：demand 摊销（VSM 2×2 轮转）、`dirtyPageBudget` 还是光栅预算，待旋钮扫描或 F1 确认。
- **T1 太阳一致率**：8 个 T1 位姿已全部 VALID（`minSunAgreement` 0.97）；远处庭院墙与天窗内侧的 4.5% 不一致待复核。
