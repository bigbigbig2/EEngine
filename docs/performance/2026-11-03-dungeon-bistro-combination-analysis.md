---
state: history
verifies:
  files:
    - examples/lib/cooked-scene.ts
    - examples/integrated/dungeon-warkarma-texture-compression/main.ts
    - examples/integrated/bistro-texture-compression/main.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/render/gi/ScgiRenderer.ts
    - engine/src/render/gi/ScgiQueryScene.ts
    - engine/src/render/gi/ScgiQueryExecution.ts
    - engine/src/render/gi/ScgiQueryTraversal.ts
    - engine/src/shaders/scgi_query_scene.ts
    - engine/src/gpu/GpuClosureMaterialAbi.ts
    - engine/src/gpu/GpuMaterialStore.ts
    - engine/src/gpu/GpuMaterialVisibilityAbi.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/ReleaseLocator.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - examples/lib/local-assets-plugin.mjs
    - engine/src/assets/PcMaterialTextures.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/vsm/VsmAtlasRasterPass.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/gpu/GpuVsmGeometryAbi.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
---
# Dungeon / Bistro 效果组合性能诊断：2026-11-03

历史基线：本文采样基于 `724bebde` 及当时的本地修改；`25ca6fb7` 已以 Surfel GI V2 替换旧 SCGI。下文旧 owner、示例默认关闭和性能数字仅描述当时实现，不代表当前 V2 的接线、默认配置或性能。

本文记录真实浏览器观察、源码归因和优化优先级，不是新模块设计或正式性能资格。初轮仅做诊断；同日后续按用户授权修复 Bistro 材质发布，并将示例 SCGI 默认关闭，见第 7 节。没有实施算法性能优化，不将关闭 SCGI 称为同质量提速。沿用当前[模块导航](../README.md)和[验证合同](../VALIDATION.md)。

## 1. 结论和范围

1. 用户给出的 `/integrated/bistro-warkarma-texture-compression/index.html` 并不存在；本机 Vite 返回 HTTP 200 的示例库首页，不是模型页。必须区分实际 Bistro 和 Dungeon Warkarma，不能把两者的模型规模、失败与计时混在一起。
2. Dungeon 的约 8 MB 模型确实不大。它的启动和稳态问题主要在 SCGI 的物理执行与准备闭包，而非三角形规模：本轮观察到 801 个 Product 的逐 owner 工作和 segment × Program accepted-hit 作业乘积。
3. 全组合冷启动首个完成帧约 38.9 秒；静止、已收敛的一个 720p 窗口仍每帧编码 3,381 compute pass / 3,444 dispatch。关闭 SCGI、保留其余效果后，完整 command span 从约 34–40 ms 降至约 8–9 ms，提交吞吐从约 7–9 次/秒恢复到约 58 次/秒。
4. 真正的 Bistro 页面原有首帧前正确性错误：`closure texture role specularColor is not resident`。同日后续已修复并验证完整场景出帧；关闭 SCGI 后仍有明显启动与像素成本，见第 7 节，不与初轮 Dungeon 数字混用。
5. SSSR 是 SCGI 之外最明显的像素相关成本；VSM、Ultra AO、Native AA 还有次级固定成本，但不应先砍它们来掩盖 SCGI 的命令爆炸。

## 2. 环境、证据和限定

- 源码 HEAD：`724bebde3ac0d10d400d533391ad4557a7fce1c3`；工作区保留之前的 Quat.normalize 最小修复及回归测试。初轮只新增诊断文件；同日后续材质和示例默认值修改尚未提交。
- 实际设备由 `nvidia-smi` 确认：RTX 2060 SUPER，8,192 MiB；浏览器报告 NVIDIA/Turing。不能把示例中硬编码的 baseline 字符串当设备检测。
- Chrome 156，真实 WebGPU/BC，1280×720、pixelRatio 1、renderScale 1；另检查 1920×1080。
- 使用示例公开 report、现有 GPU command-span timestamps、独立 API 调用计数和短 CDP CPU sampling。GPU 页面串行；测试后释放场景并关闭诊断页。
- 原始文件保存在本机 `.local/perf-combination-2026-11-03/`，不提交巨大的诊断 JSON。cook 全部目标及 Playground 补跑/完整包验证已通过，XeGTAO 客厅按用户要求跳过。
- 这是定位实验，不是固定条件正式 P50/P95、驱动冷缓存或画质验收。冷启动与 GI-off reload 的浏览器缓存不同，不能把时间差直接提升为优化收益；计时 probe/JS wrappers 也有成本。
- 主相机 P0 为 `[81.343,72.898,81.716]`，target 为 `[2.336,7.058,-0.518]`。后续逐效果消融与作业计数使用另一个稳定相机 P1 `[-42.452,114.260,-62.495]`，target 相同。各 JSON 记录完整相机，不能假称整轮始终未变；P0 下已有同相机 GI on/off 对照，P1 下的各消融相机一致。
- timestamp 有约 65.536 us 的量化台阶，小 scope 的零不是零成本。完整 command span 可用，SCGI 开启时细粒度 timing 出现 `span-capacity-exceeded` / `query-profile-capacity-exceeded`，不能以不完整 scope 和作为完整 GPU 分解。

主要证据：`dungeon-default-cold.json`、`dungeon-gi-off-profile.json`、`dungeon-gi-on-warm-profile.json`、`dungeon-gi-on-steady-work.json`、`dungeon-ablation-results.json`、`dungeon-gi-off-reload.json`、`bistro-default-failure.json`、`bistro-material-role-analysis.json`。

## 3. 为什么文件小却很慢

| 事实 | Dungeon + Playground | Bistro |
| --- | ---: | ---: |
| 源文件 bytes | 8,033,228 | 1,035,637,812 |
| 源三角形（含实例） | 86,875 | 2,829,226 |
| 实例 | 842 | 1,329 |
| Geometry Product | 801 | 1,269 |
| 几何/query 页 | 1,618 | 6,436 |
| 源材质 / 图像 | 33 / 24 | 132 / 405 |
| 全包 decoded geometry | 5,731,056 B | 196,339,840 B |
| 全包 decoded query | 1,075,128 B | 26,133,908 B |

下载文件大小、源三角形、GPU 已提交驻留、按屏幕分辨率分配的 history、每帧 dispatch 数是不同的量。当前 Dungeon 的 801 个小 Product 在 raster 路径不等于 801 draw，但进入 query/working-set owner 后仍带来大量命令。

720p 完整组合记录的资源计账约 529 MiB，Geometry Product 实际约 7 MiB，512 MiB 是上限而非已分配量。大头包括 SSSR（约 89 MiB）、Native temporal seed（约 46 MiB）、FSR3（约 33 MiB）、共享 transient texture/buffer、VT 物理 atlas 等。它们随像素、并发 frame 和实际 owner 生命周期增长，不随 GLB 压缩字节成比例增长。

