# netlib 高层网络库

`Driver/Nic/netlib.mr` 是调用者唯一需要 `import` 的头；实现编成客路径 `/lib/netlib.zdll`（源码 `netlib.obr` 加内部打包的 NIC、Ethernet/ARP/IPv4/ICMP/UDP、DHCP、DNS、TCP、TLS、HTTP/HTTPS 与 `proc.obr`，共 39 个 `netlib_*` 导出、零动态导入）。调用者不接触原始以太网帧、NIC 邮箱/队列/批次、`wireText`、`home` 固定偏移或内部位偏移。

`/lib/nic.zdll` 仍由 `niclib.obr` 单独构建，保留为底层兼容库；`netlib` 不依赖也不暴露 `nic::*`、`net::*`、`tcp::*` 等底层符号。

## 快速开始

在调用程序里写：

```obr
#VERSION 2
#DYN
import netlib;

deRfun main(): int {
  long start = netlib::start(8000L);
  NetState st;
  netlib::snapshot(&st);
  if (start != 0L) {
    return 1; /* st.status / st.stage 说明失败阶段 */
  }

  long ip = 0L;
  if (netlib::resolve("example.test", 2000L, &ip) != 0L) {
    return 1;
  }

  PingOptions options;
  netlib::pingDefaults(&options);
  options.payloadSize = 32L;
  options.ttl = 64L;
  options.timeoutMs = 1000L;
  long peer = 0L;
  long handle = netlib::pingOpen("example.test", &options, "00ff10", &peer);
  if (handle > 0L) {
    long seq = netlib::pingSend(handle);
    PingReply reply;
    if (seq >= 0L && netlib::pingPoll(handle, 1500L, &reply) == 1L) {
      /* reply.status == netlib::PingStatusOk 等，逐包字段见下 */
    }
    netlib::pingClose(handle);
  }
  return 0;
}
```

调用者只需要提供 ZMP2 位地址缓冲区（栈、堆或静态区均可；相邻八位组隔 8 位）。`netlib` 的所有私有工作区都放在当前进程窗口内部，调用者无需分配或知道偏移。

## 默认配置与自动链路

`/etc/network.conf` 的默认内容由 `provision.mjs` 只在文件缺失时写入：

```text
wire=radio
mac=02:00:00:00:00:01
ip=dhcp
```

`netlib::start(timeoutMs)` / `netlib::startFile(path, timeoutMs)` 解析配置后：

1. `wire=radio`：通过 `nic::configureText("radio:link")` 打开宿主当前已关联的 WiFi 链路（不扫描、不连接其它 SSID、不管理 WPA 密码），等待类型 4 帧取得 station MAC，并用 `nic::info` 核对线种为 radio；
2. `ip=dhcp`：用刚取得的 MAC 做 DHCP（选项 1/3/6），自动填入本机 IP、前缀、网关和首选 DNS；
3. 成功返回 0，`snapshot` 的 `stage=5`、`dhcp=1`、`dns` 为 DHCP 选项 6（没有选项 6 时为 0，解析按回退顺序走网关/`8.8.8.8`）。

整个过程不会写死 `10.0.0.2`/`10.0.0.1`，任一步失败都直接返回负错误码（如超时 `-4`、I/O `-5`）并把结果与失败阶段留在 `snapshot`，不会静默回退到别的线或静态地址。`stage` 含义：1 配置解析，2 配线/取 station MAC，3 DHCP，4 DNS（预留），5 就绪。

显式覆盖仍可用：

- 配置文件：`wire=virtual`、`wire=virtual:NAME`、`wire=loopback`、`wire=udp:HOST:PORT`、`wire=radio` + 静态 `ip=/prefix=/gateway=`，`dns=dhcp` 或 `dns=IPv4`；
- API：`useStatic`、`useVirtualNamed`、`useUdp`、`useDhcp`、`useDhcpNamed`、`useRadio`。

## 返回约定

成功返回 0 或非负数；失败返回负数。

