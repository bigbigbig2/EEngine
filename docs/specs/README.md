---
id: specs/readme
state: current
verifies:
  files:
    - engine/src/assets/OegPackV7.ts
    - engine/src/assets/OegPackV6.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
---

# EEngine 规范索引

`specs/` 只记录稳定或候选跨模块 ABI 与协议，不保存过程日志。已退休的历史规范（OEGPACK 4/5、Scene Manifest V4、SurfaceWork V1、Shading Frequency V1 等）可从 `6c526446:docs/specs/` 追溯。

## 现行规范

- **[OEGPACK 7 格式](./oegpack-7.md)**（现役生产容器）：当前解析器见 [OegPackV7.ts](../../engine/src/assets/OegPackV7.ts)（[OegPackV6.ts](../../engine/src/assets/OegPackV6.ts) 仅保留 Range 辅助重导出以兼容历史导入名）；容器消费现状见 [Virtual Assets](../domains/virtual-assets.md)。
- [Asset Release V2](./offline-asset-release-v2.md) — 离线场景/模型/材质/图像发布包与 OELC1 Range 定位器合同。
- [Geometry Product V1](./geometry-product-v1.md) — producer-neutral 几何描述符、页与 provider 合同。
- [Virtual Geometry Runtime V1](./virtual-geometry-runtime-v1.md) — admission、residency、feedback 与 publication 合同。
- [Web Geometry Cooker ABI V1](./web-geometry-cooker-abi-v1.md) · [Web CookSession Protocol V1](./web-cook-session-protocol-v1.md) — Worker/WASM 几何准备协议与信用所有权。
- 虚拟几何子合同：
  - [Page Artifact / Spill Store V1](./web-geometry-page-artifact-v1.md) · [Multi-Product Runtime V1](./web-geometry-multi-product-runtime-v1.md)
  - [Demand Compaction V1](./web-geometry-demand-compaction-v1.md) · [Residency Profile V1](./web-geometry-residency-profile-v1.md)
  - [Current-HZB Late Recheck V1](./web-geometry-current-hzb-late-recheck-v1.md) · [Dynamic Page Scheduler V1](./web-geometry-dynamic-page-scheduler-v1.md)
  - [Spatial Shard V1](./web-geometry-spatial-shard-v1.md) · [Visible-First Scheduler V1](./web-geometry-visible-first-product-scheduler-v1.md)
  - [Work Budget V1](./web-geometry-product-work-budget-v1.md) · [Task Trace V1](./web-geometry-product-task-trace-v1.md) · [Authored Large Gate V1](./web-geometry-authored-large-gate-v1.md)

## 运行与验证协议

- [Validation Case](./validation-case.md)
- [Browser Harness](./browser-harness.md)
- [Generated Registry](./generated-registry.md)
