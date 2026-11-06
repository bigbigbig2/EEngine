---
id: eengine-vsm-v5-execution
state: current
verifies:
  files:
    - engine/src/render/vsm
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/vsm_reconstruction.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/program
    - engine/tests/oracle/vsm-v5-fixed-rate-gpu.mjs
    - engine/tests/oracle/vsm-v5-hardware-compare.mjs
    - engine/tests/oracle/vsm-v5-query-state.mjs
    - engine/tests/oracle/vsm-v5-scenes-gpu.mjs
    - engine/tests/oracle/vsm-v5-review-gpu.mjs
    - engine/tests/oracle/vsm-v5-native-cost.mjs
    - engine/tests/oracle/vsm-v5-reconstruction.mjs
---
# VSM V5 实施与实际验证

日期2026-11-06，基线 `3abfa913bb1cffb421980a2012cf9325376a74db`，开工工作树干净。实际架构和 Cost Card 见[设计](../design/eengine-vsm-v5-fixed-rate-performance.md)。本轮已实施单一生产链；**性能挑战目标未获完整达标证据，不能宣称完整阴影GPU节省40%–60%**。

## 三个实现块

A：`VsmReceiverDemandPass` 固定2×2/1×1域，四候选确定性选择，唯一代表精确位置/平面恢复，32B split Guide，与原聚合/bitset/priority/active summary/Coarse覆盖融合。保留GPU admission、residency、dirty allocation和原子内容发布。

B：`vsm_sampling` 用 Filament PCF Low 四硬件比较替换旧9 Gather/手动分量比较与point/PCSS；每中心plane correction、half-texel slope compensation、完整gutter、一次clip选择与ready-Fine-only transition。`VsmLowRateShadowPass` 写R8；Native Fast四邻居instance/normal/plane/screen权重，Quality全率同核。Fast无Atlas采样代码/绑定，Direct Physical Sun作用域保持。

C：FrameProgram显式Guide/Demand→Allocation→Raster→Commit→Descriptor→Resolve→Native；手动quality进入图key/native snapshot；复用FrameGraph transient pool/fence、既有abort/generation/device生命周期。删除noise loader、noise ABI/lighting segment与退休filter benchmark。示例全部改手动Fast/Quality，增加raw low-rate debug；公开类型为`VsmQuality`，旧filterMode/radius/lightSize设置拒绝。

## 来源与实际适配

