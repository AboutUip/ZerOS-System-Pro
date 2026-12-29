#include "Checker.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <cctype>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace sema {

namespace {

bool allowedSyntheticArgName(char unit) {
  return std::isalnum(static_cast<unsigned char>(unit)) || unit == '_' || unit == ':' || unit == '*';
}

Expr valueName(const std::string& name) {
  Expr expr;
  expr.kind = Expr::Kind::Name;
  expr.text = name;
  return expr;
}

Expr valueMember(const std::string& base, const std::string& field) {
  Expr expr;
  expr.kind = Expr::Kind::Member;
  expr.text = field;
  expr.kids.push_back(valueName(base));
  return expr;
}

Expr valueLongLiteral(long long value) {
  Expr expr;
  expr.kind = Expr::Kind::LitInt;
  expr.integer = value;
  expr.type = TypeKind::Long;
  return expr;
}

}  // namespace

bool Checker::syntheticValueDesc(const std::string& desc, std::string& base, std::vector<std::string>& args) const {
  if (!splitSyntheticTypeText(desc, base, args)) return false;
  return base == "tuple" || base == "Option" || base == "Result";
}

bool Checker::isComplexDesc(const std::string& desc, std::string& elem) const {
  std::string base;
  std::vector<std::string> args;
  if (!splitSyntheticTypeText(desc, base, args) || base != "complex" || args.size() != 1) return false;
  elem = args[0];
  return true;
}

bool Checker::validateComplexDesc(const std::string& desc) const {
  std::string elem;
  if (!isComplexDesc(desc, elem)) fail("complex 类型描述不完整 " + desc);
  if (elem != "float32" && elem != "float" && elem != "double" && elem != "long double") {
    fail("complex 只支持浮点分量类型 float32、float、double、long double，得到 " + elem);
  }
  return true;
}

void Checker::fillValueMetadata(TypeKind& kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt,
                                std::string& typeName, std::string& altName,
                                bool& volatilePointee, bool& constPointee, const std::string& desc) {
  Expr dummy;
  fillDesc(dummy, desc);
  kind = dummy.type;
  pointee = dummy.pointee;
  ptrDepth = dummy.ptrDepth;
  alt = dummy.alt;
  typeName = dummy.typeName;
  altName = dummy.altName;
  volatilePointee = dummy.volatilePointee;
  constPointee = dummy.constPointee;
}

void Checker::fillSyntheticField(Field& field, const std::string& desc) {
  if (desc == "void") fail("元组/Option/Result 的类型实参不能是 void");
  if (desc == "undefined") fail("元组/Option/Result 的类型实参不能是 undefined");
  Expr dummy;
  fillDesc(dummy, desc);
  if (dummy.type == TypeKind::None && dummy.typeName.empty()) fail("缺少类型实参 " + desc);
  field.type = dummy.type;
  field.pointee = dummy.pointee;
  field.ptrDepth = dummy.ptrDepth;
  field.alt = dummy.alt;
  field.typeName = dummy.typeName;
  field.altName = dummy.altName;
  field.volatilePointee = dummy.volatilePointee;
  field.constPointee = dummy.constPointee;
  field.width = 64;
  field.words = 1;
}

