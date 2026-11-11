---
id: design/eengine-foliage-coverage-2026-11
state: current
verifies:
  files:
    - examples/modules/virtual-texture/main.ts
    - examples/modules/virtual-texture/cook-assets.mjs
    - examples/modules/virtual-texture/prepare-tree.mjs
    - engine/tools/replace-foliage-image.mjs
    - engine/src/material/AlphaHash.ts
    - engine/src/shaders/alpha_hash.ts
    - engine/src/shaders/image_texture_sampling.ts
    - engine/tools/offline-alpha-coverage.mjs
    - engine/tools/texture-codec/AlphaCoverage.cpp
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/codec/ImageTextureCook.ts
    - engine/src/material/CanonicalMaterial.ts
    - engine/src/material/StandardMaterial.ts
    - engine/src/assets/MaterialProduct.ts
    - engine/src/material/StandardAppearanceGraph.ts
    - engine/src/assets/PcMaterialTextures.ts
    - engine/tools/offline-image-canonical.mjs
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/gpu/GpuTextureRefAbi.ts
    - engine/src/gpu/GpuNativeMaterialScene.ts
    - engine/src/gpu/GpuVsmGeometryAbi.ts
    - engine/src/gpu/TextureResidency.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/shaders/native_packet_visibility.ts
    - engine/src/shaders/native_transparency.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/shaders/vsm_prepared_raster.ts
    - engine/src/shaders/native_temporal_seed.ts
    - engine/src/render/TemporalJitterController.ts
    - engine/src/render/passes/fsr3/Fsr3PrepareReactivityPass.ts
    - engine/src/render/passes/fsr3/Fsr3LumaInstabilityPass.ts
    - engine/src/render/passes/fsr3/Fsr3AccumulateShader.ts
    - engine/src/render/passes/fsr3/Fsr3UpscalerRuntime.ts
    - engine/src/render/passes/fsr3/Fsr3FoliagePass.ts
    - engine/src/render/foliage
    - engine/src/render/assets/foliage
    - engine/src/shaders/foliage_sampling.ts
    - engine/src/shaders/lighting_brdf.ts
    - engine/src/render/rayquery/WorldRayMaterial.ts
    - engine/src/shaders/world_ray_inline.ts
---

# 植被覆盖、近景成本与远景保持研究

