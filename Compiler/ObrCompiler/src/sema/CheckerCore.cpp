#include "Checker.hpp"

#include "../Diagnostic.hpp"
#include "../Utf8.hpp"
#include "../intrinsic/Intrinsic.hpp"
#include "../type/Type.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace obr {
namespace sema {

  void Checker::run(Unit& unit) {
    functions_ = &unit.functions;
    self_ = -1;
    classes_ = &unit.classes;
    classTemplates_ = &unit.classTemplates;
    functionTemplates_ = &unit.functionTemplates;
    interfaceTemplates_ = &unit.interfaceTemplates;
    structs_ = &unit.structs;
    unions_ = &unit.unions;
    enums_ = &unit.enums;
    constDecls_ = &unit.consts;
    usingDecls_ = &unit.usings;
    declaredNamespaces_ = &unit.namespaces;
    interfaces_ = &unit.interfaces;
    unitStrings_ = &unit.strings;
    unitStructs_ = &unit.structConstants;
    unitClasses_ = &unit.classConstants;
    shared_ = unit.shared;
    pie_ = unit.pie;
    zcp3_ = unit.zcp3;
    version_ = unit.version;
    currentModule_.clear();
    if (!unit.interfaces.empty() && version_ < 2) fail("interface 需要 #VERSION 2");
    /* M3 失败值：内置 fail 类（code/cause/note），追加在类表末尾（已有 class ID 不动）。
       名字保留给内置类型；客程序可以写同形类，但不能叫 fail。 */
    for (const ClassDecl& decl : unit.classes) if (decl.name == "fail") fail("fail 是内置类型名");
    for (const StructDecl& decl : unit.structs) if (decl.name == "fail") fail("fail 是内置类型名");
    for (const EnumDecl& decl : unit.enums) if (decl.name == "fail") fail("fail 是内置类型名");
    for (const InterfaceDecl& decl : unit.interfaces) if (decl.name == "fail") fail("fail 是内置类型名");
    /* M-B：span 保留给切片类型（span[T]）。只挡类型名；函数名不受限
       （obr::ui::span / obr::text::span 等调用形态保持现状）。 */
    for (const ClassDecl& decl : unit.classes) if (decl.name == "span") fail("span 保留给切片类型");
    for (const ClassDecl& decl : unit.classTemplates) if (decl.name == "span") fail("span 保留给切片类型");
    for (const StructDecl& decl : unit.structs) if (decl.name == "span") fail("span 保留给切片类型");
    for (const EnumDecl& decl : unit.enums) if (decl.name == "span") fail("span 保留给切片类型");
    for (const InterfaceDecl& decl : unit.interfaces) if (decl.name == "span") fail("span 保留给切片类型");
    {
      ClassDecl failure;
      failure.name = "fail";
      Field code;
      code.type = TypeKind::Long;
      code.name = "code";
      Field cause;
      cause.type = TypeKind::Ptr;
      cause.typeName = "fail";
      cause.name = "cause";
      Field note;
      note.type = TypeKind::String;
      note.name = "note";
      failure.fields = {code, cause, note};
      unit.classes.push_back(failure);
    }
    /* namespace/using 前端：建立声明索引、校验 using，并把类型位置的非限定名规范化为全限定名。 */
    prepareNameScopes(unit);
    /* M5：泛型单态化——先把所有 Name<...> 请求实例化成普通类/函数，再走常规管线。 */
    instantiateAll();
    /* 批次 3A：扫描全部类型描述，提前登记 tuple/Option/Result 的合成结构体声明，
       让后续 layoutStructs/常量折值/签名解析能像普通 struct 一样使用它们。 */
    structuresLaidOut_ = false;
    collectSyntheticTypes(unit);
    /* M-A 管道调序：布局先于常量折叠。sizeof/offsetof/alignof 与枚举值常量表达式都要
       用布局结果；布局本身只依赖类型名（字段类型解析），不读常量，无循环依赖。
       常量按 loadConstants 的声明序求值（头文件常量先于源文件常量）；头文件常量
       引用另一头文件尚未轮到的常量时按需先折，同模块与源文件常量仍保持声明序。 */
    /* 方向 A：先布局 @Packed 结构体（union 的字节宽度依赖它），再布局 union，
       最后布局普通结构体（可内联带 union/结构体元素的定长数组）。 */
    layoutStructs(unit.structs, true);
    layoutUnions(unit.unions);
    layoutStructs(unit.structs, false);
    structuresLaidOut_ = true;
    layoutInterfaces(unit.interfaces);
    resolveClassFields(unit.classes);
    layoutClasses(unit.classes);
    layoutEnums(unit.enums);
    loadConstants(unit.consts);
    resolveSignatures();
    validateInterfaces(unit.classes);
    for (std::size_t index = 0; index < unit.classes.size(); index += 1) {
      unit.classes[index].id = unit.classes[index].headerWords > 0 ? static_cast<int>(index) + 1 : 0;
    }
    validateFnTypes();
    validateOverrides();
    validateDestructors();
    validateFailure();
    validateFriends();
    for (const Function& fn : *functions_) {
      if (fn.exported && fn.name.rfind("__dtor_", 0) == 0) fail("__dtor_ 前缀保留给运行时 " + fn.name);
      /* M-H：__panic 是 panic/assert 的运行时收尾例程的标签。 */
      if (fn.exported && fn.name.rfind("__panic", 0) == 0) fail("__panic 前缀保留给运行时 " + fn.name);
      /* M-A：sizeof/offsetof/alignof 保留给编译期内建（同 __dtor_ 先例）。 */
      rejectReservedName(shortFunctionName(fn.name));
      /* M-J：private 是模块内符号，不导出（.zdll 导出表只放 public）。 */
      if (fn.exported && fn.isPrivate) fail("private 函数不能 export " + fn.name);
    }
    std::size_t checked = 0;
    for (;;) {
      if (checked < functions_->size()) {
        if ((*functions_)[checked].opcode.empty()) {
          self_ = static_cast<int>(checked);
          checkFunction((*functions_)[checked]);
        }
        checked += 1;
        continue;
      }
      if (pendingClosures_.empty()) break;
      appendPendingClosures();
    }
    appendPendingValueHelpers();
    checkMain();
    unit.staticCount = staticNext_;
  }

