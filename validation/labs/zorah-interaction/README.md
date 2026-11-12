# 完整 Zorah 交互与加载回归

先运行示例库服务，再执行：

```powershell
node validation/labs/zorah-interaction/run.mjs .local/zorah-interaction-new
```

输出目录必须是新的目录。第二个可选参数为示例服务 origin，默认 `http://127.0.0.1:5173`。

使用独立 Chrome、硬件 NVIDIA WebGPU 和真实示例页面。浏览器无头运行，避免测试输入与用户正在操作的前台页面互相干扰；仍是 Playwright 原生鼠标/键盘事件，不直接替换相机或生产选择结果。完整场景、1920×1080、DPR1、SSE2 在每次采样断言。

路径包含初始视角、预设近景、鼠标转向、WASD 行走、松键驻留、暂停恢复、返回以及卸载。每秒保存相机矩阵、真实输入、模型需求/发布、页面调度、取消/重试、resident/pins/retiring、分配和失败。只在模型和页面工作都完成且内部收敛连续保持五次后结束本站；超时、失去活性、相机无输入漂移、渲染错误或质量参数变化均不能报告成功。原始失败、截图、最后状态保留。

测试页只通过路由附加只读观测来查看同一个示例 owner 的准备状态，不改变资源、提交、LOD、选择或错误路径。它不向生产页提供 fallback。

`observe.ts`在隔离页面中给现有异步方法附加完成观察，保留原Promise；记录有界active/最近100次结果及累计等待wall。不能把重叠方法的累计时间当CPU秒或直接相加。真实发布失败由公开`world.error`断言，不再只依赖directory错误；20秒模型/Worker读取/resident均无进展时保存stalled快照，仍按完整收敛或超时判定结果。

设置`$env:ZORAH_STRESS='1'`会从近景冷加载开始，再在六次快速预设往返后执行相同鼠标/WASD/停靠/返回路径。`locator-replay.mjs <output.json>`用现有完整包的定位表回放1024次查找，对比8/64MiB认证缓存；需先`npm --prefix engine run build:test`，不会读取几何payload或另开GPU。

这是交互/加载/活性验证。截图和 `view-settled` 都不是完整源覆盖证明，不把加载中 FPS 作为稳态性能。正式性能需正常提交完成窗口和 GPU timestamp；新停靠机位的画质需要冻结矩阵后的原始 glTF depth/coverage/identity 对照。无头环境也不提供 present 证据。

`ZORAH_PERF=1` 在每个成功收敛的停靠点增加 15 秒正常提交窗口和独立的 32 帧 timestamp capture（8 帧 warmup）。`performance.ts` 仅在隔离验证页面包装 Render call/提交事件，沿用真实 `frameSubmissionEvidence` 完成计数；同步调用耗时分别保留全部尝试与实际提交调用，异步准备不伪装成同步 CPU。GPU 使用现有 DevTools capture，限定 scope 227（完整 command）和 247/248（first/recovery traversal），不收整屏诊断 counters，也不增加生产提交；command span 有两个显式 timestamp marker pass，其成本不混称完全无观测开销。保存原始每帧/每次调用与资源账，不相加分位数。移动窗口另存真实鼠标/WASD期间的提交与 CPU。当前产品无纹理，不能由此评价 VT。

可设置 `ZORAH_MAX_HOLD_SECONDS=600` 给每站最多 600 秒完成原收敛断言；范围 30～1200 秒，只改变测试等待期限，不改变质量或 pending 判定。默认仍为 300 秒。完成后运行 `node validation/labs/zorah-interaction/analyze.mjs <运行目录>`，它要求 32 帧完整、timestamp available、capture finalized 且没有 partial 原因，并检查卸载后几何账归零。首轮和重试目录必须分开；不清 OS/driver cache，不能将新浏览器启动时间称为严格冷盘时间。

2026-11-09加载流水线验证还核对完整3163个粗层成员、4155个多terminal启动页的实际GPU地址/pins，逐次快速转向均不缺失，所有停靠点无GeometryPending。`ZORAH_RAPID=1`保留初始站再加六次1.2秒快速往返；`ZORAH_STRESS=1`仍从近景冷加载开始。保存测量前后build身份、CDP主线程累计TaskDuration/进程CPU、longtask累计/最大值，均不把异步函数累计wall当CPU秒。observer对已包装的方法去重；旧记录的scene/model方法可能被prototype与instance双重包装，跨版本的这些累计调用数不能直接当真实publication数。Renderer native准备的方法只包装一次，可单独对照。根页地址检查是完整粗层结构证明，仍不是原glTF逐pixel源覆盖或全部材质资格。

设`ZORAH_QUALITY=1`在初始、转向、行走、返回时，把depth32和ABI5两字key的拷贝附加到同一个正常frame encoder，随后异步map，不新增生产submit。大base64导出是诊断成本，不能混入正式性能。源对照单独运行：

```powershell
node validation/labs/zorah-interaction/reference.mjs .local/zorah-loading-pipeline-20261109/runtime-05 .local/zorah-loading-pipeline-20261109/source-new
```

reference.mjs用现有静态HTTP服务器流式读取原始glTF及external buffer，在生产已卸载后的独立硬件device运行source-reference.mjs；只用真实冻结矩阵和源indexed raster，保镜像/双面/常量MASK，不用cook叶自证。不通过Playwright的JSON桥传数百MB源payload；参考device显式协商原始大index/vertex所需maxBufferSize。来源光栅脚本从既有完整Zorah独立参考复用并格式化，属于验证器，不是生产fallback或质量阈值。完整材质、逐pixel primitive身份和photometric仍另验。
