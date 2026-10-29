---
id: eengine-ao-lighting-consumption-execution
state: current
verifies:
  files:
    - docs/next-design/eengine-ao-lighting-consumption-2026-10.md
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
    - validation/labs/ao-lighting
    - examples/shared/ao-lighting-material-probe.ts
---

# AO 光照消费实施计划

> 2026-10-30用户优先启动SSSR重构设计，本模块暂停；当前authority从workstream读取。以下原始实施状态、失败与未完成项保留，不自动继续第二单元，也不追认整体接触观感完成。

唯一目标/算法决策见[AO 光照消费设计](../next-design/eengine-ao-lighting-consumption-2026-10.md)。这是本模块实施时的单一执行入口；阶段只按实际 owner 闭包组织，不建立过多小阶段或平行状态页。开始执行后按当时源码重新读取 owner 与 direct consumers；设计稿不证明代码已切换。

## 单元 A · AO→间接镜面消费与 SSSR 闭包

**范围**：在现有 scalar AO、Native Surface 与 SSSR owner 内完成 base/coat IBL 与 replacement consumer。无需修改 XeGTAO producer/Main/Denoise；不新增常驻资源、AO history、pass 或 submit。

1. 先确认当前 branch/dirty worktree、Native Surface 输入域与直接 consumers；核对 Filament fixed pin 的 Lagarde scalar、opaque IBL、clearcoat、SSSR signal consumption 和 `computeMicroShadowing` 精确源函数/许可证。记录 Local / Reference / Adopt / Adapt 映射，不把历史 V3 `specular_ambient_occlusion.ts` cone helper 当作 scalar helper。
2. 在 `specular_ambient_occlusion.ts` 增加 Lagarde scalar helper；在 `native_surface.ts` 用 base AO + base NoV + base perceptual roughness 调制环境 base specular，以 coat AO + coat NoV + coat perceptual roughness 调制环境 coat radiance。Diffuse multi-bounce 保持且只应用一次；direct、emissive、sky 不接 screen GTAO；SCGI 置信混合维持设计规定的遮蔽策略。代码切换要覆盖普通 IBL 与物理 sun diagnostic/profile 分支，确保分量观察准确。
3. 在同一 receiver 发布中把相同对应 lobe AO 因子分别纳入 SSSR response 与 baseline。Receiver ABI、half packing、lobe selection、SSSR trace、pre-exposure/颜色域和 composite delta 方程保持。不能只调环境 baseline 留 traced response 不同，也不能用“数学相消”忽略 hit radiance 的语义；遵循设计中将 AO 定义为 receiver lobe 的接收端响应这一明确选择。
4. AO内容键变化在 SSSR enabled 时进入 `reflectionReset`/等价 rejection；仅成功提交后更新 AO/SSSR committed state。审查 material/scene publication、camera/extent、abort/retry、SSSR 开关与 device recovery 状态，保证没有旧 AO 下的反射 history 跨配置被接受。
5. 集中验证：Lagarde 独立 CPU/WGSL oracle（AO=1/0、中间值、NoV/roughness全域、finite/clamp）；Native Surface oracle 覆盖 base/coat 分离、AO neutral equivalence、材质 AO×screen AO、physical diagnostic profiles、direct/emissive隔离；SSSR receiver oracle覆盖 response/baseline各恰好一次、neutral equivalence、replacement==baseline 零 delta、半精度 packing、不同 hit/miss/traced signal 下无接缝趋势；reset 合约覆盖 AO 参数变化、提交/中止/重试/camera/resize/device epoch。

**单元边界**：生产 GPU consumer 已闭合、旧行为没有第二 owner 或 adapter、错误与失败已分类修复后，再进入单元 B。需要证明数学和实际 renderer 闭包，不以 shader 字符串断言代替 GPU 行为。

## 单元 B · Dungeon 与 living-room 最终画面及成本闭合

**范围**：保持正式生产链和所选 AO quality/settings，使用实际 cooked Dungeon 和 living-room 两个材质/光照分布不同的场景做分项对照；不可用缩小场景、合成 AO、debug screenshot 或 altered production fallback 代替。

1. 固定真实设备、commit/build、分辨率、相机、曝光、环境和参数；串行 GPU jobs。每场景至少检查凹槽/接触 diffuse、rough/smooth metal、clearcoat、AO on/off、SSSR on/off、screen/material AO 组合，并捕获 direct/env diffuse/env specular/coat/SSSR miss-hit receiver 的真实输出。
2. 通过现有 debug-only profile 或 RenderDebugView diagnostic seam 观察分量；诊断输出只在选中模式创建/写入/销毁，不为普通帧添加常驻全分辨率 sidecar，不重复执行完整 Surface shader。确认诊断 shader/profile 与正式消费相同的 producer/参数。
3. 在 AO on/off、SSSR on/off 下检查最终输出和局部差分；AO 影响应该落在目标环境间接 lobe，VSM/direct-only 与 emissive 不被误调制；AO changed 后观察 SSSR history reset/rejection 与稳定后恢复。效果比较不设置拍脑袋平均阈值，须报告分区/材质/分量差与明显失败场景。
4. 建立改前/改后真实 GPU timestamp：Native Surface、SSSR trace/reproject/resolve/composite；同设备同场景同设置、预热后串行对照，保留实际中位与高分位及温控/时钟身份。说明新增每 pixel ALU、shader compile/variant 影响；不宣称净提速目标。
5. 单元关闭前 architecture review，并跑直接相关 build/typecheck、明确 oracle、GPU producer→consumer与 reset/lifecycle tests、Dungeon/room实际场景与资源/成本检查。记录原始失败分类，失败需局部修正并重跑受影响检查；未执行/设备受限验证明确归属，不冒称通过。关闭后停在下一 owner 边界，不自动启动 material micro-shadowing、bent-normal、SCGI rewrite 或整 Renderer FPS qualification。

