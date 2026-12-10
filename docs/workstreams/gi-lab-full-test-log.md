---
id: workstreams/gi-lab-full-test-log
state: current
verifies:
  files:
    - docs/workstreams/gi-lab-full-test.md
---

# gi-lab 全量测试与修复日志

[工作线](gi-lab-full-test.md)

## 2026-12-09 · 工作线立项与文档重构

- 起因：用户截图显示 gi-lab specular 区地面反射成块马赛克、金属球斑驳噪点，与旧验收总账「零马赛克」矛盾；用户判断问题不止 SSSR。
- 用户决定：
  - 不建单独效果靶场（靶场库设计与工作线未提交，直接删除）；
  - 把 gi-lab 一个示例测透，其他示例以后复用同一用例模板；
  - 「极致性能（逼近硬件极限）+ AAA 顶级画质」写入 `AGENTS.md` 作为全局强约束，`PRODUCT.md` 同步。
- 文档重构：
  - 归档到 `docs/history/`（`state: history`）：V2 极致性能、渲染架构大重构、局部光 VSM 与后处理、植被、动态天空天气、森林密集场景重构、View Geometry 容量、PSO 冷编译、GI、渲染诊断 v3 的工作线与日志；对应的 6 份设计；`docs/audits/` 两份总账。
  - 结论提炼：V2 终版实测与否决方案写入 `performance/main-chain.md`；各已结项工作线的结论与遗留项写入 `architecture/history-summary.md`。
  - 保留现役：GI 表面缓存、诊断 v3、SSSR v4、XeGTAO v3 等设计；`geometry-streaming-convergence`、`geometry-lod-coverage` 两条未闭合工作线。
- 诊断 v3 设计中的 L0–L7 专用靶场矩阵与 `tools/audit/` 退役规划撤销，工具本身继续使用。
- 否决：继续建分层效果靶场。理由：用户判断逐个靶场建设效率太低；gi-lab 已覆盖五个验证区与 S1–S5，缺陷互相耦合的问题改用逐模块 Capture-only 反事实拆分。
- 已跑：`node tools/check-docs.mjs`。未跑：GPU 与任何测试（本次只改文档和源码注释中的文档路径）。

## 2026-12-09 · 诊断分辨率改为 1920×1080

- 起因：用户指出诊断视口 1280×720 与其屏幕 1920×1080 不一致。无头 Chrome 不读桌面分辨率，720p 来自用例与运行器默认值（诊断 v3 为回读与 T1 速度所选）。
- 决定（用户）：停掉进行中的 720p 全量（完成 18 个静态位姿，`shutter-near` FAIL，结果作废），改 1080p 重跑。
- 改动：`pg-seed-gi-lab`、`pg-l0-runtime`、`pg-l3-sun-shadow-edge` 视口与 `session.mjs` 默认值改为 1920×1080；白炉保持 960×600（解析球体，与分辨率无关）。T1 缓存键含分辨率，自动重渲，不会混用 720p 真值。
- 影响：此前全部诊断结论（S1–S5 数字、阈值标定）来自 720p，只作参考；像素类阈值需在 1080p 重新确认；smoke 预算 120 s 需在 1080p 下重测（改预算需用户确认）。
- 否决：日常 720p、验收 1080p 的双档方案（用户选择统一 1080p）。

## 2026-12-10 · P1 Cycles 观感对标：导出器 v2、天空烘焙与 lighting-parity 首图

