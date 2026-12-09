# GI 效果测试（画面正确性 + 稳定性）

什么时候跑以 [VALIDATION](../../../docs/VALIDATION.md) 和 [GI 工作线](../../../docs/history/workstreams/gi.md) 为准。合成 oracle 与真实场景检查提供不同证据；不要把任一用例通过当成全场景画质资格。

## 闭合入口

`node validation/labs/gi-visual/closure.mjs --label=<名称> --baseline=<同口径闭合目录>` 在一次 Sponza 会话内收集静止计时、参考对照、稳定性和走动数据，写 `.local/audit/gi-closure/<run>/summary.json`。不传 `--baseline` 时脚本使用历史 W6 默认值，不把不同采样流程、资产或设备的结果当等价回归基线。脚本分开报告回归失败和目标差距；旧 `gate.mjs` 不是当前闭合入口。

| 层 | 入口 | 场景 | 参考值 | 抓什么问题 |
| --- | --- | --- | --- | --- |
| 1 解析场景 | `node tools/gpu-oracle.mjs gi-sun-bounce --json > out.json`，然后 `node validation/labs/gi-visual/report.mjs --sun out.json` 出报告 | 太阳照亮的红墙 + 中性地面；带屋顶的回廊（地面在太阳阴影里，天空是蓝色） | 独立 RGB CPU 路径追踪（16 次反弹、太阳 NEE），在实测 D texel 的世界坐标上取值 | 太阳反弹能量、颜色（R/B、G/B）、太阳 / 天空两项是否可加 |
| 2 真实场景固定机位 | `node validation/labs/gi-visual/run.mjs --scene=sponza` | Sponza 示例页（与用户看到的完全一致），5 个固定机位 | 无绝对真值：同机位 GI 关（漫反射 IBL）对照 + 光照拆分 + 启发式阈值 | 阴影区光色（最终画面 / 反照率）、GI 前后亮度、D 的太阳占比、射线落到天空回退的比例、Unknown brick |
| 3 稳定性 | 同上（同一次运行） | 静止 64 帧、沿回廊推移 6 m、±0.45 rad 摇镜，逐帧步进 | 同一路径 GI 关的最终画面 | D 时域噪声、D 逐帧闪烁、运动中 Unknown brick、静止时最终画面噪点（GI 开减 GI 关） |

## 输出

第 2、3 层写到 `.local/validation/gi-visual/<UTC 时间>-<场景>/`：

- `report.html`：判定表、每个机位 6 张图（GI 关 / GI 开 / Base color / D 全部光照 / D 只有太阳 / D 只有天空，D 用同一曝光，洋红 = 无支撑）、运动曲线和关键帧截图。
- `metrics.json`：全部原始指标和判定。
- 截图 PNG：`<机位>-gi-on.png`、`-gi-off.png`、`-albedo.png`、`-D-all/sun/sky.png`、`dolly|pan-gi-on|off-<帧>.png`。

第 1 层的图在 `report.mjs --sun` 指定的目录（默认在 JSON 旁边的 `gi-sun-bounce-report/`）。

## 做法要点

- **逐帧步进**：`page.mjs` 接管示例的 `renderer.render`，每帧由测试显式提交，再读回 D（`GiScreen.diffuse`）、屏幕射线（`diagnosticResources.rays`，`w` = `GI_SCREEN_RAY_CLASS`）和世界目录。截图用 Playwright，读的是真实呈现的画面。
- **等世界完整**：GI 报告 live 之后还要几十帧 brick 才全部构建，所有采样都等 `lookup.pending = 0`。
- **GI 关对照**：用 `?gi=0` 重新加载页面（测试专用的 Vite 变换），不在运行时切换。运行时切换单独作为一项检查。
- **光照拆分**：天空亮度设为 0 得到“只有太阳”，关太阳得到“只有天空”，两者之和应等于全部光照。

## 阈值（`run.mjs` 的 `THRESHOLDS`、`gi-sun-bounce-gpu.mjs` 的 `THRESHOLDS`）

第 1 层有真值，阈值是硬性的：能量 ±25%（只有天空 ±15%），颜色比 ±15%，可加性 10%。第 2 层没有绝对真值，标“启发式”的检查（太阳占比 ≥ 0.5、R/B ≥ 0.85、GI 前后阴影亮度 0.5–3 倍）是 Sponza 这类阳光石头庭院的合理预期，换场景要重新评估。

## 常用参数

- `--quick`：只跑 2 个机位、运动 60 帧（约 4 分钟，2026-11-20 实测 225 s）。完整运行约 12 分钟。
- 常驻宿主：先 `node validation/labs/host/host.mjs start`，本目录的 lab 会自动复用 Vite 与 Chrome（每次仍新开标签页、重新加载场景）。
- `--port=4198`、`--chrome=<chrome.exe>`、`--out=<目录>`。

## 闭合项与诊断脚本

| 脚本 | 用时 | 内容 |
| --- | --- | --- |
| `bistro-walk.mjs` | 约 7 min | GI 世界端 V4 阶段 0 的 Bistro 基线：GI 开 / 关各冷加载一次（0.75 + FSR3、固定曝光 5），三个静止机位的出帧、截图、世界构成（`page.mjs` 的 `worldAudit()`）与射线分类，10 s 走动的主线程 / 出帧间隔与 GI 重建，阴影亮度比；输出 `.local/audit/gi-world-v4/` |
| `sky-check.mjs` | 约 1 分钟 | 闭合项：体素 / 真实网格（深度缓冲）天空可见度，probe 射线 / CPU 体素模拟 |
| `gi-check.mjs` | 约 1.5 分钟 | 最差机位的可加性（太阳 + 天空 = 全部）与静止 D 噪声 |
| `r0.mjs` | 约 4 分钟 | 光照分解（diffuse / specular / direct）与体素太阳可见性审计 |
| `r0-gather.mjs` | 约 2 分钟 | 世界端 gather 射线：GPU 结果 vs CPU 独立重算 |

`run.mjs` 默认不再跑关 GI 的运动测试（加 `--motion-off` 开启）；“阴影亮度 / 色调 GI 开 vs 关”是参考项，不判失败（GI 关 = 不遮挡天空，见执行记录 §18.1）。
