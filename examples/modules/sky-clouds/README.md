# Sky & Clouds · 天空与体积云

从 `modules/sky-atmosphere`（Mesa Commons）拷贝出来的天空调参示例。地面、球列和立方体直接复用模板的离线 Cook 发布闭包
（`modules/sky-atmosphere/assets/cooked/`），本示例只负责天空：

- Physical Sky（Takram 大气）+ 太阳方位 / 高度 / 强度 / 色调、天空亮度、固定曝光、Bloom
- 三层体积云（低层积云 / 中层高积云 / 高层卷云），每层高度、厚度、密度、形状、细节、对比度可调；风速与风动画
- 高度雾（能见度、底高、衰减、各向异性 g），用于地平线附近的水汽和日晕
- 预设：`晴空积云`、`粉霞黄昏`、`橙色日落`、`月夜（占位）`；URL 参数 `?preset=dusk&camera=template`

```powershell
Set-Location examples
npm run demo:sky-clouds
```

独立端口为 `http://127.0.0.1:5193/modules/sky-clouds/index.html`，也可以在 5173 的示例库里打开
`/modules/sky-clouds/index.html`。

## 云调试面板

- `Cloud noise / debug`：形状噪声平铺尺度、细节噪声平铺尺度，单层独显（Solo），冻结时间，重置云时间 / 云历史，恢复预设
- 每层云除了高度、厚度、密度、形状、细节、对比度、高度偏置、边缘过滤外，还有垂直密度剖面 `a·exp(b·h) + c·h + d`
- 「密度步长倍率」默认 0.7：云内部的木纹条纹来自密度步进欠采样（约 130 m 一步），0.7 基本消除条纹，云耗时约 +0.3 ms；「光照步长倍率」保持 1，相邻密度格复用同一份光照
- 状态行显示云网格分辨率（内部分辨率的 1/4）和每帧推进的云时间；每帧推进超过 0.5 s 时引擎会丢弃云的时域历史，所以时间倍率上限是 8、单帧推进上限是 0.25 s

## 云质量测试

```powershell
Set-Location examples
node modules/sky-clouds/cloud-quality.mjs --label mine --compare baseline
# 临时改天气参数做 A/B：--weather '{"marchStepScale":1}'
```

在 FOV 25° 的放大天空视角下测量闪烁（静止时逐像素时间标准差）、抖动（亮度二阶时间差）、清晰度（1/2/4 px 细节能量）和各云 pass 的 GPU 时间，
结果与图片（画面 / 闪烁热力图 / 4× 放大）写到 `.local/showcase/sky-clouds/quality/<label>/`。测试时请关闭其他占用显卡的页面，否则 GPU 时间不准。

## 已知缺口

月夜预设目前只是把太阳压暗、调成冷色来近似月光：画面里没有月面纹理和星空，月亮看起来是一个暗的太阳圆盘。
这部分需要引擎在天空背景合成里增加月亮 / 星空支持。

## 云画质（2026-11-24）

引擎云时域重建：刷新像素按累积帧数与历史混合；未刷新像素保留回投历史；历史用 Catmull-Rom 采样；
相机与云都静止时原地读取历史（不重投影、不漂移）；重投影改为相对相机坐标；只有相机平移产生的真实视差（> 1/4 像素）才重新追踪。

默认“晴空积云”：

| 参数（PhysicalWeather） | 默认 | 作用 |
|---|---|---|
| `viewDivisor: 1` + `viewPhaseStride: 8` | 全分辨率 + 8×8 分帧 | 时域超分：每帧追踪 1/64 像素（光线数与原 1/2 网格 + 4×4 相同），细节 +56% |
| `marchJitter: true` | 开 | 每次刷新换步进偏移（时空 IGN），去木纹 |
| `historySamples: 31` | 31 | 累积上限（最多 63）；配合 8×8 分帧约 25 秒完全收敛 |
| `cloudReactive: 0` | 0 | 云由 FSR3 正常累积（原为 1） |
| `cloudUpsample: "sharp"` | 锐利 | 全分辨率下接近 1:1 |

45° 取景实测（对比今天上午）：静止抖动 0.739 → 0.088，关 FSR3 静止闪烁 0.515 → 0.113、抖动 0.646 → 0.012，1px 细节 0.62 → 1.34；
云 GPU 约 3.7 ms（积分 2.13 + 重建 0.71 + 分类 0.28 + 合成 0.59）。
