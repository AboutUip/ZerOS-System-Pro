# /bin

源码在这一目录，客路径是 `/bin/名字`。`node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs` 用 `obrc -pie -slot 0` 编进 NAS，不进版本库。

参数和环境由壳在派生前写到界限起点 `+4194304`，内核原样抄给子任务。个数至多 64，参数八位组和环境八位组各至多 8192。超出则这次派生失败。

| 偏移 | 内容 |
|------|------|
| `+0` | 参数个数 |
| `+64` | 环境条数 |
| `+128` | 参数八位组总数 |
| `+192` | 环境八位组总数 |
| `+256` | 64 个参数长度 |
| `+4352` | 64 个环境长度 |
| `+8448` | 参数八位组，相邻隔 8 位 |
| `+73984` | 环境八位组，形式是 `NAME=value` |

`arg.obr` 读这张表。每个命令自己有 `main`。

## wget

`wget [选项] URL...` 通过 `/lib/netlib.zdll` 的 v2 接口下载 HTTP 和 HTTPS 文件。它读取 `/etc/network.conf`，默认按 radio → station → DHCP → DNS 初始化。支持 IPv4、HTTP/1.1 和 TLS 1.3。省略协议时使用 HTTP；加 `--https-only` 后默认使用 HTTPS，并拒绝明文地址。

```sh
wget https://example.org/
wget -qO- https://example.org/robots.txt
wget -c -O archive.bin https://example.org/archive.bin
wget -P downloads -nc https://example.org/a.txt https://example.org/b.txt
wget --spider -S --timeout=60 https://example.org/
```

- 默认验证证书链、主机名和有效期。系统 CA 文件是 `/etc/ssl/certs/ca-bundle.pem`，`--ca-certificate=文件` 可指定客机内的 PEM 信任库。证书错误请检查系统时间、域名和 CA。支持 301、302、303、307、308 跳转，最多 20 次；禁止从 HTTPS 跳回 HTTP。跨源跳转时移除 `--header` 添加的请求头。
- 默认取原 URL 的最后一个路径分量，目录地址用 `index.html`，重名依次加 `.1`、`.2`。`--trust-server-names` 使用跳转后的文件名，`-P` 建立目标目录，`-nc` 跳过已有文件。`-O 文件` 将多个 URL 的正文按顺序合并；`-O -` 直接写标准输出，诊断走标准错误。`--spider` 先发 HEAD，遇到 405 或 501 改发 GET，均不保存文件。
- 正文按字节流读取，处理 `Content-Length`、分块编码和连接关闭定界。普通文件先写同目录临时文件，完整接收后再改名。`-c` 按已有文件长度发送 Range，检查 206 的 `Content-Range` 和实际长度后提交；需要足够空间在临时文件中拼接本地前缀和下载的后缀。服务器忽略 Range 返回 200 时完整重下。续传前应确认本地文件来自同一版本的远端资源。
- `-T` 同时设置建立连接及单次读取超时（秒，默认 30），也可以分别用 `--connect-timeout`、`--read-timeout`。`-t` 设置尝试次数（默认 3），`--waitretry` 设置间隔（默认 1 秒）。连接超时、暂时性网络故障、408、429、500、502、503、504 可重试。已输出的管道数据和合并文件中已完成的正文不会重复发送。
- 在终端下载到文件时，长传输会在同一行更新接收字节数。`-q`、`-nv` 和 `-O -` 关闭进度显示。按 `Ctrl+C` 会中止下载，清理本次临时文件并保留已有目标。管道中已经输出的字节无法撤回。
- 退出码：`0` 成功，`1` 内存不足，`2` 参数或地址错误，`3` 文件错误，`4` 网络故障或响应截断，`5` TLS 错误，`6` 认证失败，`7` 协议错误，`8` HTTP 错误或重定向超限，`130` 用户中断，`143` 收到终止信号。其余选项见 `wget --help`。

