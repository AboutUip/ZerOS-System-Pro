# NPOperation 登记

> 所属协议：ZerOS NAS Protocol（ZNP2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./NPOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`open`|mode path:text -> handle ; mode 位 0 读、1 写、2 不存在则创建、3 排他创建、4 截断、5 追加|
|<a id="n2"></a>2|`read`|handle offset length -> data:bytes ; 最多 length B，EOF 可为零|
|<a id="n3"></a>3|`write`|handle offset data:bytes -> written ; 返回已接收前缀 B|
|<a id="n4"></a>4|`flush`|handle -> - ; 此前成功写入及相应元数据已持久化|
|<a id="n5"></a>5|`close`|handle -> - ; 等在途项终结，写句柄先 flush，失败不释放|
|<a id="n6"></a>6|`stat`|path:text -> meta ; 当前一致快照|
|<a id="n7"></a>7|`list`|snapshot cursor path:text -> snapshot next end entries ; 首次两个零，续传同一路径|
|<a id="n8"></a>8|`release`|snapshot -> - ; 丢弃目录快照|
|<a id="n9"></a>9|`mkdir`|permission path:text -> - ; 新建目录|
|<a id="n10"></a>10|`remove`|path:text -> - ; 只删文件或空目录|
|<a id="n11"></a>11|`rename`|source:text target:text -> - ; 同卷原子替换|
|<a id="n12"></a>12|`setmeta`|mode uid gid modified path:text -> - ; 原子修改权限、属主、组与时间|
|<a id="n13"></a>13|`resize`|handle length -> - ; 扩展部分逻辑零|
|<a id="n14"></a>14|`syncdir`|path:text -> - ; 持久化本目录此前的变更|
