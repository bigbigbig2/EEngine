# Zorah · 完整公开场景

使用 NVIDIA 公开的 `zorah_main_public.v2.gltf` 与约 10GB 的 meshopt 压缩外部 buffer，包含全部 16,988 个原始节点和山体：1,627,207,159 个唯一源三角形、18,937,042,387 个实例展开三角形。这份导出没有贴图；原始材质、双面与 MASK 语义由当前产品链保留。

原始导出的 NVIDIA 2025–2026 MIT 许可保留于 [SOURCE-LICENSE.txt](SOURCE-LICENSE.txt)，dev 与静态构建均提供 `/__zorah/LICENSE.txt`。

在仓库根目录准备与当前源码一致的 Native cooker（构建需按 `docs/porting/geometry.md` 配置固定上游依赖），然后在 `examples/` 中运行：

```powershell
# 可选：源文件默认位于 .local/validation/nyx-zorah/extracted/。
$env:ZORAH_SOURCE = 'D:\path\to\zorah_main_public.v2.gltf'
# 可选：默认使用 .local/bin/eengine-asset-cooker.exe。
$env:EENGINE_NATIVE_COOKER_OUTPUT = 'D:\path\to\current\eengine-asset-cooker.exe'
npm run cook:zorah
npm run demo:zorah
```

若完整几何已组装完成、仅发布阶段失败，可设置 `$env:ZORAH_RESUME_PUBLICATION = '1'` 后运行 `npm run cook:zorah`。该模式核对当前源快照、Native身份、recipe、全部已提交几何字典及placement，复用独占CAS中的完整pack；缺缓存直接失败，不重新执行import/LOD/assembly。每次启动仍创建独立时间目录，保留原失败证据；发布pack认证、完整原子发布和独立验证照常执行。

Cook 检查 Native 二进制及其 source receipt，使用模型独占 `.local/assets/zorah/.cook/cas`，完成完整发布和独立验证后写入 `scene-info.json`。过程、任务背压、总墙钟及 Node 进程 CPU 记录在 `.cook/<时间>/`；Native 累计任务时间与 CPU 须由测量入口另行记录，不能与 Node CPU 混算。默认并行度为 4 个准备任务、2 个组装任务、2 个压缩线程，共享工作准入 32GiB，输出背压 16GiB。要求至少 180GiB 可用空间并保留 24GiB 运行余量，不自动清理其他资产。

进度日志与心跳由独立 Worker 写入，不在任务调度线程同步写文件，也不占用 cook 共用的 libuv 文件系统线程池；周期心跳只更新 `live.json`，不持续写入可能被重定向到慢盘的 stdout。诊断待写容量为 8MiB，未写心跳只保留最新一份。正常退出等待日志排空；容量不足、写入错误或退出排空超过 5 秒会明确报告诊断不完整，使命令失败，不伪造完整测量。CAS 持久化、产品写入与发布验证保持原有语义。源码修改仅影响后续启动，不热替换已运行的 cook。

独立地址为 `http://127.0.0.1:5186/integrated/zorah-virtual-geometry/index.html`，也可在 `npm run dev` 的示例库打开。默认固定 1920×1080 drawing buffer、SSE 2、DPR 1、100% 输出、双方向光，VSM/AO/GI/SSR/Bloom/FSR3/jitter/physicalEnvironment/autoExposure 关闭。窗口尺寸只改变保持16:9比例的CSS显示区域，不自动降低输出分辨率。输出比例控件仅在用户主动选择时生效。点击画面用鼠标转向、WASD 移动、Q/E 升降、Shift 加速，Esc 释放鼠标。提供环绕模式、预设机位、暂停及卸载重载。

全部原始场景成员持续挂接；引擎先准备并保留全部成员的完整多terminal粗层，细节页面驻留由GPU视图需求驱动。示例不建立第二套空间调度或隐藏远处实例。浏览器只能读取显式发布路由，不能读取 `.cook` 或源文件。静态构建以有界内存逐文件复制同一完整发布闭包，不在 Rollup 中缓存数十 GB 的 payload。

完整场景按64GiB RAM、8GiB显存机器配置：CPU描述准入上限为加载器8GiB、device共享8GiB、Exact Query缓存4GiB（各上限不是预分配，也不能相加视为实际RSS）。GPU几何页峰值上限4GiB、每bank目标1GiB、resident descriptor heap 256MiB、产品GPU元数据稳态预算512MiB，仍受设备buffer limits约束；页扩容的新旧代同时计入页峰值上限。当前共享渲染/Query地址为2位bank和30位字节偏移，请求更高页容量仍会被协商为4GiB，不能把请求值冒充实际预算。其余显存供帧资源、几何执行scratch、元数据换代和桌面使用。沿用小子场景的1GiB共享CPU预算会在约622个产品时用尽；独立描述符容量也必须与完整场景需求相匹配。这些容量调整不修改源几何或SSE，不预加载全部52GB产品。

该示例与之前 358,189,766 面子场景的规模不同，性能数据须分别标注。页面可运行、内部收敛或没有 GPU error 均不能单独证明性能与画质达标；正式测量使用独立正常提交完成窗口及 GPU timestamps，并保留源几何对照和未证明项。

加载提示分别报告完整场景粗层的模型准备、页面服务/发布、需求观察与错误；标题中的默认SSE不是用户改动后的实际值，实际参数另显示。致命渲染错误会显示可见alert，不能把停止后的画面当作完成。交互回归入口见仓库`validation/labs/zorah-interaction/README.md`：真实鼠标/WASD、松键驻留、暂停恢复、返回及卸载；加载中FPS和目录完整均不作为画面完整资格。