  void Checker::checkMain() {
    int found = 0;
    for (const Function& function : *functions_) {
      if (function.name != "main") continue;
      found += 1;
      if (found > 1) fail("main 只能有一份");
      if (function.params.empty()) continue;
      const Param& param = function.params[0];
      const bool args = function.params.size() == 1 && param.mode == ParamMode::None
        && param.type == TypeKind::Array && param.pointee == TypeKind::String && param.typeName == "string";
      if (!args) fail("main 要么没有参数，要么只有一个 array[string]");
    }
  }

  Slot* Checker::find(const std::string& name) {
    for (int index = static_cast<int>(scopes_.size()) - 1; index >= 0; index -= 1) {
      auto found = scopes_[static_cast<std::size_t>(index)].find(name);
      if (found != scopes_[static_cast<std::size_t>(index)].end()) return &found->second;
    }
    return nullptr;
  }

  int Checker::alloc(const std::string& name, TypeKind type, TypeKind pointee, int count, int ptrDepth) {
    if (count < 1) fail("类型没有大小 " + name);
    if (scopes_.back().contains(name)) fail("变量重复 " + name);
    const int slot = words_;
    words_ += count;
    Slot saved;
    saved.type = type;
    saved.pointee = pointee;
    saved.ptrDepth = ptrDepth;
    saved.index = slot;
    saved.words = count;
    scopes_.back()[name] = saved;
    return slot;
  }

  int Checker::allocStatic(const std::string& name, TypeKind type, TypeKind pointee, int ptrDepth) {
    if (scopes_.back().contains(name)) fail("变量重复 " + name);
    const int slot = -1 - staticNext_;
    staticNext_ += 1;
    Slot saved;
    saved.type = type;
    saved.pointee = pointee;
    saved.ptrDepth = ptrDepth;
    saved.index = slot;
    scopes_.back()[name] = saved;
    return slot;
  }

  void Checker::allocConst(const std::string& name, TypeKind type, TypeKind pointee, TypeKind alt, const std::string& typeName, const std::string& altName, Expr value, int ptrDepth) {
    if (scopes_.back().contains(name)) fail("名字重复 " + name);
    rejectReservedName(name);
    Slot saved;
    saved.type = type;
    saved.pointee = pointee;
    saved.ptrDepth = ptrDepth;
    saved.alt = alt;
    saved.typeName = typeName;
    saved.altName = altName;
    saved.index = -1;
    saved.words = 0;
    saved.isConst = true;
    saved.constant = std::move(value);
    scopes_.back()[name] = std::move(saved);
  }

  void Checker::rejectReservedName(const std::string& name) {
    /* M-A：sizeof/offsetof/alignof 保留给编译期内建（同 __dtor_ 先例）：
       参数是类型不是表达式，普通调用形态本就无法解析，不做可遮蔽设计。 */
    if (name == "sizeof" || name == "offsetof" || name == "alignof") {
      fail(name + " 保留给编译期内建");
    }
  }

