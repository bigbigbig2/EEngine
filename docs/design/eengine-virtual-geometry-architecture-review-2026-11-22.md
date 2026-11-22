---
id: eengine-virtual-geometry-architecture-review-2026-11-22
state: current
verifies:
  files:
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/asset-core/src/geometry/GeometryCoverageError.h
    - engine/tools/asset-core/include/eengine_asset/GeometryAbi.h
    - engine/tools/asset-core/include/eengine_asset/GeometryCookRecipe.h
    - engine/tools/asset-package-planner.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/src/assets/codec/CookedAssetPreparation.ts
    - engine/src/gpu/GeometryPageScheduler.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/tools/offline-geometry-checkpoint.mjs
    - engine/tools/compile-offline-geometry.mjs
    - validation/labs/geometry-error-profile/run.mjs
---

# 虚拟几何全链路架构审查：从离线 cook 到运行时（2026-11-22）

范围：Zorah 场景的完整链路，离线 cook → 包格式与分片布局 → 浏览器传输 → 解码 → 驻留与调度 → GPU 选择与光栅。目标是“极致性能的 WebGPU 引擎”，所以只看结构性的杠杆，不再做参数微调。

数据来源（全部为已有产物，本次没有新跑测试）：

- cook：`D:/EEngineRuns/zorah-d-20261116/reports/`、`work/zorah/2026-11-16T12-09-16-314Z/summary.json` 与 `events.jsonl`（11-16 那次完整 cook）。
- 运行时：执行记录第六至八轮（[geometry-streaming-convergence](../workstreams/geometry-streaming-convergence.md)），`.local/zorah-closure3-20261122/`。
- 代码：本文 frontmatter 列出的文件。

标注：**[实测]** 来自产物；**[推断]** 由实测和代码推出、未单独验证；**[估计]** 是收益量级的估算。

## 0. 结论

> **第二版修订（同日）**：第 10 节按实测改写了路线。两条原结论被推翻：误差界**没有**过保守（E1，第 6、10.1 节）；packet 阶段**已经是**顶点拉取，并且在光栅前裁掉约 68% 的三角形，"用顶点拉取替代它"不成立（第 10.4 节）。下面第 0–7 节保留原文作为记录，执行以第 10 节为准。

整条链路最大的问题不在某个调度参数，而在三处结构性选择，它们互相放大：

1. ~~**误差界很可能过于保守。**~~ **已被 E1 否定（第 6 节）。** 概览每像素约 10 个选中三角形是实情，但按相同画面误差比较，Nanite 式 max 误差用的三角形和页数与现状相当：现有误差与像素误差对应，没有系统性偏大。三角形多来自几何本身，不是误差度量。cook 里 82% 的 coverage 时间也只来自双面材质（植被与双面建筑），见 2.1。
2. **包的物理布局对读取不友好。** [实测] 每个页的 geometry 与 query 两个 blob 交替排列，分片按内容哈希分桶，运行时再经 256 个哈希分布的定位页查偏移。结果是渲染需要的相邻几何页之间总隔着 query 数据，请求合并不了，浏览器每秒约 600 个请求就成了上限（第八轮已证实不是服务器或 HTTP/1.1 的问题）。
3. **cook 的算力用错了地方，I/O 走了最慢的盘。** [实测] cook 6.2 小时，其中每个 job 单线程、coverage 误差占 job 时间的 82%；导入在机械盘上 16 路随机读，累计 7 小时；发布阶段把 52 GB 在同一块机械盘上读写了 4 遍。

误差对照实验的结果见第 6 节；修订后的详细设计与执行顺序见第 7 节。

## 1. 全链路现状（数字）

| 环节 | 现状 | 来源 |
| --- | --- | --- |
| 源 | 16.27 亿三角形，2068 mesh / 3163 primitive，19067 实例，10 GB glTF | [实测] cook summary |
| cook 总耗时 | 22286 s（6.19 h）；另外独立校验 1174 s、D→C 复制 1793 s，全流程 7.04 h | [实测] pipeline-summary |
| cook 分段 | 几何管线 16534 s，发布与完整性 5133 s，统计 611 s | [实测] |
| 产物 | 1246 个 Product，237734 页，3149 个分片（平均 16.5 MB），485574 个 blob，运行时 48.5 GiB | [实测] |
| 解码后体积 | 几何 52.5 GB + query 16.3 GB；页内 padding 9.85 GB（几何解码字节的 18.8%） | [实测] job 统计 |
| 存储密度 | 压缩后几何 24.6 B / 输入三角形，含 query 32 B；Nanite 在 Valley of the Ancients 上平均 14.4 B / 输入三角形（Epic UE5 Nanite 文档给出的数字） | [实测] / 公开数据 |
| 顶点格式 | 位置 float32 SoA（12 B），法线 4 B，其余属性各 4 B；meshlet 头 44 B（含 float AABB），group 头 64 B | 代码 `GeometryAbi.h` |
| 页 | 解码 256 KiB 固定页，zstd-9；压缩后几何页平均约 168 KB、query 约 51 KB | [实测] / [推断] 由总量平均 |
| 传输 | 浏览器内约 600 请求/s、约 110 MiB/s；单批读取 p50 约 150 ms；Vite / Node HTTP/1.1 / HTTP/2 无差别 | [实测] 第八轮 |
| 解码 | cooked Worker 每页约 2.2 ms（zstd 1.0、法线锥 0.57、校验 0.26、SHA-256 0.19） | [实测] 第七轮 |
| 线程跳转 | IO Worker → 主线程 → cooked Worker → 主线程 → GPU；Worker→主线程接收 p50 约 20 ms | [实测] |
| 驻留 | 概览 15131 页 / 1.40 GB；走完 6 站后 25353 页 / 3.12 GB；约 15% 常驻页从未被使用 | [实测] |
| 冷启动 | 概览收敛 30–35 s | [实测] |
| GPU（概览，13.0 ms） | packet 参数 5.07 ms、首次遍历 3.04、光栅 1.92、HZB 补遍历 1.28、表面 1.22 | [实测] return-check |
| 三角形密度 | 选中 cluster 207174 个；光栅 666 万三角形，裁掉 1388 万 | [实测] |

## 2. 离线 cook

### 2.1 时间去了哪里

3163 个 job 的分项（单 job 内是单线程：job CPU 用户时间合计 34760 s，约等于 job 墙钟合计 36990 s）：

| 分项 | 合计 | 占 job 时间 |
| --- | --- | --- |
| coverage 误差（`TriangleUpperBound`） | 30290 s（8.4 h） | **82%** |
| clod 构建（meshoptimizer） | 4849 s | 13% |
| 边界锁定 | 1028 s | 3% |
| 身份 / 序列化 | 806 s | 2% |
| 导入（另计，不在 job 墙钟内） | 25180 s（7.0 h），单个最长 2188 s | — |

调度上 [实测]：前 3.5 小时只完成 774 个 job，之后 30 分钟完成 2379 个。大 job 先跑（单个工作集 4.9–11.6 GB），按 48 GiB 内存准入，16 路并发实际只跑得满几个；同时 16 路在机械盘上随机读同一个 10 GB `.bin`（11-16 采样：D 盘 96% 忙、队列 23、读 47 KB/s）。组装并发 2、压缩单线程。

发布阶段 [实测]：`package-shards` 3612 s，按 1 并发写 52 GB（约 14 MB/s，源和目标在同一块机械盘）；之后整读校验 677 s、几何检查 607 s，cook 外再独立校验 1174 s，再复制到 C 盘 1793 s。

### 2.2 方向

**C1. coverage 误差并行化（最高优先级，低风险；已完成，见 7.7）。** 注：coverage 只对双面材质计算。 代码里每个 group 的 `transitionError`（对粗面建 BVH，对细面每个三角形做 4 次最近点查询，必要时递归细分两层）只依赖本 group 的细/粗 meshlet，不依赖其他 group 的结果；依赖链只在随后那一步 `coverageErrors[id] = previous + transition` 里，是廉价的标量传播。所以可以先并行算完所有 group 的 transition，再按 fine-first 顺序串行传播。结果逐位相同（max 规约顺序固定），确定性不受影响。[估计] job 内 82% 的部分按 16 线程，加上 job 间并行已存在，cook 几何管线可从约 4.6 h 降到 1 h 左右，前提是 C3、C4 同时解决长杆。

**C2. coverage 算法本身。** double 精度标量 + 递归细分。可选：float + SIMD（误差界加安全余量即可保持保守）；每个 group 的 BVH 改为扁平数组 + 栈遍历；或者整体搬到 GPU compute（每个细三角形一个线程，天然并行）。但先做 E1（第 6 节），如果误差度量要换，这部分可能整体删掉。

**C3. 巨型 mesh 内部并行。** clod 构建对一个 primitive 是单线程的。已有 `CookedGeometryDomain`（空间切分 + 开放边界锁定，域容量 2 GiB）。把域容量降到 128–256 MB，让大 mesh 拆成几十个域并行构建，只在上层合并。代价是域边界上的锁定顶点会让简化质量略降，需要按 E1 的同一套图像对照验证。

**C4. 源 I/O。** 源 glTF 放 NVMe，或者由单线程按文件偏移顺序把 accessor 读进内存再分发给 job。机械盘上的 16 路随机读是这次 7 小时导入时间的主因 [推断]。

**C5. 发布与校验。** 现在 52 GB 被写入 CAS、再读出写成分片、再整读校验、再独立整读校验、再复制，同一份数据经过机械盘 4–5 次。方向：组装输出直接按最终分片布局写（CAS 只存小的元数据和 action key）；写入时流式计算哈希，只在写时校验一次；独立全量校验作为可选的发布门禁，不进每次 cook。[估计] 发布 + 校验 + 复制约 2.3 h → NVMe 上 10–15 分钟。

**C6. 增量 cook。** 已有 action key / reused 字段。目标是改一个 mesh 只重 cook 该 Product 并重排受影响的分片（分片按 Product 聚簇后，见 F3，这个很自然）。

## 3. 包格式与布局

**F1. 布局：geometry 与 query 分离，页按局部性排。** 现状（`compile-asset-release.mjs`）：每个页的 geometry blob（order 0）与 query blob（order 1）用同一个 accessUnit，交替排列；分片桶按 `contentHash(locality)` 的首个十六进制字符分 16 桶；同一 Product 的页连续，页序为 pageId。渲染只读 geometry，所以任意两个相邻几何页之间都隔一个约 51 KB 的 query blob [推断]。这与第八轮测到的“合并空洞 1 MiB 时多拉 23–25%、收紧到 64 KiB 后请求数 +40%”完全吻合：收紧后两页之间 51 KB / 336 KB 的空洞比例超过 1/8，合并被禁止了。方向：

- query 页单独成区（或单独分片），渲染流里只有几何页。
- Product 内的页序按 DAG 局部性排：同一父节点下的子 group 所在页相邻，粗层在前。这样“细化一块区域”对应一段连续字节。
- 所有 Product 的粗层（例如误差最大的前 2–3 层 + bootstrap）放进一个连续的“粗层包”，冷启动用几个 MB 级的大请求读完。冷启动 30–35 s 的大头是逐层往返，粗层包能直接砍掉它 [推断]。

[估计] 物理请求数降低一个数量级，每个请求 1–4 MiB（第六轮基准：单个 4 MiB 请求约 270 MB/s）。这是第八轮发现的“每请求开销”上限的正解：不是放宽合并空洞，而是让需要的字节本来就连续。

**F2. 运行时寻址：位置寻址，不走内容寻址。** 现在运行时由 blob id 经 256 个按哈希分布的定位页（共约 45 MB）查分片和偏移。内容寻址对 cook 缓存和去重是对的，对运行时没有好处：定位页本身要额外读取，而且按哈希分布没有局部性。方向：发布时把每个 Product 的页表直接写成（分片, 偏移, 长度），随 Product 元数据一起加载；内容哈希只留给 cook 端和可选校验。

