---
id: workstreams/vegetation
state: current
verifies:
  files:
    - docs/workstreams/vegetation-log.md
    - docs/design/eengine-vegetation-architecture-2026-11.md
    - docs/design/eengine-vegetation-implementation-2026-11.md
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/tools/asset-core/include/eengine_asset/OegPackFormat.h
    - engine/tools/cook-offline-scene.mjs
    - examples/integrated/pine-forest/main.ts
    - tools/pine-forest-pipeline/assemble-forest-source.mjs
---

# 植被工作线：部件装配 + 体素 + 视差替身 + 地面层

接手先读本页的「状态」和「执行守则」。为什么这么做见[架构设计](../design/eengine-vegetation-architecture-2026-11.md)，具体改哪些模块、字节布局和接口见[实现设计](../design/eengine-vegetation-implementation-2026-11.md)，逐步过程记在[施工日志](vegetation-log.md)，实测数字只记在[性能基线](../performance/README.md)，测试节奏以 [VALIDATION](../VALIDATION.md) 为准。

## 状态（2026-11-25）

**进度**：诊断 ✅ 调研 ✅ 架构设计 ✅ 实现设计 ✅ M0 ✅ → M1-1 ✅ → M1-2 ✅ → M1-3 ✅ → M1-4 ✅ → M1-5 ✅ → M1-6 ✅（2,152 个斑块、61 个 cell；868,940 个散布放置全部精确还原；植被顶层单位 3,976 个，加普通实例共 14,872 个）→ M1-4b ✅（第 0 层不存拷贝；Pine 全量粗层 25 s，斑块存储粗层 106 万三角形，0 个无效域）→ M1-7 + M1-8 ✅（OEGPACK 7 写包 / C++ 与 TS 校验，oracle 用仓库内原型进门禁；Pine 全量 266.8 MiB，首帧 124.7 MiB 超 64 MiB 上限，按决定 (10) 不放宽、待切包）→ 切包 ✅（§3.11 物种包 + 24 个 cell 包，决定 (11)–(26)；Pine 全量物种包首帧 10.1 MiB、cell 包首帧最大 6.4 MiB，全部 ≤ 64 MiB，PartInstance 54 MiB 移出首帧；C++ 与 TS 全页 + 导入校验通过；oracle 2 正 16 反且双方拒绝信息命中目标规则；V4 cook 输出逐字节一致，4 场景 918 文件）→ M1-9 ✅（D5：去掉体素层，决定 (27)，`voxel-budget.mjs` 最差视角 640 万砖）。**M1 已闭合；M2 暂停，等待用户指示。**引擎运行时代码尚未改动；V5 cook 与 V4 cook 并存（V4 输出逐字节不变），V4 读取在 M2-1 一次删除。

**测试清单**（2026-11-23 刷新）：`native-visibility`、`native-material-bindings` 归为 `stale:retired-module`（导入 `7e02b45a` 已删除的模块，之前只是旧的 `.test-dist` 掩盖了）；`cooked-asset-worker` 一条、`offline-catalog` 一条在全量并发下偶发，标为 flaky；46 条已经通过的条目删除。`test:node` 退出码 0。

**D5**：格式先预留，M1-9 用 Pine 真实 cook 数据判定（规则见实现设计「平台试验」）。

**M0-2 结论**（数字见性能基线「植被平台试验 X1–X3」）：X3 通过（BC 可用，64 层池 1.1 GB 可分配）；X1 不通过（写 `frag_depth` 慢 2.6–14.7 倍），改用保守深度网格两遍（2000 株 1.0–1.3 ms），已更新 I13；X2 不通过（100 万块砖最快 1.4 ms），体素层待定（D5）。另外，写 X1c 的格式时发现散布物斑块逐个烘替身不可行，斑块改为没有替身（I20）。

**为什么开这条线**：Pine Forest 有 207 万个放置，但只有 1,824 棵组合树和约 87 万株微小散布物。每个放置都是顶层实例，每个实例最粗只能降到自己的 DAG 根，所以 LOD 拉满后远景仍有百万级 cluster，遍历的节点数与 SSE 无关（数字见性能基线「Pine Forest 实例下限诊断」）。另外，全细节场景里 96.8% 的三角形是 alpha 卡片。

**工作区遗留**：上一轮未提交的根批次修复（`ViewGeometryAbi.ts`、`GeometryTraversalPlanPages.ts`、`ViewGeometryExecution.ts`、`PackedVisibilityPass.ts`、`RendererCore.ts`、`geometry-traversal-plan-pages.test.mjs`），已按决策 I18 存为 `stash@{0}`（`vegetation-m0: root-limit fix (not committed)`），不提交。`validation/labs/pine-forest/forest-measure.mjs` 未提交，在 M2 闭合前加上植被计数后提交。

## 目标与验收

测量条件：本机 RTX 2060 SUPER 级显卡，1920×1080，Pine 示例，TAA 开启，同一次加载取全部指标。

| 指标 | 目标 |
|---|---|
| 顶层遍历种子（dense-forest / terrain-far） | ≤ 2 万（现在是 207 万级） |
| 远景苔藓、地被的实例数 | 0（由地面层接管） |
| GPU：植被分类 + 遍历 | ≤ 1.0 ms |
| GPU：三角形光栅 | ≤ 3.0 ms |
| GPU：体素（5a + 5b + 5c） | ≤ 1.0 ms |
| GPU：替身 | ≤ 1.5 ms |
| 8 个视角整帧 GPU | ≤ 16.6 ms（60 fps） |
| 替身 / 网格、体素 / 网格亮度比（正面光、背光、从上方） | 每项 0.95–1.05 |
| 轮廓 IoU（替身、体素 对 网格） | ≥ 0.92 |
| 卡片几何化 | 轮廓误差 ≤ 0.25 mm（1 m 处 1/4 像素）；texel 比这粗时纹理空间 IoU ≥ 0.97；MASK 域唯一三角形增长 ≤ 4 倍 |
| 溶解带闪烁（时域方差） | 不高于纯网格基线的 1.2 倍 |
| 运动路径 | 无洞，无可见跳变；帧时间 p95 ≤ 20 ms |
| Zorah 回归 | 运动 FPS 和画面不低于 OEGPACK 6 的结果 |
| 显存 | 替身完整级 ≤ 256 MiB，基础级全部驻留 |

