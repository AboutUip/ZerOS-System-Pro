# Compile the loop/conditional-counter fixture and verify that the ZAP keeps
# the loop head, the conditional branch, the back edge and both published
# counters. This guards the code shape that the 10k/lockdep harness relies on.
file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

execute_process(
  COMMAND "${OBRC}" --legacy "${FIXTURE}" -zap -debug -slot 0 -o "${WORK}/loop-counter"
  WORKING_DIRECTORY "${WORK}"
  RESULT_VARIABLE result
  OUTPUT_VARIABLE output
  ERROR_VARIABLE error
)
if(NOT result EQUAL 0)
  message(FATAL_ERROR "loop-counter compile failed\nstdout:\n${output}\nstderr:\n${error}")
endif()

if(NOT EXISTS "${WORK}/loop-counter.zap")
  message(FATAL_ERROR "loop-counter.zap is missing")
endif()

file(READ "${WORK}/loop-counter.zap" zap)

string(REGEX MATCH "w[0-9]+:" loop_head "${zap}")
if(loop_head STREQUAL "")
  message(FATAL_ERROR "loop head label is missing")
endif()

string(REGEX MATCH "jnz r[0-9]+, w[0-9]+" back_edge "${zap}")
if(back_edge STREQUAL "")
  message(FATAL_ERROR "loop back edge is missing")
endif()

string(REGEX MATCH "jz r[0-9]+, e[0-9]+" conditional "${zap}")
if(conditional STREQUAL "")
  message(FATAL_ERROR "conditional branch is missing")
endif()

string(FIND "${zap}" "600000000" count_out)
if(count_out EQUAL -1)
  message(FATAL_ERROR "even-count output address is missing")
endif()

string(FIND "${zap}" "600000064" other_out)
if(other_out EQUAL -1)
  message(FATAL_ERROR "odd-count output address is missing")
endif()

string(FIND "${zap}" "600000192" done_out)
if(done_out EQUAL -1)
  message(FATAL_ERROR "done output address is missing")
endif()

message(STATUS "loop-counter-smoke ok")