回归测试：从仓库根目录运行 `node Toolchain/wget.test.mjs`。`node Toolchain/wget-guest.test.mjs` 还会用 Chromium、独立 NAS、Rust `zeros-nic` 和本地 HTTP/TLS 测试端验证动态程序。加 `--large` 检查并发命令、长等待、超时与 Ctrl+C，加 `--throughput` 完整回读大文件并记录时间。`--installed` 测试当前已安装的映像。测试无需公网或修改在线网卡。

## ip / arp / ping

`ip`、`arp` 仍静态链接 `Driver/Nic/net.obr`、`niclib.obr` 和 `obr.sys.print.obr`，不依赖新的 `.zdll`。`ping` 已改为 `#DYN import netlib;`，通过 `/lib/netlib.zdll` 工作，不再 `import net;`、直接操作原始帧/NIC 队列/wireText 或 home 网络偏移；`Toolchain/Build/Plan.mjs` 因此不再给 `ping` 追加 `net.obr`/`niclib.obr`，而 `ip`/`arp` 和 `/app/netecho` 保持原静态依赖。

- `ip`：读取 `/etc/network.conf`，打印 `ip <地址>/<前缀> gateway <网关> mac <MAC> wire <线>`；`ip=dhcp` 时地址段打印 `ip dhcp`（其余字段仍来自配置）。只读，不探测 NIC。
- `arp <IP>`：发 ARP request；在线打印 `<IP> -> <MAC>` 并退出 0，3 次重试后超时打印 `arp: no reply 4` 并退出 4，参数不合法退出 2。
- `ping [options] <destination>`：经 netlib 解析域名或点分 IPv4，按 Linux iputils ping（IPv4）习惯输出并统计。详见下面 `ping` 小节。

`arp` 收发前调用 `net::ready`；Rust 服务未启动或线不匹配时打印 `nic not ready <状态>` 并失败，不回退其它线。默认 `/etc/network.conf` 是 `wire=radio` + `ip=dhcp`：`ping` 通过 `netlib::start` 自动完成 radio station→DHCP→DNS 配置和域名解析，`arp` 仍是旧静态读取，`ip=dhcp` 时需要显式静态配置或改用 `netlib`。`wire=virtual`/`virtual:SEGMENT`、`wire=loopback`、`wire=udp:HOST:PORT` 只能由配置显式选择。`ip` 会按配置打印 `wire radio`、`wire virtual`、`wire loopback` 或 `wire udp <地址>:<端口>`。

### ping

形式：`ping [options] <destination>`。目标可以是域名或点分 IPv4；只取第一个目标操作数，多余操作数忽略（与 iputils 一致）；选项可写在目标前后，`--` 之后全部按操作数处理。短选项支持粘写/组合（如 `-c1`、`-i0.2`、`-qO`、`-Mdo`、`-qOc2`），带值短选项可把值粘在同一项或使用下一项；长选项支持 `--name value` 与 `--name=value`。

连接初始化只用高层库：`netlib::start(8000L)` 读取 `/etc/network.conf`（默认 radio→station→DHCP→DNS；显式 virtual/loopback/UDP/静态配置仍可用），失败时在标准错误打印状态/原因和 `snapshot` 阶段并以 2 退出，不静默切换线路；之后 `pingOpen` 解析域名/IPv4（失败退出 2），`pingSend`/`pingPoll` 在库内完成 ARP、下一跳、校验、匹配和超时。载荷上限 1472 字节（netlib 不做分片/重组）。

支持选项（不支持的 iputils 选项/未知选项均明确拒绝，标准错误写 `ping: unsupported option ...` 或 `ping: invalid option ...`，退出 2）：

