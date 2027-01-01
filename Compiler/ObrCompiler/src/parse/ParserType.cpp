#include "ParserImpl.hpp"

#include "../Diagnostic.hpp"
#include "../type/Type.hpp"

#include <initializer_list>
#include <string>
#include <utility>
#include <vector>

namespace obr {
namespace parse {

  Parser::ParsedType Parser::parseCollection() {
    const std::string which = take().text;
    expect(Tok::LBracket, "集合缺少 [");
    const ParsedType elem = parseType();
    ParsedType value;
    long long fixedCount = 0;
    bool fixed = false;
    if (which == "map") {
      expect(Tok::Comma, "map 要写成 map[键, 值]");
      value = parseType();
    } else if (which == "array" && eat(Tok::Comma)) {
      /* 方向 A：array[T, N] 是内联定长数组值类型；N 是正整数整数字面量。
         array[T]（不带逗号）保持堆集合原语义。 */
      if (check(Tok::Minus) || check(Tok::Plus)) fail("array 长度必须是正整数常量");
      if (!check(Tok::Int)) fail("array 长度必须是正整数常量");
      const Token length = take();
      if (length.integer <= 0) fail("array 长度必须是正整数常量");
      if (eat(Tok::Comma)) fail("array 只接受 array[T] 或 array[T, N]；多维请写成嵌套 array[array[T, M], N]");
      fixedCount = length.integer;
      fixed = true;
    }
    expect(Tok::RBracket, "集合缺少 ]");
    if (check(Tok::Star) || check(Tok::Pow)) {
      if (fixed) fail("定长数组是内联值类型，不能写 *（要取首元素地址请写 &a[0]）");
      fail("集合已经是引用");
    }
    ParsedType parsed;
    if (fixed) {
      parsed.kind = TypeKind::FixedArray;
      parsed.pointee = elem.kind;
      parsed.typeName = fixedArrayText(describe(elem), fixedCount);
      if (parsed.typeName.empty()) fail("集合缺少元素类型");
      return parsed;
    }
    if (which == "array") parsed.kind = TypeKind::Array;
    else if (which == "list") parsed.kind = TypeKind::List;
    else if (which == "set") parsed.kind = TypeKind::Set;
    else parsed.kind = TypeKind::Map;
    parsed.pointee = elem.kind;
    parsed.typeName = describe(elem);
    parsed.alt = value.kind;
    parsed.altName = which == "map" ? describe(value) : "";
    if (parsed.typeName.empty() || (which == "map" && parsed.altName.empty())) fail("集合缺少元素类型");
    return parsed;
  }

  /* M-B：span[元素] 是两字切片值类型（元素字节地址 + 元素个数）。类型位置识别 span[T]；
     裸 span(...) 调用保持现状（obr::ui::span / obr::text::span 不受影响）。
     进来时 span 字已吃掉，当前位置是 [。 */
  /* 批次 3B：fixed[F] 定点标量类型；F 是非负整数常量（范围由 Sema 带定位校验）。 */
  Parser::ParsedType Parser::parseFixedType() {
    expect(Tok::LBracket, "fixed 缺少 [");
    if (check(Tok::Minus) || check(Tok::Plus)) fail("fixed 小数位数必须是非负整数常量");
    if (!check(Tok::Int)) fail("fixed 小数位数必须是非负整数常量，要写 fixed[F]");
    const Token token = take();
    if (!token.text.empty()) fail("fixed 小数位数必须是不带后缀的整数常量");
    if (token.integer < 0 || token.integer > 1000000) fail("fixed 小数位数超出范围");
    expect(Tok::RBracket, "fixed 缺少 ]");
    ParsedType parsed;
    parsed.kind = TypeKind::Fixed;
    parsed.typeName = fixedTypeText(static_cast<int>(token.integer));
    return parsed;
  }

  /* 批次 3B：vector[T, N] 向量值类型；T 是固定宽度标量类型，N 是正整数常量。 */
  Parser::ParsedType Parser::parseVectorType() {
    expect(Tok::LBracket, "vector 缺少 [");
    const ParsedType elem = parseType();
    expect(Tok::Comma, "vector 要写成 vector[T, N]");
    if (check(Tok::Minus) || check(Tok::Plus)) fail("vector 长度必须是正整数常量");
    if (!check(Tok::Int)) fail("vector 长度必须是正整数常量，要写 vector[T, N]");
    const Token length = take();
    if (!length.text.empty()) fail("vector 长度必须是不带后缀的整数常量");
    if (length.integer <= 0) fail("vector 长度必须是正整数常量");
    if (eat(Tok::Comma)) fail("vector 只接受 vector[T, N] 两个类型实参");
    expect(Tok::RBracket, "vector 缺少 ]");
    const std::string elemText = describe(elem);
    if (elemText.empty()) fail("vector 缺少元素类型");
    ParsedType parsed;
    parsed.kind = TypeKind::Vector;
    parsed.pointee = elem.kind;
    parsed.typeName = vectorTypeText(elemText, length.integer);
    return parsed;
  }

