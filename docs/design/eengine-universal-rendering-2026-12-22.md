---
id: design/eengine-universal-rendering-2026-12-22
state: current
verifies:
  files:
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/vsm/VsmReceiverDemandPass.ts
    - engine/src/render/vsm/LocalVsmPass.ts
    - engine/src/shaders/lighting/sun_shadow_v2.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/sssr/refl_hit_light.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/deferred_surface_read.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/GpuVramGovernor.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/reflections/HybridReflectionsRuntime.ts
---

# EEngine 通用 WebGPU 极速架构：从逐帧重算改为按变化更新

**已确认的唯一目标架构** · 2026-12-22 · 审计快照 master 06c355553 + 透明需求反馈改动。设计成立不等于代码已落地。

[进度与恢复](../MASTER.md) → [逐单 Runbook](eengine-universal-runbook.md)。这里只定义原理、接口、证据与反例，不维护第二份 R 顺序、状态或施工授权。
缩写：FP = FrameProgramLowering.ts，RC = RendererCore.ts，HR = HybridReflectionsRuntime.ts，OD = opaque_deferred_lighting.ts，VF = volumetric_fog.ts。
按任务读取对应段：能力 §4、执行 ABI §5、现场数据 §1–3、ROI §6、判断 §7、诊断与确定性缺陷 §8、GI/光学 §9、雾 §10、资产与编译 §11、负控 §12、旗舰场景和默认摄影 §13、动态缺陷 §14。
下文的 M0 是现场基准、P1–P4 是四个探针，均非历史模块完成状态或账本维度。时间与显存数字只描述样本或反证预算，不得作为设备定制表、收益承诺或提交门。

## 0. 最值得先读的六个结论

1. **慢的不是“分辨率”本身，而是每像素背后的重复工作。** 基准中庭 163 个实例、3 个运动节点、5 盏投影聚光灯和 4 盏显式矩形填充灯。默认有解析高度雾，但没有 Froxel 和体积云。48 帧均值 49.717 ms 里有 16.096 ms 非四大光传输组，不是一个不可动的固定成本。67 个计时 ID 实际对应约 92 个 pass 和 286 次 compute dispatch；命令数不等于命令税。
2. **冻结三个转环后，受测帧段均值从 48.715 到 38.300 ms。** 运动放大的并不是只有射线：VSM 失效、阴影历史、几何重遍历一并变化。不能把“关动画”交付给用户，也不能把这 10.415 ms 与其他实验的重叠收益相加。
3. **太阳不是每帧 400 万条射线。** 现场 5 帧计数约 15.38 万次调用；动态不透明只占约 19% 受查像素，却消耗拆分 378 约 79% 的时间。动态路径每接收像素三角测试 P95 352–355，静态 36。保持运动、只去掉额外三次采样，378 降 4.585 ms，依然约 4.24 ms。379 的最大头是 temporal，不是金字塔末端。
4. **当前扩展闭包几乎就是普通材质。** 92.77% 内部像素在 Slab1，94.59% tile 被派到 local-ext。78.60% tile 只有标志 16。把“有没有 Slab1”再当作昂贵材质分类条件，几乎省不到东西。把粗糙漫反射、发光、涂层与真正的第二闭包解耦，比另写一个大 Uber 更关键。
5. **GI 和反射都不是此前猜的瓶颈。** 241 的世界 trace 1.995、Edge 1.554、Oct Spatial 0.706 ms；只有约 2.8% 的探针射线留在屏内。393 的直接阴影及镜面续跳合计 3.794 ms，占 91.7%；属性、材质、回填和准备合计仅约 0.245 ms。优先减少不必要的二次查询，不能把 VT 移除当作主要收益。
6. **选择一次更新、多接收者复用、按误差补查的架构。** 光空间做静态深度与动态覆盖，表面空间存入射与材质身份，屏幕空间重建当前视图。昂贵求交只用于可见误差高且证据不足的部分。§6 给出约 12.4 ms 的架构挑战预算和失败条件，不是承诺、实测新版本，也不是新的固定帧目标。当前没有证据支持拿某一个毫秒数当不可突破的物理下界。

## 1. 证据链、适用范围和反例

**M0** 为上次同工作区同视点、编译排空、48 个正式 GPU command 样本，**P1–P4** 为本轮临时浏览器会话探针。表中的 P 编号在本书的现场数据中只指实验，不指性能生命周期。未运行全库测试、全量图像对账或长时间浸泡。新数据不宣称任何近似已经视觉无损。

### 1.1 共同条件和收据

- `examples/modules/hello-standard/main.ts:13`，默认相机与标准配置；CSS/输出 1920×1080，DPR=1，内部 1280×720，自动曝光；`scene.ts:766`、:769–780 关闭云、Froxel、局部雾灯和雾阴影，不是把整个大气与高度雾关闭。时间推进保留真实 rAF；动画角度、帧相位并非同一冻结录像。这限制了较小差额的解释。
- 主机样本：专用显存的独立 GPU，Chrome 160.0.8195.45；既有 STREAM Triad 173.58 GB/s、Copy 169.01 GB/s、FMA 3.88 TFLOPS，仅用于机会成本换算。机器锁串行、自有 headless profile；每组等到非 bootstrap、frame≥360、编译 active/queued 均零。无驱动锁频写操作。原始 JSON 在本机临时目录，未加入仓库。版本、样本、主要结果已写入本文。
- 生产文件未插桩。用页面启动脚本包装 WebGPU encode，在原 encoder 上附加 GPU 时间戳和尾部解析，复用同次 submit；只给诊断资源副本增加 COPY 权限。独立计数帧异步 map，不在生产时间窗口读回。P1 的分段通过拆开 compute pass 并重绑原 pipeline、bind groups、dynamic offsets 和间接参数实现，**会改变边界和调度**。只用来查主因，不能将拆后绝对时间混进原整帧。P2/P3 仅在诊断会话变更输入或 shader 逻辑。P4 只计数，耗时废弃。
- M0 由 `engine/src/devtools/AgentBridge.ts:2627` 聚合完整提交。`frameSamples.commandMs` 均值 49.7171、P50 49.7340、P95 51.1805、Max 54.6793。production union 均值 49.1165，67 个 ID 分组无遗漏，各帧分组和与 union 最大差约 0.000048 ms。P1–P3 的 span 是首个到末个被计时 pass 间隔，不含首尾队列外操作，不能直接等同 command、CPU 或显示 FPS。

| 证据 | 只改变什么 | 样本和有效性 | %TEMP% 下文件（SHA-256 前 16 位） |
|---|---|---|---|
| M0 | 原生产路径 | 48 帧，分组以均值可加；原始记录未留所有不可用时间戳原因 | `eengine-pareto-atrium-1797876019514.json` |
| P1 | 时间戳分段 | 普通 6→拆分 10→计数 3→普通 6；首尾普通 span 48.915/49.082，拆分 48.605；无校验错误 | `eengine-universal-split-1797903560345.json` · 5cfa0bda56d77631 |
| P2 | 仅冻结/恢复三环变换；动态 shadow 将是否真的四采样写入最终 raw 字的闲置高位 | ABBA 各腿至少推进 52 帧后计 10 个普通帧+2 个独立计数帧；无校验错误；GI 动态数 3→0→0→3 | `eengine-universal-split-1797903921580.json` · f1a631b4e82a61ff |
| P3 | 保持动作，单独限制阴影采样；再独立隔离矩形积分 | A/1/1/A/无填充/无填充/A，中央 A 共享；每腿 8 个计时帧与 1 个验输入帧。无校验错误 | `eengine-universal-split-1797904260631.json` · 54b18d74f5a97a4c |
| P4 | 每线程私有计数：真实调用、TLAS 步、BLAS 节点、三角测试 | 5 个独立计数帧；太阳 4 个变体、GI 1 个入口插入点全命中；无校验错误，逐帧交叉验证 | `eengine-universal-split-1797904816530.json` · 5021f19c24f9e1e6 |

P4 首轮 `...1797904732847.json` 因扩展的诊断 buffer 少 COPY_DST 触发 GPUValidationError，所有数据丢弃。补权限后只复跑同一假设。P2 全程采到核心频率 1875–1935，P3 完整序列亦有越过 2% 的采点，不能通过正式严格频率门。相关腿的主效应由单次几十百分点与工作量同时改变支持，但 **绝不是发布级 ABBA**。P3 关灯腿只在 345 前临时清 count、结束恢复，有额外 copy、清零与状态切换；其 span 差不能当作物理等价优化。没有新增 GPU 实验声称无伪影。

### 1.2 基准不是“十六毫秒的纯带宽”

| M0 组 | 均值 ms | 覆盖 |
|---|---:|---|
| 几何、可见性、材质 | 3.6836 | 364/247/245/363/248/186/193/376/122/251/252 |
| VSM 与本地建图 | 3.4397 | 343/209/202/206/199/198/342/210/200/205/128/300/127/201 |
| 局部灯 | 2.0878 | 344/162/267 |
| 半分辨 AO、2B、环境 | 3.3799 | 377/345/164 |
| 时域 | 1.7852 | 360/361/375/397/399 |
| 后处理 | 1.1193 | 398/190/167/169/194/195 |
| 命令段差额 | 0.6005 | command−union，非 CPU/Dawn 固定税 |
| **底座** | **16.0961** | 逐帧先扣四大组；四舍五入有末位差。底座也含与光传输相关的预处理 |
| 太阳 | 12.7930 | 362/378/379 |
| 反射 | 8.7643 | 184/185/388/390/392/393/394/396 |
| GI 与查询维护 | 6.4340 | 241/372/326/243/322/324/323/357/101 |
| 实体玻璃、焦散、透明需求 | 5.6297 | 386/387/384/385/286 |
| **四大组** | **33.6210** | 不是全为三角求交，包含滤波、合成和准备 |

1–2 ms 只能对应约 174–347 MB 的理想流式流量或 3.88–7.76 GFLOP 的独立 FMA 能力。当前 16.096 ms 乘 STREAM 得约 2.79 GB **带宽等价额**，不意味着 DRAM 实际搬了 2.79 GB，更不能把差额全算成屏障。光空间重画、纹理、整数计算、随机读、串联依赖、缓存丢失、稀疏执行、栅格覆盖都会带来额外耗时。真实硬件下限需要目标算法的最小工作与相应硬件 counters；当前无跨平台精确 DRAM/寄存器结果，不编造 η。

**分段误差核对**：P1 ordinary→split，241 4.9853→5.0859、378 8.5008→8.2322、379 2.8885→2.8315、393 4.3758→4.1367、344 1.9278→1.9382、386 4.0808→4.1925、247 0.9614→1.0496。最后一项扰动约 +9.2%，不把 0.005 ms 的分项当成普遍精确税率。单个 scope 在一帧内多次出现时先按帧累加，再求平均。P1 的 12 帧普通窗口每帧约 91.92 个 render/compute pass、285.75 次 compute dispatch，其中 130.67 次 indirect；还有 draw 与拷贝未算在 dispatch 内。

## 2. 底座解剖：哪些是组织税，哪些是实做工作

### 2.1 可见性与 Surface：四次遍历、六次变换，不是一个主相机

`engine/src/render/ViewGeometryExecution.ts:2984` 按角色录制 pre-cull；:3558–3594 的首次遍历包含 L1、L2、选择组、可选再一轮 L2 和 deep；:1171 只控制额外 L2 与 deep，不会消灭第一次 L2。P1 内 247 每帧 **4 次**。按相邻 pass 和实际顺序识别：

| 普通帧调用 | 首遍遍历组均值 | 拆分中仅 L1 | 说明 |
|---|---:|---:|---|
| 主视图 | 0.3589 | 0.0936 | 后接 Depth+ID、分流、bins |
| 透明接收者需求 | 0.1198 | 0.0567 | 位于 receiver demand 和 transparent window 间 |
| 方向投影 | 0.3522 | 0.2221 | 后接 Shadow Geometry/prepare bounds |
| 局部灯投影 | 0.1305 | 0.0660 | 后接 LocalVSM/prep_and_cull |

P1 245 主视图 1×0.0553、透明 3×0.0714、阴影 patch 2×0.0787，总约 0.427 ms。**不是证明可直接复用整份结果**：frustum、覆盖、SSE、光投影及输出写域不同。可复用的是只与物体版本有关的世界变换、bounds、静态候选与变更列表。主图 HZB 恢复单次 0.1721、第二次 Depth+ID 约 0.0023；恢复仍要正确处理遮挡暴露，不能因静止帧便宜直接删除。M0 SW 0.0635+0.0224，几乎不值得先重写。

实际大头是 364：P1 两次 HW MRT 合计 1.332 ms，代表帧主 1.237、恢复 0.002；另有 363 约 0.20、376 预分配 0.107、186 bins 0.159、193 winner/compact 0.117。基础 RT0/1/2 为 4+4+8 B/内部像素，仅写一遍 14.75 MB；以 P2 约 85.5 万 Slab1 与 5 万 Slab2 条目估算，额外约 14.49 MB，单遍合计约 29.23 MB，流式写当量 0.168 ms，**不含任何输入和材质工作**。只砍 store 绝无依据拿走 1.332 ms。:3271、:3355 的深度预通道和 MRT 都有附件 store/load，跨 pass 可能在 tile-based GPU 产生物化开销；是否实际落外存须实测。

**新设计**：世界只发布一次 InstanceDelta 和分段静态可见候选，ViewMask 对相机、太阳、本地灯与透明分别保留。简单层次可由离线记录的树深、叶数、重用率选择短遍历核；不是按场景名特判。静止相机缓存稳定 tile 的 winner ID 与几何属性，动态旧新扫掠、投影变化、遮挡暴露、Alpha/WPO、材质图和 VT 页版本改变时局部重算；jitter 边缘保留重光栅。只在重用周期带来的节省覆盖 cache 写回与失效时保留。运动相机单列预算，禁止把静态缓存折扣搬到快速运镜。

### 2.2 VSM：缓存不是没有，而是失效域太宽

**方向链**：`render/pipeline/RendererCore.ts:6084`、:6120 把场景、caster、instance revision 交给 `render/vsm/VsmGeneration.ts:150`、:220。投影未变不代表 rebuildDepthRange 不变。VsmDepthBoundsPass.ts:417 的 spatialChanged 包含 rebuildDepthRange/remap，:563 清 coverage，:577–594 对实例重建空间位图并发布。vsm_spatial_coverage.ts:76 有行区间 atomicOr，:120 按各 clip level 和 plane 迭代。FrameProgramLowering.ts:677–698 又将 scene/instance/caster/streaming 等全局版本放入接收者 key；VsmReceiverDemandPass.ts:505–514 若当帧 spatialUpdated 就不能 reuse。

- P1 202 五个子段约 0.0105、0.0040、**0.3595**、0.0057、0.0110 ms。贵的不是求 bounds，而是第三个 dispatch 的 spatial coverage。209 中 receiver 0.2367、透明窗口 0.0830、PCSS support dilation **0.4230**、其余约 0.044 ms。另有调度 triangle-page stream 0.3832、方向页光栅 0.3123。太阳本身不动，也会因为 caster 改变重复访问这些域。
- P2 活动帧方向 allocation header 候选数 68/76、写出 48；telemetry[7] 分别 20/28，rasterStatus[14:16] 为 48/0。冻结后两类写出均为 0。**未交付的页是需判定的欠账，不等于已经证明屏幕出现漏光**；必须记录页年龄与被实际消费者查到的次数。计数布局见 VsmResources.ts:389–409、vsm_allocate_pages.ts:378、:534–536。
- **局部链**：LocalVsmPass.ts:467–498 有稳定域早退，casterChanged 时不走。vsm_local_allocate.ts:333–367 已有 old/new box 测试，并非每帧全图重画。但 :596–599 每次发出 dirty 同时增加 static_dirty，计数不表示实际只有静态对象。P2 四个活动计数帧均只脏 **1 个 face、56 页、6479 个 back draw items**，无溢出；示例 338 请求、282 hit。LocalVsmPass.ts:997–1015 的间接参数实读 384×6479，约 249 万个 vertex invocation 槽，不能当作 249 万个独立三角形。P1 真正 atlas render 约 **0.975 ms**，prep/cull 约 0.034 ms；只优化剔除命令无济于事。冻结稳定后 LocalVSM 整组不发；未发时 buffer 中末次计数不能当本帧新工作。

**P2 受控差分**：同一视角，仅冻结 `examples/modules/hello-standard/scene.ts:791–796` 的三层刚体角度，保持相机与光源。冻结不是建议产品关动画。

| 分组，ms | 动 A1 | 静 B1 | 静 B2 | 动 A2 | 动−静 |
|---|---:|---:|---:|---:|---:|
| 帧段 span | 48.9254 | 39.4893 | 37.1097 | 48.5038 | **10.4151** |
| Sun 合计 | 12.5288 | 4.7295 | 4.6561 | 12.5060 | 7.8246 |
| 方向与局部 VSM 标签组 | 3.4608 | 0.1402 | 0.1389 | 3.3460 | 3.2639 |
| 首遍与 transform 标签组 | 1.3533 | 0.8226 | 0.8127 | 1.4455 | 0.5818 |
| GI/World 前缀 | 0.3710 | 1.9398 | 0.2644 | 0.2624 | −0.7854 |

首个静止腿 GI 出现动态降级为静态后的重建，说明缓存迁移也要收费。上述三项正差之和大于总差，**不能按三项都全取**。平均 scope 个数、运动相位、热状态都需保留。静止两腿约 72/70 个 pass、222/215 次 dispatch；恢复运动约 92/284。

**目标替换**：静态深度 atlas 作为不可变页，动态投影写同光空间的稀疏 overlay。以光空间 tile/小簇保守掩码代替整件宽 AABB 的几何填实；仅更新 old∪new 投影外扩太阳盘、filter support 与运动裕量。对移动对象先在同一接收位置和方向取最近深度，再做过滤与透射，不能直接相乘两张过滤后的可见率。接收需求分 camera-grid 版本、caster coverage 版本与页内容版本；静态 receiver 包含抖动支撑，动态 footprint 对稀疏区增删，删除须有计数或重建相关块。超大重叠页按修改密度切换完整重建，预算含额外查询与临时代。以 64²×4 B 对 56+48 页算，双层深度净新增约 1.625 MiB，不含边框、映射、跨帧与最坏支持；远比默认再建全图合理。

### 2.3 一个小参数把几乎全屏送进了复杂材质路径

**从作者输入追到 GPU**：`examples/modules/hello-standard/procedural-assets.ts:377` 给程序化材质 diffuseRoughness 默认 0.35，:1098、1107、1116、1135、1144 又显式赋 0.25–0.48，:1167 吸声毡为 0.72。这不是镜面 roughness。`shaders/deferred_surface_read.ts:238` 超过 0.002 启用 EON 粗糙漫反射，:249 单独这项便要 Slab1，:277 位 16 还和 thin film 共用，:285 才是独立像素位，:307 实际只需一个 u8 存粗糙度。

P2 四个运动计数帧，对 `gpu/SparseTileClosurePoolAbi.ts:16` 两个 32-bit coverage mask 做 popcount，而非仅看 capacity：

| 已读回事实 | 均值 | 意义 |
|---|---:|---|
| Slab1 bit 覆盖 | 855005 / 921600 = 92.77% | 首个样本已经扩到满屏 cap，不是首次 37.5% 分配；cursor 与 bit 数存在少量差，不能直接当溢出 |
| Slab2 cursor | 50419，约相当于 5.47% 像素 | 分配请求量，不等于逐像素去重覆盖 |
| 只有 tile flag 16 | 11318.75 / 14400 = 78.60% | EON 或薄膜的候选集合，不能只凭此认定全部 EON。先移出独立 film 位或读 pixel flags |
| 无任何扩展 tile flag | 779.25 / 14400 = 5.41% | 若按当前 Slab 有无做 2B fast，能进最简单整 tile 的面积极少 |
| local-ext 间接派发 | 13620.75 / 14400 = 94.59% | GPU 读回与 14400−779.25 一致，分流实际近乎退化 |
| local-VSM refine 间接工作组 | 857.5 | 阴影精修集合与材质扩展集合不是同一件事 |

**正确重做**：先统一 ClosureClass 生产者，再动 344 与 345。原 RT0..RT2 16 B 不要默认增加一个 full vec4。若 EON 是材质常量，优先通过稳定 primitive→material 索引只读取一个参数；若存在空间纹理或映射，独立 u8 plane 或四像素/u32 共写，保留原量化规则。零 Slab 水膜、薄膜与 canopy 单独编码。用 tile 实际 pixel flags OR 构造 `base+EON`、`coat/aniso/film/fuzz/transmission`、`mixed` 三种执行列表。光照分类与发光是否存在解耦；不能把红木清漆或金属改成普通 diffuse。

