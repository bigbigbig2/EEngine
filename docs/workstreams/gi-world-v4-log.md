---
id: gi-world-v4-log
state: current
verifies:
  files:
    - docs/workstreams/gi-world-v4.md
---

# GI 世界端 V4 施工日志

只追加，每步不超过 10 行。

## 2026-11-22 阶段 0 开始

- 设计提交 `3da30a3a`；Bistro 默认值（0.75、GI 开、自动曝光、太阳第 100 天）提交 `5d1315e7`。
- 新增 `validation/labs/gi-visual/bistro-walk.mjs`：GI 开 / 关各冷加载一次，固定曝光 5、0.75 + FSR3；三个静止机位截图、出帧、世界构成与射线分类，10 s 走动的 rAF / 出帧间隔与 GI 重建；最后比较阴影亮度。
- `page.mjs` 新增 `worldAudit()`。
- Bistro 源 GLB 不在本机，CPU 参考图暂缺。

## 2026-11-22 阶段 0 测量

- `bistro-walk.mjs` 跑了 3 次。GI 开的数据两次完整，见性能基线 2.2k；GI 关都因可用内存低于 3 GB 停止。脚本已改成每个配置单独起一个浏览器，第 3 次又在 GI 开走动结束时停在 2995 MB。
- 物理池需求 2609–2752 / 4096，容量拒绝 0，ring 冲突 0。
- 射线：打中体素 57–90%、天空 0.8–36%，静止时"未知"约 0；体素辐射度偏红。主因是过度遮挡，设计加第 6.6 节，提前到阶段 2。
- `meshCompare` 在水平机位里每个机位只有 0–4 条天空射线，量不出过度遮挡，改到阶段 2 用仰视机位。

## 2026-11-22 阶段 1 拆分

- 读了 `GiWorld`、`GiWorldDemand`、`GiBrickPool`、`gi_world_coverage.ts`、`GiVoxelWorld`、`gi_voxel_build.ts` 的目录消费部分和 `GiRenderer` 的 schedule / pump。
- 来源 cut 的查询域是全部 brick 包围盒的并集，等于 L4 窗口；细层窗口移动本不需要重新采集。阶段 1 因此改成"来源按 L4 窗口采集"，不做每批 GPU 几何查询（决策记录、设计第 6.2 节加注）。
- 拆成 1.1–1.6，见状态页施工步骤。本次只改文档，没有改代码、没有跑测试。

## 2026-11-22 计划调整

- 撤掉 1.1–1.6 的小步拆分：阶段 1 一个改动完成并切换，只做模块级检查。
- 删掉阶段 1 末尾的浏览器验收（Bistro / Sponza 走动），浏览器验收改为阶段 1、2 都完成后做一次；设计第 9、11 节同步改。没有跑测试。

