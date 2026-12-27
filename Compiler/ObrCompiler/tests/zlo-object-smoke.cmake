# P7 对象级链接最小闭包：直接消费 .zlo 的 CODE/SYMBOLS，不重新解析源码。
# 覆盖：导出函数、跨对象导入、本地 main 标号、layout 基址重定位、-S 对象拒绝。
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

run_or_fail("${OBRC}" --legacy -c a.obr -pie -slot 0 -o a.zlo)
run_or_fail("${OBRC}" --legacy -c b.obr -pie -slot 0 -I . -o b.zlo)
run_or_fail("${OBRLD}" --legacy a.zlo b.zlo -pie -slot 0 --object -zap -o app-object)

if(NOT EXISTS "${WORK}/app-object" OR NOT EXISTS "${WORK}/app-object.zap")
  message(FATAL_ERROR "对象级链接缺少最终映像或 ZAP 文本")
endif()

file(READ "${WORK}/app-object" app_hex HEX LIMIT 4)
if(NOT app_hex STREQUAL "5a504231" AND NOT app_hex STREQUAL "5a4e4231")
  message(FATAL_ERROR "对象级最终映像不是 ZPB1/ZNB1: ${app_hex}")
endif()

file(READ "${WORK}/app-object.zap" zap_text)
string(FIND "${zap_text}" "call zloAdd" add_call)
string(FIND "${zap_text}" "zzloAdd" stub_label)
string(FIND "${zap_text}" "zloAdd:" export_label)
if(add_call EQUAL -1 OR export_label EQUAL -1)
  message(FATAL_ERROR "对象级链接没有解析导入或缺少导出标号\n${zap_text}")
endif()
if(NOT stub_label EQUAL -1)
  message(FATAL_ERROR "对象级链接仍保留 zzloAdd 导入桩")
endif()

# 常量区与 static：对象自己带 __const_init，链接前导按顺序调用。
file(WRITE "${WORK}/c.obr" [=[
#VERSION 2

const string TITLE = "ok";

deRfun bump(): long {
  static long count = 0L;
  count = count + 1L;
  return count;
}

deRfun main(): int {
  if (length(TITLE) != 2) return 1;
  if (TITLE[0] != 'o') return 2;
  if (bump() != 1L) return 3;
  if (bump() != 2L) return 4;
  return 0;
}
]=])
run_or_fail("${OBRC}" --legacy -c c.obr -pie -slot 0 -o c.zlo)
run_or_fail("${OBRLD}" --legacy c.zlo --object -pie -slot 0 -zap -o app-const)
file(READ "${WORK}/app-const.zap" const_zap)
string(FIND "${const_zap}" "__const_init:" init_label)
string(FIND "${const_zap}" "link r6, o0___const_init" init_call)
if(init_label EQUAL -1 OR init_call EQUAL -1)
  message(FATAL_ERROR "对象级链接没有调用常量区初始化\n${const_zap}")
endif()
file(READ "${WORK}/app-const" const_hex HEX LIMIT 4)
if(NOT const_hex STREQUAL "5a504231" AND NOT const_hex STREQUAL "5a4e4231")
  message(FATAL_ERROR "常量区对象链接不是 ZPB1/ZNB1: ${const_hex}")
endif()

# 对象级 -debug：按对象 DEBUG 段合并最终 .debug，二进制字节不变。
run_or_fail("${OBRLD}" --legacy a.zlo b.zlo --object -pie -slot 0 -debug -o app-debug)
run_or_fail("${OBRLD}" --legacy a.zlo b.zlo --object -pie -slot 0 -o app-nodebug)
if(NOT EXISTS "${WORK}/app-debug.debug")
  message(FATAL_ERROR "对象级 -debug 没有生成 .debug")
endif()
file(READ "${WORK}/app-debug.debug" debug_text)
string(FIND "${debug_text}" "b.obr" debug_source)
if(debug_source EQUAL -1)
  message(FATAL_ERROR "对象级 .debug 没有 b.obr 源位置")
endif()
file(SHA256 "${WORK}/app-debug" debug_hash)
file(SHA256 "${WORK}/app-nodebug" nodebug_hash)
if(NOT debug_hash STREQUAL nodebug_hash)
  message(FATAL_ERROR "-debug 改变了对象级二进制字节")
endif()

