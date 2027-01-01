# NAS 参考实现

参考 NAS 插头装在扩展口 2，`ActiveProtocol` 为 `ZXD2`，`DeviceProtocol` 为
[ZNP2](../../../../Documents/Protocol/PhysicalHardware/Nas/ZNP2.md)。口号属于主板的部署配置。`ActiveProvider/` 导出 `ActiveNasProvider`；参考插头经 WebSocket 把二进制 ZNP2 帧送到宿主服务，默认地址为 `ws://127.0.0.1:8765/fs`（`NasConfig.ServiceUrl`）。主板不会代为启动服务，`Server/serve.mjs` 是独立服务入口。

固件用 NAS 读取 `/kernel/start` 及 `/boot` 设置。`/boot/display` 的前四字节为两个小端 u16（宽、高）；可选第五字节 0 表示固定尺寸，1 表示自动，四字节记录按固定尺寸解释。`/boot/debug` 用一字节保存开关。引导阶段和内核装载的交接见[固件说明](../../../Boot/README.md)。

## 缓冲与权限

监督态的 `obr.sys.nas` 将路径、文件句柄和字节范围打包到 ZNP2，请求和结果缓冲使用字节地址；传入 `obr::nas::read/write` 的 `span[byte]` 长度是字节数，文件偏移也以字节计。`nasHold` 是生成的监督暂存位置；目录分页输出由调用方提供缓冲。ZXD2 的 96 B SQ、64 B CQ 及队列 0 控制面属于物理扩展协议，与用户态 ZKABI2 队列相互独立。

普通进程使用 ZKABI2 的文件和目录操作，由 VFS 校验路径、身份和描述符。宿主 NAS 文件树、服务连接和扩展口句柄都不作为用户程序接口。

构建计划见 `Toolchain/Build/Plan.mjs`；`Server/build-kernel.mjs` 处理内核，`Server/build-guest.mjs` 编排完整文件树构建。正常启动只做 ZXD2 基础初始化；额外诊断才需要相应的读取测试夹具。

## 卷可用空间

`df` 经 ZKABI2 104 和 NAS Wire 30 读取宿主卷可用字节。可用字节为文件系统报告的基本分配单位乘以 **NAS 服务身份**可使用的单位数。宿主 Node 的 `fs.statfs` 提供 `frsize` 时直接使用；Windows 的 libuv 在旧接口中也以 `bsize` 提供同一分配单位。

Debian 13 的 Node 20.19.2 不暴露 `frsize`。Linux 此时由 NAS 服务以同一身份直接运行系统 GNU coreutils `/usr/bin/stat --file-system --format=%S:%a -- <卷根绝对路径>`。`%S` 是基本分配单位的字节数，`%a` 是当前服务可用的单位数；从同一次取样的两字段用整数计算。调用不经 shell，不搜索 `PATH`，固定 `LC_ALL=C`，超时为 1.5 秒。工具缺失或没有有效分配单位时返回 `UNSUPPORTED`；查询失败（包括拒绝访问、超时、异常输出）返回错误。Linux 不以首选 I/O 块大小 `bsize` 代替 `frsize`。

## 条件删除

ZKABI2 110 先按调用者的有效身份检查搜索权限、父目录写权限、粘滞位和受保护对象策略。对于 NAS 对象，内核会把授权时取得的对象号一并交给 Wire 32 核对。若调用者要求检查修改时间，保留完整的有符号纳秒值。受保护的静态 VFS 节点禁止删除；同时存在动态 VFS 节点和 NAS 对象时无法跨两处原子提交，返回 `UNSUPPORTED`。

同一服务内各绑定共享卷命名空间锁。服务在锁内核对类型与条件，预写元数据，在提交前复查队列期限并只执行一次文件删除或空目录删除。拒绝时不改变原对象；主机名项已删除但元数据发布结果不确定时回 `LOST`，调用方需重新核实。服务管理期间不要从外部改写卷。专项入口为 `ZerOS-PRO/Hardware/Nas/Test/NasRemoveChecked.test.mjs` 和 `Toolchain/kabi-remove-checked.test.mjs`。
