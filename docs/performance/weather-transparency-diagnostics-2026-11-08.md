---
id: weather-transparency-diagnostics-2026-11-08
state: current
verifies:
  files:
    - engine/src/devtools
    - engine/src/devtools-ui/DevToolsPanel.ts
    - engine/src/framegraph/GPUTimer.ts
    - engine/src/render/environment
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/program/ZeroGeometryEnvironment.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/atmosphere/runtime.ts
    - engine/tests/oracle/weather-diagnostics-gpu.mjs
    - engine/tests/oracle/weather-m3-renderer-gpu.mjs
    - examples/modules/weather-transparency/main.ts
---

# Weather × Transparency：诊断修正与实际性能报告

2026-11-08。本轮完成诊断链、修正发现的真实 FrameGraph 接线，并在修正后的生产管线上测量；没有降低云算法质量、改变步进或重建阈值，没有开始 M4。本文是一次有明确条件和局限的本机诊断，不是跨设备性能资格。

## 1. 结论与证据等级

1. **此前毫秒的单位转换正确，解释和显示有问题。** `GPUTimer.ts` 对原始 u64 时间戳先做 BigInt 差，再乘 `1e-6` 得到毫秒。GPU scopes 求和不能自动代表 GPU elapsed；CPU attempt wall 也不能代表 GPU 帧时间。旧 UI 顺次拼接 scope duration，不能显示真实位置、间隙和重叠。
2. **存在真实生产接线错误，已修复。** 云输出 `node.write(id)` 返回的新版本被丢弃，下游仍读旧版本；图编译器因此把云写排在透明/Resolve 的旧版本读取之后。零几何链还错误地把稀疏 raw scratch 作为合成输入。现在全部消费者读取当前写版本和重建后的 history role。
3. **“关掉其他效果仍慢”可复现，不能继续主要归因于动态 IBL。** 1920×912、SSSR/VSM/FSR 关闭、静止天气，天空偏重视角 command 均值 **43.812 ms**，其中云八阶段 **36.436 ms**；该窗口 Solar/IBL 均未更新。相同视角关闭云后 command 均值 5.276 ms，但差值包含 Surface/Resolve 等消费者变化，不能等同云单 Pass 成本。
4. **主要云工作是实际积分，repair 不是便宜补丁。** 展示视角每帧约 293 万主循环、251 万空气更新；天空视角约 1,211 万、872 万。初始只更新 half-grid 的 25%，但 repair 集中在高频/高成本像素，不能据此宣称四倍节省。
5. 默认组合同时受 NativeSurface、云、FSR、SSSR、Solar 等影响。优先优化相机云的每射线工作与 repair 的真实成本，再评审 Surface；动态 IBL 是次要摊销项。当前数据不足以确定硬件层面究竟由采样吞吐、ALU、寄存器还是显存带宽限制，不能虚构硬件计数器。

## 2. 统一计时口径

| 量 | 精确定义 | 能否当作整帧或直接相加 |
| --- | --- | --- |
| Submitted FPS | 成功提交帧数 / 本机 host 窗口时间 | 是提交率，含准入/主机调度影响；不是屏幕呈现率 |
| Attempt wall | CPU attempt 开始至结束，含暂停/异步等待 | 不是 CPU busy，也不是 GPU elapsed |
| render call | host 调用 `render()` 的同步墙钟时间 | 反映调用成本，不能与 GPU 时间相加推 FPS |
| GPU command elapsed | scope 227 两个 GPU marker 之间的时间差 | 包含期间未分项 copy/clear、间隙及可能的调度等待；不含其后的 query resolve/readback、其他提交和浏览器呈现 |
| Production scope duration | 一个真实 render/compute pass 的 timestamp 差 | inclusive；父子重复、并行重叠时不可直接相加 |
| Production coverage | 同一 GPU clock 上所有 production 区间的并集长度 | 不重复计算子区间或重叠；用于与 command 对账 |
| Unattributed | command elapsed − production coverage | 包含未测工作、copy/clear/间隙；不能全部称为 GPU idle 或带宽 |
| Overlap | production duration 总和 − 并集 | 表示计量重叠，不自动证明硬件异步并行 |
| 更新项条件均值 | 只在发生该阶段的有效帧上统计 | 解释单次更新成本 |
| 更新项摊销均值 | 在全部有效帧上统计，真实未执行帧取 0 | 用于平均帧预算；缺失/失败数据绝不补 0 |

