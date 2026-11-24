---
id: validation
state: current
verifies:
  files:
    - package.json
    - engine/package.json
    - tools/test-node-known-failures.json
    - tools/gpu-oracle.mjs
    - tools/gpu-oracle/registry.mjs
    - tools/check-quick.mjs
    - tools/check-docs.mjs
    - tools/check-artifacts.mjs
    - tools/test-build.mjs
    - tools/test-node.mjs
    - tools/test-node-known-failures.json
    - validation/labs/host/host.mjs
    - validation/labs/gi-visual/gate.mjs
    - validation/labs/gi-visual/closure.mjs
    - validation/labs/architecture-reconstruction/run.mjs
    - validation/package.json
    - validation/src/runner/run-case.mjs
---

# 验证体系

测试规则只在本页维护。工作线文档、AGENTS.md 和各个 lab 的 README 只放链接，不复述。

## 1. 什么时候跑什么

| 时机 | 跑什么 | 加载真实场景吗 | 典型耗时 |
| --- | --- | --- | --- |
| **每次改动** | 编辑检查：`npm run check:quick`（单元逻辑另有 `npm run check:unit`，约 5 s，只跑 `engine/tests/unit`）（三处 typecheck + 文档检查）；改了着色器再加编译 oracle | 否 | ≤ 20 s |
| **一个单元 / 步骤完成** | 模块检查：本模块的 Node 测试和合同测试 + 本模块不加载真实场景的 GPU oracle（第 3 节） | **否** | 1–2 min |
| **工作线里程碑** | 闭合：只加载一次参考场景，在这一次加载里取完全部指标（第 4 节）。每条工作线在自己的文档里写明有几次闭合、各在什么时候 | 一次 | 约 5 min（目标） |
| **合流或发布**（只在明确要求时） | 资格：多场景、多设备、ABBA 交替测量（第 5 节） | 多次 | 10+ min |

规则：

1. **先推理，后测试。** 先读源码，把执行路径推演清楚（每帧流程、相机运动、异步事务和 pump），再改代码。不要"改一点跑一次"，不要"开始前跑一遍"。唯一的例外是重构前录等价性基线（第 2 节）。
2. **实验不靠浏览器场景测试。** 要比较几个变体，就在合成场景里、同一个页面里 A/B 交替测量，只看相对差异。
3. **计时数字不能作为设计依据。** 同一份 WGSL 换一种写法，编译结果就可能差一倍（GI W6 S3：trace 3.8 vs 1.65 ms）。方案靠推演代码来定，计时只用来验收；每次计时记下着色器哈希、Chrome 和驱动版本。
4. 超过 1 分钟的命令先说明预计耗时，放后台跑；GPU 任务严格串行；跑完马上汇报；出现新的回归先停下汇报，不要自己连续排查。

## 2. 按改动类型选证明方法

| 改动类型 | 证明方法 | 说明 |
| --- | --- | --- |
| 输出不变的重构（拆 kernel、改数据布局、调整管线衔接） | **等价性**：冻结状态、固定 serial 和随机种子，回读中间产物和输出，跟基线逐值对比 | 结果是确定的，只跑一次。基线要在动手前用当前代码录好 |
| 有解析真值的数值 | 解析场景 oracle | 如 `gi-sun-bounce`：能量、颜色和可加性有硬阈值 |
| 会改变画面的算法（采样、时域、降噪） | 合成场景：数值有限、能量守恒，看前后相对变化 | 绝对效果在闭合时看 |
| 生命周期、竞态、ABI | Node 合同测试和单元测试 | 加上 Fake GPU 覆盖不到的真实 GPU 生命周期 oracle |
| 性能 | 合成场景、同一页面 A/B 交替，看相对比值 | 绝对数值只在闭合时测 |

## 3. 编辑检查与模块检查

- **编辑检查**：`npm run check:quick`（单元逻辑另有 `npm run check:unit`，约 5 s，只跑 `engine/tests/unit`）（`tools/check-quick.mjs`）。`engine` / `validation` / `examples` 三处 typecheck 并行、增量，未改动时约 4 s，首次或大改约 15 s；之后跑 `tools/check-docs.mjs`，检查文档的 `state`、`verifies.files` 路径和相对链接。
- **构建测试产物**：`npm --prefix engine run build:test`。Node 测试和 GPU oracle 读取 `engine/.test-dist`，不会隐式重建；改了 `engine/src/` 后必须先跑这一步。源码身份没变时会直接跳过，`node tools/test-build.mjs --force` 强制重建。
- **定向 Node 测试**：`node --test engine/tests/<dir>/<file>.test.mjs`，一律**在仓库根目录**执行（部分合同测试按根相对路径定位 `engine/tools/*`）。
- **GPU oracle**：`node tools/gpu-oracle.mjs <name>`，`--list` 列出全部条目（登记在 `tools/gpu-oracle/registry.mjs`）。**会加载真实场景 release（`.local/assets/<scene>/release.json`）的 oracle 不算模块检查，只在闭合时跑。**
- **全量 Node 测试**：`npm run test:node`（约 25 s，单个测试超时 90 s），对照 `tools/test-node-known-failures.json` 判定。退出码 0 表示没有清单外的失败；1 表示有新失败，或者清单里有条目已经通过（删掉它）。`--all` 连 `skip` 项一起跑；`--update-known` 按本次结果重写清单，只在失败分类确认后使用。
- **基础设施自检**：`npm run test:infra`（registry 校验 + `validation` tests + `tools/tests`）。

