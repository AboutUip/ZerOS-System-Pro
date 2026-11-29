/**
 * 悬停文案。Obr 来自 docs/obr；ZAP 来自 ZCP1 指令表。
 * chars / icall / iret / 裸 call / 裸 ret 是汇编展开，提交前改写成 link 或 jmp。
 */

const OBR = {
  volatile: "`volatile T*` 是指向 volatile 的指针：经 `*p` 的每次读写都真实发出（vld./vst. 面），窥孔的重复 load 合并、常量删读、store→load 转发、常量指针折叠全部屏蔽。点类型只接受单字标量。volatile↔普通指针隐式互转拒绝，同点类型显式转换才放行。",
  deRfun: "声明或定义一个函数。`.mr` 以分号结束，`.obr` 写函数体。",
  export: "导出这个函数。名字须是字母开头的标识符，才能作为 ZAP 的 `call` 标号。",
  import: "引入一个模块。模块名是头文件名去掉 `.mr`（可带点）。先找平铺 `名字.mr`，再找点映射子目录（`obr.math` → `obr/math.mr`）；`obr.` 前缀只给官方库。同名两份编译失败。`.mr` 里也能 import 其它头（声明按传递闭包复用）。",
  namespace: "把后面的声明放进命名空间，调用时写成 `名字::函数`。",
  return: "从当前函数返回。返回值写在后面；`void` 函数只写 `return`。",
  if: "条件为真时执行后面的语句或块。条件按 ToBoolean 转成真假。",
  else: "配最近一个还没有 else 的 if。`else if` 是 else 后面再接一个 if。",
  while: "条件为真时重复执行循环体。",
  for: "`for (初始; 条件; 步进)`。空条件当作真。`continue` 先做步进再回到条件。",
  async: "标在 `deRfun` 前面。只有这种函数里才能写 `await`。",
  await: "操作数必须是调用。现在就是一次普通调用，不挂起核心。",
  struct: "值类型。字段按 64 位槽排开。`变量.字段` 读写。结构体可以作参数和返回值（按字展平）。",
  union: "`union 名字 { 成员; }`：成员全在偏移 0，裸重解释、无 tag（判别式由 class+enum 组合表达）。sizeof = 成员 sizeof 最大值（标量/指针按 64 位槽，packed 结构体按 bits）；值占 ceil(sizeof/64) 个 64 位字。成员只能是无析构的值类型（标量、指针、枚举、packed 结构体）；带 `@Destruct` 的类引用入 union 编译拒绝。成员按自己的值宽度做字节密度读写（byte 8 / short 16 / int 32 / long 64），整值赋值只允许同一 union。",
  "@Packed": "写在 `struct` 声明前：字段按值自然宽度连续摆放、无填充（byte 8 / short 16 / int·char 32 / long·float·double·指针 64 位）。字段偏移是位偏移且必须 8 位对齐；`sizeof` = 各字段宽度和上取整到 8 位（位），`alignof` = 8（八位组粒度）。字段访问自动走字节密度（`ldi`/`sti` 的 octet/16/32/64 面），和手算八位组一致；未标注 struct 的布局完全不变（ABI 只加法）。字段只能是标量、指针、枚举或 packed 结构体；packed 结构体不能用常量聚合字面量。",
  enum: "整数常量。不写底层类型时是 `int`，`: long` 时是 `long`。使用时写成 `名字::值`。",
  class: "引用类型。`class 派生 : 基类`。方法的第一个参数是 `this`。`#VERSION 2` 的类在偏移 0 放 64 位对象头（class ID），字段从 64 位开始；版本 1 字段从 0 开始。",
  interface: "`#VERSION 2` 的接口。只声明方法（`deRfun 方法(参数): 返回;`），不写实现。实现写在 `class ... implements 接口`。接口变量是 64 位引用，通过对象头 class ID 动态派发。",
  implements: "类声明实现一个或多个接口，用逗号分隔。类必须实现全部接口方法且签名一致，漏实现编译失败。派生类继承基类的实现也算实现。",
  const: "编译期常量。初值是常量表达式、已定义常量、显式转换、字符串拼接，或结构体/类聚合字面量。替换为值，不占运行时槽，不能取地址、不能赋值。",
  switch: "`switch (整数或枚举)`。case 常量不能重复，最多一个 `default`；非空 case 默认执行完即跳出，不隐式 fallthrough。密集整数 case 在原生映像里编成跳转表。",
  case: "switch 的分支标签。值必须是整数或枚举常量，可折叠常量表达式；空 case 共享下一段 case/default 体。",
  default: "switch 的缺省分支，最多一个。",
  fallthrough: "显式落入下一个 case；只能写在 switch 的 case 里。",
  in: "`for (变量 in 集合)`。array/list 按下标遍历；类或接口实现 Iterable（`hasNext()` / `next()`）时按迭代器遍历。集合表达式只求值一次。",
  new: "`new 类名(参数)` 在堆上分配，字段清零，再调用同名构造。",
  break: "离开最近一层循环。",
  continue: "回到最近一层循环的条件。",
  goto: "跳到本函数里同名的标号。标号写成 `名字:`。",
  var: "声明一个变量。",
  public: "公开可见（缺省）。顶层声明缺省 public；private 是模块可见性，导入方看不到。",
  private: "仅本模块可见。顶层声明（函数/常量/类型）用模块身份检查；类/结构体成员仍按类身份 + `@Friend` 检查。同模块的自由函数可以访问本模块类型的 private 成员。private 函数不能 export。",
  static: "静态存储。函数之间保留这份值。",
  out: "出参形参修饰词（写在参数类型前）：只写——调用前不必初始化，被调方负责写。ABI 逐位等于 `T*` + `&x`（传一个地址字），与存量 `long*` 函数互调。实参必须是可赋值左值（变量/字段/下标/*指针）；形参名不能当值用。多返回值 = 多个 out（状态返回 + 结果出参）。out 形参函数禁止内联；`@Fails` 失败路径不写出参。",
  ref: "出参形参修饰词（写在参数类型前）：读写——实参调用前必须已初始化。ABI 逐位等于 `T*` + `&x`。实参必须是可赋值左值。修饰词进签名：`f(out long)`、`f(ref long)`、`f(long)` 是三个函数（重载、接口实现比对都按修饰词区分）。",
  "#VERSION": "语言版本。可写 1 或 2，省略是 1。版本 2 启用 interface、implements、const、switch、for-in 和 64 位对象头；同一编译单元不能混用 1 和 2。",
  "#LINK": "跨文件调用白名单（写在调用方文件头）：`/` 通配全部，`/文件名.obr` 只允许该调用方。无 `#LINK` = 同一编译单元全见；内核互指白名单就是它的用例。",
  "#DYN": "本文件要动态装入头文件里声明的函数。不写参数。真正的函数体在 .lib 里，装入时再接上。",
  void: "无返回值。只能作函数返回类型，不能用来声明变量。",
  boolean: "布尔类型。字面量是 true 和 false。",
  byte: "8 位无符号八位组。不与其他数值隐式混算，缩窄或互转要显式转换。",
  short: "短整型。",
  int: "整型。能加宽成 long。",
  long: "长整型。十六进制若放得进 int，字面量仍是 int。",
  float: "单精度浮点。",
  double: "双精度浮点。浮点运算按二进制 64。",
  char: "单个字符，用单引号。可以加宽成 int 或 long。",
  string: "字符串，用双引号。`==` 比的是引用，`+` 是拼接。",
  true: "布尔真。",
  false: "布尔假。",
  null: "空引用。",
  undefined: "未定义值。",
  __zap__: "嵌入一段 ZAP。花括号里的行原样进入指令流，不按 Obr 解析。",
  array: "`array[元素]`。`new array[long](长度)` 在堆上分配。长度是负数时运行时停机。引用类型，没有下标越界检查以外的回收。",
  list: "`list[元素]`。`new list[元素]()`。`push` / `pop`。引用类型，没有垃圾回收。",
  set: "`set[元素]`。`new set[元素]()`。`has` / `add` / `remove`。不能用下标。",
  map: "`map[键, 值]`。`new map[键, 值]()`。`has` / `put` / `get` / `remove`。没有这个键时 `get` 停机。",
  span: "`span[T]` 两字切片值类型（元素位地址 + 元素个数），零分配、按结构体值语义传参/返回。`span[T](地址, 个数)` 构造（地址是指针或整数位址）；`s[i]`/`s[i] = v` 按元素值宽度（alignof：byte 8、short 16、int/char 32、long/float/double/指针 64 位）在八位组区访问；`s.sub(起, 个数)` 子切片；`.data`/`.count` 读两字（只读）。下标/子切片越界是失败值（code 1，try/?/throw 可接，未接住终止 rax = -code）。元素只收标量和指针；槽密度区（array/list/set/map）不用 span。",
  fn: "`fn(参数): 返回` 是函数指针类型，值 = 裸 64 位代码地址（ZIP 链接映像里是指令编号、原生映像里是位地址），不带闭包上下文。`&函数名` 取地址；`fptr(实参)` / `table[i](实参)` / `obj.cb(实参)` 间接调用；可作参数、返回值、字段、数组元素。空指针调用产生失败值（code 4），走 try/@Fails/未接住终止 rax=-code 的既有链。`@Fails fn(...)` 是可失败形：可以指向不可失败函数（取过地址的函数返回前把 r1 归零），反之编译拒绝。签名参与赋值/实参/重载/mangling；`out`/`ref` 形参的修饰词保留在签名里。签名只接受单字类型（结构体/span 传指针）。需要 `#VERSION 2`；跨映像传递（导入/导出、动态库、PIE）拒绝。绑定方法（闭包上下文）不支持——要上下文就显式传结构体指针。",
  "@Overwrite": "写在派生类方法前，声明覆盖基类同签名方法。基类链上必须有同签名方法（参数类型序列、返回类型完全一致），否则编译失败。需要 `#VERSION 2`。方法槽里有 `@Overwrite` 后，解析到该槽的调用按对象头 class ID 走方法表派发；没有覆盖的槽保持静态直呼，没有虚表开销。不能写在构造上。",
  "@Destruct": "标注析构方法：零参、`: void`、每类至多一个，不能同时 `@Overwrite`，不能写在构造上。需要 `#VERSION 2`。析构绑定所有权：只有 `new` 直接初始化的类变量是所有者；作用域退出和 `return` 时按 LIFO 析构（循环体是每轮作用域）。派生析构跑完自动链基类析构。任务被放弃时由 `__dtor_sweep` 清扫记录链完成析构。",
  "@Fails": "标注可失败函数，或写成 `@Fails fn(...)` 表示可失败函数指针类型。`throw 失败值;`、`try/catch`、`f(...)?` 都降级为早退和 goto。失败归宿：最近的 `try` → `catch` 绑定失败值；`@Fails` 函数 → 沿返回通道传给调用方（跨帧包一层原因）；都没有 → 终止，`rax = -状态`。不能标在析构上；接口实现的失败性必须与接口一致。可失败 fn 可以指向不可失败函数（取过地址的函数返回前把 r1 归零），不可失败 fn 不能收可失败函数地址。",
  "@Friend": "`@Friend(类名[, 类名...])` 写在类声明前（授权整类）或成员前（授权该成员）。被列出的类的方法可以访问对应 `private` 成员。friend 不继承，列出的必须是类。",
  "@Callfun": "`@Callfun(文件.obr)` 只允许列出的源文件调用本函数。`@Callfun(*)` 与不写一样；`@Callfun(!*)` 禁止用户代码调用。",
  fail: "内置失败值引用对象（`#VERSION 2`）。字段 `code: long`、`cause: fail`（原因链）、`note: string`。`fail.of(状态)` / `fail.of(状态, 备注)` 构造；同名局部变量可以遮蔽它。容器错误也是失败：下标越界 `code = 1`、空 `pop` `code = 2`、映射缺键 `code = 3`。",
  throw: "`throw 失败值;` 抛出失败。失败值原样出本帧；没有 `try` 也没有 `@Fails` 归宿时终止，`rax = -状态`。",
  try: "`try { ... } catch (fail e) { ... }`。接住最近的失败并绑定失败值；跳 `catch` 前析构被跳过的作用域。失败穿过 `await`（失败值随返回值通道走）。",
  catch: "`catch (fail e)` 绑定捕获的失败值（原样得到，含 `code` / `cause` / `note`）。",
  defer: "`defer 表达式;`（调用或赋值）：执行到这一句时登记进析构记录栈（合成记录），到作用域退出 / `return` / 失败传播 / 放弃清扫时按 LIFO 执行——和 `@Destruct` 对象共用同一条栈、同一逆序（后注册先执行），两者按注册顺序自然交错。循环体是每轮的作用域：每轮登记、每轮执行；没走到的语句不补跑。带 `defer` 的函数不能写 `goto`、不能内联。表达式在出口执行（读到的是出口时的值），`?` 与可失败操作拒绝（清扫路径没有失败归宿）。",
  assert: "`assert 表达式 [, \"消息\"];`：条件为假 = `panic`（带 file:line；消息进静态串表）。条件恒假的常量表达式编译期就报错；恒真也照常发运行时检查（assert 不剔除）。括号形 `assert (条件, \"消息\");` 同义。",
  panic: "`panic(\"消息\");`：不可恢复停机——消息连同 file:line 写 fd 2，然后停机。退出码两条口径：guest（`-pie` 映像，build-guest 给每个用户程序（含 /bin）的标记）按服务 28 交出退出码 255（= -1 的八位组口径；核上的普通 halt 固定成 0）；裸映像/纯 CPU 仿真（含内核自身）halt 后 `rax = -1`。与失败值分开：可恢复用失败值（`rax = -code`），panic 不返回、不跑 defer 与析构。实参必须是字符串字面量。",
  sizeof: "编译期内建：`sizeof(T)` 是类型 T 的存储跨度（槽粒度，单位位）——标量/指针/引用 64 位一槽，struct = 字段数×64，class =（对象头+字段数）×64（含对象头，`#VERSION 2` 有 1 字头）。`@Packed` 结构体 = 字段宽度和上取整到 8 位；union = 成员 sizeof 最大值。Sema 期折成 `long` 常量，零运行时。sizeof 是槽跨度：`byte` 的 sizeof 是 64。",
  offsetof: "编译期内建：`offsetof(T, 字段名)` 是字段的位偏移（单位位，class 含对象头）。T 限 struct/union/class，只接受直接字段名，嵌套两级相加；union 的成员全是 0。折成 `long` 常量。",
  alignof: "编译期内建：`alignof(T)` 是值在八位组区的自然宽度（单位位）：byte 8、short 16、int 32、char 32、boolean 8、long/float/double/指针/引用 64；struct/class 是各字段最大值，`@Packed` 结构体恒 8，union 是成员最大值。alignof 是值自然宽度：`byte` 的 alignof 是 8。",
};

