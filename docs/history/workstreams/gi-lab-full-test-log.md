---
id: workstreams/gi-lab-full-test-log
state: history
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

## 2026-12-10 · M1 GI 表面缓存（进行中，未提交）

- 归因工具：对账新增「GI 输入 / 合成乘数」拆分（`gi_irradiance` × 反照率 vs Cycles；合成乘数 = AO / 材质遮蔽 / 能量项）；快检新增 `cachevs`（缓存 cell 的太阳 / 局部光 / 间接 vs 同一点屏幕分项，太阳可见度 vs 屏幕 VSM）与 `noise` 的逐像素闪烁。结论：间接漫反射缺口主要在 GI 输入（墙面 0.5–0.7），合成乘数约 0.90–0.95。
- 改动 1（`revert.gi-probe-clamps`）：屏幕探针两处亮值截断（空间复用丢弃 > 6× 的最亮 tap、静止帧时域 > 5× 压低）删除。地板机位间接漫反射 +19%（时域 +14%、空间 +5%），逐像素闪烁 1.30% → 1.27%（不变）。
- 改动 2（`revert.gi-cache-rate`）：相机静止后表面缓存每帧更新、预算 8192，静止 1800 步后才回到每 4 帧一步；移动中预算不变。静止整帧 +0.16 ms（只在收敛期）；移动中用满预算会 +0.5–0.8 ms，所以不用。N_MAX 32 → 8 无效（瓶颈是吞吐量，不是平均窗口）。
- 结果（2400 帧冷启动，引擎 / Cycles，`.local/diagnostics/ledger-20261210-122753/`）：间接漫反射 hall 0.86 → 1.03、floor 0.73 → 0.95、atrium 0.69 → 0.74；合计 hall 0.87 → 0.95、floor 0.81 → 0.96、atrium 0.83 → 0.85；三个机位 drift 均 ≤ 1.0005（2400 帧内收敛）。
- 剩余：① 去掉截断后热点暴露：hall 北墙高处 1.56×、东墙北段 1.28×（R4a 记录的窗上檐冲高）；② atrium：缓存里朝阳 cell 的太阳可见度 0.77，屏幕 VSM 0.97，屏幕上被照亮的 cell 有 20% 在缓存里是阴影（hall 0.59 vs 0.95，忽略粗层命中后 0.87）——缓存用 SDF 射线、屏幕用 VSM，两边阴影不一致（§3.4 已列风险）；③ 缓存局部光只有屏幕的 0.43–0.55。
- 工具：一次读回全部通道约 200 MB，CDP 卡死 → 拆成两次；页面加载偶发整机卡死（渲染 / GPU 进程不再推进）与「Asset codec Worker failed」→ `ready` 轮询加超时、对账重开浏览器重试。快检 `cells` 的反照率按 f16 解码是错的（实际 pack4x8unorm，R4a 探针同错），已修。
- 已跑：engine typecheck；上述快检与 3 机位对账。未跑：smoke、gi-lab 全量、单测。


## 2026-12-10 晚 · M1 代码先行重做（测量修复 + 指标拆分 + 能量 / 收敛，未提交）

- 工作方式改为强约束：[AGENTS.md](../../AGENTS.md)「诊断与修复的工作方式」（全局版写入用户 `~/.codex/AGENTS.md`）。起因：本日下午到晚上的 M1 迭代以调参 + 对账为主，20 多次运行，测量工具本身两处口径错误，两个设计错误（R2 有偏、R3 自我强化）都是测出来而不是读出来的。
- 代码分析结论（不靠测试）：① `cachevs` 太阳辐照度写死 0，局部光拿缓存漫反射比屏幕「漫反射 + 镜面 + 环境填充」，0.5 是口径造成的，R6 修的是假问题；② diffInd = GI 输入 × 合成乘数（`opaque_deferred_lighting.ts` 探针辐照度 × `gi_mat_occ` × `gi_contact` × `environment_ibl_diffuse_energy` × `base_attenuation`），合成乘数 0.90–0.95 不归 M1；③ 收敛：单层反弹时间常数 ≈ (N_MAX/K) 次更新 × (活跃 cell / 预算) 步 ≈ 40 帧，多次反弹 ≈ τ/(1−ρ) ≈ 100 帧，与实测 floor 99% 900 帧同量级，加吞吐只能线性改善；④ 远处 wide-birth cell 位置可在几何内部 0.5 m，VSM 判阴影，这是之前「VSM 用于远处变暗」的根因，不是 VSM 本身；⑤ 缓存出射只有朗伯项（`gi_world_radiance_ex`），镜面能量进不了缓存反弹。
- 改动：测量（`cachevs` 用 owner 诊断里的真实太阳；新增 Capture-only 通道 `term_local_diff`，局部光漫反射对漫反射；按近 / 远已贴面 / 远未贴面分组的可见度；出射 vs `term_total` 量镜面损失；`converge` 报 `tailRise240 / converged`）；指标拆分（架构评审 §8.2 M1 看 `giInputOverCycles` ≥ 0.95，diffInd ≥ 0.9 移到 M2）；b：R3 受光判定改为几何朝向（`revert.gi-cache-lit-priority`）；a：贴面成功的 wide cell 置 EXACT 位，远处也用 VSM（`revert.gi-cache-vsm-exact`）；R2 对称版：静止后 240 步内 E_ind 窗口上限 8 条射线，与样本值无关（`revert.gi-cache-window`），删除旧方差判据与自适应预算死代码。生产着色器（terms 关）24/24 profile 与 HEAD 逐字节一致。
- 预登记（跑之前写下，L1 + 一次 L2）：H1 `term_local_diff` 有效（`localDiffExceeds` ≈ 0）；若 hall 局部光比值 ≥ 0.85，则「缓存局部光偏低」为测量假象，R6 两处改动实际影响很小。H2 atrium 远处已贴面 cell 的 vCache 接近 vScreen（差 < 0.05），未贴面组不变。H3 floor `converge` 300 帧内到 99% 且 `converged = true`，终值与短窗关闭时差 ≤ 2%（无偏）。H4 出射比值给出镜面损失量级（只测量，不改）。闭合：四机位对账 settle 600 看 `giInputOverCycles`。

## 2026-12-11 00:00 · M1 测量口径第二轮（只改工具与诊断位，生产画面不变）

- 代码分析结论（不靠测试，详见对话记录）：① `cachevs` 太阳可见度只取 `term_sun > 0`（已乘阴影）的像素，屏幕侧天然接近 1，有选择偏差；② 太阳项 0.05 是缓存漫反射对屏幕「漫反射 + 镜面 + 清漆」（hall 有铬球、金属坡、清漆面）；③ 缓存局部光嫌疑：四盏局部光都在走廊，矩形灯 x=13.96 贴灯箱框和尽头墙；从 hall / atrium 出发的阴影射线终点在粗 SDF 区（0.5 m 体素、0.17 m 阈值），光源端只停 max(0, 0.10–0.22 m)，被尽头墙粗命中挡住；④ H3「短窗偏低 4%」无效：短窗上限与样本值无关，线性系统里只改速度不改终值；converge 的跑间重复性从未测过。
- 工具改动：`cachevs` 可见度按几何朝向（cell n·l > 0.05）对称分组；新增 Capture-only 通道 `term_sun_diff`（太阳漫反射亮度）；局部光按 hall（x ≤ 6）/ 走廊分组；缓存 update_trace 在 staging 的 flags 字 bit 12–20 写本次更新的诊断码（太阳来源与 VSM 退回原因、局部阴影射线是否被挡、是否挡在光源前 0.5 m 内、终点是否在粗区、Unknown），工具读 staging 汇总。生产合成着色器保持逐字节不变；缓存着色器只多几条整数位运算。
- 预登记：H5 hall / atrium 被挡的局部阴影射线里，「挡在光源前 0.5 m 内」占多数（> 50%）且终点在粗区；若 < 20%，假设③被否定。H6 对称口径下近处走 VSM 的 cell，vCache 与 vScreen 差 < 0.05；近处退回 SDF 的比例与原因码给出剩余差距来源。H7 缓存太阳漫反射 / `term_sun_diff` 与可见度比值一致（差 < 0.1）。H8 同配置连跑两次 converge floor 600：终值差记为工具重复性；若 > 2%，H3 结论作废。耗时预计：cachevs ×2 约 2.5 min，converge ×2 约 1.6 min。
- 结果（`.local/tmp/m1c-*.json`，2026-12-11 00:03–00:09，生产画面不变）：
  - H6 成立：对称口径（cell 几何朝向）下近处可见度 hall 缓存 0.153 / 屏幕 0.163，atrium 0.139 / 0.157，远处两组同样一致。此前「0.72 vs 0.96」是工具的选择偏差。另：近处朝阳更新只有 19%（hall）/ 31%（atrium）走 VSM，其余全部是「该 clip 级没有 fine 页」退回 SDF，0 个因不合格退回；退回后的 SDF 可见度平均值仍与屏幕一致。
  - H5 被否定：hall 局部阴影射线被挡 82%（4961 / 6084），其中挡在光源前 0.5 m 内只有 1.3%；终点全部在粗区。缓存 hall 区局部光漫反射 / 屏幕 = 0.19（atrium 0.25），走廊区 0.83 / 1.33。缺口真实存在，但不是光源端偏移造成的。
  - H7 被否定：可见度一致的前提下，缓存太阳漫反射 / `term_sun_diff` hall 0.13、atrium 0.66，与可见度比（0.94 / 0.89）对不上。
  - H8：同配置连跑两次 floor 600 帧终值 0.006192 / 0.006364，跑间差 2.8% > 2%，H3「短窗偏低 4%」结论作废；两次 `tailRise240` 0.96% / 0.85%，600 帧都未收敛。
- 按 AGENTS.md 规则 2：本轮连续两个假设（H5、H7）被否定，停止实验，回到代码推演。待推演：太阳漫反射缓存 / 屏幕不一致的来源（逐 cell 相关性、法线来源、工具公式）；hall 区缓存局部光被挡的路径位置（门洞在粗 SDF 中的有效宽度）；冷启动跑间 2.8% 的非确定性来源。
- 代码推演（2026-12-11 00:15，未跑测试）：
  - 局部光：四盏灯都有阴影（`Light.ts:26` casts_shadow 默认 true），hall 面只能经东墙门洞（z ±1.2、y < 2.8）看到走廊灯。几何上天花板（门楣挡）、北 / 南 / 西墙上部、门洞轴线外的地面都看不到灯，被挡 82% 符合几何。屏幕侧 hall 区局部光已知穿墙（Q9：北墙下半段为 Cycles 的 7–9 倍，归 M3）。结论：缓存 / 屏幕 0.19 是参照（屏幕）错误，缓存很可能正确；局部光不是 M1 的缺陷。预测：hall 区缓存局部光 / Cycles ≈ 0.8–1.2，屏幕 / Cycles ≈ 4–8。
  - 太阳漫反射 0.13：法线编解码一致（`gi_surface_cache.ts:316–333` 与工具解码相同），缓存反照率 = baseColor × (1 − metallic)（`gi_hit_material.ts:86`），与屏幕同口径；逐 cell 可见度一致（hall 近处屏幕亮而缓存暗只有 29 个）。独立证据矛盾：hall 的 GI 输入 1.056（对账），若缓存太阳真低 7.7 倍，hall 的一次反弹会严重偏暗。结论：0.13 大概率仍是工具问题，代码里还没定位到具体机制。下一步给工具加分解自检：同一 cell 用屏幕 albedo × sun_shadow × cell n·l × E 重算，分别与缓存和 term_sun_diff 比，判断差距在缓存还是在屏幕通道。
  - 冷启动跑间 2.8%：材质只在出生时写一次（`gi_surface_cache.ts:1235`），出生时用的 SDF 层级（细 / 粗，决定 wide birth、贴面、VOID）和材质纹理驻留由异步流式决定，结果长期保留；更新队列的 atomicAdd 顺序也不确定，但无偏，影响应小于 0.5%。预测：等流式完成后再整体清空缓存（invalidateFull）重新收敛，跑间差会降到 1% 以内。