## 未启动事项与入口切换

- direct material micro-shadowing：仅作为未来独立方向；本单元不对 screen GTAO 增加 direct consumption。
- bent-normal AO：现有 cone helper 需要真实 bent-normal producer；本单元没有该产品，不启动。
- SCGI 方向/近场遮蔽改造：本单元维持已有 confidence blend，不扩大范围。
- 整体 Renderer 正式画质/性能资格：保留最终集成；本单元只完成必要实际消费与粗粒度直接成本确认。

用户已连续授权单元 A → B；`workstream.authority/currentSlice` 已导航本模块。详细实施状态只记在本文，不因 commit 自动关闭单元。

## 单元 A 实施结果 · 2026-10-29

生产接线与数值/生命周期闭包完成。初次提交 `d6d72ccc` 仅为接线，不是完整验收；本次补齐 SSSR production fixture 的 FSR3 `prepareFrame(command, input)` 入口，不恢复已退休 NativeTemporal。fixed-pin 复核纠正初稿 roughness 域：helper 将 perceptual roughness 平方一次，对齐 Filament `surface_shading_lit.fs` 的 PixelParams 输入。

- `specular-ao`：真实 NVIDIA Turing 非 fallback GPU，432 组含越界 clamp，独立 CPU double 与生产 WGSL 最大误差 `9.5198513e-8`；AO=1 精确中性。
- `sssr-production`：每组 1752 个真实 base/coat receiver，screen-only、material-only、min 组合、neutral roundtrip、AO 参数 abort/retry、physical IBL 与 direct-only 隔离均通过。读取生产深度反投影 view direction、真实 r8 AO 和 half-packed normals，独立计算各 lobe factor；response 最大误差约 `0.000402`，baseline 与最终 delta replacement 继续按既有 half/color 精度预算逐像素检查。保留 bright-hit 移动/离开、debug、resize、开关、Product/MASK、1080p 容量和 device recovery 原验证。
- `native-surface-production`：真实 GPU 通过。prepared/resident 比较保留 AO，关闭 FSR3 冻结 AO noise phase，并在全部固定采样比较结束后恢复；没有关闭 AO 或放宽 `0.002` 比较预算。完全遮蔽且无 direct 的 lit pixel 可以为零，检查 finite/nonnegative 及每个 lit material 确有 radiance，而非错误要求每个 pixel 必须正数。
- `npm --prefix OEngine run typecheck`、新鲜 `build:test`、`native-surface-lighting` 4 项通过。原始失败及重跑保存在 `.local/validation/ao-lighting/`：旧 fixture 入口、异步 PSO deferral 未触发注入、恢复 FSR3 自动重开 jitter 导致近裁面覆盖比较失配均属 fixture 根因，已修复，不吞失败。

架构复核：无新纹理/buffer/binding/pass/submit/history，receiver 仍 32B；base/coat factor 各消费一次，direct/emissive 不读 screen AO；SCGI confidence blend 不变。material `entry.value_revision` 进入 Native identity，SSSR surface taps 比较完整 identity；virtual-hit 仍按上游 normal/alpha/depth 策略，不把接收端 AO 当作 hit 光源遮蔽。AO 内容键只有成功提交更新；abort 不推进 SSR phase/key，retry 拒绝旧历史后恢复。

单元 B：继续实施真实场景分项诊断、像素与成本检查；此处不提前标记完成。

## 单元 B 实施记录 · 2026-10-29

**状态：生产接线、Dungeon 数值/组合观察与粗成本记录完成，但用户要求的最终接触观感尚未闭合，单元 B 不关闭。用户随后授权暂不使用客厅，缺失客厅资源不再作为本轮推进的阻塞。**

