# 渲染诊断工具（`tools/diagnostics/`）

本目录有两套流程，共用同一套浏览器会话、ECP 读回和 T1 Cycles 导出器：

| 流程 | 回答什么 | 入口 |
| --- | --- | --- |
| **Cycles 观感对标** | 同场景、同相机、同显示变换下，引擎画面离 Cycles 有多远（感知分数 + 现象打分 + 目视） | `node tools/diagnostics/parity.mjs` |
| **光照分项对账（10+ 子项 & 材质分层）** | 5 主项闭合 + 太阳/局部光漫反射与高光、1 次天空 vs 多次弹射、透射、按粗糙度/金属度/清漆材质层各自离 Cycles 多远 | `node tools/diagnostics/component-ledger.mjs`（§4） |
| **动态视频 & FSR3 时空对标** | 连续 60 FPS 多源动态轨迹 + FSR3 超分（`1.0x / 0.77x / 0.67x`）下的 ColorVideoVDP 真视频 JOD、运动重投影高频闪烁、动态清晰度保持率 | `node tools/diagnostics/video-parity.mjs`（§5） |
| **硬件 Roofline & ABBA 自动门禁** | 逐 Scope 物理带宽/算力理论下限 $T_{\text{floor}}$、极限效率 $\eta$、P2 动态长尾尖刺、P4 关闭态 `0 Pass / 0 B`、四腿 `A1→B1→B2→A2` ABBA 归因 | `node tools/diagnostics/roofline-ledger.mjs`（§7） |
| **参与介质 / 体积光雾解析真值** | 非网格效果（体积雾、丁达尔光束、大气单次散射、湿滑表面 PBR 映射）的双精度 T0 解析/数值真值与 Cycles 3D 密度场导出 | `tools/diagnostics/oracles/t0-analytic-volume.mjs`（§6） |
| **快检（V1）** | 改光照 / GI 时 1–3 分钟内看分项、收敛、缓存、耗时 | `node tools/diagnostics/quick/run.mjs <check>`（§4.2） |
| 缺陷诊断（gi-lab 全测） | 哪里有缺陷、属于哪个模块（真值 T0–T3 + 检测器 + 归因，支持 `--render-scale` FSR3 校验） | `node tools/diagnostics/run.mjs <case-id>`、`npm run diag:*` |

工作线与结论：[gi-lab 全量测试工作线](../../docs/workstreams/gi-lab-full-test.md)。验证入口总表：[VALIDATION](../../docs/VALIDATION.md)。基线报告：[2026-12-10 Cycles 观感对标基线](../../docs/reports/2026-12-10-cycles-parity-baseline/README.md)。

---

## 1. Cycles 观感对标

### 1.1 一条命令

```
node tools/diagnostics/parity.mjs --check                       # 只检查环境，不占 GPU
node tools/diagnostics/parity.mjs                               # pg-lighting-parity 全部机位：渲染 + 打分 + 门禁
node tools/diagnostics/parity.mjs --poses hall,floor            # 只跑部分机位
node tools/diagnostics/parity.mjs --reference                   # Cycles 1024 spp、不降噪的参考档
node tools/diagnostics/parity.mjs --metrics-only .local/diagnostics/compare-<时间> --scorecard <打分卡.json>
node tools/diagnostics/parity.mjs --case <另一个用例>             # 换场景（见 §1.4）
```

退出码：`0` 门禁通过，`1` 门禁未通过，`2` 环境或运行错误。缺少 `engine/.test-dist` 或光源标定时会自动补做（`npm --prefix engine run build:test`、`calibrate.py`），其余缺项打印修复方法后退出。

流程（`parity.mjs` 串起三个脚本）：

1. **`compare-renderers.mjs`**，分两阶段：
   - 浏览器阶段：打开页面（`?ecp=1&paused=1`），对每个机位静止收敛后抓线性 HDR、深度、屏幕截图、显示状态，导出场景（几何 + 材质 + 纹理 + 灯光），烘焙物理天空；
   - 关闭浏览器后的 Blender 阶段：逐个机位渲 Cycles（T1 缓存）、Cycles 物理玻璃版（用例声明时）、EEVEE。两阶段是为了内存：1080p 页面和 1080p Cycles 同时驻留时，Blender 在本机分配失败。
