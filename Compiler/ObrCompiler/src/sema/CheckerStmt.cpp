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

  namespace {
  // 嵌套语句逐层回退时，只附加最内层可定位的一处，不把外层块重复写入诊断。
  class LocatedStatementError final : public Error {
   public:
    using Error::Error;
  };
  }

  void Checker::checkStmt(Stmt& stmt) try {
    if (stmt.kind == Stmt::Kind::Block) {
      if (!stmt.transparent) push();
      for (Stmt& inner : stmt.body) checkStmt(inner);
      if (!stmt.transparent) pop();
      return;
    }
    if (stmt.kind == Stmt::Kind::Const) {
      resolveType(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.typeName);
      repair(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.alt, stmt.typeName, stmt.altName);
      if (stmt.type == TypeKind::FixedArray) fail("定长数组不支持 const 变量（没有数组字面量）");
      if (stmt.type == TypeKind::Vector) fail("向量不支持 const 变量（请用局部变量或结构体字段）");
      if (stmt.type == TypeKind::Fixed) fail("fixed 不支持 const 变量（请显式用局部变量或结构体字段）");
      if (!constScalar(stmt.type)) fail("Plan 1 首批 const 只支持标量 " + stmt.name);
      Expr value = constantValue(stmt.expr);
      if (isUnsigned(stmt.type) && !isUnsigned(value.type)
        && (value.kind == Expr::Kind::LitInt || value.kind == Expr::Kind::LitChar)) {
        const int bits = intBits(stmt.type);
        const long long number = value.integer;
        if (number < 0 || (bits < 64 && static_cast<unsigned long long>(number) > ((1ULL << bits) - 1))) {
          fail(std::string("常量超出 ") + nameOf(stmt.type) + " 范围；需要截断请显式转换");
        }
      }
      if (!fits(value, stmt.type, stmt.typeName, stmt.alt, stmt.altName, ParamMode::None, stmt.pointee, stmt.volatilePointee, stmt.constPointee, stmt.ptrDepth)) {
        rejectForeignEnum(stmt.typeName, stmt.type, value.typeName, value.type);
        fail("常量 " + stmt.name + " 的初值类型不匹配");
      }
      rejectForeignEnum(stmt.typeName, stmt.type, value.typeName, value.type);
      value = adaptConstant(std::move(value), stmt.type, stmt.typeName);
      stmt.expr = value;
      stmt.words = 0;
      allocConst(stmt.name, stmt.type, stmt.pointee, stmt.alt, stmt.typeName, stmt.altName, std::move(value), stmt.ptrDepth);
      return;
    }
    if (stmt.kind == Stmt::Kind::ForIn) {
      checkStmtForIn(stmt);
      return;
    }
    if (stmt.kind == Stmt::Kind::Switch) {
      checkStmtSwitch(stmt);
      return;
    }
    if (stmt.kind == Stmt::Kind::Fallthrough) {
      if (switchDepth_ == 0) fail("fallthrough 只能写在 switch 的 case 里");
      return;
    }
    if (stmt.kind == Stmt::Kind::Decl) {
      checkStmtDecl(stmt);
      return;
    }
    if (stmt.kind == Stmt::Kind::TupleDecl) {
      checkStmtTupleDecl(stmt);
      return;
    }
    /* M-H：defer / assert / panic。 */
    if (stmt.kind == Stmt::Kind::Defer) {
      checkStmtDefer(stmt);
      return;
    }
    if (stmt.kind == Stmt::Kind::Assert) {
      checkStmtAssert(stmt);
      return;
    }
    if (stmt.kind == Stmt::Kind::Panic) {
      checkStmtPanic(stmt);
      return;
    }
    if (stmt.kind == Stmt::Kind::For) {
      push();
      for (Stmt& inner : stmt.other) checkStmt(inner);
      if (stmt.expr.type == TypeKind::None && stmt.expr.kind == Expr::Kind::LitInt) {
        stmt.expr.kind = Expr::Kind::LitBool;
        stmt.expr.integer = 1;
        stmt.expr.type = TypeKind::Boolean;
      }
      checkExpr(stmt.expr);
      if (stmt.expr.type == TypeKind::Void) fail("条件不能是 void");
      if (stmt.expr.type == TypeKind::Vector) fail("条件不能是向量值");
      if (stmt.expr.type == TypeKind::Struct) {
        std::string ce;
        if (isComplexDesc(stmt.expr.typeName, ce)) fail("条件不能是 complex 值");
      }
      loops_ += 1;
      for (Stmt& inner : stmt.body) checkStmt(inner);
      loops_ -= 1;
      pop();
      return;
    }
    if (stmt.kind == Stmt::Kind::If || stmt.kind == Stmt::Kind::While) {
      checkExpr(stmt.expr);
      if (stmt.expr.type == TypeKind::Void) fail("条件不能是 void");
      if (stmt.expr.type == TypeKind::Vector) fail("条件不能是向量值");
      if (stmt.expr.type == TypeKind::Struct) {
        std::string ce;
        if (isComplexDesc(stmt.expr.typeName, ce)) fail("条件不能是 complex 值");
      }
      if (stmt.kind == Stmt::Kind::While) loops_ += 1;
      push();
      for (Stmt& inner : stmt.body) checkStmt(inner);
      pop();
      if (stmt.kind == Stmt::Kind::While) loops_ -= 1;
      push();
      for (Stmt& inner : stmt.other) checkStmt(inner);
      pop();
      return;
    }
    if (stmt.kind == Stmt::Kind::Try) {
      if (version_ < 2) fail("try 需要 #VERSION 2");
      tryDepth_ += 1;
      push();
      for (Stmt& inner : stmt.body) checkStmt(inner);
      pop();
      tryDepth_ -= 1;
      push();
      resolveType(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.typeName);
      if (!(stmt.type == TypeKind::Ptr && stmt.typeName == "fail")) fail("catch 的变量必须是 fail 类型");
      stmt.slot = alloc(stmt.name, stmt.type, stmt.pointee, 1, stmt.ptrDepth);
      if (Slot* saved = find(stmt.name)) {
        saved->typeName = stmt.typeName;
        saved->ptrDepth = stmt.ptrDepth;
        saved->alt = stmt.alt;
        saved->altName = stmt.altName;
      }
      for (Stmt& inner : stmt.other) checkStmt(inner);
      pop();
      return;
    }
    if (stmt.kind == Stmt::Kind::Throw) {
      if (version_ < 2) fail("throw 需要 #VERSION 2");
      checkExpr(stmt.expr);
      if (!(stmt.expr.type == TypeKind::Ptr && stmt.expr.typeName == "fail")) fail("throw 的值必须是 fail 类型");
      return;
    }
    if (stmt.kind == Stmt::Kind::Break) {
      if (loops_ < 1 && switchDepth_ < 1) fail("break 只能写在循环或 switch 里");
      return;
    }
    if (stmt.kind == Stmt::Kind::Continue) {
      if (loops_ < 1) fail("continue 只能写在循环里");
      return;
    }
    if (stmt.kind == Stmt::Kind::Goto) {
      if (labels_.find(stmt.name) == labels_.end()) fail("没有标号 " + stmt.name);
      sawGoto_ = true;
      return;
    }
    if (stmt.kind == Stmt::Kind::Label) return;
    if (stmt.kind == Stmt::Kind::Return) {
      const bool hasValue = !(stmt.expr.kind == Expr::Kind::LitInt && stmt.expr.type == TypeKind::None && stmt.expr.kids.empty());
      if (ret_ == TypeKind::Void) {
        if (hasValue) fail("void 函数不能返回值");
        return;
      }
      if (!hasValue) fail("函数必须返回值");
      checkExpr(stmt.expr);
      /* M-D：volatile↔普通指针的返回流转同样隐式拒绝。 */
      if (volatileOnlyMismatch(stmt.expr, ret_, retName_, retPointee_, retVolatilePointee_, retConstPointee_, retPtrDepth_)) {
        fail("volatile 指针和普通指针不能隐式互转，要显式转换");
      }
      if (constOnlyMismatch(stmt.expr, ret_, retName_, retPointee_, retVolatilePointee_, retConstPointee_, retPtrDepth_)) {
        fail("只读指针不能隐式转成可写指针，要显式转换");
      }
      if (constWidenMismatch(stmt.expr, ret_, retName_, retPointee_, retVolatilePointee_, retConstPointee_, retPtrDepth_)) {
        fail("可写多层指针不能隐式转成只读多层指针，要显式转换");
      }
      if (fnFailsNarrowing(stmt.expr, ret_, retName_)) {
        fail("可失败 fn 不能赋给不可失败 fn（失败性不能收窄）");
      }
      if (!fits(stmt.expr, ret_, retName_, retAlt_, retAltName_, ParamMode::None, retPointee_, retVolatilePointee_, retConstPointee_, retPtrDepth_)) {
        rejectForeignEnum(retName_, ret_, stmt.expr.typeName, stmt.expr.type);
        fail(std::string("返回类型是 ") + typeText(stmt.expr.type, stmt.expr.typeName, stmt.expr.alt, stmt.expr.altName, stmt.expr.pointee, stmt.expr.volatilePointee, ParamMode::None, stmt.expr.constPointee, stmt.expr.ptrDepth) + "，函数要求 " + typeText(ret_, retName_, retAlt_, retAltName_, retPointee_, retVolatilePointee_, ParamMode::None, retConstPointee_, retPtrDepth_));
      }
      rejectForeignEnum(retName_, ret_, stmt.expr.typeName, stmt.expr.type);
      return;
    }
    if (stmt.kind == Stmt::Kind::Expr) checkExpr(stmt.expr);
  } catch (const LocatedStatementError&) {
    throw;
  } catch (const Error& error) {
    if (stmt.line <= 0 || !functions_ || self_ < 0 || static_cast<std::size_t>(self_) >= functions_->size()) throw;
    const Function& function = (*functions_)[self_];
    throw LocatedStatementError(function.origin + ":" + std::to_string(stmt.line) + ": " +
                                function.name + ": " + error.what());
  }

