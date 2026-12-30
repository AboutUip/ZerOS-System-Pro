# 网卡官方实现

设备协议是 [ZNC2（重写目标，非当前实现声明）](../../../../Documents/Protocol/PhysicalHardware/Nic/ZNC2.md)。本文只描述这一份参考实现。

插头坐在扩展口 `1`。`ActiveProtocol` 是 `ZXD1`，`DeviceProtocol` 是 `ZNC2`。口编号不是协议的一部分。换插头时替换 `ActiveProvider/`，导出名保持 `ActiveNicProvider`。

## 组成

| 路径 | 作用 |
|------|------|
| `Server/` | Rust 网卡进程，零外部依赖。监听本地 WebSocket，只搬原始以太网帧 |
| `Bootstrap/NicRuntime.ts` | 宿主桥。ZNC2 `/nic2` 会话，支持默认/显式队列、批帧、事件等待与链路丢失映射，不解析网络层协议 |
| `Provider/ReferenceNicProvider.ts` | 扩展口插头。`Exchange` 读能力/选 TX 队列与模式，`Offer` 发单帧或批帧，`Carry` 按队列收单帧/批帧 |
| `Test/NicSelfCheck.ts` | 引导时的本地自检。不访问 Rust |
| `../../../Driver/Nic/` | Obr 侧：进内核的 `niccore`、底层兼容 `nic.zdll` 和高层网络库 `netlib.zdll`（见 `Driver/Nic/NETLIB.md`） |

## 单独启动 Rust

页面和 `npm run dev` 都不会拉起这个进程；Windows 发行包由 `Start-ZerOS.ps1` 启动它，默认 `-Wire radio`，可用 `-Wire virtual`（或 `loopback`、`udp:HOST:PORT`）显式覆盖。在仓库根目录另开一个终端：

```bash
node ZerOS-PRO/Hardware/Nic/Server/build.mjs
```

或者在 `Server/` 里用 C++20 之外的工具链直接编：

```bash
cd ZerOS-PRO/Hardware/Nic/Server
cargo build --release --target x86_64-pc-windows-gnu
target/x86_64-pc-windows-gnu/release/zeros-nic.exe
```

它只使用 Rust 标准库，同时监听旧兼容端点 `ws://127.0.0.1:8766/nic` 和 ZNC2 端点 `ws://127.0.0.1:8766/nic2`。ZNC2 地址写在 `NicConfig.ServiceUrlZNC2` 里，两边必须一致。每一条二进制帧是一笔请求，一条二进制帧是一笔答复，串行进行；`rx/rxQueue` 的事件等待只占用当前会话。进程没启动时，引导仍然成功，第一次交换返回状态 `2`（未就绪）。

默认启动参数是 `--wire radio`，可以显式写全：

```bash
cargo run --release --target x86_64-pc-windows-gnu -- --addr 127.0.0.1:8766 --wire radio
cargo run --release --target x86_64-pc-windows-gnu -- --addr 127.0.0.1:8766 --wire virtual
```

`virtual` 模式允许多个 WebSocket 客户端同时注册虚拟端口，不再有单客户端 `gate`。每个端口有按需创建的 1..rxQueues 个有界接收队列（每队列深度 256），队列满丢最旧帧并计数；交换机按源 MAC 学习，未知单播/广播/多播泛洪到其它端口。旧 `tx/rx/stats` 等价于队列 1，在客户端首次使用显式 `rxQueue` 前保持兼容排队；使用显式 RX 后按源/目的 MAC、IP 与 TCP/UDP 端口做稳定流哈希，同流始终同队列保序，不同流可并行。

`radio` 是产品默认线：复用宿主当前已关联的 WiFi（station→radio:link），不管理客机 WPA 密码或新 SSID。Windows 需要无线网卡、`wlanapi.dll`、Npcap（`wpcap.dll`）和访问原始以太帧的权限；Linux 走 nl80211 + AF_PACKET，macOS 走 CoreWLAN + BPF。宿主没有可用 WiFi、未关联、没有抓包驱动或权限不足时，服务/会话以明确错误失败（日志与 HTTP 503，宿主桥映射为未就绪/I/O 状态），不会静默回退到 `virtual` 或 `loopback`。

## 线

参考实现有四条线：

- `radio`（默认）：真实宿主 WiFi 射频与原始以太帧；链路打开前只认本地扫描/连接命令，链路打开后只搬原始以太网帧，并在 RX 队列前放入类型 3 链路指示和类型 4 本站 MAC；
- `virtual`：独立虚拟交换机（显式测试/自检用）。VM 的 NIC 是交换机端口，帧只在端口之间交换；不打开 `UdpSocket`，不要求宿主有外部网络。两个虚拟端口即可完成 ARP/IPv4/ICMP；
- `loopback`：发出的帧回到接收队列，自检用；
- `udp:HOST:PORT`：一帧放进一个 UDP 数据报，只作显式外部测试或 gateway。

`/nic2` ZNC2 端点支持全部四条线：请求查询串 `?wire=...` 可为 `radio`、`radio:scan`、`radio:link`、`virtual`、`virtual:NAME`、`loopback`、`udp:HOST:PORT`；缺省时使用进程启动默认线。每次切换线由宿主桥关闭旧会话并重新打开一个会话；radio 会话独占宿主无线资源，旧会话释放前新会话有短等待窗，真正并发占用返回明确错误，不换线。`/nic` 旧兼容端点保留原有单线 `OP_CONFIG` 语义，启动 `virtual` 时继续共享虚拟交换机。

