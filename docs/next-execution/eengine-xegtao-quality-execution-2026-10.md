---
id: eengine-xegtao-quality-execution-2026-10
state: current
verifies:
  files:
    - OEngine/src/render/ao
    - OEngine/src/shaders/xegtao_main.ts
    - OEngine/src/shaders/xegtao_denoise.ts
    - OEngine/tests/oracle/xegtao-sampling-gpu.mjs
    - OEngine/tests/oracle/xegtao-reference.mjs
    - OEngine/tests/oracle/ao-functionality-gpu.mjs
    - OEngine/tests/contract/xegtao-noise.test.mjs
    - OEngine/src/debug/RenderDebugView.ts
    - OEngine/src/render/passes/RenderDebugViewPass.ts
    - OEngine/src/render/program/FrameProgramLowering.ts
    - OEngine/src/shaders/render_debug_view.ts
    - examples/integrated/xegtao-lab
    - examples/lib/cooked-scene.ts
    - examples/package.json
    - examples/integrated/dungeon-warkarma-texture-compression/local-model.ts
    - validation/labs/xegtao-lab/chrome.mjs
    - validation/labs/xegtao-lab/temporal-study.mjs
    - validation/labs/xegtao-lab/temporal-study-browser.mjs
    - validation/labs/xegtao-lab/temporal-report.mjs
---

# XeGTAO 执行

唯一设计：[XeGTAO 诊断与源对齐](../next-design/eengine-xegtao-quality-2026-10.md)。
用户本轮明确先创建示例、调试视图、Chrome 测试并审查 source。

## AO-1：模型示例与诊断闭包

已完成本轮诊断闭包。独立入口 `examples/integrated/xegtao-lab/`，命令：

```sh
cd examples
npm run demo:ao
npm run typecheck:ao
npm run test:ao
```

2026-10-26 本地示例按用户要求由缺失资源的 Bistro 切换为完整 Dungeon Warkarma，
先离线 cook，再读取 Dungeon `assets/cooked/`，不使用运行时 WebCook。
`npm run cook:ao` 复用现有离线 cooker 的 fixed High / VT profile 与原子 publisher；
源 GLB SHA-256 为 `cac0fc8c16d107e7ac4e69efde89c2cb6ef4bc66c34456a4dd0923218e5aafb1`，
保留 72,137 三角形、798 实例、25 材质/纹理产品。固定 profile 保留未执行完整画质搜索的事实。
缺失的原生 AVIF 工具以既有 source manifest 的固定 revision 重建，保持 libavif 1.3.0 / libaom 3.12.0、
NASM 2.16.03 与原编码参数，仅将不可用的 MSVC 构建宿主适配为 LLVM MinGW/Ninja；
本地 recipe、revision、命令与二进制哈希记在 `.local/extreme-web-asset/native-build.json`。
canonical resampler 与几何 cooker 使用仓库既有构建脚本重建。
publisher 完整核验 828 个依赖文件/15,071,025 字节；生成目录的 geometry-only 核验通过。
旧 `verify-offline-scene.mjs` 全包核验仍假定必须存在 search report，在 fixed 包的
`entry.searchReport` 处失败；本轮采用 publisher 已有 fixed 分支核验真实 receipt、命令及全部 payload，
不将旧 verifier 记作通过。AO 类型检查与独立构建通过。
真实 Chrome / NVIDIA Turing 定向检查通过：完整场景进入 view-settled，AO 有实际遮蔽、
关闭 AO 为全白、完整画面非恒定、无页面/HTTP 错误，释放正常；网络未请求原始 GLB，未启动 WebCook。
本地原始截图、请求与结果保存在 `.local/validation/ao-dungeon-offline/`，不替代下文历史 Bistro 结果或正式性能资格。

`test:ao` 自动启动独立 Vite 与安装的 Chrome；也可使用
`node validation/labs/xegtao-lab/chrome.mjs --url http://127.0.0.1:5177/integrated/xegtao-lab/`。
原始图片/JSON 不提交。场景加载、完整画面与调试截图不提升来源 adoption 或正式性能等级。

