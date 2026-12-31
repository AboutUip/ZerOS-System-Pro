# 使用 ZerOS 终端和 Vim

交互壳由登录程序启动，映像为 `/os/sh`。`/bin/sh` 将当前进程及其参数、环境与标准流交给同一份壳。`vim` 和 `/app/vim` 使用同一次编译的编辑器；`vi` 仍是独立的轻量程序。

[实机截图、兼容范围和验收记录](./Terminal/Acceptance.md)

## 设置终端

首次运行使用黑底浅白字和单行提示符。`#` 由有效用户身份决定，普通用户显示 `$`。登录时依次读取已有环境、`/etc/environment`、`/etc/terminal.conf`、`$HOME/.environment`，然后执行 `/etc/profile`、`$HOME/.profile`、`/etc/shrc`、`$HOME/.shrc`。系统配置只在缺文件时安装。

在交互命令行输入 `SH_THEME=zeros` 切换到原来的彩色双行风格，`SH_THEME=minimal` 只显示身份符号，`SH_THEME=classic` 恢复默认。显式设置的 `PS1` 优先，`unset PS1` 恢复主题提示符。F12 仍能切换已配置的控制台，终端不为快捷键提示预留行。

在 `~/.shrc` 中可以这样配置：

```sh
SH_THEME=classic
PS1='\u@\h \w\$ '
PS2='> '
HISTSIZE=10000
HISTFILE=~/.sh_history
alias ll='ls -la'
TERM_FOREGROUND=e5e5e5
TERM_BACKGROUND=000000
TERM_CURSOR=ffffff
TERM_CURSOR_SHAPE=block
TERM_CURSOR_BLINK=500
```

颜色为六位十六进制，不带 `#`。光标形状可选 `block`、`underline`、`bar`；字形内部使用下划线以免覆盖文字。系统配色也可以放在 `/etc/terminal.conf`，每行一个 `NAME=value`。`export` 作用于子进程，持久化设置请写入配置文件。若先前版本将变量写入 `.environment`，新版本仍会读取它。

Shell 和 Vim 默认共用闪烁光标，亮、暗各 500 毫秒。输入或移动光标后立即恢复亮相位。直接执行 `TERM_CURSOR_BLINK=off` 保持常亮，`TERM_CURSOR_BLINK=on` 恢复默认。也可指定每次切换的间隔，例如 `TERM_CURSOR_BLINK=750` 表示亮 750 毫秒、暗 750 毫秒。有效范围是 100 到 5000 毫秒；`0`、`no`、`false` 与 `off` 等效。设置随当前终端生效。应用主动隐藏光标或查看回滚时暂停闪烁。

提示符支持 `\u` 用户、`\h` 主机、`\w` 路径、`\W` 末级目录、`\$` 身份符、`\!` 历史序号、`\?` 上次状态、`\n` 换行、`\t` 时分秒、`\d` 日期和 `\e[...m` 颜色；`\[` 与 `\]` 标注不占列的颜色序列。时间采用系统默认 Asia/Shanghai（其他 TZ 当前按 UTC）。示例：

```sh
PS1='\[\e[32m\]\u@\h\[\e[0m\] \W \$ '
```

## 编辑命令