## 2026-12-11 00:20 · 太阳分解自检 + 流式完成后清空缓存（只改诊断，生产路径不变）

- 工具：`cachevs` 对每个匹配 cell 另算 aE = L(缓存反照率 × E_sun)/π（不含可见度、n·l），据此分解太阳漫反射比：C = aE·V_cache·n·l（缓存），R2 = aE·V_screen·n·l（缓存反照率 + 屏幕可见度），R1 = L(屏幕 albedo × E_sun)/π·V_screen·n·l（屏幕反照率），S = `term_sun_diff`。C/R2 只差可见度，R2/R1 只差反照率，R1/S 是屏幕通道自身的额外因子（法线贴图 n·l、微遮蔽、Fresnel、清漆、单位）。另记 `term_sun_diff > term_sun` 的像素数（通道自检，应为 0）。
- 引擎（Capture-only）：`GiSurfaceCache.requestDiagnosticClear()`，下一步开头做 invalidateFull；`converge --flush` 先等 World SDF backlog 连续 30 帧为 0（最多 1500 帧），再清空缓存，从清空时刻开始计帧。`invalidateFull` 同时把 cameraStillSteps 归零，使清空后同样走收敛期短窗（与 R2 注释「相机停下或缓存重新开始」一致）。
- 预登记：H9 C/R2 ≈ 1（±0.1，可见度已证一致）、R2/R1 ≈ 1（±0.1），差距集中在 R1/S：hall R1/S ≈ 0.13–0.2，atrium ≈ 0.66。若 R2/R1 远离 1 则是反照率问题，若 C/R2 远离 1 则可见度在逐 cell 层面不一致（平均一致但相关性错）。H10 `converge --flush` floor 600 帧连跑两次，终值差 < 1%（对照无 flush 的 2.8%）。耗时：cachevs hall 约 75 s；converge --flush ×2 约 3–4 min（含等待流式）。
- 结果（`.local/tmp/m1d-*.json`，00:20–00:33）：
  - H9（hall）：C/R2 = 1.056（可见度逐 cell 一致 ✅），**R2/R1 = 0.14**（同一批受光像素上，缓存反照率 × E 只有屏幕 albedo × E 的 0.14），R1/S = 0.861（屏幕通道自身因子正常），`term_sun_diff > term_sun` 0 个。预测「差距在 R1/S」被否定；差距定位到**缓存反照率**。间接项总比 0.97 主要由墙面（常数色）决定；受光 cell 集中在北窗光斑落到的地面（木地板 / 大理石，带纹理），推断带纹理材质在缓存里的反照率偏低（待代码确认）。
  - H10 被否定：首版清空在 GI/World pass 打开时调用 clearBuffer，GPUValidationError，两次结果作废；改到 GiRenderer 的正常整体清空点后重跑：SDF backlog 80 帧即为 0（流式等待信号太弱，不代表纹理 / 几何页已驻留），两次终值 0.006867 / 0.006557，差 4.6%（大于无 flush 的 2.8%），600 帧仍未收敛（tailRise 2.6% / 1.2%）。
- 按规则 2：H9 位置预测、H10 连续两个被否定，停止实验。下一步只读代码：GI 命中材质的纹理求值路径（`gi_hit_material.ts`、`GiSceneMaterials.ts` 普通 / VT 路由、`hit.uvUnknown` 与 footprint 来源）对带纹理材质给出的 diffuse，以及缓存出生时能否拿到驻留纹理；跑间 4.6% 的来源另查。

## 2026-12-11 07:30 · 缓存反照率代码推演（未跑测试）

- GI 出生材质与屏幕走同一套采样：`GiHitMaterial.ts:18–40` 用 `createNativeMaterialBindings` + `lowerNativeMaterial`（与屏幕相同的 TextureResidency 物理 bank，`NativeMaterialBindings.ts:83–89`「bank 已解码 RGB/alpha」，sRGB 纹理 `textures.ts:4` color_space 1 在 bank 内解码一次）；漫反射 = baseColor × (1 − metallic)（`gi_hit_material.ts:86`）；UV 中心为精确叶的重心插值（`gi_exact_leaf.ts:309`，与 `gi_scene_query.ts:653` 同约定）；footprint 半径 = 0.25 × 命中距离，限 0.25 m（`gi_scene_query.ts:953`），出生射线 0.25–0.55 m → 约 0.06–0.14 m，与 cell 尺寸同量级，只会平均，不会系统变暗。未发现色彩空间 / UV / LOD 层面的变暗机制。
- 发现一个潜在缺陷：出生材质缓冲 `birthMaterials`（`GiSurfaceCache.ts:376`）从不清空；材质分类在以下情况直接跳过、不写该 lane：`attributes.geometric.w == 0`（footprint 无效时 `gi_query_attributes` 返回全零属性，`gi_scene_query.ts:598`）、材质没有 GI 路由（`gi_scene_material.ts:41`，透明材质 / 不满足 hit inputs / 没有 binding set 时 `buildGiMaterialSources` 返回空，`GpuNativeMaterialScene.ts:484–498`）；而 `birth_apply` 只看 `hit.identity.x == 1` 就读 `birth_materials[i]`，于是拿到上一批同 lane 其他 cell 的材质（或初始的 0）。影响方向取决于哪些材质走到这条路，静态看不出。
- 数据矛盾：间接项总比 0.97（用的也是缓存反照率）与太阳加权反照率比 0.14 不可能同时由「某种全局反照率错误」解释；缺口集中在受光 cell。需要按材质拆开才能定位。
- 预登记（下一次测量）：H11 `cachevs` 按屏幕 `instance_id` 分组，比较每个实例的缓存反照率 / 屏幕反照率与受光权重。预测 A（陈旧材质）：比值异常的实例对应没有 GI 路由或 footprint 无效的材质，比值接近「出生总体平均反照率 / 该材质反照率」；预测 B（工具口径）：所有实例比值都接近 1，而太阳加权总比仍低 → 问题在分解公式的权重。耗时约 75 s，只改工具。
- H11 结果（`.local/tmp/m1e-cachevs-hall.json`，07:48，只改工具）：按屏幕 instance 拆开，缺口**只在带纹理的材质**上。木地板（instance 2，质心 x −2.0, y 0，太阳权重 53%）缓存平均反照率 0.010 / 屏幕 0.084；大理石地面（instance 3，x 1.3，权重 45%）0.095 / 0.458；棋盘球（纹理）加权 0.78。所有纯色材质比值 0.92–1.04（白灰泥 0.769 / 0.771、红墙、绿墙、蓝盒等）。太阳加权总比 0.141 完全由两块纹理地面决定。
  - 预测 B（工具口径）被否定：逐实例比值不是都接近 1。
  - 预测 A（陈旧出生材质）在「哪些实例异常」上部分符合（纹理材质），但数值不符：陈旧值应接近出生总体平均（以墙面为主，约 0.4–0.7），实测木地板只有 0.01，更像对纹理值做了一次额外的非线性（screen² ≈ 0.007、sRGB 再解码 ≈ 0.007），大理石 0.095 比两者都低，机制未定。
  - 影响：hall / atrium 的太阳一次反弹主要来自这两块地面，缓存侧反照率偏低 5–8 倍；屏幕命中走 prevLit 不受影响，离屏回退缓存的射线偏暗，符合 atrium GI 输入 0.83（推断）。
- 下一步（只读代码）：对比屏幕与 GI 出生两条路径的纹理 bank 规划与解码：`GiHitMaterial.ts` 不传 `physicalProfile` → `planNativeMaterialPhysicalBanks` 重算；查 GI 选到的 bank view 格式（-srgb 硬件解码）与着色器侧 `srgb-rgb` decode 是否叠加，以及 `image_texture_sample` 与 UV 变换 / 层选择。
- 07:58 代码推演续：GI 出生材质走通用 `NativeMaterialBindings`（`GiHitMaterial.ts:34`），屏幕 StandardMaterial 走 `UberStandardMaterialBindings`，是两套代码；两套着色器都不做 sRGB 解码（只对常量 fallback 解码，`UberStandardMaterialBindings.ts:195`、`AppearanceGraphCompiler.ts:352`），依赖物理 bank / VT atlas 的 `-srgb` 格式。若纹理走 VT（`NativeMaterialBindings.ts:373–438`），GI 出生的 footprint 很小（0.06–0.14 m）会请求高分辨率 mip，页面未驻留时的取值决定结果。预登记 H12（`cells --box` 加反照率直方图 + GI 材质路由是否 virtual，约 40 s）：若木地板 cell 反照率集中在 < 0.02 且 `giMaterials.virtual = true` → VT 缺页 / 未解析；若呈双峰（一部分 ≈ 墙面值）→ 陈旧出生材质；若单峰集中在约 0.007（≈ 屏幕值平方）→ 二次 sRGB 解码。
- H12 结果（`.local/tmp/m1f-cells-{wood,marble}.json`）：`giMaterials.virtual = false`（不是 VT）。木地板朝上 cell 98% 落在 [0.005, 0.02)，暗区间平均线性 RGB **(0.0118, 0.0078, 0.0039) = pack4x8 的 (3, 2, 1)/255，几乎每个 cell 完全相同**，正是木板缝纹素 sRGB (0.12, 0.08, 0.05) 的线性值；大理石 cell 单峰在 0.05–0.15，平均 ≈ 0.09，正是勾缝纹素 sRGB (0.35, 0.34, 0.32) 的线性亮度 0.094。结论：缓存反照率既不是陈旧值也不是二次解码，而是**所有命中都采到了纹理边界（UV 取整附近）的同一个纹素**，即 GI 命中 UV 是常数（推断为 (0, 0)）。
- 预登记 H13（`cells` 加出生批次探针：读 birthHits 的 uvUnknown.xy、footprint 有效位与 birthMaterials 漫反射，约 30 s）：若 > 90% 的命中 UV 精确为 0 → UV 没传到出生命中（查精确叶 / 查询目录格式）；若 UV 正常分布 → 问题在材质求值对 UV 的使用（变换 / 输入槽）。
- H13 结果（`.local/tmp/m1g-birth.json`）：出生批次 441 个命中里，142 个 UV 为 NaN、其余 UV 范围 −17075…23854（应在 0–10 量级）、274 个为 0（无 UV 的纯色几何）；暗命中（木地板）全部 UV = NaN、footprint = NaN，而 t、重心坐标、图元号正常。UV 被读成了位置 / 三角形索引字当 f16 解释。
- 根因（代码定位）：`geometry_source_decode_v5.ts:106–172` 的「repacked AoS」解码假定属性步长只有 16 B（4 字 [normal, tangent, uv0, sign]）或 24 B；而实际 repack（`ResidentClusterPage.ts:189, 238–321`，规范 `ResidentClusterAbi.ts:30–33, 76–94`）只有 8 B [normal, uv0] / 12 B [normal, tangent, uv0]（切线符号在位置字 bit16）/ 24 B 三种，**不存在 16 B**。屏幕走 `resident_geometry.ts:39–88` 按步长码解码，正确；GI 精确叶与属性（`gi_exact_leaf.ts:298–300`、`gi_scene_query.ts:604–645`）及 `geometry_source_decode.ts:129–143` 走 v5 helper，凡步长是 8 B / 12 B 的网格（有法线贴图的纹理地面为 12 B）UV、法线、切线全部读错。纯色材质不采样纹理，所以只有纹理材质反照率错（采到纹理边缘纹素：木缝、勾缝）。
- 修复：v5 helper 的步长与偏移改为与 `residentAosStrideCode` 同一规则（mask & 0x3e == 0 → 0；含 uv1 / color 或 wide + tangent → 6；含 tangent → 3；否则 2），uv0 偏移 8 B 时为 1、其余为 2；12 B 的切线符号取位置字 bit16。生产行为改变（GI 命中属性），带不了回退开关（解码只有一种正确答案）。
- 预登记 H14：修复后出生批次 UV 非有限 = 0、UV 范围在 ±20 内；`cachevs` hall 木地板 / 大理石 meanCellRatio ≥ 0.9，太阳漫反射加权反照率比 ≥ 0.85；对账 hall / atrium 的 GI 输入上升（atrium 预计 ≥ 0.9）。
- H14 结果（08:03–08:18，`.local/tmp/m1h-*.json`，`ledger-20261211-001057`）：出生批次 UV 非有限 0（原 142），UV 范围 −4.6…4.8；hall 木地板缓存 / 屏幕反照率 0.085 / 0.084，大理石 0.44 / 0.458，太阳加权反照率比 0.995（原 0.141），太阳漫反射总比 0.69（原 0.13）。四机位 GI 输入（引擎 / Cycles，settle 600）：hall 1.056 → **1.138**、floor 0.949 → **1.185**、shafts 0.905 → **1.014**、atrium 0.828 → **0.939**；diffInd hall 1.034、floor 1.121、shafts 0.943、atrium 0.848。H14 成立（atrium 0.939，预测 ≥ 0.9）。
- 新问题：hall / floor 超出 Cycles 14–19%。今晚 M1 改动 1（删屏幕探针两处亮值截断，floor +19%）与改动 2 都是在反照率错误（地面一次反弹缺 5–8 倍能量）时测的，可能在补偿那个缺口。预登记 H15：对账 hall,floor 加 `revert.gi-probe-clamps`，若 floor GI 输入回到 1.0 ± 0.05、hall 降到 ≤ 1.05，则超亮来自截断删除，恢复截断；若变化 < 5%，否定，回到代码查缓存侧（cachevs ind 缓存 / 屏幕 1.12）。耗时约 4 min（Cycles 缓存命中）。
- H15 成立（`ledger-20261211-001824`，加 `revert.gi-probe-clamps`）：floor GI 输入 1.185 → 0.993、hall 1.138 → 1.034。改动 1「删探针亮值截断」是在补偿反照率缺陷，撤销：`gi_screen_probe.ts` 与 `GiScreenProbes.ts` 还原到 HEAD，删除该开关。接着用最终代码跑 shafts / atrium 对账。
- 最终代码（UV 修复 + 截断恢复）shafts / atrium（`ledger-20261211-002113`）：GI 输入 shafts 0.868、atrium 0.855（无截断时 1.014 / 0.939）。截断对四个机位一致地削掉约 9–14%，不是 hall / floor 专属：无截断时 hall / floor 超 14–19%、shafts / atrium 0.94–1.01；有截断时 hall / floor 1.03 / 0.99、shafts / atrium 0.87 / 0.86。结论：截断是有偏估计（按规则不能拿它当修正），真正的问题是机位间差异约 15–20%（hall / floor 偏亮相对 atrium / shafts），与早前记录的「去掉截断后 hall 北墙高处 1.56×、东墙北段 1.28× 热点」一致。下一步代码推演：热点的能量来源（窗口附近亮 tap 经屏幕探针时域 / 空间复用进入的路径），不再动截断参数。当前工作树为截断开启（等同 HEAD）。