`gpuFrameIntervals()` 保留原始 ns 字符串，以 command 起点作同钟基准后才转浮点相对毫秒。混钟、越界、缺查询、容量截断、未结算、abort/提交出错不能进入完整 GPU 帧样本。只测 span 时不伪造 production coverage 完整性。P50/P95 使用 nearest-rank；各阶段的 P95 相加不能得到 command P95。

UI 的直方图、选中帧与列表主数值统一显示 command elapsed；真实时间线单独画 command 行，production 按原始起止位置和重叠分轨。排行榜只列 production root，以 command 作比例分母。CPU 和 GPU 时钟不强行对齐。

沿用现有 QuerySet/readback ring、submission serial、attempt/device epoch、异步 ticket 和 Capture 导出。多 View 的每条 timing 保存其真实 topology/pass，帧 context 只保留第一个 primary topology；目录回收保留全部 timing 引用，避免第二个 View 错挂第一张图。没有新增性能框架、同帧 CPU 工作控制或独立 submit。

## 3. 新的颗粒度和统计边界

| scope | 阶段 |
| --- | --- |
| 251 / 256 / 257 | 透明需求 / demand reset / history classify |
| 258 / 259 | 初始队列参数 / 初始积分 |
| 260 / 261 / 262 / 263 | 重建 / repair 参数 / repair 积分 / repair finish |
| 248 | Solar Transport |
| 252 / 253 / 254 / 255 | IBL capture / diffuse / source mips / GGX |
| 264 | 零几何输入清理 |

249/250 保留为旧 Capture 的描述符，新生产不再把多个阶段记录到这两个旧 ID。

**正常计时 full** 使用原生产 shader，记录时间戳和 CPU 编码事实；**work** 才切换诊断 shader。统计包括：初始/repair 队列、prefix 分配尝试、历史接受/拒绝原因、phase/demand 刷新、重建拒绝原因、两队列各自主循环/空气更新/非空 source 步/无云区间射线，以及 opaque Resolve 深度回查的 direct/prefix/air 分流。

历史分类拒绝按 global invalid→camera→projection→age→endpoint→representative 的优先级互斥归因；phase/demand 是可重叠事实，不能与拒绝数相加。repair 原因按 no support→T range→L range→L outside→T outside 互斥归因。计数器不是从 CPU 几何范围猜出来的估计。

GPU 统计在各 invocation 的 private 变量累积，64-lane workgroup 用 vec4 归约后由 lane 0 做 atomicAdd，inactive lane 也参与 barrier；没有在每步循环中做全局原子。计数缓冲每 command 清零，GPU 多 View 累加。CPU `gridPixels` 按 View 相加；history/time/IBL 等事实明确为最后编码 View/selection 的值，不能用于逐 View 归因。GPU 全局累加溢出时该 command 的 weather 统计全部无效。

**当前边界**：Resolve 分流计数覆盖 opaque depth fallback，不覆盖透明 fragment 内所有 `MediaToDepth` 调用；主循环计数不包含所有 secondary sun/ground 的内部采样，也不包含 Solar/IBL 的内部循环。复杂透明云内场景还需要专门 fragment 计数后才能作同等级归因。工作组内计数和队列计数采用 u32，极端多 View 工作集仍需注意边界；本次没有溢出。

### 诊断 Cost Card

- 原 counter ABI 868 B，增加 30×4=120 B，总 988 B；复用原 ring 的每 slot 样本，存活/退役由原 owner 管理，无常驻全屏统计纹理。
- metrics/frame 容量从 48 调至 128；Live 仍 120 帧、Capture 仍有界，90 帧示例窗口避免覆盖。不是无限保留历史。
- 拆分时间戳没有增加云的生产 dispatch；本来就存在的 Pass 换用独立 scope。command 计时付两个 marker Pass、query resolve/copy/readback。
- work 变体增加 private 状态、归约/barrier、原子和统计读回，可能改变寄存器占用与优化，不能用其耗时代表正常 shader；full/span/off/work 分别测量。
- 诊断 pipeline 在 prepare 预编译：Cloud 六个变体及相应 Resolve 组合增加启动编译/对象占用；稳定 encode 不新编译 pipeline。未量化其驱动侧字节成本，不伪报 0。

