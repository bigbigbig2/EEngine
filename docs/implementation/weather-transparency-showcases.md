---
state: current
verifies:
  files:
    - examples/modules/weather/main.ts
    - examples/modules/weather/scene.ts
    - examples/modules/weather/presets.ts
    - examples/modules/weather/terrain.mjs
    - examples/modules/weather/prepare.mjs
    - examples/modules/transparency/main.ts
    - examples/modules/transparency/scene.ts
    - examples/shared/performance-capture.ts
    - examples/shared/showcase.css
    - examples/lib/local-asset-paths.mjs
    - engine/tools/offline-assembly-scheduler.mjs
    - engine/tools/compile-offline-geometry.mjs
    - validation/cases/transparency-environment/combined-scene.ts
---

# Weather / Transparency 示例拆分实施与验收

本文件保留远端`7327186c`的示例实施记录与该版本画面结论；2026-11-09移植到本地G5后的新鲜构建、联合宿主和未完成检查见[本地移植收口](transparency-environment-execution-plan.md#g5-weather-port-20261109)。以下远端旧性能与截图不直接继承为本地通过证据。

2026-11-08～09。本轮是示例与资源准备重建，没有替换 Cloud/Fog/VSM/OIT/FrameGraph 算法，没有修改生产渲染 Shader。当前功能实现、构建和十组实图已闭合；Sun Shafts 已获得清楚的真实光路，但作者化云孔仍偏规则，默认地形/云细节也不称 AAA 完成。

## 模块 A～E 的实际状态

| 模块 | 结果 |
| --- | --- |
| A 场景/资源迁移 | 两套入口、tsconfig、vite、example.json、启动/构建命令；移除旧展示目录；迁移真实诊断到 performance-capture；联合 case 场景改为 validation 自有 fixture |
| B Transparency | 独立建筑展厅、五预设、材质与运动、真实层数、VSM/SSSR/FSR、默认隐藏面板、Capture/纯画面/DevTools |
| C Valley | 固定种子、36×42 km、401,408 源三角形、非均匀采样、坡度/高度 vertex PBR；生产离线 release 加载；Golden Horizon 默认无额外 Fog/Bloom |
| D Weather | Golden/Clear/Passage/Shafts/Valley Fog 五预设；四镜头、完整参数复原、保持相机选项、三层云实参、RGB 雾与可选局部点灯 |
| E 集中验收 | 两入口类型/构建、五+五实图与纯画面、原生1440×900计时、释放检查；云孔自然度与长时间运动画质仍有明确欠项 |

## 复用与成本

沿用现有 `PhysicalEnvironmentInput → PhysicalEnvironmentRuntime → CloudView/FogView → EnvironmentResolvePass`、Cloud Solar、PhysicalSkyIblResources、FrameProgramLowering、BloomPass 和 NativeTransparency 生产消费者；无 demo 专用 Shader、光束 mesh 或独立 submit。Cloud Solar / VSM 的职责未合并，Bloom 为独立开关。透明展厅仅用物理天空，云/雾关闭。

直接复用 `readOfflineCatalog/compileOfflineGeometry/compileAssetRelease/publishScenePackage/loadAssetRelease`。Geometry Nyx/MiniEngine、meshoptimizer 的固定版本、许可证与完整保留步骤沿用 [Geometry 来源账本](../porting/geometry.md)；天气/OIT 没有新移植，沿用 [Renderer 来源账本](../porting/renderer.md)。本地 terrain.mjs 是旧 value-noise 基础的场景造型与参数编排，不冒称侵蚀或成熟地形算法移植。球体几何直接提取旧示例构造。

新增 GPU 成本来自各示例真实可见对象，而不是 UI 框架：Weather 只有单个离线 terrain product，稳态无 CPU 地形生成或 Cook；透明默认六片+双面球，压力32片手动选择。共享工具仅 DOM、几何构造、诊断，无跨示例 scene import。UI 默认隐藏面板，帧内只做 Orbit、必要运动/时钟与 render，不做每帧 GPU readback。

离线准备首次生成 source GLB 16,912,956 字节；最终 release 发布 8,798,615 字节（148 products/119 files，含各元数据对象），不含 Shader/WASM/引擎 bundle。401,408 源三角形固定。native assemble 实测 peakWorkingBytes 55,988,224，约53.4 MiB；768 MiB process 上限和512 MiB系统余量是预算，不是观测占用。输入 hash 不变时 prepare 直接复用 release；无 Runtime Cook fallback。对 generic scheduler 只增加显式 systemReserveBytes 参数，其他调用保持原18%总内存余量。

本机旧 Native Cooker 首次拒绝 `--domain-bytes`；按现有脚本重建后解决。第二次被默认18%系统保留/2 GiB组装准入挡住120秒，未篡改 OS 空闲内存绕过；texture-free prepare 改用生产 compiler API 的显式预算后成功。单元测试验证低内存下默认策略仍等待、显式小预算可准入。已有 scheduler 语义测试依赖本机空闲内存而超时，改为 mock OS 数值，断言保持不变。

## 实图与计时条件

Chrome headless / D3D12 WebGPU，adapter 报告 NVIDIA Turing（未公开具体 device/description）；1440×900，DPR1，renderScale1，VSM、FSR 开启，GI/AO/Bloom关闭。透明开SSSR，Weather默认关闭SSSR；这是两种不同工作量，不作同质量算法速度对比。

每个预设切换后至少35个实际提交帧；每窗口30个完整生产计时帧，使用既有 DevTools timestamp command span 和区间并集，读回完全结算后统计。静止和播放分别记录。单机单窗口、无锁频、未覆盖跨设备或长时P95资格，host是提交率而不是显示器present FPS。各scope是各自分布，不能相加P50/P95。work诊断变体保留但未混进正常shader窗口。

| Weather 预设 | GPU command P50 / P95 ms | host 提交/秒 | 主要执行阶段均值 ms |
| --- | ---: | ---: | --- |
| Golden Horizon（暂停） | 10.69 / 12.12 | 71.67 | NativeSurface 2.97，cloud initial 1.24，repair 0.04 |
| Clear Day（暂停） | 11.39 / 13.39 | 71.51 | NativeSurface 3.75，cloud initial 0.45 |
| Cloud Passage（播放） | 17.81 / 20.89 | 42.52 | NativeSurface 3.73，cloud initial 2.30，repair 1.71；30/30帧有IBL子阶段工作 |
| Sun Shafts（暂停，最终作者化云隙） | 24.38 / 26.04 | 40.19 | cloud/Fog initial 11.18，NativeSurface 3.39，repair 1.52 |
| Valley Fog（暂停） | 29.97 / 32.25 | 32.78 | cloud/Fog initial 15.13，NativeSurface 3.92，repair 2.10 |

| Transparency 预设 | GPU command P50 / P95 ms | host 提交/秒 | layered OIT 均值 ms |
| --- | ---: | ---: | ---: |
| Glass Gallery | 15.13 / 16.31 | 60.23 | 0.74 |
| Layered Colors | 18.38 / 20.33 | 47.93 | 3.11 |
| Crossing Surfaces | 18.16 / 19.79 | 44.96 | 2.58 |
| High Alpha | 18.14 / 19.78 | 45.50 | 2.45 |
| Overdraw Stress | 25.38 / 27.22 | 38.92 | 10.31 |

Weather主要昂贵路径仍为开启Fog后的联合视线积分；Default去掉额外Fog/反射是功能配置变化，不是算法提速。透明默认主要成本是NativeSurface、实体反射/Temporal等；压力模式实际overdraw主导。没有把旧混合场景47～68ms与新默认10～15ms作同质量速度提升声明。

首帧观测：Weather JS启动→首次实际提交约22.86s，catalog读取约40ms、cell activation约108ms、scene prepare约21.58s、119个pipeline；Transparency约15.76s。总queueMs是每任务等待累计，不是启动墙钟。Runtime地形Cook已消除，但异步pipeline串行准备仍占主导，不称秒开。数据是本机本次启动，不能当跨机器承诺。

## 原始资料与画面检查

仓库 `.local/showcase/weather-audit.json`（四个未改变预设与旧光柱窗口）、`weather-shafts-final-audit.json`（最终云隙覆盖窗口）、`transparency-audit.json` 保存逐帧原始timings、区间对账、work指标、配置与错误；`*-final-run.log` 是本轮运行日志。十个预设截图为 `weather-{golden,clear,passage,shafts,fog}.png` 和 `transparency-{gallery,layers,crossing,alpha,stress}.png`，纯画面 `weather-clean.png` / `transparency-clean.png`。这些是本地实际GPU截图，不是概念图或生成图。

检查结果：默认山谷具前中后山体、暖地平线、冷色低对比远景，没有原展示台/石柱；Clear显示实体阴影与PBR；Passage自动推进天气；Valley Fog为低层高度/有限局部介质。几何未见空洞/接缝，但轮廓仍有程序特征，远景网格与云重建较软。透明交叉/高alpha未见明显错误颜色爆炸；这不替代既有数值OIT oracle。双面球只是BLEND，没有假折射。UI默认隐藏高级面板，H隐藏所有DOM。Capture等待实际render提交再读取canvas。

每页完成预设矩阵后执行显式dispose，等待queue/fence continuations，跟踪API创建/销毁计数均为 buffer0/texture0；不是OS显存或driver驻留测量。整套联合production case原payload迁移至validation fixture，避免 showcase演进改变历史性能基线；本轮未重复执行全部M5大矩阵，因为没有生产renderer变化。

集中检查实际完成：`typecheck:weather`、`typecheck:transparency`、两个独立build、`validation typecheck`、local-assets四项合同、显式内存reserve合同、scheduler顺序/失败排空/容量合同、生成器Node语法检查、prepare缓存复用以及`git diff --check`。构建保留既有WASM Node模块externalization和大bundle提示，无构建失败。两页Settings/H键、真实PNG下载、运动、resize与Weather云隙Field/Fog→Golden复原均完成浏览器操作，console/page error为空。导出PNG已直接查看；截图读取安排在下一次实际render提交后。错误RGB编辑先拒绝`scattering > extinction`，不污染live输入。

## 明确未完成范围

- Sun Shafts 最终通过公开Weather Field作者化沿太阳投影贯通的云隙，实际清楚光路已出现。最终预设为单层低云，Shape/Detail=0，零密度中/高层；与其他三层自然云预设有明确视觉和成本差异，不宣称算法优化。云孔轮廓仍偏规则，未达到自然摄影级云隙；大气/雾重建仍软。Fog近场VSM消费网格约1.5km，远处不具精细几何体积遮挡。先前只加浓雾/改变太阳、近景岩块和未沿太阳投影贯通的云密度试拍均未改善，已撤除。
- 没有Blue Hour，没有外部岩石/植被/细节纹理；近景仍不能称摄影级AAA资产。云原有条带/软化未因示例拆分而修复。
- 已观察自动风场和动态透明运行，没有完成长时间相机运动的定量Temporal拖影验收；不提升算法画质资格。
- 冷启动pipeline仍慢，可能随驱动缓存变化。资源包是本地生成，首次工具准备需明确执行，不能把本机缓存命中写成全新环境零成本。
- 本轮目标是示例拆分，不重开M4/M5算法或承诺固定60FPS。

最终Sun Shafts追补：先前笼统判断“现有管线只能产生很柔光柱”不完整。实际试拍证实太阳在厚云中横向位移导致孔隙被再次遮挡；将真实密度孔沿太阳投影贯通后形成清楚光路。只改变场景Weather Field与profile，没有修改渲染算法。最终窗口与此前30.89ms不同输入，不作性能优化对比。