**F3. 存储密度：量化与位打包。** 位置是 float32 对象空间、meshlet AABB 也是 float。方向（Nanite 的做法）：每 cluster 位置量化到整数网格（精度由 cook 配方给，例如对象尺寸的 2^-16–2^-20），按 cluster 范围位打包；法线八面体 2×8–12 bit；UV 按 cluster 范围量化；meshlet 包围盒相对 group 量化。[估计] 几何字节降 40–50%，从 24.6 B / 输入三角形向 Nanite 的 14.4 B 靠近。驻留内存、传输、上传、解码都按比例受益。代价：GPU 端解码（或驻留格式也保持量化，在 VS/遍历里解），格式版本要升。

**F4. 页大小与填充。** 256 KiB 固定页，解码 padding 占 18.8%。上传时已按 group 压实（每页上传约 163 KB），但驻留预算、额度、解码缓冲都按页计。方向：页大小降到 128 KiB，或改为变长页（目录记录真实长度）。和 F1 一起做，让“页”只是传输与驻留的单位，不再是 256 KiB 的格子。

**F5. 运行时完整性校验。** 每页 SHA-256（0.19 ms）和逐页结构校验在生产路径上可以换成：清单级可信（HTTPS + 清单哈希）加每页廉价校验和（CRC32 / xxHash）；SHA-256 留给调试模式与发布门禁。

**F6. GPU 解码（中期）。** 压缩格式设计成可在 compute shader 里解（位打包 + 简单熵编码，或 meshopt 风格的 GPU 可解码编码），CPU 侧只做通用 LZ 或干脆不做。CPU 每页 2.2 ms 中 zstd 占 1.0 ms、法线锥 0.57 ms（可移到 cook 期）。GPU 解码后上传的是压缩字节，PCIe 和 `writeBuffer` 量同步下降。

## 4. 运行时加载与调度

**R1. 传输。** 第八轮已证实本地上限在浏览器内每请求开销（约 600 次/s），换服务器或 HTTP/2 都没用。唯一的结构性解法是 F1 + F2：更少、更大、连续的请求。真实网络上还会叠加带宽限制，那时 F3 的字节减少会成为主导。

**R2. 线程架构：数据不经主线程。** 现在每页至少两次回主线程，Worker→主线程接收 p50 约 20 ms，因为主线程同时在跑帧。方向（依次加深）：

1. IO Worker 与 cooked Worker 之间用 MessageChannel 直连，解码 Worker 直接接收字节。
2. 解码结果写入 SharedArrayBuffer 环形暂存区（页面已开 COOP/COEP），主线程每帧只按 SAB 里的就绪描述 `writeBuffer`，不再接收和拷贝对象。
3. 远期：渲染器整体搬进 Worker（OffscreenCanvas + 在 Worker 里创建 GPUDevice），主线程只剩输入和 UI，这对“运动帧”和长任务是最彻底的解法。

**R3. 调度：一个预算，一个队列。** 现在叠了多层各自排队的限制：scheduler 读取槽（64）、cooked range 通道（64）、`CookedAssetCredit` 的 total / encoded / ready、IO 通道、每帧上传额度与自适应限流、Worker 流水线深度。每层都有自己的等待，第七、八轮的测量里大量时间是“等额度”。方向：端到端只保留一个“在途字节”预算和一个按（误差优先级, 截止时间）排序的队列，从发请求到上传完成只在入口准入一次；下游只做背压，不再各自重排。第八轮里读取槽 64 只在出现 270–320 ms 长帧的运行里，读取槽 32 没有，这类交互说明层数越多越难推理。

**R4. 驻留。** 约 15% 常驻页从未被使用（预测请求与局部性伴随页带进来的）。方向：预测请求按命中率自适应（命中率低就收窄）；淘汰按“最近被选中时的屏幕误差 × 时间”而不是纯 LRU。

**R5. 持久缓存。** OPFS 区间缓存现在开启后页面不启动。修好它对二次访问是质变：二次加载应接近本地盘速度。配合 F1 的大块布局，缓存粒度可以是整段而非单页。

**R6. 冷启动。** 30–35 s 主要是粗层逐层往返（每层要等 GPU 报出下一层需求）。方向：F1 的粗层包一次读完；首帧前在 CPU 端按相机直接算出粗几层（误差元数据很小，可随 Product 元数据加载），不必等 GPU 反馈逐层发现。

## 5. GPU 端

**G1. 三角形密度。** E1 已确认现有误差不偏大（第 6 节），换误差度量不能在同等画质下减少三角形。要以更少三角形得到同样画面，方向是更好的简化（植被保面积、双面建筑不做植被处理，见 7.2 A8），不是放宽误差。

**G2. 去掉 packet 压实（5.07 ms / 13.0 ms）。** 现在每帧用 compute 把可见三角形的索引压实写进索引缓冲，再 `drawIndexedIndirect`。666 万三角形意味着每帧写约 80 MB 索引。方向：顶点拉取（vertex pulling）—— 每个可见 cluster 作为一个 instance，VS 用 `instance_index` 找 cluster、用 `vertex_index` 从页内 u8 局部索引取顶点，不再写索引缓冲；每个光栅类别一个 `drawIndirect`。设计文档 B 节“去掉 packet 空窗口开销”可以直接升级为“去掉 packet”。

**G3. 小三角形软件光栅（研究项）。** Nanite 的大部分收益来自 compute 软件光栅 + 可见性缓冲。WebGPU 核心没有 64 位原子，深度 + ID 无法一次 `atomicMax`；可行的变体是两遍（先 u32 深度 `atomicMin`，再按深度相等写 ID）或降低 ID 位宽。先做 G1、G2，若三角形密度降到每像素 1 个以下，硬件光栅可能已足够，这项可以不做。

**G4. 法线锥与包围盒在 cook 期算好。** 运行时 Worker 每页 0.57 ms 在算法线锥；改到 cook 期写进页，同时按 F3 量化。

## 6. 误差度量对照实验（E1，2026-11-22 完成）

实验与数据：`validation/labs/geometry-error-profile/`（README 有完整表格），原始结果 `.local/e1-20261122/`。Zorah 的 6 个模型（石地面、拱门、立面装饰为单面；绿篱、花、灌木为双面植被），3200 万源三角形。两种配方生成的 cluster、group、DAG 逐位相同，只差记录的父误差。7 个机位 × SSE 8/4/2/0.5，参考图为现状配方 SSE 0.5。

- 同一 SSE 下，max 误差选的三角形少 3–15 倍，但植被变稀、立面镂空变粗。
- 按相同画面误差比较，两者三角形与驻留页相当（max 误差 SSE 0.5：4750 万、误差 0.068；现状在 SSE 4 与 2 之间插值到同一误差约 4700 万）。
- 结论：现状误差没有系统性偏大，默认配方不变；max 误差保留为对照配方（`meshoptimizer-clod-max-error-v1`）。
- 附带数据：SSE 4 时 GPU 完整命令 6.6–8.2 ms，其中 packet 参数（索引压实）2.2–3.7 ms，是 GPU 端最大的单项。

## 7. 详细设计与执行顺序（2026-11-22 修订）

### 7.0 原则

- 同一概念只保留一份实现：cook 与 repack、新旧路径之间共用函数；新路径与旧路径并存只到对照通过为止，通过后删除旧路径。
- 生产快路径与校验路径分开：发布门禁做完整校验，日常 cook 与运行时只做廉价校验。
- 数据格式只在阶段 C 升级一次；阶段 A、B 不改页内字节。
- 迭代用 Zorah 子集（`.local/e1-cook.mjs` 的做法，几分钟一次）；完整 Zorah 只在阶段末验证，近景单站约 5 分钟。
- 每项有明确验收；单次测量的结论标注为单次。

### 7.1 阶段 A：包布局（不改页内字节，可由 repack 从现有 release 生成）

**A1 geometry 与 query 分段（已实现）。** `geometryPageLayoutHints(productId, pageId, bootstrap)`（`asset-package-planner.mjs`）是唯一的页布局规则，cook 发布（`compile-asset-release.mjs`）与 repack（`repack-asset-release.mjs`）共用：几何页 accessUnit 为 `<product>/<page>`，query 为 `<product>/query/<page>`，二者不再同属一个访问单元，query 排在本 product 全部几何页之后。验收：子集上几何页后紧跟几何页的比例 > 98%（实测 3871/3927，空隙 55.7 → 0.1 KiB）；完整 Zorah repack 后近景 A/B：HTTP 请求数、单批读取、判定收敛。

**A2 页序局部性（先测再改）。** cook 的页打包 `tier-locality-bounded-best-fit-16-v1` 已按层级与局部性分配 pageId，A1 后物理顺序即 pageId 顺序。先用 A1 的近景运行统计每个读取批次内 pageId 的连续段数与合并后的 HTTP 请求数；若平均每批需要的连续段数接近 1，则不改；否则在发布时按（product，层级，页包围盒 Morton 码）重排，规则仍写在 `geometryPageLayoutHints` 旁边，由同一函数输出排序键。

**A3 合并空洞上限重新评估。** 第八轮把几何读取合并空洞收紧到 64 KiB、1/8，是在交错布局下为了少拉 query 字节；A1 之后几何页之间几乎没有空洞，这个上限几乎不再起作用。A1 的 A/B 同时记录多拉比例与请求数，若请求数已大幅下降且多拉比例仍低，保持现值；否则调整。

**A4 粗层段。** 每页的层级 = 页内 group 的最高 lodLevel（包内 `pages[i].firstGroup/groupCount` 与 `groups[].lodLevel` 可得）。发布时把每个 product 的 bootstrap 页与前 K 层页（K 由层级分布定，目标是粗层段约占几何字节 5%）放入独立的 `coarse` 桶，按 product、层级排列，使冷启动的逐层读取落在少数连续区间。运行时不改。验收：冷启动概览收敛时间与冷启动阶段请求数。

**A5 几何页直接寻址。** 现在每个几何 blob 先查 256 个按哈希分布的定位页（约 45 MB）再读分片。发布时在 `geometry-product` 记录中增加每页的（分片、偏移、长度），运行时加载 product 时一并得到，几何页读取不再查定位页；定位页保留给其他 blob 与校验。release schema 增加可选字段，旧 release 照旧走定位页。验收：近景与冷启动的定位页读取字节与请求数归零（几何部分）。

### 7.2 阶段 A′：cook 执行与存储

**A6 线程总量。** 每个 prepare 任务在启动时取 `threads = ceil(逻辑核 / 当前在跑任务数)`（上限逻辑核数），由调度器在派发时计算并经 `--threads` 传入；任务多时每个任务线程少，长尾只剩几个大任务时线程多。线程数只影响执行，不进入动作身份（已由 `GeometryCookExecutionV4` 保证）。

**A7 导入并发默认值。** `importConcurrency` 默认 4（11-16 证据：单独导入 2–3.5 s，16 路同时读机械盘 170–190 s）；Zorah 的 cook 脚本显式设定。

**A8 双面处理规则（先测再改）。** 现在只要材质双面就做边界膨胀和 coverage 误差。Zorah 的 coverage 时间 29725 s 中 99% 来自双面不透明 mesh（叶片材质在 cook 时被改写为不透明，所以不能用 MASK 判断）。候选规则：双面且开放边占比超过阈值（`sourceOpenEdges / 边数`，cook 已统计）才膨胀。先在子集上对双面建筑与植被各做开/关对照（三角形、画面误差、cook 时间），再决定；规则变化会改变 cook 输出，需要新的层级算法版本号。

**A9 冷热分盘。** 动作缓存分两个根：LOD 域（被组装随机读，约 71 GiB）可放 NVMe，组装包与发布（顺序写）放大盘。实现为 `AssetCompilerStore` 的第二个根（`lodCas`），LOD 动作与导入索引写入它，组装与发布写原根；身份与校验不变。

