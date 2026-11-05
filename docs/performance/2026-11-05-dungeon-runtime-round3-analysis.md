---
state: history
verifies:
  files:
    - validation/tools/dungeon-runtime-analysis.mjs
    - validation/tools/analyze-dungeon-runtime.mjs
    - validation/tools/dungeon-runtime-ablation.mjs
    - validation/tools/dungeon-runtime-ablation-report.mjs
    - validation/tools/dungeon-lease-report.mjs
    - validation/tools/dungeon-runtime-cost-model-r3.mjs
    - examples/shared/frame-pacing.ts
    - examples/shared/devtools-host.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/shaders/sssr_prefilter.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/render/ao/XeGtaoMainPass.ts
    - engine/src/shaders/xegtao_main.ts
    - engine/src/render/pipeline/RendererCore.ts
---

# 完整 Dungeon 运行性能分析（第 3 轮实测）：FPS 限制因素与大幅重构空间

日期 2026-11-05（GMT+8）。源码快照 `3e1a83f3649ce018934b8f73d83bb2048e290cd8`，`git status` 只有未跟踪的诊断脚本与报告，**生产渲染源码零修改、未提交、未推送**。

本轮只做测量与推断：复用仓库已有 GPU timestamp ring、command-span scope 227、`rendererDevTools` 公开通道与既有 suite 脚本，新增 2 个只读分析脚本（`dungeon-lease-report.mjs`、`dungeon-runtime-cost-model-r3.mjs`）与 1 个既有脚本的可选开关（`--only` / `--lease`）。全文严格区分 **【实测】/【源码可推导】/【待验证】**。

---

## 1. 结论（先给答案）

**当前 FPS 由两段串行时间相加决定：44.2 ms 的 GPU 像素工作 + 12.6 ms 的帧间空隙。前者是主体，后者是纯浪费。**

1. **【实测】** 默认静止视角：`submitted FPS = 18.32`，提交间隔 P50 54.25 ms，GPU command-span P50 **44.22 ms**（P95 66.85 / P99 113.36，n=128），GPU start interval P50 56.79 ms → **gap = 12.57 ms**。
2. **【实测】** gap 的来源不是 CPU 算力不足，而是**只允许 1 帧在途**：单帧 fence 后退休的瞬态 = **215.05 MiB**，预算 256 MiB，`2×215.05 > 256` → `FrameCoordinator.canBeginFrame` 拒绝第二帧（`inFlight:1 / peakInFlight:1 / completionDeferredTicks:2090`）。gap 分解 = 浏览器 fence 观察延迟 **6.66 ms** + 自身 CPU 编码 **4.31 ms** + 调度残差 1.61 ms。
3. **【实测】** GPU 内部没有隐藏的大块空转：`nativeSum == nativeUnion == 42.62 ms`，即**整帧是严格串行的 pass 链，pass 之间零重叠**；加上未被 scope 覆盖的 copy/clear/标记间隙 **1.48 ms（3.3%）** 正好回到 span 44.22 ms。
4. **【实测】** 三个 owner 吃掉 68.7% 的 GPU：SSSR 34.7%、NativeSurface 22.8%、XeGTAO main 11.2%。它们的时间**几乎全部随像素数走**（本轮 scale50 实测 GPU span 16.9–18.2 ms、FPS 42.9–47.3）。
5. **【实测】** Surface 里最贵的一项不是 PBR，而是**内联阴影查询**：把 `vsm_sample_directional` 从材质 shader 摘掉（既有 `nativeCostSlice=F` 诊断 profile）后 Surface 10.54 → 4.79 ms，用未受影响的 SSSR 做时钟归一后 **≈5.59 ms（整帧 12.6%）**。也就是说"着色核心"只有 4.8 ms，**阴影查询比整个材质+光照还贵**。
6. **【实测】** `SSSR/coat classify` 0.57 ms + coat 空 indirect dispatch 0.13 ms 无条件执行：默认 profile 是 `base-coat`（`RendererCore.ts:2698`），而本场景没有任何 coat 材质。连带 receiver buffer 按 32 B/px 而不是 24 B/px 分配（多 15.8 MiB）。
7. **【实测】** 瞬态租约构成被逐资源测出：SSSR 79.10 MiB（其中 `SSSR/Native receiver` 单块 **63.28 MiB**）、FSR3 72.15 MiB（37 个资源）、XeGTAO 52.14 MiB、NativeSurface/Environment 各 15.82 MiB。**这是"能不能双帧在途"的直接决定项。**
8. **【实测】** GI 开启可稳定运行（62.59 ms span、10.78 FPS、SurfelGI 17.30 ms = 27.6%），无 OOM、无 device loss；本轮未缩场景、未降分辨率、未降 preset。

**结论性判断**：

- **同质量下不存在翻倍。** 60 FPS 需要 16.67 ms，即删掉 62% 的 GPU 时间；已测得的同质量候选合计只能到 **~24 FPS**（gap 消除 −2.9 ms VSM 专门化）。
- **只有两件事能带来"大幅"提升，且性质不同**：
  - **A（不改画质、不改算法）：把稳态单帧瞬态压到 ≤128 MiB 或把 admission 计账改成真实物理重叠集合**，让 2 帧在途自然发生 → 实测干净 ABBA **+18.5%**，模型上限 **+28.4%**，本轮热状态下中位数 −6.8% 但长尾变差（见 §7）。
  - **B（改变效果执行率，属质量/能力变化，需授权）：把 SSSR+AO 的工作率与 output 域解耦**（半率执行完整算法 + 联合上采样）→ 推算 span 44.22 → 29.85 ms，与 A 叠加 **34.3 FPS（+87%）**。这是唯一接近 2× 的路径，必须过像素 oracle。
- **其余所有方向（合并 dispatch、减少 bind group、megakernel、CPU 微优化、SSSR 中间带宽）实测上限都在 1 ms 量级，不值得作为主线。**

---

## 2. 环境、场景与测量可信度

| 项目 | 实际条件 |
| --- | --- |
| 页面 | `http://localhost:5173/integrated/dungeon-warkarma-texture-compression/index.html?devtools=1`（`examples/vite.config.ts` 自带 5173 + COOP/COEP + dungeon 资产挂载） |
| 源码 | `3e1a83f3`；运行前后 617 个文件 SHA256 指纹一致 |
| GPU / driver | NVIDIA GeForce GTX 1650 Ti，4096 MiB；Chrome 报 32.0.15.8142；Turing |
| 浏览器 | Chrome 156.0.8078.80，`--enable-unsafe-webgpu --enable-dawn-features=allow_unsafe_apis`，playwright 独立 profile，GPU 页面**串行**运行 |
| 画布 | CSS/output/internal 全 1920×1080，DPR=1，renderScale=1；页面 visible，未测后台节流 |
| 显示 | OS 72 Hz，rAF P50 **13.88 ms**、rAF FPS 71.17；**presented FPS 不可测**（无独立 compositor/present 计数） |
| 场景 | 86,875 triangles、842 primitives、33 materials、24 images、801 shared Geometry Products；playground seed `0x5741524b` |
| 资产身份 | manifest source SHA256 `c46457ba4427a73d4901eacfc2589ac7267ca4691048720681a6011c85438c00` |
| 相机 P0 | position `[81.34296696, 72.89780418, 81.71560356]`，target `[2.33553057, 7.05827385, -0.51794346]`，FOV 60°，near 0.0118，far 1175.7 |
| 相机 P1（内部） | `[6, 9, 12]` → target `[2.336, 7.058, -0.518]` |
| 效果 | VSM stable-PCF(Castano 13)、XeGTAO **Ultra**(9 slices×3 steps)、SSSR Balanced(base-coat)、FSR3 Native AA + jitter、physical sky + aerial、Bloom **关**、HZB 开、**Surfel GI 主基线关** |
| 预算 | `target-4gb`：API envelope 2 GiB、non-geometry reserve 1408 MiB、geometry cap 512 MiB（合同上限，非实际占用） |
| 加载 | firstUseful **9.61 s**、fullQuality **11.51 s**、view-settled **15.82 s**；**不计入稳定帧指标** |

