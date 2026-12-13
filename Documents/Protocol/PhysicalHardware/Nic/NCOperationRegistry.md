# NCOperation 登记

> 所属协议：ZerOS NIC Protocol（ZNC2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./NCOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`link`|-> up mtu mac internal ; up、internal 为 0/1，mac 低 48 位按网络序数值|
|<a id="n2"></a>2|`tx`|batch:bytes -> sent ; 已接收完整帧前缀的帧数|
|<a id="n3"></a>3|`rx`|limit -> batch:bytes ; 1..packets，至少一帧或等待事件|
|<a id="n4"></a>4|`stats`|-> txFrames rxFrames dropped backlog ; 当前代累计与待收帧数|
