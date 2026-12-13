# KABIOperation 登记

> 所属协议：ZerOS Kernel ABI（ZKABI2）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./KABIOperationIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n1"></a>1|`identity`|-> pid parent thread uid gid ; 当前调用者身份快照|
|<a id="n2"></a>2|`spawn`|path:text args:bytes env:bytes inherit:bytes -> process ; 新空间、独立上下文、继承表|
|<a id="n3"></a>3|`wait`|process -> exit ; 仅子进程，回收一次|
|<a id="n4"></a>4|`exit`|code -> - ; 0..255，停止进程并通知父进程|
|<a id="n5"></a>5|`open`|mode path:text -> handle ; 模式同 NAS，路径先由 VFS 解析|
|<a id="n6"></a>6|`close`|handle -> - ; 排空并释放一个引用|
|<a id="n7"></a>7|`read`|handle length -> data:bytes ; 使用共享打开说明的游标|
|<a id="n8"></a>8|`write`|handle data:bytes -> written ; 使用共享打开说明的游标|
|<a id="n9"></a>9|`pread`|handle offset length -> data:bytes ; 绝对偏移，不动游标|
|<a id="n10"></a>10|`pwrite`|handle offset data:bytes -> written ; 非追加句柄，绝对偏移|
|<a id="n11"></a>11|`seek`|handle offset -> offset ; 从文件首部起的绝对字节位置|
|<a id="n12"></a>12|`flush`|handle -> - ; 等待此前写入持久化|
|<a id="n13"></a>13|`pipe`|-> reader writer ; 创建双端流|
|<a id="n14"></a>14|`dup`|handle -> alias ; 同一打开说明，独立句柄|
|<a id="n15"></a>15|`stat`|path:text -> meta ; 布局同 NAS|
|<a id="n16"></a>16|`list`|snapshot cursor path:text -> snapshot next end entries ; 同 NAS|
|<a id="n17"></a>17|`release`|snapshot -> - ; 释放目录快照|
|<a id="n18"></a>18|`map`|handle offset length rights private -> address ; handle=0 匿名，private 为 0/1|
|<a id="n19"></a>19|`unmap`|address length -> - ; 撤销当前空间范围|
|<a id="n20"></a>20|`protect`|address length rights -> - ; 仅限原授权内改权|
|<a id="n21"></a>21|`sync`|address length -> dirtyBytes ; 共享映射同步|
|<a id="n22"></a>22|`device`|endpoint rights -> binding ; 按策略派生最小权限队列|
|<a id="n23"></a>23|`limits`|endpoint -> config ; 返回调用者有效配置|
|<a id="n24"></a>24|`sleep`|until -> now ; 单调绝对 ns|
|<a id="n25"></a>25|`thread`|entry stack argument -> thread ; 同空间新线程，r1=argument|
|<a id="n26"></a>26|`join`|thread -> result ; 同进程回收一次|
|<a id="n27"></a>27|`finish`|result -> - ; 只结束当前线程|
|<a id="n28"></a>28|`watch`|handle mask -> events ; 位 0 可读、1 可写、2 对端关闭；等待任一选中项|
|<a id="n29"></a>29|`signal`|process number -> - ; 1 中断、2 停止、3 继续、4 终止；只准获授权目标|
|<a id="n30"></a>30|`cwd`|-> path:text ; 当前绝对目录|
|<a id="n31"></a>31|`chdir`|path:text -> - ; 只改调用进程|
|<a id="n32"></a>32|`mkdir`|permission path:text -> - ; 同 NAS|
|<a id="n33"></a>33|`remove`|path:text -> - ; 同 NAS|
|<a id="n34"></a>34|`rename`|source:text target:text -> - ; 同 NAS|
|<a id="n35"></a>35|`resize`|handle length -> - ; 同 NAS|
|<a id="n36"></a>36|`setmeta`|mode uid gid modified path:text -> - ; 同 NAS，须授权|
|<a id="n37"></a>37|`syncdir`|path:text -> - ; 同 NAS|
|<a id="n38"></a>38|`fork`|-> pid ; 父得子号，子得 0，写时复制|
|<a id="n39"></a>39|`exec`|path:text args:bytes env:bytes -> - ; 成功原子替换当前映像，不返回|
|<a id="n40"></a>40|`random`|length -> data:bytes ; 经已授权熵源取得|
|<a id="n41"></a>41|`clock`|-> mono wall ; 同时钟|
|<a id="n42"></a>42|`bindlib`|path:text -> module ; 在调用者空间按格式契约装库|
|<a id="n43"></a>43|`symbol`|module name:text -> address ; 查导出地址|
|<a id="n44"></a>44|`usage`|-> runNs blockedNs committedBytes ; 进程累计时间及当前占用|
|<a id="n45"></a>45|`pty`|columns rows -> master slave ; 建立正尺寸双端终端，按读写句柄交付|
|<a id="n46"></a>46|`terminal`|handle -> columns rows flags foreground ; 当前列、行、模式、前台组|
|<a id="n47"></a>47|`setterminal`|handle columns rows flags foreground -> - ; 仅控制会话原子替换|
|<a id="n48"></a>48|`session`|-> session group ; 脱离原控制终端，以当前 pid 成为新会话和组长|
|<a id="n49"></a>49|`group`|process group -> - ; 同会话本进程或子进程入组，零表示以该 pid 建组|
|<a id="n50"></a>50|`waitword`|address expected -> value ; 对齐共享字，值不等立即返回，否则原子登记等待唤醒|
|<a id="n51"></a>51|`wakeword`|address count -> woken ; 按登记次序唤醒至多 count 个等待者|
|<a id="n52"></a>52|`enumerate`|cursor -> next end records ; 当前主体可见进程的有序分页|
|<a id="n53"></a>53|`budget`|endpoint field -> configured remaining ; field 为配置表从 0 起的字段号|
|<a id="n54"></a>54|`audit`|cursor -> next end records ; 授权只读事件分页|
|<a id="n55"></a>55|`statfd`|handle -> meta ; 打开对象一致快照|
|<a id="n56"></a>56|`umask`|mask -> previous ; 新建文件权限屏蔽，低 9 位|
