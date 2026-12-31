# 网卡驱动

网卡硬件在 `ZerOS-PRO/Hardware/Nic/`，设备协议是 [ZNC2（重写目标，非当前实现声明）](../../Documents/Protocol/PhysicalHardware/Nic/ZNC2.md)。

扩展口只能由监督核访问，所以核心驱动不能做成 `/kernel/drv` 里的客核心任务。这里分成两份产物：

| 源 | 产物 | 作用 |
|----|------|------|
| `niccore.obr` | 链接进 `/kernel/start` | 在监督核上执行 `xchg` / `offer` / `carry`，把原始帧搬给扩展口 |
| `niclib.obr` | `/lib/nic.zdll` | 用户程序导入 `nic` 时装入；只填窗口并发系统调用 |
| `nic.mr` | 编译器头 | `nic::probe`、`send`、`recv`、`selfCheck`、`info`、`configure` |
| `net.mr` / `net.obr` | 静态链进 `ip`/`arp` 和 `/app/netecho`（`ping` 已改走 netlib） | 初版 Ethernet II、ARP、IPv4、ICMP echo、单数据报 UDP；不新增内核服务 |
| `netlib.mr` / `netlib.obr` + 内部源 | `/lib/netlib.zdll` | 高层网络库：配置/状态、radio station→DHCP→DNS、解析、逐包 ping、TCP、UDP、HTTP/HTTPS；详见 [NETLIB.md](./NETLIB.md) |
| `niclocal.obr` | 只链进 `netlib.zdll` | 去掉 `export` 的 NIC 用户侧副本，避免 `netlib` 暴露底层 `nic::*` 符号 |

## 系统调用

| 号 | 作用 |
|----|------|
| 41 | 探测网卡。`+128` 状态，`+192` 帧上界，`+256` 队列深度，`+320` 线的种类 |
| 42 | 发送一帧。`+192` 地址，`+128` 长度。成功回复 0，失败回复负数状态 |
| 43 | 接收一帧。`+192` 地址，`+128` 容量。成功回复帧长，失败回复负数状态；`-1` 是空 |
| 44 | 本地自检。不访问网络 |
| 45 | 配置线。`+128` 是控制字。第一个八位组 0 读能力，1 配置线；配置线时第二个八位组 0 是回环、1 是 UDP、2 是 virtual，接着 4 个八位组 IPv4，再接着 2 个八位组端口。返回状态 |

`nic::recv` 返回负数时是状态的相反数，不是帧长。`-1` 是空，`-2` 是未就绪，`-5` 是 I/O，`-7` 是参数不合法。

`nic::configure(mode, address, port)` 是驱动选线：`mode` 0 回环，1 UDP，2 virtual；`address` 是 IPv4 的 32 位值，`port` 是 16 位端口。回环/virtual 忽略后两项。Rust 不替驱动选线，也不因为某条线不可用而改走另一条。

产品默认由 `/etc/network.conf` 的 `wire=radio` 决定：`net::load` 解析 `radio` 后，`net::ready`/`applyWire` 发 `nic::configureText("radio:link")` 打开宿主当前已经关联的 WiFi 链路（不扫描、不连接别的 SSID、不管理客机 WPA 密码）。宿主桥把它翻成 `/nic2?wire=radio:link`，报告 `wireKind=3`；没有宿主 WiFi/Npcap/权限或未关联时明确失败（服务未启动/未就绪或 I/O 状态），不静默回退到 virtual/loopback。显式 `wire=virtual`、`wire=virtual:NAME` 走字符串/控制字配置，切回虚拟交换机；`virtual:NAME` 的原文经 `nic::configureText` 送到宿主桥的 `configureWire`。`wire=loopback` 和 `wire=udp:HOST:PORT` 也保留为显式测试/外部 uplink 模式。这样 `/app/nic` 把同一连接配成 loopback 之后，后续 `arp`/`ping` 会按配置切回 radio 或显式 virtual，不会误走回环。`nic` 能力字的 `wireKind` 是 0 回环、1 UDP、2 virtual、3 radio；`net` 的配置枚举是 0 virtual、1 loopback、2 udp、3 radio，`net::ready` 负责两者映射并在不匹配时返回 5，绝不回退。

