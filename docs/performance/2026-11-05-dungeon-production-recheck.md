---
state: generated
verifies:
  files:
    - validation/tools/dungeon-runtime-analysis.mjs
    - validation/tools/analyze-dungeon-runtime.mjs
    - validation/tools/analyze-dungeon-recheck.mjs
    - validation/tools/run-dungeon-recheck.mjs
    - engine/src/framegraph/FrameGraph.ts
    - engine/src/framegraph/GPUCommandContext.ts
    - engine/src/render/FrameCoordinator.ts
    - engine/src/gpu/GPUBufferAllocator.ts
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/render/vsm/VsmReceiverDemandPass.ts
    - engine/src/render/vsm/VsmAllocatePagesPass.ts
    - engine/src/shaders/vsm_sampling.ts
---

# Dungeon 最新生产性能复核与 SSSR 基线

日期：2026-11-05，Asia/Hong_Kong。仅修改诊断工具和本报告；生产源码、默认质量和调度策略未修改，未提交、未推送。

## 源码与比较边界

当前 HEAD 是 `0de4c2dbef2ee41790188a0844b35a0426d34914`，包含 Scratch 提交 `ca99489705ab400e0553e44b4e82e882e410e742`，没有其后的生产修改。用 `git merge-base --is-ancestor` 和实际源码双重核对。

最近三份报告的精确快照均为 `3e1a83f3649ce018934b8f73d83bb2048e290cd8`：

- [第一轮](2026-11-05-dungeon-runtime-analysis.md)
- [架构成本分析](2026-11-05-dungeon-architecture-cost-analysis.md)
- [第三轮](2026-11-05-dungeon-runtime-round3-analysis.md)

本轮重新运行该快照作为 A，当前 HEAD 为 B。A 和 B 在同一浏览器版本、GPU、驱动上重新采样，不将旧报告数字直接拼成 AB。另建 `202e65698521b407006557eb80f07a1c516996b8`（P）与 `ca99489705ab400e0553e44b4e82e882e410e742`（S）相邻快照，用 P→S 分离 Scratch，用 S→B 分离 VSM。A→P 还有离线资产工具修改，因此 A/B 总收益不能全归于两项优化。

## 环境与方法

完整 Dungeon 加原始 playground，86875 source triangles、842 primitives、33 materials、24 images、801 Geometry Products。原始资产身份与资源预算从每次 `report.json` 保存。页面走生产离线 catalog/OEGPACK/TextureProducts 路径，不强制改回加载 GLB。

| 项目     | 配置                                                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------------------------- |
| GPU      | NVIDIA GeForce GTX 1650 Ti，4096 MiB                                                                                  |
| 驱动     | 581.42                                                                                                                |
| 浏览器   | Chrome 156.0.8078.82，独立临时 profile，headless，硬件 WebGPU                                                         |
| 画布     | CSS/output/internal 1920×1080，DPR=1，renderScale=1                                                                   |
| 相机 P0  | `[81.3429669628814,72.89780418053502,81.7156035649337]` → `[2.3355305679649696,7.058273851438002,-0.517943459206613]` |
| 相机 P1  | `[6,9,12]` → `[2.336,7.058,-0.518]`                                                                                   |
| 阴影     | stable-pcf，dirtyPageBudget=1287，角偏置0.45，深度偏置8，clipExtentScale=.25，transition=.11                          |
| 其他效果 | Ultra XeGTAO，3次降噪；Balanced SSSR/base-coat；FSR3 Native AA+jitter；physical sky+aerial；Bloom关；HZB开            |
| GI       | 主基线关闭；开启单列，不混合                                                                                          |
| 预算     | target-4gb，API envelope 2 GiB，geometry cap512 MiB；默认latency准入2帧                                               |

既有 `rendererDevTools` timestamp ring 与 scope227 测完整 command GPU Span；scope owner/stage 汇总测阶段。Span 不包含队列排队、标记之前上传、浏览器合成和展示。pass sum 与 union 分别计算，不能把 sum 和 span 相加，也不能将中位数之和当作整帧中位数。所有统计包含 n/min/P50/P95/P99/max，原始 JSON 保留每帧值。

Submitted FPS 由实际 `onFrameFinished` 提交通知和墙钟计算；RAF 是独立 host 时钟。render调用计时包含同步准备/编码，GI异步继续不能靠它完全覆盖。GPUCommandContext 的 finish/submit分别记录。Queue完成时间是现有 Promise 的浏览器观察延迟，不是GPU执行时间。

主测试三轮 ABBA、每次新建浏览器生命周期，串行GPU作业。每次默认静止先无计时4秒，再128有效GPU帧；近景流入/预热60帧/无计时/GPU，随后4秒相机路径、立即恢复、稳定恢复、看离场景、返回流入及稳定。移动capture会继续到128帧，完整capture包含停止后的尾段；`motion-only`按路径墙钟分段，不能把整个capture称作持续移动。前期运行路径起止以窗口4秒近似，后期额外保存精确路径起止。

近景预热60帧并不保证纹理细化完成。主序列中的 `interior-off/gpu` 据实际refinement标记为细化窗口；补充 `--settled-interior` 等待view-settled与pending=0才测真正稳态。不删除原始未settled样本。

硬件状态按1秒采样。连续满载出现thermal slowdown及300–1830MHz时钟波动，不能视为锁频实验。初始冷却阈值79°C有一次等待180秒仍停80°C而中断；保留记录，续跑阈值81°C。同频子集只是最近1秒传感器读数为1350MHz的观察切片，不证明每个GPU时刻均锁频，不替代完整未筛选结果。