**A10 发布只写一遍。** 现在组装包写入 CAS，发布再把页切片复制成分片。目标是发布直接引用组装包里的页切片写分片后，可选删除组装包（`--drop-assembled`），省约 40 GB；完整去掉中间副本要求组装直接按分片布局输出，放到阶段 C 与新格式一起做。

### 7.3 阶段 B：顶点拉取替代索引压实

现状：选择阶段得到可见 cluster；packet 计算阶段把每个可见三角形的索引压实写入索引缓冲并写出精确 primitive id，然后每个光栅类别一个 `drawIndexedIndirect`。概览 13 ms 中占 5 ms。

设计：

1. 选择/packet 阶段只输出“可见 cluster 列表”（每个 cluster 一项：页内三角形与顶点偏移、三角形数、实例），不再逐三角形写索引。
2. 每个光栅类别按三角形数分两档（≤ 64、≤ 128），各一个 `drawIndirect(vertexCount = 档上限 × 3, instanceCount = cluster 数)`；顶点着色器用 `instance_index` 取 cluster，用 `vertex_index / 3` 取三角形，从驻留页读 u8 局部索引与顶点；超出该 cluster 三角形数的调用输出被裁掉的退化位置。
3. primitive id 由 cluster 编号与三角形序号组成，经 flat 插值传给片元，替代 packet 写出的精确 id。
4. 代价：没有索引缓冲就没有顶点复用，顶点着色调用约为三角形数 × 3（现在约 1 倍）；两档上限限制空调用浪费。是否净收益以 GPU 计时为准。
5. 新旧路径并存到对照通过：同一机位同一帧可见性缓冲逐像素一致、GPU 计时在子集和完整 Zorah 概览都更低，通过后删除 packet 压实路径。

### 7.4 阶段 C：新几何页格式（一次升级）

1. 位置按 asset 统一步长量化（步长由配方给，默认 asset 包围盒最大边的 2^-16），每 cluster 存整数原点与每轴位宽，顶点按位宽定宽打包；query 页保留精确浮点，精确查询不受影响。
2. 法线保持八面体编码；UV 按 cluster 范围量化，位宽由配方与纹素误差定。
3. 法线锥、cluster 包围盒在 cook 期算好写入页（运行时 Worker 每页省约 0.57 ms），包围盒相对 group 量化。
4. 页改为变长（目录记录真实长度），去掉 18.8% 的填充。
5. 显存保持量化格式，由阶段 B 的顶点着色器直接解码；传输外层仍用 zstd（CPU 解）。
6. 校验：生产路径每页 CRC32；SHA-256 与结构全量校验放在发布门禁。
7. 版本：`vertexProfileVersion` 与页格式升级；子集先闭环（画面对照、字节、GPU 时间），最后按 A9 的冷热分盘完整 cook Zorah 一次。

### 7.5 阶段 D：运行时线程与调度

1. IO Worker 与解码 Worker 之间用 MessageChannel 直连，压缩字节不经主线程。
2. 解码输出写入 SharedArrayBuffer 环形暂存区（页面已开 COOP/COEP），主线程每帧只按就绪描述 `writeBuffer`，不再接收对象。
3. 一个预算、一个队列：入口只保留“在途字节”预算与按（误差优先级、截止帧）排序的队列，读取槽、cooked 额度、IO 通道合并为这一处准入；下游只做背压。读取槽数量不再是调参项。
4. 验收：Worker→主线程接收延迟消失；近景时间不劣于现状；运动测试同一 release 重复 3 次，> 33 ms 帧与长帧不劣于现状。

### 7.6 不在本轮

GPU 解码、OPFS 持久缓存、渲染器进 Worker、软件光栅（见第 5 节与执行记录），以及虚拟纹理与几何的统一流式核心。

### 7.7 执行状态

| 模块 | 状态 |
| --- | --- |
| E1 误差对照 | 完成，`65460e1c` |
| coverage 并行、源读取准入 | 完成，`65460e1c` |
| A1–A5 | 进行中 |
| A6–A10 | 未开始 |
| B、C、D | 未开始 |

## 8. 工程与验证体系

- **测量**：近景单站波动约 ±0.5 s，运动测试同一代码在 80–127 之间跳。阶段 1 之后的每项决策都需要同条件重复 3–5 次并报告分布，最好固化成一条可无人值守跑的性能回归（固定 release、固定相机轨迹、输出分布）。
- **两条路径**：cook 与运行时都有大量“证明 / 证书 / 逐位校验”逻辑。它们对正确性有价值，但生产快路径应与调试验证路径分开：发布门禁跑全量验证，日常 cook 与运行时只做廉价校验。
- **小场景先行**：E1、F1、F3 都应先在一个能 10 分钟内 cook 完的子场景上闭环，再上全量 Zorah。全量 cook 6 小时的循环太慢，不适合做格式迭代。

## 9. 未核实与待决

- query 数据的运行时用途（拾取 / 光线查询 / 证明）本次没有逐一核对；F1 只要求它不与几何页交错，不要求删掉。
- “相邻几何页之间隔着 query blob”是由代码中的排序规则与总量平均推出的，没有逐个分片核对偏移；可用一个小脚本对一个 Product 打印页偏移确认。
- 三角形密度偏高的原因除误差度量外，也可能有遍历判定（包围球投影的保守性、实例缩放上界）的贡献；E1 能区分前者，后者需要在同一 cook 下对比误差投影公式。
- 收益估计（cook 小时数、请求数、字节比例）都是量级估算，以阶段 1 的实测为准。

## 10. 第二版：按实测修订的详细设计（2026-11-22）

本节是执行依据。范围只含虚拟几何的近中期工作；远期项（GPU 解码、OPFS 持久缓存、渲染器进 Worker、软件光栅）和虚拟纹理不在内。

### 10.1 已经被测量否定或修正的判断

| 原判断 | 实测 | 修正 |
| --- | --- | --- |
| 误差界过保守，换 Nanite 式误差可以大幅减负 | E1：同一 SSE 下 max error 三角形少 3–15 倍，但按相同画面误差比较，两者三角形与页数相当（`validation/labs/geometry-error-profile/README.md`） | 保持 certified coverage；max error 只作对照配方 |
| coverage 误差占 cook 82%，是全局问题 | 只对双面（dilate）域计算；Zorah 1426 个双面 mesh 承担全部 30285 s | 并行化（已完成），并修正双面判断（10.3 A6） |
| packet 压实可以用顶点拉取替代 | packet 的光栅已经按 `cluster<<8 \| 局部顶点` 拉取顶点；emit 阶段逐三角形做背面/微小三角形裁剪，概览裁掉 1388 万、留下 666 万 | 不替代；改为拆分测量与定向优化（10.4） |
| 本地加载受服务器 / HTTP/1.1 限制 | Vite、Node HTTP/1.1、HTTP/2 下单批读取都约 150 ms | 上限是浏览器内每请求开销，靠连续布局减少请求（10.2） |
| 导入慢是 CPU | 同一 primitive 单独导入 2–3.5 s，11-16 在机械盘 16 路并发下 170–190 s | 导入单独准入，源放 NVMe（10.3 S1） |

### 10.2 包布局（阶段 A）

**A1 geometry 与 query 分离（已实现）。** `geometryPageLayoutHints(productId, pageId, bootstrap)`（`asset-package-planner.mjs`）是唯一的布局规则，cook 发布与 release 重排都调用它：几何页的 affinity/accessUnit 为 `<product>/<page>`，query 页为 `<product>/query/<page>`，affinity 排序天然把一个 Product 的几何页排成连续一段，query 跟在后面。不改任何 blob 字节或 ID，只改物理位置，所以旧 release 可以用 `repack-asset-release.mjs` 直接转换，不需要重新 cook。

- 验收：分片审计中“几何页后面紧跟几何页”的比例；近景单站的 HTTP 请求数、单批读取时间、中等精度 / 归零 / 收敛时间，与旧布局（`zorah-b2-fast-20261122`，同一独立服务器）比较。
- 运行时不改：已有的几何读取合并（单次至多 4 MiB、空洞 ≤ 64 KiB 且 ≤ 有用字节 1/8）在页连续后自然把相邻请求合成一个。

**A2 页序。** Native 打包算法是 `tier-locality-bounded-best-fit-16-v1`，页号已按 LOD 层与空间局部性分配。先以 A1 的页号顺序验收；只有当实测显示一次需求批次仍跨越大量不相邻页号时，才在 `geometryPageLayoutHints` 里引入按 DAG 父子关系的排序键（那需要发布阶段读取页内 group 的层级，格式不变）。

**A3 粗层包、A4 直接寻址。** 两者都需要发布阶段知道“页属于哪一层”以及在 Product 元数据里写分片偏移，属于格式变化，并入阶段 C 一次完成，不单独升级格式：
- 粗层包：页目录增加每页最粗 group 的 LOD 层；发布时把每个 Product 最粗的若干层（解码后合计不超过配额）放入 `coarse/*` 桶，冷启动在 CPU 端按相机算出需要的粗层，用少量大请求读完。
- 直接寻址：geometry-product 记录每页（分片序号、偏移、长度），运行时读几何页不再查定位页；定位页只留给非几何 blob。

### 10.3 cook（阶段 A 的 cook 部分与存储）

**A5 线程总量规则。** `--threads` 只影响执行。规则：每个域 cook 启动时取 `threads = clamp(floor(P / 当前正在运行的域 cook 数), 1, P)`（P 为逻辑处理器数，可用 `cookThreads` 设上限）。并发满时每个任务约 1 线程，长尾只剩少数巨型任务时它们拿到全部核。输出与线程数无关（C++ oracle 已验证 1/4/16 线程逐位相同）。

**A6 双面判断。** 现状：材质 `doubleSided` 即做边界膨胀与 coverage 误差。边界膨胀只对开放边界、单层的薄片（叶片、草）有意义；双面的封闭建筑（Bistro 132 个材质全为双面）不需要它，还白付 coverage 成本。规则改为配方字段 `borderDilation`：
- `two-sided-v1`（现状，默认保持到阶段 C）：所有双面域。
- `foliage-v1`：双面且（MASK 或 BLEND）的域。
字段进入配方 JSON 与动作身份；默认值在阶段 C 的格式升级时切换为 `foliage-v1`，与新格式一起只重 cook 一次。切换前用 E1 工具在 Bistro 与 Zorah 子集上对比画面。

**S1 冷热分盘。** 随机读的数据（源 glTF、LOD 域）放 NVMe，顺序写的数据（组装包、release）可以放机械盘。现状只有一个 CAS 根。设计：组装动作的输出写入 `assemblyCas`（缺省等于 `cas`），发布阶段从组装 CAS 读取包；动作身份不变，只是存放位置不同。

**S2 发布只写一遍。** 现状：组装包（CAS）→ 发布读出 → 写分片 → 整读校验 → 独立整读校验。设计：发布写分片时流式计算每个 blob 的 SHA-256 并与目录比对，写完即视为校验通过；全量独立校验改为 `--verify-release` 可选门禁。不改变任何输出字节。

**S3 LOD 域保留。** 组装完成后 LOD 域（Zorah 约 71 GiB）只用于下次增量复用。设计：`--retain-lod-domains=0` 时在组装成功后删除该次 cook 产生的 LOD 域 blob 与动作记录，下次 cook 视为未命中。默认保留。

**完整 cook 的空间预算（Zorah）。** S1+S3 后 NVMe 上同时只需源（9.3 GB）+ 正在组装批次的 LOD 域；组装包与 release（各约 50 GB）在机械盘。验证 cook 提速用“Zorah 中型子集”：耗时最长的 1% job + 导入最慢的 12 个 primitive + 双面植被代表，约占全量 10%。

### 10.4 GPU：packet 阶段（阶段 B，重新定义）