驱动通过控制字 `CONFIG` 选回环、UDP、virtual 或 radio；`net::load` 在 `wire=virtual` 时显式发 `nic::configure(2)`，在 `wire=virtual:NAME` 时经字符串配置把原文送到交换机，在 `wire=radio` 时发 `radio:link`。宿主桥把配置映射到 `/nic2?wire=...`（并报告相应 `wireKind` 0/1/2/3）。裸 `virtual` 和 `virtual:default` 都留在进程启动段；`--wire virtual` 的启动段就是 `default`。`OP_CONFIG "virtual:NAME"` 只把该端口放进 `NAME`，帧不跨段。名字为空、超长或含空格与路径字符时返回状态 `7`，段和学习表都不改。

Rust 不解析以太网帧，也不实现 IP、TCP、UDP、ARP、DNS 或 HTTP。驱动拥有完整网络栈，负责连接、重传、校验、调度和缓冲。

## 能力上界

参考实现报告 / 标定：

- ZNC2 配置帧上限 `1048576` 个八位组（支持到 `33554432`）、批上限 `16777216` 个八位组（支持到 `67108832`）、每批 `1024` 帧（支持到 `65536`）；
- 每端口可标定 RX/TX 队列数，参考默认 `8`/`8`（服务器接受 `1..1024`），每接收队列深度 `256` 帧；
- 显式队列操作：`txQueue`(op 5)、`rxQueue`(op 6)、`statsQueue`(op 7)；`NicRuntime`/`NicWireSession`/`ReferenceNicProvider` 已贯通这些操作，`NicRuntime.selectTx` 和 `control` 控制字 2/3 供客机选择 TX 队列/raw-batch 模式及查询队列数；
- 驱动内部数据 API 接受双方宣告的 `1..frameBytes` 原始帧与批帧，不把外链 TCP 1460 B/以太 MTU 1500 B 当作内部帧/批次上限；外链分段由客机 `tcp.obr` 按协商 MSS 与路径 MTU 执行。

这是能力上限，不是协议上限。超过上界时网卡返回状态 `4`（`tx` 队列号越界返回 `1`，接收首帧放不下返回 `11`，断链唤醒返回 `15` 并映射为 `NicStatusLost=8`），不交半帧。

## 自检

引导时 `ReferenceNicProvider.Boot()` 只跑 `Test/NicSelfCheck.ts`，核对协议标识、能力字编解码和短答复规则，不打开 WebSocket。Rust 没启动不算引导失败。

内核侧的 `niccore::selfCheck` 通过服务 `44` 暴露：先探测控制字（含 RX/TX 队列数），再核对帧上界。它同样不要求 Rust 在线。`Driver/Nic/niclib` 增加 `sendQueue`、`sendBatch`、`recvQueueWait`、`recvBatch`、`queues`；`K/Drv/nic.obr` 描述符环改为按队列/槽按需创建，默认深度 `256`、默认帧上界 `1 MiB` 均可标定，`nicInit` 覆盖 300 槽队列、2 MiB 标定帧与队列隔离。

客人树里还有 `/app/nic`：先通过服务 `45` 把线配成 loopback，再发一帧 18 个八位组的原始以太网报文，用 `carry` 收回并逐字节比较。通过时打印 `nic self-check ok` 并退出 0，否则打印失败并以 1 退出。源在 `ZerOS-PRO/Resource/App/nic/`。

初版用户态协议栈在 `Driver/Nic/net.obr`，提供：

- `ip`：显示 `/etc/network.conf` 的地址、前缀、网关、MAC 和线；
- `arp IP`：发 ARP request，在线打印 `IP -> MAC`，超时退出 4；
- `ping IP`：ARP 解析后发 4 个 ICMP echo，在线打印 `4/4 packets received`，无 reply 退出 4；
- `/app/netecho`：向网关 `:7` 发 `netecho`，等 peer 的 `udp-echo` 回显，打印 `netecho ok 7`；无回显退出 4。

默认 `/etc/network.conf`（`provision.mjs` 只在缺失时写入）是 `wire=radio` + `mac=02:00:00:00:00:01` + `ip=dhcp`：高层库 `/lib/netlib.zdll`（`#DYN import netlib;`）负责 radio station（`radio:link`，类型 4 取 MAC）→ DHCP（选项 1/3/6）→ 填充 IP/前缀/网关/DNS，失败直接返回错误并在 `snapshot.stage` 标出阶段，不静默回退到写死地址或其它线；显式静态 `ip=/prefix=/gateway=` 或 `wire=virtual`/`virtual:NAME`/`loopback`/`udp:HOST:PORT` 仍可用，`dns=dhcp` 或 `dns=IPv4` 可覆盖 DNS。`arp`/`ping`/`netecho` 是静态链 `net.obr` 的旧命令，只读配置里的静态地址并在收发前用 `net::ready` 核对 `nic` 能力字，服务未启动、线不匹配或配置为 `ip=dhcp` 时显式失败，不静默回退。高层 API（配置/状态、解析、逐包 ping、TCP、UDP、HTTP/HTTPS、流式读取与 Phase 3 ping 选项对应）见 `Driver/Nic/NETLIB.md`。UDP 是单数据报、无 socket 表；底层 `net.udpSend` 负责分片重组，`netlib` 载荷上限 65507。固定帧和虚拟端口冒烟在本地工作区 `<local-dev-root>/Debug/nic/`（`ZEROS_DEV_ROOT`，不交付）。测试不依赖宿主 WiFi：自动测试和自检必须显式选 `--wire virtual`/`loopback` 或使用测试 radio 后端；`Toolchain/netlib-dyn.test.mjs`、`netlib-e2e.test.mjs`、`netlib-rust.test.mjs` 覆盖依赖闭包、虚拟链路全协议和真实 Rust ZNC2 虚拟交换机。
