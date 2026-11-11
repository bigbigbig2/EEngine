# Mesa Commons · Sky & Atmosphere

这是模块示例线里的天空与大气场景。它使用一块 30 km × 30 km 的地面、粗糙度/金属度球列和彩色立方体，专门观察 Physical Sky、太阳 VSM 阴影、FSR3 时域抗锯齿、动态天空 IBL 和 aerial perspective 的组合行为。

地面、网格纹理、球体和立方体都由 Offline Asset Release V2 Cook。页面启动时只加载已认证的 `assets/cooked/release.json`，不会在浏览器里重建场景几何。地面纹理通过离线 Image Product 传输，再由固定版本 Spark 内核编码为 GPU BC7。

```powershell
Set-Location examples
yarn demo:sky
```

页面地址为 `http://localhost:5175/modules/sky-atmosphere/index.html`。重新生成提交到示例目录的离线资产：

```powershell
Set-Location ..
npm run cook:sky --prefix examples
```

`assets/cooked/` 是认证后的不可变发布闭包；源 GLB 由 `cook-assets.mjs` 确定性生成，Native 中间产物和 CAS 留在 `.local/`，不会进入 Git 或部署目录。
