---
id: contracts/bpp-product-work-abi
state: history
verifies:
  files:
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/gpu/GpuVisibilityKeyAbi.ts
    - engine/src/gpu/FinalPixelAbi.ts
    - engine/src/gpu/NativePublicationAbi.ts
    - engine/src/render/surface/NativeExecutionBins.ts
    - engine/src/render/reflections/SssrAbi.ts
    - engine/src/shaders/sssr_composite.ts
    - engine/src/render/rayquery/WorldRayAbi.ts
---

# B++ M0：Product / Work ABI 冻结（历史合同）

**2026-11-16恢复决定**：本合同不再定义当前生产ABI。Indexed Receiver、Recipe、Low Queue/Resolve和独立Seed已由本轮恢复撤销；生产按`ceb18015`的直接像素planar Receiver、原publication/bins/Temporal写域运行。以下“当前”仅指原B++记录时点，原记录不改写。备份`backup/bpp-e48c812f`保留完整实现；[恢复执行记录](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#production-recovery)说明源码与验证边界。

2026-11-16，基线 `ceb180152bdc6383c0134577dc64fd27e26266a4`。当前实现事实见下表；后半页为 M1～M3 施工合同，**尚非已运行的新 ABI**。不增加第二套 FrameGraph、通用 SurfaceRecord、历史 owner 或预分配产品。设计权威见[设计](../design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md)，状态和成本见[执行](../implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md#m0-results)。

## 当前物理产品与直接消费者

`P=W*H`；`Q=ceil(W/2)*ceil(H/2)`；`T=ceil(W/8)*ceil(H/8)`；`R` 为 unique `(programIndex,bindingSet)`。`S/T/C/A` 分别指 storage、sampled、copy、render attachment；buffer 的 indirect 单列。MiB 为逻辑字节，不是驱动 DRAM 或实际驻留峰值。

| Producer / 唯一 ownership | 产品 / Shape / Usage | 全部直接消费边界 |
| --- | --- | --- |
| ViewGeometry / final visibility | `rg32uint W×H`，8P，A/T/C；`depth32float W×H`，4P，A/T/C | ExecutionTiles、VSM demand/depth bounds、HZB、LocalLightWork、Sun、AO、GI Screen、NativeSurface、SSSR depth/finish、Cloud/Fog/Weather、OIT、Temporal/FSR3、Debug；实际边以 Lowering 的 read 为准 |
| NativeExecutionBins | 每 Route `32B` 元数据 + 每 Tile `12B` key/mask；默认 `R*(32+12T)`，scratch `4*(4+R)`；S/C/indirect | NativeSurface、VSM receiver fused 入口；dense 0/1 Route 无 queue；分类不再写Temporal产品，Finalize 写 count/args，Exact仍tile mask；M1窄Uniform Unlit域新增8B low tile/16quad掩码，每4tile一个64-lane组，开启时queue=R*(64+20T)、scratch=4*(4+2R) |
| GpuNativeMaterialPublication | 16B header + 每 material slot 32B directory + f32 constants；S | Native/Bins、coverage raster、transparent routes、WorldRay material leases；slot holes 显式 invalid，原子 publication/fence 保持 |
| OpaqueDirectionalLightPass | `rgba32float W×H`，16P，S/T/C；96B uniform | NativeSurface；M2用同native publication Recipe在geometry恢复前拒绝Unlit，仍全域neutral初始化；debug 通过 Surface 输出，普通 RGB 为未曝光 Rec709 solar irradiance，A 为 shadow，debug A=-1；M2 必须拆除 debug 数值别名后才能改格式 |
| NativeSurface | HDR `rgba16float W×H`，8P，S/T/A/C；background clear 后互斥 winner routes 写入 | SSSR opaque input、EnvironmentResolve、FSR3/bypass、Debug；无其他完整材质 owner |
| NativeSurface LowRateColor / Resolve | 仅有合格路由时半率rgba16float，8Q；S/T/A；a=0为本帧无效，Resolve只读取当帧low work并写互斥4点 | full HDR，包括代表点；当前仅严格Uniform Unlit，SSSR读取同一共享sample映射，默认Reference无分配 |
| NativeSurface / SSSR receiver writer | ABI v2：前P个u32为pixel→sample+1（0invalid），后P条interleaved half-vec4有界sample池：Base/可选Coat/Response/Baseline+flags；reserved=`P*(20+8L)`，L=1/2；S/C | `sssr_work_prepare` **以及** classify/intersect/temporal/spatial/finish 的 common binding、SSSR Debug；WorkPrepare/Intersect hit与origin/Finish/Debug均经同一映射读取，Exact每像素独立、low quad共享与HDR一致的sample；池目前预留P，不宣称quarter allocation |
| NativeTemporalSeed lifetime owner；Surface互斥Seed写域 | Seed `rgba32float` 16P、Response `rgba8unorm` 4P、Identity `rgba32uint` ping-pong 32P；S/T/C；共52P+272B view | Seed classify、SSSR current/previous identity 与 motion/response、FSR3 prepare、Temporal Debug；background/unresolved 写完整合法值；M1退出纠正：无low route时material写assigned、独立stage写unassigned；有low route时独立stage全域、material不写；每像素唯一writer |
| NativeTemporalSeed classify | mask `rgba8unorm W×H`，4P，S/T/C | Environment/OIT final masks、FSR3、Debug；response.z 不是空闲 confidence，现为 opaque/threshold/hashed class；mask.w bit0..4 与 hashed bit5 已占用 |
| SssrRuntime | `SssrWorkSurface` 24Q×2 history roles，8Q rays；per-lobe radiance/stats 32Q，shared raw/temporal等；full reflected HDR 8P；S/T/C/indirect | WorkPrepare→classify→intersect→prefilter→temporal→spatial→finish，finish 输出交 Environment/FSR3/Debug；低率 Trace 已存在，identity 借 full current/previous 映射 |
| SurfelGiRenderer / WorldRayScene | WorldRay ray32B/result48B/hit64B，status Hit0/Miss1/Unknown2/Stale3/Fault5；BLAS/TLAS/banks/coverage/immutable leases，S/C | SurfelGiIntegrator inline closest + secondary any-hit + hit material/VT；Exact query/picking 不得改为 proxy；Unknown/Fault 不等于天空 |
| SurfelGiScreen | candidates `400T` B；diffuse `rgba16float W×H`，8P，S/T/C | FindMissing 的 birth/keepalive→pool/grid；Resolve full-rate MSM4→Native binding17，值为未曝光 Rec709 `D=E/π`，不再除π |
| CloudView / FogView / WeatherEndpoints | Cloud low grid L/T 为两张 rgba16float；prefix/table buffers；Fog view froxel buffer；opaque endpoint **两张 full rgba32float** 共32P，S/T/C | Cloud/Fog/SSSR optical/transparent segment；endpoint 只交 EnvironmentResolve；未曝光 Rec709 L 与无量纲 RGB T，background identity L0/T1；每 product 自己的 view/world revision |
| NativeTransparency | FP32 accum16P、reveal4P、near8P、K=4 layer buffer、temporal receiver/depth；A/S/T/C 随产品 | EnvironmentResolve、transparent temporal/FSR3；不属于 opaque 2×2 rate 覆盖域，不能吞透明几何 |
| EnvironmentResolvePass | scene HDR8P、final mask4P、transparency mask1P；rgba16float/rgba8unorm/r8unorm，S/T/C | FSR3；HDR 乘 medium T 并加 L，只在此将 opaque/OIT/background 合成到同一曝光域 |
| Fsr3UpscalerRuntime | internal inputs→output `rgba16float Wo×Ho`；持久颜色/luma/accumulation histories；S/T/C | GPU Radiometry 与 Bloom **并行**读取 reconstructed HDR；Debug；bypass 不分配未消费历史 |
| GpuRadiometryPass | 1024-bin 4096B histogram，32B exposure state/role；S/C | Previous GPU P_t→Surface/Environment/FSR3/Bloom；adapted E_t→Present；successful submit 才换 history role |
| BloomPass | half extract/down/up rgba16float；full `bloom-hdr` 8Po，S/T | SurfacePresentPass（含 overlay）；M5 删除 full composite 需所有消费者同切 |
| SurfacePresentPass | swapchain；render attachment | canvas；SDR/HDR LUT、E_t/P_t 与 displayExposure，最终 display domain 不回流物理光照 |

## 新产品及 Work 的一页施工合同

| 字段 | 固定语义 / 编码要求 |
| --- | --- |
| resolution / actual coverage | full visibility 保留 W,H；low 为 ceil(W/2),ceil(H/2)，NPOT 不镜像虚构第4像素；记录 full extent 与 actual sample count，不用分配容量冒称实际工作 |
| pixelOrigin | 左上 origin，整数 full pixel `(x,y)`，中心 `(x+.5,y+.5)`；linear index `y*W+x`，不把 half coordinate 当 full pixel；C/X/Y 导数在真实代表 full pixel 定义 |
| rate / route | 仅 1×1 / 2×2；Route 为完整 u32 programIndex+bindingSet 的 immutable directory index，不截 identity；rate-class 分离 GPU-produced indirect count；无每 material instance dispatch |
| generation / materialRevision | Work snapshot 包含 deviceEpoch/viewId、ViewGeometry generation、Material publication identity/revision、extent/profile；跨 owner worldQuery/weather/light revision 由各自 owner 比较。不能用 hash32 当强身份或挤入 pixel 高位 |
| historyValid | 只接受上一成功提交角色；camera cut、resize、device loss、publication/profile 或 source 更新按依赖失效；abort/retry 不轮换 phase/role；低率值须区分 sampled 与 reconstructed |
| phys units/color/preExposure | Material/solar/IBL/GI source Rec709 未曝光；HDR 为 linear Rec2020×P_t；GI D=E/π；motion 为 jittered current-minus-previous UV + 正 view depth，FSR3 适配负责尺度/jitter；display E_t/P_t 只消费一次 |
| ownerLifetime | View scratch 到最后 GPU consumer fence；World query/cache retain 对应发布；FrameGraph 声明所有借入/写入/Debug deps。prepare→encode当前 command→成功submit commit→abort不提升→fence retire→loss清理；不单独 submit |

**候选最小 Work v1（M0 只定义，不分配）**：每 sample 一个 `u32 fullPixel`（4B）；route/rate 由 queue range 决定，generation/materialRevision 放 immutable snapshot header，不逐 pixel 重复。64B header = 16×u32：ABI, W, H, viewId, deviceEpoch, geometryGeneration, publicationRevision, profile, exactCount, lowCount, capacity, overflow, reserved×4；每 Route 48B = exactOffset/count/dispatchXYZ（word0..4）、lowOffset/count/dispatchXYZ（word5..9）、reserved（word10..11）；indirect offsets分别为routeBase+8与routeBase+28，均4B对齐。物理storage/indirect range须与计数offset一起验证，不能沿用旧32B元数据未定义padding。

Quad mapping 为 `u32[Q]`：0=全部 Exact/背景；1..4=代表 `(x&1)+2*(y&1)+1`，其余值拒绝；只允许完整相容 Quad 进入 low。单一 sample 池 worst `4P` B，mapping `4Q` B，low color `8Q` B；额外 Route 元数据独立计费。该布局只是容量下界候选，**没有证明 prefix/scatter/finalize 的执行成本**。若 route×P 的简单固定分区超限，须 bounded window/完整 admission，不能 clamp。Shader 内全局同步必须通过独立 dispatch 边界实现，不引入 A/B owner。

HDR writer：Exact 写 full HDR；low sample 写 half color；Resolve **写全部 low-owned full pixels（包含代表点）**，不读 full HDR；background clear 一次。禁止同时在同一 pass 读写同一 HDR subresource。每个有效 full pixel 只属于 Exact 或 Resolve。

Receiver：低率与 Exact 共享有界 pool；planar 24/32B payload 外另有 fullPixel/depth/identity 映射。Trace 固定 low/full profile 不因 Receiver exception 暗中增减；Finish 的每像素响应、Baseline 必须与该 HDR 的 Surface sample/权重一致。Q0 Exact 最坏需要 P 个响应，不能为“47.46MiB”承诺省略。无合格映射保留原 HDR，不能扣错 Baseline。旧 full planar 产品在 M1 全消费者同切时退休。

## 设备、容量和多 View

资源创建前以**实际 negotiated device**核对 storage textures/buffers、sampled textures、bindings/group、maxBufferSize/storageBinding、workgroup/shared、2D dispatch、texture extents；不能因本机8 storage textures 就默认5-output kernel可移植。M1退出纠正：material布局为HDR+3Seed共4 storage textures，独立Seed布局3个storage textures和8个storage buffers，运行时写域互斥；后续新增输出仍需按每kernel实际资源preflight；本轮不悄悄提高引擎最低能力。R8 storage 属已请求 texture-formats-tier1 的能力，不能只看数字 limit；缺 feature 使用明确设计的合法格式或创建前失败。RGBA32F load 使用 unfilterable-float，不要求 float32-filterable。

本机实际 limits/feature 原件在 M0 artifact，非通用默认。u32 counts/products先验证 safe integer 与0xffffffff；buffer各绑定独立检查；dispatch 超单轴须2D或window，不能截尾。1×1、193×129、全 Exact、多 Route 最坏仍完整。多个 View 的 transient/history **逐 view 相加**，新 View 先算 active+pending+fence-retired peak，预算不满足则明确拒绝/延迟 admission，不偷偷缩率；本轮不承诺固定 View 数或依据4GB猜可用VRAM。

候选队列/Receiver容量约束补充：在完整Quad降率且Exact/Low互斥时，每个可见Quad贡献4个Exact或1个Low，所有sample合计不超过P；独立挑选的SSSR点应复用同Quad已有Exact样本，或强制该Quad回Exact，不能另外无界增加Receiver。因GPU可见数不能同帧回读，按P预分配的统一池只减少实际生产/读取工作，不保证物理分配缩小。按Profile静态缩小容量必须有完整最坏域证明；M1不得将样本数缩小冒称显存分配下降。64B header与48B Route只定义字段，不证明无分区浪费的并行分配器已实现；实施可复用现route-tile表达，按真实shader布局更新本合同。

规范核对（2026-11-16）：[GPUWeb当前格式能力与limits](https://gpuweb.github.io/gpuweb/)、[MDN Tier1格式说明](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/createTexture)。运行支持以本机negotiated feature/limit及真实创建验证为准，不用版本号推断。

M1 Recipe局部实现更新（2026-11-16）：32B材质directory word6现为geometryNeeds低16bit/gradientNeeds高16bit，word7为NativeMaterialRecipe feature与实际publication flags；CPU accessor/WGSL NativeMaterialDirectoryEntry.recipe同步。Recipe与版本进入Program key，MaterialRevision仍原owner更新；没有新增buffer/binding，后续Work/Receiver候选尚未实现。