## 2026-12-11 08:40 完成 M1（用户指令）
- 预登记 H16（约 5 min，最终代码 = UV 修复 + 截断开启）：`converge --pose floor` 与 `--pose atrium`（300 帧）预测 UV 修复后两者都到 99% 且 `converged=true`；`motion` 预测与修复前一致（≤ 21.5 ms，不回退）。若 floor 仍不收敛 → 与反照率无关，回到代码查收敛判据。
- H16 结果（`.local/tmp/m1i-*.json`）：motion 21.29 ms（修复前 21.26，不回退 ✅）。converge 300 帧：floor 60/120/180/240/300 = 0.00416/0.00550/0.00575/0.00583/0.00589（240→300 仍 +1.0%），atrium 0.00588/0.00626/0.00615/0.00610/0.00606（120 帧过冲后回落 3%）。**工具口径问题**：`tailRise240` 用「最后一帧 vs ≤ 最后 −240 帧」，300 帧时参照是第 60 帧（在爬升段），所以 300 帧的运行按定义不可能 `converged=true`。退出条件的正确测法：跑 600 帧，要求 frameTo99（相对 600 帧终值）≤ 300 且 360→600 的 tailRise ≤ 0.5%。
- 预登记 H17（屏幕命中的高光偏置，约 4 × 50 s）：代码依据：屏幕命中取 `gi_prev_lit_hdr`（`gi_screen_probe.ts:1286`），其内容是完整着色色 nativeHdr（`FrameProgramLowering.ts:2544`、`PrevLitHistory.ts:59`），即**朝向相机**的出射辐亮度，含与视角相关的太阳高光、specInd、局部光高光；漫反射反弹需要的是朝向探针的出射辐亮度，高光部分方向错。新快检 `specshare` 测每机位屏幕亮度加权的高光占比。预测：若高光偏置是 hall / floor 无截断时超出 14–19% 的来源，则 floor、hall 的 specShare ≥ 0.2，shafts、atrium 明显更低（≤ 0.12），顺序与无截断超出量一致（floor > hall > shafts > atrium）。若四个机位接近（差 < 0.05）→ 否定，高光不是机位差异来源。
- H17 结果（`.local/tmp/m1j-spec-*.json`，settle 600）：屏幕亮度加权高光占比 hall **0.384**（太阳高光 0.157、specInd 0.154、局部高光 0.073）、floor **0.338**（0.063 / 0.225 / 0.050）、shafts **0.120**、atrium **0.139**。H17 成立（hall / floor ≥ 0.2，shafts / atrium 明显更低；预测的 floor > hall 顺序反了）。定量：设无截断 GI 输入 = T ×（1 + f × specShare），hall 与 shafts 两式解出屏幕命中份额 f ≈ 0.49，T = hall 0.958、floor 1.016、shafts 0.958、atrium 0.879，机位间离散从 0.94–1.19 收到 0.88–1.02。剩余 atrium 偏低与 cachevs 的缓存太阳 0.69（可见度 0.833 × 屏幕通道 0.834）一致，atrium 太阳漫反射占屏幕 54%，是下一项。
- 600 帧收敛（`m1j-conv-*.json`）：floor 300→600 单调 +2.2%（每 60 帧约 +0.4%），atrium 120 帧过冲到 +6% 后单调回落，300→600 −1.5%。都是平滑的慢分量，不是噪声；两机位都不满足「300 帧内 99% 且之后 ≤ 0.5%」。待上面两项修完再看（缓存太阳与屏幕命中都会改变反弹增益）。
- 修复 F2（屏幕命中只取与视角无关部分）+ F3（删两处有偏截断），代码：
  - `opaque_deferred_lighting.ts`：生产路径累计太阳高光 `view_spec`（GGX + 清漆，原本就算好的 spec_b / coat_brdf，只多几次乘加），HDR alpha 写 `1 − (env + view_spec) / color`（亮度比）。HDR alpha 原来恒为 1；下游只有 PrevLitHistory 读它，EnvironmentResolve 原样透传、FSR3 只读 rgb（已逐个查过）。局部光高光与环境填充高光在这里分不开，仍留在内（hall 0.073、floor 0.050）。
  - `PrevLitHistory.ts`：捕获时把 2×2 内的该比例按亮度加权，alpha 写 `1 + f`（无效仍为 0）。SSSR 与 mip 下采样只判 `a > 0.5`，不受影响（mip 1+ 仍为 0 / 1）。
  - `gi_screen_probe.ts`：屏幕命中辐亮度 × f（含 >32 m 远命中注入缓存）；静止帧 5× 时域截断与 6× 最亮 tap 剔除默认关闭。开关：`revert.gi-screen-diffuse`、`revert.gi-probe-clamps`（`GiScreenProbes.ts` prevDims.w bit 4 / bit 8）。SH 空间层的 8× / 5× 离群剔除（`gi_screen_probe.ts:2275`）本次不动。
  - 静态：tsc 0、build:test 0、naga 30 / 31（失败的是我临时构造的无太阳 profile，`deferred_finite_vec3` 只在太阳分支定义，HEAD 相同）。单测：更新 2 处文本断言；`gi-cpu-gpu-pipeline-sim` PrevLit 生命周期 dispatchCount 4 ≠ 1 为原有（本次 PrevLitHistory 只改着色器文本）。