已完成代码检查：引擎 typecheck、AO/Bistro typecheck、新鲜 build:test、独立 AO Vite build；
AO settings / scalar product 六项契约测试通过。
`examples/scripts/check-examples.mjs` 因已有 `examples/demos/`、`examples/shared/` 退休目录检查失败，
未更改规则或迁移无关目录使其变绿。

保留首次失败：

- `2026-10-24T14-45-56-043Z`：测试过早读取尚未初始化 Renderer 的 memoryEvidence；修复示例观察生命周期。
- `2026-10-24T14-46-16-825Z`：240s 未进入渲染，frame=0、无 GPU error / device loss；
  处于 cooked 场景准备等待，保留 report/failure.png。后续运行定位具体阶段，不追认为通过。
- `2026-10-24T14-51-33-088Z`：确认 geometry packs 已完成，较长等待发生在 material/mandatory texture
  preparation。加载完成后首个 RAF timestamp 早于刚记录的 performance.now，导致负 delta 被 OrbitControls
  正确拒绝；修复示例 delta 的非负边界，不放宽 controls 断言。
- `2026-10-24T14-53-57-421Z`：实际完成门口画面、全部中间视图与 off/strength0/radius/denoise 切换；
  奇数 CSS viewport 检查发现 output width=1002 而非1001。示例改用 document client extent 与
  固定 1:1 像素比；测试同时核对真实内部尺寸，不改变 odd-size 要求。GPU diagnostics 为零。
- `2026-10-24T14-58-23-604Z`：再次完成所有前述 AO 检查；resize 时旧 canvas inline 尺寸使页面
  出现滚动条，client extent 缩为986×688。修复全屏 canvas 为 fixed，根页面禁滚动，保留侧栏自身滚动。
  不是 AO mip 算法失败；原失败保留，不放宽尺寸断言。
- `2026-10-24T15-01-29-325Z`：fixed canvas 后仍为1002×703。独立无 WebGPU 的 Chrome 最小页面复现
  Windows 125% 显示缩放将请求1001 CSS量化为1001.6，inner/clientWidth=1002。
  在测试 Chrome 加 `--force-device-scale-factor=1` 后最小页面精确1001×703、DPR=1；
  正式脚本增加加载模型前的尺寸断言。不把这些宿主尺寸失败归因为 XeGTAO 算法。

- `2026-10-24T15-06-19-919Z`：提取示例公共 loader/range route 时 Vite 配置重启中断加载，
  记为 diagnostic-harness-restart；没有合格结果。最终 runner 先 loadConfig，再直接关闭 watcher/HMR，
  使用独立 Vite cache 和端口，避免 Vite 的 merge 跳过 watch=null。

### 最终真实 Chrome 结果

`2026-10-24T15-09-46-182Z/report.json`（位于 `.local/validation/xegtao-lab/`）passed=true，
自动启动/关闭 Vite、安装的 Chrome 155.0.8059.86、新 profile、新 document、固定 DPR=1。
真实 Renderer adapter 为 NVIDIA/Turing；本机 nvidia-smi 为 RTX 2060 SUPER 8GB、driver610.88，
启动时58°C/P0；不混用其他机器的旧结果。

- 门口视角经实际截图确认，position `[3,2.5,-7]`，target `[-1.273,2.1,-1.518]`。
  默认最终 AO；完整画面固定 exposure=16，可调。完整 cooked 场景不重 cook、不裁减。
- 最终 AO / raw / edges / normal / weighted depth0–4 全部真实出图，保存18张诊断截图。
- AO off、strength0 的可见性逐采样点均为255；半径0.15与1有实际差异，denoise0/1/3 与 Medium/High 切换可见。
- 奇数尺寸的 screenshot、真实 output、internal 均为1001×703，mip4 同样有效。
- validationErrorCount、uncapturedErrorCount、deviceLostCount、HTTP/page/console errors 均为0；
  显式 await dispose 完成并核对 disposed/ready 状态，浏览器及临时 server 正常退出。

