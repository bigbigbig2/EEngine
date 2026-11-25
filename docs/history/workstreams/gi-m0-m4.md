---
id: history/gi-m0-m4
state: history
---

# GI 工作线（模块制，M0–M4）

**已作废，不继续执行 M0–M4，也不沿用下文的验收门槛。** 见[现行工作线](../../workstreams/gi.md)。P0–P2 与 P3-S1 的逐步记录见[早期工作线](gi-p0-p3s1.md)。旧设计见[网格 SDF + 屏幕 probe](../design/eengine-gi-2026-11.md)。

## 状态（2026-11-25）

- **当前模块**：M0 基线（未开始）→ 接着 M1。
- **已有**：P0–P2 闭合（P2 按现状收）；表面缓存写入侧（owner、图集、准入 / 驱逐、材质捕获路由、卡片捕获 pass、契约测试）已提交 `c72d94d0`…`9efb22cb`，读取侧为 0。
- **验收参数为初稿**，用户确认后去掉「初稿」二字即锁定；锁定后只有用户能改。

## 工作规则

- 一个模块一张卡；模块内开发只做编译 / `check:quick`，**中途不提交**；完成后一次跑完整验收，修到达标后提交 1–3 个（按子通路拆）。
- 模块内自主决策：实测变差、方案取舍、细节 bug、回滚换方案自行处理，只记日志。
- **只在这四种情况停下问**：① 改卡片「范围」外的核心系统或外部 ABI（`NativeSurface`、`FrameProgramLowering`、cooker / OEGPACK ABI 等）；② 改验收参数；③ 同一问题 3 种方案仍不达标（附每种方案数据）；④ 破坏 Native Shading 不变量。
- 性能闸门：每个模块结束时 GI 合计不得超过上一个模块的结束值 + 卡片允许的增量。
- 「不回归」一律对照 M0 基线，不再引用分散的历史数字。

## 模块表

| 模块 | 内容 | 验收参数（初稿） | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| M0 基线 | 全部 GI oracle、`check:quick`、`test:node`、arcade / atrium 计时一次跑齐，记为唯一对照 | 数字齐全入本页 | — | 仅文档 |
| M1 表面缓存闭环 | 收尾捕获；卡片直接光（太阳 VSM 优先 + SDF 阴影兜底、局部光、天空、emissive）；`world_resolve` HIT → 实例 → 卡片，无覆盖退 `worldCacheFallback`；删 worldHit 重投影 | Sponza `worldUnlit` ≤ 0.01、worldHit 类消失；卡片覆盖率 ≥ 90%；捕获反照率对 GBuffer 误差 ≤ 5%；新 oracle `gi-surface-cache` / `gi-card-lookup` / `gi-offscreen-wall` 过；红墙 E 上升、R/B 回落；回归集不退化；GI P50 增量 ≤ +1.5 ms（对 M0） | — | — |
| M2 多次反弹与时域 | `card_to_cache`；卡片间接光读上一帧世界缓存（β 阻尼）；更新调度（优先级、texel 预算、indirect、光照事件、换档重捕获） | `gi-sun-bounce` 20 项全过（红墙 E ≥ 0.8、R/B ≤ 1.8、地面 R/B 21.0 ±25%）；`gi-screen` 转身 ≤ 8 帧收敛；光照事件拖尾 ≤ 16 帧；`gi-bounce-convergence` 过、无闪烁无发散；GI 合计 ≤ M1 + 1.5 ms | — | — |
| M3 世界追踪性能 | D3 近程追踪 + 远程读缓存；粗层跳步 / 卡片提前终止；brick 主导实例；dispatch 合并；卡片描述离线化（ABI 13，需在卡内授权） | 阶段：GI 合计 arcade ≤ 6 ms、atrium ≤ 10 ms，开 / 关 FPS ≥ 0.7；最终：≤ 3.5 ms、≥ 0.85；M1 / M2 画质参数不退化；equivalence 重冻 | — | — |
| M4 扩展与收官 | 屏幕端 pass 合并（≈ 7 个）；Bistro；4 GB 分档与 inactive；待验证问题全部关闭；退休路径删净 | Bistro 跑通有数字；4 GB 档不 OOM、超限 inactive；`check:quick` 全绿；`frameDispatches` 下降且 equivalence 不变 | — | — |

## 模块卡

### M1 表面缓存闭环

- **范围**：`engine/src/render/gi/**`、`engine/src/shaders/gi/**`、`shaders/native/native_card_capture.ts`、`ViewGeometryExecution.ts` 的卡片捕获角色、GI 测试与 oracle。VSM 只读不改。含写入侧遗留修正：`GI_CARD_TEXEL_BYTES` 多算 16 MiB；捕获深度纹理 16 MiB 未进 `giCardAtlasBytes` 上限。
- **回归集**：`gi-screen-equivalence`（类别变化允许，按流程重冻）、`gi-toggle`、`gi-light-change`、`gi-world`、`gi-world-trace`、`gi-sdf-world`、`check:quick`。
- **完成定义**：模块表 M1 参数全部达标，日志一条，提交 ≤ 3 个。

### M2–M4

开工时补全卡片（范围、回归集），参数以模块表为准。

## 决策记录

- 2026-11-25（用户决定）：改为模块制；P3-S1…S4 并入 M1–M3，P4 并入 M4；旧主页归档到 history。

## 待验证问题（并入 M4，除非某模块先碰到）

- 合成 pass 逐行审（barrier、行键写序、64 位签名碰撞、commit / revert）。
- `lastFence` 是否覆盖本帧未提交的 GI 命令。
- `screen_work` 实际尺寸 ≥ 1 + 射线数 + 缓存槽数。
- 生命周期契约测试：L1、设备丢失重建、`releaseWorldGi`、L4 接管、resize 后 screen 退役。
- Bistro 图集容量与上传预算；Web SDF 主线程常驻预算。
- `sssr-production` HDR 断言失败（非 GI，R1 前已有）。
