---
state: history
verifies:
  files:
    - validation/tools/dungeon-runtime-ablation.mjs
    - validation/tools/dungeon-runtime-ablation-report.mjs
    - validation/tools/dungeon-runtime-cost-model.mjs
    - validation/tools/dungeon-runtime-tail.mjs
    - validation/tools/dungeon-runtime-analysis.mjs
    - validation/tools/analyze-dungeon-runtime.mjs
    - examples/shared/devtools-host.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/gpu/GPUBufferAllocator.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/shaders/sssr_prefilter.ts
    - engine/src/shaders/sssr_classify.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulatePass.ts
    - engine/src/render/vsm/VsmAllocatePagesPass.ts
    - engine/src/shaders/native_surface.ts
---

# 完整 Dungeon 运行性能分析：瓶颈定位与架构级优化空间

日期 2026-11-05，GMT+8。源码快照 `3e1a83f3649ce018934b8f73d83bb2048e290cd8`。生产渲染源码未修改、未提交、未推送。

本文是**第二轮**实机诊断。工作区已存在同 revision 的 `docs/performance/2026-11-05-dungeon-runtime-analysis.md` 及两个诊断脚本和 808 MB 原始采样，本文**复用其原始 capture 与公开 devtools/GPU query 通道**，不覆盖、不修改这些文件；本轮新增 4 个诊断脚本并重新采样。第一轮已有结论若被本轮复核推翻或细化，会明确标出。全文严格区分 **【实测】/【源码可推导】/【待验证】**，不授予正式性能、画质或跨设备资格。

---

## 1. 结论（先给答案）

**限制 FPS 的不是某一个 shader，而是「GPU 像素工作 42–43 ms」＋「12.9 ms 的帧间空隙」串行相加。** 后者本轮被证明是一个**离散的 admission 阈值**，不是模糊的 CPU/queue 开销：

- 【实测】默认单帧 `submittedTransientBytes = 215.1 MiB`，预算 256 MiB，`2×215.1 > 256` → `FrameCoordinator` 只允许 **1 帧在途**。GPU start interval 55.85 ms，command-span 42.96 ms，差 **12.89 ms**。
- 【实测】只要单帧 lease 降到 ≤128 MiB（关 SSSR+AO = 99.6 MiB、renderScale 0.5 = 71.1 MiB），或临时把预算调到 512 MiB，**gap 立刻从 12.9 ms 掉到 0.14 ms，实际 2 帧在途**。关 SSSR+AO 的提交 FPS 18.32 → 36.62；纯扩预算的干净 ABBA（全程 1350 MHz）19.30/19.82 → 23.49/23.48 FPS，GPU span 42.28–42.69 ms **不变**。
- 【源码可推导 + 实测】公开的 `admissionProfile: "throughput"` **无效**：它只把帧数上限 2→3，不改 256 MiB 预算门槛。实测 gap 12.42 ms、仍 1 帧在途、FPS 16.65（低于默认）。这排除了「调个开关就能拿到收益」的捷径。

**因此第一优先级是一个跨 FrameGraph / allocator / FrameCoordinator 的大重构**：把稳态单帧不可复用瞬态压到 ≤128 MiB，或把 admission 计账从「逻辑 lease 总和」改为「真实物理重叠集合」，让双帧在途在**现有 256 MiB 预算内**自然发生。目标 +20~30% 提交吞吐，不增加物理内存、不改 GPU 算法。这比第一轮报告的「临时扩预算 +216 MiB 换 +21.7%」更优，且后者在本轮热状态下还出现 GPU span 48.6→56.4 ms、P95 205 ms 的恶化，不能直接当生产方案。

**GPU 内部没有隐藏的大块空闲工作。** 【实测】1 / 0.75 / 0.5 三档分辨率下，主要 owner 的时间几乎严格线性于像素数（SSSR R²=0.999、Surface R²=0.999、AO main R²≈1.00），固定项仅 0.03–0.56 ms；native scope 求和与按原始起止求区间并集相等，说明整帧是**纯串行 pass 链、无重叠**。SSSR 34.5%、NativeSurface 23.9%、XeGTAO main 11.3%、FSR3 Accumulate 4.2%。**减少 dispatch 数、合并 megakernel、去掉若干空 pass 这类固定开销优化，实测上限不到 1 ms，不值得作为主线。**

**同质量下不存在翻倍。** 【推算】60 FPS 需 GPU 从 42.96 ms 降到 16.67 ms，即删除 **61.2%** 的 GPU 时间；已测得 + 中等可信的组合模型上限约 **23–28 FPS**。唯一有实测依据的接近翻倍路径是**把 SSSR/AO 的效果工作率与输出域解耦**（半率执行 + 联合上采样），模型给 **32.7–34.6 FPS**，但这是**质量/能力变化，必须先获用户授权并通过像素 oracle**，不能写成同质量优化。

**100–300 ms 卡顿不是某个 pass 的实现错误。** 【实测】把 384/256 个原始 GPU 帧按慢帧 top 5% 与常态帧对比，post-motion 慢帧里 SSSR +28.44 ms、Surface +15.95 ms、AO +13.75 ms、FSR3 +6.19 ms **同时等比伸长**，未覆盖区间只有 3.03 ms，queue 完成观察同步升到 141.6 ms。指向 GPU 频率/热降频/全局抢占，以及流入期 VT；不能把长尾判给某个 shader bug。

---

## 2. 环境、场景与测量可信度

| 项目 | 实际条件 |
| --- | --- |
| 页面 | `http://localhost:5173/integrated/dungeon-warkarma-texture-compression/index.html?devtools=1`；本轮重启 examples Vite 源码宿主，代码指纹前后一致 |
| 源码 | `3e1a83f3`，`git status` 仅 7 个未跟踪诊断/报告文件（3 个本轮之前已存在、4 个本轮新建），无生产源码改动 |
| GPU / driver | NVIDIA GeForce GTX 1650 Ti，4096 MiB；deviceId 8085，Chrome 报 32.0.15.8142（NVIDIA 581.42），Turing |
| 浏览器 | Chrome 156.0.8078.80，`--enable-unsafe-webgpu`，playwright `launch` 独立 profile，GPU 页面**串行**运行 |
| 画布 | CSS/output/internal 全 1920×1080，DPR=1，renderScale=1；页面 visible，未测后台节流 |
| 显示 | OS 72 Hz，rAF P50 约 13.88 ms；**presented FPS 不可测**，无 compositor/presentation 独立计数 |
| 场景 | 86,875 source triangles、842 primitives、33 materials、24 images、801 shared Geometry Products；playground seed `0x5741524b` 保留 |
| 资产身份 | manifest source SHA256 `c46457ba4427a73d4901eacfc2589ac7267ca4691048720681a6011c85438c00` |
| 相机 | P0 默认 position `[81.34296696,72.89780418,81.71560356]`，target `[2.33553057,7.05827385,-0.51794346]`，FOV 60°；P1 近景 `[6,9,12]` |
| 效果 | VSM stable-PCF、Ultra XeGTAO/3 denoise、Balanced SSSR、FSR3 Native AA + jitter、physical sky + aerial；Bloom 关；**Surfel GI 主基线关** |
| 预算 | 示例 `target-4gb`：API envelope 2 GiB、non-geometry reserve 1408 MiB、geometry cap 512 MiB；是合同上限，不是实际占用 |
| 加载 | 本轮 firstUseful 8.61–10.14 s、fullQuality 10.31–11.91 s；**这些不计入稳定帧指标** |

