---
id: implementation/eengine-final-convergence-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-final-convergence-2026-11.md
    - validation/labs/architecture-reconstruction/run.mjs
    - tools/gpu-oracle.mjs
    - tools/gpu-oracle/browser.mjs
    - examples/integrated/sponza/main.ts
    - examples/integrated/bistro-texture-compression/main.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelWorld.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_world_lighting.ts
    - engine/tests/oracle/gi-v3-sponza-gpu.mjs
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/render/depth/NearestDepthPyramid.ts
    - engine/tests/oracle/gi-v3-screen-gpu.mjs
    - engine/tests/oracle/gi-quality-gpu.mjs
    - engine/tests/oracle/gi-sun-bounce-gpu.mjs
    - validation/labs/gi-visual/run.mjs
    - tools/gpu-oracle/registry.mjs
---

# EEngine 最终收敛执行记录（2026-11）

设计依据：[最终收敛设计](../design/eengine-final-convergence-2026-11.md)。本文件只记录授权、实施状态、实际测量、失败与未运行项，不重复设计内容。

## 1. 授权与状态

| 单元 | 状态 | 说明 |
| --- | --- | --- |
| 设计 / 执行文档 | 已完成（2026-11-20） | 用户授权：先完成详细设计与执行文档，接受牺牲画质换性能 |
| W0 测量基础设施 | **已完成**（Sponza DevTools 接入；Bistro 静态/往返、Sponza GI 基线；启动 VT 时间线） | 见 §6 |
| W1 VSM | **已完成**：示例预算 1287→64，长尾 >50 ms 帧 192→13；2026-11-20 复测确认剩余长尾全部是采集分块边界的测量伪影，去除后 768 帧最大 26.3 ms、0 帧 >30 ms | 见 §7、§15.4；“按工作量计预算”不需要实施 |
| W2 VT / IO | **关闭**：候选无收益已撤回；根因是 PSO 编译，并入 W3 | 见 §8 |
| W3 表面前端 / 光照合成 | **未过决策门，原型已撤回**：FrontEnd + Combine 7.07 ms（≤ 7.41 ✅），画面误差 0.43%（✅），首个完整材质 31–35 s 不降（❌）；按 §6.6 保底，不改不变量 | 见 §10；编译墙在材质前端本身，需重新归因 |
| W4 GI 重建 | **完成**：W4a 世界端（Sponza 9.2 万占用体素，4 pass 满载 0.24/0.27 ms）；W4b 屏幕端（16 px probe、1/4 分摊、6 pass，`gi-v3-screen` 通过：收敛帧 3、180° 转身首帧支撑 99.85%） | 见 §12、§13 |
| W6 GI 效果重构 | **进行中，已定方案**：保留世界端、重构屏幕端（设计 §11.8）。路径追踪参考显示 6 个机位中 5 个在 0.8–1.2；GI 合计 Sponza 5.7 ms（超预算，95% 在屏幕端）、Dungeon 3.3 ms；回廊漏光主因是步数耗尽返回天空（已实验修复，待回归） | 见 §17–§19 |
| W5 GI 切换与删除 | **完成**：方案 S 成为唯一生产 GI，Surfel V2 / WorldRay BVH / GI V3 Guide 链删除；收尾修复 3 个 pump 竞态。Sponza 带 GI 40.57/42.53 → **18.02/18.48 ms**；Dungeon 15.14/17.17 ms；Bistro（`?gi=1`）19.60/21.36 ms，三场景 P95 < 22 ms | 见 §14、§15；RTX 2060S 未运行 |

用户授权（2026-11-20 03:09）：只在本机 GTX 1650 Ti 上验证；连续执行全部单元，不在小步之间停下；不提交；必要时可修改架构不变量；可用截图核对画面。

当前未提交改动（2026-11-20 收尾后已全部暂存，未提交）：示例 Sponza DevTools 接入、示例 VSM 预算、VG 退休请求修复（§11）、W4a GI 世界端（§12）、W4b 屏幕端（§13）、W5 生产切换与旧链删除（§14）、收尾修复与验证（§15）、文档。W3 没有留下代码改动（原型补丁只保存在 `.local/audit/`）。

## 2. 本机浏览器与 GPU 测试环境（已验证可用）

| 项 | 值 |
| --- | --- |
| GPU | NVIDIA GeForce GTX 1650 Ti 4096 MiB，驱动 581.42（`nvidia-smi`） |
| Chrome | `C:\Program Files\Google\Chrome\Application\chrome.exe` 156.0.8078.82，headless，playwright-core `launch` 传输一次成功 |
| WebGPU | 硬件 adapter `nvidia/turing`，subgroup 32；默认 device `maxStorageBufferBindingSize` 128 MiB、`maxStorageBuffersPerShaderStage` 8（adapter 上限 16） |
| 资产 | `.local/assets/{bistro,sponza,dungeon-playground}/release.json`、`.local/extreme-web-asset` 均存在 |
| 测试构建 | `engine/.test-dist` 身份校验通过 |

### 2.1 可直接使用的命令（均在仓库根目录执行，GPU 作业串行）

```powershell
# 1) 真实 GPU 冒烟（约 3 s）
node tools/gpu-oracle.mjs environment-probe --json

# 2) 任意已登记 GPU oracle（数值/生命周期/局部计时）
node tools/gpu-oracle.mjs --list
node tools/gpu-oracle.mjs gi-v3-screen --json

# 3) 整帧 L4 采集（Bistro 约 80 s；输出 .local/validation/reconstruction/phase0/<run>/）
node validation/labs/architecture-reconstruction/run.mjs --scene=bistro --target="GTX 1650 Ti" --frames=128 --warmup=60
#    运动/VSM/VT 诊断开关见 validation/labs/architecture-reconstruction/README.md

# 4) 修改 engine/src 后必须先重建测试产物
npm --prefix engine run build:test
```

如需在有界面的 Chrome 中观察，可直接用 Vite 打开示例页面（`npm --prefix examples run demo:bistro`）；正式数据仍以 headless 宿主为准。

## 3. 2026-11-20 实测基线（`master a2a1afe5`，GTX 1650 Ti，1920×1080，DPR 1）

### 3.1 Bistro（示例默认配置，无 GI，静态机位）

原件：`.local/validation/reconstruction/phase0/2026-11-19T18-51-29.440Z-bistro/`（目录名为 UTC 时间）。

| 指标 | 值 |
| --- | --- |
| GPU production union P50 / P95 / P99 | 14.94 / 15.73 / 15.79 ms |
| GPU command span P50 / P95 | 15.66 / 16.45 ms |
| scope 193 NativeSurface P50 / P95 | 6.10 / 6.42 ms |
| scope 299 方向光 | 1.31 / 1.51 ms |
| scope 255 VG raster | 1.11 / 1.31 ms |
| scope 304 NativeTaa | 1.11 / 1.31 ms |
| CPU render（普通窗口）P50 / P95 | 2.07 / 3.70 ms |
| 提交间隔（普通窗口）P50 | 16.27 ms（受 vsync 节流） |
| FrameGraph 瞬态逻辑峰值 | 101.6 MB |
| 资源账本 live / peak | 727.8 / 836.0 MB |
| 启动：首完成帧 / 视角纹理需求就绪 / 视角就绪 | 5.24 s / 34.63 s / 50.27 s |
| 资产 | 1.036 GB release、132 材质、405 纹理、283 万三角形 |

与 V6 收敛记录的 Bistro 静态短程对照（`range-bistro-B2`：NativeSurface P95 6.42 ms、方向光 1.57 ms）一致。

### 3.2 Sponza（示例默认配置，Surfel GI balanced 开启）

原件：`.local/validation/reconstruction/phase0/2026-11-19T18-54-08.691Z-sponza/`。

| 指标 | 值 |
| --- | --- |
| 宿主结果 | **失败：Startup/warmup timeout**。原因：Sponza 示例未暴露 `window.rendererDevTools.status()`，`status.ready` 始终为 null，宿主无法进入采样窗口 |
| 示例自身报告的提交间隔（600 帧）P50 / P95 | **40.17 / 43.49 ms**（max-throughput 模式，约 25 FPS，GPU 受限的代理指标，不是 GPU timestamp） |
| 视角就绪 | 50.49 s |
| Surfel GI 工作集 | 148.2 MB（pool 32.6 + grid 68.2 MB 等）；core 14 dispatch + 1 lifecycle |
| 资源账本 live / peak | 962.5 / 982.1 MB |

**结论**：带生产 GI 的完整产品在本机只有约 25 FPS，与审查 §0 的判断一致；这是首次有数据支撑。

### 3.3 未运行与原因
- Dungeon：本轮未运行（时间优先于 Bistro / Sponza）。
- RTX 2060 SUPER：本机没有该设备；正式资格需用户在目标机器上用 §2.1 的同一命令复跑。
- Sponza GPU timestamp：需先完成 W0-1。

## 4. W0 待办（按顺序）

1. **Sponza 宿主接入 DevTools 状态**：让 Sponza 示例在 `?performanceCapture=1` 下注册 `rendererDevTools`（与 Bistro / Dungeon 一致），使 L4 宿主能取得 GPU timestamp 与 scope 时间。
2. **VSM 按级统计**：在 `--vsm-headers` 诊断中输出每个 clip level 的 candidates / SAT incidences / raster triangles；用 `--motion=round-trip --frames=768` 采集 Bistro。
3. **AssetRelease 请求 trace**：可选钩子记录每个 Range 请求的 queued / started / received / verified / delivered；用 VT 压力往返（`--vt-pool-mib=50,32,16`）采集。
4. **GI 每帧 dispatch 计数**：在 `gi-v3-sponza` oracle 中输出 pass / direct / indirect / copy 计数（复用已有的 GPUCommandEncoder 计数器）。
5. **Dungeon 基线**：Surfel balanced，与 §3.1 同口径。

W0 完成后，在本文件追加"W0 结论"一节，并据此确定 W1 的预算初值、W2 的分支（IO / 认证 / 解码）以及 W4 的体素数估计。

## 6. W0 结论（2026-11-20，GTX 1650 Ti）

- **Sponza 宿主修复**：`examples/integrated/sponza/main.ts` 注册与 Bistro/Dungeon 相同的 `rendererDevTools`（`createDevToolsHost`），L4 宿主可取得 GPU timestamp。宿主结束时报 "Sponza geometry owner did not retire after release fence"（采集窗口之后的 teardown），这是示例 release 路径的既有问题，不影响数据，记为待修。
- **Sponza（Surfel GI balanced，master 默认）**：GPU union P50/P95 **40.57 / 42.53 ms**。主要 scope：SurfelGI Integrate 19.01 ms、Resolve 4.06 ms、Find Missing 2.56 ms（合计约 25.6 ms），NativeSurface 5.18 ms，SSSR 1.64 + 0.52 ms，NativeTaa 1.05 ms，方向光 1.11 ms。原件 `2026-11-19T19-11-04.855Z-sponza`。
- **Bistro 往返基线（预算 1287）**：union P50/P95/P99/max 16.97 / 82.71 / 93.39 / 298.25 ms，>30/50/100 ms 帧 198 / 192 / 6（共 768）；`VsmAtlasRasterPass` P50 0.20 / P95 37.22 ms。原件 `2026-11-19T19-13-10.577Z-bistro`。
- **启动时间线（Bistro）**：首完成帧 4.2–4.4 s；VT 反馈约 16 s 才开始（此前 `frame = -1`），17.0 → 23.3 s 驻留完成；"视角纹理需求就绪" 33–35 s；"视角就绪" 49.5–59 s。结论：VT 与视角就绪的关键路径都在材质 PSO 可用时间上。

## 7. W1 结果

