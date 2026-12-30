#pragma once

#include "../Ast.hpp"
#include "../Diagnostic.hpp"
#include "../type/SoftFloat.hpp"

#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace obr {

/* Sema 自由函数（定义在 Sema.cpp）：Checker 方法体分文件后仍要调用，先声明。 */
std::string paramSignature(const Function& function);
std::string signatureOf(const Function& function);
bool sameSignature(const Function& left, const Function& right);
bool alreadyVisible(const Function& function, int index);
bool linkAllows(const std::vector<std::string>& links, const std::string& caller);
bool findClassName(const Unit& unit, const std::string& name);
bool findStructName(const Unit& unit, const std::string& name);
bool findUnionName(const Unit& unit, const std::string& name);
bool findEnumName(const Unit& unit, const std::string& name);
bool findInterfaceName(const Unit& unit, const std::string& name);
bool typeTaken(const Unit& unit, const std::string& name);

namespace sema {

/* M-A：sizeof/offsetof/alignof 编译期内建调用（Call + 负标记 -8/-9，见 ParserExpr）。
   这类节点在 Sema 期一律折成 LitInt(long)，不会走到代码生成。 */
inline bool layoutBuiltinCall(const Expr& expr) {
  return expr.kind == Expr::Kind::Call && (expr.integer == -8 || expr.integer == -9);
}

struct Slot {
  TypeKind type = TypeKind::None;
  TypeKind pointee = TypeKind::None;
  int ptrDepth = 0;
  /** M-D：`volatile T*` 标记位。方向 C：`const T*` 标记位。 */
  bool volatilePointee = false;
  bool constPointee = false;
  TypeKind alt = TypeKind::None;
  int index = -1;
  int words = 1;
  std::string typeName;
  std::string altName;
  bool isConst = false;
  Expr constant;
};

/* 映射下标是 get/put，槽会在扩容时搬走，没有可以交给 out/ref 的元素地址。 */
inline bool mapSubscript(const Expr& expr) {
  return expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket
    && !expr.kids.empty() && expr.kids[0].type == TypeKind::Map;
}

/* M-C：可赋值左值 = 变量/字段/下标/*指针（out/ref 实参与赋值目标同一形状，复用
   emitAddress 管道）。字面量、表达式结果都不是左值。映射下标可以赋值，
   但没有稳定元素地址，不能当 out/ref 实参。 */
inline bool assignableLValue(const Expr& expr) {
  if (mapSubscript(expr)) return false;
  return expr.kind == Expr::Kind::Name || expr.kind == Expr::Kind::Member
    || (expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket)
    || (expr.kind == Expr::Kind::Unary && expr.op == Tok::Star);
}

class Checker {
 public:
  void run(Unit& unit);

 private:
  std::vector<Function>* functions_ = nullptr;
  std::vector<ClassDecl>* classes_ = nullptr;
  std::vector<ClassDecl>* classTemplates_ = nullptr;
  std::vector<Function>* functionTemplates_ = nullptr;
  std::vector<InterfaceDecl>* interfaceTemplates_ = nullptr;
  std::vector<int> pending_;
  std::vector<InterfaceDecl>* interfaces_ = nullptr;
  std::vector<std::string>* unitStrings_ = nullptr;
  std::vector<ConstStruct>* unitStructs_ = nullptr;
  std::vector<ConstClass>* unitClasses_ = nullptr;
  bool shared_ = false;
  /** M-F：PIE 映像与动态库一样不允许函数指针（地址是装入期重定位，跨映像不通用）。 */
  bool pie_ = false;
  /** 显式 -zbin/-zcp3 后端：仅在该后端放开的语言扩展（旧默认后端保持原拒绝语义）。 */
  bool zcp3_ = false;
  std::vector<StructDecl>* structs_ = nullptr;
  /** M-G：union 表（layoutUnions 之后 fields 全在偏移 0）。 */
  const std::vector<UnionDecl>* unions_ = nullptr;
  const std::vector<EnumDecl>* enums_ = nullptr;
  const std::vector<ConstDecl>* constDecls_ = nullptr;
  const std::vector<UsingDecl>* usingDecls_ = nullptr;
  const std::vector<std::string>* declaredNamespaces_ = nullptr;

