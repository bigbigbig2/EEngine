---
id: gi-rework-log
state: current
verifies:
  files:
    - docs/workstreams/gi-rework.md
---

# GI 改造施工日志

只追加，每步不超过 10 行。状态和决策在[工作线主页](gi-rework.md)，实测数字在[性能基线](../performance/README.md)。U1 之前的记录在 `docs/history/workstreams/`（W6、W7、世界端 V4）。

## 2026-11-23 P0 + P1a（U1）：屏幕命中改读上一帧表面辐射度

- 提交：`03261efc`（`gi-toggle` / `gi-screen-motion` / `gi-light-change` 的就绪判定从已改名的 `lookup.unknown` 改成 `lookup.pending`），`48ea3af3`（U1 本身，同时修好 P0 的编译错误）。
- 实现：新 pass `GI/radiance capture`（scope 315），在 NativeSurface 之后，读 `NativeSurface/HDR`（SSSR 前的不透明辐射度）、深度和本帧曝光 P，写 `GiScreen` 持有的半分辨率 history：rgb = Rec709 辐射度 / P，曝光后亮度截断到 4；a = 线性视深。`hit_resolve` 用上一帧相机重投影，深度校验（0.1 m + 3%）通过就读 history，否则走 `gi_screen_hit_fallback`（原体素路径）。`resetHistory`、提交失败、Native 调试视图都让下一帧没有 history。
- 测试：屏幕参考 fixture 重新冻结为 `U1`；`gi-screen-equivalence` 要求静止相机下屏幕命中读上一帧 ≥ 80%；GI 成本证据的每帧 dispatch 改为 18（4 + 13 + 1）。
- 检查：check:quick 通过；4 个 WGSL 模块 naga 校验通过；test:node 1104 通过、118 已知、0 新增；GPU oracle（RTX 2060 SUPER）`gi-v3-screen-shaders`、`gi-screen-equivalence`（117.5 万条射线 0 条不同，屏幕命中 99.8% 读上一帧）、`gi-toggle`、`gi-screen-motion`、`gi-light-change` 通过。
- 没跑：完整 Sponza 的 `gi-v3-screen`、`gi-sun-bounce`、`gi-arcade`；画质（太阳项 / 天空项）。

## 2026-11-23 U1 同机前后对比（性能）

- `walk-timing.mjs` 加 `--gi-off`（GI 关时同一路径的 GPU 帧时间），summary 保存全部 scope（`ab9f4bad`）。
- U1 前（`d33cc582`，临时 worktree `.local/wt-u1-before`）和 U1 后用同一份脚本各跑一次，每次约 2 分 20 秒：`hit_resolve` 变快约 0.07 ms，capture 约 0.05 ms，GI 合计持平。数字见性能基线 2.2l。

## 2026-11-23 文档整理

- 用户定稿 [GI 改造方案](../design/eengine-gi-rework-2026-11.md)，作为唯一执行依据；本工作线两页新建。
- W6、W7、世界端 V4 的工作线和日志移到 `docs/history/workstreams/`，V4 设计移到 `docs/history/design/`，标 `state: history`；移动后的文档里的相对链接按新位置改写。U1 的两条日志从 V4 日志移到本页。
- 引用这些文档的地方（文档入口、Shading domain、架构审查、性能基线、Sponza 示例 README、lab 脚本和 `gi_screen.ts` 的注释）改指新位置。Shading domain 的 GI 一节按当前源码更正（pass 数、dispatch 数、射线类别、已删除的 `GiWorldDemand` / `GiBrickPool`）。
