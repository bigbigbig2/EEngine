> **历史诊断资料，仅供查阅。** 下文命令、批次、默认示例均不构成施工或测试指令。当前执行规则以 [AGENTS](../../AGENTS.md) 和 [VALIDATION](../../docs/VALIDATION.md) 末尾新授权边界为准。自然整帧/GPU/全量须用户每次明确授权；旧 diag 执行矩阵与自动 terms 包装入口已退役。不可复制旧命令启动测试。

# 渲染诊断工具（`tools/diagnostics/`）

**Core Reset Transport 集中验证（W3 / T-FINAL）**：`node tools/gpu-oracle-locked.mjs core-transport-product-proof --json` 执行多光学瓣端到端 `t-proof`；`node tools/diagnostics/bench.mjs quick --scene hello-standard --pose atrium --event core-transport --frames 32 --size 1920x1080 --scale 1 --transport-census 1` 执行非计时围栏后 GPU 光学资格与 `secondary_census` v2 校验（`lib/transport-proof.mjs`，缺域证据、缺围栏读回或焦散未验证一律 fail-closed 拒过）；`--transport-census 2` 在完成非计时工作量普查并卸载钩子后继续执行 8-leg `A1 vs B` 普通整帧串行 ABBA，自动基于无重叠硬件 GPU 时间戳产出 16 轮回路物理活跃核耗时与空波段/多 Pass 调度开销拆解（`waveAttribution.costAttribution`）；加 `--transport-baseline coherent` 执行 `[1,1,1,1,1,1,1,1]` 同配置重复采样，输出强制标记为 `AA_NOISE_BASELINE_ONLY_NO_AB_P`，仅用于 A/A 稳定性与噪声基线，不得冒充 `A1 vs B` 架构净胜；`node tools/diagnostics/capture-flagship-live-c.mjs --core-baseline --secondary-census` 同步采集旗舰场景光学资格与 `GiSceneLeaseCostBreakdown`（便携 `128 MiB` vs 设备单缓冲图元上限及 VG 页冗余字节拆解）。

**R0.09a 旗舰冻结**：`npm run bench -- quick --card R0.09a --scene classroom --frames 2`，另两个 ID 为 barcelona、lone-monk。单场，原相机、固定曝光 1、默认画框 640×360，先采 8 帧中心每步约 0.25 px 的转向急停，再关闭采集测原位。原图 0/4/7，热图按停止后四帧对末帧的物理线性最大通道差，仅定位；运动区另报同源 MV 残差。compare 复算时间并核帧序和事件，缺独立源证据保持 UNCOVERED。归因候选不是定因；不得用缩小画幅与固定曝光签署产品质量。

**R0.09 分轴**：`npm run bench -- quick --card R0.09 --event coat --size 640x360 --frames 2`。固定清漆装置，Lab 重放原 345 的同帧输入，隔离 HDR/响应输出，额外用 alpha 标分支；A/A 非零或变更资源代拒收。计数分别为副瓣 tile 请求/容量、345 有效副瓣及 fallback、单 AO/接触分支、相对同帧基准的 RGB16F 位差。trace-bit-only 仅证明 producer 参数传递与队列观察，不推断跨帧图像因果。no-pixel-change 不是通过；未溢出时不认证溢出效果。work.z 原低 7 位不变，7–13 位分离采样、两瓣运动、时域、锥与 producer；layout_info.x 另管合成。无新增生产绑定、LDS、原子或变体，分类/时域/空间及合成仍 8×8。T2 显式同时请求 checkerboard 和 secondary-capacity，单独关棋盘不放宽池。

**R0.08 实发计量**：`npm run bench -- quick --card R0.08 --mode counts --event work-cycle --frames 3 --size 960x540`。等待 36 帧响应窗与 8 帧静止史后，依次测静止、太阳跳变、相机重置，按实际 GPU uniform 判别（重置可能仍在太阳响应期，不作正交 AB）。同提交记录 241/390/393/396，对齐间接 xyz 与第 4 字、实发队列头和 producer，空批另记。计数模式会加复制与分段，不能与普通计时拼成效率。旧 P1 只有分位数或缺失成本模型时整帧效率留空，变体/头部未观测不能猜。389 已并入 184，不再是独立生产段。

**R0.07a/b 动态反例**：`npm run bench -- quick --card R0.07b --event pan-stop --scale 1 --size 480x320 --frames 2` 固定曝光，原生中庭慢移 3 步（中心 0.25 px/帧）后急停。先采 7 个真实提交的 TAA 输入/输出、身份、速度，再**只对 CPU 冻结副本**注入同一红点，最后关闭采集测 2 帧。不是 GI/TAA 实景已通过或生产 GPU 故障注入。收据 eventLab.directory 内各有 index.html、event.json 和原尺寸/4 倍 PNG。视频对账复用已有数组，额外输出 event/index.html，固定最坏点窗口与逆向身份轨迹；红色为线性 RGB 最大通道绝对差，非 FLIP。无标定只记 UNSCORED，无中间证据保留 unmatched；原始峰值不能归责。单图诊断分项须与实际 TAA 输入输出同帧，单帧轮廓只作代理。

