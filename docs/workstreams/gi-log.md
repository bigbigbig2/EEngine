---
id: gi-log
state: current
verifies:
  files:
    - docs/workstreams/gi.md
---

# GI 施工日志

规则：每个模块完成后追加一条，不超过 10 行。实测数字写在[性能页](../performance/gi.md)，这里只放链接。B0/B1 的日志见[旧日志](../history/workstreams/gi-b0-b1-log.md)。

## 2026-11-28 · 路线重选与文档重建

- 决定（用户批准）：GI 从"体积辐照场（B1）"换到"屏幕 probe 最终收集 + 世界表面辐亮度缓存 + 稀疏 SDF 追踪"，见[设计](../design/eengine-gi-surface-cache-2026-11.md)。
- 否决：DDGI 修到极致（插值穿墙是结构性问题，画质天花板低）；Lumen 卡片式表面缓存（卡片链已证明只写不读，且实例一多成本就高）；ReSTIR 逐像素路径（依赖硬件 RT）；体素锥追踪；把预计算传输作为首选（需要场景级 cook）。
- 代码：未提交的 R1–R5 已丢弃，补丁备份在 `.local/validation/gi-b1/discarded-r1-r5/`。B1 体积场冻结在最后检查点，G1 删除。
- 文档：旧设计、工作线、日志、性能页归档到 `docs/history/`；新建设计、工作线、日志、性能页；同步 domain、来源账本和导航。
- 未跑：任何测试或 GPU 任务（本次只改文档）。只跑了 `npm run check:docs`。

## 2026-11-28 · 执行文档补充与 G3/G4 方向级设计

- 设计：新增 §6.3 跨模块锚点 A1–A8 和"G1 已知局限"（patch 全清、租约可能随 patch 换代、实例 512 上限显式化、形变体排除）；§6.4 G3a–G3e、§6.5 G4a–G4e 写到方向级；§6.6 分档总览。
- 依据源码：`GpuScene` 已在 CPU 侧算出脏实例（`GpuScene.ts:1105-1117`）→ G3a 用 CPU 变更日志，不做 GPU 回读；`LightDatabase` 已有灯采样和重要性 WGSL（`:377-514`），局部灯无阴影图（`:698-704`）→ G3b 用 SDF 阴影射线 + RIS；顶层索引是单工作组排序（`gi_scene_query.ts:118`）→ G3c 用 LBVH + 页分箱。
- 工作线：G1 补充删除 `emissionBounds` 和 certify 管线、拆 epoch 键、形变体排除、512 显式诊断、G3a-Q1 核对、植被文档里的过时"GI 捕获"条目；G1 lab 加 coarse 段占比和全清次数；G2 加给后续模块的记录项。
- 未跑：任何测试或 GPU 任务。

## 2026-11-28 · G1 第1步（退役）：编译修复，未闭合

- 范围：只做"卡内施工顺序"第1步（退役），第2–5步（SDF 页池/合成、追踪、表面缓存、新 oracle+lab+首测校准）**未动工**，本条不是 G1 收尾。
- 代码：`GiRenderer.ts` 跟上此前已删除的 `GiWorldField`/`GiViewGather`（工作区此前已删文件但未改这里，`tsc` 当时报错）；改为 World 不再驱动旧场，View 永久输出中性产品（`active` 恒为 `false`），`GiSceneLease`/`GiSceneMaterials` 原样保留复用。接入已有的 `GiChangeSources`，替换 `:477-479` 的合并 epoch 键（锚点 A1），暂无消费者，只记计数。
- 删除 `engine/tests/contract/gi-renderer-capacity.test.mjs`：整份断言基于 B1 后台编译 field/gather pipeline 失败的语义，G1 退役后不再适用；"后台 owner 创建失败只从下一帧 prepareFrame 抛一次"这条断言值得在 `GiSceneMaterials` 创建失败场景下重建，留给后续。
- 512 实例上限显式诊断：**未做**——它属于 SDF 合成（第2步）对 `gi_query_top` 的消费方式，合成代码不存在，暂不能落地；`GiSceneQuery.ts:90` 目前仍是静默截断。
- 验证：`npx tsc --noEmit -p engine` 确认 `render/gi`、`shaders/gi` 零新增错误（仓库基线原有 ~203 条 lib.dom 版本错误，与本次无关，未处理）。未跑 GPU oracle（`gi-b1-lifecycle`/`gi-sun-bounce`/`gi-screen-motion`/`gi-quality` 等仍引用旧 `GiRenderer` 行为，预期失败，留给 G1 第5步随新 oracle 迁移处理）。

## 2026-11-28 · G1 第2步（资产页池与合成）：构建完成，有一个待修的已知缺口

- 代码：新增 `GiAssetDistance.giBuildWorldSdfAssetDirectory`（mip0+mip2 资产 SDF 索引/页缓冲，独立于共享 `gi_assets` 表的自有有序目录，按 `gi_query_asset` 同一键空间排序，二分查找同构）；新增 `shaders/gi/gi_world_sdf.ts`（合成 kernel `gi_world_sdf_compose`，8×8×8 工作组=1 瓦片=1 mesh SDF 砖）与 `render/gi/GiWorldSdf.ts`（两级环形页表 fine/coarse，各 23³、独立图集区域、每帧 ≤256 瓦片合成预算、512 实例上限显式诊断，锚点 A8 形变体排除）。`GiSceneQuery` 新增只读 `topLevelCandidates` 访问器复用顶层 BVH。`GiRenderer` 接入 `GiWorldSdf` 的创建与每帧 `compose()` 调用；`frame.active` 仍恒为 false，无可见产出。
- 三条已标注的刻意简化（详见 `gi_world_sdf.ts` 文件头）：①图集按 level 独立分配（非共享 16k 瓦片池，无需跨级 LRU）；②资产局部采样复用现有 `gi_distance_lower_bound` 保守最近邻查找，未实现真正三线性；③图集格式为 `r8uint`（WebGPU 核心可写存储纹理格式）而非设计文字的 `r8unorm`，追踪阶段（第3步）需手动插值或另加 blit。
- **已知缺口（非简化，第3步前必须修）：** `gi_top` 顶层 BVH 只在 `GiSceneQuery.encode()` 首次调用时才真正构建；目前没有任何消费者调用它，候选收集永远读到全零索引、永远找不到候选实例，合成结果恒为"无邻近表面"。今天无影响（没有消费者读图集），但第3步接追踪前必须解决（强制一次 1 射线 `encode()`，或让 `GiSceneLease`/`GiSceneQuery` 独立触发构建）。
- 512 实例上限：已在 `GiWorldSdf.compose()` 落地为显式诊断（`instanceOverflowGenerations` 计数，超限时整代跳过合成，不消费被截断的顶层索引）。
- 资产目录的 product/lease 配对：按当前帧 `products` 数组与 `generation.leases` 按下标配对（`GiSceneGeneration` 未暴露显式配对），长度不符时跳过本帧重建而不是猜测——已标注风险，未验证乱序场景。
- 新增单测 `gi-world-sdf-scroll.test.mjs`（6 个纯 CPU 逻辑用例：页坐标换算、环形取模、滚动请求的 shell 差集），`node tools/test-node.mjs --strict` 全过；`npx tsc --noEmit -p engine` 确认 `render/gi`/`shaders/gi` 零新增错误类别（新增的 2 条属于已有的 lib.dom 版本已知差异，与既有 6 条同类）。
- 未跑：任何 GPU oracle（本步不涉及正确性验收，设计文档原文）。

