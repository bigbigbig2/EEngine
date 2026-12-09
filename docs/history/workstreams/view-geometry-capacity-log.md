---
id: workstreams/view-geometry-capacity-log
state: history
verifies:
  files:
    - docs/workstreams/view-geometry-capacity.md
---

# View Geometry 遍历容量执行日志

只追加已完成模块的决策、变更和验证证据；计划在[工作线](view-geometry-capacity.md)，实测在[性能页](../../performance/view-geometry.md)。

## 2026-11-27：G1 遍历容量闭合（静态波宽分批）

- **改动**：`GeometryTraversalPlan.ts` 新增 `geometryTraversalQueueBounds`，按资产离线算两种与相机无关的界：节点波界取首遍与恢复遍的最大值，恢复遍按被拒节点构成反链计 `f(n,k) = max(|desc_k(n)|, Σ f(c,k))`；group 界为 group 节点总数。`geometryTraversalPlan` 在节点波、group、静态簇界任一超出队列容量前关批；`GeometryTraversalPlanPages` 合并页时受同样三条约束。单个资产自身超容量时独占一批，GPU 照常计数丢弃。不恢复 CPU 相机证书（审查 10.20），不改 shader、ABI、`VisibilityKey`、VSM 或流送。
- **断言迁移**：`view-geometry-products` 原断言“ref 队列不拆批”改为“ref 静态界超容量前拆批”（130 个单簇实例对 128 容量 → `[128, 2]`）；`geometry-traversal-plan-pages` 新增深层森林的首遍/恢复遍界与三约束分批判例。
- **验证**：`tsc --noEmit`、相关 Node 合同 51/51、`check:quick` 通过。GPU：S 线四档与全量密林遍历截断全部归零；15k 交错 A/B 持平；registry `view-geometry-coverage`、`view-geometry-cluster-recovery`、`vsm-resident-raster` PASS。数据见[实测](../../performance/view-geometry.md)。
- **否决**：方案 2（上一帧反馈的 GPU 续批）与方案 3（实例层级）未实施，方案 1 已达标。离线模拟预计全量密林要 116 批，GPU 实测没有观察到整帧回退，因为大部分批次被视锥和 SSE 剔除得很空。“>64 批不可接受”只是事前估计，没有实测依据，已不再采用。
- **未验证**：120k 与全量密林的稳态 GPU、失效窗口，原因是流送发布未收敛；packet 三角载荷缩减的逐视图归属。均已记入工作线状态，归各自 owner。
