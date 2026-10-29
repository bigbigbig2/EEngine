---
id: temporal-fsr3-unification-execution
state: current
verifies:
  files:
    - OEngine/src/render/passes/fsr3
    - OEngine/src/render/temporal/NativeTemporalSeed.ts
    - OEngine/src/render/program
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/src/shaders/ambient_occlusion_composition.ts
    - OEngine/src/shaders/native_surface.ts
    - OEngine/src/debug/RenderDebugView.ts
---

# 统一重建实施

用户授权一次完成架构闭包后集中测试。

1. 统一 FSR3 owner、1:1 支持、FrameProgram/Bindings/Renderer/Seed 与退休：完成。
2. AO source composition、jitter 开关、单帧/时域观察与示例：完成。
3. 原 owner contract 退休，生命周期与独立质量迁到统一 owner；旧算法只留测试参考：完成。
4. 集中编译、真实 GPU 数值/生命周期、完整示例检查与收口复查：完成，结果如下。

来源、成本与拒绝新 AO history 的理由见唯一设计 [temporal-fsr3-unification](../next-design/temporal-fsr3-unification.md)。

## 2026-10-29 实施与检查结果

架构复查：生产不再导入 NativeTemporalV2/native_temporal_amd；Native AA 和 Upscaling 只选择尺寸模式，均使用 FSR3 stage、同一 classification 和 history owner。修复原 `canRetainHistory` 排除1:1造成的逐帧失效；普通帧不重分配或重置。保留单 command、提交后换槽、abort/retry、空场景退休、三在途和实际 fence。没有 AO 专用历史、算法简化或第二生产 backend。multi-bounce 仅施加于环境 diffuse fallback 一次，min策略不改已有 SCGI 覆盖分支；没有向直接光/镜面重复施加 AO。

观察闭包：原 `ambient-occlusion` 仍为单帧空间输出，新增 `ambient-occlusion-temporal` 在 FSR3 前输入 unit-exposure 灰度。视图切换失效原颜色历史；测光保留真实 scene HDR，并在 FrameProgram 声明实际 radiance 依赖。FSR3 重新启用恢复 jitter，显式 jitter 修改会使历史失效。正常场景不生成预览纹理或 unit-exposure 产品。客厅完整离线 cooked 场景保留；Vite dev 服务补齐包的 Content-Length/Range。4个材质关闭透射沿用用户批准范围。

集中验证环境：Windows、Chrome 156.0.8078.73、WebGPU 实际 NVIDIA/Turing 非 fallback adapter。最终 test build 的 source SHA256 为 `76600e58ce71c3c85854baae09f5c7703e569559de8ba90d34f8b1a104e499d1`，output SHA256 为 `dbcce01f6c6d85a5b2c74d338339724fd0898954d3580e6d96e6618c5ca79603`。原始报告位于忽略的 `.local/validation/temporal-unification/`；GPU 作业串行。

- `OEngine` 的 `npm run build:test`、`npm run build` 通过；Dungeon、客厅、AO lab 类型检查通过；Dungeon、客厅静态 build 通过。
- 五个明确选择的 Node 文件共33项通过：`fsr3-frame-lifetime`、`frame-program`、`temporal-fabric`、`render-layer-ownership`、`direction-a-pipeline-squeeze`。覆盖1:1保持、resize abort、角色/量化常量、candidate/退休容量、fence释放和图产品接线。
- 最终新鲜 build 的真实 GPU `ao-composition`、`fsr3-native-aa-quality`、`native-surface-production` 全通过。AO 多项式24组，最大绝对误差约 `3.41e-7`，保留源拟合1.0001轻微超界；FSR3 保留原16组独立解析刺激及原容差，包括静态薄线、慢/快运动、光照/曝光变化、HDR、遮挡揭露、替换、外部 jitter/部分域及1080p数值。实际 Renderer 验证功能组合、AA/超分/旁路、abort/retry、resize、相机、空场景、三在途、释放/退休、device恢复与异步pipeline准备。测试刻意注入的提交失败作为预期异常保留，没有吞错。
- `node validation/labs/temporal-fsr3/chrome.mjs` 完整场景6项通过，错误列表为空：Dungeon 1280×720 Native AA、AO预览、960×540→1280×720超分、1001×703切回原生；另检查关闭/再开启和单帧无jitter；客厅正常画面、AO预览。两种模式普通帧的 generation/invalidations 均稳定。截图已人工检查。
- `--scene=living-room` 追加检查3项通过，实际控制器移动期间历史不reset，停止后稳定；释放后错误列表为空，保留移动画面截图。

原失败保留并分类修复：初次类型检查的合同块误编辑/writeBuffer参数错误；旧ownership正则不接受真实多行调用；冻结质量参考新增异步pipeline预热；Renderer fixture硬编码旧VSM常量偏移导致越界；浏览器脚本只派发input未应用change。均局部修正并重跑受影响检查，没有放宽画质容差、缩小完整场景、恢复旧owner或增加production兼容桥。最终 GPU 报告前缀为 `final-`；浏览器初次失败保存为 `scenes/initial-report.json`。

本轮闭合功能及必要成本/容量检查，没有进行整 Renderer 同条件FPS/P50/P95提速验收，也未运行六族256帧的完整1080p矩阵或跨设备资格。不能由统一owner或逻辑history容量减少推导净提速；directional-high、环境方向消费和SCGI组合研究不属于本轮授权的重建修复。模块在此关闭，停在下一模块边界。

## 2026-10-29 用户反馈后的实际输出补查

