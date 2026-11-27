---
id: workstreams/geometry-streaming-convergence
state: current
verifies:
  files:
    - docs/design/eengine-geometry-streaming-convergence-2026-11.md
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/gpu/ViewGeometryAbi.ts
    - engine/src/gpu/GeometryPageScheduler.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/GeometryResidencyPolicy.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/assets/RangeIoTransport.ts
    - engine/src/assets/codec/AssetWorkerPool.ts
    - engine/src/assets/geometry-product/GeometryForwardedIndices.ts
    - validation/labs/geometry-window-overhead/run.mjs
    - validation/labs/zorah-interaction/motion.mjs
    - validation/labs/zorah-interaction/return-check.mjs
    - validation/labs/zorah-interaction/stage-timing.mjs
    - examples/lib/fast-asset-server.mjs
---

# 虚拟几何流式收敛（执行记录）

设计依据：[虚拟几何流式收敛重构](../design/eengine-geometry-streaming-convergence-2026-11.md)。开工 HEAD `cc7a6a02`。第一至五轮在 worktree `.local/wt-streaming`（分支 `geometry-streaming-convergence`）施工并同步到主工作区；第六轮直接在主工作区改，第一至六轮一起提交到 `master`，worktree 不再同步。

## 状态（2026-11-22，第八轮后）

第一至八轮已完成并提交。第七轮把 cooked Worker 每页 CPU 从约 7.9 ms 降到约 2.2 ms；第八轮收紧合并空洞（多拉字节约 25% → 2.5%），把粗页分档改为 8 倍误差并给它们 `fetch` 高优先级。第八轮查明本地近景的上限**不是** dev server，也不是 HTTP/1.1 的 6 个连接：换成独立 Node 服务器、再换 HTTP/2，每批读取都还是约 150 ms，服务端读文件 p50 0.2 ms。上限在浏览器内每个 range 请求的开销（约 600 次/秒、约 110 MiB/s）。下一步见「待处理（第八轮后）」。

闭合流程（6 站 `run.mjs` + `motion-frames.mjs` + `return-check.mjs`，SSE 4、1080p、RTX 2060 SUPER、有头 Chrome 157）：第六轮在 D 盘 release 上跑（`.local/zorah-closure2-20261122/`），第八轮在 C 盘 release 上跑（`.local/zorah-closure3-20261122/`）。两份 release 内容不同（根页 2685 / 2694），绝对值不能直接比，同一 release 上的对比见第八轮。

| 指标 | 改动前基线 | 第五轮 | 第六轮 |
| --- | --- | --- | --- |
| 冷启动概览收敛 | 87–91 s | 34.1 s | **29.8 s** |
| 近景 / 转向 / 行走 / 回概览后收敛 | 13 / 9 / 8 / 9 s | 7.7 / 6.4 / 7.5 / 5.2 s | **6.5 / 6.3 / 5.3** / 6.3 s |
| 运动 12 s：> 33 ms 帧 | — | 148 | **57** |
| 运动帧间隔 p50 / p95 | — | 29.1 / 87.2 ms | **21.2 / 40.8 ms** |
| 概览稳态 GPU（首次 / 返回） | 16.1 / 16.9 ms | 13.0 / 14.3 ms | 13.1 / 13.3 ms |

近景单站（`stage-timing.mjs`，C 盘 release、5177 端口）：第六轮 `zorah-cdrive-20261122` 冷启动 31.9 s、加载 90% 4.5 s、判定收敛 6.7 s；第七轮 `zorah-e-20261122` 为 29.3 s、3.8 s、5.7 s（单次测量，近景波动约 ±0.5 s）。

测试资产：改用 NVMe 上的 `C:\EEngineRuns\zorah-runtime-20261116`（另起 5177 端口 dev server，`ZORAH_RELEASE_DIR`）。D 盘是 SATA 机械硬盘，冷随机 128 KiB 读约 60 次/秒、8 MB/s。C 盘那份比 D 盘那份新（11-17 / 11-09，同一格式标识，内容不同），未重跑基线。

## 本轮改动

1. **A 视图包络**：`GeometryTraversalViewEnvelope` 由当前视锥构造一个包含所有“平移 ≤ 2 m、旋转 ≤ 6°、投影形状相同”视锥的保守视锥（侧面按弦长 2 sin(θ/2) 绕眼点外旋并在四个角射线验证，近平面后推 r，丢弃远平面）。`ViewGeometryExecution` 只在相机离开包络、实例 flags/修订变化时重做全实例证明，并且只把结果变化的输入标脏；在包络内移动只丢弃精确证书。资产 bounds 修订不再触发全量证明（整 LOD 包络与 bounds 修订无关）。abort 时清空包络并 `invalidateAll()`。CPU oracle：400 个基准视图、约 4800 个包络内视图、约 6 万个采样点，0 越界。
2. **B 窗口加大**：微基准（`validation/labs/geometry-window-overhead/`）测得空窗口的固定成本主要来自间接 dispatch（约 4.7 µs/次，直接 dispatch 约 1.5 µs，空 render pass 与 pass 边界约为 0），改间接无益。改为把 `VIEW_GEOMETRY_PACKET_CAPACITY` 65536 → 131072、`DEFAULT_VIEW_GEOMETRY_MAX_BYTES` 128 → 256 MiB（ref 索引以 `ref << 8` 存于 u32，ABI 上限 2^24），设备限制更小时仍按原逻辑减半。代价：每个相机视图的可复用 payload 多约 96–128 MiB。
3. **C1 限流**：帧压力改为相对本场景近 64 帧中位数的突增（> 1.5 倍）；显式 `targetFrameTimeMs` 仍按旧公式。每帧上传额度按 `dt / 16.67 ms` 放大（≤ 4 倍，且受 staged 硬上限）。
4. **C2 替换**：池满时一次 pump 为全部被阻塞请求回收 stale 页（目标 = min(被阻塞字节, 4 个发布批次) + 1 批，扣除已在退休的字节），可与待退休页并存；live 受害者仍是每 pump 一个付费精确计划。删除 `extendGeometryUnusedReclamation`。
5. **D 发布**：每次流式发布 8 → 32 个模型；`ScenePublication.streamingFocus` 由 RendererCore 每帧写入相机位置，批次按“最近表面距离 / 世界半径”从小到大选模型。

测试：`tsc --noEmit` 通过；相关 18 个测试文件全部通过（新增包络 oracle、相对帧压力、headroom 用例；`view-geometry-products` 与 `renderer-product-release` 的常量断言随改动更新）。`geometry-product-admission` / `budgeted-lifecycle` 的失败在已知失败台账内，与本改动无关。全量 `test:node` 未跑。

## 第二轮：运动卡顿（2026-11-21）

