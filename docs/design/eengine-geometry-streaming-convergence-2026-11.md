---
id: eengine-geometry-streaming-convergence-2026-11
state: current
verifies:
  files:
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/GeometryTraversalFrustum.ts
    - engine/src/gpu/GeometryPageScheduler.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/GeometryProductResidencyProfile.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/render/pipeline/RendererCore.ts
    - validation/labs/zorah-interaction/run.mjs
    - validation/labs/zorah-interaction/motion.mjs
    - validation/labs/zorah-interaction/return-check.mjs
---

# 虚拟几何流式收敛重构（Zorah 驱动）

2026-11-21，开工 HEAD `cc7a6a02`。依据是 Zorah 虚拟几何示例的有头浏览器全流程测量（6 站 + 12 秒持续运动 + 回原机位复现，数据在 `.local/zorah-perf-20261121-headed2/`、`.local/zorah-motion-20261121/`、`.local/zorah-return-20261121/`）。执行记录在实施开始时建 `docs/workstreams/geometry-streaming-convergence.md`，本文不记进度。

## 问题与工作负载

场景：19067 个实例、3163 个模型、源三角形 16.3 亿；1080p，SSE 2，RTX 2060 SUPER 8GB。

用户感受到的问题是**收敛慢**：冷启动 87–108 秒才收敛，移动视角之后 16–25 秒才回到合理画面，收敛过程中帧率只有 13–20 fps。

| 现象 | 实测 |
| --- | --- |
| 冷启动概览收敛 | 87–108 s，其中约 75 s 处于“完整粗层还有 N 个模型待准备”，每秒约 13 个模型 |
| 冷启动期间帧率 | 40 → 17 fps，流式被限流的帧 879 帧 |
| 近景（池未满）收敛 | 16–18 s，读延迟 p50 40–76 ms |
| 行走后（第 5 秒池满）收敛 | 23 s，分配等待 p95 7.4 s，常驻页净减少 |
| 回概览（全程池满）收敛 | 25 s，全程 13–14 fps，读延迟 p50 400–790 ms，分配等待 p95 16.3 s |
| 概览稳态 GPU | 23.4 ms，其中 packet arguments 12.25 ms；90 个窗口里约 82 个基本为空，空窗口合计 6.35 ms |
| 相机移动时 CPU | render() p50 1.2 → 10.1 ms；12 秒内 39 帧 > 33 ms，最长 465 ms |
| 网络 / 上传 | 本机 dev server，实测 20–50 MB/s，未到 IO 上限 |

以上数字均在 SSE 2 下测得。

**非目标**：不给显存设上限（有显存就该用来缓存）；不改 LOD 构建与 cooker / OEGPACK 格式；不做 GI；GPU 常驻元数据（峰值 1.26 GB）的流式化不在本模块。

## 示例默认 SSE：2 → 4

引擎默认值本来就是 4（`RendererCore.packed_visibility_sse_threshold = 4`），只有 Zorah 示例在面板里覆盖成了 2。示例默认值改为 4（`panel.ts`、README）。按之前的扫描（概览机位）：GPU 24.0 → 16.3 ms，选中簇 33.4 万 → 20.7 万，实际输出三角形 862 万 → 666 万（约每像素 4.2 → 3.2 个）。画面差异尚未做逐像素或目视比较，基线重测时一并保存截图。这项改动和 A–D 相互独立：需求页更少，收敛也会更快，但不能把它带来的收益算到重构头上。

## 根因链

几个问题互相放大，所以作为一个模块一起改：

```text
相机移动 / 新模型批次接入
  └─ CPU 对 19067 个实例全量视锥证明 + 整个遍历计划重建（单页 65536 实例）    ……A
       ├─ CPU 每帧多约 9 ms
       └─ 静止时分帧收紧的上界被丢弃 → 退回 DAG 全量上界 → packet 窗口数暴涨 ……B
            └─ 每个空窗口仍有固定开销（约 0.077 ms）→ GPU 帧变慢
帧变慢
  └─ 调度器用 (帧时间 / 16.67 ms − 1) / 0.75 算压力，上传按“每帧字节”给   ……C1
       └─ 本来就到不了 60 fps 的场景被持续限流，帧越慢每秒带宽越少
池满
  └─ 每次 pump 只处理一个被阻塞的分配请求，并要等旧页退休 fence           ……C2
       └─ 新页串行排队，读延迟、分配等待暴涨
冷启动
  └─ 粗层模型按目录顺序、每批 8 个、上一批完全提交后才开下一批             ……D
       └─ 每批提交又触发 A 的全量重建
```