2. **`compare-metrics.py`**：三张图都经过**引擎自己的显示变换**（`lib/engine-display.mjs`）后，对 Cycles 算 FLIP（LDR）、ColorVideoVDP JOD（CUDA）与 FLIP 热图，做显示变换自检，生成 `ab.html` 与 `metrics.json`。
3. **门禁**：按用例 `thresholds.json` 的 `parity` 段逐机位判定，写 `gate.json`。

产物：`.local/diagnostics/compare-<时间>/<机位>/`（`engine|eevee|cycles|cycles_glass.png/.jpg`、`engine_display.png`、`flip_*.jpg`、`*.f32` 线性数据、`display.json`、`export-warnings.json`）与目录根的 `summary.json`、`metrics.json`、`gate.json`、`ab.html`。需要留存时复制到 `docs/reports/<日期>-<主题>/`（规则见 [docs/README](../../docs/README.md)「文档规则」）。

### 1.2 门槛（2026-12-10 用户批准）

| 项 | 门槛 | 说明 |
| --- | --- | --- |
| 每个机位 JOD（ColorVideoVDP，`standard_fhd`） | **≥ 9.5** | 10 = 与 Cycles 无可见差别 |
| FLIP 均值（LDR，显示后图像） | **≤ 0.05** | |
| FLIP < 0.1 的像素占比 | **≥ 90%** | |
| 现象打分卡 | **14 项全部「到位」**（「不适用」除外） | 打分卡由用户在 `ab.html` 里判定并导出 |
| 显示变换自检 | 通过 | 不通过时分数无效 |
| 用户目视确认 | 必须 | |

门槛写在 `validation/labs/proving-ground/pg-lighting-parity/thresholds.json` 的 `parity` 段。**只许提高，不许降低**（[AGENTS.md](../../AGENTS.md)「全局目标」）；修改需用户确认。

### 1.3 参考图本身的误差

默认 Cycles 档是 128 spp + OIDN 降噪：肉眼看不到噪点，但降噪会轻微抹平砖缝、接触阴影边缘、暗部细节。门槛越高，这部分误差越可能压低引擎分数。判断方法：选 1–2 个细节最多的机位，跑一次 `--reference`，再用 `compare-metrics.py` 的同一套指标比较「降噪档 vs 参考档」两张 Cycles：两者之间 JOD ≥ 9.8 时降噪档可以继续当真值；否则这些机位改用参考档。参考档每个机位约 12 分钟（GTX 1650 Ti，1080p）。

### 1.4 接入一个新场景

1. **页面自动化接口**（照 `examples/modules/lighting-parity/main.ts`）：`window.<hook>` 上提供
   - `report()` → `{ ready, failure, gpuErrors, ... }`
   - `setCamera(position, target, cut)`、`views`（命名机位 `{ position, target }`）
   - `frames(count, dt)`：只在 `?paused` 下单步渲染
   - 可选：`setLightPreset(name)`、`setDynamics(patch)`、`setMotion(mode)`、`setSun(elevDeg, azimDeg)`
   - 页面必须用**固定曝光**（`?exposure=fixed`）：引擎显示变换在 CPU 上复现，GPU 自动曝光无法复现。
2. **程序化纹理登记**：`Renderer.prepare` 会把运行时纹理重编码成 cooked `ImageTextureSource`，导出器读不到原始纹素。页面在 prepare 前把原始 `Texture` 按 `label` 放进 `globalThis.__EENGINE_T1_TEXTURE_SOURCES__`（`Map<label, Texture>`），label 必须唯一。
3. **注册适配器**：`browser/adapters.mjs` 中 `makeHookAdapter("<adapter-id>", "<hook>", "/modules/<page>/index.html")`，加入 `ADAPTERS`。
4. **用例**：`validation/labs/proving-ground/<case-id>/pg.case.json`（照 `pg-lighting-parity`）：`adapter`、`page`、`query`（含 `exposure: fixed`）、`viewport: [1920, 1080]`、`poses`，以及 `compare` 段：
   - `poses`：要对比的机位；`sky: true`：烘焙引擎物理天空给 Cycles；
   - `lighting` / `dynamicsOff`：对比前切换的光照预设与关闭的动态（`null` = 不切换）；
   - `glass`：额外渲一张 Cycles 物理玻璃版的材质名列表（只作差距证据）。
   `thresholds.json` 复制 `pg-lighting-parity` 的 `parity` 段。
