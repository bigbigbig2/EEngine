---
id: eengine-ao-lighting-consumption
state: current
verifies:
  files:
    - OEngine/src/render/ao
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

# AO 光照消费与反射一致性

## 决策摘要

当前 XeGTAO producer 和屏幕 AO debug 已工作；已验证的问题不是 raw AO 缺失，而是 production Native Surface 对该信号的消费范围很窄：它只影响环境 diffuse fallback，未影响环境 base/coat specular。应保留 XeGTAO Main/Denoise 和既有多 bounce diffuse，扩展 AO→间接光照分量的消费闭包，使最终材质能够把局部遮蔽反映到 diffuse IBL、base specular IBL、clearcoat IBL 和对应 SSSR 替换项。

这不是把 AO 当作乘在最终 HDR 上的后处理，也不是重写 AO 算法。screen GTAO 不替代方向光可见性/VSM；material AO 的直接光 micro-shadowing 是独立近似，不混入本模块。SCGI 已有 confidence-blend 的 GI 结果不再乘整张 screen AO。

核心路线：使用现存 scalar Specular AO 输入，按 base/coat lobe 分别计算间接镜面可见度；在 Native Surface 的 IBL 与 SSSR receiver 中同源消费。保留 delta-replacement：AO 因子乘入反射 response 与 baseline，使 traced signal 与其环境 fallback 使用相同接收端响应、环境等价替换仍零 delta。SSSR AO 内容变化通过其真实 history reset/rejection 路径处理。无需 AO 新纹理、AO history、全屏 pass、receiver ABI 扩张或独立 submit。

## 事实与问题定位

当前真实路径：Depth/Visibility → XeGTAO preparation/main/spatial denoise → `native_surface.ts` → SSSR → FSR3/Native AA → display。`FrameProgramLowering` 只有实际 consumer 时才接 producer。生产输出是线性可见度，1 为中性、0 为遮蔽；shader 使用 `min(screen_ao, material.occlusion)`，diffuse fallback 使用 XeGTAO/Filament multi-bounce。实际代码没有把 screen AO 用于 direct lighting、base specular IBL、coat IBL 或 SSSR receiver。

AO debug 是直接显示 scalar 可见度，与最终着色的 radiance 分量不是同一观察域。此前真实 Dungeon 比较证明最终着色有非零 AO 响应，但弱于直观预期；该证据排除了“debug 有、生产 completely disconnected”，没有证明当前组合效果充分。

代码/证据入口：`OEngine/src/shaders/native_surface.ts` 的 `native_environment`、receiver response/baseline 发布；`OEngine/src/render/program/FrameProgramLowering.ts` 的 Surface→SSSR 同帧依赖；`RendererCore.ts` AO 内容键、提交边界和 `reflectionReset`；`SssrRuntime.ts` 的 `input.reset` / `historyValid`；Dungeon 和 living-room 场景。用户提供的 `EEngine_AO_Lighting_Integration_Design.md` 是候选设计参考，不是架构指令或实现事实。

## 信号和职责

| Signal | 目标 consumer | 本模块规定 |
|---|---|---|
| Screen scalar AO | diffuse IBL、scalar specular AO；当前已实现前者 | 局部半球间接可见度近似；不是方向光 shadow |
| Material occlusion | diffuse/specular 间接项；direct micro-shadowing 暂不做 | 维持材质数据本义；不重复套用 |
| VSM visibility | 对应直接光 | 不由 GTAO 替代或重复调制 |
| Scalar Specular AO | base / coat environment specular 与同接收端 SSSR response | 由 scalar visibility、lobe NoV、lobe roughness 计算；近似，不伪称方向性真值 |
| SCGI irradiance + confidence | GI 混合 | 保持现有分支；不将整份已具自遮蔽的 GI 再乘 screen AO |
| SSSR traced signal | replacement response | 使用 receiver 上同一 Specular AO 因子；miss/env fallback 与 traced hit 在接收端语义一致 |

AO 是光照输入，不是最终图像滤镜。**不可**把屏幕 AO 乘到最终 HDR、emissive、天空或全部 direct lighting。**不会**因本次修复把 direct GTAO 变成 VSM 替代品。材质 AO 微遮蔽 direct light 可以作为将来独立决定，但本次不改变直接光合同。