归因工具：`validation/labs/zorah-interaction/motion-frames.mjs`（与 motion.mjs 相同的输入，但运动中不跑全量 GPU 采集；逐个 render() 记录 CPU、queue.writeBuffer 字节、onSubmittedWorkDone 时刻）；`.local/long-task-attribution.mjs`（cpuprofile 按主线程任务归因）。

第一轮的 16 个 > 33 ms 帧（motion-frames）里，10 个是相机离开视图包络的那一帧：12 s 内重建 79 次，每次 render() 11–18 ms 并重传约 300 KiB seed。原因是证明仍逐实例变换平面，且 19067 个实例都在一个 65536 实例的计划页里。另外 6 个是 GPU 帧（render 2–7 ms，GPU 间隔 17–31 ms）。

改动：

1. **实例世界包围盒缓存**：`writeGeometryInstanceBox` 把每个输入的整 LOD 包络在实例 affine 下的世界中心、三条半轴和舍入用量级缓存起来（实例修订/flags 变化时重算），包络重建改为 `geometryInstanceBoxOutside` 直接对缓存做平面测试，保护带与 `GeometryTraversalCertificateBuilder.outside()` 相同。测试：2 万次随机 affine/盒/平面，与 8 角点暴力结果对比，0 次误剔除。
2. **计划分页 65536 → 1024 实例**：包络重建只重建结果变化的页。
3. **示例状态栏改用轻量接口**：示例每秒刷新一次加载状态，原来调用 `geometryStreamingEvidence`（遍历全部常驻页，每次约 13 ms，运动中每秒一次长帧）。新增 `Renderer.geometryStreamingStatus(scene)`（只读 scheduler pending/staged 与 lastError）和 `GeometryPageStreamingRuntimeV1.lastError`，示例 `refresh()` 改用它；`report()` 等诊断仍用完整 evidence。
4. **试过并撤回**：对已常驻页跳过 `addRenderDependencies`（运动中 `ingestDemandReadback` 占主线程约 8%，`ancestorPages` 是大头）。前提“常驻页的祖先一定常驻”不成立：页可以物理常驻但未 effective，此时其祖先可被退休；跳过后祖先不再被请求，冷启动收敛从约 50 s 拖到 390 s。已撤回，`ingestDemandReadback` 的开销留作后续。

结果（SSE 4，持续运动 12 s；motion.mjs 与基线同一流程，包含运动中的全量 GPU 采集）：

| 指标 | 基线 | 第一轮 | 第二轮 |
| --- | --- | --- | --- |
| > 33 ms 帧 / > 50 ms 帧 | 4 / 1 | 13 / 3 | **3 / 1** |
| 帧间隔 p95 | 26.3 ms | 27.1 ms | **22.6 ms** |
| render() CPU p50 / p95 / max | 9.3 / 12.6 / 23.6 ms | 2.1 / 10.0 / 20.8 ms | **2.1 / 5.6 / 12.8 ms** |
| 运动时 GPU（前 32 帧） | 20.3 ms | 20.0 ms | **17.5 ms** |
| 运动中 ≥ 35 ms 主线程任务 | — | — | 2 个，均为测试脚本的 captureDocument / 序列化 |
| 冷启动收敛（motion-frames，无 CPU 采样） | — | — | 46 s |

motion-frames（不跑 GPU 采集）同口径：> 33 ms 帧 16 → 9，render() p95 12.6 → 7.0 ms，剩下的长帧 render() 多为 2–10 ms、GPU 间隔 19–28 ms，即 GPU 帧超出 16.7 ms 预算；另有一次 42–48 ms 的 render()（单帧写入约 870 KiB），三次运行都出现一次，来源未查。三次 motion.mjs 的最长间隔都在 250–290 ms，基线也有，出现在运动窗口开始时，判断为同时启动的 GPU 全量采集造成，motion-frames 中最长 69 ms。

## 待处理（第二轮后）

- **运动中 GPU 帧超预算**：剩余长帧主要是 GPU。first traversal 3.2 ms、HZB recovery 2.3 ms 仍高于基线（2.3 / 1.6 ms），包络比视锥宽 2 m / 6°，边缘实例进入 GPU 遍历。重建现在已很便宜，可以缩小包络（如 0.5 m / 2°）再测。
- **`ingestDemandReadback`**：运动中约 8% 主线程，需要正确的缓存方案（按 readiness 修订失效），不能按“常驻即跳过”。
- **单次 42–48 ms render()**：每次运行一次，约 870 KiB 写入，未归因。
- **冷启动数字波动大**：开 CPU 采样的 motion.mjs 为 75–113 s，不采样的 motion-frames 为 46 s，6 站脚本为 53 s；需要用不采样的同一脚本多跑几次再下结论。

## 第三轮：移动后补细节（2026-11-21）

先测了 IO：本机磁盘 128 KiB 随机读 1.1 GB/s；dev server（Node 直连）8 并发 360 MB/s、单次 2.5 ms；Chrome fetch 单次 2–5 ms、约 1000–1500 次/秒（`validation/labs/zorah-interaction/io-bench.mjs`）。引擎内读延迟 p50 40–90 ms，瓶颈不在 HTTP。

改动：

1. **相机切镜判定**（最大的问题）：原来按 view-projection 矩阵元素差 > 0.25 判 cut，正常行走（8 m/s）几乎每帧都被判为 cut，每次 cut 都撤销全部当前视角请求。实测 12 s 运动中 748 帧有 337 帧是 cut，取消 59326 个请求、5088 个读完才发现作废，只有 649 页变成常驻。改为按真实相机运动判定：单帧平移 > 5 m、旋转 > 30° 或投影变化 > 5% 才算 cut（`RendererCore.streamingCameraState`）。
2. **细化预取**：GPU 遍历每层只请求一个缺页，到中等精度要逐层往返。新请求的 `error / target` 比值为 r 时，调度器按 `ceil(log2 r) - 1`（最多 2 层、8 页）把更细一层的页作为预测读取一起发起（`GeometryGroupReadiness.descendantPages`、`GeometryPageSchedulerV1.addRefinementPrefetch`）。预测读取排在全部当前视角读取之后、不与之合批、按 category 0 竞价，不会挤掉常驻页；之后的真实请求复用同一 operation。新增单元测试。
3. **读取并发**：几何页读取 8 → 16 槽、128 MiB；资产准备 range 8 → 16、worker 4 → 6；Zorah 示例的 release 读取并发 4 → 8（引擎默认值不变，`asset-release-range` 合同测试依赖 4）。
4. **HTTP/2 选项**：`EENGINE_DEV_HTTPS=1` 或 `npm run dev:h2` 时 dev server 走 TLS + HTTP/2（`examples/lib/dev-https.mjs`，首次用 Windows `New-SelfSignedCertificate` 生成 `.local/dev-https/localhost.pfx`，证书不留在系统存储里）。实测本机没有收益：h2 单次 2.2 ms、上限约 1050 次/秒，HTTP/1.1 为 1.9 ms、约 1500 次/秒，瓶颈是 Vite 单线程每请求开销而不是连接数。默认仍为 HTTP/1.1。h2 下的 6 站脚本因 Playwright `route.fetch` 不接受自签名证书没跑成。

