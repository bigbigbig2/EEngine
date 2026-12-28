---
id: master
state: history
verifies:
  files:
    - docs/ARCHITECTURE.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/core-reset/plan.json
    - tools/core-reset.mjs
---

# EEngine Core Architecture Reset · 唯一现役进度

**目标**：通用 WebGPU、现代实时 AAA 画质、极致有效吞吐；复杂真实场景的物理及动态品质接近独立原生参考。真实源码为事实，完整生产结果才是成果。

**唯一施工入口**：[Transport × Execution/Temporal 联合生产迁移](core-reset/transport-replan-v2.md)。用户于 2026-12-28（UTC+08）认可本设计并要求治理准备。用户已明确“行，开工吧”，现进入 **SOURCE_MIGRATION（原生诊断证伪，联合核心执行结构纠正）**；原 `TRANSPORT` 正式状态仍 ACTIVE、未准出。

| 正式产品 | 状态 | 独立准出边界 |
|---|---|---|
| BASELINE | COMPLETE；原 B-C1 UNCOVERED / RED 永久保留 | 真实现状冻结与证据资格 |
| GEOMETRY_VISIBILITY | COMPLETE；原 G-C/P/X 合同 | 真实几何、可见性、双网格同质量净胜 |
| TRANSPORT | ACTIVE；T-C1..4、T-P1、T-X1..3 仍 UNCOVERED | 真实完整物理与生产净成本 |
| EXECUTION_TEMPORAL | AWAITING_APPROVAL（形式依赖 T）；相交实现纳入同一联合候选 | 真实工作、资源、动态多信号、净成本；不得提前签发 |
| INTEGRATION | AWAITING_APPROVAL（形式依赖 E） | 完整场景、真实质量/性能、设备范围与生命周期 |

## 当前开工基线

- 工作区 `D:\code\EEngine - 副本`，实际 HEAD `4c1a4d180f000ed1c57a20ce236ed1b2c9d062c4`；已冻结原 34 项 dirty（含未跟踪），GPU 锁及暂存为空。完整原件 `.local/validation/core-reset-joint-cutover-preparation-2026-12-28/before-snapshot.json` SHA `7f67e52a4d10d1487b0076cf01105f7133cfbc46dafca78cb3048803db3bbb78`；保留 W5 尚未完成的 capture-only 光学重连候选与所有原始失败，不作为默认生产结果。
- 唯一机器合同 [plan](core-reset/plan.json)，原 [issues](core-reset/issues.json)、[prior evidence](core-reset/prior-evidence.json) 和[历史归档](history/core-reset-2026-12-25/README.md) 不改写。 上轮实际 [MASTER](history/core-reset-2026-12-28/MASTER-before-joint.md) / [Transport 旧施工及 Cost Card](history/core-reset-2026-12-28/transport-before-joint.md) 全文只读归档。用户已授权原阶段连续施工；本次为联合设计/治理准备，不改变 T→E→I 正式依赖、原物理/C/P/X、公共 ABI、owner 与不 push / 不全仓测试边界。
- [v1.3 设计书](EEngine_Core_Architecture_Redesign_v1.3_zh-CN.md) 保留技术合同与历史推导；旧 W3/W4/W5、T-CMU 的分开生产切换与验收次序由联合迁移细则替代。所有必需物理义务继续保留。

## 实际证据与根因（不是性能预测）