## Specular AO 算法与材料层

采用 Filament `surface_ambient_occlusion.fs::SpecularAO_Lagarde` 的 scalar 分支，不采用已有 cone helper：本地 producer 没有生产 bent normal，不能把 shading normal 伪装成 bent normal。公式为：

```wgsl
let a = clamp(visibility, 0.0, 1.0);
let nv = clamp(no_v, 0.0, 1.0);
let perceptual = clamp(perceptual_roughness, 0.0, 1.0);
let r = perceptual * perceptual;
let specular_visibility = clamp(
  pow(nv + a, exp2(-16.0 * r - 1.0)) - 1.0 + a,
  0.0,
  1.0
);
```

WGSL 应正确写为 `pow(nv + a, exp2(-16.0 * r - 1.0)) - 1.0 + a` 后 clamp；公式属于实时近似而非严格微表面可见性积分。2026-10-29 fixed-pin 复核纠正初稿：`surface_shading_lit.fs` 将 perceptual roughness 平方为 `pixel.roughness/clearCoatRoughness` 再交给 Lagarde。EEngine `StandardMaterial.roughness` / `coatRoughness` 为 perceptual roughness，因此 helper 内恰好平方一次；不改变 DFG、环境 LOD 或 receiver alpha 的输入域。AO=1 必须严格给 1；边界、finite 与单调趋势需要 oracle。

Base 用当前已组合的 `min(screenAO, material.occlusion)`、base shading normal 的 NoV 和 base roughness。Coat 用同一标量遮蔽输入、coat normal 的 NoV 与 coat roughness独立计算；现有 coat Fresnel/base attenuation 保持，coat AO 不泄漏到 diffuse/base lobe。采用该共同 AO 输入是局部 policy，需通过材质 AO × screen AO 组合矩阵确认不产生重复黑化；不把 `min` 误称为 XeGTAO 必需算法。

消费 `environment specular * DFG response`；Clearcoat 的环境 radiance 已含 Fresnel，AO 因子只乘一次。Diffuse multi-bounce 维持现状，不再套 Specular AO。

## SSSR delta-replacement 闭包

目前 `sssr_composite.ts` 的不变量为：

```text
HDR' = HDR + strength * (response * traced_signal - baseline)
```

response 和 baseline 都需要带相同 receiver/lobe Specular AO：base response、base baseline、coat response、coat baseline 分别采用自己的 base/coat factor。这样 AO=1 保持旧值；若 traced signal 与被替换环境值一致，则 delta 为 0；AO 影响的不是只有 miss baseline，screen-space hit 也服从接收材质的镜面环境可见度。此为本 SSSR replacement 模型的接收端策略，避免 miss/hit 在 AO 下突然跳变。它不宣称 AO 是 traced hit 的光源可见性；追踪颜色仍保留入射辐射，AO 是接收材质 lobe 的近似响应调制。

若将来要让已解析场景反射 hit 保持未调制、只调 environment miss，必须先让 SSSR 显式提供可信 miss/hit contribution 权重，并将 receiver 替换公式及边缘历史整体重定义；当前没有该分解，不能仅把 factor 从 response 删除或只压 baseline。第一阶段不改 8-word receiver ABI、trace/history 布局、颜色域、曝光域、lobe 选择或 composite 方程。

AO 参与 receiver 后，AO 配置/产品发生变化可能使旧 SSSR history 陈旧。至少将已提交 AO content key 的变化纳入 `reflectionReset` 等价的拒绝路径，且只在 frame 成功提交后更新 committed key；abort/retry 不推进提交语义。也核对 material/shading publication 或 AO producer domain 变化是否已由 SSSR 的 identity/depth rejection 完整覆盖；不得漏掉 producer/消费者无法表达的 AO 变更。

## 成熟来源与移植边界

