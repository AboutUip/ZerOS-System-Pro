# 管道与同核派生证据（2026-11-17）

> 历史记录：保留当时的实验、布局与决策，不作为现行配置或执行指令。当前工具用法见 [Runbook](./Implementation/Runbook.md)。

## 结论

`ls | wc` 与 `pwd` 后目录 `ls` 的偶发挂起，根因不在 `pipeShut` 的计数：

- 管道事件日志（临时写入 `/temp/pipe.log`）显示 `seq|wc`、`cat|wc` 的
  writers 都能到 0 并唤醒读端；`ls|wc` 的 writers 停在 1 时，`ls` 子进程
  根本没跑到退出。
- 宿主可读环（`kSupervisor()+1966080`，已移除）显示：整机只有 3/6/7
  三颗核在跑。6 号核常驻 `/os/session`（comm `"sess"`），所有命令都通过
  `execSpawn` 的 sharing 路径切片这颗核。
- 管道第二段派生时，6 号核上第一段子任务还活着；`taskFind`/`taskCurrent`
  有时指回常驻的 `sess`（旧的 held 槽），于是 `capture` 抄错了人、新映像
  又被旧游标恢复回去。停点表现为 `Reason=1 (Yielded)`，`Op=core`,
  `Index≈1838`（session 的空转循环），新子任务标记 `Running` 却从未执行；
  外壳永远等它。

## 试过并回退的修法

1. `pipeShut`/`pipeCopy` 读端登记后再查一次 writers：不修 `ls|wc`。
2. `waitAny`（want=0）循环：修好 `seq|wc`，但 `file-attributes` 会挂。
3. 子任务退出时提前 `vfsForgetTask`：会关掉同核共享的 fd 表。
4. 反序 wait：`seq|wc` 也挂。
5. 只允许调用者自己的核切片 + 外壳对 `spawn == 11` 重试：四条管道
   全过，但 `pwd→ls` 仍会偶发挂，且重试与子任务争 NAS。
6. 抄完立刻把旧任务标 Ready、`schedWakeTask`、`wipeStatics` 共享时也清：
   都能改变表象，但没有消除 6 号核上的停点/恢复竞态，已全部回退。
7. `schedTick/schedSweep` 不再受 `found == 0` 限制：未改善，已回退。

## 留下的实际修改

- `dev.obr` 的 `devMove`：登记 `userReadWait`/`userWriteWait`/驱动等待后
  再查一次环状态，避免“登记前一刻另一端已经腾出/填入”造成丢唤醒。
- 其余调度/派生改动均已回到基线。

## 基线（ztrace，整根 build-guest，500ms/字符）

```
pwd                 exit 0   216 ms
cat /temp/test/c.c  exit 0  1904 ms
ls /temp/test       exit 0  3146 ms
```

场景语料 `Compiler/Debugger/Tools/ztrace-scenarios.mjs` 仍会记录
`pipe-wc`、`pwd-then-ls` 等偶发项。

## 每任务窗口/独立竞技场实验（2026-11-17 下午）

按同核共享的结论，试了两条隔离路线：

1. **`spawnFlat` 的 512KiB `windowTake` 路径**：把命令改成 `svc 46`，命令确实变快且
   管道恢复——`ls /temp/test` 约 **0.6–0.8 s**、64 KiB `wc -c` 约 **0.55 s**、
   `cat 64K | wc -c` 约 **0.79 s**、`ls | wc` 能回到提示符。但两条原因不能直接采用：
   - `Resource/Bin` 的命令是 `-pie -slot 0` 旧布局，512KiB 窗口装不下它们的
     `kSp/kStatic/kHeap`；只是写进了相邻窗口，表面能跑。
   - `spawnFlat` 子任务没有继承 0/1/2 描述符，重定向写出的文件是 0 字节。
2. **每核 +12 MiB 的旧布局竞技场**（`kArena(core)+0xC000000`，20 MiB）：
   内核分配器和 `taskSpawnWindow` 都能装上，但开机找不到提示符，
   session/display/sh 启动失败，已回退。
3. **只给外壳命令用的 +20 MiB 竞技场**（12 MiB，`arenaTag` 不占窗口位）：
   开机正常，但 `pwd` 之后第一条 `ls` 就挂住；这次连 4/5/6 号核都没有
   任何 `svc` 事件，说明子任务仍停在 capture/restore 的调度竞态里，
   不只是内存重叠。已回退。
4. **命令 + 共享库一起 `-flat` 重编**：
   - 只给命令 `-flat`、共享库仍旧布局：`.zdll` 数据仍会写到 512KiB 窗口外；
   - 命令把 `obr.sys.print/oct/path/line/io` 静态编进来：`obr::oct::copy`
     等出现“多个完全匹配”的重载冲突；
   - 命令、共享库、session/display/sh 全部 `-flat`：开机没有提示符，
     说明现有 app/session/display 的初始化还不能直接换成 flat 数据布局。
   三条都已回退。

