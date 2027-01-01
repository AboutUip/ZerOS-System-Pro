# 网卡参考实现

参考插头位于扩展口 `1`，设备协议是 [ZNC2](../../../../Documents/Protocol/PhysicalHardware/Nic/ZNC2.md)。`Provider/NicChannelPort.ts` 将 [内核端点 6](./Endpoint6-Draft.md) 的租约和事务转成对 Rust `/nic2` 的标准 ZNC2 会话。`Driver/Nic/` 保留客机 Ethernet、ARP、IPv4、ICMP、UDP、TCP、DHCP、DNS 和 HTTP/TLS；宿主只处理链路和帧。替换插头时由 `ActiveProvider/` 导出 `ActiveNicProvider`。

## 参考服务

`Server/` 只使用 Rust 标准库，可用 `node ZerOS-PRO/Hardware/Nic/Server/build.mjs` 构建。Rust 进程监听 WebSocket；`--addr 127.0.0.1:0` 让系统选择回环临时端口，启动日志打印实际 `/nic2` URL。旧 `/nic` 是独立的历史服务端点。

`/nic2?wire=...` 选线：

| 线 | 行为 |
|---|---|
| `virtual` / `virtual:NAME` | 独立虚拟交换机。端口只在所属段内学习、转发或泛洪，不使用宿主外网。 |
| `loopback` | 内链；帧回到此会话的收队列，允许内部原始字节帧。 |
| `udp:IP:PORT` | 一帧对应一个 UDP 数据报，客机端只接受已验证的数字 IPv4 和端口。 |
| `radio:data` | 复用宿主已有无线关联，要求数据面可用且存在 station MAC。不扫描或加入其它网络，旧控制事件不会进入数据队列。Windows 使用 WLAN API 和 Npcap；Linux 使用 nl80211 + AF_PACKET；macOS 使用 CoreWLAN + BPF。未就绪时明确失败。 |

Rust ZNC2 会话根据配置设置各方向队列数；多 RX 队列从配置生效后按流哈希，同流保序。标准 `tx`、`rx`、`stats` 等价于队列 1；显式操作号 5、6、7 操作指定队列。每个接收队列深度为 256，满时丢最旧帧并计数。参考 provider 为每条端点 6 租约默认分配 1 RX / 1 TX，支持分别指定 1–8。客机通道写上限 65584 B；直接使用 `/nic2` 的帧与批上限由该会话配置决定。

## 验证

引导时插头不连接 Rust。独立格式自检、隔离 WebSocket 与真实本地 Rust 的运行说明见 [`../Test/README.md`](../Test/README.md)。客机配置和接口见 [`Driver/Nic/README.md`](../../../../Driver/Nic/README.md) 与 [`Driver/Nic/NETLIB.md`](../../../../Driver/Nic/NETLIB.md)。
