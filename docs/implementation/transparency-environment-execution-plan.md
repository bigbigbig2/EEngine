---
id: transparency-environment-execution-plan
state: current
verifies:
  files:
    - engine/src/scene/Scene.ts
    - engine/src/render/WorldRenderState.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/render/program
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/environment
    - engine/src/render/surface
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/render/vsm
    - engine/src/render/reflections
    - engine/src/devtools
    - engine/src/devtools-ui/DevToolsPanel.ts
    - engine/src/render/passes/fsr3
    - engine/src/gpu
    - engine/src/shaders
    - engine/tests
    - validation
---

# Transparency × Physical Environment 执行计划

2026-11-07；性能计划修订于2026-11-08。本计划对应[最终设计](../design/transparency-environment-final-design.md)，只供后续用户授权后的逐大模块实施。**用户已授权实施M1～M3；改造、集中验证与限制见下方日期化记录。用户已连续授权§5.1的P1～P3；本轮实现与集中验证结果见该节收口记录。M4～M5未开始。** 输入联合稿保留原样。

## 1. 工作方式与依赖

一个模块包括 producer→实际产品→全部当前直接 consumers→绑定、reset、capacity、commit/abort/retry、retire。模块内可以连续重构、短暂断链；完成时只留一个生产 owner。不造空产品、兼容桥、第二套 renderer 或长期 A/B 算法。Git 负责追溯，不能为了跑旧表示测试恢复 retired owner。

执行使用仓库 `.agents/skills/` 内的相关 skill，不使用子 agent。每个模块开始先复核当时源码及近目录 AGENTS，沿本设计补充局部必要细节；不重新投票已确定方向，不自动跨越下一大模块。用户若只授权一个模块，完成、集中验证并汇报后停在下一边界。当前授权覆盖M3，结束停在M4边界，不自动开始Fog实现。

```mermaid
flowchart LR
    M1[M1 唯一环境成像与快照生命周期] --> M2[M2 完整 GPU-Driven 透明]
    M1 --> M3[M3 Weather / Cloud / Solar / IBL]
    M2 --> J[M3 内关闭透明与云的实际消费链]
    M3 --> J
    J --> M4[M4 Fog / Local Media / Volumetric Lighting]
    M4 --> M5[M5 联合画质 / 资源 / GPU 成本收口]
```

推荐顺序 **M1→M2→M3→M4→M5**。M2 的透明算法与 M3 的天气/云算法在 M1 后可独立开发：透明可在无云场景完整成像，云可在无透明场景完整成像；但本仓库按单人连续授权顺序推进，M3 关闭时必须消费已完成的 M2 fragment/receiver/prefix 接口。M4 需要 M3 的云太阳传输和真实 optical kernel，避免为雾复制云光照。Surfel GI、未来 Geometry cook 重构、Refraction/Water/Particles、Local Shadows 均非依赖。

不设独立“Unit 0 产品契约壳”。M1 必须产出真实 clear-sky/authored 成像；每个后续模块在自己的边界内完成画面、时域和必要成本，不把漏灯、VT非法 shader、无效阴影页或失控容量推给 M5。

## 2. 共同完成与验证规则

开发期间按需要执行 typecheck、目标 shader compile、极小 CPU/GPU oracle；不按每个 helper 跑浏览器/完整 benchmark。大模块连通后集中执行：

1. architecture review：核对真实 producer、完整写域、direct consumers、sole owner、图依赖、能力协商、容量、缺页/overflow、reset 与退休，删除本模块替换的旧依赖。
2. `npm --prefix engine run typecheck`、`npm --prefix engine run build`，使用新鲜 `npm --prefix engine run build:test` 后执行**显式选定**的 targeted tests；不按宽泛文件名扫全部类似测试。
3. 与该模块直接相关的独立数值/生命周期验证；GPU算法以最小真实输入→production shader→实际 consumer 输出核对。GPU 作业串行。
4. 模块自己的实际渲染闭环、开关/调节、动态画质、能力/容量/生命周期、粗粒度成本一次集中验收。功能不以比关闭效果更快为条件；优化候选仍算 break-even。

