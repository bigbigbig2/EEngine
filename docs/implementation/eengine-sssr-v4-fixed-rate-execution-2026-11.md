---
id: eengine-sssr-v4-fixed-rate-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-sssr-v4-fixed-rate-2026-11.md
    - engine/src/render/reflections
    - engine/src/shaders/sssr_work_prepare.ts
    - engine/src/shaders/sssr_temporal.ts
    - engine/src/shaders/sssr_spatial.ts
    - engine/src/shaders/sssr_composite.ts
    - engine/src/render/program
    - engine/tests/oracle/sssr-algorithm-gpu.mjs
    - engine/tests/oracle/sssr-production-gpu.mjs
    - engine/tests/contract/sssr.test.mjs
    - validation/tools/dungeon-runtime-analysis.mjs
    - validation/tools/sssr-v4-inspect.mjs
---
# SSSR V4 Fixed-Rate 执行记录

日期2026-11-05（Asia/Hong_Kong）；开工HEAD `d0426676faba5a0b220e00210457291c0fe3c2ac`，初始工作区干净。按用户授权连续完成三个大工作块，整个功能闭环后集中测试；不使用子agent、不调用仓库外skill。实现与验证完成后按用户授权提交本地 Git；未推送远程。

唯一设计：[Fixed-Rate V4](../design/eengine-sssr-v4-fixed-rate-2026-11.md)。源码是实现事实；下列测试不提升为旧FidelityFX denoiser同值或完整donor adoption。

