# 当前命令与构建制品清单

> 机器可读：[CommandInventory.json](./CommandInventory.json)

默认计划含 231 个客机目标、3 个 ROM 目标、198 条命令和 232 个客根安装路径（含别名）。
目标与源码入口、安装模块声明及制备契约交叉核对。此清单描述构建计划；文件头、装载与依赖闭包由验收实际验证。

| 目标 | 角色 | ZBIN kind | 链接参数 | 输出 |
| --- | --- | --- | --- | --- |
| `app/gpucompute` | app | 1 (executable) | 默认 | `app/gpucompute` |
| `app/gpudraw` | app | 1 (executable) | 默认 | `app/gpudraw` |
| `app/ime` | app | 1 (executable) | 默认 | `app/ime` |
| `app/matrixrain` | app | 1 (executable) | 默认 | `app/matrixrain` |
| `app/netecho` | app | 1 (executable) | 默认 | `app/netecho` |
| `app/nic` | app | 1 (executable) | 默认 | `app/nic` |
| `app/pi` | app | 1 (executable) | 默认 | `app/pi` |
| `app/term` | app | 1 (executable) | 默认 | `app/term` |
| `app/vim` | app | 1 (executable) | 默认 | `app/vim` |
| `bin/admin` | command | 1 (executable) | 默认 | `bin/admin` |
| `bin/apply` | command | 1 (executable) | 默认 | `bin/apply` |
| `bin/ar` | command | 1 (executable) | 默认 | `bin/ar` |
| `bin/arg` | command | 1 (executable) | 默认 | `bin/arg` |
| `bin/arp` | command | 1 (executable) | 默认 | `bin/arp` |
| `bin/asa` | command | 1 (executable) | 默认 | `bin/asa` |
| `bin/at` | command | 1 (executable) | 默认 | `bin/at` |
| `bin/atq` | command | 1 (executable) | 默认 | `bin/atq` |
| `bin/awk` | command | 1 (executable) | 默认 | `bin/awk` |
| `bin/basename` | command | 1 (executable) | 默认 | `bin/basename` |
| `bin/batch` | command | 1 (executable) | 默认 | `bin/batch` |
| `bin/bc` | command | 1 (executable) | 默认 | `bin/bc` |
| `bin/c99` | command | 1 (executable) | 默认 | `bin/c99` |
| `bin/cal` | command | 1 (executable) | 默认 | `bin/cal` |
| `bin/cat` | command | 1 (executable) | 默认 | `bin/cat` |
| `bin/cflow` | command | 1 (executable) | 默认 | `bin/cflow` |
| `bin/chgrp` | command | 1 (executable) | 默认 | `bin/chgrp` |
| `bin/chmod` | command | 1 (executable) | 默认 | `bin/chmod` |
| `bin/chown` | command | 1 (executable) | 默认 | `bin/chown` |
| `bin/cksum` | command | 1 (executable) | 默认 | `bin/cksum` |
| `bin/cmp` | command | 1 (executable) | 默认 | `bin/cmp` |
| `bin/comm` | command | 1 (executable) | 默认 | `bin/comm` |
| `bin/compress` | command | 1 (executable) | 默认 | `bin/compress` |
| `bin/cp` | command | 1 (executable) | 默认 | `bin/cp` |
| `bin/crash` | command | 1 (executable) | 默认 | `bin/crash` |
| `bin/crontab` | command | 1 (executable) | 默认 | `bin/crontab` |
| `bin/csplit` | command | 1 (executable) | 默认 | `bin/csplit` |
| `bin/ctags` | command | 1 (executable) | 默认 | `bin/ctags` |
| `bin/curl` | command | 1 (executable) | 默认 | `bin/curl` |
| `bin/cut` | command | 1 (executable) | 默认 | `bin/cut` |
| `bin/cxref` | command | 1 (executable) | 默认 | `bin/cxref` |
| `bin/date` | command | 1 (executable) | 默认 | `bin/date` |
| `bin/dd` | command | 1 (executable) | 默认 | `bin/dd` |
| `bin/delta` | command | 1 (executable) | 默认 | `bin/delta` |
| `bin/df` | command | 1 (executable) | 默认 | `bin/df` |
| `bin/diff` | command | 1 (executable) | 默认 | `bin/diff` |
| `bin/dirname` | command | 1 (executable) | 默认 | `bin/dirname` |
| `bin/display` | command | 1 (executable) | 默认 | `bin/display` |
| `bin/drv` | command | 1 (executable) | 默认 | `bin/drv` |
| `bin/dtorreap` | command | 1 (executable) | 默认 | `bin/dtorreap` |
| `bin/dtorvictim` | command | 1 (executable) | 默认 | `bin/dtorvictim` |
| `bin/du` | command | 1 (executable) | 默认 | `bin/du` |
| `bin/echo` | command | 1 (executable) | 默认 | `bin/echo` |
| `bin/ed` | command | 1 (executable) | 默认 | `bin/ed` |
| `bin/env` | command | 1 (executable) | 默认 | `bin/env` |
| `bin/ex` | command | 1 (executable) | 默认 | `bin/ex` |
| `bin/expand` | command | 1 (executable) | 默认 | `bin/expand` |
| `bin/expr` | command | 1 (executable) | 默认 | `bin/expr` |
| `bin/false` | command | 1 (executable) | 默认 | `bin/false` |
| `bin/fdisk` | command | 1 (executable) | 默认 | `bin/fdisk` |
| `bin/file` | command | 1 (executable) | 默认 | `bin/file` |
| `bin/find` | command | 1 (executable) | 默认 | `bin/find` |
| `bin/fold` | command | 1 (executable) | 默认 | `bin/fold` |
| `bin/fort77` | command | 1 (executable) | 默认 | `bin/fort77` |
| `bin/free` | command | 1 (executable) | 默认 | `bin/free` |
| `bin/fuser` | command | 1 (executable) | 默认 | `bin/fuser` |
| `bin/gencat` | command | 1 (executable) | 默认 | `bin/gencat` |
| `bin/get` | command | 1 (executable) | 默认 | `bin/get` |
| `bin/getconf` | command | 1 (executable) | 默认 | `bin/getconf` |
| `bin/grep` | command | 1 (executable) | 默认 | `bin/grep` |
| `bin/groupadd` | command | 1 (executable) | 默认 | `bin/groupadd` |
| `bin/groupdel` | command | 1 (executable) | 默认 | `bin/groupdel` |
| `bin/groupmod` | command | 1 (executable) | 默认 | `bin/groupmod` |
| `bin/groups` | command | 1 (executable) | 默认 | `bin/groups` |
| `bin/head` | command | 1 (executable) | 默认 | `bin/head` |
| `bin/hostid` | command | 1 (executable) | 默认 | `bin/hostid` |
| `bin/iconv` | command | 1 (executable) | 默认 | `bin/iconv` |
| `bin/id` | command | 1 (executable) | 默认 | `bin/id` |
| `bin/infocmp` | command | 1 (executable) | 默认 | `bin/infocmp` |
| `bin/install` | command | 1 (executable) | 默认 | `bin/install` |
| `bin/ip` | command | 1 (executable) | 默认 | `bin/ip` |
| `bin/ipcrm` | command | 1 (executable) | 默认 | `bin/ipcrm` |
| `bin/ipcs` | command | 1 (executable) | 默认 | `bin/ipcs` |
| `bin/join` | command | 1 (executable) | 默认 | `bin/join` |
| `bin/kill` | command | 1 (executable) | 默认 | `bin/kill` |
| `bin/lex` | command | 1 (executable) | 默认 | `bin/lex` |
| `bin/link` | command | 1 (executable) | 默认 | `bin/link` |
| `bin/ln` | command | 1 (executable) | 默认 | `bin/ln` |
| `bin/locale` | command | 1 (executable) | 默认 | `bin/locale` |
| `bin/localedef` | command | 1 (executable) | 默认 | `bin/localedef` |
| `bin/logger` | command | 1 (executable) | 默认 | `bin/logger` |
| `bin/login` | command | 1 (executable) | 默认 | `bin/login` |
| `bin/logname` | command | 1 (executable) | 默认 | `bin/logname` |
| `bin/lp` | command | 1 (executable) | 默认 | `bin/lp` |
| `bin/ls` | command | 1 (executable) | 默认 | `bin/ls` |
| `bin/lsblk` | command | 1 (executable) | 默认 | `bin/lsblk` |
| `bin/lscpu` | command | 1 (executable) | 默认 | `bin/lscpu` |
| `bin/lsof` | command | 1 (executable) | 默认 | `bin/lsof` |
| `bin/m4` | command | 1 (executable) | 默认 | `bin/m4` |
| `bin/mailx` | command | 1 (executable) | 默认 | `bin/mailx` |
| `bin/make` | command | 1 (executable) | 默认 | `bin/make` |
| `bin/man` | command | 1 (executable) | 默认 | `bin/man` |
| `bin/mesg` | command | 1 (executable) | 默认 | `bin/mesg` |
| `bin/mkdir` | command | 1 (executable) | 默认 | `bin/mkdir` |
| `bin/mkfifo` | command | 1 (executable) | 默认 | `bin/mkfifo` |
| `bin/mktemp` | command | 1 (executable) | 默认 | `bin/mktemp` |
| `bin/more` | command | 1 (executable) | 默认 | `bin/more` |
| `bin/mount` | command | 1 (executable) | 默认 | `bin/mount` |
| `bin/mv` | command | 1 (executable) | 默认 | `bin/mv` |
| `bin/nc` | command | 1 (executable) | 默认 | `bin/nc` |
| `bin/ncat` | command | 1 (executable) | 默认 | `bin/ncat` |
| `bin/newgrp` | command | 1 (executable) | 默认 | `bin/newgrp` |
| `bin/nice` | command | 1 (executable) | 默认 | `bin/nice` |
| `bin/nl` | command | 1 (executable) | 默认 | `bin/nl` |
| `bin/nm` | command | 1 (executable) | 默认 | `bin/nm` |
| `bin/nohup` | command | 1 (executable) | 默认 | `bin/nohup` |
| `bin/od` | command | 1 (executable) | 默认 | `bin/od` |
| `bin/passwd` | command | 1 (executable) | 默认 | `bin/passwd` |
| `bin/paste` | command | 1 (executable) | 默认 | `bin/paste` |
| `bin/patch` | command | 1 (executable) | 默认 | `bin/patch` |
| `bin/pathchk` | command | 1 (executable) | 默认 | `bin/pathchk` |
| `bin/pax` | command | 1 (executable) | 默认 | `bin/pax` |
| `bin/ping` | command | 1 (executable) | 默认 | `bin/ping` |
| `bin/pr` | command | 1 (executable) | 默认 | `bin/pr` |
| `bin/printf` | command | 1 (executable) | 默认 | `bin/printf` |
| `bin/prs` | command | 1 (executable) | 默认 | `bin/prs` |
| `bin/ps` | command | 1 (executable) | 默认 | `bin/ps` |
| `bin/pwd` | command | 1 (executable) | 默认 | `bin/pwd` |
| `bin/qalter` | command | 1 (executable) | 默认 | `bin/qalter` |
| `bin/qdel` | command | 1 (executable) | 默认 | `bin/qdel` |
| `bin/qhold` | command | 1 (executable) | 默认 | `bin/qhold` |
| `bin/qmove` | command | 1 (executable) | 默认 | `bin/qmove` |
| `bin/qmsg` | command | 1 (executable) | 默认 | `bin/qmsg` |
| `bin/qrerun` | command | 1 (executable) | 默认 | `bin/qrerun` |
| `bin/qrls` | command | 1 (executable) | 默认 | `bin/qrls` |
| `bin/qselect` | command | 1 (executable) | 默认 | `bin/qselect` |
| `bin/qsig` | command | 1 (executable) | 默认 | `bin/qsig` |
| `bin/qstat` | command | 1 (executable) | 默认 | `bin/qstat` |
| `bin/qsub` | command | 1 (executable) | 默认 | `bin/qsub` |
| `bin/realpath` | command | 1 (executable) | 默认 | `bin/realpath` |
| `bin/renice` | command | 1 (executable) | 默认 | `bin/renice` |
| `bin/rm` | command | 1 (executable) | 默认 | `bin/rm` |
| `bin/rmdel` | command | 1 (executable) | 默认 | `bin/rmdel` |
| `bin/rmdir` | command | 1 (executable) | 默认 | `bin/rmdir` |
| `bin/sact` | command | 1 (executable) | 默认 | `bin/sact` |
| `bin/sccs` | command | 1 (executable) | 默认 | `bin/sccs` |
| `bin/sed` | command | 1 (executable) | 默认 | `bin/sed` |
| `bin/seq` | command | 1 (executable) | 默认 | `bin/seq` |
| `bin/service` | command | 1 (executable) | 默认 | `bin/service` |
| `bin/sh` | command | 1 (executable) | 默认 | `bin/sh` |
| `bin/sleep` | command | 1 (executable) | 默认 | `bin/sleep` |
| `bin/sort` | command | 1 (executable) | 默认 | `bin/sort` |
| `bin/split` | command | 1 (executable) | 默认 | `bin/split` |
| `bin/stat` | command | 1 (executable) | 默认 | `bin/stat` |
| `bin/strings` | command | 1 (executable) | 默认 | `bin/strings` |
| `bin/strip` | command | 1 (executable) | 默认 | `bin/strip` |
| `bin/stty` | command | 1 (executable) | 默认 | `bin/stty` |
| `bin/su` | command | 1 (executable) | 默认 | `bin/su` |
| `bin/sudo` | command | 1 (executable) | 默认 | `bin/sudo` |
| `bin/sync` | command | 1 (executable) | 默认 | `bin/sync` |
| `bin/syslog` | command | 1 (executable) | 默认 | `bin/syslog` |
| `bin/tabs` | command | 1 (executable) | 默认 | `bin/tabs` |
| `bin/tail` | command | 1 (executable) | 默认 | `bin/tail` |
| `bin/talk` | command | 1 (executable) | 默认 | `bin/talk` |
| `bin/tee` | command | 1 (executable) | 默认 | `bin/tee` |
| `bin/test` | command | 1 (executable) | 默认 | `bin/test` |
| `bin/tic` | command | 1 (executable) | 默认 | `bin/tic` |
| `bin/time` | command | 1 (executable) | 默认 | `bin/time` |
| `bin/toe` | command | 1 (executable) | 默认 | `bin/toe` |
| `bin/top` | command | 1 (executable) | 默认 | `bin/top` |
| `bin/touch` | command | 1 (executable) | 默认 | `bin/touch` |
| `bin/tput` | command | 1 (executable) | 默认 | `bin/tput` |
| `bin/tr` | command | 1 (executable) | 默认 | `bin/tr` |
| `bin/trapuser` | command | 1 (executable) | 默认 | `bin/trapuser` |
| `bin/tree` | command | 1 (executable) | 默认 | `bin/tree` |
| `bin/true` | command | 1 (executable) | 默认 | `bin/true` |
| `bin/tset` | command | 1 (executable) | 默认 | `bin/tset` |
| `bin/tsort` | command | 1 (executable) | 默认 | `bin/tsort` |
| `bin/tty` | command | 1 (executable) | 默认 | `bin/tty` |
| `bin/umask` | command | 1 (executable) | 默认 | `bin/umask` |
| `bin/umount` | command | 1 (executable) | 默认 | `bin/umount` |
| `bin/uname` | command | 1 (executable) | 默认 | `bin/uname` |
| `bin/uncompress` | command | 1 (executable) | 默认 | `bin/uncompress` |
| `bin/unexpand` | command | 1 (executable) | 默认 | `bin/unexpand` |
| `bin/unget` | command | 1 (executable) | 默认 | `bin/unget` |
| `bin/uniq` | command | 1 (executable) | 默认 | `bin/uniq` |
| `bin/unlink` | command | 1 (executable) | 默认 | `bin/unlink` |
| `bin/useradd` | command | 1 (executable) | 默认 | `bin/useradd` |
| `bin/userdel` | command | 1 (executable) | 默认 | `bin/userdel` |
| `bin/usermod` | command | 1 (executable) | 默认 | `bin/usermod` |
| `bin/uucp` | command | 1 (executable) | 默认 | `bin/uucp` |
| `bin/uudecode` | command | 1 (executable) | 默认 | `bin/uudecode` |
| `bin/uuencode` | command | 1 (executable) | 默认 | `bin/uuencode` |
| `bin/uustat` | command | 1 (executable) | 默认 | `bin/uustat` |
| `bin/uux` | command | 1 (executable) | 默认 | `bin/uux` |
| `bin/val` | command | 1 (executable) | 默认 | `bin/val` |
| `bin/vi` | command | 1 (executable) | 默认 | `bin/vi` |
| `bin/wc` | command | 1 (executable) | 默认 | `bin/wc` |
| `bin/wget` | command | 1 (executable) | 默认 | `bin/wget` |
| `bin/what` | command | 1 (executable) | 默认 | `bin/what` |
| `bin/which` | command | 1 (executable) | 默认 | `bin/which` |
| `bin/who` | command | 1 (executable) | 默认 | `bin/who` |
| `bin/whoami` | command | 1 (executable) | 默认 | `bin/whoami` |
| `bin/write` | command | 1 (executable) | 默认 | `bin/write` |
| `bin/xargs` | command | 1 (executable) | 默认 | `bin/xargs` |
| `bin/yacc` | command | 1 (executable) | 默认 | `bin/yacc` |
| `bin/yes` | command | 1 (executable) | 默认 | `bin/yes` |
| `bin/zcat` | command | 1 (executable) | 默认 | `bin/zcat` |
| `Bios` | firmware | 1 (executable) | 默认 | `Toolchain/Zap/Bios` |
| `drivers/inputdev` | driver | 3 (driver) | `-driver` | `drivers/inputdev.zo` |
| `drivers/kbd` | driver | 3 (driver) | `-driver` | `drivers/kbd.zo` |
| `drivers/mouse` | driver | 3 (driver) | `-driver` | `drivers/mouse.zo` |
| `drivers/nic-v1` | driver | 3 (driver) | `-driver` | `drivers/nic-v1.zo` |
| `kernel` | kernel | 1 (executable) | 默认 | `kernel/start` |
| `lib/curl` | shared-library | 2 (shared) | `-shared -module-name curl -module-version 0.0.0 -module-abi 1` | `lib/curl.zdll` |
| `lib/netlib` | shared-library | 2 (shared) | `-shared -module-name netlib -module-version 0.0.0 -module-abi 1` | `lib/netlib.zdll` |
| `lib/nic` | shared-library | 2 (shared) | `-shared -module-name nic -module-version 0.0.0 -module-abi 1` | `lib/nic.zdll` |
| `lib/obr.clipboard` | shared-library | 2 (shared) | `-shared -module-name obr.clipboard -module-version 0.0.0 -module-abi 1` | `lib/obr.clipboard.zdll` |
| `lib/obr.fs.path` | shared-library | 2 (shared) | `-shared -module-name obr.fs.path -module-version 0.0.0 -module-abi 1` | `lib/obr.fs.path.zdll` |
| `lib/obr.ime` | shared-library | 2 (shared) | `-shared -module-name obr.ime -module-version 0.0.0 -module-abi 1` | `lib/obr.ime.zdll` |
| `lib/obr.input` | shared-library | 2 (shared) | `-shared -module-name obr.input -module-version 0.0.0 -module-abi 1` | `lib/obr.input.zdll` |
| `lib/obr.input.layout` | shared-library | 2 (shared) | `-shared -module-name obr.input.layout -module-version 0.0.0 -module-abi 1` | `lib/obr.input.layout.zdll` |
| `lib/obr.keymap` | shared-library | 2 (shared) | `-shared -module-name obr.keymap -module-version 0.0.0 -module-abi 1` | `lib/obr.keymap.zdll` |
| `lib/obr.proc.exit` | shared-library | 2 (shared) | `-shared` | `lib/obr.proc.exit.zdll` |
| `lib/obr.sys.io` | shared-library | 2 (shared) | `-shared -module-name obr.sys.io -module-version 0.0.0 -module-abi 1` | `lib/obr.sys.io.zdll` |
| `lib/obr.sys.oct` | shared-library | 2 (shared) | `-shared -module-name obr.sys.oct -module-version 0.0.0 -module-abi 1` | `lib/obr.sys.oct.zdll` |
| `lib/obr.sys.print` | shared-library | 2 (shared) | `-shared -module-name obr.sys.print -module-version 0.0.0 -module-abi 1` | `lib/obr.sys.print.zdll` |
| `lib/obr.term.key` | shared-library | 2 (shared) | `-shared -module-name obr.term.key -module-version 0.0.0 -module-abi 1` | `lib/obr.term.key.zdll` |
| `lib/obr.text.line` | shared-library | 2 (shared) | `-shared -module-name obr.text.line -module-version 0.0.0 -module-abi 1` | `lib/obr.text.line.zdll` |
| `lib/time` | shared-library | 2 (shared) | `-shared -module-name time -module-version 0.0.0 -module-abi 1` | `lib/time.zdll` |
| `Load` | firmware | 1 (executable) | 默认 | `Toolchain/Zap/Load` |
| `Logo` | firmware | 1 (executable) | 默认 | `Toolchain/Zap/Logo` |
| `os/sh` | shell | 1 (executable) | 默认 | `os/sh` |
| `sh/check/0` | check-fixture | 1 (executable) | 默认 | `builtin-check`（仅暂存） |
| `sh/check/1` | check-fixture | 1 (executable) | 默认 | `edit-check`（仅暂存） |

命令选项是源码字面量，退出状态是 ZTrace 用例的预期值；未知选项及错误状态语义见 [命令接口](../Protocol/Software/CommandInterface.md)。
可单独运行的未知选项回归案例：`Toolchain/head-gnu.test.mjs#long-unknown`、`Toolchain/dirname-gnu.test.mjs#unknown-long`。
流式 I/O 检查覆盖 219 份 Bin 源，固定 4 KiB I/O 请求会拒绝生成；语义常数另记。

完整验收：

```sh
node Toolchain/gate.mjs
```