- 分项观察沿 `PhysicalEnvironmentState → FrameProgramLowering → SurfaceV4 → NativeShadingView` 传递，复用既有 16B view uniform 的最后一个 word，选择同一 Surface invocation 的既有 HDR 输出。authored/physical IBL 共用该选择，base/coat-only 同步限制 SSSR receiver lobe；没有新全屏产品、资源、pass、submit、history 或模式 program variants。
- Dungeon 与客厅面板增加 base/coat/emissive 分量；客厅增加 SSSR 开关并更正旧“AO 只影响漫反射”提示。只在显式 `?aoLightingValidation=1` 暴露宿主观察引用；readback、截图与时序采样均由独立 `validation/labs/ao-lighting/scenes.mjs` 驱动，不进正常帧。
- 原始 Dungeon 无激活的 clearcoat，原材质 coat=0 不能证明 coat consumer 正确。显式 `?aoLightingMaterialProbe=1` 在 immutable publication 前保留完整场景/图/采样，加入默认 0 的动态观察输入；压力态切 roughness=.2、metallic=1、coat=.8、coat roughness=.35、material AO=.6。该态仅补足真实全场景的光泽金属/coat 观察，不冒充原资产属性。成本测量前重载不带该参数的正常场景，因此不把压力图的动态 mix 税计入正常生产数据。
- 分量求和发现真实实现缺陷：`profile.localLights=false` 原来把带 emissive 的 local-light helper 一并裁剪为零，导致 lit 材质自发光丢失。现在该路径直接保留 emissive；direct-only 与 emissive-only 无减法消去地分离，正常 all 模式的 emissive 只输出一次。原失败保存为 `.local/validation/ao-lighting/scenes/after/failure-missing-emissive.json`，不放宽逐像素 half 精度求和预算。
- 前序 fixture 失败同样保留：运行期改 `appearance_definition` 不会重发 immutable graph，不能产生真实 coat；已改在 publication 前构建观察图。错拼 `/@fs/` 动态导入路径属于宿主错误，已修复。所有失败不追认为通过。
- 跨帧逐像素分量求和又暴露输入域问题：固定相机/曝光/材质时，等深度重叠三角形仍可能交换 raster winner。真实 readback 捕获 3 个变色像素，其 depth bits 均不变而 VisibilityKey 改变，例如 pixel 311723 的 `419431514 → 512`，depth 同为 `975405131`；原失败保留为 `failure-coplanar-winner-drift.json`。宿主现读取真实 VisibilityKey/depth/完整 MeshletWork，按 ABI 解码 primitive、instance、geometry、meshlet、material、profile/flags 的完整语义，不把 frame-local queue slot 当身份，不截断/hash。分量求和和 direct/emissive 隔离仅对同一真实 receiver 做原精度检查，显式报告 changed-winner 数；全屏/12 分区原始差分仍包含全部像素，没有删除场景或渲染工作。GPU-completion fence 用于诊断状态切换，不增加 production submit；不能把“等待 submitted frame count”当作完成边界。

### 固定条件与成本采样边界

RTX 2060 SUPER / NVIDIA Turing，driver 610.88，Chrome 156.0.8078.73，非 fallback，1280×720。Dungeon 固定相机 `17.04724855710812,4.370773084056567,-15.335289432684998 → 5.283731592338998,-0.6649391345019048,-10.354894081612958`，固定曝光 5，VSM 开启，Bloom/aerial 关闭，High18、radius=1m、strength=1、power=2.2、denoise=1。像素比较关闭 FSR3/jitter 以固定采样相位；另检 FSR3+AO+SSSR 组合。直接读取实际 HDR，不拿 tone-map 截图替代数值检查；12 个屏幕分区记录均差、RMS、最大差与变暗/变亮数。

成本使用正常原材质，AO 开，SSSR 关/开，FSR3 Native AA 开；每态预热 80 帧，再捕获 48 帧（另 8 帧 capture warmup）。改前以 Vite 验证专用 pre-transform 固定 `3b4c1822` 的 native Surface/local shader 源，不改工作树或加入 production A/B branch；其余宿主/场景/设置一致。`costs.mjs` 按每帧的 scope+occurrence 区分两 lobe 的 classify/intersect/reproject/prefilter/resolve 以及 composite/snapshot，不把不同 dispatch 混成一个 scope 平均值。保留 GPU 温度、core/memory clock 与功耗；未锁频且不是整 Renderer 正式 PERF，不据小差值宣称提速。

Cost Card：A 的 base/coat 各有限 clamp/dot/roughness square/exp2/pow 与 response/baseline 标量乘法；B 增加 uniform 模式判断，正常 all 路径不增加材质样本，不重算 Surface，零新增 bytes/atomics/barriers/dispatch/pipeline/工作集，SSSR receiver 保持 32B/像素。诊断 readback 仅验证时按一张 rgba16float HDR 申请 staging，map 完即销毁；不是生产常驻成本。

补充观察输入的 staging 为 VisibilityKey/depth 各 4B/像素、完整已协商 MeshletWork queue 和 4B pre-exposure；map 后销毁 GPU staging，宿主保留 CPU snapshot 供跨捕获身份比较。它们只在显式验证捕获时创建，正常生产帧不分配、不读回；成本采样先重载页面，全部捕获插桩不存在。

### Dungeon 与生产回归实际结果

最终 `dungeon-common-winner.log` / `after/dungeon.json` 通过，HTTP/page/GPU 错误聚合为空且正常 dispose。AO-off/on 分量求和分别检查 2,600,904 / 2,600,907 个同 receiver lit RGB 分量；最大 absolute half 求和差均 `0.00408935546875`（高亮 emissive 像素），按原 `max(2^-20, abs(H)*.0025)` 逐分量预算通过。off 跨分量有 1 个 changed-winner，on 为 0；repeat 原始差异也准确落在一个 depth 不变的 winner 交换像素，而非同表面数值漂移。没有为了该结果放宽 half 容差或删除任何场景像素。