结果（SSE 4，HTTP/1.1，`.local/zorah-closure-20261121/`）：

| 指标 | 改动前基线 | 第二轮 | 第三轮 |
| --- | --- | --- | --- |
| 冷启动收敛（6 站脚本 / motion-frames） | 87 s / — | 49 s / 46 s | **37 s / 41 s** |
| 近景 / 转向 / 行走后收敛 | 13 / 9 / 8 s | 8 / 8 / 8 s | **7 / 7 / 6 s** |
| 12 s 运动中的 cut 帧 / 取消请求 / 新常驻页 | — | 337 / 59326 / 649 | **0 / 26782 / 3263** |
| 12 s 运动中上传 | — | 142 MiB | **735 MiB** |
| 运动 fps / > 33 ms 帧（motion.mjs） | 53.9 / 4 | 56.4 / 3 | **42.5 / 77** ❌ |
| 运动 render() CPU p50 / p95 | 9.3 / 12.6 ms | 2.1 / 5.6 ms | 3.6 / 8.6 ms |
| 回概览稳态 GPU（首次 / 返回） | 16.1 / 16.9 ms | 13.8 / 13.5 ms | 14.4 / 15.3 ms |

运动中流式现在真的在工作（常驻页 5 倍、上传 5 倍），但代价是运动帧率掉到 42 fps：带页面发布的帧 GPU 间隔中位数 20.1 ms，不带的 15.3 ms，运动中一半的帧都在发布。第一轮把每帧上传额度按 `dt / 16.67` 放大（帧越慢传得越多），在运动中形成正反馈。

## 待处理（第三轮后）

- **运动中发布的 GPU 成本**：限制运动时每帧发布量（运动中不按 dt 放大额度、按帧 GPU 余量分配发布页数），并查清一次发布的 GPU 开销具体在哪（metadata 拷贝、目录更新、计划 seed 重传）。
- 停下后补细节的吞吐上限约 60–80 MB/s，读延迟 p50 仍 70–100 ms（HTTP 只占 2–5 ms），剩下的在 worker 解码与主线程 stage，需要逐段计时。

## 第四轮：移动后补细节的吞吐（2026-11-21）

近景预设（约 3000 页、460–500 MiB）收敛曲线：1 s 时簇数达到最终的 75%，3 s 79%，4 s 84%，5 s 93%，7–8 s 完成。工具：`validation/labs/zorah-interaction/stage-timing.mjs`（包装 scheduler / credit / Worker 池 / 主线程 fetch，逐批计时并每 100 ms 采样）、`io-bench-files.mjs`（跨 3149 个 shard 文件的 dev server range 延迟）。

依次找到并去掉的上限（每一项单独测过，近景收敛时间都停在 7.9–9.6 s，说明都不是当前的约束项）：

| 上限 | 改动 | 对收敛时间 |
| --- | --- | --- |
| 启动结束后仍保持 2 ms/帧暂存预算（`_budgetedStartupScenes` 只在释放时移除） | 粗层发布完即移除；静止 8 ms、运动 3 ms | 无变化（暂存推迟 0） |
| 运动中按 dt 放大上传额度 | 运动中不放大；运动中发布批次减半 | 未单独测 |
| scheduler 读取槽 16 | 32 槽、256 MiB | 无变化（单批延迟随之翻倍） |
| cooked Worker 6 个 | 12 个（上限 16） | 无变化（同时活跃 3–8 个） |
| cooked range 槽 16、encoded 16 MiB、ready 64 MiB | 32 槽、48 MiB、192 MiB | 无变化（credit 等待消失，range 槽仍常满） |
| `ReusableGeometryProducts` 全局最多 4 个页读取 | 24 | 无变化 |
| **dev server 每次 range 请求都 realpath + 打开 16 MiB shard** | 缓存 realpath、LRU 保持 512 个文件句柄、定位读（`examples/lib/local-assets-plugin.mjs`） | Node 直连从 36–145 次/秒、p50 87–436 ms 到 3400–3700 次/秒、p50 3.6 ms；近景收敛仍 8.1 s |
| HTTP/2 | 修复 dev server 后重测 | 无变化（9.1 s） |

现在测到的情况：每批读取多数只有 1 页（近景 1100 批 / 3000 页，来自几百个 Model，scheduler 按 Product 组批），一次移动约 2300 个 HTTP 请求；浏览器内 fetch 到响应头 p50 33 ms（HTTP/1.1）/ 42 ms（h2），而 dev server 本身 3.6 ms；Worker 同时活跃约 4 个，单任务 55–60 ms。瓶颈是"每页一个请求、每请求几十毫秒的浏览器端往返"，不是带宽、Worker 数或服务器。

## 待处理（第四轮后）

- **跨 Product 合并读取**：同一 shard 里不同 Model 的页合成一个 range 请求、一个 Worker 任务，把一次移动的 ~2300 个请求降到几百个。这是目前唯一对得上测量结果的方向。
- 第四轮里没有效果的参数（读取槽 32、Worker 12、credit 放大、全局读取 24）是否保留，取决于合并读取之后的重测。
- 运动中发布批次减半、静止 8 ms 暂存预算要在完整测试里复核运动帧率。

## 第五轮：跨模型合并读取（2026-11-21）

改动：

1. **cooked 准备层统一规划传输**（`CookedAssetPreparation`）：几何解码请求先进入一个 3 ms 的汇集窗口，所有会话（所有 Model）的字节区间按 urgency 与 transport 分道后一起规划；同一 shard 内相邻区间合成一个"信封"（≤ 4 MiB、空洞 ≤ 1 MiB、空洞 ≤ 有用字节）；之后的请求如果落在仍在进行的信封内就直接加入；Worker 批次按信封顺序组成。只被一个任务使用的信封整段 transfer，多任务共享时按片拷贝。新增 `geometryLogicalRanges` / `geometryEnvelopeJoins` 计数。
2. **调度器同波读取邻居**（`GeometryPageSchedulerV1`）：source 新增可选 `pageLocality(pageId)`（Zorah 从已缓存的 locator 同步得到 shard URL 与偏移，`AssetRelease.peekLocation`）；排队中的渲染页按 shard 建索引；一个读取开始时，同 urgency、同 shard、相距 1 MiB 以内的其它 Product 的排队页（≤ 48 页、受在途字节预算约束）在同一波开始，下游即可合成一个信封。新增 `localityCompanionPages`。
3. 新增调度器单元测试；`cooked-asset-worker` 合同测试的 render 读取断言从两个 range 改为一个合并 range。

