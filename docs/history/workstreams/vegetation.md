---
id: history/workstreams/vegetation-assembly
state: history
verifies:
  files:
    - docs/design/eengine-vegetation-2026-11.md
    - docs/specs/oegpack-7.md
    - docs/performance/vegetation.md
    - engine/tools/asset-core/include/eengine_asset/OegPackFormat.h
    - engine/tools/asset-core/src/package/OegPackWriterV7.cpp
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/src/assets/OegPackV7.ts
    - engine/src/assets/geometry-product/VegetationSections.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/tools/cook-offline-scene.mjs
    - examples/integrated/pine-forest/main.ts
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
    - tools/pine-forest-pipeline/derive-vegetation-manifest.mjs
    - validation/labs/pine-forest/voxel-budget.mjs
---

# 植被工作线（P1–P5）

> 旧执行路线已作废。现行计划见 [植被执行工作线](../../workstreams/vegetation.md)；以下状态是历史快照。

## 状态（2026-11-25）

- **进度**：P1 包格式收尾进行中，P2–P5 未开始。前置工作 M0、M1、M2-0 已完成；M2-1 已完成 V7 写包、Web cooker ABI 13、Web 与原生 OEGPACK 7 逐字节一致（`bfccd5a6`）。P1-1（2026-11-25，决定 (28)）：OEGPACK 7 补网格 SDF 段，非植被 V7 包（原生 `--pack-format 7` 与 Web V5 pack）写 SDF，与 V6 逐字节一致；C++ / TS 读包同规则校验；V5 golden 已刷新。P1-2（2026-11-25，决定 (29)）：domain list 两段 cook 支持 `--pack-format 7`（第一段同时写 V4 精确叶子域与 OELOD005 V5 域，第二段写带 SDF 与 MASK 覆盖的 OEGPACK 7），同一 domain list 的 V6 / V7 SDF 段与解码页 SHA 一致；默认仍为 6。剩余：运行时切换、重 cook Pine/Zorah、删除 V6/V4。引擎运行时渲染代码尚未改动。
- **没跑的检查**：GPU 侧（VSM 共用实例、时域保护门控）未在开 VSM 的场景验证；Zorah 未重新 cook；契约测试锁隔离修复（`761fc12c`）只证明无新增失败，竞争未复现。
- **test:node 基线**（2026-11-25 本地运行）：失败 117–118 条，全部在已知清单，新增 0；`offline-catalog`、`web-cook-worker-host` 两条偶发。
- **分发测试**：`test:distribution` 通过（`667a8c39`），着色器目录用本地 spark `b9ea643a`，scope `local-evaluation`；公开分发需另行取得 Spark 着色器授权。
- **下一步**：P1-3——运行时加载器切到 OEGPACK 7（离线 domain list 默认格式在该步改为 7），再重 cook Pine、删除 V6/V4。Zorah 暂不重 cook（用户决定）：Zorah 本地旧包为 V6，P1-5 删除后需重 cook 才能加载，用户授权延后。
- **已知代价**：去掉体素层（决定 (27)）后，苔藓、蕨类、pine_cover 在中距离直接溶解进地面层，体积感变弱，由地面层（P4）与替身（P3）承接。
- 设计 2026-11-25 合并为一份；旧的架构 / 实现设计移入 `docs/history/design/`。工作区遗留：根批次修复在 `stash@{0}`（决定 I18，不提交）。
- 2026-11-25 提交信息统一改为中文，`54ba8c21` 起的提交号已变；重写前状态留在分支 `backup/pre-zh-msgs`。

## 目标与验收

目标与预算以[设计](../design/eengine-vegetation-2026-11.md)为准。测量条件：RTX 2060 SUPER 级、1920×1080、Pine 示例、TAA 开、同一次加载取全部指标。

