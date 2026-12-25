---
id: design/eengine-universal-runbook
state: history
verifies:
  files:
    - docs/MASTER.md
    - docs/design/eengine-universal-rendering-2026-12-22.md
    - tools/test-node.mjs
    - tools/gpu-oracle/registry.mjs
    - tools/ecp/gpu-lock.mjs
    - tools/diagnostics/gate.mjs
    - tools/diagnostics/lib/evidence-set.mjs
    - engine/src/shaders/gi/gi_screen_trace.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
---

# 通用 WebGPU 重构 · 五张大卡

[当前进度与恢复点](../MASTER.md) · [架构与跨模块契约](eengine-universal-rendering-2026-12-22.md#cross-module-reuse) · [执行规则](#protocol) · [快检预算](#只测本次决策需要的证据) · [集中验收](#阶段交界与复测范围)

**按大卡交付，按根因验证和提交。** 接手时只打开总控指向的大卡。沿生产者追到最后一个消费者，定位当前缺口，再查对应编号的负控。每张大卡继承前一张已核实的产品、适用范围、失败样本与基线。

| 大卡 | 范围 | 交付给下一张卡的结果 |
|---|---|---|
| [一 · 引擎基础架构与正确性](#card1) | R0–R2 | 能重放的判定、可用设备路径、首完整帧、同代场景查询与正确遮挡 |
| [二 · 材质与直接光照](#card2) | R3 | 主像、透明、GI、镜像与雾使用同一灯光和材质语义 |
| [三 · 反射与全局光照](#card3) | R4–R5 | 按瓣反射与方向入射有完整支撑，近场、屏外和动态交接连续 |
| [四 · 介质、时域与全局性能](#card4) | R6–R7 | 光路、天气、重建与显示正确，整帧和流送受同一预算约束 |
| [五 · 全引擎集中验收](#card5) | R8 | 按声明范围逐项给出可复算的发布裁决与未覆盖范围 |

R0–R8 保留为技术阶段。120 个 R 编号用于定位验收条款、测试输入和原件。每张大卡按生产依赖安排工作，一个 Task 只处理一个已定位的根因或证据缺口。多个条款可以随同一生产改动验证，同一条款也可能复用既有结果。K 是夹具，M 是回归域，原始功能合同继续作为复核依据。**只有 MASTER 记录进度。** [原始合同](#contracts) · [回归域](../modules/README.md)

<a id="recheck"></a>
<a id="card1"></a>

## 第一张大卡 · 引擎基础架构与正确性

交付可用于改灯光的正确基线。先从[独立复核入口](../performance/README.md#recheck-evidence)找负例。已提交路径先核实原件和现行消费者，按缺口恢复。R0、R1、R2 各有一次集中验收，在同一授权范围内连续完成。

| 依赖与条款 | 一起做的工作 | 必须分开判断的结果 |
|---|---|---|
| [R0.21–24](#r021) 先校判定 | 同一批已知坏收据，依次核原件、参考图、逐帧身份、工作量与短测复算 | 伪造通过、错参考、断帧、虚假净胜各有独立负控。判定器变更优先重放原件 |
| [R0.25–28](#r025) 同帧产品 | 玻璃从分类到 Alpha 耗尽。材质先锁副瓣在容量内验证早读，再固定正确闭包压副瓣队列 | 分片地址、续批完成、Slab 身份、副瓣结果分别逐 ID 对账。空帧与首次突增均看最终消费 |
| [R0.29–30](#r029) 设备与基线 | 设备能力与资产路径配对，验证 Core8 跨消费者快照，按依赖补齐三座旗舰 A/B/C | 逐条核原 R0 的 29 项，先查输入与入射，再归因算法。历史异常须有原件、受影响产品和后续责任归属。缺必需输入、首帧丢项和已证新回归在本阶段解决。完成 R0 集中验收，冻结中庭 A |
| [R1.11–14](#r111) 首用与交付 | 在同一冷启事件中追踪等待、绑定、有效工作、首次完成与后台排空。保留 OMM 发布快照交给查询端 | 另测热切换、流送和在线烘焙。遮罩的几何映射先验。原 R1 十项按原门判定，完成 R1 集中验收 |
| [R2.13–18](#r213) 查询与投影 | 同一场景快照验证遍历、遮罩、采样页、太阳短接、派发和首次暴露，沿实际阴影读者查到 SIGMA | 栈耗尽和 Unknown 分开反证。逐 tap、短接像素、尾项、旧影分别留证。独立真值覆盖混合 tile |
| [R2.19](#r219) 总账 | 用有效原件复算原 R2 十二项，先补缺失的原始序列，再做动态中庭、近缝与真实植被组合 | 原 P 保留；R2.04/08/09 按明确裁决采用集中同质量整帧净胜组门，各自正确性/工作量/原测量保留。X 保留有证否决。集中验收及受影响上游复验齐备才开放 R3 |

**副瓣的最小反证。** 固定目标与遮挡窄亮带，分别改变远端数量、顺序、相位。逐批取散射后的真实射线及有效长度，按视图、帧、trace ID、子样本和瓣匹配方向、命中或明确去向、写回、历史与最终线性 ROI。用一漏一重但总数相等、跨批邻居、非零子样本和复用旧槽检验探针。另核关闭、重开、VT 未就绪和最后一次使用的 fence。局部修复的目标是同帧完整，调度收益由第三张卡在这份正确基线上测。

<a id="card2"></a>

## 第二张大卡 · 材质与直接光照

以第一张卡的几何、遮挡、首帧与单位基线为输入。按同一灯与接收者身份比对主像、透明、GI、镜像和雾，先定位第一处丢失或重复，再决定生产修改。

- [灯与参与域](#r301)先验单矩形、同数换灯、遮住太阳后仍可见的弱灯。沿灯表查到每个消费者的线性项，冻结可见性与源强作后续对照。
- [多灯选择](#r301c)共用 K09 输入。先比完整键集合，再验所有正贡献的采样支撑，最后用离散选择区间核实际概率与补偿。槽位碰撞、截尾和概率偏差分别归因。
- 材质与分类复用 K04 的 dense 对照。先证明 EON、薄膜、清漆的量化与身份，再量普通生产路径的分类收益。矩形共享先用实际灯和接收者数出能复用的积分，按可省工作上界决定是否值得实验。 [R3.03](#r303) · [R3.05](#r305)
- [AO](#r305a)先解决邻域误选与运动缺陷，再判断接触项是否重复消费。以逐灯、逐瓣和遮挡分账及 R3 集中验收交付，供镜面命中和体积光复用。

<a id="card3"></a>

## 第三张大卡 · 反射与全局光照

沿用第一张卡的完整队列和第二张卡的受光结果。把命中、方向入射、材质响应和历史分别核对。使用同一场景与事件观察屏内、屏外和接收侧交接。

- 反射先做双瓣权重与窄亮带扫描。固定命中后核可见性复用和镜面续跳。批次优化继承第一张卡已验的请求身份、续批和写回合同，先量无溢出、单尾和满批各有多少空命令，再按实测挑调度候选。用同一组 K01/K07 核覆盖、编码与峰值，用 K13 验双瓣运动与线性能量。 [R4.01](#r401) · [R4.05](#r405)
- 宽瓣反射与 GI 一起确定现有方向产品的适用域。先核 GI 输出能否区分缺失方向，具备条件时才用它对照精确反射。测同一方向产品能否保住遮挡边和窄亮带，最后判读写、失效与补查的净成本。记录空间、方向、单位、代际和误差边界，交给第四张卡验证雾的消费。 [R4.04](#r404) · [R5.06](#r506)
- [GI 查询](#r501)一次记录原始及最终拒绝原因、真实调用和 ray ID。由同一冻结输入分别重放预算、厚度、朝相机三个 X 假设。每个候选只改一个因素，筛选后的生产差异独立计时。切向复查另核拓扑证书与失效成本。
- GI 接收侧先保留缺失方向。边缘细分和重建共用一份接收侧产品设计，明确细格范围、重建阶段和最终读者。用同一条轮廓、窄缝与运动序列查细分和重建的各自贡献，最后核 241、372、345 与整帧成本及事件首帧响应。 [R5.06–09](#r506)

<a id="card4"></a>

## 第四张大卡 · 介质、时域与全局性能

按实际光路追到最终显示，再核同一批事件造成的资源峰值。用第三张卡的方向与历史产品作输入，先验证共享条件。

- [玻璃与介质](#r601)从有序透射、散射段开始。固定一组分层光路，单独裁决薄板近似与焦散复用。复用第一张卡的命中及续批负控，补测多段重叠和遮挡变化。
- 雾先验选择、退役与重开，再测空砖和局部可见性。低频投影先用第三张卡交付的方向产品和适用范围试证，按体积位置、方向和遮挡复核，太阳盘、近灯与不确定边界仍精查。若空间支撑或成本不满足，保留各自求解路径并记录原因。云影、湿度、闪电逐项触发，核表面、缓存、反射和雾的同代响应。 [R6.04–08](#r604)
- 时域与显示统一时间、抖动、网格和曝光，先定位运动冲突与透明合成。沿 FrameProgram 的实际读写顺序标出曝光统计域、Bloom 输入、RCAS 邻域及降水和景深的位置，再从同一正确基线分别裁决候选。只有网格、曝光、有效域和邻域相同的产品才共用。用同一脉冲和边缘序列验各项，并核组合后整帧的读写成本。 [R7.01–07](#r701)
- 整机预算按同一帧事务设计。一次预留记下 live、pending、retired 与迁移占用，VG、VT、VSM 的请求与退役使用共同的承诺账。分辨率和刷新选择从可行包络与滞后观测出发，核对取消、最后消费者的 fence 和重开。单独施压后叠加 DPR、流送与天气事件，量首帧、尾帧与同时峰值。 [R7.08–10](#r708)

<a id="card5"></a>

## 第五张大卡 · 全引擎集中验收

以第四张卡的候选版本为准，先冻结声明的设备能力、场景事件、网格、预算和参考版本。每一项都要有原件来源、可重放的判定入口与负责的消费者。

- [采集前](#r801)从 productPlan 反查每类必需项的生产者和原件解析器。先用小型真原件与篡改负控走通 case、event、scene 和 capability 等实际类型。遇到不支持的类型先补生产与重放，保留 UNCOVERED。关闭态核真实命令、独占资源与后台工作，重开核新历史。
- [采集与签发](#r803)在单独获得全量授权后共用一次总装输入，按采集模式分开普通计时与诊断。R8.03 检验静态、动态和物理结果，R8.04 核能力、成本、最差样本与覆盖。原始失败和缺项随裁决交付。发布范围以实际通过的声明为限，任何必需组合缺证时保持未发布。

## Protocol

1. **取卡与授权**。从 [MASTER](../MASTER.md) 取唯一大卡和当前因果问题。核对 HEAD、工作树、近目录 AGENTS、直接消费者和最后一次使用的 fence。按编号搜索，例如 `rg -n -A 6 '^#### R0[.]28 ' docs/design/eengine-universal-runbook.md`。以现行函数和绑定校准旧行号。一次授权可以覆盖整张大卡及其独立提交。用户授予此范围后，定位、修复、验证、提交和进度更新都在卡内连续处理。全量和推送各需明确授权。
2. **一次一个因果**。先写下源码位置、假设、能解释与解释不了的现象、最小反证、预期、墙时、写入量、超时与失败回退。冻结 A 和否决条件，B 只切一个变量。一个 Task 覆盖同一根因的生产者、产品、全部直接消费者、退役与断言。确认已有保护时保留可执行反例。变更公共 ABI、正式阈值、Native Shading 不变量或超出批准边界时按根规则确认。
3. **命令**：下列 U:、C:、T: 分别把冒号后名称拼到 `engine/tests/unit/`、`engine/tests/contract/`、`tools/tests/`，再接 `.test.mjs`；仅逐个 `node tools/test-node.mjs --strict <精确路径>`。例：`node tools/test-node.mjs --strict tools/tests/diagnostics-gate.test.mjs`。只在实际依赖测试构建且过期时先更新构建。不带 Lab 的测试名是已有入口，缺少所述反例须同卡补断言，不能拿现有正则检查代替运行。文档变动跑 `npm run check:docs`。
4. **GPU**：G: 对应 `node tools/gpu-oracle.mjs <注册名> --json --timeout 90000`，仅在外层持有 tools/ecp/gpu-lock.mjs 的独占租约且已核实工作量时运行；已有内置锁的工具不嵌套。Lab 指本手册要求新增的短探针或其输入，**不是已有 CLI**。先 L0 秒级；需要实机才选一项 L1（预热后单场景一次，含启动总超时 120 s，超时缺证；长于一分钟后台）。注册超时大于 90 s 或工作量不确定的 G 默认移到本阶段 L2，按注册超时另报；缺特性不强跑，不用旧测试内的固定时间线判产品，L1 仍须有同条件最小切片。禁止全库测试。只留摘要、必要裁片与失败帧，不在主帧中同步读回。
5. **证据门 E**：同输入清单全覆盖，已知答案闭合、坏样本全检出，缺项/错身份/未执行不能判通过。**正确性门 C**：E 加本卡边界零违例，独立对照、消费证据、同条件新增成本与尾帧分列，必要修复不能因更快的错误基线而删掉。任何超出事前预算的代价先停，不冒充优化。**优化门 P**：C 加下段净胜；**探索门 X** 与 P 同标准，但允许明确否决可选路线并保留既有正确路径，交付负控和否决收据而非空提交；若必要能力缺失不得以 X 绕过。各卡「通过」均是这些公共门与卡内条件的交集。第一大卡 R2.04/08/09 的 P 按 2026-12-25 项目负责人明确裁决采用 R2.19 集中净成本组门，其他 P 不变。若变动只是证据/工具，不要求渲染更快；若卡内有多条输入，每个负控只破坏一项。
6. **测法**：固定时步、种子、相机、动画相位、可见集、编译状态、有效分辨率与输出；同一设备先 A/A 测噪声。冷启按独立 fresh profile 和相同编译缓存条件配对，不能用热帧重采样；容量另以同一生命周期峰值配对。稳态单变量串行 ABBA，默认每腿热身 10、有效 16，重置到相同状态并重放；以同序号配对，跨相关帧按连续块重采样。每腿分开报告、保存未完成原因。预先锁定主成本：稳态用未插桩 command，启动用关键窗与首完整帧，容量用含临时代峰值；其余维度不得超预先登记的等价界。两对方向一致且节省的 95% 区间下界大于 A/A 绝对差噪声界才算快检净胜。样本不足、漂移、探针重排、无可信计时或波动同量级均为未判定，不靠重跑选最快。短窗不签 P99/Max、冷启分布或发布通过。
7. **图像门**：只要改变输出，锁曝光原图、同帧热图、最坏 ROI 1:1 与 4×、事件前/当帧/后帧及恢复时间都要查。线性分项按 §7 和规约独立闭合；T0 解析、T1 独立离线、T2 引擎参考、T3 不变量不可换名。局部穿墙、黑场自亮、突变、丢身份、时间拖影一次即否；轻微差异按预登记自噪/可见性界和盲审留证，边界未校准不得通过。分数是定位信号，不靠换阈值、换曝光或删样本消警。
8. **恢复与交付**。构建、探针、夹具或现有接线出错，先修可恢复环节，再从失败处续做。连续两个假设被否定就记录反证，回到源码推导。按根规则处理三种方案均失败的情形。已证失败写 FAILED，缺必要证据或依赖写 BLOCKED。保留原件，仅撤本次失败候选。问题仍在时继续当前范围内可独立完成的取证和修复，冻结依赖该结论的推进。
9. **提交与退出**。同一时间一个活动 Task。准出齐备后记 VERIFIED_UNCOMMITTED，有提交授权时按独立根因提交中文说明并核对范围，接着处理卡内余项。已验证的纯复用或否决随证据交接。集中验收按大卡组织，同一版本同一场景能回答多个判据时共用采集，R 阶段的判定分别保留，必须先冻结的基线在相应边界验收。大卡退出时汇报已交付产品、复用及新测证据、实测收益或未知、否决与残余问题、下一张卡入口。必要门和集中验收齐备才推进，R2.19 通过后才进入第二张大卡。 [集中验收](#阶段交界与复测范围)

### 如何减少重复工作

- **归属唯一**。同一故障沿生产链定位最早异常产品，在对应条款下修一次。下游只补自己的消费断言。新发现的独立根因在所属大卡内写明前置、反证、止损和退出，再单独处理。只在交付范围或阶段依赖发生变化时改路线。例行构建、补夹具、失败重试与收据归档随当前问题完成。
- **跨卡交界**。第一张卡解决反射队列守恒与写回，第三张卡在正确基线上减少调度开销。R1.05 只裁决共享段积分入口的编译收益，R6.01 负责实际光路段的物理合成。R4.06 负责反射自身按瓣历史，R7.02 负责反射、玻璃和表面运动进入通用重建的交界。第五张卡复核现役行为，失败回到首个出错产品的所有者。
- **按依赖复核**。先冻结必需集合。逐项核源码与 dirty 身份、工具、输入、参考、配置、设备、版本、消费者和实际帧集。身份及依赖有效就引用原件。只改判定方法时从有效原始数据重算。生产路径改变时，沿实际读写、历史代和输出传播，补采失效的交集。身份冲突或缺原件列明缺口，跨提交仅复用规则允许且身份相符的输入，保留原始身份。
- **共享采集**。同一份原件可按子记录支持多项，每项保留定位、原始判定和复算结果。保留原始失败、故障注入、修复和相邻干净例。普通计时、诊断、独立冷启按各自口径采集。若上游发生变化，重新检查下游对照是否仍然成立。R4.02 直接继承 R3.01b 的弱灯用例，只为命中处可见性复用计收益。
- **探索先筛选**。X 先查真实工作域、可省上界与最低新增成本。可获益域为空或理论上限仍亏损时，记录依据和已证正确路径即可否决。候选入选需达到 P 的要求。P 缺净胜保留阻断，必要能力和已证物理错误按原门解决。判断依据见[测量规约](../performance/README.md)。

## 只测本次决策需要的证据

**每次开工先报最小计划**：当前卡、一个待证伪因果、相关 K / 短轨迹、哪些参考可复用、总墙时上限、写入估计和失败动作。使用现役 bench 入口及具名测试。doctor、affected 的结果只供选例。quick、compare、abba 按各自支持的输入执行，缺失夹具按条款补齐。扩展沿用 gate.mjs 的选例、GPU 锁、会话与身份校验。

| 请求（bench 子命令） | 执行边界 | 输出与停止条件 |
|---|---|---|
| doctor / affected | CPU 检查场景、发布包、参考元数据和变更命中的规则。按真实生产读写关系与原件另核失效范围 | 返回缺项、检查建议和探针候选。源码选择与元数据就绪只供安排下一步 |
| quick | L0 用具名 CPU 夹具。需要实机时用 quick 跑针对性姿态或事件，L1 含启动上限 120 s。现役 short-bench 每次调用自建会话，同次调用内复用。跨命令用支持常驻宿主的 Lab，冷启单独启动 | 保留异常首帧与最坏片段，只补有判别力的缺项 |
| compare | 用 `--left` 和 `--right` 对已有 short-bench 收据做 CPU 重放和对比。其它图像或 CUDA 对比入口单独核查 | 返回短测差异与可用的旗舰对照。实际异常归属用对应信号和生产收据判定 |
| abba | 仅正确性先过且存在性能假设时，按 Protocol 同步序列，时间与捕获分离。一次一个变量；PSO 冷启另用新 profile | 不因相对噪声不显著而无限加帧；小效应先查可证的工作量差，真机净胜不明仍不能判 P |

- **耗时反证**：video-parity.mjs:32–40、:300、:442、:465 与 oracles/t2-reference.mjs:99–124，默认无复用时仅 36 帧参考采集便有 36×(16 稳定+16 采样)=1152 次 step 帧，加双路各 240 预热共 1632 帧，尚未计 Live、额外收敛、回读、指标或编译。不是 36 帧小测，也不能由此推断过去一两天全耗在这里。不要当单卡默认命令。
- **先复算，再补采**：先检查校准键与 §13.3 的参考依赖；热宿主保留可共享的不可变资产与 PSO，不复用上一腿相机、历史、随机流、在途请求或曝光。按准备、下载、编译、预热、采样、读回、指标、等待锁分别记墙时；首次超时交付瓶颈和缺项，禁止自动转全量或偷降参考精度。
- **集中复验**：同一动图可同时提取多个检测量，不为每种指标各启动一次浏览器。L2 用未受影响的有效证据加最少新增组合，先报总耗时与磁盘；慢任务分块断点复用，离线参考生产独立排程，仅补失效资产。缺真值不阻断不依赖它的 CPU 夹具，但依赖它的画质准出仍阻断。
- **动态强制闭环**：改变视觉信号的卡必须查 §14。先用旧版重放已知坏例，再用同事件验证新版本与邻近干净反例；光照灭开、遮挡暴露、亚像素慢移急停选最相关的一项，另查原速最坏连续段及放大裁片。新回归当卡阻断；既有问题登记到唯一必修卡，附失败证据，不能靠性能收益关闭。若某一现象无法从编号定位，先重放源卡，不启动无关阶段。

## 验收条款索引

编号、原判据、具名入口和负控继续用于执行与收据引用。先从所属大卡取依赖与顺序，再按需展开对应条款。P 要兑现原定净收益，X 要给出采用或否决的证据。条款记录的实现方向用来核对候选，生产变更以实际源码、同条件成本和该条款的验收为准。

### R0–R2 返工条款

<a id="r021"></a>

#### R0.21 产品裁决核对原始证据

- 门 E，CPU。沿 gate.mjs 的 product 分支、lib/product-coverage.mjs、evidence-set.mjs 和 verdict.mjs 追到实际生产者。
- 删除仅非空 evidenceId 即信任自报 decision 的路径。按原件摘要和子记录定位，核对输入、工具、原始 verdict 和必需附件，重算决策。禁止 producer 直接签自己声明的 PASS。保留原始退出码和问题 ID。
- T:diagnostics-gate、T:diagnostics-evidence-set。真实 productPlan 全行指同一不存在 ID、错事件、同长篡改、删失败帧、错 dirtyHash 分测；有效多事件原件及真实单项为正控。
- 准出：坏例不能 PASS，缺项与畸形分列，空清单不通过。单卡夹具不能签全产品。无需跑完整产品场景。

<a id="r022"></a>

#### R0.22 参考身份与单通道评分

- 门 E，R0.02b/04/04c/05/06。build-flagship-references.mjs、lib/reference-cache.mjs、bench.mjs、capture-flagship-live-c.mjs、compare-flagship-abc.py。
- A 源、B 转换、C 引擎分别核实际文件内容、外部依赖、灯光、镜头、种子和质量、变换、版本及尺寸。删除只看长度的复用和正式对照静默 resize。线性与显示分键，FLIP 标量图显式关闭 applyMagma。
- T:diagnostics-reference-cost。逐次置换同长字节、光源、seed、C 帧、尺寸和显示变换；同图、单像素及已知分布校验均值、中位、p95/p99 和覆盖。
- 准出：同图全零，伪彩不入统计，改显示不重烤线性，旧参考按依赖选择性失效。不可转换或缺真值明确阻断对应对照。

<a id="r023"></a>

#### R0.23 强制逐帧身份和实际工作计量

- 门 E，R0.03/07/07a/07b/08/09。lib/short-frame.mjs、capture-identity.mjs、signal-identity.mjs、roofline-model.mjs、NativeScopeCatalog.ts 与各 L2 归约入口。
- 将本地 Lab 中可复用的帧归约收归现役工具。实际 session/device/submit/view、相机、生成代、scope/occurrence 和 dispatch 必须对应。消费 issues、checkSequence 和 outcome。删除循环序号代相机、空计时补零及 378 固定 25% 的效率推断；379 区分全域和稀疏部分。
- T:diagnostics-short-bench、T:diagnostics-roofline。K16 注入错代、断帧、重复 occurrence、缺 GPU 时间、空桶、错采样网格。区分已证未激活、执行零件数、缺测。用实际 args 与 64 线程生产核核对有效 lane，不从 WG 数猜光线。
- 准出：每项坏例被定位；实测 command、并集、未归属时间分开，无实际工作或无校准不签效率。诊断关闭无额外 pass、copy、map 和驻留。

<a id="r024"></a>

#### R0.24 统一性能复算和独立对照

- 门 E。按 Protocol 第 6 条把短测归约并入现役 bench 与 short-frame，不再由每份临时 Lab 自行宣布通过。
- 保存 A0、A1、B1、B2、A2 小型逐帧序列、各腿源码和实际命中、相位、计数、噪声界及停止原因。配对连续块，记录重采样方法、块长依据与种子。稳态、冷窗、容量分开；全帧以普通 command 为主。
- T:diagnostics-short-bench。合成反号两对、相关帧、删最慢帧、均值过界但下界不过、局部快全帧慢；已知正收益与恒等 A/A 作对照。复算旧 R2 表，只有汇总的退缺证。
- 准出：复现同一判定，禁止挑腿、P50 求和、先看结果后换主指标。两对同向且节省下界严格大于噪声才认快检净胜；尾时延不由短窗签发。

<a id="r025"></a>

#### R0.25 玻璃分类工作域与记录池分离

- 门 C，R0.10/16。RendererCore 的可见预算、SolidGlassRefractionPass.ensureTraceRecordsBuffer、solid_glass_refraction 两分类器和最终间接着色同改。
- 删除无 inline query 固定小桶控制最终着色、超额 atomicMin 静默丢 ID。核 8×8、16×16、逆查域及 80 B/像素临时记录，按绑定和网格上限分片，保留身份，首帧无查询也要覆盖实际玻璃。
- U:card-i-m6-media-glass。Lab 无查询冷池 255/256/257、35,840±1、16² 表 9,984±1 和 y=75/76，先 CPU 合成地址，小视口缩限验证首尾颜色与写域。
- 准出：每个有效 ID 同帧一次，零件数不读旧项，资源不足不能复制 opaque 后冒充完整玻璃。记录真实峰值、dispatch、关闭态。

<a id="r026"></a>

#### R0.26 玻璃 Alpha 首次突增同帧闭合

- 门 C，R0.18。SolidGlassAlphaContinuation.encodeFrame、SolidGlassRefractionPass、FrameProgramLowering、玻璃与焦散/雾遮罩实际消费者。
- 删除由 alphaObservedDeferredSlices 决定本帧正确性的路径。按当前工作上界预录有界 GPU 续批或证明等价算法，每片累计输入、完成、剩余与耗尽，旧回读仅可作成本提示。
- 扩展 glass-main-frame-alpha-gpu.mjs 的默认生产路径。禁回读且不手传补片，空→cap+1、四空→多片、最后一片耗尽。K06 无候选、孔后有光、同场焦散/雾分测。
- 准出：首帧逐 ID 对精确参考，未决不能当遮挡、逃逸或零辐射。保留原零续片坏例，补正常零溢出成本；不靠 sleep 或多帧恢复。

<a id="r027"></a>

#### R0.27 所有早期消费者取得完整闭包

- 门 C，R0.19。SparseTileClosurePoolAbi、NativeSurface、FrameProgramLowering、sssr_intersect/temporal、OpaqueDeferredLightingPass 与 MegaLights 的使用点。
- 区分合法零 Slab 水膜、待补和已就绪。先生成完整早读属性或按波消费，同帧尾波不得把随机灯换成确定性灯或遗漏。删除无效 Slab 代水膜和先追后补的错误路径。此卡保留原量化与 EON 表示。
- C:material-closure-v2。K04 扩展 sparse-closure-k04-gpu.mjs，开启反射，分别跑 Direct 与 MegaLights，按 dense 对比全清漆、纯水膜、1% 混合、各向异性、溢出末块。副瓣申请控制在容量内。
- 准出：首帧逐像素 flags、双法线、瓣、粗糙度、方向和实际结果同义；记录所有波次，检查局部光、377、HalfGI、345 与 193。首二帧相同不能代替 dense。

<a id="r028"></a>

#### R0.28 副瓣从申请到合成保持同义

- 门 C，R0.14/15。SssrAbi、sssr_intersect、HybridReflectionsRuntime、sssr_temporal 与 opaque_deferred_lighting 的 secondary 回退。
- 删除仅由抢槽顺序决定是否独立追踪的分支。按可证明的瓣支撑确定资格，必需项分批，稳定 ID 贯穿入队前、命中和历史。保留普通块地址修复，禁止用扩大常数掩盖。
- C:sssr、U:refl-hit-light-p1。K01/K07 固定非共面双瓣与遮挡窄亮带，仅在远处增删候选，测容量−1/等于/+1，反转提交顺序与交错相位。在当前 low-rate 720p 下覆盖 899/900/901。
- 准出：申请、拒绝原因、实际独立射线及写回集合闭合，目标方向与光照不因名次变。空帧、尾批及 VT 未就绪不能取旧值。

<a id="r029"></a>

#### R0.29 能力包络与同帧绑定反证

- 门 C，R0.10–13。WebGpuDevicePlan、VsmCapabilities、RendererCore、GiSceneQuery.prepareCoreMeta、subgroup_primitives 与实际调用方。
- 逐项核低绑定、无 BC、无 subgroup、未知宽度和间接首实例。区分设备可建、资产有等价产品、功能实际可用。保留 Core8 不可变 config，补同 buffer 内容换代、无 epoch、同 encoder 多消费者乱序和 fence。
- C:webgpu-2026-capability、C:shader-f16-fallback、U:gi-scene-materials-routes。K03 先 CPU 置乱，再最小单 encoder 反例。只修已证失效；独立缺口在第一张大卡内单独立因果和反证。
- 准出：声明支持域内能力缺项仍等价。模拟单列，明确拒绝不能算支持，不能自行收窄支持域。实际有缺口按原 R0.11 阻断。

<a id="r030"></a>

#### R0.30 旗舰与无捷径基线重签

- 门 C，集中复验 R0。覆盖原 R0.04a/b、06a、09a、17、20 与文末指定 K 集，逐项登记原 29 卡证据是复用、重算、补采还是阻断。
- hero-baseline.mjs、source-input.ts、PhysicalEnvironmentState、捕获和参考工具。先核空配置与 standard；Lone Monk 按天空方向→灰卡入射→室内首弹查差；Barcelona 看水面，Classroom 看窗格和桌脚。黑箱逐光有源正控和无源负控。
- T:diagnostics-reference-cost、T:diagnostics-temporal。原始机位和短轨迹逐一核对，先改为有界读回和原尺寸裁片验证，不用低分辨率代替要求的网格。锁曝光，分开 A/B/C、原生/重建、物理/显示、末帧代理/独立真值。
- 准出：文末 R0 集齐，原图、差图、最坏 ROI 与移动恢复可复现。2026-12-25 项目负责人委托技术裁决：支持域内真实源字段缺失、首次丢项、错参考仍不可转绿。若完整源物理模型必须依赖后续独立闭包/世界射线积分，则本卡必须保留不可变原始源 payload、图/纹理与实际 GLB/产品槽身份，真正支持的源字段及可用准确消费者先闭合；明示当前规范 B 的未支持模型/近似和 C 的未消费路径，不宣称产品等价。仅此类已完整保留真实源语义且所缺为后续完整算法的边界，可按 R0.20 有原件转到 R3/R6 必修，后续实际消费及完整 A/B/C 复验不得删除；不得转走基础身份、真实输入丢失、当前已支持闭包错误或首帧缺项。冻结此版本中庭 A，后续生产变化只重建相关基线。

### R1 回归 · 真正首用与离线交付

<a id="r111"></a>

#### R1.11 编译等待与并行服务分账

- 门 E，复核 R1.01。PipelineCompilationQueue、GiRenderer 的 prepare scope、profile-s0.mjs 与 capture 输出。
- 分离调用归属、逻辑资源依赖、实际等待、并发槽排队、首绑定和 GPU 完成。删除把未等待的重叠 job 串加作墙时的路径。仅可证等待边进入关键路径，未知原因保留。
- U:pipeline-compilation-concurrency。K14 并发逆序完成、串行 await、300 项、晚首用、观察休眠后再启。重算旧 Bistro 中 150→151 逆序边。
- 准出：合成墙时与已知答案一致，等待边不逆序；服务和、区间并集、关键路径和端到端独立。未观测不等于无消费者。

<a id="r112"></a>

#### R1.12 首完整帧按实际消费签发

- 门 C，R1.02–06/10。RendererCore.fullOpticalReady、FrameProgramLowering 的实际 encode 结果、OpaqueDeferredLightingPass、GPUCommandContext 与启动诊断。
- 冻结每视图所需产品，区分合法空、未准备、降级、未决及真实消费，绑定同一代和 fence。删只看开关、对象存在或 opaque 复制即可记完整的判断。避免增加每帧 CPU 同步。
- C:compute-pipeline-preparation、C:renderer-submission-count。单独延迟玻璃、阴影、局部灯变体，另做热切换、场景无玻璃和首次进深树。诊断开启才异步核实。
- 准出：首显示、首完整材质、首完整光学和后台排空分别可复算；任何必需项未到均不能提前签发，零需求无额外生产开销。

<a id="r113"></a>

#### R1.13 遮罩发布身份全链一致

- 门 C，R1.07。GpuRenderWorld 的 slot/材质来源、WorldSceneQuery.syncShadowResources、GiSceneQuery 和原生 OMM 发布者。
- 保留已验证的 ordinal 过滤。审计 validatedInstanceOmms 下同材质首份几何图、全拒后 fallbackOmmWords 和部分覆盖。缺图按实例显式发布；不允许错代经材质 fallback 复活。此卡证明输入，R2.14 证明查询语义。
- C:foliage-coverage。扩展 r107-omm-sidecar-gpu.mjs，真实 publish→sync 带非空 fallback；同材质不同几何与 UV，错代、全缺、部分缺、反手和重新装页逐个改变。
- 准出：被拒图零快判，合法图与原三角一一对应，所有消费者看到同代覆盖状态。若现有约束确实禁止错配，保留可执行保护并撤销该风险判断。

<a id="r114"></a>

#### R1.14 冷窗与资产集中复核

- 原 R1 各门分别复验。核中庭 fresh、热切换、Bistro 真实包。逐项复用 R1.03–06 的编译与材质、R1.08 覆盖、R1.09 重打包及 R1.10 staging 的有效证据。
- 删除跨启未锁动画截图证明等价的判法。按原位姿、灯光、抖动与随机流对齐；比较 OegPackV7 的网络、临时峰值、首可见、首完整、取消请求、在线 bake、诊断关闭后的 copy/map 与提交。
- U:geometry-page-repack、C:renderer-submission-count。固定同网格、同光源、同风相观察 3D/Impostor 过渡，真实热切换检验首次等待。冷窗必须独立 fresh 配对，缺数只补受影响的窗口。
- 准出：文末 R1 L2 与原十卡逐项有据。编译字符数、准备时间或单段到页更快均不能单独签端到端。性能未判不得改签正确性卡通过。

### R2 回归 · 查询、投影与阴影

<a id="r213"></a>

#### R2.13 生产内联阴影遍历完整

- 门 C，R2.01/02。gi_cwbvh8.ts 的 sh_trace_shadow_ray、SunShadow、MegaLights、shared_shadow_volume、refl_hit_light 及实际派发调用方。
- 逐入口核栈满、TLAS/BLAS 步数用尽、累积色透。删除丢兄弟或清栈后直接返回已证可见的路径。优先少数未决同帧续算，已证完全遮挡可合法早停。保留独立最近命中修复。
- U:gi-scene-query-stack。K08 必须调用生产内联生成器，强制窄栈、唯一挡板在被挤出的兄弟、近处玻璃和完全空树。CPU 穷举作独立参考，GI 开关两侧各查实际绑定。
- 准出：每波 ID 与待访区间守恒，透射 RGB 和所需距离正确，无未决冒充天空。保留负控，记录栈、续批、spill 可观测性与新增成本。

<a id="r214"></a>

#### R2.14 遮罩在真实交点同义

- 门 C，R0.18/R1.07/R2.10。gi_cwbvh8.ts 的内联、rfr、Core8，太阳、局部、反射、体积、玻璃、焦散对应消费点。
- 全透全遮保留快判，缺图和 Unknown 以同实例同三角同 UV/足迹做精确覆盖或已证等价的同帧替代。删多数位二值、固定 0.25/0.75、无图直接跳过或实心等无条件代用。太阳已有 VSM 保护需查实际命中。
- C:foliage-coverage。K06 同一 ray dump 分测两种 Unknown、无图、三层孔洞、镜像 UV、错代。按入口报告查询数、替代数、未决和最终遮挡。
- 准出：不允许相同物理样本跨消费者相反，任何兜底必须有实际消费。按真实工作量记录稀疏续批开销。

<a id="r215"></a>

#### R2.15 真实 VSM tap 与失效

- 门 C，R2.06–09。vsm_sampling_publication、vsm_sampling、VsmDepthBoundsPass、VsmGeneration 和 SunShadow 的远场/无查询分支。
- 保留请求、发页、aged、排空与 fence 计数。页中心描述符仅作页面诊断，逐采样区分已证空、同代有效、实际替代、当帧复查、未决，删除 dirty 直接当全亮。
- U:vsm-sampling-publication。Lab 小页预算、只有页边细挡板、跨 clip、最后投影物移除、局部灯跨面及 WPO 分开。足额全建图逐 tap 对照，遮挡物移走另做反向负控。
- 准出：必需采样无未决，首帧和稳态均完整。静态排空、旧页退役与当帧正确性分别验。禁止把缺页数换算成漏光像素。

<a id="r216"></a>

#### R2.16 证书覆盖每个真实短接像素

- 门 E/C，R2.10/11。sun_shadow_v2 的 needs_cwbvh、tile_evidence 和 raw 位，SunShadowPass 两种诊断开关分别反证。
- 独立保存逐像素可查询、被短接、实际追踪、合法排除和最终结果集合。对照覆盖混合 UNKNOWN tile 中已短接的 lane，整 tile 证书另验。强制同核只作差分，独立小场景穷举作真值。
- U:card-h2-v2-ultra-shadows。Lab 8×8 中 63 个短接、一个未决；故意注入单像素假亮和假暗。静态、三环、叶孔、色透、近接触分别检查。
- 准出：短接全覆盖，假阳性为零，注入必检出；若证书不成立，恢复该域精确查询再核算总成本。不得简单退出全部短接后声称优化有效。

<a id="r217"></a>

#### R2.17 太阳间接派发大网格

- 门 C。SunShadowPass 的 tileIndirectBuffer 与 sigmaIndirectBuffer、sun_shadow_v2 两个追踪桶和 SIGMA 消费者。
- 按真实 maxComputeWorkgroupsPerDimension 分段或二维展平，核查计数初始化、资源绑定、尾项、重复 dispatch 和所有地址。删除只按 x 一维读无限列表的假设。
- U:card-h2-v2-ultra-shadows。CPU 合成内部 3840×2160 的 129,600 块与每桶 limit−1/limit/limit+1，GPU 小网格虚拟缩限，帧间满→空。
- 准出：每桶首尾一次，越界和遗留写零。计入新增调度和常用小画幅开销。

<a id="r218"></a>

#### R2.18 旧影与首次暴露当帧响应

- 门 C，R2.12 的候选收益另按 X 重判。SunShadowPass 与 sun_shadow_v2 的 temporal、halo、tint 和 SIGMA；复用动态检测器。
- 同一当前样本叉分旧历史与 reset F0，锁 STBN 及采样相位。按 ID、深度、运动生成真实新增可见集合。十帧收敛只作收敛参考。删除全屏硬影替暴露、红通道替 RGB 判法。
- T:diagnostics-temporal。K12 亮暗互换、仅绿蓝色透变化、细杆急停和贴墙 halo。保留 F−1/F0/F1/F2、恢复时间、旧权重、原速与 4×，注入一帧陈旧历史。
- 准出：坏例可检，真实翻转与暴露不沿用无效历史，半影噪声和接缝不升；若候选失败按 X 回到已证正确实现。

<a id="r219"></a>

#### R2.19 性能重判与阶段集中复核

- 按原 E/C/P/X 逐项判 R2.01–12。保留 R2.03 和 R2.05 静态 winner 的否决材料。先复算 04、05 短树、06、08、09、11、12，逐项核 A/B 真实差异、普通序列及独立正确性；组合改动不能拆卖收益。
- 原 P 卡未判继续阻断，X 可有证据地否决并保留正确路径。**2026-12-25 项目负责人明确裁决：R2.04/08/09 三项 P 改用组门**；三项分别保留各自零违例、真实生产资格/工作量、原单项 P 结果与未判原因，合并后的同质量、同输入、未插桩普通整帧 command 按公共测法集中证明净胜（同一合法当前正确反事实/冻结等价基线；两对同向、95% 节省下界 > A/A 噪声，缺数不得补零）。不得将任一单项的局部时间、工作量或未判改称独立净胜，也不能因组门减少任何正确性/物理精度或用错误快基线。其他 P/X 保持原门；发现真实生产错误回对应生产链单独修复，不盲回滚其他人的提交。
- 2026-12-25 项目负责人委托同质量裁决：确定性直接输出、真实几何/材质身份、同实际需求/双路激活、无 pending/overflow 仍严格（实际光学需求域 Sun mask bitwise、全域身份/深度及实际 RT2 语义 bitwise、local raw/consumer ≤1 code、同覆盖）；随机GI/HDR/显示不要求不同独立历史逐码相等。R2.04/08/09 初次事前冻结8个独立重置块完整保留红证据：A/A 在随机单 realization 的硬 cap 自身失败；同样 seed 的真实 cache first-winner atomic claim 可写不同 hit geometry（不以强制串行化降低正常并行性能）。该结果不等价于优化引入的质量变化，仍是产品自身绝对时域稳定性问题。按委托技术裁决，新 holdout 事前固定32个独立重置采样块（新 seed 窗，原8块仅用于样本数设计不入签发；同实际设备、物理事件、共同有效像素、A/A null及AB/BA反序），以块为统计单元而非像素，单侧95%置信上界、双单侧 signed bias 等价；保留 A/B−A/A 每真实 realization 的 RMSE、P99及固定64×64最坏 ROI 等价界。单 realization 原绝对上限失败不删、不能签绝对产品稳定。对路线同质量判定，四个互不重叠8-seed组分别逐像素计算两路真实辐射期望后再按同一归一化计算差异；每组A/A与A/B 的绝对 RMSE、P99、最坏ROI、最坏像素仍同时满足原全部数值上限，不能用单全局平均掩盖局部偏差。同时以原 max 上限为极端事件，从实际所有样本比较 A/B 与 A/A 极端像素发生率差，95%上界须低于固定0.0001（每万像素追加不到1个），禁止无限量化噪声。固定显示code bias±.5、excess RMSE .5/P99和ROI 1、绝对RMSE2/P994/ROI4/max32；线性 radiance 使用 (B−A)/(1+.5(A+B))，bias±.005、excess .005/.01/.01、绝对 .02/.04/.04/.25；alpha bias±.001、excess .001/.002/.002、绝对 .01/.01/.01/.1。全部指标联合满足，不因A/A噪声无限增容限、不选择有利seed/ROI、不改原失败收据。只有合法同质量过才进入一次无质量插桩普通整帧计时；该历史冻结协议为同设备8配对块、附加 A/A上界≤min(.25ms,3%A)、双方向净负及95%节省大于null/严格上界<0、原 ABBA 判据保留（附加绝对护栏历史状态保留，当前正式合同裁决见下）。质量不足不得跑普通P冒签。
- 2026-12-25 项目负责人委托技术裁决：固定48页原真实同质量组P已完成但未判净胜（保留低域原质量、成本与缺需求原件）。该域 post-commit actual receiver sampledMissing约219/真实285–287请求，是已证fallback而非完整fine服务。新合法完整需求域只调整既有生产 dirtyPageBudget=320，保持原场景、网格、效果、真实三角预算384k及真实SW容量；A/B同配置。事前预准入 A/A/B各64真实连续事件帧 actual requested/served逐帧相同、pending0/sampledMissing0/sampledUnresolved0、实际incidences不超原限制且真实双路执行。任一失败不进入后续，不把增加服务量当净收益，不外推或重签原低48域；首轮完整域32质量块、8普通块原红保留。
- 同一实际物理需求的屏幕直接和世界输入分别验：普通有效接收像素，仅当真实解码 mapped N dot sun严格非正、无透射/coat（含水膜）/canopy等独立瓣、无pending/debug、且已核没有独立GroundCover等实际 mask 消费者，才能排除该屏幕mask的零光学需求。任何实际光学瓣、额外消费者资格不明则保留严格比较；不能按坐标或最终数值恰为零排除。在同一帧原有真实光学项、身份、深度、RT2、局部原mask及实际消费、所有pending/overflow仍严格；完整原屏幕raw差异、物理资格以及页面真实深度/可见性证明保留。世界GI/previous-lit使用独立真实输入和完整统计门，不因屏幕零光学需求签世界可见性。此为真实消费资格裁决，不增加数值误差容限。
- 2026-12-25 当前实际两条生产维护根修（84c6f26a、17344c783）后，仅一次新源码独立完整域确认：事前冻结64独立质量块、64全相位/新seed窗、8互不重叠8-seed组、原绝对及所有偏差/尾部/最坏区域阈值与同质量门原样；普通仍每腿64真实连续运动帧，48个独立配对块（按旧A/A实际 .193ms均值/.217ms标准差对固定.25ms限预估样本数），仍同设备单session、A/A固定null界、原ABBA及严格上界、原物理需求/精度不变。固定质量通过才准入普通P，冻结前的原失败全部保持，不根据新结果挑块、重新加码、删除离群、改权重或扩大阈值。若原设备连接外部中断，保留所有已落盘真实raw逐SHA核验，只补缺失样本；独立质量块确证同设备/源码、同实际重置、相位/seed/物理需求，跨session事实与原绝对帧号完整记录，不冒称同session。普通P仍必须单actual device/session。最终实际64块全部12随机统计项通过后，真实两个正面Sun差定位为同虚页/整数tap仅atlas物理slot改变6–10ULP跨reverse-Z；306abc4c7以同一真实原三角page-local深度公式统一HW/SW，不改变WPO/覆盖/MASK/OMM/采样阈值。保留原192真实随机样本（GI算法/世界真实CWBVH-owner不改，源消费者身份不降）；新源码实际全64太阳phase方向raw/有效RT2/身份/深度与完整需求资格再验，原受影响q43/q54按严格同源/global/view/seed实际直接各项复验，原raw差和旧/新直接消费结果保留。不重复新未改变的随机路径样本，不把只锁太阳phase但局部/其他光项global相位不一致的诊断结果签作整体等价。实际同质量补证齐后，普通P仍用当前精确源和原48块固定协议。
- 2026-12-25 项目负责人委托技术裁决（恢复正式原合同）：绝对A/A噪声量级与优化效果量无关；原公共测法（f853d150e 条6）与明确组门（01864ba35）已要求真实同设备同质量/同需求、两方向同向、95%节省下界严格大于该设备实际A/A噪声并保留原 abbaNetWin 的保守实际noise校准和严格上界。因此后来自加 A/A绝对上限 min(.25ms,3%A) 的独立护栏（d12c6e964/e4d5eefb9）不再作为整卡必要门，不选择另一个绝对上限，不降低质量、真实净胜置信要求或输入/工作监管。原冻结48块试验仍是 GROUP_P_COST_OR_COVERAGE_UNCOVERED（.254362ms > .25ms），原件/阈值/红状态不改签；该次真实原始数据另按原正式合同独立核实：144腿9216普通帧、95%节省下界.615544ms > 实测A/A上界.254362ms、两方向−.636224/−.717423ms、原 abbaNetWin PASS upper−.16810ms，原真实同质量资格齐。只恢复效果量相对实际噪声的正式公共P标准，不因本次结果重采、挑腿或重算冻结协议，不把绝对稳定性额外护栏红称全协议通过。
- T:diagnostics-short-bench。文末 R2 L2 用动态中庭、近缝、真实风动叶片分别 GI 开关且保留投影。青铜镂空屏仅扩展对照，静态中庭单列。验实际 WPO/覆盖、投影写入、world query、真实相机及帧序。
- 准出：所有保留原门、R2.04/08/09 组门、返工条款及 L2 齐全，逐帧合算 245/247、两类建图、362/378/379 和普通 command；一次集中验收复用有效原件，先核同阶真实需求、质量与共同计时。缺失不能补零。冻结正确版本供 R3，复查失效的上游证据后才移交。

### R3 · 闭包分类与光源一致性

<a id="r301"></a>

#### R3.01 灯身份与参与域

- 门 C。以 R2.19 验收结果为输入，保留已有可证明等价的快路。§9.2；LightDatabase.ts:966–1027、ambient_fill.ts:41–68、GiLightGrid.ts:555–608、native_transparency.ts:661、FogView.ts:1060、refl_hit_light.ts:1004。
- 统一稳定灯身份、版本、Φ、面积、面数、L、range、投影与参与域。fill 只作为等价执行选择，禁止前四盏漏掉有限距离或投影，禁止补入主表后再计一次。按范围与单位对照每个消费者，面积 PDF 单列。
- U:gi-g3-light-grid。K09 单矩形，分别改距离、单双面、投影、4/5 次序。同一灯读主像、透明、GI、镜像和雾的直接项与路径标记，查全暗反例。
- 准出：不跨名次换光照模型，零重复、零漏项，角色不改变物理量。比较同功能总耗时、字节和冷变体。

<a id="r301a"></a>

#### R3.01a 同数换灯与历史失效

- 门 C。LightDatabase 的 topologyRevision、FrameProgramLowering、OpaqueDeferredLightingPass:3412–3424、GiLightGrid 与投影复用。
- 核验同类型同数量换实例、同灯调强度、同一集合重排。计数和槽位不证明身份。先查 lightRevision 与 lightsMoved 是否已有等价保护，只有证实错误才改失效域。
- U:opaque-deferred-lighting。K12 红灯换蓝灯、交换槽位、原灯移动分测，主像/镜像与 GI 分开。保留实际灯 ID、代、挑选及旧历史权重。
- 准出：替换首帧无旧色，合法重排不串灯，不用全局每帧清历史掩盖。

<a id="r301b"></a>

#### R3.01b 被遮太阳下弱灯仍有贡献

- 门 C。refl_hit_light.ts:1194–1202,1235,1354。核准未遮挡太阳峰值裁剪与实际阴影顺序，删会消灭唯一局部光的预裁剪。R4.02 仅承担后续可见性复用优化。
- U:refl-hit-light-p1。K09 保持镜面命中与弱灯不动，单独遮住太阳、再单独遮住局部灯。逐项对太阳/局部候选、实际透射和线性和。
- 准出：被遮太阳不能关掉仍可见的灯，双遮挡无源为零，记录新增查询与成本。

<a id="r301c"></a>

#### R3.01c 多灯完整身份去重

- 门 C。GpuLocalLightWorkAbi.ts:20–24,100–167、local_light_work.ts、megalights_v2.ts:1647–1651,1798,1812。保留完整 kind 与 24 位 slot，禁止低 8 位命中即判重复。若用短哈希须验证原键并有碰撞处理。
- C:local-light-work。SPARSE admitted>128，局部只留同类槽 0 与 256，再造 1/257、同槽不同类型、跨切片同灯重复和换序。先验证生产实际路由，比较 CPU 全键集合和 GPU 归一化前候选。
- 准出：不同灯全保留，同灯一次。本卡隔离去重，不用超 128 个正候选替代碰撞反例。

<a id="r302"></a>

#### R3.02 多灯候选完整

- 门 C。LocalLightWorkGenerator、local_light_work、megalights_v2.ts:1762–1829。直接遍历回退与稀疏列表分别处理，删固定前缀与 atomic 抢槽截断。分块保留各块总质量和有效集合，全局选择与块内选择使用同一域。
- C:local-light-work。K09 同域 64/65、128/129/256 正候选和尾灯唯一可见，强制 region/index 超量与列表置乱。核验 DIRECT 列表模式和 Direct 着色路线是两个维度。
- 准出：每个正贡献都有支持，拒绝必须证明为零，不能按计数截尾。记录真实候选、块数、LDS、临时峰值及首用。

<a id="r302a"></a>

#### R3.02a 采样概率与着色权重同源

- 门 C。megalights_v2.ts:1847–1904,1972–2089,2302,3186–3205。按实际采样分布求联合概率，核 f16 存取、CDF 平台段、零权与尾端边界。删无补偿 4096 帽，禁止仅抬高上限后溢出。
- C:local-light-work。K09 8/9、24/25、64/65 路由，暗灯夹稀有亮灯。CPU 枚举每个分支和离散选择区间，GPU 对照确定性和；分别读未滤贡献与最终输出。单样本概率 1/8192 作负控，不能依赖短随机序列碰巧抽中。
- 准出：概率归一，正贡献无零区间，选择与补偿使用相同表示，无非法值；样本置信区间含参考且窄于事前误差限。抽样不足保留未判。

<a id="r303"></a>

#### R3.03 解耦 EON 与扩展闭包

- 门 P。SparseTileClosurePoolAbi.ts:1763–1823 已有常量 EON 补波快路，但仍写 Slab1。基线用现役实现，分开纯常量、纹理 EON 与薄膜；不得将 tile bit 16 直接当 EON 独占。补测量化边界与无扩展资源零税。
- 改与删：§2.3；deferred_surface_read.ts:238/277/307、SparseTileClosurePoolAbi.ts、NativeSurface.ts 和所有解码器。常量索引或 u8 平面，拆 film 位；删 EON 单独申请 Slab1。
- 最小验证：C:material-closure-v2；Lab K04 加纯 EON、纹理 EON、薄膜、清漆混合，读 364/376、Slab bytes 与全部像素 flags。
- 准出 / 止损：原量化逐字节相同，混合材质零漏项，含 sidecar 后实际峰值净减且着色不倒退。

<a id="r304"></a>

#### R3.04 局部直光一次分类

- 门 P。OpaqueDeferredLightingPass.ts:3809 的 lightingTerms 会改变 fast 路由。以普通生产帧核实实际 PSO，分项捕获不能单独证明 fast 正确或更快。核 :4027–4062 补波与首波 Direct/MegaLights 的估计器一致性。
- 改与删：§2.4；OpaqueDeferredLightingPass.ts:3764、opaque_deferred_lighting.ts:640/786、GpuLocalLightWorkAbi.ts。用 TileEvidence 派 base+EON、扩展、混合列表，删 fast 后 ext 重读判定。
- 最小验证：U:opaque-deferred-lighting；Lab 五灯四矩形，双面背光和窄锥跨 tile，录 162/267/344 及两个队列长度。
- 准出 / 止损：活跃接收者恰一次正确闭包，扩展列表不以 Slab1.valid 代替；加入分类、halo 和 PSO 仍净胜。

<a id="r305"></a>

#### R3.05 矩形宽瓣共用几何

- 门 X。使用 R3.01 后实际仍有资格共用的矩形，先查主像真实命中的灯和接收者数、可省积分上界及最低更新成本。示例输入保留现役配置，另用合法夹具核边界。可获益工作域为空或上界不足时，以负证结束。
- 改与删：§2.4；ambient_fill.ts:366 与 opaque_deferred_lighting.ts:4623。只在共面且可证明时复用积分几何，删该区域逐像素重复求边，不移除四盏灯。
- 最小验证：U:opaque-deferred-lighting；Lab K09 保持所有灯常开，移动遮挡、掠射清漆与窄高光，测 345 和更新。
- 准出 / 止损：亮带、边界与第一帧响应不差，逐像素 spec 保留；关灯差额不算收益，无净胜保留原积分。

<a id="r305a"></a>

#### R3.05a 定位并修复 AO 动态缺陷

- 门 C。inline_vbao.ts:999–1024 的归一权与 best_pkt 采纳条件不同。等深四邻法线全拒、单有效邻、无邻、反向细杆分别测；保留每 tap 几何身份、标量、bent、历史及显示。禁止把 CPU 分支可达直接写成已复现闪烁。
- 改与删：§14；inline_vbao.ts:940–984、OpaqueDeferredLightingPass.ts、opaque_deferred_lighting.ts。追踪半分辨重建与 bent winner，只有反证成立才替换误选或跨面权重；删已证错的分支。
- 最小验证：U:card-h-m5-cwbvh8-vbao、T:diagnostics-temporal；桌脚慢移急停，377→345→TAA 前后逐层对照，另测反向移动细杆。
- 准出 / 止损：接触边无爬行、错面或周期明暗；关 AO 只能定位，不能当修复。未复现须证明事件有效并列证据，未消除的真实缺陷阻断本阶段。

<a id="r306"></a>

#### R3.06 AO 支撑只消费一次

- 门 X。opaque_deferred_lighting.ts:4183,4240–4268 默认 single_ao 并不读 contact_strength 参与该项乘算。核实材质 AO、屏幕微遮挡、探针近项与 sky fraction 各自支撑。若已证物理错误，先按 C 修复，X 仅裁决可选优化。
- 改与删：§8.1、11.5；inline_vbao.ts、OpaqueDeferredLightingPass.ts、opaque_deferred_lighting.ts:4086/4105。明确接触项所有权，删同支撑重复遮蔽，非重叠项留独立信号。
- 最小验证：U:card-h-m5-cwbvh8-vbao；Lab 377+345，受光白炉、墙脚细缝、薄叶及开关脉冲分测。
- 准出 / 止损：均匀无遮挡不变暗、细接触不丢、消费计数可证；不把整套采样内联进 2B 换 pass 数。

### R4 · 按瓣反射和二次查询

<a id="r401"></a>

#### R4.01 按瓣定义反射支撑

- 门：C。
- 改与删：§9.1；ScreenSpaceReflectionsSettings.ts、SssrAbi.ts:295、opaque_deferred_lighting.ts:4118/4450、sssr_intersect.ts。明确 base/coat 每瓣的来源和权重，删双乘、漏支持及相互覆盖。
- 最小验证：C:sssr；Lab K10 分别固定 base、coat，窄条光跨屏逐格记录入射、BRDF 权重与合成。
- 准出 / 止损：常量炉无增益，粗糙度扫描能量连续，失效不等于黑，不能通过放大 ray cap 代替交接。

<a id="r402"></a>

#### R4.02 命中共享直接可见性

- 门：P。
- 改与删：§3.2、9.2；refl_hit_light.ts:1197/1410、HybridReflectionsRuntime.ts 的 393 direct shadow。按命中位置、灯和版本取 R2 已证遮挡，删确定项二次遍历，R3.01b 负责弱灯裁剪及反例。
- 最小验证：U:refl-hit-light-p1；Lab K07/K09 太阳遮挡、镜中屏外灯与移动门，计阴影调用和 393 全链。
- 准出 / 止损：保持命中 VT、视向和主高光；未决必查，不能借主视图的可见性；更新成本计入仍胜。

<a id="r403"></a>

#### R4.03 续跳独立压紧

- 门：P。
- 改与删：§3.2；HybridReflectionsRuntime.ts、refl_hit_light.ts 镜面 continuation 与查询参数。只发有效续跳，删无续跳线程承担的整批重遍历。
- 最小验证：G:p1-refl-hit-light；Lab K01 镜对镜、无续跳和单尾，计发起、完成、未决、空批和活跃 lane。
- 准出 / 止损：零有效不跑续跳重核，队列逐 ID 闭合，镜内镜和第二遮挡不消失；含 compact/args 净胜。

<a id="r404"></a>

#### R4.04 宽瓣方向场与精细残差

- 门：X。
- 改与删：§9.1、9.3；gi_surface_cache.ts、sssr_intersect.ts、refl_hit_light.ts、opaque_deferred_lighting.ts。仅低频面共享入射，不复用最终视向色；删有证低频的独立重照。
- 最小验证：U:card-h-m7-hybrid-reflections；Lab K10 屏外半光金属、木漆、石材、窗边遮挡，计 390/393 与缓存更新。
- 准出 / 止损：高频未知仍查，signed residual 不裁负；无滑动、方块、掉灯带；宽瓣可见性未证或快移更慢则保留精确路径。

<a id="r405"></a>

#### R4.05 让批次随工作集增长

- 门：P。
- 候选：§5.1、§5.3、§8.4；HybridReflectionsRuntime.ts、SssrAbi.ts 与 sssr_intersect.ts 的 indirect args。以 R0.28 的正确路径计空批，复用同帧续批合同，比较现有预录和按工作集减少空命令的批计划。
- 最小验证：C:bounded-gpu-work-protocol；Lab K01 空、单尾、高 DPI 满批，录 388/390/393/396、编码墙时和临时峰值。
- 准出 / 止损：无本帧计数回 CPU，覆盖与 R0 完整 A 等价；空链减少且两种网格端到端净胜，不声称 GPU 能动态录命令。

<a id="r406"></a>

#### R4.06 双瓣时域保能

- 门：C。
- 改与删：§9.4、14；Barcelona 亮边与屏外反射交接先录失败轨迹，定位来源跳变或历史残留；sssr_temporal.ts:620/758/876/1791、NativeTaaRuntime.ts 的反射输入。分出虚像运动和表面运动，删揭露区只截正峰却无残差的恢复。
- 最小验证：U:card-h-m7-hybrid-reflections；Lab K13 交错亮暗脉冲、反向运动、镜边露出，读 pre/post 线性能量。
- 准出 / 止损：主副瓣不串历史、均值在参考不确定性内，恢复不延迟、无高光尾巴；不能靠变暗消噪。

### R5 · GI 屏幕拒绝与接收侧重建

<a id="r501"></a>

#### R5.01 先解释世界队列分母

- 门：E。
- 改与删：§3.3、9.5；gi_screen_trace.ts:122/164/195/224、gi_screen_probe.ts:827/1685/1719/1757、GiScreenProbes.ts:1442。诊断加 raw 与最终拒绝码，删用原始 0 当最终成功的统计。
- 最小验证：U:gi-screen-probe 新增执行夹具；Lab 两条 compact 各跑裁切、无效投影、段尾、预算、自交、薄前景、向相机、背面、动态；同 rayId 重放。
- 准出 / 止损：issued=invalid+accepted+world，world 等于互斥拒绝桶之和；selfAdvance 单列。另记每请求 1/2/3 次真实调用和最早错误区间；不预设 97.2% 成因。

<a id="r502"></a>

#### R5.02 只反证迭代不足

- 门：X。
- 改与删：§9.5；gi_screen_trace.ts:164 只为已耗尽预算的同一 ray 重放后续层级，移除经证明有害的固定截断或撤试验，不改方向/厚度。
- 最小验证：U:gi-screen-probe；Lab 固定网格、静态栏杆窗后灯，逐 ID 比独立最近命中，计额外步、挽回和 world 成本。
- 准出 / 止损：真实挽回且假阳性零，241+372+345 与 command 都净胜才换；耗尽样本不足或只加 hitRate 即否决。

<a id="r503"></a>

#### R5.03 只反证厚度退出

- 门：X。
- 改与删：§9.5；gi_screen_trace.ts:205/224。只对有保守空段证书且 t 单调前进的 thicknessFar 做续步，其他保留最早未决交世界；删对应无条件退出。
- 最小验证：U:gi-screen-probe；Lab 单层薄栅、双墙、小孔和两像素 self guard，锁预算与方向，逐条重放。
- 准出 / 止损：误穿、跳过近面、自交均零，含证书完整净胜才替换；无空段证明直接否决，不放宽厚度。

<a id="r504"></a>

#### R5.04 只反证向相机退出

- 门：X。
- 改与删：§9.5；gi_screen_trace.ts:195、gi_screen_probe.ts:1719。仅研究 mip0 无法跳过的 toward 候选，去掉被几何证据排除的提前退出，不改法线/动态否决。
- 最小验证：U:gi-screen-probe；Lab 靠近 near plane、背面、掠射和动态平板；按 towardCandidate 而非全部朝相机射线算分母。
- 准出 / 止损：最近面与朝向均正确且净胜才准入；不能证明同侧、角落串色或只省 screen march 均停。

<a id="r505"></a>

#### R5.05 减少切向重复验证

- 门：P。
- 改与删：§3.3；gi_screen_probe.ts:1923/1975/2004、ScenePublication.ts。按版本发布同侧连通凸面证书，删确定面片切向重查，未知走原查询。
- 最小验证：U:gi-scene-query-stack；Lab 同侧平面、非流形门缝、双面叶、变形，计透明/动态/切向各自 continuation。
- 准出 / 止损：墙后灯不串，证书失效即复查，TLAS 步数和 241 含发布成本下降；不得统一删第二跳。

<a id="r506"></a>

#### R5.06 方向缺样不造能量

- 门：C。
- 改与删：§9.3；gi_surface_cache_cwbvh8.ts:1189、gi_screen_probe.ts:3851。给缺样保留独立方向支撑与未决状态，删用有效均值填全角域。
- 最小验证：U:gi-screen-probe；Lab K11 交换亮窗与黑窗、保持有效数，分别验方向 SH 与半球总量。
- 准出 / 止损：均匀炉与非均匀窗都闭合，遮挡相关的缺样不能当随机丢样；低置信不覆盖确切黑值。

<a id="r507"></a>

#### R5.07 边缘才细分

- 门：P。
- 改与删：§3.3；gi_screen_probe.ts:235/4612/4932、GiScreenProbes.ts 的 Edge 分派。用平面支撑、遮挡边和 halo 选细格，删像素阈值导致的全域网格反增。
- 最小验证：U:gi-native-surface-upsample；Lab 在原切换点两侧、门缝、潮湿亮边和移动轮廓，读格数、LDS、双历史和 241。
- 准出 / 止损：无接缝/漏光，grid 不因微小尺寸变化整域跳级；索引与失效峰值计入后净胜。

<a id="r508"></a>

#### R5.08 唯一接收侧重建

- 门：P。
- 改与删：§3.3；GiScreenProbes.ts、OpaqueDeferredLightingPass.ts、opaque_deferred_lighting.ts 的 241→372→345。只在未定 tile 解码细支撑，删同一信号多轮放大。
- 最小验证：U:gi-native-surface-upsample；Lab K11 斜墙和动态细杆，逐层读支撑、归一化、实际 dispatch 与写量。
- 准出 / 止损：只交一份有效接收产品，法线/深度边界保留，三个 scope 总和与帧时净降，不能把开销挪到 345。

<a id="r509"></a>

#### R5.09 变化驱动的 GI 更新时间

- 门：C。
- 改与删：§9.4、14；Classroom 窗边暗角、开门和急停逐帧定位 241/372/345 的闪烁与粘滞；GiDynamicClassifier.ts、GiRenderer.ts、GiSurfaceCache.ts 和 gi_surface_cache.ts。按变换、照明和几何代发布脏区，删逐帧质心阈值漏报与嵌套节拍相乘。
- 最小验证：U:gi-g3-dynamic-invalidation；Lab K12 固化长静止后的状态，单独慢移、同 AABB 自转和灭灯，录年龄/受影响 cell。
- 准出 / 止损：首个受影响帧撤旧值并有当前响应；多弹恢复单列，不靠全域重建或延迟帧隐藏尾峰。

### R6 · 玻璃与介质

<a id="r601"></a>

#### R6.01 介质段只合成一次

- 门：C。
- 改与删：§3.4、9.4、10.3；solid_glass_refraction.ts、volumetric_fog.ts、refl_hit_light.ts 和 opaque_deferred_lighting.ts。统一有序段 (T,S) 与光路身份，删共同空气段逐瓣重复加 S。
- 最小验证：U:card-i-m6-media-glass；Lab K05 零密度、两色吸收层交换前后、相同段分割重组。
- 准出 / 止损：T=T₁T₂，S=S₁+T₁S₂，分割不变、换序符合解析；独立光路不能误去重。

<a id="r602"></a>

#### R6.02 只对可证薄板用解析折射

- 门：X。
- 改与删：§3.4、8.3；SolidGlassRefractionPass.ts、solid_glass_refraction.ts 的 thin_slab 与重求交。厚度/曲率/介质界面有证才解析，删以固定厚度独断路径。
- 最小验证：G:card-i-m6-media-glass；Lab K02/K05 平板、曲面杯底、全反射和嵌套，测 386/387 与边缘。
- 准出 / 止损：曲面与嵌套保留真实路径，焦距、轮廓、吸收和内反射过图像门；含分类未净胜则撤。

<a id="r603"></a>

#### R6.03 焦散依赖局部化

- 门：X。
- 改与删：§3.4；RefractiveCausticsPass.ts、refractive_caustics.ts。以受光面和介质/灯代重投影稳定通量，删未变足迹的逐帧重发。
- 最小验证：U:card-i-m6-media-glass；Lab K05 固定玻璃后单独平移灯和玻璃，读 384/385、投射总通量和热点轨迹。
- 准出 / 止损：遮挡时当帧熄灭，亮斑不粘地、不积累增益；维护加合成不胜则撤。

<a id="r604"></a>

#### R6.04 雾选择与生命周期

- 门：C。
- 改与删：§10.2；FrameProgramLowering.ts:1785/1874、FogView.ts:stage/encode/commit/release、GiRenderer.ts。统一选择先于绑定，删无消费者 SDF 需求、Froxel 旧代滞留和无消费的开关证据。
- 最小验证：C:fog-w2；Lab Froxel→解析→关闭→重开，单独限制绑定；记 346/347、owner bytes、SDF demand、history epoch。
- 准出 / 止损：关闭态 fence 后零专属税，重开不吃旧历史，低限值仍有合法遮挡；旧 uniform 位不能证明禁用所有查询。

<a id="r605"></a>

#### R6.05 介质空砖先裁

- 门：P。
- 改与删：§10.2；FogView.ts:getInjectPipeline、volumetric_fog.ts:986/1104/1206。把确定无支撑的密度与深度判定移至粗查询前，删空组里的 24 向访问。
- 最小验证：C:fog-m4；Lab §10 固定同网格、真空/局部薄雾/窄强光，记录总砖、活跃砖、环境调用与 346。
- 准出 / 止损：真空不发查询，有效域无漏砖，极薄强光不丢；含掩码与 347 全链净胜。

<a id="r606"></a>

#### R6.06 低频入射按变化投影

- 门：P。
- 候选：§5.3、§10.3；GiSurfaceCache.ts、FogView.ts、volumetric_fog.ts:350/528/1019/1276。对照现有每砖搜索，优先核第三张卡实际交付的低频方向产品是否能在体积位置复用。仅在适用域内替换重复搜索。若证实限步被当作逃逸或错用墙色，单独修正未决语义。
- 最小验证：G:volumetric-fog-w2；Lab §10 雾束与 K11 黑亮窗互换，计投影更新、哈希、未知方向及 346/347。
- 准出 / 止损：保留太阳盘和近灯精查，墙后无天光、窗边无跳色、首帧随灯更新；新源场成本全部计入，不比不同网格。

<a id="r607"></a>

#### R6.07 局部体积光共享可见性

- 门：P。
- 改与删：§10.3；SharedShadowVolumePass.ts、shared_shadow_volume.ts、volumetric_fog.ts:707/1455。簇内唯一灯表与分区遮挡，删逐 froxel 二次去重和无误差界的亮度剪裁。
- 最小验证：C:fog-m4；Lab K09 雾中移动窗、强前向散射、重复列表输入，记录源 ID、边界查询量与全帧。
- 准出 / 止损：每灯恰一次、光柱位置和响应相符；未知深度边界保留查询，额外表与重建抵消收益即停。

<a id="r608"></a>

#### R6.08 天气统一变化事件

- 门：C。
- 改与删：§9.4；WeatherController.ts、CloudView.ts、CloudTemporal.ts、native_surface_weather.ts、LightningDirector.ts。随 FrameSnapshot 发布云透射和湿润/积雪闭包代，删各消费者私有的过期光照判断。
- 最小验证：C:surface-weather-w7；Lab K12 分别切云影、湿度、闪电，G:weather-cycle-w4。
- 准出 / 止损：表面、反射、缓存和雾在同一事件代变化；不重乘透射，闪电无残影；关闭云无专属更新。

### R7 · 统一时域、输出与弹性预算

<a id="r701"></a>

#### R7.01 统一时间和网格定义

- 门：C。
- 改与删：§8.5、9.4；TemporalJitterController.ts、NativeTaaRuntime.ts:2506/2697/4176/4440、TemporalHistoryRegistry.ts。由 FrameSnapshot 给出抖动、变换、曝光与有效域，删重复换算和错代历史，保留不同重建 footprint。
- 最小验证：C:temporal-input-contract、C:native-temporal-math；K13 已知一像素位移，奇数尺寸、原生和非整数倍率逐项切。
- 准出 / 止损：真实输出 MV 一致，切镜/缩放无旧索引，静止无漂移；不能把 1× 当 T1。

<a id="r702"></a>

#### R7.02 多层运动只在必要处拆开

- 门：C。
- 改与删：§9.4、14；Lone Monk 拱门慢移、急停、反向逐层量边缘抖动、细节恢复、历史锁与脉冲；NativeTaaRuntime.ts:923/1491、sssr_temporal.ts、solid_glass_refraction.ts。按支撑拆虚像/折射残差，删冲突运动平均成单 MV 和不对称脉冲截断。
- 最小验证：C:temporal-fabric；Lab K13 静地动镜像、移动背景隔玻璃、亮暗交替，测恢复曲线与新增 bytes。
- 准出 / 止损：反向层不串影，揭露即响应，周期积分不偏暗；仅单层时无稀疏旁带税。

<a id="r703"></a>

#### R7.03 透明重建和最终显示边界

- 门：C。
- 改与删：§8.5；FrameProgramLowering.ts:3020/3323/3625/3768/3814 与 NativeTaaRuntime.ts。统一单独透明的去抖与合成接口，删写进保护历史或二次显示的路由；保留普通透明与实体玻璃语义。
- 最小验证：C:transparency-m2；G:separate-translucency；K13 半透明色标逐阶段比对 R0 的 tap。
- 准出 / 止损：原生及放大各合成一次，时域历史不含晚层；关闭时无额外附件，显示与抓帧同源。

<a id="r704"></a>

#### R7.04 曝光统计按域降本

- 门：X。
- 改与删：§2.5；GpuRadiometryPass.ts、LocalExposurePass.ts、FrameProgramLowering.ts。先只移动可等价加权的全局统计，删重复全输出采样，局部边缘仍留显示域。
- 最小验证：G:sky-radiometry；Lab K13 高频亮点、透明灯牌和阶跃，比较直方图、适应曲线、实际读写与 194/195。
- 准出 / 止损：曝光响应匹配且不丢晚合成信号；不能证明权重等价或出现明暗呼吸则否。

<a id="r705"></a>

#### R7.05 Bloom 第一层复用

- 门：X。
- 改与删：§2.5；BloomPass.ts 与 SurfacePresentPass.ts 使用同曝光和下采样域，删已覆盖的独立整屏 prefilter，不顺手改阈值。
- 最小验证：G:post-process-l0-l1；Lab 亚像素灯带慢移、玻璃焦点和画面外溢，测 mip 能量、闪烁及整帧。
- 准出 / 止损：光晕亮度、半径与边缘稳定，省下的写回大于新读取；晚层缺失则撤。

<a id="r706"></a>

#### R7.06 消除 RCAS 中间写回

- 门：X。
- 改与删：§2.5、8.5；dual_gated_rcas.ts、SurfacePresentPass.ts、FrameProgramLowering.ts:3849。仅相邻且绘制顺序允许时融合，删对应中间 RT，不跨过降水/景深。
- 最小验证：C:tsr-v2-multiscale-oracle；Lab 高反差字幕、斜边、透明和降水分别触发，测 398、present、PSO 及峰值。
- 准出 / 止损：颜色域与邻域次序相同、无振铃，原生无多余分支；新增采样、寄存器或编译墙抵消即否决。

<a id="r707"></a>

#### R7.07 历史压缩单信号先行

- 门：X。
- 改与删：§11.1、11.5；NativeTaaRuntime.ts:3708/3847/3895/3950。先只量化可证明误差界的 meta，删其宽格式副本，不同时压 HDR。
- 最小验证：C:native-temporal-math；Lab K13 亚像素运动、慢渐变与强弱脉冲，计峰值、pack/unpack 和 temporal 总时。
- 准出 / 止损：寿命缩短或峰值净减才算容量收益；拖影、色带或时间回退即保留宽格式。

<a id="r708"></a>

#### R7.08 一次扣账与退役

- 门：C。
- 改与删：§4.2、11.1；GpuVramGovernor.ts、ResourceAccounting.ts、GPUTextureAllocator.ts、FrameCoordinator.ts、RendererCore.ts:4438/5474。预留 live+pending+retired 与迁移，删各 owner 重复领同一余量、先分配后回收。
- 最小验证：U:frame-scratch-retirement、C:geometry-residency-replacement；K15 同帧 VG/VT/VSM 请求、atlas 缩容、fence 延迟及 abort。
- 准出 / 止损：总承诺始终不越显式水位，重复释放被拒，实际退役才返额；物理驻留不可测时只报逻辑账。

<a id="r709"></a>

#### R7.09 统一页调度的流送长尾

- 门：P。
- 改与删：§11.1；GeometryPageStreamingRuntime.ts、VirtualGeometryResidency.ts、VirtualTextureResidency.ts、GpuModelResidency.ts 与 ScenePublication.ts。按需求与延迟联合预取，删私有无界扩容及互逐。
- 最小验证：U:geometry-page-streaming-runtime、C:texture-residency；Lab K15 林冠、快速转身、冷 Range 切镜分开重放，测到页、首可见、evict/reload。
- 准出 / 止损：冷启动关键链或稳定工作集峰值实降；旧代在新代完整前有效，无关键页缺口，事件尾帧不删；网络不足单列。

<a id="r710"></a>

#### R7.10 连续预算与稳定反馈

- 门：C。
- 改与删：§4.2、8.4；RendererConfig.ts、RendererCore.ts:setResolutionScale/overflow、GpuVramGovernor.ts、SssrAbi.ts。按应用包络与滞后观测平滑选择可行网格、刷新和缓存，删型号表、静默 SSE 放大与单帧正反馈。
- 最小验证：C:view-frame-transaction；Lab K15 带宽阶跃、DPR 往返、无 timestamp、交替高低负载，录承诺、历史代、事件响应与控制轨迹。
- 准出 / 止损：不改变输出合同、遮挡、材质或物理方程；不可行包络显式记录未达，稳定输入不振荡，同帧无读回控制；公开配置变更先审批。

### R8 · 全栈防回归与发布

<a id="r801"></a>

#### R8.01 封存短路径回归矩阵

- 门：E。
- 改与删：§7、12；gate.mjs:selectCases、source-map.json、lib/evidence-set.mjs 与 modules/M7。用一次变更实际消费者生成矩阵，删单 range 成绩替代全栈的出口。
- 最小验证：T:diagnostics-gate、T:diagnostics-evidence-set；K16 删一个事件、隐藏失败组合、替换能力指纹，Lab 中庭动态切片。
- 准出 / 止损：所有删改必检出；每个 K 有唯一执行证据及归属、无空卡和未解释豁免，短测不签发发布结果。

<a id="r802"></a>

#### R8.02 自动检查跨域开关与生命周期

- 门：E。
- 改与删：§4、7；FrameProgram.ts、FrameGraph.ts、ResourceAccounting.ts、roofline-ledger.mjs。按消费者存活集核对关闭态，删仅看 pass 名或 owner 自报 bytes 的判法。
- 最小验证：U:framegraph-executor、C:frame-program；Lab 每次只关一个效果再重开，故意保留一块无用资源和一个空 dispatch 作负控。
- 准出 / 止损：关闭态额外 pass、专属字节、后台必需 job 均零；共享项有活跃消费者证明，重开无旧历史，负控全抓住。

<a id="r803"></a>

#### R8.03 综合静态与动态终审

- 门：E。
- 改与删：§7；parity.mjs、video-parity.mjs、gsr1-gate.mjs、component-ledger.mjs 的联合收据。移除静态均分、T2 视频或自噪替代真实全栈参考的签发路径。
- 最小验证：T:diagnostics-temporal；L1 K10/K12/K13 各取最坏 ROI 复判。完整 T1 序列、分项、白炉及 14 项在授权总装执行。
- 准出 / 止损：有效信号、画面和时间逐项判；任何物理硬错、可见回归、参考不足或缺组合均不发布，附原图和最坏帧定位。

<a id="r804"></a>

#### R8.04 能力包络与发布收据

- 门：E。
- 改与删：§4、6、7；verdict.mjs、lib/evidence-set.mjs、roofline-ledger.mjs、MASTER。汇总只引用原始不可变收据，移除按测试机名单及固定 FPS 达标的发布判断。
- 最小验证：T:diagnostics-roofline；L1 K16 篡改样本及阈值版本自检。仅获授权后跑文末全量，不能以归档数字补齐。
- 准出 / 止损：每个声明包络的实际证据逐行齐备，误差、有效期、未知量和否决项可追溯；预算未定、能力未测或无正式授权都保持未发布。

<a id="contracts"></a>

### R0–R2 原始功能合同

用作复核清单和负控来源，重新签发时沿依赖复用、重算或补采。

### R0 前置迁移清单

| 边界 | 已收敛的文档 / 待执行的代码 | 责任 |
|---|---|---|
| 入口 | 根 AGENTS、MASTER、PRODUCT、WEBGPU、VALIDATION、architecture/native-shading、modules、domains、performance、workstreams 与诊断 README 统一指向能力包络；历史文本只追溯，不读作命令 | 核实际门禁接线与已落地迁移 |
| 决策 | tools/diagnostics/gate.mjs 的 rulesFor/selectCases/finish、source-map.json、lib/evidence-set.mjs 的 summarize/buildReceipt、verdict.mjs、调用它们的 package scripts 与 CI | R0.01 先分层；R0.02 再接配置，R0.02a 接实际场景。保留原始退出码、失败原因、阈值版本、参考与未测集合 |
| 输入 | validation/labs/proving-ground/ 下 pg-lighting-parity、pg-m0-calibration、pg-range-surface-vt、pg-range-direct-shadows、pg-range-gi-ao、pg-range-reflections、pg-range-weather-glass、pg-range-temporal-tsr、pg-range-m1-m4-showcase、pg-t3-white-furnace 的 pg.case.json 与 thresholds.json；tools/diagnostics/dynamic-coverage.json | 逐文件核注册与消费者，禁止批量放宽数字。物理/完整性硬约束、场景现象必查、感知警报、应用声明预算分字段；未迁移版本不得签发 |
| 原始测量 | compare-metrics.py:315、333、parity.mjs、gsr1-gate.mjs、m5-physical-gates.mjs、k-cal0.mjs、lib/roofline-model.mjs、roofline-ledger.mjs、integrated-audit/，以及同名测试 | 引用原 R0 条款逐入口复核。旧工具只作带标签原始诊断。无真实 counter 的成本项报 unknown，不给零或伪效率 |

**先验负控**：现有 tools/tests/diagnostics-evidence-set.test.mjs:18/57/138 已覆盖空集、缺项和打分卡格式；tools/tests/diagnostics-gate.test.mjs:113 已查空选择。R0.01 要新增的是两层组合结果的断言，不要把已有行为写成新修复。保留 ERROR、UNCOVERED、PENDING、INVALID 与 FAIL 的全部条目，不能只存最高优先级。缺证字段无法证明警报仅来自分数时，不准自动转成可接受差异。

### R0 · 可信证据、设备准入与确定性错误

<a id="r001"></a>

#### R0.01 原始判定和产品裁决分开

- 门：E。
- 改与删：§8.1；gate.mjs:finish、lib/evidence-set.mjs:summarize、verdict.mjs 同步输出 raw 与 decision，禁止用返回码代替完整性和视觉裁决；不动渲染与阈值。
- 最小验证：T:diagnostics-gate、T:diagnostics-evidence-set；沿 gate.mjs:130 → verdict.mjs:41 与 lib/evidence-set.mjs:57 对照，保留已有空集和缺项保护；同一合成收据逐次删失败帧、清空必需现象证据（非可选人工签字）、注入单项感知警报、硬违例、未知 schema。
- 准出 / 止损：完整已知好例可判；原始缺项保留 UNCOVERED、畸形 INVALID、硬错 FAIL；仅警报待审不可自动通过；原码与失败 ID 原样保留。仅 CPU。

<a id="r002"></a>

#### R0.02 全栈选择与配置迁移

- 门：E。
- 改与删：前置表全部 pg 配置、source-map.json、gate.mjs:rulesFor/selectCases、dynamic-coverage.json、gsr1-gate.mjs、m5-physical-gates.mjs；删按机型裁决、可选压力区和仅单靶场总绿；CI 只消费版本化决策。
- 最小验证：T:diagnostics-gate、T:card-i-tsr-b-gsr1；模拟每个域改动及跨域修改，删一个必测场景、能力或事件。
- 准出 / 止损：交集不能漏综合 canary；覆盖不全不可签发，原分数完整；未知变更要求人工定域，不触发全库。新增场景注册同样检查。

<a id="r002a"></a>

#### R0.02a 建立统一场景清单与 CPU 预检

- 门：E。
- 改与删：§13.4；复用 pg.case.json、source-map.json、examples/lib/local-asset-paths.mjs、examples/catalog.ts，新增 bench doctor/affected 入口；删“存在页面即就绪”的判法。
- 最小验证：T:diagnostics-gate；临时目录构造缺页、陈旧 hash、未就绪参考和配置漂移；逐个列出三座旗舰及综合负载。
- 准出 / 止损：不启动浏览器/Blender、不下载；按依赖输出状态、预估时间/字节、最小修复动作。新机缺资产不能假绿，也不妨碍无关 CPU 卡。

<a id="r002b"></a>

#### R0.02b 核对源资产与导出身份

- 门：E。
- 改与删：§13.2；先取得在途 examples/blender-scenes 的可追溯版本。tools/export-blend.py、prepare.mjs、registry.ts 接入源→产品差异清单；禁正式导出静默裁剪、未登记材质替代和错镜头。
- 最小验证：T:diagnostics-reference-cost 补元数据夹具；重放 pebbles_scatter 20000→4000、三处材质 fallback、源画幅与 active camera；不批量重烘。
- 准出 / 止损：每项能区分可对照/不可对照并定位原因；缺真实源先标缺证。该卡验检查器，不宣称资产已修。缺失上游脚本时只接入独立契约，移交实际差异给对应资产卡。

<a id="r003"></a>

#### R0.03 绑定实际设备和校准

- 门：E。
- 改与删：§4.1、8.1；roofline-ledger.mjs:312/377、lib/roofline-model.mjs:48/73、k-cal0.mjs、k-cal0-stream-gpu.mjs:323。删二次申请 adapter、未知型号补值和覆盖后复读。
- 最小验证：T:diagnostics-m0-calibration、T:diagnostics-roofline；K16 交换设备会话、单独破坏一个输出；G:k-cal0-stream 仅做短已知答案。
- 准出 / 止损：每核独立快照，错配或坏核禁用该校准；无时间戳只报代理，既不阻断渲染也不造 GPU 效率。

<a id="r004"></a>

#### R0.04 守住采集输入

- 门：E。
- 改与删：§8.1；capture-integrated.mjs:657/675、RendererCore.ts:setResolutionScale、compare-renderers.mjs:47/384、render-cycles-batch.py:219。删可选空调用、档名代替比例及快速参考冒充 T1。
- 最小验证：T:diagnostics-reference-cost；K16 用模拟 renderer 和未生效代，分别请求 1、0.67、0.8；用归档 manifest 重放，不跑 Blender。
- 准出 / 止损：实际网格、SSE、开关、种子、反弹与曝光指纹齐；接口缺失、旧代、相机错一帧均拒绝配对。

<a id="r004a"></a>

#### R0.04a 统一示例宿主与配置来源

- 门：C。
- 改与删：§13.1、13.4；examples/shared/example-app.ts、example-config.ts、blender-scenes/main.ts 与 integrated-audit/capture-integrated.mjs 共享 scene recipe、相机/事件驱动及有效配置收据。删各自隐式算法覆盖；先迁一条旗舰入口，再共用其余配方，不移动目录。
- 最小验证：U:render-quality-presets；现有 examples/tests/blender-scenes.test.mjs 在归属确认后补运行断言；同配方比较交互与采集的相机、灯、曝光、实际网格。
- 准出 / 止损：加性能采集标志不改变摄影；显式覆写带来源和生效帧，诊断退出恢复。既有入口未合入先协调，不提交并行源码。

<a id="r004b"></a>

#### R0.04b 空配置等价标准生产管线

- 门：C。
- 改与删：§13.1；RendererConfig.ts:206/241/412、RendererCore.ts:2242 和示例宿主统一解析；取消空构造与显式 standard 两套初始语义。保留显式 minimal 和用户显式字段，公开 ABI 变更另审。
- 最小验证：U:render-quality-presets 补空构造、空对象、显式 standard、单项覆盖、minimal；对比实际 shader、网格、资源、曝光和首个完整帧。
- 准出 / 止损：同输入前两种与 standard 的有效计划及输出相同；不靠示例偷偷补参。列出受影响调用方及迁移成本，不能只改旧测试期望。

<a id="r004c"></a>

#### R0.04c 分离参考身份和派生缓存

- 门：E。
- 改与删：§13.3；compare-renderers.mjs、oracles/t1-cycles/index.mjs、video-parity.mjs:369、lib/evidence-set.mjs。为源 A、规范 B、实时 C、引擎参考 D 分键，删只按路径/pose 名复用。
- 最小验证：T:diagnostics-reference-cost、T:diagnostics-evidence-set；对冻结小数组逐个换 Look、镜头、外部纹理、shader、轨迹或损坏一个文件。
- 准出 / 止损：只换着色器不得重算 A/B；只换显示不重算线性；错配不得复用 D；命中和失效理由可查，缺缓存不自动启动离线长任务。

<a id="r005"></a>

#### R0.05 动态参考分域

- 门：E。
- 改与删：§8.1；analyze-audit.py:221/646/721、compare-metrics.py、parity.mjs、gsr1-gate.mjs。删逐图挑 MV 正负、借用别档深度和曝光、T2 替 T1。
- 最小验证：T:diagnostics-velocity、T:diagnostics-temporal；K13 已知平移、反向运动和亮度阶跃小数组，单独错位一帧。
- 准出 / 止损：方向由投影合同确定；两网格同物理位移回到同输出位置，错位必报；独立参考、自噪、自动曝光分列。

<a id="r006"></a>

#### R0.06 区分物理信号与显示 tap

- 门：E。
- 改与删：§8.5；FrameProgramLowering.ts:3625/3814、compare-renderers.mjs、engine-display.mjs、component-ledger.mjs。给捕获加阶段、尺寸、曝光与信号身份；核 EcpAuditReadback.ts:1948/2001、component-ledger.py:194/300 和 terms-check.mjs 的有效集，删把早期 linear_hdr 当最终画面。
- 最小验证：T:diagnostics-term-attribution；K13 仅透明发唯一色，再单开降水（此时短探针尚未实现，使用已有同域小数组和 tap 路由回放；实际采集并入 R0.07）；遮断 present.input 负控。
- 准出 / 止损：每通道仅在应见阶段出现一次；缺分量记未观测不填零；显示与线性不能混比。此卡不改绘制顺序。

<a id="r006a"></a>

#### R0.06a 源输入与摄影分离

- 门：C。
- 改与删：§13；blender-scenes/tools/export-blend.py、main.ts:applyBlenderSceneLighting/selectCameraView、lib/engine-display.mjs 和正式显示链。恢复原始光色、单位、世界与投影；删除只套默认太阳和全屏拉伸；不支持的输入须隔离并标记。
- 最小验证：C:post-process-l0-l1、G:sky-radiometry；灯光灰卡、黑世界和 4:3 重投影分别测；固定一份 HDR，分别切源显示、标准摄影和线性调试。
- 准出 / 止损：无自发亮、无遮挡灰卡与解析一致，切 Look 不改同帧线性分项。源 OCIO 不可用时只能并排离线源图；未校准曲线保留现状，不以调色补光。

<a id="r007"></a>

#### R0.07 建短探针的同帧账

- 门：E。
- 改与删：§1、11.5、14；实现 bench quick/compare/abba 的单机位路径，接 AgentBridge.ts:2627、NativeScopeCatalog.ts、roofline-ledger.mjs:132/166；新增 tools/diagnostics 下 Lab 短入口，替代一次性浏览器注入作为后续工具。
- 最小验证：U:gpu-frame-timing、U:gpu-queue-evidence；合成含重复 ID、缺时间戳、零 dispatch 的两帧，再用中庭普通/分段/普通自检。
- 准出 / 止损：同帧 union 不大于 command 加计时量化误差；缺段不可作零；拆后仅归因。CLI、锁、超时、逐帧清单与反例同交付。

<a id="r007a"></a>

#### R0.07a 短动态检测器自检

- 门：E。
- 改与删：§14.1–2；detectors/temporal.mjs、temporal-stage.mjs、video-metrics.py、gsr1-gate.mjs。删除空支持填零、跨区借分、关键区无记录自动略过；保留原始诊断与独立裁决。
- 最小验证：T:diagnostics-temporal、T:card-i-tsr-b-gsr1；CPU 合成干净片与逐项注入的闪、糊、抖、残影，另验真实亮度阶跃、无对比、掩码空和丢帧。
- 准出 / 止损：已标注必检故障逐项命中，干净对照无误杀，故障帧与 ROI 可定位；空区 UNCOVERED、错域 INVALID，不以参考也闪作为免责。

<a id="r007b"></a>

#### R0.07b 首异常追踪与最小复现

- 门：E。
- 改与删：§14.3；video-parity.mjs、temporal-stage.mjs、EcpAuditReadback.ts、NativeScopeCatalog.ts、Lab。输出跟踪 ROI、全屏热点与事件环形片段；禁止将后级最大误差直接当根因。
- 最小验证：T:diagnostics-velocity、T:diagnostics-temporal；Lab 单一慢移急停，分别向冻结上游与 TAA 后注入同一故障，比较首次异常层；关闭采集再计时。
- 准出 / 止损：区分上游与重建，错一帧/符号反转能检出；没有中间证据报未定位。保留最坏段、原速循环、热图及 1:1/4×，关态无额外帧提交与专属产品。

<a id="r008"></a>

#### R0.08 按实际 dispatch 计量

- 门：E。
- 改与删：§3、8.1；roofline-ledger.mjs:420/437、lib/roofline-model.mjs:172/642、GiScreenProbes.ts:1442；删预算猜实发、scope 前缀吞 Overflow 和 P50 求和代帧时。
- 最小验证：T:diagnostics-roofline；Lab 中庭静止、响应、reset 分测，记录 241/390/393/396 的 serial、variant、队列头和 dispatch。
- 准出 / 止损：网格与实际 args 对上，inactive/unknown/expired 分列；同一 ID 重复执行先逐帧合并，无计数不报工作效率。

<a id="r009"></a>

#### R0.09 拆开串联诊断开关

- 门：E。
- 改与删：§8.1；HybridReflectionsRuntime.ts:1721/1747、sssr_temporal.ts:260/620/876/1791、OpaqueDeferredLightingPass.ts:4192；删一个 bit 连改容量、采样、运动与合成的接口。
- 最小验证：C:sssr；Lab 固定清漆双瓣 ROI，每次只翻一位，统计 producer 数、consumer 分支与 345 实际受影响像素。
- 准出 / 止损：非目标位、资源代和支路不变，惰性开关显式报无效；single_ao 不读 contact 时不得记为已消费。

<a id="r009a"></a>

#### R0.09a 冻结修改前的动态缺陷清单

- 门：E。
- 改与删：§13–14；bench quick/compare 和场景注册表联动，首批每个旗舰仅 original 与一条相关短轨迹，中庭维持历史可比项。删只凭静态展示图作结论的入口。
- 最小验证：T:diagnostics-gate；先重放同源短片，再串行查 Classroom 桌脚与窗边、Barcelona 高光与反射、Lone Monk 拱廊；逐场单独限时，沿用有效 A/B，不批量渲染。
- 准出 / 止损：每条记录真实命中/未触发/缺参考/未定位与责任卡。无完整资产可先跑独立夹具证明检测链，旗舰缺口不得判绿，进入 R0 末复核前须补齐必测基线。

<a id="r010"></a>

#### R0.10 能力与资源准入计划

- 门：C。
- 改与删：§4；RendererCore.ts:3791、RendererConfig.ts、GpuVramGovernor.ts:18/87、VirtualTextureAbi.ts:71、TextureResidency.ts:212、ScreenSpaceReflectionsSettings.ts:55、VsmCapabilities.ts:173。统一请求前计划与设备复核，删型号推导、假显存和抬高显式上限。
- 最小验证：C:webgpu-2026-capability、C:virtual-texture-residency；伪 limits 逐个削减、任意非整档额度、K15 改 DPR。
- 准出 / 止损：各 owner 同用一份可行计划；binding 上限不作总量。无合法实现明确未支持，不能关阴影冒充成功；稀疏增长在 R2、全局扣款在 R7。

<a id="r011"></a>

#### R0.11 设备缺特性仍保持语义

- 门：C。
- 改与删：§4.1；RendererCore.ts:requestDevice、ImageTextureTranscoder.ts、ViewGeometryExecution.ts 与 NativeSurface.ts；按真实格式/usage 选纹理，零 firstInstance 加 base 表；删无条件请求可选 feature。
- 最小验证：C:webgpu-2026-capability、C:view-geometry-storage-limit；Lab 一次屏蔽一项，核对格式精度、首尾实例 ID 和材质采样。
- 准出 / 止损：低绑定按页或拆字段，合法 device 成功创管线且身份等价；禁止 silent disable。缺物理设备仅登记模拟覆盖。

<a id="r012"></a>

#### R0.12 执行宽度与编码块解耦

- 门：C。
- 改与删：§4.1；subgroup_primitives.ts、gi_cwbvh8.ts、inline_vbao.ts、MicroNtcGuidedBc.ts、ImageTextureTranscoder.ts:1457、fused_micro_ntc_guided_bc.ts:911。删 localId 等于 subgroup lane 假设；保留算法掩码。
- 最小验证：C:shader-f16-fallback；置乱 lane、尾组、未知宽度与禁 subgroup 分测；G:mit-gpu-bc-encoder 比同块。
- 准出 / 止损：scan、间接分母与 WG 一致，无越界或漏块；压缩误差按资产标准，未知拓扑走独立等价核。

<a id="r013"></a>

#### R0.13 冻结 Core8 同帧绑定

- 门：C。
- 改与删：§8.2；GiSceneQuery.ts:encodeInlineCore8ShadowGroup/encodeInlineCore8ShadeGroup、FrameProgramLowering.ts:syncShadowOptics、SolidGlassRefractionPass.ts、RefractiveCausticsPass.ts。配置改不可变 slice，删共享偏移表覆写。
- 最小验证：U:gi-scene-materials-routes；Lab K03 单 encoder 三消费者单 submit，交换顺序、内容代、同长换源及异长表。
- 准出 / 止损：每个 dispatch 看到自己的配置和源内容；绑定含 generation，旧引用 fence 后退，同代静态段不重复搬运。

<a id="r014"></a>

#### R0.14 反射批次与寻址完整

- 门：C。
- 改与删：§8.4；SssrAbi.ts、sssr_intersect.ts:1365/1376、refl_hit_light.ts:48、HybridReflectionsRuntime.ts:2864。分离 tailArgs，统一 off32/64 覆盖，删全局窄索引。
- 最小验证：C:bounded-gpu-work-protocol、C:sssr；K01 主副瓣各自标号，强制普通/fast/无交错，Lab 检查 scratch 毒值。
- 准出 / 止损：每个入队 ID 恰一次有效结果；超界同帧续批，不能丢尾、错读或截断；零件数不访问旧结果。

<a id="r015"></a>

#### R0.15 消除按排名换光照

- 门：C。
- 改与删：§3.2、8.4；HybridReflectionsRuntime.ts:1640/2377/2764/2829 与 sssr_intersect.ts:1830。资格冻结，全部有效命中走同一语义，删强制常量、廉价尾批 PSO 与伪满置信。
- 最小验证：U:refl-hit-light-p1；Lab K07 与 K01 队首尾相同材质，改变方向排序、VT ready 与无关面数量。
- 准出 / 止损：纹理、照度、遮挡和两瓣不随名次跳，真实成本作为 R4 的 A；不以旧省时否决正确性。

<a id="r016"></a>

#### R0.16 完整玻璃命中身份

- 门：C。
- 改与删：§8.3；solid_glass_refraction.ts:1018/1299/2679、refractive_caustics.ts:691/708、gi_scene_query.ts 与两个 pass 的读写布局。换 HitRecord 与显式状态，删窄 ordinal、伪距离和强制 valid。
- 最小验证：U:card-i-m6-media-glass；Lab K02 对照 CPU 最近命中，另造一次重求交失败。
- 准出 / 止损：跨分区、三角和介质栈无别名，失败不着色假点、不误判逃逸；所有消费者 stride 一致。

<a id="r017"></a>

#### R0.17 黑场三项清零

- 门：C。
- 改与删：§8.3；solid_glass_refraction.ts:1541/1584/1629 及最终 HDR 合成。以真实入射积分替代 amb_b、next_env_709、amb_sky 中的固定光源，删最低太阳乘子。
- 最小验证：U:card-i-m6-media-glass；Lab K05 黑箱逐项开光、双层与单层切换，分别读 S、T 和线性 RGB。
- 准出 / 止损：无源清历史为零；有源项符合 Fresnel、衰减与散射账，不能靠整个分支置零通过。

<a id="r018"></a>

#### R0.18 Alpha 命中同义

- 门：C。
- 改与删：§11.3；gi_cwbvh8.ts:3207/3618、sw_omm.ts、solid_glass_refraction.ts:734、refractive_caustics.ts:239。删含 Alpha mask 而禁 OMM 的组合，Unknown 和缺图走精确采样。
- 最小验证：C:foliage-coverage；Lab K06 旋转、翻 UV、孔洞后置玻璃与光子；mask=4 作不受影响对照。
- 消费顺序：先用 G:core8-alpha-trace 验证玻璃的同代候选、暂停和恢复，再接焦散的发射索引及 Jacobian，最后验雾的未决遮挡。只为待决光路准备原生覆盖批次，分片容量覆盖原始工作域。G:glass-alpha-wave-cost 归因空波，产物与真实帧数据分账。
- 准出 / 止损：已知与未知均无错误遮挡；几何序号、阈值、足迹和精确参考相符，未烘焙资产同样正确。

<a id="r019"></a>

#### R0.19 首帧稀疏闭包不丢项

- 门：C。
- 改与删：§8.4；SparseTileClosurePoolAbi.ts:557/598/616/842、NativeSurface.ts:2935 与 deferred_surface_read.ts。计数前缀与分波 spill，删仅下帧增池和超量无写。
- 最小验证：U:card-g-surface-closure-vt、C:material-closure-v2；K04 对照 dense，Lab 分别压满 mixed、Slab 和 tile 列表。
- 准出 / 止损：每像素身份及所有有效字段一致，二维 args 不越界，首帧覆盖完整，未创建扩展项不付产品税。

<a id="r020"></a>

#### R0.20 三座旗舰首机位交付与基线复核

- 门：C。
- 改与删：§13.2–4；按资产差异修复确认的导出/加载路径，正式配方禁采样截断、未知材质和无来源补光；统一发布清单，不提交大资产。每个独立差异单独反证，必要时先拆当前卡，不能一并调参。
- 最小验证：T:diagnostics-reference-cost；检查三场景 original 的 A/B 来源、几何/光源/画幅和 C 当前代；已有有效参考只复用。D 只用于待归因片段。
- 准出 / 止损：配对覆盖和实际消费齐全；支持域转换缺失或无参考留 BLOCKED 并给最小生成计划。按 R0.30 已授权依赖裁决，尚未实现的源独立闭包/全世界高度微分仅在原真实图、原纹理内容、实际产品槽和未消费消费者均已具体保留/验证时作为 R3/R6 必修算法依赖，不计产品等价通过；规范 B 保留当前实际产品输入、不把后续真值提前假装 C。存量算法错误带可复现失败转交对应必修卡，不计产品通过。

### R1 · 冷启动与离线交付

<a id="r101"></a>

#### R1.01 记录真正首用 DAG

- 门：E。
- 改与删：§11.4；PipelineCompilationQueue.ts:19/151、RendererCore.ts 的 preparation evidence、profile-s0.mjs、capture.mjs 的 pso-compile-attribution 入口。删最后 256 项充全集、frame+2 当 ready 的判法。
- 最小验证：U:pipeline-compilation-concurrency；K14 造 300 个有依赖 job，打乱完成顺序，延迟首次绑定；Lab 中庭首次 prepare。
- 准出 / 止损：enqueue/start/end/firstUse 和调用者一一对应；下载、setup、首完整帧、后台排空独立，重叠服务时间不累加成墙时。

<a id="r102"></a>

#### R1.02 按实际消费编译

- 门：P。
- 改与删：§5.2、11.4；FrameProgram.ts、GiSurfaceCache.ts:383/996/1092、GiRenderer.ts、HybridReflectionsRuntime.ts 的 preparation。删确认无消费者的 legacy background 和必不执行的 SDF 组合，保留可达路径准时准备。
- 最小验证：C:compute-pipeline-preparation、C:render-pipeline-preparation；Lab K14 分别触发首次需求和热切换。
- 准出 / 止损：不可达 job 数为零，首次消费无缺 PSO 或占位图，冷窗净缩且不把尖峰挪到下一帧；仅改队列优先级不算。

<a id="r103"></a>

#### R1.03 削掉遍历入口的无关展开

- 门：X。
- 改与删：§11.4；ViewGeometryExecution.ts 与 view_geometry_selection.ts:512/583 的 traverse_level1_bvh。按真实入口裁剪无关 root 和投影特化，删重复 WGSL 生成树，不增遍历轮次。
- 最小验证：U:view-geometry-r2；K14 单模块 fresh，G:view-geometry-precull 小树、不规则 extra-root、恢复。
- 准出 / 止损：同一候选集合与顺序约束，最慢入口和关键编译窗实降；运行时增加或只是字符变短则否决。

<a id="r104"></a>

#### R1.04 压缩 SHaRC 调用树

- 门：X。
- 改与删：§11.4；gi_surface_cache.ts、gi_surface_cache_cwbvh8.ts、gi_screen_probe.ts 的 world shade 与 split shade。抽取共享 key/有效域查找，删同一着色点重复 hash 展开。
- 最小验证：U:gi-surface-cache-key；K14 保持碰撞、跨 LOD 和 miss 序列；Lab 记录 241、372、scratch 与单核编译。
- 准出 / 止损：逐 key、权重和 generation 等价，冷窗净胜；新中间流量或展开后运行回退则不拆。

<a id="r105"></a>

#### R1.05 玻璃共用段积分入口

- 门：X。
- 改与删：§11.4；SolidGlassRefractionPass.ts、solid_glass_refraction.ts 的介质 helper。只复用同一段积分调用树，删重复 Fog×缓存调用，不关雾。
- 最小验证：U:card-i-m6-media-glass；K14 和 K05 固定真实雾，分开看 compile、386 与双层玻璃边。
- 准出 / 止损：段次序与散射相符，首用/编译实际下降；无雾源码只有反证价值，不可作 B。

<a id="r106"></a>

#### R1.06 示例离线首屏包

- 门：P。
- 改与删：§11.1–2；hello-standard 的 scene.ts:169、procedural-assets.ts:1061、ProceduralMaterialBaker.ts、compile-asset-release.mjs、loadAssetRelease.ts。删普通启动在线 bake 和同步回读，保留显式创作工具。
- 最小验证：C:native-material-publication；Lab 空缓存中庭，比较包哈希、首批 Range、setup 和首完整材质，破坏一块验证拒绝旧包。
- 准出 / 止损：首屏法线、覆盖、粗糙度一致，线上无 bake，端到端而非仅 prepare 净胜；缺包不可静默改材质。

<a id="r107"></a>

#### R1.07 交付可验证 OMM

- 门：C。
- 改与删：§11.3；offline-mask-coverage.mjs、compile-asset-release.mjs、offline-release-verifier.mjs、loadAssetRelease.ts、ScenePublication.ts:1832。打通 cooker→旁载→原三角映射，删只验 blob 即认定消费。
- 最小验证：C:foliage-coverage；K06 有/无旁载和错误 generation，Lab 观测透明跳过、Unknown 精确回退。
- 准出 / 止损：原始序号、UV、阈值、反手和地址模式一致；错映射拒用，V7 页不冒充 release 旁载。

<a id="r108"></a>

#### R1.08 远景覆盖与遮挡同源

- 门：C。
- 改与删：§11.3；cook-offline-scene.mjs:61、octahedral_impostor.ts:748/1160/2128 与 VSM 采样。以物种视角覆盖和透射标定替代未经证明的局部 boost。
- 最小验证：U:foliage-impostor-math；G:foliage-impostor；单叶 1/0/0/0、冠层渐远、风场重投影。
- 准出 / 止损：各 mip 积分覆盖与背光透射在预登记参考界内；主图/影子同步，无 LOD 跳变、越远越黑或闪白。

<a id="r109"></a>

#### R1.09 减少到页重打包

- 门：X。
- 改与删：§11.3；OegPackV7.ts:701、ResidentClusterPage.ts:436、GeometryPageStreamingRuntime.ts 上传。保留线上紧凑索引，在转换阶段一次生成上传布局，删已完成页重复逐三角装配。
- 最小验证：C:geometry-page-layout、U:geometry-forwarded-indices；Lab 冷 Range 相同页序，统计传输、解码、旋转、上传与首可见。
- 准出 / 止损：原三角与 provoking 位逐字等价，净缩首可见；线上额外字节抵消收益就保留紧凑格式，不擅改公开 ABI。

<a id="r110"></a>

#### R1.10 运行时提交归一

- 门：C。
- 改与删：§11.2；OctahedralImpostorBaker.ts:uploadPrebaked、OctahedralImpostorAtlas.ts:growArrays、GpuRadiometryPass.ts:readDiagnostics、GPUCommandContext.ts。帧内 copy 走独立 staging slice，删逐层私交；工具独立事务另记。
- 最小验证：C:renderer-submission-count、U:frame-scratch-retirement；Lab 扩容同帧上传不同颜色 BC 层并延迟 fence，另开诊断。
- 准出 / 止损：每可见帧 coordinator 一次提交，旧引用不早退、内容不串层，关闭诊断无额外 copy/map。

### R2 · 世界查询、几何与投影复用

<a id="r201"></a>

#### R2.01 查询所有权与场景发布

- 门：C。
- 改与删：§5.1、8.4；GiSceneLease.ts、GiSceneQuery.ts、GiRenderer.ts、ShadowAccelerationOwner.ts、FrameProgramLowering.ts:1125/2017。移交 WorldSceneQuery，删 GI ready 代替绑定资格和第二份独立加速结构。
- 最小验证：U:gi-scene-lease-recovery；Lab 同一 ray dump 分别关 GI、开玻璃、触发换页，G:gi-b1-scene-query。
- 准出 / 止损：同帧 geometry/optics/addresses 代一致，必需消费者可达；未就绪不伪造 escape，无消费者零分配。

<a id="r202"></a>

#### R2.02 有限栈最近命中

- 门：C。
- 改与删：§5.1、11.1；gi_cwbvh8.ts:3139 和查询队列 QueryHeader。保留 bestT、待访区间与请求身份，删有候选且 truncated 直接定案。
- 最小验证：U:gi-scene-query-stack；K08 强制窄栈、近面在后页，G:gi-b1-exact-leaf。
- 准出 / 止损：每波输入守恒，最近命中与穷举一致，未决不当天空；必需项同帧闭合，禁止依赖 CPU 往返。

<a id="r203"></a>

#### R2.03 冷页解码隔离

- 门：X。
- 改与删：§11.1；ScenePublication.ts、GiSceneLease.ts、gi_cwbvh8.ts 热三角入口。冷批页外转换成相同格式，删全量常驻副本的强制要求，不向热循环加双解码器。
- 最小验证：C:geometry-query-cut；K08 按冷率分组，Lab 计转换、等待、完整命中时间、arena 峰值与可得的 spill。
- 准出 / 止损：目标工作集峰值净减，完整查询无显著回退；首触尖峰、漏近面或转换成本压过收益即否。

<a id="r204"></a>

#### R2.04 一次世界变化发布

- 门：P（R2.19 集中组门；本项独立 C、实际工作量及原 P 收据必留）。
- 改与删：§2.1；ScenePublication.ts、ViewGeometryExecution.ts:2984/3558、ShadowGeometryWork.ts 共同读 InstanceDelta。删重复世界变换/bounds，保留每 view 的 frustum、SSE 和写域。
- 最小验证：U:view-geometry-r2；Lab 三环运动 K12，逐角色核对 245/247、透明窗口、主视图与投影 ID。
- 准出 / 止损：同对象同代只更新一次；旧新扫掠无遗漏、遮挡恢复与参考一致。独立保留真实工作量/成本，整帧净胜按 R2.19 组门，不虚签原独立 P。

<a id="r205"></a>

#### R2.05 短树与静态胜者复用

- 门：X。
- 改与删：§2.1；ViewGeometryExecution.ts:1171、NativeExecutionBins.ts、NativeSurface.ts。仅测试由版本证明可复用的 winner，删对应静态重复工作，不删 HZB 恢复。
- 最小验证：C:native-execution-bins；Lab 364/247 与写回，静相机抖动、突露、WPO、VT 换代、快速运镜分测。
- 准出 / 止损：边缘和 ID 与完整重画一致；缓存写回、失效和快速镜头倒退则撤，不兼做更改 SW 阈值试验。

<a id="r206"></a>

#### R2.06 方向页的局部失效

- 门：P。
- 改与删：§2.2；VsmGeneration.ts、VsmDepthBoundsPass.ts:417、vsm_spatial_coverage.ts、VsmReceiverDemandPass.ts:505 与 FrameProgramLowering.ts 的 key。拆 receiver/coverage/content 代，删局部运动致全域清空。
- 最小验证：U:vsm-sampling-publication；Lab 202/209，K12 旋转、移除最后一个重叠物、clip remap，G:vsm-n3。
- 准出 / 止损：与全重建需求集合对照漏页为零，静态帧无重建，dilation 包含太阳盘及抖动支撑，更新总成本净降。

<a id="r207"></a>

#### R2.07 受限页与真实欠账

- 门：C。
- 改与删：§2.2、4；VsmResources.ts:389、VsmAllocatePagesPass.ts、vsm_allocate_pages.ts:534、VsmSamplingPublicationPass.ts。按页承诺与 generation 发布，删未写页沿用旧有效位。
- 最小验证：U:vsm-settings；Lab 强制候选超过单波，记录 demand、issued、aged、sampledMissing、续波与峰值。
- 准出 / 止损：每个必需采样有有效页或同帧保守复查；计数按 serial 重置，静止欠账归零，旧页 fence 安全。

<a id="r208"></a>

#### R2.08 动静光空间分层

- 门：P（R2.19 集中组门；本项独立 C、实际工作量及原 P 收据必留）。
- 改与删：§2.2；VsmInvalidationPass.ts、VsmAtlasRasterPass.ts 与 VSM 采样。静态深度加稀疏动态 overlay，同方向最近深度后滤波，删移动物牵连的静态重画。
- 最小验证：G:vsm-foliage-static-dynamic；Lab 三环贴墙、交叠和脱离逐 tap 比整图，计 atlas 写额和采样新增。
- 准出 / 止损：最前层、色透和半影无错，旧印消失；记录 overlay 维护与采样的真实全链成本及独立 P 原件。整帧净胜按 R2.19 组门；禁止相乘两张已滤可见度。

<a id="r209"></a>

#### R2.09 局部灯面复用

- 门：P（R2.19 集中组门；本项独立 C、实际工作量及原 P 收据必留）。
- 改与删：§2.2；LocalVsmPass.ts:467/997、vsm_local_allocate.ts:333/596、LocalVsmResources.ts。用同一 overlay 规则，删单面脏时重绘静态 back items 和伪 static_dirty。
- 最小验证：C:local-vsm；G:vsm-local-invalidation；Lab 五灯只动一个 caster，记录 face、页、draw items、真实 vertex 槽。
- 准出 / 止损：未受影响 face 零写，静止计数不沿用上次；跨面接缝无缺投。prep、raster、消费成本分别记录；整帧净胜按 R2.19 组门，不将局部降本当总胜。

<a id="r210"></a>

#### R2.10 先验证太阳证书

- 门：E。
- 改与删：§3.1；SunShadowPass.ts、sun_shadow_v2.ts 生成 TileEvidence 的 blocker 区间和 unknown 标志，替换仅靠次数推断，暂不跳过真实查询。
- 最小验证：U:card-h2-v2-ultra-shadows；Lab 378 逐像素混淆矩阵，静态、旋转、薄叶、透玻璃分别对精确采样。
- 准出 / 止损：宣称全亮/全暗者假阳性均零，缺页、材料不明和跨层必回 unknown；覆盖率与生成开销分列。

<a id="r211"></a>

#### R2.11 只查不确定的太阳路径

- 门：P。
- 改与删：§3.1；sun_shadow_v2.ts 与 SunShadowPass.ts 的 scope 378 对应 trace 调度。用证书直出确定项，删宽动态包围域固定多样本；不确定区保留真实遮挡和透色。
- 最小验证：G:card-h2-v2-ultra-shadows；Lab 同运动序列，记录 active lanes、调用、三角 P95 与 362/378/379 加建图。
- 准出 / 止损：窗格、叶孔、贴地和移动边无漏光，活动帧总和与 command 均净降；冻结运动不是对照 B。

<a id="r212"></a>

#### R2.12 阴影历史只处理必要区域

- 门：X。
- 改与删：§3.1；SunShadowPass.ts 的 379 temporal 与下采样调度。有效硬影直写，保留邻域 halo 与变化边；删稳定内部的重复降噪。
- 最小验证：U:card-h2-v2-ultra-shadows；Lab 分计 temporal、各层及合成，K12 遮挡翻转和首次暴露。
- 准出 / 止损：旧影当帧失效，tile 接缝和半影噪声不升，含掩码及额外 dispatch 净胜；不得以少一层直接记收益。

## 阶段交界与复测范围

每个 R 阶段保留下表的 L2 判据与前置基线。同一大卡合并条件一致且身份有效的采集，冷窗、阶段基线和确有不同输入的场景按各自条件执行。校准、参考、事件或源码改变时只复核依赖该项的收据。R8.03/04 共用同一次经授权的总装。

| 阶段 | 最小组合与必须归档的判据 |
|---|---|
| R0 | 重放 K01–K07、K13、K16 的边界与负控；三座旗舰各核一个原始机位和一条短轨迹的覆盖及问题去向，出第一份无插桩、无错误捷径的中庭 A。没保留原始帧与计数的旧探针只能归因，不能当新 A |
| R1 | 中庭冷首屏与热切换；外加一份真实流送包。核对 job DAG、首材质、编译窗、首可见、首完整帧、在线 bake、staging 与总网络量 |
| R2 | 动态中庭 + 近缝 + 真实风动植被，分别开关 GI 保留投影。合算 245/247、方向与本地建图、362/378/379 和同帧 command；保留静态反例但不代活动帧。镂空建筑屏不替代植被 |
| R3 | Classroom 桌脚 AO 慢移、中庭 344/345、复杂材质、稠密多灯与全炉白，含路由边界与遮挡，按物理分项、扩展覆盖和总成本退出 |
| R4 | Barcelona 镜面交接、屏外镜像、清漆双瓣、窄亮带与粗糙度连续扫描；原生及放大各看 390、393、396、345、时域与总帧 |
| R5 | Classroom 窗边、薄墙、亮窗、动态平板、中庭和 G:t3-closed-cavity-furnace，核 241/372/345、方向支撑和事件首帧。该长 oracle 使用注册超时并另报耗时，不套 L1 预算 |
| R6 | 黑箱双层、带雾玻璃、§10.1 同网格雾束、云影湿地与闪电；逐项报告光路段、346/347、源场维护、关闭转移与峰值 |
| R7 | K13/K15；Lone Monk 过拱门、镜面与透明叠层、DPR 与流送压力切换，记录实际网格、曝光响应、承诺峰值和失效首帧；无时间戳能力单列 |
| R8 | 先锁清单：实际声明的能力与限制、网格、网络状态、应用预算、参考噪声和场景事件。按 [M7 矩阵](../modules/M7-full-stack-portability.md) 覆盖三座旗舰、全材质六机位、综合中庭、Sponza、Bistro 各天气、密林、天气玻璃与至少一个未调参组合；静态、固定时步动态、冷启、失效、关闭→重开。逐行保留时序、P50/P95/P99/Max、PSO DAG、帧内工作量、峰值、物理闭合和视觉证据。覆盖不足不外推；全量仅按单独授权范围运行 |

### 短探针合同（R0.07）

- 扩展短探针沿用 tools/diagnostics/browser/session.mjs 的 openSession 和外层 acquireGpuLock；输入 scene、pose、seed、事件脚本、原生/放大实际网格、模式、单个变量、帧数、截止时间。默认按架构书 §1.1 的 hello-standard 动态相机起点，重放三环变换；雾单用 §10.3 URL。若指定事件不能重放，标记定位用途，不准冒充严格 ABBA。
- 三种 **分开** 的捕获：普通计时、按 dispatch 分段、计数与身份重放。只有普通未插桩计时作收益；后两者同输入条件核验 producer/consumer。按 frame serial+view+scope+variant+dispatch ordinal 对齐；记录真实间接参数、设备指纹、信号代、工作量、原始时长、状态、referenceId、卡号和代码差异摘要。无 GPU 时间戳时只报可观察代理，不能签发 GPU 净胜。
- 每个 Lab 按卡只增加一个输入或一个计数通道；空、单项、溢出三种已知答案先过。超时保留最后状态及失败行，默认只存摘要、异常 ID 和裁片。收据引用放 MASTER 交接槽，禁止将用户工作树补丁或大文件打包进文档。