- 导出器 v2（`tools/diagnostics/oracles/t1-cycles/`，协议 `eengine-t1-scene-v2`，旧缓存自动失效）：几何带 `uv0`；材质导出全部 StandardMaterial 因子与 10 个贴图槽（KHR 变换）；点光 / 聚光 / 面光 / 平行光；纹理按原始纹素写盘（sRGB 在导出端解码为线性）。`render.py` 重写：Principled 节点图（ORM、法线、清漆、高光、自发光、alpha 混合 / 测试、可选物理玻璃）、天空贴图世界、焦散默认关闭、`--no-denoise` 参考档。
- 光源单位标定 `calibrate.py`（2048 spp 白色 Lambert 平面）：点光 / 聚光 / 面光相对引擎公式偏差 0.06% / 0.06% / 0.07%；聚光 smoothstep 半影剖面逐点一致。标定 > 1% 时导出器拒绝渲染。
- 物理天空：Capture-only ECP 动作 `visual.bake_sky_equirect`（`engine/src/devtools/SkyEquirectBake.ts`）用引擎同一份 Hillaire LUT 求等距柱状 HDR；同时返回地面太阳辐照度（快照里的太阳是大气层顶值，引擎直接光与 GI 用 `physicalGroundSunIrradiance` 换算后的地面值，导出时必须替换，否则 Cycles 太阳偏亮）。自检：相机可见天空像素引擎 / Cycles 中位比 0.996。
- 新示例 `examples/modules/lighting-parity/`（全程序化纹理：砖墙、木地板、大理石、自发光灯牌、棋盘球）与用例 `pg-lighting-parity`。`Renderer.prepare` 会把运行时纹理重编码为 cooked `ImageTextureSource`（引擎实际采样的是压缩后的纹素），导出器改为从页面登记的 `__EENGINE_T1_TEXTURE_SOURCES__` 按 label 取原始纹素。
- hall 机位首图（128 spp + 降噪，`.local/diagnostics/compare-20261209-173230/hall/`）：引擎 / Cycles 平均亮度 0.744，EEVEE 0.795。目视差距：① 墙面与天花板缺少阳光经木地板的暖色多次弹射（GI 能量与色溢不足）；② 铬球、清漆车漆球反射呈马赛克 / 斑块噪声（同 S2）；③ **alpha 玻璃隔断在引擎中不可见**，门洞上沿出现撕裂状伪影；④ 金属粗糙度阶梯的绿墙反射偏强；⑤ 金球缺少红墙反射。
- 未做：引擎自身 tonemap 统一显示变换（目前三张图共用诊断工具的 x/(1+x)）、A/B 对比页、感知总分与现象打分卡、1024 spp 参考档。

## 2026-12-10 · P1 统一显示变换与 6 机位对比

- 内存：1080p 引擎页面与 1080p Cycles 同时驻留时 Blender calloc 失败（约 1.17 GB 处）。`compare-renderers.mjs` 改为两阶段：先在浏览器内抓完全部机位（线性 HDR、场景、天空、显示状态），关浏览器后再逐个渲 Cycles / EEVEE；单机位失败不中断其余机位。透射 pass 只在物理玻璃渲染时开启。
- 显示变换统一：`tools/diagnostics/lib/engine-display.mjs` 在 CPU 上复现 `SurfacePresentPass`（曝光 → Rec.2020 → RCAS → LogC → 32³ 显示 LUT），LUT 与调色直接调用编译后的引擎 `DisplayColorGrading`（`engine/.test-dist`），不另写公式。引擎 / EEVEE / Cycles 三张图都走这条链。
- 自检：CPU 引擎显示变换 vs 引擎真实屏幕像素，6 个机位平均差 0.37–0.57 / 255，P99 ≤ 4 / 255，通过。
- 显示后平均亮度 引擎 / Cycles：hall 0.71、floor 0.84、shafts 0.91、corridor 0.96、atrium 0.87、glass 0.86（产物 `.local/diagnostics/compare-20261209-181157/`）。
- 目视差距（统一显示后确认）：① 主厅间接光与暖色色溢不足，阳光照木地板后的暖反弹缺失（走廊只靠局部光时接近）；② 铬球 / 车漆 / 大理石反射马赛克与噪点（S2 复现于新场景）；③ 金球缺少环境反射，地面缺少球体倒影（屏幕外 / 粗糙镜面回退能量不足）；④ alpha 玻璃隔断在引擎中不可见（新缺陷）；⑤ 主厅东墙门洞上沿与砖墙交界处锯齿撕裂（新缺陷，仅引擎）；⑥ 走廊墙面偏青（青色点光占比偏高，待分量核对）。
- 新增 `tools/diagnostics/compare-metrics.py`（LDR-FLIP、ColorVideoVDP JOD、FLIP 热图、A/B 页 `ab.html` 与现象打分卡）；首跑因 OpenCV 不能读非 ASCII 路径失败，已改为 `imdecode` / `imencode`，待重跑。

