"use strict";

// 只列语言本身的操作与编译器内建值类型。标准库签名、参数及说明始终取自项目使用的 .mr；
// 只有 memory::* 这类位于硬件目录、不一定随项目头文件加载的指令声明在此提供只读兜底文档。
const keywordDocs = {
  deRfun: "声明函数或方法。参数先写类型，再写名字；返回类型在冒号之后。",
  import: "使模块声明在编译期可见。例：import obr.fs.file; 或 import obr.fs.*; 版本约束：import 模块 @ \">=1.0.0\";",
  new: "在堆上分配对象或集合：new 类名(参数)、new array[T](n)、new list[T]()、new map[K, V]()。",
  in: "for-in 遍历语法：for (类型 名字 in 集合或字符串)。",
  namespace: "命名空间块，可嵌套、重复打开；限定名用 :: 连接，如 obr::text::from。namespace 只能写在文件或 namespace 顶层。",
  using: "静态名称解析：using ns::name; 引入单个名字，using namespace ns; 引入整个命名空间，using Alias = Type; 声明类型别名。只写在文件或 namespace 顶层。",
  "using namespace": "把目标命名空间的名字加入当前作用域的候选查找。多个目标按重载或歧义规则判定，不改变符号全限定名。",
  class: "引用类型；类名本身就是指针。类在堆上分配，可单继承、实现接口并声明方法。",
  interface: "接口方法只声明签名，使用 implements 实现。要求语言版本 2。",
  implements: "类声明接口实现：class C implements I1, I2 { ... }。",
  struct: "值类型，整值赋值、传参与返回按值复制。",
  union: "成员共享起始地址；读取时按该成员类型解释位模式。",
  enum: "底层类型为 int/long/ushort/uint/ulong，成员写作 类型::名字。",
  public: "可见性修饰。成员缺省 public；public 也可以写在顶层函数、常量和类型声明前。",
  private: "私有成员只允许声明类型自身的方法访问；@Friend 可授权其它类。.mr 的 private 声明不导出给导入方。",
  export: "导出函数、常量或类型；导出函数会写入动态库符号。",
  static: "局部静态变量只在第一次执行到声明时赋初值；也可作为字段/方法修饰前缀。",
  const: "const T* 表示指向只读值的指针；const 类型 名字 = 初值; 声明编译期常量。",
  volatile: "修饰指针。解引用产生真实的易失访存，不保证原子性。",
  out: "只写出参。实参必须是可寻址的左值，调用处不再写 out。",
  ref: "按引用读写已初始化的实参，调用处传入可赋值的左值。",
  var: "显式类型声明，例如 var[list[string]] names = new list[string](); 或元组解构 var (a, b) = expr;。",
  async: "异步函数修饰；async 函数内才能写 await。",
  await: "仅用于 async 函数，等待调用完成后让出当前核心。",
  defer: "在作用域退出时逆序执行登记的调用或赋值（与析构共用出口序）。",
  assert: "assert 条件 [, \"消息\"]; 条件为假时 panic；消息必须是字符串字面量。",
  panic: "panic(\"消息\"); 不可恢复停机，消息连同源位置写入诊断。",
  try: "try { ... } catch (fail e) { ... } 接住失败值（code/cause/note）。",
  catch: "catch (fail e) 绑定失败值对象；失败值由 ?、throw 或可失败调用产生。",
  throw: "抛出失败值，按最近 try → @Fails → 未接住终止的归宿链处理。",
  fail: "内置失败值类型/对象，字段 code: long、cause: fail、note: string；fail.of(状态[, 备注]) 构造。",
  fn: "函数指针类型 fn(参数类型): 返回类型，值为裸 64 位代码地址；可失败形 @Fails fn(...)。使用 &函数名 取地址。",
  closure: "闭包类型 closure(参数类型): 返回类型，值为两字（代码入口 + 环境指针）；需要 #VERSION 2 与 ZCP3/ZBIN 后端。",
  lambda: "lambda(参数): 返回 { ... } 闭包表达式，隐式按值捕获外层局部；可写 @Fails lambda(...)。",
  ushort: "16 位无符号整数；无符号间只允许安全加宽，无后缀字面量可按目标范围适配，U 后缀为 uint。",
  uint: "32 位无符号整数；字面量后缀 U。",
  ulong: "64 位无符号整数；字面量后缀 UL/LU/ULL；usize 与 ulong 是同一类型。",
  usize: "与 ulong 相同的 64 位无符号类型（同类型、同重载、同 mangle）。",
  isize: "与 long 相同的 64 位有符号类型（同类型、同重载、同 mangle）。",
  float: "既有二进制 64 浮点类型（float/double 均按 binary64 存储）。",
  double: "既有二进制 64 浮点类型。另有真 IEEE binary32 的 float32 与 binary128 的 long double。",
  float32: "真 IEEE binary32 单精度浮点类型；字面量后缀 F32/f32；只在 ZCP3/ZBIN 后端支持。",
  long: "64 位有符号整数（isize 等价于 long），字面量可写 0L；long double 是两个记号组成的 binary128 类型，后缀 LD/ld。",
  int: "32 位有符号整数。",
  short: "16 位有符号整数。",
  byte: "8 位无符号八位组；与其他数值混合运算时需要显式转换。",
  boolean: "布尔值 true 或 false。",
  char: "单个 Unicode 标量。char 与 string 相加得到字符串。",
  string: "不可变 Unicode 标量序列；length 和 sub 使用标量而非 UTF-8 字节。",
  void: "无返回值类型。",
  array: "array[T] 是堆上集合（new array[T](n)）；array[T, N] 是内联定长数组值类型，N 为正整数字面量。",
  list: "可增长列表：new list[T]()。支持 push、pop 和下标。",
  map: "键值映射：new map[K, V]()。读取不存在的键会失败，可先 has。",
  set: "不重复集合：new set[T]()。没有下标操作。",
  span: "span[T] 是两字切片值类型（元素位地址 + 元素个数）：span[T](地址, 个数)，不复制载荷；支持 data/count 字段与 sub。",
  tuple: "tuple[T1, T2, ...] 是至少两个元素的内联元组值类型；字面量 (a, b)，下标 t[i] 只接受编译期常量，可用 var (a, b) = expr; 解构。",
  Option: "Option[T] 是编译器内建泛型值类型：Some(v)/None（some/none，或 Option[T]::Some/None）；支持 isSome/isNone/unwrap/unwrapOr。",
  Result: "Result[T, E] 是编译器内建泛型值类型：Ok(v)/Err(e)（ok/err，或 Result[T, E]::Ok/Err）；支持 isOk/isErr/unwrap/unwrapOr/unwrapErr/unwrapErrOr。",
  complex: "complex[T] 是内联二分量值类型，T 接受 float32/float/double/long double；complex[T](re, im) 或 complex[T](re) 构造，字段 re/im，方法 conj/real/imag。",
  fixed: "fixed[F] 是有符号 64 位原始值的 Q(63-F).F 定点标量（F 为 0..31 整数字面量）；fixed[F](expr) 或 (fixed[F])expr 构造，fromRaw/raw 读写原始值。",
  vector: "vector[T, N] 是连续 lane 的内联向量值类型；N 为 2..16 正整数，vector[T, N](e0, ..., eN-1) 或单标量广播构造，支持 v[i]。",
  some: "some(v) 按 v 推断 Option[T] 并构造 Some；没有同名用户函数时作为内建构造入口。",
  none: "none[T]() 构造 Option[T]::None；没有同名用户函数时作为内建构造入口。",
  ok: "ok[T, E](v) 构造 Result[T, E]::Ok(v)；没有同名用户函数时作为内建构造入口。",
  err: "err[T, E](e) 构造 Result[T, E]::Err(e)；没有同名用户函数时作为内建构造入口。",
  Fails: "标注可失败函数、构造、接口方法、函数指针/闭包或 lambda；用 try/catch、? 传播并保留失败值通道。",
  Packed: "结构体按字段自然宽度紧密排列，不插入填充（只能写在 struct 声明前）。",
  Overwrite: "声明覆盖同签名的基类方法（只能写在类方法前，需要 #VERSION 2）。",
  Destruct: "作用域退出时调用的无参 void 析构方法（只能写在类方法前，每类至多一个）。",
  Friend: "允许指定类访问私有成员，写在类声明或成员前：@Friend(ClassName[, ...])。",
  Callfun: "限制可调用此函数的源文件：@Callfun(file.obr, ...)、@Callfun(*) 或 @Callfun(!*)；只能写在函数或方法前。",
  fallthrough: "switch 中显式落入下一段分支；非空 case 默认自动跳出。",
  switch: "按整数、枚举或 string 选择子分支；最多一个 default。",
  case: "switch 分支标签；常量需匹配选择子类型且不能重复。",
  default: "switch 的默认分支；最多一个。",
  if: "条件分支语句。", else: "条件分支的否则分支。", while: "条件循环语句。", for: "计数循环或 for-in 遍历语句。",
  break: "跳出最近的循环或 switch。", continue: "进入下一次循环迭代（先执行步进）。", goto: "跳转到同函数内的标号。",
  return: "从函数返回值（无返回值函数直接 return;）。", true: "布尔真值。", false: "布尔假值。", null: "空引用/空指针字面量。",
  undefined: "未定义值；可赋给基础类型，未初始化局部变量按 0 处理。"
};