| 选项 | 参数/默认 | 语义与校验 |
|------|-----------|------------|
| `-4` | 开关 | IPv4（唯一支持的协议，默认）；接受 |
| `-a`, `--audible` | 开关 | 每个正常/重复回显前输出 BEL (`0x07`) |
| `-A`, `--adaptive` | 开关 | 自适应间隔：按 RTT 调整，下限 2ms（与 `-f` 互斥，组合报错退出 2） |
| `-c N`, `--count=N` | 1..2147483647，默认无限 | 发够 N 个后等待全部完成/超时；0/负数/非整数拒绝 |
| `-D`, `--timestamp` | 开关 | 回显/重复/不可达/`no answer yet` 行前缀 `[epoch.seconds.microseconds] `（系统实时钟毫秒换算 6 位小数）；头部与统计行不带时间戳（iputils 风格） |
| `-f`, `--flood` | 开关 | 洪泛调度：未显式给 `-i` 时间隔为 0，快速连续发到计数或在途上限（128）；仍按正常格式打印回显，统计一致 |
| `-h`, `-?`, `--help` | 开关 | 用法写到标准输出并退出 0 |
| `-i SEC`, `--interval=SEC` | 小数秒，默认 1，最小 0.002 | 间隔转毫秒；小于 2ms/非法/负数拒绝；支持 `0.2` 等 |
| `-l N`, `--preload=N` | 1..128，默认 1 | 首轮预发 N 个（受 count/deadline 约束）；0、负数、>128（netlib 在途上限）拒绝 |
| `-M MODE`, `--pmtudisc=MODE` | `do` 或 `dont` | `do` 设置 DF（`PingFlagDontFragment`），`dont` 清除（默认清除）；`probe` 明确报不支持，其它值非法，退出 2 |
| `-n`, `--numeric` | 开关 | 数值输出；本实现没有反向 DNS，始终数值，显式接受 |
| `-O`, `--outstanding` | 开关 | 发下一个包前若有未回包，用 `pingOutstanding`/`pingOldestSeq` 输出 `no answer yet for icmp_seq=N` |
| `-p HEX`, `--pattern=HEX` | 2..32 个十六进制字符，偶数 | 最多 16 字节循环填充；空/奇数长度/超长/非十六进制字符拒绝 |
| `-q`, `--quiet` | 开关 | 只输出头部与统计（不输出逐包/在途/不可达行） |
| `-s N`, `--size=N` | 0..1472，默认 56 | ICMP 数据区字节数；>1472 明确报超过 netlib 1472 不分片上限并退出 2；头部打印 `N(N+28)` |
| `-t N`, `--ttl=N` | 1..255，默认 64 | IPv4 TTL |
| `-v`, `--verbose` | 开关 | 标准错误输出初始化配置摘要、解析结果、有效选项、超时/不可达/发送失败详情和收尾统计 |
| `-V`, `--version` | 开关 | 版本文本写到标准输出并退出 0 |
| `-w SEC`, `--deadline=SEC` | 小数秒 > 0 | 总截止时间；到点停止发送/收尾统计；同时约束 per-packet/ARP/解析等待，不睡过截止时间 |
| `-W SEC`, `--timeout=SEC` | 小数秒 > 0，默认 1 | 每包等待应答秒数（iputils 秒，不是旧版毫秒），转毫秒写入 `PingOptions.timeoutMs` |
| `--` | 终止符 | 后续 token 全按操作数；第一个为目标，其余忽略 |

明确拒绝的 iputils 选项：`-6`、`-I`、`-B`、`-Q`、`-T`、`-F`、`-e`、`-m`、`-S`、`-r`、`-R`、`-d`、`-N`、`-C`、`-U`、`-b`、`-g`、`-z`、`-Z`、`-x`、`-u`、`-L`、`-M probe` 以及 `--address`/`--bypass`/`--debug`/`--flowlabel`/`--interface`/`--ip-timestamp`/`--linger`/`--mark`/`--mtu`/`--ignore-loopback`/`--sndbuf`/`--tos`/`--tclass`/`--nodeinfo`/`--identifier`/`--quality` 等；未知短/长选项、缺失参数、非法/越界值、`--flag=value`、`-f -A` 组合都以清晰消息退出 2。

输出与统计：