**R0.07 单机位快检**：`npm run bench -- quick --mode sandwich --size 640x360 --frames 2 --scope 241`（同页普通 → 分段 → 普通）；另起 `--mode counts` 读实际间接参数，默认 `ordinary` 不插桩。支持中庭 atrium/sculpture、`--event rings|static|stop`，seed 指动画起始步，不伪造引擎随机流；默认 1920×1080、scale 0.67、4 帧。范围 241/378/379/393，目标未编码、时钟混用、越界、缺帧或超过 120 秒拒收。阶段仅归因，收据在 `.local/validation/short-bench/`。

`npm run bench -- compare --left a.json --right b.json` 仅复算两份独立普通腿的原始时间与同条件身份，不测图像。`npm run bench -- abba --variable ssr --frames 2` 可查 ssr/ao/gi 单开关消费（必须有对应原生段）；每步等 GPU，复用同页后历史与随机代不保证相同。MEASURED 只表示拿到观测，不能签吞吐、画质或净胜。K13 的独立 `composite-taps` GPU oracle 查蓝色标和降水顺序。

**R0.04c 参考成本**：compare-renderers、parity、component-ledger、dynamic-t1、video-parity 与 run 默认只读已有 T1；缺项须明确授权后加 `--build-references`，不能把 `--reference` 当作生成授权。EEVEE 和缺失的局部光分解也不会隐式生成。仅 bench doctor/affected 保证 CPU 预检，采集与指标复算仍可能使用 GPU。原始 A 绑定源文件和外部依赖，规范 B 绑定转换后输入和相机/种子；生产 C 与冻结 D 分键，D 按逐帧大小及哈希查验，不能用旧的无指纹 t2-meta。显示变换单独分键，不因只改 Look 重烘线性真值。

**R0.04 输入收据**：集成采集以 renderScale 请求实际网格，不再用 quality 名称代替比例。每个姿态及轨迹帧绑定提交视图序号、相机、配置与曝光，输出目录 0.67 / 1 保留原命名，其余比例独立保存。首个比例产生共享 Cycles 任务。批处理固定为 integrated-fast，不用于独立真值；旧文件只有身份与输出哈希匹配才跳过。正式比较按每粒种子读取 Cycles 的 meta.json，核对网格、反弹、去噪、焦散与自适应。曝光响应对比和跨比例显示域统一另见 R0.05。

`npm run bench -- doctor` 和 `npm run bench -- affected --files engine/src/render/gi/GiRenderer.ts` 是 CPU 元数据预检。后者也支持 `--base <rev>`，默认读取工作树变更。复用示例注册、ReleaseLocator、pg 配置和产品域。检查根、启动索引、locator hash、分片大小与页面；不扫全盘、不哈希完整 payload、不启动浏览器或烘焙。退出 0 仅表示选定的文件与归属检查就绪，4 表示有缺口；另看 comparisonGaps、runtime 和 references，均不签发产品结论。oneLinearRgbF32FrameBytes 是一张 RGB float32 逻辑字节数，不是整个实验的落盘量。

本页是工具使用说明，不授予施工或发布资格。先读 [MASTER](../../docs/MASTER.md)、[机器计划](../../docs/core-reset/plan.json) 与 [验证合同](../../docs/VALIDATION.md)。产品判定由当前 Core Reset 合同决定；旧性能账本仅为历史原件，旧脚本原始退出码必须保留。

旗舰场景另报 conversion，按 scene-info 与发布根核对导出计数、采样裁剪、材质替代、源画幅和 active camera。独立基线位置为 `.local/validation/references/<scene>/original/source-snapshot.json`，协议 eengine-source-snapshot-v1，包含 sourceHash、exporterHash 与冻结 identity。不能用当前结果自动生成基线。缺基线标 UNVERIFIED，MATCH 也仅代表导出元数据一致，不证明几何、颜色或源节点已复现。

**R0.02 覆盖裁决**：`npm run diag:plan -- --files engine/src/render/gi/GiRenderer.ts` 输出旧诊断选择和另外的 product 清单。旧 `diag:full` 仍只执行原四个 runner 用例，不签发产品结论；独立 parity 需要单独收据，不自动启动 Blender。未知归属必须先 review。

`npm run diag:product` 只列当前完整需求与源码身份；无收据退出 4。`npm run diag:product -- --receipt <file>` 保留 `eengine-product-coverage-v1` 的 identity/items；每项的 `evidenceId` 是仓库内证据索引路径，`evidenceHash` 是该文件 SHA-256，原始 status/decision 只作交叉核对。没有摘要的旧 ID 显式返回 UNCOVERED，需要补原件，不能沿用旧 PASS。

