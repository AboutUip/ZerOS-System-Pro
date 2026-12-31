# netlib 高层网络库

`Driver/Nic/netlib.mr` 是调用者唯一需要 `import` 的头；实现编成客路径 `/lib/netlib.zdll`（源码 `netlib.obr` 加内部打包的 NIC、Ethernet/ARP/IPv4/ICMP/UDP、DHCP、DNS、TCP、TLS、HTTP/HTTPS 与 `proc.obr`，共 54 个 `netlib_*` 导出、零动态导入）。调用者不接触原始以太网帧、NIC 邮箱/队列/批次、`wireText`、`home` 固定偏移或内部位偏移。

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

`host` 可以是点分 IPv4（直接成功）；域名解析先问配置/DHCP 首选 DNS，失败按网关、`8.8.8.8` 顺序回退并共用同一个超时预算；每台服务器每次最多等待 `2000 ms`，静默 DNS 不会吞掉 curl 默认的长时间预算。启用批量收包后，若本阶段预算至少 800 ms 且 350 ms 内未获有效应答，可以在剩余阶段预算内向同一服务器重试一次；不会因合法无 A 应答而重试。`parseIp` 严格解析点分十进制 IPv4。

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

- `tcpConnect(host, port, timeoutMs)` / `tcpConnectIp(ip, port, timeoutMs)`：解析（域名时）+ ARP + 三次握手，成功返回句柄；超时 `ErrTimeout`。主动连接的源端口在 `20000..31999` 内随进程时间和连接序号变化，初始序号也逐连接变化，避免 radio 共享宿主 IP/MAC 时重复 4 元组撞上服务端 `TIME_WAIT`；跨网段 UDP 同样经网关 ARP/下一跳，而不是直接 ARP 外部目的地址。
- `tcpSend(handle, data, length, timeoutMs)`：发送 0..1 MiB，等待 ACK；`timeoutMs=0` 用底层默认。
- `tcpRecv(handle, buffer, capacity, timeoutMs)`：单次最多 8192 字节；超过 capacity 的字节留在库内下次先交回；对端 FIN 且无数据返回 0；超时 `ErrTimeout`；RST/发送失败 `ErrIo`。
- `tcpClose(handle)` / `tcpCloseTimeout(handle, timeoutMs)`：主动关闭并释放句柄。

## UDP

- `udpSend(host, srcPort, dstPort, payload, length, timeoutMs)`：解析 + 按本机前缀选下一跳（跨网段经网关 MAC，IPv4 目的保持目标地址）+ 发送单数据报，成功返回 0。支持 0..65507 字节；载荷可跨 IPv4 分片，库内处理。
- `udpRecv(localPort, buffer, capacity, timeoutMs, &srcIp, &srcPort)`：收目的端口匹配的数据报，返回载荷长度并填源地址/端口；容量不足返回 `ErrTooLarge`；超时返回 `ErrTimeout`。

## HTTP / HTTPS

请求头队列：

