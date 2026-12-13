# MPOperation 登记

> 所属协议：ZerOS Memory Protocol（ZMP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./MPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`reserve`|space base length -> address ; base=0 自动选址，否则精确预留|
|<a id="n2"></a>2|`map`|space address backing offset length rights -> epoch ; 将预留区绑定后备对象|
|<a id="n3"></a>3|`protect`|space address length rights -> epoch ; 改变现有映射授权范围内权限|
|<a id="n4"></a>4|`unmap`|space address length -> epoch ; 删除映射并释放预留|
|<a id="n5"></a>5|`sync`|space address length -> dirtyBytes ; 完成先前脏区回写|
|<a id="n6"></a>6|`prefetch`|space address length -> scheduledBytes ; 不改变内容与可见顺序|
|<a id="n7"></a>7|`create`|-> space epoch ; 监督态创建只含保留零页的空地址空间|
|<a id="n8"></a>8|`clone`|space -> child epoch ; 监督态以写时复制克隆，保留共享属性|
|<a id="n9"></a>9|`destroy`|space -> - ; 监督态停止在途租约，释放无执行引用的空间|
