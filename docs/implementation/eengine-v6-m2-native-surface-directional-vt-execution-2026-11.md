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
    - engine/tests/oracle/image-texture-residency-gpu.mjs
    - engine/tools/extreme-web-asset/packed-source.mjs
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
| **U5** | **真实 GPU Tier-2 Oracles 与 1080p Scale 1.0 串行四腿 ABBA 实测收口**：运行关联真实 GPU Oracles，在 GTX 1650 Ti 上完成 Bistro + Dungeon 四腿串行 ABBA。 | `engine/tests/oracle/m2-surface-directional-vt-gpu.mjs`、`tools/gpu-oracle/registry.mjs`、`docs/**` | **已完成：两场 ABBA 与离线图像驻留通过** |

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
### 3.2 U5 交接点：初始失败与续作入口

- **已通过的 13 个不同硬件 Oracle**（GTX 1650 Ti / Chrome 156，串行，分次执行）：`m2-surface-directional-vt`、`virtual-texture-debug`、`streaming-vt-feedback`、`vsm-filter-loop`、`final-pixel-solar`、`native-surface-frontend`、`native-surface-frontend-production`、`vsm-n3`、`transparency-m2-renderer`、`authored-directional`、`native-phase12`、`m1-native-taa-post-sky`、`m3-virtual-geometry-culling`。不是整个回归清单全绿。新增 [M2 Oracle](../../engine/tests/oracle/m2-surface-directional-vt-gpu.mjs) 验证 `rgba16float` 方向光的受光/本影/中性值、VSM 诊断哨兵、透明与 XeGTAO 共存、VT 命中反馈与分层采样，以及 900 个逻辑纹理采样用例；不能代替长序列画质或大型场景资格。
- **失败保留**：`image-texture-residency` 报 `Image directory transport status/length/encoding mismatch`，工作树没有所需的 `e1-fixtures` / `native-build.json`。M2 Oracle 复用了其中的独立采样数学检查，不等于全驻留链通过。`sssr-phase12-production` 报 `Base emits zero rays while smooth Coat continues`；`native-phase12` 的独立低层检查通过，不能替代这个生产断言。尚无干净的 M3 基线同测，不能认定是既有问题或 M2 回归；继续时优先同条件复现、定位再决定是否修复。
- **整场实测未完成**：原定 Bistro + Dungeon Cooked（GTX 1650 Ti、1920×1080、DPR 1、Scale 1.0、每场 `A1 → B1 → B2 → A2`）在首腿因所需场景 manifest 缺失停在采样前，没有有效帧。之后尝试的 Sponza 在启动等待阶段被叫停，没有进入采样；Dungeon Raw 未启动。交接包保留 [Bistro 首腿预检错误](../performance/2026-11-18-v6/summaries/m2-bistro-A1-preflight.txt) 与 [Sponza 中止汇总](../performance/2026-11-18-v6/summaries/m2-sponza-A1-aborted.json)。不要拿历史 M3 数字、替代场景或局部 Oracle 当作 M2 净收益。不从源码重新 Cook 来替代原输入。
- **接手顺序**：先处理上述两个验收欠项；需要整场测量时先恢复 Bistro 和 Dungeon 实际运行所用的原 Cooked 包并核对资产身份，再用 [原基准 runner](../../validation/labs/architecture-reconstruction/run.mjs) 单腿确认就绪/帧号和退出，之后由接手人决定何时逐腿继续。不要默认启动长时间后台跑测。完成 U5 前，不把 M2 标成全量验收、正式性能达标或全面来源采纳。

### 3.3 续作：保留 Q1 快路径并验证实际收益

- 保留半精度方向光、五点极值早退与远景单层 VT。方向光辐照度写入半精度产品前在 `±65504` 饱和，不增加绑定；VSM 只在非混合远景用四点，混合端点用五点早退／九点补齐。五点一致允许漏掉少量细阴影或亮缝，不当作全核严格等价。VT 非时域远景仍只采一层，改用最近 Mip，取整切换发生在半级而非整数处回跳。
- 普通材质的字面中性切线法线和静态零清漆从 Surface 图移除，保留显式切线输入及可编辑清漆参数。填充 BC 非覆盖纹理内部采用单次硬件双线性，跨边界仍按逻辑尺寸寻址。精确覆盖保留四 load 和 f32 插值。最初把硬件过滤同时用于精确路径，独立 Oracle 得到误差 `0.000104972`，超过原阈值；分离后原测试容差不变，精确路径最大误差 `7.91e-8`，另检硬件路径 360 项、误差不超过一档 R8。
- 新鲜 `build:test`、引擎与示例 `typecheck`、18 项定向契约通过；生产 `build` 首次被系统临时目录权限阻塞，仅切换进程的 `TEMP`/`TMP` 后通过。真实 GPU：`m2-surface-directional-vt`（含非时域远景半级边界）、`sssr-phase12-production`、`native-surface-frontend-production` 通过；`vsm-filter-loop` 在 VSM 改完且未再改动后通过（13,230 项比较）。SSSR 原失败在干净 M3、M2 均复现；夹具改为通过 `appearance_inputs` 编辑自定义图参数，保留全部队列、能量、abort/retry/resize 断言，M2 通过。
- **Dungeon 新基线**：GTX 1650 Ti / Chrome 156 / 1920×1080 / DPR 1 / Scale 1.0 / 默认静止机位，120 帧预热并要求视角收敛。A=`7b84281f`，B=`7e02b45a` 加本节续作（构建指纹 `2c0acfb1dfec` 前缀）；四腿读同一 Playground 发布 `a571326ab78a49bf741fcd9db63f9f6e65c1fe31596e990f1ac24ae861a980eb`。每腿 256 帧普通窗口和 256 个完整 GPU 样本，无页面错误；四腿纹理 owner 释放归零。本轮不与历史不同资产的帧时直接比较。