- `Tab` 补唯一匹配或共同前缀；连续第二次 `Tab` 按列显示排序、去重后的候选。长列表先确认，空格继续一屏，回车继续一行，`q` 退出。`cd` 只补目录。单引号、双引号及转义空格都可以参与路径补全。`$HO`、`${HO` 可以补变量名，`$HOME/` 后继续补路径。命令名列表在当前编辑行内缓存；提交或取消后，下一行重新读取 `PATH`、函数和别名。
- `Ctrl+A/E` 首尾，`Ctrl+B/F` 左右，`Alt+B/F` 前后移动单词，`Ctrl+W/U/K` 剪切，`Ctrl+Y` 粘回。`Ctrl+P/N` 上下历史，`Ctrl+R` 反向搜索并继续向前匹配，`Ctrl+G` 或 Esc 取消。`Ctrl+L` 清屏重画。
- `set -o vi` 打开 vi 式行编辑。Esc 后用 `h/l/w/b/0/$` 定位、`j/k` 选历史、`x/dd/dw/D` 删除、`p/P` 粘贴、`i/a/I/A` 回到插入。`set -o emacs` 切回默认。`fc` 编辑上一条历史，优先使用 `FCEDIT`，其次 `EDITOR`，默认 `vim`；`fc -l` 列出，`fc -s` 重放。
- `Ctrl+Shift+V` 或 Shift+Insert 使用浏览器提供的文本粘贴。多行粘贴在壳中以分号预览，回车才提交；Vim 中按原始换行和制表符插入。`Ctrl+V` 在 Vim 内保留块选语义。
- 小键盘支持 `0` 到 `9`、`+`、`-`、`*`、`/`、小数点和回车，也识别扩展键盘的等号、逗号和括号。浏览器按系统键盘布局报告小数分隔符。NumLock 关闭时，数字区跟随系统的方向键、Home、End、PageUp、PageDown、Insert 和 Delete 语义；中间的 Clear 键不输入数字。

### 作业和控制台

`Ctrl+C` 取消当前输入或中断前台命令。运行 `sleep 60`，按 `Ctrl+Z` 暂停，`jobs` 查看作业，`bg` 继续在后台执行，`fg` 取回前台；有多个作业时可以写 `fg %1`。`sleep 1 &` 启动后台命令，`$!` 是最近后台管道最后一个子进程的 PID。`wait $!` 等这个进程，`wait` 等全部未暂停的后台作业。每个壳当前最多同时记录 16 个作业、每条管道最多 16 段，能并发运行的进程还受可用客机核心和内存约束。

`F12` 在 `/etc/init.conf` 中启用的控制台间轮换，跳过空槽。发行默认只配置一个登录控制台。需要新增控制台时，为它另写一个服务段，使用未占用的 `console` 编号，保留 `/bin/login`、`user=65534`、`group=65534` 和 `restart=always`。各控制台单独保存屏幕、未提交的输入与用户会话。

## Pi 对话

输入 `pi` 或 `/app/pi` 进入中文全屏会话。核对服务地址，用 `/key` 输入临时密钥或 `/key save` 保存到本人的客机目录。默认逐次确认终端调用。`Ctrl+O` 展开工具详情，`/lang en` 切换英文，`/help` 查看操作。详见 [Pi 配置、终端权限和测试](Pi.md)。

## 脚本

使用 `sh -c 'echo "$0: $1"' demo "two words"`、`sh file.sh arg` 或 `sh -s`。命令替换通过客机管道和子进程完成。例子：

```sh
greet() { echo "hello $1"; }
for name in alpha beta; do greet "$name"; done
count=0
while test "$count" -lt 3; do count=$((count+1)); done
case "$count" in
  3) echo complete ;;
  *) echo unexpected ;;
esac
```

支持简单语句、条件分支、循环、函数、算术、变量及命令替换、引号、管道和按书写顺序处理的标准流重定向。`case` 的模式支持 `*`、`?` 和 `|`。位置参数、`set --` 和 `getopts` 共享 128 项、8192 字节的参数预算。执行外部命令时，命令名本身也占用参数预算；环境独立限 128 项、16384 字节。复合语句嵌套、别名展开和递归调用有深度限制。交互式 here-document 通过单独的逐行收集路径执行，脚本中的 here-document、POSIX 全语法和 Bash 扩展尚未全面覆盖。

## Vim

`vim file` 进入全屏，`i` 插入，Esc 回普通模式，`:w` 保存，`:q` 退出，`:wq` 保存并退出，`:q!` 放弃修改。`:help` 列出编辑指令。`-R` 只读，`-u NONE` 跳过配置，`-u file` 显式选择配置，`-n` 关闭自动恢复文件，`-es -c command` 批量执行启动命令。`-o/-O/-p` 对多个文件横分、竖分或新建标签。`-d` 比较两份文件，`[c`、`]c` 跳转差异，`:diffget`、`:diffput` 取回或推送当前差异块。

