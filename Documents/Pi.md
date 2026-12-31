# Pi：在 ZerOS 终端与模型对话

`/app/pi` 是原生 Obr 应用。默认登录环境把 `/app` 放在 `PATH` 末尾，可以直接输入 `pi`。自定义环境可使用完整路径。构建和安装都只产生 `/app/pi`，不创建 `/bin/pi`。

![Pi 中文全屏首页，顶部显示接口和逐次询问模式，下方是输入框和快捷键](Terminal/pi.png)

## 第一次使用

1. 使用普通用户登录，输入 `pi`。默认进入中文全屏界面。检查顶部的模型和服务地址，默认是 DeepSeek 的 `deepseek-flash` 和 `https://api.deepseek.com/chat/completions`。需要英文可输入 `/lang en`。
2. 输入 `/key save`，在隐藏提示出现后粘贴密钥并按 Enter。首次保存无需联网。下次启动时，右上角显示“密钥已保存”。只想用一次可输入 `/key session`。直接提问也可以，缺少密钥时 Pi 会先提示输入。
3. 输入消息，例如“用终端查看当前目录，解释这里有哪些文件”。默认逐次询问。待审批的操作、超时、目录和参数始终可见，长命令用 PageUp 或滚轮回看。核对后输入 `y` 并按 Enter 执行并发送输出；直接回车或输入 `n` 取消本轮。确认提示出现前已排队的按键不会自动授权。
4. `Ctrl+C` 取消当前编辑、生成或运行中的普通命令。`/stop` 关闭持久终端，`/exit` 或 `Ctrl+D` 退出应用。已执行命令的文件更改不会随取消而撤销。

## 界面和权限

全屏界面使用客机控制台的备用屏，退出会恢复 Shell。顶部显示模型、接口、权限和密钥来源，输入区固定在底部。`↑`、`↓` 浏览输入历史，`PageUp`、`PageDown` 和滚轮回看对话，`Ctrl+O` 在输入时展开或折叠命令和输出。折叠时保留操作、退出码、耗时和截断提示。切换显示方式不改变发给模型的内容。回看缓冲最多保留 1,024 行、36,864 个字符，和模型上下文分别管理。

连接、等待首字、接收工具参数和执行命令时，内核每 100 ms 更新一帧彩色指示器。`/animation off` 只关动画，仍保留状态文字。模型的 `reasoning_content` 不显示在对话中。若希望供应商开启或关闭推理，请按供应商规范设置 `extra_body`。

| 模式 | 选择方式 | 行为 |
| --- | --- | --- |
| 逐次询问（默认） | `/permission ask` | 每次运行、启动、读写或关闭工具终端前询问 |
| 全部放行 | `/permission allow` | 本次确认后，模型可自动执行客机命令并把结果送回供应商；顶部显示橙色标志 |
| 禁用终端 | `/permission deny` | 不发送工具定义，收到工具请求也不执行 |

切换权限会关闭已有的交互终端。启动参数 `--permission ask`、`--permission allow`、`--permission deny` 直接选择模式；`--no-tools` 优先。`--permission allow` 和私有配置中的 `"permission": "allow"` 在启动时直接生效，请只在可信环境使用。

```sh
pi --lang en --expand-tools
pi --permission deny --no-animation
pi --inline --lang zh --collapse-tools
```

`--inline` 使用传统行式交互。行内模式的 `/details` 只影响后续输出，已经写入终端的文字会留在回滚区。`/fullscreen on` 可重新进入全屏，模型上下文仍在，屏幕回看从这次进入开始。终端不足 24 列或 9 行时启动会回退到行内模式。

## 密钥保存与移除

- `/key` 默认只用于本次会话。已有临时密钥时，`/key save` 直接保存它；否则会提示隐藏输入。`/key forget` 清除当前密钥并从凭据库删除当前接口的记录。保存和删除都会关闭已有的交互终端。HTTP 401/403 会停用本次密钥，磁盘记录需另行更新或删除。
- `~/.pi/credentials.json` 在**客机 NAS 中明文保存**，文件权限 `0600`，目录 `0700`。首次保存可自动创建目录，或将本人所有、他人不可写且尚无凭据文件的目录从 `0755` 收紧至 `0700`。已有凭据文件权限、所有者或链接数异常时会拒绝加载或覆盖；保存失败会明确提示。特权用户和 NAS 管理员仍能读取文件。公共设备上请用 `/key session`。
- 凭据库最多存放 8 组密钥，按完整 HTTPS 地址（含路径和查询参数）及请求头名匹配。更换接口会清除旧会话、附加请求头、模型选项、代理和自定义 CA，退出自动放行模式。只从凭据库匹配新地址；配置内的密钥不会跟随地址覆盖。显示地址时省略查询参数。`--no-auth` 禁用鉴权和密钥加载。
- `remember_key` 默认 `false`。设为 `true` 时，`/key` 和首次提问时的密钥输入都会提示保存。也可指定 `api_key_file`（绝对路径或 `~/` 开头，文件为一行密钥）或 `api_key`（直接写入私有配置），这三种来源互斥。配置中的密钥或外部文件优先于凭据库，`/key forget` 不会改写它们。密钥为 1–4096 个可见 ASCII 字符，不含空格。
- 使用持久自动放行、`remember_key: true`、`api_key` 或 `api_key_file` 时，配置文件必须归当前用户所有、只有一个硬链接且权限为 `0600`。外部密钥文件也须符合这些条件。可在客机 Shell 执行 `chmod 600 ~/.pi/config.json`。普通配置中的自动放行会降级为逐次询问；包含密钥设置的宽权限配置会被拒绝。自定义 `ca_bundle` 需要私有配置才能自动加载凭据库。

