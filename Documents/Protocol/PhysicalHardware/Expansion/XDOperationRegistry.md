# XDOperation 登记

> 所属协议：ZerOS Expansion Data Exchange Protocol（ZXD2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./XDOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`cancel`|targetQueue targetTag -> - ; 只请求取消；目标仍独立完成|
|<a id="n2"></a>2|`barrier`|through -> - ; object 指定的数据队列直至序号 through 的全部前项已终结|
|<a id="n3"></a>3|`poll`|queue -> ready ; 当前完成项数，非消耗式|
|<a id="n4"></a>4|`wait`|queue min -> ready ; min 为 1..depth，达到或截止即唤醒|
