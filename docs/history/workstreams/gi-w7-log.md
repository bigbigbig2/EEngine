---
id: workstreams/gi-w7-log
state: history
verifies:
  files:
    - docs/workstreams/gi-w7.md
---

# GI W7 施工日志

只追加。当前状态见 [GI W7](gi-w7.md)。

## A–C：表面缓存、probe 稳定化、像素时域（2026-11-21）

- A1/A2：reconstruct 写半分辨率表面缓存（rgba32float：reverse-Z 深度、oct 法线、probe 置信度），降噪和时域读缓存，不再每次从深度重建；新 binding geometry = 10、geometryOutput = 11。
- B1–B3：probe 滤波按累积次数加权；无历史 probe 用相邻 probe 初始值（当时还有体素初始值，见 P0-3）；新 probe 压低 L2。
- C1：像素时域按置信度放宽裁剪框、降低混合权重。
- 闭合 `w7-abc`：GI 2.29 ms、整帧 P95 18.0 ms，回归判定全部通过。

## 录屏分析一：白块、棋盘格、整片忽明忽暗（2026-11-21）

- 白块：天空镜面反射由 probe 天空可见度控制，可见度没有像素历史；未构建 brick 的射线被当成天空，同时让 D 偏亮偏蓝、可见度偏高。
- 棋盘格：reconstruct 不区分 probe 新旧；`filter_far` 步长 2 只在同一交错相位内平均。
- 体素初始值让走廊变差（3 m/s：W6 0.86–0.89%，加体素初始值 1.26–1.41%，去掉 0.83–0.88%）。
- 改动：P0-1（降一级续追，仍未知标 `worldUnknown`，SH 用已知射线均值、可见度排除；世界 gather 用体素自身估计）、P0-2（可见度像素历史，visibility 双缓冲，binding 12）、P0-3（删除体素初始值）、P1-1（reconstruct 加权，`filter_far` 步长 3）、P1-2（2×2 块内顺序按块哈希打乱）、P1-3（TAA reactive 0.5 → 0.25）、P2（建造窗口沿运动方向提前 1 brick）。
- 新调试视图 `gi-unknown-rays`、`gi-probe-confidence`。`gi-screen-motion` 摇镜 0.0066 → 0.0056，`gi-light-change` 27 帧；等价性快照 `W7 P0-1/P1-2`。

## 录屏分析二：块状亮斑与 F1–F4（2026-11-21）

- 录屏里未构建 brick 射线≈0，P0-1 不是白块消失的主因（更可能是 P0-2）；P2 看不出作用，撤回。
- 块状亮斑在 D 里：单条射线穿拱洞打到阳光，新 probe 原样显示并被滤波扩散；移动时 probe 历史在掠射面上大面积匹配失败；低置信度把首帧值锁约 25 帧。
- 改动：F1（射线贡献钳制 8 倍稳健均值 + 滤波 Karis 权重）、F2（历史 / 初始值容差按 probe 在表面上的间距）、F3（像素历史长度，visibility b 低 5 位，混合权重 ≥ 1 / 帧数）、F4（细几何可见度 13×13，再退回最近 probe）。
- `gi-screen-motion` 摇镜 0.0082 → 0.0062，`gi-light-change` 26 帧。
- 修复引擎 bug：`GiVoxelWorld.bindSnapshot` 的 aborted 回调没有释放未提交命令新建的 binding 缓冲，累积后报 "world store segment parameters exceeds the admitted owner bytes"；`GiGpuOwner` 新增 `releaseUnsubmitted`。

## 远处闪烁：F6–F7（2026-11-21）

- 读代码：probe 落在带 TAA 抖动深度的固定像素上，远处 2–5 px 宽的柱子随抖动在前景 / 背景间切换，历史反复重置；远处 probe 覆盖面积大、历史上限只有 8 次。
- F6：每 tile 4 个固定候选像素，取第一个不在深度边缘上的（3×3 十字深度二阶差分）。F7：历史上限 8 m 内 8 次，到 24 m 线性到 24 次（光照事件仍降到 2）。
- 合成场景没有远处细几何，`gi-screen-motion` 不变（摇镜 0.0064 / 0.0060），只证明没有回归；快照 `W7 F6`。

## 走动测试与 B4（2026-11-21 / 22）