- 头部：`PING <target> (<peer-ip>) <size>(<size+28>) bytes of data.`（点分 IP 也写 `PING 10.0.0.1 (10.0.0.1) ...`；`-q` 仍保留头部）。
- 每包：`<payload+8> bytes from <peer-ip>: icmp_seq=<seq+1> ttl=<ttl> time=<rtt>.000 ms`；重复回包末尾加 ` (DUP!)`；不可达为 `From <peer-ip>: icmp_seq=<seq+1> Destination Host Unreachable`。
- 统计（始终输出，无回复也输出）：`--- <target> ping statistics ---`、`N packets transmitted, M received[, +K duplicates][, +E errors], X% packet loss, time Tms`；仅收到正常回包时输出 `rtt min/avg/max/mdev = min/avg/max/mdev ms`（全部 3 位小数，mdev 由正常回包 RTT 自算总体标准差）。`transmitted` 计发送尝试，`errors` 含发送失败与不可达回告，重复不计入 received。
- 退出码：至少收到 1 个正常回包 -> 0；没有正常回包（超时/不可达/发送全失败/Ctrl+C）-> 1；参数/语法/用法/域名解析失败/网络初始化失败/致命网络错误 -> 2。
- Ctrl+C：用 `obr.proc.signal` 的 `hand(2)`/`hand(15)` 捕获（不再默认终止），`pending` 检测待处理位；中断后（包括阻塞等待被提前返回）关闭句柄、打印已发送/收到统计并按同一 0/1 规则退出。默认没有 `-c` 时持续运行到 Ctrl+C 或 `-w` 截止（不制造无法停止的命令）。
- 调度：所有等待按内核毫秒时钟（`obr::proc::clock`）计算下一次发送/截止/超时/在途最早到期，交给 `netlib::pingPoll` 的事件驱动等待；`-i 0.01` 的 10 个包按 10ms 间隔精确等待而不是 100ms 轮询，`pingPoll` 返回 0 时重新计算真实下一期限。`-f` 只有零间隔时连续发；`-A` 根据回包 RTT 调整（下限 2ms）。

限制：只做 IPv4；不分片/重组（载荷 >1472 拒绝）；不做反向 DNS，没有 `-I`/源地址/接口选择；没有 socket 级 TOS/mark/timestamp/debug 选项。测试：`node Toolchain/ping-dyn.test.mjs`（Plan 构建与 `#DYN` 闭包）、`node Toolchain/ping-e2e.test.mjs`（原生 CPU + 虚拟网络/虚拟文件系统：CLI/选项/输出/统计/域名/DHCP DNS/回退/超时/截止/预发/洪泛/自适应/Ctrl+C/性能/错误）。

## nc

`nc` 使用客机 IPv4、TCP 和 DNS，读取 `/etc/network.conf`。静态网络栈需要配置可达的地址；使用虚拟网段时请显式设置 `wire=virtual`。超时单位为秒，默认每次网络操作 30 秒。

以下例子在两台已连通的客机之间传送文件。先在地址为 10.0.0.3 的接收端执行第一行，在发送端执行第二行。

```sh
nc -ld -w 60 9000 > received.bin
nc --send-only 10.0.0.3 9000 < file.bin
```

`nc` 支持单次 TCP 连接。`-l` 等待一个连接，`-d` 只接收，`-n` 只接受数字地址，`-v` 把连接信息写到标准错误。默认从标准输入分块发送、取出已排队的回复，在输入 EOF 后继续接收直到对端关闭或超时。标准输入阻塞期间不会并发接收，`-w` 不限制本地输入等待。当前没有 UDP 或独立的 TCP 半关闭模式。

## dd

```sh
dd if=input.bin of=part.bin bs=1K skip=2 count=4 status=none
dd if=input.bin of=output.bin ibs=512 obs=4K iflag=fullblock conv=swab
```

支持 GNU 风格的块大小后缀、记录换算、字节偏移、短读累积、大小写和字符集转换、稀疏输出等。默认会截断输出文件，输入和输出不要指向同一个文件。需要保留原有尾部时显式使用 `conv=notrunc`。无 ftruncate 时，seek 会暂存需要保留的文件前缀，读取不完整时在截断前退出。未实现 direct、fsync、fdatasync、信号触发统计和周期进度刷新。

## pwd

规范页：`utilities/pwd.html`。状态：待测。

形式是 `pwd [-L|-P]`。`-L` 是缺省。同一组里后写的生效，`-LP` 是 `-P`，`-PL` 是 `-L`。`--` 结束选项。它后面的词，以及别的操作数，都是错误。

