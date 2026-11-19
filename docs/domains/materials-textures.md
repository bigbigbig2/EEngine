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
    - engine/src/gpu/ImageTextureTranscoder.ts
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

- **VT 8-Batch 跨源分片锁**：`VirtualTextureResidency.pump()` 在 `batches.size >= 8` 上限下强制不同 `(source, level)` 拆批，叠加 `AssetRelease` 4 并发与逐块 SHA-256，导致 Bistro 冷启动目标 Mip 收敛仍滞留在 36–37s（`ready P95 = 0`）。
- **残留旧材质 Store**：`GpuMaterialStore`（`GpuClosureMaterialAbi`/`GpuShadingMaterialAbi`）仍挂在 `GraphicsContext` 与 `GpuRenderWorld`，已列为 Phase 0 清理项。