## 2026-12-10 · P1 基线报告

- FLIP / JOD 首次成功（`compare-metrics.py` 改用 `imdecode` / `imencode` 读写非 ASCII 路径）。6 机位引擎 JOD 7.65 / 7.73 / 8.28 / 7.82 / 7.92 / 8.01，EEVEE 7.14 / 7.21 / 7.24 / 8.55 / 7.62 / 7.81；引擎 FLIP 均值 0.17–0.29。
- 报告与入库证据：[docs/reports/2026-12-10-cycles-parity-baseline/](../reports/2026-12-10-cycles-parity-baseline/README.md)（含 A/B 页、metrics.json、助手初判打分卡；约 8 MB 图片）。docs 规则新增 `reports/` 一行（用户要求单独文件夹留存）。
- 未做：1024 spp 参考档；「95% 观感」门槛需用户确认（报告中给出草案 JOD ≥ 9.0、FLIP ≤ 0.08、FLIP<0.1 像素 ≥ 80%）。

## 2026-12-10 · P1 门槛与操作指南

- 门槛（用户批准，否决了 JOD ≥ 9.0 / FLIP ≤ 0.08 / ≥ 80% 的草案：「标准还要提高」）：JOD ≥ 9.5、FLIP 均值 ≤ 0.05、FLIP<0.1 像素 ≥ 90%、打分卡 14 项全「到位」。写入 `pg-lighting-parity/thresholds.json` 的 `parity` 段，只许提高。
- 新增 `tools/diagnostics/parity.mjs`：环境自检（manifest、Blender、Python 指标包与 CUDA、Chrome、node_modules、`engine/.test-dist`、光源标定，后两项缺失自动补）→ 对比 → 打分 → 门禁，写 `gate.json`；`--check` / `--metrics-only` / `--reference` / `--scorecard`。用基线目录试跑门禁：6 个机位全部 FAIL（符合预期）。
- 新增操作指南 `tools/diagnostics/README.md` 与 `toolchain-manifest.example.json`；`docs/VALIDATION.md` 加入口行。
- 参考图误差：用户判断降噪档肉眼无噪点；按指南的方法（降噪档 vs 1024 spp 参考档两张 Cycles 互比，JOD ≥ 9.8 则降噪档可继续当真值）尚未执行。

## 2026-12-10 · P1-4 玻璃不可见、P1-5 门洞撕裂

- P1-4 定位：`examples/modules/lighting-parity` 加二分开关 `?gi=0&vsm=0&ao=0&ssr=0&sky=0`，用画布截图（unlit 红色玻璃）逐项关闭：只有 `?vsm=0` 时玻璃出现，GI / AO / SSR 无关。根因：`VsmReceiverDemandPass` 的透明接收者需求先调用透明 `ViewGeometryExecution.selectBatches(fuseRoute = false)`，单批次缓存记下本帧已选择；随后 Separate Translucency 的 `encodePackets` 以 `fuseRoute = true` 再调用时命中缓存直接返回，route + bin 从未编码，前向 drawIndirect 计数恒为 0。修复：缓存记录是否已路由（`#selectedRouted`），命中但未路由时只补编码一次 route（不重做遍历）。
- 回归：新增 GPU oracle `separate-translucency-vsm`（开 VSM 的 authored 太阳 + unlit 玻璃）。旧代码 FAIL（玻璃处 = 背景 149,129,104），修复后 PASS（120,177,189）；原有 `separate-translucency` 仍 PASS。lighting-parity 画布截图：修复后开 / 关 VSM 的玻璃一致。
- 顺带发现诊断缺口：ECP `linear_hdr` 是 TAA 输出，早于 Post-TSR Separate Translucency，所以基于它的引擎图天然不含透明层（即使引擎正确）。`compare-renderers.mjs` 的引擎面板改用画布截图，`linear_hdr` 的 CPU 显示只用于自检并排除 alpha 网格像素；`run.mjs` 的缺陷诊断同样不含透明层，gi-lab 无透明物体，暂不受影响。
- P1-5：示例场景缺陷。走廊北墙 / 南墙 / 天花板从 x = 6.0 开始，与主厅东墙 x = 6.0 的墙面共面 z-fighting；改为从 x = 6.15（埋入墙体）开始，脚本检查全场景已无室内可见共面面片。
- 已跑：engine typecheck、lighting-parity tsc、`gpu-oracle separate-translucency(-vsm)`。未跑：全库测试（AGENTS.md 规则 6）。
- 修复后 6 机位重跑（`.local/diagnostics/compare-20261209-192413/`，Cycles 全部重渲）：JOD hall 7.65 / floor 7.71 / shafts 8.27 / corridor 7.84 / atrium 8.03 / glass 8.11（基线 7.65/7.73/8.28/7.82/7.92/8.01）；显示自检 6/6 通过（排除透明像素 0–25.5%）。门槛仍全部未过，属预期：这两个缺陷只影响局部。目视：玻璃可见、门洞上沿不再撕裂。
- **新观察 P1-4b**：引擎玻璃明显偏亮偏蓝（像一块半不透明的蓝板），Cycles 中几乎透明。初判：Separate Translucency 前向着色没有 GI / 反射输入，间接光只有 `separate_translucency_ambient_fill`（均匀天空环境光，无室内遮蔽），室内玻璃被室外天空照亮；从代码看物理太阳项用了 VSM 可见度（未实测）。待定位。