const words = new Set(("deRfun import export namespace using class interface implements struct union enum public private static const var " +
  "if else while for in switch case default fallthrough break continue goto return async await try catch throw defer assert panic " +
  "new true false undefined null out ref volatile fn closure lambda void fail int long short ushort uint ulong usize isize float double float32 boolean byte string char " +
  "array list map set span tuple Option Result complex fixed vector __zap__").split(" "));

const snippets = {
  deRfun: "deRfun ${1:name}(${2}): ${3:void} {\n\t$0\n}",
  import: "import ${1:obr.};$0",
  namespace: "namespace ${1:name} {\n\t$0\n}",
  using: "using ${1:namespace}::${2:name};$0",
  usingAlias: "using ${1:Alias} = ${2:Type};$0",
  for: "for (int ${1:i} = 0; $1 < ${2:count}; $1++) {\n\t$0\n}",
  if: "if (${1:condition}) {\n\t$0\n}",
  try: "try {\n\t$1\n} catch (fail ${2:err}) {\n\t$0\n}",
  struct: "struct ${1:Name} {\n\t$0\n}",
  class: "class ${1:Name} {\n\t$0\n}",
  lambda: "lambda(${1:long x}): ${2:long} {\n\t$0\n}",
  __zap__: "__zap__ {\n\t$0\n}"
};
// 针对常用上下文提供更贴近当前语法的片段。
snippets["using namespace"] = "using namespace ${1:namespace};$0";
snippets["var tuple"] = "var (${1:a}, ${2:b}) = ${3:expr};$0";

