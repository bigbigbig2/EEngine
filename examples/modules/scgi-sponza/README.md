# SCGI / Sponza

固定 revision 的 Khronos Sponza 离线 cooked SCGI 观察模块。它使用与
`integrated/surface-cache-gi-lab` 相同的生产 SCGI owner，目标是观察真实
复杂几何、长距离遮挡、材质纹理和 alpha-mask 对 world GI / Gather 的影响。

当前首轮只支持静态刚体材质；不扩展透明、动画、skin、morph 或动态材质。
本模块不替代现有程序化 SCGI 实验屋，也不构成 SCGI-10、AAA 画质或正式性能资格。

## Source and cooking

- three.js reference: `7e89746a687bb88271253698fa108b1dd59825d0`
- Khronos Sponza source: `8f492390ddc7a2ae221a1369ef560589cf8c70fb`
- Source license notice: `assets/source/LICENSES/CRYENGINE-Agreement.txt`

首次准备或更新本地资产：

```powershell
cd examples
node modules/scgi-sponza/pack-sponza.mjs
npm run cook:scgi-sponza
```

`pack-sponza.mjs` 下载固定 revision 的 glTF、BIN 和 69 张图片，生成内嵌图片的
`Sponza.source.glb`。`cook.mjs` 仅消费该 GLB，执行现有 offline cooker 和
`scene-package.mjs`，浏览器不直接加载原始 glTF。

本地源文件和 cooked 大文件默认不提交 Git；`assets/source/source-manifest.json`
和 `assets/scene-info.json` 记录 URL、hash、几何规模、cook profile 和 publication。

## Run

```powershell
npm run demo:scgi-sponza
```

默认端口 `5184`，页面入口为
`http://127.0.0.1:5184/modules/scgi-sponza/index.html`。

建议先用低分辨率和固定机位调试，再进行独立的 GI Off / World GI /
World GI + Gather 暖机比较。示例只消费当前 production SCGI debug settings，
不会创建第二套 GI renderer 或伪造 GPU 信号。
