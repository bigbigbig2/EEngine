---
id: eengine-vsm-v6-execution
state: current
verifies:
  files:
    - engine/src/render/vsm
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/tests/oracle/vsm-v6-gpu.mjs
    - engine/tests/oracle/vsm-v6-coverage.mjs
    - engine/tests/oracle/vsm-v6-hardware-compare.mjs
    - engine/tests/oracle/vsm-v6-review-gpu.mjs
    - engine/tests/oracle/vsm-v6-scenes-gpu.mjs
    - validation/results/vsm-v6
---
# VSM V6 实施、验证与未达标项

日期2026-11-07（工具UTC时间为11-06夜间）。基线 `a46c562e22f39b0e3391d36f6ee24aebd8809d9e`，开工工作区干净；最终提交由本记录所在Git revision确定。未改IBL/DFG/SSR/GI消费数学。当前代码已经完成全率PCF1/PCF4单链替换；**比V5 Fast降低15%–20%的阴影整链成本目标未达标，不能宣称性能优化成功**。

## 实施结果

A：全率Depth/Key/Instance轻量Demand，删除完整geometry completion与代表选择。selected/adjacent请求、数值区间跨页/clip补请求、Coarse完整窗口接入原128-slot hash与GPU residency。消除重复反投影/距离/Clip计算，页内提前跳过保守循环；新增8-lane行run聚合，完整保留receiver权重与hash exhaustion直接发布。

B：Native Fast/Quality都以本像素已恢复的精确position/face/flags查询；Fast编译期PCF1，Quality PCF4。删除`VsmLowRateShadowPass.ts`、`vsm_reconstruction.ts`、`GpuVsmReceiverAbi.ts`、两Guide/R8输出与绑定18/19、scope211、Renderer Pass生命周期、图边、raw-low-rate debug。投影统一删除未用16B footprint。迁移V5真实数值/状态/lifecycle/cost/scene oracle至V6，删除旧代表重建测试与已经失效的point/stable-pcf/soft-pcss filter-loop oracle/registry；真实比较和Gutter语义由新双profile oracle承接。

C：现有FrameGraph依赖闭合至Content Commit→Sampling Publication→Native，页面系统不另起owner。实际审阅`VsmAtlasRasterPass`、`vsm_page_commit`、`VsmSamplingPublicationPass`、`VsmGeneration`、dirty_since oldest服务与完整Gutter写域，保留成功提交记账、abort/retry、版本/namespace与Fence规则。实现、来源映射和Cost Card见[设计](../design/eengine-vsm-v6-full-rate-fast.md)。

## 集中验证

- Engine和Examples typecheck通过；Engine production build、fresh build:test通过。Vite已有WASM glue node:module外置提示，不影响本轮build。
- 9个直接相关Engine单测通过：settings/default/profile/generation、sampling publication、full-rate domain与gutter边界。5个Examples控件测试通过。
- `vsm-v6-fixed-rate`：PCF1/4各168真实hardwareCompare→独立CPU bilinear oracle，最大误差分别0.001719/0.000977，小于原有0.006硬件过滤容差；包含empty/negative reference/reverse-Z、signed page边界、正负与极端斜率。
- 7种query状态：fine、ready transition、dirty/stale→coarse、missing→adjacent、coarse不参与transition、all missing。保留中性缺页，不把Dirty当Ready。
- 精确Native同帧覆盖：在实际接收条件内，把selected及adjacent的完整页面键拆成half可精确表示的两段，诊断重放同帧完整material程序，读回当前requested bitset与descriptor状态。只在oracle额外submit/readback；生产无新增读回控制。不是Depth自我对照，也不以Quality当物理真值。
- 镜像薄几何、移动Caster、移动jittered相机、finite Reverse-Z perspective、orthographic Reverse-Z、自定义投影、10000世界坐标偏移、Sun方向改变，所有测试`omitted=0`。有Dirty状态单独分类，没有算作Demand遗漏。
- 默认dirtyPageBudget64，位移后静止积压`531→478→414→352→290→227→163→99→35→0`，9帧归零；Sun改变推进projection epoch。完整场景性能段均view-settled，静态Dirty/selected/pending指标为0。没有用长期旧页面掩盖Dirty成本。
- after-consumer abort不推进submitted frame/epoch，retry通过；65×49/67×51 Resize、scene replacement、device recovery、Fast→Quality→Fast、AO+SSSR+FSR3联合运行通过。
- `multi-view`真实Renderer通过：共享场景/相机、顺序独立、同Submit、skipped/dispose、distinct worlds、abort/retry、bounded resize retirement、device recovery。
- `vsm-receiver-aggregation`通过138组重复/无效/尾组/128键碰撞/强制0与1次probe耗尽，对全部bitset与加权score独立精确核对，未丢page或priority。