诊断成本：1280×720、renderScale1、radius1、denoise1、VSM/SSR/SCGI/Bloom/FSR/jitter关闭，
完整物理照明、固定相机；debug=none，full timestamp，每档17个有效已完成样本。
表内为 pass duration sum 的分布；不是整帧时间、净开关差值或正式性能资格。

| GPU pass | Medium P50 / P95 ms | High P50 / P95 ms |
| --- | --- | --- |
| Generate normals | 0.0667 / 0.0682 | 0.0669 / 0.0686 |
| Prefilter depth | 0.0313 / 0.0328 | 0.0311 / 0.0326 |
| 单独 mip4 | 0.0064 / 0.0074 | 0.0063 / 0.0075 |
| Main | 0.2089 / 0.2106 | 0.3631 / 0.3641 |
| Denoise | 0.0794 / 0.0799 | 0.0794 / 0.0799 |
| AO pass sum | 0.3934 / 0.3944 | 0.5473 / 0.5479 |

下一步优先 Main（High 约66%），再研究 denoise 的相邻像素/gather 复用（约14.5%）。
设备 maxStorageTexturesPerShaderStage=8，本地仍选首轮4个 depth输出再单独mip4；
源一次写五级可作为候选，但本次独立mip4仅约0.006ms，不能把它当成主要优化空间。

已暴露画面问题：门框/墙角 raw 有明显空间噪声，1遍降噪后仍有颗粒；
部分地面黑区在 raw/normal/depth debug 中对应 clear depth，属于 AO 输入覆盖观察，
尚未确认是源资产还是 Geometry/Visibility，不由 AO 加深或补洞掩盖。
raw 中背景为灰色而最终 AO 背景白色，不能直接用两张图的全屏均值认定降噪偏亮。
未运行上游 D3D 工程、完整逐阶段独立数值差分、AO moving-camera quality qualification 或正式同条件长采样；
这些不以当前示例通过追认为完成。

## 源实现初审

固定 source revision `a5b1686c7ea37788eeb3576b5be47f7c03db532c`，MIT。
2026-10-24 重新 fetch 四个 upstream raw 文件并与本地参考逐字核对（仅规范 CRLF）：一致。
`XeGTAO.hlsli` SHA256 `30faf4f5013916c14694db20fe9ec7f0c786f2edac7610968f9391987115064e`。

GenerateNormals 的四邻点/边缘权重，Main 的双边 horizon、falloff、投影法线积分、Hilbert/R2，
Denoise 的对称 cardinal、受限 leak、diagonal、1.5 输出缩放与量化均存在于当前代码。
Medium/High 采样数匹配 source，不据此宣称数值全部通过。
当前可以确认的执行差异为五 depth textures/switch、limit 分拆 mip dispatch、denoise 无双像素 gather 复用。
这些需要分段 timestamp 决定优先级，不能直接把所有 AO 耗时算成 Main 或恢复旧实现。

## AO-2：后续源内核质量与成本修正

2026-10-25 用户继续授权，本单元已完成；目标与成本卡见设计的 AO-2。
先新增独立 source scalar reference 与真实 production WGSL oracle。
原始失败 `.local/validation/xegtao-sampling/before.json`：Main plane/step/slope Medium/High最大1LSB，
edges字节一致；denoise闭合边缘最大16LSB，混合边缘最大14LSB。GPU错误scope为空。
故先修正 source leak 的 saturate 顺序，再改执行；不将原失败追认为通过。
同时确认 production lower 的 noiseIndex 固定0，没有按已有 temporal consumer 开启源相位。

### 颗粒原因与源映射

- Main 的完整双边采样/积分在受控输入上没有发现漏步骤：与固定源独立 CPU 表达最多1个R8字节，
  edges逐字节一致。不能将颗粒归为 Main 算法缺失。