void Checker::checkStmtForIn(Stmt& stmt) {
      checkExpr(stmt.expr);
      Expr element;
      if (stmt.expr.type == TypeKind::String) {
        element.type = TypeKind::Char;
      } else if (stmt.expr.type == TypeKind::Array || stmt.expr.type == TypeKind::List
        || stmt.expr.type == TypeKind::Set || stmt.expr.type == TypeKind::Map
        || stmt.expr.type == TypeKind::Span || stmt.expr.type == TypeKind::FixedArray) {
        if (stmt.expr.typeName.empty()) fail("for-in 的集合缺少元素类型");
        if (stmt.expr.type == TypeKind::FixedArray) {
          std::string elemDesc;
          long long count = 0;
          if (!splitFixedArrayText(stmt.expr.typeName, elemDesc, count)) fail("定长数组类型不完整");
          fillDesc(element, elemDesc);
        } else {
          fillDesc(element, stmt.expr.typeName);
        }
        const bool keyed = stmt.expr.type == TypeKind::Set || stmt.expr.type == TypeKind::Map;
        if (keyed && (element.type == TypeKind::Struct || element.type == TypeKind::Union
          || element.type == TypeKind::Span || element.type == TypeKind::FixedArray
          || element.type == TypeKind::Vector)) {
          fail(stmt.expr.type == TypeKind::Map
            ? "map for-in 的键不能是 struct、union 或 span"
            : "set for-in 的元素不能是 struct、union 或 span");
        }
        if (keyed && element.type == TypeKind::LongDouble) {
          fail(stmt.expr.type == TypeKind::Map
            ? "map for-in 的键不能是 long double"
            : "set for-in 的元素不能是 long double");
        }
      } else {
        const InterfaceDecl* iterable = findInterface("Iterable");
        if (iterable == nullptr) fail("for-in 目前只支持 array、list、set、map、span、string，或实现了 Iterable 的类");
        if (stmt.expr.type == TypeKind::Ptr) {
          if (!classImplements(stmt.expr.typeName, "Iterable")) fail("for-in 的类没有实现 Iterable");
        } else if (stmt.expr.type != TypeKind::Interface || stmt.expr.typeName != "Iterable") {
          fail("for-in 目前只支持 array、list、set、map、span、string，或实现了 Iterable 的类");
        }
        const Function* hasNext = nullptr;
        const Function* next = nullptr;
        for (const Function& method : iterable->methods) {
          const std::string name = shortFunctionName(method.name);
          if (name == "hasNext") hasNext = &method;
          if (name == "next") next = &method;
        }
        if (hasNext == nullptr || next == nullptr) fail("Iterable 接口需要 hasNext() 和 next()");
        if (!hasNext->params.empty() || hasNext->ret != TypeKind::Boolean) fail("Iterable.hasNext 必须返回 boolean 且没有参数");
        if (!next->params.empty()) fail("Iterable.next 不能有参数");
        element.type = next->ret;
        element.typeName = next->retName;
        element.pointee = next->retPointee;
        element.ptrDepth = next->retPtrDepth;
        element.volatilePointee = next->retVolatilePointee;
        element.constPointee = next->retConstPointee;
        element.alt = next->retAlt;
        element.altName = next->retAltName;
      }
      if (stmt.declares) {
        resolveType(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.typeName);
        repair(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.alt, stmt.typeName, stmt.altName);
        if (stmt.type == TypeKind::Void || stmt.type == TypeKind::None) fail("for-in 变量类型不对");
      } else {
        Slot* slot = find(stmt.name);
        if (slot == nullptr) fail("没有变量 " + stmt.name);
        stmt.slot = slot->index;
        stmt.type = slot->type;
        stmt.pointee = slot->pointee;
        stmt.ptrDepth = slot->ptrDepth;
        stmt.volatilePointee = slot->volatilePointee;
        stmt.alt = slot->alt;
        stmt.typeName = slot->typeName;
        stmt.altName = slot->altName;
        stmt.constPointee = slot->constPointee;
      }
      const bool namedAggregate = stmt.type == TypeKind::Struct || stmt.type == TypeKind::Union
        || stmt.type == TypeKind::Span || stmt.type == TypeKind::FixedArray;
      const bool exactSpanType = stmt.expr.type == TypeKind::Span
        && (element.type == TypeKind::Fn || stmt.type == TypeKind::Fn
          || findEnum(element.typeName) != nullptr || findEnum(stmt.typeName) != nullptr);
      /* set/map 都按“键描述”精确比较；map 的 alt/altName 是值描述，不参与
         循环变量匹配，只有嵌套集合作为键时 element 自己的 alt/altName 才比较。 */
      const bool exactKeyedType = stmt.expr.type == TypeKind::Set || stmt.expr.type == TypeKind::Map;
      const bool same = element.type == stmt.type
        && (stmt.type != TypeKind::Ptr || (element.pointee == stmt.pointee
          && element.constPointee == stmt.constPointee
          && effectivePtrDepth(element.type, element.ptrDepth) == effectivePtrDepth(stmt.type, stmt.ptrDepth)))
        && element.volatilePointee == stmt.volatilePointee
        && (!exactKeyedType || (element.typeName == stmt.typeName && element.alt == stmt.alt
          && element.altName == stmt.altName))
        && ((stmt.type != TypeKind::Ptr && stmt.type != TypeKind::Interface && !namedAggregate && !exactSpanType)
          || element.typeName == stmt.typeName);
      if (!same) fail("for-in 变量类型和集合元素类型不一致");
      rejectForeignEnum(stmt.typeName, stmt.type, element.typeName, element.type);
      push();
      if (stmt.declares) {
        const int forInWords = valueWords(stmt.type, stmt.typeName);
        stmt.slot = alloc(stmt.name, stmt.type, stmt.pointee, forInWords, stmt.ptrDepth);
        if (Slot* saved = find(stmt.name)) {
          saved->typeName = stmt.typeName;
          saved->constPointee = stmt.constPointee;
          saved->volatilePointee = stmt.volatilePointee;
          saved->ptrDepth = stmt.ptrDepth;
          saved->alt = stmt.alt;
          saved->altName = stmt.altName;
        }
      }
      loops_ += 1;
      for (Stmt& inner : stmt.body) checkStmt(inner);
      loops_ -= 1;
      pop();
      return;
    }