完整GPU报告在本地`.local/vsm-v6/`；去除PNG base64与重复浏览器请求的结果保存在[validation/results/vsm-v6](../../validation/results/vsm-v6/)，保留原样本、hash、adapter与原失败。首轮review因oracle仍查已删除scope211失败；是测试迁移错误，已删除退休scope查询后重跑通过。一次因更新NOTICE触发fresh-build检查拒绝，fresh build:test后重跑通过，没有绕过freshness。

## 覆盖与Over-request

最终ABI版本、两档ABBA均为以下结果：

| 场景 | 实际query receivers | 检查端点 | omitted | 精确Fine页 | 请求Fine页 | 请求Coarse页 |
|---|---:|---:|---:|---:|---:|---:|
| Dungeon近景 | 1,749,431 | 3,498,862 | 0 | 1398 | 1399 | 81 |
| Dungeon广角 | 1,002,375 | 2,004,750 | 0 | 961 | 961 | 78 |
| Sponza | 2,073,600 | 4,147,200 | 0 | 1136 | 1136 | 70 |

三个固定场景所有端点均Fine Ready。近景只多1页，广角/Sponza没有额外Fine页，不存在这里测试到的九页无条件over-request。表中端点包含Demand主动请求的adjacent，**不是实际两端都过滤的调用计数**。没有独立统计实际Clip Transition占比/Comparison执行次数；静态源码每端点PCF1/4不能冒充动态GPU计数。

数值区间的全局证明尚未完成：有限测试零遗漏不证明任意病态投影、退化平面与巨大绝对坐标下必然一致。当前支持范围沿用f32网格校验；超界需floating origin。必须继续保留这一限制，不能宣称C3全部形式化验收完成。

## 真实GPU成本与比较限制

设备NVIDIA GeForce GTX1650Ti，Chrome/Dawn WebGPU，1920×1080，完整Dungeon798实例/25材质及完整Sponza；固定相机、太阳、曝光1、材质、atlas预算与dirty预算，AO/SSSR/GI/FSR3/bloom/jitter关闭；每leg等待view-settled，再采16帧真实Timestamp，Fast/Quality/Quality/Fast。近景沿用demo bias/angular/clip preset，采样对照不改producer预算。广角近景相机见oracle源码。

V5在任何production修改前冻结同配置记录。不同版本串行执行，不是同热态V5/V6 ABBA：任务后端采样温度80–86°C，graphics clock1350–1515MHz、memory6000MHz；未锁频，未逐帧记录时钟或热状态。即使同一V6两档Demand是同一shader，也出现0.47/0.63ms等差异，说明频率/调度干扰明显。以下原始P50/P95不构成严格热态加速资格；没有删异常样本或把Quality较快leg解释成算法更快。

Native Shadow增量是同一个完整Native frame/program、仅将阴影call置1的测试专用counterfactual，实际/neutral/neutral/实际交错，10cycle前2预热。它包含编译器DCE、register/occupancy影响，不能理解为独立精确Shadow Pass。总估算=`VSM producer scopes + paired Native increment`，不是两个独立提交的整帧时间相减。

