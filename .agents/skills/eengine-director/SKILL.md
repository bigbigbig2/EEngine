---
name: eengine-director
description: Use when authoring, lighting, lookdev-tuning, visually auditing, shader-iterating, or performance-gating live EEngine scenes via EEngine Control Plane (ECP v1) CLI or MCP, including zero-cost Blender/CC0/CAD to cookOfflineScene to EEngine workflows.
---

# EEngine Director (ECP v1)

使用 **EEngine Control Plane (`ECP v1`)** 闭环驱动 EEngine 实时场景的零付费资产接入、影视级布光与 Lookdev、高频 WGSL/Pass 热替换调试、全帧 HDR/NaN 排错与硬件物理极限（Roofline）/ 光追 AAA 真值性能画质门禁。

## 入口与硬性护栏

- **CLI**：`node tools/ecp.mjs <cmd>`（或 `npm run ecp -- <cmd>`）
- **MCP Server（零依赖 stdio，9 工具）**：`node tools/eengine-mcp.mjs`（或 `npm run ecp:mcp`）
- **生产零开销**：URL 不带 `?ecp=1` 时引擎不挂载 `EngineAgentBridge`（`0 B / 0 Pass`）。守护进程仅监听 `127.0.0.1` + 随机 Bearer Token，并持有跨工作树用户级独占锁（默认 `~/.eengine/gpu-lock.json`，可由 `EENGINE_GPU_LOCK` 覆盖，见 `tools/ecp/gpu-lock.mjs`）保证 GPU 严格串行。
- **硬性护栏**：
  1. **GPU 严格串行与锁尊重**：同一时刻只允许一个任务占用 GPU，绝不并行启动多个 ECP/Oracle 进程；已有外层相同真实锁时仅调用规定 raw oracle 避免双锁；他人持有效锁时不得强行删除他人锁文件或终止他人任务，应继续非交叠 CPU/源码工作。
  2. **任务结束必须释放**：收尾执行 `node tools/ecp.mjs stop`，确认 Chrome/Vite 退出且自身持有的 GPU 锁（默认 `~/.eengine/gpu-lock.json` 或 `EENGINE_GPU_LOCK` 解析路径）已释放。
  3. **先看图与数据，禁止盲调**：每次大改动前保留检查点（`checkpoint_save`），每次修改后用 `capture` / `contact-sheet` / `pixel` / `scan-hdr` 验证，不靠猜测声称画面改善。
  4. **选对舞台**：做完整 PBR + 物理天空 + GI + VSM 影视级 Lookdev 时，优先基于启用了 `physical_environment` 的完整舞台（如 `sponza`、`bistro-texture-compression`）；`hello-cube` 默认关闭了物理天空与 IBL，仅适合最小回归或显式补齐正面主光/环境光后使用。
  5. **默认零重载 / 热替换优先**：调参数走 ECP 零重载（`20–90 ms`）；改第 1 层 WGSL 或第 2 层独立 Pass 走 `hotswap`（`0.48–1.32 s`，保留常驻场景显存）；仅改核心调度/GPU ABI/驻留层时走整页 `reload`（`hotswap` 会按 Vite 依赖图自动安全降级）。

## 三大核心工作流

### 工作流 1：零付费 Blender / CC0 → 离线烹饪 → EEngine 影视级 Lookdev

1. **备资产（零付费）**：在 Blender（`bpy` / `mcp-for-blender`）构建场景，贴图/HDRI 取自 Poly Haven / AmbientCG / SimReady / ORCA / 开源 CAD；按规范导出 `.glb`，可选同步渲染一张 Blender Cycles 参考图。细节见 [references/blender-pipeline.md](references/blender-pipeline.md)。
2. **离线烹饪与挂载**：
   ```powershell
   node tools/ecp.mjs open sponza
   node tools/ecp.mjs cook path/to/scene.glb --mount --auto-frame
   # 或直接挂载已有离线产物目录（含 release.json）
   node tools/ecp.mjs mount-cooked path/to/cooked-release/
   ```
   > `cook` 自动调用 `cook-offline-scene.mjs` + `publishScenePackage`，并在 Windows 下自动探测/stage `%LOCALAPPDATA%\EEngine\native-tools`，无需手工配置。
3. **建立安全网**：先存命名检查点 `call scene checkpoint_save '{"name":"base"}'`；之后所有相机/灯光/节点/材质/Lookdev 改动均自动入栈（32 步 LIFO），随时可用 `undo` / `redo` / `history` 无损回退。
4. **PBR 表面体检**：先拍 PBR 四宫格核查反照率（避开 `> 0.85` 过白与 `< 0.03` 死黑）、法线朝向与粗糙度，再动灯光：
   ```powershell
   node tools/ecp.mjs contact-sheet --views none,base-color,shading-normal,roughness
   ```