现状结构（`view_geometry_packet.ts`）：`count_packet_bins`（每 cluster 只读头，按材质 bin 归约三角形上限）→ `prefix_packet_bins`（单线程对 bin 做前缀和）→ `emit_indexed_packet`（每 cluster 一个 64 线程工作组：变换全部顶点到裁剪空间，逐三角形背面/微小三角形裁剪，压实写出 `cluster<<8|alias` 索引）→ `drawIndexedIndirect` 每 bin 一次，VS 按索引从常驻堆拉顶点。

- 裁剪是收益来源：概览 2052 万选中三角形里 1388 万被裁掉。去掉 emit 会让硬件处理三倍三角形、VS 调用约 8000 万次。
- 优化方向（逐项测量后再做）：① 先拆分 GPU scope，确认 5 ms 中 count / prefix / emit 各占多少；② emit 中每个 cluster 的顶点变换与 VS 中的变换重复，可评估把裁剪空间坐标缓存进 packet 供 VS 复用的代价；③ 已有的 cluster 法线锥（`coneEnabled`）在遍历阶段裁掉整 cluster 的背面，评估默认开启；④ 写出量为每个存活三角形 12 B（概览约 80 MB/帧），评估 16 位局部索引 + 每 cluster 基址的两级索引。
- 根本解法仍是减少选中 cluster：A6 与 10.5 的量化不直接减少，但植被保面积简化（另立项）可以。

### 10.5 数据格式升级（阶段 C，一次完成）

只升级一次格式、只重 cook 一次。内容：
- **位置量化**：每 cluster 以其 AABB 为网格，16 位整数；量化误差上界（半格对角线）加入该 cluster 所在 group 及其所有祖先的父误差，叶子误差不再为 0，因此 SSE 语义保持“屏幕误差上界”。query 页继续保存精确位置，精确对应关系不受影响。
- **属性**：法线八面体 2×12 位；UV 按 cluster 范围 16 位；切线符号沿用 1 位编码。
- **meshlet 头**：包围盒相对 group 包围盒 8 位量化（向外取整，保持保守）；44 B → 约 24 B。
- **法线锥移到 cook**：Worker 每页省约 0.57 ms。
- **页**：目录记录真实长度，去掉 256 KiB 填充（约 18.8% 解码字节）。
- **校验**：生产路径用每页 CRC32（cook 写入），SHA-256 只在发布门禁与调试模式。
- **常驻格式**：GPU 常驻堆直接存量化数据，VS 与 packet emit 现场解码（与 10.4 一起改），上传字节同比下降。
- 同时携带 A3 粗层包、A4 直接寻址、A6 默认切换。
- 预期：几何字节 −40–50%（估计），按 E1 工具与闭合流程验收画面与性能。

### 10.6 运行时线程与调度（阶段 D）

- **D1 Worker 直连**：IO Worker 读取的字节通过 MessageChannel 直接转给 cooked Worker；主线程只发起请求和接收“已就绪”通知。
- **D2 共享暂存**：cooked Worker 的解码结果写入 SharedArrayBuffer 环形区（页面已开 COOP/COEP），主线程每帧按就绪描述 `writeBuffer`，不再接收 ArrayBuffer。
- **D3 一个预算一个队列**：从需求到上传只在入口准入一次（在途字节预算 + 按误差优先级与截止帧排序的队列），读取槽、cooked 额度、IO 通道、上传额度合并；下游只做背压。读取槽 64 时出现的 270–320 ms 长帧作为验收项。
- 依赖：D1 → D2 → D3；D3 必须在 D1 之后，否则准入点仍在主线程。

### 10.7 顺序、验收与执行状态

| 阶段 | 模块 | 验收 | 状态 |
| --- | --- | --- | --- |
| 已完成 | E1 误差对照；coverage 并行；导入准入开关 | 逐位一致、E1 报告 | 已提交 `65460e1c` |
| A | A1 布局 | 分片审计 + 近景 | 已提交 `a80aad3e`；实测见 10.8 |
| A | A5 线程规则；导入默认并发 4 | 单测 | 已提交 `f35e0ddf` |
| A | A6 边界膨胀配方字段（默认不切换） | 身份测试、默认产物逐位不变 | 已提交 `72c61d87` |
| A | S2 发布不重读刚写的分片 | 单测 | 已提交 `92c9a420` |
| A2 | 页序 / 块预读 | 近景请求数 | 块预读试验失败已撤回（10.8） |
| A | S1+S3：LOD 域与组装包分根（`lodCas` / `cas`） | 分根与单根 release 逐位一致 | 已提交 `7c0d07e1` |
| A/C | A3 粗层包、A4 直接寻址 | 并入阶段 C | 待做 |
| B | 运动容差证书（10.9 方案 2） | 包络证明单测 | 已提交 `45f5d9f6`；浏览器实测留到闭合 |
| B | 空窗口固定开销（10.8 方案 1） | window GPU oracle | 已实现（10.10）；浏览器实测留到闭合 |
| B | 2 / 3 帧在途 A/B（10.9 方案 3） | 闭合运动段 | 留到闭合 |
| C | 格式升级（10.5，按 10.15 修订） | E1 画面 + 闭合流程 + 完整 cook 一次 | 暂缓（2026-11-22 决定），重启时从 10.15 开始 |
| D | D1 IO Worker 直连 cooked Worker（10.11、10.12） | 契约测试 + 闭合 | 已实现；浏览器实测留到闭合 |
| D | D3 一个预算一个队列（10.14） | 调度器单测 + 闭合 | 已实现；浏览器实测留到闭合 |
| D | D2 共享暂存 | — | 按原设计否决（10.14），改为闭合时先测 Worker→主线程回执延迟 |

规则：同一概念只有一份实现（如布局规则只在 `geometryPageLayoutHints`）；生产快路径与校验路径分开；格式只在阶段 C 升级一次；性能决策同条件重复测量；完整 Zorah 只在里程碑跑。

### 10.8 第九轮实测与设计修正（2026-11-22）

**布局 A1（完整 Zorah，不重新 cook）。** 用 `repack-asset-release.mjs` 把运行时包转换为新布局（`C:\EEngineRuns\zorah-runtime-layout-20261122`，48.5 GB，整读校验通过）。分片审计：237397 个几何页中 232506 个后面紧跟几何页（原来 14 个）。近景单站，同一独立资产服务器 HTTP/1.1：

| 布局 | 目录 | 中等精度 / 归零 / 收敛 | HTTP 请求 | 拉取 | 单批读取 p50 |
| --- | --- | --- | --- | --- | --- |
| 旧 | `zorah-b2-fast-20261122` | 4.4 / 4.9 / 5.8 s | 2522 | 458 MiB | 145 ms |
| 新 | `zorah-layout-a1-20261122` | 4.7 / 5.0 / 6.4 s | 2218 | 442 MiB | 144 ms |

请求少 12%，时间在单次波动内（±0.5 s）。原因：1330 个读取批次里 732 个只有 1 页、平均 2.6 页；GPU 每帧对每个 Product 通常只报出 1–2 页缺页，近景时需求分散在上千个 Product 上。页在文件里连续，但同一时刻需要的页并不相邻。

**块预读（试验，已撤回）。** 读一页时把读取扩到所在 1 MiB 对齐块、余下字节进 64 MiB CPU 缓存：`zorah-layout-ra1-20261122` 拉取 2339 MiB（有用 412 MiB），请求只降到 1957，单批读取 p50 280 ms，近景 7.2 s、冷启动 46 s，全部变差。结论：Product 内页号相邻 ≠ 需求相邻，按 Product 连续的布局对本地请求数上限帮助有限。按空间跨 Product 聚簇的布局受实例化限制（同一 Product 在场景中出现多处），不作为近期项。本地请求数上限的根本出路是远期的 OPFS 持久缓存（不经过网络栈），以及减少需要的页（10.5 的字节减少不减少页数）。

**packet 阶段（B）拆分。** 概览一帧（`zorah-closure3-20261122/return`）的 scope 249 共 28 次调用、5.16 ms，每次包含窗口发布 + 5 个 packet 阶段：
- 3 个窗口真正有三角形：1.06、1.58、0.46 ms，对应光栅 0.49、1.12、0.26 ms。
- 25 个窗口为空（光栅 0.002 ms），每个仍要约 0.075 ms，合计约 1.9 ms/帧。
- 窗口数由 CPU 按每批的认证上界（潜在 cluster 数）计算：`windows = ceil(upperBound / capacity.refs)`，capacity.refs 受最坏情况三角形载荷内存限制（256 MiB）。实际选中约 20.7 万 cluster，上界大得多；恢复遍历的窗口全部为空。

B 的方案改为“让空窗口几乎不花时间”，不改认证契约：
1. 窗口发布（`window[0]`，固定 16 个工作组）与 prepare 改为由 GPU 已知的实际数量驱动（间接分派），超出实际数量的窗口分派 0 个工作组。
2. 空窗口跳过光栅 bundle 的绘制（已接近 0，保持）。
3. 不采用“按上一帧实际数量减少窗口”：那会在相机跳变时丢三角形，违反认证契约。
验收：同机位 scope 249 合计下降，选中 cluster 与光栅三角形数不变。

**S1 / S3 修正。** CAS 是只追加的打包存储，没有单个 blob 的删除接口。S3（组装后删除 LOD 域）改为：LOD 域与组装包放在不同的 CAS 根（`lodCas` / `cas`），LOD 根可以整体删除，删除后下次 cook 视为未命中。S1 冷热分盘就是给这两个根指定不同的盘。两者合并为一项实现。

### 10.9 运动帧归因（2026-11-22，C 盘原包，单次测量）

工具：`motion-frames.mjs` 新增两项只读探针——每次没有提交的 `render()` 记下原因（`_lastFrameDeferral`、`canBeginFrame`、在途帧数），以及运动期间 `queue.writeBuffer` 的调用数和尺寸分布；`.local/gpu-real-motion.mjs` 在真实键鼠运动（按住 W、鼠标左右拖）期间做 32 帧 GPU scope 采集。

| 项 | 静止概览 | 纯转向 | 真实键鼠运动 |
| --- | --- | --- | --- |
| 帧内 GPU（scope 227）p50 | 13.4 ms | 13.0 ms | **7.9 ms** |
| packet 调用 / 其中空窗口 | 28 / 25 | 58 / 50 | 32 / 29 |
| 遍历批次（247 调用） | 3 | 6 | 3 |
| CPU 帧图 Pass encode（scope 12，pass 0） | ~0.8 ms | ~4.1 ms | ~3.6 ms |

真实运动 12 秒（`zorah-frames-probe-20261122` / `probe2`）：
- 496 次未提交的 `render()` 全部是 `gpu-completion`：已有 2 帧在途，等 GPU 完成后才能开始下一帧。
- 每帧的 GPU 完成间隔 p50 22.4 ms、p90 42 ms，而这一帧自己的 GPU 命令只有 7.9 ms。差出的约 14 ms 要么是同一队列上的其他 GPU 工作，要么是完成通知的延迟，单靠现有数据分不开。
- 运动期间上传 1101 MiB 几何（约 2.3 MiB/帧），`writeBuffer` 23686 次（约 50 次/帧），其中 3862 次 ≤ 64 B（组标志、页位置）。
- 早先出现的 270–320 ms 长帧本轮没有复现（最长 125–144 ms）。
- 用 3 帧在途做 A/B 的那次无效：浏览器窗口被节流到约每秒 1 帧，需要在机器无人操作时重跑。

由此对 B 的修正：
1. 空窗口固定开销仍然存在（静止 25 个约 1.9 ms），但运动时窗口翻倍的直接原因是**视图证书在每次相机变化时整体失效**（`ViewGeometryExecution` 注释：camera/affine/readiness change invalidates every proof），计划退回拓扑上界，批次翻倍，CPU 每帧多 3 ms 重建计划与绑定组。
2. 方案：**运动容差证书**——证书对“当前相机附近一个区域”成立（视锥用区域内所有视点的并集做外扩，度量用区域内最小距离），相机在区域内移动不失效；离开区域再增量重证。认证契约不变（上界对区域内任一视点都成立），代价是上界比单点证书略松。
3. 在做 2 之前先回答：额外的约 14 ms 是 GPU 工作还是完成延迟。办法：机器空闲时重跑 2/3 帧在途 A/B；若 3 帧在途帧率明显上升，说明是延迟，改默认在途帧数即可；若不变，说明是队列上的其他 GPU 工作，再逐个拆上传与回读。