const ZAP = {
  place: "`place rN, 整数` — 把整数写入寄存器。",
  add: "`add rD, rL, rR` — 精确整数相加。",
  sub: "`sub rD, rL, rR` — 精确整数相减。",
  mul: "`mul rD, rL, rR` — 精确整数相乘。",
  div: "`div rD, rL, rR` — 向 0 取商。除数为 0 时失败。",
  mod: "`mod rD, rL, rR` — 向 0 取余。除数为 0 时失败。",
  udiv: "`udiv rD, rL, rR` — 非负整数相除。除数为 0 时失败。",
  umod: "`umod rD, rL, rR` — 非负整数取余。除数为 0 时失败。",
  eq: "`eq rD, rL, rR` — 相等则为 1，否则为 0。",
  lt: "`lt rD, rL, rR` — 按数学整数比较小于。",
  le: "`le rD, rL, rR` — 小于或等于。",
  gt: "`gt rD, rL, rR` — 大于。",
  ge: "`ge rD, rL, rR` — 大于或等于。",
  and: "`and rD, rL, rR` — 无限补码按位与。",
  or: "`or rD, rL, rR` — 无限补码按位或。`or r, r, r` 即寄存器复制。",
  xor: "`xor rD, rL, rR` — 无限补码按位异或。",
  not: "`not rD, rS` — 按位取反，结果是 −rS−1。",
  shl: "`shl rD, rL, rR` — 左移。计数须在 0 至 63。",
  shr: "`shr rD, rL, rR` — 算术右移，保留符号。计数须在 0 至 63。",
  itof: "`itof rD, rS` — 整数换成最接近的有限二进制 64。",
  feq: "`feq rD, rL, rR` — 按二进制 64 判断相等。NaN 不相等，+0 与 −0 相等。",
  fadd: "`fadd rD, rL, rR` — 二进制 64 相加。非有限则失败。",
  fsub: "`fsub rD, rL, rR` — 二进制 64 相减。",
  fmul: "`fmul rD, rL, rR` — 二进制 64 相乘。",
  fdiv: "`fdiv rD, rL, rR` — 二进制 64 相除。除数位型为 0 时失败。",
  fpow: "`fpow rD, rL, rR` — 二进制 64 的幂。",
  fmod: "`fmod rD, rL, rR` — 二进制 64 取余，向零截断。",
  jz: "`jz rC, 编号` — rC 为 0 时跳到这段文本里的该编号。",
  jnz: "`jnz rC, 编号` — rC 不为 0 时跳转。",
  jmp: "`jmp rD` — 跳到 rD 里的编号。",
  link: "`link rD, 编号` — 把下一条编号写入 rD，再跳到该编号。",
  call: "汇编：裸 `call 名字` 展开成 `link r7`。`call rD, 编号` 与 link 相同。",
  ret: "汇编：裸 `ret` 展开成 `jmp r7`。`ret rD` 与 jmp 相同。",
  icall: "汇编：`icall 名字` 展开成 `link r6`。",
  iret: "汇编：`iret` 展开成 `jmp r6`。",
  halt: "该核心进入停止，不再取下一条。",
  inbox: "`inbox rF, rV` — 从入站队列取一个整数到 rV。取到则 rF 为 1，空则两者都为 0。",
  xchg: "`xchg rP, rD, rV` — 用 rV 的 8 个八位组，与扩展口 rP 按方向 rD 交换一次，结果写回 rV。",
  query: "`query rD, rS, rF, rI` — 把座位 rS 的字段 rF、下标 rI 读进 rD。",
  hertz: "`hertz rN, rH` — 把 rH 设为 rN 所指核心的 Hz。",
  metric: "`metric rD, rN, rK` — 读核心指标。0 是 Hz，1 是已完成条数。",
  chars: "汇编：把引号里的字符逐个写成字形。改写 r0，字形进入 r1 里已有的文本节点。",
  dwell: "`dwell rT` — 按毫秒等待。0 马上继续，最大 1000。等待时核心仍在执行。",
  mmap: "`mmap rD, rP, rH, rN` — 把扩展口句柄按页映射进线性位元，起始位地址写入 rD。客核心不能调用。",
  munmap: "`munmap rA, rN` — 卸下 mmap 返回的那一段。地址和长度必须与当时一致。",
  admit: "`admit rC, rA, rN` — 让一颗已停止的核心进入兼容任务。描述符 32 个八位组。",
  install: "`install rC, rA, rN` — 把一段程序映像装到另一颗已停止的核心。",
  schedule: "`schedule rC` — 请求调度一颗已停止、并且已经装入程序的核心。",
  slice: "`slice rN` — 本核心这一轮最多再执行 rN 条。0 表示直到 halt。",
  pass: "`pass rC, rV` — 把整数放进目标核心的空保持位。",
  take: "`take rF, rV` — 取出本核心的保持位。",
  svc: "`svc rS, rD` — 把服务号交给监督核，停在下一条。",
  bound: "`bound rC, rA, rN` — 划定目标核心可访问的位元范围。",
  gate: "`gate` — 当前核心成为监督核。",
  release: "`release rC` — 卸下另一颗已停止的核心。",
  yield: "`yield` — 停在下一条，寄存器保留。",
  core: "`core rD` — 正在执行的核心编号写入 rD。",
  fill: "`fill rD, rA, rN, rV` — 按页填写一段线性位元。",
  carry: "`carry rD, rA, rN, rB, rM, rV` — 在两段线性位元之间搬运。",
  capture: "`capture rC, rS` — 把已停止核心抄进槽。",
  restore: "`restore rC, rS` — 把槽放回已停止的核心。",
  attach: "`attach rD, rC, rA, rN` — 把动态库接到已停止核心的指令末尾。",
  lea: "`lea rD, rB, rI, 比例, 位移` — 有效地址。比例是 1、2、4、8，位移是 8 位。",
  "load.scale": "`load.scale rD, rB, rI, 比例, 位移` — 按比例从位地址读 64 位。基址低 3 位不是 0 时停机。",
  "store.scale": "`store.scale rS, rB, rI, 比例, 位移` — 按比例写 64 位。",
  "rsp.bias": "`rsp.bias` — 调用前把硬件栈减 8，使 rsp 按 16 个八位组对齐。只出现在原生映像里。",
  "rsp.restore": "`rsp.restore` — 返回前把硬件栈加 8。只出现在原生映像里。",
  "gpu.accel": "`gpu.accel rD, rOp, rA, rB, rC, rE` — 一条加速命令。rOp 是整数操作码，后四个寄存器是二进制 64。结果在 rD。",
  "gpu.clear": "`gpu.clear rP` — 把寄存器里的像素交给显卡 Clear。",
  "gpu.plot": "`gpu.plot rX, rY, rP` — 交给显卡 Plot。",
  "gpu.character": "`gpu.character rX, rY, rC, rF, rB` — 交给显卡 Character。",
  "gpu.box": "`gpu.box rD, rP, rX, rY, rW, rH, rF` — SpawnBox，新编号写入 rD。",
  "gpu.text": "`gpu.text rD, rP, rX, rY, rW, rH` — SpawnText，新编号写入 rD。",
  "gpu.align": "`gpu.align rN, rX, rY` — Align。",
  "gpu.paint": "`gpu.paint rN, rF, rB` — Paint。",
  "gpu.glyph": "`gpu.glyph rN, rC` — Glyph。",
  "gpu.drop": "`gpu.drop rN` — Drop。",
  "gpu.compose": "`gpu.compose` — Compose。",
  "gpu.present": "`gpu.present` — 交给显卡 Present。",
  "gpu.hertz": "`gpu.hertz rH` — 把 rH 设为显卡 Hz。",
  "gpu.metric": "`gpu.metric rD, rK` — 读显卡指标。0 是 Hz，1 是已完成条数。",
  "gpu.load": "`gpu.load rD, rA` — 把显存地址 rA 上的一个字节写入 rD。",
  "gpu.store": "`gpu.store rA, rV` — 把 rV 的低 8 位写到显存地址 rA。",
  "port.state": "`port.state rD, rP` — 把扩展口 rP 的状态写入 rD。",
  "port.char": "`port.char rD, rP, rI` — 读扩展口协议名的第 rI 个字符码。",
  "port.byte": "`port.byte rD, rP, rF, rI` — 读字段 rF 的第 rI 个字符码。0 协议，1 提供者，2 厂商。",
  "mem.hertz": "`mem.hertz rH` — 把 rH 设为内存 Hz。",
  "mem.metric": "`mem.metric rD, rK` — 读内存指标。0 是 Hz，1 是已完成条数。"
};

