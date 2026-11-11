---
state: generated
---
# 酒馆门前人眼高度补测

本补测锁定 Le Petit Coin 门前人眼视角，保留完整 Bistro Cooked Release 和源码默认质量。相机位置 `[9, 2.020384117508198, 17]`，target `[5, 2.020384117508198, 3]`，水平朝向。对原始 GLB 的 Street_6225 三角形做垂直相交，脚下路面 y≈0.320384，因此眼高为1.70世界单位；场景米制解释与根变换0.016一致。原始GLB旋转变换的浮点误差不支持宣称微米级物理定位。

补测已完成：9个串行GPU会话、138个保存窗口、9024个完整Capture帧；原始文件420个、3,772,082,819B。静态普通提交46.25/s、GPU Command Span均值21.608ms；慢速约1.12m/s、快速约4.44m/s的门前道路漫游各三轮。Surface9.008ms、SSSR3.593ms是本近景的大头，与旧远景排序不同。

这属于用户授权的辅助近景输入，不替换 [原始默认 frameScene 基线](../2026-11-10-bistro-rtx2060-super/README.md)。旧 C-near 是俯视相机前移，不能作为本视角证据。

- [近景瓶颈分析](bottleneck-analysis.md)
- [近景优化路线图](optimization-roadmap.md)
- [慢速/快速道路漫游合同](road-measurement-contract.md) / [轨迹与速度](road-conditions.json)
- [耦合成本模型与理论边界](cost-model.md)
- [锁定相机](camera-pose.json)
- [机器可读结果](audit-summary.json)
- [完整性与释放](acceptance.json) / [验证与未测范围](validation-results.json)
- [原始文件SHA256清单](data-manifest.json) / [逐会话源码差异](source-provenance.json)
- 时间定义、GPU区间union、FrameKey与资源生命周期沿用 [测量合同](../2026-11-10-bistro-rtx2060-super/measurement-contract.md)。

## 复现

在仓库根运行；同一时刻只启动一个GPU作业。需要完整本地资产及已安装依赖。Chrome专用临时profile、1920×1080、DPR1，默认flag不改变WebGPU后端或Admission。

```powershell
node validation/tools/run-bistro-audit.mjs --mode front --pose docs/performance/2026-11-11-bistro-tavern-front/camera-pose.json --out .local/validation/bistro-front-rerun
foreach ($slice in @('G','F','E','D','A','B','C')) {
  node validation/tools/run-bistro-audit.mjs --mode ablation --slice $slice --pose docs/performance/2026-11-11-bistro-tavern-front/camera-pose.json --out ".local/validation/bistro-front-rerun-slice-$slice"
  if ($LASTEXITCODE -ne 0) { throw "Slice $slice failed" }
}
# 漫游作业另行启动；先查看输出目录的两个road-station截图，再写入
# road-verified.json（非空确认记录），runner才会开始正式窗口。
node validation/tools/run-bistro-audit.mjs --mode road --pose docs/performance/2026-11-11-bistro-tavern-front/camera-pose.json --road docs/performance/2026-11-11-bistro-tavern-front/road-conditions.json --out .local/validation/bistro-road-rerun
# 全部GPU作业结束后才做离线分析
node validation/labs/bistro-cost-map/analyze-audit.mjs .local/validation/bistro-front-rerun
foreach ($slice in @('G','F','E','D','A','B','C')) {
  node validation/labs/bistro-cost-map/analyze-audit.mjs ".local/validation/bistro-front-rerun-slice-$slice"
}
node validation/labs/bistro-cost-map/analyze-audit.mjs .local/validation/bistro-road-rerun
node docs/performance/2026-11-11-bistro-tavern-front/analyze-road.mjs .local/validation/bistro-road-rerun
```

front 模式：完整加载→应用pose→稳定条件+至少120成功提交帧→截图→128帧时间戳与64帧计数预检→三轮最小control、15秒normal-before、10秒Live、15秒normal-after、128帧GPU Capture、两窗64帧工作量→60秒稳定窗口→独立5秒CPU采样→dispose/release。Live仅保存最近32帧，明确不作为完整GPU窗口。

补测工具沿用仓库内 `eengine-code-style` 与 `webgpu-review` 的GPU可审计、同步/生命周期与默认路径隔离要求；没有使用仓库外skill或子agent。生产算法没有重构，唯一engine/src修复针对诊断A/B0/B/C重复声明。构建、typecheck、6项相关合同/区间测试与实际GPU生命周期检查通过，既有Zorah四文件修改未纳入本轮工作。

Slice每种独立冷浏览器启动，每轮12秒normal和128帧Capture，共三轮；顺序G/F/E/D/A/B/C，未随机化。所有Slice保留相机与质量配置，但修改诊断Shader和输出，后处理与history会随之改变。不能将它们称为等画质A/B，也不能把差值精确分配给源代码指令或机械相加。

原始证据在 `.local/validation/bistro-front-2026-11-11-r2{,-slice-*}/`；逐帧CPU/submit/completion、timestamp ns、FrameKey、bin/tile/SSSR/geometry/VSM、传感器和资源记录均保留。报告目录保留聚合、不可变条件与源码指纹。无法观测的硬件counter和真实display presentation使用unknown。

漫游原始证据另存 `.local/validation/bistro-road-2026-11-11/`，逐帧相机和phase与GPU/计数通过FrameKey关联。路线起终点截图已人工视觉核对：

![酒馆门前起点](tavern-front.png)

![同一道路6.4米终点](road-end.png)
