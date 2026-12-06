# ECP v1 操作手册、热替换清单与性能门禁规范

## 1. 三档迭代速度路由（GTX 1650 Bistro 实测基线）

| 改动类型 | 使用命令 / MCP 工具 | 实测耗时（Bistro） | 显存是否重建 |
| --- | --- | ---: | :---: |
| **第 0 层**：相机 / 灯光 / 材质参数 / Lookdev / DebugView | `pick` / `pixel` / `call scene ...` / `ecp_lookdev` | **`20–90 ms`** | 否（0 重载） |
| **第 1 层 WGSL / 第 2 层独立 Pass** | `ecp hotswap` / `ecp_hotswap` | **单 Pass `0.48–0.62 s`<br>核心光照全 Bin `1.32 s`** | 否（397 MiB 资产保留） |
| **第 3/4 层**：`RendererCore` / FrameGraph / GPU ABI / Residency | `ecp hotswap`（自动安全降级）或 `ecp reload` | **`~17 s`**（Sponza `~9 s`） | 是（自动 `Preset v2` 还原） |

## 2. `ecp hotswap` 支持的 20 个原地热替换目标

依据 [hotswap-planner.mjs](../../../../tools/ecp/hotswap-planner.mjs)，修改下列模块或其私有传递依赖（如 `DisplayColorGrading.ts`、`native_surface_lighting.ts`、`lighting_brdf.ts`、`shaders/xegtao/*.ts`、`shaders/fog.ts` 等）时自动走原地热替换，失败自动回滚：

- **第 2 层 · Renderer 级独立后处理/效果 Pass（11 个）**：
  - `surface-present` (`SurfacePresentPass.ts` + `DisplayColorGrading.ts` + `BlueNoiseDither.ts` + `CubeLutParser.ts`)
  - `bloom` (`BloomPass.ts`)、`local-exposure` (`LocalExposurePass.ts`)、`dof` (`DiaphragmDofPass.ts`)、`motion-blur` (`MotionBlurPass.ts`)
  - `environment-resolve` (`EnvironmentResolvePass.ts`)、`render-debug-view` (`RenderDebugViewPass.ts`)、`bend-sss` (`BendScreenSpaceShadowsPass.ts`)
  - `xegtao-prep` (`XeGtaoPreparationPass.ts`)、`xegtao-main` (`XeGtaoMainPass.ts`)、`xegtao-filter` (`XeGtaoFilterPass.ts`)
- **第 2 层 · 每视图独立效果 Pass（5 个）**：
  - `xegtao-temporal` (`XeGtaoTemporal.ts`)、`fog` (`FogView.ts`)、`light-shafts` (`LightShaftsPass.ts`)、`clouds` (`CloudView.ts`)、`atmosphere-view` (`AtmosphereView.ts`)
- **第 2 层 · NativeSurface 解耦光照子 Pass（2 个）**：
  - `opaque-directional` (`OpaqueDirectionalLightPass.ts`)、`opaque-deferred` (`OpaqueDeferredLightingPass.ts`)
- **第 1 层 · NativeSurface / 透明材质 WGSL 生成器（2 个）**：
  - `native-surface-shaders` (`shaders/native/native_surface.ts`)、`native-transparency-shaders` (`shaders/native/native_transparency.ts`)

> 修改 `RendererCore.ts`、`GpuInstanceAbi.ts`、`GpuRenderWorld.ts`、`VirtualTextureResidency.ts` 等非边界文件时，Vite 依赖图证明会将其判为穿透并自动安全降级为带状态保留的整页重载（加 `--no-fallback` 可仅检查不刷新）。

## 3. 高频 CLI 命令速查