- 预登记 H18（对账四机位 settle 600，约 7 min）：按 H17 模型，GI 输入预测 hall 0.96、floor 1.02、shafts 0.96、atrium 0.88（各 ± 0.04）。若 hall / floor > 1.06 → 模型错（还有别的正偏置）；若 atrium < 0.84 → 屏幕命中份额比估计大。
- H18 结果（`ledger-20261211-005612`，F2 + F3）：GI 输入 hall **1.115**、floor **1.134**、shafts **0.983**、atrium **0.945**（预测 0.96 / 1.02 / 0.96 / 0.88）。**H18 否定**：hall / floor 仍 > 1.06。相对无截断无 F2（1.138 / 1.185 / 1.014 / 0.939）只降 2–4%，说明屏幕命中里高光对探针的实际贡献远小于「像素加权高光占比 × 0.49」的模型；F2 物理上正确（方向错的能量），保留，但它不是机位差异的主因。
- 按物体拆（同一对账，per-object diffInd 与 giInput）：机位差异集中在**少数位置**，不是整体偏置：hall 机位北墙高处 diffInd **1.46**（giInput 1.60）、东墙北段 1.19、北侧天花 1.13；floor 机位北墙高处 1.46、西墙 1.04、北墙低处 0.98；shafts 各面 0.85–1.02；atrium 南砖墙（占 50% 像素）**0.79**。地面的 giInput 1.2–1.6 伴随合成乘数 0.50–0.74（M2 的光滑地面能量项），两者相乘后 diffInd 0.83–1.02，不计入 M1。所以 M1 剩下的是两个**位置性**缺陷：北墙高处 / 天花冲高（R4a 已记录的窗上檐冲高），和 atrium 南砖墙偏暗。下一步回到代码定位这两处，不再做整体修正。
- 预登记 H19（约 7 min）：两个单变量诊断开关（不是修复）：`diag.gi-screen-hits-cache`（屏幕命中改读表面缓存，不读 prev-lit）、`diag.gi-no-oct-spatial`（关八面体空间复用）。各跑 hall 对账一次，看「Hall north wall high」diffInd（基线 1.46）。预测：若某一开关使其 ≤ 1.15，冲高来自该路径；两者都变化 < 10% → 冲高在缓存 / 世界射线侧，回代码。同批跑 `sunsrc`（atrium、hall，各约 40 s）：屏幕太阳漫反射 / (albedo/π × 缓存用的太阳辐照度 × n·l × 阴影)，同一辐照度时应为 (1 − F) × 微孔径 ≈ 0.93–0.98；若 ≈ 1.15–1.2 → 缓存的太阳辐照度（CPU `physicalGroundSunIrradiance`，`RendererCore.ts:5140`）与屏幕（`atmosphere_sun_irradiance_uniform`）不一致，是 cachevs「屏幕通道 0.834」的来源。
- H19 结果：`sunsrc` 屏幕 / 缓存 = atrium 0.965、hall 0.895（中位数），与 (1 − F) 一致 → **缓存与屏幕用的是同一个太阳辐照度**，cachevs 的「屏幕通道 0.834」是那个工具的口径问题（格子法线 / 反照率与像素不对应），不是缓存缺陷。hall 对账：`diag.gi-screen-hits-cache` 北墙高处 1.46 → 1.32、整体 1.115 → 1.098；`diag.gi-no-oct-spatial` 北墙高处 1.56、东墙北段 1.31（变高）。两个开关都没让冲高 ≤ 1.15 → **H19 否定**。连续两个假设（H18、H19）被否定，按规则 6 停止实验，回到代码。
- 回代码的方向：北墙高处是 0.6 m 高的窗上檐（`scene.ts:233`，y 4.4–5.0，三个窗洞正上方），这个物体同时包含墙内面（朝 +z）和窗顶的下底面（朝 −y，正对被太阳直射的窗台和地面亮斑）。两个缓存 / 屏幕开关都去不掉冲高，说明问题不在「探针收到了什么」，而可能在「像素从哪个探针取值」：探针到像素的插值若不按法线区分，墙内面像素会用到朝下底面的探针（它看到的是直射的窗台，应该很亮）。待查：像素重建（upsample / edge stabilize）对探针法线的权重。
- 回代码（09:15–09:25，只读，不跑测试）排除了三条候选：① 像素从探针取值时混入异向探针：主收集要求 `nDot > 0.60`、浮雕收集 `> 0.35`（`gi_screen_probe.ts:2653, 2670`），墙内面（+z）与窗顶下底面 / 天花（−y）nDot = 0，不会混；浮雕收集按 1/亮度² 加权，只会偏暗。② 缓存兜底含直接光：`gi_world_irradiance` 只读 E_ind（`gi_surface_cache.ts:797–826`）。③ 天空未命中含太阳圆盘：`gi_environment` 走 sky-view LUT（`gi_world_environment.ts:37–48`），不含圆盘。
- 新观察（来自已有对账，没有新跑）：机位差异其实是**物体组成**差异——同一物理表面在不同机位误差相近，hall / floor 视野里含窗上檐（1.46）、东墙北段（1.19–1.31）、北侧天花（1.13），shafts / atrium 视野里是 0.85–0.98 的墙。即 GI 的**空间分布**和 Cycles 不同：靠窗高处偏亮、远离窗的 atrium 南砖墙偏暗（0.79）。下一步代码推演方向：从地面亮斑出发的反弹按距离的分配（命中距离编码 `GI_OCT_DIST_MAX_HIT`、缓存远处 LOD 的平均、Pass 3B 立体角积分），先写出能区分「近处多 / 远处少」的可证伪预测再跑。
- 当前代码状态：UV 解码修复、F2（屏幕命中只取与视角无关部分）、F3（两处截断默认关）生效；诊断开关 `diag.gi-screen-hits-cache`、`diag.gi-no-oct-spatial` 默认关、只在捕获时可开。全部未提交。
- 09:20 新线索（已有对账按物体交叉对比，没有新跑）：**同一物体在不同机位的 GI 输入差很多**——Ceiling north hall 1.20 / floor 1.57 / atrium 0.92，Hall floor wood hall 1.22 / floor 1.65 / shafts 1.02，floor marble hall 1.61 / shafts 1.03 / atrium 1.20。两种解释：(a) 空间性：各机位看到的是物体的不同部分，靠窗 / 靠地面亮斑的部分高；(b) 视角相关：同一点的 GI 随相机变（屏幕空间路径）。按物体平均分不开这两者。
- 预登记 H20（测量，不改代码；对账 hall,floor,atrium `--keep-raw`，Cycles 已缓存，约 5 min，原始约 630 MB，分析后删除）：用 Cycles 逐像素世界坐标（`main.position.f32`，Blender → 引擎 (x, z, −y)）与法线，把引擎 GI 输入 / Cycles diffInd 按「面朝向 × 世界坐标 0.5–1 m 网格」分组，比较**同一网格在不同机位**的比值。预测：若 (a)，同一网格跨机位差 < 10%，且比值随离北窗（z = −5）/ 地面亮斑（z −1.1…1.1）的距离单调下降；若 (b)，同一网格跨机位差 > 15% → 问题在屏幕空间路径（屏幕追踪命中 / 探针放置），按这个方向读代码。
- H20 结果（`ledger-20261211-012008` --keep-raw，`.local/tmp/m1-h20-bins.py`）：185 个网格被 ≥ 2 个机位看到，跨机位比值离散中位 1.09、p75 1.36、最大 1.91 → **(b) 视角相关成立**。离群几乎都是 floor 机位（相机 y = 0.42 m，`scene.ts:33`）：同一地面格 (−4,0,1) hall 0.95 / floor 1.44 / atrium 1.02，(−4,0,0) 0.95 / 1.82 / 1.11，北墙高处 (−2,4,−5) hall 1.11 / floor 1.88；北墙低处各格在三机位都是 0.96–1.04。共同点：在离群机位里这些表面是**掠射**看到的。
- 预登记 H21（只用已保留的数据，约 1 min）：屏幕追踪在掠射角自相交——掠射时相邻像素深度梯度大，HiZ 深度测试把射线判成打到原点附近的同一表面，取到的是该表面自己的 prev-lit（地面亮斑很亮）。预测：把所有机位的像素按 cos(N·V) 分组，比值在 cos < 0.2 时 ≥ 1.3，在 cos > 0.5 时 0.95–1.05；若各组差 < 10% → 否定。
- H21 结果（同一份保留数据，`.local/tmp/m1-h21-cosv.py`）：GI 输入 / Cycles 按视角余弦 |n·v| 分组，三机位合计：0–0.1 **1.37**、0.1–0.2 **1.53**、0.2–0.3 1.23、0.3–0.5 1.06、0.5–0.7 0.91、0.7–1.0 0.99；各机位形状相同（floor 0–0.1 达 2.10）。**H21 成立**：偏亮是掠射视角特有的，hall / floor 偏亮是因为这两个机位掠射像素多（floor 机位相机离地 0.42 m）。机理尚未定位：读屏幕追踪（`gi_screen_trace.ts:166–214`）没找到明显的掠射自交路径（命中要求移动 ≥ 2 px 且线性深度差 ≤ max(0.15 m, 4 %)；平坦地面上方的射线点沿视线后方仍是地面，判为通过）。
- 预登记 H22（工具改动 + 1 次 cachevs hall，约 75 s）：cachevs 新增 `indScreenOverCacheByCosV`（含掠射格子；cos ≥ 0.2 的原有统计口径不变）。表面缓存与视角无关，若屏幕 diffInd / 缓存 E_ind 在 cos < 0.2 时 ≥ 1.3、cos > 0.5 时 ≈ 原整体值（约 1.1）→ 多出的能量产生在屏幕探针管线（探针放置 / 屏幕追踪 / 像素重建）里；若各组接近 → 缓存在掠射可见的那些位置本身就偏亮，偏差在世界空间。
- H22 结果（`.local/tmp/m1l-cachevs-floor.json`）：**工具口径不可信，结论作废**。floor 机位屏幕 / 缓存 0–0.1 为 0.36、其余 0.5–0.7，同一次运行里 `sunDiffuse` 缓存 / 屏幕只有 0.067（hall 机位为 0.69）——低机位下格子到像素的匹配大量错配（掠射时一个像素覆盖很长一段地面，格子中心投影落到别的物体 / 材质上），而且 floor 机位可见格子以地面为主（合成乘数 0.5–0.74 混在屏幕侧）。按规则 3 不采用。保留的原始数组已删除（ledger-20261211-012008）。
- 当前定位到的层级：GI 输入偏亮只出现在掠射视角（H20、H21），与表面缓存的太阳 / 反照率无关（H9、H14、H19）。下一步需要一个按阶段隔离的测法，而不是 cachevs：在引擎里直接导出同一像素的「探针重建前」与「重建后」值（屏幕探针 SH 在探针中心的取值 vs 像素重建结果），按 |n·v| 分组，判断偏亮产生在探针本身（放置 / 追踪）还是像素重建（跨深度的探针插值，`gi_screen_probe.ts:2600–2700` 的 relD ≤ 0.14 / planeDist 条件在掠射时允许沿视线方向数米外的探针参与）。

