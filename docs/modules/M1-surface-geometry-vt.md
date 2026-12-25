---
id: modules/m1-surface-geometry-vt
state: history
verifies:
  files:
    - engine/src/gpu/SparseTileClosurePoolAbi.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/gpu/MipmapGenerator.ts
    - engine/src/gpu/GpuVramGovernor.ts
    - engine/src/geometry/SparseOpacityMicromap.ts
    - engine/src/assets/geometry-product/ResidentClusterPage.ts
    - engine/src/shaders/native/native_packet_visibility.ts
    - engine/src/render/surface/NativeSurface.ts
---

# M1 · 可见性、材质、资产

**历史回归域索引，不是现役任务或通关记录。** Core Reset 的现役状态见 [MASTER](../MASTER.md)，真实产品和验收见 [机器计划](../core-reset/plan.json)、[VALIDATION](../VALIDATION.md)。历史 R/M 仅用于定位原始场景和证据。

- 关联：R0、R1、R2、R3；[架构书](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §2.1、§2.3、§8.4、§11。
- 直接合同：VG/VT 需求 → 页租约 → NativeSurface / 闭包 → 灯、GI 和反射。
- 对照入口：pg-range-surface-vt。先按当前卡选一个切片，不默认全跑。
- 覆盖：密集 MASK、全屏清漆首帧与 mixed 溢出、Bank 上限、上传后 abort、叶片覆盖与冷编译。
- 证据按[测量规约](../performance/README.md)登记。旧结论与原实测只保留在[冻结原件](../history/pre-universal-2026-12-22/modules/M1-surface-geometry-vt.md)，不得据此恢复旧流程。