5. 先跑 `--poses <一个机位>` 冒烟，看 `export-warnings.json` 为空、`skyCheck` 接近 1、显示自检通过，再跑全量。

### 1.5 导出器能映射什么（协议 `eengine-t1-scene-v2`）

| 支持 | 不支持（遇到时如何表现） |
| --- | --- |
| 世界空间三角形、法线、`uv0` | 第二套 UV（`uv_set ≠ 0`：警告，按 uv0 导出） |
| StandardMaterial：基础色、粗糙度、金属度、IOR、高光强度 / 颜色、自发光、清漆（含粗糙度、法线）、法线强度、unlit | 自定义 Appearance Graph（警告，按因子 + 标准贴图导出）；薄片透射 / 次表面（`translucency_*`，忽略） |
| 贴图：基础色、法线、ORM、自发光、高光、高光颜色、清漆三张；KHR UV 变换；repeat / clamp / mirror | cooked 资产纹理（`ImageTextureSource`，未登记原始纹素时**拒绝渲染**） |
| alpha 混合（Transparent）、alpha 测试 | 物理折射（引擎本身不支持；`compare.glass` 只渲 Cycles 差距证据）；ORM 的遮蔽通道（引擎只用于间接光，Cycles 无对应，示例统一为 1） |
| 点光、聚光（smoothstep 半影精确对应）、面光（单 / 双面）、平行光、太阳（0.53°）| 引擎灯光的 `distance` 窗口衰减（Cycles 无；场景内衰减 < 0.98 时警告） |
| 物理天空（引擎同一份 Hillaire LUT 烘焙）、authored 常量环境 | 雾、体积云、降水、天气；月光 / 夜间气辉以外的天空动态 |
| 静止收敛帧 | 运动、时域（交给 `run.mjs` 的 T2） |

单位：灯光按标定（`calibrate.py`）换算，任何一类偏差 > 1% 时导出器拒绝渲染；太阳用引擎实际照明的**地面辐照度**（快照里是大气层顶值）。

### 1.6 读结果

- 先看自检：`summary.json` 的 `skyCheck.medianEngineOverCycles`（天空单位，≈ 1）、`metrics.json` 的 `displaySelfCheck.pass`、`export-warnings.json`。任一异常时分数不可信。
- `ab.html`（用浏览器打开）：空格 A/B 互换，`1–6` 切换 B 图，双击或 Alt 拖动分割线，滚轮放大、拖动平移；下方是指标表与可编辑的现象打分卡（存浏览器本地，「导出打分卡 JSON」后作为 `--scorecard` 输入）。
- 线性 / 显示亮度比是全画面平均，只作参考，偏亮偏暗会互相抵消。
- **引擎图取自屏幕**：ECP `linear_hdr` 是 TAA 输出，早于 Post-TSR Separate Translucency（以及降水、景深、运动模糊），所以引擎面板 `engine.png` 直接用画布截图；`engine_linear.png` 是 `linear_hdr` 经 CPU 显示变换的结果，只用于显示变换自检。自检会排除 alpha 混合网格覆盖的像素（`transparent_mask.png`）。线性亮度比仍来自 `linear_hdr`，不含透明层。

---

## 2. 新电脑 / 新会话的环境准备

以下都**不在 git 里**，`parity.mjs --check` 会逐项检查：

| 项 | 做法 |
| --- | --- |
| Node | 与仓库其余工具相同版本（本机 24.x） |
| 依赖 | `npm --prefix examples install`、`npm --prefix validation install`（vite、playwright-core） |
| Chrome | 默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`，其他位置设 `EENGINE_CHROME` |
| Blender 5.3 | 安装后写入 `.local/tools/toolchain-manifest.json` 的 `blender.exe`，`ready: true` |
| Python 3.12 + 指标包 | `pip install --target <repo>/.local/tools/render-audit-site flip-evaluator cvvdp opencv-python numpy` 与对应 CUDA 版 `torch`（`--index-url https://download.pytorch.org/whl/cu128`）；路径写入 manifest 的 `pythonAudit.exe` / `sitePackages`，`ready: true`。没有 CUDA 时 JOD 退回 CPU（慢） |
| manifest | 模板：[`toolchain-manifest.example.json`](toolchain-manifest.example.json)，复制到 `.local/tools/toolchain-manifest.json` |
| 引擎编译产物 | `npm --prefix engine run build:test`（显示变换调用编译后的 `DisplayColorGrading`；缺失时 `parity.mjs` 自动补） |
| 光源标定 | 每台机器 / Blender 版本一次：`blender -b --factory-startup --python tools/diagnostics/oracles/t1-cycles/calibrate.py -- --out .local/diagnostics/t1-calibration.json`（缺失时自动补） |

