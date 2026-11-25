---
id: history/workstreams/vegetation-assembly-log
state: history
verifies:
  files:
    - docs/workstreams/vegetation.md
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
    - examples/integrated/pine-forest/main.ts
---

# 植被工作线施工日志

> 已封存，不再追加。新路线的记录见 [植被执行日志](../../workstreams/vegetation-log.md)。

只追加。每完成一步（或一次有结论的实验）写一节，不超过 10 行：做了什么、实测数字（链接性能基线）、和验收对比、遗留问题。当前进度和下一步看[植被工作线](vegetation.md)的「状态」。

## 诊断：实例数下限（2026-11-22）

- 离线：从冻结源和 `geometry-cook.json` 统计，194 个图元几乎都能简化到 1 个根组，问题不在单资产简化。
- 运行时：对照工作树（65460e1c），同一视角 SSE 4 与 SSE 10 万对比，遍历节点数几乎不变，cluster 只少一半左右（数字见性能基线「Pine Forest 实例下限诊断」）。
- 结论：cluster 下限被 207 万个顶层实例钉死。
- 临时脚本在 `.local/forest-diag-*.mjs` 和对照工作树的 `validation/labs/pine-forest/forest-diag-sse.mjs`，未提交。

## 源数据还原（2026-11-23）

- `placement-identities.u32.bin` 可以按（原型、根序号）把 2,068,190 行还原成 881,660 株：其中 1,824 株是 17 种组合树（每株 181–2,138 个组件），约 87 万株是 0.2–0.4 m 的微小散布物。
- 同一原型的所有根共用一个组件模板，所以装配 = 原型。
- 全细节场景中 alpha 卡片占 96.8% 的三角形（pine_twig 53%、fir_twig 36%、moss 7%），唯一卡片三角形约 98 万。

## 调研与设计（2026-11-23）

- 读完 SmartImposter 源码（本地副本 `.local/ref/SmartImposter`，fe2ac7cc，MIT）、UE 5.8/5.9 Nanite Foliage 与 Assemblies 文档、《巫师 4》Unreal Fest 植被分享转录。
- 写定[架构设计](../history/design/eengine-vegetation-architecture-2026-11.md)和[实现设计](../history/design/eengine-vegetation-implementation-2026-11.md)；用户确认 D1–D4，其余实现层决策 I1–I19 见工作线决策记录。
- 下一步：M0-1、M0-2。

## M0-1：存 stash（2026-11-23）

- 根批次修复的 6 个文件存为 `stash@{0}`（`vegetation-m0: root-limit fix (not committed)`），旧的两个 stash 顺延为 `{1}`、`{2}`。工作区只剩本工作线的文件。

## M0-2：平台试验 X1–X3（2026-11-23）

- 新增 `validation/labs/vegetation-platform/`（独立 WebGPU 页，不加载引擎）：X1、X1c、X2、X2b、X3。数字见性能基线「植被平台试验 X1–X3」。
- X3 通过。X1 不通过：写 `frag_depth` 慢 2.6–14.7 倍，分桶软件早退只降到 2.5–7 倍；备选 X1c（保守深度网格两遍）2000 株 1.0–1.3 ms、与顺序无关 → I13 已改。
- X2 不通过：100 万块砖计算两遍 3.1–6.1 ms，"遮挡跳过 + 普通写"更慢，硬件屏幕四边形 1.4–2.8 ms，立方体 4.4–11.7 ms → D5 待定。
- 写 X1c 的格式时发现斑块替身不可行（Pine 约 2,500 个唯一斑块）→ I20。
- 测量噪声：X2 树冠成团四次运行里有一次三遍同时变慢（12.8 ms），硬件变体两次运行之间差别较大，表里给范围。

## M0-3、M0-4：来源账本与 V5 布局（2026-11-23）

