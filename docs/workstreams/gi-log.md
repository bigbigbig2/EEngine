---
id: gi-log
state: current
verifies:
  files:
    - docs/workstreams/gi.md
---

# GI 施工日志

规则：每个模块完成后追加一条，不超过 10 行。实测数字写在[性能页](../performance/gi.md)，这里只放链接。B0/B1 的日志见[旧日志](../history/workstreams/gi-b0-b1-log.md)。

## 2026-11-28 · 路线重选与文档重建

- 决定（用户批准）：GI 从"体积辐照场（B1）"换到"屏幕 probe 最终收集 + 世界表面辐亮度缓存 + 稀疏 SDF 追踪"，见[设计](../design/eengine-gi-surface-cache-2026-11.md)。
- 否决：DDGI 修到极致（插值穿墙是结构性问题，画质天花板低）；Lumen 卡片式表面缓存（卡片链已证明只写不读，且实例一多成本就高）；ReSTIR 逐像素路径（依赖硬件 RT）；体素锥追踪；把预计算传输作为首选（需要场景级 cook）。
- 代码：未提交的 R1–R5 已丢弃，补丁备份在 `.local/validation/gi-b1/discarded-r1-r5/`。B1 体积场冻结在最后检查点，G1 删除。
- 文档：旧设计、工作线、日志、性能页归档到 `docs/history/`；新建设计、工作线、日志、性能页；同步 domain、来源账本和导航。
- 未跑：任何测试或 GPU 任务（本次只改文档）。只跑了 `npm run check:docs`。

## 2026-11-28 · 执行文档补充与 G3/G4 方向级设计

- 设计：新增 §6.3 跨模块锚点 A1–A8 和"G1 已知局限"（patch 全清、租约可能随 patch 换代、实例 512 上限显式化、形变体排除）；§6.4 G3a–G3e、§6.5 G4a–G4e 写到方向级；§6.6 分档总览。
- 依据源码：`GpuScene` 已在 CPU 侧算出脏实例（`GpuScene.ts:1105-1117`）→ G3a 用 CPU 变更日志，不做 GPU 回读；`LightDatabase` 已有灯采样和重要性 WGSL（`:377-514`），局部灯无阴影图（`:698-704`）→ G3b 用 SDF 阴影射线 + RIS；顶层索引是单工作组排序（`gi_scene_query.ts:118`）→ G3c 用 LBVH + 页分箱。
- 工作线：G1 补充删除 `emissionBounds` 和 certify 管线、拆 epoch 键、形变体排除、512 显式诊断、G3a-Q1 核对、植被文档里的过时"GI 捕获"条目；G1 lab 加 coarse 段占比和全清次数；G2 加给后续模块的记录项。
- 未跑：任何测试或 GPU 任务。
