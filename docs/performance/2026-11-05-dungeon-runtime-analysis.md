---
state: history
verifies:
  files:
    - validation/tools/dungeon-runtime-analysis.mjs
    - validation/tools/analyze-dungeon-runtime.mjs
    - examples/integrated/dungeon-warkarma-texture-compression/main.ts
    - examples/shared/frame-pacing.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/shaders/sssr_prefilter.ts
    - engine/src/shaders/sssr_reproject.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/gpu/VirtualTextureResidency.ts
---

# 完整 Dungeon 运行性能分析与可评审优化方案

日期：2026-11-04 夜间至 2026-11-05，Asia/Hong_Kong。源码快照：`3e1a83f3649ce018934b8f73d83bb2048e290cd8`。

这是完整 Dungeon + playground 的实机诊断及方案评估。生产渲染源码没有修改，没有提交或推送。新增两个诊断脚本；临时预算、shader 专门化和计数实验只作用于各自的一次性浏览器上下文。下文 **实测 / 源码推导 / 待验证** 严格分开；本报告不授予正式性能、画质或跨设备资格。

## 1. 结论与实施优先级

**主基线受 GPU 像素工作和帧间完成等待共同限制。** 默认静止、1080p、GI 关闭，3 轮无 GPU 计时窗口共提交 345 帧，吞吐 **19.15 FPS**；独立计时窗口 384 个有效 GPU 样本，整命令 GPU P50/P95/P99 为 **42.78 / 44.19 / 45.62 ms**。同步成功提交 render 调用 P50 约 **3.27 ms**。rAF 约 72 Hz，GPU 帧成本已经超出显示预算，不是 FPS 被刷新率封顶。

最值得推进的三个方向如下。第一项是跨 FrameGraph/命令/allocator 的架构工作；第三项是效果内核和数据流的较大重构，不只调整几个参数。

| 优先级 | 方案                                                 | 已有证据                                                           | 合理收益范围与边界                                                                                  |
| ------ | ---------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 1      | 同一 GPU queue 的瞬态复用、在途计账与 CPU 准备解耦   | 仅临时扩大预算，19.30–19.82 → 23.48 FPS；GPU 单帧基本不变          | 目标整帧吞吐约 **+15–22%**；直接扩大预算多约 216 MiB，且完成观察延迟升高，不能直接当最终方案        |
| 2      | VSM 按 `point / stable-pcf / soft-pcss` 有限专门编译 | stable-PCF 固定分支，GPU 42.53 → 39.60 ms；Surface 10.05 → 7.14 ms | 约 **2.5–3.2 ms GPU**、原调度约 **+5–9% FPS**；保留算法，但数值/画质等价尚待验收                    |
| 3      | SSSR 降噪阶段的 guide/历史获取、halo 与工作域重构    | SSSR 约 34.4% GPU；prefilter、reproject、resolve 合计约 10 ms      | 未验证规划范围 **2–5 ms GPU 净收益**，约 **+4–11% 原调度 FPS**；需要最小 GPU 成本实验，不能承诺兑现 |

另一个应独立启动的方向是 **VT 流入批处理**：近景窗口逻辑 decoded 输入上传 818 MiB，最终页 copy 仅 7.30 MiB。它主要影响首次近景/流入的长尾，稳态零流入时收益接近零。

目前没有证据支持同质量翻倍。将上述前三项共同放入时间模型，得到约 **26–29 FPS** 的工程探索区间，相对 19.15 FPS 约 **+36–51%**；这是组合推算，尚未跑组合实现，不能把各项百分比相加。更激进的阴影 consumer 拆分若进一步降低 shader 压力，可能继续向约 30 FPS 探索，但现有数据不足以把它写成预算承诺。60 FPS 需要 GPU 从约 43 ms 降至 16.7 ms 以内，约删除 61% 当前 GPU 时间，远超已证实空间。

## 2. 环境、场景与测量可信度

| 项目        | 实际条件                                                                                                                                                              |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 页面        | `http://localhost:5173/integrated/dungeon-warkarma-texture-compression/index.html?devtools=1`                                                                         |
| 主调度      | 普通 `interactive`；不加 `performanceCapture=1`，避免改变调度和 OrbitControls 生命周期                                                                                |
| GPU         | **NVIDIA GeForce GTX 1650 Ti，4096 MiB**；浏览器 active GPU deviceId=8085，WebGPU 报 NVIDIA/Turing                                                                    |
| 浏览器/驱动 | Chrome **156.0.8078.80**；NVIDIA **581.42**（Windows 32.0.15.8142）                                                                                                   |
| 宿主        | Windows；现有 examples Vite 源码宿主，重启时 Vite 6.4.3；不混入旧 dist                                                                                                |
| 画布        | CSS/output/internal 都为 **1920×1080**，DPR=1、renderScale=1；面板覆盖显示但 canvas 未缩小                                                                            |
| 显示        | OS 报 Intel 显示输出 **72 Hz**，rAF 实测约 13.88 ms；不能据此证明每次提交均呈现                                                                                       |
| 场景        | 86,875 source triangles、842 primitives/meshes、33 materials、24 images；801 shared Geometry Products                                                                 |
| 资产身份    | manifest source SHA256：`c46457ba4427a73d4901eacfc2589ac7267ca4691048720681a6011c85438c00`                                                                            |
| playground  | 固定 seed `0x5741524b`；地面、8 墙、15 方块、15 球、5 级台阶；本快照 groundSize=294.607                                                                               |
| 效果        | VSM stable-PCF；Ultra XeGTAO/3 denoise；Balanced SSSR；FSR3 Native AA+jitter；physical sky+aerial；Bloom 默认关闭；Surfel GI 主基线关闭                               |
| 曝光/灯光   | 固定曝光 5；无 authored local lights；太阳日历 day44/13h/纬35/经0，Sky scale=3；完整 settings 在 raw report                                                           |
| 预算        | 示例 `target-4gb`：API envelope 2 GiB、non-geometry reserve 1408 MiB、geometry cap 512 MiB、metadata 请求128 MiB；这都是合同/上限，不是实际占用                       |
| 能力        | 实际 device 开启 timestamp-query、BC、texture-formats-tier1、subgroups、primitive-index；16 storage buffers/stage，8 storage textures/stage，16 KiB workgroup storage |

