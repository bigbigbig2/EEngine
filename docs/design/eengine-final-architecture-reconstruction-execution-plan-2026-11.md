---
id: eengine-final-architecture-reconstruction-execution-plan-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-final-architecture-reconstruction-design-2026-11.md
    - engine/src/gpu/GpuScene.ts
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

日期：2026-11-16。设计authority：[完整架构设计](eengine-final-architecture-reconstruction-design-2026-11.md)。源码基线：master@7e62395e472f66640a5814ec1c42afaf4d82494f，D:/code/EEngine - 副本。

**状态更新（2026-11-16）：Phase 0 已有部分实施与采集；用户现要求停止测试并收敛为单个 Bistro 固定机位。** 实际执行、改动、失败及缺口统一记录在§3.H～K。本次更新仅整理文档和已有数据，没有重新构建、测试或启动浏览器。Phase 1及以后均未开始；只保留计划，不构成自动推进授权。文档按用户明确要求放docs/design/，不另建重复progress文件；不commit。

## 1. 总体路线、范围与实施纪律

推荐顺序0→1→2→3→4→5→6→7→最终集成。基础数据ABI先于所有GPU consumer；Publication cold对象化虽重要，但不阻止Phase1先替换每View大表。Phase3依World witness，不依Surface颜色结果；仍串行施工和GPU验证。只有用户明确连续授权才跨Phase，单阶段完成停在下一边界；当前停在Phase 1边界，不自动实施。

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

**单Bistro/GTX 1650 Ti的部分基线及采集工具已建立；Phase 0收敛并停止，不宣称全量能力/质量验收通过。** 现有记录可用于同源码/同设备条件的归因参考。未完成项见K，不因缺项追加测试。Phase 1尚未开始，也不由本次记录更新自动授权。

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

**交接状态：Phase 0范围已收敛、现有结果已记录，测试已停止；Phase 1未开始。** 不宣称本轮优化了渲染性能，不把诊断改动视为实例/Shader架构实施。

## 4. Phase 1：World / Camera / Light Instance完整ABI替换

### A. 目标

闭合设计§5：World256+Bounds48、Camera Clip64/Map8/Index4、共享Opaque/BLEND相机域、独立Light caster域、Query完整World语义。删除source/frame副本混合，保完整身份、motion/normal与单一生产ownership。

### B. 修改范围与ABI直接消费者

以下路径相对仓库根；均已在当前树确认。除标“拟新增”外不使用历史文件名。

| 分组 | 预计涉及文件 |
|---|---|
| ABI/源表/容量 | engine/src/gpu/GpuInstanceAbi.ts；GpuFrameInstanceAbi.ts；GpuVisibilityKeyAbi.ts；GpuScene.ts；GpuRenderWorld.ts；GraphicsContext.ts；InstanceSlotTable.ts；GeometryPublicationColumns.ts；engine/src/assets/geometry-product/GeometryProductWorkload.ts |
| 新owner（拟新增） | engine/src/gpu/WorldInstanceAbi.ts；WorldInstanceArena.ts；engine/src/render/ViewInstanceSet.ts；engine/src/shaders/world_instance_derive.ts；view_instance_admission.ts |
| 几何执行 | engine/src/render/ViewGeometryExecution.ts；ShadowGeometryWork.ts；ShadowMeshletBounds.ts；GeometryTraversalPlan.ts；GeometryTraversalFrustum.ts；passes/PackedVisibilityPass.ts |
| 材质/像素owner | engine/src/render/surface/NativeSurface.ts；NativeExecutionBins.ts；NativeExecutionTiles.ts；NativeTransparency.ts；engine/src/render/lighting/OpaqueDirectionalLightPass.ts；LocalLightWorkGenerator.ts |
| GPU Scene/Query输入 | engine/src/gpu/GeometryQueryInstanceSnapshot.ts；GeometryQueryTransforms.ts；GeometryQueryCoverage.ts；GeometryQueryWorkingSet.ts；engine/src/render/rayquery/WorldRayScene.ts；WorldRayMaterial.ts；WorldRayBindings.ts |
| 其他直接owner | engine/src/render/ao/XeGtaoTemporal.ts；gi/surfel/SurfelGiScreen.ts；environment/CloudDemand.ts；vsm/VsmGeometryRaster.ts；temporal/NativeTemporalSeed.ts；WorldRenderState.ts；ViewRenderState.ts |
| Frame接线 | engine/src/render/program/FrameProgram.ts；FrameProgramBindings.ts；FrameProgramLowering.ts；engine/src/render/pipeline/RendererCore.ts |
| 实例/visibility shader | engine/src/shaders/view_geometry_instances.ts；view_geometry_selection.ts；view_geometry_packet.ts；native_packet_visibility.ts；resident_surface_reader.ts；surface_geometry_completion.ts；native_surface_frontend.ts；native_surface.ts；native_execution_bins.ts |
| 其余shader | engine/src/shaders/opaque_directional_light.ts；native_transparency.ts；local_light_work.ts；shadow_meshlet_bounds.ts；surfel_visibility.ts；xegtao_temporal.ts；vsm_geometry.ts；vsm_prepared_raster.ts；render_debug_view.ts；native_temporal_seed.ts |
| targeted合同 | engine/tests/contract/scene-publication.test.mjs；view-geometry-products.test.mjs；frame-program.test.mjs；geometry-query-instance-snapshot.test.mjs；vsm-instance-semantics.test.mjs；native-surface.test.mjs；xegtao-directional-product.test.mjs |
| GPU验证 | engine/tests/oracle/view-geometry-coverage-gpu.mjs；view-geometry-window-gpu.mjs；native-surface-frontend-gpu.mjs；xegtao-temporal-gpu.mjs；source-publication-gpu.mjs；framegraph-lifecycle-gpu.mjs；拟新增world-view-instance-gpu.mjs与registry项 |

