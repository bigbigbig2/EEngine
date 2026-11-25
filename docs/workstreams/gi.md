---
id: gi
state: current
verifies:
  files:
    - docs/design/eengine-gi-2026-11.md
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiWorld.ts
    - engine/src/render/gi/GiSdfWorld.ts
    - engine/src/render/gi/GiSdfClipmap.ts
    - engine/src/render/gi/GiScreen.ts
    - engine/src/shaders/gi/gi_sdf_compose.ts
    - engine/src/shaders/gi/gi_trace.ts
    - engine/src/shaders/gi/gi_screen.ts
    - engine/tests/oracle/gi-world-gpu.mjs
    - engine/tests/oracle/gi-world-trace-gpu.mjs
    - engine/tests/oracle/gi-screen-equivalence-gpu.mjs
    - engine/tests/oracle/gi-sdf-world-gpu.mjs
---

# GI 工作线（P0–P4）

## 状态（2026-11-25）

- **进度**：P0 ✅、P1 ✅（已跑闭合）、P2-1a / 1b / 1c ✅、P2-2 ✅；**P2-3 已提交（`8eb04322`），但没有验证**。之后的提交只有目录拉平（`83ae3b7f`）、shader 分目录（`612f48a4`）和文档修正（`bed9252f`），不改 GI 行为。
- **审评（2026-11-25）**：R1 已提交 `d63bac6c`；R2 收尾 `7551ee15`；equivalence 快照按 R1 重冻结 `6b5e7c9c`。
- **GPU oracle（2026-11-25，本机 nvidia turing，Chrome 158）**：`gi-sdf-world` ✅（654 brick 上传、35 常驻）；`gi-world` ✅（readyFrame 4，maxNearError 0.205，traceHits 256，各向异性 unsafe 0/262656）；`gi-world-trace` ✅（4096/4096 一致，hits 1317，exhausted 0，fallbacks 91，maxBehind 0）；`gi-screen-equivalence` ✅ exact（快照 R1；worldUnlit 0.361、screenRadiance 0.271、worldHit 0.139、environmentMiss 0.230、worldNearest 0）；`gi-screen` ✅（worldReady，frameDispatches 16，capacityFailure null）；`sssr-production` / `sssr-phase12-production` ❌ `HDR replacement 1188/0: 0.277 > 1.2e-4`，回退 R1 的 GI 源码后同样失败，不是 R1 引入，原因待查（SSSR 能量断言，不在 GI 范围）。
- **test:node**：清单外 63 项，均非 GI：本机环境（cooker 写 TEMP 失败 42、g++ 8.1 无 c++20 11、ffmpeg 缺 2 等）和 3 个测试文件导入已不存在的导出（native-material-bindings、native-visibility、geometry-product-workload）。
- **没跑的检查**：P2 闭合；P2-3 之后的世界端性能基线。
- **N1（2026-11-25）**：`GiV3*` 已改名为 `GiWorld*` / `GiClipmap*`，测试与 oracle 改为 `gi-world` / `gi-world-trace` / `gi-screen(-shaders)` / `gi-clipmap-window`，纯改名，GI oracle 全绿。
- **R3（2026-11-25）**：S3–S6 与 T2/T3/W3 已提交，S2/W4 按决策记录维持现状；7 个 GI oracle 全过；equivalence 不再逐位一致但在门槛内（classMismatch 0.0014 < 0.002，来自 S3），快照未重冻。
- **3f（2026-11-25，`905de72d`）**：.local 事故后只重 cook Sponza，release 46 个 product 全带 SDF（productsWithoutSdf 0）。世界端不常驻的根因不是 cook，而是空闲 GPU 实例槽（Active 清零、affine 为 0）进入 SDF 实例收集，触发 `GI SDF instance transform is singular`；改为跳过非 Active 槽。修后 residentBricks 51447，worldHit 0.077、worldUnlit 0.367。GI oracle 9 项：7 过（equivalence exact，未重冻）；`gi-sun-bounce` 仍 20 项失败（R/B 31.09 vs 21.02，与世界端无关，未修）；`gi-screen` 新失败「turn converges within 8 frames」（实测 15 帧，修前该 oracle 直接抛 singular，属世界端上线后暴露）。test:node 68 项失败，均非 GI。
- **c5a–c6 结论（2026-11-25）**：成本全在 242 world_resolve 的 `gi_world_trace_from_surface`；步数均值 10.87、P50 6、P95 38，采样 1.05/步，重启 0.27/射线 ⇒ 主因是长尾 warp 发散与 8 角随机读，不是重复采样。47891d6d 压缩队列+间接 dispatch：arcade 242 P50 19.1–19.9→12.9–13.2 ms。c6 交替核实转身收敛：47891d6d^ f8 0.40–0.61 / f15 0.25–0.40 / floor 0.044–0.051，HEAD f8 0.55–0.58 / f15 0.34–0.37 / floor 0.042–0.056，范围重叠，非可确认回归。「最长重建 2370 ms」是 `GiWorld` 的 `maxPrepareMs`（异步 `sdf.prepare` 墙钟），不是帧时长；同次走动最长帧 56–84 ms。
- **P2 按现状收（用户决定）**：性能未达预算（见步骤表 P2 闭合行与性能页 c6）；画质 `gi-sun-bounce` 20 项、`gi-screen` 转身 8 帧收敛记为**等 P3**，断言与门槛不改。
- **P3 开工（2026-11-25）**：设计已并入[设计](../design/eengine-gi-2026-11.md)「P3」一章（用户拍板，见决策记录）；P3-S1 表面缓存数据通路进行中。cooker 源码：`engine/tools/asset-core/src/geometry/MeshSdf.cpp`、`MeshSdfMask.cpp`、`src/package/OegPackWriter.cpp`（`BuildMeshSdfSection`）、Web `engine/tools/web-geometry-cooker/src/WebGeometryCookerAbi.cpp`；S1 不改。
- **下一步**：P3-S1；Bistro 闭合待重建资产。
- **已知代价**：屏幕外没见过的表面没有间接光（`worldUnlit` 写 0，开放问题 S1），P2 的太阳项预期低于 P1，不算回归。
- **c5j-1（2026-11-25）**：direct-only 捕获（Native Surface 第 5 个存储纹理 binding 10，按 maxStorageTexturesPerShaderStage ≥ 5 门控，1650 Ti/Chrome 158 实测 8）实现后变差，已回滚，补丁存 tmp：红墙 E 0.348→0.301、地面 R/B 31.0→29.1（参考 21.0）、gallery 太阳项全降（0.42/0.32/0.60→0.06/0.23/0.25）、arcade 失败 4→5；gi-screen f8 0.551→0.527、floor 0.0398→0.0420、收敛仍 null；toggle/light-change/equivalence 过。结论：缺的是 worldUnlit 与多次反弹，不是重复相乘。