void Checker::checkStmtTupleDecl(Stmt& stmt) {
      /* 批次 3A 后续：`var (a, b) = expr;` 在 Sema 展开为透明块：
         先求值 RHS 一次存入合成 tuple 临时量，再按字段下标逐个值拷贝初始化绑定变量。
         透明块不创建新名字/析构作用域，因此绑定变量留在当前作用域。 */
      checkExpr(stmt.expr);
      std::string base;
      std::vector<std::string> args;
      if (stmt.expr.type != TypeKind::Struct || stmt.expr.typeName.empty()
        || !splitSyntheticTypeText(stmt.expr.typeName, base, args) || base != "tuple") {
        fail("元组解构右侧必须是 tuple 值");
      }
      const StructDecl* decl = findStruct(stmt.expr.typeName);
      if (decl == nullptr) fail("元组解构的类型布局不完整 " + stmt.expr.typeName);
      if (decl->fields.size() != stmt.names.size()) {
        fail("元组解构数量不匹配：需要 " + std::to_string(decl->fields.size()) + " 个变量，得到 " +
             std::to_string(stmt.names.size()) + " 个");
      }
      std::set<std::string> seenNames;
      for (const std::string& name : stmt.names) {
        if (!seenNames.insert(name).second) fail("元组解构变量重复 " + name);
      }
      std::string tempName;
      do {
        tempName = "__obr_tuple_tmp_" + std::to_string(tupleTempNext_++);
      } while (find(tempName) != nullptr);

      Stmt tempDecl;
      tempDecl.kind = Stmt::Kind::Decl;
      tempDecl.line = stmt.line;
      tempDecl.name = tempName;
      tempDecl.type = TypeKind::Struct;
      tempDecl.typeName = stmt.expr.typeName;
      tempDecl.expr = std::move(stmt.expr);
      tempDecl.initChecked = true;

      std::vector<Stmt> body;
      body.push_back(std::move(tempDecl));
      for (std::size_t index = 0; index < stmt.names.size(); index += 1) {
        const Field& field = decl->fields[index];
        Stmt bind;
        bind.kind = Stmt::Kind::Decl;
        bind.line = stmt.line;
        bind.name = stmt.names[index];
        bind.type = field.type;
        bind.pointee = field.pointee;
        bind.ptrDepth = field.ptrDepth;
        bind.volatilePointee = field.volatilePointee;
        bind.constPointee = field.constPointee;
        bind.alt = field.alt;
        bind.typeName = field.typeName;
        bind.altName = field.altName;
        Expr tempRef;
        tempRef.kind = Expr::Kind::Name;
        tempRef.text = tempName;
        Expr indexExpr;
        indexExpr.kind = Expr::Kind::LitInt;
        indexExpr.integer = static_cast<long long>(index);
        indexExpr.type = TypeKind::Int;
        Expr subscript;
        subscript.kind = Expr::Kind::Binary;
        subscript.op = Tok::LBracket;
        subscript.kids.push_back(std::move(tempRef));
        subscript.kids.push_back(std::move(indexExpr));
        bind.expr = std::move(subscript);
        body.push_back(std::move(bind));
      }
      stmt.kind = Stmt::Kind::Block;
      stmt.transparent = true;
      stmt.body = std::move(body);
      stmt.other.clear();
      stmt.names.clear();
      checkStmt(stmt);
    }