**热与频率是最大混淆变量。** 采样跨 86–91 °C，`sw_thermal_slowdown=Active`，频率 1350 → 315 MHz。本轮组合实验第二轮默认 GPU span 51.49 ms @1005 MHz（第一轮 42.96 ms @1350 MHz），而 `all-off`、`no-sssr-ao-temporal` 等窗口仍保持 1350 MHz。因此**定量结论只取 ≥1300 MHz 的窗口**，第二轮只用于验证方向一致性；第一轮 2026-11-04 的 overlap ABBA 全程 1350 MHz，是最干净的因果证据。未锁频、未隔离驱动冷缓存、未测进程独占物理 VRAM。连续帧存在时间相关性，样本数不等于独立实验数，未计算置信区间，以重复窗口范围限定结论。

**诊断开销**：【实测，第一轮】Off 19.15 FPS vs 完整 capture 18.49 FPS（约 3.5%），CPU P50 3.27 → 4.37 ms；command-span-only 41.84 ms vs full 42.13 ms。只作范围判断，不当可精确扣除的常量。

**计时边界**：GPU command-span（scope 227）是 encoder 首尾两标记间的 timestamp，含其中 copy/clear/间隙，不含 span 前 queue 上传、浏览器合成/展示；`onSubmittedWorkDone` 的 submit→Promise 是 host wall，**不是 GPU 执行时间**；CPU render-call 是同步准备/编码/提交部分，不含异步续作。`rAF cadence ≠ submitted FPS ≠ presented FPS`。整适配器显存约 2.7 GiB（GI-on 约 3.7 GiB）含其他进程，注册资源 accounting 是 logical footprint，两者都**不等于**本场景物理 VRAM。

---

## 3. 可复现运行命令与原始产物

本轮新增（4 个，纯诊断）：

| 脚本 | 作用 |
| --- | --- |
| `validation/tools/dungeon-runtime-ablation.mjs` | 组合消融 + admission 单变量实验；ABBA 交错、每变体 off 窗口 + 64 帧 GPU capture、public `setEffects` 与一次性页面内预算覆盖 |
| `validation/tools/dungeon-runtime-ablation-report.mjs` | 从原始 capture/observation 汇总 span、逐 owner、gap、传感器、像素斜率 |
| `validation/tools/dungeon-runtime-tail.mjs` | 从 808 MB 原始 capture 按帧分解慢帧 top 5% 的各 owner 增长 |
| `validation/tools/dungeon-runtime-cost-model.mjs` | Amdahl、像素固定/斜率分解、0/50/100% 与组合时间预算模型 |

复用：`validation/tools/dungeon-runtime-analysis.mjs`、`validation/tools/analyze-dungeon-runtime.mjs`、`tools/gpu-oracle/browser.mjs`、公开 `rendererDevTools`、已有 GPU query ring 与 command-span。**未新建计时框架。**

```bash
# 终端 A：已存在 5173 宿主可跳过
cd examples && node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173 --strictPort

# 终端 B：仓库根目录，逐条串行执行（每条关闭 Chrome 后再下一条）
node validation/tools/dungeon-runtime-analysis.mjs --suite pilot --rounds 2 --frames 128 --window-ms 6000 --warmup 120 --out .local/validation/dungeon-runtime-2026-11-05/recheck
node validation/tools/analyze-dungeon-runtime.mjs .local/validation/dungeon-runtime-2026-11-05
node validation/tools/dungeon-runtime-ablation.mjs --rounds 2 --frames 64 --warmup 60 --window-ms 3000 --out .local/validation/dungeon-runtime-2026-11-05/ablation
node validation/tools/dungeon-runtime-ablation-report.mjs .local/validation/dungeon-runtime-2026-11-05/ablation
node validation/tools/dungeon-runtime-tail.mjs
node validation/tools/dungeon-runtime-cost-model.mjs .local/validation/dungeon-runtime-2026-11-05
```

第一轮完整序列（baseline / lifecycle / motion / profile / facts / span / overlap / vsm / vsm-specialize / gi 等）见 `docs/performance/2026-11-05-dungeon-runtime-analysis.md` §3；本轮未重复全部加载密集的 suite，直接复用其原始 capture。

**原始采样目录**（`.local` 忽略，不提交）：

| 路径 | 内容 |
| --- | --- |
| `.local/validation/dungeon-runtime-2026-11-05/recheck/` | 本轮基线复核：2×(off + 128 帧 capture) + work facts，`analysis.json` |
| `.local/validation/dungeon-runtime-2026-11-05/ablation/` | 本轮组合消融：22 变体窗口、每窗口 `.capture.json` 原始 timestamps、`report.json`（含 negotiated lease / inFlight / 传感器）、`summary.json` |
| `.local/validation/dungeon-runtime-2026-11-05/cost-model.json` | 成本模型推算结果 |
| `.local/validation/dungeon-runtime-2026-11-05/tail-attribution.json` | 慢帧逐 owner 增长分解 |
| `.local/validation/dungeon-runtime-2026-11-04/` | 第一轮 808 MB 原始数据、`analysis.json`、`pooled.json`、GI/lifecycle/motion/profile/facts/overlap/vsm 各 suite |

本轮两次实验 `errors=0`、`completed=true`、`sourceUnchanged=true`，结束纹理/几何 owner 归零。

---

## 4. 基线表

单位 ms；三元组为 P50/P95/P99。GPU 与 Off 是独立窗口，不能逐帧相减。