未来实际开工先对GpuFrameInstanceAbi/EEngineFrameInstanceRecord/instance_slot全部引用做一次闭包核对，把新发现的直接consumer加入同一单元；不能仅改此表漏后续import，也不因名称相似扫描整类测试。Offline GPU source176若没有真实磁盘consumer就退休；若发现仍有序列化consumer，先核合同，不无授权改Release。

### C. 连续实施单元

**1A：纯ABI、capability与资源owner。**

1. 固定World256逐字段offset、Bounds48、ViewClip64/Map8/Index4/Control64、u32 sentinel与epoch wrap；生成CPU pack/independent unpack和WGSL声明，字段typed不bitcast成Float32身份。
2. 实现World-local稳定Ordinal和physicalSlot/完整lineage映射；所有删除/reuse/wrap在last-reader fence后推进，source Float64 ID不截断。Bounds以完整值/身份revision共享，dynamic/custom保独立entry。
3. 实例arena1/2/4-bank按Phase0可行性准备，World区间唯一、相机slice有限；记录active/reserved/retired/old+new。创建前完整资源布局准入，不在Shader做越界clamp。
4. GpuScene权威CPU shadow保160B字段，GPU derived96B独立写域；沿现有journal/encoded upload/commit/abort，不先覆盖旧异步candidate。World mutation serial与source epoch匹配每consumer。

**1B：World derived / Camera admission / Light域。**

5. dirty current/relative affine生成原f32 cofactor；motion settle与invalid determinant沿旧规则。D=0跳derive，D>0完整更新受影响行；没有新增full-scene扫描。
6. Camera 64lane保守frustum admission+组prefix/atomic reserve+clip/map/index，args独立1WG；所有lane到barrier；N>64×65535用2D dispatch。容量默认N，不谎称按GPU count即时收缩。
7. map由viewEpoch验证，inactive/未写不能被消费；世代wrap冷clear、abort不复用错误stamp。保near-plane、mirror、shear、jitter、all-LOD conservative bounds与late recovery。
8. Opaque/BLEND共用同CameraInstanceSet，route/transparent SSE0各自执行；Light不从main可见域取caster，保独立shadow dirty支持域；Query从完整World事实取数据。

**1C：全部consumer原子迁移。**

9. selection、packet、raster、winner/attribute、bins、Sun、LocalLight、AO motion、GI receiver、Cloud demand、transparent temporal、VSM/debug全部改helper访问新World+View事实；完整Key的instance字段转WorldOrdinal并保持source lineage对照。
10. FrameProgram产品、Bindings profile、Graph导入/版本/资源寿命、GPU容量证明与cache key一并切换；去掉全局Device high-water决定每View allocation的路径。
11. 迁移Query snapshot/transform只替输入ABI，Phase3前保现有AS算法与Exact/alpha状态，不临时接旧176缓冲。传统公开Scene API仍走相同World producer。
12. 修相关编译，检查所有consumer完整written域/invalid/reset，再执行本单元集中检查。通过后删除旧文件/旧owner依赖，不阶段性把production consumers分两路。

