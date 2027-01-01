# 客机键映射与终端键协议

`obr.keymap` 和 `obr.term.key` 是两个独立的 ZCP3 `.zdll`。前者只匹配调用方提供的键事件，返回动作号；后者只处理终端键协议。二者既不访问设备或 PTY，也不访问彼此。表、状态、输出和系统调用都由调用方持有；一份完成构建的绑定表可供多个会话只读共享。所有指针都是 **字节地址**，`long*` 指向按 8 字节对齐的数组；容量均以字节计，除非参数明确为元素数。指针指向足够长的有效内存；空输入、空文本数组和不生成输出的控制命令不访问相应缓冲。输入、状态、输出缓冲应互不重叠。

## 公共键事件

`event(key, mods, phase)` 生成 `key + mods * 2^21 + phase * 2^29`，结果可直接传给两库。`phase` 为 `Press=1`、`Repeat=2`、`Release=3`。`Mods` 位与 Kitty 一致：Shift=1、Alt=2、Ctrl=4、Super=8、Hyper=16、Meta=32、CapsLock=64、NumLock=128。键值使用未移位的布局字符（例如 `a=97`，`Shift+a` 仍用 97）；传统 Tab=9、Enter=13、Esc=27、Backspace=127。特殊键使用 [Kitty 的功能键号](https://sw.kovidgoyal.net/kitty/keyboard-protocol/#functional-key-definitions)，如 Up=57352、F1=57364、KP1=57400；小键盘与主键区可区分。`obr.keymap` 另外容许 `0x110000..0x1FFFFF` 供调用者定义物理位置等本地键值，终端编码拒绝这些值。两库均拒绝代理区键值。终端协议不传 HID、焦点、席位或事件所有权；从原始输入到此键值的映射由调用者完成。

## `obr.keymap`

1. 用 `storageBytes(nodes)` 分配表（`24 + 32 * nodes` 字节），`init(table, nodes)` 后装载绑定。每个有绑定的模式占一个节点，共享的序列前缀只占一次节点。每个会话分配 `stateBytes()`（当前 176 字节），`reset(state, baseMode)` 初始化；`push`/`pop` 管理最多八层（含不能移除的基底）。表装载完成后再分发；重装时取消旧表的所有待定序列，再替换表。
2. `parse(bytes, length, scratch)` 接受 ASCII 配置串，向八个 `long` 的暂存区写入 1–8 个键。空格/Tab 分隔顺序键，`+` 分隔修饰符与键，`@press`（默认）、`@repeat`、`@release` 指定键相；名称不区分大小写。示例：`Ctrl+Shift+c`、`g g`、`Ctrl+c@release`、`Shift+Plus`、`u:4E2D`、`k:110023`。支持方向键、Home/End、Insert/Delete、PageUp/PageDown、Esc/Tab/Enter/Backspace/Space、F1–F35、KP0–KP9/KPEnter/KPPlus。保留符号用名称或 `u:` 十六进制（如 `u:0040` 表示 `@`）。无效语法为 `-1`，超过八键为 `-2`；`length` 上限 1024 字节，错误时可丢弃暂存区。重复修饰符是语法错误。
3. `bind(table, mode, scratch, count, action)` 登记正数动作号；相同模式下重复绑定返回 `-2`，容量不足返回 `-3`（不登记半条绑定），无效参数返回 `-1`。跨模式重叠合法，完整绑定也可以是更长绑定的前缀。调用方可以为复制、粘贴、中断或所有其他动作选自己的动作号。

`dispatch(table, state, keyEvent, now, timeout, out)` 以 `out = [action, replayCount, replay0..7]` 返回结果。`now` 是非负单调时间；`timeout` 为正，与 `now` 同单位。输入到达的第一键从栈顶模式向下寻找精确的首键（含所有修饰位、相位）；一旦命中，后续键只沿该模式的分支匹配。默认的 `g` 既不是 `Shift+g` 也不是 `CapsLock+g`；若配置希望忽略锁，调用者统一归一化进入键映射的事件，保留原事件用于转发。

| 返回 | 调用方动作 |
| --- | --- |
| `0 Pass` | 直接向下一层交付当前事件。待定序列期间，不匹配的松开/重复立即透传，既不破坏序列，也不续时。需捕获此类事件时将其绑定为序列的一步。 |
| `1 Pending` | 保留当前事件及其原始元数据/关联文本，不向下一层交付。每个匹配的前缀键将截止时间更新为 `now + timeout`。 |
| `2 Action` | 执行 `out[0]`；已有前缀和当前事件均被消费。动作失败（例如复制无选区或被拒）仍是消费。 |
| `3 Resolve` | 执行非零的 `out[0]`（最长完整前缀），丢掉它消费的键；把 `out[1]` 个剩余暂存事件按原顺序**绕开本层**回放。若来自 `dispatch`，当前键尚未处理，随后用同一个键重试；来自 `poll` 时没有当前键。 |
| `-1` | 事件或时间参数无效，待定状态未推进。 |

`deadline(state)` 无待定序列时为 `-1`。用事件循环定时唤醒调用 `poll(state, now, out)`，精确到期时先结算旧序列再派发新键。待定时 `push`/`pop` 返回 `-2`；切换模式前先完成原序列，或者用 `cancel(state)` 放弃缓冲（失焦、失步、目标切换场景同时清掉外层元数据和键态）。`reset` 还将模式恢复到指定基底。不需要空闲轮询或按键分配内存。

```obr
#VERSION 2
#DYN
import obr.keymap;

// binding 是配置文件中的 UTF-8 字节，本例内容为 Ctrl+Shift+c。
deRfun installCopy(long* table, byte* binding, long length): long {
  array[long, 8] sequence;
  long count = obr::keymap::parse(binding, length, &sequence[0]);
  if (count < 0L) return count;
  return obr::keymap::bind(table, 0L, &sequence[0], count, 100L);
}
```

## `obr.term.key`

每个方向的协议使用调用方状态：前端拥有终端端状态，前台应用拥有解码端状态。`stateBytes()` 当前为 280 字节；`init(state, escapeTimeout)` 初始化传统模式，`escapeTimeout` 必须为正。模拟终端给主屏和备用屏各保留一个终端端状态，切屏时选中相应状态，从而保留独立的 Kitty 模式栈。PTY 路由、权限、作业控制和终端绘制不在库内。

### 读流与协商

`read(state, src, length, now, &used, out)` 接受任意分片或粘连，单次最多产出一个事件。`out` 是三个 `long`：`[kind, value, aux]`。每次只前进 `used` 字节；事件可能有 `used==0`（超时、待交付文本、粘贴伪前缀回放），必须继续取直到没有事件为止。`kind=0` 表示已读到当次输入末尾或等待更多字节。定时器用 `deadline(state)`（无为 `-1`），到期喂零长度；`now` 使用对应的单调时间，先到期再消费新字节。失步/被挂起时 `resetInput` 丢掉临时帧、UTF-8、粘贴和未完成协商；如果对端模式也失效（PTY 换代等），用 `init` 重新初始化。

| `Kind` | `value`、`aux` 与下游处理 |
| --- | --- |
| `1 Key` | `value` 是公共键事件；`aux=1` 表示随后有一组关联 `Text`，否则为 0。此时可在下一次 `read` 前调用 `alternates(state, out2)` 读取 `[shifted, base]`（0 为缺）。 |
| `2 Text` | Unicode 标量。`aux=0` 是独立提交，`1` 是尚有后续的关联文本，`2` 是关联文本的最后一项。消费了按键时，丢弃其关联文本；保留了按键时，将关联文本与它一起保留/转发。不要把同一个按键转换为文本再插入一遍。 |
| `3 PasteBegin` / `5 PasteEnd` | 粘贴边界，无数据。 |
| `4 PasteText` | 粘贴正文标量，按字面处理；不是键事件或控制指令。 |
| `6 Unknown` | 已丢弃不支持/不完整的 CSI、SS3 或未协商的 Kitty 报文，重新同步；可在此记录计数。 |
| `7 Reply` | 按时收到的 `CSI ? flags u`，`value` 是对端报告的**当前**标志（0 也是有效应答）。 |
| `8 ProbeTimeout` | 无有效应答，等待取消；保留既有模式，初始模式即传统。 |

孤立 Esc 延迟到截止时间；及时到达的后继字节可形成 Alt 键或 CSI/SS3。`ESC [` 与 `ESC O` 解释为帧起始，截断超时报告 `Unknown`。传统协议中的 Enter/Ctrl+M、Tab/Ctrl+I、Esc/Ctrl+[ 等不可逆；文本以 UTF-8 独立交付，控制字节与常见功能键交付为 `Key`，重复和松开无法区分。无效 UTF-8 产生 U+FFFD；普通未完成 UTF-8 等待后续，失步时丢弃。CSI 参数区最多 64 字节；过长帧拒绝并在终止、超时或新控制字节后恢复。当前覆盖 VT/xterm 常见方向、导航、F1–F12、Shift+Tab、应用小键盘和 Kitty CSI u；传统编码不可表达的组合返回 `-3`。

- **应用端**（Shell/Vim）：进入相应的 termios 模式；调用 `probe` 生成 `CSI ? u` 并排队发送。仅收到 `Reply` 才用 `enable(state, flags, dst, capacity)` 生成 `CSI > flags u`，同步更新应用端的模式栈；离开时 `disable` 生成 `CSI < 1 u`。五位可单独组合，完整交付可用 `31`（消歧、区分键相、可选布局替代键、全部键、关联文本）。关联文本需要同时启用全部键。生成成功后保证按顺序写完协商帧；若写队列丢弃帧或部分写入最终失败，终止该轮协议状态并重新同步。传统终端不应答则按截止时间回退。不要把探测、应用启用和剪贴板读写捆绑。
- Shell 行编辑只请求 `29`。终端将重复按键交付为连续按下；提交命令后无需再消费 Enter 释放帧，可避免在 PTY 读取边界把半个释放帧留给下一前台程序。需要区分松开的程序仍可独立协商 `31`。
- **终端端**：正常 VT 输出解析器保留跨读块的状态，将完整 Kitty 控制帧（包含 `ESC [`、参数和 `u`）交给 `control`；不要对任意显示字节扫描 Kitty 前缀。`control` 支持查询、set/OR/clear、push/pop，查询才返回需要写回 PTY 主端的字节数；其他有效命令返回 0。栈满时丢弃终端端最老项；应用端自身最多发出八层。普通 VT parser 负责 `DECSET/DECRST ?2004`，同步调用 `setPaste(state, 1/0)`。键编码只根据已生效的协议状态发送；单纯接到查询不启用增强模式。

```obr
#VERSION 2
#DYN
import obr.term.key;

// 在每次 PTY 读取和定时唤醒时调用。handleEvent 由应用传入。
deRfun drainKeys(long* state, byte* bytes, long count, long now,
                 fn(long*,long,long,long):void handleEvent): long {
  array[long, 3] out;
  long offset = 0L;
  while (true) {
    long used = 0L;
    long kind = obr::term::key::read(state, bytes + offset, count - offset, now, &used, &out[0]);
    offset += used;
    if (kind <= 0L) return kind;
    handleEvent(state, kind, out[1], out[2]);
  }
}
```

### 写键与粘贴

- `encodeKey(state, event, associated, dst, capacity)` 编码一个键，`associated=-1` 表示无关联文本；`encodeEvent` 还接受 shifted/base 键值（0 表示缺失）和最多 32 个关联文本标量，也支持 `event=0` 的纯文本提交。PTY 无增强关联文本时，纯文本提交写成 UTF-8；若增强模式明确要求物理键而不能携带给定关联文本，返回 `-3`，调用者按自己的前台输入策略选择发送独立提交。CSI u 参数上限同解码器。未启用键相时松开返回 0（无任何字节），重复按传统键发送；非全键模式保留 Enter/Tab/Backspace 的传统行为。`encodeText` 直接生成一份无控制字符的 UTF-8 标量，不从物理按键合成字符。
- `encodePaste` 只在 `setPaste(..., 1)` 后工作；要求完整的合法 UTF-8，拒绝 Esc、DEL、C0/C1（只允许 Tab/LF）。长度 `n` 时需要输出 `n+12` 字节。容量不足 `-2`，数据无效 `-1`，未启用 `-3`，均不改输出。调用方应先获得完整且仍属于当前前台会话的剪贴板结果，再验证并将这一个完整帧排入有界队列；部分写入从已有缓冲的偏移续写，不插入按键或另一帧。关闭 bracketed paste 时由前端决定拒绝、预览/确认或其他非执行路径，库不会把正文转为裸键串。应用收到 `PasteBegin` 后按一次编辑事务缓冲，只有 `PasteEnd` 才交付；失焦/失步/超限应放弃整个事务。

## 终端、Shell、Vim 接线

- **终端**：原始按键归一化之后先查本地模式栈。复制绑定消费时，即使没有选区也不编码到 PTY。未消费的 Ctrl+C 在传统模式编码成 `0x03`，由 PTY 行规程和作业控制处理；在已启用消歧的 raw 应用里交付 Kitty 键事件。原始输入和已提交文本分别到达时只转发一次提交；如果消费或暂存按键，按提交来源记账，不用猜字符来去重。
- **Shell**：一般把 `Text` 再交给行编辑器；如果给传统模式的可打印字符也配置快捷键，可在命令模式用 `Text` 构造一次匹配候选，同时保存原标量；透传时交回原 `Text`，不要额外插入匹配候选。`PasteText` 绕过快捷键层，多行编辑按显式确认策略提交。
- **Vim**：Normal/Insert/Visual 用独立模式号或栈层，例如 Normal 绑定 `g g`、Insert 接收独立/关联文本，Visual 再覆盖同一键。超时在事件循环中驱动。前缀未消费的文本随原事件回放；块选、寄存器、粘贴换行/Tab 和主/备用屏切换由 Vim 和终端各自负责。

## 构建与验证

以 `Compiler/ObrCompiler/lib` 为 include 根，默认后端用 `obrc <lib>/obr/keymap.obr -I <lib> -shared -o obr.keymap.zdll` 和 `obrc <lib>/obr/term/key.obr -I <lib> -shared -o obr.term.key.zdll`。动态调用者使用 `#DYN` 和导入模块名；`obrc caller.obr -I <lib> -c -o caller.zlo` 后用 `obrld caller.zlo --entry main --dynamic-module obr.keymap --dynamic-module obr.term.key -o caller.zbin`（只列所需模块）。库的模块解析名为 `obr.keymap` 和 `obr.term.key`；发行构建需将两库安装为客机 `/lib/obr.keymap.zdll`、`/lib/obr.term.key.zdll` 并注册相应的打包依赖。

`node Toolchain/keymap-shared.test.mjs` 和 `node Toolchain/term-key-shared.test.mjs` 使用默认 `obrc` 构建独立的 kind=2 库和 kind=1 动态调用者，使用产品 `ZbinRuntime` 装载并执行 ZCP3；回放和逐切点分片断言写在 Obr fixture 中。测试不要求打开端口、启动浏览器或启动完整客机。原始输入、VT 渲染器、PTY 行规程和应用的接线须在发行集成时另行验收。

## `obr.input`：授权焦点事件流

`obr.input` 通过 `obr.abi.core` 打开授权输入流（操作 22，`endpoint=4, rights=1`），批量读（7），关闭（6）。授权由会话管理器和内核判定。将 `stateBytes()`（当前 40 字节）对齐分配并 `init`，随后 `listen`；成功返回 0，拒权等错误返回负状态。每个状态独占一个串行读者，打开后应先收到获焦通知。`handle(state)` 借出不透明句柄供 `watch` 等待，未打开时为 -1。生命周期由 `close(state)` 管理。调用者用 `#DYN` 导入 `obr.input`，映像路径为 `/lib/obr.input.zdll`。

- `readBatch(state, bytes, capacity)` 直接写入调用方的复用缓冲。用 `maxRecordBytes()`（65,624 字节）可容纳最大单条，较大缓冲也只请求该上限；短缓冲是否够放下一条由端点判定，可换足量缓冲重读。成功返回正字节数，未读完上一批返回 `-16`。端点等待就绪，零字节成功也按 `-11` 处理，不是 EOF。
- `next(state, event)` 每次产出一个事件。`event` 为五个 `long`：`[kind, focusEpoch, source, rawAddress, rawBytes]`。返回 `0` 表示批次读完；正值是 `Kind`：键 `1`、指针 `2`、获焦 `3`、失焦 `4`、失步 `5`、ZKP 文本 `6`。焦点代和源号保留原 u64 位模式，库按无符号焦点代比较；保持设备交付顺序。原始 payload 是指向批缓冲的借用视图，在缓冲重用或失焦／失步处理后不得再使用。
- `keyboard(event, out8)` 接受 `Key` 或 `Text`，依次给出 `[sequence, timeNs, seat, hid, action, zkpMods, textAddress, textBytes]`。ZKP 动作 `1/2/3` 分别为按下／松开／重复，`4/5/6` 分别为预览／提交／清空预览。只有明确的预览和提交事件可携带经验证的 UTF-8；它既不从物理键生成，也不把预览当作提交。`pointer(event, out12)` 按 [ZPP2](../Protocol/PhysicalHardware/Pointer/ZPP2.md) 原顺序解包 12 个字段，坐标和滚动增量保留有符号值。两种取字段函数成功都返回 0。
- `focus(state, &epoch)` 返回是否仍具焦点以及最后观测到的代；仅将同代、已获焦的数据交付给调用者。旧代数据被跳过；发现未通知的新代数据时丢弃该数据并报告失步，等待获焦通知。同代 `Lost` 表示应清空外层状态，焦点关系本身不变。遇失焦、失步、陈旧／撤销的句柄或协议错误，清空布局键态、取消 `obr.keymap` 的待定序列和正在处理的文本／剪贴板事务。失焦或句柄失效后按会话管理器的通知 `close` 并重新申请；`invalidate` 可以立即废弃缓存和本地焦点，保留句柄供关闭。它不能取消已经挂起的系统调用。
- `decode(bytes, length, event)` 是无设备、无焦点策略的单条回放解码器：返回消耗字节数，合法但未凑齐的前缀返回 0，坏包返回 `-67`；错误或半包时不交付视图。线格式无填充，支持未对齐的下一条记录。真实端点 4 必须返回完整记录；`next` 遇到半条记录会丢弃余下批次、撤销本地焦点并返回 `-67`，不会将它拼接到另一次可能跨焦点代的读取。

## `obr.input.layout`：可选布局转换

独立模块 `obr.input.layout`（发行文件 `/lib/obr.input.layout.zdll`）不访问设备。为每个独立键盘流维护 `stateBytes()`（当前 24 字节），`reset(state, knownLocks)` 清除已按下的左右修饰和锁键；ZKP2 不携带锁状态快照，未知时初始化为 0。`convert` 对 Caps/Num/Scroll 按初次按下切换，重复、重复的按下和松开不二次切换。Caps/Num 按 Kitty 64/128 报告，Scroll 只在布局锁状态（256）中可见。不同源/席位需要独立状态；如上层掌握锁灯或快照，可以显式重同步。

`convert(state, hid, zkpAction, zkpMods, entry, out6)` 将 ZKP 的 Shift/Ctrl/Alt/Meta 位 `1/2/4/8` 变为 Kitty 的 `1/4/2/32`，把 ZKP 松开／重复值转换到公共键相，对左/右 Ctrl、Shift、Alt、Meta 保留不同键号与侧位。小键盘键号独立于主键区，NumLock 作为状态随事件传递。`entry` 为空使用默认美式；也可用 `us(hid, entry)` 获取默认 `[unshifted, shifted]` 并用自己的布局数据替换。有物理事件时返回 `1`，输出 `[logicalToken, physicalToken, shifted, baseLayoutKey, sides, locks]`。其中物理 token 使用 `0x110000 + hid`（即便未知逻辑键也保留），只用于本地匹配；逻辑 token 可转发 `obr.term.key`。`shifted` 仅在 ZKP 报告 Shift 时提供，是 Kitty 布局替代键元数据；本模块不生成文本、不内置快捷键。未知 HID `0` 或预览／提交／清空预览返回 0，不做转换。参数错误返回 `-22`。

```obr
#VERSION 2
#DYN
import obr.input;
import obr.input.layout;

// raw 是刚由 obr.input::next 返回的 Key 描述符，out 有六个 long。
deRfun translateKey(long* layout, long* raw, long* out): long {
  array[long, 8] key;
  if (raw[0] != 1L || obr::input::keyboard(raw, &key[0]) != 0L) return 0L;
  return obr::input::layout::convert(layout, key[3], key[4], key[5], (long*)0L, out);
}
```

终端将转换后的逻辑或物理 token 交给本地 `keymap`；仍可转发的逻辑事件才交给 `term.key`，布局替代键可传给 `encodeEvent`。可打印键若将在独立 ZKP `Commit` 到达时写给传统 PTY，则不要先将该物理键再编码为一个可打印字符；全键报告模式可送逻辑键和单独的 `Commit`，应用只将提交插入一次。关联或取消关系必须由可信输入上下文确定；ZKP2 没有可用来猜配键和文本的字段。不要用 Caps/Shift、HID 或到达时间猜宿主提交内容。

`node Toolchain/input-events.test.mjs` 默认使用 `Compiler/ObrCompiler` 中的 `obrc` 和 `obrld`，可用 `OBRC`、`OBRLD` 指向独立构建。测试编译并动态加载上述四个库，通过无界面的 ZCP3 运行时提供端点 4 的线格式输入与 ZKABI2 应答，核对请求来自已加载的 `obr.input`，再由客机执行解析、布局、快捷键和协议编解码。端点的内核准入、等待、唤醒和切换行为需在完整客机中验证。