5. **空间拾取与动机布光**：用 `pick u v` 读真实世界坐标 `worldPos`、几何法线 `geometricNormal` 与命中实例/材质（兼容场景图与离线 cooked `CookedInstance#N` / `Material#N`），按物理位置布置太阳、大气雾、动机面光（`rectArea`）/ 聚光灯（`spot`）/ 点光（`point`）与色分级。配方见 [references/cinematic-lookdev.md](references/cinematic-lookdev.md)。
6. **画质与性能门禁 + 一键写回代码**：
   - 有参考图或基线图时运行 `diff baseline.png` 检查 SSIM / PSNR / MAE 与差异热力图；
   - 运行 `scan-hdr` 确认全帧 `0 NaN / 0 Inf / 0 负值`；
   - 运行 `perf` / `abba` / `memory` 按[统一性能与画质度量账本](../../../docs/performance/README.md)核验逐 Pass Roofline 效率与显存工作集；
   - 达标后导出版本化 JSON 与可直接嵌入源码的 TypeScript 代码：
     ```powershell
     node tools/ecp.mjs preset-export lookdev.preset.json
     node tools/ecp.mjs export-code examples/.../tuned-lookdev.ts --mode standalone
     ```

### 工作流 2：高频 Shader / Render Pass 开发调试

1. `node tools/ecp.mjs open bistro-texture-compression`（冷加载 1 次，之后保持常驻）。
2. 改完 `engine/src/**`（WGSL 或 TS）后执行 `node tools/ecp.mjs hotswap`（或 MCP `ecp_hotswap`）：
   - **第 1 层 WGSL / 第 2 层独立 Pass（20 个目标）**：不刷页、不动常驻几何与 VT 贴图，亚秒级原地重编生效；WGSL 语法报错自动回滚保留旧管线并返回精确 `line:col`。
   - **第 3/4 层核心调度 / ABI / 驻留**：Vite 依赖图自动判定穿透并安全降级为带 `Preset v2` 还原的整页重载。
3. 改后用 `diff` 量化画面变化、用 `sweep` 检查相机运动期时域稳定性、用 `abba` 在稳态下做严格串行 `A → B → B → A` 性能归因。

### 工作流 3：画面异常 4 步排错决策树

遇到 **黑屏 / 全灰 / 闪烁黑块 / 过曝火萤 / 模糊鬼影** 时按顺序查：

1. **查全帧异常**：`node tools/ecp.mjs scan-hdr --threshold 50`
   - `nanCount > 0` 或 `infCount > 0` 或 `negativeCount > 0`：直接看返回 `samples[0]` 的 `uv`、`mesh`、`material`（单次 GPU Compute 已自动附带 VisibilityKey 反查结果）。
   - `fireflyCount > 0`：看 `maxUv` 与 `samples`，用 `pixel u v` 核查粗糙度极低高光或光源强度异常。
2. **查中心几何与光照**：`node tools/ecp.mjs pick 0.5 0.5` + `node tools/ecp.mjs pixel 0.5 0.5`
   - `hit: false`：相机没对准模型、模型被背面剔除（单面法线反了）、或仍在流式加载；先 `call camera frame_bounds` 并检查 `logs`。
   - `hit: true` 但 `hdrLuminance === 0`：场景无受光（例如无物理天空且主光在背面），补正面主光或启用 `physical_environment`。
   - `hit: true` 且 `hdrLuminance > 0` 但截屏过暗/过曝：检查曝光与 ToneMapping（`call scene preset_export` 查看 `output` 与 `exposure`）。
3. **查四宫格分通道**：
   - 材质/几何问题：`contact-sheet --views none,base-color,shading-normal,roughness`
   - 间接光/遮蔽问题：`contact-sheet --views none,gi-diffuse,ambient-occlusion,depth`
   - 反射/VT 贴图问题：`contact-sheet --views none,screen-space-reflection-resolve,vt-actual-mip,vt-fallback`
4. **查运动期时域**：`sweep --start-pos ... --end-pos ... --start-target ... --end-target ...` + `contact-sheet --views none,velocity,history-validity,reactive`。

## 按需查阅的参考手册

按当前任务类型读取对应手册，无需一次全读：

- [references/blender-pipeline.md](references/blender-pipeline.md)：零付费 Blender（`bpy` / `mcp-for-blender`）+ CC0/CAD 资产规范、导出清单、Python 导出与 Cycles 参考图模板、`cook / mount-cooked` 排坑。
- [references/cinematic-lookdev.md](references/cinematic-lookdev.md)：影视级 6 步导演流程、PBR 物理范围标准、构图焦段、常见氛围 `ScenePresetV2` 配方（黄金时刻、阴雨街景、夜间实景灯、产品影棚）与审美自检表。
- [references/ecp-recipes.md](references/ecp-recipes.md)：CLI 与 MCP 全量命令速查、20 个 `hotswap` 目标清单、ABBA 性能门禁稳态规范、MCP 客户端接入配置。
