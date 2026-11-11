---
state: generated
---
# RTX 2060 SUPER / 完整 Bistro 性能审计

**适用范围：本目录的主基线是原始 `frameScene()` 远景，C-near 仍为俯视前移，不是酒馆门前人眼视角。** 门前补测及独立瓶颈判断见 [酒馆门前补测](../2026-11-11-bistro-tavern-front/README.md)，不能用本目录的热点排序替代近景结论。

本次工作只修改诊断和验证入口，没有实施 NativeSurface、VSM、SSSR 或其他生产算法重构。

- [成本与架构分析](bottleneck-analysis.md)
- [有成本依据的后续路线图](optimization-roadmap.md)
- [M0 测量合同、源码接线图和矩阵](measurement-contract.md)
- [36 个已核验源码位置](source-map.md) / [实际验证记录](validation-results.json)
- 机器可读聚合：[audit-summary.json](audit-summary.json)
- [原始文件 SHA256 清单](data-manifest.json)：196个文件，合计1,611,134,296B（约1.61GB），包括正式矩阵与最终Slice证据。
- 正式原始证据：[`../../../.local/validation/bistro-audit-2026-11-10-r4/`](../../../.local/validation/bistro-audit-2026-11-10-r4/)

## 复现

需要本地现有完整 Bistro Cooked Release 与本机 Chrome。资产未纳入 Git；入口读取 `.local/assets/bistro/release.json`，runtime 验证真实 Release 与各产品身份。先确保当前工作区和原始 `source-fingerprint.json` 一致；本报告不把将来修改过的源码视为同一基线。

```powershell
# 在 D:\shu\engine，依赖安装与同一 lockfile 保持一致
npm --prefix engine ci --ignore-scripts
npm --prefix validation ci --ignore-scripts
Set-Location examples
yarn install --frozen-lockfile --ignore-scripts
Set-Location ..

npm --prefix engine run typecheck
npm --prefix engine run build:test
npm --prefix examples run typecheck:bistro
node --test engine/tests/unit/devtools-intervals.test.mjs

# 自带独立 Vite、专用 headed Chrome、nvidia-smi 子进程和有界 release
node validation/tools/run-bistro-audit.mjs --mode smoke --out .local/validation/bistro-audit-recheck
node validation/tools/run-bistro-audit.mjs --mode full --out .local/validation/bistro-audit-rerun

# 辅助 shader 隔离，不能与默认主基线混淆
node validation/tools/run-bistro-audit.mjs --mode ablation --slice F --out .local/validation/bistro-audit-slice-F-rerun
```

不要并行启动 GPU 实验。测试使用 4183 端口、`C:/Program Files/Google/Chrome/Application/chrome.exe`，可用 `--chrome` 指定本机路径。脚本不会终止用户已有浏览器/进程；已有桌面负载属于环境干扰，必须保留记录。运行期间避免其他 GPU 应用、分析程序、窗口遮挡、最小化与相机操作。默认 Chrome flags 仅强制 DPR 1；不启用 unsafe WebGPU/developer features、不强制改变 Dawn 后端。

完整 runner 先验证完整加载与稳定条件、120 个成功提交帧、128 帧 Timestamp/64 帧计数容量，再执行 A/B/C/E。所有正式 A/B 窗口对分辨率、相机、质量和 Admission 做不可变条件核对。每帧相机和提交记录在原始窗口 JSON 中。每次输出目录独立，不覆盖前次失败。

分析工具在 GPU 采集完全结束后运行，避免 CPU 竞争污染窗口。`analyze-audit.mjs` 复用新鲜 `.test-dist` 中的 `FrameQueries` 和 `TraceExport`，生成完整逐帧派生、分位数、互斥 stage 区间、计数汇总、CPU/GPU 分时钟 Trace 与探索性分辨率模型。

```powershell
node validation/labs/bistro-cost-map/analyze-audit.mjs .local/validation/bistro-audit-rerun
```