生产 tracked 工作树最初干净。每轮记录 `engine/src`、examples 直接依赖及场景源文件 SHA256，结束检查这些源未变；原始 `dirtyPaths` 包含本轮新建诊断脚本。早期 capture 的 metadata `dirty=false` 只适合描述未变的生产快照，不应解释为整个工作树没有新文件；原始外层 report 保留真实状态，脚本后续已修正该 metadata。

所有 GPU 页面串行运行，独立 Chrome profile，不复用用户已有 tab/cache。没有驱动冷缓存隔离，也未锁 GPU 频率。采样跨越约 86–91°C，较晚窗口出现频率下降甚至瞬时 300/405 MHz，`sw_thermal_slowdown=Active`。整适配器利用率/显存包含其他进程，无法证明全部归属本页。**热状态相近的前段窗口支持局部归因；后段记录支持实际长尾观察，不支持精确的开关收益相减。**

有窗口浏览器补测得到无计时 19.82/19.32 FPS，GPU P50 42.25/42.38 ms，与主结果一致。仍没有 compositor/presentation 的可靠独立计数，**presented FPS 不可测**。连续帧存在时间相关性，384 个样本不等于384次独立实验；本轮没有计算统计置信区间，以重复窗口范围和控制条件限定结论。

## 3. 可复现运行与原始结果

脚本：[采样器](../../validation/tools/dungeon-runtime-analysis.mjs)、[分析器](../../validation/tools/analyze-dungeon-runtime.mjs)。复用 `tools/gpu-oracle/browser.mjs`、公开 `rendererDevTools`、已有 GPU query ring 与 command-span，不新造计时框架。仅诊断所需的 API 次数、SSSR 两个 counter 和短 CPU profile 使用独立 probe。

从仓库根目录运行；已经有 5173 宿主时跳过启动。若依赖尚未准备，按仓库现有安装方式准备，以下命令不执行 cook、不替换资源：

```powershell
# 单独终端启动与本轮相同的源代码宿主
Set-Location examples
node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173 --strictPort
```

```powershell
# 仓库根目录；每条完成并关闭 Chrome 后再运行下一条
node validation/tools/dungeon-runtime-analysis.mjs --suite baseline --rounds 3 --frames 128 --window-ms 6000 --warmup 120
node validation/tools/dungeon-runtime-analysis.mjs --suite isolation --rounds 2 --frames 128 --warmup 90 --out .local/validation/dungeon-runtime-2026-11-04/isolation-retry
node validation/tools/dungeon-runtime-analysis.mjs --suite lifecycle --rounds 2 --frames 64 --window-ms 6000 --warmup 90 --audit
node validation/tools/dungeon-runtime-analysis.mjs --suite motion --rounds 2 --frames 128 --window-ms 12000 --warmup 90 --audit
node validation/tools/dungeon-runtime-analysis.mjs --suite profile --rounds 1 --frames 64 --window-ms 10000 --warmup 90 --audit
node validation/tools/dungeon-runtime-analysis.mjs --suite gi --rounds 1 --frames 64 --window-ms 6000 --warmup 60 --audit
node validation/tools/dungeon-runtime-analysis.mjs --suite span --rounds 2 --frames 128 --window-ms 6000 --warmup 120
node validation/tools/dungeon-runtime-analysis.mjs --suite facts --rounds 1 --frames 32 --window-ms 6000 --warmup 90
node validation/tools/dungeon-runtime-analysis.mjs --suite overlap --rounds 1 --frames 64 --window-ms 6000 --warmup 60
node validation/tools/dungeon-runtime-analysis.mjs --suite vsm --rounds 1 --frames 96 --warmup 60
node validation/tools/dungeon-runtime-analysis.mjs --suite pilot --rounds 2 --frames 128 --window-ms 4000 --warmup 120 --vsm-specialize --out .local/validation/dungeon-runtime-2026-11-04/vsm-specialize-repeat
node validation/tools/dungeon-runtime-analysis.mjs --suite pilot --rounds 1 --frames 128 --window-ms 4000 --warmup 120 --out .local/validation/dungeon-runtime-2026-11-04/control-final
node validation/tools/analyze-dungeon-runtime.mjs .local/validation/dungeon-runtime-2026-11-04
```

补充命令：`--suite pilot --rounds 2 --frames 128 --window-ms 6000 --warmup 90 --headed --out .local/validation/dungeon-runtime-2026-11-04/headed`。Native slices E/F/G 分别使用 `--suite pilot --rounds 1 --frames 64 --window-ms 3000 --warmup 60 --native-slice E --out .../slice-E`，将 E 依次替换为 F/G。A 的原失败保留在 `slice-A/`。

原始结果目录：[本机采样根目录](../../.local/validation/dungeon-runtime-2026-11-04/)。它由 `.local` 规则忽略，不提交大 JSON。主要文件：

| 文件/目录                                                          | 内容                                                                       |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `analysis.json` / `pooled.json`                                    | 每窗口统计；从原始样本合并后的分位数，未平均各轮分位数                     |
| `baseline/report.json`                                             | revision、环境、完整 settings、传感器、网络、加载/释放与各窗口索引         |
| `baseline/default-off-{0,1,2}.json`                                | 无 GPU timing 的 FPS、rAF、CPU、资源起止快照                               |
| `baseline/default-gpu-{0,1,2}.capture.json`                        | 384 个主基线帧及完整 scope 原始 timestamps                                 |
| `baseline/interior-*`、`motion/`、`lifecycle/`                     | 近景流入/稳定、路径与停止后、resize/返回                                   |
| `profile/cpu.cpuprofile`、`allocations.json`、`trace.json`         | 重采样开销独立的 CPU/分配/GC 诊断；不能当无 probe 基线                     |
| `facts/sssr-default.json`、`sssr-interior.json`                    | 每视角32帧、每 lobe 的实际 ray/tile counter；额外 copy/map，不用于成本比较 |
| `span/`                                                            | Off / 全 scope / 仅 command-span 的开销对照                                |
| `overlap/`                                                         | 256→512→512→256 MiB 在途预算对照                                           |
| `slice-E/F/G/`、`vsm/`、`vsm-specialize-repeat/`、`control-final/` | 阴影成本隔离与 shader 编译专门化                                           |
| `gi/`                                                              | 完整场景 GI-on 独立运行                                                    |
| `references/`                                                      | 本轮核读的固定 upstream 源文件，非生产依赖或采用声明                       |

