# ZerOS Installer ISO

把 Debian netinst 改造成自动安装盘：

- 自动分区、安装 Debian 13；
- 从干净源码构建 Linux Obr SDK、Vite 生产包、三阶段 ROM 和整套 ZBIN 客机映像；快速包在制盘主机完成同一构建；
- 安装 Chromium、Xorg、LightDM、Mesa lavapipe、open-vm-tools；
- 配置 kiosk、NAS、Web、Chromium 策略、GRUB；
- 成功后自动关机。

ISO 是安装介质，不是 live 系统。安装完成后从硬盘启动，所有数据落在 ext4。

## 三个变体

| 变体 | 构建脚本 | 宿主机预构建 | 目标机安装阶段 | 产物 |
|---|---|---|---|---|
| **快速包** | `bash build-fast-iso.sh` | Linux SDK、Vite 生产包、ROM 和空客根构建产物 | 安装运行依赖，解包并复验 | `zeros-fast-amd64.iso` |
| **标准版** | `bash build-iso.sh` | 干净源码快照和由同一份快照生成的 VSIX | 从 ISO 源码构建并验证 SDK、ROM、Web 和空客根 | `zeros-standard-amd64.iso` |
| **轻量版** | `bash build-lite-iso.sh` | 固定的 HTTPS 仓库地址、完整提交 ID，以及由该提交生成的 VSIX | 获取并核对明确的提交，从干净快照走标准构建 | `zeros-lite-amd64.iso` |

LightDM 的 `zeros` 会话运行受信本地启动器：在 `127.0.0.1:8080` 服务只读的预构建页面，并由同一个启动器建立唯一的 NAS 实例。Chromium 使用临时配置和继承管道；直接访问页面不会获得 NAS 私有记录权限。

轻量版默认仓库为 `https://github.com/AboutUip/ZerOS-System-Pro.git`，可通过 `ZEROS_INSTALL_GIT_URL` 指定。`ZEROS_INSTALL_COMMIT` 是必填的 40 位提交 ID；制盘机需要有该提交，目标机必须能从指定仓库获取它。安装不切换分支，也不套用宿主工作树的 overlay。

## 构建

在 Linux x86-64 / WSL Debian 里，制盘需要 `xorriso`、`openssl`、GNU `tar`、`gzip`、`sha256sum`、`realpath`、`awk`、`grep`、`sed`、`unzip`、Node.js 和 PATH 中的 `vsce`。快速包还需要 npm、C++20、CMake ≥ 3.25（含 CTest）、Ninja 和可用的 npm 锁定依赖；轻量版还需要 Git 和 `cmp`。`bash build-iso.sh --check-tools`（也可用于快速或轻量脚本）只检查工具和 `ZEROS_NETINST_ISO` 所指文件的存在性，不读取 ISO 或创建产物。正式制盘需提供本地 Debian 13 amd64 netinst 及其从 Debian 发布签名清单确认的 SHA-256：

```bash
ZEROS_NETINST_ISO=/path/to/debian-amd64-netinst.iso \
ZEROS_NETINST_SHA256='替换为已验证的SHA256' \
ZEROS_ISO_OUTPUT=/path/to/new-standard-output \
  bash build-iso.sh
```

每个变体使用一个尚不存在的输出目录。基础镜像只读；哈希不匹配时停止。脚本用 `xorriso` 制作并检查 BIOS/UEFI 启动目录和注入内容，写出 ISO 和 `.sha256`。只检查工具链和源包过滤时，可运行无需介质、无需网络、不会启动安装的预检：

`bash build-iso.sh --check-base` 只读取 `ZEROS_NETINST_ISO` 并与 `ZEROS_NETINST_SHA256` 比较；不需要 `ZEROS_ISO_OUTPUT`，也不创建目录。已有的本地 `SHA256SUMS` 可以用于比对，但只有事先验证过 Debian 签名的清单才可作为正式制盘的可信来源。

```bash
bash build-iso.sh --preflight /path/to/new-standard-preflight
bash build-fast-iso.sh --preflight /path/to/new-fast-preflight
ZEROS_INSTALL_COMMIT='替换为完整提交ID' bash build-lite-iso.sh --preflight /path/to/new-lite-preflight
```

三条预检生成并列出本地打包策略下的源码快照；轻量预检只验证提交 ID 格式，不获取提交，正式制盘才使用该提交创建 VSIX。客根、现有 ROM、生产包、编译器制品、词库/索引、本地测试输出和 `dev/` 都不会从宿主工作树进入源码快照。

标准版和快速版读取脚本所在源码树的当前文件（包含未提交更改），不从 Git 取起点。要固定输入，可先在仓库外或 `dev/` 下用 `node Compiler/Installer/media.mjs snapshot <repo> <new-source>` 生成副本，然后从副本里的 `Compiler/Installer` 运行脚本。轻量版使用固定提交，并要求制盘用的脚本、配置和启动图与该提交一致；不能用它携带未提交更改。

## 安装时的理想行为

