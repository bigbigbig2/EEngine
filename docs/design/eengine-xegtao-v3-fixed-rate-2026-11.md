---
id: eengine-xegtao-v3-fixed-rate-2026-11
state: current
verifies:
  files:
    - engine/src/render/ao/AmbientOcclusionSettings.ts
    - engine/src/shaders/xegtao/xegtao_main.ts
    - engine/src/shaders/xegtao/xegtao_filter.ts
    - engine/src/shaders/xegtao/xegtao_temporal.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/shaders/native/native_surface.ts
---
# XeGTAO V3.1：固定工作率的空间估计与独立 AO 重建

本设计取代V3“固定Latin+无AO history”的当前决策；旧实现/原失败与数值留同一执行记录（历史归档 `6c526446:docs/implementation/eengine-xegtao-v3-fixed-rate-execution-2026-11.md`）。实施基线`5f977cc0f3778e594038b2e0fd2413429bfaa797`。用户本轮允许AO专用历史，但固定预算、无Adaptive和唯一生产路径仍为不变量。

## 固定profile

| mode | 工作率 | slices×steps×双侧 | Raw/空间格式 | AO Temporal | Filter | 最终/Native |
| --- | --- | --- | --- | --- | --- | --- |
| performance | ceil(W/2)×ceil(H/2) | 2×2×2=8 | R16F线性 | 低率Scalar | 0 | R8/Lagarde |
| **fast默认** | ceil(W/2)×ceil(H/2) | 3×2×2=12 | R16F线性 | 低率Scalar | 一次3×3 | R8/Lagarde |
| directional | ceil(W/2)×ceil(H/2) | 3×3×2=18 | R32Uint Bent+Visibility | 不增Bent history | 一次3×3 | R32/GTSO |
| reference | W×H | 9×3×2=54 | R32Uint Bent+Visibility | 不增Bent history | 三次3×3 | R32/GTSO |

同一Preparation/Main/Filter/Resolve生成体系，无旧Fast并行链或质量自动选择。背景/几何/历史接受拒绝只作正确性，不增加积分tap。W/H始终是当前internal分辨率。未升18tap，质量改善来自估计覆盖、合法积累与几何重建。

## 生产顺序与空间产品

`Depth+Visibility → WeightedDepth → Main → Scalar Temporal → 固定空间Filter → Full Surface-Aware Resolve → Native → SSSR/FSR3`。

Preparation完整保留Intel FP32 Weighted View Depth mip0–4、padded16 reduction与2/4 storage执行档；不同于SSSR closest-value Hi-Z，不共享错语义产品。Main全率UV、NDC、radius/LOD与point-clamp floor逻辑mip不变。

Scalar每个低率2×2 cell只积分一个实际表面，preferred按提交帧固定四相位覆盖四个subpixel；背景选同cell固定候选第一个有效表面，不平均跨层depth、不增加Main工作。odd尺寸裁剪。Guide16B：x=完整源线性pixel，y=positive view depth f32 bits，z=11/11/10视空间normal，w=四方向2bit工作域edge+bit8有效。Main法线由实际全率四邻深度重建，不创建完整全率normal texture。Guide工作edge读取rate间距的邻接深度，避免把full1px edge误当work边。

Scalar移除3×3周期Latin。PBRT FastOwen算术移植用于独立pixel scramble的前两维Sobol64帧序列（完整映射见[来源账本](../porting/renderer.md)），固定每View成功提交帧相位，其他View不推进本View的序列，abort重试复用。不是每帧白噪声或随场景调预算。Directional仍保留原Hilbert/R2和完整Algorithm2，只有真实颜色时域consumer时轮换。

Scalar Raw为线性R16F，不提前power/floor或R8量化；AO Temporal保存线性累计，空间Filter后full Resolve精确一次`max(.03,pow(clamp(v,0,1),finalValuePower))`，最后一次`clamp(1-strength*(1-v),0,1)`。Directional原curve/codec保留，strength仍只在最后。

Filter固定3×3 Gaussian邻域，10×10共享signal+guide=3200B/8×8group，所有lane在越界退出前过barrier。权重为工作几何的双向平面、normal^16、双向edge连接与空间距离；不按AO差值把随机噪声当边保护，不跨不同平面抹AO。零可信邻域保持中心，不加多轮Blur。

