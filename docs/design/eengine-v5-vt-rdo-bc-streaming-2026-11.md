---
id: eengine-v5-vt-rdo-bc-streaming-2026-11
state: current
verifies:
  files:
    - docs/implementation/eengine-v5-vt-rdo-bc-streaming-execution-2026-11.md
    - docs/porting/renderer.md
    - docs/specs/offline-asset-release-v2.md
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/ImageTexturePages.ts
    - engine/src/assets/ImageTextureSource.ts
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/src/assets/codec/ImageTextureImport.ts
    - engine/src/assets/codec/ImageTexturePreparation.ts
    - engine/src/assets/codec/CookedAssetPreparation.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_transparency.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/rayquery/WorldRayMaterial.ts
    - engine/tools/offline-image-canonical.mjs
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/tools/build-native-bc-encoder.mjs
---

# EEngine V5 流式虚拟纹理与 RDO-BCn / OEIM 重构设计

日期：2026-11-12。本设计完成流式虚拟纹理（Virtual Texture, VT）从离线 Cook、资产目录/定位加载到运行时 GPU 驻留与材质采样的端到端架构重构。

## 1. 路线边界与目标

1. **普通纹理（`mode: "resident"`）保持 `AVIF + Spark` 主线**：启动仅解码并 GPU 编码一次、跨端尺寸小、保留现有 `kind: "image"`（`avif`/`png`）与 `kind: "exact"`（`raw`/`zstd` R8 coverage）合同及运行时 mip 生成路径。
2. **流式虚拟纹理（`mode: "virtual"`，`144×144` 页）整体切换为 `RDO-BC7/BC5/BC4 + Zstd`（含虚拟 `r8` 页）**：离线直接按 `144×144` 页（128 逻辑内区 + 四周各 8 texel 寻址 gutter，及单页打包的保护尾 `tailFirst..mipCount-1`）编码为原生 BCn 块与 Zstd 单帧，运行时 Worker 解压后直接 `copyBufferToTexture` 写入物理图集，消除每页 512×512 AVIF 多 owner 放大传输、CPU ImageBitmap 解码、GPU 组装与 Spark 运行时重编码。
3. **单一生产所有权切换（Clean-Cut Cutover）**：Image 产品升级为 `schemaVersion: 6` 与紧凑二进制 `OEIM` 目录；删除生产 VT 中的 `ImageTexturePageAssembly`、`recordPage`、`recordTailLevel` 依赖与 schema 5 兼容读取，不保留双 VT 运行时或兼容桥。

## 2. 实测诊断与根因

在 `http://localhost:5173/modules/virtual-texture/index.html`（Island Tree 8K，关闭 `vsm` 与 `Dynamic clear-sky IBL`，1280×720）基线实测下发现五类根因：

1. **`viewKey` 视角键误置导致运动期流送完全冻结**：`RendererCore.ts` 将 `camera.viewProjectionMatrix` 传入 `virtualTextures.prepareFrame` key；任何相机移动或亚像素抖动都会触发 `view++`，立即中止全部在途 `batches`、清空 demand 并丢弃回读反馈，实测 30 帧旋转中 `resident` 停留在 `162 -> 166`、`pending: 660`。
2. **运行时 VT 着色热路径放大近景开销**：`NativeSurface` GPU 耗时由远景 `0.935 ms` 暴涨至近景 `3.913 ms`（占整帧 GPU 增量 `86%`）。根因包括：单材质 3 张 VT（BaseColor/Normal/ORM）重复计算 UV wrap/anisotropy/lambda、无 Baked Fallback 的逐级 `textureLoad` 依赖循环、`lambda == 0` 边界（`fract(lambda) == 0`）仍额外执行第二级 mip 查找与采样、Normal/ORM 与 Color 共享 `maxAnisotropy: 8`、以及每像素全帧发射反馈原子写入。
3. **512×512 AVIF + Spark 导致 98× 上传放大与慢收敛**：加载单页 `144×144`（仅 20 KB BC 块）需拉取最多 4 个 512×512 AVIF owner（实测初始+近景传输 `110.27 MB`、GPU RGBA 上传 `984.35 MB` 而物理 BC 写入仅 `8.67 MB`），叠加 `4` 批单页拉取与 `42` 页/帧上限导致切镜头后约 `1.82s` 才收敛。
4. **离线 Normal 误判与 Sampler 寻址丢失**：`offline-image-canonical.mjs` 与 `ImageTextureImport.ts` 在任意像素 `B < 128` 时将 `normal-xy` 降级为 `moment-xyz`（`bc7-rgb` 16 B/block），使 3 张 8K 树法线均以双倍码率/显存烹饪（树皮法线达 `40.70 MB`）；同时 `cook-offline-scene.mjs` 与 `ImageTextureCook.ts` 丢弃非 `coverageProfile` 纹理的 glTF `wrapS/wrapT`，把 `repeat` 错烤成 `clamp-to-edge`。
5. **JSON 目录体积与串行定位开销**：8K `bc-page` 含 `5,462` 项；若继续 JSON 序列化，单图约 `1.06 MB`、9 图约 `9.5 MB`，直接撞穿 `loadAssetRelease` `64 MiB`（`12×`）与 `CookedAssetPreparation` `32 MiB`（`4× + 128B/item`）上限，且 `loadAssetRelease` 逐项 `await release.location(...)` 造成约 4.9 万次串行微任务等待。