- BASELINE GTX1650Ti 普通观察 .67/native 74.95/148.71ms；Classroom 原 C 崩溃、当时等价独立 B 缺失，Bistro 受容量限制。原件 `.local/validation/core-reset-baseline-2026-12-25/baseline-index.json`；原 B-C1 未改签，用户批准的是现状冻结，而非整机质量。
- GEOMETRY_VISIBILITY 原同质量实测 .67 87.35→84.10ms、native 161.67→153.88ms；Sun 与 LocalVSM 真实位图等价、动态差量/refit 净胜，原件 `.local/validation/core-reset-gv-complete-2026-12-25/current-gv-complete-index.json`。仅限原产品支持，不替 Transport 签发。
- W3/W4 保留真实物理闭包与动态身份、VG/CWBVH8 共享及容量收益。Lone Monk 188/188、Classroom 236/236、Barcelona 81/81 资产；旧 A1/B 内部净胜和跨版本退化分别记账。详情见联合细则历史证据，绝不重跑不受影响原件。
- T-FINAL 尚未闭合：scaled Glass、Classroom/Lone Monk 残余、Bistro 当前独立对照、GI/caustics provisional 仍须按原完整物理合同处理；既往 20/20 或 32/32 局部控制不签整卡。
- 自然中庭普通 8 帧原件 `quick-1798380995974.json`（297.212ms，104/104实际资产，仅诊断）；此前实际 census 18 批仅3有工作、308波仅37活跃、453,768弹射，其中 Glass349,972。此事实用于识别生产执行结构，不以空波比例等同可省成本。
- NVIDIA Nsight 2026.4.1 原生动态中庭真 PMU：GPU active99.81%，SM throughput22.63%，CS 活跃 Warp27.68%，寄存器限制 launch21.05%，DRAM5.50%；单 D3D12 queue，三次完整大提交的窗口 32,287 dispatch、29,843 barrier。存在 timestamp overflow、shader catalog/markers 缺失，具体 shader/spill 未证；Nsight 1350MHz 与普通1935MHz不可混比。原 `.local/validation/core-reset-goal-attack-2026-12-27/nsight-native-2026-12-27/`。GPU 真实忙但有效执行不足，不能线性外推新架构帧时。
- 此前光学稀疏静态 fresh−75% 仅限定候选；局部实体查询、条件光源域、原索引零 mask 均有负净成本证据已退役。保留正确光学身份/首次事件/PDF/媒体语义；不得复活同类亏损路径，也不将窄静态结果外推为默认自然动态性能。

## 唯一下一步：新联合生产候选

1. 启动后按实际源/消费者闭合四个并行写域（热查询/紧凑状态；异构执行器；GI/反射/Glass/介质估计与光学信号；直接可见性/合成重建），一个总集成 owner，真实交叠只一个写者。先确定共享真实事实、任务/信号/资源合同，不再建立第二个通用架构。
2. 完整实现期默认只 L0；重大独立硬件风险可最小 L1，禁止混合新旧生产链 GPU 整帧、逐文件全场景、重复噪声/门槛。现役精确参考及局部必要 fallback 是正确性依据而非重复全帧生产器。
3. 全受影响链 `CUTOVER_READY` 后一次原子切换，去退役 owner/兼容桥/陈旧读者，最小 smoke，再集中 NATURAL C、合法 A1/B P/X 按原产品独立裁决；T→E→I 正式依赖不变。实测性能是结果，不是以旧毫秒驱动设计或提前预报。

当前正式开展联合源迁移，默认只做 L0，GPU/整帧留至完整生产切换；此前无提交、无发布。不得因旧切片未绿维持混合链。

联合源码准入原件：`.local/validation/core-reset-joint-cutover-preparation-2026-12-28/cutover-source.json`，SHA256 `4dbd0581efe7c0b80d41b045dd0eead450001c387ca6cd3929025ff80d585506`。联合构建、具名 CPU 与离线 WGSL 已通过；这不是 GPU/画质/整帧净胜或正式 T/E/I 准出。动态光学尚无完整可复用分布资格，保留真实 fallback；不以狭窄静态候选冒充通用效果。

实际原生新链首次诊断 `.local/validation/short-bench/quick-1798391527390.json` SHA256 `371b24020a81a0d843ca16214939252e39e058555843b851667e388e67c94fc3`：GTX1650Ti，1935MHz前后，1080p 原生普通 8 帧均值 314.07278ms、Shared secondary 176.4947ms，真实18 chunks / 292服务波；非P、非正式C、没有突破。纠正以真实共享活跃frontier、直接材质跨度和零Alpha资源、一次域内执行、当前incident与真实光学资格为主，不重复局部试错，不降低原合同。