  void Checker::loadConstants(const std::vector<ConstDecl>& decls) {
    /* 先登记全部声明（名字、模块归属与可见性），再按声明顺序折值。这样跨模块
       头文件即使因装载顺序靠后、常量尚未求值，也能按限定名找到并按需先折；
       同一模块内仍按声明序先后可见（后向引用不开放）。 */
    std::vector<std::string> order;
    order.reserve(decls.size());
    for (const ConstDecl& original : decls) {
      moduleConstDecls_[original.name] = original;
      moduleConstState_[original.name] = 0;
      constModules_[original.name] = original.module;
      if (original.isPrivate) privateConsts_.insert(original.name);
      order.push_back(original.name);
    }
    for (const std::string& name : order) evaluateModuleConst(name);
    currentModule_.clear();
    currentScope_.clear();
    currentFile_.clear();
    currentLine_ = 0;
  }

  void Checker::evaluateModuleConst(const std::string& name) {
    const auto pending = moduleConstDecls_.find(name);
    if (pending == moduleConstDecls_.end()) fail("没有常量 " + name);
    int& state = moduleConstState_[name];
    if (state == 2) return;
    if (state == 1) fail("常量循环引用 " + name);
    state = 1;
    const std::string savedModule = currentModule_;
    const std::string savedScope = currentScope_;
    const std::string savedFile = currentFile_;
    const int savedLine = currentLine_;
    const bool savedFromHeader = currentConstFromHeader_;
    ConstDecl& decl = pending->second;
    currentModule_ = decl.module;
    currentScope_ = decl.scope;
    currentFile_ = decl.file;
    currentLine_ = decl.line;
    currentConstFromHeader_ = decl.fromHeader;
    rejectReservedName(decl.name);
    resolveType(decl.type, decl.pointee, decl.ptrDepth, decl.typeName);
    repair(decl.type, decl.pointee, decl.ptrDepth, decl.alt, decl.typeName, decl.altName);
    if (!constScalar(decl.type)) fail("const 只支持标量或 string " + decl.name);
    Expr value = constantValue(decl.expr);
    if (isUnsigned(decl.type) && !isUnsigned(value.type)
      && (value.kind == Expr::Kind::LitInt || value.kind == Expr::Kind::LitChar)) {
      const int bits = intBits(decl.type);
      const long long number = value.integer;
      if (number < 0 || (bits < 64 && static_cast<unsigned long long>(number) > ((1ULL << bits) - 1))) {
        const std::string where = currentFile_.empty() ? std::string()
          : currentFile_ + ":" + std::to_string(currentLine_ > 0 ? currentLine_ : 1) + ": ";
        fail(where + "常量超出 " + nameOf(decl.type) + " 范围；需要截断请显式转换");
      }
    }
    if (!fits(value, decl.type, decl.typeName, decl.alt, decl.altName, ParamMode::None, decl.pointee, decl.volatilePointee, decl.constPointee, decl.ptrDepth)) {
      rejectForeignEnum(decl.typeName, decl.type, value.typeName, value.type);
      fail("常量 " + decl.name + " 的初值类型不匹配");
    }
    rejectForeignEnum(decl.typeName, decl.type, value.typeName, value.type);
    value = adaptConstant(std::move(value), decl.type, decl.typeName);
    moduleConsts_[decl.name] = std::move(value);
    state = 2;
    currentModule_ = savedModule;
    currentScope_ = savedScope;
    currentFile_ = savedFile;
    currentLine_ = savedLine;
    currentConstFromHeader_ = savedFromHeader;
  }

