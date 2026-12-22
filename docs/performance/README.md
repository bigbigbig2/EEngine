---
id: performance/readme
state: current
verifies:
  files:
    - AGENTS.md
    - docs/MASTER.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/architecture/native-shading.md
    - validation/labs/architecture-reconstruction/run.mjs
    - validation/labs/gi-visual/gate.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/quick/run.mjs
---

# 实时画质与性能测量规约

[总控](../MASTER.md) · [Runbook](../design/eengine-universal-runbook.md) · [架构与测量反例](../design/eengine-universal-rendering-2026-12-22.md)。本页定义怎样裁决，不保存任务状态。原逐机位表及全部未决项已冻结在 [迁移前账本](../history/pre-universal-2026-12-22/performance/README.md)，不再用其状态列推导通过。

## 1. 同一证据身份

记录 commit 和 dirty 输入指纹、场景/资产/材质/灯/天气、设备实际启用能力与版本、shader 入口与布局、输出/内部/DPR、轨迹/抖动/随机流、曝光/显示、时间戳可用性与样本集合。冷启动、稳态、受控诊断、自然连续帧分开。缺帧、跳过、重复、陈旧、隐藏降级和无法解释的混合域都不能通过。

原始收据放 `.local/validation/<Task>/<run-id>/` 或工具原目录，保留命令及 hash、失败和负控。阶段收口在下表追加一行；原始 JSON 不放 repo。跨机若只有摘要、无原件且不能重现，相关结论退回缺证，不以先前 PASS 顶替。

## 2. 实际工作与下界

每个 kernel 列最少必需、实际、重复和未知工作量，按活跃像素/射线/页/时间事件统计。归一化需有实际测量或明确假设。对可重叠工作取各资源下界最大值，按真正串联的依赖求关键路径；分别列额定上界、可持续校准和软件经验模型。

~~~text
T_floor = max(Bmin_DRAM/BW, Bmin_L2/BW_L2, Wmin_ALU/rate, Wmin_SFU/rate, Wmin_TEX/rate, ...)
eta = T_floor / T_measured  （同设备、同样本、同定义；未知量只给有依据的部分下界）
~~~

逻辑读写不等于 DRAM；不同 ISA 代理不能证明 spill；空 dispatch、barrier 与翻译层开销要实证，不抬高地板。每帧先以实际 scopeId、occurrence、variant、serial 关联并集和差额，再取分位。CPU encode、GPU command、production union、rAF 分列。无 timestamp 不报 GPU 净胜，未知校准不伪造 η。

## 3. 五个证据维度

| 维度 | 需验证 | 不接受 |
|---|---|---|
| P1 稳态 | 同输入 A/A 建噪声，串行 ABBA 含新增 producer、清理、同步及跨模块影响；实际消费、有效工作与总时间同列 | 截断 Top N、单核速度比、旧回归容差代替净胜 |
| P2 变化 | 甩镜、开灭灯、刚体、WPO、流送、页替换、切换重叠；真实在途帧 P50/P95/P99/Max、事件窗口与 history storm，保留最坏样本 | 等 GPU 的步进录像冒充实时、拖慢 P50 美化比值、删失败帧 |
| P3 加载 | 独立冷 profile；导航、下载、解码、上传、关键 PSO DAG、首完整材质、请求状态真正消费、view-settled 和后台排空分别取证 | 旧画面继续出帧、只量材质子集、承诺未真正消费的 ready |
| P4 工作集 | 唯一 backing 去重，预留/新旧代/上传/在途、实际峰值与 10 分钟漫游；关闭在末次消费者 fence 后 0 额外 Pass/Byte、无专属工作 | 从绑定限值反推 VRAM、把逻辑账当 OS 零换页、把可选资源算成共享常驻 |
| P5 观感与物理 | 真实运动时间、事件响应、局部结构、高光/遮挡/介质、分量和材质账、视觉切片；JOD/FLIP 报各机位/序列与最差 ROI | 只凭全图均分通过或否决；对 T2 的结果冒充 T1 |

## 4. 发布与停止条件

- 物理红线：黑场零源、身份无损、无队列/闭包静默丢失、灯光单位与能量归属正确、无遮挡穿透和显著闪烁鬼影，最终物理输出无非法值。保留单弹/闭合多弹白炉 1±3% 且无系统增益、五主项内部闭合误差 ≤0.1%；按同域同像素集，零项用预声明绝对容差，不代表外部 Cycles 每项同样误差。
- 视觉判据依架构书 §7。保留实际版本的 14 项现象键、每项检测或不适用依据、原图/FLIP 热图、1:1 与 4× 裁片、最坏区域与时间曲线；空卡/缺必需项不得通过。固定曝光查能量，自动曝光另验响应。独立 T1、冻结 T2、T0/T3 分列。分数是警报，若有差异须记录影响、盲审/自噪、适用范围与净收益；可见退化、未校准或无法排除伤害就停止，不降阈值。
- 性能验收绑定声明的能力、场景和工作集包络，应用时延/内存目标事前登记，不从设备名生成。每个维度独立裁决，不能以吞吐抵消正确性。复验声明范围未覆盖、缺关键数据或无法建立噪声界时不签发总通过。工具原 verdict 与产品结论分列；迁移前只作原始诊断，R0 按 Runbook 修门禁聚合。