不同实验的加载/cache/温控不同。命令可复现控制方式，不能保证相同机器在不同热状态重现完全相同的 P95。

## 4. 测试定义与计时边界

初次等待 `firstUseful`，再等待当前视角 geometry settled、texture-ready、无 VT pending 和 geometry retiring；默认再预热120个成功提交帧。FPS 窗口每轮6秒；GPU capture 每轮128帧，以 finalized/partial 为结束条件，原始窗口通常多包含 capture drain 与1000 ms polling 尾部，**GPU样本数和窗口实际提交数分别报告**。

默认相机 P0：position=`[81.34296696,72.89780418,81.71560356]`，target=`[2.33553057,7.05827385,-0.51794346]`，FOV60°，near=.0117571，far=1175.706。近景 P1：position=`[6,9,12]`、target=`[2.336,7.058,-.518]`；截图验证为地牢墙体/院落的复杂遮挡视角，仍有 playground，不声称是封闭房间内部。

移动以墙钟定义，按每个 rAF 的时间比例 `t∈[0,1]`：绕 target 水平旋转 `sin(2πt)*.65 rad`，距离倍率 `1-.72*sin(πt)^2`，结束回 P0，不触发 camera cut。主窗口6秒×3，独立带 GPU probe 的路径12秒×2。后者128个 GPU 样本仅覆盖路径前部，FPS/CPU覆盖整个12秒，**不冒称 GPU 覆盖整条路径**。停止后立刻6秒观察，再预热90帧并抓稳定窗口。主序列先近景再移动，纹理已经较充足；移动不等于必有新流入。

resize 为1280×720→1920×1080，分别观察立即6秒和90帧后64个GPU样本；“离开再返回”为相机转向 `[2.3,7,-90]→[2.3,7,-180]` 后回 P0，**不是浏览器切后台**。页面始终 visible；没有测后台恢复，不对后台节流作性能承诺。

计时解释：