| 场景 | 提交数/轮数 | submitted FPS | 提交间隔 n; P50/P95/P99 | CPU 同步 P50/P95 | GPU span n; P50/P95/P99 | 频率 |
| --- | --- | ---: | --- | --- | --- | --- |
| P0 静止 Off（第一轮 pooled） | 345/3 | 19.15 | 342; 52.01/54.01/57.30 | 3.27/4.40 | 未开启 | ~1350 |
| P0 静止 capture（第一轮 pooled） | 390/3 | 18.49 | 387; 53.71/56.43/59.01 | 4.37/5.76 | 384; 42.78/44.19/45.62 | ~1350 |
| **P0 静止 Off（本轮复核）** | 217/2 | **19.31 / 16.83** | — / P95 54.36 / 89.29 | 3.62 / 3.04 | 未开启 | 1350 |
| **P0 静止 capture（本轮复核）** | 271/2 | 18.45 / 17.55 | — | 4.79 / 4.25 | 128×2; **42.19 / 42.54**, P95 44.73 / 68.60 | 1350 |
| **P0 静止 capture（本轮组合实验 all-on-0）** | 64 | 18.32（off） | 55.85 start interval | 3.6–4.8 | 64; **42.96/44.26/—** | 1350 |
| P1 近景无流入 capture | 275/2 | 16.09 | 273; 61.97/64.79/67.52 | 4.39/6.91 | 256; 51.22/52.58/53.70 | 1185–1275 |
| 移动 6 s ×3 Off | 257/3 | 14.25 | 254; 62.91/108.84/198.70 | 例子门控无样本 | 未开启 | 变频 |
| 停止后预热 90 帧 capture | 420/3 | 16.08 | 417; 56.90/88.69/207.71 | 4.19/5.44 | 384; 46.24/77.75/198.15 | 变频 |
| resize 1280×720 稳定 | — | 41.73 / 33.90 | — | — | 22.14 / 23.31 | 765 / 1095 |
| 返回 1080p 稳定 | — | 15.88 / 14.73 | — | — | 46.14 / 49.34 | 1200 |
| **GI-on（独立，Balanced preset）** | 75/1 | **12.49** | — | Scene+View+Execute 约 4 ms 量级，另 async 准备 wall 6.91 ms P50 | 64; **59.70/69.00/71.26**，SurfelGI 阶段 16.59/18.35/19.22 | — |

GI-on 完整场景成功运行，无 OOM / device loss，未缩场景、未降分辨率或 preset；注册资源峰值约 915.5 MiB、整适配器显存约 3.7 GiB。**这不构成 GTX 1650 Ti 4 GB 全场景全效果保证。**

**慢帧与跳帧**：主基线 342 个提交间隔中 337 个 >50 ms、0 个 >100 ms，最长 62.28 ms；移动 254 间隔中 18 个 >100 ms、最长 369.26 ms；停止后恢复 290 间隔中 13 个 >100 ms、最长 239.28 ms。GPU capture 慢帧 P99 达 198–207 ms。三轮 P0 Off 的 completion-deferred ticks 分别 457/453/455、publication-deferred 增量 0 → 直接指向 GPU 完成背压。主基线与运行窗口**无 >50 ms JS long task**；初始化最长 460 ms。CPU profile：V8 抽样 GC 约 116 ms，主线程 MajorGC 最长 19.8 ms；`captureFields` 111 ms、`residency feedback` 143 ms、descriptor 编码 81 ms 为可归名热点。**有 CPU 热路径与 GC 改善空间，但解释不了 100–300 ms 的 GPU span 尾部。**

**命令与资源**：【实测，第一轮】每提交约 101 compute pass、11 render pass、105 direct + 48 indirect = 153 dispatch、1 encoder/submit、48 buffer copy、2 texture copy、1 texture→buffer copy、62 clear、41 writeBuffer、3 mapAsync、1 `onSubmittedWorkDone`、约 8 bindGroup 创建、0 pipeline 创建。注册资源约 **697.8 MiB**，初始峰值 714.2 MiB，生命周期最高 773.7 MiB；其中 **215.05 MiB 是 fence-pending/retired 瞬态**（CPU 拿到 completion 后可归还），owner 约 SSSR 198.3 MiB、NativeTemporalSeed 102.8 MiB、FSR3 75.1 MiB、VT atlas 53.6 MiB；shared transient texture 143.9 MiB + buffer 71.2 MiB = **215.1 MiB，与每帧 lease 完全吻合**。近景首次流入 VT logical 上传 818 MiB、BC 页 copy 7.297 MiB，最终 resident 29.1 MiB / 1470 页，evictions/reloads 均 0；随后移动窗口上传增量 0。

---

## 5. 主要 CPU / GPU 热点表

384（第一轮）/ 64×2（本轮）帧按拓扑归属汇总；占比用**同一组样本的 owner mean / 该组 command-span 42.96 ms（P50，与均值差 <1%）**，不用中位数之和。Amdahl 列是「该 owner 完全免费」或「局部提速 2×」的**整帧 GPU 倍数上限**，不是可兑现收益。

| GPU owner / 阶段 | mean ms | 整帧占比 | P50/P95 本轮 | 完全免费上限 | 局部 2× 上限 | 像素斜率 b (ms/全率) / 固定 a (ms) / R² |
| --- | ---: | ---: | --- | ---: | ---: | --- |
| SssrRuntime | 14.83 | **34.5%** | 14.49 / 15.0 | 1.527× | 1.209× | 14.12 / 0.556 / 0.999 |
| NativeSurface | 10.25 | **23.9%** | 10.01 / 10.99 | 1.313× | 1.135× | 9.577 / 0.474 / 0.999 |
| XeGtaoMainPass (+ denoise 1.13) | 4.86 + 1.13 | **11.3% + 2.6%** | 4.73 / — | 1.128× | 1.060× | 4.754 / 0.029 / 1.000 |
| Fsr3AccumulatePass | 1.81 | 4.2% | 1.77 / — | 1.044× | 1.022× | **0.013 / 1.780 / 0.858** |
| VsmReceiverDemandPass | 1.22 | 2.8% | 1.04 / — | 1.029× | 1.014× | 0.999 / 0.106 / 0.890 |
| FSR3 其余 + NativeTemporalSeed | ≈2.9 | 6.7% | — | — | — | 随内部像素率 |
| VsmAllocatePagesPass | 0.63 | 1.5% | 0.63 | — | — | **−0.003 / 0.632 / 0.839** |
| HierarchicalWorkGenerator | 0.44 | 1.0% | 0.43 | — | — | **−0.012 / 0.436 / 0.746** |
| Visibility + HZB | 1.08 | 2.7% | 0.75 + 0.33 | — | — | 0.238 / 0.100 / 0.980 |
| Sky / Aerial / Present | 0.76 | 1.8% | — | — | — | Present 恒定 0.290 |
| **整帧 span** | **42.96** | 100% | 42.96 / 44.26 | — | — | **35.81 / 6.724 / 1.000** |
| 未被 native scope 覆盖 | 1.5–1.9 | 3.5% | — | — | — | copy / clear / 标记间隙 |

**两条硬结论**：
1. SSSR、Surface、AO 的固定项 <0.6 ms，全部成本随像素数走。任何「少几个 dispatch / 少建几个 bind group」的方案，可省上限 <1 ms。
2. 真正与分辨率**无关**的是 `Fsr3AccumulatePass` 1.78 ms（output 1080p 恒定）、`VsmAllocatePagesPass` 0.63 ms、`HierarchicalWorkGenerator` 0.44 ms、`Present` 0.29 ms，合计约 **3.1 ms 的 output-rate / 容量级地板**。