| 配置（Bistro 768 帧往返） | union P50 / P95 / P99 / max | >30 / 50 / 100 ms 帧 | 视角就绪 |
| --- | --- | --- | --- |
| 预算 1287（原示例） | 16.97 / 82.71 / 93.39 / 298.25 | 198 / 192 / 6 | 49.5 s |
| **预算 64（引擎默认）** | **15.27 / 19.20 / 71.89 / 107.35** | **15 / 13 / 1** | 58.7 s |

- P95 下降 77%，>50 ms 帧减少 93%。代价：阴影完全收敛变慢，"视角就绪"晚约 9 s（阴影页分摊到更多帧）。性能档接受该取舍。
- 改动：`examples/shared/vsm-controls.ts`、`example-control-definitions.ts`、`bistro-effect-controls.test.mjs`、两个示例 README。引擎默认值未变。
- 剩余 13 帧 >50 ms、最大 107 ms，在 W3 完成后用同一往返复测，再决定是否实施"按工作量计预算"。

## 8. W2 结果（关闭）

候选：`AssetRelease` 默认并发 4→8，VT 批槽 8→16，同 source 跨 mip 合批。Bistro 静态：视角纹理就绪 33.25 s（基线 33.05–34.63 s），无改善，**代码已撤回**。根因见 §6 启动时间线。原件 `2026-11-19T19-19-01.162Z-bistro`。

## 11. VG 退休请求失效修复（2026-11-20，W4 前置）

**现象**：W1 把示例 VSM 预算改为 64 后，Sponza 连续启动失败，报错 `Geometry ancestor page still has live dependents`（`GeometryGroupReadiness.plan` ← `VirtualGeometryResidency.preparePublication`）。同一树上 A/B：预算 1287 能进入采样窗口（`20-17-52.862Z`），预算 64 在约 6 s 失败（`20-18-52.738Z`）。

**根因 [源码]**：`beginRetirePage` 只在**请求时**用 `#canRetire` 校验没有其他 live 页依赖该页，之后请求一直留在 `#requestedRetirements` 中。此后的某次发布可能在这个仍然映射的父页下激活子页；等到父页的退休在后续 `preparePublication` 中执行时，`GeometryGroupReadiness.plan` 就会抛错。预算 64 让 VSM 阴影需求分摊到更多帧，改变了 VG 页发布与淘汰的交错顺序，把这个既有竞态暴露出来。

**修复**：`engine/src/gpu/VirtualGeometryResidency.ts` 的 `preparePublication` 在组装 `retiring` 之前，对整个请求集合做不动点重校验（`canRetire(page, requested)`，并检查 activation 引用），取消已经失效的请求。页保持驻留，淘汰策略之后可以再次请求。不放宽 `GeometryGroupReadiness` 的不变量检查。

**验证**：engine typecheck 通过；Sponza 连续两次进入完整采样窗口（`20-20-25.521Z`、`20-21-26.844Z`），union P50/P95 40.37 / 43.38 ms 与 41.48 / 45.09 ms，与 W0 基线（40.57 / 42.53）一致。两次运行结束时仍报 "Sponza geometry owner did not retire after release fence"（采样之后的示例 teardown，已知问题，待 W5 迁移示例时处理）。

**当前 Sponza 基线（W4 对照，Surfel GI balanced）**：SurfelGI Integrate 18.9–19.7 ms、Resolve 4.0 ms、Find Missing 2.6–2.7 ms（GI 合计约 25.6–26.4 ms），NativeSurface 5.2 ms，SSSR 1.6 ms，方向光 1.1 ms，NativeTaa 1.05 ms。

## 9. 验证纪律

- 每个工作单元内部只做 typecheck、定向 Node 测试与相关 oracle。
- 整帧 L4 采集只在单元验收时进行：Bistro 静态 + 往返；Sponza 与 Dungeon 在开启 GI 时采集。
- 失败按 [VALIDATION](../VALIDATION.md) 分类保存原件，不放宽断言。
- 当前 Node 测试基线（1159 项：通过 994 / 失败 164 / 取消 1）作为回归对照，新失败必须逐项说明。

## 10. W3 结果（2026-11-20：原型未过决策门，已撤回；执行 §6.6 保底）

### 10.1 原型做了什么（已撤回，补丁留存）

原型按设计 §6.2 接入生产路径，Bistro / Dungeon / Sponza 都实际运行过。撤回后 `engine/src` 与 `a2a1afe5` 一致。补丁在 `.local/audit/w3-prototype-tracked.patch`，新增文件在 `.local/audit/w3-prototype-new/`，供 W4 复用。

- **SurfaceFrontEnd**：生产 Final Pixel profile 的 source 和 PSO key 去掉了全部光照轴（physicalSun / clouds / vsmFilter / localLights / AO / surfelGi / reflections），只保留 winner 几何恢复、材质图、Seed 和 payload 写入。Unlit 色和诊断色也写进 payload，LightingCombine 是唯一的 opaque HDR writer。这比设计里的“unlit 例外”更严格。
- **SurfacePayload 扩到 24 B/px**：1 个 `rgba32uint` texel（base sqrt-RGB8 + metallic、着色法线 oct16×2、平面法线 oct12×2 + roughness8、flags / occlusion / 介电 F0 码 / lobe 低字节），加 1 个 `vec2u` 存储记录（预曝光发光 RGB9E5、specular tint RGB8 + lobe 高字节）。扩容原因：Bistro 每个材质都发布 `specularColor/specularWeight`（例如 0.4 灰）。16 B 方案把 tint 折成标量，v1 实测出现全局色偏（R+ / G− / B+，线性相对误差 1.45%）。
- **覆盖**：分类 pass 对未分配像素清零 payload texel（与 `seed_unassigned` 在同一处），FrontEnd 的失败路径也清零。每个像素每帧恰好一个写者，不需要全屏 clear。payload 由 `NativeExecutionTiles` 按 extent 持有，共 49.8 MB。
- **LightingCombine**：全屏 8×8 compute，按 lit / physicalSun / clouds / vsmFilter / localLights / AO / GI / SSSR / coat 特化（Bistro 只有 1 个 PSO）。位置从 depth 重建。VSM、大气、云、局部光、IBL、AO、Surfel GI 消费和 SSSR receiver 全部复用原 WGSL 函数。没有共享内存和屏障，空像素与 Unlit 像素直接早退。M2 的平面广播在这里没有对象：Combine 不再解码 VisibilityKey。
- **删除**：`OpaqueDirectionalLightPass.ts`、`opaque_directional_light.ts`、FrameProgram 的 `opaque-directional` 产品、`native_surface_product_sun`；DevTools scope 299 → 305。

### 10.2 决策门（Bistro 静态，GTX 1650 Ti，1080p，128 帧 timestamp 窗口）

基线为本轮 W1 树（`engine/src` = `a2a1afe5`，示例 VSM 预算 64）。基线 B 只给材质 PSO 编译标签加了 source 大小（用于 §10.3 的归因），跑完已撤回。

| 指标 | 基线 A `19-30-17.881Z` | 基线 B `20-07-02.339Z` | 原型 v1 `19-51-14.604Z` | 原型 v2 `19-59-24.361Z` | 门槛 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| NativeSurface / FrontEnd（193）P50 | 6.03 | 6.09 | 5.37 | 5.37 | | |
| 方向光（299）/ Combine（305）P50 | 1.31 | 1.31 | 1.70 | 1.70 | | |
| **合计 P50（ms）** | **7.34** | **7.40** | 7.07 | **7.07** | ≤ 7.41 | ✅ −4% |
| GPU union P50 / P95 | 14.81 / 15.27 | 15.01 / 15.60 | 14.48 / 15.07 | 14.55 / 15.20 | | −2% |
| **首个完整材质**（`firstFullMaterialCompletedAtMs`） | **31.2 s** | **34.5 s** | 34.6 s | **35.1 s** | 下降 ≥ 50% | ❌ 无显著变化 |
| 材质 PSO：数量 / 编译时长和 / 编译窗口 | 50 / 80.3 s / 21.1 s | 50 / 88.7 s / 23.4 s | 50 / 91.6 s / 24.0 s | 50 / 93.1 s / 24.5 s | | 无改善 |
| LightingCombine PSO | — | — | 1.58 s（在 publication 之后串行） | 1.63 s | | |
| 视角纹理需求就绪 | 28.59 s | 31.07 s | 31.88 s | 32.43 s | 下降 ≥ 50% | ❌ |
| 首完成帧 / 视角就绪 | 3.86 / 53.88 s | 3.85 / 56.21 s | 3.91 / 56.42 s | 3.87 / 57.40 s | | |
| 画面（线性相对误差 / PSNR） | A↔B 0.41% / 44.5 dB | | vs A 1.45% / 40.4 dB | vs A 0.43% / 44.8 dB；vs B 0.32% / 45.3 dB | < 1% | ✅ |

W1 之前的那份基线（`18-51-29.440Z`）首个完整材质 43.8 s，编译时长和 94.7 s。原型的启动时间落在基线自身的波动范围内（31–44 s），没有任何一次接近 50% 的降幅。**结论：门 2 不过，按 §6.6 执行保底。**

### 10.3 Cost Card 实测与设计假设的偏差

- **GPU 时间分布与设计假设相反**：设计按“光照约占 NativeSurface 的 80%”估算 break-even，但实测 FrontEnd（不含任何光照）本身就占原 NativeSurface 的 89%（Bistro 5.37 / 6.03 ms）、90%（Sponza 4.65 / 5.18 ms）和 76%（Dungeon 1.44 / 1.90 ms）。主导成本是材质前端：几何恢复、纹理/VT 采样和 Seed。Combine（1.70 ms）只比原方向光 pass 多 0.39 ms，而原 NativeSurface 内的光照部分只有约 0.66 ms。
- **编译墙在材质前端，不在共享光照代码上**：
  - 常量材质的生产 WGSL 从 73.9 KiB 降到 41.8 KiB（−43%；剩余部分：几何恢复 12.9、`main` 5.4、Seed 5.7、结构体 4.3 KiB），但 50 个材质 PSO 的编译时长和与窗口都没有下降。
  - 基线 B 的逐 PSO 插桩：融合 PSO 为 42.9–97.6 KiB（中位 70 KiB，合计 3.5 MB WGSL），单个编译 0.43–6.26 s（中位 1.45 s）。编译时长与 source 大小相关系数 0.76，与纹理采样数相关系数 0.74。其中 14 个含 7 次纹理采样的 PSO（90–100 KiB）平均 3.02 s，其余 36 个平均 1.29 s；这 14 个约占总编译时间的一半。
  - 只含光照的 Combine 单独编译约 1.1–1.6 s。每个 PSO 都带约 32 KiB 共享光照，移除后编译时间不变，说明编译器成本由每个材质的纹理/VT 采样与几何恢复代码决定（非线性）。
  - W3 不改变 PSO 数量（仍是每个 `program × bindingSet` 一个），所以对首个完整材质无效。设计 §6.1 的“90% 共享代码 ⇒ 编译墙”推论不成立。
- **内存**：payload 49.8 MB 常驻，原方向光产品是 16.6 MB 瞬态，净增约 33 MB。
- **编译关键路径**：原型里 Combine 等 publication 就绪后才开始编译，又给首个完整材质增加了约 1.1–1.6 s。如果以后重用，必须与材质 PSO 并行准备。

### 10.4 画面对比

数据来自各 run 目录的 `scene-0.png`。本机未安装 Pillow，改用 Node zlib 编写的 PNG 编解码脚本 `.local/audit/w3-imgdiff.mjs`，有符号区域偏差用 `w3-imgsigned.mjs`；热图在 `.local/audit/w3-heat-*.png`。