## Scratch 生命周期核查

`FrameGraphResourceManager.release` 只将达到图内last-use的资源放回本command的available集合。`commandOwned`使`finish`不向全局池提前发布。`GPUCommandContext.finish`先完成encoder、queue.submit并捕获同一次队列Fence，再调用settle/releaseSubmitted发布到全局缓存。因此下一帧可以编码引用同一物理buffer/texture，所有GPU写、clear、copy仍遵守queue提交顺序。

Allocator以物理对象记录`lastSubmission`；旧Fence回调只有仍是最后一次提交时才处理该对象，不能释放新编码租约。trim/discardCache/owner destroy对尚未完成的最后使用保留pending退休；mapped buffer和staging继续按完成Fence隔离。中止前未提交的图回收本command租约，仍保留物理对象之前的lastSubmission。提交后publication抛错仍占用slot直到已捕获Fence完成。没有删掉Fence，也没有将CPU写mapped staging跨帧共用。

FrameCoordinator默认2、throughput3个slot；计账使用active+pending+staging的exclusive物理压力，已提交且可queue-order复用的cached baseline只计一次。它仍保留slot上限、旧extent退休和其他owner容量准入。实际2帧在途表示CPU和队列可重叠，不表示同一个queue上的两个完整GPU帧同时执行。

原版和新版稳态池均为225499884 bytes（215.053 MiB）：buffer74649604 + texture150850280。A的3buffer/28texture大部分在pending；B同样数量在cached且reclaimable=0，含义是可供队列后继复用、尚不能立即销毁。100%重复get身份在A也能发生，它本身不足以证明跨未完成帧复用；结合inFlight、提交间空档和补充未完成Fence下的对象复用计数才成立。

## VSM 源码核查

Filter mode进入`GpuNativeMaterialScene` snapshot，构成实际WGSL/source及AppearanceProgramRegistry完整descriptor identity。NativeSurface消费publication里的pipeline；不是只改CPU标记。profile改变走既有异步candidate→commit→旧publication Fence退休，数值偏置和光源参数仍走uniform。实际默认两个native程序，稳定期不应每帧创建filter pipeline。

stable-PCF生成query直接返回Castano kernel，不读取mode做Point/PCSS分支；相邻clip端点共享一个调用位置。过滤算法和选中路径采样数未减少：每端点9个重建bilinear tap，每tap4个深度比较，共36；页内通过一次textureGather取4深度，跨页路径最多4次textureLoad及页面查找，不能将36个比较称为固定36条采样指令。clip过渡最多两个端点。原动态uniform分支也不会必然执行未选中的kernel，故不能声称“删除PCSS分支”等于按其采样数节省。静态源可证明分支与内联结构变化，机器ALU/指令/register数量需要厂商编译器或硬件profiler，本轮WebGPU timestamp不能提供。

Page Allocation当前链路是receiver完整请求bitset/score→活跃word summary/稳定compaction→按活跃word indirect histogram/count/admit→按已admit request touch/miss prefix/scatter→有miss才collect slots→实际miss indirect allocate→dirty-slot bitset完整预算/最老页保证服务→actual selected indirect content commit。page-table identity、coarse优先、确定性tie、dirty backlog和raster完成检查保留。

默认41120虚拟entries对应1285 demand words；新的summary仅41words，不代表消灭所有固定扫描。prefix仍有64lane同步；publish_dirty读98个slot bitset words；有miss时仍需遍历3136slots；receiver仍完整1080p。生产residency的dispatch命令13→11，另增加reset及compact pass，不能把降低有效workgroups等同于整帧所有dispatch/API数都下降。prefix/atomic不具有独立生产timestamp，整体scope198只证明整段净成本；未直接测得原子指令stall周期。

## 原始数据与复现

原始数据目录：`.local/validation/dungeon-production-recheck/`；相邻快照目录：`.local/validation/dungeon-production-recheck-attribution/`。`sequence.json`保存顺序/退出码；每次`report.json`保存revision、配置、浏览器/GPU、加载、传感器、错误及释放。每窗口`.json`为CPU/资源/host采样，`.capture.json`为GPU原始timestamp、scope与topology。`source-fingerprint.json`核对生产源文件运行前后SHA256一致。截图保留完整playground与近景，不用截图代替数值质量验收。

```powershell
git worktree add --detach D:/code/EEngine-perf/old-report 3e1a83f3649ce018934b8f73d83bb2048e290cd8
git worktree add --detach D:/code/EEngine-perf/pre-scratch 202e65698521b407006557eb80f07a1c516996b8
git worktree add --detach D:/code/EEngine-perf/scratch ca99489705ab400e0553e44b4e82e882e410e742
# 每个worktree复用已安装依赖与相同.local资产，分别生成自己的engine/.test-dist。
npm --prefix engine run build:test
# 在各自examples目录启动vite，B/A/P/S分别为5173/5174/5175/5176。
npm exec -- vite --host 127.0.0.1 --port 5173 --strictPort
node validation/tools/dungeon-runtime-analysis.mjs --suite recheck --rounds 1 --frames 128 --window-ms 4000 --warmup 60 --source-root D:/code/EEngine-perf/old-report --url http://localhost:5174/integrated/dungeon-warkarma-texture-compression/index.html --out "D:/code/EEngine - 副本/.local/validation/dungeon-production-recheck/manual-A"
# 相同参数替换source-root/url/out执行B，每轮A→B→B→A，三轮，禁止并发GPU。
node validation/tools/run-dungeon-recheck.mjs --rounds 3 --frames 64 --cool-c 95
node validation/tools/analyze-dungeon-recheck.mjs .local/validation/dungeon-production-recheck
node validation/tools/analyze-dungeon-recheck.mjs .local/validation/dungeon-production-recheck-attribution
```

