---
id: eengine-lighting-composition-2026-12
state: current
status: 草案，待用户批准（2026-12-10）
verifies:
  files:
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/shaders/native/native_transparency.ts
    - engine/src/shaders/ambient_fill.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - tools/diagnostics/component-ledger.mjs
---

# 光照组合层：渲染方程分项 owner 合同

> 草案。批准前不改生产路径。入口：[gi-lab 全量测试工作线](../workstreams/gi-lab-full-test.md)；证据：[分量对账报告](../reports/2026-12-10-cycles-parity-baseline/README.md)、工作线日志 2026-12-10 各条。

## 1. 问题

[Native Shading 不变量](../architecture/native-shading.md) §3 已要求「Reflection / GI 必须指定与 specular / diffuse IBL 的替换或混合关系，不能重复叠加能量」。现状没有一个地方定义每一项，结果是：

1. **同一项在多处、按多套公式计算。** 不透明延迟光照（`opaque_deferred_lighting.ts` Phase 1 / 2 / 3 / 3B）、非延迟 Native Surface（`native_surface.ts::native_environment`）、透明前向（`native_transparency.ts`）、ECP 诊断读回（`EcpAuditReadback` 的 G-Buffer 重建）各自组合间接光。ECP 分量读回相加 ≠ 画面（corridor 0.60 vs 0.52）。
2. **项之间的交接靠魔法常数。** 例：GI 远距淡出 `smoothstep(34, 40, depth)`，室内判定 `gi_sky < 0.55`，GI 镜面置信 `smoothstep(0.25, 0.70)`、可见度 `smoothstep(0.20, 0.55)·v`，「局部镜面」`mix(SH(R), GI 漫反射辐照度, roughness²)`（用漫反射辐照度冒充镜面辐亮度），SSSR 合成 `radiance·(1−conf) + refl·route_w`，接触 AO 在 GI 下减半 `mix(1, ao, 0.5)`。每个常数单独看合理，合起来没有能量守恒约束。
3. **同一能量记两次。** 折叠矩形光（ambient fill）在 direct-only 与 diffuse-only / specular-only 两组诊断模式里都被计入（`ambient_fill.ts::eval_ambient_fill_lighting`）。
4. **分项不可观测。** 唯一的分项手段是 `PhysicalLightingDiagnostic` 切模式：要换帧、受 TAA / GI / SSSR 历史影响（切换后 48 帧仍残留 ~9%），且 GI / SSSR 的反馈会读到诊断图（已修：诊断模式下保持上一帧全光照捕获）。对账一个机位要 ~5 分钟，仍要靠「停够帧」保证可信。

## 2. 目标

- 画面 = Σ 分项，**逐像素、同一帧、同一份代码**：生产合成写一个分项结构，最终 HDR 是它的和；诊断只是把结构的某个字段写出去。闭合误差 = 0（浮点舍入内）。
- 每一项有且仅有一个 owner、一个输入定义、一份对应的 Cycles pass。改一项不会改另一项。
- 交接规则写成权重分配（partition of unity）：同一项的多个来源（例如 SSSR / GI 追踪 / 天空 IBL 之于间接镜面）权重和恒为 1，不再有加性混合。
- 不加独立 frame submit、不加生产 pass；分项输出只在诊断请求时编译（冷路径 0 成本）。

非目标：本设计不换 GI 算法（Surface Cache 粗、SH-L1 带宽、无逐物体 SDF 属于 GI 重构，另立设计）；不改材质 BRDF。

## 3. 分项定义（与 Cycles 一一对应）

| 项 | 定义 | owner（生产） | Cycles 对应 |
|---|---|---|---|
| `emit` | 表面自发光 | 材质（Native Surface 写 base radiance） | Emit |
| `sun` | 太阳直接光（漫反射 + 镜面，含 VSM / 接触阴影 / 云影） | 物理太阳 | sun 阶段 DiffDir·DiffCol + GlossDir·GlossCol |
| `local` | 局部光直接光（点 / 聚 / 矩形，**含折叠矩形光**） | 局部光（ReSTIR DI / LTC） | local 阶段（`render_components.py`） |
| `diffInd` | 其余全部漫反射：天空、发光体经反弹、多次反弹 | GI（天空可见度在 GI 内部处理，IBL 是 GI 的 miss） | DiffInd·DiffCol + (DiffDir − sun − local)·DiffCol |
| `specInd` | 其余全部镜面：天空反射、场景反射 | 反射（SSSR → GI 追踪 → 天空 IBL，权重和 = 1） | GlossInd·GlossCol + (GlossDir − sun − local)·GlossCol |
| `trans` | 透射（透明层） | 透明层 | Transmission*（物理玻璃时） |

规则：

- 一份能量只属于一项。折叠矩形光是 `local`，不再在任何间接项出现。
- 间接项只接受「辐亮度 × 权重」的凸组合，不接受「辐照度冒充辐亮度」。
- AO / 接触遮蔽属于各项的可见度输入，在各项内部乘，不在合成处二次乘。
- 透明前向与不透明走同一套分项函数（目前透明层只有屏幕 GI 探针近似，见 P1-4b）。

## 4. 机制