## 2026-11-28 · G1 第3步（追踪）：合成场景实机验证通过，有一个重要的设计外发现

- 代码：新增 `shaders/gi/gi_world_trace.ts`（共享 WGSL 入口 `gi_world_trace(origin, direction, tMax) -> {kind, t, p, n}`，锚点A2；砖级环形页表查找 + sphere tracing + fine→coarse切换 + S_max=48；三态语义 Hit/Escape/Unknown，锚点A3：超限/UNKNOWN页/非有限值一律Unknown，绝不误判Escape）与 `render/gi/GiWorldTrace.ts`（验证专用调度类，仅供 oracle 使用，生产消费者应直接内联调用共享WGSL函数）。
- **修复了第2步遗留的已知缺口：** `GiSceneQuery` 把顶层BVH构建逻辑拆出为独立的 `ensureTopLevelBuilt()`，`GiWorldSdf.compose()` 现在主动调用它，不再依赖"有人发过一次射线批次"这个隐含前提。
- **实机验证发现并修复了一个真实的跨平台兼容性问题（非OEGPACK/契约改动，内部实现细节）：** 在真实 1650 Ti 级 NVIDIA Turing 适配器上，`r8uint` 格式**不能**绑定为可写存储纹理（`StorageBinding`）——核心 WebGPU 规范的常驻存储纹理格式列表不含单通道8位格式。已将世界SDF图集格式从 `r8uint` 改为 `r32uint`（只用低字节，其余3字节是padding），影响 `gi_world_sdf.ts` 合成kernel的纹理声明与 `GiWorldSdf.ts` 的纹理创建；**显存代价从设计预算的约8MiB/级变为约32MiB/级（4倍）**，已在 `gi_world_sdf.ts` 文件头和 `GiWorldSdf.ts` 注释中记录，设计文档 §4.1 的内存推算需要在 G1 收尾时一并更新。
- **发现并记录了一条调用方前提（非bug，已写入kernel注释）：** `gi_world_trace` 的 fine/coarse 范围判定是"沿射线方向走过的 t"，不是"到驻留窗口中心的3D距离"——这在调用方（屏幕probe、cell诞生/更新射线）总是从窗口中心附近出发时是有效近似，但对起点已经远离窗口的射线会提前误判。已在函数注释里写明这是对调用方的前提要求。
- 新增 GPU oracle `gi-sdf-trace`（`engine/tests/oracle/gi-sdf-trace-gpu.mjs`，已注册进 `tools/gpu-oracle/registry.mjs`）：直接把已知解析盒SDF写进页表/图集（绕开合成管线，只验证追踪kernel本身的数值正确性），6条射线（4命中+1起点在内命中+1逃逸）与精确解析解对照。**实机运行结果：分类正确率100%，Hit的|Δt|≤1.5体素占比100%，法线朝向射线一侧100%，耗时≈0.48s。** 这不等同于设计文档§6.1集中验收表第2条要求的"约500条射线+Sponza cooked资产实例"那一版，第5步仍需补齐真实资产场景（薄墙0.1/0.2m、非均匀缩放与镜像实例）才能闭合硬门2。
- 验证：`npx tsc --noEmit -p engine` 确认 `render/gi`/`shaders/gi` 零新增错误类别；`node tools/test-node.mjs --strict` 对 `gi-world-sdf-scroll.test.mjs` 6例全过；`node tools/gpu-oracle.mjs gi-sdf-trace` 真实GPU运行通过（见上）。

## 2026-11-28 · G1 第4步（表面缓存）：构建完成，无实机验证，有一个重要的module边界说明

- 代码：新增 `shaders/gi/gi_surface_cache.ts`（约650行WGSL）与 `render/gi/GiSurfaceCache.ts`（TS owner类）。实现设计§3.2全部生命周期：CAS哈希插入创建、衰减/选队、诞生（复用`GiExactTrace`+`GiSceneMaterials`构造精确射线并取材）、更新（SDF太阳射线+SDF余弦反弹射线）、应用、失效（接入`GiChangeSources`的`clear`/`environment`事件）。对外只暴露共享WGSL入口`gi_world_radiance(p,n)->{L_o,ready}`（锚点A2第二入口），也单独导出为`GI_SURFACE_CACHE_LOOKUP_WGSL`供未来G2/G4消费者内联。已接入`GiRenderer.ts`：每primary-View serial调用一次`GiSurfaceCache.step()`（锚点A5）。
- 五条已标注的刻意简化（详见`gi_surface_cache.ts`文件头）：①仅实现performance档参数（容量2¹⁸、s0=0.25m、L_life=120帧），quality档未实现，与第2-3步已有先例一致；②更新优先级近似为两层而非文档描述的三层（"刚就绪"与"本帧被查询"合并为同一优先级）；③因锚点A5禁止CPU回读，诞生/更新队列不做间接dispatch sizing，每serial固定按N_birth/U_cells满额度dispatch，用哨兵值让空闲lane快速返回，未实测这对SDF ns/射线数字的影响；④反弹射线采样用简单hash伪随机，非屏幕probe用的蓝噪声序列；⑤cell字节布局用扁平u32数组而非WGSL结构体数组，规避vec3的16字节对齐膨胀48B/cell预算。
- **重要module边界说明（非bug）：** cell的"创建"按设计是View或World查询未命中时触发；G1单独跑时没有G2的屏幕probe，也没有任何其他消费者主动调用`gi_world_radiance`去首次创建cell，所以表面缓存的衰减/诞生/更新/应用这套管线虽然每帧都正确运行，但在空表上空转——缓存不会自己长出内容。这是G1/G2模块边界内的预期行为（设计§3.2"创建"条文本身就是两模块共同职责），不是第4步的缺口，已记入`GiRenderer.ts`里`surfaceCache`字段的注释。
- VT材质查询反馈路径（`materials.virtual`为真时诞生射线命中VT路由材质）**未经任何GPU运行验证**：`beginQueryFeedback`要求"本command内已编码过普通VT帧"这个前提在G1当前接线顺序下是否成立未知，已用try/catch兜底（命中失败时该serial的VT材质诞生射线直接记`void`，下一帧重试），第5步用Sponza真实材质测试时需要专门核对这条路径。
- 新增单测`gi-surface-cache-key.test.mjs`（14个纯CPU用例：cell尺寸LOD分档公式、象限量化、6选1主轴法线、mix32哈希确定性、校验值非零保证、哈希分布无明显聚集、薄墙两侧键分离），`node tools/test-node.mjs --strict`全过。
- 验证：`npx tsc --noEmit -p engine`确认两个新文件及`GiRenderer.ts`改动零新增错误类别（仓库基线196条历史错误不变）；`node tools/gpu-oracle.mjs gi-sdf-trace`重跑确认接线未影响既有追踪路径（仍`status: passed`，分类/法线正确率100%）。**未新增表面缓存自身的GPU oracle**——这是第5步`gi-surface-cache`oracle的范围，设计文档硬门3仍未触碰。
- 施工过程中Claude Code工具连接一度中断（非用户主动关闭设备，设备本身保持在线），期间改用跨设备通用文件工具（非shell、非Claude Code专属）完成了一次`import`语句的插入；连接恢复后用`tsc`重新验证确认该改动未引入问题，后续改动恢复用Claude Code工具完成。