- D5：用户确认格式先预留，M1-9 用 Pine 真实 cook 数据判定；规则写进实现设计「平台试验」。
- M0-3：`docs/porting/renderer.md` 登记 SmartImposter（MIT，fe2ac7cc，计划移植，未落地）和 UE / 《巫师 4》公开资料（只作参考）。
- M0-4 核对 V4：资产 flags 全部未用（写包、读包都要求 0）；组 flags 位 6、7 是保留位（OEGPACK 6 拒绝 `0xc0`）；顶点格式记录第 12–15 字节保留。
- 新增 `engine/tools/asset-core/geometry-layout-v5.json`，生成器改为同时生成 V4 和 V5；V4 的两个生成文件逐字节不变，`--check` 通过。V5 还没有消费者。

## M1-1：V5 结构（2026-11-23）

- C++：`GeometryAbi.h` 加 V5 顶点格式（量化，z 流在 4 字节流之后）、56 B meshlet 头、`PART_REF`、资产 / 组标志、体素簇头 / 砖 / 属性；`OegPackFormat.h` 加 352 B 的 `OegPackHeaderV5`；新文件 `VegetationFormat.h` 放植被段 11 张表和 Release 的 PlantRecord / CellRecord，全部有 `static_assert`。
- TS：`GeometryAbiV5.ts`（头部尾段、顶点格式、meshlet、体素、量化解码 oracle）和 `geometry-product/VegetationSections.ts`（目录规范布局与校验、各记录编解码、整段解码时检查全部跨表引用）。
- 契约：`vegetation-format-v5.test.mjs` 编译 C++ 版式 oracle，用同一组样例值做 C++ → TS、TS → C++ 双向逐字节比对（1,456 B），另有 PART_REF 互斥、量化无裂缝、体素属性序号、11 类损坏拒绝等 8 项，全部通过。
- 改了实现设计 §3 的几处细节（见决策记录 M1-1）。

## M1-2：装配清单（2026-11-23）

- 新增 `engine/tools/vegetation/assembly-manifest.mjs`（格式、校验、变换工具）、`scene-assembly-input.mjs`（通用 glTF）和 `tools/pine-forest-pipeline/derive-vegetation-manifest.mjs`（Pine，从冻结源推导，约 15 s）。
- Pine：2,068,190 行 = 装配 1,188,354 + 散布 878,520 + 普通 1,316。17 个装配、1,824 株（与诊断一致），每株组件集合与模板完全一致；全部装配行 植物 × 部件 与冻结放置的最大误差：线性 1.2e-7，平移 7.6e-6 m。散布 66 个原型，变换逐位拷贝。被接管的 352 个节点的实例数正好等于移走的行数。产物在 `.local/pine-vegetation/manifest-v1/`（75 MB，未入库）。
- 第一次规则（≥ 1,000 株）留下 19,083 个普通实例，超过 2 万的种子目标，所以改成 ≥ 32 株（见决策记录）。
- 契约：`vegetation-assembly-manifest.test.mjs`（合成场景的装配识别、嵌套出现、实例化散布、11 类清单损坏拒绝、变换容差）通过。
- 测试清单刷新：118 条已知失败全部分类（2 条过时测试、2 条偶发、删除 46 条已通过），`test:node` 退出码 0。

## M1-3：覆盖率描述符 + 卡片几何化（2026-11-23）

- `coverage-descriptor.mjs`：用引擎外观程序把每个 MASK 材质的 alpha 求值成 `.ecov`；Pine 的 6 个全部可降（fir_twig 是两张贴图，54 s）。
- asset-core 新增 `Cardify`（marching squares → 闭合 DP → Clipper2 求交 → earcut）和 `cardify` 子命令；vendor Clipper2 2.0.1、earcut 2.2.4（哈希校验，来源账本 GEO-CARDIFY）。
- 第一版按原设计（0.5 texel、逐三角形 ×8 加倍）：总增长 6.67 倍，moss IoU 0.94；改成按材质标定 IoU 后 8.81 倍；再加 0.25 mm 世界容差和模式选择后 3.45 倍（见决策记录 M1-3、性能基线 2.9）。
- 契约：`vegetation-cardify.test.mjs`（合成图 IoU 0.994、面积、线性属性精确复现、绕序、线程数无关、6 类损坏输入拒绝、外观程序求值的建表 / 逐 texel / 不可降三条路径）通过。
- 遗留：part 模式的结果还没接进 cook（M1-8 阶段 A 编排）；coarse-layer 的粗层几何化在 M1-4。

