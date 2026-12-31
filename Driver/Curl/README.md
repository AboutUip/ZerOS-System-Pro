# ZerOS curl（`/lib/curl.zdll` + `/bin/curl`）

`Driver/Curl/` 是 ZerOS 的 HTTP/HTTPS 客户端库（curl 8.x 风格 CLI 的完整实现），
只通过 `netlib` v2 高层 API 访问网络。

| 文件 | 作用 |
|------|------|
| `Driver/Curl/curl.mr` | 公开头：`curl::run(): long`、`curl::version(): string` |
| `Driver/Curl/curl.obr` | 单文件实现（动态库，`#DYN import netlib;`） |
| `ZerOS-PRO/Resource/Bin/curl.obr` | 极薄命令：`main` 只 `return (int)curl::run();` |
| `Toolchain/curl-cli.test.mjs` | 编译/导出/导入/薄命令/源码约束的静态回归 |

`curl::run()` 不依赖 `main(array[string] args)`：它自己读取进程参数块
`obr::proc::args(home)` 与环境块，自己解析参数并处理多个 URL，结束时经
`obr::proc::exit(home, code)`（服务 28）交出状态并返回同一退出码。因此以后只更新
`/lib/curl.zdll` 就能增加选项，`/bin/curl` 不用重编。

## 构建与契约

```powershell
# 库（产品构建走 legacy ZPB1；ZCP3 后端也可编译，但静态库源范围按任务约定）
obrc Driver/Curl/curl.obr `
  Compiler/ObrCompiler/lib/obr/proc/proc.obr `
  Compiler/ObrCompiler/lib/obr/text/text.obr `
  Compiler/ObrCompiler/lib/obr/text/num.obr `
  --legacy -shared -slot 0 `
  -I Driver/Curl -I Driver/Nic `
  -I ZerOS-PRO/Hardware/Memory -I ZerOS-PRO/Hardware/Motherboard `
  -I Compiler/ObrCompiler/lib -o curl.zdll

# 薄命令
obrc ZerOS-PRO/Resource/Bin/curl.obr --legacy -pie -slot 0 `
  -I Driver/Curl -I Driver/Nic `
  -I ZerOS-PRO/Hardware/Memory -I ZerOS-PRO/Hardware/Motherboard `
  -I Compiler/ObrCompiler/lib -o curl
```

- `curl.zdll`（ZPB1 kind=2）只导出 `curl_run`、`curl_version`，动态导入只来自模块
  `netlib`（共 36 个绑定符号，覆盖 `httpOpenEx/httpOpenUpload/httpWrite/httpFinish/
  httpRead/httpHeader*/httpClose/httpAbort/header/clearHeaders/setOption/setTextOption/
  start/snapshot`；`httpHeaderGet` 实现保留但未被调用因此被优化掉）。
- `/bin/curl`（ZPB1 kind=1）只导入 `curl_run@curl`。
- 静态库源只需要 `proc.obr`、`text.obr`、`num.obr`；`obr.sys.os` 只作为编译器内建
  `dwell` 指令头使用（不引入额外 `.obr` 实现文件）。
  **集成注意**：允许列表里的 `print.obr`、`exit.obr` 若被加入源列表，在 `--legacy -shared`
  下会额外导出 `obr_print_*`、`obr_exit_once`，破坏“只导出 `curl_*`”；本库没有使用它们，
  建议 Plan 的 `lib/curl` 源列表只放 `curl.obr + proc.obr + text.obr + num.obr`，
  或导出检查允许这两个标准库符号。
- 运行 `node Toolchain/curl-cli.test.mjs` 验证上述契约。

## 初始化与配置顺序

1. 解析参数；`-h/--help`、`-V/--version`、用法错误都在初始化网络前完成。
2. 校验 URL 列表非空，加载 `-b` cookie 文件 / 拆分 inline cookie。
3. 打开 `--trace`/`--trace-ascii` 目标（`-` = stdout，`%` = stderr，其它为文件）。
4. `netlib::start(8000L)`；失败按 `snapshot` 阶段报
   `curl: (N) Failed to initialize network...`（超时 28、参数错误 2、其它 7）。
5. 在 `start` 之后设置 `netlib::setOption(HttpOptVerifyTls, 1/0)`（默认验证，
   `-k/--insecure` 为 0）与 `--cacert` 的 `HttpOptCaBundle`（在 start 之后设置，
   避免被初始化重置）。