void Checker::ensureSyntheticType(const std::string& desc) {
  std::string base;
  std::vector<std::string> args;
  if (!splitSyntheticTypeText(desc, base, args)) fail("内部类型描述不完整 " + desc);
  if (base == "tuple" && args.size() < 2) fail("tuple 至少需要两个元素类型");
  if (base == "Option" && args.size() != 1) fail("Option 需要且只接受一个类型参数");
  if (base == "Result" && args.size() != 2) fail("Result 需要且只接受两个类型参数（T, E）");
  if (base == "complex") {
    if (!zcp3_) fail("complex 复数值类型只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    validateComplexDesc(desc);
  }
  if (findStruct(desc) != nullptr) return;
  for (const std::string& arg : args) ensureSyntheticInText(arg);
  StructDecl decl;
  decl.name = desc;
  decl.scope = currentScope_;
  decl.file = currentFile_;
  decl.module = currentModule_;
  decl.line = currentLine_;
  decl.packed = false;
  if (base == "tuple") {
    for (std::size_t index = 0; index < args.size(); index += 1) {
      Field field;
      field.name = "_" + std::to_string(index);
      fillSyntheticField(field, args[index]);
      decl.fields.push_back(std::move(field));
    }
  } else if (base == "complex") {
    Field re;
    re.name = "re";
    fillSyntheticField(re, args[0]);
    decl.fields.push_back(std::move(re));
    Field im;
    im.name = "im";
    fillSyntheticField(im, args[0]);
    decl.fields.push_back(std::move(im));
  } else if (base == "Option") {
    Field tag;
    tag.name = "$tag";
    tag.type = TypeKind::Long;
    decl.fields.push_back(std::move(tag));
    Field value;
    value.name = "$value";
    fillSyntheticField(value, args[0]);
    decl.fields.push_back(std::move(value));
  } else {
    Field tag;
    tag.name = "$tag";
    tag.type = TypeKind::Long;
    decl.fields.push_back(std::move(tag));
    Field value;
    value.name = "$value";
    fillSyntheticField(value, args[0]);
    decl.fields.push_back(std::move(value));
    Field error;
    error.name = "$error";
    fillSyntheticField(error, args[1]);
    decl.fields.push_back(std::move(error));
  }
  if (structs_ == nullptr) fail("合成值类型表还没有准备");
  structs_->push_back(std::move(decl));
  if (structuresLaidOut_) layoutSyntheticStruct(structs_->back());
}

void Checker::ensureSyntheticInText(const std::string& text) {
  for (std::size_t at = 0; at < text.size(); at += 1) {
    for (const char* word : {"tuple", "Option", "Result", "complex"}) {
      const std::size_t length = std::char_traits<char>::length(word);
      if (at + length >= text.size()) continue;
      if (text.compare(at, length, word) != 0) continue;
      if (text[at + length] != '<') continue;
      if (at > 0) {
        const char previous = text[at - 1];
        if (std::isalnum(static_cast<unsigned char>(previous)) || previous == '_' || previous == ':') continue;
      }
      int depth = 0;
      std::size_t end = at + length;
      for (; end < text.size(); end += 1) {
        if (text[end] == '<') depth += 1;
        else if (text[end] == '>') {
          depth -= 1;
          if (depth == 0) break;
        }
      }
      if (end >= text.size() || depth != 0) continue;
      const std::string desc = text.substr(at, end - at + 1);
      ensureSyntheticType(desc);
      at = end;
      break;
    }
  }
  (void)allowedSyntheticArgName;
}

void Checker::layoutSyntheticStruct(StructDecl& decl) {
  int words = 0;
  for (Field& field : decl.fields) {
    resolveType(field.type, field.pointee, field.ptrDepth, field.typeName);
    repair(field.type, field.pointee, field.ptrDepth, field.alt, field.typeName, field.altName);
    if (field.type == TypeKind::Void || field.type == TypeKind::None) fail("字段类型不对 " + field.name);
    if (field.type == TypeKind::Struct) {
      const StructDecl* nested = findStruct(field.typeName);
      if (nested == nullptr) fail("没有结构体 " + field.typeName);
      if (nested->words < 1) fail("结构体布局未完成 " + field.typeName);
      field.words = nested->words;
    } else if (field.type == TypeKind::FixedArray) {
      field.words = fixedArrayWords(field.typeName);
    } else if (field.type == TypeKind::Vector) {
      field.words = vectorWords(field.typeName);
    } else if (field.type == TypeKind::Union) {
      field.words = unionWords(field.typeName);
    } else if (field.type == TypeKind::Span || field.type == TypeKind::Closure
      || field.type == TypeKind::LongDouble) {
      field.words = 2;
    } else if (field.type == TypeKind::LongDouble || field.type == TypeKind::Closure) {
      field.words = 2;
    } else {
      field.words = 1;
    }
    field.owner = decl.name;
    field.offset = words * 64;
    field.width = field.words * 64;
    words += field.words;
  }
  if (words < 1) fail("合成值类型没有字段 " + decl.name);
  decl.words = words;
  decl.bits = 0;
}

void Checker::collectSyntheticExpr(const Expr& expr, std::vector<std::string>& out) const {
  if (!expr.typeName.empty()) out.push_back(expr.typeName);
  if (!expr.altName.empty()) out.push_back(expr.altName);
  if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
    out.push_back(expr.lambda->retName);
    out.push_back(expr.lambda->retAltName);
    for (const Param& param : expr.lambda->params) {
      out.push_back(param.typeName);
      out.push_back(param.altName);
    }
    for (const ClosureCapture& capture : expr.lambda->captures) {
      out.push_back(capture.typeName);
      out.push_back(capture.altName);
    }
    for (const Stmt& stmt : expr.lambda->body) collectSyntheticStmt(stmt, out);
    for (const Expr& capture : expr.lambda->captureExprs) collectSyntheticExpr(capture, out);
  }
  for (const Expr& kid : expr.kids) collectSyntheticExpr(kid, out);
}