索引协议为 `eengine-product-evidence-v1`，结构为 `{ protocol, identity, records: [{ id, original: { path, sha256 }, results?: [子记录ID] }] }`。同一原件可以覆盖多个 item，但每项都核对子记录。支持原生 `eengine-diagnostics-ledger-v1` 和 parity 生产者的 `eengine-diagnostics-parity-evidence-v1`：按当前用例、阈值、工具摘要重放 metrics 和完整请求集合，核对原始报告及必需附件。事件另核对原件声明的全部 frame、scene、pose、producer/consumer；源内的失败子记录不能通过 selector 隐藏。

`compare-renderers.mjs` 在采集前生成 receipt；`parity.mjs` 在 `product-source.json` 中绑定实际 `summary.json / metrics.json / gate.json` 的摘要。复算旧 metrics 时不会重签当前源码身份；缺 capture receipt 只记录 product 缺证。旧 raw-only ledger 保持 PENDING。尚无受支持原件适配器的 scene/capability 等项返回 UNCOVERED，158 项 required 集合不缩减；CPU 单项或多事件夹具不签全产品和画质通过。

G-SR1 的旧绝对分数只保留诊断意义；两路压力区域缺测、能力/尾帧未测、配对身份缺失均不得用其他域补齐。设备名只展示，预算由调用方显式声明。快照与锐化单列，缺同帧聚合时不可据独立分位数推断总时。

| 流程 | 回答什么 | 入口 |
| --- | --- | --- |
| **Cycles 观感对标** | 同场景、同相机、同显示变换下，引擎画面离 Cycles 有多远（感知分数 + 现象打分 + 目视） | `node tools/diagnostics/parity.mjs` |
| **光照分项与材质** | 五主项记账、部分漫射与镜面拆分、材质分层和 Cycles 侧额外子项，覆盖限制见 §4 | `node tools/diagnostics/component-ledger.mjs` |
| **动态视频与 Native TSR** | 生产与 T2 回放的 ColorVideoVDP 视频 JOD、运动重投影闪烁和动态清晰度；Cycles 锚帧另计 | `node tools/diagnostics/video-parity.mjs`（§5） |
| **硬件 Roofline & ABBA 自动门禁** | `K-CAL0` 实测 GPU 带宽/算力天花板（`k-cal0.mjs`）+ 逐 Scope 物理下限 $T_{\text{floor}}$、极限效率 $\eta$、P2 动态长尾、P4 关闭态 `0 Pass / 0 B`、四腿 ABBA | `node tools/diagnostics/k-cal0.mjs` · `node tools/diagnostics/roofline-ledger.mjs`（§7） |
| **单开关 A/B 消费探针（反死路 Pass）** | 16 帧周期对齐 + A1/A2/B 实测零底噪校准 + 8×8 相干块检测，拦死写入无人消费的幽灵 Pass（返回 `INVALID` 退出码 2） | `node tools/diagnostics/liveness-check.mjs` |
| **60 FPS 并发动态 Cycles 序列** | 移动相机 + 移动刚体 + 绕轨点光并发 60 FPS 逐帧纯原生 Cycles 真值（`--event combined-camera-box-light`）+ `G-6` 抓帧 + 1 帧偏移负控 | `node tools/diagnostics/dynamic-t1.mjs` |
| **参与介质 / 体积光雾解析真值** | 非网格效果（体积雾、丁达尔光束、大气单次散射、湿滑表面 PBR 映射）的双精度 T0 解析/数值真值与 Cycles 3D 密度场导出 | `tools/diagnostics/oracles/t0-analytic-volume.mjs`（§6） |
| **快检（V1）** | 单机位按假设选择分项、收敛、缓存或计时，按根规则限制范围 | `node tools/diagnostics/quick/run.mjs <check>`（§4.2） |
| **A3 参考与成本** | T1 双种子噪声（`parity.mjs --seed N` 后用 `t1-seed-noise.mjs`）、T2 资格（`t2-check.mjs`）、固定相机单刚体动态 T1（`dynamic-t1.mjs`）、动态覆盖矩阵（`dynamic-coverage.json`）。`roofline-ledger.mjs` 的 ABBA 默认每次采 32 帧并连采（`--captures`），`netWin` 必须有同机相同两臂标定 | 见计划 V2 §2.8 |
| **A2 采集 L1** | 速度对解析投影（`velocity-check.mjs`）、写域捕获与 tap 负控（`capture-check.mjs`）、分项 RGB 闭合与缺证表（`terms-check.mjs`）、Capture 关闭态 WGSL 与分配对照（`wgsl-identity.mjs`）。各约 30–60 秒，单浏览器、整机 GPU 锁 | 见计划 V2 §2.7。`pre_taa_hdr` 需先 `visual.set_capture_taps {taps:["taa.input"]}`，否则明确不可用；`velocity` 为当前减上一帧、未抖动，w 为路径码 |
| 缺陷诊断（gi-lab） | T0–T3、检测器与归因。`--render-scale` 改内部尺寸，实际超分走 Native TSR | `node tools/diagnostics/run.mjs <case-id>`、`npm run diag:*` |

