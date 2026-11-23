---
id: gi-rework
state: current
verifies:
  files:
    - docs/design/eengine-gi-rework-2026-11.md
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/shaders/gi_screen.ts
    - engine/tests/oracle/gi-screen-equivalence-gpu.mjs
    - engine/tests/oracle/fixtures/gi-screen-reference.mjs
    - validation/labs/gi-visual/walk-timing.mjs
---

# GI 改造工作线（P0–P4）

**唯一的执行依据是 [GI 改造方案](../design/eengine-gi-rework-2026-11.md)。** 本页只记进度、和方案的偏离、决策。逐步过程记在[施工日志](gi-rework-log.md)，实测数字只记在[性能基线](../performance/README.md)，测试规则以 [VALIDATION](../VALIDATION.md) 为准。旧的 GI W6、W7、世界端 V4 工作线和 V4 设计已经在 `docs/history/` 冻结，只作背景资料，**不再作为执行依据**，也不再继续其中的步骤（V4 的 B1 / B3 / C 等）。

## 状态（2026-11-23）

- **进度**：P0 ✅ → **P1 进行中** → P2、P3、P4 未开始。
- **P1 已完成部分（U1）**：屏幕命中改读上一帧表面辐射度。`48ea3af3` 实现，`03261efc` 修了三个 oracle 的过时字段，`ab9f4bad` 加了测量。新 pass `GI/radiance capture` 在 NativeSurface 之后，把不透明辐射度存成半分辨率 history；`hit_resolve` 用上一帧相机重投影，深度校验通过就读它。模块级检查和 5 个 GPU oracle 通过；同机前后对比（RTX 2060 SUPER）性能基本持平，见性能基线 2.2l。
- **P1 和方案还不一致的两处**（见决策记录，待定）：
  1. 方案要求用**上一帧运动矢量**重投影；现在只用上一帧相机。原因是本帧运动种子由 NativeSurface 写，在 GI pass 之后。
  2. 方案要求把 `gi_screen_hit_radiance` 的修补逻辑**整段删掉**；现在它改名 `gi_screen_hit_fallback`，给被拒的命中当退路。
- **P1 还没做**：屏幕步进从 1.5 m 改成按 HZB 走全屏距离；离开屏幕或落在不可信边缘时才交给世界端。
- **下一步**：做完 P1 剩余部分 → P1 闭合（性能和画质都测，单独看清 P1 的变化）→ P2。
- **工作区**：`.agents/skills/` 两处改动和 `validation/labs/pine-forest/` 不属于本工作线。`.local/wt-u1-before` 是 U1 之前（`d33cc582`）的对比 worktree，里面的依赖和资产是 junction，删除前先拆掉 junction。

## 目标与验收

以方案的「预算目标」为准：1650 Ti、1080p、0.75 + FSR3 下 GI 合计 ≤ 3.5 ms，开 / 关 FPS 比 ≥ 0.85。每一步的验收：

| 步骤 | 验收 |
| --- | --- |
| P0 | GI 着色器能编译，模块级检查通过 |
| P1 | 跑一次 Sponza 闭合，单独看清 P1 带来的变化（性能 + 太阳项 / 天空项） |
| P2 | cook 产物、运行时合成、追踪一次切换完，旧体素建造链整条删掉，不留桥；世界建造接近 0 |
| P3 | 命中点直接光照采样 VSM；辐射度缓存与几何分开 |
| P4 | 屏幕端 pass 从 13 + 1 个降到 6–7 个；W1、R3、W8 侧缓存、V1 / V2 这些补丁逐条检查 |

## 当前设计

只放链接，不在这里重复：[GI 改造方案](../design/eengine-gi-rework-2026-11.md)。

## 施工步骤

| 步骤 | 内容（详见方案） | 状态 |
| --- | --- | --- |
| P0 | 修好工作区：U1 半成品让 GI 着色器编译不过 | ✅ 随 U1 修好（`48ea3af3`） |
| P1a（U1） | 屏幕命中读上一帧 HDR | ✅ 已提交；重投影方式和退路两处待定 |
| P1b | 屏幕步进按 HZB 走全屏距离；被拒或离开屏幕的命中交给世界端，删掉修补逻辑 | 未开始 |
| P1 闭合 | Sponza 一次加载：性能 + 太阳项 / 天空项 | 性能已测（U1），画质未测 |
| P2 | 离线 cook 的稀疏 SDF brick，运行时 min 合并进 clipmap，sphere tracing | 未开始 |
| P3 | 世界空间哈希网格辐射度缓存；命中点太阳采样 VSM | 未开始 |
| P4 | 8×8 八面体 probe + 重要性采样；合并 pass；清理补丁 | 未开始 |

每步完成：跑模块检查（`npm run check:quick`、`npm run test:node`、本步涉及的 GPU oracle），改本页「状态」，日志追加一条。

## 决策记录

- 2026-11-23：采用 [GI 改造方案](../design/eengine-gi-rework-2026-11.md) 为唯一执行依据；W6、W7、世界端 V4 两页和 V4 设计移到 `docs/history/`。按方案，P2 完成前不再给体素路径做新的返工单元（B1 / B3 / C 都停止）。
- 2026-11-23（U1）：radiance history 取内部分辨率的一半（rgba16float，每个 texel 取 2×2 里最近的像素）；高光处理为读取时按曝光后亮度截断到 4（`GI_RADIANCE_CLAMP`），不让 NativeSurface 另出一份漫反射。两项都是用户选定。
- 2026-11-23（U1）：重投影深度容差 0.1 m + 3%；射线类别 1–3 为屏幕命中（radiance / fallback / unresolved），4–6 不变，原来误记成屏幕命中的"步数用完取附近表面"单独成类 `worldNearest` = 7。
- 2026-11-23（U1，**与方案不一致，待定**）：只用上一帧相机重投影，没用运动矢量（GI pass 读不到本帧运动种子）；修补逻辑保留为退路。P1b 时按方案处理，或经用户同意后改方案。
- 2026-11-23：快速性能测量改用 `walk-timing.mjs --realtime --gi-off`（一次加载约 2 分 20 秒）。实时 FPS 比在 GI 关跑满 60 Hz 时被刷新上限截住，按 GPU 帧时间算的 GI 关 / 开才是真实差距。

## 待验证问题

- 方案 P3 写的"命中点直接光照改采样 VSM"对世界体素已经成立：`direct` 已经读 VSM 粗页（见方案「勘误」）。P3 这一条到底改什么（粗页精度，还是只针对新的辐射度缓存），到 P3 时请用户确认。
- 方案没有给画质验收的具体数字（太阳项、天空项与参考之比），P1 闭合前要定。
- P1 闭合的画质测量要 CPU 路径追踪参考；本机没有缓存（`.local/audit/sponza-ref*`），第一次要跑一遍 `sponza-reference.mjs`，之后用 `ref-ab.mjs` 直接比。
- `GI_RADIANCE_CLAMP`（4）和深度容差还没有在真实场景上标定。
- P2 开始前要定：动态物体和蒙皮怎么进 SDF（离线 cook 管不到）；SDF 放进 OEGPACK 的新段，要和植被工作线的 OEGPACK 7 格式（M1 一次定完）一起定，避免格式升两次。
- 方案的预算以 1650 Ti 为准，本机是 RTX 2060 SUPER；最终验收在哪台机器上跑待定。
- `03261efc`、`48ea3af3` 的提交说明里显卡误写成 GTX 1650 Ti（实际是 RTX 2060 SUPER）；这些提交还没推送，要不要改写说明待定。