`nvidia-smi` 当时整适配器显存使用约 2.3 GiB；该数字包含其他页面/应用和驱动，不是本场景独占显存。没有证据把本次 Dungeon 症状直接归为显存耗尽或 device loss，也不据此承诺 4GB 设备完整效果。

## 4. 冷启动：看似卡死的几个阶段

全组合、初次打开 P0 的观察：

| 边界 | 页面相对时间 |
| --- | ---: |
| 开始读取 release | 0.85 s |
| 全 cell/model 激活后开始共享资源准备 | 11.27 s |
| Renderer 的必要 scene/view pipeline 准备开始 | 约 18.6 s |
| 首次 submit | 页面时钟约 34.0 s |
| 首次完成通知 / 示例 firstUseful | 约 39 s |
| 示例 fullQuality 标记 | 76.6 s |

注意 Renderer 与示例计时原点略不同，不能精确相减混用；`fullQualityMs` 在代码中只表示当时的纹理 demand ready，不证明 geometry/VSM/SCGI 全质量，也不是正式画质验收。初次样本约 98 秒时仅完成 20 帧，仍未 view-settled。

### 4.1 首帧前的全量串行激活

`examples/lib/cooked-scene.ts` 先逐 cell 激活，再 `renderer.prepare(scene)`，全部完成后示例才建立渲染循环。`loadAssetRelease.ts::activateCell` 虽把 instance blob 按 16 项 readMany，但批内仍逐 block `await #model()`；模型 metadata、图像目录与 locator 又有依赖链。因此不能把它理解为全程并行、visible-first 离线加载。

P0 冷样本仅这一边界已消耗约 10.4 s；GI-off reload 仍需约 9.3 s 才激活完成，首帧约 14.5 s。这说明除 SCGI 外还有 loader/准备的独立改进空间，但不同缓存状态的时间差不是严格归因到单个函数的 CPU 时间。

### 4.2 Pipeline 与 publication 暖启动风暴

API 计数从约 19 秒的 119 条 pipeline 增长至约 51 秒的 491 条、71 秒的 944 条，长冷样本包含 1,543 次创建。后续完成 refinement 与相机/配置变化后累计到约 2,330 次，不应把这些都称为“不同 shader 数”或“同 shader cache 失效”。

具体来源：

- `ScgiRenderer.prepareSteps` 在 query instance/material/cut/工作集配置变化时构建完整新 candidate，并退休/re建 estimator。
- `ScgiQueryScene` 逐 Product 建 working-set，构建 BLAS/TLAS；`ScgiQueryArena` 以实际 pairCount 形成 BVH plan，多个数量会生成多个布局常量变体。
- `ScgiQueryTraversal` 把 ray capacity、pageId、plan offsets、Program、mode 等加入 WGSL。pageId 是动态身份，却写成 shader literal，会扩大 PSO key 空间。
- `ScgiEstimator.create`、hit-work/resolve 的部分 pipeline 直接走 queue 创建，没有共享 descriptor cache 的同等复用边界。
- BVH 内有明确串行 compile，且部分候选在 prepare 链中同步等待。这可能保护驱动编译工作集，却仍形成首帧前长关键路径；不能无依据直接把 concurrency 调大。

最长主线程 long task 3.407 s；一个 shared query transforms async pipeline promise 约 5.8 s，部分 Appearance pipeline promise 约 4 s。这些是 host/promise wall，含编译、排队和回调延迟，不是 GPU 渲染时间或可相加的 CPU busy。首次提交后的 queue completion 观察也约 5.5 s；没有独立首命令 GPU 时间，不能进一步宣称那 5.5 s 全是 GPU 算法。

## 5. 稳态：最关键的两种乘法

P1 已收敛、无最近 geometry page 变化的完整组合，每个提交观察到：

| 作业 | compute pass / frame |
| --- | ---: |
| query working-set reset | 801 |
| query world demand | 801 |
| complete scene query（trace 和 accepted material 共用 label） | 1,604 |
| 其他 compute | 175 |
| 合计 | **3,381** |

另有 11 render pass、3,444 dispatch、27 draw 调用。GI-off、其余效果打开时为 103 compute pass（含两个诊断 command marker）、164 dispatch。

### 5.1 Product × 全实例 working-set 扫描

`GeometryQueryWorkingSet` 每个 Product 的 reduce 都 dispatch 全 `source.count`，shader 内再用 product slot/generation 拒绝无关实例。本例约为 `801 × 842 = 674,442` 个逻辑 instance 检查域，每帧还有 801 个 reset/reduce owner 和 delayed readback ring。间接 dispatch 不会消除 CPU 编码、pass validation、ring poll 和 owner 管理成本。

该现象是源码和 API 计数共同证实的，不是根据某个宽泛命名猜测。实际 GPU 字节流量未独立测量，不能把 record stride 直接乘算后当 DRAM bandwidth 结果。

### 5.2 accepted source segment × Native Program

重要：不是“801 次 BVH trace”。当前稳定样本的 estimator Cost Card 是：

- closest traversal 1 次；shadow traversal 1 次。
- closest accepted-material dispatch **1,602 次**，即本场景约 `801 segment × 2 Native Program bins`。
- closest query 总 dispatch 1,613；shadow query 6；estimator 整闭包上界 1,635。

`ScgiQueryExecution.create` 对 arena 的 source segments 循环，再对所有 material bins 循环；`encode()` 无条件编码全部 diffuse owner。现有 hit-work 按 Program 压缩，不是按 `(source segment, Program)` 做完整 work-domain 压缩；每个 segment shader 仍获取同一个 Program bin 的 indirect 参数，再由 shader 内身份检查拒绝不属于自己的 hit。因此即便某段没有有效 hit，也付出了大量空/重复命令与筛选成本。

WebGPU 的 metadata/bank storage binding 上限确实存在，本样本 closest descriptors 已达 16 storage；不能要求跨所有 Product 随意 bindless。优化必须将实际有 hit 的兼容 segment/window 与 Program 队列绑定，而不是仅合并源码函数或直接造 megakernel。

### 5.3 CPU 还被例子里的统计掩盖

全组合稳定提交间隔约 95–140 ms，GPU command span 约 34–40 ms，说明 GPU 时间之外有显著 host 编码/调度成本。短 CPU profile 看到 beginComputePass、setBindGroup、query updateView、staging allocation、cut/matchesCuts、scheduler pump 和 GC；profiling 开启时还包含 `nativeScopeSummary`、timing-parent 检查。

不能拿页面 CPU P50=0.005 ms 宣称“CPU 几乎免费”：示例把被 admission 拒绝的同步 render() 快速返回也放在样本中，不包含全部 async resume 和后续准备 wall。诊断刷新每 500 ms 又两次读取最近 32 帧、遍历 scopes。应把真实成功提交 CPU segments、async wait、GPU completion、RAF 和 presented FPS 分开。已有 FPS 是 submit notification 吞吐，不是显示器呈现 FPS。