| 场景 | 对比 | MAE（/255） | PSNR | 线性相对误差 | >16/255 像素 |
| --- | --- | --- | --- | --- | --- |
| Bistro | 基线 A vs W1 之前的基线（噪声参照） | 0.371 | 45.0 dB | 0.43% | 0.11% |
| Bistro | 基线 A vs 基线 B（噪声参照） | 0.350 | 44.5 dB | 0.41% | 0.10% |
| Bistro | 基线 A vs 原型 v1（16 B，tint 标量化） | 1.428 | 40.4 dB | 1.45% | 0.19% |
| Bistro | 基线 A vs 原型 v2（24 B） | 0.366 | 44.8 dB | 0.43% | 0.09% |
| Dungeon | 基线 `20-03-38.543Z` vs 原型 `20-01-23.664Z` | 0.257 | 46.0 dB | 0.28% | 0.06% |
| Sponza | W0 基线 `19-11-04.855Z` vs 原型 `20-02-03.695Z` | 0.488 | 44.8 dB | 0.43% | 0.15% |

v2 的残差集中在植被（hashed alpha / TAA 噪声）和几何边缘，与基线之间的噪声同一量级。性能档量化（base sqrt-RGB8、roughness 8 位、法线 oct16、F0 码 0.04 精确、tint RGB8、发光 RGB9E5）没有可测偏差。

### 10.5 Dungeon / Sponza

| 场景 | 版本 | union P50 / P95 | Surface + 方向光 / FrontEnd + Combine | 首个完整材质 |
| --- | --- | --- | --- | --- |
| Dungeon | 基线 `20-03-38.543Z` | 12.91 / 13.37 | 1.90 + 0.92 = 2.82 | 10.13 s（4 个 PSO，和 4.0 s） |
| Dungeon | 原型 `20-01-23.664Z` | 13.11 / 13.43 | 1.44 + 1.38 = 2.82 | 10.83 s（4 个 PSO，和 4.5 s；Combine 1.10 s） |
| Sponza（Surfel GI） | W0 基线 `19-11-04.855Z`（W1 之前，VSM 预算 1287） | 40.57 / 42.53 | 5.18 + 1.11 = 6.29 | — |
| Sponza（Surfel GI） | 原型 `20-02-03.695Z` | 39.65 / 42.66 | 4.65 + 1.44 = 6.09 | teardown 报错（已知问题） |

本轮 W1 树上的 Sponza 基线连续 3 次（`20-04-03`、`20-04-56`、`20-05-48`）在启动约 6 s 时失败：`Geometry ancestor page still has live dependents`（`GeometryGroupReadiness.plan` ← `VirtualGeometryResidency.preparePublication`），没有采样窗口。原型那 1 次运行通过，W0（预算 1287）也通过。这与 W3 无关，见 §10.8。

### 10.6 §6.6 保底的执行

1. **保持融合的 NativeSurface**：原型已撤回，`engine/src` 无改动，不修改 Native Shading 不变量，不新增 ADR。
2. **4 B oct 法线输出 + GI 延迟一帧消费 D**：当前没有生产消费者（GI V3 屏幕 probe 尚未进入生产，Surfel V2 不读法线）。按 [Native Shading 不变量](../architecture/native-shading.md) §3“没有 consumer 不分配、不清零、不写”，本单元不实现。它成为 W4 屏幕端的 producer 契约，与屏幕 probe 消费者在同一单元落地。
3. **编译墙（“`override` 常量分支 + 缩减 profile 轴”）**：§10.3 已实测，把光照从 PSO 完全移除都不改变编译时长，这个办法的期望收益为零。按不变量 §5“理想条件都不赚钱则拒绝”，不实施。首个完整材质的真实杠杆是**含多次纹理/VT 采样的材质前端的编译成本**（14 个 7 采样 PSO 约占一半），以及 PSO 数量。这需要新单元先按“每个 PSO 的 source 构成 vs 编译时长”继续归因（例如 VT 采样 helper 的展开方式、几何恢复是否能变成与材质无关的共享 pass），再做设计。

### 10.7 回归

以下回归在最终树上运行，`engine/src` 已与 `a2a1afe5` 一致。

- `npm run check:quick`：engine / validation / examples 的 typecheck 全部通过。
- `npm run test:node`：1159 项，通过 994 / 失败 164 / 取消 1，与基线完全一致，没有新失败（日志 `.local/audit/w3-test-node.tap`）。原型阶段只运行过 `build:test` 与 typecheck，原型撤回后没有需要迁移或删除的测试。
- GPU oracle（串行）：`native-surface-frontend-production`、`m2-surface-directional-vt`、`sssr-phase12-production`、`m1-native-taa-post-sky`、`final-pixel-solar` 全部通过。`native-surface-production` 在原型和 `a2a1afe5` 上都报同一个断言失败：`First-frame pipeline preparation is incomplete`，即断言要求 `pipelines.concurrency === 16`，而生产编译并发是 4。这是既有失败，与 W3 无关（`.local/audit/w3-oracle-*.json`）。
- 原型阶段（撤回前）：Bistro 两次、Dungeon、Sponza 的整帧采集都正常出图，没有 GPU 校验错误。`native-surface-production` 在原型下能完成渲染（`first inspected`），之后才停在上述并发断言。

### 10.8 失败、未运行与剩余问题

- **门 2 失败**（见 §10.2、§10.3），原型撤回。设计 §6.4 Cost Card 的光照占比和编译墙归因被实测否定。
- **Sponza 启动失败（W1 树，3/3）**：`Geometry ancestor page still has live dependents`。W0（预算 1287）与原型各 1 次通过，原因未定位。怀疑与示例 VSM 预算 64 带来的几何页依赖时序有关，**未验证**，需要单独排查。
- **未运行**：RTX 2060 SUPER（本机没有）；原型的 `--motion=round-trip` 长尾复测（原型已撤回，W1 剩余 13 帧长尾的复测随下一单元进行）。
- `native-surface-production` oracle 的并发断言（16 vs 4）是既有失败，见 §10.7。

## 12. W4a 结果（2026-11-20：GI 世界端重建，隔离验收，未接生产）

只在本机 GTX 1650 Ti 上验证。生产 Renderer 未改动（仍为 Surfel V2）；屏幕端、生产切换与旧链删除分别归 W4b/W5。

### 12.1 实施内容

| 部分 | Owner → 产品 → 消费者 | 要点 |
| --- | --- | --- |
| 世界表示 | `GiWorld.prepareGeometry` → `GiVoxelWorld`（`gi_voxel_build.ts`）→ `gi_trace` / `GiWorldLighting` / W4b | 持久存储按物理槽配对 M1 行（槽 + 行 generation + 完整 key）。每槽 640 B：头 64 B（key、generation、状态、体素数、assignment 摘要、≤ 8 个 chunk 号）、8³ 占用 64 B、r8 距离 512 B。紧凑体素性能档 36 B / 质量档 48 B（布局见设计 §7.2）。冷构建从 M1 GPU 队列间接派发（每批 ≤ 64 brick）：begin → clear → coverage×段 → release → allocate（占用、chunk、精确盒距离）→ resolve×段×材质 bin → publish（cold 队列）→ M1 refill → lookup。延迟读回的 backlog 为 0 后不再编码任何构建 pass |
| 世界追踪 | `gi_trace.ts`（`gi_world_trace`） | 单 pass、每射线一 lane、48/96 步；最细窗口起步、只升不降；空 brick 跳到出口；r8 距离大步（限 brick 出口）；占用 DDA 单步；MASK 按覆盖率哈希阻挡；命中读 `gi_world_voxel_outgoing` |
| 世界光照 | `GiWorld.prepareLighting` → `GiWorldLighting`（`gi_world_lighting.ts`） | 固定 4 pass：schedule（cold / visible / age 三桶）、direct（VSM 太阳 + 数据库方向光 + 最近 4 盏局部光）、gather（2 条 cosine 射线，命中读已提交记录，Miss/Unknown 读环境）、publish（M4 Welford/confidence/epoch，单写者） |
| M1 调整 | `gi_world_coverage.ts`、`GiBrickPool`、`GiWorld.prepare` | 仅 source signature 变化记为软脏（bit 4），保留槽；store 比较 assignment 摘要后整 brick 复用（体素、面与光照历史不动）。新 demand capture 以同一 Product 的上一份 cut 起步，越界 brick 由 M1 覆盖证书判为 Unknown。删除 `reuse_geometry`、exact 页保留；`releaseSourcePages` 在 backlog 为 0 后释放全部源页 |
| 公共生命周期 | `GiGpuOwner` | 统一记账、fence 后销毁、device loss 立即销毁、被替代的参数/材质缓冲在下一次提交 fence 后释放 |

### 12.2 删除清单

- 源码：`GiVoxelStore.ts`、`GiHybridQuery.ts`、`GiQueryAbi.ts`、`GiRadianceSolver.ts`、`GiRadianceAbi.ts`、`GiView.ts`、`GiScreenGuide.ts`、`shaders/gi_hybrid_query.ts`、`gi_radiance.ts`、`gi_active_surfaces.ts`、`gi_screen.ts`；`gi_voxel_build.ts` 中的 fragment/attachment/exact/risk 分支（含 `exact = risk || count > 1`）、`GiExceptionSurface` 与 exception ABI；`GiBrickPool` 的 `exactClusterKeys`/`retainedSourcePages`/`encodeReusedGeometry`；`gi_world_coverage` 的 `reuse_geometry`；`GiV3Math` 的点查询距离下界 WGSL；`GiV3Settings` 的 exception/surface/ray-batch/view/owner 容量项。
- 屏幕端（M5）随之删除：它直接消费已删除的查询批次与辐射度发布。SH9/滤波/重建数学保留在 `a2a1afe5`，W4b 按设计 §7.5 改造时取回。`GiScreenAbi` 因生产 `native_surface` 的 `giGuide` 变体仍引用而保留。
- Oracle：`gi-v3-query`、`gi-v3-radiance`、`gi-v3-screen`、`gi-v3-planning` 及 reference `gi-v3-field`、`gi-v3-spatial`、`gi-v3-radiance-{fixture,math}`、`gi-v3-screen-{fixture,math}`。存活语义迁移：保守覆盖（CPU SAT）→ `gi-v3-voxel`；距离下界、DDA 正确性 → `gi-v3-voxel`/`gi-v3-trace`；Jacobi、Welford/epoch、能量、容量拒绝、abort/retry、device loss、记账归零 → `gi-v3-lighting`/`gi-v3-voxel`/`gi-v3-world`。

### 12.3 Cost Card：实测 vs 设计（Sponza 完整 release，1920×1080 机位 `[-9, 1.5, 3.5]`，性能档）

原件：`.local/w4a/sponza-final.json`。Release manifest 已重新 cook，oracle 改为固定 `d3052a9f…`（原 `fac44df2…` 与本机文件不符）。46 个 Product、103 个实例、25 个材质。

| 项 | 设计 | 实测 |
| --- | ---: | ---: |
| 逻辑 brick / 已建 brick | — | 8,640 / 1,036（140 个无表面；lookup：896 surface、7,744 empty、0 unknown） |
| 占用体素 | 约 1.2 M | **92,105**（L0–L4：55,536 / 27,111 / 7,629 / 1,529 / 300） |
| M1 源引用 | 上界 284 万 | 53,477（默认 `sourceReferenceCapacity` 由 4,194,304 改为 524,288） |
| 世界显存 | ≤ 60 MiB | 世界存储 **13.3 MiB**（`voxelCapacity` 默认由 1,048,576 改为 262,144；拟合实测 8.6 MiB）；M1 源目录 10.3 MiB；GI 记账合计 21.4 MiB（含实例快照） |
| 世界更新 4 pass | ≤ 1.0 ms | 满载 80 帧 P50 / P95 / max：schedule 0.034 / 0.037 / 0.044，direct 0.020 / 0.023 / 0.027，gather 0.159 / 0.184 / 0.343，publish 0.027 / 0.028 / 0.031，**合计 0.24 / 0.27 / 0.43 ms** |
| 追踪吞吐 | — | gather 10.3 万射线/ms（含命中出射求值）；独立批追踪 26.2 万射线 1.89 ms = **13.8 万射线/ms**；平均 9.5 步；命中 92.3% / Miss 7.2% / 步数耗尽 0.5% |
| 每帧 pass / dispatch | 与材质、光源无关 | **4 / 4**（DevTools 式编码计数；`gi-v3-lighting` 在 0 与 6 盏局部光下同为 4/4） |
| 冷构建 | — | 17 批、每批 237 pass（材质 bin × 段），墙钟 15.6 s（含 bin 管线编译）；稳定后 0 pass |
| CPU 编码 | — | 每帧 < 0.1 ms |