前述合同/历史和截图检查不足以认定用户实际页面及最终AO可见性已验收，不能将“history valid”当作降噪效果。用户截图对应的存活标签页经实际状态读取仍为旧生产 `native-temporal`：`fsr3Generation=0`、`nativeTemporalGeneration=3`、`jitter=false`，DOM只有旧 Screen AO 单帧选项。服务器内容已经是新提交 `ff2d127a`，旧标签页未重新加载。重新加载后的实际标签页具有 `ambient-occlusion-temporal`，`reconstruction=fsr3`、`fsr3Generation=6`，提交jitter非零。此为运行版本与控件状态问题，未据此改写生产算法。

新增 `validation/labs/temporal-fsr3/ao-output.mjs` 和像素指标helper，使用独立Chrome profile，现有5173服务、1920×842输出、完整Cooked Dungeon及两个实测机位。关闭VSM/SSSR/Bloom，保持源AO半径/18样本/1次空间降噪、同曝光和同机位；逐项比较最终着色AO开/关、纯环境漫反射AO开/关、单帧空间AO和64帧后FSR3 AO预览，另保存32帧后的预览。正式生产owner与正常图路径均未替换。两次共14张实际输出保存于 `.local/validation/temporal-output/` 及其 `contact/`，两次通过、页面/console错误列表为空。

近景结果：最终着色采样域中约2.55%的像素因AO变暗超过2/255，纯环境漫反射约3.80%，证明AO并非没有进入最终consumer；当前照明下贡献仍然偏弱，不把此结果称为画质达标。相同平坦区域8709个采样像素的高通RMS由0.004154变为0.002475，比例0.59575，约降低40%；另一机位比例0.68313。该指标使用两张图平均低频信号选择同一mask，排除背景、深接触梯度和几何边缘；只是实际显示噪声代理，不是独立AO golden、整体质量或性能资格。新回归断言检查最终与diffuse实际像素变化、平坦区域高通能量降低、FSR3实际history与jitter，补齐此前仅看接线/历史的覆盖缺口。

正常着色不会呈现纯灰度AO一样的压暗幅度：源策略仅对环境diffuse应用min(screenAO, materialAO)与multi-bounce，直接太阳光不乘屏幕AO；用户同时关闭VSM，因此未遮挡的直接光仍照亮地板/接缝。没有为制造更强观感而将AO错误地乘到所有光照。directional-high、方向环境消费与SCGI组合仍未在此模块实现，不能将本次统一重建收口表述成完整五步AO设计已完成。

保留一次实验脚本隐藏面板后调用可见性selectOption失败，改为与控件相同的change事件后重新完成全链；没有放宽数值断言或改场景。普通版与 `--contact` 版的GPU作业顺序执行。新增内容只涉及实际输出验证及记录，没有生产源码变更。

## 2026-10-29 成本与可见收益诊断

用户反馈统一后性能差、仅AO调试图明显。新增 `validation/labs/temporal-fsr3/cost.mjs`，在相同1920×842近景、完整Cooked Dungeon、原半径/18样本/1次降噪、固定曝光、VSM/SSSR/Bloom关闭条件下，串行采集4个配置各48帧的原生GPU timestamp。采样期间暂停用户交互Renderer，结束恢复；使用独立Chrome profile。4份capture均finalized，无incomplete frame或页面错误；原始数据与按帧聚合的stage摘要位于 `.local/validation/temporal-cost/`。这是有界诊断，没有进行正式温控与多轮交错资格；各配置Surface等共用阶段明显波动，禁止把总帧差直接当作AO/FSR独占成本。采样后GTX1650Ti温度为88℃，不能倒推采样窗口内频率或将其认定为唯一原因。

正常AO+FSR窗口的stage原生查询和P50：Surface约23.53ms，FSR3约10.89ms，XeGTAO约6.91ms，Visibility约4.02ms，Seed classification约0.88ms；最早至最晚原生GPU时间戳跨度P50约49.53ms，CPU编码观测跨度P50约2.65ms。阶段查询和不是GPU elapsed frame；跨度包含原生查询之间的间隔，也不覆盖完整提交/显示延迟。FSR3内部Accumulate约4.40ms、Reactivity约1.75ms、ShadingChange pyramid约1.67ms、PrepareInputs约1.15ms；XeGTAO Main约5.25ms。其它窗口FSR3约7.64–13.22ms，不能承诺固定净耗时或优化收益。AO预览仍执行正式Surface/测光等工作，再加入灰度输入，因此不是仅有AO+FSR的成本基准。

近景像素结果同时确认收益弱：最终着色AO开/关的采样域显示均值分别0.311809/0.312388，差约0.000579，即0.148个8bit灰阶；仅约2.55%采样像素暗化超过2/255。纯环境diffuse对应均值0.083075/0.084054，屏幕AO调试输出均值约0.8725。直接光不乘AO不能单独解释全部差距；最终是环境diffuse份额、颜色/材质分布、既有材质AO的min重叠及multi-bounce共同压缩了标量AO的可见增量。现有证据证明接线与非零贡献，不能证明当前组合的画面收益足以抵偿成本。

优化依据应调整为：先解决Surface与统一FSR3的真实热点，再集中处理XeGTAO Main；FSR3允许同一算法内的1:1权重/精确采样/局部读取等价特化，须保留重投影、拒绝条件、裁剪、锁与历史生命周期。不能由本次诊断恢复Native V2、另造AO history、降低选定质量或宣称已经提速。本次只补成本定位与可见收益记录，生产实现尚未做新的性能优化。
