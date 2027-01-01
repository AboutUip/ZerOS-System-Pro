# Obr 编译器唯一构建入口。ISO 安装盘在 Compiler/Installer，不在这里。
cmake_minimum_required(VERSION 3.25)
project(Obrc LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(MSVC)
  add_compile_options(/utf-8)
endif()
include(CTest)

set(OBR_CORE_SOURCES
  src/Lexer.cpp
  src/Parser.cpp
  src/parse/ParserCore.cpp
  src/parse/ParserType.cpp
  src/parse/ParserDecl.cpp
  src/parse/ParserStmt.cpp
  src/parse/ParserExpr.cpp
  src/module/Resolve.cpp
  src/module/Version.cpp
  src/support/Support.cpp
  src/support/ErrorCatalog.cpp
  src/support/Cli.cpp
  src/support/Lowering.cpp
  src/lint/Linter.cpp
  src/Sema.cpp
  src/sema/CheckerCore.cpp
  src/sema/CheckerScope.cpp
  src/sema/CheckerConst.cpp
  src/sema/CheckerType.cpp
  src/sema/CheckerValue.cpp
  src/sema/CheckerComplex.cpp
  src/sema/CheckerDecl.cpp
  src/sema/CheckerGeneric.cpp
  src/sema/CheckerStmt.cpp
  src/sema/CheckerExpr.cpp
  src/sema/CheckerAtomic.cpp
  src/sema/CheckerFn.cpp
  src/sema/CheckerClosure.cpp
  src/type/Type.cpp
  src/type/Alias.cpp
  src/type/SoftFloat.cpp
  src/intrinsic/Intrinsic.cpp
  src/image/Zbin.cpp
  src/image/Zcp3.cpp
  src/image/ZbinEmitter.cpp
  src/zcp3/Zcp3Util.cpp
  src/zcp3/Zcp3Stmt.cpp
  src/zcp3/Zcp3Expr.cpp
  src/zcp3/Zcp3Pointer.cpp
  src/zcp3/Zcp3Memory.cpp
  src/zcp3/Zcp3Lang.cpp
  src/zcp3/Zcp3Block.cpp
  src/zcp3/Zcp3Transcode.cpp
  src/zcp3/Zcp3Backend.cpp
  src/zcp3/Zcp3Cli.cpp
  src/zcp3/Zcp3Platform.cpp
  src/zcp3/Zcp3Fixed.cpp
  src/zcp3/Zcp3Vector.cpp
  src/zcp3/Zcp3Optimizer.cpp
)

add_library(obr-core STATIC ${OBR_CORE_SOURCES})
foreach(tool obrc obrld obrar)
  add_executable(${tool} src/${tool}.cpp)
  target_link_libraries(${tool} PRIVATE obr-core)
endforeach()
add_executable(zcp3-tool src/tools/zcp3_tool.cpp)
add_executable(zbin-tool src/tools/zbin_tool.cpp)
foreach(tool zcp3-tool zbin-tool)
  target_link_libraries(${tool} PRIVATE obr-core)
endforeach()
if(BUILD_TESTING)
  add_executable(protocol-constants-check tests/protocol-constants-check.cpp)
  foreach(check zbin-container zcp3-codec zbin-emitter)
    add_executable(${check}-check tests/${check}-check.cpp)
    target_link_libraries(${check}-check PRIVATE obr-core)
  endforeach()
  target_compile_definitions(zcp3-codec-check PRIVATE
    ZCP3_INSTRUCTION_REGISTRY_MD="${CMAKE_CURRENT_SOURCE_DIR}/../../Documents/Protocol/PhysicalHardware/Cpu/InstructionRegistry.md"
  )
endif()
# Vite 在本目录找 obrc / obrc.exe，不看 build/。多配置生成器默认再套一层 Debug/Release，所以每一档都指回这里。
# -DOBRC_OUTPUT_DIR 只在单独验收时把新二进制写到别处，缺省仍是本目录。
set(OBRC_OUTPUT_DIR "${CMAKE_CURRENT_SOURCE_DIR}" CACHE PATH "Directory for the five Obr host tools")
foreach(target obrc obrld obrar zcp3-tool zbin-tool)
  target_sources(${target} PRIVATE src/support/Main.cpp)
  if(MINGW)
    target_link_options(${target} PRIVATE -municode)
  endif()
  set_target_properties(${target} PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${OBRC_OUTPUT_DIR}"
  )
endforeach()

if(NOT BUILD_TESTING)
  return()
endif()
find_program(NODE_EXECUTABLE NAMES node nodejs REQUIRED)
add_test(NAME protocol-constants-check COMMAND protocol-constants-check)
add_test(NAME zbin-container-check COMMAND zbin-container-check)
add_test(NAME zcp3-codec-check COMMAND zcp3-codec-check)
add_test(NAME zbin-emitter-check COMMAND zbin-emitter-check)
add_test(
  NAME zcp3-tool-check
  COMMAND "${CMAKE_COMMAND}"
    -DZCP3TOOL=$<TARGET_FILE:zcp3-tool>
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/zcp3-tool-check
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/zcp3-tool-check.cmake"
)
add_test(
  NAME zbin-tool-check
  COMMAND "${CMAKE_COMMAND}"
    -DZBINTOOL=$<TARGET_FILE:zbin-tool>
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/zbin-tool-check
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/zbin-tool-check.cmake"
)
add_test(
  NAME zcp3-obr-check
  COMMAND "${CMAKE_COMMAND}"
    -DOBRC=$<TARGET_FILE:obrc>
    -DOBRLD=$<TARGET_FILE:obrld>
    -DOBRAR=$<TARGET_FILE:obrar>
    -DZBINTOOL=$<TARGET_FILE:zbin-tool>
    -DSOURCE=${CMAKE_CURRENT_SOURCE_DIR}
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/zcp3-obr-check
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/zcp3-obr-check.cmake"
)
add_test(
  NAME p15c-module-smoke
  COMMAND "${CMAKE_COMMAND}"
    -DOBRC=$<TARGET_FILE:obrc>
    -DSOURCE=${CMAKE_CURRENT_SOURCE_DIR}
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/p15c-module-smoke
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/p15c-module.cmake"
)
# Run generated images with the same loader and processor used by the system.
add_test(NAME module-resolution COMMAND "${NODE_EXECUTABLE}"
  "${CMAKE_CURRENT_SOURCE_DIR}/tests/module-resolution.mjs" $<TARGET_FILE:obrc>)
add_test(NAME single-backend COMMAND "${NODE_EXECUTABLE}"
  "${CMAKE_CURRENT_SOURCE_DIR}/tests/single-backend.mjs" $<TARGET_FILE:obrc>
  $<TARGET_FILE:obrld> $<TARGET_FILE:obrar> $<TARGET_FILE:zbin-tool> $<TARGET_FILE:zcp3-tool>)
foreach(suite protocol-constants-obr obrc-smoke zlo-smoke zla-smoke zlo-object-smoke
              loop-counter-smoke exception-smoke diagnostics-smoke unicode-paths supervisor-map-range)
  add_test(NAME ${suite} COMMAND "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/runtime.mjs"
    ${suite} $<TARGET_FILE:obrc> $<TARGET_FILE:obrld> $<TARGET_FILE:obrar>
    $<TARGET_FILE:protocol-constants-check> $<TARGET_FILE:zbin-tool> $<TARGET_FILE:zcp3-tool>)
endforeach()
add_test(NAME zcp3-entry COMMAND "${CMAKE_COMMAND}" -E env "OBRC=$<TARGET_FILE:obrc>"
  "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/../../Toolchain/zcp3-entry.test.mjs")
add_test(NAME panic-exit COMMAND "${CMAKE_COMMAND}" -E env "OBRC=$<TARGET_FILE:obrc>"
  "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tools/panic-exit-probe.mjs")