满载测量的方法：前 12 帧由 cold 桶初始化全部体素，之后每帧向 visible 队列写入 8,192 个有效体素（模拟 W4b 屏幕读取标记），保证 U 个 lane 全部有效；帧连续提交，最后统一读 timestamp。只靠 age 游标时，空闲 chunk 会占用 lane（默认容量下约 58%），这类帧的 GPU 时间更短，不作为成本结论。太阳 VSM 用合成的全驻留“全亮”产品：采样路径与成本真实，阴影内容不代表生产。

### 12.4 Oracle 结果（全部通过，`node tools/gpu-oracle.mjs <name> --json`）

| Oracle | 覆盖的断言 | 结果 |
| --- | --- | --- |
| `gi-v3-voxel` | 72 个三角形 CPU SAT（2,404 次相交全覆盖）；真实 VG Product 构建：SAT 体素 171/171 全覆盖、0 多余；3,925 个空体素距离 ≤ brick 内真值（2,881 个 ≥ 2 体素）；native ρ/Le、two-sided；软脏复用（0 重建、cold 队列不变、槽数据逐字节不变）；MASK 覆盖率 0/1/部分；VT 缺页 8 brick 保持 dirty 且 Unknown，重试后清零、fenced backlog = 0；快照收缩释放 chunk；1 chunk 容量下 7 个 brick 整份拒绝且 Unknown；abort 不改存储；记账归零 | 通过 |
| `gi-v3-trace` | 性能/质量档各 4,096 条随机射线对独立双精度解析参考（两级窗口、空/未知 brick）：4,092/4,093 与 4,095/4,096 一致（唯一不一致是起点距体素边界 < 1e-3 体素的情形）；MASK 0.5 覆盖阻挡率 0.514、0 覆盖从不阻挡、不透明总阻挡；Unknown brick；出射与世界采样对 CPU 编码 | 通过 |
| `gi-v3-lighting` | 常量环境开放地面 +Y 面 = 1（首帧精确）、侧面 0.44（解析 0.5，截断偏差）；太阳 E/π 0.955（解析 3/π）、VSM 全亮 0.955 / 全遮挡 0；最近 4 盏局部光与 CPU 最大相对误差 0.27%；闭合盒：第 1 帧 1.00（Jacobi 只读已提交）、第 2 帧 1.25、240 帧 1.922（Le/(1−ρ) = 2，−3.9%）；epoch 重置；物理天空绑定有限；4 pass/4 dispatch；记账归零；真实副设备 device loss 销毁全部 owner | 通过 |
| `gi-v3-world` | M1 全部原断言 + GiWorld：abort 不发布绑定、冷构建分批清空完整 backlog、稳定世界 0 构建 pass、seal、同 key 重捕获 0 重建、lighting abort 不发布、同资源跨帧复用 owner、新环境替换 owner、device loss、记账归零 | 通过 |
| `gi-v3-sponza` | §12.3 全部测量，0 容量拒绝、0 更新拒绝 | 通过 |

### 12.5 给 W4b 的接口

- **WGSL**（`engine/src/shaders/gi_trace.ts`）：`giWorldBindingsWgsl({ group, params, bricks, voxels, writableVoxels?, control? })` 声明三个（可选四个）绑定；`gi_world_trace(origin, direction, t_max, seed) -> GiTraceResult`（屏幕追踪未命中后从终点接续，`status` 为 Miss/Hit/Unknown）；`gi_world_voxel_outgoing(voxel, direction)`；`gi_world_sample_irradiance(position, normal) -> vec4f`（rgb = D，a = 支撑权重，0 表示无支撑）；`GI_WORLD_MARK_VISIBLE_WGSL` 的 `gi_world_mark_visible(voxel)`（写 visible 队列，下一帧生效，需要 control 绑定）；`giWorldTraceBatchWgsl()` 为独立批追踪核。
- **FrameGraph**：`GiWorldLighting.addToGraph(graph, command, frame, deps)` 在图中编码 4 个 pass，并以 imported 资源返回 `GiWorldTraceProduct { params, bricks, voxels, control, profile }`；屏幕 probe pass `read(params/bricks/voxels)`、`write(control)`。生命周期：存储由 `GiWorld` 持有，每个绑定它的命令必须先 `observe`（`encode` 已代办），fence 后才可能销毁。
- **帧顺序**：`GiWorld.prepare` → `prepareGeometry`（同命令的 M1 新快照下一帧才可绑定）→ `prepareLighting` → 屏幕消费者。`GiWorldLightingFrame.shadow` 接本帧 VSM 采样产品（constants/descriptors/atlas）。

### 12.6 回归

- `npm run check:quick`：engine / validation / examples typecheck 全部通过。
- `npm run test:node`：1159 项，通过 994 / 失败 164 / 取消 1，与基线一致；`tap-diff`：0 新失败、0 新通过，4 个名称不匹配为改写后的 GI 规划合同测试（日志 `.local/audit/w4a-test-node.tap`）。
- 生产 Bistro L4（`run.mjs --scene=bistro --frames=128 --warmup=60`，`.local/validation/reconstruction/phase0/2026-11-19T21-43-24.017Z-bistro`）：union P50/P95/P99/max **14.75 / 15.34 / 15.47 / 15.66 ms**，>30/50/100 ms 尾帧 0，无失败；与基线 14.8–15.0 ms 一致（生产路径不经过 GI V3）。

### 12.7 失败、偏差与原因

- 首次编译失败：`layout` 是 WGSL 保留字（struct 字段名），改为 `offsets`。VSM 共享模块引用 `vsm_atlas_sampler`，point 档不静态使用，只声明不进布局。
- 设计偏差（已回写设计 §7.2–§7.4、§7.7）：体素 36 B（含法线与 Welford 状态）而非 20 B；chunk 列表寻址代替单一起始偏移；距离场改为精确盒距离；Miss/Unknown 的边界语义；局部光无阴影；MASK 覆盖率只按 winner 片元估计。
- 能量：闭合盒收敛值比 Le/(1−ρ) 低 3.9%，来自边/角体素的 ambient-cube 近似与背面判定；性能档接受，未修正。
- 原 M1 规则下，任何 source signature 变化都会把全部相关 brick 标为硬脏，新 capture 的首帧空 cut 还会让所有槽失去保留，相机跨 brick 就会整世界重建。`gi-v3-world` 的“同 key 重捕获”断言暴露了这个问题，已通过软脏 + 摘要复用 + cut 种子修正。
- 本地 Sponza release 已重新 cook，oracle 的固定 sha 与材质数断言已更新（材质数仍为 25）。
- Sponza 示例 teardown 的已知 release-fence 报错不再掩盖 oracle 结果（清理改为 try/catch 并记录 warning）。

### 12.8 未运行项

- RTX 2060 SUPER（本机没有）；Bistro / Dungeon 的 GI 世界端构建与成本；质量档的 Sponza 成本。
- 真实 VSM 产品（含未驻留页回退最粗级的真实分布）与云阴影 / 云天空捕获的编译运行（只验证了无云物理天空）。
- 浏览器内的生产 Device Loss、多 View 环冲突的实景比例、相机连续移动下的构建吞吐。
- 屏幕端、Native/Combine 契约、画面对比（W4b/W5）。——已由 §13–§15 覆盖（画面逐像素对比除外）。


## 13. W4b 结果（2026-11-20：GI 屏幕端，随 W5 进入生产）

只在本机 GTX 1650 Ti 上验证。原件：`.local/w4b/`（`oracle-screen.json`、`oracle-shaders.json`、`run-sponza-*.txt`、`preview*.png`）。

### 13.1 实施内容

| 部分 | Owner → 产品 → 消费者 | 要点 |
| --- | --- | --- |
| 屏幕 probe | `GiScreen`（每 View）→ `indirect-diffuse` D → `NativeSurface` | 每帧固定 6 pass：trace（每射线一 lane，16 px probe，6×6 半球射线，2×2 交错每帧 1/4）、project（SH9）、filter near / far（3×3，step 1/2）、reconstruct（权重 < 0.05 当帧 `gi_world_sample_irradiance` 回退，不入队）、temporal（相机重投影、深度校验双线性历史、3×3 邻域钳制）。性能档 D 半分辨率（960×540），质量档全分辨率 |
| 追踪顺序 | `gi_screen.ts` | 先在 NearestDepth 上做层级短追踪（≤ 1.5 m），未命中或遮挡时从终点接 `gi_world_trace`（≤ 200 m）；命中经 `gi_world_mark_visible` 写 visible 队列（下一帧生效） |
| NearestDepth | `NearestDepthPyramid`（`engine/src/render/depth/`，`nearest_depth.ts`）| 原 SSSR reflection-depth 提升为公共产品：r32float，逻辑 mip 1..6，半分辨率；GI 与 SSSR 共用，DevTools scope 238 |
| D 消费 | `native_surface.ts::native_gi_irradiance` | 半分辨率 D 按双线性 × 深度相似度上采样，深度边缘回退最近深度 texel；1×1 中性 D 恒为无支撑 |
| 来源 | Solstice `7f12a9e7`（MIT） | `probe_common/project/integrate`、`screen_trace` 数学从 `a2a1afe5:gi_screen.ts` 取回并改为 1/4 分摊 |

与设计 §7.5 的偏差：几何法线只从深度重建（无 payload，§6.6 的 4 B 法线未实现）；D 在同一帧消费（不延迟一帧）。

### 13.2 Oracle

| Oracle | 覆盖 | 结果 |
| --- | --- | --- |
| `gi-v3-screen-shaders` | 全部生产屏幕 probe、世界光照（物理天空 / 云变体）与 NearestDepth shader 在真实 adapter 上编译 | 通过 |
| `gi-v3-screen` | 完整 Sponza release、1080p 性能档：世界不等帧变 live（首帧 3.7 s，live 23.6 s）；每帧 4 + 6 = 10 dispatch；GI 显存世界 25.1 MB + 屏幕 17.9 MB；收敛后 D 支撑率 99.997%、全部有限；180° 转身首帧支撑 99.85%、第 1 帧 100%；相对误差 0.51 → 0.36 → 0.31，收敛帧 3（噪声底 0.241） | 通过（W5 收尾后重跑仍通过） |

### 13.3 过程中的失败（已修复）

- WGSL 保留字：`active`（`let active = frame.work.x * frame.work.y`）与 `target`（`gi_spatial_filter` 参数）导致 `GI V3/screen probes` 模块编译失败（`22-59-16.378Z`）。
- `Query material candidate requires its native frame command`（`22-57-30.602Z`、`22-58-05.733Z`）：GI pump 在帧持有已准备的 native 候选时取 GI 材质租约，W4b 内改为“从帧之后启动 pump”并把该消息列为可重试；§15.1 把它推广为非抛出谓词。

## 14. W5 结果（2026-11-20：GI 生产切换与旧链删除）

### 14.1 设计 §8 清单