const directives = {
  "#": { VERSION: "VERSION ${1|2,1|}", DYN: "DYN", LINK: "LINK /${1:file.obr}" },
  "@": { Fails: "Fails", Packed: "Packed", Overwrite: "Overwrite", Destruct: "Destruct", Friend: "Friend(${1:Type})", Callfun: "Callfun(${1:*})" }
};

function param(detail) {
  const match = /^(.*\S)\s+([A-Za-z_]\w*)$/.exec(detail);
  return match
    ? { detail, name: match[2], type: match[1] }
    : { detail, name: detail.replace(/[^A-Za-z_0-9]/g, "") || "value", type: "" };
}
function routine(name, args, type, doc, kind = "method", extra = {}) {
  const params = args.map(param);
  return { name, kind, params, type, detail: `${name}(${args.join(", ")}): ${type}`, doc, ...extra };
}
function ownerRoutine(owner, name, args, type, doc, kind = "function") {
  const item = routine(name, args, type, doc, kind);
  return { ...item, owner, full: `${owner}::${name}`, detail: `${owner}::${item.detail}` };
}

const intrinsics = [
  routine("length", ["collection value"], "int", "返回集合元素数、元组/定长数组/向量长度或字符串的 Unicode 标量数。", "function"),
  routine("sizeof", ["type T"], "long", "编译期存储跨度，单位为位。", "function"),
  routine("alignof", ["type T"], "long", "编译期自然对齐宽度，单位为位。", "function"),
  routine("offsetof", ["type T", "field name"], "long", "字段相对起点的位偏移，单位为位。", "function"),
  routine("some", ["T value"], "Option[T]", "按实参推断 Option[T] 并构造 Some；没有同名用户函数时作为内建构造入口。", "function", { constructor: "Option" }),
  routine("none", [], "Option[T]", "构造 Option[T]::None；需要显式类型实参，例如 none[long]()。", "function", { constructor: "Option" }),
  routine("ok", ["T value"], "Result[T, E]", "构造 Result[T, E]::Ok(v)；没有同名用户函数时作为内建构造入口。", "function", { constructor: "Result" }),
  routine("err", ["E error"], "Result[T, E]", "构造 Result[T, E]::Err(e)；没有同名用户函数时作为内建构造入口。", "function", { constructor: "Result" })
];