密钥只在隐藏输入框中粘贴，不要把它写到消息、斜杠命令参数、Shell 命令或 URL。隐藏输入不回显、不进入编辑历史，Pi 不会把密钥作为模型消息或子进程环境传递。对话只保留在本次会话；终端回滚和已有系统日志按各自设置保留。

## 其他供应商

```sh
/app/pi --base-url https://example.org/v1 --model model-name
/app/pi --endpoint https://example.org/custom/chat/completions --model model-name --no-tools
/app/pi --config /home/guest/provider.json --stats
```

`--base-url` 和 `base_url` 会自动补上 `/chat/completions`，已有该后缀时不会重复追加。`--endpoint` 直接使用完整 URL，允许网关自定义路径、端口和查询参数。使用 `--config` 时把它放在第一个选项位置。`--timeout` 单位秒，默认 120，范围 1–3600，分别限制请求至响应头和后续每次读取。只有明确指定 `--no-auth` 或空 `auth_header` 才允许明文 HTTP。明文对话和工具输出都能被链路上的其他设备看到。

可选的 `~/.pi/config.json` 示例（UTF-8，最多 8 KiB）：

```json
{
  "base_url": "https://api.deepseek.com",
  "model": "deepseek-flash",
  "auth_header": "Authorization",
  "extra_body": { "thinking": { "type": "disabled" } },
  "language": "zh",
  "fullscreen": true,
  "permission": "ask",
  "expand_tools": false,
  "animation": true,
  "remember_key": false,
  "stream": true,
  "tools": true,
  "stats": false,
  "timeout": 120
}
```

- `auth_header` **只填头名**。`Authorization` 会自动加上 `Bearer `；其他供应商可换成 `api-key`、`X-API-Key` 等头名。额外 `headers` 只用于非敏感、可见 ASCII 文本。`proxy` 接受 `host:port`；`ca_bundle` 接受客机中的 PEM 路径。默认使用 `/etc/ssl/certs/ca-bundle.pem`。TLS 始终校验证书，不携带密钥跟随重定向，不自动重放 POST。
- `lang` 和 `permission_mode` 分别是 `language` 和 `permission` 的别名。`tools: false` 在配置中优先禁用工具。命令行选项覆盖配置；会话内的界面和权限开关不会改写配置文件。
- 自定义地址会移除默认 DeepSeek 的非思考模式参数；`extra_body` 可以添加供应商支持的模型选项。框架维护 `messages`、`model`、`tools`、`stream` 和单个候选，禁止覆盖。未支持工具调用或流式输出的服务可以分别使用 `--no-tools`、`--no-stream`。
- 协议范围：IPv4、HTTP/1.1、TLS 1.3（X25519、TLS_AES_128_GCM_SHA256）、OpenAI Chat Completions 文本接口。仅提供 Responses API、仅 IPv6、要求其他 TLS 参数或强制压缩的网关需要额外适配。客机里的 `127.0.0.1` 指向客机本身。
- 如果出现“网卡未就绪（-2）”，请检查网卡服务、宿主 Wi-Fi 以及是否有其他页面正在使用同一服务的无线连接。一个网卡服务同时只接纳一个无线会话。

## 会话控制

| 输入 | 效果 |
| --- | --- |
| `/help`、`/config` | 查看操作或当前模型、地址、开关及上下文大小 |
| `/model ID` | 切换模型并开始新会话 |
| `/endpoint URL` | 切换接口；断开旧连接，按新地址匹配凭据库 |
| `/key`、`/key session`、`/key save`、`/key forget` | 输入、临时使用、保存或删除密钥 |
| `/lang zh`、`/lang en` | 切换界面语言，保留对话原文 |
| `/fullscreen on`、`/fullscreen off` | 切换全屏与行内模式 |
| `/permission ask`、`/permission allow`、`/permission deny` | 逐次询问、全部放行或禁用终端 |
| `/details on`、`/details off` | 展开或折叠工具命令、标准输出及错误输出；也可用 `/expand` 切换 |
| `/animation on`、`/animation off` | 开关全屏等待动画 |
| `/stream on`、`/stream off` | 选择 SSE 流或一次性 JSON |
| `/tools on`、`/tools off` | 开关终端工具，开始新会话 |
| `/stats on`、`/stats off` | 显示准备、响应头、首段正文、总耗时、复用情况和可用的 token 统计 |
| `/clear` | 清除上下文和输入历史，关闭持久终端，保留当前密钥 |
| `//开头` | 将以 `/` 开头的内容作为消息发送 |