纠正联合源码与 L0/L1：`corrected-cutover-source-receipt.json`（同上目录，SHA256 `6368bdbcdb2694d13bfa3b18a11dd34576d75df184031ccf28c2510a2d7a1288`）。`build:test`、定向 CPU 46/46、实际 WGSL 离线 69/69；GTX1650Ti 小 L1 65 路径逐字一致、55 活跃续线、零活动尾确实不执行，原件 `joint-secondary-event-corrected-l1.json` SHA256 `0512007579068def8e5143a2b55fe04875729e25560d82d0773e5493e4c97b43`，非 C/P。自然联合候选启动 `quick-1798395282749.json` SHA256 `07d152305fa0f6568a1b4bbf78d7510c4b1422f9e89edff4041e7b1e4150b188` 在 frame0 GPUValidationError，0 计时帧，未完成切换；新增启动错误原文捕获。用户外部 GPU 实际占用约 3676/4096MiB 时不重复启动，不中断外部任务；仅等安全资源窗定位真实启动根因。当前仍 SOURCE_MIGRATION，T/E/I 未新增准出或净成本证据。

## 联合执行结构第二次纠正（SOURCE_MIGRATION，未准出）

- 原生 237.306916ms 候选 `quick-1798396247371.json`（SHA256 `2a098d21b852194ce52a64ac36d77aa5c58c54a8793b497e3835cbb1fbd52ba7`）因暖态共享 owner resize 丢失 Glass，不是同质量成绩。修复后 `quick-1798397041548.json`（SHA256 `439dd23e0823d43f9eb88bd1cb2a3de730cc8729677d12b92352b60892040dd4`）真实 96,380 Glass fresh/actual/completed，0 pending/overflow/reuse/provisional，但 328.079092ms、16 chunks/260 waves，明确为失败候选，不签 P 或 C。动态反射稀疏候选实际资格为 0，已移除默认生产 repair/额外绑定/PSO；不能把静态样本外推到自然场景。
- 当前联合源：以真实 GPU 计数的稳定 PathID 及逐深度紧凑前沿工作为正常生产组织，Reflection、Glass、Forward、GI 复用同一个物理 query/material/continuation owner。移除 Reflection 跨批 retained-frontier 的生产 PSO/保留/恢复/尾段，不再把固定容量块称为正常工作产品。各域有已证真实生产依赖；GPU 生成实际间接派发。真实资源或设备限制时，用同一求解器与完整包络处理互斥源域范围，同命令全覆盖；GI 也不再截断容量以外的真实请求。旧参考和精确非零 Alpha/非均质材质 fallback 不被冒充为新链成果。
- 当前活跃路径实质数据迁移：80B 原始查询事实 + 必要 16B 几何语义、局部执行真实 Native 材质（普通 96B、扩展按实际事件写入且仍计费最坏容量）、64B 稳定路径状态、真实表可精确重建的均质实体栈 32B 或完整 144B fallback、气体 64B 单次物理前缀折叠 `L+=β*S, β*=T`；体积事件不读取后表面材质。所有原实际源身份、相交/同距/缺页、Alpha、闭包与重叠介质义务保持；诊断读取独立升级为 v3，旧 v2 原件仍按原 stride 校验。
- 原生真实设备限值/旧自然原件与实际源规划 `joint-domain-sizing.json` SHA256 `2eae5294e4350f7522a97bdae73d35052423fa1d6d390fd1b5acd85b951cff43`（同一 `.local/validation/core-reset-joint-cutover-preparation-2026-12-28/`）：2,147,483,644B storage binding、1,040,640 原反射源域不缩水；实际生产 planner 正常 1 段。显式 3GiB governor 预算仅在真实本机资源允许时作为相同配置使用，软水位 2,697,776,332B；原 980,791,849B 逻辑总库存 + 新完整 owner + 新 View 的保守源 sizing 约 1.976GB（compact/full-stack）或 1.860GB（compact/均质证书）。不是设备 VRAM 可用承诺，也不是实际新帧成本。便携默认预算真实 fallback 保留。
- 当前 L0：`build:test` 通过，定向 9/9 生产结构/物理接口、6/6 诊断合同；组合实际 WGSL Naga32/32 `joint-central-naga-final.json` SHA256 `501217f46a6c90ba4715148901f86dd17aaf3fb6a1124303496f00f7e6fce1fe`，独立查询 Native 30/30、物理路径/事件34/34 + 8/8 修正仍保留。新 compact/typed/uniform-stack 的65路径真实 GPU 对照夹具已准备，不借旧 L1 签新 ABI。新 GPU 验证未开启：用户外部 Python 实际持续工作且持有 VRAM，不干预外部进程；等待安全资源窗口执行一次必要 L1，再统一候选自然诊断。正式 T/E/I 继续 UNCOVERED，不因建构/L0 或源 sizing 自动准出。