[MASTER.md](../../docs/MASTER.md) · [M0 真值标尺](../../docs/modules/M0-truth-and-roofline.md) · [验证入口](../../docs/VALIDATION.md) · [2026-12-10 Cycles 观感对标基线](../../docs/reports/2026-12-10-cycles-parity-baseline/README.md)

---

## 1. Cycles 观感对标

### 1.1 一条命令

```
node tools/diagnostics/parity.mjs --check                       # 预检依赖，含 Python 包与 CUDA 可用性探测
node tools/diagnostics/parity.mjs                               # pg-lighting-parity 全部机位：渲染 + 打分 + 门禁
node tools/diagnostics/parity.mjs --poses hall,floor            # 只跑部分机位
node tools/diagnostics/parity.mjs --reference                   # Cycles 1024 spp、不降噪的参考档
node tools/diagnostics/parity.mjs --metrics-only .local/diagnostics/compare-<时间> --scorecard <打分卡.json>
node tools/diagnostics/parity.mjs --case <另一个用例>             # 换场景（见 §1.4）
```

退出码按 `verdict.mjs` 合同：`0` PASS，`1` FAIL，`2` INVALID，`3` 运行错误，`4` UNCOVERED / PENDING（缺工具链宿主或未完成前置校准）。`--check` 调用 `preflight({fix:false})`，其余模式缺少 `engine/.test-dist` 或光源标定时会自动补做。`ab.html` 交互对比页与可选人工打分卡保留供随时检视；人工打分卡可选；缺必需现象证据与缺人工签字是两件事。判定集合取 `--poses`，否则取 `compare-renderers.mjs` 记在 `summary.json` 的 `requested`；出错位姿由 `compare-metrics.py` 记入 `metrics.json` 的 `invalid`，缺失、重复或意外位姿都不能被丢弃。

流程（`parity.mjs` 串起三个脚本）：

1. **`compare-renderers.mjs`**，分两阶段：
   - 浏览器阶段：打开页面（`?ecp=1&paused=1`），对每个机位静止收敛后抓线性 HDR、深度、屏幕截图、显示状态，导出场景（几何 + 材质 + 纹理 + 灯光），烘焙物理天空；
   - 关闭浏览器后的 Blender 阶段：逐个机位渲 Cycles（T1 缓存）、Cycles 物理玻璃版（用例声明时）、EEVEE。两阶段是为了内存：1080p 页面和 1080p Cycles 同时驻留时，Blender 在本机分配失败。
2. **`compare-metrics.py`**：三张图都经过**引擎自己的显示变换**（`lib/engine-display.mjs`）后，对 Cycles 算 FLIP（LDR）、ColorVideoVDP JOD（CUDA）与 FLIP 热图，做显示变换自检，生成 `ab.html` 与 `metrics.json`。
3. **门禁**：按用例 `thresholds.json` 的 `parity` 段逐机位判定，写 `gate.json`。

产物：`.local/diagnostics/compare-<时间>/<机位>/`（`engine|eevee|cycles|cycles_glass.png/.jpg`、`engine_display.png`、`flip_*.jpg`、`*.f32` 线性数据、`display.json`、`export-warnings.json`）与目录根的 `summary.json`、`metrics.json`、`gate.json`、`ab.html`。需要留存时复制到 `docs/reports/<日期>-<主题>/`（规则见 [docs/README](../../docs/README.md)「文档规则」）。

### 1.2 现有 parity 比较器的诊断参考（非产品总门）

| 项 | 门槛 | 说明 |
| --- | --- | --- |
| 每个机位 JOD（ColorVideoVDP） | 读取对应 case 的 jodMin | 静态、动态、显示条件和参考域分开，不能以此单判 |
| FLIP 均值与中位数（LDR，显示后图像） | **≤ 0.05** | 两者同时达标 |
| FLIP < 0.1 的像素占比 | **≥ 90%** | |
| 显示变换自检 & 单开关消费自检 | 通过 | 不通过时分数无效 |
| 交互 A/B 页与现象打分卡 | 可选保留 | `ab.html` 与靶场交互页完整保留供用户随时检视，不作为阻塞通关的前置人工签认门禁 |

现有数值在 `validation/labs/proving-ground/pg-lighting-parity/thresholds.json` 的 `parity` 段及比较器默认项。不得下调或吞掉旧结果。

**R0.01 双层收据**：`gate.json`、场景 ledger 的 `evidence` 和汇总 `gate-done` 分列 `raw.status/exitCode` 与 `decision.protocol/status/issues`（`eengine-product-decision-v1`）。原 CLI 返回码、旧 pass/verdict 仍是原始诊断，不是产品放行。仅全图 JOD、FLIP 均值/中位数/覆盖率越界时保留原 FAIL，产品待审 PENDING；硬错、无效、缺项和运行错误分别留证。诊断层只有原始 PASS、没有产品证据时仍为 PENDING。父进程先从用例和请求锁定每个姿态的实际/稳定帧 ID，再复算子收据；错版或不一致不签发。

