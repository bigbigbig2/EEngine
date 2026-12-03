---
id: workstreams/foliage-vg-vsm-refactor-log
state: current
---

# 森林与密集场景渲染管线系统性重构日志

[工作线主页](foliage-vg-vsm-refactor.md) · [唯一设计](../design/eengine-foliage-vg-vsm-refactor-2026-12.md)

---

## 2026-12-04 · 启动与出发点硬件基线锁定（`8e936424`）

- **决策**：用户通过 `/goal` 批准 4 柱系统性重构方案，按 **R4 → R3 → R2 → R1** 顺序整卡闭环实施，并同步落盘架构设计与工作线文档。
- **出发点实测（RTX 2060 SUPER 8 GB · `1920×1080` · FSR3 `0.77×` · `examples/integrated/procedural-forest/`）**：
  - `trail-hero (imp=165)`：稳态 **`28.0 ms / 35.7 FPS`**；可见簇 `146,137`（VG 总计 `11.5 ms`：indexed raster `4.8` + first traversal `3.5` + packet arguments `2.5` + HZB recovery `1.1`）；NativeSurface `3.8 ms`；VSM 0 脏页 `1.5 ms`；Impostor `1.8 ms`；通道 B + Bend SSS `2.4 ms`。
  - `imp=360` A/B：`ridge-overlook` 可见簇 `128,582 → 23,477`（降 5.5×），但 Impostor（Scope 329 + 331 重复双遍光步进）涨至 **`4.1 ms`**（`2.5 + 1.6 ms`）。
  - 20 脏页触发帧：VSM 耗时飙至 **`83.6 ms`**（光栅 `65.3 ms` + 计算 `18.3 ms`），整帧掉至 **`116.0 ms / 8.6 FPS`**（`19,111` 遮罩叶簇涌入脏页）。
  - 显存记账：Live **`1,126.3 MiB`** / Peak `1,220.0 MiB`；大头为 `ViewGeometryExecution` `379.4 MiB`、`OctahedralImpostorAtlas` `256.4 MiB`、`GPUTextureAllocator` `115.6 MiB`、`ShadowMeshletBounds` `64.0 MiB`；几何流式池却锁死在 `128 MiB Portable`（页池仅 `45.6 MiB`，`1,600` 次 `allocationFailure` / `growthDeferredPages`）。
- **否决备选**：
  - 否决仅微调参数（无法解决 `379 MiB` 展开包、`256 MiB` 未压缩图集、`83.6 ms` VSM 脏页卡顿与 45.6 MiB 流式锁死）。
  - 否决全主视 64-bit 原子体素软光栅（WebGPU 2026 Desktop 无 64-bit 原子；但 VSM 深度图是纯 32-bit Reverse-Z `u32`，可合法使用 Core `atomicMax(u32)`）。

## 2026-12-04 · 模块 R4 闭合（单遍深度重建 Impostor + GPU Spark BC7 图集 + Fused 冠层体）

- **架构实施**：
  - `engine/src/shaders/foliage/octahedral_impostor.ts` & `OctahedralImpostorPass.ts`：拆分 `IMPOSTOR_SPHERE_MARCH_WGSL` 仅给 Scope 329 使用；Scope 331 绑定主深度缓冲 `@group(0) @binding(5) var impostor_depth: texture_depth_2d`，以反向 Z 深度直接反投影重建命中坐标（0 次重复光步进），并对 `mip_lod >= 2.2` 远景改单帧主导采样（4 tap 替代 12 tap）。
  - `engine/src/gpu/GraphicsContext.ts`、`OctahedralImpostorAtlas.ts`、`OctahedralImpostorBaker.ts`：支持 `bc7-rgba-unorm` 图集与精确块字节记账；`uploadPrebakedOctahedralImpostors` 在支持 `texture-compression-bc` 与 Spark kernel 时逐层使用 16 MiB 可复用暂存纹理 + Spark `bc7-rgba` GPU 实时压缩所有 mip 进持久化 `bc7-rgba-unorm` 2D-Array，零 256 MiB 峰值分配。
  - `engine/src/shaders/foliage/foliage_optics.ts`：为严守 `NativeSurface` Group 1 `+0` 采样纹理硬顶，保留 `@binding(25)` storage buffer 并实现 `native_canopy_read_x_lerp`（单次边界提升 + 相邻 X 体素双半字融合读取）与 `foliage_value_noise_3d_pair`（单晶格双通道，叶微变化 ALU 降 4×）。
- **验证与实测（RTX 2060 SUPER · 1080p）**：
  - 静态与单测：`npm run check:docs` PASS、`tsc --noEmit` PASS、`foliage-optics.test.mjs` + `foliage-impostor-math.test.mjs` 12/12 PASS。
  - 实机 GPU Oracle：`foliage-impostor` PASS（`areaRatio=0.965`、`frontBoxImpLeak=0`、`motionP95Px=0.0003`）、`foliage-shading-wind` PASS（`backlitGain=2.757`、`iblGain=1.49`、`giCoverageDrop=0`）。
  - 1080p `procedural-forest` 实机剖析：`OctahedralImpostorAtlas` 显存 **`256.36 → 64.37 MiB`**（4.0× 下降，Live 总显存 `1,126.3 → 840.6 MiB`）；`ridge-overlook (imp=360)` Scope 331 **`1.60 → 0.66 ms`（-59%）**、Scope 329 `2.50 → 2.23 ms`、整帧 `23.5 → 20.77 ms`；`NativeSurface` 稳态降至 `3.41–3.47 ms`；1080p 截图目视无 BC7 伪影、无深度断层、0 控制台错误。
- **否决记录**：原计划将 `16³` 冠层体改为 `texture_3d<f32>`，核查 `PhysicalSamplingProfile.ts` 与 `foliage-optics.test.mjs` 确认会触碰 `NativeSurface` Group 1 每 stage `≤ 16` 采样纹理红线，改为 storage buffer X-pair 融合查表 + 单晶格噪声替代，兼得性能与零采样纹理增税。
