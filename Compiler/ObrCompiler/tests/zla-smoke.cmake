# P5 最小归档链接：两个 .zlo 打成 .zla，obrld 直接链接归档。
file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

file(WRITE "${WORK}/a.mr" [=[
deRfun zlaAdd(long a, long b): long;
]=])

file(WRITE "${WORK}/a.obr" [=[
export deRfun zlaAdd(long a, long b): long {
  return a + b;
}
]=])

file(WRITE "${WORK}/b.obr" [=[
#VERSION 2
import a;

deRfun main(): int {
  if (zlaAdd(4L, 5L) == 9L) {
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
run_or_fail("${OBRAR}" --legacy r app.zla a.zlo b.zlo)
run_or_fail("${OBRLD}" --legacy app.zla -pie -slot 0 -o app)

if(NOT EXISTS "${WORK}/app.zla" OR NOT EXISTS "${WORK}/app")
  message(FATAL_ERROR "缺少 .zla 或最终映像")
endif()

file(READ "${WORK}/app.zla" archive_hex HEX LIMIT 4)
if(NOT archive_hex STREQUAL "5a4c4131")
  message(FATAL_ERROR "归档魔数不是 ZLA1: ${archive_hex}")
endif()
file(READ "${WORK}/app" app_hex HEX LIMIT 4)
if(NOT app_hex STREQUAL "5a504231" AND NOT app_hex STREQUAL "5a4e4231")
  message(FATAL_ERROR "最终映像不是 ZPB1/ZNB1: ${app_hex}")
endif()
file(READ "${WORK}/app.zla" archive_text)
string(FIND "${archive_text}" "C:/" c_drive)
string(FIND "${archive_text}" "D:/" d_drive)
if(NOT c_drive EQUAL -1 OR NOT d_drive EQUAL -1)
  message(FATAL_ERROR "app.zla 含宿主绝对路径")
endif()

message(STATUS "zla-smoke ok")