- 源 `XeGTAO.h` v1.21 注释明确单遍 sharp denoise 配合 TAA；Hilbert/R2 单帧仍有随机积分方差。
  64相位 step 输入诊断中，1遍/3遍输出到理想相位均值的RMS分别4.297/2.641个8-bit visibility单位。
  这是空间残差诊断，不是 TAA 收敛或移动质量证明。
- 修正 `XeGTAO_Denoise` 的受限 leak：先 saturate(1.5-sum)，再除1.5再乘0.5；
  完全闭边时源 leak=1/3，旧实现=1/2。旧实现会过度混合孤立边缘，修复不能消除所有单帧颗粒。
- `XeGTAO_Denoise` 的两像素 lane、3 edge +4 AO gather 已移植到生产 WGSL；
  对称 cardinal、四对角、边界 clamp、逐遍量化、末遍恢复与strength保留。
- `PrefilterDepths16x16`/`DepthMIPFilter` → 单一 padded r32float五级产品，2/4输出能力档保留；
  Main 与所有 debug 消费者同批切换，图上对同一physical resource逐次version写入。
  删除五纹理/switch，完整填充区和 floor-halved 逻辑采样域保留。
- `GTAOUpdateConstants`/`SpatioTemporalNoise` → 实际 temporal consumer 使用 submitted frameIndex%64；
  debug、bypass、denoise0保持0；复用既有 color history 和提交/中止/重试，不增加 AO history。
  示例如需观察累积，开启“时域抗锯齿（完整画面）”并切到完整画面；默认仍关闭便于单帧诊断。

### 独立 GPU 与生产闭包

结果路径为 `.local/validation/xegtao-sampling/`，所有GPU作业串行：

- `after-kernels.json`、`after-preparation.json`：逐步补全后的通过结果；
  `after-complete.json` 为最终扩展用例，92条结果全部通过。
  Main/preparation覆盖64×48、31×23、17×19、1×1的plane/step/slope/clear-hole，
  两档Main、两档prefilter，读取所有mip与padding；denoise覆盖1×1、3×5、31×23、64×48，
  open/closed/mixed edges与intermediate/final。Main/denoise最大1LSB；edges完全一致，
  weighted mip相对误差不超过既定2e-6。phase1/17/63对照完全一致，固定phase重提交流程输出一致。
  独立 reference 是固定HLSL的标量CPU表达，未运行上游D3D二进制；不声称所有输入已证明等价。
- `production-lifecycle.json` 保留一次测试记账失败：旧测试按逻辑version重复统计同一mip产品，
  又未计入完整mip链，得到31,226,880而非25,645,440 bytes。
  改为按physical resource去重并求和全部mip，没有修改生产分配、预算或放宽断言。
- `production-lifecycle-after.json` passed：真实Renderer测设置、world units、0–3遍、
  Native Temporal/FSR实际uniform phase、debug/bypass固定、abort/retry不推进、resize/recovery、
  motion、defer、unlit/empty及退休。1080p单帧AO逻辑纹理25,645,440 bytes，
  物理纹理由9降到5，像素总bytes不变；没有新增pass/submit/readback控制。
- 上述 GPU error scopes、uncaptured GPU errors与device loss为空。
  oracle harness的favicon 403保留在原始console，不伪称所有console零错误。
- 8项AO契约测试、引擎与AO typecheck、新鲜build:test、最终build:ao通过；
  examples全目录退休检查的既有失败仍见AO-1，未扩大到无关修复。

### 同条件完整酒馆成本与画面

本次新鲜baseline：`.local/validation/xegtao-lab/2026-10-25T00-33-48-441Z/report.json`；
修改后：`2026-10-25T00-44-30-247Z/report.json`，均passed。
安装的Chrome155.0.8059.86，新profile，RTX2060 SUPER8GB/driver610.88，启动58°C/P0。
完整Bistro、1280×720、DPR1、scale1、radius1、FP32、每档原采样数和1遍denoise，
计时关闭debug及TAA，沿用AO-1其他开关与timestamp；每档17个有效样本。