### 10.10 阶段 B 实现（2026-11-22，按“先改完再统一测”执行）

本节记录 B 的两项代码改动。按 2026-11-22 的执行约定，阶段 B、D、C 先全部完成并通过模块检查，浏览器实测和完整 Zorah 只在最后的闭合里跑一次，所以本节没有场景计时。

**运动容差证书（`45f5d9f6`）。** `ViewGeometryExecution` 原来在相机、仿射或就绪状态任何变化时丢弃全部精确证书，计划退回拓扑上界（10.9：运动时遍历批次 3 → 6、packet 窗口 28 → 58、CPU 每帧多约 3 ms）。现在：
- 包络（平移 2、旋转 6°）建立后，先用包络视图的外扩平面做只含视锥的证明；包络内任意相机都成立，相机在包络内移动不丢弃。
- 视图静止后再细化为精确证书（视锥 + LOD 度量）；一有变化只丢精确证书，并重建包络证书。
- 认证契约不变：上界对包络内任一视点成立。单测随机放置 400 个盒子，包络证明拒绝的每个盒子对包络内采样的视图都确实不可见。

**空窗口固定开销（本提交）。** 每个窗口原来固定编码：上一窗口提交（`finish_window`，1 个工作组，窗口 0 除外）→ 发布（`publish_window`，固定 16 个工作组，含头部和复制）→ packet 的 5 个阶段（`prepare` 1 个工作组，其余 4 个间接、空窗口为 0）。改为：
- `prepare_window`（1 个工作组）在一次分派里完成上一窗口提交、本窗口头部发布，并按 GPU 已知的实际数量写复制的间接参数（`min(16, ceil(count / 64))`，空窗口为 0）。
- `publish_window` 只做复制，用 `dispatchWorkgroupsIndirect` 按上面的参数执行。参数放在 View 分派参数缓冲的第 48 字节（selection 用 0..6 字，packet 准备用 0..9 字），缓冲由 48 B 扩到 64 B。
- 每个非首空窗口少一次分派和一次依赖屏障，真实工作组从 1 + 16 + 1 降到 1 + 0 + 1；CPU 仍编码全部认证窗口，从不按上一帧数量少排，认证契约不变。
- 未改：packet 的 4 个间接阶段对空窗口仍各有一次 0 工作组分派及其屏障。要再降只能把 `prepare_window` 与 `prepare_packet_dispatch` 合并（需要一个同时绑定窗口、ref 队列与 packet 控制的新布局），等闭合数据显示剩余开销仍显著时再做。
- 验证：`view-geometry-window-capacity` oracle 改为走生产的 prepare + 间接复制，覆盖 16384 / 65536 两种容量、非整倍数尾部和 6 个空窗口，并断言复制网格等于按实际数量算出的值；`native-raster-triangle-count`、`m3-virtual-geometry-culling`、`check:quick` 通过。多窗口的端到端编码只有真实大场景才会触发，留到闭合验证。

### 10.11 D1 实施设计：IO Worker 直连 cooked Worker（读代码后的修订）

**现状数据路径（`CookedAssetPreparation`）。** 规划阶段把需求页合成 envelope（同一文件的连续区间，`#openGeometryEnvelope`），按传输局部性分成 decode 批次（`#runGeometryBatch`）。envelope 由 `read`（经 `RangeIoTransport` 的 IO Worker）读回**主线程**；批次等齐它用到的 envelope 后在主线程切片（独占的 envelope 转移整块，共享的逐项复制），再经 `AssetWorkerPool.submit` 投给**提交时才选定**的 cooked Worker。每页因此两次回主线程：IO 结果一次，解码结果一次。

**约束。** 直连要求 envelope 开始读取时就知道由哪个 cooked Worker 解码；现在池在 `submit` 时才选槽，且一个 envelope 可以被多个批次共享。

**设计。**
1. **建立通道**：池创建每个 cooked Worker 时，主线程建一个 `MessageChannel`，port1 交给 IO Worker（登记为槽 `n`），port2 交给该 cooked Worker。Worker 终止时两端一起关闭。
2. **规划时定槽**：`#runGeometryBatch` 之前，按 envelope 把批次做连通分组，同一组的批次固定到同一个槽（池新增按槽提交，排队与优先级不变）。局部性排序后一个批次通常只用 1–2 个 envelope，所以分组很小。跨组共享的 envelope 由 IO Worker 按目标槽切片复制，主线程不再复制。
3. **读取请求**：主线程给 IO Worker 发 `{ read, uri, start, bytes, deliveries: [{ slot, inputs: [{ key, at, bytes }] }] }`。IO Worker 读完后按 `deliveries` 切片，经对应 port 以转移方式投给 cooked Worker；只给主线程回一个不带字节的 `{ read, bytes, ioMs }`，用于计量和信用。
4. **解码任务**：主线程照常 `submit` 批次，但 `inputs` 换成 `{ read, keys }` 引用。cooked Worker 维护一张以 `read` 为键的待用输入表，任务和字节谁先到都等另一方，等齐后解码。
5. **取消与回收**：批次全部消费者取消时，主线程给 IO Worker 发 `cancel(read)`，给目标 Worker 发 `forget(read)`；Worker 收到 forget 后丢弃已到或将到的字节。待用输入表的总字节受已准入的 `encoded` 信用约束，不新增额度。Worker 异常终止时，该槽在途的读取全部按失败返回，沿用现有的“已转移输入的任务不重试”语义。
6. **单一生产路径**：没有 `RangeIoTransport` 的环境（无 Worker 能力）不再在主线程读几何，直接报能力不足；单测改用注入的内存 IO Worker，不保留主线程切片的兼容分支。

**验收**：单测覆盖字节先到、任务先到、取消早于或晚于到达、Worker 终止、共享 envelope 的跨槽复制；闭合时比较 Worker→主线程接收 p50（现在约 20 ms）与近景 / 运动指标。D2（解码结果写 SAB 环形区）在 D1 之后做，D3（一个预算一个队列）在 D2 之后做。

### 10.12 D1 实现（与 10.11 设计的差异）

实现时把 10.11 的“规划时定槽、IO Worker 推送”改成了**拉取**，原因是池按需创建、替换和退休 Worker，规划时选定的槽可能还不存在，而且 envelope 在读取期间还会被后续规划加入新的消费者。

- **暂存**：`RangeIoTransport.stage()` 让 IO Worker 读完后把 envelope 留在本地（`RangeStageStore`），主线程只收到不带字节的 `staged` 回执，用于计量、IO 准入归还和错误。
- **认领**：每个 cooked Worker 创建时由 `connect()` 拿到通往每个 IO Worker 的 MessagePort。批次输入只写 `{ io, id, at, bytes }`；cooked Worker 收到批次就立刻通过端口认领切片，IO Worker 读完即回给它，主线程不在这条路径上。每个认领拿到独立切片（envelope 在读取中仍可能新增消费者）。
- **提交时机**：批次在 envelope 的 IO **开始**（通过 64 路 IO 准入）后就提交到池，不再等字节回到主线程；因为批次可能在 Worker 里等 IO，流水线深度 2 → 3。
- **顺序**：认领和打开走不同的端口。id 在每个 IO Worker 上按递增顺序打开，比已打开 id 都大的认领先挂起等待；已打开但不在的 id 视为已释放，按取消返回。
- **释放**：envelope 记录未结束的批次数，计数归零且回执已到时 `release()`；所有使用者取消时中止读取并释放。取消已投递的暂存批次只丢弃回执、不终止 Worker（`discardOnCancel`），因为认领失败后 Worker 会自己结束这一批。
- **错误**：批次失败时等待对应 envelope 的回执，用原始 IO 错误拒绝，与内联路径一致；成功路径不等待回执。
- **保留的内联路径**：启动阶段的 range reader（`AssetRangeScheduler` 持有计划和缓存，只在主线程有）和没有 range IO Worker 的环境（Node 测试）仍随批次携带字节。几何协议 16 → 17。
- **验证**：`range-io-staging` 单测（提前认领、释放后认领、失败与越界、断开、取消不终止 Worker）；`cooked-asset-worker` 契约测试新增一条：真实 Worker realm 经真实 MessagePort 认领，页字节与内联路径逐字节相同，提前取消、读取中取消和重试后所有暂存 envelope 都已释放。`test:node` 无新增失败（`native-material-bindings`、`native-visibility` 两条是已知失败，清单里记录的是另一个检出路径），`check:quick` 通过。浏览器里两个真实 Worker 之间的路径只有加载真实 release 才会走到，留到闭合。

### 10.13 D3 第一步与 D2 / D3 / C 的剩余实施清单

**D3 第一步（本提交）：暂存读取的额度按实际副本数预留。** `readGeometry` 原来按“拉取 ×3 + 解码 ×3”预留 `total`（第七轮测得在读任务占额度 352 MiB 中约 210 MiB，满速段约 14 个读取在等额度）。×3 对应内联路径同时存在的三份编码字节：主线程的 envelope、主线程切片、Worker 副本。暂存读取只剩 IO Worker 的 envelope 和 cooked Worker 认领的切片，改为 ×2；内联路径不变。

**D2 共享暂存（未做）。** 解码结果（`GeometryPageProductV1`：几何字节、query 字节、常驻属性的 draw rows / topology / groupFirstCluster / groupBounds / refineEdges）现在由 cooked Worker 转移回主线程。要改的地方：
1. `CookedAssetPreparation` 持有一个 SharedArrayBuffer 环形区，容量取 `ready` 额度（192 MiB），按页分配连续区段；分配与回收在主线程，Worker 只写入。
2. cooked Worker 把每页结果写入分到的区段，回执只带区段描述（偏移、长度、各数组的子区间）。
3. `GeometryProductResidentAttributes.importPreparedResidentPage` / `releasePreparedPage` 改为在 SAB 视图上建页对象，`releasePreparedPage` 归还区段。
4. 常驻上传处（`GeometryPageStreamingRuntime` 的暂存与发布）直接 `writeBuffer` SAB 视图。
依赖：页面已开 COOP/COEP；Node 测试用普通 SharedArrayBuffer。风险在页对象寿命：任何保留页对象到区段回收之后的消费者都会读到被覆盖的数据，需要先审计全部持有 `GeometryPageProductV1` 的地方。

**D3 其余（未做）。** 现在依次叠着：scheduler 读取槽 64（`GeometryPageStreamingRuntime`）→ `#credit`（total / encoded / ready）→ `loadAssetBatch` 4 路 → `#io` 64 路 → 池预算 → 每帧上传额度与自适应限流。目标是只在 scheduler 入口准入一次：
1. scheduler 用在途字节（编码 + 解码 + 待上传）做唯一预算，按（误差优先级，截止帧）排序。
2. `#credit` 退化为只做内存硬上限的背压，不再排队；`#io` 与读取槽合并。
3. 上传额度只限制每帧 `writeBuffer` 字节，不再反向影响读取。
验收：闭合时“等额度”时间（stage-timing 的 credit wait）接近 0，近景收敛时间不劣于现状，读取槽 64 下不出现 270–320 ms 长帧。

**C 格式升级（未做，工作量最大）。** 按 10.5，涉及：native cook 写出（量化位置 16 位、八面体法线、UV 16 位、meshlet 头 8 位相对包围盒、cook 时算法线锥、页目录记真实长度、每页 CRC32）；运行时解码与校验（`cooked-asset-worker`、`GeometryProductResidentAttributes`）；常驻堆格式与两个着色器的现场解码（`resident_geometry`、`view_geometry_packet`、VS）；粗层包与直接寻址（发布与 Product 元数据）；边界膨胀默认切到 `foliage-v1`；误差界加入量化误差。完成后先在 Zorah 子集上用 E1 工具对比画面，再完整重 cook 一次。