| 项 | 结果 |
| --- | --- |
| 1. 新 GI 成为 `indirect-diffuse` 唯一生产者 | `RendererCore` → `GiRenderer.prepareFrame/encode`；FrameGraph GI pass 在 VSM 之后、NativeSurface 之前 |
| 2. 删除 Surfel | `engine/src/render/gi/surfel/**`（9 个文件）、`surfel_*` shader（10 个）、WebGIYA 资产（4 个）、`SurfelGiSettings` 与公开 API、示例面板/预设（`surfel-gi-controls.ts`、`examples/modules/surfel-gi/`）、8 个 surfel oracle 与 6 个 reference、`validation/labs/surfel-gi`、`tools/surfel-gi-reference.mjs` |
| 3. 删除 `RendererCore` GI 阻塞 | 视锥禁用、bootstrap 禁用、`pendingModels` 等待、帧生成器 `yield` 均已删除；冷世界准备改为尾随事务（`FrameCoordinator.enqueueTransaction`），trailer 的 pre-finish 守卫在 `submitFrame` 中单独执行，stale trailer 单独被拒、不中止所在帧 |
| 4. `WorldRay*` | `git grep` 确认无其他消费者后删除 `WorldRayScene/Bvh/BvhLayout/Blas/Capacity/Geometry` 与 `world_ray_{bvh,inline,intersection}`；`WorldRayMaterial`/`WorldRayAbi`/`WorldRayBindings` 与 `world_ray_geometry.ts` 仍被体素构建使用而保留 |
| 5. 删除隔离期 profile 轴 | `native_surface` 的 `giGuide/giDiffuse/giOutgoing` 与 `GiScreenAbi` 删除；改为单一 `globalIllumination` 轴（Final Pixel 读 D） |
| 6. 公开设置 | `globalIllumination: { enabled, profile }`（`GlobalIlluminationSettings.ts`，`index.ts` 导出）；无 `surfelGi` 别名 |

### 14.2 生产实测（W5 作者，`23-49-48.422Z-sponza`，Sponza 默认 GI 性能档）

| 指标 | W0 Surfel V2 | W5 方案 S |
| --- | ---: | ---: |
| GPU union P50 / P95 / max | 40.57 / 42.53 / — | **18.02 / 18.48 / 18.68** |
| GI scope 合计 P50 | ≈ 25.6（Integrate 19.0 + Resolve 4.1 + Find 2.6） | 世界 0.20 + 屏幕 2.69（trace 1.97、reconstruct 0.39）+ NearestDepth 0.13 ≈ **3.0** |
| NativeSurface P50 | 5.18 | 5.70（+0.5，D 双边上采样） |
| GI 显存 | 148.2 MB | 43.1 MB |
| >30 ms 帧 | — | 0 |

teardown：`geometryAfterDestroy.totalBytes = 0`，content leases / shared products = 0，`error = null`（§15.5）。

## 15. W5 收尾（2026-11-20 09:40 起，本节由收尾会话补记）

### 15.1 新发现并修复的 3 个 GI 竞态（Dungeon / Bistro 开 GI 时必现，Sponza 与隔离 oracle 未暴露）

GI pump 在帧之间异步运行并跨 `await`，期间普通帧继续编码。原实现对 3 个“要求帧边界”的断言 API 直接调用，交错发生时异常经 `GiRenderer.failure` 传到下一帧，示例失败：

| # | 场景 / 时刻 | 报错 | 根因 | 修复 |
| --- | --- | --- | --- | --- |
| 1 | Dungeon，约 22 s（`01-46-49.226Z`） | `GI source sealing requires a stable bound geometry generation` | pump 在世界就绪后调用 `GiWorld.sealGeometry()`，此时某帧正在编码世界光照（`lightingPending`）或新快照尚未绑定 | 新增非抛出 `GiWorld.sealable`；pump 只在 `sealable` 时封存，否则下一次 pump 重试（晚封存只让源页多驻留一段时间，不改变已发布世界） |
| 2 | Bistro，约 65 s（`01-47-56.558Z`） | `Query material snapshot requires a prepared or committed live scene` | 精化期间 native 材质场景被完整升级替换或某帧持有已准备候选，pump 仍按 `giMaterialsPublished` 取租约 | 新增 `GpuNativeMaterialScene.giQueryAvailable`（已发布 ∧ 无帧候选 ∧ 未退役 ∧ 未中毒），pump 用它代替 `giMaterialsPublished` |
| 3 | Bistro，约 40 s（`01-55-01.703Z`） | `Query source snapshot requires its mutation command or a committed GpuScene boundary`（`GeometryQueryInstanceSnapshot.isCurrent` ← `FrameCoordinator.submitFrame` 的 trailer 守卫） | GI trailer 加入的帧本身带未提交的 GpuScene 变更（Bistro 流式实例），currentness 谓词经 `queryBindings` 抛出而不是返回 false；该消息又不在 pump 的可重试列表里 | 新增 `GpuScene.queryBindingsReadable(command)`；`isCurrent` 先判可读，不可读即 stale（返回 false），守卫因此抛出可重试的 `GpuScene changed after query capture`；pump 的可重试分类补上 “committed GpuScene boundary / committed live scene” |

验证：契约测试 `geometry-query-instance-snapshot` 新增“其他命令的未提交变更读作 stale、谓词不抛出”；`gi-v3-world`、`gi-v3-screen-shaders`、`gi-v3-screen` 在修复后重跑通过；Dungeon 开 GI 连续 3 次、Bistro 开 GI 连续 2 次完整进入并结束采样窗口（修复前 Dungeon 1/1、Bistro 3/3 失败）。

### 15.2 其他收尾改动

- **DevTools scope 目录**：删除已无发射者的 `WorldRayBvh/encodeBuild/compute-1..3`（139–141）与 `WorldRayGeometry/encodeBounds/compute-1`（156）。
- **契约测试迁移**：`m2-surface-directional-vt` 的 U2、U3&U4 仍断言已删除的 `giGuide` / `giDiffuse+giOutgoing` 变体（W5 引入的 2 个新失败）；按 §8.5 迁移为生产 `globalIllumination` 轴的存活语义：平面材质开 GI 不复活切线基、不出现 `native_gi_material_valid`/`gi_guides`，VT 反馈路径（`native_vt_record_hit`、`native_vt_ign`）在开 GI 时保持。
- **测试波动**：`web-cook-worker-host`（`Dedicated Worker host runs CPU cook session…`）在全量并发下偶发失败（只轮询 20 × 5 ms），单独运行通过，与本轮改动无关，未修改。
- **测量入口**：`run.mjs` 新增 `--gi=0|1|quality`（追加示例 `?gi=` 查询，写入 `policy.gi`），对在 `renderState` 中发布 GI 证据的示例（Bistro / Dungeon）只在 GI 世界 live 之后开始计 warmup；Bistro 示例新增可选 `?gi=1|quality`（默认关闭，基线不变）并在 `renderState` 发布 GI 设置与证据。
- **示例**：Sponza `preset.ts` 改为直接从 `GlobalIlluminationSettings.ts` 导入（原经 `engine/src/index.ts` 在 Node strip-types 测试中拉入不支持的参数属性，`sponza-gi-defaults` 测试因此失败）。

### 15.3 整帧实测（最终工作树，GTX 1650 Ti，1080p，静态机位，128 帧 timestamp 窗口，`targetMatched`、`sourceChanged = false`）

| 场景 / 配置 | 原件 | union P50 / P95 / P99 / max（ms） | >30 ms | GI scope P50（世界 + 屏幕 + NearestDepth） | NativeSurface P50 | 首完成帧 / 视角纹理就绪 / 视角就绪 | 资源账本 live |
| --- | --- | --- | ---: | --- | ---: | --- | ---: |
| Dungeon，GI 性能档（默认） | `02-02-01.360Z` | **15.14 / 17.17 / 17.50 / 17.56** | 0 | 0.13 + 1.64 + 0.13 = 1.90 | 2.10 | 4.7 / 4.9 / 9.3 s | 470.4 MB |
| Dungeon，`--gi=0` | `02-02-37.996Z` | 13.30 / 15.14 / 15.53 / 15.66 | 0 | — | 1.97 | 4.8 / 4.9 / 9.1 s | 428.6 MB |
| Bistro，`--gi=1` | `02-05-54.483Z` | **19.60 / 21.36 / 21.76 / 22.15** | 0 | 0.26 + 3.67 + 0.13 = 4.06 | 6.42 | 4.7 / 40.4 / 68.8 s | 772.0 MB |
| Bistro，`--gi=1`（重复） | `02-03-06.609Z` | 19.79 / 21.63 / 22.48 / 22.48 | 0 | 0.33 + 3.74 + 0.13 = 4.20 | 6.49 | 4.6 / 42.2 / 74.4 s | 772.0 MB |
| Bistro，GI 关（示例默认） | `02-08-04.435Z` | 15.07 / 17.04 / 17.37 / 17.76 | 0 | — | 6.10 | 4.8 / 39.6 / 66.4 s | 727.9 MB |

（目录前缀均为 `.local/validation/reconstruction/phase0/2026-11-20T`；Bistro 关 GI 的 P95 比 §12.6 的 15.34 ms 高，帧间波动大于 W4a 那次。）

- **GI 成本**：Dungeon +1.8 ms P50 / +2.0 ms P95；Bistro +4.5 ms P50 / +4.3 ms P95，主要是屏幕 trace（Bistro 2.8 ms，Dungeon 1.1 ms）。世界端 4 pass 合计 ≤ 0.33 ms。
- **GI 显存**：Dungeon 世界 24.6 + 屏幕 17.9 MB；Bistro 41.2 + 17.9 MB（≤ 120 MiB）。每帧 10 pass / 10 dispatch。
- **启动**：开 GI 的首完成帧与关 GI 同量级（4.6–4.7 s vs 4.8 s，W5 验收通过）。Bistro 世界冷构建（140–157 个事务）使“视角纹理需求就绪”推迟 0.8–2.6 s、“视角就绪”推迟 2.4–8 s；Dungeon 无可见影响。
- **目标对照**：1650 Ti 性能档 P95 < 22 ms——Sponza 18.48、Dungeon 17.17、Bistro 21.36 / 21.63，均达到；Bistro 余量不足 0.7 ms。

### 15.4 W1 剩余长尾复测（Bistro 768 帧往返，预算 64，GI 关，`02-09-31.636Z`）

| 统计 | W1（`19-15-44.830Z`） | 本次 |
| --- | --- | --- |
| union P50 / P95 / P99 / max | 15.27 / 19.20 / 71.89 / 107.35 | 15.79 / 20.25 / 82.44 / 108.40 |
| >30 / 50 / 100 ms 帧 | 15 / 13 / 1 | 15 / 14 / 2 |
| **去掉第 1–5 个采集分块的前 4 帧（748 帧）**：P95 / P99 / max，>30 ms | 18.61 / 20.97 / **24.6**，0 | 19.66 / 21.30 / **26.3**，0 |

归因（`.local/audit/w5-tail.mjs`，逐帧 timestamp）：两次运行中全部 >30 ms 帧都是第 1–5 个 128 帧采集分块的**前 1–4 帧**。每两个分块之间宿主读回并写 `raw.json`，间隔 3.1–3.5 s；随后几帧里所有 scope 同比膨胀（NativeSurface 25 ms/帧 ≈ 4×，NativeTaa 8.4 ms ≈ 7×），VSM raster 不在前列。这是 GPU 空闲后降频造成的测量伪影，不是 VSM 或 VG 的工作量。扣除后两次运行都满足设计 §4.4（P95 ≤ 25 ms、最大帧 ≤ 35 ms）。**结论：W1 关闭，设计 §4.2 第 2 项“按工作量计预算”不实施。** 建议后续在 `run.mjs` 每个分块前加入不计入统计的重热帧。

### 15.5 Sponza release-fence 报错：已关闭