`Ctrl+W` 后用 `h/j/k/l` 按空间方向切换窗口，`+/-` 或 `</>` 调整尺寸，`=` 恢复均分。命令行 Tab 可补全文件、命令和设置项。`:%!sort` 把整个缓冲区交给客机命令，成功后替换；`:r !echo text` 插入输出。`!` 调用的是客机 `/os/sh`。

在交互壳中直接启动的 Vim 可以用普通模式的 `Ctrl+Z` 或 `:suspend` 交还终端。返回 Shell 后用 `fg` 恢复同一进程，未保存的内容仍在内存里。插入模式下的 `Ctrl+C` 结束插入，继续留在 Vim 中。

### 常用操作

| 任务 | 按键或命令 |
|---|---|
| 移动与选择 | `w`、`b`、`e`、`gg`、`G`、`%`、`f{字符}`；`v` 字符、`V` 整行、`Ctrl+V` 矩形 |
| 修改、复制、粘贴 | `ciw` 修改单词、`di(` 删除括号内文字、`2dd` 删除两行、`yy` 复制行、`p` 粘贴、`"ayiw` 复制到寄存器 a |
| 重复与撤销 | `.` 重复编辑、`u` 撤销、`Ctrl+R` 重做、`g-`/`g+` 沿编辑时间顺序切换、`qa…q` 录宏、`@a` 回放 |
| 查找与替换 | `/`、`?`、`n`、`N`、`:noh`，`:%s/old/new/gc` 逐项确认，`:g/pattern/d` 删除匹配行 |
| 多文件 | `:e file`、`:ls`、`:b 2`、`:bn`、`:sp`、`:vs`、`:tabnew`、`gt`、`:wa`、`:qa` |
| 编码与行尾 | UTF-8、可选 BOM、LF / CRLF、无末尾换行；`:set ff=dos` 或 `:set ff=unix` 显式转换 |

行内搜索支持分组、分支、反向引用、贪婪和最短重复、`\v` 与 `\V`、`\zs` 与 `\ze`。例如 `:%s/\v(one|two) (two|three)/\2-\1/g` 交换两段文字，`:%s/\<\w/\U&/g` 将每个单词的首字母转为大写。匹配器设置了重试预算。

窗口间独立保存行号、相对行号、软折行、当前行高亮、不可见字符显示和滚动留白。`tabstop`、`shiftwidth`、`expandtab`、`autoindent`、`smartindent`、`swapfile` 随缓冲区保存。用 `:setlocal ts=2 sw=2 et` 只改变当前文件；`:set ts=4 sw=4 et` 同时更新之后新建缓冲区的默认值。

`~/.vimrc` 的示例：

```vim
set number autoindent expandtab tabstop=4 shiftwidth=4
set ignorecase smartcase incsearch hlsearch
let mapleader = ","
nnoremap <leader>w :w<CR>
inoremap jj <Esc>
augroup Cleanup
  autocmd!
  autocmd BufWritePre *.txt %s/  *$//e
augroup END
```

支持常用设置、递归及非递归映射、表达式、函数、条件、用户命令和部分自动命令。Vim9 Script、完整插件运行时、全部正则及所有上游选项尚未覆盖。修改配置时可用 `-u NONE` 进行隔离排查。

### 保存和恢复

普通整文件写入先在同一父目录的私有暂存目录写新文件，核对关闭状态、大小及目标是否变化后才 rename 提交。需要父目录可写。直接追加 `:w >> file` 仍使用追加语义。发现多硬链接或链接类型目标时拒绝整文件替换，请另存。读取或解码失败后会禁止写回。大小超过 64 KiB 的文件按页建索引并按需解码，缓存最多 512 行；完整行、编辑记录和撤销分支仍会占用客机进程内存。大文件比较的耗时随两边差异区的长度增加。

