# DPOperation 登记

> 所属协议：ZerOS Display Protocol（ZDP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./DPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`configure`|output width height -> epoch ; 正尺寸，在新代首次呈现前保留旧画面|
|<a id="n2"></a>2|`present`|output epoch surface fence damage:bytes -> ticket ; 队列接收，等待相关 GPU 完成后才可显示|
|<a id="n3"></a>3|`feedback`|ticket -> visible timestamp ; 显示为 1，被更新帧替代为 0，时间为单调 ns|
|<a id="n4"></a>4|`mode`|output -> epoch width height period ; period 为实测刷新间隔 ns，未知为零|
