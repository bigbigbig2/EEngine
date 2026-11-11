# VSM 开发审计宿主

第一批采样修复回归：`node validation/labs/vsm-audit/repair-sampling.mjs`，再运行
`node validation/labs/vsm-audit/analyze.mjs .local/validation/vsm-audit-2026-11-11/repair-complete`。
需保留初始审计artifact，以其中机位、完整caster transform与settings逐项精确复建；新建独立浏览器，
只测thin PCSS、hero size4、Stable PCF控制组及parity相位，不覆盖/替代原始失败数据。
第一批结果保留于 `repair-sampling/`；完整支持域后续结果在 `repair-complete/`。
设计落实后使用 `VSM_REPAIR_OUTPUT=design-quality-final` 隔离新画面产物；五组包含thin/contact/
Stable PCF控制、overlap与offscreen；独立分析同样传入实际目录，不覆盖初始失败。
先等待150提交并确认pendingPages=0，允许准确的容量limited而非冒称全部fine驻留。
`repair-cost.mjs`另采120帧timestamp与原始headers，不需limited场景冒称view-settled；
`VSM_REPAIR_OUTPUT`指定独立输出子目录，`VSM_REPAIR_PCSS_ONLY=1`只跑1080p PCSS，GPU作业串行。

本目录调用 VSM Lab 的真实 Renderer；不复制渲染算法，不引入生产分支。Node 24、validation 的 playwright-core 与本机 Chrome；先启动 examples 的 5173 Vite 服务。

依次运行 `node validation/labs/vsm-audit/run.mjs`、`followup.mjs`、`controlled.mjs`、`temporal.mjs`、`resolution.mjs`、`blocker-probe.mjs`、`edges.mjs`，最后运行 `analyze.mjs`、`report-data.mjs`。GPU 作业须串行。每个主程序新建独立浏览器 profile/document，输出仓库 `.local/validation/vsm-audit-2026-11-11/`；不会使用用户 Chrome profile。

`observer.mjs` 在普通生产 encoder.finish 前追加只读 HDR/诊断 COPY，沿原有 submit；不修改 shader、资产或可见工作选择。所有 HDR/页读回在时间采集之后单独执行，不进入性能窗口。原始 linear Rec.2020 rgba16float 以 `.rgba16` 保存，行跨度记在同名 `-gpu.json`。截图只作目视辅助。

`blocker-probe.mjs` 复用原生产 sampling 函数与实际atlas/descriptor/常量，在独立小GPU作业检查blocker结果；其submit只属于oracle，不进入渲染或计时。初版unused sampler绑定错误保存在 `blocker-probe-invalid.json`，正式 `blocker-probe.json` 无错误。

`analyze.mjs` 对盒形 caster 用独立 CPU ray/AABB 求 ground visibility，在世界 ±4m ROI 排除物体与二值边界 2px；point 做内部错误检查，filtered 只报告相对硬阴影的漏影诊断，不冒充 PCF/PCSS 同滤波真值。page-state 从 HDR 转回 Rec.709 后按生产调试 palette 分类。性能原始 CaptureDocument 保留，缺样不补零。

2026-11-11 原始失败保留：第一轮 `static-contact` 实际仍是 ground-only，已排除并以 `static-contact-corrected` 补采；followup 的 240 帧重建采集被 diagnostics byte admission 拒绝，未改预算门禁，controlled 用 120 帧重跑，16 页预算未在窗口内完成如实保留。该 lab 是主动诊断，不晋级正式全 Renderer/跨设备画质与性能资格。
