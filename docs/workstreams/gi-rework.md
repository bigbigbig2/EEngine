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

- **进度**：P0 ✅ → **P1 ✅（闭合已跑，见下）** → P2 下一步；P3、P4 未开始。
- **P1 已完成**（详见日志）：
  - U1：屏幕命中读上一帧表面辐射度（`48ea3af3`，`03261efc` 修 oracle，`ab9f4bad` 测量）。
  - P1b：屏幕步进按 HZB 走全屏（`screenDistance` 1.5 → 200 m，步数上限 32 → 64）；`hit_resolve` 移到 `world_resolve` 之前，重投影被拒的命中改成从 probe 原点出发的世界射线；`gi_screen_hit_fallback`（原 `gi_screen_hit_radiance` 的修补逻辑）和射线类别 2 / 3 整段删掉。
  - 检查：模块级检查、5 个 GPU oracle 通过；合成房间静止时屏幕命中 8.7% → 26.4%；Sponza 同机 GI 合计持平（性能基线 2.2l）。
- **和方案不一致的一处（用户 2026-11-23 同意保留）**：重投影只用上一帧相机，不用运动矢量。表面像素的运动种子由 NativeSurface 的 `seed_surface` 写，GI pass 在它之前；运动物体按深度被拒后走世界追踪。
- **P1 闭合**（2026-11-23，RTX 2060 SUPER，U1 之前与 P1 之后同机、同一份 CPU 参考，数字见性能基线 2.2m）：
  - 总亮度 1.16 / 1.07 / 1.18 → 1.03 / 1.08 / 1.06（arcade / atrium / gallery），太阳项 1.48 / 1.40 / 1.33 → 1.26 / 1.46 / 1.18：arcade、gallery 明显更接近参考，atrium 基本不变。
  - 天空项 0.65 / 0.88 / 0.79 → 0.60 / 0.87 / 0.74，三个机位都略降，原因未查。
  - 静态 D CV 0.083 → 0.053（更稳）；同像素闪烁 p95 pan 0.20 → 0.24、dolly 0.072 → 0.082（变差）；静态 GI 2.08 ms 不变。
  - 屏幕命中占 probe 射线 7–8% → 13–45%，但 arcade 的屏幕命中只占 9–15% 的射线能量。
- **P2 设计**：草案见 [GI P2 实施设计](../design/eengine-gi-p2-sdf-2026-11.md)（2026-11-23，待评审）。两项决定按推荐方案记录：刚体靠网格 SDF 重新合成、蒙皮不在范围；SDF 段用 OEGPACK 7 头部偏移 272 / 280 的保留字段。**动代码前要先定设计第 11 节的问题**，其中命中点光照来源（P2 删掉体素链后，命中点没有光照来源，牵涉 P3）最关键。
- **工作区**：`.agents/skills/` 两处改动和 `validation/labs/pine-forest/` 不属于本工作线。`.local/wt-u1-before` 是 U1 之前（`d33cc582`）的对比 worktree，里面的依赖和资产是 junction，删除前先拆掉 junction。

## 目标与验收

以方案的「预算目标」为准：1650 Ti、1080p、0.75 + FSR3 下 GI 合计 ≤ 3.5 ms，开 / 关 FPS 比 ≥ 0.85。每一步的验收：

| 步骤 | 验收 |
| --- | --- |
| P0 | GI 着色器能编译，模块级检查通过 |
| P1 | 跑一次 Sponza 闭合，单独看清 P1 带来的变化（性能 + 太阳项 / 天空项） |
| P2 | 离线 cook 的稀疏 SDF brick，运行时 min 合并进 clipmap，sphere tracing | 设计草案待评审（[P2 实施设计](../design/eengine-gi-p2-sdf-2026-11.md)） |
| P3 | 命中点直接光照采样 VSM；辐射度缓存与几何分开 |
| P4 | 屏幕端 pass 从 13 + 1 个降到 6–7 个；W1、R3、W8 侧缓存、V1 / V2 这些补丁逐条检查 |

## 当前设计

只放链接，不在这里重复：[GI 改造方案](../design/eengine-gi-rework-2026-11.md)。

## 施工步骤

| 步骤 | 内容（详见方案） | 状态 |
| --- | --- | --- |
| P0 | 修好工作区：U1 半成品让 GI 着色器编译不过 | ✅ 随 U1 修好（`48ea3af3`） |
| P1a（U1） | 屏幕命中读上一帧 HDR | ✅ 已提交（只用相机重投影，用户同意） |
| P1b | 屏幕步进按 HZB 走全屏距离；被拒或离开屏幕的命中交给世界端，删掉修补逻辑 | ✅ 已提交 |
| P1 闭合 | Sponza 一次加载：性能 + 太阳项 / 天空项 | ✅ 2026-11-23（性能基线 2.2m） |
| P2 | 离线 cook 的稀疏 SDF brick，运行时 min 合并进 clipmap，sphere tracing | 设计草案待评审（[P2 实施设计](../design/eengine-gi-p2-sdf-2026-11.md)） |
| P3 | 世界空间哈希网格辐射度缓存；命中点太阳采样 VSM | 未开始 |
| P4 | 8×8 八面体 probe + 重要性采样；合并 pass；清理补丁 | 未开始 |

