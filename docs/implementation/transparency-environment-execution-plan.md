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
    - engine/tools/offline-alpha-coverage.mjs
    - engine/tools/texture-codec/AlphaCoverage.cpp
    - engine/tools/cook-offline-scene.mjs
    - examples/modules/virtual-texture
---

# Transparency × Physical Environment 执行计划

<a id="foliage-research-20261111"></a>

## 2026-11-11 植被覆盖与远景保持

用户先要求研究成熟引擎，随后提供源模型并明确授权开始实施。[专项方案](../design/eengine-foliage-coverage-2026-11.md)与[来源账本](../porting/renderer.md#foliage-research-20261111)记录固定源码、复用点、适配差异及Cost Card。以下保留切换前诊断，后面的实施记录替代此前仅研究的状态；原连续BLEND结果仍保留其历史边界。

源码复核确认：叶片当前为BLEND，三轮OIT；透明遍历设SSE=0且不使用previous HZB，VSM caster排除Transparent。因此撤回聊天中“调SSE后截图变化证明透明叶片被LOD删掉”的归因，原图树影也不能证明叶片投影完整。MASK已有独立alpha程序和resident exact-R8要求；当前offline mip链没有cutoff覆盖拟合，已有G5 cooker则已经启用双面边界膨胀。不能把现有能力记为本轮新实现。

推荐候选为显式叶片Cutout制作、NVTT有效覆盖保持内核的受记录适配、复用G5面积保持和现有FSR3/Visibility/Surface/VSM/Query。Godot完整hash为已研究候选，不混入固定阈值mip校正；MSAA/A2C与植被体素不在本轮方案默认范围。8K R8约85.3MiB及新增叶片阴影必须计入成本，不能预报净内存或FPS收益。

实施：`prepare-tree.mjs`读取用户目录内的glTF与完整bin/JPG，保持原几何字节；从Poly Haven取得并核验CC0官方alpha（MD5 `b18449bc7013da8db121b585fa70ec7f`），合成为无损PNG，生成显式双面MASK/cutoff=.5/thin-transmission=.35的GLB。GLB SHA256为`b5864e544fab2a0800e9a06ab3bc4ba1866bcf3ef4b236b14a5cc2fedef4ed6f`。原文件未修改，制作记录见`.local/island-tree/foliage-source/source-report.json`。

`AlphaCoverage.cpp`保留NVTT具名kernel的4×4双线性、clamp、10步0..4搜索/best-error，适配完整地址域、退化维度、>=比较/u64计数/R8量化；追加16×16量化精化。独立密采样曾检出原4×4平台12.5%残差；修正精度而未放宽断言。`offline-alpha-coverage.mjs`按source/binary/profile/mip hash缓存独立派生链，保留原RGB和base alpha；`ImageTextureDirectory.coverageProfile`进入产品身份并约束resident exact-R8。`compileCanonicalMaterial`在缓存前阻止不匹配的模式/cutoff/factor/address/filter或自定义图发布，非本profile明确拒绝。

当前G5 cooker重做三个几何产品，未变simplifier参数；九张8K纹理按既有High/speed4 AVIF制作，RGB/normal/ORM仍VT。最终一次cook耗时1,185,875ms，9/9成功，tree release `37087981ffc94b9f5008cadd910faf3510dc5ec936fbf9c74e66e173b1291d4a`，3,876 blobs/26 shards/165,098,580 physical bytes；固定High未做质量候选搜索。编码时间占主要等待；修改图像compiler身份使缓存失效导致扩大重编码范围，早先地址错误又造成重启，不能称为一次无失败cook。

保留失败：覆盖平台精度问题；request地址与产品plane硬编码clamp导致repeat产品校验失败（两处均修复）；原始日志见`.local/island-tree/mask-cook.pre-address-fix.log`及`mask-cook.address-product-failure.log`。叶片派生产品`76dba3d30af80991c199707f570a37cfbd6f76da9dbe64539ff338beb170ed7d`完整14级：目标覆盖.2505474383，8×8=.2507324、4×4=.25、2×2=.24609375、1×1=0。最后一级无法表达分数覆盖，残差明确保留。

验证：引擎typecheck、新鲜build:test与示例typecheck:vt通过；`foliage-coverage.test.mjs`4/4通过，包含独立dense sampler、空/实/退化地址域、真实writer往返及cutoff/factor/address编辑拦截。既有image-texture-product测试有一项缺`.local/extreme-web-asset/e1-fixtures/normal-xy-high/directory.json`外部输入，未将该套冒称全通过，也未修补无关fixture。最终生产画面/GPU/容量检查结果接下段记录。

最终发布的示例release为`3360ca816f2f82d5e89433d7c937dae624bee6224db71097f5c2ed54c83465f5`：4 instances、1,599,405源三角形、329 geometry/query pages、3,885 blobs、284 files，完整包与WASM几何/Query核验通过。Composer约13分钟，主要逐块复用落盘/校验，未再次调用图像或几何编码器。浏览器确认模式`[0,0,1,0]`、cutoff=.5、双面叶片薄透光约.35；没有BLEND实例，沿现有MASK主可见性、Surface、VSM、Query/Temporal合约，不改变通用OIT实现。

真实GPU读回：`foliage-coverage-readback.mjs`复制生产owner的R8分配全部14级（89,521,920 staging bytes），逐级SHA256与独立读取cook CAS所得派生字节相等；结果`.local/island-tree/coverage-gpu.json`。这证明实际上传字节，不冒称已单独验证所有VSM/query footprint。R8逻辑89,478,485 B，bank两层实际178,956,970 B≈170.7MiB；含地面resident纹理的分配为183,326,250 B，不能称净显存下降。

诊断对照：Chrome156/NVIDIA Turing，1280×800输出、896×560内部、FSR3+jitter/VSM/HZB开启、SSE=.5；近景camera`[2,3,2]`、远景`[-17.29729724,5.62569278,-19.90987608]`，target均`[0,2.45,0]`。每组在view-settled/missing=0后抓24帧，P50取两中位数平均，P95 nearest-rank；GPU command近景旧BLEND46.96/48.76ms→MASK6.29/7.08ms，远景8.49/9.24ms→6.42/7.27ms。旧近景三轮OIT每帧求和后P50/P95为37.72/39.98ms，新场景无此route，不能把缺少scope样本记为测得0ms。旧样本期间CPU编码在运行，且新profile新增叶片阴影/改变覆盖表达，这些是顺序诊断数据，不是同画质ABBA正式性能资格。原始`baseline-{near,far}`、`mask-{near,far}`的JSON/PNG及`comparison.json`均在`.local/island-tree/`。

画面结论：近景轮廓与颜色完整、叶片加入投影；远景相对旧图更密，但仍有明显细碎/子像素丢失，**远景目标尚未全部达到**。另检查100%内部原生分辨率下SSE=.5与SSE=0的远景截图（`mask-far-native.png`、`mask-far-native-leaf.png`）：提高采样能改善细节，最细几何仍保留稀疏外观，不能将剩余现象单独归因于LOD删叶，也不把重新cook或降低cutoff当完整修复。下一边界为§5的子像素覆盖/时域profile选择与完整consumer设计；本轮没有暗开hash/A2C、新impostor或常驻提高分辨率。当前默认恢复70%/SSE=.5，未以全树最细几何换默认成绩。全atlas覆盖不证明分区/小数LOD/任意远距覆盖恒定，长时运动与源高采样轮廓参考尚未闭合，不宣称远景完全修复或AAA。

生命周期：near→far→native1.0与SSE0/.5→near/.7均重新收敛，pending/retiring=0、VT missing=0、feedback overflow=0；过程中记录一次异步feedback gap，未伪称零gap。主/影子实际写队列与attempt数一致；旧overflow/invalid counter为not-instrumented，不能记作GPU零值。device-monitor uncapturedError/deviceLost均0。显式release后账本2,651个资源created/destroyed相等、total/live/retired bytes均0，随后重新加载新release成功；结果`mask-lifecycle.json`。本轮未注入device loss/abort重试，不继承旧模块结果冒称新测。最终引擎typecheck/build:test、4项定向检查、示例typecheck:vt及新鲜build:vt通过；构建保留既有WASM node:module外置与大chunk警告。正式跨GPU/长期画质/同条件性能资格未运行。

2026-11-11用户继续要求分析远景，结果见[专项方案§9](../design/eengine-foliage-coverage-2026-11.md#9-2026-11-11-远景继续诊断与方案缺口)。本轮没有重cook或修改production代码。真实material-id无jitter覆盖诊断：70%/SSE.5=1713，100%/SSE.5=2363，100%/SSE0=2484，2倍采样/SSE0除4=3129.5像素当量；camera/ROI/色码及GPU最粗3级R8字节、独立512²三线性采样结果保存`.local/island-tree/far-analysis.json`，对应截图`far-material-{native,70,leaf,2x}.png`。LOD12.25覆盖由目标约25%跌至3.14%，12.5最大alpha<.5导致全拒；**整数mip通过未覆盖三线性过渡，是上一轮方案缺口**。源投影/UV质心导数估算与脚本`source-leaf-projection.json`、`project-source-leaves.mjs`只用于触发条件分析，不冒称测得GPU实际LOD或完整叶片尺寸分布。

保留诊断失败：在70%关闭FSR被`Temporal bypass requires equal internal and output extents`拒绝，恢复FSR并只关闭jitter后完成70%材质视图；同时关闭previous/current两种HZB被`Frame Program visibility shape changed`拒绝，恢复两者后完成SSE0诊断，**没有通过HZB-off排除实验**。日志`far-analysis-console.log`保留，不吞断言、不把拒绝组合的数据记为成功，也未在本轮分析中扩修该接线错误。一次CAS元数据读取未及时完成，取消该诊断脚本，改为直接读回生产GPU粗mip并独立采样；没有纹理编码进程。设备无validation/loss错误；最终刷新页面恢复默认70%/SSE.5/FSR+jitter/HZB，新页面console零error。没有跑编译/GPU性能抓帧或完整测试，因为本轮只有只读诊断及文档；原有性能结果未重测。

2026-11-11 Hashed Alpha Testing设计轮：用户明确“先别动手，给我设计方案”。已核对所贴论坛（Shade采用hash与three.js普通mask对照）、Wyman/McGuire原论文§2/§5/§5.5及Godot固定MIT内核，交叉读取three.js MIT `011d3c8d632cbe7c61f094f8daf35af4761521ae`的完整threshold函数/NodeMaterial。提案、producer→消费者、点射线适配、VSM属性上限/stride、颜色预乘过滤、定向资产替换和Cost Card集中记录于[专项方案§10](../design/eengine-foliage-coverage-2026-11.md#10-hashed-alpha-testing-设计提案未授权实施)。拟复用Godot两尺度/CDF完整内核，本地适配对象坐标域/instance phase、f32端点/零导数与无ray differential的point Query；当前仍未实现、未选最终hashScale、未获得真实hash性能/画质结果。现有产品/渲染代码未因本设计轮修改，未cook或启动GPU作业；只核对文档直接链接/源码路径与diff。用户后续若授权实施，按§10.6闭合单元推进，不把本设计记录视为实施授权。

## 原有实施记录

2026-11-09 当前本地 G5/Q5 移植与新鲜验证见[本轮收口](#g5-weather-port-20261109)。此前远端 M1–M5 的数据保留其 revision 边界，不直接继承为当前本地通过证据。

2026-11-07；性能计划修订于2026-11-08。本计划对应[最终设计](../design/transparency-environment-final-design.md)。**M1～M4已实施；用户已授权M5，本轮工程修订、联合宿主、真实GPU验证和性能收口结果见文末M5记录。功能与生命周期通过范围不等于原生60FPS/秒开/跨GPU/AAA全资产资格；这些目标仍未达成。** 输入联合稿保留原样；下文早期“待授权/未开始”均为当时历史状态。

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

**来源/World/View**：公开`EnvironmentSource`、`source/setSource`、独立`solarEnabled/setSolarEnabled`与绝对`timeSeconds/setTimeSeconds`，snapshot冻结数组/source/time。固定Earth LUT依赖不扩大；每batch一份snapshot/参数。cloud View继续按精确f32 capture anchor选不可变IBL；clear-sky按`worldToUnit`换算后使用100m水平/5m垂直stable anchor，吸收OrbitControls浮点抖动和无视觉意义的亚格移动，sun direction/sky scale/world scale/LUT identity变化仍即时失效。已有4-entry cache扩为最多4个同批借用scope，全部commit/abort；借用项不得LRU驱逐，五scope在候选创建/编码前拒绝。物理World之间共享同device DFG；authored已有owner/DFG保持原实现。无受光consumer时不生产物理IBL。临时settings/uniform走command-local upload，cached graph late bind曝光/identity/LUT/目标，避免后一View覆盖前一View数值。IBL/fixed LUT按原queue完成fence退休。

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

**架构/成本复核**：一queue、原frame submit；无本帧visible回读、无额外production submit、无BaselineHDR、无Cloud/Fog/BLEND占位。物理Sky+Aerial原两步变一次全屏read/write，消除其中间HDR读写；1080p可避免约8P read+8P write的逻辑访问，是否转为DRAM/时间收益未测。新FinalHDR为8P=15.82MiB；zero-geometry clear输入HDR+depth另12P，生命周期由FrameGraph池管理。每IBL set source+specular完整128²八mip与diffuse约357712B，4cached约1.365MiB，另加pending/retiring；初始LUT约16.164MiB，替换时active+pending另计。DFG32KiB在物理World间共用。最终component timestamp首次LUT+IBL约16.92ms，新probe完整IBL约2.05–2.07ms、命中0producer pass；仅短component测量，**不是Renderer P50/P95或提速证据**。clear-sky stable anchor后，相机微移命中现有完整 generation；跨100m/5m格仍按完整probe成本更新。

**最终收尾身份**：最终`build:test` source SHA256 `6d7912e5b392adff4e3b7934b57bfd30b9f15e6a8acc284d262d51bf54e7c1d3`，六个GPU oracle均以此生产输入身份通过；完整JSON/PNG/Node输出保存在`.local/transparency-environment-m1/`。最终`npm --prefix engine run build`成功；一次默认Windows TEMP下esbuild删除临时文件被拒绝，归类environment/tooling，改为本workspace临时目录后原完整build成功，未改源码或构建算法。Vite既有vendor `node:module` browser-external提示保留。`git diff --check`通过，未创建commit，未进入M2。

**边界**：M1功能/资源闭环已切换并通过以上集中检查。未做大场景全Renderer画质序列/同条件benchmark、跨GPU资格或新启用GI完整场景；M5仍负责最终组合，不把M1数值/画面结果提升为AAA全效果/性能资格。M2未开始；本轮停在其边界。

### 2026-11-10 — Clear-sky IBL stable anchor

**根因**：sky-atmosphere 连续相机移动时，`PhysicalSkyIblResources` 的 clear-sky key 直接包含精确 f32 camera position。实测相邻 4 个 cache key 的相机位置只差约 `1e-6`～`4e-6` 世界单位，OrbitControls/damping 的浮点抖动仍导致每帧重新生成完整 128² radiance、32² diffuse、source mips 与 8 级 GGX，并持续创建/退休 texture generation。

**生产修订**：`PhysicalEnvironmentRuntime.selectView` 仅对无 cloud 的 clear-sky IBL 使用 stable anchor，按 `worldToUnit` 换算为水平 100 m、垂直 5 m 网格；cloud scope 保持精确 capture anchor。source、sun direction、sky scale、world scale 与 LUT identity 变化仍进入 key 并立即失效；direct sun irradiance 不属于无太阳盘 sky radiance 的输入。最大 anchor 偏移为水平 50 m、垂直 2.5 m，不删除任何 IBL 滤波阶段。

**诊断冻结与间距**：示例面板的 `Dynamic clear-sky IBL` 开关映射到 Renderer 诊断属性与同一 `PhysicalSkyIblResources` owner。关闭后若已有 active generation，`record` 只借用该完整纹理集合并参与原 commit/fence 流程，不创建探针纹理、不编码 radiance/mips/diffuse/GGX；首次无 active 时仍生成一代，重新开启后下一帧恢复原 key 路径。该开关不影响 cloud IBL、相机、HZB、VSM、可见性或时域处理，不新增 GPU 资源、pass、submit 或 CPU readback。面板同时暴露水平/垂直 stable anchor 间距；引擎生产默认保持 100 m/5 m，示例诊断初始使用 400 m/20 m。修改间距只改变下一次 anchor key 选择，不改变 cache 容量或 IBL 生成算法；这些控制用于交互 A/B 定位，不作为正式质量/性能 profile。

**验证**：`physical-sky-cache` targeted contract 11/11通过，新增覆盖浮点抖动命中、跨格失效、`worldToUnit` 换算、非法输入和 clear-sky 冻结借用；`typecheck:sky`与`build:sky`通过。本机 GTX 1650 Ti 4GB、1920×842 output/0.7 internal、VSM+FSR3保持开启，同一连续拖动脚本由约41提交FPS提升到约62；这是示例交互定位结果，不升级为正式Renderer P50/P95、跨GPU或画质资格。尚未运行大场景固定条件性能序列与clear-sky anchor误差图像对照；当前只能证明探针位置误差有界，不能宣称地平线、低太阳角、镜面反射或跨格突变画质已通过。后续不得把本次结果外推为AAA全效果资格。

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

<a id="cloud-optimization-execution-20261108"></a>
## 5.2 修复接线后的云性能优化执行计划（Q1→Q2，已授权实施）

2026-11-08。方案制定后用户明确连续授权一次完成Q1/Q2、查漏与集中闭合验证；M4仍未授权。目标唯一依据为[最终设计§15](../design/transparency-environment-final-design.md#15-准确诊断后的最终优化方案联合积分器与时域重建2026-11-08)，测量依据为[准确诊断报告](../performance/weather-transparency-diagnostics-2026-11-08.md)。§5.1的P1～P3是已完成的前轮工作，不重开、不重复声称carry/四相位/共享太阳尚未实施。旧40.12ms等接线修复前窗口不作本轮性能基线。

仅两个较大生产模块。Q1闭合全部transport生产/消费并集中验证；Q2闭合当前采样、时域、repair、透明与最终消费者，再集中联合验证并汇报。两个模块都不依赖Fog、SurfelGI或未来基础着色重构。Q2逻辑可独立研究，但实际实施依赖Q1新积分器与计数语义，按单人顺序推进，避免同CloudView/验证链重叠改造。单独授权Q1时止于Q2边界；连续授权两者时仍先完整实现并集中验证Q1、修正本模块问题，再进入Q2，不逐函数跑benchmark。

### Q1 — 密度优先、空区合并与自适应空气的共享联合积分器

**目标**：删除空密度格的重复空气求值，解除200m空气macro对密度/source采样的强制截断，以更少但有误差检查的空气端点服务相机、prefix、透明完整miss、SSSR真实反射段及IBL capture。保一套RGB联合光学定义和完整生命周期。

**固定来源/复用范围**：继续直接复用本地Takram/Bruneton段数学与具名density/source内核（sun2/ground3/phase8/powder均保）。研究Takram `b012ad06…` MIT的透视采样/分频辐照、Hillaire `183ead5b…` MIT的`sampleMediumRGB/IntegrateScatteredLuminance`物理系数与解析积分组织；本轮不移植Hillaire另一套多散射LUT。密度/air解耦、strict-zero run、误差检查macro和checkpoint部分发布为Local/Adapted，不冒称成熟项目已有同产品内核；详见[来源账本](../porting/renderer.md#cloud-optimization-20261108)。

**连续源码改造范围**：

| owner/文件 | 必须一次完成的生产与消费闭包 |
| --- | --- |
| `engine/src/shaders/clouds.ts::{cloud_intervals,cloud_advance,cloud_update_air,cloud_segment_footprint}` | 保真实shell交点/薄层边界；density cell生成与air子段分离；严格零sigma run延迟合成；自适应macro有界局部状态；media/source只按density cell求值，所有split复用cell值；完整尾部、早停和partial积分 |
| `engine/src/shaders/atmosphere/runtime.ts` | 提取可复用端点/段求值，不复制或改变LUT/higher/Mie/颜色数学；air/sun/sky计数分开。变动仅局部transport helper，原clear-sky消费者数值不被新profile隐式改变 |
| `engine/src/render/environment/CloudView.ts`、`CLOUD_PREFIX_QUERY_WGSL` | background和32checkpoint共享同stateful新格序列；checkpoint flush strict-zero/partialcell，不重启density序列；完整current L/T/代表深度/标记、prefix全部节点写域；页满完整miss |
| `engine/src/shaders/native_transparency.ts`、`sssr_intersect.ts`、`physical_sky_ibl.ts`、`EnvironmentResolvePass.ts` | 全部生成同transport版本；各自footprint/LOD语义保留；reflection用自身方向，miss用自身端点，不拿camera macro代替；Resolve仍当前版本/reconstructed角色 |
| `CloudResources/CloudTemporal/PhysicalSkyIblResources`、FrameProgram/Bindings/ZeroGeometry | 无需新macro纹理产品；如shader helper改变参数，全部consumer一起切。原solar冻结代和history commit/abort/resize/fence不变；没有第二owner、旧kernel开关、额外submit |
| `WeatherMetrics.ts`、Cloud诊断变体、相关UI/示例导出及oracle | 原steps细化为density cells、joint optical substeps、strict-zero cells/runs、air端点/接受macro/候选细化/sun-sky求值、source/secondary实际工作；initial/repair分别统计。work-only归约，正常生产无每步原子 |

**实现约束**：采用§15.3单一profile：最大候选1600m、球面高度变化100m约束、100m最低起点与5%变化检查；记录这些值为未验证起点。到最低尺度仍达不到检查准则时必须计数并在数值验证中审查，不能把该条件吞掉或宣称局部误差已保证；必要时在本模块统一收紧profile。误差比较用两半系数/source差与光学预算，不用望远镜相消的整段L/T恒等关系假装自适应成功。不采用持续堆大local数组、无上限细化、丢尾或最大步数静默退出。

**Cost Card/诊断先决**：实施前只补直接需要的counter/分组，沿用已有timer/receipt。不建设独立性能平台。预期新增持久全屏bytes=0，增加ray局部端点状态、候选检查ALU、分支/寄存器；若需要额外GPU资源先明确容量/lifetime。统计严格零runs的长度分布、候选接受/细化、density/air/source与secondary数，计算每种负载0/50/100%净收益，不只报告air次数减少。单个交替zero/nonzero压力必须覆盖，防止run端点新税失控。

**完成条件**：一个生产kernel已服务所有直接consumer；没有旧profile production桥；当前prefix与背景同源、完整miss与反射可见；每条光程覆盖完整、每节点写满、ray局部状态有界；诊断工作守恒且正常计时不运行work变体。不得只优化CloudView把透明/IBL/反射留在旧昂贵版本。

**模块闭合后集中验证**：

1. 新鲜`build:test`、相关engine/examples typecheck、默认build与所有受影响consumer真实WGSL编译。开发中只在依赖改变或真实编译失败时做轻量检查，不每patch开完整Renderer。
2. 独立double homogeneous RGB空气+云slab、partial cell与分段组合、零/微小非零sigma、earlystop后节点、固定density与phase已有oracle。新增独立高步数联合reference：平滑空气+高度突变、密度快速变化、零/非零交替、三层overlap、350m及更薄层、长斜路径、低太阳/horizon、ground分支。高步数reference不能调用生产自适应步进器；既有解析容差不放宽。
3. 空气端点carry本身对旧Bruneton公式，strict-zero合并对同端点全空气；候选细化不是可靠误差上界，必须比较联合积分reference而非只证明LUT段可组合。density采样profile变化的误差、薄云覆盖、银边亮度、轮廓位移分别报告；旧1024步局部通过不自动等于广域通过。
4. 真实GPU producer→32prefix→透明片元/Resolve；0/50/100%页命中、无页完整miss、镜面SSSR穿层/不穿层、IBL冻结capture的一致语义。保完整场景与任意深度，透明front/inside/behind和重叠层不能只测天空终点。
5. 首帧/cut/resize、关闭/重启、abort初始积分与prefix中途后retry、双View、none/source变化及原设备epoch规则。新增绑定/资源才重测相关生命周期，不重跑未受影响M2全套。
6. 固定旧输入/天气轨迹、同分辨率feature/profile，串行GPU比较command/initial/repair/capture/SSSR与实际工作；静止展示、天空、风动和透明云内压力一起报告。不得用work模式毫秒作生产加速证据。若更少查询却实际更慢，检查局部状态/检查税/分歧，优先在本模块修正，不马上引入cache或另换算法。

保留旧生产与新强制完整当前reference的输出差，明确哪些属于采样profile变化。未通过代表画质时不推进Q2来掩盖误差。完成汇报必须给出新增/删除bytes、dispatch、density/air/source工作与实测成本；尚未运行项原样列出。

### Q2 — 相位感知variance reconstruction、正常移动与真实缺口repair

**目标**：删除高邻域range触发的全光程补算；让稠密逻辑phase格提供可靠当前支持；在正常移动时保逐像素重投影，完整关闭云/透明/最终Temporal消费。依赖Q1已通过的唯一transport内核；不修改OIT、FSR或SSSR自身算法。

**拟移植**：固定Takram `b012ad06d858fc035d88aacfd73f092f93c994e4` MIT的`varianceClipping.glsl::{clipAABB,varianceClipping}`、`cloudsResolve.frag::temporalUpscale`具名moment/clip与current-phase直出；核对实际输入是稠密low-res。保一二阶moment、方差非负、gamma、AABB ray clip、当前/历史分支和越屏处理。适配四相位而非Bayer16、RGB L/T、opaque硬边、年龄、wind、current prefix与一次必要repair，整体标Adapted profile；Wicked固定revision作为四相位和opaque校验Reference，不照抄cloudmap fallback或bindless宿主。

**主要连续改造**：

* `CloudView.ts::classify/reconstruct/repair_finish`：phase采样格的3×3真实坐标与完整写域，phase/current-demand/强制当前明确去重；bilinear history各tap校验，opaque端点硬分离；取消普通1m/.99999全局门槛，保显式cut/不相容输入全刷新；ray中心和depth endpoint合同一致，不能错误比较不同ray的端点。
* 同文件新moment/clip内核与`CloudTemporal.ts`：L/T各自clip，gamma1与current权重.15起点；无合法history但有合法当前支持时用当前估计；只有真实无支持/遮挡冲突/无效值进一次repair。移除range宽或clip发生即repair的旧生产分支；修正云风和无云空气不同运动语义，年龄≤3不变，metadata随提交发布。
* `CloudDemand/FrameProgramLowering/ZeroGeometryEnvironment/FrameProgramBindings/ViewRenderState`及`EnvironmentResolvePass`：保真实云交叉需求当帧current；prefix页满仍current/direct；四个写版本和reconstructed输出角色保持正确，图中全部consumer排在repair finish之后，不加人为顺序barrier掩盖资源版本错。
* final temporal facts/FSR消费者：沿用现有覆盖/reactive/validity合同；新重建输出和现有motion/depth一致，不把云blur错误归为FSR修复任务。SSSR仍不读取camera历史，GI可完全关闭。
* 诊断/验证：更新互斥拒绝原因（几何无效/当前无支持/遮挡冲突/数值等）、phase支持数量、clip/当前替代、云风/无云分流、屏幕运动与repair的steps/source成本。旧Capture描述保其版本语义；不能将旧reason索引悄悄换意义并混合统计。

**资源/生命周期**：复用现有scratch/history/age/queue/status，不新增全half-grid空间重建临时图；逻辑phase坐标在reconstruct中直接寻址。元数据优先复用R8年龄空闲位，计数/解码/清零/invalid保持同一ABI owner；若确需改变容量在分配前协商。无同帧CPU工作控制、无repair配额丢洞、无历史与当前prefix混合、无重复积分或递归repair。abort不推进phase/age/camera，retry完整输出，resize/device epoch退休不串View。

**画质合同**：明确从边缘完整ray修补改为更多当前空间/历史重建，允许小幅薄云/银边软化；不接受明显长拖尾、建筑前后景漏云、太阳盘附近重影、全屏周期性四相位闪烁或透明深度混用。gamma1/current.15是起点，不通过就针对confidence/遮挡/采样位置修正，不能单纯提高gamma、延长age或删除assert追求少repair。被clip的L/T可以有近似光学误差，T始终在[0,1]、L非负且无NaN，任意透明需求仍当帧完整。

**模块闭合后集中验证**：

1. 具名donor moment与clip独立CPU oracle：恒色、单个HDR亮点、异色box、零方差、边界、L/T分别限制，证明保留所选内核。phase lattice覆盖、奇数width/height、屏幕边缘、稀疏scratch未写域不可读、current/repair去重与counter守恒。
2. 固定新积分器全half-grid current仅在验证侧作为reference，与新稀疏输出做长序列对照：静止、稳定风、风跨texel、太阳附近银边/薄云、前后重叠层、低太阳/horizon、normal camera平移/转向、快移/显露/cut、暂停/倒时/突变、FSR jitter开关。不是用Q1旧profile误差同时替Q2背书。
3. 保留原逐pixel L/T max与原失败；新增P50/P95/P99误差、边缘/太阳高亮ROI、轮廓位移、停止运动后的残留持续帧数/能量、相位周期亮度差和实际动态图。光学误差用未曝光Rec.709，显示判断冻结曝光，并测曝光变化。重建profile变化需要独立解释新指标，禁止只放宽原最大误差阈值。
4. 当前透明prefix hit/overflow0/50/100%、云内整屏透明、opaque近边界与Resolvefallback、正常/零几何、SSSR镜面、IBL发布过渡、可选GI关闭/启用。保FrameGraph raw timeline“当前云finish→透明→Resolve”；新图不能只在静帧看似正确。
5. 首次/resize/device epoch、双View、需求动态进入/移除、abort在reconstruct/repair/finish各处及同frame retry、关闭释放、late readback无效化。历史角色只提交后推进，queue容量Pc且无身份/尾部截断。
6. 新鲜build:test/默认build/typecheck与受影响合同，真实Renderer集中组合检查；记录原失败与分类后修正，仅重跑受影响部分。对性能无改善的case先看repair步数加权与新增gather税，不能只报rays从50%降25%就宣称2倍。

### Q1/Q2集中成本验收与后续停止边界

沿用既有诊断方案，不把计时器重写成新前置模块。相同camera/weather/submit-index轨迹、1920×912 scale1、完整地形/透明、SSE.5和相同feature；展示/天空×静止/风动、默认组合、云内透明压力、正常移动与cut均保留。前后都冻结并记录source/build SHA、feature/采样profile和输入；预热后做多次交错窗口，建议每窗至少300有效提交，至少3组重复，GPU作业串行，记录时钟/温度/外部负载能获取的事实。不能控制硬件时如实报告，保留长尾。长窗口是模块闭合后的集中验证，非每patch benchmark。

同时采full/span/off/work，但**work仅用于工作量，不参与生产计时均值**；command elapsed、production并集、unattributed、CPU render、提交FPS分开，P95不逐项相加。报告Q1/Q2各自与组合的initial/repair work、零runs、候选检查、实际端点和source、new gather税、prefix/direct/反射/capture尾部与峰值bytes。消除比例按旧repair成本/步数加权，不能用互斥首拒绝原因比例直接代表耗时。新共享kernel对Surface无直接收益，太阳/IBL过滤不被云系数一起打折。

必须回答：本机天空36.436ms云范围有多少真实净减少？展示云11.056ms是否同样改善？正常移动是否仍接近全当前？新增检查/gather在全失效和低成本晴空是否值得？质量变化是否局限于已说明的小幅重建/采样取舍？若答案不满足目标，在相应模块内修正，不以关SSSR/降低scale/暂停天气当最终达标。

整帧推算只引用§15.6敏感性模型：天空云净降50%的**假设**对应25.594ms command；默认静止即使云免费仍34.452ms，因此没有本轮天气专项原生全效果30/60FPS保证。Q2完成后提交新报告、画质差异与正式未覆盖项，**停止在M4前**。再依据新成本申请/授权Surface、FSR、SSSR、Solar中的真实大模块，不能自动重写这些算法或开始Fog。

前述为方案研究阶段范围；实际实施与验证读下方日期化收口，不把候选成本模型改写为实测。


### 2026-11-08 — Q1/Q2实施、逐项查漏与集中闭合结果

用户连续授权实施Q1/Q2、对照本计划补漏并集中验证；生产已切换，停M4前。实际profile以[设计§15.8](../design/transparency-environment-final-design.md#158-q1q2实施后的实际profile修订)为准。不是保留新旧production profile以挑选最快结果。

**实际闭包**：

| 模块/合同 | 实际代码与检查 |
| --- | --- |
| Q1 density→air/source→联合L/T | `clouds.ts::cloud_advance_limit`持cell值跨air/checkpoint子段，严格零sigma连续run合并；`cloud_select_air`候选两半Bruneton系数差检查，1600→100m有界细化；层边界缓存到下一次到达后才重求 |
| 全部直接consumer | 同`CLOUD_TRANSPORT_WGSL`生成到CloudView/prefix、native透明完整miss、SSSR自身segment、IBL capture、Resolve；没有新增空气volume/独立submit/另一owner。现有FrameProgram四write版本与零几何reconstructed角色保留 |
| prefix完整写域 | 查漏修正跨interval checkpoint：不以单中点判断整段，按实际区间交集推进；完整写32节点，早停后补齐，overflow完整direct，checkpoint复用cell而非重启采样 |
| Q2当前支持/历史 | phase lattice真实3×3当前样本→L/T moment/gamma1/ray clip；各history tap端点/年龄/标记校验，age低2位≤3、高位cloud-hit；无云空气不随风 |
| repair与移动 | 无当前支持/数值无效→一次repair；实体运动+高对比边缘的代表深度视差不确定性保必要repair；静止高range不单独补算。普通移动不再1m/.256°全屏刷，>5°单帧cut保完整当前；jitter单独变化不触发实体视差repair |
| 数值/画质失败后的修正 | 高密度边缘初版最大T .10034失败保留；无阈值放宽，降低高对比空间权重并限制clip创新（L .001/T .005），再加真实运动视差资格。代价是有限历史残留/运动补算，不能宣称原donor无损 |
| 容量/生命周期 | 无新增全屏纹理、生产pass或回拷；queue/status/table/prefix分配前查storage limit。View角色/phase/camera仅submit推进，abort/retry、resize、双View、关闭沿原owner；solar/IBL版本池不改变 |
| 诊断 | work-only新增density cell/optical substep、strict-zero visits/runs、air候选/接受/未收敛叶/端点、sun-ground sample数、当前support/clip/云与空气/parallax；1100B ABI比988B增112B，metric v2。normal shader无计数/每步原子，workgroup 64-lane归约；退休range槽位不与旧Capture混解 |

**1080p性能采样source SHA256 `ef85dd8111b11066d69105253cc70836774abdbf9fe6b623f0f3e86c6fafb187`；随后补小网格准入修正的最终集中验证如下**：

| 验证 | 实际结果与限制 |
| --- | --- |
| 新鲜build:test、engine typecheck/默认build、weather typecheck/默认minify build | 通过。engine首次esbuild删除系统TEMP报Access denied；保持源码/依赖不变，仅本进程TEMP/TMP指向仓库忽略目录后默认build通过。示例仅本进程heap6GiB，未改项目配置 |
| 直接合同与DevTools unit | 68项通过；weather输入/容量、IBL publication、FSR lifetime、timestamps/receipt/Capture/ABI。初次unit期待旧988B失败，按真实1100B ABI迁移；不是数值容差变化 |
| weather-m3真实GPU数值 | 通过；phase8/density独立oracle、Beer/partial、air carry、solar节点、6个prefix任意深度与6条最长120km direct斜线，对独立1024步步进；原T<.03阈值不变。source/density共享内核的部分仍非完整独立donor对照 |
| 具名AABB ray clip | 4个独立double输入通过，最大差约1e-7，含HDR异色box/零方差/越界/内部history；整体时域适配不晋升完整donor |
| 稀疏vs同新积分器全current | 3组×64帧=192帧：原低密度、示例密度与低太阳；包含wind、3m移动/急转、连续.25m平移/转向、停止移动、cut、透明强制需求。最大T分别.016113/.021240/.021484，最大L .002625/.005615/.000782；最坏P99 T .004639；原maxT<.03/maxL<.01都保留 |
| weather-diagnostics | 42帧passed、生产/work输出byte equal、队列与分类/repair/Resolve守恒、multiview、prefix overflow、abort/retry/off、正常和零几何当前云→透明/Resolve真实timeline；正常移动不再要求全屏camera reject |
| weather-m3-renderer | 97帧passed、GPU/page errors空，19个输出，含透明前/内/后、云、SSSR、FSR、renderScale变化、双View、prefix容量0/50/100%/overflow、太阳日落/夜间、abort/retry、none/关闭及可选GI实际消费 |

三个release GPU oracle使用上述相同source身份，GPU作业串行；随后奇数小网格补测发现运动支持不足，增加half-grid宽<128且有风/相机运动时完整current，重跑完成记录见下。1080p条件不进入该分支，原性能样本仍明确属于上述采样身份。原失败另含`q12-release-numeric-odd*`（小网格运动支持不足，原阈值保留），见`.local/weather-m3/q1-first/second`（WGSL保留字/括号）、`q2-first`（ray中心改变导致prefix偏移）、`q2-diagnostics`（退休camera全屏拒绝旧断言）、`q12-density-low-sun*`（高密度边缘与运动质量）、`q12-*-build*`（工具环境）。均保留原JSON/日志；没有吞GPU错误、缩原最终场景或放宽原L/T阈值。低太阳是该序列/输入的新增覆盖，不是全域低太阳资格。

**计划差异与未声称完成的资格**：macro接受后sun/sky用局部平均，未实现端点线性插值或整个细化树端点缓存；固定100m叶仍可未收敛，明确计数，不称误差上界。并未新增完整硬件counter/寄存器报告；实际OS VRAM驻留、跨GPU、全资产/极端重叠广域矩阵、独立物理真值、多小时ghosting/闪烁、真实device-loss重建注入仍未取得资格。现有192帧每pixel误差/分位数与停止移动段不等于完整光流轮廓/残留能量指标，也不把单张截图提升为AAA。本轮没有改Fog/Surface/FSR/SSSR本体算法。上述明确边界不包含已发现未修的生产编译/接线/容量错误。

原始GPU输入/输出/收据、失败与PNG在本地忽略目录`.local/weather-m3/`，不提交大机器artifact。最终性能数据与工作量在下方收口，修正前`q12-final-*`和更早窗口只作调查，不追认为release结果。


**release本机实际性能**：Chrome156/NVIDIA Turing，1920×912、scale1、完整原地形/材质/透明和默认三层云，其他条件沿前轮诊断。每条件3组交错顺序、每组4×90连续有效帧，合计1080/条件、4320个full GPU帧、0 invalid；另span/off/work各90，work不作production毫秒。无锁频/独占，保全部长尾；提交FPS独立于GPU command。实际图/配置/逐帧raw收据在`q12-release-<case>-<round>-<chunk>.json`，摘要`q12-release-summary.json`。

| 条件 | command均值 / P50 / P95 ms | 云八阶段均值ms | 窗口提交FPS均值 |
| --- | --- | ---: | ---: |
| 展示/关闭其他/静止 | 17.940 / 15.696 / 21.492 | 7.744 | 53.66 |
| 天空/关闭其他/静止 | 25.814 / 23.584 / 28.679 | 19.346 | 38.45 |
| 默认/静止 | 37.733 / 32.853 / 59.465 | 8.635 | 26.79 |
| 默认/风动 | 45.557 / 40.545 / 67.781 | 13.095 | 22.14 |

旧修复接线报告分别22.934/43.812/48.053/59.725ms，新窗口均值较低约21.8%/41.1%/21.5%/23.7%；**只是先后诊断窗口差，不是锁条件同质量ABBA或正式Performance Improved**。云采样/重建profile明确变化、窗口长度不同、热状态和长尾不同，不能把全部差归因内核。静止天空cloud旧36.436→新19.346ms，repair大幅减少；但新initial18.468ms仍很贵，不能只报队列25%就称理想四倍。

默认静止Surface9.610、FSR/seed5.673、SSSR4.437ms；风动Surface9.731、Cloud13.095、FSR5.523、SSSR4.397、Solar2.992ms，范围按实际scope分组，P95不相加。默认组合仍未达到原生30/60FPS保证；不进入M4，也不未经授权重写这些owner。后续需按新的实际工作量与成本决定下一优化模块。

span窗口command18.786ms；off没有GPU时间，实测提交48.80FPS；work19.965ms/48.86提交FPS，不能直接相减称profiling固定税。修正前`q12-final-*`把jitter计作实体运动的长窗口保留，未追认为release。首次长窗口导出超过Live120帧失败后改4×90片段；另完整graph反复汇总产生主机内存税，改每片原始文件+轻汇总，失败保留，非GPU数值失败。


**最终小网格查漏收口**：生产source SHA256 `96f209ada92e9a5b7b12cbd37e32008220ec2287134d278fbf1c354d96aa8a2a`。增加half-grid宽<128且风/相机运动时完整current的准入规则后，`q12-complete-numeric`通过200帧（192帧三组+8帧65×49奇数half-grid，后者L/T差0）；`q12-complete-diagnostics`42帧、`q12-complete-renderer`97帧与68项unit/合同全部通过，三GPU报告为同一最终source身份。新鲜build:test、engine默认build、weather typecheck/default build均通过。此前1080p长窗口不进入小网格条件，其source身份单独保留，不伪称最终SHA实测了整套长窗口。

本轮模块完成范围为唯一生产链、实际消费、资源生命周期、以上数值/组合和本机诊断；正式跨设备/广域画质资格仍按前表边界保留。未自动提交Git，也未进入M4。下一步性能工作需要用户按新报告指定owner，不能把默认仍慢当作授权跨模块重构。


最终source补充work-only天空窗口90帧（`q12-release-sky-cases.json`）：initial109440、repair约458.03且全部empty-ray；density cell约2,883,314、joint air update933,337、source528,870、clear runs184,912、Bruneton endpoint1,101,304、未收敛air叶约9498、parallaxRepair0。对旧天空初始+repair主循环12,105,072/air更新8,719,793，新的density格与air查询工作明显减少；旧主循环含空气拆步而新cell不含，**不能将步数比当同指令内核提速比**。旧air每次至少7sampler的新解释也已变化，端点与sun/sky分开统计；新候选试算税明确存在。展示静止work窗口initial109440、repair约13114（空ray）、density约573686、air约230267、source约120893。work毫秒不用作生产计时，wind/default仍可因实体运动边缘产生有成本repair。

## 6. M4 — Fog、Local Media 与按需体积光照

**目标**：Global/Local Fog、彩色RGBextinction/scattering、局部volume变化与按需太阳/Point/Spot散射全部进入现有Cloud/Transparent/SSSR光学链，无第二套雾后处理或重复空气。

**依赖**：M1/M3；联合透明验收需要M2。真实复用同一LightDatabase/receiver builder、BSM、VSM和Resolve。GI关闭仍完整。

**主要源码与连续工作**：

| 位置 | 改造闭包 |
| --- | --- |
| `Scene.ts::SceneVolumetrics`、`GPUVolumetrics.ts`、`GPUSceneEnvironmentContext.ts`、public types | add/update/remove/transform/particle/density版本；不再只靠add触发upload；保RGBsigma/g/单位、缩放、fade、逆矩阵和GPUrecordABI；显式拒绝非法值/超容量 |
| FogView当前系数owner与联合prefix shaders | pure-height解析tau/固定源项求积；复杂Fog8×8screen/64depth初始profile；先生产不依赖light的介质/activecells→共享receiver→light/VSM ready→qRGB/sigmaRGB与现有Cloud联合prefix；真实rayds、解析积分、partialcell、尾段，不能形成Fog→light→同一Fog图环 |
| LocalLightWork receiver domains、VSM demand、CloudSolar | 活跃Fogcells并入共享lightoccupancy；体积自身位置的phase/light/有效shadow；保留sun/sky/local源项分离，不取opaque受光点列表 |
| CloudIntegrator/deep-prefix、optical helper、Transparent/SSSR segment | 重叠点合并系数；cloud march采Fog系数而非已积分prefix；fragment读同源combinedprefix/按段query；SSSR用反射方向重求phase/source，不复用camera q；保多volume不同g，网格外查询worldvolumes而非clamp/漏雾 |
| Foghistory、World/View/FrameProgram/Resolve/FSR | 不保留独立coefficient history；联合光学history对volume/light变化invalidate，Fog相机运动current；最终cloud/fog/transparentfacts，pureheight不付3Dlighting成本 |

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

**M4已实施的设计修订**：以[设计§7.3](../design/transparency-environment-final-design.md#73-foglocal-media2026-11-08-m4-修订)为准：FP32当前系数32B/cell，删除独立Fog累计前缀与coefficient history；沿现有CloudView联合prefix及完整miss处理重叠介质。保留Godot Beer/HG scoped kernel，不声称完整Godot fog移植。无新增通用framework、生产submit或GI依赖。

### 2026-11-08 — M4 实施与集中验证

用户连续授权完成Q1/Q2后启动M4，随后要求先修正CPU编译饱和与测试准备，再继续闭合；本轮没有进入M5、没有创建commit。生产实现是一条联合光学链，无第二个Fog后处理或额外生产submit，Surfel GI关闭。

**当前状态：M4生产闭包及本轮集中验证完成，停在M5边界。** 正式广域画质、跨GPU与1080p同条件性能资格仍不提升。

**已切换的闭包**：

- `SceneVolumetrics`提供高度雾与256盒上限、RGB能量/有限性/逆矩阵校验、add/update/remove和legacy字段直接修改检测；Renderer每batch冻结snapshot。`GPUVolumetrics`更新移除/变更与abort版本，当前实际渲染消费者为View `FogView`发布，不以legacy table存在冒充消费。
- `FogView`完整写当前sigma→共享LocalLightWork/VSM receiver→q注入；同一个LightDatabase、global/cluster/DIRECT列表、Bruneton sun/sky LUT、cloud BSM和VSM。网格仅用于相机方向受光，精确volume混合不匹配时重求；SSSR hit/miss保留自身方向，world query按实际点读同帧VSM point产品。零几何本地灯是既有完整DIRECT，因没有caster而几何阴影中性。
- CloudView原32节点深度prefix扩大为联合air/cloud/fog产品；同系数积分供透明fragment、背景、Resolve和SSSR。修正sky尾段绕Fog、Fog-only receiver未要求current prefix、过期Final lighting版本形成图环、缺失VSM constants graph read、重复VSM常量声明和Fog小步长错误延伸到远云。无Fog时跳过新增incident计算；Fog-only跳过BSM dispatch，太阳纹理仅1×1载体。
- 当前系数不保留history；联合光学history根据volume/light版本失效，Fog相机运动current，不把静止Fog与风云的同一代表深度历史混用。三角色buffer池按GPU fence复用/退休，abort不切role，关闭后零系数bytes；resize/多View分别拥有domain。

**管线编译与测试准备修正**：

- `PipelineCompilationQueue`从16 credits改成每device1个实际编译任务；透明材质单credit内两PSO顺序创建，原未经过队列的LocalLightWork、SurfelGI/WorldRay入口统一进入现有队列。所有延迟编译保持async、去重、失败传播、重试、epoch撤销与device loss。
- Cloud生产entrypoints共享同一shader module；诊断module/PSO仅实际profile要求weather counters时创建/准备。Resolve按physical/OIT/masks/clouds/diagnostic真实组合准备，删除初始全组合预热。没有将每个正常frame改为同步编译。
- 编译evidence新增activeLabel/activeElapsedMs；测试输出`oracle-progress`到stderr，JSON只在stdout，Renderer轮询从5ms改为50ms。Windows复现实例：`pwsh -NoProfile -File tools/run-gpu-oracle.ps1 fog-m4-renderer -TimeoutMs 300000 -Report .local/weather-m3/m4-renderer-release.json`。wrapper仅限制测试宿主为原mask内最多两个logical CPU、BelowNormal，Chrome子进程继承；不限制用户应用或改变GPU算法。单GPU作业运行，超时会按原harness关闭测试浏览器。它不能保证驱动没有任何系统线程，也不声称并发1等价CPU零占用。
- 调试确实定位到一个Resolve单PSO长编译；删除“联合积分里嵌完整Fog march”后队列能完成。当前shader冷编译仍可能数十秒，属于可观测的启动成本，未宣称已彻底解决所有驱动优化时长。

**最终固定输入与已通过结果**：生产source SHA256 `e065eff2e9b6b6417415d4ab08c9cc030f5ff008acffffa9309f76f971b3d072`。

| 验证 | 实际结果与边界 |
| --- | --- |
| `npm run build:test --prefix engine` | 通过；实际WGSL由下列hardware GPU验证，不由tsc替代 |
| `npm run build --prefix engine` | 通过：typecheck、Vite分发与声明；TEMP/TMP指向仓库`.local/build-temp`规避宿主原TEMP权限问题 |
| `fog-m4`，`m4-numeric-shadow-final2.json` | hardware Nvidia Turing passed；RGB重叠、Beer、水平/斜向heighttau、零消光薄段、两方向HG、world盒交点、直接修改、abort/retry；实际生产joint march在单位T/零S空气LUT下得到RGB T `[.7408180,.7117702,.6440365]`，对应`exp(-[.30,.34,.44])`；合成VSM depth .9、reference约.65时world visibility=0。没有使用画面均值代替数学解 |
| `fog-m4-renderer`，`m4-renderer-release.json` | 32个submitted帧 passed、GPU errors空：height sky、local RGB fog+BLEND、shadow接线、Point/Spot、volume直接修改/移动、cloud overlap、SSSR/FSR、实际透明编码后注入abort/retry、运动/cut、双View、.75→1缩放、关闭Fog资源归零。256×192为模块正确性输入，不替代1080p性能或AAA画质 |
| `weather-diagnostics`，`m4-diagnostics-release.json` | 42帧 passed，diagnostic off/on输出逐字节一致，保真实时间线与多View统计；验证诊断按需准备没有丢counter消费者 |
| `weather-m3`，`m4-weather-regression.json` | 同source hardware passed；低密度/示例密度/低太阳各64帧、奇数格8帧，共200帧，保原误差阈值，joint prefix/BSM/IBL及生命周期回归 |
| 直接相关node contracts/unit | `m4-targeted-release.log`：51/51通过，含编译serial/dedup/retry/device loss、Fog输入/容量/快照、weather/physical、LocalLightWork、DevTools |

**保留的失败与分类**：早期完整Renderer实例丢失/超时原件、两次测试资源白名单失败、测试readiness日志误用WeakMap.values、assert shim不支持throws、测试readback32B→48B越界均保留`.local/weather-m3/m4-*`；真实图cycle/undeclared VSM input/forward常量重名已修复并在最终Renderer通过。一次跑完32帧但运行期间增加LICENSE导致source identity stale，`m4-renderer-final.json`判失效而非通过，最终release已固定同源重跑。额外拓宽到`final-pixel-phase1.test.mjs`时58项57过1失败，失败行108：旧sampled布局断言15≠16；当前`native_surface.ts`、S3 reference和FinalPixelAbi与HEAD无差异，本轮不为未改旧断言恢复布局/改变生产资源，不能声称全仓test绿。

**成本与实际限制**：

- 复杂Fog当前32B/cell、1080p63.28125MiB/role；3在途仅系数189.84375MiB，另计记录、VSM descriptor快照、已有Cloud prefix/history和多View。纯高度800B（336B头+432B shadow常量空区+16B计数+16B中性descriptor），无3D分配。GPU oracle64²一个volume/40descriptor为132,608B。实际Renderer256×192带VSM/本地灯，最后收口单role2,231,808B、inFlight0，关闭为0B。原独立Fog前缀与历史没有存活consumer，已删除。
- 256×192整个混合32帧序列（含更新/cut/双View/resize）GPU粗采样：command span30样本5.507～54.743ms；Cloud initial32次5.009～28.002ms；Fog sigma30次.0101～.0266ms；Fog record/source56次.00688～.1380ms；Fog receiver26次.0181～.0563ms；repair32次.00614～.00931ms。不是锁定ABBA或单场景P50/P95，不求和含重复View/嵌套scope来估帧时间。主成本仍为联合视线积分、透明miss、云更新与反射的world查询，不能以注入很小宣称M4总成本很小。
- 最终scope范围在raw JSON，可查看PNG。原32帧预修步长结果只作诊断，不能作为正式性能提升；受限测试CPU不产生用户真实帧率资格。正式1080p/长时/跨GPU画质与同条件性能是M5，M4未声称AAA或Performance Improved。
- `fog.cells`是实际编码grid容量、`fog.bytes`是当前View发布bytes，均host encode fact，不伪称active GPU cell计数；多View该指标当前为last，不是sum。VSM/LocalLightWork的实际活动域仍由GPU非零sigma决定。低率网格受光、天空irradiance半球近似、有限球域与Fog相机运动current是公开profile取舍。

**稳定边界**：本轮在Fog模块闭合后停止，等待M5；不扩展复杂烟流体模拟或粒子双计贡献。

## 7. M5 — 联合真实场景、架构终检与整体性能优化

**目标**：所有生产模块已能独立出图和组合后，集中判断实际画质、资源工作集、总GPU成本与改进机会。这个单元不是补M2漏灯/M3假光照/M4漏volume更新的兜底。

2026-11-08后续用户要求先修复现有效果问题，Weather Valley默认内部比例恢复为1，FSR保留；云自身internal/4采样profile未改。前轮.67数据保留为历史测量条件，不能作为当前原生性能结果。此默认参数调整没有启动M5，也不代表此前画质检查覆盖了用户发现的全部问题。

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

设计审查阶段交付[最终设计](../design/transparency-environment-final-design.md)和本计划；随后用户单独授权M1。当前M1/M2已提交；M3已实施并完成下述集中验证，但不把未覆盖项改为通过。M4已连续授权实施，结果见§6；M5仍待授权；用户已授权将M3实现、来源、验证与文档提交保存。开始后在对应模块下追加日期、真实改造范围、实际验证、失败分类/修正和未运行原因，不再新建重复progress/status文档。

当前已完成M4本轮闭合并停在M5边界；以下为前轮授权与结果追溯。2026-11-08前轮§5.1的P1→P2→P3已获授权并完成记录范围，后续诊断与当前云接线也已修复。用户最新要求仅制定更大幅云性能方案，最终目标为设计§15与本计划§5.2的Q1→Q2，**随后已授权实施，实际结果读§5.2收口**；之后用户连续授权M4并完成§6记录。后续按实际用户指定的模块授权推进，不以旧V5性能资格或GI为启动条件。每个大模块完成即停在下一模块边界，等待连续授权。


M3最终收口复跑（2026-11-08）：`numeric-release`、`renderer-release`、`transparency-release`全部passed，67帧联合输入含可选GI云binding实际执行；45合同全过，完整build通过。最终timestamp首次solar+IBL18.122752ms、current scope2.686784/2.707968ms、tick更新17.59232ms；整屏一页压力透明第二遍3.462976/3.981312ms、cloud current1.181216/1.407008ms、demand0.356352/0.425312ms、Resolve0.05232/0.063488ms。它们是少量粗粒度局部样本，非P50/P95或正式同条件对比。Renderer的updateTimings为空，不冒称测得该通道；IBL成本来自独立GPU oracle在实际production select前后使用timestamp marker测量。PNG/JSON及原失败保留`.local/weather-m3/`。本轮未创建commit。


M3 prefix成本收口修复：同一256×192整屏透明/固定相机/固定time，分别6,291,456B（全部hit）、2,646,528B（约50%hit）、512B（一页）运行10帧，实际scope粗样本见`renderer-cache-cost.json`及修复后`renderer-cache-early.json`。原全hit云生产5.84～5.97ms，超过近全miss约1.14～1.19ms，判定优化实现失败；根因是达到早停T阈值后仍为每checkpoint重新积分。修复为达到全通道T≤.001后保持相同光学早停结果、完整写剩余节点，避免遗漏写域且符合direct kernel早停语义。

修复后：全hit云0.804～1.113ms、透明shade1.189～1.215ms；50%云0.778～1.130ms、shade2.649～2.863ms；近全miss云0.661～1.083ms、shade3.338～3.483ms。另加相同demand/clear/history/Resolve税，只有该固定输入证明hit可获收益，不把少量样本称正式benchmark。97帧Renderer全部passed（含0/50/100%容量、可选GI），`numeric-cache-early`在同source身份下passed，原高步数/analytic容差未改。

最终生产source SHA256 `449378f1bb0bb7c3c5b6c56fbdbb5ae0233906f463a83c3df0f4b6813a950693`；前面86d940记录为该次已通过身份，后续仅修复prefix早停并重跑受影响数值/Renderer与最终build/45合同，未重复未受影响的M2完整Renderer。M4未启动。M3基础生产闭包已存在，完整数值矩阵/长期画质/更新峰值和多层成本资格仍按本节未完成项处理。


2026-11-08 提交保存：用户授权提交当前M3与Weather Valley示例，按生产实现/示例两个连贯意图分别保存。示例1080p完整command、CPU/准入、off/span/full与效果开关对照详见[示例README](../performance/weather-transparency-demo-history-2026-11-08.md)。该示例复现播放约14.7FPS、GPU command平均约68ms，未宣称M3达到最终性能目标；M4未开始。原始本地JSON/PNG/build日志不加入版本库。


## 2026-11-08 M4性能重构执行（A→B→C，已实施并集中验证）

目标依据最终设计§16和本轮专项审查。连续完成所有production消费者后集中验证，不进入M5。

1. A工作/启动闭包：prefix真实需求、正历史深度、overflow；Geometry首次预绑定增长/最终场景一次准备；插层最小shader与SSSR按真实profile编译；首提交状态与诊断预热。
2. B联合介质闭包：Fog近场incident producer、太阳BSM/VSM遮挡、空间插值、各介质HG、局部等方近似、height解析；区间真实union、云外noise跳过、空气固定宏段；Resolve深度重建、透明prefix、反射有限积分和资源/abort/resize全consumer。
3. C默认profile/展示：quarter云及所有坐标映射、.67内部比例+FSR；示例以太阳体积光柱为主、开启既有Bloom光晕，局部灯可选。保持几何细度与Native材质。

闭合后集中typecheck/build、直接CPU/真实GPU数值与生命周期、完整示例太阳/雾/透明/运动画面、同条件960×600及1080p普通shader性能；work编译准备不计稳态FPS。记录原失败并修复重测受影响项。不得把未运行验证写通过；不得用关闭太阳阴影获得主性能数。


### 实际切换与质量profile

- A：严格存在的prefix请求才分配；代表深度始终正值，status/age独立bit6标志（值64）表示prefix采样profile、bit7（值128）表示真实cloud hit，prefix→背景LOD切换刷新而不污染投影。Geometry预绑定后续Product允许使用既有Renderer fenced capacity事务，新增保地址/拷贝/退休合同验证；没有私自submit。示例一次准备最终场景；Native首发布直接传最终cloud profile，删除首次无云→有云重编译。透明插层删除shared lighting/transport声明；SSSR按none/air/cloud实际需求创建，后续切换按需准备且复用device程序。编译并发仍为1。
- B：Fog16×16×48、near-light≤1500m、64B/cell当前FP32 sigma+sun/sky/local incident；太阳BSM/VSM在producer求值，consumer空间插值后逐介质太阳HG；局部灯选等方profile。精确盒support/fade、RGBsigma、height解析积分、FrameGraph light receiver union与三role fence保留；删除consumer逐步VSM和1%mixture退路。真实union保云层空隙，云壳外不采noise；空气固定200..1600m宏段，重叠按同Beer步累积。反射16基步+真实盒边界，动态IBL供远云，confidence=1不求环境项。Resolve深度加权4邻域和局部均匀段外推，小差异不全ray补算，完全无有效支持仍正确direct。prefix查询及integrate各合并为一个重型调用点，避免重复inlining。
- C：quarter云、边缘格子实际覆盖中心、天空4邻域重建、示例.67+FSR、细几何/SSSR/VSM与Bloom。太阳光柱预设coverage.18、az220/elev20、strength.7；height visibility30km、falloff.006、g.5，局部雾.8、Point/Spot关闭；普通石肋柱提供真实遮挡。晨雾默认coverage.38初始（切预设.32），visibility18km/falloff.005/g.55。没有新增光束mesh。

明确取舍：远于1500m无几何Fog体积阴影、视锥外无局部灯、局部灯方向改等方、空气宏段内部变化近似、quarter边缘/薄光束更柔、opaque相邻终点15%内按均匀光学段近似，反射远云无精确云内视差。RGB传输/各介质太阳HG/真实阴影仍保留。保留必要near采样8..64m，因此不能使用较早、尚未补此质量约束的21.4ms作为最终结果。

### 集中验证、真实失败与修正

最终生产source `72cf991c60f9b6f836732a785263795831e02b76964f68848a64a97e430caf5e`，build:test output `f800a1d093598a2637b8fb8e2fcd4fe063f8e101d6ccc76163ac49bbd0df1da2`。

1. 新鲜build:test/typecheck通过；示例typecheck:weather与build:weather通过（Vite大bundle警告保留，非失败）。22项Fog/Weather/Geometry合同+5项SSSR合同通过。
2. `fog-m4`30项真实GPU解析检查通过，真实consumer共享incident [2,3,4]、双方向/不同g、RGB重叠tau和thin support、abort/retry。`m4-restructure-numeric-final.json`。
3. `weather-m3`200帧低密度/示例密度/低太阳/奇数网格通过，原maxT<.03/maxL<.01未放宽：maxT分别.009033/.012207/.012207/0，maxL分别.002747/.005127/.001183/0；prefix高步参考maxT误差.003500。`m4-restructure-cloud-regression7.json`。
4. `weather-diagnostics`42帧通过，生产/诊断输出byte equal、计数守恒/同钟interval/多View/零几何生命周期通过。`m4-restructure-diagnostics-final.json`。
5. `fog-m4-renderer`最终32帧通过：局部体积/Point/Spot、太阳shadow、透明、云重叠、SSSR/FSR、动态更新、真实abort/retry、双View、resize和关闭资源退休；加强真实遮挡体后production solar field可见度min0/max1、非零finite太阳能量，确认受光与遮光介质均存在。`m4-restructure-solar-shadow.json`。早期只有min1/max1的窗口不能当太阳阴影验证，本轮用新输入实际补齐。
6. 完整示例硬件WebGPU出图、预设切换、天气播放和各开关无GPU/page error。光晕由既有Bloom+大气散射；光束为低频柔光束，没有宣称照片级窄束或全域AAA。

保留失败：诊断anchor缺失→修生成锚点；旧IBL/Cloud隐式layout仍绑35→按实际consumer删；2×2及边缘quarter格中心越界导致prefix误差.09475→按实际覆盖中心；稀疏时域.03125失败→单纯增加current权重更差，最终降低空间创新、明确prefixLOD切换标记、运动视差repair阈值.025后通过；diag旧/4计数迁/16。stale build runner两次拒绝，均新鲜build后重新运行，没有篡改manifest或追认失败。初次示例report在device未创建前调用pipeline evidence→增加device条件。

### 实际性能与完成边界

Chrome/NVIDIA Turing，测试进程2逻辑CPU/BelowNormal、用户浏览器仍开、未锁频/非独占；1920×1080、DPR1、同gallery相机，各30帧普通生产shader。总耗时为同钟command，不是inclusive简单求和。数字为短窗口本机实测，不是长期/跨GPU正式性能资格。

| 最终输入 | internal | command平均 / P95 ms | host提交FPS |
| --- | --- | ---: | ---: |
| 太阳光柱，静止，Bloom/VSM/SSSR/透明开 |1286×723|24.42 / 26.34|40.09|
| 晨雾，静止，相同效果开 |1286×723|26.45 / 28.67|34.34|
| 恢复原太阳138/24、雾32km/.008/g.25/localLights、coverage.38、Bloom关，原生比例1 |1920×1080|50.60 / 53.64|19.68|
| 太阳光柱，天气播放（所有帧有IBL构建工作） |1286×723|30.25 / 32.42|32.72|

静止光柱initial4.665ms、repair1.658、NativeSurface3.694、Resolve1.032、SSSR intersection1.361、透明1.257；播放Solar1.752ms摊销，IBL更新完整generation仍由现有owner原子发布。原未修M4同输出原生388.13ms/2.64FPS；50.60ms仍更快，但新增石柱/体积尺寸、quarter云与算法profile不同，不宣传同画质7.67倍。默认.67结果同样不能与旧原生作为同质量speedup。

work另8帧仅用于计数：58282 rays，第一帧initial16246/repair6072/historyAccepted50050/prefix尝试1245、Resolve direct41，非旧整幅144000次假分配；Fog178848cells、单role约12.11MB（含shadow打包），与原1080p63.28MiB/role的尺寸不同。原始`.local/weather-m3/m4-restructure-delivery.{json,log,mjs}`；诊断prepare单独记preparationMs，不能把编译计入稳态FPS。

最终此窗口首图约47.99s，136次管线创建、API延迟累计43.62s；原119.38s/152次/113.80s。本轮较早窗口58–67s说明驱动热状态/系统竞争仍明显，不宣称严格冷启动改善比。限制CPU会影响时间。剩余约14.6s某个PSO服务长尾、透明约5.1s、Resolve3.1s、Cloud2.5s等；初始化依然不达快速交互目标，60FPS也未达到。**程序地形仍runtime cook**：现有offline scene cooker需要GLB/scene package输入，当前程序Geometry没有直接构建产物接线；本轮未为它新建pack导出/加载框架，未声称完成预cook。后续要继续压启动应以确定性地形的既有asset产物准备、shader调用图/编译长尾为实际工作，不能只调并发或隐藏loading。

本轮A/B/C生产闭包和已列验证已完成；预cook未交付、完整太阳低角/强雾/跨GPU长序列和正式性能资格仍未覆盖。停在M5之前，未开始M5。


最终零几何Fog补测：在原42帧diagnostic oracle加入无几何、无局部灯、高度Fog从0开始的实际输入。初次失败显示空LocalLightData仅128B而runtime array最小绑定132B；GPU作业无效使旧计数仍显示242，不是新prefix判断重新失败。保留原失败`m4-restructure-diagnostics-fog-final.json`，按既有LOCAL_LIGHT_HEADER_WORDS+1分配132B后新鲜build，`m4-restructure-diagnostics-fog-final2.json`42帧通过、生产/诊断byte equal，并断言prefix申请0、historyAccepted>0、零几何reconstructed先于Resolve。最新source `54a8269a96a0698170456f0feb1d0ef3cddb1ac9ac9584110727bc502c197f68`/output `a8f71a79a14233e3bf947c945e1ff299dfffed4c7df3ca4c8f44ecef49e77e3d`；此补丁只改空绑定容量，前述200帧云数值/同输入性能未受影响不重复跑。太阳field追加遮挡测试`m4-restructure-solar-shadow.json`min0/max1、32帧全链通过。


## 2026-11-08 M5启动：原生联合验收（启动记录，结果见下节）

用户已明确授权完成M5，前文“未启动/待授权”为历史时点。以当前M4优化生产源码为基线；不降低renderScale1。复用既有validation controller/runner、GPU oracle与DevTools同钟timestamp，不建新测试框架；不使用子agent。

连续闭包：①审查并修正跨View管线准备、投影/介质consumer、资源角色等实际错误；②正式validation生产case使用完整24km Weather Valley，原生1080p覆盖天空/透明/云/雾/太阳/SSSR/FSR组合与固定运动/时间，另加显式压力输入检查prefix溢出和高alpha；③多View/不同Scene/resize/abort/retry/关闭重开与真实device loss/recovery；④完整新鲜build后集中运行相关独立数值/压力和production case，统计P50/P95/峰值、producer/consumer时间和分配工作集。发现错误留原失败并局部修复重跑，不吞异常。shader采样profile保持公开；不是保证原生60FPS，未达到须报告。

参考与成本：复用现有Godot/Takram/Bruneton数学、既有GPU资源owner；本单元新增validation gluing不引入新渲染算法。优先消除无consumer工作与重复采样；新优化须明确工作量/代价并对照实际测量。GPU作业串行，测试进程两逻辑CPU/BelowNormal。OS真实VRAM驻留与跨GPU若环境无法提供，明确限制，不能把GPUBuffer大小当OS驻留。预cook不扩为新资产框架。

## 2026-11-08 M5实施与联合验收结果

**交付状态**：用户在本轮结果完成后要求停止继续测试、先提交并收口。本轮M5按源码修订、生产联合宿主、已运行集中验证与成本报告的范围正式收口；§7的最终总体性能/广域AAA/跨GPU资格未关闭，作为后续专项余项保留，不能把以下diagnostic-only通过晋升为全部目标完成。保留一套生产透明/介质owner，主示例renderScale=1，没有跨入新的功能模块；用户已授权提交当前M4性能重构与M5联合修订的完整工作区版本。

### 源码修订与生产闭环

1. `SssrRuntime`共享stage Promise，修复其他View看到layout却拿不到编译中pipeline的窗口；不同光学profile切换等待实际pipeline。
2. `fog_project/fog_incident`带相机前后符号；Cloud/SSSR的后向、离屏、远域查询更新direct incident，合法近网格避免重复LUT；保太阳逐介质HG和现有远域/局部灯取舍。
3. Cloud前缀只精细覆盖最远透明需求，继续完成背景；保存有效终点，超过终点完整direct。hit二分查询32节点并只读相邻两值；不增加资源/dispatch/submit，见设计§17 Cost Card。压力输入实际收益不能代替最坏页溢出保证。
4. 云内实图发现蓝色地平线。球面因式分解、整射线ground固定、planet终点无sky tail消除相关数值/路径错误，但单独这些修改未消除蓝线，原截图未追认为修复。进一步GPU读回定位为半LUT小transmittance和原1e-5分母保护反复制造蓝色消光：在mu约-.035时蓝色L从约.048跳至.15。最终仅低值通道求Earth消光tau，8～128点、有界，无额外纹理/提交；正常LUT路径不变。16条短/长路径与CPU4096步误差<.0005，原蓝色spike回归<.06；最终同一云内截图蓝线消失。不是调色抹线，也不是证明全地平线无任何误差。
5. `validation/cases/transparency-environment`复用完整示例地形/展台、controller、observer和runner，新增case/workload/production build入口。固定原生1920×1080、DPR1、24km/512²地形、572966输入三角形、32实例、SSE.5、曝光16、GI关闭、VSM/SSSR/FSR3/Bloom开启。60帧窗口/12帧warmup；静态work/span/off三模式、确定时间/相机运动、透明独立、opaque无BLEND、云独立、低太阳雾/局部灯、十二层透明压力、512B prefix溢出、云内/clear sky隔离、2°/45°太阳、多View不同曝光/Scene、viewport resize、camera cut、真实encode abort/retry、真实device.destroy和新adapter/device恢复完整世界。

### 真实验证与失败分类

最终engine source `ae414f7234c8171671bd648dde32bdd01ca2b1298af007171f096a1c6615932f`；test output `560e40daabad15a5755b2447f7fc5d9c6e80bdb6983a1caf0d9f06a135fcb663`。`build:test`、validation typecheck、M5 production定向build、示例typecheck/build与22项相关contract通过。默认全validation build因旧lab缺少本机dungeon GLB失败，未改旧lab/伪造资产；增加`--mode transparency-environment`定向production入口，新bundle通过。首次mode类型推断失败已显式标注UserConfig修复。

| 验证 | 实际通过范围 / raw artifact（仓库根.local，忽略目录） |
| --- | --- |
| production联合runner | `.local/validation/2026-11-08T12-26-18-898Z-transparency-environment-4a39dffc-d637-43e6-8535-d21628b2175f/`；freshness/identity/browserErrors/pageOutcome/disposed/artifacts六项true，0GPU错误；动态/resize/多Scene/abort/recovery通过 |
| 云数学与时域 | `.local/weather-m3/m5-final-cloud.json`；原200帧稀疏/参考误差T<.03、L<.01未放宽；density32点、1024步prefix/direct、10km真实元数据、12km完整miss、100条地平线、16×3通道CPU4096对照通过 |
| 诊断一致性 | `m5-final-diagnostics.json`；42帧、production/diagnostic字节相等、phase/repair/历史分类总数闭合、prefix溢出、零几何Fog无假prefix、多View与GPU同钟顺序通过 |
| Fog数学 | `m5-final-fog.json`；33项含RGB Beer/重叠、太阳双方向HG、前后投影/后向不读前向网格与abort/retry |
| 透明画质 | `m5-final-quality.json`；生产强色、高alpha、交叉/HDR、运动/相机pan与FSR、1080p44B/pixel工作集；不宣称四层后异色tail准确 |
| M1 / M4 production | `m5-final-environment.json`、`m5-final-fog-renderer.json`；clear/authored/none、多View/FSR，以及真实Fog/太阳field min0/max1、点/聚灯、介质更新和resize组合 |
| Native VT / geometry leases | `m5-native-vt.json`、`m5-working-set.json`；本轮较早同owner结果，后续仅空气/球面数值修改未触及其VT/lease语义；fragment反馈、MASK切换、GPU真实payload容量/共享/fence退休通过，不冒称大规模多资产eviction |

失败保留：首轮恢复复用consumed adapter及其dispose失败是宿主fixture错误，改新requestAdapter后通过；prefix lookup修改导致Resolve diagnostic字符串锚点失效为真实接线错误，保留`m5-diagnostics-final.json`失败，同步保留miss air-only统计后byte equal重新通过；运行中编辑Vite config触发重载的`m5-delivery.log`为freshness失败，后续固定源码独立document通过；云内蓝线是人工画质失败，`m5-final-inside-cloud.png`及各isolate/stable/ray图片保留，后续`m5-final2-inside-cloud.png`与数值spike消失才记修正。早期构建结果不覆盖最终source。

### 原生1080p实测与口径

本机Chrome稳定版/硬件WebGPU返回NVIDIA Turing，adapter未暴露具体型号；GPU作业串行，宿主/子进程限制两逻辑核BelowNormal，系统其他应用仍可能争用。每项1次独立窗口60submitted帧，不是跨机或严格热状态受控benchmark。表为GPU同钟command span，不是scope sum，不从CPU算GPU时间。各scope P50不可相加得到整帧P50。

| 输入 | GPU P50 / P95 ms | 平均提交间隔 ms |
| --- | ---: | ---: |
| 联合静态 / work计数 | 47.35 / 50.76 | 47.07 |
| 同输入 / 仅command span | 47.45 / 49.44 | 47.27 |
| 同输入 / 诊断off | 无GPU时间戳 | 47.76 |
| 联合确定运动/天气时间 | 58.64 / 62.83 | 58.36 |
| 透明+晴空，无Cloud/Fog | 25.09 / 26.55 | 25.59 |
| opaque+晴空，无BLEND/Cloud/Fog | 23.93 / 26.09 | 24.48 |
| Cloud，无Fog | 28.94 / 30.68 | 29.32 |
| Fog/局部灯/低太阳，无Cloud | 45.83 / 47.96 | 45.42 |
| 十二层BLEND+云雾压力 | 141.11 / 144.71 | 139.56 |

静态CPU编码P50 work4.72ms/span3.86ms/off3.35ms；关闭计数不能消除GPU瓶颈。原生diagnostic-off平均间隔约20.9提交FPS，只是该窗口吞吐，非GPU47.45ms倒数替代浏览器FPS。云独立CPU6.94ms受宿主/模式变化影响，不能据此认定CPU为主。首12个submitted帧52.92s、148管线、编译API累计51.25s（串行credit1）；累计排队2877s是每job等待之和，不能当实际启动秒数。CPU限核影响启动，未达到秒开；当前仍runtime cook，未交付预cook。

静态主要scope P50：联合Cloud/initial13.29ms、repair2.78ms、NativeSurface8.21ms、SSSR两类dispatch2.79/2.25ms、Resolve1.76ms、layeredOIT1.73ms。运动initial14.04ms、repair8.96ms、BSM2.07ms、NativeSurface8.18ms。IBL只在更新帧出现分阶段消费，当前稳态首要重项不是IBL；不能把组名Cloud理解为纯云噪声——它同时执行Fog/air联合积分。

代表静态帧129600低分辨率rays：initial34782、repair8827、prefix2594；initial光学步2568808、repair684610。运动repair21106、光学步2327274；Fog网格391680cells、单role25726448B。压力prefix28900接近32768页容量，透明fragment成本83.21ms，initial22.00ms；alias共享quarter页不消除逐fragment PBR/媒体查询和大量overdraw。二分lookup前压力156.91ms，修改后本轮141.11ms；窗口/热状态不同，只作观察，不宣称正式9～10%收益。前缀需求收敛前静态53.58ms，最终47.35ms同样不晋升严格A/B。

### 资源、架构终检与未达项目

观察真实createBuffer/createTexture/destroy、格式/mip/3D层数，不依赖缺漏owner的单一accounting总数。最终静态buffer255.49MiB+texture566.55MiB；运动255.50+597.17MiB；局部灯最大采样buffer265.01MiB；组合采样逻辑资源约822～862MiB，**不是全过程瞬时峰值或OS显存驻留**。包含SSSR/FSR/VSM、物理LUT、Geometry和resource pool，关闭效果后有界公共pool不保证立即缩至0。1080p OIT44WH=91238400B（87.01MiB）；Fog64×391680约23.91MiB/role，最多3role；prefix16MiB=32768pages，容量耗尽完整direct，不漏像素。等待fence及owner退休回调后device销毁前buffer0、texture0，真实device loss新epoch恢复通过。

保持World物理输入/BSM/IBL、View光学history/Fog/OIT、FrameProgram宏依赖、Native Surface材质、统一Resolve/既有FSR ownership；无新通用缓存/框架、第二套雾HDR、私有生产submit或同帧CPU visible决策。测试图像读回是测量外显式验证，不进入生产。

未达项目明确保留：原生60FPS、快速冷启动、十二层高overdraw交互性能；跨GPU、低内存设备实际驻留/容量资格；复杂glTF凹面/高材质数/多资产持续VT eviction的大场景AAA审片、长时日夜/多云种和热状态受控多run/P99。现有程序场景和独立数值通过不能替代这些。M5严格“所有承诺画质/性能”资格因此仍未关闭。

后续性能工作按本机数据优先：①近Fog当前incident沿ray积分/repair总工作（static约16ms、motion约23ms）按成熟froxel前缀组织重新研究，保逐介质phase/太阳遮挡，不能简单删repair；②NativeSurface基础约8ms，独立查材质/BRDF/灯/采样和执行占用，云关闭仍23.93ms说明不能只优化天气；③透明压力逐fragment PBR/媒体、超四层tail和页溢出，按真实可见贡献/共享光学查询降低工作，不能以调高page预算或掐尾冒充解决；④管线调用图、profile准备和确定性资产cook，解决约53s启动。上述为余项优先序，不是新增多模块长期候选架构或自动承诺未经研究的大重构。


<a id="g5-weather-port-20261109"></a>

## 9. 2026-11-09 G5/Q5 本地主链移植

用户授权本轮完整移植，来源固定远端7327186c，本地86350d9b及e3753170/a21f5644/7053e328保存既有离线、诊断与Zorah成果。三方预演21个冲突路径；几何相关以本地owner为基础，保留远端算法与所有消费者。独立分支codex/weather-transparency-port-20261109；不触碰现有大资产/CAS/后台发布进程。

生产已切换：远端天气/云雾与统一合成、透明材质发布、原K=4数学、完整source准入迁入；当前ViewGeometryExecution增加有界透明profile、indexed forward VS及逐窗口Cloud/LocalLight/VSM receiver。诊断246–255与本地几何重号的远端call site迁到286–295；原本地245–255保留。未恢复已退休MeshletWork/FrameGeometry/raster partitions。OPAQUE/MASK、G5/Q5/OEGPACK6、ABI5 rg32uint、本地离线/CAS与Zorah入口继续由当前owner提供。VT只接入透明fragment共用反馈及最后writer后的finalize，没有启动VT重构。

### 实现核对与真实失败

保存前检查15项中14过1失败；默认Native Cooker陈旧、缺新source lease入口，保留原现场，使用已有冻结当前Native单项重跑通过。新fresh build的GPU首先发现透明黑屏：forward绑定带header的publication常量，却用了MASK裸数组寻址；改为复用NativePublicationAbi。混合OPAQUE/BLEND又发现透明route被计入opaque compact bin数，已分开计算。目标切换暴露1×1未配置默认View的FSR准备越界，prepare现可准备共享归约，实际执行仍保留原2×2下限。

架构复核发现metadata-only准入会忽略原eager activation页，已在实际asset lease的首次/增量/idle恢复处保留exact pin；24级产品真实GPU验证共享、等待fence、idle解除pin、重激活恢复24页和最后World释放归零。透明容量证明禁用metric剔除，零误差组仍按exact遍历。保留本地alpha-one化简，publication/instance/reflection分类统一。旧partition表示oracle退休，当前130层packet oracle验证每阶段全部130个不同instance、所有窗口status=0、两阶段选择相同及独立source-over结果。

测试迁移的失败另行分类：旧fixture没有geometryIndex、旧FrameGeometry/r32uint字段、并发4个编译假设、缺Cloud layout/getCompilationInfo mock、Resolve未准备实际profile；已补齐当前真实合同，未恢复旧owner。alpha-one转回透明的独立画质测试最初未等待新结构publication而读到旧帧；改为显式prepare并核对生效分类，原误差阈值不变。原失败日志均在`.local/weather-transparency-port-20261109-01`保留。

### 新鲜集中验证

生产source SHA256为`dc45d3402705490d55a3cb2b58c298357a1174c6fd1e579ea5401fa48129077a`，test输出SHA256为`8de6540c8e6107cc7442b876f10cb88f09ffd3f952e62641b87dd0ae73d94c45`。生产typecheck、fresh build:test、完整engine包构建及weather/transparency/Zorah示例typecheck通过；weather/transparency Vite构建通过。weather首次构建缺本地release，使用已有冻结Native Cooker生成完整401408三角形地形后重跑通过，没有缩场景或重cook完整Zorah。

137项显式相关Node合同/unit通过。真实GPU串行通过：`transparency-m2-renderer`、`transparency-quality`、`transparency-quality-portable`、`transparency-working-set`、`transparency-wboit`、`transparency-fragment-feedback`、`environment-m1-renderer`、`weather-m3`、`weather-m3-renderer`、`fog-m4`、`fog-m4-renderer`、`weather-diagnostics`、`view-geometry-coverage`、`view-geometry-cluster-recovery`。130层跨窗口同时覆盖primitive-index与provoking-vertex基线；交叉平面40990像素独立ray/plane比较最大linear误差约0.001708（原限0.004）。1080p OIT实际附件与layers仍为44WH，即91238400 bytes。

完整联合宿主`transparency-environment`于本次修改源码上运行通过，独立Chrome156/NVIDIA Turing，1920×1080/DPR1/internal1、原场景572966三角形/32实例，GI关闭，原VSM/SSSR/FSR/Bloom组合保留。覆盖静止/风与相机运动、透明尾部压力、prefix overflow/云内/太阳变化、同场景多曝光与跨场景SSSR、resize/history cut、encode abort/retry、真实device loss→新device epoch→整场景恢复；dispose后的显式buffer/texture数量和bytes均为0。artifact：`.local/validation/2026-11-08T18-16-36-410Z-transparency-environment-dfd13d8f-fc91-48eb-a758-e817eb763595`。freshness/identity/browserErrors/pageOutcome/disposed/artifacts均通过；因合并施工树有修改，运行标识为`diagnostic-only`，不晋级正式性能/AAA资格。

粗成本只记录本次条件：60帧work诊断的static GPU command P50/P95约21.26/22.33ms，motion约24.56/25.97ms；仅command-span的static约19.84/20.48ms；layer-tail-pressure约56.64/57.83ms。启动到12帧约20.61s。未做同条件远端/本地前后ABBA，不宣称提速、60FPS或秒开；高overdraw与完整source驻留仍是后续优化边界。

全validation目录typecheck仍有本地HEAD已存在的`renderer-cpu-host/measure.ts`两处退休`HierarchicalWorkGenerator/FrameGeometryArena`导入错误；本轮未改无关旧宿主或恢复其ABI。当前联合宿主真实运行、engine包与三个相关示例编译结果分别保留，不能把这个全目录检查称为通过。最终停在本次移植边界，VT方案研究/重构等待后续讨论。

<a id="island-tree-temporal-vsm-20261111"></a>
## 2026-11-11 · Island Tree 透明时域与 VSM 不收敛修复

**授权范围**：保留真连续BLEND、VT、FSR3与jitter；修透明时域和VSM收敛，验证效果/成本；未重cook地面或树，未改alpha/mip/材质外观、透明投影阴影，也未开始第三遍枚举/alpha-only等后续优化。实现合同与Cost Card见[设计增补](../design/transparency-environment-final-design.md#2026-11-11--连续透明时域与-vsm-jitter-收敛修正)，来源见[账本](../porting/renderer.md#island-tree-temporal-vsm-20261111)。

### 实现

1. 同一immutable材质publication新增receiver shader/cull pipeline pair，与原插层/着色共同ready/失败/退休；独立Depth32F选择最近非零alpha，不修改opaque depth、OIT颜色或Reveal。RGBA32F motion/depth/signed-alpha通过同一FrameGraph和FSR输入接通；不混合多层depth/motion。bypass无receiver纹理/工作。
2. Resolve的覆盖信号改为C(1−C)混合不确定性，保原opaque facts与Cloud optical signal。FSR的前景receiver有效性、opaque fallback与原完整上采样数学同时接通，不靠关jitter/FSR或threshold修抖动。
3. VSM静态单View完整phase union与peak单帧贡献保有限域/原admission/完整coarse；camera/scene/instance/sun/窗口/尺寸/采样footprint变更重置；同owner换View重置；Fog/multiView不复用静态资格。原单帧请求集合不截断，未扩大4096 atlas或64 dirty budget。额外164480B/默认owner，不引入新CPU可见控制回路。

### 验证与实测

- `engine typecheck`、`examples typecheck:vt`、fresh `build:test` 和 `build:vt` 通过；本例build约19.94s。两个直接contract文件13/13通过，含publication第三pair原子性/失败/设备丢失与原FSR提交、abort/retry、resize、物理记账。
- `transparency-quality` 真GPU通过：原强色source-over/HDR/相交/130层跨窗口保留；增加jitter显式开启、93帧独立receiver接线、不覆盖opaque depth、1080p OIT+receiver实际132710400B=64WH。独立移动面片、连续移动、相机平移vacated区域均按原最大2码值断言通过，不放宽容差。`vsm-receiver-aggregation` 真GPU通过，保原每帧exact bits/scores、collision/exhaustion。新增 `vsm-jitter-support` 真GPU通过max非跨帧求和、reset及未提交reset不污染。
- 实际树例1280×800输出/896×560内部、4placements/1599405源三角形；BLEND叶片仍一份、9VT源，missing=0；全部测量jitter/shadow/FSR/VT开启。新稳定段100帧GPU command P50/P95约14.877/15.794ms；上一轮同配置诊断474帧15.401/16.253ms，仅顺序采样而非ABBA，不宣称正式净提速。OIT+receiver raster约4.063ms（旧两遍约3.473ms），VSM geometry scope约0.393ms（旧约1.311ms）。新增receiver约9.57MiB/本例，性能收益不能掩盖正确性ADD。
- 原树冠ROI两截图明显变化比例21.63%（关闭阴影仍22.47%）；修后同ROI约1.195%，RGB8 MAE约0.685（旧约6.231），约94%比例下降。间隔截图、非逐帧/高采样truth，不称零闪烁或AAA质量合格；仍可见细边采样变化。
- VSM原每帧dirty360..394、pending296..330、选64且持续逐出；修后稳定段及相机换位→返回/强制VSM重置后三组各两次诊断均dirty=selected=pending=eviction=0。phase union4070细页，admitted3046，仍使用既有coarse保障，不冒称所有细页驻留；`view-settled`表示当前有界质量profile收敛。相机/reset后generation2→3真实重建并再次收敛，未仅改状态机。

本机详细产物在 `.local/island-tree/fix-performance.json`、`fix-summary.json`、`fix-vsm-camera-reset.json`、`fix-vsm-support-final.json`、`fix-transparency-final.json`、`fix-targeted-tests.txt` 和 `isolation-fixed-*.png`。诊断浏览器全部关闭，没有停止用户程序。

### 原失败与限制

- 第一轮第三receiver fragment读取instance的binding仅vertex可见，真实GPU拒绝；修visibility后重跑。一次onFinished读取已退出执行域的FrameGraph slot失败，改为encode阶段捕获物理owner；一次WGSL比较表达式被解析成template，括号修正后真GPU通过。失败原件保留本地 `analysis-profile-failure.json`、`fix-transparency-oracle.json` 等。
- 曾试验phase union上用workgroup max替代像素score，审查后撤回；最终保exact单帧加总，再以独立peak合并。尝试caster footprint裁页未获完整自遮挡证明，全部撤回，不存在地面尺寸/距离启发式或漏阴影优化。
- `vsm-quality-contract`旧oracle导入已退休 `hierarchical_work_generation/virtual_geometry_work/native_visibility` 404，未恢复旧owner；以新support GPU oracle和真实新主链camera/reset验证本次新增语义。额外运行的两条既有contract出现无关旧fake host/编译并发假设失败（native publication期望并行2个，实际有界1个；resize fake无discardFrameScratch），未改无关测试或宣称全套通过。
- 当前最近receiver仍不能精确代表不同速度多层透明的全部运动；Cloud masks保持原策略，本次不称Cloud质量修复。VT atlas小场景固定税、alpha-weighted mip、叶片thin diffuse与BLEND投影阴影仍为已知独立事项。整Renderer正式跨设备/同条件ABBA/完整集成资格没有运行，不能升级为完成。


<a id="foliage-hash-20261111"></a>
## 2026-11-11 · Island Tree Hashed Alpha Testing 实施

**授权与边界**：用户批准[植被设计 §10](../design/eengine-foliage-coverage-2026-11.md#foliage-hash-design)后，完成 basic pixel-scaled hash、明确的 point-query 适配、平均 alpha/premultiplied 颜色和示例发布。没有启动 voxel/impostor、风动画、ray cones、MSAA/A2C 或新时域 owner。来源逐阶段映射及许可见[来源账本](../porting/renderer.md#foliage-hash-20261111)。

### 实现闭包

- `StandardMaterial.alpha_method` 显式区分 threshold/hashed；`alpha_hash_scale` 为数值参数，`alpha_hash_domain` 为 root object origin+二次幂 reciprocal extent。MaterialProduct 保持普通产品默认语义，hashed 元数据独立序列化，不改变旧 Standard 数字块长度。Canonical 拒绝 hashed+NVTT scale 链、缺失 mean/premultiplied 认证、自定义 alpha 图、非法域及过滤/地址/factor 不匹配。
- 完整两尺度 3D sin hash→插值→三段 CDF→clamp 内核，FP32/整数端点/零导数有限格/稳定 slot+lifetime phase 按设计实现。原始 donor 和 MIT notice 固定保存；notice 也位于 WGSL 字符串，随运行 bundle 保留。
- 主可见性额外 object vec3+flat seed，alpha-only 通过后才写已有 key/depth；opaque 和普通 threshold 无 hash 路径。VSM bit64 携带原 unique vertex object 坐标，seed 存新增 vec4.w；光像素在原三角形平面重建，不以 atlas/page/meshlet 作锚。容量上限7→8vec4，所有 producer/layout/chunk/raster 一起切换。
- Query 冻结同一域并用 finest finite point hash；保原 LOD0 无 differential 采样与拒绝后继续遍历。明确不声称 raster/point 的阈值逐位相同。Surface 只对 winner 着色，VT 同次 RGBA 的 alpha 用于颜色归一化，再独立返回 exact R8 覆盖；没有第二遍 hash。
- `offline-image-canonical.mjs` 在线性 RGB 预乘后，用原 canonical resampler 分别过滤预乘 RGB 与 alpha，不再应用 NVTT cutoff scale。`replace-foliage-image.mjs` 只重建一张叶片图；其余8张树图、地面图及 G5/Query几何全部保原 hash。复用既有认证 shard extent/slice 与 planner，避免旧 composer 逐 blob CAS 写入；失败不改 active release，成功经普通不可变复制+最后 root rename 发布。
- `nativeCoverageChanged`、value revision、GI snapshot 和 raster class 包含 method/scale/domain；数值变更仍走原 prepare/commit/abort/retry/fence。保现有 FSR3 winner depth/motion/identity/camera jitter 与边界 reactive=.1，不新增附件、history、pass、随机纹理或 production submit。面板显示 hashed scale，隐藏此材质无效的 cutoff。

### 资产与真实 GPU

本轮 `engine typecheck`、fresh `build:test`、`examples typecheck:vt`/`build:vt` 通过；两个直接contract文件17/17通过，包含新profile认证、VSM容量与hash参数abort/retry。既有publication测试另有一条已分类的编译并发假设失败，见下文，不称全套测试通过。

当前 composed release `53074d69f8905e6a18c467b1f8cf33da513ed66c5dd13706bf4d91e9819a7140`，叶片 Image Product `937bd29c97572a69080c5caaf924f9c12bc4df1e9995a4c429b5dcab3667ede5`；默认 scale=.3，root域 `[0.033129096031188965,2.4933954011648893,-0.17469823360443115,0.25]`。4 placements/1,599,405 source triangles 经完整 release/geometry 校验，示例实际加载的是 mean-alpha-v1。默认 `cook:vt` 再运行返回 reused=true，nativeCook=0；本轮首次实际只调用一次叶片 nativeCook，High/speed4，不做全图候选质量搜索。旧 fixed release 留在本地供对照。

- **数值**：65,536输入、独立卷积 CDF 参考最大误差 `1.34922e-7`；整数端点和三段分支均有限，alpha0全拒绝/alpha1全通过；raster alpha=.25 的4档分数尺度接受率 `.24837..24930`。同设备两次输出一致，变 lifetime 后99.963%采样阈值不同，不把有限 seed 当资源身份。
- **生产纹理**：实际 GPU R8全部14级SHA256与 canonical alpha一致，readback89,521,920B。mean mip12 `[99,58,89,12]`，mip13 `[65]`；生产 R8+相同 hash 的65,536采样在LOD12/12.25/12.5/12.75/13接受率 `.25586/.25618/.25688/.25734/.25731`，相应平均alpha `.25294..25490`。原fixed profile的12.5/13全拒绝已被消除。
- **Query**：真实新 WorldRay/Query 几何及 closest/any-hit，两次查询共用原 traversal；16,384射线穿过三层alpha=.25和opaque backing，全部保留有效命中，四层最终命中比例 `.23511/.18671/.13623/.44196`；平均closest候选3.156/射线。覆盖拒绝没有截断后方命中。此为局部 diffuse/coverage闭包，未声称完整森林GI收敛无偏。
- **VSM**：真实树 producer→prepared→raster 已运行。8vec4全属性组合的prepare WGSL和fan/clip-distances两个raster PSO都编译通过；CPU容量检查保全部source，未截断。相机48帧慢移、停止、VSM强制重建后重新 view-settled，稳定采样dirty/selected/pending全0。没有用关闭阴影换收敛。
- **颜色**：真实生产 VT atlas/绑定/decoder，4096 UV×4footprints包括粗tail、低alpha与缺细页时的resident选择，输出均有限且非负；最粗颜色约 `[.11770,.13716,.01751]`。同次RGBA分母接线核对通过。High AVIF→BC7相对误差仍存在，低alpha位置观察到归一化RGB峰值1.162；没有静默clamp或冒称无损能量/全压缩画质合格。不同亮暗背景/HDR的正式误差资格尚未完成。
- **生命周期**：新增contract验证scale变化同时损伤VSM并更新immutable query domain，abort保旧值、retry提交新值，最后资源全部销毁。实际示例显式release后记账639,572,767→0B，3514资源创建/销毁相等，重载同release成功且无uncaptured error/device loss。设备丢失继承既有owner；本轮运行既有mock loss contract，未在实际树上强制丢设备再恢复。

详细机器产物：`.local/island-tree/hash-{gpu-final,coverage-expected,cost-summary,visual-analysis,motion-shadow,lifecycle,publication}.json`、`hash-hashed-{near,far}-{005,03,05}.json` 和对应PNG。GPU oracle 作业串行；诊断 readback/submit 不参与生产控制。最终诊断浏览器已关闭，保留用户原有开发服务器。

### 成本、画质残差与停止边界

同一1280×800输出、896×560内部、FSR3/jitter/VSM/HZB开启、SSE=.5；每组24帧，顺序采样而非ABBA。默认.3：GPU command近景P50/P95为6.947/7.274ms，当前fixed对照5.964/6.488ms；远景5.374/5.505ms，对照5.112/5.636ms。near Surface P50约1.769→2.425ms，VSM scheduling约.459→.590ms。差值包括颜色decode、更多/不同winner、阴影scratch/chunks与状态变化，不能称纯hash函数成本；没有继承旧OIT47ms结果冒充hash收益。

实际VSM union为light+UV+object共3vec4，source stride8736→12832B；固定约32MiB预算下当前chunkSize2324、capacity chunkCount29。新增属性会增同publication其他caster的stride，现有按capacity编码的chunk循环也受影响；不能只计片元sin或宣称零dispatch增量。总体VSM ledger33,547,792B，预算未突破；8vec4最坏组合仍有完整容量检查。主coverage每hashed实例多5f32；ray域4f32；没有新全屏附件。R8逻辑89,478,485B、bank两层178,956,970B，VT/ordinary texture容量档沿用，不宣称省显存。实际hot swap新旧重叠峰值没有单独量化，本例通过reload边界发布。

静止同ROI `[550,320,170,120]`，32帧间隔两截图的>4码值变化比例：.05=11.99%、.3=10.20%、.5=10.33%；RGB8 MAE分别1.552/1.434/1.372。这是有限截图，不是逐帧truth；选择.3作为本例近远景成本/噪声折中，面板保留三档。

**远景仍偏稀疏，不称本轮彻底解决树冠表示。** 无jitter material-ID：70% hash叶片1775像素，对照fixed1713；native hash1905，对照fixed2363；2×分辨率且SSE0的hash为9927/4=2481.75等效像素。Hash保统计覆盖不等于比经放大的fixed链更黑/更密；平均alpha也不会让未光栅化三角形出现。残差与高采样参考、场景微小几何/FSR细特征重建有关，现有数据不能精确拆分每项占比。本轮未完成真实主视图逐fragment LOD/拒绝直方图、全部NPOT/UV seam/极端变形和跨设备正式画质/性能资格；不将这些未测项写成通过。算法和全部生产consumer已接通，停止在设计允许的树冠聚合表示下一模块边界，不自动做voxel/impostor或阈值调暗补密。

### 原失败分类

- GPU数值oracle最初把JS双精度`1e-5`当FP32下限，误拒绝正确FP32端点；改为`Math.fround(1e-5)`，未修改shader/tolerance。VSM新测试最初误用不存在的`plan.chunks`，改为真实`chunkCount`。
- Target pack首次新directory为Uint8Array，locality JSON reader要求Buffer，已修正spool类型；成功cook由认证receipt复用，没有重编码整套图。射线oracle首次teardown误调不存在的destroy，改为await owner.retire。颜色oracle首次漏VT feedback函数，补真实既有feedback helper和有界独立feedback buffer后重跑，未加production fallback。
- 首轮把依赖`.test-dist`的example build与会替换该目录的fresh build:test并行，造成配置导入缺失；之后顺序运行。既有native-publication一条测试依赖两次compile同时开始，但全局`PipelineCompilationQueue`只放行一个，重复失败1!=2；与既有执行记录相同，不改并发owner/无关测试来掩盖。其他针对publication/fence/abort/loss检查分别保留实际结果。
- 完整全Renderer/跨GPU资格、所有设计列举的场景矩阵未运行；不能以这次模块闭包与局部checks替代正式验收。

### 同日追查：远景 alpha 过滤造成的覆盖损失，尚未生产修复

用户反馈远景仍完全不达标后，新增 [Island Tree 主视图诊断重放](../../engine/tests/oracle/foliage-main-view.mjs)。它在生产 indexed packet raster 结束后、同一 encoder 中立即重放实际 GPU packet/绑定，写私有 key/depth 和有限直方图；生产消费者不读诊断结果。实际 GPU 作业串行。最初把重放放到整帧完成后，packet scratch 已被后续生产阶段复用，得到了错误的2个片元；该结果作废，改为逐 pass 立即重放。首次诊断 shader 把 storage 声明插在 enable 指令前，编译拒绝，已改到声明区；错误 scope 和临时资源在 finally 清理。没有用错误结果支持结论。

1280×800输出、896×560内部、同一远景相机 `[-17.29729724,5.62569278,-19.90987608]`、目标 `[0,2.45,0]`、SSE=.5、HZB开启。下表关闭 jitter，保相同几何与深度，统计全内部分辨率内最终胜出的叶片像素；不是前轮170×120输出ROI统计，不能与1713/1775直接相减。诊断加入storage副作用，片元调用总量不是未插桩生产路径的early-depth性能计数。

| 仅在诊断重放中改变的 alpha 采样 | 叶片胜出像素 | 通过alpha的片元/5216 | 输入平均alpha（256桶量化估计） |
| --- | ---: | ---: | ---: |
| 当前 mean mip + hash | 879 | 1550 | .29847 |
| alpha mip bias -1 | 1039 | 1956 | .37414 |
| alpha mip bias -2 | 1252 | 2606 | .50043 |
| alpha最粗限制mip8 | 1658 | 4192 | .80282 |
| alpha最粗限制mip6 | 1738 | 4607 | .88389 |
| alpha最粗限制mip4 | 1751 | 4648 | .89083 |
| alpha只采mip0 | 1751 | 4652 | .89186 |
| 不做alpha丢弃，仅作几何上界对照 | 1836 | 5216 | .29847 |

最终版本oracle再次运行hash/cap-6/lod0，逐项复现879/1738/1751、片元总量5216和通过数1550/4607/4652。当前hash接受率.29716接近输入alpha .29847；数值内核在服从其偏低输入，不能继续仅用uniform alpha oracle宣称最终覆盖正确。

实际片元的原始各向同性UV footprint主要落在mip11～13；独立源三角形投影估算亦如此，暂未发现导数/UV接线异常。另用原glTF的1,060,032个叶片三角形、固定官方alpha PNG，每三角形4个内部重心样本、按远景投影面积加权，共4,240,128个样本，无遮挡的LOD0平均alpha估计.91761；alpha≥.99的面积比例.91171，而整张atlas平均alpha仅.25076。它是有限求积，不冒称精确积分；与主视图GPU的LOD0 .89186互相支持：本资产的实际几何支持域大多已落在叶片不透明内部，粗atlas mip把该支持域外透明区混入，随后hash进一步降低已被几何裁剪的叶片覆盖。剩余子像素几何误差仍存在，但把当前残差直接全归于几何表示/TAA缺少证据。

最终颜色对照保持当前FSR/70%/jitter：临时只把主可见性alpha改采mip0，树冠明显恢复；单独清零Seed边界.1标记没有相同恢复。均等待至少96个成功帧后截图。这是局部诊断，没有同时改变VSM/Query，不能作为完整产品发布或动画稳定性资格；也未完整排除FSR其它历史处理误差。截图的独立jitter相位不同，不以截图阈值像素数当时间积分覆盖率。

来源补核：[Wyman/McGuire论文§3](https://research.nvidia.com/sites/default/files/pubs/2017-02_Hashed-Alpha-Testing/Wyman2017Hashed.pdf)明确描述alpha采finest LOD和限制最大LOD两种办法，并警告纹理cache与时域稳定性代价。当前cap6结果只使**显式、按资产设定的alpha最大LOD**成为下一修复候选；未将其冒称原hash算法自带功能，也没有偷偷把所有植被改成LOD0/opaque。正式落地需明确profile、主视图/Surface/VSM/Query一致采样、近景轮廓/运动/多距离和成本，不能凭单个远景数字宣布修复。没有重新cook或更改生产采样、FSR与release。

本地原始产物：`main-view-alpha-diagnosis.json`、`main-view-alpha-lod-cap-probes.json`、`main-view-final-oracle-rerun.json`、`source-leaf-alpha-domain.json`；可视对照`main-view-alpha-comparison.png`、`main-view-final-comparison.png`。本轮只新增诊断与此记录，运行JS语法检查和以上真实GPU重放；没有因诊断代码重新跑整引擎build/test或宣称正式性能通过。

### 同日追加授权：alpha 最大 LOD 正式接入

用户明确要求“把这个修复正式接进去”后，按[专项设计§11](../design/eengine-foliage-coverage-2026-11.md#foliage-alpha-lod-design)完成材质→MaterialProduct→native Surface/coverage/GI绑定→主视图/VSM/point query一致约束。`alpha_hash_max_lod`默认32，Island Tree为6；maxLod比较与绑定memo、GI不可变快照、value revision/VSM damage一起更新。它是普通publication输入，不触发模型/场景结构重建，不增加生产pass/submit/纹理。对齐R8由sampler lodMaxClamp处理，padded逻辑域filter显式clamp，整数/小数上限、地址及原过滤阶段均保留；RGB/VT导数、hash对象导数/CDF、FSR没有改动。来源为论文§3的概念参考，本地集成见既有[来源映射](../porting/renderer.md#foliage-hash-20261111)。固定发表版PDF SHA256 `a4cdf63c9d4d52102507fe08eefbdf6f2ceb1d7c513217b8729097d76fc39cdf`。

**发布**：新release `77543f661903bacf871cfb92968466f79a5358324720029ad6e43631bd39e75e`；叶片Image仍为`937bd29c97572a69080c5caaf924f9c12bc4df1e9995a4c429b5dcab3667ede5`，几何/纹理内容未重新编码。实际仅重打包并发布材质元数据；首次及随后`cook:vt`均`nativeCookInvocations=0`，随后1秒左右返回`reused=true`。底层工具与首次source/合成入口均写maxLod6，旧未声明profile仍按32解释。示例report显示alphaMaxLod6；不再只靠临时替换shader。

**真实GPU/画面**：

- 1280×800/896×560、同一远景、SSE.5/HZB，关闭jitter，使用正式材质参数在32/6间切换并通过普通publication提交。私有诊断重放只加统计、不改变alpha函数：上限32为879叶片像素、5216候选/1550通过、平均alpha .29847；上限6为1738像素、5192候选/4588通过、平均alpha .88388。胜出叶片像素增加97.72%；片元候选量受更新后真实HZB影响，不能把两组候选差异当hash工作量净变化。
- 独立采样GPU oracle共2160 cases：padded logical7×5、clamp/repeat/mirror九组合、nearest/bilinear/trilinear、footprint LOD0/.37/1.21/3、上限0/.75/1.25/2，CPU texel参考最大误差`7.90428e-8`；对齐8×8常量mip信号验证硬件sampler clamp，最大误差`.000853466`，在预先声明UNORM硬件过滤容差1/255内。未放宽旧手动过滤2e-5容差。
- 主coverage最终绑定实际sampler是repeat/linear/anisotropy1/lodMaxClamp6；它由VSM与主可见性共用，不只改主视图。既有Query/GI生产callback在独立GPU投影4096UV×4footprints运行，cap6得到粗域平均alpha .250843（原全链tail约.25490），RGB归一化保持同次VT样本分母且有限非负；point query仍用LOD0。未重复未受影响的完整Query遍历oracle，不称森林GI收敛资格。
- 开启原FSR/jitter，近景[2,3,2]与远景均保存真实最终画面。48步慢移、停96帧、强制VSM重建后再128帧，dirty/selected/pending都0，device uncaptured error/device loss均0。未改history参数。静止远景两个截图间至少32成功帧，ROI[550,320,170,120]变化>4RGB8比例7.583%、MAE1.110；附加rAF帧未固定，不能与旧10.2%宣布严格时域改善，仍有子像素/随机覆盖噪声，不宣称无闪烁或任意距离不稀疏。
- 显式release：记账639,570,799→0B、创建3409/销毁3409；重载同release和cap6成功。未强制device loss，旧owner恢复语义未扩展。

**粗成本**：GPU command每组24成功帧，先等待96帧及8warmup，固定FSR/jitter/VSM/HZB/70%；先32后6，非ABBA、仅当前设备/场景，不作正式性能claim。远景P50/P95 `4.9152/5.832704 → 5.57056/6.094848 ms`；近景 `6.750208/7.667712 → 7.012352/7.733248 ms`。更多叶片/阴影片元是修复必要ADD，不宣称净提速；没有新增全屏产品或显存链。此次测量通过诊断宿主串行手动驱动成功帧并等待completion，页面rAF可能额外提交；截图FPS为0的面板值不能作为运行性能结论。

**集中检查**：最终engine typecheck、fresh build:test、examples typecheck:vt/build:vt通过；foliage-coverage/native-material-scene两文件18/18通过，覆盖材质产品往返/非法LOD、6/8共program且RGB sampler独立、abort/retry/旧GI snapshot/资源退休。`git diff --check`通过。新增采样oracle和真实树GPU作业如上；未跑整Renderer全套/跨GPU/正式ABBA。

**失败保留与分类**：新增产品往返fixture最初用全常量图，Standard lowering已折叠纹理，缺少hashed认证源；改用有真实alpha payload locator的非恒定fixture，不降低生产guard。新增binding测试首次uv0漏surface coordinateDomain/误用geometry域，按实际输入合同修正。小数上限+.nearest的padded oracle发现round-before-clamp再转i32导致选错mip，修为先clamp后round，并重跑全部受影响oracle。额外点名运行`native-material-bindings.test.mjs`在加载时引用已退休`createNativeDiffuseBindings`失败；未恢复退休API或改无关测试，此文件不记通过。开发Vite在fresh build:test清空输出时重启失败，之后顺序重启独立验证server；原用户5173仍可HTTP200。浏览器中首次等待rAF成功帧超时并非GPU错误，改为显式驱动同一renderer的实际scene/camera，所有有效GPU结果来自成功提交；没有忽略失败后冒称原等待通过。

本地证据为`alpha-lod-production-comparison.json`、`alpha-lod-sampling-oracle.json`、`alpha-lod-{far,near}-{32,6}-cost.json`、`alpha-lod-published-samplers.json`、`alpha-lod-color-query-sampling.json`、`alpha-lod-motion-shadow.json`、`alpha-lod-lifecycle.json`、`alpha-lod-static-analysis.json`；对照图`alpha-lod-final-comparison.png`及near/far/motion PNG。功能修复与本次集成已完成，不将未运行的正式质量/性能矩阵写为通过，不自动进入impostor/voxel模块。

<a id="foliage-temporal-noise-20261111"></a>
## 2026-11-11 · 远景叶片闪烁与噪点四项接入

用户明确授权四项接入并验证，要求不损失叶片密度。已完成[最终profile §12.5](../design/eengine-foliage-coverage-2026-11.md#foliage-temporal-noise-design)：hashed边缘输入修正、16相位时间分层、EA FAST数据采样、限定植被cluster覆盖历史/FSR裁剪保护。时间分层和FAST为可选采样器；**默认stratified + historyProtection=true**，FAST保留可选，未将两种随机阈值混合。新增示例面板与URL设置，普通RendererConfig可选择。没有cook，release仍为`77543f661903bacf871cfb92968466f79a5358324720029ad6e43631bd39e75e`，alphaMaxLod6、mean-alpha、premultiplied颜色和全部几何保持原产品。

**实际闭包**：initial与numeric native publication都携带hashed flag；Surface response→Seed分类→最终mask→FSR coverage producer→深度门控扩散→Accumulate新specialization实际消费。每View新增optional rgba16f覆盖历史对，prepare/commit/abort/resize/cut/device epoch与原FSR一起回滚和退休；没有hashed消费者或关闭保护时不分配、不运行新pass，普通Accumulate没有新binding/sample。主visibility从同View FSR成功提交时钟取phase，现有raster uniform提供phase/enabled；无temporal/jitter时稳定basic，VSM与Query不动画。FAST数据已固定BSD来源、全部PNG hash和最终binary hash，GraphicsContext是唯一GPU owner；测试build与Vite资产闭包均包含。来源资格见[追加账本](../porting/renderer.md#foliage-temporal-noise-adoption-20261111)，本地历史算法不冒称完整TSR移植。

### 同条件画面与覆盖

对照基线为已提交`6a19f64e133012b4c61e816a74239c8b3c652340`，另外提取其engine源到`.local/island-tree/noise-baseline-workspace/`只读运行，加载同一资产release。主视角`[-17.29729724,5.62569278,-19.90987608]`、target `[0,2.45,0]`、FOV60；输出1280×800，70%内部896×560，SSE.5/HZB/VSM/完整光照，fixed exposure3.2。两边先192成功帧收敛，再各128连续成功帧。暂停示例的常规rAF render，仅用显式step驱动成功帧；每帧呈现前从canvas GPU copy取得ROI `[550,320,170,120]`，诊断copy独立submit，不进入生产。128帧覆盖完整噪声和jitter周期。RGB8平均作为亮度代理，不冒充线性HDR方差；以下是有限场景结果。

| 静止ROI指标 | 基线70% | 最终默认70% | 改善 |
| --- | --- | --- | --- |
| 每像素时间标准差的ROI均值 | .870327 | .633678 | 27.19%下降 |
| 时间标准差P95 | 3.656382 | 2.580421 | 29.43%下降 |
| 相邻帧RGB绝对差均值 | .463939 | .332396 | 28.35%下降 |
| 相邻帧任一RGB通道差>4的像素比例 | 1.96499% | .889455% | 54.73%下降 |
| 固定树冠子区时间标准差均值 | 1.342335 | .968590 | 27.84%下降 |

**密度独立检查**读取实际生产Seed四字identity的叶片材质slot6 winner（不是以图变黑计算密度），32成功帧：基线均值1739.5625、min1699/max1770；最终时间分层1738.5、min1701/max1765，均值变化-0.0611%；FAST1740.71875、min1694/max1777。时间分层未使用降低alpha或丢geometry换稳定性。最终ROI平均亮度150.479 vs150.908，约-0.28%，不是明显加黑树冠的方案。此前无jitter1738与当前多帧均值接近但测试定义不同，不混算。

**原生100%**同输出/相机/128成功帧：标准差均值.685726→.545681（-20.42%），帧差.621755→.502178（-19.23%），差>4比例2.96167%→1.62761%（-45.04%）。原生与70%的绝对指标不互相比优劣，各自只比较相同分辨率基线。

**拆分与选择**：时间分层但关闭coverage history时标准差.653904，最终.633678额外降低约3.09%，额外帧差收益较小；第四项在此资产不是主要收益，不能把全部27%归给它。FAST最终完整接线后标准差.675129、帧差.334262、差>4比例.900957%，较基线改善但不及默认时间分层。保留显式可选FAST，不宣称“换蓝噪声保证更好”。早期FAST历史/栅格接线版本曾有1.021916标准差；不把早期图与最终版本混比。

**运动/停下**：48步camera每步x+.025/z+.012，随后固定64成功帧，两版同路径。与最后16帧均值的RGB MAE，每8帧分块：基线 `[3.527,2.450,1.841,1.410,1.136,.917,.794,.796]`；最终 `[3.490,2.609,1.969,1.441,1.048,.738,.543,.551]`。停下最初几块并非全部更好，后段残差较低；没有证明任意运动下无拖影或全部动作改善。实际近景[2,3,2]保留叶片轮廓/细节，近/远及motion end/settled截图已保存；没有通过调暗、全局模糊、降低alpha/cutoff伪造成功。树冠仍有颗粒残差，不声明完全消除噪声。

### GPU语义、生命周期与成本

- `foliage-temporal-gpu.mjs`：真实Godot输出后的时间分层，4096独立rotation×16phase，alpha0/1精确；各alpha覆盖误差不超过数学1/16，最大.0375；phase16重复精确。FAST65,536次真实lookup与独立原字节索引零误差，前/后两层alpha.5接受率.500366/.499817，joint=.251404（未共用一个屏幕阈值）。
- 新production覆盖/扩散kernels，16²独立checkerboard输入：EMA=.4375/.5625；partial confidence到达consumer；无foliage、hard-invalid、opaque foreground receiver、快速motion、depth突变和shading-change均输出零relaxation。非线性profile仍需更广资产验证，不据此声明完整植被运动资格。
- 生产response读回：该帧1713个hashed winner被区间编码正确标识，reactive非零0；R8 .5在该设备量化127，诊断初次错误按128精确比较得到0，改为与production相同区间识别后通过。生产从开始即使用区间，不是GPU修复。
- 原FSR普通specialization：`fsr3-accumulate-products`真实24组HDR/RGB/lock/RCAS、partial extent、jitter和多比例与冻结原数学零误差通过；`native-temporal-identity`真实GPU完整四字身份通过。没有放宽比较容差。
- VSM静止每隔16成功帧读回4组，dirty/selected/pending均0；主视图phase没有触发缓存阴影逐帧重画。未改VSM/Query hash，未重复不受影响的完整多层Query遍历。
- 真实FAST Renderer设备destroy→`recoverAfterDeviceLoss`→deviceEpoch2：512KiB noise重建、配置fast/true保持、FSR新历史正常提交；旧accounting最终0。随后完整卸载/Renderer销毁，648,219,363 B→0，798 created/destroyed相等；不是只mock device-loss。
- 新鲜`build:test`、engine typecheck、示例typecheck:vt/build:vt通过；新profile/数据认证、FSR历史事务、native publication合计21项通过，另与hash相关的mean-alpha/VSM union/maxLod三项通过。没有运行整仓全套或跨GPU正式性能验收。
- 短时GPU command计时为诊断首pass到末pass，用相同camera/能力，24样本；远景两次基线P50/P95为5.767/6.095与5.112/6.029ms，默认两次4.588/5.308与5.308/5.767ms。采样跨较长开发时间，存在频率/热状态差异，不称正式ABBA或净提速。近景基线6.291/6.619ms，最终6.619/6.881ms（P50约+.328ms）；加入两个pass及恢复更多有效FSR分支是有界画质成本。历史16P=7.65625MiB、transient逻辑2P≈.957MiB；FAST可选另512KiB，原resident alpha显存保持。

结果文件位于`.local/island-tree/`：`noise-final-summary.json`及其源frame JSON、`noise-{baseline,final,fast}-coverage.json`、`noise-kernels-gpu-final.json`、`noise-{fsr3-products,native-identity}-gpu.json`、`noise-shadow-stability.json`、`noise-device-loss.json`、`noise-lifecycle.json`。截图是画面证据，数值/phase语义由上述输入输出检查支撑。

**保留原失败及修正**：初次Canvas2D跨异步读取GPU canvas得到透明0，不计入结果；一次工具重新打开浏览器后viewport变929×861，采到的错误ROI不作比较，改1280×800重采。native resize重配canvas移除了诊断COPY_SRC，首轮native读回无效并有validation warning，保留`noise-final-native-frames-invalid-copy-usage.json`，修正诊断配置后原生两版重采，生产没有新增COPY_SRC。旧FSR GPU oracle遗漏显式prepare，失败保留`noise-fsr3-products-gpu-initial-failure.json`，补正确宿主prepare后通过。初次native scope选号重复已有296，初始化被明确拒绝，改唯一297/298后新宿主通过；native scene mock补完整新配置，不加生产兼容fallback。完整旧coverage CPU套件曾长时间等待并中止，最后只重跑与本轮直接相关的三项，不声称全套通过。

收口：已实现四项并取得本树同条件明显改善与密度不退化证据。残余极远景、森林高overdraw、风/蒙皮、多GPU/多资产、快速运动定量ghosting参考和完整线性HDR频谱/高采样真值尚无正式资格；不自动启动下一几何表示模块。