## 6. 效果组合与分辨率

同一 P1、720p、GI 已关闭后的短消融：

| 配置 | GPU command span P50 | 解释 |
| --- | ---: | --- |
| 其余默认全开 | 9.11 ms | SSSR + VSM + Ultra AO/3 denoise + FSR3 + physical sky |
| 再关 AO | 7.86 ms | 此窗口 AO 整闭包约 1 ms 量级 |
| 再关 SSSR（独立重复） | 5.96 ms | SSSR 约 3 ms 量级 |
| 再关 FSR3 | 8.13 ms | Native AA 约 1 ms 量级，不是低分辨率超分 |
| 再关 VSM | 7.27 ms | 阴影属于次级成本；P95 较抖 |
| 其余默认全开，1080p | 18.02 ms | 像素数为 720p 的 2.25 倍 |

这是诊断消融，不是质量等价优化。不同效果会改变 NativeSurface receiver/lighting 依赖，不能把上述差值直接求和当独立成本。

完整 scope 的单帧观察中，720p SSSR 约 2.8 ms、NativeSurface 约 1.9 ms、AO main 约 0.8 ms、AO denoise 约 0.2 ms；1080p 对应约 6.7/4.1/2.0/0.4 ms。物理天空/aerial、HZB、FSR3 pyramid 还有真实工作，但不应当作本次长时间无响应的第一原因。

SSSR 每 lobe 有双 radiance/statistics、normal/depth history 和多阶段计算，当前 `RendererCore` 对启用反射强制 `base-coat`。优化可以研究是否由 immutable graph 证明 coat 不存在时选择 base-only；不能把“本帧 coat factor 为 0”当永久无 coat，以免破坏后续 numeric edit。仅减少分辨率或关闭效果是用户可选质量分档，不是同质量性能改善。

GI 默认 focus 在远景相机位置，最大 cache 半径约 15 world units，而 subject 在相机前方约百米。本轮未验图，不宣称 GI 画面没贡献；但应核验示例 framing 与 cacheFocus 的目标一致性，避免为不能覆盖主体的 field 支付全闭包成本。改变 GI 覆盖/品质必须显式授权，不能作为内部性能修补偷偷调整。

## 7. Bistro：先修正确性，再谈稳态

真实 Bistro 页面在约 32.84 s 的 GPU Render World publication 阶段抛错，frame=0：

```text
Material '' closure texture role specularColor is not resident
packGpuClosureMaterial -> GpuMaterialStore.stage -> GpuRenderWorld.stagePublication
```

CPU 独立加载当前 Bistro release 的 132 个材质，发现 **128 个仍有 raw specular-color texture 引用，但不再属于 canonical live samples**。`AppearanceGraphCompiler` 会按 Image Product 常量折叠 channel；`materialTextureLeaves()` 与 TextureResidency 按编译后 live samples 驻留；`GpuClosureMaterialAbi` 却对 raw `texture_specular_color` 要求 textureRefs。这是折叠常量与 closure/route packing 的生产消费者不一致。

### 7.1 同日后续修复与验证（SCGI 始终关闭）

已在同一 publication 单元统一消费者：`GpuClosureMaterialAbi`、`GpuMaterialStore` 的 route 与 visibility packing 均以 `canonical.appearance.samples` 的 live texture 集为驻留依据。常量折叠角色不再产生虚假 residency 依赖；数值仍由原生 Appearance Graph 求值，不改 specular 的 sRGB 解码与 factor。真实 live texture 缺失仍报错，不删断言、不强制死纹理驻留、不改 cook、不缩场景。coat 的 live 依赖不再由当前 factor 是否为零裁掉，保证后续 numeric edit。

本次是本地 publication glue 修复，不引入或替换渲染算法。成本为 publication-time live texture Set 构建、至多十个角色查询；不增加 GPU bytes、dispatch、pipeline、submit 或逐帧纹理扫描。架构复查确认 residency producer 与 closure/visibility/route consumer 使用相同 live 集；slot、generation、commit/abort/retry 和 retirement 仍归原 owner。

验证结果与边界：

- fresh `node tools/test-build.mjs`、examples TypeScript 检查通过。材质 closure/store + 示例默认关闭回归 **9/9**；新回归在修复前产物中有 3 项失败，证明能捕捉原问题与零 coat 依赖缺口。
- 额外 native material publication/mutation/bindings/scene 消费者检查 **25/26**。唯一失败为 `native-material-scene.test.mjs` 的 `binding reuse observes route values, physical bank identity, generation and live mip publication`；修复前隔离产物同样 **25/26**、同一断言失败，保留原失败，未放宽断言或当成已通过。
- 真实完整 Bistro release：132 材质、2,829,226 source triangles；1280×800、pixelRatio/renderScale 1，VSM、Ultra XeGTAO（3 denoise）、Balanced SSSR、FSR3 保持开启，Bloom 原默认关闭。SCGI 无 pipeline 创建，未进行任何 GI-on 运行。
- 第一次干净浏览器运行 firstUseful 约 **75.01 s**，texture-ready 标记约 **76.31 s**；最终 155 次 pipeline 创建、0 失败。该样本没有驱动冷缓存隔离，不将其称为正式 cold benchmark；它仍暴露出 SCGI 之外的启动等待。
- 初始视角记录到 frame **2020**，`nativeMaterialPublication=true`、full geometry settled、173 TextureProducts / 217 live texture leaves、10 MASK 材质及 exact coverage metadata。最近约 6 秒提交吞吐约 **39.7 次/秒**，CPU render-call P50/P95 约 **7.32/9.00 ms**；不是 presented FPS，也不是成功提交帧的完整 CPU 时间。
- 近景通过现有 `closeView()` 切换、重新 settled，记录到 frame **4963**，155 次 pipeline 总数不再增长。独立监测与 Renderer device monitor 均为 0 uncaptured errors / 0 device loss / 0 failed completion；检查远近景截图，确认非黑屏且有立面纹理细节，但不冒称参考图、MASK 边缘或反射数值画质验收。
- 近景 118 个 complete、无 incomplete reason 的 instrumented submitted frame：完整 command GPU span P50/P95 约 **18.74/22.48 ms**；主要单独 scope P50 为 SSSR common 约 **4.92 ms**、NativeSurface compute 约 **4.39 ms**、VSM geometry raster compute 约 **3.08 ms**、XeGTAO main 约 **0.98 ms**。这些 scope 不是完整 owner 成本，相互嵌套或汇总关系不得直接相加；采样工具有额外成本，不据此宣称正式性能提升。
- Release 后 texture owner 为零、geometry allocated/metadata bytes 为零，无异常。回归同时覆盖 constant specular 数值和 edit、live texture 缺失、folded base/specular route、abort/retry；并非只检查浏览器“不抛异常”。
- 释放后 reload 再次通过，firstUseful 约 **67.62 s**；记录到 frame **1856** 时已 settled、publication=true、0 GPU errors / 0 failed completion / 0 SCGI pipelines，最终 frame **2659** 释放，纹理与几何 owner 再次归零。缓存条件不同，不能把两次启动差值称为优化收益。