1. ISO 启动，5 秒后自动进入安装。
2. 自动使用 DHCP（VMware NAT 即可，不需要密码）。
3. 自动选择第一块磁盘（`list-devices disk`，找不到时退回 `/dev/sda`），分区、安装 Debian 基础系统。
4. 在目标系统里执行 `Compiler/Installer/target-install.sh`：
   - 安装构建工具和运行时；apt 默认 `mirrors.aliyun.com`，失败会先重试，再切到中科大和 `deb.debian.org`；
   - `npm ci`、协议生成物检查、编译器构建及测试、`npm run build` 依次通过才继续；
   - `build-guest.mjs` 使用明确的空客根和空缓存构建，检查映像角色和动态库依赖；
   - 核对三份 ROM、编译 SDK 样例；校验内容哈希并部署保留相对路径的 NAS 运行文件；
   - 只保留源码默认账号种子；不带真实客机账号、家目录内容、词库、索引或诊断夹具。
   - 安装并启用 kiosk 服务。
5. 校验 `/opt/zeros/web/index.html`、`/opt/zeros/ZerOS-PRO/Hardware/Nas/Root/kernel/start` 和 `/opt/zeros/SDK/bin/obrc`。ROM 在 `/opt/zeros/Toolchain/Zap/`。
6. 成功则自动关机。

失败时安装器会停在最后阶段并保留日志，不会自动进入一个半成品系统。

## 测试虚拟机

| 项目 | 建议 |
|---|---|
| 固件 | BIOS（ISO 也支持 UEFI） |
| 磁盘 | 建议 40GB，精简置备；快速包 15GB 起，标准/轻量 25GB 起 |
| 磁盘控制器 | **LSI Logic SAS 或 SATA** 最稳；安装器会自动识别第一块磁盘，NVMe 也可尝试 |
| 网络 | NAT，启动时连接 |
| 3D 加速 | 关闭，WebGPU 用 lavapipe |
| 内存 | 安装阶段 8GB 更稳 |
| CPU | 4–8 vCPU |

40GB 是建议值，不是安装器的硬性下限。`partman-auto` 的 `atomic` 会把整块磁盘分给 `/`（另加约 1GB swap），所以 `df` 看到的容量等于虚拟磁盘大小；实际写入通常是快速包 4–6GB、标准/轻量 6–9GB。精简置备的宿主机文件随实际写入增长，不会一开始就占 40GB。

安装完成后：

1. 断开/弹出 ISO；
2. 硬盘设为第一启动项；
3. 开机。

## 开机自检与第二条路线

安装完成后，LightDM 之前会运行 `zeros-selfcheck.service`：

- 检查 `/opt/zeros/web/index.html`、`/opt/zeros/ZerOS-PRO/Hardware/Nas/Root/kernel/start` 和 `/opt/zeros/SDK/bin/obrc`；
- 在 X11 启动前检查受信启动器模块及其依赖可加载；页面监听、NAS 和浏览器握手在 LightDM 会话中检查；
- 用 `vulkaninfo` 检查 lavapipe；
- 写 `/var/log/zeros-selfcheck.log`。

失败处理：

- 自检失败写 `/run/zeros/selfcheck.fail`；受信启动器报错则写 `/var/lib/zeros/kiosk/session.log`。两者均进入本地 `file:///opt/zeros/fallback.html` 诊断页；
- lavapipe 不可用：写 `/run/zeros/no-lavapipe`，Chromium 会话自动改用 SwiftShader 作为第二条 WebGPU 路线；
- 自检本身不会阻止 LightDM，方便通过 GRUB 恢复模式排查。

## 日志

- 安装器控制台；
- 目标系统 `/var/log/zeros-build.log`；
- 开机自检 `/var/log/zeros-selfcheck.log`；
- `vulkaninfo` 输出 `/var/log/zeros-vulkan.log`；
- 安装器在构建失败时会 `sleep 600`，留时间查看日志。

## 已知限制

- 快速包不在目标机运行 Vite；预编译 payload 与宿主机当前源码绑定，源码变了要重打快速包。
- 离线准备快速包时，可用 `npm_config_offline=true` 和 `npm_config_cache` 指定已有缓存；缓存必须覆盖锁文件中的 Linux x86-64 依赖（包括 esbuild/Rollup 的平台包）。Windows 已安装的 `node_modules` 不能直接替代这些包。
- 标准和轻量安装需要目标机能安装 Debian 和 npm 锁定依赖；轻量还需要访问固定提交的 HTTPS 源。快速包在目标机不下载 npm 依赖，仍需要 Debian 软件包源。
- 分区默认自动选第一块磁盘；多磁盘机器仍建议先用 LSI/SATA 单盘验证。
- apt 默认 `mirrors.aliyun.com`；失败会切到中科大和 `deb.debian.org`。
- 目前 GRUB 保留 3 秒菜单，方便维护/测试；还没有加 GRUB 密码。
- 安装脚本只做 `vulkaninfo` 校验；真正的 WebGPU adapter 和页面要等 kiosk 启动后确认。
- `F12` 进虚拟 BIOS 可能被 Chromium 截获，还没做透传。
- kiosk 内没有 getty/ssh/sudo；维护入口是 GRUB 的恢复模式。
- 没有 overlay、没有重启还原；重装 ISO 才会清空磁盘。