const LOAD = {
  bit: "1 位",
  octet: "8 位",
  16: "16 位",
  32: "32 位",
  64: "64 位",
  f32: "二进制 32 的补码",
  f64: "二进制 64 的补码"
};

for (const [width, label] of Object.entries(LOAD)) {
  ZAP[`load.${width}`] = `\`load.${width} rN, 地址\` — 按立即位地址读 ${label}进寄存器。`;
  ZAP[`store.${width}`] = `\`store.${width} rN, 地址\` — 把寄存器按 ${label}写到立即位地址。`;
  if (width !== "bit") {
    ZAP[`ldi.${width}`] = `\`ldi.${width} rD, rA\` — 按 rA 里的位地址读 ${label}进 rD。`;
    ZAP[`sti.${width}`] = `\`sti.${width} rS, rA\` — 把 rS 按 ${label}写到 rA 里的位地址。`;
  }
}

function lookupObr(word) {
  if (OBR[word]) return OBR[word];
  if (word.startsWith("@") && OBR[word.slice(1)]) return OBR[word.slice(1)];
  if (OBR["@" + word]) return OBR["@" + word];
  return null;
}

function lookupZap(word) {
  if (/^r[0-7]$/.test(word)) {
    const hardware = ["rax", "rdi", "rsi", "rdx", "rcx", "r8", "r9", "r10"][Number(word[1])];
    const role = ["返回值", "第 1 个整数参数", "第 2 个整数参数", "第 3 个整数参数", "第 4 个整数参数", "第 5 个整数参数", "第 6 个整数参数", "链接寄存器。第 7 个及以后的整数参数在软件栈上"];
    return `\`${word}\` 在原生映像里是 \`${hardware}\`，用作${role[Number(word[1])]}。ZAP 文本里仍只是 8 个通用寄存器之一。`;
  }
  if (word === "rsp") return "`rsp` — 硬件栈指针。原生映像入口把它设到界面区，调用时按 16 个八位组对齐。";
  if (word === "r11") return "`r11` — 原生映像的临时寄存器。绝对地址访存会先把地址放在这里。不对应 r0 至 r7。";
  return ZAP[word] || null;
}