## 4. 实际接线修复

源码 owner：[FrameProgramLowering](../../engine/src/render/program/FrameProgramLowering.ts)、[ZeroGeometryEnvironment](../../engine/src/render/program/ZeroGeometryEnvironment.ts)、[CloudView](../../engine/src/render/environment/CloudView.ts)。

```mermaid
flowchart LR
  D[Opaque depth / camera] --> C[Cloud demand + classify]
  C --> I[Initial integrate]
  I --> R[Reconstruct + repair + finish]
  R --> P[当前版本 L / T / table / prefix]
  P --> T[Transparency / MediaToDepth]
  P --> E[Unified Environment Resolve]
  T --> E
  E --> F[Temporal / FSR / Present]
```

旧代码调用 `node.write(id)` 却忽略返回值；imported resource 的写创建新逻辑版本，旧版本 reader 必须先于后续 writer，图排序本身没有错。修正是把四个返回版本写回 cloudProducts，并让所有直接消费者从该产品读取。零几何场景同时改为 `CloudView.output` 的 reconstructed L/T，而非 sparse scratch。没有添加强行顺序 barrier 或复制产品的第二条链。

修复前真实样本：Resolve 相对 command 8.437→9.418 ms，随后才 cloud reset，初始积分 9.804→13.125、repair 13.490→17.695 ms。修复后样本：repair finish 的 raw end `1794086071387444224`，透明首 raw start `1794086071392066560`，Resolve raw start `1794086071392914432`，已是当前云→透明→合成。新增 oracle 对普通/零几何两链验证这个顺序，并检查零几何消费者不是 scratch。

这是正确性修复。调度和缓存行为可能变化，画面也可能由读旧内容变为当前内容，不能用修复前后 FPS 宣称同质量优化。本报告以下数字全部来自修复后；`.local/weather-m3/diagnostic-performance.json` 等无 `post-wiring` 前缀文件仅保留调查过程。

## 5. 测量条件、原始材料与局限

- Windows、本机 Chrome 156.0.8078.82 headless、硬件 NVIDIA Turing，非 fallback；浏览器没有暴露精确型号，不能据此认定是哪款 GTX/RTX。未锁 GPU clocks、功耗和热状态，未关闭用户其他进程。
- viewport/output 1920×912，DPR1、render scale1、SSE0.5；地形 512²、源三角形 572,702、10 instances。正常展示视角 `[28,110,390]`；天空视角同位置看向 `[0,2000,-1000]`。保持完整场景，没有删地形/透明来取得数字。
- 默认三层云底 3300/7200/11000m，厚 1600/1300/350m，density .018/.008/.002，coverage .45、wind `[10,0]`。AO/GI/Bloom 关闭；default 指 SSSR/VSM/FSR 开启。静止天气 time=0；风动每次成功提交推进 1/30 天气秒，按提交序号固定场轨迹，避免不同 FPS 改变输入时间。
- 每模式恢复相机/time，再预热36提交帧，采90提交帧；顺序 full→span→off→work→full repeat。四条件共 **1800** 采样提交，其中 **1440** GPU 时间戳帧全部有效，0 invalid；off 共360帧不具备 GPU 时间。天空/晴空/无云展示另6×90=540帧，全部有效。GPU 作业串行。
- 这不是严格 ABBA/锁频长时间基准。窗口只有90帧，长尾在多个 owner 上同时出现；保留所有 outlier，不以滤掉慢帧换好看的数字。无法单靠 WebGPU 时间戳区分外部抢占、降频和 shader 自身尾部。重复窗口跨度也是结果。
- engine test build source SHA256 `45edf7ddba35158bea35c36e9612b034b3f42fac787b4b69cc841d42210680a0`，output `969ad876f47c792a9762d533f5908e16cdcbf91e15d1dabeef3cde950e4c9097`；采样期间生产源码冻结。示例直接运行 Vite source；GPU 正确性用独立 oracle 宿主，不将示例采样提升为正式 Performance Improved。

