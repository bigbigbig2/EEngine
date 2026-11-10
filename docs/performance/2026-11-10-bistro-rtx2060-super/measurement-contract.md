---
state: generated
---
# Bistro 性能审计：测量合同与源码接线

本合同对应 `72900bd58b233d0457e3a1146b39bec35761deae` 加本轮诊断改动。逐文件 SHA256、工作区状态与每次运行的环境以原始目录的 `source-fingerprint.json` 为准。源码是当前实现依据，历史 Dungeon 数据不合并到 Bistro 结果。

## 唯一正式输入

`examples/integrated/bistro-texture-compression`，`?performanceCapture=1`，完整 Cooked Release，无 fixture、Raw WebCook 或材质注入。该参数仅启用已有 DevTools 和有界采集预算，不改变渲染质量。正式 A/B 窗口不调用 setCamera、不改变 HZB、SSE、Admission 或效果。1920×1080、DPR 1、Render Scale 1；以 `resolutionEvidence().internal` 复核真实内部分辨率。

源码默认 Fast XeGTAO、Low-Rate SSSR、Stable-PCF VSM、FSR3、Jitter、HZB、固定曝光 5、Bloom 关闭。原始 frameScene 相机较远；完整场景对象的屏幕覆盖率低是原始输入事实，不通过改相机纠正。近景仅属于 C。

原脚本 `run-bistro-cost-map.mjs` / `capture.mjs` 会重设相机、HZB Recovery 和 Admission，并存在旧 Geometry ABI 访问，不能作为默认主基线入口。本轮另加同目录的采集 host，直接复用既有 DevTools，而非另建计时/帧存储系统。

## 当前生产与诊断链路

```mermaid
flowchart TD
  A[Bistro RAF / Ready callback] --> B[Controls update]
  B --> C[RendererCore.render / admission]
  C --> D[ScenePublication / World / View prepare]
  D --> E[FrameProgram + cached lowering]
  E --> F[FrameGraph.execute / per-pass CPU encode]
  F --> G[GPUCommandContext.finish]
  G --> H[One queue submit: main command + admitted trailers]
  H --> I[Existing completion promise / retirement]
  F --> V[ViewGeometryExecution select / indexed packets / HZB recovery]
  V --> N[NativeExecutionBins + NativeSurface]
  F --> S[VSM demand / allocate / ShadowGeometryWork / chunk raster]
  S --> N
  F --> AO[XeGTAO fixed-rate]
  AO --> N
  N --> SSR[SSSR base + coat]
  SSR --> T[Environment resolve / Temporal / FSR3 / Present encode]
  F -. opt-in .-> DT[RendererInstrumentation + FrameIdentity]
  DT --> Q[GpuTimingRuntime / existing query ring]
  DT --> R[GpuMetricReadback / bounded delayed ring]
  Q --> ST[DevToolsRuntime / canonical Capture Schema]
  R --> ST
  ST --> X[FrameQueries union + TraceExport]
```

`HierarchicalWorkGenerator` 等旧文件名不代表当前生产 owner。当前 Geometry 是 G5 resident descriptor / compact refs / indexed packet raster，最终 Visibility 为 rg32uint。NativeSurface 从 resident identity 恢复几何，已有 8×8 Single-Primitive Broadcast。

## 时间域与统计

| 数据 | 时钟 / 定义 | 不可解释为 |
|---|---|---|
| Attempt | 每次真实 renderer.render 调用，记录进入/退出、前后 frame index、deferral、pose | 成功提交帧 |
| renderSync | `performance.now()` 同步调用墙钟差 | 线程 CPU busy 的精确周期数 |
| CPU scope | 既有 Scene/View/Graph/Pass scope；新增 finish、submit scope | 可全部相加的互斥 CPU 时间 |
| Queue submit | 同步 API 调用、提交时点与调用间隔 | GPU 开始/结束/显示时间 |
| Completion latency | 已有 gpuDone promise 回调观察时间 − submit 时点 | GPU 执行时长或显示延迟 |
| GPU command span | scope 227 同一 GPU clock 的原始 timestamp 差 | 屏幕帧间隔、整个 queue 的所有工作 |
| Production union | 同 GPU clock 的 production interval 并集 | 所有 Pass duration 之和 |
| Overlap | production scope sum − union | 已确认并行 GPU 执行 |
| Unattributed | command span − production union，完整性前提成立时 | 最近某 shader 的额外指令成本 |
| Presented FPS | 无可靠显示 timestamp，记录 null / unknown | Submitted FPS |

GPU 的整数 ns 保留为字符串。CPU/GPU 不做时钟校准，不画跨域同步因果箭头。GPU stage 分解用端点扫描生成互不重叠区间；跨 stage 重叠单列，未覆盖区域不擅自分类。`FrameQueries` 已有 union，本轮补充反向 interval 拒绝和单元检查。

command markers 覆盖 main encoder 中的 Copy/Clear 与 Pass，但不覆盖 `queue.writeBuffer` 隐式工作、起点之前的命令、终点之后的 query resolve/copy、同次 submit 的 transaction trailers 或 compositor。故保存 pendingTransactions 与未归因时间，不能声称覆盖整台 GPU。