const LIBRARY = {
  "obr::os::schedule": "`schedule(core)` — 请求调度一颗已停止、并且已经装入程序的核心。",
  "obr::os::slice": "`slice(count)` — 本核心每一轮最多执行这么多条。0 表示直到 halt。",
  "obr::os::pass": "`pass(core, value)` — 把整数放进目标核心的空保持位。",
  "obr::os::take": "`take(value)` — 取出本核心的保持位。取到返回 1，空则返回 0。",
  "obr::os::svc": "`svc(service)` — 把服务号交给监督核，停在下一条。回复写回返回值。",
  "obr::os::bound": "`bound(core, origin, length)` — 划定目标核心可访问的位元范围。监督核自己不受限制。",
  "obr::os::gate": "`gate()` — 当前核心成为监督核。",
  "obr::os::release": "`release(core)` — 卸下另一颗已停止的核心。",
  "obr::os::yield": "`yield()` — 停在下一条，寄存器保留。",
  "obr::os::dwell": "`dwell(milliseconds)` — 按毫秒等待。0 马上继续，最大 1000。",
  "obr::os::mmap": "`mmap(port, handle, length)` — 把扩展口上的句柄按页映射进线性位元。返回起始位地址。客核心不能调用。",
  "obr::os::munmap": "`munmap(address, length)` — 卸下 mmap 返回的那一段。",
  "obr::os::core": "`core()` — 正在执行的核心编号。",
  "obr::os::install": "`install(core, address, length)` — 把一段程序映像装到另一颗已停止的核心。",
  "obr::os::admit": "`admit(core, address, length)` — 让一颗已停止的核心进入兼容任务。描述符 32 个八位组。",
  "obr::os::hertz": "`hertz(core, hz)` — 设置另一颗核心的 Hz。",
  "obr::os::capture": "`capture(core, slot)` — 把已停止核心抄进 0 至 7 号槽。",
  "obr::os::restore": "`restore(core, slot)` — 把槽放回已停止的核心。不启动它。",
  "obr::os::attach": "`attach(core, address, length)` — 把动态库接到已停止核心的指令末尾。返回第一个导出的指令编号。",
  "obr::ui::present": "`present()` — 把已经画好的帧交给显卡。",
  "obr::ui::width": "`width()` — 已经发布的帧宽。",
  "obr::ui::height": "`height()` — 已经发布的帧高。",
  "obr::ui::text": "`text(...)` — 六参或七参。七参在字号步进上再加字距。",
  "obr::ui::rect": "`rect(x, y, w, h, fill, color)` — 画矩形。宽高为负由显卡拒绝。",
  "obr::font::draw": "`draw(color, text)` — 用已经选定的字体画一串字。",
  "obr::font::face": "`face(address, length, slot)` — 从内存里的字体文件打开一张脸。",
  "obr::math::abs": "`abs(n)` — 整数绝对值。参数和返回值同为 int 或 long。",
  "obr::math::min": "`min(a, b)` — 较小的整数。",
  "obr::math::max": "`max(a, b)` — 较大的整数。",
  "obr::math::clamp": "`clamp(n, lo, hi)` — 把整数夹进闭区间。",
  "memory::load64": "`load64(address)` — 按位地址读 64 位。",
  "memory::store64": "`store64(value, address)` — 按位地址写 64 位。",
  "memory::loadOctet": "`loadOctet(address)` — 按位地址读 8 位，结果是有符号扩展前的字节。比较前要与 255 相与。",
  "memory::storeOctet": "`storeOctet(value, address)` — 按位地址写 8 位。",
  "obr::atomic::load": "`load(p, order)` — 读 `volatile long*` 共享字（volatile 读）。order 是 MemoryOrder 常量（Acquire/Release/SeqCst，编译期标注）。运行时动作余量，见 README 余量清单。",
  "obr::atomic::store": "`store(p, value, order)` — 写 `volatile long*` 共享字（volatile 写）。单字 64 位对齐 store 原子是语义下限。",
  "obr::atomic::cas": "`cas(p, expect, value, order)` — 比较并交换，返回旧值。guest 经监督核信箱服务 84 序列化（64 位对齐；旧值 +320）；裸映像/动态库仍是停机桩。",
  "obr::atomic::fetchAdd": "`fetchAdd(p, delta, order)` — 原子加，返回旧值。guest 经监督核信箱服务 85 序列化（64 位对齐；旧值 +320）；裸映像/动态库仍是停机桩。",
  "obr::atomic::MemoryOrder": "内存序三档：Acquire = 丢本核读缓存后读；Release = 写后发布到主板；SeqCst = 两者叠加。不提供 relaxed。是编译期标注参数，不进运行时。",
  "memory::fence": "`fence()` — 内存栅栏：本核已写的交上主板 + 丢本核读缓存（release+acquire 全屏障，一档）。guest 发轻量 svc 86；裸映像/内核/固件走既有 flush 边界。",
  "obr::fmt::text": "`text(value, base, width, fill, align)` — 整数转文本：进制 2..36、最小宽度 0..256、填充码点 0..255、align 0 右/1 左。负数减号算在宽度里，右对齐补零在减号之后。失败值：1 进制、2 宽度、3 填充、5 对齐；用 try/?/@Fails 接，失败不写返回值。",
  "obr::fmt::format": "`format(spec, value)` — 简易格式串：文字原样抄，恰好一个 `%[0|-][宽度]d/i/x/X/o/b`，`%%` 是百分号本身；不支持正号、精度、多个转换。格式错失败值 4（宽度越界 2）。",
  "obr::fmt::pad": "`pad(text, width, fill, align)` — 把字符串补到 width 个码点（不按 UTF-8 八位组），fill 是填充码点、align 0 右/1 左；已经够宽不截断。宽度/填充/对齐越界分别是失败值 2/3/5。",
  "obr::fmt::hex": "`hex(value, digits)` — 十六进制文本，digits 是最小位数（补零），失败码同 `obr::fmt::text`。",
  "obr::fmt::dec": "`dec(value)` — 十进制文本，失败码同 `obr::fmt::text`。",
  "obr::fmt::bin": "`bin(value, digits)` — 二进制文本，digits 是最小位数（补零），失败码同 `obr::fmt::text`。",
  "obr::io::print": "`print(home, text)` — 追加字符串到 obr.print 的 4096 八位组缓冲；输出失败是失败值 1。函数体在 /lib/obr.io.zdll（#DYN）。",
  "obr::io::println": "`println(home, text)` — 追加字符串再加一个换行；输出失败是失败值 1。",
  "obr::io::printBytes": "`printBytes(home, span[byte])` — 追加一段八位组；负容量/输出失败是失败值 9/1。",
  "obr::io::flush": "`flush(home)` — 把 obr.print 缓冲里剩下的字节写到描述符 1；输出失败是失败值 1。",
  "obr::io::read": "`read(home, fd, offset, span[byte])` — 从描述符按块读，span.count 是容量，返回实际个数；内核状态非 0 时失败值是 `100 + 状态`（101..107）。",
  "obr::io::write": "`write(home, fd, offset, span[byte])` — 把 span 搬进窗口字节区再按块写，返回实际个数；内核状态非 0 时失败值是 `100 + 状态`（101..107）。",
  "obr::io::writeAll": "`writeAll(home, fd, offset, span[byte])` — 反复写直到写完或没有进展；返回总个数，没有进展是失败值 9。",
  "obr::io::writeText": "`writeText(home, fd, offset, text)` — 把字符串按 UTF-8 编进窗口字节区再写，返回八位组数；编码或容量错是失败值 9。",
  "obr::io::lineOpen": "`lineOpen(home, fd)` — 分配一份行读状态（5 个字 + 4096 八位组缓存），从偏移 0 开始；分配失败是失败值 2。用完交给 lineClose。",
  "obr::io::lineClose": "`lineClose(home, state)` — 释放 lineOpen 的状态块。",
  "obr::io::readLine": "`readLine(home, state, span[byte] line, out long used)` — 读一行到 line（容量 = .count），去掉行尾 \\n 和紧邻的 \\r；0 = 一行、1 = 末尾残行；失败值 9 参数/容量、10 行太长（前缀不回退）、101..107 设备状态。失败路径不写 used。",
  "obr::io::lineEnd": "`lineEnd(span[byte] buf, used)` — 纯函数，在前 used 个八位组里找第一个换行，返回下标；没有或 used 越界是 -1。",
  "obr::io::lineFirst": "`lineFirst(span[byte] buf, used, out long consumed)` — 纯函数，交出第一行（去掉 \\n 和紧邻 \\r），consumed 包括换行；没有换行失败值 8、used 越界 9。返回的 span 指向 buf 本身。",
  "obr::oct::zero": "`zero(span[byte])` / `zero(addr, count)` — memset(0)，返回清零的八位组数；旧 (地址, 个数) 形态转调 span 版。不失败。",
  "obr::oct::eq": "`eq(span[byte], span[byte])` / `eq(a, b, count)` — memcmp：相同 1、不同 0、长度不齐 0；旧的字符串形态 `eq(addr, count, string)` 仍按码点比较。"
};

