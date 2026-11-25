---
id: history/gi-m0-m4-log
state: history
---

# GI 施工日志

**旧方案日志，已封存。** 当时的状态和决策见[旧工作线](gi-m0-m4.md)，实测见[性能基线](../../performance/gi.md)。更早的逐步记录见[旧施工日志](gi-rework-log.md)。

## 2026-11-25 文档合并

- 「GI 改造方案」与「GI P2 实施设计」合并为 [GI 设计](../design/eengine-gi-2026-11.md)；旧方案、P2 设计、`gi-rework` 工作线两页移入 `docs/history/`，标 `state: history`。
- 新设计按源码 `8eb04322` 重写：模块边界、完整数据路径与生命周期、方案比较（含 P2-3 放弃的回退和梯度支撑平面）、Cost Card、来源映射。
- 来源账本 GI 一节、Shading domain、文档入口与源码注释里的旧引用改指新文档。
- 只改文档和注释，没改代码。检查：`npm run check:quick`。

## 2026-11-25 GI 审评与文档整理

- 审评分三块（屏幕端、世界端、架构 / 生命周期），结论并入 [GI 设计](../design/eengine-gi-2026-11.md)（追踪保守量、容量超限、开放问题 S1 / P1 / W3 / N1 / L2、退休链残留）和工作线的步骤 R1–R3、N1 与决策记录；审评稿从未提交，已删除。
- 设计按审评修复后的行为写（L1 inactive、W1 0.866v、T1 EXHAUSTED）。修复由另一个代理在工作树中修改，本条记录时没有提交。
- Shading domain：补上 `contactOcclusion`，`GiWorldResidencyPlan` 改写为 clipmap 窗口，删除过时的 GI 材质目录陷阱。
- 只改文档。没跑：test:node、全部 GPU oracle、P2 闭合。

## 2026-11-25 R1/R2 验证与收尾

- R2 收尾：`WorldRayAbi` → `gpu/GeometryQueryInstanceAbi.ts`（`7551ee15`），不留别名；engine/ 内 WorldRay 0 命中。
- GPU oracle：gi-sdf-world、gi-v3-world、gi-v3-trace、gi-v3-screen 通过；gi-screen-equivalence 旧快照 mismatch 0.0071（回退 R1 的 gi_trace 后 exact），按规则重冻结为 R1（`6b5e7c9c`），新快照 exact，门槛未改。
- sssr-production / phase12：HDR replacement 断言失败（0.277 > 1.2e-4），回退 R1 的 GI 源码后同样失败，非 R1 引入，未修。
- test:node：清单外 63 项，全部为本机环境或非 GI 的过时导入，GI 测试无新失败。
- 没跑：P2 闭合（加载 Sponza / Bistro，归入里程碑）。

## 2026-11-25 N1 GiV3 改名

- `GiV3Abi/Math/Settings`、`GiWorldResidencyPlan` → `GiWorldAbi` / `GiClipmapMath` / `GiWorldSettings` / `GiClipmapWindowPlan`；owner 标签 `GI V3/*` → `GI/*`；4 个测试文件 git mv（`gi-world-gpu`、`gi-world-trace-gpu`、`gi-screen-gpu`、`gi-clipmap-window.test`），registry / VALIDATION / 设计文档同步，不留别名。
- 检查：check:quick PASS；GI 契约单测 16/16；GPU oracle gi-screen-shaders、gi-sdf-world、gi-world、gi-world-trace、gi-screen-equivalence（exact）、gi-screen、gi-toggle 全部通过，数值与改名前一致。
- 没跑：完整 test:node、sssr-*（既存失败，非 GI）、P2 闭合。

- 2026-11-25（R3 追踪）：T2 近表面降层，gi-world-trace hits 1317→1314、exhausted 0、fallbacks 91→101、maxHitDistance 门槛 1.9→1.1；T3 续追 +1 级；W3 √ 下界证明保留；W4 确认不截断。7 个 GI oracle 全 PASS，equivalence 类别失配 0.137%。

- 2026-11-25（R3 屏幕）：S6 `e6c41a4b` 去掉 writeFrame/encodeCapture 每帧分配；S3 `44a480e5` visibility g/b/a 复用深度匹配 texel（`6404b8f6` 同步契约测试期望）；S4 `00f53044` 厚度阈值移入 `GI_SCREEN_HIT_THICKNESS`；S5 `450f1be9` 非有限样本权重置 0 并按有效样本数归一化，pdf 下限 36·pdf ≥ 0.5；S2 保持单点（决策记录）。7 个 GI oracle 全 PASS；equivalence 从 exact 变为门槛内（classMismatch 0.0014 < 0.002，来自 S3），类别 worldUnlit 0.361→0.359、screenRadiance 0.271→0.270、worldHit 0.139→0.139、environmentMiss 0.230→0.231，快照未重冻。