- 会话内走动脚本（`.local/tmp/gi-walk.mjs`，有头，1080p，1.4 m/s，上层走廊 / arcade 两条路径，每个变体同一次加载里重放同一路径，对比同点静止画面）。
- 系统在连续 1.5 h 高负载测试后崩溃（事件 2004 ×6：vmmem 4.3 GB + 两个 Chrome 各约 2.3 GB）。之后的规则：一次一个测试、几分钟；可用内存 ≥ 4 GB 开始、≥ 3 GB 运行，显存 ≤ 3.4 GB。
- B4：每帧追两批交错相位（q、q + 2），容量 traceBatches = 2，1080p 146,880 条射线 / 帧。上层走廊移动出错像素 6.0–6.8% → 4.1%；GI 3.47 ms、整帧 P95 19.5 ms。
- arcade 逐项关掉稳定化子功能都变差，钳制除外：钳制 8 倍是近处游动的主因（最终画面噪声 23.6 / D 20.6；16 倍 20.6–23.4；32 倍 19.2；不钳制 18.5）。

## 钳制撤回与 1080p 复核（2026-11-22）

- 模块检查（B4 + 钳制 32 倍）：`gi-screen-motion` 摇镜 0.0080 → 0.0040、推移 0.0030 → 0.0019、静止 CV 0.0072 → 0.0068；`gi-light-change` 23 帧；`gi-toggle`、`gi-sun-bounce`、`gi-v3-lighting`、`test:node` 通过。
- 走动（1080p）：上层走廊最终画面噪声 稳定化全关 8.7、32 倍 8.5、不钳制 7.3；arcade 32 倍 19.1 / 20.5、不钳制 17.0 / 16.0。钳制默认关闭。
- 实时录屏 arcade（62 FPS）：D 单帧变亮小块 33.9 → 24.3 / 帧、变暗 7.5 → 3.1；剩下的集中在 alpha 镂空植被，其余是阳光照亮的细边缘扫过。
- arcade 走动时比同点静止亮约 10–20%，稳定化全关时一样，记入待验证问题。

## 清理开发开关（2026-11-22）

- 删除 `probeStabilization`、`motionStabilization`、`stabilizationAlphaScale`、`unknownAsSky`、`traceBatches`、`probePlacement`、`farHistory`、`devDisable`、`fireflyRatio` 和射线钳制代码；新 probe 混合系数改为着色器常量 `GI_FRESH_ALPHA_SCALE = 0.25`；`reserved.yzw` 不再使用；`giScreenTracedSlot` 去掉选项参数。
- 验证：先让 CPU 照旧写入旧标志位（29, 1, 0.25），等价性对 `W7 B4` 快照 exact；再清零、重生成快照 `W7`，exact。
- `gi-screen-motion` 恢复单路径（摇镜 0.0045、推移 0.0022、静止 CV 0.0074、平均 D 0.2978：去掉钳制后能量回到稳定化全关时的 0.2977）；`gi-light-change` 29 帧；`gi-toggle`、`gi-sun-bounce`、`gi-v3-lighting`、`gi-v3-screen-shaders`、`test:node`、`check:quick` 通过。
- 过程问题：后台检查脚本的开始门槛写成了 3.5 GB，`gi-light-change` 在可用内存 3.6 GB 时开始（规则是 ≥ 4 GB）；发现后停掉脚本，等内存回到 4.1 GB 以上再逐个跑剩下的检查。

## W8：相机运动下的结构性闪烁（2026-11-22）

- 录屏 `20261122_130630` 分析：静止时画面帧间差约 0.1/255，闪烁只在运动时出现；D 视图里是 probe 尺度的斑块和细几何亮段，另有自动曝光造成的整体明暗变化（录屏里约 40%，不属于 GI）。
- 读代码找到的原因：B4 后一半 probe 是上一帧追踪的，但重建按当前 tile 下标双线性插值；probe 随屏幕滑动、历史沿轨迹继承；D 时域 3×3 min/max 框在低频 D 上近乎零宽；体素太阳阴影随视角选 clip 级别、非常驻页当全亮且直接光变化立即替换；细几何在几种支撑间切换。
- 改动：`probe_reproject` / `cache_store` 两个新 pass（scope 305 / 306），原始网格双缓冲，侧缓存，按投影位置加权的重建与滤波，基于 probe 矩的方差裁剪，体素 coarse 页太阳阴影与 provisional 标记，`shadow.y` 光照事件标志。设计参照 AMD GI-1.0 屏幕缓存，未移植代码。
- 测试与工具跟随：`gi-screen-motion`、`gi-v3-screen`、`sky-audit`、`ref-page`、Sponza `motion-probe` / `flicker-probe` 改读 `GiScreen.rawGridRegion`；`gi-screen-equivalence` 增加按 tile 派发的阶段、hit 队列按 `capacity.workBytes`；等价性快照按本步重生成为 `W8`（射线输出有意改变）。
- 验证：`check:quick` 通过；`build:test`；`test:node` 无清单外失败（pass 991 / known 164 / new 0）。GPU oracle 未跑：可用内存约 2.5 GB，低于开始门槛 4 GB。浏览器效果由用户观察。
- 已知限制：coarse 页所在 clip 级别仍会在窗口移过体素时切换；侧缓存按深度选格子大小，深度跨过 2 的幂时会查不到；被保留的 probe 一旦被遮挡就会丢弃，重新出现时只能从侧缓存（仅细几何）或邻居先验恢复。