### D. 删除与替换

- 删除GpuFrameInstanceAbi.ts中336B结构/声明及view_geometry_instances旧全量source-copy kernel，若文件仅余旧实现则删文件。
- GpuInstanceAbi.ts保真正仍需的flags/公共数学入口，旧GPU176 source布局被新World ABI替换；不要为旧测试保隐藏176 production buffer。
- 删除ViewGeometryExecution独立336实例分配、opaque/transparent/shadow重复begin freeze、相关budget/reader和老bindings。保每角色真正不同的selection/packet/feedback/Light数据。
- 退休相关表示测试，新增owner直接验证原normal/motion、完整identity、abort/retry语义。旧pack数学可作为oracle局部reference，不导出旧renderer backend。

### E. 测试、场景和闭合

G0～G12全部适用。先一个最小真实GPU输入覆盖u32高位、f64源ID边界、镜像/shear/近奇异、normal/motion/cofactor与独立CPU预期；再验证两个Camera不共享clip、一个Camera opaque/BLEND共享事实、相机外caster仍有阴影、Query看见相机外Exact对象。验证N=0/1/64/65、稀疏physical slots、两个World、max dispatch二维、epoch wrap、完整容量边界/拒绝、candidate取消、两帧in-flight与old/new峰值。

先显式合同与world-view-instance新oracle，再复用view-geometry-coverage、native-surface-frontend、xegtao-temporal、source-publication和framegraph-lifecycle的受影响条目。大模块连通后新鲜build:test与相关GPU production宿主；Bistro全组合、Dungeon移动、多View；Pine全2,069,874实例/同SSE/八机位、Zorah完整成员若可用。不能用2M重复同三角形fixture代替森林质量，但该fixture可独立验证容量。

### F. 通过标准

完整源身份/成员/coverage/Exact断言保持；不因新Ordinal改变而放弃源级集合比较。新ABI所有直接consumer无旧buffer；单Camera默认内存符合设计公式，World增64N、Bounds最坏48B与map税全部入账；静态camera producer traffic/dispatch counter与模型匹配，完整CPU/GPU链净改善且无未解释P95/峰值回归。主/透明/影子条件明确，不以虚构三副本作为基线。目标profile在实际limits内创建；所有真实scope零validation error。

### G. 停止/回退条件

相机外caster/Exact丢失、normal/motion/identity错误、FrameGraph别名冲突、epoch/writer/fence不闭合立即停止，不以“性能待集成”延期。若新map/derive税大于省下成本或峰值不受控，保留证据，暂停切换并重裁数据表示。回退是恢复一个完整、已验证的Git层单元，不做运行时old/new桥；不得擅自reset用户修改，未提交阶段通过精确反向patch/审阅处理。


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
2. 用sourceOrdinal/placementIndex/prototypeIndex/WorldOrdinal/physicalSlot等typed列替换sourcePlacements中的逐行Placement/primitive对象与字符串复合key。数字复合身份保全部source/generation/safe-integer id，不把ID塞32bit。
3. 原source delta与affected反向索引驱动RowStore更新；beginDelta/undo/journal acknowledgment继续唯一owner，禁止另造第二份“增量表”。material/model revision影响集合通过反向表定位，静态无变更保持early return。
4. CPU以有界批次复用scratch计算真实root×prototype矩阵和motion；保shear/镜像/退化，不换TRS，不把2M矩阵全部再暂存一份。输出Phase1 World权威160B字段，96B GPU派生不做CPU shadow；记录packing busy/yield/wall。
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

最终应采纳设计中可证明降低**整个Consumer链路**成本的单元。若高风险候选被数据否决，保完整成熟单链并据证据收缩采纳范围，绝不以切换完成率代替性能/质量结果。**设计初稿时仅新增两份文档；随后Phase 0已做§3所列诊断/工具改动。当前按用户要求停止测试并收敛为单Bistro/GTX1650 Ti记录，Phase 1未开始。Shader、实例ABI、资产和场景参数未改。**