**慢帧贡献**（`tail-attribution.json`，top 5% 帧 vs 常态帧的 owner 增长 ms）：

| 集合 | 帧数 | span P50/P95/P99/max | 慢帧 span mean | 慢帧增长最大项 | uncovered |
| --- | ---: | --- | ---: | --- | ---: |
| steady-P0 | 384 | 42.78/44.19/45.62/48.51 | 44.95 | Surface +0.87、SSSR +0.55、AO +0.29 | 1.59 |
| steady-P1 | 384 | 50.91/52.59/84.24/286.31 | 73.76 | **SSSR +9.58**、Surface +2.96、AO +2.72、FSR3 +1.83 | 1.93 |
| post-motion | 384 | 46.24/77.75/198.15/251.11 | 135.24 | **SSSR +28.44**、Surface +15.95、AO +13.75、FSR3 +6.19 | 3.03 |
| motion | 256 | 52.50/78.00/187.09/204.14 | 129.09 | **SSSR +25.77**、AO +13.57、Surface +6.89、FSR3 +6.01 | 2.69 |

慢帧里所有像素阶段等比伸长、未覆盖区间很小、completion 观察同步到 135–142 ms → **全局频率/调度因素，而非单一 pass 错误**。

---

## 6. 热点：测量证据 → 源码原因 → 成本推算

### 6.1 H1｜帧间空隙 = 256 MiB 在途预算的离散阈值（最高优先级）

**调用链**：`examples/shared/frame-pacing.ts` rAF/ready → `RendererCore.render` admission → `FrameCoordinator.canBeginFrame` → `GPUCommandContext.finish` / queue submit / `gpuDone` → `FrameGraphResourceManager.finish` → `GPUBufferAllocator.release` / `GPUTextureAllocator.release` → 完成退休 → ready 重试。

**【实测】阈值表**（本轮 `summary.json` 的 `negotiated.coordinator`，全部为同一页面 ABBA）：

| 变体 | 单帧 lease MiB | 2×lease ≤ 预算 | 实际 inFlight | GPU span | GPU start interval | gap | submitted FPS |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| all-on | 215.1 | ✗ (256) | 1 | 42.96 | 55.85 | **12.89** | 18.32 |
| `profile-throughput` | 215.1 | ✗ | 1 | 43.21 | 55.63 | **12.42** | 16.65 |
| no-sssr | 136.0 | ✗ (272) | 1 | 27.20 | 39.14 | 11.94 | 23.60 |
| no-ao | 178.7 | ✗ (357) | 1 | 38.92 | 50.86 | 11.94 | 19.91 |
| scale75 | 137.7 | ✗ (275) | 1 | 27.70 | 40.81 | 13.11 | 19.65 |
| **overlap-512** | 215.1 | ✓ (512) | **2** | 48.60 | 48.74 | **0.14** | 19.65 |
| **no-sssr-ao** | **99.6** | ✓ (199) | **2** | 22.88 | 23.01 | **0.14** | **36.62** |
| no-sssr-ao-temporal | 39.6 | ✓ | 2 | 15.17 | 15.33 | 0.16 | 52.25 |
| scale50 | 71.1 | ✓ | 2 | 18.05 | 18.33 | 0.28 | 43.85 |
| all-off | 39.6 | ✓ | 1 | 10.47 | 14.03 | 3.56 | 68.55 |

`all-off` 的 3.56 ms 不是 admission 拒绝：GPU 10.47 ms + 3.56 ≈ 13.9 ms，正好一个 72 Hz rAF 周期，是显示节奏封顶。

第一轮干净的 ABBA（**全程 1350 MHz**）：预算 256→512→512→256 得 Off FPS **19.82 → 23.49 → 23.48 → 19.30**，GPU span **42.28 / 42.67 / 42.69 / 42.36 不变**，start interval **53.52 → 42.79 → 42.84 → 52.76**。这是因果最强的证据：吞吐改善完全来自 gap 消除。本轮 `overlap-512` 在 90 °C / 1215 MHz 下 GPU span 升到 48.60、P95 112.5 ms，说明**单纯扩深度在热状态下会放大 GPU 帧时与完成延迟**（第一轮 completion observation P50 48 → 81 ms），不能直接当生产方案。

**【源码可推导】根因**：
- `FrameCoordinator.ts:45` `transientOverlapBudget = 256 MiB`；`canBeginFrame`（:76–84）同时要求 `inFlight.size < limit` 与 `transientInFlightBytes + nextTransientBytes <= budget`。215.1×2 > 256 → 第二帧被拒。
- `FRAME_ADMISSION_LIMITS = { latency: 2, throughput: 3 }`（:21）；`admissionProfile`（:89）只改帧数上限，**不碰预算** → 公开开关必然无效，实测确认。
- `GPUCommandContext.createFrameGraphContext`（:186）**每帧 new 一个 `FrameGraphResourceManager(device, this.gpuDone)`**，资源池按帧隔离；`#releaseBuffers(reuseAfter)`（:603）把 `Σ graphResources.leasedBytes + Σ transientBuffers.size` 记为 `submittedTransientBytes`，注释明写「CPU descriptor footprint retained behind this submission's exact fence」。
- `FrameGraph.ts:433` `leasedBytes` 把 `pooledBuffers/pooledTextures/availableBuffers/availableTextures` 全部相加 —— 是**逻辑 lease 总和**，不是真实物理重叠集合；`finish()`（:668）把所有资源 `release(..., this.reuseAfter)` 带 fence 退休。
- `GPUBufferAllocator.release`（:108）与 `GPUTextureAllocator.release`（:82）把资源放进 `pending`，等 `reuseAfter.then(...)` 才进可复用集合。`GPUCommandContext.finish`（:495）每帧调一次 `queue.onSubmittedWorkDone()` 作为 fence。

**结论**：同一 GPU queue 上，后续命令对同一 scratch 的访问顺序由 queue 保证；只要资源不被 CPU map/readback、不 destroy、无跨帧外部持有、abort/retry 不提前覆盖，**下一帧无需等 CPU 观察 fence 就能复用**。当前把「CPU 拿到完成通知」当成资源可复用条件，又把「每帧逻辑 lease 之和」当成物理并发集合，是过度保守的计账。