**最大的混淆变量是频率与热。** 全程 89–91 °C，`sw_thermal_slowdown=Active`，1 s 采样的 GPU 时钟在 **300–1350 MHz** 之间跳变（个别窗口 p50 只有 300/435/540 MHz）。因此：

- 绝对毫秒只在**同一窗口内**可信；跨窗口比较用**未受该实验影响的 owner 作时钟参考**（§7 的 slice F 就是这么做）。
- 本轮同一配置的两次静态采样：span 44.22 ms @1350 MHz 与 47.76 ms @1260 MHz，差 8% 全部来自频率。
- 未锁频、未做进程独占、未隔离驱动冷缓存；连续帧有时间相关性，样本数不等于独立实验数，未计算置信区间，用重复窗口范围限定结论。

**计时边界**：GPU command-span（scope 227）是 encoder 首尾两个 timestamp 之间的时间，含其中 copy/clear/间隙，不含 span 前的 queue 上传与浏览器合成/呈现；`onSubmittedWorkDone` 的 submit→Promise 是 **host wall 观察时间，不是 GPU 执行时间**；CPU `attemptWall` 是同步准备/编码/提交，不含异步续作。**rAF cadence ≠ submitted FPS ≠ presented FPS。**

**诊断开销**：【实测】同配置 Off 18.32 FPS vs 全量 capture 16.78 FPS（−8.4%，含 timestamp 写入与每帧 ring 记录）；command-span-only 的 gap 计算只用已有 scope，不额外注入。该差值只用于范围判断，不能当可扣除常量。

---

## 3. 可复现命令与原始产物

```powershell
# 终端 A（已存在 5173 宿主可跳过）
cd examples; npx vite --host 127.0.0.1 --strictPort --port 5173

# 终端 B：仓库根目录，逐条串行（每条关闭 Chrome 后再运行下一条，GPU 不并行）
node validation/tools/dungeon-runtime-analysis.mjs --suite pilot --rounds 2 --frames 128 --window-ms 6000 --warmup 120 --out .local/validation/dungeon-runtime-2026-11-05-r3/pilot
node validation/tools/dungeon-runtime-analysis.mjs --suite baseline --rounds 1 --frames 64 --window-ms 6000 --warmup 90 --out .local/validation/dungeon-runtime-2026-11-05-r3/scenes
node validation/tools/dungeon-runtime-analysis.mjs --suite lifecycle --rounds 1 --frames 64 --window-ms 4000 --warmup 90 --out .local/validation/dungeon-runtime-2026-11-05-r3/lifecycle
node validation/tools/dungeon-runtime-analysis.mjs --suite pilot --rounds 1 --frames 64 --window-ms 4000 --warmup 90 --native-slice F --out .local/validation/dungeon-runtime-2026-11-05-r3/vsm-slice-F
node validation/tools/dungeon-runtime-analysis.mjs --suite gi --rounds 1 --frames 64 --window-ms 4000 --warmup 90 --out .local/validation/dungeon-runtime-2026-11-05-r3/gi
node validation/tools/dungeon-runtime-ablation.mjs --rounds 2 --frames 48 --warmup 60 --window-ms 3000 --only all-on,overlap-512,profile-throughput,scale50,no-sssr-ao --lease --out .local/validation/dungeon-runtime-2026-11-05-r3-ablation/ablation
node validation/tools/analyze-dungeon-runtime.mjs .local/validation/dungeon-runtime-2026-11-05-r3
node validation/tools/dungeon-runtime-ablation-report.mjs .local/validation/dungeon-runtime-2026-11-05-r3-ablation/ablation
node validation/tools/dungeon-lease-report.mjs .local/validation/dungeon-runtime-2026-11-05-r3-ablation/ablation/lease-composition.json .local/validation/dungeon-runtime-2026-11-05-r3-ablation/lease-report.json
node validation/tools/dungeon-runtime-cost-model-r3.mjs .local/validation/dungeon-runtime-2026-11-05-r3
```

**脚本职责**（全部只读，不改生产代码）：

| 脚本 | 来源 | 作用 |
| --- | --- | --- |
| `dungeon-runtime-analysis.mjs` | 复用 | 页面宿主 + 7 个 suite（pilot/baseline/lifecycle/isolation/motion/profile/gi），每窗口 off 采样 + 可选 128 帧 GPU capture |
| `analyze-dungeon-runtime.mjs` | 复用 | 从原始 capture 汇总 span / 逐 owner / gap / 传感器 / 慢帧 / 资源 |
| `dungeon-runtime-ablation.mjs` | 复用 + 本轮加 `--only`/`--lease` | ABBA 变体消融；`--lease` 一次性抓取编译后 FrameGraph dump（无 GPU 工作） |
| `dungeon-runtime-ablation-report.mjs` | 复用 | 消融窗口汇总（span/gap/lease/inFlight/频率） |
| `dungeon-lease-report.mjs` | **本轮新增** | 把实测 215.05 MiB 租约按 `<Owner>/<product>` 前缀拆到资源级 |
| `dungeon-runtime-cost-model-r3.mjs` | **本轮新增** | Amdahl、gap 分解、隔离归一、0/50/100% 与组合预算 |

**原始产物**（`.local` 已忽略，不提交）：

| 路径 | 内容 |
| --- | --- |
| `.../dungeon-runtime-2026-11-05-r3/pilot/` | 2×(off 6 s + 128 帧 capture) + work facts，`analysis.json` 的 `pilot` 段 |
| `.../r3/scenes/` | 默认静止 / 地牢内部 / 6 s 相机路径 / 移动后立即 / 移动后稳定 |
| `.../r3/lifecycle/` | 1280×720 resize → 稳定 → 回 1080p → 看向别处 → 返回流入 → 返回稳定 |
| `.../r3/vsm-slice-F/` | `nativeCostSlice=F`（真实太阳、无 VSM 查询）单变量隔离 |
| `.../r3/gi/` | `?gi=1` Balanced 独立报告 |
| `.../r3/analysis.json`、`cost-model-r3.json` | 汇总与成本模型 |
| `.../dungeon-runtime-2026-11-05-r3-ablation/ablation/` | 5 变体 × 2 轮 ABBA，每窗口 `.capture.json` 原始 timestamps + `lease-composition.json` |
| `.../dungeon-runtime-2026-11-05-r3-ablation/lease-report.json` | 逐资源租约分解 |

所有运行 `errors=0`、`completed=true`、源码指纹一致；结束纹理/几何 owner 归零。

---

## 4. 基线表

单位 ms；分布为 P50/P95/P99。GPU 与 Off 是独立窗口，不能逐帧相减。GPU capture 窗口比 Off 窗口多约 8% 的诊断开销。

