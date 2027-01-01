# 使用 ZerOS 终端和 Vim

发行配置由 `/bin/term` 创建伪终端（PTY）并运行 `/bin/login`，登录后进入 `/os/sh`。`/bin/sh` 将当前进程及其参数、环境与标准流交给同一份壳。`vim` 和 `/app/vim` 使用同一次编译的编辑器；`vi` 仍是独立的轻量程序。

[当前构建与验证方法](./Terminal/Verification.md) · [历史实机截图与验收记录](./Terminal/Acceptance.md)

## 设置终端

首次运行使用黑底浅白字和单行提示符。`#` 由有效用户身份决定，普通用户显示 `$`。登录时依次读取已有环境、`/etc/environment`、`/etc/terminal.conf`、`$HOME/.environment`，然后执行 `/etc/profile`、`$HOME/.profile`、`/etc/shrc`、`$HOME/.shrc`。系统配置只在缺文件时安装。

在交互命令行输入 `SH_THEME=zeros` 切换到彩色双行风格，`SH_THEME=minimal` 只显示身份符号，`SH_THEME=classic` 恢复默认。显式设置的 `PS1` 优先，`unset PS1` 恢复主题提示符。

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
- 小键盘开启 NumLock 时可输入 `0`–`9` 和小数分隔符；分隔符取决于键盘布局。关闭 NumLock 后，`8/2/4/6` 对应上／下／左／右，`7/1` 对应 Home／End，`9/3` 对应 PageUp／PageDown，`0` 和小数键对应 Insert／Delete，`5` 对应 Clear（不输入 `5`）。这些是送给应用的按键，具体动作由应用决定。运算键和小键盘 Enter 仍可用。

## 清屏与进程监视

`clear` 清除可见内容和终端回滚历史，把提示符移到左上角。Shell 的命令历史仍可用上箭头找回。`clear > file` 将控制序列写入文件，屏幕保持原样。要保留正在编辑的命令并重画当前屏幕，按 `Ctrl+L`。

运行 `top` 查看进程列表、负载和内存。默认每三秒刷新，进程及整机 CPU 占比从第二次有效采样开始计算。进程 `%CPU` 默认按单核满载为 100%，按 `I` 切换到全部在线核为 100%，按 `1` 显示各核统计。按 `H` 可切换活线程列表，显示 PID/TID、线程状态和 CPU；共享的内存在进程模式查看。`h` 显示快捷键，`q` 返回原屏。只要一份文本快照可执行 `top --once`；此时不会显示尚未取得的 CPU 区间占比。无法取得的字段显示 `-`；本客机不使用交换区。见[进程观察工具](ProcessTools.md)了解各字段含义。

## 终端快捷键与剪贴板

| 默认按键 | 操作 |
|---|---|
| `Ctrl+Shift+C` | 复制鼠标选中的文本 |
| `Ctrl+Shift+V` | 直接粘贴纯文本 |
| `Alt+Esc` | 取消还在等待的剪贴板请求 |
| `Shift+PageUp` / `Shift+PageDown` | 上／下翻滚动历史，鼠标滚轮也可浏览 |
| `Shift+End` | 返回实时输出 |
| `Ctrl+Alt+PageDown` | 切换到下一个可用控制台 |

聚焦画布后按 `Ctrl+Shift+V`，终端直接接收这次浏览器粘贴事件中的纯文本，无须点击网页按钮或再按确认键。粘贴只读，只有显式复制选区才会写入剪贴板。若浏览器没有传入粘贴文本，备用读取仅在已获浏览器许可时可用。失焦、超时或前台作业变化后请重新粘贴。

在 Shell 中，粘贴只把文本放入当前编辑缓冲区，检查后另按 Enter 才提交命令。Vim 在支持粘贴的编辑上下文中按字面接收换行和制表符；普通模式的 `Ctrl+V` 仍是块选择。`Shift+Insert` 不是终端默认粘贴键。