2026-11-14粗糙度Q1续作由[原生性能重构执行计划](eengine-native-scale1-performance-reconstruction-execution-2026-11.md#11-步骤一n2粗糙度工作路由实施)记录当前实现、数值/生命周期检查及实际收益；下文为V4初次切换记录，不覆盖新profile。

## 工作块1：合同与资源

- 设置一次性迁移至默认`reflectionResolution: low-rate`，手动`full-rate`；旧quality/varianceThreshold从公开API、preset、Dungeon/Bistro/Sponza/Kitchen控件和活跃测试删除，无转发兼容。
- Native全率Receiver/HDR/Identity/Motion/曝光合同保留；Renderer准入、FrameProgram topology/capture extent与late bindings共同消费显式rate。
- 24B工作面（精确pixel、reverse-Z、两packed half4）双缓冲；身份借读Native current/previous128-bit纹理。每Lobe两份Radiance和statistics，scratch按工作域，不再分配旧full normal/depth history、tile averages、reprojection statistics或prefilter variance。
- 资源创建前能力、active/candidate/retired准入与fence退休；切档替换完整workset，Abort不换readIndex/phase，Device Lost不发布失败帧。

## 工作块2：唯一生产管线

Prepare→固定one-SPP compaction→保留GGX/Hi-Z Trace→新的Temporal accumulation→固定九tap Spatial→全率身份/几何感知Finish。Full-rate仅同算法1:1工作域。

已删`sssr_reproject.ts`、`sssr_prefilter.ts`、`sssr_resolve_temporal.ts`、`sssr_denoiser_common.ts`，旧全图Raw→History copy、Tile queue/indirect denoiser、normal/depth全率快照和旧质档分支。新indirect12B只供Ray。两Lobe七mip为20 compute pass；命令数量不是收益主要依据。

关键实现复核：Seed.xy方向不变，Seed.z用于移动表面预期旧深度；两候选先geometry再信号，rate history的旧代表实际pixel中心参与权重；新Spatial写next history而不copy；Native baseline合并，因此缺任何所需lobe合格重建样本时完整保留HDR。没有额外frame submit、同帧GPU→CPU→GPU控制、自动rate/SPP/filter变更或全率例外队列。

AMD两个重新取回文件与manifest SHA256逐字节一致，原始源与`verified.json`在`.local/sssr-v4-sources/`。Wicked固定revision仅研究比较，没有复制其可变档profile。来源具体映射及保留/未覆盖范围见[来源账本](../porting/renderer.md)和[manifest](../../engine/src/render/assets/sssr/source.json)。

## 工作块3：集中验证与原失败分类

原始产物均在`.local/`，不提交大JSON/PNG。

- `sssr-v4-algorithm-first.json`：fixture readback缺WorkSurface COPY_SRC（GPU validation），修观察所需usage。
- 初始40B工作面复制身份使Full-rate1080p超过384MiB active ceiling（capacity），改24B精确映射并借用Native完整identity，未加预算或降档。
- `sssr-v4-production-first.json`：endpoint诊断inactive域被当成有效0，修Classify完整写域的-2 sentinel，Intersect invalid=-1语义保留。
- `production-second`至`fifth`：旧Oracle要求`gpu-completion`优先于同时存在的`publication-ready`。新View composition诊断优先级不同；测试改为直接检查未解fence、无替换owner、frame不前进，未跳过退休断言。
- `production-sixth`至`eleventh`：场景重新进入时Oracle沿用旧View的captured lighting/AO，readback copy引用已销毁纹理。实际生产Surface输入及bindgroup无destroyed资源；把观察挂到每个真实NativeSurface/SSSR实例后修复。没有为测试保留旧owner。
- `production-thirteenth`：组合GI pinned noise URL受oracle server白名单403限制；补当前真实surfel-gi asset prefix，未关闭GI。
- `low-first`：已有Dungeon诊断拦截Vite热更新后另一Renderer模块，p.renderer未赋值；以现有demo host提供运行中renderer进行观察，修工具，未改产品。
- `low-B1`：性能中修改Shader触发Vite页面reload，runner在return阶段失去host；保留不完整报告，不计入最终完整样本。之后固定源码再测。
- 首次`npm --prefix engine run build`在esbuild清理系统Temp文件时Access denied；改本工作区独立TEMP/TMP重新执行，属于环境工具失败，不改源码绕过。

## 已完成的正确性与生命周期

独立算法GPU结果`.local/sssr-v4-algorithm-final.json`：8项。包含odd ceil域、one-SPP/tile counts、双lobe环境/HDR、曝光比、完整identity拒绝、abort/readIndex/rate publication、无代表表面保持HDR、skinny resize、非恒定反射信号的独立低率重建/HDR数值；另保留原VNDF24case、Hi-Z/NPOT、hit拒绝、128步预算退出和R32F70000长度/有效0/invalid-1数学检查。未把旧9×9/15tap/三阶段表示测试强行接新owner。

真实生产GPU结果`.local/sssr-v4-production-final.json`：28项，涵盖Native普通/Product/MASK、dense/compact、独立coat normal、base-only→dual abort/retry、完整Native response/baseline、材质/AO数值、motion/departure、exposure、settings/debug、FSR3/bypass、resize、scene重新进入、device loss/recovery，以及完整SurfelGI+VSM+AO+SSSR+FSR3组合。现有完整生产Oracle主要以full-rate隔离能量合同；low-rate几何重建由独立数值和下列完整宿主补齐，不能混称全量GPU像素画质等价。

`validation/tools/sssr-v4-inspect.mjs`运行完整Dungeon+原playground及54几何体Kitchen，`.local/validation/sssr-v4/inspection/report.json`：13检查点、errors=[]、complete=true。默认low/full/off、近景low/full、1281×721 odd resize、回1080p、四次切档、Kitchen low/full/off/真实history/raw。切回low实际owner分配精确一致、retired=0；对应13张PNG已人工查看关键low/full/history/近景。没有降低其他效果或缩场景。

1080p双Lobe实际API descriptor：Low-rate owner 84,454,312 B（80.542 MiB），Full-rate 302,182,312 B（288.183 MiB）；含noise、dummy、full Hi-Z，不含借用Receiver/输出。Low admission167,398,308 B（159.643MiB）含Receiver与输出预留。实际history/raw/statistics/length均960×540；Hi-Z/输出和借用Receiver仍全率。重复切档退回同一字节数且无retired残留，不宣称全部GPU资源少75%。

## 最终性能与图像证据

完整性能汇总在最终采样完成后追加；不把开发期单窗口数据冒充最终配对结果。环境为GTX1650Ti4GB、Chrome156、1920×1080、DPR1/renderScale1、原33材质/24图像/86875源三角形及原playground、GI Off、Ultra XeGTAO三次降噪、stable-PCF、FSR3 Native AA+jitter、physical sky+aerial、Bloom原关闭。Full-rate是同V4算法，旧算法只在隔离worktree `D:/code/EEngine-perf/sssr-v3`。

Low-rate已知限制：固定2×2代表无法保证薄物体/亚像素镜面都有射线，缺样本保Native环境；高频亮反射与随机粗糙反射仍可见颗粒，full-rate细节更完整。静态截图不证明所有动态光照/长期画质资格，必要边界以数值与motion窗口共同判断。GPU热降频/时钟差异随原始传感器记录，不做锁频或普适收益承诺。

## 最终全Dungeon实测（A→B→B→A，另测同V4 Full-Rate）

所有窗口每视角64个实际GPU样本；P50/P95取每帧Owner合计/完整Span自身分布，不相加各pass分位数。表中GPU三数均Mean/P50/P95（ms），FPS是墙钟Submitted，未以1000/Span冒充FPS。

| 样本 | 视角 | SSSR Mean/P50/P95 | GPU Span Mean/P50/P95 | Submitted FPS |
| --- | --- | --- | --- | --- |
| old-A1 | 默认 | 17.293/16.157/26.425 | 46.191/43.846/61.828 | 21.89 |
| old-A1 | 近景 | 22.948/22.726/25.145 | 55.222/54.908/57.664 | 18.11 |
| final-low-B1 | 默认 | 8.356/7.953/10.229 | 36.110/34.260/47.456 | 27.56 |
| final-low-B1 | 近景 | 9.384/8.863/11.146 | 41.682/40.198/52.341 | 24.18 |
| final-low-B2 | 默认 | 8.444/8.059/11.211 | 37.811/34.691/48.282 | 26.57 |
| final-low-B2 | 近景 | 10.365/8.948/12.739 | 48.531/39.011/123.276 | 20.89 |
| old-A2 | 默认 | 15.056/14.778/16.223 | 40.836/40.782/43.422 | 24.45 |
| old-A2 | 近景 | 21.379/19.423/29.349 | 52.411/47.374/71.411 | 18.90 |
| final-full | 默认 | 17.509/16.104/27.946 | 50.637/46.354/78.387 | 19.32 |
| final-full | 近景 | 23.784/20.207/41.429 | 66.453/53.391/137.054 | 15.35 |

两轮默认窗口等权均值：SSSR 16.174→8.400 ms（-48.1%）；Span 43.514→36.961 ms（-15.1%）；Submitted FPS 23.17→27.06（+16.8%）。这只是本机这组热状态观察，不承诺跨场景或锁频收益。

默认Low达成≤10ms，近景B2 Mean10.365ms、P95 12.739ms，未做到所有窗口都≤10ms。Motion及post/return完整分布在summary.json，含原始长尾；没有剔除热降频或额外场景工作来美化结果。Full-rate同V4全工作域在本轮低时钟下默认17.509ms、近景23.784ms，不能宣称全率更快。

| Run | 温度min/mean/max°C | Clock min/P50/max MHz |
| --- | --- | --- |
| old-A1 | 81/89.3/92 | 300/1185/1665 |
| final-low-B1 | 80/88.7/91 | 300/1230/1845 |
| final-low-B2 | 80/88.9/91 | 300/1155/1695 |
| old-A2 | 75/88.2/92 | 300/1350/1710 |
| final-full | 83/89.3/91 | 300/1050/1350 |

传感器1秒采样，75–92°C且software thermal slowdown出现；非锁频。Full-rate更低频，不作质量档之间精确速度倍率。旧A1与A2、B1与B2全部原始数据保留，时钟与其他GPU工作解释Span不同于SSSR变化，不能把全部整帧差都归给SSSR。

实际SSSR owner：V3 207,963,092 B（198.329MiB）→Low 84,454,312 B（80.542MiB），减少123,508,780 B（117.787MiB，59.39%）。V4Full302,182,312 B（288.183MiB），因为其新完整work geometry/statistics大于Low；无第二套旧history。全设备descriptor默认窗口A1/A2为873,909,985/872,747,533 B，LowB1/B2为750,024,417/750,401,825 B；不同编码scratch不能当效果owner精确差，driver VRAM另见sensor memory.used。Full切档actual owner峰385,817,420B包含低率旧代，完整device descriptor peak1,130,560,309B；切回Low并等fence后84,454,312B且retired0。

CPU `render()`调用统计含0成本的deferred attempts，默认A1/A2平均1.357/1.420ms、Low1.854/1.743ms，不是纯SSSR encode，未宣称CPU提速；P95与原始calls/submissions均保留。旧双Lobe21→新20 compute pass；无效coat仍有固定Classify/Temporal/Spatial，但ray indirect=0。没有仅靠coat一帧值为0删除可变能力。

额外facts在`final-low-facts`：默认base rays344,317、active tiles5,506；coat0/0；近景base324,439、tiles5,211，coat0/0。work域960×540，队列capacity518,400；count是GPU直接readback的冷诊断，不参与本帧控制，勿把facts窗口较低FPS算进性能。

截图：`inspection/dungeon-default-{low,full,off}.png`、`dungeon-interior-{low,full}.png`、`kitchen-{low,full,off}.png`及history/raw/resize；原旧A1/A2 default/interior截图保留。观察到low高频/薄几何反射更弱与部分颗粒，full较完整；无明显跨身份漏色/黑洞。固定小核不是消灭全部随机噪声，未宣称与旧版或Full数值等价。

汇总工具：`node validation/tools/analyze-sssr-v4.mjs` → `.local/validation/sssr-v4/summary.json`，原始每帧capture/SourceSHA/资源/提交/温度/网络/错误/释放均在各run目录。旧worktree仅额外复制demo观察入口（未改变旧生产Shader/设置），运行根与fingerprint记录其差异。所有完整run completed/sourceUnchanged=true、errors=[]。

复现：先`npm --prefix engine run build:test`；启动当前examples Vite5173与隔离旧worktree Vite5180；运行`node validation/tools/dungeon-runtime-analysis.mjs --suite recheck --rounds 1 --frames 64 --window-ms 3000 --warmup 60 --settled-interior --facts --resource-audit --out <run>`，旧版加`--source-root D:/code/EEngine-perf/sssr-v3 --url http://localhost:5180/integrated/dungeon-warkarma-texture-compression/index.html`，Full加`--reflection-resolution full-rate`。GPU作业串行。

最终检查：engine build/test-build、examples/validation typecheck、SSSR合同5+控件2、真实GPU算法8/生产28、13视觉生命周期检查点及完整Dungeon A/B/B/A+Full完成。没有跑全仓无关测试、没有厂商ISA/occupancy分析。首build的Temp权限失败已重试通过；最终oracle因纯能力门槛编辑触发stale build保护，保留`.local/sssr-v4-algorithm-stale-build.json`，新鲜build:test后重跑受影响Oracle。

停止边界：本模块实现及上述范围闭合；近景单轮Mean略超10ms、随机粗糙反射颗粒、薄物体Low限制、Full成本/非锁频资格明确保留，不恢复旧链、不降其他效果，不自动进入AO/VT或其他大模块。

追加容量核对：真实GPU独立输入0/1/64/65/513/1024 ray count，axis ceiling4，输出12B二维indirect，验证零工作与全部覆盖及每轴上界；新算法Oracle合计8项。