结果（SSE 4，`.local/zorah-coalesce-20261121/`）：

| 指标 | 第四轮 | 第五轮 |
| --- | --- | --- |
| 冷启动收敛 / 90% | 38 s / 33 s | **34 s / 25 s** |
| 近景：HTTP 请求（逻辑区间 → 实际） | 2263 | 3207 → **1711** |
| 近景：实际拉取 / 有用字节 | 389 / 377 MiB（+3%） | 483 / 394 MiB（**+23%**） |
| 近景 / 转向 / 行走后收敛 | 8 / 7 / 6 s | 8 / 6 / 8 s |
| 运动 12 s：上传 / > 33 ms 帧 / 帧间隔 p50 | 847 MiB / 62 / 18.6 ms | 980 MiB / **148** / **29.1 ms** ❌ |

结论：

- **请求数不是近景收敛的约束项**。请求减少 47%，近景仍 8 s。两轮数据里近景的实际拉取速率都只有 32–41 MiB/s，与浏览器侧实测吻合：`.local/iobench-plain.mjs` 在 Chrome 内对 Vite dev server 做并发 range 读取，128 KiB 并发 6 约 50–60 MB/s，并发越高越低；单个 4 MiB 请求可到 270 MB/s，而 Node 直连同一服务器 360 MB/s。约束是"浏览器 ↔ dev server 在并发小请求下的字节吞吐"，合并后 23% 的空洞反而多拉了字节。
- **运动帧率退步是流式量带来的 GPU 成本**：运动中上传量 735 → 847 → 980 MiB 时，> 33 ms 帧 50 → 62 → 148，GPU 间隔 p50 17.3 → 18.1 → 29.6 ms，单调相关。
- 另：一次全新 profile 的普通 Chrome 首次测到只有 36–49 次/秒，重复测试为 680–1480 次/秒，是首次启动期间的干扰，不是启动参数差异（逐个参数对比过）。

## 待处理（第五轮后）

- 运动中上传按帧 GPU 余量限流（发布页数 / 字节按上一帧 GPU 间隔调整），先把运动帧率恢复到第二轮水平。
- 近景收敛要么减少要拉的字节（先补到中等精度的两档加载；合并空洞上限收回到 64 KiB / 12.5%），要么提高浏览器侧吞吐（测试用更快的静态服务器、或少量大请求）。

## 待处理（第一轮时记录，运动长帧一项已由第二轮处理）

- **运动长帧变多（4 → 13）**：运动时 CPU 中位数降到 2 ms，但离开包络那一帧要同步重证 19067 个实例并重建脏页，成本集中到单帧。候选：用缓存的实例世界 AABB 做更便宜的平面测试；或按运动方向放大包络、降低离开频率。需要先用逐帧 CPU 计时确认长帧确实来自重证，而不是放宽限流后单帧上传/发布变多。
- **运动时 traversal GPU +2 ms**：包络更宽，更多边缘实例进入 GPU 遍历。可考虑 2 m / 6° 的取值，或按包络内的真实相机在 GPU 上精确剔除。
- **冷启动 53 s 仍高于目标**：主线程大头仍是 `geometryTraversalPlan`（6.4 s）、`AssetWorkerPool`（4.5 s）、`OegPackV6.read`（3.0 s）。世界修订时复用上一次执行的计划页（设计 A.3）还没做。
- **测试脚本的不确定性**：“近景细节”预设在两次运行中朝向不同（位置相同，viewProjection 不同），行走站点终点也不同，这两站不能跨运行比较；只有概览/回概览是同一视图。
- 设计文档中 C3（池容量按设备）已删除：4 GiB 是页地址 ABI（2 位 bank + 30 位偏移）的上限。

## 第六轮：读取移出主线程与 Worker 每页成本（2026-11-22）

先排除缓存锁：`.local/iobench-transport.mjs` 在 Chrome 内对 dev server 与一个最简 Node range 服务器，比较 `cache: "no-store"` 与默认、同文件与分散文件、并发 6 与 16，结果无差别，假设不成立。引擎补细节期间同时探测：同一已缓存 256 KiB range，主线程 fetch p50 10.8 / p95 146 ms，专用 Worker 3.6 / 30 ms；服务器单次读盘 p50 0.2 ms。约束是主线程忙时 fetch 的派发与读 body。

改动：

1. **读取移出主线程**：新增 `RangeIoTransport` 与 `assets/workers/range-io-worker.ts`。页面里 `HttpRangeReadablePackV6.read` 交给 2 个 IO Worker 完成 fetch、响应校验（206、Content-Range、identity、长度，与调用线程路径一致）和读 body，错误按原类型重抛；Node 与测试仍走调用线程，`RangeIoTransport.configure(false)` 可关闭。
2. **Worker 校验**：`prepareProductResidentAttributes` 把 meshlet / group / query 三套包围盒合成每轴一个区间，位置用 Float32Array、三角索引用 Uint8Array 读（原来每个分量一次 DataView 调用）；`validateDecodedPage` 只扫本页的组区间（原来扫到 Product 末尾）。接受与拒绝的条件不变（NaN 界原来就不拒绝任何坐标）。属性校验每页 4.2 → 约 3 ms。
3. **运动中按 GPU 余量发布**：`GeometryPageStreamingRuntime` 记录每帧发布页数，按提交完成间隔调整运动批次：带发布的帧超过 max(60 Hz × 1.1, 无发布帧节奏 × 1.1) 时减半（最小 1/8），预算内每帧回升 1/8。`preparePublication` 增加 frameIndex 参数。
4. **指标**：scheduler `pendingCoarse`（误差 ≥ 2 倍目标的当前视角待加载页）；residency `retiredNeverUsedPages` / `residentNeverUsedPages`；Worker 结果带分段 `phaseMs`；dev server `/__dev-io-stats`（每次 range 读盘耗时）。`stage-timing.mjs` 增加中等精度时间、加载进度分位、Worker 分段、服务器读盘、主线程延迟、主线程 / Worker fetch 对照和 range IO 计数，支持 `ZORAH_QUERY` / `ZORAH_RELOAD`。
5. **可选 OPFS 区间缓存**（`?rangeCache=opfs`，默认关）：⚠ 开启后页面 180 s 内未开始渲染，原因未查，当前不可用。
6. **试过并撤回**：细化预取 2 层 / 8 页 → 3 层 / 16 页，近景 6.4 → 6.8 s，无收益。