**成本卡与收益模型**：
- GPU bytes / ALU / samples / atomics / barriers / dispatch / pass **全部不变**；新增 CPU O(资源数) 的读写域登记与身份校验。
- 两条实现路径：(a) 把稳态单帧不可复用瞬态从 215.1 MiB 降到 **≤128 MiB**（同时减少中间 product 写读）；(b) 改 admission 计账为真实物理集合，允许同 queue 顺序复用。
- 【实测/推算】`Tsubmit = Tgpu + gap`；`gap = 12.89 ms`。0/50/100% 消除 gap 且新 host 税 H=0：55.85 / 49.41 / 42.96 ms → **17.9 / 20.2 / 23.3 FPS**。break-even `q×12.89 > H`。以首轮 1350 MHz 基线 19.15 FPS 计，目标 **+20~30%**。
- 理想：物理瞬态不增加、completion 延迟不恶化；预期：仍需少量不可共享 UBO/staging/output，且双帧在途本身增加输入延迟；最坏：仍需第二套 215 MiB 或回到完成背压。
- **瓶颈转移**：gap 消除后 CPU 准备（3.3 ms）被 GPU 43 ms 完全遮盖，此时再做 CPU 微优化几乎不涨 FPS；必须动 GPU 像素工作才能继续。

### 6.2 H2｜SSSR：34.5% GPU，且是「像素 × 密集超越函数」的真实成本

**链路**：Native material/lighting 唯一 writer 写 packed receiver + opaque HDR → `SssrRuntime.encode` 深度 mips/noise → 每 lobe classify → args → intersect → reproject → 全屏 raw 初始化 copy → prefilter → resolve → finish 替换环境 specular 并写 history → sky/aerial/FSR3 消费。

**【实测】**：14.83 ms mean（34.5%）；base prefilter/reproject/intersect/resolve P50 约 4.21/3.69/2.23/2.14 ms。每视角 32 帧实际 counter：P0 平均 797,752 rays、21,626.6 active tiles；P1 820,267 rays、20,458.5 tiles；全屏 32,400 tiles → base 降噪覆盖约 66.7%/63.1% tile 域。coat rays/tiles 为 0，但 classify 与初始化仍执行。像素斜率 14.12 ms/全率、固定 0.556 ms、R²=0.999 → **没有可轻易剥离的固定税**。

**【源码可推导】**：`SssrRuntime.ts:865–1005` 每个 lobe 先全屏 tile 域 `classify`（`dispatchCommon(x=tilesX, y=tilesY)`），再 `intersect/reproject/prefilter/resolve` 走 `dispatchWorkgroupsIndirect(set.args)` —— **追踪/降噪已按 active tiles 驱动，不是全容量盲跑**。`sssr_prefilter.ts` 每 tile 一个 64-lane workgroup，每 lane 4 次 halo 加载（`sssr_receiver` + `textureLoad(statistics)` + radiance + normal，共 256 元素/tile，P0 约 553.6 万 halo 元素），随后 15 个 Halton 邻居，每邻居含 `pow(·,512)`、`exp`、`exp`、`length`。`SssrRuntime.ts:750–760` 的容量公式 `(32*lobeCount + 38)*pixels` ≈ 102 B/px ≈ 211 MB @1080p，对应注册资源中 SSSR 198.3 MiB；其中 radiance/statistics ping-pong、normalHistory、depthHistory、reprojected、prefilterVariance、rayLength 都是**全分辨率中间 product**。

**这不是实现错误**。空 dispatch 约 0.03 ms/个；全屏 raw 初始化 copy 有真实 consumer（inactive tile 提供 environment halo）。9×9 矩可分离、classify subgroup 压缩、indirect 紧凑都已存在，不能当新方案重复申报。

**成本推算（D，大重构、待验证）**：保同一 FP32 donor 算法（15 邻居、两候选/repair、矩/clip/历史全保留），把 guide/资格/linear-depth 的重复解码改为明确的 effect-owned 需求，比较三种物理执行：invocation 内复用、同 tile 协作重排、有真实双 consumer 的紧凑准备产品。若准备每像素 linear depth 4B + guide 8B + 资格 4B，则新增 16P ≈ 31.6 MiB、至少一次写 + 多个 consumer 读、1 pass + barrier；`sssr_receiver()` 源级返回完整 struct，但编译器可能 DCE 不用字段，**没有证据证明实际每次读 32 B**，必须先做编译/最小 GPU 验证。
`Tnew = 42.96 − q·R + H`，R=3–6 ms 是**待实验假设**、H=0.3–1.2 ms。q=0 必亏 H；50% 净省 0.3–2.7 ms；100% 净省 1.8–5.7 ms；break-even `q > H/R`。规划净收益 2–5 ms（整帧 GPU 5–12%），**不是承诺**。若 DCE 已消除大部分字段读取，立即放弃物化方案。

### 6.3 H3｜NativeSurface 23.9%，阴影消费内联且有 2.9 ms 编译 profile 税

**链路**：最终 depth → `VsmReceiverDemandPass` → allocation/dirty 页/raster → `VsmSamplingPublicationPass` 生成完整 descriptor → FinalPixel lighting directory → `native_surface.ts:918 vsm_sample_directional` → 最终 Sun BRDF/HDR；同 pass 还消费 XeGTAO、GI、环境、材质与 visibility。

**【实测】**：Surface 10.25 ms mean（23.9%），像素斜率 9.577 ms/全率、固定 0.474 ms。第一轮合法 filter ABBA：stable-PCF Surface 10.01/10.12 ms，point 8.56/8.55 ms，整帧只 42.7→41.3 ms —— **少 tap 只解释约 1.4 ms**。Native slice E（unit sun+IBL）3.98 ms、F（真实 sun 不采阴影）4.16 ms、G（生产）9.98 ms；F→G 差 5.82 ms 含编译器 liveness/依赖变化，不能写成「PCF 纯耗时」。

**【实测，最有价值的隔离】**：一次性页面只把 `vsm_sample_query` 内 `let mode = vsm_constants.control.z` 替换为常量 1（保持已选 stable-PCF），2×128 帧 GPU P50 **39.62/39.60 ms**、Surface 7.14/7.14 ms；恢复原 shader 128 帧为 **42.53 ms**、Surface 10.05 ms，SSSR 14.64 对 14.54 ms，采样频率主要 1350 MHz。证明**动态滤波大分支存在可观编译/执行关联成本**；无 native ISA/occupancy 数据，不断言具体是寄存器 spill 或驱动 bug。

**成本推算（B，有限专门化）**：把 filterMode 纳入有限 Native program/descriptor identity，分别预热 point / stable-pcf / soft-pcss 三个完整算法 profile；模式切换走已有 candidate→ready→commit/abort，全部消费者同帧切换，禁止 instance 数驱动 PSO 数量。GPU 新增长期 bytes=0、pass/dispatch 不增，删除非选中分支及其 liveness；CPU/driver 增加有限 pipeline 冷编译与缓存。0/50/100% 消除已识别 2.9 ms profile 税：`42.96 / 41.51 / 40.06 ms`，理想约 7.4% GPU、原完成背压下约 +5–9% FPS。最坏：编译器/设备不获益，多编译且切换更慢。**数值与画质等价尚未验收**。

