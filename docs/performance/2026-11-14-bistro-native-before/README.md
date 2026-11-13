---
state: generated
verifies:
  files:
    - engine/src
    - examples/integrated/bistro-texture-compression/main.ts
    - validation/tools/run-bistro-audit.mjs
    - validation/labs/bistro-cost-map
---

# Bistro 原生比例 1.0：N1 重构前基线

本轮在 GTX 1650 Ti 4GB 上复现 RTX 2060 SUPER 历史审计的方法，采集当前生产实现，未开始 N1 renderer 改造。**用户要求缩减为一轮并停止长测后，已停止剩余采集，取消全部七组 shader slices。** 本文只选取各输入第0轮，不合并已采到的额外轮次；原件仍保留。没有继续运行全量离线分析、Trace 导出或全文件哈希扫描。

## 一轮结果

GPU Command Span 来自独立 timestamp-only Capture；提交/s来自普通窗口，不是显示FPS，CPU是同步 render 调用墙钟时间。工作量来自另跑的重型计数窗口，不将其GPU时间当正常成本。

| 输入 | 普通提交/s | GPU P50 / P95 / Mean ms | GPU帧数 | render同步 P50 / P95 ms | 有效像素覆盖率 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 默认远景 |54.50|17.498 /17.957 /17.641|128|3.355 /4.525|5.46%|
| 酒馆门前静止 |24.69|40.632 /41.157 /40.621|128|3.380 /8.000|98.64%|
| 同道路慢速往返 |24.34|40.829 /42.205 /40.957|640|4.445 /9.745|99.14%|
| 同道路快速往返 |24.55|41.288 /43.188 /41.462|256|4.245 /8.240|99.22%|

慢速普通窗口实际移动均值约0.608m/s，快速约2.437m/s。历史采用每成功提交帧推进，而非固定墙钟速度，因此本机帧率较低，实际m/s也低；后续优先按相同位置、方向、phase和成功提交步配对，不能声称与2060保持了相同m/s。计时与计数分别重放，不伪造同次逐帧关联。

### GPU阶段均值

| 阶段 | 远景 ms | 门前静止 ms | 慢速 ms | 快速 ms |
| --- | ---: | ---: | ---: | ---: |
| Native Surface（含bins） |2.467|15.431|15.240|15.288|
| SSSR |4.272|10.431|10.366|10.353|
| FSR3 Native AA |3.838|4.384|4.488|4.468|
| VSM Producer |2.087|2.998|3.259|3.746|
| Geometry / Visibility |1.306|2.194|2.339|2.301|
| XeGTAO |0.658|2.038|2.066|2.072|
| Temporal classification |0.674|0.654|0.655|0.652|
| HZB |0.330|0.322|0.323|0.327|
| Environment resolve |0.339|0.498|0.501|0.501|
| Present encode |0.222|0.235|0.244|0.242|
| 未归因Command区间 |1.447|1.435|1.477|1.512|

阶段按同GPU时钟区间端点分解，避免父子scope双算。未归因不全部解释为barrier。Command不覆盖所有隐式queue工作、query尾部、驱动与compositor。

门前有效像素均值2,045,356，按当前广播规则推导的恢复次数约1,399,526，primitive-tile incidences约182,172；理想无限局部复用可减少约87.0%的当前恢复次数，**不是Surface或整帧可省87.0%**。实测支持高覆盖Surface与SSSR优先，二者合计约63.7%的门前Command时间；FSR3约10.8%，VSM Producer约7.4%。快速移动的VSM比静止增加约0.748ms，不能只用静态场景判断阴影成本。没有切片结果，不进一步把Surface拆成精确材质/几何/IBL/内联阴影指令成本，也不推断寄存器溢出或DRAM瓶颈。

## 完整性与限制

