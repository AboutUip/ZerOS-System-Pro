# 网卡官方实现

设备协议是 [ZNC2（重写目标，非当前实现声明）](../../../../Documents/Protocol/PhysicalHardware/Nic/ZNC2.md)。本文只描述这一份参考实现。

插头坐在扩展口 `1`。`ActiveProtocol` 是 `ZXD1`，`DeviceProtocol` 是 `ZNC1`。口编号不是协议的一部分。换插头时替换 `ActiveProvider/`，导出名保持 `ActiveNicProvider`。

## 组成

| 路径 | 作用 |
|------|------|
| `Server/` | Rust 网卡进程，零外部依赖。监听本地 WebSocket，只搬原始以太网帧 |
| `Bootstrap/NicRuntime.ts` | 宿主桥。一条 WebSocket，一条串行 request/reply，不解析帧 |
| `Provider/ReferenceNicProvider.ts` | 扩展口插头。`Exchange` 读能力，`Offer` 发帧，`Carry` 收帧 |
| `Test/NicSelfCheck.ts` | 引导时的本地自检。不访问 Rust |
| `../../../Driver/Nic/` | Obr 侧：进内核的 `niccore` 和给用户程序导入的 `nic.zdll` |

## 单独启动 Rust

页面和 `npm run dev` 都不会拉起这个进程。在仓库根目录另开一个终端：

```bash
node ZerOS-PRO/Hardware/Nic/Server/build.mjs
```

或者在 `Server/` 里用 C++20 之外的工具链直接编：

```bash
cd ZerOS-PRO/Hardware/Nic/Server
cargo build --release --target x86_64-pc-windows-gnu
target/x86_64-pc-windows-gnu/release/zeros-nic.exe
```

它只使用 Rust 标准库，监听 `ws://127.0.0.1:8766/nic`。这个地址写在 `NicConfig.ServiceUrl` 里，两边必须一致。每一条二进制帧是一笔请求，每一条二进制帧是一笔答复，串行进行。进程没启动时，引导仍然成功，第一次交换返回状态 `1`（未就绪）。

默认启动参数是 `--wire virtual`，可以显式写全：

```bash
cargo run --release --target x86_64-pc-windows-gnu -- --addr 127.0.0.1:8766 --wire virtual
```

`virtual` 模式允许多个 WebSocket 客户端同时注册虚拟端口，不再有单客户端 `gate`。每个端口有独立的有界队列；交换机按源 MAC 学习，未知单播/广播/多播泛洪到其它端口，队列满丢最旧帧。

## 线

参考实现有三条线：

- `virtual`（默认）：独立虚拟交换机。VM 的 NIC 是交换机端口，帧只在端口之间交换；不打开 `UdpSocket`，不要求宿主有外部网络。两个虚拟端口即可完成 ARP/IPv4/ICMP。
- `loopback`：发出的帧回到接收队列，自检用；
- `udp:HOST:PORT`：一帧放进一个 UDP 数据报，只作显式外部测试或 gateway。

`virtual` 是默认线；`loopback`/`udp:` 只能显式选择，`virtual` 失败时不会回退到它们。驱动通过控制字 `CONFIG` 选回环、UDP 或 virtual；`net::load` 在 `wire=virtual` 时显式发 `nic::configure(2)`，宿主桥翻成 `OP_CONFIG "virtual"`，因此 `/app/nic` 的 loopback 自检不会污染同会话的后续命令。裸 `virtual` 和 `virtual:default` 都留在进程启动段；`--wire virtual` 的启动段就是 `default`。`OP_CONFIG "virtual:NAME"` 只把该端口放进 `NAME`，帧不跨段。名字为空、超长或含空格与路径字符时返回状态 `7`，段和学习表都不改。客人驱动目前仍把配置文件里的后缀折叠成 `configure(2)`，所以这条路径还不会把后缀送进交换机。

Rust 不解析以太网帧，也不实现 IP、TCP、UDP、ARP、DNS 或 HTTP。驱动拥有完整网络栈，负责连接、重传、校验、调度和缓冲。

## 能力上界

参考实现报告：

- 一帧上界 `262144` 个八位组；
- 接收队列深度 `256` 帧。

这是能力上限，不是协议上限。驱动可以按控制字报告的值决定每次交多少。超过上界时网卡返回状态 `4`，不交半帧。

## 自检

引导时 `ReferenceNicProvider.Boot()` 只跑 `Test/NicSelfCheck.ts`，核对协议标识、能力字编解码和短答复规则，不打开 WebSocket。Rust 没启动不算引导失败。

内核侧的 `niccore::selfCheck` 通过服务 `44` 暴露：先探测控制字，再核对帧上界。它同样不要求 Rust 在线。

客人树里还有 `/app/nic`：先通过服务 `45` 把线配成 loopback，再发一帧 18 个八位组的原始以太网报文，用 `carry` 收回并逐字节比较。通过时打印 `nic self-check ok` 并退出 0，否则打印失败并以 1 退出。源在 `ZerOS-PRO/Resource/App/nic/`。

初版用户态协议栈在 `Driver/Nic/net.obr`，提供：

- `ip`：显示 `/etc/network.conf` 的地址、前缀、网关、MAC 和线；
- `arp IP`：发 ARP request，在线打印 `IP -> MAC`，超时退出 4；
- `ping IP`：ARP 解析后发 4 个 ICMP echo，在线打印 `4/4 packets received`，无 reply 退出 4；
- `/app/netecho`：向网关 `:7` 发 `netecho`，等 peer 的 `udp-echo` 回显，打印 `netecho ok 7`；无回显退出 4。

默认 `wire=virtual`；`arp`/`ping`/`netecho` 在收发前用 `net::ready` 核对 `nic` 能力字，服务未启动或线不匹配时显式失败，不静默回退。UDP 是单数据报、无 socket 表、无分片。`udpSend` 写出非零校验和；收到的非零校验和核对失败时，`udpRecv` 不当作投递。固定帧和虚拟端口冒烟在本地工作区 `<local-dev-root>/Debug/nic/`（`ZEROS_DEV_ROOT`，不交付）。