| 常量 | 值 | 含义 |
|------|----|------|
| `netlib::Ok` | `0` | 成功 |
| `netlib::ErrNotReady` | `-2` | 尚未成功初始化，或 NIC 未就绪 |
| `netlib::ErrUnresolved` | `-3` | DNS 合法应答但没有 A 记录 |
| `netlib::ErrTimeout` | `-4` | 超时 |
| `netlib::ErrIo` | `-5` | I/O / 复位 / 线不匹配 |
| `netlib::ErrTooLarge` | `-6` | 超出容量（如 ping 载荷 > 1472） |
| `netlib::ErrArg` | `-7` | 参数/配置非法 |
| `netlib::ErrFormat` | `-8` | 报文/响应格式错误 |
| `netlib::ErrCrypto` | `-9` | TLS 校验/密码失败 |
| `netlib::ErrAlert` | `-11` | TLS 警示 |
| `netlib::ErrBusy` | `-12` | 句柄用尽/在途表满/HTTPS 并发限制 |

`net::*` 的正状态在 `netlib` 内统一转成对应负数。公开句柄（ping/TCP/HTTP/HTTPS）是正整数，无效或已关闭返回 `ErrArg`；同一进程最多 8 个活动句柄。

## 状态与解析

```obr
NetState st;
long status = netlib::snapshot(&st);
```

`snapshot` 返回 0 表示就绪，否则返回最近错误（未初始化时 `ErrNotReady`）。`NetState` 字段：`ok/status/wire/mac/ip/prefix/gateway/dns/dhcp/stage`；`wire` 取 `WireVirtual=0`、`WireLoopback=1`、`WireUdp=2`、`WireRadio=3`。

```obr
long ip = 0L;
netlib::resolve("peer.test", 2000L, &ip);
```

`host` 可以是点分 IPv4（直接成功）；域名解析先问配置/DHCP 首选 DNS，失败按网关、`8.8.8.8` 顺序回退并共用同一个超时预算。`parseIp` 严格解析点分十进制 IPv4。

## ping（逐包结果，面向 Phase 3 `ping` 命令）

`PingOptions` 字段：`payloadSize`（0..1472，默认 56）、`ttl`（1..255，默认 64）、`timeoutMs`（每个发出包等待应答的期限，默认 1000）、`flags`（`PingFlagDontFragment=1` 设置 DF）。

```obr
PingOptions opt;
netlib::pingDefaults(&opt);          /* 56/64/1000/0 */
long peer = 0L;
long h = netlib::pingOpen("host", &opt, "a5a5", &peer); /* 失败为负错误码 */
long seq = netlib::pingSend(h);      /* 返回序号 >=0 或负错误码 */
PingReply r;
long got = netlib::pingPoll(h, 200L, &r); /* 1=有事件，0=等待窗口内无事件，<0=错误 */
```

`PingReply` 每个事件携带：`status`、`seq`、`bytes`（ICMP 数据区字节数）、`ttl`（回复包 IPv4 TTL）、`rttMs`（= `recvMs - sendMs`，超时/错误为 0）、`peerIp`（回包源 IP）、`sendMs`/`recvMs`（内核毫秒时钟）。`status`：

- `PingStatusOk=1` 正常回显；
- `PingStatusDuplicate=2` 重复/迟到回显（不重复计入 received）；
- `PingStatusTimeout=3` 该序号超过 `options.timeoutMs`；
- `PingStatusUnreachable=4` 收到匹配的 ICMP 不可达/超时（type 3/11）；
- `PingStatusSendError=5`、`PingStatusUnresolved=6`、`PingStatusError=7`。

`pattern` 是十六进制填充串：空串用默认字节 `(index & 0xFF)`；否则偶数个十六进制字符（最多 32 个 = 16 字节），循环填满载荷。ICMP 校验和、id/seq 匹配、IPv4 头校验和、长度和分片检查都在库内完成。`pingOpen` 解析失败返回负错误码（例如 `ErrUnresolved`/`ErrTimeout`）；`pingSend` 自动做同网段/网关下一跳判断和 ARP 复用；`pingPoll` 同时收 reply/duplicate/type 3/11 并让最早到期的在途包超时。

辅助查询：

- `pingOutstanding(handle)`：当前在途数；
- `pingOldestSeq(handle)`：最早在途序号（没有为 -1）；
- `pingStats(handle, &stats)`：`sent/received/duplicates/timeouts/unreachable/errors/pending/minRttMs/avgRttMs/maxRttMs/lastRttMs`；
- `pingClose(handle)`：释放句柄及在途记录。

### Phase 3 `ping` 选项对应