  void Checker::resolveSignatures() {
    for (Function& function : *functions_) {
      currentModule_ = function.module;
      currentScope_ = function.scope;
      currentFile_ = function.file;
      currentLine_ = function.line;
      const std::string where = (function.origin.empty() ? std::string()
        : function.origin + ":" + std::to_string(function.line > 0 ? function.line : 1) + ": ")
        + function.name + ": ";
      auto validateValueType = [&](TypeKind& kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt,
                                   std::string& typeName, std::string& altName) {
        if (kind != TypeKind::FixedArray && kind != TypeKind::Span && kind != TypeKind::Vector
          && kind != TypeKind::Fixed) return;
        try {
          repair(kind, pointee, ptrDepth, alt, typeName, altName);
        } catch (const Error& error) {
          fail(where + error.what());
        }
      };
      try {
        resolveType(function.ret, function.retPointee, function.retPtrDepth, function.retName);
        validateValueType(function.ret, function.retPointee, function.retPtrDepth, function.retAlt, function.retName, function.retAltName);
      } catch (const Error& error) {
        fail(where + error.what());
      }
      if (function.ret == TypeKind::None) fail("没有类型 " + function.retName);
      for (Param& param : function.params) {
        try {
          resolveType(param.type, param.pointee, param.ptrDepth, param.typeName);
          validateValueType(param.type, param.pointee, param.ptrDepth, param.alt, param.typeName, param.altName);
        } catch (const Error& error) {
          fail(where + error.what());
        }
        if (param.type == TypeKind::Void) fail("参数不能是 void");
        if (param.type == TypeKind::None) fail("没有类型 " + param.typeName);
        /* M-C：out/ref 只面向普通与导入函数。指令头/编译器内建库的出参继续 `long*` + `&x`
           （同一 ABI 槽），它们的调用点是逐函数手写的种植管道。 */
        if (param.mode != ParamMode::None && !function.opcode.empty()) {
          fail("指令和库函数的出参继续写 long* + &x，不用 out/ref " + function.name);
        }
      }
    }
    currentModule_.clear();
    currentScope_.clear();
    currentFile_.clear();
  }