原始 JSON、逐帧 raw timestamps/metrics、图与输入输出、截图及失败保存在仓库本地忽略目录 `.local/weather-m3/`，不把巨大机器数据混入生产源码提交：

| 文件 | 内容 |
| --- | --- |
| `diagnostic-post-wiring-performance.json` | 四条件20窗口，正常/仅span/off/work/重复；同帧输入、配置、图、收据与原始数值 |
| `diagnostic-post-wiring-sky-cases.json` | 天空重、晴空、无云展示，共6窗口 |
| `diagnostic-final-oracle.json` | 42帧诊断闭环与输出相等 |
| `diagnostic-final-ui.json` | 真实 DOM/Canvas、导入导出、恢复 |
| `diagnostic-final-renderer.json` | 首次300秒超时原失败 |
| `diagnostic-final-renderer-retry.json` | 原场景原断言复跑97帧通过 |

复现：启动 `npm run demo:weather --prefix examples`；`window.weatherModuleDemo` 提供 `configureDisplay`、`setDiagnosticTime`、`setDiagnosticTimeStep`、`setDiagnosticCamera` 与 `capturePerformance(90, "full"|"span"|"off"|"work")`。面板 Diagnostics 提供各模式和 JSON 导出。先等场景 prepare/LUT 完成与预热，再测；采样等待所选帧收据结算，最长10秒，不再靠固定150ms猜已返回。

## 6. 实测 GPU 总成本

| 条件 | 窗口 | GPU command 均值 / P50 / P95 / 最大值 ms | 提交 FPS |
| --- | --- | --- | ---: |
| SSSR/VSM/FSR 关闭，静止 | 1 | 20.859 / 17.329 / 41.227 / 78.911 | 46.55 |
| SSSR/VSM/FSR 关闭，静止 | 2 | 25.009 / 19.014 / 49.898 / 150.559 | 39.61 |
| SSSR/VSM/FSR 关闭，风动 | 1 | 29.743 / 23.935 / 84.694 / 147.521 | 33.52 |
| SSSR/VSM/FSR 关闭，风动 | 2 | 26.924 / 27.034 / 29.801 / 30.498 | 37.11 |
| 默认效果，静止 | 1 | 47.282 / 47.558 / 49.891 / 51.304 | 21.07 |
| 默认效果，静止 | 2 | 48.825 / 47.355 / 50.065 / 204.419 | 20.55 |
| 默认效果，风动 | 1 | 52.365 / 52.213 / 57.045 / 60.117 | 19.09 |
| 默认效果，风动 | 2 | 67.085 / 50.200 / 208.216 / 288.191 | 14.51 |

以下各列合并该条件两个 full 窗口、180有效帧作**均值**，包含慢帧；各均值能与总量对账，P50/P95没有相加。

| 生产范围 | 关闭其他/静止 | 关闭其他/风动 | 默认/静止 | 默认/风动 |
| --- | ---: | ---: | ---: | ---: |
| 云八阶段（不含 demand producer） | 11.056 | 11.864 | 13.601 | 15.812 |
| NativeSurface（不含Present） | 5.905 | 6.202 | 12.085 | 13.496 |
| SSSR | 0 | 0 | 4.751 | 5.411 |
| FSR及NativeTemporalSeed | 0 | 0 | 6.508 | 7.250 |
| VSM独立阶段 | 0 | 0 | 2.272 | 2.931 |
| Cloud Solar Transport | 0 | 3.382 | 0 | 4.126 |
| 动态IBL各阶段摊销 | 0 | 1.456 | 0 | 1.636 |
| Transparency | 1.029 | 1.052 | 1.429 | 1.627 |
| Environment Resolve | 1.388 | 1.329 | 1.629 | 1.963 |
| 其余已测（Geometry/Visibility/HZB/demand/Present等） | 2.768 | 2.350 | 3.831 | 3.519 |
| 未归属区间 | .788 | .698 | 1.948 | 1.955 |
| Command | **22.934** | **28.334** | **48.053** | **59.725** |