| 场景 | 提交帧 | submitted FPS | 提交间隔 P50/P95/P99 | CPU 同步 P50/P95 | GPU span P50/P95/P99 | gap P50 | 慢帧 >100 ms |
| --- | ---: | ---: | --- | --- | --- | ---: | ---: |
| **默认静止 Off（主基线）** | 110 | **18.32** | 54.25/58.78/62.42 | 3.94/5.26 | — | — | 0 |
| **默认静止 capture（主基线）** | 135 | 16.78 | 56.57/80.49/129.61 | 4.31/6.50 | **44.22/66.85/113.36** | **12.57** | 2 |
| 默认静止 capture 复测 | 133 | 16.52 | — | 4.31/5.24 | 47.76/50.51/— | 11.98 | — |
| 地牢内部 capture（P1） | 69 | 11.45 | 79.12/176.37/226.39 | — | 51.52/128.58/— | **27.59** | 8 |
| 相机 6 s 路径 Off | 71 | 11.82 | 70.39/155.79/292.81 | — | — | — | 8 |
| 移动后立即 Off | 93 | 15.49 | 63.39/65.98/235.00 | 3.70 | — | — | 1 |
| 移动后稳定 capture | 71 | 14.12 | 64.71/99.04/270.75 | 4.37 | 52.96/67.29/— | 11.90 | 3 |
| resize 1280×720 稳定 | — | 31.68 | 25.76/61.46/209.56 | 4.24 | 24.87/42.85 | 0.12 | 2 |
| 返回 1080p 稳定 | 66 | 13.15 | 62.65/115.26/274.81 | 4.39 | 49.92/104.21 | 12.51 | 6 |
| 看向别处（离开视线） | 66 | 16.49 | 46.25/139.56/268.01 | — | — | — | 6 |
| 返回后稳定 | 77 | 15.32 | 64.73/67.81/68.79 | 4.00 | 53.78/55.63 | 11.37 | 0 |
| **GI-on capture（独立）** | 65 | **10.78** | — | — | **62.59/101.48** | — | — |
| VSM slice F（隔离，非产品） | 65 | 16.13 | — | 5.59 | 40.22/56.30 | — | — |

**JS long task**：主基线、内部、移动、resize、GI 全部窗口内 **0 个 >50 ms long task**（`PerformanceObserver longtask`，n=窗口全长）。卡顿不来自 JS 主线程长任务。

**慢帧与跳帧**：主基线 110 个提交间隔中 0 个 >100 ms、最长 62.4 ms；内部视角 8 个 >100 ms、P99 327 ms；相机移动 8 个 >100 ms、P99 293 ms；移动后稳定 3 个 >100 ms、P99 271 ms。所有慢帧窗口同时伴随 GPU span P95 抬升（50 → 128/104 ms）与频率下降，**不是某个 pass 的实现错误**（见 §6.5）。

**GI 独立报告**：`?gi=1`（Balanced 32768 surfels）稳定运行 65 帧，span 62.59 ms，SurfelGI owner 17.30 ms（27.6%），FPS 10.78；注册资源峰值与整适配器显存未超限，无 OOM、无 device loss。**这不构成 4 GB 设备全场景全效果保证。**

---

## 5. 主要 CPU / GPU 热点表

按 128 帧同一组样本的 owner mean 汇总；占比用 **owner mean / 同组 command-span mean（47.43 ms；同组 P50 为 44.22 ms）**，不用中位数之和。逐 owner mean 合计 45.81 ms，与 span mean 的 1.62 ms 差正是未覆盖的 copy/clear/间隙。Amdahl 两列分别是"该 owner 完全免费"与"局部提速 2×"的**整帧 GPU 倍数上限**，不是可兑现收益。

| GPU owner | mean ms | 占比 | P50/P95 | 完全免费上限 | 局部 2× 上限 |
| --- | ---: | ---: | --- | ---: | ---: |
| **SssrRuntime** | 16.47 | **34.7%** | 15.16 / 23.11 | 1.532× | 1.210× |
| **NativeSurface** | 10.80 | **22.8%** | 10.54 / 13.89 | 1.295× | 1.128× |
| **XeGtaoMainPass** | 5.30 | **11.2%** | 4.78 / 7.96 | 1.126× | 1.059× |
| Fsr3AccumulatePass | 2.15 | 4.5% | 1.79 / 2.55 | 1.048× | 1.023× |
| VsmReceiverDemandPass | 1.37 | 2.9% | 1.07 / 1.83 | 1.030× | 1.015× |
| XeGtaoDenoisePass | 1.22 | 2.6% | 1.14 / 1.74 | 1.026× | 1.013× |
| Fsr3PrepareReactivityPass | 0.97 | 2.0% | 0.80 / 1.36 | 1.021× | 1.010× |
| Fsr3ShadingChangePyramidPass | 0.94 | 2.0% | 0.79 / 1.32 | 1.020× | 1.010× |
| VsmAllocatePagesPass | 0.76 | 1.6% | 0.63 / 1.12 | 1.016× | 1.008× |
| NativeTemporalSeed | 0.69 | 1.5% | 0.66 / 0.70 | 1.015× | 1.007× |
| Fsr3PrepareInputsPass | 0.62 | 1.3% | 0.57 / 0.83 | 1.013× | 1.007× |
| HierarchicalWorkGenerator | 0.49 | 1.0% | 0.43 / 0.69 | 1.011× | 1.005× |
| NativeExecutionBins | 0.49 | 1.0% | 0.45 / 0.72 | 1.010× | 1.005× |
| XeGtaoPreparationPass | 0.49 | 1.0% | 0.37 / 0.93 | 1.010× | 1.005× |
| HierarchicalZBuffer + Visibility + VSM 其余 | ≈2.0 | 4.4% | — | — | — |
| Sky / Aerial / Present / Bloom | ≈0.99 | 2.2% | — | — | — |
| **未被 scope 覆盖**（copy/clear/标记间隙） | 1.48 | 3.3% | 1.48 / 2.07 | — | — |
| **整帧 span** | **47.43** | 100% | 44.22 / 66.85 | — | — |

**逐 pass 前 20（P50，ms）**：

| pass | ms | pass | ms |
| --- | ---: | --- | ---: |
| NativeSurface/encode（含内联 VSM） | 10.54 | VsmAllocatePages | 0.63 |
| XeGtaoMain（9×3×2） | 4.79 | **SSSR/coat classify** | **0.57** |
| SSSR/base prefilter | 4.44 | Fsr3PrepareInputs | 0.57 |
| SSSR/base reproject | 3.70 | SSSR/base classify | 0.52 |
| SSSR/base intersect | 2.23 | NativeExecutionBins | 0.45 |
| SSSR/base resolve | 2.14 | XeGtaoDenoise ×3 | 0.37+0.37+0.40 |
| Fsr3Accumulate | 1.79 | Fsr3LumaInstability | 0.35 |
| VsmReceiverDemand | 1.07 | AerialPerspective | 0.32 |
| SSSR/finish | 0.81 | SurfacePresent | 0.29 |
| Fsr3PrepareReactivity | 0.80 | Fsr3Rcas | 0.21 |
| Fsr3ShadingChangePyramid | 0.69 | XeGtaoPreparation | 0.25 |
| NativeTemporalSeed/classify | 0.66 | **SSSR/coat 空 dispatch ×4** | **0.031×4** |