void Checker::checkStmtDecl(Stmt& stmt) {
      if (stmt.expr.kind != Expr::Kind::LitInt || stmt.expr.type != TypeKind::None) {
        if (stmt.expr.kind != Expr::Kind::LitInt || !stmt.expr.text.empty() || stmt.expr.kids.size() > 0 || stmt.name.empty()) {
          // 有初始化式时检查；没有初始化式时 expr 是默认 LitInt 且 type 为 None。
        }
      }
      const bool hasInit = !(stmt.expr.kind == Expr::Kind::LitInt && stmt.expr.type == TypeKind::None && stmt.expr.kids.empty() && stmt.expr.integer == 0 && stmt.expr.text.empty());
      resolveType(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.typeName);
      repair(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.alt, stmt.typeName, stmt.altName);
      if (stmt.type == TypeKind::Void) fail("变量不能是 void");
      if (stmt.type == TypeKind::None) fail("没有类型 " + stmt.typeName);
      if (stmt.type == TypeKind::Struct && stmt.isStatic) fail("结构体不能是 static");
      if (stmt.type == TypeKind::Union && stmt.isStatic) fail("union 不能是 static");
      if (stmt.type == TypeKind::FixedArray && stmt.isStatic) fail("定长数组不能是 static（值类型内联，请用局部变量或结构体字段）");
      if (stmt.type == TypeKind::Vector && stmt.isStatic) fail("向量不能是 static（值类型内联，请用局部变量或结构体字段）");
      if (stmt.type == TypeKind::Span && stmt.isStatic) fail("span 不能是 static");
      if (stmt.type == TypeKind::Closure && stmt.isStatic) fail("闭包不能是 static");
      if (stmt.type == TypeKind::LongDouble && stmt.isStatic) fail("static long double 不支持（两字值请用局部变量或 const）");
      const int count = valueWords(stmt.type, stmt.typeName);
      stmt.words = count;
      if (hasInit) {
        if (!stmt.initChecked) checkExpr(stmt.expr);
        /* M-B：span 初值同结构体——只能用同类型、可给出地址的两字值（值拷贝初值）。
           方向 A：定长数组初值同样按存储块值拷贝。 */
        if (stmt.type == TypeKind::Struct || stmt.type == TypeKind::Span || stmt.type == TypeKind::Union
          || stmt.type == TypeKind::FixedArray) {
          const Expr& init = stmt.expr;
          const bool fromStruct = init.type == stmt.type && init.typeName == stmt.typeName;
          const bool addressable = init.kind == Expr::Kind::Name || init.kind == Expr::Kind::Member
            || (init.kind == Expr::Kind::Binary && init.op == Tok::LBracket)
            || init.kind == Expr::Kind::Call || init.kind == Expr::Kind::VirtualCall
            || init.kind == Expr::Kind::Dispatch || init.kind == Expr::Kind::AggregateInit
            || (init.kind == Expr::Kind::Unary && init.op == Tok::Star);
          if (!fromStruct || !addressable) {
            if (stmt.type == TypeKind::Struct && isSyntheticTypeDesc(stmt.typeName)) {
              fail(std::string("值类型初值类型不匹配：需要 ") + stmt.typeName + "，得到 " +
                   typeText(stmt.expr.type, stmt.expr.typeName, stmt.expr.alt, stmt.expr.altName,
                            stmt.expr.pointee, stmt.expr.volatilePointee, ParamMode::None,
                            stmt.expr.constPointee, stmt.expr.ptrDepth));
            }
            fail(stmt.type == TypeKind::Union
              ? "union 初值必须是同类型的变量、字段、下标或调用结果"
              : (stmt.type == TypeKind::FixedArray
                ? "定长数组初值必须是同类型的变量、字段、下标或调用结果"
                : "结构体初值必须是同类型的变量、字段、下标或调用结果"));
          }
        }
        if (volatileOnlyMismatch(stmt.expr, stmt.type, stmt.typeName, stmt.pointee, stmt.volatilePointee, stmt.constPointee, stmt.ptrDepth)) {
          /* M-D：volatile↔普通指针的初值流转同样隐式拒绝。 */
          fail("volatile 指针和普通指针不能隐式互转，要显式转换");
        }
        if (constOnlyMismatch(stmt.expr, stmt.type, stmt.typeName, stmt.pointee, stmt.volatilePointee, stmt.constPointee, stmt.ptrDepth)) {
          fail("只读指针不能隐式转成可写指针，要显式转换");
        }
        if (constWidenMismatch(stmt.expr, stmt.type, stmt.typeName, stmt.pointee, stmt.volatilePointee, stmt.constPointee, stmt.ptrDepth)) {
          fail("可写多层指针不能隐式转成只读多层指针，要显式转换");
        }
        if (fnFailsNarrowing(stmt.expr, stmt.type, stmt.typeName)) {
          /* M-F：失败性收窄拒绝（可失败 fn 不能赋给不可失败 fn）。 */
          fail("可失败 fn 不能赋给不可失败 fn（失败性不能收窄）");
        }
        if (!fits(stmt.expr, stmt.type, stmt.typeName, stmt.alt, stmt.altName, ParamMode::None, stmt.pointee, stmt.volatilePointee, stmt.constPointee, stmt.ptrDepth)) {
          rejectForeignEnum(stmt.typeName, stmt.type, stmt.expr.typeName, stmt.expr.type);
          fail(std::string("不能把 ") + typeText(stmt.expr.type, stmt.expr.typeName, stmt.expr.alt, stmt.expr.altName, stmt.expr.pointee, stmt.expr.volatilePointee, ParamMode::None, stmt.expr.constPointee, stmt.expr.ptrDepth) + " 赋给 " + typeText(stmt.type, stmt.typeName, stmt.alt, stmt.altName, stmt.pointee, stmt.volatilePointee, ParamMode::None, stmt.constPointee, stmt.ptrDepth));
        }
        rejectForeignEnum(stmt.typeName, stmt.type, stmt.expr.typeName, stmt.expr.type);
      }
      stmt.slot = stmt.isStatic ? allocStatic(stmt.name, stmt.type, stmt.pointee, stmt.ptrDepth) : alloc(stmt.name, stmt.type, stmt.pointee, count, stmt.ptrDepth);
      if (Slot* saved = find(stmt.name)) {
        saved->typeName = stmt.typeName;
        saved->volatilePointee = stmt.volatilePointee;
        saved->constPointee = stmt.constPointee;
        saved->ptrDepth = stmt.ptrDepth;
        saved->alt = stmt.alt;
        saved->altName = stmt.altName;
      }
      /* 带析构的所有权变量：只有 new 直接初始化的才析构（引用语义下别名析构会重复跑）。
         M2 触发点 (d)（2026-11-06）：所有权变量在帧里多占 3 个字放影子析构记录
         {对象引用, 析构函数标签, 前一条}，构造成功后压进任务栈的记录链。 */
      if (!stmt.isStatic && stmt.expr.kind == Expr::Kind::New && findClass(stmt.expr.text) != nullptr
        && findDtor(stmt.expr.text) != nullptr) {
        stmt.recordSlot = words_;
        words_ += 3;
        (*functions_)[static_cast<std::size_t>(self_)].dtorFrame = true;
      }
      return;
    }