原材质平均 working/pre-exposed HDR（每 RGB 分量）约：all `.180748184 → .179968536`，diffuse `.046180039 → .045584070`，base specular `.009030843 → .008847216`；direct `.123390136`、emissive `.002145990` 均逐像素完全不变，本轮 AO 对照的这两项 changed-winner 也均为 0。原始全画面最大差：all `.68359375`、diffuse `.16546631`、base `.56835938`，不是“最终没接 AO”。原始 coat=0；完整场景压力态 base/coat 最大 AO 差分别 `.34277344 / .60546875`。SSSR 最终 HDR 原始最大差 `.626953125`，并捕获 FSR3 Native AA+AO+SSSR 最终画布和 temporal evidence；不拿 pre-SSSR Surface H 冒充 corrected HDR。

- 新鲜 engine `build:test`、engine typecheck、两个示例 typecheck、5 项 `native-surface-lighting` contract 通过。
- `native-surface-production` 在最终生产 shader 上通过，原 publication/coverage/resize/abort/retry/device recovery 等语义保留。
- 增补后的 `sssr-production` 通过：独立 GPU fixture 的 1738 个 lit pixel 满足真实分量求和（max `.0004711151123046875`），base/coat-only 只发布对应 receiver bit，保留与 all 模式逐位相同的 AO response；diffuse/direct/emissive 不发布镜面 lobe。此前 A 的 scalar、AO min、neutral、history abort/retry、反射 replacement 与 lifecycle 检查继续通过。结果 `sssr-unit-b-diagnostics.json`；其余原始回归 `native-surface-unit-b-emission.json`。
- `build:dungeon` 初次失败发现另一个旧清单断引用：`assets/cooked` 指向不存在的 directory/receipt hash。按同一纹理输入目录内唯一现存发布恢复根引用，未重编码/删图；完整 `scenePackageFiles` 校验 25 products、828 files、15,046,318 bytes 后重跑 build 成功（12.93s）。本机原有 playground 清单修改保留，完整校验 25 products、829 files、15,352,306 bytes；未混入 A 的提交。该资源修复提交 `72c86e03`。
- architecture review：单一生产 owner、原 32B receiver、原 all 分支数学与 scene publication 事务保留；新增诊断不进入 IBL cache key、不按模式分配 shader variants。唯一额外正常行为修复是无 local provider 时不再丢 emissive，不是 AO 对直接光/自发光的调制。

以下为本轮最终捕获的粗成本（ms，48 帧；改前/改后均原材质、AO on），完整原始值见 `scenes/cost-summary.json` 及对应 raw capture。保留所有长尾，没有剔除异常帧：

| GPU stage | Before P50 | Before P95 | After P50 | After P95 |
| --- | ---: | ---: | ---: | ---: |
| Native Surface，SSSR off | 2.077248 | 2.132096 | 1.855520 | 5.708608 |
| Native Surface，SSSR on | 1.919520 | 2.241376 | 1.973472 | 5.917984 |
| SSSR depth/noise/args | .096704 | .107680 | .098272 | .826784 |
| base classify | .155648 | .160544 | .155680 | .159040 |
| base intersect | .043584 | .047104 | .043968 | .047104 |
| base reproject | .050976 | .059392 | .051488 | .054944 |
| base prefilter | .033312 | .035840 | .033440 | .035136 |
| base resolve | .030208 | .030944 | .030720 | .502688 |
| coat classify | .155296 | .157696 | .155936 | .158016 |
| coat intersect | .023584 | .024896 | .024032 | .024704 |
| coat reproject | .023136 | .027072 | .023520 | .024576 |
| coat prefilter | .024000 | .028864 | .024480 | .025600 |
| coat resolve | .024032 | .030816 | .024576 | .030720 |
| composite | .119872 | .125408 | .119712 | .795680 |
| snapshot | .113312 | .114944 | .114176 | .776768 |

Before 温度 59–62°C / core 1470–1935MHz，After 67–68°C / core 1920MHz（memory 均 7000MHz）。After 多个无算法改动的阶段也出现长尾；这是未隔离的桌面 WDDM/调度/热状态观察，不能仅靠这些数字断定根因或把较低 P50 宣称提速，亦不能把高 P95 隐藏。该轮包含正常 no-local emissive 修复及模式分支，不能将全部差额归给 Lagarde kernel。正式同条件性能资格仍未完成，不以粗采样宣称已取得；本模块功能允许有界必要 ADD。

### 客厅资源阻塞

实际启动报 `assets/cooked/scene.materials.json` HTTP 404，目录不存在；预期源 `examples/assets/living_room_2_extended.glb` 也不存在，故不是 shader/cook 参数错误，也不能仅重启 Vite 修好。源 SHA256 必须为 `ca63016604a24a317ed452c7194bbcc3fb7f7c3af2f233a933ba9027aa7e758e`，派生 hash 与四个透射材质适配继续以既有 scene-info/cook 脚本为准。不下载名称相似模型、不缩小或替换客厅，不以 Dungeon 和 oracle 代替本条验收。原失败 `.local/validation/ao-lighting/scenes/after/report-living-room.json` 保留。待提供原 GLB 或完整 cooked 闭包后，运行既有 `cook:ao-room`（若提供源），再串行执行客厅 after/before 场景及 build，核对分量、材质/屏幕 AO、SSSR/FSR3 和成本后才能关闭 B。

