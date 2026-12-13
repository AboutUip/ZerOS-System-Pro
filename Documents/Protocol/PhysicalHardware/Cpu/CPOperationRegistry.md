# CPOperation 登记

> 所属协议：ZerOS CPU Protocol（ZCP3）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./CPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`create`|space image:bytes -> context ; 监督态验证装入并返回停止上下文|
|<a id="n2"></a>2|`save`|context -> state:bytes ; 在安全点停下并捕获|
|<a id="n3"></a>3|`restore`|context state:bytes -> - ; 仅停止态，同代同空间完整校验后替换|
|<a id="n4"></a>4|`resume`|context core -> - ; 在指定在线核继续|
|<a id="n5"></a>5|`stop`|context -> - ; 停止并撤销未开始操作|
|<a id="n6"></a>6|`destroy`|context -> - ; 排空、回收且不可恢复|
