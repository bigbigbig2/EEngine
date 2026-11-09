---
id: performance/2026-11-09-dungeon-full/readme
state: history
---
# Dungeon 默认完整示例性能诊断归档

测量 revision：`c1c524f8105dc94bca382fd70dde3d4cd39b1a3a`，日期：2026-11-09。
这是一份固定版本、单设备的历史诊断，不代表后续源码或正式性能资格。

## 阅读入口

- [详细报告](REPORT.md)、[图文 HTML](REPORT.html)、[PDF](REPORT.pdf)。
- [逐窗口汇总](summary.json)、[实际运行条件](conditions.json)、[源码指纹](source-fingerprint.json)。
- [逐帧 GPU CSV](gpu-frames.csv)、[提交间隔 CSV](host-intervals.csv)、[最慢 20 个 GPU 事件](worst-gpu-events.json)。
- [独立测量详细汇总](independent-detailed-summary.json)、[静止 pass CSV](independent-static-passes.csv)、[绕行 pass CSV](independent-orbit-passes.csv)。
- [覆盖率验证](coverage-trajectories.json)、[采集开销校准](overhead-summary.json)、[严格窗口 trace 摘要](marked-trace-summary.json)。
- [文件清单与 SHA-256](data-manifest.json)：区分已提交结果与仅本机原始资料。

只提交报告、汇总、CSV、脚本及报告引用的主机位截图。原始 GPU/主机 JSON、Chrome trace、CPU profile
留在仓库根 `.local/validation/dungeon-full-performance-2026-11-09/`，不进入 Git。
HTML 的原始 trace/profile 链接指向该本机路径；别的 checkout 没有这些资料时不能打开。

## 复现

归档脚本保留测量时使用的工具入口和相对导入。**不要直接从本目录执行**；先复制到原来的
`.local/validation/dungeon-full-performance-2026-11-09/` 深度，再从仓库根执行。
这会写入该本机目录。已有原始资料需先完整备份，避免覆盖；新机器还须按示例 README 准备完整资源、
依赖、Chrome 和 5173 开发服务器。

```powershell
# 从仓库根执行；先备份现有同名 .local 测量目录。
$destination = '.local/validation/dungeon-full-performance-2026-11-09'
New-Item -ItemType Directory -Force -Path $destination | Out-Null
Get-ChildItem -LiteralPath 'docs/performance/2026-11-09-dungeon-full' -Filter '*.mjs' |
  Copy-Item -Destination $destination

# GPU 测试严格串行；这些命令重新测量，不修改生产源码。
node "$destination/run.mjs" coverage
node "$destination/run.mjs" baseline
node "$destination/run.mjs" gpu
node "$destination/run.mjs" work
node "$destination/run.mjs" trace
node "$destination/run-extra.mjs" input
node "$destination/run-extra.mjs" cold
node "$destination/run-extra.mjs" resolution
node "$destination/run-marked-trace.mjs" trace
node "$destination/run-independent.mjs"
node "$destination/run-overhead.mjs"
node "$destination/run-recovery.mjs"
node "$destination/analyze.mjs"
node "$destination/analyze-marked.mjs"
```

`run-marked-trace.mjs` 会覆盖本机 `index-trace.json`，早期 trace 文件本身仍保留。
脚本是此次诊断的原样快照；重复运行受到实际热状态、驱动缓存、浏览器与资源版本影响，不保证相同数字。
`create-report.mjs`、`render-report.mjs` 是当时报告生成过程的快照，包含分阶段人工补充步骤；
不能将重新生成结果直接视为本目录已校对报告的等价替代。

本次整理只检查归档完整性、数据格式、脚本语法及链接，没有重跑 GPU 性能测试。