## 当前设计

只放链接，不在这里重复：
- 分层和参考方案：[架构设计](../design/eengine-vegetation-architecture-2026-11.md)
- 模块、字节布局、接口、测试：[实现设计](../design/eengine-vegetation-implementation-2026-11.md)

一句话：植物（和散布物斑块）是顶层单位；部件只在 GPU 遍历时展开成派生帧实例；中景用装配粗层，聚合几何按误差切换成体素（是否保留待 D5）；远景每株一个视差八面体替身（保守深度网格两遍）；散布物斑块没有替身，超出距离溶解进地面层；所有切换共用同一个随机数做逐像素溶解。

## 执行守则（防止走偏）

1. **不做简化版**。不允许为了"先跑起来"跳过体素或替身、用固定距离代替误差切换，或者把远景改成 billboard。
2. **运行时植被没有 MASK 材质**。卡片几何化降不下来的材质只能出现在部件 DAG 的最细两级。
3. **CPU 不做逐植物、逐部件的每帧工作**。分类、状态机、种子、替身列表全部在 GPU 上；CPU 只做 cell 级以上的事。
4. **部件永远不是顶层实例**，只能经由 `PART_REF` 在遍历里展开。
5. **下游不感知部件**：派生帧实例必须是完整的 `EEngineFrameInstanceRecord`，packet、光栅、表面、VSM 不加部件分支。
6. **格式只升级一次**：OEGPACK 7 的所有段在 M1 一次定完。之后要改格式，先改实现设计，并在本页决策记录写明理由。不保留 OEGPACK 6 的读取路径。
7. **切换必须互斥**：网格、体素、替身之间，同一像素只能有一份表示回答（共享随机数加 PART_PROXY 不变量），有 oracle 守着。
8. **烘焙必须走引擎自己的材质程序**，不在 C++ 里另写一套材质求值。
9. **固定容量 + GPU 计数 + 溢出降级**：派生区、体素队列、种子、替身列表都有固定容量，溢出时提高植被 SSE，不允许出洞，也不允许 CPU 读回后再决定当帧的工作量。
10. **测试节奏按 VALIDATION**：每步完成跑模块检查；每个里程碑跑一次闭合（Pine 一次加载取全部指标，加上 Zorah 回归）。不要改一点跑一次浏览器场景。
11. **数字只进性能基线**，设计文档里只写量级并链接过去。
12. 先读 SmartImposter 本地副本（`.local/ref/SmartImposter`，提交 fe2ac7cc）对应的源文件再移植，不凭记忆写。

## 施工步骤

每步完成：跑模块检查（`npm run check:quick`、`npm --prefix engine run build:test`、`node tools/test-node.mjs`，以及本步涉及的 oracle），更新本页「状态」，日志追加一条。

### M0 准备

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M0-1 | 把工作区未提交的根批次修复存成命名 stash（`vegetation-m0: root-limit fix (not committed)`） | 工作区只剩本工作线的文件 |
| M0-2 | 平台试验 X1–X3（`validation/labs/vegetation-platform/`） | 结论进性能基线；判据不满足时，先按实现设计「平台试验」一节的备选方案改设计，再继续 |
| M0-3 | 来源账本：SmartImposter（MIT，fe2ac7cc）登记到 `docs/porting/renderer.md`；UE 文档和《巫师 4》分享只作参考，不移植代码 | 账本条目齐全 |
| M0-4 | `geometry-layout-v5.json` 和生成器；核对 V4 资产 `flags` 现有用位，确定新增位号 | 生成文件可编译，实现设计里的位号更新 |

### M1 格式与 cook 阶段 A

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M1-1 | C++ / TS 的 V5 结构：文件头 352 B、meshlet 头 56 B、`PART_REF`、组标志、植被段各表 | 契约测试往返通过 |
| M1-2 | 装配清单：Pine 由 `assemble-forest-source.mjs` 输出，通用 glTF 由 `scene-assembly-input.mjs` 输出 | Pine：17 个装配、1,824 株组合树，放置逐位可还原 |
| M1-3 | 覆盖率描述符 + 卡片几何化 | 合成图 IoU ≥ 0.97；Pine 的 6 个 MASK 材质全部可降；增长倍数写进报告 |
| M1-4 | 部件合并 + 装配粗层 DAG + PART_PROXY | 每个装配都能简化到 1 个根 cluster；互斥不变量 oracle 通过 |
| M1-5 | 位置量化 | 无裂缝测试通过；几何字节下降 20–30% |
| M1-6 | 散布物斑块 + Cell + Release 侧表 | 斑块放置逐位一致；PlantRecord/CellRecord 解析通过 |
| M1-4b | 粗层第 0 层不存拷贝（按实例分组的 PART_PROXY 组，PART_REF 在组误差处切换）；斑块首次简化 1/8；coarse-layer 材质在斑块里不做第 0 层（随 D5） | 不变量 oracle 通过；Pine 装配 + 斑块粗层全量构建，字节和 cook 时间记进性能基线 |
| M1-7 + M1-8 | 合并为一个单元（决策记录 2026-11-24 M1-7）：粗层包按实现设计「粗层包（首帧范围）」排进首帧范围；阶段 C 的写包部分（还没有烘焙数据），写出 OEGPACK 7，接上 C++ / TS 读包校验；Pine 走完 A + C | 合成包 oracle：所有 bootstrap 页块和植被段都在首帧范围内，非 bootstrap 页块全在范围外，C++ 与 TS 对同一个包算出同一个范围；Pine 产出可加载的 OEGPACK 7，首帧范围字节数（对照 64 MiB bootstrap 硬上限）和粗层写包字节记进性能基线 |
| M1-9 | D5 判定：cook 输出体素候选证据；`voxel-budget.mjs` 离线算 8 个视角的割，统计砖数和三角形数 | 按实现设计「平台试验」的规则做出 D5 决定，写进决策记录 |