本次报告机器可读小型汇总由同目录 `finalize-report.mjs` 从正式r4原始目录生成。该报告生成器固定本次日期与证据路径，复跑到新目录时应显式改路径并形成新报告，不覆盖当前事实。离线工具在采集结束后加入，未改动已采样运行时文件；`source-map.json` 对照运行时指纹再次核验无漂移。

## 原始数据职责

| 文件 | 内容 |
|---|---|
| `source-fingerprint.json` | HEAD、分支、dirty 状态、相关源码/Shader SHA256 |
| `baseline-conditions.json` | 完整 report、真实默认 camera、内外分辨率、device feature/limit、Graph 接线与质量 |
| `baseline-derived-conditions.json` | 当前纯协商函数对实测limits的重放：VSM/VT完整预算，显式标为源码推导 |
| `hardware.json` / `nvidia-smi.csv` | Chrome/CDP/OS/CPU、GPU 型号/驱动、逐秒 GPU 时钟/温度/功耗/负载 |
| `startup-timeline.json` | 每秒启动快照，内含生产细粒度启动/编译/首次提交/完成记录 |
| `A* / B* / C* / E*.json` | 每窗完整 attempts、submits、completion、pose、RAF、longtask、驻留采样、canonical Capture 与原始 timestamp intervals |
| `frame-timeline.json` | 各窗口 CPU/提交/完成逐帧冷查询；Capture 额外 drain 帧有明确原始身份 |
| `gpu-pass-profile.json` | 每 Capture Frame 的 union、overlap、missing、互斥 stage 和原始 interval |
| `workload-counters.json` / `workload-summary.json` | 原始指标、状态、Geometry carry 组合、Tile/bin/SSSR 计数 |
| `surface-directory.json` | 实际 program/bin/route、静态材质 query、反射工作集能力 |
| `memory-residency.json` | before/after 资源观察、每秒 Geometry/Texture/VT / temporal 状态 |
| `telemetry-overhead.json` | 交错 normal/live/capture 与最小 host control；区别可观察差值与不可测 GPU 开销 |
| `resolution-models.json` | 三点拟合及其局限，不作硬件 roofline 宣称 |
| `CPU-sampling-profile.json` | 独立 5 秒 main-thread sampling profile，排除在 A/B 正常成绩之外 |
| `traces/` | 既有 TraceExport 产生的 CPU / GPU 独立时钟文件 |
| `release.json` / `post-release.json` / `index.json` | teardown 时点与最终 destroy 后账本、错误、完整帧数、源码是否变化 |
| `default-bistro.png` | 原始 frameScene 默认相机的代表截图 |

原始目录可能较大且被 Git 忽略；报告目录保留关键小型聚合与复现入口。历史失败目录 `bistro-audit-smoke*`、`bistro-audit-2026-11-10`、`...-r2`、`...-r3` 不与正式 r4 合并。r3 的 GPU 时间戳完整，但辅助记录目录饱和，故不能作完整异步时间线；其动态计数分窗还存在全局帧索引跨导出空档跳跃，已修正并重采。

最终 D 实验也用同一运行时源码重采，原始证据位于 `bistro-audit-2026-11-10-r4-slice-{G,F,E,D}`；各384帧，共1536完整帧，辅助丢失0、最终账本0。当前正式A/B/C/E加D共4592个完整Capture帧。工作区保留未提交诊断改动，没有自动commit，也没有修改已有Zorah工作。

## 证据标签

【实测】来自当前指纹的真实 GPU/CPU/运行记录；【源码可推导】来自当前生产代码的语义、布局或静态上界；【合理推断】有数据支持但缺独立因果实验；【尚未验证】明确的观测缺口或未来候选。`unknown` 和缺失状态不被当作 0。GPU Command Span、提交 FPS、completion callback latency 和 Presented FPS 四者分别报告。