void Checker::collectSyntheticStmt(const Stmt& stmt, std::vector<std::string>& out) const {
  if (!stmt.typeName.empty()) out.push_back(stmt.typeName);
  if (!stmt.altName.empty()) out.push_back(stmt.altName);
  collectSyntheticExpr(stmt.expr, out);
  for (const Stmt& inner : stmt.body) collectSyntheticStmt(inner, out);
  for (const Stmt& inner : stmt.other) collectSyntheticStmt(inner, out);
}

void Checker::collectSyntheticTypes(Unit& unit) {
  std::vector<std::string> texts;
  auto add = [&](const std::string& text) {
    if (!text.empty()) texts.push_back(text);
  };
  auto collectFunction = [&](const Function& fn) {
    add(fn.retName);
    add(fn.retAltName);
    for (const Param& param : fn.params) {
      add(param.typeName);
      add(param.altName);
    }
    for (const Stmt& stmt : fn.body) collectSyntheticStmt(stmt, texts);
  };
  for (const StructDecl& decl : unit.structs) {
    for (const Field& field : decl.fields) {
      add(field.typeName);
      add(field.altName);
    }
  }
  for (const UnionDecl& decl : unit.unions) {
    for (const Field& field : decl.fields) {
      add(field.typeName);
      add(field.altName);
    }
  }
  for (const ClassDecl& decl : unit.classes) {
    for (const Field& field : decl.fields) {
      add(field.typeName);
      add(field.altName);
    }
  }
  for (const EnumDecl& decl : unit.enums) {
    for (const EnumValue& value : decl.values) {
      if (value.hasInit) collectSyntheticExpr(value.init, texts);
    }
  }
  for (const ConstDecl& decl : unit.consts) {
    add(decl.typeName);
    add(decl.altName);
    collectSyntheticExpr(decl.expr, texts);
  }
  for (const Function& fn : unit.functions) collectFunction(fn);
  for (const InterfaceDecl& decl : unit.interfaces) {
    for (const Function& method : decl.methods) collectFunction(method);
  }
  for (const std::string& text : texts) {
    if (!zcp3_ && (text.find("float32") != std::string::npos
      || text.find("long double") != std::string::npos)) continue;
    try {
      ensureSyntheticInText(text);
    } catch (const Error&) {
      /* 具体定位诊断留给 resolveType / 语句检查阶段按声明行报出。 */
    }
  }
}

std::string Checker::exprTypeDesc(const Expr& expr) const {
  if (expr.type == TypeKind::Void) fail("void 不能作为值类型实参");
  if (expr.type == TypeKind::Undefined) fail("类型无法推断：undefined 不能作为元组/Option/Result 元素");
  if (expr.type == TypeKind::None) fail("类型无法推断：null 需要显式类型（如 Option[long*]::Some(null)）");
  return fnDescText(expr.type, expr.pointee, expr.typeName, expr.altName,
                    expr.volatilePointee, expr.constPointee, expr.ptrDepth);
}

const Field* Checker::findSyntheticField(const std::string& desc, const std::string& name) const {
  const StructDecl* decl = findStruct(desc);
  if (decl == nullptr) return nullptr;
  for (const Field& field : decl->fields) {
    if (field.name == name) return &field;
  }
  return nullptr;
}

Expr Checker::makeCheckedMemberExpr(Expr base, const Field& field) const {
  Expr member;
  member.kind = Expr::Kind::Member;
  member.text = field.name;
  member.prefix = true;
  member.integer = field.offset;
  member.type = field.type;
  member.pointee = field.pointee;
  member.ptrDepth = field.ptrDepth;
  member.volatilePointee = field.volatilePointee;
  member.constPointee = field.constPointee;
  member.alt = field.alt;
  member.typeName = field.typeName;
  member.altName = field.altName;
  member.packedAccess = false;
  member.fieldWidth = field.width;
  member.readonly = base.readonly;
  member.kids.push_back(std::move(base));
  return member;
}

