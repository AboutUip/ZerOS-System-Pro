# E2 命令与构建制品清点归档

> 机器源：[CommandInventory.json](./CommandInventory.json)（schema `zeros.migration.command-inventory/1`）。

本归档取实际构建清单（`Toolchain/Build/Plan.mjs` 的 `guestTargets`）与 `ZerOS-PRO/Resource/Bin` 源树的并集，并纳入旧 176 项帮助样本快照 `HistoricalHelpSamples.json`。源文件数不是命令数：214 份 Bin 源（206 `.obr` + 8 `.mr`，另有 2 份非源文件）对应 198 条命令与 236 个构建 target。

## 摘要

| 项 | 数量 |
| --- | ---: |
| Bin source files | 214 |
|   .obr | 206 |
|   .mr | 8 |
| non-source files | 2 |
| build targets | 236 |
| commands | 198 |
| commands with corpus | 198 |
| commands with options | 193 |
| command option literals | 1399 |
| historical help samples | 176 |
|   matched current commands | 176 |
|   removed | 0 |
|   new since historical | 22 |
| source-only Bin files (headers etc) | 11 |
| build-only source files outside Bin | 173 |
| L02 scanned Bin sources | 214 |
| L02 direct 4096L I/O hits | 0 |

target 类型：app=6，command=198，driver=17，kernel=1，shared-library=8，shell=1，system-image=3，temporary-check-fixture=2。

## 构建制品（每个 target 的调用者/链接方式/选项/输出/状态/边界/正负例均在 JSON）

