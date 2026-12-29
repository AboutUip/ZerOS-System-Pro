#pragma once

#include "TypeKind.hpp"

#include <string>
#include <vector>

namespace obr {

bool numeric(TypeKind type);
bool floating(TypeKind type);
bool integral(TypeKind type);
bool isUnsigned(TypeKind type);
int intBits(TypeKind type);
TypeKind promote(TypeKind left, TypeKind right);
bool labelText(const std::string& text);
bool canWiden(TypeKind from, TypeKind to);
/* 多级指针层数：kind==Ptr 时 0 按一层兼容，非 Ptr 返回 0。 */
int effectivePtrDepth(TypeKind kind, int depth);
/* 赋值收窄：long→int/short、int→short（存量有符号口径）。
   ushort/uint/ulong 只允许安全加宽，窄化与符号改变一律显式转换。
   byte 不与别的数值混用。枚举不走这里。 */
bool integerNarrowing(TypeKind from, TypeKind to);
const char* nameOf(TypeKind type);
bool collection(TypeKind type);
/* 方向 A：内联定长数组 array[T, N]（值类型，与堆集合 array[T] 分开）。
   规范类型文本是完整的 `array[<元素描述>,<N>]`，存在 typeName；N 必须是正整数
   字面量（编译期常量）。pointee 存元素类型（布局时重算）。 */
bool positiveIntText(const std::string& text, long long& value);
bool splitFixedArrayText(const std::string& text, std::string& elem, long long& count);
std::string fixedArrayText(const std::string& elem, long long count);
/* 批次 3B：定点 fixed<F>（64 位有符号原始值，F 个小数位）与向量 vector<T,N>
   的规范描述文本。fixed 只接受非负十进制 F；vector 逗号在顶层切分。 */
bool splitFixedTypeText(const std::string& text, int& fracBits);
std::string fixedTypeText(int fracBits);
bool splitVectorTypeText(const std::string& text, std::string& elem, long long& count);
std::string vectorTypeText(const std::string& elem, long long count);
bool isVectorElementKind(TypeKind kind);
/* 批次 3A：元组 tuple[T1,T2,...] 与 Option[T]/Result[T,E] 的规范描述文本
   使用 `tuple<A,B>` / `Option<A>` / `Result<A,B>`（与泛型实例文本同形）。 */
bool splitSyntheticTypeText(const std::string& text, std::string& base, std::vector<std::string>& args);
bool isSyntheticTypeDesc(const std::string& text);
std::string syntheticTypeText(const std::string& base, const std::vector<std::string>& args);
/** 把类型写成 `list[long]`、`map[string,long]` 这种表面。标量只用 kind。
    M-C：pointee 进指针文本（修 `long*` / `string*` 同符号碰撞），out/ref 修饰词进签名文本。
    M-D：volatilePointee 让 `volatile long*` 与 `long*` 在签名/mangling 里分开。
    M-F：Fn 的 typeName 就是完整签名文本（`fn(long):long` / `@Fails fn(long):long`）。 */
std::string typeText(TypeKind kind, const std::string& typeName, TypeKind alt, const std::string& altName,
                     TypeKind pointee = TypeKind::None, bool volatilePointee = false, ParamMode mode = ParamMode::None,
                     bool constPointee = false, int ptrDepth = 0);

/* ===== M-F：函数指针类型文本 =====
   规范形 `fn(参数,参数):返回`，可失败形 `@Fails fn(...)`。值是一个 64 位代码地址，
   不带闭包上下文。签名文本参与赋值/实参/重载/接口比对与 mangling。 */

/** 文本是不是函数指针类型（`fn(` 或 `@Fails fn(` 开头）。 */
bool fnTypeText(const std::string& text);

/** 方向 A：文本是不是闭包类型（`closure(` 或 `@Fails closure(` 开头）。
    旧 fn 仍是单字裸代码地址；closure 是两字（代码入口 + 环境指针）。 */
bool closureTypeText(const std::string& text);

/** 可失败函数指针类型（`@Fails fn(...)`）。 */
bool fnTypeFails(const std::string& text);

/** 拆签名：params 是各形参描述（可带 `out `/`ref ` 前缀），ret 是返回描述。
    文本不合法时返回 false。 */
bool fnTypeParts(const std::string& text, std::vector<std::string>& params, std::string& ret);

/** 参数描述开头的 out/ref 修饰词；rest 得到去掉修饰词的类型描述。 */
ParamMode fnParamMode(const std::string& desc, std::string& rest);

/** 形参序列与返回类型完全一致（失败性不参与）。 */
bool fnSameSignature(const std::string& left, const std::string& right);

/** 失败性加宽：可失败 fn 可以指向不可失败函数（dest fails 收 non-fails 源）；
    反之拒绝。参数/返回必须完全一致。 */
bool fnFailsCompatible(const std::string& dest, const std::string& source);

}  // namespace obr