function typeArgs(type) {
  const open = type.indexOf("[");
  const close = type.lastIndexOf("]");
  if (open < 0 || close <= open) return [];
  const body = type.slice(open + 1, close);
  let depth = 0;
  let start = 0;
  const args = [];
  for (let i = 0; i <= body.length; i++) {
    if (i === body.length || (!depth && body[i] === ",")) { args.push(body.slice(start, i).trim()); start = i + 1; }
    else if ("[(".includes(body[i])) depth++;
    else if ("])".includes(body[i])) depth--;
  }
  return args;
}
function typeBase(type) {
  const open = type.indexOf("[");
  return (open < 0 ? type : type.slice(0, open)).trim();
}
function builtinMembers(type) {
  const clean = (type || "").replace(/\s+/g, " ").trim();
  if (clean === "string") return [routine("sub", ["int start", "int count"], "string", "从 start 开始复制 count 个 Unicode 标量。")];
  if (clean === "fail") return [
    { name: "code", kind: "field", type: "long", detail: "long code", doc: "失败状态码；try/catch 的 fail 对象字段。" },
    { name: "cause", kind: "field", type: "fail", detail: "fail cause", doc: "原因链，指向下层失败值或 null。" },
    { name: "note", kind: "field", type: "string", detail: "string note", doc: "构造时附带的说明字符串，可为空引用。" }
  ];
  if (!clean.includes("[")) return undefined;
  const args = typeArgs(clean);
  const base = typeBase(clean);
  if (base === "list") {
    const value = args[0] || "T";
    return [
      routine("push", [`${value} value`], "void", "追加一个元素。"),
      routine("pop", [], value, "移出并返回末项。空列表失败，code 2。")
    ];
  }
  if (base === "span") {
    const value = args[0] || "T";
    return [
      { name: "data", kind: "field", type: "long", detail: "long data", doc: "只读，起始位地址。" },
      { name: "count", kind: "field", type: "long", detail: "long count", doc: "只读，元素个数。" },
      routine("sub", ["long start", "long count"], clean.includes(" ") ? clean : `span[${value}]`, "创建子切片，不复制底层数据；越界失败 code 1。")
    ];
  }
  if (base === "set" || base === "map") {
    const key = args[0] || "K";
    const value = base === "map" ? (args[1] || "V") : key;
    const methods = [
      routine("has", [`${key} key`], "boolean", "是否含有该键/元素。"),
      routine("remove", [`${key} key`], "void", "删除该键/元素；不存在时不做操作。")
    ];
    if (base === "set") methods.push(routine("add", [`${key} value`], "void", "插入不重复的元素。"));
    else methods.push(routine("get", [`${key} key`], value, "读出该键的值。缺键失败，code 3。"),
      routine("put", [`${key} key`, `${value} value`], "void", "插入或更新键值。"));
    return methods;
  }
  if (base === "Option" && args.length >= 1) {
    const T = args[0];
    return [
      routine("isSome", [], "boolean", "是否为 Some 值。"),
      routine("isNone", [], "boolean", "是否为 None（未初始化 Option 的默认 tag 也是 None）。"),
      routine("unwrap", [], T, "取出 Some 的载荷；None 走失败值 code 5。"),
      routine("unwrapOr", [`${T} default`], T, "Some 返回载荷，None 返回 default；default 在调用时求值。")
    ];
  }
  if (base === "Result" && args.length >= 2) {
    const [T, E] = args;
    return [
      routine("isOk", [], "boolean", "是否为 Ok 值。"),
      routine("isErr", [], "boolean", "是否为 Err 值（未初始化 Result 的 tag 0 既非 Ok 也非 Err）。"),
      routine("unwrap", [], T, "取出 Ok 的载荷；Err 走失败值 code 6。"),
      routine("unwrapOr", [`${T} default`], T, "Ok 返回载荷，Err 返回 default。"),
      routine("unwrapErr", [], E, "取出 Err 的载荷；Ok 走失败值 code 7。"),
      routine("unwrapErrOr", [`${E} default`], E, "Err 返回载荷，Ok 返回 default。")
    ];
  }
  if (base === "complex" && args.length >= 1) {
    const T = args[0];
    return [
      { name: "re", kind: "field", type: T, detail: `${T} re`, doc: "复数实部分量，可读写。" },
      { name: "im", kind: "field", type: T, detail: `${T} im`, doc: "复数虚部分量，可读写。" },
      routine("conj", [], clean, "返回共轭复数（虚部取反）。"),
      routine("real", [], T, "返回实部分量。"),
      routine("imag", [], T, "返回虚部分量。")
    ];
  }
  if (base === "fixed" && args.length >= 1) {
    return [routine("raw", [], "long", "返回 fixed 的原始 64 位有符号整数值。")];
  }
  return undefined;
}