| 命令选项 | netlib 用法 |
|----------|-------------|
| `-c COUNT` | 循环 `pingSend`，用 `pingPoll` 收事件直到计数/超时 |
| `-i SEC` | 两次 `pingSend` 之间自行 `dwell`，或用 `pingPoll` 的等待上限控制节奏 |
| `-W SEC` | 写入 `PingOptions.timeoutMs`（每包期限） |
| `-w SEC` | 调用者维护总截止时间，用 `pingPoll(handle, left, &r)` 限制总预算 |
| `-s BYTES` | 写入 `PingOptions.payloadSize`（0..1472；更大返回 `ErrTooLarge`，当前不分片） |
| `-t TTL` | 写入 `PingOptions.ttl` |
| `-p HEX` | 作为 `pattern` 传入 `pingOpen`/`pingOpenIp` |
| `-O` | 用 `pingOutstanding`/`pingOldestSeq` 输出在途/最早未回包提示 |
| 每条结果行 | 直接读 `PingReply.status/seq/bytes/ttl/rttMs/peerIp/sendMs/recvMs` |

### `ping` 命令消费方式

`ZerOS-PRO/Resource/Bin/ping.obr` 已按上表改为 `#DYN import netlib;`（不再 `import net;`，Plan 只静态追加标准库并把 `netlib` 列为唯一动态依赖）。命令行为：

- 先 `netlib::start(8000L)` 读 `/etc/network.conf`（默认 radio→station→DHCP→DNS 或显式 virtual/loopback/static）；失败时读 `snapshot` 报状态/阶段并退出 2。
- 用 `netlib::pingOpen`（域名或点分 IPv4，失败按 `ErrUnresolved`/`ErrTimeout`/`ErrArg` 等退出 2）取得 handle/peerIp；`PingOptions` 映射 `-s/-t/-W/-M do|dont`，空 pattern 或 `-p` 偶数十六进制（2..32 位）传入。
- 事件循环用 `pingSend` 发下一个序号，按内核毫秒时钟算下一发送/截止/超时，只用 `pingPoll(handle, waitMs, &reply)` 事件驱动等待（无 100ms 固定轮询）；`-l` 首轮预发受 128 在途上限，`-f` 零间隔连续发，`-A` 按 RTT 自适应（下限 2ms），`-w` 同时约束 ARP/解析/回包等待；`-O` 用 `pingOutstanding`/`pingOldestSeq` 输出 `no answer yet for icmp_seq=N`。
- 输出/统计按 iputils 风格：头部 `PING <target> (<ip>) <size>(<size+28>) bytes of data.`，回显 `... icmp_seq=N ttl=T time=R.000 ms`，重复 `(DUP!)`，不可达 `From <peer>: icmp_seq=N Destination Host Unreachable`，汇总 `N packets transmitted, M received...` 与 `rtt min/avg/max/mdev = ...`（mdev 由命令自行累计正常回包 RTT 计算）。退出码：至少 1 个正常回包 0；无正常回包 1；参数/解析/初始化/致命网络错误 2。
- Ctrl+C：命令用 `obr.signal::hand(2/15)` 接管，`pending()` 检测；等待被终端中断提前返回（遇到零长度接收取消时 `pingPoll` 立即按无事件返回 0，调用者可重查信号/期限，这是向后兼容的内部行为修正），中断后仍输出已发送/收到统计并按 0/1 退出。
- 限制：IPv4、无分片/重组（payload 最大 1472）、无反向 DNS/接口/源地址/socket 选项；未知或不支持的 iputils 选项明确拒绝并退出 2。完整选项表/错误校验见 `ZerOS-PRO/Resource/Bin/README.md`；测试为 `Toolchain/ping-dyn.test.mjs` 与 `Toolchain/ping-e2e.test.mjs`。

另：`pingPoll` 对 ICMP type 3/11 的不可达回告现在按标准引用报文检查内层原 IP 头的源地址为本机、目的地址为 ping 目标（之前误查内层目的地址等于本机，导致真实路由器的标准 Destination Unreachable 引用无法匹配输出）；公开头文件、导出数量和返回约定未变。

## TCP

