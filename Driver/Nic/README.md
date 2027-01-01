# 网卡驱动

网卡硬件位于 [ZerOS-PRO/Hardware/Nic](../../ZerOS-PRO/Hardware/Nic/)，帧请求与答复使用 [ZNC2](../../Documents/Protocol/PhysicalHardware/Nic/ZNC2.md)。TCP、UDP、ARP、ICMP、DHCP、DNS、HTTP 及 TLS 都在客机侧实现。

物理扩展口、内核端点与进程缓冲区的地址及授权边界见[驱动子系统](../../Documents/Architecture/Driver-Subsystem.md)。

## 构建与设备边界

- 应用通过 ZKABI2 操作 22 打开进程获准的端点 6，再使用通用 read/write/close。只有可信准入可授权。句柄高字为代次，低字为 `0x40000001`。关闭或撤销丢弃未交付答复；一个句柄只能进行一条事务。
- `ZerOS-PRO/Kernel/Drv/netchannel.obr` 和参考 provider 异步转交标准 ZNC2 LINK、TX、RX、STATS 及队列操作。长 RX 在宿主执行，监督态只提交、查就绪和复制已完成答复。关闭、超时取消和撤权按句柄代次丢弃答复并关闭宿主会话。
- `nicchannel.obr` 提供共用用户封装，`niclib.obr` 导出给独立库，`niclocal.obr` 提供 netlib 内链入口。一条请求最多 65584 字节（含 ZNC2 头），答复可分段读，每次最多 4096 字节。一个物理接收队列命名域只允许一个活动句柄，避免多个进程争抢同一批帧。
- `net`、`tcp` 使用字节地址、私有进程存储及单调时钟；`stream` 用返回的连接号实现被动流。TCP 数据从 `tcp::received(conn)` 借用，直到同一连接的下一次正长度读取或关闭；UDP 内容和来源从 `net::udpData()`、`udpSourceIp()`、`udpSourcePort()` 借用到下一次收包。
- [netlib](./NETLIB.md) 提供 v3 字节缓冲接口。DHCP、DNS、HTTP、TLS、X.509 使用字节地址和字节偏移。`network::workspace()` 按需申请并复用进程私有的 6 MiB 工作区，动态缓冲按实际字节数申请和释放。

`Toolchain/Build/Plan.mjs` 和模块清单定义客机库与驱动的构建依赖。`netchannel.obr` 属于内核目标，应用只导入用户态接口。`niczo.obr` 使用同一通道及 `net` 的响应实现，需要驱动准入授权。

## 链路配置

客机 `/etc/network.conf` 提供租约配线和 IP、掩码、网关、DNS、DHCP 策略。获准进程可以用 `nic::attach()` 选择本机回环、virtual、具名 virtual、数值 IPv4 UDP 对端或宿主已关联的无线链路。该操作只作用于当前租约。原文件缺失时默认 radio + DHCP；无线模式的 MAC 来自实际 ZNC2 LINK。完整布局见 [端点 6 扩展草案](../../ZerOS-PRO/Hardware/Nic/Docs/Endpoint6-Draft.md)。

## 离线回归

准备当前的 ZCP3/ZBIN 编译器与 Toolchain 的 Node 依赖。`OBRC` 可指定编译器路径，`NIC_STREAM_TMP` 可指定已存在的隔离临时目录。

```sh
node Toolchain/nic-wire.test.mjs
node --test Toolchain/nic-stream.test.mjs Toolchain/nic-stream-channel.test.mjs Toolchain/nic-stream-tls.test.mjs
node --test ZerOS-PRO/Hardware/Nic/Test/protocol-fixtures.test.mjs ZerOS-PRO/Hardware/Nic/Test/channel-e2e.mjs
```

流测试编译真实 Obr 用户模块并由 ZCP3 执行，验证入口绑定、ZKABI2 向量、ZNC2 请求、虚拟时间和对端帧。监督态测试编译真实通道，通过物理内存桥和端口夹具验证授权、答复分段、关闭和撤销。TLS 套件保留既有算法向量和仓库内证书链。测试不需要宿主网卡、外部服务或客根。

| 行为 | 前提、操作与预期 |
|---|---|
| 输入与期限 | 非法端口、期限和句柄返回 `-7`；静默接受和拒绝返回 `-4`，遵守零或正的预算。 |
| 数据与 FIN | 空读、缓冲数据和 EOF 可区分；最后一段完整交付，重复 EOF 返回 `0`；FIN 后还可写回，有效和越界长度分别核对。 |
| 生命周期 | 匹配 SYN 发 RST，既有连接保持可用；握手后收到 RST 返回 `-5`。满载、关闭、重开与跨连接数据隔离均独立检查。 |
| 背压 | 小窗口按信用限长，零窗口等更新才发；对端不确认即使已发帧也返回 `-4`。 |

证据范围、旧用例归类与尚未覆盖的场景见[硬件测试说明](../../ZerOS-PRO/Hardware/Nic/Test/README.md)。给 `channel-e2e.mjs` 设置 `NIC_SERVER` 可额外运行本地 Rust `/nic2`；测试自行申请回环临时端口。