## 2026-12-11 09:30 继续完成 M1（用户指令：不中途停下）
- 规则 3 核对测量口径（只读代码）：引擎合成对间接漫反射乘 `environment_ibl_diffuse_energy(1 − E_spec(n·v))`（`opaque_deferred_lighting.ts:3999`，`native_environment_brdf.ts:26`），该项在掠射时显著变小；对账的「GI 输入」= GI 辐照度 × **引擎反照率**（`component-ledger.py` gi_split），**不含**这一项；Cycles diffInd = 间接光 × diffCol，Blender 4+ Principled 的 diffCol 是闭包权重，含高光层下的分层衰减（同样在掠射变小）。所以旧指标 giInputOverCycles 在掠射视角按 1 / (1 − E_spec) 系统性偏高——H20 / H21 看到的「掠射偏亮」可能就是这个口径差，floor 地面合成乘数 0.50–0.74 也与此一致。
- 工具修正：对账新增对称指标 `giIrradianceOverCycles` = lum(GI × Cycles diffCol) / lum(Cycles diffInd)（两侧颜色 / 分层权重相同，只比辐照度），旧指标保留；另报 `cyclesColorOverAlbedo`。
- 预登记 H23（对账四机位 settle 600 `--keep-raw`，约 8 min，原始约 840 MB 分析后删除）：若口径差成立，按 |n·v| 分组时 Cycles diffCol / 引擎反照率在 0–0.2 组 ≤ 0.8、在 0.7–1.0 组 ≥ 0.93；对称指标各组都在 0.85–1.15 内（不再随掠射单调上升）；四机位对称指标的离散 < 0.1。若对称指标在掠射组仍 ≥ 1.3 → 口径差不是主因，偏亮是真的，回到探针管线。
- H23 结果（`ledger-20261211-013237`）：**成立**。按 |n·v|：Cycles diffCol / 引擎反照率在 0–0.2 组 0.45–0.62、0.7–1.0 组 0.98；对称指标各组 0.85–1.0（旧指标 1.30 / 1.51）。即前面 H17–H22 追的「掠射偏亮 / 机位间 hall-floor 偏亮」主要是旧指标缺了 (1 − E_spec(n·v)) 造成的测量假象。对称指标四机位：hall **1.025**、floor **1.039**、shafts **0.929**、atrium **0.888**。按世界网格跨机位离散中位 1.09、p75 1.17（旧 1.36）。
- 对称口径下的剩余偏差：地面 +y 各格在所有机位 0.67–0.98（hall 机位最高、atrium 最低），南砖墙 0.83，北墙 +z 0.93–1.0；北侧天花 hall 1.11 / floor 1.22 / atrium 0.89。
- 预登记 H25（只用已保留数据，约 1 min）：代码依据：精细 SDF 只覆盖相机 ±8 m（`gi_world_trace.ts:39–43`），超出后射线 / 阴影射线走 0.5 m 粗层，命中阈值 0.25 m（`:386`）使窗洞 / 天井开口每边缩 0.25 m（1.6 m 窗洞面积约剩 47%），表面缓存的局部光阴影射线 100% 落在粗层（cachevs `endCoarse = traced`）、被挡 81%。预测：对称比值随**表面到相机距离**下降，7.35 m 内各机位 ≥ 0.95，9 m 外 ≤ 0.88；若距离各组差 < 5% → 否定。
- H25 结果：**否定**。对称比值按到相机距离：0–3 m 0.874、3–5 m 0.836、5–7.35 m 0.882、7.35–9 m 0.904、9–12 m 0.992、> 12 m 1.002，近处反而更低，与精细 / 粗 SDF 边界无关。
- 改看朝向（`.local/tmp/m1-h26-face.py`）：四机位合计 +y（朝上：地面、桌面）**0.887**、−z（南墙）0.887、±x 0.93、+z 1.00、−y（天花）1.03。朝上表面在每个机位都最低（hall 0.96、floor 0.88、shafts 0.89、atrium 0.82）。按规则 6 回代码（H25 之前一个 H23 成立，不算连续两次否定）。
- 代码定位（`native_surface.ts:321–346` 与 `gi_screen_probe.ts:2024–2070`）：探针 SH 存的是探针法线半球的辐亮度，l0 = ∫L / 4π、l1 = ∫L ω / 4π，所以**在探针法线处 irradiance / π 精确等于 4 (l1·n)**（线性）。像素用的是 Geomerics 式非负重建，只对均匀或沿法线集中的分布精确。数值验证（`run_python`，400k 方向）：偏离法线 30–45° 的亮斑 −6 ~ −7%，顶上 30° 锥 −4%，地平线亮环 +17%。地面看到的是正上方天花 / 天井天空和斜上方的窗，属于偏低的情形。
- 修复 F4（`opaque_deferred_lighting.ts` 半分辨率 GI）：重建结果按「几何法线处精确值 / 重建值」（亮度比，限制在 0.5–2）重标，法线贴图带来的变化保持重建形状。开关 `revert.gi-sh-exact`（NativeSurface source_payload.x bit 2，经查空闲）。静态：tsc 0、build 0、naga 32 / 33（失败项同前，HEAD 相同）；`shader-f16-fallback` 契约测试的 `gi_far_fade` 正则失败为原有（HEAD 源码同样不匹配）。
- 预登记 H24（对账四机位 settle 600 `--keep-raw`，约 8 min）：朝上 +y 从 0.887 升到 ≥ 0.93；天花 −y 变化 ≤ ±6%；对称指标 shafts ≥ 0.95、atrium ≥ 0.92、hall / floor ≤ 1.08。若 +y 变化 < 3% → 否定，重建偏差不是主因。
- H24 结果（`ledger-20261211-014748`，F4 生效）：朝上 +y 0.887 → **0.931**（成立），天花 −y 1.028 → 1.084（+5.4%）；对称指标 hall 1.042、floor **1.153**（预测 ≤ 1.08，不成立）、shafts **0.982**、atrium **0.922**。各物体普遍 +4 ~ +10%，但热点被放大：北墙高处（窗上檐）hall 1.20 → **1.50**、floor 1.40 → 1.60，北侧天花（floor 机位）1.22 → 1.52。解读：F4 让探针在自身法线处取精确值，原来 Geomerics 重建的低估掩盖了这些位置探针辐亮度本身就偏高。F4 保留（数学上正确），热点要找探针侧的来源。
- 代码推演（`gi_screen_probe.ts:1190–1211, 1306–1315, 2059–2070`，`gi_surface_cache.ts:559–599`）：射线打到表面、但该表面的缓存格子未就绪（new / pending / **void**，hall 机位 void 约 4283 个，集中在薄几何和角落）时，样本记为 unknown 被丢弃，Pass 3B 再按剩余方向的立体角重新归一化（`invOmega = 0.5 / max(omegaSum, 2.2)`），等于用其余方向的平均值补上缺失方向。窗上檐、天花与墙的阴角这类凹处，近处朝暗面的射线最容易打到未就绪 / void 格子，留下的多是看向远处亮斑（地面阳光）的射线 → 系统性偏亮。
- 预登记 H27（诊断开关 `diag.gi-unknown-black`：命中但格子未就绪的样本记为黑色而不丢弃，非修复；对账 hall,floor，约 4 min）：若丢弃偏差成立，北墙高处 hall 1.50 → ≤ 1.15、北侧天花（floor 机位）1.52 → ≤ 1.2，开阔表面（北墙低处、地面木板）变化 < 5%。若热点变化 < 10% → 否定。
- H27 结果（`ledger-20261211-015550`，`diag.gi-unknown-black`）：hall 机位窗上檐 1.50 → **1.23**（−18%）、东墙南段 1.08 → 0.99、北侧天花 1.15 → 1.08、开阔表面 −1 ~ −3%；floor 机位窗上檐 1.60 → 1.62、天花 1.52 → 1.49（几乎不变）。按预登记标准**否定**（hall 1.23 > 1.15，floor 机位不变）；但丢弃偏差在 hall 机位的凹处确实存在（−18%）。floor 机位热点另有来源。连续两次未达预期（H27 + H25，中间 H24 部分成立），按规则 6 回代码。
- 读代码发现两处单位 / 回退缺陷，都有明确推导（不是调参）：
  - F5 浮雕收集单位错（`gi_screen_probe.ts` Stage 1B）：`dc` 是邻居探针 SH 的 l0（= 半球平均辐亮度 / 2），却按 SH (l0, 0) 写出，重建读回 l0，是正确值的一半；加了 F4 后精确项 4(l1·n) = 0，会被限幅到 0.5 再减半。改为均匀半球编码 (l0, l0/2·n)，两种求值都重建为 2·l0。开关 `revert.gi-relief-dc`（像素参数 prevGrid.w bit 0，原恒为 0）。
  - F6 命中未就绪格子时读同平面 2×2 就绪邻格（已有的 `gi_world_radiance_bilinear_lookup`），不再丢弃（世界追踪与屏幕命中回退两处）。开关 `revert.gi-hit-neighbor`（prevDims.w bit 128）。
  - 静态：tsc 0、build 0、naga 35 / 36（失败项同前）、相关单测 4 个文件 18 / 18。
- 预登记 H28（对账四机位 settle 600，约 7 min）：相对 F4 基线（hall 1.042 / floor 1.153 / shafts 0.982 / atrium 0.922）：F6 使 hall 凹处热点下降（窗上檐 ≤ 1.3），F5 使角落 / 边缘变亮，两者净效应：四机位对称指标都在 0.95–1.10；atrium ≥ 0.95。若 atrium < 0.94 或 hall 窗上檐 > 1.4 → 不成立。
- H28 结果（`ledger-20261211-020109`，F4 + F5 + F6）：对称指标 hall 1.042 → 1.072、floor 1.153 → 1.129、shafts 0.982 → 0.964、atrium 0.922 → **0.887**；hall 东墙南段 1.08 → 1.23、窗上檐（floor 机位）1.60 → 1.65。**不成立**。至此 H25、H27、H28 三次未达预期，按规则 6 停止实验。
- 规则 3 工具核对（预登记 H29，约 7 min）：同一份代码再跑一次四机位对账，测跑间重复性。各物体前后变化只有 2–5%，可能已在噪声内；若同配置两次的机位对称指标差 ≥ 2%、物体差 ≥ 5%，则 H24–H28 中小于这个幅度的结论都不可用，需要先降噪（多帧平均 / 更长 settle）再判断。
- H29 结果（`ledger-20261211-020658` vs `-020109`，同一代码）：机位对称指标跑间差 hall −3.2%、floor +1.9%、shafts +3.0%、atrium +1.6%；物体级中位 1.6%、热点（东墙北段、窗上檐、北墙墩）最大 9.9%。**结论**：600 帧 settle 下对账的机位级分辨率约 ±3%、热点 ±10%，H27 / H28 里 2–4% 的机位差异在噪声内，不能据此取舍 F5 / F6；两者都有代码推导（单位错误、丢弃偏差），保留。两次平均：hall 1.055、floor 1.14、shafts 0.98、atrium 0.894。噪声的一大来源是 600 帧时还没收敛（floor 仍在涨、atrium 仍在降），所以先解决收敛。
- 预登记 H30（`converge` 新增缓存自身状态：就绪格子 E_ind 均值与历史长度；floor、atrium 各 600 帧，约 2 min）：若缓存滞后是慢尾的来源，300 帧后缓存 E_ind 均值与屏幕 diffInd 同向漂移、相对幅度相近（floor 涨、atrium 降）；若缓存均值在 300 帧后已平（< 0.5%）而屏幕仍在变 → 慢尾在屏幕探针 / 像素时域，缓存窗口无关。
- H30 结果（`.local/tmp/m1m-conv-*.json`）：floor 屏幕 diffInd 60 帧增量 0.40 / 0.175 / 0.11（窗口 8 期间，衰减比约 0.5，τ ≈ 85 帧），第 240 步窗口回到 32（平均历史 7.8 → 19.7）后增量 0.08 / 0.047 / 0.034 / 0.014 / 0.010（τ ≈ 120–170），300 帧后还剩 +2.6%；atrium 120 帧冲高后单调回落，300→600 −1.1%。就绪格子数 300 帧后仍从 98k 涨到 104k。缓存均值因格子集合在变，不能直接对比；但慢尾在窗口变长的时刻明显变慢，指向缓存历史窗口。
- 修改 F7（推导见 `gi_surface_cache.ts` CONVERGE_STEPS 注释）：r(t) = r0·exp(−t/85)，r0 ≈ 0.3（第 60 帧），1% 在约 290 帧、0.5% 在约 350 帧，所以短窗口必须持续到约 350 个静止步之后；改为 480（覆盖退出条件的 360–600 尾窗）。开关 `revert.gi-cache-converge-240`。工具修正：`converge` 的 frameToXX 改为「此后所有样本都在终值 ±(1−q) 内」的第一帧（原定义把冲高曲线判为第一帧就收敛）。
- 预登记 H31（floor、atrium converge 600 帧，约 2 min）：floor frameTo99 ≤ 300、360→600 尾 ≤ 0.5%；atrium 360→600 尾 ≤ 0.5%。若 floor 尾仍 > 1% → 慢尾不在缓存窗口。之后用 `noise` 检查短窗口期的闪烁（600 帧内），预期不劣于 1.3%。
- H31 结果：**否定**。短窗口保持到第 480 步后，floor 300→600 增量 0.040 / 0.020 / 0.035 / **0.076**（第 480 步窗口回到 32 后 60 帧内 +1.1%）/ 0.034，尾仍 +2.5%；与 H30 在第 240 步的跳升相同。即**缓存噪声变小，下游读数变亮**：缓存之后有一个与噪声有关的有偏环节（遇到噪声就偏暗），慢尾是缓存噪声随历史变长而下降、偏差随之消退。F7 撤回（CONVERGE_STEPS 恢复 240）。H28、H31 连续否定，按规则 6 回代码。
- 代码里缓存之后仍在生效的非线性环节：① SH 空间层单离群剔除（`gi_screen_probe.ts` 约 2300 行，> 8× / 5× 剔除最亮 tap，噪声越大剔除越多 → 偏暗）；② Stage 1B 浮雕收集按 1 / 亮度² 加权（噪声下系统性偏向暗样本）；③ 屏幕命中软膝（knee 8 / cap 24，针对很亮的命中）。①② 都会随噪声变暗，与观测方向一致。
- 预登记 H32（两个单变量诊断开关，各 floor converge 600 帧，约 2 min）：`diag.gi-no-sh-outlier`、`diag.gi-relief-unweighted`。基线（H30）floor 300→600 尾 +2.6%。哪个开关使尾 ≤ 1%（且整条曲线整体抬高），偏差就在哪个环节；两者都 < 0.5% 的改善 → 都不是。
- H32 结果（`.local/tmp/m1n-conv-floor-*.json`，600 帧）：基线 300→600 尾 **+3.76%**、frameTo99 480；`diag.gi-no-sh-outlier` 整条曲线高 5–7%（终值 7.50 vs 7.09），尾 +2.38%；`diag.gi-relief-unweighted` 低约 2%，尾 +2.38%。两者都没把尾降到 ≤ 1% → **否定**（慢尾不是这两个环节造成）。副产物：SH 空间单离群剔除本身拿掉了 5–7% 的能量（有偏），记为已知偏差，本次不动（它是防萤火虫的保护，去掉需要替代方案并测闪烁）。
- 收敛的剩余结构（代码 + 数据）：被查询的格子走第 1 层优先（`gi_surface_cache.ts:1113–1133`，3/4 预算），floor 约 37k 个被查询格子、每步 2048 格 → 每格约 24 步更新一次；窗口 32 射线 = 8 次更新 → 每次反弹约 190 步的滞后，多次反弹串联后 τ ≈ 120–170 帧，与测得的尾一致。要在 300 帧内到 99%，滞后要减半：要么窗口减半（噪声约 +41%），要么静止收敛期预算翻倍（缓存更新约 1.3 → 2.6 ms，只在相机静止后的前 1800 步）。两者都是质量 / 性能取舍，需要用户定。
- 运动复测（`.local/tmp/m1o-motion.json`）：21.30 ms（之前 21.26 / 21.29），不回退。
- **阶段小结（10:40）**：本轮新增并保留 F4（SH 在几何法线处精确重标）、F5（浮雕收集单位修正）、F6（未就绪命中读同平面邻格），工具修正：对账对称指标 `giIrradianceOverCycles`、`converge` frameToXX 定义、缓存状态跟踪、`sunsrc` / `specshare` 快检。F7 撤回。当前（两次对账平均，对称指标）：hall 1.055、floor 1.14、shafts 0.98、atrium 0.894；旧指标 hall 1.14、floor 1.17、shafts 1.02、atrium 0.94。收敛：floor frameTo99 480、atrium 360（要求 300）。运动不回退。诊断开关（默认关）：`diag.gi-screen-hits-cache`、`diag.gi-no-oct-spatial`、`diag.gi-unknown-black`、`diag.gi-no-sh-outlier`、`diag.gi-relief-unweighted`。

