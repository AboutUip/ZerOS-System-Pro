file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

foreach(name zcp3-subset.obr zcp3lib.mr zcp3lib.obr zcp3main.obr zcp3-full.obr zcp3-panic.obr zcp3strlib.mr zcp3strlib.obr zcp3strmain.obr zcp3-w30.obr zcp3-w35.obr zcp3-w35-intrinsics.obr zcp3-w35-guest-panic.obr zcp3-w40.obr zcp3-w43-platform.obr zcp3-w43-main-args.obr zcp3-w43-lang.obr zcp3-w44-platform.obr zcp3-w44-fmod.obr)
  file(COPY "${SOURCE}/tests/${name}" DESTINATION "${WORK}")
endforeach()
set(MEMORY_INCLUDE "${SOURCE}/../../ZerOS-PRO/Hardware/Memory")
set(BOARD_INCLUDE "${SOURCE}/../../ZerOS-PRO/Hardware/Motherboard")
set(LIB_INCLUDE "${SOURCE}/lib")

function(run_or_fail)
  execute_process(COMMAND ${ARGV} WORKING_DIRECTORY "${WORK}"
    RESULT_VARIABLE result OUTPUT_VARIABLE output ERROR_VARIABLE error)
  if(NOT result EQUAL 0)
    message(FATAL_ERROR "command failed: ${ARGV}\nstdout:\n${output}\nstderr:\n${error}")
  endif()
  set(RUN_OUTPUT "${output}" PARENT_SCOPE)
  set(RUN_ERROR "${error}" PARENT_SCOPE)
endfunction()

function(run_expect_fail)
  execute_process(COMMAND ${ARGV} WORKING_DIRECTORY "${WORK}"
    RESULT_VARIABLE result OUTPUT_VARIABLE output ERROR_VARIABLE error)
  if(result EQUAL 0)
    message(FATAL_ERROR "command unexpectedly succeeded: ${ARGV}\nstdout:\n${output}\nstderr:\n${error}")
  endif()
  set(RUN_OUTPUT "${output}" PARENT_SCOPE)
  set(RUN_ERROR "${error}" PARENT_SCOPE)
endfunction()

function(assert_magic path expected label)
  file(READ "${path}" hex HEX LIMIT 4)
  if(NOT hex STREQUAL expected)
    message(FATAL_ERROR "${label}: expected magic ${expected}, got ${hex} in ${path}")
  endif()
endfunction()

function(assert_missing path label)
  if(EXISTS "${path}")
    message(FATAL_ERROR "${label}: output file must not exist: ${path}")
  endif()
endfunction()

# 1. Full Obr subset compile to ZBIN executable + debug sidecar.
run_or_fail("${OBRC}" zcp3-subset.obr -zbin -debug -o app.zbin)
assert_magic("${WORK}/app.zbin" "5a42494e" "ZBIN executable")
file(READ "${WORK}/app.zbin.debug" sidecar)
string(FIND "${sidecar}" "obr-zbin-debug 1" sidecar_header)
if(sidecar_header EQUAL -1)
  message(FATAL_ERROR "debug sidecar missing header: ${sidecar}")
endif()
string(FIND "${sidecar}" "\"kind\": 1" sidecar_kind)
if(sidecar_kind EQUAL -1)
  message(FATAL_ERROR "debug sidecar missing executable kind: ${sidecar}")
endif()
string(FIND "${sidecar}" "zcp3-subset.obr" sidecar_file)
if(sidecar_file EQUAL -1)
  message(FATAL_ERROR "debug sidecar missing source file: ${sidecar}")
endif()
string(FIND "${sidecar}" "\"codeHash\": \"fnv1a64:" sidecar_hash)
if(sidecar_hash EQUAL -1)
  message(FATAL_ERROR "debug sidecar missing code hash: ${sidecar}")
endif()

run_or_fail("${OBRC}" zcp3-subset.obr -zbin -debug -o app2.zbin)
file(SHA256 "${WORK}/app.zbin" app_hash)
file(SHA256 "${WORK}/app2.zbin" app2_hash)
if(NOT app_hash STREQUAL app2_hash)
  message(FATAL_ERROR "ZBIN executable output is not deterministic")
endif()
file(SHA256 "${WORK}/app.zbin.debug" app_debug_hash)
file(SHA256 "${WORK}/app2.zbin.debug" app2_debug_hash)
if(NOT app_debug_hash STREQUAL app2_debug_hash)
  message(FATAL_ERROR "ZBIN debug sidecar is not deterministic")
endif()