新会话恢复进度：读工作线顶部「状态」与日志最后几条，再看 `docs/reports/` 最新报告；原始数据在 `.local/diagnostics/`。

## 3. 已知坑

- **GPU 串行**：所有入口都持有 `.local/gpu-lock.json`。进程被强杀后锁可能残留：确认持有进程已不存在再删除。
- **内存**：不要在对比运行时开着 1080p 的引擎页面或别的 Blender。
- **非 ASCII 路径**：仓库在 `EEngine - 副本` 下，OpenCV 的 `imread` / `imwrite` 打不开，脚本已改用 `imdecode` / `imencode`；新写 Python 脚本时照此处理。
- **自动曝光**：对比页面必须固定曝光，否则 `engine-display.mjs` 直接报错。
- **共面面片**：程序化场景里两个盒子相交时，不要让可见面落在同一平面上（会 z-fighting，引擎里表现为锯齿撕裂，Cycles 里表现为噪点）。让一侧的端面埋进另一个盒子内部。
- **T1 缓存**：`.local/diagnostics/oracle-cache/t1/<场景哈希>/<相机哈希>/`，哈希含场景、纹理、天空、`render.py` 内容、标定与质量参数，改任何一项都会自动重渲，不会误用旧图。
- **`pre_taa_hdr` 不可信**（2026-12-10）：它读的是帧图的临时纹理，帧结束后已被复用，读回的是逐帧几乎不变（0.04 %）、与 `linear_hdr` 相差 0.6 % 的图，不是带抖动的 TAA 输入。要上一帧合成结果用 `term_total`。

---

## 4. 光照分项对账与快检（光照架构 M0，2026-12-10）

分层与使用规则见[光照与着色架构评审](../../docs/design/eengine-lighting-shading-architecture-2026-12.md) §8.1：模块内迭代只用快检（V1），模块闭合跑一次相关机位对账（V2），全量对账只在大考（V3）。

### 4.1 分项对账 `component-ledger.mjs`

```
node tools/diagnostics/component-ledger.mjs [--poses hall,floor] [--pose-settle 2400] [--frames 1] [--engine-only] [--fast-reset | --cold-poses | --shared-page]
```

- **5 主项闭合 + 10+ 物理子项 + BSDF 材质层对账**：ECP `visual.set_lighting_terms { on }` 在单帧全光照下输出 `term_emit`、`term_sun`（及 `term_sun_diff` 漫反射亮度 → 拆出 `sunDiffuse` 与 `sunSpecular`）、`term_local`（及 `term_local_diff` → 拆出 `localDiffuse` 与 `localSpecular`）、`term_diff_ind`、`term_spec_ind`、`term_total`；Cycles 侧同步拆出 `diffEnvDirect`（1 次天空/发光体直照）与 `diffMultiBounce`（2+ 次弹射 GI）、`specEnvDirect` 与 `specMultiBounce`、`transDirect` 与 `transIndirect`（纳入 Cycles 闭合以兼容 M6 物理折射玻璃），并按像素 `roughness_metallic` 与 `clearcoat` 分层统计（光滑镜面 `r < 0.12`、光泽介质 `0.12–0.40`、粗糙漫射 `r ≥ 0.40`、金属导体、清漆涂层）。生产着色器逐字节不变。
- **页内确定性缓存清空（`--fast-reset`，默认开启）**：页面只加载一次并等待 World SDF 构建队列静默（`waitWorldSdfQuiet`），随后在每机位切换时通过 ECP `visual.reset_temporal_and_caches` 原子清空 GI 表面哈希缓存、VSM 页与全部时域历史（TAA / FSR3 / SSSR / ContactAO / 屏幕探针），免去每机位 15 s 的浏览器冷重载开销，同时彻底消除同页连跑的跨机位缓存污染（`compare-renderers.mjs` 亦已统一接入该页内隔离与尾部收敛漂移校验）。`--cold-poses` 强制每机位冷重载进程，`--shared-page` 仅用于复现旧版污染对照。
- 每机位输出 `engine.summary.json`：主项与子项均值、`closure`（Σ 项 / `term_total`，应在 1 ± 0.001 内）、`displayOverTotal`（`linear_hdr` / `term_total`）、`drift`（在同一 `attributed` 延迟像素掩码上计算的抓取帧 / 240 帧前亮度比，消除天空像素稀释）。
- `--engine-only`：只抓引擎、不渲 Cycles、不出报告。

