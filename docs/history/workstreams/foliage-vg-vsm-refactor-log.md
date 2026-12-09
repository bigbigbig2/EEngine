---
id: workstreams/foliage-vg-vsm-refactor-log
state: history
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

## 2026-12-04 · 模块 R3 闭合（VSM 紧凑低分块光栅 + 顶点插值覆盖快路径 + AlphaTested 分层）

- **架构实施**：
  - `engine/src/gpu/GpuVsmGeometryAbi.ts`、`engine/src/shaders/vsm/vsm_geometry.ts`、`engine/src/render/vsm/VsmGeometryRaster.ts`、`engine/src/render/vsm/VsmAtlasRasterPass.ts`：新增 `planVsmCompactGeometryChunks` 与 `prefix_bins` 紧凑前缀分桶，`indices` 从 `chunkSize × bins × 16 B` 收缩为 `chunkSize × 16 B`（省 40× 索引内存），配合 2D `gridStride = min(maxGrid, 4096)` 消除旧 65,535 1D 分块上限，将 1M 阴影簇由 `16–22` 个 Chunk 压至 `2` 个 Chunk；`build_bins` 升级 `@workgroup_size(256)` + 空桶零迭代早退 + 空 256 块屏障跳过 + 找齐即止。
  - `engine/src/shaders/vsm/vsm_prepared_raster.ts`：新增 `fastInterpolated` 顶点插值覆盖快路径（`program !== null && (mask & 7) === 0`），由顶点阶段直接插值 `uv01`/`uv2`/`color`/`object_pos` 并在 `clipDistances=false` 路径用裁剪重心插值，彻底删除片元阶段每像素 3× `vsm_light_vertex` + 3× `mat4`/WPO + 手算重心 + 36 次存储拉取，并将 Group 0 可见性收窄至 Vertex-only。
  - `engine/src/render/vsm/VsmSettings.ts`、`ShadowDirtyDomain.ts`、`shadow_tile_domain.ts`、`view_geometry_cull.ts`、`view_geometry_selection.ts`：新增并校验引擎级 `alphaTestedShadowMaxDistance` 与 `alphaTestedLodErrorScale`（通过阴影域常量 `foliage_policy` 在 GPU 阴影剔除/LOD 阶段原生生效）；`examples/integrated/procedural-forest/main.ts` 启用 `dirtyPageBudget: 32, alphaTestedShadowMaxDistance: 85, alphaTestedLodErrorScale: 3.5`，`prepare.mjs` 修正 `tier === "shrub"` 退出 VSM 阴影投射（待 R1 重烘焙生效）。
- **验证与实测（RTX 2060 SUPER · 1080p）**：
  - 静态与单测：`tsc --noEmit` PASS、`vsm-foliage-wpo-distance.test.mjs` 10/10 PASS、`npm run check:docs` PASS。
  - 实机 GPU Oracle：`vsm-resident-raster` PASS（`clipDistances=false/true` 双路径 + 紧凑前缀/多 Chunk 校验）、`vsm-foliage-static-dynamic` PASS（`failure=0`、`staticShadowMeanDelta=0`）。
  - 1080p `procedural-forest` 实机剖析（0 控制台错误）：0 脏页稳态 `VSM206` **`1.44 → 0.20–0.26 ms`（-82~86%）**、`VSM199` **`0.20 → 0.00 ms`**（`ridge-overlook (imp=360)` 整帧 **`20.77 → 18.94 ms` / `51.6 FPS`**）；首帧全量脏页风暴（`986` 脏页）`VSM199` **`125.89 → 30.61 ms`（-76%，4.1× 提速）**、`VSM206` **`34.14 → 18.74 ms`（-45%）**；动态风影 81 脏页刷新（`44,601` 阴影簇）总计仅 **`2.82 ms`**（`VSM206 1.51 ms + VSM199 1.31 ms`，稳住 **`31.5 FPS`**）；1080p 多机位截图阴影边缘与树冠斑驳光影自然无破损。
- **否决记录**：曾试验将 `ShadowGeometryWork` 队列上限 `shadowMaxRefs` 缩至 `65,535`，实测导致 `GeometryTraversalPlanPages` 静态拆分出 `28` 个遍历批次（原 `2` 批），帧率从 `35.5` 暴跌至 `15.3 FPS` 且触发时间戳查询溢出；立即回滚，改用 `prefix_bins` 紧凑分桶 + 2D 分派，在不增加遍历批次的前提下将 Chunk 由 `16–22` 压至 `2`。