近景单站（`stage-timing.mjs`，SSE 4）：

| 指标 | 第五轮 | 读取移出前 | 第六轮 | 第六轮，C 盘首次读 |
| --- | --- | --- | --- | --- |
| 目录 | `zorah-coalesce-20261121/stage` | `zorah-phase-20261121d` | `zorah-rangeio-20261122b` | `zorah-cdrive-20261122` |
| 冷启动 / 近景判定收敛 | 35.0 / 8.0 s | 34.0 / 8.1 s | 30.6 / 6.4 s | 31.9 / 6.7 s |
| 近景中等精度 / 待加载归零 | — | 6.2 / — s | 4.5 / 4.5 s | 5.9 / 4.5 s |
| 页数 / 上传 | 2992 / 468 MiB | 3115 / 502 MiB | 3130 / 492 MiB | 3032 / 473 MiB |
| 补细节期间帧率 | 49.4 | 42.6 | 51.3 | 56.7 |
| 单批读取 p50 / p95 | 122 / 284 ms | 136 / 338 ms | 95 / 237 ms | 104 / 255 ms |
| 主线程延迟 p95 | — | 35.5 ms | 16.5 ms | — |

结论：

- 满速段约 750 页/秒，cooked Worker 同时约 8 个在忙（池 12 个），排队约 0.5。每页 Worker 时间约 10 ms：属性校验 3.0–3.6、绘制准备 1.5–1.9、zstd 与编码块 SHA-256/CRC 约 1.0、页校验与解码哈希约 0.45，另有约 3 ms 未计入分段（任务总耗时 31–34 s，分段合计 23–25 s）。这是当前上限。
- C 盘首次读服务器单次 p50 0.6 ms，与 D 盘缓存热时相同量级；改用 NVMe 后磁盘不是约束项。
- 待加载归零到判定收敛还有约 2 s，主要是 `view-settled` 确认与脚本的连续采样，不是加载。
- 常驻页中约 15% 从未被遍历使用（约 2700 / 18300）。

测试：engine / examples / validation 类型检查与文档检查（`check:quick`）通过；验证注册表通过；相关 23 个 Node 测试文件无新增失败。新增 4 个文件已按 Prettier 格式化、style-guard 0 条；修改的已有文件 style-guard 条数不高于 HEAD（这些文件在 HEAD 上本来就不是 Prettier 格式，未整体重排）。台账新增一条：`geometry-product-workload` 的文件级条目以本机路径为键（工具按绝对路径记录文件级失败，原条目是另一份 checkout 的路径），两条都保留。台账里 14 条 `env:native-cooker-temp` 在本机已通过，但它们是另一台机器的环境失败，未删除。全量 `test:node` 与 GPU oracle 未跑。

## 待处理（第六轮后）

按收益排序：

1. 查清 Worker 每页未计入的约 3 ms（消息传递、小数组拷贝、GC），做不改格式、不改语义的提速。
2. 决定属性校验是否改为信任 cook 期的发布校验（内容已经 SHA-256 身份验证）；需要明确决策。
3. GPU 空窗口：窗口内 dispatch 改为间接、空窗口写 0 个工作组（设计 B）；概览 packet 仍占整帧约 42%，28 个窗口中 3 个有活。
4. 两档加载：先补到 2 倍误差再补满。
5. 冷启动重新归因（30 s 的构成本轮未拆）。
6. 绘制准备（法线锥、provoking 拓扑）移到 cook 期，要改产品格式。
7. 修 OPFS 区间缓存。
8. `test-node.mjs` 文件级失败以绝对路径为键，跨 checkout 会误报，应改为相对路径。

## 第七轮：cooked Worker 每页成本与读取并发（2026-11-22）

全部在 C 盘 release（5177）上用 `stage-timing.mjs` 测近景单站。每一步改完测一次，单次测量。

| 步骤 | 目录 | 冷启动 | 中等精度 / 加载 90% / 判定收敛 | 页 / 上传 | 帧率 | Worker 每页 | 单批读取 p50 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 第六轮 | `zorah-cdrive-20261122` | 31.9 s | 5.9 / 4.5 / 6.7 s | 3032 / 473 MiB | 56.7 | 7.85 ms | 104 ms |
| ① 绘制准备按需 + 属性校验信任 cook | `zorah-cpu-20261122` | 30.2 s | 4.5 / 4.2 / 6.1 s | 3082 / 483 MiB | 56.4 | 5.50 ms | 96 ms |
| ② 读取槽 64 + Worker 流水线 + meshlet 字段直读 | `zorah-abc-20261122` | 30.2 s | 4.3 / 4.1 / 6.5 s | 3279 / 546 MiB | 51.9 | 5.13 ms | 166 ms |
| ③ 描述缓存按短缺回收（+ 绑定，已撤回） | `zorah-d-20261122` | 29.7 s | 4.5 / 3.7 / 5.6 s | 3321 / 550 MiB | 54.3 | 5.00 ms | 162 ms |
| ④ 主线程转发派生索引 | `zorah-e-20261122` | 29.3 s | 4.4 / 3.8 / 5.7 s | 3330 / 560 MiB | 49.1 | **2.18 ms** | 161 ms |

改动：

1. **绘制准备按需**：本机 RTX 2060 支持 `primitive-index`，常驻堆从不上传 provoking 拓扑，但 Worker 每页都生成。渲染器建设备时向 `CookedAssetPreparation` 声明是否需要（任一设备需要就一直生成）；`ResidentClusterPage.provoking` 标明变体，常驻端拿到缺拓扑的页会补算，堆分配时显式报错。绘制准备每页 2.08 → 0.61 ms（只剩法线锥）。
2. **属性校验信任 cook**：去掉逐顶点的坐标与 UV 检查、重复的三角索引检查。依据：运行时字节先过编码块 SHA-256 对产品目录的身份校验，这些字节在 cook 写完后由 `ValidateOegPackV4File(path, true)` 完整验过（索引 < 顶点数、坐标有限且在 meshlet / group / query 包围盒内）；UV 在 cook 转 half-float 时遇非有限值即失败。索引检查保留在 `validateDecodedPage`。布局、偏移、query 图一致性与包围盒有限性照旧。
3. **读取槽 32 → 64**（scheduler 与 cooked range 通道）；**Worker 流水线**：`AssetWorkerPool.pipelineDepth`，几何批次标 `pipelined` 后可排在同一 Worker 的在跑批次后面，Worker 端按到达顺序串行处理；**meshlet 字段直读**：属性循环不再为每个 meshlet 建对象和包围盒数组。
4. **描述缓存回收**：只有等额度的任务真正缺 `total` 时才回收 Worker 描述，且只回收短缺量、按最久未用顺序（`CookedAssetCredit.totalShortfall`、`releaseIdleRegistrations(bytes)`）。原来只要有任务在等（哪怕等的是 encoded / ready）就把描述清到 0。
5. **转发派生索引**（`GeometryForwardedIndices`）：注册描述时附上元数据 Worker 已算好的 control index 与 workload，几何 Worker 做域检查后直接导入。原来每次重发描述都是新对象、缓存失效，每页约 2.7 ms 在重扫整个产品（近景一站约 1100 次重发，平均每个任务约 2 份描述）。
6. 几何 Worker 协议 13 → 16（14 已被启动索引协议占用，Worker 按版本号分发）；CRC32 改为下标循环；Worker 结果带跨线程时间戳与分段 `phaseMs`。
7. **撤回**：Worker 与产品绑定（优先把任务发给已持有描述的 Worker）。一个任务通常含 2 个产品、每个 Worker 描述缓存约 14.7 MiB，580 个任务只命中 26 次。