初次打开大文件时，Vim 只索引首屏附近的页。移动光标和局部编辑会复用已显示的正文，按需扩展行索引。按 `Ctrl-G` 查询总行数、第一次按 `G` 跳到末行或保存时，需要读完尚未索引的部分。

自动检查点在完成编辑或长输入达到检查点时更新。打开时达到 1 MiB，或首个 256 KiB 索引页中没有换行的分页文件，使用同名 `.vim-delta` 记录变更；其他文件使用 `.vim-swap` 保存全文。**增量恢复需要保留对应的原文件**，设备号、文件号、大小或修改时间变化时会拒绝恢复。需要可独立打开的 UTF-8 副本时，用 `:preserve` 生成 `.vim-recover`。

用 `vim -r file` 或 `:recover` 在内存中恢复，检查后再 `:w`。旧版 `.vim-swap` 仍能读取，旧版 Vim 无法读取 `.vim-delta`。上次会话留下的恢复文件可在确认保存后手动清理。详见 [大文件读写与恢复](../ZerOS-PRO/Resource/App/vim/LargeFiles.md)。

## 验收

先按仓库 README 准备编译器、工具链和客根。在 `Toolchain` 目录执行，浏览器套件需串行运行，使用 5173 / 8765 和独立浏览器配置。

| 命令 | 内容 |
|---|---|
| `npm run terminal:verify` | 一次编译，串行执行交互、光标与小键盘、Vim 参考对照、压力和登录五个套件。记录七个映像的 SHA-256，逐套核对未变 |
| `npm run terminal:verify -- --installed` | 对已安装的产品映像执行同一套验收，不重编；完成后再核对产品客根与隔离客根里的七份映像 |
| `npm run build` 后执行 `npm run terminal:verify -- --installed --bundle` | 上述五套验收结束后，再用生产构建的 `Dist` 页面和同一份客机程序做一次编辑与管道回读。单独运行用 `npm run terminal:bundle` |
| `npm run terminal:cursor` | 比较光标闪烁和移动前后的像素，检查 Shell 和 Vim 的小键盘输入。加 `-- --installed --software` 使用已安装映像和软件渲染 |
| `npm run terminal:login` | 使用发行配置和隔离的测试账号，经过 `/bin/login`、普通用户家目录、Vim 保存、注销和服务重启 |
| `npm run terminal:acceptance` | 从源码编译内核、行编辑库、两个 Shell 入口和 Vim，实机输入、字符网格、屏幕截图、文件回读、重启恢复 |
| `npm run vim:e2e` | 只运行编辑器相关场景 |
| `npm run vim:large-file` | 首屏读取量、跨页字符、混合换行、保存和错误保护 |
| `npm run vim:interactive` | 打开后逐键移动、滚动、输入、命令和自动恢复，记录延迟及 NAS 实际读写量 |
| `npm run vim:parity` | 对本机 Vim 9.2 和客机发送相同编辑序列，逐字节对照结果。可用 `ZEROS_REFERENCE_VIM` 指定可执行文件 |
| `npm run terminal:stress` | 1/10 MiB 文件、万字输入、100 次 Vim 启停、1000 次按键与补全；延迟边界为按键到字符网格回读，不包含 GPU 扫描输出 |

截图及报告放在 `$ZEROS_DEV_ROOT/Debug/terminal/`（默认 `dev/Debug/terminal/`）。汇总报告为 `acceptance.json`，分项为 `result.json`、`cursor.json`、`parity.json`、`stress.json`、`login.json` 和可选的 `bundle.json`。除登录套件外，其余套件直接进入隔离 Shell。测试不读取产品客根的用户数据库、历史或家目录。Chrome/Chromium 路径可用 `ZEROS_CHROME` 指定。测试期间用进程锁保护隔离客根；不要手动向其中放入需要保留的文件，下次运行会重新创建该目录。