`-P` 打印 `getcwd` 的绝对路径，末尾一个换行。路径里没有 `.` 和 `..`。

`-L`：环境里的 `PWD` 必须以 `/` 开头，分量不能是空的、`.` 或 `..`。单独一个 `/` 可以。满足时，`pwd` 临时切到 `PWD` 再读 `getcwd`，和原来的当前目录相同才打印 `PWD`。否则打印 `-P` 的结果。切过去之后会切回来；切不回来就在标准错误写 `pwd: cannot restore current directory` 并以大于 0 退出。

不认识的选项写 `pwd: invalid option`。多余操作数写 `pwd: too many arguments`。读不到当前目录写 `pwd: cannot get current directory`。诊断都在标准错误，成功的路径在标准输出。失败的退出状态是 1。

`main` 的返回值仍按停机处理，退出码是 0。这条命令用服务 28 交出状态，不靠 `return`。

没有符号链接。`-L` 和 `-P` 在壳刚 `cd` 过的目录上结果相同。`PWD=/os pwd -L` 只有在当前目录确实是 `/os` 时才打印 `/os`。

## true

规范页：`utilities/true.html`。忽略全部操作数，包括 `--` 和 `-x`。不写标准输出，也不写诊断。退出状态是 0，经服务 28 交出。

## false

规范页：`utilities/false.html`。忽略全部操作数。不写标准输出，也不写诊断。退出状态是 1。

## echo

规范页：`utilities/echo.html`。实现定义的部分在这里写死：`-n` 不是开关，反斜杠不转义，两者都按普通操作数原样打印。

操作数之间一个空格，最后写一个换行到标准输出。没有操作数时只写换行。成功退出 0。

## sleep

规范页：`utilities/sleep.html`。一个非负十进制秒，可以有一个小数点，不要指数。`--` 结束选项。没有短选项。以 `-` 开头又不是数字的词是非法选项。`-1` 按负数拒绝。整数部分超过 1000000 秒按非法时间拒绝；这个上限低于 1048576，避免 `-pie` 的大立即数数据重定位。

没有操作数写 `sleep: missing operand`。多于一个写 `sleep: too many arguments`。非法选项写 `sleep: invalid option`。不是合法时间写 `sleep: invalid time interval`。诊断在标准错误，退出 1。

小数点后只留前四位，右边补零到四位，再 `(这四位 + 5) / 10` 得到毫秒，满 1000 进到秒。`1.5` 是 1500 毫秒。整秒每次 `dwell(1000)`，余下的毫秒再等一次。`0` 立刻成功。

## cat

规范页：`utilities/cat.html`。只有 `-u`，`-uu` 也接受，行为不变：读到一块就写一块。`--` 结束选项，其后的 `-u` 是文件名。第一个不是选项的词也结束选项。

没有文件，或文件是单独一个 `-`，就读标准输入，并且不关闭描述符 0。多个文件按顺序写到标准输出。写出偏移按已经写下的字节累加，避免普通文件上后一块盖住前一块。

打开失败写 `cat: 路径: No such file or directory`，继续后面的文件，已经写出的内容留下，最终退出 1。不认识的选项写 `cat: invalid option` 并立刻退出 1。读失败写 `cat: read error`，写失败写 `cat: write error`。目录、权限和别的打开错误这一轮都用同一句 `No such file or directory`。

## ncat

`ncat.obr` 是用 `#VERSION 2` 编写的重构版 `cat`，命令行选项、文件处理和退出行为与上面的 `cat` 相同；诊断前缀使用 `ncat:`。实现以 `CatCommand` 类持有任务窗口状态，并通过 `obr::oct::copy` 复用八位组复制逻辑。NAS 构建会自动把它编译为 `/bin/ncat`。

## mkdir

规范页：`utilities/mkdir.html`。形式是 `mkdir [-p] [-m mode] dir...`。没有 umask。没有 `-m` 时不再 `chmod`，权限保持内核创建目录时的值。