run_or_fail("${ZBINTOOL}" debug app.zbin --text)
string(FIND "${RUN_OUTPUT}" "const r30" prologue_found)
if(prologue_found EQUAL -1)
  message(FATAL_ERROR "zbin-tool disassembly missing ZCP3 prologue: ${RUN_OUTPUT}")
endif()
string(FIND "${RUN_OUTPUT}" "call r62" call_found)
if(call_found EQUAL -1)
  message(FATAL_ERROR "zbin-tool disassembly missing ZCP3 call: ${RUN_OUTPUT}")
endif()
string(FIND "${RUN_OUTPUT}" "jz " jump_found)
if(jump_found EQUAL -1)
  message(FATAL_ERROR "zbin-tool disassembly missing conditional branch: ${RUN_OUTPUT}")
endif()

# 2. Separate object compile, deterministic archive and deterministic link.
run_or_fail("${OBRC}" zcp3lib.obr -c -zbin -debug -I . -o lib.zlo)
assert_magic("${WORK}/lib.zlo" "5a42494e" "ZBIN object lib")
run_or_fail("${OBRC}" zcp3main.obr -c -zbin -debug -I . -o main.zlo)
assert_magic("${WORK}/main.zlo" "5a42494e" "ZBIN object main")
run_or_fail("${OBRAR}" r lib.zla lib.zlo --zbin --sort name)
assert_magic("${WORK}/lib.zla" "5a42494e" "ZBIN archive")
run_or_fail("${OBRAR}" r lib2.zla lib.zlo --zbin --sort name)
file(SHA256 "${WORK}/lib.zla" lib_hash)
file(SHA256 "${WORK}/lib2.zla" lib2_hash)
if(NOT lib_hash STREQUAL lib2_hash)
  message(FATAL_ERROR "ZBIN archive is not deterministic")
endif()
run_or_fail("${OBRAR}" t lib.zla)
string(FIND "${RUN_OUTPUT}" "lib.zlo " list_found)
if(list_found EQUAL -1)
  message(FATAL_ERROR "obrar t did not list ZBIN archive member: ${RUN_OUTPUT}")
endif()

run_or_fail("${OBRLD}" main.zlo lib.zla -zbin --entry main --stack 65536 -debug -o linked.zbin)
assert_magic("${WORK}/linked.zbin" "5a42494e" "ZBIN linked executable")
run_or_fail("${OBRLD}" main.zlo lib.zla -zbin --entry main --stack 65536 -debug -o linked2.zbin)
file(SHA256 "${WORK}/linked.zbin" link_hash)
file(SHA256 "${WORK}/linked2.zbin" link2_hash)
if(NOT link_hash STREQUAL link2_hash)
  message(FATAL_ERROR "ZBIN linked executable is not deterministic")
endif()
file(READ "${WORK}/linked.zbin.debug" linked_sidecar)
string(FIND "${linked_sidecar}" "obr-zbin-debug 1" linked_header)
if(linked_header EQUAL -1)
  message(FATAL_ERROR "linked debug sidecar missing header: ${linked_sidecar}")
endif()
string(FIND "${linked_sidecar}" "zcp3main.obr" linked_file)
if(linked_file EQUAL -1)
  message(FATAL_ERROR "linked debug sidecar missing root source site: ${linked_sidecar}")
endif()

# 3. Negative: unsupported feature is located and writes no output.
file(WRITE "${WORK}/bad-unsupported.obr" [=[
deRfun main(): int {
  __zap__ {
    place r1, 20
  }
  return 0;
}
]=])
run_expect_fail("${OBRC}" bad-unsupported.obr -zbin -o bad-unsupported.bin)
string(FIND "${RUN_ERROR}" "bad-unsupported.obr:3: main: ZCP3 backend: __zap__: ZCP3 UnknownOpcode" located_unsupported)
if(located_unsupported EQUAL -1)
  message(FATAL_ERROR "unsupported feature error is not located: ${RUN_ERROR}")
endif()
assert_missing("${WORK}/bad-unsupported.bin" "unsupported feature")

# 4. Negative: syntax error is located and writes no output.
file(WRITE "${WORK}/bad-syntax.obr" [=[
deRfun main(): int {
  return
}
]=])
run_expect_fail("${OBRC}" bad-syntax.obr -zbin -o bad-syntax.bin)
string(FIND "${RUN_ERROR}" "bad-syntax.obr: line " located_syntax)
if(located_syntax EQUAL -1)
  message(FATAL_ERROR "syntax error is not located: ${RUN_ERROR}")
endif()
assert_missing("${WORK}/bad-syntax.bin" "syntax error")

