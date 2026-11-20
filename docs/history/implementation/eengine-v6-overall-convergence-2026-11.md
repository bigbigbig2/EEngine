---
state: history
verifies:
  files:
    - engine/src/assets/AssetRelease.ts
    - engine/src/gpu/GpuVsmAdmissionAbi.ts
    - engine/src/shaders/vsm_allocate_pages.ts
    - engine/src/shaders/vsm_prepared_raster.ts
    - engine/src/render/pipeline/RendererCore.ts
    - validation/labs/architecture-reconstruction/analyze.mjs
---

# V6 全引擎收敛记录

**分支裁决：两项生产重构保留，V6 整体未通过。** VSM 等工作量收益成立，首屏和 VT 的原始目标未全部实现，大型场景目标硬件和完整套件仍待验证。以下实测属于 `perf/v6-architecture` 分支，主分支接线见[合流记录](#master-integration)。

## 冻结身份和条件

- 开工时本地与真实远端均为 `8d267cfd3e287e9604c05c65c0e10d070babd037`、工作区干净。独立 detached baseline 在 `.local/v6-convergence-base`；通过 junction 复用同一 Release 与固定 Spark 内核，不重 Cook。测试构建源码 SHA-256：基线 `8897058595e4f9c35d97f50149095efb95e4ec19aa65e6f1fd4b79d5c71a393c`，最终生产 `2d6fe3da1cc88e7d8c13a84a13f8d9f4404b497902fe56cf0bf716ea4569d999`，最终测试输出 `a834d8045ff5a4fe10089a791c6c76984b60092e9e178a14d2492b8a90b43129`。
- GTX 1650 Ti 4096 MiB，驱动 581.42，i7-10750H（6C/12T），可用系统 RAM 17,041,244,160 B，Windows Chrome 156.0.8078.82；CDP renderer ANGLE D3D11、WebGPU 硬件和独立算术读回成功。ANGLE 名称不是 Dawn backend 的证明；实际 Dawn backend 若未披露记 Unknown。不是目标 RTX 2060 SUPER 8 GB。
- Bistro Tavern-Front 原 pose `[9, 2.0203841, 17]`、FOV 45，Release `0cdefe8ea4c060f0a6e1e3ba07eac3cbca96ec6989817d1877575c8b365a8b29`；Dungeon Playground `a571326ab78a49bf741fcd9db63f9f6e65c1fe31596e990f1ac24ae861a980eb`。均为 1920×1080 / DPR 1 / scale 1，保留原效果档、SSE 与预算；Bistro 使用 stable-PCF、Performance AO、quarter-rate SSSR、Native TAA，无天气，天气用单独完整组合验证。新 Chrome profile 不等于 OS/driver cold。
- 主结果原件 `.local/validation/v6-convergence/`，天气组合按 `*-case-*.log` 连接对应原件。固定输入重放逐提交，局部计时不包括人为等待；自然往返按提交序号，不将不同时间戳域的分位数相加。命令 Span、生产 Union、CPU、提交间隔、完成延迟各有不同含义；实际 Presented FPS 未测。

## 架构裁决与切换

| 路径 | 当前所有权与决策 |
| --- | --- |
| 主帧 | `RendererCore` 形成 View 请求，`FrameProgram` 决定产品依赖，`FrameProgramLowering` 与 late bindings 接现役 owner；`CompiledFrameGraphCache` 缓存拓扑而非旧 GPU 对象。`GPUCommandContext` 的图内 lifetime 与 `FrameCoordinator` 的提交后资源复用/退休分开；场景事务跟在读取旧发布的命令之后，一次队列提交。失败编码丢弃候选，成功提交才推进 CPU 角色，fence 后释放在途存储。保留现有 owner。 |
| 资产/场景 | Release 定位→认证 range→有界 Cooked Worker→设备共享 Model/Geometry→独立 Scene 事务。M6 `d2cdd19f` 删除读取完成时的广播唤醒/重复定位认证入口，使用现有 Cooked credit；普通和 bulk 共用相同 LRU。没有新缓存、Driver PSO 重排或绕过验证。 |
| Geometry | 保留独立 View/Shadow cut、共享同 View 实例快照、有界 packet/间接执行及 HZB 条件恢复。累计编译时间、源三角数和 CPU 上界不是实际光栅数；冻结后的固定 VG 重放显示大尾主要不在 Main Visibility。大型实例扩展未资格化，不据缺资产结果修改 SSE 或恢复旧 arena。 |
| Surface/Lighting | 保留现有 Native Program → Execution Tiles/Bins → HDR/Seed/SSR Receiver；方向光仍单写。各 route 保有真实 Program/Binding 语义，未发现足以抵销新全屏分类或 General VM 的收益证据。Native 描述去重仍在 registry；没有改 M2 采样档。 |
| VSM | `d22fcdc3`：allocation `publish_dirty` 写原 32 B work record 的 cell 与物理原点，SAT/顶点/MASK 读同一产品；删除五份重叠的 work struct 及重复地址解码。顺序仍是 damage→allocate→shadow geometry→raster→commit→采样；深度债务只在现有安全 profile 生效，不延伸到 PCSS/透明/雾/多 View。无第二 atlas、额外 submit、readback、质量档或新增驻留字节。 |
| VT | Feedback 按 View 代次产生 Wanted/Used，已过 fence 的请求由 Residency admission 给出批量 CPU 输入；现有逐页 lease、copy/后置映射提交和失败撤销维持。默认与压力实景的 ready 多为零而八批处于收取中；copy 不是此瓶颈，不扩大池、不删细 mip。Release 定向准入不改变 VT provider 八槽。 |
| Effects | 保留 M5 固定档：quarter-rate 降 Trace/低率域，仍有全率合成和环境 Resolve；天气 endpoints 减产品尺寸，不等于重介质 pass 免费。AO 仍几何感知；M1 原生比例使用 Native TAA，真实缩放才消费 FSR3。未引入新的 Q1/Aggressive 档或自适应切换。 |

`2472ea74` 只迁移验证 owner 与 P99/同域汇总，不是生产优化。两项重构的 Cost Card、来源和独立失败见 M4 执行（历史归档 `6c526446:docs/implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md`）、M6 执行（历史归档 `6c526446:docs/implementation/eengine-v6-m6-startup-frame-resources-execution-2026-11.md`） 和 [来源账本](../../porting/renderer.md)。

## 性能证据

- **等工作 VSM**：同 96 发布/12 退休，重帧前九帧为同一 75,977,682 个候选与 71,316,377 个 SAT 相交；raster P50/P95 `12.517/14.483 → 11.731/13.828 ms`，prepare `2.294/2.687 → 1.835/2.425 ms`。保留有效候选，不用自然流送的工作量漂移给该机制多算收益。
- **Bistro 完整自然往返 ABBA**（`final-bistro-native-*`，每腿 768 个完整 GPU 样本）：

| 腿 | GPU command span P50/P95/P99 ms | GPU production union P50/P95/P99 ms | Union >30/50/100 ms | VG 上传 MB |
| --- | ---: | ---: | ---: | ---: |
| A1 | 15.60/69.66/75.56 | 14.81/68.88/74.71 | 143/139/0 | 55.93 |
| B1 | 17.17/78.91/90.57 | 16.38/78.05/89.78 | 198/189/1 | 105.46 |
| B2 | 17.04/79.82/90.64 | 16.12/78.12/89.72 | 200/191/1 | 105.08 |
| A2 | 17.30/83.49/93.32 | 16.52/82.84/92.41 | 207/200/1 | 103.88 |

工作接近的 A2/B1/B2 中 P95 下降约 `5.7%`，但 B2 最慢 `106.56 ms`（A2 `104.01 ms`），没有消除卡顿。A1 只上传约一半 VG，保留原腿，不能和候选平均后归因。CPU（timestamp 路径）A2 `9.20/16.87/25.71 ms`，B1 `8.60/15.93/22.80 ms`，B2 `8.86/15.20/22.65 ms`；不与普通提交帧或 Presented FPS混用。四腿资源释放后均无 live bytes。

- **真实启动和短程运动**：`range-{bistro,dungeon}-{A1,B1,B2,A2}` 用最终生产 SHA；Bistro 完整视角的两腿 `63.37/62.04 → 61.04/59.25 s`，首 GPU `23.67/22.41 → 24.87/21.03 s`，首完整材质 `45.63/44.23 → 45.71/42.70 s`。Bistro 正常窗口 CPU P50 `11.305/12.110 → 8.390/8.060 ms`；带时间戳的 graph encode P95 `6.010/6.410 → 4.540/4.330 ms`，不可把两个口径相加。Dungeon GPU production P95 `12.19/12.58 → 12.19/12.52 ms`，相当；终态 842 placements、99 PSO 一致，Bistro 完整品质 154 PSO 不变。Dungeon 有一腿首屏基线偏慢，不作净加速主张。
- **Bistro VT 压力往返**：`baseline-bistro-pressure → final-bistro-pressure`，同合法 `50/32/16 MiB`、1920×1080。冷机位目标 mip 到达 `35.98 → 36.71 s`；首次新区域缺页/真实淘汰在步骤 `3/67`，两腿相同。全程 `3554/1382 → 3525/1395` 淘汰/重载，峰值缺页 `1132 → 1170`；回到 `0…5` 且零缺页是 `74 → 75` 个提交帧、`5.02 → 4.38 s`，自然工作不完全等价，不把 wall-time 改善归于 VT 调度。物理页 `6626 → 6597`，copy `4003 → 3975`，staging 峰值同 `5.22 MiB`。有排队时基线 `337/344` 帧、候选 `347/352` 帧仍有八个收取批，ready P95 都为零。移动中没有固定新区域 mip 收敛帧数；资产 ready 的 CPU/WASM/网络 service 分解也不是逐页端到端 trace。最有价值的后续证据是同一请求序列的 Range slot 服务/等待和精确认证路径，而不是要求 atlas copy 再减少一个数量级。
- **Weather/OIT**：同测试 1080p，每窗 60 个固定档样本；最终生产 `B/B` 与同源码基线 `A/A` 均完成，中间另有一腿 M4-only smoke，不计最终结果。轻量静止 command span 的两腿 P95 `26.35/24.79 → 26.57/24.42 ms`；运动 `35.63/33.54 → 35.36/33.56 ms`，CPU P95 `5.11/8.88 → 7.25/6.46 ms`。无可复现天气净收益。原件保有静/动、clear/cloud/fog、OIT layer tail、视图 resize、设备恢复和图像输出。
- **主要 scope P95 毫秒（各自分位，不相加）**，最终短程 `range-*-B2`：Bistro/Dungeon 的首遍历 `0.92/0.66`、HZB recovery `0.33/0.13`、indexed raster `1.38/0.59`、Native bins `1.44/1.31`、NativeSurface `6.42/2.29`、方向光 `1.57/1.05`。SSSR 两个计时 scope 分别 `0.20/1.25` 和 `0.26/2.36`，XeGTAO full resolve `0.72/0.46`、其 temporal `0.72/0.59`，Environment Resolve `0.52/0.46`、Native TAA `1.18/1.05`、Present `0.39/0.39`。VSM receiver/allocate/commit 各 `0.07/0.13/0.07` 左右；atlas 峰值来自自然 VG 发布，不能从短扫 P95 `0.07` 推断几乎没有代价。范围内 FSR3 不消费，缩放/切换只做正确性，不记为零成本。VT feedback GPU 两段各约 `0.07 ms`，不是从 IO 到目标 mip 的耗时。
- 资源：短程 Suite 的 Bistro ledger 峰值约 `794 MB`、Dungeon `387.6 MB`；回收 live bytes 为零。NVIDIA 全局窗口采样 Bistro `1848–1868 MiB`、Dungeon `1332–1347 MiB`，不是按资源归因或峰值；JS heap 原件可读。GPU DRAM 带宽、物理每资源 VRAM、Driver cold、满负载下实际 Presented FPS 为 Unknown。

## 正确性、故障及未闭合项

- 当前 production build、`build:test`、engine typecheck、八个相关 example typecheck，Validation typecheck / 15 项 Node / registry 通过。GPU 当前源码通过 M1/M2/M3、Geometry window、Surface Production、SSSR algorithm/production、XeGTAO temporal、Weather N4/Renderer、Environment、VSM 深度/双裁剪/失效、VT upload/pressure/feedback、FrameGraph/queue scratch、多 View 及实景完整 Dungeon 798 placements，共 21 个 oracle。单独的 `asset-release` 合成资产 oracle 缺原 fixture（404）；`geometry-budgeted-residency` 尚在导入三个退休 Geometry 模块，未恢复旧 owner，不能当预算压力通过。
- 全 Node 原件保留。首次 1,149 项（984 pass / 165 fail，手工结束等待旧 Geometry fixture 的挂起子进程）；同挂载本地测试 cooker、60 s 单测限时后一轮 1,155 项（1,025 pass / 128 fail / 2 cancelled），基线一轮 1,027 / 126 / 2。同名比较发现仅候选失败的三项 asset activation fixture 为 native 工作集准入（单独复跑 12/12 通过），基线独有一项测试源 GLB 未挂载。大量共有失败如 fake GPU 缺 features、旧 page record / WebCook ABI8 模拟、缺上游编译工具。非全绿，不回填退休生产 ABI，不把剩余失败统称通过。改动涉及的 18 个 engine/tools 文件 format 仍有 12 个不符（基线同为 12），style 55 → 47 条；`git diff --check` 通过，不做全库格式重写。
- Bistro 基线首次失败为独立根未挂载 Spark，复用现有 pinned 源后重试成功；旧 VSM oracle 的 binding/量化合同已迁移并通过。大规模 authored 两用例无法获得原 `large.glb` / Cooked fixture，Pine/Zorah 的本地及共享 Release 路径亦无已验证完整原包；不替换资产、不动准备目录。真实 798 placements、M3 oracle 不代替该资格。
- **设计**：两个生产切片各一套 owner，原有 M1/M2/M3/M5 不回退；M4 通用接收深度没有交付，M6 尚未削掉 Driver PSO 实际临界工作。**正确性/生命周期**：改动路径实机通过，完整回归/大场景未闭合。**性能**：局部 VSM 与队列工作减少成立；VT 的旧 8–16× 仍没有相对多页基线的实测支持，整帧及目标 GPU 仍不能签收。

<a id="master-integration"></a>

## 主分支合流（2026-11-19）

以 `17e47b91` 和 `59d72233` 为合并双亲。`RendererCore`、FrameProgram、紧凑 Temporal Seed、Native TAA、方向光、VG、VSM、VT 驻留与 Cooked 准入沿用 PerfV6 生产接线。生产漫反射由 Surfel V2 提供。GI V3 保留独立 Guide/D/Outgoing 与材质租约，冻结的 GI V3 M6 仍待单独授权。

合流保留环境参数的 `COPY_SRC` 以供 GI 光照快照使用。GTX 分支的 NativeSurface VT 快路径保留原本的颜色和数据采样。只有隔离 Guide 和 Outgoing 的变体编入实际采样 generation 检查，沿用 V6 共用的 VT 布局和诊断采样入口。合流新增的检查在 GI 变体生成时选择，生产 WGSL 不增加采样、原子、工作组同步、dispatch 或绑定。Bistro 和 Dungeon 的默认 AO 与反射档沿用主分支，V6 的 `Performance` / `quarter-rate` 可从原效果面板选取。Raw 启动修正保留。

引擎、示例和验证包 typecheck 通过。新鲜 `build:test` 后的定向 Node 检查为 135/136，涵盖共同 Shader 生成、Surfel 消费、GI 容量与 demand、V6 M1/M2/M3、VT、透明发布、天空缓存、帧资源、Release Range 与统计合同。剩余 `asset-release-products` 的 replayable geometry 项在合流前归档构建和合流构建均报缺 Dedicated Worker。透明合同原有的单个任务硬编码已迁移到实际设备编译队列的容量，原子性与生命周期断言通过。12 个浏览器用例的注册表检查通过，179 个 GPU oracle 的名称与路径核对通过。

本次合流尚未运行 Chrome、真实 GPU 或正式性能对照。待验证范围包括 V6 Seed/方向光与 Surfel V2 组合、隔离 GI V3 Guide 和 Exact 材质页、多窗口以及设备恢复。前文原始测量仍按各自源码、场景和机器适用。
