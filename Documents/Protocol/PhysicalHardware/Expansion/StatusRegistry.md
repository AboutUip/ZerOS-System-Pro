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
|<a id="n18"></a>18|`NOTDIR`|要求目录的路径分量是其他对象|
|<a id="n19"></a>19|`ISDIR`|不接受目录的操作遇到目录|
|<a id="n20"></a>20|`NOTEMPTY`|要求为空的目录仍有内容|
|<a id="n21"></a>21|`NOTTY`|句柄不对应终端|
|<a id="n22"></a>22|`NAMETOOLONG`|路径或单段名称超过预算|
|<a id="n23"></a>23|`NOSPACE`|存储介质无可用空间|
|<a id="n24"></a>24|`BADHANDLE`|未打开的描述符或非法句柄|
|<a id="n25"></a>25|`TOOBIG`|参数或负载超过可接受大小|
|<a id="n26"></a>26|`NODATA`|对象存在但指定的属性不存在|
|<a id="n27"></a>27|`NOTSEEKABLE`|当前流不支持定位|
|<a id="n28"></a>28|`HANDLELIMIT`|主体可用的句柄槽已用尽|
|<a id="n29"></a>29|`INTERRUPTED`|等待被可处理信号中断，未提交数据|
|<a id="n30"></a>30|`NOCTTY`|当前进程没有控制终端|
|<a id="n31"></a>31|`ACCESS`|路径或对象访问模式不允许该操作|
|<a id="n32"></a>32|`NOEXEC`|程序映像或依赖格式不合法，未启动或替换任务|
|<a id="n33"></a>33|`CROSSDEVICE`|操作跨越不能原子更名的文件系统边界，未提交|
