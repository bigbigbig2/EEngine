---
id: gi
state: current
verifies:
  files:
    - docs/design/eengine-gi-2026-11.md
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiSdfWorld.ts
    - engine/src/render/gi/v3/GiSdfClipmap.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/shaders/gi_sdf_compose.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_screen.ts
    - engine/tests/oracle/gi-v3-world-gpu.mjs
    - engine/tests/oracle/gi-v3-trace-gpu.mjs
    - engine/tests/oracle/gi-screen-equivalence-gpu.mjs
    - engine/tests/oracle/gi-sdf-world-gpu.mjs
---

# GI 工作线（P0–P4）

## 状态（2026-11-25）

- **进度**：P0 ✅、P1 ✅（闭合已跑）、P2-1a / 1b / 1c ✅、P2-2 ✅、**P2-3 已提交（`8eb04322`）但未验证**；P2 闭合、P3、P4 未开始。
- **P2-3 没跑的检查**：`npm run test:node`；GPU oracle `gi-v3-world`、`gi-v3-trace`、`gi-screen-equivalence`、`gi-sdf-world`、`gi-v3-screen`（提交只跑了 `check:quick`）。
- **下一步**：在 GPU 机器上跑上面的模块检查；通过后跑 P2 闭合（同会话先 `cc0186c4` 基线，再 P2；Sponza 一次加载 + Bistro 走动）。
- **已知代价**：屏幕外没见过的表面没有间接光（`worldUnlit`），P2 太阳项预期低于 P1，不算回归，P3 补。
- 设计 2026-11-25 合并为一份；旧方案、P2 设计和旧工作线两页在 `docs/history/`（见日志同日条目）。

## 目标与验收

目标与预算以[设计](../design/eengine-gi-2026-11.md)的「期望行为」为准：1650 Ti、1080p、0.75 + FSR3 下 GI 合计 ≤ 3.5 ms，开 / 关 FPS 比 ≥ 0.85。

| 步骤 | 验收 |
| --- | --- |
| P0 | GI 着色器能编译，模块检查通过 |
| P1 | 一次 Sponza 闭合，单独看清 P1 的性能与太阳项 / 天空项变化 |
| P2 | 世界端 GPU ≤ 0.5 ms、世界续追约 0.8 ms、Bistro 走动无整份重建卡顿、天空项不比 P1 差、旧体素链删净；太阳项下降不算回归 |
| P3 | 命中点有世界辐射度缓存；直接光照采样 VSM |
| P4 | 屏幕端 13 + 1 个 pass 降到 6–7 个；W1、R3、W8 侧缓存、V1 / V2 逐条检查 |

## 当前设计

[GI 设计：网格 SDF 世界 + 屏幕 probe](../design/eengine-gi-2026-11.md)。

## 步骤

| 步骤 | 内容 | 状态 |
| --- | --- | --- |
| P0 | 修好 U1 半成品导致的着色器编译失败 | ✅ `48ea3af3` |
| P1a（U1） | 屏幕命中读上一帧 HDR | ✅ `48ea3af3` |
| P1b | 屏幕步进按 HZB 走全屏；被拒命中交给世界端；删修补逻辑 | ✅ |
| P1 闭合 | Sponza 一次加载 | ✅ 2026-11-23（性能基线 2.2m） |
| P2-1a | 离线网格 SDF 生成，SDF 段写包读包 | ✅ `6f2e146e` |
| P2-1b | MASK 沿覆盖率轮廓切开 | ✅ `83964040` |
| P2-1c | Web cooker 产出 SDF（ABI 12） | ✅ `83705d8d` |
| P2-2 | 网格 SDF 上 GPU（图集、查找表、实例网格） | ✅ `4eb771d7` |
| P2-3 | clipmap 合成、sphere tracing、命中光照；切换并删除体素链与 GI 材质投影 | 已提交 `8eb04322`，test:node 与 GPU oracle 未跑 |
| P2 闭合 | Sponza + Bistro，对比 P1 闭合 | 未跑 |
| P3 | 世界辐射度缓存；命中点直接光照采样 VSM | 未开始（先单独设计） |
| P4 | 屏幕端收拢与补丁清理 | 未开始 |

每步完成：跑 [VALIDATION](../VALIDATION.md) 规定的模块检查，改本页「状态」，日志追加一条。

## 决策记录

旧工作线的逐条决策（2026-11-23 至 2026-11-24）原文保留在 [旧工作线](../history/workstreams/gi-rework.md#决策记录)，结论已并入设计。

- 2026-11-23：采用 P0–P4 改造方案；P2 完成前不给体素路径做新返工（B1 / B3 / C 停止）。
- 2026-11-23：重投影只用上一帧相机，不用运动矢量（用户同意保留）。
- 2026-11-23：radiance history 半分辨率 `rgba16float`；截断阈值为场景亮度 2 × 太阳辐照度亮度 / π，无太阳不截断。
- 2026-11-23：重投影深度容差 0.1 m + 3%；屏幕步数上限 64，`screenDistance` = 200 m。
- 2026-11-24：P2 只换几何表示；世界命中点只读上一帧画面，失败为 0，P3 替换（用户选甲）。
- 2026-11-24：clipmap 密集存储、合成不用原子；h = 0.1 m 三级 mip；无符号 r8。
- 2026-11-24：MASK 按材质 `alphaCutoff` 切开三角形；Web cooker 同步产出 SDF；只支持刚体，蒙皮不在 P2。
- 2026-11-24：SDF 段在 OEGPACK 头 272 / 280，由 6.0 写包器写，7.0 沿用。
- 2026-11-24：h 按资产最大实例缩放换算（0.1 m ÷ 最大缩放）；`productId` 不含 SDF。
- 2026-11-24（P2-3）：实例网格盒体外扩一个 brick 代替 JFA 距离传播；是否还需传播看 P2 闭合。
- 2026-11-24（P2-3）：非均匀缩放取 max(资产 SDF × 最小奇异值, 到实例包围盒距离)；梯度支撑平面放弃。
- 2026-11-24（P2-3）：世界命中回退试过砖缓存入射辐射度与砖缓存辐照度两种，都放弃。
- 2026-11-24（P2-3）：删除原生 GI 材质投影；世界光照只剩 `cache_resolve`。
- 2026-11-25：GI 文档合并为一份设计 + 本工作线；旧文档移入 `docs/history/`。

## 待验证问题

- P2-3 的 GPU 正确性：合成距离无高估、trace 与 equivalence 覆盖门槛（世界端射线 ≥ 0.1、其中重投影命中 ≥ 0.02）。
- 不做 JFA / eikonal 传播时空旷处的步数是否够；追踪步数用完的比例（`worldCached` / `worldNearest`）。
- Bistro 的图集容量与上传预算；Web SDF 在主线程按解码态常驻（Sponza 约 25 MiB）没有单独预算。
- pthread wasm 的浏览器内 SDF 计时；Pine 的 cook 时间与段大小（冻结源不在本机）。
- Web 端覆盖率图像 alpha 为 0 处 RGB 不可观测，依赖 RGB 的 alpha 程序会与离线不同。
- P1 遗留，P2 闭合复查：天空项略降、pan 闪烁 p95 升 18%、屏幕命中射线能量偏低、截断系数只在 Sponza 看过、深度容差未标定。
- P3 范围：brick 辐射度缓存是否由 P3 缓存取代；命中点 VSM 精度（世界体素时代已采样 VSM 粗页）。
