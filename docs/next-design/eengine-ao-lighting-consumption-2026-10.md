---
id: eengine-ao-lighting-consumption
state: current
verifies:
  files:
    - OEngine/src/render/ao
    - OEngine/src/shaders/xegtao_main.ts
    - OEngine/src/shaders/xegtao_denoise.ts
    - OEngine/src/shaders/render_debug_view.ts
    - OEngine/src/render/passes/RenderDebugViewPass.ts
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/src/render/program/FrameProgram.ts
    - OEngine/src/render/program/FrameProgramLowering.ts
    - OEngine/src/render/reflections/SssrRuntime.ts
    - OEngine/src/shaders/native_surface.ts
    - OEngine/src/shaders/native_local_lighting.ts
    - OEngine/src/render/surface/SurfaceV4.ts
    - OEngine/src/render/environment/PhysicalEnvironmentState.ts
    - OEngine/src/shaders/specular_ambient_occlusion.ts
    - OEngine/src/shaders/sssr_composite.ts
    - examples/integrated/dungeon-warkarma-texture-compression/main.ts
    - examples/modules/xegtao-living-room/main.ts
    - OEngine/tests/oracle
---

# AO 产品与材质内消费

> 2026-10-30用户优先启动SSSR重构设计，当前模块导航见workstream。本文保留AO消费合同，不是并行实施authority；已实现及未完成项仍以同名执行记录为准，不因模块切换追认整体接触观感完成。

## 当前授权与边界

2026-10-29 用户授权方向性第一单元，取代此前仅补标量镜面 AO 的目标。第一单元完整切换 XeGTAO bent-normal Main、联合降噪、编码/解码、Native Surface 漫反射方向与 base/coat GTSO、SSSR receiver。同一生产路径，不留 scalar/directional A/B bridge。随后用户授权第二单元：逐光源 micro-shadow / visibility、SCGI 近场边界及最终画面闭包。第一单元合同保留；下文第二单元新增合同取代其中“本轮不改 direct/SCGI”的阶段性边界。VSM 关闭只是隔离观察条件，不是功能策略。

## 来源与选定 Profile