### M2 运行时：层级与部件展开

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M2-1 | TS 加载 OEGPACK 7 / ABI V5，删除 V6/V4 读取；Web cooker 升级到 V5 | 所有夹具重新 cook 后，现有 oracle 通过 |
| M2-2 | 发布：VegetationScene、植物侧表、`instanceToPlant` | 契约测试 |
| M2-3 | 派生帧实例 + 派生 identity + `eengine_frame_instance_build` | `vegetation-part-ref` oracle |
| M2-4 | V1/V2/V2b + GPU 种子批；先只有 DAG 和 OUT 两种状态 | 种子数达标 |
| M2-5 | `PART_REF` 展开 + 溢出控制 | 画面和展开全部部件时一致（截图对比），没有洞 |
| M2-6 | 计数器与 DevTools 范围 | 报告里能看到全部新计数 |
| M2-闭合 | Pine 一次加载 + Zorah 回归（Zorah 先重新 cook） | 种子、遍历时间达标；Zorah 不回退 |

### M3 体素（已删除：D5 去掉体素层，决定 (27)；下表仅存档）

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M3-1 | cook：体素切换、占用；核对主视图深度约定 | 体素簇包围盒包含 oracle |
| M3-2 | 阶段 B 骨架（bake.mjs + 烘焙页）+ 体素属性烘焙 | 同机两次烘焙逐字节一致 |
| M3-3 | 体素队列 + 体素光栅（方案由 D5 定） | `vegetation-voxel-raster` oracle；1.0 ms 预算 |
| M3-4 | 可见性键 ABI 6 + 聚合表面路径 + 聚合体光照 | `vegetation-key-abi6` oracle；中景亮度比达标 |
| M3-5 | VSM 体素阴影（立方体代理） | 阴影轮廓对比 |
| M3-闭合 | Pine + Zorah | 中景指标达标 |

### M4 替身

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M4-1 | 阶段 B：替身帧渲染 + 可见度网格 + 保守深度网格；阶段 C：覆盖率加权 mip、BC 编码、装页 | 同机逐字节可复现；内存估算与实际一致 |
| M4-2 | ImpostorAtlasPool（基础级） | 绑定和页表契约测试 |
| M4-3 | V6 替身光栅：保守深度网格两遍（A 网格写深度；B 深度相等时移植 `impostor.rint` 步进）+ 16 桶间接绘制 | `vegetation-impostor` oracle（亮度比、IoU）；2000 株 ≤ 1.5 ms |
| M4-4 | 完整的 DAG/BOTH/IMPOSTOR 状态机 + 共享随机数溶解 + 三角形溶解类 | `vegetation-dissolve` oracle |
| M4-5 | VSM 替身阴影（深度网格 A 遍）+ clipmap 级切换和页损伤 | 树冠阴影斑驳、亮度比达标；损伤频率有界 |
| M4-闭合 | Pine + Zorah | 远景指标达标 |

### M5 散布物与地面层

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M5-1 | 阶段 B 地面层烘焙；阶段 C 地面页 | 地面层颜色与散布物平均色一致 |
| M5-2 | 地形着色接入地面层；散布物绘制距离溶解 | 过渡不可见（截图序列） |
| M5-闭合 | Pine | 远景苔藓、地被实例数为 0 |

### M6 流式

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M6-1 | 完整级图集按需上传 + 预算 + 每帧上传上限 | 运动路径无卡顿 |
| M6-2 | 地面层页流式 | 显存达标 |

### M7 时域

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M7-1 | Pine 示例默认开 TAA 和 jitter；历史规则；降级档 | 闪烁指标达标 |

### M8 风（最后做）

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| M8-1 | 骨架、方向模板、刚性绑定、包围盒扩张 | 骨骼更新 ≤ 0.2 ms |

### 收尾

结论并入 [Visibility](../domains/visibility.md) 和 [Virtual Assets](../domains/virtual-assets.md) 两份 domain 文档与性能基线；本页和日志移到 `history/`；两份设计文档保留在 `design/`。

## 决策记录