联合实际启动纠正与诊断：`joint-packed-l1-first.json` SHA `e38706b4e3513da0c15e150455746bccef40b2bcc2c26b00b9e0f47f5d598570`：GTX1650Ti 非 fallback，新 compact fact/material + typed + 真实均质栈与完整参考65/65逐字段一致、55真实续线，0 GPU error；非 C/P。首次显式3GiB启动 `quick-1798399756405.json` SHA `529292f138ef258423a605797775e5493bc8c992999c8a08b69ea2f7bdddf6cb` 因真实 stale-epoch/SDF16928未消费，在2588帧0计时帧止损；纠正真正 scene-mutating trailer 与容量/fence-only trailer 的依赖、未完整world初始化期间同一精确solver有限跨度，定向26/26。保留原始RED，不改物理或预算阈值。

当前自然新链原件 `quick-1798400232632.json` SHA `9a7b4c8cd26cb7fe7d062dfc462659cedd8e295abb7158e76896812b3b9aee4d`（native 1080p，8普通帧，1935MHz，显式同设备3GiB，源身份未变）：298.91514ms；Shared 154.48072ms，Reflection 确认1整域20波、总Shared4 chunks/68 waves，新80B+16B facts/compact Native/11实体栈真实接通。原1,040,640反射域不缩水；Reflection82,075实际请求，Glass96,380实际fresh/completed，无相应pending/overflow/legacy；逻辑峰2,446,149,413B/软水位2,697,776,332B，无资源压力。**性能离目标仍非常远，不是P胜、不签整卡。** 从实际活跃工作而不只是空波继续：热核compile-time无SDF/无域冗余、真实terminal与scatter事件一次分类、当前原始来源事实唯一物理查询与消费者共享；不再对未完成新链做自然反复A/B，不用局部scope或跨配置时间差冒充全帧净胜。


### 真实活跃光路与执行内核（仍未准出）

- 真正 GPU typed terminal/scatter 只对需终止/异常/真实源重叠的事件执行终止着色；普通未终止表面直接进入散射，未终止 terminal lane 追加到唯一散射列表。介质已折叠光学前缀下移除不可用 chart cache bank；真实无 SDF/固定查询域 profile 移除不可达分支与旧 per-node 计数，GI 当前首射线和共享消费者复用同一 canonical 原始相交事实（真实源、射线、身份一一核查，不合格完整查询）。
- `active-frontier-l1-first.json` SHA256 `b71ce3418bb66871200e58f35c19241404d0f82a57a093e8c162936875370a0e`：真实 GTX1650Ti 非 fallback，65 原光路完整/紧凑位对位一致；65 实际普通/复杂终止场景中 24 个 terminal 请求、23 完成、42 唯一散射归属，0 GPU error。`active-frontier-central-naga-first.json` 实际生产 WGSL 40/40 PASS、专项 CPU 19/19。无整帧 P 或全场景 C 签字。
- 原始当前 native 1080p 普通8帧 `quick-1798401385724.json` SHA256 `27fd51217979c76447ffa25301c7539be864b976c0dd563d9f465873371a77ec`：1920MHz，原显式3GiB资源预算，全效果；271.935116ms，Shared 137.27124ms、GI screen 21.459ms、GI cache 6.878ms、world birth 23.503ms、Sun 19.069ms。Reflection 82,075 无未完，Glass 96,380 fresh/completed、0 pending/overflow；typed terminal 真实启用、无 cache bank、仍4批/68波。实际逻辑峰2.429GB。与原298.915ms不是正式同质量配对 P，距离12.4ms挑战严重不足，不签发。
- 下一个完整候选是**实际新光路数削减**：真实当前 Glass 独立空间资格/生产 pilot 与本帧同源、光学外部命中、深度和信号支持，以有依据的当前近似重建替代合格 follower 的新求解，不合格全部同帧回原完整精确求解。普通漫射后续真实 source-chart 仅作为独立残差控制预测，保持完整真实物理残差和真实轮盘概率，镜面/复杂/未知不参与；不以历史逐样本完全复现人为提高原品质门。两者均待当前联合实施验证、自然适用率与原质量合同审查，非当前通过结论。

