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

  int Checker::structWords(const std::string& name) const {
    const StructDecl* decl = findStruct(name);
    if (decl == nullptr || decl->words < 1) fail("没有结构体 " + name);
    return decl->words;
  }

  const UnionDecl* Checker::findUnion(const std::string& name) const {
    if (unions_ == nullptr) return nullptr;
    for (const UnionDecl& decl : *unions_) {
      if (decl.name == name) return &decl;
    }
    return nullptr;
  }

  int Checker::unionWords(const std::string& name) const {
    const UnionDecl* decl = findUnion(name);
    if (decl == nullptr || decl->words < 1) fail("没有 union " + name);
    return decl->words;
  }

  int Checker::unionBits(const std::string& name) const {
    const UnionDecl* decl = findUnion(name);
    if (decl == nullptr || decl->words < 1) fail("没有 union " + name);
    return decl->bits;
  }

  bool Checker::packedBits(const std::string& name, int& bits) const {
    const StructDecl* decl = findStruct(name);
    if (decl == nullptr || !decl->packed) return false;
    bits = decl->bits;
    return true;
  }

  int Checker::memberBits(TypeKind kind, TypeKind pointee, const std::string& typeName) const {
    (void)pointee;
    /* M-G：字节密度成员的原始位宽。标量/指针/枚举按值宽（M-A alignof 同一尺），
       packed 结构体按它的 bits；普通结构体/union/span/string/集合/接口/fn 没有
       单一段的字节密度表示，返回 -1（上层给专门诊断）。 */
    if (kind == TypeKind::Byte || kind == TypeKind::Boolean) return 8;
    if (kind == TypeKind::Short || kind == TypeKind::UShort) return 16;
    if (kind == TypeKind::Int || kind == TypeKind::Char || kind == TypeKind::UInt) return 32;
    if (kind == TypeKind::Long || kind == TypeKind::ULong || kind == TypeKind::Float || kind == TypeKind::Double) return 64;
    if (kind == TypeKind::Float32) return 32;
    if (kind == TypeKind::LongDouble) return 128;
    if (kind == TypeKind::Fixed) return 64;
    if (kind == TypeKind::Ptr) return 64;
    if (kind == TypeKind::Struct) {
      int bits = 0;
      return packedBits(typeName, bits) ? bits : -1;
    }
    return -1;
  }

  void Checker::validatePointer(TypeKind kind, TypeKind pointee, const std::string& typeName, int ptrDepth) const {
    if (kind != TypeKind::Ptr) return;
    const int depth = ptrDepth > 1 ? ptrDepth : 1;
    if (pointee == TypeKind::Void) fail("不能指向 void");
    if (pointee == TypeKind::None) {
      if (!typeName.empty() && findClass(typeName) != nullptr && depth > 1) {
        fail("类名本身就是指针 " + typeName);
      }
      return;
    }
    if (depth >= 2) {
      if (pointee == TypeKind::String) {
        fail("多级指针不能指向 string（string 已经是一字引用，仅支持一层 string*）");
      }
      if (pointee == TypeKind::Interface) fail("接口本身就是引用，不能再写 *");
      if (collection(pointee) || pointee == TypeKind::Span || pointee == TypeKind::Fn
        || pointee == TypeKind::Closure || pointee == TypeKind::FixedArray || pointee == TypeKind::Vector) {
        if (pointee == TypeKind::Vector) fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
        fail("多级指针的目标只接受标量、结构体、union 或枚举");
      }
    } else {
      if (pointee == TypeKind::Interface) fail("接口本身就是引用，不能再写 *");
      if (collection(pointee) || pointee == TypeKind::Span || pointee == TypeKind::Fn
        || pointee == TypeKind::Closure || pointee == TypeKind::FixedArray || pointee == TypeKind::Vector) {
        if (pointee == TypeKind::Vector) fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
        fail("集合/函数已经是引用，不能再写 *");
      }
    }
    if (!typeName.empty() && findClass(typeName) != nullptr) fail("类名本身就是指针 " + typeName);
  }

  bool Checker::pointerDescriptorStars(const std::string& desc, std::string& base, int& stars) const {
    std::string text = desc;
    for (;;) {
      if (text.rfind("const ", 0) == 0) { text = text.substr(6); continue; }
      if (text.rfind("volatile ", 0) == 0) { text = text.substr(9); continue; }
      break;
    }
    stars = 0;
    std::size_t cut = text.size();
    while (cut > 0 && text[cut - 1] == '*') { stars += 1; cut -= 1; }
    if (stars < 1) return false;
    base = text.substr(0, cut);
    return !base.empty();
  }

  void Checker::validatePointerDescShape(const std::string& desc) const {
    std::string base;
    int stars = 0;
    if (!pointerDescriptorStars(desc, base, stars)) {
      if (desc.find('*') != std::string::npos) fail("指针类型描述不完整 " + desc);
      return;
    }
    if (base.rfind("const ", 0) == 0 || base.rfind("volatile ", 0) == 0) {
      fail("限定词只能写在类型最前面（不支持 T* const）");
    }
    if (base == "void") fail("不能指向 void");
    if (base.rfind("array[", 0) == 0 || base.rfind("list[", 0) == 0 || base.rfind("set[", 0) == 0
      || base.rfind("map[", 0) == 0 || base.rfind("span[", 0) == 0
      || fnTypeText(base) || closureTypeText(base)) {
      fail("集合/函数已经是引用，不能再写 *");
    }
    if (findClass(base) != nullptr) fail("类名本身就是指针 " + base);
    if (findInterface(base) != nullptr) fail("接口本身就是引用，不能再写 *");
    TypeKind baseKind = TypeKind::None;
    std::string baseName;
    int fixedFrac = 0;
    std::string vecElem;
    long long vecCount = 0;
    if (base == "byte" || base == "short" || base == "int" || base == "long"
      || base == "ushort" || base == "uint" || base == "ulong" || base == "usize" || base == "isize"
      || base == "float" || base == "double" || base == "float32" || base == "long double"
      || base == "boolean" || base == "char" || base == "string") {
      baseKind = kindOfName(base);
    } else if (splitFixedTypeText(base, fixedFrac)) {
      baseKind = TypeKind::Fixed;
      baseName = base;
    } else if (splitVectorTypeText(base, vecElem, vecCount)) {
      baseKind = TypeKind::Vector;
      baseName = base;
    } else if (isSyntheticTypeDesc(base)) {
      baseKind = TypeKind::Struct;
      baseName = base;
    } else if (findStruct(base) != nullptr) {
      baseKind = TypeKind::Struct;
      baseName = base;
    } else if (findUnion(base) != nullptr) {
      baseKind = TypeKind::Union;
      baseName = base;
    } else if (findEnum(base) != nullptr) {
      baseKind = findEnum(base)->underlying;
      baseName = base;
    } else {
      baseKind = kindOfName(base);
    }
    validatePointer(TypeKind::Ptr, baseKind, baseName, stars);
  }

  void Checker::resolveType(TypeKind& kind, TypeKind& pointee, int& ptrDepth, const std::string& typeName) {
    if ((kind == TypeKind::Float32 || kind == TypeKind::LongDouble) && !zcp3_) {
      fail(std::string(nameOf(kind)) + " 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
    }
    {
      int frac = 0;
      if (!typeName.empty() && !isSyntheticTypeDesc(typeName) && splitFixedTypeText(typeName, frac)) {
        if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        if (frac < 0 || frac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
        if (kind == TypeKind::None || kind == TypeKind::Fixed) {
          kind = TypeKind::Fixed;
          pointee = TypeKind::None;
          ptrDepth = 0;
          return;
        }
        if (kind == TypeKind::Ptr && (pointee == TypeKind::Void || pointee == TypeKind::None || pointee == TypeKind::Fixed)) {
          pointee = TypeKind::Fixed;
          if (ptrDepth < 1) ptrDepth = 1;
          validatePointer(kind, pointee, typeName, ptrDepth);
          return;
        }
      }
      std::string velem;
      long long vcount = 0;
      if (!typeName.empty() && !isSyntheticTypeDesc(typeName) && splitVectorTypeText(typeName, velem, vcount)) {
        if (!zcp3_) fail("向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        validateVectorDesc(typeName);
        if (kind == TypeKind::None || kind == TypeKind::Vector) {
          kind = TypeKind::Vector;
          pointee = kindOfName(velem);
          ptrDepth = 0;
          return;
        }
        if (kind == TypeKind::Ptr) {
          fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
        }
      }
    }
    if (!typeName.empty() && isSyntheticTypeDesc(typeName)) {
      if (!zcp3_) {
        std::string cbase;
        std::vector<std::string> cargs;
        if (splitSyntheticTypeText(typeName, cbase, cargs) && cbase == "complex") {
          fail("complex 复数值类型只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        }
        if (typeName.find("float32") != std::string::npos) {
          fail("float32 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
        }
        if (typeName.find("long double") != std::string::npos) {
          fail("long double 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
        }
      }
      if (kind == TypeKind::None || kind == TypeKind::Struct
        || (kind == TypeKind::Ptr && (pointee == TypeKind::Void || pointee == TypeKind::None))) {
        ensureSyntheticType(typeName);
      }
    }
    /* M-F：函数指针类型在解析期就以字符串成形（fn(...) / @Fails fn(...)），
       不需要名字解析。动态库/PIE 的地址跨映像不通用，直接拒绝。 */
    if (kind == TypeKind::Fn) {
      validateFnTypeText(typeName);
      if (version_ < 2) fail("fn 需要 #VERSION 2");
      if (shared_ || pie_) fail("函数指针不能跨映像传递：动态库/PIE 不使用 fn");
      return;
    }
    if (kind == TypeKind::Closure) {
      if (version_ < 2) fail("closure 闭包需要 #VERSION 2");
      if (!zcp3_) fail("closure 闭包只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      validateFnTypeText(typeName);
      if (shared_ || pie_) fail("闭包不能跨映像传递：动态库/PIE 不使用 closure");
      return;
    }
    if (kind == TypeKind::Ptr && ptrDepth < 1) ptrDepth = 1;
    if (typeName.empty()) {
      if (kind == TypeKind::None) fail("缺少类型");
      if (kind == TypeKind::Ptr) validatePointer(kind, pointee, typeName, ptrDepth);
      return;
    }
    /* M-J：private 类型只在本模块可见（空模块 = 布局/常量装载前置阶段，不检查）。 */
    checkTypeAccess(typeName);
    if (kind != TypeKind::None && kind != TypeKind::Ptr) return;
    if (kind == TypeKind::Ptr && pointee != TypeKind::Void && pointee != TypeKind::None) {
      validatePointer(kind, pointee, typeName, ptrDepth);
      return;
    }
    const bool wroteStar = kind == TypeKind::Ptr && pointee == TypeKind::Void;
    if (findInterface(typeName) != nullptr) {
      if (wroteStar) fail("接口本身就是引用，不能再写 *");
      kind = TypeKind::Interface;
      pointee = TypeKind::None;
      ptrDepth = 0;
      return;
    }
    if (const EnumDecl* decl = findEnum(typeName)) {
      if (wroteStar) {
        pointee = decl->underlying;
        validatePointer(kind, pointee, typeName, ptrDepth);
        return;
      }
      if (kind == TypeKind::Ptr) return;
      kind = decl->underlying;
      return;
    }
    if (findStruct(typeName) != nullptr) {
      if (wroteStar) {
        pointee = TypeKind::Struct;
        validatePointer(kind, pointee, typeName, ptrDepth);
        return;
      }
      if (kind == TypeKind::Ptr) return;
      kind = TypeKind::Struct;
      return;
    }
    if (findUnion(typeName) != nullptr) {
      if (wroteStar) {
        pointee = TypeKind::Union;
        validatePointer(kind, pointee, typeName, ptrDepth);
        return;
      }
      if (kind == TypeKind::Ptr) return;
      kind = TypeKind::Union;
      return;
    }
    if (findClass(typeName) != nullptr) {
      if (wroteStar) fail("类名本身就是指针 " + typeName);
      if (kind == TypeKind::Ptr) {
        validatePointer(kind, pointee, typeName, ptrDepth);
        return;
      }
      kind = TypeKind::Ptr;
      pointee = TypeKind::None;
      if (ptrDepth < 1) ptrDepth = 1;
      validatePointer(kind, pointee, typeName, ptrDepth);
      return;
    }
    fail("没有类型 " + typeName);
  }

  TypeKind Checker::kindOfName(const std::string& name) const {
    if (name == "byte") return TypeKind::Byte;
    if (name == "short") return TypeKind::Short;
    if (name == "int") return TypeKind::Int;
    if (name == "long" || name == "isize") return TypeKind::Long;
    if (name == "ushort") return TypeKind::UShort;
    if (name == "uint") return TypeKind::UInt;
    if (name == "ulong" || name == "usize") return TypeKind::ULong;
    if (name == "float") return TypeKind::Float;
    if (name == "double") return TypeKind::Double;
    if (name == "float32") return TypeKind::Float32;
    if (name == "long double") return TypeKind::LongDouble;
    if (name == "boolean") return TypeKind::Boolean;
    if (name == "char") return TypeKind::Char;
    if (name == "string") return TypeKind::String;
    if (name.rfind("array[", 0) == 0) {
      std::string elem;
      long long count = 0;
      if (splitFixedArrayText(name, elem, count)) return TypeKind::FixedArray;
      return TypeKind::Array;
    }
    if (name.rfind("list[", 0) == 0) return TypeKind::List;
    if (name.rfind("set[", 0) == 0) return TypeKind::Set;
    if (name.rfind("map[", 0) == 0) return TypeKind::Map;
    if (name.rfind("span[", 0) == 0) return TypeKind::Span;
    {
      int frac = 0;
      if (splitFixedTypeText(name, frac)) return TypeKind::Fixed;
      std::string elem;
      long long count = 0;
      if (splitVectorTypeText(name, elem, count)) return TypeKind::Vector;
    }
    if (isSyntheticTypeDesc(name)) return TypeKind::Struct;
    /* M-F：函数指针签名文本（`fn(` / `@Fails fn(`）。方向 A：`closure(...)`。 */
    if (fnTypeText(name)) return TypeKind::Fn;
    if (closureTypeText(name)) return TypeKind::Closure;
    if (!name.empty() && name.back() == '*') return TypeKind::Ptr;
    if (const EnumDecl* decl = findEnum(name)) return decl->underlying;
    if (findStruct(name) != nullptr) return TypeKind::Struct;
    if (findUnion(name) != nullptr) return TypeKind::Union;
    if (findClass(name) != nullptr) return TypeKind::Ptr;
    if (findInterface(name) != nullptr) return TypeKind::Interface;
    if (name.find('<') != std::string::npos) return TypeKind::Ptr;
    fail("集合里没有类型 " + name);
  }

  std::string Checker::unwrap(const std::string& desc) const {
    const std::size_t open = desc.find('[');
    if (open == std::string::npos || desc.back() != ']') fail("集合类型不完整");
    return desc.substr(open + 1, desc.size() - open - 2);
  }

  void Checker::splitMap(const std::string& inner, std::string& key, std::string& value) const {
    int depth = 0;
    for (std::size_t index = 0; index < inner.size(); index += 1) {
      const char unit = inner[index];
      if (unit == '[') depth += 1;
      else if (unit == ']') depth -= 1;
      else if (unit == ',' && depth == 0) {
        key = inner.substr(0, index);
        value = inner.substr(index + 1);
        return;
      }
    }
    fail("map 要写成 map[键, 值]");
  }

  void Checker::validateDesc(const std::string& desc) {
    /* M-B：槽密度区不用 span——集合元素不能是 span（元素槽是一字，span 是两字值）。 */
    if (desc.rfind("span[", 0) == 0) fail("集合元素不能是 span");
    {
      int frac = 0;
      if (splitFixedTypeText(desc, frac)) {
        if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        if (frac < 0 || frac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
        return;
      }
      std::string velem;
      long long vcount = 0;
      if (splitVectorTypeText(desc, velem, vcount)) {
        validateVectorDesc(desc);
        return;
      }
    }
    if (isSyntheticTypeDesc(desc)) {
      ensureSyntheticType(desc);
      return;
    }
    {
      std::string elem;
      long long count = 0;
      if (splitFixedArrayText(desc, elem, count)) {
        validateFixedArrayDesc(desc);
        return;
      }
    }
    if (closureTypeText(desc)) {
      if (version_ < 2) fail("闭包需要 #VERSION 2");
      if (!zcp3_) fail("closure 闭包只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      if (shared_ || pie_) fail("闭包不能跨映像传递：动态库/PIE 不使用 closure");
      return;
    }
    /* M-G：union 是裸重解释的值，集合元素没有装箱通道。显式 -zbin 后端已实现
       array/list 的内联 union 元素搬运（值块拷贝、下标地址、for-in），set/map 键
       仍由各自的键类型检查拒绝。旧默认后端保持原拒绝语义。 */
    if (!zcp3_ && findUnion(desc) != nullptr) fail("集合元素不能是 union");
    if (desc.rfind("array[", 0) == 0 || desc.rfind("list[", 0) == 0 || desc.rfind("set[", 0) == 0) {
      validateDesc(unwrap(desc));
      return;
    }
    if (desc.rfind("map[", 0) == 0) {
      std::string key;
      std::string value;
      splitMap(unwrap(desc), key, value);
      validateDesc(key);
      validateDesc(value);
      return;
    }
    {
      std::string base;
      int stars = 0;
      if (pointerDescriptorStars(desc, base, stars)) {
        validatePointerDescShape(desc);
        return;
      }
    }
    (void)kindOfName(desc);
  }

  /* 方向 A：定长数组元素类型校验（与 span 类似，但 ZCP3 也接受 struct/union/嵌套定长数组）。
     集合/接口/string/span/fn/closure/void/undefined 没有稳定字节密度，明确拒绝。 */
  void Checker::validateFixedArrayDesc(const std::string& desc) {
    std::string elem;
    long long count = 0;
    if (splitFixedArrayText(desc, elem, count)) {
      validateFixedArrayDesc(elem);
      return;
    }
    if (desc.empty()) fail("定长数组缺少元素类型");
    {
      int frac = 0;
      if (splitFixedTypeText(desc, frac)) {
        if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        if (frac < 0 || frac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
        return;
      }
      std::string velem;
      long long vcount = 0;
      if (splitVectorTypeText(desc, velem, vcount)) {
        validateVectorDesc(desc);
        return;
      }
    }
    if (isSyntheticTypeDesc(desc)) {
      ensureSyntheticType(desc);
      return;
    }
    if (desc == "void") fail("定长数组的元素类型不能是 void");
    {
      std::string base;
      int stars = 0;
      if (pointerDescriptorStars(desc, base, stars)) {
        validatePointerDescShape(desc);
        const TypeKind pkind = kindOfName(desc);
        if (pkind == TypeKind::String || pkind == TypeKind::Interface || pkind == TypeKind::Void
          || pkind == TypeKind::Undefined || pkind == TypeKind::None || collection(pkind)
          || pkind == TypeKind::Span || pkind == TypeKind::Closure || pkind == TypeKind::Fn
          || pkind == TypeKind::FixedArray) {
          fail("定长数组的元素类型只接受标量、指针、枚举、struct、union 或嵌套定长数组");
        }
        return;
      }
    }
    if (desc.rfind("span[", 0) == 0 || desc.rfind("list[", 0) == 0 || desc.rfind("set[", 0) == 0
      || desc.rfind("map[", 0) == 0 || desc.rfind("array[", 0) == 0) {
      fail("定长数组的元素类型只接受标量、指针、枚举、struct、union 或嵌套定长数组");
    }
    if (fnTypeText(desc) || closureTypeText(desc)) {
      fail("定长数组的元素类型不能是函数指针或闭包");
    }
    const TypeKind kind = kindOfName(desc);
    if (kind == TypeKind::String || kind == TypeKind::Interface || kind == TypeKind::Void
      || kind == TypeKind::Undefined || kind == TypeKind::None || collection(kind)
      || kind == TypeKind::Span || kind == TypeKind::Closure || kind == TypeKind::Fn
      || kind == TypeKind::FixedArray) {
      fail("定长数组的元素类型只接受标量、指针、枚举、struct、union 或嵌套定长数组");
    }
  }

  /* M-B：span[T] 元素类型 = 八位组区值宽度（M-A alignof）定得死的形态：标量、指针（含类
     引用与 `T*`）、枚举（底层 int/long）。方向 B：ZCP3 起还接受 struct、@Packed struct、
     union、long double（按真实布局字节步长）；string/集合/接口/void/嵌套 span/fn/closure/
     定长数组拒绝。legacy 对新增聚合/long double/float32 元素明确拒绝。 */
  void Checker::validateSpan(TypeKind& pointee, const std::string& desc) {
    if (desc.empty()) fail("span 缺少元素类型");
    {
      std::string elem;
      long long count = 0;
      if (splitFixedArrayText(desc, elem, count)) {
        fail("span 的元素类型只接受标量、指针、枚举、struct、union 或 long double");
      }
    }
    if (isSyntheticTypeDesc(desc)) ensureSyntheticType(desc);
    if (desc == "void" || desc.rfind("array[", 0) == 0 || desc.rfind("list[", 0) == 0
      || desc.rfind("set[", 0) == 0 || desc.rfind("map[", 0) == 0 || desc.rfind("span[", 0) == 0) {
      fail("span 的元素类型只接受标量、指针、枚举、struct、union 或 long double");
    }
    {
      std::string velem;
      long long vcount = 0;
      if (splitVectorTypeText(desc, velem, vcount)) {
        fail("span 的元素类型只接受标量、指针、枚举、struct、union 或 long double");
      }
    }
    if (closureTypeText(desc)) {
      fail("span 的元素类型只接受标量、指针、枚举、struct、union 或 long double");
    }
    {
      std::string base;
      int stars = 0;
      if (pointerDescriptorStars(desc, base, stars)) {
        validatePointerDescShape(desc);
        pointee = TypeKind::Ptr;
        return;
      }
    }
    pointee = kindOfName(desc);
    if (pointee == TypeKind::String || pointee == TypeKind::Interface || pointee == TypeKind::Void
      || collection(pointee) || pointee == TypeKind::Span || pointee == TypeKind::Closure
      || pointee == TypeKind::FixedArray || pointee == TypeKind::Vector) {
      fail("span 的元素类型只接受标量、指针、枚举、struct、union 或 long double");
    }
    if (!zcp3_ && (pointee == TypeKind::Struct || pointee == TypeKind::Union)) {
      fail("span 的 struct/union 元素只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    }
    if (!zcp3_ && (pointee == TypeKind::Float32 || pointee == TypeKind::LongDouble)) {
      fail(std::string(nameOf(pointee)) + " 只在 ZCP3/ZBIN 后端支持（-legacy 不支持）");
    }
    if (!zcp3_ && pointee == TypeKind::Fixed) {
      fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    }
  }

  void Checker::repair(TypeKind kind, TypeKind& pointee, int& ptrDepth, TypeKind& alt, std::string& typeName, std::string& altName) {
    if (kind == TypeKind::Ptr) {
      validatePointer(kind, pointee, typeName, ptrDepth);
      return;
    }
    if (kind == TypeKind::Fixed) {
      int frac = 0;
      if (!splitFixedTypeText(typeName, frac)) fail("fixed 类型不完整 " + typeName);
      if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      if (frac < 0 || frac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
      typeName = fixedTypeText(frac);
      ptrDepth = 0;
      return;
    }
    if (kind == TypeKind::Vector) {
      if (!zcp3_) fail("向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      validateVectorDesc(typeName);
      std::string elem;
      long long count = 0;
      splitVectorTypeText(typeName, elem, count);
      pointee = kindOfName(elem);
      ptrDepth = 0;
      alt = TypeKind::None;
      altName.clear();
      return;
    }
    if (kind == TypeKind::Span) {
      validateSpan(pointee, typeName);
      return;
    }
    if (kind == TypeKind::FixedArray) {
      if (!zcp3_) fail("定长数组 array[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
      std::string elem;
      long long count = 0;
      if (!splitFixedArrayText(typeName, elem, count)) {
        fail("定长数组类型不完整，要写 array[T, N]（N 是正整数）");
      }
      validateFixedArrayDesc(elem);
      pointee = kindOfName(elem);
      ptrDepth = 0;
      alt = TypeKind::None;
      altName.clear();
      return;
    }
    if (!collection(kind)) { ptrDepth = 0; return; }
    validateDesc(typeName);
    if (closureTypeText(typeName) && (kind == TypeKind::Set || kind == TypeKind::Map)) {
      fail("集合的键不能是闭包");
    }
    pointee = kindOfName(typeName);
    ptrDepth = 0;
    if (kind == TypeKind::Set && pointee == TypeKind::LongDouble) {
      fail("set 的元素不能是 long double");
    }
    if (kind == TypeKind::Set && pointee == TypeKind::FixedArray) {
      fail("set 的元素不能是定长数组");
    }
    if (kind == TypeKind::Set && pointee == TypeKind::Vector) {
      fail("set 的元素不能是向量");
    }
    if (kind == TypeKind::Map) {
      validateDesc(altName);
      alt = kindOfName(altName);
      if (pointee == TypeKind::LongDouble) fail("map 的键不能是 long double");
      if (pointee == TypeKind::FixedArray) fail("map 的键不能是定长数组");
      if (pointee == TypeKind::Vector) fail("map 的键不能是向量");
    }
  }

void Checker::fillDesc(Expr& expr, const std::string& desc) {
    /* M-F：函数指针签名文本（typeName 就是规范签名）。方向 A：闭包同形。 */
    if (fnTypeText(desc) || closureTypeText(desc)) {
      expr.type = fnTypeText(desc) ? TypeKind::Fn : TypeKind::Closure;
      expr.typeName = desc;
      expr.pointee = TypeKind::None;
      expr.ptrDepth = 0;
      expr.volatilePointee = false;
      expr.constPointee = false;
      expr.alt = TypeKind::None;
      expr.altName.clear();
      return;
    }
    bool isConst = false;
    bool isVolatile = false;
    std::string rest = desc;
    for (;;) {
      if (rest.rfind("const ", 0) == 0) { isConst = true; rest = rest.substr(6); continue; }
      if (rest.rfind("volatile ", 0) == 0) { isVolatile = true; rest = rest.substr(9); continue; }
      break;
    }
    if (!rest.empty() && rest.back() == '*') {
      std::string baseText;
      int stars = 0;
      if (!pointerDescriptorStars(rest, baseText, stars)) {
        fail("指针类型描述不完整 " + desc);
      }
      if (baseText.rfind("const ", 0) == 0 || baseText.rfind("volatile ", 0) == 0) {
        fail("限定词只能写在类型最前面（不支持 T* const）");
      }
      if (baseText == "void") fail("不能指向 void");
      if (baseText.rfind("array[", 0) == 0 || baseText.rfind("list[", 0) == 0
        || baseText.rfind("set[", 0) == 0 || baseText.rfind("map[", 0) == 0
        || baseText.rfind("span[", 0) == 0 || fnTypeText(baseText) || closureTypeText(baseText)) {
        fail("集合/函数已经是引用，不能再写 *");
      }
      if (findClass(baseText) != nullptr) fail("类名本身就是指针 " + baseText);
      if (findInterface(baseText) != nullptr) fail("接口本身就是引用，不能再写 *");
      TypeKind baseKind = TypeKind::None;
      std::string baseName;
      int fixedFrac = 0;
      std::string vecElem;
      long long vecCount = 0;
      if (baseText == "byte" || baseText == "short" || baseText == "int" || baseText == "long"
        || baseText == "ushort" || baseText == "uint" || baseText == "ulong"
        || baseText == "usize" || baseText == "isize"
        || baseText == "float" || baseText == "double" || baseText == "float32"
        || baseText == "long double" || baseText == "boolean" || baseText == "char"
        || baseText == "string") {
        baseKind = kindOfName(baseText);
      } else if (splitFixedTypeText(baseText, fixedFrac)) {
        if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        if (fixedFrac < 0 || fixedFrac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
        baseKind = TypeKind::Fixed;
        baseName = fixedTypeText(fixedFrac);
      } else if (splitVectorTypeText(baseText, vecElem, vecCount)) {
        fail("向量是内联值类型，不能写 *（要取首元素地址请写 &v[0]）");
      } else if (findStruct(baseText) != nullptr) {
        baseKind = TypeKind::Struct;
        baseName = baseText;
      } else if (findUnion(baseText) != nullptr) {
        baseKind = TypeKind::Union;
        baseName = baseText;
      } else if (findEnum(baseText) != nullptr) {
        baseKind = findEnum(baseText)->underlying;
        baseName = baseText;
      } else {
        baseKind = kindOfName(baseText);
      }
      expr.type = TypeKind::Ptr;
      expr.pointee = baseKind;
      expr.typeName = baseName;
      expr.ptrDepth = stars;
      expr.constPointee = isConst;
      expr.volatilePointee = isVolatile;
      expr.readonly = false;
      expr.alt = TypeKind::None;
      expr.altName.clear();
      validatePointer(expr.type, expr.pointee, expr.typeName, expr.ptrDepth);
      return;
    }
    if (isConst || isVolatile) fail("const/volatile 只能修饰指针类型，要写 const T*");
    {
      int frac = 0;
      if (splitFixedTypeText(rest, frac)) {
        if (!zcp3_) fail("定点 fixed[F] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
        if (frac < 0 || frac > 31) fail("fixed 小数位数 F 必须在 0..31 之间");
        expr.type = TypeKind::Fixed;
        expr.typeName = fixedTypeText(frac);
        expr.pointee = TypeKind::None;
        expr.ptrDepth = 0;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        expr.constPointee = false;
        expr.volatilePointee = false;
        expr.readonly = false;
        return;
      }
      std::string velem;
      long long vcount = 0;
      if (splitVectorTypeText(rest, velem, vcount)) {
        validateVectorDesc(rest);
        expr.type = TypeKind::Vector;
        expr.typeName = rest;
        expr.pointee = kindOfName(velem);
        expr.ptrDepth = 0;
        expr.constPointee = false;
        expr.volatilePointee = false;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        expr.readonly = false;
        return;
      }
    }
    if (isSyntheticTypeDesc(rest)) {
      ensureSyntheticType(rest);
      expr.type = TypeKind::Struct;
      expr.typeName = rest;
      expr.pointee = TypeKind::None;
      expr.ptrDepth = 0;
      expr.alt = TypeKind::None;
      expr.altName.clear();
      expr.constPointee = false;
      expr.volatilePointee = false;
      expr.readonly = false;
      return;
    }
    /* M-B：span[元素]（typeName 是元素描述，与集合同一形状）。 */
    if (rest.rfind("span[", 0) == 0 && rest.back() == ']') {
      expr.type = TypeKind::Span;
      expr.typeName = unwrap(rest);
      expr.pointee = kindOfName(expr.typeName);
      expr.ptrDepth = 0;
      expr.constPointee = false;
      expr.volatilePointee = false;
      expr.alt = TypeKind::None;
      expr.altName.clear();
      return;
    }
    /* 方向 A：array[T, N] 定长数组（typeName 存完整规范文本）。 */
    {
      std::string elem;
      long long count = 0;
      if (splitFixedArrayText(rest, elem, count)) {
        expr.type = TypeKind::FixedArray;
        expr.typeName = rest;
        expr.pointee = kindOfName(elem);
        expr.ptrDepth = 0;
        expr.constPointee = false;
        expr.volatilePointee = false;
        expr.alt = TypeKind::None;
        expr.altName.clear();
        return;
      }
    }
    if (rest.rfind("array[", 0) == 0 || rest.rfind("list[", 0) == 0 || rest.rfind("set[", 0) == 0 || rest.rfind("map[", 0) == 0) {
      if (rest.rfind("array[", 0) == 0) expr.type = TypeKind::Array;
      else if (rest.rfind("list[", 0) == 0) expr.type = TypeKind::List;
      else if (rest.rfind("set[", 0) == 0) expr.type = TypeKind::Set;
      else expr.type = TypeKind::Map;
      expr.ptrDepth = 0;
      expr.constPointee = false;
      expr.volatilePointee = false;
      if (expr.type == TypeKind::Map) {
        splitMap(unwrap(rest), expr.typeName, expr.altName);
        expr.pointee = kindOfName(expr.typeName);
        expr.alt = kindOfName(expr.altName);
      } else {
        expr.typeName = unwrap(rest);
        expr.pointee = kindOfName(expr.typeName);
        expr.alt = TypeKind::None;
        expr.altName.clear();
      }
      return;
    }
    expr.alt = TypeKind::None;
    expr.altName.clear();
    expr.pointee = TypeKind::None;
    expr.ptrDepth = 0;
    expr.constPointee = false;
    expr.volatilePointee = false;
    if (findInterface(rest) != nullptr) {
      expr.type = TypeKind::Interface;
      expr.typeName = rest;
      return;
    }
    expr.type = kindOfName(rest);
    expr.typeName.clear();
    if (findEnum(rest) != nullptr || findClass(rest) != nullptr || findStruct(rest) != nullptr
      || findUnion(rest) != nullptr) expr.typeName = rest;
    if (expr.type == TypeKind::Ptr && findClass(rest) != nullptr) {
      expr.pointee = TypeKind::None;
      expr.ptrDepth = 1;
      expr.typeName = rest;
      return;
    }
    if (expr.type == TypeKind::Ptr) expr.ptrDepth = 1;
  }

  bool Checker::sameCollection(const Expr& expr, TypeKind kind, const std::string& typeName, const std::string& altName) const {
    return expr.type == kind && expr.typeName == typeName && expr.altName == altName;
  }

  bool Checker::fits(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind alt, const std::string& altName, ParamMode mode, TypeKind pointee, bool volatilePointee, bool constPointee, int ptrDepth) const {
    (void)alt;
    if (mode != ParamMode::None) {
      const bool pointeeOk = kind != TypeKind::Ptr
        || (expr.pointee == pointee && expr.volatilePointee == volatilePointee
            && expr.constPointee == constPointee
            && effectivePtrDepth(expr.type, expr.ptrDepth) == effectivePtrDepth(kind, ptrDepth));
      return assignableLValue(expr) && !readonlyLValue(expr) && expr.type == kind && expr.typeName == typeName
        && pointeeOk && expr.alt == alt && expr.altName == altName;
    }
    if (kind == TypeKind::Struct) return expr.type == TypeKind::Struct && expr.typeName == typeName;
    /* M-G：union 值只按同一 union 名收（裸重解释不跨类型隐式转换）。 */
    if (kind == TypeKind::Union) return expr.type == TypeKind::Union && expr.typeName == typeName;
    /* 方向 A：定长数组值按完整类型文本精确匹配（元素类型与长度都必须一致）。 */
    if (kind == TypeKind::FixedArray) return expr.type == TypeKind::FixedArray && expr.typeName == typeName;
    if (kind == TypeKind::Fixed) return expr.type == TypeKind::Fixed && expr.typeName == typeName;
    if (kind == TypeKind::Vector) return expr.type == TypeKind::Vector && expr.typeName == typeName;
    /* M-B：span 值只按同元素描述收（两字值语义同结构体）。 */
    if (kind == TypeKind::Span) return expr.type == TypeKind::Span && expr.typeName == typeName;
    /* M-F：fn 值按签名收；null 可以赋给 fn；失败性按加宽规则（可失败 fn 收不可失败函数地址）。
       值里没有失败性位——不可失败函数取址时编译器给的是“调用后把 r1 归零”的适配地址，
       所以加宽在任何拷贝路径上都成立。 */
    if (kind == TypeKind::Fn) {
      if (expr.kind == Expr::Kind::LitNull) return true;
      if (expr.type != TypeKind::Fn) return false;
      return fnFailsCompatible(typeName, expr.typeName);
    }
    if (kind == TypeKind::Closure) {
      if (expr.kind == Expr::Kind::LitNull) return true;
      if (expr.type != TypeKind::Closure) return false;
      return fnFailsCompatible(typeName, expr.typeName);
    }
    if (kind == TypeKind::Ptr) {
      if (expr.kind == Expr::Kind::LitNull) return true;
      if (expr.type != TypeKind::Ptr) return false;
      const int wantDepth = effectivePtrDepth(kind, ptrDepth);
      const int haveDepth = effectivePtrDepth(expr.type, expr.ptrDepth);
      if (wantDepth != haveDepth) return false;
      /* 调用方给出裸指针点类型时逐位一致；类引用 pointee=None，仍允许向基类加宽。 */
      if (pointee != TypeKind::None && expr.pointee != pointee) return false;
      /* M-D：volatile↔普通指针隐式互转拒绝；都是 volatile 时点类型逐位一致（不放宽）。 */
      if (expr.volatilePointee != volatilePointee) return false;
      /* 方向 C：一层 T* -> const T* 允许；const T* -> T* 必须显式转换。
         多层 T** -> const T** 有 const 漏洞，隐式拒绝（显式强转才放行）。 */
      if (expr.constPointee && !constPointee) return false;
      if (wantDepth >= 2 && constPointee && !expr.constPointee) return false;
      if (volatilePointee && (expr.pointee != pointee || expr.typeName != typeName)) return false;
      if (constPointee && (expr.pointee != pointee || expr.typeName != typeName)) return false;
      if (typeName.empty() || expr.typeName == typeName) return true;
      /* 类引用（Ptr + 类名）可以传给基类参数；裸指针没有类名，不放宽。 */
      if (wantDepth == 1 && pointee == TypeKind::None) return classDerivesFrom(expr.typeName, typeName);
      return false;
    }
    if (collection(kind)) {
      if (expr.kind == Expr::Kind::LitNull) return true;
      return sameCollection(expr, kind, typeName, altName);
    }
    if (kind == TypeKind::Interface) {
      if (expr.kind == Expr::Kind::LitNull) return true;
      if (expr.type == TypeKind::Interface) return expr.typeName == typeName;
      if (expr.type == TypeKind::Ptr) return classImplements(expr.typeName, typeName);
      return false;
    }
    /* 目标是枚举时只收同一个枚举。裸整数、别的枚举和运算结果都不能隐式充当。
       显式转换 `(枚举名)表达式` 在检查转换时写回枚举名，这里就能通过。
       枚举赋给整数仍走下面的加宽：目标类型名不是枚举。 */
    if (findEnum(typeName) != nullptr && expr.typeName != typeName) return false;
    if (isUnsigned(kind) && expr.kind == Expr::Kind::LitInt && !isUnsigned(expr.type)) {
      const int bits = intBits(kind);
      const long long number = expr.integer;
      return number >= 0 && (bits >= 64
        || static_cast<unsigned long long>(number) <= ((1ULL << bits) - 1));
    }
    return expr.type == kind || canWiden(expr.type, kind);
  }

  bool Checker::identicalArg(const Expr& expr, const Param& param) const {
    /* M-C：out/ref 形参的实参必须是可赋值左值；`f(out long)` 与 `f(long)` 是两个函数
       （同一左值两个都精确匹配时按多义拒绝，见 bad-out-overload）。
       M-D：volatile 位参与逐位比对。 */
    if (param.mode != ParamMode::None) {
      if (!assignableLValue(expr) || volatileDeref(expr) || readonlyLValue(expr)) return false;
      const bool pointeeOk = param.type != TypeKind::Ptr
        || (expr.pointee == param.pointee && expr.volatilePointee == param.volatilePointee
            && expr.constPointee == param.constPointee
            && effectivePtrDepth(expr.type, expr.ptrDepth) == effectivePtrDepth(param.type, param.ptrDepth));
      return expr.type == param.type && expr.typeName == param.typeName && pointeeOk
        && expr.alt == param.alt && expr.altName == param.altName;
    }
    return expr.type == param.type && expr.typeName == param.typeName && expr.pointee == param.pointee
      && expr.volatilePointee == param.volatilePointee && expr.constPointee == param.constPointee
      && effectivePtrDepth(expr.type, expr.ptrDepth) == effectivePtrDepth(param.type, param.ptrDepth)
      && expr.alt == param.alt && expr.altName == param.altName;
  }

  bool Checker::volatileOnlyMismatch(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind pointee, bool volatilePointee, bool constPointee, int ptrDepth) const {
    (void)constPointee;
    return kind == TypeKind::Ptr && expr.type == TypeKind::Ptr && expr.kind != Expr::Kind::LitNull
      && expr.volatilePointee != volatilePointee
      && effectivePtrDepth(expr.type, expr.ptrDepth) == effectivePtrDepth(kind, ptrDepth)
      && expr.pointee == pointee && expr.typeName == typeName;
  }

  bool Checker::constOnlyMismatch(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind pointee,
                                  bool volatilePointee, bool constPointee, int ptrDepth) const {
    return kind == TypeKind::Ptr && expr.type == TypeKind::Ptr && expr.kind != Expr::Kind::LitNull
      && expr.constPointee && !constPointee && expr.volatilePointee == volatilePointee
      && effectivePtrDepth(expr.type, expr.ptrDepth) == effectivePtrDepth(kind, ptrDepth)
      && expr.pointee == pointee && expr.typeName == typeName;
  }

  bool Checker::constWidenMismatch(const Expr& expr, TypeKind kind, const std::string& typeName, TypeKind pointee,
                                   bool volatilePointee, bool constPointee, int ptrDepth) const {
    return kind == TypeKind::Ptr && expr.type == TypeKind::Ptr && expr.kind != Expr::Kind::LitNull
      && effectivePtrDepth(kind, ptrDepth) >= 2
      && !expr.constPointee && constPointee && expr.volatilePointee == volatilePointee
      && effectivePtrDepth(expr.type, expr.ptrDepth) == effectivePtrDepth(kind, ptrDepth)
      && expr.pointee == pointee && expr.typeName == typeName;
  }

  bool Checker::volatileDeref(const Expr& expr) const {
    if (expr.kind == Expr::Kind::Unary && expr.op == Tok::Star && !expr.kids.empty()
      && expr.kids[0].volatilePointee) return true;
    return expr.kind == Expr::Kind::Binary && expr.op == Tok::LBracket && !expr.kids.empty()
      && expr.kids[0].type == TypeKind::Ptr && expr.kids[0].volatilePointee;
  }

  /* M-C：候选里有 out/ref 形参、对应实参却不是可赋值左值时，给专门诊断
     （不然只报「没有函数」，字面量当出参看不出错在哪）。 */
  void Checker::rejectOutArgShapes(const std::string& name, const std::vector<Expr>& args) const {
    for (const Function& function : *functions_) {
      if (function.name != name || function.params.size() != args.size()) continue;
      for (std::size_t index = 0; index < args.size(); index += 1) {
        if (function.params[index].mode != ParamMode::None && mapSubscript(args[index])) {
          fail("map 下标不能当 out/ref 实参");
        }
        if (function.params[index].mode != ParamMode::None && !assignableLValue(args[index])) {
          fail("out/ref 形参的实参必须是可赋值左值");
        }
        if (function.params[index].mode != ParamMode::None && readonlyLValue(args[index])) {
          fail("只读指针指向的值不能作为 out/ref 实参");
        }
        /* M-D：volatile 解引用不走出参通道（写回是普通 store，会丢 volatile 语义）。 */
        if (function.params[index].mode != ParamMode::None && volatileDeref(args[index])) {
          fail("volatile 解引用不能当 out/ref 实参");
        }
      }
    }
  }

  int Checker::pickOverload(const Function& self, const std::string& name, const std::vector<Expr>& args, int& widenedCount) const {
    int exact = -1;
    int widened = -1;
    widenedCount = 0;
    for (const int index : self.visible) {
      const Function& function = (*functions_)[static_cast<std::size_t>(index)];
      if (function.name != name || function.params.size() != args.size()) continue;
      bool same = true;
      bool fit = true;
      for (std::size_t param = 0; param < function.params.size(); param += 1) {
        const Param& want = function.params[param];
        if (!identicalArg(args[param], want)) same = false;
        if (!fits(args[param], want.type, want.typeName, want.alt, want.altName, want.mode, want.pointee, want.volatilePointee, want.constPointee, want.ptrDepth)) fit = false;
      }
      if (same) {
        if (exact >= 0) fail("调用 " + name + " 有多个完全匹配");
        exact = index;
      } else if (fit) {
        widened = index;
        widenedCount += 1;
      }
    }
    if (exact >= 0) return exact;
    if (widenedCount == 1) return widened;
    return -1;
  }

  int Checker::pickOverloadNames(const Function& self, const std::vector<std::string>& names,
                                 const std::string& displayName, const std::vector<Expr>& args,
                                 int& widenedCount, std::vector<std::string>& ambiguousCandidates) {
    ambiguousCandidates.clear();
    const std::set<std::string> wanted(names.begin(), names.end());
    int widened = -1;
    int widenedIndex = -1;
    std::vector<int> exact;
    for (const int index : self.visible) {
      const Function& function = (*functions_)[static_cast<std::size_t>(index)];
      if (wanted.count(function.name) == 0 || function.params.size() != args.size()) continue;
      bool same = true;
      bool fit = true;
      for (std::size_t param = 0; param < function.params.size(); param += 1) {
        const Param& want = function.params[param];
        if (!identicalArg(args[param], want)) same = false;
        if (!fits(args[param], want.type, want.typeName, want.alt, want.altName, want.mode, want.pointee, want.volatilePointee, want.constPointee, want.ptrDepth)) fit = false;
      }
      if (same) {
        exact.push_back(index);
      } else if (fit) {
        widened = index;
        widenedIndex = index;
        widenedCount += 1;
      }
    }
    if (!exact.empty()) {
      if (exact.size() > 1) {
        std::set<std::string> targetNames;
        for (const int index : exact) {
          targetNames.insert((*functions_)[static_cast<std::size_t>(index)].name);
        }
        if (targetNames.size() > 1) {
          ambiguousCandidates.assign(targetNames.begin(), targetNames.end());
          std::string list;
          for (const std::string& item : ambiguousCandidates) {
            if (!list.empty()) list += "、";
            list += item;
          }
          fail("调用 " + displayName + " 有歧义：候选 " + list);
        }
        fail("调用 " + displayName + " 有多个完全匹配");
      }
      return exact[0];
    }
    if (widenedIndex >= 0 && widenedCount == 1) return widened;
    return -1;
  }

  void Checker::layoutEnums(std::vector<EnumDecl>& enums) {
    for (const EnumDecl& decl : enums) {
      if (decl.underlying != TypeKind::Int && decl.underlying != TypeKind::Long
        && decl.underlying != TypeKind::UShort && decl.underlying != TypeKind::UInt
        && decl.underlying != TypeKind::ULong) {
        fail("枚举底层类型只能是 int、long、ushort、uint 或 ulong");
      }
      if (decl.values.empty()) fail("枚举至少要有一个值");
    }
    /* M-A：枚举值放开到常量表达式（`enum { A = sizeof(long) }`）——解析期只存初始化式，
       这里按声明序经 constantValue 折值；值表达式引用的其它枚举先折（DFS，成环拒绝）。 */
    std::map<std::string, int> state;
    for (EnumDecl& decl : enums) foldEnumDecl(decl, enums, state);
  }

  void Checker::validateVectorDesc(const std::string& desc) {
    std::string elem;
    long long count = 0;
    if (!splitVectorTypeText(desc, elem, count)) fail("向量类型不完整 " + desc);
    if (!zcp3_) fail("向量 vector[T, N] 只在 ZCP3/ZBIN 后端支持（--legacy 不支持）");
    if (count < 2 || count > 16) {
      fail("vector 长度 N 必须在 2..16 之间（得到 " + std::to_string(count) + "）");
    }
    if (elem != "byte" && elem != "boolean" && elem != "short" && elem != "ushort"
      && elem != "int" && elem != "uint" && elem != "long" && elem != "ulong"
      && elem != "usize" && elem != "isize" && elem != "char"
      && elem != "float32" && elem != "float" && elem != "double") {
      fail("vector 元素类型只接受固定宽度标量（byte/boolean/short/ushort/int/uint/long/ulong/char/float32/float/double）");
    }
  }

  long long Checker::vectorElementStrideBytes(const std::string& elemDesc) const {
    if (elemDesc == "byte" || elemDesc == "boolean") return 1;
    if (elemDesc == "short" || elemDesc == "ushort") return 2;
    if (elemDesc == "int" || elemDesc == "char" || elemDesc == "uint" || elemDesc == "float32") return 4;
    if (elemDesc == "long" || elemDesc == "ulong" || elemDesc == "usize" || elemDesc == "isize"
      || elemDesc == "float" || elemDesc == "double") return 8;
    fail("vector 元素类型没有稳定字节宽度 " + elemDesc);
  }

  int Checker::vectorWords(const std::string& typeName) const {
    std::string elem;
    long long count = 0;
    if (!splitVectorTypeText(typeName, elem, count)) fail("向量类型不完整 " + typeName);
    const long long stride = vectorElementStrideBytes(elem);
    if (count > 0 && stride > 0 && count > (9223372036854775807LL / stride)) {
      fail("向量总字节数溢出 " + typeName);
    }
    const long long total = count * stride;
    const long long words = (total + 7) / 8;
    if (words < 1 || words > 2147483647LL) fail("向量大小超出编译器限制 " + typeName);
    return static_cast<int>(words);
  }

  long long Checker::fixedArrayElementStrideBytes(const std::string& elemDesc) const {
    std::string inner;
    long long innerCount = 0;
    if (splitFixedArrayText(elemDesc, inner, innerCount)) {
      /* 嵌套定长数组按元素数组的存储大小（64 位字补齐后）作为外层步长。 */
      const int words = fixedArrayWords(elemDesc);
      return static_cast<long long>(words) * 8;
    }
    {
      int frac = 0;
      if (splitFixedTypeText(elemDesc, frac)) return 8;
      std::string velem;
      long long vcount = 0;
      if (splitVectorTypeText(elemDesc, velem, vcount)) {
        return static_cast<long long>(vectorWords(elemDesc)) * 8;
      }
    }
    const TypeKind kind = kindOfName(elemDesc);
    if (kind == TypeKind::Struct) {
      const StructDecl* decl = findStruct(elemDesc);
      if (decl == nullptr) fail("没有结构体 " + elemDesc);
      if (decl->packed) {
        if (decl->bits < 1) fail("packed 结构体布局未完成 " + elemDesc);
        return (decl->bits + 7) / 8;
      }
      if (decl->words < 1) fail("结构体布局未完成 " + elemDesc);
      return static_cast<long long>(decl->words) * 8;
    }
    if (kind == TypeKind::Union) {
      const UnionDecl* decl = findUnion(elemDesc);
      if (decl == nullptr) fail("没有 union " + elemDesc);
      if (decl->bits < 1) fail("union 布局未完成 " + elemDesc);
      return (decl->bits + 7) / 8;
    }
    if (kind == TypeKind::Byte || kind == TypeKind::Boolean) return 1;
    if (kind == TypeKind::Short || kind == TypeKind::UShort) return 2;
    if (kind == TypeKind::Int || kind == TypeKind::Char || kind == TypeKind::UInt
      || kind == TypeKind::Float32) return 4;
    if (kind == TypeKind::Long || kind == TypeKind::ULong || kind == TypeKind::Float
      || kind == TypeKind::Double || kind == TypeKind::Ptr) return 8;
    if (kind == TypeKind::LongDouble) return 16;
    fail("定长数组元素类型没有稳定字节宽度 " + elemDesc);
  }

  int Checker::fixedArrayWords(const std::string& typeName) const {
    std::string elem;
    long long count = 0;
    if (!splitFixedArrayText(typeName, elem, count)) fail("定长数组类型不完整 " + typeName);
    const long long stride = fixedArrayElementStrideBytes(elem);
    if (count > 0 && stride > 0 && count > (9223372036854775807LL / stride)) {
      fail("定长数组总字节数溢出 " + typeName);
    }
    const long long total = count * stride;
    const long long words = (total + 7) / 8;
    if (words < 1 || words > 2147483647LL) fail("定长数组大小超出编译器限制 " + typeName);
    return static_cast<int>(words);
  }

  void Checker::layoutStructs(std::vector<StructDecl>& structs, bool packedOnly) {
    std::map<std::string, int> state;
    const auto layoutOne = [&](auto&& self, StructDecl& decl) -> void {
      if (packedOnly && !decl.packed) return;
      const int mark = state[decl.name];
      if (mark == 2) return;
      if (mark == 1) fail("结构体成环 " + decl.name);
      state[decl.name] = 1;
      int words = 0;
      int bits = 0;
      const std::string declWhere = decl.file.empty() ? std::string()
        : decl.file + ":" + std::to_string(decl.line > 0 ? decl.line : 1) + ": ";
      for (Field& field : decl.fields) {
        try {
          resolveType(field.type, field.pointee, field.ptrDepth, field.typeName);
          repair(field.type, field.pointee, field.ptrDepth, field.alt, field.typeName, field.altName);
        } catch (const Error& error) {
          fail(declWhere + error.what());
        }
        if (field.type == TypeKind::Void || field.type == TypeKind::None) fail("字段类型不对 " + field.name);
        if (decl.packed && field.type == TypeKind::FixedArray) {
          fail(declWhere + "packed 结构体不能内嵌定长数组 " + field.name);
        }
        if (decl.packed && field.type == TypeKind::Vector) {
          fail(declWhere + "packed 结构体不能内嵌向量 " + field.name);
        }
        if (field.type == TypeKind::Struct) {
          StructDecl* nested = findStructMut(structs, field.typeName);
          if (nested == nullptr) fail("没有结构体 " + field.typeName);
          self(self, *nested);
          field.words = nested->words;
        } else if (field.type == TypeKind::FixedArray) {
          /* 方向 A：结构体字段内联定长数组；元素是结构体时先递归布局。 */
          std::string elem;
          long long count = 0;
          if (!splitFixedArrayText(field.typeName, elem, count)) fail("定长数组类型不完整 " + field.name);
          std::string elemDesc = elem;
          while (true) {
            std::string inner;
            long long innerCount = 0;
            if (splitFixedArrayText(elemDesc, inner, innerCount)) {
              elemDesc = inner;
              continue;
            }
            break;
          }
          if (StructDecl* nested = findStructMut(structs, elemDesc)) self(self, *nested);
          field.words = fixedArrayWords(field.typeName);
          if (field.words < 1) fail("定长数组字段没有大小 " + field.name);
        } else if (field.type == TypeKind::Vector) {
          field.words = vectorWords(field.typeName);
          if (field.words < 1) fail("向量字段没有大小 " + field.name);
        } else if (field.type == TypeKind::Span || field.type == TypeKind::Closure
          || field.type == TypeKind::LongDouble) {
          /* M-B：span 字段是两字（元素位地址 + 元素个数）。
             方向 A：closure 字段是两字（代码入口 + 环境指针），值语义同 span。 */
          field.words = 2;
        } else if (field.type == TypeKind::Union) {
          /* M-G：union 是裸重解释的值；普通结构体不内嵌 union（要组合请用指针）。
             批次 3A：Option/Result/tuple 的合成结构体允许值内联 union payload。 */
          if (!isSyntheticTypeDesc(decl.name)) fail("结构体字段不能内嵌 union " + field.name);
          field.words = unionWords(field.typeName);
        } else {
          field.words = 1;
        }
        field.owner = decl.name;
        if (!decl.packed) {
          field.offset = words * 64;
          field.width = field.words * 64;
          words += field.words;
          continue;
        }
        /* M-G：@Packed 字段按值自然宽度连续摆放、无填充；偏移是位偏移且必须 8 位对齐。 */
        const int width = memberBits(field.type, field.pointee, field.typeName);
        if (width < 0) fail(declWhere + "packed 结构体的字段只能是标量、指针、枚举或 packed 结构体 " + field.name);
        if (bits % 8 != 0) fail("packed 结构体的字段偏移必须是 8 位对齐 " + field.name);
        field.offset = bits;
        field.width = width;
        field.words = (width + 63) / 64;
        bits += width;
      }
      if (decl.fields.empty()) fail("结构体至少要有一个字段 " + decl.name);
      if (decl.packed) {
        /* sizeof(@Packed 结构) = 各字段宽度和上取整到 8 位（位）。 */
        decl.bits = (bits + 7) & ~7;
        decl.words = (decl.bits + 63) / 64;
        if (decl.words < 1) fail("结构体至少要有一个字段 " + decl.name);
      } else {
        if (words < 1) fail("结构体至少要有一个字段 " + decl.name);
        decl.words = words;
        decl.bits = 0;
      }
      state[decl.name] = 2;
    };
    for (StructDecl& decl : structs) layoutOne(layoutOne, decl);
  }

  /* M-G：union 布局——成员全在偏移 0（裸重解释、无 tag）；
     sizeof = 成员 sizeof 最大值（标量/指针按 M-A 的槽粒度 64，packed 结构体按 bits），
     值占 ceil(sizeof/64) 个 64 位字。成员必须是无析构的值类型。 */
  void Checker::layoutUnions(std::vector<UnionDecl>& unions) {
    for (UnionDecl& decl : unions) {
      int bits = 0;
      const std::string declWhere = decl.file.empty() ? std::string()
        : decl.file + ":" + std::to_string(decl.line > 0 ? decl.line : 1) + ": ";
      for (Field& field : decl.fields) {
        try {
          resolveType(field.type, field.pointee, field.ptrDepth, field.typeName);
          repair(field.type, field.pointee, field.ptrDepth, field.alt, field.typeName, field.altName);
        } catch (const Error& error) {
          fail(declWhere + error.what());
        }
        if (field.type == TypeKind::Void || field.type == TypeKind::None) fail("union 成员类型不对 " + field.name);
        if (field.type == TypeKind::FixedArray) fail(declWhere + "union 成员不能是定长数组 " + field.name);
        if (field.type == TypeKind::Vector) fail(declWhere + "union 成员不能是向量 " + field.name);
        /* 带 @Destruct 的类引用不得入 union（析构会按所有权跑，union 没有所有权语义）。 */
        if (field.type == TypeKind::Ptr && !field.typeName.empty() && findDtor(field.typeName) != nullptr) {
          fail("带 @Destruct 的类引用不能入 union " + field.name);
        }
        const int width = memberBits(field.type, field.pointee, field.typeName);
        if (width < 0) fail(declWhere + "union 成员只能是无析构的值类型（标量、指针、枚举或 packed 结构体）" + field.name);
        field.owner = decl.name;
        field.offset = 0;
        field.width = width;
        field.words = (width + 63) / 64;
        const int size = (field.type == TypeKind::Struct || field.type == TypeKind::LongDouble) ? width : 64;
        if (size > bits) bits = size;
      }
      if (decl.fields.empty()) fail("union 至少要有一个成员 " + decl.name);
      decl.bits = bits < 1 ? 64 : bits;
      decl.words = (decl.bits + 63) / 64;
    }
  }

  void Checker::resolveClassFields(std::vector<ClassDecl>& classes) {
    for (ClassDecl& decl : classes) {
      const std::string where = decl.file.empty() ? std::string()
        : decl.file + ":" + std::to_string(decl.line > 0 ? decl.line : 1) + ": ";
      for (Field& field : decl.fields) {
        try {
          resolveType(field.type, field.pointee, field.ptrDepth, field.typeName);
          repair(field.type, field.pointee, field.ptrDepth, field.alt, field.typeName, field.altName);
        } catch (const Error& error) {
          fail(where + error.what());
        }
        if (field.type == TypeKind::Struct) fail(where + "类字段不能内嵌结构体 " + field.name);
        /* M-G：union 是裸重解释的值，类字段是一字槽（同结构体不内嵌）。 */
        if (field.type == TypeKind::Union) fail(where + "类字段不能内嵌 union " + field.name);
        /* M-B：span 是两字值，类字段是一字槽（同结构体不内嵌）。 */
        if (field.type == TypeKind::Span) fail(where + "类字段不能内嵌 span " + field.name);
        /* 方向 A：闭包是两字值，类字段是一字槽；放到结构体字段或普通变量。 */
        if (field.type == TypeKind::Closure) fail(where + "类字段不能内嵌闭包 closure " + field.name);
        if (field.type == TypeKind::FixedArray) {
          fail(where + "类字段不能内嵌定长数组 " + field.name);
        }
        if (field.type == TypeKind::Vector) {
          fail(where + "类字段不能内嵌向量 " + field.name);
        }
        if (field.type == TypeKind::LongDouble) {
          fail(where + "类字段不能内嵌 long double " + field.name);
        }
        if (field.type == TypeKind::Void || field.type == TypeKind::None) fail(where + "字段类型不对 " + field.name);
      }
    }
  }

  void Checker::rejectForeignEnum(const std::string& destName, TypeKind dest, const std::string& srcName, TypeKind src) const {
    if (destName.empty() || findEnum(destName) == nullptr || !integral(dest)) return;
    if (srcName == destName) return;
    if (!srcName.empty() && findEnum(srcName) != nullptr && integral(src)) fail("枚举类型不同");
    const bool number = integral(src) || src == TypeKind::Char || src == TypeKind::Boolean
      || src == TypeKind::Float || src == TypeKind::Double
      || src == TypeKind::Float32 || src == TypeKind::LongDouble || src == TypeKind::Undefined;
    if (number) fail("整数不能隐式赋给枚举，要写枚举名或显式转换");
  }

  void Checker::rejectEnumArgs(const std::string& name, const std::vector<Expr>& args, std::size_t skip) const {
    const std::string shortName = shortFunctionName(name);
    for (const Function& function : *functions_) {
      if (function.name != name && shortFunctionName(function.name) != shortName) continue;
      if (function.params.size() != args.size() + skip) continue;
      for (std::size_t index = 0; index < args.size(); index += 1) {
        const Param& want = function.params[index + skip];
        rejectForeignEnum(want.typeName, want.type, args[index].typeName, args[index].type);
      }
    }
  }

  bool Checker::takeEnum(Expr& expr) {
    const std::size_t scope = expr.text.rfind("::");
    if (scope == std::string::npos) return false;
    std::string typeName = expr.text.substr(0, scope);
    const std::string valueName = expr.text.substr(scope + 2);
    if (typeName.find("::") == std::string::npos) {
      const std::vector<std::string> candidates = lookupNameCandidates(NameCategory::Type, typeName);
      if (candidates.size() > 1) {
        std::string list;
        for (const std::string& item : candidates) {
          if (!list.empty()) list += "、";
          list += item;
        }
        fail("枚举类型名 " + typeName + " 有歧义：候选 " + list);
      }
      if (candidates.size() == 1) typeName = candidates[0];
    }
    const EnumDecl* decl = findEnum(typeName);
    if (decl == nullptr) return false;
    checkTypeAccess(typeName);
    for (const EnumValue& item : decl->values) {
      if (item.name != valueName) continue;
      /* M-A：折值期间只认已折完的值（`名字::值` 成环时这里是假，明确报错而不是读未定值）。 */
      if (!item.folded) fail("枚举值循环引用 " + typeName + "::" + valueName);
      expr.kind = Expr::Kind::LitInt;
      expr.integer = item.value;
      expr.type = decl->underlying;
      expr.typeName = decl->name;
      expr.pointee = TypeKind::None;
      expr.volatilePointee = false;
      expr.constPointee = false;
      expr.readonly = false;
      expr.alt = TypeKind::None;
      expr.altName.clear();
      expr.text.clear();
      expr.kids.clear();
      return true;
    }
    fail("没有枚举值 " + valueName);
  }

}  // namespace sema
}  // namespace obr
