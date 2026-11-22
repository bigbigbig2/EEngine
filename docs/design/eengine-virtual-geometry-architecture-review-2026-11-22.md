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
---

# 虚拟几何全链路架构审查：从离线 cook 到运行时（2026-11-22）

范围：Zorah 场景的完整链路，离线 cook → 包格式与分片布局 → 浏览器传输 → 解码 → 驻留与调度 → GPU 选择与光栅。目标是“极致性能的 WebGPU 引擎”，所以只看结构性的杠杆，不再做参数微调。

数据来源（全部为已有产物，本次没有新跑测试）：

- cook：`D:/EEngineRuns/zorah-d-20261116/reports/`、`work/zorah/2026-11-16T12-09-16-314Z/summary.json` 与 `events.jsonl`（11-16 那次完整 cook）。
- 运行时：执行记录第六至八轮（[geometry-streaming-convergence](../workstreams/geometry-streaming-convergence.md)），`.local/zorah-closure3-20261122/`。
- 代码：本文 frontmatter 列出的文件。

标注：**[实测]** 来自产物；**[推断]** 由实测和代码推出、未单独验证；**[估计]** 是收益量级的估算。

## 0. 结论

整条链路最大的问题不在某个调度参数，而在三处结构性选择，它们互相放大：

1. **误差界很可能过于保守，导致选中的几何比需要的细得多。** [实测] 概览 1080p、SSE 4 px 时选中 cluster 含约 2050 万三角形、实际光栅 666 万，即每像素约 10 / 3.2 个三角形。SSE 4 px 下合理值应在每像素 1 个以下。[推断] 原因是 cook 用“加性传播 + 保守 Hausdorff 上界”算父误差（`simplify_error_merge_additive = 1`、coverage 误差逐层相加）。如果误差系统性偏大 N 倍，运行时加载的页、驻留内存、传输、GPU 光栅成本都放大，而 cook 里 82% 的时间也花在算这个上界上。**这是第一优先级要验证的假设。**
2. **包的物理布局对读取不友好。** [实测] 每个页的 geometry 与 query 两个 blob 交替排列，分片按内容哈希分桶，运行时再经 256 个哈希分布的定位页查偏移。结果是渲染需要的相邻几何页之间总隔着 query 数据，请求合并不了，浏览器每秒约 600 个请求就成了上限（第八轮已证实不是服务器或 HTTP/1.1 的问题）。
3. **cook 的算力用错了地方，I/O 走了最慢的盘。** [实测] cook 6.2 小时，其中每个 job 单线程、coverage 误差占 job 时间的 82%；导入在机械盘上 16 路随机读，累计 7 小时；发布阶段把 52 GB 在同一块机械盘上读写了 4 遍。

误差对照实验见第 6 节，按收益与风险排序的路线见第 7 节。最先做、风险最低的三件事：coverage 误差并行化（cook 预期 6.2 h → 1 h 左右）、geometry/query 分离并按局部性排页（运行时请求数预期降一个量级）、误差度量对照实验（决定后面一大半工作的方向）。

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

**C1. coverage 误差并行化（最高优先级，低风险）。** 代码里每个 group 的 `transitionError`（对粗面建 BVH，对细面每个三角形做 4 次最近点查询，必要时递归细分两层）只依赖本 group 的细/粗 meshlet，不依赖其他 group 的结果；依赖链只在随后那一步 `coverageErrors[id] = previous + transition` 里，是廉价的标量传播。所以可以先并行算完所有 group 的 transition，再按 fine-first 顺序串行传播。结果逐位相同（max 规约顺序固定），确定性不受影响。[估计] job 内 82% 的部分按 16 线程，加上 job 间并行已存在，cook 几何管线可从约 4.6 h 降到 1 h 左右，前提是 C3、C4 同时解决长杆。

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

**G1. 三角形密度（与第 6 节 E1 同一件事）。** 概览每像素选中约 10 个、光栅 3.2 个三角形，SSE 4 px。先验证误差是否偏大。如果成立，修正误差度量是整个系统收益最大的一项：页数、内存、传输、遍历、光栅全部下降。设计文档里 SSE 从 2 提到 4 也是在用画质换回这部分成本。

**G2. 去掉 packet 压实（5.07 ms / 13.0 ms）。** 现在每帧用 compute 把可见三角形的索引压实写进索引缓冲，再 `drawIndexedIndirect`。666 万三角形意味着每帧写约 80 MB 索引。方向：顶点拉取（vertex pulling）—— 每个可见 cluster 作为一个 instance，VS 用 `instance_index` 找 cluster、用 `vertex_index` 从页内 u8 局部索引取顶点，不再写索引缓冲；每个光栅类别一个 `drawIndirect`。设计文档 B 节“去掉 packet 空窗口开销”可以直接升级为“去掉 packet”。