## 3. 核心架构与数学合同

### 3.1 `OEIM` v6 紧凑二进制目录与 `bc-page`

- `writeImageTextureDirectory` / `readImageTextureDirectory` 采用 `OEIM` 二进制格式：
  - **16B Header**：magic `0x4d49454f` (`"OEIM"`)、u32 `schemaVersion = 6`、u32 `jsonBytes`、u32 `itemCount`（`0..65536`）。
  - **UTF-8 元数据 JSON**：不含 `items` 的目录根对象（`sourceRevision`, `recipe`, `width`, `height`, `mipCount`, `quality`, `coverageProfile?`, `colorEncoding?`, `channelMask?`, `channelMap?`, `logicalSemantic?`, `planes`），4 字节零填充对齐。
  - **52B 定长 Item 表**：`32B sha256 + u32 bytes + u32 decodedBytes + u16 x + u16 y + u16 width + u16 height + u8 plane + u8 mip + u8 kind (0=image,1=exact,2=bc-page) + u8 codec (0=avif,1=png,2=raw,3=zstd)`。
- 8K `bc-page` 目录从 `~1.06 MB` 降至 `~278 KiB`，9 张 8K VT 合计 `~2.44 MiB`（`12× = 29.3 MiB < 64 MiB`，`4× + 128B/item = 16.5 MiB < 32 MiB`）。
- 校验合同：`mode: "virtual"` 强制 `kind: "bc-page"`, `codec: "raw" | "zstd"`, `width = 144`, `height = 144`, `0 <= mip <= tailFirst`, `decodedBytes = 10368 (bc4-r) | 20736 (bc7/bc5/r8)`，且每个 `[0..tailFirst-1]` 网格与 `[tailFirst]` 单尾页严格完整覆盖、无重复/越界。

### 3.2 离线编码与语义修复

- **Normal-XY 修复**：当请求 `semantic === "normal-xy"` 时保持 `bc5-rg`，在 Mip 0 重采样前逐像素 `z = max(0, z)` 单位归一化（零向量回退 `(128, 128, 255)`），重采样每级再次单位化并固化 `B = 0, A = 255`。显式 `semantic: "moment-xyz"` 语义原样保留。
- **Address 传播与视图合同**：`cook-offline-scene` 与 `ImageTextureCook` 传递真实 `addressU/addressV`；仅 `mode === "virtual"` 将 `addressU/addressV` 纳入 `recipe`/缓存键（`resident` 保持地址无关去重）。`ImageTextureSource.withAddress()` 对匹配返回 `this`，对 `resident` 共享视图，对已预烘焙 gutter 的 `virtual bc-page` 不匹配直接拒绝。
- **原生批编码器 `eengine-bc-encoder.exe` (`BcPageEncoder.cpp`)**：
  - 按 `plane` 只读一次规范 `mip-*.rgba`（Windows `_WIN32` 全程 `GetCommandLineW`/`MultiByteToWideChar` + `_wfopen` 支持非 ASCII 路径），多线程确定性组装每个 `144×144` 页（含 `tailOrigins` 打包尾页）。
  - `bc7-rgb`/`bc7-rgba` 使用 `bc7e.ispc` + `ert::reduce_entropy`（含 `compute_block_mse_scales` 平滑块保护）；`bc5-rg` 使用 `rgbcx::encode_bc5_hq` + 保守双通道 `ert`（`0.5×` lambda 保全法线微斜率）；`bc4-r` 使用 `rgbcx::encode_bc4_hq` + `ert`；`r8` 提取精确 A 通道。
  - 每页尝试 Zstd 1.5.7 级别 `[9, 15, 19]`（`checksumFlag=1`, `contentSizeFlag=1`, `dictIDFlag=0`, `windowLog<=19`），不小于原长则保留 `raw`；经 `IsGeometryZstdFrame` 核验后原子落盘 `<sha256>.blob`。

