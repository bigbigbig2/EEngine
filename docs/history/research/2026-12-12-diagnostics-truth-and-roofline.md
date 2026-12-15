---
id: research/2026-12-12-diagnostics-truth-and-roofline
state: history
verifies:
  files:
    - AGENTS.md
    - docs/performance/README.md
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/component-ledger.py
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/detectors/temporal.mjs
    - tools/diagnostics/oracles/t2-reference.mjs
    - tools/diagnostics/oracles/t0-analytic-volume.mjs
    - tools/diagnostics/quick/run.mjs
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/AgentBridge.ts
---

# 研究提案 · 画质真值校验与硬件 Roofline 度量体系的可信度与闭环

> **文档性质：研究提案（Research Proposal）。** 基于只读源码审计与外部调研，回答「现状离全局目标差在哪、可以朝哪些方向走」。
> **它不是**：现役事实（以源码与 `domains/` 为准）、设计（`design/`）、或实施计划（`workstreams/` 模块卡）。文中的方向、成本与优先级都是待证实的假设；进入实施前须按 [AGENTS.md](../../AGENTS.md)「先读代码定根因」重新做详细分析与设计，再转为设计文档或模块卡。
> **基线**：`HEAD = a774b091`（2026-12-12），工作区含 M4 在途未提交改动；`文件:行` 以该工作树为准，后续提交可能漂移。只执行了 `git log/status`、`rg` 与读文件，未运行 GPU / 浏览器 / Blender。
> **范围**：`tools/diagnostics/**` 总控、分项对账、真值发生器（T0 / T1 Cycles / T2）、动态与超分检测、`engine/src/devtools/**` 读回与重置、性能采集；对照 `AGENTS.md` 全局目标、`docs/PRODUCT.md`、`docs/performance/README.md`、光照着色架构设计。
> **相关提案**：[时域超分](2026-12-12-temporal-upscaling.md) · [天气与环境光传输](2026-12-12-weather-and-environment.md) · [目录](README.md)



## 目录