## M1-4：部件拆分 + 装配粗层 DAG + PART_PROXY（2026-11-23）

- asset-core：`AssemblyCook.h` / `src/vegetation/AssemblyDag.cpp`（部件拆分、粗层构建、不变量校验、报告）；`GeometryCooker.cpp` 加终端 cluster 捕获和 `BuildCoarseClusterLodV5`（clod 循环、调用方给第 0 层、sloppy 回退）；新子命令 `vegetation-assembly <job> <out>`。JS 编排 `engine/tools/vegetation/assembly-stage-a.mjs`（按 M1-3 的模式选部件原型和覆盖率图）。
- Pine（`.local/pine-vegetation/assembly-v1/`，22 s，其中部件 cook 9.5 s）：77 个部件资产，17 个装配、62 个材质域，每个域 1 个根 cluster，最多 16 级；每个装配 167–2,112 个部件实例；435 个小组件被合并；`ValidateAssemblyDomainV5` 共 709,564 次检查，0 个无效域。第 0 层合计 336 万三角形，更粗层 332 万（见待验证问题 12）。
- 契约：`vegetation-assembly-dag.test.mjs` 编译合成 oracle（60 张不相连卡片的枝条 × 300 个实例 + 一个球）：单根、10 级、4,030 次不变量检查，7 类损坏（E_proxy ±1 ulp、第 0 层误差 −1 ulp、粗 cluster 误差不一致、第二个根、代理号指错、组误差低于成员、cluster 丢失）全部被拒绝；部件拆分不丢三角形。

## M1-5：位置量化（2026-11-23）

- C++：recipe 新增 `uniform-pow2-u16-v1` 和 `positionStepLog2`（V4 recipe JSON 和资产 id 不变）；`CookGeometryAssetV5` 和 V4 共用同一个 LOD 构建，只在序列化时分叉（`QuantizeDomainV5`、`SerializeGroupV5`，56 B meshlet 头、u16 xy + z 流、宽 meshlet 高位流，误差和包围体加 δ）；`PositionQuantization.{h,cpp}` 解码校验；`geometry-v5-report` 子命令。TS：`decodeMeshletPositionsV5`。布局 JSON 加 `meshletFlags` 和 `positionHighWidth`，V4 生成文件不变。
- Pine（`quantization-report.mjs`，194 个图元，12 线程 8 分钟，产物 `.local/pine-vegetation/quantization-v1/`）：0 失败，1,157 万次共享顶点比对没有一处裂缝，最大误差正好到界（√3/2·q）；解码后 670.4 → 541.4 MB（−19.2%），压缩后 446.9 → 336.6 MB（−24.7%），顶点字节 −21.5%；宽 meshlet 5,914 / 209,432。0.25 mm 对照见决策记录。数字见性能基线 2.11。
- 契约：`vegetation-position-quantization.test.mjs`（球体两个材质域 + 200 m 地形：无裂缝、误差 ≤ q/2、包围体、宽 meshlet；地形左右两块分别 cook，共享列 161 个顶点逐位相同；确定性与线程数无关；6 类损坏全部拒绝；TS 解码窄 / 宽两组与 C++ 逐位一致）通过。

## M1-6：散布物斑块 + Cell + Release 侧表（2026-11-23）