- 2026-11-25 R3 遗留测试：gi-world 加剪切+diag(3,1,0.5)+旋转单实例，110808 体素 0 高估，近表面最大低估 1.058 m（418fb504）。gi-world-trace 加 3v 狭缝：96 步 512/512 命中、0 封缝、最大 1.024 v；24 步续追前 100% exhausted、后 0%、平均 39.4 步（fc24f9d4）。狭缝暴露续追降层下限 first_level 封缝（512/512 在 t≈2.4 命中），改为 level 0（0bd9a47a）。副作用：gi-screen-equivalence classMismatch 0.0034 > 0.002 待重冻快照；gi-sun-bounce 修复前即失败（20 项）。test:node 1054/178，无 GI 失败。

- 2026-11-25（gi-c4c）：闭合脚本补射线直方图、frameDispatches、SDF 上传、GI 关闭走动（6bb8ea47）。Sponza 第二轮（HEAD 6bb8ea47）：GI P50 7.12，scope 242=world_resolve 4.36 ms（89 229 pending 射线 × ≤48 步）；直方图 screenRadiance 39.3% / environmentMiss 60.8% / 世界类 0；residentBricks 0、上传 0 —— 世界 SDF 未驻留，疑为天空回归根因；frameDispatches 16（公式）对实测 15 scope；开/关 FPS 0.67 / 0.46；走动 rebuilds 16/33 全 window、fullRebuilds 0。P2 未闭合。test:node 1056/178，无 GI 失败。

## 2026-11-25 3f：Sponza 重建与世界端接线

- 事故：上一块 `git worktree remove --force` 穿过 junction 删掉主仓库 .local/assets 与 .local/audit。重建范围：只重 cook Sponza，并 fetch extreme-web-asset 源（Spark kernel，只克隆不构建）；其他资产不重建。
- Sponza release 46 个 product 全带 SDF；世界端不常驻根因为空闲实例槽零 affine 触发 singular，修为跳过非 Active 槽（`905de72d`）。residentBricks 51447，worldHit 0.077。
- oracle：7/9 过；sun-bounce 20 项照旧失败（非世界端根因）；gi-screen 收敛 15 帧 > 8（修前直接抛错）。test:node 68 失败、无 GI。

## 2026-11-25 c5d-1：世界追踪步数计数

- 诊断计数缓冲（默认关）实测：均值 10.9 步、P95 38、1.05 采样/步、0.27 重启；根因修正为长尾发散 + 8 角读，非重复采样。

- 2026-11-25 c5f-1：miss 队列+间接 dispatch（47891d6d），242 P50 降、P95 升；oracle 同前。

- 2026-11-25（c5e/c5g/c5i 诊断，sun-bounce 回归）：9715c32a PASS（红墙 E .998、R/B 1.547）；8eb04322 起红墙 E .348、R/B 3.89，地面 R/B 31.0（参考 21.0），中间 6 提交 oracle 报 GI never live 无法二分。射线类别：worldUnlit 25.8% 存 0（gi_screen.ts world_resolve），screenRadiance/worldHit 读上一帧全辐射度（含 GI，R/B 7.5/6.5，9715 体素 2.4）→ 能量缺口 + 红色重复相乘。对照（c5i，c20400cd）：worldUnlit→brick cache 红墙 E .377 R/B 4.07、地面 R/B 31.1；捕获×0.5 红墙 E .162 R/B 3.38、地面 R/B 29.8。两者都不是修复。radiance_history 是 Native Surface 全 HDR（direct+GI），没有只含直接光的来源，命中点也没有反照率来源；直接光-only 对照与"cache×反照率"需要新数据（直接光捕获或反照率图集/表面卡片），未运行。615c652f 在 master 上。

- 2026-11-25 c5j-1：direct-only 捕获（binding 10，门控 ≥5，1650 Ti 上限 8）前→后：红墙 E 0.348→0.301、地面 R/B 31.0→29.1、gallery 太阳 0.42/0.32/0.60→0.06/0.23/0.25、arcade 失败 4→5、gi-screen f8 0.551→0.527 floor 0.0398→0.0420 收敛 null；toggle/light-change/equivalence 过。变差，已回滚（补丁 tmp/c5j-t1-direct-only.patch）。无探针。242/native surface P50/P95 未跑（画质先不过）。

- 2026-11-25 c6：P2 按现状收（用户决定）。收敛差异核实为波动；Sponza 闭合 GI P50 13.2–13.4 ms、walk GI 合计 arcade 16.2–16.4 / atrium 35.9–36.2 ms、开/关 FPS 0.49/0.37、worldUnlit 0.366，均未达预算；2370 ms 为异步规划墙钟非长帧；sun-bounce 与 gi-screen 转身收敛等 P3；gi.md 增 P3 设计输入。无探针无计数。任务 2/3 未做。

## 2026-11-25 文档：GI 改模块制，设计补全 M1–M4
- 旧工作线复制归档到 docs/history/workstreams/gi-p0-p3s1.md（新文件，非 git mv），删 verifies。
- 设计文档：删「P3」章与「分步（S1–S4）」「验收口径」「性能粗估」；目标架构改为写入侧现状 + M1–M4，补 owner 表、数据路径、生命周期 9 项、方案比较（含 c5i / c5j）、Cost Card、删除边界、验证证据、WebGPU 约束。
- 检查：check:quick 后台跑；没跑 GPU oracle（纯文档）。
