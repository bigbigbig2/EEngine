# SCGI / three.js Cornell Reference

这是一份**场景接线与调试示例**，不是 three.js SSGI 移植、SCGI-10 关单、画质真值或性能资格。当前按 SCGI 重构执行文档推进；three.js 仍只提供场景，不作为 GI 算法或性能基准。

## 更新 Profile

默认使用显式预算 U2048/hemi2、quarter screen field、半径1完整空间支持及4×4方向距离矩，Native材质保持full rate和安全四点重建。高级面板仍可选 all-active（本例上界8192），或自行调整诊断预算；这些不是等工作量，不能直接将帧时差当执行优化。`Updates / frame`只在预算模式生效，实际更新数由GPU live列表给出，超能力明确拒绝，不静默截断。半径1减少宽混合偏差而不是新增模糊；quarter field和较低U/N的薄边/响应取舍见当前SCGI设计/执行。

世界cache围绕Orbit target（默认`[0,7,0]`），zoom不改变关注点；平移target会正常滚动缓存。引擎`cacheFocus:null`仍跟随真实相机，范围有限；本例不靠增大voxel或加样本补远景。主视图/Native/query锥/运动仍使用真实camera，不把target当观察位置。

有效世界传输替代diffuse IBL，统计confidence仅用于调试，不再混暗能量。receiver/双field已使用64B产品与不可变精确身份快照；当前R10修复观察目标覆盖与世界输出滤波，未宣称最终AAA画质/源性能资格。

独立多产品连续运动检查（原场景、internal1、每pose恰好一个提交）：

```powershell
node validation/labs/scgi-cornell/motion.mjs
node validation/labs/scgi-cornell/zoom.mjs
$env:QUALITY_WIDTH="1920"; node validation/labs/scgi-cornell/motion.mjs
```

在仓库根目录运行。输出在`.local/validation/scgi-cornell-motion-{width}-combined/`，逐pose保存field、valid/physical-zero、Native HDR和AA最终截图与独立数据文件；不在示例生产路径加入读回。`MOTION_MODE=availability`独立跑Native有效域，绿色不代表物理准确。JSON记录静止后额外128提交的同pose差异，不把coverage通过当最终质量通过。

## 运行

```powershell
cd examples
npm run demo:scgi-cornell
```

地址：<http://127.0.0.1:5183/modules/scgi-cornell-box/index.html>。
`?paused` 首次生产提交后暂停；`?devtools=1` 显式加载现有 DevTools。
拖动旋转、右键平移、滚轮缩放，H 同时隐藏/显示两侧面板。左侧266px亮色管线图可单独收起，其ON/OFF与已应用Renderer设置同步；不是GPU耗时图。
修改选择/开关自动应用，数字输入停顿350ms后自动应用；暂停时也提交新的观察帧（Gather至少两帧消费上一提交产品）。状态角标显示等待输入/提交中/已应用，仍可用“重新应用”手动触发。
选择GI/Gather/AO输出会自动开启必要producer；关闭producer会退出其依赖视图，不保留不可显示的选择。诊断视图显示实际AA关闭状态，回到颜色视图恢复用户AA选择。
“Direct”真正关闭 GI，返回 Combined 将重新建立 GI；普通 GI debug 切换不清空 world cache，但会重置颜色 history。
“清空 GI”通过原 Renderer disable → 主帧提交 → enable 生命周期执行，不直接写内部 GPU buffer。
“累积 64 帧”只是固定提交数量，**不代表缓存收敛或每个像素历史有效**。
“PNG + 状态”保存原生 canvas 和配对 JSON；JSON 记录已应用而不是尚未提交的输入值。暂停时相机拖动/恢复和resize也会提交观察帧，不需要先恢复播放。

重新获取与 cook：

```powershell
npm run cook:scgi-cornell
node modules/scgi-cornell-box/verify-assets.mjs
npm run typecheck:scgi-cornell
npm run build:scgi-cornell
```

复用现有离线 cooker；要求已有新鲜 `engine build:test` 和本地 native geometry cooker。
依赖未变化，不运行 npm ci。运行页面不加载 three.js、不联网下载模型、不现场 cook，也不需要 Spark image kernels：本场景没有贴图。
构建产物根目录是 `examples/examples-static/modules/scgi-cornell-box/`；以该目录为静态站点根，页面路径仍为 `/modules/scgi-cornell-box/index.html`。

## 原例到底是什么