## 初版网络协议栈

`net.mr` / `net.obr` 做 Ethernet II、ARP、IPv4（固定 20 字节头）、ICMP echo 和单数据报 UDP，不新增内核服务、不改 41–45 的 ABI。`ip`、`arp` 和 `/app/netecho` 仍静态链接 `net.obr + niclib.obr + obr.sys.print.obr`，不依赖新的 `.zdll`；`ping` 已改为 `#DYN import netlib;`，只依赖 `/lib/netlib.zdll`（不再静态链接 `net.obr`/`niclib.obr`）。

配置在 `/etc/network.conf`，由 `provision.mjs` 仅在文件不存在时写入：

```text
wire=radio
mac=02:00:00:00:00:01
ip=dhcp
```

默认配置表示 radio station 取 MAC 后走 DHCP 自动配置地址/网关/DNS，由高层库 `netlib`（`#DYN import netlib;`）执行，链路参数或 DHCP 失败会明确返回错误并写入 `snapshot` 的阶段，不会静默回退到 `10.0.0.2`/`10.0.0.1` 或别的线。显式静态配置仍写 `ip=10.0.0.2` + `prefix=24` + `gateway=10.0.0.1`（可选 `dns=IPv4` 或 `dns=dhcp`）；`wire=virtual`/`virtual:SEGMENT`、`wire=loopback` 和 `wire=udp:HOST:PORT` 只用于显式覆盖、测试或外部 uplink。`arp` 和 `/app/netecho` 仍用 `net::load` 静态字段，在真正收发前调用 `net::ready`，服务未启动或线不匹配时直接报 `nic not ready <状态>`，不会切到其它线；`ip=dhcp` 时这些旧命令需要显式静态配置或改用 `netlib`。`ping` 走 `netlib::start("/etc/network.conf")` 同一套默认/显式链路，支持域名并经 DHCP DNS 回退解析，初始化或解析失败在标准错误明确报错并退出 2。`net::load` 的缺省配置（文件缺失时）仍是 radio 静态模板。

`net::arpResolve` 在命令进程窗口内保留一条邻居缓存（有效字、IPv4、MAC），只在本进程生命周期内有效；ARP 请求重试 3 次，单次 1000ms。旧的 `net::ping` 先解析 ARP，再发 ICMP echo，seq 和 identifier 必须匹配，IPv4 头校验和、总长度、分片标志和 ICMP 校验和都要通过；当前 `/bin/ping` 使用 netlib 逐包接口（内部同样校验这些字段，并在库内完成 ARP/下一跳/超时/匹配），不再调用 `net::ping`。

### 命令

| 命令 | 作用 | 成功 |
|------|------|------|
| `ip` | 读取并显示 `/etc/network.conf` | exit 0 |
| `arp IP` | 发 ARP request，打印 `IP -> MAC` | exit 0；超时 exit 4 |
| `ping [options] target` | 经 netlib 解析域名/IPv4 并按 iputils 语义收发 ICMP echo（见下） | 至少 1 个正常回包 exit 0；无正常回包 exit 1；参数/解析/初始化错误 exit 2 |
| `/app/netecho` | 向网关 `:7` 发 UDP `netecho`，等 peer 回显 | `netecho ok 7`，exit 0；无回显 exit 4 |

示例（Rust `VirtualSwitch` + peer 第二端口）：

```text
root@zeros:/home/root# arp 10.0.0.1; ping -c 1 10.0.0.1
10.0.0.1 -> 20:00:00:00:00:01
PING 10.0.0.1 (10.0.0.1) 56(84) bytes of data.
64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=0.000 ms

--- 10.0.0.1 ping statistics ---
1 packets transmitted, 1 received, 0% packet loss, time 0ms
rtt min/avg/max/mdev = 0.000/0.000/0.000/0.000 ms
```

Rust 服务关闭时：