## 目标与验收

目标与预算以[设计](../design/eengine-gi-2026-11.md)的「期望行为」为准：1650 Ti、1080p、0.75 + FSR3 下 GI 合计 ≤ 3.5 ms，开 / 关 FPS 比 ≥ 0.85。

| 步骤 | 验收 |
| --- | --- |
| P0 | GI 着色器能编译，模块检查通过 |
| P1 | 一次 Sponza 闭合，单独看清 P1 的性能和太阳项 / 天空项变化 |
| P2 | 世界端 GPU ≤ 0.5 ms、世界续追约 0.8 ms、Bistro 走动没有整份重建造成的卡顿、天空项不比 P1 差、旧体素链删净；太阳项下降不算回归 |
| P3 | 命中点有表面数据和世界辐射度缓存；直接光照采样 VSM；`worldUnlit` 消失 |
| P4 | 屏幕端 13 + 1 个 pass 降到 6–7 个；W1、R3、W8 侧缓存、V1 / V2、V4 逐条复评 |

## 当前设计

[GI 设计：网格 SDF 世界 + 屏幕 probe](../design/eengine-gi-2026-11.md)。

## 步骤

| 步骤 | 内容 | 验收口径 | 状态 |
| --- | --- | --- | --- |
| P0 | 修好 U1 半成品导致的着色器编译失败 | check:quick | ✅ `48ea3af3` |
| P1a（U1） | 屏幕命中读上一帧 HDR | gi-screen-equivalence | ✅ `48ea3af3` |
| P1b | 屏幕步进按 HZB 走全屏；被拒的命中交给世界端；删修补逻辑 | 同上 | ✅ |
| P1 闭合 | 一次 Sponza 加载 | 性能基线 2.2m | ✅ 2026-11-23 |
| P2-1a | 离线网格 SDF 生成，SDF 段写包、读包 | MeshSdfTest | ✅ `6f2e146e` |
| P2-1b | MASK 沿覆盖率轮廓切开 | 合同测试 | ✅ `83964040` |
| P2-1c | Web cooker 产出 SDF（ABI 12） | 离线与 Web 字节一致 | ✅ `83705d8d` |
| P2-2 | 网格 SDF 上 GPU（图集、查找表、实例网格） | gi-sdf-world | ✅ `4eb771d7` |
| P2-3 | clipmap 合成、sphere tracing、命中光照；切换并删除体素链与 GI 材质投影 | 设计「最小验证证据」 | 已提交 `8eb04322`；test:node 与 GPU oracle 没跑 |
| R1 审评修复批次 | L1 容量错误 → GI inactive；W1 保守量 0.866v；T1 最粗层待合成 → EXHAUSTED；O1 修 `sssr-production-gpu` 里的 `surfelGiEvidence` | 超过 `maxInstances` 的场景不抛错、`gi.active` = false 并带原因；薄板 0.3v 不穿透；封闭房间冷启动天空可见度为 0；sssr oracle 能跑 | ✅ `d63bac6c`；GI oracle 全过，equivalence 快照重冻结 `6b5e7c9c`；sssr oracle 能跑但 HDR 断言失败（R1 之前就有） |
| R2 退休链清理 | 删 `world_ray_geometry.ts`、`WorldRayBindings.ts`、`GpuNativeMaterialScene` 的废字段；`WorldRayAbi` 改名；修 4 处过时注释（AS、voxel fallback、GI voxel source、SCGI） | rg 0 命中；check:quick、frame-program 契约 | ✅ `d63bac6c` + `7551ee15`（改名 `gpu/GeometryQueryInstanceAbi.ts`）；engine/ 内 0 命中，docs/ 只剩退休记录与历史文件清单 |
| R3 屏幕 / 追踪待修项 | S2 重投影改为 2×2 取深度最接近者，或改注释；S3 visibility 的 g/b/a 复用深度匹配坐标；S4 厚度阈值移入 Settings / ABI；S5 非有限样本剔除、pdf 下限；S6 去掉每帧两处分配；T2 粗层命中阈值与降层（a6aa7cfe 完成）；T3 续追 +1 级（d3ff4d1b 完成）；W3 √ 下界证明或改 max（ddaecf3f 证明保留，剪切单实例 oracle 未补）；W4 网格截断时的保守性（核实：超 maxGridEntries 整体抛容量错误→GI inactive，不截断，已有契约测试） | 每项一条：gi-screen-equivalence 射线不变或类别占比变化可解释；W3 剪切单实例 oracle 不高估；T2 狭缝 hit.t 对解析值 | 屏幕端 ✅：S2 保持单点（决策）、S3 `44a480e5`+`6404b8f6`、S4 `00f53044`、S5 `450f1be9`、S6 `e6c41a4b`；追踪 ✅：T2 `a6aa7cfe`、T3 `d3ff4d1b`、W3 保留 √ `ddaecf3f`、W4 不截断；遗留测试已补：W3 剪切 `418fb504`、T2/T3 狭缝+续追 `fc24f9d4`（暴露续追封缝，修 `0bd9a47a`）；W4 渲染器级恢复契约未补（布局层 RangeError 已覆盖）；修复后 gi-screen-equivalence classMismatch 0.0034 > 0.002，快照待按流程重冻 |
| P2 闭合 | Sponza + Bistro，对比 P1 闭合 | 设计「最小验证证据」的闭合口径；记录 `worldUnlit` 占比 | 按现状收（c6，HEAD，3 次冷启动，无探针无计数）：GI P50 13.2–13.4 ms（905de72d 19.6）、帧 GPU P95 30.8–31.3（37.3）；242 world_resolve P50/P95 arcade 12.9–13.1/14.8–14.9、atrium 32.4–32.5/35.8–36.4 ms；walk GI 合计 arcade 16.2–16.4、atrium 35.9–36.2 ms ❌预算 3.5（差 4.6×/10×）；走动开/关 FPS arcade 0.49–0.50、atrium 0.36–0.37 ❌0.85；worldUnlit 0.365–0.367；静态 CV 0.110、flicker 0.339–0.341 ❌；天空审计退役。上次「world 0.026 ms」是把 worldMs（228–231 合成）误读成 world_resolve，已更正。画质两项（gi-sun-bounce 20 项、gi-screen 转身 8 帧收敛）等 P3。Bistro 未跑（资产丢失，不重建） |
| N1 GiV3 改名 | `GiV3*` → `GiWorld*` / `GiClipmap*`，`GiClipmapWindowPlan` 同时改名，owner 标签与 5 个测试文件名一起改，不留别名 | check:quick、gi oracle 全套 | ✅ 2026-11-25 单独提交；check:quick、GI 契约单测、gi-screen-shaders / gi-sdf-world / gi-world / gi-world-trace / gi-screen-equivalence / gi-screen / gi-toggle 全部通过 |
| P3-S1 | 表面缓存数据通路：`GiSurfaceCache` owner（图集分配器 + 单测、默认档、字节上限 / inactive）、实例卡片表、运行时从 SDF 推导轴向卡片并按 brick 簇切分（≤ 4 m，每产品 ≤ 64 卡，不改 cooker）、pump 内准入 / 驱逐、卡片材质捕获 pass（含 MASK）、类别加 worldCard / worldCacheFallback（暂不产出）；不接入着色 | 分配器单测；gi-surface-cache；check:quick；equivalence / toggle / light-change / world / world-trace 不变；Sponza 卡片数 / 覆盖率 / 字节、GI P50 增量入证据 | 进行中 |
| P3-S2 | 卡片直接光（VSM 优先 + SDF 阴影兜底）；world_resolve HIT 走 命中点→实例→卡片 与世界缓存回退；删 worldHit 重投影 | worldUnlit ≤ 0.01；gi-offscreen-wall、gi-card-lookup；红墙 E 上升、R/B 回落 | 未开始 |
| P3-S3 | 多次反弹（card_to_cache、β 阻尼）+ 更新调度（优先级、texel 预算、indirect、光照事件、换档重捕获） | gi-sun-bounce 20 项；gi-bounce-convergence；转身 8 帧收敛；toggle / light-change 不退化 | 未开始 |
| P3-S4 | 卡片描述离线化（ABI 13，离线 / Web 字节一致）；世界射线截短读缓存（D3）；brick 主导实例；dispatch 合并；Sponza 闭合、equivalence 重冻 | MeshSdfTest 同类测试；242 降 ≥ 2×；GI 合计不差于 c6；设计 P3 验收全表 | 未开始 |
| P4 | 屏幕端 pass 合并（目标约 7 个）与补丁复评 | `frameDispatches` 下降、equivalence 不变 | 未开始 |