```powershell
# 会话生命周期
node tools/ecp.mjs start [--headed] [--width 1280] [--height 720] [--idle-min 30]
node tools/ecp.mjs open <example|url> [--query k=v] [--wait-settled] [--no-wait-surface]
node tools/ecp.mjs status
node tools/ecp.mjs logs [--limit 30] [--clear]
node tools/ecp.mjs stop

# 热替换与重载
node tools/ecp.mjs hotswap [file1 file2 ...] [--no-fallback] [--full-reload]
node tools/ecp.mjs reload [--no-preserve] [--wait-settled]

# 视觉诊断（全部走纯 Node PNG 分析，无外部依赖）
node tools/ecp.mjs capture [--out file.png] [--view <RenderDebugView>] [--frames 6]
node tools/ecp.mjs contact-sheet --views none,base-color,shading-normal,roughness
node tools/ecp.mjs diff baseline.png [candidate.png] [--out heatmap.png] [--amplify 8]
node tools/ecp.mjs sweep --start-pos 0,2,5 --end-pos 3,2,5 --start-target 0,1,0 --end-target 3,1,0 --steps 12

# 空间拾取、HDR 探针与全帧异常扫描
node tools/ecp.mjs pick 0.5 0.5
node tools/ecp.mjs pixel 0.5 0.5
node tools/ecp.mjs scan-hdr --threshold 100

# 撤销栈、检查点、预设与 TS 代码写回
node tools/ecp.mjs undo
node tools/ecp.mjs redo
node tools/ecp.mjs history
node tools/ecp.mjs preset-export lookdev.preset.json
node tools/ecp.mjs preset-apply lookdev.preset.json
node tools/ecp.mjs export-code path/to/tuned-lookdev.ts --mode standalone
node tools/ecp.mjs export-code path/to/tuned-preset.ts --mode preset

# 性能门禁与显存审计
node tools/ecp.mjs perf --frames 32 --warmup 8 --profile daily
node tools/ecp.mjs abba abba-config.json
node tools/ecp.mjs memory

# 零付费资产烹饪与挂载
node tools/ecp.mjs cook path/to/model.glb --out .local/ecp/cooked/demo --workers 4 --mount --auto-frame
node tools/ecp.mjs mount-cooked .local/ecp/cooked/demo/
```

## 4. 常用四宫格组合包（`contact-sheet --views ...`）

- **PBR 材质体检**：`none,base-color,shading-normal,roughness`
- **金属与发光检查**：`none,base-color,metallic,emissive`
- **间接光与遮蔽**：`none,gi-diffuse,ambient-occlusion,depth`
- **屏幕空间反射**：`none,screen-space-reflection-resolve,screen-space-reflection-hit-miss,roughness`
- **虚拟纹理流式**：`none,vt-actual-mip,vt-wanted-mip,vt-fallback`
- **时域与运动矢量**：`none,velocity,history-validity,reactive`
- **几何与剔除**：`none,meshlet-id,lod-cluster-level,visibility-key`

## 5. ABBA 性能门禁稳态规范

`perf.abba` 使用严格串行 `A1 → B1 → B2 → A2` 抵消显卡热漂移，并在 `finally` 自动无损还原原始 `Preset v2`。示例 `abba-config.json`：

```json
{
  "labelA": "AO_ON",
  "labelB": "AO_OFF",
  "effectsA": { "ao": true },
  "effectsB": { "ao": false },
  "frames": 32,
  "warmup": 12,
  "profile": "daily"
}
```

**解读规则（极其重要）**：
1. **先等流式与 GI 首帧稳态再跑 ABBA**：对于 Bistro / Sponza 等大型流式场景，刚 `open` 完前几秒可能仍在后台转码 VT 贴图或运行一次性 `GI/world birth query`；可用 `--wait-settled` 或先等几秒再跑 `abba`。
2. **盯紧 `summary.stable` 与 `aDriftPct / bDriftPct`**：只有 `aDriftPct <= 5% && bDriftPct <= 5%` 时结论才可信；若漂移超标，说明后台有流式/一次性初始化任务或显卡降频，应加大 `warmup` 重测而非采信噪声数据。
3. **结合 `scopeDeltas` 归因**：不仅看总帧时 `deltaCommandMs`，必须确认真正变化的是目标 Pass（例如 `XeGtao*`、`OpaqueDeferredLightingPass`、`Vsm*`）而不是无关的后台转码 Pass。

## 6. MCP 客户端接入配置（9 工具渐进披露）

MCP Server 零外部依赖，支持标准 NDJSON 与 `Content-Length` stdio 协议，可直接在任意支持 MCP 的客户端注册：

```json
{
  "mcpServers": {
    "eengine-ecp": {
      "command": "node",
      "args": ["tools/eengine-mcp.mjs"],
      "cwd": "d:/code/EEngine - 副本"
    }
  }
}
```

9 个内置工具：`ecp_session`、`ecp_capture`、`ecp_contact_sheet`、`ecp_diff`、`ecp_inspect_pixel`（支持 `scanAnomalies: true`）、`ecp_lookdev`（支持 `undo/redo/history/export_code`）、`ecp_perf`、`ecp_hotswap`、`ecp_call`（万能分发器，可调 `pipeline.cook`、`visual.sweep_capture`、`session.toolsets`）。
