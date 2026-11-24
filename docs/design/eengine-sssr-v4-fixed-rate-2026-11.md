---
id: eengine-sssr-v4-fixed-rate-2026-11
state: current
verifies:
  files:
    - engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts
    - engine/src/render/assets/sssr/source.json
    - engine/src/shaders/sssr/sssr_work_prepare.ts
    - engine/src/shaders/sssr/sssr_classify.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
    - engine/src/shaders/sssr/sssr_temporal.ts
    - engine/src/shaders/sssr/sssr_spatial.ts
    - engine/src/shaders/sssr/sssr_composite.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/pipeline/RendererCore.ts
---
# SSSR V4 固定工作域设计

2026-11-05，基于用户提供的 `EEngine_SSSR_V4_FixedRate_Design_and_Execution.md`，开工 HEAD `d0426676faba5a0b220e00210457291c0fe3c2ac`。实现与集中验证只读执行记录（历史归档 `6c526446:docs/implementation/eengine-sssr-v4-fixed-rate-execution-2026-11.md`），来源见[SSSR manifest](../../engine/src/render/assets/sssr/source.json)及[来源账本](../porting/renderer.md)。

## 决策与产品闭包

2026-11-14续作：固定low/full工作率不变，增加显式Q1粗糙度路由。有效截止为`min(maxRoughness,roughnessFadeEnd)`，后者默认0.55；各lobe在有效感知粗糙度的9/11到1区间平滑退出，Native同步加权response与可扣除IBL baseline，HDR仍含完整原IBL。没有新增adaptive/variance/copy或稀疏denoiser。当前设计与收益状态见原生性能重构N2（历史归档 `6c526446:docs/design/eengine-native-scale1-performance-reconstruction-2026-11.md`）及其执行记录，不由本文件复制阶段状态。

公开设置只有 `reflectionResolution: "low-rate" | "full-rate"`，默认 low-rate，取内部渲染尺寸 `ceil(W/2) × ceil(H/2)`；full-rate 使用 W×H。设置固定生效，不读取 GPU 时间、帧率、方差决定工作率。不保留旧 quality/varianceThreshold 转发、不实现 Adaptive、例外队列或第二套降噪器。两档各有效工作像素最多一条 GGX 主射线；只有无需求裁剪。

Native Receiver 继续全率生产半精度 base/coat guide、材质 response 和已选择环境 baseline。SSSR 不重新求 BRDF，不借用 FSR3 color history。完整流水线：

```text
Final full reverse-Z → full R32F hierarchy
Full Native Receiver + full Identity → rate WorkSurface
WorkSurface → fixed Classify / bounded ray compact → indirect GGX+Hi-Z TraceRaw
TraceRaw + Seed/Response + previous WorkSurface/Identity/history
  → rate Temporal accumulation → fixed nine-tap Spatial → next rate Radiance history
Full Receiver/Identity/Depth + rate Radiance/WorkSurface → full HDR replacement
```

现有 HZB 为半率 `rg16float`、可见性 min/max 历史，尺寸/精度/执行点与反射 full R32F reverse-Z 最近值不等价；本模块保留一份 SSSR 自有七级以内层次，计入实际内存及耗时。没有为省纹理改变遮挡语义。

## ABI 与表面映射

`SssrAbi.ts` 是 stride/uniform/WGSL 结构来源。WorkSurface 每工作像素24B：u32 full pixel、f32 reverse-Z、两个 packed half4 guide。当前/历史完整128-bit身份分别按各自的精确 pixel 从 Native current/previous Identity 借读；不复制身份纹理、不截断身份。双缓冲 WorkSurface 在 Prepare 写 next，在提交后换 readIndex；已提交历史从不被 encode 中止覆盖。

2×2 footprint 固定枚举真实像素：优先有需求，再按相同精确身份及法线 cohort 支持数选择，同支持数取最近 reverse-Z；完全相同取首像素。无跨层平均、无轮换相位、无额外全率工作。Full-rate 退化1:1。射线队列8B/工作像素，完整32-bit索引、reserved=0。容量不溢出；以每像素最多一条保证队列界。count[0] rays，count[1] 非空逻辑8×8工作 Tile；没有 Tile queue。indirect只有12B，二维dispatch按上界创建前准入。

## 算法与质量合同

Trace保留固定 AMD revision 的 Heitz GGX VNDF、层次推进、128步有界退出、NPOT保守深度、thickness/self-hit/backface/border验证、独立R32F endpoint length和命中confidence。Miss的环境采样和Hit混合完整定义；全域raw先清零，eligible每像素追踪覆盖，invalid=-1 endpoint不冒充有效零。

