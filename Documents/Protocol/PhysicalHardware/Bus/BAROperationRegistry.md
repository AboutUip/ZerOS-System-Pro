# BAROperation 登记

> 所属协议：ZerOS BAR Protocol（ZBAR2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./BAROperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`region`|index -> size rights widths ; 1 起，widths 低四位依次指 1/2/4/8 B|
|<a id="n2"></a>2|`read`|region offset width -> value ; 一次寄存器访问，零扩展|
|<a id="n3"></a>3|`write`|region offset width value -> - ; 无效高位必须为零|
|<a id="n4"></a>4|`ring`|queue tail -> - ; release 发布生产者序号并唤醒设备|