void Checker::checkExprAggregateInit(Expr& expr) {
  const bool propagates = expr.propagates;
  if (!expr.text.empty()) {
    {
      std::string complexElem;
      if (isComplexDesc(expr.text, complexElem)) {
        if (expr.type != TypeKind::None || expr.pointee != TypeKind::None || expr.ptrDepth != 0) {
          fail("complex 聚合构造类型不匹配");
        }
        ensureSyntheticType(expr.text);
        if (expr.kids.size() != 2 || expr.labels.size() != 2
          || expr.labels[0] != "re" || expr.labels[1] != "im") {
          fail("complex 聚合构造需要 re 和 im 两个分量");
        }
        for (Expr& kid : expr.kids) {
          checkExpr(kid);
          if (!numeric(kid.type) && kid.type != TypeKind::Char && kid.type != TypeKind::Boolean) {
            fail("complex 的分量必须是数值、char 或 boolean");
          }
        }
        expr.kind = Expr::Kind::AggregateInit;
        expr.type = TypeKind::Struct;
        expr.typeName = expr.text;
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 0;
        expr.volatilePointee = false;
        expr.constPointee = false;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        expr.readonly = false;
        expr.propagates = propagates;
        return;
      }
    }
    if (expr.type != TypeKind::None || expr.pointee != TypeKind::None || expr.ptrDepth != 0) {
      fail("变体构造的类型必须是 Option[T] 或 Result[T, E]");
    }
    const std::string desc = expr.typeName;
    std::string base;
    std::vector<std::string> args;
    if (!syntheticValueDesc(desc, base, args) || (base != "Option" && base != "Result")) {
      fail("变体构造只支持 Option[T] 与 Result[T, E]");
    }
    if (base == "Option" && args.size() != 1) fail("Option 需要且只接受一个类型参数");
    if (base == "Result" && args.size() != 2) fail("Result 需要且只接受两个类型参数（T, E）");
    for (Expr& kid : expr.kids) checkExpr(kid);
    ensureSyntheticType(desc);
    const Field* tagField = findSyntheticField(desc, "$tag");
    const Field* valueField = findSyntheticField(desc, "$value");
    const Field* errorField = findSyntheticField(desc, "$error");
    if (tagField == nullptr || valueField == nullptr) fail("合成值类型布局不完整 " + desc);
    auto checkPayload = [&](Expr& kid, const Field& field, const std::string& label) {
      if (!fits(kid, field.type, field.typeName, field.alt, field.altName, ParamMode::None,
                field.pointee, field.volatilePointee, field.constPointee, field.ptrDepth)) {
        rejectForeignEnum(field.typeName, field.type, kid.typeName, kid.type);
        fail(label + " 类型不匹配");
      }
    };
    std::vector<Expr> newKids;
    std::vector<std::string> newLabels;
    if (base == "Option") {
      if (expr.text == "Some") {
        if (expr.kids.size() != 1) fail("Option[T]::Some 需要一个参数值");
        checkPayload(expr.kids[0], *valueField, "Option[T]::Some");
        newLabels = {"$tag", "$value"};
        newKids.push_back(valueLongLiteral(1));
        newKids.push_back(std::move(expr.kids[0]));
      } else if (expr.text == "None") {
        if (!expr.kids.empty()) fail("Option[T]::None 不接受参数");
        newLabels = {"$tag"};
        newKids.push_back(valueLongLiteral(0));
      } else {
        fail("Option 只有 Some 和 None 两个变体");
      }
    } else {
      if (errorField == nullptr) fail("Result 合成值类型布局不完整 " + desc);
      if (expr.text == "Ok") {
        if (expr.kids.size() != 1) fail("Result[T, E]::Ok 需要一个参数值");
        checkPayload(expr.kids[0], *valueField, "Result[T, E]::Ok");
        newLabels = {"$tag", "$value"};
        newKids.push_back(valueLongLiteral(1));
        newKids.push_back(std::move(expr.kids[0]));
      } else if (expr.text == "Err") {
        if (expr.kids.size() != 1) fail("Result[T, E]::Err 需要一个错误值");
        checkPayload(expr.kids[0], *errorField, "Result[T, E]::Err");
        newLabels = {"$tag", "$error"};
        newKids.push_back(valueLongLiteral(2));
        newKids.push_back(std::move(expr.kids[0]));
      } else {
        fail("Result 只有 Ok 和 Err 两个变体");
      }
    }
    expr.kind = Expr::Kind::AggregateInit;
    expr.text = desc;
    expr.labels = std::move(newLabels);
    expr.kids = std::move(newKids);
    expr.type = TypeKind::Struct;
    expr.typeName = desc;
    expr.pointee = TypeKind::None;
    expr.ptrDepth = 0;
    expr.volatilePointee = false;
    expr.constPointee = false;
    expr.alt = TypeKind::None;
    expr.altName.clear();
    expr.readonly = false;
    expr.propagates = propagates;
    return;
  }
  if (expr.kids.size() < 2) fail("tuple 至少需要两个元素");
  for (Expr& kid : expr.kids) checkExpr(kid);
  std::vector<std::string> parts;
  parts.reserve(expr.kids.size());
  for (const Expr& kid : expr.kids) parts.push_back(exprTypeDesc(kid));
  const std::string desc = syntheticTypeText("tuple", parts);
  ensureSyntheticType(desc);
  expr.labels.clear();
  for (std::size_t index = 0; index < parts.size(); index += 1) {
    expr.labels.push_back("_" + std::to_string(index));
  }
  expr.kind = Expr::Kind::AggregateInit;
  expr.text = desc;
  expr.type = TypeKind::Struct;
  expr.typeName = desc;
  expr.pointee = TypeKind::None;
  expr.ptrDepth = 0;
  expr.volatilePointee = false;
  expr.constPointee = false;
  expr.alt = TypeKind::None;
  expr.altName.clear();
  expr.readonly = false;
  expr.propagates = propagates;
}

