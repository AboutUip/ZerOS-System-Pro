# ZerOS 1.0.0

发行版。浏览器里的教学向虚拟机。分层可以拆开看，兼容性以协议为准，实现代码不是规范。客机标识在 `/etc/os-release`（源文件 `ZerOS-PRO/Resource/Etc/os-release`）。

与 [ZerOS-System](https://github.com/AboutUip/ZerOS-System) 并存：前作侧重桌面；本仓库从引导走到硬件。1 号任务在 `ZerOS-PRO/System/`，shell 在 `ZerOS-PRO/Resource/App/sh/`，命令源码在 `ZerOS-PRO/Resource/Bin/`，客路径是 `/bin`。内核映像放在 NAS 的 `/kernel/`，由固件在倒计时结束时装到核心 2。

许可证：[GNU Affero GPL v3](./LICENSE)（AGPLv3）。

[终端、Shell 和 Vim 使用说明及验收](./Documents/Terminal.md)：默认黑白单行提示符，`SH_THEME=zeros` 启用彩色双行样式。`vim` 在 `/bin` 和 `/app` 均可启动。

## 仓库地图

```
ZerOS-System-Pro/
├── ZerOS-PRO/
│   ├── Boot/                 # 固件源码：Logo、Bios、Load。上电在主板
│   ├── Kernel/               # 内核 .obr，编译进 NAS 的 /kernel/
│   ├── System/               # 用户态。Init 是 1 号，客路径 /kernel/init
│   ├── Resource/Font/        # 字体源。编译时拷到 NAS 的 /font，副本只读
│   ├── Resource/Bin/         # 命令源。编译时写成 NAS 的 /bin
│   ├── Resource/App/         # 正式客程序（sh、nic）；本机红测在本地工作区，默认不编译
│   └── Hardware/             # 参考实现
│       ├── Motherboard/      # 主板、插座、上电入口
│       ├── Cpu/  Gpu/  Memory/
│       ├── Display/  Keyboard/  Pointer/  Sandbox/  Nas/  Nic/
├── Driver/                   # Display、Gpu、Input、Nic、Pointer、Test、Time。默认宽高在 Display/panel
├── Compiler/ObrCompiler/     # 宿主编译器，.obr → ZAP；唯一构建入口
├── Compiler/Installer/       # Debian ISO 安装盘；与编译器构建分开
├── Compiler/ObrLanguageTools/ # VS Code / Cursor 扩展，.obr / .mr / .zap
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

v1.1 当时覆盖 54 条 `/bin` 命令、命令退出码、基础 fault/stop 现场和 64 位时间；当前语料是 **171 条**。语料清单现在与 `Resource/Bin` 里除 `arg` 以外的每一条命令对应，少一条或多一条时 `ztrace-corpus --list` 和 `npm test` 都会失败。跑语料前由 runner 在客根种下 `/temp/test`（`/home` 留给未来用户家目录，测试一律不写），不依赖已经存在的目录。stdout/stderr 文本、外部命令符号和逐帧 `GuestStack` 仍不在本版本内。v2 的 P4 正在继续。

## 预览

需要 Node.js（建议 LTS）和 C++20。干净克隆没有编译器、固件包和客根，这三样都不进版本库，也不能靠 `.keep` 或其它被排除的副本。按下面的顺序从源码生成：

```bash
powershell -ExecutionPolicy Bypass -File Compiler/ObrCompiler/build.ps1
cd Toolchain
npm ci
npm run guest
npm run dev
```

Linux / WSL 把第一行换成 `./Compiler/ObrCompiler/build.sh`。`npm run guest` 会编出 `/kernel/start`、`/os`、`/bin`，再把 `/etc/os-release` 和字体放进客根。客根目录还不存在时会自己建。

NAS 不随页面启动。另开一个终端，在仓库根执行 `node ZerOS-PRO/Hardware/Nas/Server/serve.mjs`。页面只开 [http://localhost:5173/](http://localhost:5173/)。Vite 锁死这个端口；端口被占用时先结束占用进程，再启动，不要改到别的端口。

Windows 发行包是 `ZerOS-1.0.0-windows.zip`。网卡只在 Windows 上测试过，包里用虚拟交换机，不连外部网络。解压后双击 `Start-ZerOS.bat` 或 `Start-ZerOS.ps1`，都会拉起页面、NAS、网卡和壳桥，并写出进入系统的地址 `http://localhost:5173/`。包里有编译器、客根、网卡、调试工具和工具链，不含 Debian ISO。

开发服会调用本机的宿主编译器。需要 C++20。Windows 上是 `Compiler/ObrCompiler/obrc.exe`，其它系统是 `Compiler/ObrCompiler/obrc`。编译器构建入口是 `Compiler/ObrCompiler`；ISO 安装盘在 `Compiler/Installer`，两者互不依赖。`obrc` 按既有约定直接写到 `Compiler/ObrCompiler/`，不写进 `build/` 子目录。先编出这个文件，再启动预览。

Windows（CMake 3.25+、Ninja、MinGW-w64 `c++.exe`）：

```powershell
powershell -ExecutionPolicy Bypass -File Compiler/ObrCompiler/build.ps1
```

Linux / WSL：

```bash
./Compiler/ObrCompiler/build.sh
```

也可以直接用 `Compiler/ObrCompiler/CMakePresets.json` 里的 `windows-mingw` / `linux-gcc` 预设。

| 命令 | 作用 |
|------|------|
| `npm test` | 协议全名/标识/页眉/目录索引、软件格式登记表与 fixture、单一事实源协议生成物与正负向量、内核服务表、本机路径、编译器输出路径、语料与命令源一致 |
| `npm run protocol:source:gen` | 从 `Documents/Protocol` 生成 TS/C++/Rust/Obr/编辑器/调试器共用的协议常量与正负向量（生成物不要手改） |
| `npm run protocol:source:check` | 校验生成物、单位/端序/偏移/对齐/权限/范围/未知值/缓存键、布局与旁文身份，以及每类源/每个生成物的变异敏感度 |
| `npm run check` | 类型检查 + Lint |
| `npm run build` | 校验后产出到 `Toolchain/Dist/` |

`node Toolchain/gate.mjs` 的五件套里，第 1 件（编译器构建 + ctest）、第 2 件（`npm test`）、第 3 件（客根构建）和第 5 件（Obr Language Tools 测试）都是仓库内门禁；只有第 4 件 m2d 探针仍从 `ZEROS_DEV_ROOT` 指定的本地工作区读取（未设置时沿用仓库根已忽略的默认本地目录），干净克隆会跳过第 4 件。这是预期行为，不是失败。

开发服的根是 `ZerOS-PRO/Hardware/Display`。引导在页面里给主板通电，再把启动画面和固件交给 CPU。浏览器包里没有内核映像，也没有 `System/` 里的用户态映像。这两份都在 NAS 上。

`ZerOS-PRO/Hardware/Nas/Root` 是客路径 `/`，整目录不进版本库。`node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs` 编译并写出 `/kernel`、`/os` 和 `/bin`，再调用 `provision.mjs` 把 `Resource/Font` 拷到 `/font` 并标成只读。`/boot/display` 和 `/boot/debug` 只在缺文件时写下驱动默认值，之后保持可写：BIOS 和驱动可以改，重编不覆盖。

构建仍以全量为默认：不带新参数时 build-guest.mjs 串行、无缓存、不需要 .zlo / obrld。需要更快时显式 opt-in：

```bash
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs                 # 只编内核，逐文件 .zlo + 缓存 + 并行
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs --full          # 旧全量内核编译
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --incremental --jobs auto
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --dry-run        # 只打印目标，不写文件
```

--jobs、--incremental、--cache-dir、--force、--dry-run、--verbose 都只影响显式传入的这次构建。加 `--link-cache` 可再缓存最终链接结果，`--clear-link-cache` 清理；默认关闭。缓存默认在 .cache/obr/，内容寻址；删除后可完整重建。逐文件对象链接的最终映像与全量构建逐字节一致。.zlo、.zla 和 .cache/ 都是构建产物，不提交。

`Toolchain/Zap` 是上电固件，不进版本库，也不进 NAS。`Logo` 在探针之前跑完并停机。`Bios` 留在核心 0。`Load` 按核心 3 的槽编译，倒计时结束后才读 `/kernel/start`。三份要同时在，不能合成一个文件。旁边只留 `.debug` 给失败帧，不写 `.zap`。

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
|[ZCP3](./Documents/Protocol/PhysicalHardware/Cpu/ZCP3.md)|ZerOS CPU Protocol|ZAP 统一指令、上下文与异步执行|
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
| 语言 | `Compiler/ObrCompiler/` | 默认只写无扩展名二进制。`-zap` 才另写文本对照。`-version` 缺省是 2，也是当前最高语言版本；源文件没写 `#VERSION` 就按它编译，写出的版本不能更高，同一个编译单元不能混用 1 和 2。不小于 1048576 的立即数会按数据地址重定位，长度和上界要拆开再乘。语法见 [编译器说明](./Compiler/ObrCompiler/README.md) |
| 网卡 | `Hardware/Nic/`、`Driver/Nic/` | Rust 硬件只搬原始以太网帧，不解析不管理；Obr 驱动拥有完整网络栈（netlib、TLS 1.3 校验、curl 命令） |
| 编辑器 | [Obr Language Tools](./Compiler/ObrLanguageTools/README.md) | `.obr`、`.mr`、`.zap` 的着色、补全与导航；保存 `.obr` 时可调用 `obrc -c -S` 检查 |
| 内核 | `Kernel/` | 入口 `/kernel/start`，常驻核心 2。文件在内核里。`/kernel/drv` 里的驱动从核心 4 起装入 |
| 系统 | `System/`、`Resource/App/`、`Resource/Bin/` | `Init/init.obr` 是 pid 1，客路径 `/kernel/init`。`App/sh` 编成 `/os/sh`。`Bin/` 编成 `/bin`。每份命令的文件头写明规范页、接受的选项、退出状态和这一份实现的取舍 |

设置画面可以改显示器宽高、auto（跟着窗口客户区）和调试开关，分别写进 `/boot/display` 和 `/boot/debug`。`/boot/display` 前四个八位组是小端宽高；第五个字节 0 是固定档，1 是 auto。只有四个八位组的旧文件仍是固定档。其余行只展示查询得到的状态。内核由固件在倒计时结束时装入，不从设置画面进入。

## 换插头

内存的步骤写在 [ActiveProvider/README](./ZerOS-PRO/Hardware/Memory/ActiveProvider/README.md)：整体替换该目录，保留 `Provider.ts` 和导出名。主板从固定路径导入，不要改上电入口 `Hardware/Motherboard/Bootstrap/FirmwarePower.ts`。

CPU、GPU、键盘、鼠标、沙盒、NAS 同样各有一个 `ActiveProvider/`。换哪一块就换哪一个目录。

NAS 的参考服务不随页面启动。在仓库根目录执行 `node ZerOS-PRO/Hardware/Nas/Server/serve.mjs`。客路径 `/` 是 `ZerOS-PRO/Hardware/Nas/Root`，这棵树不进版本库。进程没起来时，引导仍然成功，交换返回未就绪。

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