- 2026-11-22 根因确认：cluster 下限被实例数钉死（离线统计 + SSE 对照）。
- 2026-11-23 不参考 threejs-nanites（用户：效果差）。
- 2026-11-23 用户否决"兼容现有架构的简化第一版"，要求完整版，性能和效果优先。
- 2026-11-23 D1 alpha 卡片在 cook 时几何化（用户确认）。
- 2026-11-23 D2 植被场景默认开 TAA（用户确认）。
- 2026-11-23 D3 格式只升级一次，位置量化 C 并入（用户确认）。
- 2026-11-23 D4 替身图集靠流式加载和帧网格档位控制内存（用户确认）。
- 2026-11-23 I1 版本号：OEGPACK 7 / Product schema 6 / ABI V5 / 可见性键 ABI 6。
- 2026-11-23 I2 不保留 OEGPACK 6 读取，全部重新 cook。
- 2026-11-23 I3–I5 cook 三段（C++ 几何 → GPU 烘焙 → C++ 编码写包）；烘焙同机可复现；BC 编码复用 BcPageEncoder。
- 2026-11-23 I6 卡片几何化在 C++，alpha 来自覆盖率描述符。
- 2026-11-23 I7 植被只支持离线 OEGPACK 7，Web cooker 植被段为空。
- 2026-11-23 I8–I9 植物 = 场景实例 + 侧表；部件 = GPU 派生帧实例；遍历记录和 ViewClusterRef 不变。
- 2026-11-23 I10 可见性键 ABI 6 加聚合键。
- 2026-11-23 I11–I13 体素主视图用计算两遍 + 合并，VSM 用砖立方体代理；替身用代理盒 + 片元步进 + 16 深度桶。
- 2026-11-23 I14 VSM 表示按 clipmap 级选择。
- 2026-11-23 I15 GI / 世界光线 / 查询只用查询割。
- 2026-11-23 I16 位置量化每轴固定 16 bit。
- 2026-11-23 I17 SmartImposter（MIT）按忠实移植登记来源账本。
- 2026-11-23 I18 未提交的根批次修复存 stash，不提交。
- 2026-11-23 I19 风只预留格式字段，最后实现。
- 2026-11-23 M0-1 根批次修复已存 `stash@{0}`。
- 2026-11-23 X3 通过：图集按 BC3/BC5 `texture_2d_array` 页池实现，D4 不变。
- 2026-11-23 X1 不通过 → I13 改为保守深度网格两遍（X1c 2000 株 1.0–1.3 ms），替身不再写 `frag_depth`；选帧改为按植物和帧号。
- 2026-11-23 I20 散布物斑块没有替身（每个斑块唯一，逐个烘替身不可承受），斑块直接进地面层。
- 2026-11-23 X2 不通过（100 万块砖最快 1.4 ms）→ D5 体素层是否保留。
- 2026-11-23 D5 格式先预留，M1-9 用 Pine 真实 cook 数据判定（用户确认）；判定规则写进实现设计「平台试验」。
- 2026-11-23 M0-4 位号：资产 flags 位 0–4（V4 全部未用）；组 flags `VOXEL = 0x40`、`PART_PROXY = 0x80`（V4 保留位，着色器掩码 `0x1ff` 不变）；量化步长放顶点格式记录第 12 字节。
- 2026-11-23 M0-4 V5 位置流：xy 合成一个 4 字节流放在最前，z 的 u16 流放在最后，其他流保持 4 字节对齐。
- 2026-11-23 M1-1 格式细节（实现设计 §3 已同步）：`AtlasPage` 按自然对齐重排为 pool、codec、layer、bytes、blobOffset（原顺序无法对齐）；植被子表 8 字节对齐、空表偏移为 0、不重叠；头部空范围必须是 (0, 0)；`PartProxyRecord.partInstance` 是全局序号；`positionStepLog2` 限定 −24..8；SNORM16 切线符号流放在 z 之后。
- 2026-11-23 M1-2 Pine 清单改为从冻结源推导（`derive-vegetation-manifest.mjs`），不在 `assemble-forest-source.mjs` 里生成：重跑装配会改写冻结输入，而身份旁表已经包含归并植物需要的全部信息。生产路径只有这一条。
- 2026-11-23 M1-2 清单格式（实现设计 §5.2 已同步）：植物行 96 B（加来源键）；散布项支持多图元、带原始行号；新增 `replacedNodes`；散布判定为单组件、≥ 32 株、p95 半径 ≤ 1.5 m（Pine 剩 1,316 个普通实例，顶层单位估计约 8 千，目标 ≤ 2 万）。
- 2026-11-23 M1-3 覆盖率描述符改为用引擎自己的外观程序逐 texel 求值成 u8 覆盖率图（实现设计 §5.3）：原设计只认"单贴图某通道 × 常数"，fir_twig 的 alpha 依赖两张贴图，fern / grass 是通道的非线性函数，按原规则会有 3 个材质降不下来；现在 6 个全部可降，而且用的就是运行时那套材质程序（执行守则 8）。
- 2026-11-23 M1-3 卡片几何化的容差和验收改为世界空间（实现设计 §5.4、本页目标表）：Pine 的卡片贴图 texel 只有 0.03–0.26 mm，纹理空间 0.5 texel 是不可见的精度，却让三角形翻倍；原来的"逐三角形 ×8、超了加倍"在少量大三角形写成的散布卡片上既压低 IoU 又挡不住增长。现在 tol = max(IoU 标定档, 0.25 mm / texel 尺寸)，逐三角形上限默认关闭。数字见性能基线 2.9。
- 2026-11-23 M1-3 按材质选模式：增长 ≤ 8 倍走 part（整个部件 DAG 不透明）；否则走 coarse-layer——部件保留 MASK（只在部件 DAG 最细两级，I6），粗层用按代理误差几何化的结果，M1-4 落地。Pine：pine_twig、fir_twig、grass 是 part；moss（30 倍）、fern（16 倍）、pine_cover（23 倍）是 coarse-layer。
- 2026-11-23 M1-3 来源：Clipper2 2.0.1（BSL-1.0）做多边形求交，earcut.hpp 2.2.4（ISC）做三角化，登记在来源账本 GEO-CARDIFY；不用 Clipper2 的 beta 三角化；中轴带状条带不做（DP + earcut 已经满足增长目标）。
- 2026-11-23 M1-4 部件 = 清单组件（同一网格图元共享一份部件资产），只合并 < 1,024 三角形的小组件（实现设计 §5.5）：Pine 的装配是一层组件，每个装配已有 167–2,112 个实例；按原设计的空间合并会把共享的枝条网格变成每棵树各自一份，唯一几何反而变多。
- 2026-11-23 M1-4 粗层 DAG 的循环移植 clod（meshoptimizer `clusterlod.h`，MIT）并允许调用方给第 0 层；放在 `GeometryCooker.cpp` 里（clod 实现所在的编译单元），不改 vendor 文件；打开 sloppy 回退保证收敛到单根。E_proxy 取部件终端 cluster 的最大自身误差 × 最大缩放（实现设计 §5.6）。
- 2026-11-23 M1-4 粗层的写包推迟到 M1-8，和 M1-5 的量化顶点格式一起序列化，避免先按 V4 格式写一遍再改。
- 2026-11-23 M1-5 宽 meshlet（实现设计 §3.5）：原设计"跨度超过 65,535·q 就拆 cluster"对单个大三角形无效（Pine 地形粗层），而统一放大步长会让地形近处精度掉到毫米级。改为宽 meshlet 追加 6 B/顶点的高位流（meshlet 标志位 5），解码结果不变、不裂缝；Pine 0.125 mm 时 209,432 个 meshlet 里有 5,914 个是宽的（其中 5,556 个在地形）。
- 2026-11-23 M1-5 量化容差取世界空间 0.125 mm ÷ 最大放置缩放（实现设计 §3.5）。原设计"最细 cluster 误差的 1/4"在叶子上没有定义（叶子误差为 0）。对照 0.25 mm：压缩后 −26.4%（多 1.7 个百分点）、宽 meshlet 1,066 个，但误差翻倍；按"效果优先"取 0.125 mm，量化误差保持在卡片几何化轮廓下限（0.25 mm）的一半以内。
- 2026-11-23 M1-5 步长按源图元选（所有空间切块共用），不是整个 Product 一个：不同源图元不共享顶点，统一步长只会让小物件被大地形拖粗。步长由编排层写进 recipe，cook 不自行改。
- 2026-11-23 M1-5 验收口径：压缩后（磁盘 / 流式下载）−24.7%，在 20–30% 内；解码后（GPU 驻留）−19.2%，略低于 20%。这个顶点格式里位置只占约 12/26，6 B 的节省上限约 23%，再扣掉 meshlet 头多出的 12 B；不再为解码后字节改格式。
- 2026-11-23 M1-6 散布判定加每实例 ≤ 4,096 个源三角形（实现设计 §5.2）：fir_sapling_small_02/03 是 40–50 万三角形的单组件树苗，按原规则成了"散布物"，一个实例就超过斑块上限。Pine 普通实例从 1,316 升到 10,896（树苗、lod0 苔藓和岩石），顶层单位合计 14,872，仍在 2 万以内。
- 2026-11-23 M1-6 斑块三角形上限 5 万 → 262,144（实现设计 §5.8）：苔藓每个约 500 个三角形，5 万上限只能放约 90 个，得到 13,850 个斑块（设计估计 2,500）、5,840 个不足 64 个实例；改后 2,152 个、中位数 427 个实例、6 个不足 64（放置很少的 cell）。三角形上限只约束粗层第 0 层的输入，斑块的空间范围由实例数和 Morton 序约束。
- 2026-11-23 M1-6 斑块和 cell 的划分放在 JS（`cells.mjs`），不写 `ScatterPatches.cpp` / `Cells.cpp`：只处理放置，没有几何；C++ 把斑块当装配消费（作业里的 `patch` 记录，不合并部件）。斑块变换只有平移且是 32 m 的整数倍（或 0），放置数值精确还原（实现设计 §5.8）。
- 2026-11-23 M1-6 **斑块粗层按原方案不可承受**：54 个斑块抽样（1/40），第 0 层每实例 1,042 个三角形（coarse-layer 模式的苔藓按部件误差几何化后每份上千个），外推全部斑块第 0 层 8.98 亿、更粗层 8.96 亿三角形，cook 67 分钟；单根和不变量都满足。处理（M1-4b，M1-7 之前做）：(1) 所有装配和斑块的第 0 层不再存储拷贝——第 0 层按部件实例分组（一个实例的终端 cluster 全在同一组），组只作为 PART_PROXY 组存误差和包围体，PART_REF 在该组误差处切换，存储从第 1 层开始（同时解决待验证问题 12）；(2) 斑块的首次简化比例单独设（目标 1/8）；(3) coarse-layer 模式材质（苔藓、蕨类、pine_cover）在斑块里不做逐实例几何化的第 0 层，它们的中距离表示随 D5 在 M1-9 定：保留体素就用体素，否则在部件根误差到 1 像素的距离溶解进地面层。
- 2026-11-24 OEGPACK 7 头部偏移 272、280 的 `reserved1[2]` 改为 `sdfSectionOffset` / `sdfSectionBytes`，给 GI P2 的网格 SDF 段（GI 工作线 2026-11-24 评审决定，实现设计 §3.1 已同步）。头部仍是 352 B，植被段（288 起）不动；M1-8 写包时按四段范围的规范形式校验，没有 SDF 时两个字段为 0。
- 2026-11-24 M1-7 与 M1-8 合并为一个单元（用户确认）：M1-7 的验收要有 OEGPACK 7 包，写包在 M1-8。实现设计「粗层包」改写：首帧范围是 `[0, firstFrameEnd)`（原文的 `bootstrapPageOffset` 是页号表，不是页数据起点）；植被段放进元数据、紧跟 SDF 段；页数据顺序为 bootstrap 页 → 基础级图集 → 其余；PART_PROXY 不分页，记录只在植被段第 4 张表（§3.4 删掉"控制段"）；装配域 bootstrap 取最粗 3 级（架构设计的"2–3 级"统一为 3，"直接寻址偏移表"改为复用 bootstrap 页）；体素根簇和基础级图集只定规则，数据随 M3 / M4。
- 2026-11-24 M1-7 + M1-8 的三项实现决定（用户授权代为决定）：(1) 装配域进控制段和查询段，布局不变，只放宽 V5 meshlet 头、PART_PROXY 组 0 cluster、装配域 `sourceTriangleCount = 0`（查询割按 I15 在运行时从组图取，不另建格式）；(2) M2-1 之前只有植被路径写 OEGPACK 7（实现设计 §5.1「实施偏离」），原流程仍出 OEGPACK 6，避免运行时读不了的 7 包混进示例资产；(3) "可加载"在 M2-1 之前定义为 C++ `ValidateOegPackV7File` 与 TS `openOegPackV7` 全部通过、两边的 `firstFrameEnd` 相同。部件改用 V5 cook（量化），步长按 §3.5 容差除以放置最大缩放。
- 2026-11-24 M1-8 bootstrap 校验规则（用户确认，实现设计 §3.9）：原校验要求 bootstrap 组 = 细化 DAG 根组，与装配域取最粗 3 级必然冲突（第 2、3 级有父级）。装配域、斑块域改为"包含全部根组且向上封闭"，普通资产和部件资产保持"等于根组"；按资产标志区分，不看 `bootstrapLevels`；C++ 与 TS 同步，合成包 oracle 加两条反例（装配域 bootstrap 组的父组不是 bootstrap；普通资产非根组带 bootstrap）。
- 2026-11-24 M1-8 植被包不写网格 SDF（用户确认）：`sdfSectionOffset / sdfSectionBytes` 为 0。核对 `83964040`：网格 SDF 从精确叶子割生成（"装配 SDF"指离线装配进程里的 SDF 计算，不是植被装配域），装配域和斑块域没有精确叶子，不能沿用；植被 SDF 由 GI 工作线在需要时补。
- 2026-11-24 M1-7 + M1-8 写包的四项实现决定（用户授权代为决定，实现设计 §3.9 已同步）：(1) 地面接管的斑块域是 0 组 0 页资产，V5 读写包允许斑块域 `groupCount = 0`、`bootstrapPageCount = 0`，首帧靠 PART_REF 与部件自己的 bootstrap 页；其余资产仍要求 ≥ 1 个 bootstrap 页。理由：给它造假组会多占首帧字节且画面无贡献；性能/画质无损。(2) PART_PROXY 组不带 bootstrap（没有页），bootstrap 集合比较只看载荷组，cook 对 PART_PROXY 不置位，撤销 §3.9"cook 不改"。理由：否则页推导要处理 pageId = 0xffffffff，且语义上它不占首帧；无性能/画质影响。(3) 组包层级修补对 `PART_REF` 单独分支，不加 nodeBase。理由：它存部件实例序号，加偏移会让运行时展开到错误部件。(5) 一个包里的 V5 资产步长各不相同，recipe 哈希不同；头部 `recipeHash` 取步长归零的 V5 配方哈希，步长以顶点格式记录为准。理由：步长按放置缩放逐资产选，强行统一会让大缩放部件量化过粗或小部件浪费字节；无格式改动。(6) "只有 PART_PROXY 组"的装配域与 0 组斑块域同样允许 0 个 bootstrap 页（首帧由部件回答），PART_PROXY 组免于层级可达性检查（经 refine 边到达）。(4) `vegetation-assembly` 的部件 cook 改为 `CookGeometryAssetV5`，步长 = `ChoosePositionStepLog2V5(0.125 mm ÷ 放置最大缩放, 部件最大 |坐标|)`。理由：OEGPACK 7 只有量化格式，粗层误差 E_proxy 也须按量化后组误差算（含 δ），画质按 §3.5 容差保证。
- 2026-11-24 M1-8 `WritePackV7` 的两项实现决定（用户授权代为决定，实现设计 §3.9 已同步）：(7) OEGPACK 7 几何块只用 raw / Zstd（codec 0 / 1），不用 mesh transport（codec 2）。理由：现有 mesh transport 编码按 44 B V4 meshlet 头解析页，V5 是 56 B 且位置已量化，直接套用会编错；Zstd 对量化后的 u16 流压缩率已足够。影响：几何块略大于 V4 的 codec 2（量级见性能基线，Pine 写包时记录），画质无影响；运行时只少一条解码路径。V5 专用 mesh transport 若有收益另立条目。(8) V4 与 V7 共用分块编码、块校验和 ProductIdentity（抽到 `OegPackBlocks.h`，V4 输出逐字节不变）；页块按页号流式写出，bootstrap 页号是前缀，所以 bootstrap 页块就是 `pageBlobOffset` 后的连续前缀，`firstFrameEnd` = 最后一个 bootstrap 页查询块的末尾（无 bootstrap 页时为 `pageBlobOffset`）。
- 2026-11-24 M1-8 CLI 写包的实现决定（用户授权代为决定，实现设计 §3.9 已同步）：(9) `vegetation-assembly --pack <dir>` 把一个 job 写成一个 OEGPACK 7 包：资产顺序为 job 内全部部件（按部件号）、合并部件、各装配域（按装配、材质出现顺序，`SerializeAssemblyDomainV5(..., bootstrapLevels = 3)`）；植被段此时只填 AssemblyDomain 与 PartInstance 两表（Assembly / Impostor / Atlas 等随 M2 以后），其余表 count 0；装配域步长按装配放置缩放取 §3.5 容差。任一域不变式失败则不写包。理由：一个包闭合（PART_REF 指向的部件都在包内），首帧不跨包；只填已有数据的表，避免先写占位记录再迁移。影响：Pine 斑块样例（54 装配、47 部件）7.97 MB，首帧范围 3.24 MB（200 个 bootstrap 页）；画质无影响。oracle 的小型合成包用同一子命令配小 job 生成，反例在 JS 侧改字节并重算 packContentHash / productId。
- 2026-11-24 M1-8 Pine 首帧超限的处理（用户授权代为决定，实现设计 §3.9 已同步）：(10) Pine 全量单包首帧范围 124.7 MiB，超出 64 MiB bootstrap 硬上限；bootstrap 页块只占 14.1 MiB，超出来自常驻元数据（植被段 56.8 MB，其中主体是 PartInstance 表；层级节点 50.1 MB）。不放宽上限；`vegetation-assembly --pack` 写出首帧超 64 MiB 的包时只在摘要里标 `firstFrameOverLimit`，不算可发布产物。M1-9 之前的整改方向：按空间 cell 切成多个闭合包（每包首帧独立受 64 MiB 约束），并把 PartInstance 表改为随 cell 页流式读取，不常驻首帧。理由：64 MiB 是启动一次范围读取与 CPU 元数据准入（`CookedAssetCredit` 64 MiB）的共同上限，放宽会直接拉长冷启动、挤占流式信用；切包不丢任何几何，画质无影响。影响：本轮全量包只作测量与校验，不进运行时；性能基线 2.14 记录了拆分前数字。
- 2026-11-24 切包设计（用户授权代为决定，实现设计 §3.11 已同步）：(11) 一个物种包（全部部件、合并部件、树装配域）+ 每个非空 cell 一个 cell 包（斑块域）；共享部件只放物种包，不逐包复制。理由：复制会让总体积和每个 cell 的首帧都重复部件 bootstrap 页，冷启动更慢；共享只读一次。影响：多一张包导入表，画质无损。(12) 植被段目录 176 → 208 B，新增 `PartInstancePage`（每 1,024 条一页的哈希）与 `PackImport`（导入包 hash + 资产数）；PartInstance 表改放页数据区（bootstrap 页之后、首帧范围之外），按页校验、M2 按 cell 流式读取。理由：它是首帧超限的主体，且只在部件展开时需要。这是 OEGPACK 7 在 M2-1 前唯一一次追加。(13) 层级节点不下沉：切包后每包只剩本 cell 的斑块层级，常驻有界；下沉会让 GPU 遍历在 PART_REF 前等页。任一包首帧仍超 64 MiB 时 cook 报错。(14) D5 体素组随所在资产分页，不另设段。(15) M2 运行时按 cell 包准入 / 逐出（CellRecord 包围盒 + 绘制距离），PartInstance 页按 GPU 流式反馈的 cell 级请求读取；CPU 只做 cell 级工作。(16) 顺带修复：`assembly-stage-a.mjs` 生成的 job 原先不写 `plantScale`（cooker 默认 1），装配域和部件量化步长没有按植物最大缩放收紧；现在从 plants.bin 的放置变换取每个装配的最大列缩放写进 job 第 3 字段。
- 2026-11-24 块 2a 格式同步的实现决定（用户授权代为决定，实现设计 §3.11 已同步）：(17) 规范目录布局里 PartInstance 表不占植被段空间（`layoutVegetationDirectory` 给出 offset 0、count 照填），由写包在页数据区落位后回填绝对偏移；目录解码对它只查 64 KiB 对齐，范围（`[firstFrameEnd, fileBytes)`）与逐页哈希归包级校验。`decodeVegetationSection` 另收 PartInstance blob 参数，count > 0 而缺 blob 即拒绝。`PartInstancePage` 必须按序铺满全表（第 i 页起始 = i × 1,024，末页可短），保留字段非 0 拒绝。资产序号空间按"导入包资产 → 本包资产"拼接：部件引用上限 = Σ 导入 `assetCount` + 本包资产数，"部件不能是装配域"只对落在本包的序号检查。理由：目录解码拿不到文件长度与首帧边界，把文件级规则放在包级一处做，C++ / TS 各一份；性能/画质无影响。
- 2026-11-25 块 2b 写包 / 校验细则（用户授权代为决定，实现设计 §3.11 已同步，C++ 与 TS f87e7a03 逐条一致）：(18) 子表 3 / 11 / 12 归写包所有，调用方目录里写 `{0, 0, stride}`；写包追加 PartInstancePage / PackImport 到植被段末尾，PartInstance blob 起点正好是 `AlignUp(firstFrameEnd, 64 KiB)` 并回填子表 3；首帧 > 64 MiB 写包抛错、校验拒绝。(19) 首帧末到 blob 起点的对齐填充必须全 0。(20) 给出被导入包路径时：个数等于 PackImport 行数、核对 `packContentHash` 与 `assetCount`、被导入包自身无导入（深度 1）、导入包内的部件序号也不得是装配域 / 斑块域；不给时只查本包序号。理由：唯一规范布局让两侧字节一致、可复现；填充为 0 防止藏数据；性能/画质无影响。
- 2026-11-25 块 2c CLI 切包（用户授权代为决定，实现设计 §3.11 已同步）：(21) `vegetation-assembly --pack <dir>` 写 `<dir>/species/`（全部部件、合并部件、树装配域，无导入）+ 每个非空 cell 一个 `<dir>/cell-<i>/`（只放该 cell 斑块域，导入物种包）；cell 包的域资产与 `partAsset` 按“导入资产 → 本包资产”拼接编号；写 cell 包时把物种包路径作为 `importPaths` 校验；任一包首帧 > 64 MiB 写包抛错、CLI 非零退出（取代决定 (10) 的 `firstFrameOverLimit` 标记）。(22) job 格式：`cell <i> <cx> <cz> <boundsMin xyz> <boundsMax xyz>`（按 CellRecord 序号、斑块之前）；`patch <name> <size> <plantScale> <cell>` 第 4 字段为 cell 序号，缺省进物种包；`assembly-stage-a.mjs --layout` 生成，`cells.mjs` 的布局 JSON 补写 cell 包围盒。(23) 清单 `vegetation-packs.json`（schema `eengine-vegetation-packs-v1`）：`file` 相对 `<dir>`、正斜杠；哈希小写十六进制；cell 条目加 `assetCount`（本包自有资产数）与 `domains`（核对用）；只列存在的 cell 包，按序号升序。理由：部件全局一份、cell 一次范围读；清单是准入与 Release 的唯一入口。影响：画质不变，体积多 KB 级包头。
- 2026-11-25 块 2e oracle（用户授权代为决定，实现设计 §3.11 已同步）：(24) CLI `validate` 加 `--import <path>`（可重复，按 PackImport 顺序传给 `ValidateOegPackV7File`）；TS 读包对齐 C++ 写包：无 Assembly 记录的包允许裸域、域 `asset` 按拼接序号且须为本包资产、斑块 PartInstance `proxyGroup` 可为 INVALID；oracle 重算哈希覆盖子表 11 页哈希与含子表 12 的包内容哈希。oracle 现为物种包 + 2 cell 包正例、7 + 9 反例。
- 2026-11-25 oracle 加固（用户授权代为决定，实现设计 §3.11 已同步）：(25) 首帧 64 MiB 检查两侧前移到块覆盖之前；TS 导入解析先于植被节序号检查；16 个反例均断言 C++/TS 拒绝信息命中目标规则；首帧超限反例只扩 fileBytes，结构更稳。
- 2026-11-25 块 3 Pine 全量切包（用户授权代为决定，实现设计 §3.11 已同步）：(26) 无组 cell 包允许空顶点格式表。结果：物种包首帧 10.1 MiB、cell 包首帧最大 6.4 MiB，全部 ≤ 64 MiB，物种包无需再拆（性能基线 2.15）。
- 2026-11-25 M1-9 D5 判定（用户授权代为决定，实现设计 §3.11 决定 (27) 已同步）：**去掉体素层**。Pine 切包产物 18,459 个顶层单位、8 个视角 CPU 代理割（`validation/labs/pine-forest/voxel-budget.mjs`）：最差视角砖数 6,395,886（判据 ≤ 50 万），三角形/砖比 0.15–0.74（判据 ≥ 4），两条都不满足。影响：M3 删除；体素标志恒 0，格式不升级；τ 往近推由 M4 标定；苔藓/蕨类/pine_cover 中距离在部件根误差到 1 像素处溶解进地面层（M5）。性能省掉体素光栅（代理最差约 9 ms+），画质中距离苔藓体积感变弱，由地面层与替身承接。代理未做遮挡与真实 SSE（需 GPU），砖数为上界。