- **rAF cadence** 是浏览器 callback 时间，不是提交或呈现；本轮无 renderer FPS cap、无按需静止停帧，普通 interaction tick 仍由 rAF 驱动。
- **submitted FPS** 来自真实 frame counter/submit通知，不按 render 返回值计数；无同步提交的调用可能是 admission 拒绝或 async continuation，不能都当“丢帧”。
- **CPU render-call** 是同步调用，包括准备/编码/提交部分，不含全部异步继续工作。只用成功同步提交样本；例子 reset 后另等60稳定帧才记录 CPU，因此样本数小于实际提交数，移动期间可能没有样本。`motion/` 与 `span/` 的独立 render probe补上这个缺口。GI 使用同步scope分段与 async wait分开报告。
- **GPU command-span（scope227）** 为原有 encoder 开头/末尾两个标记间的 GPU timestamp，包含其中的复制、清理和间隙。它不覆盖 span 之前的 queue uploads、标记外 query resolve、浏览器合成或展示；不是 GPU“纯ALU busy”，也不能将 GPU期间的抢占延迟剥离出来。
- **queue completion observation** 是 submit→Promise回调的 host wall，包含队列前缀、浏览器调度等，不当 GPU执行时间。WebGPU 的 content/device/queue timelines 及此 Promise 的语义见[规范](https://www.w3.org/TR/webgpu/#dom-gpuqueue-onsubmittedworkdone)。
- **诊断开销**：主基线 Off 19.15 FPS，完整capture 18.49 FPS，约3.5%吞吐差，CPU P50约3.27→4.37 ms。短对照 full span42.13 ms、仅command-span41.84 ms，细粒度计时也影响GPU。只做开销范围判断，不把它作为可精确扣除的常量。

## 5. 基线、长尾与资源

### 5.1 主基线与不同运行阶段

单位均为ms；每个三元组为P50/P95/P99。GPU与Off是独立窗口，不能逐帧相减。

| 场景                    | 实际提交数/轮数 | submitted FPS | 提交间隔 n；P50/P95/P99  | CPU n；P50/P95/P99  | GPU n；P50/P95/P99      |
| ----------------------- | --------------- | ------------: | ------------------------ | ------------------- | ----------------------- |
| P0静止，Off             | 345/3           |         19.15 | 342；52.01/54.01/57.30   | 165；3.27/4.40/5.10 | 未开启                  |
| P0静止，capture         | 390/3           |         18.49 | 387；53.71/56.43/59.01   | 210；4.37/5.76/6.79 | 384；42.78/44.19/45.62  |
| P1首次流入，Off         | 89/1            |         14.83 | 88；65.03/80.73/102.51   | 无可用稳态CPU样本   | 不合并到稳定GPU         |
| P1已无流入，Off         | 191/2           |         15.90 | 189；59.06/76.86/225.53  | 71；3.13/4.54/5.02  | 未开启                  |
| P1已无流入，capture     | 275/2           |         16.09 | 273；61.97/64.79/67.52   | 155；4.39/6.91/8.73 | 256；51.22/52.58/53.70  |
| 移动6秒×3，Off          | 257/3           |         14.25 | 254；62.91/108.84/198.70 | 例子稳定门控无样本  | 未开启                  |
| 停止后立即6秒×3，Off    | 293/3           |         16.26 | 290；55.80/96.37/201.62  | 105；3.07/4.49/4.58 | 未开启                  |
| 停止后预热90帧，capture | 420/3           |         16.08 | 417；56.90/88.69/207.71  | 240；4.19/5.44/6.86 | 384；46.24/77.75/198.15 |

P1后两轮频率约1185–1275 MHz，P0主要1350 MHz；其耗时差有视角和热状态双重因素。P1第一段capture仍包含VT流入，故未合并到P1稳定GPU表。**只等 geometry settled 不足以证明纹理流入结束。**

主基线 rAF：Off n=1294，13.88/14.16/14.36，最长14.53；capture n=1518，13.88/14.10/14.23。主基线 342 个提交间隔中337个>50ms、0个>100ms，最长62.28；移动254间隔中18个>100ms、最长369.26；立即恢复290间隔中13个>100ms、最长239.28。阈值是描述性分桶，不是新验收门槛。每次提交约跨3.75个72Hz刷新周期，但没有presentation数据，不能据此计“显示丢帧数”。

三轮P0 Off completion-deferred ticks分别457/453/455、publication-deferred增量均0，直接证据指向GPU完成背压。`FrameCoordinator` 无需读取当前帧GPU可见性就能因在途内存推迟下一帧。

独立移动GPU窗口：第1轮GPU128样本50.60/57.87/59.63，12秒实际提交199帧；成功render CPU n=199，4.72/7.38/14.95，最长16.37。第2轮GPU53.14/110.07/192.96，实际提交171帧，CPU n=171，4.60/6.31/8.15。后者多阶段同时伸长，不能把全部尾部归给一个效果。

### 5.2 GPU主要阶段与CPU热点

384帧按拓扑归属汇总。占比采用**同一组样本的mean / command-span mean42.981**，不用中位数之和作整帧中位数。

| GPU阶段                        | P50/P95/P99                  | mean占比 | 解释                                                          |
| ------------------------------ | ---------------------------- | -------: | ------------------------------------------------------------- |
| SSSR完整native scopes          | 14.80/15.09/16.29            |    34.4% | 主要为base降噪和重投影，详见§6                                |
| Surface拓扑阶段                | 10.52/10.99/12.31            |    24.7% | 含约10.04ms NativeSurface和bins；阴影采样嵌在这里             |
| XeGTAO                         | 6.29/6.86/7.75               |    15.0% | Main约4.78ms，3次denoise约1.14ms，其余准备                    |
| FSR3                           | 4.69/5.09/5.91               |    11.1% | Native AA全链；Accumulate约1.79ms                             |
| VSM独立阶段                    | 2.15/2.58/2.77               |     5.3% | receiver demand、allocation、publication等；不含Surface内采样 |
| Visibility + HZB               | 分别.75/.79/.99与.33/.57/.64 |     2.7% | 本场景不是首要GPU热点                                         |
| Temporal classification        | .66/.68/.92                  |     1.6% | 不能再加到FSR3内重复计数                                      |
| Sky/Aerial/Present合计         | 分别约.15/.32/.29 P50        |     1.8% | 有真实成本，优先级较低                                        |
| 未被native scope覆盖的span部分 | 1.48/1.73/1.90               |     3.5% | copy/clear/标记间隙等，未细分                                 |

native scopes每帧求和mean41.466ms，按原始起止求区间并集也是41.466ms；command-span mean42.981ms，差1.515ms。384帧finalization完整，无无效/丢失timestamp。capture auxiliary job/observation可有dropped记录，raw保留；它不代表上述timestamp缺失，也不能因此宣称所有辅助统计完整。

CPU profile另采约23.29秒，混合10秒静止与10秒移动及边界，含probe成本。self sampling主要是 idle18.22s、program2.19s；可归名热点包括 residency feedback143ms、publication `captureFields`111ms、descriptor编码81ms、staged-page枚举79ms。V8抽样的garbage-collector约116ms，不能当独立精确暂停总量。Heap sampling的高项包括Geometry streaming回调约44.8MB、ScenePublication回调27.9MB、captureFields24.7MB、preparePublication23.9MB，属于**统计分配估算，含已回收对象**，不是净heap增长或真实总分配。

GC trace可见主线程MajorGC最长约19.8ms；还包含Worker和嵌套GC事件，不能求和冒称主线程停顿。主基线和上述运行窗口没有>50ms JS long task，初始化则有最长460ms task。**有CPU热路径及GC改善空间，但它们不能解释所有100–300ms GPU span尾部。**

### 5.3 命令数量、资源与流入

Off独立API计数（pilot，59帧）平均每提交：101 compute pass、11 render pass，105 direct+48 indirect=153 dispatch；17 direct-encoded indirect draws、2 direct draws、4 `executeBundles`。bundle内部draw未拦截，故实际draw执行数不可由19推断；间接draw是否零工作也未知。1 encoder/submit、48 buffer copy、2 texture copy、1 texture→buffer copy、62 clear、41 writeBuffer、3 mapAsync、1 onSubmittedWorkDone；每帧约8 bindGroup创建、0 pipeline创建。该诊断wrapper有CPU成本，不混作无probe基线。

已有diagnostic command计数：主基线buffer上传3572B、buffer copy923900B、clear842124B、owner声明readback1808B/帧。**这些是部分logical bytes**，不含全部原生/queue纹理上传，也不是DRAM流量。几何/VT生产反馈readback即使DevTools Off仍存在，不能把全部map算成诊断开销。capture另加timestamp resolve/readback和两个marker passes。

资源accounting默认约**697.8 MiB**，初始峰值约714.2 MiB，经过近景/生命周期最高约773.7 MiB。其中有215.05 MiB fence-pending/retired瞬态，不能当泄漏；CPU拿到completion后能归还。大owner约：SSSR198.3 MiB（不含借用receiver）、NativeTemporalSeed102.8 MiB、FSR375.1 MiB、VT物理atlas53.6 MiB、shared transient texture143.9 MiB/buffer71.2 MiB。分类和owner是同一批资源的不同视图，不能相加两次。Geometry真实分配+metadata约6.52 MiB；512MiB是cap。

accounting是**注册资源logical/texture footprint估算**，存在未注册资源/driver/pipeline/canvas等coverage gap；旧`memory.allocatedBytes`还是owner子总和，不选它作整Renderer总量。`nvidia-smi`默认窗口整适配器约2.7GiB、GI窗口约3.7GiB，不能当场景独占物理VRAM，未测进程物理resident峰值。

近景首次Off6秒：VT logical上传**818MiB**，BC页copy**7.297MiB**；随后capture窗口又上传1109MiB、copy9.591MiB，约112–116倍。`uploadBytes`在源码是重复传入lease的decodedBytes之和；`copyExternalImageToTexture`确实按整个owner图像extent调用，但驱动物理传输量未测。近景最终VT resident约29.1MiB、1470页，evictions/reloads均0。后续移动窗口上传增量0，不能把其尾部继续归为VT。完整teardown纹理owner和geometry bytes归零；不将其扩大为整个driver所有资源都清零。

## 6. 热点：测量证据 → 源码原因 → 成本推算

### 6.1 在途瞬态预算造成帧间空隙：最可信的架构机会

调用链：[ExampleFramePacing](../../examples/shared/frame-pacing.ts) rAF/ready → [Renderer.render](../../engine/src/render/pipeline/RendererCore.ts) admission → [FrameCoordinator.canBeginFrame](../../engine/src/render/FrameCoordinator.ts) → FrameGraph encode → [GPUCommandContext.finish](../../engine/src/framegraph/GPUCommandContext.ts) submit/fence → 完成退休 → ready重试。

**实测：** 单帧submittedTransientBytes=225,499,884B=215.05MiB；预算256MiB，`215.05×2>256`，尽管帧数上限为2，实际只允许1帧在途。GPU start interval约53.5ms，command-span约42.3ms。预算对照256→512→512→256MiB，Off FPS为19.82→23.49→23.48→19.30。512MiB时真实2帧在途，GPU start interval约42.8ms；GPU单帧P50仍42.67/42.69ms。因初始256窗口频率略高，最稳妥的对照为末段19.30对中间23.48，约+21.7%。

**源码推导：** FrameGraph已经按首次/最后consumer做**命令内**资源别名，并非完全没有复用。`FrameGraphResourceManager.finish`把资源交给shared allocator，却带着当前gpuDone；allocator待fence结束才进入可复用集合。FrameCoordinator再按整个frame lease收费，导致CPU准备下一帧也等完成。下一帧的约3ms准备、浏览器完成回调与提交间隙进入串行关键路径。不能把约10ms全解释成JavaScript busy。

**候选A，大重构：** 分离逻辑frame lease、同queue有序scratch可复用、真实物理allocation和销毁retirement。只对全部读写受同queue顺序保护、已经submit、没有map/readback/外部持有的scratch允许后续命令重用；in-flight admission根据真实重叠物理集合，而非逻辑lease简单求和。history、publication candidate、mapped readback和跨view外部产品继续独立保留，abort/retry不能提前覆盖。CPU可先准备下一帧，但不放宽完整写域或把可见性readback引入工作控制。[WebGPU同步模型](https://www.w3.org/TR/webgpu/#programming-model-synchronization)允许设计基于queue顺序的资源访问；这不自动证明本仓库每个owner都满足条件。

成本卡：GPU算法bytes/ALU/samples/atomics/dispatch/pass不变；资源复用登记、logical lease身份和边界校验增加CPU O(资源数)元数据。理想物理scratch不增加，expected需少量不能共享的UBO/staging/输出，worst仍需第二套约215MiB甚至回到完成背压。直接扩预算实测accounted约697.8→913.7MiB、retired约215→430MiB；queue完成观察P50约48→81ms，因此吞吐改善有延迟代价。目标不应只是无条件增加深度。

0/50/100%可避免间隙模型：`T≈52.1-q×9ms+H`，H为新增host税；H=0时约19.2/21.0/23.2FPS。break-even为`q×9>H`。合理目标+15–22%吞吐、GPU帧时不承诺下降。该范围以允许双帧排队为条件；降低物理scratch并不自动消除队列延迟，严格低延迟profile可能只能兑现其中一部分。已经消除等待后，再做CPU几毫秒优化通常会被GPU遮盖。

### 6.2 VSM的主要阴影消费藏在Native Surface，且存在编译profile税

链路：最终depth → `VsmReceiverDemandPass` → allocation/dirty页/raster → `VsmSamplingPublicationPass`生成完整状态descriptor → FinalPixel lighting directory → [native_surface](../../engine/src/shaders/native_surface.ts) 的 `vsm_sample_directional` → 最终Sun BRDF/HDR。descriptor完整身份检查在producer；采样仍处理Fine/Coarse/Missing/Outside、clip选择与过渡，不能删掉。

**实测：** 稳态VSM dirty/selected/pending页均0，但独立VSM阶段仍约2.15ms；Surface约10.04ms。E（unit sun+IBL）约3.98ms、F（真实sun，不采阴影）约4.16ms、G（生产）约9.98ms，SSSR均约14.6ms。F→G关联差约5.82ms；差值包含编译器liveness/依赖变化，不能写作“PCF纯耗时5.82ms”。

已有合法filter开关ABBA：stable-PCF Surface约10.01/10.12ms，point约8.56/8.55ms，整帧只约42.7→41.3ms。**少tap只能解释约1.5ms，不能解释全部阴影关联差值。** point不是生产优化建议。

**最有价值的编译隔离：** 一次性页面只把 `vsm_sample_query` 内 `let mode=vsm_constants.control.z` 替换为constant1，保持已选择的stable-PCF。重复轮2×128帧GPU P50为39.62/39.60ms、Surface7.14/7.14ms；随后恢复原shader128帧为42.53ms、Surface10.05ms，SSSR14.64对14.54ms；采样GPU频率主要1350MHz。早一轮高频结果未用来抬高收益。它证明**动态滤波大分支存在可观的编译执行关联成本**；没有native ISA/occupancy数据，不能断言具体是寄存器spill或某一Dawn bug。

候选B：把filterMode纳入有限Native program/descriptor identity，分别预热3个完整算法profile；模式切换走已有candidate→ready→commit/abort，全部消费者同帧切换，禁止instance数驱动PSO数量。GPU新增长期bytes=0、pass/dispatch不增，删除非选中分支及其liveness；具体ALU/寄存器下降要查编译产物。CPU/driver多有限pipeline的冷编译与缓存内存，warmup后不逐帧创建。0/50/100%消除已识别profile税时，约42.5/41.0/39.6ms；理想约7.4%GPU吞吐改善，原完成背压下FPS约+5–9%。最坏编译器/设备不获益，多编译且模式切换更慢。

候选C，更大但待验证：按真实consumer把**VSM query从材质shader抽离**，用可复用depth/face重建得到精确receiver，单独filter/query kernel → 紧凑可见性 → Surface消费。能统一shader、缩短材质寄存器存活、集中page访问；不能恢复旧Surface VM或建Universal SurfaceRecord。代价至少一个真实GPU pass/依赖、约4P写+4P读（1080p约16.6MB逻辑流量），再加face/position重建及资格，且可能给本来Sun零贡献像素加工作。`Hquery < 被移除的inline query+shader税`才赚钱。专门化后只剩约3ms阴影关联区间，不能再以5.8ms算可回收预算。对进一步可省3ms用`Δ=q×3-Hquery`：q=0/50/100%分别`-Hquery / 1.5-Hquery / 3-Hquery`；Hquery假设1ms时，要q>33%才赚，50%只赚.5ms。**先做真实input隔离实验，若净收益不足1ms，不启动大拆分。**

### 6.3 SSSR：降噪大于追踪，必须保完整算法

链路：Native material/lighting唯一writer写packed receiver和opaque HDR → [SssrRuntime.encode](../../engine/src/render/reflections/SssrRuntime.ts) 深度mips/noise → 每lobe classify → args → intersect → reproject → raw初始化copy → prefilter → resolve → finish替换环境specular、写history → sky/aerial/FSR3消费。ray和tile是真实indirect数量；不是对最大ray容量盲跑全部工作。

**实测：** 一个128帧窗口的base prefilter/reproject/intersect/resolve P50约4.21/3.69/2.23/2.14ms，finish约.81ms；coat classify约.57ms，其余coat空indirect命令各约.03ms。每视角32帧counter：P0平均797,752 rays、21,626.6 active tiles；P1平均820,267 rays、20,458.5tiles。全屏32,400tiles，所以base降噪覆盖约66.7%/63.1%的tile域，不是很稀疏。coat rays/tiles都0，仍有全屏classify和初始化/copy；不能因为当前可见coat为零就删除潜在动态coat capability。

**源码推导：** prefilter每tile64lane×4 halo=256加载，P0约553.6万halo元素；15邻居权重包括pow/exp/距离与深度项。reproject保surface/hit候选、3×3搜索、2×2repair、身份和曝光资格。9×9矩已存在dense可分离/sparse策略，classify已存在subgroup压缩，故这些不能当新方案重复申报。全屏raw初始化、边缘halo和history写域有真实consumer，不能直接删copy/零tile阶段冒称完整donor。

候选D，大重构但先实验：保同一FP32 donor算法，把效果所需guide/资格/linear-depth读取变为明确需求，比较三种物理执行：invocation内复用；同tile协作重排；有真实reproject/prefilter双consumer的紧凑effect-owned准备产品。禁止先加全屏缓存再希望盈利。当前 `sssr_receiver()` 源级返回完整struct，但编译器可能DCE不用字段，**没有证据证明实际每次都读32B**；需要编译/最小GPU验证再选布局。

成本卡：若准备每像素linear depth4B+guide8B+资格4B，新增16P≈31.6MiB、至少一次写和多个consumer读，以及1pass和barrier；P0有约2.67倍于全屏的prefilter halo元素，理论可省重复decode/反投影，但producer本身有税，不能默认赚钱。invocation内复用不增长期GPU字节，却可能增register/liveness。重排完整15tap与历史候选允许，不减少profile阶段/样本；禁止把FP32改half、跳历史更新或降分辨率计为同质量收益。

以可避免重复工作R=3–6ms、完整producer/额外流量H=.3–1.2ms的**待实验假设**：`Tnew=42.8-qR+H`。q=0必亏H；50%净省.3–2.7ms；100%净省1.8–5.7ms，break-even q>H/R。规划净收益2–5ms、SSSR局部约14–34%，整帧GPU约5–12%；不是通过数据支持的承诺。若实际DCE已经消除了大部分字段读取，R显著变小，立即放弃该物化方案。

### 6.4 Ultra AO / Native AA：昂贵但当前没有实现错误证据

最终depth → `XeGtaoPreparationPass` normals/weighted depth mips → `XeGtaoMainPass` Ultra9slices×3steps×两侧 → 三次joint denoise → Surface diffuse/specular AO。P0约137.6万有效像素，最多约7430万main深度采样迭代，不含边界/early退出，属于源码上界而非硬件采样实测。Main4.78ms、整链6.29ms符合真实完整质量工作的规模。

FSR3在renderScale1仍运行Native AA全链，约4.69ms；Scale75/50时内部图像变小但output不变，FSR3仍约3.56/2.75ms。不存在“Native分辨率FSR3就该免费”的依据。

暂不优先重写AO/AA。即使把AO main缩短50%，整帧理想只省约2.4ms；任何tile分类需先证明空/平坦域的精确可跳资格及边界，否则就是质量改变。High替Ultra、减denoise、缩分辨率是可选质量档，不是本轮同质量方案。对于AO/FSR3有约15%/11%的完全删除理论占比上限，但“关闭效果”不能作为可实现优化。

### 6.5 VT流入放大与CPU publication：卡顿和扩展性方向

VT链路：GPU feedback → delayed readback → `VirtualTextureResidency`需求/Worker准备lease → `encodeUploads`逐page → [ImageTextureTranscoder.#recordInputs](../../engine/src/gpu/ImageTextureTranscoder.ts)上传所有owner图像 → assemble144×144带border页 → BC编码 → 物理页copy+mapping → Native采样。`countImageUpload`对每个page重复累加lease decodedBytes，源码中的whole-owner上传与112–116倍logical字节放大一致。4MiB/frame upload预算主要按压缩目的页行距+mapping成本计，不包含所有owner decoded上传成本，不能把它当完整输入流量上限。

候选E：把逐page独占lease执行重组为**有界unique owner/mip批次**；同一输入上传一次、多个完整页组装/编码共享，批次末尾fence退休。owner在Renderer/runtime归属，Loader只传内容，成功/abort/retry必须保原独占内容语义。所有wrap、border、多owner交叠、精确alpha、NPOT与recipe identity保留。

成本卡：原logical输入`Σ r_i B_i`变为`Σ B_i + 实际新增输入`，page assemble/BC kernel/最终copy本身保留；临时GPU owner图像存活变长，应给出unique-byte和batch上界，不能把缓存变成无界长期内存。若可重复输入比例q为0/50/100%，最多节约0/50/100%的那部分上传；0时仍支付batch索引/共享owner生命周期税，必须小且可退回普通同owner执行组织，不能做测试专用production fallback。break-even为省掉重复上传/解码时间大于分组与持有成本。当前没有隔离GPU上传时间，**不能把112倍字节差写成112倍提速**；稳态预期0%，流入整帧P95收益未定。先对相同缺页集合做冷近景实验，以输入字节和GPU尾部一起验收。

CPU热点链：`ScenePublication.captureFields`每admitted attempt检查material shape/source/lease修订，Geometry streaming每frame读feedback并遍历801product做publication准备；descriptor key反复构造字符串/数组。候选F为revision journal/dirty域、staged/retire active集合、稳定descriptor对象身份及scratch复用。保数值mutation、完整feedback watermark和eviction保护，不能用“场景静止”跳所有检查。主基线3.27ms同步CPU即便全部消失，原串行模型也只约6–7%吞吐上限；实际可省.5–1.5ms只是待实验范围，并且与候选A的重叠收益重复。适合作为大场景扩展性和GC尾部工作，不应压过已测GPU热点。

## 7. 隔离实验汇总及GI独立结果

| 控制变量                  | 条件与有效样本                          |                               GPU P50 | 能推断什么                                                            |
| ------------------------- | --------------------------------------- | ------------------------------------: | --------------------------------------------------------------------- |
| renderScale1/.75/.5       | 同P0/output、每档128帧，前段1350MHz附近 |                     42.40/27.20/15.48 | 主要成本随像素量；.5触发双帧在途，FPS约61不能全归像素缩减             |
| 关SSSR                    | 同相机，128帧，1350MHz                  |                                 26.82 | 相对42.40差15.58ms，与SSSR scope+consumer变化相符，非质量等价可回收量 |
| 关AO / 关temporal / 关VSM | 每档128×2；后段明显变频                 | 分别约37.5–40.4 /39.0–39.9 /42.3–43.1 | 不能和前段默认直接计算精确净收益；保留原数据                          |
| 完成背压预算256/512       | ABBA，4个Off6秒+4个64GPU窗口            |                        GPU约42.3–42.7 | 提交约19.3→23.48FPS，单帧GPU未改善，额外内存/延迟可测                 |
| VSM point/stable          | ABBA，96帧×4，1350MHz附近               |                    41.30对42.67–42.83 | point只省约1.4ms整帧，不是移除所有阴影采样成本                        |
| stable-PCF专门化/原shader | repeat2×128，对照128                    |                    39.60–39.62对42.53 | 有约2.9ms编译profile收益信号；尚未质量验收                            |

GI-on只开现有Balanced preset：32,768surfels、8cascades、4baseSamples、guiding/radial/multiBounce保持默认。完整场景成功运行，无OOM/device loss；Off6秒75提交，12.49FPS；GPU64帧59.70/69.00/71.26ms，GI native阶段16.59/18.35/19.22ms。同步Scene+View+Execute段约4ms量级，另有**async准备wall约6.91ms P50**，不能当CPU busy相加。总计116compute/11render pass、115direct+53indirect dispatch、1submit/帧；没有旧SCGI每product几千dispatch的现象。

GI-on firstUseful约42.91s、texture-ready约69.22s、geometry/view-settled约79.50s；GI-off本轮firstUseful8.36s、texture-ready10.04s、view-settled13.46s。加载与cache条件不是严格冷对照，首次queue-completion观察尤其含编译/排队，不能当14.9秒GPU算法时间。GI注册资源峰值约915.5MiB；整适配器显存约3.7GiB。**这次成功不构成GTX1650Ti 4GB全场景/全效果保证**。没有为GI缩场景、减分辨率或降preset。

## 8. 成熟来源、适配边界与拒绝方向

本轮只核读来源，不新增生产移植或adoption声明。未来复杂重构优先保已有成熟内核，避免另写缩水算法。

| 固定来源与许可                                                                                                                                                                                                      | 实际核读入口 → 本地owner                                                                                                         | 本轮裁决                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [FidelityFX SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)，`c6efa6bf...`，MIT；ClipAABB另Playdead MIT                                              | `ffx_sssr_classify_tiles.h/intersect.h`、`ffx_denoiser_reflections_prefilter/reproject/resolve_temporal` → SssrRuntime、对应WGSL | 直接沿用选定SSSR1.5/Denoiser1.3 FP32算法；15tap、两候选/repair、矩/clip/历史全部保留，只讨论执行和数据需求            |
| [Bevy](https://github.com/bevyengine/bevy/blob/fd98063564218bd210308675602a3e9643014c31/crates/bevy_pbr/src/render/shadow_sampling.wesl)，`fd980635...`，MIT OR Apache-2.0                                          | `sample_shadow_map_castano_thirteen`及PCSS调用 → vsm_sampling                                                                    | 保9tap、权重、过渡、bias和cross-page；原Bevy硬件单reference PCF不能直接替代本地逐texel plane修正                      |
| [XeGTAO](https://github.com/GameTechDev/XeGTAO/tree/a5b1686c7ea37788eeb3576b5be47f7c03db532c)，MIT                                                                                                                  | 本地固定donor `XeGTAO.hlsli::XeGTAO_MainPass` → XeGtaoMainPass                                                                   | Ultra9×3与方向积分为当前质量成本，不用High/half分辨率冒充同profile优化                                                |
| [Filament](https://github.com/google/filament/blob/fd9ec7ff9510df148011c5326bcb50d4bfb811ca/filament/src/fg/FrameGraph.cpp)，`fd9ec7ff...`，Apache-2.0                                                              | compile首次/最后consumer，ResourceAllocator/TextureCache边界 → 本地FrameGraphResourceManager                                     | 参考生命周期组织；本地已经命令内复用，新问题在跨submit/fence池与admission。不能照搬native框架或忽略WebGPU销毁/map规则 |
| [The Forge](https://github.com/ConfettiFX/The-Forge/blob/cd5046893faba2dc7869243873bf01f02a6f0df9/Common_3/Renderer/VisibilityBuffer/Shaders/FSL/VisibilityBufferShadingUtilities.h.fsl)，`cd504689...`，Apache-2.0 | `CalcFullBary/Interpolate2DWithDeriv` → 对照当前winner/geometry/native inputs                                                    | 仅研究现有C/X/Y重建；A诊断失败，未测到重建独立成本，暂不建议大换geometry。未来须保投影导数/LOD/normal语义             |

VT批次和queue ownership为本地工程适配，先复用本仓库现存transcoder/Worker/FrameGraph，不发明新codec。GI继续当前SurfelGI owner，不恢复退休SCGI。后续真正采纳新算法/外部代码时再更新唯一设计/执行和来源账本；本报告不是新的模块authority。

## 9. 排序、收益模型、验收与停止条件

| 顺序 | 方案                                | 收益证据/可信度                          | 风险/工作量                   | 不宜越过的边界                                                     |
| ---- | ----------------------------------- | ---------------------------------------- | ----------------------------- | ------------------------------------------------------------------ |
| 1    | A：queue scratch复用与admission重构 | FPS空间已测，最终低内存实现待证；高/中   | 生命周期高风险，大            | 不能靠无界in-flight、销毁早于最后reader、mapped缓冲重用获益        |
| 2    | B：VSM有限profile专门化             | 约2.9msGPU多窗口；较高                   | mutation/预热中等风险，小至中 | 不能固定后让soft-PCSS/point UI失效，不可漏完整候选事务             |
| 3    | D：SSSR数据流/执行内核重构          | 热点确定，净收益待证；中低               | 算法高风险，中至大            | 不降profile、不删15邻居/历史条件，不因“看起来更少读”就认定带宽降低 |
| 4    | E：VT unique-owner批次              | bytes放大与源码一致，GPU净收益未隔离；中 | lease/容量/流入高风险，中至大 | 不能增加无界cache、缩缺页集合或额外submit换数字                    |
| 5    | C：独立VSM query consumer           | 预算上界可推导，未实测；低至中           | 跨pass/producer高风险，大     | 先扣除B收益，只有完整producer+consumer净赚才继续                   |
| 6    | F：CPU dirty域/反馈与descriptor分配 | profile有证据，当前FPS份额有限；中       | 失效/反馈风险中，中           | 保全部mutation/eviction保护；不与A的隐藏CPU时间重复申报            |

统一算式：GPU阶段占比f、局部提速s，理想整帧GPU speedup=`1/((1-f)+f/s)`。如SSSR占.344且提速1.5倍，整帧只约1.13倍；即使SSSR完全免费，GPU极限也约1.52倍。当前CPU/完成间隙仍存在时，FPS收益更小。A消除的是另一段等待；B与C都影响阴影内联成本；D的receiver/内存变化可能影响A，故不把百分比相加。

组合规划用明确时间预算：`Tgpu≈42.8-2.9-净SSSR(2..5)=34.9..37.9ms`；若A把剩余不可重叠间隙控制在0–3ms，提交周期约34.9–40.9ms，对应约24.4–28.7FPS。取**26–29FPS作为值得探索、非承诺的目标区间**，下沿也可能只有24–25FPS。热降频、driver抢占、history依赖、CPU→GPU queue写入和资源峰值都会把理想值拉低；局部shader快不代表呈现吞吐按比例上涨。

前三项的具体验收与停止条件：

1. **A：** 同P0/P1/路径、相近频率交错复测，记录Off submitted interval、GPU start interval、物理资源集合、完成/输入延迟。目标原1080p完整效果下接近23FPS且GPU时间不恶化；resize、abort/retry、返回、device恢复不得早复用。先证明临时扩预算观察可以被有界复用重现。若只能持续多占约215MiB或显著增延迟，作为能力档取舍重新评审，不能默认启用；若净吞吐不足5%则不继续扩大重构范围。
2. **B：** 全三filterMode编译与真实消费；stable数值/图像同条件比较，覆盖clip过渡、跨page、coarse/missing、receiver-plane梯度、太阳角度、MASK、HDR和模式切换/恢复。完整128帧×至少3轮，目标净省约2.5ms以上、相近频率；若保等价后省不到1ms，停止进一步profile膨胀。首次compile和模式切换长尾也计成本。
3. **D：** 先固定真实SSSR输入做独立prefilter/reproject GPU时间与完整数值oracle，保donor全部条件和原容差；同时核重排register/shared/新增product字节。单kernel加producer不赚钱就拒绝该物化，不用少样本/缩输出域救数值。全链净省至少2ms才进入大场景组合，若收益<1ms或出现history/边缘质量退化，停止该候选，返回另一个物理执行方案评审。

E的验收另用固定缺页集合、完整near流入，比较logical输入上传、真实API调用extent、GPU/upload/帧P95和peak scratch；要求页输出/recipe/hash/边界完整。当前证据不足以给FPS收益百分比，先消除输入放大再量时间。

## 10. 不值得优先做、失败和未覆盖项

- **不优先重构geometry/visibility。** 主基线Visibility+HZB约2.7%GPU；即使完全删除也只有小幅理论收益，A profile失效使几何重建内部成本未能独立量化。801产品数量本身不是GPU慢的证据。
- **不把少dispatch、换megakernel、增通用cache当目标。** 当前2个Native program route，不是每material全屏循环；SSSR和GI已compact/indirect，许多命令有必要阶段。先看其实际成本与需求量。
- **不以关闭GI/SSSR/AO、降低renderScale、减tap或切High替Ultra申报同质量优化。** 降分辨率实验支持像素瓶颈，但不证明同质量收益。
- **不优先删除空coat整套资源。** 当前ray/tile为零不等于immutable graph永远无coat；compile-time能力收窄必须证明mutation边界。可估剩余约.6ms classify/命令和相应内存，但远小于base降噪，不能按双lobe宣称SSSR砍半。
- **不优先天空更新/加载GLB大小优化运行FPS。** 默认稳定帧没有pipeline创建、VT/geometry上传，FrameGraph cache几乎全命中；初始化8–13秒和运行52ms周期是不同问题。GI-on首帧准备风暴是独立问题。
- **已保留的失败：** `isolation/`原5173宿主中断，WebSocket/refetch蓝噪声ERR_CONNECTION_REFUSED；后段窗口不用于算法净收益。重启同源码后`isolation-retry/`完成。`slice-A/`因重复`raster_flags`声明编译失败，未修生产诊断shader，不使用A/C递增差值冒称重建/材质独立耗时。
- **本轮未运行：** 新鲜release build上的正式同条件全矩阵、长期presentation trace、进程独占physical VRAM、native ISA/occupancy/DRAM counters、背景恢复、完整质量pixel oracle、GI移动/多preset/跨设备稳定性。已采样的热尾部保留为真实观察；根因还可能包含driver/其它GPU负载抢占，不能全部宣判为thermal或某个shader错误。

所有成功诊断序列错误聚合为空、结束释放纹理/几何owner归零、生产源fingerprint未变化；这只证明本轮诊断闭环。最终交付停在分析与上述可评审方案，未实施生产优化。


