# EEngine 当前架构

此页仅记录现役生产职责及已知边界。下一轮完整目标架构由用户审定后更新。这里不派发任务、不规定算法、不签发产品。

## 生产结构

Scene/资产 → GPU 驻留与发布 → Geometry/Visibility → Surface/Light → Transport → Temporal/Presentation。

- ScenePublication、GpuScene、VirtualGeometry/Texture Residency、Native 材质场：真实几何、材质、实例、光源及资源事实。
- ViewGeometryExecution、Visibility Buffer、NativeSurface：GPU-driven 虚拟几何、Meshlet/LOD/HZB、真实主表面。
- LightDatabase、LocalLightWork、CSM/LocalVSM：直接光源和可见性。
- WorldSceneQuery、CWBVH-8、Native hit material：软件精确世界几何和材质查询。
- GiRenderer：现役 WRF 体素面辐射场及 ScreenProbeGi；HybridReflectionsRuntime、SolidGlassRefractionPass、Fog/Transparency 为各光学消费者。
- FrameProgram/Lowering、FrameGraph、GPUCommandContext：依赖、编排、资源生命周期；NativeTaa/Radiometry/Presentation 为最终重建与显示。

## 当前边界

现役 WRF 不能完整表达真实离屏表面、材质、方向性辐射和完整几何可见性；未命中不必然等于逃逸天空。部分反射、实体玻璃及介质路径仍存在不完整物理支持。整流量/缓存或局部正确性不等于全产品质量与性能。未来允许整体替换这些职责，避免叠加旧新链。

既有有效几何、资产、材质、光源与基础设施应独立审判；实际物理贡献优先于历史模块或算法。唯一目标见 [PRODUCT](PRODUCT.md)。稳定 ABI 和平台规则见 [技术规范](specs/README.md)、[WEBGPU](WEBGPU.md)。