本机证据位于 `.local/bistro-material-fix-2026-11-03/`：`bistro-after.json/png`、`bistro-close-profile.json`、`bistro-close-scopes.json`、`bistro-close.png`、`bistro-release.json`、`bistro-reload.json`、`bistro-reload-release.json` 与 targeted/baseline 日志。近景采集开启 timestamp instrumentation，不能与初始远景吞吐直接比较；完整 command span 与其余统计以原始文件为准。最终导航到 about:blank 时，页面级诊断注入因该非安全页面无 GPUDevice 产生 ReferenceError；发生于已释放之后，不属于 Bistro GPU 错误。诊断页已关闭。

示例策略：Bistro 显式禁用 SCGI；Dungeon、Sponza、SCGI Lab、Cornell 的启动与恢复默认均为 off，Dungeon 不再由旧 `?gi=1/quality` 链接自动启用。保留手动诊断开关，但本次没有开启。其他示例保持既有关闭状态。

### 7.2 首帧六七十秒的进一步拆解（SCGI off）

结论：**先是逐 cell/block 串行加载及 locator 目录抖动，再是原生材质 pipeline 编译屏障；不是 132 个材质 record packing 花了三十秒。** 纹理 bootstrap 也有真实成本，但与编译重叠，不能重复相加。Cooked 路径没有读取整份 1.04GB GLB，也没有 runtime geometry cook。

#### 原两轮记录能确定的边界

下表由第 7.1 节两轮原始 JSON 重新计算，没有补跑或替换原结果。阶段为 wall time，单位秒：

| 阶段 | 首轮 | Reload | 说明 |
| --- | ---: | ---: | --- |
| Renderer.initialize | 0.707 | 0.183 | 已含首批固定 pipeline，不能再加累计 compileMs |
| Release root + scene/material catalog | 0.232 | 0.112 | 不是整个场景加载完成 |
| Catalog ready -> 全部 cell/model 激活完成 | 38.495 | 30.879 | 本轮第一大加载段 |
| Renderer.prepare(scene) | 33.262 | 34.473 | 含 geometry admission、材质/VT stage、pipeline 与 bootstrap |
| prepare ready -> 首次 GPU completion | 2.067 | 1.776 | View/effect readiness、首帧 CPU encode、GPU fence 等 |
| 示例 firstUseful（从示例 started 计时） | 75.009 | 67.623 | 还包含示例前序初始化；不是 navigation 或 presented time |

时钟必须归一：示例 phase/firstUseful 使用 `performance.now() - started`，Loader 和 Renderer initialization 使用 navigation-relative `performance.now()`。两轮 offset 分别约 1.202/0.815 秒。直接相减会凭空制造或漏掉约一秒。

`loadCookedScene` 还有两处观测限制：`textureProductsReadyAtMs` 直接赋 `catalogReady`，此时图像目录尚未全部解析；`materialPipelinesReadyAtMs`、`mandatoryTexturesReadyAtMs`、`rootsReadyAtMs` 都直接赋整个 `renderer.prepare` 的完成时间。这些是粗 boundary/别名，不是独立的实际阶段计时，不能证明“全是材质编译”或“纹理早已 ready”。`rendererInitialization.firstPrepare*` 则属于 View pipeline readiness，不是上述 `renderer.prepare(scene)`，也不能混称。

#### 新鲜逐边界诊断

保持完整 release、1280x800、renderScale/pixelRatio 1、VSM / Ultra XeGTAO / Balanced SSSR / FSR3 开启，SCGI off。仅在工具浏览器响应中追加函数 wrapper，不修改仓库生产源码；使用逐条 GPU API spans、AssetAccessObserver、Resource Timing、主线程 2ms CPU sampling。

本轮 firstUseful 为 **82.112 秒**，不能替换原两轮自然样本或称为回归：路由诊断禁用了 HTTP cache，另有采样/wrapper 开销，驱动缓存状态也未隔离。Local asset middleware 本身已返回 `Cache-Control: no-store`，所以 locator 在正常开发环境同样不会因浏览器缓存而免去重读。主线程资源记录不包含所有 worker HTTP，以下请求数限定为主线程/指定阶段。

| 互不重叠的关键路径阶段 | 实测 wall | 嵌套/重叠关系 |
| --- | ---: | --- |
| 全部 cell 激活 | 49.039 s | 9 cells；其中 `0,0,0` 单 cell 为 45.357 s |
| ScenePublication.prepare / geometry admission ready | 5.411 s | 独立于前段；1269 Geometry Products；内部 load 未逐方法分解 |
| ScenePublication.build | 0.070 s | CPU source 快照/组装 |
| prepareTextureProducts | 0.010 s | 复用 cooked 产品；不是 GPU uploadImages |
| GpuRenderWorld.stagePublication | 0.812 s | 包含 TextureResidency.stage 0.747 s 和 GpuMaterialStore.stage 0.040 s，不再相加 |
| prepareNativeScenePipelines | 20.341 s | 包含并行的 material pipeline readiness 与 texture bootstrap |
| prepare 尾部提交/完成 | 约 0.039 s | 由整个 prepare 26.684 s 的剩余边界计算 |
| prepare ready -> 首次 submit | 4.715 s | 含 SSSR / View pipeline readiness；仍有未细分调度/就绪等待 |
| 首次 submit -> GPU completion | 0.490 s | CPU 观察到的 queue fence，不是硬件 GPU execution timestamp |

粗时间线（navigation-relative，非示例 elapsed）：catalog ready 2.497 s -> activation ready 51.545 s -> geometry ready 56.956 s -> stage ready 57.850 s -> native ready 78.190 s -> prepare ready 78.230 s -> first submit 82.945 s -> completion 83.435 s。示例计时原点约 1.323 s，故 firstUseful=82.112 s。

#### 瓶颈一：locator 缓存容量与访问局部性不匹配

激活阶段的独立 Resource Timing 记录：

| 主线程请求类别 | 请求数 | 不同 URL 数 | response body 累计 |
| --- | ---: | ---: | ---: |
| `locators/*.oelc` | **4571** | **256** | **31,994,408 bytes** |
| `shards/*.oepack` Range | **5281** | **24** | **7,735,020 bytes** |

同一个 shard 的不同 Range 不是重复内容，不能简单去重整份文件；但 locator 是同一个 immutable 完整目录页，重读确实是相同页面。256 个 locator 页的独立 body 合计仅 **1,782,824 bytes（1.70 MiB）**，累计传输约为唯一内容的 **17.9 倍**，最频繁的目录页重读 23 次。后续 geometry admission 还额外出现 304 次 locator 请求（235 个不同 URL）。

源码链条：

