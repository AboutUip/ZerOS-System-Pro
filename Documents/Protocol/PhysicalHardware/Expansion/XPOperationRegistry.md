# XPOperation 登记

> 所属协议：ZerOS Expansion Port Protocol（ZXP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./XPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`attach`|port endpoint generation -> binding ; 仅管理，未占用逻辑口绑定一代设备|
|<a id="n2"></a>2|`open`|port -> binding generation ; 以当前授权打开该设备|
|<a id="n3"></a>3|`state`|port -> endpoint generation opens ; 空口三个零|
|<a id="n4"></a>4|`detach`|port generation -> - ; 仅管理，拒绝旧代、撤销所有派生队列|
