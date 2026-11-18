---
id: eengine-v6-m2-native-surface-directional-vt-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-v6-m2-native-surface-directional-vt-2026-11.md
    - engine/src/render/lighting/OpaqueDirectionalLightPass.ts
    - engine/src/shaders/opaque_directional_light.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_surface_frontend.ts
    - engine/src/shaders/native_surface_lighting.ts
    - engine/src/shaders/resident_surface_reader.ts
    - engine/src/shaders/native_resolved_position.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/gpu/GpuInstanceAbi.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/NativePublicationAbi.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/src/shaders/image_texture_sampling.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/tests/contract/m2-surface-directional-vt.test.mjs
    - engine/tests/oracle/m2-surface-directional-vt-gpu.mjs
    - tools/gpu-oracle/registry.mjs
    - validation/labs/architecture-reconstruction/run.mjs
---

# EEngine V6 模块 M2 执行计划：NativeSurface 着色减压、紧凑方向光/VSM 快路径与 VT 采样优化

设计基准：[eengine-v6-m2-native-surface-directional-vt-2026-11.md](../design/eengine-v6-m2-native-surface-directional-vt-2026-11.md)。
施工工作树：`d:\code\EEngine - 副本\.local\perf-v6`（分支 `perf/v6-architecture`，起点 `7b84281f`）。
硬隔离约束：不修改主工作树任何文件；不修改 `engine/src/render/gi/**`；不重 Cook 既有离线资产包；不保留新旧双链或双格式开关。

---

## 1. 原子架构单元划分与推进顺序（U1 → U5）