| ID | 类型 | 链接方式 | 选项数 | 输出 | 状态 | 正例 | 负例 |
| --- | --- | --- | ---: | --- | --- | --- | --- |
| `kernel` | kernel | kernel image: -slot 2 | 0 | `ZerOS-PRO/Hardware/Nas/Root/kernel/start` | build/load | build-gate + probe | load/build reject gate |
| `kernel/init` | system-image | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/kernel/init` | build/load | build-gate + probe | load/build reject gate |
| `os/session` | system-image | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/os/session` | build/load | build-gate + probe | load/build reject gate |
| `os/display` | system-image | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/os/display` | build/load | build-gate + probe | load/build reject gate |
| `app/gpucompute` | app | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/app/gpucompute` | build/load | build-gate + probe | load/build reject gate |
| `app/gpudraw` | app | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/app/gpudraw` | build/load | build-gate + probe | load/build reject gate |
| `app/matrixrain` | app | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/app/matrixrain` | build/load | build-gate + probe | load/build reject gate |
| `app/netecho` | app | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/app/netecho` | build/load | build-gate + probe | load/build reject gate |
| `app/nic` | app | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/app/nic` | build/load | build-gate + probe | load/build reject gate |
| `os/sh` | shell | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/os/sh` | build/load | build-gate + probe | load/build reject gate |
| `sh/check/0` | temporary-check-fixture | compile-only check fixture (no link/install) | 0 | `temporary:builtin-check` | build/load | build-gate + probe | load/build reject gate |
| `sh/check/1` | temporary-check-fixture | compile-only check fixture (no link/install) | 0 | `temporary:edit-check` | build/load | build-gate + probe | load/build reject gate |
| `app/vim` | app | relocatable program/driver: -pie -slot 0 | 12 | `ZerOS-PRO/Hardware/Nas/Root/app/vim` | build/load | build-gate + probe | load/build reject gate |
| `lib/obr.sys.print` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/obr.sys.print` | build/load | build-gate + probe | load/build reject gate |
| `lib/obr.sys.oct` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/obr.sys.oct` | build/load | build-gate + probe | load/build reject gate |
| `lib/obr.fs.path` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/obr.fs.path` | build/load | build-gate + probe | load/build reject gate |
| `lib/obr.text.line` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/obr.text.line` | build/load | build-gate + probe | load/build reject gate |
| `lib/obr.proc.exit` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/obr.proc.exit` | build/load | build-gate + probe | load/build reject gate |
| `lib/obr.sys.io` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/obr.sys.io` | build/load | build-gate + probe | load/build reject gate |
| `lib/nic` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/nic` | build/load | build-gate + probe | load/build reject gate |
| `lib/time` | shared-library | shared library: -shared -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/lib/time` | build/load | build-gate + probe | load/build reject gate |
| `drivers/nic-v1` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/nic-v1.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/flat-v1` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/flat-v1.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/flatloop` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/flatloop.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/handover` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/handover.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/holdover` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/holdover.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/inputdev` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback); emits <output>.drvmeta + /drivers/drivers.index | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/inputdev.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/kbd` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback); emits <output>.drvmeta + /drivers/drivers.index | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/kbd.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/mouse` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback); emits <output>.drvmeta + /drivers/drivers.index | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/mouse.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/gpu` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/gpu.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/gpuflat` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/gpuflat.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/flatwrite` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/flatwrite.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/plaina` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/plaina.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/plainb` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/plainb.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/plainc` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/plainc.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/bad` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/bad.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/depbad` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/depbad.zo` | build/load | build-gate + probe | load/build reject gate |
| `drivers/capbad` | driver | -zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback) | 0 | `ZerOS-PRO/Hardware/Nas/Root/drivers/capbad.zo` | build/load | build-gate + probe | load/build reject gate |
| `bin/admin` | command | relocatable program/driver: -pie -slot 0 | 15 | `ZerOS-PRO/Hardware/Nas/Root/bin/admin` | exit 0 | corpus: `admin -n -i/temp/test/c.c /temp/test/perf/s.cc` | `admin --definitely-invalid-option` -> nonzero |
| `bin/apply` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/apply` | exit 0 | corpus: `apply echo "q dd" > /temp/test/perf/excmds` | `apply --definitely-invalid-option` -> nonzero |
| `bin/ar` | command | relocatable program/driver: -pie -slot 0 | 12 | `ZerOS-PRO/Hardware/Nas/Root/bin/ar` | exit 0 | corpus: `ar -t /temp/test/lib.a` | `ar --definitely-invalid-option` -> nonzero |
| `bin/arg` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/arg` | exit 0 | corpus: `arg -n` | `arg --definitely-invalid-option` -> nonzero |
| `bin/arp` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/arp` | exit 2 | corpus: `arp not-an-ip` | `arp --definitely-invalid-option` -> nonzero |
| `bin/asa` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/asa` | exit 0 | corpus: `asa /temp/test/test.txt` | `asa --definitely-invalid-option` -> nonzero |
| `bin/at` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/at` | exit 0 | corpus: `at now < /temp/test/cz.txt` | `at --definitely-invalid-option` -> nonzero |
| `bin/atq` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/atq` | exit 0 | corpus: `atq` | `atq --definitely-invalid-option` -> nonzero |
| `bin/awk` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/awk` | exit 0 | corpus: `awk print /temp/test/test.txt` | `awk --definitely-invalid-option` -> nonzero |
| `bin/basename` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/basename` | exit 0 | corpus: `basename /temp/test/test.txt` | `basename --definitely-invalid-option` -> nonzero |
| `bin/batch` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/batch` | exit 0 | corpus: `batch < /temp/test/cz.txt` | `batch --definitely-invalid-option` -> nonzero |
| `bin/bc` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/bc` | exit 0 | corpus: `echo 1+1 | bc` | `bc --definitely-invalid-option` -> nonzero |
| `bin/c99` | command | relocatable program/driver: -pie -slot 0 | 13 | `ZerOS-PRO/Hardware/Nas/Root/bin/c99` | exit 127 | corpus: `c99 -o /temp/test/perf/x /temp/test/c.c` | `c99 --definitely-invalid-option` -> nonzero |
| `bin/cal` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/cal` | exit 0 | corpus: `cal 2020` | `cal --definitely-invalid-option` -> nonzero |
| `bin/cat` | command | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/bin/cat` | exit 0 | corpus: `cat /temp/test/test.txt` | `cat --definitely-invalid-option` -> nonzero |
| `bin/cflow` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/cflow` | exit 0 | corpus: `cflow /temp/test/c.c` | `cflow --definitely-invalid-option` -> nonzero |
| `bin/chgrp` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/chgrp` | exit 0 | corpus: `chgrp 0 /temp/test/test.txt` | `chgrp --definitely-invalid-option` -> nonzero |
| `bin/chmod` | command | relocatable program/driver: -pie -slot 0 | 10 | `ZerOS-PRO/Hardware/Nas/Root/bin/chmod` | exit 0 | corpus: `chmod 644 /temp/test/test.txt` | `chmod --definitely-invalid-option` -> nonzero |
| `bin/chown` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/chown` | exit 0 | corpus: `chown 0 /temp/test/test.txt` | `chown --definitely-invalid-option` -> nonzero |
| `bin/cksum` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/cksum` | exit 0 | corpus: `cksum /temp/test/test.txt` | `cksum --definitely-invalid-option` -> nonzero |
| `bin/cmp` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/cmp` | exit 0 | corpus: `cmp /temp/test/test.txt /temp/test/test.txt` | `cmp --definitely-invalid-option` -> nonzero |
| `bin/comm` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/comm` | exit 0 | corpus: `comm /temp/test/perf/a.txt /temp/test/perf/b.txt` | `comm --definitely-invalid-option` -> nonzero |
| `bin/compress` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/compress` | exit 0 | corpus: `compress /temp/test/cz.txt` | `compress --definitely-invalid-option` -> nonzero |
| `bin/cp` | command | relocatable program/driver: -pie -slot 0 | 13 | `ZerOS-PRO/Hardware/Nas/Root/bin/cp` | exit 0 | corpus: `cp /temp/test/test.txt /temp/test/perf/corpus-copy.txt` | `cp --definitely-invalid-option` -> nonzero |
| `bin/crash` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/crash` | exit 0 | corpus: `crash -h` | `crash --definitely-invalid-option` -> nonzero |
| `bin/crontab` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/crontab` | exit 1 | corpus: `crontab -l` | `crontab --definitely-invalid-option` -> nonzero |
| `bin/csplit` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/csplit` | exit 0 | corpus: `csplit /temp/test/test.txt 1` | `csplit --definitely-invalid-option` -> nonzero |
| `bin/ctags` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/ctags` | exit 0 | corpus: `ctags /temp/test/c.c` | `ctags --definitely-invalid-option` -> nonzero |
| `bin/cut` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/cut` | exit 0 | corpus: `cut -f 1 /temp/test/test.txt` | `cut --definitely-invalid-option` -> nonzero |
| `bin/cxref` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/cxref` | exit 0 | corpus: `cxref /temp/test/c.c` | `cxref --definitely-invalid-option` -> nonzero |
| `bin/date` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/date` | exit 0 | corpus: `date` | `date --definitely-invalid-option` -> nonzero |
| `bin/dd` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/dd` | exit 0 | corpus: `dd if=/temp/test/test.txt of=/temp/test/perf/corpus-dd.txt` | `dd --definitely-invalid-option` -> nonzero |
| `bin/delta` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/delta` | exit 0 | corpus: `delta /temp/test/perf/s.cc < /temp/test/cz.txt` | `delta --definitely-invalid-option` -> nonzero |
| `bin/df` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/df` | exit 0 | corpus: `df` | `df --definitely-invalid-option` -> nonzero |
| `bin/diff` | command | relocatable program/driver: -pie -slot 0 | 12 | `ZerOS-PRO/Hardware/Nas/Root/bin/diff` | exit 0 | corpus: `diff /temp/test/test.txt /temp/test/test.txt` | `diff --definitely-invalid-option` -> nonzero |
| `bin/dirname` | command | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/bin/dirname` | exit 0 | corpus: `dirname /temp/test/test.txt` | `dirname --definitely-invalid-option` -> nonzero |
| `bin/display` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/display` | exit 0 | corpus: `display --help` | `display --definitely-invalid-option` -> nonzero |
| `bin/drv` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/drv` | exit 0 | corpus: `drv list` | `drv --definitely-invalid-option` -> nonzero |
| `bin/dtorreap` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/dtorreap` | exit 0 | corpus: `dtorreap hold` | `dtorreap --definitely-invalid-option` -> nonzero |
| `bin/dtorvictim` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/dtorvictim` | exit 0 | corpus: `dtorvictim` | `dtorvictim --definitely-invalid-option` -> nonzero |
| `bin/du` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/du` | exit 0 | corpus: `du /temp/test/perf` | `du --definitely-invalid-option` -> nonzero |
| `bin/echo` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/echo` | exit 0 | corpus: `echo ok` | `echo --definitely-invalid-option` -> nonzero |
| `bin/ed` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/ed` | exit 0 | corpus: `echo q | ed /temp/test/test.txt` | `ed --definitely-invalid-option` -> nonzero |
| `bin/env` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/env` | exit 0 | corpus: `env` | `env --definitely-invalid-option` -> nonzero |
| `bin/ex` | command | relocatable program/driver: -pie -slot 0 | 12 | `ZerOS-PRO/Hardware/Nas/Root/bin/ex` | exit 0 | corpus: `ex /temp/test/test.txt < /temp/test/perf/excmds` | `ex --definitely-invalid-option` -> nonzero |
| `bin/expand` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/expand` | exit 0 | corpus: `expand /temp/test/test.txt` | `expand --definitely-invalid-option` -> nonzero |
| `bin/expr` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/expr` | exit 0 | corpus: `expr 1 + 2` | `expr --definitely-invalid-option` -> nonzero |
| `bin/false` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/false` | exit 1 | corpus: `false` | `false --definitely-invalid-option` -> nonzero |
| `bin/fdisk` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/fdisk` | exit 0 | corpus: `fdisk -l` | `fdisk --definitely-invalid-option` -> nonzero |
| `bin/file` | command | relocatable program/driver: -pie -slot 0 | 17 | `ZerOS-PRO/Hardware/Nas/Root/bin/file` | exit 0 | corpus: `file /temp/test/test.txt` | `file --definitely-invalid-option` -> nonzero |
| `bin/find` | command | relocatable program/driver: -pie -slot 0 | 31 | `ZerOS-PRO/Hardware/Nas/Root/bin/find` | exit 0 | corpus: `find /temp/test/perf -name a.txt` | `find --definitely-invalid-option` -> nonzero |
| `bin/flatwrite` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/flatwrite` | exit 0 | corpus: `/bin/flatwrite` | `flatwrite --definitely-invalid-option` -> nonzero |
| `bin/fold` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/fold` | exit 0 | corpus: `fold -w 8 /temp/test/test.txt` | `fold --definitely-invalid-option` -> nonzero |
| `bin/fort77` | command | relocatable program/driver: -pie -slot 0 | 10 | `ZerOS-PRO/Hardware/Nas/Root/bin/fort77` | exit 127 | corpus: `fort77 /temp/test/c.c` | `fort77 --definitely-invalid-option` -> nonzero |
| `bin/free` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/free` | exit 0 | corpus: `free -h` | `free --definitely-invalid-option` -> nonzero |
| `bin/fuser` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/fuser` | exit 0 | corpus: `fuser /temp/test/test.txt` | `fuser --definitely-invalid-option` -> nonzero |
| `bin/gencat` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/gencat` | exit 0 | corpus: `gencat /temp/test/msg.cat /temp/test/msg.src` | `gencat --definitely-invalid-option` -> nonzero |
| `bin/get` | command | relocatable program/driver: -pie -slot 0 | 10 | `ZerOS-PRO/Hardware/Nas/Root/bin/get` | exit 0 | corpus: `get -p /temp/test/perf/s.cc` | `get --definitely-invalid-option` -> nonzero |
| `bin/getconf` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/getconf` | exit 0 | corpus: `getconf PATH_MAX` | `getconf --definitely-invalid-option` -> nonzero |
| `bin/gpuflat` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/gpuflat` | exit 0 | corpus: `/bin/gpuflat` | `gpuflat --definitely-invalid-option` -> nonzero |
| `bin/grep` | command | relocatable program/driver: -pie -slot 0 | 18 | `ZerOS-PRO/Hardware/Nas/Root/bin/grep` | exit 0 | corpus: `grep Hello /temp/test/test.txt` | `grep --definitely-invalid-option` -> nonzero |
| `bin/groupadd` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/groupadd` | exit 0 | corpus: `groupadd --help` | `groupadd --definitely-invalid-option` -> nonzero |
| `bin/groupdel` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/groupdel` | exit 0 | corpus: `groupdel --help` | `groupdel --definitely-invalid-option` -> nonzero |
| `bin/groupmod` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/groupmod` | exit 0 | corpus: `groupmod --help` | `groupmod --definitely-invalid-option` -> nonzero |
| `bin/groups` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/groups` | exit 0 | corpus: `groups` | `groups --definitely-invalid-option` -> nonzero |
| `bin/head` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/head` | exit 0 | corpus: `head /temp/test/test.txt` | `head --definitely-invalid-option` -> nonzero |
| `bin/hostid` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/hostid` | exit 0 | corpus: `hostid` | `hostid --definitely-invalid-option` -> nonzero |
| `bin/hostsh` | command | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/bin/hostsh` | exit 1 | corpus: `hostsh` | `hostsh --definitely-invalid-option` -> nonzero |
| `bin/iconv` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/iconv` | exit 0 | corpus: `iconv -f UTF-8 -t UTF-8 /temp/test/test.txt` | `iconv --definitely-invalid-option` -> nonzero |
| `bin/id` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/id` | exit 0 | corpus: `id` | `id --definitely-invalid-option` -> nonzero |
| `bin/infocmp` | command | relocatable program/driver: -pie -slot 0 | 17 | `ZerOS-PRO/Hardware/Nas/Root/bin/infocmp` | exit 0 | corpus: `infocmp zeros` | `infocmp --definitely-invalid-option` -> nonzero |
| `bin/install` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/install` | exit 0 | corpus: `install /temp/test/test.txt /temp/test/perf/corpus-install.txt` | `install --definitely-invalid-option` -> nonzero |
| `bin/ip` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/ip` | exit 0 | corpus: `ip` | `ip --definitely-invalid-option` -> nonzero |
| `bin/ipcrm` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/ipcrm` | exit 1 | corpus: `ipcrm 1` | `ipcrm --definitely-invalid-option` -> nonzero |
| `bin/ipcs` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/ipcs` | exit 0 | corpus: `ipcs` | `ipcs --definitely-invalid-option` -> nonzero |
| `bin/join` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/join` | exit 0 | corpus: `join /temp/test/perf/a.txt /temp/test/perf/b.txt` | `join --definitely-invalid-option` -> nonzero |
| `bin/kill` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/kill` | exit 1 | corpus: `kill` | `kill --definitely-invalid-option` -> nonzero |
| `bin/lex` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/lex` | exit 1 | corpus: `lex -t < /temp/test/cz.txt` | `lex --definitely-invalid-option` -> nonzero |
| `bin/link` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/link` | exit 1 | corpus: `link /temp/test/test.txt /temp/test/perf/corpus-link.txt` | `link --definitely-invalid-option` -> nonzero |
| `bin/ln` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/ln` | exit 1 | corpus: `ln /temp/test/test.txt /temp/test/perf/corpus-ln.txt` | `ln --definitely-invalid-option` -> nonzero |
| `bin/locale` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/locale` | exit 0 | corpus: `locale` | `locale --definitely-invalid-option` -> nonzero |
| `bin/localedef` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/localedef` | exit 0 | corpus: `localedef -c C` | `localedef --definitely-invalid-option` -> nonzero |
| `bin/logger` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/logger` | exit 0 | corpus: `logger hi` | `logger --definitely-invalid-option` -> nonzero |
| `bin/login` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/login` | exit 1 | corpus: `login nosuchuser` | `login --definitely-invalid-option` -> nonzero |
| `bin/logname` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/logname` | exit 1 | corpus: `logname` | `logname --definitely-invalid-option` -> nonzero |
| `bin/lp` | command | relocatable program/driver: -pie -slot 0 | 13 | `ZerOS-PRO/Hardware/Nas/Root/bin/lp` | exit 0 | corpus: `lp /temp/test/test.txt` | `lp --definitely-invalid-option` -> nonzero |
| `bin/ls` | command | relocatable program/driver: -pie -slot 0 | 12 | `ZerOS-PRO/Hardware/Nas/Root/bin/ls` | exit 0 | corpus: `ls /temp/test/perf` | `ls --definitely-invalid-option` -> nonzero |
| `bin/lsblk` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/lsblk` | exit 0 | corpus: `lsblk -h` | `lsblk --definitely-invalid-option` -> nonzero |
| `bin/lscpu` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/lscpu` | exit 0 | corpus: `lscpu -h` | `lscpu --definitely-invalid-option` -> nonzero |
| `bin/lsof` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/lsof` | exit 0 | corpus: `lsof -h` | `lsof --definitely-invalid-option` -> nonzero |
| `bin/m4` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/m4` | exit 0 | corpus: `echo hello | m4` | `m4 --definitely-invalid-option` -> nonzero |
| `bin/mailx` | command | relocatable program/driver: -pie -slot 0 | 13 | `ZerOS-PRO/Hardware/Nas/Root/bin/mailx` | exit 0 | corpus: `mailx -s hi root < /temp/test/cz.txt` | `mailx --definitely-invalid-option` -> nonzero |
| `bin/make` | command | relocatable program/driver: -pie -slot 0 | 16 | `ZerOS-PRO/Hardware/Nas/Root/bin/make` | exit 2 | corpus: `make -f /temp/test/test.txt` | `make --definitely-invalid-option` -> nonzero |
| `bin/man` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/man` | exit 0 | corpus: `man ls` | `man --definitely-invalid-option` -> nonzero |
| `bin/mesg` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/mesg` | exit 0 | corpus: `mesg` | `mesg --definitely-invalid-option` -> nonzero |
| `bin/mkdir` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/mkdir` | exit 0 | corpus: `mkdir -p /temp/test/perf/corpus-dir` | `mkdir --definitely-invalid-option` -> nonzero |
| `bin/mkfifo` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/mkfifo` | exit 1 | corpus: `mkfifo /temp/test/perf/corpus-fifo` | `mkfifo --definitely-invalid-option` -> nonzero |
| `bin/mktemp` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/mktemp` | exit 0 | corpus: `mktemp /temp/test/perf/tmp.XXXXXX` | `mktemp --definitely-invalid-option` -> nonzero |
| `bin/more` | command | relocatable program/driver: -pie -slot 0 | 10 | `ZerOS-PRO/Hardware/Nas/Root/bin/more` | exit 0 | corpus: `more -e /temp/test/test.txt` | `more --definitely-invalid-option` -> nonzero |
| `bin/mount` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/mount` | exit 0 | corpus: `mount -h` | `mount --definitely-invalid-option` -> nonzero |
| `bin/mv` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/mv` | exit 0 | corpus: `mv /temp/test/perf/corpus-copy.txt /temp/test/perf/corpus-copy2.txt` | `mv --definitely-invalid-option` -> nonzero |
| `bin/ncat` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/ncat` | exit 0 | corpus: `ncat /temp/test/test.txt` | `ncat --definitely-invalid-option` -> nonzero |
| `bin/newgrp` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/newgrp` | exit 1 | corpus: `newgrp bin` | `newgrp --definitely-invalid-option` -> nonzero |
| `bin/nice` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/nice` | exit 0 | corpus: `nice true` | `nice --definitely-invalid-option` -> nonzero |
| `bin/nl` | command | relocatable program/driver: -pie -slot 0 | 23 | `ZerOS-PRO/Hardware/Nas/Root/bin/nl` | exit 0 | corpus: `nl /temp/test/test.txt` | `nl --definitely-invalid-option` -> nonzero |
| `bin/nm` | command | relocatable program/driver: -pie -slot 0 | 15 | `ZerOS-PRO/Hardware/Nas/Root/bin/nm` | exit 0 | corpus: `nm /bin/echo` | `nm --definitely-invalid-option` -> nonzero |
| `bin/nohup` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/nohup` | exit 0 | corpus: `nohup true` | `nohup --definitely-invalid-option` -> nonzero |
| `bin/od` | command | relocatable program/driver: -pie -slot 0 | 14 | `ZerOS-PRO/Hardware/Nas/Root/bin/od` | exit 0 | corpus: `od /temp/test/test.txt` | `od --definitely-invalid-option` -> nonzero |
| `bin/passwd` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/passwd` | exit 0 | corpus: `passwd --help` | `passwd --definitely-invalid-option` -> nonzero |
| `bin/paste` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/paste` | exit 0 | corpus: `paste /temp/test/perf/a.txt /temp/test/perf/b.txt` | `paste --definitely-invalid-option` -> nonzero |
| `bin/patch` | command | relocatable program/driver: -pie -slot 0 | 16 | `ZerOS-PRO/Hardware/Nas/Root/bin/patch` | exit 0 | corpus: `patch -i /temp/test/fix.diff -o /temp/test/patched.txt` | `patch --definitely-invalid-option` -> nonzero |
| `bin/pathchk` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/pathchk` | exit 0 | corpus: `pathchk /temp/test/test.txt` | `pathchk --definitely-invalid-option` -> nonzero |
| `bin/pax` | command | relocatable program/driver: -pie -slot 0 | 15 | `ZerOS-PRO/Hardware/Nas/Root/bin/pax` | exit 0 | corpus: `pax -w -f /temp/test/pack.tar /temp/test/test.txt` | `pax --definitely-invalid-option` -> nonzero |
| `bin/ping` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/ping` | exit 2 | corpus: `ping not-an-ip` | `ping --definitely-invalid-option` -> nonzero |
| `bin/pr` | command | relocatable program/driver: -pie -slot 0 | 20 | `ZerOS-PRO/Hardware/Nas/Root/bin/pr` | exit 0 | corpus: `pr -t /temp/test/test.txt` | `pr --definitely-invalid-option` -> nonzero |
| `bin/printf` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/printf` | exit 0 | corpus: `printf hi` | `printf --definitely-invalid-option` -> nonzero |
| `bin/prs` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/prs` | exit 0 | corpus: `prs /temp/test/perf/s.cc` | `prs --definitely-invalid-option` -> nonzero |
| `bin/ps` | command | relocatable program/driver: -pie -slot 0 | 18 | `ZerOS-PRO/Hardware/Nas/Root/bin/ps` | exit 0 | corpus: `ps` | `ps --definitely-invalid-option` -> nonzero |
| `bin/pwd` | command | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/bin/pwd` | exit 0 | corpus: `pwd` | `pwd --definitely-invalid-option` -> nonzero |
| `bin/qalter` | command | relocatable program/driver: -pie -slot 0 | 21 | `ZerOS-PRO/Hardware/Nas/Root/bin/qalter` | exit 1 | corpus: `qalter` | `qalter --definitely-invalid-option` -> nonzero |
| `bin/qdel` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/qdel` | exit 1 | corpus: `qdel 0` | `qdel --definitely-invalid-option` -> nonzero |
| `bin/qhold` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/qhold` | exit 1 | corpus: `qhold 0` | `qhold --definitely-invalid-option` -> nonzero |
| `bin/qmove` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/qmove` | exit 1 | corpus: `qmove dest 0` | `qmove --definitely-invalid-option` -> nonzero |
| `bin/qmsg` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/qmsg` | exit 1 | corpus: `qmsg hi 0` | `qmsg --definitely-invalid-option` -> nonzero |
| `bin/qrerun` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/qrerun` | exit 1 | corpus: `qrerun 0` | `qrerun --definitely-invalid-option` -> nonzero |
| `bin/qrls` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/qrls` | exit 1 | corpus: `qrls 0` | `qrls --definitely-invalid-option` -> nonzero |
| `bin/qselect` | command | relocatable program/driver: -pie -slot 0 | 14 | `ZerOS-PRO/Hardware/Nas/Root/bin/qselect` | exit 0 | corpus: `qselect` | `qselect --definitely-invalid-option` -> nonzero |
| `bin/qsig` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/qsig` | exit 1 | corpus: `qsig 0` | `qsig --definitely-invalid-option` -> nonzero |
| `bin/qstat` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/qstat` | exit 0 | corpus: `qstat` | `qstat --definitely-invalid-option` -> nonzero |
| `bin/qsub` | command | relocatable program/driver: -pie -slot 0 | 25 | `ZerOS-PRO/Hardware/Nas/Root/bin/qsub` | exit 0 | corpus: `qsub /temp/test/cz.txt` | `qsub --definitely-invalid-option` -> nonzero |
| `bin/realpath` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/realpath` | exit 0 | corpus: `realpath /temp/test/test.txt` | `realpath --definitely-invalid-option` -> nonzero |
| `bin/renice` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/renice` | exit 1 | corpus: `renice 5 1` | `renice --definitely-invalid-option` -> nonzero |
| `bin/rm` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/rm` | exit 0 | corpus: `rm /temp/test/perf/corpus-copy2.txt` | `rm --definitely-invalid-option` -> nonzero |
| `bin/rmdel` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/rmdel` | exit 0 | corpus: `rmdel -r 1.2 /temp/test/perf/s.cc` | `rmdel --definitely-invalid-option` -> nonzero |
| `bin/rmdir` | command | relocatable program/driver: -pie -slot 0 | 0 | `ZerOS-PRO/Hardware/Nas/Root/bin/rmdir` | exit 0 | corpus: `rmdir /temp/test/perf/corpus-dir` | `rmdir --definitely-invalid-option` -> nonzero |
| `bin/sact` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/sact` | exit 0 | corpus: `sact /temp/test/perf/s.cc` | `sact --definitely-invalid-option` -> nonzero |
| `bin/sccs` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/sccs` | exit 0 | corpus: `sccs -p /temp/test/perf get -p cc` | `sccs --definitely-invalid-option` -> nonzero |
| `bin/sed` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/sed` | exit 0 | corpus: `sed -n p /temp/test/test.txt` | `sed --definitely-invalid-option` -> nonzero |
| `bin/seq` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/seq` | exit 0 | corpus: `seq 1 3` | `seq --definitely-invalid-option` -> nonzero |
| `bin/service` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/service` | exit 0 | corpus: `service --help` | `service --definitely-invalid-option` -> nonzero |
| `bin/sh` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/sh` | exit 0 | corpus: `sh -c true` | `sh --definitely-invalid-option` -> nonzero |
| `bin/sleep` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/sleep` | exit 0 | corpus: `sleep 0.1` | `sleep --definitely-invalid-option` -> nonzero |
| `bin/sort` | command | relocatable program/driver: -pie -slot 0 | 27 | `ZerOS-PRO/Hardware/Nas/Root/bin/sort` | exit 0 | corpus: `sort /temp/test/perf/a.txt` | `sort --definitely-invalid-option` -> nonzero |
| `bin/split` | command | relocatable program/driver: -pie -slot 0 | 13 | `ZerOS-PRO/Hardware/Nas/Root/bin/split` | exit 0 | corpus: `split -l 1 /temp/test/test.txt /temp/test/sp` | `split --definitely-invalid-option` -> nonzero |
| `bin/stat` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/stat` | exit 0 | corpus: `stat -h` | `stat --definitely-invalid-option` -> nonzero |
| `bin/strings` | command | relocatable program/driver: -pie -slot 0 | 12 | `ZerOS-PRO/Hardware/Nas/Root/bin/strings` | exit 0 | corpus: `strings /temp/test/test.txt` | `strings --definitely-invalid-option` -> nonzero |
| `bin/strip` | command | relocatable program/driver: -pie -slot 0 | 10 | `ZerOS-PRO/Hardware/Nas/Root/bin/strip` | exit 0 | corpus: `strip /bin/echo` | `strip --definitely-invalid-option` -> nonzero |
| `bin/stty` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/stty` | exit 0 | corpus: `stty -a` | `stty --definitely-invalid-option` -> nonzero |
| `bin/su` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/su` | exit 0 | corpus: `su --help` | `su --definitely-invalid-option` -> nonzero |
| `bin/sudo` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/sudo` | exit 0 | corpus: `sudo --help` | `sudo --definitely-invalid-option` -> nonzero |
| `bin/sync` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/sync` | exit 0 | corpus: `sync` | `sync --definitely-invalid-option` -> nonzero |
| `bin/syslog` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/syslog` | exit 0 | corpus: `syslog` | `syslog --definitely-invalid-option` -> nonzero |
| `bin/tabs` | command | relocatable program/driver: -pie -slot 0 | 12 | `ZerOS-PRO/Hardware/Nas/Root/bin/tabs` | exit 0 | corpus: `tabs` | `tabs --definitely-invalid-option` -> nonzero |
| `bin/tail` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/tail` | exit 0 | corpus: `tail /temp/test/test.txt` | `tail --definitely-invalid-option` -> nonzero |
| `bin/talk` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/talk` | exit 1 | corpus: `talk root` | `talk --definitely-invalid-option` -> nonzero |
| `bin/tee` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/tee` | exit 0 | corpus: `echo hi | tee /temp/test/perf/corpus-tee.txt` | `tee --definitely-invalid-option` -> nonzero |
| `bin/test` | command | relocatable program/driver: -pie -slot 0 | 31 | `ZerOS-PRO/Hardware/Nas/Root/bin/test` | exit 0 | corpus: `test -f /temp/test/test.txt` | `test --definitely-invalid-option` -> nonzero |
| `bin/tic` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/tic` | exit 1 | corpus: `tic < /temp/test/cz.txt` | `tic --definitely-invalid-option` -> nonzero |
| `bin/time` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/time` | exit 0 | corpus: `time true` | `time --definitely-invalid-option` -> nonzero |
| `bin/toe` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/toe` | exit 0 | corpus: `toe` | `toe --definitely-invalid-option` -> nonzero |
| `bin/top` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/top` | exit 0 | corpus: `top --once` | `top --definitely-invalid-option` -> nonzero |
| `bin/touch` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/touch` | exit 0 | corpus: `touch /temp/test/perf/corpus-touch.txt` | `touch --definitely-invalid-option` -> nonzero |
| `bin/tput` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/tput` | exit 0 | corpus: `tput cols` | `tput --definitely-invalid-option` -> nonzero |
| `bin/tr` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/tr` | exit 0 | corpus: `echo abc | tr a b` | `tr --definitely-invalid-option` -> nonzero |
| `bin/trapuser` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/trapuser` | exit 0 | corpus: `trapuser -h` | `trapuser --definitely-invalid-option` -> nonzero |
| `bin/tree` | command | relocatable program/driver: -pie -slot 0 | 16 | `ZerOS-PRO/Hardware/Nas/Root/bin/tree` | exit 0 | corpus: `tree -L 1 /temp/test/perf` | `tree --definitely-invalid-option` -> nonzero |
| `bin/true` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/true` | exit 0 | corpus: `true` | `true --definitely-invalid-option` -> nonzero |
| `bin/tset` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/tset` | exit 0 | corpus: `tset zeros` | `tset --definitely-invalid-option` -> nonzero |
| `bin/tsort` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/tsort` | exit 0 | corpus: `tsort /temp/test/ts.txt` | `tsort --definitely-invalid-option` -> nonzero |
| `bin/tty` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/tty` | exit 0 | corpus: `tty` | `tty --definitely-invalid-option` -> nonzero |
| `bin/umask` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/umask` | exit 0 | corpus: `umask` | `umask --definitely-invalid-option` -> nonzero |
| `bin/umount` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/umount` | exit 1 | corpus: `umount __no_such__` | `umount --definitely-invalid-option` -> nonzero |
| `bin/uname` | command | relocatable program/driver: -pie -slot 0 | 14 | `ZerOS-PRO/Hardware/Nas/Root/bin/uname` | exit 0 | corpus: `uname` | `uname --definitely-invalid-option` -> nonzero |
| `bin/uncompress` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/uncompress` | exit 0 | corpus: `uncompress /temp/test/uz.Z` | `uncompress --definitely-invalid-option` -> nonzero |
| `bin/unexpand` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/unexpand` | exit 0 | corpus: `unexpand /temp/test/test.txt` | `unexpand --definitely-invalid-option` -> nonzero |
| `bin/unget` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/unget` | exit 1 | corpus: `unget /temp/test/perf/s.cc` | `unget --definitely-invalid-option` -> nonzero |
| `bin/uniq` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/uniq` | exit 0 | corpus: `uniq /temp/test/perf/a.txt` | `uniq --definitely-invalid-option` -> nonzero |
| `bin/unlink` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/unlink` | exit 0 | corpus: `unlink /temp/test/gone.txt` | `unlink --definitely-invalid-option` -> nonzero |
| `bin/useradd` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/useradd` | exit 0 | corpus: `useradd --help` | `useradd --definitely-invalid-option` -> nonzero |
| `bin/userdel` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/userdel` | exit 0 | corpus: `userdel --help` | `userdel --definitely-invalid-option` -> nonzero |
| `bin/usermod` | command | relocatable program/driver: -pie -slot 0 | 11 | `ZerOS-PRO/Hardware/Nas/Root/bin/usermod` | exit 0 | corpus: `usermod --help` | `usermod --definitely-invalid-option` -> nonzero |
| `bin/uucp` | command | relocatable program/driver: -pie -slot 0 | 15 | `ZerOS-PRO/Hardware/Nas/Root/bin/uucp` | exit 0 | corpus: `uucp /temp/test/cz.txt /temp/test/perf/ud2.txt` | `uucp --definitely-invalid-option` -> nonzero |
| `bin/uudecode` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/uudecode` | exit 0 | corpus: `uudecode /temp/test/sample.uu` | `uudecode --definitely-invalid-option` -> nonzero |
| `bin/uuencode` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/uuencode` | exit 0 | corpus: `uuencode /temp/test/test.txt /temp/test/test.out` | `uuencode --definitely-invalid-option` -> nonzero |
| `bin/uustat` | command | relocatable program/driver: -pie -slot 0 | 15 | `ZerOS-PRO/Hardware/Nas/Root/bin/uustat` | exit 0 | corpus: `uustat` | `uustat --definitely-invalid-option` -> nonzero |
| `bin/uux` | command | relocatable program/driver: -pie -slot 0 | 14 | `ZerOS-PRO/Hardware/Nas/Root/bin/uux` | exit 0 | corpus: `uux true` | `uux --definitely-invalid-option` -> nonzero |
| `bin/val` | command | relocatable program/driver: -pie -slot 0 | 6 | `ZerOS-PRO/Hardware/Nas/Root/bin/val` | exit 0 | corpus: `val /temp/test/perf/s.cc` | `val --definitely-invalid-option` -> nonzero |
| `bin/vi` | command | relocatable program/driver: -pie -slot 0 | 7 | `ZerOS-PRO/Hardware/Nas/Root/bin/vi` | exit 0 | corpus: `vi --help` | `vi --definitely-invalid-option` -> nonzero |
| `bin/wc` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/wc` | exit 0 | corpus: `wc /temp/test/test.txt` | `wc --definitely-invalid-option` -> nonzero |
| `bin/what` | command | relocatable program/driver: -pie -slot 0 | 3 | `ZerOS-PRO/Hardware/Nas/Root/bin/what` | exit 0 | corpus: `what /temp/test/what.txt` | `what --definitely-invalid-option` -> nonzero |
| `bin/which` | command | relocatable program/driver: -pie -slot 0 | 4 | `ZerOS-PRO/Hardware/Nas/Root/bin/which` | exit 0 | corpus: `which ls` | `which --definitely-invalid-option` -> nonzero |
| `bin/who` | command | relocatable program/driver: -pie -slot 0 | 8 | `ZerOS-PRO/Hardware/Nas/Root/bin/who` | exit 0 | corpus: `who` | `who --definitely-invalid-option` -> nonzero |
| `bin/whoami` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/whoami` | exit 0 | corpus: `whoami` | `whoami --definitely-invalid-option` -> nonzero |
| `bin/write` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/write` | exit 0 | corpus: `echo hi | write root` | `write --definitely-invalid-option` -> nonzero |
| `bin/xargs` | command | relocatable program/driver: -pie -slot 0 | 10 | `ZerOS-PRO/Hardware/Nas/Root/bin/xargs` | exit 0 | corpus: `xargs echo < /temp/test/test.txt` | `xargs --definitely-invalid-option` -> nonzero |
| `bin/yacc` | command | relocatable program/driver: -pie -slot 0 | 9 | `ZerOS-PRO/Hardware/Nas/Root/bin/yacc` | exit 1 | corpus: `yacc /temp/test/test.txt` | `yacc --definitely-invalid-option` -> nonzero |
| `bin/yes` | command | relocatable program/driver: -pie -slot 0 | 2 | `ZerOS-PRO/Hardware/Nas/Root/bin/yes` | exit 1 | corpus: `yes --help` | `yes --definitely-invalid-option` -> nonzero |
| `bin/zcat` | command | relocatable program/driver: -pie -slot 0 | 5 | `ZerOS-PRO/Hardware/Nas/Root/bin/zcat` | exit 0 | corpus: `zcat /temp/test/zz.Z` | `zcat --definitely-invalid-option` -> nonzero |

## 历史帮助样本与 L02 块长

- 旧 176 项帮助样本全部仍为当前命令；新增 22 条：`crash`, `display`, `fdisk`, `free`, `groupadd`, `groupdel`, `groupmod`, `hostsh`, `lsblk`, `lscpu`, `lsof`, `mount`, `passwd`, `service`, `stat`, `su`, `syslog`, `trapuser`, `umount`, `useradd`, `userdel`, `usermod`。
- L02 扫描全部 214 份 Bin 源：使用 `obr::proc::ioOctets()` 的源 54 个，直接 I/O 固定 `4096L` 命中 0；语义 4096 出现 93 个文件（uudecode/uuencode/lex/tee 事实），dd 记录块长保留为命令选项边界。
- 源树并集：仅存在于源树未直接进入 target sources 的 Bin 文件 11 个（.mr 头等）；仅存在于构建目标、不在 Bin 源树的源文件 173 个（kernel/app/system/lib/driver）。

## 复现

```sh
node Toolchain/command-inventory.mjs --write
node Toolchain/command-inventory.mjs --check
node Toolchain/command-inventory.test.mjs
```