补充审计使用 `--audit --resource-audit --facts --reuse-proof --settled-interior --inflow-capture --profile`；`--native-replay`复用既有exact-HDR NativeSurface oracle对冻结的完整Dungeon输入比较动态/专门化shader。审计额外copy/readback和API包装不混入主ABBA性能结果。GI使用`--gi --static-only`，三帧诊断使用`--admission-profile throughput --static-only --reuse-proof`，均独立临时页面。

## 三轮完整场景 ABBA 原始结果

以下数值不做时钟归一或删慢帧。GPU为ms，三元组为P50/P95/P99，括号为n及min–max。

| 窗口                            | A Submitted FPS | B Submitted FPS | A GPU Span                                  | B GPU Span                                  |
| ------------------------------- | --------------: | --------------: | ------------------------------------------- | ------------------------------------------- |
| 默认，无GPU计时                 |           17.89 |           22.57 | —                                           | —                                           |
| 默认，完整计时                  |           17.21 |           21.01 | 43.19 / 57.13 / 89.40 (768; 38.84–200.55)   | 44.13 / 63.53 / 125.18 (768; 39.17–196.15)  |
| 近景细化中                      |           13.02 |           15.14 | 48.86 / 67.75 / 145.24 (768; 44.48–318.21)  | 51.86 / 115.20 / 240.28 (768; 43.68–278.83) |
| 移动全过程capture（含静止尾段） |           13.98 |           15.97 | 50.44 / 103.38 / 226.86 (768; 42.27–287.18) | 54.97 / 105.10 / 231.19 (768; 40.02–331.70) |
| 移动后稳定                      |           14.66 |           16.87 | 48.51 / 92.21 / 228.01 (768; 42.24–279.26)  | 50.73 / 122.20 / 206.68 (768; 40.66–261.02) |
| 重新进入后稳定                  |           14.20 |           15.82 | 50.95 / 98.96 / 244.92 (768; 42.51–322.55)  | 51.63 / 149.41 / 218.66 (768; 41.59–242.62) |

默认无计时吞吐变化 **26.16%**；完整计时吞吐变化 **22.13%**。GPU Span mean **45.51 → 47.29 ms**；实测热态下整帧纯执行时间没有净改善，不能用Surface局部下降替代整帧结论。

| 默认完整计时指标      | A                                         | B                                           |
| --------------------- | ----------------------------------------- | ------------------------------------------- |
| RAF间隔 ms            | 13.88 / 14.15 / 14.31 (3397; 13.23–14.51) | 13.88 / 14.09 / 14.24 (2818; 13.24–14.44)   |
| 成功同步render调用 ms | 5.28 / 8.81 / 12.20 (812; 3.14–22.83)     | 5.44 / 8.88 / 12.96 (823; 3.12–36.09)       |
| queue.submit CPU ms   | 0.03 / 0.05 / 0.08 (812; 0.01–0.13)       | 0.03 / 0.06 / 0.09 (823; 0.01–0.13)         |
| encoder.finish CPU ms | 0.00 / 0.01 / 0.01 (812; 0.00–0.04)       | 0.00 / 0.01 / 0.01 (823; 0.00–0.06)         |
| Queue完成观察延迟 ms  | 50.25 / 63.69 / 95.97 (806; 43.64–207.00) | 84.03 / 127.82 / 212.71 (811; 54.25–295.14) |
| GPU命令间空档 ms      | 11.99 / 17.56 / 21.59 (762; 9.06–26.64)   | 0.13 / 0.20 / 0.63 (762; 0.11–2.90)         |
| pass sum ms           | 41.60 / 55.49 / 87.21 (768; 37.39–196.32) | 42.43 / 61.80 / 121.10 (768; 37.31–191.74)  |
| Span未覆盖区间 ms     | 1.48 / 1.87 / 3.03 (768; 1.42–4.35)       | 1.57 / 2.45 / 3.69 (768; 1.47–6.26)         |

Queue完成观察从约一帧积压增长到约两帧积压，是队列深度的代价，不能解释为queue.submit阻塞。默认GPU命令间空档从约12ms下降到0.13ms；这比CPU render本身微小变化更能解释吞吐提升。RAF约13.88ms（72Hz），实际提交约18–23FPS，因此不是VSync封顶，也没有后台节流证据；presented FPS仍未独立测得。上述默认窗口没有>50ms Long Task。

