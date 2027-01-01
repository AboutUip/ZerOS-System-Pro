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
|<a id="n15"></a>15|`stat64`|path:text -> meta64 ; 64 位 size、i64 纳秒 modified、完整 mode、uid、gid|
|<a id="n16"></a>16|`write64`|handle offset:u64 data:bytes -> written ; 64 位偏移写入，返回已接收前缀 B|
|<a id="n17"></a>17|`statx`|path:text -> statx ; 完整 12 位 mode、稳定 dev/ino/nlink、generation 与安全上下文|
|<a id="n18"></a>18|`getxattr`|path:text name:text -> value:bytes ; 扩展属性值，不存在 NOTFOUND|
|<a id="n19"></a>19|`setxattr`|path:text name:text value:bytes -> - ; 写入 user.*/trusted.*/security.* 扩展属性|
|<a id="n20"></a>20|`listxattr`|path:text -> names:bytes ; NUL 分隔的属性名，无属性为空|
|<a id="n21"></a>21|`removexattr`|path:text name:text -> - ; 删除扩展属性，不存在 NOTFOUND|
|<a id="n22"></a>22|`statfd`|handle -> meta ; 查询已打开对象的一致快照，改名或解除链接后仍跟随原对象|
|<a id="n23"></a>23|`statExtended`|handle path:text -> meta accessed changed dev nlink generation context:text ; 扩展属性及稳定对象身份|
|<a id="n24"></a>24|`updateMetadata`|handle mask mode uid gid accessed modified path:text -> - ; 只修改掩码选定的元数据|
|<a id="n25"></a>25|`renameChecked`|flags expectedObject expectedModified source:text target:text -> - ; 满足目标条件时原子改名|
|<a id="n26"></a>26|`setAttribute`|flags path:text name:text value:bytes -> - ; 条件创建或替换指定二进制属性|
|<a id="n27"></a>27|`makeDirectoryLabeled`|permission uid gid path:text context:text -> - ; 原子创建具有客机属主和安全上下文的目录|
|<a id="n28"></a>28|`createOwned`|mode permission uid gid path:text -> handle ; 排他创建带客机身份和模式的普通文件并返回打开句柄|
|<a id="n29"></a>29|`privateRecord`|action uid scope:bytes value:bytes -> value:bytes ; 按主体和精确作用域原子访问私有记录|
|<a id="n30"></a>30|`volumeUsage`|-> usedBytes availableBytes ; 查询卷内普通文件字节合计和底层卷可用字节数|
|<a id="n31"></a>31|`allocatedBlocks`|handle -> blocks ; 返回已打开对象的实际分配量，单位为 512 字节|
|<a id="n32"></a>32|`removeChecked`|flags expectedObject expectedModified path:text -> - ; 在同一命名空间事务内核对类型及对象条件再删除|
