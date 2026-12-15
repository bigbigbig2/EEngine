---
id: workstreams/geometry-lod-coverage
state: history
verifies:
  files:
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/compile-asset-release.mjs
    - validation/labs/pine-forest/v0-q-metric.mjs
    - docs/history/workstreams/vegetation.md
---

# 簇 LOD 远景覆盖保持

[植被工作线](../history/workstreams/vegetation.md) · [View Geometry 遍历容量](../history/workstreams/view-geometry-capacity.md) · [验证规则](../VALIDATION.md)

## 状态（2026-11-27）

- **G2 已授权开工（2026-11-27，用户批准）。** 起因：V0b 树冠远景判例显示生产 SSE4 相对更细一档 LOD，mid 档（107–153 m）能量 0.880、亮度 0.814，far 档（152–200 m）能量 0.747、亮度 0.646；三个 σ 下 E_lod 几乎相等，属于大面积低频缺失。单株 Pine 的 SSE4 在 112/80/48 px 能量 0.953/0.928/0.825。证据：`.local/validation/vegetation-v0b-canopy-gpu-20261127/canopy-lod-coverage.md`、`.local/validation/vegetation-v0b-s1-20261127/s1a-lod-anchor.md`。这是远景同画质判定的硬前置，所有 alpha-test 薄片类资产（叶、草、栅栏）都受影响。
- **诊断结论（2026-11-27，CPU，`.local/validation/geometry-g2-diag-20261127/g2-diag.md`）**：主因是 Cook 端簇 DAG 粗层的几何/UV 塌缩，不是 mip。Pine 针叶 lod0–4 面积比为 `1.000/0.977/0.897/0.640/0.173`，三视向投影比趋势相同；树冠 MASK 部件同样塌缩（fir_twig lod3 剩 0.71–0.79，pine 枝件 lod4 剩 0.12–0.29）。mip 阈值覆盖相对 mip0 只损失 2–5%，而且 SSE4 与 SSE1 在同一距离取同一级 mip，这部分在 `E_lod` 中抵消（B_ratio = 1.000）。按几何预测的损失方向、以及损失随距离单调增加，都与实测一致，但预测量级偏大，实测只有预测的 54–70%，原因是屏幕内多层叶片互相遮挡、运行时误差取 Jacobian 上界。源码位置：`clodBuild` 调用在 `GeometryCooker.cpp:797-847`，参数在 `GeometryCookRecipe.h:50-52`（`permissive=true`、`threshold=0.85`、`ratio=0.5`）；组误差只含几何与属性偏差，没有覆盖项。
- 否决：走现有的覆盖保持 mip 路径（`cook-offline-scene.mjs:198-207`）。该路径要求材质声明 `eengineFoliage.preserveCoverage` 且 alpha 在 albedo 上，pine_twig 两条都不满足；强行开启会写入 translucency，改变材质语义，而收益只有绝对 2–5%，对 `E_lod` 没有影响。
- **方案 (a) 第一次尝试无效（2026-11-27）**：层级算法 `meshoptimizer-clod-coverage-area-k1-error-v8`（MASK 粗组误差 `max(err, √ΔA)`）只改误差、几何不变；Pine A v8 Release 在 SSE4 下主视图选中簇 428、三角 10,938，与 v7 完全相同，锚点能量 320–48 px 为 `1.005/0.999/0.974/0.945/0.928/0.824`，与 v7 一致。推测逐组 √ΔA 界约束不住累计面积亏损，诊断未完成。cooker 改动已回滚，补丁存 `.local/validation/geometry-g2-impl-20261127/v8-cooker.patch`，GPU 证据 `.local/validation/geometry-g2-verify-20261127/lead-v8-q.json`。下一次尝试候选：累计覆盖亏损证书（相对 lod0 的亏损比超阈值的组不可成为切面）。
- **暂停（2026-11-27，用户决定）**：G2 移出植被 V0，作为 V2（远林分接管）之前的引擎前置单独排期；不阻塞 V0 闭合。

## 模块表