# 动态导入：未解析符号保留 z<symbol> 桩，并写进链接目录。
file(WRITE "${WORK}/dyn.mr" [=[
deRfun extAdd(long a, long b): long;
]=])
file(WRITE "${WORK}/dyn.obr" [=[
#VERSION 2
import dyn;

deRfun main(): int {
  if (extAdd(1L, 2L) == 3L) return 0;
  return 1;
}
]=])
run_or_fail("${OBRC}" --legacy -c dyn.obr -pie -slot 0 -I . -o dyn.zlo)
run_or_fail("${OBRLD}" --legacy dyn.zlo --object -pie -slot 0 --dynamic -zap -o app-dynamic)
file(READ "${WORK}/app-dynamic.zap" dynamic_zap)
string(FIND "${dynamic_zap}" "zextAdd:" dynamic_stub)
string(FIND "${dynamic_zap}" "call zextAdd" dynamic_call)
if(dynamic_stub EQUAL -1 OR dynamic_call EQUAL -1)
  message(FATAL_ERROR "对象级 --dynamic 没有保留导入桩\n${dynamic_zap}")
endif()
execute_process(COMMAND "${OBRLD}" --legacy dyn.zlo --object -pie -slot 0 -o app-static
  WORKING_DIRECTORY "${WORK}" RESULT_VARIABLE static_result
  OUTPUT_VARIABLE static_output ERROR_VARIABLE static_error)
if(static_result EQUAL 0)
  message(FATAL_ERROR "对象级链接错误接受了未解析导入")
endif()
string(FIND "${static_error}" "extAdd" unresolved_word)
if(unresolved_word EQUAL -1)
  message(FATAL_ERROR "未解析导入的错误不明确:\n${static_error}")
endif()
run_or_fail("${OBRLD}" --legacy dyn.zlo --object -pie -slot 0 --dynamic-module dyn -o app-dynamic-mod)
execute_process(COMMAND "${OBRLD}" --legacy dyn.zlo --object -pie -slot 0 --dynamic-module other -o app-dynamic-other
  WORKING_DIRECTORY "${WORK}" RESULT_VARIABLE other_result
  OUTPUT_VARIABLE other_output ERROR_VARIABLE other_error)
if(other_result EQUAL 0)
  message(FATAL_ERROR "对象级 --dynamic-module 放行了错误模块")
endif()

# 动态库路径：没有 main，导出 zloAdd，输出 .zdll。
run_or_fail("${OBRC}" --legacy -c a.obr -shared -slot 0 -o a-shared.zlo)
run_or_fail("${OBRLD}" --legacy a-shared.zlo --object -shared -slot 0 -o lib-object)
if(NOT EXISTS "${WORK}/lib-object.zdll")
  message(FATAL_ERROR "对象级动态库没有生成 .zdll")
endif()
file(READ "${WORK}/lib-object.zdll" lib_hex HEX LIMIT 4)
if(NOT lib_hex STREQUAL "5a504231" AND NOT lib_hex STREQUAL "5a4e4231")
  message(FATAL_ERROR "对象级动态库不是 ZPB1/ZNB1: ${lib_hex}")
endif()

# 归档入口：同一个对象级链接从 .zla 读取成员。
run_or_fail("${OBRAR}" --legacy r lib.zla a.zlo b.zlo)
run_or_fail("${OBRLD}" --legacy lib.zla --object -pie -slot 0 -o app-archive)
file(READ "${WORK}/app-archive" archive_hex HEX LIMIT 4)
if(NOT archive_hex STREQUAL "5a504231" AND NOT archive_hex STREQUAL "5a4e4231")
  message(FATAL_ERROR "对象级归档链接不是 ZPB1/ZNB1: ${archive_hex}")
endif()

# `-c -S` 源对象没有 CODE，对象级链接必须明确拒绝。
run_or_fail("${OBRC}" --legacy -c -S a.obr -o a-source.zlo)
execute_process(COMMAND "${OBRLD}" --legacy a-source.zlo -pie -slot 0 --object -o app-source
  WORKING_DIRECTORY "${WORK}" RESULT_VARIABLE source_result
  OUTPUT_VARIABLE source_output ERROR_VARIABLE source_error)
if(source_result EQUAL 0)
  message(FATAL_ERROR "对象级链接错误接受了 -S 源对象")
endif()
string(FIND "${source_error}" "CODE" code_word)
if(code_word EQUAL -1)
  message(FATAL_ERROR "拒绝 -S 对象时没有说明 CODE 缺失:\n${source_error}")
endif()

message(STATUS "zlo-object-smoke ok")