### 3.3 Baked Fallback Page Table 与 NPOT Straddle Guard

- `table` (`rg32uint`) 每项 `entry.rg` 编码：
  - `entry.x` = 物理 `slot`（未就绪时为 `0xffffffffu`）。
  - `entry.y` = `(straddle << 31) | ((effectiveLevel & 0x7fu) << 24) | (generation & 0x00ffffffu)`。
- **不变量与正确性证明**：
  - 若页 `X` 自身已驻留：`table[X]` 写入 `(X.slot, (X.level << 24) | X.generation)`（`straddle = 0`）。
  - 若 `X` 未驻留，设 `e` (`X.level < e <= tailFirst`) 为包含至少一个已驻留父页的最细粗层：
    - 若 `X` 在层 `e` 仅与**唯一**父页 `A` 相交（对全部 POT 纹理及 `e == tailFirst` 恒成立）：`table[X]` 写入 `A` 的 `(slot, (e << 24) | gen)`（`straddle = 0`）。WGSL 一次 `textureLoad` 即得精确 `slot` 与 `effectiveLevel`，同时记录 `wanted(target_page)` 与 `used(used_page_at_effective_level)`。
    - 若 `X` 在层 `e` 横跨 `2..4` 个 NPOT 父页：`table[X]` 写入已驻留的共同保护尾 `(tail.slot, (tailFirst << 24) | tail.gen)` 并置位 `straddle = 1`（`0x80000000u`）。WGSL 仅在检测到 `straddle == 1` 时进入基于当前像素真实 `uv` 的粗层下探循环，直至命中第一个 `straddle == 0` 的祖先块（最坏在 `tailFirst` 终止），保证 NPOT `repeat/mirror/clamp` 边界零跨块采样错误。
- **CPU 增量传播与合批上传**：利用每源仅 ~5,461 条直接子边沿 `directChildren` BFS 下推（遇到自身已驻留节点立即剪枝），在 `tableShadow` 中计算变更并合并为按行连续的极少量 `copyBufferToTexture`（共享单个 staging buffer），配合 `command.onAborted` 保存旧值精确回滚。

### 3.4 运行时流送与着色优化

- **修复 `viewKey`**：从 `RendererCore.ts` 移除 `viewProjectionMatrix`，仅保留 `[view.id, scene.changeRevision, width, height, deviceEpoch]`。
- **高吞吐 `bc-page` 流送**：`VirtualTextureResidency` 移除 `ImageTextureTranscoder` 依赖；`pump()` 支持最多 `8` 路并行 `Batch`，每批聚合同一源最多 `16` 个 pending 页交 `CookedAssetPreparation.readImageItems` 做 HTTP Range 合并与多 Worker Zstd 解压；`encodeUploads()` 使用单枚聚合 staging buffer 直接 `copyBufferToTexture` 写入物理图集，每帧上限提升至 `min(64, floor(copies * 0.75))`（受物理 `copies <= 128` 与 `uploadBytes <= 4 MiB` 约束）。`VirtualTextureFeedback` 复用 3 枚持久 64B `header` buffer 消除每帧分配。
- **着色器与采样器优化**：
  - `virtual_texture.ts` 提供无状态的局部 `native_vt_coord`（`NativeVtCoord`）计算（实测对比 `var<private>` 坐标缓存，消除每线程 72B 私有寄存器压力后 `NativeSurface` GPU 均值从 `4.819 ms` 降至 `4.736 ms`，按 Cost Card 规则拒绝零收益高税缓存）；当 `fract(lambda) <= 0.001` 时跳过无效 `first + 1` 查找与采样；`anisotropy` 按采样器真实上限 `maxAniso`（Color `8.0`，Normal/ORM `1.0`）封顶，消除大角度高分叶请求过度偏向 mip 0。
  - `NativeMaterialBindings.ts` 按语义区分 Normal/ORM `maxAnisotropy: 1`；`WorldRayMaterial.ts` 同步对 `var<private>`（如 `native_vt_feedback_active`）做材质实例命名空间化。
  - `native_surface.ts` 与 `native_transparency.ts` 使用 `2×2` 帧旋转稀疏反馈（`((pixel.x ^ frame_index) & 1u) == 0u && ((pixel.y ^ (frame_index >> 1u)) & 1u) == 0u`），并将 `canEvict` 保护期延长至 `observedFrame - 6` 防止单像素目标在稀疏间隔期内误淘汰。