// Option/Result 的变体构造、fixed 的静态 fromRaw；由 query 在 :: 右侧使用。
function staticMembers(type) {
  const clean = (type || "").replace(/\s+/g, " ").trim();
  if (!clean.includes("[")) return undefined;
  const args = typeArgs(clean);
  const base = typeBase(clean);
  if (base === "Option" && args.length >= 1) {
    const T = args[0];
    return [
      { name: "Some", kind: "enumMember", owner: clean, full: `${clean}::Some`, type: clean,
        params: [param(`${T} value`)], detail: `${clean}::Some(${T} value)`, doc: "构造 Option 的 Some 变体。" },
      { name: "None", kind: "enumMember", owner: clean, full: `${clean}::None`, type: clean,
        params: [], detail: `${clean}::None`, doc: "Option 的 None 变体。" }
    ];
  }
  if (base === "Result" && args.length >= 2) {
    const [T, E] = args;
    return [
      { name: "Ok", kind: "enumMember", owner: clean, full: `${clean}::Ok`, type: clean,
        params: [param(`${T} value`)], detail: `${clean}::Ok(${T} value)`, doc: "构造 Result 的 Ok 变体。" },
      { name: "Err", kind: "enumMember", owner: clean, full: `${clean}::Err`, type: clean,
        params: [param(`${E} error`)], detail: `${clean}::Err(${E} error)`, doc: "构造 Result 的 Err 变体。" }
    ];
  }
  if (base === "fixed" && args.length >= 1) {
    return [
      { name: "fromRaw", kind: "method", owner: clean, full: `${clean}::fromRaw`, type: clean,
        params: [param("long raw")], detail: `${clean}::fromRaw(long raw): ${clean}`,
        doc: "直接以原始 64 位有符号整数构造 fixed[F]。" }
    ];
  }
  return undefined;
}

