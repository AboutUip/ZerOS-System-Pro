/* Execute directory-relative opens through the production SDK and ZKABI2. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const { work, compile, execute } = await stdlibTest("openat-dirfd");
try {
  const image = compile("openat-dirfd", `#VERSION 2
import obr.abi.core;
import obr.fs.at;
import obr.fs.rw;
import obr.fs.mk;
import obr.fs.keep;
deRfun main(): int {
  try {
    if ((obr::at::open(20L, "leaf")?) != 31L || (obr::at::open(-100L, "leaf")?) != 32L) return 1;
    if ((obr::at::open(999L, "/b/leaf")?) != 33L || (obr::rw::open(20L, "leaf")?) != 34L) return 2;
    if ((obr::mk::file(20L, "new")?) != 35L || (obr::keep::open(20L, "leaf")?) != 36L) return 3;
  } catch (fail bad) { return 4; }
  if (obr::abi::openAt(31L, "leaf", 1L) != -20L || obr::abi::openAt(999L, "leaf", 1L) != -116L
      || obr::abi::openAt(20L, "absent", 1L) != -2L || obr::abi::openAt(20L, "denied", 1L) != -13L
      || obr::abi::openAt(20L, "malformed", 1L) != -67L || obr::abi::openAt(-3L, "leaf", 1L) != -9L) return 5;
  return 0;
}
`);
  const requests = [
    [20, 1, "leaf", 31], [-1, 1, "leaf", 32], [-1, 1, "/b/leaf", 33],
    [20, 3, "leaf", 34], [20, 22, "new", 35], [20, 6, "leaf", 36],
    [31, 1, "leaf", 0, 18], [999, 1, "leaf", 0, 9], [20, 1, "absent", 0, 10],
    [20, 1, "denied", 0, 31], [20, 1, "malformed", -1],
  ];
  let index = 0;
  const wire = processService([], ({ op, input, outputs }) => {
    if (op === 4) { assert.deepEqual(input, words(0)); return {}; }
    assert.equal(op, 93);
    const [directory, mode, name, handle, status = 0] = requests[index++];
    assert.deepEqual(input, Buffer.concat([words(directory, mode), counted(name)]));
    assert.deepEqual(outputs, [8]);
    return status === 0 ? { data: words(handle) } : { status };
  });
  assert.equal(execute("openat-dirfd", image, wire.options, wire.load), 0n);
  assert.equal(index, requests.length);
  console.log("openat-dirfd: ZKABI2 explicit directory, cwd, absolute path, modes and error boundaries passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