| 版本/场景/leg | 档位 | Demand P50 | VSM Producer P50 | Native增量P50 | Native整体P50 | Frame P50/P95 | Submitted FPS |
|---|---|---:|---:|---:|---:|---|---:|
| V5近景/dungeon/1 | fast | 0.7368 | 1.4914 | 0.7228 | 8.1895 | 12.2151/15.2140 | 未测 |
| V5近景/dungeon/2 | quality | 2.1052 | 2.7039 | 0.9928 | 8.5300 | 13.1497/15.0326 | 未测 |
| V5近景/dungeon/3 | quality | 1.8922 | 2.4407 | 1.5861 | 6.8297 | 11.0493/12.6403 | 未测 |
| V5近景/dungeon/4 | fast | 0.7542 | 1.5261 | 1.0810 | 7.4116 | 11.0103/12.2983 | 未测 |
| V6近景最终/dungeon/1 | fast | 0.7600 | 1.2801 | 0.7843 | 6.0819 | 9.2140/9.7424 | 未测 |
| V6近景最终/dungeon/2 | quality | 0.6958 | 1.1692 | 1.0921 | 5.9136 | 8.6649/9.5171 | 未测 |
| V6近景最终/dungeon/3 | quality | 0.7108 | 1.3842 | 1.1956 | 6.1907 | 9.1484/11.3304 | 未测 |
| V6近景最终/dungeon/4 | fast | 0.7493 | 1.2518 | 0.8452 | 6.1066 | 8.9792/11.1105 | 未测 |
| V5广角/dungeon/1 | fast | 0.5448 | 1.1851 | 未测 | 5.0947 | 8.6260/9.8727 | 62.23 |
| V5广角/dungeon/2 | quality | 1.1380 | 1.5763 | 未测 | 4.5869 | 8.2660/11.2686 | 82.90 |
| V5广角/dungeon/3 | quality | 1.3558 | 1.8639 | 未测 | 5.3836 | 9.6769/11.0187 | 81.88 |
| V5广角/dungeon/4 | fast | 0.5468 | 1.1868 | 未测 | 5.1010 | 8.6148/10.3688 | 93.35 |
| V5广角/sponza/1 | fast | 0.8572 | 1.6421 | 未测 | 16.5492 | 20.7399/22.3562 | 45.98 |
| V5广角/sponza/2 | quality | 2.4143 | 3.0019 | 未测 | 17.2649 | 22.8012/24.1992 | 41.82 |
| V5广角/sponza/3 | quality | 2.4160 | 3.0032 | 未测 | 17.2268 | 22.8232/24.5242 | 41.90 |
| V5广角/sponza/4 | fast | 0.8483 | 1.6293 | 未测 | 16.3718 | 20.6439/22.0693 | 46.12 |
| V6广角最终/dungeon/1 | fast | 0.6283 | 1.1371 | 0.7430 | 5.1340 | 8.6243/8.9150 | 58.93 |
| V6广角最终/dungeon/2 | quality | 0.4700 | 0.8696 | 0.9870 | 4.3110 | 7.0505/7.3710 | 87.82 |
| V6广角最终/dungeon/3 | quality | 0.6225 | 1.1325 | 0.9455 | 5.2958 | 8.7975/9.1279 | 91.17 |
| V6广角最终/dungeon/4 | fast | 0.6287 | 1.1417 | 0.7301 | 5.1413 | 8.6105/8.9383 | 77.48 |
| V6广角最终/sponza/1 | fast | 1.0511 | 1.6383 | 1.8516 | 16.6615 | 20.9940/21.2626 | 46.10 |
| V6广角最终/sponza/2 | quality | 1.0494 | 1.6357 | 2.5052 | 16.9783 | 21.0648/21.8597 | 46.19 |
| V6广角最终/sponza/3 | quality | 1.0499 | 1.6218 | 2.3424 | 16.2311 | 20.2121/21.6883 | 49.26 |
| V6广角最终/sponza/4 | fast | 1.0515 | 1.6410 | 1.9421 | 16.7291 | 20.8871/21.2202 | 45.69 |

单位ms。Submitted FPS为宿主提交节奏，含CPU/异步调度，与`1000/GPU span`不同。近景harness未采submitted FPS，不填推算数。

最终V6第一Fast leg各Pass如下；Dirty Raster是settled静态帧的clear/空raster调度成本，不能代表动态Dirty成本：