失败保存原输入、输出、日志、source/build 身份，依[VALIDATION](../VALIDATION.md#validation-failure-contract)先分类，再在当前 owner 修正并重跑受影响验证。不吞异常、不跳必需断言、不放宽容差、不缩最终场景、不藏未写像素。旧 ABI 表示测试删/迁移；材质数值、梯度/LOD、normal、HDR、motion、publication atomicity、abort/retry、device loss、唯一 writer 与 fence 语义转给新 owner。

各模块更新本文件对应的实际结果和[既有来源账本](../porting/renderer.md)：Local/Reference/拟移植/实际移植、固定 revision、license、具体函数、保留分支、适配差异、未覆盖项。禁止根据论文名或测试通过晋升 adoption；必须同时有来源核对、独立 oracle 和真实新生产消费。

### 每个模块的来源闸门

来源优先，并采用用户本轮明确允许的性能/架构适配：维持承诺功能与代表场景画质目标时，可自主调整采样、有限表示、重建和更新频率，不为每个修改重复请求确认。把具体差异、成本收益来源、误差/时域风险写入最终设计和本模块实施结果，模块闭合后集中验证；改变行为就改标Adapted profile，不能继续称完整忠实移植。没有证据不称无损或提速；不为每个小改动增加独立评审阶段。

| 模式 | 允许做什么 | 进入生产前必须具备 |
| --- | --- | --- |
| `Faithful algorithm port` | 按固定 donor 逐函数移植算法内核；只适配坐标、颜色、深度、WGSL、绑定和 dispatch | donor revision/license/source map；保留步骤核对；独立 CPU/WGSL 数值 oracle；真实生产 consumer；资源 abort/retry/retire |
| `Scoped algorithm port` | 只移植 donor 中与本模块匹配的完整阶段，明确排除 donor 宿主框架 | 同上，另加排除项和差异对照；不能把局部移植称成整个上游系统采用 |
| `Adapted algorithm/profile` | 以已读完的donor内核为起点，按成本与既定画质目标修改采样/表示/重建/频率等行为 | 逐项donor→本地差异、节省工作与新增固定税、适用范围/质量风险；模块集中独立reference与production验证。只保留一条生产实现 |
| `Reuse existing local owner` | 复用仓库已经存在的 Atmosphere、BRDF、FSR、SSSR、VT、VSM 数学/owner | 当前源码 direct consumer、ABI/lifetime 检查；不复制第二实现 |
| `Local integration / Original` | 实现 EEngine 独有的 FrameGraph、publication、ABI、receiver 合并、prefix 组织和 glue | 记录无匹配 donor 的具体否决原因；独立数学/生命周期/容量验证；不能用“参考实现”掩盖原创 |

不能靠简化丢身份、层/像素、尾段、缺页/溢出工作、正确写域或提交/退休语义。donor不适配时，先按以上授权比较并修正本模块方案、继续闭合；确需缩功能范围或代表资产有明显质量损失时，再在模块边界报告具体差异和依据，请求调整目标。不能把一般profile变化解释成一律停止实施。

设计中的Cloud半率/500主步/200 km、太阳图3×256²/48步（M3修订）、IBL10 Hz、prefix16 MiB/32点、Fog8×8×64均是**初始实施profile**，非最优参数或已验证画质。每个模块收口时据实际结果固定自己的最终数值并更新Cost Card，不保持多候选生产路径。

以下新测试名是**待新增的验证职责**，不是仓库已经存在的命令；现有入口以 `engine/package.json`、`tools/gpu-oracle.mjs` 和 validation runner 为准。增加测试应在模块收口时覆盖独立语义，避免镜像实现的伪测试。

## 3. M1 — 唯一环境成像、来源与 World/View 生命周期

**目标**：不用 Cloud/Fog/BLEND 就能完成一条真实 clear-sky/authored/none→Native/SSSR→EnvironmentResolvedHDR→FSR3/Post。一次替换旧 Sky/Aerial/Authored 成像职责；同时修正来源与光学色域，提供后续模块唯一出口。

**依赖**：当前已存在的 Atmosphere、Native Surface、SSSR、FSR3、World/View 和 command lifecycle。无新功能前置。

**主要源码与连续工作**：

| 位置 | 改造闭包 |
| --- | --- |
| `engine/src/scene/Scene.ts`、`engine/src/render/environment/PhysicalEnvironmentState.ts`、`engine/src/index.ts` | 显式天空 source 与独立 solar/air 输入、绝对时间/immutable snapshot seam；只导出真正用户能力，说明修改、错误与生命周期，不预建 Weather 框架 |
| `PhysicalEnvironmentRuntime.ts`、`PhysicalSkyIblResources.ts`、`WorldRenderState.ts`、`ViewRenderState.ts` | World 管有界 scoped lighting publication、View 选择；修 firstWorldView probe 独占；完整 active/pending/retiring/fence、失败清理、同 encoder 多 View uniform ranges |
| `shaders/atmosphere/runtime.ts`、`working_color.ts`、新局部 optical helper | 保现有 LUT/sun 数学；Rec.709 optical 基和 Rec.2020 HDR 的正确双向转换；段组合/identity/零距离稳定处理；不重写 Atmosphere LUT 算法 |
| `FrameProgram.ts/Bindings.ts/Lowering.ts`、`RendererCore.ts`、新 `EnvironmentResolve` owner | 有限 source key、唯一 FinalHDR、早期 opaque facts 与最终 facts 分工；真实 compute resolve，恒等路径裁剪，空几何仍可有 sky |
| `sssr_intersect.ts`、`SssrRuntime.ts`及其FrameProgram bindings | 本模块已启用空气时，对hit的receiver→hit段复用既有LUT；miss仍取完整sky IBL，不重复空气；在confidence融合前分别处理，清空介质时无额外query。不等M3才纠正clear-air反射 |
| `PhysicalSkyPass.ts`、`AerialPerspectivePass.ts`、`AuthoredEnvironmentBackgroundPass.ts` | 保可复用数学到 helper 后，删除旧生产成像调用、产品、pipeline preparation/dispose 和失效表示测试；不保双输出开关 |
| `Fsr3UpscalerRuntime.ts` 及真实 mask消费者 | Final color/facts 入口；T&C 入参接通，无新贡献可常量零；保持既有 FSR donor stages/曝光时序；Radiometry/Bloom 消费新最终色 |
| 已启用 `SurfelGiRenderer` 环境 binding | 选择同一完整环境 publication；此模块只迁移现有消费者，不改 GI 算法或让 GI 成为完成条件 |

**来源与算法要求**：这是 `Reuse existing local owner` + `Local integration / Original` 的组合模块。直接复用既有 Takram/Bruneton、Filament GGX/DFG、FSR 数学和许可证；source ownership、scoped cache、事务接线和颜色纠正没有匹配 donor，必须作为本地集成单独验证，不能宣称新增完整上游移植。

**模块完成条件**：

* 物理天空、太阳、opaque/SSSR、authored HDR、none/debug 均由同一合法图出图；背景/IBL/SSSR miss 来源一致。authored 下显式太阳/空气行为明确。
* 旧三个成像 owner 无生产调用；无第二张 EnvironmentBaselineHDR。Clear air 到几何、天空和太阳 disk 的贡献仅计一次。
* 两 View 的 probe/曝光/history 不串用；scope admission、source change、resize、Scene dispose、device loss、abort/retry 有完整资源处理。一次 World snapshot、每 View 独立选择，不共享被后一个 View 覆写的 uniform。
* 最终 HDR 的完整写域含天空、零几何和 unlit-only scene；early facts 保持 SSSR 无环，最终 FSR/Post 实际读新输出。

**集中验证**：

* 独立 double 颜色矩阵 oracle：彩色 RGB T 下验证 `M·diag(T)·M^-1`，检出旧的跨基底逐通道乘法；零距离/identity/分段组合/高低 P。
* 现有 `physical-environment`、`physical-sky-cache`、`frame-program`、`fsr3-frame-lifetime` 中直接受影响语义定点迁移；相关 sky-radiometry、sky-ibl-dfg、native-surface integration GPU例按受影响分支选取，不整类重跑。
* 真实 clear-sky/夕阳/彩色 opaque/authored/空世界，两相机不同位置与曝光、source切换、abort后retry、resize和device epoch。clear air 新旧差异若来自已证明色域修复，保留旧失败与独立数学依据。
* 粗成本记录删除的 Sky/Aerial 全屏读写、FinalHDR必要输出、IBL scope更新数与 active/pending/retiring峰值。没有 timestamp 时明确不提供时间结论。

### 2026-11-07 — M1 实施结果

**生产切换**：新增`EnvironmentResolvePass`，替换并删除`PhysicalSkyPass/AerialPerspectivePass/AuthoredEnvironmentBackgroundPass`及其stage/product/prepare/dispose/诊断scope。FrameProgram仅声明`environment-resolved-hdr`，Opaque/SSSR→一次Resolve→FSR3/Radiometry/Bloom/Present。RGB T在Rec.709 optical基作用，非零Reverse-Z一律视为几何，不再按0.0001漏远处像素；infinite Reverse-Z用近面有限点重建ray。

**来源/World/View**：公开`EnvironmentSource`、`source/setSource`、独立`solarEnabled/setSolarEnabled`与绝对`timeSeconds/setTimeSeconds`，snapshot冻结数组/source/time。固定Earth LUT依赖不扩大；每batch一份snapshot/参数，逐View按精确f32 capture anchor选不可变IBL，不使用25m舍入或firstView产品。已有4-entry cache扩为最多4个同批借用scope，全部commit/abort；借用项不得LRU驱逐，五scope在候选创建/编码前拒绝。物理World之间共享同device DFG；authored已有owner/DFG保持原实现。无受光consumer时不生产物理IBL。临时settings/uniform走command-local upload，cached graph late bind曝光/identity/LUT/目标，避免后一View覆盖前一View数值。IBL/fixed LUT按原queue完成fence退休。

**消费者闭合**：SSSR新增同owner的air specialization，在confidence融合前，仅hit用真实receiver→endpoint空气LUT；miss读完整选定IBL，不重复空气。原VNDF/trace/history/filter/composite保持。FSR3增加独立T&C输入，M1明确null=常量零，没有凭空分配全屏mask；reactive/validity沿现有分类。Surfel GI仅迁移到选定IBL/太阳binding，不成为运行前置。零几何通过`ZeroGeometryEnvironment`复用同Resolve/sky motion Seed/FSR/Post与缓存，不伪造Geometry owner；empty→geometry、unlit-only和关闭GI均可出图。

**来源映射**：复用仓库固定Takram/Bruneton atmosphere runtime、SunNode、Filament GGX/DFG、native oct sampling和AMD FSR/SSSR；source/scope/事务、色域纠正及zero-geometry lowering为Local integration。太阳盘compute显式quad差分替fragment fwidth，保角半径/向内smoothstep与photometry；没有重写LUT、多散射、BRDF或上游FSR阶段。既有来源账本同步本轮范围；没有新增完整外部系统adoption声明。

**集中验证**：

- `npm --prefix engine run typecheck`、`npm --prefix engine run build`与新鲜`build:test`；最终结果以下方收尾记录为准。
- 显式Node：`physical-environment`、`physical-sky-cache`、`atmosphere-lut`、`frame-program`、`fsr3-frame-lifetime`共40项通过，0 skip。覆盖snapshot/非法输入、来源、scope/cache多借用、DFG共享、容量前置、abort/retry、LUT/IBL fence、FrameGraph和真实T&C edge。
- NVIDIA Turing硬件、Chrome156：`physical-sun-disk`通过11种条件，708 lit pixels/108 edge pixels，最大归一化误差约0.0007253，沿原0.002容差；非零chromatic T、P、空间/地表遮挡/diagnostic均覆盖。
- `environment-optical`通过：production WGSL对独立double `M·(L+T·M^-1 C)`，彩色T/identity/P；错误跨基逐通道乘法负对照明确失败预期。
- `ibl-publication`通过：真实physical/authored生产→native采样、精确probe/sun、abort/retry、临时buffer与退休；`physical-sky-motion`通过全mip+diffuse回访逐bit相等（比较3293136 bytes），9个cache revisit均0producer pass。
- `sssr-algorithm`8组通过（原无介质数学/energy/identity/exposure/abort/rate回归）；M1真实Renderer执行air specialization并实际消费，未宣称独立高精度大气反射图像真值已完成。
- 新`environment-m1-renderer`真实Renderer：双View不同高度/曝光、无几何physical/authored/none、FSR/直通、编码中止后retry、resize；随后真Box+镜面地面/native material/SSSR（读回103个有效命中，实际执行air hit分支）、日落/source切换、五scope拒绝、device loss/new epoch recovery/重新出图。最终图只有一个Environment/Unified Resolve，零GPU validation error；25帧通过（含设备恢复后的2帧），最终扩展记录以JSON为准。保存PNG并人工检查天空/几何/authored输出，无云雾或透明资格外推。

**原失败与修正**：原日志留`.local/transparency-environment-m1/`。build:test尚在运行/源码更新后提前启动的两次oracle被新鲜度闸门拒绝，为tooling时序，不算GPU失败；新测试最初使用host不支持的assert.throws、缓存后在build-time注入无法触发、WASM/SSSR asset allowPrefix缺项，分别修正oracle并重跑原场景。新增hit覆盖fixture最初检查最后lobe raw但未提供有效coat，得到0hit；补齐镜面地面/coat的真实输入后103个有效hit，未放宽断言或生产数学。综合`native-surface-production`在既有AO `quality`退休参数处失败，发生前GPU errors为空；记为retired ABI test，不恢复旧AO、不宣称该综合oracle通过。实际M1主链由新专用Renderer oracle独立验证。

**架构/成本复核**：一queue、原frame submit；无本帧visible回读、无额外production submit、无BaselineHDR、无Cloud/Fog/BLEND占位。物理Sky+Aerial原两步变一次全屏read/write，消除其中间HDR读写；1080p可避免约8P read+8P write的逻辑访问，是否转为DRAM/时间收益未测。新FinalHDR为8P=15.82MiB；zero-geometry clear输入HDR+depth另12P，生命周期由FrameGraph池管理。每IBL set source+specular完整128²八mip与diffuse约357712B，4cached约1.365MiB，另加pending/retiring；初始LUT约16.164MiB，替换时active+pending另计。DFG32KiB在物理World间共用。最终component timestamp首次LUT+IBL约16.92ms，新probe完整IBL约2.05–2.07ms、命中0producer pass；仅短component测量，**不是Renderer P50/P95或提速证据**，移动相机连续新probe仍可能频繁更新，是本方案明确成本。

**最终收尾身份**：最终`build:test` source SHA256 `6d7912e5b392adff4e3b7934b57bfd30b9f15e6a8acc284d262d51bf54e7c1d3`，六个GPU oracle均以此生产输入身份通过；完整JSON/PNG/Node输出保存在`.local/transparency-environment-m1/`。最终`npm --prefix engine run build`成功；一次默认Windows TEMP下esbuild删除临时文件被拒绝，归类environment/tooling，改为本workspace临时目录后原完整build成功，未改源码或构建算法。Vite既有vendor `node:module` browser-external提示保留。`git diff --check`通过，未创建commit，未进入M2。

**边界**：M1功能/资源闭环已切换并通过以上集中检查。未做大场景全Renderer画质序列/同条件benchmark、跨GPU资格或新启用GI完整场景；M5仍负责最终组合，不把M1数值/画面结果提升为AAA全效果/性能资格。M2未开始；本轮停在其边界。

**稳定边界**：M1 完成即停止，等待 M2 授权。没有天气字段/云纹理占位分配。

## 4. M2 — 完整 GPU-Driven Forward 分层透明

**目标**：在 M1 的晴空、authored 或无环境中，真实 glTF BLEND 从 publication→GPU meshlet→fragment material/light/air→四近层+加权远尾→FinalHDR/masks→FSR3 全闭合。该模块不依赖 Weather，不能把光照、VT和时域留待 M3。

**主要源码与连续工作**：

| 位置 | 改造闭包 |
| --- | --- |
| `GpuRenderWorld.ts`、`CanonicalMaterial.ts`、`StandardAppearanceGraph.ts`、`gltfMaterials.ts` | 复核 BLEND/alpha/DoubleSided/receivesShadow/透明-only需求；保留 transmission 拒绝；材质分类动态修改与计数同步 |
| `AppearanceProgramRegistry.ts`、`GpuNativeMaterialScene.ts/Publication.ts`、`NativeMaterialBindings.ts`、render pipeline cache | 引入有限 render descriptor/lease，保 compute 明确类型；透明完整 graph 含 alpha；现有 banks/产品/CXY/纹理身份；所有变体完整 ready 后原子 publication |
| `NativeRasterWorkPartitions.ts`、`native_raster_partitions.ts`、`NativeVisibilityPass.ts`、`PackedVisibilityPass.ts`、`TemporalOcclusionWork.ts`、hierarchy shader | 保一次 hierarchy；透明在 opaque recovery 后 compact 全部存活 Work；独立 radiance route key；不借被覆写早期 index；双面 cone与LOD exact source cut闭合 |
| `frame_geometry_vertices`、`surface_geometry_completion`、`native_material.ts`、`native_surface.ts` 的纯数学 helpers、新 transparent raster shader/owner | 硬件插值与合法 dpdx/dpdy→CXY，BRDF/PBR/Coat/Unlit、背面normal；Reverse-Z只读depth；没有VB winner与额外DenseSurface |
| `virtual_texture.ts`、`VirtualTextureResidency.ts`、`FrameProgramLowering.ts` | fragment合法global feedback；wanted/used/overflow/tail语义；手动depth判断位于副作用之前；最后opaque/transparent/GI/query writer后finalize |
| `LocalLightWorkGenerator.ts`、`local_light_work.ts`、VSM receiver demand/Lowering | 透明meshlet保守receiver占用与opaque并集，一次light build；透明VSM page footprint在allocation前；保有效coarse/overflow语义 |
| 新 TransparentRaster/OIT targets、M1 Resolve、FrameProgram/Bindings、FSR runtime | FP32 Accum+R32F Reveal，单采样；`float32-blendable`、2个attachments、20B/sample及完整bindings/limits先协商；两者读layout为unfilterable-float；不需要storage或format-tier feature；无BaselineHDR；真实reactive/T&C/validity，保持opaque depth/motion配对 |

**算法来源**：最终设计§5/§12固定McGuire/Bavoil 2013的2014勘误版式(6)/(9)与Listing 3为数学来源；保留公式中的alpha乘法，明确camera-space米制距离与1/3000统一归一化。具体附件/resolve代码局部移植固定Apache-2.0 Diligent；不采用其color-dependent weight，也不采用已发现饱和的2015示例clip-depth权重。论文文档许可不冒称源码许可，不复制改写论文listing；权重按具名公式实现。FP32格式、零除分支、Rec.2020/pre-exposure、compute resolve、native材料接线为明确适配，不称完整Diligent Tutorial移植。

**完成条件**：

* OPAQUE/MASK原链保持，BLEND不进入winner、主depth、HZB或opaque SSSR。透明only/unlit-only世界、动态alpha、材料publication替换真实显示。
* 支持现有合法图/纹理/VT/normal/coat与alpha；图变体不随instance数字增长。编译失败/缺能力在publication前显式报告，无暗设FP16或测试专用替代shader。
* Point/Spot按自身fragment位置不漏灯；Physical Sun有效VSM需求与页采样闭合；透明不投不受支持的彩色阴影。
* GPU indirect/count/overflow、geometry缺页、previous-HZB恢复、BLEND↔MASK分类切换、VT请求与最后consumer fence都正确。无本帧GPU→CPU排序，无每instance draw。
* FinalHDR/FSR3真实读OIT结果与masks。无BLEND Scene不分配/清理OIT；有BLEND但本View不可见的固定税如实记录。

**集中验证**：

* CPU严格source-over/排序参考仅验证使用；真实GPU单层alpha=0/很小/0.5/1、HDR/P、Reveal色通道、Reverse-Z近远、背面normal/负尺度、非线性UV/LOD/normal-moment与已知材质数值。用解析 `1-(1-alpha)^N` 和shader附件核对低alpha多层Reveal，覆盖N=1000/alpha=0.0001，不能以“大概肉眼看不见”接受覆盖丢失。额外核对式(9)的alpha乘法、worldToUnit与米制尺度、near/FOV/正交改变时距离语义；距离权重单调/夹值及多层误差独立验证，不能仅证明没NaN。
* 2/3层彩板、高alpha凹面/交叉片、前后建筑、相机快速移动和透明UV动画；保存WBOIT固有误差热图，不能只assert出图。关键资产不可接受时停在M2纠正整体设计，不保双透明算法。
* 多纹理/VT压力、tail/eviction/反馈溢出、只透明受局部灯照明、opaque深度很远而透明近处有灯、VSM filter边界与page不足、HZB early reject后recovery。
* 能力缺 `float32-blendable`、大量uniquePrograms、queue满、candidate编译失败、abort/retry、resize、Scene切换、device loss；透明资源/lease无泄漏，FSR masks非空且实际被使用。
* 模块集中timestamp/资源账：work分类、route/空draw/PSO、fragment overdraw、MRT blend、final resolve、VT原子量、light-index放大、VSM新需求。比较无BLEND/有BLEND必要增量，不要求净提速。

**稳定边界**：M2完整透明闭合后停止；不提前开发Refraction/Water/Particles或Cloud cache。

### 2026-11-07 — M2 实施结果

**生产切换**：`NativeTransparency`→FP32 Accum/Reveal→唯一`EnvironmentResolvePass`→FinalHDR/最终mask/T&C→FSR3已接通。`GpuNativeMaterialScene/Publication`拥有完整alpha+radiance graph、明确render descriptor/lease和atomic readiness；opaque compute类型保留，BLEND不进opaque execution bins/visibility winner/depth/HZB/SSSR。最终recovery后复用四段GPU compact，没有二次hierarchy/排序/逐instance draw/效果submit。

**共享消费者**：抽出原`native_surface.ts`的lighting/material数学同时给compute和fragment，完整normal/coat/Unlit/native texture/VT路径保留。fragment先取得硬件derivatives，再在VT/material副作用前手动Reverse-Z深度reject。VT使用相同wanted/used/union/append/overflow，去掉workgroup mailbox；finalize移至透明最后writer。LocalLightWork与VSM allocation前均从现有source meshlet AABB生产保守receiver并集，actual-count indirect；无额外light builder。透明-only保留lit需求，AO/SSSR/屏幕GI只认opaque receiver；GI关闭全流程仍成立。

**实际纠正/准入**：实例DoubleSided关闭cone；负尺度winding/tangent沿共享raster。BLEND强制源切面，同时`GpuModelResidency`将含BLEND Product完整group页纳入现有activation固定驻留，包含refine header；仅强制细化而保bootstrap会漏面，已一并修正。初次pool按descriptor容量预规划；后续沿现有growth/abort/fence。128个完整route硬上界（最多1024分区），超出publication拒绝；不宣称大材质库性能资格。`float32-blendable`按adapter/device协商，无能力BLEND在publication前拒绝；两附件20B/sample，读unfilterable-float，无FP16替代或float32-filterable要求。

**来源**：固定Diligent `41fdf49f7a11a2424794f47ae16281a3fef377b7` Apache-2.0 weighted blend/resolve局部glue；原文件、许可、SHA账保存在`engine/tests/oracle/reference/wboit/`。权重数学为修订McGuire/Bavoil式(6)/(9)，不是Diligent颜色权重；distance单位、1/3000、FP32、compute Resolve为明确Adapted。论文文档CC BY-ND不作源码许可，不复制listing。PBR/IBL/VSM/VT沿既有成熟移植本地owner复用，不宣称重移植完整Tutorial。

**集中验证结果**：最终`build:test` source SHA256 `2367906937b1698f4f1964e63a8a0f80336c0b7cdd0441e49f450b04012f95cb`。最终完整JSON、Node/build输出及PNG保存在`.local/transparency-environment-m2/`。57项Node合同、4项M2真实GPU oracle及M1 Renderer回归全部通过；每项GPU结果都对应这个生产输入身份。已完成的验证包含：

- Node forward publication原子ready/半编译禁止commit、instance去重、query fence退休、compile失败/重试、缺feature在buffer前拒绝、route容量、device loss释放；alpha graph与exact source activation不修改provider；FrameProgram实际OIT/FSR产品；旧publication/Scene/Model lifetime/Native灯光合同回归。
- `transparency-wboit`真实FP32附件：alpha=0/0.0001/0.5/1、1000层低alpha、多HDR层与反序、米/厘米缩放；独立double公式及source-over误差。真实FinalResolve输出[1.5,0.5,0.25]、reactive/T&C约0.5且opaque validity=1。1000层Reveal真实约0.90481818，解析0.90483289，绝对差约1.47e-5。
- `transparency-partitions`真实最终work输入保原slot，early/recovered选中[0,1,4]，opaque/deferred/stale generation排除；以生产24B arena meshlet stride检查分桶。
- `transparency-fragment-feedback`真实fragment写65537个不同page和重复wanted/used，完整bitset、union唯一append、65536队列overflow=1；未将overflow当作完整append成功。
- `transparency-m2-renderer`真实96×64 Renderer：透明-only、lit/太阳/IBL/VSM、native albedo alpha+normal moment+coat、真实VT材质与finalize次序、BLEND↔MASK、动态alpha、单层radiance独立矩阵/Reveal=0.75/opaque depth=0、opaque前reject/后保留、负尺度/双面背视、abort/retry不推进frame、resize、FSR/bypass、无BLEND退休scratch且无OIT。透明近处Point sparse与完整DIRECT溢出路径数值一致。纯太阳遮挡对照中shadowed RGB=0、unshadowed非零，证明透明实际消费VSM；不是只编译或固定白。
- M1原双View/环境切换/几何SSSR/恢复oracle回归，保既有ownership语义。

**原失败保留与分类**：`.local/transparency-m2-*.json`与WBOIT/feedback日志保留原始失败。实现问题：FrameGraph新mask误用write导致v0未初始化；main hierarchy仍排除Transparent导致零work；VSM/Local receiver pass内上传uniform锁住encoder；分别修正create ownership、main selection和pass外upload。fixture问题：浏览器assert shim无throws、depth copy未覆盖整subresource、重复getMappedRange、constant纹理被合法DCE成常量、live immutable材质修改texture违反既有API、Spark测试kernel未显式注入、DIRECT强制mode与共享lookup尺寸不合；均改合法输入/使用原overflow DIRECT，并保原断言语义。稀疏/DIRECT首次使用连续jitter帧产生约0.1%差，切换bypass固定像素后数值完全一致，未放宽容差。原Native灯光两项依赖隐式AO默认，改为明确directional profile验证既有语义；没有恢复旧AO默认。

**成本与边界**：附件20WH B、最终mask5WH B、透明source几何固定驻留、route空draw、fragment overdraw/PBR/air LUT、tile/page原子并集与灯索引/VSM demand放大是本模块主要增量。采集96×64功能输入的透明raster/Resolve真实timestamp，仅作kernel接通与粗成本观察；没有FPS、正式P50/P95或相对关闭效果提速claim。WBOIT高alpha交叉/强色分离的误差仍是已选算法性质，完整AAA资产误差热图、长时域序列、VT多资产持续eviction/高路由吞吐、跨GPU与组合性能属于M5正式资格；不把本轮未测项目写成通过。

**最终收尾**：`npm --prefix engine run build:test`、完整`npm --prefix engine run build`（含typecheck/Vite/declaration）、上述57项显式Node用例、`transparency-m2-renderer` / `transparency-wboit` / `transparency-fragment-feedback` / `transparency-partitions` / `environment-m1-renderer`全部成功，GPU串行运行。使用workspace TEMP避免既有Windows工具临时目录问题；保留Vite既有vendor node:module提示。文档直接链接核对、`git diff --check`通过。

**画质诚实边界**：HDR压力输入（层alpha 0.35/0.6/0.2，距离10/100/1000m）生产WBOIT RGB约[6.33121,0.08035,0.15853]，有序source-over约[2.8442,0.8254,0.434]，明确存在较大颜色/高光偏差。原始GPU值与误差保存在`wboit-final.json`，独立可查看对照为`wboit-hdr-error.svg`；不能将其数值验证通过表述为与排序透明等价。选定无排序、无节点存储的WBOIT仍只有一套生产实现；这个质量风险必须在M5实际AAA资产评审中判断，不隐瞒、不声称已通过完整高alpha交叉资产验收。正式执行后如关键资产不可接受，须回到设计整体纠正，不能添加长期双算法。

**小输入成本实测**：本机Turing/Chrome156，96×64混合功能场景采到两次native transparent raster约0.0287/0.0300ms，统一Resolve约0.0138/0.0200ms；shared raster partitions各次约0.0274～0.0432ms（scope187包含opaque/recovery/transparent，不能全归透明）。不是同条件benchmark，不外推1080p或复杂大场景，不构成净收益声明。

**稳定边界**：M2生产闭包与本轮集中功能/数值/生命周期检查已完成，停在M3边界。不分配Weather/Cloud/Fog、不开发M3，不创建commit。

### 2026-11-07 — M2 透明画质与实际工作集复核修订

**授权与结论**：按用户要求停在M3前，复核强色WBOIT、高alpha交叉、运动拖影与真实工作集。纯WBOIT关键质量失败成立，已原子替换为[最终设计§5](../design/transparency-environment-final-design.md#5-最终选择四近层分层-oit-与加权远尾)的**四近层分层+加权远尾**。上方初次M2结果是原提交事实；其“高alpha风险留M5”的安排被本次修订覆盖。没有开始Weather/Cloud/Fog，没有新增另一套长期透明算法或history。

**改造闭包**：`NativeTransparency`一次partition后clear K4 buffer→插入raster→native lighting/air raster；`native_transparency`移植Diligent bounded atomicMin近层内核并按具名profile适配。材质publication同时持有两组PSO，缺一不可commit，失败同时退还leases；`FrameProgram`声明Near/Layers，`FrameProgramLowering`创建scratch，`EnvironmentResolvePass`一次合成并沿原FSR facts输出。128 routes的descriptor预算相应256，完整fragment limits和16WH layer buffer在准入前核对。旧纯WBOIT shader/resolve生产分支删除。BRDF/light/air仅第二遍一次；第一遍目前调用完整material evaluator，VT副作用可能导致重复纹理采样，不能称已完成alpha依赖裁剪优化。

**来源**：DiligentSamples `41fdf49f7a11a2424794f47ae16281a3fef377b7` Apache-2.0，原四个shader/许可/hash保存在`engine/tests/oracle/reference/wboit`。保持携带插入、duplicate、near transmission、两次raster；明确改变Reverse-Z表示、T8 round、低alpha阈值、weighted tail、coverage归一化，详[来源账本](../porting/renderer.md)。称Adapted algorithm/kernel port，不称忠实完整donor移植；按新公式验证低alpha/共面/溢出/HDR。

**集中验证**：生产`build:test` source SHA256 `40fba8eabb671b8ec6a1cc6a6a8a3a3237d36e3815e9fddc9635a81583e3f02e`。16项显式publication/model lease合同全部通过；`transparency-quality`、`transparency-working-set`、`transparency-m2-renderer`、`transparency-wboit`（现为远尾公式/Resolve验证）、`environment-m1-renderer`均在该生产身份下真实GPU通过，GPU串行执行。新鲜build:test及完整build（typecheck/Vite/declaration）成功，保留vendor node:module browser-external提示。未改变的partition/VT原子kernel独立oracle本轮未重复，完整M2 Renderer仍覆盖实际VT接线与finalize。

| 输入 / 实际consumer | 结果 |
| --- | --- |
| 256×192真实Renderer三层RGB、alpha=.5/.9/.99/1；source-over→Rec.2020→FinalHDR | 旧alpha1最大通道误差约0.31654，新约0.000451；新alpha.99最大约0.001408。不是只检查near中间附件 |
| alpha=.95两交叉片+后方蓝片 | 独立ray/plane逐像素reference：40,990像素（含背景）最大线性通道误差0.00170817、均值0.000350572；数学silhouette两侧2% guard与交线6px单独排除，避免将边缘覆盖混入层序错误；保存完整图和100倍误差热图 |
| 12层同色alpha=.0001/.001/.2、12层强色高alpha远尾、HDR三近层、同深度同色三层 | 生产FinalHDR与独立解析解通过；HDR最大通道误差约0.000981；微小alpha不消失，overflow不丢片元。不是严格异色远尾/共面精确性证明 |
| 32帧warm后跳变12帧、连续object移动12帧、camera平移12帧，opaque灰背景 | 距silhouette至少6px的腾空内部红色残留最大0/255（断言≤2/255）；保存显示序列。没有新增透明motion/previous coverage history。复杂背景/纹理动画/长序列/非native upscale/跨GPU尚未取得资格 |
| 原M2完整Renderer | PBR/normal/coat、VT、Local sparse与DIRECT、太阳VSM、BLEND↔MASK、alpha0/1、opaque遮挡、双面/负尺度、FSR/bypass、abort/retry、resize、无BLEND退休回归通过。单层数值改读Near而非空tail，误差界按FP16格式调整 |
| 同一真实24级Product，经GpuModelResidency opaque与BLEND admission | pinned1→24页，live payload176→4224 B（24倍）；实际bank容量同为5312 B、metadata5280 B、query retained0，active staged/retiring0。两个lease共享同part，不重读；最后lease延迟fence期间bank保留，fence后Product归零，owner销毁后预算total0 |
| 1920×1080实际Renderer resize后资源 | layers33,177,600 B、三个附件58,060,800 B，OIT合计91,238,400 B=87.01MiB；全Renderer账本409,370,122 B、retired0，含FSR/depth/frame pool等，非透明独占/非OS实际驻留 |

**Cost Card**：OIT20→44 B/pixel，1080p增加47.46MiB；多一遍geometry/material、至多4次atomicMin与4层读取/fragment、16P clear、Resolve额外读取，不重复lighting/air。256×192功能输入timestamp：插入约0.0286～0.0288ms、着色约0.0310～0.0318ms、Resolve约0.0389～0.0395ms；非同条件baseline benchmark，不外推1080p/FPS/净提速，clear无独立timestamp。这是修复关键画质失败的有界必要ADD。

**工作集判断**：当前GPU refine消费仍读取中间group header，直接只pin最细source页会断链；混合opaque/BLEND Product也保守固定全group。本轮保留真实capacity fail-closed和fenced生命周期，不另造Geometry管理器或缺页时退粗层。大型混合Product的紧凑source工作集需要Geometry owner完整producer/consumer切换，作为后续独立任务，不伪称已解决。数据是实际GPUBuffer/live payload/lease，WebGPU未提供本轮OS显存驻留，未作4GB复杂场景承诺。

**失败留存**：`.local/transparency-m2-quality/`保留baseline、全部中间失败、最终JSON/PNG/build。新oracle漏evaluation codec路径导致JSON解析失败（tooling）；working-set fixture漏请求16storage而被准入拒绝；首次clear pipeline漏scene readiness（实现，补实际准备链）；旧readback仍用空tail比值得到NaN（oracle，改真实FinalHDR及finite断言）；源码更新后过早oracle被freshness拒绝（tooling）。各项修复后原输入重跑。量化/尾部覆盖通过明确profile修订与低alpha/同色独立解验证，不冒称同一donor原样算法通过。

**稳定边界**：本轮M2修订与集中验证完成，保持唯一透明/环境链；四层后异色tail、近共面异色仍显式近似。完整AAA资产/长时域/跨GPU、组合P50/P95归M5。后续授权可开始M3，直接扩展现有第二遍fragment optical transport与唯一Resolve。用户随后授权将本轮代码、测试、来源和文档作为一个连贯提交保存；不进入M3。

## 5. M3 — Weather、Cloud、Solar Transport、动态 IBL 的完整成像

**目标**：World天气→共享density/solar/IBL→opaque/transparent/SSSR→云成像/深度prefix→FinalHDR/FSR，真实动态画面闭合。CloudView、Solar、IBL属于一个大模块一起完成，避免“云出图但光照永远晴空”的中间产品被宣称完成。

**依赖**：M1；推荐M2已完成。若用户独立授权先做M3，必须在无透明图关闭本模块自己的全部消费者，M2后来接入时仍要做实际联合消费；不能以空prefix接口冒称已验证交叉透明。

**主要源码与连续工作**：

| 位置 | 改造闭包 |
| --- | --- |
| `Scene.ts`、environment状态/公开入口、World/Renderer batch publication | 确定性绝对时间，authored/procedural weather同字段；两层体积+薄云、高度/密度/风/内容revision，统一sun/坐标；snapshot/abort/retry不推进time |
| 新World WeatherField/CloudDensity与shaders | 固定Takram noise/weather/profile/remap，2体积层同ray有序区间；明确Y-up映射/units、细节LOD与noise生成生命周期；沿planet曲率求云壳交点，切平面只作field坐标；不建未证明的Coverage MaxMip |
| 新CloudSolarTransport owner/BSM kernels | 固定3cascade256²/48步实际profile；分层8tau节点、local2sun/ground3、filter/transition、scope/coverage/revision；为IBL snapshot选择相容BSM；不把地面tau当云内深度 |
| `PhysicalSkyIblResources.ts`、scoped环境publication、`physical_sky_ibl.ts` | 128²source cloud capture，现有diffuse/GGX/DFG；10Hz确定性lighting时刻；全方向全mipgeneration原子发布；突变更新；scope与双View容量、峰值、退休 |
| 新View CloudIntegrator/History、FrameProgram | half-rate current rays、完整bounded march、解析step积分/early stop、风motion/rejection/clamp；背景光学不预混opaque HDR；current/deep区与history明确分工 |
| 新deep-prefix atlas与demand、Transparent shader、M1Resolve | GPU透明bounds→demand rays→初始16MiB/32checkpoints/完整raypages；cloud既有march顺写prefix；partial-cell reconstruction；miss由同内核完整查询，不丢层/尾段；分别验证满容量时Fmiss×query成本，不能以有界或罕见代替性能结论 |
| `native_surface_lighting`、transparent light、`sssr_intersect`/`SssrRuntime`、启用GI时原solar/environment消费者 | 所有solar读同源BSM、所有IBL读同完整publication；SSSR hit用真实receiver→hit transport，miss不重复云sky；GI保持可选，只迁移既有消费 |
| optical helpers/UnifiedResolve/FSR final facts | 空气与cloud联合段系数；sun disk正确遮挡；cloud evidence→finalmasks；不恢复旧Sky/Aerial，也不新增整帧TAA |

**算法闭包与允许适配**：Cloud density/lighting/BSM以 `Faithful kernel port` 为起点，整体为明确选定的 `Adapted profile`；按design§6/§12先保留density、phase8octave、sun2/ground3、powder/skygradient、solar local-offset（tail拟合经M3实际失败已替换）、完整光程与camera-in-layer边界。Cloud temporal移植具名variance clip/基础reprojection，再记录half-grid spatial/wind/depth/snapshot差异，不从效果名自行发明内核。联合空气系数、无banding跳步、deep-prefix、World/View publication属于本地设计，prefix没有直接匹配donor，理由在design§7。后续为性能可按§2化简并验证，行为变化改标Adapted；不能假称完整CloudsEffect/high preset移植，也不因一般profile变化自动停工。

**完成条件**：

* 晴空/多云/厚云/两层/薄云、云前云后建筑、层内相机、日夜和风动均真实可调出图；云关闭没有Cloud/BSM/IBL动态更新工作。
* 地面和透明直射读CloudSolarTransport×几何VSM；云内部深度截取和近太阳查询真实非零，不能固定tau或晴空常量。
* dynamic cloud IBL被Surface/Transparent/SSSR miss/可选GI消费；低频更新有明确age、快照和scope，更新帧完整，曝光不串View。太阳disk未双入IBL。
* 透明位于云前/云内/云后均有真实depth查询；atlas命中、page满miss、partialcell、层间gap、天空/opaque终点完整；当前demand区域不把旧backgroundhistory与currentprefix混接。
* SSSR命中反射线段跨云/空气正确，miss使用独立cloud IBL，不读取foggedcameraHDR或本帧FinalHDR造成环。
* history/IBL/BSM在abort/retry/resize/cut/source切换/device loss/多View上完整，容量包括active+pending+retiring，GPU作业仍在原submit。

**集中验证**：

* 固定noise/field的CPUdouble或高步数离线reference→productionWGSL：density/remap/重叠层、phase、sun/ground光程、单步积分、earlystop、最大步数尾段；不能只有截图。
* BSM每个receiver深度对direct长太阳光程oracle，覆盖空云、多空洞、上下分离层、低太阳角、cascade边界/tail、云内点；偏差属于表示近似还是移植bug分开保存。
* opticalprefix的identity、T单调、节点/节点内query、同ray不同z、空气×云重叠、低率边缘，atlas强制小容量触发真实miss且图像完整。miss不是测试专用fallback。
* clear-to-cloud天气过渡、风动/相机旋转/平移、cut、地平线银边、云内透明与高alpha叠层、镜面SSSR/cloud IBL、双View不同位置/曝光。画质对10Hz滞后和OIT远尾/共面误差分别判定。
* 粗成本收口：密度/shape/detail、sun/ground样本、CloudGPU、BSMGPU、IBL更新帧/摊销、prefix命中/直接查询尾部、SSSRtransport、history/resolve与峰值。分别代入prefix/BSM0/50/100%收益；理想也不赚钱的优化在此模块删除。prefix满时过多fragment重复march、镜面长ray或BSM/IBL更新尖峰不可接受时，在M3内重定profile/存储调度并验证，不能留给M5，也不能丢光程或缩测试场景。

**稳定边界**：完整Cloud闭合后停止；不顺手增加雨雪粒子、水体或全球天气模拟。

### 2026-11-08 — M3 实施与集中验证

本轮用户授权Weather/Cloud/Solar/动态IBL/透明联合消费，禁止跨M4。基线M2提交`9b491e9d`。实际完成：`PhysicalWeatherInput` immutable输入、authored RGBA field/三层/wind/time；World `CloudResources`噪声/太阳scope；View `CloudDemand/CloudView/CloudTemporal`；全方向完整10Hz IBL；Native opaque/transparent、SSSR hit/miss及可选GI太阳/环境binding；唯一Resolve/FSR final masks。无新submit、CPU当帧work控制、第二天空/透明owner。云关闭释放View optical，不更新solar/cloud IBL；静态noise仍World缓存。

**设计修订**：采用Takram内核的具名Adapted profile，未自行重写另一套density/phase。原BSM front/mean/tau/tail在薄云层内点最大透射误差0.09631，替换为三层各8tau nodes；3cascade由512²降256²，48density samples/texel，正确半texel双线性过滤，固定完整写域，原尾部拟合删除。最终相同薄云8深度点最大透射差0.00338347（原阈值0.02未改）。CPU mip补齐explicit LOD；50m名义主步长、长路径最多500步覆盖尾段；demand主march同时写32点，opaque终点光学复用避免Resolve重复整段march；overflow单独sentinel禁止混旧history；View内10Hz捕获anchor保持，cut等立即换，abort不发布候选。来源/具体差异见[账本](../porting/renderer.md#2026-11-08--m3-weather--cloud--solar--ibl)。

**实际验证**：相关45项合同（weather输入/来源hash、physical publication、M2、FrameProgram、SSSR、FrameGraph）通过；新鲜build:test与完整typecheck/Vite/declaration build通过。真实NVIDIA Turing/Chrome156：`weather-m3`、`weather-m3-renderer`、`transparency-m2-renderer`通过。所有GPU作业串行。最终source SHA256 `86d940fad42930632ab8a356b4e530c0fb204fa9c87d7188626fa3dfdad020c9`（`numeric-release.json`、`renderer-release.json`、`transparency-release.json`同身份），原日志保存在`.local/weather-m3/`。

| 真实验证输入→consumer | 实际结果 / 适用限制 |
| --- | --- |
| RGB slab step / quarter partial→production WGSL | 对独立double解析解每通道误差<2e-6；finite；零路径identity |
| 固定低光学厚度density、8个高度receiver→solar knots与每区间1024步参考 | 最大透射差0.00338347；并非全空间/低太阳/cascade误差保证；reference共享density，不是独立donor语言数值对照 |
| 实际CloudView GPU写页→cloud_to_depth六深度(0～10km)→1024步每区间参考 | T单调；最大T差0.00149310、未曝光L差约0.000298；包括节点内/间隙，但尚非广域斜射线/层overlap穷举 |
| 10Hz时刻.01/.09/.1，tick内移动capture camera | 前两帧复用原完整IBL，.1换代；abort保持环境generation；current/lighting scope分别生成并fence退休 |
| 256×192真实Renderer | scattered/overcast、near/inside transparent、wind sequence、云内cut、.75renderScale、双View不同曝光/位置、VSM×solar、SSSR、FSR、可选GI启用/关闭、日落/夜间、none source及关闭，67帧输入通过，无GPU错误；abort在透明实际写后抛错并原frame retry |
| prefix一页真实压力 | 放大透明几何，10339 rays requested、1hit、10338miss；不丢像素或光程；不是只把budget参数调小而没有真实overflow |
| FrameGraph诊断 | 原依添加顺序输出导致Missing/nonpreceding；改为实际compiled schedule，仅含可执行节点；late producer与culled节点独立合同通过 |

**Cost Card / 实测**：最终每太阳scope 3×256²×18×8=9,437,184B+320B，current+lighting约18MiB；4View最坏8scope约72MiB，另retiring≤16scope、noise/field/IBL。静态noise含普通mips约3.65MiB（原PNG/未使用turbulence不上传）。1080p current16Pc+history32Pc≈23.73MiB，table≈1.98MiB，默认prefix16MiB；无透明只留512B空prefix绑定。GPU timestamp为局部输入粗成本，非正式P50/P95/整帧优化：512²试验current solar约9.76～10.91ms；256²约2.72～2.82ms；完整更新含solar+128²cloud IBL/全部mips/diffuse/GGX约17.47ms，首次约17.10ms（含DFG）。不同运行含首代成本与热状态差，不能宣称同条件净提速或外推FPS。

整屏透明一页压力在256×192下第二遍透明约3.8～3.9ms、cloud current约1.2～1.5ms、demand约0.36～0.61ms、Resolve约0.05ms；代表稀疏输入透明约0.29ms/current约1.4～1.8ms。当前硬件上的有界但明显长尾已实测；默认16MiB下1080p只覆盖约6.3%half rays，不能称任意整屏多层有实用性能资格。prefix节省成本模型：H命中query，税为demand+table clear+32点写/读/插值；0%命中纯税，50%/100%分别节约.5Q/Q完整query扣除税。已新增同场景容量0/50/100%命中实验（结果见下方收口）；尚无多层P50矩阵，不能外推全域break-even。

**原失败与修复**：全部`.local/weather-m3/*first..eleventh*`等原日志保留；包括WGSL/bindings/limits接线、source freshness、oracle变量重复声明、FrameGraph诊断顺序、场景移动后无实际overflow、薄云BSM失败、256²等权filter失败、Chrome随机6666unsafe port（工具失败，重试通过）。未吞异常、未放宽容差。实际最大工作/容量不是最终性能资格。

**停止边界与未完成资格**：生产链已闭合并通过本轮目标测试，停M4前。尚未完成phase/density独立CPU/donor全对照、低太阳/cascade/overlap广域numeric、长序列和复杂资产/跨GPU、真实device loss重建，以及完整prefix 0/50/100%/整屏多层与IBL更新峰值性能资格。不能把这些写成已通过；尤其prefix长尾和IBL约17ms更新尖峰是已知成本，后续仍需在M3 owner内优化/验证，不以Fog来掩盖。M4未开始，本轮不宣称整个设计全部完成条件已满足。进入M4前仍建议先在M3内补齐下列成本资格，不将已发现的17ms更新尖峰/满页长尾仅归为M5待测。

## 5.1 M3性能优化模块（已实施；验证范围见收口记录）

2026-11-08。先按用户要求对比外部评审并修订方案，随后获连续实施P1～P3授权。下方原计划与日期化实际结果分开。目标设计与成本推算以[最终设计§14](../design/transparency-environment-final-design.md#14-m3性能最终修订减少积分工作与重复环境生产2026-11-08)为准；此前完整half-grid、独立lighting太阳图和单帧whole IBL是当前实现事实，不再作为未来优化目标。原失败和原验证继续保留，不重新标成新profile通过。

采用三个完整模块，不把诊断、每个shader helper或资源ABI拆成独立Phase；按P1→P2→P3实施。每个模块开始复核实际source，只补该模块需要的计时/诊断，然后连续完成producer→产品→全部直接consumer及资源生命周期，再集中测试。未经后续授权不从方案分析自动开始编码。完成一个授权模块停在下一模块边界；全部优化完成仍停M4前。用户已明确连续授权三项后再逐一集中闭合验证，本轮按该授权执行。

### P1 — 光学内核与太阳查询完整优化

**目标**：降低每条Cloud/IBL/反射/透明miss光线成本，降低全率地面太阳查询；保持一个density/lighting/transport模型。

**依赖**：现有M3生产闭包。P2/P3都复用本模块内核，无Fog或GI依赖。

**源码与闭包**：

* `shaders/clouds.ts`、`shaders/atmosphere/runtime.ts`：ray常量/8阶phase提取；端点carry；200m起始宏区间air与sun/sky复用；按footprint步长/LOD；完整区间、层边界、薄层和早停。density-only按consumer输出裁剪，不改变重叠层数学。
* `CloudView.ts`与`cloud_to_depth`：32checkpoint发布使用同一stateful integrator，保所有写域和完整miss；`sssr_intersect.ts`、`physical_sky_ibl.ts`、native透明均转同一内核，不能只优化主画面而留下昂贵旧query。
* `CloudResources.ts`与`PhysicalWeather.ts`参数打包：同producer增加总tau0.75MiB/scope；`cloud_solar_world/cloud_solar_tau`保云内节点，新增满足球面路径资格的地面4tap查询；UV/球面/node在tap外算一次。
* `native_surface_lighting.ts`、native fragment、已启用GI、FrameProgram bindings：同一个solar selection/layout，完整consumer同步切换；无地面消费者不分配总tau。不改光照BRDF和GI算法。

**复用/差异**：固定Takram `b012ad06…` MIT的phase8、secondary、透视采样与irradiance组织；现有Bruneton空气端点数学。宏区间联合积分和stateful prefix为Local/Adapted，不声称原donor无损。参考与独立double保留于验证侧，production不留旧profile开关。

**必要诊断**：每ray用寄存器累计primary/density/air/lighting步数，诊断变体每ray写一次（或抽样）；不得每步全局atomic。Solar区分current/lighting，IBL区分capture/diffuse/mip/GGX。稳定版去除诊断变体时的额外存储/分支。

**完成条件与集中验证**：

1. 新鲜typecheck/build:test/build；实际编译所有direct consumer shader。独立phase/density oracle不再只和共享density高步数reference互证；端点carry对原数学；200m air/辐照对高步数联合光学reference，验证ground分支、低太阳/地平线、RGB/HDR、零路径、重叠薄层和分段连续性。
2. 太阳总tau vs原节点末端，below/inside/above、local offset、cascade overlap、低太阳球面交点；实际Surface/透明/GI binding，开启/关闭、source变化和abort/retry。
3. CloudView→prefix→真实fragment/Resolve，0/50/100%命中和溢出长尾；新stateful checkpoint不能改变direct earlystop或丢尾段。
4. 固定相机/时间与匹配的移动/风动序列，集中比较整帧与consumer时间，报告macro间距、步数、样本、L/T误差、条带/银边。寄存器增加或总tau无break-even在本模块修正；不把相函数读取少直接称整体提速。不重复未受影响M2全套。

### P2 — 四相位云、历史补算与透明联合输出

**目标**：让Temporal实际减少积分数量，并完整关闭稀疏current、历史、当前prefix、Resolve和FSR facts消费链。

**依赖**：P1优化内核；与P3太阳/IBL生命周期算法独立，但本计划顺序实施。

**源码与闭包**：`CloudView/CloudTemporal/CloudDemand`、`ViewRenderState`及真实`FrameProgram/Bindings/Lowering`、`EnvironmentResolvePass`。采用半率2×2四相位，phase+已知失效+真实透明需求去重→GPU queue/indirect→current积分→重建与拒绝→一次repair→最终optical product。移除原全half-grid current生产和3×3全current假设。depth/风/age资格在积分前可用；颜色资格由本帧真实sample在后续确定，不能循环依赖未写current。

代表深度采用积分贡献，云/opaque端点区分；前景边界引导及L/T各自clip；cut/resize/time reversal/revision当帧完整。prefix保当前且背景同源，溢出完整miss，SSSR不读取camera history。每ray最多一个初始任务或repair任务、无重复积分，repair不能递归。删除history输出回拷current，command-local产品角色明确绑定。phase/history/age仅提交后更新，abort/retry/reset/device epoch闭合。

**Cost Card**：新增任务/分类/置信数据最多16Pc bytes（1080p约7.91MiB），另少量indirect/counter；现有history不另复制。记录q、步数加权r和全失效税，不能只报131k基础光线并忽略repair。默认prefix16MiB不扩大。

**完成条件与集中验证**：完整current/resolved写域及非计算像素有效性；q=0/50/100%、reset首次、fast camera/风动、薄云银边、明暗突变/曝光变化；固定运动路径长序列与透明腾空/进入云层、prefix容量0/50/100%、深度边界Resolve fallback；双View、resize、abort/retry、device epoch，确认不串history。对固定输入高质量reference比较运动残留与光学误差。报告完整command P50/P95、q/r/repair、所有query尾部及工作集，不以静态复用代替动态收益。光线积分减少但总成本无收益时，在本模块消除固定税，不追加泛化历史缓存。

### P3 — 稳定太阳版本与同快照分帧IBL

**目标**：删除每tick独立lighting solar生成，减少分配和重复density；通过capture profile减少IBL总work，通过分帧削峰并完整原子发布。

**依赖**：P1太阳查询/总tau/optical kernel；不依赖P2时域数学，按顺序复核两者同时消费的current selection。World owner不移入View或Renderer。

**源码与闭包**：`CloudResources/PhysicalEnvironmentRuntime/PhysicalSkyIblResources`、`PhysicalWeather`ABI与`WorldRenderState`、FrameProgram实际资源身份及所有环境selection消费者。每cascade texel-snapped sun-space anchor和覆盖guard；天气/太阳/field/time仍显式依赖。将每scope create/destroy改为有界版本池，active/pending/retiring与在途fence唯一。保留给pending IBL的current太阳版本禁止覆盖。

10Hz仅控制新代启动；开始时引用精确current solar时间/捕获点，删除`floor(time*10)/10`第二次solar select及独立lighting太阳owner职责。一个scope至多一个pending，跳过已过时未启动tick；后续tile固定同一代source/时间/锚点。capture按oct angular footprint采样原模型；完成capture→既有diffuse/source mips→GGX各依赖stage；保持128²/8mips/128 GGX samples与device DFG。首代完整初始化；突变取消pending并新建，旧active只有同source等语义仍有效才可用。普通动态pending不得每帧重启。

所有阶段在既有frame encoder内，无独立submit或GPU→CPU工作控制；最后stage实际提交后才允许后续frame选新代，同queue保证消费先后，销毁等fence。abort不推进tile/publication。source/太阳突变、失效source下旧代不可用、首次无active的行为必须明确，不能为了平滑复用语义无效环境。

**Cost Card**：单solar scope9.75MiB；单View按真实并发准入初始最多四角色（current在途+IBL保留），四View约156MiB，另retired epoch/noise/IBL；不无条件为全部View满配。报告实际active/pending/retiring/pool峰值、capture/过滤总work和generation age。分帧税及额外publication延迟单独报告，不能声称仍≤100ms或用少更新冒充同质量净提速。

**完成条件与集中验证**：暂停天气微移/跨texel、持续风动、太阳与weather突变，检查重建次数/覆盖/transition；确认一次IBL启动没有第二BSM dispatch。active完整和pending未完成产品隔离；abort每stage/retry、取消、超时age、首次、双View/fence/device loss；所有mip/地面/透明/SSSR miss/可选GI消费同一完整版本。固定路径与天空镜面长序列检查滞后/阶跃，报告每代capture/filter总时间、平均/更新峰值P50/P95和完整command，区分真减少工作与仅调度削峰。

### 三模块收口与后续边界

同输入固定camera/weather路径、native1080p、同feature/profile、热状态记录；诊断full/span/off相互核对，GPU作业串行。补充云内整屏透明/页满、地平线、moving camera与持续风动，不靠缩场景、暂停时间或降低全局分辨率通过。每模块保留失败与局部修正，已有未受影响结果不重跑。示例用于诊断，正式性能资格仍依[VALIDATION](../VALIDATION.md)由真实validation宿主取得。

验收后用实际k/q/S/I/A重算§14组合模型，更新本节实现状态与既有来源账本；尚未实施不得写Performance Improved。若目标30FPS仍未达到，依据新数据启动Surface/SSSR/FSR基础成本模块：地面tau节省计入Surface，SSSR看有效反射工作与介质段，FSR看同owner原生AA/读写，不能无证据新增第二套TAA。本轮优化计划不把它们写成已选新算法。60FPS需要另闭合整帧基础成本，不承诺本天气专项单独完成。M4仍未授权，不自动开发Fog。

### 2026-11-08 · P1～P3实施与集中验证结果

**生产闭包**：P1统一`clouds.ts`光学内核，phase8沿ray提取、air端点carry、200m起始宏区间与sun/sky复用、透视步长和footprint LOD、对应层density-only；太阳总tau在同producer写，地面4tap与云内深度查询同selection，binding31同步经现有helper到Surface/Forward/SSSR/Resolve/可选GI。P2为GPU classify/queue→indirect积分→当前sample支持的重建→一次repair→最终history角色；FrameProgram import绑定本帧write-role，无两张history回拷。P3删除独立lighting solar select，太阳每cascade固定光空间平面/snapped anchor、有界16角色池；IBL保留current太阳快照并分四tile capture、diffuse/mips、GGX六stage，完整提交后下一帧发布。

**实际profile与计划细化**：

* 保三层节点、sun2/ground3/phase8/powder；footprint LOD对secondary仍有原lod条件，不称全部sample无条件执行。prefix不能沿用极低屏幕分辨率的footprint LOD，保LOD0密度查询；camera/IBL按足迹选LOD。prefix共享积分状态但在checkpoint重新限定宏区间端点，不承诺与direct逐bit一致。
* 200m是macro起点，最低主步按路径预算伸展时macro至少同大；macro/checkpoint边界拆步会使实际step数超过原“500”名义主budget。保完整200km内路径、不截尾，保守约1000主子步加有限checkpoint拆分；不能再把500称严格shader循环上限。未增加跨ray空气/光照cache；空密度仍在已有macro内联合空气积分，没有新增density support层级。
* 独立动态验证发现边缘历史误差后，增加邻域高变化repair、每pixel最多3次历史沿用（两张R8Uint年龄图）、每帧位移≥1m或转向余弦≤.99999强制完整当前。camera jitter仍由投影/endpoint判断。受透明需求的光学代表深度以负号标记，下一帧不把该prefix采样历史当普通背景历史。该profile重视边界正确性，运动/低尺寸/高云边覆盖的收益会下降。
* 调度存储实际约14Pc+header，1080p约6.92MiB（queue4Pc、status8Pc、两张age2Pc），低于原16Pc预算。新增地面总tau每scope.75MiB，knots+total+parameters共10,223,984B；实际数值序列最终1active+2pooled、retiring0、held0，30,671,952B。常驻noise另计；不是OS驻留数字。
* IBL100ms为**最小启动间隔**，pending不排队tick；六stage导致约25FPS时完整发布实测约4.14Hz，明显低于旧10Hz。快照age>250ms时同一frame完成剩余stage以免无限老化，但实际可见age还含提交/下次选择与frame间隔，非硬250ms保证。旧active必须与source/sun/weather等hard key相容；突变/首代完整初始化。此为明确更新profile变化，不能将IBL全部节省称同更新频率收益。

**集中验证，最终production source SHA256 `ac1c50f47edafb9b2647260183dee67ca80882f0dbb12f202b716e3bcf84ed00`**：

| 模块 / 实际检查 | 结果与边界 |
| --- | --- |
| P1独立dual-HG与8octave double、Beer/partial解析 | 通过，原phase与Beer容差未改 |
| P1独立CPU density，固定纹理、32个高度、三层重叠/非零exp profile；GPU完整与selected-layer | 最大消光差1.071e-7；不是全部随机资产/LOD穷举 |
| P1 air carry与既有区间数学10段对照 | 最大T差5.96e-8、L差4.75e-8；不等于200m联合介质全域无误差 |
| P1太阳8高度vs1024步；总tau地面vs完整节点 | 原太阳透射误差阈值.02通过，最大约.003384；地面差约4.77e-5 |
| P1 prefix six depths→真正固定1024步reference | 最大T差.002523、未曝光L差.000359；共享density，独立步进，原.03阈值未放宽 |
| P2 production CloudView稀疏/强制完整双owner验证侧对照，512×384、16帧风动/平移/cut/透明需求 | 稳定段49152rays中初始12288+约8025～8086repair，约41.3～41.5%；最大T差.009766，L差.001526；快速移动/cut/需求全部当前且匹配。小尺寸128×96同质量补算较高，只省约17%，不以放宽阈值伪称四倍 |
| P3 frozen太阳、完整发布、逐stage abort/retry、removed View释放 | 合同通过；真实GPU验证构建时旧代不换，完成后换；最终pool有界、无第二lighting BSM |
| 真实`weather-m3-renderer` | 97帧passed、errors空，含Cloud×透明/SSSR/FSR、多View、太阳变化、0/50/100%prefix容量与overflow、abort/retry、resize、可选GI、none/关闭 |
| 编译与合同 | 新鲜build:test；engine typecheck；examples typecheck；显式weather/physical-sky/environment/SSSR/FSR lifetime共28合同通过；完整engine build通过 |

Build前两次Vite/esbuild因系统TEMP文件删除`Access is denied`失败，为工具环境错误；改本进程TEMP/TMP到仓库`.local/weather-build-temp`后同源码完整build通过，未改依赖或绕过typecheck。数值与Renderer最终复跑为同一source身份；1080p性能采样在最终纯格式/账本收口之前的9871cbb身份，GPU算法相同。GPU作业串行；没有重跑未受影响M2整套。

**原失败与修正**：保留`.local/weather-m3/p123-*`初次日志，包括新增total binding遗漏、旧立即IBL断言迁移、版本池回收错误、prefix不合适LOD、最小queue24B对齐、四相位边缘误差、受需求历史资格和小尺寸补算高。修正接线/生命周期/历史策略，未吞GPU错误、未放宽原数值容差。新增独立reference不再复用自适应生产`cloud_integrate_span`冒充1024步。

**1080p最终示例诊断**（NVIDIA Turing/Chrome156、原生比例、SSE.5、相同效果开关，每窗口warm20+90实际提交；数据`.local/weather-m3/p123-example-final.json`）：

| 条件 | GPU均值 / P50 / P95 ms | 实际提交FPS |
| --- | --- | ---: |
| 暂停天气 | 37.27974 / 37.08291 / 38.39437 | 26.72 |
| 播放天气 | 40.12041 / 40.20822 / 41.76867 | 24.86 |
| 播放天气、诊断off | 无timestamps | 25.11 |

播放全帧平均：Surface9.52850、cloud integration/reset8.58826、demand.27485、reconstruction.71805、Solar2.36524、IBL全部stage摊销.97314、SSSR4.59462、FSR4.82524、Transparency1.12707、Resolve1.23253ms；其余含未覆盖约5.89291ms（其中uncovered1.69787ms）。CPU成功render P50 3.305ms。90帧15代IBL过滤/发布，约4.14Hz；capture60个tile，分项已纳入示例计时。

旧68.04ms/14.67FPS与本轮40.12ms/24.86FPS只是相同输出/feature的先后诊断窗口：天气采样相位/热状态未固定、IBL发布profile改变，无严格ABBA，因此不标正式同质量41%提速或Performance Improved。首轮较宽历史策略曾约36.82ms，边界误差修正后变40.12ms，旧更快数字不追认为最终。当前原生30FPS仍未达，剩余主要Surface、云、SSSR/FSR；不自动进入M4或开启下一基础优化模块。

**完成范围与未取得资格**：三个生产模块已切换并通过上述集中检查；尚无完整广域低太阳/cascade数值矩阵、长时间复杂资产/跨GPU、真实device loss恢复注入及锁条件最终性能资格。每步density/air计数诊断变体未建设，当前实际work计数为队列初始/repair、scope/stage及资源账本；不冒称已拿硬件带宽/ALU/寄存器占用。数值reference补足独立density/phase，但不提升整体Takram忠实移植。随后用户授权将本轮P1～P3代码与文档提交保存；提交不扩展验证资格，继续停M4边界。

### 2026-11-08 — 性能诊断闭环与当前云产品接线修复

用户单独授权统一计时、真实时间线、云阶段与工作量，再明确授权修复发现的生产接线错误。本轮完成，不进入M4；完整数据、方法与局限读[详细诊断报告](../performance/weather-transparency-diagnostics-2026-11-08.md)。

* 沿用GPU query/readback/Capture收据，新增同钟raw interval并集/未归属/重叠核算。UI主口径为command elapsed，CPU attempt wall和提交率独立。pending/abort/混钟/缺失/截断不算完整帧；更新阶段同时报告条件成本与全帧摊销。
* Cloud拆分reset/classify/initial args/integrate/reconstruct/repair args/integrate/finish，保留IBL四类scope。仅work模式启用private/workgroup归约统计，原生产shader保留；counter ABI868→988B、metrics容量48→128。实际统计rays/steps/air/source/history拒绝与opaque Resolve分流；透明fragment内部查询尚未覆盖。
* 真实错误：普通FrameProgram丢弃四个node.write返回版本，导致cloud积分排在透明/Resolve之后；普通/零几何图已将当前版本传给全部消费者。零几何同时改读reconstructed history role。新GPU断言验证两链的当前cloud早于消费者；未加第二生产链或人为顺序barrier。
* 集中验证：新鲜build:test、engine完整build、weather typecheck/默认minify build通过；45项DevTools unit通过；独立weather-diagnostics42帧byte equal/计数守恒/多View/overflow/abort-retry/关闭通过；devtools-ui真实DOM与Capture/Compare/Trace/recovery通过；weather-m3-renderer97帧组合通过。首次Renderer300秒超时保留，原场景原断言复跑52.09秒完成，根因未唯一确定。示例初次Node Zone Allocation失败，无minify检查通过，再设进程heap上限后默认build通过；未改项目配置。
* 修复后1920×912、Turing/Chrome156：2340采样提交，1980有效GPU时间戳帧、0 invalid；off360帧不报GPU时间。展示视角关闭SSSR/VSM/FSR静止两窗均值20.859/25.009ms；天空重视角同开关43.812ms，其中cloud36.436ms、Solar/IBL无更新。默认静止47.282/48.825ms，风动52.365/67.085ms；长尾保留，非锁频ABBA，不宣称正式提速。
* 实际work：展示约293万主循环/251万air更新，天空1211万/872万；repair集中昂贵像素。IBL风动摊销1.46～1.64ms，并非主要总瓶颈。下一优化先研究相机云每ray/air/source和repair，再评审Surface/FSR/SSSR/Solar；本轮未开始该优化或改变profile。

来源为Local integration，复用WebGPU timestamps与原DevTools/Trace；无新算法移植声明。尚缺锁频长窗口、硬件计数器、呈现率、跨GPU与完整动态画质矩阵；原M3未覆盖项仍保留，不提升AAA/Performance Improved资格。当前稳定边界仍为M4前。

## 6. M4 — Fog、Local Media 与按需体积光照

**目标**：Global/Local Fog、彩色RGBextinction/scattering、局部volume变化与按需太阳/Point/Spot散射全部进入现有Cloud/Transparent/SSSR光学链，无第二套雾后处理或重复空气。

**依赖**：M1/M3；联合透明验收需要M2。真实复用同一LightDatabase/receiver builder、BSM、VSM和Resolve。GI关闭仍完整。

**主要源码与连续工作**：

| 位置 | 改造闭包 |
| --- | --- |
| `Scene.ts::SceneVolumetrics`、`GPUVolumetrics.ts`、`GPUSceneEnvironmentContext.ts`、public types | add/update/remove/transform/particle/density版本；不再只靠add触发upload；保RGBsigma/g/单位、缩放、fade、逆矩阵和GPUrecordABI；显式拒绝非法值/超容量 |
| 新Fog coefficients/columnprefix owner与shaders | pure-height解析tau/固定源项求积；复杂Fog8×8screen/64depth初始profile；先生产不依赖light的介质/activecells→共享receiver→light/VSM ready→qRGB/sigmaRGB与columnprefix；真实rayds、解析积分、partialcell、尾段，不能形成Fog→light→同一Fog图环 |
| LocalLightWork receiver domains、VSM demand、CloudSolar | 活跃Fogcells并入共享lightoccupancy；体积自身位置的phase/light/有效shadow；保留sun/sky/local源项分离，不取opaque受光点列表 |
| CloudIntegrator/deep-prefix、optical helper、Transparent/SSSR segment | 重叠点合并系数；cloud march采Fog系数而非已积分prefix；fragment读同源combinedprefix/按段query；SSSR用反射方向重求phase/source，不复用camera q；保多volume不同g，网格外查询worldvolumes而非clamp/漏雾 |
| Foghistory、World/View/FrameProgram/Resolve/FSR | view-owned coefficient/sourcehistory的reprojection/rejection，volume/light变化invalidate；最终cloud/fog/transparentfacts，pureheight不付3Dlighting成本 |

**来源要求**：Fog 的系数→column analytic integration 是 `Scoped algorithm port`，固定 Godot revision 的对应阶段为移植点；不复制 RD/Vulkan 宿主、scalar extinction 假设或 view-Z 距离近似，RGB 与斜射线是明确 Adapt。空气 LUT 等效系数、Fog/Cloud 叠加、EEngine prefix/publication 是 `Local integration / Original`，必须做独立数学验证，不能以“参考 Godot”代替。

**完成条件**：

* 普通高度雾、局部彩雾、overlap、多灯光束、云影/几何阴影雾均真实成像；无local/shadowlighting时不注入不必要灯光网格。
* 透明在雾前/雾内/雾后正确，近透明不被opaque远深度雾化；云层重叠Fog不重复空气；Cloudprefix/currentbackground/partialcell一致。
* 修改/移除volume立即对应GPU变化；不依赖Renderer renderDelta推进物理天气；mono/多View、相机在体内、极大/很薄volume与容量边界明确。
* 启停Fog不改变opaque depth/SSSRgeometry/材质语义；SSSR反射穿局部雾按其反射路径衰减；最终FSR响应可用。

**集中验证**：

* homogeneous RGBslab解析解、heighttau水平极限、零extinction/薄段、两重叠介质联合解、partialcell、真实斜射线长度及色域；productionGPUproducer→transparent/resolveconsumer，不只测CPUpack。g非零/不同g混合时，用camera与反射两方向、网格内/外同点检出错误q复用。
* 一束太阳/Point/Spot、带几何VSM与云BSM的Fog、opaque深度不占用但有Fog的cell、灯/volume移动与版本更新，DIRECToverflow完整性。
* 浓雾+厚云+BLEND+SSSR镜面、风/相机/volume运动、historyreject和局部闪光、cut/resize/abort/retry/deviceepoch、两个View不同froxeldomain。
* 粗成本：activecells/volumeoverlap/lightcandidates、注入/积分/temporal、prefix读写、Cloud读取系数的增量、SSSRsegment、63.28MiB基础coeff+prefix及history/in-flight同时峰值；pureheight与复杂Fog必要ADD分别报告。

**稳定边界**：Fog模块闭合后停止，等待M5；不扩展复杂烟流体模拟或粒子双计贡献。

## 7. M5 — 联合真实场景、架构终检与整体性能优化

**目标**：所有生产模块已能独立出图和组合后，集中判断实际画质、资源工作集、总GPU成本与改进机会。这个单元不是补M2漏灯/M3假光照/M4漏volume更新的兜底。

**输入**：M1～M4实际源码、独立数值结果和失败记录、同一新鲜build。最终矩阵按[VALIDATION](../VALIDATION.md)执行；不要求每个早期模块先做全部全Renderer资格。

| 组合 | 实际场景与画质重点 | 成本/生命周期重点 |
| --- | --- | --- |
| 无透明/无新增介质 | 现有opaque/MASK、clear sky/authored、SSSR、FSR | 最短拓扑、删除旧全屏链、无OIT/Fog/Cloud资源 |
| 透明独立 | glTF单层/多层/凹面、HDR emission、VT、多材质大量实例 | F/route/PSO、MRT、feedback、light与VSM需求 |
| Weather独立 | 晴/多云/厚云/两层/地平线、风、太阳变化 | density/sun/ground、BSM、IBL尖峰/摊销、history |
| Fog独立 | 高度雾/彩色局部雾/光束、volume移动 | cells、lightindex、shadowpage、coeff/prefix |
| 联合常见 | 近透明/远云、晨雾建筑、镜面云、风和相机一起移动 | 重复density、FinalResolve带宽、FSR响应、曝光 |
| 联合压力 | 云内/云后整屏多层BLEND、浓彩雾、SSSR长路径、高材料多灯 | prefix满/完整miss、fragmentoverdraw、DIRECT/页压力、峰值与有界长尾 |
| 多View/资源变化 | 同Scene不同位置/曝光、不同Scene、render-scale/resize、streaming缺页、device loss | scopes/旧epoch/retire、统一snapshot、abort/retry、在途峰值 |

最终必须有动态帧序列，不能只取静帧；用固定相机路径、天气时间/风、材质/光源、分辨率、feature/质量、曝光与热状态比较。GPU timestamps不可用时报告可获得工作量与限制，不从CPU耗时/利用率编造GPU毫秒。保存P50/P95（必要时P99）、更新帧峰值、CPU编码/PSO尾部、整帧与各owner时间、资源active/pending/retiring工作集和OS实际驻留。

优化优先次序：删除重复生产/全屏读写→减少真实无效ray/fragment/light工作→有依据的算法/profile化简与缓存/低频更新break-even→调度/绑定及局部微优化。保持承诺功能、完整工作和生命周期；按§2允许小幅画质取舍，具体记录并集中验证，不将原profile或逐行donor永久冻结。不能为benchmark降低最终场景。既有未受影响结果不重复重跑；修改影响哪个owner就回到哪个模块局部修正和相关验证。

**最终完成条件**：所有已承诺功能、能力/容量/生命周期和联合画质通过；原失败、修复与未运行项如实记录；无第二条透明/环境生产owner、空consumer、无用永久资源、同帧CPUvisible控制或独立submit。性能结论只在同条件数据支持范围内表述；4GB设备按真实工作集/profile报告，不作复杂大场景全效果承诺。

## 8. 授权、交付与当前状态

设计审查阶段交付[最终设计](../design/transparency-environment-final-design.md)和本计划；随后用户单独授权M1。当前M1/M2已提交；M3已实施并完成下述集中验证，但不把未覆盖项改为通过。M4～M5仍待授权；用户已授权将M3实现、来源、验证与文档提交保存。开始后在对应模块下追加日期、真实改造范围、实际验证、失败分类/修正和未运行原因，不再新建重复progress/status文档。

功能模块边界仍为M4；2026-11-08用户要求的性能方案已固定为§5.1的P1→P2→P3，本轮已获实施授权并完成下述范围，继续停M4前，再决定M4。若用户明确授权可从M4开始；若用户指定其它模块，按本节依赖说明明确可独立闭包和需要先满足的实际产品，不以旧V5性能资格或GI为启动条件。每个大模块完成即停在下一模块边界，等待连续授权。


M3最终收口复跑（2026-11-08）：`numeric-release`、`renderer-release`、`transparency-release`全部passed，67帧联合输入含可选GI云binding实际执行；45合同全过，完整build通过。最终timestamp首次solar+IBL18.122752ms、current scope2.686784/2.707968ms、tick更新17.59232ms；整屏一页压力透明第二遍3.462976/3.981312ms、cloud current1.181216/1.407008ms、demand0.356352/0.425312ms、Resolve0.05232/0.063488ms。它们是少量粗粒度局部样本，非P50/P95或正式同条件对比。Renderer的updateTimings为空，不冒称测得该通道；IBL成本来自独立GPU oracle在实际production select前后使用timestamp marker测量。PNG/JSON及原失败保留`.local/weather-m3/`。本轮未创建commit。


M3 prefix成本收口修复：同一256×192整屏透明/固定相机/固定time，分别6,291,456B（全部hit）、2,646,528B（约50%hit）、512B（一页）运行10帧，实际scope粗样本见`renderer-cache-cost.json`及修复后`renderer-cache-early.json`。原全hit云生产5.84～5.97ms，超过近全miss约1.14～1.19ms，判定优化实现失败；根因是达到早停T阈值后仍为每checkpoint重新积分。修复为达到全通道T≤.001后保持相同光学早停结果、完整写剩余节点，避免遗漏写域且符合direct kernel早停语义。

修复后：全hit云0.804～1.113ms、透明shade1.189～1.215ms；50%云0.778～1.130ms、shade2.649～2.863ms；近全miss云0.661～1.083ms、shade3.338～3.483ms。另加相同demand/clear/history/Resolve税，只有该固定输入证明hit可获收益，不把少量样本称正式benchmark。97帧Renderer全部passed（含0/50/100%容量、可选GI），`numeric-cache-early`在同source身份下passed，原高步数/analytic容差未改。

最终生产source SHA256 `449378f1bb0bb7c3c5b6c56fbdbb5ae0233906f463a83c3df0f4b6813a950693`；前面86d940记录为该次已通过身份，后续仅修复prefix早停并重跑受影响数值/Renderer与最终build/45合同，未重复未受影响的M2完整Renderer。M4未启动。M3基础生产闭包已存在，完整数值矩阵/长期画质/更新峰值和多层成本资格仍按本节未完成项处理。


2026-11-08 提交保存：用户授权提交当前M3与Weather Valley示例，按生产实现/示例两个连贯意图分别保存。示例1080p完整command、CPU/准入、off/span/full与效果开关对照详见[示例README](../../examples/modules/weather-transparency/README.md)。该示例复现播放约14.7FPS、GPU command平均约68ms，未宣称M3达到最终性能目标；M4未开始。原始本地JSON/PNG/build日志不加入版本库。