# 5. Negative: unresolved static symbol fails link and writes no output.
run_expect_fail("${OBRLD}" main.zlo -zbin --entry main --stack 65536 -o unresolved.zbin)
string(FIND "${RUN_ERROR}" "triple" unresolved_name)
if(unresolved_name EQUAL -1)
  message(FATAL_ERROR "unresolved symbol error missing symbol name: ${RUN_ERROR}")
endif()
assert_missing("${WORK}/unresolved.zbin" "unresolved link")

# 6. Negative: legacy-only flags and options do not silently fall back.
run_expect_fail("${OBRC}" zcp3-subset.obr -zbin -zap -o bad-zap.bin)
assert_missing("${WORK}/bad-zap.bin" "-zap")
run_expect_fail("${OBRC}" zcp3lib.obr -c -zbin -S -I . -o bad-source.zlo)
assert_missing("${WORK}/bad-source.zlo" "-S")
run_or_fail("${OBRC}" zcp3-subset.obr -zbin -pie -o pie-ok.bin)
assert_magic("${WORK}/pie-ok.bin" "5a42494e" "ZBIN executable accepts -pie")
run_or_fail("${OBRC}" zcp3-subset.obr -zbin -flat -o flat-ok.bin)
assert_magic("${WORK}/flat-ok.bin" "5a42494e" "ZBIN executable accepts compatibility -flat")
run_or_fail("${OBRC}" zcp3-subset.obr -zbin -slot 1 -o slot-ok.bin)
assert_magic("${WORK}/slot-ok.bin" "5a42494e" "ZBIN executable accepts compatibility -slot 1")
run_or_fail("${OBRC}" zcp3-subset.obr -zbin -pie -flat -slot 15 -o compat-ok.bin)
assert_magic("${WORK}/compat-ok.bin" "5a42494e" "ZBIN executable accepts combined compatibility layout flags")
run_expect_fail("${OBRC}" zcp3-subset.obr -zbin -slot 16 -o bad-slot.bin)
assert_missing("${WORK}/bad-slot.bin" "-slot out of range")

# 7. Default path is ZBIN/ZCP3; --legacy selects the old ZPB1/ZNB1/ZLO1 path.
run_or_fail("${OBRC}" zcp3-subset.obr -debug -o default.bin)
assert_magic("${WORK}/default.bin" "5a42494e" "default executable is ZBIN")
run_or_fail("${OBRC}" zcp3lib.obr -c -I . -o default-object.zlo)
assert_magic("${WORK}/default-object.zlo" "5a42494e" "default object is ZBIN")
run_or_fail("${OBRC}" zcp3-subset.obr --legacy -debug -o legacy.bin)
file(READ "${WORK}/legacy.bin" legacy_hex HEX LIMIT 4)
if(legacy_hex STREQUAL "5a42494e")
  message(FATAL_ERROR "legacy --legacy unexpectedly wrote ZBIN")
endif()
if(NOT legacy_hex STREQUAL "5a504231" AND NOT legacy_hex STREQUAL "5a4e4231")
  message(FATAL_ERROR "legacy --legacy output magic changed: ${legacy_hex}")
endif()
run_or_fail("${OBRC}" zcp3lib.obr -c --legacy -I . -o legacy.zlo)
assert_magic("${WORK}/legacy.zlo" "5a4c4f31" "legacy ZLO1")
run_expect_fail("${OBRC}" zcp3-subset.obr --legacy -zbin -o conflict.bin)
assert_missing("${WORK}/conflict.bin" "legacy/zbin conflict")

# 8. Expanded language slice: strings/arrays/structs/statics/defer/switch/goto/
#    for-in/block instructions/svc ABI compile deterministically with RO/DATA.
run_or_fail("${OBRC}" zcp3-full.obr -zbin -debug -I "${MEMORY_INCLUDE}" -o full.zbin)
assert_magic("${WORK}/full.zbin" "5a42494e" "ZBIN full executable")
run_or_fail("${OBRC}" zcp3-full.obr -zbin -debug -I "${MEMORY_INCLUDE}" -o full2.zbin)
file(SHA256 "${WORK}/full.zbin" full_hash)
file(SHA256 "${WORK}/full2.zbin" full2_hash)
if(NOT full_hash STREQUAL full2_hash)
  message(FATAL_ERROR "expanded ZBIN executable is not deterministic")
endif()
file(SHA256 "${WORK}/full.zbin.debug" full_debug_hash)
file(SHA256 "${WORK}/full2.zbin.debug" full2_debug_hash)
if(NOT full_debug_hash STREQUAL full2_debug_hash)
  message(FATAL_ERROR "expanded ZBIN debug sidecar is not deterministic")
