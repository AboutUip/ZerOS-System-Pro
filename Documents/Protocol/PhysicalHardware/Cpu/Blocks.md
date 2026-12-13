# ZAP 批量指令

> 所属协议：ZerOS CPU Protocol（ZCP3）
> 规范性；[操作码](./InstructionRegistry.md) · [状态](../Expansion/StatusRegistry.md)

地址与计数遵循 [Wire](../Expansion/Wire.md)。块指令先读全部寄存器源操作数。除下文外，长度为零不访问数据，返回零；空查找返回全一。错误触发同步陷入，D、目标与 PC 不变。所有别名按实际后备判定；长度或向量和越界、保留位非零、重叠的可变描述符或设备副作用区均须在任何写入前拒绝。先固定映射、验证全段和所需临时资源，再开始首个可见写；执行中可抢占，不承诺整段对其他线程原子。并发改写同一普通内存需调用者同步。断电或不可恢复介质故障不能假装可重启。

- `move` 等价源快照，同一后备相交时正确选择方向；`movev` 表为 `(to,from,bytes)` 连续三字，先快照表，各项按序执行，后项能读前项结果。分散和聚集都可表达；合计字节数只算一次。`repeat` 只用低八位；`spread` 的 I 必须为正，模式先快照。不得每字节翻译、登记脏记录或在宿主间交换。连续直达范围的控制工作量与区间数和必要调度边界相关，不与字节数成比例；不要求特定 JS API。
- `compare` 比较无符号字节，取首处不同；`locate` 的 I 从 1 起；`span` 返回首个不等处下标或 B。
- `scanv` 状态为 12 字 `(lines,words,longest,scalars,other,hits,inWord,column,need,partial,minCode,needle)`。首块除 needle 外清零，needle 为 0..255。lines 计 LF；words 计从空白到非空白的跳变（初始空白，空白集合 9..13 和 32）；inWord 为布尔。column 按非 LF 字节累加，随时更新 longest，LF 归零。other 计不在 32..126 内的字节；hits 计等于 needle 的字节。scalars 只计完整合法 UTF-8 标量。多字节头保留去掉头标志的有效位、还需的续字节数和最小合法值，续字节逐次左移 6 加低 6 位，完成后校验并清零三字；非法序列陷入 INVALID，整条状态不变。块末 need 非零允许续传，最终调用者必须检查 need=0。`scan` 的 I=0..5 依上述前六字段顺序，只执行对应规则，非标量扫描不验证 UTF-8。状态不得与输入相交；计数溢出 OVERFLOW。
- `transcode` 的 C 指向 `(target,capacity,direction)`，capacity 单位 B；0 方向严格 UTF-8 到小端 u32 标量，1 反向。整段必须完整合法，缓冲不足 SMALL，禁止原地覆盖。D 不含终止符，不自动插入 BOM。
- `vector` 的 A、B、C 各指 `(base,count)`，count 必须相同且为元素数。连续小端 u32，I 为 0 加、1 减、2 乘、3 异或，模 2^32；目标与任一源同址或完全分离。按元素取两个原值再写。单个数组不超过 blockBytes。空数组只读描述符。
- `submit` 和 `complete` 遵守 Wire，批量项数均为 1..vectors；同一绑定。complete 按完成发布顺序取最多 I 项，无结果立即返回 0；`waitany` 非消耗式，表项为 `(binding,queue)` 两字，1..vectors 项，截止与完成同刻优先就绪。调度让出只影响当前上下文。gpu、文件、网络的批提交使用相同指令，不需要特权转义。

核对向量：`move(+1,+0,4)` 作用于 `00 01 02 03 04` 得 `00 00 01 02 03`。分块 `41 E4`、`B8 AD 0A 42`，needle=65，最终前六字为 `1,2,4,4,4,1`；第二块故意改为 `FF` 必须保留第一块全部状态。任一后段无权时，movev 的第一段也不得写。
