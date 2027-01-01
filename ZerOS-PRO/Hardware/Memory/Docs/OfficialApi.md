# 参考内存 API

`ActiveProvider/Provider.ts` 导出 `ActiveMemoryProvider`，默认转发 `ReferenceMemoryProvider`。插座调用 `MemoryInitInstance` 的自检与初始化；实际颗粒数、颗粒字节数、总容量和浅切策略由 `MachineSpec.json` 生成，见[机器布局](../../Machine/README.md)。颗粒和块的本地索引不能作为全机地址使用。

| 接口 | 地址和宽度 |
| --- | --- |
| `ReadLinearOctet` / `WriteLinearOctet` | 整机字节下标，访问 1 B |
| `ReadLinearInteger` / `WriteLinearInteger` | 整机字节下标、字节宽度，小端 |
| `ReadLinearFloat` / `WriteLinearFloat` | 整机字节下标、4 B 或 8 B 宽度 |
| `ReadLinearBit` / `WriteLinearBit` | 整机位下标，仅用于单个位操作 |
| `SetHertz` / `Metric` | 内存频率、访问统计；参数不是地址 |

主板 `MemoryChannel` 的底层入口仍携带位下标及以位计的宽度；单个位直接送到位端口，宽度大于一位时检查八位组对齐并除以 8，再交给内存 Worker 的字节端口。该通道不是 CPU 指令格式。映射到 ZCP3 的监督内存及访存指令接收字节地址。具体物理内存条款见 [ZMP2](../../../../Documents/Protocol/PhysicalHardware/Memory/ZMP2.md)。

## Obr

[`memory.mr`](../memory.mr) 声明 `load/storeOctet`、`load/store16`、`load/store32`、`load/store64` 及浮点变体。`address + 1` 指下一字节，连续 64 位整数相距 8 B。`loadFloat32` 返回 f32 位型，`loadFloat64` 返回 `double`；地址单位不因数据类型改变。`move`、`moveBytes`、`repeat` 的长度以字节计，`alloc` 的请求量也是字节数；结构体 `sizeof/offsetof` 的返回值仍是位数。
