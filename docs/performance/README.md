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
| R0.18 求交候选与材质短测（未闭合） | `gpu-oracle glass-hit-identity` 与 `gpu-oracle core8-alpha-trace`，收据 `.local/validation/R0.18/core8-alpha-candidate.json`、`.local/validation/R0.18/core8-native-alpha.json` | 求交记录 56 例通过；原生 Alpha 对照覆盖七条实纹理射线、镜像/旋转、预算耗尽和额外尾项，间接派发与直派一致。帧耗时和光路消费缺证 |
| R0.18 玻璃光路与固定波数短测（未闭合） | `gpu-oracle core8-alpha-trace` 和 `gpu-oracle glass-alpha-wave-cost`，`.local/validation/R0.18/glass-native-coverage-passed.json`、`glass-alpha-wave-cost-passed.json`、`glass-alpha-wave-packed-passed.json`、`glass-alpha-wave-direct-passed.json` | 真实材质经五层孔洞命中薄板后方，切片和额外空波保持输出一致。GPU 时间戳只夹取单切片，CPU 与 GPU 分列。原组织 14 空波增量 +2.53 至 +3.59 ms，合并 pass 后 +1.04 至 +2.35 ms，单路由直达三组 −1.25、+0.71、+2.92 ms，波动尚未压住。实际帧开销和生产光路准出缺证 |
| R0.18 玻璃参数预初始化和直接解析属性 | `gpu-oracle glass-alpha-wave-cost`，`.local/validation/R0.18/glass-alpha-wave-preinit-passed.json` 与 `glass-alpha-wave-direct-attributes-passed.json` | 同一真实材质夹具和单切片，5 与 19 波逐字同结果。仅预初始化参数仍有计时波动。直接读暂停记录后的三组空波 GPU 差值为 +0.585、+0.588、+0.559 ms；候选槽减少 48 B，完整主帧开销仍待测 |
| R0.18 主帧收口（玻璃 + 焦散 + 雾 + K06） | `gpu-oracle glass-hit-identity` / `core8-alpha-trace` / `glass-main-frame-alpha` / `caustics-fog-alpha` / `card-i-m6-media-glass`，收据 `.local/validation/R0.18/{glass-hit-identity,core8-alpha-trace,glass-main-frame-alpha,caustics-fog-alpha,card-i-m6-media-glass}.json` 与视觉裁片 `.local/validation/R0.18/{glass-main-frame,caustics-fog}/`（GTX 1650 Ti，0 WebGPU 报错） | 玻璃主帧：冷启动 `1354.3 ms`，1 vs 4 切片 6 波 ABBA 空片 GPU `[+0.79, +1.81, +1.31] ms` / CPU `[+0.95, +0.70, +0.60] ms`，5 层活跃片 GPU `[+3.46, +3.06, +1.78] ms` / CPU `[+0.25, +0.50, +0.35] ms`；GI 关与 GI 开逐像素一致，热切材质翻转 6 ROI，无 mask 退役 `0 B`。焦散：上游单/双层旋转镜像孔洞与无遮挡累加差 `0.002%`，双层/单层及 GI 开/关逐字一致，上游实心 `0` 光子泄漏，玻璃后孔洞峰值逐字一致、实心红屏截停，退役 `0 B`。雾（GI 关有界 Y/Z 分片 + 3D 方位角哈希）：局部光实心 `0.063` vs 双层孔洞 `9215.4` vs 8 层真未决 `0.0006`，天空光实心 `0.001` vs 双层天窗 `0.6041`（`minLuma=0.3537` 无丢列），退役 `0 B`。视觉原图/4×裁片/热图自审通过；多切片高遮挡稳态整帧 GPU 计时待 R0.20 旗舰场景同测 |
| R0.19 首帧稀疏闭包不丢项（K04 + 全屏首帧） | `node tools/test-node.mjs --strict`（4 文件 25/25）、`gpu-oracle sparse-closure-k04` 与 `card-g-surface-closure-vt`，收据 `.local/validation/R0.19/{sparse-closure-k04,card-g-surface-closure-vt}.json` 与视觉裁片 `.local/validation/R0.19/k04-images/`（GTX 1650 Ti，0 WebGPU 报错） | 无等待 Direct-64 首帧全覆盖闭包池 + 2D indirect 压缩（`dispatch_x <= 256`）并删下帧水位扩容。关闭态 `0 B`，无 Slab 2 时 Slab 2 严格 `0 B`、`mixedNodesCap = 0`。K04 `768×512` 6 组临界点（`37.5%±1`、`1%±1` mixed、`100%` uniform/mixed）及 4 区全链路（380,928 Slab 1 + 285,696 Slab 2 + 12,288 中性像素 + 4,608 mixed tile）与 dense 对照 `0` 错配；`2560×1664` `66,560 > 65,535` tile 列表 `indirectArgs = [256, 5, 1]` 全零错配；生产 `Renderer`（启用 `InlineVbao`）`1024×512` 首帧 100% Slab 1 (`524,288`) + 50.7% Slab 2 (`265,886`)，首帧与次帧逐像素一致（`maxDiffF1F2 = 0`），视觉原图/4×裁片/热图自审通过；4K 全双层场景驻留对比待 R7 容量预算核查 |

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
