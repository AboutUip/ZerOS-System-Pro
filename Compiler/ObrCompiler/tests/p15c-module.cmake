# P1.5-C：目录模块、平铺模块、只读清单、本地 zdll 路径，以及拒绝例。
file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

# ZDLL 是「模块名 相对路径」。完整编译应在标准输出恰好写一行 `zdll ${ZDLL}`。
# NO_ZDLL：没有这一行的旧清单，以及 -c，都不该写出 zdll 行。
function(expect_ok name)
  cmake_parse_arguments(ARG "NO_ZDLL" "ZDLL" "COMMAND" ${ARGN})
  execute_process(
    COMMAND ${ARG_COMMAND}
    RESULT_VARIABLE result
    OUTPUT_VARIABLE output
    ERROR_VARIABLE error
  )
  if(NOT result EQUAL 0)
    message(FATAL_ERROR "${name} 应该编过\n命令: ${ARG_COMMAND}\nstdout:\n${output}\nstderr:\n${error}")
  endif()
  if(NOT "${ARG_ZDLL}" STREQUAL "")
    set(line "zdll ${ARG_ZDLL}")
    string(FIND "${output}" "${line}" at)
    if(at EQUAL -1)
      message(FATAL_ERROR "${name} 没有读回 ${line}\nstdout:\n${output}\nstderr:\n${error}")
    endif()
    string(LENGTH "${line}" width)
    string(LENGTH "${output}" total)
    math(EXPR next "${at} + ${width}")
    if(next LESS total)
      string(SUBSTRING "${output}" ${next} 1 tail)
      if(NOT tail STREQUAL "\n" AND NOT tail STREQUAL "\r")
        message(FATAL_ERROR "${name} 读回的不是整行 ${line}\nstdout:\n${output}")
      endif()
    endif()
    string(REPLACE "${line}" "" stripped "${output}")
    string(LENGTH "${stripped}" left)
    math(EXPR removed "${total} - ${left}")
    if(NOT removed EQUAL width)
      message(FATAL_ERROR "${name} 应恰好读回一次 ${line}\nstdout:\n${output}")
    endif()
    message(STATUS "P1.5-C 读回 ${line}")
  endif()
  if(ARG_NO_ZDLL)
    if(output MATCHES "(^|\n)zdll ")
      message(FATAL_ERROR "${name} 不该留下 zdll 路径\nstdout:\n${output}")
    endif()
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
  if(NOT "${needle}" STREQUAL "*" AND at EQUAL -1)
    message(FATAL_ERROR "${name} 的诊断里没有「${needle}」\nstdout:\n${output}\nstderr:\n${error}")
  endif()
  message(STATUS "P1.5-C 拒绝 ${name}: ${needle}")
endfunction()

set(ex "${SOURCE}/examples")
set(fix "${SOURCE}/tests/p15c")
set(sys "${REPO}/ZerOS-PRO/Resource/User")

expect_ok("lib.a 清单链接"
  NO_ZDLL
  COMMAND "${OBRC}" --legacy "${ex}/p15c/use-lib.obr" -zap -o "${WORK}/use-lib")

expect_ok("平铺 leaf 清单链接"
  NO_ZDLL
  COMMAND "${OBRC}" --legacy "${ex}/p15c/flat/use-flat.obr" -o "${WORK}/use-flat")
expect_ok("import obr.sys 仍解析 obr.sys.mr"
  COMMAND "${OBRC}" --legacy "${fix}/use-sys.obr" -I "${sys}" -I "${REPO}/ZerOS-PRO/Hardware/Memory" -I "${REPO}/ZerOS-PRO/Hardware/Motherboard" -o "${WORK}/use-sys")
expect_ok("显式交出平铺实现，不靠清单"
  COMMAND "${OBRC}" --legacy "${fix}/nomanifest/use.obr" "${fix}/nomanifest/lib/a.obr" -o "${WORK}/explicit")
expect_ok("旧平铺 const_header"
  COMMAND "${OBRC}" --legacy "${ex}/const-import.obr" -o "${WORK}/const-import")
expect_ok("旧平铺 obr.sys.math"
  COMMAND "${OBRC}" --legacy "${ex}/math.obr" -o "${WORK}/math")
