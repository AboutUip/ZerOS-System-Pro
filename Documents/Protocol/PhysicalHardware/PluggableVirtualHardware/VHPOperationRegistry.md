# VHPOperation 登记

> 所属协议：ZerOS Virtual Hardware Pluggable Protocol（ZVHP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./VHPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`enumerate`|epoch start -> epoch total next entries ; 以一致快照遍历，start 为零基序号|
|<a id="n2"></a>2|`describe`|endpoint -> config ; 取端点完整配置|
|<a id="n3"></a>3|`bind`|endpoint generation -> handle ; 打开该代端点的数据与控制队列|
|<a id="n4"></a>4|`revoke`|handle -> - ; 停收、排空或取消、失效该绑定|
|<a id="n5"></a>5|`start`|context entry boot -> - ; 仅监督态，启动已装入的停止上下文|