**成本推算（C，更大但先实验）**：把 VSM query 从材质 shader 抽成独立 effect-owned kernel → 紧凑可见性 → Surface 消费。至少 1 个真实 GPU pass/依赖、约 4P 写 + 4P 读（1080p 约 16.6 MB 逻辑流量）、face/position 重建与资格；`Hquery < 被移除的 inline query + shader 税` 才赚钱。专门化后只剩约 3 ms 阴影关联区间，不能再按 5.8 ms 算预算。假设 Hquery=1 ms，需 q>33% 才回本，50% 只赚 0.5 ms。**先做真实输入隔离，净收益 <1 ms 就不启动大拆分**。

### 6.4 H4｜AO / FSR3 的 rate 结构：昂贵但无实现错误证据

XeGTAO：最终 depth → preparation normals/weighted depth mips → Ultra 9 slices × 3 steps × 两侧 main → 3 次 joint denoise → Surface diffuse/specular AO。P0 约 137.6 万有效像素，最多约 7430 万 main 深度采样迭代（源码上界，非硬件实测）。Main 4.78 ms + 整链 6.29 ms 符合完整质量工作规模。

FSR3：renderScale=1 仍跑 Native AA 全链 4.69 ms。**【实测】`Fsr3AccumulatePass` 在 1/0.75/0.5 三档恒为 1.78 ms（固定 1.780、像素斜率 0.013）** —— 因为 `Fsr3AccumulatePass.ts:85` 按 `data.width/height / 8` dispatch，而 data 是 **output 1080p** 域，不随 internal renderScale 变化。同理 `SurfacePresentPass` 0.29 ms、`Fsr3RcasPass` 0.21 ms 恒定。这不是 bug，是 Native AA 必须在 output 率做重建；但它意味着**任何只降低内部渲染率的方案都省不掉这约 2.3 ms 的 output-rate 工作**。

`VsmAllocatePagesPass` 0.63 ms 恒定：`VsmAllocatePagesPass.ts:250` 的 `wordGroups = ceil(ceil(virtualEntryCount/32)/64)` 按**最大虚拟页表容量**无条件 dispatch histogram/count_words/scatter；稳态 dirty/selected/pending 页均为 0 时仍遍历全表。`HierarchicalWorkGenerator` 0.44 ms 恒定同理（按场景容量）。这是本轮唯一确凿的「按最大容量而非实际需求执行」，但合计仅 **1.07 ms（2.5% GPU）**，属小优化，不列主线。

**成本推算（X，大重构、质量变化需授权）**：把 SSSR + AO 这类低频信号的**执行率与 output 域解耦**——在半率域跑完整算法（不删 15 邻居、不减 Ultra slices、不跳历史条件），用已有 FSR3/联合双边上采样重建到 1080p，保留 specular/薄边/硬阴影边界的高频率。与「直接降 renderScale」不同：后者连材质/几何也降了。
【实测依据】SSSR 14.12 + AO main 4.75 + denoise 1.12 = 19.99 ms/全率像素斜率；半率省 **~10.0–10.45 ms**。新增 1 个上采样 producer（估 H=1.0 ms）、guide/history 分辨率域与边缘资格、可能新增约 1 个 pass + barrier。0/50/100%：`42.96 / 38.74 / 33.51 ms`（含 H），break-even `q > 0.096`。
**这是质量/能力变化**：需像素 oracle 验证 halo、薄边、specular、快速运动与 jitter 收敛；按仓库规则须先获用户确认。保完整 donor 算法，不以 FP32→half、跳历史更新或缩输出域冒充同质量收益。

### 6.5 H5｜卡顿、流入与 CPU：真实但非主 FPS 瓶颈

- **慢帧**：见 §5 表。post-motion/motion 慢帧的所有像素阶段等比伸长、uncovered 仅 2.7–3.0 ms、completion 同步变长 → 全局频率/热/抢占，不是单 pass 错误。近景 P1 慢帧 SSSR +9.58 ms 是像素需求增加（eligible 面积增大）与频率叠加。
- **VT 流入**：`ImageTextureTranscoder.#recordInputs` 逐 page 重复传整个 owner 图像，`countImageUpload` 对每个 page 重复累加 lease decodedBytes，导致近景首次 logical 上传 818 MiB 而最终 BC 页 copy 仅 7.30 MiB（约 112×）。4 MiB/frame 上传预算按目的页行距 + mapping 计，不含 owner decoded 上传。稳态零流入时收益≈0；**不能把 112× 字节差写成 112× 提速**。
- **CPU**：`ScenePublication.captureFields` 每 admitted attempt 检查 material shape/source/lease 修订；Geometry streaming 每帧读 feedback 并遍历 801 product；descriptor key 反复构造字符串/数组。revision journal / dirty 域 / 稳定 descriptor 身份可改善扩展性与 GC 尾部，但主基线同步 CPU 3.27 ms 即使全部消失，串行模型上限也只有约 6–7% 吞吐，且与 H1 的隐藏 CPU 时间重叠，**不能重复申报收益**。

---

## 7. 隔离实验汇总（控制变量与能推断什么）

| 控制变量 | 条件与有效样本 | 结果 | 能推断 / 不能推断 |
| --- | --- | --- | --- |
| 新基线复核 | 本轮 2×128 帧 capture，1350 MHz | GPU 42.19 / 42.54 ms；Off 19.31 / 16.83 FPS | 复现第一轮 42.78 ms；后段 90 °C 尾部单独保留 |
| 公开 `admissionProfile: throughput` | 同相机 64 帧×2，1350 MHz 首轮 | span 43.21、gap 12.42、inFlight 1、FPS 16.65 | **证明该公开开关无法消除背压**；与源码一致 |
| 临时预算 256→512 MiB | 第一轮 ABBA 4×(Off 6 s + 64 GPU)，全程 1350 MHz | 19.82→23.49→23.48→19.30 FPS；GPU 42.28–42.69 不变 | **gap 消除的干净因果**；代价 +215 MiB 与完成延迟 48→81 ms |
| 本轮 512 MiB 重复 | 90 °C / 1215、1035 MHz | gap 0.14，但 GPU span 48.60 / 56.41、P95 112–205 ms | 热状态会放大双帧在途的 GPU 帧时；**不能拿它精确算净收益** |
| 单关 SSSR / AO | 各 64 帧×2 | 27.20 / 38.92 ms，gap 仍 11.94，lease 136.0 / 178.7 MiB | 差值含依赖消除与资源布局变化，不等于可回收收益 |
| **组合关 SSSR+AO** | 64 帧×2，1170 MHz | 22.88 ms、gap 0.14、lease 99.6 MiB、inFlight 2、36.62 FPS | **证明超加性来自 admission 阈值跨过，不是 GPU 算法额外变快**；周期 −32.84 ms 中 GPU 只占 −20.08 ms |
| renderScale 1 / .75 / .5 | 第一轮 128 帧各档，前段 1350 MHz | 42.40 / 27.20 / 15.48 ms，R²≈1.00 | 主成本随像素量；.5 同时触发双帧在途，FPS 变化不能全归像素 |
| 全效果关闭 | 64 帧×2，1350 MHz | 10.40–10.47 ms、gap 3.44–3.56、68.55 / 72.14 FPS | **架构地板 10.4 ms**；此时 FPS 被 72 Hz rAF 封顶，不是 GPU 还能更快 |
| VSM point / stable / 专门化 | 第一轮 ABBA 96 帧×4、2×128 帧 | point 只省约 1.4 ms；常量分支 39.60 对 42.53 ms | 编译 profile 税有信号；少 tap 不是生产优化 |
| GI-on | 64 帧，完整场景 | 59.70 ms，SurfelGI 16.59 ms，12.49 FPS | 独立能力档；无 OOM/loss，但不构成 4 GB 保证 |