- `tcpConnect(host, port, timeoutMs)` / `tcpConnectIp(ip, port, timeoutMs)`：解析（域名时）+ ARP + 三次握手，成功返回句柄；超时 `ErrTimeout`。
- `tcpSend(handle, data, length, timeoutMs)`：发送 0..1 MiB，等待 ACK；`timeoutMs=0` 用底层默认。
- `tcpRecv(handle, buffer, capacity, timeoutMs)`：单次最多 8192 字节；超过 capacity 的字节留在库内下次先交回；对端 FIN 且无数据返回 0；超时 `ErrTimeout`；RST/发送失败 `ErrIo`。
- `tcpClose(handle)` / `tcpCloseTimeout(handle, timeoutMs)`：主动关闭并释放句柄。

## UDP

- `udpSend(host, srcPort, dstPort, payload, length, timeoutMs)`：解析 + ARP + 发送单数据报，成功返回 0。支持 0..65507 字节；载荷可跨 IPv4 分片，库内处理。
- `udpRecv(localPort, buffer, capacity, timeoutMs, &srcIp, &srcPort)`：收目的端口匹配的数据报，返回载荷长度并填源地址/端口；容量不足返回 `ErrTooLarge`；超时返回 `ErrTimeout`。

## HTTP / HTTPS

请求头队列：

```obr
netlib::clearHeaders();
netlib::header("X-Test", "netlib"); /* 名称 token，值可见 ASCII，总上限 2048 字节 */
```

一次性请求（适合短正文/JSON）：

```obr
HttpResult result;
long status = netlib::httpRequest("POST", "http://host:8080/echo",
  "Authorization", "secret-token", body, bodyLen, out, outCapacity, 5000L, &result);
long tls = netlib::httpsRequest("GET", "https://host/index",
  "", "", 0L, 0L, out, outCapacity, 5000L, &result);
```

`keyName=="Authorization"` 且 `keyValue` 不以 `"Bearer "` 开头时自动写成 `Authorization: Bearer <value>`；其它名字写成 `name: value`。`header()` 排队头在鉴权头之后发出；请求发出时队列自动清空。`HttpResult`：`status`（HTTP 码或负错误码）、`bodyLen`（实际写入字节数）、`truncated`（超过调用者容量为 1）、`peerIp`、`port`。响应支持 `Content-Length` 与 `Transfer-Encoding: chunked`。

流式读取（适合大正文/SSE 基础传输）：

```obr
long h = netlib::httpOpen("GET", "http://host/large", "", "", 0L, 0L, 5000L, &result);
/* 或 httpsOpen(...)，返回句柄 >0；result.status 为状态码 */
long n;
while (h > 0L && (n = netlib::httpRead(h, buf, 4096L, 5000L)) > 0L) {
  /* 逐块处理 buf 中 n 个八位组 */
}
if (h > 0L) netlib::httpClose(h);
```

`httpRead` 与 `httpsRead` 等价并接受两类句柄；`httpClose`/`httpsClose` 通用。`httpsOpen` 同一时刻只允许一个活动 HTTPS 流式句柄（其它返回 `ErrBusy`）。HTTPS 使用 TLS 1.3（AES-128-GCM + X25519），在库内完成握手和证书链不校验证书签名（与 `https.obr` 现有契约一致）；证书验证策略由更高层决定。

## 构建与测试

构建目标在 `Toolchain/Build/Plan.mjs` 的 `sharedLibs` 里：`lib/netlib` 输出到客根 `/lib/netlib.zdll`，并把 `.obrmeta`（`module netlib/version 0.0.0/abi 1`）放在旁边。旧 `build-guest.mjs --serial` 路径也编译同一组源。`Toolchain/Build/Interactive.mjs` 把 `netlib` 列入动态库集合，`#DYN import netlib;` 程序只需 `/lib/netlib.zdll`。

相关测试（均不访问宿主真实网络）：

```text
node Toolchain/netlib-dyn.test.mjs    # Plan 目标、ZPB1 kind=2、39 个 netlib_* 导出、0 导入、.obrmeta、#DYN 闭包只有 netlib
node Toolchain/netlib-e2e.test.mjs    # 原生 CPU + 虚拟以太网：配置/radio-DHCP-DNS/resolve/ping/TCP/UDP/HTTP/HTTPS/错误/性能
node Toolchain/netlib-rust.test.mjs   # 真实 Rust zeros-nic --wire virtual + ZNC2 WebSocket：DHCP/DNS/ping/TCP/UDP/HTTP/HTTPS
node Toolchain/nic-znc2-e2e.test.mjs  # ZNC2 端点/队列/批次回归
```