## 2026-12-10 · P1-4b 玻璃偏亮偏蓝

- 定位：lighting-parity glass 机位，按 `PhysicalLightingDiagnostic` 分量截图，玻璃用 alpha = 0 / 0.22 切换（`Mesh` 没有 `visible` 属性，赋值无效，之前的探针对照因此不成立）。玻璃多出的亮度几乎全部在 diffuse-only 分量；直接光约 0（玻璃在阴影里），镜面很小。根因：`nativeTransparencyDescriptor` 的前向着色配置 `finalPixel = false`，`native_environment` 不编译 GI 分支，间接漫反射 = 无遮挡天空辐照度 × 反照率，镜面 = 无遮挡天空反射。最初怀疑的 ambient fill 只是折叠的大面积矩形光，与此无关。
- 修复：`NativeSurfaceShaderProfile.forwardGi`（仅 Separate Translucency 打开）。`native_environment` 走与不透明相同的 GI 分支（漫反射 GI + `native_gi_specular` 天空可见度遮蔽），探针来自新的前向采样器 `NATIVE_GI_FORWARD_WGSL`：绑定 40/41/42 读本帧屏幕 GI 探针，接受「不在片元前方」的有效探针（不做法线测试，探针属于玻璃背后的表面），2×2 双线性 + 4×4 外圈低权重。探针 ABI、SH-L1 重建、GI 镜面遮蔽直接切自 `nativeGiDiffuseWgsl`，不透明路径生成的着色器不变。GI 关闭时绑定 1×1 中性探针，全部无效，结果等于旧行为（天空 IBL）。
- 结果（glass 机位，玻璃中央墙面 ROI，显示值）：修复前玻璃处 (33.6, 52.8, 63.1)，修复后 (12.1, 21.6, 13.7)，背景 (5.9, 19.6, 6.0)；蓝色薄板消失，玻璃只留一层与反照率一致的淡灰白薄纱，与 Cycles 观感一致。整体仍比 Cycles 暗，是 P1-1 间接能量不足，不是透明层问题。`?gi=0` 兜底正常。
- 已知局限：探针在背景深度处求值，悬在房间中央、离背景很远的透明物体会拿到背景处的光照；彻底解决需要透明光照体积（类似 Lumen Translucency Volume），属于新设计，未做。OIT 着色（`transparency_order = "oit"`）仍用天空 IBL。
- 已跑：engine typecheck、`gpu-oracle separate-translucency(-vsm)`（均为 unlit 玻璃，只证明无回归与 WGSL 可编译）。lit 玻璃的验证靠 lighting-parity 截图与 6 机位对比。
- 6 机位重跑（`.local/diagnostics/compare-20261210-001512/`，Cycles 命中缓存）：JOD hall 7.70 / floor 7.69 / shafts 8.26 / corridor 7.84 / atrium 8.07 / glass 8.36（上一版 7.65/7.71/8.27/7.84/8.03/8.11）；显示自检 6/6 通过。门槛仍未过。