1. `AssetRelease.location` 使用 SHA-256 前两个字符选择 256-way prefix 页；各 model/geometry/image 的内容 hash 使访问分散，缺乏场景局部性。
2. 缓存按 `bytes.length * 8` 计费，上限 8 MiB。当前全集按相同启发式需约 **13.60 MiB**，超过上限；这是代码计账，不是测得 JS heap。
3. 淘汰 `Map.keys().next()`，命中未刷新顺序，实际是 **FIFO**，不是 LRU。串行走遍模型/材质时不断淘汰并重新下载、校验、解析同一 prefix 页。
4. 每次重读再次做 `readReleaseLocators`、hash/URI/extent 验证、hex/string、Map 与对象构造。CPU profile 在激活段约 49.04 s 中有 **34.00 s main-thread idle**，也有可见的 locator 解析/字符串成本；说明不是主线程一直跑数学算法，但 idle 不表示网络、worker、驱动或其他进程没工作。
5. 示例外层逐 cell `await activateCell`；内部 block payload 虽以 16 项 readMany，批内仍逐 `await #model`；model -> geometry JSON -> metadata -> materials，材质中又逐图像、逐 item locator `await`。现有四个 IO credit 不等于这条依赖链能始终四路并行。
6. 开发服务每请求还执行路径检查、realpath/stat、打开 stream；数千小请求放大固定开销。服务端尚未单独 profile，不能把所有 HTTP 时间归给磁盘或某一次 stat。

AssetAccessObserver 同时确认激活涉及约 1275 model、1269 geometry-product、1269 geometry-metadata 读取；geometry metadata 总共约 4.61MB。27,623 次 digest 在本次采集窗口的累计 promise wall 约 0.565 s，无法解释几十秒。不能为提速删除 SHA/边界/身份校验。

#### 瓶颈二：28 个复杂原生材质 pipeline，四路编译形成冷屏障

- 首帧前共完成 **155** 个 pipeline，0 失败；其中 `Appearance/program` compute pipeline **28** 个，源码约 **148,204-167,632 字符/个**，不是 132 个材质各自一个 pipeline，更不是 1269 个 Geometry Products 各自编译材质。
- 28 个原生 pipeline 的 API promise 延迟累计 **75.243 s**，实际时间区间并集 **19.971 s**；registry compile 方法整体 readiness 跨约 20.15 s。它们落在上表 20.341 s native 准备段中，不再额外加到 prepare wall。
- 单个 pipeline 延迟中位约 **3.58 s**、最长 **4.86 s**；这是 driver/API 异步就绪延迟，含调度与可能的编译资源等待，不是独占编译 CPU 秒。`getCompilationInfo` 也有等待，并已包含于 registry compile，不能重复累计。
- `AppearanceProgramRegistry` 自己的 `maxConcurrentCompiles=4`；全设备 `PipelineCompilationQueue` 上限为 16，两层限制不同。实际原生 compute pipeline 峰值并发正好 **4**。28 个 job 在约七波中完成，解释为什么报告显示 concurrency=16，材质仍要等约二十秒。
- 所有 pipeline job 的 compileMs 合计约 **95.48 s**、queueMs 合计约 **18.74 s**。这是多 job 累计，绝不能相加宣称首帧等了 114 秒。原两轮 139.7/141.5 秒 compileMs 同理，不代表墙钟超出 firstUseful。
- registry 已按完整 descriptor 去重并在 device 内共享；snapshot 的数值参数另行发布。没有证据支持“缓存完全没用”或“每个材质实例都编译”。28 个 family 的不可合并原因尚未逐 shader 等价性审计，不能直接承诺合成一个，也不能改成 VM。
- 编译开工晚：必须等全部 cell 激活、geometry admission、texture binding/VT stage，才能生成当前 native descriptor 并调用 acquire。**加载和原生编译基本串联**，不是浏览器从一开页就把这 28 个 shader 与加载一起编完。

#### 纹理不是零成本，但不是 native 屏障的最长分支

`TextureResidency.uploadImages` wall **10.626 s**，与原生编译并发；1511 次 Renderer-owned hidden image batch 在该次启动中合计约 **9.03 s**（含 fence/排队，不是纯 GPU 时间）。细碎提交/逐 batch reader fence 有真实成本，但没有新增私有 submit，不能把这 10.626 s 再加到 20.341 s 上。上传结束约 68.816 s，原生材质最后 pipeline 约 78.190 s 才 ready，后面仍有约 **9.37 s** 不被 upload 覆盖。

`GpuMaterialStore.stage` 仅约 40 ms；`TextureResidency.stage` 约 747 ms 主要为 VT page/route 元数据构建，CPU profile 可见 `addressed/axisCells/page`。它是次级可优化点，不是六七十秒的主因。近帧前的 SSSR pipeline 本轮约 0.523 s 的并行 API 区间、View 必要 pipeline readiness 约 1.038 s；这些属于额外就绪链，不应先关闭 AO/VSM/SSR 掩盖上游问题。

#### 优化顺序和成本边界（候选，尚未实施）

| 优先级 | 候选 | 成本/收益边界与约束 |
| --- | --- | --- |
| P1 | 修现有 locator 表的容量/表示/访问局部性 | 优先考虑保留紧凑验证后 binary 页、按需解码/索引，避免每页重复膨胀全量对象；若仅提高 expanded 缓存上限，本场景同计费模型需额外约 5.6 MiB，不作为全设备固定涨预算方案。无新增 GPU bytes/dispatch；保留身份、SHA、边界与 lifetime。 |
| P1 | 工作集内并行 model/metadata、按 shard 合并可合并读取 | 不先无限增大 IO credit；保持 cell 原子激活、相同 instance/material/geometry 完整性、abort/重试/容量。现有四 credit 下先减少串行 dependency bubbles。合并有 overfetch 与 staging 上界，不缓存/下载整份 shard 兜底。 |
| P1 | 稳定 native program family 提前准备，与 CPU 加载重叠 | 先核对真实绑定布局/物理 bank/VT/资源签名依赖；只提前 compile，不提前 publish 半成品世界，不增加帧内 GPU->CPU 控制。收益上界是可被前序加载隐藏的 compile wall，不是累计 75 秒；需协商编译工作集、取消与 device-loss。 |
| P2 | 28 个 family 的 shader/source/layout 审计，谨慎比较编译并发 | 保持 full-rate native 与全部材质语义；只移除不影响代码/布局的 specialization 或重复 source，不恢复 VM/降低 shading。4->更高并发可能增加 driver RAM/竞争，须同缓存条件比较峰值内存与完成 wall，不直接改成 16。 |
| P2 | Image batch 粒度和 producer/consumer 重叠 | 记录新增 staging/scratch/同时存活输入 bytes、fence 和 submit；保持 Renderer 唯一提交、完整必需数据、无漏页/overflow。当前约 10.63 s 分支被 compile 掩蔽，单改它不能从 firstUseful 稳定扣掉 10 秒；编译优化后可能成为新关键路径。 |
| P2 | VT page metadata 构建、示例 UI/ready 观测 | 当前 stage 不到 1 s，先级低于上述两大段；先修真实计时边界，避免继续误读统一 ready 别名。 |