P50/P90/P95/P99 使用 nearest-rank，Mean/Max/n/invalid 同时保存。不同来源时间不相加。GPU 配对仅用 session/deviceEpoch/attemptSerial，Capture drain 中的额外 host 帧不混入 canonical GPU 样本。Live 只留最近 32 个 GPU frame，显式标为 retainedOnly，不用于完整窗口 GPU 分位数。

## 工作量与观察者成本

新增 `surface-audit` 指标注册进现有统一 catalog。只在显式 workload 窗口创建一个小统计 buffer、一个 census pipeline 和 3 槽既有 readback ring。每 8×8 tile 由一个 lane 做有界精确比较，global atomic 按 tile/bin 发生；它是有意较重的离线诊断，不作为普通成本。

- 精确全屏 tile active histogram、唯一完整 visibility primitive key 分桶、bin pixel/tile 覆盖。
- broadcast 与 mixed bin-tile、按生产广播规则推导的 recovery 次数。不是硬件 vertex invocation、全局唯一 primitive 或 shader 指令计数。
- SSSR 两 lobe 的 count/indirect args 在下一次清零前，同一 encoder 内复制到诊断 buffer。
- 当前 Geometry completion 的 80 字节控制头；低/高 carry 按 `ViewGeometryAbi` 组合。count 是最后一个 window，selected/visited/emitted 等累计字段依其生产语义解释。
- 每帧 census 有效像素必须等于既有 Visibility reducer；bin pixels 总和等于有效像素，active histogram 总和等于 ceil(W/8)×ceil(H/8)。失败即停止，不补零。

正常窗口不编码 census/visibility reducer/readback，也不创建该 shader 的生产 variant。统计工作追加到既有 frame encoder，沿 FrameHandle 绑定 submit/abort，读回延迟有界，无独立 submit。整个诊断会话结束先 drain/destroy counters，再 release scene / renderer；最终账本在 destroy **之后**读取。

Normal/Live/Capture 交错；最小 control 不启动逐帧 host 探针，比较可观察的调度开销。计数窗口独立。工具自身的 ring、JSON 导出、retention、compile/prepare 变化均保留。DevTools 面板保持默认关闭，仅保留默认 launcher；本轮不将打开 UI 后的成本混入基线。

## 矩阵与边界

| 组 | 输入 / 窗口 | 用途 |
|---|---|---|
| A | 至少 120 成功帧预热，3 轮 minimal control 12s、normal 12s、live 10s、normal 12s、128 帧 capture | 默认主基线与观察者成本 |
| A workload | 原始相机，3×8 完整帧 | 无效 tile / geometry / reflection 计数 |
| B | 原始相机普通 60s | 时钟、提交、驻留、资源增长、long task |
| C | 原始/近/远/平移/旋转/快转停/离开返回/重访；确定性成功帧轨迹，保存每 attempt pose | 辅助工作量压力，不能当默认成绩 |
| D | 审查后明确的 shader slices，独立运行 | 差值含 DCE/liveness/cache/occupancy 耦合，不是源码指令精确耗时 |
| E | 原始相机 1080p/900p/720p，分别 normal/capture/workload | 探索像素项、固定项和几何项，不是降质量优化 |

Capture 容量以真实 reservation 合同为准。Timestamp 128 帧独立窗口，计数重型窗口必要时分 64+64 帧，不能把部分窗称为完整 128 帧。分窗轨迹延续同一原点，以采样窗口内成功提交的步骤推进，导出空档暂停而不跳过路径。动态时间与计数来自分别重复轨迹，不能做伪造的逐帧同次运行配对。

显式采集预算为 128 Capture frame、32 Live frame、每帧 512 span/512 metric、256 job/512 observation、512MiB JSON 上限。Timestamp-only 声明 128 metric 上限，计数窗口每窗最多 64 帧。`capacities.budgetBytes` 是 Store 驻留分配估计，不能代替配置的 JSON 上限。Capture 开始前冷回收未被 frame 引用的旧成功 Job / 旧 Observation tail；保留最新 owner facts、失败/取消/活动 Job 与其父链。Capture 开始后继续固定目录，满则真实记录丢失并使正式 runner 失败，不在窗口中偷删当前证据。

没有硬件性能 counter 时，register spill、occupancy、cache miss、DRAM 利用率均 unknown。nvidia-smi 的 utilization/memory utilization 不等于 shader occupancy 或 DRAM GB/s。默认 Chrome 的 timestamp 量化会限制短 Pass 推断；本轮不为增加精度启用可能改变协商能力的 unsafe/developer features。

## 本地实现与复用映射

本轮无生产算法移植。计时、帧身份、异步读回、Capture/Trace 直接复用本仓库 HEAD 的 `RendererInstrumentation`、`GpuTimingRuntime`、`GPUFrameTimingRing`、`GpuMetricReadback`、`DevToolsRuntime`、`FrameQueries`、`TraceExport`。新增代码是诊断 glue、精确有限 Tile census 与冷查询分析。Geometry layout 以 `ViewGeometryAbi`、SSSR count 以 `SssrRuntime`、material bin 以 `GpuNativeMaterialPublication` 为唯一依据，不套用旧 ABI。

未伪称采用外部硬件 profiler 或第三方渲染算法。现有 SSSR/XeGTAO/FSR3 的来源核与选定 profile 保持完整；本轮只观测生产链。CPU 单独 sampling profile 是另一个工具窗口，其耗时不纳入普通基线。