视觉对照从 `summary.json` 的每个姿态读取 `phenomena: { protocol: "eengine-phenomena-v1", poseId, items }`，items 使用 `lib/phenomena.mjs` 的 14 个键及判定格式，按实际观测填报。缺该字段为 UNCOVERED，空表或错姿态为 INVALID；人工 --scorecard 不能补成自动证据。尚未产出这类数据的采集器不会自动得到产品 PASS；本卡不实现检测器、全栈选例或 CI 放行。

### 1.3 参考图本身的误差

迭代档主图上限 128 spp，启用 OIDN。`--reference` 使用 `T1_JUDGE`，主图 1024 spp、太阳 64 spp、焦散开、Filter Glossy 0，关闭降噪和自适应采样。`--metrics-only` 复用原采集档位。提交判定前核对 `summary.json` 的请求及 `cycles.options`、缓存 `meta.json` 的实际设置和 `gate.json`。纯净 Cycles 校准与多子样本自噪声升级归 [M0 真值标尺](../../docs/modules/M0-truth-and-roofline.md)。

**多子样本参考噪声与反弹截断检验操作顺序。** 下列为独立命令。实机串行，先检查首帧和退出再安排重渲。`--ready-only` 只走浏览器至所选机位产生有效帧，清理会话并释放锁后输出 `ready-only`。页面未就绪时保留最后阶段及控制台信息，先定位失败。

```text
node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity --poses hall --ready-only
node tools/diagnostics/parity.mjs --poses hall,floor --cold-poses --reference --seed 0 --no-glass
node tools/diagnostics/parity.mjs --poses hall,floor --cold-poses --reference --seed 1 --no-glass
node tools/diagnostics/t1-seed-noise.mjs <seed0目录> <seed1目录> --out .local/validation/r0b-t1-seed-noise.json
python tools/diagnostics/t1-judge-floor.py <seed0目录> <seed1目录> --thresholds validation/labs/proving-ground/pg-lighting-parity/thresholds.json --out .local/validation/r0b-q14-judge-floor.json
node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity --poses hall --cold-poses --reference --seed 0 --max-bounces 10 --lobe-bounces 8,8,10 --no-glass
node tools/diagnostics/t1-variant-delta.mjs <seed0目录> <加深目录> --axis all-lobes --noise .local/validation/r0b-t1-seed-noise.json
```

`parity` 返回 1 可能是有效画质失败，先检查两次采集是否完整；`--no-glass` 跳过仅作差距旁证的 `cycles_glass.png` 额外重渲。`t1-seed-noise` 对照同场景、同相机、同质量、不同种子，校验实际读取的线性 RGB 主图与清单；`t1-judge-floor.py` 在相同引擎显示变换与观看几何下计算双种子参考互评（`seedPair`）的 FLIP / JOD 地板，直接判定当前 spp 下的门禁可分辨性（`gateResolvable`）。反弹截断检验默认总上限 8、漫射/光泽/透射 6/6/8：先在固定 `--seed 0` 下用 `--max-bounces 10 --lobe-bounces 8,8,10` 一次合并抬高筛查（`t1-variant-delta.mjs --axis all-lobes`），落在双种子自噪声地板内即证毕；若超出地板再拆单变量（`--axis diffuse|glossy|transmission`），并先核实场景实际存在被测光路。`--no-caustics` 单独跑焦散分解（`--axis caustics`）。变体与主参考比较时必须固定 seed，双种子工具仅用于估算参考噪声。

### 1.4 接入一个新场景

1. **页面自动化接口**（照 `examples/modules/lighting-parity/main.ts`）：`window.<hook>` 上提供
   - `report()` → `{ ready, failure, gpuErrors, ... }`
   - `setCamera(position, target, cut)`、`views`（命名机位 `{ position, target }`）
   - `frames(count, dt)`：只在 `?paused` 下单步渲染
   - 可选：`setLightPreset(name)`、`setDynamics(patch)`、`setMotion(mode)`、`setSun(elevDeg, azimDeg)`
   - 页面必须用**固定曝光**（`?exposure=fixed`）：引擎显示变换在 CPU 上复现，GPU 自动曝光无法复现。
2. **程序化纹理登记**：`Renderer.prepare` 会把运行时纹理重编码成 cooked `ImageTextureSource`，导出器读不到原始纹素。页面在 prepare 前把原始 `Texture` 按 `label` 放进 `globalThis.__EENGINE_T1_TEXTURE_SOURCES__`（`Map<label, Texture>`），label 必须唯一。
3. **注册适配器**：`browser/adapters.mjs` 中 `makeHookAdapter("<adapter-id>", "<hook>", "/modules/<page>/index.html")`，加入 `ADAPTERS`。
4. **用例**：`validation/labs/proving-ground/<case-id>/pg.case.json`（照 `pg-lighting-parity`）：`adapter`、`page`、`query`（含 `exposure: fixed`）、`viewport: [1920, 1080]`、`poses`，以及 `compare` 段：
   - `poses`：要对比的机位；`sky: true`：烘焙引擎物理天空给 Cycles；
   - `lighting` / `dynamicsOff`：对比前切换的光照预设与关闭的动态（`null` = 不切换）；
   - `glass`：额外渲一张 Cycles 物理玻璃版的材质名列表（只作差距证据）。
   `thresholds.json` 复制 `pg-lighting-parity` 的 `parity` 段。