## 2026-12-10 · 分量对账工具与诊断模式可信度

- 新工具：`tools/diagnostics/component-ledger.mjs` + `component-ledger.py`，Cycles 局部光直接光阶段 `oracles/t1-cycles/render_components.py`（复用 render.py 的场景构建，写入 T1 缓存目录的 `components/`，不改 render.py，主渲染缓存保持有效；每机位约 21 s）。五项：太阳直接光、局部光直接光、间接漫反射、间接镜面、自发光。引擎侧用 `PhysicalLightingDiagnostic` 模式 + 开 / 关太阳；Cycles 侧用 main / sun / local 三阶段 pass 组合；按 CPU 光栅化的导出网格做逐物体拆分；报告 `report.html`。
- **诊断模式反馈污染（已修）**：GI 屏幕命中与 SSSR 读的「上一帧光照」就是当前输出，诊断模式下变成只含一项的诊断图。实测 hall SSSR 在 specular-only 下 0.0170 → 0.0099（−42%）。修复：诊断模式期间 `GI/capture previous lit color` 保持上一帧全光照（`FrameProgramLowering.ts`）。复测 SSSR 在各模式下 0.0170–0.0171，不再变化。
- **GI 收敛极慢（新缺陷，待查）**：corridor 停 480 帧后 GI 辐照度 0.580，再 2000 帧涨到 0.651（+12%），画面「全光照」+5%。对比 / 对账在 160–480 帧取图会系统性低估间接光；P1-1「间接能量不足」的一部分可能是没收敛，而不是能量真的不够。对账改为每机位收敛 2400 帧。
- 诊断模式切换后的瞬态：corridor 从 all 切到 direct-only 后 48 帧仍有约 9% 残留（0.291 → 0.266），曾被误读为「无太阳机位的太阳项」。对账每个模式改为停 200 帧。
- `ambient_fill.ts` 的折叠矩形光在 direct-only 与 diffuse-only / specular-only 两组模式里都被计入，分量相加会重复一份（lighting-parity 唯一的矩形光是 `areaRole = "direct"`，不受影响）。未改，归入组合层重构。
- ECP 同帧分量读回（`indirect_diffuse` / `local_direct` / `indirect_specular` / `emissive`）是诊断工具自己重建的另一套合成公式，相加 ≠ 画面（corridor 0.60 vs 0.52），不能当分量基准。
- 诊断模式切换后残留不随停帧衰减，原因是 GI 收敛慢（不是 TAA）：corridor 停 480 帧时 GI 辐照度 0.580，2000 帧后 0.651；「全光照」先抓、各分量后抓，于是闭合 1.06–1.08、无太阳机位出现 4–6% 假太阳项。每机位收敛 2400 帧后：闭合 0.994–1.014，假太阳项 ≤ 0.7%，结果可信（`.local/diagnostics/ledger-20261210-022920/`）。
- 对账结论与表格见[光照与着色架构梳理](../design/eengine-lighting-shading-architecture-2026-12.md) 附录 A：直接光基本对；主厅四机位间接漫反射 0.66–0.80（太阳照亮表面的多次反弹不足），间接镜面 0.49–0.73；新缺陷 P1-8 局部光穿墙（Hall north wall low 7–9×）、P1-9 GI 收敛慢。
- 设计草案已写（后并入架构梳理文档）。

## 2026-12-10 · 光照 / 着色架构梳理（用户要求先梳理再动手）