/* ===== M-H：defer / assert / panic（Sema） ===== */

namespace {

/* 消息里的文件名取交付给 obrc 的路径的最后一段（与对照表的「源文件」同源、
   但 panic 是给人看的诊断，只留文件名）。 */
std::string fileBase(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

/* defer 表达式里不许出现失败传播 / 可失败操作（清扫路径没有失败的归宿）。 */
bool propagatesAnywhere(const Expr& expr) {
  if (expr.propagates) return true;
  for (const Expr& kid : expr.kids) {
    if (propagatesAnywhere(kid)) return true;
  }
  return false;
}

/* 纯字面量形态：可以交给 constantValue 折（不做普适常量传播，够 assert 恒假检查用）。 */
bool literalShape(const Expr& expr) {
  if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitFloat
    || expr.kind == Expr::Kind::LitBool || expr.kind == Expr::Kind::LitChar
    || expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::LitUndefined) return true;
  if (expr.kind == Expr::Kind::Unary && expr.kids.size() == 1) return literalShape(expr.kids[0]);
  if (expr.kind == Expr::Kind::Cast && expr.kids.size() == 1) return literalShape(expr.kids[0]);
  if ((expr.kind == Expr::Kind::Binary || expr.kind == Expr::Kind::Ternary)
    && !expr.kids.empty()) {
    for (const Expr& kid : expr.kids) {
      if (!literalShape(kid)) return false;
    }
    return true;
  }
  return false;
}

/* panic/assert 的消息要按八位组写 fd 2：把 UTF-8 字节序列收成「一个字节一个标量」
   的静态串（下标 < 0x80 原样，>= 0x80 编成 U+00XX 两字节），串表解码后每个标量
   正好是一个 UTF-8 八位组，发送循环按 `and 255` 原样写出。 */
std::string bytesAsScalars(const std::string& text) {
  std::string out;
  for (const char unit : text) {
    const unsigned char octet = static_cast<unsigned char>(unit);
    if (octet < 0x80) {
      out.push_back(static_cast<char>(octet));
    } else {
      out.push_back(static_cast<char>(0xC0 | (octet >> 6)));
      out.push_back(static_cast<char>(0x80 | (octet & 0x3F)));
    }
  }
  return out;
}

}  // namespace