  /* ===== namespace / using 作用域前端 =====
     每个声明带 lexical namespace scope 与来源文件 key；using 绑定只属于所在
     文件/namespace 作用域的静态名称解析，不产生符号或运行时开销。 */
  enum class NameCategory { Type, Const, Function };
  struct NamespaceMember {
    std::set<std::string> types;
    std::set<std::string> consts;
    std::set<std::string> functions;
  };
  enum class UsingKind { Type, Const, Function, EnumValue, Namespace };
  struct UsingBinding {
    UsingKind kind = UsingKind::Namespace;
    bool namespaceImport = false;
    std::string target;
    std::string shortName;
    std::string enumType;
    std::string scope;
    std::string file;
    std::string module;
    int line = 0;
  };
  std::map<std::string, std::map<std::string, NamespaceMember>> scopeMembers_;
  std::set<std::string> namespaceNames_;
  std::set<std::string> headerTypes_;
  std::set<std::string> headerConsts_;
  std::set<std::string> headerFunctions_;
  std::map<std::string, std::pair<bool, std::string>> typePrivacy_;
  std::map<std::string, std::pair<bool, std::string>> constPrivacy_;
  std::map<std::string, std::vector<std::pair<bool, std::string>>> functionPrivacy_;
  std::map<std::string, std::string> typeFiles_;
  std::map<std::string, std::string> constFiles_;
  std::map<std::string, std::string> functionFiles_;
  std::vector<UsingBinding> usingBindings_;
  std::map<std::string, std::set<std::string>> templateTypeParams_;
  std::string currentScope_;
  std::string currentFile_;
  int currentLine_ = 0;
  bool prepass_ = false;

  void prepareNameScopes(Unit& unit);
  void buildScopeIndex(Unit& unit);
  void buildUsingBindings(Unit& unit);
  void normalizeAllScopes(Unit& unit);
  std::vector<std::string> scopeChain(const std::string& scope) const;
  bool namespaceExists(const std::string& name) const;
  std::vector<std::string> lookupNameCandidates(NameCategory category, const std::string& name) const;
  std::string normalizeTypeDesc(const std::string& desc, const std::set<std::string>& params);
  std::string normalizeNamedTypeText(const std::string& text, const std::set<std::string>& params);
  void normalizeTypeFields(TypeKind& kind, TypeKind& pointee, TypeKind& alt,
                           std::string& typeName, std::string& altName,
                           const std::set<std::string>& params);
  void normalizeExpr(Expr& expr, const std::set<std::string>& params);
  void normalizeStmt(Stmt& stmt, const std::set<std::string>& params);
  void normalizeFunctionTypes(Function& fn, const std::set<std::string>& params);
  [[noreturn]] void scopeFail(const std::string& message) const;
  static bool builtinTypeWord(const std::string& name);
  void setScopeContext(const std::string& scope, const std::string& file,
                       const std::string& module, int line);
  int pickOverloadNames(const Function& self, const std::vector<std::string>& names,
                        const std::string& displayName, const std::vector<Expr>& args,
                        int& widenedCount, std::vector<std::string>& ambiguousCandidates);
  std::string retName_;
  TypeKind retAlt_ = TypeKind::None;
  std::string retAltName_;
  /** M-D：返回类型的指针点类型与 volatile 位（return 检查逐位比对用）。 */
  TypeKind retPointee_ = TypeKind::None;
  int retPtrDepth_ = 0;
  bool retVolatilePointee_ = false;
  bool retConstPointee_ = false;
  std::vector<std::map<std::string, Slot>> scopes_;
  std::map<std::string, Expr> moduleConsts_;
  /** 已登记但尚未折值的常量声明：按需解析跨模块引用，不依赖头文件装载顺序。 */
  std::map<std::string, ConstDecl> moduleConstDecls_;
  /** 常量求值状态：0/缺省 = 未求值，1 = 求值中（循环检测），2 = 已求值。 */
  std::map<std::string, int> moduleConstState_;
  /** M-J：模块常量与私有常量的模块归属（顶层 private 只在本模块可见）。 */
  std::map<std::string, std::string> constModules_;
  std::set<std::string> privateConsts_;
  /** M-J：当前检查的函数所属模块（布局/常量装载阶段为空 = 不做模块可见性检查）。 */
  std::string currentModule_;
  /** 当前正在折的常量是否来自头文件（限定跨模块按需折值只在头文件常量之间开放）。 */
  bool currentConstFromHeader_ = false;
  int switchDepth_ = 0;
  int version_ = 1;
  int words_ = 0;
  int tupleTempNext_ = 0;
  int staticNext_ = 0;
  int loops_ = 0;
  int self_ = 0;
  bool sawGoto_ = false;
  int tryDepth_ = 0;
  std::map<std::string, int> labels_;
  TypeKind ret_ = TypeKind::Void;

  void push() { scopes_.emplace_back(); }
  void pop() { scopes_.pop_back(); }

  Slot* find(const std::string& name);

  int alloc(const std::string& name, TypeKind type, TypeKind pointee, int count, int ptrDepth = 0);

  int allocStatic(const std::string& name, TypeKind type, TypeKind pointee, int ptrDepth = 0);

  void allocConst(const std::string& name, TypeKind type, TypeKind pointee, TypeKind alt, const std::string& typeName, const std::string& altName, Expr value, int ptrDepth = 0);

  bool constScalar(TypeKind type) const;

  Expr makeIntConstant(long long value, TypeKind type);

  Expr makeFloatConstant(double value, TypeKind type);