`build:ao-room` 同样明确失败在缺失清单，TS/模块变换已通过，不能将其登记成 build 成功。搜索 D 盘与用户目录未找到原文件；发现的 `D:/data/opensourceModel/室内场景/modern_living_room.glb` hash 为 `692586d9695b6a88098ccbeffe2cf2d7a6a2a5fc30014d7121c6ce6465bbc79e`，不是该源，因此未替换。尚欠的是客厅真实资源及其完整验收，不再自动启动其它模块。

### 用户画面反馈后的接触区域复核

用户随后明确暂不使用客厅，继续追查 Dungeon 的“AO debug 强、final 弱”。此前数值接通不等于观感完成；本节修正验收判断，不追认客厅通过，也不以缺资源解释当前 Dungeon 的问题。

独立 Chrome / 同一完整 cooked Dungeon，另选近距离木桶接触机位 `14,2.5,-11.8 → 15.7,.8,-9.5`（不是用户截图的精确相机），1280×720、曝光 5、原材质、High18/radius1/strength1/power2.2/denoise1、SSSR/Bloom 关闭。先关闭 FSR3/jitter，直接读取真实 Surface HDR 并分项；再恢复 FSR3 Native AA，捕获最终与 AO temporal 视图。原始结果位于 `.local/validation/ao-lighting/contact/`，不是正式性能资格。

- VSM 关闭时，整帧 direct HDR 均值 `.382121820`，all-off `.464108735`、all-on `.462570095`；direct 约占 82.3%。不是 AO producer 全断，也不能据此宣称最终画面充分。
- 桶底地面 `(700,272)`：screen AO `.407843`，all HDR `.347900391 → .336751302`，仅降低 3.20%；direct `.305989583` 占原 all 的 87.95%。diffuse `.033086141 → .024200439`，base specular `.008823395 → .006462097`，二者确实消费 AO，但只影响这一像素较小的环境光份额。
- 另用仅独立验证服务器生效的源码插桩，将 diffuse-only 输出替换为 `material.occlusion / screen_ao / min` 并绕过颜色域/曝光变换，读取相同真实材质求值；该输出不冒充未修改生产 HDR。桶底 material AO 约 `.55664`，screen AO 约 `.40771`。`(700,300)` material `.80127`、screen `.81152`，`(950,245)` material `.57275`、screen `.58789`；后两者取 min 后与关闭 screen AO 相同，真实 production diffuse/specular/final 也完全不变。即 AO-off 并非“全部 AO 关闭”，材质 AO 已存在；不能拿 screen-only debug 的黑白对比直接预测增量。
- 同机位开启 VSM 后出现清楚的物体投影遮挡，例如 `(950,245)` all 从无 VSM 的 `.355305990` 降为 `.062296549`，但该点 GTAO 的增量仍为零（material min 已主导）。VSM 并非使 AO 变强，而是补上另一份直接光可见性。不能把所有接触位置都承诺为开 VSM 后已解决，也没有在本轮完成 VSM bias/接触精度审计。
- FSR3 关闭时问题已存在；恢复 FSR3 后同样复现 debug 强而 final 弱。因此没有证据把此次主要问题归因于 FSR3 丢掉 AO。浏览器 pageerror 聚合为空。

本轮未改变生产 AO 公式、资产或光照默认值。结论：A 的镜面消费遗漏修复是真实但不充分的；原设计不能被解释成对“强直射且关闭阴影时仍获得明显接触落地感”的承诺。后续应先明确最终光照/直接阴影目标，按 direct/env/material-screen 增量分别验收；不能直接把 screen GTAO 乘最终 HDR，不能静默将 min 改乘法，也不能仅拉大 strength 后宣布完成。若目标要求 VSM 关闭时依旧生成明显的直接光接触遮挡，需要另行明确方向性 contact-shadow 或艺术化 direct-AO 策略及成本/适用边界；它不是本单元现有 scalar IBL 消费公式的无行为变化修复。

### Dungeon 默认开关与 XeGTAO 调参面板

按用户后续明确要求，仅此示例默认 XeGTAO 开启、VSM 关闭；VSM 仍可手动开启，不删除能力或修改引擎全局 shadow 默认。面板、效果列表和 AO 调试视图统一显示 XeGTAO；机器报告保留既有 `renderState.gtao` 字段，避免破坏现有观察脚本。三处直接操作面板的 temporal lab 同步采用新的 `#xegtao` selector；AO lighting lab 显式设置 VSM 开启，维持此前固定条件，不随示例默认值漂移。