int Checker::allocStaticMessage(const std::string& text) {
  /* panic/assert 的 file:line 与消息走 const string 静态串表（不依赖 .debug 读表）。 */
  if (shared_) fail("动态库里不能写 panic/assert（消息串表只在程序入口初始化）");
  if (unitStrings_ == nullptr) fail("字符串常量表还没有准备");
  unitStrings_->push_back(bytesAsScalars(text));
  return static_cast<int>(unitStrings_->size()) - 1;
}

bool Checker::constantTruthOf(const Expr& expr, bool& value) {
  if (!literalShape(expr)) return false;
  const Expr folded = constantValue(expr);
  if (folded.kind != Expr::Kind::LitInt && folded.kind != Expr::Kind::LitBool
    && folded.kind != Expr::Kind::LitChar && folded.kind != Expr::Kind::LitFloat) return false;
  value = constantTrue(folded);
  return true;
}

void Checker::checkStmtDefer(Stmt& stmt) {
  if (propagatesAnywhere(stmt.expr)) {
    fail("defer 表达式里不能写 ?：放弃清扫路径没有失败归宿");
  }
  checkExpr(stmt.expr);
  const Expr::Kind kind = stmt.expr.kind;
  if (kind != Expr::Kind::Call && kind != Expr::Kind::VirtualCall
    && kind != Expr::Kind::Dispatch && kind != Expr::Kind::Assign) {
    fail("defer 后面只能是函数调用或赋值");
  }
  if (fallibleExpr(stmt.expr)) {
    fail("defer 表达式里不能有可失败操作：失败值在放弃清扫路径没有归宿");
  }
  /* 合成析构记录：armed 标志 1 字 + 影子记录 3 字（对象/标签/前一条 → defer 记
     外层帧基址/清扫桩标签/前一条）。带 defer 的函数禁 goto、禁内联。 */
  stmt.slot = words_;
  words_ += 1;
  stmt.recordSlot = words_;
  words_ += 3;
  (*functions_)[static_cast<std::size_t>(self_)].deferFrame = true;
}