**VSync / 帧率上限检查**：无 renderer FPS cap、无按需静止停帧，普通 interaction tick 仍由 rAF 驱动；采样跨约 1350–315 MHz，`sw_thermal_slowdown=Active`，后段出现瞬时 300/405 MHz。主基线 GPU 42.96 ms + gap 12.89 ms 远超 13.88 ms 显示预算，**不是被刷新率封顶**；只有 all-off / 低分辨率窗口才触及 72 Hz 上限，此时必须用 GPU/CPU 耗时与预算余量判断，不能断言「没有优化空间」。

---

## 8. 优化清单（按收益 × 可信度 × 风险 × 工作量排序）

统一算式：阶段占比 f、局部提速 s → 理想整帧 GPU 倍数 `1/((1−f)+f/s)`。例：SSSR 占 0.345、提速 1.5× → 整帧仅 1.13×；即使 SSSR 完全免费，GPU 极限也只有 1.527×。**pass 局部提速百分比不是整帧提速百分比；相关项的收益不相加，只做显式毫秒时间预算。**

| # | 方案 | 收益（整帧口径） | 可信度 | 风险 / 工作量 | 关键 owner 与消费者 |
| --- | --- | --- | --- | --- | --- |
| **1** | **A′ queue 顺序瞬态复用 + 物理集合计账**，目标稳态单帧不可复用瞬态 ≤128 MiB | **+20~30% 提交吞吐**（17.9→23.3 FPS；干净 ABBA 19.3→23.5）；GPU 算法时间不变 | **高**（多窗口实测 + 源码链完整） | 生命周期高风险、跨模块大重构 | `FrameCoordinator` / `FrameGraphResourceManager` / `GPUCommandContext` / `GPUBufferAllocator` / `GPUTextureAllocator`；全部 transient producer/consumer |
| **2** | **X 效果工作率与 output 域解耦**（半率 SSSR+AO + 联合上采样） | 模型 **30.6 ms GPU → 32.7 FPS**，与 A′+B 组合 **28.9 ms → 34.6 FPS**；相对基线约 +70~93% | **中低**（像素斜率实测，净收益待验证） | 算法/画质高风险、大重构；**需质量授权** | `SssrRuntime` / `XeGtao*` / `Fsr3UpscalerRuntime` / `NativeSurface` / temporal history owner |
| **3** | **B VSM 有限 profile 专门化** | 约 **2.9 ms GPU**（42.96→40.06），原背压下约 +5–9% FPS | **较高**（2×128 帧 + 恢复对照） | mutation/预热中等风险、小至中 | `native_surface.ts` / VSM publication / Native program identity / 三 filterMode UI |
| **4** | **D SSSR 降噪数据流/执行内核重构** | 规划净 **2–5 ms GPU**（整帧 5–12%），组合模型 26.1–28.3 FPS | **中低**（热点确定、净收益待证） | 算法高风险、中至大 | `SssrRuntime.encode` / `sssr_prefilter/reproject/classify` / history owner |
| 5 | E VT unique-owner 批次 | 首近景/流入长尾改善；**稳态 0%** | 中（字节放大与源码一致，GPU 净收益未隔离） | lease/容量高风险、中至大 | `ImageTextureTranscoder` / `VirtualTextureResidency` / Worker lease |
| 6 | C 独立 VSM query consumer | 上界约 3 ms，需先扣 B 收益；先实验 | 低至中 | 跨 pass/producer 高风险、大 | VSM query / Surface consumer |
| 7 | F CPU dirty 域 / descriptor 身份 / scratch 复用 | 0.5–1.5 ms CPU（待实验），与 A′ 重叠 | 中 | 失效/反馈风险中、中 | `ScenePublication` / Geometry streaming |
| 8 | VSM/Hierarchy 按需求 dispatch | **≤1.07 ms 固定上限（2.5% GPU）** | 高 | 小 | `VsmAllocatePagesPass` / `HierarchicalWorkGenerator` |

**组合时间预算（`cost-model.json`，均为推算，未跑组合实现）**：

| 组合 | GPU ms | gap ms | 提交周期 ms | 推算 FPS |
| --- | ---: | ---: | ---: | ---: |
| 实测基线 | 42.96 | 12.89 | 55.85 | 17.9 |
| A′ 单独 | 42.96 | 0 | 42.96 | 23.3 |
| A′ + B | 40.06 | 0 | 40.06 | 25.0 |
| A′ + B + D(2 ms 毛 / 0.3 ms 税) | 38.36 | 0 | 38.36 | 26.1 |
| A′ + B + D(5 ms 毛 / 0.3 ms 税) | 35.36 | 0 | 35.36 | 28.3 |
| **A′ + B + X** | 30.61 | 0 | 30.61 | **32.7** |
| **A′ + B + D(2) + X** | 28.91 | 0 | 28.91 | **34.6** |
| 60 FPS 门槛 | 16.67 | 0 | 16.67 | 60 → 需删 **26.29 ms = 61.2% GPU** |

场景条件与 break-even：A′ 依赖允许双帧排队与输入延迟可接受；B 依赖设备编译器确实因动态分支付税；D 依赖 receiver 字段未被 DCE 且准备产品有双 consumer；X 依赖半率重建的画质验收。0/50/100% 表见 §6 各成本卡与 `cost-model.json`。**CPU/GPU 重叠约束**：A′ 消除 gap 后 CPU 3.3 ms 被 43 ms GPU 完全遮盖；X/D 改变瞬态 footprint，可能反过来影响 A′ 的物理集合与 admission；B 增加有限常驻 pipeline 缓存与冷编译长尾。长期内存：A′ 不应增长期内存（目标反而下降），X 新增 guide/history 域与上采样 product，D 可能新增约 31.6 MiB 准备产品；质量风险集中在 X 与 B 的数值等价；维护复杂度集中在 A′ 的资源读写域契约。