结论（第七轮后，按 `zorah-e-20261122` 推算）：

- 近景 5.7 s 分四段：0–0.2 s 等首轮缺页回读；0.2–3.2 s 满速，64 个读取槽全满，约 1000 页/秒；3.2–4.5 s 收尾，读取逐渐清空、粗页仍在逐层出现；4.5–5.7 s 待加载已为 0，是判定条件的确认时间。
- 满速段每批约 161 ms ≈ HTTP range 约 80 ms（平均 40 个在途、约 486 次/秒、每个约 339 KiB，约 161 MiB/s）+ 等额度约 45 ms（`total` 用到 94%，约 14 个等待）+ Worker 排队、计算（约 12 ms）与回主线程（约 26 ms）约 40 ms。字节吞吐与第六轮 Chrome 内基准（1 MiB × 6 并发约 100–126 MB/s，并发越高越慢）一致：dev server 是 HTTP/1.1，Chrome 对同一来源最多 6 个连接。再加读取槽只会延长排队。
- 额度 352 MiB 中约 210 MiB 被在读任务按“拉取 ×3 + 解码 ×3”预留，约 121 MiB 是已解码未暂存的页（约 360 页，按常驻速率约 400 ms 后才暂存）。
- 收尾段是逐层往返：粗页要等上一层到达后 GPU 才报出，每层约 0.6 s，其中解码后到暂存约 400 ms 最大。第六轮闭合数据里每帧上传额度每秒耗尽 13–31 次、自适应限流改了 797 次预算，推断是暂存慢的原因，第七轮未逐帧记录。
- cooked Worker 处理能力约 5400 页/秒，只用了约五分之一。

测试：engine / examples / validation 类型检查与文档检查（`check:quick`）通过；验证注册表通过；相关 30 个 Node 测试文件无新增失败，新增 `asset-worker-pool-pipeline`（6 例）、`asset-worker-pool-reclaim`（3 例）、`geometry-forwarded-indices`（2 例）。契约变化改了 2 处测试：`cooked-asset-worker` 的数值损坏用例从顶点坐标改为 group 头包围盒（运行时报 non-finite metadata）；`geometry-product-workload` 去掉 NaN 坐标与无效 UV 的拒绝断言（该文件在 HEAD 上仍因导入已删除的导出而加载失败）。新增文件已 Prettier 格式化、style-guard 0 条，修改的已有文件 style-guard 条数不高于 HEAD。全量 `test:node`、GPU oracle 与闭合流程未跑。

决策：

- 运行时不再复查顶点值，信任 cook 期 `ValidateOegPackV4File` 加运行时内容身份校验。
- 几何 Worker 信任主线程转发的派生索引（来自元数据 Worker、同一描述字节），只做域检查。
- Worker 流水线（pipelineDepth 2）保留：有单测，但这个场景几乎没触发（580 个任务中 4–16 个排在后面），无可见收益。
- 读取槽 64 保留：在当前传输上限下既不提速也不明显变慢，额度等待增加。

## 第八轮：读取顺序、合并空洞与本地传输（2026-11-22）

全部在 C 盘 release 上测。页面始终由 Vite（5177）提供；B 项用 `?assets=<origin>` 让 release 改从 `examples/lib/fast-asset-server.mjs`（5178）读。近景单站，单次测量。

| 步骤 | 目录 | 冷启动 | 中等精度 / 待加载归零 / 判定收敛 | 加载 90% | HTTP 请求 / 拉取 | 高优先读取 / 其余读取均值 | 帧率 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 第七轮 | `zorah-e-20261122` | 29.3 s | 4.4 / — / 5.7 s | 3.8 s | — / 560 MiB 上传 | — | 49.1 |
| ① 空洞上限 + 粗页 2 倍分档 | `zorah-b1-20261122` | 31.2 s | 3.9 / 5.3 / 6.1 s | 4.2 s | 2550 / 494 MiB | 670 次，189 / 186 ms | 49.7 |
| ② 8 倍分档 + fetch 优先级（Vite） | `zorah-a1-20261122` | 30.8 s | 4.3 / 4.3 / **5.4 s** | 4.0 s | 2479 / 451 MiB | 496 次，156 / 171 ms | 51.2 |
| ③ = ②，release 走独立服务器 HTTP/1.1 | `zorah-b2-fast-20261122` | 30.1 s | 4.4 / 4.9 / 5.8 s | 4.1 s | 2522 / 458 MiB | 495 次，160 / 165 ms | 50.9 |
| ④ = ②，独立服务器 HTTP/2 | `zorah-b3h2b-20261122` | 30.8 s | 4.9 / 5.4 / 6.2 s | 4.3 s | 2529 / 464 MiB | 485 次，168 / 193 ms | 45.6 |

改动：