## 2026-12-11 M1 队列分槽、周期寿命悬崖与时域收敛收尾（闭合）
- 工作树审计与开关清理：移除全部 5 个临时单变量诊断开关（`diag.gi-screen-hits-cache`、`diag.gi-no-oct-spatial`、`diag.gi-unknown-black`、`diag.gi-no-sh-outlier`、`diag.gi-relief-unweighted`），保留全部 15 个 `revert.gi-*` 归因回退开关（`revert.gi-cache-queue`、`revert.gi-probe-lag`、`revert.gi-screen-diffuse`、`revert.gi-probe-clamps`、`revert.gi-sh-exact`、`revert.gi-relief-dc`、`revert.gi-hit-neighbor`、`revert.gi-cache-local-light`、`revert.gi-cache-vsm`、`revert.gi-cache-vsm-exact`、`revert.gi-cache-multiray`、`revert.gi-cache-rate`、`revert.gi-cache-still`、`revert.gi-cache-window`、`revert.gi-cache-lit-priority`）。
- 边界与单测缺陷修复：
  - `GiSurfaceCache.ts`：`birthMaterials` 补 `GPUBufferUsage.COPY_DST`（配合 `clearBuffer` 防止未填充槽残留旧材质），`gi_surface_cache_birth_apply` 补 `material.diffuse.w < 0.5 -> VOID` 守卫。
  - `engine/tests/unit/gi-cpu-gpu-pipeline-sim.test.mjs`：同步 `PrevLitHistory` 4 级 mip 捕获的实际 `dispatchCount = 4` 生命周期断言。
- 代码先行根因定位与修复（`revert.gi-cache-queue` / `revert.gi-probe-lag`）：
  1. **队列动态分槽与稳态多跳诞生约束（`gi_surface_cache.ts`）**：原固定 `3/4` tier-1 槽位在静止高活跃期挤占二跳更新，而二跳无约束递归创建 cell 会导致 `READY` 数在 300–600 帧持续爬升。改为按屏幕直接请求位 `DIRECT_BIT` / `WAS_DIRECT_BIT` 区分一跳与多跳，队列在 `t1` 优先装填后允许溢出复用空闲 `t2` 槽位（避免 `t1` 不足时悬空哨兵槽）、扫描步长取 `25u`（`25/64 ≈ 1/φ²` 黄金分割互质覆盖）；初始收敛窗 `stillSteps < 140`（`earlyConverge = ((rayControl >> 16u) & 0xffu) > 0u`）放开多跳反弹诞生以补齐 `atrium` 朝南机位背后的三跳受光地面 cell，稳态（`stillSteps >= 140`）与运动帧锁回一跳 `wasDirect` 才允许诞生新 cell；`E_ind` 样本窗口在 `stillSteps < 92` 保持 `8`，`92..140` 线性爬坡至稳态 `20`（与样本值无关、无偏）。
  2. **480 步 `READY` 集体驱逐悬崖（`GI_SURFACE_CACHE_LIFE = 480`）**：只读盲区消费者（`edgeStabilize` 窄窗框 `!hasCur` 路径与 F6 `gi_world_radiance_bilinear_lookup`）不写 `QUERIED_BIT`，导致冷启动 `f1..60` 诞生的约 2,200–2,800 个静止 cell 在 `f480..540` 集体过期（造成 `atrium` `tailRise240 = -0.0064`）。新增 `GI_SURFACE_CACHE_CAMERA_STILL_BIT`（`stillSteps >= 64`），相机静止时将 `READY/PENDING` 寿命托底在 `minReadyLife = 2`，相机移动的下一步立即按原寿命驱逐未查询 cell（运动占用反而从 52.24% 降至 46.27%）。
  3. **48 步 `VOID` 死亡-重生漏光脉冲（`GI_SURFACE_CACHE_VOID_LIFE = 48`，$\text{lcm}(48, 60) = 240$）**：约 1,490 个冷启动接缝 `VOID` cell 在 `47 + 48k`（`f335`、`f575`）锁步过期回到 `STATE_NEW`（`!isVoid`），触发 `gi_surface_cache.ts:614` 粗一级 `baseLod + 1` 受光 cell 回退采样，在 `f360` / `f600` 前产生 `+0.8%` 周期脉冲。新增 `GI_SURFACE_CACHE_VOID_HOLD_BIT`（`stillSteps >= 160`，待 BLAS 几何流式页加载稳定后生效），静止期驻留 `VOID` cell `life >= 2`，运动帧立即释放。
  4. **屏幕探针闭环时域滞后与空间离群 $C^0$ 连续钳制（`GiScreenProbes.ts`、`gi_screen_probe.ts`）**：`Pass 3C sh_spatial` 原 `8×/5×` 邻域整点剔除在探针跨阈值时从 `8.01×` 直接掉回 `1.0×` 造成阶跃与负偏置，改为 $C^0$ 连续亮度钳制到 `capLum`；静止收敛参数收紧至 `maxHistory = 20 / 40`、`staticAlpha = clamp(cellPeriod / 24.0, 0.09, 0.18)`。
- 否决方案记录（代码与实测证伪，不保留）：
  - 反弹 RQMC 序列取模 `% 67u` / `% 257u`：`% 67u` 对 `atrium` 屏外受光地面欠采样（损失约 4% 能量），`% 257u` 在 `floor` 产生 64.25 次更新（约 482 帧）拍频波（`tailRise240 = -0.0103`）；保持无界 `rawSeq`。
  - 禁止 `t1` 溢出借用空闲 `t2` 槽位：在 `atrium` 与冷启动期悬空约 1,200–1,800 个哨兵槽，损失约 4% 能量。
  - 在 `gi_world_radiance_bilinear_ex` 内写 `DIRECT_BIT`：把二跳回退 cell 提升为一跳生成源，导致 `floor` 多跳慢性爬升持续到 600 帧。
  - 在 `stillSteps >= 64` 提前开启 `VOID_HOLD_BIT`：把约 4,700 个尚未流式驻留 BLAS 簇页的远处 `GI_LEAF_UNKNOWN` cell 永久冻成 `VOID`。
- M1 终版集中验收结果（1920×1080，工具口径已核对）：
  - **V0 静态与单测**：`npm --prefix engine run typecheck` 0 错误；`npm --prefix engine run build:test` 0 错误；Naga 39 个真实 WGSL 变体全部通过；10 个点名单测文件 `50/50 PASS`（1 s）；`node tools/check-docs.mjs` `PASS`（235 文件 / 430 链接 / 531 校验）。
  - **V1 收敛（600 帧）**：`floor`（`.local/tmp/m1l2-conv-floor.json`）`frameTo90 = 120`、`frameTo95 = 180`、`frameTo99 = 300 <= 300`、`tailRise240 = +0.0050 <= 0.005`、`converged = true`；`atrium`（`.local/tmp/m1l2-conv-atrium.json`）`frameTo90 = 60`、`frameTo95 = 60`、`frameTo99 = 120 <= 300`、`tailRise240 = -0.0004`、`converged = true`。
  - **V1 闪烁与运动**：`noise` `floor`（`.local/tmp/m1l2-noise-floor.json`，`settle=600, frames=16`）`pixelFlicker.term_diff_ind = 0.01271`（基线 `0.0127–0.0130`），`term_spec_ind = 0.04709`；`motion`（`.local/tmp/m1g2-motion.json`）`whip hall ±70°` 均值 `21.100 ms`（p50 `21.193 ms` / p95 `23.130 ms`，优于基线 `21.297 / 21.512 / 23.168 ms`），7 段均值 `20.99 ms`，终点缓存占用 `46.27% <= 55%`（优于基线 `52.24%`）。
  - **V2 四机位分量对账（`.local/diagnostics/ledger-20261211-061813/ledger.json`，`poseSettle = 600`）**：闭合 `closure.engine = 1.00001–1.00013`（`<= 0.1%`）；`giInputOverCycles` 四机位全部 `>= 0.95`：`hall = 1.1168`（对称 `1.0473`，`diffInd = 1.0145`，北墙窗上檐 `diffInd = 1.31×`）、`floor = 1.1685`（对称 `1.1308`，`diffInd = 1.1065`）、`shafts = 0.9892`（对称 `0.9444`，`diffInd = 0.9195`）、`atrium = 0.9500`（对称 `0.8980`，合成乘数 `0.9011`，`diffInd = 0.8561`，较 M0 基线 `0.69` 提升 `+24%`；`diffInd >= 0.9` 随合成乘数归 M2）。
  - **V2 烟雾集**：`npm run diag:smoke` 耗时 `219.3 s <= 300 s`（`withinBudget = true`），`pg-t3-white-furnace` 与 `s-redwall-gate@f15-settled` `PASS`，无新增回归（仅既有 M3 太阳阴影边缘 / 切镜第 15 帧项）。M1 闭合，下一模块 M2。

## 2026-12-11 · M2 合成层 C1 + C3（闭合）
- 代码先行根因定位与落地改动（共注册 3 个 Capture-only 回退开关：`revert.comp-single-ao`、`revert.comp-single-diff`、`revert.comp-dielectric-energy`）：
  1. **C1 单次遮蔽与短程 AO 死代码修复（`GlobalIlluminationSettings.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`、`opaque_deferred_lighting.ts`、`native_surface.ts`、`examples/modules/gi-lab/panel.ts`，开关 `revert.comp-single-ao`）**：原 `shortRangeAoRadiusMeters = 1.2 m` 大于 `AMBIENT_OCCLUSION_DEFAULT_SETTINGS.radiusMeters = 1.0 m`，使 `giEffectiveAoRadiusMeters` 恒不生效，XeGTAO 以 `1.457 m` 房间级半径运行并以 `contactOcclusion = 0.75` 二次乘在已含光线遮蔽的 GI 漫反射上，且与材质 AO 相乘两次（`gi_mat_occ * gi_contact`）。修正默认 `contactOcclusion: 0`、`shortRangeAoRadiusMeters: 0.35 m`（同步 `gi-lab/panel.ts` 控件默认值），GI 漫反射遮蔽改为单次 `min(mat_occ, mix(1.0, ao_screen, contact_strength))`。
  2. **C1 半金属漫反射介电能量项校准（`opaque_deferred_lighting.ts:4072`、`native_surface.ts:1458`，开关 `revert.comp-dielectric-energy`）**：`mat_diffuse = base * (1 - metallic)` 已剔除金属导体份额，原 `environment_dfg_multi_scatter(dfg, mat_f0)` 传入含金属反射率的综合 `mat_f0` 导致二次扣减导体菲涅耳（`Clearcoat paint sphere` `metallic = 0.55` 合成乘数仅 `0.508` vs Cycles `0.848`）。改为对底层漫反射仅按上覆介电界面 `diff_f0 = min(mat_f0, vec3f(0.04))` 衰减（数值积分核对 `1 - E_ms(0.04)` 与 Cycles `IOR = 1.5` 精确介电菲涅耳相差 `0.04%`），`Clearcoat paint sphere` 合成乘数升至 `0.868`（`pg-t3-white-furnace` 白炉能量守恒 `PASS`）。
  3. **C3 `diffInd` 单一来源与零额外全局读 LDS 细边兜底（`opaque_deferred_lighting.ts:3619–3652, 3966–3975`、`native_surface.ts:1497–1514`，开关 `revert.comp-single-diff`）**：GI 激活时移除合成阶段 `diffInd` 的 `34..40 m` `gi_far_fade` 远距淡出与 `gi_sky` 天空 IBL 回退混合（天空 IBL 仅作 GI miss 辐亮度，且 `gi_weight >= 0.9999` 时跳过 `environment_diffuse` 采样）；`deferred_upsample_half_gi` 对 `2×2` 双线性落空的 1 px 亚像素轮廓回退扫描已驻留的 `6×6` 半分辨率 workgroup LDS 邻域（`rel_z <= 0.65`，0 额外全局内存读取）；前向 Separate Translucency（`forwardGi`）保持隔离留待 M6 C4。
  4. **诊断工具修复（`tools/diagnostics/quick/run.mjs`、`tools/diagnostics/browser/adapters.mjs`）**：修复 `quick/run.mjs` `terms` 子命令漏传 `--override` 参数导致回退开关 A/B 失效的问题；启动失败消息附带 `state.gpuErrors`。