```text
root@zeros:/home/root# arp 10.0.0.1; ip
arp: nic not ready 2
ip 10.0.0.2/24 gateway 10.0.0.1 mac 02:00:00:00:00:01 wire virtual
```

这段实测用显式 `wire=virtual` 配置验证虚拟交换机路径；服务不可用时命令直接失败。真实 radio 设备上的实机命令还依赖宿主 WiFi 关联/Npcap，失败同样显式报状态而不回退。

### UDP 回显

`net.mr` 还提供两个单数据报 API，不新增 socket 系统调用：

```text
net::udpSend(home, cfg, dstIp, srcPort, dstPort, payload, length): long
net::udpRecv(home, cfg, port, timeoutMs): long
```

`udpSend` 先按本机前缀选择下一跳（同网段 ARP 目的，跨网段 ARP 网关并只用网关 MAC 封装、IPv4 目的不变），再写 Ethernet + IPv4（protocol 17）+ UDP；payload 上限 65507，超过单帧 1472 字节时按 IPv4 标准分片（首片 1472、后续 1480，最后一片可短）发送。UDP 校验和按 RFC 768 对完整数据报计算，结果为 0 时写成 `0xFFFF`，字段不会是 0。`udpRecv` 只接受目的 MAC/IP、目的端口匹配的帧，不做源过滤；分片按源地址/端口/标识重组并容忍乱序和重复；校验和字段为 0 时仍视为未计算，字段不是 0 且核对失败的数据报丢掉，不当作投递。完整 payload 复制到 `home + 2491648`（`net::UdpPayloadAt`），返回长度；超时返回 `-4`。

`/app/netecho` 向网关的 7 端口发 `netecho`，peer 的 `udp-echo` 模式原样回显：

```text
root@zeros:/home/root# /app/netecho
netecho ok 7
```

peer 不接管 UDP 时：

```text
root@zeros:/home/root# /app/netecho
netecho: recv failed 4
```

### 自检与固定帧

客人侧自检程序在 `ZerOS-PRO/Resource/App/nic/nic.obr`，编成客路径 `/app/nic`。它先把线配成 loopback，再发一帧原始以太网报文并收回来逐字节比较；`/app/nic` 输出 `nic self-check ok`。

固定帧夹具在本地工作区 `<local-dev-root>/Debug/nic/frame-vectors.json`（由 `ZEROS_DEV_ROOT` 指定，不交付），离线校验：

```text
node "$ZEROS_DEV_ROOT/Debug/nic/frame-check.mjs"
```

本地夹具缺失时跳过这项校验，不影响仓库内构建。

它覆盖 ARP request/reply、ICMP echo request/reply、UDP request/reply、截断 ARP、错误目标 IP、坏 IPv4 校验和和分片标志，并对 peer 的 `accept()` 做逐字节比对。

## 高层网络库 netlib

调用者只写 `#DYN import netlib;`，在程序里使用 `netlib::start/startFile`、`netlib::snapshot`、`netlib::resolve`、`netlib::ping*`、`netlib::tcp*`、`netlib::udp*`、`netlib::http*`/`https*`；类型 `NetState`、`PingOptions`、`PingReply`、`PingStats`、`HttpResult` 直接声明，不需要限定名。`netlib` 在内部打包 NIC 用户侧（`niclocal.obr` 非导出副本）、Ethernet/ARP/IPv4/ICMP/UDP、DHCP、DNS、TCP、TLS、HTTP/HTTPS，导出的 39 个符号全部以 `netlib_` 开头且零动态导入；调用者不需要 `/lib/nic.zdll`，也不需要接触原始帧、NIC 队列/邮箱、wireText 或 home 偏移。完整 API、错误码、默认 radio 自动链路、ping 逐包字段与 Phase 3 `ping -c -i -W -w -s -t -p -O` 对应关系见 [NETLIB.md](./NETLIB.md)。

`/lib/nic.zdll` 仍由 `niclib.obr` 构建并保持兼容；`netlib` 不包含 `wifi.obr`/`sse.obr`/`mcp.obr`，也不暴露 `nic::*`/`net::*` 符号。

## 热驱动 `.zo`