历史按完整对话轮次保留，最多 64 轮、64 KiB 编码后消息。应用按需移除最旧的轮次。单条提问 32 KiB，单个 SSE 事件或非流式响应 32 KiB；一轮回复的正文、推理片段和工具参数共限 32,768 个 Unicode 标量。畸形、超限或未经完整结束确认的工具调用不会执行。收到已经传输的部分文字后如发生错误，屏幕仍保留该部分，下一轮不会把它当作完整回复。

## 终端权限

只有一个工具 `terminal`。`run` 使用新的 `/os/sh -c`，stdin 为 `/dev/null`，返回 stdout、stderr、退出码、工作目录和截断标记。普通命令默认限时 15 秒，最长 120 秒。`start` 连接单个 PTY；`/os/sh -i` 支持跨轮次的变量、目录、管道和前台作业。`write` 发送原始输入，`read` 继续取输出，`stop` 停止会话。单次采集最多 16 KiB，回传还受转义后的字节预算限制。每次提问最多 8 次工具调用。PTY 走字节流，全屏 Vim 和交互式 top 依赖独立控制台网格；在工具中可用批处理版本，如 `top -b -n 1`。

**命令以当前客机用户的身份运行**，可以修改文件和访问网络。受管进程树禁止调用宿主 Shell 桥。Pi 会阻止它们直接访问凭据库、暂存文件、默认配置、当前配置和指定的外部密钥文件。文件名仍可能出现在目录列表中。受管进程以外的独立程序、已经复制出去的内容及其他用户文件不受此限制。不建议以 root 开启全部放行。拒绝命令会终止该轮。更新 `/kernel/start` 和 `/app/pi` 后需重新启动客机；旧内核无法执行带文件保护的工具请求。

## 开发和验证

源码入口 `ZerOS-PRO/Resource/App/pi/pi.obr`。`Core` 管理配置、上下文和审批，`Provider` 处理 HTTP、SSE、JSON 和跨事件工具参数，`Tools` 通过 [obr.proc.job](../Compiler/ObrCompiler/lib/obr/proc/job.md) 启动受管进程，`UI` 管理编辑和输出。网络协议由 [netlib](../Driver/Nic/NETLIB.md) 实现。JSON、SSE、进程和临时对象分配库均在 `Compiler/ObrCompiler/lib/obr`，通过 manifest 自动链接。

在 `Toolchain` 下执行下列测试。浏览器套件使用隔离 NAS；并发运行时给各套件指定不同的 `ZEROS_DEV_ROOT`。

| 测试 | 覆盖范围 |
| --- | --- |
| `npm run pi:fullscreen`、`npm run pi:ui` | 全屏与行内编辑、隐藏输入、窗口缩放、权限、工具详情及语言 |
| `npm run pi:keystore`、`npm run pi:protection` | 文件权限、跨接口匹配、凭据更新、受管子进程和嵌套 Shell |
| `npm run terminal:activity`、`npm run scheduler:events` | 阻塞时动画的实际像素、终端恢复、事件表扩容后的唤醒 |
| `npm run pi:protocol`、`npm run pi:terminal` | JSON、SSE、管道、PTY、超时和取消 |
| `npm run pi:guest`、`npm run pi:tls` | 受控 HTTP 和 HTTPS 的多轮对话与工具调用 |
| `npm run loader:launch`、`npm run netlib:keepalive` | 应用装载、共享库和连接复用 |

`node pi-fullscreen.test.mjs --installed --login` 使用一次性测试账号、受控 HTTPS 和真实 Chromium 检查已安装映像。`node pi-guest.test.mjs --installed --tools --stress` 验证行内模式，`--tls` 切换至受控 HTTPS 端点。`npm run build` 编译生产页面及固件；`npm run pi:bundle` 在临时副本中仅替换 NAS、网卡和 Shell 设备的连接地址，验证生产构建的命令执行和 HTTPS 对话。

真实付费测试单独运行：通过进程环境安全提供 `DEEPSEEK_API_KEY`，使用 `node pi-live.test.mjs --live --installed`。若需要验证真实登录，另提供 `ZEROS_TEST_PASSWORD` 并加 `--login`；`--interrupt` 验证生成中断。仅在已经启动原生网卡服务且允许调用供应商时运行。它只批准读取隔离客机的 `/tmp/pi-sample`，核对随机值、上下文和退出状态，保存耗时，不保存请求或屏幕。`--stats` 的应用内时间从每次请求开始计算；自动化首字从发送 Enter 到回读客机字符网格，网络初始化、密钥输入、后续工具请求和完整轮次另计。