bool Checker::hasUserValueName(const std::string& base) const {
  if (functions_ != nullptr) {
    for (const Function& fn : *functions_) {
      if (fn.name == base) return true;
      if (fn.name.rfind(base + "<", 0) == 0) return true;
    }
  }
  if (functionTemplates_ != nullptr) {
    for (const Function& fn : *functionTemplates_) {
      if (fn.name == base) return true;
    }
  }
  return false;
}

bool Checker::tryBuiltinValueConstructor(Expr& expr) {
  if (expr.integer != 0 || expr.text.empty()) return false;
  std::string base = expr.text;
  std::vector<std::string> typeArgs;
  const bool generic = splitGenericText(expr.text, base, typeArgs);
  if (base != "some" && base != "none" && base != "ok" && base != "err") return false;
  if (hasUserValueName(base)) return false;
  const bool propagates = expr.propagates;
  auto makeVariant = [&](const std::string& desc, const std::string& variant,
                         std::vector<std::string> labels, std::vector<Expr> args) {
    Expr out;
    out.kind = Expr::Kind::AggregateInit;
    out.text = desc;
    out.labels = std::move(labels);
    out.kids = std::move(args);
    out.type = TypeKind::Struct;
    out.typeName = desc;
    out.propagates = propagates;
    (void)variant;
    return out;
  };
  if (base == "some") {
    if (generic) fail("some 不接受类型参数，直接写 some(值)");
    if (expr.kids.size() != 1) fail("some 需要一个参数：some(值)");
    const std::string payload = exprTypeDesc(expr.kids[0]);
    const std::string desc = syntheticTypeText("Option", {payload});
    ensureSyntheticType(desc);
    std::vector<Expr> kids;
    kids.push_back(valueLongLiteral(1));
    kids.push_back(std::move(expr.kids[0]));
    expr = makeVariant(desc, "Some", {"$tag", "$value"}, std::move(kids));
    return true;
  }
  if (base == "none") {
    if (!generic || typeArgs.size() != 1) fail("none 需要显式类型参数：none[T]()");
    if (!expr.kids.empty()) fail("none[T]() 不接受参数");
    const std::string desc = syntheticTypeText("Option", {typeArgs[0]});
    ensureSyntheticType(desc);
    std::vector<Expr> kids;
    kids.push_back(valueLongLiteral(0));
    expr = makeVariant(desc, "None", {"$tag"}, std::move(kids));
    return true;
  }
  if (base == "ok" || base == "err") {
    if (!generic || typeArgs.size() != 2) {
      fail(base == "ok"
        ? "ok 需要显式类型参数：ok[T, E](值)，或写 Result[T, E]::Ok(值)"
        : "err 需要显式类型参数：err[T, E](错误)，或写 Result[T, E]::Err(错误)");
    }
    if (expr.kids.size() != 1) fail(base + " 需要一个参数");
    const std::string desc = syntheticTypeText("Result", {typeArgs[0], typeArgs[1]});
    ensureSyntheticType(desc);
    const Field* field = findSyntheticField(desc, base == "ok" ? "$value" : "$error");
    if (field == nullptr) fail("Result 合成值类型布局不完整 " + desc);
    if (!fits(expr.kids[0], field->type, field->typeName, field->alt, field->altName, ParamMode::None,
              field->pointee, field->volatilePointee, field->constPointee, field->ptrDepth)) {
      rejectForeignEnum(field->typeName, field->type, expr.kids[0].typeName, expr.kids[0].type);
      fail(base + " 的值类型与 Result 类型参数不匹配");
    }
    std::vector<Expr> kids;
    kids.push_back(valueLongLiteral(base == "ok" ? 1 : 2));
    kids.push_back(std::move(expr.kids[0]));
    expr = makeVariant(desc, base == "ok" ? "Ok" : "Err",
                       {"$tag", base == "ok" ? "$value" : "$error"}, std::move(kids));
    return true;
  }
  return false;
}