- 文档：[eengine-lighting-shading-architecture-2026-12](../design/eengine-lighting-shading-architecture-2026-12.md)（现状 → 问题分级 → 重构范围 → 选型 → 路线 → 待决），组合层草案并入为 §5，对账表为附录 A；原 `eengine-lighting-composition-2026-12.md` 删除。
- 新证据：lighting-parity 逐 pass 计时（`.local/probe/timing.json`，1080p，GI quality，P50）：整帧 26.4–28.8 ms；`Opaque deferred/ReSTIR DI spatial & shade` 8.6–10.9 ms（场景只有 4 盏局部光），局部光直接光合计 12.4–13.9 ms；GI 4.4–5.4 ms；SSSR 1.2–2.9 ms。局部光成本是当前最大的性能问题，未归因。
- 表面缓存参数：稳态 `U_CELLS_STEADY = 2048` / 帧、`N_MAX = 32`、每次更新 1 条反弹射线；作为 GI 收敛慢与多次反弹不足的首要怀疑点，未验证（需读活跃 cell 数与样本分布）。
- ECP `perf capture` 必须在页面内边步进边等（`knobs/sweep.mjs::measureGpu` 写法），直接调用会报 `Capture byte ceiling cannot hold its negotiated frame/sample limits`。

## 2026-12-10 · 光照体系源码逐层评审（写入架构梳理文档 §3）

- 结论：GI 是 AMD GI-1.0 结构（屏幕探针 + 世界哈希表面缓存）+ Lumen 软件追踪链（屏幕 HiZ → World SDF），不是 Lumen 原版；反射已是 Lumen 式统一反射（屏外 `r < 0.30` 走共用 `gi_world_trace` + 表面缓存，`r ≥ 0.30` 读 GI 八面体探针，GI 下 `> 0.35` 全交 GI），不只是屏幕空间；AO 已是短程 AO 思路（GI 下 XeGTAO 1.2 m / 权重 0.75）。骨架合理；结构性弱点是表面缓存更新模型（稳态 2048 cell / 帧、每次 1 条反弹射线）与合成层（4 份实现、魔法常数）。
- 文档 / 注释漂移（未改，列为 Q11）：`domains/shading.md` 仍写 GI 未上屏并列出已不存在的 `OpaqueDirectionalLightPass`；`GiRenderer` 类注释停在 G1；`gi_surface_cache.ts` 头注释 `s0 = 0.25 / L_life = 120` 与代码 `0.125 / 2400` 不符；`SssrRuntime` 注释 SDF 回退阈值 0.15 与代码 0.30 不符；`GlobalIlluminationSettings` 注释短程 AO 0.35 m / 远距 26–31 m 与代码 1.2 m / 34–40 m 不符。

## 2026-12-10 · R0 归因（用户批准：保留 GI 骨架，只重构表面缓存更新与合成层）

- 局部光：直接路径阈值 `RESTIR_DI_DIRECT_MAX_LIGHTS = 2`。hall 0 / 1 / 2 / 3 / 4 盏光整帧 14.8 / 16.0 / 16.8 / 23.5 / 27.8 ms；第 3 盏起 ReSTIR 7.7–12.2 ms。`castShadow = false` 不影响局部阴影开关。
- 表面缓存：hall 稳态 15.0 万 cell 未诞生（静止时约每 32 帧诞生 1 个），就绪 2.4 万；反事实 `gi.surface-cache-birth` 不限速：就绪 12.2 万、void 12.6 万，GI 辐照度 +19%，画面 +6%，1200 帧内收敛，静止稳态不增耗时（27.8 → 27.0 ms）。运动成本未测。
- Q11 文档 / 注释漂移已修（只改注释与 `domains/shading.md`，typecheck 通过）。
- 详细表格见[架构评审](../design/eengine-lighting-shading-architecture-2026-12.md) §10。

## 2026-12-10 · gi-lab 1080p 全量基线（R2a / R4a 改动前对照）

- 条件：`aafec654`，工作区干净，1920×1080，`pg-seed-gi-lab` 37 个位姿定义 → 62 次抓取（运动位姿含 settled），wall 57 min（静态约 16–20 s / 个；8 个 T1 Cycles 全部重渲，cached 0）。目录 `.local/diagnostics/pg-seed-gi-lab-20261210-050554/`（`ledger.json`、`report.html`）。
- 有效性：控制台 / GPU 错误 0；重组门 62 / 62；T1 往返一致性 ≥ 0.9996、太阳一致 1.00；时域零误报基线 16 / 17 干净。
- 种子缺陷全部检出（阈值仍为 draft）：

