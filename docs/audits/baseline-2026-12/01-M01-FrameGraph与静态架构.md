---
id: audits/baseline-2026-12/m01
state: history
---
# M01（L0）：FrameGraph、FrameProgram 与静态架构边界深度体检报告

> **体检模块**：`M01`（L0 基础设施层） · **基线提交**：`42ed4b4d` · **综合评级**：**`FAIL`**（架构红线未达标：瞬态纹理 0% 别名复用、274 条循环依赖含 117 模块跨层巨环、热路径存在始终被裁剪的孤立导入资源与跨浏览器 WGSL 便携缺陷）
> **原始数据档案**：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/{arch-audit,shader-isa-49,scene-*}/`

---

## 1. 模块职责与源码 Owner 清单

| 子职责 | 源码 Owner | 关键契约 / 边界职责 |
| :--- | :--- | :--- |
| **FrameGraph 编译与瞬态调度** | [FrameGraph.ts](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/FrameGraph.ts)、[GPUCommandContext.ts](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/GPUCommandContext.ts)、[CompiledFrameGraphCache.ts](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/CompiledFrameGraphCache.ts) | 宏 Pass DAG 拓扑、死 Pass/资源裁剪、瞬态显存 `acquire_before`/`release_after` 别名复用、单次命令编码提交 |
| **FrameProgram 声明与 Lowering** | [FrameProgram.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgram.ts)、[FrameProgramLowering.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgramLowering.ts) | 按渲染能力与场景特征生成 `structuralKey`，将 `NativeSurface`/`GI`/`VSM`/`SSSR`/`TSR`/`Transparency`/`Post` 降低为 FrameGraph Pass 序列 |
| **Composition Root** | [RendererCore.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts) | 仅作组合根，组装 `graphKey`（L5967）并管理 8 槽 LRU `_programCache` / `_graphCache`（L1746–1747） |
| **GPU 物理分配器与跨层边界** | [GPUTextureAllocator.ts](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GPUTextureAllocator.ts)、[GPUBufferAllocator.ts](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GPUBufferAllocator.ts)、[GraphicsContext.ts](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GraphicsContext.ts) | 物理池复用、显存生命周期与 `ResourceAccounting` 登记；禁止反向依赖上层 `render/` 或 `scene/` |

---

## 2. 检测配置与对照实验

| 检测项 | 测试对象 | 工具与方法 |
| :--- | :--- | :--- |
| `M01-1` / `M01-2` / `M01-3` | `simready-warehouse`、`sponza`、`bistro-texture-compression`（三大综合实景）+ `gi-lab` | ECP v2 `arch.audit_framegraph`（稳态 Hero 帧 + 多机位切换后复采比对 `cacheKey`） |
| `M01-4` | 全量 `engine/src`（`698` 模块、`3,467` 依赖边） | `dependency-cruiser 18.9.0`（规则：Loader/FrameGraph/Shader/History 边界 + `no-circular`）+ Tarjan SCC 强连通分量分解 |
| `M01-5` | 全量 `engine/src` | `knip 6.53.0`（按子目录聚类，区分公开 API / ABI 枚举 / 真正退休死代码） |
| `M01-6` | 全量 `49` 个核心生产计算着色器（L1–L7） | `naga-wasm 30.0.1` 严格 WGSL 1.0 校验 + `AMD RGA 2.15.0.30 (gfx1100)` |

---

## 3. 架构规格体检结果（支柱 A 对标）

### 3.1 三大综合实景 FrameGraph 拓扑与资源纯度对比

| 指标 | `simready-warehouse` | `sponza` | `bistro-texture-compression` | AAA 门禁 | 评级 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| 活跃 Pass / 被裁剪 Pass | `24 / 0` | `30 / 0` | `35 / 0` | 无死 Pass | `PASS` |
| 导入资源（活跃 / 裁剪） | `60 / 2` | `88 / 2` | `91 / 2` | **0 个被裁剪导入** | **`FAIL`** |
| 瞬态资源（纹理 / 缓冲） | `12 / 2` | `4 / 2` | `12 / 3` | — | — |
| **瞬态纹理帧内别名复用率** | **`0.0%`（12 声明 → 12 物理纹理，15.87 MiB）** | **`0.0%`** | **`0.0%`（12 声明 → 17.33 MiB）** | **`≥ 45%`** | **`FAIL`** |
| 死资源 / 单 Pass 孤立资源数 | **`4`** | **`3`** | **`6`** | **`0`** | **`FAIL`** |
| 多机位漫游后 `graphKey` 变化 | **`true`（触发重编译）** | `false` | `false` | 稳态漫游稳定 | `WARN` |
| 同帧 GPU→CPU→GPU 同步控制 | `0`（VT/Query 均为异步环） | `0` | `0` | `0` | `PASS` |
| 跨层禁止边界（Loader/FG/Shader） | `0` 条越权（除循环环外） | `0` | `0` | `0` | `PASS` |

### 3.2 逐项死资源与孤立暂态资源清查（`M01-2`）

| 资源名 | 出现场景 | `firstUse..lastUse` | 精确源码位置与根因定性 |
| :--- | :--- | :---: | :--- |
| **`environment-multi-scattering`** | **三景必现** | `null..null`（始终被裁剪） | [FrameProgramLowering.ts:1026-1032](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgramLowering.ts#L1026-L1032) 只要开 `physicalEnvironment` 即导入并传入 [EnvironmentResolvePass.ts:1076](file:///d:/code/EEngine%20-%20副本/engine/src/render/passes/EnvironmentResolvePass.ts#L1076)，但 Pass 内既未 `node.read()` 也未绑定到任何 `entries`（L1120–1175 / L1212–1314），属于**100% 孤立僵尸导入**。 |
| **`environment-sky-irradiance`** | `sponza`、`bistro` | `null..null`（被裁剪） | 在 GI 开启接管天空漫反射路径下仍无条件导入至 FrameGraph，无消费者读取。 |
| **`material-records`** | `simready-warehouse` | `null..null`（被裁剪） | [FrameProgramLowering.ts:749-753](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgramLowering.ts#L749-L753) 无条件导入，唯一消费者是 `vsmAtlasRaster`（L912）；室内仓默认关太阳阴影（`vsmAllocation === null`）时必成死导入。 |
| **`Transparency/separate translucency buffer`** | `simready-warehouse`（所有 upscale 场景） | `17..17`（单 Pass 内写后即合成） | [FrameProgramLowering.ts:2929-2941](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgramLowering.ts#L2929-L2941) 在单一节点 `separateNode` 内连续执行 2 个 Render Sub-Pass（Scope 369 写入 + Scope 370 合成），因无跨节点 `.read()` 而报单 Pass 孤立；且 `usage=21` 导致无法与 `FinalHDR`（`usage=29`）或 `post-translucency HDR`（`usage=31`）别名复用！ |
| **`ContactAO/uniforms`** | **三景必现** | `9..9` / `20..20` / `21..21` | [ContactAoPass.ts:290-294](file:///d:/code/EEngine%20-%20副本/engine/src/render/ao/ContactAoPass.ts#L290-L294) 将 160 B Pass 内私有 uniform 声明成 FrameGraph 瞬态缓冲，徒增图节点与分配器调度开销。 |
| **`LocalExposure/{splat_u32, gridA, gridB}`** | `bistro` | `31..31`（3 个） | 与 `ContactAO/uniforms` 同理，局部曝光 Pass 内部 3 个工作缓冲被声明为同 Pass 读写瞬态，未拆分 DAG 或转为 Owner 驻留池。 |

### 3.3 瞬态纹理 **0% 别名复用** 的硬伤根因（`M01-2` 核心 P0 发现）

- **缓冲区**采用子集兼容匹配（[FrameGraph.ts:525](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/FrameGraph.ts#L525)：`(candidate.usage & usage) === usage`）；
- **纹理却强制 `usage` 位掩码严格全等**（[FrameGraph.ts:599](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/FrameGraph.ts#L599)：`candidate.usage === textureDescriptor.usage` 与 [GPUTextureAllocator.ts:374](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GPUTextureAllocator.ts#L374)：`a.usage - b.usage`）！
- 这导致 4 张尺寸/格式完全相同的 `rgba16float` HDR 纹理因微小的 `usage` 标志差异彻底无法复用：
  - `NativeSurface/HDR`：`usage = 31`（`STORAGE | TEXTURE | RENDER_ATTACHMENT | COPY_SRC | COPY_DST`）
  - `Environment/FinalHDR`（[EnvironmentResolvePass.ts:1276-1287](file:///d:/code/EEngine%20-%20副本/engine/src/render/passes/EnvironmentResolvePass.ts#L1276-L1287)）：`usage = 29`（缺 `COPY_DST`）
  - `Transparency/separate translucency buffer`：`usage = 21`（缺 `STORAGE | COPY_DST`）
  - `Transparency/post-translucency HDR`：`usage = 31`
- 因此 [FrameProgramLowering.ts:2884](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgramLowering.ts#L2884) 源码注释所宣称的 `// aliases dead FinalHDR -> 0 B net VRAM` **在运行时完全失效**！