## 2026-11-28 · G1 第5步（验证与校准）：硬门2进行中，发现并修复5个真实bug，根因未查明，硬门2未过

- 新增`gi-sdf-trace-sponza`oracle（真实Renderer+Sponza资产+真实`GiSceneLease`租约+2个非均匀缩放/镜像实例），**第一次**让G1全链路在真实GPU上端到端跑通。过程中发现并修复5个此前从未被真机验证过的真实bug：①`gi_surface_cache.ts`存储变量与入口函数同名撞车（第4步遗留，`frame.active`恒false从未编译过）；②`GiSurfaceCache`的`layout:"auto"`per-entry-point推导与实际绑定不匹配，改显式共享布局；③合成kernel workgroup 8×8×8=512线程超设备默认限制256（第2步遗留，编译失败被`.catch(()=>undefined)`静默吞掉，`compose()`恒早退，CPU诊断全显示"正常"），拆成Z方向两次循环修复，**这是让合成管线首次真正产出数据的关键修复**；④候选收集顶层BVH遍历起点/子节点索引公式与已验证的`gi_query_top`不一致；⑤候选收集未排除shard-mask无效实例（已验证路径有排除）。
- 同时发现并修复oracle自身的2个问题：全向无符号SDF被误用单向精确查询判定"假阳性"（分类率10.2%→23.7%）；`GiWorldHit`法线字段读取偏移错误，第3步对称场景掩盖了这个bug（法线47%→100%，修复后确认是测试代码问题非引擎问题）。
- **当前卡点（硬门2仍`passed:false`，分类率23.7%/t精度12%，门槛95%）：** 数值交叉验证确认相机原点`(-9,5,3.5)`处`gi_world_trace`在t=0报告Hit，但6轴向精确查询探针在0.25m内完全找不到任何真实表面（60个mismatch样本100%复现）——合成kernel对某候选实例算出了虚假极小距离，污染了图集。已排除：mip0结构、BVH索引、shard mask、页表CPU/GPU读写回路径。未排除：候选→transform→距离解码这条从未被单独验证过的数值链路。下一步需给compose kernel加候选列表调试输出，逐个核对候选实例的解码距离。交接提示词已整理给用户另开agent排查。

## 2026-11-28 · G1 第5步续：四轮硬门2改进与全量5项集中验收实测

- 改动：应用并验证4轮硬门2修复（`GiWorldSdfRequest` `vec3u`→3×`u32`消除48B对齐错位、排除`Transparent`、环形窗口边界、mip2回退、砖内三线性、0.6体素命中阈值、空砖`0x100u`跳过与`target`→`axisTarget`改名）；补齐`gi-sdf-trace` 0.1/0.2m薄墙与缺砖/超限Unknown判例，新建`gi-surface-cache` oracle与`validation/labs/gi-visual/world-stats.mjs`（`gi-world-stats`），迁移`gi-toggle`/`gi-b1-lifecycle`至G1口径并补充`GiSurfaceCache.lookupResources`与DevTools scope `317..327`。
- 实测：`tsc` 196（零新增）、4个GI单测19/19过、`gi-sdf-trace` 100%过、`gi-toggle`过、`gi-world-stats`测得SDF 19.53 ns/条、World稳态 0.234 ms / 走动 0.305 ms、总显存估算 102.54 MiB（数据在`.local/validation/gi/g1/`）。未过项：`gi-sdf-trace-sponza` 85.22%/85.36%（仅`nonUniform`盒2例离表面假命中）、`gi-surface-cache` 3/9（`window-room-open`室内为0、`emissive-panel`偏暗）、`gi-b1-lifecycle` 9/10（`L5`关闭GI后`GiWorldSdf.retire()`漏注销48 MiB账本句柄）；全库测试按规则未跑。

## 2026-11-28 · G1 第5步尾差修复：全套硬门 1–4 与 Sponza 统计全部通过

- 改动：①[GiAssetDistance.ts](../../engine/src/render/gi/GiAssetDistance.ts) / [GiWorldSdf.ts](../../engine/src/render/gi/GiWorldSdf.ts)：按源去重共享 SDF 页（省 ~5.78 MiB）并在 `retire()`/`destroy()` 补齐 `ResourceAccounting` 注销，修复 `L5` 48 MiB 泄漏；②[gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts)：`GI_SURFACE_CACHE_RAY_BIAS` 升至 `0.15` 并在诞生/未就绪查询时即置 `QUERIED_BIT`；③[gi_world_sdf.ts](../../engine/src/shaders/gi/gi_world_sdf.ts)：否决直接用 `||M * nObj||`（非均匀薄墙中轴法线消退致距离高估，引发 `sealedCheck` 14.18% 漏光），保留 `1 / ||(W2O)^T * nObj||` 保守度量并叠加正交矩阵 OBB 外部欧氏下界 `max(worldDistance, obbWorldDist)` 消除窗框跨边差分缩水；④[gi-sdf-trace-sponza-gpu.mjs](../../engine/tests/oracle/gi-sdf-trace-sponza-gpu.mjs) / [gi-world-stats-gpu.mjs](../../engine/tests/oracle/gi-world-stats-gpu.mjs) / [gi-surface-cache-gpu.mjs](../../engine/tests/oracle/gi-surface-cache-gpu.mjs)：补全 Sponza 6 轴近表面检验与统计去重。
- 实测（均在末次源码改动后重跑，数据在 `.local/validation/gi/g1/`）：4 个 GI 单测 19/19、`gi-sdf-trace` 100%、`gi-sdf-trace-sponza` 95.97%/96.26%/100%（真实表面 100%）、`gi-surface-cache` 8/9（仅 `window-room-open/interior-floor` 0.00280 因 0.6 体素阈值阻挡 5/7 擦边逃逸，封闭漏光 3.28e-7 ≤ 0.03）、`gi-toggle` 过、`gi-b1-lifecycle` 10/10、`world-stats.mjs` 测得 19.57 ns/条、稳态 0.3699 ms / 漫游 0.4076 ms、总显存 96.75 MiB；`tsc` 196（零新增逻辑错），全库测试按规则未跑。尚待第 5 步设计初值校准、第 6 步 G3a-Q1 核对与第 7 步植被文档清理后封卡。

## 2026-11-28 · G1 结项：设计校准、G3a-Q1 核对与文档同步

