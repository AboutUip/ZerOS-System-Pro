# DMAOperation 登记

> 所属协议：ZerOS DMA Protocol（ZDMA2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./DMAOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`copy`|domain epoch spans:bytes -> copied ; 每项 source,target,length 三个字，地址为域内 IOVA|
|<a id="n2"></a>2|`fill`|domain epoch target length byte -> filled ; byte 为 0..255|
|<a id="n3"></a>3|`drain`|channel -> - ; 此通道此前任务均已向内存发布|
