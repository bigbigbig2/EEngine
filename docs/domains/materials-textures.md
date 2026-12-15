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
    - engine/src/gpu/MipmapGenerator.ts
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
| **GpuNativeMaterialScene** | `GpuNativeMaterialScene.ts`、`GpuNativeMaterialPublication.ts`、`NativeMaterialBindings.ts`、`AppearanceProgramRegistry.ts` | 生成 Native Material Program 与不可变 GPU 发布；支持 `Uber-VT-Pure` 归并，独立维护主着色、coverage（Visibility/VSM）与 GI 轻量材质租约。原残留 `GpuMaterialStore` 已彻底移除。 |
| **ImageTexture & Transcoder** | `ImageTextureSource.ts`、`ImageTextureProduct.ts`、`ImageTextureTranscoder.ts` | 统一普通与 VT 纹理目录；现役生产流送走 Worker 解码 AVIF/Zstd/R8 后 GPU 转码 BC7/BC5/BC4/R8（DirectXTex / Betsy）；`MicroNtcGuidedBc` / `FusedMicroNtcGuidedBc` 仅含内核代码尚未生产接线。 |
| **TextureResidency & Mipmap** | `TextureResidency.ts`、`MipmapGenerator.ts` | 管理普通 `texture_2d_array` 物理 Bank、neutral 层、refcount 与 fence 退休；提供 `image_texture_sampling.ts` 双线性快路径与逻辑域边界保护。 |
| **VirtualTextureResidency** | `VirtualTextureResidency.ts`、`VirtualTextureFeedback.ts`、`VirtualTextureAbi.ts` | 唯一拥有 VT 页表、format atlas、保护尾页、通用 2-PSO `1/8 HW VT Feedback` 与淘汰/救援；已按 4 GiB / 桌面显存分档并接入静默 EMA 边际预算。 |

## 当前源码真实缺口（均归 [M1](../modules/M1-surface-geometry-vt.md)）

- **`MicroNtcGuidedBc` / `FusedMicroNtcGuidedBc` 双端 0% 接入**：`ImageTextureTranscoder.ts:1386, 1472` 全仓 0 调用者；`VirtualTextureResidency.ts:1269` 硬编码 `singleKernelNtc: false`；离线 Cooker 无真实 TV-MicroNTC 训练器与 RDO 双门禁。
- **混合贴图材质掉出 `Uber-VT-Pure`**：`GpuNativeMaterialScene.ts:1243-1258` 要求纯 VT 或纯常驻，同时含 `>1K` VT 与 `<=1K` 提升常驻贴图的真实材质退回独立材质 PSO，叠加未全面推广的单模块 `override` 导致 Bistro 冷启动 PSO 仍为 `20.15 s`。
- **sRGB 非线性 Mipmap 暗化与金属 `KHR_materials_specular` 错用**：`MipmapGenerator.ts:70-93` 在 sRGB 编码空间直接平均 mip；`KHR_materials_specular` 误作用于 `metallic > 0` 金属。
