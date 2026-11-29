# ZerOS-System-Pro

浏览器里的教学向虚拟机。分层可以拆开看，兼容性以协议为准，实现代码不是规范。

与 [ZerOS-System](https://github.com/AboutUip/ZerOS-System) 并存：前作侧重桌面；本仓库从引导走到硬件。1 号任务在 `ZerOS-PRO/System/`，shell 在 `ZerOS-PRO/Resource/App/sh/`，命令源码在 `ZerOS-PRO/Resource/Bin/`，客路径是 `/bin`。内核映像放在 NAS 的 `/kernel/`，由固件在倒计时结束时装到核心 2。

许可证：[GNU Affero GPL v3](./LICENSE)（AGPLv3）。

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
├── Compiler/ObrExtension/    # 编辑器扩展，.obr / .mr / .zap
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

需要 Node.js（建议 LTS）。在 `Toolchain` 里：

```bash
npm ci
npm run dev
```

页面只开 [http://localhost:5173/](http://localhost:5173/)。Vite 锁死这个端口；端口被占用时先结束占用进程，再启动，不要改到别的端口。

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
| `npm test` | 协议全名/标识/页眉/目录索引、软件格式登记表与 fixture、内核服务表、本机路径、编译器输出路径、语料与命令源一致 |
| `npm run check` | 类型检查 + Lint |
| `npm run build` | 校验后产出到 `Toolchain/Dist/` |

`node Toolchain/gate.mjs` 的五件套里，第 1/4/5 件依赖本地探针（`ZEROS_DEV_ROOT` 指定的本地工作区，未设置时沿用仓库根的默认本地目录）；干净克隆会跳过它们，只跑第 2/3 件（`npm test` 与客根构建）。这是预期行为，不是失败。

开发服的根是 `ZerOS-PRO/Hardware/Display`。引导在页面里给主板通电，再把启动画面和固件交给 CPU。浏览器包里没有内核映像，也没有 `System/` 里的用户态映像。这两份都在 NAS 上。

`ZerOS-PRO/Hardware/Nas/Root` 是客路径 `/`，整目录不进版本库。`node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs` 编译并写出 `/kernel`、`/os` 和 `/bin`，再调用 `provision.mjs` 把 `Resource/Font` 拷到 `/font` 并标成只读。`/boot/display` 和 `/boot/debug` 只在缺文件时写下驱动默认值，之后保持可写：BIOS 和驱动可以改，重编不覆盖。

构建仍以全量为默认：不带新参数时 build-guest.mjs 串行、无缓存、不需要 .zlo / obrld。需要更快时显式 opt-in：

`ash
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs                 # 只编内核，逐文件 .zlo + 缓存 + 并行
node ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs --full          # 旧全量内核编译
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --incremental --jobs auto
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --dry-run        # 只打印目标，不写文件
`

--jobs、--incremental、--cache-dir、--force、--dry-run、--verbose 都只影响显式传入的这次构建。加 `--link-cache` 可再缓存最终链接结果，`--clear-link-cache` 清理；默认关闭。缓存默认在 .cache/obr/，内容寻址；删除后可完整重建。逐文件对象链接的最终映像与全量构建逐字节一致。.zlo、.zla 和 .cache/ 都是构建产物，不提交。

`Toolchain/Zap` 是上电固件，不进版本库，也不进 NAS。`Logo` 在探针之前跑完并停机。`Bios` 留在核心 0。`Load` 按核心 3 的槽编译，倒计时结束后才读 `/kernel/start`。三份要同时在，不能合成一个文件。旁边只留 `.debug` 给失败帧，不写 `.zap`。

## 协议

第三方从 [Documents/Protocol](./Documents/Protocol/README.md) 进入，只读协议文本即可判定是否兼容。登记表优先于索引，索引优先于正文里的摘要。封闭数值留在正文里。

| 标识 | 全名 | 管什么 | 索引 |
|------|------|--------|------|
| **ZMP1** | ZerOS Memory Protocol | 内存 | [Memory](./Documents/Protocol/PhysicalHardware/Memory/README.md) |
| **ZVHP1** | ZerOS Virtual Hardware Pluggable Protocol | 可插拔插座 | [PluggableVirtualHardware](./Documents/Protocol/PhysicalHardware/PluggableVirtualHardware/README.md) |
| **ZCP1** | ZerOS CPU Protocol | CPU 与 ZAP | [Cpu](./Documents/Protocol/PhysicalHardware/Cpu/README.md) |
| **ZGP1** | ZerOS GPU Protocol | 显卡 | [Gpu](./Documents/Protocol/PhysicalHardware/Gpu/README.md) |
| **ZDP1** | ZerOS Display Protocol | 显示器 | [Display](./Documents/Protocol/PhysicalHardware/Display/README.md) |
| **ZKP1** | ZerOS Keyboard Protocol | 键盘（7 字 + 关联号） | [Keyboard](./Documents/Protocol/PhysicalHardware/Keyboard/README.md) |
| **ZPP1** | ZerOS Pointer Protocol | 鼠标（7 字 + 关联号） | [Pointer](./Documents/Protocol/PhysicalHardware/Pointer/README.md) |
| **ZXP1** | ZerOS Expansion Port Protocol | 扩展口 | [Expansion](./Documents/Protocol/PhysicalHardware/Expansion/README.md) |
| **ZXD1** | ZerOS Expansion Data Exchange Protocol | 扩展口数据交换 | [Expansion](./Documents/Protocol/PhysicalHardware/Expansion/README.md) |
| **ZSP1** | ZerOS Sandbox Protocol | 沙盒 | [Sandbox](./Documents/Protocol/PhysicalHardware/Sandbox/README.md) |
| **ZNP1** | ZerOS NAS Protocol | NAS | [Nas](./Documents/Protocol/PhysicalHardware/Nas/README.md) |
| **ZNC1** | ZerOS NIC Protocol | 网卡（原始以太网帧） | [Nic](./Documents/Protocol/PhysicalHardware/Nic/README.md) |
| **ZBAR1** | ZerOS BAR Protocol | 设备 BAR/MMIO | [Bus](./Documents/Protocol/PhysicalHardware/Bus/README.md) |
| **ZIRQ1** | ZerOS IRQ Protocol | IRQ 控制器 | [Bus](./Documents/Protocol/PhysicalHardware/Bus/README.md) |
| **ZDMA1** | ZerOS DMA Protocol | DMA 环 | [Bus](./Documents/Protocol/PhysicalHardware/Bus/README.md) |
| **ZIOMMU1** | ZerOS IOMMU Protocol | IOMMU 域 | [Bus](./Documents/Protocol/PhysicalHardware/Bus/README.md) |
| **ZRNG1** | ZerOS Random Protocol | TRNG/熵 | [Entropy](./Documents/Protocol/PhysicalHardware/Entropy/README.md) |
| **ZCP2** | ZerOS ZCP2 CPU Protocol | ZCP2 CPU/ABI | [Cpu](./Documents/Protocol/PhysicalHardware/Cpu/README.md) |
| **ZKABI1** | ZerOS Kernel ABI | 内核 ABI | [Cpu](./Documents/Protocol/PhysicalHardware/Cpu/README.md) |
| **ZPMM1** | ZerOS Physical Memory Manager | 物理内存 | [Memory](./Documents/Protocol/PhysicalHardware/Memory/README.md) |
| **ZCLK1** | ZerOS Clock Protocol | 时钟/timer | [Clock](./Documents/Protocol/PhysicalHardware/Clock/README.md) |
| **Software** | ZerOS Software Format and Command Interface | 程序映像、目标文件、动态库、驱动、文件识别、命令接口 | [Software](./Documents/Protocol/Software/README.md) |

协议标识 = 短名 + 主版本号，版本只在标识末尾写一次；标题和索引不再另写 `vN` 或第 `N` 版。完整登记表见 `Documents/Protocol/Registry.md` 和 `protocols.json`。软件格式登记表是 `Documents/Protocol/Software/formats.json`；`cd Toolchain && npm run protocol:check` 校验协议全名、标识、软件 ID、magic、版本、标签、规范文件和 fixture。

## 参考实现现在在哪

| 层 | 位置 | 现在 |
|----|------|------|
| 引导 | `ZerOS-PRO/Boot/` | 固件源码。启动画面、设置和装入程序。页面从主板 `FirmwarePower.ts` 通电 |
| 主板 | `Hardware/Motherboard/` | 插座、查询、扩展口 |
| CPU / GPU / 内存 | 同名目录 | 官方插头在各自的 `ActiveProvider/` |
| 显示器 / 键盘 / 鼠标 / 沙盒 / NAS | 同名目录 | 显示器不经插座；键盘、鼠标、沙盒和 NAS 坐在扩展口上。NAS 进程要单独启动 |
| 驱动 | `Driver/` | 显示器默认宽高在 `Display/panel`。`Gpu/` 是固件调用的 OpenGL 切片 |
| 语言 | `Compiler/ObrCompiler/` | 默认只写无扩展名二进制。`-zap` 才另写文本对照。`-version` 缺省是 2，也是当前最高语言版本；源文件没写 `#VERSION` 就按它编译，写出的版本不能更高，同一个编译单元不能混用 1 和 2。不小于 1048576 的立即数会按数据地址重定位，长度和上界要拆开再乘。语法见 [编译器说明](./Compiler/ObrCompiler/README.md) |
| 网卡 | `Hardware/Nic/`、`Driver/Nic/` | Rust 硬件只搬原始以太网帧，不解析不管理；Obr 驱动拥有完整网络栈，目前是占位实现 |
| 编辑器 | `Compiler/ObrExtension/` | `.obr`、`.mr`、`.zap` 的着色和诊断。诊断调用旁边的 `obrc` |
| 内核 | `Kernel/` | 入口 `/kernel/start`，常驻核心 2。文件在内核里。`/kernel/drv` 里的驱动从核心 4 起装入 |
| 系统 | `System/`、`Resource/App/`、`Resource/Bin/` | `Init/init.obr` 是 pid 1，客路径 `/kernel/init`。`App/sh` 编成 `/os/sh`。`Bin/` 编成 `/bin`。每份命令的文件头写明规范页、接受的选项、退出状态和这一份实现的取舍 |

设置画面可以改显示器宽高和调试开关，分别写进 `/boot/display` 和 `/boot/debug`。其余行只展示查询得到的状态。内核由固件在倒计时结束时装入，不从设置画面进入。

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
