---
id: render-diagnostics-v3
state: current
verifies:
  files:
    - docs/design/eengine-render-diagnostics-v3-2026-12.md
    - engine/src/devtools/EcpAuditReadback.ts
    - validation/labs/host/lab-host.mjs
    - examples/modules/gi-lab/main.ts
---

# 渲染诊断系统 v3 工作线

[设计](../design/eengine-render-diagnostics-v3-2026-12.md) · [日志](render-diagnostics-v3-log.md) · [验证入口](../VALIDATION.md)

## 状态（2026-12-09）

- 设计已于 2026-12-09 经用户审阅批准，工作直接在 `master` 上进行，不另开分支。
- **D1 已闭合（2026-12-09）。** 集中验收 1–4 全部满足：S1 由用户目视确认；S3 经用户批准移交 D4。下一张卡 D2 尚未开工，需要用户授权。
- 入口：`node tools/diagnostics/run.mjs <case-id> [...] [--smoke]`。门禁命令为 `node tools/diagnostics/run.mjs pg-seed-gi-lab pg-l3-sun-shadow-edge --smoke`，实测 111 s，预算 120 s。
- D1 结论：太阳直接光阴影的主要缺陷有两类。第一类是**运动中阴影更新滞后**，属于 transient，冻结补帧后消失；gi-lab 快速平移时 8.8 万像素漏光，走动中锯齿 3.0 px。第二类是**细遮挡物和远处掠射受体的阴影精度不足**，属于 persistent；6 cm 柱、桌腿的阴影尖端被滤波吃掉，远处掠射地面上偏移 p99 达 10.8 px。静止的 gi-lab 18 个机位与真值一致，偏移不超过 1 px，无漏光。
- 种子缺陷 S1–S5 的定义见[设计 §1.2](../design/eengine-render-diagnostics-v3-2026-12.md#12-种子缺陷集v3-的验收标准)。

## 模块表

| 模块 | 目标与设计 | 验收口径 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **D1 内核与第一组检测器** | 用例 / 运行器 / T0 阴影真值 / numeric · shadow-edge · leak / 判定与台账（[设计 §6 D1](../design/eengine-render-diagnostics-v3-2026-12.md#d1-内核与第一组检测器下一模块写透)） | [D1 卡](#d1-内核与第一组检测器)（✅ 已闭合） | `.local/diagnostics/pg-seed-gi-lab-20261209-105845/`、`pg-l3-sun-shadow-edge-20261209-111502/`、`*-smoke-20261209-1121*`（未纳入版本管理） | 见日志 |
| D2 探针与归因 | 设计 §6 D2 | 未开卡 | — | — |
| D3 时域 | 设计 §6 D3 | 未开卡 | — | — |
| D4 物理真值 | 设计 §6 D4 | 未开卡 | — | — |
| D5 性能与画质同账 | 设计 §6 D5 | 未开卡 | — | — |
| D6 门禁与收尾 | 设计 §6 D6 | 未开卡 | — | — |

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

## 待验证问题

- S3 墙根亮线属于直接光阴影漏光还是 GI 漏光：D1 的 `leak` 先基于 `sun_shadow` 判定直接光；如果属于 GI，需要 D4 的 T1 真值才能判定，届时记录归属。
  - **D1 结论**：不属于直接光，归 D4。
- **T0 真值是点太阳（硬阴影），引擎是带 PCF 半影的滤波阴影**：直边二值化后两者一致；但细遮挡物（柱、桌腿）的阴影尖端在 PCF 下会被抹掉，会被计为偏移和锯齿。这既可能是"滤波半影比物理宽"的真实缺陷，也可能是真值口径的问题。阈值冻结前需要决定：是改用带太阳角半径的软阴影真值，还是把它保留为缺陷。属于 D2 / 冻结前的决策。
- **像素口径与掠射远景**：远处掠射地面上 10 px 的偏移，对应的世界误差约 5 cm，量级在 VSM 远级 texel 附近。阈值是否要按像素足迹或 VSM texel 归一化，在冻结时决定。
- 单次采集约 8–10 s，主要耗时在 4 个通道的全分辨率 float32 base64 回传（约 80 MB）。D6 做三档运行时，应改为只回传所需分量，或在 GPU 侧先做归约。