| 指标 | 修改前 P50 / P95 ms | 修改后 P50 / P95 ms |
| --- | --- | --- |
| Medium Main | 0.2093 / 0.2118 | 0.1966 / 0.1987 |
| Medium denoise | 0.0794 / 0.0858 | 0.0451 / 0.0461 |
| Medium AO sum | 0.3930 / 0.4021 | 0.3462 / 0.3607 |
| High Main | 0.3625 / 0.3640 | 0.3645 / 0.3661 |
| High denoise | 0.0794 / 0.0799 | 0.0454 / 0.0532 |
| High AO sum | 0.5468 / 0.5484 | 0.5152 / 0.5236 |

High denoise P50减少约42.8%，High AO sum减少约5.8%；Medium AO sum减少约11.9%。
High Main没有测出提升，仍约71%的AO成本；不得将mip chain结构精简说成High Main加速。
这些是短样本pass成本，不是整帧加速或正式长序列资格；TAA开关没有计入该表的优化收益。

`capture-difference.json` 对910×675场景ROI逐像素比较：raw AO、edges、normal、depth0–4全部完全一致；
final AO因leak修正仅115个像素变化，显示编码后最大20/255、平均绝对差0.000230/255。
这说明本轮主要减少执行成本，静态单帧颗粒不应被描述成已消失。
完整浏览器新增检查真实Native Temporal color.readValid，保存bypass/temporal截图；
静态观察门口边缘更平滑，AO debug开关前后均值一致，仍固定相位。
没有做移动相机ghosting资格，不能由静态截图提升完整时域质量claim。
门口地面黑区仍对应clear depth，来源资产或Geometry/Visibility待独立排查，未用AO填补。

架构复核：Preparation/Main/Denoise仍为唯一生产owner，所有直接读者已切换；
同资源mip通过不重叠subresource views读写并在Graph逐次version，最终读者依赖完整链。
无旧ABI桥、减样、降分辨率、FP16替换、AO私有history或额外frame submit。
本单元在该稳定边界结束；后续Main进一步提速及移动画质须由实际候选和数据继续推进。

## AO-3：Main源执行与实际瓶颈

2026-10-25继续授权，本单元已完成。源与Cost Card见设计AO-3。
新增validation专用真实Bistro同输入重放；交错/反转候选顺序，真实GPU timestamp，
完整输出逐像素对比。消融不是生产profile，差值不作可相加的硬件单元计账。

诊断宿主初始失败保留在 `.local/validation/xegtao-main/`：

- `2026-10-25T06-42-26-066Z`：原Renderer已缓存同尺寸compiled graph，
  resize(force)不等于清空图缓存，新增observer未编码。GPU错误为0，未获得候选结果。
  修正诊断为暂停RAF、等待既有提交完成后退休缓存图再编码；不改变生产缓存策略。
- `2026-10-25T06-45-54-491Z`：observer已进入，但诊断误用command.encoder属性，
  TypeError发生在beginComputePass之前。修正为既有ShadeGPUCommandContext.gpu_encoder；
  不是算法失败或性能结果，不将其追认为通过。

### 瓶颈测量与候选取舍

安装Chrome155.0.8059.86、新profile、RTX2060 SUPER8GB/driver610.88，初始57°C/P0。
完整Bistro、1280×720、DPR1/scale1、High3×3×双侧、FP32、radius1、denoise1、固定门口，
debug/TAA关闭。生产帧计时与同帧prepared重放分别保存，不混为整帧FPS收益。
每个重放候选41次有效timestamp，轮换/反转顺序，3轮warmup；输出完整raw/edges差分。
原shader保存在本地artifact，生产没有旧后端、诊断开关或A/B consumer。

`2026-10-25T06-48-56-337Z/report.json`首次有效拆解，Main baseline P50=0.3586ms：