2026-11-11。用户随后提供源模型并授权实施，当前此树已按§10切换为显式 MASK 分类下的 hashed coverage、平均 alpha 与 premultiplied 颜色；固定阈值方案保留给普通 MASK，以下研究诊断中的“当前 BLEND”描述切换前状态。本文补充叶片 profile，不替代 [Native Shading 母稿](../architecture/native-shading.md)、[Transparency 设计](transparency-environment-final-design.md)及 [Geometry 设计](eengine-virtual-geometry-reconstruction-2026-11.md)。实施入口与实际结果只记录在 [Transparency 执行记录](../implementation/transparency-environment-execution-plan.md#foliage-research-20261111)，来源映射见 [账本](../porting/renderer.md#foliage-research-20261111)。

## 1. 决策建议

针对以 alpha 描述轮廓的这类常见叶片，优先制作**显式 Cutout / MASK + 双面薄叶透光 + 覆盖保持 mip + 面积保持几何 LOD + 现有 FSR3**的游戏植被资产。复用既有 native coverage / Visibility / Surface / VSM / Temporal 链，不增加另一套 foliage Renderer，也不先优化通用 OIT 来承担本来可以裁剪的整棵树。

这是对资产用途的重新制作，**不是任意 BLEND 的等价化简**。先核查官方叶片 alpha、源材质和近景轮廓；若 alpha 确实表达需要保留的连续可见透射，则该材质仍用 BLEND，不能强改。上一轮连续 BLEND 的实现和验证仍有效。树叶透光由着色项表达，不用降低覆盖 alpha 模拟；枝干保持原来的不透明语义。模型名、alpha 直方图或文件扩展名均不足以自动更改 glTF 语义。

固定 cutoff 只是这套方案的一个环节。远景必须同时对照原始叶级几何的高采样参考，检查纹理、几何、时间三个覆盖环节；不能以树冠变黑、加大叶片或单帧看起来更密作为通过证据。

## 2. 本地实现事实与上轮诊断修正

| 环节 | 当前源码事实 | 影响 |
| --- | --- | --- |
| 材质分类 | `materialCoverageMode` 按明确模式区分 opaque / masked / transparent；运行示例的叶片报告 mode=2 | 没有把叶片送入 MASK，不是引擎不存在 alpha test |
| BLEND 光栅 | `NativeTransparency.encode` 执行 insert / shade / temporal；四近层加 weighted tail，alpha 只在等于零时 discard | 三轮顶点/片元、插层原子、VT 反馈、混合与着色；四层不限制总片元工作 |
| BLEND 几何 | `ViewGeometryExecution.begin` 对透明分支设 `sse: 0, previousHzb: null`；其 proof 也忽略 SSE；`GpuModelResidency` 使用 transparent activation | 当前叶片主视图走叶级几何，不享受通常的 SSE 简化和 previous-HZB；不能把远景稀疏直接归因于这里的 LOD 删除 |
| 叶片投影 | `vsm_geometry` 和 `shadow_meshlet_bounds` 排除 Transparent | 原图已有树影不证明透明叶片参与投影；MASK 后这部分工作会新增 |
| MASK 光栅 | `nativeMaterialCoverageProgram` 独立降低 alpha 依赖；主可见性与 VSM 使用 `alpha < cutoff` discard | 可复用廉价 alpha 程序，不能把 normal / ORM / lighting 接入覆盖测试 |
| alpha 资源 | `materialExactAlphaLeaves` 只为 MASK 要求 exact-r；现有 cooked 叶片是虚拟 BC7 RGBA；`TextureResidency` 拒绝非 resident exact alpha | 仅在页面修改 mode 不构成完整产品，必须从规范源重新生成 coverage 产品 |
| mip | `offline-image-canonical` 用已有固定 Basis resampler 生成完整链；未拟合 cutoff coverage；`alphaScales` 有传输/应用能力，不等于已计算覆盖保持 | 无损保存 alpha 字节和保持阈值之后的面积是两件事 |
| 透光 | Standard graph 已输出 `translucencyColor/Weight`，`lighting_brdf` 已有薄叶背面漫透射 | 复用现有能力；默认 weight=0 不能证明具体资产已正确赋值；该近似不冒称 UE 完整 Two Sided Foliage 模型 |
| 时域 | 默认 renderScale=0.7；opaque temporal seed 已携带 alpha-mask 标记和真实 winner motion；BLEND 使用最近透明接收器 | MASK 应进入原有 depth/motion/identity，去掉这棵树专用的透明 receiver 工作，保留 FSR3 内核 |

上一轮“调整 SSE 后画面变化说明透明叶片被几何 LOD 删掉”的推断撤回。截图差异未控制资源收敛与时域状态，且源码明确透明遍历忽略 SSE。MASK 切换后才需要重点验证简化链的树冠面积保持。

上一轮近景一次抓帧的 GPU command 约 76.5 ms，三轮透明约 61.5 ms；它来自补页中的诊断单帧，不是稳定态 P50/P95，也不能推导改完必到多少 FPS。远景曾报告 missing=0、目标与实际 mip 一致，只能排除当时的持续缺页，不能排除 mip 内容、BC alpha、光栅小三角形或时域重建误差。本轮未重跑 GPU，未认定这些候选中的某一项已经是远景唯一根因。

## 3. 成熟引擎与算法证据

### 3.1 常规树叶是覆盖问题，透光是着色问题

- [Godot 4.5 官方材质说明](https://docs.godotengine.org/en/4.5/tutorials/3d/standard_material_3d.html)明确建议 foliage / fences 使用 Alpha Scissor，区分 Alpha Hash、Alpha Blend 与 Depth Pre-Pass；重叠的 blended 材质代价高。其功能限制仅描述 Godot，不能照抄为 EEngine 限制。
- 固定 [Unity Graphics `0efc28ea742b1966b9dd9cc4489e58b986a13faf`](https://github.com/Unity-Technologies/Graphics/tree/0efc28ea742b1966b9dd9cc4489e58b986a13faf) 的 URP `SpeedTree8.shader` 使用 AlphaTest 队列、TransparentCutout、双面配置、AlphaToMask；`SpeedTree8Passes.hlsl::SpeedTree8Frag` 在 PBR 前做 `AlphaDiscard`，Depth/Shadow 分支也处理轮廓。这里观察的是固定源码，不声称它是全部 Unity 版本的统一默认。
- [UE Two Sided Foliage](https://dev.epicgames.com/documentation/en-us/unreal-engine/shading-models-in-unreal-engine#twosidedfoliage)将薄叶光线透过与 subsurface color 联系起来；它不等于让背景通过叶肉做普通 alpha blend。[NVIDIA SpeedTree 章节](https://developer.nvidia.com/gpugems/gpugems3/part-i-geometry/chapter-4-next-generation-speedtree-rendering)也分开讨论双面叶片光照、轮廓裁剪与 MSAA alpha-to-coverage。

因此不需要在 leaf fragment 内保留所有前后层的完整 PBR：在 coverage/depth 阶段决定表面存在性，最终 winner 才进入本项目的 native Surface。alpha test 仍有 overdraw 和纹理读取，不能声称被裁掉的片元免费。

### 3.2 两种不同的远景丢失必须分别处理

**纹理覆盖**：[Unity 6000.0 `mipMapsPreserveCoverage`](https://docs.unity.com/en-us/engine/6000.0/script-reference/unityeditor/textureimporter/mipmapspreservecoverage)对 mip alpha 重缩放以保留 alpha test 覆盖。[NVTT 固定源码](https://github.com/castano/nvidia-texture-tools/blob/aeddd65f81d36d8cb7b169b469ef25156666077e/src/nvimage/FloatImage.cpp)提供可移植内核 `alphaTestCoverage/scaleAlphaToCoverage`，不需要依赖整个纹理编码框架。

**几何覆盖**：[UE 5.6 Nanite Preserve Area](https://dev.epicgames.com/documentation/en-us/unreal-engine/nanite-virtualized-geometry-in-unreal-engine?application_version=5.6)针对简化后树冠变薄，向存活边界再分配面积；同时提示 masked card 的像素成本。[meshoptimizer 作者对 foliage 的分析](https://zeux.io/2026/09/30/billions-of-triangles-redux/)说明了“每片叶子缩成三角形后只能继续删叶”的根本问题，以及边界面积扩张的适用边界。

EEngine **已固定复用** meshoptimizer `9e1f07b159d3cb777f1c67ed31fc11fd117986f4` 的 `clusterlod.h::boundaryArea/dilateBorders/clodBuild`，当前 `GeometryCooker::CookDomain` 对 TwoSided 启用 `simplify_dilate_borders`，并把膨胀位移计入误差。不能把这一项重新包装为本轮新增算法，也不能从源码开关推断现有 release 采用了当前 recipe。需查实际 cook 身份与产物。

[当前 Epic Nanite Foliage 文档](https://dev.epicgames.com/documentation/en-us/unreal-engine/nanite-foliage)还描述了实验性的 Assemblies / Voxels / Skinning；这说明超密集植被最终需要聚合表示，并不证明将本项目改为体素有现成、低成本的 WebGPU 路线。本轮不启动该大型架构。

## 4. 建议实现闭包

### 4.1 源资产与 coverage 产品

1. 从可核验的官方源取得 leaf alpha 和几何，固定文件 hash 与 material/UV 对应；保留连续原始 alpha，不先二值化。当前 compose receipt 指向的 `D:/eengine-island-tree/official-source/island_tree_01_8k.glb` 在本机不存在；[官方页面](https://polyhaven.com/a/island_tree_01)仍列出独立 Leaves Alpha 与 CC0。实施时从源获取并核对，不把现有 BC7 alpha 反解后称原始无损 alpha。
2. 在 offline material 解析、图编译及 geometry catalog **之前**应用显式叶片制作规则，生成新的 MASK 材质与 cook recipe。当前 `cook-assets.mjs` 只是复用已发布树 release，不能只改其 compose 输出的材质模式冒充重 cook。
3. 选择近景轮廓对应的 cutoff，0.5 只是初始候选，Unity donor 的 0.3333 也不是通用答案。源 alpha/factor、cutoff、地址/过滤方式和算法 revision 一并进入 coverage 产品身份。共享纹理、不同 cutoff/factor 的材质不能错误共用已经校正的链。
4. RGB/normal/ORM 继续走现有 VT；alpha-only native coverage 绑定独立 resident R8，无 VT 查表/写反馈。普通材质图包含真正依赖 RGB 的自定义 alpha 时保留完整依赖，不能把任意图强缩成一次 base alpha sample。
5. 保留原始规范 mip，另生成覆盖校正的**派生产物**，不将“校正后字节精确保存”说成“与原始 alpha 语义不变”。已有 exact-r 的传输/驻留可复用；cutoff 相关 recipe 与派生产物语义必须由冷编译 owner 记录。

### 4.2 覆盖保持 mip 的选定内核

首选移植 NVTT 两个函数的**有效分支**：4×4 子采样估计双线性覆盖；缩放前逐角 clamp；10 次有界二分搜索、0..4 搜索范围、保存最小误差的 scale，最后 scale/clamp alpha。原有 Basis kernel 继续负责规范下采样，不自行替换滤波器。

必须记录以下 Adapt 差异，并与完整 donor 对照，不冒称逐字节相同：

- NVTT 的比较是 `>`，本项目合约为 `>= cutoff`；拟合器明确模拟本地比较，覆盖相等和 cutoff=0/1 端点。alpha factor 为零或有效阈值超域时解析处理，不能除零或制造 NaN。
- donor 对 `(w-1)(h-1)` 内部格子估计，1×N/N×1/1×1 会退化；本地按 sampler 地址模式处理边界，并对退化维度定义有界积分/采样。这是平台/域适配，不能简单跳过最末 mip。
- 从未校正的规范链分别生成各级派生 alpha，避免每级递归重缩放放大误差。RGB 保持原来的 straight-alpha/color-space 规则，不能因调整 alpha 改写颜色空间。
- 在最终 R8 量化后重新量测，独立扫描整数 mip 与小数 LOD、UV 接缝和斜视采样。donor 有限搜索与纹理量化不能保证任意覆盖率都可精确达到；例如常量 1×1 mip 不可能通过固定阈值表示任意分数覆盖。记录残差，不放宽已有断言伪装为保持成功。
- 实施保留完整 donor 搜索后增加 16×16 R8 量化候选精化，仍为 0..4、10 次和 best-error；独立密采样曾发现原 4×4 平台留下 12.5% 残差，故增加精度而非放宽断言。精确 min/max 提前接受/拒绝只跳过数学上确定的格子，不删除采样语义。当前实现仅允许 alphaFactor=1、0<cutoff≤1 的 Standard base-alpha 制作 profile，其余明确拒绝；不宣称已实现任意自定义 alpha 图拟合。
- 不仅比较全 atlas 总面积，还比较多个叶片 UV 区域、整棵树多方向覆盖与空洞；全图 scale 可能保总量却丢小叶、增大大叶。这种局限决定是否需要 §5 的另一 profile。

### 4.3 几何、光照与全部消费者

- 复用当前 G5 cooker 的完整 donor 膨胀算法；保留 old/new boundary area 接受范围、锁边跳过、perimeter、miter 下限、canonical wedge 回写、bounds 更新及本地误差累计。禁止只保留“把顶点往外推”而省略拒绝分支。
- 从真实 source 与新 release 核对叶片双面、镜像变换、UV/normal/tangent、膨胀与 LOD 误差；不以 TwoSided 代理标记证明任意双面模型适合膨胀。先测当前算法，不为研究另写 simplifier。
- MASK 的 Visibility / HZB 只写通过 alpha 的完整像素域；Surface 处理最终 winner，VSM 使用同一 alpha 图、cutoff 和资源 publication，各自用正确视图/光视图梯度。不能先写满卡片深度、再在着色里丢掉背景。
- VSM 叶片投影会增加 dirty-page raster 与 alpha sample；光照变暗需与原始有叶片阴影参考比较，不能以“比旧 BLEND 更黑”判定错误或正确。
- `WorldRayMaterial`、GI/query 若消费新材质，沿其现有 coverage 合约使用相同派生纹理、alpha/factor 与 cutoff；其 footprint 仍由各 owner 决定，不能假装主视图梯度适用于任意射线。
- 材质明确启用现有薄叶透光参数，校验双面法线/切线、正逆光与 HDR 能量。该实现是本地已有漫透射近似，不宣称已经达到 UE 完整材质模型。
- Temporal 使用真实叶片 winner 的深度、identity、previous transform、motion 和 alpha-mask 标记；保留 FSR3 jitter、thin-feature/lock、accumulation 及 disocclusion。依据 [AMD FSR3 输入语义](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-upscaler/)，不把整棵 MASK 树标成满 reactive，避免直接抹掉需要累积的细节。
- 风动画不是本示例已验证能力；后续若启用，必须绑定当前/上一帧变形和保守 bounds，不能只给相机 motion 后宣称动画稳定。

### 4.4 发布、切换与退休

先在候选产品内完成图、R8、PSO、instance flags、G5 与全部消费者绑定，验证后原子激活新 release；稳定边界只有一套叶片 production ownership。禁止 BLEND 插层搭配 MASK 着色、MASK 深度搭配旧 BLEND query，或临时在 renderer 内自动转模式。

abort/retry 保留旧完整 publication；source generation / texture lease / device epoch 由原 owner 检查。cutoff/factor 改动需要重新匹配派生链，准备完成前不能发布新 cutoff 配旧 alpha；正常无关材质编辑不反复 cook。旧资源过最后 fence 才退休，device loss 重建现有单一路径；没有额外 submit 或本帧 GPU→CPU→GPU 控制。

无其他 BLEND consumer 时，FrameProgram 按现有条件取消 OIT layers、三个 blend 附件、透明 receiver 与 resolve 输入；如果场景还有玻璃/粒子，这些全局资源仍存在，只消失这棵树的 work。不能用整帧删除资源量预测混合场景收益。

## 5. 被比较的候选及边界

| 方案 | 选择 | 理由与未覆盖 |
| --- | --- | --- |
| 固定 MASK + coverage mip + 现有面积保持 G5 + FSR3 | 本轮首选方案 | 成熟且复用现有全部消费者；同时删除不必要的 OIT 工作。仍需真实覆盖/时域验证，无法数学保证任意子像素细节不消失 |
| 仅 BLEND→MASK、默认 0.5、普通 mip | 拒绝作为完整解决方案 | 可能减少 OIT，但新增阈值侵蚀；还缺 R8、阴影、LOD 与时域闭包 |
| Hashed alpha | 已研究的候选，未选作默认、未实现 | Godot MIT donor 可移植；能降低阈值导致的远景消失，但增加 hash/导数成本与噪声，不恢复根本没被光栅化的几何 |
| MSAA + alpha-to-coverage | 当前不选 | WebGPU 当前规范要求 sampleCount>1，允许值为1/4；可见性 key 为整数附件，不能把 coverage resolve 当作颜色平均，也不能只开一个布尔值接到现有 single-sample Visibility/compute shading/FSR3 |
| 常驻提高 render scale / 全树强制细 LOD | 仅作定位对照 | 增加所有阶段成本，不能代替覆盖算法；当前透明几何本来就不按 SSE 简化 |
| 压低 cutoff、强负 mip bias、随距离放大 alpha | 不选作常规修复 | 形状、阴影、采样成本和稳定性改变，无来源依据不能当同画质优化 |
| 绕开 exact alpha 改用 BC4 / 缩小 alpha | 当前不选 | 改变本地 coverage 正确性或质量；必须另有误差/画质授权，不能以省内存暗改 |
| 真几何轮廓 / 卡片裁边 | 资产阶段候选 | 可减少透明空区采样；本树已是高三角形资产，要先审计其空区 overdraw，再决定是否值得重制作，不先写新的高风险轮廓三角化算法 |
| 植被体素/新 impostor renderer | 本轮不启动 | 更大距离/森林规模可能需要聚合表示，但不是对当前单树示例做一轮优化的低风险替代 |

Hashed 候选若被实际残差推动采用，优先完整移植 Godot 4.5 `scene_forward_aa_inc.glsl::compute_alpha_hash_threshold`：object-space anchor、导数 footprint、相邻二次幂尺度、两次 3D hash、跨尺度插值和分布校正、阈值 clamp 均保留；不替换成每帧随机 cutoff。审查整数 log 尺度时的零分母和零导数边界，用解析极限定义选择分支。WGSL 用明确的 f32 profile，不静默混用 Godot half 宏配置。

Hash 使用未经 fixed-cutoff coverage 放大的平均 alpha mip，**不能叠加两套覆盖补偿**。先确认 alpha 表示覆盖而非实际透射。主视图、VSM 和 ray/query 的稳定坐标、footprint、时间/阴影更新和实例相关性必须共同设计；当前 ray/query 没有屏幕导数，不能无说明套用主视图 hash。该差异和额外 hot-path 税是当前不立即启用它的具体原因，不是排斥成熟算法复用。

## 6. Cost Card

记 P=内部像素数，F=全部叶片卡片产生且未被前方不透明深度挡掉的片元数，V=最终叶片 winner 数，S=本帧真实 dirty shadow 片元，A=逻辑 alpha texel 数。以下是工作量/逻辑字节模型，不是时间预测。

| 项目 | 删除 / 新增 / 上界 |
| --- | --- |
| 三轮透明 work | 删除本树 insert/shade/temporal 光栅，含每片元最多4次插层 atomicMin、层读取及混合；并不表示 MASK 没有几何与 alpha overdraw |
| native 材质/光照 | 新路径约为 coverage 随 F 增长、完整材质随 V 增长，而非对 F 做 OIT 光照；RGB/normal/ORM 仍保留完整数学与 VT |
| alpha sample | 简单 Standard 图只读独立 R8 及 UV/CXY；硬件三线性可能访问两个 mip，manual/NPOT path 仍有多 texel load。采样无 fragment feedback 原子，保持主/VSM合约 |
| 附件 | 最后一个 BLEND 消失且原先需要 temporal receiver 时，最多去掉64P B逻辑 OIT/receiver资源；没有receiver为44P。1344×622 的64P约51.0 MiB；不包含分配器保留/别名与峰值 |
| R8常驻 | 一张8192²完整链为89,478,485 B≈85.3 MiB；还需现有bank空层、staging、active/pending/retiring与替换峰值。不能承诺MASK净省显存，不能用物理VRAM猜可用预算 |
| VSM/query | 叶片现在可参与投影/覆盖，新增 S 量级alpha/深度工作及必要receiver；不能为了成绩关闭它们或沿用旧无叶阴影作为同质量基线 |
| mip拟合离线 | donor每候选每格子4×4采样、最多10次；追加16×16量化精化最多10次与前后量测，确定全过/全拒格子精确早退；全链总texel规模约4A/3，保留独立误差检查；不放进帧热路径 |
| 几何面积保持 | 复用现有离线内核和G5布局，无新逐帧pass；保存donor边界开销、修正bounds与误差，最坏膨胀和leaf保留需测 |
| MSAA候选 | 4×附件/覆盖、额外resolve/逐sample语义与接线重构，不视为零成本AA |

优化收益必须覆盖新工作：`T_old_OIT - T_new_coverage - T_new_winner_shading - ΔT_shadow/query/geometry/temporal > 0`。以消除旧透明工作占比 g=0/0.5/1 分别核算 `g*T_old_OIT - T_added(g)`，不能把上一轮61.5ms直接当可省时间。理想条件也不赚钱的细节优化不进入 hot path。

ideal：高重叠且V远小于F，最后一个BLEND被移除；expected：仍有alpha overdraw、新叶片阴影与有限纹理缺页；worst：低重叠、几乎全屏alpha测试、其他BLEND保留附件、VSM大量dirty、8K R8峰值高。创建前协商maxTextureDimension2D、array/binding限额及实际resident预算；不满足时明确报告容量，不能暗自降图或丢像素。

## 7. 实施顺序与验证

用户提供源模型后已授权实施本节闭包；检查项是目标，实际完成与未覆盖项以执行记录为准，不能把计划列表冒称通过。

1. **参考与资产审计**：恢复官方源并固定hash；导出近/中/远多方向的source leaf参考、原始alpha直方图/UV区域、depth和coverage。拆分“树冠真的缺样本”与“光照太黑”。核对旧release的recipe，保留原始失败样本。
2. **候选产品与完整consumer闭包**：移植NVTT有效kernel、完成边界/精度适配和独立oracle；生成MASK/R8与当前G5；完成Visibility、Surface、VSM、Query、Temporal和生命周期后统一切换。可在阶段内暂时断链，但不发布半套owner。
3. **画质与容量**：先100%原生与native AA，再同视角70% FSR3；同一camera/jitter序列、相同成熟度、相同光照/阴影能力。比较整数与小数LOD、正逆光、近裁面、远景冠幅、分区coverage、孔洞、边缘闪烁和运动拖影。普通参考也要有叶片阴影，不把旧BLEND缺失的功能当质量目标。
4. **成本归因**：串行真实GPU；覆盖、Surface、VSM、FSR3、VT反馈/上传和总command分别记录，冷移动补页与静止收敛分开；检查0个OIT route才计算完整附件删除。少量targeted检查后集中新鲜build:test与真实接线，不为文档运行全Renderer。
5. **收口条件**：没有原子publication/容量/生命周期错误；所选距离、分辨率和运动范围的coverage残差满足从reference确定的质量要求；若不满足，明确保留失败并评估hash或资产轮廓方案，不把固定MASK方案提前宣称“远景已解决”。正式同条件P50/P95与跨GPU资格仍属于后续集中验收。

小输入覆盖：全0/全1、cutoff等值、factor0、1×1/1×N/NPOT、repeat/mirror/clamp、UV seam、trilinear LOD、原始RGB不变；GPU覆盖包括真实空洞后方winner、主/VSM alpha一致性、镜像双面、G5 cut替换、abort/retry、卸载重载与device loss。参考不能调用同一拟合器反证自己。

## 8. 来源与采用边界

| 固定来源 / 许可 | 具体入口 → 本地映射 | 本轮状态 |
| --- | --- | --- |
| [NVTT aeddd65](https://github.com/castano/nvidia-texture-tools/tree/aeddd65f81d36d8cb7b169b469ef25156666077e)，[MIT](https://github.com/castano/nvidia-texture-tools/blob/aeddd65f81d36d8cb7b169b469ef25156666077e/LICENSE)，FloatImage.cpp文件头另有public-domain标记 | `alphaTestCoverage/scaleAlphaToCoverage` → `AlphaCoverage.cpp` / `offline-alpha-coverage.mjs` → exact-R8派生产物 → 既有native coverage / VSM / query | 已实施受记录适配的内核；CPU独立检查通过，真实生产GPU结果见执行记录；不是完整NVTT框架或逐字节等价移植 |
| [Godot 4.5-stable 876b290](https://github.com/godotengine/godot/tree/876b290332ec6f2e6d173d08162a02aa7e6ca46d)，[MIT](https://github.com/godotengine/godot/blob/876b290332ec6f2e6d173d08162a02aa7e6ca46d/LICENSE.txt) | `scene_forward_aa_inc.glsl::hash_2d/hash_3d/compute_alpha_hash_threshold`、forward_clustered的scissor/hash调用 → 可选native coverage候选；`scene_forward_lights_inc.glsl` → 透光分离的源码参照 | Reference；完整hash步骤已读，未选默认/未移植；不照搬其RD/Vulkan与灯光框架 |
| [Unity Graphics 0efc28e](https://github.com/Unity-Technologies/Graphics/tree/0efc28ea742b1966b9dd9cc4489e58b986a13faf)，[Unity Companion License](https://github.com/Unity-Technologies/Graphics/blob/0efc28ea742b1966b9dd9cc4489e58b986a13faf/LICENSE.md) | URP `SpeedTree8.shader/SpeedTree8Passes.hlsl` → 队列/轮廓/双面/AA/Depth/Shadow工程行为核查 | Reference only；不是本项目可直接搬入的宽松许可donor，不复制其代码 |
| [meshoptimizer 9e1f07b](https://github.com/zeux/meshoptimizer/tree/9e1f07b159d3cb777f1c67ed31fc11fd117986f4)，MIT | `clusterlod.h::boundaryArea/dilateBorders/clodBuild` → 已有GeometryCooker → G5 render cuts / bounds / error消费者 | 本轮重cook复用当前G5内核，没有新增几何算法或更改简化参数 |
| UE5.6文档、当前实验Nanite Foliage文档；NVIDIA 2017论文与SpeedTree章节；AMD FSR3.1.4指南 | 行为与数学Reference → 方案取舍及既有Temporal接口核对 | 文档/论文不等于可复制代码许可，不构成性能/adoption证明；不迁移FSR SDK版本 |

本地集成为显式材质制作规则、recipe身份、资源发布和既有consumer接线。`prepare-tree.mjs`保留连续源alpha与几何字节；产品携带cutoff/factor/address profile，`compileCanonicalMaterial`在缓存命中之前阻止不匹配的模式、cutoff、factor、地址、过滤或自定义图发布。RGB规范链不被coverage拟合改写。现有publication/fence/device epoch仍是唯一资源owner，不新增逐帧GPU读回、feedback控制或额外submit。诊断readback仅由测试显式触发。

## 9. 2026-11-11 远景继续诊断与方案缺口

用户要求继续解释远景稀疏。新发现：**整数mip覆盖校正未解决粗mip三线性过渡和屏幕子像素覆盖**，上一轮不能将整数mip通过视为足够的远景方案。生产GPU的mip12为2×2 `[157,92,141,19]`，mip13为1×1 `[65]`。独立512×512全atlas双线性/三线性repeat采样，cutoff=.5：LOD12覆盖.246689，12.25仅.031448，12.5最大alpha=.434983且覆盖0，13为.254902且覆盖0。这里证明的是实际字节存在确定的全UV拒绝域，不宣称读取了此视角每片元的实际LOD或它是全部稀疏的唯一原因。1×1固定比较只能全过/全拒；提高拟合精度或重复cook不能表示期望.25的分数覆盖。更早小数LOD也可能侵蚀局部分区，全atlas整数保持不等于每片叶保持。

固定远景camera、1280×800输出、ROI`[550,320,170,120]`，无jitter的真实material-id视图辨认叶片slot6颜色`[160,175,186]`：70%/SSE.5有1713个输出像素，原生100%/SSE.5为2363，原生/SSE0为2484；2560×1600/SSE0对应ROI12518像素，除4为3129.5像素当量。70%相对原生少27.5%，SSE.5→0在原生仅增加5.1%；2倍采样的参考仍比原生SSE0多26.0%。这些是单视角无抖动、着色前覆盖诊断，2倍参考尚非收敛真值，也没有测FSR多帧覆盖恢复率。它们支持低分辨率/阈值采样为重要因素，不能把剩余问题简单归为FSR模糊、光照变黑或LOD删叶。

原源三角形按当前camera/FOV60投影，所有叶片三角形面积<1内部像素；质心处各向同性UV导数估计，在896×560下投影面积加权约50.96%落LOD11、36.87%落12、11.80%落13（13含更粗clamp）。`NativeMaterialBindings`确实为exact alpha使用anisotropy=1，`GpuTextureRefAbi`全链以原梯度textureSampleGrad采样；当前没有FSR所建议的view texture mip bias。该CPU估计未考虑遮挡、G5实际cut和硬件quad导数，不是GPU实选LOD直方图；但说明粗mip缺陷在这个距离具有现实触发条件。三角形数量不等于叶片数，不能据此声称全部完整叶片都小于一个像素。

成熟方案针对不同损失：

- [NVIDIA Hashed Alpha Testing](https://research.nvidia.com/labs/rtr/publication/wyman2017hashed/)明确研究商业游戏中距离缩小导致alpha geometry消失，使用稳定hash阈值代替固定阈值，保留统计覆盖并引入噪声。若选择此profile，应使用**未做fixed-cutoff放大的平均alpha mip**，保完整Godot候选步骤和全部consumer；不能在现有校正链上直接叠hash，也不能恢复没有产生任何fragment的几何。
- [Unity树LOD说明](https://docs.unity.com/en-us/engine/6000.5/manual/creating-environments/script-terrain/terrain-trees/terrain-tree-lod)描述树模型与billboard过渡；[Epic植被指南](https://dev.epicgames.com/documentation/unreal-engine/working-with-naniteenabled-content?lang=en-US)明确承认树冠随距离变薄并使用Preserve Area，且推荐Nanite场景采用几何叶片。现有G5面积膨胀只解决其中一环，不等于已有billboard/impostor/树冠聚合产品。
- [Epic Nanite Foliage](https://dev.epicgames.com/documentation/en-us/unreal-engine/nanite-foliage)的实验性voxels属于进一步聚合表示，不是现成的本地能力或本轮实施决定。
- [AMD mip bias说明](https://gpuopen.com/manuals/fsr_sdk/techniques/super-resolution-upscaler/#mipmap-biasing)建议`log2(render/display)-1`并针对高频内容调整；.7对应约-1.515。这是必须评估的集成缺口，不能不测成本/闪烁就全局套给alpha、阴影和query，也不是固定MASK分数覆盖的根本解法。先保证depth/motion/jitter/history输入，再评估积累能力；不对整棵MASK树写满reactive。

建议的下一验证边界是捕获实际coverage LOD/拒绝分布与FSR输入，对照所选GPU/API约束评估完整coverage profile；短中距优先比较受记录的hash/采样方案，真正远景再由树冠聚合表示承担。不要以降低cutoff、clamp最后mip或常驻全树最细LOD伪装同画质修复。本轮仅分析，未修改shader、产品或默认分辨率；失败的诊断组合和实际结果归执行记录。

<a id="foliage-hash-design"></a>
## 10. Hashed Alpha Testing 设计（已授权实施）

2026-11-11，先按用户要求只设计，随后用户明确授权“按照这个设计文档给我完成”。本节定义替代此树固定阈值覆盖的 profile；现已完成实现、定向 cook 和示例发布。§1/§4保留 fixed-cutoff 方案的推导，当前树使用本节的 hashed profile。实际验证、成本及仍存画质限制只记录于[执行增补](../implementation/transparency-environment-execution-plan.md#foliage-hash-20261111)。范围为静态/刚体植被，保持现有G5、VT、薄叶透光、native winner shading和FSR3；不启动MSAA/A2C、OIT、impostor/voxel或风动画系统。

### 10.1 示例核对与固定来源

[用户贴的论坛](https://discourse.threejs.org/t/hashed-alpha-testing/86294)作者Usnul描述的是其Shade引擎采用[Wyman/McGuire 2017](https://research.nvidia.com/sites/default/files/pubs/2017-02_Hashed-Alpha-Testing/Wyman2017Hashed.pdf)算法的结果；帖中three.js普通alpha masking是对照，作者明确依赖自己的TAA。它与本提案属于同一算法家族，**没有公开证据证明其全部参数、颜色过滤或TAA与本地相同**，不承诺复制截图即得到相同结果。

选定具名内核donor仍为Godot MIT固定`876b290332ec6f2e6d173d08162a02aa7e6ca46d`，`scene_forward_aa_inc.glsl::{hash_2d,hash_3d,compute_alpha_hash_threshold}`。完整读取的有效阶段为对象锚定、footprint归一化、两相邻二次幂尺度、两次3D hash、尺度插值、CDF分布校正、最终阈值clamp。`three.js` MIT固定`011d3c8d632cbe7c61f094f8daf35af4761521ae`的`src/nodes/functions/material/getAlphaHashThreshold.js`及`NodeMaterial.js`作交叉核对：同一核心，hashScale=.05是其源码注明的经验值，不能当论文常数。Godot阈值下限1e-5与three.js的1e-6不同；本提案采用Godot的f32/1e-5 profile并显式记录精度适配。论文§5.5近景fade和premultiplied颜色建议另列以下选择；不称移植论文全部可选扩展或Shade renderer。

### 10.2 材质、资源与制作合同

保留`transparency_mode=AlphaTested`，在材质/产品/Canonical中显式区分`threshold`与`hashed` coverage method。普通MASK继续当前阈值语义；此树仅选择hashed，其hashScale为数字材质参数，不作为新材质实例各自PSO。program/execution bin按方法/依赖资源specialize，opaque/普通MASK无hash热路径税。原alphaCutoff不再作为hashed之后的额外拒绝条件；GUI应明确方法及hashScale，不展示一个实际无效的固定cutoff。

第一profile限定Standard base-alpha、factor=1、linear/trilinear和可核验的完整平均alpha链；自定义alpha图不能冒用该产品认证。支持更复杂图不是本单元隐含承诺。

- **覆盖输入**：从保留的连续原始alpha生成未做fixed-cutoff scale的平均mip链，写入原resident exact-R8。不得使用当前NVTT校正链，也不得从BC7 alpha反解伪称无损源。directory将fixed-cutoff与mean-coverage编码区分为不同认证profile；material method、source/recipe、地址、过滤、颜色编码及producer版本进入身份。hashScale修改无需重做平均mip，但需native参数publication与相应history/VSM invalidation。
- **颜色输入**：选用论文§5.5.2的premultiplied过滤。在线性色域先求`Cpremul = alpha * C`，分别过滤`Cpremul`与`alpha`生成mip；VT同一RGBA采样返回过滤后的`(Cpremul, alphaColor)`，Surface在已有一次采样后还原`C = Cpremul / alphaColor`，alphaColor=0严格返回0。sRGB存储只编码线性premultiplied RGB；alpha保持线性。不能用独立coverage R8的iso LOD去除以RGB各向异性/当前VT实际LOD的颜色，否则footprint不匹配。分母必须来自同一次VT RGBA过滤，颜色alpha为颜色归一化信号，不替代visibility的exact alpha。
- **编码质量**：BC7/AVIF下premultiplied颜色和alpha的相对误差、极低alpha、压缩后alpha=0、缺页时粗mip过渡及亮/暗背景必须专测；不能以除零保护掩盖能量/彩边错误。Surface只改此颜色编码的decode，仍对实际winner执行完整BRDF，不重复执行hash。
- **资产增量**：重建叶片R8和叶片base-color一张图的premultiplied产品；既有normal/ORM及其他八张图、G5/Query几何按不可变hash复用。必须有定向image产品替换/recompose入口，避免再次用全局compiler文件hash迫使九张AVIF重编码。不承诺整轮零编码或几秒完成：叶片颜色编码、完整打包与校验仍有成本。普通产品不因新增编码方法被解释为premultiplied。

完整14级R8逻辑89,478,485 B、现有bank两层178,956,970 B沿用；替换期间active/pending/retiring峰值必须准入，不能靠原子发布名义忽略新旧同时驻留。无需新增alpha history、全屏coverage纹理或每帧上传链。

### 10.3 像素尺度hash与数值profile

整个植被模型共享固定rest/object坐标域；不能逐叶片、逐meshlet重新归零，也不能使用屏幕XY或frameIndex当默认seed。现有resident local position已读取，可直接生成额外对象坐标varying；实际树移动/旋转仍由当前/上一帧transform与motion负责。风/蒙皮的rest-position持久语义尚不在本例中验证。

核心为`keep = alpha >= H(objectPosition, objectFootprint, hashScale)`。主视图footprint来自未discard前的对象坐标`dpdx/dpdy`；VSM来自光视图像素域。H保留完整donor两尺度/CDF步骤，不缩成一次`sin`或每帧随机阈值。独立3D坐标避免模型内重叠卡片使用同一阈值；多实例复用同对象坐标时，增加稳定instance phase，复用现有temporal身份所依赖的scene instance slot+lifetime generation。相位只是噪声输入，不能替代/截断真实资源身份；不含camera、page slot、LOD cluster或每帧序号。三个轴的有界整数phase在离散格之后加入，导数不受phase影响。

例如当前最粗mip的alpha约.255：固定.5测试全部拒绝，理想均匀阈值hash可在大量独立采样上留下约25.5%的候选。它是期望值，不保证任一小区域/单帧恰好25.5%；遮挡、多层相关性、纹理参数化与有限采样会改变实际树冠统计，必须由独立参考验证。FSR只能累积实际产生的样本；稳定hash也不等于每帧产生独立随机样本。

数值适配明确为Local：由已有模型root bounds形成固定origin+二次幂缩放域，候选每hashed geometry/product约16 B元数据；不是新identity owner。将有效对象坐标限制在有界域，最细离散尺度上限2^20，避免f32巨大整数失去格点区分。零导数选择该最细有限格，**不称hash在footprint→0存在解析极限**；正常有效区间保留donor尺度数学。尺度整数端点CDF为`threshold=singleScaleHash`，用明确分支避免计算未选case的0/0；非零插值保留CDF全部三段。所有导数在统一控制流中先计算；不得在varying discard分支后调用隐式导数。hash/f32 sin跨GPU不要求bit-exact，统计覆盖与同设备重复稳定性必须验证。

hashScale候选先对照论文TAA建议的.3/.5及three.js经验.05；它控制噪声尺度，不能用于调树冠不透明度。默认值由有限画质/成本对照后确定，不在未实施时声称.05最优。v1选择完整basic pixel-scaled hash，不叠加论文§5.5.1的可选近景阈值fade；原始alpha近0/1时本已确定通过/拒绝，连续边缘允许出现有待FSR稳定的噪声。若近景边缘不满足质量要求，再评估论文完整fade（含各向异性修正），不能偷偷插入距离cutoff或省略其必要分支。

### 10.4 全部直接消费者与所有权

| owner | 提议变更与必须保留 |
| --- | --- |
| StandardMaterial → MaterialProduct → Canonical/Native publication | 认证method/mean-alpha/premultiplied color，编译独立coverage program与常量；scene/material版本、bindingSet、submit/abort/retire仍归既有owner；本轮不用全局VM |
| `native_packet_visibility` / `native_coverage` | 为hashed专门提供对象坐标与稳定phase，先alpha-only采样/hash/discard，再写现有key/depth；alpha0/1可在导数算完后精确早退；不提前写满卡片深度 |
| Native Surface / NativeMaterialBindings | winner沿原VT全材质/薄透光，增加选定premultiplied颜色decode；coverage hash只执行一次，不能在Surface再生成另一随机mask |
| `vsm_geometry` → `vsm_prepared_raster` | 在原unique-vertex准备中携带object坐标/phase，仍从原三角形平面重建，不能用page-local、clip fan或atlas坐标做锚。光视图导数决定hash尺度；fine/coarse clip各采自身footprint，same helper/asset profile不意味着主/影像素mask逐位相同 |
| `WorldRayMaterial` / `world_ray_inline` | 读取同一mean-alpha产品与method，实际hit已有object_position；明确以下point-query profile，不伪造compute `dpdx`，不从相机pixel借footprint |
| NativeTemporalSeed / FSR3 | 保留真正winner depth/motion/identity和camera jitter；方法/内容切换使旧history失效。核验现有alpha边界reactive=.1、disocclusion/locks能否保留细特征，不写满reactive、不增加另一TAA，也不预设已有FSR3就能复现Shade |

VSM的关键容量变化：当前`vsmAttributeLayout`将全publication属性取union，现有上限7 vec4；新增object属性使完整组合可达8。必须同步layout、prepare、raster、`planVsmGeometryChunks`校验与stride/capacity。每source最多256个vertex，新一vec4为4096 B/source；phase/header若无可用lane另按对齐计入，不能覆盖原flags/source_slot。固定scratch预算下可能降低chunkSize并增加真实chunks/dispatch，不能只记录片元ALU。该union可增加同publication其他casters的stride，不虚称只影响hash叶片。不得漏掉source/incidence或修改原clip/CSR/overflow语义换容量。

**点射线profile的明确选择**：当前WorldRay/GI C/X/Y相同，alpha采样LOD0，根本没有ray cone/differential。本单元保留这一点采样footprint；hashed材质使用同一稳定对象域和instance phase，在上述最细有限格做single-scale 3D hash接受测试，alpha0/1精确一致、边缘alpha按概率接受。它是明确的Local point-query适配，**不是论文像素尺度raster profile，也不声称主视图/阴影/射线在不同footprint逐位相同**。普通threshold材质照旧，hashed不能误走固定cutoff表。源alpha、mean产品、material版本和phase仍一致；ray closest/anyhit的拒绝后继续遍历与完整容量保留。新增ray cone过滤属于以后单独profile，不能为本功能静默给SurfelGI换采样/估计器。必须测低alpha多层的接受率、GI偏差/噪声及额外candidate traversal；若point-query适配未通过，整个hashed profile不能发布，而非只留下主视图demo。

VSM不加入frame随机性；静态相机/材质/光源时不因hash逐帧dirty。alpha/method/scale/phase、几何或光投影变更按原caster版本与damage失效。fixed与hashed两个产品方法可以服务不同材质，但**此树一次publication只能有一套生效profile**；候选准备失败/abort保留旧完整publication，新纹理/程序/Query/VSM都准备好后统一切换，旧资源最后fence退休。卸载重载、slot复用和device epoch重建仍由现有owner执行。

### 10.5 Cost Card：相对当前MASK的增量

记F为主视图待测试卡片片元、S为dirty shadow片元、R为实际ray alpha候选、V为最终winner、Q为本批VSM source数量。模型不把增加叶片可见面积当性能缺陷，也不能借当前丢失工作当同画质低成本目标。

| 项目 | 理想 / 预期 / 最坏与上界 |
| --- | --- |
| hash ALU | 每非0/1覆盖候选两次3D hash；所选sin donor展开共8次sin，加2个vec3长度、log2/exp2/floor、插值/CDF和少量整数phase。按F+S增长，不按V；R的point profile单尺度为4次sin。理论小kernel不等于免费，不能预报本机0.1ms |
| 纹理samples | 覆盖仍一次既有R8过滤采样，不新增noise texture/VT feedback。Surface一次VT RGBA读取本就包含颜色alpha，增加guarded除法/归一化ALU，理想不增加颜色sample数 |
| 插值与VSM scratch | 主视图约多vec3对象坐标+flat phase（4个标量分量）；VSM约4096Q B坐标scratch，另计header对齐、root域元数据和潜在chunk增加；没有新全屏附件/history |
| 实际工作增加 | 恢复的叶片会增加winner材质/阴影、遮挡变化及射线candidate traversal，可能减少后方工作；符号不预定。满屏高overdraw和大量dirty shadow是最坏，而非只测静止远景 |
| pipeline/dispatch | 按unique coverage/program/profile增加有限PSO，非每材质实例；主视图无新pass/dispatch/submit。VSM可能因stride扩大而增chunks，真实量单独记 |
| 常驻/峰值 | R8链和VT容量档沿用，hash域16B/hashed product量级；premultiplied编码不增RGBA通道数。替换期间新旧产品重叠仍需准入，不能宣称净省显存 |

相对当前MASK通常更贵，相对旧三轮OIT保留单层winner架构优势，但本项目具体ms/FPS必须测，不能继承旧近景47→6.3ms当hash结果。论文GTX1080/1080p的历史表格仅证明该技术曾有较小相对增量，不能外推当前Turing/WebGPU或加入更多叶片后的时间。

本提案是**画质修复ADD**，不作为省工作优化推销。成本分别记`T_hash(F+S,R)+ΔT_visible+ΔT_shadow/query+ΔT_VSMchunks+T_colorDecode(V)`，不存在正净提速的前置要求。若后续考虑alpha0/1早退优化，以其命中率g=0/.5/1核算新增branch与节约hash之break-even；不以理想命中假设常驻更高成本路径。

### 10.6 实施单元与验收边界

完整闭包是一轮中等规模跨owner改动，shader函数很小；不需要重构Renderer/FrameGraph、重做G5或更换VT/FSR。实施分内部步骤连续推进，但只在完整profile边界切换production：

1. 固定donor/notice与数值oracle；先补实际coverage LOD/拒绝比例观测，作为现有case诊断输入，不先反复跑整Renderer性能。
2. 完成method/产品/leaf alpha+premultiplied颜色、Native coverage/Surface、VSM完整属性容量、point Query与所有publication/reset消费者，再一次性替换树release。
3. 集中shader compile/typecheck、少量CPU/GPU语义和真实near/far/运动/静止/阴影/Query/重载；再同条件记录主可见性、Surface、VSM chunks、Query与GPU command成本。生产非hashed材质必须保持原行为。

独立数值检查包括：CDF三段和整数尺度端点、0/1与.25恒alpha接受率、LOD12→13连续覆盖、UV seam/斜视/NPOT、重复实例phase、反射/非均匀缩放、对象/相机缓慢移动、LOD切换、VSM page/clip/gutter连续性、Query拒绝后继续与point alpha概率。sin hash不做CPU/GPU逐位相同断言；独立CDF数值oracle、GPU确定性及统计接受率各自验证，不能放宽旧断言掩盖分布错误。

画质与成本检查必须包含premultiplied颜色的低alpha/HDR/压缩/VT粗页颜色归一化、70% FSR3与原生/高采样参考、静止噪声和运动拖影、细节与树冠覆盖分区。Hash只修有fragment情况下的统计覆盖；论文§2/Fig4明确不解决根本未光栅化的subpixel billboard，不能承诺任意距离绝不变稀。若该残差仍主导，停在树冠聚合表示的下一模块边界，重新设计，不自动启动voxel或impostor。本节的完整 basic profile 已实施；验证与未覆盖项归[执行记录](../implementation/transparency-environment-execution-plan.md#foliage-hash-20261111)，不能以本设计文本代替运行证据。

<a id="foliage-alpha-lod-design"></a>
## 11. 显式 alpha 最大 LOD 修复（用户追加授权）

2026-11-11，用户在查看固定相机879→1738叶片像素的真实GPU对照后，明确授权正式接入。此节替代§9/§10对该树剩余损失的过早归因：原始三角形支持域内alpha约.918，粗atlas mip混入支持域外透明区后主视图输入均值仅.298；hash服从低输入，单靠TAA不能恢复正确覆盖。不是删掉hash、强制所有树opaque或改变FSR。

参考 [Wyman/McGuire 2017 §3](https://research.nvidia.com/sites/default/files/pubs/2017-02_Hashed-Alpha-Testing/Wyman2017Hashed.pdf) 中限制alpha最大LOD的完整定义及cache/时域代价警告。这是论文参考、本地采样集成，不是Godot hash内核本身的步骤或Shade源码移植；hash两尺度/CDF与对象导数完全保留。

- `StandardMaterial.alpha_hash_max_lod` 默认32（全链），有限范围[0,32]，只在hashed profile生效。MaterialProduct在既有可选`alphaHash`中序列化`maxLod`；未声明按32解释，旧数字参数块不增加字段。Island Tree发布材质选择6，作为该资产已测参数，不硬编码所有植被。参数改变不重新生成mip或编码纹理。
- 冷publication把此参数传给Surface/coverage/GI的`NativeMaterialBindingSource.alphaMaxLod`。resident exact R8的独立alpha sampler设置`lodMaxClamp`；RGB/normal/ORM与VT页选择不变。对NPOT/padded物理分配的手动textureLoad路径，复用同一个既有逻辑过滤函数并显式限制LOD、保整数/分数LOD的双线性/三线性与地址模式；不能只设sampler后漏掉textureLoad路径。
- 主可见性与VSM共用coverage绑定，Surface/GI独立alpha读取用同约束；point query仍取LOD0，天然位于上限以内，不伪造ray differential。maxLod参与CPU精确绑定身份、hash profile比较、数值revision与不可变GI快照，沿既有prepare/commit/abort/retry/fence失效VSM与temporal。上限数值不写进shader文字，6/8共用program；有/无手动cap辅助函数仅为有界采样profile specialization。
- 资源/Cost Card：不增加纹理、附件、pass、history、GPU submit或readback；每个有cap的alpha采样route新增一个f32上限常量及有界sampler状态，沿现有缓存/fence退休。对齐纹理走硬件LOD上限，没有额外alpha fetch；手动padded路径新增LOD min，沿原至多8 taps/两mip/每级四loads上界。8K R8完整链和现有双层bank显存不变。远景此树限制到128×128级，但增加存活像素、winner shading与阴影work，不能把修复说成净提速；ideal/expected/worst分别为原请求已≤6（画面不变）、粗请求受限且恢复覆盖、更多可见/阴影片元与较细R8访问。真实成本归实施记录。
- 验证边界：实际发布版本主视图覆盖应接近已测1738，而非只核参数；独立常量mip信号测试硬件cap，独立CPU texel oracle测试padded/clamp/repeat/mirror和分数上限；验证材质产品往返、数值上限不乘program、abort/retry、旧query snapshot、近/远相机、静止/移动、VSM和资源回收。没有证据前不宣称任意距离保持或跨GPU正式性能。

<a id="foliage-temporal-noise-design"></a>
## 12. 远景闪烁与噪点：研究与实施设计

2026-11-11，先研究并给方案，随后用户明确授权四项接入与同条件画面验证。§12.1～12.4保留研究时的推导和候选取舍，**最终实现profile由§12.5定义，实际验证归执行记录**；不将早期计划冒称已运行。§10/§11资产alpha、几何和maxLod6继续生效。

### 12.1 源码确认的问题与尚未确认的归因

- 当前`alpha_hash.ts`只有稳定对象域、两尺度插值/CDF与实例phase，没有时间分层或逐帧STBN。hashScale=.3依靠相机jitter间接取得不同样本。896×560→1280×800的FSR Halton周期为16；固定对象噪声不等于这些帧的阈值恰好均匀分布。
- `native_temporal_seed::NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL`对MASK的四邻域instance边缘固定写reactive≥.1；经`FrameProgramLowering`传入FSR，`Fsr3PrepareReactivityPass`做3×3最大值膨胀，并把它并入shading change。`update_accumulation`返回的是衰减后、加1/3之前的值，`Fsr3LumaInstabilityPass`要求此值>.9才运行抗闪烁检测。
- **确定的条件冲突**：若静止边缘区域持续change≥.1，即使无disocclusion、前帧已存满1，返回值也≤.9，无法跨过严格>.9门槛。按最近值RGBA8量化，.1→26/255，返回值为229/255≈.898039。独立标量递推16帧验证了这个条件；不是生产GPU覆盖比例测量。实际mask的逐帧变化、抖动UV处双线性混合和其他信号会改变受影响范围，需要读回确认。AMD固定donor也保留这个门槛；问题优先指向本地输入含义，不能先删除上游接受/拒绝条件。
- 当前FSR已经有亮度四帧历史、细特征locks、YCoCg/perceptual历史裁剪。不能把它描述成缺少抗闪烁；需要确认这些机制在叶片上有多少时间真的生效。winner深度在前后叶片/背景间切换，也可能触发真实深度拒绝，单修上述条件未必足够。
- alpha最大LOD6恢复轮廓的同时，过滤footprint比原请求细很多。论文明确警告细alpha采样的cache与时域代价。这是另一个候选，尚无新鲜频谱/运动数据证明其占比；不能通过重新丢掉叶片让画面显得稳定。
- RCAS现为固定sharpness=.2，且已使用donor的denoised permutation；锐化可能放大残留噪点，需要比较accumulate前后与RCAS前后，不能直接认定它是根因。已有静止两图ROI变动比例7.58%仅供追查，采集含额外rAF，不能当精确帧序列基准。

### 12.2 成熟方案及取舍

| 来源 | 核心方法与本地适用性 | 本轮决定 |
| --- | --- | --- |
| [Wyman/McGuire扩展论文§7.2](https://cwyman.org/papers/tvcg17_hashedAlphaExtended.pdf) | 明确指出稳定hash直接交给TAA仍可能形成块状噪声；比较缩小噪声尺度、独立逐帧hash和时间分层，推荐后者。已读完整§7.2.1～7.2.3 | **首选低增量候选**，保留当前内核，再加论文明确的时间采样阶段 |
| [NVIDIA STBN论文/SDK](https://github.com/NVIDIA-RTX/STBN/tree/48b2839e4d8b7f0202ac72c6b0ae720d235a5b8b)、[直接alpha测试演示](https://developer.nvidia.com/blog/rendering-in-real-time-with-spatiotemporal-blue-noise-textures-part-1/) | 噪声在空间和时间都更容易滤掉；演示50%随机透明+TAA，直接相关。运动重投影会失去固定像素时间序列的优势，不能保证移动中同样收益 | 数学/行为参照。SDK是自定义非商用与RTX商用双许可文本，不标MIT/CC0，不直接把其数据并入新产品 |
| [EA FAST论文](https://arxiv.org/abs/2310.15364)、[固定源码](https://github.com/electronicarts/fastnoise/tree/2cf53e4bb510d07511fe63a312556d2a2e108c70) | 离线生成针对指定空间/时间滤波的随机数；运行时查小纹理。BSD-3-Clause；设计指南提供标量uniform、EMA及历史中断建模 | **后续主要开源候选**。FSR的重投影/裁剪是非线性的，论文也承认线性滤波模型的局限；不能承诺比STBN或原hash更好 |
| [Epic TSR Thin Geometry Detection](https://dev.epicgames.com/documentation/unreal-engine/thin-geometry-detection-with-temporal-super-resolution) | 官方直接解释子像素前景/背景交替导致邻域裁剪反复拒绝。完整方案包含覆盖历史、统计重置、门控扩散、边缘/线检测和透明覆盖保护 | 重要行为参照；若FSR历史裁剪仍主导再另行设计。会新增历史及compute工作，不能简化成全局放宽clamp后称同一算法 |
| [Intel Graphics Optimized TAA](https://github.com/GameTechDev/TAA/tree/39786709cf70a1e0906196c600f6079571a33ceb) | MIT，源shader具备运动/深度置信度与variance clipping；README强调稳定性与拖影的取舍 | 对照已有FSR功能，不替换现有重建器，不把其DX12/fp16/共享内存成绩外推WebGPU |

论文扩展版SHA256：`12cecefc4eb900e39ebbb47826c31f4d2e7fa86a62b192eba50721b2358f30cb`。FAST所读arXiv v1 PDF SHA256：`6a6215efa6ea1f1c7ea139af125912fb0e97a35cb4dd6f9087aba916aa7a81f4`。候选来源、许可证与本地owner映射见[来源账本](../porting/renderer.md#foliage-temporal-noise-20261111)；没有新的adoption声明。

### 12.3 分阶段方案与完整语义

**第一阶段：观测及修正FSR输入。** 在固定相机、固定成功提交帧序列、资源收敛后采集：实际coverage/winner、输入HDR、FSR accumulate结果、RCAS结果，以及change/disocclusion/accumulation/instability/lock/历史裁剪幅度。用诊断恒定叶片颜色隔离覆盖，与正常光照/阴影对照；诊断开关不成为生产降质路径。对照临时取消hashed MASK无条件边缘.1，保留真实材质/几何版本、无效motion、深度反遮挡、透明覆盖和实际shading change。观察抗闪烁检测恢复率及残差；不改FSR>.9门槛，不加全局history权重，不把随机winner变化一律豁免为有效历史。

若验证收益成立，正式修正`NativeTemporalSeed`的输入语义：**MASK轮廓边缘本身不持续代表着色变化**。hashed标识来自生产材质/分类语义，禁止特判树模型或slot。沿现有response与FSR资源传递；保留普通材质行为，方法切换仍使历史失效。仅诊断时计数/读回，生产不新增GPU→CPU控制。

**第二阶段：论文时间分层profile。** 设当前完整hash结果为χ，采用`threshold=fract(χ+j/n)`。保留对象域、两尺度、完整CDF、实例去相关与精确alpha0/1。必须实现论文的顺序重排：偶数n时`j=floor(i/2)+(i mod 2)*n/2`，或论文允许的二进制van der Corput顺序；不使用顺序i/n或独立随机frame seed来冒充分层方案。当前16相位场景先验证完整16帧，其他档使用明确定义的8/16/32有限序列，不能对任意奇数n套偶数重排式。

这一阶段是basic profile的显式扩展。比较hashScale=.3与像素尺度1.0，检验相机jitter使χ变化及两个周期相关后的实际收益；论文在固定χ上的分层性质并不自动保证实际移动像素收敛。phase来自View的成功提交时钟，与FSR/jitter同事务推进，prepare/abort不消耗phase；camera cut、方法切换、reset和device epoch沿现有历史失效。逐帧phase是View常量，不是材质revision，不能每帧重新publication或触发VSM dirty。

主视图coverage执行一次随机测试后交给现有winner Surface；不在Surface再次随机化。VSM继续静态光域hash，Query继续既有稳定point profile，三者共享资产alpha/域/版本但不要求不同footprint的阈值逐位相同；不能把主视图时间phase传播到缓存阴影，制造全页每帧重画。无时域重建时继续使用已定义的稳定basic策略，不单独动画阈值。发布、缓存身份与资源退休需覆盖新的profile含义，最终不保留诊断A/B接线。

**第三阶段：仅在第二阶段不足时比较FAST。** 优先使用其BSD生成器离线产出uniform scalar、针对EMA并含历史中断的纹理；核验原生成器的初始化、loss/filter组合、交换与输出完整步骤，不在线生成。先比较指南的separate空间/时间模式；FSR实际不是固定线性EMA，参数从测到的有效积累/重置选择，不照抄README示例.2。读取`(pixel.xy mod size, committedPhase mod depth)`，用nearest/textureLoad保持分布；不能双线性过滤随机数后直接当uniform。

同像素前后叶片必须有足够去相关的稳定取样偏移；仅按instance偏移不足以区分一棵树的重叠层。使用稳定表面/primitive信息的候选索引，并检查跨三角形接缝及空间频谱损伤。若去相关破坏FAST所需结构或产生多层覆盖偏差则否决，不能所有层共用屏幕阈值。这是明确的另一种屏幕时域stochastic coverage profile，不能随便把FAST加到Godot的两尺度/CDF里仍称原算法。完整consumer/reset/capacity设计在选中前补齐，不提前切生产。

**非首选项。** 扩展论文§6的各向异性hash可改善斜视长条噪声，只有诊断显示方向性残差时再评估，不能以更复杂ALU默认解决全部时域问题。4×MSAA/alpha-to-coverage涉及多采样可见性、深度、winner和resolve；不会作为一个免费开关接入。近景fade只降低近景随机性，不解决本次远景问题。动态alpha LOD/更粗cap只能在覆盖参考不退化时评估，不用模糊、变稀掩盖噪声；几何聚合/impostor仍停在后续模块边界。

### 12.4 增量成本与验证

记F为主视图参与覆盖的片元数（包括overdraw），P为内部像素数。以下为预计工作量，不是已测时间：

| 候选 | 新增资源/读写/运算 | ideal / expected / worst |
| --- | --- | --- |
| 边缘信号修正 | 目标无新附件/history/pass；在现有response分类中调整输入。抗闪烁分支可能因此执行更多既有采样 | 只去除误响应 / 增加有效历史 / 真实反遮挡主导而收益有限，或历史过宽产生拖影 |
| 时间分层hash | 每View少量常量；每非0/1候选在现有hash后增加加法/fract，序列索引在host或uniform端准备；无新纹理、atomics、barrier、dispatch或submit | 同样coverage均值且更均匀 / 部分运动仍保留噪声 / F很高且历史反复拒绝，新增运算无画质收益。原两尺度hash的sin成本仍在 |
| FAST候选 | 128×128×64 R8约1MiB，或R16约2MiB；每参与候选一次非过滤noise load及索引/去相关ALU，新增绑定；无生成器逐帧GPU工作 | 小纹理缓存命中 / 以读取替代原hash计算 / 高overdraw、绑定压力或layer偏移损害局部性。不能承诺1MiB工作集等于1MiB/帧带宽 |
| RCAS参数调整 | 现有常量或明确bypass；无新pass/history | 减少噪点放大 / 对源闪烁作用有限 / 细节变软而根因仍在。sharpness=0仍执行RCAS，不能称完全关闭 |
| TSR式完整覆盖历史 | 新增覆盖/统计历史、邻域分析及放宽拒绝消费者，规模至少随P增长 | 可处理未生成fragment的几何闪烁 / 显著工程与带宽增量 / 动态光照和透明叠加导致拖影；不纳入前两阶段 |

本轮目标是有界的画质ADD，不承诺净提速。FAST若作为省hash计算优化，还需在有效替换比例g=0/.5/1时比较`g*T_hash(F)-T_noiseLoad(F)-T_index(F)-ΔT_bindings`；理想条件仍不赚钱则不以性能优化名义推广。新增可见叶片、FSR实际执行分支、VSM dirty与winner work都计入成本，不只测随机数函数。

验证以新鲜同条件序列为准：静止覆盖参考及空间分区不退化、连续128～256成功帧的时间方差/帧差/周期峰、静止收敛速度、慢移/快速转动/停下后的拖影与收敛。分别测70%和原生，保留实际阴影/光照最终组合；恒色/关闭单效果只作归因。多层恒alpha、实例重复、primitive接缝、alpha0/1、相位wrap、abort/retry、卸载重载及device loss需覆盖；分层公式理想固定χ测试不能代替真实jitter/运动GPU结果。

成本用串行ABBA对照，记录coverage、FSR及总GPU P50/P95、显存与VSM重画量。不用目前两张非精确间隔截图的7.58%作为通过门槛；质量目标从高采样参考和可见残差确定。若第一阶段已满足目标，停在该边界；如仍由历史裁剪/几何亚像素缺样主导，另行完成所需覆盖历史方案设计，不把删掉FSR保护条件当作完成。

### 12.5 用户授权后的最终接入profile

四项均接入；**时间分层与FAST是两个完整可选采样器，不把两个阈值叠加或平均而改变alpha接受分布**。`RendererConfig.foliage`为不可变设置：`sampling=stable|stratified|fast`、`historyProtection:boolean`；默认stratified/true。示例面板切换时重载Renderer，普通资产不需要重cook。真实能力、数值、生命周期及有限画面结果归[执行记录](../implementation/transparency-environment-execution-plan.md#foliage-temporal-noise-20261111)。

1. **输入修正**：native publication raster flags新增bit4的hashed分类，初次/数值事务两个producer均写；Native Surface沿原response.z编码0/1/.5，分类器对中间区间辨认为hashed（不依赖UNORM把.5量化到127还是128）。普通threshold MASK保留边缘reactive，hashed不再因轮廓永久写.1；最终mask.w的bit32携带coverage类别，既有reason低五位、hard-invalid、几何/材质revision、motion和环境透明保护保留。`FinalPixelAbi`/`NativePublicationAbi`为位定义owner。
2. **时间分层**：完整Godot两尺度/CDF输出χ后按扩展论文允许的二进制radical-inverse重排固定16相位，`fract(χ+j/16)`；alpha0精确拒绝、alpha1精确接受。`Fsr3UpscalerRuntime.preparedFrameIndex`来自每View成功commit时钟，abort不推进。`ViewGeometryFrame`的coverage phase/enabled沿现有raster uniform的两个reserved u32进入主visibility；不改材质revision，不发新submit。没有时域或关闭jitter时使用稳定basic采样。点Query和VSM保持静态对象域profile。
3. **FAST数据直接复用**：使用EA固定revision官方`noise.zip`中的32张`real_uniform_binomial3x3_exp0101_separate05_N.png`，128²、uniform scalar、EMA alpha=.1/beta=.1、separate空间权重.5。离线解码灰度红通道并按数字帧序拼接R8，不重采样、不自行再生成；原archive、各PNG和最终binary均认证，BSD notice随资产分发。`FoliageNoise`仅在真实hashed FAST consumer准备时按能力创建一次512KiB 2D array，失败重试无随机fallback，GraphicsContext拥有销毁/device epoch重建。采样采用无过滤textureLoad，以`(byte+.5)/256`解码量化bin中心；实例/cluster/primitive导出的稳定phase/像素偏移去相关同树重叠层。此偏移是Local适配，会损伤同一屏幕采样图的理想空间频谱；不声称任意资产都优于稳定hash。basic hash仍保留给无temporal主视图和其他consumer，FAST不再经过两尺度混合/CDF。
4. **本地植被cluster覆盖历史**：选用**明确的Local foliage-only profile，非完整TSR移植**。参考Epic关于coverage history/拒绝放宽的行为，保留完整本地闭包：9邻域hashed覆盖/最近叶片深度 → 像素coverage及cluster coverage的EMA（当前权重1/8）→ 3sigma局部统计与深度2%/曝光校正亮度重置 → motion/材质hard-invalid/前景透明receiver/T&C保护 → 深度门控3×3扩散 → 既有FSR history rectification消费者。历史rgba16f为`[pixelCoverage,clusterCoverage,nearestLeafMeters,meanLuma]`；按前后jitter栅格与unjittered motion重投影，resize/cut/abort/retire遵守原FSR事务。confidence取像素/cluster `4p(1-p)`最大值，超过2内部像素/帧运动逐渐退到零；前景完全覆盖也由receiver拒绝，不只看C(1-C)。实际FSR的disocclusion/reactivity/shading-change继续限制放宽；没有取消donor反遮挡或全局扩大clamp。没有实现TSR通用对比线/毛发/stochastic OR/完整透明调度，不能称完整TSR。普通未出现hashed材质的视图不分配coverage history或运行两个pass，使用无额外binding/sample的原FSR Accumulate specialization。

最终成本模型：覆盖历史双缓冲`16P` B（896×560为8,028,160 B=7.65625MiB），两张R8 transient为`2P`逻辑B，另有受限FrameGraph纹理池与候选/退休峰值；两个8×8 compute dispatch，无原子、barrier、单独生产submit或readback。coverage pass一般像素读一次mask/receiver/depth/T&C、9次mask及只在命中叶片时读depth，候选cluster再读9次luma、motion及一个双线性history；diffusion对有效cluster读最多9个state/confidence，其它位置早退分支仍写完整输出域；最终只对需裁剪的output样本读一个relaxation。ideal无hashed consumer零新增附件/pass；expected稀疏树冠cluster有工作而其余像素执行有限分类；worst满屏植被有完整邻域访存，不能以小树收益预测森林成本。FAST额外512KiB CPU已认证字节缓存及512KiB GPU纹理；默认stratified不加载该GPU资源。RCAS=.2保持。

实际来源映射和采用范围见[账本追加](../porting/renderer.md#foliage-temporal-noise-adoption-20261111)。本轮不进入impostor/voxel、normal-map抗闪烁或风/蒙皮新模块，不声明任意距离无噪声或完整AAA资格。