  Expr makeFloat32Constant(std::uint32_t bits);

  Expr makeLongDoubleConstant(Float128Bits bits);

  Expr makeBoolConstant(bool value);

  bool constantTrue(const Expr& expr);

  std::uint32_t constantToF32Bits(const Expr& expr);

  Float128Bits constantToF128Bits(const Expr& expr);

  double constantToBinary64(const Expr& expr);

  long long constantInteger(const Expr& expr);

  double constantDouble(const Expr& expr);

  /* 字面量或已经进单元串表的 const string。其它形态返回 false。 */
  bool stringConstantText(const Expr& expr, std::string& text) const;

  long long wrapBits(long long value, int bits, bool signedType);

  long long constantAsInteger(const Expr& expr);

  Expr castConstant(Expr value, TypeKind target);

  Expr foldBinary(Tok op, const Expr& left, const Expr& right);

  Expr constantValue(const Expr& source);

  /* ===== M-A：sizeof/offsetof/alignof 编译期内建（Sema 期折成 LitInt(long)，零运行时） =====
     类型实参在节点的 type/pointee/alt/typeName/altName 五元组（解析期 parseType 填，
     泛型实例化后是替换后的形态）；offsetof 的字段名在 labels[0]。单位是位。 */
  Expr foldLayoutBuiltin(const Expr& expr);

  /* sizeof 语义 = 存储跨度（槽粒度）：标量/指针/引用 64；struct = 字段数×64；
     class =（对象头 + 字段数）×64（new 的分配跨度，v2 含 1 字头、v1 无头）。 */
  long long layoutSpan(TypeKind kind, TypeKind pointee, const std::string& typeName);

  /* alignof 语义 = 八位组区自然宽度（位）：byte 8/short 16/int 32/char 32/boolean 8/
     long/float/double/指针/引用 64；struct/class = 各字段 alignof 的最大值。 */
  long long layoutAlign(TypeKind kind, TypeKind pointee, const std::string& typeName);

  /* 宽度递归核：object = 顶层类型实参形态（类/结构体名按对象展开），字段形态引用恒 64。 */
  long long alignOfDesc(TypeKind kind, TypeKind pointee, const std::string& typeName, bool object);

  /* offsetof：字段位偏移（class 含对象头），与 layoutStructs/layoutClasses 的 field.offset 同一尺。 */
  long long layoutFieldOffset(TypeKind kind, TypeKind pointee, const std::string& typeName, const std::string& field);

  /* M-A：枚举值放开到常量表达式（`enum { A = sizeof(long) }`）。layoutEnums 按声明序折值，
     值表达式里的 `名字::值` 先让目标枚举折值（DFS），成环拒绝。 */
  void foldEnumDecl(EnumDecl& decl, std::vector<EnumDecl>& enums, std::map<std::string, int>& state);

  void prescanEnumRefs(const Expr& expr, std::vector<EnumDecl>& enums, std::map<std::string, int>& state);

  EnumDecl* findEnumMut(std::vector<EnumDecl>& enums, const std::string& name);

  /* 三个布局内建名保留（同 __dtor_ 先例）：用户函数/常量不得同名。 */
  static void rejectReservedName(const std::string& name);

  Expr adaptConstant(Expr value, TypeKind type, const std::string& typeName);

  /* 构造/取值的结果类型可能来自一个尚未落地的合成类型；确保它在求 fits 前已建立。 */
  bool syntheticValueDesc(const std::string& desc, std::string& base, std::vector<std::string>& args) const;

  void loadConstants(const std::vector<ConstDecl>& decls);

  /** 折一个模块常量；跨模块初值引用尚未求值的声明时按需进入（DFS，成环拒绝）。 */
  void evaluateModuleConst(const std::string& name);

  void resolveSignatures();

  /* 析构自动链的合成调用语句（构造链同款形态，走正常解析）。 */
  Stmt makeDtorCallStmt(const Function& dtor, int line);

  /* 基类析构自动链（与构造相反：派生先、基类后）：在每个 return 前和函数末尾插基类析构调用。 */
  void insertBaseDtorCalls(std::vector<Stmt>& body, const Function& baseDtor, const Function& self);

  void rejectBaseDtorCallsInExpr(const Expr& expr, const Function& self);

  void rejectBaseDtorCalls(const std::vector<Stmt>& body, const Function& self);

  void checkFunction(Function& function);

  /** 入口 main：零参，或恰好一个按值的 array[string]。 */
  void checkMain();

  void collectLabels(const std::vector<Stmt>& body);

  void layoutClasses(std::vector<ClassDecl>& classes);

  const ClassDecl* findClass(const std::string& name) const;

  const InterfaceDecl* findInterface(const std::string& name) const;

  bool classImplements(const std::string& className, const std::string& interfaceName) const;