### 10.14 D3 实现与 D2 排查结论

**D3：调度器是唯一的排队点。** 之前读取依次经过调度器（读取槽 64、在途字节 256 MiB，按优先级）、`CookedAssetPreparation` 的 `#credit`（total / encoded / ready，只分 0/1/2 三档、档内 FIFO）、`readGeometry` 内 4 路 `loadAssetBatch`、IO 准入 64 路和 Worker 池预算。两处字节预算单位不同：调度器按解码字节，准备层按“拉取 ×2–3 + 解码 ×3”，所以调度器放进来的读取会在 `#credit` 里按入队时的旧优先级等待（第七轮约 14 个、约 45 ms）。改动：
- `CookedAssetCredit` 增加 `headroom()`（扣除已占用和已排队的额度）与 `subscribe()`（额度归还后合并通知）。
- `CookedAssetPreparation.geometryAdmission()` / `sharedGeometryReadAdmission()`：按解码字节 ×5（total）、×2（ready）判断一次读取能否不排队就被准入；共享准备层尚未创建时一律放行。
- `GeometryPageSchedulerV1` 新增 `admission` 选项：开始一次读取（含局部性伴随读取）前先问下游，放不下就停在调度器队列里，计 `admissionDeferrals`；额度归还时重新 pump。调度器没有任何在途读取时总放行一次，避免单个超大请求卡死队列。`GeometryPageStreamingRuntime` 默认接上共享准入。
- `readGeometry` 的额度在入口已整体持有，内部 spans 不再限 4 路。
- 上传额度本来就只按 GPU / 帧压力缩放，读取只按 IO 吞吐缩放（`setPressure`），这一条无需改。IO 准入 64 路保留为浏览器传输上限。
- 验证：调度器单测新增一条——下游额度满时读取在调度器里按优先级串行、`admissionDeferrals` 计数，额度归还后读取并发跑满读取槽；`test:node` 失败集合与改动前完全相同，`check:quick` 通过。闭合验收：stage-timing 的额度等待接近 0、近景收敛不劣于现状、读取槽 64 下无 270–320 ms 长帧。

**D2：按原设计否决。** 原设计让 cooked Worker 把解码结果写进 SharedArrayBuffer 环形区，主线程用完即回收区段。排查持有页对象的地方后，这个设计不成立：
1. `GeometryPageProductV1.bytes` 的契约是“所有权移交，提供方不得保留可变别名”；可回收的环形区恰恰是被保留的可变别名。
2. `VirtualGeometryResidency` 的 `#pageInfluence` 在整个驻留期保留 query 页字节；`ReusableGeometryProducts` 的溢出存储把整页 `bytes` / `queryBytes` 写入长期存储。区段回收后它们会读到被覆盖的数据，必须在这些地方先复制，等于把转移变回拷贝。
3. `GeometryProductResidentAttributes` 用 `page.bytes` 作 WeakMap 键缓存绘制准备；SAB 子视图共享同一个缓冲，无法按页作键。
4. 调度器和驻留在未预验证的路径上对 `page.bytes` 做 `crypto.subtle.digest`，WebCrypto 不接受 SharedArrayBuffer 支持的数据。
5. 现在的回传已经是可转移 ArrayBuffer，零拷贝；SAB 不省拷贝，能省的只有主线程收到回执的等待，而主线程无论如何都要知道页已就绪（消息或每帧轮询）。
替代：D1 已去掉主线程两跳中的一跳。闭合时先测 Worker→主线程回执延迟（原约 20–26 ms）；如果仍显著，再在帧开始时集中处理已到达的批次回执（不改页对象所有权），而不是引入共享环形区。

### 10.15 阶段 C 重新评估（2026-11-22，暂缓）

**状态：暂缓。** 按 2026-11-22 的决定先不做 C，以后再回来做时从本节开始。B、D1、D3 的代码已完成，浏览器闭合还没跑，可以在现有包上先单独跑一次闭合，不必等 C。

**10.5 的收益估计偏高，原因在格式现状。** 核对 `GeometryLayoutV4.generated.ts` 后确认：位置是 12 B（3×f32），法线 4 B，UV / 切线 / 颜色各 4 B，都已经压过，只有位置还是 32 位浮点；三角形索引约 3 B/三角形；meshlet 头 44 B；页按 256 KiB 处理，填充约占解码字节 18.8%。10.5 的“几何字节 −40–50%”是按位置、法线、UV 都还是 f32 估的，不成立。

**修订后的内容（按收益排序）：**
1. A3 粗层包：每个 Product 最粗的若干层集中成连续段，冷启动按相机在 CPU 端算出所需粗层，用少量大请求读完。
2. 位置量化 12 B → 6 B。**必须用 Product 级统一的 2 的幂步长**，cluster 内只存相对偏移（Nanite 做法）。10.5 写的“每 cluster 以自身 AABB 为网格”会让相邻 cluster 共用的边界顶点落在不同格点上，产生裂缝，不能用。量化误差上界加入 group 及祖先的父误差，SSE 语义不变；query 页继续存精确位置。
3. 法线锥移到 cook（Worker 每页省约 0.57 ms）。
4. 去掉页内填充；meshlet 头 44 B → 约 24 B（包围盒相对 group 8 位、向外取整）；生产路径改用每页 CRC32，SHA-256 只留给发布门禁和调试。
5. A4 直接寻址：geometry-product 记录每页（分片、偏移、长度），运行时读几何页不再查约 45 MB 的定位页。
6. A6 默认切到 `foliage-v1`，建筑不再付边界膨胀和 coverage 成本。
7. 常驻堆直接存量化数据，VS 与 packet emit 现场解码，上传字节同比下降。
不建议：法线 4 B → 3 B（只省 1 B，破坏 4 字节对齐）；UV 已是 4 B，无压缩空间。

**收益推算（均为估计，未实测）。** 典型 cluster（约 80 顶点、128 三角形、带 UV）约 2.0 KB → 约 1.5 KB，几何字节 −20–30%；query 不变，整包 −15–25%。

| 方面 | 现在 | C 之后（估计） | 依据 |
| --- | --- | --- | --- |
| 冷启动 | 30–35 s | 约 10–15 s | 主要来自粗层包 + 直接寻址；不确定性最大，粗层包大小与解码速度未测 |
| 运动上传 | 1101 MiB / 12 s | 约 800 MiB | 运动长帧数与上传量单调相关（10.9） |
| 显存 | — | 同预算多驻留 20–30% 页 | 换出变少 |
| 近景加载 | 约 5.0 s / 2218 请求 | 约 4.3–4.7 s | 本地受每秒约 600 请求限制，字节减少帮助小；页装得更满时请求约 −15–25% |
| Worker 每页 CPU | 2.2 ms | 约 1.4–1.6 ms | 法线锥移到 cook + 解码字节减少 |
| 包大小 | 48.5 GB | 约 37–41 GB | — |
| GPU 帧 | 静止约 13 ms | 基本不变（±0.5 ms） | 少读字节与现场解码大致抵消 |

C 不解决：近景受请求数限制（远期靠 OPFS 持久缓存）；运动时“帧内 GPU 7.9 ms、完成间隔 22 ms”（靠闭合里的 2 / 3 帧在途对比定位）。

**代价。**
- 改动面全仓库最大：native cook 写出、Web cook（两套有差分一致性测试，需同步）、Worker 解码与校验、常驻堆格式、VS 与 packet 着色器（阴影、透明共用）、发布与 release 格式、加载器、测试夹具与 GPU oracle。估计 3–5 轮、约 2000–4000 行。
- 完整重 cook Zorah 预计 2–3 小时（未在全量验证，11-16 为 6.2 小时），之前先跑约 1 小时的子集。
- 磁盘：LOD 域约 71 GiB 放 C 盘（需先删一份 C 盘的 Zorah，删前与 D 盘比对哈希），组装包与 release 放 D 盘。
- 格式版本升级后旧 release 全部失效，Bistro 与测试夹具都要重 cook。
- 风险：量化步长错误会产生裂缝或精度不足（子集上先用 E1 工具对比画面）；着色器现场解码出错会同时影响主画面、阴影和透明。

**重启时的建议顺序。**
1. 开工前先只读扫描现有 release 的页，统计顶点 / 索引 / 头 / 填充 / query 的实际字节占比，用实测值替换上表的估计。
2. C1（不碰着色器）：粗层包、直接寻址、法线锥移到 cook、去填充、CRC32、头压缩、A6 默认切换。冷启动收益大部分在这一步。
3. C2：Product 级统一步长的位置量化与着色器现场解码。上传与显存收益在这一步。
4. C1、C2 都过单测并在 Zorah 子集上测通后，格式只升级一次，完整 cook 一次 Zorah，再跑闭合与调优。

### 10.16 运行时帧预算（2026-11-22，B / D1 / D3 之后，单次测量）

工具：`validation/labs/zorah-interaction/frame-budget.mjs`（一次加载，约 2.5 分钟，固定阶段：静止概览 → 纯转向 → 键鼠行走 → 3 帧在途行走 → 跳到 detail → 静止 detail），`frame-budget-analyze.mjs`（按 scope 拆全 scope 采集）。新布局包 `zorah-runtime-layout-20261122`，独立资产服务器 5178，1920×1080，60 Hz。结果在 `.local/frame-budget-20261122/`。示例里 VSM、物理天空、AO、SSR、GI、FSR3、TAA 抖动、bloom、自动曝光都关着，GPU 帧约 92% 是虚拟几何。

| 阶段 | FPS | 帧间隔 p50 / p90 | GPU 完成间隔 p50 | 本帧 GPU span | render() CPU p50 / p95 | 上传 |
| --- | --- | --- | --- | --- | --- | --- |
| 静止概览 | 60（vsync） | 16.7 / 17.3 | 16.7 | 15.3 | 1.4 / 1.8 | 0 |
| 纯转向 | 26.9 | 34.7 / 54.5 | 34.9 | 17.1 | 10.0 / 15.1 | 304 MiB / 6 s |
| 键鼠行走 | 33.6 | 28.1 / 47.7 | 28.6 | 21.6 | 8.6 / 15.4 | 509 MiB / 6 s |
| 行走，3 帧在途 | 24.8 | 30.6 / 63.7 | 33.7 | — | 9.9 / 16.5 | 438 MiB / 6 s |
| 跳到 detail（8 s） | 26.5 | 34.4 / 64.9 | 34.3 | — | 4.4 / 20.3 | 319 MiB |
| 静止 detail | 59.6 | 16.7 / 17.6 | 16.8 | 17.0 | 1.5 / 2.2 | 0 |

静止概览 GPU 15.3 ms：packet 6.4（28 次，24 次近空）、first traversal 3.1、indexed raster 2.0、HZB recovery traversal 1.3、NativeSurface 1.3、HZB 0.14、present 0.11。静止 detail 已超出 16.7 ms（first traversal 4.5、packet 5.3）。

结论：
1. **静止时 GPU 限帧**，余量只有约 1.4 ms（detail 已超）。packet 是最大项，近空窗口仍占多数。
2. **运动时是 GPU 队列限帧，不是完成延迟**：60% 的 render() 因 `gpu-completion` 不出帧，rAF 始终 16.7 ms；改成 3 帧在途帧率反而降到 24.8。10.9 的二选一由此确定为“同一队列上的其他 GPU 工作”：GPU 完成间隔比本帧 GPU span 多约 7–18 ms，命名 scope 之外的工作与上传量（50–85 MiB/s）同时出现。
3. **纯转向仍让证书失效**：窗口 62（51 近空）、遍历批次 6；行走为 28 / 2。运动包络的 6° 旋转容差被转向很快超出。CPU 侧 Pass encode 转向 7.4 ms、行走 4.6 ms（静止 0.8 ms）。
4. D1 在浏览器里生效（运动阶段所有几何 range 都走暂存），D3 的调度器准入生效（每阶段数千次 `admissionDeferrals`，额度等待在阶段末为 0–7）。
5. 冷启动：首帧 23.3 s，全部收敛 59.2 s。
6. 运动输入是真实键鼠，相机轨迹每次不同，不同次运行的运动阶段不能逐项比较。