1. **合并空洞上限**（保留）：几何读取合并时空洞 ≤ 64 KiB、空洞字节 ≤ 有用字节的 1/8（原为 1 MiB、1 倍）；局部性伴随页窗口 1 MiB → 64 KiB。近景多拉字节约 25% → 2.5%，拉取 494 → 451 MiB（−9%），本地时间没有变化。新增 `geometryLogicalBytes` 计数。
2. **粗页分档改为 8 倍误差**：当前视角缺页且误差 ≥ 8 倍目标（DAG 祖先 priority 0xffff 总在内）单独成批、走最高档。2 倍时近景 54% 的读取都算“粗页”，分档没有意义；8 倍时约 38%。
3. **fetch 优先级**：`rangeFetchPriority(urgency)`，最高档为 `"high"`，其余为 `"low"`（Chrome 里 `fetch()` 默认就是 High，所以要让粗页排前面，只能把其余降为 Low）。经 `HttpRangeReadablePackV6.read(..., fetchPriority)` 传到 range IO Worker 的 `fetch`；`AssetRangeScheduler` 启动需求与最高档请求保持 High。
4. **独立资产服务器**（开发工具）：`examples/lib/fast-asset-server.mjs`，与 Zorah Vite 插件同样的路由，带 CORS / CORP，路径拒绝 `..`、点开头段、反斜杠和冒号；`--h2` 走 TLS + HTTP/2（证书复用 `dev-https.mjs`）。Node HTTP/2 默认每会话 10 MB 内存，几十个并发 1 MiB 响应会超限、会话被重置（Chrome 报 `ERR_HTTP2_PROTOCOL_ERROR`），已调到 1 GiB 并放大流控窗口。示例加 `?assets=<origin>`；`run.mjs` / `motion-frames.mjs` / `return-check.mjs` 读 `ZORAH_QUERY`，`stage-timing.mjs` 的服务端统计和传输对照也跟着走。
5. `stage-timing` 新增“待加载归零”（`pendingZeroSeconds`）、传输（拉取 / 有用 / 多拉比例 / HTTP 请求数）与等待分段（读取、高优先 / 其余读取均值、校验→暂存、暂存→发布）。

结论：

- **本地上限在浏览器内每个请求的开销，不在服务器**：Vite、独立服务器 HTTP/1.1、HTTP/2 三种下，单批读取 p50 都是 145–156 ms，满速段约 600 次/秒、约 110 MiB/s，按 Little 定律每个请求约 80 ms；服务端读文件 p50 0.2 ms、p95 0.6 ms。HTTP/2 去掉了 6 连接限制也没有变快，所以第七轮“受 HTTP/1.1 6 连接限制”的判断不对。之前测到的“最简 Node 服务器比 Vite 快 30–65%”是在 Chrome 里单独回放请求，不是和引擎一起跑。
- **fetch 优先级几乎没有作用**：高优先读取只比其余快约 15 ms（156 vs 171 ms）。中等精度没有提前（4.3 s，第七轮 4.4 s），待加载归零 5.3 → 4.3 s、判定收敛 5.7 → 5.4 s，在单次测量的波动范围内（约 ±0.5 s）。
- 少拉的字节在本地看不出时间收益，因为本地不受带宽限制；真实网络大多受带宽限制，所以保留空洞上限。

### 闭合（C 盘 release，`.local/zorah-closure3-20261122/`）

| 指标 | 第六轮（D 盘 release） | 第八轮（C 盘 release） |
| --- | --- | --- |
| 冷启动概览收敛（6 站） | 29.8 s | 35.4 s |
| 近景 / 转向 / 行走 / 回概览后收敛 | 6.5 / 6.3 / 5.3 / 6.3 s | **5.3 / 5.6 / 4.2 / 5.2 s** |
| 运动 12 s：> 33 ms 帧 | 57 | 95 |
| 运动帧间隔 p50 / p95 / 最长 | 21.2 / 40.8 / 86 ms | 23.8 / 54.3 / 282 ms |
| 概览稳态 GPU（首次 / 返回） | 13.1 / 13.3 ms | 13.0 / 13.9 ms |

回原机位：两次都 view-settled，选中 cluster 207174 / 207211（第六轮 207178 / 207210）。三个脚本都通过。冷启动用 `motion-frames` 的加载时间比更稳：同一 C 盘 release 上第六轮引擎 34.3 s、第七轮 31.2 s、第八轮 33.5 s，看不出退化。

运动变差要先排除 release 不同的影响，所以在 C 盘 release 上单独跑 `motion-frames`（每项一次）：

| 引擎 | 目录 | > 33 ms 帧 | 间隔 p50 / p95 / 最长 | GPU 间隔 p50 / p95 | 运动中读取 p50 |
| --- | --- | --- | --- | --- | --- |
| 第六轮（`8fea3e98`） | `zorah-frames-r6c-20261122` | 74 | 22.9 / 43.1 / 113 ms | 22.4 / 46.9 ms | 256 ms |
| 第七轮（HEAD `04d7564d`） | `zorah-frames-head-20261122` | 85 | 22.6 / 48.5 / 322 ms | 22.8 / 51.8 ms | 371 ms |
| 第八轮 | `zorah-closure3-20261122/frames` | 95 | 23.8 / 54.3 / 282 ms | 24.0 / 53.9 ms | 554 ms |
| 第八轮，全部 fetch 为 High | `zorah-frames-allhigh-20261122` | 80 | 22.5 / 48.6 / 268 ms | 22.7 / 52.8 ms | 534 ms |
| 第八轮，读取槽 32 | `zorah-frames-slots32-20261122` | 127 | 27.9 / 58.1 / 85 ms | 28.1 / 54.9 ms | 89 ms |

- 同一 release 上第六轮也只有 74 个（第六轮记录的 57 是 D 盘 release），所以“148 → 57”的大部分仍在。
- 第六 → 七 → 八轮有变差的趋势（74 → 85 → 95），但同一代码换个配置就在 80–127 之间跳，单次测量分不出来。
- 比较一致的信号：一次 270–320 ms 的长帧只在读取槽 64 的运行里出现（第七轮、第八轮、全 High），读取槽 32 的两次最长只有 85 / 113 ms。读取槽 32 的 > 33 ms 帧反而最多，所以不是简单的“槽多就卡”。
- GPU 间隔 p50 在所有 C 盘运行里都约 22–28 ms，> 33 ms 帧多数是 GPU 帧超预算，和第六轮的判断一致。

测试：engine / examples / validation 类型检查与文档检查（`check:quick`）通过；验证注册表通过；引用改动模块的 33 个 Node 测试文件 173 过、48 失败（均为已知，新增 0）。`geometry-page-scheduler` 用例改为 8 倍阈值（4 倍误差的页与普通页同批）。新增文件已 Prettier 格式化；修改的已有文件 style-guard 条数不高于 HEAD。独立服务器手工验证：range 字节与文件一致，CORS / CORP 头齐全，`..`、`%2e%2e`、反斜杠、盘符路径均 403。全量 `test:node` 与 GPU oracle 未跑。

决策：

- 保留空洞上限（64 KiB、1/8）：本地无时间收益，字节少约 9–18%，面向真实网络。
- 粗页分档保留，阈值改为 8 倍；fetch 优先级保留（成本小，真实网络上同一连接排队时更可能有用），但本地无可测收益。
- 独立资产服务器只作开发和测量工具，不作为默认：本地没有收益，主要用处是排除服务器因素、以后做带宽受限测试。

## 待处理（第八轮后）

按收益排序：