## 设计

### A. 视图证书与遍历计划增量化

**现状**：`ViewGeometryExecution` 在相机矩阵、投影或 SSE 任何一项变化时，对全部 `#planInputs` 重做 `prepare` + `outside`，然后 `plan.invalidateAll()`，并把容量证明游标归零（`ViewGeometryExecution.ts` 658–689 行）。`GeometryTraversalPlanPages` 默认每页 65536 个实例，Zorah 的 19067 个实例全在一页里，任何一处变化都要重建整个计划。代码注释已经写明运动时做完整证明太贵，所以运动时改用 DAG 全量上界，这正是 B 中窗口暴涨的来源。

**改法**：

1. **证书对一个视图包络成立，而不是只对当前相机成立。** 证明时把视锥按平移半径 `r` 和角度余量 `θ` 放大，SSE 阈值也留出与 `r` 对应的余量，得到在包络内任意相机都成立的保守上界。只要相机还在包络内，证书就继续有效；相机离开包络时，以离开点为中心重建包络，并用每帧有上限的预算分帧重新证明，优先处理离相机最近、上界最大的实例。重证完成前该实例退回 DAG 全量上界，所以结果始终是保守的。
2. **计划分页变小，并按空间分组。** 每页从 65536 个实例改成约 1024 个，实例按 cell / 空间顺序排进各页。单个实例的证书变化只把它所在的页标脏，`update()` 只重建脏页；合并相邻页批次的现有逻辑保留。
3. **新模型批次只追加。** 世界修订时，新的 `ViewGeometryExecution` 复用上一次执行里未变成员的 plan input、证书和页（构造函数已经接收 `previous`）。新接入的实例落进新页或尾页，已有页不标脏。

**删除边界**：删除“相机变化 → 全量 `outside()` + `invalidateAll()`”这条路径，以及运动时强制退回全量上界的分支。不保留开关，也不保留旧路径作为回退。

**正确性门槛**：增加 CPU oracle：在包络内随机采样相机，实际选中的簇数、节点数和三角形数都不超过证书上界；包络外的相机必须触发重证。没有这个 oracle 不能切换。

### B. 去掉 packet 空窗口开销

**现状**：窗口数等于 `ceil(batch.upperBound / capacity.refs)`，在 CPU 上按上界算（`ViewGeometryExecution.ts` 1315–1318 行）。每个窗口固定执行：window 发布的直接 dispatch、packet 第 0 级的直接 `dispatchWorkgroups(1)`、后续几级间接 dispatch，再加一个独立的光栅 render pass。即使窗口里没有 ref，这些都照常执行。`capacity.refs` 受 `VIEW_GEOMETRY_PACKET_CAPACITY = 65536` 和 128 MiB 的 `maxPacketBytes` 限制（每个 ref 按最坏 128 个三角形预留，约 2 KB）。

**改法**：

1. **窗口内的 dispatch 全部改为间接**，参数由 GPU 根据剩余 ref 数写入，剩余为 0 时写 0 个工作组。window 发布、packet 各级共用一个 compute pass，减少 pass 边界。光栅仍保留每个窗口一个 render pass（payload 在窗口间复用，这是必需的），但空窗口的 `drawIndexedIndirect` 实例数为 0，只剩 attachment 的 load/store。
2. **窗口上界跟着 A 变紧**：A 让运动时也能保留紧上界，窗口数随之下降。
3. **不改窗口完整性模型**：窗口数仍按保守上界在 CPU 上确定，不依赖本帧或上一帧的 readback，不会因为窗口不够而丢簇。

**待核查**：提高 `capacity.refs`（用更多显存换更少窗口）需要先确认 ref 索引在 ABI 中是否用 16 位编码。如果是，本模块不做这一项。

### C. 流式调度

**C1 压力与预算**