5. 先选 `--poses <一个机位>` 核对导出警告、天空单位和显示自检，再按模块范围选对照。全量只在用户明确要求时运行。

### 1.5 导出器能映射什么（协议 `eengine-t1-scene-v2`）

| 支持 | 不支持（遇到时如何表现） |
| --- | --- |
| 世界空间三角形、法线、`uv0` | 第二套 UV（`uv_set ≠ 0`：警告，按 uv0 导出） |
| StandardMaterial：基础色、粗糙度、金属度、IOR、高光强度 / 颜色、自发光、清漆（含粗糙度、法线）、法线强度、unlit | 自定义 Appearance Graph（警告，按因子 + 标准贴图导出）；薄片透射 / 次表面（`translucency_*`，忽略） |
| 贴图：基础色、法线、ORM、自发光、高光、高光颜色、清漆三张；KHR UV 变换；repeat / clamp / mirror | cooked 资产纹理（`ImageTextureSource`，未登记原始纹素时**拒绝渲染**） |
| alpha 混合（Transparent）、alpha 测试 | 物理折射（引擎本身不支持；`compare.glass` 只渲 Cycles 差距证据）；ORM 的遮蔽通道（引擎只用于间接光，Cycles 无对应，示例统一为 1） |
| 点光、聚光（smoothstep 半影精确对应）、面光（单 / 双面）、平行光、太阳（0.53°）| 引擎灯光的 `distance` 窗口衰减（Cycles 无；场景内衰减 < 0.98 时警告） |
| 物理天空（引擎同一份 Hillaire LUT 烘焙）、authored 常量环境 | 雾、体积云、降水、天气；月光 / 夜间气辉以外的天空动态 |
| 静止收敛帧 | 运动、时域（交给 `run.mjs` 的 T2） |

单位：灯光按标定（`calibrate.py`）换算，任何一类偏差 > 1% 时导出器拒绝渲染；太阳用引擎实际照明的**地面辐照度**（快照里是大气层顶值）。

### 1.6 读结果

- 先看自检：`summary.json` 的 `skyCheck.medianEngineOverCycles`（天空单位，≈ 1）、`metrics.json` 的 `displaySelfCheck.pass`、`export-warnings.json`。任一异常时分数不可信。
- `ab.html`（用浏览器打开）：空格 A/B 互换，`1–6` 切换 B 图，双击或 Alt 拖动分割线，滚轮放大、拖动平移；下方是指标表与可编辑的现象打分卡（存浏览器本地，「导出打分卡 JSON」后作为 `--scorecard` 输入）。
- 线性 / 显示亮度比是全画面平均，只作参考，偏亮偏暗会互相抵消。
- **阶段分离**：`physical_composite` 在 Separate 后、边缘 RCAS/降水/闪电/镜头前；`post_translucency_hdr` 是 `present.input`，不是最终 sRGB。compare-renderers 物理量读前者，显示自检读后者，对照 PNG 为实屏截图。缺任一 tap、错视图/网格/曝光均拒绝；仅在打开时增加诊断复制，不作吞吐证据。

---

## 2. 新电脑 / 新会话的环境准备

以下都**不在 git 里**，`parity.mjs --check` 会逐项检查：

| 项 | 做法 |
| --- | --- |
| Node | 与仓库其余工具相同版本（本机 24.x） |
| 依赖 | `npm --prefix examples install`、`npm --prefix validation install`（vite、playwright-core） |
| Chrome | 默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`，其他位置设 `EENGINE_CHROME` |
| Blender 5.3 | 安装后写入 `.local/tools/toolchain-manifest.json` 的 `blender.exe`，`ready: true` |
| Python 3.12 + 指标包 | `pip install --target <repo>/.local/tools/render-audit-site flip-evaluator cvvdp opencv-python numpy` 与对应 CUDA 版 `torch`（`--index-url https://download.pytorch.org/whl/cu128`）；路径写入 manifest 的 `pythonAudit.exe` / `sitePackages`，`ready: true`。没有 CUDA 时 JOD 退回 CPU（慢） |
| manifest | 模板：[`toolchain-manifest.example.json`](toolchain-manifest.example.json)，复制到 `.local/tools/toolchain-manifest.json` |
| 引擎编译产物 | `npm --prefix engine run build:test`（显示变换调用编译后的 `DisplayColorGrading`；缺失时 `parity.mjs` 自动补） |
| 光源标定 | 每台机器 / Blender 版本一次：`blender -b --factory-startup --python tools/diagnostics/oracles/t1-cycles/calibrate.py -- --out .local/diagnostics/t1-calibration.json`（缺失时自动补） |

新会话从 [MASTER.md](../../docs/MASTER.md) 恢复当前唯一获授权的生产产品，按需查对应报告和 `.local/diagnostics/` 的原始数据。

