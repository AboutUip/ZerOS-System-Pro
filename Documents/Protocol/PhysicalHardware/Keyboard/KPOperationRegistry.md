# KPOperation 登记

> 所属协议：ZerOS Keyboard Protocol（ZKP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./KPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`read`|limit -> events ; 1..events 条，空时等待通知|
|<a id="n2"></a>2|`snapshot`|-> sequence pressed:bytes ; 读取截点和当前按下键列表，并清除失步|
