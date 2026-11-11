# VSM Lab

地址：`http://localhost:5173/modules/vsm-lab/index.html`（examples 总入口），或 `npm --prefix examples run demo:vsm`（5182）。

`?suite=thin&profile=isolated` 可直接选择套件与档位。默认 `contact/parity`：太阳、天空、曝光、相机、地面参数与 Sky 共用 `examples/shared/mesa-scene.ts`。地面为同样的 30km 两三角形及 1280px 网格，使用运行时纹理准备；Sky 仍加载原 cooked release，没有重新 cook。

套件：ground-only（receiver 固定成本）、contact（1.2m 接触盒）、thin（5cm 细杆）、overlap（拱门/叠层）、offscreen（太阳方向高处 caster，投影在原点）、clip-ladder（2..256m）、page-grid（64 caster）、scale（1/8/32/128）、motion（可移动接触盒）。网格建议选择广角；offscreen 的离屏条件对应 Sky 默认相机和默认太阳。所有 caster 共用一个不透明材质和单位盒几何；地面不投影、接收阴影。

Parity 保留 Sky 的 0.7 renderScale、FSR3、jitter、动态 IBL。Isolated 使用原生分辨率、关闭 FSR3/jitter，采集前等待静态 view-settled，再冻结已提交 IBL。运行中的 caster/orbit/dolly 每个提交帧按 1/60 秒推进，帧被延迟不额外前进。切套件先 releaseScene 再 prepare 新 Scene。

操作顺序：选套件/相机 → 调整 VSM → 关闭调试视图 → 选择静态或运动 → 采集 GPU 帧 → 导出 JSON/PNG。默认采 120 帧、预热 32 帧，上限 512。采集禁止编辑配置和鼠标相机输入；进入后台或配置被 DevTools 修改会停止。PNG 为目视检查，非 HDR 数值 oracle。

JSON 保留 DevTools 原始 CaptureDocument、配置与 SHA-256、逐 scope P50/P95、页计数状态和 CPU render-call 样本。parityHash 排除 VSM enable/settings，用于匹配 on/off 或调参的其余条件；configurationHash 包含全部设置。不能跨不同 parityHash 比较。VSM producer 只包含具名 Vsm scope，阴影采样位于 Native Surface，未计入 producer sum。缺失/跳过的时间不填零，selectedPages 不等于光栅完成页，pendingPages 是预算延期数量。未支持 timestamp-query 时保留 unavailable。

控制台入口：`window.vsmLab.report()`、`setSuite(name, count?)`、`setProfile("isolated")`、`setCameraPreset("hero")`、`setMotion("caster")`、`setVsmSettings(patch)`、`setShadows(boolean)`、`capture({frames:120, warmup:32})`、`stopCapture()`、`exportJson()`、`screenshot()`、`release()`。`compareMeasurements(baseline, candidate)` 校验条件 hash 与完整 GPU 帧后给出中位数差；中止/失败的原始采集保留在 JSON 的 failedMeasurement。高级 DevTools 使用既有 `window.vsmLab.devtools()`。

本示例用于交互观察与开发采样。正式固定条件 ABBA、线性 HDR oracle、alpha-hashed 资产和跨设备性能资格属于后续 validation 集成，不由此示例的 FPS/截图替代。
