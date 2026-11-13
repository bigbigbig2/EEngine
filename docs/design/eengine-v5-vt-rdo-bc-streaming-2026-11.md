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
    - engine/src/assets/codec/ImageTextureDelivery.ts
    - engine/tools/compile-asset-release.mjs
    - engine/tools/repack-asset-release.mjs
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/VirtualTexturePrediction.ts
    - engine/src/shaders/native_material.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_transparency.ts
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

### 2026-11-13 调度闭包优化（用户授权按顺序实施）

第一批在既有 CPU preparation / VT owner 内完成：按同 mip/源的物理 locator 顺序合批，发布 affinity 改为 mip/y/x；BC 页独立交付独占 lease，传输批次不再阻止已完成页上传；HTTP credit 只覆盖取数，仍使用原四个解码 Worker，编码/ready 字节继续由原 credit 计费。图像邻域的原子数组读取合同保留，VT BC 页消费改为逐页 ready/failed 回执；已经交付的页不会因无关页失败而被再次关闭。abort/退休仍检查 source/view/slot identity，上传、页表和提交事务不变。

新增长期 CPU 数据为每个 image item 的 4 B 物理顺序索引（本地三张 8K 合计约 64 KiB），计入已有 32 MiB source/index 元数据额度；一次注册期 locator 排序代替逐帧解析 offset。每页多一次就绪通知，减少整批屏障；无新增 GPU bytes、shader ALU、samples、atomics、dispatch、pipeline 或 submit。网络并发仍默认 6、上限 8，最多 4 Worker，8×16 页 VT 在途配额、16 MiB staging、64 MiB ready/16 MiB encoded 上界保留。编码缓冲提前取得但仍计费，不能在队列中无界积压。

收益边界：候选完全离散或各页同步完成时收益为零；部分连续/部分早到时减少部分 HTTP 与等待；密集连续候选/明显慢尾时收益最大。实际包完整 mip0 的离线范围合并机会为 Color 4096→505、Normal 4096→509、ORM 4096→258，实际运行不是该倍数承诺。此前逐页 Worker 返回后等待交付 P95 169 ms；收益验收用同轨迹 ranges、就绪→上传、缺页收敛和实际 GPU 成本，保留失败/取消/退休检查。

来源：Intel `714e144df957336fa36022acabaa19e826f9850c`（MIT）`TileUpdateManagerBase::ProcessFeedbackThread` / `FileStreamerDS` 的取数与驻留分阶段作为参考；沿用既有 loading/ref/rescue 生命周期。HTTP 合批、独占 lease 逐页移交与 credit 接线是本地实现，不宣称移植 DirectStorage、独立 copy queue 或硬件 sampler feedback。第二批诊断对照、差分调度和第三批有界预取按实际闭包顺序继续，不能把未验证候选记录为收益。

第二批需求差分：保留 GPU wanted/used 的完整去重语义，CPU 只对 wanted 集合的增删更新同源全部祖先引用；未变 primary 反馈仍更新 used、反馈年龄、诊断和可淘汰页的推进，但不重建全量 ref Map / admission 排序。query 公平性继续按原观察调用轮换。每页两个通道 frame stamp 与两通道 wanted Set 的保守额外额度为 96 B/page，计入 VT 既有 128 MiB CPU 元数据上限；不新增 GPU 产品或采样工作。0% 变化时减少全部祖先闭包/admission 重建，50% 变化时只差分闭包但仍完整重排 admission，100% 变化时接近原工作并增加 stamp/Set 检查；以 CPU profile 和实际路径数据确认 break-even，不宣称总 FPS 必然提升。view/reset/query 最后使用者释放/源退休必须同时清理 stamp、集合和对应 channel 引用。

primary 的 stamp 使用四个 Renderer frame 的窗口，恰好覆盖现有 2×2 反馈轮换；不把单相位遗漏当作需求消失。query 没有该稀疏轮换，继续一帧集合语义。窗口内旧需求最多保留三帧，仍受原物理池/admission 额度约束；极快运动可能多保留短暂旧页，这是减少相位抖动的有界取舍，不增加物理池。缺页诊断仍显示最新真实 GPU 观察，不能把四帧并集说成当前帧的精确可见页。

