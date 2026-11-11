---
state: generated
---
# 门前漫游测量合同

本补测包含两种输入：锁定门前构图的三轮静态窗口，以及沿同一条街道往返的慢速/快速窗口。静态与漫游结果分别保留，不能用一种替代另一种。

路线定义见 [road-conditions.json](road-conditions.json)。起终点水平距离6.4m，五处原GLB三角相交均为Street_6225，固定相机y时眼高约1.691–1.700m。视线朝向酒馆同一锚点，返回时再次经过相同位置和朝向。路线不会用改变FOV、SSE、效果质量或Admission来制造速度差异。

慢速步长为每成功提交0.025m，快速0.1m；每端暂停32个成功提交帧。按60Hz名义分别是1.5/6m/s，但**实际米/秒必须由已成功提交的相机位移/host时间差计算**。Admission deferred时不推进轨迹，因此低提交率不能让某条路线跳过待测位置。两速度必须报告实测速率，不能冒充恒定墙钟速度。每次attempt存储pose、trajectory step/phase/distance/cycle和FrameKey；诊断相机驱动CPU单独记为trajectoryCpuMs。

普通窗口20秒连续漫游，然后8秒静止观察；每速度三轮。GPU与计数分别从起点稳定重置后行走：慢速5×128帧、快速2×128帧，每种每轮至少覆盖一次完整往返与两端暂停。工作量每128帧分成2×64有界采集；分窗保留成功帧轨迹索引。Capture export间隔相机停留，不能称为无间断的GPU全程录制；连续漫游的提交/CPU证据来自普通20秒窗口。每窗记录实际采样的FrameKey、phase与位置，按空间和phase归因，不把不同位置耗时直接当算法比较。

每轮开始的settle用于建立可比起点，不在移动中等待Residency或掩盖动态缺页。第一次走过与折返、下一轮重访分别标记；当前短路段并不代表更大范围城市漫游或容量驱逐压力。几何/VT的需求、读取/上传/驱逐与VSM page更新需按真实计数回答，没有增长就如实记录，不制造“必须发生”的streaming结论。

人工输入隔离只作用于专用测试Document的DOM事件，不阻止脚本相机，不逐帧恢复静态pose，不改变Controls的正常更新调用。listeners随专用浏览器Document关闭释放。GPU counter仍为显式工作量窗口，同encoder附加census，使用现有三槽延迟readback；不会将census帧耗当普通帧耗。