VSM关闭不仅删除独立VSM Pass，还改变 Surface 内 shadow sampling，不能用独立VSM阶段代表全部阴影成本。FSR在原生比例1仍执行时域处理。Surface在开启云时也消费云太阳与IBL；关闭云的前后差不能完全归给 CloudView。CPU成功render调用在各full窗口均值约2.15～6.60ms，当前证据指向 GPU 为主要限制，但主机准入和浏览器节拍仍影响最终提交率。

### 计时侵入与自然波动

默认静止条件：full首窗47.282ms、span47.233ms、work48.592ms、full复窗48.825ms，off提交21.27FPS。work明确有额外开销，但不能从这些相邻窗口推导精确净开销。默认风动 span62.353ms、off16.18FPS，而前一个full52.365ms、复窗67.085ms：这直接反证“模式越轻一定更快”的简单相减方法，必须保留输入、重复与环境波动。不能把这轮 full/off 差当稳定 profiler 税，也不能因此说 timestamp 错了。

## 7. 为什么关掉其他效果仍慢

| 静止天气；SSSR/VSM/FSR关闭 | Command均值 / P50 / P95 ms | 云八阶段均值 | 提交FPS |
| --- | --- | ---: | ---: |
| 展示视角，首full窗 | 20.859 / 17.329 / 41.227 | 10.128 | 46.55 |
| 天空偏重视角 | 43.812 / 35.847 / 72.010 | **36.436** | 23.98 |
| 同天空视角，云关闭 | 5.276 / 5.186 / 6.631 | 0 | 72.28 |
| 展示视角，云关闭 | 10.023 / 7.329 / 17.964 | 0 | 63.14 |

晴空5.276ms不能写成“189FPS”：实测提交率72.28FPS，host节拍/准入/呈现不在同一个时间口径。天空窗口 cloud 初始14.144ms、repair21.449ms，其余云阶段约.844ms，云合计约83.2% command；Solar/IBL真实未执行，完整性有效，不是查询缺失记0。

### 同输入工作量（来自work变体，不使用work耗时冒充production）

| 每帧均值 | 展示视角，关闭其他/静止 | 天空偏重视角，关闭其他/静止 |
| --- | ---: | ---: |
| Half-grid像素 | 437,760 | 437,760 |
| 初始积分 rays | 109,440（25%） | 109,440（25%） |
| Repair rays | 49,406（11.29%） | 109,079（24.92%） |
| 总积分 rays / half-grid | 36.29% | 49.92% |
| 初始 / repair 主循环 | 932,106 / 2,002,296 | 4,340,571 / 7,764,501 |
| 总主循环 | **2,934,402** | **12,105,072** |
| 初始 / repair 空气更新 | 789,692 / 1,716,644 | 3,043,952 / 5,675,840 |
| 总空气更新 | **2,506,336** | **8,719,793** |
| 初始 / repair 非空 source 步 | 194,307 / 382,212 | 824,204 / 1,308,498 |
| 初始 / repair 无云区间 rays | 93,432 / 18,020 | 55,207 / 17,964 |
| Prefix分配 / 当前透明云需求 | 0 / 0 | 0 / 0 |
| Resolve depth fallback | 22,153（全部airOnly） | 3,935（全部airOnly） |
| 全局history有效 / reset mask | 1 / 0 | 1 / 0 |
| Counter overflow | 0 | 0 |

天空视角比展示视角主循环约 **4.13倍**、空气更新约 **3.48倍**，而 rays仅约1.38倍：场景中穿云路径长度/密度和修补分布比“像素数”更重要。展示视角repair ray只有初始的.451倍，却执行约2.15倍主循环；平均每ray主循环初始8.52、repair40.53。初始无云区间ray约85.4%，初始队列平均值被大量便宜路径稀释。

静止展示history accepted约351,746（80.35%）；age reject约86,014（19.65%），不代表每帧都global reset。age/phase有重叠，initial仍25%；不是关闭FSR强制云整帧重置。默认FSR抖动另带约2,167 endpoint拒绝，实际初始约111,076，但远不足解释天空和展示的工作量差距。