| 编号 | 检出 | 量级 | 主 owner |
| --- | --- | --- | --- |
| S4 暗部发死 | 5 / 8 T1 位姿 | 暗洞连通块最大 400,572 px（t1-specular） | `gi/diffuse` 2.34M px，`reflections/specular` 0.39M px |
| S3 漏光亮斑 | 6 / 8 T1 位姿 | t1-thinwall 550,074 px，其余 254–14,139 px | `gi/diffuse` 1.07M px |
| S5 运动拖影 | 15 / 15 运动位姿（settled 全 PASS） | s-hall-to-gallery@f60 误差面积 31.3% | `gi/diffuse-lag` 511k，`reflections/specular-lag` 447k，`direct-lag` 126k，TAA 历史 261 px |
| S1 阴影 | 跨区扫掠、转身、切镜 | 偏移 P99 最大 11.2 px，锯齿 4.7 px | `vsm/coarse-fallback`；静止细物体 `vsm/depth-content` |
| S2 马赛克 | t1-specular、t1-specular-floor | blockTiles 7 / 12 | `reflections/specular` |

- 其他：cornell 静止闪烁 8.1% 像素（720p 时 6%）；切镜 48 帧内不收敛，期间 80% 阴影边缘落在粗糙回退页；shutter-near 静止阴影边缘丢失 9.8%（`vsm/depth-content`）。t1-alcove、t1-pillars-root 全 PASS。
- 反事实一致率：settle 0.89、filter-point 0.72、bias-zero 0.26（静止细物体锯齿另有原因）。
- 缺口：本台账无逐 pass GPU 耗时；R2a 耗时用 `.local/probe` 计时探针单独测。

## 2026-12-10 · R2a 局部光直接路径阈值 2 → 8

- 改动：`RESTIR_DI_DIRECT_MAX_LIGHTS = 8`；`RendererCore` 预热分桶改用同一常数。typecheck 通过。
- 耗时（lighting-parity 1080p）：4 盏光 hall 27.6 → 18.7 ms、corridor 26.2 → 18.1 ms；3–8 盏省 5.5–10.0 ms；0–2 盏不变。
- 画质：局部直接光 / Cycles hall 0.89 → 0.92、corridor 0.90 → 0.94。
- smoke 门禁 FAIL 项与改前相同、与局部光无关；耗时 250 s > 120 s 预算。
- 详见[架构评审](../design/eengine-lighting-shading-architecture-2026-12.md) §10.4。

## 2026-12-10 · smoke 预算 300 s；R4a 运动成本与容量测量

- 用户批准 smoke 门禁预算 120 s → 300 s（1080p）：`run.mjs` `SMOKE_BUDGET_MS`、`source-map.json`、VALIDATION、本工作线同步。
- R4a 测量（未改引擎）：诞生不限速在运动中不增耗时（整帧 mean 每段低 0.3–0.8 ms，甩镜 p95 26.9 → 24.0 ms）；但缓存占用 99.9%，51% 为 void。下一步先查 void 成因。详见[架构评审](../design/eengine-lighting-shading-architecture-2026-12.md) §10.5。
- void 成因（只读探针）：CPU 复算诞生射线，void 99.7% 确实打不到几何，ready 100% 打得到；void 都在离表面 0.12–1.2 m 处。来源是 GI 屏幕探针 / 表面缓存反弹 / SSSR 三处 SDF 命中后的 `−0.06 n`、`−0.20 n`（SSSR `±0.06 n`）重试，每次都 `lookup_or_create`，一次命中最多建 3 个 cell。void 被查询时续命、不回收。详见 §10.6。

## 2026-12-10 · R4a 表面缓存：只在表面建 cell、宽诞生、寿命、放开诞生