新 Temporal 是用户授权的 Local V4 算法，不宣称保留旧 FidelityFX三阶段：固定3×3当前矩（共享10×10颜色halo），surface motion与virtual hit两候选，各四tap geometry-first资格（完整identity、previous depth/normal/roughness、finite signal）；只有几何合格才取历史颜色/统计。Motion严格 `current_uv - previous_uv`，深度用Native seed.z预期上一帧深度，GPU P_current/P_previous缩放信号；低率候选权重用旧代表真实pixel中心计算。颜色以2σ box裁剪、sample count最多32、稳定系数0.8+0.18×setting限制，统计保存归一化luma一二阶矩/variance/count。重置、无效motion、response reset、身份/几何失败均不积累。

Spatial固定九tap3×3，无自适应半径/跳档。8×8组协作加载100×vec4f颜色halo（1600B），权重取同identity、view-plane误差、normal、roughness、variance/luma和confidence，不改变采样数。直接写next Radiance history，无Raw→History全图copy。Temporal scratch与history是不同纹理，未发生同pass读写别名。

全率Finish固定2×2 joint bilateral：同完整身份、连续深度、对应lobe normal/roughness资格、confidence加权。缺任一所需lobe合格样本时保留当前HDR原值，因为Native baseline是合并产品，不能只减一半不匹配baseline。合格时按Rec709 incident×Native response转Rec2020×P，执行 `HDR + strength × (replacement − NativeBaseline)`，只替换一次。Finish不写几何历史。Low-rate薄物体/亚像素镜面可能因无代表样本保留环境；手动full-rate提高空间采样，不声称两档数值等价。

## 所有权、能力与生命周期

`SssrRuntime`仅拥有RateWorkset/History、full Hi-Z/noise；Receiver、Identity、Seed/Response、exposure/environment、full输出由真实生产者借用。一个ordinary frame encoder/submit，沿用 prepare→encode→commit/abort、GPUCommandContext attachment、CompilationQueue、FrameGraph宏依赖。切档/resize/lobeCount替换完整candidate；history key包含rate、roughness/thickness/world scale/stability，strength只影响合成。View/camera cut/AO publication由现有Renderer reset事实传入。

创建前检查texture/buffer/binding/dispatch/uniform/shared限制及active/candidate/retired ceilings，分配失败显式错误，无降档。旧资源按最后ordinary fence退休；prepare队列上传但未提交的candidate在abort时仍等上传fence。Device loss退还active/candidate、拒绝未来prepare，不发布失败帧历史。

## Cost Card（实现公式，不等于实测改善）

令P=W×H、Q=workW×workH、L=1或2、D=full R32F mip bytes、N=819200。

- 每Lobe：两份RGBA16F Radiance + 两份RGBA16F statistics，共32Q。
- 共享：双24B WorkSurface=48Q；Raw/Temporal=16Q；R32F length=4Q；ray queue=8Q，共76Q。
- owned实际（借用输出）：`(32L+76)Q + D + 544L + 20 + N + 4`。最后4B是dummy diagnostic。
- conservative admission再计全率8P输出预留及24/32P借用Receiver；capture按需8Q、diagnostic按需4P。Texture/Buffer API实际descriptor由ResourceAccounting核对；retired和candidate另计，不宣称全部÷4。
- Prepare工作固定4候选×最多4支持比较；Trace每eligible工作像素一ray、每ray≤128层次步；Temporal固定9当前+两组4历史候选；Spatial固定9tap；Finish固定4工作样本/全率像素。无本帧readback控制，无独立submit，无额外全率copy。
- Ideal/expected/worst：Q在low为约P/4、full为P；可裁剪ray为0..Q/Lobe，Temporal/Spatial仍完整Q，Finish完整P，full Hi-Z固定D。Command数在七mip且双Lobe时20（旧21），单Lobe15；主要收益来自工作域和带宽下降，不能以少一pass冒充净收益。
- 内存优化0/50/100%ray活跃都保留有界队列capacity；不是按活跃数动态分配。Low-rate是用户选定质量/能力档，性能目标SSSR Mean≤10ms为工程目标，真实Owner/Span/FPS及热状态只按最终集中实测报告。

## 来源选择与边界

AMD FidelityFX SDK `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，MIT；Trace/noise保留已核源码内核。旧denoiser/source文件hash留manifest追溯，生产三阶段直接删除。Wicked Engine `d2fa9019e315ba69f20a3330a59036ddb45d0120`，MIT：实际读取ssr_raytraceCS/ssr_temporalCS/ssr_upsampleCS；其half domain和motion/virtual候选用于比较，cheap/expensive与variance radius不满足本次固定预算，未移植其完整profile或复制其代码。新的Prepare/Temporal/Spatial/Reconstruction是Local集成与算法，由GPU独立数值/生产consumer验证，不冒称上述donor降噪adoption。