## 3. 已知坑

- **GPU 串行**：使用 `acquireGpuLock` 的工作树在同一用户下默认共用 `~/.eengine/gpu-lock.json`。检查 `EENGINE_GPU_LOCK` 最终解析路径一致。`parity` 的 CUDA 预检、可能的 Blender 标定和 Python 评分位于对照子进程持锁区间之外，须纳入同一串行窗口。
- **内存**：不要在对比运行时开着 1080p 的引擎页面或别的 Blender。
- **非 ASCII 路径**：仓库在 `EEngine - 副本` 下，OpenCV 的 `imread` / `imwrite` 打不开，脚本已改用 `imdecode` / `imencode`；新写 Python 脚本时照此处理。
- **自动曝光**：对比页面必须固定曝光，否则 `engine-display.mjs` 直接报错。
- **共面面片**：程序化场景里两个盒子相交时，不要让可见面落在同一平面上（会 z-fighting，引擎里表现为锯齿撕裂，Cycles 里表现为噪点）。让一侧的端面埋进另一个盒子内部。
- **T1 缓存**：`.local/diagnostics/oracle-cache/t1/<场景哈希>/<相机哈希>/`，主键含场景、几何、纹理、天空、`render.py`、标定比例、相机与质量参数。另核对 Blender 版本、采样种子、独立 `render_components.py` 与局部光阶段设置；只命中 `meta.json` 不能证明这些条件一致。
- **`pre_taa_hdr`**：A2 后从 `taa.input` 图内副本读取，先武装 tap，再渲染并核对提交序号。旧 transient 引用的历史读数作废。

---

## 4. 光照分项对账与快检（光照架构 M0，2026-12-10）

快检、阶段收口和发布范围见 [现役公共验证合同](../../docs/VALIDATION.md)。本页工具不能自动升级为整机资格。

### 4.1 分项对账 `component-ledger.mjs`

```
node tools/diagnostics/component-ledger.mjs [--poses hall,floor] [--pose-settle 2400] [--frames 1] [--engine-only] [--fast-reset | --cold-poses | --shared-page]
```

- **内部一致性**：ECP `visual.set_lighting_terms` 启用 Capture 写出五主项 `emit / sun / local / diffInd / specInd` 和 `term_total`。按共同像素域检查总和。筛选时排除了部分透明、轮廓和未归属像素，局部结构仍需另查。关闭 Capture 后核对正常生产图和着色器。
- **子项限制**：`component-ledger.mjs:203/211` 请求独立太阳、局部、环境、间接与介质/透射通道；`component-ledger.py:194–207` 优先读取局部 RGB 与四个间接子项，缺独立局部高光时不再差分推断。`:300–305` 四个间接项按实际输入判定，只有 `transDirect / transIndirect` 仍固定为 `None`。不能从 `local_direct_out.a` 推断整条分项路径无数据；按生产变体查 writer、帧身份和有效像素，清漆为可重叠标签。
- **参考与复位**：`component-ledger.mjs` 用默认 `renderT1` 设置，`render_components.py` 另渲局部光。该链与静态 `parity --reference` 的质量设置不同。`--fast-reset` 默认请求页内复位，用 `--cold-poses` 和 A→B→A 的逐 owner 有效位验证隔离；`--shared-page` 仅用于污染对照。保留失败位姿，核对请求目录与报告实际条目。
- 每机位输出 `engine.summary.json`：主项与子项均值、`closure`（Σ 项 / `term_total`，应在 1 ± 0.001 内）、`signals` 与 `observedCounts`（按真实写入者记录覆盖，缺项为未观测，不用总量减漫射虚构高光）、`drift`（在同一 `attributed` 延迟像素掩码上计算的抓取帧 / 240 帧前亮度比，消除天空像素稀释）。
- `--engine-only`：只抓引擎、不渲 Cycles、不出报告。

### 4.2 快检 `quick/run.mjs`

固定 `pg-lighting-parity`、1080p、暂停页面、每次新页面、JSON 行输出（`--out file.json` 另存）。都持有 GPU 锁，不碰 Cycles。

| 检查 | 看什么 | 常用参数 |
| --- | --- | --- |
| `terms` | 单机位一帧分项 + 闭合（即 `component-ledger --engine-only`） | `--poses hall --settle 2400` |
| `converge` | GI 收敛曲线：每 `--every` 帧的 `term_diff_ind` / `term_total` 均值，末尾给出到 90 / 95 / 99 % 的帧数 | `--pose atrium --frames 2400 --every 60` |
| `cells` | GI 表面缓存：容量、占用、new / pending / ready / void、宽诞生；`--box` 给出盒内按法线轴分组的 eInd / 太阳可见度 / 反照率 | `--pose hall --settle 1200 [--box x0,y0,z0,x1,y1,z1]` |
| `timing` | 静止收敛后逐 scope GPU 耗时（24 帧，热身 8 帧） | `--poses hall,corridor --settle 300` |
| `motion` | 6 段平滑移动 + 甩镜时的整帧 / GI scope 耗时，每段后的缓存占用 | `--settle 600` |

