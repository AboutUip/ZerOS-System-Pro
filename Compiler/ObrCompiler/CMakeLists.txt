# Obr 编译器唯一构建入口。ISO 安装盘在 Compiler/Installer，不在这里。
cmake_minimum_required(VERSION 3.25)
project(Obrc LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(MSVC)
  add_compile_options(/utf-8)
endif()
enable_testing()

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
  src/codegen/Generate.cpp
  src/codegen/Emit.cpp
  src/codegen/Fold.cpp
  src/codegen/Peephole.cpp
  src/codegen/Runtime.cpp
  src/codegen/Collect.cpp
  src/codegen/Inline.cpp
  src/codegen/LowerUtil.cpp
  src/codegen/LowerDtor.cpp
  src/codegen/LowerFail.cpp
  src/codegen/LowerFlow.cpp
  src/codegen/LowerStruct.cpp
  src/codegen/LowerBlock.cpp
  src/codegen/LowerSpan.cpp
  src/codegen/LowerString.cpp
  src/codegen/LowerCall.cpp
  src/codegen/LowerExpr.cpp
  src/codegen/LowerStmt.cpp
  src/codegen/LowerAtomic.cpp
  src/codegen/LowerFn.cpp
  src/codegen/Args.cpp
  src/codegen/Math.cpp
  src/codegen/Ui.cpp
  src/codegen/UiUtil.cpp
  src/codegen/UiLayout.cpp
  src/codegen/UiValue.cpp
  src/codegen/UiDraw.cpp
  src/codegen/UiState.cpp
  src/codegen/UiRoutineDraw.cpp
  src/codegen/UiRoutineState.cpp
  src/codegen/Font.cpp
  src/image/Write.cpp
  src/image/Native.cpp
  src/image/NativeImage.cpp
  src/image/Object.cpp
  src/image/ObjectLink.cpp
  src/image/Archive.cpp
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

add_executable(obrc src/obrc.cpp ${OBR_CORE_SOURCES})
add_executable(obrld src/obrld.cpp ${OBR_CORE_SOURCES})
add_executable(obrar src/obrar.cpp ${OBR_CORE_SOURCES})
add_executable(native-encode-check
  src/image/Native.cpp
  src/image/NativeCheck.cpp
)
add_executable(protocol-constants-check
  tests/protocol-constants-check.cpp
)
add_executable(zbin-container-check
  tests/zbin-container-check.cpp
  src/image/Zbin.cpp
)
add_executable(zcp3-codec-check
  src/image/Zcp3.cpp
  tests/zcp3-codec-check.cpp
)
add_executable(zcp3-tool
  src/tools/zcp3_tool.cpp
  src/image/Zcp3.cpp
)
add_executable(zbin-tool
  src/tools/zbin_tool.cpp
  src/image/ZbinEmitter.cpp
  src/image/Zbin.cpp
  src/image/Zcp3.cpp
)
add_executable(zbin-emitter-check
  tests/zbin-emitter-check.cpp
  src/image/ZbinEmitter.cpp
  src/image/Zbin.cpp
  src/image/Zcp3.cpp
)
target_compile_definitions(zcp3-codec-check PRIVATE
  ZCP3_INSTRUCTION_REGISTRY_MD="${CMAKE_CURRENT_SOURCE_DIR}/../../Documents/Protocol/PhysicalHardware/Cpu/InstructionRegistry.md"
)
# Vite 在本目录找 obrc / obrc.exe，不看 build/。多配置生成器默认再套一层 Debug/Release，所以每一档都指回这里。
# -DOBRC_OUTPUT_DIR 只在单独验收时把新二进制写到别处，缺省仍是本目录。
set(OBRC_OUTPUT_DIR "${CMAKE_CURRENT_SOURCE_DIR}" CACHE PATH "Directory for obrc, obrld, and obrar")
foreach(target obrc obrld obrar zcp3-tool zbin-tool)
  set_target_properties(${target} PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${OBRC_OUTPUT_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${OBRC_OUTPUT_DIR}"
  )
endforeach()

add_test(NAME native-encode-check COMMAND native-encode-check)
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
  NAME protocol-constants-obr
  COMMAND obrc
    "${CMAKE_CURRENT_SOURCE_DIR}/tests/protocol-constants.obr"
    -I "${CMAKE_CURRENT_SOURCE_DIR}/lib"
    -o "${CMAKE_CURRENT_BINARY_DIR}/protocol-constants-obr"
)
add_test(
  NAME obrc-smoke
  COMMAND obrc
    "${CMAKE_CURRENT_SOURCE_DIR}/examples/arith.obr"
    -o "${CMAKE_CURRENT_BINARY_DIR}/obrc-smoke"
)
add_test(
  NAME zlo-smoke
  COMMAND "${CMAKE_COMMAND}"
    -DOBRC=$<TARGET_FILE:obrc>
    -DOBRLD=$<TARGET_FILE:obrld>
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/zlo-smoke
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/zlo-smoke.cmake"
)
add_test(
  NAME zla-smoke
  COMMAND "${CMAKE_COMMAND}"
    -DOBRC=$<TARGET_FILE:obrc>
    -DOBRLD=$<TARGET_FILE:obrld>
    -DOBRAR=$<TARGET_FILE:obrar>
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/zla-smoke
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/zla-smoke.cmake"
)
add_test(
  NAME zlo-object-smoke
  COMMAND "${CMAKE_COMMAND}"
    -DOBRC=$<TARGET_FILE:obrc>
    -DOBRLD=$<TARGET_FILE:obrld>
    -DOBRAR=$<TARGET_FILE:obrar>
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/zlo-object-smoke
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/zlo-object-smoke.cmake"
)
add_test(
  NAME p15c-module-smoke
  COMMAND "${CMAKE_COMMAND}"
    -DOBRC=$<TARGET_FILE:obrc>
    -DSOURCE=${CMAKE_CURRENT_SOURCE_DIR}
    -DREPO=${CMAKE_CURRENT_SOURCE_DIR}/../..
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/p15c-module-smoke
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/p15c-module.cmake"
)
add_test(
  NAME loop-counter-smoke
  COMMAND "${CMAKE_COMMAND}"
    -DOBRC=$<TARGET_FILE:obrc>
    -DFIXTURE=${CMAKE_CURRENT_SOURCE_DIR}/tests/loop-counter.obr
    -DWORK=${CMAKE_CURRENT_BINARY_DIR}/loop-counter-smoke
    -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/loop-counter-smoke.cmake"
)
