---
id: eengine-geometry-cook-runtime-reconstruction-2026-11
state: current
verifies:
  files:
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/include/eengine_asset/GeometryCookRecipe.h
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/tools/verify-offline-scene.mjs
    - engine/src/assets/geometry-product
    - engine/src/assets/AssetRelease.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/shaders/hierarchical_work_generation.ts
    - engine/src/shaders/virtual_geometry_work.ts
    - examples/integrated/zorah-virtual-geometry
---

# Geometry：离线 cook 与运行时虚拟几何统一重构设计

## 1. 文档性质、授权和范围

日期：2026-11-06，Asia/Shanghai。调查源码基线 HEAD 为 `57d8543fcce1c52aeebdff8fbc40bf1db0607d0c`，另有用户工作区的未提交 cook/运行时/示例修改；本设计依据调查时工作区源码，不能由 HEAD 单独复现。实施开始必须保存该工作区的准确变更清单与补丁，不覆盖用户修改。

**这是拟实施设计，不表示实现、画质或性能已通过。用户本轮只授权整理设计和执行计划，不授权改实现、启动 cook、模型、测试或清理文件。** 当前进展只记录在[配套执行计划](../implementation/eengine-geometry-cook-runtime-reconstruction-execution-2026-11.md)。

本设计统一拥有此次 Geometry 的离线生成→发布→加载→驻留→工作生成重构目标。既有 [Offline Compiler 设计](eengine-offline-asset-compiler-2026-11.md)的纹理、材质、通用内容存储职责和[用户世界设计](eengine-user-world-runtime-boundaries-2026-10.md)的 Scene/View API 继续有效；两者 Geometry 相关的本轮重构目标以本文为准。历史实施结果不被追认为新架构已完成。全局不变量仍以 [Native Shading](../architecture/native-shading.md)为准。

目标：让完整约 40 GiB 资源由 GPU 视角需求驱动，CPU 成本按实际变化和活跃请求增长，离线生成具有完整质量语义、可恢复、可解释的阶段成本。不得靠漏实例、截断工作、隐改 SSE、粗糙法线或删校验获得漂亮数字。

范围：静态 Geometry、既有 Model/Instance/Query 语义、主视角和已有直接消费者的接线。示例保持全窗、ExampleControls、基础光照，关闭 VSM/SSSR/AO/GI/Bloom/FSR3/jitter；引擎内这些既有消费者的几何依赖仍必须迁移。暂不新增蒙皮、形变算法、世界分区框架、光追硬件后端、软件光栅、贴图资产或 AA 效果。现有已声明的材质、UV、切线、透明/双面与实例标志语义不能丢失。

## 2. 已确认事实与仍待证明的事项

### 2.1 工作负载与现有证据

- 本机 i7-11700，8C/16T；RTX 2060 SUPER，8 GiB 专用显存；约 64 GiB RAM。D: 为 ST2000DM005 SATA HDD，C: 为 Samsung 980 SSD。硬件差异不能替代代码成本定位。
- 旧完整 release 位于 `.local/zorah-capacity-fix-20261104/release`；ID `4040a784928c4ae97acd3cf53510cf69510ec19f6595f0c032c57d97474999a0`；42,681,354,305 B（39.75 GiB），3152 几何产品、254235 页、19055 放置、141 cell。输入 1,627,207,159 源三角形，无贴图。原来的另一份约 48.8 GB cook 是不同产物，不能混用身份。
- 既有完整发布恢复用了约 3h38m，包含发布/统计/验证，不含此前计算；中间 canonical 约 95.2 GB、LOD 约 79.4 GB。恢复曾重复进入完整编译、重新扫描；不能把全部历时或所有累计 I/O 当作 LOD 算法耗时。
- 既有近景记录：3399/4766 块、2354 模型、16161 实例；细化收敛约 292.69 s，稳定约 15.42 FPS，转向返回约 0.64 FPS，最长主线程任务约 2427 ms。测试是硬件 WebGPU、1080p/SSE2/基础光照，未清物理缓存；没有 GPU pass timestamp，不是物理冷盘或旧版同条件对比。
- 已有 release 的 `qualityEvaluated=false`。结构、哈希、解码和源覆盖通过不等于 LOD 图像质量通过。黑线/碎点来源尚未以独立参考定位。