// 硬件指令声明头（ZerOS-PRO/Hardware/Memory/memory.mr）与 lib/obr/sys/oct.mr、
// lib/obr/sys/atomic.mr 暴露在 memory 命名空间下的准确签名。
const memorySymbols = [
  ownerRoutine("memory", "alloc", ["long bytes"], "byte*", "从显式 DATA 堆申请按字节计数的块；成功返回至少 16 字节对齐且清零的载荷。bytes <= 0、超限或堆耗尽返回 null（不 halt）。仅可执行映像和驱动支持。"),
  ownerRoutine("memory", "free", ["byte* block"], "long", "释放 memory::alloc 返回的载荷。null 是无害空操作；成功返回 0，未对齐/非法/重复释放/块头块尾损坏返回 -22。只回收显式块，不回收自动对象。"),
  ownerRoutine("memory", "loadOctet", ["long address"], "long", "从位地址读取一个八位组。地址是位地址，相邻八位组隔 8 位。"),
  ownerRoutine("memory", "load16", ["long address"], "long", "从位地址读取 16 位值。"),
  ownerRoutine("memory", "load32", ["long address"], "long", "从位地址读取 32 位值。"),
  ownerRoutine("memory", "load64", ["long address"], "long", "从位地址读取 64 位值。"),
  ownerRoutine("memory", "loadFloat32", ["long address"], "long", "读取 32 位浮点位的指令声明（返回 long 位型）。"),
  ownerRoutine("memory", "loadFloat64", ["long address"], "double", "从位地址读取二进制 64 位浮点值。"),
  ownerRoutine("memory", "storeOctet", ["long value", "long address"], "void", "向位地址写入 value 的低 8 位。"),
  ownerRoutine("memory", "store16", ["long value", "long address"], "void", "向位地址写入 16 位值。"),
  ownerRoutine("memory", "store32", ["long value", "long address"], "void", "向位地址写入 32 位值。"),
  ownerRoutine("memory", "store64", ["long value", "long address"], "void", "向位地址写入 64 位值。"),
  ownerRoutine("memory", "storeFloat32", ["long value", "long address"], "void", "写入 32 位浮点位型。"),
  ownerRoutine("memory", "storeFloat64", ["double value", "long address"], "void", "向位地址写入二进制 64 位浮点值。"),
  ownerRoutine("memory", "hertz", ["long hertz"], "void", "设置内存频率计数声明的目标 Hz；ZCP3 后端用 DATA 软件影子状态模拟，接受 1..1000000000，默认 100000000 Hz。"),
  ownerRoutine("memory", "metric", ["long kind"], "long", "读取内存影子指标（ZCP3）：metric(0) 返回 Hz，metric(1) 返回累计访问数，其他 kind 返回 -1 且不递增。"),
  ownerRoutine("memory", "move", ["long to", "long from", "long count"], "long", "一条指令把 count 个八位组从 from 搬到 to（位地址，相邻八位组隔 8 位）。count 为 0 返回 0；为负或大于 268435456 返回 -22 且不写存储；成功返回搬完的个数。"),
  ownerRoutine("memory", "moveBytes", ["long to", "long from", "long count"], "long", "move 的字节 u64 地址版本；编译器先检查 0..2^60-1 再折成 memory::move 的位地址，越界返回 -22，不新增 CPU 指令。"),
  ownerRoutine("memory", "spread", ["long cells", "long attrs", "long src", "long attr", "long count"], "long", "把 src 起的 count 个八位组展开为 cells 上的 32 位格子和 attrs 上的 64 位属性；count 为 0 返回 0，为负/超限返回 -22。"),
  ownerRoutine("memory", "repeat", ["long to", "long value", "long count"], "long", "把 value 的低 8 位写到 to 起的 count 个八位组；count 为 0 返回 0，为负/超限返回 -22。"),
  ownerRoutine("memory", "span", ["long address", "long count", "long low", "long high"], "long", "从 address 起数连续落在 low..high 闭区间内的八位组，最多 count 个，返回个数；非法范围/个数返回 -22。"),
  ownerRoutine("memory", "scan", ["long address", "long count", "long mode", "long state"], "long", "按 mode（0..7）扫一段八位组；mode 0 数行、1 数词、2 最长行、3 UTF-8 标量、4 不可打印、5 指定字节、6 前缀/分隔符、7 组合状态缓冲。非法个数/模式返回 -22。"),
  ownerRoutine("memory", "scanv", ["long address", "long count", "long state", "long needle"], "long", "一次扫描更新 12 个 64 位字状态（行/词/最长行/UTF-8 标量/不可打印/needle 等）；成功返回 0，非法 UTF-8 返回 -22，计数越界返回 -75。"),
  ownerRoutine("memory", "compare", ["long left", "long right", "long count"], "long", "按无符号八位组字典序比较两段 count 个八位组：left 小返回 -1，等返回 0，大返回 1；非法个数返回 -22。"),
  ownerRoutine("memory", "sum16", ["long address", "long count", "long seed"], "long", "RFC1071 单补码 16 位累加器，按大端 16 位字累加到无符号 64 位 seed，返回折叠后的 0..65535；count 为 0 返回 fold16(seed)，非法个数返回 -22。"),
  ownerRoutine("memory", "copy", ["span[byte] from", "span[byte] to"], "long", "copy 包装层的 span 形态，实现位于 lib/obr/sys/oct.mr；按八位组区复制。"),
  ownerRoutine("memory", "fill", ["span[byte] buf", "long octet"], "long", "填充 span[byte] 为指定八位组，返回处理的八位组数（lib/obr/sys/oct.mr 包装层）。"),
  ownerRoutine("memory", "eq", ["span[byte] a", "span[byte] b"], "long", "比较两个 span[byte]：相同返回 1，不同返回 0，长度不齐也是 0（lib/obr/sys/oct.mr 包装层）。"),
  ownerRoutine("memory", "fence", [], "void", "当前地址空间的全序内存栅栏，对应 ZCP3 fence 指令；声明位于 lib/obr/sys/atomic.mr。")
];

