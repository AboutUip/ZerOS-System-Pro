# PMMOperation 登记

> 所属协议：ZerOS Physical Memory Manager（ZPMM2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./PMMOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`alloc`|length alignment node -> backing ; 正长度、二次幂对齐，node=0 允许任意节点|
|<a id="n2"></a>2|`commit`|backing offset length -> committed ; 让范围驻留，返回本次新增 B|
|<a id="n3"></a>3|`pin`|backing offset length -> lease ; 取得驻留租约|
|<a id="n4"></a>4|`unpin`|lease -> - ; 释放唯一租约|
|<a id="n5"></a>5|`discard`|backing offset length -> freed ; 回收可丢弃干净页并返回释放 B|
|<a id="n6"></a>6|`free`|backing -> - ; 只销毁无引用对象|
|<a id="n7"></a>7|`usage`|node -> allocated committed pinned reserved ; 单次一致快照，单位 B|
