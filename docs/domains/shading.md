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
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按执行顺序）

2026-12-10 按源码重写，结构评审与问题清单见[光照与着色架构评审](../design/eengine-lighting-shading-architecture-2026-12.md)。帧图阶段见 `FrameProgramStage`（`FrameProgram.ts`）。

| 阶段 / Owner | 核心源码入口 | 当前实现事实 |
| :--- | :--- | :--- |
| **G-Buffer** | `NativeSurface.ts`、`shaders/native/native_surface.ts` | 受光不透明材质由 `NativeSurface/GBuffer` 按 `(Program, BindingSet)` 分桶写 Split MRT（RT0 漫反射 + 材质 AO、RT1 F0 + 粗糙度、RT2 法线 + 标志、RT3 扩展：清漆 / 透光 / 自发光）。unlit、bootstrap、表面诊断仍走全率融合着色（`native_environment`）。 |
| **太阳** | VSM（`render/vsm/*`）、`OpaqueDeferredLightingPass` 的 `sun shadow mask` | VSM 页采样（PCF / PCSS）+ 云影，在 DeferredResolve 中计算。 |
| **局部光** | `LocalLightWorkGenerator.ts`、`OpaqueDeferredLightingPass.ts`、`restir_di.ts`、`ltc_ggx.ts` | 簇化光源列表 → ReSTIR DI（initial & temporal → spatial & shade → ReBLUR-lite 降噪；Mode A VRS、Mode B reservoir）；矩形光 LTC；局部 VSM + Bend 屏幕接触阴影。≥ 16 m、≥ 400 m² 的无阴影矩形光折叠进 `AmbientFillUniform`（`ambient_fill.ts`）。**没有少光路径**（4 盏灯约 12–14 ms，见评审 Q1）。 |
| **AO** | `render/ao/*`、`xegtao_*.ts` | XeGTAO 固定率管线；GI 开启时收窄为短程 AO（`shortRangeAoRadiusMeters = 1.2 m`，乘到 GI 漫反射的权重 `contactOcclusion = 0.75`，24–31 m 外放宽）。 |
| **GI** | `render/gi/*`、`shaders/gi/*` | **已上屏**。AMD GI-1.0 结构 + Lumen 软件追踪链：World 侧两级稀疏 SDF（fine 0.1 m / coarse 0.5 m，由资产 SDF 合成）+ 世界哈希表面缓存（`s0 = 0.125 m`，容量 2¹⁸，稳态每帧更新 2048 cell，每次 1 条太阳射线 + 1 条反弹射线 + 局部光 RIS）；View 侧屏幕探针（16 px，8×8 八面体方向缓存，屏幕 HiZ → SDF → 表面缓存 / 天空，时域 + 视差复用 → SH-L1 → À-Trous → 边缘稳压）；DeferredResolve 半分辨率上采样后与天空 IBL 混合。见[设计](../design/eengine-gi-surface-cache-2026-11.md) §3、§6.8–6.9。 |
| **反射** | `SssrRuntime.ts`、`sssr_intersect.ts` | 名为 SSSR，实为统一反射：屏幕 HiZ 步进；屏外粗糙度 < 0.30 走与 GI 共用的 `gi_world_trace` + 表面缓存，≥ 0.30 读 GI 屏幕探针方向辐亮度；逃逸取天空。GI 开启时粗糙度 > `sssrMaxRoughness = 0.35` 全交 GI 镜面。 |
| **光照合成** | `OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts` | `NativeSurface/DeferredResolve`：Phase 1 直接光（自发光 + 局部光 + 太阳）→ Phase 2 GI 漫反射与 IBL 混合 → Phase 3 反射合成 → Phase 3B ambient fill。无统一分项合同（评审 Q5）。 |
| **透明、统一雾与环境合成** | `NativeTransparency.ts`、`FogView.ts`、`LightShaftsPass.ts`、`EnvironmentResolvePass.ts` | 默认 Post-TSR Separate Translucency（间接光读背后不透明表面的 GI 探针，2026-12-10）；按需四近层 + 加权尾 WBOIT（间接光为天空 IBL）。W2 三段统一雾（`0.5–300 m` 时域 3D Froxel + `> 300 m` 双层解析高度雾 + 可选 `1/4` Res 远景太阳光束）；`EnvironmentResolvePass` 统一输出 FinalHDR 与时域遮罩。 |
| **体积云视图（`CloudView`）** | `CloudView.ts`、`CloudTemporal.ts`、`PhysicalWeather.ts`、`shaders/clouds.ts` | 引擎默认（2026-11-24）1/2 内部分辨率网格 + 4×4 交错、march jitter 开、Catmull-Rom 合成；1/4 网格只允许 smooth（sharp 被夹到 2×2 texel 会出 4×4 像素阶梯）。全分辨率网格必须配 8×8 交错（2×2 时积分约 15.7 ms）。已知缺口：相机运动时细节约减半。实测见[体积云分账](../performance/clouds.md)（总纲见[统一性能与画质度量账本](../performance/README.md)）。 |

## GI 设置与内容约束

- **公开设置**：`globalIllumination: { enabled, profile: "performance" | "quality", contactOcclusion, shortRangeAoRadiusMeters, sssrMaxRoughness }`（`GlobalIlluminationSettings.ts`，默认关闭）。
- **Owner 链**：`RendererCore` → `GiRenderer`（每个 World 一个；本帧第一个 View 驱动 World）→ `GiSceneLease` + `GiWorldSdf` + `GiSurfaceCache` + `GiLightGrid`（每 serial 一次）→ 每个 View 的 `GiScreenProbes` → NativeSurface / DeferredResolve 绑定 17/18/19、反射绑定 27（八面体方向辐亮度）。
- **内容约束**：会挡光的墙体厚度 ≥ 10 cm（fine SDF 0.1 m），见设计 §7。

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

- **单帧最大热点与冷编译耦合**：Bistro `NativeSurface` 约 6.0 ms（整帧约 40%），首个完整材质 31–44 s（50 个材质 PSO 编译）。2026-11-20 W3 原型把它拆成材质前端 + 固定光照合成：GPU 只少 0.27 ms，编译墙不变（成本在含多次纹理/VT 采样的材质前端本身，不在共享光照代码），原型已撤回，见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md) §10。冷编译的下一步需要按 PSO 的 source 构成逐项归因。（以上为 2026-11 Bistro 数据；受光材质改为 G-Buffer + DeferredResolve 后未复测，原文提到的独立 `OpaqueDirectional` pass 已不存在。）