  /* 类引用可以当基类引用用：沿基类链向上找。派生类的 this 传给基类方法的
     隐式 this 参数就是这条转换；没有它，派生类里调用继承方法会解析失败。 */
  bool classDerivesFrom(const std::string& child, const std::string& parent) const;

  /* 覆盖签名：参数类型序列（不含 this，含指针指向）和返回类型完全一致，失败性（@Fails）也一致。 */
  bool sameOverrideSignature(const Function& left, const Function& right) const;

  /* 构造 = 与类同名的方法（Class::Class）。 */
  bool isConstructor(const Function& fn) const;

  /* 语句是不是构造链调用：调用了本类基类链上某个类的构造。 */
  bool isCtorChainCall(const Function& ctor, const Stmt& stmt) const;

  /* @Overwrite：基类链上必须有同签名方法。同名但签名不一致是“覆盖签名不一致”，
     基类链上根本没有同名方法是“没有可覆盖的方法”。 */
  void validateOverrides();

  /* 方法槽里有 @Overwrite 覆盖时，解析到这个槽的调用都走方法表派发；
     一个覆盖都没有的槽保持静态直呼（存量程序零开销）。 */
  bool virtualSlot(const Function& target) const;

  /* M4：访问检查。访问者身份 = 所在方法的类；自由函数/模块级没有类身份。
     private 成员只允许：声明类自己、类级 @Friend 列出的类、成员级 @Friend 列出的类。 */
  std::string accessorName() const;

  void checkFieldAccess(const Field& field);

  void checkMethodAccess(const Function& target);

  /* 类链上最近的 @Destruct（析构沿链自动串起来，名字可以各不相同）。 */
  const Function* findDtor(const std::string& className) const;

  bool anyDtorInSubtree(const std::string& className) const;

  bool anyDtorInImplementors(const std::string& interfaceName) const;

  /* 带析构的类型：类引用（看类子树）或接口引用（看实现类）。集合元素不析构。 */
  bool destructible(TypeKind type, const std::string& typeName) const;

  /* @Destruct：零参、: void、每类至多一个；不能同时 @Overwrite；需要对象头（#VERSION 2）。 */
  void validateDestructors();

  /* @Fails（M3 失败值）：可失败函数的返回值通道在 r1（0 = 成功，非 0 = fail 对象）。
     析构不能可失败；接口方法的实现必须与接口的失败性一致（validateInterfaces）；
     构造可以可失败（M3 收口：失败时销毁已建成的基类链）。 */
  void validateFailure();

  /* M4：@Friend 列出的必须是类。 */
  void validateFriends();

  /* ===== M5：泛型单态化 =====
     模板不进常规管线；每个实参组合克隆一份、替换类型参数后按普通类/函数走原管线
     （重载决议、代码生成全部复用）。实例名 = 模板名<实参,...>，全程当普通类型名。 */

  struct TypeArg {
    TypeKind kind = TypeKind::None;
    TypeKind pointee = TypeKind::None;
    int ptrDepth = 0;
    TypeKind alt = TypeKind::None;
    bool volatilePointee = false;
    bool constPointee = false;
    std::string typeName;
    std::string altName;
    std::string text;
  };

  static void splitTop(const std::string& text, std::vector<std::string>& out);

  static bool splitGenericText(const std::string& text, std::string& base, std::vector<std::string>& args);

  std::string substText(const std::string& text, const std::map<std::string, TypeArg>& map);

  TypeArg typeArgFromText(const std::string& text);

  void substDesc(TypeKind& kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt, std::string& typeName, std::string& altName,
                 const std::map<std::string, TypeArg>& map, bool* volatilePointee = nullptr, bool* constPointee = nullptr);

  void substExpr(Expr& expr, const std::map<std::string, TypeArg>& map);

  /* M-A：布局内建节点的类型实参随泛型实参替换。`T*` 形态保留星号（指针是 64，
     不能塌成 T 的值宽）；指向指针/集合的 `T*` 是双重指针，拒绝。 */
  void substLayoutBuiltin(Expr& expr, const std::map<std::string, TypeArg>& map);

  void substStmt(Stmt& stmt, const std::map<std::string, TypeArg>& map);

  void substFunction(Function& fn, const std::map<std::string, TypeArg>& map);

  /* 收集文本里所有 Base<...> 请求（含 args 里嵌套的）。 */
  static void collectRequestText(const std::string& text, std::vector<std::string>& out);

  bool requestWanted(const std::string& request);

  bool hasFunction(const std::string& name) const;