/* M-G：端序原语（obr.oct）。单参 = get，双参 = put；实现用乘除不用移位。 */
for (const width of [16, 32, 64]) {
  LIBRARY[`obr::oct::le${width}`] =
    `le${width}(地址[, 值]) — 小端端序原语（低位在前）。单参读回值，双参把值写进八位组序列；地址是位地址、相邻八位组隔 8 位。与 packed 结构体字段访问同一字节密度口径。`;
  LIBRARY[`obr::oct::be${width}`] =
    `be${width}(地址[, 值]) — 大端端序原语（高位在前）。单参读回值，双参把值写进八位组序列；地址是位地址、相邻八位组隔 8 位。与 packed 结构体字段访问同一字节密度口径。`;
}

function lookupLibrary(word) {
  return LIBRARY[word] || null;
}

function inZapBlock(document, line) {
  if (document.languageId === "zap") return true;
  let inside = false;
  for (let i = 0; i <= line; i += 1) {
    const text = document.lineAt(i).text;
    if (!inside && /^\s*__zap__\b/.test(text)) {
      if (i === line) return false;
      inside = true;
      continue;
    }
    if (inside && text.trim() === "}") {
      if (i === line) return false;
      inside = false;
    }
  }
  return inside;
}

module.exports = {
  lookupObr,
  lookupZap,
  lookupLibrary,
  inZapBlock
};