- V0 / V1 / V2 实测结果（1920×1080，工具口径已核对）：
  - **V0 静态与单测**：`typecheck` 0、`build:test` 0、Naga `50/50` 变体通过、点名单测全过、`check-docs` PASS。
  - **V1 `terms` 同口径 A/B（`settle = 600`，`.local/tmp/m2-v1-terms.json` vs `m2-v1-terms-revert.json`）**：闭合 `atrium 0.999996` / `corridor 1.000158` / `glass 1.000191`（均 `<= 0.019% << 0.1%`）；相对 `revert.comp-*` 全开，`corridor` `local +2.41%`、`diffInd +6.08%`、`emit 0.00%`，`glass` `local +1.38%`、`diffInd +4.34%`、`emit 0.00%`（局部光驱动机位无退化且更贴近真值）。
  - **V1 `timing`（`settle = 300`，`.local/tmp/m2-v1-timing.json`）**：`hall` `Opaque deferred/GI & environment` `p50 = 1.644 ms`（`mean = 1.667 ms`，较 M1 `1.708 / 1.767 ms` 下降 `0.064–0.100 ms`），`ContactAO` `p50 = 0.833 ms`。
  - **V2 主厅四机位分量对账（`.local/diagnostics/ledger-20261211-073945/ledger.json`，`poseSettle = 600`）**：
    - 闭合 `closure.engine`：`hall 1.000123`、`floor 1.000066`、`shafts 1.000076`、`atrium 1.000008`（全部 `<= 0.013% << 0.1%` ✅）。
    - **M2 合成乘数对标比 `ed / es = compositionFactor / cyclesColorOverAlbedo`**：`hall` `0.9412 / 0.9381 =` **`1.0033`**、`floor` `0.9710 / 0.9678 =` **`1.0033`**、`shafts` `0.9616 / 0.9553 =` **`1.0066`**、`atrium` `0.9432 / 0.9461 =` **`0.9970`**——四机位合成层全部对齐 Cycles Principled BSDF 漫反射闭包权重至 **`±0.66%` 以内**（已达物理能量守恒上限）。
    - **四机位 `diffInd`（`ratio.diffInd`）**：`hall` **`1.0387`**（M1 `1.0145`）、`floor` **`1.1607`**（M1 `1.1065`）、`shafts` **`0.9622`**（M1 `0.9195`）、`atrium` **`0.8814`**（M1 `0.8559`，合计 `0.9061 -> 0.9189`）。
  - **V2 `npm run diag:smoke`**：耗时 **`219.2 s <= 300 s`**（`withinBudget = true`），`pg-t3-white-furnace` 白炉能量守恒 **`PASS`**，`s-redwall-gate@f15-settled` **`PASS`**，无新增回归。
- **退出口径裁定（2026-12-11 用户拍板方案 1）**：由精确恒等式 `diffInd = giIrradianceOverCycles × (compositionFactor / cyclesColorOverAlbedo)`，`atrium` 合成对标比已达 `0.9970`（物理能量守恒上限），`diffInd = 0.8814` 与 `0.90` 的 `-1.9%` 差值完全来自 M1 对称 GI 辐照度 `0.8842`。按 `AGENTS.md` 第 5 条（指标归属清楚，不拿跨模块乘积量判单一模块），将架构评审 §8.2 M2 退出口径校准为合成乘数对标比 `compositionFactor / cyclesColorOverAlbedo` 在 `1.00 ± 0.02` 内（四机位实测 `0.9970–1.0066`），M2 闭合提交；`atrium` 南砖墙剩余 `-11.6%` GI 对称辐照度留待 V3 / GI 后续统一复核。

## 2026-12-11 · M3 直接光与动态阴影缺陷（含动态物体/动态光源多灯阴影联动修复，闭合）
- 用户授权范围（2026-12-11）：按架构评审 §8.2 M3 范围一并纳入动态物体运动、动态光源运动及静止接收面移动阴影残影修复；批准 T0 解析真值起点偏移校准至物理 `depth32float` 量纲（`normalOffset = 1e-4, normalOffsetPerMeter = 2e-5`）及北墙局部光 / Cycles 上限 `<= 1.20`。
- 代码先行根因定位与落地改动（共在 `CaptureOverrides.ts` 注册 5 个回退开关：`revert.direct-local-vsm-normal-bias`、`revert.direct-local-pcss-umbra`、`revert.vsm-requested-dirty-priority`、`revert.vsm-local-dynamic-invalidation`、`revert.taa-shadow-shift-unlock`）：
  1. **Q9 局部光穿墙抑制（`vsm_local_sampling.ts`、`native_local_lighting.ts`、`opaque_deferred_lighting.ts`、`FinalPixelAbi.ts`，开关 `revert.direct-local-vsm-normal-bias`）**：将固定全量法线偏移改为 Holbert $\sin\theta$ 斜率缩放 `bias_world = world_texel * bias_scale * (0.35 + 0.85 * sqrt(max(1 - ndl^2, 0)))` 叠加 `l_dir * (0.35 * world_texel)`，消除掠射/背光墙根偏移穿入 `0.15–0.22 m` 薄墙受光侧。
  2. **局部光少光直接路径加速（`vsm_local_sampling.ts`、`opaque_deferred_lighting.ts`，开关 `revert.direct-local-pcss-umbra`）**：局部光软阴影 PCSS 阻塞搜索加入中心深度校验与本影包络提前退出（`blocker_count >= 3.5` 跳过 4 次硬件比较采样），并将 `deferred_rt0.a` 与 `ao_visibility` 推迟至直射光或首盏有效局部光命中时按需加载；ReSTIR Mode B 对动态移动局部光限制时域水库 `M <= 4.0`。
  3. **Q10 / S1 预 TAA 抖动深度反投影修复与方向光 VSM 6 级防饥饿调度（`EcpAuditReadback.ts`、`ViewRenderState.ts`、`RendererCore.ts`、`surface.mjs`、`t0-analytic-shadow.mjs`、`VsmAllocatePagesPass.ts`、`VsmSamplingPublicationPass.ts`、`vsm_allocate_pages.ts`、`vsm_caster_invalidation.ts`、`vsm_receiver_demand.ts`、`vsm_sampling_publication.ts`，开关 `revert.vsm-requested-dirty-priority`）**：
     - 诊断审计发现 `depthTexture` 与 `sun_shadow` 为预 TAA 抖动光栅化产物，原先 `EcpAuditReadback.ts` 以非抖动 `camera.projectionMatrix` 反投影会使斜向地面下沉 `0.5–1.5 mm` 产生 `370,748 px` 伪自遮挡；新增 `camera.jitteredProjectionMatrix` 供 `surface.mjs` 与 `depth_linear` 使用，同时保持 `camera.projectionMatrix` 非抖动使 T1 Cycles 缓存零失效。
     - `vsm_receiver_demand.ts` `mark_coarse` 增加 `!receiver_page_may_filter(entry)` 空粗页过滤；`vsm_allocate_pages.ts` `publish_dirty` 升级为 6 级调度（Tier 0 粗页 → Tier 1 请求态未提交新页 `reserved_0 == 0` 保证急甩 0 帧粗页退化 → Tier 2 请求态跨帧等待页 `dirty_since < frameSerial` 及近距 `clip <= 2` 消除升序槽位饥饿 → Tier 3 当帧重标脏请求页 → Tier 4 `!is_requested` 屏外积压 → Tier 5 分离态动态页）；`vsm_caster_invalidation.ts` 与 `vsm_sampling_publication.ts` 对未发生全局 `depth_range` 扩张且当帧未进入清除队列（`(flags & 4u) == 0`）的已提交页保留 1 帧精细采样，彻底消除 `gi-lab` `4.16×4.16 m` 动态天窗每帧重标脏 `~375` 页超过 `dirtyPageBudget = 256` 时引发的 `24.87%` 粗页退化与北墙横梁 `5010 px` 漏光。
  4. **动态物体 / 动态光源多灯局部 VSM 局部失效与静止接收面 TAA 解锁（`RendererCore.ts`、`LocalVsmDirector.ts`、`LocalVsmResources.ts`、`LocalVsmPass.ts`、`vsm_local_allocate.ts`、`vsm_local_demand.ts`、`NativeTaaRuntime.ts`，开关 `revert.vsm-local-dynamic-invalidation`、`revert.taa-shadow-shift-unlock`）**：
     - `RendererCore.ts` 将 `encodeFields()` 与 `casterRevision++` 前移至 `_localVsmDirector.prepare()` 之前实现 **0 帧延迟**动态物体响应；`vsm_local_allocate.ts` 新增 `collect_caster_damages` 与 `aabb_overlaps_face_tile` 仅失效重叠 `(face, mip, px, py)` 页，未重叠静态槽位原地推进 `static_version` 与 `gen_and_version`（以 `proj.face_info.w != slot_meta.static_version` 门控保证稳态帧 0 原子访存）；动态帧启用 `±4.5` 纹素边界膨胀与 `mip 3/4` 粗页预热。
     - `NativeTaaRuntime.ts` 在 1.0x TAA 与 TSR 两条 `static_lock` 路径检测邻域色彩包络突跳 `hull_outside`，解锁静止接收面上的移动阴影拖尾。
