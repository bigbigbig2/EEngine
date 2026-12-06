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
   ```
3. **保存初始检查点**：先 `call scene checkpoint_save '{"name":"base"}'`，确保所有实验均可一键无损回退。
4. **空间拾取与精确布光**：
   - 用 `pick 0.5 0.5` 或 `pixel 0.5 0.5` 读取 GPU 真实 Reverse-Z 深度、`worldPos`、几何法线、线形 HDR 亮度、VisibilityKey 及命中材质/网格。
   - 基于真实世界坐标用 `call scene upsert_light` 布置 `rectArea` / `spot` / `point` / `directional` 光源，或用 `call scene patch_lookdev` 调太阳方位、大气/体积雾、天气、曝光与后处理。
5. **四宫格诊断与基线对照**：
   - `contact-sheet --views none,base-color,shading-normal,roughness`（或 `none,gi-diffuse,ambient-occlusion,depth`）一次看清材质、法线、粗糙度、AO 与 GI。
   - 若有 Cycles 参考图或改前截图，用 `diff baseline.png` 直接输出 SSIM / PSNR / MAE 与差异热力图。
6. **60 FPS 性能门禁与双向写回**：
   - 用 `perf --frames 32 --warmup 8` 或 `abba` 确认无硬件时间戳回退与超预算 Pass，用 `memory` 核查显存分布。
   - 达标后 `preset-export scene-lookdev.preset.json` 导出 `eengine-scene-preset-v2` 落盘，作为版本化场景预设。

## 工作流 2：日常渲染 / Shader 调试

1. `node tools/ecp.mjs open <example>` 启动常驻 Chrome + Vite（`--headed` 可显示窗口）。
2. 修改 `engine/src/**`（TS/WGSL）后，执行 `node tools/ecp.mjs reload`——自动导出 `Preset v2` → 热重载最新 Shader/TS → 还原机位、打光与调试视图。
3. 用 `pixel u v` 检查精确线性 HDR 数值（定位 NaN/Inf/负值与曝光异常），用 `sweep` 验证相机运动期时域稳定性，用 `abba` 在同机位同热态下做严格串行 `A → B → B → A` 性能归因。