- XeGTAO fixed revision `a5b1686c7ea37788eeb3576b5be47f7c03db532c`, MIT：producer 阶段继续使用现有已移植 owner，不在本模块重写。其 scalar 输出不含 bent-normal 方向产品。
- Filament fixed revision `d45158c6f175726a33b1236858fa3948c5d8dbb5`, Apache-2.0：`shaders/src/surface_ambient_occlusion.fs::SpecularAO_Lagarde` → 本地 `specular_ambient_occlusion.ts` scalar helper；`surface_light_indirect.fs::evaluateIBL` 的 opaque scalar AO consumption、SSSR signal 调制、diffuse/specular lobe 分离 → 本地 `native_surface.ts` Native Surface + receiver；`surface_light_directional.fs::computeMicroShadowing` 仅作为 material-only direct micro-shadowing 边界参考，不在本次生产接线。
- Filament clearcoat 在自身 clearcoat IBL 路径计算 coat NoV/roughness/Specular AO；本地按 coat normal、coat roughness 对应表达。
- 采用边界：忠实移植 Lagarde scalar kernel 及线性 roughness 输入；IBL/SSSR 分项消费为参考后的本地集成。保持既有 diffuse multi-bounce + single-scatter specular profile，不引入 Filament 可选 `multiBounceSpecularAO`、energy compensation 或其它 lobes，不宣称完整 Filament IBL 移植。实际 source-stage 与本地 consumer 需记录并验证；未经 producer/CPU oracle/GPU production 闭包验证，不宣称完整 donor adoption。

## Cost Card 与范围

新增每个 lit surface 的有限 ALU：base/必要时 coat 各一次标量 Specular AO（clamp、dot、pow/exp2；pow 实际 lowering 成本以目标 GPU shader/时间戳测量为准）；无新增 texture sample、纹理/buffer、binding、dispatch、pass、submit、history 或工作集。receiver 仍为原 32B/像素；只改变已有 8-word 内容。

分项诊断复用既有 16B `NativeShadingView` 的第 4 个 word 传递 lighting mode，选中分量写既有 HDR，而非增加 sidecar 或再跑一次完整 Surface。模式统一覆盖 authored/physical IBL；base-only/coat-only 同步选择 SSSR receiver lobe。direct-only 排除 emissive，单独提供 emissive-only；unlit winner 继续可见，不伪装为 lit 分量。正常 shader 不长期写入额外全分辨率分量图，也不为模式增加 shader variant。零新增资源不等于零成本；记录 Native Surface、SSSR trace/temporal/composite 的实际相关阶段成本，区分正常与 debug。

## 不采用的路径

- 不把 screen GTAO 乘在最终 HDR、天空、emissive 或所有直接光上。
- 不以 VSM关闭时没有direct阴影作为GTAO producer错误的证据；GTAO不是VSM替代品。
- 不以普通 shading normal 充当 bent normal，也不同时叠加 cone 与 Lagarde AO。
- 不对已带场景遮蔽/置信度的整个 SCGI 结果无条件再次乘完整 screen AO。
- 不只调 SSSR baseline 而留 traced response 未调制，也不只调 response 却不保持环境等价替换合同。
- 不增加 AO temporal history 或重写 XeGTAO 求值/降噪。
- 暂不接 direct material micro-shadowing；若产品目标需要另行立项/授权，并用 Filament `computeMicroShadowing(NoL, materialAO)` 做完整来源映射，而非 screen GTAO。

## 完成判据

功能目标是最终着色中的局部间接遮蔽确实进入 diffuse 与镜面 environment consumer，而不是追求固定全图平均差或将调试图变成最终图。至少证明：AO off/on 在选择的 diffuse-dominant、rough metal、smooth metal、coat 和 reflection receiver 位置产生符合预期的分量差；direct-only/sky/emissive 不被 screen AO 错调制；AO 中性时 receiver 与颜色等价；材质 AO 与 screen AO 组合无明显双重遮蔽；SSSR hit/miss 与 fallback 不出现 delta seam；动态参数变化不留反射旧历史。效果大小由锁定机位分项结果与用户画面判读确认，不以无依据阈值压低目标。

资源/生命周期需保持 producer→Native Surface→SSSR→重建的同帧依赖和单 command；变更在成功提交后生效，abort/retry、camera cut、resize、device loss/recovery 和 SSSR enable/disable 既有语义不回退。完整生产组合检查后停在下一模块边界。