每步完成：跑模块检查（`npm run check:quick`、`npm run test:node`、本步涉及的 GPU oracle），改本页「状态」，日志追加一条。

## 决策记录

- 2026-11-23：采用 [GI 改造方案](../design/eengine-gi-rework-2026-11.md) 为唯一执行依据；W6、W7、世界端 V4 两页和 V4 设计移到 `docs/history/`。按方案，P2 完成前不再给体素路径做新的返工单元（B1 / B3 / C 都停止）。
- 2026-11-23（U1）：radiance history 取内部分辨率的一半（rgba16float，每个 texel 取 2×2 里最近的像素）；高光不让 NativeSurface 另出一份漫反射，而是读取时按亮度截断（用户选定）。
- 2026-11-23（U1）：重投影深度容差 0.1 m + 3%；射线类别 1–3 为屏幕命中（radiance / fallback / unresolved），4–6 不变，原来误记成屏幕命中的"步数用完取附近表面"单独成类 `worldNearest` = 7。
- 2026-11-23（U1，与方案不一致，**用户同意保留**）：只用上一帧相机重投影，没用运动矢量（GI pass 读不到本帧表面像素的运动种子）。修补逻辑在 P1b 按方案删除。
- 2026-11-23：快速性能测量改用 `walk-timing.mjs --realtime --gi-off`（一次加载约 2 分 20 秒）。实时 FPS 比在 GI 关跑满 60 Hz 时被刷新上限截住，按 GPU 帧时间算的 GI 关 / 开才是真实差距。
- 2026-11-23（P1b）：全屏步进保留 `screenDistance` 字段（lab 的 A/B 实验还在覆盖它），值改成和世界追踪距离相同的 200 m；步数上限取 64（实测 `screen march` p50 多 0.11–0.14 ms）。被拒的命中从 probe 原点开始世界追踪（free 距离 0），不从命中点附近开始，避免重新依赖找对体素的修补逻辑。
- 2026-11-23（P1 闭合）：画质分析新增 lab 诊断 `p1-shots.mjs` / `p1-shots-page.mjs`：每个机位拍最终画面、D、按 probe 统计的射线来源图（屏幕 / 体素世界 / 天空），两版用同一曝光和 D 缩放；不拍 GI 关的画面（GI 关时 NativeSurface 用不遮挡的漫反射 IBL，比 GI 开还亮，不是"无间接光"参考）。`closure.mjs` 的 GI 计时加 305 / 306 / 315。
- 2026-11-23（P1 收尾，用户同意）：截断阈值从"曝光后亮度 4"改为场景亮度 `giRadianceClampLuminance` = `GI_RADIANCE_SUN_CLAMP`（2）× 太阳辐照度亮度 / π，即全日照下白色 Lambertian 表面亮度的 2 倍；capture 先除以 P 再截断，阈值每帧由 CPU 按太阳写进 `frame.reserved.z`，没有太阳时为 0（不截断）。原来的阈值在场景亮度上是 4 / P，相机曝光一变 GI 就跟着变（自动曝光下会随走动漂移）。曝光扫描见性能基线 2.2n。
- 2026-11-23（P2 设计，用户要求按推荐方案记录，待最终确认）：动态物体只处理刚体（实例移动时按新变换重新合成受影响的 clipmap 区域，不在运行时从三角形建）；蒙皮不在 P2 范围（几何产品本身不支持 SkinnedMesh）。SDF 段放进 OEGPACK 7，用头部 `reserved1[2]`（偏移 272、280），要在植被 M1-8 写包之前定下，并在植被实现设计和植被工作线各记一笔（还没改，等用户确认）。

## 待验证问题

- 方案 P3 写的"命中点直接光照改采样 VSM"对世界体素已经成立：`direct` 已经读 VSM 粗页（见方案「勘误」）。P3 这一条到底改什么（粗页精度，还是只针对新的辐射度缓存），到 P3 时请用户确认。
- 方案没有给画质验收的具体数字（太阳项、天空项与参考之比）。P1 闭合按"单独看清 P1 的变化"处理，没有判达标与否。
- P1 后天空项三个机位都略降（−0.01 到 −0.05），pan 同像素闪烁 p95 升了 18%，原因都未查。
- 屏幕命中的射线能量明显低于体素世界的射线（arcade：45% 的射线只占 9–15% 的能量），可能说明体素世界偏亮（与方案第 2 节的太阳偏亮一致），也可能是重投影读取或截断偏暗，未验证。
- 截断阈值已改为场景亮度（2 × E_sun / π，见决策记录），系数 2 只在 Sponza 上看过；没有太阳时不截断，局部光和自发光的亮斑在有太阳时可能被截掉。深度容差（0.1 m + 3%）还没在真实场景标定。
- P2 设计第 11 节的五个问题（命中点光照来源、世界 clipmap 是否密集存储、MASK 和植被卡片、Web cooker、h 和 mip 级数）。
- 方案的预算以 1650 Ti 为准，本机是 RTX 2060 SUPER；最终验收在哪台机器上跑待定。
- `03261efc`、`48ea3af3` 的提交说明里显卡误写成 GTX 1650 Ti（实际是 RTX 2060 SUPER）；这些提交还没推送，要不要改写说明待定。
