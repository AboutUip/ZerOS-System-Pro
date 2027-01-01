# Obr 的 ZCP3 进程入口

默认编译方式适用于用户进程。`main()` 和 `main(array[string] args)` 使用同一入口。分离编译时，**编译含 `main` 的源文件**便决定了入口行为，链接器不会重写它。

```text
obrc app.obr -o app.zbin
obrc firmware.obr --freestanding -o firmware.zbin
obrc kernel.obr --freestanding -c -o kernel.zlo
```

固件和监督内核的构建须显式指定 `--freestanding`。该模式不读取交接指针、不建立进程线程头，`main` 无参数，返回时保留 r0 并 halt。不能与 `-shared`、`-driver` 组合。一般独立执行器可直接启动默认程序，将 r1 置零即可。

## 入口数据与线程头

按 [调用约定](../../../Documents/Protocol/PhysicalHardware/Cpu/CallingConvention.md)，所有地址均为本空间字节地址。启动方在 r1 提供只读的五个小端 u64：`argc, argv, envc, env, kernelBinding`。两个数组均为 `(address, bytes)` 对，文本为 UTF-8，长度不含终止符。`kernelBinding` 指向 `endpoint, generation, queue` 三个 u64。非零指针必须映射到有效数据。

默认 `main` 的 16 字节对齐栈帧前两字是 `(r1, 0)`。`import obr.zcp3;` 后，`obr::zcp3::threadBase()` 直接读取 r61，返回该头的地址。主程序和动态库共享这两字：第一字始终指向原入口块，供库读取环境与绑定；第二字记录最后使用的 tag。每次发起调用前加一并回写，耗尽时不得回绕到零。普通函数与共享库不得覆盖 r61。

带参数的 `main` 将每个 argv 项独立解码为 Obr 字符串，保留空串，按 Unicode 标量计长；r1 为零时得到空数组。内存预算由映像堆限制。非法 UTF-8、空的非零长度指针、长度越界或地址运算回绕在进入函数体之前以 r0=-1 停止；未映射内存由处理器报告访问故障。

## 返回和诊断

有进程绑定时，正常返回提交操作 4，输入一个 u64 返回码，void 返回码为 0。`panic` 和失败的 `assert` 先尝试操作 8 写 fd 2，输入 `2, UTF-8 字节数, 文件位置和消息的字节`，输出保留一个 u64 的 `written` 空间；随后提交退出码 255。每次请求按 [Wire.md](../../../Documents/Protocol/PhysicalHardware/Expansion/Wire.md) 在栈上准备独立的 96 B SQ、64 B CQ 和向量，使用绑定三元组、递增 tag 和 object=0。r1 或绑定为零时不提交服务。若退出调用返回，正常路径以原 r0 停止，panic 路径以 -1 停止。

监督端 `import obr.sys.os;` 提供 `obr::os::entry(core, address, bytes)`（平台 OS 47，发布进程入口，成功 0）及 `obr::os::request(core)`（平台 OS 48，返回受保护 SQ 字节地址，无请求为 0）。参数和结果均为 long。权限和映射的验证由平台完成。

监督原语 `obr::os::mapRange(core, action, address, bytes, rights)` 使用平台 OS 49，五个 long 原样按序传递。`action` 用 MPOperation 2、3、4，分别为匿名映射、收窄权限和撤映射。地址及长度按字节计，映射时可传地址 0 请求自动选址。映射成功返回起点，收窄和撤映射成功返回 0，失败返回负 errno。编译器不解释用户请求号，也不调整页边界。

OS 50 `obr::os::gpuQueue(action, binding, address, bytes): long` 是监督方队列传输原语，地址和长度按物理字节计。`action` 和 `binding` 及两项字节参数按声明顺序传递，返回值原样交给调用方。

在仓库根运行 `node Toolchain/zcp3-entry.test.mjs`，可用环境变量 `OBRC` 指向刚构建的可执行文件。测试使用真实编译器、ZbinRuntime 和 Zcp3Core，并以同步服务钩子检查请求和填写 CQ；内核调度及回收需另行集成验证。