用户给的 [three.js SSGI 页面](https://threejs.org/examples/webgpu_postprocessing_ssgi.html) **没有外部 GLB 模型**。
它在 HTML 内构建 Cornell Box：五个单面 Plane、两个 Box、一个 Cylinder 灯具。
固定 three.js `0.187.0`，npm `gitHead=7e89746a687bb88271253698fa108b1dd59825d0`，MIT。
`prepare.mjs` 下载固定 HTML、SSGINode、TRAANode 与 LICENSE，验证 npm tarball SHA-512；执行上游 Cornell 场景段，用同版 GLTFExporter 导出 GLB，再交给现有 offline cook / scene-package publication。
没有手工近似重建、加厚墙、移除灯具、另找模型或引入另一套 renderer。

- 本地 GLB：`assets/source/three-ssgi-cornell.glb`，21104 bytes，SHA-256 `5b942148b3d10f4e6b8f8c446ac6ba8089c61f48bdb65ca233017f920e974074`。
- 8 个实例、290 个实例三角形；共享 mesh 后为 6 个 mesh / 286 个唯一源三角形，不能把这两个统计误当几何丢失。
- `.local/assets/scgi-cornell-box/`：当前 immutable release 发布包，场景信息同目录，cook 中间文件在 `.cook/`。GPU decoded page 与 runtime allocation 远大于下载包，不把压缩体积当显存占用。
- `verify-assets.mjs` 逐源 POSITION / NORMAL / UV / index 对照 GLB，并核对矩阵、材质、Unlit、单面、无额外 emission、8 instances 与 cast/receive flags。
- glTF 本身没有 shadow flags；通过既有 cooker 的 node extras `castShadow/receiveShadow` 保留，最终 flags `[4,4,4,4,4,6,6,0]`。仅元数据适配，不改算法。
- 二进制资产、下载源码与 vendor 在本地忽略；可复现脚本、许可证和带身份信息的 `assets/scene-info.json` 入库。

## 环境对照

| 项目 | three.js 原例 | 本示例 |
|---|---|---|
| 房间 | 宽 20 / 深 20 / 高 15；前方开放；单面墙 | 原矩阵、原几何，不归一化 |
| 相机 | `(0,10,30)` → `(0,7,0)`，FOV 40，near 0.1 / far 100 | 相同；Orbit min/max 1/100，DPR=1、renderScale=1 |
| 表面 | 红 `#ff0000` / 绿 `#00ff00` / 白；Physical 默认 roughness=1、metalness=0 | glTF metal/rough 标准材质；shader 与工作色域仍为 EEngine |
| 灯具 | `(0,15,0)`，Cylinder r2.5/h1/64 段，白 MeshBasicMaterial | KHR_materials_unlit 白；不加 emission factor / area light |
| 点光 | `(0,13,0)`，白 100 cd，distance100，decay2 | 同 position/color/intensity/range，既有逆平方范围衰减；两引擎 BRDF 仍不能认定数值一致 |
| 点光阴影 | castShadow=true，1024×1024 cube faces；仅两个盒子 castShadow | 保留 intent/instance flags；**主视图点光阴影 owner 尚未实现**，不能配置成等价 |
| 灰背景 | Scene.background `#aaaaaa`，不参与照明 | **独立纯色背景 owner 缺失**，默认黑；不拿 HDR IBL 冒充背景 |
| Ambient | `#0c0c0c`，转线性为 0.0036765073 | **独立 AmbientLight owner 缺失**，默认关闭；显式常量 IBL 近似可选，会增加环境镜面与 world miss 入射，不是等价 Ambient |
| GI | SSGI + AO，giIntensity=10 | 当前完整 production SCGI world path；不人为乘 10 追外观 |
| temporal / present | TRAA + 默认 NoToneMapping / sRGB 输出 | 可选 FSR3 Native AA + EEngine neutral display LUT；明确不等价 |

因此目前能做的是**同源场景上的可解释对照**，不是同配置、同算法、逐像素匹配。
尤其不要用 AO 遮住缺少 point shadow，不要用高曝光掩盖无 GI 覆盖，也不要把高 confidence 解释成物理准确。

## three.js 效果链分析

固定源码入口：[HTML](https://github.com/mrdoob/three.js/blob/7e89746a687bb88271253698fa108b1dd59825d0/examples/webgpu_postprocessing_ssgi.html)、[SSGINode](https://github.com/mrdoob/three.js/blob/7e89746a687bb88271253698fa108b1dd59825d0/examples/jsm/tsl/display/SSGINode.js)、[TRAANode](https://github.com/mrdoob/three.js/blob/7e89746a687bb88271253698fa108b1dd59825d0/examples/jsm/tsl/display/TRAANode.js)。

1. Scene pass 输出 beauty、diffuseColor、view normal、velocity 和 depth；diffuse / normal 改 UnsignedByte 节省带宽。
2. SSGINode 是 SSRT3 / visibility-bitmask 类屏幕空间切片采样，不是全场景 BVH path tracing。两侧 horizon + 厚度生成 32-bit 遮挡 mask，只让新覆盖角区贡献；接受带 luminance / facing / source normal 条件的 screen beauty。
3. 示例覆盖 sliceCount=2、stepCount=8，即每像素最多 32 个切片步样本；其他默认 radius12、expFactor2、thickness1、backface0、AO intensity1、GI intensity10、screen-space sampling=true、linear thickness=false、resolutionScale1。
4. GI 按 slice 数平均、乘10，再按 luminance7 封顶。这是视觉效果参数，不是 SCGI 能量校准系数，不能照抄“GI 强度10”作为物理实现。
5. 合成为 `beauty * ao + diffuseColor * gi`；TRAA 对组合颜色按 depth/motion 重投影、裁剪与累积。GUI 的 AO/GI/Direct 输出直接绕开 TRAA，只有 Combined 按 temporal 开关使用 TRAA。

限制是 screen visibility、离屏源/遮挡与采样厚度近似，优点是结构轻、对屏幕上的颜色传递反应直接。可作为可视参考，不能当 world transport 数值 oracle。

## 当前 EEngine 组合与 owner

```text
离线 GLB → GeometryProduct / materials → 现有 VG residency + GPU Render World
  → VisibilityKey + depth + shared transform/geometry
  → ScgiAnchors / requests → cascaded ScgiCache
  → ScgiQueryScene（共享 Product query cut + BVH/TLAS + native material）
  → ScgiEstimator（hemisphere / point reconnect / previous-only multi-bounce）
  → A0 统计 → 可选 A1 spatial → 可选 A2 temporal → half-res world SH field
  → Native Surface diffuse consumer
  → 可选 FSR3 Native AA → radiometry / neutral present

Gather 开启：pre 请求 → Native 写 exact source → post 补 visibility / fill / project
           → 下一提交的 signed residual → Native diffuse
XeGTAO：单独 depth/normal producer → Native IBL / micro-shadow consumer
```

- 组装：`engine/src/render/pipeline/RendererCore.ts`；宏依赖与 products：`render/program/FrameProgram.ts`、`FrameProgramLowering.ts`。
- 世界 owner：`render/gi/ScgiRenderer.ts`、`ScgiRuntime.ts`、`ScgiCache.ts`、`ScgiQueryScene.ts`、`ScgiEstimator.ts`、`ScgiFilter.ts`；不是示例自己的 GI。
- 最终 diffuse：`shaders/native_surface.ts` → `scgi_native.ts` → `scgi_occlusion.ts`。传输场已含几何可见性，screen AO 只闭合环境 fallback；材质 AO 在 transport 分支消费一次。不能照 three.js 把完整 HDR 再乘 AO。
- specular 不由 SCGI 填写；此房间 roughness1，SSSR 默认关闭。VSM 只用于已有 physical sun，不能给点光造假 shadow ID。这里关闭 sun/sky/VSM/SSSR/Bloom，不新增 frame submit。
- Unlit 语义需特别注意：`native_diffuse_hit.ts::native_diffuse_hit(unlit=true)` 将 baseColor 作为 outgoing radiance，Gather 同样共享 Native source。这不是额外添加 emissive 材质，但与“无 emission 的物理白面”不同。three.js SSGI 也能读到可见灯具的白 beauty；两者都不能简单称为仅一个点光的物理解。

## 成本与边界

无新增 production GPU 算法、资源 owner、每帧 readback 或 submit。新页面复用已有真实链；可选调试 JSON 是 CPU bookkeeping，不导出 GPU counter 假数据。
显式默认配置：24³ ×3 cascades、8192 patches、2048 updates、2 hemisphere samples、每hit一个点光/聚光灯直接采光、自动完整query slice，quarter field；query上界64 MiB / primitive shard4096；geometry runtime budget64 MiB。创建前沿现有 capability/capacity negotiation，不承诺总显存或4GB效果资格。
可选 Gather tile12/directions64/batch65536/distance3/updatePeriod4，只有开启才有相应产品；不把它默认为“免费”。
1280×720 观察记录中 world-only SCGI `currentOwnedBytes=107004600`（约102 MiB），明确排除借用几何/贴图、lighting directory、退休 query/estimator 与 driver；不与 Renderer 表机械相加，也不是正式峰值资格。样本/dispatch上界只读报告，不当实际执行计数或 GPU 时间。

## 验证与后续

真实浏览器检查：从仓库根运行 `node validation/labs/scgi-cornell/smoke.mjs`，前提是5183服务在运行。原始检查保留在 `.local/validation/scgi-cornell/`，亮色UI/自动应用版本写 `.local/validation/scgi-cornell-ui/`。
覆盖全部输出、自动producer依赖、AA状态恢复、点光/曝光/所有缓存滤波控件、AO/ambient开关、暂停相机、缓存清空、参数替换、桌面/手机resize、双面板收起和release；对实际Combined/Direct画面做非零差异检查。`node --test examples/tests/scgi-cornell-views.test.mjs`验证UI依赖规则。不是 SCGI 高spp 数值 / 动态稳定 / device-loss / 长窗口性能验证。
目前截图能看到颜色传递，也能看到块状场、不均匀与缺乏接触阴影。后续先独立核对点光阴影、Unlit source、曝光/显示与直接光，再分离 cache coverage / A0-A2 / Gather / FSR3，避免同时调整所有效果。SCGI 算法修复和性能资格仍归后续用户授权。
