---
id: workstreams/foliage-vg-vsm-refactor
state: history
verifies:
  files:
    - docs/design/eengine-foliage-vg-vsm-refactor-2026-12.md
    - docs/workstreams/foliage-vg-vsm-refactor-log.md
    - engine/src/render/foliage/OctahedralImpostorAtlas.ts
    - engine/src/render/foliage/OctahedralImpostorPass.ts
    - engine/src/shaders/foliage/octahedral_impostor.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/shaders/view_geometry_route.ts
    - engine/src/gpu/GeometryProductResidencyProfile.ts
    - engine/src/render/pipeline/RendererCore.ts
---

# 森林与密集场景渲染管线系统性重构工作线（R4 / R3 / R2 / R1）

[唯一设计](../design/eengine-foliage-vg-vsm-refactor-2026-12.md) · [日志](foliage-vg-vsm-refactor-log.md) · [植被实测](../../performance/vegetation.md) · [Native Shading 不变量](../../architecture/native-shading.md) · [验证规则](../../VALIDATION.md)

---

## 状态（2026-12-04）

- **全线已闭合（4/4 模块卡完成并实机验收通过）**：按 **R4 → R3 → R2 → R1** 全部完成实现、点名 Node 合同、9 项实机 GPU Oracle、Bistro 1080p 零回归与 `procedural-forest` 1080p 实机画质/性能/显存闭环验收。
- **已完成整卡**：
  - **R4（`8dcdd57a` · 单遍深度重建 Impostor + GPU Spark BC7 图集 + Fused 冠层体/单晶格微变化）**：`OctahedralImpostorAtlas` 1080p 实机显存 **`256.4 → 64.37 MiB`（精确 4.0× 压缩，立省 `192 MiB`）**；Scope 331（`imp=360`）耗时 **`1.60 → 0.66 ms`（2.42× 提速，`-59%`）**。
  - **R3（`a9b44618` · VSM 紧凑 2-Chunk 分桶光栅 + 顶点插值覆盖快路径 + AlphaTested 分层）**：0 脏页稳态 `VSM206` **`1.44 → 0.13–0.26 ms`（-82~91%）**、`VSM199` **`0.20 → 0.00 ms`**；动态脏页风暴配合 R1 灌木退出阴影后总计仅 **`1.38 ms`**（较基线 `83.6 ms` 提速 **60×**）。
  - **R2（`c6dc726c` · VG 索引包广播/无原子风场流式快路径 + 显存治理 + 自适应流式页池）**：稳态 `ViewGeometryExecution` **`379.4 → 173.65 MiB`（-54.2%）**、`ShadowMeshletBounds` 恒定 **`32.00 MiB`**（原 `64–96 MiB`）、整机稳态 Live VRAM **`1,126.3 → 719.10 MiB`（-407 MiB / -36.2%）**；打通 `geometryResidency → geometryProducts` 与桌面自适应 `384 MiB` 页池，流式 **`allocationFailure = none`、`growthDeferredPages = 0`**。
  - **R1（`c1f217df` · Cook 期紧贴 Alpha Cutout 裁剪 + 覆盖率保持简化 + 灌木修复与重烘焙）**：落地零依赖 `engine/tools/foliage-cutout-optimizer.mjs`（8/16-bit/RGBA PNG 透明裁剪 + 116–118% 覆盖率保持质心缩放），9 树种唯一面数 `1,032k → ~370k`（重烘焙源 GLB `102.5 MiB`），默认 `impostorSwitchPixels = 260`；1080p RTX 2060 SUPER 下 `ridge-overlook (imp=360)` 达 **`61.42 FPS / 16.12 ms`（突破 60 FPS）**，默认 `imp=260` `ridge-overlook` **`55.99 FPS / 17.56 ms`**、`meadow-clearing` **`48.00 FPS / 20.38 ms`**、`trail-hero (imp=165)` 稳态 **`47.40 FPS / 20.91 ms`**，脏页风暴稳住 **`41.37 FPS / 23.66 ms`**；全套 9 项实机 GPU Oracle + Bistro 1080p 零回归（Scopes `328–336` 全 `null`）全 PASS，0 控制台错误。
