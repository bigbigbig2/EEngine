---
id: performance/gi
state: current
verifies:
  files:
    - docs/VALIDATION.md
    - docs/workstreams/gi.md
---

# GI 实测

口径规则见[性能基线入口](README.md)。本页只记录现行路线（[屏幕 probe + 世界表面缓存 + 稀疏 SDF](../design/eengine-gi-surface-cache-2026-11.md)）的实测。原始数据放在 `.local/validation/gi/<卡>/`。

B0/B1 体积辐照场以及更早的屏幕 probe + 稠密 SDF 链（方案 S、W6–W8、P1–P2、c5–c6）的全部实测，已归档到[旧 GI 实测](../history/implementation/eengine-gi-performance-legacy-2026-11.md)，只用于追溯和单价参照，不作为新路线的基线。新设计 §2.2 和 §4.2 引用的旧数字：

- 旧世界段追踪约 245 ns/条，P95 38 步；
- 屏幕步进约 2.5–5 ns/条；
- 精确查询 0.43–0.9 µs/条；
- 无 GI 主链 Sponza atrium P95 约 20.3 ms（[main-chain](main-chain.md)，以及旧实测"B0 端到端"一节）。

## G1 · World 光照层

**gi-sdf-trace（第3步，合成解析盒场景，非 Sponza 真实资产）：** 分类正确率 100%（6/6：4 条命中 + 1 条起点在实体内命中 + 1 条逃逸)，Hit 的 \|Δt\| 在 1.5 体素内占比 100%，法线朝向射线一侧占比 100%。耗时 ≈0.48 s（含 shader 编译）。**这不是设计 §6.1 #2 要求的"约 500 条射线、含 Sponza cooked 资产实例"那条验收门槛**——这是对 `gi_world_trace` kernel 本身数值正确性的独立验证（直接把已知 SDF 场写进页表/图集，绕开合成管线），第5步仍需补齐 Sponza 场景、薄墙(0.1/0.2m)、非均匀缩放/镜像实例的那一版才算闭合硬门 2。

未测：SDF 单价(ns/条)、World 每帧耗时、显存占用(设计 §4.1/4.2 推算值已知有偏差——见日志"第3步"条目的 r32uint 变更，需要重新推算)、gi-surface-cache、Sponza World 统计 lab。
