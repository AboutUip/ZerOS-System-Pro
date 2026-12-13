# RNGOperation 登记

> 所属协议：ZerOS Random Protocol（ZRNG2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./RNGOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`random`|length -> data:bytes ; 1..requestBytes，成功必须整段|
|<a id="n2"></a>2|`health`|-> available epoch ; available 仅 0/1，恢复后更新源代|