| 默认GPU阶段             | A P50/P95/P99 (n;min–max)                | B P50/P95/P99 (n;min–max)                 |
| ----------------------- | ---------------------------------------- | ----------------------------------------- |
| sssr                    | 14.82 / 19.52 / 28.76 (768; 12.83–73.81) | 16.46 / 24.65 / 34.10 (768; 14.45–105.21) |
| surface                 | 10.64 / 13.10 / 16.76 (768; 9.59–55.98)  | 8.28 / 11.63 / 17.66 (768; 7.41–46.91)    |
| xe-gtao                 | 6.45 / 9.05 / 14.00 (768; 5.46–82.36)    | 7.08 / 11.79 / 17.86 (768; 6.22–60.66)    |
| fsr3                    | 4.69 / 6.42 / 10.54 (768; 4.15–47.90)    | 5.16 / 7.99 / 11.83 (768; 4.64–41.03)     |
| vsm                     | 2.32 / 3.46 / 5.07 (768; 1.86–36.78)     | 1.84 / 2.99 / 4.28 (768; 1.63–13.35)      |
| visibility              | 0.75 / 1.26 / 2.23 (768; 0.65–11.89)     | 1.33 / 2.36 / 3.19 (768; 0.74–11.99)      |
| temporal-classification | 0.66 / 0.72 / 0.93 (768; 0.65–2.20)      | 0.66 / 0.89 / 2.03 (768; 0.63–3.72)       |
| hzb                     | 0.34 / 0.63 / 0.90 (768; 0.30–5.52)      | 0.36 / 0.64 / 0.95 (768; 0.33–2.17)       |
| aerial                  | 0.32 / 0.51 / 1.21 (768; 0.28–2.91)      | 0.35 / 0.60 / 1.83 (768; 0.32–2.35)       |
| present                 | 0.29 / 0.38 / 0.75 (768; 0.26–1.94)      | 0.31 / 0.45 / 0.81 (768; 0.28–1.92)       |
| physical-sky            | 0.15 / 0.19 / 0.37 (768; 0.13–1.19)      | 0.16 / 0.25 / 0.43 (768; 0.15–2.41)       |

VSM阶段不包括Native Surface内部的阴影采样；两者分开计时。stage surface还包含相关execution bins，NativeSurface owner才是其自身范围。P50不可相加；占比见同一组样本mean。

| ABBA运行   | 默认计时FPS | Span P50 ms | NativeSurface P50 ms | 页分配 P50 ms | 窗口平均GPU MHz |
| ---------- | ----------: | ----------: | -------------------: | ------------: | --------------: |
| round0-0-A |       18.31 |       42.54 |                 9.94 |         0.629 |         1483.13 |
| round0-1-B |       21.94 |       40.44 |                 7.40 |         0.157 |         1287.50 |
| round0-2-B |       22.89 |       41.33 |                 7.46 |         0.160 |         1264.29 |
| round0-3-A |       18.18 |       42.74 |                10.06 |         0.630 |         1350.00 |
| round1-0-A |       17.91 |       42.57 |                10.05 |         0.625 |         1350.00 |
| round1-1-B |       22.11 |       41.37 |                 7.27 |         0.155 |         1215.00 |
| round1-2-B |       19.23 |       45.98 |                 8.02 |         0.169 |          981.43 |
| round1-3-A |       16.34 |       44.35 |                10.21 |         0.631 |         1233.75 |
| round2-0-A |       16.19 |       44.72 |                10.26 |         0.647 |         1134.38 |
| round2-1-B |       21.12 |       47.08 |                 8.16 |         0.177 |         1084.29 |
| round2-2-B |       19.36 |       45.60 |                 8.01 |         0.172 |         1052.14 |
| round2-3-A |       16.44 |       45.59 |                10.43 |         0.686 |         1016.25 |

所有12次完成且errors为空，生产源码指纹运行前后未变。各轮尾部伸长与热降频相伴；不将1秒频率采样反推为每帧准确MHz。热态B的功耗/占用更连续，GPU长尾未消失。

## 物理占用、等待与热点转移

| 默认完整计时窗口         |       A |       B |
| ------------------------ | ------: | ------: |
| 实际inFlight每次提交后   |    1.00 |    2.00 |
| Scratch物理MiB           |  215.05 |  215.05 |
| Scratch pending MiB      |  215.05 |    0.00 |
| 账本total MiB            |  697.83 |  698.32 |
| 账本peak MiB             |  714.18 |  714.68 |
| GPU利用率mean %          |   80.65 |   98.35 |
| 功耗mean W               |   31.55 |   31.81 |
| 温度mean °C              |   89.00 |   89.92 |
| Graphics MHz mean        | 1261.25 | 1142.25 |
| 设备memory.used mean MiB | 1583.15 | 1598.35 |

软件账本只含已注册API资源估算，texture按格式/尺寸估算；不含全部驱动heap/pipeline/canvas。nvidia-smi memory.used是整块设备的驱动占用，包含其他进程/桌面，不是本页实际物理resident VRAM，两者均不能冒充精确进程VRAM。B并未增加第二套215MiB池；该默认窗口总账本仅约增加0.49MiB，包含VSM辅助存储和上传等差异。

| 最新默认GPU热点（同组mean占Span） | mean ms | P50 ms | 占Span mean |
| --------------------------------- | ------: | -----: | ----------: |
| sssr                              |   17.75 |  16.46 |      37.54% |
| surface                           |    8.87 |   8.28 |      18.76% |
| xe-gtao                           |    7.80 |   7.08 |      16.50% |
| fsr3                              |    5.64 |   5.16 |      11.93% |
| vsm                               |    2.02 |   1.84 |       4.27% |
| visibility                        |    1.42 |   1.33 |       3.01% |

SSSR仍是第一热点。Native Surface下降后，SSSR、XeGTAO、FSR3的相对占比上升；这些阶段未在本轮修改。GPU利用率由约81%升至98%，帧间空转减少后机器更接近持续GPU/热预算限制。B默认无计时约22.57FPS，远未达到72Hz刷新率，限制不是RAF/VSync封顶。近景细化还存在纹理transcode/流入工作和约5.8ms命令间空档，不能把所有视角都概括为零空档。

## 后续 SSSR 重构基线

基线必须使用本轮B（HEAD 0de4c2db）完整1080p、Balanced/base-coat、GI关、原相机和全部效果。主序列默认视角768有效GPU帧，SSSR stage P50/P95/P99=16.456 / 24.651 / 34.095 (768; 14.452–105.209) ms，whole command Span见上表。热态未锁频，后续重构需重跑同条件交替，不能直接以本表一个中位数判定净收益。

