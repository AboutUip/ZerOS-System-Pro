# NAS 官方实现

设备协议是 [ZNP2（重写目标，非当前实现声明）](../../../../Documents/Protocol/PhysicalHardware/Nas/ZNP2.md)。本文只描述这一份参考实现。

插头坐在扩展口 `2`。`ActiveProtocol` 是 `ZXD1`，`DeviceProtocol` 是 `ZNP1`。口编号不是协议的一部分。换插头时替换 `ActiveProvider/`，导出名保持 `ActiveNasProvider`。

## 单独启动

页面和 `npm run dev` 都不会拉起这个进程。在仓库根目录另开一个终端：

```bash
node ZerOS-PRO/Hardware/Nas/Server/serve.mjs
```

它只使用 Node 自带模块，监听 `ws://127.0.0.1:8765/fs`。这个地址写在 `NasConfig.ServiceUrl` 里，两边必须一致。每条文本帧是一笔 JSON，服务按收到的顺序答复。进程没启动时，引导仍然成功，第一次交换返回状态 `1`（未就绪）。

客路径 `/` 是 `ZerOS-PRO/Hardware/Nas/Root`。目录不存在时，进程会创建它。这不是宿主操作系统的根目录。整棵客树都不进版本库：内核和用户态映像、字体副本、固件设置都算运行时产物。源码仍在 `Kernel/`、`System/`、`Resource/Font`、`Resource/Bin` 和 `Resource/App`。正式构建的 `/drivers` 只安装产品驱动；`Driver/Test` 下的测试夹具不会进入正式客根。ZXD2 的 512 MiB 自检夹具（`/tmp/big512.bin`、`/tmp/zxd2-data.txt`）只在 `/boot/diagnostics` 诊断启动时由 provision/NAS 服务按需生成，正常客根不携带。

客路径 `/boot` 是固件设置的存放处，保持可写。`/boot/display` 前四个八位组是小端 16 位宽，接着小端 16 位高。第五个八位组是模式：`0` 固定档，`1` 是 auto（跟着窗口客户区，不是另一档固定宽高）。只有四个八位组的旧文件没有模式字节，仍当固定档。比五个八位组更长，或第五个字节不是 `0` 和 `1`，固件整份不采用，留在驱动默认档。auto 时前四个八位组是上次交给显示器的客户区，启动时不拿它们去对五档预设。默认宽高在显示器驱动 `panel::defaultWidth`、`panel::defaultHeight`，和宿主的 `DefaultWidth`、`DefaultHeight` 是同一档。编译内核时若文件还不存在，按这一档写成四个八位组；进程启动时缺文件也补这一份。已经存在的不覆盖。面板换尺寸时页面再写五个八位组，不占用客机会话。固件读不回来就留在驱动默认档。`/boot/debug` 是一个八位组，0 关，1 开。缺文件时写成 0，已有的不覆盖。固件把同一位写进位地址 8128，页面看见之后再写这个文件。内核映像不放在这里，引导也不把 `/boot` 装进核心。

字体源文件在 `ZerOS-PRO/Resource/Font`。编译内核时拷到客路径 `/font`，并标成只读。下一次拷贝会先去掉只读再覆盖。`/kernel` 和 `/os` 由 `obrc` 写出，不标成只读，否则下一次编译写不进去。

核对文件树：

```bash
node ZerOS-PRO/Hardware/Nas/Server/check.mjs
```

## 构建入口与缓存

默认入口仍是全量串行、无缓存：

```bash
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs
```

只编内核时用 `build-kernel.mjs`；它默认逐文件 `.zlo`、内容缓存和并行，`--full` 回到旧全量路径。完整客根要显式加参数才启用新路径：

```bash
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --incremental --jobs auto
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --jobs 1 --dry-run
```

缓存默认 `.cache/obr/`，用 `--cache-dir` 改；`--force` 忽略命中，`--jobs auto` 使用宿主并行度。缓存和 `.zlo` / `.zla` 都不进版本库，也不改变默认构建。

## Obr

`import obr.sys.nas;` 的函数头在 `Compiler/ObrCompiler/lib/obr/sys/nas.mr`，函数体在旁边的 `obr.sys.nas.obr`。编译时要把这个 `.obr` 和程序放在一起，并让 `board.mr`、`memory.mr` 处在搜索路径里。库内部通过 `xchg` 组 ZNP1 的字，再由插头经 WebSocket 询问参考服务。`Exec` 之后的拉回缓冲用 `fill` 一次写到位元线。客程序看不见 URL。

官方库使用扩展口 `2`。路径是 `string`。读写缓冲区是线性位地址，相邻八位组相隔 8 位，没有字符串那种 64 位长度头。一次读取从 262144 个八位组起，搬满则加倍，最多 536870912。对象更短就一次读完。返回值是 ZNP1 状态，`0` 是成功。服务端二进制帧、4096 句柄表、1 TiB 文件 stat64、纳秒 mtime、100,000 项目录 cursor 和 32 KiB 客机路径已按 ZNP2 数据面标定；`nasHold` 为 164096 字节。ZXD2 支持 96 B SQ、64 B CQ、控制队列 0 的 poll/wait/barrier/cancel，以及 16 B 兼容控制帧。

参考服务把宿主文件的 `mtimeMs` 截成整数毫秒，小数朝 0 丢掉。带路径的查看把这个数放进 JSON 的 `mtime`，插头再编成 13 个八位组。列目录记录把同一个数写成 8 个小端八位组。不是安全整数时状态是 `8`。8 个八位组的动词 `1` 和动词 `9` 不带这个数。
