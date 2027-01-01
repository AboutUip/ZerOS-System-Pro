# Pi：在 ZerOS 终端与模型对话

`/app/pi` 是原生 Obr 应用。默认登录环境把 `/app` 放在 `PATH` 末尾，可以直接输入 `pi`。自定义环境可使用完整路径。构建和安装都只产生 `/app/pi`，不创建 `/bin/pi`。

![Pi 中文全屏首页，顶部显示接口和逐次询问模式，下方是输入框和快捷键](Terminal/pi.png)

## 第一次使用

1. 使用普通用户登录，输入 `pi`。默认进入中文全屏界面。检查顶部的模型和服务地址，默认是 DeepSeek 的 `deepseek-flash` 和 `https://api.deepseek.com/chat/completions`。需要英文可输入 `/lang en`。
2. 输入 `/key save` 并按 Enter，看到隐藏输入提示后再键入密钥或按 `Ctrl+V`（也支持 `Ctrl+Shift+V`）粘贴。粘贴成功时底部会短暂显示 `Pasted - press Enter`。按 Enter 保存，顶栏显示“已保存密钥”。保存无需联网。下次用同一账号、接口和鉴权头启动时自动读取。只想用一次可输入 `/key session`；缺少密钥时直接提问也会出现隐藏提示。
3. 输入消息，例如“用终端查看当前目录，解释这里有哪些文件”。消息框也可用 `Ctrl+V` 或 `Ctrl+Shift+V` 粘贴，按 Enter 发送。默认逐次询问。待审批的操作、超时、目录和参数始终可见，长命令用 PageUp 或滚轮回看。核对后输入 `y` 并按 Enter 执行并发送输出；直接回车或输入 `n` 取消本轮。确认提示出现前已排队的按键不会自动授权。
4. `Ctrl+C` 取消当前编辑、生成或运行中的普通命令。`/stop` 关闭持久终端，`/exit` 或 `Ctrl+D` 退出应用。已执行命令的文件更改不会随取消而撤销。

## 界面和权限

全屏界面使用客机控制台的备用屏，退出会恢复 Shell。顶部显示模型、接口、权限和密钥来源，输入区固定在底部。`↑`、`↓` 浏览输入历史，`PageUp`、`PageDown` 和滚轮回看对话，`Ctrl+O` 在输入时展开或折叠命令和输出。折叠时保留操作、退出码、耗时和截断提示。切换显示方式不改变发给模型的内容。回看缓冲最多保留 1,024 行、36,864 个字符，和模型上下文分别管理。

连接、等待首字、接收工具参数和执行命令时，内核每 100 ms 更新一帧彩色指示器。`/animation off` 只关动画，仍保留状态文字。模型的 `reasoning_content` 不显示在对话中。若希望供应商开启或关闭推理，请按供应商规范设置 `extra_body`。

| 模式 | 选择方式 | 行为 |
| --- | --- | --- |
| 逐次询问（默认） | `/permission ask` | 每次运行、启动、读写或关闭工具终端前询问 |
| 全部放行 | `/permission allow` | 本次确认后，模型可自动执行客机命令并把结果送回供应商；顶部显示橙色标志 |
| 禁用终端 | `/permission deny` | 不发送工具定义，收到工具请求也不执行 |

切换权限时会尝试关闭已有的交互终端；未确认回收时不会开始新的受限作业。启动参数 `--permission ask`、`--permission allow`、`--permission deny` 直接选择模式；`--no-tools` 优先。

**按账号默认放行**：仅在自己的 `$HOME/.pi/config.json` 中显式设置 `"permission": "allow"`，并确保 `.pi` 目录权限为 `700`、配置文件为 `600`，均属于当前账号。主目录不能允许组或其他账号写入。Pi 会核对打开的文件、路径、所有者、链接数和调用用户；检查失败、使用 `--config` 另选配置或用命令行覆盖服务地址时会回到逐次询问。`/endpoint` 更换接口也会撤销原来的自动放行。

自动放行允许模型直接运行受控的客机命令，并把可见的终端输出发送给当前服务商。按 `Ctrl+C` 可取消当前请求；`/permission ask` 可恢复本次会话的逐次询问。要永久恢复，请把默认配置中的 `permission` 改为 `ask` 或删去该字段。

```sh
pi --lang en --expand-tools
pi --permission deny --no-animation
pi --inline --lang zh --collapse-tools
```

`--inline` 使用传统行式交互。行内模式的 `/details` 只影响后续输出，已经写入终端的文字会留在回滚区。`/fullscreen on` 可重新进入全屏，模型上下文仍在，屏幕回看从这次进入开始。终端不足 24 列或 9 行时启动会回退到行内模式。

## 密钥保存与移除