## 2026-12-04 · 模块 R2 闭合（VG 索引包广播与无原子风场流式快路径 + 显存治理 + 自适应流式池）

- **架构实施**：
  - `engine/src/shaders/view_geometry_packet.ts`：① `prepare_packet_dispatch` 引入 `min(maxGrid, 4096)` 2D 分派步幅，消除 146k 簇时 5 万+ 空尾部工作组；② `count_packet_bins` 仅读取描述符 `counts` 单字（减少 24× 描述符带宽）并用字段读取替代整结构拷贝；③ `emit_indexed_packet` 将 cluster/instance/bin 读取提升至 `lane == 0` 广播，`!micro_cull`（全部风动植被）走单屏障零原子直写快路径，`micro_cull`（静态网格）将双三角合并为每 lane 至多 1 次共享原子，保留硬件索引复用（无 VS 顶点缓存退化）。
  - `engine/src/gpu/ViewGeometryAbi.ts` & `engine/src/render/ViewGeometryExecution.ts`：默认包预算 `DEFAULT_VIEW_GEOMETRY_MAX_BYTES` 由 `256 MiB → 128 MiB`（单批可容纳 `8.39M` 三角），HZB 拒绝池由 `32 → 16 MiB`（可容纳 `524k` 拒绝记录/`2M` 簇）。
  - `engine/src/render/ShadowMeshletBounds.ts` & `ShadowGeometryWork.ts`：为 `records`（`32 MiB`）引入引用计数借用复用，彻底消除流式重建期 `32 → 96 MiB` 峰值暴涨。
  - `engine/src/render/RendererConfig.ts` & `RendererCore.ts` & `examples/integrated/procedural-forest/main.ts`：新增 `resolveRendererGeometryProductsConfig`，自动桥接旧 `geometryResidency.maxResidentBytes`，并在桌面 WebGPU 限额（`≥ 512 MiB`）下将未配置场景的 `auto` 上限提升至按需增长的 `384 MiB`（`4 × 96 MiB`），同时保留低限额便携设备 `128 MiB` 上限与既有 profile 单测契约；`procedural-forest` 显式配置 `384 MiB` 页池。
- **验证与实测（RTX 2060 SUPER · 1080p）**：
  - 静态与单测：`tsc --noEmit` PASS、`npm run check:docs` PASS、`view-geometry-r2.test.mjs` + `m3-virtual-geometry-culling.test.mjs` 6/6 PASS。
  - 实机 GPU Oracle：`native-raster-triangle-count`（`provoking=false/true` 双路径 + 溢出/脏输入拒绝）、`view-geometry-coverage`（`missing=0, extra=0`）、`view-geometry-cluster-recovery`（`missing=0, extra=0`）、`foliage-shading-wind` 4 项全 PASS。
  - 1080p `procedural-forest` 实机剖析（0 控制台错误）：稳态 `ViewGeometryExecution` **`379.4 → 173.68 MiB`（-54%）**、`ShadowMeshletBounds` 恒定 **`32.00 MiB`**（原 `64–96 MiB`）、整机稳态 Live VRAM **`1,126.3 → 721.36 MiB`（-36%）**；流式页池 **`allocationFailure = none`、`growthDeferredPages = 0`**；`Geometry/packet arguments` 降至 `2.23–2.36 ms`（剩余 ~1.2 ms 固定项源自当前未优化资产 `3.82M` 总簇被拆分为多遍历批次，将在 R1 资产优化后随批次数收敛同步消除）。
- **否决记录**：① 否决将 `ViewGeometryExecution` 改为非索引 `drawIndirect(384, N)`（会破坏连接网格硬件后变换顶点缓存导致 Bistro/树干 VS 放大 6×）；② 曾试验将 `micro_cull` 改 13 屏障 Hillis-Steele 扫描，静态网格 `imp=360` 反慢 `+0.13 ms`，已改为单 lane 合并原子；③ 曾试验将 `VIEW_GEOMETRY_NODE_CAPACITY` 扩至 `524,288`，因分批瓶颈在 `ref` 上限而非 `node` 上限导致 `+108 MiB` 显存零提速，立即回滚。