后续针对性测试（按优先级）：
- T1 **队列多出的 GPU 时间来自哪里**：同一行走阶段，正常流式 vs 冻结上传（每帧上传额度 0）对比 GPU 完成间隔；再单独计时发布 / 页表更新的 GPU 工作。
- T2 **转向证书**：记录每秒包络重建次数与窗口数，试旋转容差 6° → 15° / 按角速度外扩。
- T3 **运动时 render() 的 8–10 ms CPU**：CDP cpuprofile 按函数归因 Pass encode。
- T4 **静止真实 GPU 帧时间**：max-throughput 节奏、不开全 scope 时间戳，得到不受 vsync 限制的 FPS 余量。
- T5 **确定性相机路径**：脚本化轨迹替代键鼠，让运动阶段可以跨版本对比。

### 10.17 运动掉帧归因（T1 + T5，2026-11-22，单次测量）

工具：`motion-attribution.mjs`（基于新的 `zorah-harness.mjs`）。T5：键鼠输入换成按时间驱动的脚本相机路径——walk 沿视线来回 24 m、周期 14 s（峰值约 5.4 m/s），视线 ±25° 摆动；turn 原地 ±50° 转向、周期 6 s（峰值约 52°/s）。每次从静止收敛的概览出发。T1：同一路径跑四种变体——normal-1（正常流式）、no-stream（不发新读取也不暂存）、no-upload（照常读取解码，但不暂存、不发布）、normal-2（再跑一次正常）。冻结做法是改调度器原型的 `pump` / `drainStageBudget`。`frame-budget.mjs` 也改用同一套路径。结果在 `.local/motion-attribution-20261122/`。

| 变体 | walk FPS | turn FPS | 完成间隔 − GPU span（walk / turn） | render() CPU p50（walk / turn） | 上传 MiB / 6 s（walk / turn） |
| --- | --- | --- | --- | --- | --- |
| normal-1 | 35.1 | 26.0 | 7.7 / 15.2 | 7.5 / 10.8 | 377 / 323 |
| no-stream | 40.3 | 36.4 | 2.6 / 2.8 | 3.6 / 3.7 | 0 / 0 |
| no-upload | 28.8 | 33.5 | 0.6 / 3.6 | 4.2 / 4.2 | 0 / 0 |
| normal-2 | 27.0 | 29.1 | 3.7 / 10.1 | 7.4 / 8.2 | 241 / 292 |

运动期间单帧 GPU（全 scope 采集，ms）：

| 变体 | packet（调用） | first traversal | HZB recovery | raster | surface | CPU Pass encode | span |
| --- | --- | --- | --- | --- | --- | --- | --- |
| walk normal-1 | 8.6（48） | 3.1 | 1.8 | 3.0 | 1.3 | 5.6 | 19.1 |
| turn normal-1 | 11.6（88） | 5.5 | 3.6 | 1.9 | 1.2 | 7.7 | 24.5 |
| walk no-stream | 10.0（58） | 3.7 | 2.2 | 3.2 | 1.3 | 3.2 | 21.2 |
| turn no-stream | 11.5（76） | 3.8 | 2.6 | 3.0 | 1.8 | 3.2 | 23.7 |
| walk no-upload | 15.7（60） | 4.3 | 2.3 | 7.5 | 2.5 | 3.7 | 33.5 |
| walk normal-2 | 15.0（54） | 4.0 | 2.3 | 7.6 | 2.7 | 5.4 | 32.5 |

结论：
1. **即使完全不流式，运动帧本身就超预算**：no-stream 时 GPU span 21–24 ms（静止 15.3），只有 36–40 fps。packet 是最大项（10–11.5 ms，58–76 次调用），运动时窗口比静止（28）多一倍以上，证书在运动中仍大量失效——walk 也是，不只 turn。这是第一优先的优化点。
2. **流式在帧外又加了 5–12 ms 的队列时间**：完成间隔 − span 从 no-stream 的 2.6–2.8 ms 涨到 normal 的 7.7–15.2 ms，主线程 render() CPU 也从 3.6 涨到 7.5–10.8 ms（CPU Pass encode 3.2 → 5.6–7.7）。no-upload（只读取解码、不上传）时差值回到 0.6–3.6 ms，所以**额外的队列时间来自上传 + 发布，不是读取和解码**。
3. **场景细节会让 GPU span 明显上升**：no-upload 与 normal-2 的 walk span 32–33 ms，raster 7.5 ms、packet 15 ms、surface 2.5 ms，约是 normal-1 的 1.7 倍。原因是前面几次已经把路径附近的细页加载进来，之后同一路径要画的三角形更多。也就是说，场景越细，运动时的 GPU 帧越贵。
4. 每帧只有 1 次 submit、1 个命令缓冲；运动时主线程长任务 0–5 个、最长 71 ms，不是主因。

测量限制：
- 第一次运行后浏览器 rAF 间隔从 16.7 ms 变成约 19 ms（约 52 Hz），原因未查；四个变体都在 19 ms 下测，彼此可比，但与 10.16 不能直接比。
- 冻结期间需求仍在排队，解冻后会被服务，所以各变体开始时的驻留集合不完全相同（结论 3 就是这个效应）。
- 全 scope 采集本身会让帧变慢，表中 span 偏大；两张表要相对比较。

下一步（按收益排序）：
- **P1 packet / 证书**：运动时窗口 48–88 个。先记录每秒包络重建次数和失效原因（平移、旋转、就绪度），再试按速度外扩包络、放宽容差。目标是 no-stream 运动 span 回到约 15 ms。
- **P2 上传与发布**：每帧 36–56 次 writeBuffer、约 1–1.5 MiB。拆开测上传本身和发布（页表、group 标志等小写入）各占多少，试合并小写入、限制运动时每帧发布量。
- **P3 运动时的 LOD 预算**：细页驻留后 raster、packet 成倍增加。考虑运动时临时放宽 SSE，或给每帧三角形设上限。

### 10.18 P1–P3 实现与重测（2026-11-22，单次测量）

**改动。**
- **P1 按运动定大小的包络**（`GeometryTraversalViewEnvelope.createForMotion`、`GeometryViewMotion`）：每个 View 平滑估计相机速度和角速度。重建包络时，原点沿速度前移半个预测路径（0.6 s，最多 12 m），平移容差覆盖这段路径加 1 m 余量，旋转容差取角速度 × 0.6 s，限制在 6°–15° 之间。形状检查不过时退回固定的 2 m / 6°。包含契约不变：证明对包络内任一视图都成立。新增诊断计数 `geometryViewEnvelopeCounters`（重建次数及原因、证明完成次数、当前容差）。
- **P2 运动时每帧上传上限**（`GeometryPageSchedulerV1` 新增 `maxMovingUploadBytesPerFrame`，默认 2 MiB，不低于一整页；新增计数 `movingUploadCapped`）。
- **P3 运动时放宽 LOD**（`Renderer.packed_visibility_motion_sse_scale`，默认 2；`packed_visibility_motion_hold_ms`，默认 250 ms）：相机运动期间及停下后 250 ms 内，SSE 阈值 ×2；设为 1 即关闭。
- 试过并撤回：旋转上限 30°（转向时窗口 88 → 122，帧更慢）；包络证明每帧预算 ×4（每 6 s 完成的证明从约 1 次升到 7–10 次，但 render() CPU 每帧多约 4 ms，行走帧率反而下降）。

**重测**（motion-attribution，同一脚本路径，结果在 `.local/motion-attribution-p123c-20261122/`）：

| 运行 | FPS 前 → 后 | 帧间隔 p90 前 → 后 | GPU span 前 → 后 | 帧外队列时间 前 → 后 | 上传 MiB 前 → 后 |
| --- | --- | --- | --- | --- | --- |
| walk normal-1 | 35.1 → 36.9 | 45.2 → 38.9 | 19.1 → 17.6 | 7.7 → 13.8 | 377 → 366 |
| turn normal-1 | 26.0 → 28.8 | 61.4 → 54.5 | 24.5 → 18.6 | 15.2 → 12.7 | 323 → 178 |
| walk no-stream | 40.3 → 44.9 | 43.1 → 30.8 | 21.2 → 19.4 | 2.6 → 1.7 | 0 |
| turn no-stream | 36.4 → 42.6 | 42.4 → 31.4 | 23.7 → 21.7 | 2.8 → 5.5 | 0 |
| walk no-upload | 28.8 → 32.6 | 53.9 → 42.3 | 33.5 → 29.4 | 0.6 → 2.9 | 0 |
| turn no-upload | 33.5 → 33.5 | 47.4 → 45.7 | 23.7 → 21.2 | 3.6 → 4.3 | 0 |
| walk normal-2 | 27.0 → 28.3 | 61.2 → 51.4 | 32.5 → 28.8 | 3.6 → 4.1 | 241 → 187 |
| turn normal-2 | 29.1 → 27.8 | 55.5 → 52.3 | 27.6 → 23.1 | 10.1 → 19.6 | 292 → 325 |

结论：
1. **帧本身变快了**：GPU span 几乎所有运行都降了 1–6 ms，不流式时 FPS 提升 11–17%、p90 帧间隔降约 12 ms。主要来自 P3（raster、surface、traversal 降），以及转向时 packet 降低（11.6 → 9.4）。
2. **P1 收益有限**：包络重建降到每秒 1.5–2.3 次，但每 6 s 只完成约 1 次包络证明，运动中大部分帧仍按未认证上界排窗口（52–94 个）。要让证明在运动中真正生效，证明本身得更便宜，或者能跨包络复用；不能靠加预算。
3. **P2 没有解决帧外队列时间**：上传上限在大部分帧生效（每 6 s 170–224 帧），但流式运行的帧外时间仍有 4–20 ms，与上传量不成比例。来源还不清楚，下一步要在 GPU 进程侧计时（Chrome trace 的 GPU 任务），而不是继续调上传量。
4. 第一轮之后 rAF 间隔仍约 19 ms（52 Hz），各变体彼此可比；运动结果有明显随机波动（±2–3 fps），只看大的差异。
5. P3 改变运动中的画面：运动时细节降一档，停下后 250 ms 恢复。

### 10.19 packet 改为 GPU 定量的单一缓冲（2026-11-22，单次测量）

**依据。** 对比调研（`virtual_geometry_motion_architecture.md`）的结论：Nanite 和 Bevy 0.15 都不在 CPU 上预估工作量，而是用固定容量缓冲，由 GPU 原子累加实际数量，溢出时报警或降级。我们按 CPU 上界分窗口，运动中证书失效，窗口从 28 涨到 50–94 个，是运动帧最大的单项（10.17、10.18）。

**改动。**
- **一个遍历批次只对应一个 packet。** 引用容量跟随遍历队列（最多 2^20）。字节预算（默认 256 MiB）只限制三角形区域：native 每个三角形 16 B，portable 12 B。删除窗口机制：`view_geometry_window.ts`、窗口绑定组、完整引用副本缓冲，以及对应的 oracle 和注册项。`selectBatches` 的回调不再带窗口参数。
- **三角形区域的预留由 GPU 决定。** `prefix_packet_bins` 先汇总各 bin 裁剪前的三角形数；超过容量时，每个 bin 按同一比例缩减预留。`emit_indexed_packet` 只写预留范围内的前缀，`finalize_packet` 把绘制数钳到预留量。装不下的三角形被丢弃，计入 `packet_dropped_triangles`；缩减过的 bin 计入 `packet_scaled_bins`（View 控制头 80 → 88 B）。帧不再因为 packet 容量失败。
- **溢出反馈。** 流式运行时统计主视图的溢出帧数（`packetOverflow`、`packetOverflowSerial`）。Renderer 每观察到一次新的溢出，SSE 乘 1.5（上限 `packed_visibility_overflow_sse_max`，默认 8）；不再溢出后每帧乘 0.95，衰减回 1。
- **CPU 证书保留，只用于遍历分批。** 遍历节点队列和引用队列溢出仍会让整帧失败。直接撤掉证书的话，Zorah 静止时的批次会从 3 个变成 6 个。要撤掉证书，得先让遍历在溢出时也能退回粗层。这一步单独做。