endif()
file(READ "${WORK}/full.zbin.debug" full_sidecar)
string(FIND "${full_sidecar}" "obr-zbin-debug 1" full_sidecar_header)
string(FIND "${full_sidecar}" "\"codeHash\": \"fnv1a64:" full_sidecar_hash)
if(full_sidecar_header EQUAL -1 OR full_sidecar_hash EQUAL -1)
  message(FATAL_ERROR "expanded ZBIN debug sidecar lacks header/codeHash: ${full_sidecar}")
endif()
run_or_fail("${ZBINTOOL}" debug full.zbin --text)
foreach(mnemonic "move r0" "repeat r0" "compare r0" "span r0" "scanv r0" "svc r0")
  string(FIND "${RUN_OUTPUT}" "${mnemonic}" found_mnemonic)
  if(found_mnemonic EQUAL -1)
    message(FATAL_ERROR "expanded disassembly missing ${mnemonic}: ${RUN_OUTPUT}")
  endif()
endforeach()

# 9. Panic/assert failure path compiles deterministically.
run_or_fail("${OBRC}" zcp3-panic.obr -zbin -debug -o panic.zbin)
assert_magic("${WORK}/panic.zbin" "5a42494e" "ZBIN panic executable")
run_or_fail("${OBRC}" zcp3-panic.obr -zbin -debug -o panic2.zbin)
file(SHA256 "${WORK}/panic.zbin" panic_hash)
file(SHA256 "${WORK}/panic2.zbin" panic2_hash)
if(NOT panic_hash STREQUAL panic2_hash)
  message(FATAL_ERROR "panic ZBIN executable is not deterministic")
endif()
file(READ "${WORK}/panic.zbin.debug" panic_sidecar)
string(FIND "${panic_sidecar}" "zcp3-panic.obr" panic_file)
if(panic_file EQUAL -1)
  message(FATAL_ERROR "panic debug sidecar missing source file: ${panic_sidecar}")
endif()

# 10. Object/archive/link with RO/DATA/static/helpers across units.
run_or_fail("${OBRC}" zcp3strlib.obr -c -zbin -debug -I . -o strlib.zlo)
run_or_fail("${OBRC}" zcp3strmain.obr -c -zbin -debug -I . -o strmain.zlo)
assert_magic("${WORK}/strlib.zlo" "5a42494e" "ZBIN string library object")
assert_magic("${WORK}/strmain.zlo" "5a42494e" "ZBIN string main object")
run_or_fail("${OBRAR}" r strlib.zla strlib.zlo --zbin --sort name)
run_or_fail("${OBRAR}" r strlib2.zla strlib.zlo --zbin --sort name)
file(SHA256 "${WORK}/strlib.zla" strlib_hash)
file(SHA256 "${WORK}/strlib2.zla" strlib2_hash)
if(NOT strlib_hash STREQUAL strlib2_hash)
  message(FATAL_ERROR "ZBIN string archive is not deterministic")
endif()
run_or_fail("${OBRLD}" strmain.zlo strlib.zla -zbin --entry main --stack 65536 -debug -o strlen.zbin)
run_or_fail("${OBRLD}" strmain.zlo strlib.zla -zbin --entry main --stack 65536 -debug -o strlen2.zbin)
file(SHA256 "${WORK}/strlen.zbin" strlen_hash)
file(SHA256 "${WORK}/strlen2.zbin" strlen2_hash)
if(NOT strlen_hash STREQUAL strlen2_hash)
  message(FATAL_ERROR "ZBIN string link is not deterministic")
endif()
file(READ "${WORK}/strlen.zbin.debug" strlen_sidecar)
string(FIND "${strlen_sidecar}" "zcp3strmain.obr" strlen_main_file)
if(strlen_main_file EQUAL -1)
  message(FATAL_ERROR "linked string debug sidecar missing root source site: ${strlen_sidecar}")
endif()

# 11. W40 language gaps: __zap__ canonical lines, union/aggregate elements,
#     aggregate interface/virtual dispatch, >8 argument words, float relations,
#     software memory::metric/hertz and overflow-safe memory::scanv.
file(WRITE "${WORK}/bad-zap-line.obr" [=[
deRfun main(): int {
  __zap__ {
    place r1, 20
  }
  return 0;
}
]=])
run_expect_fail("${OBRC}" bad-zap-line.obr -zbin -o bad-zap-line.bin)
string(FIND "${RUN_ERROR}" "bad-zap-line.obr:3: main: ZCP3 backend: __zap__: ZCP3 UnknownOpcode" located_zap_line)
if(located_zap_line EQUAL -1)
  message(FATAL_ERROR "__zap__ line error is not located: ${RUN_ERROR}")
endif()
assert_missing("${WORK}/bad-zap-line.bin" "__zap__ line error")

