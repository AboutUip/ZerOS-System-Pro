# Instruction 登记

> 所属协议：ZerOS CPU Protocol（ZCP3）
> Registry > Index > 正文摘要。未列编号保留。

状态均为已登记。2026-12-13 建立；追加先登记未用编号和完整语义，再更新[索引](./InstructionIndex.md)、正文和机器清单；禁止重用编号。

|编号|名称|参数与结果 / 语义|
|---:|---|---|
|<a id="n0"></a>0|`nop`|无副作用|
|<a id="n1"></a>1|`const`|D=I 的 64 位原始位型|
|<a id="n2"></a>2|`mov`|D=A|
|<a id="n3"></a>3|`add`|D=A+B|
|<a id="n4"></a>4|`sub`|D=A−B|
|<a id="n5"></a>5|`mul`|D=A×B|
|<a id="n6"></a>6|`udiv`|D=无符号 A/B 商，除零陷入|
|<a id="n7"></a>7|`sdiv`|D=有符号 A/B 向零截断，除零陷入|
|<a id="n8"></a>8|`rem`|D=无符号 A 除以 B 的余数，除零陷入|
|<a id="n9"></a>9|`and`|D=A 按位与 B|
|<a id="n10"></a>10|`or`|D=A 按位或 B|
|<a id="n11"></a>11|`xor`|D=A 按位异或 B|
|<a id="n12"></a>12|`shl`|D=A 左移 B 低六位|
|<a id="n13"></a>13|`shr`|D=A 零扩展右移 B 低六位|
|<a id="n14"></a>14|`sar`|D=A 符号扩展右移 B 低六位|
|<a id="n15"></a>15|`eq`|D=(A=B)|
|<a id="n16"></a>16|`lt`|D=(有符号 A<B)|
|<a id="n17"></a>17|`ult`|D=(无符号 A<B)|
|<a id="n18"></a>18|`load`|D=地址 A+I 处 W 字节，零扩展|
|<a id="n19"></a>19|`store`|将 B 低 W 字节写到地址 A+I|
|<a id="n20"></a>20|`cas`|原子比较地址 A 的 8 B 与 B，相同写 C，D=旧值|
|<a id="n21"></a>21|`fetchadd`|地址 A 的 8 B 原子加 B，D=旧值|
|<a id="n22"></a>22|`fence`|全序读写屏障|
|<a id="n23"></a>23|`jz`|A=0 时 PC=下一 PC+I|
|<a id="n24"></a>24|`jnz`|A≠0 时 PC=下一 PC+I|
|<a id="n25"></a>25|`jump`|PC=A+I|
|<a id="n26"></a>26|`call`|D=下一 PC，PC=A+I|
|<a id="n27"></a>27|`svc`|A 指向一个请求信封，走内核陷入，D=完成状态|
|<a id="n28"></a>28|`yield`|让出当前执行权|
|<a id="n29"></a>29|`move`|将 B 起 C 字节搬到 A，D=C|
|<a id="n30"></a>30|`repeat`|将 A 起 C 字节填为 B 低字节，D=C|
|<a id="n31"></a>31|`movev`|A 指向 B 个三元组，D=总字节|
|<a id="n32"></a>32|`compare`|A、B 起各 C 字节字典序，D=−1、0 或 1|
|<a id="n33"></a>33|`locate`|A 起 B 字节中查找 C 低字节的第 I 次出现，D=零基偏移或全一|
|<a id="n34"></a>34|`scanv`|A 起 B 字节扫描并更新 C 指向的状态，D=B|
|<a id="n35"></a>35|`transcode`|A 起 B 字节转换到 C 指向的目标记录，D=写入字节|
|<a id="n36"></a>36|`submit`|A 为绑定句柄，B 指向 C 个请求信封，D=已接受前缀项数|
|<a id="n37"></a>37|`complete`|A 为绑定，B 为队列号，C 指向输出信封数组，I 为正容量，D=实际收割项数|
|<a id="n38"></a>38|`waitany`|A 指向 B 个等待项，C 为绝对期限，D=就绪项最小下标或超时全一|
|<a id="n39"></a>39|`trapret`|仅监督态，从 A 指向的帧恢复|
|<a id="n40"></a>40|`halt`|停止本上下文并通知监督态|
|<a id="n41"></a>41|`fadd`|D=A+B，binary64|
|<a id="n42"></a>42|`fsub`|D=A−B，binary64|
|<a id="n43"></a>43|`fmul`|D=A×B，binary64|
|<a id="n44"></a>44|`fdiv`|D=A/B，binary64|
|<a id="n45"></a>45|`flt`|D=(binary64 A<B)，NaN 返回 0|
|<a id="n46"></a>46|`itof`|D=有符号 A 转 binary64|
|<a id="n47"></a>47|`ftoi`|D=binary64 A 向零取整转有符号整数，越界或非有限陷入|
|<a id="n48"></a>48|`spread`|以 B 起 I 字节模式循环填满 A 起 C 字节，D=C|
|<a id="n49"></a>49|`span`|A 起 B 字节内等于 C 低字节的最长前缀长度写 D|
|<a id="n50"></a>50|`scan`|与 scanv 同布局；仅更新由 I 选择的单项计数及其跨块状态|
|<a id="n51"></a>51|`vector`|A、B 指向两个源，C 指向输出，I 选择向量算子，D=元素数|
|<a id="n52"></a>52|`trapset`|仅监督态，登记 A 为本核陷入入口，B 为该核陷入栈顶|
|<a id="n53"></a>53|`sum16`|A 起 B 字节按大端 16 位字一补码累加并折叠进位到 C 种子，D=16 位校验和|
|<a id="n54"></a>54|`f32op`|I 子操作 0..12 的 binary32 运算/转换；D/A/B 为寄存器，binary32 位型在低 32 位、高 32 位清零|
|<a id="n55"></a>55|`f128op`|I 子操作 0..14 的 binary128 运算/转换；D/A/B 为寄存器对低字基址（高字在 rN+1，N≤62）|
|<a id="n56"></a>56|`platform`|仅监督态，I 为平台操作选择器，A 指向 B 个连续参数字，D=结果|
