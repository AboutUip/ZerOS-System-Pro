# IRQOperation 登记

> 所属协议：ZerOS IRQ Protocol（ZIRQ2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./IRQOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`route`|vector priority cores:bytes -> epoch ; cores 为 u64 核号数组，非空不重复|
|<a id="n2"></a>2|`raise`|vector count -> sequence ; 增加正事件数|
|<a id="n3"></a>3|`mask`|vector enabled -> - ; enabled=1 屏蔽，0 解除|
|<a id="n4"></a>4|`claim`|core -> vector sequence count ; 原子领取最高优先级待处理批次|
|<a id="n5"></a>5|`eoi`|vector sequence -> - ; 结束该领取批次|