file(WRITE "${WORK}/bad-union-key.obr" [=[
union U { long x; }
deRfun main(): int {
  set[U] s = new set[U]();
  return 0;
}
]=])
run_expect_fail("${OBRC}" bad-union-key.obr -zbin -o bad-union-key.bin)
string(FIND "${RUN_ERROR}" "bad-union-key.obr:3: main:" located_union_key)
if(located_union_key EQUAL -1)
  message(FATAL_ERROR "union key rejection is not located: ${RUN_ERROR}")
endif()
assert_missing("${WORK}/bad-union-key.bin" "union key rejection")

run_or_fail("${OBRC}" zcp3-w40.obr -zbin -debug -I "${SOURCE}/lib" -I "${MEMORY_INCLUDE}" -o w40.zbin)
assert_magic("${WORK}/w40.zbin" "5a42494e" "ZBIN W40 executable")
run_or_fail("${OBRC}" zcp3-w40.obr -zbin -debug -I "${SOURCE}/lib" -I "${MEMORY_INCLUDE}" -o w40b.zbin)
file(SHA256 "${WORK}/w40.zbin" w40_hash)
file(SHA256 "${WORK}/w40b.zbin" w40b_hash)
if(NOT w40_hash STREQUAL w40b_hash)
  message(FATAL_ERROR "W40 ZBIN executable is not deterministic")
endif()
file(SHA256 "${WORK}/w40.zbin.debug" w40_debug_hash)
file(SHA256 "${WORK}/w40b.zbin.debug" w40b_debug_hash)
if(NOT w40_debug_hash STREQUAL w40b_debug_hash)
  message(FATAL_ERROR "W40 ZBIN debug sidecar is not deterministic")
endif()
run_or_fail("${ZBINTOOL}" debug w40.zbin --text)
foreach(mnemonic "nop" "store 0,r1" "scanv r0" "flt r10" "locate r0")
  string(FIND "${RUN_OUTPUT}" "${mnemonic}" w40_found)
  if(w40_found EQUAL -1)
    message(FATAL_ERROR "W40 disassembly missing ${mnemonic}: ${RUN_OUTPUT}")
  endif()
endforeach()

# 12. W30 expansion: float/double, function pointers/@Fails, try/catch/fail,
#     list, and struct/packed-struct array elements compile deterministically.
run_or_fail("${OBRC}" zcp3-w30.obr -zbin -debug -I "${MEMORY_INCLUDE}" -o w30.zbin)
assert_magic("${WORK}/w30.zbin" "5a42494e" "ZBIN W30 executable")
run_or_fail("${OBRC}" zcp3-w30.obr -zbin -debug -I "${MEMORY_INCLUDE}" -o w30b.zbin)
file(SHA256 "${WORK}/w30.zbin" w30_hash)
file(SHA256 "${WORK}/w30b.zbin" w30b_hash)
if(NOT w30_hash STREQUAL w30b_hash)
  message(FATAL_ERROR "W30 ZBIN executable is not deterministic")
endif()
file(SHA256 "${WORK}/w30.zbin.debug" w30_debug_hash)
file(SHA256 "${WORK}/w30b.zbin.debug" w30b_debug_hash)
if(NOT w30_debug_hash STREQUAL w30b_debug_hash)
  message(FATAL_ERROR "W30 ZBIN debug sidecar is not deterministic")
endif()
run_or_fail("${ZBINTOOL}" debug w30.zbin --text)
foreach(mnemonic "fadd r0" "fsub r0" "fmul r0" "fdiv r0" "flt r10" "itof r0" "ftoi r0" "call r62")
  string(FIND "${RUN_OUTPUT}" "${mnemonic}" w30_found)
  if(w30_found EQUAL -1)
    message(FATAL_ERROR "W30 disassembly missing ${mnemonic}: ${RUN_OUTPUT}")
  endif()
endforeach()
file(READ "${WORK}/w30.zbin.debug" w30_sidecar)
string(FIND "${w30_sidecar}" "zcp3-w30.obr" w30_file)
if(w30_file EQUAL -1)
  message(FATAL_ERROR "W30 debug sidecar missing source site: ${w30_sidecar}")
endif()