1. **分项结构**：`LightingTerms { emit, sun, local, diffInd, specInd }`（Rec.2020 预曝光，与 HDR 同空间）。Phase 1 / 2 / 3 / 3B 与 `native_environment`、透明前向都写进这个结构；最后一步 `hdr = Σ terms`。
2. **诊断输出**：编译期开关 `termAov`（只在诊断请求时编译）把指定字段写到 HDR 或 AOV。`PhysicalLightingDiagnostic` 改为选择字段，**不再改变光照计算本身**，因此不再有反馈污染、切换瞬态与停帧要求。ECP `capture_aov_float` 增加 `term_*` 通道，删除 G-Buffer 重建的那套公式。
3. **对账**：`component-ledger` 每机位只抓一帧、5 个通道；闭合门槛 |Σ−合计| ≤ 0.1%。

## 5. 分阶段（每阶段一次原子切换，用对账验收）

| 阶段 | 内容 | 画面变化 | 验收 |
|---|---|---|---|
| C0 | 分项结构 + 诊断输出，公式原样搬入 | 无（逐像素一致） | 闭合 ≤ 0.1%；6 机位与 C0 前画面差 ≤ 1/255 |
| C1 | 折叠矩形光只属于 `local`；AO 只在项内乘一次 | 小 | 对账：local / diffInd 比值变化与预期一致 |
| C2 | `specInd` 权重分配：SSSR 置信 → GI 追踪 → 天空 IBL，和 = 1；删除「漫反射冒充镜面」 | 中 | 对账 specInd；SSSR 马赛克（P1-2）单独复核 |
| C3 | `diffInd` 单一来源：GI 输出完整入射辐照度（含天空 × 可见度），删除合成处的 IBL 回退混合与 34–40 m 淡出 | 中 | 对账 diffInd；gi-lab 漏光 / 暗部用例复核 |
| C4 | 透明前向接入同一分项函数 | 小 | glass 机位 |

C0 是纯重构，可以先做；C1–C4 每步都会改画面，每步单独提交、单独跑对账与 parity。

## 6. 风险与成本

- 分项结构增加寄存器压力（5 × vec3）。C0 必须实测 1080p 主链耗时，回退门槛：+0.1 ms。
- C2 / C3 删除的常数里有一部分在压噪点 / 漏光（例如 `smoothstep(0.20, 0.55)` 在压室内天空漏光闪烁）。删除前用对账 + gi-lab 用例证明对应缺陷由 GI 本身解决，否则保留并在合同里写明它是哪一项的可见度。
- GI 收敛慢（corridor 2400 帧仍在涨）不是本设计能解决的，单独列缺陷。

## 7. 当前对账结果（2026-12-10，`.local/diagnostics/ledger-20261210-022920/`）

条件：lighting-parity 6 机位 1080p；每机位收敛 2400 帧、每个诊断模式 200 帧；诊断期间上一帧光照捕获保持；Cycles 128 spp 降噪（局部光阶段 64 spp）。闭合（Σ 项 / 合计）引擎 0.994–1.014、Cycles 0.998–1.006；引擎漂移 0.91（atrium）–1.00。

每格：引擎 / Cycles 亮度比（该项占 Cycles 合计；带符号误差占合计）。

| 机位 | 太阳直接 | 局部直接 | 间接漫反射 | 间接镜面 | 合计 |
|---|---|---|---|---|---|
| hall | 1.12（6%；+0.7%） | 0.89（36%；−4.1%） | **0.80**（36%；−7.1%） | **0.70**（21%；−6.3%） | 0.82 |
| floor | 1.09（6%；+0.6%） | 1.14（20%；+2.8%） | **0.67**（58%；−19.1%） | **0.63**（17%；−6.2%） | 0.79 |
| shafts | 0.99（23%；−0.2%） | 1.18（23%；+4.2%） | **0.69**（45%；−13.7%） | 0.73（9%；−2.5%） | 0.88 |
| corridor | —（0%） | 0.90（50%；−5.2%） | 1.08（38%；+2.9%） | 0.87（4%；−0.6%） | 0.97 |
| atrium | 1.00（45%；+0.2%） | 1.09（11%；+1.0%） | **0.66**（33%；−11.2%） | **0.49**（12%；−6.0%） | 0.84 |
| glass | —（0%） | 0.96（57%；−2.5%） | 1.04（33%；+1.3%） | 0.88（9%；−1.1%） | 0.97 |

结论：

1. **直接光基本对**：太阳 0.99–1.12，局部光 0.89–1.18。局部光的偏差集中在「Hall north wall low」（floor 8.6×、shafts 7.3×，Cycles 那里几乎没有局部光）：局部光穿墙 / 阴影漏光，新缺陷。
2. **差距集中在太阳 / 天空驱动的间接漫反射**：主厅四机位 0.66–0.80，是这四个机位最大的误差项（−7 至 −19%）；由局部光驱动的 corridor / glass 反而 1.04–1.08。Cycles 细分显示这部分几乎全是多次反弹（diffInd 28–55%，天空直接照到漫反射只有 1–4%）。即 GI 对「被太阳照亮的表面再反弹」严重不足，暖色色溢（P1-1）就在这里；天花板只有 0.45–0.51。
3. **间接镜面 0.49–0.73**（主厅），第二大误差项；金属球、清漆球最差（0.33–0.36）。
4. GI 收敛极慢：atrium 在 2400 帧后仍有 9% 漂移。

因此重构顺序上 C3（间接漫反射单一来源）之前，应先查清 GI 对太阳反弹的能量损失（Surface Cache 的太阳注入 / 多次反弹），否则组合层重构只会把一个偏暗的输入正确地加起来。