若每个候选 flag16 tile 的 64 像素都是真正 EON-only，最多移出约 72.44 万个 16 B item，少约 11.05 MiB 有效写；减去 0.879 MiB 的全屏 u8，读写一次约省 21.3 MB 逻辑流量，流式当量约 0.123 ms。若只把满额 Slab1 容量收回到现有首配下限，最多少 8.79 MiB 容量，再扣 sidecar。二者不是同一数字。**大的潜在收益在执行路径和冗余解码，不在字节本身。** 先对相同冻结输入逐字节验证 material outputs，再用两个核对比。若快路径增加 PSO、分桶或读原始数据的成本大于所省，则保持单核，保留压缩布局和语义等价的条件。

### 2.4 局部光 344 不是五个点乘；345 也不只是环境合成

实读 scene.lights 与 GI grid 都是 9。四个矩形见 `scene.ts:625–659`，distance=22/13.5/10.5/15 m，显式 areaRole=ambientFill；五个 Spot 见 :680–703。前者以 `gpu/LightDatabase.ts:973–990` 的独立 uniform 发布，后者才走局部表。实读 344 的七个核确认走 `OpaqueDeferredLightingPass.ts:3764` 而不是 :3272 的 MegaLights 分支。把整个 2.09 ms 解释为“多灯光追”是错误的。

| 344 分段 | P1 ms | 直接消费者/工作 |
|---|---:|---|
| classify | 0.6079 | 160×90 WG，局部 VSM 逐接收者可见性 |
| 两向 dilation | 0.0098 + 0.0124 | 20×12 WG，两遍合计不是大头 |
| refine + denoise | 0.1153 + 0.1266 | 间接精修，后接完整网格过滤 |
| local-fast | 0.2058 | 全网格读 depth/rt2/Slab，复杂像素跳过并登记 tile |
| local-ext | 0.8605 | 再跑扩展 tile，OD:640、:786–813，以 Slab1.valid 决定资格 |
| 总 | 1.9382 | 普通组 1.9278。另有 162 建列表约 0.167 和 267 的 0.008；267 在解析雾下存在不代表重雾运行 |

**优先顺序**：每个 tile 输出局部灯有效位集合和接收深度区间；光锥、截断球和 N·L 保守排除无交集灯，先保障薄透射和双面。静态灯+静态 receiver 缓存 light-space blocker 范围，动态页只影响依赖像素。拒绝先关五盏真实投影。用已有 tile header 发通用直接光与扩展工作，消除每个像素先判 Slab 再重复读相同表面。1.0663 ms 是 fast+ext 整段，**不是分桶可省 1.0663**；例如若 0.8605 的 80% 工作可用两倍速等价核，毛省仅 0.344 ms，减去新分类与额外间接调度才是净值。

OD=`shaders/opaque_deferred_lighting.ts`。:3545 的入口有共享预取，:3625–3655 判深度/身份/闭包，:3728–3923 还负责太阳直接光，:3979、:4252、:4272、:4374 有按标志的各向异性、薄膜、清漆与第二闭包；:4430 反射混合，:4623–4646 累加四盏矩形灯。不是 4800 行都在每个像素运行，不能用源码字符数定寄存器；但共享变量活跃区、分支发散和跨产品采样确实共处一核。没有当前 ISA、spill、cache counter 就不报伪寄存器结论。

**P3 定位四灯积分**：不修改场景的灯，仅在 345 前清 uniform count 并在该 pass 后恢复。灯仍存在于其他消费者，因此是着色成本负控，不是合法产品路径。345 四腿从 2.6428 / 1.6889 / 1.7508 / 2.5894 得组内差 **0.8962 ms**，帧段差 **0.4666 ms**；378 反向波动约 0.36 ms。剩余 1.720 ms 仍包括真实太阳、环境、GI、反射等。`shaders/ambient_fill.ts:366–394` 的形状因子与 ray-box coverage 可以按共面 tile 共享光几何、预计算边向量或低频入射；高光、掠射、清漆仍逐像素。先修显式 finite range 被折叠丢失，保留统一灯 ID、功率、双面、截断和遮挡。`GiLightGrid.ts:486` 从源重新取灯，不能称其全漏；雾的 local publication 另查。替代器若仍花 0.45 ms，净余量约 0.45 ms 而非整个 345。

### 2.5 TSR、后处理与调度：不把看得见的 Pass 都当浪费

M0 时域组 361/360/375/397/399 均值约 1.036/0.382/0.171/0.148/0.048，快照只出现 8/48 帧。后处理 398/190/167/169/194/195 为 0.394/0.312/0.184/0.087/0.088/0.054 ms。全部免费也只有 2.9045 ms。若目标高速吞吐，仍要从以下无歧义工作开始：

- `NativeTaaRuntime.ts:4776` 关闭锐化仍可能整图 copy，条件在图编译时可知就别名；**本场景 0.22 强度开启，不认领关态收益**。开启时少一个 RGBA16F 中间图最多少 15.82 MiB 逻辑产品，单读写 33.18 MB 当量 0.191 ms。只在实际后级允许时把等价锐化放 Present；有降水/景深/运动模糊或图像捕获要求同域时不能换序。不要把依赖邻域新像素的操作放在无全局屏障的同一 TSR dispatch。
- `GpuRadiometryPass.ts:90` 已隔点，曝光前移至内部域最多按比例减少 0.049 ms 的直方图，不减 reduce，还会漏透明灯和高光。标准 LocalExposure 不开，收益为 0。BloomPass.ts:162、:954、:1081、:1155 已半宽高起步，改内部域大小的金字塔少 5.85 MiB 逻辑图、等比例毛省约 0.151 ms。只从最终同域 HDR 缩小低频种子，匹配输出 PSF；显示像素闪烁或光通量被吞就回退。
- 原生、超分共用运动/曝光/采样时刻，不强并 2/3 段。后透明与物理 tap 的顺序不变。主色历史先保留，额外运动只覆盖表面速度与虚像速度明显分离的区域；取消锁死真实灯变化的历史。既有否决见 `docs/performance/main-chain.md:57–66`、`gi.md:87–88`、:131–134，VBAO 保持半分独立。
- **调度税要量出来**。P1 中 396 整段 0.1673 ms，拆分第 2 宏块和 tail 共 19 条，计数世界 miss 低于 20480，主批之外真实请求为零。优先从材质路由和上界剔除不可能的变体；不能把 130.67 个 indirect 都乘以历史空批单价。有工作时保留必要依赖，不能跨 WG 忙等。测空回放需保留同布局、相同间接参数生产和 barrier，分别报告 CPU encode、传输与 GPU span。现有 0.6005 ms 只是区间差额，不等于总组织税。

## 3. 光传输真因：少数困难路径决定成本

### 3.1 SunShadow：对动态区域打四次相同复杂度的世界查询，是第一刀

`render/lighting/SunShadowPass.ts:1065–1155` 对移动体取三帧边界，按 slot 合并小盒并扩太阳锥；超过可表示数量会退合并界。`shaders/lighting/sun_shadow_v2.ts:1181–1235` 先按接触、距离、PageHZB 和光锥剔除，:1250–1272 写四路 8×8 列表。:1359 未标记像素会早退，:1558–1610 只对混合 tile 且命中动态锥的像素续三次。不是每个动态 tile 都四倍，也不是从零开始加屏幕接触。

| 378 拆分 | P1 ms | P4 每帧实际接收像素 | P4 实际 sh_trace 调用 | 每调用 TLAS 步 / BLAS 节点 / 三角测试 | 每接收像素三角测试 P50 / P95 |
|---|---:|---:|---:|---|---|
| 静态不透明 | 1.5897 | 98533 | 98533 | 36.0 / 4.7 / 15.4 | 14 / 36 |
| 静态透射 | 0.0054 | 0 | 0 | 空派发 | 无样本 |
| 动态不透明 | **6.5239** | 23069 | 55097 | 39.8 / 22.6 / 42.3 | 53–59 / 352–355 |
| 动态透射 | 0.1131 | 129 | 129 | 48.1 / 4.6 / 22.6 | 21 / 29 |

P1 与 P4 是相邻条件不同批次，不能用耗时除计数声称每射线精确 service time。P4 合计 **121732 像素、153759 次调用、574 万 TLAS 步、171 万 BLAS 节点、385 万三角测试**。真正 4 spp 的动态像素均值 **10675.8**，仅占内部像素 1.16%，却增加 32027 次复杂查询。动态最贵单像素 5 帧 Max 范围 812–856 次三角测试。P4 活动 tile 内动态像素利用率约 75%、静态约 60%，不是“动态区域几乎全空”。这个比例也不是 SIMD 活跃周期；极端长尾是否造成低硬件占用仍需厂商 counter。

P4 引用 `shaders/gi/gi_cwbvh8.ts:2238`、:2307、:2427、:2483，在原遍历入口、TLAS 步、leaf 三角循环、BLAS 节点各加私有计数，输出到独立尾段；按原四路 tile 顺序还原，5 帧每帧非空结果数与 classify 后 raw bit31 完全相等。P1 另见 2552/504/0/7 个 tile 的样本。**用规则平面微基准把 9.17 ms 换算“385 万条射线”是错的，本场景接近该数的是三角测试而不是射线。** 内联 shadow 在 :2303、:2478、:2581 有步数或堆栈边界，不能把未计量的截断当作无风险；必须增加未决重放而非继续缩栈。

**P3：保持动态，固定同一临时 WGSL 变体，uniform 只令首个样本后 break**。A1/B1/B2/A2 的 378=8.7980/3.9521/4.5186/8.8421 ms，均值差 **4.5847**；帧段 48.5988/43.8434/44.5749/48.6615，差 **4.4210**。独立计数帧中 4 spp 像素从 11678、10746 降至 0，379 仅差 0.0785。是“额外三次”的直接代价，不是“1 spp 干净可交付”的证明。

**379 的主要浪费在前面**：Temporal 2.3241、Dilate+pyr0 0.2078、两个 down 0.0410/0.0062、SIGMA 末端 0.2525 ms。:1778 在模板生成时仅当 !transmissive 且 !hasMovingInstances 才生成 uniform tile 快路，即使屏幕绝大部分不受动体影响也会丢掉；:1858 在剩余像素重做 moving AABB。冻结后 379 确实从约 2.78 降至 0.68，但不能把全部差额归给这一行。**只优化最后的 SIGMA 算法至多触及约 0.25 ms。**

**终版算法**：

1. 光空间生成可复用静态深度/遮挡区间、动态小簇覆盖和透射例外。已证亮、暗、单 blocker 平滑半影直接用投影面积积分，低频半影可用屏幕空间接触补到近场，但不能证明屏外可见。不可对两个相关遮挡重复乘 visibility。
2. 动态 caster 在投影域重光栅小 overlay，不让靠近空心物体包围盒的接收者反复走整片 BLAS。用上一帧/当前 swept footprint 与方向扩张找受影响区域；动态候选沿 segment 查静态深度和动态遮挡，先解最近 blocker，再决定是否需要精确查询。高重叠、多层、孔洞、彩透、薄接触和真实软影分叉保留精确例外。
3. 在 362 发布 visibility、置信与 motion/tint bits；379 直接消费，不重复向全图投第三次盒测试。静态无噪 tile 不写两份滤波历史，只有边界、未决与 halo 执行重建；保持深度与 ID 失效。不能压时域噪声而同时锁住历史。动态光源一旦变化，本帧撤回被影响的证明。
4. 1–2 ms 是**换算法后的挑战**。当前 362≈0.873，保持原样则 2 ms 只剩 1.127 给所有追踪与重建。即使冻结 378 仍约 3.14，简单改一采样不够。以 1.65 为试算，分类≤0.40、光空间查询与动态覆盖增量≤0.40、例外三角≤0.50、重建≤0.35；每一项都要新测，页更新增量只算一次。按动态实际摊销量级约 0.12 μs/调用粗筛，0.50 ms 只能再承担约四千个困难调用。若保守覆盖仍需几万条，目标不成立，不应以去掉薄影实现。

### 3.2 反射：命中材质不是大头，镜面续跳极少却极贵

P2 对主 Hybrid 批，在 Trace 后读取 texCount，在 DirectEval 之后、DirectShadow 改写之前复制紧凑 hitWork 和 geo，按 `shaders/sssr/refl_hit_light.ts:1527–1544` 的有效条件、:1563–1588 的 radiance/tMax 和 :1441–1449 的位域计。P2 计数帧有额外复制，不用于计时。

| 主批每帧均值，运动两腿各 2 帧 | 数量 |
|---|---:|
| 反射总请求，SssrAbi.ts:40 的 counts[68] | 37078 |
| CWBVH 世界 miss / SDF miss | 19221 / 0 |
| geo 有效条目 / 需纹理解析的 compact 请求 | 18909 / 15652 |
| 非零太阳 shadow / 局部 shadow 请求 | 13420 / 13101 |
| 需 mirrorBounce / deep / mid | 1135 / 62 / 1074（均值分别舍入） |

| 393 真实拆分 | P1 ms | 解释 |
|---|---:|---|
| prepTex + 四次属性解码、材质、scatter | 0.2454 | 包括一次批次准备和 12 个命令，处理的不是数十万个真实命中 |
| directEvalHybrid | 0.0971 | 计算候选和两种可见性需求 |
| directShadowTrans | **2.0387** | :1578 两轮，太阳与本地照明，零贡献才跳；:1587 对本地去掉透射 mask，需单测玻璃后局部灯 |
| mirrorBounce | **1.7555** | :1746、:1767–1835 最多 6 个状态迭代，镜像再求交、终点太阳可见性，不是 1135 次单一普通相交 |
| 总 | **4.1367** | 普通完整组 4.3758，拆分偏低约 5.5% |

每条被标记 mirror 的成本尺度约 1.55 μs，含迭代、占用和长尾，不是一次 ray 指令成本。390 首次三角约 2.0 ms，按 19k 请求约 0.105 μs/请求。当前的绝大多数请求甚至未进入第二块（P2 最多 20043<20480），所以这个机位不是因按序尾批而慢，**也不能借此保留错误尾批**。HR=`render/reflections/HybridReflectionsRuntime.ts` :1837、:2764 按队列名次改材质或路由；sssr_intersect.ts:1376 的普通 chunk64[31] 冲突、:1853 的无影太阳与任意环境倍率要先删除。零请求的 396 不值得占最高优先级。

**B 的破局点不是简单缩小追踪半径**：

1. 先按反射瓣的屏幕角宽、receiver 深度连续性、真实光源角直径、法线方差和入射场带宽决定能否复用。窄瓣真实镜、薄玻璃、镂空、移动反光体和高对比轮廓优先几何查询；粗糙金属用方向入射矩/环境预滤 + 解析面积灯，不用漫反射替代。木漆拆窄涂层与宽基底；石材用可见法线方差定义 footprint。保留 Fresnel、DFG、多散射能量、遮挡、介质与可见局部高光。
2. 给命中点查 **同面、同光源代、同方向支撑** 的缓存，复用材质和直接可见性，不复用相机最终 RGB。太阳从光空间证据取，局部灯按主灯与剩余角域求和，真实区域不确定才追。镜中镜首个窄反射保留方向，后续若投影足迹已覆盖数个方向格或可见残差很小，再以方向场结束；光滑对镜、霓虹与屏外遮挡不满足该条件。用真实面簇求 planar reprojection，需生成二次视图时把额外可见性、裁剪、透明和带宽一起计，默认不增一遍全景渲染。
3. **目标 1.65 ms 的必要条件**：当前 185+394+388+184+396 已约 2.09 ms。即使所有世界查询免费也得先砍重建。候选预算：分类与短屏幕 0.25、选择性方向/几何查询 0.45、可见性和窄瓣续查 0.35、表面入射代理 0.20、按需空间/时间清理 0.40。按当前 390 单价只够约 4300 条类似 miss；若完全保留原 mirror 核，0.35 只容约 226 个原成本样本，且还没给 directShadow 分钱。**两者是独立上限，不能同时吃满**。这要求大多数世界需求都由已可见表面和有效方向缓存回答。若大面积真镜不满足，按原真实需求付费，不能给镜面用体素块糊掉。
4. 低频方向场的偏差必须可诊断。粗糙路由实际从约 r=0.235 开始交接，0.35 已结束：`render/reflections/SssrAbi.ts:295`、`shaders/opaque_deferred_lighting.ts:2743–2787`、:4118、:4450。不能全局开到 0.55 以弥补误差，也不能按 0.35 硬关窄涂层辅助瓣。按可见误差补查、方向归一并隔离无效身份；选用有偏代理时显式报告被滤掉的频带，不能称为路径追踪等价。

### 3.3 GI：241 的 15 次 dispatch 已逐一测出

`render/gi/GiScreenProbes.ts:1937–2070`，P1 每个入口均 10 个分段样本。当前出现的是 15 次，另外两级空间滤波在这个窗口没有跑；动态相机、reset、照明响应会改变拓扑。

| 序号 | 入口 | ms |
|---|---|---:|
| 0 | place | 0.0831 |
| 1 | screen march | 0.0579 |
| 2 | prepare | 0.0032 |
| 3 | sort misses | 0.0200 |
| 4 | world trace CWBVH | **1.9946** |
| 5 | world shade physical | 0.2306 |
| 6 | screen hit resolve | 0.0557 |
| 7 | oct temporal | 0.0793 |
| 8 | oct spatial SH | **0.7056** |
| 9 | world feedback | 0.0289 |
| 10 | SH s1 | 0.0765 |
| 11 | SH s2 | 0.0712 |
| 12 | env s1 | 0.0494 |
| 13 | env s2 + temporal | 0.0761 |
| 14 | edge stabilize | **1.5539** |
| **合计** | 拆分 / 普通 | **5.0859 / 4.9853** |

前三项重工作占 83.6%。**推翻“28,800 条纯追踪不到 0.5，因此剩下全是过滤”**：

- 这里 80×45 probes，静止棋盘为 40×45×8=14400（P1 screen march 225 组×64）。P4 五帧平均 14000.4 条世界请求，399.6 个 screen hit，世界比例约 97.2%。`shaders/gi/gi_screen_probe.ts:1719`、:1725 的背面、动态与细面保护会拒绝命中；`gi_screen_trace.ts:117`、:205 有行进与厚度约束。**没有分原因计数，不能断言是 HZB 错误或直接放宽厚度。** 屏幕 march 自己很便宜，命中质量才决定下游成本。
- P4 直接统计 `gi_screen_probe.ts:1923` 位置的 rfr_trace_ray 实际调用。平均 **26118.4 次**：2119.6 个请求一次、11643.6 两次、237.2 三次。透明穿越 :1929、动态遮挡与间接续查 :1975、静态薄墙切向验证 :2004–2025 都会二次遍历。平均 101.82 万 TLAS 步、14.67 万 BLAS 节点和 61.70 万三角测试；每调用约 39/5.6/23.6；每请求三角 P95=96，最坏样本 449。本次该入口未记录 truncated 赋真，不保证其他入口。对照专用基准 26.1k/66.9k≈0.390 ms，并非当前交错多阶段内联核的吞吐；实际拆分仍约 2 ms。不能把差值全部归给二次薄墙检查，需按 continuation reason 分波。
- **首先把切向检查变为表面拓扑证据**：离线或建立阶段标记同一侧、局部连通、无薄墙交叉的凸面单元和不确定边界；运行时命中同一合法面片时省去切向光线。跨墙、双面、门缝、非流形、几何/材质版本变化保留精确查询。把动态太阳与 continuation 从主路径压缩出去，避免少数长尾让其他 lanes 携带全部状态。最少先出四类原始计数：screen clip、thickness、backface、dynamic；经济性不是“所有屏幕 hit 越多越好”。
- **缩掉重复重建而非重复查表**：gi_screen_probe.ts:235 在 110 万内部像素以下变 div2；720p 为 230400 格，原生反而仅 129600。:4612 的 WG256、11520 B shared，:4778–4846 深度代表选择，:4932–5028 近邻和 HZB 线段约束。落地为先在 probe/tile 域输出接收侧、平面和 SH 支撑，平面区域直接给 372，边缘和遮挡不连续才开细格。候选 320×180 基格 + 25% 细格约 115200 格，按现有 80 B 双历史只省约 8.79 MiB，另付索引、halo 和切换成本。不能把跳过防漏测试当等价。372 只在仍需插值的 tile 解码一次，给 345 可直接消费的单一产品，避免 241→372→345 三轮近似放大。
- **1.5 ms 挑战预算**：world query 0.42、方向更新 0.30、edge+372 合计 0.38、反馈/调度/世界更新均摊 0.40。仅 M0 的 326 已平均 0.326，19/48 非零；不减少消费频次与随机 hash 访问不可能满足最后一项。变化时首个有效低频解来自当前光源和遮挡，允许弱高阶色溢晚几帧收敛，必须给出实际响应曲线。严禁把亮窗缺样方向用有效暗样均值补齐或锁住光照历史。

### 3.4 实体玻璃、焦散和雾是两类问题