locator 候选的 0/50/100% 机制收益可用本次固定访问样本粗算：在首次必要的 256 次以外有 4315 次重复请求；若消除 0/50/100% 的这部分，约为 4571/2414/256 次请求。只减少重读的新增 GPU 税为零；紧凑表 lookup/decode 的 CPU 与 retained bytes 是 break-even 要检查的代价。该计数不是预期可省 43 秒或 50% firstUseful 的承诺；其余 5281 次 shard Range 及串行 consumer 仍在，关键路径要实现后重测。

首屏优先激活/允许较早 coarse frame 可作为后续单独产品策略讨论，但本轮没有通过漏场景、换 fixture、关效果或降低质量缩短等待，也不把它等同于同工作量优化。

#### 本轮证据与未关闭项

- 原始 trace、主线程 CPU profile、资源/函数边界、分析脚本在 `.local/bistro-startup-2026-11-03/`：`startup-trace.json`、`cdp-metrics.json`、`startup-analysis.json`、`probe.cjs`、`analyze.mjs`。新鲜场景最终 frame=411、view settled、native publication 成功、无捕获到的 GPU 错误；SCGI pipeline 调用 0，正常释放后纹理/几何 owner 归零，工具页关闭。
- 未实施优化、同条件 A/B、驱动冷缓存隔离、后台应用清空、worker/driver 内部 profile；没有正式提速声明。主线程 idle/CPU sampling 不代替 GPU/worker 时间。诊断 hook 对 `GeometryProductMultiRuntimeV1.admit` / `Renderer.prepareView` 的名称匹配缺失已显式记录；几何只按实际存在的 `ScenePublication.prepare` 边界报告，没有假称获得内部细分。
- 第一次 probe 装配未命中 Vite 重写的 main script URL，缺少所需函数 hooks，已弃作分段样本。随后改成按实际模块响应注入，并核对 hooks/0 dropped；未将无效装配混入上表。
- 该无效装配的加载中途手动 Release 出现一次 `GpuScene cannot be destroyed during a pending mutation`。栈落在示例 `loaded=false` 分支先 `renderer.destroy()` 再等待 `loading` 的路径；这是一项独立的取消/生命周期风险，不是材质发布原错误，也不是正常等待的性能根因。本轮未修复、未专门重复定位；保存 console/栈，不能用后续正常 settled Release 通过覆盖原失败。

### 7.3 Locator / 加载链优化后的同场景对比

用户随后授权实施第7.2节的locator与串行加载链优化；实施、Cost Card、生命周期验证与完整限定见[Offline执行记录](../implementation/eengine-offline-asset-compiler-execution-2026-11.md)的Bistro Loader单元。无recook/repack、无shader/效果/质量变更：紧凑已验证binary locator页取代全页对象Map展开，仍8MiB预算；原16-block窗口内按既有4个IO credit批量读取/准备模型依赖，并保持cell原子发布和失败drain。不是简单扩大缓存或IO并发。

重新在修改前获取两轮轻量探针baseline（不是复用上一轮67/75秒），修改后同探针/相机/完整release/1280x800 DPR1 scale1；SCGI一直off，VSM/Ultra AO/SSSR/FSR3保持开启：

| 指标 | Before 1 | Before 2 | After 1 | After 2 |
| --- | ---: | ---: | ---: | ---: |
| 首次可用画面（s） | 56.924 | 51.868 | 31.944 | 39.606 |
| 全cell加载/激活（s） | 29.174 | 25.601 | 7.073 | 7.791 |
| Renderer.prepare（s） | 24.594 | 24.202 | 22.066 | 29.555 |
| 激活阶段locator requests | 4574 | 4574 | 256 | 256 |
| 激活阶段locator body bytes | 32,015,944 | 32,015,944 | 1,782,824 | 1,782,824 |

样本均值首次可用54.396->35.775s（约减少34.2%），加载/激活27.387->7.432s（约减少72.9%）。同场景256页各读一次；同8MiB预算下binary+页/容器计账约1.83MiB。激活shard bytes四轮均7,929,452B，Range仅5284->5281，不冒称下载少模型或按合批单独节约数十秒。完整132材质/1269 Geometry Products/2,829,226源三角形、173 TextureProducts/217 live leaves/10 MASK、相机、效果和resolution通过自动等值检查；每轮155 pipelines、0 errors/failed completion/SCGI，均达到fullGeometrySettled。远近景截图检查与正常release零owner通过，17项targeted及原100 placements消费者通过。

这是before-before-after-after的本机开发样本，不是driver cold-cache隔离或正式性能资格；后台应用未清空。prepare仍22-30秒且编译累计时间波动，说明下一个主瓶颈仍是native pipeline准备，不把这部分变化算作loader净收益。未做两项改动独立消融，也不以firstUseful缩短宣称全质量settled或稳态FPS提升。证据与冻结源在`.local/bistro-loader-2026-11-03/`，`comparison.json`由`compare.mjs`生成并核对完整性，页面已释放关闭。第7.2节数据保留为实施前诊断，不覆盖原失败。

### 7.4 用户转向运行时 FPS：当前完整 Bistro 的逐帧成本

本节只分析出帧后的运行时，不含加载/初始化。没有继续实施初始化优化，也没有修改生产源码。完整Bistro、SCGI一直off、Bloom原默认off；其他基线为VSM、Ultra XeGTAO/3 denoise、Balanced SSSR、FSR3 Native AA，1280x800、DPR/renderScale=1。先关闭timestamp计量约10秒提交吞吐，再独立开启现有live timestamp约8秒，读取118-120个完整submitted frames；两窗口不是同一批帧，GPU ms与FPS不可机械互算。关闭单效果/降低scale仅诊断，不是同质量优化，更没有改默认配置。

#### 有效固定视角结果

近景使用现有`closeView()`，position约`[34.7612,28.3214,32.7055]`、forward约`[-0.32338,-0.32338,-0.88930]`。采集前后及GPU窗口相机逐字段相等，warmup后无pipeline新增，观测开始/结束均view-settled，无errors/failed completion。GPU时间为完整command span硬件timestamp，CPU为同步render调用样本；不是全主线程成本或presented FPS。

