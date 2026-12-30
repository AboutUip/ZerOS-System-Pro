#pragma once

#include "token/Token.hpp"
#include "type/TypeKind.hpp"

#include <memory>
#include <string>
#include <vector>

namespace obr {

struct LambdaDef;

struct Expr {
  enum class Kind { LitInt, LitFloat, LitBool, LitChar, LitString, LitStringStatic, LitNull, LitUndefined, Name, Unary, Binary, Assign, Update, Ternary, Call, Cast, New, Member, Dispatch, StructLiteral, StructConst, ClassConst, Await, VirtualCall, FnAddr, Lambda, AggregateInit };
  Kind kind = Kind::LitInt;
  Tok op = Tok::End;
  bool prefix = true;
  TypeKind type = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  /** 多级指针层数；kind==Ptr 时有效（0 按 1 兼容），基点为 pointee/typeName。 */
  int ptrDepth = 0;
  /** M-D：`volatile T*`（指向 volatile 的指针）标记位。只对 Ptr 类型有意义；
      经 `*p` 读写即 volatile 访问（发射 vld./vst. 面，Peephole 全屏蔽）。 */
  bool volatilePointee = false;
  /** 方向 C：`const T*`（指向只读值的指针）标记位。只对 Ptr 类型有意义。 */
  bool constPointee = false;
  /** 方向 C：当前左值表达式是否指向只读存储（`*cp` / `cp[i]` / 只读结构体字段链）。 */
  bool readonly = false;
  /** map 的值类型。其它类型不用。 */
  TypeKind alt = TypeKind::None;
  std::string text;
  std::string typeName;
  /** map 的值描述，或空。集合的 typeName 是元素或键的描述。 */
  std::string altName;
  /** 结构体聚合字面量的字段名，与 kids 一一对应。 */
  std::vector<std::string> labels;
  /** `f()?` 的失败传播标记：Sema 校验归宿后照常按可失败调用发射检查。 */
  bool propagates = false;
  /** M-G：成员访问落在 packed 结构体 / union 上——按字节密度读写（ldi/sti 的
      octet/16/32/64 面），fieldWidth 是成员的原始位宽（8/16/32/64）。 */
  bool packedAccess = false;
  int fieldWidth = 64;
  /** 构造链调用（派生构造里的基类构造调用）：失败传播不重复销毁基类链。 */
  bool ctorChain = false;
  long long integer = 0;
  double number = 0;
  /** binary32 literal bits (low 32 bits) for TypeKind::Float32. */
  unsigned int float32Bits = 0;
  /** binary128 literal bits for TypeKind::LongDouble. */
  unsigned long long float128Lo = 0;
  unsigned long long float128Hi = 0;
  /** 方向 A：lambda/绑定方法表达式的定义（函数体、签名、捕获）。 */
  std::shared_ptr<LambdaDef> lambda;
  std::vector<Expr> kids;
};

struct Stmt {
  enum class Kind { Block, Decl, TupleDecl, Const, If, Switch, Case, Default, Fallthrough, While, For, ForIn, Break, Continue, Return, Goto, Label, Expr, Zap, Nop, Try, Throw, Defer, Assert, Panic };
  Kind kind = Kind::Nop;
  TypeKind type = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  /** M-D：`volatile T*` 标记位（声明的类型是指向 volatile 的指针）。 */
  bool volatilePointee = false;
  /** 方向 C：`const T*` 标记位。 */
  bool constPointee = false;
  TypeKind alt = TypeKind::None;
  std::string name;
  /** 元组解构绑定的变量名列表（`var (a, b) = expr;`）；Sema 会展开为透明块。 */
  std::vector<std::string> names;
  /** 透明块不创建新的名称/析构作用域，仅用于 Sema 展开元组解构。 */
  bool transparent = false;
  /** 解构展开时 RHS 已由 checkStmtTupleDecl 检查过，避免重复检查聚合初始化。 */
  bool initChecked = false;
  std::string typeName;
  std::string altName;
  int slot = -1;
  int words = 1;
  /** M2 触发点 (d)：所有权变量的影子析构记录槽（3 个字：对象/析构标签/前一条）。-1 = 没有。 */
  int recordSlot = -1;
  bool isStatic = false;
  /** `for (var[T] x in ...)` 的 x 是否由这条语句声明。 */
  bool declares = false;
  /** M-H：`assert 条件, "消息";` / `panic("消息");` 的静态消息（字面量正文，file:line 由
      Sema 拼接后进单元串表，索引记在 slot）。 */
  std::string message;
  Expr expr;
  std::vector<Stmt> body;
  std::vector<Stmt> other;
  /** 语句开头的行。`__zap__` 记第一行正文。0 表示没有。 */
  int line = 0;
};

inline std::string shortFunctionName(const std::string& name) {
  const std::size_t scope = name.rfind("::");
  return scope == std::string::npos ? name : name.substr(scope + 2);
}

struct Param {
  TypeKind type = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  /** M-D：`volatile T*` 标记位（参数类型是指向 volatile 的指针）。 */
  bool volatilePointee = false;
  /** 方向 C：`const T*` 标记位。 */
  bool constPointee = false;
  TypeKind alt = TypeKind::None;
  /* M-C：out/ref 形参修饰词（无修饰 = 按值）。out/ref 的 ABI 是一个地址字槽。 */
  ParamMode mode = ParamMode::None;
  std::string name;
  std::string typeName;
  std::string altName;
  int slot = -1;
};

/** 方向 A：闭包函数捕获的一个按值变量（在合成函数里占帧槽）。 */
struct ClosureCapture {
  std::string name;
  TypeKind type = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  bool volatilePointee = false;
  bool constPointee = false;
  TypeKind alt = TypeKind::None;
  std::string typeName;
  std::string altName;
  int slot = -1;
  int words = 1;
};

/** 方向 A：lambda / 绑定方法表达式定义；Sema 合成 Function 进 unit.functions，
    创建点代码生成按 captureExprs 建堆环境。 */
struct LambdaDef {
  std::string signature;
  bool fails = false;
  bool boundMethod = false;
  int line = 0;
  int functionIndex = -1;
  std::string owner;
  std::vector<Param> params;
  TypeKind ret = TypeKind::Void;
  TypeKind retPointee = TypeKind::None;
  int retPtrDepth = 0;
  bool retVolatilePointee = false;
  bool retConstPointee = false;
  TypeKind retAlt = TypeKind::None;
  std::string retName;
  std::string retAltName;
  std::vector<Stmt> body;
  std::vector<ClosureCapture> captures;
  std::vector<Expr> captureExprs;
};

struct Field {
  TypeKind type = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  /** M-D：`volatile T*` 标记位（字段类型是指向 volatile 的指针）。 */
  bool volatilePointee = false;
  /** 方向 C：`const T*` 标记位。 */
  bool constPointee = false;
  TypeKind alt = TypeKind::None;
  std::string name;
  std::string typeName;
  std::string altName;
  int offset = 0;
  int words = 1;
  /** M-G：成员的原始位宽（8/16/32/64 或 packed 结构体的 bits）；普通结构体字段是 words×64。
      packed / union 的成员访问按这个宽度走字节密度存取。 */
  int width = 64;
  /** M4：private 成员（缺省 public，存量行为不变）。owner 是声明它的类/结构体。 */
  bool isPrivate = false;
  std::vector<std::string> friends;
  std::string owner;
};

struct ClassDecl {
  std::string name;
  std::string base;
  std::vector<std::string> interfaces;
  std::vector<Field> fields;
  /** M-J：顶层可见性（缺省 public）。private 类型只在声明它的模块内可用。 */
  bool isPrivate = false;
  /** M-J：声明所属模块（.mr 模块名，或 .obr 的实现模块名）。 */
  std::string module;
  /** 前端作用域：声明所在 namespace 路径（空 = 文件根）与来源文件键。 */
  std::string scope;
  std::string file;
  bool fromHeader = false;
  int line = 0;
  /** `#VERSION 2` 类在偏移 0 放一个对象头，字段从 64 位开始。 */
  int headerWords = 0;
  /** 对象头里的 class ID；0 表示没有对象头。 */
  int id = 0;
  /** M4：类级 @Friend(类名...)，授权访问本类全部私有成员。 */
  std::vector<std::string> friends;
  /** M5：泛型类型参数（非空 = 模板，模板不进常规管线，实例化后进）。 */
  std::vector<std::string> typeParams;
  /** 与 typeParams 平行的约束（`T : Base`，空串 = 无约束）。 */
  std::vector<std::string> typeParamBounds;
};

struct StructDecl {
  std::string name;
  std::vector<Field> fields;
  /** M-J：顶层可见性（缺省 public）与所属模块。 */
  bool isPrivate = false;
  std::string module;
  std::string scope;
  std::string file;
  bool fromHeader = false;
  int line = 0;
  /** 槽跨度（64 位字数）：普通结构体 = 字段数，packed 结构体 = ceil(bits/64)。 */
  int words = 0;
  /** M-G：`@Packed` 注解——字段按值自然宽度连续摆放、无填充。 */
  bool packed = false;
  /** M-G：packed 结构体的字节总宽（位，已上取整到 8）；普通结构体为 0（用 words×64）。 */
  int bits = 0;
};

/* M-G：`union 名字 { 成员; }`——成员全在偏移 0，sizeof = 成员 sizeof 最大值。
   裸重解释（无 tag）；成员只能是无析构的值类型（标量、指针、枚举、packed 结构体）。 */
struct UnionDecl {
  std::string name;
  std::vector<Field> fields;
  /** M-J：顶层可见性（缺省 public）与所属模块。 */
  bool isPrivate = false;
  std::string module;
  std::string scope;
  std::string file;
  bool fromHeader = false;
  int line = 0;
  /** sizeof（位）：成员 sizeof 的最大值（沿用 M-A 的槽粒度——标量/指针 64）。 */
  int bits = 0;
  /** 值在帧/静态区占的 64 位字数（= ceil(bits/64)）。 */
  int words = 0;
};

struct EnumValue {
  std::string name;
  long long value = 0;
  /* M-A：枚举值放开到常量表达式（`= sizeof(long)` 等），解析期存初始化式，
     Sema 的 layoutEnums 按声明序折值。没写 `=` 时 hasInit 为假，值是前一个加 1。 */
  Expr init;
  bool hasInit = false;
  /* 折值完成标记：折值期间的 `名字::值` 自引用只认已折完的值（防成环读到未定值）。 */
  bool folded = false;
};

struct EnumDecl {
  std::string name;
  TypeKind underlying = TypeKind::Int;
  std::vector<EnumValue> values;
  /** M-J：顶层可见性（缺省 public）与所属模块。 */
  bool isPrivate = false;
  std::string module;
  std::string scope;
  std::string file;
  bool fromHeader = false;
  int line = 0;
};

struct Function {
  TypeKind ret = TypeKind::Void;
  TypeKind retPointee = TypeKind::None;
  int retPtrDepth = 0;
  /** M-D：`volatile T*` 标记位（返回类型是指向 volatile 的指针）。 */
  bool retVolatilePointee = false;
  /** 方向 C：返回类型是 `const T*`。 */
  bool retConstPointee = false;
  TypeKind retAlt = TypeKind::None;
  std::string retName;
  std::string retAltName;
  std::string name;
  std::string label;
  std::string origin;
  /** M-J：顶层可见性（缺省 public）与所属模块（.mr 模块名 / .obr 实现模块名）。 */
  bool isPrivate = false;
  std::string module;
  /** 声明所在 namespace 路径与来源文件键（用于非限定名查找与 using 作用域）。 */
  std::string scope;
  std::string file;
  bool fromHeader = false;
  bool exported = false;
  /** 编译期是否被调用/取地址；对象只写真正用到的未定义符号。 */
  bool used = false;
  /** `obrc -c`：本函数在源文件 import 的头文件里有同名同签名声明，需作为对象全局符号。 */
  bool separateExport = false;
  /** 头文件里有声明、这份程序里没有函数体。调用先跳到 halt，等 attach 改成库里的编号。 */
  bool imported = false;
  /** 该导入来自 #DYN 源文件可传递 import 的头文件，ZBIN 里按模块作用域导入保留。 */
  bool dynamicImport = false;
  bool asyncFun = false;
  bool callfunNone = false;
  /** `@Overwrite`：声明覆盖基类同签名方法。签名校验后该方法槽走方法表派发。 */
  bool overwrite = false;
  /** `@Destruct`：析构方法（零参、: void、每类至多一个）。作用域尽头按所有权调用。 */
  bool destruct = false;
  /** `@Fails`：可失败函数。返回值通道在 r1：0 = 成功，非 0 = fail 对象。 */
  bool fails = false;
  /** 结构体返回值的隐藏目的槽（>= 0 时调用方传目的地址作第一字参数）。 */
  int retSlot = -1;
  std::vector<std::string> friends;
  /** M5：泛型类型参数（非空 = 模板函数；顶层函数与类方法都可带）。 */
  std::vector<std::string> typeParams;
  /** 与 typeParams 平行的约束（`T : Base`，空串 = 无约束）。 */
  std::vector<std::string> typeParamBounds;
  /** 函数里有带析构的所有权变量（new 直接初始化）：不能内联，不能写 goto。 */
  bool dtorFrame = false;
  /** M-H：函数里有 `defer`（合成析构记录）：不能内联，不能写 goto。 */
  bool deferFrame = false;
  std::string owner;
  std::vector<std::string> callfun;
  std::string opcode;
  int opcodeArg0 = 0;
  bool opcodeResultR6 = false;
  bool opcodeCopyLast = false;
  std::vector<std::string> links;
  std::vector<int> visible;
  std::vector<Param> params;
  std::vector<Stmt> body;
  int words = 0;
  /** `deRfun` 所在的行。0 表示没有。 */
  int line = 0;
  /** M-F：函数地址被取过（`&函数名`）。取过地址的函数不能被内联掉，必须留一份带标签的函数体。 */
  bool addressed = false;
  /** 方向 A：lambda/绑定方法合成的闭包函数。params[0] 是隐藏环境指针；captures 按值从环境读入帧槽。 */
  bool isClosure = false;
  int envSlot = -1;
  std::vector<ClosureCapture> captures;
};

struct InterfaceDecl {
  std::string name;
  std::vector<Function> methods;
  /** M-J：顶层可见性（缺省 public）与所属模块。 */
  bool isPrivate = false;
  std::string module;
  std::string scope;
  std::string file;
  bool fromHeader = false;
  int line = 0;
  /** M5/缺口 5：泛型类型参数（非空 = 泛型接口模板，单态化后生成实例）。 */
  std::vector<std::string> typeParams;
  /** 与 typeParams 平行的约束（`T : Base`，空串 = 无约束）。 */
  std::vector<std::string> typeParamBounds;
};

struct LinkName {
  std::string name;
  std::string label;
  /* 导入所属的模块名，就是 import 的名字。导出不用。 */
  std::string module;
};

struct ConstDecl {
  TypeKind type = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  /** M-D：`volatile T*` 标记位（常量类型是指向 volatile 的指针）。 */
  bool volatilePointee = false;
  /** 方向 C：`const T*` 标记位。 */
  bool constPointee = false;
  TypeKind alt = TypeKind::None;
  std::string name;
  std::string typeName;
  std::string altName;
  /** M-J：顶层可见性（缺省 public）与所属模块。 */
  bool isPrivate = false;
  std::string module;
  std::string scope;
  std::string file;
  /** 来自 .mr 头文件（头文件常量之间可按需解析跨模块引用，源文件常量仍按序）。 */
  bool fromHeader = false;
  Expr expr;
  int line = 0;
};

/** 前端 using 声明：只影响所在文件/namespace 作用域的静态名称解析。 */
struct UsingDecl {
  /** true = `using namespace 路径;`，false = `using 路径::名字;`。 */
  bool namespaceImport = false;
  std::string target;
  /** 所在 namespace 路径（空 = 文件根）。 */
  std::string scope;
  std::string file;
  std::string module;
  int line = 0;
};

/** ?? B?`using Alias = Type;` ???????????????????????/ABI ??? */
struct TypeAliasDecl {
  std::string name;
  std::string scope;
  std::string file;
  std::string module;
  bool fromHeader = false;
  int line = 0;
  TypeKind kind = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  bool volatilePointee = false;
  bool constPointee = false;
  TypeKind alt = TypeKind::None;
  std::string typeName;
  std::string altName;
};

struct ConstStruct {
  std::string typeName;
  /** 按结构体字段顺序排好的常量值。 */
  std::vector<Expr> values;
  int address = 0;
};

struct ConstClass {
  std::string typeName;
  /** 按类字段顺序排好的常量值。 */
  std::vector<Expr> values;
  int address = 0;
};

struct SourceFile {
  std::string path;
  /** 源文件正文；`.zlo` 编译单元携带它，供 obrld 重新合并。 */
  std::string text;
  /** M-J：实现模块名（.mr 模块名或去掉扩展名的文件名；由 obrc 解析后填）。 */
  std::string moduleName;
  /** 0 表示源文件没有写 #VERSION，由 obrc 按 -version 填上。 */
  int version = 0;
  bool versionSet = false;
  bool dyn = false;
  /** `obrc -c`：把本文件当作分离编译单元，头文件里的声明可作为外部符号。 */
  bool separate = false;
  std::vector<std::string> imports;
  /** 方向 B：与 imports 平行的版本约束（空串 = 旧的无约束 import）。 */
  std::vector<std::string> importConstraints;
  std::vector<std::string> links;
  std::vector<UsingDecl> usings;
  std::vector<TypeAliasDecl> aliases;
  std::vector<std::string> namespaces;
  std::vector<Function> functions;
  std::vector<ClassDecl> classes;
  std::vector<InterfaceDecl> interfaces;
  std::vector<StructDecl> structs;
  std::vector<UnionDecl> unions;
  std::vector<EnumDecl> enums;
  std::vector<ConstDecl> consts;
  /** M5：泛型模板（带类型参数），单态化后生成实例进上面的表。 */
  std::vector<ClassDecl> classTemplates;
  std::vector<Function> functionTemplates;
  std::vector<InterfaceDecl> interfaceTemplates;
};

struct HeaderFile {
  std::string name;
  /** M-J：找到的头文件路径（模块重名检测与“实现文件与本模块同名”判定用）。 */
  std::string path;
  /** 头文件正文；`.zlo` 编译单元携带它，供 obrld 离线恢复声明。 */
  std::string text;
  /** M-J：头文件可以 import 其它头（声明复用；加载时按传递闭包展开）。 */
  std::vector<std::string> imports;
  /** 方向 B：与 imports 平行的版本约束（空串 = 无约束）。 */
  std::vector<std::string> importConstraints;
  std::vector<Function> decls;
  std::vector<StructDecl> structs;
  std::vector<UnionDecl> unions;
  std::vector<EnumDecl> enums;
  std::vector<ConstDecl> consts;
  std::vector<UsingDecl> usings;
  std::vector<TypeAliasDecl> aliases;
  std::vector<std::string> namespaces;
};

struct Unit {
  int version = 1;
  bool shared = false;
  bool pie = false;
  /** `obrc -c`：只验证并生成对象代码，不要求 main。 */
  bool compileOnly = false;
  /** 显式 `-zbin`/`-zcp3` 后端：允许该后端已实现、旧后端仍保持原拒绝语义的语言子集。 */
  bool zcp3 = false;
  /** `obrld`：多对象合并链接；跨对象可见性按所有源文件的头文件 import 重算。 */
  bool linking = false;
  /** 本单元分配的 static 槽数；`.zlo` 元数据和链接布局用。 */
  int staticCount = 0;
  std::vector<UsingDecl> usings;
  std::vector<std::string> namespaces;
  std::vector<LinkName> exports;
  std::vector<LinkName> imports;
  std::vector<Function> functions;
  std::vector<ClassDecl> classes;
  std::vector<InterfaceDecl> interfaces;
  std::vector<StructDecl> structs;
  std::vector<UnionDecl> unions;
  std::vector<EnumDecl> enums;
  std::vector<ConstDecl> consts;
  /** `const string` 的只读字符串表；索引写进 LitStringStatic。 */
  std::vector<std::string> strings;
  /** `const 结构体` 的静态值表；索引写进 StructConst。 */
  std::vector<ConstStruct> structConstants;
  /** `const 类` 的静态对象表；索引写进 ClassConst。 */
  std::vector<ConstClass> classConstants;
  /** M5：泛型模板（带类型参数），单态化后生成实例进上面的表。 */
  std::vector<ClassDecl> classTemplates;
  std::vector<Function> functionTemplates;
  std::vector<InterfaceDecl> interfaceTemplates;
};

}  // namespace obr