| 模块 | 整卡产出 | 闸门 / 状态 | 证据 / 提交 |
| --- | --- | --- | --- |
| **G2 · 远景簇 LOD 覆盖保持** | MASK 资产在生产 SSE 下各投影尺度的覆盖能量与亮度保持在冻结带内，远景同画质判定器变为适用 | [当前卡](#g2远景簇-lod-覆盖保持) · 诊断中 | — |

## 当前模块卡

### G2：远景簇 LOD 覆盖保持

**整卡交付**：Cook 侧簇 DAG 简化与 MASK 纹理 mip 共同构成“源 → 簇 DAG / 纹理产品 → 运行时 LOD 选择 → 主视图与光视图 MASK 光栅 → 最终覆盖”这条链。G2 要让这条链在远景下保持覆盖：生产 SSE4 相对细端 LOD 的覆盖能量与亮度落在 0.95–1.05。一次切换，删除被替代的旧配置，迁移有效断言。

**链路与直接消费者**

- 生产者：`engine/tools/cook-offline-scene.mjs`（簇构建、简化与纹理覆盖配置）、`engine/tools/compile-asset-release.mjs`（材质 alpha 方法与图像产品）。
- 产品：V7 几何产品（簇、组误差、DAG）、纹理产品（mip 编码）、材质产品。
- 直接消费者：View Geometry 选择（组误差与 SSE）、Native 主视图与 VSM 光栅（MASK cutoff 采样）、GI 卡片采集、流送调度（页大小与优先级）。

**卡内顺序（不设交付点）**

1. **CPU 诊断**：对 Pine 针叶资产按 DAG 层统计三角数、面积、三视向投影面积和组误差；逐 mip 统计阈值覆盖比与 alpha 均值；按实测档位预测“几何 × mip”能量，与 V0b 实测对照，定出主因。
2. **设计**（按诊断定序，前一项达不到验收再换下一项）：
   - (a) **覆盖误差项**：Cook 时对 MASK 组，按其相对源（lod0 同一覆盖域）的投影面积损失抬高组误差，`err' = max(err, k·√ΔA)`，并沿 DAG 向上保持父误差 ≥ 子误差。只改组误差元数据，运行时 SSE 选择自然停在更细的层；不改 ABI、运行时和几何字节。`k` 按“在误差阈值处损失面积不超过 1 px 足迹”推导并写进收据，不按候选调参。
   - (b) **收紧 MASK 簇简化**：MASK 域关闭 `permissive`，锁住薄片边界，让粗层本身少丢覆盖。
   - (c) **截断粗化**：MASK 域面积比低于约 0.9 时不再生成更粗的层。
   - 运行时给 MASK 单独设 SSE 缩放需要新增材质/簇类别位，属 ABI 变化，不在本卡范围。
3. **实现与一次切换**：重新 Cook 受影响的 Release，迁移有效断言。
4. **复测**：判定器 v2，canopy near/mid/far 与单株协议。

**允许范围**：Cook 工具、纹理/几何产品生成、对应测试、验证侧取证。不改公开或外部 ABI、`VisibilityKey`、深度/键合同、VSM；不改材质语义（阈值 MASK 仍是阈值 MASK；改用 alpha hash 属于源资产口径变更，需用户批准）。

**集中验收**

| 项 | 口径 | 入口 |
| --- | --- | --- |
| 远景覆盖 | canopy mid/far 的生产 SSE4 相对细端锚点能量与亮度在 0.95–1.05，判定器 v2 变为适用 | `v0-run.mjs` + `v0-q-metric.mjs` v2 |
| 单株小尺度 | Pine 48–112 px SSE4 相对 SSE1 能量 ≥ 0.95 | 同上，单株协议 |
| 近景不回退 | S 线 15k 稳态 p95 交错 A/B 持平；近景 320/224 px 判定不变 | `v0-run.mjs timing` |
| 内存 / 流送 | 几何与纹理字节变化记账，增幅需有理由 | Release 收据 |
| 回归 | registry 受影响项、相关 Node 合同、`tsc`、`check:quick` | `tools/gpu-oracle/registry.mjs` |

**退出**：全部验收通过即闭合并提交（1–3 个提交）。三种方案都不达标则附数据停问。

**停问**：需要改材质语义或源资产口径；需要改公开 ABI、深度/键合同或 VSM；三种方案都不达标。