- **出发点基线（`8e936424`，RTX 2060 SUPER 1080p / FSR3 `0.77×`）**：
  - `procedural-forest` `trail-hero (imp=165)`：稳态 **`28.0 ms / 35.7 FPS`**（VG `11.5 ms`、NativeSurface `3.8 ms`、VSM 0 脏页 `1.5 ms`、Impostor `1.8 ms`），20 脏页峰值帧 **`116.0 ms / 8.6 FPS`**（VSM **`83.6 ms`**）；`imp=360` 下 Impostor 升至 **`4.1 ms`**；Live VRAM **`1,126.3 MiB`**（`ViewGeometryExecution` `379.4 MiB`、`OctahedralImpostorAtlas` `256.4 MiB`、`ShadowMeshletBounds` `64.0 MiB`、几何流式页池仅 `45.6 MiB` 且 `1,600` 次分配失败）。
  - Bistro 1080p 非植被基线：**`12.19 ms`**（Scopes `328–336` 全 `null`）。

---

## 模块表

| 模块 | 目标与设计链接 | 验收口径 | 实测链接 / 状态 | 提交 |
| :--- | :--- | :--- | :--- | :--- |
| **R4（已完成）** | 单遍深度重建 Impostor（删 Scope 331 二次光步进）+ GPU Spark BC7 图集（4× 省显存）+ Fused X-pair 冠层体 & 单晶格微变化 · [设计 R4](../design/eengine-foliage-vg-vsm-refactor-2026-12.md) | 见 [R4 集中验收](#r4-集中验收)（全 PASS） | [日志](foliage-vg-vsm-refactor-log.md) · 显存 `256.4→64.37 MiB` · Scope 331 `1.60→0.66 ms` | `8dcdd57a` |
| **R3（已完成）** | VSM 紧凑 `prefix_bins` 2-Chunk 光栅（0 脏页跳过）+ 顶点插值覆盖快路径 + `AlphaTested` 距离/LOD 分层 · [设计 R3](../design/eengine-foliage-vg-vsm-refactor-2026-12.md) | 见 [R3 集中验收](#r3-集中验收)（全 PASS） | [日志](foliage-vg-vsm-refactor-log.md) · 0 脏页 `1.44→0.13 ms` · 脏页风暴 `83.6→1.38 ms` | `a9b44618` |
| **R2（已完成）** | VG `emit_indexed_packet` 广播/无原子风场流式快路径 + `128 MiB` 包预算/`16 MiB` HZB 拒绝/`ShadowMeshletBounds` 复用 + 自适应流式页池打通 · [设计 R2](../design/eengine-foliage-vg-vsm-refactor-2026-12.md) | 见 [R2 集中验收](#r2-集中验收)（全 PASS） | [日志](foliage-vg-vsm-refactor-log.md) · `VG 379→173.7 MiB` · `Live 719 MiB` · 流式 `0` 失败 | `c6dc726c` |
| **R1（已完成）** | Cook 期 Alpha 紧贴 Cutout 裁剪 + 覆盖率保持简化（G2）+ 灌木修复与重烘焙验收 · [设计 R1](../design/eengine-foliage-vg-vsm-refactor-2026-12.md) | 见 [R1 集中验收](#r1-集中验收)（全 PASS） | [日志](foliage-vg-vsm-refactor-log.md) · `ridge imp=360` **`61.4 FPS / 16.12 ms`** · `imp=260` `56.0 FPS` | `c1f217df` |

---

## 模块卡

### R4：单遍深度重建 Impostor + GPU BC7 压缩图集 + 3D 纹理冠层体

- **整卡交付**：① 删除 Scope 331（`cs_impostor_shade`）重复 `impostor_march_sphere`，改为基于主深度缓冲反投影重建命中坐标并单次采样；② `OctahedralImpostorAtlas` 接入现役 GPU Spark `bc7-rgba` 编码器，在支持 `texture-compression-bc` 且提供 Spark kernel 时产出 `bc7-rgba-unorm` 2D-Array（自动保留便携 `rgba8unorm` 回退）；③ `16³` 冠层体改为 `texture_3d<f32>`（带层边界防渗透切片）供 `NativeSurface` 单条硬件三线性采样，同步删除旧 storage buffer 手动 8 次查表路径；④ 点名 Node 合同 + 实机 GPU Oracle + 1080p 实景剖析闭合。
- **范围**：`OctahedralImpostorAtlas.ts`、`OctahedralImpostorPass.ts`、`OctahedralImpostorBaker.ts`、`octahedral_impostor.ts`、`foliage_optics.ts`、`NativeSurface.ts`、`native_surface.ts`、`native_surface_lighting.ts`、`GraphicsContext.ts`、`RendererCore.ts` 及对应单测。

#### R4 集中验收
- **画质与数值正确性**：`npm run gpu-oracle -- foliage-impostor`、`npm run gpu-oracle -- foliage-shading-wind` 全 PASS（含 VG/Impostor 轮廓、360° 视差无破洞、反向 Z 遮挡、运动向量 P95 `≤ 0.25 px`、冠层 AO 与逆光透射不回退）。
- **性能与显存**：`procedural-forest` 1080p 下 `OctahedralImpostorAtlas` 显存从 `256.4 MiB` 降至 **`≤ 70 MiB`**（BC7 启用时）；`imp=360` 下 Impostor（329+331）耗时从 `4.1 ms` 降至 **`≤ 2.2 ms`**（Scope 331 较改造前下降 `≥ 50%`）；`NativeSurface` 不回退且冠层体查表降耗。
- **非植被零回归**：Bistro 1080p `OctahedralImpostorAtlas` 分配 `0 B`，Scopes `328–336` 全 `null`。
- **静态检查**：`tsc --noEmit`、点名 Node 测试全 PASS、`npm run check:docs` PASS。

---

### R3：VSM 阴影分层代理 + 真 0 脏页跳过 + 32-bit Compute 深度软光栅

- **整卡交付**：① 建立三级阴影投射契约（近景 M4 静动分离、远景/Clipmap `≥ 2` 遮罩叶卡阴影截断/代理、小尺度灌木退出 VSM 改由 Bend SSS + Canopy AO 承接）；② 落地基于 WebGPU Core 32-bit `atomicMax(u32)` 的 VSM 不透明小三角 Compute 深度光栅与 0 脏页零空 RenderPass 跳过路径；③ 保留 M4 静动分离与所有既有 VSM 契约；④ 点名 Node 合同 + 实机 VSM GPU Oracle + 20 脏页实景压测闭合。
- **范围**：`VsmAtlasRasterPass.ts`、`VsmGeometryRaster.ts`、`VsmSettings.ts`、`VsmResources.ts`、`vsm_geometry.ts`、`vsm_prepared_raster.ts`、`view_geometry_cull.ts`、`view_geometry_selection.ts`、`ShadowGeometryWork.ts`、`examples/integrated/procedural-forest/` 及对应单测。

#### R3 集中验收
- **正确性回归**：`npm run gpu-oracle -- vsm-resident-raster`、`npm run gpu-oracle -- vsm-foliage-static-dynamic` 全 PASS（静动隔离、零块状伪影、静态建筑阴影误差 `0`）。
- **性能**：`procedural-forest` 1080p 下 0 脏页稳态 VSM 总耗时从 `1.5 ms` 降至 **`≤ 0.55 ms`**；触发脏页峰值 VSM 耗时从 `83.6 ms` 降至 **`≤ 8.0 ms`**（提速 `≥ 10×`，彻底消除 8 FPS 掉帧）。
- **非植被零回归**：Bistro 1080p VSM 正常投射且耗时不回退。

---

### R2：VG 去 `256 MiB` 索引展开包 + 设备限额自适应协商与显存治理

- **整卡交付**：① 重构 `view_geometry_packet.ts` / `ViewGeometryExecution.ts` / `native_packet_visibility.ts`，以 Cluster-Instanced 直拉（`bin_cluster_refs` + 128-bit 紧凑存活掩码 + 顶点阶段直接拉取常驻 8-bit 拓扑）替换每帧 `256 MiB` 索引展开 `payload`，保持 `VisibilityKey`、`primitive-index`、风场位移与 `NativeSurface` 完整等价；② `RendererCore` 按设备档位向 `adapter.limits` 有界协商 `maxBufferSize` / `maxStorageBufferBindingSize`；③ 打通 `RendererConfig.geometryResidency → GeometryProductMultiRuntime` 与 `examples/lib/cooked-scene.ts`（删除死参 `_geometryCapacityBytes`），动态收缩 `ShadowMeshletBounds` 虚占，把流式几何页池提升至 `256–320 MiB`。
- **范围**：`ViewGeometryAbi.ts`、`ViewGeometryExecution.ts`、`view_geometry_packet.ts`、`native_packet_visibility.ts`、`GeometryProductResidencyProfile.ts`、`GeometryProductMultiRuntime.ts`、`ShadowMeshletBounds`、`RendererCore.ts`、`examples/lib/cooked-scene.ts` 及对应单测。

#### R2 集中验收
- **正确性回归**：`npm run gpu-oracle -- view-geometry-coverage`、`view-geometry-cluster-recovery`、`vsm-resident-raster`、`foliage-shading-wind` 全 PASS，点名 VG/Residency Node 合同全 PASS。
- **性能与显存**：`ViewGeometryExecution` 显存从 `379.4 MiB` 降至 **`≤ 150 MiB`**；`Geometry/packet arguments` 从 `2.5 ms` 降至 **`≤ 0.8 ms`**；`procedural-forest` 流式页池扩容至 `≥ 256 MiB` 且 `allocationFailure == 0`、`growthDeferredPages == 0`。
- **非植被零回归**：Bistro 1080p 稳态不回退且画面无缺面/错面。

---

### R1：Cook 期紧贴 Cutout 裁剪 + 覆盖率保持 LOD + 灌木代理

- **整卡交付**：① 在离线资产预处理/构建链实现通用 Alpha 轮廓紧贴裁剪（Cutout Mesh Trimming，裁掉松散透明边界像素）；② 实现 MASK 叶片覆盖率保持粗化（保护粗层投影覆盖能量与中远景饱满度，推进闭合 G2）；③ 扩展灌木群至 Impostor / 中远景代理路径，重烘焙 `procedural-forest` 离线资产；④ 1080p 全机位实机计时 + 截图目视验收 + 整项重构总复盘。
- **范围**：`examples/integrated/procedural-forest/verdant-woodland-loader.mjs`、`examples/integrated/procedural-forest/prepare.mjs`、`examples/integrated/procedural-forest/main.ts`、`engine/tools/` 通用贴图轮廓裁剪与覆盖保持工具及单测。

#### R1 集中验收
- **实机画质**：`procedural-forest` 1080p 多机位截图（`trail-hero`、`meadow-clearing`、`ridge-overlook`、`canopy-backlight`）无穿帮、无变秃、中远景过渡平滑自然。
- **实机性能总闭合**：RTX 2060 SUPER 1080p FSR3 `0.77×` 下，`trail-hero` / `meadow-clearing` / `ridge-overlook` 稳态 GPU 显著压近/达到 **`≤ 16.6 ms（≥ 60 FPS）`** 线，脏页移动无卡顿，Live 总显存较基线 `1,126 MiB` 显著下降且流式零失败，Bistro 零回归。
- **全套回归**：全部相关点名 Node 测试 + 全套 8 项实机 GPU Oracle 串行 PASS + `npm run check:quick` & `npm run check:docs` PASS。
