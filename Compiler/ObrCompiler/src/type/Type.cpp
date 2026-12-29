#include "Type.hpp"

#include "../Diagnostic.hpp"

#include <cctype>

namespace obr {

bool numeric(TypeKind type) {
  return type == TypeKind::Byte || type == TypeKind::Short || type == TypeKind::Int || type == TypeKind::Long
    || type == TypeKind::UShort || type == TypeKind::UInt || type == TypeKind::ULong
    || type == TypeKind::Float || type == TypeKind::Double
    || type == TypeKind::Float32 || type == TypeKind::LongDouble;
}

bool floating(TypeKind type) {
  return type == TypeKind::Float || type == TypeKind::Double
    || type == TypeKind::Float32 || type == TypeKind::LongDouble;
}

bool integral(TypeKind type) {
  return type == TypeKind::Byte || type == TypeKind::Short || type == TypeKind::Int || type == TypeKind::Long
    || type == TypeKind::UShort || type == TypeKind::UInt || type == TypeKind::ULong;
}

bool isUnsigned(TypeKind type) {
  return type == TypeKind::UShort || type == TypeKind::UInt || type == TypeKind::ULong;
}

int intBits(TypeKind type) {
  if (type == TypeKind::Byte || type == TypeKind::UShort) return type == TypeKind::Byte ? 8 : 16;
  if (type == TypeKind::Short) return 16;
  if (type == TypeKind::Int || type == TypeKind::UInt || type == TypeKind::Char) return 32;
  if (type == TypeKind::Long || type == TypeKind::ULong) return 64;
  return 64;
}

int rank(TypeKind type) {
  if (type == TypeKind::Short) return 1;
  if (type == TypeKind::Int) return 2;
  if (type == TypeKind::Long) return 3;
  if (type == TypeKind::Float32) return 4;
  if (type == TypeKind::Float) return 5;
  if (type == TypeKind::Double) return 6;
  if (type == TypeKind::LongDouble) return 7;
  return 0;
}

int unsignedRank(TypeKind type) {
  if (type == TypeKind::UShort) return 1;
  if (type == TypeKind::UInt) return 2;
  if (type == TypeKind::ULong) return 3;
  return 0;
}

TypeKind promote(TypeKind left, TypeKind right) {
  if (left == TypeKind::Byte || right == TypeKind::Byte) {
    if (left != TypeKind::Byte || right != TypeKind::Byte) fail("byte 不能和别的数值混用");
    return TypeKind::Byte;
  }
  if (isUnsigned(left) || isUnsigned(right)) {
    if (!isUnsigned(left) || !isUnsigned(right)) {
      fail("有符号和无符号整数不能隐式混用，要显式转换");
    }
    if (left == right) return left;
    return unsignedRank(left) > unsignedRank(right) ? left : right;
  }
  if (left == right) return left;
  if (left == TypeKind::LongDouble || right == TypeKind::LongDouble) return TypeKind::LongDouble;
  if (left == TypeKind::Double || right == TypeKind::Double) return TypeKind::Double;
  if (left == TypeKind::Float || right == TypeKind::Float) return TypeKind::Float;
  if (left == TypeKind::Float32 || right == TypeKind::Float32) return TypeKind::Float32;
  if (left == TypeKind::Long || right == TypeKind::Long) return TypeKind::Long;
  if (left == TypeKind::Int || right == TypeKind::Int) return TypeKind::Int;
  return TypeKind::Int;
}

bool labelText(const std::string& text) {
  if (text.empty() || !std::isalpha(static_cast<unsigned char>(text[0]))) return false;
  for (const char unit : text) {
    if (!std::isalnum(static_cast<unsigned char>(unit))) return false;
  }
  return true;
}

bool canWiden(TypeKind from, TypeKind to) {
  if (from == TypeKind::Undefined && to != TypeKind::Void) return true;
  if (from == to) return true;
  if (from == TypeKind::Char && (to == TypeKind::Int || to == TypeKind::Long)) return true;
  if (from == TypeKind::Byte || to == TypeKind::Byte) return false;
  if (isUnsigned(from) || isUnsigned(to)) {
    return isUnsigned(from) && isUnsigned(to) && unsignedRank(to) >= unsignedRank(from);
  }
  return numeric(from) && numeric(to) && rank(from) > 0 && rank(to) >= rank(from);
}

bool integerNarrowing(TypeKind from, TypeKind to) {
  if (from == TypeKind::Byte || to == TypeKind::Byte) return false;
  if (isUnsigned(from) || isUnsigned(to)) return false;
  return integral(from) && integral(to) && rank(from) > rank(to);
}

const char* nameOf(TypeKind type) {
  if (type == TypeKind::Byte) return "byte";
  if (type == TypeKind::Short) return "short";
  if (type == TypeKind::Int) return "int";
  if (type == TypeKind::Long) return "long";
  if (type == TypeKind::UShort) return "ushort";
  if (type == TypeKind::UInt) return "uint";
  if (type == TypeKind::ULong) return "ulong";
  if (type == TypeKind::Float) return "float";
  if (type == TypeKind::Double) return "double";
  if (type == TypeKind::Float32) return "float32";
  if (type == TypeKind::LongDouble) return "long double";
  if (type == TypeKind::Boolean) return "boolean";
  if (type == TypeKind::Char) return "char";
  if (type == TypeKind::String) return "string";
  if (type == TypeKind::Ptr) return "指针";
  if (type == TypeKind::Interface) return "接口";
  if (type == TypeKind::Struct) return "结构体";
  if (type == TypeKind::Union) return "union";
  if (type == TypeKind::Array) return "array";
  if (type == TypeKind::FixedArray) return "定长数组";
  if (type == TypeKind::Fixed) return "fixed";
  if (type == TypeKind::Vector) return "vector";
  if (type == TypeKind::List) return "list";
  if (type == TypeKind::Set) return "set";
  if (type == TypeKind::Map) return "map";
  if (type == TypeKind::Span) return "span";
  if (type == TypeKind::Fn) return "函数指针";
  if (type == TypeKind::Closure) return "闭包";
  if (type == TypeKind::Undefined) return "undefined";
  if (type == TypeKind::Void) return "void";
  return "未知";
}

bool collection(TypeKind type) {
  return type == TypeKind::Array || type == TypeKind::List || type == TypeKind::Set || type == TypeKind::Map;
}

int effectivePtrDepth(TypeKind kind, int depth) {
  if (kind != TypeKind::Ptr) return 0;
  return depth > 1 ? depth : 1;
}

std::string typeText(TypeKind kind, const std::string& typeName, TypeKind alt, const std::string& altName,
                     TypeKind pointee, bool volatilePointee, ParamMode mode, bool constPointee, int ptrDepth) {
  (void)alt;
  std::string text;
  if (kind == TypeKind::Array) text = "array[" + typeName + "]";
  else if (kind == TypeKind::FixedArray || kind == TypeKind::Fixed || kind == TypeKind::Vector) text = typeName;
  else if (kind == TypeKind::List) text = "list[" + typeName + "]";
  else if (kind == TypeKind::Set) text = "set[" + typeName + "]";
  else if (kind == TypeKind::Map) text = "map[" + typeName + "," + altName + "]";
  /* M-B：span[T] 的 typeName 是元素描述（与集合同一形状）。 */
  else if (kind == TypeKind::Span) text = "span[" + typeName + "]";
  /* M-F：函数指针的 typeName 就是完整签名文本。方向 A：闭包同样规范签名文本。 */
  else if (kind == TypeKind::Fn || kind == TypeKind::Closure) text = typeName;
  else if (kind == TypeKind::Ptr) {
    /* M-C：pointee 进指针文本——`long*` 和 `string*` 不再是同一个「指针」符号；
       类引用（pointee 空）仍写类名（类名本身是指针），结构体指针/枚举指针补 `*`。
       M-D：volatile 进签名——`volatile long*` 与 `long*` 是两个符号。
       多层指针按 depth 追加星号；depth=1 与旧输出逐字节一致。 */
    const int depth = effectivePtrDepth(kind, ptrDepth);
    if (pointee == TypeKind::None || pointee == TypeKind::Void) {
      text = typeName.empty() ? nameOf(kind) : typeName;
    } else {
      const std::string base = (pointee == TypeKind::Struct || pointee == TypeKind::Union)
        ? typeName
        : (typeName.empty() ? std::string(nameOf(pointee)) : typeName);
      text = base + std::string(static_cast<std::size_t>(depth), '*');
    }
    if (constPointee && volatilePointee) text = "const volatile " + text;
    else if (constPointee) text = "const " + text;
    else if (volatilePointee) text = "volatile " + text;
  }
  else if (kind == TypeKind::Struct || kind == TypeKind::Union || kind == TypeKind::Interface) text = typeName.empty() ? nameOf(kind) : typeName;
  else text = nameOf(kind);
  /* M-C：out/ref 修饰词进签名（含 mangling）。 */
  if (mode == ParamMode::Out) return "out " + text;
  if (mode == ParamMode::Ref) return "ref " + text;
  return text;
}

bool positiveIntText(const std::string& text, long long& value) {
  if (text.empty()) return false;
  long long result = 0;
  for (const char unit : text) {
    if (unit < '0' || unit > '9') return false;
    const int digit = unit - '0';
    if (result > (9223372036854775807LL - digit) / 10) return false;
    result = result * 10 + digit;
  }
  if (result < 1) return false;
  value = result;
  return true;
}

bool splitFixedArrayText(const std::string& text, std::string& elem, long long& count) {
  if (text.rfind("array[", 0) != 0 || text.size() < 9 || text.back() != ']') return false;
  const std::string inner = text.substr(6, text.size() - 7);
  int depth = 0;
  std::size_t comma = std::string::npos;
  for (std::size_t index = 0; index < inner.size(); index += 1) {
    const char unit = inner[index];
    if (unit == '(' || unit == '[' || unit == '<') depth += 1;
    else if (unit == ')' || unit == ']' || unit == '>') depth -= 1;
    if (unit == ',' && depth == 0) {
      if (comma != std::string::npos) return false;
      comma = index;
      continue;
    }
  }
  if (comma == std::string::npos) return false;
  const std::string elemText = inner.substr(0, comma);
  const std::string countText = inner.substr(comma + 1);
  if (elemText.empty()) return false;
  long long parsed = 0;
  if (!positiveIntText(countText, parsed)) return false;
  elem = elemText;
  count = parsed;
  return true;
}

std::string fixedArrayText(const std::string& elem, long long count) {
  return "array[" + elem + "," + std::to_string(count) + "]";
}

bool splitFixedTypeText(const std::string& text, int& fracBits) {
  if (text.rfind("fixed<", 0) != 0 || text.size() < 8 || text.back() != '>') return false;
  const std::string inner = text.substr(6, text.size() - 7);
  if (inner.empty()) return false;
  long long value = 0;
  for (const char unit : inner) {
    if (unit < '0' || unit > '9') return false;
    value = value * 10 + (unit - '0');
    if (value > 1000000) return false;
  }
  fracBits = static_cast<int>(value);
  return true;
}

std::string fixedTypeText(int fracBits) {
  return "fixed<" + std::to_string(fracBits) + ">";
}

bool splitVectorTypeText(const std::string& text, std::string& elem, long long& count) {
  if (text.rfind("vector<", 0) != 0 || text.size() < 10 || text.back() != '>') return false;
  const std::string inner = text.substr(7, text.size() - 8);
  int depth = 0;
  std::size_t comma = std::string::npos;
  for (std::size_t index = 0; index < inner.size(); index += 1) {
    const char unit = inner[index];
    if (unit == '(' || unit == '[' || unit == '<') depth += 1;
    else if (unit == ')' || unit == ']' || unit == '>') depth -= 1;
    if (unit == ',' && depth == 0) {
      if (comma != std::string::npos) return false;
      comma = index;
      continue;
    }
  }
  if (comma == std::string::npos) return false;
  const std::string elemText = inner.substr(0, comma);
  const std::string countText = inner.substr(comma + 1);
  if (elemText.empty()) return false;
  long long parsed = 0;
  if (!positiveIntText(countText, parsed)) return false;
  elem = elemText;
  count = parsed;
  return true;
}

std::string vectorTypeText(const std::string& elem, long long count) {
  return "vector<" + elem + "," + std::to_string(count) + ">";
}

bool isVectorElementKind(TypeKind kind) {
  switch (kind) {
    case TypeKind::Byte:
    case TypeKind::Boolean:
    case TypeKind::Short:
    case TypeKind::UShort:
    case TypeKind::Int:
    case TypeKind::UInt:
    case TypeKind::Long:
    case TypeKind::ULong:
    case TypeKind::Char:
    case TypeKind::Float32:
    case TypeKind::Float:
    case TypeKind::Double:
      return true;
    default:
      return false;
  }
}

bool splitSyntheticTypeText(const std::string& text, std::string& base, std::vector<std::string>& args) {
  args.clear();
  const std::size_t open = text.find('<');
  if (open == std::string::npos || open == 0 || text.back() != '>') return false;
  base = text.substr(0, open);
  if (base != "tuple" && base != "Option" && base != "Result" && base != "complex") return false;
  const std::string inner = text.substr(open + 1, text.size() - open - 2);
  if (inner.empty()) return false;
  int angle = 0;
  int square = 0;
  int round = 0;
  std::string current;
  for (const char unit : inner) {
    if (unit == '<') angle += 1;
    else if (unit == '>') { angle -= 1; if (angle < 0) return false; }
    else if (unit == '[') square += 1;
    else if (unit == ']') { square -= 1; if (square < 0) return false; }
    else if (unit == '(') round += 1;
    else if (unit == ')') { round -= 1; if (round < 0) return false; }
    if (unit == ',' && angle == 0 && square == 0 && round == 0) {
      if (current.empty()) return false;
      args.push_back(current);
      current.clear();
      continue;
    }
    current.push_back(unit);
  }
  if (angle != 0 || square != 0 || round != 0 || current.empty()) return false;
  args.push_back(current);
  return true;
}

bool isSyntheticTypeDesc(const std::string& text) {
  std::string base;
  std::vector<std::string> args;
  return splitSyntheticTypeText(text, base, args);
}

std::string syntheticTypeText(const std::string& base, const std::vector<std::string>& args) {
  std::string text = base + "<";
  for (std::size_t index = 0; index < args.size(); index += 1) {
    if (index > 0) text += ",";
    text += args[index];
  }
  text += ">";
  return text;
}

bool fnTypeText(const std::string& text) {
  return text.rfind("fn(", 0) == 0 || text.rfind("@Fails fn(", 0) == 0;
}

bool closureTypeText(const std::string& text) {
  return text.rfind("closure(", 0) == 0 || text.rfind("@Fails closure(", 0) == 0;
}

bool fnTypeFails(const std::string& text) {
  return text.rfind("@Fails fn(", 0) == 0 || text.rfind("@Fails closure(", 0) == 0;
}

ParamMode fnParamMode(const std::string& desc, std::string& rest) {
  if (desc.rfind("out ", 0) == 0) {
    rest = desc.substr(4);
    return ParamMode::Out;
  }
  if (desc.rfind("ref ", 0) == 0) {
    rest = desc.substr(4);
    return ParamMode::Ref;
  }
  rest = desc;
  return ParamMode::None;
}

namespace {

/* 顶层逗号切分：括号、方括号、尖括号里的逗号不切（`fn(long,long):long`、`map[a,b]`、`Pair<int,int>`）。 */
std::vector<std::string> splitFnTop(const std::string& text) {
  std::vector<std::string> parts;
  std::string current;
  int depth = 0;
  for (const char unit : text) {
    if (unit == '(' || unit == '[' || unit == '<') depth += 1;
    else if (unit == ')' || unit == ']' || unit == '>') depth -= 1;
    if (unit == ',' && depth == 0) {
      parts.push_back(current);
      current.clear();
      continue;
    }
    current.push_back(unit);
  }
  parts.push_back(current);
  return parts;
}

bool fnSplit(const std::string& text, std::vector<std::string>& params, std::string& ret) {
  const std::size_t open = text.find('(');
  if (open == std::string::npos) return false;
  int depth = 0;
  std::size_t close = std::string::npos;
  for (std::size_t index = open; index < text.size(); index += 1) {
    if (text[index] == '(') depth += 1;
    else if (text[index] == ')') {
      depth -= 1;
      if (depth == 0) {
        close = index;
        break;
      }
    }
  }
  if (close == std::string::npos || close + 1 >= text.size() || text[close + 1] != ':') return false;
  ret = text.substr(close + 2);
  if (ret.empty()) return false;
  const std::string inner = text.substr(open + 1, close - open - 1);
  if (inner.empty()) {
    params.clear();
    return true;
  }
  params = splitFnTop(inner);
  for (std::string& param : params) {
    if (param.empty()) return false;
  }
  return true;
}

}  // namespace

bool fnTypeParts(const std::string& text, std::vector<std::string>& params, std::string& ret) {
  return fnSplit(text, params, ret);
}

bool fnSameSignature(const std::string& left, const std::string& right) {
  std::vector<std::string> leftParams;
  std::vector<std::string> rightParams;
  std::string leftRet;
  std::string rightRet;
  if (!fnSplit(left, leftParams, leftRet) || !fnSplit(right, rightParams, rightRet)) return false;
  return leftParams == rightParams && leftRet == rightRet;
}

bool fnFailsCompatible(const std::string& dest, const std::string& source) {
  if (!fnSameSignature(dest, source)) return false;
  return fnTypeFails(dest) || !fnTypeFails(source);
}

}  // namespace obr
