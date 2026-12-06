---
name: eengine-director
description: Use when authoring, lighting, lookdev-tuning, visually auditing, or performance-gating live EEngine scenes via EEngine Control Plane (ECP v1) CLI or MCP, including zero-cost Blender/CC0/CAD to cookOfflineScene to EEngine workflows.
---

# EEngine Director (ECP v1)

使用 **EEngine Control Plane (`ECP v1`)** 闭环驱动 EEngine 实时场景的构图、打光、材质 Lookdev、渲染/Shader 诊断、零付费资产接入与 60 FPS 性能门禁。

## 入口命令与安全边界

- **CLI**：`node tools/ecp.mjs <cmd>`（或 `npm run ecp -- <cmd>`）
- **MCP Server（零依赖 stdio）**：`node tools/eengine-mcp.mjs`（或 `npm run ecp:mcp`）
- **生产零开销**：默认 URL 不带 `?ecp=1` 时引擎不挂载 `EngineAgentBridge`（`0 B / 0 Pass`）。守护进程仅监听 `127.0.0.1` + 随机 Bearer Token，且强制持有 `.local/gpu-lock.json` 保证 GPU 严格串行。
- **收尾释放**：任务完成后执行 `node tools/ecp.mjs stop`，确保 Chrome/Vite 退出且 `.local/gpu-lock.json` 已释放。

## 工作流 1：零付费影视级 / 实用场景 Lookdev

无需付费 3D 生成服务，按以下闭环完成真实场景打光与出图：

1. **免费资产源**：Blender（`bpy` / `mcp-for-blender`）构建结构与布局 + Poly Haven / AmbientCG（CC0 PBR 与 HDRI）/ SimReady / ORCA / 开源 CAD 导出 `.glb`（可同时输出一张 Blender Cycles 参考渲染图）。
2. **离线烹饪与挂载**：
   ```bash
   node tools/ecp.mjs open sponza
   node tools/ecp.mjs cook path/to/scene.glb --mount --auto-frame
   # 或直接挂载已有离线烹饪产物（release.json 目录）
   node tools/ecp.mjs mount-cooked path/to/cooked-release/
   ```
3. **保存检查点 & 撤销栈**：先 `call scene checkpoint_save '{"name":"base"}'`，且所有相机/灯光/材质/Lookdev 修改自动记录内存撤销栈，可随时 `undo` / `redo` / `history` 无损回退。
4. **空间拾取与精确布光**：
   - 用 `pick 0.5 0.5` 或 `pixel 0.5 0.5` 读取 GPU 真实 Reverse-Z 深度、`worldPos`、几何法线、线形 HDR 亮度、VisibilityKey 及命中材质/实例（同时兼容场景图与离线 cooked 虚拟几何场景）。
   - 用 `scan-hdr [--threshold 100]` 单次 GPU Compute 扫全帧定位 NaN / Inf / 负值 / 过亮火萤像素及其对应网格与材质。
   - 基于真实世界坐标用 `call scene upsert_light` 布置 `rectArea` / `spot` / `point` / `directional` 光源，或用 `call scene patch_lookdev` 调太阳方位、大气/体积雾、天气、曝光与后处理。
5. **四宫格诊断与基线对照**：
   - `contact-sheet --views none,base-color,shading-normal,roughness`（或 `none,gi-diffuse,ambient-occlusion,depth`）一次看清材质、法线、粗糙度、AO 与 GI。
   - 若有 Cycles 参考图或改前截图，用 `diff baseline.png` 直接输出 SSIM / PSNR / MAE 与差异热力图。
6. **60 FPS 性能门禁与双向写回**：
   - 用 `perf --frames 32 --warmup 8` 或 `abba` 确认无硬件时间戳回退与超预算 Pass，用 `memory` 核查显存分布。
   - 达标后 `preset-export scene-lookdev.preset.json` 导出 `eengine-scene-preset-v2` 落盘，或直接 `export-code scene-lookdev.ts [--mode standalone|preset]` 一键生成可直接嵌入源码的 TypeScript 代码。

## 工作流 2：日常渲染 / Shader 调试

1. `node tools/ecp.mjs open <example>` 启动常驻 Chrome + Vite（`--headed` 可显示窗口）。
2. 修改 `engine/src/**`（TS/WGSL）后，优先执行 `node tools/ecp.mjs hotswap`（或 MCP `ecp_hotswap`）：
   - **第 1 层 WGSL / 第 2 层独立 Pass（Present / ColorGrading / Bloom / LocalExposure / DoF / MotionBlur / AO / Fog / Clouds / LightShafts / Atmosphere / NativeSurface & Deferred 光照）**：不刷新页面、不动已驻留的场景几何与 VT 贴图，亚秒级原地重编替换（WGSL 语法错误自动回滚保留旧管线并返回精确行号）。
   - **第 3/4 层核心调度 / GPU ABI / 显存驻留**：根据 Vite 真实依赖图自动安全降级为带 `Preset v2` 状态保留的整页重载（也可用 `reload` 或 `hotswap --full-reload` 手动触发）。
3. 用 `pixel u v` 检查精确线性 HDR 数值（定位 NaN/Inf/负值与曝光异常），用 `sweep` 验证相机运动期时域稳定性，用 `abba` 在同机位同热态下做严格串行 `A → B → B → A` 性能归因。
