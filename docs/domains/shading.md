---
id: domains/shading
state: current
verifies:
  files:
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/deferred_surface_read.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/ao/ContactAoPass.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按执行顺序）

| 阶段 / Owner | 核心源码入口 | 当前实现事实 |
| :--- | :--- | :--- |
| **Opaque Directional（V6 M2）** | `OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts` | 全率单写 `rgba16float`（RGB 太阳+云辐照，A VSM 可见度）；`8×8` 平面广播、`Unlit` 零绑定早退、近景 5→9 / 远景 4-tap VSM 快路径。 |
| **Local Lights** | `LocalLightWorkGenerator.ts`、`native_local_lighting.ts` | 消费 Scene `LightDatabase` 与最终 Visibility/Depth，生产稀疏 cluster 索引（溢出回退完整同数学求值）。 |
| **XeGTAO（V6 M5）** | `engine/src/render/ao/*`、`xegtao_*.ts` | 固定率管线（`Performance` 8-tap / `Fast` 12-tap / `Directional` 18-tap Bent / `Reference`），独立低率时域稳定 + 表面感知全率 Resolve。 |
| **生产 GI** | `engine/src/render/gi/GiRenderer.ts`、`GiWorldSdf`、`GiSurfaceCache`、`shaders/gi/gi_{world_sdf,world_trace,surface_cache}.ts` | **G1 已结项，待 G2 上屏。** B1 旧体积场已删除；World 稀疏 SDF 与表面辐亮度缓存已通过 1650 Ti 全套硬门，View 端在 G2 落地前输出中性产品（等同 IBL）。见[设计](../design/eengine-gi-surface-cache-2026-11.md)、[工作线](../history/workstreams/gi.md)与[实测](../performance/gi.md)。 |
| **NativeSurface（V6 M2）** | `NativeSurface.ts`、`NativeExecutionTiles.ts`、`shaders/native/native_surface.ts` | 按 `(Program, BindingSet)` 分桶间接执行；支持编译期切线/清漆 DCE、`wg_cache_cluster` LDS 缓存广播、VT 分层单 Mip IGN 采样；输出预曝光 Rec.2020 HDR、`rg32uint` TemporalSeed 与稀疏 SSSR 接收面。 |
| **SSSR（V6 M5）** | `SssrRuntime.ts`、`sssr_*.ts` | Base/Coat 独立历史与能量替换；V6 M5 新增空工作闸门与 `quarter-rate` 档。 |
| **透明、统一雾与环境合成** | `NativeTransparency.ts`、`FogView.ts`、`LightShaftsPass.ts`、`EnvironmentResolvePass.ts` | 四近层 + 加权尾 WBOIT；W2 三段统一雾（`0.5–300 m` 时域 3D Froxel + `> 300 m` 双层解析高度雾 + 可选 `1/4` Res 远景太阳光束，已退役 `WeatherEndpoints`/`CloudDemand`）；`EnvironmentResolvePass` 统一输出 FinalHDR 与时域遮罩。 |
| **体积云视图（`CloudView`）** | `CloudView.ts`、`CloudTemporal.ts`、`PhysicalWeather.ts`、`shaders/clouds.ts` | 引擎默认（2026-11-24）1/2 内部分辨率网格 + 4×4 交错、march jitter 开、Catmull-Rom 合成；1/4 网格只允许 smooth（sharp 被夹到 2×2 texel 会出 4×4 像素阶梯）。全分辨率网格必须配 8×8 交错（2×2 时积分约 15.7 ms）。已知缺口：相机运动时细节约减半。数字见[性能基线](../performance/README.md)「体积云视图网格与时域」。 |

## 现役 GI（过渡）

- **公开设置**：`globalIllumination: { enabled, profile: "performance" | "quality", contactOcclusion }`（`GlobalIlluminationSettings.ts`，默认关闭）。新路线沿用这组设置不变。
- **Owner 链**：`RendererCore` → `GiRenderer`（每个 World 一个；本帧第一个 View 驱动 World）→ `GiSceneLease`（几何租约）+ `GiWorldSdf`（两级环形稀疏 SDF）+ `GiSurfaceCache`（世界表面辐亮度缓存，每 serial 一次）→ View 端暂输出中性产品（G2 将接入屏幕 probe 并替换 `NativeSurface` 绑定 17/18/19）。
- **已随 G1 删除**：`GiWorldField`、`gi_world_field`、`gi_clearance`、`GiProbePublication`、`GiViewGather`、`gi_view_gather`、空区证书与 `emissionBounds` GPU 表。**已保留复用**：`GiSceneLease`、`GiSceneQuery`、`GiSceneMaterials`、资产 SDF 读取、`gi_view_receiver`、`GiGpuOwner`、生命周期逻辑。逐项清单见设计 §2.3。
- **已知缺陷（不再修复，由新路线解决）**：漏光、近级场接近 0、置信度语义混乱、天空可见度恒为 1、性能超预算。归因见[旧工作线](../history/workstreams/gi-b0-b1.md)。
- **内容约束（新路线）**：会挡光的墙体厚度 ≥ 10 cm，见设计 §7。

### 已知陷阱（不要重复）

- 多次失败来自 **fixture 自身**（stride 没随 ABI 迁移、assert shim 缺 `rejects`、共享 Scene 导致正确的 stale 拒绝、跨 device readback）。修 fixture，不放宽生产断言。
- WGSL 保留字（`self`、`meta`、`target`、`filter`、`layout`、`active`）只在真实编译时暴露，必须真实编译，不能只做字符串检查。
- **判断 GI 是否生效，看是否消费了非中性的产品，不看 `enabled`。**
- **未提交命令里新建的 GPU 资源**：命令被中止时，必须由回调释放（`GiGpuOwner.releaseUnsubmitted`），否则会累积到超过准入字节数。
- **换材质对象会重建 `GpuNativeMaterialScene`，revision 从 1 重新开始**：重建判定必须用 `(identity, revision)`，不能只比 revision（B1 L4 缺陷）。
- **追踪 kernel 的计时对 WGSL 写法敏感**：比较计时必须用同一个着色器哈希。
- 端口 1723 会触发 `ERR_UNSAFE_PORT`，属于环境失败，重跑即可。

## 已退役

- **Surfel GI V2 与 WorldRay BVH/BLAS**（W5 删除）；**GI V3 M2–M5 的 exact/fragment 表示、多轮查询、逐光源阴影、`GiView`/`GiScreenGuide` 与 `giGuide` profile 轴**（W4a/W5 删除）。退役过程见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md)（W4a–W5）。

## 已知缺口与待处理项

- **单帧最大热点与冷编译耦合**：Bistro `NativeSurface` 约 6.0 ms（整帧约 40%），首个完整材质 31–44 s（50 个材质 PSO 编译）。2026-11-20 W3 原型把它拆成材质前端 + 固定光照合成：GPU 只少 0.27 ms，编译墙不变（成本在含多次纹理/VT 采样的材质前端本身，不在共享光照代码），原型已撤回，见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md) §10。冷编译的下一步需要按 PSO 的 source 构成逐项归因。与 `OpaqueDirectional` 之间重复的 Visibility 解算仍然存在（约 1.3 ms）。