## W8 P0：走动卡顿（GI 源目录重建）与测量工具（2026-11-22）

- 定位：`GiWorld.prepare` 新增重建计数与原因（`globalIlluminationEvidence().prepare`）。回廊走动的重建全部由 demand 版本变化引起（view + source），几何签名和材质版本都没变。
- 改动：
  - `GiWorldDemand`：窗口加 0.25 个 brick 的滞回，头部上下晃动、来回跨越边界都不再改版本；按 level 窗口缓存 brick，按 ring 分桶排序，不再整体排序。
  - `geometryQueryDomain`：不再为每个值新建 typed array。
  - `GiBrickPool`：目录逐元素写入；新建采集、重建之前各让出一次主线程。
  - GI evidence 的 `screenPasses` 改为实际值。
- 工具：lab 的 Chrome 加 `--enable-webgpu-developer-features`；Sponza 面板的 FPS 和 CPU 只统计出帧的调用；闭合加第 6 步实时走动（长帧 > 2.5 个 vsync）和显卡检查（不是独显就停）。
- 验证：
  - Node 微基准：采集 27 → 3 ms，domain 7.9 → 2.0 ms，晃动 100 帧的版本变化 31 → 0。
  - `test:node` 无清单外失败。
  - 走动实测数字见性能基线 2.2f。
- 没完成：闭合 `w8-p0` 在第 301 s 浏览器被关掉，走动这一步没测到；该次静止 D CV 0.137（W7 约 0.07），待查。

## 性能：NativeSurface 分解、降内部分辨率（2026-11-22）

- 背景：Sponza 中庭静止整帧约 20.7 ms，NativeSurface（193）约 6.9 ms 是最大项。先按研究报告做验证，再决定改什么。
- 诊断（`a5de9434`，数字见性能基线 2.2g / 2.2h）：
  - 关浏览器边界检查（robustness）没有收益，Surface 程序里没有会被拖慢的数组，只有 1 个会被加计数器的循环。
  - 材质段的 VT 采样共约 2.4 ms；反馈频率、两级 mip、各向异性三项合计只有约 0.4 ms，剩下是"常量 → 页表 → 物理页"依赖链本身。
  - "完全不写反馈"看起来省 1.1 ms，但截图清晰度降 28%，是页面退化，不能用。
  - 方向光 resolve 合回 193：架构评审早有结论（W3 只省约 0.3 ms），这次没做。XeGTAO 改小 guide 估算只省约 0.06 ms，没做。
- 改动（`a1b6a45f`）：
  - 材质 VT 采样加 mip bias，降分辨率时按输出像素选 mip。
  - Sponza 加 `?renderScale=`。
  - 修复 unlit 材质在 Final Pixel + GI 下着色器编译失败。
  - FSR3 Accumulate 每像素只读一次曝光值。
- 结果（性能基线 2.2i）：0.75 档整帧 15.3 ms、0.67 档 13.3 ms（原生 20.7 ms），加 bias 后静止清晰度为原生的 95–101%。Sponza 默认仍为原生，避免改变闭合与基线。
- 闭合 `2026-11-22T10-41-32.952Z-mipbias`（基线 w8-p0b）：除"回廊走动长帧 14 / 10 s（上限 13）"外全部通过。这个指标把 GPU 受限时 2 / 3 个 vsync 的交替算成长帧，已知不准（见 2.2f 之后的记录），这次不当作回归。
- 测量注意：页面刚加载时 GI 可能有一段时间只在约 1/3 的帧里运行，整帧会偏低 3–5 ms；`.local/tmp/perf-surface.mjs` 现在会重采这种采集。GI 为什么在这段时间不活跃还没查（`GiRenderer` 的 active 条件：world ready 且 lighting 匹配）。
- 没解决：`native-surface-frontend-production` oracle 报 "Production Surface did not encode"，`fsr3-native-aa-quality` 报 FrameGraph 读未定义资源，提交前后相同，未查。运动画质（鬼影、细线闪烁）没有量化。