反馈回读在 `GPUCommandContext.onFinished`（实际 submit 后）直接发起 `mapAsync`，由 WebGPU 等待该 readback buffer 的 GPU 使用；不再先串联 queue-wide `gpuDone`。三槽占用保持到 map→parse→unmap 完成，overflow 原 bitset 回收、abort 与 device-loss 处理保留；无新资源、提交或 shader 工作。收益可能仅是少一次宿主异步往返，取决于实现，必须实测反馈年龄；不能承诺提前完成整条 GPU 命令。真实 GPU oracle 用延迟 map 回执保持满环，仍检查 freshness/gap/overflow/回收，不用假 queue fence 混淆 readback 寿命。

| 维度 | 旧实现（512 AVIF + Spark VT） | 新实现（RDO-BCn + Zstd + Baked Fallback） | 说明与边界 |
| --- | --- | --- | --- |
| 离线编码位置 | `avifenc` 512×512 cells + runtime Spark BC | `eengine-bc-encoder.exe` (`bc7e.ispc` + `rgbcx` + `ert` + `zstd`) | 仅 `mode: "virtual"`；`resident` 保持 `AVIF + Spark` |
| 单页传输大小 | 1–4 × 512×512 AVIF（~80–400 KB） | 1 × 144×144 `bc-page`（~3–16 KB） | 单页精确匹配物理页边界，无跨 cell 多重拉取 |
| Worker / 解码任务峰值 | `bytes*2 + decodedBytes*4`（~4–16 MB/页，ImageBitmap） | `bytes*2 + decodedBytes*2`（~50–70 KB/页，4 MiB 固定 WASM Zstd 堆） | 零 `ImageBitmap` / `VideoFrame` 分配 |
| GPU 上传与编码开销 | `copyExternalImageToTexture` + `assembly` + `Spark` compute（984 MB RGBA -> 8.7 MB BC） | 单次 staging `copyBufferToTexture`（`1:1` 20 KB/页，0 compute encode） | 消除每帧 100+ 次 GPU 临时纹理、compute pass 与 bindGroup 分配 |
| 近景着色 Lookup / Sample | 3×(2×MipWalk 循环 `textureLoad` + 2×Aniso8 `textureSampleGrad` + 2×`native_vt_record`) | 无私有寄存器 `native_vt_coord` + O(1) `textureLoad` + `frac<=0.001` 跳过 + Normal/ORM Aniso1 + 1/4 稀疏反馈 | NPOT 跨越 fallback 时退回安全有界循环 |
| 新增长期显存 | 物理图集 256 MiB + PageTable 8 MiB + Feedback 2.75 MiB | 同上，仅增加每槽 64B `header`（+192 B）与 CPU `tableShadow`（8 MiB） | 物理显存池上限与 ABI 不变 |
| 0 / 50 / 100% 收益结构 | 0%（远景无明显变化，但近景已高负载） | 0% 空像素跳过；50% 中景减半 lookup/反馈；100% 近景（mip 0）消除 mip-walk、50% 采样、75% 反馈与全部 GPU BC 转码 | 实际数值收益待 Island Tree 8K 实测确认 |

### 2026-11-13 后续批次 Cost Card 与适用边界