bool Checker::tryTupleSubscript(Expr& expr) {
  Expr& base = expr.kids[0];
  Expr& index = expr.kids[1];
  std::string descBase;
  std::vector<std::string> args;
  if (!syntheticValueDesc(base.typeName, descBase, args)) return false;
  if (descBase != "tuple") fail(descBase + " 不支持下标访问（元组请用 tuple[...]）");
  if (!integral(index.type) && index.type != TypeKind::Char) {
    fail("元组下标必须是整数常量");
  }
  const bool direct = index.kind == Expr::Kind::LitInt || index.kind == Expr::Kind::LitChar;
  long long at = 0;
  bool ok = false;
  if (direct) {
    at = index.integer;
    ok = true;
  } else {
    try {
      Expr folded = constantValue(index);
      if (folded.kind == Expr::Kind::LitInt || folded.kind == Expr::Kind::LitChar) {
        at = folded.integer;
        ok = true;
      }
    } catch (const Error&) {
      ok = false;
    }
  }
  if (!ok) fail("元组下标必须是编译期常量（当前只支持常量索引）");
  if (at < 0) fail("元组下标不能为负：" + std::to_string(at));
  if (at >= static_cast<long long>(args.size())) {
    fail("元组下标越界：" + std::to_string(at) + "（长度 " + std::to_string(args.size()) + "）");
  }
  ensureSyntheticType(base.typeName);
  const Field* field = findSyntheticField(base.typeName, "_" + std::to_string(at));
  if (field == nullptr) fail("元组字段缺失 " + std::to_string(at));
  const bool readonly = base.readonly;
  const bool propagates = expr.propagates;
  Expr member = makeCheckedMemberExpr(std::move(base), *field);
  member.readonly = readonly;
  member.propagates = propagates;
  expr = std::move(member);
  return true;
}

void Checker::checkExprValueMethod(Expr& expr) {
  Expr& receiver = expr.kids[0];
  std::string base;
  std::vector<std::string> args;
  if (receiver.type != TypeKind::Struct || !syntheticValueDesc(receiver.typeName, base, args)
    || (base != "Option" && base != "Result")) {
    fail("成员调用对象不是 Option 或 Result 值");
  }
  const std::string desc = receiver.typeName;
  ensureSyntheticType(desc);
  const std::string method = expr.text;
  const std::size_t argc = expr.kids.size() - 1;
  auto predicate = [&](long long tag, const std::string& label) {
    const Field* field = findSyntheticField(desc, "$tag");
    if (field == nullptr) fail("合成值类型布局不完整 " + desc);
    Expr member = makeCheckedMemberExpr(std::move(expr.kids[0]), *field);
    Expr bin;
    bin.kind = Expr::Kind::Binary;
    bin.op = Tok::Eq;
    bin.kids.push_back(std::move(member));
    bin.kids.push_back(valueLongLiteral(tag));
    bin.type = TypeKind::Boolean;
    bin.propagates = expr.propagates;
    (void)label;
    expr = std::move(bin);
  };
  if (base == "Option") {
    if (method == "isSome" || method == "isNone") {
      if (argc != 0) fail("Option::" + method + " 不接受参数");
      predicate(method == "isSome" ? 1 : 0, method);
      return;
    }
    if (method == "unwrapOr") {
      if (argc != 1) fail("Option::unwrapOr 需要一个默认值参数");
      const Field* field = findSyntheticField(desc, "$value");
      if (field == nullptr) fail("Option 合成值类型布局不完整");
      Expr& fallback = expr.kids[1];
      if (!fits(fallback, field->type, field->typeName, field->alt, field->altName, ParamMode::None,
                field->pointee, field->volatilePointee, field->constPointee, field->ptrDepth)) {
        rejectForeignEnum(field->typeName, field->type, fallback.typeName, fallback.type);
        fail("Option::unwrapOr 默认值类型不匹配");
      }
    } else if (method != "unwrap") {
      fail("Option 没有方法 " + method + "（支持 isSome、isNone、unwrapOr、unwrap）");
    } else if (argc != 0) {
      fail("Option::unwrap 不接受参数");
    }
  } else {
    if (method == "isOk" || method == "isErr") {
      if (argc != 0) fail("Result::" + method + " 不接受参数");
      predicate(method == "isOk" ? 1 : 2, method);
      return;
    }
    if (method == "unwrapOr" || method == "unwrapErrOr") {
      if (argc != 1) fail("Result::" + method + " 需要一个默认值参数");
      const Field* field = findSyntheticField(desc, method == "unwrapOr" ? "$value" : "$error");
      if (field == nullptr) fail("Result 合成值类型布局不完整");
      Expr& fallback = expr.kids[1];
      if (!fits(fallback, field->type, field->typeName, field->alt, field->altName, ParamMode::None,
                field->pointee, field->volatilePointee, field->constPointee, field->ptrDepth)) {
        rejectForeignEnum(field->typeName, field->type, fallback.typeName, fallback.type);
        fail("Result::" + method + " 默认值类型不匹配");
      }
    } else if (method != "unwrap" && method != "unwrapErr") {
      fail("Result 没有方法 " + method + "（支持 isOk、isErr、unwrapOr、unwrap、unwrapErrOr、unwrapErr）");
    } else if (argc != 0) {
      fail("Result::" + method + " 不接受参数");
    }
  }
  const int fakeId = requestValueHelper(desc, method);
  const std::size_t pendingIndex = static_cast<std::size_t>(-1000 - fakeId);
  if (pendingIndex >= pendingValueHelpers_.size()) fail("内部值方法助手编号越界");
  const Function& helper = pendingValueHelpers_[pendingIndex].function;
  Expr call;
  call.kind = Expr::Kind::Call;
  call.integer = fakeId;
  call.text = helper.name;
  call.type = helper.ret;
  call.pointee = helper.retPointee;
  call.ptrDepth = helper.retPtrDepth;
  call.volatilePointee = helper.retVolatilePointee;
  call.constPointee = helper.retConstPointee;
  call.typeName = helper.retName;
  call.alt = helper.retAlt;
  call.altName = helper.retAltName;
  call.propagates = expr.propagates;
  call.kids = std::move(expr.kids);
  expr = std::move(call);
}