**验证。**
- **packet oracle 新增容量不足的用例**（容量 = 需求的 1/3）：预留按 bin 顺序紧密排列、总量不超过容量；每个被绘制的槽位都是本帧写入的真实图元，不重复；绘制数 + 丢弃数 = 裁剪后存活数；帧状态为 0；丢弃数传到 View 完成头。
- **静止概览**（overview）：选中 207 197 个 cluster，光栅 666 万三角形、裁掉 1389 万，与 10.16（207 174 / 666 万 / 1388 万）一致；detail 视点 173 816 / 640 万。两者都没有溢出，也没有缩减。
- **未验证**：真实渲染器上的覆盖率 oracle（`view-geometry-coverage`、`cluster-recovery`、`reject-pressure`）。在未改动的代码上，这几个 oracle 同样因 WGSL 错误 `unresolved call target 'native_gi_reactive'`（来自 GI W6 提交）而失败，需要另外修复后重跑。和旧代码的截图对比也没做成：旧代码的场景在 240 s 内没有加载稳定。

**重测**（motion-attribution，同一脚本路径，结果在 `.local/motion-attribution-packet-20261122/`；“前”为 10.18）：

| 运行 | FPS 前 → 后 | 帧间隔 p90 前 → 后 | GPU span 前 → 后 | 帧外队列时间 前 → 后 | packet ms（调用）后 | render() CPU p50 后 |
| --- | --- | --- | --- | --- | --- | --- |
| walk normal-1 | 36.9 → 47.9 | 38.9 → 32.6 | 17.6 → 13.1 | 13.8 → 14.6 | 3.6（10） | 6.7 |
| turn normal-1 | 28.8 → 35.0 | 54.5 → 52.5 | 18.6 → 14.0 | 12.7 → 13.4 | 3.1（20） | 8.8 |
| walk no-stream | 44.9 → 57.8 | 30.8 → 21.4 | 19.4 → 13.7 | 1.7 → 5.3 | 3.9（12） | 2.7 |
| turn no-stream | 42.6 → 57.4 | 31.4 → 20.4 | 21.7 → 13.2 | 5.5 → 4.9 | 2.9（20） | 2.6 |
| walk no-upload | 32.6 → 57.4 | 42.3 → 24.4 | 29.4 → 14.7 | 2.9 → 3.5 | 4.0（16） | 3.1 |
| turn no-upload | 33.5 → 56.4 | 45.7 → 24.5 | 21.2 → 11.5 | 4.3 → 7.6 | 2.3（14） | 3.0 |
| walk normal-2 | 28.3 → 50.1 | 51.4 → 34.0 | 28.8 → 13.2 | 4.1 → 7.4 | 3.6（12） | 6.1 |
| turn normal-2 | 27.8 → 44.0 | 52.3 → 41.4 | 23.1 → 13.5 | 19.6 → 10.1 | 3.0（20） | 6.4 |

结论：
1. **不流式时运动帧达到 rAF 上限**：no-stream / no-upload 的帧间隔 p50 为 18.5–19 ms，与 rAF 间隔（约 19 ms，52 Hz 问题仍在，见 10.17）相同，所以已经贴住显示节拍；报表中的 56–58 fps 按"帧数 / 时长"计，不等于 1000 / p50。GPU span 11.5–14.7 ms，回到静止概览（15.3 ms）以下。packet 从 50–94 个窗口、8–15 ms，降到 10–20 次调用、2.3–4.0 ms。
2. **细页驻留后帧不再变贵**：normal-2 / no-upload 的 span 从 21–29 ms 降到 11.5–14.7 ms。旧结构中细节越多窗口越多；现在 packet 只随实际三角形数增长。
3. **流式运行仍受帧外队列时间限制**：normal 运行 35–50 fps，帧外时间 7–15 ms，render() CPU 6–9 ms（不流式时约 3 ms）。现在这是运动中的第一瓶颈，下一步按 10.18 的计划用 Chrome trace 查 GPU 进程任务。
4. **全程 0 帧溢出、0 个三角形被丢弃**：256 MiB 预算对 Zorah 主视图足够，这次溢出反馈没有触发。
5. 单次测量，运动结果有 ±2–3 fps 的随机波动，只看大的差异。

### 10.20 按收益逐条推进：主线程、驱逐、证书撤除（2026-11-22，单次测量）

依据是 10.19 之后的建议清单。结果目录：`.local/motion-trace-20261122/`、`.local/motion-profile-*-20261122/`、`.local/motion-attribution-{trav,grow,ingest}-20261122/`、`.local/cap-sweep-20261122/`。

**1. 先测量（Chrome trace + 主线程 CPU profile）。**
- GPU 进程不是帧外时间的来源：normal 和 no-upload 下 CrGpuMain 都约 670 ms/s。差别在页面主线程：normal 时 91% 繁忙，no-upload 时 51%。
- 10.19 报告中"间接参数隐藏校验"的假设被排除：不流式时间接绘制结构完全相同，帧外时间却只有 3–5 ms。
- 主线程最大的几项依次是：给解码 Worker 补发几何注册（AssetWorkerPool.post，约 121 ms/s）；CPU 证书与运动包络（configureTraversal，约 160 ms/s）；需求回读处理（ingestDemandReadback，约 184 ms/s）。

**2. 几何注册改为共享内存（`70466a5d`）。** 每个 Product 的注册值只建一份 SharedArrayBuffer 副本，按 256 MiB LRU 管理，发送时共享而不复制。UI 侧 descriptor 保持普通缓冲，因为 WebCrypto、TextDecoder、Blob 拒绝共享视图（已实测）。5 s 内注册发送耗时 868 → 40 ms，Worker 侧注册计费 433 → 105 MiB。

**3. 修复画面卡死（`1cf09dd6`）。** 一个解码批次混合多个模型；其中一个任务被取消时，整批以 AbortError 失败，其余存活任务也一起失败，世界发布停住，画面不再刷新。这是 D1（10.12）引入的问题，主线程变快以后约一半的测试运行会触发。现在存活任务会重新规划，最多 3 次。

**4. 撤掉 CPU 证书与运动包络（`f5323f1b`）。**
- 遍历计划只按根种子分批，种子只随世界和角色变化，驻留变化只重新发布需求前沿位。
- GPU 侧：节点、组、ref 队列溢出时丢弃工作并计入 `traversal_dropped`，`finish_groups` 把发布的 ref 数钳到容量。主视图出现丢弃时触发与 packet 溢出相同的 SSE 放宽。
- 删除 GeometryTraversalFrustum、GeometryTraversalViewEnvelope（P1）及其测试，约 2000 行。
- Zorah 上运动与静止都是 1 次遍历调用、2 次 packet 调用，单波峰值约 7.6 万节点（容量 13.1 万），全程 0 丢弃。

**5. 页面驱逐（`9087ab5d`）。**
- 现象：池在 1.4 → 3.4 GB 增长期间（预算 4 GB，无分配失败），28 s 内驱逐约 4000 页、重载约 3300 页。
- 原因：分配失败时 `allocate()` 已请求扩容，但同一轮 pump 仍把它记为"分配受阻"，按 headroom 策略驱逐两帧未用的页。
- 修复：扩容待定期间只等待，不进入替换，计入 `growthDeferredPages`。
- 结果：池满（约 3.4 GB）之前驱逐和重载都是 0；池满之后照常替换。

**6. 需求回读快路径（`58069d41`）。**
- 每次回读约 5.7k 条唯一请求，几乎都是已在队列或在途的页。没有新标志或消费者的记录，只更新存活信息和到期堆，标志直接从打包字读出。
- 只有优先级上升时（约占一半），才重排它所在的堆。未变化的页每 8 个反馈帧刷新一次渲染依赖。
- 5 s 内 ingest 827 → 506 ms，重建索引 137k → 32k，依赖遍历 84k → 28k。
- 10.19 建议 3 原本要合并零散写入：实测 writeBuffer 只占约 41 ms/s，真正的大头是需求处理，所以改做了这一项。

**7. 覆盖率验证补齐（`d6f9229c`、`538996f6`）。** 覆盖率 oracle 此前被 GI W6 引入的两个无光照表面错误挡住：着色器调用了未声明的 `native_gi_reactive`；GI 占位纹理进入资源列表后，2/9 号光源目录再也不被补上。两处都已修复。三个覆盖率 oracle 和透明度质量 oracle 按单 packet 语义更新后通过，逐像素无漏画、无多画。

**8. 建议 5（BVH 遍历）与建议 6（属性误差、Morton 排页）核对后已存在。**
- 离线 cook 已用 `clodBuildHierarchy` 建 8 叉 BVH，运行时就是逐层遍历这棵树；当前遍历 GPU 成本 1.1–2.0 ms，加恢复 0.6 ms。
- cook 已开启 `simplify_error_clamped` 和 `partition_sort`（Morton），即 zeux 文中的两项改进。
- 剩下的 C 阶段（位置量化）仍按用户决定暂缓，没有重新 cook。

**运动重测**（motion-attribution，同一脚本路径，"前"为 10.19）：

| 运行 | FPS 前 → 后 | 帧间隔 p90 前 → 后 | >33 ms 帧（每 6 s） | render() CPU p50 前 → 后 | 驱逐 / 重载 |
| --- | --- | --- | --- | --- | --- |
| walk normal-1 | 47.9 → 53.7 | 32.6 → 28.4 | 11 | 6.7 → 3.0 | 0 / 0 |
| turn normal-1 | 35.0 → 55.0 | 52.5 → 25.8 | 3 | 8.8 → 3.1 | 0 / 0 |
| walk no-stream | 57.8 → 57.9 | 21.4 → 20.7 | 0 | 2.7 → 1.0 | — |
| turn no-stream | 57.4 → 57.9 | 20.4 → 19.3 | 0 | 2.6 → 1.0 | — |
| walk normal-2 | 50.1 → 55.5 | 34.0 → 34.0 | 32 | 6.1 → 3.1 | 2428 / 1570 |
| turn normal-2 | 44.0 → 54.8 | 41.4 → 34.8 | 32 | 6.4 → 3.1 | 2106 / 1722 |

结论：
1. 帧间隔 p50 在所有运行中都是 18.1–19.4 ms，与 rAF 间隔相同，运动帧已经贴住显示节拍（52 Hz 问题仍在）。现在剩下的只是尾部。
2. 尾部与每帧上传量成正比。上传上限扫描（同一路径 6 s）：每帧 4 MiB 时 18–24 帧超过 33 ms，2 MiB 时 13–15 帧，1 MiB 时 10–11 帧，0.5 MiB 时 4–9 帧；但 0.5 MiB 时细化速度只有 2 MiB 时的约 1/3。默认保持 2 MiB；`maxMovingUploadBytesPerFrame` 是平滑度与细化速度之间的取舍。
3. 第二轮运行的尾部（32 帧）来自池满后的真实替换：几何池停在约 3.4 GB（各 bank 达到 profile 上限）。提高池上限是配置决定，本轮没有改。
4. 主线程剩余的主要开销：需求回读约 130 ms/s，暂存与发布约 145 ms/s（drainStageBudget、encodePublication、writeBuffer）。

未验证与遗留：`native-surface-production` 越过编译错误后停在测试钩子未触发，可能是测试本身过时；`multi-view`、`native-surface-acceptance` 在改动前就失败。