| SSSR默认阶段        | B ms：P50/P95/P99 (n;min–max)              |
| ------------------- | ------------------------------------------ |
| SSSR/base prefilter | 4.716 / 7.455 / 10.744 (768; 4.147–42.455) |
| SSSR/base reproject | 4.138 / 6.695 / 9.970 (768; 3.634–28.562)  |
| SSSR/base resolve   | 2.403 / 4.074 / 5.648 (768; 2.111–22.147)  |
| SSSR/base intersect | 2.468 / 3.888 / 5.106 (768; 2.195–7.109)   |
| SSSR/finish         | 0.803 / 1.030 / 1.533 (768; 0.780–4.051)   |
| SSSR/coat classify  | 0.627 / 0.980 / 2.160 (768; 0.568–4.203)   |
| SSSR/base classify  | 0.567 / 0.893 / 1.520 (768; 0.522–2.546)   |
| SSSR/coat prefilter | 0.035 / 0.052 / 0.066 (768; 0.029–0.166)   |
| SSSR/coat reproject | 0.033 / 0.049 / 0.068 (768; 0.027–0.293)   |
| SSSR/coat intersect | 0.033 / 0.049 / 0.068 (768; 0.027–0.164)   |
| SSSR/coat resolve   | 0.033 / 0.048 / 0.064 (768; 0.027–0.164)   |

| SSSR场景   | B P50/P95/P99 (n;min–max) ms                    |
| ---------- | ----------------------------------------------- |
| 近景细化   | 21.383 / 41.119 / 120.225 (768; 17.923–149.328) |
| 移动路径内 | 22.564 / 34.511 / 146.727 (359; 16.273–181.003) |
| 移动后稳定 | 19.154 / 32.777 / 105.923 (768; 15.032–203.266) |
| 重入稳定   | 19.465 / 43.879 / 123.678 (768; 15.244–139.168) |

本轮不改变SSSR ray数、质量、双lobe profile、采样率、工作域或调度。coat空工作仍保留，需由实际counter独立核对，不能仅凭材质观感断言无工作。

## 初始化、细化与流入

12次运行静态render state、asset报告、playground、预算、分辨率、adapter和Chrome版本逐字段相等，见 `configuration-verification.json`。每次sourceUnchanged=true。

| 指标 ms               | A                                                    | B                                                   |
| --------------------- | ---------------------------------------------------- | --------------------------------------------------- |
| firstUseful           | 8792.03 / 9321.40 / 9321.40 (6; 8377.40–9321.40)     | 8479.44 / 9318.17 / 9318.17 (6; 8089.73–9318.17)    |
| fullQuality           | 10426.96 / 11330.62 / 11330.62 (6; 9784.05–11330.62) | 9565.59 / 10636.61 / 10636.61 (6; 9324.84–10636.61) |
| 首prepare wall        | 5135.45 / 5526.70 / 5526.70 (6; 4927.97–5526.70)     | 4852.09 / 5200.51 / 5200.51 (6; 4651.41–5200.51)    |
| 首encode              | 28.78 / 51.62 / 51.62 (6; 26.65–51.62)               | 28.07 / 29.55 / 29.55 (6; 25.32–29.55)              |
| 首帧Queue完成观察     | 506.83 / 663.81 / 663.81 (6; 490.65–663.81)          | 492.29 / 791.79 / 791.79 (6; 458.39–791.79)         |
| 首帧完成到视角settled | 5075.11 / 5264.41 / 5264.41 (6; 4574.80–5264.41)     | 4596.02 / 4688.52 / 4688.52 (6; 4328.60–4688.52)    |

初始化是每次新profile、相同已存在离线资产的结果，包含shader编译/产品发布/驱动cache影响；不是HTTP全冷磁盘或原始资产cook耗时。首帧没有开启GPU timestamp capture，因此首encode与queue完成只代表CPU/host观察，不能伪作首帧GPU Span。

| 无GPU计时阶段 | A Submitted FPS | B Submitted FPS |
| ------------- | --------------: | --------------: |
| 近景流入      |           14.65 |           17.30 |
| 近景细化      |           13.19 |           14.94 |
| 移动结束立即  |           14.18 |           16.69 |
| 看离场景      |           18.98 |           21.23 |
| 重新进入流入  |           14.77 |           17.13 |

这些流入阶段保留原始资源需求与场景，没有以缩场景、禁用效果或降采样获得吞吐。主序列流入窗口没有GPU timestamp，补充work capture只作诊断，不补造未测主窗口GPU值。

## 相邻生产提交归因（另三轮交替）

顺序每轮 P→S→S→P，随后 S→B→B→S，3轮共24次独立完整场景静止运行，每次64GPU帧。此组从持续热态开始，无冷却锁频，95°C仅为runner等待阈值，并不表示锁温或合格性能阈值。按两个子实验分别汇总，S不跨子实验混算：