- **完整增量引用及宽裕容量接纳**：增删 wanted 时直接维护合并引用和 desired；不再在每个变化反馈中重新合并两通道 Map。所有需求及已派发页可放入现有物理池时直接接纳，只有真实超额才走原 query/primary 配额与排序。0%/50%/100% 变化分别为已有稳定路径、减少全量合并及排序、减少排序但仍需全部变化闭包；不增加 GPU 工作或资源。
- **屏幕重要性**：保留 wanted/used 全覆盖，显式 screenPriority=true 时新增中心半宽/半高矩形的重要性 bitset，不把祖先 refs 当像素数，也不声称精确覆盖次数。compute mailbox 的 key 区分普通/中心命中，中心命中经 workgroup 去重后最多增加一个全局 bit promotion，fragment 做同一 promotion。先保留物理合批，再在同 mip 的整批间按中心页数排序，上传仍按页优先中心。最大域三槽增加 786240 B（重要性 GPU bitset 与 recovery readback），没有新增 binding/dispatch/submit。默认 false 不分配该 bitset/recovery 产品，也不生成屏幕中心计算。收益只可能在有限 IO/上传竞争时出现；当前绕行未证明清晰度收益，默认关闭。
- **按活跃域传输**：保持固定槽与完整身份上界，不新增资源增长 epoch。默认每帧仅 clear wanted/used/union 三份 bitset 的活跃前缀，queue copy 为 min(pages,65536) 项；overflow 按原 slot.pages 回读 wanted/used 前缀。启用 screenPriority 才 clear/copy importance。16,386 页时默认 6156 B bit clear + 65544 B queue copy，原 655424 B clear + 262144 B queue copy；默认最大域为 393216 B clear + 262144 B copy。移除 queue 无效清零，不缩小反馈覆盖，不增加默认 GPU 内存。
- **局部 footprint 共享**：不可变 bound program 按相同 UV ref、offset/scale/rotation、宽高、地址模式和 C/X/Y 查询数分组。分组拓扑进入 program key，各实例组内相等但数值可不同。只生成 evaluator 局部 let，复用 address/gradient/squared-footprint，不用长寿命 private cache；aniso、lambda、lookup、双 mip、各图 used/反馈独立保留。0% 相同则无共享，50% 节省部分 coord ALU，三图同坐标最多删两份 coord；无新增 GPU bytes/采样/原子/dispatch。当前不同过滤 profile 不满足显式 residency stack，不省略跨图反馈。
- **有界 UV 运动预取**：仅外推已有反馈区域的连续 UV 平移，不假定任意网格具有世界坐标到 UV 映射。至少两次、每次隔四 Renderer 帧的同向移动才生效；反向、UV 跳变、长间隔或静止清零信心。horizon 不超过 200 ms、区域不超过一页邻域；候选 32 页、在途一批最多 8 页/256 KiB encoded、未用预取最多 32 页。只用空闲 slot，不为预取驱逐、扩容或独立 submit；原 preparation priority=2，实际需求 priority=1。新需求取消无关预取；已 ready/resident 的命中保留，尚未交付的晚预取重新以真实需求优先级排队，旧回执关闭，避免 priority=2 饥饿。0% 命中是纯附加 bounded work，50%/100% 仍须对照带宽与 CPU 税；记录 issued/useful/late/unused/bytes。默认 prefetch=false，当前绕行命中不足以支撑默认启用。

新增重要性 stamp 和可选预测元数据按额外 32 B/page、128 B/mip 保守计费，仍在 128 MiB CPU 元数据准入内；两通道 wanted 优化相对最初版本的总额外页预算现为 128 B/page。预测 Map 按当前活跃 source/mip 清理，source remove/view reset/destroy 清理，候选与未用预取 Set 各受 32 页上限约束。flag 关闭时不扫描预测区域或处理空预取命中集合。

预取另有每 owner 的 encoded byte/page token bucket：容量 256 KiB / 32 页，补充速率 256 KiB/s / 32 页/s，取消的尝试也扣费。因此任意一秒的保守上界为 burst + rate，即 512 KiB / 64 页计划负载（HTTP 还受原最多 12.5% Range 多读上界约束），不能用快速取消绕过长期流量额度。此限额不影响真实 wanted 的原 IO、解码与上传额度。

这里的反馈活跃前缀指当前 snapshot 的身份域上界，包含分配器空洞和未主动收缩的退休高水位；不声称物理 GPU buffer 已按 live page 数缩容。保持固定槽避免新增绑定与资源 epoch，原百万页完整容量仍保留。

屏幕优先参考 bgfx eebf5686（BSD-2-Clause）PageCount::compareTo 的 coarse→importance 语义，这里是中心近似，非像素计数的忠实移植。footprint 的尺寸/address/gradient 数学继续沿用既有 LibVT/Wicked profile；分组、活跃域传输和 UV 预测为本地集成。具体效果及未启用候选以执行记录为准。

## 5. 验证证据要求

1. 单元测试：`image-texture-product`（`OEIM` v6 编码/解码与越界拒绝）、`image-texture-pages`、`image-texture-preparation`（`bc-page` 范围读取/取消/Hash 校验）、`virtual-texture-residency`（Baked Fallback POT/NPOT Straddle、增量传播、`onAborted` 回滚）、`foliage-coverage`、`asset-release-products`、`offline-cook-semantics`、`dungeon-frame-pacing`。
2. GPU Oracle：`image-texture-page-gpu`（离线 `eengine-bc-encoder.exe` 输出对比参考编码器及重叠边界一致性）、`image-texture-residency-gpu`、`image-texture-demand-gpu`（验证 Baked Fallback 与实际反馈收敛）、`image-data-decode-gpu`、`streaming-vt-feedback-gpu`、`transparency-fragment-feedback-gpu`。
3. 端到端实时基准：`http://localhost:5173/modules/virtual-texture/index.html`（Island Tree 8K，`vsm: false`, `ibl-updates: false`）对比优化前后远景/近景帧率、`NativeSurface` GPU Pass 耗时、运动流送收敛、HTTP 请求数/字节数与画面质量。
