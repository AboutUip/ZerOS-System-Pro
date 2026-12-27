file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

file(WRITE "${WORK}/util.zasm" [=[
.kind object
.local util_local code 0 16
.export util code 0 16
halt
]=])
file(WRITE "${WORK}/util.sites.tsv" "10\tutil.obr\tutil\n")
file(WRITE "${WORK}/main.zasm" [=[
.kind object
.export main code 0 32
.import util -
.reloc code 8 1 address 0
const r1,0,0,0,0,7
halt
]=])
file(WRITE "${WORK}/main.sites.tsv" "20\tmain.obr\tmain\n21\tmain.obr\tmain\n")
file(WRITE "${WORK}/link.sites.tsv" "20\tmain.obr\tmain\n21\tmain.obr\tmain\n10\tutil.obr\tutil\n")

function(run_or_fail)
  execute_process(COMMAND ${ARGV} WORKING_DIRECTORY "${WORK}"
    RESULT_VARIABLE result OUTPUT_VARIABLE output ERROR_VARIABLE error)
  if(NOT result EQUAL 0)
    message(FATAL_ERROR "command failed: ${ARGV}\nstdout:\n${output}\nstderr:\n${error}")
  endif()
  set(RUN_OUTPUT "${output}" PARENT_SCOPE)
endfunction()

run_or_fail("${ZBINTOOL}" build util.zasm -o util.zlo --sites util.sites.tsv
  --debug util.zlo.debug --base-pc 0x1000)
run_or_fail("${ZBINTOOL}" build main.zasm -o main.zlo --sites main.sites.tsv)
run_or_fail("${ZBINTOOL}" archive --member util.zlo=util.zlo -o util.zla --sort name)
run_or_fail("${ZBINTOOL}" link main.zlo util.zla --kind executable --entry main
  --stack 65536 -o app.zbin --debug app.zbin.debug --sites link.sites.tsv --base-pc 0x2000)

file(READ "${WORK}/util.zlo" util_hex HEX LIMIT 4)
if(NOT util_hex STREQUAL "5a42494e")
  message(FATAL_ERROR "util.zlo is not ZBIN magic: ${util_hex}")
endif()
file(READ "${WORK}/app.zbin" app_hex HEX LIMIT 4)
if(NOT app_hex STREQUAL "5a42494e")
  message(FATAL_ERROR "app.zbin is not ZBIN magic: ${app_hex}")
endif()

file(READ "${WORK}/util.zlo.debug" sidecar)
string(FIND "${sidecar}" "obr-zbin-debug 1" header_found)
if(header_found EQUAL -1)
  message(FATAL_ERROR "debug sidecar missing version header: ${sidecar}")
endif()
string(FIND "${sidecar}" "\"codeHash\": \"fnv1a64:" hash_found)
if(hash_found EQUAL -1)
  message(FATAL_ERROR "debug sidecar missing code hash: ${sidecar}")
endif()
string(FIND "${sidecar}" "\"file\": \"util.obr\"" file_found)
if(file_found EQUAL -1)
  message(FATAL_ERROR "debug sidecar missing source file: ${sidecar}")
endif()

run_or_fail("${ZBINTOOL}" debug util.zlo --sites util.sites.tsv --base-pc 0x1000
  --pc 0x1000 --json)
string(FIND "${RUN_OUTPUT}" "\"line\":10" line_found)
if(line_found EQUAL -1)
  message(FATAL_ERROR "debug pc did not map to line 10: ${RUN_OUTPUT}")
endif()
run_or_fail("${ZBINTOOL}" debug util.zlo --sites util.sites.tsv --base-pc 0x1000 --line 10)
string(FIND "${RUN_OUTPUT}" "pc=0x0000000000001000" pc_found)
if(pc_found EQUAL -1)
  message(FATAL_ERROR "debug line did not map to pc 0x1000: ${RUN_OUTPUT}")
endif()
run_or_fail("${ZBINTOOL}" debug util.zlo --sites util.sites.tsv --base-pc 0x1000 --error-map)
string(FIND "${RUN_OUTPUT}" "instruction #0 (line 10) file=util.obr function=util" location_found)
if(location_found EQUAL -1)
  message(FATAL_ERROR "debug error map missing located entry: ${RUN_OUTPUT}")
endif()

execute_process(
  COMMAND "${ZBINTOOL}" debug util.zlo --sites util.sites.tsv --base-pc 0x1000 --error-at 0x1004
  WORKING_DIRECTORY "${WORK}" RESULT_VARIABLE bad_pc_result
  OUTPUT_VARIABLE bad_pc_output ERROR_VARIABLE bad_pc_error)
if(bad_pc_result EQUAL 0)
  message(FATAL_ERROR "debug accepted misaligned pc 0x1004")
endif()
string(FIND "${bad_pc_error}" "DebugLocation" location_code)
if(location_code EQUAL -1)
  message(FATAL_ERROR "misaligned pc error missing DebugLocation: ${bad_pc_error}")
endif()

file(WRITE "${WORK}/bad.zasm" [=[
.kind object
nop
load r1,r2,0,0,3,0
]=])
file(WRITE "${WORK}/bad.sites.tsv" "1\tbad.obr\tbadFn\n2\tbad.obr\tbadFn\n")
execute_process(
  COMMAND "${ZBINTOOL}" build bad.zasm -o bad.zlo --sites bad.sites.tsv
  WORKING_DIRECTORY "${WORK}" RESULT_VARIABLE bad_result
  OUTPUT_VARIABLE bad_output ERROR_VARIABLE bad_error)
if(bad_result EQUAL 0)
  message(FATAL_ERROR "zbin-tool accepted invalid ZCP3 load width")
endif()
string(FIND "${bad_error}" "bad.zasm:3" bad_line)
if(bad_line EQUAL -1)
  message(FATAL_ERROR "located build error missing source line: ${bad_error}")
endif()
string(FIND "${bad_error}" "InvalidWidth" width_code)
if(width_code EQUAL -1)
  message(FATAL_ERROR "located build error missing InvalidWidth: ${bad_error}")
endif()
string(FIND "${bad_error}" "field=W" width_field)
if(width_field EQUAL -1)
  message(FATAL_ERROR "located build error missing field=W: ${bad_error}")
endif()
string(FIND "${bad_error}" "instruction #1 (line 2) file=bad.obr function=badFn" site)
if(site EQUAL -1)
  message(FATAL_ERROR "located build error missing source site: ${bad_error}")
endif()

message(STATUS "zbin-tool-check ok")