应用可在普通文本框显式启用 `text-paste`，让 `Ctrl+V` 也能粘贴。专用隐藏输入框可以用 `secret-paste` 接收一次按键触发的单行粘贴。终端不会回显粘贴的密钥，也不会代按 Enter。普通 `secret` 提示继续禁止复制和粘贴。详见[输入上下文](Terminal/Session.md#应用声明输入用途)。

终端启动时读取 `/etc/term.bindings`；文件存在时会替换整套默认绑定。每行写 `动作号=按键`，例如 `2=Ctrl+Shift+v`，空行和以 `#` 开头的行会被忽略。动作 `1` 复制、`2` 粘贴、`3` 保留且不执行操作、`4` 取消、`5`–`7` 翻页和返回实时输出、`8` 吞掉该按键（默认用于复制和粘贴键的 `@repeat`、`@release`）、`9` 切换控制台。改绑为浏览器不会触发粘贴事件的按键时，需要浏览器已有剪贴板读取权限。无法读取或解析该文件时终端会报错，请修正文件或移走它以恢复默认绑定。

### 应用中的输入法

终端接受应用输出的 OSC `ESC ] 1337;TextInput=模式 BEL`；也可用 `ESC \` 结束，线格式中没有示意空格。`text` 允许客机输入法组合，`off` 关闭组合并保留普通输入，`secret` 还会取消待处理的剪贴板操作并禁用终端剪贴板快捷键。Shell 编辑命令时可使用 `text`，vi 式命令模式关闭组合；Vim 的插入、替换和文本提示使用 `text`，普通、可视和确认模式关闭组合。该 OSC 只声明输入上下文，不能读写浏览器剪贴板；终端也不接受 OSC 52 剪贴板请求。词库导入和服务启动见 [IME 使用指南](IME/CLI.md)。

### 作业和控制台

`Ctrl+C` 取消当前输入或中断前台命令。运行 `sleep 60`，按 `Ctrl+Z` 暂停，`jobs` 查看作业，`bg` 继续在后台执行，`fg` 取回前台；有多个作业时可以写 `fg %1`。`sleep 1 &` 启动后台命令，`$!` 是最近后台管道最后一个子进程的 PID。`wait $!` 等这个进程，`wait` 等全部未暂停的后台作业。每个壳当前最多同时记录 16 个作业、每条管道最多 16 段，能并发运行的进程还受可用客机核心和内存约束。

发行默认只配置一个登录控制台。需要新增控制台时，在 `/etc/init.conf` 复制 `[console-login]` 服务段，使用新的段名和未占用的 `console` 编号，保留 `exec=/bin/term`、`arg=/bin/login` 及原来的用户、组与重启设置。各控制台有独立的屏幕和登录会话。

## Pi 对话

输入 `pi` 或 `/app/pi` 进入中文全屏会话。核对服务地址，输入 `/key save`，在隐藏提示出现后按 `Ctrl+V` 或 `Ctrl+Shift+V` 粘贴，再按 Enter 保存到当前账号的私有记录。下次启动可在顶栏或 `/config` 确认已加载。`/key session` 只用于本次会话；`/key` 是否保存取决于 `remember_key`。普通消息框也支持这两种粘贴键。默认逐次确认终端调用。`Ctrl+O` 展开工具详情，`/lang en` 切换英文，`/help` 查看操作。详见 [Pi 配置、终端权限和测试](Pi.md)。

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

`ulimit -n` 查询本进程允许新分配的描述符编号上界，`ulimit -v` 查询映射额度（字节）。`-S` 选择软限制，`-H` 选择硬限制。设置时软限制不能超过硬限制，降低硬限制后该进程不能再将它调高。未实施的资源控制会报错。

## Vim

`vim file` 进入全屏，`i` 插入，Esc 回普通模式，`:w` 保存，`:q` 退出，`:wq` 保存并退出，`:q!` 放弃修改。`:help` 列出编辑指令。`-R` 只读，`-u NONE` 跳过配置，`-u file` 显式选择配置，`-n` 关闭自动恢复文件，`-es -c command` 批量执行启动命令。`-o/-O/-p` 对多个文件横分、竖分或新建标签。`-d` 比较两份文件，`[c`、`]c` 跳转差异，`:diffget`、`:diffput` 取回或推送当前差异块。

`Ctrl+W` 后用 `h/j/k/l` 按空间方向切换窗口，`+/-` 或 `</>` 调整尺寸，`=` 恢复均分。命令行 Tab 可补全文件、命令和设置项。`:%!sort` 把整个缓冲区交给客机命令，成功后替换；`:r !echo text` 插入输出。`!` 调用的是客机 `/os/sh`。

在交互壳中直接启动的 Vim 可以用普通模式的 `Ctrl+Z` 或 `:suspend` 交还原 PTY。Vim 会退出备用屏并恢复终端输入状态；用 `fg` 恢复同一进程和未保存的编辑，Vim 按当前窗口尺寸重绘。`bg` 不会归还前台，Vim 会再次暂停。插入模式下的 `Ctrl+C` 结束插入，继续留在 Vim 中。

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

普通整文件写入先在目标同目录独占创建随机命名的 `.vim-write-` 文件，核对大小及目标是否变化后再提交，需要父目录可写。`:w >> file` 在暂存副本中追加后提交。发现多硬链接或链接类型目标时拒绝替换，请另存。读取或解码失败后会禁止写回。提交前突然关闭页面可能留下未发布的暂存文件，后续会话不会删除来历不明的文件。大小超过 64 KiB 的文件按页建索引并按需解码，缓存最多 512 行；完整行、编辑记录和撤销分支仍会占用客机进程内存。大文件比较的耗时随两边差异区的长度增加。

初次打开大文件时，Vim 只索引首屏附近的页。移动光标和局部编辑会复用已显示的正文，按需扩展行索引。按 `Ctrl-G` 查询总行数、第一次按 `G` 跳到末行或保存时，需要读完尚未索引的部分。

自动检查点在完成编辑或长输入达到检查点时更新。打开时达到 1 MiB，或首个 256 KiB 索引页中没有换行的分页文件，使用同名 `.vim-delta` 记录变更；其他文件使用 `.vim-swap` 保存全文。**增量恢复需要保留对应的原文件**，设备号、文件号、大小或修改时间变化时会拒绝恢复。需要可独立打开的 UTF-8 副本时，用 `:preserve` 生成 `.vim-recover`。

用 `vim -r file` 或 `:recover` 在内存中恢复，检查后再 `:w`。旧版 `.vim-swap` 仍能读取，旧版 Vim 无法读取 `.vim-delta`。上次会话留下的恢复文件可在确认保存后手动清理。详见 [大文件读写与恢复](../ZerOS-PRO/Resource/App/vim/LargeFiles.md)。

## 本次验证范围

验证分为独立程序回归、真实浏览器和生产包三部分。请按[验收入口](Terminal/Verification.md)准备隔离客根、缓存和浏览器工作区。输入法的离线大样本和真实键盘操作分别见 [IME 指南](IME/CLI.md#离线回归)及 `npm run ime:browser -- --installed`。历史验收文件保留了当时的环境及读数，复验时请使用新输出目录。
