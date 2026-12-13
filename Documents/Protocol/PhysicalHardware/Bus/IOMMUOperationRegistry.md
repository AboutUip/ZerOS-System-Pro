# IOMMUOperation 登记

> 所属协议：ZerOS IOMMU Protocol（ZIOMMU2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./IOMMUOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`create`|device -> domain ; 新空域|
|<a id="n2"></a>2|`bind`|domain iova backing offset length rights -> epoch ; 建立设备视图|
|<a id="n3"></a>3|`resolve`|domain epoch iova length rights -> lease ; 锁定全区间|
|<a id="n4"></a>4|`release`|lease -> - ; 完成访问后释放|
|<a id="n5"></a>5|`invalidate`|domain iova length -> epoch ; 收权并等待该范围租约归还|
|<a id="n6"></a>6|`destroy`|domain -> - ; 排空设备、撤销并释放|