基础参数保留 quality、物理半径、单位换算、strength、final power、denoise count。高级区开放既有 `XeGtaoTuning` 的 radius multiplier、falloff range、sample distribution power、thin occluder compensation、depth mip sampling offset。它们通过 immutable `AmbientOcclusionSettings` 校验和内容键进入真实 `FrameProgramLowering → XeGtaoPreparationPass`，沿原 96B constants 上传，不修改 WGSL 数学、质量档或采样循环。默认取既有源 profile 常量（1.457/.615/2/0/3.3）；范围与 preparation packer 一致，连同半径 f32 representability 在设置提交前原子检查。所有 active tuning 纳入 AO content key，沿既有成功提交/reset 事务影响颜色与反射历史；关闭或 strength=0 时仍为 inactive key。无新增生产资源、采样、dispatch、pipeline、submit 或每像素 ALU；仅设置变化时增加有限 CPU 校验/键生成，以及既有每帧常量字段取值。

面板增加最终/单帧空间 AO/FSR3 AO 快捷切换、恢复默认与实际 world radius/重建状态，并说明 screen-only debug、material min、间接消费和 VSM 关闭的边界；不虚构 raw AO 或 material-only AO 视图。FSR3 关闭时禁用 temporal 快捷按钮。

验证：引擎 typecheck、新鲜 build:test、7 项 AO settings/scalar-product contract 通过（含高级参数 identity/边界/原子拒绝/96B packing）；Dungeon typecheck 与 build 通过。独立完整场景 Chrome GPU/UI 检查通过，逐个修改 UI 并观察真实 staging→XeGTAO constants 编码，核对全部数值参数，另检 quality/denoise、invalid input、开关裁剪、恢复默认、三种 debug 视图、FSR3 可用性与 390px 无横向溢出，正常 dispose，page/console/HTTP/GPU 错误聚合为空。结果 `.local/validation/ao-lighting/controls/report.json`，附 desktop/mobile 截图。本项是控制接线与布局验证，不改变单元 B 的最终接触观感验收状态。


## 方向性扩展 · 第一单元（2026-10-29 授权）

此前 A/B 记录仅证明当时标量 profile 的接线，不代表方向性或完整光照目标完成。用户本轮授权 Main bent integral → packed directional product → joint denoise → invocation-local Surface occlusion → directional diffuse/base/coat GTSO → SSSR receiver；执行依据为同名设计文档当前修订。第二单元逐光源可见性/microshadow/SCGI 策略不在本轮。

**状态：方向性第一单元实现、真实 GPU 数值/生命周期、完整 Dungeon 接线及必要成本检查完成。停在第二单元边界。** 此处关闭的是本轮明确授权的产品与材质内消费，不追认此前 B 的整体接触观感验收，不改变第二单元的直接光/SCGI 范围。

### 最终着色噪点定位与质量档修复（2026-10-29）

此前帧积累虽正常，但逐帧噪声由新接入的直接光 micro-shadow 主导，而非 diffuse/specular IBL，也不是 motion、reactive/disocclusion mask 或 FSR3 每帧清历史。完整原始 Dungeon、固定机位/VSM off 的分量读回中，High18/1遍时 all/direct 帧对帧 accumulated RGB RMS 分别约 `.0084`/`.0073`，AO off 约 `.00030`；diffuse-only约`.00115`，base-specular约`.00010`。contact区 accumulated+RCAS temporal std 由 direct-only `.01057` 主导；history committed frame递增、generation稳定、motion约1e-6 UV、reactive/disocclusion为0，故不放宽FSR拒绝或添加AO历史。

