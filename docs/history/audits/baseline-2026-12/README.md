---
id: audits/baseline-2026-12/index
state: history
---
# EEngine 2026-12 全方位渲染与性能深度体检档案（Baseline）

> **体检基线提交**：`42ed4b4d`（ECP v2 零生产开销审计通道 + 5 层诊断工具链底座；体检期间不修改任何引擎渲染算法，只查真相、定根因、立门禁）。
> **核心测试矩阵**：
> - **受控物理真值基准**：Stage 0 白炉能量守恒（13 球 + 全掠射角曲线）、Stage 2 `gi-lab`（`cornell / alcove / specular / pillars / thinwall` 1:1 对标 Blender 5.3 Cycles CUDA 14-Part 线性 EXR + 1.2 m `ContactAO_1m2` + `direct-only` + ON/OFF 隔离消融）
> - **三大综合实景矩阵**：`simready-warehouse`（室内工业仓 / 多高棚面光 / 环氧反射地板 / 海量微三角形流式）、`sponza`（室外天光-室内深拱廊 6+ 档动态范围 / 自动曝光 / VSM+GI+AO）、`bistro-texture-compression`（室外街区 / 湿滑石板 SSSR / 车漆清漆 / 重型 VT 流式 / 昼夜街灯）
> - **专项模块场景（按需增补）**：`vsm-lab`、`sssr-kitchen`、`xegtao-living-room`、`virtual-texture`、`transparency`、`sky-weather-showcase`、`zorah-virtual-geometry`
> - **原始大文件归档（不入 git）**：`.local/validation/deep-audit-2026-12/raw/`

---

## 模块档案索引（M01–M12 + 总账）

| 序号 | 模块档案 | 层级 | 核心覆盖范围 | 状态 |
| :---: | :--- | :---: | :--- | :---: |
| **00** | [00-EEngine-全面渲染与性能体检总账.md](00-EEngine-全面渲染与性能体检总账.md) | 总账 | 全景 12 模块三支柱评分卡、S1–S8 跨模块因果链、W1–W5 自底向上重构路线图与硬门禁 | **已完成（全量闭合）** |
| **01** | [01-M01-FrameGraph与静态架构.md](01-M01-FrameGraph与静态架构.md) | L0 | Pass DAG、死资源/0%别名复用、`dependency-cruiser` 274 环拆解、`knip` 死代码 | **`FAIL`（已完成）** |
| **02** | [02-M02-冷启动-CPU步调与VRAM浸泡.md](02-M02-冷启动-CPU步调与VRAM浸泡.md) | L0 | 3 场景 0s→60s 冷启动、`internal-resize` 风暴、Perfetto V8 GC、VRAM 浸泡 | **`FAIL`（已完成）** |
| **03** | [03-M03-虚拟几何-VisBuffer-光栅与HZB.md](03-M03-虚拟几何-VisBuffer-光栅与HZB.md) | L1 | 几何管线三景 Nsight 硬件剖析 + RGA、SW/HW 分流、Sponza HZB A/B 反慢 | **`FAIL`（已完成）** |
| **04** | [04-M04-虚拟纹理VT与纹理驻留.md](04-M04-虚拟纹理VT与纹理驻留.md) | L1 | 4 个 VT Mip 数学/抖动硬 Bug、Bistro 26.9× 上传放大、L2 `<50%` 命中率 | **`FAIL`（已完成）** |
| **05** | [05-M05-PBR材质-BRDF与白炉光学.md](05-M05-PBR材质-BRDF与白炉光学.md) | L2 | 白炉 13 球（7 电介质全 FAIL，掠射 `+83.1%`）、`RT2.y` 错存平滑法线、UNORM8 粗糙度阶梯 | **`FAIL`（已完成）** |
| **06** | [06-M06-色彩管线-曝光与Tonemap.md](06-M06-色彩管线-曝光与Tonemap.md) | L2/L7 | TAA `16,120` 萤火虫奇点、3 实景 Rec.2020→709 负值、GT7 `/2.5` 整体发灰、Sponza `287×` 曝光 | **`FAIL`（已完成）** |
| **07** | [07-M07-太阳直接光-VSM阴影与BendSSS.md](07-M07-太阳直接光-VSM阴影与BendSSS.md) | L3 | `authored` 太阳 `-28%` / `1.80×` 暖偏、圆柱 `26.2%` 黑条纹、Bistro `2.381 ms`、48 B 溢出 | **`FAIL`（已完成）** |
| **08** | [08-M08-局部光-LocalVSM与ReSTIR-DI.md](08-M08-局部光-LocalVSM与ReSTIR-DI.md) | L3 | Warehouse `1.08 ms` / 60 Hz 沸腾根因、`144–160 VGPR` 崖壁、有色点光 `+32.5%` 偏亮 | **`FAIL`（已完成）** |
| **09** | [09-M09-屏幕空间AO与GI去重.md](09-M09-屏幕空间AO与GI去重.md) | L4 | 1.2 m `ContactAO_1m2` 全线偏弱 `+7..22%`、半径被暗砍 `3.43×`、轮廓光晕与运动白边 | **`FAIL`（已完成）** |
| **10** | [10-M10-全局光照GI全链路.md](10-M10-全局光照GI全链路.md) | L5 | 3 个 GI 硬件溢出（`592 B / 201 VGPR+272 B / 48 B`）、Sponza `3.05 ms` 尖峰 & `73.6×` 塌暗、`thinwall 9×` 漏光、Warehouse `65–95 s` 卡死 | **`FAIL`（已完成）** |
| **11** | [11-M11-镜面反射SSSR-MirrorSDF与IBL.md](11-M11-镜面反射SSSR-MirrorSDF与IBL.md) | L6 | `r=0.25` 双重回退死区 & `2.48×` 断崖、Sponza 白烧 `0.315 ms`、Bistro 雨天 `0.952 ms`、`work_args` 偏移 44 违例 | **`FAIL`（已完成）** |
| **12** | [12-M12-时域重建TSR-TAA-透明大气与后处理.md](12-M12-时域重建TSR-TAA-透明大气与后处理.md) | L7 | 12 组 CUDA ColorVideoVDP `10/12` 不达标、光泽地板拖影、TAA 隔离实证、`authored` 误开蓝雾、OIT `+Inf→NaN`、Bloom `+3.15 EV` | **`FAIL`（已完成）** |

