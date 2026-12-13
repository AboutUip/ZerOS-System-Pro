# Section 登记

> 所属协议：ZerOS ZAP Binary（ZBIN）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./SectionIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`CODE`|1，指令流，alignment 至少 16，大小 16 的倍数，rights=5|
|<a id="n2"></a>2|`RO`|2，只读常量，rights=1|
|<a id="n3"></a>3|`DATA`|3，可写数据及零填，rights=3|
|<a id="n4"></a>4|`STR`|4，字符串，rights=1|
|<a id="n5"></a>5|`SYM`|5，符号，rights=1|
|<a id="n6"></a>6|`REL`|6，重定位，rights=1|
|<a id="n7"></a>7|`MEMBERS`|7，归档成员，rights=1|