# 13. W35 expansion: classes/interfaces/virtual dispatch/constructors/destructors,
#     span/map/set, aggregate lists, async/await, memory::scan/spread, low-level
#     obr::zcp3 intrinsics/atomics/queue/svc and --guest-panic compile deterministically.
run_or_fail("${OBRC}" zcp3-w35.obr -zbin -debug -I "${SOURCE}/lib" -I "${MEMORY_INCLUDE}" -o w35.zbin)
assert_magic("${WORK}/w35.zbin" "5a42494e" "ZBIN W35 executable")
run_or_fail("${OBRC}" zcp3-w35.obr -zbin -debug -I "${SOURCE}/lib" -I "${MEMORY_INCLUDE}" -o w35b.zbin)
file(SHA256 "${WORK}/w35.zbin" w35_hash)
file(SHA256 "${WORK}/w35b.zbin" w35b_hash)
if(NOT w35_hash STREQUAL w35b_hash)
  message(FATAL_ERROR "W35 ZBIN executable is not deterministic")
endif()
file(SHA256 "${WORK}/w35.zbin.debug" w35_debug_hash)
file(SHA256 "${WORK}/w35b.zbin.debug" w35b_debug_hash)
if(NOT w35_debug_hash STREQUAL w35b_debug_hash)
  message(FATAL_ERROR "W35 ZBIN debug sidecar is not deterministic")
endif()
file(READ "${WORK}/w35.zbin.debug" w35_sidecar)
string(FIND "${w35_sidecar}" "obr-zbin-debug 1" w35_sidecar_header)
string(FIND "${w35_sidecar}" "\"codeHash\": \"fnv1a64:" w35_sidecar_hash)
string(FIND "${w35_sidecar}" "zcp3-w35.obr" w35_sidecar_file)
if(w35_sidecar_header EQUAL -1 OR w35_sidecar_hash EQUAL -1 OR w35_sidecar_file EQUAL -1)
  message(FATAL_ERROR "W35 debug sidecar lacks header/codeHash/source: ${w35_sidecar}")
endif()
run_or_fail("${ZBINTOOL}" debug w35.zbin --text)
foreach(mnemonic "move r0" "repeat r0" "span r0" "locate r0" "compare r0" "scan r0" "scanv r0" "vector r0" "yield" "call r62")
  string(FIND "${RUN_OUTPUT}" "${mnemonic}" w35_found)
  if(w35_found EQUAL -1)
    message(FATAL_ERROR "W35 disassembly missing ${mnemonic}: ${RUN_OUTPUT}")
  endif()
endforeach()

run_or_fail("${OBRC}" zcp3-w35-intrinsics.obr -zbin -debug -I "${SOURCE}/lib" -I "${MEMORY_INCLUDE}" -o w35-intr.zbin)
assert_magic("${WORK}/w35-intr.zbin" "5a42494e" "ZBIN W35 intrinsics executable")
run_or_fail("${OBRC}" zcp3-w35-intrinsics.obr -zbin -debug -I "${SOURCE}/lib" -I "${MEMORY_INCLUDE}" -o w35-intr-b.zbin)
file(SHA256 "${WORK}/w35-intr.zbin" w35_intr_hash)
file(SHA256 "${WORK}/w35-intr-b.zbin" w35_intr_b_hash)
if(NOT w35_intr_hash STREQUAL w35_intr_b_hash)
  message(FATAL_ERROR "W35 intrinsics executable is not deterministic")
endif()
file(SHA256 "${WORK}/w35-intr.zbin.debug" w35_intr_debug_hash)
file(SHA256 "${WORK}/w35-intr-b.zbin.debug" w35_intr_b_debug_hash)
if(NOT w35_intr_debug_hash STREQUAL w35_intr_b_debug_hash)
  message(FATAL_ERROR "W35 intrinsics debug sidecar is not deterministic")
endif()
run_or_fail("${ZBINTOOL}" debug w35-intr.zbin --text)
foreach(mnemonic "movev r0" "locate r0" "spread r0" "transcode r0" "vector r0" "cas r0" "fetchadd r0" "submit r0" "complete r0" "waitany r0" "svc r0" "yield" "trapset " "trapret " "halt")
  string(FIND "${RUN_OUTPUT}" "${mnemonic}" w35_intr_found)
  if(w35_intr_found EQUAL -1)
    message(FATAL_ERROR "W35 intrinsics disassembly missing ${mnemonic}: ${RUN_OUTPUT}")
  endif()
endforeach()

run_or_fail("${OBRC}" zcp3-w35-guest-panic.obr -zbin --guest-panic -debug -o w35-panic-guest.zbin)
assert_magic("${WORK}/w35-panic-guest.zbin" "5a42494e" "ZBIN W35 guest-panic executable")
run_or_fail("${OBRC}" zcp3-w35-guest-panic.obr -zbin --guest-panic -debug -o w35-panic-guest-b.zbin)
file(SHA256 "${WORK}/w35-panic-guest.zbin" w35_guest_hash)
file(SHA256 "${WORK}/w35-panic-guest-b.zbin" w35_guest_b_hash)
if(NOT w35_guest_hash STREQUAL w35_guest_b_hash)
  message(FATAL_ERROR "W35 guest-panic ZBIN executable is not deterministic")