void Checker::checkStmtAssert(Stmt& stmt) {
  checkExpr(stmt.expr);
  if (stmt.expr.type == TypeKind::Void) fail("assert 的条件不能是 void");
  bool truth = false;
  if ((integral(stmt.expr.type) || stmt.expr.type == TypeKind::Boolean
      || stmt.expr.type == TypeKind::Float || stmt.expr.type == TypeKind::Double)
    && constantTruthOf(stmt.expr, truth) && !truth) {
    fail("assert 的条件是常量假：编译期就失败");
  }
  const Function& self = (*functions_)[static_cast<std::size_t>(self_)];
  std::string text = fileBase(self.origin) + ":" + std::to_string(stmt.line) + ": assert failed";
  if (!stmt.message.empty()) text += ": " + stmt.message;
  /* 恒真的 assert 也照常发运行时检查（assert 不剔除）。 */
  stmt.slot = allocStaticMessage(text);
}

void Checker::checkStmtPanic(Stmt& stmt) {
  const Function& self = (*functions_)[static_cast<std::size_t>(self_)];
  const std::string text = fileBase(self.origin) + ":" + std::to_string(stmt.line) + ": " + stmt.message;
  stmt.slot = allocStaticMessage(text);
}

void Checker::checkStmtSwitch(Stmt& stmt) {
      checkExpr(stmt.expr);
      const TypeKind selector = stmt.expr.type;
      const bool textual = selector == TypeKind::String;
      push();
      std::set<long long> seen;
      std::set<std::string> seenText;
      bool hasDefault = false;
      for (Stmt& arm : stmt.body) {
        if (arm.kind == Stmt::Kind::Default) {
          if (hasDefault) fail("switch 只能有一个 default");
          hasDefault = true;
          switchDepth_ += 1;
          for (Stmt& inner : arm.body) checkStmt(inner);
          switchDepth_ -= 1;
          continue;
        }
        if (arm.kind != Stmt::Kind::Case) fail("switch 里只能写 case 或 default");
        Expr value = constantValue(arm.expr);
        if (textual) {
          /* 字符串 switch 只收字面量或 const string，按标量内容判重。 */
          std::string text;
          if (!stringConstantText(value, text)) fail("case 值必须是字符串字面量或 const string");
          if (!seenText.insert(text).second) fail("case 值重复");
          if (value.kind != Expr::Kind::LitStringStatic) {
            if (shared_) fail("const string 在动态库里还没接");
            if (unitStrings_ == nullptr) fail("字符串常量表还没有准备");
            unitStrings_->push_back(text);
            value.kind = Expr::Kind::LitStringStatic;
            value.integer = static_cast<long long>(unitStrings_->size()) - 1;
            value.type = TypeKind::String;
            value.text.clear();
          }
          arm.expr = value;
          arm.type = TypeKind::String;
          switchDepth_ += 1;
          for (Stmt& inner : arm.body) checkStmt(inner);
          switchDepth_ -= 1;
          continue;
        }
        if (value.kind != Expr::Kind::LitInt && value.kind != Expr::Kind::LitChar) {
          fail("case 值必须是整数常量");
        }
        /* 选择子是枚举时，case 必须是同一个枚举或显式转换，不接受裸整数。 */
        rejectForeignEnum(stmt.expr.typeName, selector, value.typeName, value.type);
        const long long number = value.integer;
        if (selector == TypeKind::Byte && (number < 0 || number > 255)) fail("case 值超出 byte 范围");
        if (selector == TypeKind::Short && (number < std::numeric_limits<short>::min() || number > std::numeric_limits<short>::max())) fail("case 值超出 short 范围");
        if (selector == TypeKind::Int && (number < std::numeric_limits<int>::min() || number > std::numeric_limits<int>::max())) fail("case 值超出 int 范围");
        if (selector == TypeKind::UShort && ((!isUnsigned(value.type) && number < 0)
          || static_cast<unsigned long long>(number) > 65535ULL)) fail("case 值超出 ushort 范围");
        if (selector == TypeKind::UInt && ((!isUnsigned(value.type) && number < 0)
          || static_cast<unsigned long long>(number) > 4294967295ULL)) fail("case 值超出 uint 范围");
        if (selector == TypeKind::ULong && !isUnsigned(value.type) && number < 0) fail("case 值超出 ulong 范围");
        if (!seen.insert(number).second) fail("case 值重复");
        arm.expr = makeIntConstant(number, selector);
        arm.type = selector;
        switchDepth_ += 1;
        for (Stmt& inner : arm.body) checkStmt(inner);
        switchDepth_ -= 1;
      }
      pop();
      return;
    }

  /* ===== M-C：out 形参只写检查 =====
     ctx：0 = 取值位（读）、1 = 赋值目标链（写）、2 = out/ref 实参位（位置转发）。
     out 形参名只许出现在写位/位置位的链根（`x = v`、`x.字段 = v`、`&x`、转发）；
     取值位（读出、按值传参、运算）拒绝。ref 形参不进 outSlots_，读写都不拦。 */

  void Checker::checkOutUse(const Function& function) {
    outSlots_.clear();
    for (const Param& param : function.params) {
      if (param.mode == ParamMode::Out) outSlots_.insert(param.slot);
    }
    if (outSlots_.empty()) return;
    for (const Stmt& stmt : function.body) outUseStmt(stmt);
  }

  void Checker::outUseStmt(const Stmt& stmt) {
    if (stmt.kind == Stmt::Kind::ForIn && outSlots_.count(stmt.slot) != 0) {
      fail("for-in 的循环变量不能是 out 形参");
    }
    outUseExpr(stmt.expr, 0);
    for (const Stmt& inner : stmt.body) outUseStmt(inner);
    for (const Stmt& inner : stmt.other) outUseStmt(inner);
  }

  void Checker::outUseExpr(const Expr& expr, int ctx) {
    if (expr.kind == Expr::Kind::Name) {
      if (ctx == 0 && outSlots_.count(static_cast<int>(expr.integer)) != 0) fail("out 形参只能写，不能读");
      return;
    }
    if (expr.kind == Expr::Kind::Assign) {
      /* `x = v` 的目标是写位；复合赋值（+= 等）读旧值，对 out 按读拒绝。 */
      outUseExpr(expr.kids[0], expr.op == Tok::Assign ? 1 : 0);
      outUseExpr(expr.kids[1], 0);
      return;
    }
    if (expr.kind == Expr::Kind::Update) {
      outUseExpr(expr.kids[0], 0);
      return;
    }
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::BitAnd) {
      /* `&x` 给出出参指向的位置（传给 T* 形参的互调通道），不是取值。 */
      outUseExpr(expr.kids[0], 2);
      return;
    }
    if (expr.kind == Expr::Kind::Member) {
      /* 字段链（prefix = 值基址）经地址走：写位/位置位向链根传递；
         指针基址（prefix = 假）是取指针内容，按读。 */
      outUseExpr(expr.kids[0], ctx != 0 && expr.prefix ? ctx : 0);
      return;
    }
    if (expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket) {
      /* 下标链取的是元素内容（span 两字/集合引用都先读形参内容），按读。 */
      outUseExpr(expr.kids[0], 0);
      outUseExpr(expr.kids[1], 0);
      return;
    }
    if ((expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::VirtualCall) && expr.integer >= 0) {
      /* 实参位按目标形参分流：out/ref 形参收位置（转发），其余收值。 */
      const Function& target = (*functions_)[static_cast<std::size_t>(expr.integer)];
      for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
        const ParamMode mode = index < target.params.size() ? target.params[index].mode : ParamMode::None;
        outUseExpr(expr.kids[index], mode == ParamMode::None ? 0 : 2);
      }
      return;
    }
    if (expr.kind == Expr::Kind::Dispatch && expr.integer >= 0) {
      outUseExpr(expr.kids[0], 0);
      const InterfaceDecl* iface = findInterface(expr.text);
      for (std::size_t index = 1; index < expr.kids.size(); index += 1) {
        ParamMode mode = ParamMode::None;
        if (iface != nullptr && expr.integer < static_cast<int>(iface->methods.size())) {
          const Function& method = iface->methods[static_cast<std::size_t>(expr.integer)];
          if (index - 1 < method.params.size()) mode = method.params[index - 1].mode;
        }
        outUseExpr(expr.kids[index], mode == ParamMode::None ? 0 : 2);
      }
      return;
    }
    if (expr.kind == Expr::Kind::New && expr.integer >= 0) {
      /* 构造实参对 params[1..]（params[0] 是 this）。 */
      const Function& target = (*functions_)[static_cast<std::size_t>(expr.integer)];
      for (std::size_t index = 0; index < expr.kids.size(); index += 1) {
        const ParamMode mode = index + 1 < target.params.size() ? target.params[index + 1].mode : ParamMode::None;
        outUseExpr(expr.kids[index], mode == ParamMode::None ? 0 : 2);
      }
      return;
    }
    for (const Expr& kid : expr.kids) outUseExpr(kid, 0);
  }

}  // namespace sema
}  // namespace obr