定位后的直接修复是使用上游原生高采样profile，而非造新的降噪算法：固定XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`，`vaGTAO-entry.h` 的 Ultra 是9 slices×3 steps×2 sides=54 taps，settings中的denoise3为Soft；生产新增Ultra质量profile及Dungeon示例默认Ultra+Soft3，通用Renderer默认仍High+Sharp1，保留可切档。原实验将High循环临时改成9 slices时，contact区 all 输出 temporal std约`.00603`，较High+1遍`.01190`降低约49%；随后正式Ultra+3生产路径实测约`.00608`，相较High+1约49%下降，平均亮度`.40062`，原为`.39951`（约0.28%变化）。direct-only temporal std约`.00526`，仍高于AO off约`.00146`，故这是明确降噪但不是无噪声承诺；FSR3约积累最终噪声，不可能凭空消除每帧高频直接遮蔽变化。结果位于忽略的`.local/validation/ao-lighting/scenes/noise-ultra-production2/report-dungeon.json`。

代价：Main样本循环约为High的3倍；Ultra不增加产品/绑定/纹理，但会额外准备一个pipeline。Denoise1→3增加两次全屏联合过滤dispatch及约`8N`逻辑ping-pong字节（1080p约16,588,800B，不含后端物理对齐/峰值）；这是Dungeon画质优先示例默认，不是通用Renderer默认。正式热帧性能比较仍属于后续整链资格，不将采样数或本地噪声诊断冒称性能收益。

### 生产切换与架构复核

- 固定 XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`（MIT），重新获取的 `XeGTAO.hlsli` SHA256 为 `30faf4f5013916c14694db20fe9ec7f0c786f2edac7610968f9391987115064e`。`MainPass` 的两侧 horizon、Algorithm 2 t0/t1、projected-length 权重和 `RotFromToMatrix` 近共线分支一起移植；没有以 shading normal 冒充 Main bent normal。Medium/High、既有 FP32 depth profile、噪声和动态调参保留。具体 Original→Local 映射见设计及 `docs/porting/next-renderer.md` 本日 directional 条目。
- `XeGtaoDirectionalAbi` 唯一拥有 RGB8 bent + A8 visibility 的 uint 编解码。Main raw、所有联合降噪中间及最终产品一起切为 `r32uint`；保留未归一化 decode、Cartesian 加权、每遍 normalize/量化及最终 visibility×1.5。移除无人消费的 scalar pack buffer/pipeline/dispatch；主链只发布一个 `directionalTexture`，不保留 scalar profile 或兼容桥。raw/最终灰度 debug 读取 A8，normal debug 仍是 depth normal。
- 既有 strength 属本地扩展：先完成 donor final 量化，再混合 visibility；strength<1 同时将方向向已有 depth normal 混合，零长度混合回到该法线。strength=1 不改变 donor 结果，strength=0 沿既有策略裁剪整条 AO。没有独立 AO 时域产品。
- 材质只求值一次，其后创建一次 invocation-local `NativeSurfaceOcclusion`，保留 screen/material/effective visibility 和实际 world bent direction。+Z Xe view → 翻 z 的 camera space → transpose(view rotation) world；screen visibility=1 时恢复 shading normal 方向，确保中性纹理和无遮挡场景不引入任意方向。
- diffuse IBL 使用 `normalize(shadingNormal+bentWorld)`；保留既有 diffuse multi-bounce。Base/Coat 各用自己的 reflection/roughness 计算 GTSO，perceptual roughness 先平方一次成 donor alpha；不再生产调用 Lagarde，也不叠加两种镜面遮蔽。未把本地 single-scatter BRDF/DFG 偷换成 donor 整套能量补偿或 specular multi-bounce。
- SSSR 的 response/baseline 同源消费对应 lobe 因子，receiver 保持32B，trace 不另读 AO，delta replacement 不变。FrameProgram/profile、uint layout、neutral texture、FG read、成功提交/中止重试/历史 reset 同批切换。
- `native_surface` 的 material/local/IBL 局部块在 late-Sun PCF 前结束；跨 PCF 只保留既有 local/environment RGB 与 sun response，不保留完整材质/occlusion，不重新加载或求值材质。无全局 Surface 缓存、新 pass、submit、atomics 或 history。SCGI 原 shading-normal 求值、confidence blend 和源发布不变；direct/emissive/sky 不消费 screen AO。

### 独立数值及生产 GPU 验证

本轮最终产物在 `.local/validation/ao-lighting/directional/`，真实非 fallback NVIDIA Turing GPU。所有 GPU 作业串行；不因替换 ABI 恢复旧 owner，也不放宽既有 half/color 容差。

- engine typecheck、新鲜 `build:test` 通过；AO settings、directional product、native Surface lighting、FrameProgram 共30项定向 contract 通过，见 `contracts.log`。Dungeon typecheck/build 通过，build 有既有 codec 的 `node:module` externalization 与 chunk-size 提示，不是编译失败。
- `docs-verify` 为0 finding、91项既有历史 warning；`git diff --check` 无空白错误。旧 AO authority 的 scalar-product 测试路径已同步到 directional-product，不留下失效导航。
- `sampling.json` 通过：32个 Main、16个动态 Main、3个 noise-phase Main、24个 denoise、36个完整联合链及32个 preparation 数值 case，另有1项噪声诊断。CPU 使用独立 source expression、显式 source rotation matrix，对照真实 GPU RGBA 全字节而非仅 A8；Main/denoise 维持最多1字节 f64/f32 差、edge 精确比较，方向长度误差界为 `sqrt(3)/255+1e-6`。覆盖非中心视线、奇数/退化尺寸、边界/背景、各质量及调参、denoise0..3、strength0/.4/1；不是只比较 shader 字符串。
- `functionality.json` 通过：真实 production producer→Surface→debug/HDR，strength/单位换算误差均0字节、默认恢复精确、quality/count/late-binding、defer、abort/retry、motion、odd resize、upscale、device recovery、unlit/empty 裁剪和实际噪声消费。额外逐个运行 raw/edges/normal/depth mip0..4；raw 按生产 packed A8×1.5 逐像素检查，不只编译。1080p 默认5个 AO dispatch，无 scalar pack；AO texture 逻辑合计38,087,040B，不冒充整个 Renderer 或 FG 物理峰值。
- `sssr.json` 通过：真实 Renderer 的原 hit/miss、history/reset、abort/retry、resize、capacity、device recovery，以及 authored/physical IBL、screen/material/min/neutral 和直接光精确隔离。受控夹具只注入已声明的 packed product/环境观察输入，消费端仍运行正常 Native Surface/SSSR；相同 visibility、不同 bent、两个相机验证方向性 diffuse 与独立 Base/Coat response/baseline/replacement。相机 `(2,2,5)` 检查3960个 diffuse RGB分量，独立预期比率 `.6584469596480016`、最大误差 `.00024168568988347516`；`(-3,2,4)` 检查4140个，预期 `.65879890518382`、最大误差 `.000236546368415691`。两机位各1744/1762个对应 lobe receiver 通过，不以材质 AO 或 scalar-only 差分代替方向性验证。
- 本轮未重跑完整 `native-surface-production` oracle；它只有旧 pipeline 故障注入标签随 profile 迁移。相关新产品、实际材质消费与生命周期由前述 `ao-functionality`、`sssr-production` 和完整 Dungeon 直接覆盖；不把前序 scalar GPU 结果冒称此次新 ABI 验证。未运行缺原资源的客厅、全 Renderer 正式 PERF 或跨设备资格。

