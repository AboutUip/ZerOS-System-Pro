#pragma once

#include "../Ast.hpp"

#include <string>

namespace obr {

struct OpcodeSpec {
  const char* name;
  const char* opcode;
  TypeKind ret;
  int count;
  int arg0;
  bool resultR6;
  bool copyLast;
};

const OpcodeSpec* opcodeSpec(const std::string& name);
/* 名字与参数、返回类型都和指令表一致，才是那条指令。同名但形状不同的仍是普通函数。 */
bool matchesOpcode(const Function& function);
void bindOpcode(Function& function);
bool libraryFunction(const Function& function);

}  // namespace obr