- 新增 `engine/tools/vegetation/cells.mjs`（斑块切分、斑块原点、cell、PlantRecord / CellRecord / 实例行，用 `VegetationSections.ts` 编码）；散布判定挪到 `assembly-manifest.mjs::SCATTER_RULE` 并加三角形上限；asset-core 作业支持 `patch` 记录；`assembly-stage-a.mjs --layout --patch-every`。
- 第一版（5 万三角形上限、无散布三角形上限）：13,850 个斑块，5,840 个不足 64 个实例，最大 50 万三角形（单个 fir_sapling）→ 改规则（决策记录 M1-6），清单重新推导为 `.local/pine-vegetation/manifest-v2/`（散布 868,940、普通 10,896）。
- Pine（`.local/pine-vegetation/layout-v2/`，9 s）：2,152 个斑块（实例 11 / 427 / 512，三角形中位数 19.7 万），61 个 32 m cell，PlantRecord 3,976 条（树 1,824 + 斑块 2,152），实例行 16,307；868,940 个散布放置全部精确还原，±0 差异 0，1,877 个轴用了 o = 0。
- 斑块粗层抽样（`.local/pine-vegetation/patch-sample/`，54 个斑块、257 个材质域，100 s）：全部单根、不变量 439 万次检查通过；但第 0 层每实例 1,042 个三角形，外推不可承受（决策记录 M1-6）。修过一个问题：稀疏卡片按部件误差几何化会丢光所有三角形，改为逐级减半容差重试。
- 契约：`vegetation-cells.test.mjs`（对抗坐标下每个放置恰好进一个斑块、斑块不跨 cell、f32 斑块 × 部件精确还原、−0 被报告、原点回退、记录编解码、行和植物连续、排序、标志与绘制距离、`lod_for` 和散布规则）通过；`vegetation-assembly-manifest.test.mjs` 仍通过（`meshTriangles` 支持无索引图元）。

## M1-4b：粗层第 0 层不存拷贝 + 斑块粗层（2026-11-23）

- asset-core：`BuildCoarseClusterLodV5` 的第 0 层按部件实例分组（`meshopt_partitionClusters` 按实例包围中心，一个实例的终端 cluster 全在同一组），第 0 层组成为没有 cluster 的 PART_PROXY 组（误差 G₀、包围体、成员实例），存储从第 1 层开始；`PartRefRecordV5` 加切换误差和代理组；作业加 `firstSimplifyRatio`（斑块 1/8）和 `groundHandoff`（斑块里的 coarse-layer 材质：不建组，切换误差 E_h = max(E_proxy, 包围半径)）；只有一个终端 cluster 的域建一个终端代理组（FLT_MAX）。`ValidateAssemblyDomainV5` 按实现设计 §5.6 的新不变量重写。实现设计 §3.8 PartProxyRecord、§5.6 同步。
- 契约：`vegetation-assembly-dag.test.mjs` 的 oracle 加了：第 0 层分成多个 PART_PROXY 组且不存储、PART_REF 在代理组处切换、斑块 1/8 首级三角形不到默认的一半且仍单根、地面层接管域不存任何几何；损坏用例改为切换误差 −1 ulp、E_proxy 高于切换误差、实例在两个 / 零个代理组、代理组里存了第 0 层拷贝、cluster 丢失、粗层域标成地面层接管等，全部被拒绝。`vegetation-cells`、`vegetation-position-quantization` 仍通过（7 / 7，57 s）。
- Pine 全量（`.local/pine-vegetation/coarse-m14b-full/`，17 个装配 + 2,152 个斑块，12 线程，cooker 24.9 s / 合计 43.6 s）：不变量 1,343,706 次检查，0 个无效域。树：62 个域全部单根，存储粗层 332 万三角形（第 0 层 336 万只在内存）。斑块：10,250 个域，4,256 个建粗层（单根，最多 9 级）、5,994 个地面层接管；存储粗层 106 万三角形，对比 M1-6 外推的 8.96 亿 / 67 min。数字见性能基线 2.13。
- 遗留：粗层写包字节在 M1-8 组序列化后计；地面层接管实例（819,946 个，苔藓和蕨类为主）的中距离表示随 D5（M1-9）。

## M1-7 + M1-8：OEGPACK 7 写包、校验与 Pine 全量（2026-11-24）