| 相邻对照    | 旧GPU Span ms                                    | 新GPU Span ms                                    | 旧NativeSurface ms                            | 新NativeSurface ms                            | 旧页分配 ms                              | 新页分配 ms                              |
| ----------- | ------------------------------------------------ | ------------------------------------------------ | --------------------------------------------- | --------------------------------------------- | ---------------------------------------- | ---------------------------------------- |
| Scratch P→S | 51.387 / 180.122 / 274.456 (384; 42.729–294.513) | 58.535 / 127.737 / 239.912 (384; 45.234–248.961) | 11.279 / 35.945 / 55.535 (384; 9.871–58.804)  | 13.027 / 17.373 / 54.366 (384; 10.315–60.705) | 0.827 / 2.988 / 5.044 (384; 0.631–5.050) | 0.858 / 1.710 / 6.119 (384; 0.666–8.073) |
| VSM S→B     | 60.697 / 116.391 / 229.467 (384; 48.837–244.356) | 54.917 / 165.098 / 245.721 (384; 43.657–257.457) | 13.236 / 17.504 / 55.491 (384; 10.990–61.210) | 9.542 / 15.975 / 53.018 (384; 7.600–55.752)   | 0.879 / 1.947 / 5.042 (384; 0.708–9.214) | 0.205 / 0.498 / 1.002 (384; 0.168–4.270) |

Scratch相邻提交再次消除帧间空档，未减少所选GPU算法工作；持续饱和后的GPU单帧变慢不能藏掉。VSM相邻提交中Surface与页分配显著下降，SSSR等未改阶段用作环境参照，但不把其时间比例当作精确机器时钟归一。单独filter冻结输入回放另列。

| 热态相邻窗口       | 计时Submitted FPS | GPU命令间空档P50 ms | 平均传感器MHz |
| ------------------ | ----------------: | ------------------: | ------------: |
| P（S含两个子实验） |             12.83 |              12.866 |           923 |
| S（S含两个子实验） |             14.92 |               0.156 |           892 |
| B（S含两个子实验） |             15.09 |               0.160 |           791 |

## 独立审计与完整输入过滤回放

此节带API包装、资源审计与按需GPU读回，吞吐不混入主ABBA。B默认GPU窗口411次buffer获取、3836次texture获取全部发生于该物理对象的既有最后提交Fence尚未完成时；A对应0次。B与A稳态池相同，故这是跨未完成帧的直接物理身份复用证据。

| 稳态每提交帧API（无GPU计时审计窗口）             |   A |   B |
| ------------------------------------------------ | --: | --: |
| GPUQueue.submit                                  |   1 |   1 |
| GPUDevice.createBuffer                           |   1 |   1 |
| GPUBuffer.destroy                                |   1 |   1 |
| GPUDevice.createTexture                          |   0 |   0 |
| GPUDevice.createBindGroup                        |   8 |  10 |
| GPUDevice.createComputePipelineAsync             |   0 |   0 |
| GPUDevice.createRenderPipelineAsync              |   0 |   0 |
| GPUCommandEncoder.beginComputePass               | 101 | 103 |
| GPUCommandEncoder.beginRenderPass                |  11 |  11 |
| GPUComputePassEncoder.dispatchWorkgroups         | 105 |  98 |
| GPUComputePassEncoder.dispatchWorkgroupsIndirect |  48 |  55 |
| GPURenderPassEncoder.draw                        |   2 |   2 |
| GPURenderPassEncoder.drawIndirect                |  17 |  17 |
| GPURenderPassEncoder.executeBundles              |   4 |   4 |
| GPUCommandEncoder.copyBufferToBuffer             |  48 |  49 |
| GPUCommandEncoder.copyBufferToTexture            |   0 |   0 |
| GPUCommandEncoder.copyTextureToBuffer            |   1 |   1 |
| GPUCommandEncoder.copyTextureToTexture           |   2 |   2 |
| GPUCommandEncoder.clearBuffer                    |  62 |  60 |
| GPUQueue.writeBuffer                             |  41 |  42 |
| GPUQueue.onSubmittedWorkDone                     |   1 |   1 |

两边steady createBuffer/destroy各1次均为 `VT/feedback frame header` 64bytes，不是Scratch复制。pipeline创建0，native registry均2个program/2个referenced；新VSM reset/compact引入额外2个compute pass、2个bind group、1个buffer copy和1次writeBuffer，direct→indirect迁移，总dispatch调用153→153。GPU有效workgroups下降不能靠API命令总数证明。FrameGraph宏图两边58个声明pass、50个可执行pass，50个声明transient、34个live transient；allocator每帧3buffer+28texture get（图内别名使物理对象少于逻辑产品），不是重复分配50套资源。

全API资源审计默认窗口A live 826.88 MiB、B 832.34 MiB，峰值分别 847.23 / 852.70 MiB；unknownFormats为空。比注册账本更完整，但仍是显式API容量，非物理resident VRAM；队列buffering/小上传可增加有界工作集，不能宣称零额外内存。

| 冻结完整Dungeon NativeSurface回放 | 动态P50/P95 ms  | 专门化P50/P95 ms | P50节省          | exact HDR最大byte差 |
| --------------------------------- | --------------- | ---------------- | ---------------- | ------------------: |
| point                             | 8.466 / 10.088  | 5.866 / 7.275    | 2.601 ms (30.7%) |                   0 |
| stable-pcf                        | 9.999 / 10.202  | 7.070 / 8.563    | 2.929 ms (29.3%) |                   0 |
| soft-pcss                         | 10.445 / 11.839 | 10.099 / 11.314  | 0.347 ms (3.3%)  |                   0 |

1920×1080、实际production winner/geometry/material/lighting/AO/VSM provider输入、每mode7轮ABBA、前2轮预热，余下各10个timestamp样本。只计Native winner shading scope，输出比较覆盖HDR全像素。保持真实material程序和2个bin；测试暂时冻结Renderer并复用既有比较oracle，完成后恢复render。此回放证明这份冻结输入的等价与成本，不覆盖运动全时序/所有阴影边缘。首次Point两种variant编译约3.27/4.92秒，Stable复用registry约40/36ms，Soft新专门化约5.37秒；这些混合cache结果不适合作冷编译成本AB，但证明不是免费无限pipeline family，默认只保留实际profile的bounded registry owner。