**GI 模块检查清单**：

| 检查 | 命令 | 场景 |
| --- | --- | --- |
| 着色器编译 | `node tools/gpu-oracle.mjs gi-v3-screen-shaders` | 无（约 3 s） |
| 世界端追踪、光照、体素、世界 | `gi-v3-trace`、`gi-v3-lighting`、`gi-v3-voxel`、`gi-v3-world` | 合成 |
| 太阳反弹（解析真值） | `gi-sun-bounce` | 合成，改世界端或光照时跑 |
| 画质定量（漏光、薄墙、MASK） | `gi-quality` | 合成 |
| 屏幕追踪等价性（射线逐条对比冻结参考） | `gi-screen-equivalence` | 合成房间（约 1 min）；参考快照在 `fixtures/gi-screen-reference.mjs` |
| 运动稳定性（probe 历史被拒比例、D 闪烁：同一像素 / 重投影到同一表面点） | `gi-screen-motion` | 合成柱廊（约 2 min），只做版本间的相对比较 |
| 光照突变恢复（太阳仰角突降 30° 后，剩余误差降到突变量 10% 以内的帧数；目标 ≤ 30 只报告，超过 60 帧才失败） | `gi-light-change` | 合成房间（约 1 min） |
| 运行时开关 GI（关 90 帧再开，每帧提交成功、不编译任何材质程序） | `gi-toggle` | 合成房间（约 1 min） |
| ~~`gi-v3-screen`、`gi-v3-sponza`~~ | 加载完整 Sponza，**归入闭合** | Sponza |

## 4. 闭合

GI 的闭合：`node validation/labs/gi-visual/closure.mjs --label=<名称> [--baseline=.local/audit/gi-closure/<上一次闭合>]`，约 6–9 min，只加载一次 Sponza，结果写到 `.local/audit/gi-closure/<run>/summary.json`。规定顺序：

1. 静止性能窗口（arcade 机位，128 帧，devtools 时间戳，按 pass 统计）：预热后世界已经稳定，这时测最干净。
2. 参考导出（arcade / atrium / gallery，整体 + 太阳 / 天空分项）；CPU 路径追踪参考随后在后台计算。
3. 天空可见度（体素 / 网格，probe 射线 / CPU 体素步进）。
4. 先把推移、摇镜两条路径各走一遍、不测量（让沿途的 GI 世界和 VSM 页就位），再等 D 收敛后测静止 CV。
5. 推移 / 摇镜闪烁；第 4、5 项各测两遍，两遍的差值就是这次会话自身的测量噪声。
6. 实时走动（回廊 1.4 m/s、中庭 3 m/s，各 10 s）：每个 rAF 渲染一帧，位姿按真实时间推进。记录实际出帧率（`frame_count` 增量）、长帧（出帧间隔 > 2.5 个 vsync，即卡住 3 个以上 vsync）和期间 GI 源目录的重建次数与原因。闭合之前只测静止和固定路径的重投影闪烁，抓不到主线程卡顿造成的掉帧。最后测运行时切换 GI。

计时：lab 的 Chrome 参数里带 `--enable-webgpu-developer-features`（`lab-host` 的 `CHROME_ARGS`、`architecture-reconstruction`），GPU 时间戳不量化。和这之前的逐 pass 数字比较时，见[性能基线](performance/README.md)「计时注意：Chrome 时间戳量化」。

判定分两部分。**回归**：跟 `--baseline` 指定的上一次闭合比（没给就用写在脚本里的 W6 S1 门禁值），稳定性指标的容差会加上本次会话的测量噪声；这部分必须通过。**目标进度**：只报告数值和与目标的差距，不判失败。

不同测量流程得到的数字不能直接比较：旧流程记录的静止 CV 是 0.044、闪烁 17%，而闭合会话测 S3 之前的代码是 0.066、22.8%。换流程后，要先用旧代码在新流程下跑一次校准，作为基线。旧的 `gate.mjs` 每一步都单独加载场景（一次门禁加载 4–6 次），而且固定连 Dungeon 一起跑，GI 的闭合不再使用它。

## 5. 资格（合流 / 发布）