- asset-core：`WritePackV7` / `ValidateOegPackV7File`；CLI `vegetation-assembly --pack` 写闭合包，摘要加 `firstFrameOverLimit`。TS `openOegPackV7`。决定 (7)–(10) 见决策记录。
- 契约：`vegetation-pack-v7.test.mjs` 改用 `engine/tests/fixtures/vegetation-pack-v7`（约 38 KB），1 正 7 反（新增非 bootstrap 页块落进首帧范围），C++ 与 TS 一致拒绝。
- Pine 全量（12 线程，44.9 s）：包 279.7 MB，首帧 130.8 MB（超 64 MiB；bootstrap 页 6,799 个 14.7 MB，其余为常驻元数据），C++ / TS 全页校验通过。数字见性能基线 2.14。
- WASM 产物按 ABI 11 重发，`test-node` 退出 0。
- 遗留：首帧超限需切 cell 包、PartInstance 流式（M1-9 前）；V4 codec 2 同几何体积对照未做。

## 2026-11-25 切包闭合（块 1–4）

- 格式 / C++ / TS / CLI 拆包 / oracle / wasm 依次落地（决定 11–24）；oracle 加固为 16 个反例双边命中目标规则（决定 25，ed09c375）。
- Pine 全量切包：物种包 143.9 MB 首帧 10.1 MiB；24 个 cell 包首帧最大 6.4 MiB；合计 281.1 MB；无组 cell 包放行空格式表（决定 26，22c0ff59）。数字见性能基线 2.15。
- V4 cook 输出逐字节一致（4 场景 918 文件）。下一步 M1-9 D5 判定。

## 2026-11-25 M1-9 D5 判定与 M1 闭合

- plantScale 隔离：物种包 +0.41%、首帧 +0.07%、cell 包不变（基线 2.15，8d638781）；test-node 多出的 1 条是已知 flaky offline-catalog（native-cooker-temp）。
- D5：voxel-budget.mjs 在 Pine 18,459 个顶层单位、8 视角代理割：最差 6,395,886 砖（判据 ≤ 50 万），三角形/砖 0.15–0.74（判据 ≥ 4）→ 去掉体素层（决定 27），M3 删除。
- M1 闭合核对表与遗留清单写进工作线；M2 暂停等待用户指示。

## 2026-11-25 文档：合并为单一设计并重写工作线

- 架构设计与实现设计合并为 docs/design/eengine-vegetation-2026-11.md，旧两份移入 docs/history/design/。
- 工作线按模板重写：状态一屏、M0/M1 一行一步带哈希、新增 M2-0 评审修复（证据为本地评审报告，未入库）、M3 标删除。
- 决策压缩为一行一条，(11)–(27) 链接 OEGPACK 7 规格；待验证问题重编号，去掉已关闭与体素项。
- 检查：未跑（只改文档）。test:node 基线 pass 1113 / fail 119，新增 1 条 web-cook-wasm-artifact 收据过期。

## 2026-11-25 M2-0-1 校验器双向补齐

- F1：两侧读包查 PART_REF 序号 < 所在域 `partInstanceCount`，域资产无 AssemblyDomain 记录即拒。
- F2：序列化后复查 PART_REF `maxParentError` 与本域 PART_PROXY 组的 query 图误差按位相等，且 ≥ PartProxy 表 E_proxy；ground handoff 跳过。
- F3：TS 装配 / 域 / PartInstance / PartProxy / 替身表语义检查移植到 C++；C++ 逐页深度检查（组头、meshlet、三角索引、量化顶点在包围盒内、query 页、叶子双射、页 identity）移植到 TS。
- 现行 cook 不写 PartProxy 表（计数 0），E_proxy 复查只在表存在时生效。
- 证据：`vegetation-pack-v7.test.mjs` 新增 9 个反例，C++ 与 TS 错误文本完全一致。

## 2026-11-25 M2-0-2 体素保留位拒绝非 0