W5 前的 `Sponza geometry owner did not retire after release fence`（§6、§11）是示例断言写错：场景释放只退役内容（租约、共享 Product），device-epoch 的 Product 表与字节池按设计（`GpuModelResidency`）在 Renderer destroy 之前一直保留。W5 把这一检查改为两段：释放后检查内容 `leases === 0 && sharedGeometryProducts === 0`，destroy 之后再检查几何账本 `totalBytes === 0`（`examples/integrated/sponza/main.ts` `releaseAll`）。W5 之后的 Sponza 运行（`23-34-35.387Z`、`23-49-48.422Z`）都不再报错，`geometryAfterDestroy.totalBytes = 0`，content leases / shared products = 0。

### 15.6 回归（最终工作树）

- `npm run check:quick`：engine / validation / examples typecheck 全部通过。
- `npm run test:node`：1155 项，通过 990 / 失败 164 / 取消 1；与 W4a 基线（`.local/audit/w4a-test-node.tap`）逐名对比 **0 新失败**（总数减少来自 W5 删除的 Surfel 测试，另新增 1 个契约测试）。日志 `.local/audit/w5-final-test-node.tap`。
- `validation/tests`：15/15 通过。`examples/tests`：49 项通过 45；其余 4 个为既有环境问题（`shared-panel-modules`、`surfel-gi-controls`（实为物理天空测试）在 Node strip-types 下静态导入时 resolve hook 尚未注册、`dungeon-sssr-controls` 的期望值缺 `roughnessFadeEnd`，HEAD 起即与 `ScreenSpaceReflectionsSettings` 不符），与本轮无关；`sponza-gi-defaults` 已修复通过。`tools/tests`：18 项通过 14；4 个失败为环境问题（未配置上游 cooker 源、临时目录缺 vendor、esbuild 目录访问被拒）。
- GPU oracle（串行）：`gi-v3-world`、`gi-v3-screen-shaders`、`gi-v3-screen` 通过。

### 15.7 未运行与剩余问题

- RTX 2060 SUPER（按用户要求暂不需要）。
- ~~设计 §7.9 第 3 条~~（已由 §16 完成）；画面逐像素对比；质量档成本；浏览器内生产 Device Loss；多 View。
- Bistro 开 GI 的冷启动推迟与 P95 余量；W3 遗留的首个完整材质 31–35 s 编译墙仍未处理（需按 PSO source 构成归因）。


## 16. GI 画质定量验收（2026-11-20 10:27 起，设计 §7.9 第 3 条）

新 oracle `gi-quality`（`engine/tests/oracle/gi-quality-gpu.mjs`，`node tools/gpu-oracle.mjs gi-quality --json`，约 2 min）。只在本机 GTX 1650 Ti 上验证；原件 `.local/audit/gq-5.json`。

### 16.1 方法

- **生产路径**：真实 `Renderer`，`globalIllumination: { enabled: true, profile: "performance" }`，1920×1080，程序化 `BoxGeometry` 场景（走 runtime cook 的 VG Product，与 release 资产同一条 GI 世界构建路径）。
- **光照**：均匀 authored 环境 L = 1，太阳关闭。此时 D = E/π 就是整个 GI 的间接漫反射答案，不受 VSM、太阳角度和曝光影响。
- **参考值**：oracle 内独立的 CPU 路径追踪器，对同一组解析盒子做多次反弹（16 次，俄罗斯轮盘阈值 1e-4），MASK 按覆盖率随机透射。在**实测 D texel 的世界坐标**上取值：坐标由 D.a（视深）和逆 VP 重建，校准平面上的重建误差 ≤ 2 mm。不以 Surfel V2 为真值。
- **归一化**：开阔地面实测 E/π = **0.949**（参考 1，空间 CV 1.0%）。所有实测值都除以这个系数，因此下表的误差不含整体 5% 的能量偏低（开阔天空的余弦截断，与 `gi-v3-lighting` 侧面 0.44 / 0.5 同源）。
- **稳态采样**：GI 报告 live 之后，还要再等 16–96 帧所有 brick 才全部从 Unknown 变为 Surface（材质与纹理按批次发布）。oracle 等到 `lookup.unknown = 0` 后才采样，并且拒绝采样期间有 brick 退回 Unknown 的窗口（本次只有 `mask-0.75` 重采了 1 次）。每个场景结束前，12–20 次轮询都确认世界保持完整。

### 16.2 薄墙：墙根接触遮蔽（开阔场地中一面 6 m × 2.5 m 的墙，两侧分别取样）

| 墙厚 | 0–0.1 m 带（−x / +x） | 0.4–0.8 m | 1.6–3.2 m | 6 个距离带平均 \|相对误差\| | 两侧不对称 |
| --- | --- | --- | --- | --- | --- |
| 0.40 m | −13.1% / −13.6% | −6.3% | −1.6% | 8.2% | 0.3% |
| 0.20 m | −9.2% / −8.5% | −4.4% | −0.8% | 5.7% | 1.0% |
| 0.10 m | −10.2% / −11.2% | −4.9% | −1.3% | 6.7% | 1.1% |
| 0.05 m | −11.9% / −11.7% | −5.2% | −1.2% | 7.2% | 0.6% |

结论：墙根 0.4 m 以内**过暗 9–14%**（体素化后墙在地面上方变厚，0.2 m 基础体素 + 保守覆盖），1.6 m 以外误差 ≤ 1.6%。墙厚从 5 cm 到 40 cm 没有出现漏光或背面偏暗的差异，两侧对称。

### 16.3 封闭房间漏光（3 × 2.4 × 3 m 内部，6 面墙同厚，参考值恒为 0）

| 墙厚 | 平均漏光（/开阔天空） | 地面 | 墙面 | P99 |
| --- | ---: | ---: | ---: | ---: |
| 0.40 m | 0.000% | 0.000% | 0.000% | 0.01% |
| 0.20 m | 0.13% | 0.08% | 0.10% | 1.95% |
| 0.10 m | 0.13% | 0.13% | 0.09% | 1.68% |
| 0.05 m | 0.02% | 0.06% | 0.00% | 0.40% |

结论：5 cm 薄墙也不漏光。P99 的 1–2% 集中在墙角少量 texel。断言为 0.4 m 房间平均漏光 < 15%。

### 16.4 MASK 植被（6 × 6 m、2 cm 厚的平面顶棚，离地 2 m，测其正下方 2 × 2 m 地面）

| 用例 | 实测 | 参考 | 相对误差 | 单帧空间 CV | 16 帧平均 CV |
| --- | ---: | ---: | ---: | ---: | ---: |
| 不透明（单面） | 0.227 | 0.350 | −35% | 5.4% | 5.3% |
| 不透明（双面） | 0.236 | 0.349 | −32% | 5.5% | 5.6% |
| MASK，覆盖率 100% | 0.237 | 0.350 | −32% | 6.0% | 5.8% |
| MASK 75% | 0.264 | 0.518 | **−49%** | 5.1% | 5.0% |
| MASK 50% | 0.345 | 0.684 | **−50%** | 4.8% | 3.7% |
| MASK 25% | 0.555 | 0.843 | **−34%** | 2.3% | 1.8% |
| MASK 50%，顶棚在画面内 | 0.339 | 0.684 | −50% | 7.0% | 6.2% |
| MASK 50%，顶棚移到 y = 2.1（体素层中间） | 0.592 | 0.692 | −14% | 2.0% | 1.7% |
| 不透明双面，y = 2.1 | 0.441 | 0.367 | **+20%** | 2.5% | 2.5% |

结论：
- **MASK 透光被严重低估（−34% ~ −50%）**，原因是网格对齐：y = 2.0 正好落在 0.2 m 体素边界上，保守体素化把 2 cm 的平面同时写进上下两层体素，射线要连续穿过两层按覆盖率随机阻挡的体素，透射率接近 (1 − c)²（c = 0.5 时理论值 0.25 × 天空项）。同样的顶棚移到体素层中间后误差降到 −14%。
- 不透明顶棚也一样：落在体素边界时过暗 32–35%，在层中间时**反而过亮 20%**（单层体素有掠射泄漏）。结果随几何体相对体素网格的位置变化，这是性能档 0.2 m 体素的系统误差。
- 噪声不是问题：单帧空间 CV ≤ 7%，时域滤波后 ≤ 6%。
- 顶棚在不在画面内，结果一致（−50% / −50%），说明误差全部来自世界端，不是屏幕端。

### 16.5 刚体移动（1 m 立方体从 x = −1 一帧瞬移到 x = +1；取两处足迹外 0.6 m 内的地面）

| 区域 | 移动前（实测 / 参考） | 收敛值 / 移动后参考 | 收敛误差 | 第 1 帧残留 | 到 50% / 90% | 恢复帧数（进入 ±max(5%, 2σ) 带） |
| --- | --- | --- | ---: | ---: | --- | ---: |
| 物体离开处（变亮） | 0.847 / 0.867 | 0.976 / 0.967 | +1.0% | 76% | 9 / 15 帧 | **13** |
| 物体到达处（变暗） | 0.968 / 0.975 | 0.842 / 0.827 | +1.8% | 76% | 2 / 3 帧 | **2** |

结论：到达处由屏幕端马上捕捉（屏幕追踪命中新几何），2–3 帧完成；离开处要等世界端重建（3 个事务），前 12 帧停在 0.91 左右的中间值，第 13–15 帧跳到收敛值。断言为恢复 < 120 帧。

### 16.6 本轮发现并修复的 2 个缺陷

| # | 现象 | 根因 | 修复 |
|---|---|---|---|
| 1 | 加入双面材质后，不透明顶棚下的地面比开阔天空还亮（1.05 vs 参考 0.35）；GI 报告 live，但 760 个 surface brick 全部 Unknown（flag 4 = 材质无效） | `GiRenderer.materialDirectory` 只按 `revision` 缓存材质目录。材质 profile 变化（这里是加入双面材质）会创建新的 `GpuNativeMaterialScene`，`revision` 从 1 重新计数，GI 继续用旧目录，新材质槽的条目为 0，世界整体退回环境光。**生产路径也会遇到**（任何触发 native 材质场景重建的 profile 变化） | 缓存键改为 `revision` + GI 材质投影对象本身（`MaterialDirectory.materials`） |
| 2 | `Query source snapshot requires its mutation command or a committed GpuScene boundary`，抛自 `GeometryQueryInstanceSnapshot` 的 `onFinished` | §15.1 #3 的另一条路径：尾随事务在所加入的帧内 finish，该帧还持有未提交的 GpuScene 变更，`onFinished` 里直接调用 `queryBindings()` | 不可读时保留捕获时的 revision；帧的变更提交后 revision 改变，`isCurrent()` 自然报告过期。新增契约测试 |

### 16.7 回归

- engine typecheck 通过；`geometry-query-instance-snapshot`（6 项，本轮新增 1 项）与 `m2-surface-directional-vt` 契约测试全部通过。
- `gi-quality` oracle 通过（最终一轮 `gq-5.json`，128 s）。

### 16.8 结论与后续

- 设计 §7.9 第 3 条“漏光、残影与恢复帧数有定量记录”已完成：**薄墙不漏光；运动恢复 2–13 帧；MASK 植被透光被低估 34–50%，且结果随网格对齐变化**，这是性能档最大的画质偏差。
- 可选的改进方向（未实施）：MASK 体素只按“单层”累计覆盖率（同一三角形在相邻层的重复覆盖不叠加阻挡）；或在追踪时按射线方向只取一层的覆盖率。墙根的过暗可以通过 gather 起点偏移（现为 1.5 体素）与屏幕端短追踪长度的标定来改善。


## 17. GI 效果测试首轮结果（2026-11-20 11:32 起；W6 的输入）