`-m` 只接受 1 到 4 位八进制，可以有一个前导 0，只留低 9 位。符号模式不做，写 `mkdir: invalid mode`。`-m` 只套到这次新建的最后一层。`-p` 补上中间还没有的目录，那些层不 `chmod`；最后一层已经是目录则成功，不改它的权限。没有 `-p` 时，目标已存在或父目录不在就失败。

没有操作数写 `mkdir: missing operand`。别的失败写 `mkdir: 路径: 原因` 到标准错误，继续后面的操作数。有失败则退出 1。

## chmod

规范页：`utilities/chmod.html`。形式是 `chmod [-R] mode file...`。没有符号链接，不实现 `-H`、`-L`、`-P`。`-R` 可以写多次。`--` 结束选项。以 `-` 开头、又不是纯 `R`、也不是 `H`/`L`/`P` 选项簇的词，当成模式。因此 `chmod -x file` 是符号模式。

八进制是 1 到 4 位，只留低 9 位，直接换掉权限。第 4 位上的 setuid、setgid、sticky 丢掉。

符号模式按逗号从左到右。每段是 `[ugoa]*`，接着一个 `+`、`-` 或 `=`，再接着 `[rwx]*`。一段里不能写两个运算符，`u+r-w` 要写成 `u+r,u-w`。没写 who 当成 `a`。没有 umask，`+` 和 `=` 不按 umask 收位。不做 `s`、`t`、`X`，也不做 `u=g` 这种复制。这些写 `chmod: invalid mode` 并跳过该文件。

`-R` 先改目录自己，再读目录项。NAS 在下标越过末尾时返回 2，这是列完，不是读失败。跳过 `.` 和 `..`。深度超过 32 就停。没有 mode 或没有文件写 `chmod: missing operand`。某一项失败继续后面的文件，最后退出 1。

## tree

没有 POSIX 页。形式是 `tree [-ad] [-L level] [目录...]`。

没有操作数就从 `.` 开始。`--` 结束选项。`-a` 显示点开头的名字，但仍不显示 `.` 和 `..`。`-d` 只显示目录；操作数自己是文件时仍打印。`-L` 是从操作数往下最多再显示几层，`0` 到 `31`，`-L2` 和 `-L 2` 相同。没有 `-L` 时最多 31 层。

每一层按无符号八位组排序后画出。框线是 UTF-8。多个操作数各画一棵，最后空一行再写 `N directories, M files`，1 用单数。一层超过 256 项写 `tree: 路径: too many entries`。不认识的选项写 `tree: invalid option`。层数不合法写 `tree: invalid level`。诊断在标准错误。有失败则退出 1。

## vi

形式：`vi [-rR] [-c command] [-t tag] [-w size] [--] [file]`。全屏显示走服务 73–77（gridInfo/gridRead/gridWrite/gridCursor/gridScroll），不再用单行回车重画。

普通模式：`h j k l`、方向键、`0`、`$`、`G`、`gg`、`x`、`dd`、`i`、`a`、`o`、`O`、`/`、`?`、`n`、`N`、`:`、`ZZ`。插入模式支持可打印字节、回车拆行、退格、Tab、ESC。命令模式支持 `:q`、`:q!`、`:w`、`:w path`、`:wq`、`:x`、`:e`、`:e!`、`:行号`、`:$`、`:help`。`-c` 的命令走同一套命令模式子集。

当前不实现宏、寄存器、块选择、撤销栈、语法高亮、diff 模式、`?25` 光标隐藏/闪烁和备用屏幕。`-w` 只校验参数，窗口由实际屏幕行数决定。退出码：正常 0；带未写修改退出 1；文件/参数错误 1。

## ps、top

`ps` 默认只列当前有效用户且与调用者同终端的进程。`ps -ef` 显示完整命令行，`ps aux` 使用 BSD 用户格式，`ps -eo pid,ppid,stat,comm,args` 自定义输出。`ps L` 列出字段。

`top` 默认全屏，每 3 秒刷新，`q` 退出，`c` 切换命令行，`H` 切换线程。脚本用 `top -bn1` 或 `top --once`。两者都读取服务 174 的快照，参数、键位和统计口径见 [进程观察工具](../../../Documents/ProcessTools.md)。
