# PSO Compile Attribution：材质 PSO 冷编译归因

页面外部观察，不修改 engine/src，不改变示例配置。用于[材质 PSO 冷编译](../../../docs/history/workstreams/pso-cold-compile.md)工作线。

## 运行（GPU 作业严格串行）

```powershell
# 1) 加载一次 Bistro 到首个完整材质，采集全部材质 WGSL、layout 与编译时间（约 1 分钟）
node validation/labs/pso-compile-attribution/capture.mjs --scene=bistro

# 2) 空白页重放同一批 PSO，按并发测编译窗口（约 2–3 分钟）
node validation/labs/pso-compile-attribution/replay.mjs --capture=.local/audit/pso-compile/<run>-capture --concurrency=4,1,8,12,4

# 3) 重算分析 / 程序差异（不需要 GPU）
node validation/labs/pso-compile-attribution/analyze.mjs .local/audit/pso-compile/<run>-capture
node validation/labs/pso-compile-attribution/program-diff.mjs .local/audit/pso-compile/<run>-capture

# 4) VT 改写等价性：改写前编译产物（import 改为绝对 URL）对照当前 .test-dist
node validation/labs/pso-compile-attribution/vt-equivalence.mjs --old=<改写前 virtual_texture.js 副本>

# 5) 两次 architecture-reconstruction 采集的画面对比
node validation/labs/pso-compile-attribution/image-diff.mjs <a/scene-0.png> <b/scene-0.png>
```

- 输出在 `.local/audit/pso-compile/`：`sources/*.wgsl`、`capture.json`、`analysis.json`、`replay-*.json`。
- 展开规模是估算：沿调用图把每个调用点都算一次完整函数体，按函数在 engine/src 的定义文件归类。
- 重放每种配置都用全新 Chrome profile 并关闭 GPU shader 磁盘缓存；驱动自身缓存不受控，用首尾相同的配置检测。
- `--chrome-args="..."` 可传 Dawn toggle 等诊断参数，只用于归因，不代表生产配置。