## 4. Cost Card

| 维度 | 旧实现（512 AVIF + Spark VT） | 新实现（RDO-BCn + Zstd + Baked Fallback） | 说明与边界 |
| --- | --- | --- | --- |
| 离线编码位置 | `avifenc` 512×512 cells + runtime Spark BC | `eengine-bc-encoder.exe` (`bc7e.ispc` + `rgbcx` + `ert` + `zstd`) | 仅 `mode: "virtual"`；`resident` 保持 `AVIF + Spark` |
| 单页传输大小 | 1–4 × 512×512 AVIF（~80–400 KB） | 1 × 144×144 `bc-page`（~3–16 KB） | 单页精确匹配物理页边界，无跨 cell 多重拉取 |
| Worker / 解码任务峰值 | `bytes*2 + decodedBytes*4`（~4–16 MB/页，ImageBitmap） | `bytes*2 + decodedBytes*2`（~50–70 KB/页，4 MiB 固定 WASM Zstd 堆） | 零 `ImageBitmap` / `VideoFrame` 分配 |
| GPU 上传与编码开销 | `copyExternalImageToTexture` + `assembly` + `Spark` compute（984 MB RGBA -> 8.7 MB BC） | 单次 staging `copyBufferToTexture`（`1:1` 20 KB/页，0 compute encode） | 消除每帧 100+ 次 GPU 临时纹理、compute pass 与 bindGroup 分配 |
| 近景着色 Lookup / Sample | 3×(2×MipWalk 循环 `textureLoad` + 2×Aniso8 `textureSampleGrad` + 2×`native_vt_record`) | 无私有寄存器 `native_vt_coord` + O(1) `textureLoad` + `frac<=0.001` 跳过 + Normal/ORM Aniso1 + 1/4 稀疏反馈 | NPOT 跨越 fallback 时退回安全有界循环 |
| 新增长期显存 | 物理图集 256 MiB + PageTable 8 MiB + Feedback 2.75 MiB | 同上，仅增加每槽 64B `header`（+192 B）与 CPU `tableShadow`（8 MiB） | 物理显存池上限与 ABI 不变 |
| 0 / 50 / 100% 收益结构 | 0%（远景无明显变化，但近景已高负载） | 0% 空像素跳过；50% 中景减半 lookup/反馈；100% 近景（mip 0）消除 mip-walk、50% 采样、75% 反馈与全部 GPU BC 转码 | 实际数值收益待 Island Tree 8K 实测确认 |

## 5. 验证证据要求

1. 单元测试：`image-texture-product`（`OEIM` v6 编码/解码与越界拒绝）、`image-texture-pages`、`image-texture-preparation`（`bc-page` 范围读取/取消/Hash 校验）、`virtual-texture-residency`（Baked Fallback POT/NPOT Straddle、增量传播、`onAborted` 回滚）、`foliage-coverage`、`asset-release-products`、`offline-cook-semantics`、`dungeon-frame-pacing`。
2. GPU Oracle：`image-texture-page-gpu`（离线 `eengine-bc-encoder.exe` 输出对比参考编码器及重叠边界一致性）、`image-texture-residency-gpu`、`image-texture-demand-gpu`（验证 Baked Fallback 与实际反馈收敛）、`image-data-decode-gpu`、`streaming-vt-feedback-gpu`、`transparency-fragment-feedback-gpu`。
3. 端到端实时基准：`http://localhost:5173/modules/virtual-texture/index.html`（Island Tree 8K，`vsm: false`, `ibl-updates: false`）对比优化前后远景/近景帧率、`NativeSurface` GPU Pass 耗时、运动流送收敛、HTTP 请求数/字节数与画面质量。