结论：窗口路线的内核侧（`windowTake` 成对窗口、fd 继承、参数/环境复制）
已经跑通并量到收益，但**编译布局**是最后一道门：要么把整个用户态
（命令 + 共享库 + session/display/sh）迁到 `-flat` 并修启动，要么再腾一颗
用户核。只改内核分配器或只改命令一端都不够。

## 最终落地的隔离：会话退出 + 管道分段钉核（2026-11-17 晚）

- `/os/session` 拉起 display 和 sh 后**直接退出**。init 的 `wait(0)` 会收掉它，
  6 号核从 `/os/session` 的空转里释放出来，命令不再切片常驻会话。
- 管道分段不再叠核：第 1 段自动选核（6），第 2 段钉 4（pulse 驱动核），
  第 3 段钉 7（display）；0/1/2 描述符仍由 `vfsHand` 复制。
- 5 号核仍不可用，继续跳过；4/7 的驱动/显示在命令期间被 capture，命令结束恢复。

**实测**：

```
pwd                       130–150 ms
ls /temp/test             2.0–2.7 s      （此前 3.1–4.0 s）
64 KiB wc -c              7813 ms        （此前 16 638 ms）
cat 64K | wc -c           5270 ms, exit 1（此前 >120 s 挂死）
ls /temp/test | wc -l     1461 ms, exit 1（此前挂死）
seq 1 5 | grep 2 | wc -l  541 ms, exit 0
```

场景语料：**11/11 required 通过**，只剩 `pipe-wc` 一项已知（目录 `ls` 经管道
交给 `wc` 返回 1，但能回提示符）。证据：`<local-dev-root>/Debug/ztrace-scenarios-final3`。

剩余性能差距：窗口路线量到 `ls` 0.6–0.8 s、64 KiB `wc` 0.55 s，但需要全用户态
`-flat` 迁移；当前旧布局路径 64 KiB 仍要 7.8 s。`pipe-wc` 的退出码 1 仍需查
管道读写错误路径。

## 管道读端延后关闭（2026-11-17 收尾）

`ls` 的输出由 `obr.sys.print` 缓冲到退出前才 flush。原来 `runList` 在派生完两段后
立刻把父任务的读端也关掉；如果第二段先退出，读端计数先到 0，`ls` 的 flush
就吃到 EPIPE（`ls c.c | cat` 退出码 0/1 交替）。

修复：父任务先只关写端，保留读端直到**第一段（写端）被 wait 收掉**，再关
父任务自己的读端，最后等其余段。这样 `ls` flush 期间读端计数不会归零。

结果：

```
ls /temp/test/c.c | cat        0, 0   （连续两次）
ls /temp/test | wc -l          0, 0   （连续两次，1325 ms）
seq 1 5 | grep 2 | wc -l       0      （510 ms）
```

场景语料现在 **12/12 required 全过，0 known issue**：
`<local-dev-root>/Debug/ztrace-scenarios-12`。

## 全 flat 迁移诊断（2026-11-17 深夜）

再次验证三条组合：

1. **命令 + 共享库 + session/display/sh 全 `-flat`**：开机停在 term-up 后无提示符，
   说明 app/session/display 与 flat 共享库的静态段/堆布局还不能直接共存。
2. **命令 `-flat`、共享库和 app 保持旧布局**：可开机，`cat`/`seq` 正常，
   但 `ls /temp/test` 退出 1（913 ms），`ls ... 2> file` 直接挂住；
   单条命令重定向也失败，说明 flat 主程序 + 旧布局共享库的组合会让 ls 的
   print/数据路径出错。
3. **命令把 `obr.sys.print/oct/path/line/io` 静态编入**：编译器报
   `obr::oct::copy` “多个完全匹配”的重载冲突，不能直接静态链接。

结论：全 flat 迁移不只是加 `-flat` 编译开关，需要 ObrCompiler/加载器给出
**每个模块独立的 flat static/heap 基址**（或解决共享库静态链接的重载合并），
否则窗口路线拿不到 0.55 s 的 64 KiB 读。当前已回退到稳定配置。

**稳定配置复核**（ztrace）：

```
pwd                        143 ms
ls /temp/test              2103 ms, exit 0
ls /temp/test | wc -l      1387 ms, exit 0
seq 1 3 | wc -l            676 ms,  exit 0
seq 1 5 | grep 2 | wc -l   570 ms,  exit 0
```

场景语料仍为 12/12 required、0 known。