| Repair互斥原因，每帧 | 展示视角 | 天空视角 |
| --- | ---: | ---: |
| 无当前支持 | 20,502 | 19,488 |
| T邻域范围过大 | 10,730 | 34,668 |
| L邻域范围过大 | 15,287 | 42,460 |
| 历史L越界 | 1,917 | 9,013 |
| 历史T越界 | 971 | 3,450 |

天空主要增量是T/L变化范围大，不能简单放宽阈值吞掉repair；这会直接改变边界、时域拖影和高对比细节。必须用相同轨迹画质与全积分reference决定下一优化profile。

## 8. 源码为何产生这些工作

关键 owner：[clouds.ts](../../engine/src/shaders/clouds.ts) 的 `cloud_advance`、`cloud_update_air`、`cloud_source`；[atmosphere/runtime.ts](../../engine/src/shaders/atmosphere/runtime.ts) 的 `atmosphere_sample`。

`cloud_advance` 在完整云区间前进，按步采样介质；非空点再算 source。空气使用200m最小宏区间和endpoint carry，但实际空气更新仍达到主循环的约85%（展示）/72%（天空）。减少了起点重算，不等于空气求值已变得便宜。

每次 `cloud_update_air` 在carry命中时仍需要：终点 scattering两次3D采样 + higher-order两次3D采样、终点transmittance一次、sun transmittance一次、irradiance一次，**至少7条 textureSampleLevel 指令**，另含球面坐标、log/exp/phase等运算；carry未命中还增加起点4+1采样。因此只按已计空气更新推导，展示约 **1,754万**、天空约 **6,104万** sampler指令/帧，尚未计起点miss与其他部分。

这是源码调用次数模型，**不是6,104万次显存访问**：三线性过滤、缓存、纹理格式、编译器与硬件执行影响实际transactions；不能据此直接换算GB/s，也不能把这些指令的时间与步进时间独立相加。

非空 `cloud_source` 仍保留2步local sun density、太阳transport查询、8次多阶exp累加，低LOD还做3步ground density。天空约213万source步，展示约57.7万；这两者都未因四相位消失。`initialSteps/repairSteps`不包含这些secondary的全部内部density调用，报告不能把293万主循环当全部采样数。

静止天气太阳/IBL复用完全不更新，**相机CloudView仍按四相位+repair每帧执行**。风动则本次每帧新Solar，IBL六阶段循环，每六提交帧完成一次发布；统计stage0～5、publishPending均值1/6、发布年龄.2～.367天气秒。每stage条件均值与每帧摊销必须区分，例如默认风动首窗口GGX每六帧执行一次，条件均值2.641ms，摊销.440ms。不能把GGX条件成本算作每帧成本，也不能说IBL只有capture成本。

本示例实际Geometry选中2,297 meshlets、queue overflow=0；天空窗口2,044 meshlets。几何不是没工作，但时间戳没有支持“提高球精度导致十多帧”的主因判断。prefix分配为0且Resolve directCloud=0，当前展示场景不能支持“透明prefix overflow拖慢了全部帧”的结论；云内高overdraw压力另由独立Renderer用例验证完整性，不混入本例预算。

## 9. 后续性能方向与收益边界

本轮只完成诊断和接线修复。下面是基于当前证据的优先次序，不是已取得收益，也不是自动开启新的实现模块。

