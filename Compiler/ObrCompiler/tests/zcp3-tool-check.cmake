file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

set(ASM "${WORK}/sample.zcp3")
set(BIN "${WORK}/sample.bin")
set(SITES "${WORK}/sites.tsv")
file(WRITE "${ASM}" "; smoke\nconst r1,0,0,0,0,42\njz 0,r2,0,0,0,16\nhalt\n")
file(WRITE "${SITES}" "10\tmain.obr\tmain\n11\tmain.obr\tmain\n12\tmain.obr\tmain\n")

execute_process(
  COMMAND "${ZCP3TOOL}" asm "${ASM}" --base-pc 0x1000 -o "${BIN}"
  RESULT_VARIABLE result
  OUTPUT_VARIABLE output
  ERROR_VARIABLE error
)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "zcp3-tool asm failed: ${output}\n${error}")
endif()
string(FIND "${output}" "0x0000000000001000  #0  const r1,0,0,0,0,42" found)
if(found EQUAL -1)
  message(FATAL_ERROR "asm listing missing const: ${output}")
endif()

execute_process(
  COMMAND "${ZCP3TOOL}" disasm "${BIN}" --base-pc 0x1000 --sites "${SITES}"
  RESULT_VARIABLE result
  OUTPUT_VARIABLE output
  ERROR_VARIABLE error
)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "zcp3-tool disasm failed: ${output}\n${error}")
endif()
string(FIND "${output}" "halt" found)
if(found EQUAL -1)
  message(FATAL_ERROR "disasm listing missing halt: ${output}")
endif()
string(FIND "${output}" "line=10 file=main.obr function=main" found)
if(found EQUAL -1)
  message(FATAL_ERROR "disasm missing source site: ${output}")
endif()

execute_process(
  COMMAND "${ZCP3TOOL}" step "${BIN}" --base-pc 0x1000 --pc 0x1010 --sites "${SITES}" --reg r2=0
  RESULT_VARIABLE result
  OUTPUT_VARIABLE output
  ERROR_VARIABLE error
)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "zcp3-tool step failed: ${output}\n${error}")
endif()
string(FIND "${output}" "nextPc=0x0000000000001030" found)
if(found EQUAL -1)
  message(FATAL_ERROR "step jz taken target missing: ${output}")
endif()
string(FIND "${output}" "branchTaken=true" found)
if(found EQUAL -1)
  message(FATAL_ERROR "step branch flag missing: ${output}")
endif()
string(FIND "${output}" "source=main.obr:11 function=main" found)
if(found EQUAL -1)
  message(FATAL_ERROR "step source site missing: ${output}")
endif()

set(BAD "${WORK}/bad.zcp3")
file(WRITE "${BAD}" "nop\nload r1,r2,0,0,3,0\n")
execute_process(
  COMMAND "${ZCP3TOOL}" asm "${BAD}" --base-pc 0x4000
  RESULT_VARIABLE result
  OUTPUT_VARIABLE output
  ERROR_VARIABLE error
)
if(result EQUAL 0)
  message(FATAL_ERROR "zcp3-tool accepted invalid load width")
endif()
string(FIND "${error}" "line 2" found)
if(found EQUAL -1)
  message(FATAL_ERROR "asm error missing line: ${error}")
endif()
string(FIND "${error}" "instruction #1" found)
if(found EQUAL -1)
  message(FATAL_ERROR "asm error missing instruction: ${error}")
endif()
string(FIND "${error}" "pc=0x0000000000004010" found)
if(found EQUAL -1)
  message(FATAL_ERROR "asm error missing pc: ${error}")
endif()
string(FIND "${error}" "field=W" found)
if(found EQUAL -1)
  message(FATAL_ERROR "asm error missing field: ${error}")
endif()

execute_process(
  COMMAND "${ZCP3TOOL}" map --sites "${SITES}" --base-pc 0x1000 --line 12 --json
  RESULT_VARIABLE result
  OUTPUT_VARIABLE output
  ERROR_VARIABLE error
)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "zcp3-tool map failed: ${output}\n${error}")
endif()
string(FIND "${output}" "\"pc\":4128" found)
if(found EQUAL -1)
  message(FATAL_ERROR "map line->pc missing: ${output}")
endif()

execute_process(
  COMMAND "${ZCP3TOOL}" registry --json
  RESULT_VARIABLE result
  OUTPUT_VARIABLE output
  ERROR_VARIABLE error
)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "zcp3-tool registry failed: ${output}\n${error}")
endif()
string(JSON registryLength LENGTH "${output}")
if(NOT registryLength EQUAL 56)
  message(FATAL_ERROR "registry length ${registryLength} != 56")
endif()

message(STATUS "zcp3-tool-check ok")
