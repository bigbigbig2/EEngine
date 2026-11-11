---
state: generated
---
# 门前视角的成本模型与验证边界

## 几何与Tile复用

以工作量窗口的 `surface.audit.validPixels=P`、`recoveryEvaluations=R`、`primitiveTileOccurrences=U` 为输入：

- 当前已有Single-Primitive Tile Broadcast，预测恢复次数为“单primitive bin/tile一次，mixed bin/tile按活跃像素”。`P-R` 为当前广播已经减少的恢复次数。
- 无限容量Tile cache的保守理想次数上界为U，理想减少`R-U`。U为完整visibility key的tile内唯一数之和，并非全局唯一primitive数。一个primitive跨多个tile会重复计入；不同execution-bin共享条件还要核对。
- `1-U/R` 只是恢复次数的理想减少率，不能乘整个Surface耗时得毫秒。有限K cache还受primitive分布、属性needs、shared memory与barrier税影响。
- `Tsurface=F(Tgeometry,Tmaterial,Tibl,Tvsm,Toutputs,Register/Cache/Occupancy)`，是编译及硬件资源耦合函数，不作简单加法。

368B GeometryCompletion只是声明布局；完整winner、entry、instance等共享数据约0.6KiB/项。K=8/16增加约5–10KiB共享存储，需与现有workgroup变量共同受16KiB限制；不引入persistent buffer/pass。无限cache省次数不能证明有限cache回本。全局Visible Geometry Preparation还要支付完整key的去重、输出写回、像素索引和新pass，`368*U`只是未去重结果的布局预算，不是推荐常驻分配。

## IBL、VSM与纹理

【源码可推导】`native_environment_sample.ts` 每个oct双线性mip显式4次textureLoad；specular两个mip共8次；Diffuse4次，Coat激活时再8次。DFG单独采样。以L为真正执行IBL的像素、C为激活Coat的像素，调用级逻辑上界为`12L+8C`次显式environment load，外加L次DFG。有效Surface像素P只给出`L<=P`的上界，不能将全场景动态activation或实际cache miss编造出来。资源格式、cache与重复mip地址使逻辑load数不等于DRAM事务。

【源码可推导】VSM Stable-PCF的Castano路径每endpoint9次bilinear tap，单/双endpoint给出9/18tap上界；tap内部gather/cross-page路径另有分支。以Q为实际参与查询像素、e为平均endpoint，调用级为`9*Q*e`，不是已测动态tap。Receiver demand是Producer输入，不能冒充NativeSurface里VSM消费的参与率。Producer时间与内联Consumer分别分析。

材质静态query按精确bin屏幕覆盖加权，不等于所有条件分支都执行的动态texelLoad数；software logical-domain最坏64load不能作为全场景均值。hardwareDomain可见覆盖、动态VSM细分、Coat IBL activation没有直接counter时保持unknown。

## 输出与全屏成本

【源码可推导】HDR rgba16float=8B/像素；temporal seed=16B、response=4B、identity=16B，本帧逻辑输出44B/像素，identity双缓冲使基础物理分配为60B/像素（124,416,000B/1080p，未含其他输出）。NativeSurface有效像素与background/bin初始化共同覆盖图像，不能将background成本按有效像素归零。SSSR receiver依实际lobe ABI独立计算，不另造GBuffer。

SSSR Low-Rate为960×540、518400work pixels；Base/Coat Ray和Tile来自同encoder在覆盖前的buffer copy。全屏prepare/finish与稀疏intersect独立统计。AO Fast按rate2工作像素推导调度量，实际接受tap仍unknown。FSR3每pass按实际extent、format、dispatch讨论读写下界与shader逻辑，不把“字节多”当已测DRAM饱和。

## Slice合同

`native_surface.ts` A保留corner/coefficients锚定；B增加完整中心/邻居材质输入与导数；C进一步保留material evaluator的输出；D为真实共享BRDF的单位入射照明；E增加environment；F换为实际Physical Sun并包含environment；G为正常含inline VSM的路径。A/B/C包含人工anchor ALU且改变liveness。`G-F`、`E-D`、`C-B`、`B-A`仅作受控结构差异的观测，DCE、寄存器/occupancy、cache与下游图像均可改变，不能称某段指令的精确执行耗时。没有硬件counter，不确认register spill、occupancy或texture unit saturation。