1. **相机云每ray成本 + repair闭环一起处理。** 先研究成熟实现如何分离平滑空气/照明与高频密度，减少昂贵LUT与source重复，保联合介质和透明深度语义；同时审查repair所需当前支持和边界重建，避免“减少初始rays却补回更贵rays”。不能先松阈值、少march或取消ground/source后称同profile。已有Takram/Bruneton来源映射继续有效，新profile需要明确差异和验证。
2. **NativeSurface完整lighting cost分解。** 默认组合约12.09～13.50ms，关闭其他仍5.90～6.20ms（均不含Present）。需要独立区分云太阳sampling、VSM采样、IBL/BRDF、材质和实际着色像素；VSM图阶段本身约2.27～2.93ms不是全部阴影税。不要从总差值直接承诺减少一半Surface。
3. **原生比例下FSR/SSSR与Solar预算。** 默认FSR含seed约6.51～7.25ms、SSSR4.75～5.41、风动Solar4.13；优化算法、分辨率策略/质量profile均需明确批准的质量合同。Solar变化时不能盲目延迟到与当前受光不一致。
4. **动态IBL在上述之后。** 本次风动摊销1.46～1.64ms：即使把它全部免费化，关闭其他/风动28.334ms也只约5.1%的时间空间，默认/风动59.725ms只约2.7%；还未扣任何替代成本。它无法解释天空静止43.812ms，也不可能单靠这一项实现大幅提速。

成本模型先写 `新成本 = 未改工作 + 改动工作×(1−节省比例) + 新增税`，按0/50/100%收益与break-even核对。以天空窗口云36.436ms为例，假设完整云阶段成本减少50%且完全无新增税，command仅能推得约25.594ms；全部免费化的理论上界剩约7.377ms。它们是**理想时间预算上界**，不是可实现FPS/毫秒承诺。展示静止合并窗口，即使云全免费也仍约11.878ms，默认静止仍约34.452ms；要达到现代高帧率必须优化组合而非只盯云或IBL。

验收继续使用同相机/天气轨迹/真实分辨率、full/span/off开销对照、work守恒、独立全积分对照与动态画质。较长、多次、交错窗口在可控负载下补足P95；出现全owner共同变慢时先查环境。要断言ALU/纹理吞吐/显存/寄存器瓶颈，另需浏览器/驱动支持的硬件profiler，当前WebGPU诊断只定位到owner和实际算法工作。

## 10. 集中验证与未覆盖项

| 验证 | 实际结果 |
| --- | --- |
| 新鲜build:test、engine完整build、weather示例typecheck | 通过 |
| DevTools相关unit：interval/runtime/export/offline/observations | 45项通过；含大u64、并集/空洞/重叠、无command、混钟/越界/缺失、partial/aborted、多graph、receipt/late callback和Capture |
| 独立weather-diagnostics GPU | 42提交帧通过；诊断/生产输出byte equal；分类/repair/Resolve守恒、reset/相机运动、prefix溢出、多View、abort/retry/off drain、普通与零几何当前云先于消费者 |
| 独立devtools-ui GPU | 真实DOM/Canvas、隐藏零snapshot、Capture流导出/离线Compare/Trace、控制提交/取消重试、resize/device recovery通过；未新增额外submit |
| 独立weather-m3-renderer GPU | 首次300秒超时，原失败保留；原场景原断言复跑97帧通过，oracle52.09秒、总55.76秒，errors/GPU errors空；覆盖透明、云、SSSR、FSR、多View、太阳变化、prefix容量/完整miss、abort/retry和可选GI |
| 修复后性能窗口 | 2340采样提交；其中1980有效GPU帧、0 invalid；页面运行错误0。off360帧没有GPU时间，不冒称1980以外有时间戳 |

首次Renderer超时不能从现有日志唯一定位根因；加阶段日志并延长宿主等待上限后复跑，不放宽任何数值断言、不缩场景。早期诊断调试中也保留了host资源allowlist、初始counter索引与多View topology关联错误等失败文件，修正后才得到上表结果。

示例默认minify打包初次发生Node/V8 Zone Allocation失败；相同源码关闭minify构建通过，随后仅为本进程设置 `NODE_OPTIONS=--max-old-space-size=6144`，原默认minify命令复跑通过（13.74秒），未修改项目构建配置。另修正示例graph证据可能为null的两处typecheck错误。构建问题与GPU性能分开记录，日志保留在 `diagnostic-example-build*.log`。

未覆盖：锁频/独占机器长时间ABBA、硬件性能计数器、真实compositor呈现率、跨GPU、完整低太阳/地平线/运动画质矩阵，以及透明fragment全查询计数。已有renderer和UI恢复不等于新云算法完成全域数值或AAA画质资格；本轮未改算法，不重新声明这些资格。停止在M4边界。