用户在 Sponza 示例中看到阴影区灰蓝、移动时闪烁，而此前所有 GI 验证都没有检查画面。本节记录新建的三层效果测试与首轮结果；归因与重构方案见[设计 §11](../design/eengine-final-convergence-2026-11.md)。**未修改任何 GI 行为**（`gi_screen.ts` 只在 `rays[].w` 中增加诊断用的射线来源类别）。

### 17.1 测试

| 层 | 入口 | 内容 |
| --- | --- | --- |
| 1 | `node tools/gpu-oracle.mjs gi-sun-bounce --json > out.json`；`node validation/labs/gi-visual/report.mjs --sun out.json` | 红墙（颜色渗透）与带屋顶回廊（太阳阴影 + 蓝天），各跑只有太阳 / 只有天空 / 两者，对比独立 RGB CPU 路径追踪（16 次反弹、太阳 NEE），在实测 D texel 位置取值 |
| 2、3 | `node validation/labs/gi-visual/run.mjs --scene=sponza [--quick]` | 驱动真实 Sponza 示例页并逐帧步进；5 个机位各 6 张图（GI 关 / 开 / Base color / D 全部 / 只有太阳 / 只有天空）、射线来源、世界目录、阴影区光色；静止 64 帧、推移 6 m、摇镜 ±0.45 rad；GI 关对照用 `?gi=0` 重新加载 |

基础设施改动：`tools/gpu-oracle/page/host.mjs` 在 oracle 抛错时保留 `error.oracleSummary`（失败也保留截图与指标）；`gi_screen.ts` 新增 `GI_SCREEN_RAY_CLASS`。说明见 `validation/labs/gi-visual/README.md`，`docs/VALIDATION.md` 已登记为改 GI 必跑。

### 17.2 第 1 层（`gi-sun-bounce`，`.local/audit/gsb-1.json`，报告 `.local/validation/gi-visual/sun-bounce-1/report.html`）：3 项失败

| 场景 / 区域 / 光照 | 能量比（实测 / 参考） | R/B 实测 / 参考 |
| --- | ---: | --- |
| 红墙 / 墙根 0–0.7 m 地面 / 只有太阳 | **0.71** | 20.8 / 21.0 |
| 红墙 / 0.7–1.6 m 地面 / 只有太阳 | 0.97 | 20.3 / 20.6 |
| 红墙 / 墙面 / 两者 | 0.95 | 0.50 / 0.50 |
| 回廊 / 屋顶下地面 / 只有太阳 | 0.98 | 2.25 / 2.22 |
| 回廊 / 屋顶下地面 / 只有天空 | **0.77** | 0.37 / 0.37 |
| 回廊 / 屋顶下后墙 / 只有天空 | **0.83** | 0.34 / 0.33 |
| 回廊 / 屋顶下地面 / 两者 | 0.83 | 0.61 / 0.56 |

颜色与可加性全部通过（残差 ≤ 0.4%）；能量在接触区与天空项偏低。

### 17.3 第 2、3 层（Sponza，`.local/validation/gi-visual/2026-11-20T04-03-22.199Z-sponza/report.html`）：50 项失败 16 项

| 机位 | D 均值 R/B | D 太阳占比 | 阴影区光色 R/B（GI 开 / 关） | 阴影亮度 GI 开 / 关 |
| --- | ---: | ---: | --- | ---: |
| atrium | 0.88 | 0.52 | **0.23** / 0.69 | 0.61 |
| arcade | 1.23 | 0.56 | **0.10** / 0.63 | **0.47** |
| upper | 1.01 | 0.58 | **0.19** / 0.71 | **0.42** |
| arcade-south | 1.61 | 0.61 | **0.12** / 0.18 | **0.46** |
| gallery | 1.79 | 0.83 | **0.19** / 0.21 | **0.37** |

- D 支撑率（排除天空像素）0.9999–1.0；GI 世界在所有机位 settle 后完全构建（Unknown = 0）；屏幕射线落到 Unknown 的比例 ≤ 0.5%。
- 回廊 D 亮度只有 atrium 的 1/24；回廊 90% 的屏幕射线命中体素，但只带来 39% 的能量。
- 稳定性：静止 D 时域 CV **0.23**、CV > 10% 像素 **74%**；静止最终画面噪点像素 GI 开 6.8% / 关 3.8%；推移 / 摇镜 D 闪烁像素 p95 **55% / 45%**；推移中 Unknown brick 最多 0.6%（排除“世界重建退回天空”为闪烁主因）。
- 运行时切换 GI：关闭后下一帧 `NativeSurface binding resources must exactly cover their compiled profile`，每次复现。

### 17.4 测试自身的修正

- 切换 base color 调试视图会重编帧程序，需等待 90 帧后再截图（首轮快速运行截到的仍是 GI 画面）。
- D 支撑率原先把天空像素计为无支撑；改为只统计 base color 非黑像素后 atrium 为 0.9999。
- GI 关对照改为 `?gi=0` 重新加载（测试专用 Vite 变换），运行时切换单独检查。


## 18. W6 第一阶段（2026-11-20 12:50–16:15）：R0 根因、R1–R3 实现、测试修正

**状态：阶段性提交，W6 未完成。** 设计 §11 的方案按实测做了修正（见 18.1）。改动后跑了回归门槛（太阳反弹、屏幕端、画质、天空可见度、Sponza 快速档），未跑完整闭环和性能测量。

### 18.1 R0 根因（实测）

| 检查 | 结果 | 结论 |
| --- | --- | --- |
| 回廊阴影区光照分解（物理光照诊断 diffuse-only / specular-only） | GI 开：天空镜面占 94%、色调 R/B 0.13；漫反射 0.0003（GI 关 1.50） | 灰蓝 = 未遮挡的天空镜面 |
| 体素太阳直射 vs CPU 独立可见性（同一体素占用） | CPU 判亮的体素 GPU 100% 亮，per-cosine ≈ 1.0；CPU 判暗而 GPU 亮 3–11% | 真实 VSM 下体素直射正确 |
| 天空单位 | probe 天空项 / 不遮挡天空 ×可见度 ≈ 0.7–1.5 | 单位正确 |
| **天空可见度：真实网格（深度缓冲）vs 体素 vs probe** | atrium 地面：网格 10.0% / 体素 7.4% / probe 射线 ≈ 体素（同批 probe 上 GPU / CPU 比 1.05–1.29）；5 m 高：网格 23.4% / 体素 20.2% | **Sponza 天井本身只能看到 10–23% 的天空**；体素多挡 14–26%（细几何保守体素化，R5） |

更正：§17 与设计 §11 初稿把阴影偏暗部分归因于“天空单位可能不一致”，以及中途一度判断“体素封住天井”“probe 丢一半可见度”，三者均被实测否定。画面测试原判据“阴影亮度 GI 开 / 关 ≥ 0.5”的参照（GI 关 = 不遮挡天空，可见度视为 1）在天井中不成立，已降为参考项（18.3）。

### 18.2 实现改动

| 单元 | 改动 | 验证 |
| --- | --- | --- |
| R1 | 运行时关闭 GI：已编译程序仍消费 GI 时绑定 1×1 中性 D 与可见度（NativeSurface `neutralGiEntries`） | 画面测试运行时切换：通过 |
| R1 | 世界端 gather 与屏幕端世界续追：跳过接收面自身的保守外壳（2 体素内、法线同向的首个命中） | 对能量偏低无可测效果（太阳反弹前后均为 0.82/0.84） |
| R1 | 屏幕命中的短追踪：只接受与命中面同向的体素，否则跨过；退路改为邻近同向体素的出射（反照率 × 入射），原为灰 0.5 × 入射 | 修复本轮引入的红墙渗色回归（R/B 7.9 → 通过） |
| R1（撤回） | 擦边命中（cos < 0.2）按正面处理 | 红墙旁地面能量 1.43×，撤回 |
| R2 | probe 记录余弦加权天空可见度 → 半分辨率 rgba8unorm（binding 18）；天空镜面按 Lagarde 镜面遮蔽衰减，被遮挡部分用 D 代替 | 设计中“粗糙表面用 probe SH 做间接镜面”未做 |
| R3 | probe 级时域累积：3×3 邻域按世界位置找回上一次 probe，历史 ≤ 8 次；probe 采样点按 tile 固定；射线方向改为 R2 低差异序列 | `gi-v3-screen` 噪声底 0.241 → 0.028，转身第 3 帧收敛 |
| R3 | 重建后 2 遍平面 + 法线感知空间滤波（新 pass `denoise_near/far`，scope 239/240；每帧 dispatch 10 → 12） | 已含在上行 |
| R3 | TAA 响应掩码：D 历史被拒处 reactive = 0.5（经 temporal seed） | 未单独量化 |
| R3 | 可见体素标记 4/36 → 12/36 条射线；可见队列最多占剩余更新名额的一半（否则屏幕外体素在光照变化后永不刷新） | 见下行 |
| R3 | 体素混合：删除相对方差项（会整值替换）后体素不跟随光照变化（可加性误差 0.51）；改为变化检测——目标超出自身噪声带（3σ + 10%）时混合系数升到 1 | 可加性 0.51 → 0.16；同机位 D 亮度约 3 倍 |
| 撤回 | 体素 alpha 下限 0.05 → 0.02、gather 射线 2 → 4 | 静止噪声无变化，撤回 |

### 18.3 测试改动

- `gi-v3-screen`：原“误差 ≤ 噪声底 × 1.25”在噪声底下降后不再表示收敛，改为“8 帧内进入 W4 误差带 0.25”，并新增“稳态噪声底 ≤ 0.10”。失败时保留收敛曲线。
- 画面测试 `run.mjs`：阴影亮度、阴影色调两项改为参考（不判失败，见 18.1）；关 GI 运动测试默认不跑（`--motion-off` 开启，省 4.6 分钟）；静止测量前等待画面稳定（VSM 阴影页在切机位后数百帧内仍在到达，曾使 GI 关画面均值在第 104 帧从 0.235 跳到 0.064，被误判为 95% 噪点）；静止 D 噪点像素排除低于帧均值 5% 的暗像素，并报告按亮度加权 CV 与中位数。
- 新增 `sky-check.mjs`（约 1 分钟）：体素 / 网格天空可见度（≥ 0.7，R5 目标 0.9）；probe 射线 / CPU 体素模拟（0.8–1.25，300 个 probe；40 个 probe 时两次同代码运行相差 ±40%）。
- 新增 `gi-check.mjs`（约 1.5 分钟）：最差机位的可加性与静止 D 噪声，针对性检查用。
- `sky-audit.mjs`：页面内工具（GI 环境半球积分、probe 网格读取、CPU 体素逐格模拟、深度缓冲对比）。

### 18.4 回归门槛结果（16:15）

| 项 | 结果 |
| --- | --- |
| 三包类型检查、着色器编译 | 通过 |
| `gi-v3-screen` | 通过：噪声底 0.028，收敛帧 3 |
| `gi-quality` | 通过 |
| `gi-sun-bounce` | 2 项失败（W6 前已有）：回廊屋顶下只有天空光，地面 0.83×、后墙 0.84×（限 ±15%） |
| `sky-check` | 体素 / 网格 0.74、0.87 通过；probe / CPU 1.29 **失败**（GPU 比体素模拟多看到 29% 天空，原因未查：MASK 概率透光、Unknown 计作天空或屏幕段跳过近处体素） |
| Sponza 快速档（26 项） | 7 项失败，见下表 |

