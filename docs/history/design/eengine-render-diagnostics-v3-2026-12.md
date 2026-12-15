---
id: design/eengine-render-diagnostics-v3-2026-12
state: history
verifies:
  files:
    - tools/audit/run-audit.mjs
    - tools/audit/run-visual-motion-forensics.mjs
    - tools/audit/visual-motion-forensics.py
    - tools/audit/visual-audit.py
    - tools/audit/white-furnace-audit.mjs
    - tools/audit/blender-cycles-aov.py
    - tools/audit/shader-isa-audit.mjs
    - tools/audit/arch-audit.mjs
    - tools/ecp/daemon.mjs
    - tools/ecp/gpu-lock.mjs
    - engine/src/devtools/AgentBridge.ts
    - engine/src/devtools/EcpAuditReadback.ts
    - engine/src/devtools/GpuTimingRuntime.ts
    - engine/src/debug/RenderDebugView.ts
    - engine/src/framegraph/GPUFrameTiming.ts
    - validation/src/runner/run-case.mjs
    - validation/src/shared/registry.mjs
    - validation/labs/host/host.mjs
    - examples/modules/gi-lab/scene.ts
---

# 渲染诊断系统 v3 设计：以真值和缺陷检测器为核心的效果靶场

[Native Shading 不变量](../architecture/native-shading.md) · [DevTools 系统设计](EEngine-DevTools-System-Spec.md) · [验证入口](../VALIDATION.md) · [Validation Case 协议](../specs/validation-case.md) · [终局架构 V2](eengine-endgame-architecture-v2.md) · [计划 V2 的 A 卡](eengine-endgame-refactoring-plan-v2.md#2-a-可信对照与证据身份)

> 原 D4 中涉及证据完整性、测量纠偏和判定的任务按[V2 计划 A](eengine-endgame-refactoring-plan-v2.md)承接。诊断 v3 仍提供工具结构与历史设计依据。正式对标需逐项核对当前生产消费者、实际命令覆盖和参考资格。

> **2026-12-09 原决策。** D1–D3 已闭合，D4 部分完成，当时并入 [gi-lab 场景验证](../workstreams/gi-lab-full-test.md)（原工作线见 [历史](../history/workstreams/render-diagnostics-v3.md)）。**撤销**：§4 的 L0–L7 专用效果靶场、§6 中依赖专用靶场的交付，以及 §8 中以靶场为前提的 `tools/audit/` 退役；改为在 `gi-lab` 一个示例内用逐模块 Capture-only 反事实拆分耦合缺陷。其余结构（真值、探针、检测器、判定与台账、性能同账、门禁）继续有效。

---

## 1. 产品合同与决策

### 1.1 要解决的问题

EEngine 的定位是极致性能加 AAA 画质。上一轮 `tools/audit/` 全流程跑完后，总账结论是"12/12 模块 PASS"，可最简单的 `gi-lab` 示例在 60 FPS 下仍然肉眼可见地问题百出。可见诊断系统本身是失效的。v3 必须同时做到以下五点：

1. **查得到**：用户可见的缺陷能被自动报出，不靠人工翻图。
2. **定位得到**：每个缺陷归因到产生它的 owner 和中间产品，而不是只停在"最终画面不对"。
3. **判得准**：基于独立真值给出自动 PASS/FAIL，阈值随版本管理；检测器本身也要证明自己的灵敏度和误报率。
4. **跑得快**：改一处之后，相关回归能在分钟级完成。
5. **性能和画质同一本账**：任何节流、摊销、棋盘格、阻尼，都必须同时给出性能收益和画质代价。

### 1.2 种子缺陷集（v3 的验收标准）

种子缺陷来自用户录屏：`gi-lab`，正午太阳，60 FPS，相机漫游。v3 交付的最低要求是自动报出这 5 类缺陷，并归因到模块。

| 编号 | 现象 | 出现位置 | 期望归因 |
|---|---|---|---|
| S1 | 阴影边缘锯齿、梳齿 | 地面、红墙上的投影 | 太阳 VSM（分页 / 级别 / 滤波） |
| S2 | 光滑地面反射成块马赛克，金属球有黑斑和噪点 | 球阵下方地面、金属球 | SSSR / 反射回退 |
| S3 | 墙根亮线漏光，地面孤立亮斑 | 柱后墙根、箱体旁 | 直光阴影或 GI 漏光，薄几何接缝 |
| S4 | 暗部发死，接触处纯黑块 | 蓝箱背光面、内室 | GI 弹射 / AO |
| S5 | 运动中红墙出现色彩涂抹和拖影 | 转身经过红墙 | 时域历史 / GI 延迟 |

只要还有一类报不出来，诊断系统就不算合格，D1–D4 不能闭合。

### 1.3 非目标

- **不在本设计里修渲染缺陷。** 诊断系统先跑出完整缺陷台账，再另开修复工作线，按 L0→L7 推进。
- **不改生产 ABI，不给生产路径加任何开销。** 遵守 [DevTools 设计 §8](EEngine-DevTools-System-Spec.md)：不为诊断新增 submit 或 marker pass，不做本帧 GPU→CPU→GPU 控制，不加常驻全分辨率 reducer。
- **不取代 Nsight / RGA。** v3 只负责编排它们，在需要深挖热点时调用。
- **不拿历史提交或历史截图当基准。** 旧版本本身没有被独立真值验证过，"和以前一样"不能算正确。

### 1.4 决策

**选定**：在现有 `validation/` 用例体系和 DevTools Capture 体系上，建一套"用例 → 探针 → 真值 → 检测器 → 判定"的诊断系统。用例库就是覆盖 L0–L7 的效果靶场。`tools/audit/` 中可复用的能力并进来，其余退役。

**不选**：

- *在 `tools/audit/` 上补机位、加阈值。* 根因在方法上（见 §2.2），不在覆盖面上。机位再多，全图平均指标和自比较基线仍然看不见局部缺陷。
- *和旧提交对照（A/B / bisect）做主判据。* 旧版本不是真值。bisect 只在已经有真值判据之后，用来定位"哪个提交引入的"，可以作为辅助手段。
- *另起一套独立 runner / store。* 仓库已经有冻结的 [Validation Case 协议 v4](../specs/validation-case.md)、常驻宿主 `validation/labs/host/host.mjs` 和 DevTools 的 `FrameStore` / Capture。`tools/audit/` 绕开这两套，正是"三套体系互不认账"的来源之一。

**会推翻本推荐的证据**：如果 D1 完成后，T0 解析真值加阴影边缘、漏光检测器在种子机位上仍然报不出 S1 / S3，或者误报率无法压到可用水平，就要回头检查真值和探针的思路，而不是继续往下建。

---

## 2. 现役与根因

### 2.1 现役组成

| 组件 | 入口 | 实际作用 |
|---|---|---|
| 编排 | `tools/audit/run-audit.mjs`（8 种 `--mode`） | 白炉、gi-lab 5 机位、3 个大场景、冷启动、时域、显存浸泡 |
| 运动取证 | `tools/audit/run-visual-motion-forensics.mjs` + `visual-motion-forensics.py` | 帧锁步进、效果 ON/OFF 对比、指标和热图 |
| 一次性批处理 | `tools/audit/collect-batch1/2/3/3-final/3-supplement.mjs` | 每轮体检各写一个 |
| 引擎侧通道 | `engine/src/devtools/AgentBridge.ts`（ECP，约 45 个 action） | `pause/step/sweep_step`、`set_effects`、`set_debug_view`、`capture_aov_float`、`inspect_pixel_full`、`scan_anomalies`、`vram_snapshot` |
| AOV | `engine/src/devtools/EcpAuditReadback.ts` | 18 个通道：`albedo ao depth_linear emissive geo_normal gi_irradiance gi_sky_vis indirect_diffuse indirect_specular instance_id linear_hdr local_direct normal pre_taa_hdr roughness_metallic sssr_raw sun_shadow velocity` |
| 调试视图 | `engine/src/debug/RenderDebugView.ts` | 34 个视图，其中约 10 个标为 unsupported（如 HZB/Frustum/Cone reject、LOD/Cluster、SW/HW 分类、Metallic、Occlusion、Diffuse/Specular IBL） |
| GPU 计时 | `GPUFrameTiming.ts`、`GpuTimingRuntime.ts` | 每个真实 native pass 一组 timestamp |
| 真值 | `white-furnace-audit.mjs`、`blender-cycles-aov.py` | 白炉 13 球；Cycles AOV |
| 静态 | `shader-isa-audit.mjs`、`arch-audit.mjs` | RGA ISA、依赖和死代码审计 |
| 常驻服务 | `tools/ecp/daemon.mjs`、`gpu-lock.mjs` | ECP 守护进程、GPU 串行锁 |

### 2.2 为什么"做了一轮，问题还在"

| # | 根因 | 源码证据 |
|---|---|---|
| R1 | **测的位置太少，而且写死。** 只有 3 个大场景和 gi-lab 5 机位，缺陷常出现的贴墙、掠射、阴影边界位置都不在其中。 | `run-visual-motion-forensics.mjs` 的 `TRUE_MOTION_SPECS`（`warehouse.basePos [-5.07, 4.70, 88]` 等硬编码） |
| R2 | **拿自己的旧截图当基线。** 旧图本身就有缺陷，比较结果只能说明"和以前一样"。 | 同文件 `BASELINE_IMAGES` 指向 `.local/validation/deep-audit-2026-12/...png` |
| R3 | **只看最终画面，看不到中间结果。** 缺少 VSM 分页/级别、反射命中/置信度/回退、GI probe 有效性/年龄、时域拒绝/去遮挡/clamp、曝光、LOD/HZB 等中间产品，缺陷无法归因。 | `EcpAuditReadback.ts` 只有 18 个通道；`RenderDebugView.ts` 约 10 个 unsupported |
| R4 | **全图取平均，没有专门找缺陷的手段。** 面积不到 1% 的锯齿和亮线在平均后消失；异常扫描只查 NaN、Inf、负值和亮度大于 100 的萤火虫。 | `visual-motion-forensics.py` 的 `compute_tone_metrics`、`laplacian_energy` 等全图统计；`AgentBridge.scanHdrAnomalies` 默认 `fireflyThreshold = 100` |
| R5 | **不会自动判失败。** 分析脚本只算指标、画热图，没有阈值，也不输出结论；测试和验证代码都不消费它的结果。"PASS"是写总账时人工解读出来的。 | `engine/tests`、`validation`、`examples/tests` 中无引用；总账中能量比 0.77× 和 1.39× 同样记为通过 |
| R6 | **一次性脚本，修复和验收用同一把尺。** 指标被压下去了，缺陷却转移到指标测不到的地方。例如沸腾率靠阻尼和摊销压低，代价是拖影。 | `collect-batch*` 系列；见附录 A 的摊销点 |
| R7 | **跑一轮要几个小时。** 每次冷启动 Chrome 和 Vite、加载大场景，再固定等 12–64 帧，导致修完之后很难马上复测。 | `run-audit.mjs` 中 `wait_settle({ frames: 12/20/24/64 })` |
| R8 | **性能和画质分开测。** 摊销优化的画质代价从未被测量过。 | 附录 A 的旋钮在两套工具里都不登记 |

### 2.3 与已有体系的关系

| 已有体系 | v3 中的角色 |
|---|---|
| [Validation Case 协议](../specs/validation-case.md) + `run-case.mjs` + `registry.mjs` | 用例身份、产物声明、运行入口。靶场用例先以 `validation/labs/` 形态落地（与 case 同一运行时形状，不改冻结协议），阈值冻结后再转正为 `validation/cases/`。 |
| `validation/labs/host/host.mjs` | 常驻 Chrome + Vite，是 v3 的运行宿主。 |
| [DevTools](EEngine-DevTools-System-Spec.md) `DevToolsRuntime → FrameStore`，Off / Live / Capture | 探针唯一的落点。中间产品和 GPU 计数器都作为 owner 在 **Capture** 下的 debug product / counter 注册，并标注 altered workload。不另建 store。 |
| ECP（`AgentBridge`、`tools/ecp/daemon.mjs`） | 控制通道，保留：步进、效果开关、抓取、像素读取。 |
| `tools/audit/` | 真值和静态审计能力迁入 `tools/diagnostics/`；编排脚本和批处理退役（§8）。 |

---

## 3. 目标架构

```text
Case（validation/labs/proving-ground/<id>/case.yaml + scene.ts）
  声明：场景描述 · 开启的效果 · 相机/光源/几何轨迹 · 要抓的中间产品 · 真值类型 · 检测器与阈值 · gate 标记
        │
        ▼
Runner（run-case.mjs 适配 + lab host 常驻）
  热加载用例 → 帧锁步进 → 收敛信号 → 抓取 → 写产物（只存裁切与指标）
        │                              ▲
        ▼                              │ Capture 模式 debug product / counter
Probe（引擎内，DevTools Capture）───────┘
        │
        ▼
Oracle（tools/diagnostics/oracles）：T0 解析 · T1 Cycles · T2 引擎参考模式 · T3 物理不变量
        │
        ▼
Detector（tools/diagnostics/detectors）：每类缺陷一个，只看局部最差区域
        │
        ▼
Verdict（tools/diagnostics/verdict）：PASS/FAIL + 归因 → 缺陷台账 JSON/HTML → gate
```

### 3.1 Owner 边界

| Owner | 负责 | 不负责 |
|---|---|---|
| Case | 场景、轨迹、效果组合、真值选择、检测器参数、阈值版本 | 运行和分析逻辑 |
| Runner | 宿主复用、GPU 锁、确定性（固定 dt、jitter 序列、种子）、收敛判定、产物身份（构建哈希、设备、配置） | 判定 |
| Probe（各效果 owner） | 自身中间产品的语义、格式和无效值编码，以及计数器 | 跨模块比较 |
| Oracle | 与引擎无关的期望值；声明自己的适用范围和误差 | 引擎内部 |
| Detector | 单一缺陷类的度量、最差区域定位、得分 | 选择阈值 |
| Verdict | 套用阈值、归因、写台账、gate 退出码 | 修改阈值 |

### 3.2 用例格式（草案）

```yaml
id: pg-l3-sun-shadow-edge
layer: L3
scene: ./scene.ts            # 引擎场景；同一份描述导出给 T0 / Cycles
effects: { only: [sun, vsm] } # 其余全部关闭
profile: formal-1080p
trajectories: [static, grazing, sun-sweep]
probes: [sun_shadow, vsm_page_level, depth_linear, geo_normal]
oracle: { kind: T0-analytic-shadow }
detectors:
  - { id: shadow-edge, roi: oracle-edges, metrics: [edgeOffsetPx.p99, jaggyEnergy.p99] }
  - { id: leak, roi: oracle-occluded, metrics: [overshootLuma.max] }
thresholds: { ref: ./thresholds.yaml, version: 1 }
gate: true
```

**标准轨迹集**（每个用例按需选用）：`static`（收敛）、`slow-pan`、`wall-hug`（距离小于 0.5 m）、`grazing`（掠射小于 10°）、`fast-whip`、`light-move`、`geometry-move`。轨迹描述的是相对场景特征的运动，不再硬编码世界坐标。

### 3.3 真值（Oracle）

| 级别 | 来源 | 适用 | 局限 |
|---|---|---|---|
| **T0 解析** | CPU 对用例场景的三角形做光线投射（同一份场景描述） | 阴影掩码和边界、直接光照、可见性、遮挡区域、mip/LOD 期望分布 | 只适用于简单几何和点/方向光 |
| **T1 物理** | Cycles（复用 `blender-cycles-aov.py`），场景由同一描述导出 | GI、AO、反射、色溢、能量 | 慢，按需离线生成并按场景哈希缓存 |
| **T2 引擎参考模式** | 同一提交、Capture-only 的 altered profile：全部摊销 / 节流 / 棋盘格 / 阻尼关闭，全帧率、高采样，64 次 jitter 累积代替 TAA | 时域效果、性能旋钮的画质代价 | 自身必须先在 T0 / T1 用例上通过校准，才能被采信 |
| **T3 不变量** | 物理约束 | 能量守恒（白炉），完全遮挡区亮度上限，静止收敛后帧间差趋零，无 NaN/Inf/负值 | 只能证伪，不能给出期望图像 |

**运动帧的真值**：在同一相机位姿下，静止收敛后的帧（T2 参考模式或生产模式均可，取决于被测项目）。拖影、鬼影、细节损失都和它比较，去遮挡区域单独统计。这样不依赖任何历史截图。

**真值自校准**：T2 必须在 T0 / T1 用例上通过，才能作为其他用例的真值；T1 的场景导出由几何和材质的往返一致性检查保证。

### 3.4 探针（Probe）

**中间产品注册**：每个效果 owner 声明自己的中间产品，包括名称、格式、单位/坐标、有效零、无效值编码、生命周期。注册后在 Capture 下可以按浮点精度抓取。在现有 18 个通道之外，需要补齐：

| 层 | 新增中间产品 |
|---|---|
| L1 | LOD / cluster 级别，HZB / frustum / cone 剔除掩码，SW/HW 光栅分类 |
| L2 | VT 实际采样 mip、驻留缺页掩码 |
| L3 | VSM 分页、级别、页年龄，原始阴影可见度（滤波前 / 后），局部光 cluster 溢出 |
| L4 | AO 原始与时域稳定后的结果 |
| L5 | GI probe 位置、有效性、年龄，surface cache 命中，World SDF 窗口 |
| L6 | 反射命中、置信度、光线长度、回退来源掩码 |
| L7 | 历史拒绝、去遮挡、clamp 包围盒、曝光值、TSR/TAA 混合权重 |

**GPU 不变量计数器**：每个 pass 可选地累加 NaN、越界、溢出、回退命中、摊销跳过的比例，按 DevTools 现有的 readback ring 延迟读回，不进入本帧控制。

**自动归因**：按管线顺序，把每个中间产品和对应真值（或 T2 参考模式下的同名产品）比较；第一个超出阈值的产品就是缺陷归属。台账里记录这条比较链。

**开销**：Off / Live 下不创建任何探针资源；只有 Capture 下按用例声明创建，并标注 altered workload 和 ADD 成本，符合 [DevTools §4、§8](EEngine-DevTools-System-Spec.md)。

### 3.5 检测器（Detector）

| 检测器 | 度量 | 对应种子 |
|---|---|---|
| `numeric` | NaN / Inf / 负值 / 萤火虫（亮度相对局部中值的倍数，不用绝对值 100） | — |
| `shadow-edge` | 沿真值边界法向取剖面：边缘位置误差 p99、锯齿频谱能量、悬浮距离 | S1 |
| `leak` | 真值遮挡区内亮度上限越界的最大值和连通面积 | S3 |
| `blockiness` | 4×4 / 8×8 块边界能量，与真值的比值 | S2 |
| `dark-hole` | 真值"应亮"区内暗像素连通块的面积和深度 | S2、S4 |
| `energy-roi` | 局部区域能量比，与 T1 比较，看分位数而不是均值 | S4 |
| `ghosting` | 运动帧与同位姿静止收敛帧的差，排除去遮挡区域 | S5 |
| `flicker` | 静止收敛后的帧间方差；运动中的重投影残差 | — |
| `convergence` | 进入真值 ε 范围所需的帧数 | S5 |
| `sharpness` | 与 T2 比较的高频能量比 | — |

所有检测器统一输出：最差 K 个区域的坐标、三联裁切（引擎 / 真值 / 差异）、得分和所用阈值版本。

**检测器自校准**（缺这一步，前面的指标都不可信）：

- **注入测试**：在真值图上注入已知缺陷，如阴影平移 N 像素、阶梯锯齿、块状伪影、鬼影、漏光带，扫描注入强度，要求检测器的报警强度单调，并在声明的灵敏度处报出。
- **零误报基线**：把真值图本身作为输入，必须全部 PASS。
- **种子集**：§1.2 中的 S1–S5 必须被报出。

注入测试作为检测器的单元测试纳入仓库，修改检测器时必须同时通过。

### 3.6 判定与台账

- 阈值写在用例的 `thresholds.yaml` 里，并带版本号。初值由校准得出；**冻结和修改都需要用户确认**（[AGENTS.md](../../AGENTS.md) 规则 4）。工作线页记录当前冻结版本。
- 判定输出 `PASS / FAIL / INVALID`。INVALID 表示环境、宿主或产物身份不满足，不能把它当作 PASS。
- 缺陷台账（`.local/diagnostics/<run>/ledger.json` + `report.html`）每条记录包含：缺陷类、用例、轨迹和帧、最差区域裁切、归因链、疑似 owner、构建哈希。
- `gate: true` 的用例组成回归门禁；修改某模块时，提交前跑该模块对应的 gate 用例。

### 3.7 性能与画质同一本账

- **预算旋钮登记**：附录 A 中的摊销、节流、棋盘格、阻尼点，统一登记为命名旋钮（owner、默认值、取值范围、作用帧率）。参考模式就是"所有旋钮取最高画质"。
- **旋钮扫描**：对每个旋钮，在对应用例上扫描取值，同时记录 GPU 时间（静止 / 运动 / 冷启动的 p50、p99）和相对 T2 的检测器得分，画出取舍曲线。
- **准入规则**：默认取值的画质代价超过阈值，判为不合格；性能收益按 [Native Shading §5](../architecture/native-shading.md) 的盈亏原则核算，不赚钱的旋钮删除。

### 3.8 运行与效率

- 复用 `validation/labs/host/host.mjs` 常驻宿主，用例热加载，不重开浏览器。
- 用 owner 上报的"收敛完成"信号（历史稳定、流送空闲、VSM 无脏页）代替固定等待 N 帧，并设置超时；超时判 INVALID。
- **改动映射**：维护 `源文件 → owner → 用例` 映射，只跑受影响的用例。
- **三档运行**：
  - `smoke`：gate 用例，目标 2 分钟以内；
  - `layer`：按管线层跑，目标约 10 分钟；
  - `full`：全部用例，后台运行。
- 产物只存最差区域裁切和指标；原始浮点帧按需重抓。
- GPU 任务通过 `gpu-lock.mjs` 严格串行；单个用例的显存上限按 4 GB 设备协商。

---

## 4. 用例矩阵（效果靶场）

> **2026-12-09 撤销**：下表的专用效果靶场不再建设。现行做法是在 `gi-lab`（`pg-seed-gi-lab`）一个用例内覆盖下表各层，靠逐模块关闭的反事实拆分耦合缺陷；换示例时复制该用例模板。下表保留为「每层测什么、用什么检测器和真值」的清单。

每个用例只开被测效果，其余全部关闭。先测单个效果，再测有意义的两两组合，最后测完整场景（`gi-lab`、Sponza、Bistro、Warehouse），完整场景只做冒烟检查和种子复现。

| 层 | 靶场用例 | 主要检测器 | 真值 |
|---|---|---|---|
| L0 帧运行时 | 冷启动、resize、长时间漫游、设备丢失 | `numeric`、显存增长、历史重置计数 | T3 |
| L1 几何与可见性 | 细杆阵列、高密网格、遮挡后物体、LOD 过渡 | 弹出、裂缝、细物体闪烁 | T0 可见性 |
| L2 材质与纹理 | UV 棋盘地面、掠射、法线测试板、VT 大纹理 | `sharpness`、`blockiness`、mip 跳变 | T0 mip 分布 |
| L3 太阳直光 / VSM | 立方体、斜墙、细柱 × 太阳角度扫描 | `shadow-edge`、`leak`、自阴影条纹 | T0 阴影 |
| L3b 局部光 | 点光源 / 聚光灯阵列、移动光源、cluster 溢出 | `flicker`、`energy-roi` | T0 直接光 |
| L4 AO | 墙角、接触面、薄缝 | `dark-hole`、`energy-roi` | T1 AO |
| L5 GI | Cornell、薄墙、暗室、色溢板 | `leak`、`energy-roi`、`convergence`、`ghosting` | T1 + T3 |
| L6 反射 | 镜面地板、粗糙度渐变条、球阵、屏幕边缘截断 | `blockiness`、`dark-hole`、`energy-roi` | T1 + T2 |
| L7 时域与后处理 | 旋转高对比物、细线、移动物体、曝光阶跃 | `ghosting`、`flicker`、`sharpness`、`convergence` | T2 + 静止收敛帧 |
| 其他 | 透明、雾、天空、云、植被、天气 | 按同样方式后续补齐 | — |

---

## 5. 成本与约束

- **生产开销为 0**：Off / Live 不创建任何 v3 资源；探针、计数器和参考模式只在 Capture 下存在，并标注 altered workload。
- **Capture 成本**：每个用例声明需要抓的产品；单次抓取的显存和读回字节按 4 GB 设备设上限，超限时拒绝该用例并给出原因，不缩小生产工作量。
- **遵守 [AGENTS.md](../../AGENTS.md)**：GPU 严格串行；超过 1 分钟的命令放后台；不运行全库测试，模块验证只跑点名文件；直接在当前分支工作。
- **能力协商**：探针格式和读回路径按实际 adapter 能力协商；不支持时该用例判 INVALID，不静默跳过。

---

## 6. 实施卡

每张卡做完都必须是可用的系统，不交半成品。卡内按依赖推进；做到卡的退出条件后再提交（1–3 个提交），不自动进入下一张。

### D1 内核与第一组检测器（下一模块，写透）

**交付**

1. `validation/labs/proving-ground/` 骨架：用例格式（§3.2）、registry 接入、lab host 适配、产物身份（构建哈希、设备、配置）。
2. `tools/diagnostics/`：
   - `oracles/t0-analytic`：与引擎共用的场景描述格式，CPU 光线投射生成阴影掩码、边界和遮挡区域；
   - `detectors/numeric | shadow-edge | leak`；
   - `verdict`（阈值、判定、台账 JSON/HTML）。
3. 两个靶场用例：
   - `pg-l3-sun-shadow-edge`：立方体、斜墙、细柱，配合太阳角度扫描；
   - `pg-l3-l5-leak`：墙地交接、薄墙、柱根。
4. 种子复现用例 `pg-seed-gi-lab`：复用 `examples/modules/gi-lab/scene.ts`，固定录屏中 S1 / S3 出现的位姿。
5. 探针：复用现有 `sun_shadow`、`depth_linear`、`geo_normal`，新增 VSM 分页/级别和滤波前原始可见度（Capture-only）。
6. 检测器注入测试和零误报基线测试。

**端到端数据流**：case.yaml → runner 加载场景并按轨迹逐帧步进 → Capture 抓取 HDR、`sun_shadow`、VSM 分页/级别、深度和法线 → T0 用同一场景描述和相机生成真值掩码 → `shadow-edge` / `leak` 在真值边界和遮挡区内计算最差区域 → verdict 判定并写台账。

**退出条件**

- 注入测试：灵敏度单调，并在声明强度处报出；真值输入时零误报。
- `pg-seed-gi-lab` 自动报出 **S1**，台账裁切经用户目视确认。（2026-12-09 用户批准：D1 证明 S3 墙根亮线不在太阳直接光可见度中，S3 移交 D4 由 T1 物理真值判定。）
- 两个靶场用例在当前 HEAD 上给出完整台账，不要求 PASS，因为这一卡的目的是把问题如实报出来。
- `smoke` 档跑完 D1 的全部用例不超过 2 分钟（不含首次 Cycles，D1 也用不到 Cycles）。

### D2 探针与归因

- **交付**：补齐 §3.4 的 L1–L7 中间产品注册，接入 GPU 不变量计数器，实现自动归因链；补上 RenderDebugView 中 unsupported 视图背后真正需要的产品。
- **退出条件**：S1 的台账自动给出正确 owner（D1 已能区分 transient 与 persistent）；每个新增产品都有格式、无效值和生命周期的合同测试。

### D3 时域

- **交付**：T2 参考模式（Capture-only altered profile）及其在 T0 用例上的校准；运动帧的"同位姿静止收敛帧"真值；`ghosting`、`flicker`、`convergence`、`sharpness` 检测器；L7 用例。
- **退出条件**：自动报出 **S5**；T2 在 T0 用例上通过校准。

### D4 物理真值

> 2026-12-09 用户决定：D4、D5、D6 在工作线中合并为一张卡一次完成。交付与退出条件取以下三节的并集，内部顺序仍为 D4 → D5 → D6。

- **交付**：同一场景描述导出 Cycles，场景哈希缓存；`blockiness`、`dark-hole`、`energy-roi` 检测器；L4 / L5 / L6 用例。
- **退出条件**：自动报出 **S2**、**S3**、**S4**；T1 往返一致性检查通过。

### D5 性能与画质同账

- **交付**：附录 A 中旋钮的命名登记、扫描工具和取舍曲线，以及准入判定。
- **退出条件**：附录 A 中每个旋钮都有画质代价和性能收益数据，以及判定结果。

### D6 门禁与收尾

- **交付**：源文件到用例的映射、`smoke / layer / full` 三档、gate 接入日常开发流程；L0–L2 和其他效果用例补齐；`tools/audit/` 退役（§8）；更新 `VALIDATION.md` 和相关 domain 文档。
- **退出条件**：旧编排和批处理脚本删除，新流程能覆盖它们原有的有效用途。

D1–D4 闭合后，种子集 S1–S5 全部能被自动发现和归因。之后用这套系统对 L0–L7 做地毯式排查，另开修复工作线。

---

## 7. 停问点与待决问题

需要用户拍板的：

1. **阈值**：初值在校准后提交给用户确认；冻结后修改同样需要确认。
2. **用例转正**：从 `validation/labs/` 转到 `validation/cases/`，如果需要新增 caseKind，就要修改冻结的 Validation Case 协议 v4，属于外部合同变更，需要用户批准。D1–D5 都先用 labs 形态，不触碰冻结协议。
3. **种子位姿**：S1–S5 需要录屏中对应的相机位姿。方案是由用户在 `gi-lab` 中用 ECP 记录位姿；如果不方便，就从录屏人工对齐。
4. **探针接口**：如果某个效果暴露中间产品需要改动其 owner 的外部 ABI（而不只是 Capture 下的 debug product），按 AGENTS 规则先停下来询问。

实现层面待定，D1 内自行决定并记入工作线日志：

- 检测器实现语言：沿用 Python + numpy（复用现有算法），还是统一到 Node。倾向 Python，由 runner 批量调用。
- T0 光线投射是在 CPU 上用 JS/Python 实现，还是用离线 WASM；以 1080p 单帧耗时在秒级以内为准。
- Cycles 在 4 GB 显存设备上的渲染时长和缓存策略（D4）。

---

## 8. 旧工具的处理

| 处理 | 对象 |
|---|---|
| **保留** | ECP（`AgentBridge`、`tools/ecp/*`）、`gpu-lock.mjs`、`validation/labs/host/host.mjs`、`shader-isa-audit.mjs`、`arch-audit.mjs`、`nsight-bridge.mjs` / `gpu-capture-helpers.mjs`（按需深挖） |
| **迁入 `tools/diagnostics/`** | `white-furnace-audit.mjs`（变为 T3 用例）、`blender-cycles-aov.py`（变为 T1 生成器）、`visual-audit.py` / `visual-motion-forensics.py` 中可复用的指标算法（拆成检测器，并补齐自校准） |
| **退役（D6）** | `run-audit.mjs` 的各个模式、`run-visual-motion-forensics.mjs`、`collect-batch*` 系列、`BASELINE_IMAGES` 旧截图基线、人工撰写结论的总账方式 |

`docs/audits/` 下的两份总账已于 2026-12-09 移入 `docs/history/audits/`，不再作为验收依据。2026-12-09 起退役表不再以专用靶场为前提。保留 `run-audit.mjs` 大场景模式，其余条目按[重构计划 V2](eengine-endgame-refactoring-plan-v2.md)涉及的实际消费者逐项核对。

---

## 附录 A：当前源码中的摊销 / 节流点（D5 旋钮登记起点）

以下为源码现状，供登记参考，不代表完整清单；D5 开始时以全库检索结果为准。

| 位置 | 内容 |
|---|---|
| `engine/src/gpu/VirtualTextureResidency.ts:1173` | 稳态下 BC7 转码每 3 帧一次 |
| `engine/src/render/program/FrameProgramLowering.ts:282` | 静止时 VT 硬件反馈 1/8 率，fold 1/4 率 |
| `engine/src/gpu/GeometryPageStreamingRuntime.ts:1133` | `frameIndex % 8` 节流 |
| `engine/src/gpu/ScenePublication.ts:1235` | 全世界 native 准备随模型到达摊销 |
| `engine/src/gpu/VirtualTextureFeedback.ts:235` | 静止帧关闭反馈 |
| `engine/src/render/gi/GiScreenProbes.ts:1037–1060, 1310` | 运动时 50% 棋盘格追踪 |
| `engine/src/render/gi/GiSurfaceCache.ts:702, 711` | 运动中 birth 查询摊销；静止时每 8 帧 8 个 cell |
| `engine/src/render/reflections/SssrRuntime.ts:892–945` | 慢速运动时 50% 时域棋盘格 |
| `engine/src/render/environment/PhysicalWeather.ts:22–23` | 1/4 或 1/2 分辨率 2×2 时域棋盘格 |
| `engine/src/render/environment/CloudView.ts:143, 311` | 8 片轮转、交错 |
| `engine/src/render/pipeline/RendererCore.ts:6115` | 流送观察每 30 帧一次（非 Capture） |
| Wave 4 引入项 | World SDF 稳态限速 64/48、VSM 2×2 轮转 demand、静态 GI 5× 萤火虫阻尼、SSSR 掠射容差放宽：D5 开始时逐项定位到源码 |
