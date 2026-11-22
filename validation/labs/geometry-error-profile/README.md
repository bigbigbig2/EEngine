# 几何误差算法对照（E1）

同一份内容用不同的 `hierarchyAlgorithmVersion` cook，在固定机位、多个 SSE 下比较选中三角形、驻留页、GPU 时间和画面。两种算法生成的 cluster、group 和 DAG 逐位相同，只有 group 记录的父误差不同，所以差别全部来自 LOD 选择。

```powershell
# 1. 用两种算法 cook 同一子集并合成 release（脚本见 .local/e1-cook.mjs 的做法：
#    cookRangeScene({ mesh, hierarchyAlgorithm }) 每个模型一次，再 composeAssetReleases）
# 2. 用独立资产服务器提供其中一个 release，页面仍由示例 dev server 提供
node examples/lib/fast-asset-server.mjs --release <release 目录> --port 5178
$env:ZORAH_QUERY='?assets=http://127.0.0.1:5178'; $env:ZORAH_HEADED='1'
node validation/labs/geometry-error-profile/run.mjs <新输出目录> http://127.0.0.1:5177
# 3. 第一个目录的最小 SSE 作参考图
node validation/labs/geometry-error-profile/compare.mjs <参考运行> <运行> [<运行> ...]
```

机位：示例自带的 3 个预设加上按场景包围盒生成的 4 个环绕机位。SSE 从粗到细依次运行（默认 8、4、2、0.5），驻留只增不减，所以每个 SSE 级别结束时的驻留页是该级别全部机位的累计工作集，可在不同 release 之间比较。关闭时间抖动和 FSR3，让同一配置的画面可重复。画面误差包含右上角面板区域，只适合相对比较。

## 2026-11-22 结果

内容：Zorah 的 6 个模型（石地面 1949、拱门 363、立面装饰 276 为单面；绿篱 353、花 319、灌木 330 为双面植被），3200 万源三角形，合成后约 3900 页。参考图为 certified coverage、SSE 0.5。三角形为 7 个机位的光栅三角形之和。

| 算法 | SSE | 三角形 | 驻留页 / MiB | 相对误差 |
| --- | --- | --- | --- | --- |
| certified coverage（默认） | 8 | 3085 万 | 317 / 61 | 0.110 |
| | 4 | 4167 万 | 380 / 76 | 0.082 |
| | 2 | 5175 万 | 573 / 120 | 0.057 |
| | 0.5 | 6834 万 | 1185 / 263 | 参考 |
| max error | 8 | 200 万 | 66 / 6 | 0.216 |
| | 4 | 536 万 | 114 / 15 | 0.169 |
| | 2 | 1421 万 | 172 / 27 | 0.132 |
| | 0.5 | 4750 万 | 453 / 92 | 0.068 |

- 同一个 SSE 数值下 max error 选的三角形少 3–15 倍，但植被明显变稀、叶片变大，立面镂空变粗；certified 在 SSE 4 与参考图肉眼难分。
- 按相同画面误差比较，两者用的三角形和页数相当（max error SSE 0.5：4750 万、误差 0.068；certified 在 SSE 4 与 2 之间插值到同一误差约 4700 万）。
- 结论：certified 的误差没有系统性偏大，它的 SSE 与实际像素误差对应；max error 只是把 SSE 的刻度放宽了。默认保持 certified coverage。要以更少三角形得到同样画面，方向是更好的植被简化（保面积），而不是换误差度量。
- SSE 4 时 GPU 完整命令约 6.6–8.2 ms（certified）对 4.2–6.0 ms（max error），其中 packet 参数（索引压实）在 certified 下占 2.2–3.7 ms。