---

## Batch 0 全工具校准收据（2026-12-09 已通过）

1. **离线 Shader ISA 全层覆盖（49 / 49 = 100% 零报错通过 Naga → SPIR-V → AMD RGA `gfx1100`）**：
   - 覆盖 L1 几何/HZB/VT（10）+ L2/L3 延迟/阴影/ReSTIR/VSM/BendSSS（16）+ L4 AO（3）+ L5 GI WorldSDF/SurfaceCache/ScreenProbe/SceneQuery（12）+ L6 SSSR（4）+ L7 TAA/TSR/Seed/Radiometry（5）。
   - **已前置揪出 4 个真实硬件 Scratch 溢出着色器（硬 FAIL）**：
     - `gi_screen_probe_place`：`SCRATCH_MEM = 592 B`（`VGPR = 45`）
     - `gi_scene_query`：**`VGPR = 201, SCRATCH_MEM = 272 B`**
     - `deferred_sun_shadow_vsm_bendsss`：`VGPR = 108, SGPR = 106, SCRATCH_MEM = 48 B`
     - `gi_screen_probe_screen_trace`：`SCRATCH_MEM = 48 B`（`VGPR = 48`）
   - **已前置揪出跨浏览器 WGSL 便携缺陷**：`gi_scene_query.ts:735` 非标准 swizzle 左值赋值（`hit.uvUnknown.xy = candidate.uv0`）、`gi_world_trace.ts:442` 无限循环后缺尾 `return hit;`、`sssr_intersect.ts` `work_args` Uniform 偏移 44 对齐告警。
2. **Blender 5.3 Cycles CUDA 1:1 物理对齐门禁验证（`gi-lab` `authored` 48°/25°/1.8 + `ContactAO_1m2`）**：
   - `cornell` 几何与材质校准 **`alignmentOk = true`**：`Normal = 0.663°`（门禁 `< 1.5°`）、`Albedo (BaseColor) LDR-FLIP = 0.02955`（门禁 `< 0.04`，能量比 `0.9961`）。
   - `specular` 机位已移出红墙（`[-5.65, 2.15, 2.85] → [-8.6, 0.85, -1.5]`）：`Normal = 0.533°`（门禁 `< 1.5°`），全部 10 个 5 档粗糙度金属/电介质球与 5 条金属地板通道完整入镜；`BaseColor` 已对齐 `base_color * (1 - metallic)`。
   - **1.2 m 短距物理 AO 校准就绪（`ContactAO_1m2`）**：已立即可量化暴露 EEngine ContactAO 普遍偏弱（`cornell` 均值 `0.960` vs Cycles `0.870`，`LDR-FLIP = 0.191`；`specular` 均值 `0.932` vs Cycles `0.810`，`LDR-FLIP = 0.225`）。
   - `direct-only` 历史隔离已校准：`cornell` 均值 `0.0285` vs Cycles `DiffDir+GlossDir` `0.0323`（能量比 `0.881`），同时拍摄到 `direct-only` 下圆柱表面存在异常黑条纹（待 M07 深查）。
3. **三大综合实景 ECP v2 联调验证（全部 0 PageError 启动就绪）**：
   - `simready-warehouse`：就绪，`liveMiB = 500.5 MiB`
   - `sponza`：就绪，`liveMiB = 143.6 MiB`
   - `bistro-texture-compression`（`geometryMiB=512` 4 GB 安全档）：就绪，`liveMiB = 340.6 MiB`
4. **NVIDIA Nsight Graphics 2026.4.1 真机桥接状态（已 100% 打通）**：
   - `ngfx.exe`（`--activity "GPU Trace Profiler" --start-after-ms <ms> --max-duration-ms <ms>`）+ `chrome.exe --in-process-gpu` + `ngfx-mcp.exe` Workflow HTTP（协议 `2025-11-25` + ASCII 路径保护）已实机验证跑通，成功采出真实 `.ngfx-gputrace` 并一次提取全部 **93 项 GTX 1650 Ti 真机硬件性能计数器**（`gr__cycles_active`、`sm__throughput`、`l1tex`/`lts`/`dramc`/`pcie` 吞吐、`fe__draw_count`、`gr__dispatch_count`、VTG/PS/CS 实时 Active Warps 与 Stall 原因分布）。