- P1 386 细分为 classify 0.1035、env-probe 0.0097、trace **2.9947**、shade **1.0846**。P2 约 782 个 8×8 active tile，仅 5.43% 屏幕 tile；不是所有 lane 都命中玻璃。M0 384/385 约 1.376/0.033 ms，省 resolve 没意义。SolidGlassRefractionPass.ts:37 每 tile 3072 B，1024 最小桶是 **3 MiB**，不是旧注释说的 2 MiB；:930 非诊断路径还 copy 全背景，720p 流式读写约 0.085 ms，不能把它再从 386 时间戳重复扣。
- 优先让离线几何给出可认证的平行界面、同介质厚度、法线跨度、出口遮挡和折射 footprint。平板采用 Snell、双界面 Fresnel、Beer 和解析内部级数，保留可见横移；薄厚不能只按 5 cm 判。曲面、近景、TIR、多层和高亮焦点保留真实界面。焦散以光空间有效受光和可能接收的 footprint 交集发射，宽散射积分进面积核，细聚焦用守恒 splat。真实窄焦点不能按亮度帽丢掉。将入口段、共有雾段按 (T,S) 组合一次，不为每瓣另加一次雾。
- **零源与身份先修**：`shaders/lighting/solid_glass_refraction.ts:1541`、:1584、:1629 三处固定正源均会进入输出；:1299、:1677、:1841 压缩身份有别名，:2680 伪造失败距离。:734 与 `refractive_caustics.ts:239` 的 Core8 生成关闭 OMM，部分 mask 仍接收 Alpha 几何。必须保留真实面、不允许透射后树叶变实墙。当前 5.63→1.0 需省 82.2%，只有绝大多数查询变成已证解析解且焦散极稀疏才有机会；本轮未测界面命中分布，**不能承诺**。
- 重雾为其他场景。既有实机 `fog-crepuscular-indoor`，12 月 22 日独立网格 ABBA：346+347 均值 18.355→11.387 ms，整帧 30.033→23.059，少 7.594 MiB，XY 各减 20%。不能把这 6.974 ms 算在中庭。VF=`shaders/atmosphere/volumetric_fog.ts` :1012–1085 每个活跃 4³ 砖共用 24 个环境方向及 8 个首灯缓存，:503–540 最多 14 步及多位置多级 SHaRC 查找，:1276 每有散射的 froxel 再做 24 项相函数，:1455 候选去重最坏二次。347 只有约 0.119 ms，保留。方向照明、介质系数支持和局部灯唯一表先按世界砖建立；屏幕积分改为低频方向矩 + 真实主光可见性 + 高误差细砖。空砖先拒绝，局部灯按 ID 统一，密室与窗边保持分区，不把未知 SDF 返回值当见天。要总计 1 ms，留给所有新增/注入仅约 0.881 ms，需 20.7×；先做相同入射预录源的空成本下界，再计真实 producer。源场若更新昂贵，保留实测成本。
- 中庭另有隐藏依赖：FrameProgramLowering.ts:1785 的 needWorldSdf 判断 fog.enabled 而不是实际 Froxel 消费；GiRenderer.ts:882、:973 可导致维护。仅解析段不该主动请求体积专用工作；先核所有反射和查询替代消费者。FogView.ts:627、:717 的 activeSet=0 也不是释放证明，RendererCore.ts:7466 只在整个 fog 关时调用 release，需测切成解析雾后的资源及失效。

## 4. 硬件无关：删什么、保留什么、怎样不再长回来

### 4.1 清理清单：检测不是修改，必须看消费者

原审计限定不污染生产代码，下表是待实施的破坏性清理清单；**不是说当前 checkout 已经通用化**。对 engine/src 下 TS 以带字边界的型号、架构名、容量关键词筛到 41 文件 97 行，数字仅为筛查范围，含文档、历史注释、诊断与合法格式边界；另沿调用链追了未写型号的隐式阈值。未发现可据此断言整个引擎都按厂商字符串分流的证据。最重耦合分别在资源政策、准入、工具和性能评价。

| 源码事实 | 裁决及具体替换 |
|---|---|
| `gpu/GpuVramGovernor.ts:18–23,87–108` 构造固定容量、软水位比与 transient 阶梯，甚至把显式小上限抬到至少 256 MiB | 改成应用给定的进程内资源上限、可选安全余量、当前可兑现承诺和页级弹性；不允许向上越过显式上限。删除按固定容量推导档位；RendererConfig.ts:197 同步去掉对应契约 |
| `gpu/VirtualTextureAbi.ts:45,71–94` 把 storage binding 上限和 budgetBytes 变为两个布尔档；`TextureResidency.ts:212` 实际传入 governor 额度 | **真耦合**。删除 isConstrained 和 desktopLimits 对驻留、promotion、上传批大小的决定权；单绑定限制只决定每 bank 最大可寻址尺寸。按需求页面积、miss 代价、页回用和上传延迟申请令牌。缺限值不能默认高能力 |
| `render/reflections/ScreenSpaceReflectionsSettings.ts:55–73` 忽略四个尺寸，以专用 32 MiB 阈值升级输出，未指定时用 384 MiB；SssrAbi.ts:382 又有 owner 限额 | **并未探测显存，但确实用假分档替代成本**。按实际 dimensions、有效瓣、tile、scratch、重建及跨代计算一组离散可行计划；历史信号的物理语义不随额度改变 |
| `render/vsm/VsmCapabilities.ts:70,173–198,218–273` 有真实 limits 检查，但 atlas 只接受固定档；低于 15 storage bindings 即不满足，最后可能 shadow-disabled。RC:4438 压力切换先造新再退休 | 保留单资源、纹理尺寸、工作组和写域检查；按页数与占用曲线选 atlas 形状，按分段映射和页代实现小步增长，保留必要核心遮挡。跨越现有位域要显式 ABI 升级，不把任意 MiB 直接塞旧 shader。不能在降压时先产生无预留的大峰值 |
| `render/pipeline/RendererCore.ts:3791–3857` 当前强制 BC、indirect-first-instance、texture-formats-tier1；VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE=16，显式设置有另一分支 | **支持范围真正阻断项**。按计划先评估 format/texture usage 与每阶段资源集合，再 requestDevice。BC 不可用走 ASTC/ETC2 或 RGBA 等价资产；indirect first-instance 不可用则 firstInstance=0 加每批 baseOffset 表；无所需高级格式走有精度证据的拆通道布局。不要把无法创建的设备写成已支持 |
| `render/gi/GiSceneQuery.ts:703` 要 6+bankCount 或 10+bankCount；FogView.ts:777 要 14；HybridReflectionsRuntime.ts:1567 要 15；GiRenderer.ts:1140 令反射依赖 GI/SDF ready | 抽出设备可实现的 compact query ABI；只绑定本次必要字段，拆属性解码和阴影，储存布局按物理限制特化。GI 关闭或资源尚未就绪不准改变其他效果的可见集合；需要时用光栅化遮挡与已证入射代理 |
| `shaders/gi/gi_cwbvh8.ts:31,898,903,2046` 64 线程、短栈、TLAS 上下文；`shaders/ao/inline_vbao.ts:239,821,852` 32 位区间掩码及 8×8 tile | **区分算法和执行**。32 位字段与 64 方向桶不是 32 lane 承诺。保留确定性 ABI，按 WG、栈页和是否排序生成少量等价候选。移除“必有某个 occupancy”声明；栈不足返回 continuation。遍历、scan、tile 坐标和 indirect 分母成套生成，不能只改 workgroup_size |
| `assets/codec/MicroNtcGuidedBc.ts:642–648` 用固定寄存器说法解释 SSE>1024；`gpu/ImageTextureTranscoder.ts:1457–1459` sgMin 未知也准入；`shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.ts:911–929` 用 local index 划块，却按 sg_lane 组 8 lane shuffle | SSE 是离线压缩误差政策，不是寄存器证明。以重建、法线与 alpha 误差定是否换编码，不让运行机改变同一资产语义。sgMin 未知走通用实现；即使宽度≥8，也不能假定 local ID 与 subgroup lane 连续对应。以 subgroup 自身身份和活动掩码分配完整小组，不满足时选择整个独立 fallback kernel。按相同块输出做已知答案验证 |
| `shaders/subgroup_primitives.ts:21,130` 已有能力与四个 ballot 分量；`GeometryProductGpuBudget.ts:74`、VirtualGeometryResidency.ts:553、loadAssetRelease.ts:278 有 CPU/metadata 安全范围 | 前者继续复用；后者属于输入安全和寻址约束，不能只因字符串包含容量就删除。物理页 pitch、索引位宽、字节对齐同理 |
| `tools/diagnostics/lib/roofline-model.mjs:48,73–98,1468` 未知名称回落到单一机型；自定义对象也补假想 vram、FP16、XU、纹理率；roofline-ledger.mjs:312、:377 另拿 adapter | 这是诊断中的真型号耦合。用实际渲染 device 的 anonymous capability fingerprint + 校准 identity；缺信息返回 unknown，不凭名字/可绑定大小猜硬件峰值。无 timestamp 仍正常渲染，报告 CPU/proxy，不生成伪造 GPU η |

设计、状态、施工和测量分别归本书、MASTER、Runbook 和 [性能规约](../performance/README.md)。M 页只索引回归域；现有工具与合同的差异由 Runbook 的 R0 先迁移。

### 4.2 能力准入与连续预算机制

**CapabilityPlan 仅以实际可用能力决定合法性**，不读取品牌、设备名称、CPU 核心数当图形档位、内存容量猜测或操作系统型号。先根据 adapter 的公开 limits/features 选可申请集合，再以最终 device.limits/features 做二次验证。WGSL 语言扩展必须已具备才能编译对应源码。subgroup_size 是可选 WGSL 内建值，不是任何 GPUDevice 都有的固定 JS 标量；不能在同一个不满足收敛规则的 kernel 里随意跳过 collective。

~~~text
Capabilities = limits × enabledFeatures × validSubgroupOperations
LegalPlans = { plan | all bindings, usages, formats, index ranges, alignments,
                      workgroup, storage, dispatch X/Y/Z, query/queue and fallback proofs fit }
ChosenPlan = lowest measured marginal cost among legal, visually equivalent plans
             under current application memory and latency contracts
~~~

- 以主路径 portable WGSL 和少数可选 kernel 建共同产物。没有 subgroup：工作组 scan + shared；有 subgroup：用真实 subgroup 内置索引、ballot 与最后不足组保护，不把一个 WG 等同一个 wave。没有 f16：仅算术改 f32，身份、索引、世界变换、薄面深度和积分关键量维持精度。缺双原子：使用现有 SW 32 bit overflow 路径或直接 HW；缺 primitive-index 用离线 provoking 变体。无多队列、无 bindless、无 mesh shader 前提不变。
- 不从 limits 猜测 tile-based 架构或统一内存。候选 T 让 HW 光栅在不需跨 pass 读取的情况下使用短寿命附件、减少 store/load；候选 C 让 compute 稀疏读写少量跨阶段产品。只在实际支持且无后续读取时使用 transient/discard。能复用的真实 depth、motion、ID、连续屏幕邻域仍保留。用实际时间与内存曲线择优，不按平台名切换。统一内存也存在带宽和 CPU/GPU 争用；禁止把零显式 copy 当免费。
- 自校准不阻塞首帧，不强制运行离线大基准。先用正确、低并行预留的合法计划；可在应用允许时，从自然帧和小型同义校准记录 streaming、随机读取、texture gather、prefix/reduction、空批、tile 负载、不同 ray class 成本。没有可靠计时就保持保守计划并用帧队列积压作慢反馈。校准键不含明文型号；要含能力集合、算法版本、编译器/运行环境变化和测量条件。结果只决定性能等价变体，不决定基础物理。

**ResourceGovernor** 维护分配前承诺表。WebGPU 不报告物理空闲显存、可靠换页计数、LDS/SM、寄存器或真实栅格微架构。没有主机内存上限时，以最小必需工作集和显式产品上限起步，按有收益的小批渐进增长，不把浏览器剩余物理内存反推出来，不靠故意 OOM 探顶。

~~~text
used(t) = uniqueBacking(live + pendingFence + retainedCaches) + unfulfilledReservations
headroom(t) = hostOrPolicyCeiling − used(t) − measuredBurstReserve(t)
minimum(t) = pinnedVisible + necessarySecondary + validFallback + inFlight + staging
每项按 allocationId 去重；已兑现 reserve 不再计两次。
候选页价值 = 在依赖窗口内预测可消除的 GPU/CPU/IO 成本 × 使用概率 / 新增字节
~~~

1. 每个 owner 只报 minWorkingSet、增长的页/批量子、可回收页、重建时间和消费依赖；reserve→allocate→publish→retire→fenceComplete 原子推进。优先保护已显示的正确产品，释放无消费者、冷分支、预测预取和重叠上传；不可把 eviction 后未过 fence 的资源当成 free。
2. 按预测运动距离、Range RTT 和实际解码可用率做预取。RT 几何与主视共享同源页，VT 覆盖主像、阴影与次级命中并集。增量只在相同工作量分桶内比较：cache miss、被驱逐后短时间重取率、在途 bytes、资源等待、上传/解码积压、P95 GPU 时延以及异常的工作量归一化残差。它们是**压力代理**，不能把帧变慢等价于换页。若宿主另有可靠压力信号，只能用于收缩可回收额，不能按型号推算。
3. 给每个执行计划估计 T = 固定项 + Σ c_i·work_i + 交互项。用实测中位与上尾评估 c，动态事件帧单独建模。外部提供显示或输入延迟目标时，以该目标作调度约束，不作为性能封顶线；无目标则保留非支配的延迟/误差/内存前沿，不任意缩画面。只在差额超出噪声与切换开销时调整；按实秒跟踪，历史和存储采用独立迟滞。切换条件为预期驻留期间的收益 > 迁移与重建成本 + 不确定性，单步不超可回收预算。记录原因和首生效帧。
4. 当时间超出目标：先撤冗余工作和预取、调度等价方案；再以预测边际误差/毫秒调整低频源场、重算密度、阴影例外率与细化 tile。变化明显的灯、锐利反射、遮挡暴露、Alpha/WPO、光子焦点具备最低当前帧支持。调度概率由冻结的上一状态、几何和独立盲抽估计，不按本次亮度自我筛选。需要响应而无法按期完成时记录真实额外成本或未达标，禁止保存旧亮度蒙混。
5. 输出取物理像素，CSS 和 DPR 仅为输入。若宿主授权动态内部比例，使用连续面积反馈，先在同一份计划中求 `s² ≤ (Tgoal−Tfixed−Tevent)/Tpixel`；分子≤0 时降低分辨率无解。在实测有效区间对齐 tile 并限速变化；不以几何 SSE 过载、按队列位置换材质或悄悄降低输出冒充动态分辨率。当前 1.1M 阈值的 grid 反转必须先删除。高 DPI 和多视图分别预算，历史迁移以稳定 ID 和 footprint 判有效，不能整屏反复 reset。
6. 禁用态以最后一个真实消费者消失后、已提交 fence 完成为界：零专属 pass、零独占 bytes、零无用后台 PSO。必须可从状态矩阵验证，不能把永久 dummy 或隐藏缓存算作压力消失。规定资产包要求能在所声明的最低能力与资源包络内通过可携带性测试；不能承诺无容量信息下任意内容与任意网络都不卡。无法达标是工程缺口，不是删场景的理由。

### 4.3 防止硬件假设再次长回实现

- CI 以 capability 元组覆盖：无 subgroup、不同实际宽度/尾组、f16 有无、可用纹理编码集、低 binding 上限、不同 alignment、timestamp 不可用、DPR 变化、显存压力、设备丢失重建。构造相同 limits/features、不同名称的伪适配器，必须给出完全相同的合法候选与资产语义。相同名称不同能力则必须按实际限制处理。无能力分支未经功能验证属于缺失覆盖，不得标为已移植。
- 允许硬件名称仅出现在测量来源、可选调试与厂商计数器映射。生产静态检查禁止对 vendor/device/description、名称正则、假设总 VRAM 的逆推分档。不能禁止所有 32/64 字面量；每个算法常数登记为格式、误差、对齐、硬上限或可竞争策略。
- 目标是**跨设备产物语义相同、性能计划不同**。无需让 compute 和 tile 图完全相同，更不要求最强设备主动降到统一吞吐。公开 ABI 的调用方迁移一次完成，不长期保留假分层适配器。

## 5. 终局执行蓝图

### 5.1 数据与队列 ABI

~~~text
FrameSnapshot(view/world, serial, camera, jitter, outputGrid, internalGrid,
              geometry/material/light/medium/visibilityEpoch, exposureEpoch)
SceneLease(productId, pageId, contentGeneration, addressEpoch, range, pin, lastUseFence)
LightRecord(id, units, radianceOrFlux, geometry, sides, falloff, shadowAndMediumParticipation)
TileEvidence(receiverRange, depth/normalBounds, closureMask, movingMask, lightSetId,
             sunCertainty, blockerInterval, tintStatus, historyValidity, errorClass)
QueryHeader(kind, layoutEpoch, base, count, capacity, continuationBase, argsOffset, overflow)
RayPacket = origin+tMin and dir+tMax (2 vec4f, 32 B) or implicit reconstructible index
HitRecord = instanceOrdinal32, primitiveIndex32, baryUV, distance (16 B)
ResultSidecar = requestId, status, materialId, epochIndex (16 B where needed)
Signal = linearRadiance, transmittance, support, signedResidual, identity, motion, age, confidence
~~~

以上为拟议语义，不要求每个产品全屏物化。TileEvidence 首版用 32 B/8×8 tile 的固定头，详细掩码、灯列表和跨层运动放按需 sidecar。720p 头部约 0.44 MiB，读写一次约 0.92 MB；写域不足时按页续算，不挤压 ID。HitRecord 若需高 UV 精度另建高精度属性流。按 generation 保留稳定实体映射，ordinal 不作跨帧 ID；每波 `received = resolved + continued + explicitUnresolved`，终态互斥，未知不作天空或透过。未决的高风险业务像素必须在同帧得到有效替代或明确失败。

- **唯一 WorldSceneQuery** 与 GI 解耦：空间分区 TLAS、共享不可变几何/BLAS、变换流、alpha/optics、实际 query bindings。查询更新静动态分段，禁止每次转动复制所有静态三角 normal/orig；Core8 使用快照 uniform slice，避免在同一未提交命令前反复 queue.writeBuffer 覆写 config。GiSceneQuery.ts:1268–1395 默认同代输入同引用可复用，并非每次必有重复；override 变化、原地内容更新与换代时才是审计重点。
- 热核保留统一解码表示，冷热页分批，冷页按需要转换成相同格式；不把两套全量解码塞进遍历循环。方向光和局部光有专用光空间 caster 列表，动态对象查询优先局部索引；GI 与反射按空间 cell、射线类、方向和相近距离组织。必须由保守近远区间保证最近命中，分波保留 bestT 和未访问区间。通用 closest-hit 的 :3139 只保证无命中且未 truncated 才 escaped，不能证明有候选又 truncated 就是最近命中。
- 共同光输运：直接入射、低频间接、视角相关反射、发光、透射与体积按来源分账。稳定面只缓存视角无关项，按真实出射方向评估镜面。高阶弱色溢、宽瓣微细节、远处软影形状可近似；保住当前遮挡及第一跳光源响应。介质合成按 (T₁T₂,S₁+T₁S₂)，不能每瓣重复加同一段散射。材质与灯表不能因天气、队列、PSO readiness 变化发生身份漂移。
- 时域不再承担所有错误修补：只在运动差小于重建 footprint 或单瓣占优时共用一个 MV；其余稀疏镜面残差、折射目标与表面分别处理。每个信号持有时间戳、版本与反应规则。强事件当帧刷新是时间响应，不等于多弹无噪已收敛。估计器可有界偏差，误差、失效面积与恢复时间必须明示。物理信号在线性域，显示 knee 不承担能量补偿。

### 5.2 单队列图与编译

| 阶段 | 直接产品 | 可裁剪的工作 |
|---|---|---|
| 发布 | 尺寸/能力计划、实例变动、页代与 TLAS | 同一世界重复构建、无变化的全表拷贝 |
| 共同可见性 | 分用途可见集合与覆盖、深度、必要 HZB | 主视/透明/阴影中的相同世界变换；不等价投影视锥保留 |
| Surface | 主材质、粗糙漫射参数和真实多瓣稀疏数据 | 仅一项标量而申请整套闭包、重复分类 |
| 光空间 | 静态页、动态 overlay、保守区间、光源唯一列表 | 无脏影响的 demand/support、同页重复光栅 |
| 入射场 | 稳定低阶方向与体积源、材质版本 | 重复 hash、每帧每方向重复查同面 |
| 例外波 | 阴影/近场/光学精确命中和必要续算 | 无约束镜面续跳、重复可见性；按物理测度合并，不按工作名次 |
| 重建 | 事件驱动的各信号与可见透明合成 | 确定性区域的时域降噪、无需要的全图复制 |
| 输出与提交 | 物理 tap、镜头显示、迟到证据与 fence | 无消费的曝光/锐化/动态诊断，不做私有 frame submit |