## 2026-12-04 · 模块 R1 闭合与整项重构总终验（Cutout 裁剪 + 覆盖率保持简化 + 全套 GPU Oracle & Bistro 零回归）

- **架构实施**：
  - `engine/tools/foliage-cutout-optimizer.mjs`：新增零外部依赖（仅 `node:zlib`）Cook 期通用植被优化器，支持 8-bit/16-bit 灰度/GA/RGB/RGBA PNG（含 Poly Haven RGBA mask-in-R 自动回退）Alpha 解析、每叶卡紧贴不透明 UV 边界裁剪（含 2-texel 双线性/BC7/mipmap 安全边与 3D 顶点/法线双线性重映射）、透明废卡自动剔除，以及覆盖率保持质心缩放（`sqrt(targetCoverage / keepRatio)`）。
  - `examples/integrated/procedural-forest/verdant-woodland-loader.mjs`：全量切换至 `foliage-cutout-optimizer.mjs` 并删除 3 个旧简化函数；补齐原未简化的 `searsia_shrub_a/b/c`（`40k→11k` 100% 留叶）、裁除 `thicket_bush` `37.1%` 空透明边，并对前景宽叶主树采用 `116–118%` 覆盖率补偿（目视比对 `r1` 首版微稀疏后调优至 `28k/22k/22k` 叶卡）；9 树种唯一面数 `1,032k → ~370k`；重烘焙 `prepare:procedural-forest`（`130.6s`，源 GLB `102.5 MiB`，同步落盘 R3 `shrub` 退出 VSM 阴影与 12 树种 8×8 Impostor）。
  - `examples/integrated/procedural-forest/main.ts`：结合 R4 单遍 BC7 Impostor，默认 `impostorSwitchPixels = 260`。
- **全套终验实测（RTX 2060 SUPER 8 GB · `1920×1080`）**：
  - `procedural-forest` 1080p FSR3 `0.77×`（0 控制台错误）：
    - `ridge-overlook (imp=360)`：**`61.42 FPS / 16.12 ms`**（突破 60 FPS！`Geometry/packet arguments 0.72 ms`、`first traversal 1.97 ms`、`impostor shade 0.66 ms`、`VSM 0.13 ms`）。
    - 默认 `imp=260`：`ridge-overlook` **`55.99 FPS / 17.56 ms`**、`meadow-clearing` **`48.00 FPS / 20.38 ms`**、`trail-hero (imp=165 稳态)` **`47.40 FPS / 20.91 ms`**（基线 `35.7 FPS / 28.0 ms`）。
    - `trail-hero` VSM 脏页风暴：**`41.37 FPS / 23.66 ms`**（`VSM206 0.66 ms + VSM199 0.72 ms = 1.38 ms`，较基线 `83.6 ms / 8.6 FPS` 提速 **60×**）。
    - 稳态 Live VRAM：**`719.10 MiB`**（较基线 `1,126.3 MiB` 降 **`-407.2 MiB / -36.2%`**；`ViewGeometryExecution 173.65 MiB`、`OctahedralImpostorAtlas 64.37 MiB`、`ShadowMeshletBounds 32.00 MiB`、流式页池 **`allocFail=none, deferred=0`**）。
    - 多机位 1080p 截图（`trail-hero-imp260`、`meadow-clearing-imp260`、`ridge-overlook-imp260`、`ridge-overlook-imp360`）目视树冠饱满、光影锐利、无穿帮。
  - 全套 9 项实机 GPU Oracle 串行全 PASS：`foliage-shading-wind`、`foliage-impostor`、`foliage-ground-scatter`、`bend-sss-contact`、`vsm-foliage-static-dynamic`、`vsm-resident-raster`、`native-raster-triangle-count`、`view-geometry-coverage`、`view-geometry-cluster-recovery`。
  - Bistro 1080p 零回归（`.local/validation/refactor-bistro-regression/summary.json`）：0 错误、Scopes `328–336` 全为 **`null`**，Scope `299 (0.983 ms)`、`247 (0.918 ms)`、`255 (0.524 ms)`、`244 (0.262 ms)` 全零回归，`249 (0.328 ms)`。
  - 静态与点名 Node 测试：`foliage-optics`、`foliage-impostor-math`、`vsm-foliage-wpo-distance`、`view-geometry-r2`、`m3-virtual-geometry-culling`、`foliage-cutout-optimizer`、`npm run check:quick` & `npm run check:docs` 全 PASS。