## M1 闭合核对（2026-11-25）

| 步 | 完成标准 | 证据 |
| --- | --- | --- |
| M1-1 | V5 结构契约往返 | 51d826ea；VegetationFormatV5Test、契约测试在 test-node 门禁内 |
| M1-2 | Pine 17 装配、1,824 株，放置逐位还原 | 51d826ea；assembly-manifest 校验 |
| M1-3 | IoU ≥ 0.97，6 个 MASK 材质可降 | 3185cf56；性能基线 2.9 |
| M1-4 | 单根 cluster、互斥不变量 oracle | 2fdc69bd；装配报告 rootClusters=1、invalidDomains 0 |
| M1-5 | 无裂缝、几何字节降 20–30% | f4b91811；PositionQuantizationTest；plantScale 隔离见基线 2.15（8d638781） |
| M1-6 | 斑块放置逐位一致、PlantRecord/CellRecord 解析 | 1bf1b45d；868,940 个放置精确还原 |
| M1-4b | 不变量 oracle、全量字节与时间进基线 | ee7e9d8e；基线 2.13（25 s） |
| M1-7 + M1-8 | 首帧范围 oracle、Pine 产出 OEGPACK 7 | b75f54d8…255f830e；切包 5619d1f5…22c0ff59，首帧 10.1 / 6.4 MiB ≤ 64 MiB，oracle 2 正 16 反 |
| M1-9 | 按规则做出 D5 决定 | 决定 (27)，`validation/labs/pine-forest/voxel-budget.mjs`，本次提交 |