  Parser::ParsedType Parser::parseSpan() {
    expect(Tok::LBracket, "span 缺少 [");
    const ParsedType elem = parseType();
    expect(Tok::RBracket, "span 缺少 ]");
    if (check(Tok::Star) || check(Tok::Pow)) fail("span 已经是引用");
    ParsedType parsed;
    parsed.kind = TypeKind::Span;
    parsed.pointee = elem.kind;
    parsed.typeName = describe(elem);
    if (parsed.typeName.empty()) fail("span 缺少元素类型");
    return parsed;
  }

  /* 批次 3A：tuple/Option/Result 的方括号实参；内部规范描述使用尖括号。
     这里只验证个数与非空类型，具体能用哪些元素类型由 Sema 带定位检查。 */
  Parser::ParsedType Parser::parseSynthetic(const std::string& base) {
    expect(Tok::LBracket, base + " 缺少 [");
    if (check(Tok::RBracket)) fail(base + " 缺少类型参数");
    std::vector<ParsedType> args;
    for (;;) {
      if (check(Tok::Comma)) fail(base + " 的类型参数不能为空");
      args.push_back(parseType());
      if (!eat(Tok::Comma)) break;
      if (check(Tok::RBracket)) fail(base + " 的类型参数不能为空");
    }
    expect(Tok::RBracket, base + " 缺少 ]");
    if (base == "tuple" && args.size() < 2) fail("tuple 至少需要两个元素类型");
    if (base == "Option" && args.size() != 1) fail("Option 需要且只接受一个类型参数");
    if (base == "Result" && args.size() != 2) fail("Result 需要且只接受两个类型参数（T, E）");
    if (base == "complex" && args.size() != 1) fail("complex 需要且只接受一个类型参数（T）");
    std::vector<std::string> texts;
    for (const ParsedType& arg : args) texts.push_back(describe(arg));
    ParsedType parsed;
    parsed.kind = base == "complex" ? TypeKind::Struct : TypeKind::None;
    parsed.typeName = syntheticTypeText(base, texts);
    if (parsed.typeName.empty()) fail(base + " 缺少类型参数");
    return parsed;
  }

  /* M-F：函数指针类型。语法 `fn(参数表): 返回`，可失败形 `@Fails fn(...)`。
     参数可带 out/ref 修饰词（取 out/ref 形参函数的地址时签名保留修饰词）。
     签名文本是规范形（逗号分隔、无空格），参与赋值/重载/接口比对与 mangling。 */
  Parser::ParsedType Parser::parseFn() {
    bool fails = false;
    if (eat(Tok::At)) {
      if (!check(Tok::Ident) || peek().text != "Fails") fail("类型位的 @ 只接受 @Fails fn(...) 或 @Fails closure(...)");
      take();
      fails = true;
    }
    const bool closure = check(Tok::Closure);
    if (!closure) expect(Tok::Fn, "缺少 fn 或 closure");
    else take();
    const std::string keyword = closure ? "closure" : "fn";
    expect(Tok::LParen, keyword + " 类型缺少 (");
    std::string text = (fails ? "@Fails " : "") + keyword + "(";
    if (!check(Tok::RParen)) {
      do {
        if (text.back() != '(') text += ",";
        const ParamMode mode = takeParamModifier();
        if (mode == ParamMode::Out) text += "out ";
        else if (mode == ParamMode::Ref) text += "ref ";
        const ParsedType param = parseType();
        if (param.kind == TypeKind::Void) fail(keyword + " 类型的参数不能是 void");
        text += describe(param);
      } while (eat(Tok::Comma));
    }
    expect(Tok::RParen, keyword + " 类型缺少 )");
    expect(Tok::Colon, keyword + " 类型缺少返回类型，要写 " + keyword + "(...): 返回");
    const ParsedType ret = parseType();
    text += "):";
    text += describe(ret);
    ParsedType parsed;
    parsed.kind = closure ? TypeKind::Closure : TypeKind::Fn;
    parsed.typeName = text;
    return parsed;
  }

  int Parser::takePointerStars() {
    int stars = 0;
    while (check(Tok::Star) || check(Tok::Pow)) {
      stars += check(Tok::Pow) ? 2 : 1;
      take();
    }
    return stars;
  }

