"use strict";

// 只列语言本身的操作。标准库签名、参数及说明始终取自项目使用的 .mr。
const keywordDocs = {
  deRfun: "声明函数或方法。参数先写类型，再写名字；返回类型在冒号之后。",
  import: "使模块声明在编译期可见。例：import obr.fs.file; 或 import obr.fs.*;",
  namespace: "限定名用 :: 连接，如 obr::text::from。",
  class: "引用类型。#VERSION 2 支持单继承、虚方法和接口。",
  struct: "值类型，整值赋值、传参与返回按值复制。",
  interface: "接口方法只声明签名，使用 implements 实现。要求语言版本 2。",
  union: "成员共享起始地址；读取时按该成员类型解释位模式。",
  enum: "底层类型为 int 或 long，成员写作 类型::名字。",
  out: "只写出参。实参必须是可寻址的左值；调用处不再写 out。",
  ref: "按引用读写已初始化的实参，调用处传入可赋值的左值。",
  var: "显式类型声明，例如 var[list[string]] names = new list[string]();",
  defer: "在作用域退出时逆序执行登记的调用或赋值。",
  await: "仅用于 async 函数，调用完成后让出当前核心。",
  fn: "函数指针类型 fn(参数类型): 返回类型。使用 &函数名 取地址。",
  span: "连续位地址上的切片，保存 data 与 count，不复制载荷。",
  array: "定长数组：new array[T](n)。下标从 0 开始。",
  list: "可增长列表：new list[T]()。支持 push、pop 和下标。",
  map: "键值映射：new map[K,V]()。读取不存在的键会失败，可先 has。",
  set: "不重复集合：new set[T]()。没有下标操作。",
  string: "不可变 Unicode 标量序列；length 和 sub 使用标量而非 UTF-8 字节。",
  char: "单个 Unicode 标量。char 与 string 相加得到字符串。",
  byte: "8 位无符号八位组；与其他数值混合运算时需要显式转换。",
  long: "64 位有符号整数；long 字面量可写 0L。",
  int: "32 位有符号整数。", short: "16 位有符号整数。",
  boolean: "布尔值 true 或 false。",
  volatile: "修饰指针。解引用产生真实的易失访存，不保证原子性。",
  Fails: "标注可失败函数、构造或函数指针。用 try/catch 处理或用 ? 传播。",
  Packed: "结构体按字段的自然值宽紧密排列，不插入填充。",
  Overwrite: "声明覆盖同签名的基类方法。", Destruct: "作用域退出时调用的无参 void 析构方法。",
  Friend: "允许指定类访问私有成员。", Callfun: "限制可调用此函数的源文件。"
};
const words = new Set(("deRfun import export namespace class interface implements struct union enum public private static const var " +
  "if else while for in switch case default fallthrough break continue goto return async await try catch throw defer assert panic " +
  "new true false undefined null out ref volatile fn void fail int long short float double boolean byte string char array list map set span __zap__").split(" "));
const snippets = {
  deRfun: "deRfun ${1:name}(${2}): ${3:void} {\n\t$0\n}",
  import: "import ${1:obr.};$0",
  for: "for (int ${1:i} = 0; $1 < ${2:count}; $1++) {\n\t$0\n}",
  if: "if (${1:condition}) {\n\t$0\n}",
  try: "try {\n\t$1\n} catch (fail ${2:err}) {\n\t$0\n}",
  struct: "struct ${1:Name} {\n\t$0\n}",
  class: "class ${1:Name} {\n\t$0\n}",
  __zap__: "__zap__ {\n\t$0\n}"
};
const directives = {
  "#": { VERSION: "VERSION ${1|2,1|}", DYN: "DYN", LINK: "LINK /${1:file.obr}" },
  "@": { Fails: "Fails", Packed: "Packed", Overwrite: "Overwrite", Destruct: "Destruct", Friend: "Friend(${1:Type})", Callfun: "Callfun(${1:*})" }
};
function routine(name, args, type, doc, kind = "method") {
  const params = args.map(detail => ({ detail, name: detail.split(" ").at(-1) }));
  return { name, kind, params, type, detail: `${name}(${args.join(", ")}): ${type}`, doc };
}
const intrinsics = [
  routine("length", ["collection value"], "int", "返回集合元素数或字符串的 Unicode 标量数。", "function"),
  routine("sizeof", ["type T"], "long", "编译期存储跨度，单位为位。", "function"),
  routine("alignof", ["type T"], "long", "编译期自然对齐宽度，单位为位。", "function"),
  routine("offsetof", ["type T", "field name"], "long", "字段相对起点的位偏移。", "function")
];

function typeArgs(type) {
  const body = type.slice(type.indexOf("[") + 1, type.lastIndexOf("]"));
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
function builtinMembers(type) {
  if (type === "string") return [routine("sub", ["int start", "int count"], "string", "从 start 开始复制 count 个 Unicode 标量。")];
  if (!type.includes("[")) return undefined;
  const [key, value] = typeArgs(type);
  const base = type.split("[")[0];
  if (base === "list") return [
    routine("push", [`${key} value`], "void", "追加一个元素。"),
    routine("pop", [], key, "移出并返回末项。空列表失败，code 2。")
  ];
  if (base === "span") return [
    { name: "data", kind: "field", type: "long", detail: "long data", doc: "只读，起始位地址。" },
    { name: "count", kind: "field", type: "long", detail: "long count", doc: "只读，元素个数。" },
    routine("sub", ["long start", "long count"], type, "创建子切片，不复制底层数据。")
  ];
  if (base === "set" || base === "map") {
    const methods = [
      routine("has", [`${key} key`], "boolean", "是否含有该键。"),
      routine("remove", [`${key} key`], "void", "删除该键；不存在时不做操作。")
    ];
    if (base === "set") methods.push(routine("add", [`${key} value`], "void", "插入不重复的元素。"));
    else methods.push(routine("get", [`${key} key`], value, "读出该键的值。缺键失败，code 3。"),
      routine("put", [`${key} key`, `${value} value`], "void", "插入或更新键值。"));
    return methods;
  }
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
  lea: "lea r目的, r基址, 位移", aidx: "aidx r结果, r数组, r下标",
  place: "place r目的, 立即数", call: "call 标号", ret: "ret", halt: "halt",
  jmp: "jmp 目标", jz: "jz r条件, 标号", jnz: "jnz r条件, 标号",
  yield: "yield", dwell: "dwell r毫秒"
};
for (const [i, name] of ["rax", "rdi", "rsi", "rdx", "rcx", "r8", "r9", "r10"].entries()) zap[`r${i}`] = `r${i} → ${name}`;
module.exports = { keywordDocs, words, snippets, directives, intrinsics, typeArgs, builtinMembers, zap };