1. **每请求开销**：本地上限是浏览器内约 600 请求/秒。方向是更少更大的请求（单个 4 MiB 约 270 MB/s）：按页的物理相邻关系在 cook 期排布，让一批页落在一段连续字节里，而不是放宽合并空洞。也要拆清楚这 ~80 ms 里 IO Worker 排队、Chrome 网络服务和回传各占多少。
2. **运动帧**：同一 release 上多跑几次 `motion-frames`，确认第七轮起是否真有退化；查 270–320 ms 长帧（只出现在读取槽 64 时）是哪一帧的哪段工作。
3. 解码后到暂存约 400 ms：逐帧记录上传额度耗尽与限流。
4. 少拉字节：两档加载（先补到 2 倍误差）；常驻页约 15% 从未被使用。真实网络上有效。
5. GPU 空窗口（设计 B）；冷启动重新归因；修 OPFS 区间缓存；`test-node.mjs` 文件级失败改用相对路径作键。
6. 法线锥移到 cook 期（剩约 0.6 ms/页，优先级低）。

## 第九轮：全量密林收敛（2026-11-27 开卡）

授权：用户 2026-11-27 批准。目标是全量密林（约 207 万放置，`dense-forest`）固定机位到达 `view-settled`，pending 归零，稳定帧不新增回读和提交，Zorah 闭合流程不回退。时限目标暂定 ≤60 s，按归因结果定稿。

### 归因（`.local/validation/stream-attr-20261127/`，600 s diagnose，未改生产源码）

- **主因是 GPU 帧太慢，而且阴影几何占大头。** 全量每完成一帧要 5–10 s，120k 要 1.9–2.2 s。光视图每帧访问 1,250 万节点，选中 850 万–1,250 万簇、8.5 亿–13 亿顶点；120k 光视图选中 155 万簇，主视图只有 18 万。帧时间之比与光视图选中量之比基本一致。这一条是推断，因为没有开分 pass 时间戳。
- **放大环节**：VSM 积压约 2,500 个脏页，每帧只处理 64 页，`vsmValid` 全程为 false。流送发布的成本调节用 `dirty/selected`，`costScale` 被压到下限 0.125（`GeometryPageStreamingRuntime.ts:1422–1435`），每次只发布 2–7 页。staging 满在 16 MiB，读取实际停摆。每次发布还会重置 refinement epoch，全量 112 帧里重置了 108 次。
- **已排除**：场景发布（194/194 个模型、32 个 Cell 全部激活）、读取与 Worker（都空闲）、驻留预算（回收 0、分配失败 0）、纹理待加载（0，但 `texturesFull` 仍为 false，原因未查清）。
- **源码线索（lead 核对）**：`ShadowGeometryWork.encode` 用所有 clip 级里最细的 texel 世界尺寸作为整个光视图的 `verticalWorldSize`（`ShadowGeometryWork.ts:140–143`），正交投影误差公式与位置无关（`hierarchy_lod.ts:93–95`）。所以只落在粗 clip 里的远处投射者，也按最细 clip 的精度选 LOD。这很可能是光视图选中量比主视图大约 8 倍的结构性原因。

### 修复顺序

1. **光视图 LOD 按覆盖它的 clip 级分别判误差**（View Geometry 光视图，`ShadowGeometryWork` 与选择 shader）：每个节点按其光空间包围体落入的最细 clip 级的 texel 计算投影误差，`shadowLodErrorTexels` 的语义不变。不改 VSM 页策略、VSM 公开设置或深度/键合同。
2. 视 1 的效果再决定：流送成本调节改用实测帧时间而不是脏页比；收敛 epoch 不再因每次发布而重置。两者都涉及 VSM 成本契约或公开收敛语义，按停问规则处理。
3. VSM 每帧脏页预算归 VSM owner，只记录。

### 修复 1 结果：光视图按选中页判 LOD（2026-11-27）

- **改动**：恢复 `hierarchyShadowLodWgsl()` 在 `view_geometry_selection.ts` 中的调用（提交 86350d9b 删掉了原有调用点）。阴影域（`orthographic.w`）节点按与包围体相交的、本批选中的最细页 texel 判误差；落在所有选中页外的回退到最粗 clip 的 coarse texel。`hierarchy_lod.ts` 的提前返回只在阴影域生效，主视图、透视和 capture 路径逐字节不变。删除 `ShadowGeometryWork.encode` 中已无读者的最细 texel `verticalWorldSize`。没有新增 ABI，clip 与页表沿用 `ShadowDirtyDomain`（`packVsmProjection`）。
- **性能**（`.local/validation/shadow-lod-20261127/`）：15k 失效窗口 GPU 合计 613.6 → 137.4 ms，峰值帧 264 → 81.5 ms，持续 4 → 3 帧，稳态 GPU 中位 6.27 → 5.99 ms，主视图逐帧选中簇不变。120k 首帧到 `view-settled` 从 257 s 降到 **29 s**。全量密林光视图选中簇中位只降了 12%，每完成帧 5.84 → 5.42 s，600 s 内仍不收敛。
- **阴影画质**：A/A 噪声底为 0。改前@0.25 对改后@0.25 在 pine-overlap、pine-offscreen、broadleaf-overlap 的全部 clip 级上差异为 0，排除漏页；改后结果对阈值不敏感（@1 与 @0.25 相同）。pine-overlap 改前@1 与其他各组都不同，改后@1 与改前@0.25 逐字节相同；pine-offscreen 改前@1 首次采集不可复现（重采 2.34%）。也就是说修复没有降低精度，偏离的是改前@1 这组基线本身，原因未查（可能是旧版选中量翻倍触及预算或队列），归入开放项。
- **测试**：`tsc --noEmit`、`check:quick`、Node 11/11（新增 `hierarchy-shadow-lod` 单测）、registry 15 项中 14 项 PASS（含 `vsm-n3` 新增的按 clip 级误差断言、`geometry-shadow-view`、`vsm-resident-raster`）。`vsm-bias` 失败（`unresolved call target 'vsm_sample_page'`），HEAD 上同样失败，与本改动无关，记为既有缺陷。
- **仍开放**：全量密林每帧仍访问约 1,230 万光视图节点（207 万实例各一个根种子），要靠光视图的实例级空间剔除；VSM 积压约 2,500 页、每帧只处理 64 页（VSM owner）；`costScale` 压在 0.125 下限、staging 背压，发布等待 p95 约 419 s。修复顺序第 2 条（成本调节与 epoch）按停问规则另行处理。

### 第九轮现状（2026-11-27）

修复 1 已提交（58826d58）；第九轮未闭合。全量密林仍不收敛，修复顺序第 2 条（VSM 自适应脏页预算、按帧时间的流送成本调节、发布不重置 epoch）已获用户授权但尚未实施，按用户决定暂停，作为 V1 的引擎前置单独排期，不阻塞植被 V0。