- **现状**：压力 = `clamp01((帧时间 / 16.67 − 1) / 0.75)`，上传比例 = `1 − 0.55 × 压力`，预算按每帧字节给，默认 8 MiB（`GeometryPageScheduler.ts` 475–496、906 行）。
- **改法**：压力只反映流式工作本身造成的负担，不再拿场景的绝对帧时间和 60 fps 比较。具体由两部分组成：一是每帧在 stage、上传和发布上实际花掉的 CPU 时间（`drainStageBudget` 已有 `cpuBudgetMs` 计时点）；二是帧时间相对于近期中位数的突增（比如超过 1.5 倍）。预算改为按每秒字节给，每帧额度 = 速率 × 实际 dt，并夹在现有每帧硬上限内。相机 `cut` 时的突发预算逻辑保留。
- **删除**：绝对 16.67 ms 基准的公式。

**C2 池满后的替换**

- **现状**：被阻塞的分配请求按 bid 排序后，每次 pump 只处理一个（`GeometryPageStreamingRuntime.ts` 1245–1247 行）。只有在没有待退休页时，才额外回收一小批未使用的页。旧页要等最后一个消费者的 fence 退休后才能腾出位置。
- **改法**：
  1. **一次 pump 处理多个被阻塞请求**，上限是一个发布批次的页数和字节数（`#publicationBatchPages` / `#publicationPayloadBytes`），共用同一个退休 fence。
  2. **池内保持一份空闲余量**：池子接近满时，每帧主动退休一批 keep-score 最低、且不在当前保护集里的未使用页，让空闲量维持在“每秒上传速率 × 反馈延迟”左右。这份余量在池子内部，池子照常填到上限，不限制显存。
- 根 / query / DAG 祖先保护、`canAllocateAfterRetiring`、退休 fence 的语义都不变。

**C3 池容量**

- **不在本模块做**。4 × 1 GiB 不是策略常量，而是地址 ABI 的上限：共享渲染 / Query 页地址是 2 位 bank + 30 位字节偏移（示例 README 已注明“请求更高页容量仍会被协商为 4GiB”）。要用到更多显存必须先改页地址 ABI，属于单独模块。8 GB 卡上 4 GiB 已经够用；SSE 4 基线下常驻峰值约 2.5 GiB，池子没有装满。

### D. 粗层模型准备与发布

- **现状**：`RendererCore` 每次只发起一批 8 个模型（`maxModels = runtime ? 8 : undefined`，3185 行）。`ScenePublication.prepare` 在 `pending` 期间拒绝再次进入，所以批次是严格串行的。待准备列表按目录顺序取前 8 个（1069–1076 行），只过滤了可见性，没有按远近排序。
- **改法**：
  1. **按屏幕优先级排序**：待准备模型按投影包围盒大小 / 到相机距离排序，近处和大的模型先准备。
  2. **流水线化**：准备与提交分离，可以有多个批次同时在准备中，总量受 `CookedAssetCredit`（4 槽 / 64 MiB）和 worker 数约束；每帧最多提交一次发布。批大小按准备耗时预算自适应，不再固定为 8。
  3. **配合 A**：每次发布只追加新实例页，不触发全量重建。
- **主线程热点（实施前先确认）**：
  - `nativeMaterialRevision` 在加载期间占 2.6 s。疑似每次发布都对全部材质重算签名（`GpuNativeMaterialPublication.ts` 328 行），总量呈 O(N²)。确认后改为按材质身份缓存签名。
  - `OegPackV6` 的 `read` 在加载期间占 3.5 s 自身时间。先确认是内存 reader 的 `slice` 拷贝还是 HTTP range 封装，再决定是改成 subarray 借用，还是移到 worker。

## 所有权与生命周期

- A 的证书与计划页仍由 `ViewGeometryExecution` 独占，GPU 仍按每帧 seed 上传；abort 时把受影响的页标脏（沿用现有 `onAborted` 的约定）。
- C 的余量回收只走现有的 `retirePages` → 退休 lease → fence 路径，不新增第二套回收机制。
- D 的流水线批次各自持有 lease。被取消或失败的批次释放 credit；已提交的世界修订照常可绘制（沿用 `publication.error` 语义）。
- device loss：A、B 没有新增 GPU 资源；C3 增长中的 bank 在 device loss 时按现有 ledger 释放。

## Cost Card

**A 视图包络证书**