每步完成：跑 [VALIDATION](../VALIDATION.md) 规定的模块检查，改本页「状态」，日志追加一条。

## 决策记录

旧工作线的逐条决策（2026-11-23 至 2026-11-24）原文保留在[旧工作线](../history/workstreams/gi-rework.md#决策记录)，结论已并入设计。

- 2026-11-23：采用 P0–P4 改造方案；P2 完成前不给体素路径做新返工（B1 / B3 / C 停止）。
- 2026-11-23：重投影只用上一帧相机，不用运动矢量（用户同意保留）。
- 2026-11-23：radiance history 半分辨率 `rgba16float`；截断阈值为 2 × 太阳辐照度亮度 / π，没有太阳时不截断。
- 2026-11-23：重投影深度容差 0.1 m + 3%；屏幕步数上限 64，`screenDistance` = 200 m。
- 2026-11-24：P2 只换几何表示；世界命中点只读上一帧画面，失败为 0，P3 替换（用户选甲）。
- 2026-11-25：N1 新名（用户授权代为决定）：`GiV3Abi`→`GiWorldAbi`（`GI_WORLD_ABI`），`GiV3Settings`→`GiWorldSettings`（`GI_WORLD_DEFAULTS` / `giWorldSettings`），`GiV3Math`→`GiClipmapMath`（`giClipmapWrapCoordinate` / `giClipmapBrickOrigin`），`GiWorldResidencyPlan`→`GiClipmapWindowPlan`；owner 标签 `GI V3/*`→`GI/*`（`GI/screen probes` 已描述内容，`GI/` 前缀与 `GI/sdf`、`GI/clipmap` 一致）；oracle `gi-v3-world/trace/screen(-shaders)`→`gi-world` / `gi-world-trace` / `gi-screen` / `gi-screen-shaders`。理由：均无现有符号冲突；`gi-world-trace` 而非 `gi-trace` 以标明世界端。
- 2026-11-24：clipmap 密集存储、合成不用原子；h = 0.1 m，三级 mip；无符号 r8。
- 2026-11-24：MASK 按材质 `alphaCutoff` 切开三角形；Web cooker 同步产出 SDF；只支持刚体，蒙皮不在 P2。
- 2026-11-24：SDF 段在 OEGPACK 头 272 / 280，由 6.0 写包器写，7.0 沿用。
- 2026-11-24：h 按资产最大实例缩放换算（0.1 m ÷ 最大缩放）；`productId` 不含 SDF。
- 2026-11-24（P2-3）：实例网格盒体外扩一个 brick，代替 JFA 距离传播；是否还需要传播看 P2 闭合。
- 2026-11-24（P2-3）：非均匀缩放取 max(√(out² + (near·σmin)²), 到实例包围盒的距离)；梯度支撑平面放弃。
- 2026-11-24（P2-3）：世界命中的退路试过砖缓存入射辐射度和砖缓存辐照度两种，都放弃。
- 2026-11-24（P2-3）：删除原生 GI 材质投影；世界光照只剩 `cache_resolve`。
- 2026-11-25：GI 文档合并为一份设计 + 本工作线；旧文档移入 `docs/history/`。
- 2026-11-25（审评）：W1 追踪保守量从 0.5v 改为 0.866v（三线性插值的高估上界 √3/2·v）。
- 2026-11-25（审评）：T1 最粗层待合成时射线终止并返回 EXHAUSTED，不再以半个 brick 盲步前进。
- 2026-11-25（审评）：L1 后台规划的容量错误改为 GI inactive（证据中带原因），不让整帧失败；非容量错误照旧上抛。
- 2026-11-25（审评）：S1 离屏写 0 先保留，作为 P3 前的开放问题；改动前先在 P2 闭合中量 `worldUnlit` 的占比。
- 2026-11-25（审评）：P1 无符号场撑不起 P3 命中点着色；P3 设计先在"扩展 brick 格式"和"独立表面缓存"之间做选择。
- 2026-11-25（审评）：退休链残留（WorldRay 孤儿文件、废字段、过时注释）一次删除，不留到 P4。
- 2026-11-25（审评）：审评稿不入库，结论并入设计与本页后删除。
- 2026-11-25（R3 追踪，用户授权代为决定）：T2 在 d < 2v 且更细层已合成时逐级降回细层，命中只在最细可用层确认；T3 续追改为 +1 级；W3 √ 组合经证明保留（q 为凸盒投影、表面在盒内 ⇒ 钝角，|p−s|² ≥ out² + |q−s|²，σmin 对两项都成立；审评反例中 d(q) ≤ |q−s|，不高估）；W4 网格超容量仍整体报容量错误（不截断）。理由：稳定优先，不让粗层封缝或高估距离。影响：步数小幅增加，hits 以 gi-world-trace 前后数字记录。
- 2026-11-25（R3 屏幕，用户授权代为决定）：S2 保持单点读取（只改注释，算法不变）。理由：radiance history 只存 rgb + 线性深度，没有法线，2×2 取最近深度加法线检查要扩 capture ABI（多一张法线纹理或打包），每个屏幕命中多 3 次 load，而拒绝的命中照样走世界端，不会出错；稳定优先，等 P4 合并 pass 时和 F2-2 一起评估。S5 的 pdf 下限定为 36·pdf ≥ 0.5：probe_setup 恒混入一半均匀分布，所以这是真实下界（权重 ≤ 2）。S4 厚度属固定算法常量，放在 gi_screen.ts 的 GI_SCREEN_HIT_THICKNESS，不进用户设置。影响：S2 没有画质变化；S5 只在出现非有限样本时改变结果。
- 2026-11-25（R3 遗留测试，用户授权代为决定）：新增狭缝 oracle 暴露 T2/T3 组合缺陷——续追从 hit.level+1 起步时降层下限是 first_level，命中在粗层确认，3 个最细 v 的缝被 level 1 的 d < v 全部封死（512/512 射线在 t≈2.4 命中，真值 ≈4.8）。改为降层下限恒为 level 0（与 T2"命中只在最细可用层确认"一致）。理由：稳定优先，续追不应重新引入 T2 修掉的封缝。影响：续追射线近表面多几次细层采样。

- 2026-11-25（3f，用户授权代为决定）：SDF 实例收集跳过非 Active 槽；`examples/integrated/sponza/prepare.mjs` 在 AVIF 编码器构建记录缺失时记为 null（只作来源记录，BC cook 不用）。理由：空闲槽不是场景实例；后者是非 GI 接线的最小改动，让事故后的 Sponza cook 能跑。
- 2026-11-25（P3-S1，用户授权代为决定）：卡片 emissive 图集用 rgba8，2048² 档三张图集约 32 MiB。理由：gi-screen 有 120 MiB world+screen 显存断言，rgba16f 时约 66 MiB 会超出；不改门槛。
- 2026-11-25（P3-S1，用户决定）：扩展材质发布，为不透明和 MASK 材质输出捕获路由（结构照 NativeTransparentRoute），卡片捕获用完整材质求值。B1 选 c：S1 接受合并 selection 后每卡重复绘制全集的代价，靠每帧 texel 预算限制卡数并实测 GPU 时间，按卡分区留到后续。B3：alphaHash 的 MASK 材质在卡片上改用固定 cutoff（卡片需要稳定平均色，hash 噪点有害）。B2：无捕获路由时 captureDirectory 为 null，不借用 rasterDirectory。

## P3 设计输入（c6 汇总）

- **worldUnlit**：Sponza 闭合占 0.365–0.367（146880 射线/帧），来源 world_resolve 命中点落在上一帧视野外写 0；equivalence 场景 0.361。
- **sun-bounce 差距**：9715c32a（体素）红墙 E 0.998、R/B 1.547；P2 红墙 E 0.348、R/B 3.89，地面 R/B 31.0（参考 21.0）。能量缺口（worldUnlit 0 + 无多次反弹）与红色重复相乘（screenRadiance/worldHit 读含 GI 的全 HDR）。
- **direct-only 对照（c5j-1，已回滚）**：红墙 E 0.348→0.301、地面 R/B 31.0→29.1、gallery 太阳 0.42/0.32/0.60→0.06/0.23/0.25；gi-screen f8 0.551→0.527。结论：缺的是离屏表面数据与反弹，不是重复相乘。brick cache 代 worldUnlit：红墙 E 0.377（c5i），也不是修复。
- **世界追踪成本结构**：242 world_resolve 占 GI 合计约 80%（arcade 12.9–13.1 / 16.2–16.4 ms，atrium 32.4 / 35.9–36.2 ms）；约 7.6 万射线进入世界追踪，步数均值 10.87 / P95 38，采样 1.05/步，重启 0.27/射线；单步上限 1 仍 4.7 ms ⇒ 成本在每步 8 角随机读与长尾发散。预算差距：GI 合计 ≤3.5 ms 对实测 16–36 ms（4.6–10×）；开/关 FPS 0.85 对 0.49 / 0.37。P3 需要把世界射线数或每射线成本降一个数量级（例如命中点表面缓存/辐射度缓存替代逐射线长追踪）。

## 待验证问题

- P2-3 的 GPU 正确性：合成距离不高估、trace 与 equivalence 的覆盖门槛（世界端射线 ≥ 0.1，其中重投影命中 ≥ 0.02）。关闭条件：oracle 通过。
- ~~0.866v 带来的步数增幅；步数用完的比例（`worldCached` / `worldNearest`）~~ 已关（c5d-1/c6）：步数均值 10.87、P50 6、P95 38；worldCached / worldNearest ≈ 0（146880 中 ≤ 3 条）。
- 合成 pass 没有逐行审过：barrier 与行键写入顺序、64 位签名碰撞、commit / revert。关闭条件：读代码 + 合成 oracle。
- `lastFence` 是否覆盖本帧尚未提交的 GI 命令（关闭 GI、`WorldRenderState.destroy`）。关闭条件：读赋值处并补测试。
- ~~相机 cut 时 `resetHistory` 从哪里来~~ 已关（c5 系列读 `RendererCore`）；GeometryQuery* 消费方仍待读。
- ~~`worldUnlit` 来源~~ 已关：`gi_screen.ts` world_resolve 对命中点落在上一帧视野外的射线写 0（P2 设计「失败为 0」），Sponza 占 0.365–0.367。
- `screen_work` 实际分配的尺寸是否 ≥ 1 + 射线数 + 缓存槽数。关闭条件：读 `GiScreen` 分配处。
- 生命周期分支没有测试：L1、设备丢失后重建、`releaseWorldGi`、释放 primary View 后的接管（L4）、resize 后 screen 退役。关闭条件：GiRenderer 的 Node 契约测试（mock device）。
- Cost Card 中"待测"各项，以及 `docs/performance/gi.md` 缺 P2-3 之后的世界端基线。关闭条件：P2 闭合。
- P4 合并的依赖（filter / denoise 的邻域依赖能否合并）。关闭条件：P4 设计。
- Bistro 的图集容量与上传预算；Web SDF 在主线程按解码态常驻（Sponza 约 25 MiB），没有单独预算。
- pthread wasm 在浏览器内的 SDF 计时；Pine 的 cook 时间与段大小（冻结源不在本机）。
- Web 端覆盖率图像中 alpha 为 0 处的 RGB 不可观测，依赖 RGB 的 alpha 程序会与离线结果不同。
- P1 遗留，P2 闭合时复查：天空项略降、pan 闪烁 p95 升 18%、屏幕命中射线能量偏低、截断系数只在 Sponza 看过、深度容差没有标定。
- 外部对比（Brixelizer / Lumen / DDGI / SDFGI）在审评中没有做，留给 P3 设计。

- 2026-11-25（c6，用户决定）：按现状收 P2。`gi-sun-bounce` 20 项失败与 `gi-screen` 转身 8 帧内收敛记为「等 P3」，原因：worldUnlit 存 0（命中点落在旧视野外）与缺多次反弹（P2-3 删 GI 材质投影后命中点无反照率×直接光）；不改断言、不降门槛。P2 只把性能做完并如实记录差距；P3 另行设计。
- 2026-11-25（P3，用户决定）：采用独立表面缓存（Lumen 式卡片）+ 复用 brick 辐射度缓存做世界缓存。D1 离线卡片描述 + 运行时 GPU 材质捕获（S1 运行时生成，S4 离线化）；D2 卡片太阳阴影 VSM 优先、页不常驻时 SDF 阴影射线兜底；D3 世界射线截短读缓存放到 S4；D4 删除 worldHit 屏幕重投影；按 SDF brick 簇切分卡片（大合并网格，每簇 ≤ 4 m，每产品 ≤ 64 卡）提前到 S1，运行时从 SDF 推导、不改 cooker，S4 只做离线化与性能。性能非硬指标，GI 合计不明显差于 c6（arcade ~16 / atrium ~36 ms）。计划 4 大步 S1–S4，不再拆细。
- 2026-11-25（c5j，用户授权代为决定）：direct-only 捕获采用方案 1（授权改 NativeSurface.ts / FrameProgramLowering.ts，第 5 个存储纹理按设备上限门控、不足退回完整 HDR）；实测变差，按规则回滚不提交。