int Checker::requestValueHelper(const std::string& desc, const std::string& method) {
  const std::string key = desc + "::" + method;
  const auto found = valueHelperIds_.find(key);
  if (found != valueHelperIds_.end()) return found->second;
  std::string base;
  std::vector<std::string> args;
  if (!syntheticValueDesc(desc, base, args)) fail("内部值类型描述不完整 " + desc);
  ensureSyntheticType(desc);
  bool fails = false;
  long long failCode = 0;
  std::string retDesc;
  std::string fallbackDesc;
  std::string returnField;
  bool conditionEqual = true;
  long long conditionTag = 1;
  if (base == "Option") {
    retDesc = args[0];
    returnField = "$value";
    if (method == "unwrapOr") {
      fallbackDesc = args[0];
      conditionEqual = true;
      conditionTag = 1;
    } else if (method == "unwrap") {
      fails = true;
      failCode = 5;
      conditionEqual = false;
      conditionTag = 1;
    } else {
      fail("未知的 Option 方法 " + method);
    }
  } else {
    if (method == "unwrapOr") {
      retDesc = args[0];
      returnField = "$value";
      fallbackDesc = args[0];
      conditionEqual = true;
      conditionTag = 1;
    } else if (method == "unwrap") {
      retDesc = args[0];
      returnField = "$value";
      fails = true;
      failCode = 6;
      conditionEqual = false;
      conditionTag = 1;
    } else if (method == "unwrapErr") {
      retDesc = args[1];
      returnField = "$error";
      fails = true;
      failCode = 7;
      conditionEqual = false;
      conditionTag = 2;
    } else if (method == "unwrapErrOr") {
      retDesc = args[1];
      returnField = "$error";
      fallbackDesc = args[1];
      conditionEqual = true;
      conditionTag = 2;
    } else {
      fail("未知的 Result 方法 " + method);
    }
  }
  if (fails && version_ < 2) {
    fail("Option/Result 的失败取值需要 #VERSION 2（失败值通道只在版本 2 可用）");
  }
  const Function& outer = (*functions_)[static_cast<std::size_t>(self_ >= 0 ? self_ : 0)];
  Function fn;
  fn.fails = fails;
  fn.line = currentLine_ > 0 ? currentLine_ : outer.line;
  fn.origin = outer.origin;
  fn.module = outer.module;
  fn.scope = outer.scope;
  fn.file = outer.file;
  fn.fromHeader = outer.fromHeader;
  fn.ret = TypeKind::None;
  fn.retPointee = TypeKind::None;
  fn.retPtrDepth = 0;
  fn.retAlt = TypeKind::None;
  bool dummyVolatile = false;
  bool dummyConst = false;
  fillValueMetadata(fn.ret, fn.retPointee, fn.retPtrDepth, fn.retAlt, fn.retName, fn.retAltName,
                    dummyVolatile, dummyConst, retDesc);
  fn.retVolatilePointee = false;
  fn.retConstPointee = false;
  Param selfParam;
  selfParam.name = "self";
  selfParam.type = TypeKind::Struct;
  selfParam.typeName = desc;
  fn.params.push_back(std::move(selfParam));
  if (!fallbackDesc.empty()) {
    Param fallback;
    fallback.name = "fallback";
    bool vol = false;
    bool cst = false;
    fillValueMetadata(fallback.type, fallback.pointee, fallback.ptrDepth, fallback.alt,
                      fallback.typeName, fallback.altName, vol, cst, fallbackDesc);
    fallback.volatilePointee = vol;
    fallback.constPointee = cst;
    fn.params.push_back(std::move(fallback));
  }
  Expr condition;
  condition.kind = Expr::Kind::Binary;
  condition.op = conditionEqual ? Tok::Eq : Tok::Ne;
  condition.kids.push_back(valueMember("self", "$tag"));
  condition.kids.push_back(valueLongLiteral(conditionTag));
  Stmt first;
  first.kind = Stmt::Kind::If;
  first.line = fn.line;
  first.expr = std::move(condition);
  if (fails) {
    Expr failCall;
    failCall.kind = Expr::Kind::Call;
    failCall.integer = -4;
    failCall.text = "of";
    failCall.kids.push_back(valueName("fail"));
    failCall.kids.push_back(valueLongLiteral(failCode));
    Stmt thrown;
    thrown.kind = Stmt::Kind::Throw;
    thrown.line = fn.line;
    thrown.expr = std::move(failCall);
    first.body.push_back(std::move(thrown));
  } else {
    Stmt ret;
    ret.kind = Stmt::Kind::Return;
    ret.line = fn.line;
    ret.expr = valueMember("self", returnField);
    first.body.push_back(std::move(ret));
  }
  fn.body.push_back(std::move(first));
  if (!fallbackDesc.empty()) {
    Stmt ret;
    ret.kind = Stmt::Kind::Return;
    ret.line = fn.line;
    ret.expr = valueName("fallback");
    fn.body.push_back(std::move(ret));
  } else {
    Stmt ret;
    ret.kind = Stmt::Kind::Return;
    ret.line = fn.line;
    ret.expr = valueMember("self", returnField);
    fn.body.push_back(std::move(ret));
  }
  for (;;) {
    ++nextValueHelperId_;
    fn.name = "__obr_value_method_" + std::to_string(nextValueHelperId_);
    bool collision = hasFunction(fn.name);
    for (const PendingValueHelper& item : pendingValueHelpers_) {
      if (item.function.name == fn.name) collision = true;
    }
    if (!collision) break;
  }
  const int fakeId = -1000 - static_cast<int>(pendingValueHelpers_.size());
  pendingValueHelperFails_[fakeId] = fails;
  pendingValueHelpers_.push_back(PendingValueHelper{fakeId, std::move(fn)});
  valueHelperIds_[key] = fakeId;
  return fakeId;
}