endif()
run_or_fail("${ZBINTOOL}" debug w35-panic-guest.zbin --text)
string(FIND "${RUN_OUTPUT}" "svc r0" w35_guest_svc)
if(w35_guest_svc EQUAL -1)
  message(FATAL_ERROR "W35 guest-panic disassembly missing svc: ${RUN_OUTPUT}")
endif()
run_or_fail("${OBRC}" zcp3-w35-guest-panic.obr -zbin -debug -o w35-panic-plain.zbin)
file(SHA256 "${WORK}/w35-panic-guest.zbin" w35_guest_hash_again)
file(SHA256 "${WORK}/w35-panic-plain.zbin" w35_plain_hash)
if(w35_guest_hash_again STREQUAL w35_plain_hash)
  message(FATAL_ERROR "--guest-panic must change the emitted panic ABI")
endif()
run_or_fail("${ZBINTOOL}" debug w35-panic-plain.zbin --text)
string(FIND "${RUN_OUTPUT}" "svc r0" w35_plain_svc)
if(NOT w35_plain_svc EQUAL -1)
  message(FATAL_ERROR "plain ZCP3 panic unexpectedly emits svc: ${RUN_OUTPUT}")
endif()

# 14. W43 C1 default-cutover blockers: platform intrinsic envelopes, query/
#     OS/GPU/UI/font/port lowering, main(array[string]), const struct/class,
#     Iterable/list/array for-in and unique local symbol naming.
run_or_fail("${OBRC}" zcp3-w43-platform.obr -zbin -debug -I "${LIB_INCLUDE}" -I "${MEMORY_INCLUDE}" -I "${BOARD_INCLUDE}" -o w43-platform.zbin)
assert_magic("${WORK}/w43-platform.zbin" "5a42494e" "ZBIN W43 platform executable")
run_or_fail("${OBRC}" zcp3-w43-platform.obr -zbin -debug -I "${LIB_INCLUDE}" -I "${MEMORY_INCLUDE}" -I "${BOARD_INCLUDE}" -o w43-platform-b.zbin)
file(SHA256 "${WORK}/w43-platform.zbin" w43_platform_hash)
file(SHA256 "${WORK}/w43-platform-b.zbin" w43_platform_b_hash)
if(NOT w43_platform_hash STREQUAL w43_platform_b_hash)
  message(FATAL_ERROR "W43 platform executable is not deterministic")
endif()
run_or_fail("${ZBINTOOL}" debug w43-platform.zbin --text)
string(FIND "${RUN_OUTPUT}" "svc r0" w43_platform_svc)
if(w43_platform_svc EQUAL -1)
  message(FATAL_ERROR "W43 platform disassembly missing intrinsic svc: ${RUN_OUTPUT}")
endif()

run_or_fail("${OBRC}" zcp3-w43-main-args.obr -zbin -debug -o w43-main-args.zbin)
assert_magic("${WORK}/w43-main-args.zbin" "5a42494e" "ZBIN W43 main-args executable")
run_or_fail("${ZBINTOOL}" debug w43-main-args.zbin --text)
string(FIND "${RUN_OUTPUT}" "svc r0" w43_main_args_svc)
if(w43_main_args_svc EQUAL -1)
  message(FATAL_ERROR "W43 main-args disassembly missing query/core svc: ${RUN_OUTPUT}")
endif()

run_or_fail("${OBRC}" zcp3-w43-lang.obr -zbin -debug -o w43-lang.zbin)
assert_magic("${WORK}/w43-lang.zbin" "5a42494e" "ZBIN W43 language executable")
run_or_fail("${OBRC}" zcp3-w43-lang.obr -zbin -debug -o w43-lang-b.zbin)
file(SHA256 "${WORK}/w43-lang.zbin" w43_lang_hash)
file(SHA256 "${WORK}/w43-lang-b.zbin" w43_lang_b_hash)
if(NOT w43_lang_hash STREQUAL w43_lang_b_hash)
  message(FATAL_ERROR "W43 language executable is not deterministic")
endif()