| 场景 | Demand | Allocation | Atlas Raster | Commit | Content Version | Sampling Publication | VSM producer总和 |
|---|---:|---:|---:|---:|---:|---:|---:|
| dungeon近景 | 0.7600 | 0.1271 | 0.0127 | 0.0078 | 0.0042 | 0.0065 | 1.2801 |
| dungeon广角 | 0.6283 | 0.1412 | 0.0085 | 0.0084 | 0.0047 | 0.0079 | 1.1371 |
| sponza广角 | 1.0511 | 0.1390 | 0.0139 | 0.0083 | 0.0049 | 0.0078 | 1.6383 |

各scope P50不可相加当作Producer P50；Producer还包含DepthBounds/ShadowWork等其他VSM scopes，精简JSON保留实际汇总。

## 性能结论与返工

初版Demand近景1.259–1.260ms；去重复projection后单独没有改善（1.331–1.337ms），完整保留原结果。加入行run加权聚合后约0.927–0.930ms；最终另一轮0.749–0.760ms。中间热态不同，不能把全部差值归因于代码；仅能确认聚合oracle保留完整工作、真实生产Demand已经远低于V5 Quality约1.9–2.1ms。

最终近景Fast整链估算2.0644/2.0970ms，对开工V5 Fast2.2142/2.6073ms，两leg均值名义约下降13.7%，没有达到15%–20%，且不具备同热态资格。`Demand+Native`=1.5443/1.5945ms，仍高于1.28ms挑战预算。广角Dungeon Frame与V5 Fast约8.62ms基本相当；Sponza最终Fast约20.89–20.99ms，V5约20.64–20.74ms，未获得净整帧收益。

瓶颈已从昂贵geometry demand/重建转为全率Demand扫描+保守ALU/原子与Native full-rate Page Lookup、fallback/transition和纹理延迟；PCF1比PCF4少3次compare，但它们共享相同页面查找，Sponza Native增量仍约1.85–1.94ms。没有GPU厂商级register/occupancy计数，不能断言已精确分离texture、lookup、寄存器占比。后续应围绕这些测得高成本做精确Shader cost slice/锁频测量，不能再回退2×2推测。

## 内存、画质与剩余问题

删除1080p单份Guide+Mask逻辑16.315MiB。实际tracked资源峰值近景290.57→274.25MiB、Dungeon广角273.64→257.32MiB、Sponza469.44→453.13MiB，约少16.32MiB；这是包含本轮场景/池/退休和测试节奏的ResourceAccounting峰值，不是驱动VRAM驻留峰值或所有并发帧的通用承诺。没有Shadow中间纹理的新在途帧倍数。新Demand共享内存增加512B/组，投影尾部减少16B/record。

真实近景Direct-only和原始visibility图片存于[Fast](../../validation/results/vsm-v6/fast-bias1.png)、[Quality](../../validation/results/vsm-v6/quality-bias1.png)、[Fast visibility](../../validation/results/vsm-v6/fast-mask.png)、[Quality visibility](../../validation/results/vsm-v6/quality-mask.png)。桶底现在存在逐像素接触遮挡，未匹配全亮规则已删除；Fast边缘更硬，不能将与Quality不同的过滤边缘计为漏光真值。原始visibility中桶侧掠射面仍可见条纹/acne，Quality有所平滑但没有根治；这是有限斜率补偿、bias和投影分辨率的剩余质量问题，不能声称全部木桶瑕疵已修复。截图输出是从1080p隔点展示为960×540，没有加Blur；判断细节仍应结合完整输出/visibility。未完全复刻用户两张截图的相机和材质，不宣称原截图全部亮点逐一修复。Bias1/8、Quality bias0对照保留，bias8的接触分离不是新全率方案能自动消除。

仍未完成：病态矩阵/任意退化几何下Coverage形式化全域证明；完整动态场景高百分位GPU性能与热态锁频资格；实际Comparison/transition执行计数；厂商寄存器/occupancy归因；原用户截图相机逐点ground-truth。动态集成已检查更新/积压收敛，但不是完整动态Dungeon长期画质验收。

低粗糙度泛蓝仍来自全局Sky IBL缺少Local Reflection Visibility，SSSR关闭时尤其明显。未把Direct VSM乘入IBL，也未降低Sky强度、改DFG或加虚假Sky Occlusion；后续独立Scene-aware Reflection Fallback任务。
