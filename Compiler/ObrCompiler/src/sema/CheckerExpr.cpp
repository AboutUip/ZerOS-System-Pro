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
  /* 方向 1：一层 T* 的指针算术/下标 MVP。只支持指向标量、结构体、union 或指针的
     普通指针（枚举取其底层整数宽度）；类/接口引用、string/集合指针、函数指针等拒绝。 */
  bool pointerArithEligible(const Expr& expr) {
    if (expr.type != TypeKind::Ptr) return false;
    if (effectivePtrDepth(expr.type, expr.ptrDepth) > 1) return true;
    switch (expr.pointee) {
      case TypeKind::Byte:
      case TypeKind::Short:
      case TypeKind::Int:
      case TypeKind::Long:
      case TypeKind::UShort:
      case TypeKind::UInt:
      case TypeKind::ULong:
      case TypeKind::Float:
      case TypeKind::Double:
      case TypeKind::Float32:
      case TypeKind::LongDouble:
      case TypeKind::Boolean:
      case TypeKind::Char:
      case TypeKind::Ptr:
      case TypeKind::Struct:
      case TypeKind::Union:
      case TypeKind::Fixed:
        return true;
      default:
        return false;
    }
  }

  bool pointerOffsetType(TypeKind type) {
    return integral(type) || type == TypeKind::Char;
  }

  bool samePointerArithType(const Expr& left, const Expr& right) {
    return left.type == TypeKind::Ptr && right.type == TypeKind::Ptr
      && left.pointee == right.pointee && left.typeName == right.typeName
      && left.volatilePointee == right.volatilePointee
      && effectivePtrDepth(left.type, left.ptrDepth) == effectivePtrDepth(right.type, right.ptrDepth);
  }

  void copyPointerResult(Expr& out, const Expr& pointer) {
    out.type = TypeKind::Ptr;
    out.pointee = pointer.pointee;
    out.typeName = pointer.typeName;
    out.ptrDepth = pointer.ptrDepth;
    out.volatilePointee = pointer.volatilePointee;
    out.constPointee = pointer.constPointee;
    out.alt = pointer.alt;
    out.altName = pointer.altName;
    out.readonly = false;
  }

  void copyPointerDerefResult(Expr& out, const Expr& pointer) {
    const int depth = effectivePtrDepth(pointer.type, pointer.ptrDepth);
    if (depth > 1) {
      out.type = TypeKind::Ptr;
      out.pointee = pointer.pointee;
      out.typeName = pointer.typeName;
      out.ptrDepth = depth - 1;
      out.volatilePointee = pointer.volatilePointee;
      out.constPointee = pointer.constPointee;
      out.alt = TypeKind::None;
      out.altName.clear();
      out.readonly = false;
      return;
    }
    out.type = pointer.pointee;
    out.typeName = pointer.typeName;
    out.pointee = (pointer.pointee == TypeKind::Struct || pointer.pointee == TypeKind::Union)
      ? TypeKind::None : pointer.pointee;
    out.ptrDepth = 0;
    out.volatilePointee = false;
    out.constPointee = false;
    out.alt = TypeKind::None;
    out.altName.clear();
    out.readonly = pointer.constPointee;
  }

  [[noreturn]] void rejectLegacyPointerArith() {
    fail("指针算术/下标只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
  }

  [[noreturn]] void rejectUnsupportedPointerArith() {
    fail("只有一层 T*（指向标量、结构体、union 或指针）支持指针算术；类/接口/string/集合/函数指针不支持");
  }
  }  // namespace

  bool Checker::fallibleExpr(const Expr& expr) const {
    if (expr.kind == Expr::Kind::Call || expr.kind == Expr::Kind::VirtualCall) {
      /* M-B：span 的 sub 子切片（-11）越界走 Plan 2 失败值；下标（Binary [）同。
         M-F：间接调用（-30）在调用点判空，空指针产生失败值（code 4）——总是可失败。 */
      if (expr.integer == -30) return true;
      if (expr.integer <= -1000) {
        const auto found = pendingValueHelperFails_.find(static_cast<int>(expr.integer));
        return found != pendingValueHelperFails_.end() && found->second;
      }
      if (expr.integer < 0) return expr.integer == -21 || expr.integer == -26 || expr.integer == -11 || expr.integer == -12;
      return (*functions_)[static_cast<std::size_t>(expr.integer)].fails;
    }
    if (expr.kind == Expr::Kind::New && expr.integer >= 0) {
      return (*functions_)[static_cast<std::size_t>(expr.integer)].fails;
    }
    if (expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket) {
      return collection(expr.kids[0].type) || expr.kids[0].type == TypeKind::Span
        || expr.kids[0].type == TypeKind::FixedArray || expr.kids[0].type == TypeKind::Vector
        || expr.kids[0].type == TypeKind::String;
    }
    return false;
  }

  void Checker::checkExpr(Expr& expr) {
    checkExprInner(expr);
    if (expr.propagates) {
      if (!fallibleExpr(expr)) fail("? 前面必须是可失败的调用");
      if (tryDepth_ == 0 && !(*functions_)[static_cast<std::size_t>(self_)].fails) {
        fail("失败没有归宿：把函数标成 @Fails 或用 try 接住");
      }
    }
  }

  void Checker::checkExprInner(Expr& expr) {
    /* M-A：布局内建在普通表达式里同样折成 LitInt（与常量上下文同一结果、零运行时）。 */
    if (layoutBuiltinCall(expr)) {
      expr = foldLayoutBuiltin(expr);
      return;
    }
    if (expr.kind == Expr::Kind::AggregateInit) {
      checkExprAggregateInit(expr);
      return;
    }
    if (expr.kind == Expr::Kind::StructLiteral) fail("结构体/类字面量只能用于 const");
    if (expr.kind == Expr::Kind::StructConst || expr.kind == Expr::Kind::ClassConst) return;
    /* M-F：`&函数名` 的类型在 checkExprUnary 里已经定好（FnAddr）。 */
    if (expr.kind == Expr::Kind::FnAddr) return;
    if (expr.kind == Expr::Kind::Lambda) {
      checkExprLambda(expr);
      return;
    }
    if (expr.kind == Expr::Kind::LitFloat
      && (expr.type == TypeKind::Float32 || expr.type == TypeKind::LongDouble) && !zcp3_) {
      fail(std::string(nameOf(expr.type)) + " 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
    }
    if (expr.kind == Expr::Kind::LitInt || expr.kind == Expr::Kind::LitFloat || expr.kind == Expr::Kind::LitBool || expr.kind == Expr::Kind::LitChar || expr.kind == Expr::Kind::LitString || expr.kind == Expr::Kind::LitNull || expr.kind == Expr::Kind::LitUndefined) return;
    if (expr.kind == Expr::Kind::Name) {
      checkExprName(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Await) {
      const Function& self = (*functions_)[static_cast<std::size_t>(self_)];
      if (!self.asyncFun) fail("await 只能写在 async 函数里");
      if (expr.kids.size() != 1 || expr.kids[0].kind != Expr::Kind::Call) fail("await 后面必须是调用");
      checkExpr(expr.kids[0]);
      expr.type = expr.kids[0].type;
      expr.typeName = expr.kids[0].typeName;
      expr.pointee = expr.kids[0].pointee;
      expr.ptrDepth = expr.kids[0].ptrDepth;
      expr.volatilePointee = expr.kids[0].volatilePointee;
      expr.constPointee = expr.kids[0].constPointee;
      expr.readonly = false;
      return;
    }
    if (expr.kind == Expr::Kind::New) {
      checkExprNew(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Member) {
      checkExprMember(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Call) {
      checkExprCall(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Cast) {
      checkExprCast(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Unary) {
      checkExprUnary(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Update) {
      checkExpr(expr.kids[0]);
      const Expr& target = expr.kids[0];
      if (readonlyLValue(target)) fail("只读指针指向的值不能修改");
      if (mapSubscript(target)) fail("map 下标不能用于 ++ 和 --");
      if (target.kind == Expr::Kind::Member && !target.kids.empty() && target.kids[0].type == TypeKind::Span) {
        fail("span 的 .data 和 .count 只读");
      }
      if (target.kind == Expr::Kind::Binary && target.op == Tok::LBracket && !target.kids.empty()
        && target.kids[0].type != TypeKind::Array && target.kids[0].type != TypeKind::List
        && target.kids[0].type != TypeKind::Span && target.kids[0].type != TypeKind::FixedArray
        && target.kids[0].type != TypeKind::Vector
        && target.kids[0].type != TypeKind::Ptr) {
        fail("++ 和 -- 只能用于数值左值");
      }
      if (!assignableLValue(target)) fail("++ 和 -- 只能用于数值左值");
      if (target.type == TypeKind::Vector || target.type == TypeKind::Fixed) {
        if (target.type == TypeKind::Vector) fail("向量不支持 ++ 和 --");
        expr.type = TypeKind::Fixed;
        expr.typeName = target.typeName;
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 0;
        expr.volatilePointee = false;
        expr.constPointee = false;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }
      if (target.type == TypeKind::Struct) {
        std::string ce;
        if (isComplexDesc(target.typeName, ce)) fail("complex 不支持 ++ 和 --");
      }
      if (target.type == TypeKind::Ptr) {
        if (!pointerArithEligible(target)) rejectUnsupportedPointerArith();
        if (!zcp3_) rejectLegacyPointerArith();
        expr.type = target.type;
        expr.typeName = target.typeName;
        expr.pointee = target.pointee;
        expr.ptrDepth = target.ptrDepth;
        expr.alt = target.alt;
        expr.altName = target.altName;
        expr.volatilePointee = target.volatilePointee;
        expr.constPointee = target.constPointee;
        return;
      }
      if (!numeric(target.type)) fail("++ 和 -- 只能用于数值");
      if (findEnum(target.typeName) != nullptr) fail("整数不能隐式赋给枚举，要写枚举名或显式转换");
      expr.type = target.type;
      return;
    }
    if (expr.kind == Expr::Kind::Assign) {
      checkExprAssign(expr);
      return;
    }
    if (expr.kind == Expr::Kind::Ternary) {
      checkExpr(expr.kids[0]);
      checkExpr(expr.kids[1]);
      checkExpr(expr.kids[2]);
      if (expr.kids[0].type == TypeKind::Void || expr.kids[1].type == TypeKind::Void || expr.kids[2].type == TypeKind::Void) fail("三元表达式不能是 void");
      if (expr.kids[0].type == TypeKind::Vector) fail("条件不能是向量值");
      if (expr.kids[0].type == TypeKind::Struct) {
        std::string ce;
        if (isComplexDesc(expr.kids[0].typeName, ce)) fail("条件不能是 complex 值");
      }
      if (expr.kids[1].type == TypeKind::Struct || expr.kids[2].type == TypeKind::Struct) fail("三元表达式不能选结构体值");
      /* M-G：union 是裸重解释的多字值，三元同结构体不选。 */
      if (expr.kids[1].type == TypeKind::Union || expr.kids[2].type == TypeKind::Union) fail("三元表达式不能选 union 值");
      /* M-B：span 是两字值，三元同结构体不选。 */
      if (expr.kids[1].type == TypeKind::Span || expr.kids[2].type == TypeKind::Span) fail("三元表达式不能选 span 值");
      if (expr.kids[1].type == TypeKind::FixedArray || expr.kids[2].type == TypeKind::FixedArray) fail("三元表达式不能选定长数组值");
      if (expr.kids[1].type == TypeKind::Vector || expr.kids[2].type == TypeKind::Vector) fail("三元表达式不能选向量值");
      if (expr.kids[1].type == TypeKind::Closure || expr.kids[2].type == TypeKind::Closure) fail("三元表达式不能选闭包值");
      if (expr.kids[1].type != expr.kids[2].type) fail("三元表达式的两个分支类型必须相同");
      expr.type = expr.kids[1].type;
      /* 两个分支都带着同一个类型名时，结果仍是这个类型。枚举因此还是枚举，不会变成裸整数。 */
      if ((!expr.kids[1].typeName.empty() && expr.kids[1].typeName == expr.kids[2].typeName)
        || (expr.kids[1].type == TypeKind::Ptr && expr.kids[2].type == TypeKind::Ptr)) {
        expr.typeName = expr.kids[1].typeName;
        expr.pointee = expr.kids[1].pointee;
        expr.ptrDepth = expr.kids[1].ptrDepth;
        expr.alt = expr.kids[1].alt;
        expr.altName = expr.kids[1].altName;
        expr.volatilePointee = expr.kids[1].volatilePointee;
        expr.constPointee = expr.kids[1].constPointee;
      }
      expr.readonly = false;
      return;
    }
    checkExprBinary(expr);
}

void Checker::checkExprFailOf(Expr& expr) {
        if (version_ < 2) fail("fail.of 需要 #VERSION 2");
        if (expr.kids.size() < 2 || expr.kids.size() > 3) fail("fail.of 要 1 或 2 个参数");
        Expr status = std::move(expr.kids[1]);
        checkExpr(status);
        if (!integral(status.type) && status.type != TypeKind::Char && status.type != TypeKind::Boolean) {
          fail("fail.of 的状态必须是整数");
        }
        Expr note;
        const bool hasNote = expr.kids.size() == 3;
        if (hasNote) {
          note = std::move(expr.kids[2]);
          checkExpr(note);
          if (note.type != TypeKind::String) fail("fail.of 的备注必须是 string");
        }
        expr.kids.clear();
        expr.kids.push_back(std::move(status));
        if (hasNote) expr.kids.push_back(std::move(note));
        expr.integer = -7;
        expr.type = TypeKind::Ptr;
        expr.pointee = TypeKind::None;
        expr.typeName = "fail";
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }

void Checker::checkExprCollectionCall(Expr& expr) {
        const Expr& object = expr.kids[0];
        const std::string& method = expr.text;
        auto element = [&](Expr& target) { fillDesc(target, object.type == TypeKind::Map ? object.altName : object.typeName); };
        auto collectionFits = [&](const Expr& actual, const Expr& want) {
          return fits(actual, want.type, want.typeName, want.alt, want.altName,
            ParamMode::None, want.pointee, want.volatilePointee, want.constPointee, want.ptrDepth);
        };
        if (object.type == TypeKind::List && method == "push" && expr.kids.size() == 2) {
          Expr want;
          element(want);
          if (!collectionFits(expr.kids[1], want)) {
            rejectForeignEnum(want.typeName, want.type, expr.kids[1].typeName, expr.kids[1].type);
            fail("push 的元素类型不一致");
          }
          expr.integer = -20;
          expr.type = TypeKind::Void;
          return;
        }
        if (object.type == TypeKind::List && method == "pop" && expr.kids.size() == 1) {
          expr.integer = -21;
          element(expr);
          return;
        }
        const bool keyed = object.type == TypeKind::Set || object.type == TypeKind::Map;
        /* 集合的键按装箱引用散列（身份比较），结构体做键会失去值语义——拒绝。 */
        if (keyed && object.pointee == TypeKind::Struct) fail("集合的键不能是结构体");
        /* M-G：union 同结构体——键按装箱引用散列会失去裸重解释的值语义。 */
        if (keyed && object.pointee == TypeKind::Union) fail("集合的键不能是 union");
        if (keyed && object.pointee == TypeKind::LongDouble) fail("集合的键不能是 long double");
        if (keyed && object.pointee == TypeKind::FixedArray) fail("集合的键不能是定长数组");
        if (keyed && object.pointee == TypeKind::Vector) fail("集合的键不能是向量");
        if (keyed && method == "has" && expr.kids.size() == 2) {
          Expr want;
          fillDesc(want, object.typeName);
          if (!collectionFits(expr.kids[1], want)) {
            rejectForeignEnum(want.typeName, want.type, expr.kids[1].typeName, expr.kids[1].type);
            fail("has 的键类型不一致");
          }
          expr.integer = -22;
          expr.type = TypeKind::Boolean;
          return;
        }
        if (object.type == TypeKind::Set && method == "add" && expr.kids.size() == 2) {
          Expr want;
          fillDesc(want, object.typeName);
          if (!collectionFits(expr.kids[1], want)) {
            rejectForeignEnum(want.typeName, want.type, expr.kids[1].typeName, expr.kids[1].type);
            fail("add 的元素类型不一致");
          }
          expr.integer = -23;
          expr.type = TypeKind::Void;
          return;
        }
        if (object.type == TypeKind::Map && method == "put" && expr.kids.size() == 3) {
          Expr key;
          Expr value;
          fillDesc(key, object.typeName);
          fillDesc(value, object.altName);
          if (!collectionFits(expr.kids[1], key) || !collectionFits(expr.kids[2], value)) {
            rejectForeignEnum(key.typeName, key.type, expr.kids[1].typeName, expr.kids[1].type);
            rejectForeignEnum(value.typeName, value.type, expr.kids[2].typeName, expr.kids[2].type);
            fail("put 的键或值类型不一致");
          }
          expr.integer = -24;
          expr.type = TypeKind::Void;
          return;
        }
        if (keyed && method == "remove" && expr.kids.size() == 2) {
          Expr want;
          fillDesc(want, object.typeName);
          if (!collectionFits(expr.kids[1], want)) {
            rejectForeignEnum(want.typeName, want.type, expr.kids[1].typeName, expr.kids[1].type);
            fail("remove 的键类型不一致");
          }
          expr.integer = -25;
          expr.type = TypeKind::Void;
          return;
        }
        if (object.type == TypeKind::Map && method == "get" && expr.kids.size() == 2) {
          Expr key;
          fillDesc(key, object.typeName);
          if (!collectionFits(expr.kids[1], key)) {
            rejectForeignEnum(key.typeName, key.type, expr.kids[1].typeName, expr.kids[1].type);
            fail("get 的键类型不一致");
          }
          expr.integer = -26;
          element(expr);
          return;
        }
        fail("没有这种集合操作 " + method);
      }

  /* M-B：span[T](地址, 个数) 构造。地址来源须是指针或整数位址（沿 (long*)4096 强转口径），
     个数是整数。两字值（元素位地址 + 元素个数）零分配；元素类型在 validateSpan 定死。 */
  void Checker::checkExprSpanCtor(Expr& expr) {
    for (Expr& argument : expr.kids) checkExpr(argument);
    validateSpan(expr.pointee, expr.typeName);
    if (expr.kids.size() != 2) fail("span 构造要写成 span[T](地址, 个数)");
    const Expr& at = expr.kids[0];
    const Expr& count = expr.kids[1];
    if (at.type != TypeKind::Ptr && !integral(at.type) && at.type != TypeKind::Char) {
      fail("span 构造的地址必须是整数位址或指针");
    }
    if (!integral(count.type) && count.type != TypeKind::Char) fail("span 构造的个数必须是整数");
    expr.type = TypeKind::Span;
  }

  /* 字符串只有 .sub(起始, 个数)（-12）。越界和下标同一条路：版本 2 接住时是失败值 code 1，没接住停机。 */
  void Checker::checkExprStringCall(Expr& expr) {
    if (expr.text != "sub" || expr.kids.size() != 3) fail("string 只有 sub");
    for (std::size_t index = 1; index < expr.kids.size(); index += 1) {
      const Expr& argument = expr.kids[index];
      if (!integral(argument.type) && argument.type != TypeKind::Char) fail("string sub 的参数必须是整数");
    }
    expr.integer = -12;
    expr.type = TypeKind::String;
    expr.pointee = TypeKind::None;
    expr.typeName.clear();
    expr.alt = TypeKind::None;
    expr.altName.clear();
    expr.text = "sub";
  }

  /* M-B：span 成员调用只有 s.sub(起, 个数) 子切片（-11）。起/个数非负且起+个数 ≤ .count，
     否则越界 = Plan 2 失败值（code 1），不 halt、不另设停机。 */
  void Checker::checkExprSpanCall(Expr& expr) {
    const Expr& object = expr.kids[0];
    if (expr.text != "sub" || expr.kids.size() != 3) fail("span 只有 .data、.count 和 sub");
    for (std::size_t index = 1; index < expr.kids.size(); index += 1) {
      const Expr& argument = expr.kids[index];
      if (!integral(argument.type) && argument.type != TypeKind::Char) fail("span sub 的参数必须是整数");
    }
    expr.integer = -11;
    expr.type = TypeKind::Span;
    expr.pointee = object.pointee;
    expr.typeName = object.typeName;
    expr.alt = TypeKind::None;
    expr.altName.clear();
    expr.text = "sub";
  }

void Checker::checkExprInterfaceCall(Expr& expr) {
        const InterfaceDecl* iface = findInterface(expr.kids[0].typeName);
        if (iface == nullptr) fail("没有接口 " + expr.kids[0].typeName);
        int methodIndex = -1;
        int widenedIndex = -1;
        int widenedCount = 0;
        for (std::size_t index = 0; index < iface->methods.size(); index += 1) {
          const Function& method = iface->methods[index];
          if (shortFunctionName(method.name) != expr.text) continue;
          if (method.params.size() + 1 != expr.kids.size()) continue;
          bool same = true;
          bool fit = true;
          for (std::size_t param = 0; param < method.params.size(); param += 1) {
            const Param& want = method.params[param];
            if (!identicalArg(expr.kids[param + 1], want)) same = false;
            if (!fits(expr.kids[param + 1], want.type, want.typeName, want.alt, want.altName, want.mode, want.pointee, want.volatilePointee, want.constPointee, want.ptrDepth)) fit = false;
          }
          if (same) {
            if (methodIndex >= 0) fail("接口方法有多个匹配 " + expr.text);
            methodIndex = static_cast<int>(index);
          } else if (fit) {
            widenedIndex = static_cast<int>(index);
            widenedCount += 1;
          }
        }
        if (methodIndex < 0 && widenedCount == 1) methodIndex = widenedIndex;
        if (methodIndex < 0) {
          /* M-C：先给 out/ref 实参形状的专门诊断（接口方法按自身形参扫）。 */
          for (const Function& candidate : iface->methods) {
            if (shortFunctionName(candidate.name) != expr.text || candidate.params.size() + 1 != expr.kids.size()) continue;
            for (std::size_t param = 0; param < candidate.params.size(); param += 1) {
              if (candidate.params[param].mode != ParamMode::None && mapSubscript(expr.kids[param + 1])) {
                fail("map 下标不能当 out/ref 实参");
              }
              if (candidate.params[param].mode != ParamMode::None && !assignableLValue(expr.kids[param + 1])) {
                fail("out/ref 形参的实参必须是可赋值左值");
              }
              if (candidate.params[param].mode != ParamMode::None && readonlyLValue(expr.kids[param + 1])) {
                fail("只读指针指向的值不能作为 out/ref 实参");
              }
              rejectForeignEnum(candidate.params[param].typeName, candidate.params[param].type,
                expr.kids[param + 1].typeName, expr.kids[param + 1].type);
            }
          }
          fail(widenedCount > 1 ? "接口方法有多个匹配 " + expr.text : "接口 " + iface->name + " 没有匹配的方法 " + expr.text);
        }
        const Function& method = iface->methods[static_cast<std::size_t>(methodIndex)];
        expr.kind = Expr::Kind::Dispatch;
        expr.text = iface->name;
        expr.integer = methodIndex;
        expr.type = method.ret;
        expr.typeName = method.retName;
        expr.pointee = method.retPointee;
        expr.ptrDepth = method.retPtrDepth;
        expr.volatilePointee = method.retVolatilePointee;
        expr.constPointee = method.retConstPointee;
        expr.readonly = false;
        expr.alt = method.retAlt;
        expr.altName = method.retAltName;
        return;
      }

void Checker::checkExprCall(Expr& expr) {
      /* fail.of(status) / fail.of(status, note)：内置失败值构造（M3）。
         同名局部变量可以遮蔽它（存量程序里有叫 fail 的变量）。 */
      if (expr.integer == -4 && expr.text == "of" && !expr.kids.empty()
        && expr.kids[0].kind == Expr::Kind::Name && expr.kids[0].text == "fail" && find("fail") == nullptr) {
        checkExprFailOf(expr);
        return;
      }
      /* M-B：span[T](地址, 个数) 切片构造（Call + 负标记 -10）。 */
      if (expr.integer == -10) {
        checkExprSpanCtor(expr);
        return;
      }
      /* M-F：解析器直接收成的间接调用（`table[i](...)` / `(*p)(...)`）：kids[0] 是被调值。 */
      if (expr.integer == -30) {
        checkExprFnCall(expr, false);
        return;
      }
      /* 批次 3B：fixed[F]/vector[T,N]/complex[T] 的类型构造调用。 */
      if (expr.integer == 0 && !expr.text.empty() && tryBuiltinTypeConstructor(expr)) return;
      /* 成员调用 -4 的成员名在下面会被改写成 Class::name，先留一份给 fn 字段回退。 */
      const std::string memberName = expr.text;
      const std::string plainName = expr.text;
      const std::size_t plainArgs = expr.kids.size();
      for (Expr& argument : expr.kids) checkExpr(argument);
      if (expr.integer == -4 && !expr.kids.empty() && collection(expr.kids[0].type)) {
        checkExprCollectionCall(expr);
        return;
      }
      /* M-B：span 的成员调用只有 s.sub(起, 个数)（-11，越界走失败值）。 */
      if (expr.integer == -4 && !expr.kids.empty() && expr.kids[0].type == TypeKind::Span) {
        checkExprSpanCall(expr);
        return;
      }
      /* 字符串只有 .sub(起始, 个数)（-12）。越界和下标同一条路。 */
      if (expr.integer == -4 && !expr.kids.empty() && expr.kids[0].type == TypeKind::String) {
        checkExprStringCall(expr);
        return;
      }
      if (expr.integer == -4 && !expr.kids.empty() && expr.kids[0].type == TypeKind::Interface) {
        checkExprInterfaceCall(expr);
        return;
      }
      if (expr.integer == -4 && !expr.kids.empty() && expr.kids[0].type == TypeKind::Fixed) {
        if (expr.text != "raw") fail("fixed 只有 raw() 方法（取 64 位原始值）");
        if (expr.kids.size() != 1) fail("fixed::raw 不接受参数");
        Expr out;
        out.kind = Expr::Kind::Call;
        out.integer = -40;
        out.text = "raw";
        out.type = TypeKind::Long;
        out.pointee = TypeKind::None;
        out.ptrDepth = 0;
        out.typeName.clear();
        out.alt = TypeKind::None;
        out.altName.clear();
        out.propagates = expr.propagates;
        out.kids.push_back(std::move(expr.kids[0]));
        expr = std::move(out);
        return;
      }
      if (expr.integer == -4 && !expr.kids.empty() && expr.kids[0].type == TypeKind::Vector) {
        fail("向量没有成员方法 " + expr.text + "（用 v[i] 和 length(v)）");
      }
      if (expr.integer == -4 && !expr.kids.empty() && expr.kids[0].type == TypeKind::Struct) {
        std::string complexElem;
        if (isComplexDesc(expr.kids[0].typeName, complexElem)) {
          checkExprComplexMethod(expr);
          return;
        }
        std::string valueBase;
        std::vector<std::string> valueArgs;
        if (syntheticValueDesc(expr.kids[0].typeName, valueBase, valueArgs)
          && (valueBase == "Option" || valueBase == "Result")) {
          checkExprValueMethod(expr);
          return;
        }
      }
      if (expr.integer == -4) {
        if (expr.kids.empty() || expr.kids[0].typeName.empty()) fail("成员调用的对象没有类");
        expr.text = expr.kids[0].typeName + "::" + expr.text;
      }
      const Function& self = (*functions_)[static_cast<std::size_t>(self_)];
      int widenedCount = 0;
      std::vector<std::string> candidateNames;
      if (expr.integer == 0 && expr.text.find("::") == std::string::npos) {
        candidateNames = lookupNameCandidates(NameCategory::Function, expr.text);
        if (candidateNames.empty() || expr.text.find('<') != std::string::npos) {
          candidateNames.assign(1, expr.text);
        }
      } else {
        candidateNames.assign(1, expr.text);
      }
      std::vector<std::string> ambiguousCandidates;
      int chosen = pickOverloadNames(self, candidateNames, plainName, expr.kids, widenedCount, ambiguousCandidates);
      if (chosen < 0 && !self.owner.empty() && expr.text.find("::") == std::string::npos && expr.integer != -4) {
        Expr object;
        object.kind = Expr::Kind::Name;
        object.text = "this";
        checkExpr(object);
        expr.kids.insert(expr.kids.begin(), std::move(object));
        expr.text = self.owner + "::" + expr.text;
        candidateNames.assign(1, expr.text);
        chosen = pickOverloadNames(self, candidateNames, plainName, expr.kids, widenedCount, ambiguousCandidates);
      }
      if (chosen < 0) {
        const std::size_t scope = expr.text.rfind("::");
        if (scope != std::string::npos) {
          std::string cursor = expr.text.substr(0, scope);
          const std::string shortName = expr.text.substr(scope + 2);
          const ClassDecl* start = findClass(cursor);
          cursor = start == nullptr ? std::string() : start->base;
          while (chosen < 0 && !cursor.empty()) {
            expr.text = cursor + "::" + shortName;
            candidateNames.assign(1, expr.text);
            chosen = pickOverloadNames(self, candidateNames, expr.text, expr.kids, widenedCount, ambiguousCandidates);
            if (chosen < 0 && shortName != cursor) {
              /* 构造链：基类构造按 Class::Class 命名（泛型实例的构造是 Base<int>::Base<int>）。 */
              expr.text = cursor + "::" + shortFunctionName(cursor);
              candidateNames.assign(1, expr.text);
              chosen = pickOverloadNames(self, candidateNames, expr.text, expr.kids, widenedCount, ambiguousCandidates);
            }
            const ClassDecl* next = findClass(cursor);
            cursor = next == nullptr ? std::string() : next->base;
          }
        }
      }
      if (chosen < 0 && expr.text == "length" && expr.kids.size() == 1
        && (expr.kids[0].type == TypeKind::String || collection(expr.kids[0].type)
          || expr.kids[0].type == TypeKind::FixedArray || expr.kids[0].type == TypeKind::Vector
          || (expr.kids[0].type == TypeKind::Struct && isSyntheticTypeDesc(expr.kids[0].typeName)))) {
        if (expr.kids[0].type == TypeKind::Vector) {
          std::string elemDesc;
          long long count = 0;
          if (!splitVectorTypeText(expr.kids[0].typeName, elemDesc, count)) fail("向量类型不完整");
          const bool propagates = expr.propagates;
          expr = makeIntConstant(count, TypeKind::Int);
          expr.propagates = propagates;
          return;
        }
        if (expr.kids[0].type == TypeKind::Struct) {
          std::string valueBase;
          std::vector<std::string> valueArgs;
          if (!syntheticValueDesc(expr.kids[0].typeName, valueBase, valueArgs) || valueBase != "tuple") {
            fail("length 只接受元组，Option/Result 请用 isSome/isOk 等方法");
          }
          const bool propagates = expr.propagates;
          expr = makeIntConstant(static_cast<long long>(valueArgs.size()), TypeKind::Int);
          expr.propagates = propagates;
          return;
        }
        expr.integer = -2;
        expr.type = TypeKind::Int;
        return;
      }
      /* M-F：没有同名函数时，名字/成员可能是 fn 值——`fptr(...)`、`obj.cb(...)` 收成间接调用。
         方法回退可能往 kids 头插了 this 并改写过名字，先还原再按值解析。 */
      if (chosen < 0) {
        const std::string triedName = expr.text;
        expr.text = plainName;
        while (expr.kids.size() > plainArgs) expr.kids.erase(expr.kids.begin());
        if (tryFnValueCall(expr, memberName)) return;
        if (expr.integer == 0 && tryBuiltinValueConstructor(expr)) return;
        /* M-C：先给 out/ref 实参形状的专门诊断（bad-out-literal 口径）。
           M-D：再给 volatile 指针隐式互转的专门诊断。
           M-F：再给 fn 失败性收窄的专门诊断。
           枚举形参不接受裸整数，在「没有函数」之前说明。 */
        rejectOutArgShapes(expr.text, expr.kids);
        rejectVolatileArgShapes(expr.text, expr.kids);
        rejectConstArgShapes(expr.text, expr.kids);
        rejectFnArgShapes(expr.text, expr.kids);
        rejectEnumArgs(triedName, expr.kids, 0);
        if (triedName != plainName) rejectEnumArgs(plainName, expr.kids, 0);
        fail(widenedCount > 1 ? "调用 " + expr.text + " 有多个可加宽的函数" : "没有函数 " + expr.text);
      }
      const Function& target = (*functions_)[static_cast<std::size_t>(chosen)];
      /* 方向 2：显式堆分配只在 ZCP3/ZBIN 可执行映像（含驱动）提供；legacy/动态库明确拒绝。 */
      if (target.name == "memory::alloc" || target.name == "memory::free") {
        if (!zcp3_) fail("memory::alloc/free 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        if (shared_) fail("memory::alloc/free 不跨映像：动态库（-shared）不使用运行时显式堆");
      }
      /* M-E：obr::atomic::* / memory::fence 的编译期校验（64 位对齐、内存序标注参数）。 */
      if (target.name.rfind("obr::atomic::", 0) == 0 || target.name == "memory::fence") checkAtomicCall(target, expr);
      if (target.callfunNone) fail("调用被 @Callfun 禁止 " + expr.text);
      if (!target.callfun.empty()) {
        std::string file = self.origin;
        const std::size_t slash = file.find_last_of("/\\");
        if (slash != std::string::npos) file = file.substr(slash + 1);
        bool allowed = false;
        for (const std::string& item : target.callfun) {
          if (item == file) allowed = true;
        }
        if (!allowed) fail("调用链不允许 " + file + " 调用 " + expr.text);
      }
      checkMethodAccess(target);
      expr.integer = chosen;
      expr.text = target.name;
      expr.type = (*functions_)[static_cast<std::size_t>(chosen)].ret;
      expr.typeName = (*functions_)[static_cast<std::size_t>(chosen)].retName;
      expr.pointee = (*functions_)[static_cast<std::size_t>(chosen)].retPointee;
      expr.ptrDepth = (*functions_)[static_cast<std::size_t>(chosen)].retPtrDepth;
      expr.volatilePointee = (*functions_)[static_cast<std::size_t>(chosen)].retVolatilePointee;
      expr.constPointee = (*functions_)[static_cast<std::size_t>(chosen)].retConstPointee;
      expr.readonly = false;
      expr.alt = (*functions_)[static_cast<std::size_t>(chosen)].retAlt;
      expr.altName = (*functions_)[static_cast<std::size_t>(chosen)].retAltName;
      /* 覆盖链上的方法走方法表派发（@Overwrite 建立的槽）；其余保持静态直呼。
         覆盖链上的具体类型调用也派发：`Sub s = new SubSub(); s.v();` 必须进
         SubSub::v，否则 @Overwrite 的契约是假的。 */
      if (virtualSlot(target)) {
        expr.kind = Expr::Kind::VirtualCall;
        expr.text = target.name;
        expr.integer = chosen;
      }
      return;
    }

void Checker::checkExprName(Expr& expr) {
      Slot* slot = find(expr.text);
      if (slot != nullptr && slot->isConst) {
        expr = slot->constant;
        return;
      }
      if (slot == nullptr && expr.text.find("::") == std::string::npos) {
        const Function& self = (*functions_)[static_cast<std::size_t>(self_)];
        if (!self.owner.empty()) {
          const ClassDecl* decl = findClass(self.owner);
          if (decl != nullptr) {
            for (const Field& field : decl->fields) {
              if (field.name != expr.text) continue;
              checkFieldAccess(field);
              Expr object;
              object.kind = Expr::Kind::Name;
              object.text = "this";
              checkExpr(object);
              expr.kind = Expr::Kind::Member;
              expr.kids.clear();
              expr.kids.push_back(std::move(object));
              expr.integer = field.offset;
              expr.type = field.type;
              expr.pointee = field.pointee;
              expr.ptrDepth = field.ptrDepth;
              expr.volatilePointee = field.volatilePointee;
              expr.constPointee = field.constPointee;
              expr.readonly = false;
              expr.alt = field.alt;
              expr.typeName = field.typeName;
              expr.altName = field.altName;
              return;
            }
          }
        }
      }
      if (slot == nullptr) {
        std::string resolved = expr.text;
        if (expr.text.find("::") == std::string::npos) {
          const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Const, expr.text);
          if (candidates.size() > 1) {
            std::string list;
            for (const std::string& item : candidates) {
              if (!list.empty()) list += "、";
              list += item;
            }
            fail("名字 " + expr.text + " 有歧义：候选 " + list);
          }
          if (candidates.size() == 1) resolved = candidates[0];
        }
        const auto found = moduleConsts_.find(resolved);
        if (found != moduleConsts_.end()) {
          checkConstAccess(resolved);
          expr = found->second;
          return;
        }
        if (resolved.find("::") != std::string::npos) {
          Expr qualified;
          qualified.kind = Expr::Kind::Name;
          qualified.text = resolved;
          if (takeEnum(qualified)) {
            expr = std::move(qualified);
            return;
          }
        }
      }
      if (slot == nullptr && takeEnum(expr)) return;
      if (slot == nullptr) fail("没有变量 " + expr.text);
      expr.type = slot->type;
      expr.pointee = slot->pointee;
      expr.ptrDepth = slot->ptrDepth;
      expr.volatilePointee = slot->volatilePointee;
      expr.constPointee = slot->constPointee;
      expr.readonly = false;
      expr.alt = slot->alt;
      expr.typeName = slot->typeName;
      expr.altName = slot->altName;
      expr.integer = slot->index;
      return;
    }

void Checker::checkExprNew(Expr& expr) {
      if (expr.integer == -6) {
        for (Expr& argument : expr.kids) checkExpr(argument);
        expr.constPointee = false;
        expr.volatilePointee = false;
        repair(expr.type, expr.pointee, expr.ptrDepth, expr.alt, expr.typeName, expr.altName);
        if (zcp3_ && (expr.type == TypeKind::Set || expr.type == TypeKind::Map) &&
            expr.pointee == TypeKind::Union) {
          fail("集合的键不能是 union");
        }
        if (expr.type == TypeKind::FixedArray) {
          fail("定长数组是内联值类型，不能 new；直接声明 array[T, N] 变量");
        }
        if (expr.type == TypeKind::Fixed) {
          fail("定点 fixed[F] 是标量值类型，不能 new");
        }
        if (expr.type == TypeKind::Vector) {
          fail("向量是内联值类型，不能 new；直接声明 vector[T, N] 变量");
        }
        if (expr.type == TypeKind::Array) {
          if (expr.kids.size() != 1 || !integral(expr.kids[0].type)) fail("array 的 new 要一个整数长度");
        } else if (!expr.kids.empty()) {
          fail("这个集合的 new 不接受参数");
        }
        return;
      }
      if (expr.text.find("::") == std::string::npos) {
        const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Type, expr.text);
        if (candidates.size() > 1) {
          std::string list;
          for (const std::string& item : candidates) {
            if (!list.empty()) list += "、";
            list += item;
          }
          fail("类名 " + expr.text + " 有歧义：候选 " + list);
        }
        if (candidates.size() == 1) expr.text = candidates[0];
      }
      const ClassDecl* decl = findClass(expr.text);
      if (decl == nullptr) fail("没有类 " + expr.text);
      expr.type = TypeKind::Ptr;
      expr.pointee = TypeKind::None;
      expr.ptrDepth = 1;
      expr.typeName = expr.text;
      for (Expr& argument : expr.kids) checkExpr(argument);
      const std::string ctorName = expr.text + "::" + shortFunctionName(expr.text);
      int exact = -1;
      int widened = -1;
      int widenedCount = 0;
      bool any = false;
      for (std::size_t index = 0; index < functions_->size(); index += 1) {
        const Function& function = (*functions_)[static_cast<std::size_t>(index)];
        if (function.name != ctorName) continue;
        any = true;
        if (function.params.size() != expr.kids.size() + 1) continue;
        bool same = true;
        bool fit = true;
        for (std::size_t param = 0; param < expr.kids.size(); param += 1) {
          const Param& want = function.params[param + 1];
          if (!identicalArg(expr.kids[param], want)) same = false;
          if (!fits(expr.kids[param], want.type, want.typeName, want.alt, want.altName, want.mode, want.pointee, want.volatilePointee, want.constPointee, want.ptrDepth)) fit = false;
        }
        if (same) {
          if (exact >= 0) fail("调用 " + ctorName + " 有多个完全匹配");
          exact = static_cast<int>(index);
        } else if (fit) {
          widened = static_cast<int>(index);
          widenedCount += 1;
        }
      }
      const int chosen = exact >= 0 ? exact : widenedCount == 1 ? widened : -1;
      if (chosen < 0) {
        if (expr.kids.empty() && !any) {
          expr.integer = -1;
          return;
        }
        /* M-C：先给 out/ref 实参形状的专门诊断。 */
        rejectOutArgShapes(ctorName, expr.kids);
        rejectEnumArgs(ctorName, expr.kids, 1);
        fail("没有匹配的构造 " + expr.text);
      }
      const Function& target = (*functions_)[static_cast<std::size_t>(chosen)];
      const Function& self = (*functions_)[static_cast<std::size_t>(self_)];
      if (target.callfunNone) fail("调用被 @Callfun 禁止 " + ctorName);
      if (!target.callfun.empty()) {
        std::string file = self.origin;
        const std::size_t slash = file.find_last_of("/\\");
        if (slash != std::string::npos) file = file.substr(slash + 1);
        bool allowed = false;
        for (const std::string& item : target.callfun) {
          if (item == file) allowed = true;
        }
        if (!allowed) fail("调用链不允许 " + file + " 调用 " + ctorName);
      }
      checkMethodAccess(target);
      expr.integer = chosen;
      return;
    }

void Checker::checkExprMember(Expr& expr) {
      checkExpr(expr.kids[0]);
      /* 方向 A：定长数组只有下标和 length(a)，没有字段/成员。 */
      if (expr.kids[0].type == TypeKind::FixedArray) {
        fail("定长数组没有成员 " + expr.text + "（用 a[i] 和 length(a)）");
      }
      if (expr.kids[0].type == TypeKind::Vector) {
        fail("向量没有成员 " + expr.text + "（用 v[i] 和 length(v)）");
      }
      if (expr.kids[0].type == TypeKind::Fixed) {
        fail("fixed 没有成员 " + expr.text + "（用 raw() 取原始值）");
      }
      if (expr.kids[0].type == TypeKind::Struct && isSyntheticTypeDesc(expr.kids[0].typeName)) {
        std::string complexElem;
        if (isComplexDesc(expr.kids[0].typeName, complexElem)) {
          if (expr.text != "re" && expr.text != "im") {
            fail("complex 只有 re、im 分量字段和 conj()、real()、imag() 方法");
          }
        } else {
          std::string valueBase;
          std::vector<std::string> valueArgs;
          syntheticValueDesc(expr.kids[0].typeName, valueBase, valueArgs);
          if (valueBase == "tuple") {
            fail("元组不能直接访问成员 " + expr.text + "（请用 t[下标]）");
          }
          if (expr.text.empty() || expr.text[0] != '$') {
            fail(valueBase + " 内部字段不可访问 " + expr.text + "（请用 isSome/isNone/isOk/isErr/unwrapOr/unwrap 等方法）");
          }
        }
      }
      /* M-B：span 的 .data/.count 读两字（元素位地址 / 元素个数），只读不写。 */
      if (expr.kids[0].type == TypeKind::Span) {
        if (expr.text != "data" && expr.text != "count") fail("span 只有 .data、.count 和 sub");
        expr.prefix = true;
        expr.integer = expr.text == "data" ? 0 : 64;
        expr.type = TypeKind::Long;
        expr.pointee = TypeKind::None;
        expr.typeName.clear();
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }
      const bool aggregate = expr.kids[0].type == TypeKind::Struct || expr.kids[0].type == TypeKind::Union;
      const bool structPointer = expr.kids[0].type == TypeKind::Ptr
        && effectivePtrDepth(expr.kids[0].type, expr.kids[0].ptrDepth) == 1
        && (expr.kids[0].pointee == TypeKind::Struct || expr.kids[0].pointee == TypeKind::Union);
      if (expr.kids[0].type == TypeKind::Ptr
        && effectivePtrDepth(expr.kids[0].type, expr.kids[0].ptrDepth) > 1
        && (expr.kids[0].pointee == TypeKind::Struct || expr.kids[0].pointee == TypeKind::Union)) {
        fail("多层指针不能直接访问成员，要先解引用");
      }
      const bool inheritedReadonly = expr.kids[0].readonly
        || (expr.kids[0].type == TypeKind::Ptr && expr.kids[0].constPointee);
      if (aggregate || structPointer) {
        if (expr.kids[0].type == TypeKind::Union
          || (expr.kids[0].type == TypeKind::Ptr && expr.kids[0].pointee == TypeKind::Union)) {
          /* M-G：union 成员全在偏移 0，按成员自己的值宽读写（字节密度，裸重解释）。 */
          const UnionDecl* decl = findUnion(expr.kids[0].typeName);
          if (decl == nullptr) fail("没有 union " + expr.kids[0].typeName);
          expr.prefix = expr.kids[0].type == TypeKind::Union;
          for (const Field& member : decl->fields) {
            if (member.name != expr.text) continue;
            checkFieldAccess(member);
            expr.integer = member.offset;
            expr.type = member.type;
            expr.pointee = member.pointee;
            expr.ptrDepth = member.ptrDepth;
            expr.alt = member.alt;
            expr.typeName = member.typeName;
            expr.altName = member.altName;
            expr.volatilePointee = member.volatilePointee;
            expr.constPointee = member.constPointee;
            expr.readonly = inheritedReadonly;
            expr.packedAccess = true;
            expr.fieldWidth = member.width;
            return;
          }
          fail("没有成员 " + expr.text);
        }
        const StructDecl* decl = findStruct(expr.kids[0].typeName);
        if (decl == nullptr) fail("没有结构体 " + expr.kids[0].typeName);
        expr.prefix = aggregate;
        for (const Field& field : decl->fields) {
          if (field.name != expr.text) continue;
          checkFieldAccess(field);
          expr.integer = field.offset;
          expr.type = field.type;
          expr.pointee = field.pointee;
          expr.ptrDepth = field.ptrDepth;
          expr.alt = field.alt;
          expr.typeName = field.typeName;
          expr.altName = field.altName;
          expr.volatilePointee = field.volatilePointee;
          expr.constPointee = field.constPointee;
          expr.readonly = inheritedReadonly;
          /* M-G：packed 结构体的字段按字节密度读写（宽度即成员值宽）。 */
          expr.packedAccess = decl->packed;
          expr.fieldWidth = field.width;
          return;
        }
        fail("没有字段 " + expr.text);
      }
      expr.prefix = false;
      const ClassDecl* decl = findClass(expr.kids[0].typeName);
      if (decl == nullptr) fail("成员访问的对象没有类");
      for (const Field& field : decl->fields) {
        if (field.name != expr.text) continue;
        checkFieldAccess(field);
        expr.integer = field.offset;
        expr.type = field.type;
        expr.pointee = field.pointee;
        expr.ptrDepth = field.ptrDepth;
        expr.alt = field.alt;
        expr.typeName = field.typeName;
        expr.altName = field.altName;
        expr.volatilePointee = field.volatilePointee;
        expr.constPointee = field.constPointee;
        expr.readonly = expr.kids[0].readonly;
        return;
      }
      fail("没有字段 " + expr.text);
    }

void Checker::checkExprCast(Expr& expr) {
      checkExpr(expr.kids[0]);
      /* (类名*)引用 是类引用强转：与 (Pair*)addr 的结构体指针转换同族写法（(名字*) 才是转换，
         见 Parser 的注释），但来源必须是类引用。派生→基类是加宽（fits 已允许隐式方向）；
         基类→派生必须显式写出，并按对象头 class ID 做运行时检查。 */
      if (expr.type == TypeKind::Ptr && effectivePtrDepth(expr.type, expr.ptrDepth) == 1
        && expr.pointee == TypeKind::Void && findClass(expr.typeName) != nullptr) {
        const ClassDecl* dst = findClass(expr.typeName);
        if (expr.kids[0].kind == Expr::Kind::LitNull) {
          expr.type = TypeKind::Ptr;
          expr.pointee = TypeKind::None;
          expr.ptrDepth = 1;
          return;
        }
        const std::string srcName = expr.kids[0].typeName;
        const ClassDecl* src = expr.kids[0].type == TypeKind::Ptr ? findClass(srcName) : nullptr;
        if (src == nullptr) fail("类引用强转的来源必须是类引用");
        if (srcName != expr.typeName) {
          if (classDerivesFrom(srcName, expr.typeName)) {
            /* 派生→基类：加宽，不需要检查。 */
          } else if (classDerivesFrom(expr.typeName, srcName)) {
            if (src->headerWords == 0 || dst->headerWords == 0) fail("版本 1 的类没有对象头，不能检查强转");
            expr.integer = -5;
          } else {
            fail("类之间不能这样转换 " + srcName + " -> " + expr.typeName);
          }
        }
        expr.type = TypeKind::Ptr;
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 1;
        return;
      }
      resolveType(expr.type, expr.pointee, expr.ptrDepth, expr.typeName);
      /* `(枚举名)表达式` 解析期 kind 还是 None，resolveType 收成底层整数并留下枚举名。
         结果必须带着这个名字，否则显式转换又变成裸整数，赋不回枚举。 */
      const bool enumValueCast = expr.type != TypeKind::Ptr && findEnum(expr.typeName) != nullptr;
      const std::string enumName = enumValueCast ? expr.typeName : std::string();
      const TypeKind source = expr.kids[0].type;
      const TypeKind target = expr.type;
      if (target == TypeKind::Ptr) {
        if (source != TypeKind::Ptr && !integral(source) && source != TypeKind::Boolean) fail("指针转换的来源必须是整数或指针");
        /* M-D：涉及 volatile 指针的显式转换只在同点类型之间放行（无关指针互转拒绝）；
           `volatile T*` ↔ `T*` 显式转换才放行，隐式互转见 fits。
           方向 C：const T* -> T* 的显式强转是低层内存写入口，允许。 */
        if (source == TypeKind::Ptr && (expr.volatilePointee || expr.kids[0].volatilePointee)
          && (expr.kids[0].pointee != expr.pointee || expr.kids[0].typeName != expr.typeName
            || effectivePtrDepth(expr.kids[0].type, expr.kids[0].ptrDepth) != effectivePtrDepth(expr.type, expr.ptrDepth))) {
          fail("无关指针不能互转（volatile 指针转换只在同点类型之间放行）");
        }
        if (expr.type == TypeKind::Ptr) validatePointer(expr.type, expr.pointee, expr.typeName, expr.ptrDepth);
        expr.readonly = false;
        return;
      }
      const bool sourceInteger = integral(source) || source == TypeKind::Char || source == TypeKind::Boolean;
      const bool sourceFloat = source == TypeKind::Float || source == TypeKind::Double
        || source == TypeKind::Float32 || source == TypeKind::LongDouble;
      const bool sourcePtr = source == TypeKind::Ptr;
      if (target == TypeKind::FixedArray || source == TypeKind::FixedArray) {
        fail("定长数组不能显式转换");
      }
      if (target == TypeKind::Vector || source == TypeKind::Vector) {
        fail("向量不能显式转换");
      }
      if (target == TypeKind::Fixed || source == TypeKind::Fixed) {
        if (target == TypeKind::Fixed) {
          int targetFrac = 0;
          if (!splitFixedTypeText(expr.typeName, targetFrac)) fail("fixed 目标类型不完整 " + expr.typeName);
          if (source == TypeKind::Fixed) {
            int sourceFrac = 0;
            if (!splitFixedTypeText(expr.kids[0].typeName, sourceFrac)) fail("fixed 源类型不完整");
          } else if (!sourceInteger && !sourceFloat) {
            fail("转成 fixed[F] 的来源必须是整数、浮点、char 或 boolean");
          }
          expr.type = TypeKind::Fixed;
          expr.typeName = fixedTypeText(targetFrac);
          expr.pointee = TypeKind::None;
          expr.ptrDepth = 0;
          expr.volatilePointee = false;
          expr.constPointee = false;
          expr.readonly = false;
          expr.alt = TypeKind::None;
          expr.altName.clear();
          return;
        }
        if (!numeric(target) && target != TypeKind::Char && target != TypeKind::Boolean) {
          fail("fixed 只能显式转换成数值、char 或 boolean");
        }
        expr.type = target;
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 0;
        expr.volatilePointee = false;
        expr.constPointee = false;
        expr.readonly = false;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        expr.typeName.clear();
        if (!enumName.empty()) expr.typeName = enumName;
        return;
      }
      {
        std::string targetElem;
        std::string sourceElem;
        const bool targetComplex = target == TypeKind::Struct && isComplexDesc(expr.typeName, targetElem);
        const bool sourceComplex = source == TypeKind::Struct && isComplexDesc(expr.kids[0].typeName, sourceElem);
        if (targetComplex || sourceComplex) {
          if (targetComplex && sourceComplex) {
            if (expr.typeName == expr.kids[0].typeName) {
              Expr same = std::move(expr.kids[0]);
              expr = std::move(same);
              return;
            }
            ensureSyntheticType(expr.kids[0].typeName);
            const int fakeId = requestComplexHelper(expr.typeName, "cast:" + expr.kids[0].typeName);
            const std::size_t index = static_cast<std::size_t>(-1000 - fakeId);
            if (index >= pendingValueHelpers_.size()) fail("内部 complex 助手编号越界");
            const Function& helper = pendingValueHelpers_[index].function;
            const bool propagates = expr.propagates;
            Expr call = makeHelperCall(fakeId, helper, {std::move(expr.kids[0])});
            call.propagates = propagates;
            expr = std::move(call);
            return;
          }
          if (targetComplex) {
            if (!sourceInteger && !sourceFloat) {
              fail("转成 complex[T] 的来源必须是数值、char、boolean 或另一个 complex");
            }
            ensureSyntheticType(expr.typeName);
            Expr zero = makeZeroScalarDesc(targetElem);
            Expr out;
            out.kind = Expr::Kind::AggregateInit;
            out.text = expr.typeName;
            out.labels = {"re", "im"};
            out.kids.push_back(std::move(expr.kids[0]));
            out.kids.push_back(std::move(zero));
            out.type = TypeKind::Struct;
            out.typeName = expr.typeName;
            out.pointee = TypeKind::None;
            out.ptrDepth = 0;
            out.alt = TypeKind::None;
            out.altName.clear();
            out.volatilePointee = false;
            out.constPointee = false;
            out.readonly = false;
            out.propagates = expr.propagates;
            expr = std::move(out);
            return;
          }
          if (!sourceInteger && !sourceFloat && source != TypeKind::Char && source != TypeKind::Boolean) {
            const bool validTarget = target == TypeKind::Float || target == TypeKind::Double
              || target == TypeKind::Float32 || target == TypeKind::LongDouble
              || integral(target) || target == TypeKind::Char || target == TypeKind::Boolean;
            if (!validTarget) fail("complex 只能显式转换成数值、char 或 boolean（取实部）");
          }
          const bool validTarget = target == TypeKind::Float || target == TypeKind::Double
            || target == TypeKind::Float32 || target == TypeKind::LongDouble
            || integral(target) || target == TypeKind::Char || target == TypeKind::Boolean;
          if (!validTarget) fail("complex 只能显式转换成数值、char 或 boolean（取实部）");
          ensureSyntheticType(expr.kids[0].typeName);
          const Field* field = findSyntheticField(expr.kids[0].typeName, "re");
          if (field == nullptr) fail("complex 合成值类型布局不完整");
          const bool propagates = expr.propagates;
          Expr member = makeCheckedMemberExpr(std::move(expr.kids[0]), *field);
          member.propagates = propagates;
          expr.kids[0] = std::move(member);
          expr.type = target;
          expr.pointee = TypeKind::None;
          expr.ptrDepth = 0;
          expr.volatilePointee = false;
          expr.constPointee = false;
          expr.readonly = false;
          expr.alt = TypeKind::None;
          expr.altName.clear();
          expr.typeName.clear();
          if (!enumName.empty()) expr.typeName = enumName;
          return;
        }
      }
      if (target == TypeKind::Float || target == TypeKind::Double
        || target == TypeKind::Float32 || target == TypeKind::LongDouble) {
        if (!sourceInteger && !sourceFloat) fail("转成浮点的来源必须是数值、char 或 boolean");
      } else if (target == TypeKind::Boolean) {
        if (!sourceInteger && !sourceFloat && !sourcePtr) fail("转成 boolean 的来源必须是数值、char、boolean 或指针");
      } else if (target == TypeKind::Byte || target == TypeKind::Short || target == TypeKind::Int
        || target == TypeKind::Long || target == TypeKind::UShort || target == TypeKind::UInt
        || target == TypeKind::ULong || target == TypeKind::Char) {
        if (!sourceInteger && !sourceFloat && !sourcePtr) fail("转成整数或 char 的来源必须是数值、char、boolean 或指针");
      } else {
        fail(std::string("不支持转到 ") + nameOf(target));
      }
      expr.type = target;
      expr.pointee = TypeKind::None;
      expr.ptrDepth = 0;
      expr.volatilePointee = false;
      expr.constPointee = false;
      expr.readonly = false;
      expr.alt = TypeKind::None;
      expr.typeName.clear();
      expr.altName.clear();
      if (!enumName.empty()) expr.typeName = enumName;
      /* 字面量转枚举在这里折掉。枚举仍是编译期常数，常量转换不留下截断指令。 */
      if (!enumName.empty()) {
        const Expr& child = expr.kids[0];
        if (child.kind == Expr::Kind::LitInt || child.kind == Expr::Kind::LitChar
          || child.kind == Expr::Kind::LitBool || child.kind == Expr::Kind::LitFloat) {
          Expr folded = castConstant(child, target);
          folded.typeName = enumName;
          expr = std::move(folded);
        }
      }
      return;
    }

void Checker::checkExprUnary(Expr& expr) {
      /* 方向 A：`&对象.方法` 生成绑定方法闭包（捕获对象引用）；只支持 ZCP3/ZBIN。 */
      if (expr.op == Tok::BitAnd && expr.kids.size() == 1 && expr.kids[0].kind == Expr::Kind::Member) {
        if (tryBoundMethodClosure(expr)) return;
      }
      if (expr.op == Tok::BitAnd && expr.kids.size() == 1 && expr.kids[0].kind == Expr::Kind::Name
        && find(expr.kids[0].text) == nullptr && moduleConsts_.find(expr.kids[0].text) == moduleConsts_.end()) {
        checkExprFnAddress(expr);
        return;
      }
      checkExpr(expr.kids[0]);
      if (expr.op == Tok::BitAnd) {
        Expr& target = expr.kids[0];
        const bool element = target.kind == Expr::Kind::Binary && target.op == Tok::LBracket
          && !target.kids.empty()
          && (target.kids[0].type == TypeKind::Array || target.kids[0].type == TypeKind::List
            || target.kids[0].type == TypeKind::Span || target.kids[0].type == TypeKind::FixedArray
            || target.kids[0].type == TypeKind::Vector
            || target.kids[0].type == TypeKind::Ptr);
        const bool lvalueShape = target.kind == Expr::Kind::Name || target.kind == Expr::Kind::Member
          || (target.kind == Expr::Kind::Unary && target.op == Tok::Star) || element;
        if (!lvalueShape) {
          fail("& 只能取变量、字段、下标或 *指针的地址（不支持闭包/绑定方法）");
        }
        if (target.type == TypeKind::FixedArray) {
          fail("定长数组不能整体取址，请取元素地址 &a[i]");
        }
        if (target.type == TypeKind::Vector) {
          fail("向量不能整体取址，请取元素地址 &v[i]");
        }
        if (target.type == TypeKind::Span) fail("span 变量不能取址，用 .data/.count");
        /* 兼容既有取址形态：类引用变量、接口/集合/回调/闭包变量只作地址字使用（如传 span 或转整数），
           不按新可声明多层指针目标限制校验；普通指针变量按层数递增并校验目标。 */
        const bool classRef = target.type == TypeKind::Ptr && target.pointee == TypeKind::None
          && !target.typeName.empty() && findClass(target.typeName) != nullptr;
        const bool legacyAddressOnly = classRef || target.type == TypeKind::Interface
          || target.type == TypeKind::Fn || target.type == TypeKind::Closure || collection(target.type);
        const bool targetReadonly = readonlyLValue(target);
        if (classRef) {
          expr.type = TypeKind::Ptr;
          expr.pointee = target.type;
          expr.typeName = target.typeName;
          expr.ptrDepth = 1;
          expr.volatilePointee = false;
          expr.constPointee = targetReadonly;
        } else if (target.type == TypeKind::Ptr) {
          const int depth = effectivePtrDepth(target.type, target.ptrDepth);
          expr.type = TypeKind::Ptr;
          expr.pointee = target.pointee;
          expr.typeName = target.typeName;
          expr.ptrDepth = depth + 1;
          expr.volatilePointee = target.volatilePointee;
          expr.constPointee = target.constPointee || targetReadonly;
        } else {
          expr.type = TypeKind::Ptr;
          expr.pointee = target.type;
          expr.typeName = target.typeName;
          expr.ptrDepth = 1;
          expr.volatilePointee = false;
          expr.constPointee = targetReadonly;
        }
        expr.alt = TypeKind::None;
        expr.altName.clear();
        expr.readonly = false;
        expr.integer = target.integer;
        if (!legacyAddressOnly) {
          validatePointer(expr.type, expr.pointee, expr.typeName, expr.ptrDepth);
        }
        return;
      }
      if (expr.op == Tok::Star) {
        if (expr.kids[0].type != TypeKind::Ptr) fail("* 只能用于指针");
        copyPointerDerefResult(expr, expr.kids[0]);
        return;
      }
      if (expr.kids[0].type == TypeKind::Fixed) {
        if (expr.op == Tok::Plus || expr.op == Tok::Minus) {
          expr.type = TypeKind::Fixed;
          expr.typeName = expr.kids[0].typeName;
          expr.pointee = TypeKind::None;
          expr.ptrDepth = 0;
          expr.alt = TypeKind::None;
          expr.altName.clear();
          return;
        }
        fail("fixed 只支持一元 + 和 -（不支持位运算或逻辑非）");
      }
      if (expr.kids[0].type == TypeKind::Vector) {
        std::string elem;
        long long count = 0;
        if (!splitVectorTypeText(expr.kids[0].typeName, elem, count)) fail("向量类型不完整");
        const TypeKind elemKind = kindOfName(elem);
        if (expr.op == Tok::Plus || expr.op == Tok::Minus) {
          if (!numeric(elemKind)) fail("向量一元 +/- 需要数值元素类型");
        } else if (expr.op == Tok::BitNot) {
          if (!integral(elemKind)) fail("向量 ~ 只支持整数元素类型");
        } else if (expr.op == Tok::Not) {
          fail("向量不支持 ! 运算");
        } else {
          fail("向量不支持这个一元运算");
        }
        expr.type = TypeKind::Vector;
        expr.typeName = expr.kids[0].typeName;
        expr.pointee = expr.kids[0].pointee;
        expr.ptrDepth = 0;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }
      if (expr.kids[0].type == TypeKind::Struct) {
        std::string elem;
        if (isComplexDesc(expr.kids[0].typeName, elem)) {
          const std::string desc = expr.kids[0].typeName;
          ensureSyntheticType(desc);
          if (expr.op == Tok::Plus) {
            const bool propagates = expr.propagates;
            expr = std::move(expr.kids[0]);
            expr.propagates = propagates;
            return;
          }
          if (expr.op == Tok::Minus) {
            const int fakeId = requestComplexHelper(desc, "neg");
            const std::size_t index = static_cast<std::size_t>(-1000 - fakeId);
            if (index >= pendingValueHelpers_.size()) fail("内部 complex 助手编号越界");
            const Function& helper = pendingValueHelpers_[index].function;
            const bool propagates = expr.propagates;
            Expr call = makeHelperCall(fakeId, helper, {std::move(expr.kids[0])});
            call.propagates = propagates;
            expr = std::move(call);
            return;
          }
          fail("complex 只支持一元 + 和 -");
        }
      }
      if (expr.op == Tok::Not) {
        if (expr.kids[0].type == TypeKind::Void) fail("! 不能用于 void");
        if (expr.kids[0].type == TypeKind::Closure) fail("闭包只能用 == null / != null 判空，不能用 !");
        expr.type = TypeKind::Boolean;
        return;
      }
      if (expr.kids[0].type == TypeKind::FixedArray) fail("定长数组不能用于一元运算");
      if (!numeric(expr.kids[0].type)) fail("一元正负号只能用于数值");
      if (expr.op == Tok::BitNot) {
        if (!integral(expr.kids[0].type)) fail("~ 目前只接受整数");
        expr.type = isUnsigned(expr.kids[0].type) ? expr.kids[0].type : TypeKind::Int;
        return;
      }
      else expr.type = expr.kids[0].type;
      return;
    }

void Checker::checkExprAssign(Expr& expr) {
      checkExpr(expr.kids[0]);
      checkExpr(expr.kids[1]);
      const bool index = expr.kids[0].kind == Expr::Kind::Binary && expr.kids[0].op == Tok::LBracket;
      if (expr.kids[0].kind != Expr::Kind::Name && expr.kids[0].kind != Expr::Kind::Member && !index && !(expr.kids[0].kind == Expr::Kind::Unary && expr.kids[0].op == Tok::Star)) fail("赋值的左边必须是变量、字段、下标或 *指针");
      if (readonlyLValue(expr.kids[0])) fail("只读指针指向的值不能修改");
      /* M-B：span 的 .data/.count 读两字，只读。 */
      if (expr.kids[0].kind == Expr::Kind::Member && !expr.kids[0].kids.empty() && expr.kids[0].kids[0].type == TypeKind::Span) {
        fail("span 的 .data 和 .count 只读");
      }
      if (index && expr.kids[0].kids[0].type != TypeKind::Array && expr.kids[0].kids[0].type != TypeKind::List && expr.kids[0].kids[0].type != TypeKind::Span && expr.kids[0].kids[0].type != TypeKind::FixedArray && expr.kids[0].kids[0].type != TypeKind::Vector && expr.kids[0].kids[0].type != TypeKind::Map && expr.kids[0].kids[0].type != TypeKind::Ptr) {
        fail("只有 array、list、span、定长数组、向量、map 和指针能按下标赋值");
      }
      if (expr.kids[0].type == TypeKind::Fixed || expr.kids[1].type == TypeKind::Fixed
        || expr.kids[0].type == TypeKind::Vector || expr.kids[1].type == TypeKind::Vector) {
        checkFixedVectorAssign(expr);
        return;
      }
      if (expr.op != Tok::Assign && expr.kids[0].type == TypeKind::Struct) {
        std::string complexElem;
        if (isComplexDesc(expr.kids[0].typeName, complexElem)) {
          rewriteComplexCompound(expr);
          return;
        }
      }
      /* M-B：legacy span 下标写元素只支持 `=`；ZCP3 起复合赋值落到元素地址。 */
      if (index && expr.kids[0].kids[0].type == TypeKind::Span && expr.op != Tok::Assign && !zcp3_) {
        fail("span 下标赋值只支持 =");
      }
      /* 映射下标写入就是 put，只有 `=`。复合赋值要先读旧值，缺键时和 get 一样停机，这里不开放。 */
      if (index && expr.kids[0].kids[0].type == TypeKind::Map && expr.op != Tok::Assign) fail("map 下标赋值只支持 =");
      if (expr.op == Tok::Assign) {
        const TypeKind dest = expr.kids[0].type;
        /* 方向 A：定长数组整值赋值 = 存储字节块拷贝（同类型才拷）。 */
        if (dest == TypeKind::FixedArray || expr.kids[1].type == TypeKind::FixedArray) {
          if (dest != TypeKind::FixedArray || expr.kids[1].type != TypeKind::FixedArray
            || expr.kids[0].typeName != expr.kids[1].typeName) {
            fail("定长数组赋值必须是同一类型");
          }
          const Expr& rhs = expr.kids[1];
          const bool rhsOk = rhs.kind == Expr::Kind::Name || rhs.kind == Expr::Kind::Member
            || (rhs.kind == Expr::Kind::Binary && rhs.op == Tok::LBracket)
            || rhs.kind == Expr::Kind::Call || rhs.kind == Expr::Kind::VirtualCall
            || rhs.kind == Expr::Kind::Dispatch
            || (rhs.kind == Expr::Kind::Unary && rhs.op == Tok::Star);
          if (!rhsOk) fail("定长数组整值赋值的右边必须是变量、字段、下标或调用结果");
        } else if (dest == TypeKind::Span || expr.kids[1].type == TypeKind::Span) {
          if (dest != TypeKind::Span || expr.kids[1].type != TypeKind::Span || expr.kids[0].typeName != expr.kids[1].typeName) {
            fail("span 赋值必须是同一类型");
          }
          const Expr& rhs = expr.kids[1];
          const bool rhsOk = rhs.kind == Expr::Kind::Name || rhs.kind == Expr::Kind::Member
            || (rhs.kind == Expr::Kind::Binary && rhs.op == Tok::LBracket)
            || rhs.kind == Expr::Kind::Call || rhs.kind == Expr::Kind::VirtualCall
            || rhs.kind == Expr::Kind::Dispatch
            || (rhs.kind == Expr::Kind::Unary && rhs.op == Tok::Star);
          if (!rhsOk) fail("span 整值赋值的右边必须是变量、字段、下标或调用结果");
        } else if (dest == TypeKind::Struct || expr.kids[1].type == TypeKind::Struct) {
          if (dest != TypeKind::Struct || expr.kids[1].type != TypeKind::Struct || expr.kids[0].typeName != expr.kids[1].typeName) {
            if (dest == TypeKind::Struct && isSyntheticTypeDesc(expr.kids[0].typeName)) {
              fail("值类型赋值类型不一致：需要 " + expr.kids[0].typeName + "，得到 " +
                   typeText(expr.kids[1].type, expr.kids[1].typeName, expr.kids[1].alt, expr.kids[1].altName,
                            expr.kids[1].pointee, expr.kids[1].volatilePointee, ParamMode::None,
                            expr.kids[1].constPointee, expr.kids[1].ptrDepth));
            }
            fail("结构体赋值必须是同一类型");
          }
          /* 值拷贝：右边必须是能给出地址的结构体值（变量、字段、下标、调用结果或聚合构造）。 */
          const Expr& rhs = expr.kids[1];
          const bool rhsOk = rhs.kind == Expr::Kind::Name || rhs.kind == Expr::Kind::Member
            || (rhs.kind == Expr::Kind::Binary && rhs.op == Tok::LBracket)
            || rhs.kind == Expr::Kind::Call || rhs.kind == Expr::Kind::VirtualCall
            || rhs.kind == Expr::Kind::Dispatch || rhs.kind == Expr::Kind::AggregateInit
            || (rhs.kind == Expr::Kind::Unary && rhs.op == Tok::Star);
          if (!rhsOk) fail("结构体整值赋值的右边必须是变量、字段、下标或调用结果");
        } else if (dest == TypeKind::Union || expr.kids[1].type == TypeKind::Union) {
          /* M-G：union 整值赋值 = 同一 union 的字节块拷贝（裸重解释不跨类型）。 */
          if (dest != TypeKind::Union || expr.kids[1].type != TypeKind::Union || expr.kids[0].typeName != expr.kids[1].typeName) fail("union 赋值必须是同一类型");
          const Expr& rhs = expr.kids[1];
          const bool rhsOk = rhs.kind == Expr::Kind::Name || rhs.kind == Expr::Kind::Member
            || (rhs.kind == Expr::Kind::Binary && rhs.op == Tok::LBracket)
            || rhs.kind == Expr::Kind::Call || rhs.kind == Expr::Kind::VirtualCall
            || rhs.kind == Expr::Kind::Dispatch
            || (rhs.kind == Expr::Kind::Unary && rhs.op == Tok::Star);
          if (!rhsOk) fail("union 整值赋值的右边必须是变量、字段、下标或调用结果");
        } else if (volatileOnlyMismatch(expr.kids[1], dest, expr.kids[0].typeName, expr.kids[0].pointee, expr.kids[0].volatilePointee, expr.kids[0].constPointee, expr.kids[0].ptrDepth)) {
          /* M-D：volatile↔普通指针隐式互转拒绝，显式转换才放行。 */
          fail("volatile 指针和普通指针不能隐式互转，要显式转换");
        } else if (constOnlyMismatch(expr.kids[1], dest, expr.kids[0].typeName, expr.kids[0].pointee, expr.kids[0].volatilePointee, expr.kids[0].constPointee, expr.kids[0].ptrDepth)) {
          fail("只读指针不能隐式转成可写指针，要显式转换");
        } else if (constWidenMismatch(expr.kids[1], dest, expr.kids[0].typeName, expr.kids[0].pointee, expr.kids[0].volatilePointee, expr.kids[0].constPointee, expr.kids[0].ptrDepth)) {
          fail("可写多层指针不能隐式转成只读多层指针，要显式转换");
        } else if (fnFailsNarrowing(expr.kids[1], dest, expr.kids[0].typeName)) {
          /* M-F：失败性收窄拒绝（可失败 fn 不能赋给不可失败 fn）。 */
          fail("可失败 fn 不能赋给不可失败 fn（失败性不能收窄）");
        } else if (!fits(expr.kids[1], dest, expr.kids[0].typeName, expr.kids[0].alt, expr.kids[0].altName, ParamMode::None, expr.kids[0].pointee, expr.kids[0].volatilePointee, expr.kids[0].constPointee, expr.kids[0].ptrDepth) && !(dest == TypeKind::Ptr && integral(expr.kids[1].type))) {
          rejectForeignEnum(expr.kids[0].typeName, dest, expr.kids[1].typeName, expr.kids[1].type);
          /* long 赋给 int、int 赋给 short：按目标位宽截断。byte 和枚举不在这里放行。 */
          if (!integerNarrowing(expr.kids[1].type, dest)) fail("赋值类型不一致");
        }
        rejectForeignEnum(expr.kids[0].typeName, dest, expr.kids[1].typeName, expr.kids[1].type);
        if (dest == TypeKind::Ptr && expr.kids[1].type == TypeKind::Ptr) expr.pointee = expr.kids[1].pointee;
        expr.typeName = expr.kids[0].typeName;
        expr.pointee = expr.kids[0].pointee;
        expr.ptrDepth = expr.kids[0].ptrDepth;
        expr.volatilePointee = expr.kids[0].volatilePointee;
        expr.constPointee = expr.kids[0].constPointee;
      } else if (expr.kids[0].type == TypeKind::Ptr) {
        if (!pointerArithEligible(expr.kids[0])) rejectUnsupportedPointerArith();
        if (expr.op != Tok::PlusEq && expr.op != Tok::MinusEq) fail("指针只支持 += 和 -= 整数");
        if (!pointerOffsetType(expr.kids[1].type)) fail("指针只能加减整数/char");
        if (!zcp3_) rejectLegacyPointerArith();
      } else if (findEnum(expr.kids[0].typeName) != nullptr) {
        fail("整数不能隐式赋给枚举，要写枚举名或显式转换");
      } else if (!numeric(expr.kids[0].type) || (expr.kids[0].type == TypeKind::Byte && expr.kids[1].type != TypeKind::Byte)) {
        fail("复合赋值的类型不合法");
      }
      if (expr.op == Tok::PercentEq
        && (expr.kids[0].type == TypeKind::Float32 || expr.kids[0].type == TypeKind::LongDouble)) {
        fail("float32/long double 不支持 % 运算（ZCP3 后端未实现 fmod）");
      }
      if ((expr.kids[0].type == TypeKind::Float32 || expr.kids[0].type == TypeKind::LongDouble
          || expr.kids[1].type == TypeKind::Float32 || expr.kids[1].type == TypeKind::LongDouble)
        && !fits(expr.kids[1], expr.kids[0].type, expr.kids[0].typeName, expr.kids[0].alt,
                 expr.kids[0].altName, ParamMode::None, expr.kids[0].pointee,
                 expr.kids[0].volatilePointee, expr.kids[0].constPointee, expr.kids[0].ptrDepth)) {
        fail("复合赋值右侧类型必须能加宽到目标 float32/long double 类型");
      }
      if (!zcp3_ && (expr.op == Tok::SlashEq || expr.op == Tok::PercentEq)
        && expr.kids[0].type == TypeKind::ULong) {
        fail("无符号 64 位除法/取余只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      }
      if (isUnsigned(expr.kids[0].type)) {
        if (expr.kids[1].kind == Expr::Kind::LitInt && !isUnsigned(expr.kids[1].type)) {
          const int bits = intBits(expr.kids[0].type);
          const long long number = expr.kids[1].integer;
          if (number < 0 || (bits < 64 && static_cast<unsigned long long>(number) > ((1ULL << bits) - 1))) {
            fail("复合赋值字面量超出无符号类型范围");
          }
          expr.kids[1].type = expr.kids[0].type;
        } else if (expr.kids[1].type != expr.kids[0].type) {
          fail("有符号和无符号整数不能隐式混用，要显式转换");
        }
      }
      expr.type = expr.kids[0].type;
      expr.typeName = expr.kids[0].typeName;
      expr.pointee = expr.kids[0].pointee;
      expr.ptrDepth = expr.kids[0].ptrDepth;
      expr.volatilePointee = expr.kids[0].volatilePointee;
      expr.constPointee = expr.kids[0].constPointee;
      return;
    }

void Checker::checkExprBinary(Expr& expr) {    checkExpr(expr.kids[0]);
    checkExpr(expr.kids[1]);
    {
      auto fitLiteral = [&](std::size_t literalIndex, TypeKind target) {
        Expr& literal = expr.kids[literalIndex];
        if (!isUnsigned(target) || literal.kind != Expr::Kind::LitInt || isUnsigned(literal.type)) return;
        const int bits = intBits(target);
        const long long value = literal.integer;
        if (value < 0 || (bits < 64 && static_cast<unsigned long long>(value) > ((1ULL << bits) - 1))) {
          fail("有符号和无符号整数不能隐式混用，要显式转换");
        }
        literal.type = target;
      };
      if (isUnsigned(expr.kids[0].type)) fitLiteral(1, expr.kids[0].type);
      if (isUnsigned(expr.kids[1].type)) fitLiteral(0, expr.kids[1].type);
    }
    const TypeKind left = expr.kids[0].type;
    const TypeKind right = expr.kids[1].type;
    if (expr.op == Tok::LBracket) {
      if (left == TypeKind::Struct && isSyntheticTypeDesc(expr.kids[0].typeName)) {
        if (tryTupleSubscript(expr)) return;
        fail("下标只能用于字符串、array、list、map、指针和元组");
      }
      if (left == TypeKind::Ptr || left == TypeKind::Interface || left == TypeKind::Fn) {
        if (left != TypeKind::Ptr || !pointerArithEligible(expr.kids[0])) {
          fail("这种指针/引用不支持下标：只有一层 T*（指向标量、结构体、union 或指针）支持指针下标");
        }
        if (!pointerOffsetType(right)) fail("指针下标的索引必须是整数/char");
        if (!zcp3_) rejectLegacyPointerArith();
        copyPointerDerefResult(expr, expr.kids[0]);
        return;
      }
      if (left == TypeKind::String && integral(right)) {
        expr.type = TypeKind::Char;
        return;
      }
      if ((left == TypeKind::Array || left == TypeKind::List) && integral(right)) {
        fillDesc(expr, expr.kids[0].typeName);
        return;
      }
      /* 方向 A：定长数组下标读元素（越界走失败值 code 1），步长按元素真实布局。 */
      if (left == TypeKind::FixedArray && (integral(right) || right == TypeKind::Char)) {
        std::string elem;
        long long count = 0;
        if (!splitFixedArrayText(expr.kids[0].typeName, elem, count)) fail("定长数组类型不完整");
        fillDesc(expr, elem);
        return;
      }
      if (left == TypeKind::Vector && (integral(right) || right == TypeKind::Char)) {
        std::string elem;
        long long count = 0;
        if (!splitVectorTypeText(expr.kids[0].typeName, elem, count)) fail("向量类型不完整");
        fillDesc(expr, elem);
        return;
      }
      if (left == TypeKind::Fixed) fail("fixed 是标量值类型，不能用下标");
      /* 集合没有下标。映射下标的键和 get 一样，不必是整数。 */
      if (left == TypeKind::Set) fail("集合没有下标");
      if (left == TypeKind::Map) {
        if (expr.kids[0].pointee == TypeKind::Struct) fail("集合的键不能是结构体");
        if (expr.kids[0].pointee == TypeKind::Union) fail("集合的键不能是 union");
        if (expr.kids[0].pointee == TypeKind::LongDouble) fail("集合的键不能是 long double");
        if (expr.kids[0].pointee == TypeKind::FixedArray) fail("集合的键不能是定长数组");
        if (expr.kids[0].pointee == TypeKind::Vector) fail("集合的键不能是向量");
        Expr key;
        fillDesc(key, expr.kids[0].typeName);
        if (!fits(expr.kids[1], key.type, key.typeName, key.alt, key.altName,
          ParamMode::None, key.pointee, key.volatilePointee, key.constPointee, key.ptrDepth)) {
          rejectForeignEnum(key.typeName, key.type, expr.kids[1].typeName, expr.kids[1].type);
          fail("下标的键类型不一致");
        }
        fillDesc(expr, expr.kids[0].altName);
        return;
      }
      /* M-B：span 下标取元素（步长 = 元素值宽度 = M-A alignof），越界走失败值。 */
      if (left == TypeKind::Span && (integral(right) || right == TypeKind::Char)) {
        fillDesc(expr, expr.kids[0].typeName);
        return;
      }
      fail("下标只能用于字符串、array、list 和 map");
    }
    if (left == TypeKind::Fixed || right == TypeKind::Fixed) {
      if (left != TypeKind::Fixed || right != TypeKind::Fixed) {
        fail("fixed 不能和实数或其他类型隐式混算，要显式转换");
      }
      if (expr.kids[0].typeName != expr.kids[1].typeName) {
        fail("不同小数位数 F 的 fixed 不能隐式混算，要显式转换");
      }
      if (expr.op == Tok::Eq || expr.op == Tok::Ne || expr.op == Tok::Lt || expr.op == Tok::Le
        || expr.op == Tok::Gt || expr.op == Tok::Ge) {
        expr.type = TypeKind::Boolean;
        return;
      }
      if (expr.op == Tok::Plus || expr.op == Tok::Minus || expr.op == Tok::Star || expr.op == Tok::Slash) {
        expr.type = TypeKind::Fixed;
        expr.typeName = expr.kids[0].typeName;
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 0;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }
      if (expr.op == Tok::Percent) fail("fixed 不支持 % 运算");
      if (expr.op == Tok::BitAnd || expr.op == Tok::BitOr || expr.op == Tok::BitXor
        || expr.op == Tok::Shl || expr.op == Tok::Shr || expr.op == Tok::UShr) {
        fail("fixed 不支持位运算（请用 raw() 取原始值）");
      }
      fail("fixed 不支持这个二元运算（支持 + - * / 和比较）");
    }
    if (left == TypeKind::Vector || right == TypeKind::Vector) {
      if (left != TypeKind::Vector || right != TypeKind::Vector) {
        fail("向量不能和标量隐式混算（两侧必须是相同 T,N 的 vector[T, N]）");
      }
      if (expr.kids[0].typeName != expr.kids[1].typeName) {
        fail("向量运算两侧的 T,N 必须完全相同");
      }
      std::string elem;
      long long count = 0;
      const std::string desc = expr.kids[0].typeName;
      if (!splitVectorTypeText(desc, elem, count)) fail("向量类型不完整");
      const TypeKind elemKind = kindOfName(elem);
      if (expr.op == Tok::Eq || expr.op == Tok::Ne) {
        expr.type = TypeKind::Boolean;
        expr.typeName.clear();
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 0;
        return;
      }
      if (expr.op == Tok::Lt || expr.op == Tok::Le || expr.op == Tok::Gt || expr.op == Tok::Ge) {
        fail("向量不支持关系比较（只支持 == 和 !=）");
      }
      if (expr.op == Tok::Plus || expr.op == Tok::Minus || expr.op == Tok::Star || expr.op == Tok::Slash) {
        if (!numeric(elemKind)) fail("向量算术运算需要数值元素类型");
        expr.type = TypeKind::Vector;
        expr.typeName = desc;
        expr.pointee = elemKind;
        expr.ptrDepth = 0;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }
      if (expr.op == Tok::BitAnd || expr.op == Tok::BitOr || expr.op == Tok::BitXor) {
        if (!integral(elemKind)) fail("向量位运算只支持整数元素类型");
        expr.type = TypeKind::Vector;
        expr.typeName = desc;
        expr.pointee = elemKind;
        expr.ptrDepth = 0;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }
      if (expr.op == Tok::Percent) fail("向量不支持 % 运算");
      if (expr.op == Tok::Shl || expr.op == Tok::Shr || expr.op == Tok::UShr) {
        fail("向量不支持移位运算");
      }
      fail("向量不支持这个二元运算（支持元素级 + - * /、位运算和 == !=）");
    }
    {
      std::string leftElem;
      std::string rightElem;
      const bool leftComplex = left == TypeKind::Struct && isComplexDesc(expr.kids[0].typeName, leftElem);
      const bool rightComplex = right == TypeKind::Struct && isComplexDesc(expr.kids[1].typeName, rightElem);
      if (leftComplex || rightComplex) {
        if (!leftComplex || !rightComplex || expr.kids[0].typeName != expr.kids[1].typeName) {
          fail("complex 运算两侧必须是相同 T 的 complex[T]（不支持与实数隐式混算）");
        }
        const std::string desc = expr.kids[0].typeName;
        ensureSyntheticType(desc);
        if (expr.op == Tok::Eq || expr.op == Tok::Ne) {
          const std::string op = expr.op == Tok::Eq ? "eq" : "ne";
          const int fakeId = requestComplexHelper(desc, op);
          const std::size_t index = static_cast<std::size_t>(-1000 - fakeId);
          if (index >= pendingValueHelpers_.size()) fail("内部 complex 助手编号越界");
          const Function& helper = pendingValueHelpers_[index].function;
          const bool propagates = expr.propagates;
          Expr call = makeHelperCall(fakeId, helper,
            {std::move(expr.kids[0]), std::move(expr.kids[1])});
          call.propagates = propagates;
          expr = std::move(call);
          return;
        }
        if (expr.op == Tok::Plus || expr.op == Tok::Minus || expr.op == Tok::Star || expr.op == Tok::Slash) {
          std::string op = "add";
          if (expr.op == Tok::Minus) op = "sub";
          else if (expr.op == Tok::Star) op = "mul";
          else if (expr.op == Tok::Slash) op = "div";
          const int fakeId = requestComplexHelper(desc, op);
          const std::size_t index = static_cast<std::size_t>(-1000 - fakeId);
          if (index >= pendingValueHelpers_.size()) fail("内部 complex 助手编号越界");
          const Function& helper = pendingValueHelpers_[index].function;
          const bool propagates = expr.propagates;
          Expr call = makeHelperCall(fakeId, helper,
            {std::move(expr.kids[0]), std::move(expr.kids[1])});
          call.propagates = propagates;
          expr = std::move(call);
          return;
        }
        fail("complex 不支持这个二元运算（支持 + - * / == !=）");
      }
    }
    if (expr.op == Tok::And || expr.op == Tok::Or) {
      if (left == TypeKind::Void || right == TypeKind::Void) fail("逻辑运算不能是 void");
      expr.type = TypeKind::Boolean;
      return;
    }
    if (expr.op == Tok::Eq || expr.op == Tok::Ne) {
      const bool leftNull = expr.kids[0].kind == Expr::Kind::LitNull;
      const bool rightNull = expr.kids[1].kind == Expr::Kind::LitNull;
      if ((expr.kids[0].type == TypeKind::Struct && isSyntheticTypeDesc(expr.kids[0].typeName))
        || (expr.kids[1].type == TypeKind::Struct && isSyntheticTypeDesc(expr.kids[1].typeName))) {
        const std::string& synthetic = expr.kids[0].type == TypeKind::Struct ? expr.kids[0].typeName : expr.kids[1].typeName;
        std::string valueBase;
        std::vector<std::string> valueArgs;
        syntheticValueDesc(synthetic, valueBase, valueArgs);
        if (valueBase == "tuple") fail("元组不能直接比较（== / != 不支持，请逐元素比较）");
        fail(valueBase + " 不能直接比较（先用 isSome/isNone/isOk/isErr 判定）");
      }
      if (expr.kids[0].type == TypeKind::Struct || expr.kids[1].type == TypeKind::Struct) fail("结构体不能比较（按字段比较）");
      /* M-G：union 同结构体，不能整值比较（按成员的当前重解释视图比较）。 */
      if (expr.kids[0].type == TypeKind::Union || expr.kids[1].type == TypeKind::Union) fail("union 不能比较（按成员比较）");
      /* M-B：span 是两字值，同结构体不比较（按 .data/.count 比较）。 */
      if (expr.kids[0].type == TypeKind::Span || expr.kids[1].type == TypeKind::Span) fail("span 不能比较（按 .data/.count 比较）");
      if (expr.kids[0].type == TypeKind::FixedArray || expr.kids[1].type == TypeKind::FixedArray) {
        fail("定长数组不能比较（逐元素比较）");
      }
      if (left == TypeKind::Closure || right == TypeKind::Closure) {
        if (left == TypeKind::Closure && right == TypeKind::Closure) fail("闭包之间不能比较，只能用 == null / != null");
        const bool nullSide = left == TypeKind::Closure ? rightNull : leftNull;
        if (!nullSide) fail("闭包只能和 null 比较");
        expr.type = TypeKind::Boolean;
        return;
      }
      if ((collection(left) && (rightNull || sameCollection(expr.kids[1], left, expr.kids[0].typeName, expr.kids[0].altName))) || (collection(right) && leftNull)) {
        expr.type = TypeKind::Boolean;
        return;
      }
      /* 类引用/接口引用的 == 是引用相等，可与 null 比较。M-F：fn 值同样按代码地址比较（可与 null 比）。 */
      const bool leftRef = left == TypeKind::Ptr || left == TypeKind::Interface || left == TypeKind::Fn;
      const bool rightRef = right == TypeKind::Ptr || right == TypeKind::Interface || right == TypeKind::Fn;
      auto sameRefType = [&](const Expr& a, const Expr& b) {
        if (a.type != b.type) return false;
        if (a.type == TypeKind::Ptr) {
          return effectivePtrDepth(a.type, a.ptrDepth) == effectivePtrDepth(b.type, b.ptrDepth)
            && a.pointee == b.pointee && a.typeName == b.typeName;
        }
        return a.typeName == b.typeName;
      };
      if (leftRef && (rightNull || (rightRef && sameRefType(expr.kids[0], expr.kids[1])))) {
        expr.type = TypeKind::Boolean;
        return;
      }
      if (rightRef && leftNull) {
        expr.type = TypeKind::Boolean;
        return;
      }
      if (left != right && !(isUnsigned(left) && isUnsigned(right))) {
        fail("== 的两侧类型必须相同，并且是数值、char、string 或同一个集合");
      }
      if (!integral(left) && !floating(left) && left != TypeKind::Char && left != TypeKind::String) {
        fail("== 的两侧类型必须相同，并且是数值、char、string 或同一个集合");
      }
      expr.type = TypeKind::Boolean;
      return;
    }
    if (expr.op == Tok::Lt || expr.op == Tok::Le || expr.op == Tok::Gt || expr.op == Tok::Ge) {
      const bool sameChar = left == TypeKind::Char && right == TypeKind::Char;
      const bool floatRelational = zcp3_ && left == right && floating(left);
      const bool sameUnsigned = isUnsigned(left) && isUnsigned(right);
      if (!sameChar && !floatRelational && !sameUnsigned && (left != right || !integral(left))) {
        fail("关系运算只能比较相同的整数类型");
      }
      expr.type = TypeKind::Boolean;
      return;
    }
    if (expr.op == Tok::Pow) {
      if (left == TypeKind::Float32 || left == TypeKind::LongDouble
        || right == TypeKind::Float32 || right == TypeKind::LongDouble) {
        fail("float32/long double 不支持 ** 幂运算（ZCP3 后端未实现 fpow）");
      }
      expr.type = promote(left, right) == TypeKind::Byte ? TypeKind::Byte : TypeKind::Double;
      return;
    }
    if (expr.op == Tok::BitAnd || expr.op == Tok::BitOr || expr.op == Tok::BitXor || expr.op == Tok::Shl || expr.op == Tok::Shr || expr.op == Tok::UShr) {
      if (!numeric(left) || !numeric(right)) fail("位运算只能用于数值");
      const bool shiftOp = expr.op == Tok::Shl || expr.op == Tok::Shr || expr.op == Tok::UShr;
      if (!zcp3_ && shiftOp && left == TypeKind::ULong && expr.op != Tok::Shl) {
        fail("无符号 64 位右移只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      }
      if (isUnsigned(left) || isUnsigned(right)) {
        if (shiftOp && isUnsigned(left)) {
          if (!integral(right) && right != TypeKind::Char) fail("移位计数必须是整数");
          expr.type = left;
          return;
        }
        if (!shiftOp && isUnsigned(left) && (isUnsigned(right) || right == left)) {
          expr.type = left == right ? left : promote(left, right);
          return;
        }
        if (!shiftOp && isUnsigned(left) && !isUnsigned(right)) {
          fail("有符号和无符号整数不能隐式混用，要显式转换");
        }
        if (!shiftOp && !isUnsigned(left) && isUnsigned(right)) {
          fail("有符号和无符号整数不能隐式混用，要显式转换");
        }
        if (shiftOp && !isUnsigned(left) && isUnsigned(right)) {
          fail("有符号和无符号整数不能隐式混用，要显式转换");
        }
        if (shiftOp && isUnsigned(left)) {
          expr.type = left;
          return;
        }
      }
      promote(left, right);
      expr.type = TypeKind::Int;
      return;
    }
    if (left == TypeKind::Ptr || right == TypeKind::Ptr) {
      if (expr.op == Tok::Plus) {
        if (left == TypeKind::Ptr && right == TypeKind::Ptr) {
          fail("指针不能相加：只支持 p + n、n + p 和 p - n");
        }
        const Expr& pointer = left == TypeKind::Ptr ? expr.kids[0] : expr.kids[1];
        const Expr& offset = left == TypeKind::Ptr ? expr.kids[1] : expr.kids[0];
        if (!pointerArithEligible(pointer)) rejectUnsupportedPointerArith();
        if (!pointerOffsetType(offset.type)) fail("指针只能加减整数/char（不能加浮点或指针）");
        if (!zcp3_) rejectLegacyPointerArith();
        copyPointerResult(expr, pointer);
        return;
      }
      if (expr.op == Tok::Minus) {
        if (left == TypeKind::Ptr && right == TypeKind::Ptr) {
          if (!pointerArithEligible(expr.kids[0]) || !pointerArithEligible(expr.kids[1])) {
            rejectUnsupportedPointerArith();
          }
          if (!samePointerArithType(expr.kids[0], expr.kids[1])) {
            fail("指针相减要求两个指针指向相同的类型");
          }
          if (!zcp3_) rejectLegacyPointerArith();
          expr.type = TypeKind::Long;
          expr.pointee = TypeKind::None;
          expr.ptrDepth = 0;
          expr.typeName.clear();
          expr.volatilePointee = false;
          expr.constPointee = false;
          expr.readonly = false;
          expr.alt = TypeKind::None;
          expr.altName.clear();
          return;
        }
        if (left == TypeKind::Ptr) {
          if (!pointerArithEligible(expr.kids[0])) rejectUnsupportedPointerArith();
          if (!pointerOffsetType(right)) fail("指针只能加减整数/char（不能减浮点或指针）");
          if (!zcp3_) rejectLegacyPointerArith();
          copyPointerResult(expr, expr.kids[0]);
          return;
        }
        if (!pointerArithEligible(expr.kids[1])) rejectUnsupportedPointerArith();
        fail("整数不能减指针（只支持 p - n 或 p - q）");
      }
      fail("指针只支持 +、- 和下标运算");
    }
    if ((expr.op == Tok::Plus || expr.op == Tok::Minus)
      && (left == TypeKind::Fn || right == TypeKind::Fn)) {
      fail("函数指针不支持指针算术");
    }
    if ((expr.op == Tok::Plus || expr.op == Tok::Minus)
      && (left == TypeKind::Interface || right == TypeKind::Interface)) {
      fail("接口引用不支持指针算术");
    }
    if (expr.op == Tok::Plus && (left == TypeKind::String || right == TypeKind::String || left == TypeKind::Char || right == TypeKind::Char)) {
      if (left == TypeKind::Boolean || right == TypeKind::Boolean || left == TypeKind::Undefined || right == TypeKind::Undefined || left == TypeKind::Void || right == TypeKind::Void) {
        fail("不能这样拼接字符串");
      }
      expr.type = TypeKind::String;
      return;
    }
    if (!numeric(left) || !numeric(right)) fail("算术运算只能用于数值");
    if (expr.op == Tok::Percent
      && (left == TypeKind::Float32 || left == TypeKind::LongDouble
        || right == TypeKind::Float32 || right == TypeKind::LongDouble)) {
      fail("float32/long double 不支持 % 运算（ZCP3 后端未实现 fmod）");
    }
    if (!zcp3_) {
      if ((expr.op == Tok::Slash || expr.op == Tok::Percent)
        && (left == TypeKind::ULong || right == TypeKind::ULong)) {
        fail("无符号 64 位除法/取余只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      }
    }
    expr.type = promote(left, right);
  }

}  // namespace sema
}  // namespace obr