依据：[离线执行结果](../implementation/eengine-offline-asset-compiler-execution-2026-11.md)、本地 `.local/zorah-streaming-validation-20261106/report.md` / `summary.json`、旧 release 的 report/receipt。实施不得把现有证据当成修改后通过。

### 2.2 确认的代码问题

| 源码位置 | 事实 | 重构决定 |
|---|---|---|
| `ScenePublication.captureFields/build` | 稳定帧比较全部 material shape/source/lease；结构准备仍遍历现有实例 | 完整变更通知、增量事务；禁止用时间片掩盖全量工作 |
| `GpuScene.reconcile` | 上传可稀疏，但 CPU 重新打包和比较全量记录 | 稳定槽位与按 delta 写入 |
| `GpuRenderWorld.stagePublication` | 结构发布重新准备材质关联/native scene | 持久注册、按新组合准备，不随页面/实例批次全重建 |
| `VisibilityWorkSet` / `PackedVisibilityPass` | runtime 身份、实例数等进入失效 key | 按物理绑定/容量失效；逻辑计数走参数 |
| `ReusableGeometryProducts.acquire` | 包装层只有 readPage，丢失 Loader 的 readPages/priority | 唯一批量读取合同贯通 |
| `GeometryPageScheduler` | 选任务扫描历史 operation；resident 仍留集合；缺少完整视角需求过期 | 分离活跃队列、驻留与退休；优先级内公平 |
| `GeometryPageStreamingRuntime` | 多处逐 residency 扫描；pressure 接入主要只有 cameraState | dirty 队列与延迟实测压力；不扫描全部已注册模型 |
| 示例 `streaming.ts` | 粗块相交导致大量模型准备；先删旧覆盖再补新内容 | 稳定轻目录，模型就绪状态，重叠预算内先补后退 |
| `GeometryCooker.cpp` | 本地两种简化候选、属性/lineage 重建、法线改写、误差额外传播 | 固定 clusterlod 内核；项目语义以紧凑产品接入 |
| Native recipe | 库已含 ErrorClamped 但调用未启用；merge factor 默认 1.5 | 显式新 profile，不伪称升级库即可解决 |

### 2.3 不作无依据归因

没有证据证明所有慢帧来自一个函数、GPU 内核没有问题、所有碎点来自 AA 或所有卡顿来自 HDD。旧运行几何池+元数据约 819 MiB，远低于 4 GiB 上限，因此不能拿加显存预算替代修复。文章约 3m45s 是作者 Ryzen 7950X 的离线处理条件，不是本机 cook SLA，更不是浏览器加载时间。

## 3. 开源选型与完整阶段映射