  Parser::ParsedType Parser::parseType() {
    /* M-D：`volatile T*` 是指向 volatile 的指针（MMIO/共享字访问面）。
       限定词只在「标量类型」「名字*」「名字::」「集合/span[」形态后认，见 volatileQualifier。 */
    if (check(Tok::Const)) {
      take();
      ParsedType parsed = parseType();
      if (parsed.kind != TypeKind::Ptr) fail("const 只能修饰指针类型，要写 const T*");
      parsed.constPointee = true;
      return parsed;
    }
    if (volatileQualifier()) {
      ParsedType parsed = parseType();
      if (parsed.kind != TypeKind::Ptr) fail("volatile 只能修饰指针类型，要写 volatile T*");
      if (parsed.pointee == TypeKind::LongDouble)
        fail("volatile long double* 不支持（long double 是两字值，只支持 const long double* 或普通 long double*）");
      if (!volatileWord(parsed.pointee))
        fail("volatile 指针的点类型只能是单字标量（byte/short/int/long/ushort/uint/ulong/float/double/float32/boolean/char）");
      parsed.volatilePointee = true;
      return parsed;
    }
    /* M-F：fn(参数): 返回 是函数指针类型；@Fails fn(...) 是可失败形。
       类型位的 `@` 只出现在失败性标注；声明前的 @Fails 由 parseTop/parseClass 收。 */
    if (check(Tok::Fn) || check(Tok::Closure) || check(Tok::At)) {
      ParsedType parsed = parseFn();
      if (check(Tok::Star) || check(Tok::Pow)) fail("集合/函数已经是引用，不能再写 *");
      return parsed;
    }
    if (check(Tok::Ident) && (peek().text == "fixed" || peek().text == "vector")) {
      const int next = at_ + 1;
      if (next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::LBracket) {
        const std::string word = take().text;
        ParsedType parsed = word == "fixed" ? parseFixedType() : parseVectorType();
        const int stars = takePointerStars();
        if (stars > 0) {
          if (parsed.kind == TypeKind::Vector) {
            fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
          }
          parsed.pointee = parsed.kind;
          parsed.kind = TypeKind::Ptr;
          parsed.ptrDepth = stars;
        }
        return parsed;
      }
    }
    if (check(Tok::Ident) && collectionWord(peek().text)) {
      const int next = at_ + 1;
      if (next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::LBracket) return parseCollection();
    }
    if (check(Tok::Ident) && spanWord(peek().text)) {
      const int next = at_ + 1;
      if (next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::LBracket) {
        take();
        return parseSpan();
      }
    }
    if (check(Tok::Ident) && syntheticTypeWord(peek().text)) {
      const int next = at_ + 1;
      if (next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::LBracket) {
        const std::string base = take().text;
        ParsedType parsed = parseSynthetic(base);
        const int stars = takePointerStars();
        if (stars > 0) {
          parsed.kind = TypeKind::Ptr;
          parsed.pointee = TypeKind::Void;
          parsed.ptrDepth = stars;
        }
        return parsed;
      }
    }
    if (!check(Tok::Ident)) fail("缺少类型");
    ParsedType parsed;
    const int next = at_ + 1;
    const bool qualified = next < static_cast<int>(tokens_.size()) && tokens_[static_cast<std::size_t>(next)].kind == Tok::Scope;
    if (!typeName(peek().text) || qualified) {
      parsed.typeName = typeIdent();
      /* M5：泛型实例化 Name[T, ...]（文本承载，单态化在 Sema 前置遍）。 */
      if (check(Tok::LBracket)) {
        take();
        parsed.typeName += typeArgsText();
      }
      const int stars = takePointerStars();
      if (stars > 0) {
        parsed.kind = TypeKind::Ptr;
        parsed.pointee = TypeKind::Void;
        parsed.ptrDepth = stars;
      }
      return parsed;
    }
    const std::string firstWord = take().text;
    if (firstWord == "long" && check(Tok::Ident) && peek().text == "double") {
      take();
      parsed.kind = TypeKind::LongDouble;
    } else {
      parsed.kind = typeOf(firstWord);
    }
    const int stars = takePointerStars();
    if (stars > 0) {
      if (parsed.kind == TypeKind::Void) fail("不能指向 void");
      parsed.pointee = parsed.kind;
      parsed.kind = TypeKind::Ptr;
      parsed.ptrDepth = stars;
    }
    return parsed;
  }

  TypeKind Parser::typeOf(const std::string& name) {
    if (name == "byte") return TypeKind::Byte;
    if (name == "short") return TypeKind::Short;
    if (name == "int") return TypeKind::Int;
    if (name == "long") return TypeKind::Long;
    if (name == "ushort") return TypeKind::UShort;
    if (name == "uint") return TypeKind::UInt;
    if (name == "ulong" || name == "usize") return TypeKind::ULong;
    if (name == "isize") return TypeKind::Long;
    if (name == "float") return TypeKind::Float;
    if (name == "double") return TypeKind::Double;
    if (name == "float32") return TypeKind::Float32;
    if (name == "long double") return TypeKind::LongDouble;
    if (name == "boolean") return TypeKind::Boolean;
    if (name == "char") return TypeKind::Char;
    if (name == "string") return TypeKind::String;
    if (name == "void") return TypeKind::Void;
    fail("未知类型 " + name);
  }

  std::string Parser::qualified() {
    if (!check(Tok::Ident)) fail("缺少名字");
    std::string name = take().text;
    while (eat(Tok::Scope)) {
      if (!check(Tok::Ident)) fail("限定名不完整");
      name += "::";
      name += take().text;
    }
    return name;
  }

}  // namespace parse
}  // namespace obr