固定 XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c` (MIT)，`Source/Rendering/Shaders/XeGTAO.hlsli` 的 `XE_GTAO_COMPUTE_BENT_NORMALS` + 现有 FP32 depth、独立深度法线、Medium 2x2x2 / High 3x3x2。保留 horizon/falloff/thin/mip/noise、Algorithm 2 两个积分、`RotFromToMatrix` 的近共线分支、逐遍 normalize 和 RGBA8 量化、对称 edges / diagonal / leak、非末遍 beta/5、末遍 visibility*1.5、denoise0 的 beta=1e4。D3D uint texture 映射 WebGPU r32uint，不用 README 的描述代替实际 host/shader。

`vaLighting.hlsl::SampleSSAO`、`vaMaterialInteraction.hlsl`、`Filament/light_indirect.va.fs::evaluateIBL` 的 decode、world transform、material min、normalize(normal+bent) 用于本地材质集成。GTSO/cap 公式固定 Filament `d45158c6f175726a33b1236858fa3948c5d8dbb5` (Apache-2.0)，与 XeGTAO 示例同源的 `SpecularAO_Cones`。两个 donor 都接收 linear roughness alpha；本地 perceptual roughness 恰好平方一次。base/coat 分别用本 lobe reflection/roughness。保留本地 single-scatter BRDF/DFG，不顺带改成 donor 整套 energy-compensation/specular-multibounce BRDF。生产不叠加 Lagarde 与 cone。

## 产品与消费合同

- Main raw 与所有 denoise ping-pong 都是 internal-full r32uint：低三个字节为 positive-Z Xe view-space bent direction 编码，最高字节为 visibility；raw visibility/1.5，final visibility 不带 radiance/exposure。
- 主链只返回 directionalTexture；退休无人消费的四像素/u32 scalar pack，不为旧 oracle 恢复生产 ABI。灰度 debug 从 A8 解码，原 normal debug 仍明确显示 depth normal，不冒充 bent。
- shared `XeGtaoDirectionalAbi` 唯一拥有 encode/decode。decode 不立即 normalize，联合滤波在方向空间加权，每遍输出再 normalize/encode。背景方向为 -Z、visibility=1；Surface 的 neutral texture 为 A8=255，消费者忽略其中方向。
- 既有 strength 是 Local policy：完整 donor final 量化后混合 visibility；strength<1 同时将方向向现有 depth normal 插值并归一化，strength=1 完全保留 donor。strength=0 production 继续裁剪 AO。不开新 history。
- Native Surface 材质求值后仅准备一次局部 `NativeSurfaceOcclusion`：screen/material/effective visibility 和实际 world bent normal。Xe +Z 到 EEngine -Z 先翻 z，再 transpose(view rotation)；不把 shading normal 当成已生产 bent normal。screen visibility=1 时恢复 shading-normal 方向并保持中性。
- diffuse IBL 按 normalize(shadingNormal+bentWorld) 采样，使用有效 visibility 的既有 diffuse multi-bounce；SCGI 仍按原 shading normal 求值，confidence 分支本轮不改变。
- Base/Coat 分别使用 GTSO，coat 的 Fresnel/base attenuation 保持。SSSR response 和 baseline 同源乘对应因子，保留原 32B receiver 与 `HDR += strength*(response*signal-baseline)`，不对 trace 再独立读一次 AO。
- occlusion 局部值、材质与 geometry 留在现有 material/local/IBL 作用域。late-Sun PCF 之后仍只有 local/environment RGB 和 sun_response，不重算材质，不携带完整遮蔽结构。
- FrameProgram 将 profile 改为 directional-medium/high、产品改为 r32uint、binding11 改 uint、neutral 同步切换；同帧 FG read 与成功提交 content-key/history reset、abort/retry、resize/device lifecycle 保持。

## Cost Card

设 N=W*H，D=max(1, denoisePasses)。Main working 从 1N 增至 4N bytes，每份 denoise 产品从 1N 增至 4N；逻辑新增 3N*(1+D)，实际驻留/峰值按 FG 存活与复用，不据逻辑合计冒称峰值。Main 多两组三角积分/旋转/normalize，无新增深度样本，写入多3B/pixel。Denoise 原四 AO gathers 读取从16B/lane到64B/lane（lane处理2px，缓存复用不计理论缩减），输出多3B/pixel，新增 decoded vector weighted ALU/normalize，无新 dispatch。final strength<1 另读已有 depth-normal 4B/pixel；完整强度不取此样本。Surface 原1B AO sample替换4B uint load，新增 decode/view rotation/normalize、diffuse steering、base/coat cone ALU；无额外纹理绑定、原材质采样或 pass。

理想/常见/最坏：关闭无 consumer 时0 AO transient/work；常见 D=1，逻辑新增6N bytes；最坏 D=3，逻辑新增12N bytes，coat存在时增加一次 cone，strength<1增加正常量样本。1080p 对应常见12,441,600 / 最坏24,883,200逻辑bytes，非总渲染显存和实际峰值。生产退休 pack，无新增 atomics/barriers/submit/history/global Surface cache。资源尺寸及 dispatch 上界创建前检查，特性保留 texture-formats-tier1 供 r8 edges，r32uint sampled/storage 为核心能力。此为功能必要 ADD，不宣称提速；粗 GPU 成本以本地观察补记。

## 第一单元验收

独立 CPU source expression 对照真实 GPU Main 的 RGBA 字节（含非中心视线旋转、奇数尺寸、平面/墙角/薄几何/背景、Medium/High/Ultra、noise/tuning）；联合 denoise 的中间/最终/0..3遍、方向归一化与边界。检查产品唯一性、关闭裁剪、容量拒绝。真实 Surface 在同 scalar 不同 bent 下改变方向性 diffuse/base/coat，旋转 camera 后 world transform 一致；对应 SSSR response/baseline、neutral、hit/miss replacement、成功/abort/retry/reset 保持。完整 Dungeon 的 VSM off 隔离观察只验证第一单元接线，不声称第二单元直接光或 SCGI 已完成。阶段末 architecture review、fresh build:test/typecheck、必要 GPU oracle 和 docs-verify，记录未运行项目，不用非零数值替代用户最终画面接受。

## 第二单元：全部直接消费者与近场边界

### 逐光源 visibility

固定同一 XeGTAO revision 的 `Filament/ambient_occlusion.va.fs::computeMicroShadowing` 和 `Lighting/vaPointLight.hlsli::EvaluateShadowMap`。重新获取后者 SHA256 `022491248fdc0d735db302dd4dce0be18b56c3d2ae94ec0f306bf7b100328403`，MIT。完整移植 donor aperture：`micro(NoL,v)=saturate((saturate(NoL)+.1)*rsqrt(1.0000001-v))`，不混成 Filament 的平方版本。局部扩展为 visibility=1 精确中性，避免切换时掠射面残留变暗。集成分别计算 `materialMicro=micro(dot(shadingNormal,L),materialAO)` 与 `screenMicro=micro(dot(bent,L),screenAO)`，取min；不能让screen方向旋转已有material cone而抬亮material-only基线。第一轮完整Dungeon真实捕获已发现combinedAO+screenDirection直接替换的该问题，因此不采用其单cone混用策略；IBL的effective min合同不改。

donor host 只在无 shadow-map 的局部光分支使用 micro；这不是本地要采用的范围。本地对 Sun、其他方向光、point、spot 都计算同一 micro，独立于 VSM 配置，合成 `min(geometricVisibility,micro)`，不乘最终 HDR，也不与同一接触遮挡相乘两次。Sun 的 geometric visibility 仍由既有 ReceivesShadow/VSM 查询合法性限定；其他灯当前无几何阴影产品且 LightDatabase 拒绝 shadow reference，因此其 geometric visibility 为明确的1，不假装提供了局部光投影。point/spot 使用真实 receiver→light 方向及原距离/cone attenuation 后的 incident color。合成先于共享 Base/Coat/透射 BRDF 的 incident 应用，emissive 不参与。

occlusion 仍只在材质块创建一次。Sun 在 late PCF 之前只额外保存一个 f32 micro scalar，PCF 完成后合成，再按原响应求值；不让材质/bent结构跨PCF，也不额外查AO或材质。SCGI Gather source 仍发布原 transport/material source 与原合法 VSM visibility，不把当前屏幕 micro烘入 world/residual反馈。

### SCGI 的显式输运边界

当前 world SH 不是未遮蔽 irradiance：`scgi_estimator::hemisphere_rays/hits` 从 numerical offset 开始求 first hit，near hit 在同一积分中，只有完整无限远 miss 才取环境，unknown/finite-cutoff不能冒充天空；direct connections 也有真实 shadow query。Gather 是同一输运的 signed radiance-minus-prediction 近场修正，必须先合 world+signed residual 再非负。故本单元不对这两份 transport 再乘screen AO，也不因 Gather confidence高而获得豁免；没有建立一个“近距离完全忽略”的ray hole供AO填补。

`ScgiHalfField.confidenceFlags` bit26 明确表示 visibility-integrated transport，独立于 confidence bits10..25。filter只能从完整cohort/兼容seed发布该标记；Native在完整identity/guide检查后要求该标记，缺少语义时回退既有environment，不以高confidence救活。置信度只在已验证的transport与environment fallback间混合。appearance组合独立成`scgi_compose_diffuse_irradiance`：fallback采用第一单元directional IBL与effectiveAO；transport保留原shading-normal SH/残差与material AO一次。材质AO的职责是query geometry未表示的材质细节，不把屏幕AO二次注入cache或Gather源。

这是依据本地真实first-hit输运的集成策略，不伪称移植了上游GI算法，也不宣称cache空间过滤能重建所有细接触。若缓存插值丢失近场，只能由实际Gather修正/后续输运分辨率解决；不能用confidence当作近场覆盖率，也不能无可见性分母地乘一遍AO掩盖。显式GPU夹具验证 confidence0/.5/1、遮挡/明亮/负residual、AO变化和缺provenance；真实SCGI生产验证发布链与源无screen污染。

### 第二单元 Cost Card 与验收

无新增GPU资源/binding/采样/dispatch/submit/history；结构复用原Surface局部输入并增加shading normal局部引用，Sun跨PCF新增4B逻辑scalar，不等于实测寄存器分配。每个实际灯新增至多两个dot/aperture、clamp/bias/mul/min及incident乘法，各visibility=1早退；常见无materialAO只有screen aperture，最坏两者均有各一次inverseSqrt。复杂度随真实灯迭代数增长，不按maximum额外循环。SCGI原flags空位新增1bit，Native原4tap各新增整数mask检查，组合数学及32B SSSR ABI不扩展。关闭screenAO仍保留material-only micro，这与先前material-only IBL一致，不等于关闭所有材质遮蔽。

真实GPU独立公式覆盖三类local灯与Sun接口、中性、方向、AO合并、geometric0/partial/1；生产local direct/compact消费者必须同因子。原始完整Dungeon不使用material probe，固定曝光/半径/强度，VSM×AO四组对照同时看contact与open-control区域的final/direct/IBL，检查接触对比、halo/过黑、固定输入重复、SSSR corrected HDR、相机运动、FSR3开关和历史reset；截图与局部HDR一起记录，不以全屏非零差结束。不承诺microshadow是ray contact shadow，不靠关闭VSM、改资产或加暗ambient伪造落地感。