  /* 缺口 5：T : Base 约束——实参必须是该类或其派生（接口约束 = 实现该接口）。
     实参本身还是未实例化的泛型实例名时跳过：它会先被实例化，之后常规类型解析兜底。 */
  void checkBounds(const std::vector<std::string>& params, const std::vector<std::string>& bounds,
                   const std::map<std::string, TypeArg>& map, const std::string& request) {
    for (std::size_t index = 0; index < params.size() && index < bounds.size(); index += 1) {
      const std::string& bound = bounds[index];
      if (bound.empty()) continue;
      const auto found = map.find(params[index]);
      const std::string argName = found == map.end() ? std::string() : found->second.typeName;
      if (findClass(argName) == nullptr && argName.find('<') != std::string::npos) continue;
      bool ok = argName == bound;
      if (!ok && findClass(argName) != nullptr) {
        ok = classDerivesFrom(argName, bound) || classImplements(argName, bound);
      }
      if (!ok) fail("泛型实参不满足约束 " + request + "：" + params[index] + " : " + bound);
    }
  }

  /* M5 驱动：反复扫描具体代码直到所有泛型请求都实例化完（闭包）。 */
  void instantiateAll();
  /* 待实例化文本收集（泛型实参出现过的每一处名字），instantiateAll 每轮先收集再挑请求。 */
  void collectInstanceTexts(std::vector<std::string>& texts);

  /* 克隆进来的函数要接进 combine 构建的 visible 可见集：
     同源互相可见；导入面沿用同源既有函数的可见集（同一文件的 import 集合相同）。 */
  void linkClones();

  /* 可失败操作：@Fails 调用（含派发）、fallible 集合操作（下标/空 pop/缺键）、
     可失败构造的 new（M3 收口）。 */
  bool fallibleExpr(const Expr& expr) const;

  bool sameMethodSignature(const Function& impl, const Function& iface) const;

  bool findImplementation(const std::string& className, const Function& method) const;

  void layoutInterfaces(std::vector<InterfaceDecl>& interfaces);

  void validateInterfaces(const std::vector<ClassDecl>& classes);

  const StructDecl* findStruct(const std::string& name) const;

  StructDecl* findStructMut(std::vector<StructDecl>& structs, const std::string& name);

  /* M-G：union 查表与布局（成员全在偏移 0；sizeof = 成员 sizeof 最大值）。 */
  const UnionDecl* findUnion(const std::string& name) const;

  int unionWords(const std::string& name) const;

  int unionBits(const std::string& name) const;

  /* M-G：成员/字段的原始位宽（字节密度）。标量/指针/枚举按值宽，packed 结构体按
     bits，union 按成员最大宽度；其余（普通结构体、span、string、集合、接口、fn）
     不是字节密度值，返回 -1。 */
  int memberBits(TypeKind kind, TypeKind pointee, const std::string& typeName) const;

  /* 指针目标与层数校验：一层保留既有 string/struct/union/标量等；
     多层只允许标量/结构体/union/枚举，文档化拒绝 string/class/接口/集合/span/closure/void。 */
  void validatePointer(TypeKind kind, TypeKind pointee, const std::string& typeName, int ptrDepth) const;
  bool pointerDescriptorStars(const std::string& desc, std::string& base, int& stars) const;
  void validatePointerDescShape(const std::string& desc) const;

  /* M-G：packed 结构体的字节总宽（位）；不是 packed 结构体时 *bits 不动、返回 false。 */
  bool packedBits(const std::string& name, int& bits) const;

  const EnumDecl* findEnum(const std::string& name) const;

  /** M-J：顶层可见性——类型/常量/成员的模块归属。 */
  std::string typeModule(const std::string& name) const;

  void rejectPrivateType(const std::string& name, const std::string& accessorModule);

  void checkTypeAccess(const std::string& name);

  void checkConstAccess(const std::string& name);

  int structWords(const std::string& name) const;

  /* ===== 批次 3A：tuple[T1,...] 与标准值类型 Option[T]/Result[T,E] =====
     三者都用规范描述（tuple<...>/Option<...>/Result<...>）合成普通 StructDecl 承载内联值语义；
     布局/复制/参数/返回/集合/对象归档复用既有聚合通道。内部字段用 $tag/$value/$error
     （词法器写不出 $ 开头的标识符），元组字段 _0.._N-1 只经受检下标访问。 */
  bool structuresLaidOut_ = false;
  struct PendingValueHelper {
    int fakeId = 0;
    Function function;
  };
  std::vector<PendingValueHelper> pendingValueHelpers_;
  std::map<std::string, int> valueHelperIds_;
  std::map<int, bool> pendingValueHelperFails_;
  int nextValueHelperId_ = 0;
  void collectSyntheticTypes(Unit& unit);
  void collectSyntheticExpr(const Expr& expr, std::vector<std::string>& out) const;
  void collectSyntheticStmt(const Stmt& stmt, std::vector<std::string>& out) const;
  void ensureSyntheticInText(const std::string& text);
  void ensureSyntheticType(const std::string& desc);
  void fillSyntheticField(Field& field, const std::string& desc);
  void layoutSyntheticStruct(StructDecl& decl);
  void checkExprAggregateInit(Expr& expr);
  void checkExprValueMethod(Expr& expr);
  bool tryBuiltinValueConstructor(Expr& expr);
  bool tryTupleSubscript(Expr& expr);
  bool hasUserValueName(const std::string& base) const;
  std::string exprTypeDesc(const Expr& expr) const;
  Expr makeCheckedMemberExpr(Expr base, const Field& field) const;
  const Field* findSyntheticField(const std::string& desc, const std::string& name) const;
  int requestValueHelper(const std::string& desc, const std::string& method);
  void appendPendingValueHelpers();
  void patchPendingHelperExpr(Expr& expr, const std::map<int, int>& mapping) const;
  void patchPendingHelperStmt(Stmt& stmt, const std::map<int, int>& mapping) const;
  void fillValueMetadata(TypeKind& kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt,
                         std::string& typeName, std::string& altName,
                         bool& volatilePointee, bool& constPointee, const std::string& desc);