| 单元 | 核心生产闭包（Producer → Product → Consumer） | 涉及主要文件 | 状态 |
| --- | --- | --- | --- |
| **U1** | **`OpaqueDirectionalLightPass` `rgba16float` 单写收敛、`8×8` 几何平面广播与 VSM 分级快路径**：将 `"opaque-directional"` 原子切换为 `rgba16float`（`8 B/px`）并消除入口双重写；通过 `GPU_INSTANCE_FLAGS.Unlit` 对 `Unlit` 实例零额外绑定早退（保持 `8` 个只读 Storage Buffer 不破 WebGPU Core 默认上限）；以局部边叉乘平面 + `8×8` Workgroup 代表图元广播替代逐像素 `3 × object_to_clip` 与 `winner_build_coefficients`；在 `vsm_sampling.ts` 实现 `border >= 4` 页内无分支提权、近景 `level < 2` 5-Tap X 型极值早退（半影零浪费补齐 9-Tap）与远景 `level >= 2` Castano 4-Tap Tent 核；同步迁移 `native-surface-counterfactual.mjs` 至 `rgba16float` 精度契约。 | `OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts`、`vsm_sampling.ts`、`GpuInstanceAbi.ts`、`GpuRenderWorld.ts`、`FrameProgram.ts`、`FrameProgramLowering.ts`、`NativeSurface.ts`、`native-surface-counterfactual.mjs` | **已完成** |
| **U2** | **`NativeSurface` 编译期切线/清漆 DCE、LDS 簇缓存广播、Dense 模式清零收敛与稀疏反射写出**：仅在材质实际产出 `normalTS` / `coatNormalTS` 或声明切线输入时生成切线解码与 `basis` 正交化（`Unlit` 非诊断路径同步消除冗余法线/切线解码）；静态无清漆材质裁除清漆环境分支；合并 `opaque_directional` 单次 `textureLoad` 并在本影像素跳过太阳 BRDF 预备；新增 `wg_cache_cluster` 消除 `tile_broadcast` 下 `lane 1..63` 的 `source_heap` 重读并合并单次 `frame_instances` 加载与 `winner_interpolate` 顺序；在 `dense` 模式直接写出未分配背景 HDR 以省去 `Scope 192`（`compact` 模式经硬件时间戳核实 `Scope 192` RBC 元数据快清为 `0.000 ms`，保留瞬态生命周期缩短以避免延长 `15.82 MiB` 跨帧常驻）；在 `sssr_write_receiver` 跳过粗糙像素 `12B/px` 全零重写。 | `native_surface.ts`、`native_surface_frontend.ts`、`native_surface_lighting.ts`、`native_resolved_position.ts`、`resident_surface_reader.ts`、`NativeSurface.ts`、`SssrAbi.ts` | **已完成** |
| **U3** | **Virtual Texture `4-Word` 紧凑页表元数据、稳态单原子反馈与生产材质分层 `Q1` 单 Mip 采样**：新增 `nativePublicationCachedConstantAccessors` 单次缓存常数表偏移；将 `VT_MIP_WORDS` 由 `7` 压至 `4`（同步迁移 `virtual-texture-debug-gpu.mjs` 与 `image-texture-demand-gpu.mjs`）；新增 `native_vt_record_hit` 将稳态命中 `Wanted==Used` 的 LDS 原子交换与位图检查减半；在生产 `NativeSurface` 中为非颜色数据贴图（法线/ORM）及远景颜色层（`lambda >= 2.0`）启用时域激活下的 IGN 单 Mip 随机三线性（非时域启用三线性死区），完整保留独立诊断/GI/透明入口双 Mip 精确语义。 | `NativePublicationAbi.ts`、`VirtualTextureAbi.ts`、`NativeMaterialBindings.ts`、`virtual_texture.ts`、`native_surface.ts`、`NativeSurface.ts`、`virtual-texture-debug-gpu.mjs`、`image-texture-demand-gpu.mjs` | **已完成** |
| **U4** | **填充 BC 贴图内部快路径、CPU 零分配编码与 `Transparency + XeGTAO` 依赖修复**：在 `image_texture_sampling.ts` 增加有效内部区域免寻址 `textureLoad` 双线性快路径、整数/末级 Mip 单层采样并将软件各向异性上限收敛至 `4`；消除 `OpaqueDirectionalLightPass`、`NativeSurface.prepareFrameNow` 与 `FrameProgramLowering` 每帧临时 `ArrayBuffer`/`Set`/数组分配；修复 `Transparency/native layered OIT` 未声明访问 `directionalAo` 的 FrameGraph 报错。 | `image_texture_sampling.ts`、`OpaqueDirectionalLightPass.ts`、`NativeSurface.ts`、`FrameProgramLowering.ts` | **已完成** |
| **U5** | **真实 GPU Tier-2 Oracles 与 1080p Scale 1.0 串行四腿 ABBA 实测收口**：新增并运行 `m2-surface-directional-vt-gpu.mjs` 及全套关联真实 GPU Oracles，在 GTX 1650 Ti 上完成 Bistro + Dungeon 四腿串行 ABBA 硬件实测，回填实测证据并提交收口。 | `engine/tests/oracle/m2-surface-directional-vt-gpu.mjs`、`tools/gpu-oracle/registry.mjs`、`docs/**` | **部分验证，暂停交接** |

---

## 2. 一次性切换与旧路径清理核对表

- [x] `"opaque-directional"` 在 `FrameProgram`、`FrameProgramLowering`、`OpaqueDirectionalLightPass` 与 `NativeSurface` 中原子切换为 `rgba16float`，删除入口全屏双重写。
- [x] `native_surface.ts` 删除无条件 `centerGeometryKinds` 切线 `6` 硬编码与死调用 `_ = surface_source_load(work)`。
- [x] `dense` 模式无外部 `background` 时省去 `Scope 192` RenderPass（`compact` 模式经硬件时间戳实测 `Scope 192` RBC 元数据快清为 `0.000 ms`，保留就近瞬态分配以避免跨阶段占用 `15.82 MiB`）。
- [x] `VirtualTextureAbi.ts` `VT_MIP_WORDS` 由 `7` 原子切换为 `4`，全部直接消费者与独立测试同步更新。
- [x] `FrameProgramLowering.ts` `Transparency` 路径不再对未声明的 `directionalAo` 执行 `resources.get()`。
- [x] 核查 `engine/src/render/gi/**` 与主工作树零修改。

---

## 3. 实施记录、故障定位与实测验证账本

