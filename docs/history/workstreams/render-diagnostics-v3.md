---
id: render-diagnostics-v3
state: history
verifies:
  files:
    - docs/design/eengine-render-diagnostics-v3-2026-12.md
    - engine/src/devtools/EcpAuditReadback.ts
    - validation/labs/host/lab-host.mjs
    - examples/modules/gi-lab/main.ts
---

# 渲染诊断系统 v3 工作线

[设计](../../design/eengine-render-diagnostics-v3-2026-12.md) · [日志](render-diagnostics-v3-log.md) · [验证入口](../../VALIDATION.md)

## 状态（2026-12-09）

- 设计已于 2026-12-09 经用户审阅批准，工作直接在 `master` 上进行，不另开分支。
- **D1 已闭合（2026-12-09）。** 集中验收 1–4 全部满足：S1 由用户目视确认；S3 经用户批准移交 D4。
- **当前卡：D3 时域（实现与验收 1/3/4 已完成，验收 2 待用户目视确认 S5）。** D3 结论：运动中的时域误差主 owner 为 **`gi/diffuse-lag`**（7 个运动位姿合计约 70 万误差像素中占 99%）：转身经过红墙时，GI 漫反射跟不上相机，整间屋子的色调从暖色红光反弹跳到冷色天光，静止收敛后才恢复，而不是 TAA 历史拖尾。静止时也有问题：cornell 静止 8 帧中 6% 的像素闪烁（log 亮度标准差 > 0.15）；切镜后 48 帧内误差面积仍约 6%，未收敛。
- **D4–D6 合并为一张卡（2026-12-09 用户要求）**：见 [D4 合并卡](#d4-物理真值性能同账与门禁合并卡)。S5 的目视确认并入合并卡的集中验收，与 S2–S4 一起进行。
- **D4 合并卡：未闭合，2026-12-09 按用户要求部分提交。** 已完成：T1 Cycles 真值与往返一致性（8 个 T1 位姿全部 VALID，太阳一致率 1.0）、blockiness / dark-hole / energy-roi 检测器与物理归因、种子 T1 位姿与 S2–S4 draft 阈值、白炉 T3（PASS，误差 0.001）、L0 运行时用例、三档门禁与源文件映射、旋钮登记、Capture-only 覆盖开关与 T2 / 扫描代码。未完成：S2 证据偏弱（新判据未在 GPU 复跑）；S2–S5 用户目视确认；T2 校准（只跑 1 个位姿）；旋钮扫描与判定；L0 两个位姿 verdict 为 INVALID（判定作用域已改、未复跑）；专用 L4 / L5 / L6 靶场未建（S2 / S3 / S4 仍在 gi-lab 上测）；`tools/audit/` 退役与对照表；`docs/VALIDATION.md` 只加了门禁入口；smoke 计时。大场景用例与 `run-audit.mjs` 退役推迟到 L1/L2。
- **D2 已闭合（2026-12-09）。** 验收 1、2、3、5 全部满足；第 4 项中，冻结补帧的反事实（0.935）和合成靶场上的滤波反事实（0.96）达标，gi-lab 上的滤波反事实只有 0.63，经用户决定标为待定后闭合（见[待验证问题](#待验证问题)）。阴影阈值口径（硬/软真值、像素/texel 归一化）经用户决定暂不冻结。
- D2 结论（S1 归因）：运动中的锯齿和漏光，主 owner 是 **`vsm/coarse-fallback`**：相机运动时 25%–70% 的受光像素落在粗糙回退页上，精细页来不及生成；冻结补帧后 93.5% 恢复正确。静止细遮挡物的锯齿，主 owner 是 **`vsm/depth-content`**：阴影图本身精度不足；偏置设为 0 只能修好 15%–20%，说明不是偏置问题。
- 入口：`node tools/diagnostics/run.mjs <case-id> [...] [--smoke]`。门禁命令为 `node tools/diagnostics/run.mjs pg-seed-gi-lab pg-l3-sun-shadow-edge --smoke`，实测 111 s，预算 120 s。
- D1 结论：太阳直接光阴影的主要缺陷有两类。第一类是**运动中阴影更新滞后**，属于 transient，冻结补帧后消失；gi-lab 快速平移时 8.8 万像素漏光，走动中锯齿 3.0 px。第二类是**细遮挡物和远处掠射受体的阴影精度不足**，属于 persistent；6 cm 柱、桌腿的阴影尖端被滤波吃掉，远处掠射地面上偏移 p99 达 10.8 px。静止的 gi-lab 18 个机位与真值一致，偏移不超过 1 px，无漏光。
- 种子缺陷 S1–S5 的定义见[设计 §1.2](../../design/eengine-render-diagnostics-v3-2026-12.md#12-种子缺陷集v3-的验收标准)。

## 模块表

| 模块 | 目标与设计 | 验收口径 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **D1 内核与第一组检测器** | 用例 / 运行器 / T0 阴影真值 / numeric · shadow-edge · leak / 判定与台账（[设计 §6 D1](../../design/eengine-render-diagnostics-v3-2026-12.md#d1-内核与第一组检测器下一模块写透)） | [D1 卡](#d1-内核与第一组检测器)（✅ 已闭合） | `.local/diagnostics/pg-seed-gi-lab-20261209-105845/`、`pg-l3-sun-shadow-edge-20261209-111502/`、`*-smoke-20261209-1121*`（未纳入版本管理） | 见日志 |
| **D2 探针与归因** | 产品目录 + L3 太阳可见度分解探针 + 自动归因与反事实校验（[设计 §6 D2](../../design/eengine-render-diagnostics-v3-2026-12.md#d2-探针与归因)） | [D2 卡](#d2-探针与归因)（✅ 已闭合，gi-lab 滤波反事实待定） | `.local/diagnostics/pg-seed-gi-lab-20261209-121847/`、`pg-seed-gi-lab-20261209-122822/`、`pg-l3-sun-shadow-edge-20261209-120232/`、`*-smoke-20261209-1216*`（未纳入版本管理） | 见日志 |
| **D3 时域** | 同位姿冻结收敛帧真值 + temporal-error / flicker / convergence / sharpness 检测器 + 时域归因（[设计 §6 D3](../../design/eengine-render-diagnostics-v3-2026-12.md#d3-时域)） | [D3 卡](#d3-时域)（验收 2 待用户目视确认 S5） | `.local/diagnostics/pg-seed-gi-lab-20261209-130011/`（未纳入版本管理） | 见日志 |
| **D4 物理真值、性能同账与门禁（合并卡，原 D4–D6）** | T1 Cycles 真值 + blockiness / dark-hole / energy-roi + 旋钮同账与 T2 + 三档门禁与 `tools/audit/` 退役（[设计 §6 D4–D6](../../design/eengine-render-diagnostics-v3-2026-12.md#d4-物理真值)） | [D4 合并卡](#d4-物理真值性能同账与门禁合并卡)（未闭合，用户要求部分提交；剩余见状态） | `.local/diagnostics/pg-seed-gi-lab-20261209-142414/`、`pg-t3-white-furnace-20261209-143506/`、`pg-l0-runtime-latest.json`（未纳入版本管理） | 见日志 |

## 模块卡

### D1 内核与第一组检测器

- **整卡交付**：
  - `tools/diagnostics/`：运行器、T0 解析阴影真值、`numeric` / `shadow-edge` / `leak` 检测器、判定、台账和报告；
  - `validation/labs/proving-ground/`：用例声明；
  - 种子用例 `pg-seed-gi-lab`，以及合成靶场 `pg-l3-sun-shadow-edge`；
  - 检测器注入测试和零误报基线测试。
  
  内部的检查点只用于排错，不单独停下、不单独提交。
- **目标**：打通 `用例 → 浏览器帧锁渲染 → Capture 抓取 sun_shadow/depth/geo_normal/HDR → T0 真值 → 检测器 → 判定 → 台账` 这条闭环，用来证伪或证实一个假设：基于真值的局部检测器能够自动报出 S1（阴影锯齿）和 S3（墙根漏光）。
- **范围**：
  - 可新增：`tools/diagnostics/**`、`validation/labs/proving-ground/**`、`tools/tests/diagnostics-*.test.mjs`、`examples/modules/proving-ground/**`。
  - 允许的小改动：`validation/labs/host/lab-host.mjs` 支持 `examples/modules/*`。
  - 只读：引擎生产代码。D1 不改生产 ABI；需要新增 Capture 下 debug product 时，限定在 `engine/src/devtools/**`。
  - 非目标：修复任何渲染缺陷。
- **前置**：
  - GTX 1650 Ti 与 Chrome WebGPU 就绪（卡外，已就绪）。
  - gi-lab 的 `?ecp=1` 自动挂接 ECP 和 `window.giLab` 帧控制（现役，已就绪）。
  - 种子位姿（停问点 3）：用户未提供时，先用 gi-lab 内置机位加上贴近阴影 / 墙根的派生机位扫描，不阻塞开工。
- **集中验收**：
  1. 注入测试：阴影平移、阶梯锯齿、漏光斑三类注入，指标随注入强度单调；真值作输入时零误报（`node --test tools/tests/diagnostics-detectors.test.mjs`）。
  2. `pg-seed-gi-lab` 在当前 HEAD 上自动报出 S1、S3。台账裁切由用户目视确认，这一步是正式资格判定，不能用指标通过来替代。
  3. 两个用例都在当前 HEAD 上产出完整台账；D1 不要求 PASS。
  4. D1 全部用例在常驻宿主上单次运行时间 ≤ 2 分钟（不含首次 Vite 冷启动）。
- **阈值**：D1 内由校准给出初值，当前标为 `draft`，尚未冻结。冻结和修改都必须经用户确认（AGENTS.md 规则 4）。
- **验收结果（2026-12-09，GTX 1650 Ti，Chrome，1280×720）**：
  1. 注入测试 6/6 通过：零误报；偏移、锯齿、漏光三类注入的结果随强度单调；纯偏移与锯齿可以区分。锯齿灵敏度下限：1 px 只能勉强区分，≥ 2 px 可靠。
  2. S1 已报出：`g-hall-to-gallery@f40` 锯齿 2.4 px、偏移 p99 5 px，冻结补帧后为 0.6 / 1，用户目视确认就是录屏里的问题。S3：所有静止机位太阳可见度在墙根和接触处零漏光，判定不在直接光；经用户批准移交 D4。
  3. 两个用例都产出了完整台账：种子用例 24 个位姿加冻结复测；合成用例 27 个位姿，覆盖 4 组太阳角度和 2 条扫掠路径。
  4. smoke 档 111 s ≤ 120 s；常驻会话下单次采集约 8–10 s，同一输入的结果逐位一致。
- **判例与续跑**：入口为 `node tools/diagnostics/run.mjs <case-id>`；产物写到 `.local/diagnostics/<run-id>/`，包含 `ledger.json`、`report.html` 和裁切图；产物身份记录 HEAD、设备、视口和用例哈希。重跑同一个用例，会覆盖该用例的产物目录。
- **退出**：
  - 验收 1–4 全部满足：D1 闭合，提交，更新日志。
  - 若 T0 加检测器报不出 S1/S3，或误报无法压低：按设计 §1.4 停下来，回到真值和探针思路重新评估，不进入 D2。
- **停问**：遵守根 AGENTS.md。另外三种情况需要停下来问：阈值冻结；需要修改 Validation Case 冻结协议；需要修改效果 owner 的外部 ABI。

### D2 探针与归因

- **整卡交付**：
  1. **产品目录**：ECP 每个 AOV 通道都有一份描述（owner、producer、格式与分量语义、单位 / 坐标、有效零、无效值编码、生命周期、捕获代价），通过 `list_aov_channels` 返回。新通道必须先登记描述，才能注册为可用。
  2. **L3 太阳可见度分解探针** `sun_shadow_probe`（Capture-only）：与生产 sun-shadow pass 共用同一份 WGSL 前缀、使用同一帧的输入，逐像素输出：生产滤波后的 VSM 可见度、同一 query 下单 texel 未滤波的可见度、Bend SSS 值、query 状态、实际使用的 clip level / mip，以及按距离应选的 level。
  3. **重组守卫**：`min(滤波可见度, Bend)` 必须逐像素重现生产 `sun_shadow`，99% 像素的误差 ≤ 1/255，否则这次归因判 INVALID。这一条同时能查出输入陈旧、资源别名复用和 WGSL 漂移。
  4. **归因链**：对每个与 T0 真值不一致的像素，按管线顺序归到第一个出错的 owner：`vsm/page-not-ready`（MISSING / STALE / DIRTY 时采样回退为全亮）→ `vsm/coarse-fallback` → `vsm/level-fallback` → `vsm/empty-page`（页被标为空，但真值有遮挡物）→ `vsm/filter`（未滤波值正确，滤波后错误）→ `vsm/depth-content`（未滤波值也错误：分辨率、偏置或光栅）→ `bend-sss`。每条 finding 和每个位姿都给出 owner 直方图和主 owner。
  5. **反事实校验**：归因是否正确不能只靠自洽。归为 filter 的缺陷像素，切换到 `filterMode: point` 后应该恢复正确；归为 page-not-ready / coarse / level 的缺陷像素，冻结补帧后应该恢复正确（复用 D1 的 settled 复测）。两项的一致率写进台账。
  6. **测试**：合同测试（探针 WGSL 与生产前缀逐字一致、目录完整性）和归因单元测试（用合成的探针输入，覆盖每个 owner 以及重组守卫失败的情况）。
- **范围**：
  - 可改：`engine/src/devtools/**`；`engine/src/shaders/opaque_deferred_lighting.ts`（只新增导出的探针 WGSL 生成器，生产生成器保持逐字不变）；`engine/src/render/lighting/OpaqueDeferredLightingPass.ts`（只在 `lastAuditProducts` 中保留上一帧 sun-shadow 输入的引用，复用持久对象，不新增 GPU 工作或资源）。
  - 可改：`tools/diagnostics/**`、`tools/tests/**`、`engine/tests/contract/` 新增文件、`validation/labs/proving-ground/**`。
  - 只读：生产 ABI 与渲染路径。
- **相对设计 §6 D2 的范围收窄（2026-12-09 用户选择以此范围闭合 D2）**：设计原文是一次补齐 L1–L7 全部中间产品。按 [Native Shading 不变量 §3](../../architecture/native-shading.md)「没有 consumer 不分配」，没有检测器和真值来消费的产品，现在不登记、不实现。D2 只交付目录机制和 L3 全链；L4–L7 的产品随 D3（时域）、D4（物理真值）各自的检测器一起登记。GPU 计数器先以探针统计的形式落地（逐像素 query 状态直方图），生产 pass 内的通用计数器等有消费者时再做。
- **集中验收**：
  1. 合同测试与归因单元测试全部通过；
  2. 重组守卫在 `pg-seed-gi-lab` 和 `pg-l3-sun-shadow-edge` 的全部有效位姿上 PASS；
  3. S1 台账自动给出 owner：运动中 S1 位姿的主 owner 属于 page-not-ready / coarse / level-fallback，静止的细遮挡物位姿主 owner 属于 filter 或 depth-content；
  4. 两项反事实一致率 ≥ 0.9（初值，随 D2 校准；冻结需要用户确认）；
  5. smoke 档仍 ≤ 120 s。
- **退出**：满足 1–5 即闭合。如果重组守卫通不过，说明探针不能忠实复现生产路径，此时停下来重新评估探针的取数方式。
- **停问**：遵守根 AGENTS.md。另外两种情况需要停下来问：冻结反事实一致率阈值；需要修改生产 sun-shadow 路径本身。
- **验收结果（2026-12-09，GTX 1650 Ti，Chrome，1280×720）**：
  1. `engine/tests/contract/diagnostics-sun-shadow-probe.test.mjs` 3/3；`tools/tests/diagnostics-detectors.test.mjs` 与 `diagnostics-attribution.test.mjs` 合计 10/10；`npm --prefix engine run typecheck` 0 错误。
  2. 重组守卫：种子用例 46/46、合成用例 32/32 个位姿全部 PASS（匹配率 1.0，最大误差 0.0022）。
  3. S1 已自动给出 owner：运动位姿主 owner 为 `vsm/coarse-fallback`（例如 `g-hall-to-gallery@f40` 占 95%），静止细遮挡物位姿主 owner 为 `vsm/depth-content`（84%–96%）。
  4. 反事实：`settle` 0.935（8 个位姿，7,921 px）✅；`filter-point` 在合成靶场 0.959（17 个位姿）✅，在 gi-lab 0.632（6 个位姿，380 px；cornell 0、pillars-close 0.24）**待定**；`bias-zero` 0.15–0.20，只作参考（说明 depth-content 不是偏置造成的），不是验收项。
  5. smoke 档 106.9 s ≤ 120 s（每次采集只调用一次 readback，单位量程的通道用 float16 传输，PASS 位姿不出图；smoke 档不跑反事实）。

### D3 时域

- **整卡交付**：
  1. **时域真值**：运动帧 t 的真值，是同一相机位姿、同一 sim 时间（dt = 0 冻结动态）下 GPU 同步 settle 后的收敛帧，和 D1 的 settled 复测是同一套机制。
  2. **检测器**（`tools/diagnostics/detectors/temporal.mjs`）：
     - `temporal-error`：live 对 settled，分别算对数亮度误差和色度误差，取连通块；深度不连续处按运动速度扩展出的去遮挡带单独计，不混进拖影；
     - `sharpness`：live 对 settled 的分块拉普拉斯能量比，衡量运动中的模糊；
     - `flicker`：静止收敛后连续 K 帧的逐像素对数亮度标准差；
     - `convergence`：相机切换（cut）后第 1/4/16/48 帧相对收敛帧的误差曲线。
  3. **时域归因**：对每个 temporal-error 块，比较 pre-TAA 和 post-TAA 的 live/settled 差。pre-TAA 已经吻合、post-TAA 不吻合，判为 `temporal/taa-history`；pre-TAA 本身就滞后，判为上游滞后，再用 `indirect_diffuse` / `indirect_specular` / `local_direct` / 残差（直接光）的 Δ 细分为 `gi/diffuse-lag`、`reflections/specular-lag`、`local-lights-lag`、`direct-lag`。某一项能解释 ≥ 50% 才认定，否则记为 `upstream/mixed`。
  4. **零误报基线**：settled 与 settled + 1 帧（jitter 继续）比较，必须低于阈值；注入测试覆盖色块拖尾、亮度噪声、模糊和交替闪烁。
  5. **用例**：在 `pg-seed-gi-lab` 的运动 / 扫掠位姿上开启时域检查，新增 `flicker` / `convergence` 位姿；`fast-pan`（扫过红墙）是 S5 的种子位姿。
- **相对设计 §6 D3 的范围收窄（待用户确认）**：设计中的 T2「引擎参考模式」（所有摊销关闭、64 次 jitter 累积），D3 用同位姿冻结收敛帧替代。理由有三：(a) 引擎里跟运动挂钩的摊销（GI / SSSR 棋盘格、surface cache birth 摊销等）在相机静止时本来就是全率；(b) D1 已经在太阳可见度上用 T0 校准过 settled 帧（≤ 1 px）；(c) 完整 T2 的真正消费者是 D5 的旋钮扫描，按「没有 consumer 不分配」，它随 D5 一起做。
- **范围**：`tools/diagnostics/**`、`tools/tests/**`、`validation/labs/proving-ground/**`；引擎只读，只使用 ECP 现有通道（`pre_taa_hdr`、`linear_hdr`、`indirect_*`、`local_direct`、`velocity`、`depth_linear`、`geo_normal`）。
- **集中验收**：
  1. 时域检测器的注入测试和零误报测试全部通过；
  2. `pg-seed-gi-lab` 自动报出 **S5**（红墙运动拖影），并给出时域 owner，台账裁切由用户目视确认；
  3. settled 对 settled+1 的零误报基线在全部有效位姿上 PASS；
  4. smoke 档仍 ≤ 120 s。
- **停问**：遵守根 AGENTS.md；冻结时域阈值需要用户确认。
- **验收结果（2026-12-09，GTX 1650 Ti，Chrome，1280×720）**：
  1. `tools/tests/diagnostics-temporal.test.mjs` 8/8（零误报、红色拖尾注入随长度单调、去遮挡带分离、模糊单调、纯亮度变化不被当成模糊、闪烁、收敛、TAA/上游归因）；三组诊断单元测试合计 18/18。
  2. S5：`s-redwall-turn` 与 `m-fast-pan` 共 7 个运动帧报出 `temporal.smearMaxComponentPx`，主 owner 为 `gi/diffuse-lag`；全帧证据见 `.local/diagnostics/pg-seed-gi-lab-20261209-130011/s-redwall-turn@f30-temporal-overview.png`。**待用户目视确认。**
  3. 零误报基线（settled 对 settled+1）：7/7 个运动位姿均为 0 个误差块（误差面积 ≤ 3e-5）。
  4. smoke 档 107.7 s ≤ 120 s；种子 smoke 改为 `s-redwall-gate`（单帧同时报出 S1 与 S5）。
- **实现中修正**：运动位姿起跑前，先在 dt = 0 下 warm（避免把冷启动收敛记为运动滞后；修正后 settle 反事实从 0.47 回到 0.90）；sharpness 改为按块均值对比度归一化（GI 亮度滞后不再被误读为模糊）；verdict 对未运行的检测器判为不适用，而不是 INVALID。

### D4 物理真值、性能同账与门禁（合并卡）

- **来由**：2026-12-09 用户要求把原 D4（物理真值）、D5（性能与画质同账）、D6（门禁与收尾）合并为一张卡一次完成。交付与退出条件取设计 §6 三节的并集，不删项；内部按 A → B → C 的依赖顺序推进，因为 B 的画质代价要用 A 的检测器来量，C 的源文件映射和三档门禁要覆盖 A、B 产出的全部用例。
- **整卡交付**：
  - **A 物理真值（原 D4）**
    1. **T1 真值**：`pg-seed-gi-lab` 的同一份场景描述（几何、材质、灯光、相机）导出到 Cycles，`tools/audit/blender-cycles-aov.py` 迁入 `tools/diagnostics/oracles/t1-cycles/` 作为生成器；输出 HDR 以及 diffuse / glossy 直接与间接分量；按场景哈希加相机哈希缓存到 `.local/diagnostics/oracle-cache/`。
    2. **往返一致性**：Cycles 回读的深度、法线与引擎 `depth_linear` / `geo_normal` 逐像素对齐（几何一致），太阳直接光可见度与 T0 一致，否则这次 T1 判 INVALID。
    3. **检测器**：`blockiness`（S2，分块常数结构 / 块边界能量）、`dark-hole`（S4，相对真值的局部欠能量连通块）、`energy-roi`（S3 / S4，ROI 内 log 亮度与色度对真值的偏差）；每个检测器都有注入测试和零误报测试。
    4. **归因**：按 D2 的产品目录登记 L4–L6 中间产品（`indirect_diffuse`、`indirect_specular`、SSSR 命中 / 回退状态、AO），把 S2 / S3 / S4 的缺陷像素归到 `reflections/*`、`gi/*`、`ao/*` 等 owner，并给出反事实一致率。
    5. **用例**：L4 / L5 / L6 靶场用例（含设计 §6 D1 中的 `pg-l3-l5-leak`）；`pg-seed-gi-lab` 新增 S2 / S3 / S4 种子位姿；`white-furnace-audit.mjs` 迁入为 T3 用例。
  - **B 性能与画质同账（原 D5）**
    6. **旋钮登记**：以全库检索为准登记附录 A 的摊销 / 节流点（含 Wave 4 引入项），每个旋钮有名称、源码位置、owner 和可切换方式。
    7. **T2 参考模式**：Capture-only altered profile，关闭全部摊销并做 64 次 jitter 累积；在 T0 用例上校准（D3 时延后到这里，见 D3 卡的范围收窄）。
    8. **扫描与判定**：每个旋钮 on / off（或档位）扫描，画质代价用 A 与 D1–D3 的检测器对 T2 量，性能收益用 GPU timing 量，产出取舍曲线和准入判定（保留 / 收紧 / 退役建议）。只出数据和判定，不改生产默认值。
  - **C 门禁与收尾（原 D6）**
    9. **源文件到用例映射**：`engine/src/**` 按目录 / owner 映射到受影响的用例，改动自动选出相关用例。
    10. **三档门禁**：`smoke / layer / full`，接入日常开发命令；补齐 L0–L2 和其他效果用例。
    11. **`tools/audit/` 退役**：按设计 §8 处理（保留项不动，迁入项迁入 `tools/diagnostics/`，退役项删除），并给出旧用途到新流程的逐项对照表。2026-12-09 用户收窄：`run-audit.mjs` 大场景模式及其调用脚本保留到 L1/L2 靶场（见决策记录）。
    12. **文档**：更新 `docs/VALIDATION.md` 和相关 domain 文档；`docs/audits/` 下的两份总账按文档规则标为历史。
- **范围**：
  - 可改：`tools/diagnostics/**`、`tools/tests/**`、`validation/labs/proving-ground/**`、`examples/modules/proving-ground/**`、`engine/src/devtools/**`（只新增 Capture-only 产品和 T2 altered profile）、`engine/tests/contract/` 新增文件、`tools/audit/**`（迁移与删除）、`docs/VALIDATION.md` 与相关 domain 文档、根 `package.json` 的门禁脚本。
  - 只读：生产 ABI 与渲染路径。旋钮只通过已有设置或 Capture-only profile 切换。
  - 非目标：修复任何渲染缺陷；冻结阈值；用例转正到 `validation/cases/`。
- **前置**：Blender 5.3（`D:/blender/blender.exe`，工具链清单已标记就绪）；GTX 1650 Ti 与 Chrome WebGPU。
- **集中验收**：
  1. 新增检测器（blockiness / dark-hole / energy-roi）注入测试与零误报测试全部通过，D1–D3 的诊断单元测试仍全部通过；
  2. `pg-seed-gi-lab` 自动报出 **S2、S3、S4** 并给出 owner；**S2–S5** 的台账裁切由用户一次性目视确认（同时闭合 D3 验收 2）；
  3. T1 往返一致性通过；T2 在 T0 用例上通过校准；
  4. 附录 A 中每个旋钮都有画质代价、性能收益数据和判定；
  5. 三档门禁可运行，smoke ≤ 120 s，layer / full 给出实测时长；源文件映射覆盖 `engine/src/render/**` 和 `engine/src/gpu/**`；
  6. `tools/audit/` 中有效用途已被新流程覆盖、且不再被保留工具调用的退役对象已删除，对照表逐项给出旧用途 → 新流程；`run-audit.mjs` 的大场景模式（scene / cold-start / temporal-suite / vram-soak 用于 sponza / bistro / warehouse）及其调用的脚本保留，标为「待 L1/L2 靶场」（2026-12-09 用户收窄）；
  7. 与改动直接相关、逐个点名的测试和 `npm --prefix engine run typecheck` 通过。
- **提交**：闭合时 3 个提交，按 A / B / C 各一个连贯意图；中间检查点不提交。
- **退出**：满足 1–7 即闭合，D4–D6 一并完成。若 T1 往返一致性在 3 种方案后仍不过，或 Cycles 在 4 GB 显存上无法在可接受时长内出图，停下来附数据询问，B、C 中不依赖 T1 的部分继续推进。
- **停问**：遵守根 AGENTS.md。另外需要停下来问的情况：阈值冻结；切换某个旋钮必须修改生产外部 ABI；需要修改 Validation Case 冻结协议。
- **中断恢复**：单卡周期长，中间不提交。按 AGENTS.md「交接先落盘」，会话中断前把检查点证据、否决方案和未修缺陷记进日志，从工作树恢复。

## 决策记录

| 日期 | 模块 | 决定与理由 | 证据 |
| --- | --- | --- | --- |
| 2026-12-09 | 全局 | 用户批准设计；直接在 `master` 上施工 | 本页状态 |
| 2026-12-09 | D1 | 检测器与运行器统一用 Node 实现（设计 §7 原倾向 Python）：省去 Python 环境依赖，T0 光线投射与 EDT 在 Node 中单帧约 1 s | `tools/diagnostics/` |
| 2026-12-09 | D1 | 用例文件命名为 `pg.case.json`，不使用 `case.yaml`，避免被冻结的 Validation Case 协议 registry 当作 lab 用例校验 | `validation/labs/proving-ground/` |
| 2026-12-09 | D1 | 修复现有诊断通道缺陷：ECP `sun_shadow` AOV 被错误地除以 pre-exposure（gi-lab 中全亮像素读成 0.31），此前所有消费这个通道的分析都把亮区误读成阴影；运行器新增产品语义守卫，亮区可见度 p90 < 0.9 时判 INVALID | `engine/src/devtools/EcpAuditReadback.ts` |
| 2026-12-09 | D1 | 运动位姿采用实时节奏（帧间不强制 GPU 同步）抓取，并在同一冻结状态下 settle 复测，用于区分 transient（更新滞后）与 persistent（稳态错误） | `tools/diagnostics/run.mjs` |
| 2026-12-09 | D1 | gi-lab 自动化钩子新增 `setDynamics` / `views`（只服务诊断，不改渲染路径） | `examples/modules/gi-lab/main.ts` |
| 2026-12-09 | D1 | 用户确认 S1 裁切；S3 移交 D4（设计 §6 D1 / D2 / D4 退出条件已同步）；种子阈值中 leak 去掉 S3 标签 | 本页验收结果 |
| 2026-12-09 | D1 | 新增只开太阳和 VSM 的靶场页 `examples/modules/proving-ground/sun-shadow/`（不放 `example.json`，不进入画廊）；运行器支持多用例共享一个浏览器会话、`--smoke` 子集、`sweepFrames` 固定扫掠速度 | `tools/diagnostics/run.mjs` |
| 2026-12-09 | D2 | 探针 WGSL 从生产 sun-shadow 生成器按文本派生（前缀逐字一致，由合同测试守住），而不是另写一份；生产 pass 只在 `lastAuditProducts` 中保留上一帧输入的引用，不新增 GPU 工作 | `engine/src/shaders/opaque_deferred_lighting.ts` |
| 2026-12-09 | D2 | 探针的"未滤波"分量定义为生产 point 模式下的结果（含 clip 过渡混合），这样 filter-point 反事实与预测同口径；反事实补帧冻结时间（dt = 0） | 同上 |
| 2026-12-09 | D2 | 否决"阴影图分辨率加倍"反事实：`clipExtentScale` 已在下限 0.25，引擎拒绝更小值；反事实设置被拒时记为 invalid，不中断运行 | `tools/diagnostics/run.mjs` |
| 2026-12-09 | D2 | 用户决定：gi-lab 滤波反事实 0.63 标为待定，以现有范围闭合 D2（L4–L7 中间产品随 D3 / D4 登记） | 本页验收结果 |
| 2026-12-09 | D4–D6 | 用户要求把 D4、D5、D6 合并为一张卡一次完成；交付与退出条件取三节并集，内部按物理真值 → 旋钮同账 → 门禁的依赖顺序推进，闭合时 3 个提交；S5 目视确认并入合并卡集中验收 | [D4 合并卡](#d4-物理真值性能同账与门禁合并卡) |
| 2026-12-09 | D4 合并卡 | 用户批准扩大范围：写死在生产代码里的摊销点与 T2 参考模式，允许在各 owner 文件中加 **Capture-only 覆盖开关**（只在 devtools Capture 模式下生效，正常运行零开销、不改外部 ABI）；`run-audit.mjs` 的大场景模式（sponza / bistro / warehouse）补建新用例后再删除 | 本页 D4 合并卡、日志检查点 1 |
| 2026-12-09 | D4 合并卡 | 用户收窄卡片（22:42）：本卡**不做**大场景用例，`pg-scene-*` 草稿删除；`run-audit.mjs` 及其调用的脚本（`white-furnace-audit.mjs`、`blender-cycles-aov.py`、`visual-audit.py`、`toolchain-paths.mjs`）保留，大场景用途标为「待 L1/L2 靶场」，`run-audit.mjs` 的退役推迟到 L1/L2 工作；只用于大场景的 `run-visual-motion-forensics.mjs` / `visual-motion-forensics.py` 同样保留 | 本页 D4 合并卡验收 6、日志 |
| 2026-12-09 | D4 合并卡 | 用户叫停（22:48）：停止剩余工作，按已完成部分提交，卡片不闭合；本次不删除任何 `tools/audit/` 文件，不再跑 GPU；Capture-only 覆盖开关在 typecheck 通过、默认未武装的前提下一并提交 | 本页状态、日志 |

## 待验证问题

- S3 墙根亮线属于直接光阴影漏光还是 GI 漏光：D1 的 `leak` 先基于 `sun_shadow` 判定直接光；如果属于 GI，需要 D4 的 T1 真值才能判定，届时记录归属。
  - **D1 结论**：不属于直接光，归 D4。
- **T0 真值是点太阳（硬阴影），引擎是带 PCF 半影的滤波阴影**：直边二值化后两者一致；但细遮挡物（柱、桌腿）的阴影尖端在 PCF 下会被抹掉，会被计为偏移和锯齿。这既可能是"滤波半影比物理宽"的真实缺陷，也可能是真值口径的问题。阈值冻结前需要决定：是改用带太阳角半径的软阴影真值，还是把它保留为缺陷。属于 D2 / 冻结前的决策。
- **像素口径与掠射远景**：远处掠射地面上 10 px 的偏移，对应的世界误差约 5 cm，量级在 VSM 远级 texel 附近。阈值是否要按像素足迹或 VSM texel 归一化，在冻结时决定。
- 单次采集约 8–10 s，主要耗时在 4 个通道的全分辨率 float32 base64 回传（约 80 MB）。D6 做三档运行时，应改为只回传所需分量，或在 GPU 侧先做归约。
  - D2 已做部分优化（单次 readback、float16），smoke 降到 106.9 s，余量很小；D6 仍需要 GPU 侧归约。
- **gi-lab 上 `vsm/filter` 归因的可信度（D2 待定）**：探针预测的"point 模式下会正确"，与真实切换到 point 后的渲染结果，在 cornell（36 px，0）和 pillars-close（104 px，0.24）两个位姿上不一致；合成靶场上一致（0.96）。可能的原因：切换滤波模式会改变 VSM 页需求或内容，或者 gi-lab 的 VSM 预设（`depthBiasTexels 2.5`、`dirtyPageBudget 256`）下 point 路径有差异。进入条件：修复工作线动到 VSM 滤波之前，先对比探针 y 分量与真实 point 渲染的逐像素差异。
- **运动中精细页跟不上的根因**：D2 只能定位到 `vsm/coarse-fallback`，还不能区分是 demand 摊销（Wave 4 引入的 VSM 2×2 轮转 demand）、`dirtyPageBudget` 不够，还是光栅预算的问题。归 D5（旋钮扫描）或修复工作线确认。