| GPU 指标 | A1 | B1 | B2 | A2 | 两腿汇总（各侧取两腿统计量均值） |
| --- | ---: | ---: | ---: | ---: | --- |
| 整帧 Production Union P50 | 14.549 ms | 13.238 ms | 13.304 ms | 14.615 ms | **14.582 → 13.271 ms（−9.0%）** |
| 整帧 Production Union P95 | 15.008 ms | 13.697 ms | 13.631 ms | 15.008 ms | **15.008 → 13.664 ms（−9.0%）** |
| NativeSurface / Scope 193 P50 | 2.425 ms | 1.966 ms | 1.966 ms | 2.425 ms | **−18.9%** |
| 方向光 / Scope 299 P50 | 1.769 ms | 0.918 ms | 0.918 ms | 1.769 ms | **−48.1%** |

- FrameGraph 瞬态逻辑峰值 `118,195,200 → 101,606,400 B`（−15.82 MiB），不等价于物理显存峰值。原件在 `.local/validation/v6-m2/continuation/`，前一轮 SSSR 失败保存在 `.local/m2-review-sssr/`。这些为固定机位 GPU 耗时，不外推运动画质、FPS 或跨设备表现。
- **Bistro 资产恢复**：原 A1 因 `D:/models/bistro` 链接目标缺失而停止，失败原件保留。用户恢复的 `master` 工作树 `.local/assets/bistro` 已完整验证（317 文件，`releaseId=0cdefe8ea4c060f0a6e1e3ba07eac3cbca96ec6989817d1877575c8b365a8b29`）；V6 与 M3 基线通过现有目录联接读同一物理目录。V6 短验证在 90 秒预算内完成视角收敛，取得 16 帧普通窗口与 16 个完整 GPU 样本，无页面错误，纹理 owner 释放归零。原件：`.local/validation/v6-m2/continuation/bistro-mounted-20261118-235239/`。这是启动、采样与退出验证，不是 Bistro ABBA。

### 3.4 Bistro 同资产 ABBA

与 Dungeon 同一套 M3/M2 构建、设备、浏览器、尺寸、Scale 1.0 和预热条件；使用 Bistro 默认静止机位，四腿均校验同一份恢复的 Release，视角收敛后每腿采集 256 帧普通窗口和 256 个完整 GPU 样本。四腿零页面错误、纹理 owner 释放归零；采样末 GPU 温度 61/63/63/64°C。原件：`.local/validation/v6-m2/bistro-abba-20261118-235716/`。

| GPU 指标 | A1 | B1 | B2 | A2 | 两腿汇总（各侧取两腿统计量均值） |
| --- | ---: | ---: | ---: | ---: | --- |
| 整帧 Production Union P50 | 18.285 ms | 15.991 ms | 16.187 ms | 18.088 ms | **18.186 → 16.089 ms（−11.53%）** |
| 整帧 Production Union P95 | 19.005 ms | 16.777 ms | 16.581 ms | 18.874 ms | **18.940 → 16.679 ms（−11.94%）** |
| NativeSurface / Scope 193 P50 | 7.406 ms | 6.029 ms | 6.095 ms | 7.274 ms | **−17.41%** |
| 方向光 / Scope 299 P50 | 2.097 ms | 1.376 ms | 1.311 ms | 2.097 ms | **−35.94%** |

FrameGraph 瞬态逻辑峰值同样减少 15.82 MiB。结论只适用于本次固定机位、当前 Q1 画质配置和已验证资产，不等于显示 FPS 或运动画质签收。

### 3.5 离线图像驻留验收与 M2 边界

- 用 `sources.json` 锁定的 libavif `1aadfad9`（1.3.0）、libaom `3b624af4`（3.12.0）及原 zlib、libpng、libjpeg-turbo revision 重新构建本机工具；使用 LLVM-MinGW 23.1.4 / Ninja，不声称与历史 MSVC 二进制逐位相同。工具链命令和哈希见 `.local/extreme-web-asset/native-build.json`。两次构建失败保存在 `D:/tmp/eengine-m2-avif-20261118235846/`（CMake 路径转义）和 `D:/tmp/eengine-m2-avif-20261118235921/`（NASM 路径）；使用纯英文构建路径后通过。原生 codec 冒烟 18 组通过，非法参数仍被拒绝；原脚本生成 14 个 E1 产品及额外 alpha 产品、3 个 E2 NPOT 地址变体，未重新 Cook 场景。
- 夹具恢复后，原 Oracle 仍因使用独立载荷地址而收到 404。仅把测试入口切到既有 `openPackedImageSource`，校验目录和 packed payload 索引后进入同一个生产 `ImageTextureSource`；不增加运行时 fallback，不放宽断言。原失败见 `.local/validation/v6-m2/continuation/image-texture-residency-restored.json`。
- **`image-texture-residency` 真实硬件通过**：9 个 Web 导入、24 个离线原生采样、360 个逻辑采样，BC7/BC5/R8 路径、受保护尾页、异步取消隔离及重试均通过；主视图与查询从不同细页各自在两帧内达到目标，释放后 CPU 准入 credit 与已解码缓存归零。无失败请求、页面错误、scoped 或 uncaptured GPU 错误。原件：`.local/validation/v6-m2/continuation/image-texture-residency-packed.json`。Spark 仅本机 evaluation，不作生产分发授权。
- **M2 模块验收关闭**：Bistro、Dungeon 在同一生产构建指纹 `2c0acfb1dfec` 上完成要求的同资产配对，离线图像驻留检查通过。本轮仅修验证接线，未改变已测生产源码。跨设备、长序列运动画质与全模块组合验收留最终集成；停在 M5 边界。