### 3.1 U1～U4 实施与契约验证记录（2026-11-18）
- **关键架构调整与排雷**：
  1. **`OpaqueDirectionalLightPass` Storage Buffer 上限守卫**：源码核查发现 `OpaqueDirectionalLightPass` 已占用 `8` 个只读 Storage Buffer（恰好等于 WebGPU Core 默认 `maxStorageBuffersPerShaderStage = 8`）；因此 `Unlit` 早退未新增第 9 个 `native_publication` 绑定，而是通过 `GPU_INSTANCE_FLAGS.Unlit`（`1 << 12`，纳入 `GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK`）直接基于已读取的 `instance.source.flags` 零额外访存早退。
  2. **`Scope 192` 硬件时间戳核查**：提取 M3 256 帧硬件时间戳确认 `Scope 192` 在 NVIDIA Turing 上为 `0.000 ms` 硬件 RBC 元数据快清，而若把 `nativeHdr` 提前到 `VsmReceiverDemand / classify`（第 250 行）写出，会破坏 FrameGraph 瞬态纹理跨阶段复用并平白增加 `15.82 MiB` 常驻跨度；故仅在同 Pass 全屏派发的 `dense` 模式内联背景写出以省去 `Scope 192`，`compact` 模式保持就近瞬态分配。
  3. **全量构建与契约测试**：`npm --prefix engine run build` 与 `npm --prefix engine run build:test` 零错误通过；新增 [m2-surface-directional-vt.test.mjs](../../engine/tests/contract/m2-surface-directional-vt.test.mjs) 并与 `final-pixel-shadow-cutover`、`final-pixel-phase1`、`native-surface-lighting`、`native-material-scene`、`virtual-texture-material`、`frame-program` 联合运行 **55/55 全部通过**。
### 3.2 U5 交接点：局部验证已有结果，整场未验收

- **已通过的 13 个不同硬件 Oracle**（GTX 1650 Ti / Chrome 156，串行，分次执行）：`m2-surface-directional-vt`、`virtual-texture-debug`、`streaming-vt-feedback`、`vsm-filter-loop`、`final-pixel-solar`、`native-surface-frontend`、`native-surface-frontend-production`、`vsm-n3`、`transparency-m2-renderer`、`authored-directional`、`native-phase12`、`m1-native-taa-post-sky`、`m3-virtual-geometry-culling`。不是整个回归清单全绿。新增 [M2 Oracle](../../engine/tests/oracle/m2-surface-directional-vt-gpu.mjs) 验证 `rgba16float` 方向光的受光/本影/中性值、VSM 诊断哨兵、透明与 XeGTAO 共存、VT 命中反馈与分层采样，以及 900 个逻辑纹理采样用例；不能代替长序列画质或大型场景资格。
- **失败保留**：`image-texture-residency` 报 `Image directory transport status/length/encoding mismatch`，工作树没有所需的 `e1-fixtures` / `native-build.json`。M2 Oracle 复用了其中的独立采样数学检查，不等于全驻留链通过。`sssr-phase12-production` 报 `Base emits zero rays while smooth Coat continues`；`native-phase12` 的独立低层检查通过，不能替代这个生产断言。尚无干净的 M3 基线同测，不能认定是既有问题或 M2 回归；继续时优先同条件复现、定位再决定是否修复。
- **整场实测未完成**：原定 Bistro + Dungeon Cooked（GTX 1650 Ti、1920×1080、DPR 1、Scale 1.0、每场 `A1 → B1 → B2 → A2`）在首腿因所需场景 manifest 缺失停在采样前，没有有效帧。之后尝试的 Sponza 在启动等待阶段被叫停，没有进入采样；Dungeon Raw 未启动。交接包保留 [Bistro 首腿预检错误](../performance/2026-11-18-v6/summaries/m2-bistro-A1-preflight.txt) 与 [Sponza 中止汇总](../performance/2026-11-18-v6/summaries/m2-sponza-A1-aborted.json)。不要拿历史 M3 数字、替代场景或局部 Oracle 当作 M2 净收益。不从源码重新 Cook 来替代原输入。
- **接手顺序**：先处理上述两个验收欠项；需要整场测量时先恢复 Bistro 和 Dungeon 实际运行所用的原 Cooked 包并核对资产身份，再用 [原基准 runner](../../validation/labs/architecture-reconstruction/run.mjs) 单腿确认就绪/帧号和退出，之后由接手人决定何时逐腿继续。不要默认启动长时间后台跑测。完成 U5 前，不把 M2 标成全量验收、正式性能达标或全面来源采纳。