6. 顺序处理所有 URL；每次请求前按 URL / `--noproxy` / 环境变量设置
   `HttpOptProxy`、`HttpOptProxyAuth`。
7. 结束后写 `-c` Netscape cookie jar（`-` 写 stdout），关闭文件/句柄并释放库内缓冲，
   最后服务 28 退出。

## 支持选项清单

短选项支持粘写/组合（如 `-sSL`、`-XPOST`、`-H'X: y'`、`-dfoo=bar`），长选项支持
`--opt value`、`--opt=value`、布尔开关否定形式（`--no-silent` 等），`--` 结束选项。

| 选项 | 实现要点 |
|------|----------|
| `-h/--help`, `-V/--version` | 输出用法/版本（Protocols: http https；Features: IPv4 SSL gzip deflate），退出 0 |
| `-s/--silent`, `-S/--show-error`, `-v/--verbose` | 静默/显示错误/verbose（请求、响应头、连接信息；Authorization/Cookie/Set-Cookie 脱敏） |
| `--no-progress-meter`, `-#/--progress-bar` | 默认不输出进度（非 TTY 友好）；`-#` 结束时向 stderr 输出一条 100% 进度条 |
| `-i/--include`, `-I/--head` | 输出每个响应状态行 + 头；`-I` 默认方法 HEAD 且只取头 |
| `-X/--request` | 校验 HTTP token，覆盖默认方法 |
| `-d/--data`, `--data-ascii`, `--data-raw`, `--data-binary` | 多段以 `&` 连接；`-d @file/@-` 去 CR/LF，`--data-binary` 保留二进制；`--data-raw` 不解释 `@` |
| `--data-urlencode` | 支持 `content`、`=content`、`name=content`、`@file`、`name@file`，百分号编码（space 编码为 `%20`） |
| `--json` | 同 `--data-binary`，默认 `Content-Type: application/json`、`Accept: application/json` |
| `-G/--get` | 把 data 以 `?`/`&` 拼入初始 URL 查询串，方法 GET（重定向后的 Location 不重复拼接） |
| `-F/--form`, `--form-string` | multipart/form-data；支持 `name=value`、`name=@file`、`name=<file`、`;type=`、`;filename=`（其余 part 修饰拒绝）；全部已知长度时发送精确 `Content-Length`，含 `@-` 时用 chunked；内容流式写入 `httpWrite` |
| `-T/--upload-file` | 默认 PUT；普通文件用 `stat` 长度发 `Content-Length` 流式上传，`-` 从 stdin 以 chunked 上传 |
| `-H/--header` | 重复追加、`Name:` 删除默认头、`Name;` 发送空值头（`Name:`）、`@file` 逐行读取；非法名字/值/换行拒绝 |
| `-A/--user-agent`, `-e/--referer` | 自定义 UA/Referer；`-e ';auto'` 在重定向时发上一 URL |
| `-u/--user`, `--oauth2-bearer` | Basic（user 无 `:` 时补 `:`）与 `Authorization: Bearer`；也解析 URL userinfo |
| `-b/--cookie`, `-c/--cookie-jar`, `--junk-session-cookies` | `-b` 含 `=` 作为 inline Cookie，否则读 Netscape 文件；内存会话 Cookie + 文件 Cookie，按 domain/host-only/path/secure/expiry 匹配；重定向更新；`-c` 写 Netscape 文件或 stdout |
| `-o/--output`, `-O/--remote-name`, `-J/--remote-header-name`, `--output-dir`, `--create-dirs`, `--remove-on-error` | 多 `-o` 按 URL 顺序映射；`-O` 取 URL basename；`-J` 解析 `Content-Disposition`（含 `filename*` 百分号解码）并清理路径/危险名；`--create-dirs` 递归创建父目录；失败时 `--remove-on-error` 删除文件 |
| `-D/--dump-header` | `-`=stdout，否则文件；保留每个响应头块（含重定向/重试） |
| `-w/--write-out` | 支持转义 `\n\r\t\\`、`%%`、`%{var}`、`@file` 格式文件；未知变量按字面 `%{...}` 输出；`%output{}` 明确拒绝 |
| `--compressed` | 发 `Accept-Encoding: gzip, deflate`；按 `Content-Encoding`（gzip/x-gzip/deflate）流式解压；deflate 自动识别 zlib 头或裸 raw deflate；校验 gzip CRC32/ISIZE 与 zlib Adler32；不支持 br/其它编码时 exit 61 |
| `-L/--location`, `--max-redirs` | 301/302：POST 改 GET 并丢弃正文；303：除 HEAD 外改 GET 并丢弃正文；307/308 保留方法与正文；HEAD 保持；相对 Location（绝对/`//`/`/`/`?`/相对路径、`.`/`..`）解析；默认最多 50，`-1` 不限；超过退出 47；跨 origin 重定向去掉 Authorization、inline Cookie 与用户 `-H` 中的敏感头（Cookie jar 仍按目标域匹配）；不泄露源站凭据；`--location-trusted` 明确拒绝 |
| `-k/--insecure`, `--cacert` | 映射到 netlib v2 TLS 选项；验证失败映射 60，其它 TLS 握手/告警映射 35 |
| `-x/--proxy`, `-U/--proxy-user`, `--noproxy` | 支持 `http://host:port` 或 `host:port`；不支持 socks 等其它 scheme（exit 2）；`--proxy-user` 转 `HttpOptProxyAuth`；`--noproxy`/环境 `no_proxy` 支持逗号列表、`*`、域名/后缀匹配；读取环境块 `http_proxy`/`https_proxy`/`all_proxy`（及大写） |
| `-m/--max-time`, `--connect-timeout` | 小数秒转毫秒；`-m` 覆盖整个 URL 传输（重定向/重试/解压等待按剩余预算传 netlib timeout）；`--connect-timeout` 作为 open 阶段预算上限（netlib 无独立 connect timeout API，见限制） |
| `--retry`, `--retry-delay`, `--retry-max-time`, `--retry-connrefused`, `--retry-all-errors` | 重试 408/429/5xx、超时 28、空响应 52、收发错误 55/56；`--retry-connrefused` 增加 7；`--retry-all-errors` 重试其它传输错误；尊重 `Retry-After`（秒数或 HTTP-date）；延迟用 `obr::os::dwell` 休眠不忙等；重试前重置输出文件，预算检查结合 `--retry-max-time` 与 `-m` |
| `-r/--range`, `-C/--continue-at` | `-r` 转 `Range: bytes=...`；`-C -` 文件存在时从 size 发 Range 并 append 打开（flags=3），若服务器返回 200 则重新截断重写；`-C N` 发 Range 并定位输出偏移；`-C -` 用于 stdout 明确报错 2；上传续传未实现（明确拒绝/退出 2 或由用户避免） |
| `--limit-rate`, `-y/--speed-time`, `-Y/--speed-limit` | `--limit-rate` 按已下载字节数与时钟计算期望耗时并休眠限速；速度限制在传输结束后按平均速度低于 `speed-limit`（窗口 `speed-time`）判 28 |
| `--trace`, `--trace-ascii`, `--trace-time` | 目标 `-`=stdout、`%`=stderr、其它文件（截断创建）；请求/响应头/数据十六进制或 ASCII dump；敏感头在头块中脱敏；可加时间戳 |
| `-g/--globoff` | 关闭 URL glob 字符检查；未加 `--globoff` 且 URL 含 `{}`/`[]` 时明确报错 exit 3（本实现不做 URL glob 展开） |
| `-f/--fail`, `--fail-with-body` | HTTP >=400 时 `-f` 不输出正文 exit 22；`--fail-with-body` 输出正文后 exit 22 |
| `--fail-early` | 多 URL 时首个失败即停止剩余 URL |
| `-4/--ipv4`, `--http1.1`, `--tlsv1.3`, `--no-keepalive`, `--basic`, `-N/--no-buffer`, `-q/--disable` | 接受（分别与当前 IPv4-only/HTTP1.1-only/TLS1.3 实际实现一致；无缓冲/无 curlrc/默认 Basic） |
| `--url`, `--proto`, `--proto-redir` | `--url` 追加 URL；`--proto`/`--proto-redir` 只接受 http/https/all（及其 `=`/`-` 前缀），其它协议明确 exit 2；非 http(s) URL/重定向退出 1 |
| `-j/--junk-session-cookies`, `--retry-*`, `--trace-time` | 见对应项 |