**命令与资源**【实测，每提交】：约 101 compute pass、11 render pass、153 dispatch、1 encoder/1 submit、48 buffer copy、62 clear、约 8 bindGroup、0 pipeline 创建（pass/dispatch 计数为上一轮同 revision 的 API 钩子统计），`readbackBytes` P50 1808 B、`bufferCopyBytes` 923.9 KB、`bufferClearBytes` 842.1 KB。注册资源 **731.7 MB**（峰值 748.9 MB、live 506.2 MB、**retired 225.50 MB = 每帧租约**），owner 大头：SSSR 365.5 MB（buffer 175.1 + texture 190.5）、NativeTemporalSeed 107.8 MB、Fsr3UpscalerRuntime 78.8 MB、VirtualTextureResidency 56.2 MB、GPUTextureAllocator 150.9 MB、GPUBufferAllocator 74.6 MB、VsmGeometryRaster 33.5 MB。**注册资源是逻辑 footprint，不等于物理 VRAM。**

---

## 6. 热点：测量证据 → 源码原因 → 成本推算

### 6.1 H1｜12.57 ms 帧间空隙 = 单帧 215.05 MiB 瞬态 × 256 MiB 预算的离散阈值（最高优先级）

**调用链**：`examples/shared/frame-pacing.ts` rAF/ready → `RendererCore.render`（`RendererCore.ts:2527`）→ `FrameCoordinator.canBeginFrame`（`FrameCoordinator.ts:76-84`）→ `GPUCommandContext.finish`（`:495` `queue.onSubmittedWorkDone()`）→ `#releaseBuffers(reuseAfter)`（`:606`）→ `FrameGraphResourceManager.leasedBytes`（`FrameGraph.ts:433`）→ `GPUBufferAllocator.release` / `GPUTextureAllocator.release`（进 `pending`，等 fence）→ `FrameCoordinator.retainSubmittedFrame`（`:175`）→ `onFrameAvailable` 重试。

**【实测】** 同一次 capture 窗口内：

| 量 | 值 |
| --- | --- |
| `transientInFlightBytes` / `predictedNextTransientBytes` | **225,499,884 B = 215.05 MiB** |
| `transientOverlapBudget` | 268,435,456 B = 256 MiB |
| `inFlight` / `inFlightLimit` / `peakInFlight` | **1 / 2 / 1** |
| `completionDeferredTicks`（8 s 窗口） | **2090** |
| GPU span P50 | 44.22 ms |
| GPU start interval P50 | 56.79 ms |
| **gap** | **12.57 ms** |
| `completionObservation` P50（submit→fence resolve，host wall） | 50.88 ms |
| `attemptWall` P50（CPU 同步准备+编码+提交） | 4.31 ms |

**gap 分解【实测】**：`fence 观察延迟 6.66 ms`（50.88 − 44.22）+ `CPU 编码 4.31 ms` + `调度残差 1.61 ms` = 12.57 ms。也就是说：**GPU 每帧结束后要空转约一个显示周期（13.88 ms）再被下一帧填满**，其中约一半是浏览器观察到 fence 的时间，一半是我们自己的编码时间。

**【源码可推导】为什么这是过度保守**：
- `canBeginFrame` 同时要求 `inFlight.size < limit` 与 `transientInFlightBytes + nextTransientBytes <= budget`；215.05×2 = 430.1 MiB > 256 MiB → 第二帧必被拒。
- `FRAME_ADMISSION_LIMITS = { latency: 2, throughput: 3 }`（`:21`），`admissionProfile` setter 只改帧数上限，**不碰预算** → 公开开关 `throughput` 必然无效。**【实测】确认**：`profile-throughput` 窗口 gap 13.07/12.16 ms、inFlight 仍 1、FPS 16.30/13.31（不优于基线）。
- `GPUCommandContext.#releaseBuffers` 把 `Σ graphResources.leasedBytes + Σ transientBuffers.size` 记为 `submittedTransientBytes`；`leasedBytes` 把 `pooledBuffers/pooledTextures/availableBuffers/availableTextures` **全部相加**——这是**逻辑租约总和**，不是真实物理重叠集合。
- 资源真正可复用被绑定在"CPU 拿到 fence"上（`GPUTextureAllocator.release(context, reuseAfter)` 进 `pending`）。而**同一 GPU queue 上的后续命令对同一 scratch 的访问顺序由 queue 保证**，只要不 CPU map/readback、不 destroy、无跨帧外部持有，下一帧无需等 CPU 观察 fence 就能复用。

**【实测】阈值表**（同一页面 ABBA，本轮 r3-ablation）：

| 变体 | 单帧租约 MiB | 2×≤256? | inFlight | GPU span | start interval | gap | Off FPS |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| all-on（基线） | 215.05 | ✗ | 1 | 44.57 | 58.61 | **14.04** | 15.64 |
| profile-throughput | 215.05 | ✗ | 1 | 46.10 | 59.17 | **13.07** | 16.30 |
| **overlap-512（临时预算 512 MiB）** | 215.05 | ✓ | **2** | **51.33** | 51.54 | **0.20** | 15.63 |
| no-sssr-ao | 99.6 | ✓ | 2 | 23.21 | 23.36 | 0.15 | **38.24** |
| scale50 | 71.1 | ✓ | 2 | 16.90 | 17.21 | 0.32 | **47.26** |

**本轮最重要的新证据**：把预算临时抬到 512 MiB 后 gap 确实消失（14.04 → 0.20 ms），**但 GPU span 从 44.57 涨到 51.33 ms（+15%）**，于是中位间隔 55.62 → 51.82（−6.8%）而平均 FPS 持平（15.64 → 15.63），P95 间隔反而从 79.97 恶化到 149.16。原因【待验证，但有明确机制】：抬高预算让**两套完整瞬态同时驻留**（215 MiB ×2），工作集与 VRAM 压力翻倍，在 4 GB / 90 °C 设备上直接放大 GPU 帧时与长尾。

**这恰恰把方案 A 的设计约束写清楚了：A 必须是"共享 scratch"，不是"复制一份 scratch"。**

**成本推算（A，大重构，无质量变化）**：

- 改变什么：`FrameGraphResourceManager` 的 scratch 池从"每帧一份 + fence 退休"改为"跨在途帧共享 + 按提交顺序退休"；`FrameCoordinator` 的 admission 从"逻辑租约之和"改为"真实物理占用集合"；temporal/history 角色仍按帧 ping-pong（已是 versioned product，不需改）。
- GPU bytes / ALU / samples / atomics / barriers / dispatch / pass：**全部不变**；新增 CPU O(资源数) 的写域登记与身份校验；物理瞬态**不增加**（这是与 overlap-512 的本质区别）。
- 收益：`interval = span + gap`；gap→0 后 `interval = span`。模型：56.79 → 44.22 ms，**17.61 → 22.62 FPS（+28.4%）**。已测得的干净因果（上一轮 1350 MHz 全程 ABBA）：预算 256→512→512→256 得 19.82 → 23.49 → 23.48 → 19.30 FPS，**span 42.28/42.67/42.69/42.36 不变** → **+18.5%**。
- 0/50/100% 可消除比例：0% → 0 收益 + 少量登记税；50% → 中位间隔 −7%，FPS +10~12%；100% → +18.5%（实测）/ +28.4%（模型上限）。
- break-even：`q × gap > H`（H=新登记/校验税）。以 H=0.3 ms 计，`q > 2.4%` 即回本。
- 最坏情况：若共享 scratch 导致跨帧依赖串行化（例如某产品被迫每帧重建），span 反升；需在实现后用同 ABBA 复测。
- **瓶颈转移**：gap 消除后 CPU 3.94 ms 被 GPU 44 ms 完全遮盖，**此时再做任何 CPU 微优化都不会涨 FPS**；必须动 GPU 像素工作才能继续。

