# PPOperation 登记

> 所属协议：ZerOS Pointer Protocol（ZPP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./PPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`read`|limit -> events ; 1..events 条，空时等待通知|
|<a id="n2"></a>2|`snapshot`|-> sequence active:bytes ; 所有活动指针最后状态，按 pointer 升序，清除失步|
