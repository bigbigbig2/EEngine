---
id: porting/shading
state: current
verifies:
  files:
    - engine/src/shaders/environment_brdf.ts
    - engine/src/shaders/native/native_environment_brdf.ts
    - engine/src/shaders/specular_ambient_occlusion.ts
    - engine/src/shaders/lighting_brdf.ts
    - engine/src/shaders/winner_interpolation.ts
---

# Shading 基础数学来源账本

本页记录 `engine/src/shaders/` 中基础 PBR、IBL、Specular AO 与可见性插值所遵循的数学来源与许可依据。渲染管线与各效果的完整来源见 [Renderer 来源账本](renderer.md)；早期已退休路径（Surface V1、Sparse Shading Bin V1、CSM、MBOIT）的完整历史记录可追溯 `git show 6c526446:docs/porting/shading.md`。

| 机制 | 上游来源 / Revision / License | 源参考位置 | 本地 Owner 与说明 |
| :--- | :--- | :--- | :--- |
| **PBR BRDF & IBL Split-Sum** | [google/filament](https://github.com/google/filament) `bdd01e82539938db70c60259e4e6c17bc2bdaba4` (`Apache-2.0`)；Khronos glTF Sample Renderer `863b981fb755359063e370ff7b6e956bda0716e2` (`Apache-2.0`) | `surface_brdf.fs`、`surface_shading_lit.fs`、`CubemapIBL.cpp`、`ibl.glsl`、`brdf.glsl` | `lighting_brdf.ts`、`environment_brdf.ts`、`native_environment_brdf.ts`（EEngine 独立 WGSL 实现：单散射 GGX、clearcoat Schlick Fresnel、octahedral IBL 采样） |
| **Directional Specular AO (GTSO)** | Google Filament `d45158c6f175726a33b1236858fa3948c5d8dbb5` (`Apache-2.0`) | `shaders/src/surface_ambient_occlusion.fs`（spherical-cap / cone intersection） | `specular_ambient_occlusion.ts`（追溯移植，与 Lagarde 标量路径并存，供 `NativeSurface` 与 SSSR 消费） |
| **Visibility 重建与透视正确导数** | Filmic Worlds *Visibility Buffer Rendering with Material Graphs*；The Forge `9d43e69141a9cd0ce2ce2d2db5122234d3a2d5b5` (`Apache-2.0`)；Bevy `96e3bcfd87f4cb6372dd9da8b5318f3e64899a01` (`MIT OR Apache-2.0`) | `vb_shading_utilities.h.fsl`、`visibility_buffer_resolve.wesl` | `winner_interpolation.ts`、`native_surface_frontend.ts`（算法不变量参考，EEngine 独立 WGSL 实现） |
| **glTF 2.0 材质与独立 AO 语义** | Khronos glTF 2.0 规范 | `occlusionTexture` / `KHR_texture_transform` | `loaders/gltf/gltfMaterials.ts`、`CanonicalMaterial.ts`（规范语义遵循，不复制第三方 loader 代码） |
| **双面植被次表面散射（直光 + IBL）** | [google/filament](https://github.com/google/filament/tree/41f996de8fcc2d6b60b73159aa1bc44a05a40700) `41f996de8fcc2d6b60b73159aa1bc44a05a40700` (`Apache-2.0`) | `shaders/src/surface_shading_model_subsurface.fs::surfaceShading`、`shaders/src/surface_light_indirect.fs::evaluateSubsurfaceIBL` | **已采用（M1）**（许可随包 `engine/src/render/assets/foliage/Filament-LICENSE.txt`）：球面高斯 `exp2` 前向散射、厚度调制背散射、基于独立 `visibility` 的着色半影（`apply_direct_physical_visible`）与间接光次表面穿透，落点 `lighting_brdf.ts` / `native_surface_lighting.ts` / `native_surface.ts` |