# W43 accepts -pie/-flat/-slot compatibility flags without legacy layout math.
run_or_fail("${OBRC}" zcp3-w43-lang.obr -zbin -pie -o w43-pie.zbin)
assert_magic("${WORK}/w43-pie.zbin" "5a42494e" "ZBIN W43 -pie executable")
run_or_fail("${OBRC}" zcp3-w43-lang.obr -zbin -flat -o w43-flat.zbin)
assert_magic("${WORK}/w43-flat.zbin" "5a42494e" "W43 -flat compatibility executable")
file(SHA256 "${WORK}/w43-lang.zbin" w43_lang_base_hash)
file(SHA256 "${WORK}/w43-flat.zbin" w43_lang_flat_hash)
if(NOT w43_lang_base_hash STREQUAL w43_lang_flat_hash)
  message(FATAL_ERROR "ZBIN legacy layout compatibility flag changed image bytes")
endif()

# 15. W44 migrated query/xchg/port wrappers, floating % lowering and located
#     rejection of legacy raw __zap__ blocks.
run_or_fail("${OBRC}" zcp3-w44-platform.obr -zbin -debug -I "${LIB_INCLUDE}" -I "${MEMORY_INCLUDE}" -I "${BOARD_INCLUDE}" -o w44-platform.zbin)
assert_magic("${WORK}/w44-platform.zbin" "5a42494e" "ZBIN W44 platform executable")
run_or_fail("${ZBINTOOL}" debug w44-platform.zbin --text)
string(FIND "${RUN_OUTPUT}" "svc r0" w44_platform_svc)
if(w44_platform_svc EQUAL -1)
  message(FATAL_ERROR "W44 platform disassembly missing intrinsic svc: ${RUN_OUTPUT}")
endif()

run_or_fail("${OBRC}" zcp3-w44-fmod.obr -zbin -debug -o w44-fmod.zbin)
assert_magic("${WORK}/w44-fmod.zbin" "5a42494e" "ZBIN W44 fmod executable")
run_or_fail("${ZBINTOOL}" debug w44-fmod.zbin --text)
string(FIND "${RUN_OUTPUT}" "fmul" w44_fmod_mul)
if(w44_fmod_mul EQUAL -1)
  message(FATAL_ERROR "W44 fmod disassembly missing fmul helper: ${RUN_OUTPUT}")
endif()

file(WRITE "${WORK}/w44-raw-zap.obr" [=[
#VERSION 2
import board;
deRfun legacyWrapper(long field, long* slot): void {
  __zap__ {
    or r6, r2, r2
    or r2, r1, r1
    place r1, 4
    place r3, 0
    query r0, r1, r2, r3
    sti.64 r0, r6
  }
}
deRfun main(): int {
  long slot = 0L;
  legacyWrapper(0L, &slot);
  return 0;
}
]=])
run_expect_fail("${OBRC}" w44-raw-zap.obr -zbin -I "${LIB_INCLUDE}" -I "${MEMORY_INCLUDE}" -I "${BOARD_INCLUDE}" -o w44-raw-zap.zbin)
string(FIND "${RUN_ERROR}" "ZCP3 backend: __zap__: ZCP3" w44_raw_zap_error)
if(w44_raw_zap_error EQUAL -1)
  message(FATAL_ERROR "W44 raw __zap__ rejection is not located: ${RUN_ERROR}")
endif()
assert_missing("${WORK}/w44-raw-zap.zbin" "W44 raw __zap__ refusal")

# 16. W48 ZBIN driver kind and user-defined halt() function collision.
run_or_fail("${OBRC}" zcp3-w43-lang.obr -zbin -driver -o w48-driver.zo)
assert_magic("${WORK}/w48-driver.zo" "5a42494e" "ZBIN W48 driver image")
file(READ "${WORK}/w48-driver.zo" w48_driver_head HEX LIMIT 16)
string(SUBSTRING "${w48_driver_head}" 12 4 w48_driver_kind)
if(NOT w48_driver_kind STREQUAL "0300")
  message(FATAL_ERROR "W48 -driver image header kind is not 3: ${w48_driver_kind}")
endif()
run_expect_fail("${OBRC}" zcp3-w43-lang.obr -zbin -driver -shared -o w48-driver-shared.zo)
assert_missing("${WORK}/w48-driver-shared.zo" "W48 driver+shared refusal")
run_expect_fail("${OBRC}" zcp3-w43-lang.obr --legacy -driver -o w48-driver-legacy.zo)
assert_missing("${WORK}/w48-driver-legacy.zo" "W48 legacy -driver refusal")

file(WRITE "${WORK}/w48-local-halt.obr" [=[
#VERSION 2
deRfun halt(long code): int {
  if (code == 0L) return 11;
  return (int)code;
}
deRfun main(): int {
  return halt(7L);
}
]=])
run_or_fail("${OBRC}" w48-local-halt.obr -zbin -o w48-local-halt.zbin)
assert_magic("${WORK}/w48-local-halt.zbin" "5a42494e" "W48 local halt function executable")

message(STATUS "zcp3-obr-check ok")
