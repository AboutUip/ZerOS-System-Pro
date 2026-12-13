# CLKOperation 登记

> 所属协议：ZerOS Clock Protocol（ZCLK2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./CLKOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`now`|-> mono wall ; 单调 ns、Unix 纪元有符号 ns|
|<a id="n2"></a>2|`arm`|at period -> timer ; 绝对单调期限，period=0 单次，否则周期 ns|
|<a id="n3"></a>3|`await`|timer -> fired count ; 实际唤醒单调时刻及累计到期次数|
|<a id="n4"></a>4|`drop`|timer -> - ; 取消并唤醒等待者|
|<a id="n5"></a>5|`usage`|context -> runNs blockedNs ; 运行和阻塞分开累计|