- 当前光路削减首个联合候选（狭窄 Glass pilot / 旧混合 incident RR）实际自然原生 1080p 277.8562ms（`quick-1798403039007.json`, SHA256 `6861bb3a` 前缀；旧 pilot 自然未激活）未达到目标，旧 RR 已退出生产，Glass pilot 只保留显式实验开关和原件，不再当默认路线。
- 统一实际 Native 材质 packet 与完整物理 incident chart 的第一次自然 8 帧 273.381684ms（`quick-1798404604448.json`, SHA256 `841c01eeea508bb3a94d18b83e024a100342915e5178e8c36f4417e1827e137c`），实际 packet=true；同帧 chart 生产 1867/1867、debt=0，但所有 `shared.physicalChart=false`，原自然结果尚未测试真实消费者，不是联合准出或 P。最后 warm wait 的 SDF/cache/inline 都 ready，不能把旧 gate 单因归结为 SDF；原布尔收据无法回溯哪个 gate。
- 实际同命令 chart 直接发布与真实 Reflection/Glass 当前消费接线已解除与旧 SDF fallback 的不必要耦合；初始严格 qualification 不允许 provisional、可提前编译普通 PSO；按域仅一项 readiness 说明实际拒绝原因。隔离真实生产接线 native GTX1650Ti 96 路（compact solid+gas）首次物理 L1 PASS：36 条实际终止、9 条保留锐瓣，独立 BRDF 最大误差 5.96e−8，严格/缺发布/异命令拒绝与失败真实补查，原件 `physical-chart-connected-profile-l1.json` SHA256 `98fcaff4e7e2cbb0343ef8c6afaa0843f04b691042f415f528253029ab50ddbc`。这仍不是自然命中率/画质/性能签发。
- Sun 真源审查：当前 shadow selection 的独立 LOD/小实例裁剪、临时 triangle-page 和离散深度 HZB 不能证明真实全域当前采样射线的 nearest/miss，禁止把现有六步 SMRT 当严格近域替代。需要几何选择遗漏域+真实脏页连续源覆盖共同发布，Sun 仅走当前实际太阳盘射线、未知保持原世界查询；在此产品成立前不做伪优化或单开关整帧测试。
- 原自然未激活亦暴露适用域断层：旧 chart 只能从主视 GI 已有格查询，屏外实际次级命中缺格则永远完整深追。当前真实命中沿唯一既有世界格 claim/birth 生产者申报新需求，same-frame 原全求解，只有后续真实源出生与独立观察成熟才能重建。真实小控制 102 lanes，原36真终止/9保留锐瓣；6条无格真实命中同一格只claim一次、同帧皆完整补查。原件 `physical-chart-secondary-demand-l1.json` SHA256 `84d25548c0b275f82b3c572531404eb47d374d3553660224f47e7bc4f528845f`。普通 opaque reflection 场景亦接入 optional 世界观察（不启用 required screen 来源，optional 失败不阻断原世界 GI 输出）；build、14个定向 CPU PASS。当前没有自然实际启用/成熟覆盖/同质量净胜的证明，整卡保持 RED。
- 接线后一次完整自然联合诊断 `quick-1798405611171.json` SHA256 `bb85f78a5866c4dc1c163eac90d464ff720d5414ae1b2ed116af771ba7645236`：273.015856ms、Shared139.28274，8帧原始两域 readiness 均 **strict**；不是 SDF/PSO/预算拒绝。真实全局 firstFull 尚未完成即使已 material/warm ready，其他域（最新 required GI 234 中230完成、4 pending；其他 settled 结果原件未见）可永久锁住普通 Reflection/Glass。此仍非实际 chart 性能。
- 解耦全局首帧指标与各独立生产依赖：各消费者必须凭同session真实非零GPU完成、同身份全部消费和真实fence获得自己的首次 strict 资格，无需求/旧代/自己pending/仅CPU/近似均不发。其他域仍pending照实保留并阻止全局 firstFull/C/P；一旦所有真实前置已ready则下一次恢复全域严格同帧尝试，原完整光学谓词不变。实际小GPU `physical-chart-independent-startup-l1.json` SHA256 `1b8fafe951aacf1007d53a903688a268ef563733edeba8a410c64985ee8b1fc6`：真正无chart严格初始positive outputs=2、独立GI故意仍pending、全局未签；实际普通chart后续102条保留36真终止/9锐瓣/6无格修复，独立BRDF误差5.96e−8。12个生命周期CPU PASS。未用整帧重复确认这个gate；自然适用率/画质/净胜仍待完整架构统一验证。
- 实际首资格最后一个隐含耦合亦去除：各域直接等待自身 GPU outcome/fence，不再因其他域的 promise 未settled 被 Promise.all 卡住；只真实同一receipt产生的proof对象有效，整体聚合及firstFull全局谓词不变。最新锁定小真实GPU `physical-chart-independent-fence-l1.json` SHA256 `593c64e322ed851265f9e9b15c5841526ff7032be9367fe15cd5cedfbc598c4a` 明确在独立GI未settled时各正strict域已获普通资格、GI后来真实false仍非整帧通过，实际102条图谱/材质路由验证保留；13定向生命周期CPU PASS。
- **真实自然联合裁决：方向图谱默认完整退役（非 P）**。`quick-1798406660288.json` SHA256 `051bc9d82435df8667badce01096934d8af79d3b6e195cc5937b5c60e1740129`，同一次原生中庭真实会话，两臂各8普通+1独立不计时质量/工作帧；当前图谱两域真实active，strict控制仅关图谱、仍支付现有观察者（非完整架构A/B）。B 281.637108ms，A 273.286104ms，+8.351004ms；Shared145.278984 vs138.189660。实际 provisional Reflection561/82075=0.684%、Glass227/96380=0.236%；实际活动ray events Reflection192358 vs192596，Glass352614 vs351569，source9363 vs7911。真实图谱覆盖<1%、未删主工作、净亏。两臂真实线性physical/preTAA/SSSR原件和实际Glass名单保留；全图线性能量比.99962，Glass公共区域1.02226，但误差大、随机/历史不同，不签质量（分析 `quick-1798406660288.chart-closure.json` SHA256 `ca9ef472331c6efeb8a942850db983379e270e5edf7f15e8a479f0e17834c50b`）。真实settled全球资格仍红：GI exact fractional source pending、GI sub-probe provisional、caustics trace unresolved，图谱自身provisional不冒充exact。默认不分配36MiB chart、不编译/派发chart PSO、不发secondary demand，正式仅保留显式研究开关和原件；Native exact packet与独立严格首次资格正确性保留；不重复此自然实验。下一范式必须实际减少近delta Glass前三段及反射主链，而非再提高漫射图谱覆盖。
- **联合局部精确光学/当前屏幕入射候选已证伪并完整退役（不签发）**。原生中庭单一当前候选诊断 `quick-1798409212031.json` SHA256 `6420048265ff720cfd0dd2001b71cf13288cb36ddbd44e6165bc2060c398c6bf`；GTX1650Ti 1920MHz，8 普通帧均 1071.856228ms，Shared 939.907328ms，仍实际 4 批/68 波。局部真实替换 Glass 48118/255937 个续跳世界查询（18.80%），Reflection 2110/110846（1.90%），源域1096/3758；全域总活跃事件并未大量删除，当前屏幕重建仅 Glass2/96375、Reflection2/82063（均低于0.003%），实际两域 route active；整体 C 仍 RED。完整当前源码、独立 GPU 小夹具、原始图像、实测工作量及真实负例收据保留于 `.local/validation/core-reset-joint-cutover-preparation-2026-12-28/retired-optical-source/` 与 `short-bench/optical-source-1798409212031-0/`；删除该候选所有在线 owner/PSO/候选 graph 分支/工具入口，恢复旧有效紧凑 PathID、精确实际材质路由、独立 startup fence。局部全源证明与严格屏幕同源覆盖均不足以兑现通用目标，不再追加同类型候选或自然矩阵。
- 下一生产决策不是继续逐像素精确路径/几何证书，而是以当前原生可见面真实光学闭包为输入、逐瓣独立稀疏光路估计和真实动态时空重建；完整精确世界求解仅作为独立参考、无支持/不收敛像素的真实同帧修复。视觉近似仍需原 C 物理/动态图像合同与原 P 净成本；不得把源支持不足变成缺失光学输出、降低画质或偷偷更改首帧合同。当前 TRANSPORT、EXECUTION_TEMPORAL 与 INTEGRATION 未准出。