### 4.2 快检 `quick/run.mjs`

固定 `pg-lighting-parity`、1080p、暂停页面、每次新页面、JSON 行输出（`--out file.json` 另存）。都持有 GPU 锁，不碰 Cycles。

| 检查 | 看什么 | 常用参数 |
| --- | --- | --- |
| `terms` | 单机位一帧分项 + 闭合（即 `component-ledger --engine-only`） | `--poses hall --settle 2400` |
| `converge` | GI 收敛曲线：每 `--every` 帧的 `term_diff_ind` / `term_total` 均值，末尾给出到 90 / 95 / 99 % 的帧数 | `--pose atrium --frames 2400 --every 60` |
| `cells` | GI 表面缓存：容量、占用、new / pending / ready / void、宽诞生；`--box` 给出盒内按法线轴分组的 eInd / 太阳可见度 / 反照率 | `--pose hall --settle 1200 [--box x0,y0,z0,x1,y1,z1]` |
| `timing` | 静止收敛后逐 scope GPU 耗时（24 帧，热身 8 帧） | `--poses hall,corridor --settle 300` |
| `motion` | 6 段平滑移动 + 甩镜时的整帧 / GI scope 耗时，每段后的缓存占用 | `--settle 600` |

通用参数：`--override id[,id]` 整次运行打开 Capture-only 开关（A/B 一个模块改动）；`--query gi=0` 等页面参数。

### 4.3 改画面的改动要带开关

模块内每项会改画面的改动，都在 `engine/src/devtools/CaptureOverrides.ts` 登记一个 `revert.<模块>-<改动>` 开关：打开时走改动前的路径，不打开时与生产路径逐字节相同。大考（V3）出现回退时，用 `--override` 逐项关掉、只复跑报错位姿归因，不重跑全量。

---

## 5. 复杂动态场景 & FSR3 连续视频时空对标（`video-parity.mjs`）

静态单帧 Cycles 对标无法暴露多源并发运动下的 GI 滞后、TAA 拖影、亚像素高频沸腾（shimmer / boiling）以及 FSR3 超分在去遮挡边界的颗粒崩解与高频糊化。`video-parity.mjs` 通过双遍确定性回放补齐这一盲区：

```
node tools/diagnostics/video-parity.mjs --case pg-seed-gi-lab --poses t1-specular-floor,t1-cornell --frames 36 --fps 60 --render-scale 0.67 --dynamics all --t2-samples 24
node tools/diagnostics/video-parity.mjs --metrics-only .local/diagnostics/video-<时间>
```

1. **第一遍（生产实时序列）**：在目标 `--render-scale`（如 `1.0` 原生 TAA、`0.77` FSR3 Quality、`0.67` FSR3 Balanced）下驱动连续相机样条轨迹与场景动态（`shutterAuto + movingBox + alcoveLightOrbit`），逐帧抓取显示分辨率 `linear_hdr` 并对齐内部分辨率深度与像素速度向量（`lib/resample.mjs`），统计运动重投影闪烁（`detectMotionShimmer`：`shimmerLog2Rms` 与正负交替翻转率 `signFlipRate`）。
2. **第二遍（逐帧冻结时间 `dt = 0` T2 原生参考序列）**：回到同一初始相位，在原生 `1.0x` 分辨率下开启全部 T2 零摊销开关；每推进 1 个物理帧（`dt = 1/fps`）即冻结世界时钟累积 `--t2-samples` 帧抖动超采样，生成无时间滞后、无超分混叠的逐帧真值（可选 `--cycles-every N` 导出关键帧做 T1 Cycles 绝对物理锚定）。
3. **ColorVideoVDP 真视频模式打分（`video-metrics.py`）**：将 `(T, H, W, 3)` 60 FPS 序列整体送入 `pycvvdp`（`dim_order="FHWC", frames_per_second=60`），同时激活人眼持续型与瞬态时域 CSF 通道，输出**视频 JOD**、**时域惩罚 $\Delta\text{JOD}$**（静态抽帧 JOD 减去视频 JOD）、逐帧 FLIP 曲线、**FSR3 动态清晰度保持率**，以及同步双画面慢放擦除播放器 `video-ab.html`。