| 指标 | 验收 |
| --- | --- |
| 顶层遍历种子（dense-forest / terrain-far） | ≤ 2 万（口径统一为切包产物的顶层单位数；14,872 与 18,459 两套口径在 M2-闭合前对齐） |
| 远景苔藓、地被实例数 | 0（地面层接管） |
| GPU：植被分类 + 遍历 | ≤ 1.0 ms |
| GPU：三角形光栅 | ≤ 3.0 ms |
| GPU：替身 | ≤ 1.5 ms |
| 8 个视角整帧 GPU | ≤ 16.6 ms |
| 替身 / 网格亮度比（正面光、背光、从上方） | 每项 0.95–1.05 |
| 轮廓 IoU（替身对网格） | ≥ 0.92 |
| 卡片几何化 | 世界容差 0.25 mm 为主判据；part 材质 IoU ≥ 0.95、MASK 域增长 ≤ 4 倍为 cook 硬门（不达即失败）；coarse-layer 材质 IoU 只报告。Pine 实测 part 最低 0.9519、MASK 3.45 倍（见 [性能 §2.11](../performance/vegetation.md)）；只覆盖 Pine |
| 溶解带闪烁（时域方差） | ≤ 纯网格基线 1.2 倍 |
| 运动路径 | 无洞、无可见跳变；帧时间 p95 ≤ 20 ms |
| Zorah 回归 | 运动 FPS 和画面不低于 OEGPACK 6 |
| 显存 | 替身完整级 ≤ 256 MiB，基础级全部驻留 |
| 画质 oracle | 已定义（性能 §2.11）：3 视角线性 HDR Rec.709 luma 亮度比、覆盖掩码 IoU、静止 64 帧溶解带时域方差比；参考图为同机同会话纯网格。代码 M2 闭合实现 |

## 当前设计

[植被设计](../design/eengine-vegetation-2026-11.md)；字节布局见 [OEGPACK 7 规格](../specs/oegpack-7.md)。

## 执行守则

1. 不做简化版：不跳过替身、不用固定距离代替误差切换、远景不用 billboard。
2. 运行时植被没有 MASK 材质；降不下来的材质只出现在部件 DAG 最细两级。
3. CPU 不做逐植物、逐部件的每帧工作，只做 cell 级以上的事。
4. 部件永远不是顶层实例，只经 `PART_REF` 在遍历里展开；下游（packet、光栅、表面、VSM）不感知部件。
5. 格式改动先改设计与规格，并在决策记录写明理由；不保留 OEGPACK 6 读取。体素位是保留位，必须为 0。
6. 切换互斥：网格与替身对同一像素只有一份表示回答（共享随机数 + PART_PROXY 不变量），有 oracle 守着。
7. 烘焙走引擎自己的材质程序。
8. 固定容量 + GPU 计数 + 溢出降级：溢出时提高植被 SSE，不出洞、不丢植物、不读回后再决定当帧工作量。
9. 测试节奏按 [VALIDATION](../VALIDATION.md)；数字只进[性能基线](../performance/vegetation.md)。
10. 移植 SmartImposter 先读本地副本（`.local/ref/SmartImposter`，fe2ac7cc）。


## 步骤