**G3. 小三角形软件光栅（研究项）。** Nanite 的大部分收益来自 compute 软件光栅 + 可见性缓冲。WebGPU 核心没有 64 位原子，深度 + ID 无法一次 `atomicMax`；可行的变体是两遍（先 u32 深度 `atomicMin`，再按深度相等写 ID）或降低 ID 位宽。先做 G1、G2，若三角形密度降到每像素 1 个以下，硬件光栅可能已足够，这项可以不做。

**G4. 法线锥与包围盒在 cook 期算好。** 运行时 Worker 每页 0.57 ms 在算法线锥；改到 cook 期写进页，同时按 F3 量化。

## 6. 误差度量对照实验（路线第一步）

**E1。** 选 3–5 个中等大小、类型不同的 Product（岩石、植被、建筑），用两种配方各 cook 一次：

- A：现状（加性传播 + coverage 上界）。
- B：Nanite 式（父误差 = max(子误差) + 本次简化误差，保持单调；不做 coverage 上界）。

在同一组相机位、同一 SSE 下比较：选中 / 光栅三角形数、驻留页数与字节、GPU 遍历 + 光栅时间、图像差（对照全精度渲染的 PSNR 或 FLIP）。判据：B 的画质差异在 SSE 定义的像素误差内，且三角形 / 页明显减少，就换度量，C1 / C2 的工作量随之大幅缩小。如果 B 有可见破损（裂缝、轮廓跳变），再考虑折中（例如 coverage 只用于开放边界与轮廓组）。这一步只需一个小场景，几小时 cook 量级，不用全量 Zorah。

## 7. 路线

| 阶段 | 内容 | 预期 | 风险 |
| --- | --- | --- | --- |
| 1（低风险，先做） | E1 误差对照实验 | 决定 G1 / C2 方向 | 低，只是实验 |
| 1 | C1 coverage 并行；C4 源上 NVMe / 顺序读；C5 直接按最终布局写、写时校验一次；组装 / 压缩并发提高 | cook 6.2 h → 约 1 h；发布 + 校验 2.3 h → 约 15 min [估计] | 低，结果逐位一致 |
| 1 | F1 geometry / query 分离、页按 DAG 局部性排、粗层包；撤回第八轮的空洞收紧（布局改完后再定） | 请求数降一个数量级，近景与冷启动明显变快 [估计] | 中，要改发布器与运行时读取，格式版本升级 |
| 2 | F2 运行时位置寻址；F5 校验降级；R2 Worker 直连 + SAB 暂存；R3 单一预算 | 去掉主线程跳转与多层排队 | 中 |
| 2 | 按 E1 结果改误差度量；F3 量化新格式（含 G4） | 字节约 −40–50%；若 E1 成立，三角形 / 页再降数倍 | 中高，格式与 cook 全量重做 |
| 2 | G2 顶点拉取替代 packet 压实 | GPU 约 −3–5 ms / 帧 [估计] | 中 |
| 3 | F6 GPU 解码；R5 OPFS 缓存；R6 CPU 端预选粗层；渲染器进 Worker；G3 软件光栅研究 | 进一步压 CPU 与冷启动 | 高 |

## 8. 工程与验证体系

- **测量**：近景单站波动约 ±0.5 s，运动测试同一代码在 80–127 之间跳。阶段 1 之后的每项决策都需要同条件重复 3–5 次并报告分布，最好固化成一条可无人值守跑的性能回归（固定 release、固定相机轨迹、输出分布）。
- **两条路径**：cook 与运行时都有大量“证明 / 证书 / 逐位校验”逻辑。它们对正确性有价值，但生产快路径应与调试验证路径分开：发布门禁跑全量验证，日常 cook 与运行时只做廉价校验。
- **小场景先行**：E1、F1、F3 都应先在一个能 10 分钟内 cook 完的子场景上闭环，再上全量 Zorah。全量 cook 6 小时的循环太慢，不适合做格式迭代。

## 9. 未核实与待决

- query 数据的运行时用途（拾取 / 光线查询 / 证明）本次没有逐一核对；F1 只要求它不与几何页交错，不要求删掉。
- “相邻几何页之间隔着 query blob”是由代码中的排序规则与总量平均推出的，没有逐个分片核对偏移；可用一个小脚本对一个 Product 打印页偏移确认。
- 三角形密度偏高的原因除误差度量外，也可能有遍历判定（包围球投影的保守性、实例缩放上界）的贡献；E1 能区分前者，后者需要在同一 cook 下对比误差投影公式。
- 收益估计（cook 小时数、请求数、字节比例）都是量级估算，以阶段 1 的实测为准。