- 性能：`node validation/labs/architecture-reconstruction/run.mjs --scene=<sponza|dungeon|bistro> --target="GTX 1650 Ti" --frames=128 --warmup=60 [--host]`，固定构建、设备、分辨率、质量档和预热窗口，同条件串行 ABBA 交替测量。
- 集成：`npm --prefix engine run build` → `npm --prefix validation run validate:registry` → `npm --prefix validation test` → `node validation/src/runner/run-case.mjs <case-id>`。
- 画面：`node validation/labs/gi-visual/run.mjs --scene=<scene>`（完整运行约 12 min），参数见 [gi-visual README](../validation/labs/gi-visual/README.md)。
- 分发包：`npm --prefix engine run test:distribution`。格式与风格：`npm run format:check` · `npm run style`。

浏览器 lab 可以复用常驻宿主：`node validation/labs/host/host.mjs start|status|stop`（Vite 与 Chrome 常驻，空闲自动退出；每次运行仍新开标签页、重新加载场景）；`EENGINE_LAB_HOST=off|require` 强制冷启动或要求必须有宿主。宿主和冷启动的测试**不要同时跑**，同时跑会导致 Device lost。

## 6. 待建（GI W6 测试体系改造）

已完成：`gi-screen-equivalence`（屏幕追踪等价性：每个采样帧先复制 probe 网格，再在同一命令缓冲里用冻结的屏幕模块快照跑一遍追踪阶段，逐条对比射线；快照在 `engine/tests/oracle/fixtures/gi-screen-reference.mjs`，有意改变射线输出的步骤落地后重新生成并改标签，重构必须保持完全一致）；`gi-screen-motion`（运动稳定性）；`closure.mjs`（只加载一次的闭合会话，回归与目标进度分开判定）。

还有一个已知的测量问题：静止 D 的 CV 在 600 帧内经常不收敛，同一会话两次测量能差 0.017。在改进之前，CV 只能用来判断量级。

| 项 | 内容 |
| --- | --- |
| 合成屏幕 fixture 的运动与计时 | `gi-screen-equivalence` 的合成房间（墙根、柱子边缘、细杆、半顶棚）已有；还缺一段固定的相机运动（S4 的闪烁检查）和同页 A/B 计时 |
| 诊断脚本归档 | `r0.mjs`、`r0-gather.mjs`、`gi-check.mjs`、`noise-split.mjs`、`sky-audit.mjs` 移到 `gi-visual/diag/`，不进任何流程 |

## 7. 已知基线（2026-11-20，Windows 本机，`npm run test:node`）

已知失败 122 项：`env:native-cooker-temp` 5、`env:node-worker` 3、`env:upstream-geometry` 3、`flaky` 2、`stale:geometry-product` 78、`stale:retired-module` 2、`stale:retired-shader-text` 3、`stale:web-cooker-abi` 10、`timeout` 3、`unclassified` 13（明细见清单）。`env:*` 是本机缺环境（第 8 节），`stale:*` 是测试落后于现役 Owner，应随 Owner 迁移或删除，不放宽断言。`tools/tests` 另有 4 项同类环境失败（TEMP 权限、子进程超时、未配置上游源码根）。`validation` tests 15/15 通过。

## 8. 外部环境前置条件

- **离线原生 Cooker 测试**：需要已构建、且能加载运行时 DLL 的原生 cooker（`npm --prefix engine run build:native-cooker`；Windows 报 `3221225794 / 0xC0000142` 表示运行时 DLL 不在 `PATH`）。
- **原生编译器**：C++ oracle 用 `-std=c++20`，需要 GCC 10+ / Clang 10+（Windows 上 MinGW g++ 8.1 不够，可用 llvm-mingw，`CXX` 指向其 `clang++.exe` 并把它的 `bin` 放进 `PATH`）。仓库目录带低完整性标签时，从仓库里启动的工具写不了文件：用 `node engine/tools/stage-native-tools.mjs` 并设置 `EENGINE_NATIVE_TOOL_DIR`。
- **上游 Nyx 对照测试**：需要设置 `UPSTREAM_GEOMETRY_SOURCE_DIR`，指向固定的上游检出目录。
- **视频 / 图像感知指标测试**：需要 `PATH` 里有 `ffmpeg`。
- **浏览器 Dedicated Worker 流式测试**：Node 没有浏览器 `Worker`，相关路径由真实浏览器 GPU oracle / Validation Case 覆盖。

## 9. 失败处理与有效证据

- **先分类，再处理**：遇到失败先分清是生产回归、测试过时、环境缺失还是退休 ABI。不要通过放宽断言、吞异常、用 Fake GPU 冒充真实 GPU 或跳过失败来制造通过率。
- **随 Owner 迁移断言**：退休旧 ABI 时，把还有效的语义断言迁移到新 Owner，删除没有生产消费者的旧表示测试。
- **如实表述**：`validate:registry` 通过只说明清单合法，不代表 GPU 用例通过；局部 oracle 通过不能外推为整机 60 FPS 或全场景画质达标；数值 oracle 通过不代表画面正确。
- **证据目录**：宿主协议见 [browser-harness](specs/browser-harness.md) 与 [validation-case](specs/validation-case.md)；原始诊断产物默认写到 `.local/validation/`，不纳入 Git。
