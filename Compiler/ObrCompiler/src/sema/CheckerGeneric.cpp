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

  void Checker::splitTop(const std::string& text, std::vector<std::string>& out) {
    int depth = 0;
    std::string current;
    for (char ch : text) {
      if (ch == '<' || ch == '[' || ch == '(') depth += 1;
      if (ch == '>' || ch == ']' || ch == ')') depth -= 1;
      if (ch == ',' && depth == 0) {
        out.push_back(current);
        current.clear();
        continue;
      }
      current += ch;
    }
    if (!current.empty()) out.push_back(current);
  }

  bool Checker::splitGenericText(const std::string& text, std::string& base, std::vector<std::string>& args) {
    if (text.empty() || text.back() != '>') return false;
    const std::size_t open = text.find('<');
    if (open == std::string::npos || open == 0) return false;
    base = text.substr(0, open);
    splitTop(text.substr(open + 1, text.size() - open - 2), args);
    return true;
  }

  std::string Checker::substText(const std::string& text, const std::map<std::string, TypeArg>& map) {
    if (text.empty() || map.empty()) return text;
    const auto direct = map.find(text);
    if (direct != map.end()) return direct->second.text;
    if (text.rfind("out ", 0) == 0) return "out " + substText(text.substr(4), map);
    if (text.rfind("ref ", 0) == 0) return "ref " + substText(text.substr(4), map);
    {
      std::string stripped = text;
      bool isConst = false;
      bool isVolatile = false;
      for (;;) {
        if (stripped.rfind("const ", 0) == 0) { isConst = true; stripped = stripped.substr(6); continue; }
        if (stripped.rfind("volatile ", 0) == 0) { isVolatile = true; stripped = stripped.substr(9); continue; }
        break;
      }
      if (isConst || isVolatile) {
        std::string inner = substText(stripped, map);
        for (;;) {
          if (inner.rfind("const ", 0) == 0) { isConst = true; inner = inner.substr(6); continue; }
          if (inner.rfind("volatile ", 0) == 0) { isVolatile = true; inner = inner.substr(9); continue; }
          break;
        }
        const std::string prefix = isConst && isVolatile ? "const volatile "
          : (isConst ? "const " : "volatile ");
        return prefix + inner;
      }
    }
    if (text.size() > 1 && text.back() == '*') return substText(text.substr(0, text.size() - 1), map) + "*";
    if (fnTypeText(text) || closureTypeText(text)) {
      std::vector<std::string> params;
      std::string ret;
      if (fnTypeParts(text, params, ret)) {
        const bool fails = fnTypeFails(text);
        const bool closure = closureTypeText(text);
        std::string out = fails ? "@Fails " : "";
        out += closure ? "closure(" : "fn(";
        for (std::size_t index = 0; index < params.size(); index += 1) {
          if (index > 0) out += ",";
          std::string desc = params[index];
          std::string mode;
          if (desc.rfind("out ", 0) == 0) { mode = "out "; desc = desc.substr(4); }
          else if (desc.rfind("ref ", 0) == 0) { mode = "ref "; desc = desc.substr(4); }
          out += mode + substText(desc, map);
        }
        out += "):" + substText(ret, map);
        return out;
      }
    }
    for (const std::string& word : {std::string("array["), std::string("list["), std::string("set["), std::string("span[")}) {
      if (text.rfind(word, 0) == 0 && text.back() == ']') {
        const std::string inner = text.substr(word.size(), text.size() - word.size() - 1);
        if (word == "array[") {
          std::vector<std::string> parts;
          splitTop(inner, parts);
          if (parts.size() == 2) {
            long long count = 0;
            if (positiveIntText(parts[1], count)) {
              return fixedArrayText(substText(parts[0], map), count);
            }
            /* 非定长写法（如 array[T,N] 里 T 替换成带逗号的类型仍是第二个逗号）交给原样拼接。 */
            return word + substText(inner, map) + "]";
          }
        }
        return word + substText(inner, map) + "]";
      }
    }
    if (text.rfind("map[", 0) == 0 && text.back() == ']') {
      std::vector<std::string> parts;
      splitTop(text.substr(4, text.size() - 5), parts);
      if (parts.size() == 2) return "map[" + substText(parts[0], map) + "," + substText(parts[1], map) + "]";
    }
    {
      int frac = 0;
      if (splitFixedTypeText(text, frac)) return fixedTypeText(frac);
      std::string velem;
      long long vcount = 0;
      if (splitVectorTypeText(text, velem, vcount)) {
        return vectorTypeText(substText(velem, map), vcount);
      }
    }
    std::string base;
    std::vector<std::string> args;
    if (splitGenericText(text, base, args)) {
      std::string out = base + "<";
      for (std::size_t index = 0; index < args.size(); index += 1) {
        if (index > 0) out += ",";
        out += substText(args[index], map);
      }
      return out + ">";
    }
    return text;
  }

  Checker::TypeArg Checker::typeArgFromText(const std::string& text) {
    TypeArg arg;
    arg.text = text;
    if (text.empty()) fail("泛型实参是空类型");
    {
      std::string stripped = text;
      for (;;) {
        if (stripped.rfind("const ", 0) == 0) { arg.constPointee = true; stripped = stripped.substr(6); continue; }
        if (stripped.rfind("volatile ", 0) == 0) { arg.volatilePointee = true; stripped = stripped.substr(9); continue; }
        break;
      }
      if (stripped != text) {
        TypeArg inner = typeArgFromText(stripped);
        inner.text = text;
        inner.volatilePointee = inner.volatilePointee || arg.volatilePointee;
        inner.constPointee = inner.constPointee || arg.constPointee;
        return inner;
      }
    }
    {
    int frac = 0;
    if (splitFixedTypeText(text, frac)) {
      arg.kind = TypeKind::Fixed;
      arg.typeName = fixedTypeText(frac);
      arg.pointee = TypeKind::None;
      return arg;
    }
    std::string velem;
    long long vcount = 0;
    if (splitVectorTypeText(text, velem, vcount)) {
      arg.kind = TypeKind::Vector;
      arg.typeName = vectorTypeText(velem, vcount);
      arg.pointee = kindOfName(velem);
      return arg;
    }
  }
  for (const std::string& word : {std::string("array["), std::string("list["), std::string("set["), std::string("span[")}) {
      if (text.rfind(word, 0) == 0 && text.back() == ']') {
        if (word == "array[") {
          std::string elem;
          long long count = 0;
          if (splitFixedArrayText(text, elem, count)) {
            arg.kind = TypeKind::FixedArray;
            arg.typeName = text;
            arg.pointee = kindOfName(elem);
            return arg;
          }
          arg.kind = TypeKind::Array;
        } else if (word == "list[") arg.kind = TypeKind::List;
        else if (word == "set[") arg.kind = TypeKind::Set;
        else arg.kind = TypeKind::Span;
        arg.typeName = text.substr(word.size(), text.size() - word.size() - 1);
        arg.pointee = kindOfName(arg.typeName);
        return arg;
      }
    }
    if (text.rfind("map[", 0) == 0 && text.back() == ']') {
      std::vector<std::string> parts;
      splitTop(text.substr(4, text.size() - 5), parts);
      if (parts.size() != 2) fail("map 实参要写成 map[键, 值]");
      arg.kind = TypeKind::Map;
      arg.typeName = parts[0];
      arg.altName = parts[1];
      arg.pointee = kindOfName(arg.typeName);
      arg.alt = kindOfName(arg.altName);
      return arg;
    }
    if (text.size() > 1 && text.back() == '*') {
      int stars = 0;
      std::size_t cut = text.size();
      while (cut > 0 && text[cut - 1] == '*') { stars += 1; cut -= 1; }
      const std::string baseText = text.substr(0, cut);
      if (baseText.empty()) fail("泛型实参指针缺少目标类型");
      arg.kind = TypeKind::Ptr;
      arg.ptrDepth = stars;
      {
        int fixedFrac = 0;
        std::string vecElem;
        long long vecCount = 0;
        if (splitFixedTypeText(baseText, fixedFrac)) {
          arg.pointee = TypeKind::Fixed;
          arg.typeName = fixedTypeText(fixedFrac);
          validatePointer(arg.kind, arg.pointee, arg.typeName, arg.ptrDepth);
          return arg;
        }
        if (splitVectorTypeText(baseText, vecElem, vecCount)) {
          fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
        }
      }
      if (builtinTypeWord(baseText)) {
        if (baseText == "void") fail("不能指向 void");
        arg.pointee = kindOfName(baseText);
        arg.typeName.clear();
      } else if (findClass(baseText) != nullptr) {
        fail("类名本身就是指针 " + baseText);
      } else if (findInterface(baseText) != nullptr) {
        fail("接口本身就是引用，不能再写 *");
      } else if (findStruct(baseText) != nullptr) {
        arg.pointee = TypeKind::Struct;
        arg.typeName = baseText;
      } else if (findUnion(baseText) != nullptr) {
        arg.pointee = TypeKind::Union;
        arg.typeName = baseText;
      } else if (findEnum(baseText) != nullptr) {
        arg.pointee = findEnum(baseText)->underlying;
        arg.typeName = baseText;
      } else {
        arg.pointee = TypeKind::Void;
        arg.typeName = baseText;
      }
      validatePointer(arg.kind, arg.pointee, arg.typeName, arg.ptrDepth);
      return arg;
    }
    arg.pointee = TypeKind::None;
    arg.alt = TypeKind::None;
    arg.altName.clear();
    if (findInterface(text) != nullptr) {
      arg.kind = TypeKind::Interface;
      arg.typeName = text;
      return arg;
    }
    arg.kind = kindOfName(text);
    arg.typeName = text;
    /* 内置标量的常规解析形态是 typeName 为空；留着会让签名比较对不上手写的 int v。 */
    if (findEnum(text) == nullptr && findClass(text) == nullptr && findStruct(text) == nullptr
      && findUnion(text) == nullptr && arg.kind != TypeKind::Ptr && arg.kind != TypeKind::Struct
      && arg.kind != TypeKind::Union && arg.kind != TypeKind::Fn && arg.kind != TypeKind::Closure
      && arg.kind != TypeKind::Fixed && arg.kind != TypeKind::Vector) {
      arg.typeName.clear();
    }
    return arg;
  }

  void Checker::substDesc(TypeKind& kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt, std::string& typeName, std::string& altName,
                          const std::map<std::string, TypeArg>& map, bool* volatilePointee, bool* constPointee) {
    if (map.empty()) return;
    if (kind == TypeKind::Array || kind == TypeKind::FixedArray || kind == TypeKind::List
      || kind == TypeKind::Set || kind == TypeKind::Map || kind == TypeKind::Span
      || kind == TypeKind::Fixed || kind == TypeKind::Vector) {
      if (!typeName.empty()) typeName = substText(typeName, map);
      if (!altName.empty()) altName = substText(altName, map);
      if (kind == TypeKind::FixedArray) {
        std::string elem;
        long long count = 0;
        if (splitFixedArrayText(typeName, elem, count)) pointee = kindOfName(elem);
      }
      if (kind == TypeKind::Vector) {
        std::string elem;
        long long count = 0;
        if (splitVectorTypeText(typeName, elem, count)) pointee = kindOfName(elem);
      }
      if (kind == TypeKind::Fixed) {
        int frac = 0;
        if (splitFixedTypeText(typeName, frac)) typeName = fixedTypeText(frac);
      }
      return;
    }
    if (kind == TypeKind::Ptr && ptrDepth < 1) ptrDepth = 1;
    if (!typeName.empty()) {
      const auto found = map.find(typeName);
      if (found != map.end()) {
        const TypeArg& arg = found->second;
        if (kind == TypeKind::Ptr) {
          if (arg.kind == TypeKind::Ptr && arg.pointee == TypeKind::None && !arg.typeName.empty()
            && findClass(arg.typeName) != nullptr) {
            fail("类名本身就是指针 " + arg.typeName);
          }
          if (arg.kind == TypeKind::Interface) fail("接口本身就是引用，不能再写 *");
          if (collection(arg.kind) || arg.kind == TypeKind::Span || arg.kind == TypeKind::Fn
            || arg.kind == TypeKind::Closure || arg.kind == TypeKind::FixedArray
            || arg.kind == TypeKind::Vector) {
            if (arg.kind == TypeKind::Vector) fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
            fail("集合/函数已经是引用，不能再写 *");
          }
          const int templateDepth = ptrDepth > 1 ? ptrDepth : 1;
          if (arg.kind == TypeKind::Ptr) {
            const int argDepth = arg.ptrDepth > 1 ? arg.ptrDepth : 1;
            kind = TypeKind::Ptr;
            ptrDepth = templateDepth + argDepth;
            pointee = arg.pointee;
            typeName = arg.typeName;
            if (volatilePointee != nullptr) *volatilePointee = *volatilePointee || arg.volatilePointee;
            if (constPointee != nullptr) *constPointee = *constPointee || arg.constPointee;
          } else {
            kind = TypeKind::Ptr;
            ptrDepth = templateDepth;
            pointee = arg.kind;
            typeName = arg.typeName;
          }
          validatePointer(kind, pointee, typeName, ptrDepth);
          return;
        }
        kind = arg.kind;
        pointee = arg.pointee;
        ptrDepth = arg.ptrDepth;
        alt = arg.alt;
        typeName = arg.typeName;
        altName = arg.altName;
        if (volatilePointee != nullptr) *volatilePointee = arg.volatilePointee;
        if (constPointee != nullptr) *constPointee = arg.constPointee;
        return;
      }
      typeName = substText(typeName, map);
    }
    if (!altName.empty()) altName = substText(altName, map);
    if (kind == TypeKind::Ptr && ptrDepth < 1) ptrDepth = 1;
  }

  void Checker::substExpr(Expr& expr, const std::map<std::string, TypeArg>& map) {
    /* M-A：布局内建节点的类型实参走专用替换（`T*` 保留星号）；节点自身的名字（text）不替换。 */
    const bool builtin = layoutBuiltinCall(expr);
    if (builtin) substLayoutBuiltin(expr, map);
    else substDesc(expr.type, expr.pointee, expr.ptrDepth, expr.alt, expr.typeName, expr.altName, map,
                   &expr.volatilePointee, &expr.constPointee);
    if ((expr.kind == Expr::Kind::New || expr.kind == Expr::Kind::Call) && !builtin) {
      if (!expr.text.empty()) expr.text = substText(expr.text, map);
    }
    if (expr.kind == Expr::Kind::Lambda && expr.lambda != nullptr) {
      auto copy = std::make_shared<LambdaDef>(*expr.lambda);
      copy->signature.clear();
      copy->functionIndex = -1;
      for (Param& param : copy->params) {
        substDesc(param.type, param.pointee, param.ptrDepth, param.alt, param.typeName, param.altName, map,
                  &param.volatilePointee, &param.constPointee);
      }
      substDesc(copy->ret, copy->retPointee, copy->retPtrDepth, copy->retAlt, copy->retName, copy->retAltName, map,
                &copy->retVolatilePointee, &copy->retConstPointee);
      for (ClosureCapture& capture : copy->captures) {
        substDesc(capture.type, capture.pointee, capture.ptrDepth, capture.alt, capture.typeName, capture.altName, map,
                  &capture.volatilePointee, &capture.constPointee);
      }
      for (Expr& captureExpr : copy->captureExprs) substExpr(captureExpr, map);
      for (Stmt& stmt : copy->body) substStmt(stmt, map);
      expr.lambda = std::move(copy);
    }
    for (Expr& kid : expr.kids) substExpr(kid, map);
  }

  void Checker::substLayoutBuiltin(Expr& expr, const std::map<std::string, TypeArg>& map) {
    /* 布局内建的类型实参随泛型实参替换，实例化后求值（布局已知）。`T*` / `T**` 保留层数并可与
       指针实参继续组合；offsetof 的字段名（labels）是名字不是类型，不替换。 */
    if (expr.type == TypeKind::Ptr && expr.ptrDepth < 1) expr.ptrDepth = 1;
    const bool pointerToParam = expr.type == TypeKind::Ptr && !expr.typeName.empty()
      && map.find(expr.typeName) != map.end();
    if (!pointerToParam) {
      substDesc(expr.type, expr.pointee, expr.ptrDepth, expr.alt, expr.typeName, expr.altName, map,
                &expr.volatilePointee, &expr.constPointee);
      return;
    }
    const auto found = map.find(expr.typeName);
    const TypeArg& arg = found->second;
    if (arg.kind == TypeKind::Ptr && arg.pointee == TypeKind::None && !arg.typeName.empty()
      && findClass(arg.typeName) != nullptr) {
      fail("类名本身就是指针 " + arg.typeName);
    }
    if (arg.kind == TypeKind::Interface) fail("接口本身就是引用，不能再写 *");
    if (collection(arg.kind) || arg.kind == TypeKind::Span || arg.kind == TypeKind::Fn
      || arg.kind == TypeKind::Closure || arg.kind == TypeKind::FixedArray
      || arg.kind == TypeKind::Vector) {
      if (arg.kind == TypeKind::Vector) fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
      fail("集合/函数已经是引用，不能再写 *");
    }
    const int templateDepth = expr.ptrDepth > 1 ? expr.ptrDepth : 1;
    expr.alt = TypeKind::None;
    expr.altName.clear();
    expr.type = TypeKind::Ptr;
    int resultDepth = templateDepth;
    if (arg.kind == TypeKind::Ptr) {
      const int argDepth = arg.ptrDepth > 1 ? arg.ptrDepth : 1;
      resultDepth = templateDepth + argDepth;
      expr.pointee = arg.pointee;
      expr.typeName = arg.typeName;
      expr.volatilePointee = expr.volatilePointee || arg.volatilePointee;
      expr.constPointee = expr.constPointee || arg.constPointee;
    } else {
      expr.pointee = arg.kind;
      expr.typeName = arg.typeName;
    }
    expr.ptrDepth = resultDepth;
    validatePointer(expr.type, expr.pointee, expr.typeName, expr.ptrDepth);
  }

  void Checker::substStmt(Stmt& stmt, const std::map<std::string, TypeArg>& map) {
    substDesc(stmt.type, stmt.pointee, stmt.ptrDepth, stmt.alt, stmt.typeName, stmt.altName, map,
              &stmt.volatilePointee, &stmt.constPointee);
    substExpr(stmt.expr, map);
    for (Stmt& inner : stmt.body) substStmt(inner, map);
    for (Stmt& inner : stmt.other) substStmt(inner, map);
  }

  void Checker::substFunction(Function& fn, const std::map<std::string, TypeArg>& map) {
    substDesc(fn.ret, fn.retPointee, fn.retPtrDepth, fn.retAlt, fn.retName, fn.retAltName, map,
              &fn.retVolatilePointee, &fn.retConstPointee);
    for (Param& param : fn.params) {
      substDesc(param.type, param.pointee, param.ptrDepth, param.alt, param.typeName, param.altName, map,
                &param.volatilePointee, &param.constPointee);
    }
    for (Stmt& stmt : fn.body) substStmt(stmt, map);
  }

  void Checker::collectRequestText(const std::string& text, std::vector<std::string>& out) {
    for (std::size_t i = 0; i < text.size(); i += 1) {
      if (text[i] != '<') continue;
      std::size_t start = i;
      while (start > 0 && (std::isalnum(static_cast<unsigned char>(text[start - 1])) || text[start - 1] == '_' || text[start - 1] == ':')) {
        start -= 1;
      }
      if (start == i) continue;
      int depth = 0;
      std::size_t end = i;
      for (; end < text.size(); end += 1) {
        if (text[end] == '<') depth += 1;
        else if (text[end] == '>') {
          depth -= 1;
          if (depth == 0) break;
        }
      }
      if (end >= text.size()) return;
      out.push_back(text.substr(start, end - start + 1));
      collectRequestText(text.substr(i + 1, end - i - 1), out);
      i = end;
    }
  }

  bool Checker::requestWanted(const std::string& request) {
    const std::size_t pos = request.find('<');
    const std::string base = request.substr(0, pos);
    /* 每种解释各自判重：谁还缺实例，请求就还要做。 */
    for (const ClassDecl& decl : *classTemplates_) {
      if (decl.name == base && findClass(request) == nullptr) return true;
    }
    for (const InterfaceDecl& decl : *interfaceTemplates_) {
      if (decl.name == base && findInterface(request) == nullptr) return true;
    }
    for (const Function& tpl : *functionTemplates_) {
      if (tpl.owner.empty()) {
        if (tpl.name == base && !hasFunction(request)) return true;
        continue;
      }
      /* 方法模板（缺口 5）：请求是方法短名；实例名是 类::短名<实参>。 */
      if (tpl.typeParams.empty() || shortFunctionName(tpl.name) != base) continue;
      if (findClass(tpl.owner) == nullptr) continue;
      if (!hasFunction(tpl.owner + "::" + request)) return true;
    }
    return false;
  }

  bool Checker::hasFunction(const std::string& name) const {
    for (const Function& fn : *functions_) {
      if (fn.name == name) return true;
    }
    return false;
  }

  void Checker::instantiateAll() {    for (int guard = 0; guard < 100000; guard += 1) {
      std::string request;
      std::vector<std::string> texts;
      collectInstanceTexts(texts);
      std::vector<std::string> requests;
      for (const std::string& text : texts) {
        if (!text.empty() && text.find('<') != std::string::npos) collectRequestText(text, requests);
      }
      /* 名字短的先做：内层实例先于外层（`Pair<int,Pair<int,int>>` 里的 `Pair<int,int>`）。 */
      std::sort(requests.begin(), requests.end(), [](const std::string& a, const std::string& b) {
        return a.size() < b.size();
      });
      for (const std::string& candidate : requests) {
        if (requestWanted(candidate)) {
          request = candidate;
          break;
        }
      }
      if (request.empty()) break;
      const std::size_t pos = request.find('<');
      const std::string base = request.substr(0, pos);
      std::vector<std::string> argTexts;
      splitTop(request.substr(pos + 1, request.size() - pos - 2), argTexts);
      std::map<std::string, TypeArg> map;
      int made = 0;
      int sawWrongArity = 0;
      const ClassDecl* classTemplate = nullptr;
      for (const ClassDecl& decl : *classTemplates_) {
        if (decl.name == base) classTemplate = &decl;
      }
      if (classTemplate != nullptr && findClass(request) == nullptr) {
        if (argTexts.size() != classTemplate->typeParams.size()) fail("泛型实参数量不对 " + request);
        for (std::size_t index = 0; index < argTexts.size(); index += 1) {
          map[classTemplate->typeParams[index]] = typeArgFromText(argTexts[index]);
        }
        checkBounds(classTemplate->typeParams, classTemplate->typeParamBounds, map, request);
        /* 模板自身的名字也指向实例（this 参数、自引用类型都靠它）。 */
        TypeArg self;
        self.kind = TypeKind::None;
        self.typeName = request;
        self.text = request;
        map[base] = self;
        ClassDecl inst = *classTemplate;
        inst.name = request;
        inst.base = substText(inst.base, map);
        for (std::string& name : inst.interfaces) name = substText(name, map);
        inst.typeParams.clear();
        inst.typeParamBounds.clear();
        for (Field& field : inst.fields) {
          substDesc(field.type, field.pointee, field.ptrDepth, field.alt, field.typeName, field.altName, map,
                    &field.volatilePointee, &field.constPointee);
        }
        std::vector<Function> newTemplates;
        for (const Function& fn : *functionTemplates_) {
          if (fn.owner != base) continue;
          Function copy = fn;
          copy.owner = request;
          /* 构造按 Class::Class 约定命名：实例的构造是 pkg::Stack<int>::Stack<int>。 */
          copy.name = request + "::" + (isConstructor(fn) ? shortFunctionName(request) : shortFunctionName(fn.name));
          substFunction(copy, map);
          if (!fn.typeParams.empty()) {
            /* 方法自有类型参数（缺口 5）：实例的方法仍是模板，等方法级请求再单态化。 */
            newTemplates.push_back(copy);
          } else {
            functions_->push_back(copy);
            pending_.push_back(static_cast<int>(functions_->size()) - 1);
          }
        }
        for (Function& fn : newTemplates) functionTemplates_->push_back(std::move(fn));
        classes_->push_back(inst);
        made += 1;
      }
      for (const Function& tpl : *functionTemplates_) {
        if (tpl.name != base || !tpl.owner.empty()) continue;
        if (hasFunction(request)) continue;
        if (argTexts.size() != tpl.typeParams.size()) {
          sawWrongArity += 1;
          continue;
        }
        std::map<std::string, TypeArg> fmap;
        for (std::size_t index = 0; index < argTexts.size(); index += 1) {
          fmap[tpl.typeParams[index]] = typeArgFromText(argTexts[index]);
        }
        checkBounds(tpl.typeParams, tpl.typeParamBounds, fmap, request);
        TypeArg self;
        self.kind = TypeKind::None;
        self.typeName = request;
        self.text = request;
        fmap[base] = self;
        Function copy = tpl;
        copy.name = request;
        copy.typeParams.clear();
        copy.typeParamBounds.clear();
        substFunction(copy, fmap);
        functions_->push_back(copy);
        pending_.push_back(static_cast<int>(functions_->size()) - 1);
        made += 1;
      }
      /* 泛型接口（缺口 5）：interface I[T] → I<int>，方法签名按实参替换。 */
      for (const InterfaceDecl& tpl : *interfaceTemplates_) {
        if (tpl.name != base) continue;
        if (findInterface(request) != nullptr) continue;
        if (argTexts.size() != tpl.typeParams.size()) {
          sawWrongArity += 1;
          continue;
        }
        std::map<std::string, TypeArg> imap;
        for (std::size_t index = 0; index < argTexts.size(); index += 1) {
          imap[tpl.typeParams[index]] = typeArgFromText(argTexts[index]);
        }
        checkBounds(tpl.typeParams, tpl.typeParamBounds, imap, request);
        InterfaceDecl inst = tpl;
        inst.name = request;
        inst.typeParams.clear();
        inst.typeParamBounds.clear();
        for (Function& method : inst.methods) {
          method.owner = request;
          method.name = request + "::" + shortFunctionName(method.name);
          substFunction(method, imap);
        }
        interfaces_->push_back(inst);
        made += 1;
      }
      /* 方法模板（缺口 5）：类方法 deRfun f[T](...)，请求是方法短名，逐 owner 实例化。
         不同类的同名方法参数个数可以不同：按个数匹配，全都不匹配才报实参数量不对。 */
      {
        std::vector<Function> newMethods;
        for (const Function& tpl : *functionTemplates_) {
          if (tpl.typeParams.empty() || tpl.owner.empty()) continue;
          if (shortFunctionName(tpl.name) != base) continue;
          if (findClass(tpl.owner) == nullptr) continue;
          const std::string instanceName = tpl.owner + "::" + request;
          if (hasFunction(instanceName)) continue;
          if (argTexts.size() != tpl.typeParams.size()) {
            sawWrongArity += 1;
            continue;
          }
          std::map<std::string, TypeArg> mmap;
          for (std::size_t index = 0; index < argTexts.size(); index += 1) {
            mmap[tpl.typeParams[index]] = typeArgFromText(argTexts[index]);
          }
          checkBounds(tpl.typeParams, tpl.typeParamBounds, mmap, request);
          Function copy = tpl;
          copy.name = instanceName;
          copy.typeParams.clear();
          copy.typeParamBounds.clear();
          substFunction(copy, mmap);
          newMethods.push_back(std::move(copy));
          made += 1;
        }
        for (Function& fn : newMethods) {
          functions_->push_back(std::move(fn));
          pending_.push_back(static_cast<int>(functions_->size()) - 1);
        }
      }
      /* 一个实例都没做成、又确实有同名模板：实参个数不对。 */
      if (made == 0 && sawWrongArity > 0) fail("泛型实参数量不对 " + request);
    }
    linkClones();
    return;
    fail("泛型实例化层次太深");
  }

  void Checker::collectInstanceTexts(std::vector<std::string>& texts) {      for (const ClassDecl& decl : *classes_) {
        texts.push_back(decl.base);
        for (const std::string& name : decl.interfaces) texts.push_back(name);
        for (const Field& field : decl.fields) {
          texts.push_back(field.typeName);
          texts.push_back(field.altName);
        }
      }
      for (const InterfaceDecl& decl : *interfaces_) {
        for (const Function& method : decl.methods) {
          texts.push_back(method.retName);
          for (const Param& param : method.params) texts.push_back(param.typeName);
        }
      }
      for (const Function& fn : *functions_) {
        texts.push_back(fn.retName);
        texts.push_back(fn.retAltName);
        for (const Param& param : fn.params) {
          texts.push_back(param.typeName);
          texts.push_back(param.altName);
        }
        std::vector<const Stmt*> stack;
        for (const Stmt& stmt : fn.body) stack.push_back(&stmt);
        while (!stack.empty()) {
          const Stmt* stmt = stack.back();
          stack.pop_back();
          texts.push_back(stmt->typeName);
          texts.push_back(stmt->altName);
          std::vector<const Expr*> exprs;
          exprs.push_back(&stmt->expr);
          for (const Stmt& inner : stmt->body) stack.push_back(&inner);
          for (const Stmt& inner : stmt->other) stack.push_back(&inner);
          while (!exprs.empty()) {
            const Expr* expr = exprs.back();
            exprs.pop_back();
            texts.push_back(expr->typeName);
            texts.push_back(expr->altName);
            if (expr->kind == Expr::Kind::New || expr->kind == Expr::Kind::Call) texts.push_back(expr->text);
            if (expr->kind == Expr::Kind::Lambda && expr->lambda != nullptr) {
              texts.push_back(expr->lambda->retName);
              texts.push_back(expr->lambda->retAltName);
              for (const Param& param : expr->lambda->params) {
                texts.push_back(param.typeName);
                texts.push_back(param.altName);
              }
              for (const Stmt& inner : expr->lambda->body) stack.push_back(&inner);
              for (const Expr& capture : expr->lambda->captureExprs) exprs.push_back(&capture);
            }
            for (const Expr& kid : expr->kids) exprs.push_back(&kid);
          }
        }
      }
}

  void Checker::linkClones() {
    if (pending_.empty()) return;
    std::set<int> pendingSet(pending_.begin(), pending_.end());
    const int total = static_cast<int>(functions_->size());
    for (const int ci : pending_) {
      Function& clone = (*functions_)[static_cast<std::size_t>(ci)];
      std::set<int> visible;
      for (int j = 0; j < total; j += 1) {
        if (j == ci) continue;
        const Function& other = (*functions_)[static_cast<std::size_t>(j)];
        if (other.origin != clone.origin) continue;
        visible.insert(j);
        if (pendingSet.find(j) == pendingSet.end()) {
          (*functions_)[static_cast<std::size_t>(j)].visible.push_back(ci);
        }
      }
      for (int j = 0; j < total; j += 1) {
        if (j == ci || pendingSet.find(j) != pendingSet.end()) continue;
        const Function& other = (*functions_)[static_cast<std::size_t>(j)];
        if (other.origin != clone.origin) continue;
        for (const int v : other.visible) {
          if ((*functions_)[static_cast<std::size_t>(v)].origin != clone.origin) visible.insert(v);
        }
      }
      clone.visible.assign(visible.begin(), visible.end());
    }
    for (const int ci : pending_) {
      for (const int cj : pending_) {
        if (ci == cj) continue;
        Function& clone = (*functions_)[static_cast<std::size_t>(ci)];
        const Function& other = (*functions_)[static_cast<std::size_t>(cj)];
        if (other.origin != clone.origin) continue;
        bool present = false;
        for (const int v : clone.visible) {
          if (v == cj) present = true;
        }
        if (!present) clone.visible.push_back(cj);
      }
    }
    pending_.clear();
  }

}  // namespace sema
}  // namespace obr