剩余工作按「能看到什么结果」分为 5 个阶段。汇报只按阶段说三件事：完成了什么、验收结果、还有什么风险。阶段内部怎么拆单由执行方自行管理，不写进本表；原细项编号（M0–M8）保留在[附录](#附录原细项编号对照)便于对照提交历史。

已完成的前置工作：M0、M1、M2-0（评审修复 1–10 项）全部完成；M2-1 的中立模块、V7 写包、Web cooker ABI 13、Web 与原生逐字节一致已完成（`43844495`…`bfccd5a6`）。

| 阶段 | 内容 | 验收 | 对应原细项 | 状态 |
| --- | --- | --- | --- | --- |
| **P1 包格式收尾** | 用新源码重新 cook 夹具，删掉 V6/V4 读取 | 数据层只剩 OEGPACK 7；夹具重 cook 后现有 oracle 全部通过；test:node 无新增失败 | M2-1 剩余部分（原 M2-1d） | 进行中（P1-1 SDF 段、P1-2 domain list 完成；P1-3 运行时切换、P1-4 重 cook、P1-5 删除 V6/V4 待做） |
| **P2 植被在运行时渲染出来** | 发布 VegetationScene 与植物侧表；派生帧实例；GPU 种子批；`PART_REF` 展开与溢出控制；计数器 | Pine 一次加载能渲染，种子、遍历达标，截图与全展开一致无洞；Zorah 回归改为用户使用 Zorah 时重 cook 后验证 | M2-2 … M2-6、M2-闭合 | 未开始 |
| **P3 远景替身** | 替身烘焙、图集池、替身光栅、DAG/替身溶解状态机、VSM 替身阴影 | 目标表中替身 GPU 时间、亮度比、轮廓 IoU、溶解闪烁达标；Pine + Zorah | M4-1 … M4-5、M4-闭合 | 未开始 |
| **P4 地面层** | 地面层烘焙与地面页；地形着色接地面层；散布物与粗层材质距离溶解 | 远景苔藓、地被实例为 0；过渡不可见（截图序列） | M5-1、M5-2、M5-闭合 | 未开始 |
| **P5 整体收口** | 流式（完整级图集、地面层页、PartInstance 页）；Pine 默认 TAA 与降级档；风；全量回归；文档定稿 | 目标表全部指标在同一次加载下达标；显存、运动路径 p95、闪烁、骨骼更新达标；结论并入领域文档，本页移入历史 | M6-1、M6-2、M7-1、M8-1 | 未开始 |

每个阶段完成：跑 `npm run check:quick`、`npm --prefix engine run build:test`、`node tools/test-node.mjs` 与本阶段 oracle，改本页「状态」，日志追加一条。收尾时结论并入 [Visibility](../domains/visibility.md)、[Virtual Assets](../domains/virtual-assets.md) 与性能基线，本页和日志移到 `docs/history/workstreams/`。


## 决策记录

- 2026-11-22：根因是 cluster 下限被实例数钉死；一句理由：离线统计与 SSE 对照一致。
- 2026-11-23：不参考 threejs-nanites；用户评价效果差。
- 2026-11-23：否决兼容现有架构的简化第一版；用户要求性能和效果优先。
- 2026-11-23（D1）：alpha 卡片在 cook 时几何化；运行时去掉 MASK。
- 2026-11-23（D2）：植被场景默认开 TAA；溶解依赖时域。
- 2026-11-23（D3）：格式只升级一次，位置量化并入；避免两次重 cook。
- 2026-11-23（D4）：替身图集靠流式和帧网格档位控内存；基础级常驻。
- 2026-11-23（I1–I2）：OEGPACK 7 / Product schema 6 / ABI V5；不保留 OEGPACK 6 读取，全部重 cook。
- 2026-11-23（I3–I7）：cook 三段（C++ 几何 → GPU 烘焙 → C++ 编码）；几何化在 C++；植被只走离线 OEGPACK 7。
- 2026-11-23（I8–I9）：植物 = 场景实例 + 侧表，部件 = GPU 派生帧实例；遍历记录不变。
- 2026-11-23（I10–I15）：替身用保守深度网格两遍 + 16 桶；VSM 表示按 clipmap 级选；GI 只用查询割（体素相关部分被 (27) 取代）。
- 2026-11-23（I16–I20）：位置量化每轴 16 bit；SmartImposter 忠实移植登记；根批次修复存 stash；风最后做；散布物斑块没有替身。
- 2026-11-23（M0-2）：X1 不通过改保守深度网格；X3 通过；X2 不通过转 D5。
- 2026-11-23（M0-4）：资产 flags 位 0–4、组 `PART_PROXY = 0x80`；V5 位置流 xy 前、z 后。
- 2026-11-23（M1-1）：AtlasPage 自然对齐、子表 8 字节对齐、空表 (0,0)；规格已同步。
- 2026-11-23（M1-2）：Pine 清单从冻结源推导（`derive-vegetation-manifest.mjs`）；重跑装配会改写冻结输入。
- 2026-11-23（M1-3）：覆盖率用引擎外观程序逐 texel 求值；容差改为世界空间 0.25 mm；增长 ≤ 8 倍走 part，否则 coarse-layer；Clipper2 + earcut 登记来源。
- 2026-11-23（M1-4）：部件 = 清单组件，只合并 < 1,024 三角形小组件；粗层移植 clod；E_proxy 取部件终端最大误差 × 最大缩放。
- 2026-11-23（M1-5）：宽 meshlet 高位流；容差 0.125 mm ÷ 最大缩放；步长按源图元选；验收按压缩后字节。
- 2026-11-23（M1-6）：散布判定加每实例 ≤ 4,096 三角形；斑块上限 262,144；斑块 / cell 划分在 JS；第 0 层不存拷贝（M1-4b 实施）。
- 2026-11-24：头部 272 / 280 给 GI SDF 段；植被包不写 SDF。
- 2026-11-24（M1-7 + M1-8）：合并为一个单元；bootstrap 规则按资产类别区分；写包实现决定 (1)–(10)，见[规格 §9](../specs/oegpack-7.md)。
- 2026-11-24 至 11-25：(11)–(26) 切包为物种包 + cell 包、PartInstance 下沉页数据区、导入表与 oracle 加固、无组 cell 包放行空格式表；逐条见[规格 §11 切包](../specs/oegpack-7.md)。
- 2026-11-25（M1-9）：(27) 去掉体素层；Pine 最差视角 6,395,886 砖远超 ≤ 50 万判据，M3 删除。
- 2026-11-25：植被文档合并为一份设计 + 本工作线，旧设计移入 `docs/history/design/`；评审发现排为 M2-0 前置；两份设计并存且与 (27) 不一致。
- 2026-11-25（P1-1，决定 (28)，用户授权）：OEGPACK 7 补网格 SDF 段，与 V6 内容逐字节一致。取舍 A 选 1：SDF 从量化前的精确叶子割（V4 等价 cook）生成，而不是从 V5 解码的量化位置生成（会在 r8 取整边界差 1，做不到逐字节）、也不从源三角形重做（另起一套生成路径）。取舍 B 选 (a)+(c)：段目录紧跟块目录、在植被段前；SDF 页在全部几何页之后，不占 64 MiB 首帧。理由：GI 结果与 V6 完全一致，GI 不回退；首帧预算不变。代价：V7 非植被 cook 每个资产多跑一次 V4 叶子 cook（cook 时间与峰值内存上升，未单独测量）。植被包（装配域、斑块域）仍不写 SDF：没有精确叶子。
- 2026-11-25（P1-2，决定 (29)，按授权直接决定）：domain list 迁 OEGPACK 7。第一段 `--domain-output` 在 `--pack-format 7` 下同一次 cook 写 `domain.oelod`（V4 精确叶子，只供 SDF，与 V6 逐字节一致，测试核对）和 `domain-v5.oelod`（OELOD005，CookedAssetV5，写后与第二段读入都按 V5 组 / meshlet / 顶点格式完整校验）；量化步长按 §3.5 取 0.125 mm ÷ 该 mesh 最大放置缩放，`meshInstanceScales` 提前到第一段之前，缩放写进 LOD 动作描述符（V6 描述符不变，已有缓存不失效）。第二段列表在 V6 五列后插入 V5 偏移、长度、路径（共 8 列），V4 叶子 + 缩放 + MASK 覆盖交 `BuildMeshSdfSection`，V5 资产交 `WritePackV7`；去重按 V4 资产身份，缩放取最大、覆盖率冲突时排除 MASK，与 V6 相同；同一几何的重复域若步长不同取最细步长。装配动作阶段名 `geometry-prototype-assembly-v7`，输入为每域 V4、V5 两个 blob。备选：第二段从 V4 叶子现场 cook V5（否：第二段是装配，重跑 LOD 违背两段分工）；只存 V5 域并从中解码叶子出 SDF（否：量化后 SDF 不能与 V6 逐字节一致，见 (28)）。代价：LOD 域缓存约翻倍；不同缩放的同一几何得到不同 V5 域（步长不同，不能共享缓存）。默认格式暂留 6，P1-3 运行时切换时改为 7。用户决定：Zorah 暂不重 cook；P1-5 完整删除 V6/V4，不保留旧读取路径；Zorah 本地旧包为 V6，删除后需重 cook 才能加载，用户授权延后；P2 验收中的 Zorah 回归改为用户使用 Zorah 时重 cook 后验证。
- 2026-11-25：用户授权今后格式 / 实现取舍按推荐方案直接决定，选项与理由写入本节与提交信息；只有会导致 GI 或现有功能回退、或必须放宽断言时才停下。
- 2026-11-25（P1-3 前置，只新增不接入）：新增 `engine/src/shaders/geometry_source_decode_v5.ts`（V5 meshlet 头 56 B、位置含 widePosition、法线、切线含符号编码 1/2、uv0/uv1、颜色；常量全取自 `GeometryLayoutV5.generated.ts`），现有着色器与运行时未改。GPU oracle `geometry-source-decode-v5` 通过（5 个 meshlet / 239 顶点，位置、uv、切线符号 1912 通道逐位一致，法线 / 切线 xyz / 颜色与现有 CPU 解码最大误差 5.96e-8）；实测布局与给定 V5 布局一致。现有 CPU `decodeFloat16` 把 half -0 读成 +0，oracle 按原始位补回符号以保持逐位比较（未改该函数）。核实：OegPackV7 用 `decodeGroupHeaderV4` 解组头与 V5 组头逐字节一致（C++ `using GroupHeaderV5 = GroupHeaderV4`，64 B 每字节恰属一个字段，合同测试 `group-header-v5-v4-identity`）。P1-3 剩余：着色器解码接入（含 `world_ray_geometry.ts`）；CPU 页解码 7 个文件换 V7；约 25 个文件 V4→V5 ABI；离线默认格式改 7；V6 测试辅助迁 V7；GI GPU oracle。

## 待验证问题

1. 网格深度误差（0.12R 薄壳）对 SSR、AO、接触阴影的影响 —— 需 M4 闭合截图对比与误差统计。
2. VSM 替身阴影只画深度网格时树冠多层透光的亮度损失 —— 需 M4-5 亮度比实测。
3. 卡片几何化在本引擎的实际加速比 —— 需 M2 闭合光栅计时（几何化前后）。
4. coarse-layer 材质（moss、fern、pine_cover）近处 alpha 测试成本与粗层过渡 —— 需 M2 闭合计时与截图。
5. 量化位置在屏幕空间效果里是否可见 —— 需 M2 闭合截图对比。
6. 部件合并阈值（`mergeTris`、直径比）对剔除效率的影响 —— 需 M2 闭合两档对照计数。
7. 仰角低于 −10° 强制 DAG 的代价 —— 需山谷仰视视角 GPU 计时。
8. 替身切换阈值 τ 的标定 —— 需 M4-4 亮度与轮廓对比。
9. VSM clipmap 级切换时页损伤频率 —— 需 M4-5 运动路径计数。
10. Zorah 重 cook 的时间与磁盘 —— 需 M2-闭合前实测。
11. 斑块量化域坐标原点与 >2.42 km 误差界（F7） —— 需读 cook 端取值代码或加大坐标测试。
12. `maxPartInstances` 默认值、`contentHash` 是否裸 SHA-256（derive 重算 gltfSha256 的前提） —— 需源码核实。
13. `foliage-coverage` 失败是测试过时还是回归 —— 需 `git log -L` 找到 VSM stride 改动提交。
14. `Fsr3UpscalerRuntime.ts` 收到 foliage 标记后的接线 —— 需读函数体确认。
15. 三角形光栅 3 ms 预算（中景上界约 4.7M 三角形） —— 需 M2 闭合 GPU 计数。
16. GI SDF 与体积雾和植被的交互 —— 需在设计里补方案后由 GI 工作线确认。

## 附录：原细项编号对照

只用于对照提交历史；进度以上方阶段表为准。提交号为 2026-11-25 中文化重写之后的新号。

证据为 2026-11-25 只读评审的本地报告（未入库）；结论已写入[植被设计](../design/eengine-vegetation-2026-11.md)。

| 步骤 | 内容 | 完成标准 / 检查 | 状态 |
| --- | --- | --- | --- |
| M0-1 | 根批次修复存 `stash@{0}` | 工作区干净 | ✅ |
| M0-2 | 平台试验 X1–X3 | 结论进基线 | ✅ `62186b97` |
| M0-3 / M0-4 | 来源账本；V5 布局文件与位号 | 账本齐全、生成文件可编译 | ✅ `8d016d2b` |
| M1-1 / M1-2 | V5 结构；装配清单 | 契约往返；17 装配、1,824 株逐位还原 | ✅ `51d826ea` |
| M1-3 | 覆盖率描述符 + 卡片几何化 | 6 个 MASK 材质可降（阈值见 M2-0-10） | ✅ `3185cf56` |
| M1-4 | 部件合并 + 装配粗层 DAG + PART_PROXY | 单根、互斥不变量 oracle | ✅ `2fdc69bd` |
| M1-5 | 位置量化 | 无裂缝；压缩后 −24.7% | ✅ `f4b91811` |
| M1-6 | 散布物斑块 + Cell + Release 侧表 | 868,940 放置精确还原 | ✅ `1bf1b45d` |
| M1-4b | 粗层第 0 层不存拷贝 | 不变量 oracle；基线 2.13 | ✅ `ee7e9d8e` |
| M1-7 + M1-8 | OEGPACK 7 写包与双侧校验；切包 | 首帧 10.1 / 6.4 MiB ≤ 64 MiB；oracle 2 正 16 反 | ✅ `b75f54d8`…`255f830e`、`5619d1f5`…`22c0ff59` |
| M1-9 | D5 判定 | 决定 (27) 去体素 | ✅ `76dc946c` |
| **M2-0-1** | 校验器双向补齐：PART_REF 序号 < 域 `partInstanceCount`（F1）；序列化后复查 `maxParentError = G₀` 单调（F2，`GeometryCooker.cpp:1510`）；TS 的装配 / 域 / PartProxy 语义检查移植到 C++，C++ 逐页深度检查移植到 TS（F3） | 每条规则一个 oracle 反例，C++ 与 TS 拒绝信息命中同一规则 | ✅ 未提交：9 个新反例双边同文拒绝（`vegetation-pack-v7.test.mjs`） |
| M2-0-2 | 体素保留位拒绝非 0（F8）：资产掩码 `0x17`、组掩码 `0xbf`、装配标志拒 bit2；写包、C++ 读包、TS 读包三处 | 三个反例双边拒绝 | ✅ 资产/组/装配位双边反例（装配 bit2 于 M2-0-3 用 cell 包补齐） |
| M2-0-3 | V1：`VegetationSections.ts:637` 资产序号减导入偏移 | 带导入 + Assembly 的正例通过 | ✅ 域资产序号减导入资产数再查 AssetToAssembly（TS + C++ 读包）；cook 写 Assembly/AssetToAssembly，cell 包正例双边通过 |
| M2-0-4 | F15：只含终端 PART_PROXY 域、无格式的包不误拒（同决定 (26) 一类） | 正例通过；有组却无格式仍拒 | ✅ `8e14a6e3` `8b2cd5ee`：仅 PART_PROXY 组可空格式表、PART_PROXY 组 format id 须为 0；正例 + 2 反例双边一致 |
| M2-0-5 | stage-a 变换文本改为位精确（`%a` 或 u32 位模式，保住 −0） | 放置逐位还原测试（不只是数值相等） | ✅ `54ba8c21`：`c` 行写 f32 位模式，逐位测试 3/3；原生端到端 −0 读回测试待补 |
| M2-0-6 | V4 cook golden 哈希清单入库 | test:node 门禁比对 4 场景 918 文件 | ✅ `f7f622a4`：逐字节比对，两次 cook 一致，test:node 新增失败 0；M2-0-5 端到端 −0 读回 `f594478f` |
| M2-0-7 | scene-assembly-input：实例化节点不再静默丢几何（S1）；归一化整型 ROTATION/SCALE 按类型读（S2） | 两个合同测试反例 | ✅ `c3da908c`：S1/S2 合同测试 5/5，Pine 输入不变 |
| M2-0-8 | 绑定数检查 `banks+9` → `banks+10`（`ViewGeometryExecution.ts:74`，实际 14 个存储缓冲） | 检查与布局一致的单测 | ✅ `dde1c229`：上限从绑定布局推导（`banks+10`），真机 GPU 未验 |
| M2-0-9 | 设计修正（先改设计再动代码）：派生槽溢出不出洞（F14，第 0 层无 cluster 兜底）；VSM 分视图派生区或停在粗层（共用 `main.instances`）；时域保护门控改为「有 hashed 路由或存在 VegetationScene」，溶解与替身覆盖率也设覆盖率位；种子溢出改为提高 SSE，不计入 `plant_culled`；删除 §6.2 第二次 HZB 构建 | 设计对应章节已改；派生容量缩小的 GPU oracle 用例写好（M2-5 跑） | ✅ `6755cd45`：设计已改（F14 回退父粗层、种子溢出计 seed_overflow 提 SSE、VSM 停粗层、删第二次 HZB）；GPU oracle 骨架 7 条断言，M2-5 注册并跑 |
| M2-0-10 | 卡片阈值重新标定 + 画质 oracle 定义；cook 达不到即失败，不再静默退回 0.5 | 目标表新口径；cardify-scene 阶梯 / 模式选择有测试 | ✅ `b1ccbd67`：part IoU ≥ 0.95、MASK ≤ 4 倍硬门，不达 cook 失败；卡片契约 6/6，V4 golden 通过 |
| M2-1 | TS 加载 OEGPACK 7 / ABI V5，删 V6/V4 读取；Web cooker 升 V5 | 夹具重 cook 后现有 oracle 通过 | 部分完成：`43844495` `9d8e505f` `4be61896` `0684d4d8` `bfccd5a6`；剩余并入 P1 |
| M2-2 | 发布 VegetationScene、植物侧表、`instanceToPlant` | 契约测试 | 未开始 |
| M2-3 | 派生帧实例 + 派生 identity + `eengine_frame_instance_build` | `vegetation-part-ref` oracle | 未开始 |
| M2-4 | V1/V2/V2b + GPU 种子批（DAG / OUT 两态） | 种子数达标 | 未开始 |
| M2-5 | `PART_REF` 展开 + 溢出控制（作为一个原子单元切换） | 截图与全展开一致、无洞；派生容量缩小 oracle 通过 | 未开始 |
| M2-6 | 计数器与 DevTools 范围 | 报告可见全部新计数 | 未开始 |
| M2-闭合 | Pine 一次加载 + Zorah 回归（先重 cook） | 种子、遍历达标；Zorah 不回退 | 未开始 |
| M3 | 已删除：D5 去体素层（决定 (27)） | — | — |
| M4-1 | 阶段 B 替身帧 + 可见度网格 + 保守深度网格；阶段 C mip、BC、装页 | 同机逐字节可复现 | 未开始 |
| M4-2 | ImpostorAtlasPool（基础级） | 绑定与页表契约 | 未开始 |
| M4-3 | 替身光栅：保守深度网格两遍 + 16 桶间接绘制 | `vegetation-impostor` oracle；2000 株 ≤ 1.5 ms | 未开始 |
| M4-4 | DAG/BOTH/IMPOSTOR 状态机 + 共享随机数溶解；τ 标定 | `vegetation-dissolve` oracle | 未开始 |
| M4-5 | VSM 替身阴影 + clipmap 级切换与页损伤 | 亮度比达标、损伤频率有界 | 未开始 |
| M4-闭合 | Pine + Zorah | 远景指标达标 | 未开始 |
| M5-1 | 地面层烘焙与地面页（先在设计里定字节布局与烘焙规则） | 颜色与散布物平均色一致 | 未开始 |
| M5-2 | 地形着色接地面层；散布物与粗层材质距离溶解 | 过渡不可见（截图序列） | 未开始 |
| M5-闭合 | Pine | 远景苔藓、地被实例 0 | 未开始 |
| M6-1 | 完整级图集按需上传 + 预算 + 每帧上传上限 | 运动路径无卡顿（单次上传不吃掉 p95 余量） | 未开始 |
| M6-2 | 地面层页流式；PartInstance 页按 cell 流式；真实规模首帧超限测试 | 显存达标 | 未开始 |
| M7-1 | Pine 默认 TAA + jitter；历史规则；降级档 | 闪烁指标达标 | 未开始 |
| M8-1 | 风：骨架、方向模板、刚性绑定、包围盒扩张 | 骨骼更新 ≤ 0.2 ms | 未开始 |
- 2026-11-25（P1-3 前置二，只改 CPU 辅助与 oracle，不切运行时）：修 CPU half 解码符号：`decodeStoredVertexComponent` 在 bias 为 0 时不再加 0（-0 + 0 = +0 曾把 0x8000 折成 +0），与 WGSL `unpack2x16float` 逐位一致；oracle `geometry-source-decode-v5` 删掉补符号的绕行，宽位置 y 高位测试值 0xff→0x7f，|origin+offset| 收回 2^24 契约内。验证：check:quick 通过；build:test 后 test:node 已知 118、无新增；GPU oracle geometry-source-decode-v5 PASS（5 meshlet / 239 顶点 / 1912 通道逐位，最大误差 5.96e-8，NVIDIA Turing）。P1-3 运行时切换未做（本次额度不足以在一个提交内完成着色器 + CPU 7 文件 + 约 25 个 V4→V5 消费方 + 默认格式 7 + V6 辅助迁移 + GI oracle，按规则不留半成品）。剩余清单不变：着色器接入（virtual_geometry_product.ts 组头 / meshlet 头改 V5 56 B、geometry_source_decode.ts 的 frame_vertex_* 改用 V5 片段并提供 geometry_v5_word、world_ray_geometry.ts），删除 V4 解码；CPU 页解码 7 文件换 OegPackV7；约 25 个 GeometryAbiV4 消费方迁 V5；cook-range-gltf-scene.mjs 与原生 cooker 默认 7；V6 测试辅助迁 V7；GI GPU oracle。卡点：仅额度，无技术阻塞。