### 明确拒绝（stderr 写明 unsupported/unknown，退出 2；非 http(s) 协议按 curl 退出 1）

- 非 HTTP(S) 协议：`ftp/ftps/sftp/scp/file/ws/wss/smtp/smtps/ldap/ldaps/smb/dict/tftp/gopher/imap/imaps/pop3/pop3s/telnet/mqtt/rtsp/rtmp`。
- IPv6：`-6`、`--ipv6`、IPv6 字面量 URL（`http://[::1]/` 报 URL malformed exit 3）。
- HTTP/2、HTTP/3、QUIC：`--http2`、`--http2-prior-knowledge`、`--http3`、`--http3-only`、`--http1.0`、`--http0.9`。
- 并行/多路：`--parallel`、`--parallel-immediate`、`-Z`、`--next`。
- TLS 客户端证书/高级 TLS：`--cert`/`-E`、`--key`、`--pass`、`--capath`、`--crlfile`、`--pinnedpubkey`、`--cert-type`、`--key-type`、`--ciphers`、`--tls13-ciphers`、`--tls-max`、`--tlsv1`/`--tlsv1.0/1.1/1.2`、`--sslv2/3`、`--proxy-cert*` 等。
- 认证扩展：`--digest`、`--negotiate`、`--ntlm`、`--ntlm-wb`、`--anyauth`、`--netrc*`、`--proxy-digest/ntlm/negotiate/anyauth`。
- 网络扩展：`--resolve`、`--connect-to`、`--interface`、`--dns-*`、`--doh-*`、`--unix-socket`、`--abstract-unix-socket`、`--socks4*`、`--socks5*`、`--preproxy`、`--proxytunnel`/`-p`、`--proxy-pass`、`--proxy-header`、`--tcp-nodelay`、`--tcp-fastopen`、`--keepalive-time`、`--local-port`、`--max-filesize`、`--time-cond`/`-z`、`--remote-time`/`-R`。
- 其它：`--config`/`-K`、`--location-trusted`、`--stderr`、`--cert-status`、`--raw`、`--tr-encoding`、`--crlf`、`--append`/`-a`、`--use-ascii`/`-B`、`--list-only`/`-l`、`--manual`/`-M`、`--retry-*` 以外的未知/未列长选项；`--path-as-is` 拒绝；`--output-dir` 以外的未知选项等。任何未知短/长选项均报 unknown 退出 2。