### 6.2 H2｜SSSR 34.7%：真实算法成本 + 一个无条件空 lobe + 79 MiB 租约

**链路**：Native material/lighting 唯一 writer 写 `SSSR/Native receiver`（packed receiver + opaque HDR）→ `SssrRuntime.encode` 深度 mips/noise → 每 lobe `classify`（全 tile 域）→ `args` → `intersect`/`reproject`/`prefilter`/`resolve`（indirect，按 active tiles）→ 全屏 raw 初始化 copy → `finish` 替换环境 specular 并写 history → sky/aerial/FSR3 消费。

**【实测】** owner 16.47 ms（34.7%），P50 15.16。逐 pass：prefilter 4.44 / reproject 3.70 / intersect 2.23 / resolve 2.14 / finish 0.81 / coat classify 0.57 / base classify 0.52。地牢内部视角 SSSR 升到 **19.92 ms（39%）**——近景 eligible 面积增大，说明它**随真实需求增长**，不是固定税。

**【实测】** 分辨率单变量（同一页面 ABBA）：scale 1 → 0.5 时 GPU span 44.57 → 16.90 ms，**SSSR 15.18 → 4.70 ms**、Surface 10.54 → 3.11 ms、AO main 5.13 → 1.30 ms；上一轮 1/0.75/0.5 三档拟合 SSSR 像素斜率 14.12 ms、固定项 **0.556 ms**、R²=0.999 → **没有可轻易剥离的固定税**。

**【源码可推导】成本为什么这么大**：`sssr_prefilter.ts` 每 tile 一个 64-lane workgroup，每 lane 4 次 halo 加载（receiver + statistics + radiance + normal = 256 元素/tile），随后 **15 个 Halton 邻居**，每邻居含 `pow(dot, 512)`、`exp(-|Δdepth|·…)`、`sssr_radiance_weight` 里的 `length(vec3)` + `exp` → **每像素约 45 个超越函数 + 15 次 3D length**。这是 AMD MIT 参考实现的完整 FP32 profile（`SSSR_SOURCE_REVISION c6efa6bf…`），**不是实现错误**，也不能靠"少几个邻居"改（那是改算法）。

**【源码可推导】一个真实的无条件工作**：`RendererCore.ts:2698` 用 `setReflectionProfile(reflectionEnabled ? "base-coat" : "off")` 选择 lobe 数，条件是"存在任意 lit 材质"，**不是"存在 coat 材质"**。本场景 33 个材质里没有 coat 材质，但 coat lobe 仍然：`classify` 全 tile 域 0.57 ms + 4 个空 indirect dispatch 0.13 ms = **0.70 ms（1.6%）**，并把 receiver stride 从 24 B/px 抬到 32 B/px → **多 15.8 MiB 租约**（63.28 MiB 的 `SSSR/Native receiver` 单块占租约 29%）。

**成本推算**：
- **SSSR-lobe（小，低风险）**：lobe 数由"实际 coat 接收者存在"驱动 → 省 0.70 ms + 15.8 MiB。GPU 0/100% 消除对应 1.6% / 0%；对 §6.1 的 A 是正向助力。
- **SSSR-中间产品（中等，需实验）**：`SSSR/Native receiver` 32 B/px 与 `corrected opaque` 15.82 MiB 都是 internal-full。`sssr_receiver()` 源级返回完整 struct，编译器**可能**已 DCE 未用字段——**没有证据证明实际每次读 32 B**，必须先做编译产物/最小 GPU 验证再谈压缩。若压到 16 B/px，租约 −31.6 MiB，GPU 时间收益**未测**（当前不是带宽瓶颈，见 §8）。
- **SSSR-半率（大，质量变化）**：见 §8 方案 B。

### 6.3 H3｜NativeSurface 22.8%：内联阴影查询比整个材质+光照还贵

**链路**：最终 depth → `VsmReceiverDemandPass` → allocation/dirty 页/raster → `VsmSamplingPublicationPass` 生成 descriptor → FinalPixel lighting directory → `native_surface.ts:918` `vsm_sample_directional` → 最终 Sun BRDF/HDR；同一 pass 还消费 XeGTAO、环境、材质与 visibility。

**【实测，本轮最有价值的隔离】** 用既有诊断 profile `?nativeCostSlice=F`（真实物理太阳、**不执行** `vsm_sample_directional`）对比生产 `G`：

| 窗口 | GPU span | **NativeSurface** | SSSR（时钟参考） | AO main |
| --- | ---: | ---: | ---: | ---: |
| G（生产） | 44.22 | **10.54** | 15.16 | 4.78 |
| F（无 VSM 查询） | 40.22 | **4.79** | 15.58 | 5.41 |
| 差值 | −4.00 | **−5.75** | +0.42（+2.8%） | +0.63 |

以未受该 slice 影响的 SSSR 作时钟参考（+2.8%），归一后**阴影查询 ≈ 5.59 ms = 整帧 12.6%**。含义：**材质求值 + PBR + 环境 + AO 应用合计只有 4.8 ms；阴影查询 + 其编译器 liveness 是 5.6 ms。**

**【源码可推导】** `vsm_sampling.ts:362-392` 的 `vsm_sample_query` 用**运行时 uniform** `vsm_constants.control.z` 分派 point / soft-PCSS（blocker search + Jimenez 14-tap）/ Castano 13-tap 三条完整路径，全部编译进每个材质变体的 surface shader；`vsm_sample_directional` 还带 2 个 endpoint 的循环与条件早退。上一轮已测：把 `control.z` 换成常量（保持 stable-PCF 算法）→ 42.53 → **39.60 ms**，Surface 10.05 → **7.14 ms**。即 **2.9 ms 是"动态大分支"的编译/执行关联税**，与采样次数无关；同轮 point filter ABBA 只省 1.4 ms，证明"少 tap"不是主要成本。

**成本推算**：
- **VSM-specialize（中，低风险，无质量变化）**：把 filterMode 纳入有限 Native program/descriptor identity，预热 point / stable-pcf / soft-pcss 三个完整 profile，模式切换走已有 candidate→ready→commit/abort，全部消费者同帧切换，禁止 instance 数驱动 PSO 数量。新增长期 bytes=0、pass/dispatch 不增。已测上限 **2.9 ms（整帧 GPU 6.6%）**；0/50/100% 消除：44.22 / 42.76 / 41.32 ms。break-even 只在"编译器不获益"时失败。
- **VSM 外提（大，需先实验）**：把 shadow visibility 从材质 shader 抽成独立 effect-owned pass，Surface 读紧凑可见性。至少 1 个真实 GPU pass/依赖、约 4P 写 + 4P 读（1080p 逻辑 16.6 MB）。只有 `Hquery < 被移除的 inline query + shader 税` 才赚钱。专门化后只剩约 2.7 ms 可争，若 Hquery=1 ms 则需 q>37% 才回本 → **净收益 <1 ms 就不启动大拆分**。

### 6.4 H4｜XeGTAO 13.8% + FSR3 10.4%：rate 结构问题，不是实现问题