| 等待view-settled后的近景（单次审计补测） | A                                                | B                                                |
| ---------------------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| GPU Span ms                              | 58.663 / 185.725 / 241.617 (128; 48.606–289.973) | 63.402 / 150.077 / 251.963 (128; 50.205–290.293) |
| SSSR ms                                  | 23.057 / 96.446 / 110.645 (128; 18.393–139.395)  | 25.800 / 37.155 / 114.838 (128; 20.742–144.155)  |
| NativeSurface ms                         | 11.970 / 16.697 / 76.808 (128; 10.242–87.182)    | 11.184 / 15.481 / 54.227 (128; 9.169–75.291)     |

该近景补测只有一次且有审计开销，适合确认完整稳态工作和热点，不代替三轮主AB。主序列与补测没有强制减少纹理工作。

## VSM实际需求与更新工作

每个work窗口32帧，在residency pass结束后同command复制已有COPY_SRC buffer，仅诊断不反馈生产决策。以下是B的min–max；A默认/近景需求范围相同，移动按墙钟路径采样，实际帧率不同，不能要求逐帧需求完全相等。

| B窗口（32帧）          | Active words | Raw demand | Admitted  | Hit       | Miss   | Dirty / Selected | Evictions | Pending |
| ---------------------- | ------------ | ---------- | --------- | --------- | ------ | ---------------- | --------- | ------- |
| interior-inflow-work-0 | 181–182      | 1575–1585  | 1575–1585 | 1575–1585 | 0–0    | 0–0 / 0–0        | 0–0       | 0–0     |
| interior-work-0        | 181–182      | 1575–1585  | 1575–1585 | 1575–1585 | 0–0    | 0–0 / 0–0        | 0–0       | 0–0     |
| motion-work-0          | 89–144       | 1093–1527  | 1093–1527 | 1014–1484 | 14–215 | 14–215 / 14–215  | 0–45      | 0–0     |
| return-inflow-work-0   | 89–89        | 1101–1102  | 1101–1102 | 1101–1102 | 0–0    | 0–0 / 0–0        | 0–0       | 0–0     |
| default-work           | 89–89        | 1101–1102  | 1101–1102 | 1101–1102 | 0–0    | 0–0 / 0–0        | 0–0       | 0–0     |

所有这些样本allocationFailures=0、pending=0，默认及近景稳态miss/dirty=0。Page allocation并不是每帧为全部需求重新分配：hit仅touch，miss才分配；dirty与selected在本组动态样本一致，但存在backlog时两者可不同，不能混称分配数量。本轮独立页链路oracle覆盖其三组输入的精确状态；pressure/backlog专门oracle未在本轮重跑，不将已有覆盖冒称本轮通过。

默认89/1285 active words约6.93%，histogram/count/admit的word dispatch从完整域约21组降至2组；近景181–182words约14.2%，约3组。1101–1102admitted requests约18组touch/scatter，miss=0时allocate/collect_slots的indirect X=0；commit selected=0亦为零有效组，但API dispatch命令仍编码。compaction读41summary words、prefix_admitted只读约2/3个active组总量，prefix_misses约18个request组；不能宣称没有prefix/barrier。移除missingPages全buffer clear和重复full-domain miss scan，dirty-slot bitset仅访问候选slot。

新receiver为第一次从0变为非0的demand word额外发summary atomicOr；histogram保留workgroup本地32桶及非零桶global atomicAdd，touch仍有每hit telemetry atomicAdd。原子成本是scope198/receiver总时间的一部分，没有独立硬件stall计数，不能编造“atomic周期降低百分比”。这轮主要获得调度域缩小和固定扫描清理净收益，不只是CPU资源管理改善。

## CPU分配与GC证据

主ABBA无>50ms Long Task的默认窗口已列。独立profile记录CPU与heap采样和trace，包含已回收对象；trace的GC事件可能嵌套、跨worker，不能全部相加当主线程停顿。profile窗口前后快照序列化也有显著开销，因此不以审计profile证明生产CPU提速。

| 独立profile             | A         | B         |
| ----------------------- | --------- | --------- |
| 采样wall ms             | 8613.66   | 8484.28   |
| CPU profiler GC self ms | 116.97    | 109.59    |
| trace GC事件数          | 16        | 29        |
| 采样估计分配bytes       | 253170064 | 308017944 |

分配来源包括GeometryPageStreamingRuntime、ScenePublication、preparePublication、Map/entries和诊断innerSerialize/V8 API；不是零分配运行时。default无probe成功render CPU P50约3.98→3.96ms，未证明明显CPU准备/编码成本下降；主要变化在准入后队列不再饿死。GPU timestamp capture中的Scene prepare/View prepare/Execute分段以及finish/submit原始分布保存在recheck-analysis.json，异步GI需单独看，不能把同步render时间冒充完整CPU关键路径。

## GI、三帧准入与GPU正确性收尾

GI单独完整场景，32768 capacity、8 cascades、4 baseSamples、guiding/radialDepth/multiBounce开启，未减少质量。每版一次，热态且非ABBA，不作正式收益资格。

| GI开启              | A                                                | B                                                |
| ------------------- | ------------------------------------------------ | ------------------------------------------------ |
| 无计时Submitted FPS | 11.48                                            | 11.96                                            |
| GPU Span ms         | 64.502 / 118.861 / 234.889 (128; 58.038–269.569) | 72.381 / 167.309 / 256.399 (128; 60.853–319.602) |
| SurfelGI stage ms   | 17.004 / 26.286 / 65.374 (128; 14.275–105.462)   | 22.404 / 48.977 / 87.778 (128; 16.464–181.793)   |
| inFlight峰值        | 1                                                | 2                                                |

