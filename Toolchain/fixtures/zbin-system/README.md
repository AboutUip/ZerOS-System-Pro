# ZBIN 整机回归夹具

在仓库根运行：

```powershell
# 在仓库外新建隔离输出目录，使用产品构建流程
$env:ZEROS_GUEST_ROOT = Join-Path $env:TEMP ("zeros-guest-" + [guid]::NewGuid())
node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --full --verify --root $env:ZEROS_GUEST_ROOT

# 单独检查指定客根；混入旧格式应以非零状态退出
node Toolchain/zbin-system.test.mjs --preflight-only

# 独立验证编译及动态导入；不启动浏览器、NAS 或客机
node Toolchain/zbin-system.test.mjs --compile-only

# 整机验收：指定已经配套构建的全 ZBIN 产品客根
node Toolchain/zbin-system.test.mjs
```

`OBRC` 未设置时使用 `Compiler/ObrCompiler` 的平台编译器。整机模式要求 Chromium；可用 `ZEROS_CHROME` 指定其可执行文件。`ZEROS_DEV_ROOT` 未设置时证据在 `dev/Debug/ZerOS-Renewal/V/run-*`；设置后证据在对应的 `Debug/ZerOS-Renewal/V/run-*` 下。`report.json` 记录模式、状态、制品及失败原因；启动失败另保留浏览器诊断。两轮浏览器使用独立 NAS、回环监听端口和临时资料目录。产品客根只作制品来源；客机账号及 `/etc/init.conf` 在临时 NAS 合成。

整机模式要求 `/kernel/start`、`obr.input` 和 `obr.input.layout` 共享库，以及 `drivers.index` 中至少一个 ABI 2、匹配 `class=input.keyboard protocol=ZKP2` 的 kind 3 驱动。所有阶段使用产品 ROM 与内核，从 `init.conf` 启动普通 Obr 前台服务。服务检查含汉字及空格的参数、经 `vstage.zdll` 取得的同一线程启动块、ZKABI2 身份、错误状态和 stdout。浏览器发送带物理键码的按下/抬起及 Enter；服务通过 `obr.input` 核对每个按下和松开、次序及修饰位，由用户态布局决定字符，写文件，再关闭并重新打开按字节核对。临时 NAS 文件是宿主复核证据，`.ok` 是服务完成读回之后写出的收据。第一次服务返回 37。第二次启动须读到第一轮收据，动态库静态状态和线程请求序号须回到初始值；收割后允许复用 PID。核对第二轮前台归属、重新输入和持久化，最后释放前台归属。

对照启动从同批制品构造，只撤掉键盘驱动的 `drivers.index` 注册。服务仍须通过 stdout 报告就绪；发送相同的键序列时不得写出输入文件。这样旧输入旁路不能让键盘驱动验收假通过。`--compile-only` 和 `--preflight-only` 各自只验证其命名阶段，不能作为整机通过记录。