### 动态缺陷和迭代成本

- 每条事件按[架构书 §14](../design/eengine-universal-rendering-2026-12-22.md)报告轨迹、主域/叠加标签、有效帧对与排除原因、最坏 ROI、持续时间、首次异常信号和复现指令；分列闪变、锐度/噪声、位置残差、拖尾及呈现帧间隔。静态达标或整片均值不能覆盖局部失败。每个已确认问题绑定失败与修复收据；未定位不宣称修复。
- 把测试墙时与产品 GPU 时间分账。每轮记录排队、准备、采集、参考命中/重建、分析与产物字节；只有输入未变且身份匹配的参考可以复用。快检未判定只升级最小缺项，不自动全量。单卡运行预算见 [Runbook](../design/eengine-universal-runbook.md#只测本次决策需要的证据)。

## 5. 阶段收据与分账入口

| Task / 输入身份 | 命令与原始收据 | 影响域、同条件差额、视觉结论、未覆盖 |
|---|---|---|
| 架构现场快照（非施工结果） | [测量条件及收据索引](../design/eengine-universal-rendering-2026-12-22.md) §1、§10–11 | 只作归因和反证；不能结算新实现 |
| R0.18 求交候选与材质短测（未闭合） | `gpu-oracle glass-hit-identity` 与 `gpu-oracle core8-alpha-trace`，收据 `.local/validation/R0.18/core8-alpha-candidate.json`、`.local/validation/R0.18/core8-native-alpha.json`、`.local/validation/R0.18/glass-alpha-optical-passed.json` | 求交记录 56 例通过；原生 Alpha 对照覆盖七条实纹理射线、镜像/旋转、预算耗尽和额外尾项，间接派发与直派一致；薄板后 5 层孔洞光学短测收敛（距离 `2.9896 m`，实例 5）。帧耗时与主帧消费由下条主帧收口实测覆盖 |
| R0.18 主帧收口与返工（雾单 pass 按需溢出 + 玻璃去空片提上限 + 焦散 + K06） | `gpu-oracle glass-hit-identity` / `core8-alpha-trace` / `glass-main-frame-alpha` / `caustics-fog-alpha` / `card-i-m6-media-glass`，收据 `.local/validation/R0.18/{glass-hit-identity,core8-alpha-trace,glass-main-frame-alpha,caustics-fog-alpha,card-i-m6-media-glass}.json` 与视觉裁片 `.local/validation/R0.18/{glass-main-frame,caustics-fog}/`（GTX 1650 Ti，0 WebGPU 报错） | **体积雾 + `GiCore8AlphaTrace`**：取消 64-slab 静态分片与每片 3 MiB `clearBuffer(state)`，融合为单 `InjectAndScatter + Core8AlphaTrace(7 波融合) + ResolveAlphaFroxels` pass + 4×4×4 砖块按需溢出重入，并修复 GI 关 + `withSharedShadowVolume=true` 时 `v_sky` 走精确 Core8+Native coverage（实心 `0.0010` vs 天窗 `0.6018`、`minLuma=0.3888`；注：`SharedShadowVolume` 直射太阳光柱 `shv_val.rgb` 仍按 OMM 多数提示有界近似）。`160×90×64` balanced + 4 局部光（GI 关）同条件 ABBA：`noMask` vs `maskedZeroPending` 均为 **2 compute pass / `0 B` `clearBuffer`**，GPU `6.044` vs `6.228 ms`（ABBA `[+0.265, +0.183, +0.107] ms`）、CPU `0.017` vs `0.083 ms`（`[+0.05, +0.10, +0.05] ms`），`encodedOverflowPasses=0`；全冠层 `560,032` 待决射线（`9,250` 溢出砖块）按需 7 轮溢出仍保持 **2 compute pass / `0 B` `clearBuffer`**、`lastRemainingOverflowBricks=0`（GPU `30.63 ms` / CPU `0.38 ms`），退役 `0 B`。**焦散**：上游单/双层旋转镜像孔洞与无遮挡累加差 `0.002%`，双层/单层及 GI 开/关逐字一致，实心 `0` 泄漏，玻璃后孔洞峰值一致、实心截停，退役 `0 B`；ABBA `unblocked` `1.324 ms` vs `maskedZeroPending` `1.867 ms`（`[+0.519, +0.569, +0.540] ms`）vs `upstreamHole2` `5.374 ms`（`[+3.875, +3.322, +3.299] ms`）。**玻璃主帧**：拆解 3 空片原 `+1.25 ms`（1 路由）/ `+2.43 ms`（2 路由）GPU 与 `+0.30–0.95 ms` CPU 为空波 `ExecuteIndirect` 与每帧 55 次 `createBindGroup`；现缓存 bind group、单 pass 融合 deferred slice、合并 `GiSceneMaterials` counters/indirect 清零、提单切片上限 `256 -> 1024` tiles（65,536 并发像素）并按需扩缩 deferred slice（取消 `DEFAULT_MAX_DEFERRED_SLICES=3` 的 3.2% 1080p 天花板）。微基准 3 空片（1 路由）由 `+1.25 ms / +0.30–0.95 ms` 降至 `+0.80 ms / +0.00–0.05 ms`（2 路由降 `0.50 ms`）；`320×256` 高覆盖 `1,280` tiles（`tileCapacity=256`）自动扩至 5 片（4 deferred），`0` `GLASS_DEFERRED`、`81,920/81,920` 全命中 backing；生产 `Renderer` `640×360`（3,600 tiles）ABBA：`maskedZeroCand` 严格 `deferredSlices=0 / encodedSlices=1`，GI 关 `1.867 -> 2.226 ms`（`[+0.360, +0.481, +0.236] ms` / CPU `[+0.05, 0, +0.20] ms`）、GI 开 `1.470 -> 1.777 ms`（`[+0.299, +0.310, +0.314] ms` / CPU `[+0.10, -0.05, +0.05] ms`），活跃多片（2,270 溢出 tile / 144,062 lane）融合于 **3 compute pass**（GI 关 `8.032 ms` / GI 开 `7.616 ms`）。GI 关/开逐像素一致（`maxAbs=0`），热切材质翻转 6 ROI，退役 `0 B`，原图/4× 裁片/热图自审通过 |
| R0.19 首帧稀疏闭包不丢项与返工（真稀疏纯 POPC + 计数前缀分波 spill + 4K `<=128 MiB`） | `node tools/test-node.mjs --strict`（4 文件 25/25）、`gpu-oracle sparse-closure-k04` 与 `card-g-surface-closure-vt`，收据 `.local/validation/R0.19/{sparse-closure-k04,card-g-surface-closure-vt}.json` 与视觉裁片 `.local/validation/R0.19/k04-images/`（GTX 1650 Ti，0 WebGPU 报错） | 彻底取消全屏 Direct-64（`tileCount×64`，原 1080p 64.3 MiB / 4K 253 MiB 超 `128 MiB` 上限）及全部 `bit31==0` 旧 POPC 回退分支，统一为单一纯 POPC 格式 + 无锁有界 CAS 计数前缀同帧分波 spill（无下帧水位扩容、`!hasExtended` 严格 `0 B`、无 Slab 2 时 Slab 2 严格 `0 B`、`2D indirect dx<=256`、动态服从设备 `min(maxBufferSize, maxStorageBufferBindingSize)`）。**稀疏显存与 4K 绑定上限实测**：1080p `1%` 仅 Slab 1 为 **`4.94 MiB`**（较旧 RT3 `31.64 MiB` 省 `84.4%`）、`1%/5%` Slab 1+2 为 **`8.90 MiB`**（省 `71.9%` vs RT3 / `86.2%` vs Direct-64），`wavesExecuted = 1`；**4K（`3840×2160`）100% 全扩展 Slab 1+2 仅 `35.60 MiB`（`<< 128 MiB` Core 上限，`ctrl = 4.45 MiB`）**，8 波处理 `8,294,400/8,294,400` 像素 `0` 错配；4K 紧缩 `16 MiB` 上限自动降至 `15.998 MiB`（22 波 `8,294,400/8,294,400` `0` 错配）。K04 `768×512` 6 组悬崖用例、`2560×1664`（`66,560 > 65,535` tiles）3-bin mixed（8 波 `4,259,840/4,259,840`）与 4 区稠密对照全 `0` 错配、`auditSparseTileClosurePool = PASS`。生产 `Renderer`（启用 `InlineVbao`）：关闭态 `0 B`、1080p 低覆盖 `8.90 MiB` 1 波完结、`1024×512` 仅 Slab 1（`slab2Cap = 0`）8 波覆盖 `524,288/524,288`、16×8 四材质全屏网格（`2.25 MiB`）8 波覆盖 `524,288` Slab 1 + `265,886` Slab 2，首帧与次帧逐像素完全一致（`maxDiffF1F2 = 0`、`diffPixelsF1F2 = 0`），`card-g-surface-closure-vt` 稀疏池实测 `665,664 B`（较旧 RT3 省 `68.7%`）、`errors = 0`，原图/4× 裁片/热图自审通过 |
| R0.20 三座旗舰原机位转换、首份无插桩中庭 A 与 R0 阶段复核（BLOCKED） | `prepare.mjs --skip-build`、`bench doctor`、`bench quick`（中庭 A 0.67/1.0 与三旗舰 `original-stop`）、K01/K03/K05/K07 复验与 K13/K16 8 文件点名单测（91/91）+ `blender-scenes.test.mjs`（6/6）；收据 `.local/validation/short-bench/quick-{1797966615928,1797966667500,1797966729047,1797966782149,1797966831834}.json` 与 `.local/validation/R0.20/{core8-frozen-meta,reflection-queue-addresses,reflection-hit-rank,reflection-hit-material-smoke,glass-interface-sources}.json`（GTX 1650 Ti，0 WebGPU 报错） | **资产转换**：三座旗舰全部转为 `conversion: MATCH`（`omittedInstances = 0`、`unsupported = 0`、`texturesMissing = 0`、补齐 `pixelAspect/unitScale/sourceIssues/materialCensus/source-snapshot.json`），其中 `classroom` 消除 3 处 `legacy-fallback`、`barcelona` 恢复 `pebbles_scatter 20,000/20,000` 全量实例。**第一份无插桩中庭 A（`hello-standard / atrium / rings / ordinary`，12 帧）**：`scale=0.67`（内 `1280×720`→出 `1920×1080`）GPU 中位 **`77.47 ms`**（`76.66–79.76 ms`）；`scale=1`（`1920×1080`）GPU 中位 **`138.53 ms`**（`135.95–140.44 ms`）。**三座旗舰原机位与短轨迹实测及视觉自审（均 `reference: MISSING`，不签画质通过）**：`classroom`（`renderCam` `640×360` 门框，`cmdMedian=49.43 ms`，`shimmerLog2Rms=0.1664`，`stopWorst=109.99@(582,21)`，窗边百叶闪烁/黑板光晕转 **R5.07 / R3**）；`barcelona`（`Camera` `640×360` 门框，全量 `20,726` 实例 / `54.9M` 三角形，`cmdMedian=60.39 ms`，`shimmerLog2Rms=0.0865`，`stopWorst=1.243@(451,146)`，金属/玻璃立柱闪烁转 **R4.06**）；`lone-monk`（`cam.001` `480×360` 4:3 门框，`cmdMedian=32.90 ms`，`shimmerLog2Rms=0.0682`，`stopWorst=0.301@(461,206)`，拱廊边缘与源 `-2 EV/Filmic` 对齐转 **R7.01**）。**K01–K07/K13/K16 复核**：当前 HEAD 上 K01/K03/K05/K07 5 项 GPU 复验全过、K02/K06 与 K04 最新收据全过、K13/K16 8 份点名单测 91/91 全过。**阻断项（R0 未关闭）**：① 三场缺经授权生成的独立 Cycles `A / T1-source` 与 `B / T1-canonical` 参考（`reference: MISSING`）；② R0.11 存量能力缺口（`texture-formats-tier1` 等价格式、BC-only 替代发布、本地 E1 AVIF 夹具）仍未闭合 |

以下分账保留不同版本测量与否决条件，历史型号和耗时仅为来源，旧计划与阈值不参与当前裁决。

| 主题分账 | 账本页面 | 记录内容 |
| :--- | :--- | :--- |
| **主渲染链与综合实景** | [main-chain.md](main-chain.md) | Bistro / Sponza / Warehouse / Dungeon 基线、历史 Card G/H2/M7 实测与否决台账 |
| **全局光照、AO 与混合反射** | [gi.md](gi.md) | SDF / Compact Indirect / SHaRC / VBAO / CWBVH-8 实测与 Nsight 否决台账（含内联 VBAO、21 槽 LDS 负优化教训） |
| **材质 PSO 冷编译墙** | [pso.md](pso.md) | Bistro 50 材质冷启动编译归因（`r = 0.98`）与阶段性压降数据 |
| **植被与高密生态** | [vegetation.md](vegetation.md) | 八面体 BC7 Impostor、风动林静动分离 VSM 与 `N=3 SW-OMM` 单元实测 |
| **View Geometry 与流送长尾** | [view-geometry.md](view-geometry.md) | 百万实例遍历与 Card D 运动长尾实测 |
| **物理大气、体积云雾与气象** | [clouds.md](clouds.md) | Hillaire 大气、WickedEngine 云、3 级 BSM、Froxel 雾、3D 降水与闪电 0 鬼影真 GPU 时间戳 |

> 早期已彻底退役方案的原始实测保留在 `docs/history/` 及 Git `6c526446`，仅作溯源参照，不作现役达标依据。