- `/key` 默认只用于本次会话。`/key save` 要求重新隐藏输入；只有确认保存成功才替换当前会话密钥。保存或启动时成功读取后，顶部和 `/config` 会标明密钥已保存。`/key session` 将当前密钥切换为仅本次会话使用，原记录仍可在下次启动时读取。`/key forget` 清除会话密钥，并在服务可用时删除当前作用域的记录。HTTP 401/403 停用本次密钥，不自动重新读取或重试请求；旧记录需另行更新或删除。
- 持久化只调用 ZKABI2 `privateRecord`，使用受保护的卷元数据，不是普通文件，也不承诺宿主静态加密。每个主体最多 8 条记录，按完整 HTTPS 地址（含路径和查询）和规范小写头名精确匹配。切换接口清除当前密钥和上下文，不自动加载新地址的密钥；`--no-auth` 不访问私有记录。显示地址时省略查询参数。
- `remember_key` 默认为 `false`；启用后 `/key` 和首次提问时的隐藏输入会尝试保存。`/key session` 从不持久化。密钥为 1–4096 个不含空格的可见 ASCII 字符。配置内的 `api_key`、`api_key_file`、自定义 CA 和代理继续拒绝。读取失败不提供密钥；保存或删除回执不明会提示未确认，不自动重试。

密钥只在专用隐藏输入框中粘贴，不要把它写到消息、斜杠命令参数、Shell 命令或 URL。粘贴只接受符合上述格式的单行，且不会自动提交。权限确认和命令审批的隐藏提示仍禁用粘贴。隐藏输入不回显、不进入编辑历史，Pi 不会把密钥作为模型消息或子进程环境传递。对话只保留在本次会话；终端回滚和已有系统日志按各自设置保留。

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

- `auth_header` **只填头名**。`Authorization` 会自动加上 `Bearer `；其他供应商可换成 `api-key`、`X-API-Key` 等头名。额外 `headers` 只用于非敏感文本。TLS 使用系统 CA、始终校验证书，不携带密钥跟随重定向，不自动重放 POST。
- `lang` 和 `permission_mode` 分别是 `language` 和 `permission` 的别名。`tools: false` 在配置中优先禁用工具。命令行选项覆盖配置；会话内的界面和权限开关不会改写配置文件。
- 自定义地址会移除默认 DeepSeek 的非思考模式参数；`extra_body` 可以添加供应商支持的模型选项。框架维护 `messages`、`model`、`tools`、`stream` 和单个候选，禁止覆盖。未支持工具调用或流式输出的服务可以分别使用 `--no-tools`、`--no-stream`。
- 协议范围：IPv4、HTTP/1.1、TLS 1.3（X25519、TLS_AES_128_GCM_SHA256）、OpenAI Chat Completions 文本接口。仅提供 Responses API、仅 IPv6、要求其他 TLS 参数或强制压缩的网关需要额外适配。客机里的 `127.0.0.1` 指向客机本身。
- 如果出现“网卡未就绪（-2）”，请检查网卡服务、宿主 Wi-Fi 以及是否有其他页面正在使用同一服务的无线连接。一个网卡服务同时只接纳一个无线会话。

## 会话控制

| 输入 | 效果 |
| --- | --- |
| `/help`、`/config` | 查看操作或当前模型、地址、开关及上下文大小 |
| `/model ID` | 切换模型并开始新会话 |
| `/endpoint URL` | 切换接口；断开旧连接，并解除当前密钥绑定 |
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

历史按完整对话轮次保留，最多 64 轮、64 KiB 编码后消息。多轮工具执行期间保留本次问题，按需移除最早的完整工具请求及其所有结果。若最终纯文本回复已显示，但和问题合计装不下，Pi 会提示本轮未加入历史，之前的完整轮次保留。

流式响应可以连续传输多个事件，协议元数据不会累计占用单事件容量；整个进程没有按请求数或已收字节数设置的停止条件。单个 SSE 事件缓冲为 32 KiB，非流式 JSON 包为 256 KiB，单条提问为 32 KiB。每次模型回复的正文、推理和工具参数合计最多 32,768 个 Unicode 标量。单次工具参数最多 16,384 个标量，一批最多 4,096 个工具分片。超限或取消后可继续提问。缺少结束确认、片段序号异常或参数不完整时不执行该批工具，也不把半条回复写入历史。Pi 不会自动重发 POST。

## 终端权限

只有一个工具 `terminal`。`run` 使用新的 `/os/sh -c` 和受限 PTY，默认限时 15 秒，最长 120 秒。`start` 保留单个 PTY；`write` 发送原始输入，`read` 继续取输出，`stop` 取消并回收整树。读写和关闭都绑定原作业对象。作业继承当前目录，当前接口拒绝显式 `cwd`。`run`、`start` 的命令最多 8,160 个 UTF-8 字节，`write` 一次最多 8,192 字节。PTY 合并标准输出和错误流；`run` 保留前 8 KiB，继续读至 EOF 或原截止时间，回传还受 JSON 转义后的大小限制。超过显示上限时命令仍可以正常完成，结果注明截断。