这是八个逻辑依赖域，不是承诺八次 dispatch。充分使用现有 FrameGraph 的结构键与寿命。无条件合核和强制 VisBuffer 均有历史反例。缓存的收益要扣掉更新、绑定、屏障、失效和依赖成本；CPU 编码按批归并，不在本帧读 GPU 计数再决定本帧下一阶段。

**PSO 必须从第一次改动就治理**。M0 的 322 个完成 job 只保留最后 256 条，PipelineCompilationQueue.ts:19、:151–164 的 duration 含异步等待与竞争，不是 DXC 单线程 CPU。中庭记录里 L1 13.337 s、GI split shade 12.135 s、玻璃含雾与方向缓存 10.717 s、legacy update trace 10.681 s。后者 43.021→53.702 s，晚于首完整材质，不能当首屏可扣 10.681 s。候选做法：

1. 给生产 PSO 标记 requested→compiled→firstBound→firstNonEmptyWork→lastUse，完整记录关键路径。GiSurfaceCache.ts:996、:1092 的后台 legacy 与 HR:1554 的 SDF 编译按当前 plan 的真实回退条件处理：证明不可达就删除；确有必要的替代能力不要一律叫 legacy。非消费变体不排队，禁止“移后台即零成本”。
2. ViewGeometryExecution.ts:599–604 仍预备 L1/L2/deep；只在整个产品可达深度、后续流入页和跨视图要求均证明不需要时删 prepare/require/dispatch。view_geometry_selection.ts:512、:583 四步 BFS 是编译关注点，先剥离不可达入口，再用同一输入的紧循环与独立叶发射比较，计算新增 8 B/项读写，不把较小源码当收益。
3. 用共享调用点、面片表和分段缓存减少静态内联树。上一轮按 `validation/labs/pso-compile-attribution/analyze.mjs:94` 调用点展开，玻璃含雾 508145 字符 vs 不含雾 167662，GI world shade 与 cache shade 的 mix32 为 560/390 个静态点。不是每像素执行 560 次。把共同雾段、cache lookup 与方向积分合成一个静态 call site；若编译仍慢再给活跃 tile 建 SegmentQueue。删除常驻整片巨树，不能关掉应有的雾。
4. 离线 OEG 保留页与身份，补齐 coverage、按足迹的法线方差、BC/ASTC/ETC2 可选产品、共享几何及冷/热派生缓存、资产版本与 OMM primitive 映射。engine/tools/offline-mask-coverage.mjs:168 有实现但未证明生产全调用，compile-asset-release.mjs:235 是可选旁载；ResidentClusterPage.ts:436 的 3 B+rot 运行时重排改为可缓存 GPU-ready 派生，不擅自扩大网络体积。叶片和冠层覆盖按 view、sun、GI 和光学透射同证据核查，不能用提高 cutoff 修影。
5. 默认中庭由 `examples/modules/hello-standard/scene.ts:169` 调用 bakeAtriumMaterials，procedural-assets.ts:1022、:1061 有 GPU 回读和批烘焙，移至内容流水线；交付预烘焙 immutable 资源，保留工具入口。启动前 19.385 s 观测空窗含 setup、加载与其他工作，不得认领全部时间。变换、shader hash 与材质图按依赖失效，日常只编译变更影响的入口。启动验收区分导航、首几何、完整画质、settled 与后台排空，不再以硬件名设定阈值。

## 6. ROI 排序、能跑多快与如何证伪

### 6.1 投资回报矩阵

等级 0：目标为语义等价，需成对验证；1：允许有界的极轻微频率变化；2：显著风险，只在例外与遮挡证据闭环后考虑。表中“池”是当前可触及耗时，不是节约承诺。新算法净回收 = 原有该工作 − 替代算法 − 新增维护与调度 − 对其他消费者的增量；没有直接同义 ABBA 的项目可确认收益记 **0**。

| 顺序 | 替换 | 现场差分或成本池 | 视觉取舍与风险 |
|---|---|---|---|
| 1 | 动态投影 overlay、静态 receiver 与独立动态阴影重建 | P2 冻结的 Sun 差 7.825、VSM 标签组差 3.264；P3 额外采样差 4.585 已包含其中。动态输入保留时未证明这些全可省 | 0：局部失效、当前精确遮挡；1：远处平滑半影用几何卷积；2：禁止直接全局 1 spp 和冻结转环 |
| 2 | 屏外直接光证据复用、续跳压缩与方向终止 | P1 393 中 3.794；若有效避掉 75% 的这部分 **时间**，且新增代理 0.40，条件净省约 2.45。仍需另降 390/重建 | 1：宽瓣高阶细节软化；2：真镜面、动光、可读标志与薄玻璃必须保留高频 |
| 3 | GI 世界短射线证据、接收者一次重建 | P1 241 内三个热点 4.254，另有 372 约 0.94。若前三项实际成本减半且新路径 0.35，约 1.78；未给 372 预支收益 | 0：同面可达复用；1：高阶色溢低频；2：绝不放宽穿墙和漏光 |
| 4 | EON 独立、通用 tile 和矩形灯入射预积分 | P3 四灯关闭 345 差 0.896、帧段差 0.467；P1 local-ext 为 0.861。必须以仍保留四灯与粗糙漫反射的 B 计费 | 0：相同量化参数；1：宽瓣积分；2：灯带高光消失、暗角增亮或灭灯滞后均拒 |
| 5 | 玻璃界面分类、光子可达集合和共享段 | 386 trace 2.995、shade 1.085、384 约 1.376；若有 60% 的 trace 时间能被 0.30 的解析工作取代，仅能省约 1.50 | 1：非焦点弱色散/弱宽焦散峰形；2：近处曲面、TIR、反射后玻璃与可见焦点不得被平板化 |
| 6 | 共享实例发布、减少可见性重复、删结构空批 | 247 四个调用，非主视约 0.603；245 非主约 0.372；396 空块 0.167。它们部分随 R2 阴影变化已消失 | 0：数据身份与消费掩码等价；禁止按负载自动粗化 SSE |
| 7 | TSR/后处理的图别名、分辨率与融合 | 398 0.394、Bloom 0.271、AE 0.142；没有任何一项单独给出毫秒级收益 | 0：真旁路；1：泛光光斑细节；2：颜色锁、拖尾、抖动亮度不可接受 |
| 8 | 重雾改世界低频入射源，独立于中庭队列 | 另一个场景已实证缩格帧段约 −6.97，重雾仍约 11.39；默认中庭该项收益 0 | 1：远场平滑散射；2：体积光柱、近场局部灯与阴影必须有层次 |

**未验证收益不入账，净收益也可能为负**。P2、P3 的反事实删除了有用工作，P1 拆分改变了边界，P4 只数访问。它们证明为什么要换架构，不是已经实现的新帧率。不能把观察到的 −10.415、−4.421、−0.467、−6.974 相加，更不能把静态 P50 直接乘成实时吞吐。

### 6.2 三条可计算的边界

1. **现状可观察下沿**：同工作区未删效果的原 48 帧最小值 46.987 ms。P2 含冻结的最佳腿均值 37.110 ms，不可当新方案。P3 保持运动的单样本两腿均值约 44.209 ms，画质未判。没有一条实机证据证明已达到以下挑战值。
2. **架构变化必要条件**：若底座只减半、四组统一减到 1/3，则 19.255 ms；即使四组都提速 5×，仍约 14.772 ms。若要 10 ms 且四组 5×，底座最多 3.276 ms，而当前仅 TSR、后处理和命令段差就约 3.505。即使四组都免费，底座仍 16.096。必须同时改变表面和阴影准备、投影复用、重建组织。这里 10 只是一个反推点，不是硬件政策。
3. **物理下界**：应在新图上计算访问最少字节、互斥执行、cache/texture 工作、ALU、同步关键路径；旧图的 η、工作量与未知计数不能外推给新图。以内部一次 MRT 写读及输出一次 rgba16f 历史读写为例，逻辑 29.49+33.18=62.67 MB；全走样本 STREAM 的当量约 0.361 ms。该数既没计阴影和材质采样，也不能假定 tile cache 已落 DRAM，**不是 0.361 ms 的物理下限证明**。当前信息不能给出唯一可信的极速下界。真机最低已知工作量与要达到的必要门槛分开记录。

### 6.3 把挑战拆成可推翻的施工预算，而非拿 25–38 ms 当上限

以下仅对这个现场视点，作为“必须降到什么量级才值得全面切换”的**反向约束**。不是新代码成绩、由实测拟合的区间、其他工作负载的承诺或生产常量。每个数字都含必须支付的替代工作；新增共用产品只能计给一个 owner，未列开销必须从各自预算扣，不设免费项。

| 工作 | M0 ms | 挑战 ms | 需要提速 | 初步否决线 |
|---|---:|---:|---:|---|
| 可见性、几何与 Surface | 3.684 | 1.70 | 2.17× | 若 MRT 仍 1.28，只剩 0.42，单共享变换不够；须验证紧凑闭包与少遍光栅 |
| VSM 建图和需求 | 3.440 | 0.55 | 6.25× | 静态测得约 0.14 标签组，动态维护额只剩约 0.41，若持续重画整 caster 集即失败 |
| 局部光 | 2.088 | 0.60 | 3.48× | 仅旧 classify 就 0.608，须光空间复用而非只拆材质 |
| AO、2B、环境 | 3.380 | 1.40 | 2.41× | 若 AO 与环境不变，345 只余约 0.52，比去 fill 的约 1.72 还低很多。需新合成/复用路径 |
| TSR | 1.785 | 1.25 | 1.43× | 361 不减则其余只余约 0.21；不能靠吞高光或复用陈旧历史 |
| 后处理 | 1.119 | 0.75 | 1.49× | 只前移直方图和 Bloom 不够，必须用同义融合或图省略 |
| 非作用域间隔 | 0.601 | 0.35 | 1.72× | 无生产帧配对证据不认领，保留差额为超支 |
| **底座小计** | **16.096** | **6.60** | **2.44×** | 需约 9.50 ms 净下降 |
| 太阳（含投影例外增量） | 12.793 | 1.65 | 7.75× | 三角射线必须退出常规动态大面积路径 |
| 反射 | 8.764 | 1.65 | 5.31× | 不仅删续跳，还需改一级追踪与重建 |
| GI | 6.434 | 1.50 | 4.29× | 低频缓存必须有明确复用率，运动时需另验峰值 |
| 玻璃和焦散 | 5.630 | 1.00 | 5.63× | 当前临时场景不保证平板占比；未取得几何证书不能计收益 |
| **四组小计** | **33.621** | **5.80** | **5.80×** | 需约 27.82 ms 净下降 |
| **总计** | **49.717** | **12.40** | **4.01×** | 仅当各项在同一真实回放共同成立；未证明 |

**仅在 R2 对应卡的判断**：先验证能否在保留运动和视觉的前提下，把 Sun+两类建图从合计约 16.23 压到低于当前冻结态约 4.83 的量级。若连静态底板都无法越过，光空间替代路线还没成功，不得说已达 1–2 ms。若该项仅实现 4.83，其他项全实现挑战值，也只能约 15.03 ms。若其余光传输均只能做 3×、底座达 6.60，则约 17.81 ms。**建议用这些反例逐阶段止损，不用乐观相加为全面重写背书。**

## 7. 视觉与实测裁决

### 7.1 视觉判据：物理底线严格，边际现象按可见性决策

- **禁止用近似换掉正确性**：黑场清历史后零辐射、白炉无系统性增益、材质能量与光源单位闭合、稳定 ID 与队列完整、跨薄面没有漏光、半影接触无明显漂移、可见光学轮廓不破碎。零丢页偷改材质、零未证逃逸、零用亮度帽替代求解。已知答案与组件账继续为强制门。
- **可接受的降阶**：非焦点柔和半影的细形、宽瓣屏外纹理、微弱高阶色溢、远处体积高频和宽焦散峰形。以同帧配对图、1:1 实际显示、放大热区和连续运动序列比较。可见错误不能由平均分抵消。先比较静止、低速运动、遮挡暴露、强光源开关、反射交接、风动和流送。代理误差须空间连续，主动恢复不能闪到另一方程。
- **不再由单一离线全图分数否决所有实时 Pareto 改进**。Cycles 保持独立方向锚和 ROI 诊断，JOD、FLIP 按实际视觉条件报告，区分内部域、时域前、透明完成、显示输出。以重复样本自噪、双盲排序、标注的可见缺陷与高风险 ROI 制定可辩识界。参照差异可见而不可接受时退回；差异仅在放大残差或长尾路径且普通观感无廉价化，记录牺牲、成本和适用域。没有对应盲测或跨域校准就写“待判定”，不暗改现有脚本 PASS。执行方要做视觉自审，不把发现显著缺陷推给用户。
- **动态不是静帧平均**：真实播放速度、反射和实体各自运动、亮度台阶第 0 帧变化、50/90% 响应时间、稳态噪声、尾迹长度、亚像素漂移和最坏帧都要记录。用固定物理曝光核光能，再单独看自适应曝光；运动矢量符号依 ABI，不允许选择更低残差的符号。用 T2 隔离重建，不冒充离线真值。

### 7.2 性能判据

- 同一时刻只跑一个 GPU 任务，先核当前工作树与环境。对每个候选做 A/A 噪声基线、同输入串行 ABBA，计入新 producer、同步、临时图、跨帧失效和交互，不能只测被替换的 kernel。记录稳态、冷启动、P95/P99/Max、热切执行成功时刻、流送收敛、无泄漏、关态零增量。没有时间戳时使用宿主墙时做响应诊断，不能伪作逐 shader GPU 数据。

### 7.3 复现实验与剩余未知

- P1 控制使用同一启动方式：`tools/ecp/gpu-lock.mjs` 的 acquireGpuLock；`tools/diagnostics/browser/session.mjs:15` 的独立会话；`/modules/hello-standard/index.html?ecp=1`。临时包装标签 Renderer/visibility-frame 对应 GPUCommandEncoder。先以原 pass 为单位记录首尾 timestamp，再仅将目标 compute dispatch 按 pipeline 与 bind group 重放为独立 pass。计时帧禁用自身大块 readback；P1/P2/P3 的计数腿独立拷贝 raw mask、间接参数和闭包头。时间只解读同一窗口均值，帧段不是显示 FPS。没有持久化修改过的 shader 或测试脚本。
- P2 在页面响应的内存副本上拦截示例 updateAnimation 的开关，冻结当前变换而非变成另一相机。用原 raw 格式 bit31 标记实际 ran_4spp（后续读取只用可见度与低 15 位距离）。P3 在相同诊断 pipeline 给 flags 保留位，仅在 mixed 检查首样本后停止续查；另一对照恢复原完整采样并只在 345 前后备份/清零/恢复 fill header。记录实际触发数量。P4 为每线程私有四计数，按调用、topSteps、blasSteps、triIdx 的真实进入次数累加，写到仅测试缓冲的尾段；未把其时间混入未插桩账。
- **未决**：缺当前全栈真实 cache 命中、外存计数、指令与分支效率、各平台独立编译与硬件占用、镜面真实 hop 分布、GI 丢弃原因直方图、几何体逐实例代价、候选视觉损失、长尾复验。没有数据支持把某个 WG 的耗时精确切成“寄存器占多少、L2 占多少、翻译层占多少”，也没有证据表明仅改变一个 shader 就能交付整个挑战预算。

## 8. 可信裁判与不可逆错误（R0）

以下是从源码和直接消费者提取的边界条件。行号对应审计基点，运行前按符号复核并更新证据。缺陷、条件触发风险、实验假设分别处理；不得把关闭一条错误路径产生的时间差冒充最终收益。

### 8.1 旧脚本会给出错误答案的地方

- `tools/diagnostics/integrated-audit/capture-integrated.mjs:657` 调 setRenderScale?.，当前 RendererCore.ts:3421 接口是 setResolutionScale。不能以可选空调用验证成功；读回 resolutionEvidence 和目标 generation，:675 不能用任意非 0.67 都映射 quality 的办法表达连续比例。对照只改 scale，锁 SSE、全套 feature 和曝光。
- `integrated-audit/analyze-audit.py:221` 用残差挑速度方向；:646–659 用 0.67 的 MV/深度/ID 评另一档，:721–726 共用参考序列。用已知平移定 ABI，分档重建到相同输出域；曝光锁定一份物理参考，分离自动曝光响应与照明误差。参考不得使用被评引擎输出拟合增益。
- `integrated-audit/render-cycles-batch.py:219` 启用 adaptive + OIDN、关焦散和 volume bounce，不是 `tools/diagnostics/oracles/t1-cycles/index.mjs:41`。快速参考只用于定位。compare-renderers.mjs:47 默认一粒种子，:384 需显式 reference；八粒种子不由文件名或 judge 字样保证。
- `tools/diagnostics/gsr1-gate.mjs:20,70,139–199`：与 pg-range-temporal-tsr/thresholds.json:18 的差异包括取值、参考域、按名称选择的时间上限、压力区降成 INFO 和可选覆盖。拆开 live/T2、live/T1、自噪声，记录实际 398、399 贡献和触发分母；缺必测能力、帧或区域不能总绿。
- `tools/diagnostics/roofline-ledger.mjs:312`、:377 指定 profile 又独立请求 adapter，须以渲染设备快照绑定校准；:420 把预算作活跃格数、:437 用 settle≥4 猜棋盘，实际 GiScreenProbes.ts:1442 需静止≥8 且无 reset/response。roofline-model.mjs:172 仍按 spp 推 div，720p 会把 230400 格当 57600；:642 固定比例计 HitLight，前缀还可能覆盖 Overflow。应按稳定 scope ID、variantId、dispatchId、frame serial 连接计数。
- 拆分诊断位。`HybridReflectionsRuntime.ts:1721`、:1747 将 clearcoat-overflow 设为 16384，sssr_temporal.ts:260、:620、:876、:1791 却另控制双线性、两瓣运动及 cone；OpaqueDeferredLightingPass.ts:4192 又改变合成。旧开关无法归因。另有 opaque_deferred_lighting.ts:4086 默认 single_ao 不消费 :4105 的 contact_strength，不能以配置值 0.4 证明已改变 diffuse。用有源像素证明真实消费，不只核对开关写入。
- `roofline-ledger.mjs:132,166–173` 逐步等待与只收 available，不能代替在途统计。未触发、未测、过期、预算为零是不同状态；命令与 union 和差额按同帧复算，不能把合计 P50 当实际关键路径。
- K-CAL0 的 `engine/tests/oracle/k-cal0-stream-gpu.mjs:323` 在最后复读两对同一输出，每核须在被覆盖前留独立已知答案。GI 小场景的射线单价不来自 STREAM；`card-h-m5-cwbvh8-vbao-gpu.mjs:875,950,966,981,1023,1070` 的 wide、同向 opaque、重复瓦楞板和纯 trace/全链不可与实景换算等同。

### 8.2 Core8：分清 CPU 队列写和 GPU 命令流写

入口：`engine/src/render/program/FrameProgramLowering.ts:1125` 选 GI query，否则选 shadowAccel；同处把当前 publication 的 optics、OMM fallback 和实例映射同步给 owner。
`engine/src/render/pipeline/RendererCore.ts:5800` 在 GI 被消费时退休 shadowAccel，正常路径不是两个 owner 同时提供互相矛盾的表。
`engine/src/render/gi/GiRenderer.ts:1358` 和 `engine/src/render/lighting/ShadowAccelerationOwner.ts:236` 均写入所选 query。

| 实际消费者 | 同步位置（FrameProgramLowering.ts） | 解析后的覆盖参数 |
|---|---|---|
| Fog 的 Core8 回调 | 1892、1893、1898；仅缺 GI coupling 时构造回调，非每帧必执行 | 显式 publication optics；OMM 来自 query；smooth 默认 true |
| 焦散 | 2863、2874、2908；RefractiveCausticsPass.ts:717 | 仅显式 smoothNormals=true；optics、OMM 均继承 query |
| 玻璃 trace 与 shade | 3356、3418、3426；SolidGlassRefractionPass.ts:774、869 | 同一份 publication optics；继承 OMM；smoothNormals=!revert；两个阶段使用同一 shadowOpts |

`engine/src/render/gi/GiSceneQuery.ts:1252` 的解析顺序是 override → 当前 query → empty。显式传 undefined 不会清掉当前表。
:1346 仅在重分配、重建、dirty、optics/OMM 引用或 smooth 改变时复制；:1390–1395 记住上次输入。
:1432 的 shade 会再调用 shadow helper，但相同 command、同快照的正常第二次调用并不再次搬运整表。

**推翻“默认三次调用必然三次覆盖”。** 相同 publication、同一 geometry generation、无诊断回退时，未发现三方天然不同的 optics/OMM。也不能仅凭默认一致就宣称任意调用都安全：