expect_ok("目录头 pkg.constpack"
  COMMAND "${OBRC}" --legacy "${ex}/pkg-import.obr" -o "${WORK}/pkg-import")
expect_ok("目录头转发声明 pkg.forward"
  COMMAND "${OBRC}" --legacy "${ex}/pkg-forward.obr" -o "${WORK}/pkg-forward")
expect_ok("没有 import 的 main"
  COMMAND "${OBRC}" --legacy "${ex}/main.obr" -o "${WORK}/main")

expect_fail("只 import 不交实现、也没有清单"
  "math::add"
  COMMAND "${OBRC}" --legacy "${ex}/program.obr" -o "${WORK}/program-alone")
expect_fail("没有清单时不自动链旁边的 .obr"
  "lib::a::answer"
  COMMAND "${OBRC}" --legacy "${fix}/nomanifest/use.obr" -o "${WORK}/nomanifest")
expect_fail("平铺和目录同名"
  "dup.mod"
  COMMAND "${OBRC}" --legacy "${fix}/both/use.obr" -o "${WORK}/both")
expect_fail("examples 里的 dup.mod"
  "dup.mod"
  COMMAND "${OBRC}" --legacy "${ex}/bad-import-duplicate.obr" -o "${WORK}/dup-example")
expect_fail("清单路径 .."
  "../a"
  COMMAND "${OBRC}" --legacy "${fix}/dotdot/use.obr" -o "${WORK}/dotdot")
expect_fail("清单绝对路径"
  "/tmp/a.obr"
  COMMAND "${OBRC}" --legacy "${fix}/absolute/use.obr" -o "${WORK}/absolute")
expect_fail("清单里的模块重复"
  "lib.a"
  COMMAND "${OBRC}" --legacy "${fix}/dupmod/use.obr" -o "${WORK}/dupmod")
expect_fail("两个目录各有一份模块"
  "lib.a"
  COMMAND "${OBRC}" --legacy "${fix}/twodir/use.obr" -I "${fix}/twodir/left" -I "${fix}/twodir/right" -o "${WORK}/twodir")

expect_ok("zdll 相对路径，impl 仍链接"
  ZDLL "lib.a a.zdll"
  COMMAND "${OBRC}" --legacy "${ex}/p15c/zdll/use.obr" -o "${WORK}/zdll-local")
file(READ "${WORK}/zdll-local" zdll_hex HEX)
string(TOLOWER "${zdll_hex}" zdll_hex)
string(FIND "${zdll_hex}" "6e6f742d72656164" zdll_embedded)
if(NOT zdll_embedded EQUAL -1)
  message(FATAL_ERROR "a.zdll 的内容被写进了程序")
endif()
expect_ok("zdll 路径可以没有这个文件"
  ZDLL "lone a.zdll"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-lone.obr" -o "${WORK}/zdll-lone")
expect_ok("-c 不读清单"
  NO_ZDLL
  COMMAND "${OBRC}" --legacy -c "${fix}/zdll/use-dotdot.obr" -o "${WORK}/zdll-c.zlo")

expect_fail("zdll 含 .."
  "../a"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-dotdot.obr" -o "${WORK}/zdll-dotdot")
expect_fail("zdll 绝对路径"
  "/tmp/a.zdll"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-absolute.obr" -o "${WORK}/zdll-absolute")
expect_fail("zdll 盘符路径"
  "C:/a.zdll"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-drive.obr" -o "${WORK}/zdll-drive")
expect_fail("zdll 空路径"
  "*"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-empty.obr" -o "${WORK}/zdll-empty")
expect_fail("zdll 写两次"
  "b.zdll"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-twice.obr" -o "${WORK}/zdll-twice")
expect_fail("registry 仍拒绝"
  "registry"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-registry.obr" -o "${WORK}/zdll-registry")
expect_fail("url 仍拒绝"
  "url"
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-url.obr" -o "${WORK}/zdll-url")
expect_ok("version 1 作为 1.0.0 受支持"
  NO_ZDLL
  COMMAND "${OBRC}" --legacy "${fix}/zdll/use-version.obr" -o "${WORK}/zdll-version")

message(STATUS "p15c-module-smoke ok")