## 输出、统计与 write-out

- 正文默认 fd1；`-o`/`-O` 写文件；`-D` 写响应头文件；`-i`/`-I` 把头写到正文输出目标；`-w` 始终写 stdout。
- 响应头由 netlib 的 `httpHeaderCount/Name/Value` 重建（状态行 reason 用常见状态码映射，未知为 `Unknown`），保留到达顺序。
- `size_header` 统计生成的响应头块字节数；`size_request` 统计请求预览（请求行 + 头 + 空行）+ 正文/上传字节；`size_download` 统计写入输出（解压后）的正文；`size_upload` 统计正文/上传字节。
- 时间：`startMs` 在 URL 传输开始时记一次，`openDoneMs` 在响应头就绪时，`firstBodyMs` 在首块正文写出时；`time_total` 包含重试等待；`time_connect` 近似为 open 完成耗时；`time_starttransfer` 为首块正文耗时（无正文时用 open 完成）；`time_appconnect` 仅 https 记 open 完成耗时；`time_namelookup` 固定 `0.000000`（netlib 未暴露 DNS 阶段耗时，见限制）。
- 支持变量：`http_code`、`response_code`、`http_connect`（000）、`size_download`、`size_upload`、`size_header`、`size_request`、`time_total`、`time_connect`、`time_starttransfer`、`time_namelookup`、`time_appconnect`、`num_redirects`、`num_connects`、`url_effective`、`url`、`remote_ip`、`remote_port`、`content_type`、`filename_effective`、`method`、`scheme`、`exitcode`、`errormsg`、`http_version`（1.1）、`ssl_verify_result`（0）、`speed_download`、`speed_upload`、`redirect_url`。未知变量原样输出 `%{name}`；`%output{file}` 在解析阶段拒绝 exit 2。
- 失败也会执行 `-w`（`exitcode`/`errormsg` 反映最终结果）；错误打印 `curl: (N) message` 到 stderr（`-s` 抑制，`-S` 恢复）。

## 退出码映射