- 本文选用1152个timestamp-only帧，所选Capture均finalized、GPU区间完整、无辅助记录丢失；道路GPU帧与相机FrameKey缺失关联为0。机器可读结果见[quick-summary.json](quick-summary.json)。
- 远景与门前完整会话各保存51/21个窗口、3056/960个完整Capture帧（含重型计数及额外轮次）；两会话errors/sourceChanged均空，释放后Geometry与资源账本均0。
- 道路按用户要求中断：已落盘69个窗口；第0轮慢/快的计时、计数、普通窗口齐全。**道路最终release账本未保存，不能宣称该会话生命周期通过。** 不为补齐它重新跑场景。
- 七组A–G shader slices未运行；未生成完整Trace、全文件SHA清单或全面数值/画质资格，不称整套历史审计全部完成。截图已核对街景两端，但不替代完整画质验收。
- 当前Release与2060历史Release不同，硬件、驱动也不同；历史数字只作方法/趋势参考，不能当优化前后配对。后续before使用本次本机数据。
- 只有一轮入表，不具备多轮置信区间。已经采到的额外轮次保留供需要时离线检查，不继续为统计重复采集。

## 固定输入

- 源码 HEAD：`1c8fce3691c810c999f83f799551c8e9a59bac13`。既有工作区修改为 N1 设计/执行文档，不改变生产代码。
- 完整 Release：`0cdefe8ea4c060f0a6e1e3ba07eac3cbca96ec6989817d1877575c8b365a8b29`，65,629 blobs、256 locator pages。
- 主结果 output/internal=1920×1080，DPR=1、renderScale=1；900p/720p 仅为独立分辨率成本诊断，同样 scale=1。
- FSR3 Native AA/jitter、XeGTAO Fast、SSSR Low-Rate/maxRoughness=0.6、Stable-PCF、SSE=4、固定曝光5；Bloom关闭，按当前例子的完整默认配置记录。其他参数以每个会话的 `baseline-conditions.json` 为准。
- 默认远景保持原始 `frameScene()`；酒馆门前使用历史固定人眼视角 `[9,2.020384117508198,17]`，target=`[5,2.020384117508198,3]`。
- 道路使用同一6.4米往返；每成功提交推进0.025/0.1米，每端暂停32成功提交帧。真实米/秒由提交时间和相机位置计算。

## 原计划与实际缩减

1. 完整默认视角矩阵：三轮 normal/Live/capture、60秒稳定、八类静态/移动/恢复输入、三种输出尺寸、CPU sampling、资源释放。
2. 酒馆门前：固定pose、三轮normal/Live/capture、每轮128帧重型工作量、60秒稳定与CPU sampling。
3. 同道路慢/快：各三轮连续20秒漫游、8秒停下，随后固定成功帧路径的计时与计数窗口；每帧保存pose/phase/distance/FrameKey。
4. 原计划G/F/E/D/A/B/C七种独立冷浏览器shader诊断，已全部取消，没有对应结果。

重型计数和时间戳计时分开；GPU会话串行。每会话保存Chrome/GPU/CPU/OS、时钟/温度/显存、源码指纹、启动过程、capture完整性、before/after资源和release后账本。每个道路端点先截图检查再放行测量。

## 原始数据与复测

原件在 `.local/validation/bistro-native-before-2026-11-14/`；其 `measurement-plan.json` 冻结矩阵，`camera-pose.json`/`road-conditions.json` 冻结相机，`before-source.zip` 保存原生产代码和诊断源快照。`suite-state.json` 记录会话完成状态；原始失败不覆盖。

该目录中的原调度 `run-suite.mjs` 已停止，**不要直接重跑，它仍是最初三轮矩阵**。`measurement-plan.json`也保留最初计划，不代表全部完成；以本文实际范围和`quick-summary.json`为准。`quick-summary.mjs`只离线读取第0轮生成本文数据；未运行`analyze-suite.mjs`和`verify-suite.mjs`全量流程。逐帧已选道路计时与相机在原件`selected-motion-timeline.json`。

后续最小复测只需固定相机静止一轮和同道路慢/快各一轮，维持128帧计时窗及覆盖一遍路径所需分窗；不自动重跑三轮、七切片、60秒稳定或全部远景压力矩阵。必要生命周期单独短测，不借此重启整套性能采集。

后续N1对比必须复用本机、Release、相机、轨迹、输出尺寸、实际效果与预算；GPU Command Span、提交FPS、CPU busy和completion latency分别报告。历史2060结果只作跨硬件参考，不能作为当前机器优化的before。
