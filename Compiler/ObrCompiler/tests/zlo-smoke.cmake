# P1 最小双对象链接：a 导出函数，b 通过头文件调用，obrld 生成可执行映像。
file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

file(WRITE "${WORK}/a.mr" [=[
deRfun zloAdd(long a, long b): long;
]=])

file(WRITE "${WORK}/a.obr" [=[
export deRfun zloAdd(long a, long b): long {
  return a + b;
}
]=])

file(WRITE "${WORK}/b.obr" [=[
#VERSION 2
import a;

deRfun main(): int {
  long value = zloAdd(2L, 3L);
  if (value == 5L) {
    return 0;
  }
  return 1;
}
]=])

function(run_or_fail)
  execute_process(COMMAND ${ARGV} WORKING_DIRECTORY "${WORK}"
    RESULT_VARIABLE result OUTPUT_VARIABLE output ERROR_VARIABLE error)
  if(NOT result EQUAL 0)
    message(FATAL_ERROR "命令失败: ${ARGV}\nstdout:\n${output}\nstderr:\n${error}")
  endif()
endfunction()

run_or_fail("${OBRC}" --legacy -c a.obr -o a.zlo)
run_or_fail("${OBRC}" --legacy -c b.obr -I . -o b.zlo)
run_or_fail("${OBRLD}" --legacy a.zlo b.zlo -pie -slot 0 -debug -o app)

if(NOT EXISTS "${WORK}/a.zlo" OR NOT EXISTS "${WORK}/b.zlo" OR NOT EXISTS "${WORK}/app")
  message(FATAL_ERROR "缺少 .zlo 或最终映像")
endif()

file(READ "${WORK}/a.zlo" a_hex HEX LIMIT 4)
if(NOT a_hex STREQUAL "5a4c4f31")
  message(FATAL_ERROR "a.zlo 魔数不是 ZLO1: ${a_hex}")
endif()
file(READ "${WORK}/app" app_hex HEX LIMIT 4)
if(NOT app_hex STREQUAL "5a504231" AND NOT app_hex STREQUAL "5a4e4231")
  message(FATAL_ERROR "最终映像不是 ZPB1/ZNB1: ${app_hex}")
endif()

# 对象不写宿主绝对路径，也不写 slot/window 绑定。
file(READ "${WORK}/a.zlo" a_text)
string(FIND "${a_text}" "C:/" c_drive)
string(FIND "${a_text}" "D:/" d_drive)
string(FIND "${a_text}" "-slot" slot_text)
if(NOT c_drive EQUAL -1 OR NOT d_drive EQUAL -1 OR NOT slot_text EQUAL -1)
  message(FATAL_ERROR "a.zlo 含宿主绝对路径或 slot 绑定")
endif()

message(STATUS "zlo-smoke ok")
