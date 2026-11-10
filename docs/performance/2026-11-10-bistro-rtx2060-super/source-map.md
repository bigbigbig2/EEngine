---
state: generated
---
# 证据代码位置

以下为最终工作区的真实一基行号。运行时文件与正式source-fingerprint逐项核对；离线分析/报告工具在采集结束后加入，另列SHA256，不改变已采样生产源码。

| 事实 | 当前代码 |
|---|---|
| 默认相机 | [examples/integrated/bistro-texture-compression/main.ts:993](../../../examples/integrated/bistro-texture-compression/main.ts#L993) |
| 正式诊断预算 | [examples/integrated/bistro-texture-compression/main.ts:765](../../../examples/integrated/bistro-texture-compression/main.ts#L765) |
| 最终释放时点 | [examples/integrated/bistro-texture-compression/main.ts:1028](../../../examples/integrated/bistro-texture-compression/main.ts#L1028) |
| CPU/GPU接线 | [engine/src/render/pipeline/RendererCore.ts:3842](../../../engine/src/render/pipeline/RendererCore.ts#L3842) |
| 反馈Job身份 | [engine/src/render/pipeline/RendererCore.ts:3909](../../../engine/src/render/pipeline/RendererCore.ts#L3909) |
| Frame Admission | [engine/src/render/FrameCoordinator.ts:21](../../../engine/src/render/FrameCoordinator.ts#L21) |
| 唯一提交和Scope | [engine/src/framegraph/GPUCommandContext.ts:473](../../../engine/src/framegraph/GPUCommandContext.ts#L473) |
| GPU命令Markers | [engine/src/devtools/GpuTimingRuntime.ts:59](../../../engine/src/devtools/GpuTimingRuntime.ts#L59) |
| GPU区间Union | [engine/src/devtools/FrameQueries.ts:77](../../../engine/src/devtools/FrameQueries.ts#L77) |
| 辅助目录边界 | [engine/src/devtools/DevToolsRuntime.ts:802](../../../engine/src/devtools/DevToolsRuntime.ts#L802) |
| 目录序列化开销 | [engine/src/devtools/DevToolsRuntime.ts:1358](../../../engine/src/devtools/DevToolsRuntime.ts#L1358) |
| 独立时钟Trace | [engine/src/devtools/TraceExport.ts:23](../../../engine/src/devtools/TraceExport.ts#L23) |
| Geometry容量与控制头 | [engine/src/gpu/ViewGeometryAbi.ts:20](../../../engine/src/gpu/ViewGeometryAbi.ts#L20) |
| Main/LightView批次 | [engine/src/render/ViewGeometryExecution.ts:1004](../../../engine/src/render/ViewGeometryExecution.ts#L1004) |
| VSM固定Chunk | [engine/src/render/vsm/VsmGeometryRaster.ts:322](../../../engine/src/render/vsm/VsmGeometryRaster.ts#L322) |
| Surface稳定准备 | [engine/src/render/surface/NativeSurface.ts:389](../../../engine/src/render/surface/NativeSurface.ts#L389) |
| Surface身份判据 | [engine/src/render/surface/NativeSurface.ts:411](../../../engine/src/render/surface/NativeSurface.ts#L411) |
| 已有TileBroadcast | [engine/src/shaders/native_surface.ts:646](../../../engine/src/shaders/native_surface.ts#L646) |
| Geometry恢复 | [engine/src/shaders/native_surface.ts:853](../../../engine/src/shaders/native_surface.ts#L853) |
| IBL与Coat分支 | [engine/src/shaders/native_surface.ts:387](../../../engine/src/shaders/native_surface.ts#L387) |
| GeometryCorner读取 | [engine/src/shaders/surface_geometry_completion.ts:34](../../../engine/src/shaders/surface_geometry_completion.ts#L34) |
| G5属性布局 | [engine/src/shaders/resident_geometry.ts:17](../../../engine/src/shaders/resident_geometry.ts#L17) |
| 环境显式Load | [engine/src/shaders/native_environment_sample.ts:19](../../../engine/src/shaders/native_environment_sample.ts#L19) |
| VSM过滤内核 | [engine/src/shaders/vsm_sampling.ts:291](../../../engine/src/shaders/vsm_sampling.ts#L291) |
| 软件域过滤 | [engine/src/shaders/image_texture_sampling.ts:37](../../../engine/src/shaders/image_texture_sampling.ts#L37) |
| 纹理域布局 | [engine/src/gpu/ImageTextureLayout.ts:55](../../../engine/src/gpu/ImageTextureLayout.ts#L55) |
| AO Fast Profile | [engine/src/render/ao/AmbientOcclusionSettings.ts:32](../../../engine/src/render/ao/AmbientOcclusionSettings.ts#L32) |
| SSSR内存 | [engine/src/render/reflections/SssrAbi.ts:65](../../../engine/src/render/reflections/SssrAbi.ts#L65) |
| SSSR生产编码 | [engine/src/render/reflections/SssrRuntime.ts:879](../../../engine/src/render/reflections/SssrRuntime.ts#L879) |
| Temporal物理字节 | [engine/src/gpu/FinalPixelAbi.ts:20](../../../engine/src/gpu/FinalPixelAbi.ts#L20) |
| VT稳定准备 | [engine/src/gpu/VirtualTextureResidency.ts:465](../../../engine/src/gpu/VirtualTextureResidency.ts#L465) |
| Geometry稳定反馈 | [engine/src/gpu/GeometryPageStreamingRuntime.ts:957](../../../engine/src/gpu/GeometryPageStreamingRuntime.ts#L957) |
| 统一Counter描述 | [engine/src/devtools/SurfaceAuditMetrics.ts:5](../../../engine/src/devtools/SurfaceAuditMetrics.ts#L5) |
| 本轮采集 | [validation/tools/run-bistro-audit.mjs:191](../../../validation/tools/run-bistro-audit.mjs#L191) |
| 独立诊断shader | [validation/labs/bistro-cost-map/surface-audit.mjs:15](../../../validation/labs/bistro-cost-map/surface-audit.mjs#L15) |
| 离线分析 | [validation/labs/bistro-cost-map/analyze-audit.mjs:43](../../../validation/labs/bistro-cost-map/analyze-audit.mjs#L43) |
