# XeGTAO / Living Room

完整 `examples/assets/living_room_2_extended.glb` 客厅的离线 cooked 观察示例。
默认浅灰白模、均匀中性环境漫反射、Fast / 12 样本、半径 0.5 m、1 次降噪。
关闭物理天空、VSM、SSR、GI、Bloom、自动曝光和时域重建，原生输入/输出分辨率、pixel ratio 1。

```powershell
cd examples
npm run demo:ao-room
```

地址：`http://127.0.0.1:5179/modules/xegtao-living-room/index.html`。
首次启动使用源模型自带相机（离线转换 glTF -Z 相机方向），没有多机位。
点击画面后拖动鼠标环顾、WASD 移动、Q/E 升降、Shift 加速、Ctrl 慢行。
H 隐藏面板；恢复相机和恢复参数是独立操作，不改变对比时的机位。

白模 / 原材质切换使用现有 native Material Graph 的动态数值输入，
保持同一几何、实例、纹理资源与 XeGTAO producer/consumer，不重载模型或创建第二个 Renderer。
白模输出统一 base color、roughness=1、metallic=0、normalTS=(0,0,1)、
occlusion=1、emissive/specular/clearcoat/translucency=0。
原材质使用源图输出（不人为增强 AO）；间接漫反射与 base/coat 环境镜面消费屏幕 AO，
直射光与自发光不消费屏幕 AO。面板可分别观察这些分量，并切换 SSSR；
SSSR 的 receiver response 与被替换的环境 baseline 使用对应同一个 lobe AO 因子。
经用户确认，仅在派生观察资源中关闭 TvBevel、CandleHolders、RadioGlass、BlackMarble
四个材质的透射（当前引擎明确不支持）；其余属性、几何和图像 payload 保留。
原始 GLB 不修改，原始与派生 source hash 均记录在 scene-info 中。
白模中的原材质纹理采样仍然存活，因此白模不代表更低成本的渲染基准。

诊断视图直接读取当前生产 XeGTAO 法线、weighted depth mip 0–4、Raw、Temporal、Spatial、Edges、Final。
Scalar Raw/Temporal/Spatial 为线性可见度；Full-Rate Resolve 才应用 finalValuePower 和 strength。Directional Raw 保留源曲线。
关闭 AO 后 Final 为中性白；中间产品选项不可用。
时域开关作用于白模/原材质正常照明和“纯 AO · FSR3 时域重建”视图，
保持 renderScale=1，使用统一 FSR3 owner 的 Native AA 模式。
纯 AO 的 FSR3 预览在重建前输入灰度，复用同一颜色历史。Scalar 自身始终使用低率 AO 专用历史，独立于颜色时域开关。
“纯 AO · 全率 Resolve”和中间视图关闭颜色抖动/重建，但仍读取真实 Scalar AO 时域链；ao-temporal 是专用 AO 历史结果。

保存 PNG 在实际提交帧的画布上执行，保存完整视口而非 UI。
随后的“导出参数 JSON”对应最近保存的那张 PNG（文件名有相同 frame）；
尚未截图时导出当前参数。JSON 包含模型 hash、相机、AO、曝光、分辨率和时域状态。
可通过 `window.__aoRoom.report()` 只读查看状态，`dispose()` 释放场景。
重型 DevTools 默认不挂载，按需使用 `?devtools=1`。

## 重新 cooking

源 GLB 与生成的本地包不随 Git 提供；不能假定 checkout 已包含 `.local/assets/xegtao-living-room/`。
需要用户提供原始 GLB（SHA256 `ca63016604a24a317ed452c7194bbcc3fb7f7c3af2f233a933ba9027aa7e758e`），
放在 `examples/assets/living_room_2_extended.glb`，或通过命令参数指定其真实路径。
脚本先核对源 hash，再生成完整包；缺源或 hash 不符不会替换已有发布资源。
源 GLB 及完整 cooked 包必须留在本机。相机/边界元数据位于 `assets/scene-info.json`，
启动时核对其源 hash 与 cooked 清单一致。

```powershell
cd examples
npm run cook:ao-room
npm run typecheck:ao-room
npm run build:ao-room
```

源文件位于其它目录时，使用 `npm run cook:ao-room -- "D:\assets\living_room_2_extended.glb"`。
全库 `npm run build` 也会打包此完整闭包；它不会忽略缺失资源或排除本示例。

重新 cooking 沿用现有 `cook-offline-scene.mjs`：完整几何和实例，schema4 virtual image products，
固定 High / AVIF quality 80 / speed 4，无图像尺寸缩减。
需要 EEngine 的新鲜 `build:test`、当前原生几何 cooker、canonical resampler、Sharp 和 AVIF 工具。
这些先决条件与其它离线 cooked 示例相同。cook 脚本核验完整包再发布，
不把编码缓存或 scratch 复制进运行资源。固定 High 不代表完成图像质量搜索。
源模型由用户提供，源许可未在此新增推定或再分发授权。

本轮使用 libavif v1.3.0 官方 Windows release（二进制 hash 记录在 scene-info），
其编码器为 aom 3.12.1，与旧 E0 源码构建基线的 aom 3.12.0 不同；
仍使用相同的固定 High 参数，不宣称编码字节相同或完成质量搜索。
几何 cooker 使用当前仓库源码重新编译；当前机器默认 GCC 8 无法编译，
使用本地 LLVM-MinGW 20261020。

静态构建复制完整 cooked 闭包；Spark shader 分发沿用现有 image-kernels 插件的授权 scope。
本地观察可用固定 revision 的 local-evaluation sources。

## 成本和验证边界

- 一个场景 / Renderer；几何 residency 配置 128 MiB，由实际 adapter limits 决定是否可创建。
- 环境输入为 16×16 常量 half-float radiance，复用现有 authored IBL producer/consumer。
  初始化进行既有 IBL 预处理，不增加每帧天空计算或独立提交。
- 材质切换增加有界的输出 mix 与每材质一个动态标量，无额外几何或屏幕输出。
  每帧工作仍由现有几何、材质、XeGTAO 和 Present owner 执行。
- 只显示一个诊断视图；截图按用户操作导出，平时无逐帧图像 readback。
- 与上游算法数值一致性、正式画质及性能资格不由该示例页面宣称。