- 剩余 void 的主要来源是粗层 SDF 命中（0.5 m 体素在 0.2–0.3 m 薄板上偏 0.3–0.5 m）；一律只读会丢 24% GI 能量，所以精细窗口外改为宽诞生（≥ LOD 2 建键、±0.55 m 正面诞生、受限挪动）。
- 运动占用 88% → 51%，静止 void ≈ 1–3 千；整帧不回退（甩镜 p95 26.9 → 22.8 ms）。
- 对账间接漫反射 hall 0.80 → 0.87、floor 0.67 → 0.81、shafts 0.69 → 0.85，atrium 不变（0.66）。跑间波动约 ±0.08，待量化。
- smoke 失败项不变；gi-lab 全量待跑。详见[架构评审](../design/eengine-lighting-shading-architecture-2026-12.md) §10.7。

## 2026-12-10 · 路线改为模块制、测试分层（用户要求）

- 起因：用户指出每改一点就跑全套测试，效率太低；原文档的 R2 / R4 被拆成 R2a / R4a 小步，每步各跑对账与 smoke。
- 实测时间账（产物时间戳）：6 机位对账 15–18 min / 次（R4a 一步 7 次，共 41 min），gi-lab 全量 57 min，smoke 4–5 min，探针 1–3 min；当天约 2.5 h 在等大规模测试，落地引擎改动 2 处。按原小步路线走完剩余各步，等测试约 10 h；模块路线约 4 h。
- 改写：架构评审 §8 改为 M0（测试提速：C0 分项输出、单帧对账、每机位重置 GI 缓存、快检集固化到 `tools/diagnostics/quick/`、Capture-only 开关约定）→ M1 GI 表面缓存 → M2 合成层 C1 + C3 → M4 反射 + C2，M3 直接光缺陷穿插 → V3 一次大考 → M5 / M6；测试分层 V0 静态 / V1 快检 / V2 模块闭合 / V3 大考，模块内不跑 V3 与 6 机位对账。§9 待决项同步改写。
- 已跑：`node tools/check-docs.mjs`。未跑：GPU 与任何测试（只改文档）。

## 2026-12-10 · M0 测试提速（用户批准模块路线与 §9 第 2–5 项建议）

- 分项输出：DeferredResolve 的 Capture-only 变体（`LightingTermsCapture`，ECP `visual.set_lighting_terms`）用合成画面的同一批语句写出逐像素 `emit / sun / local / diffInd / specInd / total`，读回通道 `term_*`。生产着色器 576 种组合哈希与改动前一致。
- 对账：每机位冷启动、一帧全光照读分项，不切诊断模式、不关太阳。6 机位闭合 1.0000–1.0002；耗时约 14 min（每机位约 113 s，95 s 是 2400 帧收敛）。新口径：间接漫反射 hall 0.86 / floor 0.73 / shafts 0.74 / atrium 0.69 / corridor 1.05 / glass 1.06；旧口径（同页连跑、TAA 后）的 floor / shafts 偏高约 0.1。
- 可重复性：hall / floor 冷启动连跑两次，sun / local / emit 完全相同、diffInd 差 ≤ 0.007，specInd 差 0.020–0.022（未达 ≤ 0.01；逐帧噪声 ≤ 0.3%，差异来自冷启动后的反射 / GI 状态），待用户定。
- 快检集 `tools/diagnostics/quick/run.mjs`：terms / converge / noise / cells / timing / motion，均试跑通过；motion 与 R4a 记录一致（占用 51%、void 1.8 千）。
- 新发现：Q12 合成后到屏幕整体暗 3.4–4.4%（关大气透视不变，待归因）；Q13 ECP `pre_taa_hdr` 读到被复用的临时纹理；Q14 lighting-parity `?sky=0` 启动报 GPUValidationError；atrium 间接漫反射 240 帧即到终值 97%（缺的是能量），floor 才是收敛慢。
- 详见[架构评审](../design/eengine-lighting-shading-architecture-2026-12.md) §10.8。已跑：engine typecheck、`ecp-preset-and-bridge.test.mjs`（5 / 5）、WGSL 哈希对照、对账 1 次 + 复跑 1 次、6 个快检。未跑：`diag:smoke`、gi-lab 全量（生产路径未变，留给 V3 大考）。

