---
state: current
verifies:
  files:
    - engine/src/render/reflections/SssrRuntime.ts
    - examples/shared/ao-preset.ts
    - engine/src/shaders/weather_endpoints.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
---

# V6 M5 执行记录

[设计与 Cost Cards](../design/eengine-v6-m5-screen-space-weather-2026-11.md)。范围仅 SSSR / XeGTAO / Weather，完成停在 M4 边界。

| 单元 | 实施与验收 |
| --- | --- |
| U1 · SSSR | 完成：空工作闸门、quarter-rate、独立 lobe 退出/再进入、同场成本。 |
| U2 · XeGTAO | 完成：复用既有 8-tap Performance 档；未采纳 Fast halo 几何复用候选。 |
| U3 · Weather | 完成：单一端点 ABI、完整 repair、同源颜色与遮罩、真实云雾/透明/反射消费。 |
| U4 · 整链 | 完成：新鲜 build、GPU 数值与生命周期、同资产移动 ABBA、同场天气联合验证。 |

## 实施取舍与验证

- SSSR：WorkPrepare/Classify 清空无效 lobe 的本帧历史写角色；有工作时保持原时空算法。有实际 `Reprojected` capture 才保留完整 Temporal 写域。没有用空 ray 队列 alias HDR，也不够资格宣称 0-ray 整条链零成本（Depth/Noise、Prepare 与 HDR publication 仍存在）。`native-phase12` 的 CPU 对照含 1/2/4 rate、单/双 lobe、奇数域和空队列；`sssr-algorithm` 含双 lobe GPU 间接、空帧归零、再进入 history、abort/resize/rate 切换；`sssr-phase12-production` 含真实 Native→反射及 IBL 能量。初检 `sssr-algorithm.json` 是旧夹具的 `rgba32float` Seed，迁至 M1 的 `rg32uint` 后重跑通过，原数值断言保留。
- AO：Fast halo 缓存候选通过 `xegtao-sampling`，但 Bistro 的 Filter P50 0.262→0.328 ms、Dungeon 未见改善，故不纳入生产。最终选择既有 Performance 而非新增算法，`xegtao-temporal` 通过，两场实跑确认没有独立 Filter。仍可选回 Fast；原引擎默认不变。
- Weather：`weather-n4` 的 37×21 完整 repair 检查 777 个唯一端点；RGB luminance 无损，实际测得透射最大绝对误差 `0.0004887581`，联合 FP32 oracle 的误差 `5.57e-7` 不变。`weather-m3-renderer`、`weather-diagnostics` 验证真实消费、前缀/缺页、透明、SSSR、诊断与退出；1080p 两张端点合一，逻辑分配 63.28→31.64 MiB，不把此数当整帧显存或天气帧时收益。
- `engine build`、`build:test`、Bistro/Dungeon/SSSR Kitchen 三项 typecheck、SSSR 6 项契约通过。首次 production build 为 Windows 默认临时目录的 esbuild `Access is denied`；改用 workspace 内 `TEMP`/`TMP` 重跑成功，不改构建配置。

## 同资产短测

GTX 1650 Ti、1920×1080 / DPR 1 / Scale 1.0，既有机位、同 cooked release，收敛后各 96 个完整 GPU 样本（M2 `2c0acfb1dfec` → M5 `ab251d0c2e7a`）。新预设只在两个示例默认启用；以下是静止机位、混合 Q0/Q1 的 GPU Production Union，不是 ABBA 或等画质正式资格。

| 场景 | P50 | P95 |
| --- | --- | --- |
| Bistro | 16.122 → 14.221 ms（−11.79%） | 16.777 → 14.811 ms（−11.72%） |
| Dungeon | 13.369 → 10.748 ms（−19.61%） | 13.697 → 11.076 ms（−19.14%） |

两场无页面错误，结束后记账 live/retired bytes 均为 0。原始静止短测仅作实施记录，原件 `.local/validation/v6-m5/{baseline,final}-{bistro,dungeon}/`；收尾结论以下列复审为准。

## 收尾复审

- 架构：未恢复旧 owner 或 M2 旧写域。Native Receiver → SSSR 同一 owner → corrected HDR；XeGTAO 复用原生产内核与独立历史；Weather endpoint → 唯一 Resolve。无本帧 CPU 读回控制或新增提交。Q1 预设仅在两示例默认；保留原生输出和可选原质量档。
- 修正：GPU 从 Base/Coat 总需求门控 Hi-Z/蓝噪；Base 降为零但 Coat 仍有需求时继续完整构建。修复 Weather 在不透明像素从错位低率格子取 T 写时域遮罩的问题。`native-phase12`、`sssr-algorithm`、`sssr-phase12-production`、`weather-diagnostics`、`weather-n4` 通过；后者用 777 个全修复像素验证端点 T 与 T&C 一致。新鲜 `build:test` 和 production build 通过。首轮 WGSL 结构体字段 `filter` 是保留字（已改为 `denoise`）；新测试夹具首轮漏绑 cloud uniform，修夹具后通过。
- 基准：首轮 A1 缺本机 Spark 共享目录，未采样。后一次发现 A 工作树服务的是旧 host，虽有 timestamp 但相机未动，全部排除。最终 `paired-*` 强制两个工作树的 motion host 字节相同、每窗口通过真实提交相机位移校验。

GTX 1650 Ti、同 cooked release、原生 1920×1080/DPR1，固定横移/偏航轨迹，串行 `A1→B1→B2→A2`，单腿 192 完整 GPU 样本；A 复现 M2 `2c0acfb1dfec`，B=`41af27ba6987`。合并同组逐帧样本取 GPU Production Union 分位数。

| 场景 | P50 | P95 |
| --- | --- | --- |
| Bistro | 17.302 → 15.598 ms（省 1.704 ms / 9.85%） | 17.891 → 16.253 ms（−9.16%） |
| Dungeon | 14.156 → 11.731 ms（省 2.425 ms / 17.13%） | 14.680 → 12.321 ms（−16.07%） |

两场满足目标下限 1.5 ms；8 条腿零页面错误，退出 live/retired bytes 均归零。移动视图末帧抽查无明显断层或缺面，不声称细小反射 / AO 等画质。原件 `.local/validation/v6-m5-review/paired-*`。

Weather 另跑原 1080p 24 km 联合宿主 `transparency-environment`，M2/A 与 M5/B 均通过六项 host gates、0 页面 GPU 错误；覆盖 moving fog/cloud/OIT、prefix 溢出、多 View、resize/cut、encode abort/retry、实际 device loss 和重新发布。配对单轮的 opaque endpoint classify P50 `0.674→0.611 ms`，repair `0.388→0.389 ms`，静止整帧 command span `24.346→23.597 ms`，移动含诊断 `32.866→32.363 ms`。此为同场单轮诊断，不当 ABBA 或用全帧数字归因于端点。B 原件 `.local/validation/2026-11-18T17-51-30-375Z-transparency-environment-b1c3ff5f-2df8-43f2-bab7-28378180f894/`，A 在 M2 对照工作树 `.local/validation/2026-11-18T17-54-08-967Z-transparency-environment-9b5bb3ef-b618-4650-9e9d-9b7fca7f19ac/`。

**收尾通过**：已补齐已知问题、运动配对及 Weather 组合生命周期；不把同机结果外推到其他设备或无限制全效果场景。可以进入 M4。