  /* 方向 A：定长数组 array[T, N] 的真实元素步长（字节）与 64 位字存储跨度。 */
  long long fixedArrayElementStrideBytes(const std::string& elemDesc) const;
  int fixedArrayWords(const std::string& typeName) const;

  /* 批次 3B：fixed[F]/vector[T,N]/complex[T] 的语义辅助。 */
  bool isComplexDesc(const std::string& desc, std::string& elem) const;
  bool validateComplexDesc(const std::string& desc) const;
  void validateVectorDesc(const std::string& desc);
  long long vectorElementStrideBytes(const std::string& elemDesc) const;
  int vectorWords(const std::string& typeName) const;
  bool tryBuiltinTypeConstructor(Expr& expr);
  void checkVectorCtor(Expr& expr);
  bool fixedTypeInfo(const std::string& desc, int& fracBits) const;
  int requestComplexHelper(const std::string& desc, const std::string& op);
  void checkExprComplexMethod(Expr& expr);
  bool rewriteComplexCompound(Expr& expr);
  void checkFixedVectorAssign(Expr& expr);
  Expr makeHelperCall(int fakeId, const Function& helper, std::vector<Expr> args) const;
  Expr makeComplexMember(const std::string& baseName, const std::string& field) const;
  Expr makeZeroScalarDesc(const std::string& elemDesc);
  void appendComplexHelperBody(Function& fn, const std::string& desc, const std::string& op,
                               const std::string& fromDesc = std::string());

  /* M-B：多字值类型的字数：struct = 字段数、span = 2（元素位地址 + 元素个数），
     M-G：union = ceil(sizeof/64)、定长数组 = ceil(N × 元素步长 / 8)；其余一槽。 */
  int valueWords(TypeKind kind, const std::string& typeName) const {
    if (kind == TypeKind::Struct) return structWords(typeName);
    if (kind == TypeKind::Union) return unionWords(typeName);
    if (kind == TypeKind::FixedArray) return fixedArrayWords(typeName);
    if (kind == TypeKind::Vector) return vectorWords(typeName);
    return (kind == TypeKind::Span || kind == TypeKind::Closure || kind == TypeKind::LongDouble) ? 2 : 1;
  }

  // 类名、结构体名、枚举名都先写成名字。类名解析成指针，结构体解析成值，枚举解析成底层整数并保留枚举名。
  // 名字后面的 * 在解析阶段把 pointee 标成 Void，用来和已经解析过的类指针区分。
  void resolveType(TypeKind& kind, TypeKind& pointee, int& ptrDepth, const std::string& typeName);

  TypeKind kindOfName(const std::string& name) const;

  std::string unwrap(const std::string& desc) const;

  void splitMap(const std::string& inner, std::string& key, std::string& value) const;

  void validateDesc(const std::string& desc);

  /* M-B：span[T] 元素类型检查（标量/指针/枚举；ZCP3 起还接受 struct/@Packed/union/long double；
     string/集合/接口/void/嵌套 span/fn/closure/定长数组拒绝）。 */
  void validateSpan(TypeKind& pointee, const std::string& desc);

  /* 方向 A：定长数组元素描述校验（标量、指针、枚举、struct、union、嵌套定长数组）。 */
  void validateFixedArrayDesc(const std::string& desc);

  void repair(TypeKind kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt, std::string& typeName, std::string& altName);

  void fillDesc(Expr& expr, const std::string& desc);

  bool sameCollection(const Expr& expr, TypeKind kind, const std::string& typeName, const std::string& altName) const;

  bool fits(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind alt, const std::string& altName,
            ParamMode mode = ParamMode::None, TypeKind pointee = TypeKind::None, bool volatilePointee = false,
            bool constPointee = false, int ptrDepth = 0) const;

  /* 完全匹配看类型名，不看返回类型。Foo* 和 Bar* 都是指针，不能算成同一个候选。 */
  bool identicalArg(const Expr& expr, const Param& param) const;

  /* M-C：候选带 out/ref 形参而对应实参不是可赋值左值时的专门诊断（bad-out-literal 口径）。 */
  void rejectOutArgShapes(const std::string& name, const std::vector<Expr>& args) const;

