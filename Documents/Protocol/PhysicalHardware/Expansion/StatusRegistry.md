# Status 登记

> 所属协议：ZerOS Expansion Data Exchange Protocol（ZXD2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./StatusIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n0"></a>0|`OK`|成功|
|<a id="n1"></a>1|`INVALID`|参数或组合不合法|
|<a id="n2"></a>2|`UNSUPPORTED`|未登记或未提供的能力|
|<a id="n3"></a>3|`DENIED`|权限不足|
|<a id="n4"></a>4|`FAULT`|地址或映射错误|
|<a id="n5"></a>5|`OVERFLOW`|数值不可表示或事件失步|
|<a id="n6"></a>6|`RESOURCE`|空间、预算或分配失败|
|<a id="n7"></a>7|`AGAIN`|无信用或暂时没有进展，可待通知|
|<a id="n8"></a>8|`BUSY`|对象正使用或已经越过撤销点|
|<a id="n9"></a>9|`STALE`|代、游标或句柄失效|
|<a id="n10"></a>10|`NOTFOUND`|对象不存在|
|<a id="n11"></a>11|`SMALL`|输出过小，detail 为最小所需 B|
|<a id="n12"></a>12|`CANCELLED`|取消已生效|
|<a id="n13"></a>13|`TIMEOUT`|未提交即到期|
|<a id="n14"></a>14|`IO`|已确认无提交的介质错误|
|<a id="n15"></a>15|`LOST`|设备或连接丢失，可能提交，禁止盲重放|
|<a id="n16"></a>16|`CLOSED`|对端已关闭|
|<a id="n17"></a>17|`EXISTS`|排他创建的目标已存在|