---

## 6. 非网格效果（体积光雾 / 大气散射 / 天气湿滑表面）硬同步真值

针对无法直接靠静态网格三角形导出到 Blender 的参与介质与天气材质，`oracles/t0-analytic-volume.mjs` 提供两层硬同步基准：

- **T0 双精度解析/数值体积积分器**：内置均匀介质闭式解（`analyticUniformVolumeBeam`，用于自标定）与 IEEE-754 float64 步进积分器（`integrateVolumeRay` / `analyticVolumeImage`），支持指数高度雾、3D 体素密度场、各向同性 / Rayleigh / Henyey-Greenstein / Cornette-Shanks / 双瓣相位函数，以及基于场景三角形 BVH 的精确丁达尔体积阴影光束遮挡，不依赖引擎 Froxel 或时域历史近似。
- **Cycles 3D 体积密度场与湿滑 PBR 材质同步**：`exportVolumeGridForCycles` 将任意世界包围盒内的引擎介质采样为确定性 `eengine-t1-volume-grid-v1`（`.f32` 三维密度栅格 + `volume.json`）供 Cycles `Principled Volume` 1:1 消费；`effectiveWetSurfaceMaterial` 将动态雨水孔隙吸光变暗与水膜清漆层（`IOR = 1.333`）映射为标准 `Principled BSDF` 参数。


---

## 7. 硬件 Roofline（$T_{\text{floor}} / \eta$）、`0 Pass / 0 B` 与四腿 ABBA 自动门禁（`roofline-ledger.mjs`）

将 [统一性能与画质度量账本](../../docs/performance/README.md) 的物理公式与全生命周期考核（P1 / P2 / P4 / Break-Even / ABBA）固化为可执行代码门禁（退出码 `0 = PASS`，`1 = FAIL`，`2 = INVALID`）：

```
node tools/diagnostics/roofline-ledger.mjs audit --poses hall,atrium [--render-scale 0.67] [--motion] [--max-live-passes 20]
node tools/diagnostics/roofline-ledger.mjs zero-tax --features ao,sssr,gi,bloom
node tools/diagnostics/roofline-ledger.mjs abba --a-override revert.m5-ao --pose hall --frames 64
node tools/diagnostics/roofline-ledger.mjs offline <capture.json> --gpu gtx-1650-ti
```

- **P1 稳态逐 Scope Roofline 拆账（`audit` / `offline`）**：读取硬件 GPU 时间戳全量文档（`includeDocument: true`，不截断 Top-20；缺少 `timestamp-query` 直接判 `INVALID`，严禁拿 CPU 时间冒充），按目标显卡物理峰值（默认自 `.local/tools/toolchain-manifest.json` 识别 `GTX 1650 Ti 192.0 GB/s` 或 `RTX 2060 SUPER 448.0 GB/s`）与内外分辨率（自动区分 FSR3 内部分辨率 Pass 与显示输出 Pass）计算每项 Scope 的最小必需 DRAM 读写字节、算力/纹理物理下限 $T_{\text{floor}}$、极限效率 $\eta = T_{\text{floor}} / T_{\text{p50}}$，并按**可回收余量 `wasteMs = p50 - T_floor` 降序排列**，同时审计 FrameGraph 死瞬态资源、时域历史失效风暴与单队列未归因屏障间隙。
- **P2 动态甩镜长尾门禁（`audit --motion`）**：废除 `16.667 ms` 固定帧率及格线，专门考核高速甩镜/失效窗口下的帧分布尖刺比（`P99 / P50`、`Max / P50` 与绝对尖刺超额 `Max - P50`）。
- **P4 特性关闭态 `0 Pass / 0 B` 审计（`zero-tax`）**：依次关闭指定子系统并等待帧栅栏回收后，校验 `audit_framegraph` 中该子系统残留活跃 Pass 数为 `0` 且 `ResourceAccounting` 残留显存为 `0 B`。
- **串行四腿 `A1 → B1 → B2 → A2` ABBA 门禁（`abba`）**：对称抵消线性热漂移，双臂自身漂移 `> 5%` 自动判 `INVALID`，输出无偏净收益 $\Delta\text{ms} / \Delta\%$ 与逐 Scope 差值表至 `roofline.json` 与 `report.html`。