`Driver/Nic/niczo.obr` 编成一个 `/drivers/nic-v1.zo`。`.zo` 是**标准的 `-flat` Obr PIE**：栈、静态区、堆都在 512KiB 任务窗口内。装入走内核服务 46（`spawnFlat`），不再直接用 `spawn`：

- 内核从客核 3–7 的低 8MiB / 高 17–32MiB 空洞里分配 512KiB 窗口；
- 先 `bound` 再 `install`，数据按 `windowOrigin - DataFloor` 重定位；
- `niczo.obr` 是**自包含**驱动，直接发服务 45/41，不挂 zdll；
- 只保留一个 `/lib/nic.zdll`，给 `/app/nic` 和需要的用户程序；`niczo.obr` 自包含驱动不需要第二个 zdll。

驱动通过内核驱动 ABI 使用网卡（服务 45 配线、41 探测），不直接执行特权指令。热替换的 restart 路径是“停旧实例 → 新实例”；状态交接（handover）和带元数据的清单留给下一版。`nic-v2.zo` 不是第二份实现，构建只保留 `nic-v1.zo`；需要 rollback 版本夹具时，显式复制并同时准备 manifest。

实测：服务 46 装 `/drivers/nic-v1.zo` 进入 `main` 后出现 `svc 41` 与 `port 1 xchg`；`/app/nic` 在同一页面仍 `port 1 xchg/offer/carry`。

管理器不要做成一个长期占核的用户进程：实测它占掉最后一个空闲核后，驱动只能共享管理器的核，父进程恢复不了。管理器应做成 shell 内建命令或内核服务，由它调用服务 46。

## 编译

`node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs` 会把 `niccore.obr` 链接进 `/kernel/start`，把 `niclib.obr` 编成 `/lib/nic.zdll`，并把 `netlib.obr` 与内部源（`net.obr`、`niclocal.obr`、`dhcp.obr`、`dns.obr`、`tcp.obr`、`http.obr`、`httpreq.obr`、`tls.obr`、`https.obr`、`proc.obr`）编成 `/lib/netlib.zdll`（带 `.obrmeta`）。`Toolchain/Build/Plan.mjs` 的 `lib/netlib` 目标、`Toolchain/Build/Interactive.mjs` 的动态库集合与 `build-guest.mjs --serial` 路径保持一致。用户程序写 `#DYN import nic;` 时装入 `/lib/nic.zdll`，写 `#DYN import netlib;` 时只依赖 `/lib/netlib.zdll`，由操作系统在进入 `main` 之前装入。

`ip`/`arp` 和 `/app/netecho` 由默认全量构建和 `Toolchain/Build/Plan.mjs` 自动追加 `net.obr`、`niclib.obr` 和 `obr.sys.print.obr`；`ping` 的 `#DYN import netlib;` 只追加标准静态库并把 `netlib` 留在动态依赖里（`Plan.mjs` 精确匹配 `import net;`，不会把 `import netlib;` 误当成底层 `net`），由操作系统在进入 `main` 前装入 `/lib/netlib.zdll`。默认构建保留 `/lib/nic.zdll`、`/lib/netlib.zdll` 和 `/drivers/nic-v1.zo`，不再生成 `nicflat.zdll` 或 `nic-v2.zo`。

netlib 回归：

```text
node Toolchain/netlib-dyn.test.mjs
node Toolchain/netlib-e2e.test.mjs
node Toolchain/netlib-rust.test.mjs
node Toolchain/ping-dyn.test.mjs
node Toolchain/ping-e2e.test.mjs
```

Rust 侧：

```text
cargo test --release --target x86_64-pc-windows-gnu
node ZerOS-PRO/Hardware/Nic/Server/build.mjs
node "$ZEROS_DEV_ROOT/Debug/nic/virtual-smoke.mjs"
```

`virtual-smoke` 验证两个虚拟端口之间的广播和已知单播；`frame-check` 验证固定帧；`peer.mjs` 是 ARP/ICMP/UDP 对端，支持 `full`、`arp-only`、`bad-arp`、`bad-ip`、`wrong-seq`、`udp-echo` 六种模式。