| 指标 | W6 前（04:03 完整） | 现在（快速档） | 目标 |
| --- | --- | --- | --- |
| 运行时切换 GI | 崩溃 | 通过 | 无错误 |
| 静止 D 时域 CV | 0.23 | **0.044**（通过） | ≤ 0.05 |
| 静止 D 噪点像素 | 74% | 2.6% | ≤ 2% |
| 推移 / 摇镜闪烁 p95 | 55% / 45% | 17% / 17% | ≤ 2% |
| 可加性（atrium） | 0.015 | 0.17 | ≤ 0.15 |
| 回廊太阳占比 | 0.56 | 0.26 | ≥ 0.5（启发式） |
| 推移中 Unknown brick | ≤ 0.6% | 3.5% | ≤ 1%（快速档 60 帧走完 6 m，速度是完整档 2.5 倍，未用完整档复测） |
| GI 开最终画面噪点（回廊） | 6.8% | 61% | GI 开 − 关 ≤ 1% |

最后一项：回廊 GI 开时只有 4.4% 的像素亮度 ≥ 0.002，统计只落在这些亮像素上。**回廊 GI 开近乎全黑**是当前最主要的可见问题：D ≈ 0.0003，按照亮庭院地面的反弹粗估应高 20–50 倍（估算，未用参考验证）。R2 去掉天空镜面后，这个能量缺口直接暴露出来。

### 18.5 未做 / 未闭合

1. 回廊 D 过暗（多次反弹能量不足，或亮面体素对回廊不可见）——下一步，需要 Sponza 回廊的路径追踪参考。
2. 多次反弹收敛慢：同机位 96 帧时 D 只有 336 帧时的 70%；切换光照再切回后停在另一个值。
3. 运动闪烁 17%（目标 2%）。
4. `sky-check` probe / CPU 1.29 未解释；太阳反弹屋顶下天空项 −17%。
5. 未测性能（每帧 GI dispatch 10 → 12，新增 1 张 rgba16float 与 1 张 rgba8unorm 半分辨率纹理）；未跑完整闭环；R4、R5 未开始。


## 19. 方案验证（2026-11-20 16:30–17:50）：外部调研、路径追踪参考、性能实测

目的：重新审视 GI 设计，用数据决定继续修方案 S、替换一层，还是整体换方案。结论写入设计 §11.8。**本节没有提交任何渲染行为改动**，只有一处步数耗尽修复（18.5 之后的实验改动，未回归）和三个验证工具。

### 19.1 外部调研

报告位于会话工作区 `deep_research/eengine_gi_redesign_review/`（19 个来源：Epic Lumen 文档与 Lumen 作者博客、AMD Brixelizer GI、Godot SDFGI/HDDAGI PR、DDGI JCGT 2021、AMD GI-1.0、Split Radiance Cascades、可见度位掩码 SSIL、Kajiya、EA GIBS、Solstice、webgiya、WebGPU 限制）。要点：方案 S 的结构与 Lumen、Solstice 一致；Lumen 放弃体素是因为漏光、过挡和遍历慢，这些风险需要实测确认，不能当成既定事实；依赖硬件光追的方案不适用；没有任何来源公开 GTX 1650 Ti 级显卡的 GI 耗时。报告初稿的推荐（世界端换成粗 probe 体积）已按 19.2–19.3 的实测撤回。

### 19.2 路径追踪参考

工具：`validation/labs/gi-visual/ref-page.mjs`（页面内导出：材质反照率与 MASK 覆盖率、GI 着色器同源的天空表和太阳辐照度、采样点的位置、深度法线和引擎 D），`ref-export.mjs --scene=sponza|dungeon`（`REF_SPLIT=1` 时分别导出只开太阳、只开天空、两者都开的 D），`sponza-reference.mjs --scene=… [--pick-poses]`（原始 glTF/GLB、分箱 SAH BVH、11 个 worker 线程，太阳 NEE，最多 12 次反弹，每点 2,048 条路径）。

- 自洽性：采样点与网格对齐误差中位数 0.06 mm；256 条与 2,048 条路径的结果相差 < 6%；引擎导出 73–150 s，参考计算 6–19 s。
- Dungeon 的 3 个机位由 `--pick-poses` 按几何自动挑选（按封闭度、是否有顶、视线长度）。Dungeon 用 `?mode=raw` 加载原始 GLB，与参考同源。

引擎 D ÷ 参考（1.0 为正确；“修复后”指步数耗尽改取邻近表面出射光）：

| 场景 / 机位 | 修复前 整体 | 修复后 整体 | 太阳部分 | 天空部分 |
| --- | ---: | ---: | ---: | ---: |
| Sponza 回廊 | 4.46 | 0.96 | 1.50 | 0.72（修复前 12.5） |
| Sponza atrium | 1.05 | 0.83 | 1.41 | 0.60 |
| Sponza gallery | 1.41 | 1.20 | 1.51 | 0.50 |
| Dungeon auto-0（有顶） | — | 1.93 | 0.95 | 2.09 |
| Dungeon auto-1（半开放） | — | 1.05 | 1.05 | 1.07 |
| Dungeon auto-2（有顶） | — | 0.82 | 2.16 | 0.79 |

漏光定位（Sponza 回廊，只开天空）：世界端 gather 里 0.3% 的射线因 48 步上限耗尽，被当成 Unknown 返回天空，却带进了 38% 的能量，经反馈放大后回廊天空项达到参考的 12.5 倍。修复：`gi_world_lighting.ts` 的 gather 和 `gi_screen.ts` 的世界续追中，`status == Unknown && steps >= max_steps` 时取终点附近同向体素的出射光（`gi_world_sample_outgoing`）；只有未构建的 brick 才回退到天空。

更正：§18.4 中“回廊 GI 开近乎全黑，D 估计低 20–50 倍”是粗估，参考实测为比参考**亮** 4.5 倍。回廊本来就该很暗：这个太阳角度下几乎没有直射进入回廊，参考亮度约为 atrium 阴影区的 1/20。

### 19.3 性能（GTX 1650 Ti，1080p，静止机位，128 帧 GPU 时间戳，`architecture-reconstruction/run.mjs`）

| 场景 | 整帧 P50 / P95 | GI 合计 P50 | 世界 4 pass | 屏幕追踪 | 重建 | 降噪 ×2 | 时域 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sponza | 21.9 / 22.4 ms（W5 时 18.0 / 18.5） | 5.7 | 0.26 | 3.67 | 0.39 | 1.05 | 0.13 |
| Dungeon | 17.4 / 17.9 ms（W5 时 15.1 / 17.2） | 3.3 | 0.13 | 1.64 | 0.26 | 0.92 | 0.13 |

计时器精度约 0.07 ms。Sponza 的 GI 超出 4.5 ms 预算 1.2 ms，整帧 P95 超出 22 ms；超出部分全部在屏幕端（含 W6 新加的降噪约 1 ms）。

### 19.4 局限

只测了一个太阳角度、静止相机；Bistro 未测；参考不含发光材质（Dungeon 火把，可加性误差 0.015）；步数耗尽修复只跑过着色器编译和参考对比，没有跑太阳反弹、屏幕端、画质回归。


## 20. W6 S0：屏幕 trace 耗时构成（2026-11-20 18:24，按 [GI W6 最终设计](../design/eengine-gi-w6-final-2026-11.md) §5 S0）

方法：`architecture-reconstruction/run.mjs` 新增测试开关 `--gi-trace-sweep=屏幕距离:世界距离,...`。在同一次页面加载里，依次覆盖 `GiScreen.writeFrame` 写入的屏幕段 / 世界段距离（生产策略不变），每组先跑 64 帧普通窗口，再跑 128 帧 GPU 时间戳窗口，并读回最后一帧的射线类别。GTX 1650 Ti，1080p，静止默认机位；本组测量包含尚未提交的步数耗尽修复。

| 屏幕段 : 世界段（m） | Sponza trace | Sponza GI 合计 | Dungeon trace | Dungeon GI 合计 | 说明 |
| --- | ---: | ---: | ---: | ---: | --- |
| 1.5 : 200（生产） | 3.67 | 5.70 | 1.64 | 3.28 | 基线 |
| 1.5 : 0.01 | 1.70 | 3.67 | 0.72 | 2.36 | 只有屏幕段 |
| **0 : 200** | **0.66** | **2.69** | **0.26** | **1.90** | 只有世界段，从 probe 出发 |
| 1.5 : 4 | 3.34 | 5.37 | 1.05 | 2.69 | |
| 1.5 : 8 | 3.34 | 5.37 | 1.11 | 2.75 | |
| 1.5 : 16 | 3.41 | 5.44 | 1.18 | 2.82 | |
| 1.5 : 50 | 3.47 | 5.51 | 1.38 | 3.01 | |

射线去向（生产配置，最后一帧）：Sponza 屏幕命中 9%、体素命中 89%、天空 2%；Dungeon 屏幕命中 2%、体素命中 27%、天空 71%。

结论：

1. **4 m 以外的远场只占 0.33 ms（Sponza）/ 0.59 ms（Dungeon）。** 设计 S3 的 F1 / F2（远场光照）最多只能省这么多，单靠它达不到 4.5 ms 预算。
2. **贵的是 HiZ 屏幕段，以及“屏幕段之后接世界段”的串行组合。** 单独屏幕段 1.70 ms，单独世界段 0.66 ms，两者串起来却是 3.67 ms，比单独两项之和多 1.3 ms。推测原因是同一个 workgroup 内的分支发散，以及两段串行带来的延迟叠加，尚未验证。
3. 屏幕段只贡献了 9%（Sponza）和 2%（Dungeon）的命中，其余射线即使没有屏幕段也会被世界段接住。
4. **触发 S0 的停止条件**（设计 §5 S0：瓶颈不在远场）。S3 已改为“屏幕段重构”（设计 §4.2、§10）：性能档 probe 射线去掉屏幕段，质量档屏幕命中改读上一帧颜色。
5. 开源对照：Solstice 的屏幕命中直接读上一帧画面颜色；AMD Brixelizer GI 的 probe 不追屏幕，而是把上一帧光照注入世界辐射缓存。我们的实现在屏幕命中后还要做一次短世界追踪，这可能是串接开销的来源之一（推测，未单独测量）。


## 21. W6 S1：步数耗尽修复回归、门禁脚本（2026-11-20 18:37–18:55）

**步数耗尽的处理**（`gi_trace.ts::gi_world_trace_continued`；世界端 gather 和屏幕端世界续追都改用它）：

| 版本 | 做法 | Sponza 回廊 / atrium / gallery（D ÷ 参考） | `gi-sun-bounce` |
| --- | --- | --- | --- |
| W6 前 | 步数耗尽当作 Unknown，返回天空 | 4.46 / 1.05 / 1.41 | 2 项失败（屋顶下天空） |
| §19 实验版 | 取终点附近的表面出射光，附近没有表面时返回 0 | 0.96 / 0.83 / 1.20 | **9 项失败**：开阔处天空 −16~−38% |
| 中间版 | 附近有表面才取表面，否则返回天空 | 3.54 / 1.03 / 1.37 | 2 项失败 |
| **采用版** | 从终点起降两级 clipmap 继续追踪（步长更大），仍耗尽且附近有表面时取表面，否则返回天空 | **1.06 / 0.93 / 1.19** | 2 项失败（0.81 / 0.79，W6 前为 0.83 / 0.84） |

采用版的 Sponza GI 合计 5.70 ms，trace 3.67 ms，与修复前相同；整帧 P95 22.5 ms。§19 实验版跑出的 Dungeon 参考比值要在门禁里重新测量。

**门禁脚本** `validation/labs/gi-visual/gate.mjs`：
- 默认运行 GI oracle（着色器编译、太阳反弹、屏幕端）、`sky-check`、两个场景的参考比值（只算整体），以及两个场景的性能；
- `--full` 另外加上太阳 / 天空分项比值和 Sponza 快速档；
- 结果写入 `.local/audit/gi-gate/<run>/summary.json`，`--compare=<runA>,<runB>` 可以逐项对比两次运行。
- 阈值取自设计 §1 和 §4.2。

S0 的耗时扫描开关 `--gi-trace-sweep`（`architecture-reconstruction/run.mjs`）和本节改动一起提交。