来源固定版本、许可与映射同时登记在[来源账本](../porting/renderer.md#geometry-reconstruction-20261106)。以下“直接复用/移植”均为拟采用方式，当前只有源码研究，不宣称 adoption。

### 3.1 主 donor：meshoptimizer

固定 `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，MIT，沿用当前 vendored 算法库；新 vendor `demo/clusterlod.h` 应保持来源与改动清单。

| 上游入口 | 拟本地职责 | 必须保留 |
|---|---|---|
| `clodBuild`：clusterize→partition→lockBoundary→simplify→outputGroup→pending | 替换 `GeometryCooker` 本地 DAG 主循环 | 分组边界锁、属性保护、失败终止、空输出处理、refine 映射、全部原始三角形 |
| `simplify`、`clodDefaultConfig` | 属性感知的选定光栅 profile | clamp、绝对误差尺度、所有启用分支及数值语义 |
| `boundsMerge` 与误差传播 | 模型误差与保守范围 | 上下级单调性；不得以精确当前 mesh 边界代替累计范围 |
| `clodBuildHierarchy` | 各 LOD 的空间 forest | 多 root；空间父节点不能充当可绘制 coarse |
| `clodLocalIndices`、meshlet codec | meshlet 本地索引、无损 transport | 顶点/三角形对应、索引次序及解码完整性 |

选定 profile：光栅默认结构、显式 max vertices/triangles 与 group 容量；空间分组/排序启用；ErrorClamped 启用；previous-error multiplier=1、additive=0 为起始基线；Permissive 启用并提供实际属性/保护；PreserveFolds 明确配置；不再默认双算 WithAttributes/WithUpdate。**Sloppy 默认关闭**，这是相对上游默认的显式 profile 差异，简化受阻时保留 terminal group；不以降属性质量求单 root。`simplify_dilate_borders` 普通资产关闭，植被必须明确分类、单独比较覆盖与外凸风险后启用，不因双面标志就无条件判定 foliage。终止粗层体积影响容量，不能隐藏。

首个工程 profile 固定为 max vertices=64、max triangles=128、min triangles=32、partition target=16、simplify ratio=0.5、stuck threshold=0.85、PreserveFolds=true、hierarchy fanout=8、geometry page=256 KiB；参数全部进入 recipe。它沿用当前顶点上界并给 group 页容量留余量，不能声称是本机性能最优。属性权重按项目现有有效流尺度逐项登记，普通/植被的保护与 dilation 是独立命名 profile；调整数值先更新身份与质量证据，不暗改旧资产。

不照搬 NVIDIA 的 `src/meshopt_clusterlod.h`：该副本标注来源另一个 revision，并增加 artificial single-cluster terminal group。选择上游原版多 terminal roots，模型 admission 计入全部 root pin。需要容纳 256 KiB 页时先选择有余量的分组目标，再检查真实输出；上游 partition target 不是硬最大值。超页不能丢 cluster 或拆坏共同简化语义：整体 group 可跨多个物理页时必须定义原子 group-ready；本轮优先保持现有单 group 可装入单页的格式要求，超出则在发布前明确失败，不能进入全场 cook 才发现。

### 3.2 运行时参考：NVIDIA vk_lod_clusters

固定 `20352f04a5bce46938ca63871c1389b0fac921fa`，Apache-2.0；其中 meshoptimizer 衍生文件另保 MIT notice。

| 具体源码 | 本地映射 | 适配边界 |
|---|---|---|
| `scene_cluster_lod.cpp::buildGeometryLod/storeGroup` | 构建回调→项目产品 | 保属性、bounds、refine；不引入人工单 root |
| `scene_streaming.cpp::cmdBeginFrame/handleCompletedRequest/cmdPreTraversal/cmdEndFrame` | 请求→读取→局部发布→fence 回收 | 参考组织；本地单提交，无 Vulkan task/CLAS 框架 |
| `stream_update_scene.comp.glsl::main` | 只更新装卸页面映射与驻留记录 | u32 bank/offset/size/generation 取代设备指针 |
| `traversal_run.comp.glsl`、`traversal_run_groups.comp.glsl` | 节点与 group/meshlet 分阶段，互补 LOD cut | 选 multi-pass 模式；不用持久全局轮询或固定 subgroup 宽度 |
| `streaming.glsl`、agefilter | 缺页去重、resident 使用与年龄 | 独立 u32 状态；不用 u64 地址高位编码时间 |
| `scene_cluster_compression.cpp::{compressGroup,decompressGroup}` | CPU 无损解码和 upload 分离的参考 | 不引入其有损位置/UV 量化，不声称磁盘层已被覆盖 |

该 sample 的主要流式边界是 RAM→VRAM；浏览器 HTTP/磁盘读取、locator、Worker、取消与安全输入验证属于本地完整工程。上游 persistent 最低 LOD 不计入其 geometry budget 的做法不采用：本地所有常驻粗层必须计费。

### 3.3 对照而非替换

`Scthe/nanite-webgpu` 固定 `b9cd33f65bb3cdba0464717e0fa621d330d2116f`，MIT。已查看 `cullMeshletsPass.wgsl.ts`、`drawnMeshletsBuffer.ts`、`rasterizeSwPass.wgsl.ts`：参考 WebGPU 接线；拒绝全 meshlet×instance 容量模型、16-bit depth+压缩 normal 的软件光栅和依赖重复实例展示的容量推论。不能把它的十亿“实例化三角形”当作本包独特几何的流式证明。

Nyx 既有 `bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b` / MiniEngine MIT 的 refine 互补、缺页保 coarse、HZB recovery 仅保留既有语义参考；不再另立并行 DAG 算法 donor。成熟 codec、cgltf、Zstd 的既有 pin/license 保留。

## 4. 统一数据模型与所有权

```text
源格式范围读取 → 规范化输入 → clusterlod → Geometry/Query 产品
  → 页面编码与顺序 shard → 原子 release root
  → 不可变 CPU 目录/模型元数据 → 持久 GPU 模型与实例表
  → GPU 视角/Query/Shadow 需求 → 延迟反馈
  → 有界批量读取/解码 → 上传及页面映射事务
  → GPU 完整 cut → 原生 Visibility/Depth → native shading/其他消费者
```

| 所有者（职责名称，非强制类名） | 唯一拥有 | 输入/输出及寿命 |
|---|---|---|
| Cook coordinator | 任务 DAG、成本/内存准入、checkpoint | 不做几何算法；失败取消并 drain |
| Native geometry worker | 本任务源解码、clusterlod scratch 与产品流 | 独立模型/材质域任务；输出就绪后释放 scratch |
| Release writer/verifier | 产品身份、physical extent、root 原子发布 | 不修改 LOD；独立验证不冒充写入自校验 |
| CPU asset catalog/content | 不可变目录、共享元数据、读取 lease | 不拥有长期 GPU buffer；同产品 revision 一份语义表示 |
| GPU Scene | 稳定实例 slot/generation、变换/材质/模型 handle | 只有应用编辑改变 membership |
| GPU Geometry store | 模型描述、层次/group/page tables、banks | device 生命周期；页面变化不更换世界身份 |
| Streaming controller | 活跃需求、读/解码/上传信用和 retirement | view/consumer demand 独立，resident 不留活跃读取队列 |
| Geometry work | 剔除、cut、work queues、映射快照读取 | 不读文件、不私自 submit、不 CPU 决定本帧 work |
| Renderer/FrameGraph | composition、宏依赖、统一编码/提交 | 不吸收算法和数据转换 |

模型内容的状态：`catalogued → metadata-ready → bootstrap-ready → drawable → retiring`。细节页单独具有 resident 状态，实例身份不随它变化。完整轻量实例目录可以保留在 CPU/GPU，模型细元数据只准备有需求者；全场目录存在不等于全场几何已加载。

版本分离：release/content identity；product revision；instance slot generation；membership revision；field revision；material program/resource revision；page map/content revision；physical binding/capacity epoch；device epoch；view/consumer demand epoch。普通字段编辑不使整个正在准备的结构事务重做；提交时重放相关字段 journal，并核对结构基准、资源 lease 和被移除身份。journal 断档仅对对应 source 做明确冷重同步，不恢复全场轮询常态。

## 5. 离线 cook 和发布

### 5.1 最短有效数据流

源范围解码与语义规范化→同任务内 clodBuild→紧凑 group/Query 输出→页面编码/压缩→持久产品 extent。避免 canonical、LOD、pack、逐页 CAS 文件、shard 之间多次完整展开与搬运；checkpoint 是可恢复的持久边界，不等于默认保存每种展开表示。大 scratch 可 spill 到有界顺序 segment，不能无界内存或删恢复能力。

沿用源 accessor/EXT_meshopt 解码、有效流裁剪、材质域与已验证输入规则。普通局部 glue 不另写算法。材质域分割必须保护 draw-side、alpha、纹理/UV 等真实语义；不为跨材质大合批破坏消费者。

### 5.2 Project metadata 与上游算法的接口

源 triangle/wedge 建立稳定局部 ID；初始 cluster 输出通过完整有向 triangle key+重复出现序号匹配输入，保重复三角形及其独立身份。coarse triangle 分配独立身份，绝不冒充原始叶三角形。DAG graph 和 refine 关系进入 Query 产品；源顶点身份、UV chart、法线/切线、材质域和项目仍需的 Surface 元数据逐项登记 producer/consumer。

**Query4 当前强制相关源表面，不具备粗层替代 exact query 的证明；这一语义必须保留。** 不能把视觉简化误差当作 ray hit/遮挡正确性依据。删除高开销 lineage 容器前，先确定所有存活字段如何由新表示生成。对于新的固定 profile，coarse 未移动源顶点可保源索引；植被 dilation 会修改位置，必须捕获回调时完整顶点，标记不再是 exact source vertex，并为 exact Query 保留独立叶数据。

若任何生产 consumer 要求逐 collapse lineage 而上游没有提供，必须在 U0/U1 证明可无损重建，或提供最小固定 donor 扩展和独立 oracle；做不到则报告合同缺口，**不得跳过此项进入大场景 cook 或以“之后补 Query”切换**。这是真实未解决的接入风险，不伪称已有实现。

### 5.3 并行、确定性与恢复

持久 Native 工作池，在独立模型/合法材质域之间并行，最大任务优先，按实际峰值估计内存而不是按线程数盲目准入。选择上游 `clodBuild` 原样内核，它本身没有承诺本地 group executor；本轮不假称巨型单模型会自动多线程。代表最大模型的单任务长尾必须先测；不达预算才研究固定层屏障、独立 group 结果按确定次序合并的 donor 扩展，不能直接跨组并行修改共享输入或给单模型切块造接缝。

输入、recipe、donor/local tool identity、语义配置形成 action key；新算法不得复用旧 LOD action。小改材质/实例或只改物理布局不能强制重算几何。持久输出写入时计算 hash/length；恢复在真实消费边界认证，不因“以前验证过”免除外部可变内容检查，不在同一阶段无理由反复扫描。默认全源快照每次独立运行认证一次；运行中源变化拒绝 commit。

失败先停止准入、取消/drain、记录未提交任务；已提交不可变产品保留。发布 root 必须最后原子替换；崩溃临时文件不成为有效产品。resume 入口唯一，不能通过完整编译入口重播已完成 producer。

### 5.4 页面格式与物理布局

优先沿用 OEGPACK5、Geometry/Query4 现有 codec/范围/身份合同，native 新输出必须接受现有 reader 的独立验证。新 recipe/tool/product identity 表达新算法，不滥用旧 identity；若现格式无法表示必要语义，只升必要产品版本并在切换前一次迁移全部生产 readers，不做 runtime 新旧 owner 桥。

保留 float32 几何精度，继续复用现有无损 meshopt/Zstd/Raw 可选择 codec；压缩率与解码成本独立核账，不新增未经授权的有损量化。bootstrap G/Q、模型元数据、同层局部 group 按消费局部性布局。页 transport 身份与 decoded 语义身份分开；完整 G/Q access unit、group 原子就绪与页内边界不得破坏。

地址目录使用紧凑 binary 与有界缓存。41GB 级包的全部 locator encoded 约 47.6 MB，本机候选缓存 64 MiB，但保留 bytes 与 decoded 辅助数据按实际计费。生成启动清单和页面局部性 hint 可以是可重建派生索引，必须绑定 release ID，不作为第二份可漂移产品真相。

不逐页 scratch→CAS 文件→copy/fsync；优先登记已认证 immutable pack slices，顺序写 shard。小产品聚合写入、批量 receipt、适当持久边界；不简单删 fsync 或独立校验。独立 full verifier 顺序读、bounded windows/Worker 解码，保持源覆盖/Query/placement 断言，逐阶段报告。单纯由 writer 计算的 hash 不能证明 decoder 正确。

## 6. 运行时：稳定场景与增量发布

CPU/GPU 保留便宜的实例目录，GPU 可以检查包围体与 readiness；首次需要某模型时异步请求元数据和 bootstrap。不能引用未就绪 group，也不能把 placeholder 当完整几何。主视角必需粗覆盖优先于细化，视角切换时先保障新增必需粗层，再提高细节。

以 ModelAsset/InstanceSet/Scene journal 为应用入口，普通 Mesh 和已有 GLB/web-cook 生产者最终提供同一产品合同。新增/删除/变换/材质更新变成持久表的 delta 事务。材质 program/association 只按新组合或真实变化准备，native pipeline 可缓存；不能声称当前每次都重编译 shader。补齐材质 UV 数组、纹理状态等实际 mutable 字段的通知，之后移除 materialShape 常态轮询；不能删轮询后漏更新。

GPU work resources 以 capacity/buffer/layout/device epoch 建立，逻辑实例数/页数只写参数。容量内实例增减不更换 workset；需要扩容时明确冷路径、新旧同时峰值及 fence。motion 保留上一已提交变换；新实例/删除/替换的历史有效性局部更新，不能每次 page map 更新重置全场 temporal。必要 effect invalidation 仍依据真实影响执行，不盲目保留失效历史。

多 Scene/多 View 共享 product 数据，实例身份和 View 历史分开；不同 device 的资源独立。取消一个 consumer 的需求不等于取消其他 consumer 正在读取的共享页面。

## 7. GPU 工作生成、覆盖、容量

### 7.1 核心选择

实例剔除→node wavefront→group/meshlet 互补 cut→候选压紧→原生 visibility。多 dispatch 通过实际间接计数决定工作；CPU 编码可与深度上界/有限 stage 数有关，不按每个实例编码命令。空队列 dispatch 和分轮开销计入成本，不为减少 dispatch 引入全局 persistent poll。

统一 SSE：object-space error、保守 transform scale、sphere distance/near clamp、投影与实际渲染高度。剔除 sphere 和 LOD metric 的累计 bounds 不混用。粗细双方使用同一有效映射快照和相同锚定/阈值，保留近面穿越、负缩放/非均匀缩放、终止 root 等边界。既有 anchor 若保留需证明不改变所选 profile 的互补条件，不能一侧有滞回另一侧没有。

缺页只延迟细化：bootstrap 是完整 root cut，已发布 coarse 覆盖在 fine 未完全可用时保持。模型至少全部必要 root pins 可用才宣称 drawable；pins 计入显存总预算。不能把空间 BVH ancestor 当 coarse meshlet。

### 7.2 溢出不能通过截断隐藏

优先在 admission 时认证每模型完整 emergency root cut 的成本，并为所有 admitted instances 的最低完整工作保留容量。其后细化使用额外额度。候选工作到最终 raster 前是事务：每条候选有 instance/context；队列溢出为对应实例标记失败，后续工作继续传播该标记；压紧阶段丢弃该实例全部细化候选，只输出认证 root cut。若无法确定是哪一实例造成溢出则整个对应候选事务回退，不能保留半个实例。此为本地容量适配，必须独立 CPU/GPU oracle 验证，不冒称上游直接实现。

该 coarse 回退只属于预算状态，必须报告 quality-target-unmet，不能写 settled 或伪报目标 SSE 达成。root cut 自身无法容纳时拒绝本次 admission 并报告缺失覆盖/容量要求，继续呈现上一有效帧；目录不被偷偷删除。普通稳态目标应尽量不触发此路径；最坏额外扫描/保留内存写入 Cost Card。

### 7.3 遮挡、光栅与直接消费者

保持覆盖正确的当前 HZB 路径；引入 previous-HZB early reject 必须完整携带 rejected work 的 second chance 与 current-depth recovery，不能只移植第一半。camera cut、resize、history invalid、模型新增/撤销时保守 fail-open。

继续使用 `NativeVisibilityPass` 的 depth32float/reverse-Z、稳定 VisibilityKey 与原生工作分区。大量微小三角形可能构成独立硬件光栅成本，需 timestamp 后判定；本轮不引入 16-bit 深度软件光栅或 impostor。软件光栅只有另行研究完整深度/身份/覆盖和真实成本后才可进入新单元，不作为本次架构切换必需依赖。

Shadow 有独立需求与 cut，不受主相机视锥截断；Query 使用 world-domain exact source 合同；Surfel GI/WorldRayScene 的 query references、原生表面几何恢复、motion、alpha/双面/透明分类同步接入同一持久数据。示例关闭效果不等于消费者迁移可以略过。

## 8. 页请求、I/O、驻留事务

### 8.1 延迟反馈与有效请求

缺页请求与 resident usage 分开产品：缺页按 product/generation/page+consumer priority 去重，GPU 原子 merge 保留更强需求；usage 用位图/分段年龄，在 GPU 上合并、按窗口延迟读取或生成 eviction candidates。避免每帧把全部 resident page 写成请求后在 CPU sort。反馈 ring 忙与 request queue 满分开计数。

请求至少关联 view/consumer epoch、lastSeen、优先级和内容身份。使用“更新快照覆盖旧需求”的语义，未再次需要的 queued 请求过期/降级；在途读取可取消或保留为有界缓存，完成后再次核对身份和需求。不能因为主相机转向误取消 shadow/query/shared View 需求。

环无空槽可跳过本次反馈，但必须保留未服务 GPU 标记或再请求机会；miss queue overflow 保留 pending bits 并分窗导出，不能清空后丢失需求。epoch 回绕、device reset、generation 重用有明确清理/拒绝语义。

### 8.2 调度和背压

优先级：当前必需模型 bootstrap/覆盖→当前视角缺页→活跃 shadow/query 明确需求→运动预测→保留/后台预取。不同 consumer 不能饿死：各必需类保留有限信用，同类内按等待时间和模型公平，不能先按历史 readsServed 再看当前缺页等级。

活跃 queued/reading/verified/uploading/retiring 分集合，resident 留持久表；dirty model 队列推进，不每帧遍历所有 registry。批量 `readPages`、priority、AbortSignal、lease 必须端到端保留，验证 page 顺序/身份/长度/hash。same-shard 相邻范围优先合并，限制 gap/过读量，不能为寻道局部性无限延迟紧急页。

编码缓存、解码 ready 队列、staging/GPU map transaction 各有独立 bytes 与 tasks 信用；下游阻塞时上游减速。准备延迟、队列深度、frame CPU time、upload 和 delayed GPU 时间构成反馈，timestamp 不支持时明确标注估计与 queue wall；相机 cut 不无条件把所有预算恢复满速。主线程只处理有界 journal/事务编码，不 await 当前反馈 map 或全部退休 fence。

### 8.3 原子映射与退休

`absent → queued → reading → verified → upload-staged → mapped → unmap-staged → retired → free`。payload copy→location copy→consumer 工作在同一提交 owner 中有序编码；on submit 才更新 CPU committed 状态；abort 保留或退回候选，不能提前宣告 resident。unmap 后等待最后在途引用 fence 再复用 range，CPU cancel 不等于 GPU 安全。

几何内容映射、Query 可见目录、相关内容 revision 必须在事务边界一致；不同 consumer 可有独立引用与 exact page pins。迟到结果核对 product/revision/generation/device epoch，任何失败不写新 owner。最后 lease 释放时停止新工作、drain/cancel IO、撤销可见性并等 fence，销毁 idempotent。

## 9. 能力与本机配置候选

创建资源前核对 storage buffer count/size、binding size、dispatch 维度、workgroup 限制、indirect 与所需格式。subgroup、timestamp 为可选能力，普通 portable profile 必须正确；不用 u64 atomic、bindless、mesh shader、ExecuteIndirect 或跨 workgroup 全局 barrier。保持完整 slot/generation，不截断以凑 namespace。

本机候选：1080p/100%/SSE2 基线；现有 4 Worker；HDD 2–4 合并 I/O 批次；紧凑 locator 候选 64 MiB。几何长期池候选 2 GiB 常规/3 GiB 压力档；这只是本机静态起点，不是实测最佳，不自动适配所有 8GB 设备。专用 8 GiB 与共享 31.9 GiB 不能相加当可用高速几何显存。

优先沿用四 bank 的可表示寻址，2 GiB 档对应每 bank 512 MiB，3 GiB 档对应每 bank 768 MiB；必须先协商实际 maxStorageBufferBindingSize/maxBufferSize 等能力，未达到时不能直接创建。选择更小档或在 U0 明确必要的布局适配，不能在高端配置名下假定浏览器已允许对应 binding。

预算必须拆为 bootstrap/动态 payload、GPU metadata、frame work/arena、targets/native/effects、upload、retired overlap 和桌面余量。优先首次进入大场景前分配所选几何 banks，稳定交互不通过整池反复增长；preallocation 的实际物理占用必须核账。无法准入应选更低容量 profile 或明确失败，不违反质量合同。浏览器不能可靠报告剩余 VRAM，不能承诺“自动把资源吃满”。

CPU 总预算包含 locator、模型 metadata、Query working set、编码缓存、Worker scratch 与 ready buffer，不能把各模块独立 ceiling 相加超过系统余量。最小合法单页/单模型任务先验证可表示，预算不能小于必要原子操作。

## 10. 成本卡与拒绝条件

设 N=已注册实例，M=模型数，P=所有页，Δ=本次字段/成员变化，A=活跃请求，V=GPU 当前实际遍历，Q=已驻留页。

| 阶段 | 理想/预期 | 最坏与新增成本 | 必须删除的旧税 |
|---|---|---|---|
| 稳定 CPU frame | journal 空时接近 O(1)，活跃调度 O(A) 或队列操作 | 动态编辑 O(Δ)；断档局部重同步 | O(N/M) shape/source snapshot 常态 |
| 结构增量 | O(Δ+新材质/模型组合) | 真扩容冷复制 O(capacity)，有界 overlap | 每批全量 capture/pack/material scene |
| GPU frame | O(N 初筛+V+实际 raster) | 深度上界 dispatch、局部随机层次读、demand atomics；候选多一次压紧 | 无消费资源、按全 leaf×instance 预分配 |
| 页反馈 | 缺页列表+usage 窗口 | bitmap O(P bits) 或分段目录、overflow 重试、resident aging 扫描 | 每帧 CPU 全 resident record 排序 |
| 驻留 | page payload+紧凑 metadata | bootstrap 必驻、固定池 reserve、fence 退休和上传重叠 | 世界更换导致 workset 重建 |
| 离线 | 一次解码、选定内核、一次必要输出 | 独立验证解码、巨型模型单任务、spill I/O | 双候选默认计算、反复全量物化/哈希/逐页文件 |

GPU 原生 triangles 的 ALU、samples、dispatch、atomics/barriers 不因新 owner 自动减少；新增候选压紧/usage 管理不是免费。比较 0/50/100% cache hit：可省物理读取近似 R/0.5R/0，但目录 lookup/解码校验/调度固定税仍存在；无局部性时合并读取收益可能为 0。若局部优化在理想条件仍无净收益，拒绝进入常态 hot path。不能以预算有界或 oracle 通过宣称提速。

## 11. 旧包、缓存、兼容与切换

1. 原 release root、所有 2828 个运行文件、cook-report/receipt、release ID 和全部运行依赖原位保留；本轮不删除、不覆盖、不自动 repack。旧约48.8GB包若仍在也不清理。源输入、固定 Native/tool 身份和诊断保留清单由 U0 确认；已清理的中间文件只登记缺失，不伪称可恢复。
2. 新输出使用独立目录与新 release ID；旧目录不作为 scratch。磁盘空间按旧包+新包+临时/验证峰值预估，空间不足先缩小代表输入，不删旧包腾空间。
3. 新运行时优先直接读取同一 OEGPACK5 合同的旧包；这是同一数据 reader，不保留旧 runtime adapter。旧包带来的误差/法线问题保持可见，不宣称已被运行时修正。
4. 目录派生不重算 LOD；物理重排/无损再压缩不必重算 LOD；新算法、误差/属性 profile 变化必须新 cook。三者分别标识与计时。
5. 不承诺所有旧缓存可复用。原始内容与不变 canonical 可在身份与输入合同匹配时复用；旧 LOD/旧 recipe/new donor 不匹配则明确 miss，不强行伪造 receipt。未来只改布局不使逻辑 geometry key 失效。
6. producer→产品→GPU/Query/Shadow/native consumers→device/reset/abort 全闭合后一次切换，删除旧生产路径。开发期允许 isolated builder/reference test，不接双 production owner。Git/原包/旧截图留作比较和回退依据，不做永久运行时选择器。

## 12. 未决事项、关闭点与验收

| 风险/尚未证明 | 必须关闭的时间 | 决策边界 |
|---|---|---|
| 项目 Surface/Query 元数据是否能完整接 clusterlod 回调 | U0 合同清单，U1 独立语义证明 | 不能删除语义后继续；必要 donor 扩展单独明示 |
| 多 terminal roots / 单页 group / bootstrap 总量 | U1 代表输入和 U3 容量准入前 | 不人工假 root、不丢工作；必要格式改变先写齐 readers |
| 巨型单模型单线程长尾 | U1/U2 大任务样本 | 原样复用不保证多线程；需时研究层屏障扩展，不先全场重跑 |
| 黑线/碎点的确切来源 | U5 正确性资格 | exact leaf、depth/ID/normal 对照；无依据不加效果掩盖 |
| stable 65ms 的 CPU/queue/GPU 各自占比 | U5 成本分解 | 不给 captureFields 单点包办归因 |
| 旧包能否原格式完整进入新消费者 | U0 格式矩阵、U4 切换前 | 若确需转换，在离线边界转换；不留旧运行时桥 |
| 新整体耗时/FPS | U5 固定条件比较 | 不承诺 3m45s、60FPS 或 GPU 必满 |

执行计划将这些风险放在其下游大成本之前关闭，而不是改一半才列为“后续优化”。正式验收区分内容正确、覆盖完整、目标画质达成和性能；只满足前两项不能标记全部完成。测试顺序与停止边界见配套执行计划，本轮不运行。