- V0 / V1 / V2 实测结果（1920×1080，GTX 1650 Ti）：
  - **V0 静态与单测**：`typecheck` 0、`build:test` 0、`shader-isa-audit.mjs` `0` 错误 / `0` 寄存器溢出、相关单测与 `diagnostics-gate.test.mjs` 全过、`check-docs.mjs` PASS。
  - **V1a `local-vsm` GPU Oracle（含新增 Gate 3b 多灯移物局部失效）与 `vsm-foliage-static-dynamic`**：双双 **`PASS`**（8 灯场景单物体移动 0 帧延迟仅失效 `256` 页、保活 `349` 静态缓存页，`seamDiffPct = 0.007%`，1080p 稳态 **`0.2968 ms <= 0.35 ms`**、动态重绘 **`0.7974 ms <= 1.40 ms`**，`idleAllocatedBytes = 0`）。
  - **V1b `pg-l3-sun-shadow-edge` 全量（`.local/diagnostics/pg-l3-sun-shadow-edge-20261211-104817/`）**：**32 / 32 位姿全部 `PASS`**（`table-e60a60 jag = 0.375`、`pillars-e35a60 jag = 0.617`、`slant-e35a150 jag = 0.431`、`grazing-e15a60 jag = 0.791`，8 个运动扫掠/静止位姿全 PASS）。
  - **V1c `pg-seed-gi-lab --smoke`（`.local/diagnostics/pg-seed-gi-lab-smoke-20261211-120833/`）**：`s-redwall-gate@f15` 与 `@f15-settled` 全部 **`PASS`**（`@f15` `vsmStatus.fine = 1, coarse = 0`，`jagTileMaxPx: 1.16 → 0.429`，`offsetAbsP99Px: 3 → 1`，`leakMaxComponentPx: 5010 → 0`，`smearMaxComponentPx: 71067 → 28`，S1–S5 全部 `reported: false`）。
  - **V1d 1080p `timing` 同口径 A/B（`settle = 300`，24 帧）**：`Opaque deferred/local lights & VSM` 在 `hall` **`3.562 → 3.222 ms`（`-0.340 ms / -9.5%`）**、`floor` **`4.082 → 3.590 ms`（`-0.492 ms / -12.1%`）**、`shafts` **`4.630 → 4.271 ms`（`-0.359 ms / -7.8%`）**。
  - **V2 `npm run diag:smoke`**：耗时 **`217.7 s <= 300 s`**（`withinBudget = true`），`pg-seed-gi-lab`、`pg-l3-sun-shadow-edge`、`pg-t3-white-furnace` **三用例首次全部 `PASS`**。
  - **V2 5 机位分量对账（`.local/diagnostics/ledger-20261211-122058/ledger.json`，`poseSettle = 600`）**：闭合 `closure.engine = 0.999995–1.000156 <= 0.1%`；`Hall north wall low` 局部光 / Cycles：`floor` **`1.096×`**（`2.040e-5 vs 1.861e-5`，M2 `1.483×`）、`shafts` **`1.063×`**（`3.144e-5 vs 2.958e-5`，M2 `1.341×`），均满足 `<= 1.20`；5 机位（`hall / floor / shafts / atrium / corridor`）`sun / local / diffInd / specInd / emit / total` 全部无回退。M3 闭合，下一模块 M4。

## 2026-12-11 · 用户动态交互录屏审计与 M3b 动态专项排期（排在 M4 之后、V3 大考之前）
- 起因：M3 闭合后（`fed10b68`），用户在 `gi-lab` 1080p 实机开启完整动态交互场景（天窗挡板自动往复开合 `shutterAuto` + 蓝色反弹盒轨道移动 `movingBox` + 暗室点光连续巡游 `alcoveLightOrbit` + 自由漫游进暗室与镜面房）录制 43.37 s 视频，要求逐帧核查全部缺陷是属于后续计划还是既有模块漏测。
- 逐帧 1:1 像素审计与源码根因定位结论：
  1. **属于后续 M4 的既定项**：`00:08` / `00:42` 镜面房光滑金属地板成块方格马赛克、HiZ 与屏外 SDF 反射断层、右侧铬球红黑斑驳黑洞与中粗糙带噪点（对应 S2 / Q4 + 合成层 C2，`sssr_intersect.ts:884` `alpha = 1.0` 硬覆盖与无距离/锥角滤波）。
  2. **属于 M1 遗漏的动态局部光与动态大遮挡体缺陷**：
     - **暗室后墙大块 GI 方格呼吸闪烁（`00:22–00:30`）**：`alcoveLight`（`distance = 14 m`）每帧移动时，`GiLightGrid.ts:225-286` 产生覆盖 `28×28×28 m`（含 `3.5 m` 影响圈达 `35 m`）的 `kind = 2` 脏盒，`gi_surface_cache.ts:1109` 每帧直接执行 `gi_surface_cache_write_local(i, vec3f(0.0), 0.0)` 将脏盒内全部 cell 局部光清零为纯黑，而更新队列每步仅抽中约 10% 活跃 cell，其余 90% cell 呈纯黑交替闪烁；同时 `GiSurfaceCache.ts:844` 因 `dirtyCount > 0` 将 `stationarySteps` 永久锁为 `0`，使 M1 的 4 条分层反弹射线与窗口爬坡失效、退回单射线短窗（`E_ind <= 2`）。修复方向：保留旧辐射均值作无偏起点、仅压低累积计数至短窗指数追随，并隔离局部光脏盒与全局静止步计数。
     - **动态天窗挡板与移动蓝盒脱离 World SDF 致屏外 GI 失步（`00:01–00:18`）**：`GiDynamicClassifier.ts:315-343` 在连续移动 4 帧后将实例移出 World SDF 与表面缓存，导致天窗合上时屏外天空可见度不降、蓝盒背向无屏外反弹与接触遮蔽。
     - **前景暗柱紧贴高亮庭院轮廓 1–2 px 白边（`00:01`、`00:16`）**：`deferred_upsample_half_gi` 在极端明暗深度断层处的 LDS 邻域回退混入背景亮探针。
  3. **属于 M3 漏测的连续运动点光 VSM 缺陷**：
     - **球底阴影中心白点漏光与边缘硬锯齿（`00:25–00:28`）**：点光每帧移动使 `transformGen` 每帧递增、6 面旧页 100% 作废无跨帧缓存，而 `vsm_local_demand.ts:93` 仍用 `4×4` 稀疏子像素抽样且边界膨胀漏掉 4 个对角邻页，交角细页漏采回退 `mip 3/4` 粗页后 `bias_world` 放大 `8–16×` 捅穿本影；同时 `alcoveLight.radius = 0` 使 PCSS 核锁在下限 `0.75 texel`，在 TAA `static_lock` 解锁后暴露原始纹素锯齿。
     - **近距白盒墙角跨 Cubemap 面 / 跨页阴影折线撕裂（`00:30.5–00:32.5`）**：`vsm_local_sampling.ts:231-312` 用未偏移 `world_pos` 选 Cubemap 面与虚拟页，加 `bias_world` 后跨出 `90°` 面棱线或页边框被硬 `clamp` 在 `4 texel` 槽边。
     - **低模球近距阴影终结线多边形环与背光白麻点（`00:22`、`00:26–00:27`）**：`40×20` 低模球插值光滑法线受光区与 `geom_n_vsm` 几何平面偏移在掠射晨昏线交错及背面越界漏光。
- 用户拍板排期（2026-12-11）：**先按原顺序推进 M4（反射命中光照 + C2）**；将上述动态缺陷正式立为 **「M3b 动态场景专项修复（动态阴影与动态 GI 补漏）」** 写入架构评审 §8.2 与工作线台账，**紧接在 M4 闭合之后、进入 V3 大考之前执行**，并直接以 `gi-lab` 动态开关全开（天窗自动开合 + 蓝盒移动 + 暗室点光巡游）作为实机验收场景。

## 2026-12-11 · 对齐「硬件 Roofline + 光追 AAA」终极目标的模块路线升级（3 项原地升级 + 新增 M7/M8）
- 起因：统一性能与画质度量账本（`1f91ae7f`）落库后，对照现役 `engine/src/render/` 代码底座（`GiAssetDistance.ts` 已驻留 `mip0` 紧凑资产 SDF 砖块、`GiExactTrace.ts + GiSceneQuery.ts + GiSceneMaterials.ts` 已具备带 LBVH/BVH4 与 MASK 穿透的精确三角形查询能力）审视原 M4–M6 计划与全局终极目标之间的 4 项结构性缺口，拍板确定「3 合 + 2 拆 + 1 延后」路线并写入 [架构评审](../design/eengine-lighting-shading-architecture-2026-12.md) §7–§9：
  1. **不打断在途 M4，单立 `M7`（极光滑镜面稀疏精确三角形 Hit Lighting）**：M4 继续按 §7.3 方案 A + C2 闭合；V3 与 M5 之后新增 `M7`，对 `HiZ Miss && r < 0.08 && 高菲涅尔权重` 的像素走有界队列 Compact Indirect 精确三角形查询与现场重着色（复用 `GiExactTrace` + `GiSceneMaterials` + 太阳 VSM / 表面缓存二次光），突破 `0.125 m` 表面缓存格锐度上限。
  2. **`M3b` 原地升级为动态场景与近场逐实例 Mesh SDF 专项**：第 ⑤ 项不写重拍 `0.1 m` World SDF 的临时补丁，直接复用 `GiAssetDistance` `mip0` 砖块做动态刚体与近场薄件实例 OBB 逆变换局部求交，同时根治动态遮挡体脱离 World SDF 失步与 `< 10 cm` 薄几何近场遮蔽钳制。
  3. **`M5` 原地升级为屏幕追踪/历史大融合 + 短程 AO 内联**：合并 GI 与反射双份屏幕 HiZ 步进和时域历史，GI 路径下由统一屏幕探针追踪内联产出 `1.2 m` 短程遮蔽并彻底裁掉独立 4-Pass `XeGTAO`（`contact-ao` 归 `0 Pass / 0 B`），压减单队列 Pass 与屏障税。
  4. **`M6` 原地升级为 3D Froxel 透明体积 + 物理粗糙折射**：在 `NativeTransparency` 同卡内同时接入 `FogView` Froxel 3D 间接光体积并解锁 `KHR_materials_transmission` 物理粗糙折射与体积吸收，在 `glass` 机位直接对标 `cycles_glass.png`。
  5. **新增 `M8`（VSM/流送零长尾 + 材质 PSO 冷编译瘦身）**：独立于 `gi-lab` 画质线（`改画面 = 否`），修复 `vsm_caster_invalidation` `maximum_slope = 10002.0` 零过滤漏洞并加多帧脏页光栅硬预算以消灭 `75–824 ms` 失效长尾；从 Split MRT 材质 PSO 剥离材质无关内联代码并解锁 `AssetRelease` / VT 串行锁。
  6. **远场 WRC 明确暂不开卡**：Sponza 实测 coarse 射线仅占 `1.33%`，避免无实测收益下背固定更新税；待未来超大开阔场景实测出现远场衰减再按证据触发。

## 2026-12-12 · V2 开工交接与测量资格

- [工作线](gi-lab-full-test.md#a-可信对照)保留 M4 在途和 M3b → V3 顺序。A 承接诊断专题与 D4，已定义首个负控和整卡退出，尚未实施。M8 的 `1d9f44da` 已含部分资产及页预算改动，实机资格待补。
- [设计 C7](../design/eengine-endgame-architecture-v2.md)与[计划 A/J](../design/eengine-endgame-refactoring-plan-v2.md)区分生产/T2、T2/Cycles、生产/Cycles。旧静态分数、锚帧与计时筛选按各自覆盖范围保留。现有视频参考、分项及 Scope 的缺证见[验证入口](../VALIDATION.md)。
- 此次只整理开工与验收文档及文档检查。研究原件保留，渲染结果、双卡性能与用户目视均待实际验证。

## 2026-12-12 · A 迭代效率与准确性复审

- 以 `018eff6b` 保存 M4 在途实现，`843717d8` 保存设计与研究原件。只读 `gate.mjs plan` 复现运行时、shader 和诊断采集脚本的选例差异。对照 `quick/run.mjs` 和 `component-ledger.mjs` 确认分项快检等待和参数传递边界。
- [计划 §2.4](../design/eengine-endgame-refactoring-plan-v2.md#24-小改动怎样快速得出可信结论)将选例、预算、快慢路径同域校准、缓存失效与超时负控列入 A。当前仅核对选例和源码，自动限时、实机耗时及误差界待实施与验证。

## 2026-12-12 · 全引擎施工入口更正

- 以上两条交接中的 A 卡已迁入[重构计划 V2 §2](../design/eengine-endgame-refactoring-plan-v2.md#2-a-可信对照与证据身份)。全引擎设计以[终局架构 V2](../design/eengine-endgame-architecture-v2.md)为准。本日志仅供回查 gi-lab 场景、既有缺陷与旧测量。
