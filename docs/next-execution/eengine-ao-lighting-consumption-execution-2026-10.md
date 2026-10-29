---
id: eengine-ao-lighting-consumption-execution
state: current
verifies:
  files:
    - docs/next-design/eengine-ao-lighting-consumption-2026-10.md
    - OEngine/src/render/ao
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/src/render/program/FrameProgram.ts
    - OEngine/src/render/program/FrameProgramLowering.ts
    - OEngine/src/render/reflections/SssrRuntime.ts
    - OEngine/src/shaders/native_surface.ts
    - OEngine/src/shaders/specular_ambient_occlusion.ts
    - OEngine/src/shaders/sssr_composite.ts
    - examples/integrated/dungeon-warkarma-texture-compression/main.ts
    - examples/modules/xegtao-living-room/main.ts
    - OEngine/tests/oracle
---

# AO 光照消费实施计划

唯一目标/算法决策见[AO 光照消费设计](../next-design/eengine-ao-lighting-consumption-2026-10.md)。这是实施时的单一执行入口；阶段只按实际 owner 闭包组织，不建立过多小阶段或平行状态页。开始执行后按当时源码重新读取 owner 与 direct consumers；设计稿不证明代码已切换。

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