| 验证专用消融 | P50 ms | 相对baseline的差值与含义 |
| --- | --- | --- |
| 用center depth取代双侧depth读取 | 0.2522 | 约0.1064ms；同时DCE掉LOD/取址，不能叫纯显存耗时 |
| 保留depth/取址，简化horizon为depth累加 | 0.2602 | 约0.0985ms；移除sample位置重建/长度/weight/dot，也改变依赖链 |
| 用线性horizon表达取代末端arc积分 | 0.3426 | 约0.0161ms；末端积分影响较小，前面的投影/低horizon计算仍在 |

这是compiler/GPU counterfactual，不是硬件计数器分段；不可相加，
也不能据此精确拆出SFU、ALU或cache/memory各占多少。
可确认主要成本在逐sample的寻址/读取与horizon几何链，不在最终量化或单独末端积分。

`2026-10-25T06-54-22-146Z`集中测常量、展开和workgroup：

- distribution-square约0.3461ms，比0.3585ms稍快，但921,600像素中有4个raw像素变化、最大4LSB。
  数学上的pow(x,2)与x*x相同，FP32后接round会改变少量采样位置；没有把它当成质量通过。
  本轮不采纳该候选，不改旧oracle的1LSB容差，也没有将4LSB改名为通过。
- thin=0跳过额外length约0.3441ms；保留完整动态thin的frame-uniform if约0.3444ms，
  两者raw/edges全部一致。选择后者，不增加默认/动态PSO，也不丢合法动态参数。
- 单独step展开0.3584ms几乎无收益；全展开在默认数学候选上反而更慢。
  线程组16×4/16×8/32×2/8×16只有小幅波动，保留8×8；右移替代mip除法无实测收益。
- dot-before-div仅约0.005ms，两个像素相差1LSB；没有纳入生产，保持原FP32操作次序。

`2026-10-25T06-58-54-437Z`验证source point sampler：
baseline0.3580ms；完整padded比率换算约0.3491ms，利用padded root结构的换算约0.3383ms；
对齐16域直接source UV约0.3014ms，合并thin统一分支约0.2861ms。
所有这些sampler候选在当前完整场景raw/edges逐像素一致。
据此保留硬件point采样，对非对齐域保留完整映射，删除旧手动textureLoad取址helper。

### 最终生产与验证

`2026-10-25T07-05-45-657Z/report.json` passed：同一document内旧shader与最终production交错重放，
raw AO/edges全921,600像素完全一致。新shader已组合source valuesUL/BR两个gather。
同轮重放baseline P50/P95=0.3185/0.3614ms，production=0.2522/0.2884ms，约21%改善。
本轮后段出现不同耗时档位，不能将不同run的绝对重放数字直接相减；同轮交错对照为主要依据。
gather相对仅point+thin约再少0.002ms，没有声称减少texel带宽。

实际生产图、未插入重放的帧：前测取`06-48-56-337Z`，后测取`07-05-45-657Z`，
两次各37个有效已完成timestamp样本；同场景、同功能、同质量：
各run启动GPU温度/P-state分别为57°C/P0、59°C/P0，原始host metadata保留。

| 生产图指标 | 修改前 P50 / P95 ms | 修改后 P50 / P95 ms |
| --- | --- | --- |
| High Main | 0.3645 / 0.3690 | 0.2893 / 0.2926 |
| AO pass sum | 0.5145 / 0.5264 | 0.4399 / 0.4476 |

Main P50减少约20.6%，AO pass sum减少约14.5%；没有把它称作整帧20%加速。
新鲜硬件短采样支持本轮保留候选，不替代正式长序列或跨GPU资格；
当前720p对齐域有实测性能，非对齐1080p没有本轮同条件长采样数字。