Filament `f840f1e6aa65ec915f6bc8a2c67869f5ad631e35`，Apache-2.0，`surface_shadowing.fs::ShadowSample_PCF_Low`→`vsm_sample_hardware_pcf`，保留weights/offsets/4 compares/1/16；scissor clamp换为已完整raster的gutter，Reverse-Z greater-equal和plane correction属于明确适配。许可证/notice在`engine/src/render/assets/vsm/`，完整映射同步[来源账本](../porting/renderer.md#2026-11-06-vsm-v5-fixed-rate)。精确primary position、FrameGeometry、页面分配/commit均直接复用本仓库当前owner；代表选择/Spatial重建/FrameGraph为Local集成。没有声称移植Filament完整Renderer。

## 集中验证与原失败

- `npm run typecheck --prefix engine`通过；`npm run typecheck --prefix examples`通过。
- `npm run build --prefix engine`默认Windows TEMP两次因esbuild删除临时文件Access denied失败。以本次进程`TEMP/TMP=.local/vsm-v5/temp`执行相同完整build通过（含tsc、vite、declarations），日志`build-local-temp.log`。未改生产构建配方/依赖。
- 新鲜`build:test`通过；settings、fixed domain/footprint、sampling publication、lighting abort/fence/failed upload共11项Node通过；示例控件3项通过。
- `vsm-v5-fixed-rate`真实NVIDIA Turing / Chrome156.0.8078.82 / Dawn通过：生产Receiver/Resolve pipeline；126 PCF数值样例（CPU独立Gaussian+bilinear comparison，f32输入），最大误差0.0009765625，预定硬件过滤误差限0.006；负reference、empty、signed page boundary、两方向plane slopes；7个Fine/Coarse/Dirty/Stale/Missing/ready transition资格检查；Fast→Quality→Fast；65×49→67×51；消费后abort/retry；动态caster、镜像薄几何；scene替换；device recovery；后续AO Fast + SSR + VSM raw debug组合帧。GPU错误为空。生命周期用例证明接线/提交不出错，不等同于全部动态像素独立golden。
- 65,536子texel样本×两tap的独立footprint检查覆盖完整[-2,65]，无interior clamp。
- 完整Dungeon798实例/25材质，Sponza103实例/25材质；1920×1080，所有release cell激活，80帧/切档warmup，ABBA每腿16样本；真实Raw R8、重建visibility与HDR单独readback检查。没有缩场景/材质/纹理。

原失败保留于`.local/vsm-v5/`：`gpu-3`为WGSL保留字precision（已改名）；`gpu-4`为vertexPayload声明时序（已前移资源导入）；`gpu-6`CPU oracle未将输入先f32舍入造成reference==stored比较不同（固定CPU输入精度，无改容差）；`gpu-9/10`为caller-owned recovery fixture缺replacement/复用consumed adapter（已用新adapter/device）；`scenes-5`诊断readback缺Spatial COPY_SRC（已补合法usage）；早期scenes-2/3是开发时输入改动/编译失败导致freshness拒绝，未当通过。首次`direction-a-pipeline-squeeze`旧产物结构断言在未修改demand_scan处失败，属于既有表示断言，未为它恢复旧架构。

最终生产source SHA256 `4bd3c3a4549f9d21ad939110a0da36c238ed61e5acb20d4dd16e427cf20338b4`，test output SHA256 `ce08fe845fa3e21a97e538a5719e42167711065b176d334593aa75a39af10cb1`。GPU日志：`gpu-delivery.json`（最终oracle格式化后）、`gpu-query-final.json`、`scenes-final.json`。图像为`*-visibility-final.png`、`*-raw-low-rate-final.png`与`*-none-final.png`。本地raw artifacts不提交。

## 初轮成本样本（后续复核发现收敛条件不足）

**2026-11-07更正：以下初轮数字保留追溯，不再作为严格同工作量ABBA。固定80帧预热未保证geometry streaming收敛，诊断复核观察到早期Fast画面与后续Quality几何完整度不同。下面百分比仅为原始算术，不具有性能验收资格；新结果见本页末尾。**

固定镜头：Dungeon(10,7,12)看向(0,3,0)；Sponza(-9,1.5,3.5)看向(8,1.8,3.5)，fov60、near0.05、far300、固定曝光1。VSM+Physical Sun开启，AO/SSR/GI/FSR3/Bloom/Jitter关闭；组合正确性另测。无旧生产Renderer回切，无跨设备历史当ABBA，短样本无热稳态资格。下表是**两条同profile腿各自P50/P95的均值**，不是合并原始样本的分位数。

| 场景/档 | VSM阶段 P50/P95 ms | Native整体 P50/P95 ms | 完整command span P50/P95 ms | Submitted FPS均值 |
| --- | --- | --- | --- | --- |
| Dungeon Fast | 0.952 / 1.926 | 4.269 / 5.023 | 7.310 / 8.674 | 59.31 |
| Dungeon Quality | 1.419 / 1.934 | 4.285 / 4.644 | 7.664 / 8.612 | 60.65 |
| Sponza Fast | 1.502 / 1.745 | 15.888 / 17.516 | 19.718 / 21.540 | 43.65 |
| Sponza Quality | 2.780 / 3.401 | 16.817 / 18.612 | 22.313 / 24.005 | 37.95 |

Submitted FPS含本机宿主/JS/IO调度，不由GPU span倒推；Dungeon FPS噪声与GPU改善不一致，不能据此声称FPS提升。

| GPU scope P50 ms | Dungeon Fast / Quality | Sponza Fast / Quality |
| --- | --- | --- |
| Receiver Guide/Demand（含reset/coarse/compact） | 0.426 / 1.018 | 0.778 / 2.229 |
| Allocation | 0.111 / 0.110 | 0.128 / 0.129 |
| Shadow Geometry Raster scope | 0.00618 / 0.00622 | 0.01355 / 0.01352 |
| Content Commit | 0.00734 / 0.00730 | 0.00806 / 0.00819 |
| Content Version Publication | 0.00410 / 0.00408 | 0.00459 / 0.00448 |
| Sampling Descriptor Publication | 0.00630 / 0.00622 | 0.00696 / 0.00765 |
| LowRate Resolve | 0.1215 / 0 | 0.1787 / 0 |
| Native重建独立时间 | 未独立隔离 | 未独立隔离 |

VSM stage还包括Shadow Geometry work生成/深度bounds等scope，不能用表中少数pass和替代完整stage。静态采样所有腿Dirty/Selected/Pending末帧均0；Raster接近零不代表动态raster免费。保留dirtyPageBudget=64，当前静态场景最终收敛；本轮未证明任意动态大场景无长期dirty压力。

Fast对新Quality：VSM producer阶段Dungeon下降32.9%、Sponza46.0%；Native整体Dungeon0.36%、Sponza5.53%；完整GPU spanDungeon4.61%、Sponza11.63%。**VSM stage不含Native中的Quality query/fast reconstruction，不能冒称完整阴影成本。** 没有独立重建/基线无阴影Native replay归因，所以完整阴影40%–60%目标仍未验证。首轮Native四邻居反投影已根据成本返工为camera-relative plane residual；仍有最多68B/receiver spatial+R8读和四次normal decode，材质/贴图/其它BRDF在完整Native占主导，解释了Native收益小。不能从总Native持平反推compare没有减少。

## 产品与资源观察

1080p固定工作域518,400 cells。Dungeon有效251,209 / shadow<0.5为39,604；Sponza有效518,400 / shadow<0.5为508,422；它们是原始Guide/R8 readback计数，不是GPU query数（query还可能因无ready descriptor退出，transition可能双端点）。本轮无实际comparison/query/transition/fine-coarse GPU计数器，因此只报告结构上限，不把4×cell当实测调用数。

Guide+Spatial+R8逻辑16.315MiB/域，三个全独立域48.94MiB，再加pool保留。accounting peak Dungeon273.64MiB、Sponza469.45MiB；此计数遗漏部分原有持久VSM/driver资源，不能称完整设备峰值。Guide15.82MiB是真实新增写域，不省略。Quality仅1×1 dummyGuide，无全率shadow mask。

图像目检：Dungeon主要接触/墙柱阴影一致，大平面连续；Sponza细碎表面Fast有中性亮点，Quality更完整。Raw R8与HDR分开观察，无多轮blur。当前HDR图像为readback线性HDR后固定x/(1+x)、gamma2.2展示，非最终FSR3/present截图，不能声称全效果画质资格。

## 尚未覆盖与结论边界

已完成代码生产闭环、基本实际页面收敛、profile/resize/abort/device生命周期和两个完整场景；没有Adaptive、旧链adapter或full-rate resolve。未完成：完整动态camera/caster长时画质与dirty压力、正交相机GPU专例、极端斜面contact/panning独立golden、逐texel production gutter raster golden、独立reconstruction GPU归因与实际query/transition计数、热稳态P50/P95和全效果FSR3/GI组合性能。既有其它退休ABI oracle没有全套迁移或重跑，不能冒称整个测试库通过。

本轮结果是可运行重构和有界成本证据，性能挑战目标保持未达标/未证实；不把理论88.9%过滤调用下降写成实测GPU收益，也不依据不同条件历史数字补齐目标。

## 2026-11-07 用户截图复核与重建返工

复核基线 `dcdb5bb6eb7be4150f2066b86b4b34b8ab919a52`。用户报告木桶接触漏光、低粗糙度泛蓝及性能收益不足。本轮没有把“架构已切换”当作“效果与性能已验收”。

### 实际修改

- Spatial plane原本相对view-family selector，Native却相对单视图camera。单视图二者通常相同，多视图不同；现在统一selector。独立GPU fixture明确制造不同anchor，修复后正确；不能冒称它是用户单相机截图漏光的已证实主因。
- exact representative像素直接保留查询值，不被邻域平均稀释或量化plane拒绝。只有exact pixel+instance成立时直取，没有跨面的同实例fallback。
- PCF的half-texel slope uncertainty原来无上界，掠射角可能变成很大的正深度偏置；现在上限为一shadow texel，仅限制双线性误差补偿，保留每tap中心plane correction。新增gradient=(.2,-.1)极端数值例，168比较用例最大误差.0009765625、原容差.006通过。此上限不等同于随意截断plane gradient，偏置/角度设置仍按原语义叠加。
- Spatial plane改用未归一化oct decode，normal/plane eligibility以平方长度缩放，省去四次normalize。兼容后仅bilinear spatial权重；保留实例、0.95 normal和plane容差拒绝。四邻居常量展开，避免动态tap loop状态跨纹理操作存活。无新纹理、绑定、Dispatch或Query。
- 示例depth bias从8 shadow texels降为1，控件/reset同步；原coverage=.25、angular=.45、transition=.11、dirty budget=1287保持。Bias8会扩大接触分离，但不能只凭调小bias宣布截图问题修复。
- `vsm-v5-scenes`改为等真实`view-settled`后采样；新增review记录每次截图/性能腿收敛证据。中途limited允许继续收敛，最终未settled则超时失败。
- 测试专用完整Native replay仅将visibility调用替换为1，其余完整材质/几何/绑定保持；10周期ABBA，前2周期预热，逐周期算配对增量。替换不进入production。差分包含编译器寄存器/指令重排影响，不是独立硬件指令计时。

### 正确性与图像证据

`verified-gpu.json`：126 hardware comparison、7 query-state、8独立reconstruction例及既有profile/odd resize/abort/retry/moving mirror thin caster/scene replacement/device recovery/AO+SSR组合通过。新增例覆盖view/selector不同、大anchor、exact代表、不同instance、同instance不同面、平面分离、非单位oct平面尺度。原比较方向、负reference与clear语义未改；没有保留试验性gradient clamp、reference范围直接放行或跨面fallback。

`verified-review.json`：全Dungeon798实例/25材质，1920×1080，camera=(2,2,-10)看向(.6,.6,-7.4)，fov60、near .05、far300；原太阳、固定曝光1，AO/SSR/GI/FSR3/Bloom/Jitter关闭。每次截图/性能腿记录view-settled。HDR以固定x/(1+x)、gamma2.2降采样展示，不是最终present截图。

- 437,891有效代表位置与Quality比较，5处差值>.02、最大.1351；oct normal量化和两档需求不同仍可能有局部差异，不能宣称逐像素等价。
- 全率灰度可比2,073,282像素：Fast比Quality亮>.25的10,382像素，暗>.25的1,848像素，平均绝对差.007057。这是差异诊断，不是质量通过阈值；薄边界/未采样表面仍有真实亮点。
- 同一低粗糙度(.1)、SSSR关闭、“仅base环境镜面”下，Fast/Quality输出PNG字节完全一致。天空亮度设0后蓝色反射消失。VSM提交未改`native_environment`环境反射/DFG；反射来自无场景遮挡的global sky IBL，低粗糙度反射更清晰，SSSR命中会替换它。没有证据证明泛蓝由本次VSM引入，也未建立更早版本同条件回归点。
- 分层图显示接触暗投影会被环境反射填亮。用户可见问题包含直接阴影和间接镜面可见性两个作用域，不能把VSM乘进IBL掩盖。当前没有局部反射探针/场景镜面遮挡，泛蓝不能标记为已修复。

### 实际成本归因

同一NVIDIA Turing、Chrome156/Dawn，完整收敛场景；下面为两条同profile腿P50均值，短测试，无热稳态资格，不与不同镜头初轮数字作提速结论。Native replay采用逐周期配对差值P50再跨腿平均。

| 项目 ms | Fast | Quality |
| --- | ---: | ---: |
| Guide/Demand（含reset/coarse/compact） | .7582 | 2.1126 |
| Allocation | .1521 | .1513 |
| Raster scope（静态几乎无dirty） | .01517 | .01558 |
| Content Commit | .00846 | .00848 |
| Content Version | .00514 | .00472 |
| Sampling Descriptor Publication | .00784 | .00776 |
| Low-rate Resolve | .1723 | 0 |
| Native阴影消费配对增量 | .8178 | 1.0546 |
| 完整VSM producer stage | 1.5350 | 2.7086 |
| Native整体 | 7.2988 | 7.6592 |
| 完整command span | 10.7672 | 12.3009 |

新Fast对新Quality：producer下降43.3%；producer+Native阴影差分估算2.3528/3.7632ms，下降约37.5%；整帧span下降12.5%。**这不是相对旧9-Gather系统40%–60%的合格证据。** 原历史Renderer未重启。Fast重建约.82ms+Resolve约.17ms，接近Quality查询约1.05ms，解释Native收益为何小；Guide精确几何仍有.76ms，页面/Shadow work等producer成本也未消失。

常量展开版两次短run Fast增量约.68–.85ms，之前动态loop约.84–1.05ms；方向改善，但设备时钟波动明显，不据跨run差值宣称严格20%提速。全亮R8预读短路试验反而变慢，已删除；平方门限/简化权重单独未测出明确收益，常量展开组合才保留。

日志在`.local/vsm-v5-followup/`：保留失败`native-cost.json`（过早将暂时limited当终态）及`weight-cost.json`、`plane-gate-cost.json`、`lit-cost.json`、`unroll-cost.json`；最终`verified-review.json`、`verified-gpu.json`。GPU错误为空。测试专用readback/replay submit不进入生产。Typecheck engine/examples、9项VSM Node、3项示例控制测试通过；示例测试原先固定bias8的表示断言已按新默认更新，没有放宽数值容差。

### 尚未解决

本轮修复已证实的anchor/representative正确性缺口，并补上成本归因。用户原截图精确相机/太阳/材质/AO状态未复现；严重接触漏光还没有足够证据声明修复。固定2×2对未采样薄表面和折角的亮点仍存在，global sky IBL缺局部遮挡仍存在。相对旧版40%–60%整链目标未证实；新Fast对新Quality约37.5%的阴影成本估算仍低于挑战区间下限。不能将本轮记录读作全部问题已解决。

### 最后复核和数据边界

`bounded-bias-gpu.json`及`bounded-bias-review.json`验证最终PCF上限；168比较、8重建例、7页面例和Renderer组合生命周期通过，实际Dungeon两档画面检查未发现大面积新增acne。掠射角完整golden尚缺，不能宣称彻底无acne。最终两档差异可比2,072,693像素，亮>.25为9,951、暗>.25为1,695，MAE=.008078；与先前未限制PCF版本的差异下降不能等同于用户截图问题已修复，因为Quality参考也改变了。最终near-view producer两条Fast腿P50=1.5498/1.5428ms、Quality=2.7229/2.7443ms；Native配对增量Fast=.7769/1.1261ms、Quality=1.1422/1.5460ms，GPU span也有明显时钟/负载波动。因此上表保留其对应revision的归因，不冒充最后PCF改动后的精确37.5%结论；最终的整链收益仍未达到稳定资格。

最终GPU对应source SHA256 `4fca663625387e314d6361fc7de22501867d6363f759e7ff1afdd350229c418a`、output `5e9402484a81636baa6a9cd87a906669dd26403edb1e8b9345dd1c1726217aa7`；最终完整build `bounded-build-final.log`、新鲜test build `bounded-build-test-final.log`，9项VSM/3项示例控制测试通过。后续只给测试replay新增“必须替换到真实shadow call”断言，无生产数值改动。

`settled-scenes-final.json`是重建返工后、最后PCF上限之前的原广角双场景复核，全部view-settled：Dungeon Fast/Quality producer=1.0279/1.4348ms、Native=4.4223/4.3545ms、frame=7.5360/7.6851ms；Sponza producer=1.6367/3.0118ms、Native=16.2839/17.2142ms、frame=20.5834/22.8034ms。分别整帧约1.94%/9.74%下降，说明近景12.5%不能外推到原广角镜头。完整build通过，日志`build-final.log`。放宽plane tolerance从.03到.5的试验仅减少51个亮差像素，已撤回，保留`tolerance-review.json`。尝试读取用户浏览器时宿主返回native pipe与browser access host不可用，无法从当前会话提取原截图镜头参数。
