# P1.5-C 第一片：目录模块、平铺模块、只读清单，以及拒绝例。
file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

function(expect_ok name)
  cmake_parse_arguments(ARG "" "" "COMMAND" ${ARGN})
  execute_process(
    COMMAND ${ARG_COMMAND}
    RESULT_VARIABLE result
    OUTPUT_VARIABLE output
    ERROR_VARIABLE error
  )
  if(NOT result EQUAL 0)
    message(FATAL_ERROR "${name} 应该编过\n命令: ${ARG_COMMAND}\nstdout:\n${output}\nstderr:\n${error}")
  endif()
  message(STATUS "P1.5-C 编过 ${name}")
endfunction()

function(expect_fail name needle)
  cmake_parse_arguments(ARG "" "" "COMMAND" ${ARGN})
  execute_process(
    COMMAND ${ARG_COMMAND}
    RESULT_VARIABLE result
    OUTPUT_VARIABLE output
    ERROR_VARIABLE error
  )
  if(result EQUAL 0)
    message(FATAL_ERROR "${name} 应该拒绝\n命令: ${ARG_COMMAND}")
  endif()
  string(FIND "${error}${output}" "${needle}" at)
  if(at EQUAL -1)
    message(FATAL_ERROR "${name} 的诊断里没有「${needle}」\nstdout:\n${output}\nstderr:\n${error}")
  endif()
  message(STATUS "P1.5-C 拒绝 ${name}: ${needle}")
endfunction()

set(ex "${SOURCE}/examples")
set(fix "${SOURCE}/tests/p15c")
set(sys "${REPO}/ZerOS-PRO/Resource/User")

expect_ok("lib.a 清单链接"
  COMMAND "${OBRC}" "${ex}/p15c/use-lib.obr" -zap -o "${WORK}/use-lib")

expect_ok("平铺 leaf 清单链接"
  COMMAND "${OBRC}" "${ex}/p15c/flat/use-flat.obr" -o "${WORK}/use-flat")
expect_ok("import obr.sys 仍解析 obr.sys.mr"
  COMMAND "${OBRC}" "${fix}/use-sys.obr" -I "${sys}" -o "${WORK}/use-sys")
expect_ok("显式交出平铺实现，不靠清单"
  COMMAND "${OBRC}" "${fix}/nomanifest/use.obr" "${fix}/nomanifest/lib/a.obr" -o "${WORK}/explicit")
expect_ok("旧平铺 const_header"
  COMMAND "${OBRC}" "${ex}/const-import.obr" -o "${WORK}/const-import")
expect_ok("旧平铺 obr.math"
  COMMAND "${OBRC}" "${ex}/math.obr" -o "${WORK}/math")
expect_ok("目录头 pkg.constpack"
  COMMAND "${OBRC}" "${ex}/pkg-import.obr" -o "${WORK}/pkg-import")
expect_ok("目录头转发声明 pkg.forward"
  COMMAND "${OBRC}" "${ex}/pkg-forward.obr" -o "${WORK}/pkg-forward")
expect_ok("没有 import 的 main"
  COMMAND "${OBRC}" "${ex}/main.obr" -o "${WORK}/main")

expect_fail("只 import 不交实现、也没有清单"
  "没有函数"
  COMMAND "${OBRC}" "${ex}/program.obr" -o "${WORK}/program-alone")
expect_fail("没有清单时不自动链旁边的 .obr"
  "没有函数"
  COMMAND "${OBRC}" "${fix}/nomanifest/use.obr" -o "${WORK}/nomanifest")
expect_fail("平铺和目录同名"
  "模块名对应了两个头文件"
  COMMAND "${OBRC}" "${fix}/both/use.obr" -o "${WORK}/both")
expect_fail("examples 里的 dup.mod"
  "模块名对应了两个头文件"
  COMMAND "${OBRC}" "${ex}/bad-import-duplicate.obr" -o "${WORK}/dup-example")
expect_fail("清单路径 .."
  "清单路径不能包含 .."
  COMMAND "${OBRC}" "${fix}/dotdot/use.obr" -o "${WORK}/dotdot")
expect_fail("清单绝对路径"
  "清单路径不能是绝对路径"
  COMMAND "${OBRC}" "${fix}/absolute/use.obr" -o "${WORK}/absolute")
expect_fail("清单里的模块重复"
  "清单里的模块重复"
  COMMAND "${OBRC}" "${fix}/dupmod/use.obr" -o "${WORK}/dupmod")
expect_fail("两个目录各有一份模块"
  "模块名对应了两个头文件"
  COMMAND "${OBRC}" "${fix}/twodir/use.obr" -I "${fix}/twodir/left" -I "${fix}/twodir/right" -o "${WORK}/twodir")

message(STATUS "p15c-module-smoke ok")