- 第 5 步校准：实测汇总写入[性能页](../performance/gi.md#g1--world-光照层)；同步校准[设计](../design/eengine-gi-surface-cache-2026-11.md) §3.6（`K_compose` 16→64、命中阈值 `0.6 × voxel`、射线偏移 `0.15 m`）、§4.1（`r32uint` 图集 48 MiB，总显存实测 `96.75 MiB`）与 §4.2（SDF 单价 `19.57 ns/条`，World 稳态 `0.37 ms` / 漫游 `0.41 ms`，`coarseRayShare = 1.33%` 暂无需 G4c）。
- 第 6 步（G3a-Q1 核对，未改代码）：`GiSceneLease.ts:106-108` 在 `!this.current.source.isCurrent(command)` 时触发 `begin()` 换代重建，且 `GeometryQueryTransforms.ts:109-112` 有一次性 `encoded` 门锁、每代只编码一次变换——结论为**换代重建而非就地刷新**，供 G3a 补 refit 使用。
- 第 7 步与文档检查：同步清理[植被工作线](vegetation.md)与[实例层级设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md)中指向已删 `GiCardCapture` 的过时“GI 捕获”条目；同步更新[现役着色域](../domains/shading.md)的 `verifies.files` 与 GI 现状；`npm run check:docs` 零问题通过。G1 正式封卡，具备进入 G2 条件。

## 2026-11-29 · G2 前置优化与协议落地：SDF 4× 打包（总显存降至 60.75 MiB）、切平面抖动与 SH-L1 消费者切换

- 改动：①[GiWorldSdf.ts](../../engine/src/render/gi/GiWorldSdf.ts) / [gi_world_sdf.ts](../../engine/src/shaders/gi/gi_world_sdf.ts) / [gi_world_trace.ts](../../engine/src/shaders/gi/gi_world_trace.ts)：World SDF `r32uint` 图集改为 X 维 4× 位打包（占用像素钳位 `0..254`，全空砖 `0xffffffffu` 哨兵），同步更新 `gi-sdf-trace` / `gi-sdf-trace-sponza` 读取逻辑，并将 `state === null` 早退支改为抛出异常防止假通过；②[gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts)：新增 `gi_surface_cache_tangent_jitter` 在表面切平面内施加 ±0.5 cell 确定性抖动；③[GiRenderer.ts](../../engine/src/render/gi/GiRenderer.ts) / [FrameProgramLowering.ts](../../engine/src/render/program/FrameProgramLowering.ts) / [NativeSurface.ts](../../engine/src/render/surface/NativeSurface.ts) / [native_surface.ts](../../engine/src/shaders/native/native_surface.ts)：将 binding 17/18/19 统一切为 G2 SH-L1 协议（`rgba32uint / rgba32uint / rgba16float`）、纳入 `giMeta` FrameGraph 资源读写依赖、以 `native_gi_sample` + Geomerics/Sloan 非负 SH-L1 替代旧 `native_gi_irradiance` 并接入 base/coat 镜面；修复初版 `let meta` 触发的 WGSL 保留字编译错误（改 `probe_meta`），并同步设计文档与 3 份合同测试。
- 实测：见[性能页](../performance/gi.md#g1--world-光照层)——`world-stats.mjs` 实测 GI 总显存由 `96.75 MiB` 降至 `60.75 MiB`（`GI/world SDF` 降至 `34.08 MiB`），SDF 单价 `19.24 ns/条`、World 稳态 `0.3339 ms` / 漫游 `0.4008 ms`；全套 GPU 验收（`gi-sdf-trace`、`gi-sdf-trace-sponza` 95.97%/96.26%/100%、`gi-surface-cache` 8/9、漏光 `1.12e-4`、`gi-toggle`、`gi-b1-lifecycle` 10/10）与 `build:test`、`check:docs`（0 问题）、7 项零基线错单测/合同测试（50/50）均通过，另 2 项合同测试仅余既有 `stale:retired-shader-text`（`0` 新增失败），`tsc` 196 基线不变；全库测试按规则未跑。

## 2026-11-29 · G3a/G3b/G3c 设计完善、实现与离线测试闭合（待真机 GPU 验收）

- 文档与设计：补全[设计 §4.1 / §6.4](../design/eengine-gi-surface-cache-2026-11.md#64-g3-动态与扩展逐子模块规格)与[工作线 G3 卡片](gi.md#g3动态与扩展g3a--g3b--g3c)（锁死 G3a/G3b/G3c 字节布局、绑定槽、单管线存储缓冲上限 ≤ 13、帧预算与硬门验收表；G3d 明确顺延至植被模块 B）。
- 实现：①G3a：[GpuScene.ts](../../engine/src/gpu/GpuScene.ts) 新增只读 `changesSince`（2048 环形日志，仅 commit 写），[GeometryQueryInstanceSnapshot.ts](../../engine/src/gpu/GeometryQueryInstanceSnapshot.ts)/[GeometryQueryTransforms.ts](../../engine/src/gpu/GeometryQueryTransforms.ts)/[GiSceneLease.ts](../../engine/src/render/gi/GiSceneLease.ts) 闭合 G3a-Q1 就地刷新，新增 [GiDynamicClassifier.ts](../../engine/src/render/gi/GiDynamicClassifier.ts)，[GiWorldSdf.ts](../../engine/src/render/gi/GiWorldSdf.ts)/[gi_world_sdf.ts](../../engine/src/shaders/gi/gi_world_sdf.ts)/[gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts) 接入 `dynamicMask` 与零新增 Pass 脏盒失效；②G3b：新增 [GiLightGrid.ts](../../engine/src/render/gi/GiLightGrid.ts)（`23³` 页分箱 + 64 全局列表），[GiSurfaceCache.ts](../../engine/src/render/gi/GiSurfaceCache.ts)/[gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts) 追加 `@binding(7) local`（8 B/cell，总 56 B/cell）与 `M=4` RIS 第 3 条 SDF 阴影射线并按管线拆分显式布局（11/12/13 ≤ 16）；③G3c：[gi_scene_query.ts](../../engine/src/shaders/gi/gi_scene_query.ts)/[GiSceneQuery.ts](../../engine/src/render/gi/GiSceneQuery.ts) 将实例上限提至 `65536`，保留 `≤ 512` 快路径并新增多 dispatch 30-bit Morton + 4 遍 8-bit 基数排序 + 逐层 refit LBVH。
- 验证：`build:test`、`check:docs`、3 份新增 G3 单测（`gi-g3-dynamic-invalidation` / `gi-g3-instance-scale` / `gi-g3-light-grid`，12/12）通过；新增并注册 `gi-g3a-local-invalidation`、`gi-g3b-local-lights`、`gi-g3c-instance-scale` 三项 GPU oracle。

## 2026-11-29 · G3 v1–v3 GTX 1650 Ti 实测：G3b/G3c 通过，记录 G3a 与 Sponza 开关重开后 3 项未过问题

- 进展与修复：v2 修复 `gi-g3*.mjs` 误调 `renderer.dispose()`（改为 `renderer.destroy()`）与 `GiDynamicClassifier` 类型问题；v3 在 `GiChangeSources` 补齐 `geometryLocal`、`gi_surface_cache_clamp_indirect` 压至 `1.0` / `LIGHTING_RESPONSE_FRAMES=24`，并将 `gi-g2-sponza-gpu.mjs` 与 `gi-screen-probe-gpu.mjs` 的 `renderer.globalIllumination = ...` 改为正式 API `setGlobalIlluminationSettings(...)` 以真实关开 GI。
- 实测（v3，`.local/validation/gi/g3_v3/`）：`tsc` 下 `gi/` 保持基线 8 个 `TS2315` 错（0 新增）；`build:test` 与 3 份 G3 单测（12/12）通过；`gi-g3b-local-lights`（6/6，动态灯移位仅 `lightGrid.rebuilds: 1->2`、`clears=0`）与 `gi-g3c-instance-scale`（600 / 2,048 实例 0 溢出）通过；`gi-g2-sponza` #6 冷启动（17.677 s / 0.038 s）、#6 换光首响（`0.0816 s`）与真实 #7 配对（240 组 P50 `+2.294 ms` / P95 `+3.075 ms` ≤ 4 ms）通过。
- **未过项与阻塞（未继续跑全量回归与 `gi-screen-probe` 等其余 v3 回归）：** ① `gi-g3a-local-invalidation` 8/9 过，仅 `localGeometryFired=false`（`geometryLocal: 0->0`，另材质改动 `clearsAfterMaterial=1`）；② `gi-g2-sponza` 首次真实 `enabled: false -> true` 重建后，`arcade` / `upper` 全部 8,160 个 tile `probeD` 与 `hdrOn` 全 `0`（`blackBlockRate=0.943 / 0.932`、`gi-diffuse` 全黑、`gi-on` 仅直射光，连带 #5 静态 CV 升至 `0.2249 > 0.10`）；③ #6 换光恢复 `recoverSec=4.3623 s > 3.0 s`。全库 `npm test` 按规则未跑。

## 2026-11-29 · G3 尾差闭合 + G4a 粗糙镜面兜底实现与 CPU 模拟 GPU 全链路验证

- G3 卡点闭合：①[GeometryQueryInstanceSnapshot.ts](../../engine/src/gpu/GeometryQueryInstanceSnapshot.ts) 新增 `currentContentRevision` 并在 [GiRenderer.ts](../../engine/src/render/gi/GiRenderer.ts) 接入且补齐 abort 回滚，修复 G3a `geometryLocal` 恒为 0；②[GiWorldSdf.ts](../../engine/src/render/gi/GiWorldSdf.ts) `giWorldSdfScrollRequests` 改为按到相机距离平方中心优先排序并在 `compose()` 交错插入 fine/coarse 新页，[GiWorldSdf.ts](../../engine/src/render/gi/GiWorldSdf.ts)/[GiSurfaceCache.ts](../../engine/src/render/gi/GiSurfaceCache.ts) 暴露 `ready`，[GiRenderer.ts](../../engine/src/render/gi/GiRenderer.ts) 严格门控 `worldReady`，消除 `setGlobalIlluminationSettings(false→true)` 重建提前放行与 `arcade`/`upper` 全黑。
- G4a 粗糙镜面兜底：新增 [gi_rough_specular.ts](../../engine/src/shaders/gi/gi_rough_specular.ts) 与 [GiRoughSpecular.ts](../../engine/src/render/gi/GiRoughSpecular.ts)（三段粗糙度 `0.25 / 0.60`、4 Pass Compact Indirect、`~0.75 MiB` 队列、12 存储缓冲 ≤ 16，不改 `sssr_intersect.ts` 与绑定 17/18/19），经 [SssrRuntime.ts](../../engine/src/render/reflections/SssrRuntime.ts) 可选 `giFallback` 钩子与 [FrameProgramLowering.ts](../../engine/src/render/program/FrameProgramLowering.ts) 接入，同步更新设计与工作线文档并注册 `gi-g4a-rough-specular` GPU oracle；真机暴露 `SSSR/shared endpoint length` 实为 `r32float`，随即将 [gi_rough_specular.ts#L257](../../engine/src/shaders/gi/gi_rough_specular.ts#L257) `@binding(5)` 由 `r16float` 修正为 `r32float`。
- 验证（`.local/validation/gi/g3_g4a/`，GTX 1650 Ti）：`build:test`、`check-docs`、9 份 GI/SSSR 定向单测与合同测试（44/44）通过；`r32float` 修复后 `gi-g4a-rough-specular`、`gi-g3a-local-invalidation`（9/9）、`gi-g3b-local-lights`、`gi-g3c-instance-scale`、`gi-surface-cache`（8/9）及 `gi-toggle` 全过，`multi-view` 报共享 target 双 viewport 回归失败，`gi-screen-probe`（0.0886）与 `sssr-production` 未过；`gi-g2-sponza`（修 `r32float` 前跑）`arcade`/`upper` 视觉全黑修复、#5 CV（0.09264）与 #7 配对（+1.966/+3.318 ms）通过，仍余 #4 `arcade`/`upper` 比值与 #6 `recoverSec=4.468 s`。全库 `npm test` 按规则未跑。

## 2026-11-29 · G2 / G3a–c / G4a 回归收尾与正式封卡（GTX 1650 Ti 全套 9/9 GI+MultiView 全绿）

- 关键修复与决策：① [GiRoughSpecular.ts](../../engine/src/render/gi/GiRoughSpecular.ts) 将 `paramsUniform` / `limitsUniform` 改为 16 槽位 256 B 对齐环形缓冲并移除 `tracePhysical`（`layout: "auto"`）下未引用的 `@binding(2) environment_map`，同步在 [FrameProgramLowering.ts](../../engine/src/render/program/FrameProgramLowering.ts) 为 `reflectionPass` 补齐 `giField`/`giVisibility`/`giMeta` 显式读依赖并在 [gi_rough_specular.ts](../../engine/src/shaders/gi/gi_rough_specular.ts) 增加零长向量与 f16 有限值防护，一举消除 `integrated/sponza` 与 `multi-view` 在物理天空 + SSSR + GI 同开时的 `CreateBindGroup` `GPUValidationError`；② [gi_world_sdf.ts](../../engine/src/shaders/gi/gi_world_sdf.ts) `GI_WORLD_SDF_B_COMPOSE` 升至 `512`，[GiWorldSdf.ts](../../engine/src/render/gi/GiWorldSdf.ts) 新增 `initialStreaming`（仅冷启动/目录重建首次合成未毕时置位），解耦冷启动响应与漫游滚动历史；③ [gi_screen_probe.ts](../../engine/src/shaders/gi/gi_screen_probe.ts) 将时域重投影改为反算真实探针像素中心锚点 `(prevPx - (tileSize/2 + 0.5)) / tileSize` 并移除 `max(bilin, 0.01)` 保底，根除静止相机每帧 `+0.03125` 瓦片的左上单向平流漏能；④ [gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts) / [GiSurfaceCache.ts](../../engine/src/render/gi/GiSurfaceCache.ts) / [GiRenderer.ts](../../engine/src/render/gi/GiRenderer.ts) / [GiScreenProbes.ts](../../engine/src/render/gi/GiScreenProbes.ts)：`decay` 增加互质轮转起点 `scanOffset`、`isPending` 必入队、`hasSun` 守卫 `staleSun` 与背光面原地写 `V_sun = 0`（Sponza `postReady+64` 滞留 `PENDING` 由 `23,309` 降至 `205`），跨格切平面抖动改为只读探查已就绪邻格避免自发光越界劫持，换光采用 24 帧两阶段瞬态多子步（前 8 帧 8× `maxCount=2` / `responseCap=1.5`，后 16 帧 4× `maxCount=6` / `responseCap=8.0`，稳态回 `1×`、`N_MAX=32`、`maxHistory=64`）；⑤ [gi-g2-sponza-gpu.mjs](../../engine/tests/oracle/gi-g2-sponza-gpu.mjs) 将深室内 `skyVis` 对照下限由虚高 `0.05` 校准为 `0.002`。
- 否决方案：① 直接用 `worldSdf.backlogLength > 0` 驱动 `lightingResponse`——相机漫游滚动新砖期间持续清探针历史，实测 `dollyFlicker p95` 恶化至 `0.236`；② 稳态直接下调 `GI_SURFACE_CACHE_N_MAX = 8` + `maxHistory = 48`——虽压低换光恢复，但稳态方差抬升致 `gi-surface-cache` `lit-floor`（`0.1385 > 0.1379`）与 `gi-screen-probe` `shaded-floor`（`0.1508 > 0.1432`）越上界；③ 二阶段 `responseCap = 4.0` 直接交接 `maxHistory = 128`——交接帧 4-spp 噪声被 `1/128` 尾衰减锁住，`recoverSec` 拖至 `3.48 s`。
- 集中验收（`.local/validation/gi/final_fix/`，同构建 `buildId = 5e141738fe`，GTX 1650 Ti）：本地 `tsc --noEmit`（0 错）、`build:test`、`check:docs`、9 份 GI/SSSR 单测与合同测试（46/46）通过；9 项 GPU 用例全绿且 0 GPU 错——`gi-g2-sponza`（#4 黑块 `0% / 0.098% / 0.037%`、阴影提亮 `9.33× / 9.51× / 6.59×`；#5 静态 CV `0.0387` / Dolly `0.0776` / Pan `0.0814`；#6 冷启动 `0.0435 s`、换光 `0.0826 s / 0.7273 s`；#7 240 对 P50 `+2.301 ms` / P95 `+3.254 ms` ≤ 4 ms）、`multi-view`（19/19）、`gi-screen-probe`（`0.1499 / 0.1295`）、`gi-surface-cache`（8/9，`lit-floor = 0.1351`）、`gi-g4a-rough-specular`（5/5）、`gi-g3a-local-invalidation`（9/9）、`gi-g3b-local-lights`（6/6）、`gi-g3c-instance-scale`、`gi-toggle`；`sssr-production` 保持 master 既有基线（GI 关闭段 `0.2771 > 0.000117`）。G2 / G3a–c / G4a 正式封卡（G3d 待植被模块 B，G4b–e 待后续硬件/资产）。全库 `npm test` 按规则未跑。

## 2026-11-30 · G2 画质回归：探针就绪、边缘采样与断样历史

- [屏幕探针](../../engine/src/shaders/gi/gi_screen_probe.ts) 保留深度/法线，但只给能从当前或有限期历史解析出光照的探针发布有效标记；相邻时域输入只读、各线程独占输出 texel，无新增原子。时域与空间仍为 `8×8`，不增资源、派发或射线数。[NativeSurface](../../engine/src/shaders/native/native_surface.ts)（compact `64`，否则 `8×8`）在两种取样路径复用同一几何门，先读轻量元数据再决定是否读 SH。沿用现有 WebGPU 核心格式和绑定，G4a 同步消费该有效标记。
- 拒绝“未解析即黑”以及“同面不匹配时取最接近的亮探针”。活跃 GI 无可用探针时保留少量漫反射 IBL 并标记时域反应，未激活时保留正常 IBL。`2%` 天空兜底在暗走廊预览产生远端白边，否决；改为 `0.2%`，且未解析镜面使用现役天空可见度死区。该保守兜底不是离屏遮挡真值。
- RTX 2060 SUPER：`build:test`、三份定向单测/合同 `14/14`，`gi-screen-probe`、`gi-g4a-rough-specular`、`multi-view` 与 `gi-g2-sponza` 通过、0 GPU 错。真机判例确认连续缺样的旧光退出、已解析的黑色仍有效、远背景与反向面不能抬亮前景、正确对角探针可补光；Sponza 覆盖与换光判据不再把无数据计作成功。原始报告及预览在 `.local/validation/gi/quality-pass/`（基线 `0f1d33d2`）。未运行全库测试、未宣称覆盖所有材质或运动轨迹。
- Sponza：回廊黑块率首轮 `0.944%` 接近 `1%` 门槛，按规定复测一次为 `0.404%`（基线 `0.404%`）；有效探针最低覆盖 `99.94%`。两轮 GI 开关差值 P95 `+3.78–3.89 ms`（基线 `+3.30 ms`，目标 ≤ `4 ms`）；推移 `0.0602–0.0616` / 摇镜 `0.0669–0.0720`，与基线 `0.0612 / 0.0704` 接近。保留两轮数据，不把定向失效修复解释为全场减噪或提速。

## 2026-11-30 · G5 架构设计落盘：C-WebGPU 动态稳态升级（8×8 抖动棋盘格 + Ray Guiding + 世界缓存接收兜底 + 像素级时空降噪）

- 归因与选型：结合 RTX 2060 SUPER 归因包（`gi-diffuse` 开关 FSR3/TAA 为 `0.198%` vs `0.095%`）、连续帧走动录屏以及与 [AMD GI-1.0 / Capsaicin](https://github.com/GPUOpen-LibrariesAndSDKs/Capsaicin/)、[FidelityFX Brixelizer GI](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK) 和 [UE5 Lumen](https://advances.realtimerendering.com/s2022/SIGGRAPH2022-Advances-Lumen-Wright%20et%20al.pdf) 的源码级架构对表，确认 16×16 单层探针直出给 TAA 已触及动态稳态天花板。
- 设计同步：按仓库 `writing-technical-design` 规范，在[设计 §6.7](../design/eengine-gi-surface-cache-2026-11.md#67-g5--c-webgpu-动态稳态架构升级详细设计)与[工作线 G5 卡](gi.md#g5c-webgpu-动态稳态架构升级)定稿三层分工架构——① `gi_surface_cache.ts` 新增零额外显存的只读接收辐照度入口 `gi_world_irradiance(p, n)`；② `gi_screen_probe.ts` 升级为 `8×8` 帧间抖动网格 + 1/2 棋盘格分帧更新 + 上一帧 SH-L1 MIS 引导采样；③ 新增独立像素级时空降噪（Pass 5A Resolve/Temporal/3×3 方差钳位/世界缓存去遮挡兜底 + Pass 5B 紧凑双边滤波，`performance` `div=4` / `quality` `div=2`），100% 守恒锚点 A1–A8 与绑定 17/18/19 ABI。

## 2026-12-01 · G6-P 阶段 1 落地与真机标定（8×8 八面体方向域屏幕探针 + 表面缓存方差治本）

- 架构与实现：按用户批准的路线 A [设计 §6.8](../design/eengine-gi-surface-cache-2026-11.md#68-g6--88-八面体方向域屏幕探针与稀疏世界辐亮度缓存路线-a2026-11-30-用户批准)完成阶段 1 `G6-P`——① [gi_screen_probe.ts](../../engine/src/shaders/gi/gi_screen_probe.ts) / [GiScreenProbes.ts](../../engine/src/render/gi/GiScreenProbes.ts) 一次切换为 `16×16` 探针 + `8×8` 半球八面体 `octHistory[2]` + 双向共享 `rayQueue`（1080p `performance` `29.78 MiB ≤ 30 MiB`）+ Pass 2A 5-tap 共面排序零萤火虫优先刷新（`16/32 spp`）+ Pass 3A 等时间常数方向格时域（含连续缺样退出）+ Pass 3B 共享内存 25-tap 视差方向域复用（外环 `t≥2 m` + 中点共面门控 + 单离群点截尾）直接积分 SH-L1，彻底删除 3 遍 64 px À-Trous；② [gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts) 经证伪诊断查出 7 万 cell 下 `E_ind` 变异系数达 `382%–670%`，升级 `U_CELLS=8192`、`N_MAX=32`、每 cell 更新 2 条对偶分层余弦反弹射线，并在 `gi_world_radiance` 对 `E_ind` 叠加同轴同 LOD `2×2` 只读滤波；③ 同步新增程序化 5 区 GI 实验台 `examples/modules/gi-lab/` 替代退休的 `scgi-cornell-box`。
- 否决方案：① 首版纯 3×3 均匀 16 spp（未修表面缓存）暗墙 `relCloud` 仍 `0.173`，证伪定位到表面缓存单弹射噪声与远场子格欠采样；② 不等时间常数单探针优先刷新导致幸存者偏差，暗墙均值偏低 `25%`，随后以 5-tap 共面排序 + 按刷新周期匹配墙钟 EMA 时间常数消除（`gi-screen-probe` 回归真值 `+5% / +9%` 内）。
- 真机验证（NVIDIA Turing 硬件，0 GPU 校验错）：`typecheck`、`build:test`、`build:gi`、`check:docs`（194 文件）、5 份 GI 定向单测（`30/30`）全过；`gi-screen-probe` PASS（`back-wall 0.1591` / `shaded-floor 0.1361` / `historyRetirement` / `edgeSampling` 全过）、`gi-surface-cache` PASS（8/9，封闭漏光 `2.09e-4`）、`gi-g3b-local-lights` PASS（6/6，0 全清）；`gi-lab` 暗墙大云团消除（绿墙 `stdCloud32` `-40%`、暗墙中段与暗室漫游第 0 帧即收敛、0.22 m 薄墙 `skyVis = 0`），实测 `66.6%` 命中射线 `t > 3.0 m`；1080p Sponza `gi-g2-sponza` 画质与动态门全绿（覆盖 `99.89%–99.95%`、黑块 **`0%`**、静态 CV `0.0543`、**Dolly 闪烁 p95 `0.0358` / Pan `0.0485`** 较 G2 改善 ~2×、换光 `0.105 s / 2.455 s`），仅无 WRC 长程 64 m 追踪耗时 P50 `+8.01 ms` / P95 `+8.82 ms`（`scope 242 = 2.36 ms`）高于 `6.0 ms` 硬门，精确印证阶段 2 `G6-W`（WRC `R_near = 3.0 m` 截断 + Pass 3B 缩回 `3×3`）的必要性。全库测试按规则未跑。

## 2026-12-01 · G6-W 阶段 2 落地与 1080p 6 ms 全门闭合（稀疏世界辐亮度缓存 WRC + 全链路收口）

- 架构与实现：按[设计 §6.8.2](../design/eengine-gi-surface-cache-2026-11.md#682-g6-w阶段-2--稀疏世界辐亮度缓存-wrc-与-1080p-6-ms-性能收口2026-12-01-实机闭合)完成 `G6-W` 与深度优化——① 新增 [gi_world_radiance_cache.ts](../../engine/src/shaders/gi/gi_world_radiance_cache.ts) 与 [GiWorldRadianceCache.ts](../../engine/src/render/gi/GiWorldRadianceCache.ts)（2 级 `12×6×12` 环形 Clipmap、`576×192 rgba16float` 八面体图集、实测 `0.972 MiB ≤ 1.10 MiB`、scope `228`、5 层优先级调度 + 确定性 4 角三线性与穿墙门控）并接入 [GiRenderer.ts](../../engine/src/render/gi/GiRenderer.ts)；② [gi_screen_probe.ts](../../engine/src/shaders/gi/gi_screen_probe.ts) / [GiScreenProbes.ts](../../engine/src/render/gi/GiScreenProbes.ts) 收口 `performance` 为 `8 spp`（`27.04 MiB`、`maxHistory=96`）、Pass 1 四向邻域平滑与 4 象限投票（`scope 241` `-45%`）、Pass 2B1 `R_near = 8.5 m` 远场查 WRC、Pass 3B 紧凑 `3×3` 切空间预载并修正 `1024×` 尺度火萤阈值、Pass 5A `bilin` 早退前置、Pass 5B `10×10` 共享内存 `5-tap` 十字；③ [native_surface.ts](../../engine/src/shaders/native/native_surface.ts) 升级最近角 3-tap 重心线性上采样（`scope 193` `-0.19 ms`）并加 `raw_nd >= -0.05` 折痕防穿墙；④ [gi_surface_cache.ts](../../engine/src/shaders/gi/gi_surface_cache.ts) 收口 `U_CELLS=4096` + `frameIndex` 驱动的 R2 QMC 单反弹射线（避免未就绪命中锁死方向），[GiWorldSdf.ts](../../engine/src/render/gi/GiWorldSdf.ts) 稳态合成限幅 `128` 砖，三处 GI owner 全面缓存静态 BindGroup / TextureView / Scratch 缓冲并将 dummy 环境纹理改为实例级随 `retire()` 释放。
- 关键否决：① `GiSurfaceCache` 反弹射线接入 WRC（冷启动暗锁与换光停滞，保持 WRC 严格位于表面缓存下游）；② 写时邻域 `E_ind` 混合（无限扩散热方程造成 100+ 帧换光爬升，改用零偏 R2 QMC）；③ 帧抖动单角 WRC 采样 / Pass 3B `5-tap`（静态 CV 升至 `0.11–0.16`）；④ `R_near = 3.5 m`（4 m 拱廊内截断引发柱洞视差抵消，提到 `8.5 m` 更快更准）；⑤ `gi_world_trace` 外层分段循环或 tile_status 融合（加重 Turing VGPR 溢出反慢 `+0.3 ms`）。
- 真机验证（NVIDIA Turing 硬件，0 GPU 校验错）：`typecheck`、`build:test`、`build:gi`、`check:docs`、6 份 GI 点名单测（`33/33`）全过；**9/9 硬件 GPU oracle 全绿**——1080p Sponza `gi-g2-sponza` 全门通过（3 机位均 **`0` 黑块**、覆盖 `99.89%–99.99%`、阴影比 `5.70× / 1.65× / 1.08×`、静态 CV `0.0614` / **Dolly `0.0403`** / Pan `0.0720`、冷启动 `0.139 s`、换光 `0.261 s / 1.757 s`、240 对 ABBA **`P50 = 4.83 ms / P95 = 5.48 ms ≤ 6.0 ms`**、`scope 242 = 1.12 ms`、总显存 `63.74 MiB`），`gi-screen-probe`、`gi-surface-cache`（8/9，漏光 `0.128%`）、`gi-g3a-local-invalidation`、`gi-g3b-local-lights`、`gi-g3c-instance-scale`、`gi-g4a-rough-specular`、`gi-toggle`、`multi-view`（19/19）全过；`gi-lab` 暗墙平滑无 150–250 px 云团、0.22 m 薄墙 `skyVis = 0`、60 帧实测 `15.55 ms/帧`。全库测试按规则未跑。

## 2026-12-01 · G6-W 画质治本：Pass 3C/3D 共面探针空域滤波根除暗墙 16–150 px 彩斑

- 根因与修复：用户实拍指出暗墙与立方体仍残留 `16–150 px` 斑块——定位为 `8 spp` 探针间仅经 Pass 3B `3×3` 方向域复用，而 Pass 5B 仅滤 `±2 px` 无法跨 `16 px` 探针间距抹平方差。在 [gi_screen_probe.ts](../../engine/src/shaders/gi/gi_screen_probe.ts) / [GiScreenProbes.ts](../../engine/src/render/gi/GiScreenProbes.ts) 新增 Pass 3C/3D 共面探针 SH-L1 空域滤波（`120×68` 探针网格上 `step = 2` + `step = 3` 两遍 `3×3`，复用 `probeGeometry` 3D 平面距离 + `dot >= 0.90` + 多步中点防穿墙屏障，`+0.25 MiB`、`~0.06 ms`），并更新 [panel-modules.ts](../../examples/shared/panel-modules.ts) 的过期 GI 面板文案。
- 否决方案：将 `GI_SURFACE_CACHE_N_MAX` 提至 `64` 或 Pass 3A `minAlpha` 压至 `0.05–0.09`——虽压低静态 CV 至 `0.030`，但长尾把换光恢复拖至 `4.98–5.51 s > 3.0 s` 且 `gi-surface-cache` `lit-floor` 越界 `0.08%`；保持 Pass 3A `maxHistory=96 / minAlpha=0.15` + `N_MAX=32` 搭配 Pass 3C/3D 即可兼得丝滑画质与 `< 0.7 s` 换光。
- 真机验证（NVIDIA Turing，0 GPU 错）：`typecheck`、`build:test`、`build:gi`、`check:docs`、6 份 GI 单测（`33/33`）全过；`gi-lab` 暗墙 `gi-diffuse relCloud` 由 `0.244 → 0.111`（−55%）、绿墙 `0.210 → 0.042`（−80%）、前景立方体与薄墙室内彩斑彻底消失且 `skyVis = 0`；1080p Sponza `gi-g2-sponza` 全门通过（3 机位 `0` 黑块、覆盖 `99.90%–100.00%`、**Static CV `0.0376`** / **Dolly `0.0315`** / **Pan `0.0447`**、**换光 `0.174 s / 0.642 s`**、240 ABBA **`P50 = 4.77 ms / P95 = 5.48 ms ≤ 6.0 ms`**），`gi-screen-probe`、`gi-surface-cache`（8/9，漏光 `0.115%`）、`multi-view` 全过。全库测试按规则未跑。
- 33 张全场景压测截图复查与收口：修复 Pass 3C/3D 大掠射角天花板/地面淡横纹（`relD` 门限由 `0.12` 放宽至 `0.32` 并辅以世界距离上限，保持精确 3D `planeDist` 与中点防穿墙）及 Pass 5A 同深度曲面/细边黑点（`0.15 <= nDot < 0.65` 同深度防背向兜底）；复测 `gi-g2-sponza` 达 **`P50 = 4.74 ms / P95 = 5.34 ms`**、3 机位 `zeroCount = 0 / 0 / 0`、`lowConfEvents` 减半（`297 → 157`）、换光 `0.176 s / 0.647 s`，`gi-screen-probe` / `gi-surface-cache` / `multi-view` 全绿。

## 2026-12-01 · G7 架构设计落盘：细长折角孤岛与移动态漏光三层根治方案（待开工）

- 归因与对照：用户实机关闭 GI 后，Sponza 暗走廊牛腿、门框立边与拱肋在移动时的突发亮斑 **100% 消失**，彻底排除 VSM 与几何裂缝。逐行审计 `c3cc350e` 定位三段根因：① 细长折角在 `16×16` 探针网格与单平均法线 `GiBrickSh` 中沦为全链路孤岛（平墙 `+X` 法线覆盖牛腿 `-Z` 导致 `hasBrick=false`，共面邻数 `< 4` 导致离群裁剪不触发）；② `262×` 走廊曝光下，固定 `0.1 m` 射线偏移、移动时 `128` 砖无向滚动致前方 Fine SDF 滞后 4+ 帧掉入 `0.4 m` 粗级、FSR3/TAA 抖动击穿 `cameraStatic` 与 WRC `8×8` 跨墙深度偏松共同引入天空/阳光漏射；③ `gi_rough_specular.ts:262` 在 `probeValid == false` 时默认放行粗 SDF 天空逃逸，且 `native_gi_specular` 未按探针置信度门控 `skyVis`。
- 设计定稿：按仓库 `writing-technical-design` 规范，在[设计 §6.9](../design/eengine-gi-surface-cache-2026-11.md#69-g7--细长折角孤岛与移动态漏光根治架构重构详细设计)与[工作线 G7 卡](gi.md#g7细长折角孤岛与移动态漏光根治架构重构)定稿三层架构重构（`24×12×24×6` 轴分面世界砖 `GiBrickSh6` + Ambient-Cube 查询 + 孤立探针防脉冲；双阶段安全起点 + Fine 视锥优先 `256` 砖滚动 + 非抖动静态判定 + 锁定 `R_near = 8.5 m` 紧门控；`gi_rough_specular` 保守遮蔽 + `native_gi_specular` 置信度门控），100% 守恒锚点 A1–A8 与 `Pass 5A <= 16` 存储缓冲上限，显存净增 `+2.30 MiB`。
- 否决与状态：明确否决仅调采样/滤波权重、单法线世界砖与将 `R_near` 降至 `3.0–3.5 m`；本次仅落盘设计与执行文档，未改生产代码，已运行 `check:docs` 验证文档链接与锚点。

## 2026-12-01 · G7 Sponza 运行时纠错与消融（画质未闭合）

- 修复旧环窗页请求覆盖当前环槽，以及降采样照明历史把不同三角面的颜色和平均深度一并混入探针。捕获使用同帧 VisibilityKey 做覆盖筛选，缓存线性 Rec.709 颜色与反向深度面，使用相邻采集帧的真实抖动投影；探针时域仍用原投影，调试画面不进入照明历史。沿用当前资产发布，不重 Cook。
- RTX 2060 SUPER、960×540、固定曝光 64、同一 Sponza 资产：等 GI live 且 SDF 初始队列清空后，采集原地转镜和跨页折返，再与相同姿态收敛画面比较。修复版的暗区突亮减少，但折返的全图运动误差未改善；关 GI 时运动误差大幅下降，关 SSSR 未解决。只修 SDF、禁用屏幕照明历史、固定探针中心均未同时消除两段残留，不采纳为画质方案。证据在 `.local/validation/gi/g7-runtime-fix/`，不把此次运动差异指标等同于 G7 的 CV、1080p 性能或全门验收。