**成熟来源（本轮只核读，未新增移植或 adoption 声明）**：FidelityFX SDK `c6efa6bf…`（MIT，SSSR classify/intersect + denoiser prefilter/reproject/resolve）、Bevy `fd980635…`（MIT/Apache-2.0，shadow sampling）、XeGTAO `a5b1686c…`（MIT）、Filament `fd9ec7ff…`（Apache-2.0，FrameGraph compile / ResourceAllocator 边界）、The Forge `cd504689…`（Apache-2.0，visibility buffer 重建）→ 本地映射见第一轮报告 §8。A′ 属本地工程适配（WebGPU 单 queue 顺序与销毁/map 规则与 native 框架不同，不能照搬），X/D 必须先按固定 revision 保完整 donor 算法，再讨论执行与数据需求。

---

## 9. 最值得优先实施的 1～3 项、验收与停止条件

1. **A′（首推，大重构）**：分离逻辑 frame lease、同 queue 有序 scratch 复用、真实物理 allocation 与销毁 retirement；只对全部读写受同 queue 顺序保护、已 submit、无 map/readback/外部持有的 scratch 允许后续命令重用；in-flight admission 按真实重叠物理集合收费。history、publication candidate、mapped readback 与跨 view 产品继续独立保留；abort/retry 不得提前覆盖。
   - **收益范围**：整帧提交吞吐 **+20~30%**（17.9→23.3 FPS；首轮干净基线 19.3→23.5），GPU 单帧不承诺下降。
   - **验收**：同 P0/P1/路径、相近频率交错复测 Off submitted interval、GPU start interval、物理资源集合、completion/输入延迟；目标原 1080p 完整效果下接近 23 FPS 且 GPU 时间不恶化、accounting 不涨约 215 MiB；resize、abort/retry、返回、device 恢复不得早复用。
   - **停止**：若只能靠持续多占约 215 MiB 或显著增延迟才兑现，作为能力档取舍重新评审，不默认启用；净吞吐 <5% 则不再扩大重构范围。

2. **X（第二，需先授权质量变更，大重构）**：先在固定真实输入上做半率 SSSR+AO 的最小 GPU 输入→输出实验与像素 oracle，保 donor 全部条件与原容差；再决定 effect-owned rate 域、history 域与联合上采样 product 的 owner 划分。
   - **收益范围**：单独 GPU 约 **−9.45 ms 净**（10.45 可省 −1.0 上采样税），与 A′+B 组合模型 **32.7–34.6 FPS**；这是探索区间，不是承诺。
   - **验收**：分辨率 1080p output 不变；薄边/specular/硬阴影边界/halo/快速运动/jitter 收敛逐项像素对比；完整 128 帧×≥3 轮、相近频率；检查 guide/history 长期内存与新增 pass/barrier。
   - **停止**：画质退化不可接受、净 GPU 收益 <5 ms，或半率 producer + 上采样税使 break-even 不成立 → 退回 D 或仅保留 A′+B。**不把降 renderScale、减 tap、High 替 Ultra 写成同质量收益。**

3. **B（第三，中等重构、证据最好）**：filterMode 纳入有限 Native program/descriptor identity，三 profile 预热与同帧原子切换。
   - **收益范围**：净 **≥2.5 ms GPU**、原调度约 +5–9% FPS。
   - **验收**：三 filterMode 全部编译与真实消费；stable 数值/图像同条件比较覆盖 clip 过渡、跨 page、coarse/missing、receiver-plane 梯度、太阳角度、MASK、HDR、模式切换/恢复；128 帧×≥3 轮、相近频率；首次 compile 与切换长尾计入成本。
   - **停止**：保等价后净省 <1 ms 则停止 profile 膨胀；不得固定后让 soft-PCSS/point UI 失效或漏完整候选事务。

D 作为 X 的备选路径：先做独立 prefilter/reproject GPU 时间与完整数值 oracle，单 kernel 加 producer 不赚钱就拒绝物化；全链净省 <2 ms 或出现 history/边缘退化则停止。

---

## 10. 不值得做、收益很小或证据不足

- **不优先重构 geometry/visibility**：Visibility + HZB 仅 2.7% GPU；801 product 数量不是 GPU 慢的证据；固定项 0.1–0.44 ms。
- **不把少 dispatch、换 megakernel、通用 cache、删空 coat 当主线**：主要 owner 固定项 <0.6 ms，nativeSum == nativeUnion（纯串行、无重叠），空 coat 整套资源可估约 0.6 ms，远小于 base 降噪；immutable graph 仍需保留动态 coat capability。
- **VSM/Hierarchy 按需求 dispatch 确有价值但上限 1.07 ms（2.5%）**，只能作为顺手清理，不能当整帧方案。
- **不以关闭 GI/SSSR/AO、降 renderScale、减 tap、High 替 Ultra 申报同质量优化**：`no-sssr-ao` 的 36.62 FPS 里约 12.75 ms 周期改善来自 admission 阈值跨过，不是算法变快；`all-off` 68.55 FPS 是 rAF 72 Hz 封顶下的地板，不是可兑现目标。
- **不优先优化加载 GLB 大小或天空更新**：默认稳定帧无 pipeline 创建、无 VT/geometry 上传，FrameGraph cache 几乎全命中；初始化 8–13 s 与 55 ms 帧周期是不同问题。GI-on 首帧准备风暴独立。
- **不承诺 4 GB 卡复杂大场景/全效果**：GI-on 12.49 FPS、峰值 915.5 MiB 注册资源是单次成功观察，不是能力保证。
- **保留的失败与未覆盖**：第一轮 `isolation/` 原 5173 宿主中断（蓝噪声 ERR_CONNECTION_REFUSED）、`slice-A/` 重复 `raster_flags` 声明编译失败，均不用于差值推算。本轮未运行新鲜 release build 正式矩阵、长期 presentation trace、进程独占物理 VRAM、native ISA/occupancy/DRAM counters、背景恢复、完整质量 pixel oracle、GI 移动/多 preset/跨设备稳定性。**已采样的热尾部保留为真实观察**；根因还可能含 driver/其它 GPU 负载抢占，不能全部宣判为 thermal 或某个 shader 错误。
- **「60 FPS / 翻倍」没有证据**：需删除 61.2% 当前 GPU 时间，远超已测得与中等可信推算空间。同质量下应明确按 23–28 FPS 规划；30–35 FPS 只在 X 获得质量授权并通过验收后才是工程探索区间。

---

## 11. 交付状态

本轮停在分析与可评审方案：**未实施生产优化、未提交、未推送**。新增 4 个诊断脚本与本报告；工作区原有 3 个未跟踪文件（`docs/performance/2026-11-05-dungeon-runtime-analysis.md`、`validation/tools/analyze-dungeon-runtime.mjs`、`validation/tools/dungeon-runtime-analysis.mjs`）未被修改或覆盖。所有 GPU 测试串行执行，生产源码 SHA256 指纹前后一致，两次实验错误聚合为空、结束纹理/几何 owner 归零。