  /* M-D：只差 volatile 位的指针流转 = 隐式互转，拒绝并给专门诊断（显式转换才放行）。 */
  bool volatileOnlyMismatch(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind pointee,
                            bool volatilePointee, bool constPointee = false, int ptrDepth = 0) const;
  /* 方向 C：只差 const 位（const T* -> T*）的隐式流转拒绝。 */
  bool constOnlyMismatch(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind pointee,
                         bool volatilePointee, bool constPointee, int ptrDepth = 0) const;
  /* 多层 const 安全规则：T** 不能隐式转成 const T**（防 const 漏洞）。 */
  bool constWidenMismatch(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind pointee,
                          bool volatilePointee, bool constPointee, int ptrDepth) const;
  /* M-D：volatile 指针的解引用不走出参通道（out/ref 写回是普通 store，会丢 volatile 语义）。 */
  bool volatileDeref(const Expr& expr) const;
  /* M-D：调用实参里只差 volatile 位的指针——专门诊断（同 rejectOutArgShapes 口径）。 */
  void rejectVolatileArgShapes(const std::string& name, const std::vector<Expr>& args) const;
  /* 方向 C：调用实参里只差 const 位（const T* -> T*）——专门诊断。 */
  void rejectConstArgShapes(const std::string& name, const std::vector<Expr>& args) const;

  /* M-E：obr::atomic::* 调用的编译期校验（地址 64 位对齐、内存序标注参数）。
     运行时动作（信箱服务序列化、丢读缓存/发布）本轮是余量，见 README 余量清单。 */
  void checkAtomicCall(const Function& target, const Expr& expr);

  /* ===== M-C：out 形参只写检查（函数体收尾跑一遍）=====
     out 形参名不能当值用（读出、按值传参、运算都拒绝）；只允许三种位置：
     赋值目标链根（`x = v`、`x.字段 = v`）、`&x`、out/ref 实参位的左值链（转发）。
     ref 形参读写都行。 */
  void checkOutUse(const Function& function);
  void outUseStmt(const Stmt& stmt);
  void outUseExpr(const Expr& expr, int ctx);
  /* 当前函数的 out 形参槽号（checkOutUse 填；Name.integer 对槽号）。 */
  std::set<int> outSlots_;
  /* 方向 C：只读左值（*const_ptr / const_ptr[i] / 只读聚合字段链）写目标拒绝。 */
  bool readonlyLValue(const Expr& expr) const { return expr.readonly; }

  /* ===== M-F：函数指针 fn(...) =====
     类型文本（TypeKind::Fn + typeName）是规范签名；值 = 裸 64 位代码地址，
     不带闭包上下文。失败性进签名（@Fails fn）。空调用产生失败值（code 4）。 */

  /* 签名文本渲染：与 Parser::describe 同形（类/结构体/枚举名保留原名，指针带 *，
     out/ref 修饰词进参数文本）。 */
  std::string fnDescText(TypeKind kind, TypeKind pointee, const std::string& typeName,
                         const std::string& altName, bool volatilePointee, bool constPointee = false, int ptrDepth = 0) const;

  /* 函数的 fn 签名文本（`@Fails fn(...)` 或 `fn(...)`）。&函数名 的静态类型。 */
  std::string fnSignatureOf(const Function& function, bool closure = false) const;

  /* 签名文本的合法性：拆得开、参数/返回是单字类型（结构体/span 用指针传）。 */
  void validateFnTypeText(const std::string& text) const;

  /* `&函数名`：被调函数必须在可见集里、唯一、不是导入/指令函数；标 addressed 防内联。 */
  void checkExprFnAddress(Expr& expr);
  /* 闭包/绑定方法在 checkExprUnary 里先于普通 & 处理。 */
  bool tryBoundMethodClosure(Expr& expr);

  /* 间接调用 `fptr(实参)`：按签名文本检查实参，结果类型取返回描述。
     prepared = 被调值与实参已在 checkExprCall 里检查过（名字/成员路径）。 */
  void checkExprFnCall(Expr& expr, bool prepared);

  /* 普通调用解析失败后，若名字/成员是 fn 值，收成间接调用（值调用优先于报「没有函数」）。
     memberName 是 -4 成员调用里的成员名（expr.text 已被改写成 Class::name）。 */
  bool tryFnValueCall(Expr& expr, const std::string& memberName);

  /* fn 形参/返回的失败性收窄专门诊断（可失败 fn 不能赋给不可失败 fn）。 */
  bool fnFailsNarrowing(const Expr& expr, TypeKind kind, const std::string& typeName) const;

  /* 调用候选里有 fn 形参、对应实参是 fn 值但失败性收窄——专门诊断（同 rejectOutArgShapes 口径）。 */
  void rejectFnArgShapes(const std::string& name, const std::vector<Expr>& args) const;