1. :1357–1365 的 copyBufferToBuffer 在 encoder 中，随 dispatch 有序执行；:1389 的 queue.writeBuffer 是队列操作。多个写在尚未 submit 的同一 command buffer 之前，早期 dispatch 也会看到最后写入的 config。bind group 并不复制 buffer 内容。
2. 激活 `revert.m5-glass-refraction` 时，若焦散和玻璃同一 query 同一提交，smooth 从 true 变 false。:1383 写入的 counts.w 从 primitive 数变成 0。此前焦散 :537 的 rfr_decode_compact_hit 经 `engine/src/shaders/gi/gi_cwbvh8.ts:3835` 决定是否读取平滑法线。此例是**法线开关串扰**，不是偏移重排。
3. 若在同一提交改变 optics、OMM 的长度才会移动后续 section 偏移；默认链未证明发生。反之，若对象身份不变但原地改内容，单靠引用比较不证明 arena 已刷新。多视图还应验提交批而非仅比较 frameIndex。
4. 另一个条件风险：:1297 扩容替换 arena，:1395 清 shadow 组；:1428–1455 的 shade 组失效判断取的是进入 shade 时的 prevArena。若前一个 shadow 调用已更换 arena 并清 dirty，shade 可能仍命中旧 layout 下的旧组。需要跨 generation 的绑定身份负控，不能当作现有实景已复现。

**目标协议**：在首个消费者前冻结 QuerySnapshot。静态段只在几何/OMM/材质内容版本变动时拷贝，动态段只写 TLAS、变换和改动范围。偏移表按 layoutEpoch 固化，smooth 等每消费者参数放于动态 uniform slice，按设备 minUniformBufferOffsetAlignment 对齐。所有缓存键含 arenaGeneration、layoutEpoch；所有消费者由同一帧计划取得相同快照；整批 fence 后回收。禁止使用重复 queue.writeBuffer 修改已被未提交命令引用的同一 offset。

**证伪**：相同输入 fog→caustics→glass，重复取得 shade，内容和偏移一致，静态段只更新一次；切 smooth 并反转允许的测试顺序，另一消费者法线不变；等长 OMM 原位更新、异长表、arena 扩容分别检验。多视图同一 submit 重做。默认链没有必要为了“保险”复制三份 arena。

### 8.3 玻璃黑场：三项正源都进入生产输出

`engine/src/shaders/lighting/solid_glass_refraction.ts`：

| 位置 | 项 | 黑场反例 |
|---|---|---|
| 1514、1541–1545 | 背面漫反射 amb_b | room_v_sky=0 仍保留 0.35 倍固定色，乘背面非零漫反射权重 |
| 1584–1599 | 第二层曲面 next_env_709 | 地面色不依赖光，天空倍率还设下限 0.35；即使太阳未激活，Fresnel 项可大于零 |
| 1601、1629–1633 | 第二层 amb_sky | next_tr<0.995 且进入透射分支，完全遮天仍保留 0.30 倍固定色 |

例：法线向上、room_v_sky=0、next_tr=0.5、F=0.04、单位基色和入射吞吐，最后一项仅红通道就有 `2.05×0.30×0.96×0.5/π≈0.094` 的非零局部源项。这个量在量化、转换和介质衰减之前，不是整帧误差。纯全透射物体可能不触发该漫反射分支。
:1754→2647→2888→3008→3014 证明记录会合入最终 HDR。替换为真实入射亮度与显式透射/散射积分，而不是将固定色改小。封闭黑箱内先排除天空、雾发光、光源与历史；区分无光、有光、仅环境、仅局部、单层与双层。

**相关 P0**：:1018、1144、1665 使用 12 bit medium ordinal，:1299、1677、1841 只给 post-hit 11 bit ordinal + 20 bit triIdx。共享 `engine/src/shaders/gi/gi_scene_query.ts:14` 允许 65,536 实例。2048 与 0 可别名，三角序号 1,048,576 也可绕回 0。:2679–2697 在重求交失败时仍能以 2.5 m、(0.33,0.33) 和强制 valid 继续着色。删去伪身份，传完整命中及状态。焦散 :691、708 的 12 bit 也一起迁移。

### 8.4 容量、索引和绑定的失败语义

- **禁止过载换几何。** RendererConfig.ts:66、RendererCore.ts:3432、:4774、:4805 的分档、运动和 overflow ×1.5、衰减 ×0.95、上限 8 并非单纯设置 UI。验收锁定输出空间 SSE 与覆盖误差；几何工作超量要重排批次，不能把精度丢失计作“优化”。暴露给用户的公开配置迁移要独立审批。
- **闭包池按需求计数。** `engine/src/gpu/SparseTileClosurePoolAbi.ts:141`、:150 首次 37.5% slab、1% mixed；:557、:598、:842 超量不写，NativeSurface.ts:2935 水位仅增长前两个计数。1080p 一个 slab 初始 777,600 条，每条 16 B；mixed 20,736 条，每条 48 B。输出大于约 419 万像素时 tile 总数可超 65,535；:616 只限列表写，不可将未限制计数直接用于一维 indirect。按 tile 需求前缀或分波 dense spill，临时 arena 不能依赖下一帧修正当前缺材质。每次清漆/发光/双层/mixed 结果与 dense 对照逐身份核对。
- 反射先修 `sssr_intersect.ts:1365`、:1376 普通路径 chunk64[31] 被尾参数覆盖，保留独立 tailArgs；普通纹理队列第 253953 条起会出现 off32/off64 不一致。:1453 排序只为局部性。HybridReflectionsRuntime.ts:1837、:2764 以 20%/15% 强制常量和廉价尾批，:2829 发尾批。去掉 sssr_intersect.ts:1830–1859 中未遮挡太阳、环境×0.25、置信=1 的替代。常量 fast 只准材料编译器证明属性恒定时走。:1640 pack 与 :2377 encode 的 VT feedback 资格不一致；以一次冻结的有效计划生成 flags、bind group 与 dispatch。
- 1080p 仅主格点 518400，当前 fast 29×20480、普通 72×8192 各能容纳约 59 万，非任意 DPI 保证。按实际队列容量生成 2D 地址和独立 args，必要时分 tile 多波，不要把每个潜在空批的全部 PSO 链预展开。另验 `refl_hit_light.ts:48` 的 22 bit trace index 在 4K 无交错参考模式下会超 4,194,304，扩大或按波局部化；不能用损坏的 T2 校准生产。
- `SssrAbi.ts:49,509,528–547,597` 给出容量与绑定检查，但不证明每个模式的生产—解析—着色一一覆盖。普通纹理路径 HybridReflectionsRuntime.ts:2864 的 off64 与 off32 不一致，:2899、:2904、:2918 又读 off64。修主瓣时连同副瓣、帧切换及无交错参考一起验证。
- `GiSceneLease.ts:67,162,524,603,643` 估目录和索引后允许发布；`GiSceneQuery.ts:435,451,605,1167` 的最终 inline 三角缓存未必可用。FP:1125、:2017–2033 和 `GiRenderer.ts:1132,1295` 的消费者资格必须来自同一快照，不能把整个 GI 是否 ready 当成几何是否存在。

### 8.5 命中和抓帧属于不同阶段

`engine/src/render/temporal/NativeTaaRuntime.ts:2506`、:2697 共享 accumulate 核心，IS_SUB_NATIVE 特化。:4176 原生有 block shading 和 fused reconstruct；:4440 子原生有 prepare、block、accumulate，另有条件快照。:1161、:1225、:1317、:1375 的最近样本位置、权重与重置不同，:1520 clean rigid 有效历史上限分别为 5 与 6.5。:4573 的 rg16float velocity + rgba8unorm meta 共 8 B/内部像素，720p 仅写读一次即约 14.75 MB，不含额外采样。原生不会因此自动成为离线真值。

`FrameProgramLowering.ts:3625`、:3634：只要时域启用，**两条路径都保护 TAA 历史**，先在内部抖动网格绘制单独透明，:3768 去抖合成，:3814 替换输出；无时域且未放大才可能原地写。:3849 的额外 RCAS 只在放大且条件满足时出现，随后有降水、闪电及条件景深/运动模糊。不是假定所有透明都在 TAA 之后：实体玻璃 :3323、普通透明 :3020 是单独的更早路径。

| 通道 | 真正取得的内容 | 能否直接作为物理总账 |
|---|---|---|
| pre_taa_hdr / post_taa_hdr | `engine/src/devtools/EcpAuditReadback.ts:1957`、:1968 的真实 capture tap，有 ownerFrame 校验 | 仅对应各自阶段 |
| linear_hdr | :1948 选 audit.taaHdr ?? surface.hdr；RendererCore.ts:2655 → NativeTaaRuntime.ts:4831 为最后提交的颜色历史 | 一般缺单独透明及后续效果；无历史时产品身份甚至不同 |
| post_translucency_hdr | :2001 实际为 present.input，`engine/src/render/surface/SurfacePresentPass.ts:843` 复制真实输入 | 包含到 present 为止已合成的内容，可能含 RCAS/降水/镜头效果，不含另绑的所有末端处理；不是紧邻透明后的纯物理信号 |
| 最终呈现 | 实际显示链，包含适用的曝光、色调映射、末端效果 | 做感知对比，不能反推线性能量 |

`FrameProgramLowering.ts:4099` 的 linearHdr 是 debug resource，不是 ECP 同名通道。`tools/diagnostics/compare-renderers.mjs:561` 已优先 arm G6，**不能说它总漏透明**；但 :575 允许缺失降级，:559、:581 用早晚 linear_hdr 均值判断收敛，无法检验后合透明；:577 从 depth_linear 取尺寸，而 ECP :2171 按内部 depth 尺寸生成。:275 仅核 EEVEE 与 Cycles 数组长度。若实际 HDR 为输出网格、depth 为内部网格且未统一，存在错位风险，不能据此判定每个 case 都错。integrated-audit/capture-integrated.mjs:500、:512、:570 也必须校验实际源。

新增阶段契约：physical_composite（含全部传输与透明、显示增强之前）、temporal_input、temporal_output、present_input、display。用于物理账的镜头效果与 RCAS 必须独立分支或同帧前置 tap；用真值相同物理域而非关闭生产效果冒充最终呈现。缺通道、错尺寸、错 exposure epoch、错 ownerFrame 一律 INVALID。内部深度通过显式投影重建掩膜，禁止按线性索引截取。

## 9. 方向、遮挡与事件的交界

### 9.1 粗糙度：真正的生产边界比 0.35 更早

`engine/src/render/RendererConfig.ts:272` 和 `engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts:38` 默认 maxRoughness=0.35、roughnessFadeEnd=0.4。
`RendererCore.ts:5914` → `engine/src/render/gi/GlobalIlluminationSettings.ts:104` 在 GI 满足条件时再取 GI cap；0 表示不额外限。
SSR settings :123 返回 min(maxRoughness, roughnessFadeEnd)²。只改 maxRoughness 到 0.55 不会得到 0.55。

`engine/src/render/reflections/SssrAbi.ts:295` → `engine/src/shaders/opaque_deferred_lighting.ts:4450`、:4473：

~~~text
α = r²； A = 0.35² = 0.1225
w_route = 1 − smoothstep(0.45 A, A, α)
实际权重另受 strength、命中置信和各瓣有效性约束。
~~~

| 感知粗糙度 r | 路由权重（strength=1） | 正视 GGX 反射方向中位偏转近似 |
|---:|---:|---:|
| 0.235 | ≈1.000 | 6.32° |
| 0.25 | 0.967 | 7.15° |
| 0.30 | 0.474 | 10.29° |
| 0.32 | 0.214 | 11.69° |
| 0.35 | 0 | 13.97° |
| 0.40 | 0 | 18.18° |
| 0.50 | 0 | 28.07° |
| 0.60 | 0 | 39.60° |

实际交接从 0.35√0.45≈0.2348 开始；0.35–0.40 不是默认淡出区。`sssr_intersect.ts:304`、:348–366 是按瓣判定，粗糙基底上的光滑清漆仍可被追踪，不可按整物体一刀切。

**推翻指定分支的归因**：`engine/src/render/surface/NativeSurface.ts:1641` 的 bit6 仅在 revert.comp-single-spec 打开时置位。
`opaque_deferred_lighting.ts:4118` 默认 single_spec=true，:4180–4207 的局部高光混漫反射再混环境是另一分支。当前生产实际是：

- :2743–2757 从 half-resolution 代表像素读取基底和清漆较窄的有效瓣，形成主方向与 SH 估计。
- :2765–2785 当有效粗糙度小于 0.86 时尝试 oct cone；8×8 且有效时，至 0.62 之前 oct 权重为 1，0.62–0.86 逐渐交给 SH。天空分量由可见份额乘环境采样，不能说全程只有 SH 或全程没有环境。
- :4128–4158 有效且稳定的各向同性 GI 取 half_gi.spec_sky；冷启动、无效、各向异性和无 GI 是不同路径。:4132 的五点各向异性仍另混环境。
- :4450–4486 再按追踪置信度、基底与清漆权重合成。不能把 0.35 以上写成完全无反射。

**误差有多大**：正视、各向同性 GGX，按投影 NDF 抽半向量有 F(θh)=tan²θh/(α²+tan²θh)，所以 θ50≈2 atan(α)。这是角域尺度，不是 Fresnel/G/地平线截断后的精确能量百分位。8×8 半球平均格面积 2π/64≈0.098 sr，等面积圆半角约 10.1°，实际 oct 格非等面积；r=0.35 的中位反射锥约覆盖 1.9 个平均格，r=0.50 约 7.5 个。再叠加约 16 px 探针间距、半分辨代表、遮挡视差及跨面插值，门框、细灯条、金属接触和屏外高亮不可仅靠粗糙度证明准确。

反例：同一角格中占比 f 的灯条，若本应被近场墙完全遮挡而探针看见，则误差可达该亮源在该瓣的全部贡献；若近似为格内均值，窄峰点值可损失 1−f。恒定环境则角域误差可近零。这不是实际像素 JOD。**不存在从 r、格点或单个 HDR 差异换算整场 JOD/FLIP 的可靠公式。** 当前没有同 HEAD 同图像、同光学模型、仅改粗糙路由的配对样本，不报虚构分数。

**目标**：先验按基底/清漆独立计算方向足迹、探针立体角、深度跨度、法线方差、材料/命中世代与光源角宽。宽瓣均匀区复用方向场；镜面和遮挡不确定区追踪；中间区做有已知 PDF 的随机残差校正。先前建议的固定全域放宽不采纳。详见 §9.3。

### 9.2 RectAreaLight 不是整灯消失，但各消费者并不等价

`engine/src/shaders/ambient_fill.ts:41` 的 auto 只折叠不投影、无有限截断、短边至少 16 m 且面积至少 400 m² 的大矩形；显式 ambientFill 则在这些检查之前返回。前四个有辐射的 fill 占独立 uniform，超出容量的后续灯重新走直接灯表。
`engine/src/gpu/LightDatabase.ts:728` 先按 Φ/(π·面数·面积) 转为辐射度，:973–990 写入位置、方向、尺寸、辐射度与双面标志后 continue，不进入 :993 的 rectAreaTable，:1018–1022 发布独立缓冲。

| 消费路径 | 源码结论 |
|---|---|
| 主表面与单独透明 | `engine/src/shaders/ambient_fill.ts:307`、:371–394 有专用漫射形状因子、镜面/清漆近似；opaque_deferred_lighting.ts:2822 与 native/native_transparency.ts 中有 fill 路径。不是任意常亮环境光，但 uniform 不保留 distance 和逐灯阴影语义 |
| GI | `engine/src/render/gi/GiLightGrid.ts:486` 从 lights.source.elements 重新读灯，不靠 activeRectAreaIds；:494、:555、:597–615 保留原始强度、range 和尺寸。gi_surface_cache_cwbvh8.ts:290、:699 使用面数、距离窗和余弦；面积采样的面积 PDF 可抵消辐射度中的面积项，不能只看少了一个除面积就判错 |
| 反射 | 完整 `engine/src/shaders/sssr/refl_hit_light.ts:1228` 读 GI light grid；:1266、:1324 条件下使用 rect MIS，:814 转 radiance。**不是所有反射都漏 fill**。但 :1410–1418 按未遮挡太阳峰值 1.5% 或 5e−4 清局部候选，太阳随后被挡时，局部灯可能本为唯一光源；尾批则根本不等价 |
| 雾 | `engine/src/render/environment/FogView.ts:637` 数 publication.ids；`engine/src/shaders/atmosphere/volumetric_fog.ts:649`、:1083 从灯数据库取矩形。没进入该表的 fill 缺同一直接雾注入路径。SHaRC/天空耦合不等于这盏灯的直接散射积分 |

**修正**：auto 本来无有限距离，故“不存 distance”不是 auto 的直接错误。显式有限 range 或带阴影却强制 fill、第五盏跨路由、GI/反射与雾的 visibility 不同才是关键风险。禁止用全屏整体照度相近证明所有路径等价。用关闭其他光源、保留一个大矩形，依次改变角色、range、遮挡、第 4/5 盏顺序，分别验主像、镜像、间接与雾；显示两者输入量 Φ 和 L，不把间接回填算作直接照明。

- **统一光源注册。** 导入时保留灯的原始类型和单位，唯一函数计算 Φ、面积、发光面数、单/双面、range、IES、投影、源几何与方向。fill 只允许在等价范围内作为积分加速器，而非剥离其身份；雾可按物理体积参与标记选择。显式有限 cutoff 或 castShadow 不满足快速路径就改走完整模型。场景发光面与解析灯若表达同一实体须去重或用有共同测度的 MIS。
- **太阳分工。** VSM 为光空间高复用深度证据，保守全亮/全暗才直接返回，其余进入可见性队列。VsmSettings.ts:83、VsmGeneration.ts:109 的 0.002 rad 滞回在 20 m 约对应 4 cm 一阶横向不确定性；RendererCore.ts:6055 与 FrameProgramLowering.ts:2231 区分缓存和真实方向。以真实方向求光照，扩大缓存不确定区而不是锁太阳。透明、WPO、移动扫掠、太阳盘半影、clipmap 边与未更新页必须纳入。动态四采样按不确定像素统计，不令所有 tile 固定四倍。
- **局部灯抽样。** `engine/src/shaders/lighting/megalights_v2.ts:1798`、:1828 的 128 容量不可按到达次序静默截断；:2006、:2071、:2088、:3205 的 4096 逆概率帽使 p=1/8192 的贡献期望减半（若无补偿）。按块算 proposal 质量，先按块质量选块、再选灯，跨层真实 PDF 相乘；长尾设独立非零支持，固定精度不足时用 f32 或指数缩放。历史只作 proposal，不代替当前遮挡。先验用确定性全灯积分校准。局部 VSM、解析直算、随机光的最终贡献互斥或有严格 MIS。

### 9.3 间接光：同一物理积分，不强行合并高低频表示

**关键选择**：VSM、屏幕命中、CWBVH 是可见性/交点信息；Radiance cache、Oct、SH 是入射辐射近似。命中不证明可直接复用颜色，SH 也不能证明没有遮挡。分开判断两种置信。PrevLit 在 `FrameProgramLowering.ts:2796` 取自 nativeHdr，在焦散、后透明、雾和实体玻璃之前；`sssr_intersect.ts:1176` 从上一帧采样。只有同几何、同光学积分域、角度和光源变化均满足误差约束时才复用，不能把上一帧相机方向的金属高光当成任意反射方向的当前辐射度。

**拟议残差估计器**。每瓣以同一空间点和方向域定义 F(ω)=Li·BSDF·cos，G 是冻结的可积代理；q 是含所有混合分量的真实方向 PDF，p 是在取得当前目标样本之前决定的抽查概率。可用 SH 的解析积分、离散分区的准确积分或按同一组方向构成的有限样本目标。

~~~text
连续形式：I_hat = integral(G) + B/p · (F(ω) − G(ω)) / q(ω)， B ~ Bernoulli(p)
离散形式：I_hat = Σ wj Gj + Σ Bj/pj · wj (Fj − Gj)
条件：对冻结状态有 E[B|ω,state]=p；可能有残差处 p>0、q>0；权重与测度一致。
~~~

离散式仅对给定求积集合无偏，方向离散本身仍要向连续真值检验。不能把未经积分的一次环境 lookup 当 integral(G)，也不能把有偏的命中点 F、未驻留页或被截的负残差“校正”成无偏。残差允许负数，在线性带符号中间量存储，不能直接塞入只表非负的 RGB9E5；最终物理输出仍应非负，不能靠最终 clamp 掩盖系统偏差。若负尾与方差成本过大，优先使用完整重要性采样或流式分层求积，不强推该估计器。

**预算分配**：按同一输出足迹的预测标准差 σ、独立历史误差和每次查询成本 c，用固定总工作下的 p ∝ σ/√c 作为初值；约束高风险最小支持、探索概率和每个事件的首帧有效样本。σ 必须来自独立先验/上一代加盲抽，不按本次亮度决定留弃。对称残差单独记账。若执行固定大小不放回样本，必须使用真实 inclusion probability，不能直接用 Bernoulli 的公式套已截断的队列。