| 运行配置 | 实际提交/秒（独立10s窗） | GPU整帧 P50/P95 ms | 同步render CPU P50/P95 ms |
| --- | ---: | ---: | ---: |
| 近景完整效果，样本A | 27.36 | 24.38 / 29.16 | 7.89 / 13.47 |
| 近景完整效果，样本B | 33.46 | 19.14 / 26.67 | 6.68 / 8.45 |
| 仅关闭SSSR | 32.84 | 17.24 / 18.42 | 6.72 / 8.44 |
| 仅关闭AO | 34.86 | 17.30 / 18.48 | 6.44 / 8.49 |
| 仅关闭VSM，复采 | 60.04 | 12.85 / 13.57 | 4.58 / 6.27 |
| 仅关闭FSR3及jitter | 37.26 | 16.84 / 21.04 | 5.02 / 7.72 |
| 完整效果、75%内部scale（960x600） | 37.05 | 13.70 / 14.48 | 6.16 / 8.58 |
| 固定远景完整效果、scale=1 | 38.66 | 9.90 / 10.75 | 5.79 / 7.99 |

远景是本轮显式camera position`[198.1232,162.7332,185.0664]`、target`[24.42185,17.98202,4.27225]`，不是近景对照中的同相机消融。以上是单机短窗与两次完整基线，后台应用/驱动频率/热状态未隔离，没有随机交错多轮；基线自身波动必须保留。**不应把AO关闭相对较慢样本A的7ms差值全算AO成本**，也不能把60FPS当关闭VSM可获得的精确长期保证。每项GPU scope与重复基线共同支持的是瓶颈排序，不是精确可加收益表。

完整近景样本B的主要GPU scope（不是完整owner总成本，不能与整帧再相加）：

| 已执行scope | P50 ms | P95 ms | 解释 |
| --- | ---: | ---: | --- |
| SSSR common stages汇总 | 5.24 | 8.39 | classify/intersect/reproject/prefilter/resolve/finish等；其他depth/noise/copy成本另在整帧 |
| NativeSurface winner shading | 4.78 | 7.14 | 材质、纹理、环境/直接光、阴影采样等融合工作，不是只算BRDF |
| VSM source/triangle-page chunks compute汇总 | 3.08 | 5.31 | 108次chunk compute累计；不含全部shadow generation/raster/alloc成本 |
| Ultra XeGTAO main | 0.98 | 1.64 | normals/depth预处理、3次denoise另计 |
| hierarchy generator一类scope | 0.39 | 0.66 | 非全部visibility总成本 |
| FSR3 accumulate | 0.33 | 0.59 | 不是FSR3全链；SPD/reactivity/RCAS等另计 |

#### 第一优先级：VSM既有GPU成本，也有显著命令/CPU税

独立8秒API调用计数+CPU sampling，完整近景279次提交：每帧约 **207 compute passes、115 render passes、424 direct dispatch、496 indirect dispatch、465 indirect draw、1 queue submit**。这些是API编码工作量，不等于每次indirect都有非零GPU有效工作。没有把drawIndirect个数说成实际三角形或实际绘制非空bin数。

同相机仅关VSM另测240帧：**77 compute passes、6 render passes、76 direct dispatch、53 indirect dispatch、32 indirect draw**。约130个compute pass、109个render pass、433个indirect draw差值集中在VSM及其shadow前置，而非132材质逐个全屏draw。

源码与计数对应：`VsmGeometryRaster.encode`无条件遍历`plan.chunkCount`；本场景108个chunk，每个source prepare/emit/count/prefix/scatter、一个raster pass，四个native coverage/cull bins各编码drawIndirect。chunkCount由workCapacity、pageCapacity、attribute vectors和约32MiB scratch预算推导，不由本帧非零dirty/active source chunk数直接缩短。`VsmAtlasRasterPass`每次执行仍调用encode，即使GPU会把某些indirect工作置零，CPU pass/bind/draw编码税仍在。

完整样本B FrameGraph execute CPU P50约3.91ms、pass encode累计3.73ms；无VSM样本约2.18/2.00ms。独立CPU sample中VsmGeometryRaster.encode inclusive约304ms/279帧（约1.09ms/帧，采样近似，含instrumentation税）。结合GPU整帧19.14->12.85ms、CPU与命令数变化，VSM是当前最明确的运行时优化靶点，**不能只盯shader ALU，也不能先加大scratch预算躲问题**。

优化研究方向：保留GPU驱动与完整caster/页覆盖，把无dirty/无active chunk变成GPU生成的有界work；CPU编码结构则研究如何避免108次固定边界的空工作税。在WebGPU不能让GPU动态生成JS render passes，不能用当帧GPU readback回CPU决定loop；需要重看GPU source stream/bin/raster调度与scratch成本，不能直接删chunk、跳页或按CPU猜dirty。开始实现前需成熟方案源码研究、Cost Card和完整coverage/overflow/temporal验证。

#### 第二优先级：SSSR和NativeSurface像素/带宽成本

SSSR common约5ms，是显著像素成本；NativeSurface约4.8ms，关闭VSM后约3.34ms，说明其内部也承担阴影采样等融合工作，不能把全部变化归为材质优化空间。降低内部scale到75%后GPU整帧约13.70ms（像素数为56.25%），CPU却仍约6.16ms、FrameGraph encode约3.78ms，吻合“GPU像素成本降低，固定命令/调度仍在”。这只是诊断分辨率分档，不是同质量提速。

API计数显示SSSR有两个lobe的classify/intersect/reproject/prefilter/resolve（每项每帧2次），与源码`for lobe < capacity.lobeCount`对应。Renderer请求base-coat，Native scene可根据graph proof收缩profile，但本场景实际仍为双lobe；**没有验证全场景coat不可达，不允许直接砍第二lobe**。方向应是核查真实lobe消费与完整graph证明、实际tile/ray工作量、历史与copy/带宽、稳定资源绑定。不能以当前factor=0删除后续numeric edit必须保留的语义。

#### CPU侧不是零成本，远景不能只按GPU倒数解释FPS

近景完整样本GPU约19ms、CPU同步render约6.7ms；不是纯CPU bound，也不是GPU倒数应有52FPS就证明浏览器错了。实际吞吐还受GPU completion、2 in-flight的latency admission、readback/retirement回调、事件循环与呈现节奏影响。样本B约10秒内completion deferral增加596、publication deferral为0、稳态无pipeline新增；当前证据指向GPU/完成背压，不是仍在编译或加载。提高in-flight只能改变重叠/延迟和内存，不是默认优化结论。

远景GPU整帧约9.90ms但提交约38.66/s，说明该视角还有明显宿主/调度/完成间隙；计量窗口分离且有后台噪声，不能精确用`1000/GPU - FPS`计算CPU缺口。需后续专门对齐submitted CPU、queue completion和presentation trace，而不是继续优化startup。

独立主线程采样还见`ScenePublication.captureFields`（包括material shapes、lease版本扫描）、NativeSurface prepare/validateProfiles、GeometryPageStreamingRuntime consume/prepare、VT反馈consume和示例refresh。流式/反馈是正常运行时工作，不等于再次加载整场景；它们在静止场景仍有扫描/分配机会。没有凭文件名直接认定全部可删，需要按dirty/version/实际队列逐owner审计。