通用参数：`--override id[,id]` 整次运行打开 Capture-only 开关（A/B 一个模块改动）；`--query gi=0` 等页面参数。

### 4.3 改画面的改动要带开关

单开关对应一个假设；可使用独立 Lab、历史提交或诊断专用 `revert.*`。验证真实消费后删除旧生产分支；不可长期保留双 owner。对等价优化用有源负控证明读取，不能强求正常输出非零差。

---

## 5. Native TAA / TSR 与 T2 视频比较（`video-parity.mjs`）

用同轨迹的双遍回放研究运动中的 GI 滞后、拖影、闪烁和去遮挡。60 FPS 是回放与评分时钟，逐帧采集的墙钟时间另计。

```
node tools/diagnostics/video-parity.mjs --case pg-seed-gi-lab --poses t1-specular-floor,t1-cornell --frames 36 --fps 60 --render-scale 0.67 --dynamics all --t2-samples 24
node tools/diagnostics/video-parity.mjs --metrics-only .local/diagnostics/video-<时间>
```

1. 第一遍按实际比例运行原生 TAA 或 Native TSR，抓取 `linear_hdr`、深度和无抖动速度，按 `prev = cur − v` 重投影。刚体、WPO、天空等分支的证据范围见动态覆盖矩阵。
2. 第二遍回到原生 1.0x，由 `settleT2` 验稳定，冻结时刻后默认累积 24 帧 `pre_taa_hdr`，核对 tap 提交序号。二次到访仍需独立冷起。`--cycles-every N` 可额外导出锚帧。
3. `video-metrics.py` 以 `FHWC` 将生产与 T2 序列送入 ColorVideoVDP，输出 `video-ab.html`。锚帧另算 `cyclesFlipMean`。`dynamic-t1.mjs` 独立验证固定相机单刚体的逐帧 Cycles 对照。移动相机、天气和独立透明后的最终显示按 Runbook 时域与全栈任务复验。

---

## 6. 体积与天气的解析参考和导出边界

`oracles/t0-analytic-volume.mjs` 提供以下能力。

- **T0**：`analyticUniformVolumeBeam` 提供均匀介质闭式解。`integrateVolumeRay` / `analyticVolumeImage` 做双精度步进，遮挡边界仍有离散误差，需单独核对收敛。
- **T1 前置数据**：`exportVolumeGridForCycles` 生成密度网格和 `volume.json`；`effectiveWetSurfaceMaterial` 提供参数近似。现有 Cycles `render.py` 尚未消费该网格，湿润映射也与生产 WGSL 不同。体积、湿润和积雪的独立物理对照待补。


---

## 7. 硬件 Roofline（$T_{\text{floor}} / \eta$）、`0 Pass / 0 B` 与四腿 ABBA 自动门禁（`roofline-ledger.mjs`）

以下是旧脚本的原始诊断，不完整实现[测量规约](../../docs/performance/README.md)，不能直接签发产品结论。`revert.comp-single-ao` 还影响 RendererCore、FrameProgramLowering 和 NativeSurface 多处，只演示语法，不是归因单变量。旧退出码（`0 = PASS`，`1 = FAIL`，`2 = INVALID`）：

```
node tools/diagnostics/roofline-ledger.mjs audit --poses hall,atrium [--render-scale 0.67] [--motion] [--max-live-passes 20]
node tools/diagnostics/roofline-ledger.mjs zero-tax --features ao,sssr,gi,bloom
node tools/diagnostics/roofline-ledger.mjs abba --a-override revert.comp-single-ao --pose hall --frames 32 --captures 3
node tools/diagnostics/roofline-ledger.mjs offline <capture.json> --gpu <verified-profile>
```

- **P1**：SSSR 184 为 Trace，185 为 Denoise。241 对应融合探针，核对实际分辨率、射线数及棋盘格。在线只取 renderer 的设备快照；--gpu 仅限离线算例。K-CAL0 用版本化设备键，四个核在下次覆盖前分别留 16 B，窗口结束统一读回。对照维度为时间 ms、吞吐 GB/s 或 Gop/s 乘 10⁶，TFLOPS 乘 10⁹；以记录时长和吞吐末位的半单位核验舍入区间。缺时钟、适配器身份、时间戳或核版本不复用。未校准的纹理率不补数；部分下界不签发效率。
- **P2**：核对实际采集窗口、缺失帧、频率和在途状态。逐帧等待的受控回放不代表正常队列下的长尾。
- **P4**：`zero-tax` 在切换后推进八帧再读图和内存。`audit_memory` 的 `topOwners` 只含前 20 项。正式关闭态要查最后使用 fence 与全部专属资源、调度和读回。
- **ABBA**：A1 → B1 → B2 → A2。按 `roofline-ledger.mjs:68–71` 检查实际解析值与样本数；回归状态不等于净胜。核对同臂标定、逐段计时证据、真实消费和同条件图像。