**生产路由**：

1. 粗糙度连续，优先用窄瓣、投影足迹小、近场几何高梯度或光源角宽小的区域校正；掠射、各向异性和清漆分别计算。0.235/0.35/0.62/0.86 是现状对照和扫描点，不是新架构硬阈值。
2. 平滑几何与稳定宽瓣可用 Oct/SH 代理，方向场须绑定空间单元、接收者 ID、可见锥与光源世代。不把纯漫射替代粗糙镜面，不给天空重复乘遮挡。局部/环境和 diffuse/spec 的单独账同步保存。
3. 显式 miss 才能采天，domain exit、budget、页缺失单独续算。当前 `gi_surface_cache_cwbvh8.ts:1202` 除 validRays，`gi_screen_probe.ts:3851` 以有效均值补角度，只有有效性与亮度无关等条件才可靠。两等权方向 0 和 10，仅暗方向有效估 0，仅亮方向有效估 10，目标 5。白炉必须保留，但增加受控缺失方向的黑窗/亮窗互换。

### 9.4 统一事件、时域与介质

当前 `GiDynamicClassifier.ts:886` 对已经动态的物体按单步质心 4 cm、包围盒范围 8 cm 判断宏观运动。同 AABB 内旋转、慢挡板可能没有设置 macro。不能因此声称所有运动都丢了，独立灯、mask、weather 等还有其他路径。GiRenderer.ts:943 检查事件；GiSurfaceCache.ts:1307、:1343 与 :1615、:1722 存在外四步和内四/八步，极稳条件下更新机会可间隔 16/32 个真实帧，非每像素固定延迟。改用实际时间戳、扫掠占用和接收者依赖版本，禁止把缓存 step 当 frame。

`gi_screen_probe.ts:235` 在 1.1M 内部像素切换 div2/4，GiScreenProbes.ts:967 的两份 SH0/SH1/meta 共 80 B/格。720p 对应 230400 格=17.58 MiB，原生 1080p 对应 129600 格=9.89 MiB。不是全部 GI 变慢，但 grid 增 77.8%。按输出误差和边界 tile 选格，细网格只存高梯度残差；维持跨分辨率单调工作量或提供可解释的必要增量。不能恢复低精度旧档只为达到 30%。

- **直接光**：当前帧真实阴影与传播，历史仅对随机残差降噪；灯开关和闪电在受影响区域立即切断旧代。光照不因相机静止而冻结。
- **GI**：逐级记录有效立体角、样本寿命、未解决比例与源项。改变灯/表面/几何/天气时对依赖区域本帧注入与重求，低频剩余误差按真实时间收敛。零帧响应不等于任意高反照密室瞬间达到无限弹稳态，二者分测。
- **镜面**：`sssr_temporal.ts:779` 已有虚像信号，`NativeTaaRuntime.ts:933` 最终却混合物体与虚像速度。仅当两运动差异在像素滤波足迹内或单瓣占优才可近似为一个坐标；其余按稀疏光学残差分别重投影后合成。玻璃要区分前表面、透射目标与反射目标，遮挡身份不一致立即作废。
- **能量与重建**：NativeTaaRuntime.ts:246、:1579 的 k=1 对中性 1 和 9 各半混合得到 3 而非 5；这是局部数学反例，不是全帧暗 40%。:1565 在 guard 完全生效、sample_w=1 时 α≤0.004，对应持续命中时约 173 帧或更长的半衰期。sssr_temporal.ts:765 新暴露还会单侧压峰。以线性均值作能源，感知域负责拒绝不属于该表面的样本、重建细节与显示，保留前后残差图。按可见面和源项分开核算；错误历史不能伪装成信号稳定。
- **介质**：每段使用 Lout=T·Lin+S，串联 (T1T2, S1+T1S2)，按相机至远端顺序。相同共享段合并各 lobe 后只加一次 S，防止每瓣分别生成一次空气散射。主视图与反射的雾段不共享错误路径；preFog 和 postFog 明确标记。玻璃多界面按介质内外 IOR、Fresnel/TIR、Beer–Lambert，薄板解析优化以几何平行度、投影偏移、光学厚度验证，不能靠 5 cm 阈值决定材质定律。
- **天空/天气/植被**：共享太阳光谱近似、云透射、WPO 当前与上次时间、湿度/积雪 closure epoch。FogView.ts:32 三份 RGBA16F 体积为 13.5/21.09/31.64 MiB（不同现有网格）；CloudView.ts:814、:934 stride=4 失效时 raymarch 栅格可放大约 16 倍。将失效与 GI、VSM、上传的同帧交集列为 P2 样本；保留必要全重置，优先取消无关预取与重复注入。不得把新事件挪到下一帧粉饰峰值。

### 9.5 GI 屏幕追踪复核（R5）：可以证明控制流，不能由总数判主因

**裁定：候选原因成立，主因未证实。** P4 的分母是棋盘后实际分派的约 14400 条，约 14000.4 进世界队列，而不是把 28800 当分母。97.2% 是屏幕最终未接受比例，不等于 97.2% 几何错误、CWBVH 未命中或可以安全跳过的工作。

| 符号与行（engine/src/shaders/gi/） | 实际语义 | 要单独计的量 |
|---|---|---|
| gi_screen_trace.ts:122–152、:168–170 | 靠近相机时先裁 near，投影无效、屏外、Reverse-Z 越界、到段尾均可能离开；原因 1 还混入预算耗尽 | near、invalidProjection、offscreen、end、budget 分桶及方向、迭代分布 |
| :163–167、:180–195 | direction.z>0 表示朝相机；24/12 是 Hi-Z 层级迭代上限，不是可走的像素或米。方向朝相机仍能跨 clear cells；只有无法跳过、落到 mip0 的候选才进入 :195–199 的 reason=3 | towardCandidate 与 towardRejected 分开，禁止把全部向相机射线等同于拒绝 |
| :201–224 | 非朝相机、有效深度且至少一轴离原点≥2 px 时才做厚度判定。tight 为 max(0.04,0.015·linSurf)，否则 max(0.15,0.04·linSurf)。超出不继续搜索。两像素自交区若有合法前进量会 continue；reason=2 还包含不满足进入条件/自交区不能前进 | thicknessFar、noSurface、selfGuardStop 和已合法跳过的 selfAdvance，最后一项不计作终态 |
| gi_screen_probe.ts:1685–1703、:1719–1733、:1757 | cwbvh8Active 打开 tight；初始 hit=真也可能被 dot≥−0.05 或动态 mask 拒绝。随后沿用 hit.missReason，故世界队列可能携带 0 而非 1/2/3 | 记录 rawHit、accepted、rejectFacing、rejectDynamic；每条只取首个最终拒绝原因，0 不再兼任最终 miss |
| trace:229–239 → probe:1741–1759、:827–863、:1794–1805 | t_last_clear 给出的安全起点只在适用路径利用；当前 CWBVH 从原表面加法线偏置重启，不能把已走距离自动算成世界查询节省。两种 compact 实现和队列正反端都要覆盖 | issued = invalidLane + accepted + world；world = 独占拒绝桶之和；另列 world 调用和续查、最终可用颜色 |

**不能把 break 全改为 continue**：单层前景深度无法证明后方为空。擦过薄栏杆可能是真实遮挡，也可能是沿像素锥体看到错误前景。只在有可信空区间/同侧证明时以 tNext>t+ε 跨过，保留最早未决点；无证明交给世界路径。向相机拒绝防止接受背面，不能通过放松阈值刷命中。用同一 rayId 的独立最近命中重放，统计可挽救真命中、假阳性穿墙、错误距离及误删世界查询。先分别做额外步数、厚度续步、向相机续步，不能联改。若只增加 hitRate 而 241+372+345 与命令总时无净胜，或潮湿亮边、门后灯、薄前景/小孔出现串色，保留原策略。

## 10. FogView 完整反证与目标分解（R6）

FP 指 FrameProgramLowering.ts，RC 指 RendererCore.ts，VF 指 shaders/atmosphere/volumetric_fog.ts。以下为历史现场测量，不是本次文档施工新跑实机。

### 10.1 单变量 ABBA（实机样本）

与 §1 同一开发环境。range-weather-glass 固定 fog-crepuscular-indoor / froxel-shafts，暂停外部动画，每步 1/60 s，DPR1，1280×720→1920×1080，localLighting=true；启动后 frame 149 再开始，四腿都为 317 完成、0 失败、无排队。只改 scene.volumetrics.configureHeight 的 froxelQuality。每腿热身 10、采 16，逐步 GPU 完成后推进；时钟 1935/6000 MHz、32 ns、未量化，无报告错误。下表为每腿帧均值，工作集为 FogView 纹理，不含共享资源。

| 腿 | 网格 | 346 注入 | 347 积分 | 两项之和 | command | MiB |
|---|---|---:|---:|---:|---:|---:|
| A1 | 160×90×64 | 18.1555 | 0.1189 | 18.2744 | 30.0235 | 21.09375 |
| B1 | 128×72×64 | 11.3075 | 0.0887 | 11.3963 | 22.9693 | 13.50000 |
| B2 | 同 B1 | 11.2908 | 0.0878 | 11.3786 | 23.1494 | 13.50000 |
| A2 | 恢复 A1 | 18.3157 | 0.1194 | 18.4351 | 30.0432 | 21.09375 |

两腿均值：注入 18.2356→11.2992，积分 0.1192→0.0883，合计 **−6.9673 ms**，整帧 **30.0333→23.0594，−6.9740 ms**，少 **7.59375 MiB**。XY 采样各降 20%，Froxel 数降 36%，Inject 成本降 38.0%。证明工作规模重要，但未分离 SDF、散射、列表与哈希的独立占比；缩网格会改变光柱、门框和局部灯斑的带宽，未执行质量门，不批准据此降档。仅一个冻结视点，不能外推到动态云和中庭。

### 10.2 源码工作量与额外发现

`render/environment/FogView.ts:32` 规定 3 张 rgba16float；:765 非 Froxel 早退。:777–780 满足 14 个 storage 和资源条件后选 GI coupling，否则可能走 Core8 或 shared shadow。FP:1874–1902 先按资源能否提供 coupling 决定是否构造 Core8 callback，FogView 才按设备 limits 决定能否用 coupling；若资源有而 limits 不足，需查两路都未选的能力空洞，不能默认所有 Core8 都等价。:926 是 4³，:942 积分是 8²。

1. VF:862、:986–1010 已有 HZB brick 早退，但 :1012 的 skip_wg_probes=false。剩余 workgroup 的 0–23 lane 在 sky/ms/moon 条件成立时各打一条 20 m 环境射线，24–31 lane 最高各一次 6 步首灯 SDF。balanced 共 40×23×16=14720 组，最多 **353280** 条环境射线，不是 921600×24。另一实验网格 32×18×16=9216 组、221184 条。上限比 0.626，观察注入比 0.620；这只是相关性，不能由 2 个点证明是 ray-bound。
2. VF:523 最多 14 步，达壁后 :503 最多 7+5 个位置，并可能加 4 次 SDF 求法线；:427 每次最多 3 个 LOD、:391 各最多 8 探。极端一次命中能触及 288 个 key 探位，通常有早退。不能拿最坏 288 次乘全帧当真实流量。:350 无有效距离返回 1000，:528 视为天空；:540 预算耗尽可按走过 65% 当天空，未知/域外应与证实逃逸分开。
3. 更细粒度的深度 early-out 在 :1104，真实系数计算和 total_weight 判断在 :1206–1232，均在粗探针之后。:1276 每个活跃 froxel 又循环 24 方向做 HG，上限约 2212 万次，并以有效墙面平均补剩余角域。:1455–1466 对当前候选向前扫描去重，最坏 n(n−1)/2，非首灯高贡献还走 :712 的 4 步遮挡。:707 的硬亮度阈值不提供视域误差界。
4. **测量陷阱**：`revert.m5-froxel-gi-off` 在 FogView.ts:669 只设 uniform bit；VF:1019、:1276 没按该位关闭 24 方向计算。不能用这个开关的 ABBA 表示“全部 GI 注入成本”。需单独重放冻结输入，删除调用树和依赖同时对照。
5. **解析雾也可能间接占用资源**：FP:1785 needWorldSdf 看 fog.enabled 而非 froxelEnabled，GiRenderer.ts:882、:973 可能要求 compose；不代表每帧都实际写页。FogView.ts:627 只在开启时 ensure，:717–719 只报 activeSet；:949 commit 不自动回收仍挂的 volumeSet，RC:7466–7469 整个 fog 关闭才 release。Froxel→解析高雾切换存在保留和重新启用旧历史风险。以实际 owner bytes、epoch 和照明消费者为准，不能看 fog.bytes=0 就过零税。

### 10.3 目标：分离系数、低频入射和高频可见性

**保留 347**。想让 balanced 的 346+347≤1.0，346 只有 0.8808 ms，需约 **20.7×**；若 shared shadow、空间索引和新增结构另花 0.2 ms，则注入只剩 0.681 ms。按该场景冻结其他成本，雾做成 1 ms 后 command 约 12.68 ms，离 14 ms 有空间，离 10 ms 还差约 2.68。不能据此说中庭也会达到相同值。

- F0 能力选择：无局部体积、无影、无空间变化主光源且可证明积分等价的均匀高度雾走解析段，保留 Lout=T·Lin+S 及真实环境；光深 0.024 的 1−T≈2.37%，亮背景、强前向光仍可能显著，不能按光深全关。保留彩色消光；仅在标量光学模型已验证时允许标量 T。
- F1 按 brick 的密度支撑、灯体相交、视深上界先标记空介质和完全遮挡；不能因系数小就删亮光源。复用当前场景空间照明单元的低阶入射和天空可见性，不再每帧每砖做可变长 24 条 SHaRC 搜索。以 20×12×8、32 B/节点双缓冲为例仅 0.117 MiB；若仍每节点 24 条，46080 条×18.21 ns 已 0.839 ms，还没 hash，故**不能只是把原算法搬到粗网格**。首选从已存在的有几何依赖的 GI/sky 源按 dirty cell 投影；提取、失效、错误边界需单独计时。
- F2 太阳盘与主局部光的高频可见性按真实深度分区，从 SHV/VSM/接收者区间复用，光柱、窗洞、近灯和分界两侧保留网格与不确定区短射线。合并每簇唯一灯-ID 列表，不让每 froxel 自己做二次去重。低频项用 HG 的低阶球谐系数 g^l；g=0.68 时 l=3 仍约 0.314，故太阳盘和强光源必须在低阶代理之外直接求，不能简单截 SH 后声称误差小。
- F3 统一有序 segment (T,S)，前后组合 (T₁T₂,S₁+T₁S₂)。任意光路只对共同空气段加一次 S，不复制入射；玻璃与表面共用同一介质产品，光路不同需单独段。闪电、灯灭、强遮挡更新在当前帧响应，冻结低频旧值不可遮盖变化。
- **1 ms 的失败预算**：先给 347 0.12、源场更新 0.15、系数/列表/直接注入 0.48、边界精修 0.25 ms；包含所有新增前置差额。0.25 ms 在旧 SDF 单价下仅约 13.7k 条、按现场发散通用查询约 16.7k 条，含重照更少。若基底连无边界都>0.75 ms，或高误差边界常超容量，1 ms 方案即失败，报告实际分布，不主动变糊。

复现环境：`tools/diagnostics/browser/session.mjs:15` 的 openSession({viewport:[1920,1080]}) 与 `tools/ecp/gpu-lock.mjs` 的 acquireGpuLock。
雾用同一 session 打开 /modules/range-weather-glass/index.html?ecp=1&view=fog-crepuscular-indoor&preset=froxel-shafts&renderScale=0.67&paused=1。在 ready 后 weatherGlassLab.frames(1,1/60)，每次 await renderer.device.queue.onSubmittedWorkDone() 推进，至少 122 帧至 compiled。四腿依次 balanced/performance/performance/balanced，改 scene.volumetrics.configureHeight({froxelQuality})。每腿先异步启动 bridge.invoke('perf','capture',{frames:16,warmup:10,includeDocument:true,timeoutMs:15000})，并行的是宿主等待而非第二个 GPU 任务；当前页面逐帧推进至返回，最多 70 步。确认 preset、view、灯光、尺寸、计数、0 GPU errors 和 346/347 各 16 个有效样本。该模式不测实时输入延迟。
收据（临时，可能清理）：`%TEMP%/eengine-pareto-fog-1797876312398.json`。18.21 ns 来自 Sponza 8192 条、tMax=8.05 m 的 fine-only 实验（gi-world-stats-gpu.mjs:33、:277、:289、:351），不是雾核真实单价。

## 11. 常驻、资产和编译的边界条件

### 11.1 查询页、规模与 DPI

`GiSceneQuery.ts:435`、:605 要 36+4+12=52 B/独立三角形。Core8 arena 再复制原序号与平滑法线 16 B/tri，合计可到 68 B/tri（不含树、TLAS、源页、目录、对齐）。100 万三角形约 49.59 MiB，若 Core8 同驻留约 64.85 MiB。单个变换让 GiSceneLease.ts:192→GiSceneQuery.ts:762、:918 置 dirty，且存在 Core8 消费时可能整表复制。100 万静态三角的 16 MB 复制，读写 32 MB 的流量时间按实测带宽折算，不能假装每个消费者每帧都复制。

| 方案 | 解析成本与风险 | 裁定 |
|---|---|---|
| 同一遍历循环区分 decoded/compact，内联全部 VG、VT、法线 | 两套地址、格式及变换在高活跃变量区重叠；乱序叶子使同一 warp 走两分支；接口和编译树膨胀 | 不选为默认 |
| 每个产品永久转为完整缓存 | 局部访问简单，但 500 万三角仅这两份可达 324 MiB，重建峰值另计 | 仅作小场景对照 |
| 离线统一位置微页 + 构建期物化热页 + 冷叶 continuation | 按页面和查询类型聚合，命中后才取法线、UV、完整材质，控制光追核寄存器 | 首选，先做微基准 |

设计上统一 BVH 叶记录，热叶直接访问标准位置；冷叶先用相同的短格式，确需不同解码时生成紧凑续算记录，批量解码后在独立相交核执行，保留已有 bestT 和待处理区间。不能遇到冷叶就报 miss，更不能漏掉更近的热叶。若 10 万冷续算、32 B/条读写一次，为 6.4 MB，按实测带宽定成本，另计排序、同步、页载入和恢复；高冷率下需比较直接统一量化格式。优先离线让所有后端读取同一份可求交几何。量化必须保守包围，交界共享顶点、水密性、极薄三角与原生解码一致性单独过门；不接受改变射线几何换速度。

**编译增量没有固定百分比**：若新增可达解码树 D、复制到 n 个静态调用点，则静态展开上限模型增量 nD；如 D=6k、n=2，相对当前约 31.4k 的反射 trace 是 +38%。循环迭代并非静态调用点。构建期解耦可移除热核的该部分，但要增加一个独立 PSO 和队列成本。先比较同一命中集再比吞吐。

`RendererCore.ts:3380`、:3409、:4077 默认受 DPR 影响，比例小于 1 时以 16 像素对齐。反射选择函数 `ScreenSpaceReflectionsSettings.ts:55` 的四个尺寸参数未参与预算计算；未指定 maxBytes 时以 384 MiB 判断 low→full。不能把该默认行为当作已识别显卡容量。

本轮按 `NativeSurface.ts:514` 的 16 B/内部像素、`SssrAbi.ts:470`、:509、:577 的真实全速工作图公式、`NativeTaaRuntime.ts:3708`、:3847、:3895、:3950 的 23 B/输出像素 + 约 5 B/内部像素重新列账。反射按 2×2 主瓣、当前副瓣上限和 scratch 计，不含调试、跨代及外部分配。

| CSS 1920×1080，DPR/比例 | 内部 | MRT | 反射 | 时域 | 三项 MiB | 主瓣格点 / 总队列容量 |
|---|---|---:|---:|---:|---:|---:|
| 1 / 0.67 | 1280×720 | 14.06 | 15.43 | 49.88 | 79.37 | 230400 / 288000 |
| 1 / 1 | 1920×1080 | 31.64 | 31.99 | 55.37 | 119.00 | 518400 / 583936 |
| 2 / 0.67 | 2576×1440 | 56.60 | 55.96 | 199.62 | 312.18 | 927360 / 992896 |
| 2 / 1 | 3840×2160 | 126.56 | 123.12 | 221.48 | 471.17 | 2073600 / 2139136 |

23 B 来自两张 RGBA16F、两张 RG8、半宽高 12 B 快照。5 B 来自半宽高双 RGBA8 和 R16F、四分之一宽高双 RGBA32U；奇数按实际向上取整。表内没有深度、HZB、扩展 Slab、GI、阴影、透明、临时与旧代。只看这三项就知道 4K 不能直接套 1080p 预算。