Resolve每full像素固定四个低率候选，用真实代表源坐标计算空间权重。重建full目标位置/一侧连续depth导数的几何法线（单cross/normalize），资格为双向plane+normal^16+软edge连接；depth-plane超过四倍容差硬拒绝，edge只作软抑制，避免有效同面因量化edge0变白线。平面核为有限支持平方：`max(0,1-error/(4*tolerance))²`，tolerance=max(.002*radius, .002*viewDepth)，无exp长尾；normal^16用连续平方。四相位代表偏移进入坐标；Reference1:1直接整理，无四邻上采样。无可信同面仍neutral1，不能借错表面或伪造额外全率Main；薄几何当前代表缺失只能在之后覆盖帧获得，信息限制不隐藏。

## AO Temporal：真实输入、历史与拒绝

现有Native Seed写于Surface，AO在Surface前，不能读取同帧Seed。低率Temporal直接借VisibilityKey→当帧MeshletWork→published Instance；用guide全率实际depth位置、现有Seed已准备camera与实例`previous_from_current`重投影，支持刚体/非奇异仿射运动。法线用inverse-transpose变换，世界空间存history；位置用上一帧真实inverse projection/view恢复，验证上一帧表面plane距离，避免斜面仅因subpixel变动拒绝。

完整4×u32 lineage=(instance slot+1,lifetime generation,geometry generation,geometry slot)，不截断身份。四个bilinear候选逐个inside/valid/lineage/plane/normal检查，合法权重归一化。无previous位置的形变或dynamic_revision非零全部拒绝history；本实现没有逐顶点previous deformation输入，不冒称完整蒙皮/形变历史复用。新显露/背景/clip非法/运动无效/extent变化拒绝。

每像素保存mean、second moment、count、accepted weight于RGBA16F；合格同面3×3当前Raw估计min/max/mean/sigma，clamp历史到有界3σ envelope并保留small slack。clamp大幅变化时count≤4，处理动态遮挡造成的间接AO变化；正常count≤64、alpha≥1/64。统计在linear域，时域后才空间过滤，不把逐帧空间偏差再强行拉回history。没有修改FSR3拒绝/锁定/锐化规则。

## owner与事务

每View一个`XeGtaoTemporal`，共用设备pipeline/layout，不共享可变uniform/history。两组低率signal8B、guide16B、identity16B（80B/work pixel两角色总和），相机416B。frame准备时选择候选资源与read/write，command完成提交才换role，abort不发布；旧尺寸/device资源按last-use fence退休并登记账。mode/radius/units/power/strength内容变更、camera cut/world/scene切换、resize/render scale、off/unlit/empty、device loss接入原Renderer/View事务。AO off及Directional退休Scalar历史，无每帧额外submit或CPU读回控制。完整internal extent进入reuse条件，即使相邻odd尺寸ceil-half相同也不误复用。

## Native、FSR与调试

Native最终Scalar R8 float binding11/Lagarde，Directional R32 uint/Bent/GTSO和off静态布局不改；material min、diffuse multi-bounce、direct micro/VSM min、GI D 材质 AO 作用域、SSSR response/baseline同源保持。FSR3只重建已正确遮蔽的颜色，不承担AO积分/专用去噪。

真实debug：`ao-raw`=Main，`ao-temporal`=低率AO history，`ao-spatial`=时域后空间结果，`ambient-occlusion`=生产Full Resolve，`ambient-occlusion-temporal`=该AO灰度输入现有FSR3后的输出，`none`=最终着色。Raw/temporal/spatial为Scalar线性值，Resolve含curve/strength，不能直接比较它们的灰度当重复遮蔽。所有debug读生产resource，不造额外AO producer。

## Cost Card与范围

1080p Scalar transient逻辑23571840B，较V3 +1036800B（Raw/Filter各R8→R16）。低率history两组80×518400+416=41472416B≈39.55MiB，是本轮明确ADD；Guide/lineage保留完整精度/身份，不能仅算R8最终图。新增Temporal一dispatch、Main固定额外work-edge深度查询，Resolvefull4邻+几何normal读取；无新增atomics、private submit或大LDS。PSO设备期prepare，能力至少3 storage texture/6 sampled/2 scene storage buffer。实际pool alias与退休账单列。

理想稳定同面得到64帧12tap序列覆盖，冷启动/拒绝0%复用时仍付Temporal固定税，只使用本帧样本；50%复用约一半受益，100%也不减少Main tap，不宣称时域节省积分成本。加history是画质成本，不以相对关闭效果净提速作完成标准；挑战1.5–2ms未保证，实测与未达项只读执行记录。Reference非raytraced真值，不能把其差值命名物理误差。剩余边界包括新显露噪声、薄表面单代表不足、形变拒绝和最大64帧有效窗口的动态拖影取舍。
