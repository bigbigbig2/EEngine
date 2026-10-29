# SSSR / Geometry Lab

纯程序生成的反射实验场，不加载 GLB、纹理包或虚拟几何资产。场景使用 11 个 `BoxGeometry` 实例：哑光房间墙体、低粗糙度地面、镜面板、不同颜色/粗糙度的块体、拉丝金属块和一个自发光面板；一个无阴影方向光提供稳定的直接高光与形体明暗。

```powershell
cd examples
npm run demo:sssr-kitchen
```

地址：`http://127.0.0.1:5182/modules/sssr-kitchen/index.html`。点击视口后鼠标拖动观察，WASD 移动、Q/E 升降、Shift 加速，H 隐藏面板。只有一个自由相机。

地面 `metallic=0.35 / roughness=0.18` 展示宽阔反射；蓝色块体 `roughness=0.12`、赭色块 `0.42`、绿块 `0.72` 对照不同粗糙度；赭色块额外使用 `clearcoat=0.75 / clearcoat roughness=0.16`，用于单独检查 Clearcoat lobe；拉丝金属块 `metallic=0.86 / roughness=0.22`；后墙前方的镜面板 `metallic=0.96 / roughness=0.08`。材质完全由本例直接创建，不修改源资产。

默认 SSSR Balanced、原生分辨率、固定曝光，AO、VSM、GI、Bloom、自动曝光和 FSR3 Native AA 关闭。可以查看最终画面、Hit/Miss、Prefilter、反射 Temporal 结果与历史接受度，也可以选择 Base/Clearcoat debug lobe、roughness limit、thickness、temporal stability 和光照分量。反射只包含屏幕内可见几何；屏幕外场景按引擎环境回退处理。

保存 PNG 捕获当前视口；导出的 JSON 包含相机、设置、分辨率、debug lobe 和 GPU 错误。`window.__sssrKitchen.report()` 可查询页面状态，`dispose()` 释放场景。运行 `?devtools=1` 可使用真实 GPU timestamp capture。

## 验证

```powershell
npm run typecheck:sssr-kitchen
npm run build:sssr-kitchen
```

截图和 48 帧真实 GPU capture 脚本：`validation/labs/sssr-kitchen/capture.mjs`。它顺序观察 Balanced 与 High，不据单机噪声大的计时样本宣称跨设备性能等级。