void Checker::patchPendingHelperExpr(Expr& expr, const std::map<int, int>& mapping) const {
  if (expr.kind == Expr::Kind::Call && expr.integer <= -1000) {
    const auto found = mapping.find(static_cast<int>(expr.integer));
    if (found != mapping.end()) expr.integer = found->second;
  }
  if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
    for (Stmt& stmt : expr.lambda->body) patchPendingHelperStmt(stmt, mapping);
    for (Expr& capture : expr.lambda->captureExprs) patchPendingHelperExpr(capture, mapping);
  }
  for (Expr& kid : expr.kids) patchPendingHelperExpr(kid, mapping);
}

void Checker::patchPendingHelperStmt(Stmt& stmt, const std::map<int, int>& mapping) const {
  patchPendingHelperExpr(stmt.expr, mapping);
  for (Stmt& inner : stmt.body) patchPendingHelperStmt(inner, mapping);
  for (Stmt& inner : stmt.other) patchPendingHelperStmt(inner, mapping);
}

void Checker::appendPendingValueHelpers() {
  if (pendingValueHelpers_.empty()) return;
  const int baseIndex = static_cast<int>(functions_->size());
  std::map<int, int> mapping;
  for (std::size_t index = 0; index < pendingValueHelpers_.size(); index += 1) {
    mapping[pendingValueHelpers_[index].fakeId] = baseIndex + static_cast<int>(index);
  }
  std::vector<PendingValueHelper> items;
  items.swap(pendingValueHelpers_);
  for (PendingValueHelper& item : items) {
    functions_->push_back(std::move(item.function));
  }
  for (Function& fn : *functions_) {
    for (Stmt& stmt : fn.body) patchPendingHelperStmt(stmt, mapping);
  }
  for (std::size_t index = 0; index < items.size(); index += 1) {
    self_ = baseIndex + static_cast<int>(index);
    checkFunction((*functions_)[static_cast<std::size_t>(self_)]);
  }
  self_ = -1;
}

}  // namespace sema
}  // namespace obr