**XeGTAO**【实测】：main 5.30 ms + denoise 1.22 ms = 6.52 ms（14.2%）。源码 `xegtao_main.ts:19-20`：`ultra → slices 9`、`steps 3`；`XeGtaoMainPass.ts:147` 按 `ceil(w/8) × ceil(h/8)` 全屏 dispatch → 1080p **32,400 workgroup / 2.07M invocation**，每像素 9×3×2 = **54 次深度采样**（源码上界约 1.12 亿次，非硬件实测）。这是**选定的 Ultra 质量档**，完整算法无删减；没有实现错误证据。

**FSR3**【实测】：accumulate 1.79 + prepareReactivity 0.80 + shadingChangePyramid 0.69 + prepareInputs 0.57 + lumaInstability 0.35 + rcas 0.21 + lumaPyramid 0.14 + shadingChange 0.05 = **4.60 ms（10.4%）**。`Fsr3AccumulatePass` 按 **output 1080p** 域 dispatch（`data.width/height / 8`），renderScale=1 时仍全量执行 —— 这不是 bug（Native AA 必须在 output 率重建），但意味着**任何只降内部渲染率的方案都省不掉这 ~4.6 ms**。上一轮实测三档分辨率下 accumulate 恒为 1.78 ms（像素斜率 0.013），本轮复现 1.79。

**成本推算**：这两项的正确杠杆是**质量档位**（AO Ultra→High 是 9→3 slices；FSR3 在 renderScale=1 时可评估是否保留 Native AA），不是代码优化。把它们当"实现问题"去改只会破坏算法 profile。

### 6.5 H5｜卡顿、流入与 CPU：真实但非主 FPS 瓶颈

- **慢帧**【实测】：内部视角 P99 327 ms、移动 P99 293 ms、移动后 P99 271 ms，同窗口 GPU span P95 128/104 ms、GPU 时钟掉到 300–540 MHz，`sw_thermal_slowdown=Active`。所有像素阶段**等比伸长**、未覆盖区间仅 1.5–3.0 ms、completion 观察同步变长 → **全局频率/热/抢占**，不是单 pass 错误。本轮 **0 个 >50 ms JS long task**，排除主线程卡顿解释。
- **流入**【实测】：resize 到 1280×720 后 span 24.87 ms / 31.68 FPS；回到 1080p 后 49.92 ms / 13.15 FPS（**比同分辨率稳定态更差**，含 VT/几何重新流入）；看向别处 16.49 FPS；返回后稳定 15.32 FPS。稳态零流入时流入路径收益≈0。
- **CPU**【实测】：同步 CPU P50 3.94 ms、P95 5.26 ms；CDP `TaskDuration` 与 JS 堆在窗口内无异常增长。CPU 热路径（`ScenePublication.captureFields` 每 admitted attempt 校验 material shape/lease、801 product 的每帧反馈遍历、descriptor key 字符串构造）**存在但被 GPU 44 ms 完全遮盖**；在 §6.1 的 A 实施后更是 100% 隐藏。**不能与 A 的收益重复申报。**
- **每帧 readback**【实测】：`readbackBytes` P50 1808 B；上一轮 API 计数为 3 次 mapAsync/帧（VT feedback / geometry demand / radiometry 三个既有 ring）。异步、非阻塞，量级不足以解释帧时，但确实是每帧固定的 CPU+同步税。

---

## 7. 隔离实验汇总（控制变量与能推断什么）

| 控制变量 | 条件与有效样本 | 结果 | 能推断 / 不能推断 |
| --- | --- | --- | --- |
| 基线复测 | 2×128 帧 capture + 2×110 帧 off | span 44.22/47.76 ms；Off FPS 18.32/15.80 | 复现量级；后段频率下降单独保留 |
| 公开 `admissionProfile: throughput` | 48 帧×2 | gap 13.07/12.16、inFlight 1、FPS 16.30/13.31 | **公开开关无法消除背压**；与源码一致（只改帧数上限） |
| 临时预算 256→512 MiB | 48 帧×2 | gap 0.20/0.14；**span 51.33/54.13**；FPS 15.63/14.59；P95 间隔 149/153 ms | gap 可消除；**但复制式双帧在途会放大 span 与长尾** → 支持"共享 scratch"而非"抬预算" |
| 关 SSSR+AO | 48 帧×2 | span 23.21/23.95、lease 99.6 MiB、inFlight 2、FPS 38.24/36.60 | 跨过阈值后吞吐翻倍来自 admission，不是算法变快；差值不等于可回收收益 |
| renderScale 0.5 | 48 帧×2 | span 16.90/18.18、FPS 47.26/42.88 | **主成本随像素数走**；同时触发双帧在途，FPS 变化不能全归像素 |
| **`nativeCostSlice=F`（无 VSM 查询）** | 64 帧，SSSR 作时钟参考 | Surface 10.54→4.79（归一 −5.59）、SSSR +2.8% | 阴影查询 ≈5.59 ms；**不能**把 F→G 差值直接当"PCF 纯耗时"（含 liveness 变化） |
| 地牢内部视角 | 64 帧 | span 51.52、SSSR 19.92、gap 27.59、FPS 11.45 | SSSR 随 eligible 面积增长；gap 随帧长放大 |
| 6 s 相机路径 + 移动后 | off 窗口各 1 | 11.82 → 15.49（立即）→ 14.12（稳定 capture） | 移动期是像素+频率叠加；移动后仍需 ~90 帧恢复 |
| resize 720p / 返回 1080p | off+capture 各 1 | 31.68 FPS / 24.87 ms ↔ 13.15 FPS / 49.92 ms | 返回期含流入，不能当稳定态 |
| GI-on Balanced | 64 帧 | span 62.59、SurfelGI 17.30（27.6%）、FPS 10.78 | 独立能力档；无 OOM/loss；**不构成 4 GB 保证** |

**VSync / 帧率上限检查**：无 renderer FPS cap、无按需静止停帧，交互 tick 仍由 rAF 驱动；rAF P50 13.88 ms（72 Hz）。主基线 span 44.22 + gap 12.57 远超 13.88 ms 显示预算，**不是被刷新率封顶**；只有 scale50 / all-off 级别才触及 72 Hz 上限（all-off 上一轮 68.55 FPS，此时必须用 GPU/CPU 耗时与预算余量判断，不能断言"没有优化空间"）。

---

## 8. 大幅重构方案（本轮重点）

用户方向是"极致性能优先、接受大重构"。以下三个方案按**是否改变画质**分开，收益都从实测占比与实测隔离量推算，不把多个相关项相乘或相加成承诺。

### 方案 A｜共享 scratch 的双帧在途（不改画质、不改算法）—— 首选

**改变什么**：`FrameGraphResourceManager` 的 scratch 生命周期从"每帧一份、fence 后退休"改为"跨在途帧共享、按 queue 提交顺序退休"；`GPUCommandContext.#releaseBuffers` 的 `submittedTransientBytes` 从"逻辑租约总和"改为"真实物理占用集合"；`FrameCoordinator.canBeginFrame` 用物理占用做门槛。temporal/history 角色保持现有 versioned product 的 ping-pong。

