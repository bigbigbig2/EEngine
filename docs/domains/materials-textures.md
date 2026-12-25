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
| **图像转码** | `ImageTextureTranscoder.ts`、`MicroNtcGuidedBc.ts` | 按具体资产的入口、块格式、精度和 subgroup 能力选核；代码存在不证明某场景实际触发。 |
| **TextureResidency & Mipmap** | `TextureResidency.ts`、`MipmapGenerator.ts` | 管理普通 `texture_2d_array` 物理 Bank、neutral 层、refcount 与 fence 退休；提供 `image_texture_sampling.ts` 双线性快路径与逻辑域边界保护。 |
| **VT 驻留** | `VirtualTextureResidency.ts`、`VirtualTextureAbi.ts` | format atlas、保护尾页、反馈与淘汰；当前按 binding limit 与宿主额度选多个固定值，不是物理容量探测。 |

## 证据边界

- `GpuNativeMaterialScene.ts:1515` 已有组合 VT profile 和 bank 上限。按实际生成的 program、首个非空消费和重放记录判断编译压力。
- 发布者、材质身份、混合 tile 和位域的核对见[旧架构证据](../history/core-reset-2026-12-25/universal-rendering-before-reset.md) §2.3、§8.4。