GI两版errors为空，释放textureOwnerZero=true、geometry totalBytes=0。B更低时钟下Span明显增加，无计时吞吐只约+4.1%；无法据此证明GI场景稳定提速。

独立throughput profile诊断实际inFlight=3/peak=3，buffer+texture物理池仍225499884bytes，含staging的瞬态物理225517600bytes，exclusive17716bytes。该profile只在诊断页面设置，不改生产默认；默认仍2帧。三帧不是自动更高FPS的承诺，额外排队增加完成延迟，此次无计时 15.98 FPS不可与不同热状态的默认窗口直接排序。

`node tools/gpu-oracle.mjs queue-ordered-scratch --json` 本轮通过：不等待Fence连续提交3帧，仅1个144MiB物理buffer与1个1024byte纹理，精确输出 `[1,1,18,1,35,1]`，全部纹理像素正确，teardown账本归零。该输入独立于Dungeon，不以它替代完整场景资源审计。

`node tools/gpu-oracle.mjs vsm-page-chain-performance --json` 本轮通过：1080p receiver reset/coarse→residency旧/新owner相同输入、raw bits/scores/page table/meta/admitted/allocation/overflow逐byte相等，8轮ABBA、前2轮预热，每variant12个有效样本。

| 隔离完整页链路 | Active words | 旧P50/P95 ms  | 新P50/P95 ms  | P50节省  |
| -------------- | -----------: | ------------- | ------------- | -------- |
| spread=0.1     |           22 | 1.871 / 1.875 | 1.802 / 1.815 | 0.069 ms |
| spread=64      |          207 | 2.627 / 4.321 | 1.981 / 2.180 | 0.646 ms |
| spread=8192    |           72 | 1.022 / 1.245 | 0.833 / 0.840 | 0.189 ms |

页链路净收益依输入而变，不能把residency局部70%以上下降外推到包含全分辨率receiver的完整VSM链路。最小oracle不是Dungeon性能AB，原始samples全部保留。

SSSR实际counter补充：

| 视角，每32帧双lobe | Base ray count P50/P95 | Base tile count P50/P95 | Coat ray/tile |
| ------------------ | ---------------------- | ----------------------- | ------------- |
| default            | 798174 / 802870        | 21626 / 21638           | 0 / 0         |
| interior           | 820407 / 822731        | 20462 / 20472           | 0 / 0         |

Coat实际0ray/0tile，但classify和后续零工作indirect dispatch仍有时间；后续SSSR重构可以准确以这些原始工作量和现有质量为对照，本轮不更改该路径。

## 最终判断与证据边界

1. **Scratch成功兑现了架构目标**：默认1→2帧实际在途；诊断可到3帧；同一物理池在旧Fence完成前复用，没有复制完整Scratch、没有扩大预算。默认命令间空档约12→0.13ms，主AB无计时Submitted FPS+26.2%。CPU render准备/编码本身基本不变，Queue完成观察延迟因队列更深增加。
2. **Filter Specialization成功**：完整生产NativeSurface消费专门化源码；默认实际owner P50 10.154→7.768ms，冻结同输入Stable PCF约省2.929ms、HDR全byte一致。Soft PCSS本次只省0.347ms，收益小。没有减少选中算法采样；硬件ALU/register/指令数量尚未测得。
3. **Page Allocation成功降低真实GPU执行成本，但整帧贡献小**：完整Dungeon默认scope198 P50 .631→.168ms，约省.463ms；相邻提交也重复。完整页链路按输入净省.069–.646ms。新增reset/compact和2个bind group是实际成本，总API dispatch数没下降，收益来自有效工作域与清理量减少。
4. **整帧GPU净提速未在这台机器的主热态AB中兑现**：默认GPU Span P50 43.189→44.134ms，mean45.508→47.287ms，B长尾更大；局部省下的时间被更低时钟及其他大阶段耗时增长抵消。相邻VSM热态Span P50 60.697→54.917ms、mean68.097→65.529ms，有整体下降，但不能当作锁频精确收益。不能承诺两项优化整帧GPU固定省多少ms。
5. **当前FPS限制转为持续GPU像素工作和热预算**：默认SSSR第一，随后Surface、XeGTAO、FSR3；GI开启时SurfelGI又成为大头。不是VSync封顶；近景细化还有上传/transcode/队列空档。没有新发现的整池复制或无限退休增长。

未证明项：全运动序列所有阴影边缘/历史稳定性的严格图像AB、厂商机器指令计数、独立进程物理resident VRAM、compositor presented FPS、锁频统计置信区间、GI正式重复性能资格。本轮只可确认截图无明显破图、冻结输入exact HDR和所跑GPU精确状态通过；宿主原有`acceptance: NOT PASS`仍是未完成完整视觉资格的标签，不能改称全Renderer画质验收通过。abort/retry/device loss的源码链路已检查，本轮未故障注入全场景，不复用旧测试结论冒充新鲜通过。

本轮实际检查：所有诊断脚本`node --check`、`git diff --check`；12次主AB、24次相邻AB、A/B重审计、GI A/B、3帧诊断、SSSR计数、2个GPU oracle。生产源码/默认配置无diff；HEAD不变；未commit、未push。新鲜build:test用于隔离旧快照供给原生模块，完整Renderer构建/无关测试未重复运行，因为本轮没有生产源码修改。