每次提问可连续调用工具，没有固定的调用次数或轮数上限。一批请求与回执必须能放入上下文。Pi 在执行第一项前先核验整批并为每项预留结果空间，拒绝本次提问中已出现过的调用 ID。参数填错时整批不执行，返回对应的参数说明供模型纠正。连续两批没有成功操作且失败原因相同时，Pi 暂停本轮工具，要求模型根据已有信息作答；下次提问恢复原设置。普通知识问答、常用命令举例优先直接回答，不能据此声称测得了真实使用频率。

**命令仅在受限进程树中运行。** Pi 在探测到受限作业支持、构造出有效的文件限制后才宣告工具。内核必须在首条指令前安装权限、文件规则及 PTY，失败即拒绝，不能回退到普通子进程。受限树只能查询获准的路径和运行获准的程序，普通文件按只读方式打开；设备、私有记录、外部进程和敏感配置仍不可访问。默认逐次审批，拒绝会终止该轮。

按 `Ctrl+O` 展开命令和输出。折叠时也能看到主要原因：

| 显示 | 含义和处理 |
| --- | --- |
| 127 / 126，命令不可用 | Shell 没找到程序或未能执行。展开查看路径与错误输出。 |
| 124，执行超时 | 已取消并回收作业。需要交互输入的命令应使用 `start`、`write` 和 `read`。 |
| 125，任务待回收 | 尚未确认上个作业已退出。下次启动前仅重试清理旧对象，不重放命令。可用 `/stop` 手动关闭。 |
| 125，交互终端占用中 | 尚有主动保留的 `start` 会话。继续读写或先关闭该会话。 |
| 终端参数有误，本批未执行 | 参数缺失、类型不符或含不支持的字段。Pi 会显示出错的调用序号和具体要求。 |

## 开发和验证

源码入口 `ZerOS-PRO/Resource/App/pi/pi.obr`。`Core` 管理配置、上下文和审批，`Provider` 处理 HTTP、SSE、JSON 和跨事件工具参数，`UI` 管理编辑和输出。网络协议由 [netlib](../Driver/Nic/NETLIB.md) 实现。隔离能力依赖 ZKABI2 101–103，接口见[受限进程树](Protocol/PhysicalHardware/Cpu/ZKABI2.md#受限进程树)和[私有记录](Protocol/PhysicalHardware/Cpu/ZKABI2.md#私有记录)。

在 `Toolchain` 下执行下列测试。Pi 浏览器套件为每次运行构建隔离 NAS。

| 测试 | 覆盖范围 |
| --- | --- |
| `node pi-ui.test.mjs --installed` | 合成账号经 `/bin/login` 登录，实际 `/app/pi` 和 UI 夹具验证 PTY、VT、两种粘贴、隐藏输入、审阅和退出恢复。重启临时 NAS 后验证保存、接口隔离和删除。 |
| `node pi-zbin.test.mjs --protocol` | 默认 ZBIN：合成鉴权、TLS 拒绝、JSON/SSE、PTY 生命周期，以及私有记录和受限作业的允许与拒绝路径 |
| `node pi-zbin.test.mjs stream batches rolling` | 大于 128 KiB 的多事件响应、取消与错误恢复、超过 8 轮的工具调用、交错分片、多位序号和历史滚动 |
| `node pi-zbin.test.mjs recovery protection` | 超时和作业回收重试、交互会话保留、参数纠错与凭据保护 |
| `node managed-browser.test.mjs --installed --pi-only` | 指定隔离的 `ZEROS_GUEST_ROOT` 和临时 `ZEROS_DEV_ROOT`；通过脚本化服务回复驱动真实 Pi、Shell、目录管道、超时后恢复及参数纠错，仅临时客根使用测试传输库。 |
| `npm run terminal:activity`、`npm run scheduler:events` | 阻塞时动画的实际像素、终端恢复、事件表扩容后的唤醒 |
| `npm run loader:launch`、`npm run netlib:keepalive` | 应用装载、共享库和连接复用 |

安装态以 `ZEROS_GUEST_ROOT` 指定可信安装映像目录，以 `ZEROS_FIRMWARE_DIR` 指定同批 ROM（默认使用该安装目录下的 `firmware/`）。离线检查浏览器夹具源码可用 `node pi-ui.test.mjs --compile-only`；验证只读复制和映像契约可用 `node pi-ui.test.mjs --installed --stage-only`。两种模式均不启动 Chrome。Pi 测试使用合成数据和隔离网络。