| 退出码 | 情形 |
|---|---|
| 0 | 成功（含 `-h/-V`） |
| 1 | 非 HTTP(S) 协议 / `--proto(-redir)` 禁止 |
| 2 | 用法/未知或不支持选项/参数值非法/多部分修饰非法/代理 scheme 非法/配置失败 |
| 3 | URL malformed（空格控制字符、端口、IPv6 字面量、未加 `--globoff` 的 `{}`/`[]` URL） |
| 6 | DNS 解析失败（`netlib::ErrUnresolved`） |
| 7 | 连接失败/网络未就绪/句柄忙（open 阶段 `ErrIo/ErrNotReady/ErrBusy`） |
| 22 | `-f`/`--fail-with-body` HTTP >=400 |
| 23 | 写输出/打开输出/写 header/trace/cookie 文件失败 |
| 26 | 本地文件读取失败（`-d @file`、`-T`、`-F @file`、`-b` 文件） |
| 27 | 任务窗口显式缓冲分配失败 |
| 28 | 超时（`-m`、`--max-time`、`--connect-timeout` open 预算、netlib `ErrTimeout`、`speed-limit`） |
| 35 | TLS 握手/告警错误（`ErrCrypto`/`ErrAlert`） |
| 43 | 请求头校验/队列失败（netlib `header` 返回负值等） |
| 47 | 超过 `--max-redirs` |
| 52 | 空响应/无法解析状态行（`ErrFormat`/@open） |
| 55 | 发送/上传失败（`httpWrite`/`httpFinish` 阶段 `ErrIo` 等） |
| 56 | 接收正文失败（`httpRead` 阶段 `ErrIo/ErrFormat`） |
| 60 | 证书校验失败（`netlib::ErrVerify`，可被 `-k` 关闭） |
| 61 | 压缩内容解压/校验失败或未知 Content-Encoding |
| 77 | `--cacert` 配置失败 |

## 压缩实现

`curl.obr` 内实现了完整的 RFC 1951 DEFLATE 流式解压与 RFC 1950/1952 包装：
动态/固定 Huffman 表构建、canonical 解码、长度/距离表与额外位、stored block、
32 KiB 环形窗口（支持距离回绕和重叠复制）、输出 16 KiB 分块 flush；
gzip 头标志（FEXTRA/FNAME/FCOMMENT/FHCRC）跳过并校验 CRC32/ISIZE；
zlib 头自动检测、无 zlib 头时按 raw deflate 回退，校验 Adler32。
解压直接从 `netlib::httpRead` 取原始块（每次 8 KiB，反射 `--trace` 原始接收数据），
不缓存完整响应；解压结果按块 `bodyWrite` 到输出/文件。

## 上传/multipart 细节

- 上传（`-T`）：`stat` 普通文件获取长度，`httpOpenUpload(contentLength)` 后逐块
  `httpWrite`；`-` 从 stdin 用 chunked（`contentLength=-1`）；结束时 `httpFinish`
  读响应头；每一轮重试/307/308 重定向重新打开文件从头流式上传。
- multipart（`-F`）：逐部分生成 `Content-Disposition` 头；`@file` 默认
  `Content-Type: application/octet-stream` 与 URL basename filename；`;type=`、
  `;filename=` 可覆盖；`:form-string` 不解析 `@`/`<`；计算总长度精确匹配
  `httpWrite` 字节数，含 `@-` 时用 chunked 流式写入；每个文件按 16 KiB 块读入再
  `httpWrite`，不把大文件整段载入内存。

## 已知限制/假设

- 仅 HTTP/1.1、IPv4；TLS 只走 netlib 的 TLS 1.3 实现；不支持 HTTP/2/3、IPv6、socks 代理、FTP 等。
- `--connect-timeout` 不能单独作用于 TCP connect：netlib v2 只暴露整个请求的
  `timeoutMs`，当前把它作为 open 阶段（解析+连接+发请求+读响应头）的预算上限。
- `time_namelookup` 固定 0；`time_connect`/`time_appconnect` 为 open 完成近似值。
- netlib 只暴露响应头列表，不暴露状态行 reason；本库按状态码重建常见 reason。
- netlib `header()` 队列有总长度上限（旧实现 2048 字节，v2 以实际返回负值为准）；
  头太多/太大时返回 exit 43 明确报错而不是静默丢弃。自定义 `Host:` 会排队发送，
  但 netlib 可能仍自动追加一个默认 Host（取决于 v2 实现是否去重）。
- `-d @file`/`--json @file` 在内存中组装（`Buf` 上限 16 MiB）；大文件上传请用
  `-T`/`-F`（流式）。`-F @file` 无法得知 stdin 长度时整个 multipart 走 chunked。
- `--limit-rate` 以块为单位按平均速率休眠限速，突发粒度为一个输出块（≤16 KiB）。
- `-C -` 依赖输出文件 stat 大小，文件 append 用 flags=3；若服务器忽略 Range 返回
  200 会截断重写；416 暂按普通响应处理；numeric `-C N` 使用 open+seek 定位。
