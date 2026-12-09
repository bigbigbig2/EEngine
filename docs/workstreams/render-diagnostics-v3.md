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
- **当前卡：D1 内核与第一组检测器（进行中）。** 开工授权覆盖整张 D1 卡，直到退出条件满足为止。
- 种子缺陷 S1–S5 的定义见[设计 §1.2](../design/eengine-render-diagnostics-v3-2026-12.md#12-种子缺陷集v3-的验收标准)。

## 模块表

| 模块 | 目标与设计 | 验收口径 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **D1 内核与第一组检测器** | 用例 / 运行器 / T0 阴影真值 / numeric · shadow-edge · leak / 判定与台账（[设计 §6 D1](../design/eengine-render-diagnostics-v3-2026-12.md#d1-内核与第一组检测器下一模块写透)） | [D1 卡](#d1-内核与第一组检测器) | 未测 | — |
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
- **判例与续跑**：入口为 `node tools/diagnostics/run.mjs <case-id>`；产物写到 `.local/diagnostics/<run-id>/`，包含 `ledger.json`、`report.html` 和裁切图；产物身份记录 HEAD、设备、视口和用例哈希。重跑同一个用例，会覆盖该用例的产物目录。
- **退出**：
  - 验收 1–4 全部满足：D1 闭合，提交，更新日志。
  - 若 T0 加检测器报不出 S1/S3，或误报无法压低：按设计 §1.4 停下来，回到真值和探针思路重新评估，不进入 D2。
- **停问**：遵守根 AGENTS.md。另外三种情况需要停下来问：阈值冻结；需要修改 Validation Case 冻结协议；需要修改效果 owner 的外部 ABI。

## 决策记录

| 日期 | 模块 | 决定与理由 | 证据 |
| --- | --- | --- | --- |
| 2026-12-09 | 全局 | 用户批准设计；直接在 `master` 上施工 | 本页状态 |

## 待验证问题

- S3 墙根亮线属于直接光阴影漏光还是 GI 漏光：D1 的 `leak` 先基于 `sun_shadow` 判定直接光；如果属于 GI，需要 D4 的 T1 真值才能判定，届时记录归属。