`.local/validation/xegtao-main/source-after.json`：新鲜build:test，真实生产Main owner的pipeline/layout/sampler，
108条独立source CPU↔GPU结果通过，最大1LSB且edges精确。
新增31×23/64×48、step/slope、Medium/High、distribution1.3/2.7、thin0.35/0.7，
确认没有删除动态薄遮挡或采样分布能力；其余odd/1×1/clear-hole/2与4输出能力档/phase保留。
`lifecycle-after.json` passed：真实Renderer设置、world units、0–3遍、debug/native/upscale、
abort/retry、motion、resize/recovery、unlit/empty及1080p成本上界均通过。
96B ABI、25,645,440 AO逻辑纹理bytes、既有五个AO pass保持，无新增GPU作业或history。
GPU scopes/uncaptured errors/device loss为空，完整Chrome HTTP/page/console errors为空。
8项AO契约、引擎/AO typecheck、build:test、build:ao通过。

架构复核：Main继续只拥有同帧scalar/edges，Preparation仍拥有唯一weighted depth链；
sampler随Main设备期持有，所有新pipeline bindings在创建时明确，资源/图依赖/消费者ABI没有分叉。
非对齐域映射只影响depth fetch，sample view-position仍使用原UV，避免接触/斜坡几何变化。
source各slice/step/双侧、horizon/falloff/integral/final power与量化均保留。
不增stage内读回、frame submit、AO cache或history；至此停在AO-3稳定边界。

## AO-4：残余颗粒与真实时域诊断

2026-10-25用户继续授权。本单元完成诊断及可复现实验，没有发现足以修改生产降噪公式的新增错误；
不把诊断完成称为颗粒消失或完整时域画质资格。生产Main/Denoise/Temporal/RCAS均未在本单元改变。
新增 `temporal-study.mjs`、browser观察器、`temporal-report.mjs`；lab inspect额外提供相机以控制真实运动。

### 方法、来源与验证

完整Bistro/门口、1280×720、DPR1/scale1、High/18 samples/FP32、denoise1/beta1.2、
diffuse-only、无VSM/SSR/GI/Bloom。安装Chrome155.0.8059.86、新profile，RTX2060 SUPER8GB/610.88，60°C/P0。
五个64²ROI：墙、门框、门板、地面、台阶轮廓；每场景128帧预热+64帧捕获。
固定phase/无jitter、变化phase/无jitter、AO off/无jitter、AO off/jitter、AO on/jitter、
慢移（每帧相机x+0.001世界单位）、停止共七场景。scenario边界固定投影测试显式invalidate，
首帧resetWitness记录valid0，预热后448个测量帧全部valid1；变化phase完整覆盖64相位。
停止场景保留移动后的相机和历史，不伪造cut/reset。

实际同帧raw/edges/final ROI在frame0/17/63与独立固定源CPU `sourceDenoise` 比较，
保留一像素halo后每个启用场景57,660像素，共288,300像素；最大1LSB，超过原1LSB容差为0。
这证明这些真实输入的source降噪数值一致，没有放宽容差，不是上游D3D整工程对照。
raw统计先恢复1.5 working scale，避免将不同量程直接比较。
同帧读取实际HDR输入、Analyze、pre/post RCAS；Resolve只读探针用原bindings/WGSL重放ROI，
记录alpha/variance clip/lock/instability，不写生产history。该重放是源计算探针，不是硬件指令计数或性能计时。

原始两轮过程保留在 `.local/validation/xegtao-temporal/`：
`2026-10-25T12-51-23-133Z`为16帧预热/四ROI，未把未收敛残差判为算法错误；
`2026-10-25T13-00-55-231Z`为128帧/五ROI/实际降噪源公式，passed；
最终 `2026-10-25T13-08-40-677Z/report.json` 含Resolve探针，passed，错误集合为空。
同目录 `quality.html` 自包含统计与统一量程PNG，Chrome检查7段/35行/7张完整图通过，
`temporal-final.png`保留真实最终画面。类型检查 `npm --prefix examples run typecheck:ao` 与脚本语法检查通过。
本轮生产算法未改，不重复AO-3 Main/oracle/全生命周期及性能测试；不是新的性能收益claim。

### 确认的原因与排除项

