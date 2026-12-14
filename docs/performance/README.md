---
id: performance/readme
state: current
verifies:
  files:
    - AGENTS.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/architecture/native-shading.md
    - validation/labs/architecture-reconstruction/run.mjs
    - validation/labs/gi-visual/gate.mjs
    - engine/tests/oracle/gi-quality-gpu.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/quick/run.mjs
---

# 统一性能与画质度量账本（Hardware Roofline & AAA Parity Ledger）

本页是 EEngine 全引擎性能与画质同账的**唯一权威度量规约与实测总入口**，承载 [AGENTS.md](../../AGENTS.md)「全局目标」与 [产品边界](../PRODUCT.md) 的落地核算。证据采集与运行门禁见 [验证入口](../VALIDATION.md#验收证据) 与 [诊断工具说明](../../tools/diagnostics/README.md)；原始实测产物存放在 `.local/`。

---

## 1. 账本总纲：废除固定帧预算，锚定双极物理标尺

EEngine 的工程度量同时受以下两条不可妥协的全局硬约束支配，绝不以一方换另一方：

1. **性能标尺——逼近硬件物理极限（Hardware Roofline）**
   - **彻底废除「1080p 60 FPS / 16.667 ms 帧预算」式的及格线与封顶线**。`1920×1080（DPR 1）` 仅作为统一诊断与跨渲染器真值对标的基准视口，绝不是性能优化的终点。
   - 无论当前整帧耗时是 `25 ms` 还是 `5 ms`，只要任一 Pass 的实测耗时显著偏离其在目标 GPU 上的 **理论物理下限（DRAM/L2 带宽下限、ALU/纹理吞吐下限）**，或存在同类工作重复执行、冗余全屏显存往返、单队列 Pass 碎片屏障空转、低占用率及流送/失效长尾尖刺，即判定为**未清偿的性能欠账**。
2. **画质标尺——媲美顶级现代化光线追踪 AAA 游戏引擎**
   - **脱离画质真值账的性能数字一律无效**。禁止靠有偏近似、能量截断、降低内部物理精度或魔法常数混合换取耗时下降。
   - 所有模块与整帧性能账必须绑定同提交、同场景下的离线物理真值（T0 解析射线、T1 Blender Cycles 参考档、T2 零摊销参考、T3 白炉物理不变量），在直接光半影、多跳间接漫反射与色溢、锐利至粗糙连续过渡的屏内外镜面反射、近场薄几何精细遮蔽、全动态场景 0 帧延迟光影及物理大气/透明介质上，正面看齐现代顶级光线追踪 AAA 游戏引擎（如 UE5 硬件/软件 Lumen 与实时路径追踪标杆）。

---

## 2. 逐 Pass 硬件物理极限（Roofline）核算模型

任何现役热点剖析、新效果准入（Cost Card）与性能优化归因，必须按以下物理模型逐 Pass / Scope 拆账，不接受未解释的黑盒毫秒数：

### 2.1 理论物理下限与极限效率公式

对单个 GPU Scope / Pass，先由源码与活跃工作集推算算法最小必需资源消耗，再除以目标 GPU 的物理峰值吞吐，得到该 Pass 的**理论物理下限 $T_{\text{floor}}$** 与 **Roofline 硬件极限效率 $\eta$**：

$$T_{\text{floor}} = \max\left(\frac{B_{\text{dram}}}{BW_{\text{peak}}},\; \frac{W_{\text{alu}}}{FLOPS_{\text{peak}}},\; \frac{W_{\text{xu}}}{XU_{\text{peak}}},\; \frac{W_{\text{tex}}}{TEX_{\text{peak}}}\right), \qquad \eta = \frac{T_{\text{floor}}}{T_{\text{measured}}} \in (0, 100\%]$$

> 其中 $W_{\text{xu}} / XU_{\text{peak}}$ 为 Turing `pipe_xu`（SFU / `MUFU` / `F2I` / `I2F` / `POPC`）特殊指令管线物理下限（每 SM 16 ops/周期，为 FP32 FMA 指令吞吐的 `1/4`），防止纯计算/超越函数受限 Pass 仅按 DRAM 字节被误判成虚低 $\eta$。

每个登记入账的重点 Pass 必须说清以下 **6 项物理指标**：

1. **活跃工作量（Active Work Elements）**：实际参与计算的像素、瓦片（Tile）、几何簇（Cluster）、屏幕探针（Probe）或射线数。可稀疏化的工作（如镜面追踪、局部光着色、脏页更新）禁止无条件退化为全屏盲扫。
2. **内存层次字节账（Memory Hierarchy Bytes）**：最小必需显存读字节 $B_{\text{read}}$ 与写字节 $B_{\text{write}}$（区分穿透至 GDDR/DRAM 的冷字节与命中 L2 / Workgroup LDS / 寄存器的热字节）。
3. **算力与采样指令账（Compute & Texture Ops）**：核心 FP32 / FP16 算术指令、超越函数（SFU）、纹理采样（Texture Fetch）与原子操作次数。
4. **瓶颈归属与微架构损耗（Bottleneck & Micro-Architecture Tax）**：
   - 明确标注瓶颈类型：`Bandwidth-bound`（带宽受限）、`Compute/SFU-bound`（算力受限）、`Occupancy/Latency-bound`（寄存器或延迟受限）或 `Barrier/Dispatch-bound`（调度与屏障受限）。
   - 核查三大硬件铁律：**① VGPR 寄存器压力**（避免超阈值引发本地显存 Spill 与低 Occupancy）；**② Subgroup / Wave 发散率**（长尾发散追踪必须走队列压实 Compact Indirect）；**③ Fragment 100% 零 UAV 铁律**（凡依赖硬件 Early-Z 与 DCC 的 MRT 光栅 Pass 严禁绑定 `read_write` Storage，防止驱动强制退化 Late-Z 导致带宽暴涨）。
5. **WebGPU 单队列 Pass 与屏障税（Single-Queue Pass Fusion）**：WebGPU 暴露单逻辑 `GPUQueue`。分别核算宏观图节点、实际 pass、dispatch/draw、跨阶段存取和依赖空隙。仅对确有物化的中间产品计读写，核对融合后寄存器、发散、同步与整帧收益。不能按 Pass 数直接推断全屏往返或固定屏障毫秒数。
6. **优化盈亏平衡门禁（0 / 50 / 100% Break-Even Gate）**：为节省工作引入的分箱、缓存或预过滤，必须提前推算 `0% / 50% / 100%` 命中率下的净耗时变化与盈亏平衡点（见 [Native Shading §5](../architecture/native-shading.md)）；理想命中下都不赚钱，或常态零收益却引入高额固定税的方案直接否决并记入「实机否决台账」。

### 2.2 仓库校准硬件物理峰值档案（Reference GPU Profiles）

核算 $T_{\text{floor}}$ 与 $\eta$ 时，统一使用实测显卡的真实物理规格作为分母（新增测试设备须先在此登记硬件峰值与 Capability Fingerprint）：

| 硬件角色与型号 | 架构 / 计算单元 | 理论 FP32 / FP16 / **`pipe_xu`** 峰值算力 | 显存规格与理论峰值带宽 $BW_{\text{peak}}$ | 1080p（2.07M px）单趟 `rgba16float`（8 B/px，16.59 MB）纯带宽物理下限 |
| :--- | :--- | ---: | ---: | ---: |
| **开发基准卡**：NVIDIA GTX 1650 Ti Mobile | Turing TU117 · 16 SMs（1024 Cores） | `~3.07 TFLOPS` / `~6.14 TFLOPS` / **`384 Gops/s`** | 4 GB GDDR6（128-bit）· **`192.0 GB/s`** | 单读或单写 **`0.0864 ms`** · 读+写一趟 **`0.1728 ms`** |
| **桌面对照卡**：NVIDIA RTX 2060 SUPER | Turing TU106 · 34 SMs（2176 Cores） | `~7.18 TFLOPS` / `~14.36 TFLOPS` / **`898 Gops/s`** | 8 GB GDDR6（256-bit）· **`448.0 GB/s`** | 单读或单写 **`0.0370 ms`** · 读+写一趟 **`0.0741 ms`** |

> 注：硬件实测可持续有效带宽通常约为理论峰值的 `75%–85%`。当某全屏带宽型 Pass 的实测耗时为上述纯字节物理下限的数倍以上时，必须定位出多出来的字节往返、Cache 抖动、未压缩格式或低效分支，不得以“整帧够快”略过。

---

## 3. 五维统一性能与画质同账（全生命周期考核）

禁止用单一「静态相机稳态 P50 均值」掩盖动态卡顿、冷启动阻塞或画质劣化。完整账本由以下五个正交维度共同闭合：

| 账目维度 | 核心度量指标与物理边界 | 权威采集工具与门禁口径 |
| :--- | :--- | :--- |
| **P1 · 稳态逐 Pass Roofline 账** | `GPU Production Union / Span`（P50 / P95）、逐 Scope 真 GPU 时间戳、DRAM 读写字节、`pipe_xu` 算力下限、$T_{\text{floor}}$ 与极限效率 $\eta$、整帧活跃 Pass 数与 Dispatch/Draw 数 | `node tools/diagnostics/roofline-ledger.mjs audit`、`node tools/diagnostics/quick/run.mjs timing`；优化归因必须走同条件串行四腿 **`A1 → B1 → B2 → A2` ABBA**（`roofline-ledger.mjs abba`，热漂移 `aDriftPct, bDriftPct <= 5%`），无 `timestamp-query` 时严禁拿 CPU 时间冒充；**硬护栏（2026-12-14）：正式 Roofline / ABBA / 吞吐跑分前必须用 `nvidia-smi` 核验显卡已解除 Nsight 锁频恢复正常 Boost（或在同锁频下重测对照基线），严禁跨频比例折算对比** |
| **P2 · 动态与流送长尾尖刺账** | 高速甩镜（`fast-whip`）、动态光源/动态遮挡体连续运动、虚拟几何（VG）批量页发布、VSM 脏页失效窗口下的 **P95 / P99 / Max 单帧 GPU 耗时** 与主线程 `hostAttemptWallMs` | `roofline-ledger.mjs audit --motion`、`quick/run.mjs motion`、`diag` 运动轨迹与 VSM 失效压力测试；严禁稳态达标但流送发布或阴影失效单帧飙至数十乃至数百毫秒 |
| **P3 · 冷启动、PSO 编译与收敛账** | 首帧 GPU 完成时间、材质 PSO 编译窗口与展开后 WGSL 体积、VT 目标 Mip 收敛与 VG `view-settled` 耗时、Range IO / Worker / GPU BCn 转码吞吐率 | `validation/labs/pso-compile-attribution/`、`run.mjs` `cold-start` 位姿；持续剥离材质无关内联代码与串行 IO/分批锁，逼近磁盘/网络与驱动并行编译上限 |
| **P4 · 显存工作集与零残留寿命账** | 常驻池与 FrameGraph 瞬态峰值（Transient Attachment 复用率）、4 GB / 8 GB 物理工作集水位、**特性关闭态严格 `0 Pass / 0 B`（Anchor A5）**、长时漫游浸泡零未释放增长 | `node tools/diagnostics/roofline-ledger.mjs zero-tax`、`ResourceAccounting`、`ecp memory`、`run.mjs` `vram-soak` 位姿与生命周期 Oracle |
| **P5 · 光追级 AAA 真值画质同账** | ① **物理分项闭合**（`emit / sun / local / diffInd / specInd` 同帧闭合误差 `<= 0.1%`，逐项对齐 Cycles）；<br>② **Cycles 观感对标硬门禁**（同显示变换下 **ColorVideoVDP JOD `>= 9.5`**、**LDR FLIP 均值 `<= 0.05`**、**FLIP `< 0.1` 像素 `>= 90%`**、**14 项现象打分卡全「到位」** + 用户目视确认；门槛只许提高不许降低）；<br>③ **局部与时域零缺陷**（T0 解析阴影边界/漏光、T1 块伪影/暗洞/能量 ROI、T2 零摊销参考下的拖影/闪烁/收敛帧数、T3 白炉能量守恒、全帧 `0 NaN/Inf/负值`） | `node tools/diagnostics/component-ledger.mjs`、`node tools/diagnostics/parity.mjs [--reference]`、`npm run diag:smoke` / `diag:layer` / `diag:full`（含 `-- --knobs` 旋钮画质-成本取舍扫描） |

---

### 3.1 终局判定与现行自动化的距离

**P5 的最终适用范围**为逐机位静态画面与 60 FPS 连续动态序列，均以相同场景、时刻及显示条件的独立 Cycles 参考对照。按用户 V2 目标，除既有 LDR FLIP 均值要求外同时要求中位数 ≤ 0.05。五主项同帧记账闭合与 11+ 光传输子项、五类 BSDF 的外部真值误差分别报告，物理闭合残差 ≤ 0.1%。外部误差的分母、零值处理、参考不确定度与同域对照见[设计 C7](../design/eengine-endgame-architecture-v2.md)。目标中的“95%”由各项独立约束表达，JOD 9.5 不能换算成物理正确率。

[静态现行配置](../../validation/labs/proving-ground/pg-lighting-parity/thresholds.json)已判 JOD、FLIP **均值**、低于 0.1 的像素比例、显示自检，A1 已接入请求集合与 14 键检查。正式资格仍需判定档参考、原始精度、中位数、全路径独立对账与完整动态 Cycles 序列。局部与 HDR 统计只报告。按[计划 J](../design/eengine-endgame-refactoring-plan-v2.md)逐项复核，未完成正式校准的格子保留待验证。

`roofline-ledger` 分开输出回归筛查（默认允许 2% 回退）与同臂标定后的 `abba.netWin`。净胜还需确认同设备、同窗口、计时合格和画质零退化。Card D 与 `TSR-a` 已完成 GTX 1650 Ti + RTX 2060 SUPER 双卡实测闭环：`FrameStore` / `DevToolsRuntime` 升级为 512 帧连续运动采集（`40.4 MiB <= 128 MiB`）、现役 `engine/src/render/` 19/19 裸分配文件与 `GPUNativeBufferAllocator` 全量纳入 `ResourceAccounting`、`auditMemory()` 输出完整未截断 `byOwner/byState/peaks`；双卡均通过 `zero-tax` 7/7（`0 Pass / 0 B`）、300 帧连续运动 `tailStatus = PASS`（1650 Ti `P99/P50 = 1.121`、`Max/P50 = 1.129`；2060S `P50 = 10.52 ms`、`P99 = 12.38 ms`、`P99/P50 = 1.177`、`Max/P50 = 1.195`、`historyStormCount = 0`、`modeledTimeCoverage = 1.00`）与四腿同臂 ABBA 标定（`.local/validation/abba-null-gtx-1650-ti.json` 3 轮最差 `0.22241 ms`；`.local/validation/abba-null-rtx-2060-super.json` `0.27257 ms`）；3-Pass `Native TSR v2` 在 2060S 实测 `0.7365 ms`（聚合 `η = 40.2%`、`1.0× 14.55 → 0.67× 9.51 ms` 省 `-34.7%`、`8/8 0 B spill`、`t2-check PASS`）。P1–P5 同条件有证、用户实机确认后才有最终资格。

## 4. 现役性能分账索引与核心待清偿架构欠账

各子系统的实测历史、ABBA 证据与实机否决台账分列于以下主题页：

| 主题分账 | 账本页面 | 当前覆盖范围与待向「物理极限 + 光追 AAA」清偿的核心欠账 |
| :--- | :--- | :--- |
| **主渲染链与综合实景（V6 / V2）** | [main-chain.md](main-chain.md) | Bistro / Sponza / Warehouse / Dungeon 稳态、运动基线及否决台账。**Card G 已闭合**（`Uber-VT-Pure` 60 材质归并、`MicroVisAttr` VT 精准门控、Scope `376 TileClosurePreAlloc` `0.0868 ms / η=43.0%` + `16 B Extended-Sparse HW MRT` 彻底退役全屏 `31.64 MiB RT3` 与 `Scope 365`，2060S `hall` `cmdP50 13.1534 ms`、`NativeSurface` VRAM `79.13 → 61.54 MiB`、300 帧运动 `P99/P50 = 1.130`、63/63 ISA `0 B spill`、8-seed Cycles 均 JOD `7.987 → 7.992`、单核 `TV-MicroNTC + u16 Guided-BC7` 24 页 `0.5404 ms / FLIP 0.0193`）；下一步按 [重构计划 V2](../design/eengine-endgame-refactoring-plan-v2.md) 推进 **H/M5**（`Merged-CWBVH-8` + 内联 `32-bit VBAO` 退役 `ContactAoPass`/`XeGtao*`） |
| **全局光照、反射与透明折射（GI / SDF / Hit Lighting）** | [gi.md](gi.md) | 稀疏 3D SDF 追踪单价（`~19 ns/条`）、Compact Indirect 提速（`2.5–2.6×`）、**Card C 闭合账**（`SHaRC 2.0` 活跃压实、`L2 ±161 m` SDF、`t2-check PASS`、`Scope 326` 1650 Ti `1.84 → 1.092 ms`）、**Card E 闭合账**（RTX 2060 SUPER `USGRF` 零帧天空-云-闪电、`octFiltered` 解耦、`pre_exposure` 缩放、`H31` 消偏、`0.002` 粗糙度与 OpenPBR 1.1 清漆：`terms-check` `pendingRows = 2` RGB `<= 0.034%`、`pg-t3-white-furnace` 13/13 `0.001/0`、`shader-isa-audit` 51/51 `0 B spill`、`zero-tax` 7/7、8-seed OpenPBR 1.1 Cycles 6/6 全线改善：均 JOD `7.949 → 7.986`、均 FLIP `0.2757 → 0.2522`）、**Card F 闭合账**（`8a87f8bc` + `27f40099`：11/11 GPU Oracle + 57/57 ISA `0 B spill` + F1 `T_95%=1f` / `allIndF2=98.2%` + F5 首动 0 帧纳入 & `rigid-body` `videoJod 6.621→6.840` + `moving-light` Cycles T1 `PASS / videoJod 8.138` + F6 `pillars` `0.48%` 漏光 + ABBA `PASS (+1.87%)` + `t2-check PASS` + 8-seed Cycles 6 机位均 FLIP `0.2522→0.2512`）与 **V3 中期集成实测账（冻结 `27f40099`，`.local/validation/v3-milestone-summary.json`）**（`terms-check PASS`、`pg-t3-white-furnace PASS 13/13`、`pg-seed-gi-lab 6/6 PASS 0 漏光`、6 机位外部 `component-ledger` 证实 ~90% 剩余误差集中在 `diffMultiBounce 0.588–0.801×` 与 `specInd 0.505–0.778×`、`zero-tax` 7/7 `0 Pass / 0 B`、`0.67× TSR hall 8.12 ms / floor 8.21 ms`、`1.0×` 300 帧 `70°` 甩头 `tailStatus PASS (P99/P50=1.114, Max-P50=1.824 ms)`、唯一物理 VRAM `505.70 MiB (1.0×) / 247.06 MiB (0.67×)`、4 合 1 动态组合 180 帧 `PASS (514.28 MiB / 0 报错 / 0 GI 清空)`、真 GPU 封闭腔体多跳白炉 `t3-closed-cavity-furnace` 确认 `0` 能量增益与 `0` AO×GI 双压暗并如实定位 3 处多跳能量亏损，用户选定方案 A 正式挂账至 `H/M5 & H/M7`）。下一步按 [重构计划 V2](../design/eengine-endgame-refactoring-plan-v2.md) 推进 **G（当前进行中）** → **H/M5** → **H2** → **I/M6** → **H/M7** → **I/TSR-b** → **J** |
| **材质 PSO 冷编译墙** | [pso.md](pso.md) | Bistro 50 材质 PSO 编译并发与展开规模线性相关性（`r = 0.98`）归因；**Card D 已闭合**（2060S Fresh-Profile 管线 `50 → 19` `-62%`、编译总时长 `70.9 → 40.97 s` `-42.2%`、去注释 WGSL `3.58 → 1.78 MB` `-50.3%`）；**Card G 已解除 `!usesVt` 封锁**落地 `Uber-VT-Pure`（60 纯 VT 材质单 PSO 归并）+ `MicroVisAttr` 解耦（VT 核精准门控，避免非 VT 场景 20 次空 `ExecuteIndirect` 税），Bistro 全量 V5 重烘后的 Fresh-Profile 复测归 **J** |
| **植被与高密生态（Pine / Impostor）** | [vegetation.md](vegetation.md) | 双通道植被、八面体 BC7 Impostor 瘦身（`-407 MiB` VRAM）、风动林静动分离 VSM 页缓存实测；**Card G.5 已闭合**稀疏索引 `N=3 SW-OMM`（`4.25 B/tri`、松针卡跳过率 `96.44%`、4096/4096 零 Alpha 误差）与无 `RT3` 全链路植被光学（`foliage-shading-wind` / `foliage-impostor` / `pine-needle-renderer` 全绿），供 **H/M5** 与 **H2** 直接消费 |
| **View Geometry 遍历容量与流送长尾** | [view-geometry.md](view-geometry.md) | 百万实例静态波宽分批与 `traversalDropped = 0` 的既有证据；**Card D 已闭合**（删除 `vsm_foliage_wpo.ts` `<= 4096` 旁路改为 `384k/768k` 簇页三角发生量预算，废除 `18.33 ms` 固定流送常数改为静默基线 EMA 边际预算 + 含 `vsm-invalidation` 的单帧重事件互斥，双卡 300 帧连续运动 `PASS`：1650 Ti `P99/P50 = 1.121`、`Max/P50 = 1.129`；2060S `P99/P50 = 1.177`、`Max/P50 = 1.195`、`historyStormCount = 0`） |
| **物理大气、体积云雾与动态气象** | [clouds.md](clouds.md) | Hillaire 大气、WickedEngine 体积云、Froxel 统一雾、3D 降水、地表湿润/积雪响应及 **Card E `USGRF` 闭合账**（3 级 `16 m` 云 BSM、`64×64×16` 云光照体、单趟 0 帧 `SkyCloudField`、`lightning-w6` `f0` 同帧响应且 `f3..f15` `0.000` 鬼影、`W5` 3D 天气 `0%` 积雪视角漂移与 `0.0235` 水洼粗糙度）的真 GPU Timestamp 与 `0 Pass / 0 B` 关闭态账本 |

---

## 5. 历史归档与追溯边界

- 从当前工作树移出的早期原始大文件按需通过 `git show 6c526446:docs/performance/<path>` 查阅。
- 已退役的 Surfel GI V2 与 GI V3（M0–M5）隔离实测归档于 [GI V3 M0–M5 设计](../history/design/eengine-gi-v3-surface-radiance-2026-11.md) 及 Git `7241c20a` 之前版本；V6 早期阶段性整合过程归档于 [V6 全引擎收敛记录](../history/implementation/eengine-v6-overall-convergence-2026-11.md)。历史归档仅供推演溯源与单价参照，不作为现役达标依据。
