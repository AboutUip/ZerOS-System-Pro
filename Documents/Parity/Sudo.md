# ZerOS sudo

`/bin/sudo` 以目标账户执行一条命令。默认目标为 root。非 root 调用者先匹配 `/etc/sudoers`，再按规则验证调用者本人的口令。执行成功时目标程序替换 sudo 进程，父 Shell 的身份不变。root 沿用系统原有的免验证路径。

## 常用操作

| 命令 | 行为 |
| --- | --- |
| `sudo -l` | 列出当前用户对默认目标 root 的授权 |
| `sudo -l /bin/id` | 只检查命令授权 |
| `sudo -n id` | 需要密码时直接失败，不读取输入 |
| `sudo -u guest id` | 以 guest 身份运行 id |
| `sudo -u '#1000' id` | 按已登记的 UID 查找目标用户 |
| `sudo -v` | 只校验当前授权和必要的口令，不缓存凭据 |
| `sudo -s` | 启动目标账户的 Shell，保留当前目录 |
| `sudo -i` | 进入目标账户家目录并启动其 Shell |

`-S` 允许通过标准输入读取一行密码。提示写到标准错误。默认要求标准输入为终端，读取期间关闭回显。身份变更仍要求内核认可控制终端，管道输入不能免除这个要求。输错最多重试两次。空行、输入中断和超过 128 字节的口令会结束认证。

## 授权范围

每行写一条规则，字段用空格或制表符分开。默认配置见 [sudoers](../../ZerOS-PRO/Resource/Etc/sudoers)。

```text
root ALL=(root) ALL
guest ALL=(root) /bin/id
```

第一列必须精确匹配调用者。目标可写具体用户名或 `ALL=(ALL)`。命令可写单个绝对路径或 `ALL`。路径规则允许该程序的所有参数。可在命令前用独立字段 `PASSWD:` 或 `NOPASSWD:` 标注认证要求，后者会免除口令验证。默认规则没有免密授权。重叠规则按最后一条匹配项处理。空行和以 # 开头的注释行会跳过。

此处只支持上述语法。不要依赖组、别名、否定规则、命令列表、通配符、参数约束或 include 来收窄授权。不支持的行可能被忽略，已有宽泛规则仍会生效。授权 Shell 或可启动其他程序的命令也会授权其后续操作。

## 执行环境和兼容范围

裸命令按固定路径 `/bin:/os:/kernel:/app` 依次查找。调用者的 PATH 不影响查找顺序。带斜杠的命令按输入路径比较。找到程序后仍按完整路径检查授权。目标环境使用同一固定 PATH，另设目标 HOME、USER、LOGNAME、SHELL 及调用者 SUDO_USER、SUDO_UID、SUDO_GID。可用且空间足够时补充 PWD、SUDO_COMMAND。`-H` 是默认行为。没有 `-E`、时间戳缓存、PAM 或 sudoedit。`-i` 和 `-s` 只接受无命令的交互形式，未模拟 Linux 登录配置文件加载。

参考 [sudo(8)](https://man7.org/linux/man-pages/man8/sudo.8.html) 和 [sudoers(5)](https://man7.org/linux/man-pages/man5/sudoers.5.html)。执行 `node Toolchain/sudo-native.test.mjs` 可运行原生 CPU 测试。该测试替换了账户、终端、口令验证和执行边界，客机控制终端和内核令牌仍需单独联调。