- [0. 摘要](#0-摘要)
- [1. 研究范围、方法与证据约定](#1-研究范围方法与证据约定)
- [2. 现有体系的真实拓扑（代码事实）](#2-现有体系的真实拓扑代码事实)
- [3. 发现 · 测量正确性与数值脆弱性](#3-发现--测量正确性与数值脆弱性)
- [4. 发现 · Goodhart 漏洞](#4-发现--goodhart-漏洞指标可被刷分的结构)
- [5. 发现 · 面向 M3b → M8 的覆盖盲区](#5-发现--面向-m3b--m8-的覆盖盲区)
- [6. 发现 · 硬件 Roofline 与画质校验的闭环度](#6-发现--硬件-roofline-与画质校验的闭环度)
- [7. 发现 · 执行效率、I/O 与可维护性](#7-发现--执行效率io-与可维护性)
- [8. 提案：方向、取舍与优先级建议](#8-提案方向取舍与优先级建议)
- [9. 开放问题：进入详细设计前需补的证据](#9-开放问题进入详细设计前需补的证据)
- [附录 A：走读文件清单](#附录-a走读文件清单)
- [附录 B：关键推导速查](#附录-b关键推导速查)

---

## 0. 摘要

**现有体系还不足以锁死终极目标。** 问题分三层：

1. **门禁拓扑没有接上（结构性）**
   - 真正进入自动硬门禁的只有 `gate.mjs` 的 `smoke / layer / full` 三档（`tools/diagnostics/source-map.json` 的 `tiers`），覆盖用例只有 `pg-seed-gi-lab`、`pg-l3-sun-shadow-edge`、`pg-t3-white-furnace`、`pg-l0-runtime`。
   - `pg-lighting-parity`（Cycles 观感对标，JOD / FLIP / 打分卡）与 `pg-seed-gi-lab` 的 `pg.case.json` 都标着 `"gate": false`；`parity.mjs` 只能手动执行。
   - `component-ledger.mjs`（分项账本）与 `video-parity.mjs`（动态 / FSR3 视频对标）**没有任何阈值或退出码门禁**。
   - Roofline（$T_{floor}$ / $\eta$）在全仓 `tools/`、`validation/`、`engine/src/` 中**没有计算代码**。
2. **测量本身存在会产生假阴性的 bug**
   - 速度向量符号与检测器约定相反，且混入 TAA 抖动、缺刚体逐实例运动。
   - 动态 T2 参考被 TAA / SSSR / 屏幕探针时域历史污染，与实时帧共享同类拖影。
   - 分项「闭合 1 ± 0.001」在代码上是记账恒等式，测不到物理偏差。
   - 多个步骤静默吞错（`.catch(() => {})`、检测器缺席即视为不适用）。
3. **Goodhart 漏洞是结构性的**：暗部掩蔽、Tonemap 肩部压平、反射粗糙度偏置、去遮挡首帧被序列均值 / 中位数稀释、Post-TSR 透明层绕过 `linear_hdr`、自报打分卡可空过。

**定性**：目前是「一组设计得不错的探针 + 一份很强的文档合同」，而不是「锁死目标的硬门禁」。本提案建议的方向是：先保证测量正确（第 3 节），再把对标线与动态线接进门禁，最后补 Roofline 账本的最小闭环（第 6.2 节）；理由与取舍见第 8 节。

---

## 1. 研究范围、方法与证据约定

### 1.1 范围

按需求清单完整走读的模块（文件清单见附录 A）：

| 组 | 模块 |
|---|---|
| 总控与门禁 | `parity.mjs`、`compare-renderers.mjs`、`compare-metrics.py`、`run.mjs`、`gate.mjs`、`verdict.mjs`、两个 proving-ground 用例的 `pg.case.json` / `thresholds.json` |
| 分项对账 | `component-ledger.mjs` / `.py`、`AgentBridge.ts`、`EcpAuditReadback.ts`、`CaptureOverrides.ts`、`opaque_deferred_lighting.ts` 中的 `lighting_terms` 写出点 |
| 真值发生器 | `t0-analytic-shadow.mjs`、`t0-analytic-volume.mjs`、`surface.mjs`、`t1-cycles/{index.mjs, render.py, render_components.py}`、`t2-reference.mjs`、`lib/{engine-display, resample}.mjs` |
| 动态 / FSR3 / 检测 / 归因 | `video-parity.mjs`、`video-metrics.py`、`temporal-stage.mjs`、`physical-stage.mjs`、`detectors/*`、`browser/{session, adapters}.mjs`、`quick/run.mjs`、`knobs/{registry.json, sweep.mjs}`、`tools/tests/diagnostics-*.test.mjs` |
| 引擎侧追溯 | `RendererCore.ts`（`invalidateTemporalHistory` / `invalidateVsmPages`）、`ViewRenderState.ts`、`TemporalFabric.ts`、`GiSurfaceCache.ts`、`NativeTemporalSeed.ts`、`gpu/FinalPixelAbi.ts`、`SurfacePresentPass.ts`、`examples/modules/gi-lab/main.ts`、`tools/ecp/daemon.mjs`（ABBA）、`devtools/Statistics.ts` |

### 1.2 方法

- 每条结论都追到可执行代码行，给出 `文件:行` 与推导；文档（README / VALIDATION / 设计文档）只作为「合同」与代码对照，不作为证据。
- 数值结论附可复核的算式（附录 B 汇总）。
- 凡静态读码无法闭合的环节，明确标为「**未证实**」，并在第 9 节给出最小验证方式，不臆断。

### 1.3 严重度分级（用于描述问题，不代表排期）

| 级别 | 含义 |
|---|---|
| **S0** | 测量失真 / 代码 bug / 会造成假阳性或假阴性；不解决则现有数字不可信 |
| **S1** | 影响 3A 光追画质、动态 / 超分、Roofline 能否被度量的关键缺口；与 M5–M8 目标直接相关 |
| **S2** | 运行效率、自动化闭环、架构整洁度方面的改进空间 |

---

## 2. 现有体系的真实拓扑（代码事实）

```
gate.mjs smoke|layer|full ─► run.mjs（T0 太阳可见度 + 检测器 + verdict）  ◄── 唯一自动硬门禁
   │  tiers: pg-seed-gi-lab / pg-l3-sun-shadow-edge / pg-t3-white-furnace / pg-l0-runtime
   │  layer: source-map.json 按 engine/src 前缀映射到用例与位姿子集
   │
parity.mjs（手动）─► compare-renderers.mjs ─► T1 Cycles + EEVEE ─► compare-metrics.py（FLIP / JOD / 自检 / 打分卡）
   │  退出码 0/1/2，但不在任何 tier 中；pg-lighting-parity "gate": false
   │
component-ledger.mjs（手动）─► term_* 读回 + T1 主 / 太阳 / 局部光阶段 ─► component-ledger.py（报告，无阈值）
   │
video-parity.mjs（手动）─► Pass1 实时 + Pass2 T2 累积 ─► video-metrics.py（视频 JOD / FLIP 时间轴，无阈值）
   │
quick/run.mjs（V1 快检）─► terms / converge / noise / cells / cachevs / timing / motion（只输出 JSON，无判定）
   │
tools/ecp/daemon.mjs perf.abba ─► A1→B1→B2→A2，p50 差 + drift%，stable 只是字段
```

关键事实：

- `run.mjs` 只对 `thresholds.metrics` 里登记的检测器键判定（`verdict.mjs:5-26`）；`parity` 节只被 `parity.mjs:100-118` 读取。
- `pg-seed-gi-lab/thresholds.json` 状态为 `"draft"`，其中 temporal / physical 阈值注明「pending calibration」「not frozen」。
- `pg-lighting-parity/thresholds.json` 状态为 `"approved"`（2026-12-10），但只服务于手动的 `parity.mjs`。

---

## 3. 发现 · 测量正确性与数值脆弱性

> 编号规则：`F-<章节>.<序号>`；括号内为严重度（S0 / S1 / S2，见 1.3）。

### 3.1 速度向量：符号、抖动、刚体运动、解码

> **作用域说明（第二轮核对后补充）**：本节速度相关问题（F-3.1.a–f）**只存在于诊断侧**——`EcpAuditReadback.ts` 的 `velocity` AOV 读回与 `detectors/temporal.mjs`，**不影响生产超分**。生产 Native TSR 的几何约定已逐项核对闭合（抖动注入 `ViewContext.ts:100-106`、种子运动向量 = 当前 − 上一帧 `native_packet_visibility.ts:624`、TSR 去抖动 `NativeTaaRuntime.ts:896, 1778-1779`、透明层合成去抖动 `native_transparency.ts:132`），详见[时域超分提案](2026-12-12-temporal-upscaling.md)。

#### F-3.1.a 速度符号与检测器约定相反（S0）

- **引擎合同**：`engine/src/devtools/EcpAuditReadback.ts:393-397`
  ```wgsl
  let prev_clip = seed_view.prev_clip_from_curr_ndc * vec4f(ndc_x, ndc_y, depth, 1.0);
  let prev_uv = vec2f(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  motion_px = (prev_uv - vec2f(u, v)) * vec2f(f32(dst_w), f32(dst_h));
  ```
  即 $v = p_{prev} - p_{cur}$（像素，目标分辨率）。动态分支同样把 `dynamicVelocity` 的 UV 运动直接乘以分辨率（`:385-386`），未翻号，按 TAA 约定也是「指向上一帧」。
- **检测器假设**：`tools/diagnostics/detectors/temporal.mjs:273`
  `velocitySign: 1, // +1 when velocity = currentPx - prevPx (prevPx = currentPx - velocity)`，`:310-312` 用 `px = x - vx`。
- **推导**：代入引擎合同，采样点 $= x - (p_{prev} - x) = 2x - p_{prev}$，与真正的上一帧位置相差 $2\,|v|$。10 px/帧平移即错位 20 px。
- **为什么单测没抓到**：`tools/tests/diagnostics-upgrade.test.mjs:69-72` 用 `wx = x - vx*t` 构造「当前 − 上一帧」的合成数据，与检测器自洽、与引擎相反。
- **影响**：
  - `detectMotionShimmer` 的 RMS / `signFlipRate` / `hotspot` 在真实数据上被配准误差主导。
  - `video-parity.mjs:317-318` 的 `excessLog2Rms = live − ref`：实时与参考使用同一份速度（`refSeq` 直接复用 `liveSeq[f].velocity`，`:257`），错配相同，差值相互抵消 → **假阴性**。
- **改进方向**：
  1. 在 AOV 元数据里写出约定：`{ convention: "prev-minus-cur", units: "dst-px", jitter: "excluded" }`。
  2. 检测器入口读取并断言约定，`velocitySign` 改为由元数据推导，不允许默认值。
  3. 单测改用引擎 WGSL 公式的 CPU 移植版生成速度（与 `prevClipFromCurrNdc` 同一矩阵链）。

#### F-3.1.b 速度混入 TAA 亚像素抖动（S0）

- `engine/src/render/temporal/NativeTemporalSeed.ts:288`：「Validate every camera before resources; matrices are already jittered.」
- `engine/src/gpu/FinalPixelAbi.ts:171-174`：`prevClipFromCurrNdc = prevProj · prevView · currInvView · currInvProj`，两端投影都是带抖动矩阵。
- **推导**：静止相机时 $v = J_{prev} - J_{cur}$，两帧 Halton 抖动各在 $[-0.5, 0.5]$ 内部像素，差值最大约 1 内部像素；0.67x 时乘 `outW / internalW`（`video-parity.mjs:224-226`）约 1.5 输出像素，且逐帧变号。
- 被重投影的 `linear_hdr` 是 TAA 解析后的无抖动输出 → 抖动成分只是噪声，系统性抬高 `signFlipRate` 与 RMS，并让「静止相机零误报」失效。
- **改进方向**：AOV 导出时减去 $(J_{prev} - J_{cur})$（抖动在 seed camera 已存储，`NativeTemporalSeed.ts:285, 355`）；或导出两份（含 / 不含抖动），检测器只用后者。

#### F-3.1.c 缺刚体逐实例运动（S0）

- `EcpAuditReadback.ts:378-399`：动态速度只来自 `dynamicVelocity` 纹理；未命中时回退到**纯相机**静态重投影。
- `NativeTemporalSeed.ts:97-99`：`dynamicVelocity` **只在 wind / groundCover / impostors 激活时分配**，刚体 `source_instances` 重投影只在 TAA 内部即时计算（「on-the-fly rigid `source_instances` reprojection」）。
- **影响**：gi-lab 的 `movingBox` 等刚体在 AOV 中速度错误；`disocclusionBand` 不覆盖其真实拖尾；`detectMotionShimmer` 把正确的物体运动判为闪烁，或把真实鬼影排除。`video-parity.mjs:35, 63` 默认 `--dynamics all`，主场景直接受影响。
- **改进方向**：AOV 的速度分支复用 TAA 消费的同一刚体重投影函数（单一来源），不允许诊断侧单独实现。

#### F-3.1.d 速度 / 深度上采样方式（S2）

- `video-parity.mjs:222-226`、`temporal-stage.mjs:28-29, 134-139` 对速度与深度做**双线性**上采样；在轮廓处会混出前景 / 背景之间的中间速度和中间深度。
- **改进方向**：速度用「3×3 内最近深度」扩张（与 FSR3 / TAA 的 dilated motion 一致），深度用 nearest 或 min-depth。

#### F-3.1.e AOV 动态速度用错解码器（S0，诊断侧）

- `EcpAuditReadback.ts:383-386` 用 `unpack2x16float(raw_dv.x)` 解 `dynamicVelocity`；但该纹理由 `pack_temporal_seed`（21-bit 定点，`FinalPixelAbi.ts:100-118`）写入，生产消费者均用 `unpack_temporal_seed`（`FinalPixelAbi.ts:287, 326`）。
- **影响**：读回的植被 / 地被 / Impostor 速度是乱码。

#### F-3.1.f AOV 静态与动态分支符号相反（S0，诊断侧）

- 静态分支 `prev_uv − uv`（`EcpAuditReadback.ts:397`），动态分支直接取种子的 `uv − prev_uv`（`native_packet_visibility.ts:624`）。同一张速度图内两种约定混用。
- **改进方向**：AOV 直接调用生产 `temporal_reproject_pixel()`（单一来源，同时解决 F-3.1.c），统一导出「当前 − 上一帧、已去抖动」并写入元数据。

### 3.2 双遍动态回放（`video-parity.mjs`）的确定性与 T2 真值资格

#### F-3.2.a 世界状态确定（成立）

- gi-lab 的动态由 `simSeconds` 驱动：`examples/modules/gi-lab/main.ts:413` `updateDynamic(simSeconds, …)`；`scene.ts:392` `0.5 + 0.5 * Math.sin(seconds * 0.65)`。Pass 1 / Pass 2 每帧都推进 `dt = 1/fps`，几何与灯光状态逐帧一致。

#### F-3.2.b T2 参考被时域历史污染（S0）

- Pass 2 开启时域：`video-parity.mjs:236` `set_effects { renderScale: 1.0, temporal: true }`。
- 逐帧切相机不切历史：`:247-249` `setCamera(pos, tgt, false)`。
- 对 **TAA 输出** `linear_hdr` 取均值：`:253` → `t2-reference.mjs:44-50`。
- 与自身合同矛盾：`t2-reference.mjs:4`「64 jittered frames are averaged at a frozen sim time **instead of trusting TAA**」。
- **推导**（TAA 混合因子 α，忽略邻域 clamp 的上界估计）：上一相机位姿的历史在第 $k$ 个累积帧中的残余权重为 $(1-\alpha)^k$，N 帧平均的残余权重
  $$\bar w = \frac{1}{N}\sum_{k=1}^{N}(1-\alpha)^k = \frac{(1-\alpha)\left(1-(1-\alpha)^N\right)}{N\alpha}$$
  α=0.1、N=24 → $\bar w \approx 0.35$；α=0.05 → $\bar w \approx 0.56$。（`NativeTaaRuntime` 实际 α **未证实**，见第 9 节。）
- 邻域 clamp 能压住高频几何鬼影，**压不住低频光照滞后**；SSSR 与屏幕探针的时域历史同样未切断。
- **影响**：参考帧与实时帧共享同类拖影 / 光照滞后，`temporalPenaltyJod`、FLIP 时间轴、清晰度比都会被低估 → **假阴性**。
- **改进方向**：Pass 2 每帧 `cut = true` 并 `invalidateTemporalHistory()`；关闭 TAA 混合（或强制 α = 1）；直接对带抖动的单帧合成结果累积（需要先修 F-3.2.c 的 `pre_taa_hdr`）；累积到「分块变化 < ε」再停止，不用固定 N。

#### F-3.2.c 旋钮扫描的 T2 累积在已登记缺陷通道上（S0）

- `tools/diagnostics/knobs/sweep.mjs:198`：`accumulate(session, adapter, { pre_taa_hdr: [0, 1, 2] }, …)`。
- `EcpAuditReadback.ts:129`：`pre_taa_hdr` 标注 **KNOWN DEFECT**——读回的是帧末回收的 transient，「frame-to-frame 0.04 %，≈ linear_hdr，not the jittered TAA input」。
- 同一缺陷也影响 `temporal-stage.mjs:35` 的回退路径：`pre ≈ post`，于是 `attributeTemporalRegion` 的 `acc.pre < 0.3 * acc.post`（`temporal.mjs:241`）**永远不会**归因到 `temporal/taa-history`。
- **改进方向**：要么修好 `pre_taa_hdr`（在 TAA 消费前拷出），要么移除回退、改为 INVALID；sweep 的 T2 改用 `term_total`（同帧合成，非 transient）。

#### F-3.2.d Pass 1 并非「实时连续」（S1）

- `video-parity.mjs:215` 用 `adapter.step(session, 1, dt)`，每帧 `await device.queue.onSubmittedWorkDone()`（`adapters.mjs:87-96`），并在帧间同步读回三张通道。
- 对照：`run.mjs` 的运动位姿用 `stepRealtime`（`adapters.mjs:103-118`，不强制 GPU 同步，16 ms 节奏），注释明确说异步反馈要有自然 2–3 帧滞后才可观察。
- **影响**：VSM 缺页、流送、异步回读驱动的状态在 Pass 1 被提前收敛，低估真实交互中的缺陷。
- **改进方向**：Pass 1 改为真实节奏推进，读回放到环形缓冲（GPU 侧 copy 到 staging，延迟 2–3 帧 map），不阻塞队列。

#### F-3.2.e 依赖帧序号而非 dt 的状态（S1）

| 状态 | 代码 | 对 Pass 1 / Pass 2 等价性的影响 |
|---|---|---|
| 表面缓存 RNG 种子 | `GiSurfaceCache.ts:884` `frameControlScratch[0] = input.frameIndex` | Pass 2 帧序号多出 `f × t2Samples`，采样序列不同 |
| 更新游标 | `:889` `cursor += GI_SURFACE_CACHE_UPDATE_WINDOW` | 按步数前进，不按 dt；Pass 2 每帧多更新 24 个窗口 |
| 静止计数 | `:844-859`：相机未动时 `cameraStillSteps++`、`stationarySteps++` | dt = 0 的累积帧被计为「静止」 |
| 静止专用估计器 | `:781-785` 多射线 `K_STILL`；`:791-795` 短窗 / ramp；`:798-803` `CAMERA_STILL_BIT`（≥64）、`VOID_HOLD_BIT`（≥160） | Pass 2 进入另一套估计策略，不是「同一状态的无穷收敛」 |
| 出生预算 | `:861-871` `stationaryFull` 时拉满到 `N_BIRTH` | Pass 2 cell 出生速度远高于 Pass 1 |
| 屏幕探针轮转、`GiDynamicClassifier`、VSM 脏页预算 | **未证实**（未完整走读） | 见第 9 节 |

- **T2 不能充当动态真值的四类情形**：
  1. **世界空间持久估计器**（表面缓存）：指数窗口仍然滞后，T2 只是「多更新 N 步」。
  2. **摊销开关不可达**：`knobs/registry.json:180-204` 中 `weather.cloud-quality`、`clouds.slice-rotation` 为 `not-applicable`；`:233-239` `gi.static-firefly-damping` 为 `unlocated`；表面缓存更新窗口 / 静止策略不在 `CAPTURE_OVERRIDE_IDS`（`CaptureOverrides.ts:16-56`）里。
  3. **共享物理近似**：T2 与生产路径同一套 BRDF / GI 结构，只能度量摊销与延迟，度量不了物理偏差。
  4. **校准不完整**：`sweep.mjs:116-152` 只用 T0 校准了 `sun_shadow`；`video-parity.mjs` 从不检查 T2 是否通过校准。
- **改进方向**：给表面缓存增加 Capture-only「冻结估计策略」开关（静止计数在 dt = 0 时不前进、RNG 用清空后步数）；视频门禁里 T2 只用于「摊销 / 延迟」类指标，物理偏差类指标必须以 T1 关键帧（`--cycles-every`）为真值。

### 3.3 跨位姿快速重置（`visual.reset_temporal_and_caches` / `resetPoseState`）的残留

**实际执行内容**：`engine/src/devtools/AgentBridge.ts:2130-2167`

1. `giState.surfaceCache.requestDiagnosticClear()`（仅挂标志）
2. `vsm` 时 `renderer.invalidateVsmPages()`（`RendererCore.ts:2087-2092`：`world.generation.invalidate()` + `invalidateTemporalHistory()`），否则只 `invalidateTemporalHistory()`
3. 可选 `resetExposure()`

| 编号 | 残留 / 风险 | 证据 | 级别 |
|---|---|---|---|
| F-3.3.a | 表面缓存清空后不重置 `cursor`、`steps`、`teleportBurstSteps`、`lastCamera*`；RNG 仍按全局 `frameIndex` | `GiSurfaceCache.ts:591-602`（`invalidateFull` 只重置列出的计数器）、`:322, 341, 344-349, 884, 889, 996` | S1（方差 / 顺序依赖，不一定是偏差） |
| F-3.3.b | 清空是**延迟执行**，ECP 却立即返回 `giCacheCleared: true`；之后仅靠 `flushFrames: 2` 保证生效，无回读确认 | `GiSurfaceCache.ts:604-616`、`AgentBridge.ts:2143-2144`、`adapters.mjs:214` | S0 |
| F-3.3.c | `invalidateTemporalHistory()` 只调 `ViewRenderState.invalidate()`；后者**不包含** reflection（SSSR）、XeGTAO、FSR3、Fog、局部光历史 | `RendererCore.ts:2170-2174`、`ViewRenderState.ts:129-138` | S0（覆盖面**未证实**） |
| F-3.3.d | 引擎自己在环境切换时要额外显式 `state.reflection?.invalidate()`，说明 SSSR 历史不在 `state.invalidate()` 里 | `RendererCore.ts:4930-4937` | 证据 |
| F-3.3.e | `resetPending → cameraCut` 被哪些模块消费决定其余历史是否清空（`RendererCore.ts:4875, 5009, 5762, 5810`）；屏幕探针、XeGTAO、FSR3、Local VSM 是否覆盖**未证实**；`AgentBridge.ts:154` 的「TAA/FSR3/SSSR/AO/screen probes」描述是超前声明 | 同上 | S0 |
| F-3.3.f | ECP 调用失败时 `catch {}` 静默走页内回退，结果形状相同，上层无法区分 | `adapters.mjs:194-213` | S0 |
| F-3.3.g | 曝光默认不重置（`exposure = false`） | `adapters.mjs:189` | S1（固定曝光用例无影响，自动曝光用例有） |
| F-3.3.h | World SDF 只在启动时等一次静默（`compare-renderers.mjs:249`），之后每位姿不再等待 | — | S1 |
| F-3.3.i | `--resume` 只校验 HEAD；`dirty` 只看 `engine examples`。并行会话修改 `engine/src` 时，续跑会混入不同工作树产出的位姿 | `run.mjs:496, 503` | S0 |

**改进方向**：

- 重置后首帧执行**自检读回**：表面缓存占用 = 0（`tilesCleared` 计数前进 1）、各历史有效权重 = 0（每个 history owner 暴露 `historyValid` 位）、VSM generation 前进；任一不满足 → 该位姿 INVALID。
- 在 `invalidateFull` 中一并重置 `cursor / steps / teleportBurstSteps / lastCamera*`，或把 RNG 种子改为 `stepsSinceClear`。
- 把 reset 改为遍历「所有注册了时域历史的 owner」（注册表驱动），而不是手工列举。
- 运行身份改为 `HEAD + 工作树 diff 内容哈希`（`git diff HEAD -- engine examples tools | sha256`）。

### 3.4 色彩空间、显示变换与感知指标输入合同

#### F-3.4.a FLIP 与 CVVDP 的视距 / PPD 不一致（S0）

- `compare-metrics.py:55` 与 `video-metrics.py:48` 调用 `flip_evaluator.evaluate(…, "LDR", …)` 未传观察参数 → 默认 **67 PPD**。
- CVVDP 使用 `display_name="standard_fhd"`（`compare-metrics.py:73`、`video-metrics.py:66`）。按 24 英寸 16:9、1920×1080、0.6 m 视距：像素间距约 0.0277 cm，$PPD \approx \dfrac{60\,\text{cm}\cdot\tan 1°}{0.0277\,\text{cm}} \approx 37.8$（**以所装 pycvvdp 的 `display_models.json` 为准**）。
- **影响**：FLIP 相当于在 1.77 倍更细的角频率上评估，对锯齿、纹理丢失、高频噪声偏宽松；两个门禁指标看的不是同一个观察者。
- **改进方向**：从 CVVDP 显示模型取同一几何参数，显式传给 FLIP（像素 / 度、显示器宽度、距离）。

#### F-3.4.b Tonemap 肩部压平 HDR 误差（S1）

- `lib/engine-display.mjs:17-20`：LUT 坐标由 LogC 映射，`lutCoord` 在 `linearToLogc(x) = 1` 时饱和。
- **推导**：$0.244161\cdot\log_{10}(5.555556x + 0.047996) + 0.386036 = 1 \Rightarrow x \approx 58.9$（曝光后线性值）。超过此值全部映射到同一 LUT 格；肩部斜率小，镜面峰值、日照区、发光体上 ±30% 的能量误差在 8-bit 上只有个位数码值。
- 门禁指标全部基于 8-bit SDR（`compare-metrics.py:51-60`）→ 亮部高动态误差可在肩部「蒙混过关」。
- **改进方向**：并行增加 HDR 域指标——曝光归一化线性值上的 HDR-FLIP，以及按 EV 分带（例如 −6…+6 EV，每 1 EV 一带）的 $|\log_2(E/C)|$ 分位数；分带门禁。

#### F-3.4.c 暗部被显示模型掩蔽（S1）

- `uint8` 输入被 CVVDP 按 `standard_fhd`（约 200 nit 峰值、约 1000:1、带环境光）解释，黑位附近的 GI 误差（漏光、暗洞、多次反弹不足）被显示模型的黑位抬升与环境反射掩蔽。
- **改进方向**：增加暗部 EV 分带门禁；额外用 HDR / OLED 显示模型（低黑位）跑一份 JOD。

#### F-3.4.d 显示自检阈值过松（S0）

- `compare-metrics.py:110`：`pass = FLIP < 0.02 and P99 ≤ 6/255`，均值差只记录不判定。
- 0.02 已占 `flipMeanMax = 0.05` 总预算的 40%，且这部分误差全部加在 Cycles 一侧。
- **改进方向**：收紧为 FLIP < 0.005、均值 ≤ 0.5/255、P99.9 ≤ 2/255。**根治**：把 Cycles 线性图上传进页面，走引擎真实的 present pass（同一 GPU 代码、同一 LUT 采样器），彻底消除 CPU 与 GPU 变换差异。

#### F-3.4.e RCAS 移植一致（核对通过）

- 引擎 `SurfacePresentPass.ts:191-196` 与 CPU 版 `engine-display.mjs:121-131` 都把中心像素 `en` 纳入 ring min/max（与 FSR 原版仅取四邻域不同），二者一致，不构成偏差。

#### F-3.4.f 曝光注释与代码不符（S2）

- `compare-renderers.mjs:174-182` 计算了一个「从 Cycles 中位亮度得到的曝光」，从未用于显示，只写进 summary；`:9` 注释「one exposure (from Cycles)」是错的。真正生效的是 `engine-display.mjs:67` 的 `fixedExposure × displayExposure`。summary 里的 `exposure` 字段具有误导性。

#### F-3.4.g 单位 / 收敛自检未进门禁（S0）

- 天空单位自检 `skyCheck`（`compare-renderers.mjs:146-155`）与收敛 `converged`（`:289-297`）只写入 summary，`parity.mjs:107-113` 的 `checks` 不包含它们。
- 漂移是全图表面均值（`surfaceMeanLum`），局部未收敛会被全局平均掩盖。
- **改进方向**：两者都进门禁；未收敛判 INVALID；漂移改为分块（例如 64×64）最大值。

### 3.5 Cycles 导出与分项闭合的物理等价性

#### F-3.5.a 「闭合 1 ± 0.001」是记账恒等式（S0）

- `opaque_deferred_lighting.ts:4567`：`t_local += direct - t_pre_fill`——各分项是同一累加器的增量。
- `:4577`：`let color = direct + env;`
- `:4679`：`lighting_terms_store(pixel, dims, t_emit, t_sun, t_local, t_diff, env, color, …)`，`spec = env`、`total = color`。
- 因此 $\sum \text{terms} \equiv \text{total}$，`component-ledger.mjs:264` 的 `closure` 只能测出 f16 打包误差。
- 真正有意义的量是 `displayOverTotal = linear_hdr / term_total`（`component-ledger.mjs:265`）：它覆盖环境解析、透明、TAA 等**闭合外阶段**，恰是 M6 / M7 的战场——但它未进报告表头、未进门禁。
- **改进方向**：门禁改为「逐项、逐像素、逐材质分层对 Cycles 的误差」+ `displayOverTotal ∈ [1 − ε, 1 + ε]`（静态、无透明位姿）。

#### F-3.5.b 多灯路径下局部光子项错误（S0）

- `opaque_deferred_lighting.ts:3616-3617`：`local_diff` 仅在确定性局部光路径有效，「MegaLights: 0」。簇内灯数超过 `RESTIR_DI_DIRECT_MAX_LIGHTS = 8` 即走 ReSTIR / MegaLights。
- `component-ledger.py:144-148`：`localSpecular = max(0, local − local_diff)` → 多灯时**全部局部光都被计为高光**，且不标 INVALID。只有 `quick/run.mjs:634-636` 有提示，账本没有。
- 另外 ambient fill 漫反射被并入 `t_local_diff`（`:4568-4570`），Cycles 无对应项，系统性抬高 `localDiffuse`。
- **改进方向**：分项通道增加 `local_path` 标志（确定性 / ReSTIR）；ReSTIR 像素的 local 子项标 INVALID；ambient fill 单独成项，不并入 local。

#### F-3.5.c 太阳 / 局部光子项只能比亮度（S1）

- `term_sun_diff` 以**亮度标量**写出（`:3637` `dot(sd, vec3f(0.2126, 0.7152, 0.0722))`）。亮度相减是线性的，均值没问题，但色度误差不可观测：物理天空的彩色地面辐照度下，金属镜面染色与漫反射色偏无法分离。
- `local_diff` 为 RGB，但账本只按亮度汇总（`component-ledger.py:229`）。
- **改进方向**：`term_sun_diff` 改为 RGB（每像素多 4 B，Capture-only）；子项报告增加色度误差（例如 $\Delta u'v'$）。

#### F-3.5.d 清漆与 BSDF 对齐项（S1，部分未证实）

- Cycles 侧固定 `Coat IOR = 1.5`（`render.py:287`）；未显式固定 GGX 分布（`render.py:227` 只创建 Principled BSDF，依赖 Blender 默认 `MULTI_GGX`），升级 Blender 可能静默改变。
- DiffCol 是否已含 coat 衰减、GlossCol 是否含 coat + base 两层，对 `sun / local / diffInd / specInd` 拆分的正确性至关重要——**未证实**。
- **改进方向**：显式设置 `bsdf.distribution` 与 `subsurface_method`；仿照 `calibrate.py` 增加「清漆平面 + 有色日光」单元场景自证 $\text{DiffDir}\cdot\text{DiffCol} + \text{GlossDir}\cdot\text{GlossCol} = \text{Combined}$。
- 引擎侧的多重散射能量补偿、镜面遮蔽、局部光距离窗口与 Cycles 的差异：窗口已有 `distanceFadeWarnings`（`index.mjs:300-310`）但只告警；其余两项需要逐 BRDF 白炉对照（T3 只覆盖了 albedo = 1 漫反射球）。

#### F-3.5.e 参考档质量与估计器混用（S0）

- 默认 128 spp + OIDN（`render.py:553-558`、`index.mjs:17-21`）；`parity.mjs:25` 的 `--reference`（1024 spp、无降噪）是可选项。降噪会抹平接触阴影与纹理，等于奖励引擎的模糊。
- `component-ledger.mjs:351` 永远用默认质量 `options: {}`。
- 分项相减混用估计器：主渲染（128 spp，**降噪**）− 太阳阶段（32 spp，**不降噪**，`render.py:710`）− 局部光阶段（64 spp，`render_components.py:33`）→ 残差 `diffEnvDirect` / `specEnvDirect` 被噪声与降噪偏差主导。
- **弹射截断**：`render.py:560-561` 漫反射 / 光泽上限 6。均匀反照率近似下漏掉的能量约为 $\rho^{6}$ 量级：ρ = 0.5 → 1.6%，0.6 → 4.7%，0.7 → 11.8%，已超出 M2 设定的 `1.00 ± 0.02` 对标带。
- **改进方向**：门禁强制 reference 档；分项阶段全部不降噪、同 spp；弹射上限提到 ≥ 32 或用 Russian roulette 无偏终止；增加「两个不同 seed 的 Cycles 互比」作为噪声底，阈值必须高于噪声底。

#### F-3.5.f 近裁剪面三角形被整三角丢弃（S0）

- `component-ledger.mjs:101`：任一顶点 `c[3] <= 1e-3` 即 `break`（`s.length < 3` → 丢弃）。
- `compare-renderers.mjs:114`：任一顶点 `c[3] <= 1e-4` 即 `behind = true` → 丢弃。
- **影响**：室内机位穿过相机的大地面 / 大墙面从物体 ID 光栅中消失 → 材质分层与逐物体统计漏掉地板；玻璃 mask 漏掉 → 显示自检把透明像素纳入 → 假 FAIL。
- **改进方向**：裁剪空间 Sutherland–Hodgman 近平面裁剪；更好的是直接读引擎 `instance_id` 通道，再映射到导出网格（单一来源）。

#### F-3.5.g T1 缓存键不完整、导出覆盖率无断言（S1）

- `index.mjs:350`：键包含 `render.py` 内容，**不含** `render_components.py`（局部光阶段只看文件是否存在：`component-ledger.mjs:353`）、`render_eevee.py`、Blender 版本、GPU 设备。
- 导出时没有 `geometry.snapshot` 的节点被静默跳过（`index.mjs:156-157`），只靠 `minGeometryMatch = 0.97`（`index.mjs:27`）兜底，即允许 3% 几何缺失。
- **改进方向**：所有 Blender 脚本 + `bpy.app.version_string` 进键；导出后对照引擎 `instance_id` 断言覆盖率 ≥ 99.9%。

### 3.6 T0 体积与参与介质真值（`t0-analytic-volume.mjs`）

| 编号 | 发现 | 证据 | 级别 |
|---|---|---|---|
| F-3.6.a | **散射角余弦符号正确**：入射方向 $-L$、出射方向 $-\text{dir}$，$\cos\theta = (-L)\cdot(-\text{dir}) = L\cdot\text{dir}$；HG 前向峰值出现在朝太阳看时 | `:172-175` | 核对通过；需补与引擎 Froxel 的同号单测（g = 0.8，迎光 / 背光亮度比） |
| F-3.6.b | 「任意步数精确到机器精度」只对**均匀、无遮挡**介质成立；光束遮挡在每段中点采样，固定 256 步 / 200 m（约 0.78 m / 段），光束边界被量化成确定性条带 | `:143-144, 182, 190-193, 251` | S1 |
| F-3.6.c | 只有单次散射；环境光项不做可见度（室内雾偏亮）；太阳路径自消光默认关闭 | `:159, 214-216` | S1 |
| F-3.6.d | 背景辐亮度取自引擎自身表面 HDR，非独立真值 | `:263` | S1 |
| F-3.6.e | 半透明表面与体积的合成顺序未定义 | — | S1（M6 / 体积前必须定义） |
| F-3.6.f | **Cycles 体积链路不存在**：`exportVolumeGridForCycles`、`effectiveWetSurfaceMaterial` 仅在 `tools/tests/diagnostics-upgrade.test.mjs` 被调用；`render.py` 无任何 Volume 代码。`tools/diagnostics/README.md:183-184` 的「1:1 消费」是超前声明 | rg 结果 | S1 |
| F-3.6.g | 网格把 RGB σ_t 压成均值 | `:296` | S1 |
| F-3.6.h | 体素中心约定：采样（`:121`，`*n - 0.5`）与导出（`:290-294`，`(i + 0.5)/n`）一致；但导入 Blender / VDB 时的半体素平移与 `engine (x, y, z) → Blender (x, −z, y)` 只有一句 `blenderTransformHint`（`:309`），**未实现** | — | S1 |

**改进方向**：沿射线用二分求解析遮挡区间，分段解析积分（遮挡边界处不再量化）；增加环境可见度射线；多次散射用 T1 Cycles 体积作真值、T0 只做单散射解析自检；补完 `render.py` 的 Principled Volume（VDB / 体素网格导入 + 坐标变换 + 半体素对齐单测）。

### 3.7 其他会静默放过问题的路径

| 编号 | 发现 | 证据 | 级别 |
|---|---|---|---|
| F-3.7.a | **NaN / 负值检测器先天失明**：延迟合成写 `linear_hdr` 前已 `max(…, 0)`（`opaque_deferred_lighting.ts:4601`）、非有限置 0（`:4609-4611`）；分项通道同样清洗（`:3620-3623`）。`numeric.nan / negative max 0` 对延迟路径必然通过，NaN 只表现为黑点 | 同左 | S0 |
| F-3.7.b | `set_effects renderScale`、`set_lighting_terms` 错误被 `.catch(() => {})` 吞掉：FSR3 位姿可能实际在 1.0x 下跑 | `run.mjs:88, 91` | S0 |
| F-3.7.c | 检测器未产出即 `continue`（视为不适用） | `verdict.mjs:11` | S0 |
| F-3.7.d | T2 设置失败被吞 | `t2-reference.mjs:35` | S0 |
| F-3.7.e | 显示变换失败时静默降级为 Reinhard | `video-parity.mjs:142-146` | S0 |
| F-3.7.f | 失败位姿被跳过，剩余位姿全过即判通过 | `compare-metrics.py:213-219` + `parity.mjs:117` | S0 |
| F-3.7.g | `gate.mjs:26` 只映射 `engine/src/`；改 `tools/diagnostics/**` 或 `thresholds.json` 不触发任何用例；未映射文件只打警告（`:77`） | — | S1 |
| F-3.7.h | 规则按目录前缀：`engine/src/render/gi/` 的位姿子集不含 `t1-specular`，而 M4 命中光照（`GiHitMaterial.ts`）在该目录下 | `source-map.json` rules | S1 |
| F-3.7.i | 去遮挡带在掠射地面误判（推导见附录 B）：1080p、60° 视场下掠射角 θ < 约 2.8° 的地面被当作轮廓排除 | `temporal.mjs:14, 48` | S2 |
| F-3.7.j | smoke 预算注释写「≤ 120 s」，实际 `SMOKE_BUDGET_MS = 300_000` | `gate.mjs:3` vs `run.mjs:53` | S2 |

**修法（F-3.7.a）**：Capture-only 增加「被清洗像素」原子计数（负值、非有限、65000 截顶三类分开计数），门禁要求三者为 0。其余：统一「失败即 INVALID」策略，禁止 `.catch(() => {})`。

---

## 4. 发现 · Goodhart 漏洞（指标可被刷分的结构）

> 判定思路：如果后续 Agent 只盯「让现有指标变绿」，哪些优化能让指标变好、但 3A 观感变差？每条给出代码成因与封堵方案。

| # | 刷分手法 | 代码成因 | 封堵方向 |
|---|---|---|---|
| G-1 | **过度时域平滑 / 空间降噪**，抹掉法线微纹理、木纹、砖缝 | 参考档默认 OIDN 降噪（`render.py:553-558`）本身就偏糊；FLIP 默认 67 PPD（F-3.4.a）；清晰度阈值 `sharpness.sharpRatioP10 min 0.5`（`pg-seed-gi-lab/thresholds.json`）允许 10% 的块损失一半高频能量；视频清晰度只报告不门禁 | 门禁强制 reference 档 + 噪声底校准；FLIP 用真实 PPD；按材质纹理区（albedo 高频区 mask）做带通能量比，门禁 $\lvert\log_2\rvert \le 0.1$ |
| G-2 | **暗部截断 / 暗部加偏置** | CVVDP `standard_fhd` 黑位与环境光掩蔽（F-3.4.c）；账本只比均值 | 暗部 EV 分带 log 误差门禁；HDR / OLED 显示模型 JOD |
| G-3 | **镜面反射粗糙度偷加偏置**（模糊反射换无噪声） | 材质分层只比能量均值（`component-ledger.py:293-300`），保能量的模糊不改变均值 | 镜面分层内比结构（梯度能量、SSIM）；场景中放棋盘格反射探针测 MTF50，按粗糙度档门禁 |
| G-4 | **亮部肩部藏误差** | LUT 在 $x \approx 58.9$ 处饱和、肩部斜率小（F-3.4.b） | HDR-FLIP + 亮部 EV 分带门禁 |
| G-5 | **去遮挡首帧 / 屏幕边缘崩坏被序列均值稀释** | 视频 FLIP 取均值（`video-metrics.py:266`）、清晰度取中位（`:273`）；去遮挡带误差只报告（`temporal.mjs:87-91, 112`）；屏幕边缘 1–2 px 直接跳过（`temporal.mjs:305-313`） | 门禁最差帧、逐帧 P95 / P99、去遮挡带误差、「恢复到 ε 以内所需帧数」；边缘带单独计分 |
| G-6 | **Post-TSR 独立半透明层与后处理绕过 `linear_hdr`** | 时域检测、视频、T2 全部基于 `linear_hdr`（TAA 输出、透明之前，`compare-renderers.mjs:96-99`）；视频走 `display.apply(linear_hdr)` 而非最终画面 | 增加最终输出（swapchain 前一张）AOV；视频与时域检测改用最终输出 |
| G-7 | **自报打分卡空过** | `parity.mjs:105-106`：全空 / 全「不适用」都能过；不检查 14 项齐全；首次打开可由工具 / 助手预填（`compare-metrics.py:186`） | 强制 14 键齐全；「不适用」走白名单并写理由；打分卡与图像集哈希、提交号、判定人绑定 |
| G-8 | **删掉失败位姿放行** | F-3.7.f | 门禁要求「请求的位姿集合 = 实际打分集合」 |
| G-9 | **闭合恒等式永远绿** | F-3.5.a | 改用 `displayOverTotal` + 逐项 / 逐像素 / 逐分层误差门禁 |
| G-10 | **只在静止相机下调参** | 唯一有门禁的画质线是静态（`compare-renderers.mjs:245` 关闭动态）；静止相机有专门的收敛策略（`GiSurfaceCache.ts:798-803`） | 动态画质必须进门禁（第 5、8 节） |
| G-11 | **悄悄放宽阈值** | `thresholds.json` 是普通 JSON，「只许收紧不许放宽」只写在 `note` 里 | CI 比对 git 历史：每个键只能单调收紧，放宽需 `approvedBy` + 日期字段 |
| G-12 | **自动曝光从不被比对** | `engine-display.mjs:61` 遇到自动曝光直接抛错 | 增加「锁定自动曝光后比对」位姿：先让自动曝光收敛，读出值，锁定后再与 Cycles 比对 |
| G-13 | **改诊断工具本身不触发门禁** | F-3.7.g | `tools/diagnostics/**` 与所有 `thresholds.json` 纳入 source-map，并触发对应工具自检（`--self-test`） |

---

## 5. 发现 · 面向 M3b → M8 的覆盖盲区

> 口径说明：设计文档 `docs/design/eengine-lighting-shading-architecture-2026-12.md:335, 347-349` 的路线中，**M6 = 3D Froxel 透明体积 + 物理粗糙折射**，**M7 = 极光滑镜面稀疏精确三角形 Hit Lighting**，**M8 = VSM / 流送零长尾 + 材质 PSO 冷编译**；大气 / 体积雾 / 天气在该文档里不是独立里程碑。下表两种口径都覆盖。

| 里程碑 | 真值缺失 / 导出器拒渲 / 指标失灵 | 可能需要的真值通道或探针 |
|---|---|---|
| **M3b** 动态场景 + 逐实例 Mesh SDF | Cycles 对比强制关闭动态（`compare-renderers.mjs:245`）；速度缺刚体运动（F-3.1.c）；T2 继承表面缓存滞后（F-3.2.e）；T0 只有太阳可见度一种 | ① `--cycles-every` 关键帧进门禁（以该帧导出场景的 T1 为真值）；② **阶跃事件探针**：盒子瞬移 / 天窗开合后 `diffInd` 回到 T1 ε 以内所需帧数；③ T0 近场 AO / 天空可见度解析 oracle（用于 < 10 cm 薄件，复用 `lib/bvh.mjs`） |
| **M4** 镜面 / 光泽反射 + C2 | 只有能量均值账本；无镜面来源标识；`gi/` 规则不触发 `t1-specular`（F-3.7.h） | `term_spec_source` 标识通道（屏幕 / SDF / 探针 / 天空权重）；镜面分层结构与 MTF 指标；修 source-map |
| **M5** 屏幕追踪 / 历史融合 / 短程 AO 内联 | 速度与 T2 的 S0 问题直接决定 M5 能否被正确评估；`contact-ao` 的 `0 Pass / 0 B` 不在诊断门禁里 | 先修 F-3.1、F-3.2；Cycles `ContactAO` AOV 已存在（`render.py:314-317`），可作为 1.2 m 短程 AO 真值；关闭态差分门禁（第 6 节第 6 块） |
| **M6** 透明体积 + 物理折射 / 水体吸收 | 引擎侧 `trans` 恒为 0（`component-ledger.py:133`）；透明像素被排除出账本（`:313-315`）；`cycles_glass` 只当缺口证据、不打分；导出器不导出 thickness / attenuation；焦散默认关闭（`render.py:24`） | `term_trans` 分项通道；导出 `KHR_materials_transmission / volume`（厚度、衰减色、衰减距离）；最终输出采集（G-6）；焦散口径（对齐 Cycles 开或关）**属于待决策项** |
| **M7（设计文档口径）** 稀疏精确三角形 Hit Lighting | 无清晰度 / MTF 指标；无有界队列的长尾门禁 | 屏外倒影 MTF 探针（铬球 + 棋盘格）；查询数量 / 队列溢出计数 + P99 / Max 门禁 |
| **大气 / 体积雾 / 云 / 天气（你的口径 M7）** | Cycles 体积链路不存在（F-3.6.f）；天空是从引擎烘焙后喂给 Cycles（`compare-renderers.mjs:306`），等于自己比自己；云的摊销关不掉（`registry.json:180-204`） | 独立的大气真值（Hillaire LUT 的离线 float64 参考或 Cycles Sky Texture 对照）；补 `render.py` Principled Volume + 体积弹射；云 / 天气的 Capture-only 开关登记；湿滑表面用 `effectiveWetSurfaceMaterial` 真正接入导出器 |
| **M8** VSM / 流送长尾 + PSO / 大规模 cooked 资产 | 导出静默跳过 cooked 节点（F-3.5.g）；T0 的 JS BVH 在百万三角形规模不可用；P99 实际是 24 帧里的最大值（第 6 节） | 导出覆盖率断言（对照 `instance_id`）；BVH 按场景哈希缓存 + worker_threads；≥ 1800 帧长时序长尾跑法 + 事件注入 |

---

## 6. 发现 · 硬件 Roofline 与画质校验的闭环度

### 6.1 现状：基本停留在文档规约，没有自动化硬门禁

| 账本维度（`docs/performance/README.md` §3） | 代码现状 | 证据 |
|---|---|---|
| P1 稳态逐 Pass Roofline（$T_{floor}$、$\eta$、字节账） | **无计算代码**；`timing` 只做 24 帧采集，不算不判 | rg `T_floor / roofline / BW_peak` 在 `tools/`、`validation/`、`engine/src/` 无计算命中；`quick/run.mjs:642-648` |
| ABBA 净胜证明 | 只比 p50；drift 阈值 5% 大于常见待测效应；无置信区间；`stable` 只是字段，不拒绝结果 | `tools/ecp/daemon.mjs:942-1091`（`:1021-1037, 1085`） |
| P2 动态长尾 P99 / Max | 最近秩算法在 24–30 样本时 P99 = max；无事件注入；无门禁 | `engine/src/devtools/Statistics.ts:27`；`perf capture` 默认 24 帧（`quick/run.mjs:210`） |
| P3 冷启动 / PSO | `run.mjs` 的 `cold-start` 只测 ready 时间与收敛曲线，无 PSO 编译窗口 | `run.mjs:187-207` |
| P4 `0 Pass / 0 B` | 只存在于各特性自己的 contract / oracle 测试（`engine/tests/contract/fog-w2.test.mjs` 等），不在诊断门禁里；`vram-soak` 只看总量增长 | `run.mjs:208-237` |
| 微架构 | `tools/audit/shader-isa-audit.mjs` 审计的是 AMD gfx1100 ISA；开发基准卡是 NVIDIA Turing，占用率结论不能直接迁移 | `shader-isa-audit.mjs:3, 23` |

### 6.2 提案：Roofline 账本的最小闭环构成（7 个组成部分）

1. **逐 Pass 成本模型**：每个 Pass 在代码旁登记 `costModel(frame) → { bytesRead, bytesWritten, aluOps, texFetches, activeElements }`，从 FrameGraph 的资源格式 / 尺寸 / 活跃工作集推导（稀疏工作用 GPU 计数器读回的活跃数）。
2. **GPU 档案**：`perf-profiles/<adapterFingerprint>.json`，记录规格峰值；运行时用 copy / 只读 / 只写三种微基准实测**可持续带宽**作分母（WebGPU 无 DRAM 计数器，只能「模型下限 + 实测时间」）。
3. **计算与判定**：按 scope 名把 timestamp 与成本模型对齐，算 $T_{floor} = \max(B/BW, W_{alu}/F, W_{tex}/T)$ 与 $\eta$；按瓶颈类型设 $\eta$ 下限；对「未解释毫秒」（整帧 − Σscope）设上限。
4. **统计上成立的 ABBA**：每腿 ≥ 120 帧；对中位差做 bootstrap 95% 置信区间；判定「净胜」需区间不含 0 且 $\lvert\Delta\rvert > 2 \times \max(\text{aDrift}, \text{bDrift})$；`stable = false` 直接 INVALID。
5. **长尾跑法**：≥ 1800 帧真实节奏，注入事件（VG 批量页发布、VSM 全失效、急甩、动态光源移动）；报告 P99 / P99.9 / Max 及样本数，样本不足时不允许报 P99.9。
6. **关闭态差分**：特性开 / 关两次采集，比对 Pass 列表、`ResourceAccounting.liveBytes`、FrameGraph 瞬态峰值、readback 次数，关闭态必须严格为 0。
7. **接入门禁**：`gate.mjs` 新增 `perf` tier，纳入 `source-map.json`；结果写入与画质账本同目录的 `roofline.json`，实现「同一本账」。

---

## 7. 发现 · 执行效率、I/O 与可维护性

### 7.1 1920×1080 下的数据量

| 项 | 计算 | 量级 |
|---|---|---|
| 单个 f16 RGBA 通道 | 1920 × 1080 × 4 × 2 B | 16.6 MB |
| base64 后 | × 4/3 | 22.1 MB |
| 账本每位姿通道数 | `linear_hdr`、`term_total`、5 个 `term_*`、`term_sun_diff`、`term_local_diff`、`sssr_raw`、`depth_linear`、`gi_irradiance`、`gi_sky_vis`、`albedo`、`roughness_metallic`、`ao`（`component-ledger.mjs:179-184`） | 16 个，约 265 MB 原始 / 353 MB base64 |
| 视频 T2 | 36 帧 × 24 次累积 × 16.6 MB | **约 14.3 GB 走 CDP**（最大瓶颈） |
| CPU 解码 | Node 逐元素 `halfToFloat`（`session.mjs:93-98`） | 每通道 8.3M 次函数调用 |

### 7.2 零精度损失的加速方向

1. **GPU 端累积**：在 GPU 上用补偿求和（Kahan / f32 双缓冲）累积 N 帧，每帧只读回一次 → 视频 T2 读回量降为 1/24。
2. **二进制传输**：页面通过 vite 中间件 POST `ArrayBuffer`，去掉 base64 + JSON；Node 侧直接 `Float16Array` / 查表解码。
3. **FLIP 只算一次**：`compare-metrics.py:55-56` 与 `video-metrics.py:48-49` 每张图算两遍，热力图可由误差图直接上色。
4. **显示变换在引擎内执行**：见 F-3.4.d，顺带去掉 `engine-display.mjs:108-136` 每像素分配数组的开销。
5. **常驻 Blender worker**：每位姿现在拉起 3 次 Blender（主渲染 + 太阳、局部光、EEVEE），可合并为一个常驻进程按任务队列渲染。
6. **复用 T0 BVH**：`t0-analytic-shadow.mjs:20` 每位姿重建，可按场景几何哈希缓存，并用 worker_threads 并行追踪。
7. **自适应 settle**：`component-ledger.mjs:65` 默认 2400 帧，改为分块漂移 < ε 自动停止（与 F-3.4.g 的收敛门禁同一实现）。

### 7.3 可维护性

- 三处各自实现了一份 tonemap：`compare-renderers.mjs:54-64`、`video-parity.mjs:102-113`、`run.mjs:460-473`，另有 `temporal.mjs:27-38` 的 `x/(1+x)` 显示域。建议收敛到 `lib/` 单一实现。
- 三角形光栅实现了两份（`component-ledger.mjs:90-123`、`compare-renderers.mjs:101-136`），且都有 F-3.5.f 的缺陷。
- 文档与代码漂移：`compare-renderers.mjs:9` 曝光注释、`tools/diagnostics/README.md:183-184` 体积「1:1」、`gate.mjs:3` smoke 预算、`AgentBridge.ts:154` reset 覆盖描述。

---

## 8. 提案：方向、取舍与优先级建议

### 8.1 核心主张

**先让测量可信，再谈门禁与优化。** 现有数字中有一部分来自存在缺陷的测量链（速度、T2、闭合恒等式、静默吞错）。如果先把它们接进门禁，门禁锁住的会是错误数字；如果先用它们指导优化，就会重演 AGENTS.md 记录的 2026-12-10 M1 教训。

### 8.2 提案方向

| 方向 | 解决的问题 | 主要思路 | 备选与取舍 |
|---|---|---|---|
| **PR-D1 测量链「失败可见」** | F-3.7.b–f、F-3.3.f | 全工具统一「失败即 INVALID」，禁止 `.catch(() => {})` 与「检测器缺席即通过」 | 无实质备选；成本最低、前置所有其他方向 |
| **PR-D2 诊断几何约定单一来源** | F-3.1.a–f | 诊断 AOV 直接复用生产 `temporal_reproject_pixel()` 与 seed 解码，导出带约定元数据 | 备选：诊断侧自实现并加单测——维护两份实现，长期必漂移，不推荐 |
| **PR-D3 T2 重新定义** | F-3.2.b–e | T2 =「切历史、关 TAA 混合、冻结估计策略、累积到分块收敛」；明确 T2 只度量摊销与延迟，物理偏差以 T1 为真值 | 备选：保留现 T2 只作参考——无法支撑动态门禁 |
| **PR-D4 对标线与动态线接入门禁** | §2 拓扑、F-3.4.g、G-7、G-8 | parity / ledger / video 进入 `layer` / `full` tier；位姿集合相等、打分卡完整性、单位与收敛自检进入判定 | 取舍：全量运行耗时增加，需配合第 7 节加速 |
| **PR-D5 指标体系补盲** | F-3.4、G-1 ~ G-6 | HDR 域 / EV 分带 / 结构与 MTF / 最差帧与恢复帧数；FLIP 与 CVVDP 同观察几何 | 取舍：指标增多带来阈值标定工作，须以真值噪声底为下限 |
| **PR-D6 Roofline 账本最小闭环** | 第 6 节 | 第 6.2 节 7 个组成部分 | 备选：只做 ABBA 统计化——能证明「变快」，证明不了「离下限多远」 |
| **PR-D7 运行效率重构** | 第 7 节 | GPU 端累积、二进制传输、常驻 Blender 等 | 不改变结论，只改变迭代成本；可与任一方向并行 |

### 8.3 按严重度的 S0 问题索引

表中「可证伪判据」是该问题解决后应能观察到的结果，供后续详细设计时作为验收依据的候选。

| # | 问题 | 位置 | 改进方向 | 可证伪判据 |
|---|---|---|---|---|
|---|---|---|---|---|
| M-01 | 速度符号 | `EcpAuditReadback.ts:397`；`temporal.mjs:273, 310-312` | 元数据写约定，检测器断言并据此取号 | 单测用引擎公式生成速度，平移序列 RMS < 0.005 |
| M-02 | 速度含抖动 | `NativeTemporalSeed.ts:288`；`FinalPixelAbi.ts:171-174` | AOV 减去抖动差 | 静止相机 + 抖动开：速度 \|v\| < 1e-3 px |
| M-03 | 速度缺刚体 | `EcpAuditReadback.ts:378-399`；`NativeTemporalSeed.ts:97-99` | 复用 TAA 刚体重投影 | 移动盒上 AOV 速度 = 解析速度（误差 < 0.05 px） |
| M-04 | T2 被历史污染 | `video-parity.mjs:236, 247-249`；`t2-reference.mjs:44-50` | 每帧切历史、关 TAA 混合、累积到收敛 | 单帧 T2 与静止 2400 帧收敛结果误差 < 噪声底 |
| M-05 | sweep 的 T2 用缺陷通道 | `sweep.mjs:198`；`EcpAuditReadback.ts:129` | 修 `pre_taa_hdr` 或改用 `term_total`；移除 `temporal-stage.mjs:35` 回退 | 抖动开时帧间差 > 0（证明是带抖动输入） |
| M-06 | 门禁拓扑 | `source-map.json` tiers；两个用例 `"gate": false` | parity / ledger / video 进 `layer` / `full` tier，并赋阈值 | `gate.mjs plan` 能列出这三条线 |
| M-07 | 失败位姿放行 / 打分卡空过 | `compare-metrics.py:213-219`；`parity.mjs:105-117` | 位姿集合相等检查；14 键齐全；不适用白名单 | 删一个位姿 → 门禁 FAIL |
| M-08 | 参考档质量 | `render.py:553-561`；`component-ledger.mjs:351` | 强制 reference；分项同 spp 不降噪；弹射 ≥ 32；固定 GGX | 两 seed Cycles 互比得到噪声底，阈值 > 噪声底 |
| M-09 | FLIP PPD 与显示自检 | `compare-metrics.py:55, 110`；`video-metrics.py:48` | FLIP 用 CVVDP 同几何；自检收紧 / 改为页内 present | 引擎截图 vs 页内 present 的 Cycles 自检 FLIP < 0.005 |
| M-10 | 闭合恒等式 / 多灯子项 | `opaque_deferred_lighting.ts:4567-4679`；`component-ledger.py:144-148` | `displayOverTotal` 门禁；`local_path` 标志；ReSTIR 像素 INVALID | 9 盏灯场景账本报 INVALID 而非数值 |
| M-11 | 近裁剪面三角形 | `component-ledger.mjs:101`；`compare-renderers.mjs:114` | 近平面裁剪或读 `instance_id` | 相机贴地机位地板像素覆盖率 ≥ 99.9% |
| M-12 | NaN / 负值失明 | `opaque_deferred_lighting.ts:3620-3623, 4601-4611` | Capture-only 清洗计数 | 注入 NaN 材质 → 计数 > 0 |
| M-13 | 静默吞错 | `run.mjs:88, 91`；`verdict.mjs:11`；`t2-reference.mjs:35`；`video-parity.mjs:142-146`；`adapters.mjs:194` | 统一失败即 INVALID | 断开 ECP → 该位姿 INVALID |
| M-14 | 快速重置残留与续跑身份 | `AgentBridge.ts:2130-2167`；`ViewRenderState.ts:129-138`；`GiSurfaceCache.ts:591-602`；`run.mjs:496, 503` | 注册表驱动 reset + 首帧自检读回；运行身份含 diff 哈希 | 位姿顺序 A→B 与 B→A 的结果差 < 噪声底 |
| M-15 | 单位 / 收敛自检进门禁 | `compare-renderers.mjs:146-155, 289-297` | 进 `parity.mjs` checks；漂移改分块 | 未收敛位姿 → INVALID |

### 8.4 S1 / S2 缺口摘要

- **S1**：HDR / 暗部 / 结构指标；动态真值重建；视频最差帧与去遮挡；透射与体积真值；导出覆盖率与规模；Roofline 闭环；门禁按消费者映射与阈值单调性；T0 体积积分；子项色度与清漆自证；自动曝光比对位姿。
- **S2**：第 7.2 节加速方向；tonemap 与三角形光栅收敛为单一实现；文档与代码漂移（F-3.4.f、F-3.7.j、`tools/diagnostics/README.md` 体积声明、`AgentBridge.ts:154`）；掠射角去遮挡带；速度最近深度扩张；面积滤波预览。

### 8.5 建议的推进逻辑（供详细设计参考，非排期）

```
PR-D1 失败可见 → PR-D2 几何约定 → PR-D3 T2 重定义
→ 参考档与指标口径（M-08 / M-09）→ 账本正确性（M-10 ~ M-12）
→ PR-D4 接入门禁 → PR-D5 指标补盲 → PR-D6 Roofline 闭环（PR-D7 全程并行）
```

---

## 9. 开放问题：进入详细设计前需补的证据

| # | 未证实项 | 为什么静态读不出 | 最小验证（L0 / L1，按 AGENTS.md 节奏） |
|---|---|---|---|
| U-1 | SSSR、屏幕探针、XeGTAO、FSR3、Local VSM / LightGrid 历史是否被 `resetPending → cameraCut` 覆盖 | 需要沿 `RendererCore.ts:4875, 5009, 5762, 5810` 追到每个 owner 的消费点 | L0：`rg` 每个 owner 的 `reset` / `resetHistory` 参数来源；L1：重置后首帧读各历史有效位 |
| U-2 | `NativeTaaRuntime` 实际混合因子 α 与 clamp 方式 | 未走读 TAA 着色器 | L0：读 TAA WGSL 的 history weight；代入附录 B 的 $\bar w$ 公式 |
| U-3 | 屏幕探针轮转、`GiDynamicClassifier`、VSM 脏页预算是否依赖帧序号 | 未完整走读 | L0：`rg frameIndex|frame_index` 于对应模块 |
| U-4 | Cycles DiffCol / GlossCol 在清漆下是否含 coat 衰减 | 依赖 Blender 5.3 内部实现 | L1：清漆平面单元场景，验证分项相加 = Combined |
| U-5 | `standard_fhd` 的精确 PPD | 取决于所装 pycvvdp 的 `display_models.json` | L0：读取该 JSON |
| U-6 | `pg-lighting-parity` 各机位簇内灯数是否超过 8（触发 ReSTIR，使 `term_local_diff` 失效） | 运行时数据 | L1：`quick/run.mjs cachevs` 已有 `localDiffCoverage` 提示，可直接读 |

### 9.1 待决策

| # | 事项 | 说明 |
|---|---|---|
| Q-D1 | M6 焦散口径 | Cycles 参考是否开启焦散，决定玻璃 / 水体对标的真值定义 |
| Q-D2 | 门禁阈值的噪声底标定方法 | 以两 seed Cycles 互比、T2 重复运行方差中的哪一个作为下限 |
| Q-D3 | 全量门禁的运行时长上限 | 影响 PR-D4 与 PR-D7 的先后 |

---

## 附录 A：走读文件清单

**标尺文档**：`AGENTS.md`、`docs/PRODUCT.md`、`docs/performance/README.md`、`docs/design/eengine-lighting-shading-architecture-2026-12.md`（§0–2、§6–8）

**总控与门禁**：`tools/diagnostics/{parity.mjs, compare-renderers.mjs, compare-metrics.py, run.mjs, gate.mjs, verdict.mjs, source-map.json}`；`validation/labs/proving-ground/pg-lighting-parity/{pg.case.json, thresholds.json}`；`validation/labs/proving-ground/pg-seed-gi-lab/{pg.case.json（检索）, thresholds.json}`

**分项对账**：`tools/diagnostics/{component-ledger.mjs, component-ledger.py}`；`engine/src/devtools/{AgentBridge.ts（相关段）, EcpAuditReadback.ts（相关段）, CaptureOverrides.ts, Statistics.ts}`；`engine/src/shaders/opaque_deferred_lighting.ts:3605-3638, 4560-4689`

**真值发生器**：`tools/diagnostics/oracles/{t0-analytic-shadow.mjs, t0-analytic-volume.mjs, surface.mjs, t2-reference.mjs}`；`tools/diagnostics/oracles/t1-cycles/{index.mjs, render.py（材质 / 配置段）, render_components.py（检索）}`；`tools/diagnostics/lib/{engine-display.mjs, resample.mjs}`

**动态 / 检测 / 归因**：`tools/diagnostics/{video-parity.mjs, video-metrics.py, temporal-stage.mjs, physical-stage.mjs}`；`tools/diagnostics/detectors/{temporal.mjs, physical.mjs / numeric.mjs / leak.mjs / furnace.mjs（检索）}`；`tools/diagnostics/browser/{session.mjs, adapters.mjs}`；`tools/diagnostics/quick/run.mjs`；`tools/diagnostics/knobs/{registry.json, sweep.mjs（检索）}`；`tools/tests/{diagnostics-gate.test.mjs, diagnostics-upgrade.test.mjs}`

**引擎侧追溯**：`engine/src/render/pipeline/RendererCore.ts:2075-2222, 4920-4942`；`engine/src/render/ViewRenderState.ts`；`engine/src/render/TemporalFabric.ts`；`engine/src/render/gi/GiSurfaceCache.ts:590-1000`；`engine/src/render/temporal/NativeTemporalSeed.ts`（检索）；`engine/src/gpu/FinalPixelAbi.ts:142-187`；`engine/src/render/surface/SurfacePresentPass.ts:160-205`；`examples/modules/gi-lab/main.ts:365-470`；`tools/ecp/daemon.mjs:940-1092`；`tools/audit/shader-isa-audit.mjs:1-40`

> 说明：`attribution/{physical, sun-shadow}.mjs`、`detectors/{shadow-edge, physical}.mjs` 的完整函数体、`lib/{bvh, raster}.mjs`、`render_eevee.py`、`calibrate.py` 只做了检索级核对，本报告未对其下独立结论。

---

## 附录 B：关键推导速查

| 项 | 公式 | 数值 |
|---|---|---|
| 速度符号错配 | 采样点 $= x - v = 2x - p_{prev}$ | 错位 $2\lvert v\rvert$（10 px/帧 → 20 px） |
| 抖动混入 | $v_{static} = J_{prev} - J_{cur}$，$\lvert J\rvert \le 0.5$ 内部像素 | ≤ 1 内部 px；0.67x 时 ≈ 1.5 输出 px |
| T2 历史残余权重 | $\bar w = \dfrac{(1-\alpha)(1-(1-\alpha)^N)}{N\alpha}$ | α=0.1, N=24 → 0.35；α=0.05 → 0.56 |
| LUT 饱和点 | $0.244161\log_{10}(5.555556x+0.047996)+0.386036=1$ | $x \approx 58.9$ |
| FLIP vs CVVDP PPD | $PPD = d\tan 1° / p$，$d = 60$ cm，$p \approx 0.0277$ cm | ≈ 37.8（FLIP 默认 67，相差 1.77×） |
| Cycles 弹射截断 | 漏失能量 ≈ $\rho^{6}$ 量级 | ρ=0.5: 1.6%；0.6: 4.7%；0.7: 11.8% |
| 掠射去遮挡误判 | $\Delta d/d \approx \cot\theta\cdot\Delta\theta$，$\Delta\theta = 60°/1080$ rad ≈ 9.7e-4；阈值 0.02 | θ < 约 2.8° 的地面被判为轮廓 |
| 账本读回量 | 16 通道 × 16.6 MB | ≈ 265 MB / 位姿（base64 ≈ 353 MB） |
| 视频 T2 读回量 | 36 × 24 × 16.6 MB | ≈ 14.3 GB |

---

*本提案的所有 `文件:行` 以审计时工作树为准。进入实施前请按 AGENTS.md「先读代码定根因」节奏，对第 9 节开放问题先做 L0 / L1 证伪。*