  /* 跨映像：导入/导出函数的 fn 签名，以及动态库/PIE 的 fn 类型，编译拒绝。 */
  void validateFnTypes();

  /* ===== 方向 A：闭包 / lambda / 绑定方法 =====
     类型 closure(...):... 是两字值（代码入口 + 环境指针）；需要 #VERSION 2 且只在
     ZCP3/ZBIN 后端支持（--legacy 明确拒绝）。lambda 捕获按值复制到堆上环境；
     &obj.method 捕获对象引用。 */
  struct PendingClosure {
    std::shared_ptr<LambdaDef> def;
    Function function;
  };
  std::vector<PendingClosure> pendingClosures_;
  int nextClosureId_ = 0;

  void checkExprClosureCall(Expr& expr, bool prepared);
  void checkExprLambda(Expr& expr);
  void finishClosureExpr(Expr& expr, std::shared_ptr<LambdaDef> def);
  void appendPendingClosures();
  std::string closureHelperLabel(int id) const;

  /* 成员值调用：obj.cb(...) 的 cb 是 fn 字段时收成间接调用；找不到字段返回 nullptr。 */
  const Field* findMemberField(const Expr& object, const std::string& name) const;

  /* 完全匹配优先。没有完全匹配时，只有一个可加宽的候选才选用。多个可加宽由调用方报歧义。 */
  int pickOverload(const Function& self, const std::string& name, const std::vector<Expr>& args, int& widenedCount) const;

  void layoutEnums(std::vector<EnumDecl>& enums);

  void layoutStructs(std::vector<StructDecl>& structs, bool packedOnly = false);

  /* M-G：union 布局——成员全在偏移 0；成员只能是无析构的值类型
     （标量/指针/枚举/packed 结构体），带 @Destruct 的类引用拒绝。 */
  void layoutUnions(std::vector<UnionDecl>& unions);

  void resolveClassFields(std::vector<ClassDecl>& classes);

  void rejectForeignEnum(const std::string& destName, TypeKind dest, const std::string& srcName, TypeKind src) const;

  /* 调用已经没有匹配时，枚举形参遇到裸整数或别的枚举就给出枚举诊断。
     skip 是形参比实参多出的前缀（构造的 this 是 1，普通调用是 0）。 */
  void rejectEnumArgs(const std::string& name, const std::vector<Expr>& args, std::size_t skip) const;

  bool takeEnum(Expr& expr);

  void checkStmt(Stmt& stmt);
  /* 语句检查的任务域拆分（CheckerStmt.cpp）。 */
  void checkStmtForIn(Stmt& stmt);
  void checkStmtDecl(Stmt& stmt);
  void checkStmtTupleDecl(Stmt& stmt);
  void checkStmtSwitch(Stmt& stmt);
  /* M-H：defer / assert / panic。
     - defer 表达式执行到时登记进 dtorFrames_（合成析构记录），禁 goto；
     - assert 失败 = panic，条件恒假编译期报错；
     - panic 的 file:line 与消息进单元静态串表（slot = 串索引）。 */
  void checkStmtDefer(Stmt& stmt);
  void checkStmtAssert(Stmt& stmt);
  void checkStmtPanic(Stmt& stmt);
  /** assert/panic 的静态消息进单元串表（同 const string 表），返回串索引。 */
  int allocStaticMessage(const std::string& text);
  /** assert 条件的编译期真假：只折纯字面量表达式（真=1 假=0），其余返回 false。 */
  bool constantTruthOf(const Expr& expr, bool& value);

  /* `f()?`（M3）：失败传播后缀。必须是可失败操作，且本位置要有归宿
     （最近的 try，或 @Fails 函数的返回通道）；否则编译失败。 */
  void checkExpr(Expr& expr);

  void checkExprInner(Expr& expr);
  /* 表达式检查的任务域拆分（CheckerExpr.cpp）：Call 的特殊形态（fail.of/集合操作/接口方法）
     先分派，普通调用的重载解析收尾在 checkExprCall；二元运算尾巴在 checkExprBinary。 */
  void checkExprFailOf(Expr& expr);
  void checkExprCollectionCall(Expr& expr);
  /* M-B：span 的构造（span[T](地址, 个数)，-10）与成员调用（s.sub(起, 个数)，-11）。 */
  void checkExprSpanCtor(Expr& expr);
  void checkExprSpanCall(Expr& expr);
  void checkExprStringCall(Expr& expr);
  void checkExprInterfaceCall(Expr& expr);
  void checkExprCall(Expr& expr);
  void checkExprName(Expr& expr);
  void checkExprNew(Expr& expr);
  void checkExprMember(Expr& expr);
  void checkExprCast(Expr& expr);
  void checkExprUnary(Expr& expr);
  void checkExprAssign(Expr& expr);
  void checkExprBinary(Expr& expr);
};

}  // namespace sema
}  // namespace obr
