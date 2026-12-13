# GPOperation 登记

> 所属协议：ZerOS GPU Protocol（ZGP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./GPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`buffer`|length -> resource ; 创建清零字节缓冲|
|<a id="n2"></a>2|`surface`|width height format -> resource ; 创建清零二维面|
|<a id="n3"></a>3|`upload`|resource offset data:bytes -> written ; 线性区间更新|
|<a id="n4"></a>4|`download`|resource offset length -> data:bytes ; 唯一显式 CPU 回读|
|<a id="n5"></a>5|`batch`|commands:bytes -> fence ; 验证整批并入队|
|<a id="n6"></a>6|`wait`|fence -> finished ; 执行真正完成的单调 ns|
|<a id="n7"></a>7|`drop`|resource -> - ; 停收新引用，最后一次使用结束后回收|
|<a id="n8"></a>8|`usage`|-> resident allocated copies readbacks ; 驻留 B、逻辑 B、复制 B、回读 B|
