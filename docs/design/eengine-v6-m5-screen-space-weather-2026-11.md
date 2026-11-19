---
state: current
verifies:
  files:
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/shaders/sssr_work_prepare.ts
    - examples/shared/ao-preset.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/shaders/weather_endpoints.ts
---

# V6 M5：屏幕空间与介质减负

目标是原生 1080p 下减少无反射和满屏光滑场景的固定 GPU 成本，压低 AO 重复几何计算与 Weather 瞬态带宽。不改 Surface/VT/VSM/GI ownership、不改输出分辨率。Bistro、Dungeon 的 M2 同机短基线分别为 GPU Union P50 16.122、13.369 ms；旧 M3 热点只用来选方向，不算本轮收益。

| 单元 | 选定设计与质量边界 |
| --- | --- |
| SSSR | Q0：WorkPrepare 先查 flags/粗糙度，空 cell 不读取身份/深度做代表面比较；无 Base/Coat 光线由 GPU 生成零时空计算 dispatch，对无效 work pixel 显式写零 history。Finish 仍完整输出 HDR，不增加按像素重排或整帧复制。Q1：在同一 owner 加 `quarter-rate`，每 4×4 从有需求的真实表面选最近代表；无兼容代表保留 IBL，不跨身份借反射。允许小反光斑、薄反射和高频细节变软或退为 IBL。已有 `low-rate` / `full-rate` profile 不改变。 |
| XeGTAO | Q1：Bistro、Dungeon 采用既有 `performance`（半宽高 8 taps、无独立 3×3 Filter）；继续保留独立低率 AO history、深度边缘重建与最终曲线。允许局部接触阴影噪声上升。引擎默认及示例可选的 `fast`、Directional/Reference 不改。相同质量的 halo 几何预解码候选经实测无收益，未采纳。 |
| Weather | FP32 联合 Beer 积分、四邻深度资格、局部雾盒和逐像素 repair 保留。Opaque endpoint 改单张 `rgba32uint`：L 的三通道 FP32 无损，T 为三个 UNORM10，误差各 ≤1/2046；不压缩透明任意 z、云时间历史或 SSSR 独立反射段。Repair 像素只在间接积分写，不先写占位。 |

## Cost Cards

- **SSSR**：增加 16 B GPU 参数（间接网格和两 lobe 总需求），空像素原有时空零写移入 WorkPrepare/Classify，单核最多四张 storage texture，无新增全屏 pass。0/50/100% 空 lobe 时省 0/2/4 个双 lobe 时空网格（Reprojected 诊断仍写满 capture）；GPU 零派发仍有编码成本，空历史由无效 guide 拒绝。Q1 1080p 518400 → 129600 work pixels，单 lobe 省 40.04 MiB work/history，双 lobe 51.91 MiB（不含不变的 Receiver/全率 HDR）。最坏扫描相同数量的源像素粗糙度，但不做 16×16 比对；追踪收益按实际 ray 数而非全帧比例计算。相对 2×2 的 break-even 是节省的追踪/时空成本大于更粗单元的选面与重建成本；空场景只接受不增加固定税。
- **AO**：不新增 bytes/ALU/atomics/barriers。一帧少一个 Filter dispatch、2 B/work 像素临时输出、固定 halo 读取与 3×3 权重算术。Main 每有效 work pixel 省四个深度 taps：覆盖 0/50/100% 时省 0 / 约 1.04M / 约 2.07M 次 1080p 深度查询；去掉的 Filter 即使空域也有原成本。不存在昂贵的运行时分档成本；下限是质量不合适的视图直接选回既有 Fast。
- **Weather**：端点驻留 32→16 B/px，1080p 固定少 31.64 MiB；一次生成加一次消费合计至少省 32 B/不透明像素，repair 不再写占位。0/50/100% 不透明时消费侧分别省 0/8/16 B 每全屏像素，封包是少量逐 lane ALU；最坏仍每不透明像素一次精确 repair，无新增 atomics/pass，保留原完整队列容量。最经济的是高覆盖和大量 repair；全背景主要只省分配。

## 切换与验证

复审增加零光线前置闸门：WorkPrepare 同时累计 Base/Coat 需求，首 lobe Args 从同一 GPU 计数为各 mip 与蓝噪生成间接网格；两个 lobe 都无光线才跳过。沿用同一 NPOT 深度归约、同一噪声相位和 trace，Coat-only 也必须构建。每视图增加一个计数字、7 组三字参数（88 B）；0/50/100% 空帧省 0/平均 3.5/7 个 1080p 前置网格，不省 CPU 编码。混合场景新增的 coat 计数在原 workgroup scan 合算，无新 barrier；密集帧只多小参数和每非空组一次 coat reservation。保留独立 Finish，暂不为单一视图引入第二条 HDR 路径。

Weather 的颜色、reactive 与 T&C 使用同一端点的 RGB T，背景使用同一已重建背景 T。Opaque 不再借无关低率格子的 T，多一次位解码也不需要额外纹理读；透明自身的积分和近层排序不变。

保留各 effect 原有提交、abort/retry、resize、device loss 与 fence retirement。SSSR 的 rate 仍进入 history key；0-ray 不是跳过 publication。Weather 端点为同帧瞬态，Producer/Resolve 一次切换，无旧格式并存。模块验收以真实 GPU 数值和生命周期、Bistro/Dungeon 同资产同移动轨迹 ABBA 的 1.5–3.0 ms GPU P50 目标和 P95 不退、原生 1080p Weather/OIT 同场/同画质工作量与时序验证为准。正式跨设备及长序列画质仍留最终集成。粗路线的自适应预算在生产落实为实际 GPU demand 决定是否发射工作，不自动改变用户选定的分辨率或采样档。

现有内核复用按[来源账本](../porting/renderer.md#v6-m5-screen-space-weather-20261119)；档位与产品格式是 EEngine 本地策略，不称新的 AMD、Intel 或 Weather 算法移植。