失败保留且分类：`functionality-first.json` 的 retired NativeTemporal 观察入口已迁移到实际 FSR3；SSSR 初次期望使用 half-packed normal 在 cone 边界产生误差，改为该轴对齐/明确 coat TS 夹具的解析法线，并按生产合同对 material-only coat 使用共享 base shading-normal 中性方向；受控方向夹具初次误把 unlit face 算作 lit diffuse，现按真实 receiver flags 区分。对应 `sssr-first/second/diagnostic.json`、`sssr-directional-fixtures.json` 保留；没有通过调容差、缩正式场景或生产 fallback 隐藏失败。

### 完整 Dungeon 与第一单元边界

`node validation/labs/ao-lighting/scenes.mjs --scene=dungeon --directional` 通过，结果 `.local/validation/ao-lighting/scenes/directional/dungeon.json` 与截图；page/GPU/HTTP error 聚合为空，正常 dispose。保留完整原 cooked Dungeon、playground、材质/纹理及几何，不重 cook、不改用户原 playground 清单。本轮 `--directional` 明确 VSM off、近木桶相机 `14,2.5,-11.8 → 15.7,.8,-9.5`、1280×720、固定曝光5、High18/radius1/strength1/power2.2/denoise1、Bloom/aerial off。逐像素比较先关闭 FSR3/jitter，之后验证 FSR3 Native AA+AO+SSSR；不是用户截图精确机位的复刻。

保留同 receiver 的分量求和/repeat、direct/emissive 隔离、原场景和完整场景 coat/metal 压力观察。原材质平均 working/pre-exposed HDR（AO off→on）：

| 分项 | Off | On |
| --- | ---: | ---: |
| all | .461616639204461 | .459915953611058 |
| diffuse | .0710461879578523 | .0702524913367988 |
| base specular | .00843940325807866 | .0075321369234438 |
| coat（原资产为0） | 0 | 0 |
| direct | .382121820466903 | .382121820466903 |
| emissive | 0 | 0 |
| SSSR final | .461554814866934 | .459851040460721 |
| 压力态 base | .0878513309426813 | .0868762888061314 |
| 压力态 coat | .0102637428733632 | .00913019839036106 |

FSR3+AO+SSSR 最终均值 `.459753671863151`，相应画布已检查。**all 平均仅约0.37%的差异不是接触观感达标证明**；direct 在本机位仍占主导且按授权保持完全不变，material min 也仍可能主导可见度。第一单元确实补齐了方向产品和材质内消费，但不把它包装成用户此前整个“final 弱”问题已解决。第二单元需单独处理逐光源可见性/microshadow 及 SCGI 近场策略；本轮没有为制造明显变暗而把 AO 乘最终 HDR、篡改直接光或调大 strength。

### 必要成本与资源上界

设计 Cost Card 的逻辑 ADD 为 `3N*(1+max(1,denoisePasses))`，常见D1新增6N、最坏D3新增12N bytes；1080p为12,441,600 / 24,883,200B逻辑产品，不是峰值。Main不新增depth samples，增加 bent积分/旋转；AO gather由16→64B/lane（2px），Surface load由1→4B/pixel，新增方向/cone ALU；strength<1最终遍额外读取已有4B depth normal。没有新增材质样本/binding/pass/SSSR receiver bytes/history/submit；尺寸/dispatch上界在 scratch 创建前拒绝，不截像素换预算。

RTX2060 SUPER / driver610.88，完整原材质、FSR3 Native AA，预热80帧后捕获48帧，粗 GPU scope 成本如下（ms；prep为各原准备scope之和）：

| Stage | SSSR off P50 | P95 | SSSR on P50 | P95 |
| --- | ---: | ---: | ---: | ---: |
| XeGTAO prep sum | .114976 | .445248 | .087296 | .089824 |
| XeGTAO Main | .411072 | .585728 | .587904 | .616512 |
| XeGTAO denoise | .081728 | .085056 | .067136 | .067776 |
| Native Surface | 1.680160 | 1.720480 | 1.392640 | 1.460640 |

完整各帧与SSSR成本保留于 `dungeon.json`。off前后core1935→1365MHz、61→58°C、85→56W；on前后1935→1785MHz、61→60°C、90.88→77.62W，显存时钟7000MHz。没有锁频、无同条件scalar/directional前后组，不能从两列判断SSSR使Surface加速或宣称directional净性能改善。旧 `--before` shader-only scalar baseline已因uint ABI不匹配显式拒绝，不为跑历史对比恢复float bridge。该粗检查确认本功能实际工作与有界必要ADD，不是正式PERF。
