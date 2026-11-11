# Virtual Texture · Island Tree

复制自 `sky-atmosphere`。保留地面、Physical Sky、太阳/VSM、FSR3 和原控制面板，场景几何替换为一棵 Island Tree。树使用已验证的官方连续 alpha、BLEND 和九张 8K VT；地面沿用原示例的网格与材质设置。

在仓库根目录运行：

```powershell
npm run cook:vt --prefix examples
npm run dev --prefix examples
```

打开 `http://localhost:5173/modules/virtual-texture/index.html`。独立启动使用 `npm run demo:vt --prefix examples`，端口 5189。

`cook:vt` 从 `sky-atmosphere/assets/cooked/` 提取现有地面的几何、网格纹理与实例块，再通过生产离线 composer 合并已完成的树 release。所有几何和图片都按原哈希复用，不调用 Native cooker 或纹理编码器。默认读取 `.local/island-tree/release/`，也可用 `--tree-release <directory>` 指定树资产包。合并产物存放于 `.local/assets/virtual-texture/`，开发服务器仅挂载该目录，构建时只导出认证的 release 闭包。

树模型来自 Poly Haven 的 `island_tree_01`（CC0）；官方 alpha 来源与转换记录见 `.local/island-tree/official-source/source-report.json`。该固定 High 资产没有完成候选质量搜索，不代表正式画质或 FPS 资格。