- 资产 bit3、组 bit6、装配 bit2 改名 reservedMustBeZero；掩码 0x1f→0x17、0xff→0xbf、装配 0x1f→0x1b（layout JSON 与生成文件同步）。
- 写包前检查资产 / 组 / 装配记录；C++ 读包（OegPackWriterV7、DecodedGeometryProduct）与 TS 读包（OegPackV7、decodeAssemblyRecord）拒绝。
- 证据：vegetation-pack-v7 反例 9→11，资产 / 组位双边报错一致；装配 bit2 只有 TS 手构记录反例，C++ 侧缺带 Assembly 的测试包。
- 重建原生 cooker 与两份 Web cooker WASM，收据已刷新；check:quick 五项通过。

## 2026-11-25 M2-0-3 V1 资产序号减导入偏移

- 根因：AssemblyDomain.asset 是 §3.11 序号（导入资产在前），AssetToAssembly 按本包资产索引；TS 与 C++ 读包（OegPackWriterV7.cpp）直接用序号索引。DecodedGeometryProduct / AssemblyDag 无此索引。
- 修复：两侧先减导入资产总数并做越界检查；cook（cli/main.cpp）新写 Assembly 与 AssetToAssembly 表。
- 复现：回退 TS 修复后带导入的 cell 包正例失败（pass 1 / fail 1），恢复后 2/2。
- 新增 cell 包装配 bit2 反例，C++ 与 TS 报错一致；F1 反例同步搬 AssetToAssembly 映射。
- 写包侧 bit2 反例未补：cook 不会产出该位，测试无法从 CLI 构造非法写包输入。
- WASM 不重建：改动的 C++ 文件不在两份收据 inputs 内，收据仍有效。

## 2026-11-25 M2-0-4/5/7/8（调度员 + 后台接力）

- M2-0-4 `8e14a6e3` `8b2cd5ee`：仅 PART_PROXY 组的包可空格式表；PART_PROXY 组 format id 须为 0；正例在 TS 产物上撤修复可复现失败，C++ 侧未撤修复复现。
- M2-0-5 `9ae87c7e`：stage-a `c` 行写 f32 位模式，十进制仍可读，拒 NaN/Inf；golden 清单须在此后生成。
- M2-0-7 `c3da908c`：实例化节点不并入部件（S1），实例访问器按类型解码（S2）。
- M2-0-8 `dde1c229`：存储缓冲上限从布局推导，实际 `banks+10`。
- 遗留：原生端到端 −0 读回测试；全量 test:node 未跑。

- M2-0-6 `ee3dae25`：V4 golden 清单 4 场景 918 文件入 test:node 门禁；并行 cook 约 45 s；更新须 `node tools/v4-cook-golden.mjs --twice --update`。M2-0-5 端到端读回 `cecfdbbd`。

- M2-0-9 `bfb1b7c0`：设计修正 + 派生溢出 GPU oracle 骨架（未注册，M2-5）。M2-0-10 `8cff6c98`：卡片门禁重标定，不达 cook 失败；画质 oracle 定义。遗留：只验 Pine；画质 oracle 未实现。

## 2026-11-25 P1-2 domain list 迁 OEGPACK 7（决定 (29)）

- 第一段 `--pack-format 7 --domain-output` 同次 cook 写 V4 精确叶子域（与 V6 逐字节一致）+ OELOD005 V5 域；步长 0.125 mm ÷ mesh 最大放置缩放，缩放进 LOD 动作描述符。第二段 8 列列表，V4 叶子出 SDF、V5 资产写 OEGPACK 7；去重规则同 V6。离线入口 `--pack-format 7`（`cook-range-gltf-scene.mjs`），默认仍 6。
- oracle（`mesh-sdf-format.test.mjs` 新增 1 条）：单域 MASK + 缩放 2.5、同几何不同覆盖（冲突排除 MASK）、同几何同覆盖三例，V6/V7 SDF 段（去页偏移）与解码页 SHA 一致，C++ validate 与 TS openOegPackV7 通过；V5 截断域与五列旧列表被拒。
- 遗留：未在真实场景（Bistro/Pine）跑离线两段 V7 cook；域缓存翻倍未实测。