**涉及 owner 与消费者**：`FrameCoordinator`（admission）、`GPUCommandContext`（提交/退休）、`FrameGraph`+`FrameGraphResourceManager`（租约与 `release`）、`GPUBufferAllocator`/`GPUTextureAllocator`（`pending` 集合语义）、全部 pass（无改动，只改生命周期）。VT feedback / geometry demand / radiometry 的 readback ring 必须显式排除在"可跨帧共享"之外（它们 CPU map）。

**为什么能减少实际工作**：不减少任何 GPU 工作，**减少 GPU 空转 12.57 ms/帧**。物理 bytes、ALU、samples、atomics、dispatch、pass 数**全部不变**；新增 CPU O(资源数) 登记。

**收益**：模型 17.61 → 22.62 FPS（+28.4%）；实测干净 ABBA **+18.5%**（span 不变）；本轮热状态实测中位 −6.8% / 均值 0（长尾恶化）。**合理预期 +10~20%，理想 +28%，最坏 0 或负（若共享引入串行化）。**
0/50/100%：0% → 0 + 税；50% → +10~12%；100% → +18.5~28.4%。break-even `q > H/gap ≈ 2.4%`。

**风险**：中高（跨 4 个模块的生命周期语义）；**必须**保证：不被 CPU map 的资源才共享、abort/retry 不提前覆盖、跨帧外部持有显式拒绝、device loss 路径完整。长期内存**不增加**（这是与 overlap-512 的关键区别），稳态成本不增加，维护复杂度上升（生命周期不变式要写进 `framegraph/AGENTS.md` 级别的规则）。

### 方案 B｜效果工作率与 output 域解耦（半率 SSSR+AO + 联合上采样）—— 唯一接近 2× 的路径，属质量变化

**改变什么**：让 SSSR 与 XeGTAO 在**半率域执行完整算法**（不删 15 个 Halton 邻居、不减 9 slices、不跳历史条件、不改接受/拒绝条件），用已有的 FSR3/联合双边上采样重建到 1080p，并对 specular、薄边、硬阴影边界保留高频率 guide。

**与"直接降 renderScale"的区别**：后者把材质、几何、阴影、visibility 也一起降了；本方案只降这两个低频信号的工作率，Surface/VSM/FSR3 保持全率。

**为什么能减少实际工作**【实测依据】：SSSR 15.16（固定项 0.556）+ AO main 4.78（固定项 0.029）+ AO denoise 1.14 = 20.49 ms 的像素项 → 半率省 **15.37 ms**。新增 1 个上采样 producer（估 H=1.0 ms，**待验证**）+ guide/history 分辨率域与边缘资格。

**收益**：span 44.22 → **29.85 ms**；若 A 同时生效 → **33.5 FPS（相对 18.32 = +83%）**；若 A 未生效（gap 仍在）→ 23.6 FPS。
0/50/100%：0% → −1 ms（净亏 2.3% GPU）；50% → −6.7 ms；100% → −14.4 ms。break-even `q > 1.0/15.37 = 6.5%`。
**顺带收益**：SSSR+XeGTAO 的瞬态租约从 131.2 → 32.8 MiB，总租约 **215.05 → 116.6 MiB < 128** → **方案 B 自己就会解锁 A 的双帧在途**（这是两者唯一可以叠加的地方，且是资源事实而非收益相加）。

**风险**：**画质/能力变化，按仓库规则须先获用户确认**；必须过像素 oracle（halo、薄边、specular、快速运动、jitter 收敛）；保完整 donor 算法，不得以 FP32→half、跳历史更新或缩输出域冒充同质量收益。

**来源与移植边界（按仓库规则，实施前必须固定）**：本方案**不改** SSSR/XeGTAO 的算法内核（继续用现有 AMD FidelityFX SSSR `SSSR_SOURCE_REVISION c6efa6bf…` 与 Intel XeGTAO 的完整 profile），只改**执行率与重建**。重建端不得自行发明近似滤波器，候选必须固定 revision + license 并映射到本地 owner：

1. 复用仓库已有的 `Fsr3UpscalerRuntime`（EASU 空间重建）——已在设备上跑通、已有 history/guide 通道，适配成本最低；
2. 若 EASU 对半率镜面/薄边不成立，则按"depth/normal/roughness 引导的联合双边上采样"选择成熟实现并固定 revision（例如 Intel XeGTAO 作者仓库中的半率变体、或 AMD SSSR 的 spatial resolve 阶段），逐阶段映射"输入 → 阶段 → 输出 → 失效条件"到本地 owner。

**本轮不 adopt 任何来源**：没有做源级核对、没有 WGSL/CPU oracle、没有真实新主链 GPU 证据，因此只登记为待研究项，不提升任何 adoption 状态。

### 方案 C｜VSM 查询外提（大，需先做真实输入隔离）

**改变什么**：`vsm_sample_directional` 从材质 shader 移到独立 effect-owned pass，产出紧凑可见性，Surface 只读一个标量。
**收益上限**：已测 5.59 ms（12.6%）；但专门化（方案 D）已能拿到 2.9 ms，**外提只剩约 2.7 ms 可争**，还要付 Hquery（≥1 ms）与 16.6 MB 逻辑流量。**净收益 <1 ms 就不启动。**
**结论**：先做 D；C 只有在 D 落地后仍有 ≥2 ms 可争、且最小真实 GPU 输入→输出实验证明 Hquery ≤0.8 ms 时才推进。

### 方案 D｜VSM filter profile 专门化（小改，无质量变化）—— 性价比最高

见 §6.3。已测 **2.9 ms（6.6% GPU）**，新增长期 bytes=0、pass/dispatch 不增，改动集中在 Native program/descriptor identity 与 pipeline 预热。

### 方案 E｜lobe 数按真实接收者选择（微改）

见 §6.2。**0.70 ms + 15.8 MiB 租约**，逻辑改动 1 处（`RendererCore.ts:2698` 的选择条件），风险低。

---

## 9. 优化清单（按收益 × 可信度 × 风险 × 工作量排序）

统一算式：阶段占比 f、局部提速 s → 整帧 GPU 倍数 `1/((1−f)+f/s)`。**pass 局部提速百分比不是整帧提速百分比；相关项收益不相加，只做显式毫秒预算。**

| # | 方案 | 整帧收益（实测/推算） | 可信度 | 风险 / 工作量 | 关键 owner 与消费者 |
| --- | --- | --- | --- | --- | --- |
| 1 | **A 共享 scratch 双帧在途** | +18.5%（实测干净）/ +28.4%（模型）；本轮热态 0~+7% | 高（阈值与 gap 均实测） | 中高 / 大 | FrameCoordinator、GPUCommandContext、FrameGraph、两个 allocator |
| 2 | **D VSM filter profile 专门化** | −2.9 ms GPU = 6.6%；A 生效后 +7% FPS | 高（本轮 F 隔离 + 上轮常量分支实测） | 低 / 中 | Native program identity、`vsm_sampling.ts`、pipeline 预热 |
| 3 | **B 半率 SSSR+AO + 联合上采样** | −15.4 ms GPU；span 44.22→29.85；**+83%（含 A）** | 中（像素项实测，H 未测） | 高 / 大 + **画质变化需授权** | SssrRuntime、XeGtao*、FSR3 上采样、guide/history 域 |
| 4 | **E coat lobe 按接收者选择** | −0.70 ms + −15.8 MiB 租约 | 高（scope 实测） | 低 / 小 | `RendererCore.ts:2698`、SssrRuntime、SsrAbi stride |
| 5 | VSM 查询外提（C） | 上限 2.7 ms，净可能 <1 ms | 低（未隔离 Hquery） | 高 / 大 | NativeSurface、VSM、FrameGraph |
| 6 | VSM 页表按实际需求 dispatch | −1.07 ms（allocate 0.63 + workgen 0.44） | 高（源码按最大容量 dispatch） | 低 / 小 | VsmAllocatePagesPass、HierarchicalWorkGenerator |
| 7 | CPU 热路径（captureFields / descriptor key / 801 product 遍历） | 3.94 ms CPU，**A 生效后 100% 被遮盖** | 中 | 低 / 中 | ScenePublication、Geometry streaming |

