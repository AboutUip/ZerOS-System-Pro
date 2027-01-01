#include "Lowering.hpp"
#include "../type/Type.hpp"

#include <cctype>

namespace obr {
namespace {
bool gBlockLowerEnabled = true;
}

void setBlockLowerEnabled(bool enabled) { gBlockLowerEnabled = enabled; }
bool blockLowerEnabled() { return gBlockLowerEnabled; }

/* 标号和链接目录都不能带冒号。obr::print::out 的符号是 obr_print_out。
   同一个导出名有多份时，后面再接参数类型，避免两份重载写成同一个 .zdll 符号。 */
std::string linkSymbol(const std::string& name) {
  std::string symbol;
  for (std::size_t index = 0; index < name.size(); index += 1) {
    if (name[index] == ':' && index + 1 < name.size() && name[index + 1] == ':') {
      symbol.push_back('_');
      index += 1;
      continue;
    }
    symbol.push_back(name[index]);
  }
  return symbol;
}

/* 参数类型收成符号里允许的字符。没有参数时是空串。
   M-C：out/ref 修饰词与 pointee 都进符号（修 `long*`/`string*` 同符号碰撞）。 */
std::string paramSymbol(const Function& function) {
  std::string text;
  for (const Param& param : function.params) {
    if (!text.empty()) text.push_back('_');
    const std::string part = typeText(param.type, param.typeName, param.alt, param.altName, param.pointee, param.volatilePointee, param.mode, param.constPointee, param.ptrDepth);
    for (const char unit : part) {
      const unsigned char byte = static_cast<unsigned char>(unit);
      text.push_back(std::isalnum(byte) ? static_cast<char>(byte) : '_');
    }
  }
  return text;
}

}  // namespace obr