独立4秒对象创建计数：142帧中1136次createBindGroup（**8/帧**）、141次createBuffer（约1/帧），**0 texture/shader/pipeline创建**。另一次1.5秒label probe定位47次buffer均为`VT/feedback frame header/64`，源码`VirtualTextureFeedback`每帧创建header。64B逻辑容量小，不是显存大头，但GPU对象/生命周期开销值得后续考虑frame-context复用。不能把8次bindGroup都归给SSSR（未按label逐一归因），也不把这项小税排在VSM/SSSR之前。

#### 后续只做运行时优化的建议顺序

1. **VSM active/dirty work与108-chunk命令结构**：最大、同时影响GPU及CPU；保完整阴影效果，不默认降低dirty budget、atlas或shadow质量。
2. **NativeSurface + SSSR full-rate像素工作/带宽与lobe需求**：先测实际工作和完整consumer，再决定消除什么；不造VM、全局proof/history或盲目megakernel。
3. **静态场景CPU dirty/version链、反馈及GPU对象创建**：避免无变化时扫描/重建与header churn；保material edit、abort/device-loss/lifecycle语义。
4. **AO/FSR3局部成本与host提交节奏**：AO main约1ms是次级；FSR3关闭并连同jitter改变采样，因此仅用于定位。不得以此冒称同画质收益。

#### 有效性、失败和证据

原始JSON/脚本在`.local/bistro-runtime-2026-11-03/`，`runtime-analysis.json`由`analyze.mjs`生成，自动检查有效8组camera前后/计量窗口相等、settled、0 pipeline增量、0errors/SCGI。完整场景正常释放后纹理owner/geometry归零，恢复全部基线效果后关闭工具页。没有生产代码变更，未启动上述优化实现。

保留而不纳入固定稳态表的记录：初始far/near段受到工具页输入相机移动与约1Hz RAF调度干扰；后来在工具页屏蔽输入、CDP focus/lifecycle active，并在浏览器单次evaluate内计时RAF和提交，使有效10秒窗约49-60Hz RAF。最初SSSR-off窗口仍在异步变体准备中（0提交、8个pipeline新增），被排除，ready复采无pipeline增量。早期fixed样本仍有textures未settled，也排除。`near-no-vsm.json`原timestamp窗仅9帧、调度异常，改用`near-no-vsm-repeat.json`的119完整帧。

尝试60帧capture时被现有DevTools byte reservation拒绝，原错误`Capture byte ceiling cannot hold its negotiated frame/sample limits`保留；没有扩大预算/弱化门禁，改用既有live profile的120-slot完整frame读取，并检查incomplete reasons。GPU工作串行，SCGI从未启用。后台应用/频率/温度、窗口调度和基线波动仍限制结果，不提升为正式P50/P95资格；每scope台阶约65.536us，小scope零不代表无成本。

## 8. 下一轮优化顺序与验收

下表保留初轮完整组合的候选优先级；Bistro locator/加载链单元已按第7.3节闭合。用户现已转向运行时FPS，后续按第7.4节的VSM/SSSR/NativeSurface/CPU链分析，不继续初始化或native compile优化。SCGI候选未启动，不因保留本表重新开启示例GI。

| 优先级 | 对象 | 保质量方向 | 最小验收 |
| --- | --- | --- | --- |
| P0（本次已修复） | Bistro material publication | canonical constant/live 角色与所有直接消费者一致 | 原失败与 baseline 保留；真实 Bistro 首帧、近景、释放；数值/edit/abort/retry 回归通过，正式画质比较未做 |
| P1 | SCGI accepted-hit work | 按实际 `(segment/window, Program)` work 分桶，避免 801×bins 全编码；保完整 Native Material/VT/normal | 同输入 query/hit oracle；无遗漏/错 segment；按空/50%/全命中记 dispatch、CPU 和 bytes |
| P1 | query working-set producer | 一次实例分类/分桶后批量生成 Product demand；在有依据的不变/dirty 语义下省重复工作 | 完整 delayed cut、rigid/instance mutation、材质/MASK、溢出、取消/重试与 GPU coverage |
| P1 | finite PSO family | page identity 等运行数据与 shader layout/code 分离；BVH 有界容量类；审计 direct-create owner | 真实唯一 shader key、pipeline 创建数与累计存活；driver working set；无跨代错误复用 |
| P2 | loader 首屏链 | 有界并行 model/metadata、保持 cell 原子发布；研究真实首屏依赖，不一律全量阻塞 | 同源冷/热分别记录 I/O、material、root、必要 PSO、first submit/complete；不省场景 |
| P2 | SSSR / full-screen bandwidth | 由完整 graph 证明 inactive lobe；实际 work/tile compact；避免无 consumer 中间产品 | 同清晰度/roughness/coat 质量与历史 oracle，720p/1080p 成本 |
| P2 | diagnostics 和 CPU seam | 不把遍历全部 scope 的 UI 放入稳态热路径；成功提交 CPU 与 deferred call 分开 | diagnostics off/on 对照、不吞 errors、完整 command span、细分容量饱和显式报告 |

这些是候选优先级，不是已启动的新大模块详案。开始某单元时再研究对应当前源码和成熟实现；既有来源采用边界见[renderer 来源账本](../porting/renderer.md)，不得用本轮实验替代算法/profile 研究或 adoption 证据。

每个优化先记 Cost Card：删除/新增 bytes、采样、随机访问、原子/屏障、pass/pipeline、工作集及 ideal/expected/worst。至少覆盖 0/50/100% 有效 query/hit、静止与移动、cold/refinement/settled、720p/1080p。不能只在远景空工作上提高 FPS，更不能删 query shadow、降低材质、裁场景或放宽 unknown/overflow 语义来换数值。

建议先做到“命令数与实际 work window/Program 数增长，而不是 Product × Program 笛卡尔积”，再评估大规模 GPU 数学 hot path。现有提交背压没有失控队列证据，不应先提高 in-flight 上限来隐藏延迟。

## 9. 初轮分析未完成的验证与后续归属

本节保留初轮分析边界，不覆盖后续实现结果。2026-11-03用户随后授权的VSM chunk调度优化，
实际修改、原失败、独立GPU oracle与完整Bistro同条件FPS/CPU/GPU对比统一读
[VSM执行记录](../implementation/eengine-vsm-quality-execution-2026-10.md#2026-11-03bistro-chunk-调度局部优化)，不在本报告重复维护单元状态。

- Bistro publication 已修复；没有执行全效果正式资格或完整性能消融，后续分析遵守用户要求保持 SCGI off。
- Bistro 已做一次近景观察；尚未做参考图、相机路径、多轮固定顺序、浏览器进程隔离/驱动冷缓存、热稳定或正式画质比较。
- SCGI 细粒度时间槽饱和，没有冒称完整 pass GPU 时间归因；工作计数和完整 command span 已独立记录。
- 初轮分析本身无算法性能修改、无同质量提速声明；后续VSM局部优化不适用此句。诊断页已释放，不留额外 GPU 场景持续消耗。
