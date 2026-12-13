---
id: domains/materials-textures
state: current
verifies:
  files:
    - engine/src/material/AppearanceGraphCompiler.ts
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuNativeMaterialPublication.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/assets/ImageTextureSource.ts
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/src/gpu/ImageTextureTranscoder.ts
    - engine/src/shaders/gpu_bc_encoder/directxtex_bc7.ts
    - engine/src/shaders/gpu_bc_encoder/betsy_bc4_bc5.ts
---

# Materials & Textures

## 当前生产 Owner 与入口

| Owner | 核心源码入口 | 当前职责与直接消费者 |
| :--- | :--- | :--- |
| **Appearance Graph & Canonical Material** | `AppearanceGraphCompiler.ts`、`CanonicalMaterial.ts`、`StandardMaterial.ts` | 将材质图编译为不可变依赖图；仅 `masked` 材质的真实 alpha 依赖叶子请求精确 R8 覆盖，常规材质移除常量通道。 |
| **GpuNativeMaterialScene** | `GpuNativeMaterialScene.ts`、`GpuNativeMaterialPublication.ts`、`NativeMaterialBindings.ts`、`AppearanceProgramRegistry.ts` | 生成 Native Material Program 与不可变 GPU 发布；缓存 `usesVirtualTextures` 与不可变描述符 canonical key，独立维护主着色、coverage（Visibility/VSM）与 GI 轻量材质租约。 |
| **ImageTexture & Transcoder** | `ImageTextureSource.ts`、`ImageTextureProduct.ts`、`ImageTextureTranscoder.ts` | 统一普通与 VT 纹理目录（Schema 5/6）；AVIF/Zstd/R8 载荷在 Worker 解码后按设备能力 GPU 转码为 BC7/BC5/BC4/R8（Spark evaluation kernel 不随公开 dist 分发）。 |
| **TextureResidency** | `TextureResidency.ts` | 管理普通 `texture_2d_array` 物理 Bank、neutral 层、refcount 与 fence 退休；提供 `image_texture_sampling.ts` 内部双线性快路径与逻辑域边界保护。 |
| **VirtualTextureResidency（V6 M2/M4）** | `VirtualTextureResidency.ts`、`VirtualTextureFeedback.ts`、`VirtualTextureAbi.ts` | 唯一拥有 VT 页表（4-word 紧凑元数据）、format atlas、保护尾页、稳态单原子反馈与淘汰/救援；M4 合并同发布批同行连续段 atlas copy。 |

## 已知缺口与待处理项

- **VT 流送收敛与 V2 单核超压缩转码落位**：`VirtualTextureResidency.pump()` 在 `batches.size >= 24` 时停止新批次，且 `:1173-1181` 现役 `AVIF -> DirectXTex Try137` 因单批 24 页耗时 `3.04 ms` 被迫在稳态限流为 2 页/3 帧（冷启动 64 页突发尖刺），同时 `VirtualTextureAbi.ts:48-61` 将 `4 GiB` 卡误判为 `desktopProfile`（总上限 `520 MiB`）。按[终局架构 V2 §8.2.4](../design/eengine-endgame-architecture-v2.md#4-rdo-双门禁自适应-tv-microntc--u16-guided-bc7-单核直出虚拟纹理流送g6a-零重烘止血--g6b-随-v5-重烘投产)与[重构计划 V2](../design/eengine-endgame-refactoring-plan-v2.md#1-当前状态与执行顺序)在 **Card G（子项 6）** 分两步收口：**`G.6a`** 先行零重烘矫正 `4 GiB` 显存分级（优先保住 `128–144 MiB` 物理池防 `-1.58` MIP 抖动，主砍 `smallPromotionBudgetBytes` 至 `<= 32–48 MiB`）并将 VT 突发转码并入静默基线边际预算 $\Delta T_{\text{budget}}$；**`G.6b`** 随 `Uber-VT-Pure` 与 V5 统一重烘落地 RDO 双门禁 `TV-MicroNTC + u16 Guided-BC7 + Inline Betsy-BC5` 单核直出与材质独占 8 通道 `SharedTableGroup` 成组驻留（暂存 `72 → <= 2 MiB`，1650 Ti 24 页 `<= 0.25 ms`，`exact-r` 精确 Alpha 覆盖强制无损直通）。结合[资产入口](virtual-assets.md)核实父页保活与换代峰值。
- **残留旧材质 Store**：`GpuMaterialStore`（`GpuClosureMaterialAbi`/`GpuShadingMaterialAbi`）仍挂在 `GraphicsContext` 与 `GpuRenderWorld`，已列为 Phase 0 清理项。