---

## 10. 最值得优先实施的 1～3 项、验收与停止条件

### 第 1 项：A（共享 scratch 双帧在途）

- **收益范围**：合理预期 **+10~20% 提交吞吐**，理想 +28.4%（gap 完全归零且 span 不变），最坏 0 或负（共享引入跨帧串行化）。**不改变 GPU 工作、不改变画质。**
- **验收**：同一 ABBA（256 逻辑预算 / 共享 scratch 交替 ×2 轮）下：① `inFlight` 稳定 2 且 `transientInFlightBytes` 不翻倍；② GPU span 与基线差 ≤2%（对照上一轮 42.28/42.67/42.69/42.36 的稳定性）；③ 提交间隔 P50 与 P95 同时下降（P95 不得像 overlap-512 那样恶化到 149 ms）；④ 物理显存不增加（注册 retired 峰值不涨）；⑤ 设备丢失 / abort / retry 路径仍闭合，`release` 后 owner 归零。
- **停止条件**：若 span 抬升 >5% 或 P95 间隔恶化 >20%，停止并改为"缩小租约到 ≤128 MiB"的替代路径（E + 中间产品压缩），不再继续改 admission 语义。

### 第 2 项：D（VSM filter profile 专门化）

- **收益范围**：**2.9 ms GPU（6.6%）**；A 生效后约 **+7% FPS**；A 未生效时约 +5%。
- **验收**：三档 filter（point / stable-pcf / soft-pcss）各预热后逐帧比较：Surface 时间回到 7.1–7.2 ms 量级（对照生产 10.05）；整帧 span 39.6 vs 42.5 量级；**画面数值等价**（同一场景同相机逐像素比对或既有 oracle）；模式切换无 pipeline 卡顿（切换帧不得产生 >16 ms 的 CPU 阻塞）。
- **停止条件**：若编译器/驱动不获益（Surface 无变化）或切换引发 >1 帧的 pipeline 冷编译阻塞，回退，不引入 instance 驱动的 PSO 增长。

### 第 3 项：B（半率 SSSR+AO），需先取得画质授权

- **收益范围**：GPU **−15.4 ms**；单独 span 44.22→29.85 ms（+48% GPU 口径）；与 A 叠加 **≈34 FPS（+83%）**；0% 可避免时净亏 2.3%（H）。
- **验收**：① 保完整 donor 算法（15 邻居、9 slices、历史条件全保留）；② 像素 oracle：halo、薄边、specular 高频、快速运动重影、jitter 收敛；③ 半率域的 history/guide 分辨率域与重投影一致性；④ 租约必须落到 ≤128 MiB（否则拿不到 A 的叠加收益）；⑤ 与全率基线做同相机 A/B 图集存档。
- **停止条件**：若像素 oracle 出现可感知的薄边/镜面断裂且无法用 guide 修复，或 H 超过 2 ms（净收益 <13.4 ms 且租约未达 128 MiB），停止，不降级为"删邻居/减 slices"的伪同质量版本。

---

## 11. 不值得做、收益很小或证据不足

| 方向 | 结论与依据 |
| --- | --- |
| 合并 dispatch / megakernel / 减少 bind group | **实测上限 <1 ms**：整帧未被 scope 覆盖的 copy/clear/间隙只有 1.48 ms（3.3%），空 dispatch 约 0.03 ms/个；主要 pass 的固定项 <0.6 ms（SSSR 0.556、AO 0.029）。 |
| 降低 SSSR 中间产品带宽 | **当前不是带宽瓶颈**：按注册产品尺寸**估算** SSSR 每帧读写量级 300–600 MB → 18 FPS 时 ≈6–11 GB/s，远低于该适配器 ~192 GB/s；它影响的是**租约/在途**，不是 GPU 时间。作为 A 的辅助手段有价值，不能当 GPU 提速方案。 |
| "把预算调到 512 MiB" 当作产品方案 | **实测有害**：gap 归零但 span +15%、P95 间隔 149 ms、物理瞬态翻倍；4 GB 设备不可接受。 |
| 减少 VSM PCF tap 数（stable→point） | **实测只省 1.4 ms**，且改变画质；真正的成本在动态大分支的 liveness（2.9 ms），应做 D 而不是减 tap。 |
| CPU 微优化（captureFields、descriptor key、801 product 遍历） | 同步 CPU 3.94 ms 已被 GPU 44 ms 完全遮盖；A 生效后 100% 隐藏。**收益不能与 A 重复申报**。 |
| FSR3 RCAS / luma 在 1:1 下的多余工作 | 0.21 + 0.35 ms；属 Native AA 完整链路，单独摘除收益 <0.6 ms 且改变锐度/稳定性。 |
| 把 AO 从 Ultra 降到 High 当"优化" | 那是质量档位变化（9→3 slices），不是实现优化；应在质量预算里讨论，不计入优化收益。 |
| 用 dispatch 数 / 源码复杂度推断瓶颈 | 本轮已证明：coat lobe 的 4 个空 dispatch 合计 0.13 ms，而单个 Surface pass 内联查询是 5.59 ms。**dispatch 数与耗时无单调关系。** |
| GI 相关优化 | 本轮 GI-on 独立档可运行（62.59 ms / 10.78 FPS）；主基线默认关闭，不进入本轮 FPS 主线。 |

---

## 12. 局限与未覆盖

1. 单机单适配器，未做跨设备；未锁频、未隔离驱动缓存与后台负载；`nvidia-smi` 1 s 采样的时钟 p50 在 300–1350 MHz 间跳变，**绝对毫秒只在窗口内可比**，跨窗口结论用 owner 时钟参考归一。
2. **presented FPS 不可测**（无独立 compositor/present 计数）；`rAF FPS ≠ submitted FPS ≠ presented FPS`。
3. 诊断本身有开销（Off 18.32 vs capture 16.78 FPS，−8.4%），GPU span 已含该税，**不能从 span 中精确扣除**。
4. 租约分解用编译后 FrameGraph dump 的声明尺寸（live 声明合计 250.65 MiB）与实测 215.05 MiB 有 35.6 MiB 差异（分配器复用/释放顺序），**逐资源数值可信，总和以实测为准**。
5. 慢帧只做了逐 owner 增长分解与传感器对照，**没有 GPU 频率直方图/抢占计数**，因此"频率与全局抢占"仍是一个未完全证伪的假设；下一步实验：同一窗口内以 `nvidia-smi --loop-ms=100` 采样并与逐帧 span 对齐，或在驱动层锁频后重跑 top-5% 慢帧分解。
6. 未测后台节流（页面全程 visible）、未测多 view、未测 device loss 恢复、未测长时间（>10 min）稳态漂移。
7. 半率方案的 H（上采样成本）与租约落地值是**推算**，必须用最小真实 GPU 输入→输出实验先行确认。
