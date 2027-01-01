# ZerOS 1.0.0

发行版。浏览器里的教学向虚拟机。分层可以拆开看，兼容性以协议为准，实现代码不是规范。客机标识在 `/etc/os-release`（源文件 `ZerOS-PRO/Resource/Etc/os-release`）。

与 [ZerOS-System](https://github.com/AboutUip/ZerOS-System) 并存：前作侧重桌面，本仓库从引导走到硬件。Shell 在 `ZerOS-PRO/Resource/App/sh/`，命令源码在 `ZerOS-PRO/Resource/Bin/`。固件从 NAS 装入 `/kernel/start`。

许可证：[GNU Affero GPL v3](./LICENSE)（AGPLv3）。

[终端、Shell 和 Vim 使用说明及验收](./Documents/Terminal.md)：默认黑白单行提示符，`SH_THEME=zeros` 启用彩色双行样式。`vim` 在 `/bin` 和 `/app` 均可启动。

## 仓库地图

```
ZerOS-System-Pro/
├── ZerOS-PRO/
│   ├── Boot/                 # 固件源码：Logo、Bios、Load。上电在主板
│   ├── Kernel/               # 内核 .obr，编译进 NAS 的 /kernel/
│   ├── Resource/Font/        # 字体源。编译时拷到 NAS 的 /font，副本只读
│   ├── Resource/Bin/         # 命令源。编译时写成 NAS 的 /bin
│   ├── Resource/App/         # 用户态终端、Shell、Vim、Pi、输入法及其他应用
│   └── Hardware/             # 参考实现
│       ├── Motherboard/      # 主板、插座、上电入口
│       ├── Cpu/  Gpu/  Memory/
│       ├── Display/  Keyboard/  Pointer/  Sandbox/  Nas/  Nic/
├── Driver/                   # Display、Gpu、Input、Nic、Pointer、Test、Time。默认宽高在 Display/panel
├── Compiler/ObrCompiler/     # 宿主编译器，.obr → ZBIN / ZCP3
├── Compiler/Installer/       # Debian ISO 安装盘；与编译器构建分开
├── Compiler/ObrLanguageTools/ # VS Code / Cursor 扩展，.obr / .mr 与 ZBIN 预览
├── Compiler/Debugger/        # ZTrace 工具侧；v1.1 已交付，v2 P4 进行中
├── Toolchain/                # Vite、TypeScript、ESLint；不放产品源码
└── Documents/
    ├── Debug/                # ZTrace 调试标准、v1.1 交付与记录
    ├── Protocol/             # 对外协议，兼容性权威
    ├── Rules/                # 预览、内核语言、引导失败说明
    └── Skills/               # 协议写作、编码规范与 Obr 语法
```

各硬件目录里的 `Docs/` 只描述这一份官方实现。`ActiveProvider/` 是当前插头，换实现只换这个目录。

## ZTrace v1.1

当前交付版本是 **ZTrace v1.1**（2026-11-02），数据 schema 为 `zeros.ztrace.capture/2`，v1.0 的 `/1` 仍可读。

- 交付合同：[Documents/Debug/Implementation/V1.1.md](./Documents/Debug/Implementation/V1.1.md)
- 计划：本地计划（不交付）
- 工具入口：[Compiler/Debugger/Tools](./Compiler/Debugger/Tools/)
- 运行手册：[Documents/Debug/Implementation/Runbook.md](./Documents/Debug/Implementation/Runbook.md)

`node Compiler/Debugger/Tools/ztrace-corpus.mjs --list` 核对命令源与调试语料，本批共 198 条。实际运行需用 `ZEROS_GUEST_ROOT` 指定隔离客根，并用 `--url` 指向使用该卷的预览页；运行器会在其中创建 `/temp/test`。验收时分别检查采集结果、退出码和命令输出；列出语料只验证覆盖范围。

## 从源码构建与预览

干净克隆不含宿主工具、固件和客根。需要 Node.js 22+、npm、CMake 3.25+、Ninja 和 C++20 编译器。按[编译器安装说明](./Compiler/ObrCompiler/README.md)准备同一批 obrc、obrld、obrar、zbin-tool、zcp3-tool；在 Toolchain 执行 npm ci 安装锁定依赖。

按[客根构建指南](./Toolchain/Build/ZBIN-BUILD-CACHE.md)指定独立客根与缓存，从源码构建、制备并验证。客机可执行、共享库、受限驱动均为 ZBIN；对象和归档不进入客根。Vite 从源码构建 Logo、Bios、Load 三份无参数 ZBIN 并打入前端，内核和应用仍由 NAS 提供。可用 ZEROS_FIRMWARE_DIR 指定独立固件输出目录。

受信预览：将客根构建到源码树外，设置 `ZEROS_GUEST_ROOT` 为该卷的绝对路径。从仓库根运行 `node Toolchain/nas-vite.mjs "$env:ZEROS_GUEST_ROOT"`（PowerShell），或在构建 `Dist` 后追加 `--preview`。启动器会启动独立的本地 NAS 和 Chromium，给这台客机签发一次性授权；关闭窗口会结束会话。不要让其他 NAS 实例同时写入同一卷。

普通预览：在 `Toolchain` 执行 `npm run dev`；另开终端在仓库根设置相同的 `ZEROS_GUEST_ROOT`，运行 `node ZerOS-PRO/Hardware/Nas/Server/serve.mjs`，访问 [http://localhost:5173/](http://localhost:5173/)。这一入口不授予私有记录访问权。编译、独立回归和浏览器套件各自的前置条件见[验收入口](./Documents/Terminal/Verification.md)。

显示与交互由用户态 /bin/term 提供，Shell 映像为 /os/sh。发行包提供 /bin/ime 和输入库，不内置词库；词库由用户另行导入。/boot/display 和 /boot/debug 只在缺文件时写入默认配置。

Windows 发行包目标为 ZerOS-1.0.0-windows.zip，包含启动脚本、工具组与客根；以发行校验结果为准。Debian ISO 安装盘由 Compiler/Installer 独立维护。虚拟交换机测试不等于外部网卡验收。

| 命令（在 Toolchain 运行） | 作用 |
|---|---|
| npm test | 运行仓库测试清单 |
| npm run protocol:source:gen / npm run protocol:source:check | 生成或校验共用协议常量与向量 |
| npm run check | 类型检查与 Lint |
| npm run build | 构建前端至 Toolchain/Dist |

`node Toolchain/gate.mjs` 按顺序执行编译器与 CTest、隔离客根全量构建、Toolchain 回归、整机启动和编辑器测试。浏览器交互、性能与发行验证的前置条件及完整命令见[验收入口](./Documents/Terminal/Verification.md)。

固件和内核通过 [ZCP3 `platform` 指令](./Documents/Protocol/PhysicalHardware/Cpu/Platform.md)访问监督原语。用户进程和受限驱动通过 `svc` 提交 [ZKABI2](./Documents/Protocol/PhysicalHardware/Cpu/ZKABI2.md) 请求。`file`、`nm` 和 `strip` 的识别、符号与调试旁文件规则见[映像命令说明](./ZerOS-PRO/Resource/Bin/ZbinTools.md)。

## 网络与 curl

- `/lib/netlib.zdll`（`Driver/Nic/`）：高层网络库，封装 DHCP/DNS、TCP/UDP、ping 与通用 HTTP/HTTPS v1.1 客户端（任意方法、流式上传/下载、分块编码、代理、1xx/HEAD/204/304、重复响应头）。HTTP v2 API 冻结并保持旧 39 导出兼容（总计 52 个导出）；`HttpOptVerifyTls` 默认开启，`HttpOptCaBundle` 默认 `/etc/ssl/certs/ca-bundle.pem`；`tls::handshakeEx` + `x509` 校验 RSA/ECDSA 证书链、主机名/SAN、有效期与 CertificateVerify。旧 `httpsRequest/httpsOpen` 仍按旧语义关闭验证。
- `/lib/curl.zdll`（`Driver/Curl/`）与极薄的 `/bin/curl`（`Resource/Bin/curl.obr`）：完整 curl 风格命令行，支持 HTTP/HTTPS 下载与上传、`-o/-O/-J`、`-D/-i/-I/-w`、`-d/--data-* /--json/-F/-T/-G`、重复头/认证/Cookie、`-L/--max-redirs`、`--compressed`（流式 gzip/deflate）、`-r/-C` 断点续传、`-k/--cacert`、`--proxy/--proxy-user/--noproxy`、超时/重试/限速、`-v/--trace`、`-f/--fail`、常用退出码与明确拒绝不支持选项/协议。命令本身只 `import curl` 并调用 `curl::run()`，升级 `/lib/curl.zdll` 不需要重编 `/bin/curl`。
- 动态库装载递归解析 `.zdll -> .zdll` 依赖（如 `/bin/curl -> lib/curl -> lib/netlib`），整棵依赖闭包校验通过后才原子提交；`build-guest` 会构建 `lib/netlib`、`lib/curl` 与 `bin/curl`，`provision.mjs` 将系统根证书同步到 `/etc/ssl/certs/ca-bundle.pem`。
- 专项回归：`node Toolchain/curl-cli.test.mjs`、`curl-dyn.test.mjs`、`curl-harness.test.mjs`、`curl-e2e.test.mjs`、`curl-compat.test.mjs`、`tls-verify.test.mjs`、`netlib-http2.test.mjs`、`netlib-e2e.test.mjs`；选项与限制详见 `Driver/Curl/README.md`。

## 协议

[重写目标](./Documents/Protocol/README.md) 与 [软件格式](./Documents/Protocol/Software/README.md) 只规定新系统。下节实现说明不代表已经对齐；旧映像不可混装。

|标识|全名|范围|
|---|---|---|
|[ZMP2](./Documents/Protocol/PhysicalHardware/Memory/ZMP2.md)|ZerOS Memory Protocol|64 位字节寻址、稀疏映射与可见性|
|[ZVHP2](./Documents/Protocol/PhysicalHardware/PluggableVirtualHardware/ZVHP2.md)|ZerOS Virtual Hardware Pluggable Protocol|整机拓扑、能力发现与引导交接|
|[ZCP3](./Documents/Protocol/PhysicalHardware/Cpu/ZCP3.md)|ZerOS CPU Protocol|定宽指令、字节地址、上下文与异步执行|
|[ZGP2](./Documents/Protocol/PhysicalHardware/Gpu/ZGP2.md)|ZerOS GPU Protocol|驻留图形资源、批绘制、计算与时间线|
|[ZDP2](./Documents/Protocol/PhysicalHardware/Display/ZDP2.md)|ZerOS Display Protocol|多输出、损伤区域与呈现反馈|
|[ZKP2](./Documents/Protocol/PhysicalHardware/Keyboard/ZKP2.md)|ZerOS Keyboard Protocol|键盘、组合输入与失步恢复|
|[ZPP2](./Documents/Protocol/PhysicalHardware/Pointer/ZPP2.md)|ZerOS Pointer Protocol|指针采样、相对位移与滚轮|
|[ZXP2](./Documents/Protocol/PhysicalHardware/Expansion/ZXP2.md)|ZerOS Expansion Port Protocol|逻辑端口、多队列绑定与热拔插|
|[ZXD2](./Documents/Protocol/PhysicalHardware/Expansion/ZXD2.md)|ZerOS Expansion Data Exchange Protocol|统一二进制提交、完成与流控|
|[ZCR1](./Documents/Protocol/PhysicalHardware/Expansion/ZCR1.md)|ZerOS Cryptographic Operations Protocol|密钥协商、认证加解密、消息认证与验签|
|[ZSP2](./Documents/Protocol/PhysicalHardware/Sandbox/ZSP2.md)|ZerOS Sandbox Protocol|隔离程序运行与资源结算|
|[ZNP2](./Documents/Protocol/PhysicalHardware/Nas/ZNP2.md)|ZerOS NAS Protocol|二进制文件、目录快照与持久化|
|[ZNC2](./Documents/Protocol/PhysicalHardware/Nic/ZNC2.md)|ZerOS NIC Protocol|内链批传、外链帧与收发队列|
|[ZBAR2](./Documents/Protocol/PhysicalHardware/Bus/ZBAR2.md)|ZerOS BAR Protocol|资源窗口、寄存器与门铃|
|[ZIRQ2](./Documents/Protocol/PhysicalHardware/Bus/ZIRQ2.md)|ZerOS IRQ Protocol|向量路由、合并与无丢失唤醒|
|[ZDMA2](./Documents/Protocol/PhysicalHardware/Bus/ZDMA2.md)|ZerOS DMA Protocol|批量 DMA、散聚与完成|
|[ZIOMMU2](./Documents/Protocol/PhysicalHardware/Bus/ZIOMMU2.md)|ZerOS IOMMU Protocol|设备地址域与区间租约|
|[ZRNG2](./Documents/Protocol/PhysicalHardware/Entropy/ZRNG2.md)|ZerOS Random Protocol|随机字节流与健康状态|
|[ZKABI2](./Documents/Protocol/PhysicalHardware/Cpu/ZKABI2.md)|ZerOS Kernel ABI|内核服务、进程、文件与异步事件|
|[ZPMM2](./Documents/Protocol/PhysicalHardware/Memory/ZPMM2.md)|ZerOS Physical Memory Manager|按需提交、分区分配与资源回收|
|[ZCLK2](./Documents/Protocol/PhysicalHardware/Clock/ZCLK2.md)|ZerOS Clock Protocol|绝对期限、事件计时与记账|

## 参考实现现在在哪

| 层 | 位置 | 现在 |
|----|------|------|
| 引导 | `ZerOS-PRO/Boot/` | 固件源码。启动画面、设置和装入程序。页面从主板 `FirmwarePower.ts` 通电 |
| 主板 | `Hardware/Motherboard/` | 插座、查询、扩展口 |
| CPU / GPU / 内存 | 同名目录 | 官方插头在各自的 `ActiveProvider/` |
| 显示器 / 键盘 / 鼠标 / 沙盒 / NAS | 同名目录 | 显示器不经插座；键盘、鼠标、沙盒和 NAS 坐在扩展口上。NAS 进程要单独启动 |
| 驱动 | `Driver/` | 显示器默认宽高在 `Display/panel`。`Gpu/` 是固件调用的 OpenGL 切片 |
| 语言 | `Compiler/ObrCompiler/` | 生成 ZBIN/ZCP3。地址、位移按字节，语言布局内建仍返回位数。见[编译器说明](./Compiler/ObrCompiler/README.md) |
| 网卡 | `Hardware/Nic/`、`Driver/Nic/` | Rust 硬件只搬原始以太网帧，不解析不管理；Obr 驱动拥有完整网络栈（netlib、TLS 1.3 校验、curl 命令） |
| 编辑器 | [Obr Language Tools](./Compiler/ObrLanguageTools/README.md) | `.obr`、`.mr` 着色、导航、补全，ZBIN 预览与 `obrc --lint` |
| 内核 | `Kernel/` | 入口 `/kernel/start`，常驻核心 2。文件在内核里。`/kernel/drv` 里的驱动从核心 4 起装入 |
| 用户态 | `Resource/App/`、`Resource/Bin/` | `/bin/term` 提供终端，`/os/sh` 提供 Shell，客机命令与应用别名在 `/bin` |

设置画面可以改显示器宽高、auto（跟着窗口客户区）和调试开关，分别写进 `/boot/display` 和 `/boot/debug`。`/boot/display` 前四个八位组是小端宽高；第五个字节 0 是固定档，1 是 auto。只有四个八位组的旧文件仍是固定档。其余行只展示查询得到的状态。内核由固件在倒计时结束时装入，不从设置画面进入。

## 换插头

内存的步骤写在 [ActiveProvider/README](./ZerOS-PRO/Hardware/Memory/ActiveProvider/README.md)：整体替换该目录，保留 `Provider.ts` 和导出名。主板从固定路径导入，不要改上电入口 `Hardware/Motherboard/Bootstrap/FirmwarePower.ts`。

CPU、GPU、键盘、鼠标、沙盒、NAS 同样各有一个 `ActiveProvider/`。换哪一块就换哪一个目录。

NAS 的参考服务不随页面启动。默认客根 `ZerOS-PRO/Hardware/Nas/Root` 不进版本库；未启动 NAS 时交换可返回未就绪，固件不能据此视为已经装载内核。

## 技能

| 技能 | 权威源 | 用来 |
|------|--------|------|
| 协议文档 | [Documents/Skills](./Documents/Skills/README.md) | 写和审 `Documents/Protocol/` |
| 编码规范 | 同上 | 写 `ZerOS-PRO/` |
| Obr 语法 | [Documents/Skills/ObrLanguage](./Documents/Skills/ObrLanguage/SKILL.md) | 改编译器表面，或写 `.obr` / `.mr` |
| Obr 库 | [Documents/Skills/ObrLibrary](./Documents/Skills/ObrLibrary/SKILL.md) | 查模块怎么放、怎么 import、哪些是动态库 |
| 项目规则 | [Documents/Rules](./Documents/Rules/) | 预览端口、内核语言、引导失败说明 |
| ZTrace 调试 | [Documents/Debug](./Documents/Debug/README.md) | 性能复现、观测、回归与记录；v1.1 交付 |

技能正文只在 `Documents/Skills/`，规则在 `Documents/Rules/`。各 IDE 的本地目录通过可选工具同步，不是构建或测试的前置条件；它不参与 `npm test` / `check` / `build` / `gate`。

```powershell
cd Toolchain
npm run skills:sync -- --list
npm run skills:sync -- --ide cursor       # 缺省
npm run skills:sync -- --ide vscode
npm run skills:sync -- --ide qoder
npm run skills:sync -- --ide all
npm run skills:sync -- --ide custom --skills-dir .myide/skills --rules-dir .myide/rules
npm run skills:sync -- --ide vscode --dry-run
```

内置 profile 的目录可被 `--skills-dir` / `--rules-dir` 覆盖。VS Code 的规则格式是 `.instructions.md`，默认只同步技能、不直接链接 Cursor 的 `.mdc` 规则。`skills:sync` 不会覆盖实体目录。

## 相关链接

- 本仓库：https://github.com/AboutUip/ZerOS-System-Pro
- 前作 ZerOS-System：https://github.com/AboutUip/ZerOS-System