```obr
netlib::clearHeaders();
netlib::header("X-Test", "netlib"); /* 名称 token，值可见 ASCII，总上限 65536 字节 */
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

`httpRead` 与 `httpsRead` 等价并接受两类句柄；`httpClose`/`httpsClose` 通用。`httpsOpen` 同一时刻只允许一个活动 HTTPS 流式句柄（其它返回 `ErrBusy`）。旧 ABI 的 `httpsOpen` 保留原校验策略。新程序请使用 v2 的 `httpOpenEx`，默认校验证书链、签名、有效期和主机名，默认 CA 文件为 `/etc/ssl/certs/ca-bundle.pem`。

顺序客户端可在 `start()` 前调用 `netlib::setOption(netlib::HttpOptReceiveBatch, 1L)`，使 radio 站点查询、DHCP、ARP、DNS、主动 TCP 建连、等待 ACK、TLS 握手和 HTTP 头及正文都按 ZNC2 批量收包。初始化之后设置只影响后续阶段。默认关闭；普通 UDP 收包保持逐帧交付。批量模式适合独占接收队列的顺序请求，不支持同时分发给多个活动套接字。每次只取已经到达的帧，不等待凑批。先按长度、协议或目的端口筛选，再完整验证候选帧。共用 `home` 后 896 KiB 处的接收区，避开 PIE 工作区和 1 MiB 起的 TCP 环形缓冲；最多 65557 字节，包含每帧前的 8 字节长度字段。

交互式下载器可在自行处理信号后设置 `HttpOptInterruptMask`，例如 `32772` 表示 SIGINT 和 SIGTERM。默认值为 0。取消检查只读 pending 位，中断返回 `ErrInterrupted`（-15）。调用方应使用 `httpAbort` 放弃该流，释放缓冲和连接，无需等待对端关闭。常规完成仍用 `httpClose`。

### v2 顺序复用 HTTP/1.1 连接

长时间运行的 legacy PIE 程序可以在第一次分配以前用 `obr::arena::init(&region, netlib::WorkspaceBytes, bytes)` 分隔固定网络工作区、普通堆和临时字符串。调用方负责保留活动对象；参见 `Compiler/ObrCompiler/lib/obr/mem/arena.mr`。宿主运行时还会给每个 ZDLL 的静态单元单独重定位。

启用复用后可以先调用 `httpPreconnect(url, keyName, keyValue, timeoutMs)`，返回 0 表示已经完成直连及所需的 TLS 验证，尚未发送 HTTP 请求和密钥；请求头继续留在队列中。预连接最多空闲 15 秒，首次请求和后续请求均按下述规则检查。`httpReused(handle)` 返回 1 表示命中，0 表示新建，负数表示无效句柄。

`HttpOptKeepAlive` 默认为 `0`。在同一进程中完成一次网络初始化，设置选项后逐轮调用 `httpOpenEx`。每轮仍需提供鉴权和业务请求头。下例假定 `buf` 有 4096 字节，`body`、`buf` 均为客机位地址：

```obr
netlib::setOption(netlib::HttpOptKeepAlive, 1L);
/* 每轮 */
netlib::clearHeaders();
netlib::header("Content-Type", "application/json");
HttpResult result;
long h = netlib::httpOpenEx("POST", url, "Authorization", token, body, bytes, 8000L, &result);
if (h > 0L) {
  long n = netlib::httpRead(h, buf, 4096L, 8000L);
  while (n > 0L) {
    /* 在此消费 buf 中的 n 个字节。取消时 httpAbort(h) 并退出本轮。 */
    n = netlib::httpRead(h, buf, 4096L, 8000L);
  }
  if (n == 0L) netlib::httpClose(h);
  else netlib::httpAbort(h);
}
/* 所有轮次结束后调用 netlib::setOption(netlib::HttpOptKeepAlive, 0L); */
```

- 仅直连的 `httpOpenEx` 参与复用。进程最多保留一条空闲连接，占一个 TCP 槽。代理、上传接口、旧接口、CONNECT、调用方覆盖 Host/Connection/Upgrade/长度或传输编码时走单次连接。协议、主机、端口、鉴权及排队头须完全匹配；主机和请求头合计超出 2 KiB 键空间（含分隔与预留）时也走单次连接。路径、请求体可变。
- 用正容量读取直到返回 `0`，再 `httpClose`。SSE 的 `[DONE]` 只表示应用事件结束，还要消费 HTTP 末块及 trailer。只回收边界明确且无多余数据的 HTTP/1.1 响应。对端 `Connection: close`、需靠断连定界、提前关闭、格式错误或取消均不回收。`httpAbort` 即使在 EOF 后也会丢弃连接。
- 打开时解析、连接、握手、发送和读取响应头共用超时预算。`httpRead` 每次有自己的预算，`ErrTimeout` 后可继续读取，放弃时调用 `httpAbort`。禁用、网络重置、切换验证策略、CA 路径或代理设置会释放空闲连接并阻止旧请求回池。选项沿用原有的进程级生命周期，`reset()` 后仍保留选项。同路径替换 CA 文件后应主动禁用再启用。
- 取用时检查空闲期限（默认上限 30 秒，服务端 `Keep-Alive: timeout=N` 可缩短，预留 250 毫秒），非阻塞检查已到达的 FIN/RST 或额外数据。没有后台定时器；过期连接在下次取用、禁用或重置时释放。发送前发现过期可新建连接。发送后若对端恰好关闭或超时，直接报告错误，**不会自动重发 POST**。调用方应按业务语义判断请求是否已生效。
- 命中时跳过 DNS、ARP、TCP 和 TLS 握手，沿用原会话及记录序号。请求头和正文合计不超过 16 KiB 的普通请求合并发送；chunked 小块通过偏移消费，补充数据时才移动尾部。专项测试打印虚拟网络时钟下的首段正文耗时，未计入宿主 CPU 时间、真实公网或模型推理延迟。

## 构建与测试

构建目标在 `Toolchain/Build/Plan.mjs` 的 `sharedLibs` 里：`lib/netlib` 输出到客根 `/lib/netlib.zdll`，并把 `.obrmeta`（`module netlib/version 0.0.0/abi 1`）放在旁边。旧 `build-guest.mjs --serial` 路径也编译同一组源。`Toolchain/Build/Interactive.mjs` 把 `netlib` 列入动态库集合，`#DYN import netlib;` 程序只需 `/lib/netlib.zdll`。

相关测试（均不访问宿主真实网络）：

```text
node Toolchain/netlib-dyn.test.mjs    # Plan 目标、ZPB1 kind=2、54 个 netlib_* 导出、0 导入、.obrmeta、#DYN 闭包只有 netlib
node Toolchain/netlib-e2e.test.mjs    # 原生 CPU + 虚拟以太网：配置/radio-DHCP-DNS/resolve/ping/TCP/UDP/HTTP/HTTPS/错误/性能
node Toolchain/netlib-http2.test.mjs  # v2 HTTP/HTTPS、代理、上传、响应头和分块
node Toolchain/netlib-keepalive.test.mjs # 原生多轮 POST、TLS/CA、分块 SSE、超时、取消和重连
node Toolchain/netlib-rust.test.mjs   # 真实 Rust zeros-nic --wire virtual + ZNC2 WebSocket：DHCP/DNS/ping/TCP/UDP/HTTP/HTTPS
node Toolchain/nic-znc2-e2e.test.mjs  # ZNC2 端点/队列/批次回归
```