- 重定向跨 origin 后永久进入去敏模式（Authorization/user Cookie 不再发送）；
  Cookie jar 中按目标域匹配的 cookie 仍会通过 Cookie 头发送；`-b` inline cookie
  跨 origin 不再发送。`--location-trusted` 未实现（拒绝）。
- `--retry` 对无 `-f` 的可重试 HTTP 状态在写正文前中止并重试；若输出为 stdout 且
  已输出正文不会回滚。重试提示信息不在默认输出中打印（`-v` 会打印重试延迟）。
- `--trace -`/`--trace %` 与正文共用 stdout/stderr 时按发生顺序交错输出；trace
  头块敏感头脱敏，trace 数据不脱敏。
- 不支持 URL glob 展开（未加 `--globoff` 的 `{}`/`[]` URL 明确报错 exit 3）；
  不支持 `--next`、`--parallel`、`--config`、netrc、客户端证书、`--remote-time`。
- 进度条为简化实现（`-#` 结束时一行 100%），默认关闭（非 TTY 友好）。
- 多 URL 退出码：只要任一 URL 失败最终退出码为非 0（保留最后一个失败码）；
  `--fail-early` 遇首个失败即停止。
- 动态库导出契约：本库 `curl.obr` 不 import `obr.sys.print`/`obr.proc.exit`；
  若构建源列表加入这两个标准库实现，会在 legacy `-shared` 下额外导出它们的
  `export` 符号（见“构建与契约”）。

## 与 netlib v2 的集成假设

- 依赖冻结 v2 导出：`apiVersion`（可选检查未强制）、`setOption/setTextOption`、
  `httpOpenEx/httpOpenUpload/httpWrite/httpFinish/httpRead`、
  `httpHeaderCount/Name/Value/Get`、`httpStatus`、`httpClose/httpAbort`、
  `clearHeaders/header`、`start/snapshot`。
- 假设 `netlib::header(name, value)` 接受空 value（用于 `-H 'Name;'` 发送空头）并对
  CR/LF 做校验；假设 `setTextOption(HttpOptProxy, "")` 清空代理、`HttpOptProxy` 接受
  `host:port`、`HttpOptProxyAuth` 接受 `user:pass`；假设 `HttpOptCaBundle` 空串表示默认。
- 假设 `httpOpenUpload` 在 `contentLength >=0` 时要求 `httpWrite` 精确写满该字节数，
  否则 `httpFinish` 返回负错误；`contentLength < 0` 自动 chunked；`httpFinish` 返回
  最终 HTTP 状态（或负错误）。`httpOpenEx` 返回正句柄且 `out.status` 为最终状态。
- 假设 `httpRead` 对正文结束返回 0，对错误返回负 `netlib::Err*`；容量 ≤8 KiB。
- 假设 `header()` 队列在 `httpOpenEx/httpOpenUpload` 发出后清空；本库每次请求前都
  `clearHeaders()` 再排队，不依赖自动清空。
- 假设 `netlib::httpOpenEx` 会发送 `Host`/`Content-Length`/`Connection` 等帧头；本库
  仅排队业务头（UA/Accept/Accept-Encoding/Content-Type/Authorization/Cookie/Referer/
  Range/用户自定义头），预览/`size_request`/verbose/trace 中补上估算的
  Host/Content-Length/Transfer-Encoding/Connection 行（实际 wire 字节由 netlib 决定）。
- `httpRead`/`httpWrite`/`httpOpen*` 的 timeoutMs 传剩余 `-m` 预算或 600000ms 默认上限；
  `netlib::start` 的 8000ms 为固定初始化预算。

## 测试

- `node Toolchain/curl-cli.test.mjs`：编译库与薄命令、ZPB1 解析校验导出/导入、
  禁止底层 import、禁止动态库 `const string`、薄命令只调用 `curl::run`。
- 开发中还使用过本地原生 CPU 夹具（模拟 `obr::proc::*` 与内存 HTTP 引擎）验证：
  CLI 解析/错误码、URL 解析/相对重定向、cookie 匹配/重定向、认证与跨域去敏、
  303/307 方法重写、输出文件/`-O`/`--output-dir`/`--remove-on-error`、`-i`/`-I`、
  write-out、verbose/trace 脱敏、gzip/zlib/raw deflate/stored block/32KiB 窗口回绕
  流式解压、multipart 精确 Content-Length；该夹具是临时开发脚本，未提交。
- 运行时真实网络/虚拟网卡端到端由合并 netlib v2 后的 `curl-e2e` 测试覆盖。