  void Checker::checkFunction(Function& function) {
    scopes_.clear();
    push();
    words_ = 1;
    loops_ = 0;
    sawGoto_ = false;
    tryDepth_ = 0;
    currentModule_ = function.module;
    currentScope_ = function.scope;
    currentFile_ = function.file;
    currentLine_ = function.line;
    resolveType(function.ret, function.retPointee, function.retPtrDepth, function.retName);
    if (function.ret == TypeKind::None) fail("没有类型 " + function.retName);
    repair(function.ret, function.retPointee, function.retPtrDepth, function.retAlt, function.retName, function.retAltName);
    ret_ = function.ret;
    retName_ = function.retName;
    retAlt_ = function.retAlt;
    retAltName_ = function.retAltName;
    retPointee_ = function.retPointee;
    retPtrDepth_ = function.retPtrDepth;
    retVolatilePointee_ = function.retVolatilePointee;
    retConstPointee_ = function.retConstPointee;
    labels_.clear();
    collectLabels(function.body);
    /* 结构体返回值：隐藏目的槽（调用方把目的地址作为第一字参数传进来）。
       M-B：span 是两字值类型，按同一结构体返回通道（retSlot 隐藏目的槽）。 */
    if (function.ret == TypeKind::Struct || function.ret == TypeKind::Union ||
        function.ret == TypeKind::Span || function.ret == TypeKind::Closure ||
        function.ret == TypeKind::LongDouble || function.ret == TypeKind::FixedArray ||
        function.ret == TypeKind::Vector) {
      function.retSlot = words_;
      words_ += 1;
    }
    for (Param& param : function.params) {
      resolveType(param.type, param.pointee, param.ptrDepth, param.typeName);
      if (param.type == TypeKind::Void) fail("参数不能是 void");
      if (param.type == TypeKind::None) fail("没有类型 " + param.typeName);
      repair(param.type, param.pointee, param.ptrDepth, param.alt, param.typeName, param.altName);
      /* M-C：out/ref 形参在被调方序言就是一个地址字槽（ABI 与 T* 同）。 */
      const int paramCount = param.mode == ParamMode::None ? valueWords(param.type, param.typeName) : 1;
      param.slot = alloc(param.name, param.type, param.pointee, paramCount, param.ptrDepth);
      if (Slot* saved = find(param.name)) {
        saved->typeName = param.typeName;
        saved->volatilePointee = param.volatilePointee;
        saved->constPointee = param.constPointee;
        saved->ptrDepth = param.ptrDepth;
        saved->alt = param.alt;
        saved->altName = param.altName;
      }
    }
    if (function.isClosure) {
      function.envSlot = function.params.empty() ? -1 : function.params[0].slot;
      for (ClosureCapture& capture : function.captures) {
        const int count = valueWords(capture.type, capture.typeName);
        capture.words = count;
        capture.slot = alloc(capture.name, capture.type, capture.pointee, count, capture.ptrDepth);
        if (Slot* saved = find(capture.name)) {
          saved->typeName = capture.typeName;
          saved->volatilePointee = capture.volatilePointee;
          saved->constPointee = capture.constPointee;
          saved->ptrDepth = capture.ptrDepth;
          saved->alt = capture.alt;
          saved->altName = capture.altName;
        }
      }
    }
    /* 构造链（Plan 2 M1 定案）：派生构造漏写链式调用时，按明确规则自动调用基类无参构造；
       基类只有带参构造时编译失败。显式链式调用必须是构造体第一条语句、必须调用直接基类。 */
    std::size_t startIndex = 0;
    bool explicitChain = false;
    if (!function.imported && function.opcode.empty() && isConstructor(function)) {
      if (!function.body.empty()) {
        checkStmt(function.body[0]);
        startIndex = 1;
        explicitChain = isCtorChainCall(function, function.body[0]);
      }
      const ClassDecl* self = findClass(function.owner);
      const std::string base = self == nullptr ? std::string() : self->base;
      if (explicitChain) {
        const Function& target = (*functions_)[static_cast<std::size_t>(function.body[0].expr.integer)];
        if (target.owner != base) fail("构造链只能调用直接基类的构造 " + function.name);
        function.body[0].expr.ctorChain = true;
        if (target.fails && !function.fails) fail("基类构造可失败时派生构造也要标 @Fails " + function.name);
      } else if (!base.empty()) {
        const Function* noArg = nullptr;
        bool anyCtor = false;
        for (const Function& fn : *functions_) {
          if (!isConstructor(fn) || fn.owner != base) continue;
          anyCtor = true;
          if (fn.params.size() == 1) noArg = &fn;
        }
        if (noArg != nullptr) {
          Stmt chain;
          chain.kind = Stmt::Kind::Expr;
          chain.line = function.line;
          Expr call;
          call.kind = Expr::Kind::Call;
          call.text = noArg->name;
          call.ctorChain = true;
          Expr selfRef;
          selfRef.kind = Expr::Kind::Name;
          selfRef.text = "this";
          call.kids.push_back(std::move(selfRef));
          chain.expr = std::move(call);
          checkStmt(chain);
          function.body.insert(function.body.begin(), std::move(chain));
          const Function& target = (*functions_)[static_cast<std::size_t>(function.body[0].expr.integer)];
          if (target.fails && !function.fails) fail("基类构造可失败时派生构造也要标 @Fails " + function.name);
        } else if (anyCtor) {
          fail("派生构造没有调用基类构造，基类也没有无参构造 " + function.name);
        }
      }
    }
    for (std::size_t index = startIndex; index < function.body.size(); index += 1) checkStmt(function.body[index]);
    for (std::size_t index = 1; index < function.body.size(); index += 1) {
      if (isCtorChainCall(function, function.body[index])) fail("基类构造必须是派生构造的第一条语句 " + function.name);
    }
    /* 析构自动链（Plan 2 M2）：每个 return 前和函数末尾插基类析构调用；析构体里自己调基类析构会调两次，拒绝。 */
    if (!function.imported && function.opcode.empty() && function.destruct) {
      rejectBaseDtorCalls(function.body, function);
      const ClassDecl* self = findClass(function.owner);
      std::string cursor = self == nullptr ? std::string() : self->base;
      const Function* baseDtor = nullptr;
      while (!cursor.empty() && baseDtor == nullptr) {
        for (const Function& fn : *functions_) {
          if (fn.destruct && fn.owner == cursor) {
            baseDtor = &fn;
            break;
          }
        }
        const ClassDecl* next = findClass(cursor);
        cursor = next == nullptr ? std::string() : next->base;
      }
      if (baseDtor != nullptr) insertBaseDtorCalls(function.body, *baseDtor, function);
    }
    if (sawGoto_ && function.dtorFrame) fail("有析构变量的函数里不能写 goto " + function.name);
    /* M-H：defer 记在析构记录栈上，goto 会跳过登记/执行，同样禁止。 */
    if (sawGoto_ && function.deferFrame) fail("有 defer 的函数里不能写 goto " + function.name);
    /* M-C：out 形参只写检查（收尾跑一遍：形参名不能当值用）。 */
    checkOutUse(function);
    function.words = words_;
    pop();
  }

  void Checker::collectLabels(const std::vector<Stmt>& body) {
    for (const Stmt& stmt : body) {
      if (stmt.kind == Stmt::Kind::Label) {
        if (stmt.name.empty() || !labelText(stmt.name)) fail("标号只能由字母和数字组成 " + stmt.name);
        if (!labels_.insert({stmt.name, 1}).second) fail("标号重复 " + stmt.name);
      }
      if (stmt.kind == Stmt::Kind::Block || stmt.kind == Stmt::Kind::While || stmt.kind == Stmt::Kind::For || stmt.kind == Stmt::Kind::ForIn) collectLabels(stmt.body);
      if (stmt.kind == Stmt::Kind::For) collectLabels(stmt.other);
      if (stmt.kind == Stmt::Kind::If) {
        collectLabels(stmt.body);
        collectLabels(stmt.other);
      }
    }
  }

}  // namespace sema
}  // namespace obr