### 3.4 Render ↔ Compute 乒乓切换与 `graphKey` 重编译审计（`M01-1`, `M01-3`）

1. **高密度 Render ↔ Compute 乒乓切换**：在 `simready-warehouse` 单帧 24 个图节点内发生 **至少 8 次** Render ↔ Compute 切换：
   - Pass 2 内部即在单个图节点里交错执行 `Compute (BVH/Route) → Render (Depth+ID) → Compute (SW Raster) → Render (SW Merge + Fast MRT + Ext MRT + 1/8 VT)`；
   - Pass 3 (`HZB` Compute) → Pass 4 (`HZB Recovery` Compute → Render ×4) → Pass 5–16 (`Final HZB → Deferred → GI → SSSR → TSR` Compute) → Pass 17 (`Separate Translucency` Render ×2，其中 **Scope 370 全屏合成明明是纯采样+Alpha 混合，却用 RenderPass 插在 Compute 链 Pass 16 与 Pass 18–22 之间！**) → Pass 18–22 (`VT Finalize / Radiometry / Bloom` Compute) → Pass 23 (`Present` Render)。
   - 此外 [NativeSurface.ts:1870, 1936](file:///d:/code/EEngine%20-%20副本/engine/src/render/surface/NativeSurface.ts#L1870) 在 Compute 链中插入空 RenderPass 仅为了做 `loadOp: "clear"`。
2. **`graphKey` 漫游重编译抖动**：
   - `simready-warehouse` 漫游切机位后实测 `cacheKeyChanged = true`：`activeSets` 从 `[0..5]` 扩至 `[0..13]`、`textureBankMask` 从 `3 → 7`、`appearance` 从 `1/1 → 3/1`。
   - [RendererCore.ts:5931, 5944](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L5931) 将动态变化的 `hasLocalBendSss`（随相机靠近局部灯跳变）与 `localShadows` 直接编码进 `structuralKey`，且 [FrameProgram.ts:909](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgram.ts#L909) 将全部 `debugView` 写死进 `structuralKey`；而 LRU 缓存容量仅 **8**（`RendererCore.ts:1746-1747`），在漫游或连续切换调试视图时频繁淘汰重编译。

### 3.5 静态架构 274 条循环依赖分解（`M01-4`）

对全库 `698` 模块 / `3,467` 边执行 Tarjan 强连通分量（SCC）分解，**全部 274 条 `no-circular` 违例精确坍缩为 7 个 SCC**：

| SCC 编号 | 模块数 | 覆盖子系统 | 核心骨架边与影响占比 |
| :---: | :---: | :--- | :--- |
| **SCC #1（跨 9 层巨环）** | **117** | `gpu(38), render(33), shaders(23), assets(12), scene(5), devtools(3), framegraph(1), geometry(1), loaders(1)` | **单一 2-节点环 `framegraph/GPUCommandContext.ts ↔ gpu/GraphicsContext.ts` 驱动了 183 / 274（66.8%）条循环依赖！** 经由 `GraphicsContext → OctahedralImpostorAtlas → LightDatabase → Scene → RenderSource → ModelAsset → GpuRenderWorld → NativeSurface → OpaqueDeferredLightingPass → SssrRuntime → GiSurfaceCache` 串联起 9 个架构层。 |
| **SCC #2** | 20 | `material(13), assets(6), texture(1)` | `AssetRelease → MaterialProduct → AppearanceGraph → Texture → ImageTextureSource → AssetRelease` |
| **SCC #3** | 7 | `assets/geometry-product` + `OegPackV7.ts` | `GeometryProductV1 ↔ GeometryControlIndex ↔ GeometryTraversalBounds / GeometryQueryProduct` |
| **SCC #4** | 6 | `devtools` + `render/pipeline` | `RendererCore ↔ AgentBridge / RendererDevToolsPort` |
| **SCC #5** | 3 | `loaders/gltf` | `GltfLoader ↔ gltfImageSlots / gltfNodeWorld` |
| **SCC #6 / #7** | 2 / 2 | `core` / `render` | `core/arrayUtils ↔ core/hashMix`；`render/ShadowGeometryWork ↔ PackedVisibilityPass` |

### 3.6 `knip` 死代码聚类（`M01-5`：1,035 未用导出 + 223 未用类型，0 个完全未用文件）

- **属合法对外/ABI/Oracle 契约（非死代码）**：`src/index.ts`（0 违例）、`src/devtools/index.ts`（次级 barrel 未加入 knip 入口）、各 `*Abi*.ts` 规范常量（`VegetationSections` 53/15、`GeometryAbiV5` 36/5、`GpuLocalVsmAbi` 20/0、`LightDatabase` 19/0 等）、`HzbReference.ts`（CPU oracle）。
- **实锤可清理的重构遗留死代码（4 处高优先级）**：
  1. [XeGtaoPreparationPass.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/ao/XeGtaoPreparationPass.ts)：已被 `ContactAoPass` 取代的旧 6-pass 准备类与帧结构（仅剩类型 `XeGtaoPreparedFields` 被引用）。
  2. [OegPackV6.ts](file:///d:/code/EEngine%20-%20副本/engine/src/assets/OegPackV6.ts)：已被 `OegPackV7` 取代的 V6 解码函数（仅 `HttpRangeReadablePackV6` / `rangeFetchPriority` 仍被 `AssetRangeScheduler.ts:3` 引用）。
  3. [GeometryHierarchy.ts](file:///d:/code/EEngine%20-%20副本/engine/src/geometry/GeometryHierarchy.ts)：7 个已退休的 CPU 层次 LOD 选择函数（GPU-Driven 主链零消费）。
  4. [WebGPUTypes.ts](file:///d:/code/EEngine%20-%20副本/engine/src/core/WebGPUTypes.ts)（22 未用导出）与 [TableSpec.ts](file:///d:/code/EEngine%20-%20副本/engine/src/core/TableSpec.ts)（10/4 未用导出）。

### 3.7 WebGPU / WGSL 跨浏览器便携契约审计（`M01-6`）

在全量 **49 个核心计算着色器** 离线严格校验中，检出 **4 类非标准 WGSL 1.0 依赖**（Dawn/Tint 宽松放行，但在 Firefox `wgpu`/Naga 或 Safari WebGPU 上会直接管线编译失败）：
1. **非法 swizzle 左值赋值**：[gi_scene_query.ts:735](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/gi/gi_scene_query.ts#L735) `hit.uvUnknown.xy = candidate.uv0;`（WGSL 1.0 规范禁止多分量 swizzle 作为赋值左值）。
2. **无限循环后缺尾部 `return`**：[gi_world_trace.ts:442](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/gi/gi_world_trace.ts#L442) `gi_world_trace_impl` 末尾缺 `return hit;`。
3. **Uniform 非 16 字节对齐偏移**：[sssr_intersect.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/sssr/sssr_intersect.ts) `var<uniform> work_args` 依赖 `uniform_buffer_standard_layout`（偏移 44）。
4. **Storage/Uniform 指针函数参数**：`light_database`、`virtual_geometry_product`、`hierarchy_lod`、`view_geometry_cull` 广泛使用 `ptr<storage|uniform, ...>` 形参，隐式依赖 `unrestricted_pointer_parameters` 语言扩展而未在创建前显式校验。

---

## 4. 极致性能体检结果（架构开销视角）

- **FrameGraph 瞬态池浪费**：因 0% 纹理别名复用，`simready-warehouse` 与 `bistro` 各自多占 **~5–8 MiB** 可复用的全/半分辨率 `rgba16float` 显存，且跨 Pass 切换缓存局部性劣化。
- **每帧重复构图与 `Proxy` / `JSON.stringify` 开销**：详见 [02-M02-冷启动-CPU步调与VRAM浸泡.md](file:///d:/code/EEngine%20-%20副本/docs/audits/baseline-2026-12/02-M02-冷启动-CPU步调与VRAM浸泡.md)（每次构图/执行伴随 `FrameGraphResourceManager` 重建、102 个 `Proxy` 转发与每帧 5 次 `JSON.stringify`）。
- **Dispatch 碎片化**：三景 Nsight 实机测得每 ~100 ms 发出 **3,275 – 3,720 次 Compute Dispatch**（详见 M03），与 FrameGraph 内单个 PassNode 拆分过多微小 Sub-Pass 高度相关。

---

## 5. 顶级 AAA 画质体检结果（架构正确性视角）

- 本模块不直接产出最终像素，但 **FrameGraph 调试视图契约存在静默退化**（详见 M03/M04：`vt-actual-mip` / `vt-wanted-mip` 在 Scheme 2B 路径下全屏输出纯红 `255,0,0`、`raster-classification` 仍误标不支持），削弱画质回归定位能力。

---

## 6. 取证索引

- 静态依赖与死代码全量 JSON：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/arch-audit/arch-audit-report.json`
- 49 着色器便携性与 ISA 全量 JSON：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/shader-isa-49/shader-isa-report.json`
- 三景 FrameGraph 完整导出：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/scene-{simready-warehouse,sponza,bistro-texture-compression}/batch1_scene_report.json`

---

## 7. 问题根因台账与重构退出门禁

| 缺陷 ID | 级别 | 现象与量化证据 | 精确源码根因 | 级联影响 | 重构退出门禁 |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **`M01-BUG-01`** | **P0** | 三景瞬态纹理别名复用率 **`0.0%`**（12 声明 → 12 物理纹理） | [FrameGraph.ts:599](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/FrameGraph.ts#L599) 与 [GPUTextureAllocator.ts:374](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GPUTextureAllocator.ts#L374) 强制纹理 `usage` 全等，叠加 `FinalHDR(29)` / `Separate(21)` / `PostTrans(31)` 掩码不统一 | 4 GB 显卡平白浪费 5–8 MiB 瞬态显存，削弱 L2 帧内缓存复用 | 瞬态纹理采用子集/超集统一 `usage` 策略，三景瞬态别名复用率 **`≥ 45%`** |
| **`M01-BUG-02`** | **P1** | 274 条循环依赖形成 117 模块跨 9 层巨环，其中 183 条由单环引发 | [GPUCommandContext.ts](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/GPUCommandContext.ts) ↔ [GraphicsContext.ts](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GraphicsContext.ts) + `GraphicsContext → OctahedralImpostorAtlas` 反向依赖 `render/` | 模块无法独立树摇与单元测试、重构牵一发动全身 | 抽出只读 `IGpuDeviceContext` 接口切断 `GPUCommandContext ↔ GraphicsContext` 与 `gpu → render` 反向边，核心渲染链循环依赖 **`= 0`** |
| **`M01-BUG-03`** | **P1** | 每景存在 `3–6` 个被裁剪导入/孤立暂态资源（`environment-multi-scattering` 三景必死） | [FrameProgramLowering.ts:749, 1026](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgramLowering.ts#L749)、[EnvironmentResolvePass.ts:1076](file:///d:/code/EEngine%20-%20副本/engine/src/render/passes/EnvironmentResolvePass.ts#L1076)、[ContactAoPass.ts:290](file:///d:/code/EEngine%20-%20副本/engine/src/render/ao/ContactAoPass.ts#L290) | 误导图依赖分析、浪费节点与缓冲生命周期管理 | 三景 `culledResources == 0` 且 `deadOrSingleUseResourceCount == 0` |
| **`M01-BUG-04`** | **P1** | `Separate Translucency` 全屏合成（Scope 370）与 `NativeSurface` 清屏使用 RenderPass 割裂 Compute 链 | [NativeTransparency.ts:751](file:///d:/code/EEngine%20-%20副本/engine/src/render/surface/NativeTransparency.ts#L751)、[NativeSurface.ts:1870, 1936](file:///d:/code/EEngine%20-%20副本/engine/src/render/surface/NativeSurface.ts#L1870) | 触发额外 Render↔Compute 同步屏障与 Tile/ROP 冲刷 | 全屏透明合成改为 Compute Pass；清除不必要的清屏空 RenderPass |
| **`M01-BUG-05`** | **P1** | 4 类非标准 WGSL 1.0 便携缺陷（`gi_scene_query` swizzle 左值、`gi_world_trace` 缺尾 return、`work_args` 偏移 44） | [gi_scene_query.ts:735](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/gi/gi_scene_query.ts#L735)、[gi_world_trace.ts:442](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/gi/gi_world_trace.ts#L442)、[sssr_intersect.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/sssr/sssr_intersect.ts) | Firefox `wgpu` / Safari WebGPU 管线创建直接报错失败 | 49 个核心着色器在无预处理补丁下通过标准 Naga WGSL 1.0 校验（`0` 便携告警） |
| **`M01-BUG-06`** | **P2** | `graphKey` 随流式材质/局部接触影动态重编译，且 4 个退休文件残留死代码 | [RendererCore.ts:5931, 5967](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L5931)、[FrameProgram.ts:909](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgram.ts#L909)、[XeGtaoPreparationPass.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/ao/XeGtaoPreparationPass.ts) 等 | 漫游期偶发构图尖刺、代码库噪音 | 动态开关走 Uniform 路由而非重建 `graphKey`；清理 4 处已退休死代码文件 |
