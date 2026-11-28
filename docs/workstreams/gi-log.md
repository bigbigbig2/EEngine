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

## 2026-11-28 · G1 第1步（退役）：编译修复，未闭合

- 范围：只做"卡内施工顺序"第1步（退役），第2–5步（SDF 页池/合成、追踪、表面缓存、新 oracle+lab+首测校准）**未动工**，本条不是 G1 收尾。
- 代码：`GiRenderer.ts` 跟上此前已删除的 `GiWorldField`/`GiViewGather`（工作区此前已删文件但未改这里，`tsc` 当时报错）；改为 World 不再驱动旧场，View 永久输出中性产品（`active` 恒为 `false`），`GiSceneLease`/`GiSceneMaterials` 原样保留复用。接入已有的 `GiChangeSources`，替换 `:477-479` 的合并 epoch 键（锚点 A1），暂无消费者，只记计数。
- 删除 `engine/tests/contract/gi-renderer-capacity.test.mjs`：整份断言基于 B1 后台编译 field/gather pipeline 失败的语义，G1 退役后不再适用；"后台 owner 创建失败只从下一帧 prepareFrame 抛一次"这条断言值得在 `GiSceneMaterials` 创建失败场景下重建，留给后续。
- 512 实例上限显式诊断：**未做**——它属于 SDF 合成（第2步）对 `gi_query_top` 的消费方式，合成代码不存在，暂不能落地；`GiSceneQuery.ts:90` 目前仍是静默截断。
- 验证：`npx tsc --noEmit -p engine` 确认 `render/gi`、`shaders/gi` 零新增错误（仓库基线原有 ~203 条 lib.dom 版本错误，与本次无关，未处理）。未跑 GPU oracle（`gi-b1-lifecycle`/`gi-sun-bounce`/`gi-screen-motion`/`gi-quality` 等仍引用旧 `GiRenderer` 行为，预期失败，留给 G1 第5步随新 oracle 迁移处理）。