| 项 | 变化 |
| --- | --- |
| CPU | 相机在包络内：每帧只处理脏页，O(脏页实例数)，理想 0；离开包络：每帧上限 N 个实例的重证（预算可配，目标 ≤ 1 ms） |
| 内存 | 每个实例保留一份证书（节点 → 计数对），与当前分帧证明的保留量相同；新增包络参数，可忽略 |
| GPU | seed 上传量从“每次相机变化整页”降为“脏页” |
| 质量 | 包络放大让上界略松：静止时比当前精确证书多几个窗口，运动时比当前全量上界少得多 |
| 收益 0 / 50 / 100% | 0%：相机每帧都离开包络（如传送），与现状相同；100%：运动时 CPU 回到约 1.5 ms，GPU 窗口数与静止时接近 |

**B 空窗口间接化**

| 项 | 变化 |
| --- | --- |
| dispatch | 每个窗口的直接 dispatch 改为间接，数量不变；compute pass 边界每窗口少 1 个 |
| GPU | 理想：概览 82 个空窗口 × 约 0.077 ms ≈ 6.3 ms 降到每窗口约 0.005 ms（只剩 render pass 的 load/store）；预期省 4–5 ms；最坏为 0（驱动对 0 工作组的间接 dispatch 仍有同等开销） |
| 内存 / 带宽 | 无新增 |
| 盈亏点 | 只要每个空窗口能省下 > 0.01 ms 就值得做 |

**C 调度与替换**

| 项 | 变化 |
| --- | --- |
| CPU | 每次 pump 多处理几个 bid，排序候选的工作已经存在，增量很小；余量回收每帧最多一个发布批次 |
| 显存 | 池子照常填满；余量是池内的空闲槽位，不额外占显存 |
| 风险 | 余量回收会多驱逐一些可能马上又要用的页，靠 keep-score（最近使用、访问频率、重取代价）排序来限制 |

## 验收

一次性改完后统一验收，不分阶段跑大场景。

**正确性**

- A：包络证书 CPU oracle（随机相机 ≥ 10 万次，0 次超界）。
- B：固定机位收敛后，visibility buffer 前后逐像素一致。
- C：调度器单元测试，覆盖压力计算、多 bid 处理和余量回收。
- `test:node` 不出现新的失败（与 `cc7a6a02` 的台账对比）。

**Zorah 有头全流程**（`run.mjs` 6 站 + `motion.mjs` + `return-check.mjs`）：

验收在 SSE 4 下比较：先在 `cc7a6a02` + SSE 4 上重跑一遍同样的全流程作为基线（填入下表“SSE 4 基线”一列），重构后再在 SSE 4 下跑一遍。SSE 2 一列只作参考。

SSE 4 基线 2026-11-21 测得，数据在 `.local/zorah-baseline-sse4-20261121/`（`run/` 6 站、`motion/` 持续运动、`return/` 回原机位）。

| 指标 | SSE 2（已测） | SSE 4 基线 | 目标（SSE 4） |
| --- | --- | --- | --- |
| 冷启动概览收敛 | 87–108 s | 91 s（开 CPU 采样时 106 s） | ≤ 45 s |
| 行走后收敛 | 23 s | 12 s | ≤ 6 s |
| 回概览收敛 | 25 s | 9 s | ≤ 5 s |
| 回概览稳态 GPU | 36.3 ms | 16.9 ms（首次概览 16.1 ms） | 与首次概览相差不超过 1 ms（基线已满足） |
| 概览稳态 GPU | 23.4 ms | 16.1 ms | 比基线至少再省 3 ms |
| 运动时 render() CPU p50 | 10.1 ms | 9.3 ms | ≤ 3 ms |
| 运动 12 s 内 > 33 ms 的帧 / 最长间隔 | 39 / 465 ms | 4 / 250 ms | ≤ 2 / ≤ 60 ms |

SSE 4 下池子没有装满，回原机位变慢基本消失，所以 C2 的收益在 SSE 4 下会小于 SSE 2；剩下的大头是冷启动（D）和运动时 CPU（A）。

回到原机位后 GPU 变慢（23.4 → 36.3 ms）的根因尚未定位。如果重构后仍复现，再单独定位，不在本设计里预设结论。

## 放弃的方案

- **给显存设上限、降低池容量**：只是掩盖替换串行的问题，并且浪费用户的显存。
- **按上一帧 readback 的实际 ref 数决定窗口数**：窗口不够时会在当帧丢簇，破坏现有的完整证书模型。
- **直接关闭自适应限流**：在真正受 IO 限制的设备上会失去背压；改为只按流式工作自身的开销计算压力。