| 负载 | 首要结构 | 不能省掉的内容 | 溢出处理 |
|---|---|---|---|
| Bistro | 将几何 query、遮挡、VT 根页按空间 cell 组织；离线聚同源 Range，优先实际可见集合 | 镜面屏外命中、门窗薄面、餐具高光、室内外转换 | 将材质/查询临时命中分批，持有跨页接缝所需依赖；只淘汰可再生且未引用的页 |
| 2.07M 高密植被 | 共享 species BLAS、分区 TLAS、局部 ordinal + 全局实例映射、风场 epoch；远景冠层离线有方向透射 | 细枝孔洞、局部光阴影、风场和光照响应，不能因 camera culling 移除屏外 caster | 分区遍历保留最近 t 和未解决状态；超量分区继续处理而不是只取前 N 棵 |
| 复杂建筑/玻璃 | 固定建筑拓扑和遮挡预取，反射与透射 footprint 并入 VT 和几何请求，玻璃交界独立状态 | 多界面、灯带、反射中移动体、近场遮挡与雾段 | 光学队列按 tile 分波，必要时保留同帧 continuation；禁止尾批假光 |

当前 `GiSceneQuery.ts:430` 对 leafCount 限制 65,536；`GiWorldSdf.ts:727` 对超限有拒绝 compose 和清空保护，不是自动支持任意全景 TLAS。2,070,000 若全部进入同一查询域，至少需要 32 个 65,536 级分区或新的层次；真实活跃实例集由空间与光传输决定，不能假定全都进入。按 32 B 紧凑实例记录仅约 63.2 MiB，但不是完整 TLAS。Core8 当前按 44 个 word 的源记录和 32 个 word 的变换读取（solid_glass_refraction.ts:1827、:1833），若全场复制一次就是约 600 MiB，不能用 32 B 的目标记录假装当前可行。分区复用和变换压缩必须验证 WPO 与逆矩阵精度。

`engine/src/gpu/GpuVramGovernor.ts:119` 当前按 totalBytes 事后触发；`RendererCore.ts:5474` 先处理增长与维护，:5487 对多 residency 重复发相同 maxBytes，:4463 缩 64→32 MiB atlas 时可能短时并存 96 MiB。保留 ResourceAccounting.ts:137 对 retired 的计入，避免把待回收页当可用。FrameCoordinator.ts:159 有 transient 独占统计，不能替代整体 admission。

~~~text
reserve(request, epoch) → grant(bytes, serial, lifetime) | split(plan) | wait(noncritical)
peak = 已创建且尚未销毁的唯一 backing + 未兑现的预留 + 本事务新增且未预留部分
publish(newEpoch) 仅在依赖就绪后；retire(oldEpoch) 在最后一次引用完成后释放。
~~~

1. 优先级：真实可见及必要遮挡/反射集 → 本帧新暴露 → 运动预测窗口 → 推测缓存。P4 禁用态不创建效果独有常驻资源或专用 PSO 工作；共享开销按最后消费者消失后的差额核算。关闭瞬间仍在途的资源要单列，fence 后必须归零。
2. 每个 owner 只提交净缺口与可退页。全局选择一次、跨 owner 扣减、按实际回收字节才释放 token。收缩前先为瞬时替换预留，否则按页迁移；诊断捕获的单独内存不挤进生产预算伪装达标。
3. 必需几何与材质集不得靠同步读回控制本帧。命令中预编码受限批次、GPU indirect counts，当前可执行的完整驻留 cut 提供基线。新代未就绪保持旧代一致；**不得把旧几何当作已经响应动态事件**。变换、灯光和材质版本先即时更新；未知空间不伪造漏光/黑色/天空。首个完整帧前允许明确 bootstrap，漫游中出现关键未解决项则本次失败，回到包布局和预取修复。
4. 以真实 Range 映射算启动下界：最长依赖链 ≥ 各串联 RTT、必要字节/吞吐、解压、转换、上传与 PSO 服务时间之和；独立链按 max 并考虑共享 CPU/带宽资源，不能全加也不能全取 max。假定 32 MiB 必取、100 Mbit/s，单传输就约 2.68 s；256 KiB 的页若逐个串行另付 128 个 RTT。优先段合并、独立根块、不可变缓存，不把网络算进纯 PSO 或完全忽略。
5. 绝不保证任意冷缓存瞬移在异常网络下都能同帧拿到未下载信息。必跑场景规定最低网络、缓存状态、移动和切换包络，切镜候选预取并验第一可见帧；未预告瞬移也要单列延迟与失效，不许通过冻结帧计数、剔除超时或预录专用答案过关。若离线证明集确实超出设备，继续优化表示而非把设备排除。

### 11.2 提交与上传

`engine/src/framegraph/GPUCommandContext.ts:496`、:511 有批量提交和 fence。审计按事务分类，不能用搜索到的 submit 数量推断每帧提交次数。

| 调用 | 分类和处置 |
|---|---|
| `engine/src/procedural/ProceduralMaterialBaker.ts:704`、:833 | 独立烘焙事务合理；hello-standard 的 main.ts:38 → scene.ts:169 → procedural-assets.ts:1061 在 setup 真实执行，还存在 :1022 的异步读回。算启动成本，不自动归为稳态帧税 |
| `engine/src/render/temporal/GpuRadiometryPass.ts:519`、:534 | readDiagnostics 独立 copy/submit/map，非曝光积分本身。RendererCore.ts:3208、EcpAuditReadback.ts:1428、:2510、examples/shared/panel-runtime.ts:531 能触发。审计或面板轮询时确实竞争同队列；性能通道平时禁止，必要时挂帧尾异步 ring |
| `engine/src/render/foliage/OctahedralImpostorBaker.ts:1139`、:1895 | 主动单次 bake、工具 readback，允许显式独立任务，但 RendererCore.ts:7600 暴露给运行时，不是构建系统专属 |
| 同文件 :1217、:1530、:1815、:1821 | uploadPrebaked 并非纯离线。未压缩路径共享 encoder；BC7 路径每层一次提交复用 staging。examples/integrated/procedural-frontier/main.ts:2534 调用。不能简单合并所有命令后重复写一个 staging，否则会破坏顺序 |
| `OctahedralImpostorAtlas.ts:380`、:467、:614–665 | canopy 有 encoder 就不私交，两个 Baker 路径已传；无 encoder 可立即交。growArrays 自建 encoder 复制旧层并 submit，fence 只覆盖已提交的旧引用，不保护正在录制的引用。运行中扩容需纳入帧事务，不等于每帧都在扩容 |

目标：离线批、启动上传、可见帧、诊断读回各有明确 owner；帧内只有 coordinator submit，流送以 staging slice、copy pass、发布代、最后使用 fence 接入。没有异步计算队列，不能把后台 Promise 当 GPU 并行。独立诊断发生的帧保留标记和总耗时，不偷偷从长尾中丢掉；无探针基准另外跑。

### 11.3 覆盖与页解码

1. `engine/tools/offline-mask-coverage.mjs:168` 已有 N=3 baker，:173–199 对 UV affine、寻址、阈值取样。全库按符号查找只见该定义，未见标准生产 cooker 直接调用它。不能声称“所有 OEG 都没有 OMM”，也不能凭函数存在就算接通。
2. `engine/tools/compile-asset-release.mjs:235` 只在 packMeta 已提供时写 sw-omm-n3 旁载；offline-release-verifier.mjs:302 对可选项验 blob；`engine/src/loaders/loadAssetRelease.ts:494` 读可选数据，load_gltf.ts:131 有另一路生成，ScenePublication.ts:1832 优先 primitive，再按 localAsset 取 appearance。V7 页、release 旁载和 runtime importer 是三件事。
3. **更严重的消费断点**：`solid_glass_refraction.ts:734` 与 `engine/src/shaders/lighting/refractive_caustics.ts:239` 构造 Core8 遍历都传最后一参 false。gi_cwbvh8.ts:3207 的参数是 withAlphaOmm。:3531–3544 仍按 mask 分类；玻璃 :1178、:1214、:1294 与焦散 :464、:508、:512 存在包含掩码值 2 的 mask=3/7。:3618、:3627–3653 条件编译不生成 OMM 透明排除。因此这些查询经过 Alpha 类三角形时可能把孔洞当实面。mask=4 的仅介质段不受此条影响。即使上传了完美 OMM 也不能自动修复。
4. 开启 OMM 仍需核查三角映射和 Unknown。:3629 依赖原始序号与基址，:3650 按低位决定是否跳过；`engine/src/shaders/foliage/sw_omm.ts:50` 有 unknown-opaque。要求已证透明/不透明走快路，不确定者按同一 UV、footprint 与材质 Alpha 精确求值，禁止把缓存近似当真值。
5. `engine/tools/cook-offline-scene.mjs:61` 只对指定 coverageProfile 执行 NVTT 拟合。Impostor 的 `engine/src/shaders/foliage/octahedral_impostor.ts:748` 是局部 boost，不是全局覆盖守恒。例：四个子样本 1/0/0/0，pass_count=1，结果 0.263125，低于 :1160 主视图至少 0.44 的 cutoff，单个父格仍消失。VSM :2128 使用 in.depth_params.z，需核对同一物种、视角与 mip，不能默认同阈值。覆盖正确也不等于冠层透射和反照能量正确。
6. `engine/src/assets/OegPackV7.ts:701` 的页为 256 KiB；`engine/src/assets/geometry-product/ResidentClusterPage.ts:428`、:436–441 即使有 offlineProvoking，仍运行时逐三角把 3 B 索引与 2 bit 旋转合成 u32。100 万三角的目标写入为 4 MB，较裸 3 B 多 1 MB，但与独立旋转码合计相比净增约 0.75 MB（不含对齐或压缩）。不应默认把线上格式无条件变大。

### 11.4 编译归因（独立于运行时 GPU 时间）

末帧 memoryEvidence 逻辑总 481.707 MiB，峰值 483.839，非系统物理驻留。GPUTextureAllocator 87.882，VsmResources 69.156，NativeTaaRuntime 49.879，NativeSurface 41.418，GI/screen probes 29.103，SunShadowPass 27.193，GI/surface cache 25.829，ViewGeometryExecution 25.660，GI/world SDF 21.349，HybridReflectionsRuntime 15.428，LocalVSM 15.106，SolidGlassRefractionPass 12.251，GI/query candidate 4.093。本次逻辑账未显示容量耗尽；不能由此断言 OS 零换页，也不能套用到高密植被。

在第三次采集的 initializationEvidence 中，6 个并发 credits、322 个完成任务，`gpu/PipelineCompilationQueue.ts:19`、:151–164 只保留最后 256 个，duration 从 job 启动到 Promise 完成，可能含排队争用、JS 延迟、驱动工作，不等于 DXC 单线程 CPU。前面 66 个无法完整排名。页面时间轴：init 5.107→5.741 s，首 prepare 从 25.126 到 34.714 s（**9.588 s**），此前空窗 19.385 s 含 setup/烘焙，不是纯烘焙计时。首提交 34.972、首完整材质完成 35.316 s；最后记录的 legacy GI job 到 53.702 s。不是 Bistro Fresh Profile 的正式 PSO 窗，不能把 53.702 称为编译时间。

| 当前记录内主要 job | 持续秒 | 处置 |
|---|---:|---|
| Geometry/traverse_level1_bvh | 13.337 | `render/ViewGeometryExecution.ts:506`、:600、:3576；`shaders/view_geometry_selection.ts:512`、:583 有四步 BFS、子节点/extra-root 循环。先隔离单入口，查 subgroup、Core、shadow 与 recovery 生成差异和展开，不先增加 traversal 轮次 |
| GI/surface cache gi_sc_split_shade | 12.135 | GiSurfaceCache.ts:510 已去重；查 SHaRC 采样调用树，不再用缓存命中次数代替单核简化 |
| SolidGlassRefraction/1/1/0/1 与 /1/1/0/0 | 10.717 / 8.438 | 前者在准备窗前开始；后者 37.235 s 后出现；相同 Fog 代码树不同 SHaRC 资格。先消除重复介质调用点，查第二变体是否必要 |
| gi_surface_cache_update_trace | 10.681 | 43.021→53.702，首材质后。GiSurfaceCache.ts:383、:996、:1092 明确存在 legacy background，证明消费前不能列为必需，也不能把整个时长当首屏可省 |
| GI/screen probe world shade / world trace | 6.661 / 4.872 | 分别核对 CWBVH 与旧 fallback 消费链；后者不是 CWBVH trace，后者名称带 CWBVH-8 的同类编译仅约 0.665 s |
| HybridRefl/shadeCwbvhAirFogCache | 4.329 | 即使无 Froxel 仍有解析雾，不能直接删除 fog 光学段 |

**受测不是因果对照**。累计 compileMs≈215.0 s 是重叠 job 墙时。只在同样 6 槽、每项耗时不变的反事实下 215/6≈35.8 s 是全部任务耗时下界；实际只需首帧必需集合，且拆核和调度会改变服务时间。预热提前不等于把编译变快。先记录全部 job 的 enqueue/start/end/first-use，再裁定关键路径。

静态分析单独在内存用审计基点的 TS 模板和 `validation/labs/pso-compile-attribution/analyze.mjs:94`、:114–175 的函数正文做静态调用树展开，去注释、按静态调用点计，未按循环次数乘。不等于 DXC 实际展开、ISA 或机器秒。

| 实际候选变体 | 去注释/静态展开字符 | 设计决定 |
|---|---:|---|
| 玻璃 withCwbvh+Fog+SHaRC / 无 Fog 诊断 | 105016/508145 vs 58247/167662 | 同一个可见段积分改共享调用点；解析雾、Froxel 的资源分开但不乘全套玻璃变体。不能把关闭雾约 67% 字符减少写成编译省 67% |
| GI screen world shade / surface split shade | 131575/450160、131306/377563 | 索引预解析、共享查找结果、保留单一调度位置；同一 hash helper 分别 560/390 个展开调用点；先验查编译再验带宽 |
| VF(false,true,true,true,false) / 去耦诊断 | 120803/140750 vs 102591/71382 | 将只读低频源迁到独立小生产者，给出新增 PSO 成本；不要编译所有 light×shadow×GI 组合 |
| 反射 trace hybrid / 动态透射 Sun trace | 53293/31412、42786/36048 | 内联树比 shade 小，运行却可极慢；编译成本和帧成本分别查 |

`docs/performance/pso.md:29` 历史展开规模与编译时间相关 0.98，:71–77 显示曾从 50→19 PSO，最大单核却 4.41→5.76 s，窗口 19.2→20.15。另一个 M1 记录 4 材质 PSO 1.359 s，`validation/labs/pso-compile-attribution/capture.mjs:213` 对 Bistro 加 gi=0，完全不能判当前全栈合格。

### 11.5 读时序与负优化证据

| 既有否决 | 真实启示 |
|---|---|
| `docs/performance/main-chain.md:57`–65：统一 MaterialDepth VisBuffer 在 Bistro +6.54 ms、Sponza +0.94 ms；16×8 VRS +2.062 ms；深层 BVH 内联 +0.51 ms | 保留大三角固定功能插值、混合光栅和稀疏闭包，不把 VT 微三角的解码复制给全部表面 |
| :65 非 VT 扩展材质八分块，20 个空 ExecuteIndirect 占 0.4408 ms；64 B/px 往返约 0.5967 ms | 22.04 μs/空调用只是该机该布局局部斜率，既不是每个 dispatch 的税率，也不能外推给其他设备 |
| :132–133 反射合核使原生减 0.31–0.59 ms，但 0.67× 变慢 0.34/0.39/0.06 ms | 两个比例都要实测；原生净胜不能代替产品默认路径 |
| `docs/performance/gi.md:87`、:88：LDS 13824→10752 B 加显式跳过共省 0.2153 ms；另一例 Env SH 与 Oct 合循环，88→94 VGPR，0.4874→0.5283 ms | 别把组合实验拆成两个可相加收益；先缩活跃变量，再判融合 |
| :132–134：16-tap VBAO 塞入 2B +0.91–2.09 ms；拆第二循环虽 102→98 VGPR，增量仍从 0.0794 升到 0.1333 ms；CWBVH 扩栈及动态向量索引 1.176→1.366 ms | 禁止只以寄存器数、Pass 数或源字符数判断。WGSL select 不是惰性 if；昂贵分支须看生成代码与实测 |
| main-chain.md:62、:64 与 view-geometry.md:36–40 | 历史 TAA 打包机制变慢、静态池预建换页和全域失效峰值均需防回归，不能用跨设备常数描述收益。 |

现场捕获使用 `tools/diagnostics/browser/session.mjs:15` 的 openSession({viewport:[1920,1080]}) 与 `tools/ecp/gpu-lock.mjs` 的 acquireGpuLock。中庭 URL 为 /modules/hello-standard/index.html?ecp=1，保留默认动画。在页面等待 bridge.scene、renderer.frame_count≥360、!sceneUsesBootstrapShading(scene)、pipelinePreparationEvidence 中 active=queued=failed=0。前后记录 resolutionEvidence、initializationEvidence 和时钟，随后 session.ecp('perf','capture',{frames:48,warmup:12,includeDocument:true,timeoutMs:18000})。从 frameSamples.commandMs 和 productionUnionMs 取样，独立遍历 document.frames 的已提交完成帧；catalog 只取 role=production、domain=gpu、timing.status=available，按同帧 scopeId 求和，同步保留 absent 和 unavailable 原因。仓库定义见 AgentBridge.ts:2627–2645。实测临时汇总未存全部 unavailable 标志，最终工具应保留，故本轮不是发布凭据。

### 11.6 交叉复核索引：容易被误读的现场条件

- **现有优化不是增量**。SunShadowPass.ts:972 已有 SMRT；sun_shadow_v2.ts:670、:734、:808、:877 有 PageHZB、空页与动体/透明保护，:1181、:1225、:1252、:1359 有 contact、逐像素标志、四路 tile 与空 lane 退出。只对新增证明覆盖的请求计节省。gi_screen_probe.ts:225 与 GiScreenProbes.ts:1945 的起始量必须再扣棋盘和无效 lane。gi_cwbvh8.ts:898、:903 的通用栈和上下文独立计共享存储；WG 上限还取决于寄存器分配、线程和实际硬件，不能从工作组宽度推占用率。
- **实验工作量**。card-h-m5-cwbvh8-vbao-gpu.mjs:875、:885、:950、:966、:981、:996、:1023、:1058、:1070 的四个瓦楞板产品、64 实例、单板 1152 三角是 73728 个实例化三角，不是等量独立冷几何。262144 条/批，8 轮取轮次中位；沿 +X 和方向分散不是同一负载，同向 opaque 并未验证真实树叶 OMM。只可在相同口径比较。
- **启动与切换**。保留 FrameProgram.ts:831 的结构键和 FrameGraph.ts:971 的剔除与寿命。RendererCore.ts:3825 的协商结果进入 PSO 键；:5243 继续呈现旧快照不能算新状态。SolidGlassRefractionPass.ts:759 未就绪、FrameProgramLowering.ts:3433 回拷背景不是完整玻璃。integrated-audit/profile-s0.mjs:93 的 scope 和与 union 分开，:221、:257 的帧推进与队列空闲不证明切换。记录 requestSerial → committedSerial → 首个读取新代并完成 fence 的 frame → 全材质/光学完整 → view-settled；bootstrap 单列。HybridReflectionsRuntime.ts:1288、:1307、:1554 后台编译与 traceSdf 要核 firstUse。
- **静态入口清单**。生成源从 solid_glass_refraction.ts:1759、gi_screen_probe.ts:2088、gi_surface_cache_cwbvh8.ts:993、OctahedralImpostorPass.ts:775、sssr_intersect.ts:1864/:2292、opaque_deferred_lighting.ts:2815、NativeTaaRuntime.ts:2459/:2621、SurfacePresentPass.ts:291 和 native_surface.ts:2107/:2346/:2733 取。以真实入口、完整 WGSL、layout、override 与 deviceEpoch 查复用；未捕获实际材质 Program 的静态样本不能替全栈渲染 PSO 作证。
- **几何与显示**。ViewGeometryExecution.ts:3572、:3707 保留间接路由；1080p 从 16 B/px MRT 换 8 B/px Vis 仅一次写读最多省 33.18 MB 逻辑流量，须扣属性、梯度与 VT。LocalExposurePass.ts:27/:405/:484 只有 splat 随四分之一宽高缩放，64×36×32 清零与三向滤波不随之缩；PostProcessSettings.ts:281 的关闭态不计收益。dual_gated_rcas.ts:124/:146/:162 的 8×8 WG 共享 10×10 邻域并读 convergence。NativeScopeCatalog.ts:481、:488、:770、:771 分别对应曝光 194/195、RCAS 398 和历史快照 399，不要混账。
- **Bistro 的实际组合**。examples/integrated/bistro-texture-compression/main.ts:1707 的日景 :1719/:1744 关 Froxel 和反射；夜景 :1798/:1828 有雾无反射；雨天 :1882/:1921 无雾有反射；雨夜 :1963/:1975/:2013/:2015 有雾、反射、街灯与降水。自然配置与强制交叉配置必须分列，核实执行结果，日景不替代雨夜。
- **分项证据并非六项固定为空**。opaque_deferred_lighting.ts:2898、:3699、:4650、:4762 写入或消费 RGB；EcpAuditReadback.ts:91、:103 与 component-ledger.mjs:203/:211 对接。component-ledger.py:194–207 缺独立局部高光才可能走差分，:300–305 的四个环境/间接子项取决于实际文件，透射直接与间接仍固定缺失。terms-check.mjs:262 的缺视图检查不能替代子项覆盖。按实际变体验证 writer 与同域有效掩码，不以通道声明当作全路径已接通。

