# Phase 0：当前生产链性能与能力账本

这是现有示例/DevTools/ResourceAccounting 的薄采集宿主，不创建第二 Renderer，不切换架构，不改变资产、相机、SSE、效果或分辨率参数。独立 Chrome profile、1080p viewport、DPR1、headless Chrome；实际输出/内部尺寸和所有真实效果配置保存在 raw。

**2026-11-16收敛状态：停止所有测试；Phase 0只保留单个Bistro原默认固定机位。** 本机数据是GTX1650 Ti 4GiB，不是RTX2060 SUPER实测。Dungeon仅保范围外附带记录，Sponza已中止；不再追加场景/运动/效果矩阵。完整实际结果、改动、失败和缺口统一见[执行计划§3](../../../docs/design/eengine-final-architecture-reconstruction-execution-plan-2026-11.md#3-phase-0单个bistro固定机位基线已停止采集)。

以下只是未来明确恢复采集时的单场景调用示例，**本次不执行**：

```powershell
node validation/labs/architecture-reconstruction/run.mjs --scene=bistro --target="GTX 1650 Ti" --frames=600 --warmup=120
```

历史工具仍支持其它scene和默认target字符串，但不代表Phase 0授权范围；不要因存在入口就运行Dungeon/Sponza或把默认target字段当实际硬件。旧raw保持原样，按真实CDP/nvidia-smi设备独立归档。

输出位于 `.local/validation/reconstruction/phase0/<ISO-run-id>-<scene>/`，已存在raw的目录拒绝复用。raw包含Git/dirty/source/build/harness hash、设备和协商limits/features、一次真实非零compute读回、设计布局descriptor-only probe、场景release hash、启动轮询、原始CPU尝试、原始DevTools时间戳/工作事实/Graph拓扑、按物理ID资源明细/事件、CDP进程与内存、采样后NVIDIA telemetry、截图与dispose。错误保留，Unknown不补猜值。`summary.json`分正常与timestamp汇总；GPU仅用完整同clock command/production union，stage P95不相加。

`--cold-repeats=3`重建Document/Device，保独立cold编号；同Chrome进程与OS/driver cache仍为warm/unknown，不能声称driver-cold。`--repeats=3`重复正常→timestamp窗口。每个timestamp chunk最多128帧以满足现有512 capture slots与JSON byte reservation，窗口间存在导出/写盘/重新武装间隙；汇总不把间隙算连续帧时，也不假称600帧无间隙capture。诊断profile冷编译发生在武装/初始时，尚未建立独立profile准备后重新warmup的协议，诊断CPU长尾不能归生产。

历史工具目标GPU默认 `RTX 2060 SUPER`；本机记录的targetMatched=false仅表示不匹配该旧目标，实际为GTX1650 Ti。后续若获准使用工具，应显式传实际型号；本次不改默认代码、不重跑。Chrome adapterInfo隐去型号时同时保CDP GPU信息/GL renderer和nvidia-smi原件，不能仅凭Turing架构等同具体型号。limits或layout descriptor成功只证明必要条件，不证明约750MiB真实arena、未来完整融合shader、AS traversal或全效果大场景能运行。

默认仍是静态示例。V6 M5 复审显式使用 `--motion=sweep`：以默认相机为基准，192 个提交帧周期的横移及偏航，计算按提交帧号、不按 wall time；不改效果或资产。对照工作树必须服务逐字相同的 `host.mjs`，且每个窗口验真实相机位移。独立 Weather/GI 矩阵不在此 runner。Pine/Zorah缺失只记missing，不自动prepare、cook或生成替代场景。Worker self time、物理每资源VRAM、GPU DRAM流量/occupancy没有可靠接口时Unknown。资源事件默认关闭，beginRecording容量有界，溢出有droppedEvents；borrowed/suballocation是关系不额外分配，当前仅显式调用者有关系记录，不能宣称已覆盖全引擎借用图。

单元验证：`node --test engine/tests/unit/architecture-ledger.test.mjs engine/tests/unit/framegraph-executor.test.mjs`（需要新鲜build:test）。真实GPU生命周期使用现有 `node tools/gpu-oracle.mjs framegraph-lifecycle --json`。GPU任务串行。Phase0不允许进入Phase1 ABI实现。

M4 冷流式诊断可显式加 `--trace-vt-copies`：从导航开始观察现有的 144×144 VT atlas copy，到首次机位收敛时记录已完成 command encoder 中的同行相邻段和 padded staging 上界；不观察页表 copy，不替代非插桩性能配对或实际发布验证。

`--motion=sweep --sweep-warmup=384` 在首次机位就绪后、计时前执行两圈相同路径，不启用 GPU timestamp；raw 记录实际位移和前后 refinement 状态。预热不是收敛保证：按窗口核对几何发布及阴影工作后，才可解释为稳态证据。单独保留未预热运动结果，不混合两组分位数。

`--vsm-headers` 在 timestamp 窗口额外采集失效、脏页、选中和待处理计数。只用于归因，不把增加了读回的帧时混入正式配对。

`--vsm-headers --vsm-repaint` 使用固定机位，在 timestamp 窗口每个提交序号请求一次完整页重画。核对实际失效、选中、无新 VG 发布与同 release，再比较 raster scope；这是强制作业对照，不代表正常帧或局部失效工作量。

M4 固定发布对照：`--scene=bistro --motion=sweep --vsm-headers --geometry-replay --frames=16` 在真实 Cooked 示例中先撤销未固定的 VG 页，再逐提交序号发布同一批认证页。后续对照指定 `--replay-from=<首腿 geometry-replay.json>`，核验 Product、起止驻留和实际发布/淘汰身份。宿主单帧步进，逐帧另行读取生产 VSM status，只用于诊断，不把读回用于生产调度或把 wall time 当流送 FPS。该协议固定几何工作输入，不冻结 TAA 相位和全部影页历史；同时比 selected/candidates/incidences 才能解释局部耗时。