## 遗留 / 待办（M1 收尾登记）

- 未入库脚本：`.local/pine-vegetation/stage-a-m19/measure.mjs`（与 OEGPACK 7 oracle 重复，理由见基线 2.15）。
- `.local` 产物：`pine-vegetation/layout-v3`（cells.mjs 输出）、`stage-a-m19`（现行 job + 装配报告）、`pack-v7-cells`（切包产物，layout-v3）、`scale1`（plantScale 隔离）；均可由入库工具重建，不入库。
- 首帧超限反例：oracle 用合成小包覆盖「首帧 > 上限即拒」规则，未用真实 64 MiB 级包（成本过高）；M6 流式时补真实规模测试。
- test-node 波动：`offline-catalog.test.mjs` 的 shared nodes / meshopt 用例在 env:native-cooker-temp 类（cooker 临时文件争用），已在已知清单，与植被无关。
- `playground.glb` cook 报 bad allocation：独立老问题，与植被无关，另开问题处理。
- D5 代理局限：无遮挡、无真实 SSE；M4 闭合时用 GPU 计数复核中距离三角形量。

## 待验证问题

1. ~~D5：体素层是否保留~~ → 去掉（决定 (27)）。
2. 网格深度的误差（0.12R 薄壳内）对 SSR、AO、接触阴影的影响。
3. VSM 替身阴影只画深度网格后，树冠内部多层透光的亮度损失。
4. 本引擎上几何化对卡片的实际加速比（增长倍数已测，见性能基线 2.9；加速比在 M2 闭合测）。
11. coarse-layer 材质（moss、fern、pine_cover）的部件只有两级 MASK DAG，近处的 alpha 测试成本和远处粗层的过渡，M2 闭合时测。
12. ~~粗层第 0 层拷贝的体量~~ → 已决定第 0 层不存拷贝（决策记录 M1-6，M1-4b 实施）。
13. 量化后的位置在 SSR、接触阴影等屏幕空间效果里是否可见（0.125 mm 理论上低于 1/8 像素），M2 闭合时截图对比。
14. ~~M1-4b 之后斑块粗层的 cook 时间~~（25 s，性能基线 2.13）；斑块粗层的写包字节（M1-8 计）；苔藓斑块在 D5 两种结果下的中距离画面。
5. 部件合并阈值（`mergeTris`、直径比例），以及它对剔除效率的影响。
6. 视线仰角低于 −10° 强制 DAG 的代价（山谷仰视场景）。
7. k_vox 和替身切换阈值 τ 的标定（亮度和轮廓对比）。
8. VSM 在 clipmap 级切换时页损伤的频率。
9. Zorah 重新 cook 的时间和磁盘空间（C 盘剩余空间）。