## 12. 边界夹具字典（K 是输入，不是施工顺序）

| ID | 仅改变一个变量 | 最小输入与必须得到的结果 | 否决条件 |
|---|---|---|---|
| K01 | 请求数 | 253952/253953/262144、589824/589825、593920/593921、2²²±1；逐 requestId 对照 | 已接纳请求有任一遗失/重复、普通批被 tail 覆盖、非零 material 无有效 producer |
| K02 | 命中身份 | ordinal 2047/2048/4095/4096/65535，triIdx 2²⁰±1，跨分区复测 | 身份、材质、介质栈不一致或假距离进入有效集合 |
| K03 | Core8 输入 | 默认三消费者，单独切 smooth，再分别换等长内容、异长表、arena generation | 先前 dispatch 结果变化、旧绑定被复用、未变静态段重复搬运 |
| K04 | 实际材质覆盖 | 37.5%±1 像素、1%±1 mixed、全清漆、超 65535 tile；dense 对照 | 首帧缺完整闭包或需要靠下一帧修图 |
| K05 | 玻璃源项 | 全黑后逐次仅开一盏灯/天空；透射 0.5、1，带/不带第二层，雾段解析解 | 无光且清历史时输出非零、重复加雾段 S、物理分账不闭合 |
| K06 | 孔洞 | 单叶片已知 UV/旋转/反手三角，遮住玻璃或光子路径；对照精确 alpha | 已知透明/实心误判，Unknown 未求解，OMM 存在但 shader 未消费 |
| K07 | 相同命中改变无关队列 | 同一随机流，另加远处反射面并重排方向桶、PSO 就绪顺序 | 同一目标被换材质、阴影、环境项或置信度 |
| K08 | 缓存策略 | 同一 ray dump 比热三角、统一紧凑页、冷 continuation；0/10/50/100% 冷率 | 任一近命中丢失、spill 或完整队列成本/峰值在声明的目标工作集无净收益则否决该优化 |
| K09 | 灯数量或角色 | 4/5 fill、128/129/256 同区灯，单独强制 finite range，阳光被挡但弱灯可见 | 灯无支持、切路径使确定性项不等价，随机置信区间不含参考或区间宽到无法判定 |
| K10 | 粗糙度 | 固定 base/coat 分测 r=0.15、0.235、0.25、0.30、0.32、0.35、0.40、0.50、0.60、0.86；窄灯与遮挡跨屏 | 交接有可见断层，逐 ROI 偏差超联合参考不确定性或靠低估方差掩盖 |
| K11 | 缺失方向 | 白炉、黑窗/亮窗互换、保持 valid 数不变 | 总量均匀但方向和局部反弹统计偏移；失效被当成天空 |
| K12 | 场景事件 | 慢门、同 AABB 转动、手电筒开灭、太阳滞回边界、风场、闪电分别触发 | 首个受影响帧没有更新信号；陈旧历史沿用；将尾帧漏记 |
| K13 | 重建输入 | 强弱脉冲、相反运动的两层、透明唯一色标、固定物理速度；原生与放大分测 | 长期线性能量偏移、跨层拖影、错 tap、错尺寸、用残差挑 MV 正负 |
| K14 | 编译 DAG | 保持雾开启，只改共用调用树；单独测试 PSO 合并/顺序 | 转移到后台但首次完整帧不改善；编译下降却额外内存流量或质量回退 |
| K15 | 驻留与切换 | 保留全部场景，分别触发密林可见页峰值、atlas 收缩、TLAS 变换、DPR 改变 | 同帧超额、新旧代覆盖、静默提高 SSE、漏关键页、收敛后仍反复换页 |
| K16 | 测量负控 | 删一个失败帧、设备错配、无效接口、屏蔽 present.input、错一帧光源、空指标 | 任意一个仍能 PASS，整批证据作废 |

## 13. 旗舰场景与默认摄影（已选定的产品方向，未实现）

### 13.1 谁决定画面

**一个生产渲染器，三个呈现视图，不是三个质量档。** 目标是空配置 `new Renderer()` 与显式 standard 在同一设备、同一场景、同一宿主约束下得到相同有效计划，minimal 只能显式选择供底层工具使用。RendererCore.ts:2242 仍从 RendererConfig.ts:206 的默认对象合并，:241 的 standard 是另一配置；examples/shared/example-config.ts:42、:68 会注入预设且 performanceCapture 可影响曝光。不能只写示例默认值或只查 TS 字面量。

| 所有权 | 输入和承诺 | 不得越界 |
|---|---|---|
| Scene / Asset | 世界单位、坐标、完整实例、闭包、原摄像机与光源/天空、天气及动画 | 源世界明确为黑就不能自动加天空；无世界信息与黑世界不同。缺信息标记来源，不用无依据环境补光 |
| Rendering | 同一物理着色和可见性合同，按真实消费者分配；正确性优先于调度 | 场景不得私调 GI 能量、AO、SSR 上限、阴影偏移或排队降级，不为画廊另写美化 shader |
| Photography | 统一测光、白平衡、色域、显示变换、镜头响应与输出编码；自动与固定曝光可复测 | 不能把曝光反写光源、用对比度遮掩漏光；消除 pre-exposure 后的线性产品不随 Look 改变 |
| Performance | 能力计划、工作集承诺、最小动态响应、应用延迟和可选内部网格调节，见 §4 | 不能由示例指定机型、固定存储槽数、静默减实例或换物理模型；无宿主授权不改输出合同 |

引擎默认 → 源场景数据 → 明示的宿主摄影/性能意图 → 诊断临时覆盖。只在本域内覆盖；诊断覆盖带原因、原值和生效帧，普通画廊不得继承上一个会话的面板状态。冻结 resolvedPlan、特性实际消费、画幅、输入/输出网格、历史代与 hash；默认、显式、SDK 嵌入和画廊逐字段对照。公开字段迁移单列兼容影响和审批，不能借默认值改写显式用户选择。

- **Engine Standard（启动）**：源光源、环境、材质和相机构图 + EEngine 统一自然摄影。中性白平衡、稳定中灰、柔和且不偏色的高光、保留暗部层次；Bloom 克制，锐化无白边；暗角、色差、颗粒不默认添加。景深/运动模糊遵守相机意图，诊断明确标注。先用同一冻结线性 HDR、同曝光和输出，对照现曲线、Standard、Filmic、AgX 的亮部色相、暗部、镜面、窗边和动态测光；成本与观感一起判，不预设某条曲线必胜。
- **Source Reference（切换）**：同一物理输入和视图，固定源曝光/白平衡，复现源 OCIO 配置、display/view/look、gamma、合成链和像素画幅，显示原始 Cycles 对照；不支持的节点、色域或光学效果必须列差异。没有准确变换时只能展示已离线生成的参考，不能声称在线复刻。源画幅用适配框，另记自由漫游，不能把拉伸画面或改构图当配对。
- **Physical Debug**：读 §8.5 同阶段线性分项、ID、运动与差值，不重渲染另一套方程；显示增强、调试读回不计入普通稳态，关闭后无独占资源。切视图不能偷偷改光源或算法。

### 13.2 首批资产与适配器审计

以下来自本机在途 examples/blender-scenes/ 及 .local/assets/blender-*/scene-info.json 的快照，不是已入库依赖、原生 Blender 真值或烘焙完整性证明。先协调其所有者交付；未交付时可用小夹具开发协议，不接管并行改动。各场景先一个 original，其他角色按图像覆盖验明后才注册，不按相机数量猜。

| 场景 | 源快照与真实风险 | 首选动态观察区 |
|---|---|---|
| Classroom | renderCam，1920×1080，Standard/0 EV；导出 world 黑、strength 0，Sun 能量 15，另有 3 盏局部灯，3 个 legacy-fallback。核源节点、反照率、发光和窗口，不直接套默认天空 | 桌脚与椅腿慢移、窗柱显露、黑板暗角、侧光变化 |
| Barcelona | Camera，1280×720，Standard/0 EV；暖色 Sun 能量 5 和 PREETHAM 天空分别记录。pebbles_scatter 20000 仅留 4000；这是该组缺 16000，不是整景缺 80% | 水面与玻璃前后景反向运动、金属亮边、石子慢移和远近切换 |
| Lone Monk | cam.001，1440×1080，Filmic / Medium Contrast / −2 EV，天空 SINGLE_SCATTERING，无独立 Sun。核源合成曝光，不能默认再添一个太阳 | 4:3 拱门暗边、石材、高反差庭院、出暗入亮再停机 |

- export-blend.py:43、:918–998 的每发射器上限只可用于标注的预览，不进配对真值或性能 A/B；prepare.mjs:60–89 走原文件、GLB 和 sidecar。按源实例稳定身份、数量、变换、UV、材质槽、逐实例可见性及工作集计差，不仅比 triangle count。剔除工具辅助体需有相机与二次射线语义证明。
- export-blend.py:128、:183–210 与 main.ts:275–314：核 active camera、完整姿态含 roll、sensor fit、shift、像素宽高比、near/far、裁切、快门/焦点、时间和单位；用标定点重投影，不只比 fov。main.ts:229–270 只取太阳方向、用固定光谱并推导局部灯距离；改为从有效节点还原能量、光色、源面积、方向、光谱转换、衰减、遮挡与背景。天空盘与太阳灯分账，防重复或漏计。用单灯灰卡、暗箱和玻璃验证，不将 Blender 数字直接当相同单位。
- export-blend.py:583、:767 的材质映射逐槽登记 exact / baked / bounded / unsupported，覆盖 Mix、Fresnel、法线与 Bump、程序纹理、色彩空间、粗糙度、IOR、薄壁、透射。未支持项给出可见像素和二次命中影响；不可改成普通 PBR 后声称等价。examples/tests/blender-scenes.test.mjs:9 的正则只验证源文本，不验证光源或显示。替换为导入→实际绑定→线性响应的断言。

### 13.3 对账分层和缓存寿命

| 代号 | 生成者、比较问题 | 必须失效的输入 |
|---|---|---|
| A / T1-source | 从冻结的原 .blend 直接交给 Cycles，保留源节点；A↔B 查资产转换 | 源文件、外部纹理/链接、Blender 与积分设置、帧、机位、物理网格、种子集合 |
| B / T1-canonical | 从实际发布给引擎的标准化几何、材质、灯光和相机独立重建 Cycles；B↔C 查实际总渲染差距 | 规范化产品及映射版本、可见集合、光照/相机事件、参考渲染环境；不得输入引擎已算的间接光 |
| C / Live | 当前生产画面和实际时序；A↔C 是端到端，不把 B 对齐冒充 A | 生产代码、资产、设备计划、摄影、热状态或事件变动均重新采对应输出 |
| D / T2 | 固定同一事件时刻的引擎高采样参考；C↔D 查重建及摊销，D↔B 查共享近似 | 引擎依赖、真实 shader、网格、采样设置、历史、随机流、时序、通道和工作集；不是独立真值 |

A/B/C/D 是此处信号别名，不是 ABBA 试验臂。只在同域同裁幅的线性数据上分解 C−A=(C−D)+(D−B)+(B−A)，不能相加分数或把共享导入偏差归给 GI。参考有两条输出：不含显示变换的线性 HDR 和带版本的显示派生图。改变 Look 通常只重做派生图；合成器改变光学内容时重新判定依赖。用内容 hash 和完整 manifest 按需复用，不用路径、日期或 HEAD 单独认定。旧收据不改签；同一张原图可供新引擎结果比较，但不能复用旧评价结果冒充新实测。

### 13.4 统一场景宿主与就绪清单

一份 scene recipe 驱动 SDK、交互画廊和重放；共用 loader、camera、事件时钟、Scene Host 与正式 Renderer，诊断只加探针。画廊为三座旗舰，Bistro/Sponza/密林查工程负载，教程保留简洁 API，Range 和中庭保留固定反例及可比性能序列。先共用宿主，不批量改目录。中庭不代重雾；pg-range-m1-m4-showcase/pg.case.json:5 明确排除天气、玻璃、时域等，禁止称全栈。另封存未调参镜头和全特性交叉组合。

注册键 sceneId / sourceRevision / poseId / eventId / domain / capabilityEnvelope。每条记录资产和授权来源、几何/材质转换清单、相机与光照、固定事件和关注区、预期信号/消费者、参考依赖、失效原因与预计工作量。复用 pg.case.json 的定义，禁止再手抄一套姿态。预检逐项报告 MISSING、STALE、INVALID、UNVERIFIED、READY；区分文件就绪、运行实证和参考可用。预检不下载、不烘焙、不预热、不触发 CUDA。缺少的可选资产不阻断无关任务，命中必要项则停止并列最小补齐代价。

## 14. 动态缺陷必须能被主动发现、归因、修复和复发检测

### 14.1 为什么静帧或视频总分会漏检

| 已核对的代码 | 可证明的盲区 | 必做修正 |
|---|---|---|
| tools/diagnostics/temporal-stage.mjs:74、run.mjs:153、detectors/temporal.mjs:129 | live/settled 对照没有显式传上一帧深度/ID，缺失时走单帧轮廓代理；稳定帧对照不等价于连续运动 | 带相邻帧真实深度、ID、相机和网格重投影，区分代理与有效证据 |
| detectors/temporal.mjs:470–500、:537–542 | 闪烁统计排除暴露、越界和深度不符；无有效样本 RMS 可返回 0，移动集合空时回落全域 | 每个桶保留分子、分母、排除原因、区域图；零支持报 UNCOVERED，不从别区借分 |
| video-parity.mjs:369–393、:477 | T2 复用检查有姿态、帧率等但不足以证明 shader/资产同源；两路参考序列均借 live 的深度、速度和 ID | 共用掩码只用于同支撑对照；不能验证该运动本身正确。另验已知轨迹、静态几何投影或独立真值；参考无对应运动数据时标未测 |
| video-metrics.py:128、:347–360、:426–464 | 已有最坏帧、局部裁片及边缘抖动，但光学/透明为固定框，稳动锐度可回落全图；锐化噪声也会抬高梯度能量 | 固定 ROI 加跟随物体/虚像的轨迹 ROI 和全屏未知热点搜索，持续追踪小区域；锐度同时测边缘宽度、振铃和噪声 |
| gsr1-gate.mjs:97–135 | 严格压力区未开时暴露与光学超限可仅为 INFO；无分区数据有些检查根本不生成 | 从事前事件清单枚举必需区域；有可见问题拒绝，未触发、错帧、缺区域或未校准不能通过 |

这些是检测风险，不是四个着色器均已复现实机故障的证明。单帧去噪、单个 JOD、全图均值和同源 T2 都不得单独签字。例：1080p 中 8×8 高频故障仅占约 0.0031%；即使全错也可在全图 P99 中消失。

### 14.2 一份短片查四类故障

短轨迹固定 dt=1/60，先复现真实事件，再按需用合成判例隔离。默认取事件前 8、当帧 1、后 23 共 32 个连续呈现帧，前置稳定帧另记，包含两段 16 帧相位只是示例；抖动/更新周期较长时按实际周期扩展或进入针对性复验。事件前、触发、运动、急停、恢复各有帧 ID；停止后不能清历史掩盖拖影。首轮只选一个场景、一条事件，不把 32 帧当普遍充分证据。

| 缺陷 | 看哪种运动 | 信号与对照 | 必留反例 |
|---|---|---|---|
| 闪 / 沸腾 | 固定相机抖动、亚像素横移、同 AABB 旋转、页切换 | 同物体重投影后的亮度与色度变化减参考的真实变化；查交替符号、局部能量、连续帧数与最大热点。暗区加线性绝对差防除零 | 单像素交替亮点、8×8 小块隔帧闪；真实灯阶跃与完美平移不能判作闪烁 |
| 糊 / 锐化假清晰 | 细栏杆、斜边、纹理慢移后急停 | 匹配空间频带后测边缘扩展、MTF50、局部对比、过冲和高频残差，按速度分桶，记录停止至细节恢复时间；自然纹理不冒充 ISO 标板 | 逐级模糊应单调变差；糊后加噪或锐化不能刷绿，单纯曝光变化不能判糊 |
| 抖 / 边缘爬行 | 亚像素平移、镜像反向运动、运动跨 tile | 对稳定边缘沿法线测亚像素位置减已知轨迹；去预期 jitter，保留残余 RMS、峰峰值、周期、最坏方向及屏幕像素单位 | 注入相位错一帧和正负交替位移，合法平移/切镜不能伪报 |
| 鬼影 / 拖尾 / 光照滞后 | 遮挡揭露、移灯/灭灯、急停、玻璃后景和反射交接 | 旧位置残差、拖尾方向与长度、首帧响应、50/90% 恢复时间、亮暗两向积分；零对比样本不计算归一化响应 | 单帧残影、错误速度符号、双层反向运动、持续粘滞；正常运动模糊另按快门对照 |

**不能筛掉难像素。** 以输出坐标建立互斥主域（可追踪、暴露、离屏、无效），总数与有效图幅对齐。另叠加光学、薄结构、暗部、WPO、透明、VT/VSM 失效等可重叠标签；标签不能相加当总覆盖。图像热点和时间热点取并集，保留小而持续、单帧强异常与重复周期；不要仅取面积最大的六块。曝光先固定，自动曝光另开一条测亮度泵动。真实帧节奏另录呈现间隔、重复帧、调度尖峰，区别画面抖与卡顿。

### 14.3 缺陷归属与修复证据

预先声明每个事件的期望可见区域、最小支持、参考噪声和可见性界。用干净对照、对称正负扰动及强度阶梯标定，阈值冻结后在未调参镜头上确认；未标定只报原始曲线与疑点，禁止调阈值消警。已标注必检故障漏报一次、干净反例误杀一次均先修裁判。无参考的连续检测可报异常，但不能单独证明物理对齐。

| 首次异常产品 | 源码候选（不等于定因） | 最小单变量与禁用的假修复 |
|---|---|---|
| 深度、身份、速度、法线 | ViewGeometryExecution.ts、NativeSurface.ts、TemporalJitterController.ts、VT 反馈 | 冻结相机只动对象，反向再测；查 jitter 符号、LOD/覆盖和流送代，不能先增强 TAA |
| GI 241→372→345 | gi_screen_probe.ts:2805、:2982、:4612，GiScreenProbes.ts:1442，GiDynamicClassifier.ts | 固定视点只动门/灯，分别观察原始入射、历史与 edge；棋盘、更新节拍和滤波逐一隔离，禁止提亮或加长历史掩盖 |
| SSSR 390/393→去噪→345 | sssr_temporal.ts:758、:795、:802；refl_hit_light.ts；HybridReflectionsRuntime.ts | 真实镜像与实体速度分列，跟踪 hit ID、来源、距离、双瓣、置信与亮度守恒；一次只改交接或历史，禁止降反射强度 |
| AO 377→345 | inline_vbao.ts:940–984 的权重、best_pkt 与 bent normal、opaque_deferred_lighting.ts:4086 | 记录四 tap 深度、权重、实际 bent winner、vis/spec AO 和合成。轨迹过半分辨边界，定位 winner 跳变或重复遮蔽，不预设 AO 自有历史 |
| TAA/TSR 前后及最终呈现 | NativeTaaRuntime.ts:1558–1583 的条件 alpha 上限和高反差 knee、FP:3849 的 RCAS、曝光 194/195 | 相同输入依次看重建前、历史裁剪、混合后、锐化后、最终显示。先验证上游干净，再查历史锁、速度、采样及过冲，禁用全局锐化掩盖糊 |

问题记录至少含 case/pose/event、frame serial、模拟时间、实际代、ROI 和掩码、第一处异常信号、参考与原始观测、单变量反证、性能增量及回归入口。按“观察到 → 可重放 → 定因 → 修复候选 → 原片段与邻近反例通过 → 回归锁定”推进。每次修复须让原故障片段先在旧版失败、修后通过，再查另一轨迹和运动方向；没有证据定位的归 unmatched，不能硬归 TAA。既有问题可登记为基线但绝非通过；受影响职责卡前必须修复，发现新回归立即阻断当前卡，不能等 R8 再处理。正式计时与诊断分开。