const builtinNamespaces = {
  memory: memorySymbols
};
for (const [owner, items] of Object.entries(builtinNamespaces)) {
  for (const item of items) item.owner = owner;
}

const zap = {
  move: "move r结果, r目标位址, r源位址, r字节数",
  repeat: "repeat r结果, r目标位址, r值, r字节数",
  spread: "spread r结果, r格子, r属性, r源, r属性值, r个数",
  scan: "scan r结果, r地址, r个数, r模式, r状态",
  span: "span r结果, r地址, r个数, r下界, r上界",
  scanv: "scanv r结果, r地址, r个数, r状态, r目标字节",
  compare: "compare r结果, r左位址, r右位址, r字节数",
  sum16: "sum16 r结果, r地址, r字节数, r初始和",
  prod: "prod r结果, r目标, r左, r右, r字数",
  mac: "mac r结果, r目标, r标量, r源, r字数",
  wxor: "wxor r结果, r目标, r源, r字数",
  "gpu.accel": "gpu.accel r结果, r操作, rA, rB, rC, rD",
  platform: "platform rD, rA, rB, 0, 0, selector — 仅监督态；D 返回结果，A 指向 B 个 u64 参数字，I 为 u32（组号 << 16 | 操作号）。",
  lea: "lea r目的, r基址, 位移", aidx: "aidx r结果, r数组, r下标",
  place: "place r目的, 立即数", call: "call 标号", ret: "ret", halt: "halt",
  jmp: "jmp 目标", jz: "jz r条件, 标号", jnz: "jnz r条件, 标号",
  yield: "yield", dwell: "dwell r毫秒"
};
for (const [i, name] of ["rax", "rdi", "rsi", "rdx", "rcx", "r8", "r9", "r10"].entries()) zap[`r${i}`] = `r${i} → ${name}`;
module.exports = { keywordDocs, words, snippets, directives, intrinsics, typeArgs, builtinMembers, staticMembers, builtinNamespaces, zap };