纯相位变化、固定投影时，raw AO时间RMS约0.0225–0.0799，源单遍空间降噪后约0.00584–0.02247；
源空间filter减少噪声但不会令单帧无颗粒。默认AO debug固定phase、绕过color temporal，
不能把该视图当作已经过TAA的源演示画面。

真实jitter+AO开启时，线性HDR亮度时间RMS如下（没有把它当作纯AO误差或ground truth）：

| ROI | Temporal输入 | RCAS前history | RCAS后 | 累积前后振幅降低 | RCAS残余振幅放大 |
| --- | --- | --- | --- | --- | --- |
| 墙 | 0.0034864 | 0.0003146 | 0.0003651 | 90.98% | 16.05% |
| 门框 | 0.0032509 | 0.0002174 | 0.0002558 | 93.31% | 17.68% |
| 门板 | 0.0080662 | 0.0001875 | 0.0001944 | 97.68% | 3.66% |
| 地面 | 0.0133160 | 0.0008770 | 0.0010263 | 93.41% | 17.02% |
| 台阶轮廓 | 0.0077616 | 0.0004750 | 0.0005324 | 93.88% | 12.08% |

墙/门框/门板/地面的coverage=1、confidence约0.9966–0.9995，reactive=0；
台阶ROI包含既有clear-depth像素，coverage约0.9821/confidence约0.9724，不能强行保历史填洞。
静止jitter抵消后的原始运动残差仅约10^-5–10^-4 pixel；没有证据支持大范围相位未消费、
history反复失效、jitter符号错误或无故把整片AO当reactive拒绝。

Resolve探针：静止四个实表面ROI当前alpha约3.10%，base history weight约0.9965–0.9994；
2.97–8.25%像素有大于1e-7的YCoCg裁剪位移，整ROI平均位移约4e-7–7e-6，
不等同于这些像素丢弃history；不能只数clip次数就判断误拒绝。
慢移时alpha约5.09–7.35%、base history weight约0.40–0.60，符合现有AMD源motion limit，
停止128帧后回到约3.1%。移动噪声与响应取舍仍存在，但没有据此弱化motion/disocclusion保护。
源IntelTAA confidence渐增、host LerpMul0.99，长期有效且不被clip时趋向约1%当前帧；
AMD现有profile不会自动成为同样滤波。它解释了为何不能期待完全复现XeGTAO演示的收敛，
不是证明Intel整体更好或可以混入一个权重常量。具体source映射见R05。

关闭AO但保留jitter时，输入仍有约0.0041–0.0145的亮度波动；材质/几何采样本身也有时间变化。
不能将AO on/off方差直接相减当作AO独立成本，也不能把最终所有细颗粒归为Main噪声。
RCAS在history之后放大部分残余，保持其既有强度0.2，没有以降锐度掩盖问题。

### 仍未关闭的范围与架构复核

128帧预热后，固定phase/无jitter的输入RMS为0，history仍约1e-5–3.6e-5；
关闭AO也有相同量级。较16帧预热已大幅收敛，剩余属于Native Temporal链，
尚未独立拆出half存储/微小重投影/曝光反馈/长期收敛各自贡献，不冒称已定位为某一精度bug。
当前重建滤波非identity，distanceToUnreconstructedInputMean包含重建响应，不能当作画质误差。
时间均值梯度比仅为观察，不能单独证明细节/遮蔽准确；没有用blur后均值近似ground truth。
移动测试未提供运动补偿参考或专门揭露物体，不提升完整ghosting/disocclusion资格。
地面黑洞仍是clear depth的资产/Geometry/Visibility问题；没有通过AO或history填补。

生产ownership与资源/容量/提交事务未变；observer和ROI重放只在validation，
真实生产Resolve仍独占history writer，不增AO history/cache、frame submit或本帧GPU→CPU→GPU控制。
本单元结束在诊断边界。后续真实Temporal精度底噪定位或完整时间滤波profile改进，
应继续由现有Temporal owner完成，不扩大空间滤波半径、减样、降分辨率或降低锐度来掩盖。
