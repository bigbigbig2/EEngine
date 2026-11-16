---
id: eengine-final-architecture-reconstruction-execution-plan-2026-11
state: history
verifies:
  files:
    - docs/design/eengine-final-architecture-reconstruction-design-2026-11.md
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/GpuFrameInstanceAbi.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/rayquery/WorldRayScene.ts
    - engine/src/render/environment/WeatherEndpoints.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/tests
    - tools/gpu-oracle/registry.mjs
    - validation
---
# EEngine 最终架构重构分阶段执行计划（2026-11）

> **2026-11-16 最终裁决：Phase 1 已终止，恢复稳定生产链；Phase 2～7及后续重构全部停止推进。** 本文保留失败与实验记录，转`history`，不再授权执行后文步骤。最终恢复事实见[终止与恢复](#phase1-terminated-restoration)；后文“暂停”“尚待恢复”和目标ABI均为具名历史。性能不足的结论限于已测Phase1，不推断未实施步骤收益。

<a id="phase1-terminated-restoration"></a>

## 最终终止与稳定生产链恢复（2026-11-16）

用户已终止Phase1，并停止后续Phase推进。本次不是继续优化或合入128B热行，而是恢复唯一稳定实例生产闭包并清理实验残留。恢复前主树为`3b7492934204fb26f392f3f29817b7b60e1570f8`；恢复依据为`fa3879eee3a08eda35ebeb43967d4edbc8338fcc`，该基线同时包含Phase0资源诊断与森林遍历优化，比仅回到`7e9cd1ab9`更完整。没有reset/切分支/覆盖资产，没有删除旧失败或实验原件。

### 恢复后的实际架构与边界

~~~mermaid
flowchart TD
  RELEASE[既有Asset Release / Range / Worker] --> PUB[ScenePublication / 完整成员与事务]
  PUB --> SCENE[GpuScene source176B + identity16B / active slots]
  SCENE --> FRAME[ViewGeometryExecution frame336B / 当前域矩阵与cofactor]
  PAGES[Geometry Page Residency / resident descriptor / banks] --> SELECT[分页CPU traversal plan + GPU hierarchy / HZB recovery]
  FRAME --> SELECT
  SELECT --> PACK[有界indexed packet / 实际group长度]
  PACK --> VIS[VisibilityKey + Depth]
  VIS --> SUN[独立方向光 / VSM采样 / RGBA32F产品]
  FRAME --> SUN
  VIS --> SURFACE[Full-rate NativeSurface / 原几何恢复与材质]
  FRAME --> SURFACE
  SUN --> SURFACE
  VIS --> AO[既有XeGTAO Fast / 独立history]
  AO --> SURFACE
  SCENE --> QUERY[完整Query source176B + identity16B快照]
  QUERY --> GI[既有WorldRay / SurfelGI]
  GI --> SURFACE
  SCENE --> SHADOW[独立Shadow执行域 / VSM caster]
  SHADOW --> SUN
  FRAME --> TRANS[既有BLEND执行与OIT]
  SURFACE --> SSR[既有SSSR Low / Prefilter / Reprojection]
  SSR --> TRANS
  WEATHER[既有Atmosphere / Cloud / Fog各自owner] --> TRANS
  TRANS --> FINAL[Environment Resolve / Seed / FSR3 / Radiometry / Present]
~~~

- **Scene事实：** source176B和identity16B由GpuScene唯一持有；活动物理槽/生命周期、发布事务、abort/retry/fence使用稳定实现。
- **执行事实：** frame336B保source、Clip、normal/motion cofactor与generation，按原执行域预计算。不同执行域的分配是恢复的既有成本，不宣称免费或已解决百万实例容量。没有Camera热缓存版本、WorldArena scatter/derive或Map适配层。
- **Query：** `GeometryQueryInstanceSnapshot`恢复完整world成员的source与identity快照，仍共享给query shards、最后consumer fence退休；不改变Exact/alpha/远距语义，不保留QuerySource128 reader。
- **Surface/Lighting：** full-rate NativeSurface和独立Directional保原生材质/纹理/Seed/receiver。没有融合方向光、GBuffer或Software VRS，Phase2没有施工。
- **保留独立改进：** GeometryTraversalPlanPages、种子存储复用、实际group extent、packet partial/empty/stale/retry覆盖、Pine入口及历史数据、Phase0资源账本。没有恢复Cook、Release或资产参数。

### 清理结果与成本纪律

恢复66个既有文件（含重新建立`GpuFrameInstanceAbi.ts`和`view_geometry_instances.ts`），删除12个Phase1专用文件：`GeometryQuerySourceAbi`、`ViewInstanceAbi`、`WorldInstanceAbi`、`WorldInstanceArena`、`ViewInstanceSet`、`view_instance_projection`、`world_instance_derive/snapshot/upload`与三份World/View专用fixture/oracle；全部consumer/binding/reset/lifetime同步恢复，没有新旧双链。`world-view-instance`实验registry入口和验证宿主中仅供失败ABI使用的调整一并去除。

额外删除`GpuFrameInstanceAbi.ts`中无任何consumer的`SURFACE_FRAME_INSTANCE_WGSL`及其三段wrapper；保留真正消费的`GPU_FRAME_INSTANCE_WGSL`和normal数学函数。该清理不增加/删除GPU dispatch或资源，不预报性能收益。除这段未引用wrapper之外，恢复范围内engine/tools/validation内容对齐稳定基线；不顺带重写FrameProgram、VSM、GI或Weather。来源为本仓库历史实现恢复与局部死代码清理，无新上游算法/adoption。

World/View重复声明错误随相关owner删除，不是给失败试验补fallback。多余投影dispatch也随projection owner删除，恢复原frame producer的单dispatch。原Pine容量与全效果能力限制继续存在；本次接受恢复source/frame分配成本，不以恢复宣称内存优化。

### 实际验证与原失败

结果目录：[termination](../../.local/validation/reconstruction/phase1/termination/restoration.json)。最终源码类型检查、新鲜`build:test`通过；5个明确相关合同文件合计51项通过：instance-slot-domain、geometry-query-instance-snapshot、geometry-traversal-plan-pages、view-geometry-products、frame-program。

|真实GPU验证|实际结果|
|---|---|
|native-raster-triangle-count|通过，两种topology、完整/partial/empty/stale/retry|
|view-geometry-group-extent|通过，17task、1～128cluster、非法extent和恢复|
|native-surface-frontend|通过，24case/4320标量检查，最大误差0|
|vsm-n3|通过，standalone/组合receiver＋bins、filter与错误输入；原World重名故障不再存在|
|native-surface-frontend-production|通过，真实Renderer的authored/physical、MASK、独立方向光、VSM接线；最大误差约0.000224627|
|sssr-algorithm|通过，8个算法检查，含Low-Rate及geometry/history/exposure/identity|
|sssr-production|**失败**：`MASK visibility controls receiver writes`，不能宣称完整SSSR生产验收通过|

初次packet命令误用未注册名称`view-geometry-packet`，未启动GPU，保留`packet.json`；按registry实际名`native-raster-triangle-count`重试通过。SSSR失败无WebGPU validation/device lost错误；源文件与稳定基线相同。诊断得到masked=1877、clipped=1857。曾怀疑显式graph参数冻结，临时同步实际graph alpha后仍失败，**该假设不足以解释失败，fixture修正已撤回，最终没有修改SSSR源码或该测试**。原失败与两次诊断保存为`sssr-final.json`、`sssr-fixture-retry.json`、`sssr-count-diagnostic.json`。不放宽断言、不跳测试、不把algorithm通过替代production通过。后续该缺口需要独立定位，不在本轮扩大成新架构重构。

没有运行Bistro/Pine/Zorah、性能配对、Cook/Repack、依赖安装或参数矩阵；没有新的FPS/P50/P95/VRAM性能结论。此前Phase1/128B实验数据保持历史，不用于证明恢复后性能。恢复的是生产实现来源与闭包，不等于全功能/全场景重新验收。

**终止边界：** 本次清理结束后不推进后续Phase、不自动重启缓存/频率解耦研究。若用户以后启动独立问题，先看当时源码和实际失败再授权；本文后面的旧执行步骤不恢复效力。

日期：2026-11-16。设计 authority：[完整架构设计](eengine-final-architecture-reconstruction-design-2026-11.md)。原审查源码基线 `7e62395e`；Phase 1 重设计对照为 `master@7e9cd1ab9` 和当前未提交试行工作树，D:/code/EEngine - 副本。

**状态更新（2026-11-16）：Phase 0 已提交（`7e9cd1ab9`）；Phase 1 按用户要求暂停并保存问题检查点，整体性能未验收，当前最终树存在已知 WGSL 编译失败。** 当前裁决和失败/重试统一见 [§4.G](#phase1-paused-checkpoint)，§4.F及H～K保留各次历史结果，不代表本次最终树通过。128B热行隔离实验未达到继续条件，没有全量迁移或合入主树。真实场景仍只用Bistro原固定机位、GTX1650Ti独立记账；未启动Phase2，不自动继续测试、改布局或施工。

## 1. 总体路线、范围与实施纪律

推荐顺序0→1→2→3→4→5→6→7→最终集成。基础数据ABI先于所有GPU consumer；Publication cold对象化虽重要，但不阻止Phase1先替换每View大表。Phase3依World witness，不依Surface颜色结果；仍串行施工和GPU验证。只有用户明确连续授权才跨Phase；当前停在 Phase 1 的验收边界，不自动实施 Phase 2。

~~~mermaid
flowchart LR
  P0[0 基线/能力/成本账] --> P1[1 World/View Instance闭包]
  P1 --> P2[2 Surface/Sun融合]
  P1 --> P3[3 Query/AS执行]
  P2 --> P4[4 Weather band transport]
  P1 --> P5[5 Publication/Startup]
  P4 --> P6[6 Transparency coverage]
  P3 --> P7[7 证据驱动局部项]
  P5 --> P7
  P6 --> P7
  P7 --> FIN[最终全组合/全场景资格]
~~~

每个architecture unit先构建完整新producer→产品→全部直接consumer→绑定/reset/capacity→commit/abort/retry→退休闭包，再在一个稳定边界原子切换。阶段内允许暂时编译失败，不能为运行旧fixture把新旧owner混接。禁止长期old/new backend开关、compat adapter、fallback VM、测试专用production fallback或新的effect submit。

独立oracle可保冻结旧数学作为对照，不在production暴露旧owner。删除旧ABI的表示断言，保整数身份、数值、CXY/LOD、normal/HDR/motion、coverage、Exact、原子发布、device loss、唯一writer及fence等语义。提交若后续获授权，中文标题，一提交一个连贯意图；本文不授权Git reset/checkout/commit。

不为每patch跑全套。实现中按需typecheck/最小oracle；unit完成做architecture review与相关独立检查；大模块连通做一次新鲜build:test、真实producer→consumer/画面/生命周期/容量和粗成本。由于本轮重构是性能目标，每个大Phase完成须对**受影响完整consumer链**做同条件配对，最后再做全矩阵。既有未受影响GPU结果不反复重跑；没有当前原件/未执行结果始终待测。

## 2. 全阶段共用测试、账本与通过标准

### 2.1 唯一性能记录模型（已有部分实现，覆盖缺口见§3.K）

复用现有DevTools、ResourceAccounting、NativeScopes、GpuTimingRuntime和validation宿主，不再建独立性能平台。建议一条run manifest +逐frame样本 +资源事件 +摘要；raw写唯一.local/validation/reconstruction/<phase>/<source-hash>/<run-id>/，不得覆盖历史原件。

| 字段组 | 必需记录 |
|---|---|
| source/build | branch、HEAD、dirty diff hash、关键source SHA256、build:test输入/产物hash、ABI版本；运行期间sourceChanged |
| 设备/平台 | GPU名称/vendor/device、adapter与实际device limits/features、驱动、Chrome完整版本、OS、CPU/RAM；温度/频率/功耗或Unknown |
| 场景身份 | Release ID/blob manifest hash、完整成员数、唯一/逻辑几何、Product/Page/材质、资产工作集配置 |
| 画面条件 | 1920×1080、DPR1、renderScale1、FOV、near/far、jitter、曝光、SSE、camera pose/path/time、weather/seed/quality与完整Feature profile |
| 采样 | cold/warm、warmup规则/帧数、有效sample count、deferred/failed/dropped、P50/P95、均值与原samples |
| CPU | ScenePublication、FramePreparation、InstancePreparation、QueryPreparation、Worker busy/wait、CommandEncoding、finish/submit、admission/GC |
| GPU | pass/stage与不重叠union时间、dispatch/draw/indirect counts、GPU command span；不把fence callback当kernel时间 |
| Memory | 每resource id的owner/type/format/stride/capacity/active/reserved/retired、shared/borrowed去重、transient区间峰值、staging、CPUheap/RSS/Worker/ChromeGPU进程 |
| 工作量 | N/H/role/dirty/accepted、selected refs/window、VSM current C/dirty/demand/raster、AS I/C/K/T/node/triangle/stack、Cloud initial/repair/endpoint exception、OIT overdraw |
| 错误与退出 | compilationInfo、validation/OOM/device loss/pageerror/console、fault/overflow/status、dispose所有owner归零/仍保共享资源的明确原因 |

普通host与timestamp/counter host分开；重诊断写入本身会改变GPU工作。时域case固定accepted-frame的相机/曝光/天气输入tape用于可比计算负载，另跑按wall-time连续快速移动用于交互/Streaming，二者不混成一组FPS。静态/移动各自独立统计，不把多个stage P95相加。

### 2.2 采样与性能门槛

**当前Phase 0账本设备是NVIDIA GeForce GTX 1650 Ti 4GiB，必须以该型号独立命名；不是RTX 2060 SUPER实测，不进行换算或外推。** 长期目标设备的未来测试属于独立采集，本阶段不等待、不补跑。Phase 0仅单个Bistro固定原默认机位、1920×1080/DPR1/renderScale1，保资产/SSE/效果参数，正常与timestamp分开；已有600正常成功帧和600完整GPU样本采用，不再为收敛追加运行。

下述运动、冷启动重复和多场景规则仅供后续实际受影响模块/最终集成：需要时预登记确定轨迹/窗口，冷启动区分Document/Device与HTTP/OS/driver cache，无法清driver cache记Unknown；实际n如实报告，不拿3帧叫P95。它们不是Phase 0必跑矩阵。

配对使用同机同资产同画质A/B/BA窗口与相同输入tape，重复次数在Phase0先确定，保所有窗口；热状态异常不挑选有利窗口，预先定义整run作废规则。可用bootstrap paired delta置信区间或基线重复窗口噪声判断；**提升应大于已测噪声，P95/CPU/Memory没有未解释的显著回归**。不设“必须提升30%”数字目标，也不能以统计噪声内的小降值通过。若只降低allocation且GPU回归，按该Phase目标停止/重裁，不能换口径称性能已通过。

### 2.3 共用闭合矩阵G0～G12

每个Phase的E项给出具体输入；本表所有适用项都必须关闭，结果分别报告实现/局部验证/模块集成/性能，不把一个passed覆盖全矩阵。

| Gate | 必需验证 | 通过标准 |
|---|---|---|
| G0 architecture review | producer/consumer/唯一writer、ABI、capacity、overflow、生命周期、成本卡与实际代码逐项核对 | 新闭包完整，稳定边界单owner，无未登记资源/漏工作 |
| G1 TypeScript | npm --prefix engine run typecheck；validation改动则其typecheck | 无本Phase引入编译失败；无关原失败保留分类，不为兼容旧ABI回填owner |
| G2 新鲜WGSL | 大模块连通后build:test；枚举受影响真实profile并读compilationInfo | source/build身份新鲜、所有必需profile可创建；不以未运行/skip通过 |
| G3 WebGPU validation | 独立真实GPU oracle及真实Renderer host、error scopes/uncapturederror | 无validation/OOM/usage-scope/binding错；unsupported明确，与正确性失败分开 |
| G4 数值与身份 | 独立CPU/冻结原核、integer集合与source identity、math/profile输出 | 整数/完整成员精确；浮点遵原容差/数学误差依据，不放宽掩盖失败 |
| G5 FrameGraph闭合 | 产品版本/实际binding/alias/extent/feature切换、完整写域 | 无空consumer、dangling产品、未初始化read；单batch submit |
| G6 生命周期 | commit/abort/retry/superseded、resize/scene switch、多View/device loss | 未提交候选不前进history；已submit不能当abort；最后reader fence后回收 |
| G7 真实场景 | 该Phase指定Bistro/Sponza/Dungeon/Pine/Zorah及必要synthetic极端 | 完整资产身份/实例/SSE不变；不可用单列未运行，不拿小fixture替全场景 |
| G8 画质 | 静态ROI与运动序列；geometry/alpha/normal/HDR/阴影/透明/天气 | 无新遗漏/ghost/能量错误；原缺陷独立记录，不能因原来就错省略新增检查 |
| G9 GPU/CPU性能 | 完整consumer链，同条件配对，正常/诊断分开 | 改进超过噪声且无未解释P95/CPU回归；统计和限制公开 |
| G10 Memory/容量 | live/retired/candidate/scratch峰值，最坏合法输入/overflow | 预算/limits创建前协商；不截断、不OOM赌运气；完整峰值可解释 |
| G11 Streaming/多帧 | fast turn/return、到页/淘汰、长稳态、camera cut、再进入 | 缺页状态正确，需求不漏、无持续无界增长、最终完整域收敛 |
| G12 Dispose/恢复 | detach/re-attach/close；controlled loss/recreate | owner剩余资源/leases归属明确，恢复无旧epoch引用，error聚合完整 |

本次收敛更新不运行上述命令；此前实际执行状态见§3.I。后续命令不得用宽泛文件名匹配整类测试；每Phase列显式targeted tests/oracle。代码完成后未触及的结果不因其他文件变动重复采样；真实错误必须修根因并重跑原失败及受影响检查。

## 3. Phase 0：单个Bistro固定机位基线（已停止采集）

### A. 目标与当前边界

仅用**Bistro原默认固定机位**建立当前本地生产链的设备能力、正常CPU、GPU时间戳及内存账本。当前设备**GTX 1650 Ti 4GiB / i7-10750H /约15.87GiB系统RAM / Windows 11 / Chrome156**，型号独立标注。RTX 2060 SUPER不是本轮实际硬件，没有该型号的实测成绩。不能按同为Turing或带宽比例换算。

不跑近景/道路/运动/开关矩阵，不追加Sponza、Dungeon、Weather、Pine、Zorah。它们仅在后续对应模块确需时另行授权与验收，不属于Phase 0关闭前置。本次用户明确要求不再测试：保留已有结果和失败，文档整理结束后停在Phase 1边界。

### B. 实际修改范围（截至本次收敛）

| 文件 | 实际内容与边界 |
|---|---|
| engine/src/gpu/ResourceAccounting.ts | 新增resourceDetails、begin/endRecording、有界created/retired/reactivated/destroyed事件及borrowed/suballocation关系；按同物理resource ID计一次，默认不记录；未重写分配/回收算法 |
| engine/src/framegraph/FrameGraph.ts | evidence新增瞬态逻辑字节峰值/未知数量；dump新增logicalBytes；按可执行schedule和资源live range计算；不是物理显存峰值或新alias策略 |
| engine/tests/unit/architecture-ledger.test.mjs（新增） | 物理去重、关系不重复计费、退休事件重放、事件溢出、Graph字节寿命与设计容量必要条件检查，共4项 |
| validation/labs/architecture-reconstruction/run.mjs（新增） | 薄封装既有示例/Vite/隔离Chrome、Git/source/build/harness身份、limits/features与最小compute验证、原始窗口/错误/释放/设备进程采集 |
| 同目录host.mjs（新增） | 既有Renderer/DevTools正常与timestamp窗口、资源事件、Graph/资源/配置快照；后版增加有限CPU方法观察 |
| 同目录layout.mjs（新增） | 拟议World/View及融合/Query银行的设计容量/绑定数量计算，不创建Phase 1 ABI，不宣称完整未来shader可运行 |
| 同目录analyze.mjs（新增） | 原样本P50/P95、完整GPU command/union、正常/诊断分离、逻辑Graph峰值摘要 |
| 同目录README.md（新增/本次修订） | 收敛后的单Bistro使用边界、实际1650 Ti标识、既有工具限制；不运行其中命令 |
| 本执行计划；配套设计的状态提示 | 统一记录本次范围和证据，后续Phase仍只是计划 |

开始时已有两份未跟踪设计/计划文档，不误记成Phase 0引擎修改。当前未提交的生产文件只有上述两项诊断扩展；没有修改Shader、实例ABI、渲染算法、资产、场景、示例参数、package/lock。未切分支、未commit。资源事件显式关系API尚未贯穿全引擎consumer，不能称借用图已完整覆盖。

### C. 收敛后的执行口径（当前不再执行）

1. 本地Git/HEAD/dirty与真实source/build hash是第一事实源；保用户改动，不checkout/reset/stash。
2. 设备按实际型号识别，保adapter/device limits/features、Chrome/CDP与驱动原件。目标型号不匹配不是correctness failure，不冒充另一个设备成绩。
3. 唯一场景Bistro，固定原默认机位；保持全部资产、SSE4、FOV45、near/far、材质/曝光与示例效果配置。无受控开关矩阵。
4. 正常与timestamp独立统计，使用已有600/600样本。原timestamp为128×4+88有界chunk；保导出间隙，不称无间隙600帧。诊断CPU不能代生产CPU。
5. 按真实资源ID/owner、live/retired/candidate与FrameGraph寿命建账，逻辑分配/纹理估计、JS heap、进程RAM与物理VRAM分别报告。未知不补猜值。
6. 拟议布局只检查必要容量/数量条件和独立descriptor合法性；完整生成profile编译、真实大arena与AS闭包属于相应实施Phase，不用Phase 0偷做重构。
7. 整理后停止。后续更多场景/运动/冷启动重复不从本计划自动启动。

### D. 删除/替换

本阶段不退休渲染owner或旧ABI。没有为了基线改资产/重Cook或重发Release。保留所有原始日志、截图和失败文件；本次只在文档修正分类，不覆盖历史raw/summary中的旧target字段。

### E. 已有检查与质量边界

此前engine typecheck和新鲜build:test通过；新增4项账本检查与既有11项FrameGraph检查共15项通过；最小真实GPUcompute写读通过；framegraph-lifecycle GPU oracle报告passed。该oracle原件另含一次HTTP403 console error，不能把oracle断言通过表述为整个浏览器无任何console error。

validation typecheck失败，涉及geometry-scale-acceptance、renderer-cpu-host、texture-compression-acceptance旧签名/已退休类；本阶段没有改这些文件，没有恢复旧ABI适配它们。原失败保留。Bistro正常采集没有pageerror/console error，600个GPU样本interval均complete；资源事件无丢失，释放账归零。但示例报告仍写**NOT PASS: geometry/exposure stability and visual texture/MASK/VSM acceptance unresolved**，不能宣称画质/完整集成通过。

### F. 当前阶段结论

**单Bistro/GTX 1650 Ti的部分基线及采集工具已建立；Phase 0收敛并停止，不宣称全量能力/质量验收通过。** 现有记录可用于同源码/同设备条件的归因参考。未完成项见K，不因缺项追加测试。后续按用户单独授权开始 Phase 1，记录见§4。

### G. 停止条件

用户已要求停止测试，本阶段不再运行build、typecheck、oracle、browser或Benchmark。设备不符、源码变更、采样不完整、画质未验收一律明示；不缩场景、不降质量、不恢复旧架构补“通过”。

### H. 当前基线与Bistro唯一主记录

| 项目 | 事实 |
|---|---|
| Git | master@7e62395e472f66640a5814ec1c42afaf4d82494f；开始时HEAD...origin/master=0/0；只有两份未跟踪设计文档，无tracked dirty |
| 真实硬件 | NVIDIA GeForce GTX 1650 Ti，4096MiB；i7-10750H，12逻辑核；RAM17,041,244,160B；驱动581.42；Windows11 Pro10.0.22621；Chrome156.0.8078.82 |
| 主run | [2026-11-16T07-04-53.200Z-bistro/raw.json](../../.local/validation/reconstruction/phase0/2026-11-16T07-04-53.200Z-bistro/raw.json)；对应[截图](../../.local/validation/reconstruction/phase0/2026-11-16T07-04-53.200Z-bistro/scene.png) |
| 运行sourceSha256 | 290debdd217fe384cef4325d45752701f5a318e9f429f5c84689e4c34e5d1451；不是clean HEAD，含当时两项诊断改动；sourceChanged=false |
| build:test outputSha256 | 40f423d9a8e37fb04dcc6f78738d234a187c1d47ad3f99a3caa767a95a1874dd，运行时已验证新鲜 |
| 当前后续源码hash | 后来FrameGraph逻辑字节计算错误处理调整后为068b0cd28f6b2869ab667ec67df53eba9549ff57908b0143aa03d588af70ba0c；没有补跑Bistro，不能把主记录改称当前最终dirty树实测 |
| Release manifest | .local/assets/bistro/release.json，SHA256 c01c76b3a7343e0449a713d639ee333b1181629232d74c75d09f57cbaf7fc4da |
| 资产规模 | 源GLB2,829,226 triangles、1296 meshes、1591 primitives、132 materials、405 images；源SHA256 fd2e08c41da4d89bba1b04f4bd8df4824c6937bbe53a17edd4e278f7e3b5f641 |
| 实际画面 | output/internal1920×1080、DPR1、renderScale1；FOV45，near0.0258587885/far2585.8788506；position[9,2.0203841175,17]；forward[-0.2747211161,0,-0.9615239510] |
| 实际效果 | VSM开、XeGTAO Fast开、SSSR Low开、FSR3开；GI关、Bloom关；SSE4；完整其他配置见raw，不称所有效果全开 |
| 运行方式 | 独立Chrome profile、headless；warmup规则120成功帧+示例current-view ready。无driver/OS cache清理，只有一次完整主run，不称重复冷启动或噪声资格 |

主run旧raw的target仍为RTX 2060 SUPER且targetMatched=false，这是当时默认目标拒绝后允许参考设备采集的历史字段；**本次明确把其归类为GTX 1650 Ti独立实测**。不修改原件、不更改targetMatched来制造目标通过。Bistro主run没有harness hash字段，宿主中途版本证明不完备；后来的Dungeon才有harnessChanged=false，这项证据不能借给Bistro。

### I. 现有量化结果（全部为GTX 1650 Ti）

以下从主run原始窗口离线汇总，未重新执行测试。GPU为600个完整timestamp样本；CPU正常域只用600个成功render调用，非整应用Main Thread self time。

| 指标 | P50 | P95 / 其他 | 解释 |
|---|---:|---:|---|
| 正常CPU render调用 | 2.225ms | 3.455ms | n600；不含全部异步启动/Worker，不代表完整CPU帧 |
| 诊断CPU render调用 | 5.855ms | 10.800ms | n619，包括600capture对应调用外的武装/尾部成功提交；不能当生产CPU或与GPU一一相加 |
| GPU command span | 23.068672ms | 24.772608ms | n600，含命令跨度；不是CPU/GPU相加后的frame time |
| GPU production interval union | 22.085632ms | 23.855104ms | n600，不重叠union，不能与command span再相加 |
| 资源账活跃逻辑/估计bytes | 947,946,525B | 904.032MiB | 首正常窗口after快照；buffer逻辑+texture估计，不是物理VRAM |
| 本次资源账累计peak | 1,016,250,414B | 969.172MiB | 包含此前启动/候选时点；不是单帧transient峰值 |
| Graph逻辑瞬态live-range峰值 | 118,195,200B | 112.720MiB | 按dump可执行schedule离线计算，不包括其它owner/pool retention/driver |
| JS heap快照 | used1,002,188,220B | total1,055,989,008B | 首正常窗口after；不是CPU RAM峰值，GC时点敏感 |
| dispose资源账 | 0B | 10个窗口event dropped=0 | 当前账内归零不等于全部Chrome/driver物理内存归零 |
| firstUsefulMs / fullQualityMs | 4424.490 / 24052.595ms | 单次示例自定义里程碑 | 未证明等同严格First Valid/First Complete，更不代表画质已通过 |

本机能力probe协商：storage buffers16/stage、sampled textures19/stage、maxStorageBufferBindingSize2,147,483,644B、maxBufferSize2,147,483,648B、workgroup storage16,384B、maxComputeInvocations256、maxComputeWorkgroupsPerDimension65535；timestamp-query/subgroups/primitive-index/BC等真实device.features见raw。adapter暴露更高值不等于device已协商。最小compute读回0x12345678，编译/validation无错误。

融合16storage+19texture、Query14storage的**descriptor-only**合法性检查记录在后来Dungeon原件；它们是同1650设备的独立能力参考，不是Bistro完整fusion shader验证，也不构成2060证据。Pine最坏Bounds的设计计算约786,552,832B含对齐，容量数量条件可算，但没有真实大arena allocation/完整profile/AS证明。

### J. 已执行但不纳入单Bistro主基线的记录

| 原件目录（均在.local/validation/reconstruction/phase0/） | 分类与处理 |
|---|---|
| 2026-11-16T07-01-30.513Z-bistro | 设备probe后因目标型号不符拒绝，无性能窗口；保留拒绝原因 |
| 2026-11-16T07-02-15.985Z-bistro | 正常128帧后timestamp byte reservation失败；不与600主run拼接 |
| 2026-11-16T07-10-07.463Z-dungeon | 源码热更新/导航中断，sourceChanged=true；无效run，保留原失败 |
| 2026-11-16T07-13-50.406Z-dungeon | 范围扩张附带数据；GTX1650 Ti，source068b0cd…；正常602成功调用、GPU600完整样本，command P50/P9519.267584/20.971520ms，资源活跃595,033,445B/累计peak674,655,001B、dispose0；不与Bistro比较/加总，不作为Phase 0必跑或关闭条件 |
| 2026-11-16T07-15-49.167Z-sponza | 用户停止后中断；原件windows为空，final sourceChanged/harnessChanged/teardown缺失。原raw failure=null只是尚未写终态，**不是成功**。场景已出帧但工具等待不存在rendererDevTools接口，未正式采样；不修宿主继续跑 |
| 20261116-145814 | 初始Git/文件SHA256与此前framegraph-lifecycle oracle原件；保留，不重跑 |

### K. 未完成项与交接

1. 本轮没有RTX 2060 SUPER设备实测；1650数据仅归其自身。长期目标设备验证以后独立安排，本阶段不补测。
2. 单Bistro主run与当前最终dirty源码不完全相同，缺harness hash；当前数据作为具名历史工作区记录，不能无条件当未来Phase 1前后精确配对基线。本次遵用户要求不重跑。
3. 未来融合shader、完整银行布局、真实约750MiB arena、Query分层/栈/最坏容量尚未验证；只完成部分必要条件模型，绝不提前实施Phase 1～3。
4. 原画质/geometry/exposure/MASK/VSM验收未关闭；没有新旧优化A/B、重复窗口噪声/热状态资格、严格First Valid/Complete审定。单次600样本仅是已记录分布。
5. CPU publication/query/instance/Worker/GC的完整独立self/wall归因、物理每资源VRAM、流量/寄存器/occupancy仍Unknown；显式borrowed/suballocation关系尚未全接。后版局部CPU方法hook不补写进旧Bistro。
6. validation typecheck的旧宿主失败未修；Sponza缺共享host接口已记录，不恢复旧owner或为扩场景追加修复。
7. 运动/多View/Streaming快转、GI/Weather完整矩阵、Pine/Zorah资产/容量均移至对应模块或最终集成，不是当前Phase 0待补跑列表。
8. 采集工具仍保历史多场景入口、默认目标字符串RTX 2060 SUPER；本次只改文档，不再改代码或运行。README明确Phase 0只用Bistro并显式标GTX1650 Ti；不得因工具支持就自动跑额外场景。未来若使用现工具需显式传实际目标型号。

**Phase 0 交接状态：范围已收敛，现有结果已记录，采集已停止，之后以 `7e9cd1ab9` 提交。** 不把诊断改动视为实例/Shader架构实施。

## 4. Phase 1：实例热路径重设计与验收

### A. 实施边界与参考对象

新生产目标见[设计§5](eengine-final-architecture-reconstruction-design-2026-11.md#5-arch-01phase-1-重设计保稳定槽缩消费者路径)。`7e9cd1ab9` 是稳定代码对照；首次未验收结果见 H～K。当前用户授权实施并小测；没有运行真实场景对照。不改 Phase 2–7、资产、场景、SSE、LOD、Query 精确语义或 feature profile。

未来实施对照用独立工作副本或隔离构建，保留现有 diff、历史原件和工作区；不 checkout/reset/stash 用户正在使用的工作区。对照只允许实验构建，生产始终只保一套 owner。Bistro 原机位是唯一真实场景；其他域用显式最小合成验证，当作合同和容量模型，不当作真实大场景吞吐。

### B. 当前源码涉及范围

| 闭包 | 文件及责任 |
|---|---|
| 数据 ABI / owner | `engine/src/gpu/{GpuInstanceAbi,WorldInstanceAbi,ViewInstanceAbi,WorldInstanceArena,GpuScene,InstanceSlotTable,GpuVisibilityKeyAbi}.ts`；`engine/src/render/ViewInstanceSet.ts`；`engine/src/assets/geometry-product/GeometryProductWorkload.ts`。稳定 slot 语义不变，更新布局证明与预算。 |
| 相机 / Shadow | `engine/src/render/{ViewGeometryExecution,ShadowGeometryWork,ShadowMeshletBounds}.ts`、`render/passes/PackedVisibilityPass.ts`、`render/features/VisibilityFeature.ts`；`shaders/{view_instance_admission,world_instance_derive,world_instance_upload,view_geometry_selection,view_geometry_packet,native_packet_visibility,shadow_meshlet_bounds}.ts`。以 projection 替换 admission，删除 Light 实例表。 |
| 热消费者 | `engine/src/shaders/{native_surface,native_surface_frontend,resident_surface_reader,surface_geometry_completion,opaque_directional_light,native_execution_bins,local_light_work,xegtao_temporal,surfel_visibility,native_transparency,render_debug_view,vsm_geometry,vsm_prepared_raster,vsm_receiver_demand,vsm_spatial_coverage,vsm_depth_bounds,vsm_execution_tiles}.ts`；对应 binding owners 在 `render/surface`、`render/lighting`、`render/ao`、`render/gi/surfel`、`render/environment/CloudDemand.ts`、`render/vsm`、`render/passes/RenderDebugViewPass.ts`。审查 Seed 与 Cloud indirect 受影响接线，只有实际消费者变化才改。 |
| Query 冷产品 | `engine/src/gpu/{GeometryQueryInstanceSnapshot,GeometryQueryTransforms,GeometryQueryCoverage,GeometryQueryWorkingSet,GeometryQueryDomain}.ts`；`engine/src/shaders/{world_instance_snapshot,geometry_query_instances}.ts`；`engine/src/render/rayquery/WorldRayScene.ts` 与 `render/gi/surfel/SurfelGiLifecycle.ts`。仅替换 source snapshot ABI，不动 AS/BLAS/TLAS 算法。 |
| Frame 与 owner 账 | `engine/src/render/program/{FrameProgram,FrameProgramBindings,FrameProgramLowering}.ts`、`render/pipeline/RendererCore.ts`、`engine/src/devtools/{CommandDiagnostics,RendererInstrumentation,NativeScopeCatalog}.ts`；验证宿主 `validation/labs/architecture-reconstruction/{run,analyze}.mjs`（只补真实 gate 所需计数）。 |
| 合同与 GPU oracle | `engine/tests/contract/{scene-publication,instance-slot-domain,geometry-query-instance-snapshot,view-geometry-products,frame-program}.test.mjs`；`engine/tests/oracle/{world-view-instance,world-instance-publication-fixture,native-surface-frontend,native-execution-bins,xegtao-temporal,view-geometry-packet,view-geometry-coverage,vsm-geometry-fixture,vsm-n3,transparency-quality}-gpu.mjs` 中以实际文件名为准：`world-instance-publication-fixture.mjs`、`vsm-geometry-fixture.mjs` 无 `-gpu` 后缀；`tools/gpu-oracle/registry.mjs`。历史 retired fixture 若已脱离真实 owner，保必要语义于新 oracle，旧 lab 迁移直读或明确退休入口，不能留下生产兼容桥。 |

### C. 连续实施单元及证据门槛

**1R0：先定义能否决的对照。** 固定 `7e9cd1ab9`、试行的旧采样 SHA、最终试行工作树内容、未来候选各自的源码/测试产物/宿主/资产 SHA。稳定基线和候选必须复用同一证据宿主和 scope 定义；不为旧 baseline 悄悄改变运行行为。先从原件确定主/影、时钟域、命令区间、旧两份实例表，补最小计数设计：每域有效输入/投影 writes、实际 seed/nodes/refs、Shadow dirty/caster/页状态、winner/有效像素/间接 workgroups、25 条 route dispatch 下实际工作是否一致、World/Clip/Query 的 live/retired/staging。CPU 上传/编码用正常窗口；timestamp 单独。Perf 工作量计数只在诊断用。没有内容等价和 work 计数的历史 run 只作参考。先比较 profiler 重复漂移和 block 差，预登记 margin；不事后选最好一块。

**1R1：先拿最贵的消费者做否决对照。** 在隔离小实验中，用当前生产生成器和固定捕获的同一组 Visibility、geometry bank、World 字段、材质及相机矩阵，对比 `旧直接字段` / `当前 map` / `候选直接 slot Clip + World accessor`；先 NativeSurface winner/setup、方向光与 bins，随后覆盖 AO motion。可预填 Clip/stamp 来隔离消费侧，**另测**真实生产者，不能漏算生成成本。输出需通过 exact identities/route/coverage 与既有数值容差（完整 Shader，不用偷删 ALU 的玩具 kernel 代替）。验证同一 Workgroup/route，记录调用、GPU 时间和 binds；不从未经暴露的数据猜寄存器。若候选已在最热链稳定劣于旧直读，且新增费用大于整帧确实可删除的准备成本，停止广迁；优先保旧稳定执行、将 World-only accessor 仅作为实验。这个门槛不要求在每次编辑后重跑，只在完整代表消费者出现后测一次集团。

**1R2：原子 Cutover 相机与 Light。**

1. 保持物理槽与 lifetime/lineage；按设计统一 CPU/WGSL offset。World 单 bank，AABB 区段按 slot 直读，证明球数据无 GPU consumer 后再减 16 B；不赌缓存或省 bit。投影只用活动槽与当前 affine，接受域不新裁剪，保持精确 jitter。按 capacity/2D dispatch、最后 Fence、第一帧/epoch 失效/abort 编码一次。
2. Main 与 BLEND 共享同相机 Clip；Shadow 不建实例集或投影组，沿现有 Light seeds/dirty 域。明确第一轮当前/前 HZB、recovery 是否用 Clip 并由生成变体表达，避免空 binding。所有 Selection/Packet/Visibility producers 和直接消费者在同一单元换 ownership；World-only 不需要 `ViewInstanceSet`。
3. Surface 按现有 tile broadcast/个别 winner 取值，拆 World/Clip accessor，移除通用记录重复构造并检查真实生成器全部 profile；其他消费者按实际字段与 generation 身份迁移。保控制空域/恢复回放；清头/上传合并只能在原子顺序证明后做，不移除错误条件。检查 16 storage 设备最宽 PSO，绑定可按同 owner section 合并，若无法完整承载，暂停候选。

**1R3：关闭 Query source 与验证依赖。** Gather `QuerySource128` 保持完整源成员，覆盖三个 source reader、WorldRay material directory、lease/cache key、CPU 特定公用字段和变更/重试；验证 alpha 边界、实例错代、远距和 stale source。计算 `R=1` 与最碎端的上传/copy/compute、历史加候选峰值；不承诺单 dispatch 必快。完成后删 current trial 的 `Map8/Index4`、admission shader/function、生产无消费者的 args、全 `EEngineViewInstance`/通用 reader（数值私有 reference 可保独立 oracle）、Light Clip 和 304 B Query mirror。不要重造 FrameGraph 或移植新的算法。相关 source map 见设计§5.4。

### D. 正确性、资源和性能验收（后续获授权才执行）

- 连续实现后集中 typecheck、新鲜 `build:test`、变体 WGSL/真实 WebGPU 验证和相关合同。用最小 oracle 覆盖：0/1/64/65 行、64×maxGroups 边界、稀疏槽和双 World、两相机不同 jitter、相机/透明共享写主权、相机外 caster 与零 dirty、SSE/late recovery、alpha 及 CXY、mirror/shear/near singular、位宽和 Fence/abort/retry/resize/device loss。验证有效 `VisibilityKey`、未写 stamp、错误 epoch/错 World/已退休槽，比较完整身份、数值和 depth；不能仅靠图能跑。
- 一次集中采集只用 Bistro 原默认固定机位、1080p/DPR1、同 Release/相机/Feature、无场景开关矩阵。正常 CPU 与 timestamp 各窗口独立，保持原采样口径预热 ≥120 个成功帧且就绪，目标各 600。基线和候选采取隔离、顺序交替的同条件块；若只能拿历史前后单次，不能声称已证明净收益。物理 GPU 必须记录实际型号、驱动、Chrome；现机仅 GTX 1650 Ti，数据独立命名；无 RTX 2060 SUPER 推断。先过画质，原 Bistro `NOT PASS` 项必须独立标记并记录能否以同输入 owner oracle 消除与本单元有关的差异，未过完整画质不称可发布。
- **Phase 1 通过标准（恢复原 §4.F）：** 相对稳定基线，在工作量与画面等价时，完整 CPU/GPU 消费链必须有超过同机重复噪声的净改善，且无未解释的 P95、CPU 或内存峰值回归。NativeSurface、方向光、分箱与实例准备分别归因；整帧 GPU command span 和非重叠 union 共同报告。修回首次试行的回归、帧时持平或差值落在噪声内，均不通过。仅 GTX 1650 Ti、Bistro 原固定机位，保实际工作、参数与画质；先冻结同口径 A/B 与反序或重复基线，不能用一次 A→B 声称超过噪声。
- **容量证据独立核算，不替代验收：** 用 allocation event 核对 Light 表、map、Query stride 与峰值，记录 `Cw,H_v,N_q,D_c,D_m` 及上界。没有大场景真机证据不宣称 Pine/Zorah 已达产能；仅省容量不能关闭 Phase 1 或进入 Phase 2。

### E. 停止与回退

成本证据不足则保留试验与失败记录，不能启动下一 Phase。发现远景/相机外 caster/Exact/alpha/history 不完整、WebGPU validation、资源增长/退休无界、多相机错读、缓存/consumer 退化超噪声，即停在本单元。先撤回或重裁**整个候选**，不在生产保留双 ABI 或运行时开关，也不自动覆盖当前工作树。先验信号是旧 freeze 历史均值只有约 0.029 ms；优先守住消费者成本，再凭容量/CPU/GPU 独立证据决定是否值得发布。

### F. Phase 1 新目标的状态

本轮完成三项小单元：物理槽直查 Camera Clip/stamp 与独立 Shadow World 输入；按用途收窄 Surface、分箱、AO、packet 等消费者；Query source gather 改为 128B，World bounds 改为 32B AABB，移除仅供旧 View Map 使用的序号 scatter。分箱、AO 等仍读取一次直接 stamp，保留未写/过期输入拒绝，不取 Clip。Shadow 不创建每实例 Clip，不准备相机投影 pipeline。小测记录见 [direct-slot](../../.local/validation/reconstruction/phase1/direct-slot/)。

最终 `typecheck`、`build:test`、48 项合同、8 项真实 GPU 小测通过。合成 Visibility coverage 的四个采样位置均无缺失或多余像素、深度最大误差为 0，并覆盖 HZB 恢复。1R0/1R1 的严格性能配对和 D 的整机位资格尚未完成；本轮未运行 Bistro 或任何其他真实场景。未把 1R1 的固定工作量实验当作已通过，不宣称 GPU 毫秒改善。`H_v` 当前使用冻结的设备物理 slot 高水位，不当作每 World 紧致容量。H～K 仅记录第一次试行，不作为新架构施工指令。原多 bank、Bounds 去重、CPU shadow 缩减、WorldOrdinal 和 Camera 压紧不再是前置。

**后续用户授权的单 Bistro 配对（2026-11-16）：** 独立 base/candidate 冻结副本、相同四个采集工具哈希、同 Release/机位/profile，GTX 1650 Ti 4GB / 581.42 / Chrome156。32 帧诊断的 nodes/clusters/valid/invalid pixels/Shadow refs/route 数联合多重集相同；图像目视无明显漏绘，未锁同 jitter 且原完整画质标记仍 NOT PASS。两次各 600 正常 CPU、600 完整 GPU；sourceChanged/harnessChanged=false，错误与事件丢失 0，dispose=0。GPU command P50/P95 22.872/23.527→23.134/23.855 ms，Surface 7.209/7.537→7.340/7.733，方向光 2.097/2.294→2.163/2.359；CPU render 2.360/3.650→2.320/3.805。实例缓冲含 active slots 少 794,164 B，采样窗全账峰值少 1.009 MiB、累计峰值少 0.492 MiB。**容量收益确认，GPU 仍有约 1.1～1.4% 回归信号，不按持平/提速关闭。** 仅 A→B 一次，各五块 GPU 均值候选都较慢；驻留页 3959/4067、温度和顺序差异未消除，不能归因全部差值。未复跑反序，未改代码补救。完整原件和限制见 [RESULT](../../.local/validation/reconstruction/phase1/bistro-pair-20261116-181520/RESULT.md)，停止在 Phase 1。

<a id="phase1-paused-checkpoint"></a>

### G. 暂停检查点、代表消费者实验与失败重试（2026-11-16）

**用户裁决：暂停。** 由于收益微小且没有超过已测波动，保存现有Phase1代码和文档，不验收、不扩大迁移、不进入Phase2。本次Git提交为问题检查点，不是稳定发布或性能通过。当前用户的提交授权覆盖本检查点，不表示允许恢复测试/重构。

**后续合并记录（2026-11-16）：** 按用户授权合并远程`fa3879eee3a08eda35ebeb43967d4edbc8338fcc`与本地暂停提交`e53378746f357075a7a665efdae6d4aeeb6d3df0`。保留远程遍历计划分页/种子复用、按实际组长度裁剪空工作和partial/empty/stale/retry断言，同时保留本地command事务上传、World/View绑定与12-storage准入。远程新增group-extent oracle由已删除Frame336 fixture适配到当前World/View fixture。只运行TypeScript类型检查、受影响MJS静态语法和diff检查；未运行构建、GPU oracle、Bistro或性能采集。远程森林历史证据不构成合并树的新资格；下述已知WGSL失败与Phase1暂停状态保持。

#### G.1 提交包含什么，哪些结果不能互相替代

- 提交主树已有World256＋AABB32、Camera Clip64＋stamp4直接槽、Opaque/BLEND共享、Shadow无Clip实例表、QuerySource128以及对应绑定/合同/fixture迁移；保留后续访问收窄和最后类型化reader试验。旧336B生产ABI已移除，不恢复双执行链。
- 主树包含最后未闭合的类型化World reader：`WorldInstanceAbi.ts`生成固定名称`WorldInstanceReadRow/WorldInstanceReadArena`；`vsmExecutionTilesWgsl`组合receiver/classify的两个reader，造成类型重名。失败原件：[world-view-worldrow.json](../../.local/validation/reconstruction/phase1/vector-read/world-view-worldrow.json)。**当前树真实WGSL验证未通过。** TypeScript通过不能覆盖该失败，较早48合同/8GPU结果也不能提升当前最终树资格。
- 当前`ViewGeometryExecution.begin`在投影正常dispatch后仍有额外`dispatchWorkgroups(1)`，重复前64个活动实例的投影；这是已定位的无效工作，不是新的LOD遍历。用户要求停工，本次仅记录，不实施修复。
- 128B热行、发布hotRevision、候选缓存audit、类型命名修复及重复投影dispatch删除均只在隔离副本；没有复制回主树。主树仍是分离布局，不能宣称已切热行。暂停提交保留已知问题，后续若恢复，首先处理当前编译失败并另行授权必要验证。
- 最终主树没有新鲜完整GPU/画质资格；本次只更新文档并执行静态diff检查，不再运行build、oracle、Bistro或其他场景。未触及资产、场景参数、依赖/lock，未Cook/Repack。

#### G.2 失败原因和当前问题清单

|问题|证据及影响|当前处置|
|---|---|---|
|只算准备/容量节省，没有证明热消费者总账|旧实例准备仅约0.03～0.04ms量级，Surface/方向光每像素成本可抵消它；不同run来源严格独立|原性能验收口径保持，禁止以持平省显存代替净收益|
|直接槽分离仍有热访问税|vector候选Surface回落，但整帧仍在重复基线波动内；不能把scalar/缓存/寄存器猜测当硬件归因|不宣称已修回全部回归|
|最新类型化reader编译失败|组合VSM shader类型重复声明，见G.1原件|已知未闭合，暂停保留；不能称仅欠性能测试|
|重复投影dispatch|`ViewGeometryExecution.begin`正常投影后额外1次dispatch|仅记录；隔离A/B双方共同删除以避免虚假归因|
|热表消费改善太小、不稳定|128B代表实验方向光小降，Surface不稳定，组合/整帧均未越过跨run漂移|停止全量迁移，不再试第三布局|
|真实新增成本|热表+101888B、静态实例生成均值+0.005734ms，CPU P95未解释增加|不隐藏生成、内存、CPU税|
|测量环境/Streaming未充分隔离|最后A2系统显存点样本升至3281MiB，各run驻留历史不同；固定选中工作不代表缓存历史一致|保留全部run，不挑选窗口，不追加有利run|
|画质与广域资格未闭合|原Bistro仍NOT PASS；没有最新Pine/Zorah/全动态、多View全组合资格|不以小测或加载成功代替资格|

#### G.3 128B热行代表实验：真实范围与数据

隔离副本根目录：[hot128-experiment-20261116-193358](../../.local/validation/reconstruction/phase1/hot128-experiment-20261116-193358/RESULT.md)。主树不因实验而切换。A为当前分离布局加双方共同的类型命名修复及重复投影dispatch删除，B为128B热行＋4B缓存版本；**A不是原始Phase0，也不是较早vector候选**。A/B当前父提交均`7e9cd1ab9f311863d2683870f169c4d78229b322`，叠加当时工作区事实。A源码hash `b20e1aeeec03f63aedbbfb914e30f929980170c8c1dad784d2df65733b9240c7`；B源码hash `6d8f31dc18d0fe6b96876c1dcbfdcc5e97eda1d1d454855cffff4276d769367d`。四个采集工具在A/B字节一致，各run sourceChanged/harnessChanged=false。

仅GTX1650Ti4GiB/driver581.42/Chrome156.0.8078.82/i7-10750H/16GiB RAM。仅Bistro原固定机位，1080p/DPR1/scale1/SSE4；位置`[9,2.020384117508198,17]`、方向`[-0.27472111608891064,0,-0.9615239510146709]`、FOV45。VSM/AO Fast/SSSR Low/FSR3开，GI/Bloom关，未改任何场景/资产/效果参数。Release SHA `c01c76b3a7343e0449a713d639ee333b1181629232d74c75d09f57cbaf7fc4da`。没有RTX2060实测或性能外推。

B热行Clip64/currentAffine48/geometry、material、flags、epoch各4B，另缓存版本4B/槽；版本来自真实发布，首次填充/脏行刷新真实执行，无预填缓存、无第二份Clip。仅Surface winner/setup/tangent affine与方向光切热事实；其他consumer仅改Clip/stamp寻址，World读取保留。Surface normal/motion/Seed未在本代表实验广迁，方向光仍是独立Pass，不涉及Phase2融合。版本工程是本地ABI适配，无新算法/上游adoption；批量transform保守刷新，不宣称全动态最优。

顺序预登记A1→B1→B2→A2，每次600完整GPU帧、约600正常CPU帧、32独立诊断帧；合计2400GPU、2401正常CPU（B1实际601，未截断）。每run errors=0、event dropped=0、dispose账0B。诊断nodes/clusters/有效像素/无效像素/Shadow refs/Surface dispatch联合多重集四次相同，8个jitter状态各4次；invalid=0、Surface dispatch=25，Shadow稳态零dirty不证明更新场景。候选实际1591个有效行逐字段身份/affine/版本mismatch=0，采样前后源版本相同。窗口外audit独立copy/map不计入timed pass，不引入本帧GPU→CPU→GPU控制。

|run，均值ms|Surface|方向光|真实实例生成scope245|三项组合|整帧command|整帧union|CPU render|
|---|---:|---:|---:|---:|---:|---:|---:|
|A1|7.256583|2.157554|0.013763|9.427900|23.042130|22.074819|2.321858|
|B1|7.249592|2.138112|0.018022|9.405727|22.997784|22.038337|2.530358|
|B2|7.257894|2.139095|0.018896|9.415885|23.065504|22.094261|2.433542|
|A2|7.367448|2.191415|0.011687|9.570550|23.361836|22.365798|2.551892|

|合并分布|A P50/P95 ms|B P50/P95 ms|
|---|---:|---:|
|GPU command|23.068672/24.379392|23.003136/23.724032|
|GPU union|22.085632/23.396352|22.020096/22.740992|
|正常CPU render|2.230/3.610|2.180/4.145|

三项组合平均观察节省0.088419ms、command0.170339ms、union0.154010ms；对应A-A漂移0.142650/0.319706/0.290980ms，均未达到预登记门槛。门槛为两组pair和合并改善超过max(A-A drift,0.065536ms)，加描述性block-bootstrap95%区间排除0，且没有质量/P95/CPU冲突。量化单位不是均值精度极限，A-A漂移不是噪声严格上界；只有每variant两run，不能把关联1200帧当独立运行。bootstrap组合区间虽为正，也不能覆盖跨run漂移，故**未证明超过噪声，不继续迁移**。

生成均值0.012725→0.018459ms（+0.005734）；Camera108544→210432B（+101888B），含World/activeSlots实例账616960→718848B。稳态全账峰值A1/B1/B2/A2为948866405/948700609/948912853/949133425B；累计峰值1015734118/1015832806/1015833254/1015733574B。Streaming波动不能算热表节省。CPU均值2.436875→2.481990ms、P95+0.535ms未解释。A2系统显存点样本2333→3281MiB，其他run约2203～2232MiB；温度约63～65°C，clock/功耗/外部进程归因不足。驻留页3980/3984/3861/4068，不能称冷/缓存状态完全相等。

静态1591有效行、D=0的理论新增版本读取8N=12728B/帧；脏时额外124D为保守模型，不是GPU DRAM实测。全动态生成时间、寄存器/occupancy/cache计数Unknown。图片目视无明显缺失，去UI区域RGB差均值0.1686/255、per-pixel max P95=1/255；未锁同jitter，原完整画质仍NOT PASS，不冒称画质正式通过。

#### G.4 重试记录与恢复前必须讨论的问题

|失败/重试|实际结果|仍欠什么|
|---|---|---|
|早期Chrome ERR_UNSAFE_PORT|既有closure记录保留，改为可用端口后相应小测通过|不能算算法修复或性能收益|
|历史vsm-instance-semantics cook fixture失败|没有重Cook、没有伪造通过|该项未运行/未通过状态保留|
|类型化World reader `world-view-worldrow`|主树组合VSM WGSL重复类型名失败；本轮未修、未复测|以后若恢复先修真实编译问题，再定向验证，不恢复旧ABI|
|完整矩阵reader隔离候选首次启动|`row-result`缺已有纹理内核目录挂载，尚未进入采样|保留启动失败，不当有效性能样本|
|补齐已有目录挂载重跑|`row-retry-result`成功采样，command均值23.046827ms、P95 24.182784ms，未取得收益|不因此采纳该布局；没有生成或改资产|
|128B实验源变更刷新检查|`hot-mutation-oracle.json`通过：源material+版本变化刷新第二相机，第一相机不串改|小测不是全生命周期/全动态性能证明|
|128B四次ABBA|无GPU运行错误，但性能继续条件失败，且CPU尾部未解释|这是成本/证据失败，不能靠换端口或重跑直到通过|

重试原件：[vector-read](../../.local/validation/reconstruction/phase1/vector-read/world-view-worldrow.json)、[矩阵候选启动失败](../../.local/validation/reconstruction/phase1/bistro-pair-20261116-181520/row-result/raw.json)、[矩阵候选重跑](../../.local/validation/reconstruction/phase1/bistro-pair-20261116-181520/row-retry-result/raw.json)、[128B成本裁决](../../.local/validation/reconstruction/phase1/hot128-experiment-20261116-193358/decision.json)。`.local`原件留本机不提交；本节保留可随Git追溯的条件、hash、数值、失败分类，防止跨机器链接缺失后只剩“通过”结论。

**恢复前先讨论，不自动执行：** 是否终止热表方向，是否值得为方向光小收益承担64H/相机额外容量；如继续，先设计固定真实输入的完整Surface/方向光重放以分离Streaming和系统漂移，并独算真实生产税/CPU/峰值。仍须回到同条件原Bistro整链超过噪声才能验收。不能借Phase2融合收益替代Phase1目标，不能自动新增场景、改SSE、少实例、改画质或破坏Exact。主树abort/retry已有部分小测，不证明最新未闭合树全生命周期通过。

### H. Phase 1 实施事实与设计差异

- 基线为工作区 `master@7e9cd1ab9f311863d2683870f169c4d78229b322`，本地 `origin/master` 对比为 `0/0`；Phase 1 保留在工作树，未将未验收迁移提交。应用资产、示例场景、效果配置、SSE、依赖与其他 Phase 未修改。
- [GpuScene](../../engine/src/gpu/GpuScene.ts) 唯一拥有 World arena：256B header、256B/physical row、48B/row 对象空间 Bounds。旧常驻 176B source 与独立 16B identity 表退出，lineage 原值存于 World `+48`；仅 CPU pack/数学值继续用旧字段表示。不把客户端高位身份转为 f32。
- 历史`e5337874:engine/src/gpu/WorldInstanceArena.ts`（终止后已删除）在调用方提交中分批 scatter：完整行 184B、lineage 20B、变换记录 108B、活动序号 8B、退休索引 4B，每批另有 16B header。退休槽清理完整数据并沿原 fence 复用；派生只处理 dirty slots，静止时跳过。World grow 存在 old+new 峰值，仍未获得百万实例真实容量证明。
- 历史`e5337874:engine/src/render/ViewInstanceSet.ts`（终止后已删除）归相机域所有，Opaque 与 BLEND 共用，每个 Shadow 执行拥有独立 Light 支持域。`256+76×max(1,N_world)`是当时首次试行表示；后续已改直接槽，不能视作该提交最终ABI。实际 admitted count 不缩 allocation。旧Map使用 epoch 和反向 slot 校验。可见准入查 Product 所有 Render 根并保守拒绝；元数据未知时放行，Hierarchy、SSE、HZB 和 late recovery 路径保留。
- [ViewGeometryExecution](../../engine/src/render/ViewGeometryExecution.ts) 替换旧 freeze kernel；selection、packet、native raster、Surface/directional、bins、local light、AO、GI receiver、Cloud demand、VSM、透明和 debug 生产读取已接入 World/View。FrameGraph 的 Main 准入声明 World 依赖，World 权威写入仍在现有 command 顺序中完成。
- [GeometryQueryInstanceSnapshot](../../engine/src/gpu/GeometryQueryInstanceSnapshot.ts) 使用完整 World active slots，一次 GPU gather 冻结快照，仍以独立提交观察、mutation serial 和 last-reader fence 管理。保留现有 AS/Exact 算法；Query 无 Camera admission 依赖。这里未宣称完整 Exact/alpha 光追画质验收。
- **计划差异仍未关闭：** 当前设备 World 表是一块 arena，未实现 1/2/4-bank；Bounds 是逐 placement 48B，未 dedup；CPU 权威记录仍为 176B；VisibilityKey 保留稳定 device physical slot，`+40` 存当前 compact active ordinal 用于局部 View map，未切换稳定 WorldOrdinal。这避免当前提交把活动顺序误当成稳定身份，也不等于达成设计中的局部身份目标。View 输出 args 尚无 production indirect consumer，不能把当前遍历算作 compact-active indirect。

### I. Bistro 运行证据（仅 GTX 1650 Ti）

单场景、原固定机位、1920×1080 / DPR1 / scale1 / SSE4。实际配置为 VSM、AO Fast、SSSR Low、FSR3；GI 与云未作为本轮场景验证。原件：[summary](../../.local/validation/reconstruction/phase1/bistro-closure-valid-kernels/summary.json)、[raw](../../.local/validation/reconstruction/phase1/bistro-closure-valid-kernels/raw.json)、[截图](../../.local/validation/reconstruction/phase1/bistro-closure-valid-kernels/scene-0.png)。`sourceChanged=false`、`harnessChanged=false`、`failure=null`、采集错误 0、事件丢失 0，释放账 0B。此运行源码为 `ae16d59da1810557361a6ccbb9415e7d5a5724b872c2bc517658f1008a620522`；后续补了稀疏 scatter、退休清理、共享资源预算和 Graph 依赖，最终树未再跑 Bistro。**该运行不是最终工作树的性能资格。**

| 指标 | Phase 0 历史 | Phase 1 冻结运行 |
|---|---:|---:|
| 正常 CPU render 调用 P50/P95，n600 | 2.225 / 3.455 ms | 2.200 / 3.555 ms |
| GPU command span P50/P95，600 个完整样本 | 23.069 / 24.773 ms | 23.921 / 25.756 ms |
| GPU production interval union P50/P95 | 22.086 / 23.855 ms | 22.938 / 24.707 ms |
| World/执行 owner 合计活跃账 | 140,839,092 B | 140,216,136 B（包含其他执行 scratch，不是实例独占） |
| ViewInstanceSet 独占 | 无此 owner | 242,344 B、两个 set |
| 全账活跃 / 累计峰值 | 947,946,525 / 1,016,250,414 B | 948,537,285 / 1,015,688,142 B |
| Graph 逻辑瞬态峰值 | 118,195,200 B | 118,195,200 B |
| 示例 firstUseful / fullQuality | 4.424 / 24.053 s | 4.224 / 30.559 s |

不同 source/harness 的单次历史对比，GPU span P50 高 0.852 ms、P95 高 0.983 ms，只能判断**未证明净收益，且有回归信号**。分配账不等于物理 VRAM；计时不能相加；资源 owner 合计下降与全账活跃上升可以同时成立。原示例仍为 `NOT PASS: geometry/exposure stability and visual texture/MASK/VSM acceptance unresolved`。曾出现 VSM 布局/辅助名冲突、Shadow generation 0 和采样中源码变化；原件保留。修正 WGSL 无效声明与零工作发布后，冻结运行未重现 Shadow 错误，未单独证明每项修正的因果比例。

### J. 布局成本与净收益边界

忽略对齐、分配增长、active slots、Query 和其他 owner，令 `Cw` 为 World 物理容量，`Nv` 为各域成员容量，`Co` 为旧各执行域全局高水位，`Av` 为准入数量。旧 `192Cw+336ΣCo`；新 `304Cw+76ΣNv+256(1+V)`。同容量单域从 `528N` 到 `380N`、两域从 `864N` 到 `456N`。Pine 历史 `N=2,069,874` 的排布估算分别是 1042.26→750.11 MiB、1705.52→900.14 MiB；Shadow/BLEND 条件性按实际域，不能假定三份旧副本。Query 启用时独立快照 304B/N，较旧 192B/N 增加 112B/N，增长与快照峰值必须额外入账。

| 成本项 | 当前变更与边界 |
|---|---|
| Dispatch / draw | 原每执行 1 个 freeze；迁移后每域 admission + args 共 2 dispatch，静态无 derive；dirty 时加一次 derive。保原 packet 和 Draw，工作量随合法 cut。 |
| Shader invocation / ALU | Admission 64 lane、二维 dispatch，组内 6 轮 rank scan，14 次工作组屏障、每组一次预约原子；每行访问 Render roots，accepted 才算 clip。派生每 dirty 行两套 cofactors。预计总 GPU 时间待测。 |
| Buffer write / bandwidth | 每域旧固定 336N 写，变为 76Av、加控制头和冷 clear；`Av/N=0/0.5/1` 为 0/38/76 B 每成员写。World derive 另有 96D 写。阈值：原复制/派生和重复域节省必须大于 metadata、scan、map 与全部直接消费者的额外随机读取。 |
| Buffer read / locality | 新 View 恢复查 World、局部 map、compact index 与 clip；多一个 storage binding，增加随机依赖。Root 数量、cache hit、寄存器、occupancy、实际流量 Unknown。Query gather 冷路径一次 dispatch，约 608B/成员读写，不再逐实例发 GPU copy。 |
| Texture / sync / CPU | 算法保留原纹理采样；不新增本帧回读控制或私有 submit。上传每块有界，4B 退休 slot 代替上传全零行；相机控制写与现有编码税、CPU capacity proof 保留。 |

### K. 已验证与未闭合项

最终生产输入已做 `typecheck`、新鲜 `build:test`，48 项针对合同通过。真实 GPU：World/View（含两相机 Render 根准入、双 World scatter/abort/retry、完整 Query gather、退休 lineage 清理）、packet 两 topology、Surface 前端、ExecutionBins、AO temporal、VSM resident raster 与 VSM N3 通过。结果目录：[最小验证原件](../../.local/validation/reconstruction/phase1/closure-gather/)。临时错误与一次 Chrome `ERR_UNSAFE_PORT` 均留原件；重试相应条目通过。早期 `vsm-instance-semantics` 中另一次历史 cook fixture 命令失败，未重 Cook 或重复该项。

第一次 Phase 1 试行未通过旧阶段门槛。未更新的历史 oracle/lab 引用（如 `view-geometry-c`、历史 S3 fixture、Bistro cost map）、完整生产 multi-view/透明/环境/GI 组合、GPU 容量/寿命上界、画质和配对净收益仍未闭合。新候选以本章 A～F 为准；不恢复原多 bank/CPU shadow/WorldOrdinal/compact 排程作为前置。


## 5. Phase 2：NativeSurface / Directional Lighting单次几何恢复

### A. 目标

实施设计§6推荐A：在NativeSurface的同一次winner geometry setup后完成完整方向光，移除独立RGBA32F产品及其恢复/读写。保持full-rate材质、VSM、Cloud Solar、AO/GI、Coat、SSSR/Seed的全部语义。该阶段不是把Sun相关源码文本直接拼进一个大函数，而是缩短几何阴影临时量活跃期并验证完整shader布局及总成本。

### B. 预计修改范围

| 分组 | 当前文件 / 拟新增 |
|---|---|
| Owner、profile、资源 | engine/src/render/surface/NativeSurface.ts；engine/src/render/lighting/OpaqueDirectionalLightPass.ts；engine/src/gpu/AppearanceProgramRegistry.ts；engine/src/gpu/GpuNativeMaterialScene.ts |
| Shader生成与物理计算 | engine/src/shaders/native_surface.ts；native_surface_frontend.ts；native_surface_lighting.ts；opaque_directional_light.ts；lighting_brdf.ts；vsm_sampling.ts；clouds.ts |
| 接线与产品退休 | engine/src/render/program/FrameProgram.ts；FrameProgramBindings.ts；FrameProgramLowering.ts；engine/src/render/pipeline/RendererCore.ts；engine/src/render/WorldRenderState.ts；ViewRenderState.ts |
| 显式合同 | engine/tests/contract/native-surface.test.mjs；native-surface-lighting.test.mjs；lighting-boundaries.test.mjs；frame-program.test.mjs；xegtao-directional-product.test.mjs |
| GPU/独立参考 | engine/tests/oracle/native-surface-frontend-gpu.mjs；native-surface-production-gpu.mjs；native-surface-integration-gpu.mjs；lighting-boundaries-gpu.mjs；physical-sun-disk-gpu.mjs；ao-lighting-consumers-gpu.mjs |
| 新验证（拟新增） | engine/tests/oracle/native-directional-fusion-gpu.mjs；tools/gpu-oracle/registry.mjs的对应条目 |

先检索opaque directional产品/ownedDirectional/borrowedDirectional和prepare函数的所有引用，以实际闭包更新范围。名称含directional的AO产品不是本阶段删除对象。

### C. 执行步骤

1. 固定旧独立Sun的数值输入输出和当前f32运算顺序：position、face/plane、light、VSM bias/filter/valid、solar transmittance、Cloud tau、BRDF、micro-occlusion与energy response。记录旧pass不读完整UV/normal-map，避免把不存在的重复采样计收益。
2. 完成每个真实材质/功能profile的binding表，尤其9材质纹理+Key+IBL/DFG+AO/GI+VSM+Solar/Cloud的最宽组合。验证storage、sampled、sampler、工作组和shader编译；Phase1 bank数量必须带入。超过limit先重裁资源边界，不能删功能、关闭Coat/VT或压缩精度绕过。
3. 在winner setup的几何临时值仍可用时生成几何Sun/VSM可见度，释放无后续用途的position/plane变量；再执行原CXY材质及BRDF/太阳incident。编译器最终活跃区间未知，必须检查可获取的编译/计时证据，不以WGSL变量作用域当occupancy证明。
4. Material route与ExecutionBin数量仍按unique Program增长；新增能力变体进入完整PSO key，不按材质实例compile。所有完整材质profile一次迁移，不能低复杂材质走融合、高复杂走旧pass形成长期双链。
5. 原子切换FrameProgram/Bindings/Lowering和NativeSurface输入；保空域、invalid、route miss及Seed/Receiver全域唯一writer。Opaque太阳融合不迁移GI Sun/透明独立方向查询的ownership。
6. 删除旧全屏directional分配、节点、consumer binding、prepare与dispose逻辑；清掉已无consumer的导入、cache和资源账。复核create/resize/replacement/abort/device loss没有旧texture存活。
7. 连通后集中跑以下闭合验证与配对成本。可在独立oracle编译旧Sun数学用于固定输入对照，生产只保一条架构；不在正常Renderer常驻A/B backend。

### D. 删除与ABI迁移

OpaqueDirectionalLightPass.ts与opaque_directional_light.ts若无其他真实consumer则退休；被透明/GI/VSM复用的普通物理函数保留在相应共享数学模块。删除opaque-directional FrameProgram产品、FrameProgramBindings声明、Lowering读写边和NativeSurface owned/borrowed资源；不是删除全部太阳照明。无需更改G5/Q5、Material磁盘ABI或SSSR Receiver ABI。

### E. 测试与闭合

G0～G12全部适用。先冻结输入逐值比较几何position/VSM/Sun/BRDF及HDR，再进行完整producer→Surface→SSSR/Environment/FSR消费。覆盖no-sun、VSM无页/有页、PCF/PCSS、Cloud Solar、AO/GI开关、clearcoat、所有材质bank、纹理驱动UV/normal/alpha、mirrored/sheared实例、近面与invalid geometry。使用原数学容差与物理边界，先比完整整数身份和能量，不能只靠全图平均差。

Bistro远景和材质占满近景、Dungeon局部灯+太阳+GI、Sponza反射/Coat；Pine存在时加入植被Coverage与强云影。固定相机与连续运动各采正常/计时host，包含冷PSO wall/Chrome GPU进程RAM、稳定Surface联合时间、完整帧P50/P95、dispatch/layout/寄存器证据可得性。验证多View、resize、组合开关、abort/replace/retire；所有profile均创建成功而不是仅默认路线。

### F. 通过标准

删除一个真实compute dispatch和directional16P allocation、一次完整写读的结构收益与资源事件吻合；所有画质/生命周期/布局闭合。**原directional+Surface的完整链与新Surface配对净GPU时间改善超过噪声，完整帧无未解释P95/CPU/内存回归**。寄存器/ISA不可得时记Unknown，使用组合kernel与真实host作裁决；不能用理论63.281MiB省流量直接填ms。冷编译/driver RAM增长必须有实测上界与可接受结论。

### G. 停止/回退条件

最宽profile无法在目标device准入、Sun/阴影/微遮挡不一致、Surface spill/occupancy导致总时间回归、PSO/driver RAM失控时停止切换。重新评估窄产品/保持独立consumer的完整Cost Card，不能为了完成融合删除质量分支。失败实验留证，不把旧新双路带入生产稳定边界；回退遵本计划的完整单元策略。

## 6. Phase 3：WorldRay Query拓扑、布局与语义专用遍历

### A. 目标

实施设计§7。先消除冷I×C和per-Product全实例扫描，再切换实例TLAS→Asset/Chunk tree→BLAS、full-width内部/叶布局与最终AS banks直读；Sun改alpha-aware shadow-any。Surfel数学模型、样本数量、guiding/MSME/radial/importance、Exact cut、alpha和远距语义保持。

### B. 预计修改范围

| 分组 | 当前文件 / 拟新增 |
|---|---|
| Query输入和覆盖 | engine/src/gpu/GeometryQueryDirectory.ts；GeometryQueryWorkingSet.ts；GeometryQueryInstanceSnapshot.ts；GeometryQueryTransforms.ts；GeometryQueryDomain.ts；GeometryQueryCoverage.ts；GeometryQueryCut.ts；GeometryQueryPipelines.ts |
| AS owner与ABI | engine/src/render/rayquery/WorldRayScene.ts；WorldRayAbi.ts；WorldRayBindings.ts；WorldRayCapacity.ts；WorldRayBvhLayout.ts；WorldRayBvh.ts；WorldRayBlas.ts；WorldRayGeometry.ts；WorldRayMaterial.ts |
| 真实GPU消费者 | engine/src/render/gi/surfel/SurfelGiRenderer.ts；SurfelGiIntegrator.ts；SurfelGiAbi.ts；engine/src/render/WorldRenderState.ts；engine/src/render/program/FrameProgramBindings.ts；FrameProgramLowering.ts |
| GPU kernel | engine/src/shaders/world_ray_bvh.ts；world_ray_geometry.ts；world_ray_inline.ts；world_ray_intersection.ts；surfel_integrate.ts；surfel_lookup.ts |
| 新owner/转换（拟新增） | engine/src/render/rayquery/WorldQueryDirectory.ts；WorldRayArena.ts；WorldRayTraversalAbi.ts；engine/src/shaders/world_ray_layout_convert.ts |
| 合同 | engine/tests/contract/geometry-query-directory.test.mjs；geometry-query-domain.test.mjs；geometry-query-instance-snapshot.test.mjs；geometry-query-cut.test.mjs；geometry-query-necessity.test.mjs；query-material-publication.test.mjs；surfel-gi-math.test.mjs |
| GPU验证/冻结参考 | engine/tests/oracle/surfel-gi-inline-gpu.mjs；surfel-gi-packed-gpu.mjs；surfel-gi-bindings-gpu.mjs；surfel-gi-parity-gpu.mjs；surfel-gi-renderer-gpu.mjs；reference/world-ray-stack-stress.mjs；reference/world-ray-packed-stress.mjs；reference/surfel-integrate-replay.mjs；reference/surfel-integrator-parity.mjs |
| 新验证（拟新增） | engine/tests/oracle/world-ray-instance-hierarchy-gpu.mjs；world-ray-shadow-any-gpu.mjs；tools/gpu-oracle/registry.mjs相应条目 |

AS owner可修改builder输出转换，不改Offline Query字节、Geometry Product、DAG/Page。source.json/NOTICE的后续来源记录应随真实移植闭合更新；本轮仅设计，不提前提升adoption声明。

### C. 连续单元与迁移顺序

**3A：完整索引与需求准备闭合。**

1. 对完整(productTableSlot, productGeneration, assetReference)建数字目录和反向实例列表；冷O(I+C+K)，不以截位拼key。先保原AS输出/数学，分别记录index CPU、candidate RAM、pair count与取消成本。
2. unbounded GI从完整active membership建立Exact cut请求，不再为每Product/window扫同N实例求无穷域AABB。有界公共Query改为按AssetOrdinal的完整归约，保原domain数学与Unknown状态；不是删掉GeometryQueryWorkingSet能力。
3. 使用WorldInstance epoch/rowGeneration witness，material/geometry/source snapshot一起冻结；变更、detach/re-attach、shader compile等待期间的supersession不会发布混代。以独立身份集合oracle闭合该单元，然后进入3B，不让新旧目录长期重复常驻。

**3B：最终traversal表示、分层AS和资源闭包。**

4. 固定64B InternalNode、16B Leaf、48B原triangle、64B QueryInstance、64B AssetDescriptor和{bank,wordOffset}地址；完整u32 ref/count，明确sentinel、byte/word换算、bank局部index和padding。Ray32/Result48保持，不采用TinyBVH的24/7bit叶编码，不改本地triangle/alpha接受数值。
5. 复用当前Morton/radix/topology/treelet/refit builder，按完整chunks生成共享BLAS与Asset层，按实例生成TLAS；新增layout convert直写最终AS地址。build links/levels与scratch只活到转换/校验结束，不能同时保“旧trace布局+新trace布局”长期两份。
6. TLAS以最多65,536实例且满足完整scratch/binding/dispatch准入的有界shard构建，每shard使用完整原builder，所有shard roots再构建GPU顶层BVH。小I只有一个shard；不把CPU读回的可见数作为调度条件。shard容量是构建/dispatch上界，不是场景裁剪，所有root必被顶层收录；Asset/chunk拆分同样完整。证明top+shard+Asset+BLAS的最深路径、continuation和stack容量，计算额外节点/dispatch税。
7. WorldRayArena合并top/directory/coverage/query-instance等section并提供有限banks直读。结合Phase1 World banks和Geometry/GI cache/VT feedback枚举完整layout，禁止把4bank叠在旧10storage上。创建前检查所有limit；一个chunk无法fit时按合法完整范围分块，Asset tree收全。
8. closest traversal保零方向、NaN/Inf、非单位ray、非均匀scale、mirroring、triangle edge/tie、far/∞ t_max、alpha拒绝继续等原规则。使用设计的保守272个双u32 stack条目/ray，四层各64深度加16 continuation余量需严格证明；balanced约68MiB（较旧+51MiB），16项hot stack使完整WG约13312B。overflow为Fault，不承诺删除旧17MiB或降低深度。
9. 在GI真实生产caller接最终AS banks/World witness与material读取，FrameGraph版本/leases/fence一起切换；取消complete packedArena复制和旧pair TLAS长期结构，保共享几何页真实pins。

**3C：shadow-any专用路径，完整GI递推闭合。**

10. 只在castsShadow/generation/coverage/triangle/alpha全部接受后返回Blocked；透明/alpha拒绝继续，未齐页且无有效遮挡时Unknown。consumer只需状态，省去不必要的closest尾搜索/最终hit BRDF；必要UV/alpha纹理/LOD不能删。
11. 保GI closest距离/position/material与原guiding、previous lookup importance副作用、MSME/radial和多样本递推。Sun路径变化不改sample RNG推进/次数和其它侧效应；不能因radiance scale=0跳掉importance。
12. 连通后完整Surfel owner与开GI的Renderer host配对。若仅any-hit有收益，可独立关闭该单元；分层AS失败不能用更少几何、短t_max或不同GI数学“修复”验收。

### D. 删除与替换

- 退休逐实例展开的K-pair TLAS表示、无consumer的CPU pair数组和packed tracing第二份复制；source-generation完整目录/coverage certificate/lease保留。
- 用Internal/Leaf最终traversal ABI替换旧长期2T−1 node+links+references；build-only布局可继续供原builder使用，但不再作为长期trace副本。所有GPU reader原子切换后删旧helper。
- Sun生产caller从closest改唯一shadow-any；closest保给GI与需要最近hit的真实consumer。不是两套AS或两个GI backend。
- WorldQuery共享AS，per-View GI pool/grid/history仍由原owner管理；不因world-space名称把它们合并。

### E. 测试、场景与闭合

G0～G12全部适用。先显式Query合同+新最小真实GPU ray输入→结果，使用独立CPU/冻结triangle/alpha reference，按完整source身份和Hit/Miss/Unknown/Fault逐ray比较；随机ray之外强制边/顶点、共面、零/负零、非单位direction、极远、镜像/shear/奇异、全alpha拒绝、opaque早命中、缺页/混代、stack最深、bank/byte边界、0/1/4096 triangles、65,535/65,536/65,537实例与多个shard。不能只对hit距离做均方误差。

再用固定Surfel ray tape验证完整递推、importance、MSME/radial/history，不以单次trace通过代替GI。Sponza GI-only与完整组合、Dungeon静态/移动、Bistro反射+GI、存在时Pine多实例/alpha森林与完整Zorah几何/快转/返回。记录cold index/cut/BLAS/Asset/TLAS/convert、transform-only、steady Integrate、全部GI、完整帧；逐项node/triangle/alpha tests、bank读取、stack高水位、candidate/retired/pins峰值。诊断oracle串行，不在正常host每ray强写重counter。

完整1.627B Zorah unbounded Exact可能不支持8GiB；这必须作为明确能力缺口/未通过项，不能把358M子集或相机局部集标“全Zorah GI通过”。容量fixture可以证明索引边界，不能证明完整真实资产画质和内存合格。

### F. 通过标准

同Exact集合和同ray tape所有状态/身份、alpha/closest/any语义保持；AS覆盖全部实例/chunks，无不合法leaf截位/stack溢出。结构账符合约196T→128T的假设范围（单triangle叶、另计top/descriptor/alignment），第二份packed copy确实消失，新build/convert/top层成本和峰值全计。冷CPU准备和稳态完整GI链分别改善超过噪声，最坏全Miss/高alpha拒绝无未解释回归；若冷更快但稳态更慢，不以混合平均掩盖，须重裁。多View确实共享AS且各自GI历史正确。

### G. 停止/回退条件

Exact缺失、源代混用、Unknown变Miss、alpha早退错误、栈深无证明、banks超limit、AS old/new+scratch超预算立即停止。分层增加的node visits/随机访存或每帧convert税抵掉收益时，不继续叠wavefront/cache补救，应依据同ray计数重裁B方案。若只索引单元3A获利，可保其完整闭合结果并停止3B；不伪称整个Phase完成。不为支持超预算完整Zorah擅自引入跨帧近似或修改查询语义。

## 7. Phase 4：Weather有界Band Endpoint / Resolve

### A. 目标

实施设计§8推荐B：保当前joint RGB transport和所有Cloud/Fog profile/历史判定，常见端点在Resolve直接取现有prefix/low结果，异常端点使用band FP32 scratch。删除full endpoint L/T及full queue，减少工作集。该阶段不宣称解决cloud_source全部march成本，不减少secondary samples、不跨方向复用Camera prefix。

### B. 预计修改范围

| 分组 | 当前文件 / 拟新增 |
|---|---|
| Weather owner/资源 | engine/src/render/environment/WeatherEndpoints.ts；CloudView.ts；CloudResources.ts；CloudTemporal.ts；FogView.ts；PhysicalEnvironmentRuntime.ts |
| 消费和Graph | engine/src/render/passes/EnvironmentResolvePass.ts；engine/src/render/program/FrameProgram.ts；FrameProgramBindings.ts；FrameProgramLowering.ts；engine/src/gpu/GpuBindGroupResourceCache.ts |
| Shader | engine/src/shaders/weather_endpoints.ts；clouds.ts；fog.ts；native_transparency.ts；sssr_intersect.ts（后两者以transport合同核对为主，不能迁到camera band） |
| 新ABI/核（拟新增） | engine/src/render/environment/WeatherBandAbi.ts；engine/src/shaders/weather_band_resolve.ts；必要的band classifier/args入口归现有weather_endpoints生成器 |
| 合同 | engine/tests/contract/weather-m3.test.mjs；fog-m4.test.mjs；physical-environment.test.mjs；physical-sky-cache.test.mjs；frame-program.test.mjs |
| GPU/参考 | engine/tests/oracle/weather-n4-gpu.mjs；weather-m3-gpu.mjs；weather-m3-renderer-gpu.mjs；weather-diagnostics-gpu.mjs；fog-m4-gpu.mjs；fog-m4-renderer-gpu.mjs；reference/clouds/sources.json |
| 新验证（拟新增） | engine/tests/oracle/weather-band-equivalence-gpu.mjs；tools/gpu-oracle/registry.mjs的对应条目 |

### C. 执行步骤

1. 冻结当前FogPrefix/low接受与fallback全部条件、RGB L/T单位、32checkpoint、局部box排除、cloud_partial与反射segment合同。画出所有consumer及曝光边界；先确认没有其它consumer依赖旧full endpoint texture。
2. 实现BandParameters64B、ModeMap4C、Queue4C+header、ExceptionOptics32C、indirect16B；C=524,288为默认研究值，1080p四band。完整u32模式/exception index范围不相交，所有lane的map完整写，header每band reset。
3. 固定CPU band plan仅由extent/capacity决定，非内容adaptive。1080p rows272/272/272/264；更宽无法fit一行时二维tile，包含originX/Y与完整coverage proof。不用GPU回读count控制CPU循环，所有band在同batch顺序编码。
4. classifier只做同接受判定；Fog读可用信息，low读原四T候选的端点元数据。args完整count→indirect；exception kernel使用原完整cloud_to_depth/联合介质积分，写队列index的FP32 L/T。溢出为Fault，不丢pixel/截exception count。
5. light Resolve对各mode分别调用原prefix/low重建或读exception；按global pixel读HDR/depth/Cloud/Fog/OIT，写该band唯一FinalHDR/masks。天空/invalid与所有边界像素也完整写；全部band完成后才能进入FSR。
6. 四stage分pipeline，heavy march不能重新内联full Resolve；同band最后reader结束后复用scratch。FrameProgram对外只暴露真实source与FinalHDR/masks，owner内有限调度不造第二RenderGraph。
7. 对Cloud/Fog实际createBindGroup调用使用有界资源cache，key含layout/view/buffer range/parity/device epoch；数值uniform更新不改变key。SSSR已有缓存，不把该步骤申报成其新收益。无consumer的binding不声明。
8. 原子替换FrameGraph旧full endpoints→band内部scratch，删除旧纹理分配和full队列；Cloud history、Fog系数、世界LUT/IBL、透明camera-to-depth与反射方向transport保原owner/算法。连通后做完整Weather链配对，单列remaining cloud march时间。

### D. 删除与ABI迁移

退休EnvironmentResolve持有的full endpoint L/T与WeatherEndpoints的P-capacity队列/旧绑定、clear、resize/retire逻辑；按band ABI替换相关Shader入口与产品。旧完整积分数学移到新的exception入口继续使用，不删除fallback、checkpoint、repair或material/medium边界。Band不是history，不新增跨帧cache；不把Godot scalar/half近似冒充同profile移植。

### E. 测试、场景与闭合

G0～G12全部适用。解析均匀介质Beer-Lambert RGB与分段组合顺序验证基础数学，再与冻结旧完整kernel逐端点比较。覆盖e=0/50/100%、prefix缺页/超过范围、Cloud age不可信、薄云/高频边、局部volume、box边界、地面/天空/opaque depth、reverse-Z、极短/极长光程、完全不透明、RGBA32F非有限保护；同条件不删采样点/步进。

测试非8整倍extent、最后band、width>C、1×1、resize、C边界、故障count/完整写域、camera cut、风动/日月变化、reprojection拒绝和repair；多View/history parity/abort/device loss正确。透明用自己的camera端点，反射用自身ray方向，拒绝把它们换成屏幕prefix。

Weather Valley配置若可达，跑clear/low cloud/heavy cloud/local fog四profile；再跑Bistro/Dungeon全组合、近面透明+天气+SSR，固定输入tape与wall-time移动各一组。测四stage总GPU、Cloud/Fog本体、完整Resolve/FSR链、CPU新增编码、cache命中、71.191→20MiB active scratch及old/new峰值。e100%是强制最坏case，不能只选晴空图。

### F. 通过标准

完整光学/temporal/profile不变；全域写与consumer顺序闭合，实际allocation约40C+小header，1080p相关scratch减少约51.191MiB，新增12dispatch如实入账。省下的full产品写读必须超过map、low元数据重读、band调度与CPU税，在目标真实复杂天气完整链净改善超过噪声，且最坏case无未解释回归。若只省allocation但整体变慢，应报告为未达本次性能目标，不擅自降质量。Cloud march剩余热点与未解决比例必须明确。

### G. 停止/回退条件

出现光程/曝光/RGB组合差异、天空/透明边缘漏写、cross-band污染、强行接受history或反射方向错误立即停止。e100%税、cache状态数或driver scope税使整体回归时，重裁band容量/执行组织；不加入局部box近似、稀疏采样或降低Cloud步数补数字。不保旧full texture作为常驻生产fallback。

## 8. Phase 5：Scene Publication列式输入与启动Frontier

### A. 目标

实施设计§9。保已有稀疏列事务、patch上传、lease和RAM→VRAM Streaming，删除上游逐placement/primitive对象与重复矩阵物化；完整成员目录与有界ready-frontier分开。分两个单独闭合单元：5A输入表示，5B启动调度。5B不得通过少attach Cells、少实例、关闭feature或降低SSE制造快首屏。

### B. 预计修改范围

| 分组 | 当前文件 / 拟新增 |
|---|---|
| CPU source / publication | engine/src/scene/RenderSource.ts；engine/src/gpu/ScenePublication.ts；GeometryPublicationColumns.ts；GeometrySceneDelta.ts；GpuScene.ts；GpuRenderWorld.ts；GpuNativeMaterialPublication.ts；GpuModelResidency.ts；SceneViewAdmission.ts |
| Release / Worker / 准备 | engine/src/assets/AssetRelease.ts；engine/src/loaders/loadAssetRelease.ts；engine/src/assets/codec/CookedAssetPreparation.ts；CookedAssetProtocol.ts；CookedAssetCredit.ts；workers/cooked-asset-worker.ts |
| Residency与Runtime直接交互 | engine/src/gpu/GeometryProductMultiRuntime.ts；GeometryPageScheduler.ts；GeometryPageStreamingRuntime.ts；GeometryQueryDirectory.ts；GeometryQueryWorkingSet.ts；VirtualGeometryResidency.ts；TextureResidency.ts；VirtualTextureResidency.ts |
| 启动composition与PSO | engine/src/render/pipeline/RendererCore.ts；engine/src/render/FrameCoordinator.ts；WorldRenderState.ts；engine/src/gpu/PipelineCompilationQueue.ts；PreparedPipeline.ts；engine/src/render/program/FrameProgram.ts |
| 新列式实现（拟新增） | engine/src/gpu/ScenePublicationSourceColumns.ts；ScenePublicationPrototypeTable.ts；优先在既有事务中使用，不新建全局Scene Manager |
| 显式合同 | engine/tests/contract/scene-publication.test.mjs；asset-release-activation.test.mjs；asset-release-range.test.mjs；asset-release-products.test.mjs；release-startup.test.mjs；offline-pipeline-credits.test.mjs；asset-worker-directory-lifetime.test.mjs；compute-pipeline-preparation.test.mjs；render-pipeline-preparation.test.mjs；view-frame-transaction.test.mjs |
| GPU验证 | engine/tests/oracle/source-publication-gpu.mjs；geometry-publication-batch-gpu.mjs；asset-release-gpu.mjs；framegraph-lifecycle-gpu.mjs；拟新增publication-column-startup-gpu.mjs与registry项 |
| 独立计时宿主 | validation/tools/run-geometry-startup.mjs；validation/labs/architecture-reconstruction/的Phase0薄宿主（拟新增）；示例main.ts只作输入合同核对 |

只有实际调用链受影响的文件才修改；本表列完整预期闭包，不能因为列出Residency就顺带重写池/页算法。现有独立Cook、release生成、资产和示例不属于本Phase默认修改范围；若必须改变公开API/示例调用，先在设计中具体说明范围并获对应授权，不能偷偷换场景参数。

### C. 执行步骤

**5A：列式输入和同事务原子发布。**

1. 为每个RenderSource capture保完整Float64 ids、u32模型/flag与完整f32 root columns，lease冻结到候选commit/abort；用prototype目录共享primitive/default-node×local仿射、材质/几何引用与bounds。保公开Mesh/ModelInstance API进入同一producer。
2. 用 sourceOrdinal/placementIndex/prototypeIndex/physicalSlot 等 typed 列替换 sourcePlacements 中的逐行 Placement/primitive 对象与字符串复合 key。数字复合身份保完整 source/generation/safe-integer id，Phase 1 不要求额外 WorldOrdinal。
3. 原source delta与affected反向索引驱动RowStore更新；beginDelta/undo/journal acknowledgment继续唯一owner，禁止另造第二份“增量表”。material/model revision影响集合通过反向表定位，静态无变更保持early return。
4. CPU 以有界批次复用 scratch 计算真实 root×prototype 矩阵和 motion；保 shear/镜像/退化，不换 TRS，不把 2M 矩阵全部再暂存一份。消费 Phase 1 的权威字段和 GPU dirty 派生合同，CPU shadow 是否缩小按本 Phase 独立算；记录 packing busy/yield/wall。
5. 候选在cooperative yield、IO、PSO等待期间若source变代，应完整取消/重试；publication原子更换所有成员/Material/Geometry/World witness。旧候选资源最后reader fence后回收，不先写穿已发布CPU shadow或GPU地址。
6. 删除旧sourcePlacements对象链和不再需要的clone/copyRecords分支，迁移其语义验证；完成5A独立CPU/RAM/真实GPU发布闭合后才进入5B。

**5B：完整成员目录与可证明ready-frontier。**

7. 复用Release认证startup index/Cells/Blocks目录建立完整成员/身份、bounds及产品需求；目录缺少保守信息的块按“可能相关”处理，必要时读全，不臆测空块。Pine全部32Cells与2,069,874运行时放置不变。
8. 对View、Light caster、Query Exact及材质/alpha支持域建立ready jobs，复用已有Range/Worker credits和PSO priority/4credit；依赖ready后才进入统一publication/encode，不能29,908image items无界Promise.all。
9. 暴露明确里程碑/availability合同：engine init、manifest、CPU decode/pack、geometry/material/texture/PSO ready、GPU upload、publication、first visibility、Preview、First Valid、First Complete、Full Residency、Settled。未完成支持域不能标full-profile完整。
10. IO/decode/PSO/upload允许重叠，GPU准备仍由同一个frame事务编码；不可新增effect/private submit或同帧GPU→CPU→GPU工作控制。记录critical path，不能把所有async busy相加当startup wall。
11. 快速转向/返回只改变需求优先级，完整World成员不删；旧generation响应回收、工作集pin/hysteresis/最后fence保持。detach/close/cancel必须还credits/leases，re-attach不得认领旧candidate。
12. 删除由旧“全prepare后才normal pacing”路径造成的冗余blocking，仅在完整支持域合同可证明的地方前移合法工作。若调用者仍主动await全prepare，其语义保留，不能把它改成返回未完成却不改API合同。5B完整闭合后独立裁决启动收益。

### D. 删除与ABI迁移

移除逐placement/primitive常驻对象、重复组合矩阵、无消费者的字符串key和中间copies；冻结source columns、完整身份和journal仍在。GPU继续Phase1 ABI，不再加GPU root/prototype/link常驻表。已有GeometryPublicationColumns稀疏事务、G5/Q5/Release/CAS、Page调度和worker协议必要语义不退休；只在确有调用变化时适配。来源资产不重生成，旧日志不回写。

### E. 测试、场景与闭合

G0～G12全部适用。5A：一批、多source、重复/独立prototype、53bit ID边界、增删改/尾移动、material revision、source代切换、motion settle、yield期间source突变、cancel/abort/retry，检查完整成员/矩阵/GPU lineage与旧同输入结果。检查frozen lease不持整个无关blob，raw/input/shadow/undo/retired/RSS分别计。

5B：冷Document/Device与warm attach分组；控制Range响应顺序、失败/重试、Worker credits、PSO等待、上传预算、关闭中断、快速换scene。First Valid/Complete的完整consumer域用事实校验，未ready GI unbounded不能填完整。使用Bistro/Sponza/Dungeon和存在时Pine/Zorah完整资产，CPUheap/GC/Worker/RSS、range bytes/requests/decoded duplicates、启动关键路径和后续steady frame分别报告。

大场景列式容量fixture可先验证2,069,874行无漏身份和有界batch，但不代替真实Pine coverage/纹理/多View/VSM/GI/启动。多View共享World/AS，不能重复解码/构建世界目录，也不能按main可见集删light/query需求。

### F. 通过标准

GPU成员、源身份、affine/motion、Exact/alpha/页面完整性与现有合同一致；静态无变更没有全scene扫描。heap snapshot证明确实删除O(N)主要JS对象/矩阵中间物化，新增typed列/prototype/undo/shadow全部计入RAM，CPU cold准备/GC和同质量First Complete有可归因改善。First Valid更早但First Complete变慢必须分别解释；不得只选择天空/Preview时间通过。稳定完整帧、上传bytes和GPU峰值无未解释回归，取消/恢复无泄漏或旧source发布。

### G. 停止/回退条件

冻结/undo原子性、完整成员、lease/fence或credits不闭合立即停止。候选source全替换导致RAM峰值失控、列索引/packing比旧路径更慢、First Complete回归时重裁对应单元；5A可独立保留已闭合收益，5B不强上。缺Pine/Zorah真实资产不伪造规模资格，也不自动Cook/Repack补数据。

## 9. Phase 6：Transparency Coverage输出需求切片

### A. 目标

实施设计§10推荐局部B。保四个packed u32近层、weighted tail、独立nearest temporal与2/3个packet消费phase。只删除insert/temporal不需要的材质输出依赖和phase无用字段/绑定；先确认driver DCE是否已等价，若无真实剩余成本则关闭研究，不强行改写。

### B. 预计修改范围

| 分组 | 当前文件 / 拟新增 |
|---|---|
| 材质生成/Program key | engine/src/material/AppearanceGraphCompiler.ts；AppearanceGraph.ts；AppearanceRuntimeInputs.ts；engine/src/gpu/AppearanceProgramRegistry.ts；GpuNativeMaterialScene.ts |
| 透明owner/packet消费 | engine/src/render/surface/NativeTransparency.ts；engine/src/render/ViewGeometryExecution.ts；engine/src/render/program/FrameProgram.ts；FrameProgramBindings.ts；FrameProgramLowering.ts |
| Shader | engine/src/shaders/native_transparency.ts；native_material.ts；native_material_products.ts；native_surface_frontend.ts；view_geometry_packet.ts；native_packet_visibility.ts |
| 合同与GPU | engine/tests/contract/transparency-m2.test.mjs；native-material-bindings.test.mjs；native-material-products.test.mjs；engine/tests/oracle/transparency-wboit-gpu.mjs；transparency-quality-gpu.mjs；transparency-working-set-gpu.mjs；transparency-fragment-feedback-gpu.mjs；transparency-m2-renderer-gpu.mjs |
| 新验证（拟新增） | engine/tests/oracle/transparency-coverage-demand-gpu.mjs；tools/gpu-oracle/registry.mjs对应条目 |

### C. 执行步骤

1. 从当前insert/temporal的实际需要alpha输出反向求图依赖，逐node核非线性/texture-driven UV、sampler/LOD/导数/alpha coverage和VT feedback；shade继续完整图。先对比生成WGSL与真实counter，判定显式切片是否优于已有DCE。
2. compiler支持required outputs/geometry needs签名与公共CSE；Program key按unique图/profile/所需输出，不按材质实例生成。共享数学表达与sample顺序保持，不能删alpha间接依赖或改变coverage阈值。
3. insert/temporal使用coverage-only profile和最少真实输入；shade使用完整profile。按phase字段活跃性调整packet reader和bindings，保四层depth/transmission编码、FP32 reveal、near color/refraction及最近receiver。
4. 保全部window insert完成后才shade，再可选temporal的顺序；不缓存sum(all packet refs)常驻大buffer，不把phase重放说成重新freeze三次。若调节packet字段，所有真正consumer/容量/overflow一起迁移。
5. FrameProgram/Bindings/Lowering、PSO/cache key、资源账与dispose一起闭合。附件仍44P/64P，不以“删除全图”推导减少层表allocation。
6. 删除未被任何phase读取的旧生成字段与binding，退休旧全图非shade入口；独立oracle可保持完整图alpha参考。没有可证明收益则不切生产，保当前完整正确架构。

### D. 删除与ABI迁移

只退休非shade无用依赖/字段，不删除四层、weighted tail或temporal pass，不改alpha排序、raster depth规则和Shader profile质量。不降低layer count、不实现PPLL、不引入全packet缓存。只有实际消失的字段/资源计入节省；编译器原已DCE的工作不能再记一笔收益。

### E. 测试、场景与闭合

G0～G12全部适用。使用独立完整材质图alpha对照，覆盖常量/纹理alpha、纹理驱动UV、normal/coat与alpha共享子图、VT miss/feedback、不同sampler/mip、animated transform和高频边。四层附近、超过四层、相同深度tie、跨window透明交错、强weighted tail、折射、近面/opaque遮挡、nearest temporal、FSR reactive、Weather camera-to-depth全部保原结果。

Bistro玻璃/透明覆盖fixture、Sponza/Dungeon复杂透明与Weather组合；Pine植被主要可能是MASK，不能当所有植被都是BLEND或拿它替透明验收。静态/运动检查ghost/near order/tail和完整HDR。记录各phase selection/packet/raster分别次数、draw/dispatch、材质/alpha samples、VTfeedback、PSO冷compile及完整透明到Resolve/FSR的GPU/CPU/memory。

### F. 通过标准

同输入alpha/排序/near/tail/refraction/temporal/VT反馈保持；Program数不随材质实例增长。非shade真实工作减少并在完整链取得超过噪声的净收益，新增编译/PSO/CPU税有界；附件44P或64P、layer count与phase数如实记录。若原driver DCE已同效、帧时差处噪声内，结论为“无值得切换的优化”，关闭Phase研究不宣称性能通过。

### G. 停止/回退条件

任何alpha差异、VT请求漏失、近层顺序/weighted tail错误、最近depth拒绝远层、Temporal ghost立即停止。若切片变体和新bindings增加CPU/driver RAM却无净收益，保原生成路径，不能再用2层、低精度或删temporal补收益。

## 10. Phase 7：按当前证据裁决的局部优化，非新一轮架构重构

### A. 目标

Arch07～10及FSR/FrameGraph主体保留。只处理Phase0～6真实数据证实的有限成本；本Phase可合法得出“无值得实施项”。每个候选先单独Cost Card与producer→consumer闭包，再获对应单元授权；不能因为排了Phase7就自动重造VSM/SSR/AO。

### B. 条件性范围

| 候选 / 保持项 | 当前准确入口 | 进入实施的必要新证据 |
|---|---|---|
| VSM空window/重复准备/复用域 | engine/src/gpu/GpuVsmGeometryAbi.ts；engine/src/render/vsm/VsmGeometryRaster.ts；engine/src/render/ShadowGeometryWork.ts；engine/src/shaders/vsm_receiver_demand.ts；vsm_caster_invalidation.ts；vsm_prepared_raster.ts | 当前C分布、dirty/receiver/caster/raster域、1+C内部scope及真实总时间，证明不是历史60chunk问题 |
| SSSR缓存miss/写域 | engine/src/render/reflections/SssrRuntime.ts；SssrAbi.ts；engine/src/shaders/sssr_work_prepare.ts；sssr_temporal.ts；sssr_spatial.ts；engine/src/gpu/GpuBindGroupResourceCache.ts | 已有128缓存的真实miss/evict/encoding税；clear可删须全域valid/invalid writer证明 |
| AO输入读取/资源寿命 | engine/src/render/ao/XeGtaoPreparationPass.ts；XeGtaoMainPass.ts；XeGtaoTemporal.ts；XeGtaoFilterPass.ts；engine/src/shaders/xegtao_preparation.ts；xegtao_filter.ts | 同final-depth版本与不同归约数学的真实重复source load；不能只因都叫depth而合产品 |
| Graph/cache/scratch | engine/src/framegraph/FrameGraph.ts；CompiledFrameGraphCache.ts；GPUCommandContext.ts；engine/src/render/program/FrameProgramLowering.ts | 同extent/profile稳定帧cache miss与未重叠寿命、合法usage-scope，证明小改有净收益 |
| 可选Bloom→Present局部链 | engine/src/render/passes/BloomPass.ts；engine/src/render/surface/SurfacePresentPass.ts；DisplayColorGrading.ts；engine/src/render/temporal/GpuRadiometryPass.ts | 先核准确文件与meter/export/debug全部consumer；理论删8P产品的完整链收益，不作为必做项 |
| 必须保留 | 当前G5/Q5、Offline Cook、SSSR Low/Prefilter/Reprojection、AO Fast半率低样本、FSR3全链和NativeSeed | 本轮不改变算法/profile/精度，不Adaptive，不恢复B++，不统一history |

表内入口已按当前树核对；实施时仍须重新核对真实直接consumer。Bloom仅为条件性研究项，消费者不闭合就不施工。

### C. 执行步骤

1. 从新当前基线取一个具体热点；记录其完整owner、consumer、count、时间、bytes与原质量失败。其余分支关闭，避免多项同时改无法归因。
2. 比较保留/局部改造，计新增classify/scan/cache/resolve/alias管理和CPU税；只有理想净收益为正且现实工作量可能超过break-even才实施。
3. VSM保receiver完整支持域、dirty-domain/page commit/atlas filtering与caster集合；不改quarter采样、不漏Fog/多View/半影。SSSR/AO保持固定rate、样本、Reprojection/Prefilter/Temporal/filter与IBL replacement。Graph不管理Shader微调度，不引新submit。
4. 新producer→全部consumer一次切换并删除失去consumer的中间资源。Pass融合必须保全局dispatch依赖、寄存器/occupancy税；不把同pass多dispatch叫删kernel。
5. 完整局部单元闭合、同条件配对通过后结束；未见结构性问题的模块保持。更新已有相关设计/来源记录，不追加重复框架或长驻A/B路径。

### D. 删除与ABI迁移

没有预授权的全模块删除清单。仅删实际替换且无consumer的资源/绑定/节点；保持Seed/FSR/SSR/AO不同接受域历史与完整身份。不得删必要clear、depth语义或光照能量项换帧时，不改Offline/Release ABI。

### E. 测试与闭合

所有适用G0～G12；先实际涉及的显式合同与最小GPU oracle，再完整owner/真实组合。VSM用engine/tests/oracle/vsm-local-invalidation-gpu.mjs、vsm-jitter-support-gpu.mjs、vsm-shadow-receiver-gpu.mjs、vsm-quality-contract-gpu.mjs与contract/vsm-instance-semantics.test.mjs。SSSR用contract/sssr.test.mjs及oracle/sssr-algorithm-gpu.mjs、sssr-production-gpu.mjs；AO用oracle/xegtao-sampling-gpu.mjs、xegtao-temporal-gpu.mjs、ao-lighting-consumers-gpu.mjs。Graph用unit/framegraph-executor.test.mjs、oracle/framegraph-lifecycle-gpu.mjs。以上路径均在engine/tests/下，执行时显式指定受影响条目，不宽泛扫整类。

测Bistro受控开关/近景、Dungeon全组合、多View/移动与camera外caster；Pine/Zorah容量同先前约束。GPU时间必须是当前C与feature，不能沿用旧2.685ms。对alias验证同一usage scope/last reader与resize/abort，不只证明分配byte相等。

### F. 通过标准

每项独立证明完整consumer链净收益超过噪声、质量/正确性/容量不变、CPU与峰值无未解释回归，且删除旧无consumer工作。没有此证据的项“不实施”，不列成性能成果。

### G. 停止/回退条件

任何语义/光照/缺页/history错误、缓存膨胀、alias冲突或净回归停止。反复需要新cache/queue补救而无成本证据时终止该方向，保成熟核心，不扩到RenderGraph或VG重写。

## 11. 最终全量集成、场景资格与交付

### 11.1 本轮实际可达性与后续测试矩阵

2026-11-16仅做文件存在性检查，**没有启动场景**。存在release.json不证明包/纹理/路径/host完整，也不证明图像通过。

| 场景 | 当前可达路径与状态 | 必须验收 |
|---|---|---|
| Bistro | .local/assets/bistro/release.json存在 | 远/近/静态/道路连续移动；SSR/AO/VSM/FSR单开关与完整profile；材质覆盖与完整帧 |
| Sponza | .local/assets/sponza/release.json存在 | GI ray tape/多帧/完整组合、透明/反射/相机cut |
| Dungeon | .local/assets/dungeon/release.json存在 | GI/局部灯/天气/透明全组合，静态/orbit/快速转向 |
| Pine Forest | .local/assets/pine-forest不存在；旧D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-full-cook-v1也未找到 | 全32Cells/17Products/2435Pages/2,069,874实例、植被coverage、29908图像、cold/complete/settled、多View/caster/Query容量 |
| Zorah VG | .local/assets/zorah不存在 | 完整Release/1.627B源几何身份、LOD/HZB/快转/返回/页长尾；同包同SSE，无子集冒充；GI unbounded单列容量资格 |
| Weather Valley / 独立Weather宿主 | 使用现有weather/fog Renderer oracle输入或核实后的真实场景，尚未运行 | Clear/Cloud/Fog/local volume/全exception、反射/透明、风动/日月/曝光与history |

真实示例入口为examples/integrated/bistro-texture-compression/main.ts、sponza/main.ts、dungeon-warkarma-texture-compression/main.ts、pine-forest/main.ts、zorah-virtual-geometry/main.ts（后四个短路径同属examples/integrated/）。只从它们取得场景/相机/feature合同；独立宿主可配置受控矩阵但必须明示与示例差别。禁止运行Pine prepare.mjs来补资产，因为它会写verification/重新发布；资产恢复/生成属于另一次明确授权。

### 11.2 集成A～G

**A 目标：** 所有已采纳Phase在同一最新源码/同build/同device/同完整profile中运行，证明局部收益没有因新资源/重复准备在全局抵消。缺失场景/未支持profile保持未通过，而不是缩矩阵。

**B 范围：** Phase0薄runner、现有显式oracle/host与受影响capture schema；新生产文件只允许处理真实集成错误，不在此阶段擅自开启下一轮算法重构。每个错误定位到原owner，按原失败分类修根因并重跑原失败/受影响组合。

**C 步骤：**

1. 重新记录Git/dirty/source/build/ABI/release与设备；新鲜typecheck/build:test、全部受影响profile compilationInfo/Validation后，先最小完整FrameGraph→production GPU消费，再全场景。
2. 建基准组合：Native scale1稳定full-rate、SSSR Low+Prefilter/Reprojection、AO Fast half、VSM、GI、物理Atmosphere/Cloud/Fog、透明与FSR分别受控开关和全开。保证全组合真实准入，不能由Feature flag存在推断已执行。
3. 逐scene/pose/path记录cold/First Valid/First Complete/Full Residency/Settled及steady正常/时间戳窗口；完全同条件对照原基线。场景加载/相机输入失败保原件，不能挑成功片段拼P95。
4. 一World两Camera、main+BLEND共享事实、独立Light caster、两World、可见域外Exact/alpha、View resize/close、scene快速替换、streaming迟到/淘汰恢复、abort/retry、受控device loss全部覆盖。
5. 以事件时间线重建live+candidate+retired+scratch/staging联合峰值，GPU资源ID去重、CPU shadow/source lease/Worker range/decoded RAM全计；目标2060联合准入预算与实际Chrome GPU/系统压力对照，不拿逻辑6GiB等同物理保证。
6. 画质保整数集合、geometry/alpha覆盖与ray状态精确；浮点按现有独立数值标准、HDR/normal/motion/SSSR/GI/Weather时域ROI和完整运动序列裁决。森林已有coverage失败单列；不能将旧缺陷标新通过，也不能新增损失。
7. 建长期稳定测试：建议静态/连续移动各至少10分钟，记录实际成功帧/内存斜率/页队列收敛/设备热状态；性能正式窗口仍按§2预登记。建议20次resize/feature切换/scene detach-re-attach循环作为生命周期压力，不将建议次数变成减少必要语义的理由。
8. 汇总每Phase机制成本与完整帧delta，检查收益没有重复累计；保全部failed/unsupported/pending结果。没有2060当前GPU证据的数字仍Unknown；1650单列，不按带宽比折算2060。

**D 删除复核：** 全树直接引用确认336B frame、旧176 GPU source、独立opaque-directional product/full texture、旧packed tracing复制/长期leaf-node links、full weather endpoints与旧非shade无用材质输出确实不再生产。若某Phase被净收益门槛否决，则相应成熟旧单链完整保留，并同步修订最终采纳范围；不能同时宣称“全部已重构”和“未通过仍两路”。

**E 测试：** G0～G12全关闭，受影响显式合同、GPU oracle、独立reference与每场景host结果分层列出。不能只写一个npm test退出码；source/build新鲜度、WebGPU error、GPU/CPU、内存、画面、streaming和退休都需各自证据。测试工具/计时本身的扰动独立报告。

**F 通过：** 所有采纳单元唯一production ownership、同质量/同成员/同Exact/同Streaming语义、目标device准入和联合峰值有界；完整场景P50/P95及GPU/CPU改善超过噪声且无未解释回归。未取得Pine/Zorah原件或完整Query容量不支持时，只能交付“已实现/已验证子集+明确缺口”，不能宣布大规模全效果资格。保留模块没有新性能证据就不列收益。

**G 停止：** source/release不可比、完整profile不支持、质量/Exact/漏工作/生命周期错误、峰值/队列无界或全局净回归时，停在当前模块，按数据重新裁决，不自动推进更多架构。回退只处理完整受影响单元并尊重用户未提交改动，不自动reset或恢复退休backend。

### 11.3 后续实际命令的使用规则

本轮未运行任何以下命令。实施者可在相关单元连通后使用当前package scripts：npm --prefix engine run typecheck、npm --prefix engine run build:test；validation改动再npm --prefix validation run typecheck。合同测试应显式列engine/tests/contract/<本Phase文件>；GPU oracle按tools/gpu-oracle/registry.mjs实际条目/CLI能力调用，不猜测批量参数。GPU作业串行，使用隔离host，输出唯一目录并保留原失败。

不因文档写了命令就运行Cook、Repack、Release、generate stress资产、依赖安装或更新锁文件。原件缺失先记录并等待相应资产授权；没有真实输入就没有该场景通过结果。

## 12. 阶段交接和最终设计边界

每个Phase结束只交接一份轻量结果：实际源码/dirty/build/release身份、采纳架构/已删旧owner、producer→consumer闭合、相关测试及原失败、画质结论、GPU/CPU配对统计、Memory与容量上界、未运行/unsupported项、与下一Phase的接口。写入已有模块实施记录和唯一run artifacts，不再建一套progress治理体系。

预计难度：Phase1与3最高，所有直接consumer/AS身份/银行/退休均需完整闭合；Phase4次高，端点接受域、不同传输方向和全域写最易错；Phase2代码面积较小但shader布局/寄存器风险高；Phase5偏CPU/RAM/异步事务，Phase6中等且可能没有DCE之外的净收益；Phase7有证据才启动。工期没有真实团队速度/driver测量依据，不编造日数。

最终应采纳设计中有证据降低**整个 Consumer 链路**成本的单元。Phase 1 必须证明完整链路净改善超过噪声，不能以“只省容量且性能持平”验收。**Phase 0 已提交；Phase 1 按用户要求暂停并保存检查点，性能未通过、最新主树有已知WGSL失败。128B热行代表实验停止，不全量迁移，不进入Phase2。当前问题与重试以§4.G为准，后续先讨论再获授权。**
