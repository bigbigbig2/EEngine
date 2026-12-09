---
id: audits/baseline-2026-12/m02
state: history
---
# M02（L0）：冷启动、流式加载、CPU/Dawn 步调与 VRAM 浸泡深度体检报告

> **体检模块**：`M02`（L0 运行时与资源生命周期层） · **基线提交**：`42ed4b4d` · **综合评级**：**`FAIL`**（`simready-warehouse` 35.7 s 首帧延迟 + 60 s 时 GI 仍未就绪；三景均发生 7–20 次冷启动历史重置风暴；V8 GC 热循环高频分配；仓库 90 s 浸泡净涨 `+49.4 MiB`；存在 `GiWorldSdf.ts:479` 未等 GPU Fence 即销毁缓冲的 UAF 隐患）
> **原始数据档案**：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/scene-{simready-warehouse,sponza,bistro-texture-compression}/`

---

## 1. 模块职责与源码 Owner 清单

| 子职责 | 源码 Owner | 关键职责 |
| :--- | :--- | :--- |
| **视口/缩放/帧观察与主循环** | [RendererCore.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts)（`captureObservation`, `renderFrame`, `releaseScene`） | 默认视图晋升、内部分辨率缩放、每帧编码准备与场景释放事务 |
| **时域历史状态机** | [TemporalHistoryRegistry.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/temporal/TemporalHistoryRegistry.ts) | 跟踪 `color` (`output-full`) 与 `identity` (`internal-full`) 历史寿命、重置计数与原因 |
| **显存账本与 GPU 退休回收** | [ResourceAccounting.ts](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/ResourceAccounting.ts)、[GPUStagingBufferAllocator.ts](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GPUStagingBufferAllocator.ts)、[GiGpuOwner.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiGpuOwner.ts)、[GiWorldSdf.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiWorldSdf.ts) | 实时 `liveBytes` / `retiredBytes` 统计、Fence 栅栏后安全销毁 |
| **流式冷启动与场景入口** | [simready-warehouse/main.ts](file:///d:/code/EEngine%20-%20副本/examples/integrated/simready-warehouse/main.ts)、[sponza/main.ts](file:///d:/code/EEngine%20-%20副本/examples/integrated/sponza/main.ts)、[bistro-texture-compression/main.ts](file:///d:/code/EEngine%20-%20副本/examples/integrated/bistro-texture-compression/main.ts) | Cooked 资产加载、预热、初始化控制与渲染循环驱动 |

---

## 2. 检测配置与对照实验

| 检测项 | 测试场景与参数 | 采集手段 |
| :--- | :--- | :--- |
| `M02-1` 冷启动 `0s → 60s` 全时间线 | `simready-warehouse` (`0.67×`), `sponza` (`1.0×`), `bistro` (`1.0×, geometryMiB=512`), `960×540` | ECP v2 按 `0/2/4/6/8/10/15/20/30/45/60s` 采样帧数/显存/GI/VT/细化阶段 + `t=0/10/30/60s` 截图 |
| `M02-2` 历史重置风暴溯源 | 三大综合实景 | `arch.audit_framegraph` (`temporal.histories`, `historyStorms`) + 源码逐行调用链对账 |
| `M02-3` CPU / Dawn / V8 GC 步调 | 三大综合实景（含机位切换与稳态渲染） | Chrome CDP Perfetto Trace (`gpu.dawn, v8, toplevel, devtools.timeline`) + `perfetto-trace-audit.py` |
| `M02-4` 多区漫游 + 视图切换 VRAM 浸泡 | `warehouse`（90 s）、`sponza`（45 s）、`bistro`（45 s） | 循环切换全部官方机位 + 周期切换 `base-color`/`shading-normal`/`vt-fallback` + `arch.vram_snapshot` |

---

## 3. 架构规格体检结果（支柱 A）

### 3.1 `internal-resize` 历史重置风暴的精确 1 行源码根因（`M02-2`）

三大实景**全部触发了 `historyStormCount = 2`（硬 FAIL，红线为冷启动总重置 `≤ 2` 次）**：
- **`simready-warehouse`**：`color = 10 次`（末次原因 `internal-resize`）、`identity = 8 次`（末次原因 `internal-resize`）
- **`sponza`**：`color = 13 次`（`explicit`）、`identity = 7 次`（`initial`）
- **`bistro-texture-compression`**：`color = 20 次`（`explicit`）、`identity = 14 次`（`initial`）

**实锤 1 行源码 Bug（[RendererCore.ts:4054](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L4054)）**：
1. 在 `captureObservation()` 的 [RendererCore.ts:4016](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L4016) 中，代码正确识别了 `view === this.defaultView || (!this.defaultView && view === this.pendingDefaultView)`；
2. **仅 38 行之后的 [RendererCore.ts:4054](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L4054)** 却漏掉了 `pendingDefaultView`：
   ```ts
   const scale = view === this.defaultView ? this.resolutionScale : (view.options.renderScale ?? 1);
   ```
3. 导致所有采用 `renderScale < 1` 的场景（如仓库 `0.67×`、Sponza 默认 `0.75×`、Bistro 默认 `0.67×`）在**第 0 帧以 `scale = 1.0 (960×540, Native TAA)` 渲染**；第 0 帧提交完毕在 [RendererCore.ts:6424](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L6424) 晋升 `defaultView` 后，**第 1 帧瞬间从 `960×540` 剧烈跳变到 `640×368 (TSR Upscale)`**，触发整套历史纹理销毁、`extentRetirement` GPU Fence 停顿与二次 FrameProgram/FrameGraph 全量重编译！
4. 叠加 [TemporalHistoryRegistry.ts:344-353](file:///d:/code/EEngine%20-%20副本/engine/src/render/temporal/TemporalHistoryRegistry.ts#L344-L353) 在 `state.valid` 已为 `false` 时仍无条件递增 `invalidationCount`，以及初始化阶段 `setVsmSettings()` / `applyWarehouseMood()` / `environmentSourceKey` / `aoKey` 的连续重复失效，精确累加出 `color = 10, identity = 8`（`bistro` 更是因天气/灯组初始化回调多达 `color = 20, identity = 14`）。

### 3.2 显存生命周期与 GPU 安全红线隐患（`M02-4` 源码实锤）

1. **未等 GPU Fence 的缓冲 Use-After-Free 隐患（P0 稳定性红线）**：
   - [GiWorldSdf.ts:477-494](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiWorldSdf.ts#L477-L494)：当 `giBuildWorldSdfAssetDirectory()` 异步完成回调触发时，第 479 行**直接同步调用 `this.directory?.destroy()`**（立即销毁 `directory`/`index`/`pages` 三个 GPU Buffer），**完全未等待正在飞行的命令队列 Fence，也未标记 `setRetired(true)`**！
2. **显存账本漏算 12.01 MiB 且漏标 `retired`**：
   - [GiWorldSdf.ts:324-327](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiWorldSdf.ts#L324-L327) 的 `byteLength` 漏加了 `fineAtlas`（6 MiB）+ `coarseAtlas`（6 MiB）+ `dynamicMaskBuffer`（8 KiB），导致 `gi.worldBytes` 比实际少报 **12.008 MiB**；且 `GiWorldSdf.retire()`（L741–761）从未调用 `accounting.setRetired(handle, true)`。
3. **非致命队列错误下的永久泄漏锁死**：
   - [GiGpuOwner.ts:148, 181-184](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiGpuOwner.ts#L148)：每帧串联 `this.fences = Promise.all([this.fences, fence]).then(...)`，一旦单帧 fence 被拒，永久置位 `this.poisoned = true`，后续 `collect()` 拒绝销毁任何缓冲直到 `device.lost`。
4. **`releaseScene()` 异步竞态**：
   - [RendererCore.ts:3269-3276](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L3269-L3276) 当 `runtime === null` 时走 `effects.destroy()`，内部 `this.gi?.retire()` 未被 `await`，导致调用方误以为显存已清空时 GI 缓冲仍在驻留。

---

## 4. 极致性能体检结果（支柱 B）

### 4.1 三大综合实景 `0s → 60s` 冷启动与收敛全时间线（`M02-1`）

| 场景 | 首帧就绪耗时（达 f≥2） | 首帧显存 | VT 完成耗时 | 几何细化状态 (`t=60s`) | **GI `worldReady` 耗时** | `t=60s` 帧数 / 显存 | 评级 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`simready-warehouse`** | **`35.70 s`（极慢!!）** | `500.4 MiB` | `~45.0 s` (`vtPend: 13→0` 在 60s) | **`refining`（60s 仍未收敛!!）** | **`> 60.0 s`（60s 仍为 `false`!!）** | `1,090` / `505.6 MiB`（随后涨至 `675 MiB`） | **`FAIL`** |
| **`sponza`** | `11.95 s` | `143.6 MiB` | 启动即全驻留 | `view-settled` | **`20.01 s`**（`144→224 MiB`） | `3,386` / `223.9 MiB` | `WARN` |
| **`bistro-texture-compression`** | `15.68 s` | `340.6 MiB` | 启动期快速收敛 | `view-settled` | **`45.00 s`**（`341→504 MiB`） | `2,615` / `504.2 MiB` | **`FAIL`** |

> **关键因果解释（直击用户最痛症状“仓库打开前 1 分钟惨不忍睹”）**：
> 在 `simready-warehouse` 上，打开后前 **35.7 秒** 卡在资产首包加载与 718 张 AVIF 虚拟纹理冷启动解码（AVIF 每帧上限仅 4 张 SuperTile / 32 页，详见 M04）；进入首帧（`t=35.7s`）时画面全是低模模糊块（见下方第 6 节截图对比）；直到 `t=45~60s` 几何与 VT 才逐步清晰，但 **`GI worldReady` 在第 60 秒时依然是 `false`**（直到第 65–80 秒 `GI/world SDF` 与 `GI/query candidate` 后台构建完毕后画面才有漫反射间接光），直接完美复现了用户体感“前 1 分钟极差、1 分钟后才略好转”！

### 4.2 三大综合实景 Chrome CDP Perfetto CPU / Dawn / V8 GC 剖析（`M02-3`）

| 指标 | `simready-warehouse` | `sponza` | `bistro` | AAA 门禁 | 评级 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| 采样 rAF 帧数 / 总事件数 | `343` / `184,713` | `149` / `40,602` | `401` / `151,097` | — | — |
| rAF `p50 / p95 / p99 / max` | `0.15 / 4.92 / 6.89 / 15.82 ms` | `2.15 / 3.76 / 5.23 / 9.33 ms` | `0.17 / 3.72 / 5.73 / 16.00 ms` | `p95 ≤ 4.0, p99 ≤ 8.0` | `WARN` |
| 引擎实测 `hostAttemptWallMs p50/p95` | **`10.66 / 13.39 ms`** | `4.16 / 5.10 ms` | `4.51 / 6.35 ms` | 稳守 60 FPS 主线程余量 | **`FAIL`(仓)** |
| **V8 GC 事件数 / 累计耗时** | **`273 次 / 732.3 ms`**（总桶 `1,514 次 / 815.9 ms`） | `14 次 / 16.4 ms` | **`134 次 / 527.6 ms`**（总桶 `726 次 / 562.2 ms`） | **GC 占比 `< 1%`** | **`FAIL`** |
| **Dawn 编码提交总耗 (`dawn_encode_submit`)** | `10,944 次 / 5,604.6 ms` | `6,176 次 / 1,341.6 ms` | `11,539 次 / 5,471.9 ms` | 减少小对象提交 | **`FAIL`** |
| 稳态期同步 PSO 编译 | `0 ms`（稳态无同步卡顿） | `0 ms` | `0 ms` | `≤ 8 ms` | `PASS` |
| 长帧首要归因（Top 3） | `js_main_thread` (`15.8 ms`)、`dawn_encode_submit` (`12.5 ms`) | `js_main_thread` (`9.3 ms`)、`dawn_encode_submit` (`5.2 ms`) | `dawn_encode_submit` (`16.0 / 9.3 / 6.3 ms`) | 无 `> 16.6 ms` 卡顿 | `WARN` |

> **V8 GC 垃圾风暴的 5 大热循环源码元凶（首轮冷启动 Trace 甚至测到单次 Scavenger 停顿 `66.2 ms`、41 次 `YOUNG_ARRAY_BUFFER_SWEEP`）**：
> 1. **每帧新建 TypedArray / DataView**：[RendererCore.ts:4165-4166, 5826](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L4165)、[GeometryViewUniform.ts:51-52](file:///d:/code/EEngine%20-%20副本/engine/src/render/GeometryViewUniform.ts#L51)（每帧 2 次 `new Uint8Array(256) + new DataView`）、[ViewGeometryExecution.ts:2695](file:///d:/code/EEngine%20-%20副本/engine/src/render/ViewGeometryExecution.ts#L2695)、[ContactAoPass.ts:193-208](file:///d:/code/EEngine%20-%20副本/engine/src/render/ao/ContactAoPass.ts#L193)、[GiScreenProbes.ts:979-981](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiScreenProbes.ts#L979)、[SssrRuntime.ts:824-825](file:///d:/code/EEngine%20-%20副本/engine/src/render/reflections/SssrRuntime.ts#L824)、[GPUCommandContext.ts:394, 427](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/GPUCommandContext.ts#L394)。
> 2. **每帧 5 次 `JSON.stringify()`**：[FrameProgram.ts:854-911](file:///d:/code/EEngine%20-%20副本/engine/src/render/program/FrameProgram.ts#L854)（45 元素数组）、[RendererCore.ts:5112, 5125, 5162, 5177](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L5112)。
> 3. **每帧重建 `FrameGraphResourceManager`（4 Set + 1 WeakMap）+ 102 个 JS `Proxy` 转发**：[GPUCommandContext.ts:187-197](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/GPUCommandContext.ts#L187)、[FrameGraph.ts:138-199](file:///d:/code/EEngine%20-%20副本/engine/src/framegraph/FrameGraph.ts#L138)、[TemporalHistoryRegistry.ts:146-160](file:///d:/code/EEngine%20-%20副本/engine/src/render/temporal/TemporalHistoryRegistry.ts#L146)。
> 4. **热循环未缓存 `device.createBindGroup()` 与 `.join("|")`**：[GPUTextureDescriptors.ts:174-190](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GPUTextureDescriptors.ts#L174)、[GpuBindGroupResourceCache.ts:26-27](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GpuBindGroupResourceCache.ts#L26)、[GiSceneMaterials.ts:172, 186, 198, 207](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiSceneMaterials.ts#L172)、[GiSceneQuery.ts:390-506](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiSceneQuery.ts#L390)、[BendScreenSpaceShadowsPass.ts:494, 642, 668](file:///d:/code/EEngine%20-%20副本/engine/src/render/lighting/BendScreenSpaceShadowsPass.ts#L494)。
> 5. **每帧数十个 `Promise.then()` 闭包**：[GPUStagingBufferAllocator.ts:74-89](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GPUStagingBufferAllocator.ts#L74)（每次 `writeBuffer` 都挂 `.then()`）+ [GiGpuOwner.ts:148](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiGpuOwner.ts#L148)（每帧 `Promise.all` 链）。

### 4.3 三景多区漫游 VRAM 浸泡结果（`M02-4`）

| 场景 | 浸泡时长 | 起始 `liveMiB` | 结束 `liveMiB` | 净变化 / 漂移速率 | Top 变动 Owner 与定性 | 评级 |
| :--- | :---: | :---: | :---: | :---: | :--- | :---: |
| **`simready-warehouse`** | `90 s` | `625.72 MiB` | `675.13 MiB` | **`+49.41 MiB` (`+28.23 MiB/min`)** | `TextureResidency +32.67 MiB`、`ViewGeometryExecution +6.39 MiB`、`GI/query candidate +4.76 MiB`、`GI/screen probes +2.11 MiB`、`GPUTextureAllocator +1.25 MiB`（多区漫游触发新页/新 GI 区加载，且 `GPUTextureAllocator` 随调试视图切换增加 `1.25 MiB` 未回收） | **`WARN/FAIL`** |
| **`sponza`** | `45 s` | `227.83 MiB` | `217.66 MiB` | `-10.17 MiB` (`-14.71 MiB/min`) | `NativeSurface -7.91 MiB`、`ViewGeometryExecution -2.25 MiB`（无泄漏；注意切换 `vt-fallback` 等调试视图会释放/重建 `NativeSurface` 内部延迟缓存） | `PASS` |
| **`bistro`** | `45 s` | `504.23 MiB` | `465.31 MiB` | `-38.92 MiB` (`-54.95 MiB/min`) | `NativeSurface -19.78 MiB`、`ViewGeometryExecution -18.00 MiB`、`GPUTextureAllocator -0.52 MiB`（无单调泄漏，但调试视图切换引发 38 MiB 大块重分配抖动） | `WARN` |

---

## 5. 顶级 AAA 画质体检结果（冷启动期画质演化）

- `simready-warehouse` 在 `t=35.7s` 首帧呈现**严重几何熔融低模块 + 极度模糊贴图**（`coldstart_t00s.png`），货箱棱角碎裂、防撞条糊成色块；
- 到 `t=60.0s`（`coldstart_t60s.png`）几何与 VT 贴图完成细化，但因 `giWorldReady` 仍为 `false`，整个仓库仍处于 **0 间接漫反射反弹** 的灰白生硬观感；
- `sponza` 与 `bistro` 同样存在 **20 s 与 45 s 的 GI 冷启动真空期**，在 45 s 内室内/街巷阴影区长期缺失真实间接反弹。

---

## 6. 视觉与时序取证

- `simready-warehouse` 冷启动首屏低模模糊 vs 60s 细化对比：
  - `t=35.7s` 首屏：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/scene-simready-warehouse/coldstart_t00s.png`
  - `t=60.0s` 仍无 GI：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/scene-simready-warehouse/coldstart_t60s.png`
- 三景完整 Perfetto 报告与 0s→60s 时间线 JSON：
  - `.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/scene-{simready-warehouse,sponza,bistro-texture-compression}/{perfetto_dawn_report.json,batch1_scene_report.json}`

---

## 7. 问题根因台账与重构退出门禁

| 缺陷 ID | 级别 | 现象与量化证据 | 精确源码根因 | 级联影响 | 重构退出门禁 |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **`M02-BUG-01`** | **P0** | 冷启动 `internal-resize` 历史重置风暴（仓库 `color=10, id=8`；Sponza `13/7`；Bistro `20/14`），Frame 0→1 暴力跳缩放并二次重编译管线 | [RendererCore.ts:4054](file:///d:/code/EEngine%20-%20副本/engine/src/render/pipeline/RendererCore.ts#L4054) 遗漏 `pendingDefaultView` + [TemporalHistoryRegistry.ts:344-353](file:///d:/code/EEngine%20-%20副本/engine/src/render/temporal/TemporalHistoryRegistry.ts#L344-L353) 重复计数 + 启动期多次主动重置 | 触发首秒画面剧烈闪烁、重复编译 TSR/FrameGraph、GPU Fence 停顿 | 修复 L4054 并在初始化完成前合并去重重置，三景冷启动历史总重置 **`≤ 2` 次**、稳态漫游 **`0` 次** |
| **`M02-BUG-02`** | **P0** | `simready-warehouse` 首帧耗时 **`35.7 s`**、60s 时 `giWorldReady` 仍为 `false`；`bistro` GI 就绪需 **`45.0 s`** | 718 张 AVIF 首屏冷解码限流（4 SuperTile/帧）+ `GiWorldSdf` / `GiSceneQuery` 串行慢构建延迟 | 直接造成用户“打开前 1 分钟观感极差且无 GI”的核心痛点 | 大场景冷启动首屏 `< 5 s`，当前视野粗级 GI **`≤ 3 s`** 内出图就绪，60s 内零死区 |
| **`M02-BUG-03`** | **P0** | `GI/world SDF` 目录重建时**未等 GPU Fence 直接同步销毁正在使用的 GPU Buffer** | [GiWorldSdf.ts:477-494](file:///d:/code/EEngine%20-%20副本/engine/src/render/gi/GiWorldSdf.ts#L477-L494) 直接调 `this.directory?.destroy()`；另有 `byteLength` 少报 `12.01 MiB`（L324）与 `releaseScene` 未 await GI 退休 | WebGPU 设备丢失/验证错误隐患 + 显存账本失真 | 所有 GPU 缓冲销毁严格走 `setRetired(true)` + Fence 完成后销毁；`worldBytes` 与 `ResourceAccounting` 误差 `0 B` |
| **`M02-BUG-04`** | **P0** | 热循环高频 V8 GC（仓库 `273 次 / 732 ms`、Bistro `134 次 / 528 ms`，冷启动单次 Scavenger 达 `66 ms`）且仓库 CPU `wall p95 = 13.4 ms` | 每帧 5 次 `JSON.stringify`、10+ 处 `new Float32Array/DataView`、`FrameGraphResourceManager` 每帧新建、未缓存 `createBindGroup`、每帧数十个 `Promise.then` | CPU 主线程卡顿、Dawn 编码队列断流（实测 GPU 空泡达 22–61.5%） | 消除热路径 `JSON.stringify`/TypedArray/BindGroup/ResourceManager 分配；稳态 V8 GC 占比 **`< 1%`**、`rAF p95 ≤ 4.0 ms`、`0` 帧 `> 16.6 ms` |
| **`M02-BUG-05`** | **P1** | 仓库 90 s 漫游浸泡净涨 `+49.4 MiB`（含 `GPUTextureAllocator +1.25 MiB`），且 Sponza/Bistro 切调试视图触发 `10–39 MiB` 瞬时重分配 | `TextureResidency` 渐进扩张叠加调试视图切换销毁重建 `NativeSurface`/`ViewGeometryExecution` 内部资源 | 4 GB 显存设备漫游叠加切图时抖动与 OOM 风险 | 稳态 2 分钟多区回环浸泡净漂移 **`≤ 0.5 MiB/min`**，`releaseScene()` 后所有 Owner 严格归零 |
