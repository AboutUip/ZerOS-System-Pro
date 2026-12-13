# SPOperation 登记

> 所属协议：ZerOS Sandbox Protocol（ZSP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./SPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`create`|budget image:bytes -> job ; 独立空间，budget 为正内存字节|
|<a id="n2"></a>2|`run`|job input:bytes -> exit output:bytes ; 一次执行，输入作为标准输入，输出为标准输出|
|<a id="n3"></a>3|`status`|job -> running runNs resident ; 运行位、已用时间和驻留 B|
|<a id="n4"></a>4|`destroy`|job -> - ; 取消、停止访问并回收|
